/**
 * v0.10.2（活性残留修复③）：**注册表 stale 清扫**定向测试。
 *
 * 背景（53 排查 §3.1）：无 pid 记录的 running 残留是吸收态——判亡链不可达
 * （offline.ts 第 3 类空档：无 pid 证据 → no-record → 看门狗 continue）、Stop 钩子
 * 没跑过就没有 idle 写入者。真实状态根 2026-11-21 窗口的工作流 actor 残留 175 条
 * 无一自愈。
 *
 * 修法（engine/watchdog.ts sweepMembersOnce 新增一类 + core/liveness.ts
 * staleRunningSweepCandidate 纯判据）：花名册之外（或无 pid 的花名册成员，评审 F4）
 * ∧ pid 缺失或不存活 ∧ running 自述超 60min（2 × LIVENESS_EVIDENCE_FRESH_MS 推导，
 * 不新增配置）→ markSessionIdle（reason:"stale-sweep" + 证言 idle）。清扫放在团队
 * 读取之前——无团队时也要扫（僵尸残留恰恰多见于从未入队/已解散的会话）。
 *
 * 锁死契约（保守规则，误伤方向 = 宁可残留不误翻）：
 * 1. 命中三条 → 翻 idle + 审计带 reason + 证言 idle；
 * 2. **花名册成员不扫**（任何 teams/<id>/team.json 成员行命中即跳过——**按行存在判定、
 *    不筛状态**：ready/provisioning/**removed/failed** 行同样在豁免域内——它们走看门狗
 *    判亡链的全套防护）；**F4 修正**：仅限记录带有效 pid 的成员——无 pid 时判亡链
 *    不可达（唤醒目标必在花名册上，helper 早夭形态无任何自愈路径），与花名册外同扫；
 * 3. **pid 存活不扫**（进程活着就不猜；pid 复用撞活进程宁可放过）；
 * 4. **60 分钟内不扫**（真回合的工具心跳持续刷新 livenessTs，超龄 = 无引擎证据支撑）；
 * 5. 非 running 自述（idle/dead/无字段）不碰；
 * 6. **花名册读取 fail-closed（评审 F1）**：teams 枚举非 ENOENT 失败 / 单个 team.json
 *    读失败 = 花名不可知 → 本轮整体不扫（不清空 roster 把成员扫掉）；
 * 7. **锁内复验（评审 F2）**：判据通过后记录被改写为新鲜 running → 带 guard 的
 *    markSessionIdle 不翻；
 * 8. **逐条捕获（评审 F6）**：单条翻转锁忙/IO 失败不中止整轮，已翻记录不从汇总丢失。
 *
 * 本文件共 **14 例**（上表 8 条契约中第 5 条另含纯谓词直测例、第 3 条与第 8 条各含
 * 正反两向，故例数多于契约条数）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { markSessionIdle, readSession, readSessionWitness, writeSession } from "../core/registry";
import { acquireFileLock } from "../core/lock.js";
import { registryLockNames } from "../core/paths.js";
import { sessionRecordPid, staleRunningSweepCandidate } from "../core/liveness";
import { newTeamState, writeTeam } from "../core/teamstate";
import type { TeamMember } from "../core/types";
import { sweepMembersOnce, sweepStaleRunningResiduals, type WatchdogDeps } from "./watchdog";

const dirs: string[] = [];
let root: string;
let peerRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "xc-stalesweep-v0102-"));
  peerRoot = mkdtempSync(join(tmpdir(), "xc-stalesweep-v0102-peers-"));
  dirs.push(root, peerRoot);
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

function deps(): WatchdogDeps {
  return { stateRoot: root, workspace: "D:\\ws", env: { XC_MESSAGING_DIR: peerRoot } };
}

/** 播种一条 running 残留记录。 */
async function seedRunning(sid: string, ageMs: number, pid?: number): Promise<void> {
  const ts = Date.now() - ageMs;
  await writeSession(root, {
    sessionId: sid,
    cwd: "D:\\ws",
    startedAt: ts,
    lastSeen: ts,
    ...(pid !== undefined ? { pid } : {}),
    liveness: "running",
    livenessTs: ts,
    lastEventTs: ts,
  });
}

async function seedTeamWith(members: TeamMember[]): Promise<void> {
  const team = newTeamState({
    teamId: "default",
    founderKey: "a",
    now: 1,
    founder: { key: "a", sessionId: "sess_a", role: "worker", joinedAt: 1, lastSeen: 1 },
  });
  team.members.push(...members);
  await writeTeam(root, team);
}

function sessionIdleEvents(): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => e["event"] === "session-idle");
}

function engineEvents(): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** 看门狗判亡用的高位幽灵 pid（本机不存在；pidAlive 真判，零测试钩子）。 */
const GHOST_PID = 0x7fffffe0;

describe("v0.10.2 修复③：注册表 stale 清扫（保守规则）", () => {
  it("【锚点】花名册外 + 无 pid + running 超 60min → 翻 idle，审计带 reason:\"stale-sweep\"，证言 idle", async () => {
    await seedRunning("sess_zombie", 61 * 60_000); // 无 team.json（teams 目录缺失）
    const summary = await sweepMembersOnce(deps());
    expect((await readSession(root, "sess_zombie"))?.liveness).toBe("idle");
    expect(summary.staleIdleSwept).toEqual(["sess_zombie"]);
    const rows = sessionIdleEvents().filter((e) => e["sessionId"] === "sess_zombie");
    expect(rows).toHaveLength(1);
    expect(rows[0]!["prev"]).toBe("running");
    expect(rows[0]!["state"]).toBe("idle");
    expect(rows[0]!["reason"]).toBe("stale-sweep");
    expect((await readSessionWitness(root, "sess_zombie"))?.kind).toBe("idle");
  });

  it("花名册成员不被清扫（成员行命中即跳过——恢复归看门狗判亡链）", async () => {
    await seedRunning("sess_member", 61 * 60_000, GHOST_PID);
    await seedTeamWith([{ key: "b", sessionId: "sess_member", role: "worker", joinedAt: 1, lastSeen: 1 }]);
    const summary = await sweepMembersOnce(deps());
    expect(summary.staleIdleSwept).toBeUndefined();
    expect((await readSession(root, "sess_member"))?.liveness).toBe("running");
    expect(sessionIdleEvents().filter((e) => e["sessionId"] === "sess_member")).toHaveLength(0);
  });

  it("pid 存活不被清扫（本测试进程当存活 pid，真 pidAlive 判定）", async () => {
    await seedRunning("sess_alivepid", 61 * 60_000, process.pid);
    const summary = await sweepMembersOnce(deps());
    expect(summary.staleIdleSwept).toBeUndefined();
    expect((await readSession(root, "sess_alivepid"))?.liveness).toBe("running");
  });

  it("60 分钟内（30min 自述）不被清扫——真回合长静默不误伤", async () => {
    await seedRunning("sess_fresh", 30 * 60_000);
    const summary = await sweepMembersOnce(deps());
    expect(summary.staleIdleSwept).toBeUndefined();
    expect((await readSession(root, "sess_fresh"))?.liveness).toBe("running");
  });

  it("非 running 自述（陈旧 idle）不碰——零迁移零事件", async () => {
    await seedRunning("sess_idlerec", 61 * 60_000);
    // 改写成 idle 自述（同形状、60 分钟前进入 idle）
    const ts = Date.now() - 61 * 60_000;
    await writeSession(root, {
      sessionId: "sess_idlerec",
      cwd: "D:\\ws",
      startedAt: ts,
      lastSeen: ts,
      liveness: "idle",
      livenessTs: ts,
      lastEventTs: ts,
    });
    const summary = await sweepMembersOnce(deps());
    expect(summary.staleIdleSwept).toBeUndefined();
    expect((await readSession(root, "sess_idlerec"))?.liveness).toBe("idle");
    expect(sessionIdleEvents()).toHaveLength(0); // idle → idle 同态：不落迁移事件
  });

  it("F10：非 running 自述早退守卫——纯判据直接负向断言（idle/dead/无字段/损坏记录一律 false）", () => {
    // 变异实证：删掉 staleRunningSweepCandidate 的 `liveness !== 'running'` 早退，
    // 上面 5 例经 sweepMembersOnce 仍全绿（idle→idle 同态令断言照旧成立）——故补
    // 纯谓词直测锚住该行。正向对照同场钉住（守卫只挡非 running，不误伤正域）。
    const now = Date.now();
    const stale = now - 61 * 60_000;
    const base = { sessionId: "s", cwd: "D:\\ws", startedAt: stale, lastSeen: stale, livenessTs: stale, lastEventTs: stale };
    expect(staleRunningSweepCandidate({ ...base, liveness: "idle" }, now)).toBe(false);
    expect(staleRunningSweepCandidate({ ...base, liveness: "dead" }, now)).toBe(false);
    expect(staleRunningSweepCandidate({ ...base }, now)).toBe(false); // 无 liveness 字段
    expect(staleRunningSweepCandidate(undefined, now)).toBe(false);
    expect(staleRunningSweepCandidate({ ...base, liveness: "running" }, now)).toBe(true); // 正向对照
  });

  it("F4：花名册成员但记录无 pid（判亡链不可达）→ 与花名册外同走清扫兜底", async () => {
    // 唤醒目标必在花名册上；helper 早夭（从未汇报 pid）形态的记录无 pid——判亡链
    // 不可达（offline.ts 无 pid 证据 → no-record）、又豁免 stale 清扫 ⇒ 修复前无任何
    // 自愈路径。现在：无 pid 的花名册成员与花名册外同口径（60min 超龄才扫）。
    await seedRunning("sess_nopid_member", 61 * 60_000); // 无 pid
    await seedTeamWith([{ key: "b", sessionId: "sess_nopid_member", role: "worker", joinedAt: 1, lastSeen: 1 }]);
    const summary = await sweepMembersOnce(deps());
    expect(summary.staleIdleSwept).toEqual(["sess_nopid_member"]);
    expect((await readSession(root, "sess_nopid_member"))?.liveness).toBe("idle");
    const rows = sessionIdleEvents().filter((e) => e["sessionId"] === "sess_nopid_member");
    expect(rows).toHaveLength(1);
    expect(rows[0]!["reason"]).toBe("stale-sweep");
    expect((await readSessionWitness(root, "sess_nopid_member"))?.kind).toBe("idle");
  });

  it("F1：teams 路径不可枚举（非 ENOENT，如 ENOTDIR）→ fail-closed 本轮不扫 + 留痕", async () => {
    await seedRunning("sess_zombie", 61 * 60_000);
    writeFileSync(join(root, "teams"), "not a directory", "utf8"); // readdir → ENOTDIR
    const summary = await sweepMembersOnce(deps());
    expect(summary.staleIdleSwept).toBeUndefined();
    expect((await readSession(root, "sess_zombie"))?.liveness).toBe("running");
    const failed = engineEvents().filter((e) => e["event"] === "watchdog-sweep-failed");
    expect(failed.length).toBeGreaterThanOrEqual(1);
    expect(String(failed[0]!["error"])).toContain("stale-sweep");
    expect(typeof failed[0]!["teamId"]).toBe("string");
  });

  it("F1：单个 team.json 损坏且无备份 → 该队花名不可知，fail-closed 不扫其成员", async () => {
    // 旧实现「跳过该队」= 该队成员落进清扫域（误伤 + 绕过判亡链）。直写损坏文件
    // （不经 writeTeam，避免生成 .bak 触发 readTeam 的备份自愈路径）。
    await seedRunning("sess_member", 61 * 60_000); // 无 pid：无 pid 时也不该被扫
    mkdirSync(join(root, "teams", "default"), { recursive: true });
    writeFileSync(join(root, "teams", "default", "team.json"), "{ 这不是 JSON", "utf8");
    const summary = await sweepMembersOnce(deps());
    expect(summary.staleIdleSwept).toBeUndefined();
    expect((await readSession(root, "sess_member"))?.liveness).toBe("running");
    expect(sessionIdleEvents()).toHaveLength(0);
  });

  it("F2：锁内复验——判据通过后记录被改写为新鲜 running（带活 pid），带 guard 的 markSessionIdle 不翻", async () => {
    // 锁排队窗竞态（旧 zz-tmp 复现场景转正）：锁外判据成立 → 窗内新回合钩子写入
    // 新鲜 running + 活 pid → 锁内实况已不满足清扫判据 ⇒ 必须放弃翻转。
    await seedRunning("sess_race", 61 * 60_000);
    expect(staleRunningSweepCandidate(await readSession(root, "sess_race"), Date.now())).toBe(true);
    const now1 = Date.now();
    const base = (await readSession(root, "sess_race"))!;
    await writeSession(root, {
      ...base,
      lastSeen: now1,
      pid: process.pid,
      liveness: "running",
      livenessTs: now1,
      lastEventTs: now1,
    });
    expect(staleRunningSweepCandidate(await readSession(root, "sess_race"), Date.now())).toBe(false);
    // sweep 调用面同源 guard：锁内复验否决 ⇒ 零写入、零事件、零证言。
    const transition = await markSessionIdle(root, "sess_race", {
      now: Date.now(),
      reason: "stale-sweep",
      guard: (candidate, at) => staleRunningSweepCandidate(candidate, at),
    });
    expect(transition).toBeNull();
    expect((await readSession(root, "sess_race"))?.liveness).toBe("running");
    expect((await readSession(root, "sess_race"))?.pid).toBe(process.pid); // 活 pid 证据不被抹
    expect(sessionIdleEvents()).toHaveLength(0);
    expect(await readSessionWitness(root, "sess_race")).toBeUndefined();
  });

  it("F6：单条翻转锁忙（LockBusyError 穿出）不中止整轮——不抛、返回空、记录不动", async () => {
    await seedRunning("sess_lock", 61 * 60_000);
    const names = registryLockNames(root);
    // 跨进程占住 registry 文件锁（绕过进程内互斥——锁忙只在跨进程发生）。
    const held = await acquireFileLock(root, names.file, { waitMs: 1_000 });
    try {
      // 旧实现：markSessionIdle 等满 waitMs 后抛 LockBusyError 穿出 for 循环（整轮
      // 中止、汇总丢失）。修复后逐条捕获：解析为空、记录不被翻。
      expect(await sweepStaleRunningResiduals(root, Date.now())).toEqual([]);
    } finally {
      await held.release();
    }
    expect((await readSession(root, "sess_lock"))?.liveness).toBe("running");
    expect(sessionIdleEvents()).toHaveLength(0);
    expect(await readSessionWitness(root, "sess_lock")).toBeUndefined();
  }, 15_000);

  it("F6：本条 IO 失败不影响后续候选与本轮汇总——B 照常入 staleIdleSwept", async () => {
    // 让 A 的证言写入失败（witness/sess_a.json 被目录占用 → 原子写 rename/write 双失败
    // 抛错）：翻转的记录+事件已落盘、证言写爆。旧实现此刻整体抛出（B 永不入汇总）；
    // 修复后逐条捕获，B 照常翻转并入汇总。两条候选与处理顺序无关（只有 A 会失败）。
    await seedRunning("sess_a", 61 * 60_000);
    await seedRunning("sess_b", 61 * 60_000);
    mkdirSync(join(root, "registry", "witness"), { recursive: true });
    mkdirSync(join(root, "registry", "witness", "sess_a.json"), { recursive: true });
    const swept = await sweepStaleRunningResiduals(root, Date.now());
    expect(swept).toEqual(["sess_b"]);
    expect((await readSession(root, "sess_b"))?.liveness).toBe("idle");
    expect((await readSessionWitness(root, "sess_b"))?.kind).toBe("idle");
    const rows = sessionIdleEvents().filter((e) => e["sessionId"] === "sess_b");
    expect(rows).toHaveLength(1);
    expect(rows[0]!["reason"]).toBe("stale-sweep");
  });

  it("sessionRecordPid：有效 pid 单一判据（F4 复用点）", () => {
    expect(sessionRecordPid({ pid: 4242 })).toBe(4242);
    expect(sessionRecordPid({})).toBeUndefined();
    expect(sessionRecordPid({ pid: 0 })).toBeUndefined();
    expect(sessionRecordPid({ pid: -1 })).toBeUndefined();
    expect(sessionRecordPid({ pid: 1.5 })).toBeUndefined();
    expect(sessionRecordPid({ pid: Number.MAX_SAFE_INTEGER + 2 })).toBeUndefined();
    expect(sessionRecordPid(undefined)).toBeUndefined();
  });

  it("removed/failed 成员行仍在花名册内：带（已亡）pid 的超龄 running 不被清扫", async () => {
    // 「在花名册上」按**行存在**判定、不筛状态（watchdog.ts 花名册集合构建处）：removed
    // （已停机）与 failed（供给失败）成员行同样把它们的 sid 留在豁免域内——记录带有效
    // pid（此处为已亡幽灵 pid：pid 判据本会判死、年龄也超 60min，唯一挡住清扫的就是
    // 花名册豁免），残留归看门狗判亡链全套防护，不走 stale 清扫这条快刀。
    await seedRunning("sess_gone", 61 * 60_000, GHOST_PID);
    await seedRunning("sess_bad", 61 * 60_000, GHOST_PID);
    await seedTeamWith([
      { key: "gone", sessionId: "sess_gone", role: "worker", joinedAt: 1, lastSeen: 1, state: "removed", stopReason: "联调用例" },
      { key: "bad", sessionId: "sess_bad", role: "worker", joinedAt: 1, lastSeen: 1, state: "failed", error: "provision failed" },
    ]);
    const summary = await sweepMembersOnce(deps());
    expect(summary.staleIdleSwept).toBeUndefined();
    expect((await readSession(root, "sess_gone"))?.liveness).toBe("running");
    expect((await readSession(root, "sess_bad"))?.liveness).toBe("running");
    expect(sessionIdleEvents()).toHaveLength(0); // 零迁移零事件
  });
});
