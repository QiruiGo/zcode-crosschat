/**
 * v0.10.9-02：xc_doctor action=prune-preview（真 MCP 协议面）。
 *
 * 走真实入口：McpServer + Client + InMemoryTransport；action 形状用入口模块
 * server.ts 的 DOCTOR_ACTION_SHAPE（真枚举、真描述），不经测试自建的替代形状。
 * 覆盖：载荷形状与计数、未知 action 拒绝、缺省调用不变、stateRoot 不可用、
 * 已关闭（XC_DEAD_RETENTION_DAYS=0）、工具入口零写盘（缺省体检先落定容量缓存，
 * 再对状态根做相对路径 + sha256 快照对拍）。容量采样全部经 capacitySampler 缝
 * 注入，不真起 CIM/PowerShell 子进程。
 *
 * 审查后修订（F3）：另有一条经真实 main()（InMemoryTransport + 注入
 * interruptRecovery，cwd 钉到 TEMP 临时工作区）的全链路用例——见文末 describe。
 * main() 无法注入 capacitySampler，故预置新鲜容量缓存让缺省体检面命中缓存，
 * 同样不真起子进程。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DOCTOR_ACTION_SHAPE, main } from "./server.js";
import { registerDoctorTool, type CapacitySamplerFn } from "./doctor-tool.js";
import { capacityCacheFile, type CapacitySample } from "../core/capacity.js";
import { PLUGIN_VERSION } from "../core/version.js";
import { namesFile, sessionFile, witnessFile } from "../core/paths.js";
import { writeSession, writeSessionWitness } from "../core/registry.js";
import type { SessionRecord } from "../core/types.js";

const DAY = 86_400_000;
const NOW = Date.now();
const OLD = NOW - 8 * DAY;
const GHOST_PID = 0x7fffffe0;
const TEST_VERSION = "0.10.8-test";
const dirs: string[] = [];
const originalRetention = process.env["XC_DEAD_RETENTION_DAYS"];
const originalSessionId = process.env["CLAUDE_SESSION_ID"];

beforeEach(() => {
  process.env["XC_DEAD_RETENTION_DAYS"] = "7";
  process.env["CLAUDE_SESSION_ID"] = "sess-preview-tool-host";
});

afterEach(() => {
  if (originalRetention === undefined) delete process.env["XC_DEAD_RETENTION_DAYS"];
  else process.env["XC_DEAD_RETENTION_DAYS"] = originalRetention;
  if (originalSessionId === undefined) delete process.env["CLAUDE_SESSION_ID"];
  else process.env["CLAUDE_SESSION_ID"] = originalSessionId;
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function newStateRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "xc-doctor-preview-"));
  dirs.push(root);
  mkdirSync(join(root, "registry", "sessions"), { recursive: true });
  mkdirSync(join(root, "registry", "witness"), { recursive: true });
  return root;
}

function record(sessionId: string): SessionRecord {
  return {
    sessionId, cwd: "/workspace", startedAt: OLD, lastSeen: OLD,
    liveness: "running", livenessTs: OLD, lastEventTs: OLD, pid: GHOST_PID,
  };
}

async function seedDead(stateRoot: string, sessionId: string, withWitness = true): Promise<void> {
  await writeSession(stateRoot, record(sessionId));
  utimesSync(sessionFile(stateRoot, sessionId), new Date(OLD), new Date(OLD));
  if (withWitness) {
    await writeSessionWitness(stateRoot, sessionId, "idle", OLD);
    utimesSync(witnessFile(stateRoot, sessionId), new Date(OLD), new Date(OLD));
  }
}

async function seedOrphanWitness(stateRoot: string, sessionId: string): Promise<void> {
  await writeSessionWitness(stateRoot, sessionId, "idle", OLD);
  utimesSync(witnessFile(stateRoot, sessionId), new Date(OLD), new Date(OLD));
}

/** 根下全部文件与目录的快照：相对路径（正斜杠）→ sha256（目录记 DIR 哨兵）。 */
function treeSnapshot(dir: string, base: string = dir): Map<string, string> {
  const snap = new Map<string, string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relative(base, abs).split("\\").join("/");
    if (entry.isDirectory()) {
      snap.set(`${rel}/`, "DIR");
      for (const [key, value] of treeSnapshot(abs, base)) snap.set(key, value);
    } else {
      snap.set(rel, createHash("sha256").update(readFileSync(abs)).digest("hex"));
    }
  }
  return snap;
}

const GB = 1024 * 1024 * 1024;

function greenSample(now: number): CapacitySample {
  return {
    sampledAt: now, totalBytes: 32 * GB, freeBytes: 24 * GB, watermark: 0.75,
    steadyTreeBytes: null, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null,
  };
}

/** 不落盘的采样缝（默认体检面照常挂容量，但零写盘、零子进程）。 */
const memorySampler: CapacitySamplerFn = async (_env, _cacheFile, now) => greenSample(now);

/** 注入的写缓存采样缝，用于证明 prune-preview 绕开采样；不是缺省体检的生产行为。 */
const cacheWritingSampler: CapacitySamplerFn = async (_env, cacheFile, now) => {
  const sample = greenSample(now);
  mkdirSync(dirname(cacheFile), { recursive: true });
  writeFileSync(cacheFile, `${JSON.stringify(sample, null, 2)}\n`);
  return sample;
};

interface ToolCallResult {
  isError?: unknown;
  content: Array<{ type: string; text: string }>;
}

async function startDoctor(input: Parameters<typeof registerDoctorTool>[1]): Promise<{
  client: Client;
  close(): Promise<void>;
}> {
  const server = new McpServer({ name: "doctor-preview-test", version: "0.0.0" });
  registerDoctorTool(server, input);
  const [serverT, clientT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "doctor-preview-client", version: "0.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return {
    client,
    async close(): Promise<void> {
      await client.close();
      await server.close();
    },
  };
}

describe("v0.10.9-02 xc_doctor action=prune-preview（真 MCP 协议面）", () => {
  it("tools/list：action 枚举含 repair-team 与 prune-preview，描述点明只读预览，必填参数仍为空", async () => {
    const stateRoot = newStateRoot();
    const handle = await startDoctor({
      version: TEST_VERSION, env: {} as NodeJS.ProcessEnv, cwd: stateRoot,
      stateRoot, capacitySampler: memorySampler, actionShape: DOCTOR_ACTION_SHAPE,
    });
    try {
      const { tools } = await handle.client.listTools();
      const doctor = tools.find((t) => t.name === "xc_doctor");
      expect(doctor).toBeDefined();
      expect(doctor!.description).toContain("Read-only self check");
      expect(doctor!.description).toContain("prune-preview");
      const schema = doctor!.inputSchema as {
        properties?: Record<string, { enum?: string[] }>;
        required?: string[];
      };
      expect(schema.properties?.action).toBeDefined();
      expect(schema.properties!.action.enum).toContain("repair-team");
      expect(schema.properties!.action.enum).toContain("prune-preview");
      expect(schema.required ?? []).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it("prune-preview 返回两块 content；载荷形状与计数如实；未知 action 仍被拒；缺省调用行为不变", async () => {
    const stateRoot = newStateRoot();
    await seedDead(stateRoot, "sess-tool-dead");
    await seedOrphanWitness(stateRoot, "sess-tool-orphan");
    const handle = await startDoctor({
      version: TEST_VERSION, env: {} as NodeJS.ProcessEnv, cwd: stateRoot,
      stateRoot, capacitySampler: memorySampler, actionShape: DOCTOR_ACTION_SHAPE,
    });
    try {
      const result = (await handle.client.callTool({
        name: "xc_doctor", arguments: { action: "prune-preview" },
      })) as unknown as ToolCallResult;
      expect(result.isError).toBeFalsy();
      expect(result.content).toHaveLength(2);
      expect(result.content[0]!.type).toBe("text");
      expect(result.content[1]!.type).toBe("text");

      const text = result.content[0]!.text;
      expect(text).toContain("retention: 7 days");
      expect(text).toContain("prunable session registrations: 1");
      expect(text).toContain("witness files to delete: 2");
      expect(text).toContain("per sweep at most 100");
      expect(text).toContain("registry lock is not held");
      // 样本行的时间是人可读 ISO 时刻（JSON 载荷里仍是 fileMtimeMs 毫秒数）。
      expect(text).toMatch(/- session sess-tool-dead \(file mtime \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\)/);
      expect(text).toMatch(/- witness sess-tool-orphan \(file mtime \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\)/);

      const payload = JSON.parse(result.content[1]!.text) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(
        ["enabled", "maxPerSweep", "retentionDays", "samples", "sessions", "witnesses"],
      );
      expect(payload["enabled"]).toBe(true);
      expect(payload["retentionDays"]).toBe(7);
      expect(payload["sessions"]).toBe(1);
      expect(payload["witnesses"]).toBe(2);
      expect(payload["maxPerSweep"]).toBe(100);
      expect(payload["samples"]).toEqual([
        { sessionId: "sess-tool-dead", kind: "session", fileMtimeMs: expect.any(Number) },
        { sessionId: "sess-tool-orphan", kind: "witness", fileMtimeMs: expect.any(Number) },
      ]);

      // 未知 action 仍被入参校验拒绝。
      const bad = await handle.client.callTool({
        name: "xc_doctor", arguments: { action: "nope" },
      }).catch((e: unknown) => e);
      const rejected = bad instanceof Error || (bad as ToolCallResult | undefined)?.isError === true;
      expect(rejected).toBe(true);

      // 缺省调用仍是纯只读体检面。
      const plain = (await handle.client.callTool({ name: "xc_doctor", arguments: {} })) as unknown as ToolCallResult;
      expect(plain.isError).toBeFalsy();
      expect(plain.content[0]!.text).toContain(`zcode-crosschat ${TEST_VERSION}`);
      const plainPayload = JSON.parse(plain.content[1]!.text) as { plugin: { version: string } };
      expect(plainPayload.plugin.version).toBe(TEST_VERSION);
    } finally {
      await handle.close();
    }
  });

  it("stateRoot 不可用 → enabled:false + 说明（与 repair-team 同风格），不采样容量", async () => {
    const handle = await startDoctor({
      version: TEST_VERSION, env: {} as NodeJS.ProcessEnv, cwd: "/fake/workspace",
      actionShape: DOCTOR_ACTION_SHAPE,
    });
    try {
      const result = (await handle.client.callTool({
        name: "xc_doctor", arguments: { action: "prune-preview" },
      })) as unknown as ToolCallResult;
      expect(result.isError).toBeFalsy();
      expect(result.content).toHaveLength(2);
      expect(result.content[0]!.text).toContain("state root unavailable");
      const payload = JSON.parse(result.content[1]!.text) as Record<string, unknown>;
      expect(payload["enabled"]).toBe(false);
      expect(payload["sessions"]).toBe(0);
      expect(payload["witnesses"]).toBe(0);
      expect(payload["samples"]).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it("XC_DEAD_RETENTION_DAYS=0 → 已关闭：全零载荷 + 明示不会删除任何东西", async () => {
    process.env["XC_DEAD_RETENTION_DAYS"] = "0";
    const stateRoot = newStateRoot();
    await seedDead(stateRoot, "sess-tool-disabled");
    const handle = await startDoctor({
      version: TEST_VERSION, env: {} as NodeJS.ProcessEnv, cwd: stateRoot,
      stateRoot, capacitySampler: memorySampler, actionShape: DOCTOR_ACTION_SHAPE,
    });
    try {
      const result = (await handle.client.callTool({
        name: "xc_doctor", arguments: { action: "prune-preview" },
      })) as unknown as ToolCallResult;
      expect(result.isError).toBeFalsy();
      expect(result.content[0]!.text).toContain("disabled");
      expect(result.content[0]!.text).toContain("XC_DEAD_RETENTION_DAYS=0");
      expect(result.content[0]!.text).toContain("nothing will be deleted");
      const payload = JSON.parse(result.content[1]!.text) as Record<string, unknown>;
      expect(payload).toMatchObject({
        enabled: false, retentionDays: 0, sessions: 0, witnesses: 0, maxPerSweep: 100, samples: [],
      });
      // 关闭口径不列目录：登记原样在盘。
      expect(existsSync(sessionFile(stateRoot, "sess-tool-disabled"))).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it("发现上下文读不了（names 损坏）→ 载荷 note 说明「判不了 + 下一轮不删」，人可读文本同步", async () => {
    const stateRoot = newStateRoot();
    await seedDead(stateRoot, "sess-tool-failclosed");
    writeFileSync(namesFile(stateRoot), "{broken");
    const handle = await startDoctor({
      version: TEST_VERSION, env: {} as NodeJS.ProcessEnv, cwd: stateRoot,
      stateRoot, capacitySampler: memorySampler, actionShape: DOCTOR_ACTION_SHAPE,
    });
    try {
      const result = (await handle.client.callTool({
        name: "xc_doctor", arguments: { action: "prune-preview" },
      })) as unknown as ToolCallResult;
      expect(result.isError).toBeFalsy();
      const payload = JSON.parse(result.content[1]!.text) as Record<string, unknown>;
      expect(payload["enabled"]).toBe(true);
      expect(payload["sessions"]).toBe(0);
      expect(payload["witnesses"]).toBe(0);
      expect(payload["note"]).toContain("unreadable");
      expect(payload["note"]).toContain("delete nothing");
      expect(result.content[0]!.text).toContain("prune context unreadable");
      expect(result.content[0]!.text).toContain("delete nothing");
    } finally {
      await handle.close();
    }
  });

  it("工具入口零写盘：缺省体检落定容量缓存后，prune-preview 前后快照一致", async () => {
    const stateRoot = newStateRoot();
    await seedDead(stateRoot, "sess-tool-zerowrite");
    await seedOrphanWitness(stateRoot, "sess-tool-zerowrite-orphan");
    const handle = await startDoctor({
      version: TEST_VERSION, env: {} as NodeJS.ProcessEnv, cwd: stateRoot,
      stateRoot, capacitySampler: cacheWritingSampler, actionShape: DOCTOR_ACTION_SHAPE,
    });
    try {
      // 先调一次缺省 xc_doctor：本例注入的采样器写下容量缓存，供下一步验证 preview 零写入。
      const warm = (await handle.client.callTool({ name: "xc_doctor", arguments: {} })) as unknown as ToolCallResult;
      expect(warm.isError).toBeFalsy();
      expect(existsSync(capacityCacheFile(stateRoot))).toBe(true);

      const before = treeSnapshot(stateRoot);
      const result = (await handle.client.callTool({
        name: "xc_doctor", arguments: { action: "prune-preview" },
      })) as unknown as ToolCallResult;
      expect(result.isError).toBeFalsy();
      const payload = JSON.parse(result.content[1]!.text) as Record<string, unknown>;
      expect(payload["sessions"]).toBe(1);
      expect(payload["witnesses"]).toBe(2);

      // 快照逐字节一致：引擎日志无新行、容量缓存未重写、登记/见证原样。
      expect(treeSnapshot(stateRoot)).toEqual(before);
      expect(existsSync(join(stateRoot, "logs"))).toBe(false);
      // 未认领清理窗口、无残留锁文件。
      expect(existsSync(join(stateRoot, "capacity", "watchdog-state.json"))).toBe(false);
      expect(existsSync(join(stateRoot, "locks"))).toBe(false);
    } finally {
      await handle.close();
    }
  });
});

// 审查后修订（F3）：上面的用例只经注册面（registerDoctorTool 的 server.tool 回调）。
// 这里补一条经真实 main() 的全链路用例——SDK 的 tools/call 由 server.tool 注册的
// 回调应答（分发面 registry + dispatchPrimary 无生产接线，见 server.ts 注释与
// legacy-removal.test.ts 的历史说明），因此本用例钉的是生产实际走的那条路：
// main() 组装（resolveDeps 状态根解析 + decorateToolCallsWithPendingInterruptNotice
// 包装 + 注册面 handler）下的 prune-preview 行为。
describe("v0.10.9 审查后修订（F3）：经真实 main() 的 xc_doctor prune-preview", () => {
  it("main-entry-prune-preview：真实 main() 下载荷如实（1 登记 + 2 见证）；未知 action 被拒；缺省仍是体检面", async () => {
    const caseDir = mkdtempSync(join(tmpdir(), "xc-doctor-main-"));
    dirs.push(caseDir);
    const ws = join(caseDir, "ws");
    const stateRoot = join(ws, ".crosschat");
    mkdirSync(stateRoot, { recursive: true }); // seedDead/seedOrphanWitness 自建 sessions/witness 子目录
    await seedDead(stateRoot, "sess-main-dead");
    await seedOrphanWitness(stateRoot, "sess-main-orphan");
    // main() 无法注入 capacitySampler：预置新鲜容量缓存，缺省 {} 体检面命中缓存
    // （只做 os.freemem 交叉复核，零子进程）；prune-preview 本身不采样容量。
    mkdirSync(dirname(capacityCacheFile(stateRoot)), { recursive: true });
    writeFileSync(capacityCacheFile(stateRoot), `${JSON.stringify(greenSample(Date.now()), null, 2)}\n`);
    const peers = join(caseDir, "peers");
    mkdirSync(peers, { recursive: true });

    // 照 state-root-via-v0109.test.ts 的隔离写法：cwd 钉到临时工作区、peer 根钉到
    // 临时目录、看门狗关闭、注入 interruptRecovery，退出与 stdin 监听器用后还原。
    const priorCwd = process.cwd();
    const priorEnv = { ...process.env };
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(ws);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const stdinEndBefore = process.stdin.listenerCount("end");
    const stdinCloseBefore = process.stdin.listenerCount("close");
    process.env["XC_MESSAGING_DIR"] = peers;
    process.env["XC_WATCHDOG_MS"] = "0";
    const connection = new Client({ name: "doctor-main-preview", version: "0.10.9" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await main({ transport: serverTransport, interruptRecovery: { loadSqlite: async () => undefined, stderr: () => {} } });
      await connection.connect(clientTransport);
      expect(connection.getServerVersion()?.version).toBe(PLUGIN_VERSION);

      const result = (await connection.callTool({
        name: "xc_doctor", arguments: { action: "prune-preview" },
      })) as unknown as ToolCallResult;
      expect(result.isError).toBeFalsy();
      expect(result.content).toHaveLength(2);
      const payload = JSON.parse(result.content[1]!.text) as Record<string, unknown>;
      expect(payload["enabled"]).toBe(true);
      expect(payload["sessions"]).toBe(1);
      expect(payload["witnesses"]).toBe(2);

      // 未知 action 仍被入参校验拒绝。
      const bad = await connection.callTool({
        name: "xc_doctor", arguments: { action: "nope" },
      }).catch((e: unknown) => e);
      expect(bad instanceof Error || (bad as ToolCallResult | undefined)?.isError === true).toBe(true);

      // 缺省调用仍是纯只读体检面（不是 prune-preview）。
      const plain = (await connection.callTool({ name: "xc_doctor", arguments: {} })) as unknown as ToolCallResult;
      expect(plain.isError).toBeFalsy();
      expect(plain.content[0]!.text).toContain("zcode-crosschat ");
      expect(plain.content[0]!.text).not.toContain("dead-record prune preview");
      const plainPayload = JSON.parse(plain.content[1]!.text) as { plugin: { name: string } };
      expect(plainPayload.plugin.name).toBe("zcode-crosschat");
    } finally {
      await connection.close();
      await serverTransport.close();
      exitSpy.mockRestore();
      cwdSpy.mockRestore();
      process.env = priorEnv;
      for (const listener of process.stdin.listeners("end").slice(stdinEndBefore)) process.stdin.removeListener("end", listener as () => void);
      for (const listener of process.stdin.listeners("close").slice(stdinCloseBefore)) process.stdin.removeListener("close", listener as () => void);
    }
  }, 30_000);
});
