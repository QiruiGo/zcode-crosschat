/**
 * v0.10.10-04 正式回归（旧停机命令与旧钩子）：停员再重供给之后——
 * C1：上一任的 shutdown-request 帧仍留在成员邮箱里、被当作现行 backlog 投给
 *     新持有者（重供给投产边沿 tools-team.ts 的 post-provision-wake）；
 * C2：旧会话号的钩子经「会话记录 boundName 回退」（hooks/shared.ts）仍解析到
 *     这个花名，于是给新持有者的未读注入摘要、盖 consumedAt/guardAt。
 *
 * 断言的是**正确行为**：停机命令不该再投给新持有者（应已作废/标史）；旧会话号
 * 的钩子不该解析到花名、不该改写新持有者的消息标记；旧实现若放行，断言失败
 * 即缺陷成立。
 *
 * 夹具照停员重供给核实用例（04）：临时状态根 + 临时 peer 根 + 真实 MCP 入口
 * （McpServer+Client+InMemoryTransport，transportSessionId 区分连接键），
 * 假 HOME 四件套加 HOMEDRIVE/HOMEPATH，XC_WAKE_ENABLED=false，provisionMember
 * 桩掉真实 spawn 返回新会话号。旧会话号的会话记录写 boundName（供给代写的形状，
 * 回退判定靠它）。钩子驱动照 prompt-submit.test.ts（import 时自启 main()，
 * 每次驱动重新导入）与 stop-wake-handoff.test.ts（spy 掉 shared 的
 * readStdinPayload/resolveHookContext，把上下文钉到临时根）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { readTeam, writeTeam } from "../core/teamstate.js";
import { bindName, writeSession } from "../core/registry.js";
import { classifyFrame, isCurrentMail, readMailbox } from "../core/mailbox.js";
import type { TeamMessage } from "../core/types.js";
import { boundNamesForSession } from "../hooks/shared.js";
import { provisionMember } from "../engine/provision.js";
import type { TeamState } from "../core/types.js";
import type { ToolDeps } from "./core.js";
import type { HookContext } from "../hooks/shared.js";

vi.mock("../engine/provision.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/provision.js")>();
  return { ...actual, provisionMember: vi.fn() };
});
const mockedProvision = vi.mocked(provisionMember);

// 会话号全部为合成值，新旧必须不同。
const SID_LEAD = "s-c-lead-1"; // 主控 ldr
const SID_OLD = "s-c-old-1"; // 上一任成员会话（成员行 m1 的原会话号）
const SID_NEW = "s-c-new-1"; // 重供给回来的新会话（新持有者）

let root: string;
let stateRoot: string;
let peerRoot: string;
let deps: ToolDeps;
let leadConn: Awaited<ReturnType<typeof connectToolClient>>;
let sendConn: Awaited<ReturnType<typeof connectToolClient>>;
let newConn: Awaited<ReturnType<typeof connectToolClient>>;
let savedEnv: Record<string, string | undefined>;

/** 假 HOME 四件套加 HOMEDRIVE/HOMEPATH（win 盘符拆两半），全指向临时根。 */
function fakeHome(dir: string): void {
  const driveEnd = dir.indexOf(":");
  savedEnv = {
    HOME: process.env["HOME"],
    USERPROFILE: process.env["USERPROFILE"],
    HOMEDRIVE: process.env["HOMEDRIVE"],
    HOMEPATH: process.env["HOMEPATH"],
    XC_MESSAGING_DIR: process.env["XC_MESSAGING_DIR"],
    APPDATA: process.env["APPDATA"],
    LOCALAPPDATA: process.env["LOCALAPPDATA"],
  };
  process.env["APPDATA"] = join(dir, "AppData", "Roaming");
  process.env["LOCALAPPDATA"] = join(dir, "AppData", "Local");
  process.env["HOME"] = dir;
  process.env["USERPROFILE"] = dir;
  process.env["HOMEDRIVE"] = driveEnd >= 0 ? dir.slice(0, driveEnd + 1) : undefined;
  process.env["HOMEPATH"] = driveEnd >= 0 ? dir.slice(driveEnd + 1) : dir;
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "xc-repro-c-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = mkdtempSync(join(tmpdir(), "xc-repro-c-peers-"));
  fakeHome(root);
  // 钩子读的是 process.env（peerRootFromEnv），与工具层 deps.env 同一个临时根。
  process.env["XC_MESSAGING_DIR"] = peerRoot;
  deps = {
    stateRoot,
    workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
  };
  const now = Date.now();
  const team: TeamState = {
    teamId: "default", name: "default", founderKey: "ldr", leadKey: "ldr", phase: "open",
    members: [
      { key: "ldr", sessionId: SID_LEAD, role: "worker", joinedAt: now, lastSeen: now, state: "ready" },
      { key: "m1", sessionId: SID_OLD, role: "worker", joinedAt: now, lastSeen: now, state: "ready" },
    ],
    tasks: [], seq: 0, createdAt: now,
  };
  await writeTeam(stateRoot, team);
  for (const sid of [SID_LEAD, SID_OLD]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  }
  // 旧会话号的会话记录写 boundName——引擎供给代写的形状，钩子回退判定靠它。
  await writeSession(stateRoot, { sessionId: SID_OLD, cwd: root, startedAt: now, lastSeen: now, boundName: "m1" });
  await bindName(stateRoot, "m1", { sessionId: SID_OLD, role: "worker", registeredAt: now });
  mockedProvision.mockReset();
  mockedProvision.mockResolvedValue({
    sessionId: SID_NEW, providerId: "p", modelId: "m", reasoningLevel: "max",
    welcomeResponse: "ok", reprovisioned: true,
  });
  leadConn = await connectToolClient(deps, { transportSessionId: "rc-c-lead" });
  sendConn = await connectToolClient(deps, { transportSessionId: "rc-c-send" });
  newConn = await connectToolClient(deps, { transportSessionId: "rc-c-new" });
  identityStore.bind("rc-c-lead", { sessionKey: "xc:default:ldr", teamId: "default", name: "ldr", agentKey: "ldr", sessionId: SID_LEAD, role: "worker", boundAt: now });
  // 主控发消息用的另一条连接（同身份、不同连接键）。
  identityStore.bind("rc-c-send", { sessionKey: "xc:default:ldr", teamId: "default", name: "ldr", agentKey: "ldr", sessionId: SID_LEAD, role: "worker", boundAt: now });
  // 新持有者：重供给后的新会话（生产经 wakeToken 注册；夹具按同形状绑定）。
  identityStore.bind("rc-c-new", { sessionKey: "xc:default:m1", teamId: "default", name: "m1", agentKey: "m1", sessionId: SID_NEW, role: "worker", boundAt: now });
});

afterEach(async () => {
  await leadConn.close();
  await sendConn.close();
  await newConn.close();
  identityStore.unbind("rc-c-lead");
  identityStore.unbind("rc-c-send");
  identityStore.unbind("rc-c-new");
  vi.restoreAllMocks();
  restoreEnv();
  rmSync(root, { recursive: true, force: true });
  rmSync(peerRoot, { recursive: true, force: true });
});

/** 停员 + 重供给，等到花名 m1 的成员行改绑到新 sid（后台预算内完成）。 */
async function stopAndReprovision(): Promise<void> {
  const stop = await callTool(leadConn.client, "xc_team", { action: "member-stop", name: "m1", reason: "换人" });
  expect(stop.isError, JSON.stringify(toolPayload(stop))).toBeFalsy();
  const add = await callTool(leadConn.client, "xc_team", { action: "member-add", name: "m1" });
  expect(add.isError, JSON.stringify(toolPayload(add))).toBeFalsy();
  for (let i = 0; i < 200; i += 1) {
    const team = await readTeam(stateRoot, "default");
    const row = team?.members.find((m) => m.key === "m1");
    if (row !== undefined && row.sessionId === SID_NEW && row.state === "ready") return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`reprovision did not land: ${JSON.stringify(await readTeam(stateRoot, "default"))}`);
}

/** 引擎日志里的 post-provision-wake 行（成员 m1），就绪行落盘后最多再等 3s。 */
async function waitForPostProvisionWake(): Promise<Record<string, unknown> | undefined> {
  for (let i = 0; i < 300; i += 1) {
    const events = await readEngineEvents();
    const line = events.find((e) => e["event"] === "post-provision-wake" && e["name"] === "m1");
    if (line !== undefined) return line;
    await new Promise((r) => setTimeout(r, 10));
  }
  return undefined;
}

async function readEngineEvents(): Promise<Array<Record<string, unknown>>> {
  const file = join(stateRoot, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
}

/** m1 邮箱里正文帧类型是 shutdown-request 的那一行（停员时写入的停机命令）。 */
async function findShutdownFrame(): Promise<TeamMessage | undefined> {
  const rows = await readMailbox(stateRoot, "default", "m1");
  return rows.find((m) => {
    const cls = classifyFrame(m.content);
    return cls.kind === "frame" && cls.frameType === "shutdown-request";
  });
}

/** 帧是否「现行未读」（未读 ∧ 未丢弃 ∧ isCurrentMail——与各观测面同口径）。 */
async function isCurrentUnread(message: TeamMessage): Promise<boolean> {
  if (message.readAt !== undefined || message.discardedAt !== undefined) return false;
  const team = await readTeam(stateRoot, "default");
  return team !== undefined && isCurrentMail(team, message);
}

// ---------------------------------------------------------------------------
// 真实钩子驱动（每次驱动重新导入钩子模块；上下文钉到临时根，stdin 打桩）
// ---------------------------------------------------------------------------

interface HookHandle {
  shared: typeof import("../hooks/shared.js");
  stop: typeof import("../hooks/stop.js");
  setSession(sid: string | undefined, event: string): void;
}

/**
 * 重新导入钩子模块族：resetModules 后 shared 与 stop.js 同一新鲜实例；
 * stop.js import 时自启 runStopHookGuarded——先用 sessionId=undefined 让自启空跑，
 * 之后经 setSession 换目标会话号再显式驱动。
 */
async function loadHookModules(): Promise<HookHandle> {
  vi.resetModules();
  const shared = await import("../hooks/shared.js");
  let inputSessionId: string | undefined;
  vi.spyOn(shared, "readStdinPayload").mockImplementation(() => inputSessionId === undefined ? undefined : ({
    raw: { session_id: inputSessionId },
    str: () => inputSessionId,
  }));
  const resolveSpy = vi.spyOn(shared, "resolveHookContext");
  const setSession = (sid: string | undefined, event: string): void => {
    inputSessionId = sid;
    resolveSpy.mockReturnValue({
      workspace: root, stateRoot, sessionId: sid, event,
    } as HookContext);
  };
  setSession(undefined, "Stop");
  const stop = await import("../hooks/stop.js");
  return { shared, stop, setSession };
}

/** 驱动回合开始钩子：prompt-submit.js import 时自启 main()，本驱动即该自启回合。 */
async function driveSubmitHook(hooks: HookHandle, sid: string): Promise<string[]> {
  hooks.setSession(sid, "UserPromptSubmit");
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  });
  try {
    await import("../hooks/prompt-submit.js");
    for (let i = 0; i < 100 && writes.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    return writes;
  } finally {
    spy.mockRestore();
  }
}

/** 驱动回合结束钩子：直接调用 runStopHook（stop.ts 的真实入口）。 */
async function driveStopHook(hooks: HookHandle, sid: string): Promise<string[]> {
  hooks.setSession(sid, "Stop");
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  });
  try {
    await hooks.stop.runStopHook();
    await new Promise((resolve) => setTimeout(resolve, 20));
    return writes;
  } finally {
    spy.mockRestore();
  }
}

/** 钩子 stdout 各行的 additionalContext 拼接（Stop 钩子的 decision 行除外）。 */
function additionalContextOf(writes: readonly string[]): string {
  return writes
    .map((chunk) => {
      try {
        const parsed = JSON.parse(chunk) as { additionalContext?: string };
        return typeof parsed.additionalContext === "string" ? parsed.additionalContext : "";
      } catch {
        return "";
      }
    })
    .join("\n");
}

describe("v0.10.10-04：停员重供给后旧停机命令与旧会话钩子", () => {
  it("C1 新持有者的待处理未读里不应有上一任的停机命令", async () => {
    await stopAndReprovision();

    // 读引擎日志：post-provision-wake 的 backlog 数值。
    const wake = await waitForPostProvisionWake();
    const frameBefore = await findShutdownFrame();
    expect(frameBefore, "停员应已在 m1 邮箱留下一帧 shutdown-request").toBeDefined();
    const invalidated = (await readEngineEvents()).filter((event) => event["event"] === "member-provision-shutdown-invalidated");
    expect(invalidated).toHaveLength(1);
    expect(Object.keys(invalidated[0]!).sort()).toEqual(
      ["ts", "event", "teamId", "name", "previousSessionId", "sessionId", "messageIds", "reason"].sort(),
    );
    expect(invalidated[0]).toMatchObject({
      event: "member-provision-shutdown-invalidated", teamId: "default", name: "m1",
      previousSessionId: SID_OLD, sessionId: SID_NEW, reason: "superseded-holder-shutdown",
    });
    expect(invalidated[0]!["messageIds"]).toEqual([frameBefore!.id]);
    const beforeCurrent = await isCurrentUnread(frameBefore!);
    console.log(
      `[C1] post-provision-wake: backlog=${JSON.stringify(wake?.["backlog"])} delivered=${JSON.stringify(wake?.["delivered"])}` +
      `；读箱前停机帧: readAt=${JSON.stringify(frameBefore!.readAt)} discardedAt=${JSON.stringify(frameBefore!.discardedAt)}` +
      ` deliveredAt=${JSON.stringify(frameBefore!.deliveredAt)} 现行未读=${beforeCurrent}`,
    );

    // 新持有者读箱。
    const inbox = await callTool(newConn.client, "xc_read", { scope: "inbox" });
    expect(inbox.isError, JSON.stringify(toolPayload(inbox))).toBeFalsy();
    const messages = toolPayload(inbox)["messages"] as Array<Record<string, unknown>>;
    const shutdownReturned = messages.filter((m) => {
      if (typeof m["content"] !== "string") return false;
      const cls = classifyFrame(m["content"]);
      return cls.kind === "frame" && cls.frameType === "shutdown-request";
    });
    console.log(`[C1] 新持有者读箱返回 ${messages.length} 条，其中 shutdown-request ${shutdownReturned.length} 条`);

    // 读箱后停机帧的落盘状态（作废/标史才算收口；被新持有者消费即缺陷）。
    const frameAfter = await findShutdownFrame();
    const afterCurrent = frameAfter === undefined ? false : await isCurrentUnread(frameAfter);
    console.log(
      `[C1] 读箱后停机帧: readAt=${JSON.stringify(frameAfter?.readAt)} discardedAt=${JSON.stringify(frameAfter?.discardedAt)}` +
      ` consumedAt=${JSON.stringify(frameAfter?.consumedAt)} 现行未读=${afterCurrent}`,
    );

    const failures: string[] = [];
    if (shutdownReturned.length > 0) {
      failures.push(`新持有者的 xc_read 返回了上一任的停机命令（${shutdownReturned.length} 帧，首帧 id=${String(shutdownReturned[0]?.["id"])}）`);
    }
    if (frameAfter === undefined) {
      failures.push("读箱后 m1 邮箱里找不到 shutdown-request 帧");
    } else if (!(frameAfter.readAt === undefined && !afterCurrent)) {
      failures.push(
        `停机命令未按作废/标史收口（readAt=${String(frameAfter.readAt)} discardedAt=${String(frameAfter.discardedAt)} 现行未读=${afterCurrent}）`,
      );
    }
    expect(failures, "正式契约断言").toEqual([]);
  });

  it("C2 旧会话号的钩子不应再解析到这个花名、不应改写新持有者的消息标记", async () => {
    // 承接 C1 的盘面：停员重供给后，新持有者读箱（消费掉停机帧的路径同 C1）。
    await stopAndReprovision();
    const inbox = await callTool(newConn.client, "xc_read", { scope: "inbox" });
    expect(inbox.isError, JSON.stringify(toolPayload(inbox))).toBeFalsy();

    // 往 m1 的邮箱追加一封发给新持有者的普通未读消息，记下它的 id。
    const marker = "复现C给新持有者的普通未读消息正文rc-c2";
    const relay = await callTool(sendConn.client, "xc_relay", { to: "m1", msg: marker, delivery: "mailbox" });
    expect(relay.isError, JSON.stringify(toolPayload(relay))).toBeFalsy();
    const fresh = (await readMailbox(stateRoot, "default", "m1")).find((m) => m.content.includes(marker));
    expect(fresh, "主控发给新持有者的普通消息应已落 m1 邮箱").toBeDefined();
    const freshId = fresh!.id;

    // 旧会话号的名字解析：names.json 已改绑新会话号，不应再经会话记录回退到花名。
    const boundOld = await boundNamesForSession(stateRoot, SID_OLD);
    console.log(`[C2] boundNamesForSession(旧会话号)=${JSON.stringify(boundOld)}`);
    const failures: string[] = [];
    if (boundOld.length > 0) {
      failures.push(`旧会话号的 boundNamesForSession 返回 ${JSON.stringify(boundOld)}（应为空数组）`);
    }

    // 旧会话号的回合开始钩子：不应给新持有者的未读注入摘要、不应盖消费章。
    const hooks = await loadHookModules();
    const submitOut = await driveSubmitHook(hooks, SID_OLD);
    const submitContext = additionalContextOf(submitOut);
    const freshAfterSubmit = (await readMailbox(stateRoot, "default", "m1")).find((m) => m.id === freshId);
    console.log(
      `[C2] 旧会话号回合开始钩子: additionalContext 命中新消息标记=${submitContext.includes(marker)}` +
      `；新消息 consumedAt=${JSON.stringify(freshAfterSubmit?.consumedAt)}`,
    );
    if (submitContext.includes(marker)) {
      failures.push("旧会话号的回合开始钩子把新持有者的未读摘要注进了 additionalContext");
    }
    if (freshAfterSubmit?.consumedAt !== undefined) {
      failures.push(`旧会话号的回合开始钩子给新持有者的消息盖了 consumedAt=${String(freshAfterSubmit.consumedAt)}`);
    }

    // 旧会话号的回合结束钩子：不应给新持有者的消息盖拦截章。
    const stopOut = await driveStopHook(hooks, SID_OLD);
    const stopContext = additionalContextOf(stopOut);
    const freshAfterStop = (await readMailbox(stateRoot, "default", "m1")).find((m) => m.id === freshId);
    const guardedTotal = (await readMailbox(stateRoot, "default", "m1")).filter((m) => m.guardAt !== undefined).length;
    console.log(
      `[C2] 旧会话号回合结束钩子: additionalContext 命中新消息标记=${stopContext.includes(marker)}` +
      `；新消息 guardAt=${JSON.stringify(freshAfterStop?.guardAt)}；m1 邮箱盖 guardAt 的帧数=${guardedTotal}`,
    );
    if (freshAfterStop?.guardAt !== undefined) {
      failures.push(`旧会话号的回合结束钩子给新持有者的消息盖了 guardAt=${String(freshAfterStop.guardAt)}`);
    }

    expect(failures, "正式契约断言").toEqual([]);
  });

  it("C0 对照：新会话号的钩子照常解析花名并注入新持有者的未读摘要", async () => {
    await stopAndReprovision();
    const inbox = await callTool(newConn.client, "xc_read", { scope: "inbox" });
    expect(inbox.isError, JSON.stringify(toolPayload(inbox))).toBeFalsy();
    const marker = "复现C对照新持有者的普通未读消息正文rc-c0";
    const relay = await callTool(sendConn.client, "xc_relay", { to: "m1", msg: marker, delivery: "mailbox" });
    expect(relay.isError, JSON.stringify(toolPayload(relay))).toBeFalsy();

    const boundNew = await boundNamesForSession(stateRoot, SID_NEW);
    expect(boundNew, "C0：新会话号应解析到花名 m1").toContain("m1");

    const hooks = await loadHookModules();
    const submitOut = await driveSubmitHook(hooks, SID_NEW);
    const submitContext = additionalContextOf(submitOut);
    expect(submitContext, "C0：回合开始钩子应含新持有者的未读摘要").toContain(marker);

    const stopOut = await driveStopHook(hooks, SID_NEW);
    const fresh = (await readMailbox(stateRoot, "default", "m1")).find((m) => m.content.includes(marker));
    expect(fresh, "C0：对照消息应在 m1 邮箱里").toBeDefined();
    expect(fresh!.guardAt, "C0：普通消息不进拦截章面").toBeUndefined();
    console.log(
      `[C0] 新会话号钩子照常：submit 命中标记=${submitContext.includes(marker)}，stop 命中标记=${additionalContextOf(stopOut).includes(marker)}`,
    );
  });
});
