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
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resolveDeps } from "./core.js";
import { adoptHookBoundIdentity } from "./identity.js";
import { writeAdoptAnchor, writeSession } from "../core/registry.js";
import { writePeerBaseRecord } from "../core/peerdir.js";
import type { SessionRecord } from "../core/types.js";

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
  const SID = "sess_v0108_mcp";

  beforeEach(async () => {
    peerRoot = tempDir("xc-a8-mcp-peers-");
    homeRoot = makeStateRoot(tempDir("xc-a8-mcp-home-"));
    foreign = tempDir("xc-a8-mcp-foreign-");
    await writePeerBaseRecord(peerRoot, {
      sessionId: SID,
      cwd: foreign,
      source: null,
      startedAt: 1,
      lastSeen: 1,
      stateRoot: homeRoot,
    });
  });

  it("CLAUDE_SESSION_ID + 有效锚 → stateRoot = 锚根（发起方 cwd 不再推导根）", () => {
    const deps = resolveDeps(foreign, {
      CLAUDE_SESSION_ID: SID,
      XC_MESSAGING_DIR: peerRoot,
    });
    expect(deps.stateRoot).toBe(homeRoot);
    expect(deps.workspace).toBe(foreign);
  });

  it("无 CLAUDE_SESSION_ID → 不查锚，纯发现（0.10.7 行为）", () => {
    const deps = resolveDeps(foreign, { XC_MESSAGING_DIR: peerRoot });
    expect(deps.stateRoot).toBe(join(foreign, ".crosschat"));
  });

  it("锚记录缺失 → 纯发现", () => {
    const deps = resolveDeps(foreign, {
      CLAUDE_SESSION_ID: "sess_v0108_unknown",
      XC_MESSAGING_DIR: peerRoot,
    });
    expect(deps.stateRoot).toBe(join(foreign, ".crosschat"));
  });

  it("锚已失效 → 纯发现（不因坏锚失根）", () => {
    rmSync(homeRoot, { recursive: true, force: true });
    const deps = resolveDeps(foreign, {
      CLAUDE_SESSION_ID: SID,
      XC_MESSAGING_DIR: peerRoot,
    });
    expect(deps.stateRoot).toBe(join(foreign, ".crosschat"));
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
