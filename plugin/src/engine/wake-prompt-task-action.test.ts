/**
 * v0.10.10-02（恢复排队与直接唤醒）：唤醒提示的行动行按任务**当前状态**分流——
 * 恢复/排队（claimed/in_progress ∧ 属主=被唤醒成员）不再要求「直接 xc_claim」
 * （认领自己已持有的任务必得 task_not_pending，被拒就放弃的守则会把恢复当场卡死），
 * 改指路 xc_overview 任务板取 attemptId 后 xc_report(in_progress) 继续。
 *
 * 覆盖（attemptWake 的 spawn 注入捕获 opts.prompt；首醒 / 派单钉桩 / sessionNotFound
 * 重试 / 看门狗补醒 / 暂停与进行中的普通来信）：W5/W7/W8/W9/W10 是新契约（基线红），
 * W6 给既有派单行为钉桩（基线绿，wake-v094-a6 同款断言）。
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { appendMailbox, createMessage } from "../core/mailbox.js";
import { beginTaskAttempt, makeTask, newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { writeSession, writeSessionWitness } from "../core/registry.js";
import type { TeamMember, TeamState } from "../core/types.js";
import { spawn } from "node:child_process";
import type { SpawnResumeOptions, SpawnResumeResult } from "./resume-cli.js";
import { attemptWake, type WakeRequest } from "./wake.js";
import { sweepMembersOnce, type WatchdogDeps } from "./watchdog.js";

const dirs: string[] = [];
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "xc-wake-action-"));
  dirs.push(root);
});

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

type CapturedSpawn = SpawnResumeOptions;

function fakeSpawn(captured: CapturedSpawn[]): (opts: SpawnResumeOptions) => SpawnResumeResult {
  return (opts) => {
    captured.push(opts);
    return { pid: 4242, logFile: opts.logFile };
  };
}

/** spawn 注入：返回后 delay 毫秒向唤醒日志写一行文本（模拟孤儿唤醒子进程的落盘）。 */
function spawnThenLog(captured: CapturedSpawn[], delayMs: number, line: string): (opts: SpawnResumeOptions) => SpawnResumeResult {
  return (opts) => {
    captured.push(opts);
    setTimeout(() => {
      mkdirSync(dirname(opts.logFile), { recursive: true });
      appendFileSync(opts.logFile, line + "\n");
    }, delayMs);
    return { pid: 4242, logFile: opts.logFile };
  };
}

function baseReq(overrides: Partial<WakeRequest> = {}): WakeRequest {
  return {
    stateRoot: root,
    teamId: "default",
    toAgentKey: "b",
    toSessionId: "sess_b",
    workspace: "D:\\ws",
    reason: "unblock",
    receiptIds: [],
    ticket: "收到 CrossChat 解除通知：task 已解除阻塞",
    env: { XC_WAKE_ENABLED: "true", XC_MEM_WAKE_GATE: "off" },
    cfg: { zcodeExe: "Z.exe", zcodeCjs: "z.cjs" },
    ...overrides,
  };
}

function readEngineEvents(): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function until(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

/** 落一个含成员 b 的 team.json（identity/state 可选）。 */
async function seedTeamWithMember(identity?: "engine" | "self"): Promise<TeamState> {
  const team = newTeamState({ teamId: "default", founderKey: "a", now: 1 });
  const member: TeamMember = {
    key: "b", sessionId: "sess_b", role: "worker", joinedAt: 1, lastSeen: 1,
    ...(identity !== undefined ? { identity } : {}),
  };
  team.members.push(member);
  await writeTeam(root, team);
  return team;
}

/** 建一张归 b 的任务（status 决定 claimed/in_progress/blocked/pending 形态）。 */
async function seedTaskOfB(
  status: "pending" | "claimed" | "in_progress" | "blocked",
  options: { to?: string; preBlockedStatus?: "claimed" | "in_progress" } = {},
): Promise<{ team: TeamState; taskId: string; attemptId: string }> {
  const team = (await readTeam(root, "default"))!;
  const task = makeTask(team, { title: `t-${status}`, prompt: "p", createdBy: "a", ...(options.to !== undefined ? { to: options.to } : {}) }, Date.now());
  let attemptId = "";
  if (status === "claimed" || status === "in_progress") {
    attemptId = beginTaskAttempt(task, "b", Date.now());
    if (status === "in_progress") {
      task.status = "in_progress";
      task.history.push({ ts: Date.now(), event: "in_progress", by: "b", attemptId });
    }
  } else if (status === "blocked") {
    attemptId = beginTaskAttempt(task, "b", Date.now());
    task.status = "blocked";
    task.preBlockedStatus = options.preBlockedStatus ?? "in_progress";
    task.blockedReason = "等裁决";
    task.blockedAt = Date.now();
  }
  await writeTeam(root, team);
  return { team, taskId: task.id, attemptId };
}

/** 往 b 邮箱落一条带 taskId 的消息，返回消息 id。 */
async function seedTaskMessage(taskId: string, attemptId: string | undefined, content: string): Promise<string> {
  mkdirSync(join(root, "teams", "default", "inbox"), { recursive: true });
  const message = createMessage("a", "b", content, {
    taskId,
    ...(attemptId !== undefined ? { attemptId } : {}),
    deliveryClaimedAt: Date.now(),
  });
  await appendMailbox(root, "default", "b", message);
  return message.id;
}

const RESUME_HINT = "不要 xc_claim";
const CLAIM_HINT = "直接 xc_claim";

describe("v0.10.10-02：唤醒提示行动行按任务状态分流", () => {
  it("W5 首次唤醒：unblock-notice + 任务已归 b 认领 → resume 指引（不含直接 xc_claim）", async () => {
    await seedTeamWithMember();
    await writeSession(root, { sessionId: "sess_b", cwd: "D:\\ws", startedAt: 1, lastSeen: 1 });
    const { taskId, attemptId } = await seedTaskOfB("claimed");
    const messageId = await seedTaskMessage(
      taskId, attemptId,
      JSON.stringify({ type: "unblock-notice", teamId: "default", taskId, unblockedBy: "a" }),
    );
    const captured: CapturedSpawn[] = [];
    const res = await attemptWake(baseReq({ receiptIds: [messageId], spawn: fakeSpawn(captured) }));
    expect(res.delivered, res.note).toBe("wake");
    expect(captured).toHaveLength(1);
    expect(captured[0]!.prompt).toContain(RESUME_HINT);
    expect(captured[0]!.prompt).not.toContain(CLAIM_HINT);
    expect(captured[0]!.prompt).toContain("xc_report(in_progress)");
  });

  it("W6 派单唤醒（任务 pending）：prompt 含「直接 xc_claim」（基线钉桩，与 wake-v094-a6 同款）", async () => {
    await seedTeamWithMember();
    await writeSession(root, { sessionId: "sess_b", cwd: "D:\\ws", startedAt: 1, lastSeen: 1 });
    const { taskId } = await seedTaskOfB("pending", { to: "b" });
    const messageId = await seedTaskMessage(taskId, undefined, "task-assignment");
    const captured: CapturedSpawn[] = [];
    const res = await attemptWake(baseReq({
      reason: "dispatch",
      ticket: JSON.stringify({ type: "task-assignment", teamId: "default", title: "算 17*23", prompt: "算出结果", acceptance: "" }),
      receiptIds: [messageId],
      spawn: fakeSpawn(captured),
    }));
    expect(res.delivered, res.note).toBe("wake");
    expect(captured).toHaveLength(1);
    expect(captured[0]!.prompt).toContain(`任务票 taskId=${taskId}`);
    expect(captured[0]!.prompt).toContain(CLAIM_HINT);
    expect(captured[0]!.prompt).not.toContain(RESUME_HINT);
  });

  it("W7 重唤醒：sessionNotFound 重绑重试的第二次 spawn 同样是 resume 指引（完整 attemptWake）", async () => {
    await seedTeamWithMember("engine"); // 引擎成员免开关（env 显式 true 下双保险）
    await writeSession(root, {
      sessionId: "sess_b", cwd: "D:\\ws", startedAt: 1, lastSeen: 1, boundName: "b",
    });
    const { taskId, attemptId } = await seedTaskOfB("claimed");
    const messageId = await seedTaskMessage(
      taskId, attemptId,
      JSON.stringify({ type: "unblock-notice", teamId: "default", taskId, unblockedBy: "a" }),
    );
    const captured: CapturedSpawn[] = [];
    const res = await attemptWake(baseReq({
      receiptIds: [messageId],
      watchWindowMs: 1500,
      watchPollMs: 20,
      spawn: spawnThenLog(captured, 100, "Error: Session not found: sess_b"),
    }));
    expect(res.delivered).toBe("wake");
    // 成员在首次失败前重供给到新 sid（花名册换绑 + member-add 代写的 boundName）。
    const team = (await readTeam(root, "default"))!;
    team.members.find((m) => m.key === "b")!.sessionId = "sess_b2";
    await writeTeam(root, team);
    await writeSession(root, { sessionId: "sess_b2", cwd: "D:\\ws", startedAt: 1, lastSeen: 1, boundName: "b" });
    const sawRetry = await until(() => readEngineEvents().some((e) => e["event"] === "wake-retry"));
    expect(sawRetry).toBe(true);
    expect(captured).toHaveLength(2); // 原始 1 + 重试恰一次
    expect(captured[1]!.sessionId).toBe("sess_b2");
    expect(captured[1]!.prompt).toContain(RESUME_HINT);
    expect(captured[1]!.prompt).not.toContain(CLAIM_HINT);
  }, 10_000);

  it("W8 看门狗补醒：未读 unblock-notice + 空闲成员 → spawn 的 prompt 不含「直接 xc_claim」", async () => {
    const peerRoot = mkdtempSync(join(tmpdir(), "xc-wake-action-peers-"));
    dirs.push(peerRoot);
    await seedTeamWithMember();
    const now = Date.now();
    const { taskId, attemptId } = await seedTaskOfB("claimed");
    await seedTaskMessage(
      taskId, attemptId,
      JSON.stringify({ type: "unblock-notice", teamId: "default", taskId, unblockedBy: "a" }),
    );
    // 成员空闲形态：idle 自述（活 pid）+ idle 引擎证言（补醒判据）。
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
    await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
    child.unref();
    await writeSession(root, {
      sessionId: "sess_b", cwd: "D:\\ws", startedAt: now - 3_600_000, lastSeen: now - 60_000,
      pid: child.pid, liveness: "idle", livenessTs: now - 60_000, lastEventTs: now - 60_000,
    });
    await writeSessionWitness(root, "sess_b", "idle", now - 60_000);

    const captured: CapturedSpawn[] = [];
    const deps: WatchdogDeps = {
      stateRoot: root,
      workspace: "D:\\ws",
      spawn: fakeSpawn(captured) as WatchdogDeps["spawn"],
      env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "true", XC_MEM_WAKE_GATE: "off" },
    };
    const summary = await sweepMembersOnce(deps);
    expect(summary.dispatchResumed).toHaveLength(1);
    expect(summary.dispatchResumed[0]!.key).toBe("b");
    expect(captured).toHaveLength(1);
    expect(captured[0]!.prompt).not.toContain(CLAIM_HINT);
    expect(captured[0]!.prompt).toContain(RESUME_HINT);
  });

  it("W9 绑到成员暂停任务的普通来信：不传任务号也不传 taskAction → 正文内嵌指引，无认领/恢复指令", async () => {
    await seedTeamWithMember();
    await writeSession(root, { sessionId: "sess_b", cwd: "D:\\ws", startedAt: 1, lastSeen: 1 });
    const { taskId, attemptId } = await seedTaskOfB("blocked");
    const messageId = await seedTaskMessage(taskId, attemptId, "V01010-裁决：改走 B 方案，先用只读账号重跑 A-2 步骤");
    const captured: CapturedSpawn[] = [];
    const res = await attemptWake(baseReq({
      reason: "message",
      ticket: "V01010-裁决：改走 B 方案，先用只读账号重跑 A-2 步骤",
      receiptIds: [messageId],
      spawn: fakeSpawn(captured),
    }));
    expect(res.delivered, res.note).toBe("wake");
    expect(captured).toHaveLength(1);
    // 暂停中的任务：既不下认领指令（必得 task_not_pending），也不是恢复/排队形态
    // （不传任务号）——回落 message 场景的既有「正文已内嵌」行。
    expect(captured[0]!.prompt).not.toContain(CLAIM_HINT);
    expect(captured[0]!.prompt).not.toContain(RESUME_HINT);
    expect(captured[0]!.prompt).not.toContain(`任务票 taskId=${taskId}`);
    expect(captured[0]!.prompt).toContain("正文已内嵌——不要 xc_read");
  });

  it("W10 同一封来信、任务进行中且属主是被唤醒成员 → 恢复指引（不要 xc_claim）", async () => {
    await seedTeamWithMember();
    await writeSession(root, { sessionId: "sess_b", cwd: "D:\\ws", startedAt: 1, lastSeen: 1 });
    const { taskId, attemptId } = await seedTaskOfB("in_progress");
    const messageId = await seedTaskMessage(taskId, attemptId, "V01010-裁决：改走 B 方案，先用只读账号重跑 A-2 步骤");
    const captured: CapturedSpawn[] = [];
    const res = await attemptWake(baseReq({
      reason: "message",
      ticket: "V01010-裁决：改走 B 方案，先用只读账号重跑 A-2 步骤",
      receiptIds: [messageId],
      spawn: fakeSpawn(captured),
    }));
    expect(res.delivered, res.note).toBe("wake");
    expect(captured).toHaveLength(1);
    expect(captured[0]!.prompt).toContain(RESUME_HINT);
    expect(captured[0]!.prompt).not.toContain(CLAIM_HINT);
  });
});
