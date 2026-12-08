/**
 * v0.10.7（N1 降噪）定向测试：唤醒被关闭时的按收件人冷却 + 补醒按尝试计入上限 +
 * wake-disabled 长注释按闸指纹节流。
 *
 * 口径（主会话裁定）：
 * - 「同一未读」按收件人聚合（补醒候选本就按收件人）；冷却键 = 被唤醒会话 sessionId，
 *   缺省 teamId/to。只在挡下原因是「唤醒被关闭」（gate 显式 disabled）时启用；
 * - 冷却 120s，语义同 XC_DISPATCH_RESUME_COOLDOWN_MS（0=显式不冷却）；先判闸后判冷却——
 *   闸在冷却期内重开，下一次尝试立即照常唤醒；
 * - 上限 RESUME_WAKE_WINDOW_MS（10min）/RESUME_WAKE_MAX_DEFAULT（5）不动，计数口径从
 *   「delivered!=='mailbox' 的行」改为「所有尝试的行」；
 * - 长注释指纹 =（来源层, takenOver, warning）：首见或指纹变更 → 全文；同指纹 → 短码；
 * - 被冷却压下的自动路径尝试零新增审计（wake-skipped / dispatch-resume / report-resume /
 *   watchdog-wake）；工具路径照常返回与记账，note 按指纹选全文/短码。
 *
 * 纪律（与 watchdog-v0100a 同款）：真活进程 pid 充当空闲成员宿主；fake Date 钉住冷却窗；
 * 唤醒 spawn 一律注入 fake（不真起无头回合）；每拍断言实际进入候选/实际扫到成员（防空转）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { waitChildExit } from "../test-setup/wait-child-exit.js";
import { appendMailbox, createMessage, readMailbox } from "../core/mailbox.js";
import { makeTask, newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { writePeerRecord } from "../core/peerregistry.js";
import { localPidDomain } from "../core/peerdir.js";
import { writeSession, writeSessionWitness } from "../core/registry.js";
import type { TeamState } from "../core/types.js";
import { attemptWake } from "./wake.js";
import { DISPATCH_RESUME_COOLDOWN_DEFAULT_MS, sweepMembersOnce, type WatchdogDeps } from "./watchdog.js";

const dirs: string[] = [];
let root: string;
let peerRoot: string;
const sleepers: ReturnType<typeof spawn>[] = [];


afterAll(async () => {
  for (const child of sleepers) {
    child.kill();
    await waitChildExit(child);
  }
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "xc-v0107-n1-"));
  peerRoot = mkdtempSync(join(tmpdir(), "xc-v0107-n1-peers-"));
  dirs.push(root, peerRoot);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_700_000_000_000);
});

function readEngineEvents(): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function eventsTo(name: string, to: string): Array<Record<string, unknown>> {
  return readEngineEvents().filter((e) => e["event"] === name && e["to"] === to);
}

/** 原样读 wake-alert-state（不做类型收窄——红阶段新节尚未实现）。 */
function readAlertStateRaw(): Record<string, unknown> {
  const file = join(root, "capacity", "wake-alert-state.json");
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

function cooldownEntries(): Record<string, { at: number; fingerprint: string }> {
  return (readAlertStateRaw()["wakeDisabledCooldown"] ?? {}) as Record<string, { at: number; fingerprint: string }>;
}

const fakeSpawn = ((opts: { logFile: string }) => ({ pid: 4242, logFile: opts.logFile })) as WatchdogDeps['spawn'];

function deps(envOverrides: Record<string, string> = {}): WatchdogDeps {
  return {
    stateRoot: root,
    workspace: "D:\\ws",
    spawn: fakeSpawn,
    env: {
      XC_MESSAGING_DIR: peerRoot,
      XC_MEM_WAKE_GATE: "off",
      XC_WAKE_ENABLED: "false",
      ...envOverrides,
    },
  };
}

async function startSleeper(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
  await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
  child.unref();
  sleepers.push(child);
  return child.pid!;
}

/** lead a（活 peer 记录可寻址）+ 成员 b、c（引擎成员形态，各自有会话）。 */
async function seedTeam(): Promise<void> {
  const team = newTeamState({
    teamId: "default", founderKey: "a", now: 1,
    founder: { key: "a", sessionId: "sess_a", role: "worker", joinedAt: 1, lastSeen: 1 },
  });
  team.members.push({ key: "b", sessionId: "sess_b", role: "worker", joinedAt: 1, lastSeen: 1 });
  team.members.push({ key: "c", sessionId: "sess_c", role: "worker", joinedAt: 1, lastSeen: 1 });
  await writeTeam(root, team);
  const leadPid = await startSleeper();
  await writePeerRecord(peerRoot, {
    pid: leadPid,
    sessionId: "sess_a",
    messagingSocketPath: `\\\\.\\pipe\\LOCAL\\xc-v0107-n1-lead-${leadPid}`,
    pidDomain: localPidDomain(),
    peerProtocol: 1,
    peerFeatures: [],
    kind: "interactive",
    formerNames: [],
    startedAt: Date.now(),
    lastSeen: Date.now(),
  });
}

/** 成员空闲形态：活宿主 pid + idle 自述 + 引擎证言 idle。 */
async function seedIdleMember(key: 'b' | 'c'): Promise<void> {
  const sid = key === 'b' ? 'sess_b' : 'sess_c';
  const now = Date.now();
  const livePid = await startSleeper();
  await writeSession(root, {
    sessionId: sid, cwd: "D:\\ws", startedAt: now - 3_600_000, lastSeen: now - 60_000,
    pid: livePid, liveness: "idle", livenessTs: now - 60_000, lastEventTs: now - 60_000,
  });
  await writeSessionWitness(root, sid, "idle", now - 60_000);
}

/** 板面加一张 pending 未认领单（isCurrentMail 要求任务现行）。 */
async function seedPendingTask(to: 'b' | 'c', title: string): Promise<string> {
  const team = (await readTeam(root, "default"))! as TeamState;
  const task = makeTask(team, { title, prompt: "p", to, createdBy: "a" }, Date.now());
  await writeTeam(root, team);
  return task.id;
}

/** 往成员收件箱落一条未读派单。 */
async function seedUnreadDispatch(to: 'b' | 'c', taskId: string): Promise<string> {
  const message = createMessage("a", to, `派单 ${taskId}`, { taskId, deliveryClaimedAt: Date.now() });
  await appendMailbox(root, "default", to, message);
  return message.id;
}

// ─────────────────────── A：冷却（同一收件人一个冷却窗内只记一次） ───────────────────────

describe("v0.10.7 N1：唤醒被关闭时按收件人冷却（XC_DISPATCH_RESUME_COOLDOWN_MS 同语义）", () => {
  it("n1-attemptwake-suppressed-marker：冷却窗内第二次 attemptWake 零审计、回执带结构化冷却标记与短码", async () => {
    await seedTeam();
    const first = await attemptWake({
      stateRoot: root, teamId: "default", toAgentKey: "b", toSessionId: "sess_b",
      workspace: "D:\\ws", reason: "message", receiptIds: [], ticket: "t",
      env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
    });
    expect(first.delivered).toBe("mailbox");
    expect(first.wakeSuppressedCooldownMs).toBeUndefined(); // 首次不是压下
    expect(eventsTo("wake-skipped", "b")).toHaveLength(1);

    const second = await attemptWake({
      stateRoot: root, teamId: "default", toAgentKey: "b", toSessionId: "sess_b",
      workspace: "D:\\ws", reason: "message", receiptIds: [], ticket: "t",
      env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
    });
    expect(second.delivered).toBe("mailbox");
    expect(second.wakeSuppressedCooldownMs).toBe(DISPATCH_RESUME_COOLDOWN_DEFAULT_MS);
    expect(second.note).toContain("已记录完整指引"); // 短码，不带全文开启指引
    expect(second.note).not.toContain("一行开启");
    expect(eventsTo("wake-skipped", "b")).toHaveLength(1); // 冷却窗内零新增审计
  });

  it("n1-cooldown-suppresses-repeat-sweeps：冷却窗内第二拍 b 零新增事件，同拍新候选 c 照常首试（防空转）", async () => {
    await seedTeam();
    await seedIdleMember("b");
    await seedIdleMember("c");
    const taskIdB = await seedPendingTask("b", "派给 b 的单");
    await seedUnreadDispatch("b", taskIdB);

    const sweep1 = await sweepMembersOnce(deps());
    // 防空转：第一拍 b 确实进入补醒候选并落了一组事件（全文首记）。
    expect(sweep1.dispatchResumed.filter((entry) => entry.key === "b")).toHaveLength(1);
    expect(eventsTo("wake-skipped", "b")).toHaveLength(1);
    expect(eventsTo("dispatch-resume", "b")).toHaveLength(1);
    expect(String(eventsTo("wake-skipped", "b")[0]!["reason"])).toContain("一行开启"); // 首次全文
    const boxB0 = (await readMailbox(root, "default", "b")).find((m) => m.taskId === taskIdB)!;
    expect(boxB0.readAt).toBeUndefined();

    vi.setSystemTime(Date.now() + 60_000); // 仍在 120s 冷却窗内
    const taskIdC = await seedPendingTask("c", "派给 c 的单");
    const messageC = await seedUnreadDispatch("c", taskIdC);

    const sweep2 = await sweepMembersOnce(deps());
    // 防空转：第二拍确实扫到了名单——新候选 c 在同拍完成首次尝试（恰一组事件）。
    expect(sweep2.dispatchResumed.filter((entry) => entry.key === "c")).toHaveLength(1);
    expect(eventsTo("wake-skipped", "c")).toHaveLength(1);
    expect(eventsTo("dispatch-resume", "c")).toHaveLength(1);
    expect(eventsTo("dispatch-resume", "c")[0]!["messageIds"]).toEqual([messageC]);
    // b：冷却压下——零新增 wake-skipped / dispatch-resume（数字不变）。
    expect(eventsTo("wake-skipped", "b")).toHaveLength(1);
    expect(eventsTo("dispatch-resume", "b")).toHaveLength(1);
    // 冷却账：键 = 被唤醒会话 sessionId（b/c 各一条），指纹含来源层。
    const entries = cooldownEntries();
    expect(entries["sess_b"]).toBeDefined();
    expect(entries["sess_c"]).toBeDefined();
    expect(entries["sess_b"]!.fingerprint).toContain("env");
    // 消息不动（pull 兜底不丢）。
    const boxB1 = (await readMailbox(root, "default", "b")).find((m) => m.taskId === taskIdB)!;
    expect(boxB1.readAt).toBeUndefined();
  });

  it("n1-cooldown-expires-and-retries：时钟过窗后重试恰一组新事件（不永久静音），顺手清 24h 陈旧条目", async () => {
    await seedTeam();
    await seedIdleMember("b");
    const taskId = await seedPendingTask("b", "派给 b 的单");
    await seedUnreadDispatch("b", taskId);

    await sweepMembersOnce(deps());
    expect(eventsTo("dispatch-resume", "b")).toHaveLength(1);

    // 预埋一条 25h 前的陈旧冷却条目（只增不减的防护对象）。
    const stateFile = join(root, "capacity", "wake-alert-state.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as { wakeDisabledCooldown: Record<string, { at: number; fingerprint: string }> };
    state.wakeDisabledCooldown["stale-member"] = { at: Date.now() - 25 * 3_600_000, fingerprint: "env|" };
    writeFileSync(stateFile, JSON.stringify(state, null, 2));

    vi.setSystemTime(Date.now() + DISPATCH_RESUME_COOLDOWN_DEFAULT_MS + 1_000); // 过窗
    const sweep2 = await sweepMembersOnce(deps());
    // 防空转：第二拍 b 再次进入候选（恰一组新事件；reason 为短码——指纹未变）。
    expect(sweep2.dispatchResumed.filter((entry) => entry.key === "b")).toHaveLength(1);
    expect(eventsTo("dispatch-resume", "b")).toHaveLength(2);
    expect(eventsTo("wake-skipped", "b")).toHaveLength(2);
    const reason2 = String(eventsTo("wake-skipped", "b")[1]!["reason"]);
    expect(reason2).toContain("已记录完整指引");
    expect(reason2).not.toContain("一行开启");
    // 陈旧条目被清（24h 上界），活跃条目仍在。
    const entries = cooldownEntries();
    expect(entries["stale-member"]).toBeUndefined();
    expect(entries["sess_b"]).toBeDefined();
  });

  it("n1-cap-counts-mailbox-attempts：冷却=0 时 10min 窗内第 6 次尝试落 resume-wake-deferred（按尝试计数）", async () => {
    await seedTeam();
    await seedIdleMember("b");
    const taskId = await seedPendingTask("b", "派给 b 的单");
    const messageId = await seedUnreadDispatch("b", taskId);

    // 冷却显式关闭：每拍都是一次真尝试（mailbox 降级也占额度——v0.10.7 口径）。
    for (let i = 1; i <= 5; i += 1) {
      const sweep = await sweepMembersOnce(deps({ XC_DISPATCH_RESUME_COOLDOWN_MS: "0" }));
      // 防空转：前 5 拍每拍 b 都实际进入候选并尝试（不是没扫到）。
      expect(sweep.dispatchResumed.filter((entry) => entry.key === "b")).toHaveLength(1);
      vi.setSystemTime(Date.now() + 1_000);
    }
    expect(eventsTo("dispatch-resume", "b")).toHaveLength(5);

    const sweep6 = await sweepMembersOnce(deps({ XC_DISPATCH_RESUME_COOLDOWN_MS: "0" }));
    // 防空转：第 6 拍判据全部命中（冷却已过/关闭、idle、未读仍在）——被上限挡下而非没扫到。
    expect(sweep6.resumeWakeDeferred.filter((entry) => entry.key === "b")).toHaveLength(1);
    expect(eventsTo("dispatch-resume", "b")).toHaveLength(5); // 第 6 次零尝试事件
    const deferred = readEngineEvents().filter((e) => e["event"] === "resume-wake-deferred" && e["to"] === "b");
    expect(deferred).toHaveLength(1);
    expect(deferred[0]!["reason"]).toBe("resume-wake-cap");
    expect(deferred[0]!["messageIds"]).toEqual([messageId]);
    // 消息不动（pull 兜底不丢）。
    const box = (await readMailbox(root, "default", "b")).find((m) => m.taskId === taskId)!;
    expect(box.readAt).toBeUndefined();
  });

  it("n1-reason-fingerprint-throttle：首次全文；同指纹过期后短码；来源 env→file（指纹变）全文回归", async () => {
    await seedTeam();
    await seedIdleMember("b");
    const taskId = await seedPendingTask("b", "派给 b 的单");
    await seedUnreadDispatch("b", taskId);

    await sweepMembersOnce(deps());
    const reason1 = String(eventsTo("wake-skipped", "b")[0]!["reason"]);
    expect(reason1).toContain("一行开启");
    expect(reason1).toContain("来源 env");

    vi.setSystemTime(Date.now() + DISPATCH_RESUME_COOLDOWN_DEFAULT_MS + 1_000);
    await sweepMembersOnce(deps());
    const reason2 = String(eventsTo("wake-skipped", "b")[1]!["reason"]);
    expect(reason2).toContain("已记录完整指引"); // 同指纹 → 短码
    expect(reason2).not.toContain("一行开启");

    // file 层落盘（来源变 file → 指纹变 → 全文回归）。
    writeFileSync(join(root, "config.json"), '{"wake_enabled": false}');
    vi.setSystemTime(Date.now() + DISPATCH_RESUME_COOLDOWN_DEFAULT_MS + 1_000);
    await sweepMembersOnce(deps());
    const reason3 = String(eventsTo("wake-skipped", "b")[2]!["reason"]);
    expect(reason3).toContain("一行开启");
    expect(reason3).toContain("来源 file");
  });
  it("n1-concurrent-cooldown-merge：并发不同收件人读改写不丢条目，每路均输出一次全文", async () => {
    await seedTeam();
    for (let i = 0; i < 12; i += 1) {
      const team = (await readTeam(root, "default"))!;
      team.members.push({ key: `x${i}`, sessionId: `sess_x${i}`, role: "worker", joinedAt: 1, lastSeen: 1 });
      await writeTeam(root, team);
    }
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => attemptWake({
      stateRoot: root, teamId: "default", toAgentKey: `x${i}`, toSessionId: `sess_x${i}`,
      workspace: root, reason: "dispatch", receiptIds: [], ticket: "并发冷却账",
      env: { XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
      cfg: { zcodeExe: "Z.exe", zcodeCjs: "z.cjs" },
    })));
    expect(results.every((r) => r.delivered === "mailbox")).toBe(true);
    expect(Object.keys(cooldownEntries()).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `sess_x${i}`).sort());
    expect(results.filter((r) => String(r.note).includes("一行开启"))).toHaveLength(12);
    expect(readEngineEvents().filter((e) => e["event"] === "wake-skipped")).toHaveLength(12);
  });
});

// ─────────────────────── B：恒绿守护（防实现越界） ───────────────────────

describe("v0.10.7 N1 恒绿守护：先判闸、后判冷却", () => {
  it("n1-gate-reopen-bypasses-cooldown：冷却期内闸重开 → 下一次尝试立即照常唤醒（不受冷却约束）", async () => {
    await seedTeam();
    await seedIdleMember("b");
    const taskId = await seedPendingTask("b", "派给 b 的单");
    await seedUnreadDispatch("b", taskId);

    const sweep1 = await sweepMembersOnce(deps());
    expect(sweep1.dispatchResumed.filter((entry) => entry.key === "b")).toHaveLength(1);
    expect(eventsTo("dispatch-resume", "b")).toHaveLength(1);
    expect(eventsTo("dispatch-resume", "b")[0]!["delivered"]).toBe("mailbox");

    vi.setSystemTime(Date.now() + 30_000); // 仍在 120s 冷却窗内
    const sweep2 = await sweepMembersOnce(deps({ XC_WAKE_ENABLED: "true" }));
    // 防空转 + 先判闸：闸开 → 冷却不约束，本拍即真唤醒（fake spawn 计数由 delivered 体现）。
    expect(sweep2.dispatchResumed.filter((entry) => entry.key === "b")).toHaveLength(1);
    const resumed2 = eventsTo("dispatch-resume", "b");
    expect(resumed2).toHaveLength(2);
    expect(resumed2[1]!["delivered"]).toBe("wake");
    expect(eventsTo("wake-skipped", "b")).toHaveLength(1); // 闸开后零新增跳过
    // 唤醒真的发生（wake 事件 + 启动路径走通）。
    expect(readEngineEvents().some((e) => e["event"] === "wake" && e["to"] === "b")).toBe(true);
  });
});
