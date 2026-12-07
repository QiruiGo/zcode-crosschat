/**
 * v0.10.7 定向集成单测：**peer 残留记录的 pid 被无关进程复用不得复活已判死成员**
 * （plugin/src/core/liveness.ts memberLivenessView 的 dead 谓词 + engine/watchdog.ts
 * 重新武装路径），沿用 watchdog-v0100-r7-rearm-guard.test.ts 的 mock 纪律。
 *
 * 缺陷形态（生产实测，2026-12-04~12-06 六次翻转）：
 * 已判死成员在机器全局 peer 注册表里留有残留记录（lastSeen 停在两天前）；当该记录的
 * pid 被系统回收复用给一个无关进程（生产里观察到过无关系统进程持有旧 pid），
 * scanPeers 把死行归类 `lastSeen-stale` → memberLiveness 判 heartbeat-stale → 旧视图
 * 谓词允许 heartbeat-stale 压过记录自述的 dead → 看门狗「重新武装」（台账翻 alive +
 * clearSessionDead 落裸 session-idle{prev:"dead"}）；复用持有者退出后下一拍又
 * suspect-dead、再下一拍重新判死 + 重复 member-dead 告警。v0.10.0 R7 只堵了「活性
 * 退成 no-record」的 pid 复用形态（记录 pid 复用），漏了 heartbeat-stale 本身可由
 * pid 复用制造这一种——本文件补的就是这条。
 *
 * 覆盖（对应修复方案验收 1、2）：
 *  1. 残留 peer 记录（lastSeen 两天前）+ pid 指向存活的无辜进程 + 记录自述 dead +
 *     台账 dead：持有者存活两拍、退出后再两拍（共 4 拍），台账仍 dead、记录仍 dead、
 *     零 session-idle{prev:"dead"}、member-dead 恰 1 条、suspect-dead 恰 1 条
 *     （即不复活、也不复死后二次告警）；
 *  2. 同形态下第三个成员死亡：死成员不进告警收件人名单——零 watchdog-wake{to:死成员}、
 *     其邮箱零告警、无人可通知时落 watchdog-notify-skipped。
 *
 * pid 复用的模拟：把残留 peer 记录的 pid 写成一个**真实活着的**无关进程（验收 1 用可
 * 杀掉的 sleeper 子进程以复现「持有者退出后复死」的完整生产循环；验收 2 用本测试进程
 * pid，持有者全程存活）——真进程、真 pidAlive 判定、真 scanPeers 归类，零测试钩子。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  sweepMembersOnce,
  watchdogLedgerKey,
  type WatchdogDeps,
} from "./watchdog.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import { readSession, writeSession } from "../core/registry.js";
import { writePeerRecord } from "../core/peerregistry.js";
import { localPidDomain } from "../core/peerdir.js";
import { pidAlive } from "../core/lock.js";
import { readWatchdogState } from "./watchdog-state.js";
import type { TeamState } from "../core/types.js";

const dirs: string[] = [];
let root: string;
let peerRoot: string;
const sleepers: Array<ReturnType<typeof spawn>> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "xc-wd-v0107-"));
  peerRoot = mkdtempSync(join(tmpdir(), "xc-wd-v0107-peers-"));
  dirs.push(root, peerRoot);
});

/** v0.10.7-25：kill 后等子进程退出（或 2s 到期）再删目录——Windows 下不等退出就 rmSync 偶发 EPERM。 */
async function waitChildExit(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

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

function readEngineEvents(): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function eventsOf(name: string): Array<Record<string, unknown>> {
  return readEngineEvents().filter((e) => e["event"] === name);
}

async function startSleeper(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
  await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
  child.unref();
  sleepers.push(child);
  return child.pid!;
}

/** 杀掉一个 sleeper 并等到 pidAlive 为假（复现「复用持有者退出」）。 */
async function killAndWait(pid: number): Promise<void> {
  sleepers.find((c) => c.pid === pid)?.kill();
  const deadline = Date.now() + 10_000;
  while (pidAlive(pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(pidAlive(pid)).toBe(false);
}

async function startAndKill(): Promise<number> {
  const pid = await startSleeper();
  await killAndWait(pid);
  return pid;
}

/**
 * 团队形态：lead a（判亡）+ 成员 b（判亡，之后被写入残留 peer 记录）+ 成员 c（唯一活
 * 成员，告警的对照收件人）。a 与 b 都是「会话记录 pid 已亡 + running 自述悬停」的崩溃
 * 形态（无 Stop 钩子）。
 */
async function seedTeam(): Promise<void> {
  const now = Date.now();
  const team = newTeamState({
    teamId: "default",
    founderKey: "a",
    now: 1,
    founder: { key: "a", sessionId: "sess_a", role: "worker", joinedAt: 1, lastSeen: 1 },
  });
  team.members.push(
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: 1, lastSeen: 1 },
    { key: "c", sessionId: "sess_c", role: "worker", joinedAt: 1, lastSeen: 1 },
  );
  await writeTeam(root, team);
  const deadA = await startAndKill();
  const deadB = await startAndKill();
  for (const [sid, pid] of [["sess_a", deadA], ["sess_b", deadB]] as const) {
    await writeSession(root, {
      sessionId: sid, cwd: "D:\\ws", startedAt: now - 3_600_000, lastSeen: now - 90_000,
      pid, liveness: "running", livenessTs: now - 90_000, lastEventTs: now - 90_000,
    });
  }
  // c：空闲活成员
  const liveC = await startSleeper();
  await writeSession(root, {
    sessionId: "sess_c", cwd: "D:\\ws", startedAt: now - 3_600_000, lastSeen: now - 60_000,
    pid: liveC, liveness: "idle", livenessTs: now - 60_000, lastEventTs: now - 60_000,
  });
  const { writeSessionWitness } = await import("../core/registry.js");
  await writeSessionWitness(root, "sess_c", "idle", now - 60_000);
}

function deps(): WatchdogDeps {
  return { stateRoot: root, workspace: "D:\\ws", env: { XC_MESSAGING_DIR: peerRoot } };
}

/** 残留 peer 记录：lastSeen 停在两天前，pid 指向 holder（存活 → scanPeers 归类
 *  lastSeen-stale；holder 退出后归类 pid-dead）。 */
async function seedResidualPeerRecord(holderPid: number): Promise<void> {
  const now = Date.now();
  await writePeerRecord(peerRoot, {
    pid: holderPid,
    sessionId: "sess_b",
    messagingSocketPath: `\\\\.\\pipe\\LOCAL\\xc-v0107-residual-${holderPid}`,
    pidDomain: localPidDomain(),
    peerProtocol: 1,
    peerFeatures: [],
    kind: "interactive",
    formerNames: [],
    startedAt: now - 3 * 24 * 60 * 60_000,
    lastSeen: now - 2 * 24 * 60 * 60_000,
  });
}

/** 台账里某成员的条目（复合键）。 */
async function ledgerEntry(key: string, sid: string): Promise<{ state: string } | undefined> {
  const state = await readWatchdogState(root);
  return state.members[watchdogLedgerKey(key, sid)] as { state: string } | undefined;
}

/** 跑两轮扫描（首轮 suspect、次轮确认并告警）。 */
async function sweepTwice(d: WatchdogDeps = deps()) {
  await sweepMembersOnce(d);
  return sweepMembersOnce(d);
}

/** 读一名成员的邮箱行数。 */
function mailboxCount(member: string): number {
  const file = join(root, "teams", "default", "inbox", `${member}.jsonl`);
  if (!existsSync(file)) return 0;
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").length;
}

describe("v0.10.7：peer 残留记录 pid 被复用不得复活已判死成员（重新武装 + 告警收件人）", () => {
  it("验收 1：残留 peer 记录 + pid 复用（持有者存活 2 拍、退出 2 拍）→ 台账仍 dead、记录仍 dead、零 session-idle{prev:'dead'}、member-dead 恰 1 条", async () => {
    await seedTeam();
    const confirmed = await sweepTwice();
    // 前置：lead a 与成员 b 都被确认判亡（两周期二次确认）——b 的死亡已认领、注册表已翻 dead
    expect(confirmed.dead.sort()).toEqual(["a", "b"]);
    expect(eventsOf("member-dead").filter((e) => e["member"] === "b")).toHaveLength(1);
    expect(eventsOf("suspect-dead").filter((e) => e["member"] === "b")).toHaveLength(1);
    expect((await readSession(root, "sess_b"))?.liveness).toBe("dead");

    // ── 模拟生产形态：peer 注册表残留 b 的记录（lastSeen 两天前），pid 被一个存活的
    //    无关进程复用（sleeper 子进程，可杀——复现「持有者退出后复死」的完整循环）──
    const holder = await startSleeper();
    await seedResidualPeerRecord(holder);
    expect(pidAlive(holder)).toBe(true);

    // 持有者存活的两拍 + 退出后的两拍，共 4 拍；防空转：逐拍断言成员循环真的跑过
    const rounds: Array<Awaited<ReturnType<typeof sweepMembersOnce>>> = [];
    rounds.push(await sweepMembersOnce(deps()));
    rounds.push(await sweepMembersOnce(deps()));
    await killAndWait(holder);
    rounds.push(await sweepMembersOnce(deps()));
    rounds.push(await sweepMembersOnce(deps()));

    expect(rounds).toHaveLength(4);
    for (const [i, round] of rounds.entries()) {
      // 3 名成员（a/b/c）每拍都进了活性判定循环——扫描不是启动即停的空转
      expect(round.scannedMembers, `第 ${i + 3} 拍应扫到 3 名成员`).toBe(3);
      // 修复口径下 b 不应再进任何一轮的新判死（复活的反面：不复活也就没有二次 suspect/dead）
      expect(round.dead, `第 ${i + 3} 拍不应再有新判死`).toEqual([]);
      expect(round.deathSuspects, `第 ${i + 3} 拍不应再有新疑似死亡`).toEqual([]);
    }

    // 台账仍 dead（没有被重新武装）
    expect((await ledgerEntry("b", "sess_b"))?.state).toBe("dead");
    // 注册表记录仍自述 dead（没有 clearSessionDead 把它清成 idle）
    expect((await readSession(root, "sess_b"))?.liveness).toBe("dead");
    // 零 session-idle{prev:"dead"}（重新武装路径的唯一痕迹）
    expect(
      eventsOf("session-idle").filter((e) => e["prev"] === "dead"),
      "不应出现重新武装的 session-idle{prev:'dead'}",
    ).toEqual([]);
    // member-dead / suspect-dead 不因复死循环重复（同一次死亡只通告一次）
    expect(eventsOf("member-dead").filter((e) => e["member"] === "b")).toHaveLength(1);
    expect(eventsOf("suspect-dead").filter((e) => e["member"] === "b")).toHaveLength(1);
    // 死成员邮箱不应再收到新告警
    expect(mailboxCount("b")).toBe(0);
  });

  it("验收 2：同形态下第三个成员死亡 → 死成员不进告警收件人、零 watchdog-wake{to:死成员}、无人可通知落 notify-skipped", async () => {
    await seedTeam();
    await sweepTwice();
    expect((await ledgerEntry("b", "sess_b"))?.state).toBe("dead");

    // b 的残留 peer 记录 + pid 复用（持有者 = 本测试进程，全程存活：b 的 heartbeat-stale
    // 伪活证据在 c 死亡的告警拍仍在场——有 bug 的版本会把 b 当活人塞进收件人名单）
    await seedResidualPeerRecord(process.pid);

    // 再造一次事故：把唯一的活成员 c 也弄死（pid 亡 + running 自述悬停）
    const now = Date.now();
    const deadC = await startAndKill();
    await writeSession(root, {
      sessionId: "sess_c", cwd: "D:\\ws", startedAt: now - 3_600_000, lastSeen: now - 90_000,
      pid: deadC, liveness: "running", livenessTs: now - 90_000, lastEventTs: now - 90_000,
    });

    // 两拍确认 c 的死亡；防空转：逐拍断言成员循环真的跑过、c 真的被判死
    const first = await sweepMembersOnce(deps());
    expect(first.scannedMembers, "第一拍应扫到 3 名成员").toBe(3);
    expect(first.deathSuspects).toEqual(["c"]);
    const second = await sweepMembersOnce(deps());
    expect(second.scannedMembers, "第二拍应扫到 3 名成员").toBe(3);
    expect(second.dead).toEqual(["c"]);
    expect(eventsOf("member-dead").filter((e) => e["member"] === "c")).toHaveLength(1);

    // 死成员 b 不进告警收件人：零唤醒、零告警邮件
    expect(eventsOf("watchdog-wake").filter((e) => e["to"] === "b")).toEqual([]);
    expect(mailboxCount("b"), "死成员邮箱不应再收到新告警").toBe(0);
    // 全员已判亡（lead a / b / c）⇒ 无人可通知 ⇒ watchdog-notify-skipped
    expect(eventsOf("watchdog-notify-skipped").length).toBeGreaterThanOrEqual(1);
  });
});
