/**
 * v0.10.10-02（恢复排队与直接唤醒）：排队任务是 claimed，与普通已认领任务一样进
 * 清扫候选——本组不改清扫代码，只把既有两层判据（updatedAt 超阈 → 属主活性豁免）
 * 落成可执行的钉桩断言。K1–K6 在 02 红阶段即绿；K7 断言新增回执键，在 02 红日志里为红。
 *
 * 判据钉桩（task-edges.ts sweepStaleTasksOnce 的第二参可控时钟）：
 * - K1 未超阈值不扫；K2 running 证言两倍阈值内豁免（task-sweep-deferred 审计）；
 * - K3 任意引擎证言一倍阈值内豁免（心跳）；K4 在途唤醒票据豁免；
 * - K5 证言过期且无票据 → 扫回（字段清干净 + 创建者单回执 + 旧 attempt 回报被拒
 *   + 他人可认领）；K6 会话记录进程已亡取消豁免；K7 回报成功后的边沿即时清扫
 *   不动被豁免的排队任务。
 *
 * 真实入口建队（createToolCore + xc_dispatch/xc_claim），夹具钉临时 peer 根；
 * 不触真实用户目录与真实注册表。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { payloadOf } from "./protocol.js";
import { createToolCore, type ToolCore, type ToolDeps } from "./core.js";
import { handleTeam } from "./tools-team.js";
import { sweepStaleTasksOnce } from "./task-edges.js";
import { witnessFile } from "../core/paths.js";
import { readMailbox } from "../core/mailbox.js";
import { createWakeNonce, writeSession, writeSessionWitness } from "../core/registry.js";
import { readTeam, writeTeam } from "../core/teamstate.js";

const dirs: string[] = [];
const HOME_KEYS = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"] as const;
const savedEnv: Record<string, string | undefined> = {};
let workDir: string;
let stateRoot: string;
let core: ToolCore;
let deps: ToolDeps;

const THRESHOLD_MS = 60_000; // XC_STALE_TASK_MINUTES=1

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "xc-queued-sweep-"));
  dirs.push(workDir);
  const fakeHome = join(workDir, "home");
  mkdirSync(fakeHome, { recursive: true });
  for (const key of HOME_KEYS) {
    savedEnv[key] = process.env[key];
    process.env[key] = key === "HOMEDRIVE" ? fakeHome.slice(0, 2)
      : key === "HOMEPATH" ? fakeHome.slice(2)
      : fakeHome;
  }
  stateRoot = join(workDir, ".crosschat");
  deps = {
    stateRoot, workspace: workDir,
    env: { XC_MESSAGING_DIR: join(workDir, "peer-root"), XC_STALE_TASK_MINUTES: "1" },
  };
  core = createToolCore(deps);
});

afterEach(() => {
  for (const key of HOME_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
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

async function hookRegister(conn: string, name: string, sid: string): Promise<void> {
  await writeSession(stateRoot, { sessionId: sid, cwd: workDir, startedAt: Date.now(), lastSeen: Date.now() });
  const res = await core.xc_register({ name, sessionId: sid }, conn);
  expect(res.isError, JSON.stringify(payloadOf(res))).toBeFalsy();
}

/** a 派两张单给 b、b 认领两张并把 T1 报暂停再由 a 解除（排队形态），返回任务号与 attempt。 */
async function queuedFixture(): Promise<{ t1: string; attempt1: string; t2: string; attempt2: string }> {
  await hookRegister("conn-a", "a", "sess_a");
  await hookRegister("conn-b", "b", "sess_b");
  const dispatch = async (title: string): Promise<string> => {
    const res = await core.xc_dispatch({ to: "b", title, prompt: `P:${title}` }, "conn-a");
    const payload = payloadOf(res);
    expect(payload["error"], JSON.stringify(payload)).toBeUndefined();
    return payload["taskId"] as string;
  };
  const claim = async (taskId: string): Promise<string> => {
    const res = await core.xc_claim({ taskId }, "conn-b");
    expect(res.isError, JSON.stringify(payloadOf(res))).toBeFalsy();
    return payloadOf(res)["attemptId"] as string;
  };
  const t1 = await dispatch("会被阻塞的单");
  const attempt1 = await claim(t1);
  const blocked = await core.xc_report({ taskId: t1, attemptId: attempt1, status: "blocked", error: "等上游" }, "conn-b");
  expect(blocked.isError, JSON.stringify(payloadOf(blocked))).toBeFalsy();
  const t2 = await dispatch("阻塞期间领的新单");
  const attempt2 = await claim(t2);
  const unblocked = await handleTeam(deps, { action: "unblock", taskId: t1 }, "conn-a");
  expect(unblocked.isError, JSON.stringify(payloadOf(unblocked))).toBeFalsy();
  expect(payloadOf(unblocked)["status"]).toBe("claimed"); // 排队形态：claimed、未开工
  return { t1, attempt1, t2, attempt2 };
}

async function taskOf(taskId: string) {
  const team = (await readTeam(stateRoot, "default"))!;
  return team.tasks.find((t) => t.id === taskId)!;
}

/** 把任务的 updatedAt 回拨 minusMs（模拟时间流逝越过阈值）。 */
async function backdate(taskId: string, minusMs: number, now: number): Promise<void> {
  const team = (await readTeam(stateRoot, "default"))!;
  team.tasks.find((t) => t.id === taskId)!.updatedAt = now - minusMs;
  await writeTeam(stateRoot, team);
}

function engineEvents(): Array<Record<string, unknown>> {
  const file = join(stateRoot, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function evidenceFile(name: string): string {
  const path = join(workDir, name);
  writeFileSync(path, `evidence for ${name}\n`, "utf8");
  return path;
}

/** 取一个已自行退出的进程号（照 core/lock.test.ts 的 deadPid 助手；不用 kill）。 */
async function deadPid(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore", windowsHide: true });
    child.on("exit", () => resolve(child.pid!));
    child.on("error", () => resolve(-1));
  });
}

describe("v0.10.10-02：排队任务的清扫口径（K1–K6 钉桩，K7 红阶段为新契约）", () => {
  it("K1 updatedAt 距 now 小于阈值：不扫", async () => {
    const { t1 } = await queuedFixture();
    const now = Date.now(); // 刚建/刚认领：updatedAt 新鲜，远未超阈
    const summary = await sweepStaleTasksOnce(deps, now);
    expect(summary).toMatchObject({ swept: 0, skipped: true });
    expect((await taskOf(t1)).status).toBe("claimed");
  });

  it("K2 超阈值但属主有 running 证言（两倍阈值内）：不扫，落 task-sweep-deferred 审计", async () => {
    const { t1 } = await queuedFixture();
    const now = Date.now();
    await backdate(t1, 2 * THRESHOLD_MS, now);
    await writeSessionWitness(stateRoot, "sess_b", "running", now - 90_000); // 1.5×阈值 < 2×
    const summary = await sweepStaleTasksOnce(deps, now);
    expect(summary).toMatchObject({ swept: 0, skipped: true });
    const task = await taskOf(t1);
    expect(task.status).toBe("claimed");
    expect(task.assignee).toBe("b");
    const deferred = engineEvents().filter((e) => e["event"] === "task-sweep-deferred" && e["taskId"] === t1);
    expect(deferred).toHaveLength(1);
  });

  it("K3 超阈值但属主最近一次引擎证言在一倍阈值内：不扫（心跳豁免）", async () => {
    const { t1 } = await queuedFixture();
    const now = Date.now();
    await backdate(t1, 2 * THRESHOLD_MS, now);
    await writeSessionWitness(stateRoot, "sess_b", "idle", now - 30_000); // 任意引擎证言，0.5×阈值内
    const summary = await sweepStaleTasksOnce(deps, now);
    expect(summary).toMatchObject({ swept: 0, skipped: true });
    expect((await taskOf(t1)).status).toBe("claimed");
  });

  it("K3b 超过一倍、不到两倍的非 running 证言：仍扫回（只豁免 running 的两倍窗）", async () => {
    const { t1 } = await queuedFixture();
    const now = Date.now();
    await backdate(t1, 2 * THRESHOLD_MS, now);
    await writeSessionWitness(stateRoot, "sess_b", "idle", now - 90_000); // 1.5×阈值：非 running 不享两倍窗
    const summary = await sweepStaleTasksOnce(deps, now);
    expect(summary).toMatchObject({ swept: 1, skipped: false });
    expect((await taskOf(t1)).status).toBe("pending");
  });

  it("K4 超阈值但属主有在途唤醒票据：不扫", async () => {
    const { t1 } = await queuedFixture();
    const now = Date.now();
    await backdate(t1, 2 * THRESHOLD_MS, now);
    rmSync(witnessFile(stateRoot, "sess_b"), { force: true }); // 证言不在场，只靠票据豁免
    await createWakeNonce(stateRoot, { teamId: "default", agentKey: "b", sid: "sess_b", now });
    const summary = await sweepStaleTasksOnce(deps, now);
    // 票据豁免在锁内的清扫临界段判定（continue），预检不算「全保护」——skipped 可能
    // 为 false 但 swept 恒 0；判据以「任务未被扫动」为准。
    expect(summary.swept).toBe(0);
    expect((await taskOf(t1)).status).toBe("claimed");
  });

  it("K5 超阈值、证言过期且无票据：扫回——字段清干净、创建者恰一条 pending 回执、旧 attempt 回报被拒、他人可认领", async () => {
    const { t1, attempt1 } = await queuedFixture();
    const now = Date.now();
    await backdate(t1, 2 * THRESHOLD_MS, now);
    rmSync(witnessFile(stateRoot, "sess_b"), { force: true });
    const summary = await sweepStaleTasksOnce(deps, now);
    expect(summary).toMatchObject({ swept: 1, skipped: false });

    const task = await taskOf(t1);
    expect(task.status).toBe("pending");
    expect(task.assignee).toBeNull();
    expect(task.attemptId).toBeNull();
    expect(task.to).toBeUndefined();

    // 创建者邮箱恰一条 stale-swept 回执（status=pending）；原认领者邮箱没有回执。
    const boxA = await readMailbox(stateRoot, "default", "a");
    const receipts = boxA.filter((m) => m.content.includes("stale-swept"));
    expect(receipts).toHaveLength(1);
    const frame = JSON.parse(receipts[0]!.content) as Record<string, unknown>;
    expect(frame).toMatchObject({ type: "task-receipt", taskId: t1, status: "pending" });
    expect(String(frame["error"])).toContain("stale-swept");
    const boxB = await readMailbox(stateRoot, "default", "b");
    expect(boxB.some((m) => m.content.includes("stale-swept"))).toBe(false);

    // 旧尝试号回报被拒（任务已回池，pending 不接受回报）。
    const stale = await core.xc_report({
      taskId: t1, attemptId: attempt1, status: "completed",
      result: "迟到的回报", evidence: [{ path: evidenceFile("evidence-k5.txt") }],
    }, "conn-b");
    expect(stale.isError).toBe(true);

    // 另一名成员能认领（回池后 attempt 换代）。
    await hookRegister("conn-c", "c", "sess_c");
    const reclaim = await core.xc_claim({ taskId: t1 }, "conn-c");
    expect(reclaim.isError, JSON.stringify(payloadOf(reclaim))).toBeFalsy();
  });

  it("K6 进程已亡取消豁免：自述 running、证言新鲜，但记录里的进程号已退出 → 照扫", async () => {
    const { t1 } = await queuedFixture();
    const now = Date.now();
    await backdate(t1, 2 * THRESHOLD_MS, now);
    const pid = await deadPid();
    expect(pid).toBeGreaterThan(0);
    await writeSession(stateRoot, {
      sessionId: "sess_b", cwd: workDir, startedAt: now - 3_600_000, lastSeen: now - 30_000,
      pid, liveness: "running", livenessTs: now - 30_000, lastEventTs: now - 30_000,
    });
    await writeSessionWitness(stateRoot, "sess_b", "running", now - 30_000); // 证言新鲜：本应豁免
    const summary = await sweepStaleTasksOnce(deps, now);
    expect(summary).toMatchObject({ swept: 1, skipped: false });
    const task = await taskOf(t1);
    expect(task).toMatchObject({ status: "pending", assignee: null, attemptId: null });
  });

  it("K7 回报成功后的边沿即时清扫：属主证言新鲜时，报另一张任务完成不动这张排队任务", async () => {
    const { t1, t2, attempt2 } = await queuedFixture();
    const started = await core.xc_report({ taskId: t2, attemptId: attempt2, status: "in_progress" }, "conn-b");
    expect(started.isError, JSON.stringify(payloadOf(started))).toBeFalsy();
    // 排队任务超阈（直改 updatedAt），但属主证言新鲜（本回合工具调用的心跳在边沿
    // 动作之后才写——此刻证言至少新鲜到上一拍，豁免照算）。
    const now = Date.now();
    await backdate(t1, 2 * THRESHOLD_MS, now);
    const done = await core.xc_report({
      taskId: t2, attemptId: attempt2, status: "completed",
      result: "T2 完成", evidence: [{ path: evidenceFile("evidence-k7.txt") }],
    }, "conn-b");
    expect(done.isError, JSON.stringify(payloadOf(done))).toBeFalsy();
    expect(payloadOf(done)["remainingExecutingTasks"]).toEqual([t1]);
    const task = await taskOf(t1);
    expect(task.status).toBe("claimed");
    expect(task.assignee).toBe("b");
  });
});
