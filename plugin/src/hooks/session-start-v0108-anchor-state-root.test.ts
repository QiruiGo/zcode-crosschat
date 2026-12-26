/**
 * v0.10.8（-07）定向测试：**SessionStart 落锚后，会话跨目录移动仍写回锚定根**
 * （v0.10.7-24 场景：钩子按会话当前目录向上解析，同一会话在目录间移动即漂移）。
 *
 * 方案 A（84-v0108 实施计划 §2.7 / 设计调查 §7.3）：锚 = 机器全局基记录
 * `peers/base/<sessionId>.json` 的可选字段 `stateRoot`；SessionStart 在现有解析
 * 结果上首写锚（同 sid 后续不覆盖，锚失效才重钉）；三个钩子与 MCP 入口的解析序
 * 一致：锚有效 → 用锚；否则 G-27 向上发现；再否则裸拼。
 *
 * 本文件覆盖（钩子入口，resolveHookContext/auditStateRootResolution 走真实现）：
 * 1.【验收 1】cwd 移到有自己 `.crosschat` 的子目录后，仍写回锚定根（via=anchored、
 *    锚不覆盖、子根零写入）；
 * 2.【验收 2】锚目录被删 → 回落向上发现不失根；`state-root-anchor-stale` 恰一条
 *    （每会话至多一条）；SessionStart 重锚到回落根；
 * 3.【验收 3】无头唤醒子形态：钩子以发起方 workspace 解析 → 用被唤醒会话自己的
 *    锚根，发起方目录零创建；
 * 4.【验收 4】子代理会话（不同 sid）得到自己的锚；无锚会话（升级前已启动）解析
 *    行为与 0.10.7 一致；
 * 5. 锚等值时 via 沿用发现口径（零新增噪声：不为等值锚落 anchored）。
 *
 * 依赖隔离：session-start-v0100c-state-root.test.ts 同款——vi.mock 只换 stdin/发射面，
 * 解析与落盘全真跑临时目录（XC_MESSAGING_DIR / ZCODE_PLUGIN_DATA 双钉，绝不写真实
 * ~/.zcode 或真实状态根）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  peerRoot: "",
  projectRoot: "",
  /** 本回合的工作区（env 通道写进 ZCODE_PROJECT_DIR，stdin 通道走载荷 cwd）。 */
  workspace: "",
  useEnv: true,
  sessionId: undefined as string | undefined,
}));

vi.mock("./shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shared.js")>();
  return {
    ...actual,
    readStdinPayload: vi.fn(() => ({
      raw: {},
      str: (keySnake: string, keyCamel: string) => {
        if (keySnake === "cwd" || keyCamel === "cwd") return h.useEnv ? undefined : h.workspace;
        if (keySnake === "session_id" || keyCamel === "sessionId") return h.sessionId;
        return undefined;
      },
    })),
    emitAdditionalContext: vi.fn(),
  };
});

// 模块加载自启中和窗：无 sid 静默返回，且 import 前显式钉住临时工作区。
delete process.env["ZCODE_PROJECT_DIR"];
delete process.env["CLAUDE_PROJECT_DIR"];
delete process.env["CLAUDE_SESSION_ID"];
const dirs: string[] = [];
const importWorkspace = mkdtempSync(join(tmpdir(), "xc-a8-import-"));
dirs.push(importWorkspace);
process.env["ZCODE_PROJECT_DIR"] = importWorkspace;
const hookModule = await import("./session-start.js");
delete process.env["ZCODE_PROJECT_DIR"];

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

function useEnvWorkspace(dir: string): void {
  h.workspace = dir;
  h.useEnv = true;
  process.env["ZCODE_PROJECT_DIR"] = dir;
}

function readEngineEvents(root: string): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
}

function eventsNamed(root: string, name: string): Array<Record<string, unknown>> {
  return readEngineEvents(root).filter((event) => event["event"] === name);
}

function sid(): string {
  if (h.sessionId === undefined) throw new Error("test session id not set");
  return h.sessionId;
}

function sessionFileOf(root: string, sessionId: string): string {
  return join(root, "registry", "sessions", `${sessionId}.json`);
}

function sessionRecord(root: string, sessionId: string): Record<string, unknown> | undefined {
  const file = sessionFileOf(root, sessionId);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

/** 读机器全局基记录原文（锚真源）。 */
function baseRecord(sessionId: string): Record<string, unknown> | undefined {
  const file = join(h.peerRoot, "base", `${sessionId}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

beforeEach(() => {
  h.peerRoot = tempDir("xc-a8-peers-");
  h.projectRoot = tempDir("xc-a8-proj-");
  h.useEnv = true;
  h.workspace = h.projectRoot;
  process.env["XC_MESSAGING_DIR"] = h.peerRoot;
  process.env["ZCODE_PLUGIN_DATA"] = h.peerRoot; // 双钉：peer 根只落临时目录
  delete process.env["ZCODE_PROJECT_DIR"];
  delete process.env["CLAUDE_PROJECT_DIR"];
  delete process.env["CLAUDE_SESSION_ID"];
  delete process.env["XC_ADOPT_BY_PPID"];
});

afterAll(() => {
  delete process.env["XC_MESSAGING_DIR"];
  delete process.env["ZCODE_PLUGIN_DATA"];
  delete process.env["ZCODE_PROJECT_DIR"];
  delete process.env["CLAUDE_PROJECT_DIR"];
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

async function runHook(): Promise<void> {
  await hookModule.runSessionStartHook();
}

describe("v0.10.8-07：SessionStart 落锚 + 跨目录移动写回锚定根", () => {
  it("1.【验收 1】cwd 移到有自己 .crosschat 的子目录 → 仍写回锚定根（via=anchored，锚不覆盖）", async () => {
    const sid1 = "sess_v0108_move";
    h.sessionId = sid1;
    const main = makeStateRoot(h.projectRoot);

    // 首启：根在脚下（bare），SessionStart 落锚
    useEnvWorkspace(h.projectRoot);
    await runHook();
    expect(sessionRecord(main, sid1)).toBeDefined();
    expect(baseRecord(sid1)?.["stateRoot"]).toBe(main);

    // 子目录里另起一个既存根（v0.10.7-24 漂移形态）：0.10.7 会写进 subRoot
    const sub = join(h.projectRoot, "feature-work");
    const subRoot = makeStateRoot(sub);
    useEnvWorkspace(sub);
    await runHook();

    // 会话记录仍在锚定根；子根零写入
    expect(sessionRecord(main, sid1)).toBeDefined();
    expect(existsSync(sessionFileOf(subRoot, sid1))).toBe(false);
    // 锚不覆盖（首写锚定）
    expect(baseRecord(sid1)?.["stateRoot"]).toBe(main);
    // 可观测：锚命中且与 cwd 派生根不一致 → state-root-resolved{via:"anchored"}
    const resolved = eventsNamed(main, "state-root-resolved");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!["via"]).toBe("anchored");
    expect(resolved[0]!["root"]).toBe(main);
    expect(resolved[0]!["sessionId"]).toBe(sid1);
    // 无锚失效回落
    expect(eventsNamed(main, "state-root-anchor-stale")).toHaveLength(0);
  });

  it("2.【验收 2】锚目录被删 → 回落向上发现不失根；anchor-stale 恰一条；SessionStart 重锚", async () => {
    const sid2 = "sess_v0108_stale";
    h.sessionId = sid2;
    // 布局：Q 有既存根 qRoot；Q/proj/P2 自有根 main2（首启工作区）
    const q = tempDir("xc-a8-q-");
    const qRoot = makeStateRoot(q);
    const p2 = join(q, "proj", "P2");
    const main2 = makeStateRoot(p2);

    useEnvWorkspace(p2);
    await runHook();
    expect(baseRecord(sid2)?.["stateRoot"]).toBe(main2);

    // 锚指向的目录整体被删（迁移/清理形态）→ 锚失效
    rmSync(main2, { recursive: true, force: true });

    // 回落：从 P2 向上发现 qRoot（不再裸拼失根）
    useEnvWorkspace(p2);
    await runHook();
    expect(sessionRecord(qRoot, sid2)).toBeDefined();
    const stale = eventsNamed(qRoot, "state-root-anchor-stale");
    expect(stale).toHaveLength(1);
    expect(stale[0]!["anchor"]).toBe(main2);
    expect(stale[0]!["root"]).toBe(qRoot);
    expect(stale[0]!["sessionId"]).toBe(sid2);
    // 回落路径的可观测：发现审计照常（via=ancestor）
    const resolved = eventsNamed(qRoot, "state-root-resolved");
    expect(resolved.length).toBeGreaterThanOrEqual(1);
    expect(resolved.every((event) => event["via"] === "ancestor")).toBe(true);

    // SessionStart 已把锚重钉到回落根；再次启动不再报 stale（每会话至多一条）
    useEnvWorkspace(p2);
    await runHook();
    expect(eventsNamed(qRoot, "state-root-anchor-stale")).toHaveLength(1);
    expect(baseRecord(sid2)?.["stateRoot"]).toBe(qRoot);
  });

  it("3.【验收 3】无头唤醒子形态：钩子以发起方 workspace 解析 → 用被唤醒会话自己的锚根", async () => {
    const memberSid = "sess_v0108_member";
    h.sessionId = memberSid;
    const memberHome = tempDir("xc-a8-member-home-");
    const memberRoot = makeStateRoot(memberHome);

    // 成员会话首启：锚 = 成员自己的根
    useEnvWorkspace(memberHome);
    await runHook();
    expect(baseRecord(memberSid)?.["stateRoot"]).toBe(memberRoot);

    // 唤醒子进程：--cwd 是发起方 workspace（另一棵树，无任何既存根）
    const initiatorWorkspace = tempDir("xc-a8-initiator-");
    useEnvWorkspace(initiatorWorkspace);
    await runHook();

    // 注册/记录写在被唤醒会话自己的根；发起方目录零创建
    expect(sessionRecord(memberRoot, memberSid)).toBeDefined();
    expect(existsSync(join(initiatorWorkspace, ".crosschat"))).toBe(false);
    expect(baseRecord(memberSid)?.["stateRoot"]).toBe(memberRoot);
    const resolved = eventsNamed(memberRoot, "state-root-resolved");
    expect(resolved.length).toBeGreaterThanOrEqual(1);
    expect(resolved[resolved.length - 1]!["via"]).toBe("anchored");
    expect(resolved[resolved.length - 1]!["root"]).toBe(memberRoot);
  });

  it("4.【验收 4】子代理会话得到自己的锚；无锚会话解析与 0.10.7 一致", async () => {
    const mainSid = "sess_v0108_main";
    const subagentSid = "sess_v0108_subagent";
    const mainRoot = makeStateRoot(h.projectRoot);
    const subagentHome = tempDir("xc-a8-subagent-home-");
    const subagentRoot = makeStateRoot(subagentHome);

    // 两个 sid 各自首启 → 各自落锚（互不串）
    h.sessionId = mainSid;
    useEnvWorkspace(h.projectRoot);
    await runHook();
    h.sessionId = subagentSid;
    useEnvWorkspace(subagentHome);
    await runHook();
    expect(baseRecord(mainSid)?.["stateRoot"]).toBe(mainRoot);
    expect(baseRecord(subagentSid)?.["stateRoot"]).toBe(subagentRoot);

    // 无锚会话（升级前已启动：基记录在场但没有 stateRoot）→ 解析纯走发现
    const legacySid = "sess_v0108_legacy";
    const { writePeerBaseRecord } = await import("../core/peerdir.js");
    await writePeerBaseRecord(h.peerRoot, {
      sessionId: legacySid,
      cwd: h.projectRoot,
      source: null,
      startedAt: 1,
      lastSeen: 1,
    });
    const deep = join(h.projectRoot, "legacy", "deep");
    mkdirSync(deep, { recursive: true });
    // 直调解析前清掉 env 工作区（上面子代理回合设过 ZCODE_PROJECT_DIR，env 通道
    // 优先于 stdin cwd）——让 stdin cwd 驱动，复现普通回合的解析输入。
    delete process.env["ZCODE_PROJECT_DIR"];
    const { resolveHookContext } = await import("./shared.js");
    const ctx = resolveHookContext("UserPromptSubmit", {
      raw: {},
      str: (keySnake: string) => {
        if (keySnake === "cwd") return deep;
        if (keySnake === "session_id") return legacySid;
        return undefined;
      },
    });
    expect(ctx.stateRoot).toBe(mainRoot);
    expect(ctx.stateRootVia).toBe("ancestor"); // 0.10.7 口径原样
    expect(ctx.stateRootAnchorStale).toBeFalsy();
  });

  it("5. 锚等值时 via 沿用发现口径（零新增噪声：不为等值锚落 anchored）", async () => {
    const sid5 = "sess_v0108_equal";
    h.sessionId = sid5;
    const main = makeStateRoot(h.projectRoot);
    useEnvWorkspace(h.projectRoot);
    await runHook(); // 落锚 main

    // 深层子目录启动：发现(ancestor) 与锚等值 → via 保持 ancestor（非 anchored）
    const deep = join(h.projectRoot, "x", "y");
    mkdirSync(deep, { recursive: true });
    useEnvWorkspace(deep);
    await runHook();
    const resolved = eventsNamed(main, "state-root-resolved");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!["via"]).toBe("ancestor");
    expect(sessionRecord(main, sid5)).toBeDefined();
    expect(existsSync(join(deep, ".crosschat"))).toBe(false);
  });
});
