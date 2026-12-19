/**
 * v0.10.2（活性残留修复①）：**唤醒子进程退出即翻 idle**定向测试。
 *
 * 背景（53 排查 §3）：running 由插件在回合开始时写（SessionStart/UserPromptSubmit
 * 钩子 + wakeToken 锚定），翻回 idle 只有宿主 Stop 钩子一条路——回合异常结束（进程
 * 被杀/崩溃/Stop 钩子超时或失败）就留下 running 残留：带 pid 的花名册成员要等看门狗
 * 判亡（31 秒～15 分钟，期间派单/compact 全被忙闸挡住），无 pid 记录永不恢复。
 *
 * 修法（engine/wake.ts startWakeLifecycleWatch ①）：观察到唤醒子进程消失时，读会话
 * 记录——自述 `running` 且 `record.livenessTs <= 退出观测时刻` 且压缩标记不新鲜且本轮
 * 未被重试轮接管 → markSessionIdle（迁移事件带 `reason:"wake-child-exit"` + 证言 idle）。
 *
 * 锁死契约：
 * 1. 正常路径：残留 running（自述时刻 ≤ 观测时刻）→ 翻 idle + 审计带 reason + 证言 idle；
 * 2. **ts 守卫防误翻下一回合**：自述时刻晚于退出观测时刻（退出后才写入的自述 = 下一次
 *    唤醒的新回合，这里用 5min 容差内的未来时刻模拟「观测之后才落」的 running）→ 不翻；
 * 3. **压缩中不翻**：成员行 `compactInProgressAt` 新鲜（600s 窗内）→ 不翻（压缩有
 *    compact-resume 自己的补醒流程）；超窗/无标记照常翻；
 * 4. **helper 早夭（拿不到子进程 pid）**：观测不到退出 → 不翻，留给看门狗/stale 清扫；
 * 5. **重试轮接管（superseded）**：exit 尾行照写（A5 契约保留 ①），但翻转归重试轮的
 *    生命周期监视器，原轮不再动手；
 * 6. **锁内复验（评审 F2）**：锁排队窗内记录被改写为新鲜 running（自述晚于观测时刻）→
 *    带 guard 的 markSessionIdle 不翻（判据两次同源：锁外预判 + 锁内复判）；
 * 7. **重试与审计（评审 F3）**：翻转遇 registry 锁忙（LockBusyError）短退避重试，仍失败
 *    落 `wake-idle-flip-failed` 审计（不再一次即弃的裸 catch）；重试后成功则翻 idle 且
 *    **不得**因早期失败过而误报审计；
 * 8. **真实派单流（联调 S2 修复）**：回执消息已被消费（成员 UserPromptSubmit 钩子在
 *    spawn 后约 5s 写 consumedAt）→ 批次落定后监视器**不再停表**，回合进行中（分钟级）
 *    杀宿主进程仍能在下一拍观测到退出并翻 idle；pid 归属守卫：记录的 running 自述
 *    归属于**别的 pid**（同 sid 新一轮唤醒）时不翻。
 *
 * 本文件共 **11 例**（上表 8 条契约中第 3 条含「超窗放行」对照例、第 7 条含「重试后
 * 成功不误报审计」对照例，故例数多于契约条数）。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { appendMailbox, createMessage, markMailboxConsumed } from "../core/mailbox";
import { sessionTurnInProgress } from "../core/liveness";
import { acquireFileLock } from "../core/lock.js";
import { newTeamState, writeTeam } from "../core/teamstate";
import { markSessionIdle, readSession, readSessionWitness, writeSession } from "../core/registry";
import { registryLockNames, wakeLifecycleFile } from "../core/paths";
import type { TeamMember } from "../core/types";
import type { SpawnResumeOptions, SpawnResumeResult } from "./resume-cli";
import { attemptWake, startWakeLifecycleWatch, type WakeRequest } from "./wake";
import type { CapacitySample } from "../core/capacity.js";

const dirs: string[] = [];
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "xc-idleexit-v0102-"));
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

async function seedTeam(memberOverrides: Partial<TeamMember> = {}): Promise<void> {
  const team = newTeamState({
    teamId: "default",
    founderKey: "a",
    now: 1,
    founder: { key: "a", sessionId: "sess_a", role: "worker", joinedAt: 1, lastSeen: 1 },
  });
  const member: TeamMember = { key: "b", sessionId: "sess_b", role: "worker", joinedAt: 1, lastSeen: 1, ...memberOverrides };
  team.members.push(member);
  await writeTeam(root, team);
}

/** 播种一条活性残留记录（liveness/livenessTs/lastEventTs 形状与 applyLivenessTransition 产物一致）。 */
async function seedIdleRecord(): Promise<void> {
  await writeSession(root, { sessionId: "sess_b", cwd: "D:\\ws", startedAt: 1, lastSeen: 1, liveness: "idle", livenessTs: Date.now() });
}

async function seedResidualRecord(ts: number): Promise<void> {
  await writeSession(root, {
    sessionId: "sess_b",
    cwd: "D:\\ws",
    startedAt: 1,
    lastSeen: ts,
    liveness: "running",
    livenessTs: ts,
    lastEventTs: ts,
  });
}

/** spawn 回调内同步播种，确保忙闸先看到 idle，而监视首拍已看到 running 残留。 */
function seedResidualRecordSync(ts: number): void {
  writeFileSync(join(root, "registry", "sessions", "sess_b.json"), JSON.stringify({
    sessionId: "sess_b", cwd: "D:\\ws", startedAt: 1, lastSeen: ts,
    liveness: "running", livenessTs: ts, lastEventTs: ts,
  }));
}

async function seedMailbox(): Promise<string> {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(root, "teams", "default", "inbox"), { recursive: true });
  const message = createMessage("a", "b", "唤醒：残留自愈", { deliveryClaimedAt: Date.now() });
  await appendMailbox(root, "default", "b", message);
  return message.id;
}

function greenSample(): CapacitySample {
  return {
    sampledAt: Date.now(),
    totalBytes: 16 * 1024 ** 3,
    freeBytes: 8 * 1024 ** 3,
    watermark: 0.5,
    steadyTreeBytes: 1 * 1024 ** 3,
    headlessTurnCount: 0,
    headlessTurnMaxRssBytes: null,
    degraded: null,
  };
}

function baseReq(overrides: Partial<WakeRequest> = {}): WakeRequest {
  return {
    stateRoot: root,
    teamId: "default",
    toAgentKey: "b",
    toSessionId: "sess_b",
    workspace: "D:\\ws",
    reason: "message",
    receiptIds: ["m1"],
    ticket: "唤醒：残留自愈",
    env: { XC_WAKE_ENABLED: "true" },
    cfg: { zcodeExe: "Z.exe", zcodeCjs: "z.cjs" },
    capacitySample: greenSample(),
    ...overrides,
  };
}

function engineEvents(): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return []; // 尚无审计（负向断言路径 / 事件在途）
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function sessionIdleEvents(): Array<Record<string, unknown>> {
  return engineEvents().filter((e) => e["event"] === "session-idle" && e["sessionId"] === "sess_b");
}

function readdirSafe(dir: string): boolean {
  return existsSync(dir);
}

function readLifecycleLines(): Array<Record<string, unknown>> {
  const logDir = join(root, "logs");
  if (!readdirSafe(logDir)) return []; // 尚无日志目录（首行未落）
  const names = readdirSync(logDir).filter((n) => /^wake-lifecycle-.*\.jsonl$/.test(n));
  return names.flatMap((n) =>
    readFileSync(join(root, "logs", n), "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>),
  );
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("v0.10.2 修复①：唤醒子进程退出即翻 idle", () => {
  it("【锚点】残留 running + 子进程退出 → 记录翻 idle，审计 session-idle 带 reason:\"wake-child-exit\"，证言同步 idle", async () => {
    await seedTeam();
    await seedIdleRecord();
    const messageId = await seedMailbox();
    const ghostPid = 0x7ffffff0;
    await attemptWake(baseReq({
      receiptIds: [messageId],
      watchWindowMs: 0,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      lifecyclePollMs: 20,
      lifecycleWindowMs: 5_000,
      pidAliveProbe: () => false, // 唤醒子已亡（被杀/崩溃/退出码不可观测一律视为回合已结束）
      spawn: (opts: SpawnResumeOptions): SpawnResumeResult => {
        seedResidualRecordSync(Date.now() - 30_000);
        opts.onHelperSpawned?.(ghostPid);
        return { pid: 4242, logFile: opts.logFile };
      },
    }));
    expect(await waitUntil(async () => (await readSession(root, "sess_b"))?.liveness === "idle")).toBe(true);
    const record = await readSession(root, "sess_b");
    expect(record?.livenessTs).toBeGreaterThan(Date.now() - 60_000); // 翻转时刻 = 观测时刻附近
    // 迁移事件与证言在记录翻转之后落盘（markSessionIdle 锁内顺序：记录 → 事件 → 证言），
    // 轮询等齐再断言（避免读到写入中间态）。
    expect(await waitUntil(() => sessionIdleEvents().length >= 1)).toBe(true);
    const idleRows = sessionIdleEvents();
    expect(idleRows).toHaveLength(1);
    expect(idleRows[0]!["prev"]).toBe("running");
    expect(idleRows[0]!["state"]).toBe("idle");
    expect(idleRows[0]!["reason"]).toBe("wake-child-exit"); // 审计能看出翻转来自子进程退出
    expect(await waitUntil(async () => (await readSessionWitness(root, "sess_b"))?.kind === "idle")).toBe(true); // 看门狗补醒/待续跑的 idle 闸凭据
  });

  it("ts 守卫防误翻下一回合：自述时刻晚于退出观测时刻（未来容差内的「新回合 running」）→ 不翻", async () => {
    await seedTeam();
    await seedIdleRecord();
    const messageId = await seedMailbox();
    await attemptWake(baseReq({
      receiptIds: [messageId],
      watchWindowMs: 0,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      lifecyclePollMs: 20,
      lifecycleWindowMs: 2_000,
      pidAliveProbe: () => false,
      spawn: (opts: SpawnResumeOptions): SpawnResumeResult => {
        opts.onHelperSpawned?.(0x7ffffff1);
        return { pid: 4242, logFile: opts.logFile };
      },
    }));
    await seedResidualRecord(Date.now() + 2 * 60_000); // plausible 但晚于观测时刻
    await new Promise((r) => setTimeout(r, 700)); // 等满首个观测窗
    expect(readLifecycleLines().some((l) => l["event"] === "wake-child-exit")).toBe(true); // 退出已观测
    expect((await readSession(root, "sess_b"))?.liveness).toBe("running"); // 残留不归本轮翻
    expect(sessionIdleEvents()).toHaveLength(0);
  });

  it("压缩中不翻：成员行 compactInProgressAt 新鲜 → 记录保持 running（compact-resume 自己的流程管补醒）", async () => {
    // 评审 F7：旧版经 attemptWake 起监视——attemptWake 自己的成员标记闸在标记新鲜时
    // 根本不 spawn，翻转块永远进不去，测试因无关原因通过（变异实测：删掉翻转块的压缩
    // 守卫后 6 例全绿）。现改用 startWakeLifecycleWatch 直起（superseded 例同手法）：
    // 翻转块必然进入，唯一挡住翻转的就是压缩守卫本体。
    await seedTeam({ compactInProgressAt: Date.now() }); // 新鲜标记（600s 窗内）
    await seedResidualRecord(Date.now() - 30_000);
    const handle = startWakeLifecycleWatch({
      stateRoot: root,
      teamId: "default",
      to: "b",
      nonce: "nonce-token",
      sid: "sess_b",
      scene: "message",
      wakeLog: join(root, "logs", "wake-b-1.json"),
      lifecycleFile: wakeLifecycleFile(root, "b", Date.now()),
      stampedAt: Date.now(),
      spawnedAt: Date.now(),
      getChildPid: () => 0x7ffffff2,
      pollMs: 20,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      windowMs: 2_000,
      pidAliveProbe: () => false,
    });
    // 退出已被观测（exit 尾行在案）——挡住翻转的只有压缩守卫
    expect(await waitUntil(() => readLifecycleLines().some((l) => l["event"] === "wake-child-exit"))).toBe(true);
    await new Promise((r) => setTimeout(r, 300)); // 给潜在翻转留一个节拍
    expect((await readSession(root, "sess_b"))?.liveness).toBe("running");
    expect(sessionIdleEvents()).toHaveLength(0);
    handle.stop();
  });

  it("压缩标记超窗（陈旧残留）→ 守卫放行，照常翻 idle", async () => {
    await seedTeam({ compactInProgressAt: Date.now() - 700_000 }); // 700s > COMPACT_IN_PROGRESS_STALE_MS(600s)
    await seedIdleRecord();
    const messageId = await seedMailbox();
    await attemptWake(baseReq({
      receiptIds: [messageId],
      watchWindowMs: 0,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      lifecyclePollMs: 20,
      lifecycleWindowMs: 5_000,
      pidAliveProbe: () => false,
      spawn: (opts: SpawnResumeOptions): SpawnResumeResult => {
        seedResidualRecordSync(Date.now() - 30_000);
        opts.onHelperSpawned?.(0x7ffffff3);
        return { pid: 4242, logFile: opts.logFile };
      },
    }));
    expect(await waitUntil(async () => (await readSession(root, "sess_b"))?.liveness === "idle")).toBe(true);
    expect(await waitUntil(() => sessionIdleEvents().length >= 1)).toBe(true);
    expect(sessionIdleEvents()[0]!["reason"]).toBe("wake-child-exit");
  });

  it("helper 早夭（拿不到子进程 pid）→ 观测不到退出，不翻（留给看门狗/stale 清扫）", async () => {
    await seedTeam();
    await seedResidualRecord(Date.now() - 30_000);
    const messageId = await seedMailbox();
    await attemptWake(baseReq({
      receiptIds: [messageId],
      watchWindowMs: 0,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      lifecyclePollMs: 20,
      lifecycleWindowMs: 1_200,
      pidAliveProbe: () => false,
      spawn: (opts: SpawnResumeOptions): SpawnResumeResult => ({ pid: 4242, logFile: opts.logFile }), // 不调 onHelperSpawned
    }));
    await new Promise((r) => setTimeout(r, 1_500));
    expect(readLifecycleLines().some((l) => l["event"] === "wake-child-exit")).toBe(false);
    expect((await readSession(root, "sess_b"))?.liveness).toBe("running");
    expect(sessionIdleEvents()).toHaveLength(0);
  });

  it("superseded（重试轮接管）→ exit 尾行照写（A5 保留①），但原轮不翻记录", async () => {
    await seedTeam();
    await seedResidualRecord(Date.now() - 30_000);
    const handle = startWakeLifecycleWatch({
      stateRoot: root,
      teamId: "default",
      to: "b",
      nonce: "nonce-token",
      sid: "sess_b",
      scene: "message",
      wakeLog: join(root, "logs", "wake-b-1.json"),
      lifecycleFile: wakeLifecycleFile(root, "b", Date.now()),
      stampedAt: Date.now(),
      spawnedAt: Date.now(),
      getChildPid: () => 0x7ffffff4,
      pollMs: 20,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      windowMs: 2_000,
      pidAliveProbe: () => false,
    });
    handle.markSuperseded();
    expect(await waitUntil(() => readLifecycleLines().some((l) => l["event"] === "wake-child-exit"))).toBe(true);
    await new Promise((r) => setTimeout(r, 300)); // 给潜在翻转留一个节拍
    expect((await readSession(root, "sess_b"))?.liveness).toBe("running");
    expect(sessionIdleEvents()).toHaveLength(0);
    handle.stop();
  });

  it("F2 锁内复验（wake 调用面）：锁排队窗内新回合写入 running（自述晚于观测时刻）→ 不翻", async () => {
    // 锁外判据在观测时刻成立；锁排队窗内记录被改写为新鲜 running 且自述时刻晚于
    // 观测时刻（= 退出之后才写入的自述，只能属于下一次唤醒的新回合）→ 锁内复验否决。
    await seedTeam();
    await seedResidualRecord(Date.now() - 30_000);
    const observedAt = Date.now();
    const base = (await readSession(root, "sess_b"))!;
    await writeSession(root, {
      ...base,
      lastSeen: observedAt + 2_000,
      liveness: "running",
      livenessTs: observedAt + 2_000,
      lastEventTs: observedAt + 2_000,
    });
    const transition = await markSessionIdle(root, "sess_b", {
      now: observedAt,
      reason: "wake-child-exit",
      // 与 wake.ts 翻转块同源的锁内复验守卫
      guard: (candidate, at) => sessionTurnInProgress(candidate, at) && candidate.livenessTs! <= at,
    });
    expect(transition).toBeNull();
    expect((await readSession(root, "sess_b"))?.liveness).toBe("running");
    expect(sessionIdleEvents()).toHaveLength(0);
    expect(await readSessionWitness(root, "sess_b")).toBeUndefined();
  });

  it("F3：翻转遇 registry 锁忙 → 短退避重试后落 wake-idle-flip-failed 审计（不再裸吞）", async () => {
    // 唤醒目标必在花名册上（豁免 stale 清扫）、记录无 pid 时判亡链不可达——翻转丢失
    // 可能就是永久 running 残留，必须留痕。持住 registry 文件锁让三次翻转尝试全部
    // 锁忙（每次等满 markSessionIdle 的 2s waitMs）。
    await seedTeam();
    await seedResidualRecord(Date.now() - 30_000);
    const held = await acquireFileLock(root, registryLockNames(root).file, { waitMs: 1_000 });
    const handle = startWakeLifecycleWatch({
      stateRoot: root,
      teamId: "default",
      to: "b",
      nonce: "nonce-token",
      sid: "sess_b",
      scene: "message",
      wakeLog: join(root, "logs", "wake-b-1.json"),
      lifecycleFile: wakeLifecycleFile(root, "b", Date.now()),
      stampedAt: Date.now(),
      spawnedAt: Date.now(),
      getChildPid: () => 0x7ffffff5,
      pollMs: 20,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      windowMs: 20_000, // 覆盖 3 次尝试 ×（2s 锁等待 + 250ms 退避）≈ 6.75s
      pidAliveProbe: () => false,
    });
    try {
      const failed = await waitUntil(
        () => engineEvents().some((e) => e["event"] === "wake-idle-flip-failed"),
        25_000,
      );
      expect(failed).toBe(true);
      const row = engineEvents().find((e) => e["event"] === "wake-idle-flip-failed")!;
      expect(row["sessionId"]).toBe("sess_b");
      expect(row["to"]).toBe("b");
      expect(row["teamId"]).toBe("default");
      expect(row["attempts"]).toBe(3);
      expect(typeof row["error"]).toBe("string");
      expect(String(row["error"]).length).toBeGreaterThan(0);
      // 审计之外：记录未被误翻、无 session-idle 事件
      expect((await readSession(root, "sess_b"))?.liveness).toBe("running");
      expect(sessionIdleEvents()).toHaveLength(0);
    } finally {
      await held.release();
      handle.stop();
    }
  }, 40_000);

  it("F3：首次尝试锁忙、重试后成功 → 翻 idle 且不落 wake-idle-flip-failed（成功须清失败记录）", async () => {    // 锁持到 2.5s 后放手：首次 markSessionIdle 等满 2s waitMs 抛 LockBusyError，
    // 250ms 退避后的第二次尝试拿到锁并翻转。此时不得因「早期失败过」而误报审计
    // （假审计会把维护者引向不存在的故障）。
    await seedTeam();
    await seedResidualRecord(Date.now() - 30_000);
    const held = await acquireFileLock(root, registryLockNames(root).file, { waitMs: 1_000 });
    setTimeout(() => {
      void held.release();
    }, 2_500);
    const handle = startWakeLifecycleWatch({
      stateRoot: root,
      teamId: "default",
      to: "b",
      nonce: "nonce-token",
      sid: "sess_b",
      scene: "message",
      wakeLog: join(root, "logs", "wake-b-1.json"),
      lifecycleFile: wakeLifecycleFile(root, "b", Date.now()),
      stampedAt: Date.now(),
      spawnedAt: Date.now(),
      getChildPid: () => 0x7ffffff6,
      pollMs: 20,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      windowMs: 15_000,
      pidAliveProbe: () => false,
    });
    try {
      expect(await waitUntil(async () => (await readSession(root, "sess_b"))?.liveness === "idle", 15_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 500)); // 给潜在（不应出现的）审计留一个节拍
      expect(sessionIdleEvents().some((e) => e["reason"] === "wake-child-exit")).toBe(true);
      expect(engineEvents().some((e) => e["event"] === "wake-idle-flip-failed")).toBe(false);
    } finally {
      handle.stop();
    }
  }, 30_000);

  it("S2 真实路径：回执已被消费（钩子写 consumedAt）后杀宿主进程 → 批次落定不停表，仍翻 idle", async () => {
    // 真实联调 S2 的形态：派单唤醒的回执消息由成员 UserPromptSubmit 钩子在 spawn 后约
    // 5s 写 consumedAt（S1 实测 waitedFromSpawnMs≈5s）。旧实现在此即 stop() 监视器，
    // ① 的退出观测只剩「子进程消费前死亡」窗——回合进行中（分钟级）taskkill 后永远等
    // 不到翻转，残留 15m14s 后才由看门狗判亡清除。本测试压缩时间轴复现：先落消费确认
    // （③ 落定），再让 pid 变亡（模拟击杀），断言①仍然兑现。
    await seedTeam();
    await seedResidualRecord(Date.now() - 30_000); // running 自述、无 pid（观测 pid 无归属冲突）
    const messageId = await seedMailbox();
    let probeCalls = 0;
    const handle = startWakeLifecycleWatch({
      stateRoot: root,
      teamId: "default",
      to: "b",
      nonce: "nonce-token",
      sid: "sess_b",
      scene: "message",
      wakeLog: join(root, "logs", "wake-b-1.json"),
      lifecycleFile: wakeLifecycleFile(root, "b", Date.now()),
      stampedAt: Date.now(),
      spawnedAt: Date.now(),
      getChildPid: () => 0x7ffffff7,
      receiptIds: [messageId], // ③ 的批次面（生产由 attemptWake 传入）
      pollMs: 20,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      windowMs: 8_000,
      // 第 1 拍（落定拍）子进程还活着；第 2 拍起「已被 taskkill」——模拟 spawn 后先消费、
      // 分钟级后再击杀的真实时序。
      pidAliveProbe: () => (probeCalls += 1) <= 1,
    });
    // 同步落消费确认（钩子回写发生在首个节拍之前）→ ③ 在第一拍即落定。
    await markMailboxConsumed(root, "default", "b", [messageId], Date.now());
    try {
      expect(await waitUntil(async () => (await readSession(root, "sess_b"))?.liveness === "idle", 5_000)).toBe(true);
      // 迁移事件与证言在记录翻转之后落盘（markSessionIdle 锁内顺序：记录 → 事件 → 证言）。
      // 与【锚点】用例同口径轮询等齐再断言：liveness 刚翻 idle 就读 engine.jsonl 会撞上
      // 写入中间态（全量并行负载下实测偶发：事件行尚未落，rows 为空）。
      expect(await waitUntil(() => sessionIdleEvents().length >= 1, 5_000)).toBe(true);
      const rows = sessionIdleEvents();
      expect(rows).toHaveLength(1);
      expect(rows[0]!["reason"]).toBe("wake-child-exit");
      expect(await waitUntil(async () => (await readSessionWitness(root, "sess_b"))?.kind === "idle", 5_000)).toBe(true);
      // 生命周期账：wake-consumed 在前、wake-child-exit 在后——退出观测确实活过了落定点。
      const lines = readLifecycleLines();
      const consumedAt = lines.findIndex((l) => l["event"] === "wake-consumed");
      const exitAt = lines.findIndex((l) => l["event"] === "wake-child-exit");
      expect(consumedAt).toBeGreaterThanOrEqual(0);
      expect(exitAt).toBeGreaterThan(consumedAt);
    } finally {
      handle.stop();
    }
  }, 15_000);

  it("S2 pid 归属守卫：记录的 running 自述归属于别的 pid（同 sid 新一轮唤醒）→ 旧监视器不翻", async () => {
    // 监视器活到窗末后的新竞态：旧唤醒子的退出观测期间，同 sid 可能已被新一轮唤醒
    // （新 SessionStart 写新 pid 的 running，自述时刻 ≤ 观测时刻，ts 守卫挡不住）。
    // pid 归属不一致 = 该自述属于别的进程 → 不翻，交给它自己的 Stop 钩子/判亡链。
    await seedTeam();
    await seedResidualRecord(Date.now() - 30_000);
    const base = (await readSession(root, "sess_b"))!;
    await writeSession(root, { ...base, pid: 0x7ffffff9 }); // 新一轮唤醒的宿主 pid
    const handle = startWakeLifecycleWatch({
      stateRoot: root,
      teamId: "default",
      to: "b",
      nonce: "nonce-token",
      sid: "sess_b",
      scene: "message",
      wakeLog: join(root, "logs", "wake-b-1.json"),
      lifecycleFile: wakeLifecycleFile(root, "b", Date.now()),
      stampedAt: Date.now(),
      spawnedAt: Date.now(),
      getChildPid: () => 0x7ffffff8, // 旧唤醒子（已亡）
      pollMs: 20,
      limboTimeoutMs: 3_600_000,
      wakeSlowMs: 3_600_000,
      fakeSuccessMs: 3_600_000,
      windowMs: 1_500,
      pidAliveProbe: () => false,
    });
    expect(await waitUntil(() => readLifecycleLines().some((l) => l["event"] === "wake-child-exit"))).toBe(true);
    await new Promise((r) => setTimeout(r, 300)); // 给潜在翻转留一个节拍
    const record = await readSession(root, "sess_b");
    expect(record?.liveness).toBe("running"); // 新回合的自述不被旧监视器抹掉
    expect(record?.pid).toBe(0x7ffffff9);
    expect(sessionIdleEvents()).toHaveLength(0);
    handle.stop();
  }, 10_000);
});
