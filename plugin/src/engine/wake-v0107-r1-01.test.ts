/**
 * v0.10.7（-01）定向测试：补醒去重竞态——在途检查与票据签发收进同一把注册表锁。
 *
 * - -01a〔红转绿〕进程内并发：同一目标两个 attemptWake 以 Promise.all 同时发起
 *   （注入 spawn 计数）→ nonce 恰 1、第二路 delivered=mailbox 且 note 含在途提示。
 * - -01c〔恒绿〕后到者被挡：A 经注入的 resume 停在「迁移后补醒前」，B 全速完成
 *   补醒，放行 A → A 被在途检查挡下，终态恰 1（确定性来自门闩交错，不赌时序）。
 *
 * 磁盘夹具全在系统 TEMP；-01c 用 TEMP 真实 SQLite 夹具 + 假时钟（与
 * interrupt-recovery.test.ts 同纪律）；不触真实用户目录；-01b 的真实子进程形态
 * 另见 wake-v0107-r1-01b-process.test.ts。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { writeSession, readSession } from '../core/registry.js';
import { createNodeSqliteConnector } from '../core/interrupt.js';
import { engineLogFile } from '../core/paths.js';
import { startInterruptRecovery } from './interrupt-recovery.js';
import { resumeIdleMembersOnce, type WatchdogDeps } from './watchdog.js';
import { attemptWake, type WakeRequest } from './wake.js';
import { withRegistryLock } from '../core/lock.js';
import type { SpawnResumeOptions, SpawnResumeResult } from './resume-cli.js';

const dirs: string[] = [];
const NOW = 1_700_000_000_000;
const INTERVAL = 3_000;

afterEach(() => {
  // 目录清理统一在每用例后（本文件无长寿命子进程；Windows 下 rmSync 偶发 EPERM 尽力而为）。
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

type CapturedSpawn = SpawnResumeOptions;

function fakeSpawn(pid: number | undefined, captured: CapturedSpawn[]): (opts: SpawnResumeOptions) => SpawnResumeResult {
  return (opts) => {
    captured.push(opts);
    return { pid, logFile: opts.logFile };
  };
}

function makeRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function readEngineEvents(root: string): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** 团队：lead a + 成员 b（ready）；返回共享夹具根。 */
async function seedTeam(root: string): Promise<void> {
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now: 1 });
  team.members.push({
    key: 'a', sessionId: 'sess_a', role: 'worker', joinedAt: 1, lastSeen: 1,
  } as (typeof team.members)[number]);
  team.members.push({
    key: 'b', sessionId: 'sess_b', role: 'worker', joinedAt: 1, lastSeen: 1,
  } as (typeof team.members)[number]);
  team.tasks.push({
    id: 't-1', title: '派给 b 的单', prompt: 'p', dependsOn: [], status: 'pending', assignee: null,
    attempt: 0, attemptId: null, createdBy: 'a', createdAt: NOW - 60_000, updatedAt: NOW - 60_000,
    lastProgressTs: NOW - 60_000, result: null, error: null, evidence: [], history: [], to: 'b',
  } as Parameters<typeof writeTeam>[1]['tasks'][number]);
  mkdirSync(join(root, 'teams', 'default', 'inbox'), { recursive: true });
  await writeTeam(root, team);
}

function baseReq(root: string, overrides: Partial<WakeRequest> = {}): WakeRequest {
  return {
    stateRoot: root,
    teamId: 'default',
    toAgentKey: 'b',
    toSessionId: 'sess_b',
    workspace: root,
    reason: 'dispatch',
    receiptIds: ['m1'],
    ticket: '补醒去重竞态：计算 17*23',
    env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
    cfg: { zcodeExe: 'Z.exe', zcodeCjs: 'z.cjs' },
    ...overrides,
  };
}

// ─────────────────────── -01a：进程内并发恰一次签票 ───────────────────────

describe('v0.10.7 -01a：同一目标两路并发 attemptWake 恰一次签票（注册表锁内复验）', () => {
  it('r1-01a-inflight-recheck-under-registry-lock：nonce 恰 1，第二路 mailbox 且 note 含在途提示', async () => {
    const root = makeRoot('xc-wake-01a-');
    await seedTeam(root);
    const message = createMessage('a', 'b', '并发补醒竞态的单', { taskId: 't-1' });
    await appendMailbox(root, 'default', 'b', message);

    const spawnA: CapturedSpawn[] = [];
    const spawnB: CapturedSpawn[] = [];
    // 确定性门闩：两路都通过锁外在途预检后停在测试接缝，谁都没机会签票；
    // 一起放行后，修复前会双签，修复后由注册表锁内复验只允许一张票。
    let arrivals = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const beforeNonceCreate = async (): Promise<void> => {
      arrivals += 1;
      if (arrivals === 2) release();
      await gate;
    };
    const [resA, resB] = await Promise.all([
      attemptWake(baseReq(root, {
        receiptIds: [message.id], spawn: fakeSpawn(101, spawnA), beforeNonceCreate,
      })),
      attemptWake(baseReq(root, {
        receiptIds: [message.id], spawn: fakeSpawn(102, spawnB), beforeNonceCreate,
      })),
    ]);
    expect(arrivals).toBe(2);

    const results = [resA, resB];
    const woken = results.filter((r) => r.delivered === 'wake');
    const boxed = results.filter((r) => r.delivered === 'mailbox');
    expect(woken).toHaveLength(1);
    expect(boxed).toHaveLength(1);
    // 被挡的一路：note 如实说「在途」（锁内复验命中，非静默丢弃）。
    expect(String(boxed[0]!.note)).toContain('在途');

    // 恰一次签票、恰一次 spawn。
    expect(spawnA.length + spawnB.length).toBe(1);
    expect(readdirSync(join(root, 'registry', 'wake'))).toHaveLength(1);

    // 被挡一路留痕：wake-skipped{reason 含 inflight-nonce, inflightNonce 摘要}。
    const skips = readEngineEvents(root).filter((e) => e['event'] === 'wake-skipped');
    expect(skips.some((e) => String(e['reason']).includes('inflight-nonce'))).toBe(true);
    expect(skips.some((e) => typeof e['inflightNonce'] === 'string')).toBe(true);
  });
});

// ─────────────────────── R1 锁预算与 steer 例外 ───────────────────────

describe('v0.10.7 R1：注册表进程内排队也受 2s 预算约束', () => {
  it.each([false, true])('锁被前一个临界区挂住，steer=%s：两种唤醒都保守降级邮箱', async (steer) => {
    const root = makeRoot('xc-wake-01-lock-budget-');
    await seedTeam(root);
    const message = createMessage('a', 'b', '锁超时预算');
    await appendMailbox(root, 'default', 'b', message);
    let entered!: () => void;
    const atLock = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const holder = withRegistryLock(root, async () => { entered(); await hold; });
    await atLock;
    const spawned: CapturedSpawn[] = [];
    const started = Date.now();
    try {
      const res = await attemptWake(baseReq(root, {
        receiptIds: [message.id], spawn: fakeSpawn(303, spawned),
        ...(steer ? { steer: { by: 'lead', kill: () => ({ ok: true }), sleep: async () => {} } } : {}),
      }));
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(res.delivered).toBe('mailbox');
      expect(String(res.note)).toContain('注册表锁竞争');
      expect(spawned).toHaveLength(0);
      expect(existsSync(join(root, 'registry', 'wake')) ? readdirSync(join(root, 'registry', 'wake')) : []).toHaveLength(0);
    } finally {
      release();
      await holder;
    }
  }, 15_000);
});

// ─────────────────────── -01c：后到者被挡（迁移后补醒前的门闩交错） ───────────────────────

describe('v0.10.7 -01c：迁移后补醒前的门闩交错——后到者被在途检查挡下', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('r1-01c-latecomer-blocked-after-gated-resume：A 停在补醒前，B 全速完成，放 A → 终态恰 1', async () => {
    const root = makeRoot('xc-wake-01c-');
    const peerRoot = makeRoot('xc-wake-01c-peers-');
    await seedTeam(root);
    const message = createMessage('a', 'b', 'task-assignment 门闩交错的派单', { taskId: 't-1' });
    await appendMailbox(root, 'default', 'b', message);
    // b：running（被中断残留）——宿主库有取消标记。
    await writeSession(root, {
      sessionId: 'sess_b', cwd: root, startedAt: NOW - 60_000, lastSeen: NOW,
      liveness: 'running', livenessTs: NOW, lastEventTs: NOW, lastTurnTs: NOW - 10_000,
    });
    const hostDir = makeRoot('xc-wake-01c-host-');
    const dbPath = join(hostDir, 'db.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE session (session_id text primary key, last_outcome text, time_updated integer);'
      + 'CREATE TABLE turn_usage (session_id text, turn_id text, status text, started_at integer,'
      + ' completed_at integer, cancelled_by_user integer, error_type text, error_code text,'
      + ' primary key(session_id, turn_id));',
    );
    db.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?)')
      .run('sess_b', 'turn-1', 'cancelled', NOW - 15_000, NOW - 5_000, 1, 'turn_cancelled', 'TURN_CANCELLED');
    db.prepare('INSERT OR REPLACE INTO session VALUES (?,?,?)').run('sess_b', 'interrupted', NOW - 5_000);
    db.close();

    // A 的门闩：迁移完成后、补醒（resumeIdleMembersOnce）执行前停下。
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    let aResumeEntered!: () => void;
    const aAtResume = new Promise<void>((resolve) => { aResumeEntered = resolve; });
    let aResumeDone!: () => void;
    const aDone = new Promise<void>((resolve) => { aResumeDone = resolve; });
    const spawnA: CapturedSpawn[] = [];
    const deps: WatchdogDeps = {
      stateRoot: root,
      workspace: root,
      env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      spawn: fakeSpawn(201, spawnA),
    };
    const handle = await startInterruptRecovery(deps, {
      connector: createNodeSqliteConnector({ DatabaseSync }, dbPath),
      sessionId: 'sess_b',
      intervalMs: INTERVAL,
      resume: async (): Promise<void> => {
        aResumeEntered();
        await gateA;
        await resumeIdleMembersOnce(deps);
        aResumeDone();
      },
    });
    await vi.advanceTimersByTimeAsync(INTERVAL);
    // A 已完成迁移、停在补醒前（resume 已被调用并挂起在门闩上）。
    await aAtResume;
    expect((await readSession(root, 'sess_b'))?.liveness).toBe('idle');
    expect(spawnA).toHaveLength(0);

    // B 全速完成补醒（真 attemptWake + 注入 spawn）。
    const spawnB: CapturedSpawn[] = [];
    const resB = await attemptWake(baseReq(root, { receiptIds: [message.id], spawn: fakeSpawn(202, spawnB) }));
    expect(resB.delivered, resB.note).toBe('wake');
    expect(spawnB).toHaveLength(1);

    // 放行 A：补醒路径复验在途 → 被挡下（零 spawn、零新票）。
    releaseA();
    await aDone;
    await vi.advanceTimersByTimeAsync(1);

    // 终态恰 1（等 A 的补醒链完成后断言，不赌时序）。
    expect(spawnA).toHaveLength(0);
    expect(spawnB).toHaveLength(1);
    expect(readdirSync(join(root, 'registry', 'wake'))).toHaveLength(1);
    const events = readEngineEvents(root);
    expect(events.filter((e) => e['event'] === 'wake')).toHaveLength(1);
    expect(events.filter((e) => e['event'] === 'dispatch-resume')).toHaveLength(0);
    handle?.stop();
  });
});
