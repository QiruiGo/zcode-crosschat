/**
 * v0.10.8（-07）定向测试：**MCP 侧两个解析入口接入锚**（设计调查 §0.1 的第 2/3 入口）。
 *
 * 入口与解析序（84-v0108 实施计划 §2.7）：MCP server 的 resolveDeps 与 identity 的
 * adoptHookBoundIdentity 都改为「锚存在且有效 → 用锚；否则 G-27 发现；再否则裸拼」，
 * 与钩子入口（resolveHookContext，session-start-v0108-anchor-state-root.test.ts）一致。
 * MCP 进程的会话 id 来源 = `CLAUDE_SESSION_ID`（interrupt-recovery 同源；缺失 → 不查锚，
 * 行为与 0.10.7 一致）。
 *
 * 本文件覆盖：
 * 1.【验收 3 的 MCP 面】resolveDeps：锚 + CLAUDE_SESSION_ID → stateRoot = 锚根
 *    （唤醒子的 server cwd 是发起方 workspace，仍落在被唤醒会话自己的根）；
 * 2. resolveDeps：无 CLAUDE_SESSION_ID / 无锚记录 → 纯发现（0.10.7 行为）；
 * 3. adoptHookBoundIdentity（第三入口）：同样的盘面，差一个锚 → 从「读不到记录拒绝」
 *    变为「在锚根读到记录、护栏全过、采纳」。
 *
 * 隔离：peer 根与全部状态根都在 TEMP 临时目录；不触真实 peer 根。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { main } from "./server.js";
import { callTool, toolPayload } from "../test-setup/mcp-client.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import { resolveDeps } from "./core.js";
import { adoptHookBoundIdentity } from "./identity.js";
import { writeAdoptAnchor, writeSession } from "../core/registry.js";
import { writePeerBaseRecord } from "../core/peerdir.js";
import type { SessionRecord } from "../core/types.js";

vi.mock("../core/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../core/registry.js")>()),
  // 仅固定宿主 resume 事实；状态根解析、采纳护栏与 MCP 传输均走真实实现。
  probeHostResumeSidSync: () => ({ available: true, resumeSid: "sess_v0108_adopt" }),
}));

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** 造既存协作根 <base>/.crosschat/{registry,teams,logs}。 */
function makeStateRoot(base: string): string {
  const root = join(base, ".crosschat");
  mkdirSync(join(root, "registry", "sessions"), { recursive: true });
  mkdirSync(join(root, "teams", "default"), { recursive: true });
  mkdirSync(join(root, "logs"), { recursive: true });
  return root;
}

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

describe("v0.10.8-07：resolveDeps（MCP server 入口）", () => {
  let peerRoot: string;
  let homeRoot: string;
  let foreign: string;
  let foreignWorkspace: string;
  const SID = "sess_v0108_mcp";

  beforeEach(async () => {
    peerRoot = tempDir("xc-a8-mcp-peers-");
    homeRoot = makeStateRoot(tempDir("xc-a8-mcp-home-"));
    foreign = makeStateRoot(tempDir("xc-a8-mcp-foreign-"));
    foreignWorkspace = join(foreign, "workspace");
    mkdirSync(foreignWorkspace, { recursive: true });
    await writePeerBaseRecord(peerRoot, {
      sessionId: SID,
      cwd: foreignWorkspace,
      source: null,
      startedAt: 1,
      lastSeen: 1,
      stateRoot: homeRoot,
    });
  });

  it("CLAUDE_SESSION_ID + 有效锚 → stateRoot = 锚根（发起方 cwd 不再推导根）", () => {
    const deps = resolveDeps(foreignWorkspace, {
      CLAUDE_SESSION_ID: SID,
      XC_MESSAGING_DIR: peerRoot,
    });
    expect(deps.stateRoot).toBe(homeRoot);
    expect(deps.workspace).toBe(foreignWorkspace);
  });

  it("无 CLAUDE_SESSION_ID → 不查锚，纯发现（0.10.7 行为）", () => {
    const deps = resolveDeps(foreignWorkspace, { XC_MESSAGING_DIR: peerRoot });
    expect(deps.stateRoot).toBe(foreign);
  });

  it("锚记录缺失 → 纯发现", () => {
    const deps = resolveDeps(foreignWorkspace, {
      CLAUDE_SESSION_ID: "sess_v0108_unknown",
      XC_MESSAGING_DIR: peerRoot,
    });
    expect(deps.stateRoot).toBe(foreign);
  });

  it("锚已失效 → 纯发现（不因坏锚失根）", () => {
    rmSync(homeRoot, { recursive: true, force: true });
    const deps = resolveDeps(foreignWorkspace, {
      CLAUDE_SESSION_ID: SID,
      XC_MESSAGING_DIR: peerRoot,
    });
    expect(deps.stateRoot).toBe(foreign);
  });
});

describe("v0.10.8-07：adoptHookBoundIdentity（第三解析入口）", () => {
  const SID = "sess_v0108_adopt";
  const HOST_PID = process.ppid; // 与 adoptHookBoundIdentity 读取的 process.ppid 对位

  let peerRoot: string;
  let anchoredRoot: string;
  let workspace: string;

  beforeEach(async () => {
    peerRoot = tempDir("xc-a8-adopt-peers-");
    // 记录在锚根里；workspace 是另一棵树（发现解析只能得到裸拼空根）
    anchoredRoot = makeStateRoot(tempDir("xc-a8-adopt-home-"));
    workspace = tempDir("xc-a8-adopt-ws-");
    await writeSession(anchoredRoot, {
      sessionId: SID,
      cwd: workspace,
      startedAt: 1,
      lastSeen: 1,
      pid: HOST_PID,
      regToken: "rt-v0108-a8",
      boundName: "m1",
    } as SessionRecord);
    await writePeerBaseRecord(peerRoot, {
      sessionId: SID,
      cwd: workspace,
      source: null,
      startedAt: 1,
      lastSeen: 1,
      pid: HOST_PID,
      regToken: "rt-v0108-a8",
      boundName: "m1",
      stateRoot: anchoredRoot,
    });
    await writeAdoptAnchor(anchoredRoot, {
      sessionId: SID,
      hostPid: HOST_PID,
      serverPid: process.pid,
      ts: Date.now(),
    });
  });

  it("真实 server 与 InMemoryTransport：resolveDeps 从锚根读取团队", async () => {
    const team = newTeamState({ teamId: "default", founderKey: "a", now: Date.now() });
    team.members.push({ key: "a", sessionId: SID, role: "worker", joinedAt: Date.now(), lastSeen: Date.now() });
    team.tasks.push({ id: "anchored-task", title: "锚根任务", prompt: "p", dependsOn: [], status: "pending", assignee: null, attempt: 0, attemptId: null, createdBy: "a", createdAt: Date.now(), updatedAt: Date.now(), result: null, error: null, evidence: [], history: [] });
    await writeTeam(anchoredRoot, team);
    const priorCwd = process.cwd();
    const priorEnv = { ...process.env };
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(workspace);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    process.env['CLAUDE_SESSION_ID'] = SID;
    process.env['XC_MESSAGING_DIR'] = peerRoot;
    process.env['XC_WAKE_ENABLED'] = 'false';
    const connection = new Client({ name: "anchor-real", version: "0.10.8" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await main({ transport: serverTransport, interruptRecovery: { loadSqlite: async () => undefined, stderr: () => {} } });
      await connection.connect(clientTransport);
      const result = await callTool(connection, "xc_overview", { view: "team" });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(toolPayload(result))).toContain("anchored-task");
    } finally {
      await connection.close();
      await serverTransport.close();
      exitSpy.mockRestore();
      cwdSpy.mockRestore();
      process.env = priorEnv;
    }
  });

  it("真实 server 与传输层：默认关闭采纳面也经锚根解析并采纳身份", async () => {
    const team = newTeamState({ teamId: "default", founderKey: "m1", now: Date.now() });
    team.members.push({ key: "m1", sessionId: SID, role: "worker", joinedAt: Date.now(), lastSeen: Date.now() });
    await writeTeam(anchoredRoot, team);
    const priorCwd = process.cwd();
    const priorEnv = { ...process.env };
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(workspace);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    process.env['CLAUDE_SESSION_ID'] = SID;
    process.env['XC_MESSAGING_DIR'] = peerRoot;
    process.env['XC_ADOPT_BY_PPID'] = '1';
    expect(adoptHookBoundIdentity(workspace, process.env), 'real adoption fixture').toBeDefined();
    const connection = new Client({ name: "anchor-adopt-real", version: "0.10.8" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await main({ transport: serverTransport, interruptRecovery: { loadSqlite: async () => undefined, stderr: () => {} } });
      await connection.connect(clientTransport);
      const result = await callTool(connection, "xc_read", { scope: "inbox" });
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      expect(toolPayload(result)["unreadCount"]).toBe(0);
    } finally {
      await connection.close();
      await serverTransport.close();
      exitSpy.mockRestore();
      cwdSpy.mockRestore();
      process.env = priorEnv;
    }
  });

  it("开启档 + CLAUDE_SESSION_ID + 锚 → 在锚根读到记录，护栏全过 → 采纳", () => {
    const adopted = adoptHookBoundIdentity(workspace, {
      XC_ADOPT_BY_PPID: "1",
      XC_MESSAGING_DIR: peerRoot,
      CLAUDE_SESSION_ID: SID,
    }, { hostResumeProbe: { available: true, resumeSid: SID } });
    expect(adopted).toBeDefined();
    expect(adopted!.agentKey).toBe("m1");
    expect(adopted!.sessionId).toBe(SID);
  });

  it("同盘面差一个锚（无 CLAUDE_SESSION_ID → 不查锚）→ 裸拼根里读不到记录 → 拒绝", () => {
    const adopted = adoptHookBoundIdentity(workspace, {
      XC_ADOPT_BY_PPID: "1",
      XC_MESSAGING_DIR: peerRoot,
    }, { hostResumeProbe: { available: true, resumeSid: SID } });
    expect(adopted).toBeUndefined();
  });
});
