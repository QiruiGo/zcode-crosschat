/**
 * v0.10.10-02（恢复排队与直接唤醒）：恢复路径不再用拒绝堵——主控解除暂停时，
 * 成员名下已有别的执行单则默认**排队**（回 claimed、未开工，回执/通知带
 * queuedBehind）；解除后的直接唤醒门按真实原因分流（repooled / no-notice /
 * no-session-id / member-state / turn-running），恢复类唤醒提示改指路任务板
 * 取 attemptId 后 xc_report(in_progress) 继续（不再要求直接 xc_claim）。
 *
 * 工具层全部走真实 MCP 入口（McpServer + Client + InMemoryTransport）；夹具照
 * 66-P0核实 repro 02-restore-slot：T1 先建并暂停、T2 后建且仅已认领（blocked 不占
 * 可执行槽）。stateRoot/peer 根/HOME 系全部钉临时目录，不触真实用户目录与真实
 * peer 注册表；XC_WAKE_ENABLED=false 不真 spawn（attemptWake 替身转调真实现，
 * 只注入 spawn 并捕获 prompt，照 tools-team-v096-o3.test.ts 同款）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { newTeamState, orderedExecutingTasks, readTeam, writeTeam } from "../core/teamstate.js";
import { readMailbox } from "../core/mailbox.js";
import * as mailboxModule from "../core/mailbox.js";
import { markSessionIdle, writeSession } from "../core/registry.js";
import type { TeamMember } from "../core/types.js";
import type { ToolDeps } from "./core.js";
import type { CapacitySample } from "../core/capacity.js";
import type { SpawnResumeOptions, SpawnResumeResult } from "../engine/resume-cli.js";

/** 每次真到达 spawn 的唤醒：场景 + 捕获的 prompt（断言锚点）。 */
const spawnedPrompts: Array<{ reason: string; prompt: string }> = [];

// attemptWake 替身：转调真 attemptWake（闸/票据/生命周期判据真跑），只注入测试 I/O 面
// （容量恒绿 + spawn 假实现；spawn 里把 opts.prompt 存进数组）——v096-o3 同纪律。
vi.mock("../engine/wake.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/wake.js")>();
  return {
    ...actual,
    attemptWake: vi.fn(async (req: Parameters<typeof actual.attemptWake>[0]) => {
      const greenSample: CapacitySample = {
        sampledAt: Date.now(),
        totalBytes: 16 * 1024 ** 3,
        freeBytes: 8 * 1024 ** 3,
        watermark: 0.5,
        steadyTreeBytes: 1 * 1024 ** 3,
        headlessTurnCount: 0,
        headlessTurnMaxRssBytes: null,
        degraded: null,
      };
      return actual.attemptWake({
        ...req,
        capacitySample: greenSample,
        watchWindowMs: 0,
        lifecyclePollMs: 20,
        // 用例结束前不留下仍在写生命周期的监视器，避免删除临时根后又被重建。
        lifecycleWindowMs: 0,
        spawn: (opts: SpawnResumeOptions): SpawnResumeResult => {
          spawnedPrompts.push({ reason: req.reason, prompt: opts.prompt });
          opts.onHelperSpawned?.(4242); // 启动证据 → startConfirmed=true
          return { pid: 5150, logFile: opts.logFile };
        },
      });
    }),
  };
});

const HOME_KEYS = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"] as const;

let root: string;
let stateRoot: string;
let peerRoot: string;
let deps: ToolDeps;
let client: Client;
let closeClient: () => Promise<void>;
let savedEnv: Record<string, string | undefined>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "xc-v01010-rq-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = mkdtempSync(join(tmpdir(), "xc-v01010-rq-peers-"));
  // 假 HOME 四件套 + HOMEDRIVE/HOMEPATH 盘符对（同 blocked-mail-binding 的钉法）。
  const fakeHome = join(root, "home");
  mkdirSync(join(fakeHome, "AppData", "Roaming"), { recursive: true });
  mkdirSync(join(fakeHome, "AppData", "Local"), { recursive: true });
  savedEnv = {};
  for (const key of HOME_KEYS) {
    savedEnv[key] = process.env[key];
    process.env[key] = key === "APPDATA" ? join(fakeHome, "AppData", "Roaming")
      : key === "LOCALAPPDATA" ? join(fakeHome, "AppData", "Local")
      : key === "HOMEDRIVE" ? fakeHome.slice(0, 2)
      : key === "HOMEPATH" ? fakeHome.slice(2)
      : fakeHome;
  }
  spawnedPrompts.length = 0;
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  const members: TeamMember[] = [
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
    { key: "c", sessionId: "sess_c", role: "worker", joinedAt: now, lastSeen: now },
  ];
  team.members.push(...members);
  await writeTeam(stateRoot, team);
  for (const sid of ["sess_a", "sess_b", "sess_c"]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  }
  as("a");
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
  });
  client = connection.client;
  closeClient = connection.close;
});

afterEach(async () => {
  try {
    await closeClient();
  } finally {
    identityStore.unbind("__stdio__");
    for (const key of HOME_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(peerRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** 真实客户端的连接键恒为 "__stdio__"——换绑即换操作者。 */
function as(name: "a" | "b" | "c"): void {
  identityStore.unbind("__stdio__");
  identityStore.bind("__stdio__", {
    sessionKey: `xc:default:${name}`, teamId: "default", name, agentKey: name,
    sessionId: `sess_${name}`, role: name === "a" ? "peer" : "worker", boundAt: Date.now(),
  });
}

async function dispatchAsB(title: string): Promise<string> {
  as("a");
  const res = await callTool(client, "xc_dispatch", { to: "b", title, prompt: `做 ${title}` });
  expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
  return toolPayload(res)["taskId"] as string;
}

async function claimAsB(taskId: string): Promise<string> {
  as("b");
  const claim = await callTool(client, "xc_claim", { taskId });
  expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();
  return toolPayload(claim)["attemptId"] as string;
}

async function claimAndStartAsB(taskId: string): Promise<string> {
  const attemptId = await claimAsB(taskId);
  as("b");
  const started = await callTool(client, "xc_report", { taskId, attemptId, status: "in_progress" });
  expect(started.isError, JSON.stringify(toolPayload(started))).toBeFalsy();
  return attemptId;
}

async function unblockAs(actor: "a" | "b" | "c", taskId: string) {
  as(actor);
  return callTool(client, "xc_team", { action: "unblock", taskId });
}

async function taskOf(taskId: string) {
  const team = (await readTeam(stateRoot, "default"))!;
  return team.tasks.find((t) => t.id === taskId)!;
}

/** b 的收件箱里最新一帧 unblock-notice（正文 JSON 解析后返回）。 */
async function unblockNoticeOfB(): Promise<Record<string, unknown> | undefined> {
  const rows = (await readMailbox(stateRoot, "default", "b")).filter((m) => m.content.includes("unblock-notice"));
  if (rows.length === 0) return undefined;
  try {
    return JSON.parse(rows.at(-1)!.content) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function snapshotOpenTaskOf(memberKey: string): string | null | undefined {
  const file = join(stateRoot, "teams", "default", "snapshot.json");
  if (!existsSync(file)) return undefined;
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { members?: Array<{ key: string; openTaskId?: string | null }> };
  return parsed.members?.find((m) => m.key === memberKey)?.openTaskId;
}

function humanLine(res: { content: Array<{ type: string; text?: string }> }): string {
  return res.content.find((c) => c.type === "text")?.text ?? "";
}

/** 在工作区内写一个证据文件（completed 回单的门），返回绝对路径。 */
function evidenceFile(name: string): string {
  const path = join(root, name);
  writeFileSync(path, `evidence for ${name}\n`, "utf8");
  return path;
}

/** 把工作区唤醒开关写开（config.json 文件层）——W1 等需要 spawn 真到达的用例。 */
function enableWakeByConfig(): void {
  writeFileSync(join(stateRoot, "config.json"), JSON.stringify({ wake_enabled: true }), "utf8");
}

/** 直改任务板（D/W 组的夹具手术）。 */
async function mutateTeam(fn: (team: NonNullable<Awaited<ReturnType<typeof readTeam>>>) => void): Promise<void> {
  const team = (await readTeam(stateRoot, "default"))!;
  fn(team);
  await writeTeam(stateRoot, team);
}

/** 前置夹具（照 66-P0核实 repro 02-restore-slot）：T1 先建并暂停、T2 后建且仅已认领。 */
async function blockedPlusExecuting(): Promise<{ t1: string; attempt1: string; t2: string }> {
  const t1 = await dispatchAsB("会被阻塞的单");
  const attempt1 = await claimAndStartAsB(t1);
  as("b");
  const blocked = await callTool(client, "xc_report", { taskId: t1, attemptId: attempt1, status: "blocked", error: "等上游裁决" });
  expect(blocked.isError, JSON.stringify(toolPayload(blocked))).toBeFalsy();
  expect((await taskOf(t1)).status).toBe("blocked");
  const t2 = await dispatchAsB("阻塞期间领的新单");
  await claimAsB(t2);
  expect((await taskOf(t2)).status).toBe("claimed");
  return { t1, attempt1, t2 };
}

describe("v0.10.10-02：路径与排队（真实 MCP 入口）", () => {
  it("P1 路径 A 排队：创建者 unblock → claimed + queuedBehind=[T2]；通知帧带 queuedBehind", async () => {
    const { t1, t2 } = await blockedPlusExecuting();
    const res = await unblockAs("a", t1); // a 是 T1 创建者（权限闸放行到状态层）
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    const payload = toolPayload(res);
    expect(payload["status"]).toBe("claimed");
    expect(payload["queuedBehind"]).toEqual([t2]);
    expect((await taskOf(t1)).status).toBe("claimed");
    expect((await taskOf(t2)).status).toBe("claimed");
    const notice = await unblockNoticeOfB();
    expect(notice).toBeDefined();
    expect(notice!["taskId"]).toBe(t1);
    expect(notice!["queuedBehind"]).toEqual([t2]);
    expect(humanLine(res)).toContain(
      `Task ${t1} unblocked and queued behind ${t2} (status=claimed, not started; the member may xc_report(in_progress) to run it in parallel); notice `,
    );
  });

  it("P2 路径 B 原夹具（T2 仅已认领）：成员自解 T1 成功，两张各归各位（基线钉桩）", async () => {
    const { t1, attempt1, t2 } = await blockedPlusExecuting();
    as("b");
    const resume = await callTool(client, "xc_report", { taskId: t1, attemptId: attempt1, status: "in_progress" });
    expect(resume.isError, JSON.stringify(toolPayload(resume))).toBeFalsy();
    expect(toolPayload(resume)["remainingExecutingTasks"]).toBeUndefined();
    expect((await taskOf(t1)).status).toBe("in_progress");
    expect((await taskOf(t2)).status).toBe("claimed");
  });

  it("P3 路径 B 变体（T2 已报进行中）：自解成功，两张都 in_progress（基线钉桩）", async () => {
    const { t1, attempt1, t2 } = await blockedPlusExecuting();
    const attempt2 = (await taskOf(t2)).attemptId!; // 夹具已认领，直接取 attempt
    as("b");
    const started = await callTool(client, "xc_report", { taskId: t2, attemptId: attempt2, status: "in_progress" });
    expect(started.isError, JSON.stringify(toolPayload(started))).toBeFalsy();
    const resume = await callTool(client, "xc_report", { taskId: t1, attemptId: attempt1, status: "in_progress" });
    expect(resume.isError, JSON.stringify(toolPayload(resume))).toBeFalsy();
    expect((await taskOf(t1)).status).toBe("in_progress");
    expect((await taskOf(t2)).status).toBe("in_progress");
  });

  it("P5 路径 A 排队后成员显式报进行中：成功并行，T2 仍 claimed", async () => {
    const { t1, attempt1, t2 } = await blockedPlusExecuting();
    const queued = await unblockAs("a", t1);
    expect(toolPayload(queued)["queuedBehind"]).toEqual([t2]);
    as("b");
    const parallel = await callTool(client, "xc_report", { taskId: t1, attemptId: attempt1, status: "in_progress" });
    expect(parallel.isError, JSON.stringify(toolPayload(parallel))).toBeFalsy();
    expect(toolPayload(parallel)).toMatchObject({ taskId: t1, status: "in_progress", wakeBack: "mailbox" });
    expect((await taskOf(t1)).status).toBe("in_progress");
    expect((await taskOf(t2)).status).toBe("claimed");
  });

  it("P4 成员没有其他执行单：unblock 回 preBlockedStatus（in_progress），无 queuedBehind（钉桩）", async () => {
    const t1 = await dispatchAsB("会被阻塞的单");
    const attempt1 = await claimAndStartAsB(t1);
    as("b");
    const blocked = await callTool(client, "xc_report", { taskId: t1, attemptId: attempt1, status: "blocked", error: "等上游裁决" });
    expect(blocked.isError).toBeFalsy();
    const res = await unblockAs("a", t1);
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    const payload = toolPayload(res);
    expect(payload["status"]).toBe("in_progress"); // 回暂停前的状态，不排队
    expect(payload["queuedBehind"]).toBeUndefined();
    const notice = await unblockNoticeOfB();
    expect(notice).toBeDefined();
    expect("queuedBehind" in notice!).toBe(false); // 不排队时正文键集不变
  });
});

describe("v0.10.10-02：执行顺序与接续", () => {
  it("S1 两张都已认领（P1 之后）：接手包 self 视角的建议里「执行顺序」T2 在前、T1 在后", async () => {
    const { t1, t2 } = await blockedPlusExecuting();
    await unblockAs("a", t1);
    as("b");
    const res = await callTool(client, "xc_read", { scope: "handoff" });
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    const payload = toolPayload(res);
    const suggestions = (payload["suggestions"] as string[]).join("\n");
    expect(suggestions).toContain(`执行顺序：先做 ${t2}，再做 ${t1}（attemptId 从 xc_overview 任务板取）`);
    // 任务列表序：进行中/已认领按执行顺序排，暂停殿后——此处两张执行单，T2 在前。
    const tasks = (payload["tasks"] as Array<{ taskId: string }>).map((t) => t.taskId);
    expect(tasks).toEqual([t2, t1]);
  });

  it("S2 三张连续恢复：Ta 排在 [T2] 后、Tb 排在 [T2, Ta] 后；接手包顺序 T2、Ta、Tb", async () => {
    const ta = await dispatchAsB("A 单");
    const attemptA = await claimAsB(ta);
    as("b");
    expect((await callTool(client, "xc_report", { taskId: ta, attemptId: attemptA, status: "blocked", error: "暂停 A" })).isError).toBeFalsy();
    const tb = await dispatchAsB("B 单");
    const attemptB = await claimAsB(tb);
    as("b");
    expect((await callTool(client, "xc_report", { taskId: tb, attemptId: attemptB, status: "blocked", error: "暂停 B" })).isError).toBeFalsy();
    const t2 = await dispatchAsB("执行中的单");
    await claimAndStartAsB(t2);

    const resA = await unblockAs("a", ta);
    expect(toolPayload(resA)["queuedBehind"]).toEqual([t2]);
    const resB = await unblockAs("a", tb);
    expect(toolPayload(resB)["queuedBehind"]).toEqual([t2, ta]);

    as("b");
    const handoff = await callTool(client, "xc_read", { scope: "handoff" });
    const tasks = (toolPayload(handoff)["tasks"] as Array<{ taskId: string }>).map((t) => t.taskId);
    expect(tasks).toEqual([t2, ta, tb]);
  });

  it("S3 前单完成：P1 之后报 T2 完成 → 回执带 remainingExecutingTasks=[T1]，人可读行提到 T1", async () => {
    const { t1, t2 } = await blockedPlusExecuting();
    await unblockAs("a", t1);
    const attempt2 = (await taskOf(t2)).attemptId!;
    as("b");
    const started = await callTool(client, "xc_report", { taskId: t2, attemptId: attempt2, status: "in_progress" });
    expect(started.isError, JSON.stringify(toolPayload(started))).toBeFalsy();
    const done = await callTool(client, "xc_report", {
      taskId: t2, attemptId: attempt2, status: "completed",
      result: "T2 完成", evidence: [{ path: evidenceFile("evidence-s3.txt") }],
    });
    expect(done.isError, JSON.stringify(toolPayload(done))).toBeFalsy();
    const payload = toolPayload(done);
    expect(payload["remainingExecutingTasks"]).toEqual([t1]);
    expect((await taskOf(t1)).status).toBe("claimed");
    const line = (done.content.find((c) => c.type === "text")?.text) ?? "";
    expect(line).toContain(`名下还有执行任务：${t1}`);
    expect(line).toContain("先做排在最前的那张；每张先从 xc_overview 任务板取 attemptId 并核对属主是你，xc_report(in_progress) 后再做");
  });

  it("S4 前单再次暂停：P1 之后报 T2 暂停 → remainingExecutingTasks=[T1]；快照与接手包都指向 T1", async () => {
    const { t1, t2 } = await blockedPlusExecuting();
    await unblockAs("a", t1);
    const attempt2 = (await taskOf(t2)).attemptId!;
    as("b");
    const paused = await callTool(client, "xc_report", { taskId: t2, attemptId: attempt2, status: "blocked", error: "再等一次" });
    expect(paused.isError, JSON.stringify(toolPayload(paused))).toBeFalsy();
    expect(toolPayload(paused)["remainingExecutingTasks"]).toEqual([t1]);
    const t3 = await dispatchAsB("待领的单"); // 让单在途规则行出现（点名单槽指针指向谁）
    as("a");
    expect((await callTool(client, "xc_overview", { view: "team" })).isError).toBeFalsy();
    expect(snapshotOpenTaskOf("b")).toBe(t1);
    as("b");
    const handoff = await callTool(client, "xc_read", { scope: "handoff" });
    const suggestions = (toolPayload(handoff)["suggestions"] as string[]).join("\n");
    expect(suggestions).toContain(`单在途任务规则：先 xc_report 收尾当前任务（${t1}）再认领 ${t3}`);
  });

  it("S6 唯一执行单完成：回执不出 remainingExecutingTasks 键", async () => {
    const taskId = await dispatchAsB("唯一的单");
    const attemptId = await claimAndStartAsB(taskId);
    as("b");
    const done = await callTool(client, "xc_report", {
      taskId, attemptId, status: "completed", result: "完成", evidence: [{ path: evidenceFile("evidence-s6.txt") }],
    });
    expect(done.isError, JSON.stringify(toolPayload(done))).toBeFalsy();
    expect("remainingExecutingTasks" in toolPayload(done)).toBe(false);
  });

  it("S7 拨时钟复现锁外取时刻：回执、通知、板序、接手包与 openTaskId 四面一致", async () => {
    const { t1, t2 } = await blockedPlusExecuting();
    const frontClaimTs = (await taskOf(t2)).history.filter((h) => h.event === "claimed").at(-1)!.ts;
    const clock = vi.spyOn(Date, "now").mockReturnValue(frontClaimTs - 5_000);
    let queued: Awaited<ReturnType<typeof unblockAs>>;
    try {
      queued = await unblockAs("a", t1);
    } finally {
      clock.mockRestore();
    }
    expect(queued.isError, JSON.stringify(toolPayload(queued))).toBeFalsy();
    expect(toolPayload(queued)["queuedBehind"]).toEqual([t2]);
    expect((await unblockNoticeOfB())!["queuedBehind"]).toEqual([t2]);
    const team = (await readTeam(stateRoot, "default"))!;
    expect(orderedExecutingTasks(team.tasks, "b").map((t) => t.id)).toEqual([t2, t1]);
    expect((await taskOf(t1)).history.at(-1)!.ts).toBeGreaterThanOrEqual(frontClaimTs);
    expect(snapshotOpenTaskOf("b")).toBe(t2);
    as("b");
    const handoff = await callTool(client, "xc_read", { scope: "handoff" });
    const suggestions = (toolPayload(handoff)["suggestions"] as string[]).join("\n");
    expect(suggestions).toContain(`执行顺序：先做 ${t2}，再做 ${t1}`);
  });

  it("R16 排队单直接报完成会被拒；唤醒指引明确各先报进行中", async () => {
    const { t1, attempt1, t2 } = await blockedPlusExecuting();
    await markSessionIdle(stateRoot, "sess_b");
    enableWakeByConfig();
    const queued = await unblockAs("a", t1);
    expect(toolPayload(queued)["queuedBehind"]).toEqual([t2]);
    const prompt = spawnedPrompts.at(-1)!.prompt;
    expect(prompt).toContain(`任务 ${t1} 已恢复并排在任务 ${t2} 之后（你已持有它）：不要 xc_claim；先做完 ${t2}，再做它（确认互不冲突也可以并行）；这些任务的 attemptId 都从 xc_overview 任务板取，核对属主是你，各先 xc_report(in_progress) 再做。顺手 xc_read({scope:"inbox"}) 把箱里的解除通知读掉。`);
    as("b");
    const done = await callTool(client, "xc_report", {
      taskId: t1, attemptId: attempt1, status: "completed", result: "直接报完成", evidence: [{ path: evidenceFile("evidence-r16.txt") }],
    });
    expect(done.isError).toBe(true);
    expect(toolPayload(done)["error"]).toBe("illegal_transition");
  });

  it("S5 通知已读后重新接手：新连接同花名同会话注册 → 两张都在，建议有执行顺序；任务板 T1 带 attemptId", async () => {
    const { t1, t2 } = await blockedPlusExecuting();
    await unblockAs("a", t1);
    as("b");
    // 消费收件箱（吃掉派发信封与解除通知）。
    expect((await callTool(client, "xc_read", { scope: "inbox" })).isError).toBeFalsy();
    await closeClient();
    // 一条新连接以同一花名、同一会话号注册后接手。
    const connection = await connectToolClient({
      stateRoot, workspace: root,
      env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
    });
    client = connection.client;
    closeClient = connection.close;
    as("b");
    const registered = await callTool(client, "xc_identify", { name: "b", sessionId: "sess_b" });
    expect(registered.isError, JSON.stringify(toolPayload(registered))).toBeFalsy();
    const handoff = await callTool(client, "xc_read", { scope: "handoff" });
    expect(handoff.isError, JSON.stringify(toolPayload(handoff))).toBeFalsy();
    const payload = toolPayload(handoff);
    const ids = (payload["tasks"] as Array<{ taskId: string }>).map((t) => t.taskId);
    expect(ids).toEqual([t2, t1]);
    const suggestions = (payload["suggestions"] as string[]).join("\n");
    expect(suggestions).toContain(`执行顺序：先做 ${t2}，再做 ${t1}`);
    expect(suggestions).toContain("xc_overview");
    as("b");
    const board = await callTool(client, "xc_overview", { view: "team" });
    const boardTasks = toolPayload(board)["tasks"] as Array<{ id: string; attemptId: string | null }>;
    const t1Row = boardTasks.find((t) => t.id === t1)!;
    expect(typeof t1Row.attemptId).toBe("string");
    expect(t1Row.attemptId!.length).toBeGreaterThan(0);
  });
});

describe("v0.10.10-02：快照的两个写入者", () => {
  it("V1 解除/查板/接手包三面同序：openTaskId 与建议都指向 T2", async () => {
    const { t1, t2 } = await blockedPlusExecuting();
    const res = await unblockAs("a", t1);
    expect(res.isError).toBeFalsy();
    // 1. 解除返回后（unblock 锁外刷快照）：成员 b 的 openTaskId 是 T2。
    expect(snapshotOpenTaskOf("b")).toBe(t2);
    // 2. 查板写快照（tools-overview 的成员列表）：仍是 T2。
    as("a");
    expect((await callTool(client, "xc_overview", { view: "team" })).isError).toBeFalsy();
    expect(snapshotOpenTaskOf("b")).toBe(t2);
    // 3. 接手包 self 视角：单槽指针与建议点名的都是 T2（补一张待领单让单在途规则行出现）。
    const t3 = await dispatchAsB("待领的单");
    expect((await taskOf(t3)).status).toBe("pending");
    as("b");
    const selfView = await callTool(client, "xc_read", { scope: "handoff" });
    const selfSuggestions = (toolPayload(selfView)["suggestions"] as string[]).join("\n");
    expect(selfSuggestions).toContain(`单在途任务规则：先 xc_report 收尾当前任务（${t2}）再认领 ${t3}`);
    expect(selfSuggestions).toContain(`执行顺序：先做 ${t2}，再做 ${t1}`);
    // 4. 成员视角建议同样点名 T2；任务视角（待领单）的规则行点名 myOpenTaskId=T2。
    const memberView = await callTool(client, "xc_read", { scope: "handoff", id: "b" });
    const memberSuggestions = (toolPayload(memberView)["suggestions"] as string[]).join("\n");
    expect(memberSuggestions).toContain(`单在途任务规则：b 需先 xc_report 收尾当前任务（${t2}）再认领 ${t3}`);
    const taskView = await callTool(client, "xc_read", { scope: "handoff", id: t3 });
    const taskSuggestions = (toolPayload(taskView)["suggestions"] as string[]).join("\n");
    expect(taskSuggestions).toContain(`先 xc_report 收尾 ${t2}`);
  });
});

describe("v0.10.10-02：解除后的直接唤醒门", () => {
  it("W1 成员空闲：attemptWake 恰被调用一次（unblock），prompt 是 resume 指引；delivered 取替身实际值", async () => {
    const { t1, t2 } = await blockedPlusExecuting(); // 夹具期闸关：零 spawn、零在途票据
    // 成员空闲：夹具的工具调用把会话记录自述成 running（本进程内无 Stop 钩子翻回），
    // 显式落一次 idle（markSessionIdle：记录 + 证言一起翻）。
    await markSessionIdle(stateRoot, "sess_b");
    enableWakeByConfig(); // 夹具后再开闸——unblock 的唤醒不受派单期在途票据干扰
    const before = spawnedPrompts.length;
    const res = await unblockAs("a", t1);
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    const { attemptWake } = await import("../engine/wake.js");
    const unblockCalls = vi.mocked(attemptWake)!.mock.calls.filter((c) => c[0]!.reason === "unblock");
    expect(unblockCalls).toHaveLength(1);
    expect(spawnedPrompts.length).toBe(before + 1);
    expect(spawnedPrompts.at(-1)!.reason).toBe("unblock");
    expect(spawnedPrompts.at(-1)!.prompt).toContain("不要 xc_claim");
    expect(spawnedPrompts.at(-1)!.prompt).not.toContain("直接 xc_claim");
    expect(spawnedPrompts.at(-1)!.prompt).toContain(
      `任务 ${t1} 已恢复并排在任务 ${t2} 之后（你已持有它）：不要 xc_claim；先做完 ${t2}，再做它（确认互不冲突也可以并行）；这些任务的 attemptId 都从 xc_overview 任务板取，核对属主是你，各先 xc_report(in_progress) 再做。顺手 xc_read({scope:"inbox"}) 把箱里的解除通知读掉。`,
    );
    const payload = toolPayload(res);
    expect(payload["delivered"]).toBe("wake"); // 替身实际返回（spawn 注入启动证据）
    expect(payload["startConfirmed"]).toBe(true);
    expect(payload["wakeSkipped"]).toBeUndefined();
  });

  it("W1b 纯恢复（无前单）：行动行用不依赖排队场景的说法，并提示顺手读箱", async () => {
    const taskId = await dispatchAsB("纯恢复单");
    const attemptId = await claimAndStartAsB(taskId);
    as("b");
    expect((await callTool(client, "xc_report", { taskId, attemptId, status: "blocked", error: "等" })).isError).toBeFalsy();
    await markSessionIdle(stateRoot, "sess_b");
    enableWakeByConfig();
    const res = await unblockAs("a", taskId);
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    expect(spawnedPrompts.at(-1)!.prompt).toContain(
      `任务 ${taskId} 已在你名下：不要 xc_claim；用 xc_overview 任务板取它当前的 attemptId，核对属主是你，先 xc_report(in_progress)，再继续做。顺手 xc_read({scope:"inbox"}) 把箱里的解除通知读掉。`,
    );
  });

  it("W2 成员回合进行中：不调 attemptWake；delivered=skipped、wakeSkipped=turn-running；通知在箱里未读", async () => {
    const { t1 } = await blockedPlusExecuting();
    // markSessionIdle 的反向写法：自述 running 且时刻可信。
    await writeSession(stateRoot, {
      sessionId: "sess_b", cwd: root, startedAt: Date.now() - 60_000, lastSeen: Date.now(),
      liveness: "running", livenessTs: Date.now(), lastEventTs: Date.now(),
    });
    const { attemptWake } = await import("../engine/wake.js");
    const callsBefore = vi.mocked(attemptWake)!.mock.calls.length;
    const res = await unblockAs("a", t1);
    expect(res.isError).toBeFalsy();
    expect(vi.mocked(attemptWake)!.mock.calls.length).toBe(callsBefore); // 一次都没多调
    const payload = toolPayload(res);
    expect(payload["delivered"]).toBe("skipped");
    expect(payload["wakeSkipped"]).toBe("turn-running");
    const line = (res.content.find((c) => c.type === "text")?.text) ?? "";
    expect(line).toContain("已入箱（未尝试唤醒：成员回合进行中）");
    expect(line).not.toContain("补醒");
    const rows = (await readMailbox(stateRoot, "default", "b")).filter((m) => m.content.includes("unblock-notice"));
    expect(rows.at(-1)!.readAt).toBeUndefined(); // 通知留箱未读
  });

  it("W3 成员行没有会话号：wakeSkipped=no-session-id（通知照常入箱）", async () => {
    const { t1 } = await blockedPlusExecuting();
    await mutateTeam((team) => {
      team.members.find((m) => m.key === "b")!.sessionId = "";
    });
    const { attemptWake } = await import("../engine/wake.js");
    const callsBefore = vi.mocked(attemptWake)!.mock.calls.length;
    const res = await unblockAs("a", t1);
    expect(res.isError).toBeFalsy();
    expect(vi.mocked(attemptWake)!.mock.calls.length).toBe(callsBefore);
    const payload = toolPayload(res);
    expect(payload["delivered"]).toBe("skipped");
    expect(payload["wakeSkipped"]).toBe("no-session-id");
    expect(await unblockNoticeOfB()).toBeDefined();
  });

  it("W4 成员状态挡唤醒（provisioning）：wakeSkipped=member-state", async () => {
    const { t1 } = await blockedPlusExecuting();
    await mutateTeam((team) => {
      team.members.find((m) => m.key === "b")!.state = "provisioning";
    });
    const { attemptWake } = await import("../engine/wake.js");
    const callsBefore = vi.mocked(attemptWake)!.mock.calls.length;
    const res = await unblockAs("a", t1);
    expect(res.isError).toBeFalsy();
    expect(vi.mocked(attemptWake)!.mock.calls.length).toBe(callsBefore);
    const payload = toolPayload(res);
    expect(payload["delivered"]).toBe("skipped");
    expect(payload["wakeSkipped"]).toBe("member-state");
  });

  it("W4b 成员已移除：并入 member-state，回执明说成员已移除", async () => {
    const { t1 } = await blockedPlusExecuting();
    await mutateTeam((team) => {
      team.members.find((m) => m.key === "b")!.state = "removed";
    });
    await writeSession(stateRoot, {
      sessionId: "sess_b", cwd: root, startedAt: Date.now() - 60_000, lastSeen: Date.now(),
      liveness: "running", livenessTs: Date.now(), lastEventTs: Date.now(),
    });
    const { attemptWake } = await import("../engine/wake.js");
    const callsBefore = vi.mocked(attemptWake)!.mock.calls.length;
    const res = await unblockAs("a", t1);
    expect(res.isError).toBeFalsy();
    expect(vi.mocked(attemptWake)!.mock.calls.length).toBe(callsBefore);
    expect(toolPayload(res)).toMatchObject({ delivered: "skipped", wakeSkipped: "member-state" });
    expect(humanLine(res)).toContain("成员已移除");
  });

  it("W5 成员行在锁外重读前缺失：走 member-state，不抛 TypeError", async () => {
    const { t1 } = await blockedPlusExecuting();
    const original = mailboxModule.appendMailboxLocked;
    const append = vi.spyOn(mailboxModule, "appendMailboxLocked").mockImplementation(async (...args) => {
      const result = await original(...args);
      await mutateTeam((team) => {
        team.members = team.members.filter((member) => member.key !== "b");
      });
      return result;
    });
    try {
      const res = await unblockAs("a", t1);
      expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
      expect(toolPayload(res)).toMatchObject({ delivered: "skipped", wakeSkipped: "member-state" });
      expect(humanLine(res)).toContain("成员已不在板上");
    } finally {
      append.mockRestore();
    }
  });
});

describe("v0.10.10-02：恢复目标缺失的防御分支", () => {
  it("D1 夹具直删 preBlockedStatus → 回池：repooled=true、status=pending、字段清干净、无新通知", async () => {
    const { t1, t2 } = await blockedPlusExecuting();
    await mutateTeam((team) => {
      const task = team.tasks.find((t) => t.id === t1)!;
      delete (task as { preBlockedStatus?: string }).preBlockedStatus;
    });
    const rowsBefore = (await readMailbox(stateRoot, "default", "b")).length;
    const res = await unblockAs("a", t1);
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    const payload = toolPayload(res);
    expect(payload["repooled"]).toBe(true);
    expect(payload["status"]).toBe("pending");
    expect(payload["delivered"]).toBe("skipped");
    expect(payload["wakeSkipped"]).toBe("repooled");
    const task = await taskOf(t1);
    expect(task.status).toBe("pending");
    expect(task.assignee).toBeNull();
    expect(task.attemptId).toBeNull();
    expect(task.to).toBeUndefined();
    expect((await taskOf(t2)).status).toBe("claimed"); // 其他任务不受牵连
    expect((await readMailbox(stateRoot, "default", "b")).length).toBe(rowsBefore); // 无新通知
  });

  it("D2 preBlockedStatus 直改成 cancelled → 同 D1 回池", async () => {
    const { t1 } = await blockedPlusExecuting();
    await mutateTeam((team) => {
      (team.tasks.find((t) => t.id === t1)! as { preBlockedStatus?: string }).preBlockedStatus = "cancelled";
    });
    const res = await unblockAs("a", t1);
    expect(res.isError).toBeFalsy();
    const payload = toolPayload(res);
    expect(payload["repooled"]).toBe(true);
    expect(payload["status"]).toBe("pending");
    expect(payload["wakeSkipped"]).toBe("repooled");
    const task = await taskOf(t1);
    expect(task).toMatchObject({ status: "pending", assignee: null, attemptId: null });
    expect(task.to).toBeUndefined();
  });

  it("D3-主控 解除（各用新夹具）：排队结果一致", async () => {
    const { t1, t2 } = await blockedPlusExecuting();
    const res = await unblockAs("a", t1); // a 既是 founder 也是 lead
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    expect(toolPayload(res)).toMatchObject({ status: "claimed", queuedBehind: [t2] });
    expect((await taskOf(t1)).status).toBe("claimed");
  });

  it("D3-创建者（非主控）解除：排队结果一致", async () => {
    const t1 = await dispatchAsBBy("c", "c 的单会被阻塞");
    const attempt1 = await claimAndStartAsB(t1);
    as("b");
    expect((await callTool(client, "xc_report", { taskId: t1, attemptId: attempt1, status: "blocked", error: "等" })).isError).toBeFalsy();
    const t2 = await dispatchAsBBy("c", "c 的阻塞期新单");
    await claimAsB(t2);
    const res = await unblockAs("c", t1); // c 是创建者、不是 lead
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    expect(toolPayload(res)).toMatchObject({ status: "claimed", queuedBehind: [t2] });
    expect((await taskOf(t1)).status).toBe("claimed");
  });

  it("D3-认领者解除：排队结果一致", async () => {
    const t1 = await dispatchAsB("认领者自解的单");
    const attempt1 = await claimAndStartAsB(t1);
    as("b");
    expect((await callTool(client, "xc_report", { taskId: t1, attemptId: attempt1, status: "blocked", error: "等" })).isError).toBeFalsy();
    const t2 = await dispatchAsB("认领者手里的另一单");
    await claimAsB(t2);
    const res = await unblockAs("b", t1); // b 是认领者
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    expect(toolPayload(res)).toMatchObject({ status: "claimed", queuedBehind: [t2] });
    expect((await taskOf(t1)).status).toBe("claimed");
  });
});

describe("v0.10.10-02：写入数", () => {
  it("N1 P1 的 unblock 前后，成员邮箱行数恰好加一", async () => {
    const { t1 } = await blockedPlusExecuting();
    const before = (await readMailbox(stateRoot, "default", "b")).length;
    const res = await unblockAs("a", t1);
    expect(res.isError).toBeFalsy();
    const after = (await readMailbox(stateRoot, "default", "b")).length;
    expect(after - before).toBe(1);
  });
});

/** 以 from 身份派一张无依赖单给 b（D3 的创建者身份用）。 */
async function dispatchAsBBy(from: "a" | "c", title: string): Promise<string> {
  as(from);
  const res = await callTool(client, "xc_dispatch", { to: "b", title, prompt: `做 ${title}` });
  expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
  return toolPayload(res)["taskId"] as string;
}
