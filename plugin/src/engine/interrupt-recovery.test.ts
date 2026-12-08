/**
 * v0.10.6（中断后恢复空闲）L2/L4：轮询器（engine/interrupt-recovery.ts）。
 *
 * 覆盖契约 A3（running 才轮询/3 秒节拍/不叠加/临时错误静默）、A4（启动与运行中
 * 降级矩阵、stale 清扫兜底保留）、A2/B3（新回合与 SessionStart 竞态不误翻）、
 * B1/B4/B5（迁移 + 恰一次既有补醒 + 跨轮询/双进程幂等）、B2（检测零 spawn）、
 * C2（宿主异常退出不落标记 → 不恢复）。
 *
 * 宿主库一律 TEMP 真实 SQLite 夹具或注入连接；假时钟驱动 3 秒节拍；不触真实
 * 用户目录；无 spawn 用例（fake spawn 计数）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startInterruptRecovery } from './interrupt-recovery.js';
import { sweepStaleRunningResiduals } from './watchdog.js';
import { createNodeSqliteConnector, type HostDbConnection, type HostDbConnector } from '../core/interrupt.js';
import { readSession, refreshSessionLastSeen, writeSession, writeSessionWitness } from '../core/registry.js';
import { engineLogFile } from '../core/paths.js';
import { withRegistryLock } from '../core/lock.js';
import type { WatchdogDeps } from './watchdog.js';
import type { SpawnResumeOptions, SpawnResumeResult } from './resume-cli.js';

const NOW = 1_700_000_000_000;
const INTERVAL = 3_000;

/** 推进假时钟一拍；异步 IO 的完成由各用例按事实等待。 */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** 轮询到事实成立或到期限，不用固定 realYield 次数猜异步 IO 进度。 */
async function waitFor(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  await vi.waitFor(async () => { expect(await predicate(), what).toBe(true); }, { timeout: 5_000, interval: 10 });
}

const dirs: string[] = [];
const sleepers: ReturnType<typeof spawn>[] = [];
/**
 * v0.10.7-09：本文件创建的生产 SQLite 连接的「已全部关闭」判定——teardown 先等在途
 * 连接（worker 线程）真正关闭再删夹具目录：Windows 下句柄未释放就 rmSync 偶发 EPERM
 * （v0.10.7-25 只治了子进程一面，连接句柄这面是同一清理失败的真因）。
 */
const connectorSettled: Array<() => boolean> = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
/** v0.10.7-25：kill 后等子进程退出（或 2s 到期）再删目录——Windows 下不等退出就 rmSync 偶发 EPERM。 */
async function waitChildExit(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

afterEach(async () => {
  vi.useRealTimers(); // 先恢复真时钟——下面的退出等待用真实定时器
  for (const child of sleepers.splice(0)) {
    child.kill();
    await waitChildExit(child);
  }
  for (const settled of connectorSettled.splice(0)) {
    await vi.waitFor(() => { expect(settled(), '在途 SQLite 连接已关闭').toBe(true); }, { timeout: 3_000, interval: 10 });
  }
  for (const dir of dirs.splice(0)) await rmTempDir(dir);
});

/** v0.10.7-09：Windows 下句柄迟释放的短重试兜底（25ms × 至多 80 次 ≈ 2s 上界）。 */
async function rmTempDir(dir: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (attempt < 80 && (code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY')) {
        await new Promise((resolve) => { setTimeout(resolve, 25); });
        continue;
      }
      throw error;
    }
  }
}

function makeRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function depsOf(root: string, spawnFn?: WatchdogDeps['spawn']): WatchdogDeps {
  return {
    stateRoot: root,
    workspace: root,
    env: {},
    ...(spawnFn !== undefined ? { spawn: spawnFn } : {}),
  };
}

async function seedRecord(
  root: string,
  sessionId: string,
  fields: { liveness?: 'running' | 'idle' | 'dead'; lastTurnTs?: number } = {},
): Promise<void> {
  await writeSession(root, {
    sessionId,
    cwd: root,
    startedAt: NOW - 60_000,
    lastSeen: NOW,
    liveness: fields.liveness ?? 'running',
    livenessTs: NOW,
    lastEventTs: NOW,
    ...(fields.lastTurnTs !== undefined ? { lastTurnTs: fields.lastTurnTs } : {}),
  });
}

/** TEMP 真实 SQLite 夹具库（与宿主同表结构）。 */
function makeHostDb(): { dbPath: string; addMarker: (sid: string, turnId: string, completedAt: number) => void; addCompletedTurn: (sid: string, turnId: string, completedAt: number) => void } {
  const dir = makeRoot('xc-intr-hostdb-');
  const dbPath = join(dir, 'db.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE session (session_id text primary key, last_outcome text, time_updated integer);'
    + 'CREATE TABLE turn_usage (session_id text, turn_id text, status text, started_at integer,'
    + ' completed_at integer, cancelled_by_user integer, error_type text, error_code text,'
    + ' primary key(session_id, turn_id));',
  );
  db.close();
  return {
    dbPath,
    addMarker(sid: string, turnId: string, completedAt: number): void {
      const w = new DatabaseSync(dbPath);
      w.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?)')
        .run(sid, turnId, 'cancelled', completedAt - 5_000, completedAt, 1, 'turn_cancelled', 'TURN_CANCELLED');
      w.prepare('INSERT OR REPLACE INTO session VALUES (?,?,?)').run(sid, 'interrupted', completedAt);
      w.close();
    },
    addCompletedTurn(sid: string, turnId: string, completedAt: number): void {
      const w = new DatabaseSync(dbPath);
      w.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?)')
        .run(sid, turnId, 'completed', completedAt - 5_000, completedAt, 0, null, null);
      w.prepare('INSERT OR REPLACE INTO session VALUES (?,?,?)').run(sid, 'completed', completedAt);
      w.close();
    },
  };
}

/** 计数连接器：记录每次查询的会话 id（open 数 = 查询数）。 */
function countingConnector(inner: HostDbConnector): HostDbConnector & { queriedSessions(): string[]; openCount(): number; closeCount(): number } {
  const queried: string[] = [];
  let opened = 0;
  let closed = 0;
  connectorSettled.push(() => opened === closed);
  return {
    open(): HostDbConnection {
      const conn = inner.open(); // 抛错（启动降级形态）不计 opened——teardown 判定才不被死账卡住
      opened += 1;
      return {
        get: (sql: string, ...params: unknown[]): unknown => {
          if (sql.includes('FROM turn_usage')) queried.push(String(params[0]));
          return conn.get(sql, ...params);
        },
        close: async (): Promise<void> => { await conn.close(); closed += 1; },
      };
    },
    queriedSessions: () => [...queried],
    openCount: () => opened,
    closeCount: () => closed,
  };
}

/** v0.10.7-09：裸生产连接器的最小追踪包装——teardown 等 worker 真正关闭（EPERM 真因）。 */
function tracked(inner: HostDbConnector): HostDbConnector {
  let opened = 0;
  let closed = 0;
  connectorSettled.push(() => opened === closed);
  return {
    open(): HostDbConnection {
      const conn = inner.open(); // 抛错（启动降级形态）不计 opened——同 countingConnector
      opened += 1;
      return {
        get: (sql: string, ...params: unknown[]): unknown => conn.get(sql, ...params),
        close: async (): Promise<void> => { await conn.close(); closed += 1; },
      };
    },
  };
}

function readEngineEvents(root: string): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ───────────────── A3：轮询节奏与范围 ─────────────────

describe('v0.10.6 A3：轮询（仅 running 查询、3 秒节拍、不叠加）', () => {
  it('interrupt-missing-session-id-warns-once-and-keeps-polling：缺 CLAUDE_SESSION_ID 提示一次且轮询照常', async () => {
    let opens = 0;
    const connector: HostDbConnector = {
      open: (): HostDbConnection => {
        opens += 1;
        throw Object.assign(new Error('database is locked'), { errcode: 5 });
      },
    };
    const stderr = vi.fn();
    const timerSpy = vi.spyOn(globalThis, 'setInterval');
    const handle = await startInterruptRecovery(depsOf(makeRoot('xc-intr-a3-nosid-')), { connector, stderr, intervalMs: INTERVAL });
    expect(timerSpy).toHaveBeenCalledWith(expect.any(Function), INTERVAL);
    expect(handle).toBeDefined();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toBe('[zcode-crosschat] interrupt-idle detection idle: CLAUDE_SESSION_ID not set; polling continues without a target session\n');
    await handle?.runTick();
    await handle?.runTick();
    expect(opens).toBe(1); // 仅启动探测；无目标会话，后续拍零查询
    expect(stderr).toHaveBeenCalledTimes(1);
    handle?.stop();
    timerSpy.mockRestore();
  });

  it('interrupt-present-session-id-no-warning：有 CLAUDE_SESSION_ID 时不提示', async () => {
    const connector: HostDbConnector = {
      open: (): HostDbConnection => { throw Object.assign(new Error('database is locked'), { errcode: 5 }); },
    };
    const stderr = vi.fn();
    const handle = await startInterruptRecovery(
      { stateRoot: makeRoot('xc-intr-a3-sid-'), workspace: '', env: { CLAUDE_SESSION_ID: 's-present' } },
      { connector, stderr, intervalMs: INTERVAL },
    );
    expect(handle).toBeDefined();
    await handle?.runTick();
    expect(stderr).not.toHaveBeenCalled();
    handle?.stop();
  });

  it('interrupt-poll-running-only-3s：idle/dead/无记录零查询；running 每 3 秒一拍', async () => {
    const root = makeRoot('xc-intr-a3-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    await seedRecord(root, 'idle-1', { liveness: 'idle', lastTurnTs: NOW - 10_000 });
    await seedRecord(root, 'dead-1', { liveness: 'dead', lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    const connector = countingConnector(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const stderr = vi.fn();
    const resume = vi.fn(async () => {});
    const handle = await startInterruptRecovery(depsOf(root), { connector, stderr, resume, sessionId: 'run-1', intervalMs: INTERVAL });
    expect(handle).toBeDefined();
    // 启动探测：一次真实查询（哨兵会话 id，不命中任何记录）。
    expect(connector.openCount()).toBe(1);
    expect(connector.queriedSessions()).toEqual(['__zcode_crosschat_interrupt_probe__']);
    // 2999ms：不到一拍。
    await advance(INTERVAL - 1);
    expect(connector.openCount()).toBe(1);
    // 3000ms：第一拍——只有 running 的 run-1 被查询（无标记 → 无迁移无补醒）。
    await advance(1);
    await waitFor(() => connector.openCount() === 2, '第一拍查询已发生');
    expect(connector.openCount()).toBe(2);
    expect(connector.queriedSessions().slice(-1)).toEqual(['run-1']);
    await advance(INTERVAL);
    await waitFor(() => connector.openCount() === 3, '第二拍查询已发生');
    // v0.10.7-09：否定性断言（resume/stderr 未调用）前等第二拍查询连接已关闭——
    // 该拍判定（无标记 → 不迁移不补醒）已做出，断言不再是「尚未发生」的假绿。
    await waitFor(() => connector.closeCount() === 3, '第二拍查询已完成（判定已做出）');
    expect(connector.openCount()).toBe(3);
    expect(connector.queriedSessions().filter((sid) => sid === 'run-1')).toHaveLength(2);
    expect(connector.queriedSessions().some((sid) => sid === 'idle-1' || sid === 'dead-1')).toBe(false);
    expect(resume).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    handle?.stop();
    await advance(INTERVAL * 3);
    expect(connector.openCount()).toBe(3); // stop 后零查询
    // 无任何 running 记录的状态根：一拍零查询。
    const emptyRoot = makeRoot('xc-intr-a3-empty-');
    const connector2 = countingConnector(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const handle2 = await startInterruptRecovery(depsOf(emptyRoot), { connector: connector2, stderr, resume, sessionId: 'run-1', intervalMs: INTERVAL });
    await advance(INTERVAL);
    expect(connector2.queriedSessions().filter((sid) => sid !== '__zcode_crosschat_interrupt_probe__')).toHaveLength(0);
    handle2?.stop();
  });

  it('interrupt-poll-current-session-only：本会话 running 才查询，其他 running 会话零查询零迁移', async () => {
    const root = makeRoot('xc-intr-a3-self-');
    await seedRecord(root, 'self', { lastTurnTs: NOW - 10_000 });
    await seedRecord(root, 'other', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('self', 'turn-self', NOW - 5_000);
    host.addMarker('other', 'turn-other', NOW - 5_000);
    const connector = countingConnector(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const resume = vi.fn(async () => {});
    const handle = await startInterruptRecovery(depsOf(root), { connector, sessionId: 'self', resume, intervalMs: INTERVAL });
    await handle?.runTick(); // 返回即本拍完整结束，后续对照断言不再抢在判定前
    expect(connector.queriedSessions().filter((sid) => sid !== '__zcode_crosschat_interrupt_probe__')).toEqual(['self']);
    expect((await readSession(root, 'self'))?.liveness).toBe('idle');
    expect((await readSession(root, 'other'))?.liveness).toBe('running');
    expect((await readSession(root, 'other'))?.handledInterruptTurnId).toBeUndefined();
    handle?.stop();
  });

  it('interrupt-poll-no-overlap：上一拍未结束不叠加', async () => {
    const root = makeRoot('xc-intr-a3-nl-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const connector = countingConnector(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    let releaseResume: (() => void) | undefined;
    const resume = vi.fn(async () => {
      await new Promise<void>((done) => { releaseResume = done; });
    });
    const handle = await startInterruptRecovery(depsOf(root), { connector, resume, sessionId: 'run-1', intervalMs: INTERVAL });
    await advance(INTERVAL); // 第一拍：迁移 + resume 挂起
    await waitFor(() => resume.mock.calls.length === 1, '迁移后的补醒已进入挂起状态');
    expect(resume).toHaveBeenCalledTimes(1);
    await advance(INTERVAL * 3); // 挂起期间的三拍全部跳过
    expect(resume).toHaveBeenCalledTimes(1);
    expect(connector.queriedSessions().filter((sid) => sid === 'run-1')).toHaveLength(1);
    releaseResume?.();
    await advance(1);
    // v0.10.7-09：释放后的一拍改 runTick 直驱（advanceTimersByTimeAsync 不 flush 真实
    // 查询 IO）——await 返回即整拍完成，「恰 1」断言不再有假绿窗口。
    await handle?.runTick(); // 释放后下一拍照常（幂等：无二次迁移/补醒）
    expect(resume).toHaveBeenCalledTimes(1);
    handle?.stop();
  });

  it('interrupt-poll-transient-errors-silent：locked/busy 忽略该次轮询——不报错、不审计、继续', async () => {
    const root = makeRoot('xc-intr-a3-tr-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    let opens = 0;
    const failing: HostDbConnector = {
      open: (): HostDbConnection => {
        opens += 1;
        throw Object.assign(new Error('database is locked'), { errcode: 5 });
      },
    };
    const stderr = vi.fn();
    const resume = vi.fn(async () => {});
    const handle = await startInterruptRecovery(depsOf(root), { connector: failing, stderr, resume, sessionId: 'run-1', intervalMs: INTERVAL });
    expect(handle).toBeDefined(); // 临时错误不降级
    // v0.10.7-09：三拍改 runTick 直驱——await 返回即该拍完整走完（listRunning →
    // open 抛错 → transient 判定已做出），「不迁移不补醒不报错」不再是「尚未发生」
    // 的假绿；假时钟的 advanceTimersByTimeAsync 不会 flush 真实 fs IO。
    await handle?.runTick();
    await handle?.runTick();
    await handle?.runTick();
    expect(opens).toBe(4); // 启动探测 + 三拍：每拍都真实尝试了查询（继续轮询）
    expect(stderr).not.toHaveBeenCalled();
    expect(readEngineEvents(root)).toHaveLength(0);
    expect((await readSession(root, 'run-1'))?.liveness).toBe('running');
    expect(resume).not.toHaveBeenCalled();
    handle?.stop();
  });

  it('interrupt-detect-typeerror-degrades：连接器 TypeError 按 unsupported 降级，恰一行 stderr、零审计', async () => {
    const root = makeRoot('xc-intr-a4-type-');
    const stderr = vi.fn();
    const connector: HostDbConnector = {
      open: (): HostDbConnection => { throw new TypeError('DatabaseSync.deserialize is not a function'); },
    };
    const handle = await startInterruptRecovery(depsOf(root), { connector, stderr, sessionId: 'run-1' });
    expect(handle).toBeUndefined();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toContain('interrupt-idle detection disabled (unsupported)');
    expect(readEngineEvents(root)).toEqual([]);
  });

  it('interrupt-detect-twenty-transient-failures：连续 20 拍同类临时错误只提示一次且继续轮询', async () => {
    const root = makeRoot('xc-intr-a3-twenty-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    let opens = 0;
    const connector: HostDbConnector = {
      open: (): HostDbConnection => {
        opens += 1;
        throw Object.assign(new Error('database is locked'), { errcode: 5 });
      },
    };
    const stderr = vi.fn();
    const handle = await startInterruptRecovery(depsOf(root), { connector, stderr, sessionId: 'run-1', intervalMs: INTERVAL });
    expect(handle).toBeDefined();
    expect(opens).toBe(1); // 启动探测不计入连续拍数
    for (let i = 0; i < 19; i += 1) await handle?.runTick();
    expect(stderr).not.toHaveBeenCalled();
    await handle?.runTick();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toBe('[zcode-crosschat] 中断检测连续读取失败：database is locked，仍在重试\n');
    for (let i = 0; i < 3; i += 1) await handle?.runTick();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(opens).toBe(24); // 20 拍提示后仍继续重试
    expect(readEngineEvents(root)).toEqual([]);
    handle?.stop();
  });
});

// ───────────────── A4：降级矩阵与兜底 ─────────────────

describe('v0.10.6 A4：降级（静默关闭 + 恰一行 stderr + stale 清扫兜底）', () => {
  it('interrupt-detect-degrade-matrix：启动时各降级形态恰一条原因行、返回 undefined、零审计', async () => {
    const root = makeRoot('xc-intr-a4-');
    const host = makeHostDb();
    const cases: Array<{ name: string; connector?: HostDbConnector; loadSqlite?: () => Promise<unknown> }> = [
      { name: 'db-missing', connector: tracked(createNodeSqliteConnector({ DatabaseSync }, join(host.dbPath, '..', 'missing.sqlite'))) },
      { name: 'not-a-database', connector: makeBadFileConnector(root) },
      { name: 'schema-missing', connector: makeNoTableConnector() },
      { name: 'permission', connector: makeFailingOpenConnector('EACCES') },
      { name: 'node-sqlite-unavailable（动态 import 失败）', loadSqlite: async () => { throw new Error('Cannot find module'); } },
      { name: 'node-sqlite-unavailable（DatabaseSync 不可用）', loadSqlite: async () => ({}) },
    ];
    for (const { name, connector, loadSqlite: loader } of cases) {
      const stderr = vi.fn();
      const handle = await startInterruptRecovery(
        depsOf(root),
        {
          ...(connector !== undefined ? { connector } : {}),
          ...(loader !== undefined ? { loadSqlite: loader as () => Promise<typeof import('node:sqlite') | undefined> } : {}),
          stderr,
          sessionId: 'run-1',
          intervalMs: INTERVAL,
        },
      );
      expect(handle, name).toBeUndefined();
      expect(stderr, name).toHaveBeenCalledTimes(1);
      expect(stderr.mock.calls[0]?.[0], name).toMatch(/^\[zcode-crosschat\] interrupt-idle detection disabled \(.+\); stale sweep remains the fallback\n$/);
      await advance(INTERVAL * 2);
      expect(stderr, `${name}：只记一次`).toHaveBeenCalledTimes(1);
    }
    expect(readEngineEvents(root)).toHaveLength(0); // 零 engine 审计
  });

  it('interrupt-detect-midrun-schema-change-closes：运行中途缺表 → 关闭检测且只补一行', async () => {
    const root = makeRoot('xc-intr-a4-mid-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    let schemaBroken = false;
    const inner = tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const connector: HostDbConnector = {
      open: (): HostDbConnection => {
        const conn = inner.open();
        if (!schemaBroken) return conn;
        return {
          get: (): unknown => { throw new Error('no such table: turn_usage'); },
          close: async (): Promise<void> => { await conn.close(); },
        };
      },
    };
    const stderr = vi.fn();
    const handle = await startInterruptRecovery(depsOf(root), { connector, stderr, sessionId: 'run-1', intervalMs: INTERVAL });
    expect(handle).toBeDefined();
    expect(stderr).not.toHaveBeenCalled();
    schemaBroken = true;
    await advance(INTERVAL);
    await waitFor(() => stderr.mock.calls.length === 1, '运行中途降级原因已写入');
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toContain('schema-missing');
    await advance(INTERVAL * 2);
    expect(stderr).toHaveBeenCalledTimes(1); // 关闭后零重复
    handle?.stop();
  });

  it('interrupt-detect-stale-sweep-fallback：检测降级后 60 分钟 stale 清扫照常兜底', async () => {
    const root = makeRoot('xc-intr-a4-sweep-');
    // 检测降级形态：库不存在。
    const stderr = vi.fn();
    const handle = await startInterruptRecovery(depsOf(root), {
      connector: tracked(createNodeSqliteConnector({ DatabaseSync }, join(root, 'missing.sqlite'))),
      stderr,
      intervalMs: INTERVAL,
    });
    expect(handle).toBeUndefined();
    // 陈旧 running 残留（>60min、无 pid、无新鲜证据）——既有清扫面翻 idle。
    await writeSession(root, {
      sessionId: 'stale-1', cwd: root, startedAt: NOW - 7_200_000, lastSeen: NOW - 7_200_000,
      liveness: 'running', livenessTs: NOW - 3_700_000, lastEventTs: NOW - 3_700_000, lastTurnTs: NOW - 3_700_000,
    });
    const swept = await sweepStaleRunningResiduals(root, NOW);
    expect(swept).toEqual(['stale-1']);
    expect((await readSession(root, 'stale-1'))?.liveness).toBe('idle');
  });
});

function makeBadFileConnector(root: string): HostDbConnector {
  const badPath = join(root, 'bad.sqlite');
  writeFileSync(badPath, 'not a sqlite database');
  return tracked(createNodeSqliteConnector({ DatabaseSync }, badPath));
}

function makeNoTableConnector(): HostDbConnector {
  const dir = makeRoot('xc-intr-a4-notable-');
  const dbPath = join(dir, 'notable.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE session (session_id text primary key, last_outcome text)');
  db.close();
  return tracked(createNodeSqliteConnector({ DatabaseSync }, dbPath));
}

function makeFailingOpenConnector(code: string): HostDbConnector {
  return {
    open: (): HostDbConnection => {
      throw Object.assign(new Error('permission denied'), { code });
    },
  };
}

// ───────────────── B1/B4/B5：迁移、补醒与幂等 ─────────────────

describe('v0.10.6 B1/B4/B5：迁移与既有补醒', () => {
  it('interrupt-idle-existing-redelivery-once：命中 → idle + 恰一次补醒 + 审计一条', async () => {
    const root = makeRoot('xc-intr-b1-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const connector = tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const resume = vi.fn(async () => {});
    const handle = await startInterruptRecovery(depsOf(root), { connector, resume, sessionId: 'run-1', intervalMs: INTERVAL });
    await advance(INTERVAL);
    await waitFor(() => resume.mock.calls.length >= 1, '迁移后的既有补醒路径被恰调用一次');
    const record = await readSession(root, 'run-1');
    expect(record?.liveness).toBe('idle');
    expect(record?.idleReason).toBe('interrupt-marker');
    expect(record?.handledInterruptTurnId).toBe('turn-1');
    expect(resume).toHaveBeenCalledTimes(1);
    const idles = readEngineEvents(root).filter((event) => event['event'] === 'session-idle');
    expect(idles).toHaveLength(1);
    expect(idles[0]).toMatchObject({ source: 'interrupt-marker', turnId: 'turn-1' });
    // 后续拍：同 turn 幂等——不再迁移、不再补醒。v0.10.7-09：此断言无时序窗口——记录
    // 已 idle，后续拍在 listRunning 候选层就被过滤（零查询零动作），重复 resume 需要
    // listRunning 过滤与 B5 锁内复验两层同时失效，不属本断言职责，无需等待锚。
    await advance(INTERVAL * 3);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(readEngineEvents(root).filter((event) => event['event'] === 'session-idle')).toHaveLength(1);
    handle?.stop();
  });

  it('interrupt-marker-idempotent-cross-process：两个轮询器（多 MCP server）同拍只迁移一次', async () => {
    const root = makeRoot('xc-intr-b5-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const connector = tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const resumeA = vi.fn(async () => {});
    const resumeB = vi.fn(async () => {});
    const handleA = await startInterruptRecovery(depsOf(root), { connector, resume: resumeA, sessionId: 'run-1', intervalMs: INTERVAL });
    const handleB = await startInterruptRecovery(depsOf(root), { connector, resume: resumeB, sessionId: 'run-1', intervalMs: INTERVAL });
    await advance(INTERVAL * 3);
    await waitFor(() => readEngineEvents(root).filter((event) => event['event'] === 'session-idle').length === 1, '唯一迁移与审计已落盘');
    expect(readEngineEvents(root).filter((event) => event['event'] === 'session-idle')).toHaveLength(1);
    await waitFor(() => resumeA.mock.calls.length + resumeB.mock.calls.length === 1, '唯一迁移者完成一次补醒');
    expect(resumeA.mock.calls.length + resumeB.mock.calls.length).toBe(1);
    expect((await readSession(root, 'run-1'))?.liveness).toBe('idle');
    handleA?.stop();
    handleB?.stop();
  });

  it('interrupt-stop-invalidates-inflight-migration：锁排队时 stop，释放锁后零迁移零补醒', async () => {
    const root = makeRoot('xc-intr-stop-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const connector = countingConnector(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const resume = vi.fn(async () => {});
    let releaseLock!: () => void;
    let locked!: () => void;
    const lockAcquired = new Promise<void>((resolve) => { locked = resolve; });
    const holding = withRegistryLock(root, async () => {
      locked();
      await new Promise<void>((resolve) => { releaseLock = resolve; });
    });
    await lockAcquired;
    const handle = await startInterruptRecovery(depsOf(root), { connector, sessionId: 'run-1', resume, intervalMs: INTERVAL });
    await advance(INTERVAL);
    await waitFor(() => connector.queriedSessions().includes('run-1'), '标记查询已发生、迁移正在锁队列等待');
    handle?.stop();
    releaseLock();
    await holding;
    await advance(INTERVAL * 2);
    expect((await readSession(root, 'run-1'))?.liveness).toBe('running');
    expect(resume).not.toHaveBeenCalled();
    expect(readEngineEvents(root)).toEqual([]);
  });

  it('interrupt-stop-invalidates-inflight-lookup：标记查询在途时 stop，返回后零迁移零补醒', async () => {
    const root = makeRoot('xc-intr-stop-query-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const inner = tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    let release!: () => void;
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => { arrived = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const connector: HostDbConnector = {
      open: (): HostDbConnection => {
        const conn = inner.open();
        return {
          get: async (sql: string, ...params: unknown[]): Promise<unknown> => {
            if (sql.includes('FROM turn_usage') && params[0] === 'run-1') {
              arrived();
              await gate;
            }
            return await conn.get(sql, ...params);
          },
          close: async (): Promise<void> => { await conn.close(); },
        };
      },
    };
    const resume = vi.fn(async () => {});
    const handle = await startInterruptRecovery(depsOf(root), { connector, sessionId: 'run-1', resume, intervalMs: INTERVAL });
    await advance(INTERVAL);
    await reached;
    handle?.stop();
    release();
    await advance(INTERVAL * 2);
    expect((await readSession(root, 'run-1'))?.liveness).toBe('running');
    expect(resume).not.toHaveBeenCalled();
    expect(readEngineEvents(root)).toEqual([]);
  });

  it('interrupt-witness-failure-keeps-resume：记录已转 idle 但证言写失败仍执行本次补醒', async () => {
    const root = makeRoot('xc-intr-witness-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const { witnessFile } = await import('../core/paths.js');
    mkdirSync(witnessFile(root, 'run-1'), { recursive: true }); // 原子写目标被目录占用 → 证言写失败
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const resume = vi.fn(async () => {});
    const handle = await startInterruptRecovery(depsOf(root), {
      connector: tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath)), sessionId: 'run-1', resume, intervalMs: INTERVAL,
    });
    await advance(INTERVAL);
    await waitFor(() => resume.mock.calls.length === 1, '证言失败不丢弃本次迁移的补醒');
    expect((await readSession(root, 'run-1'))?.liveness).toBe('idle');
    expect(resume).toHaveBeenCalledTimes(1);
    handle?.stop();
  });

  it('interrupt-idle-no-direct-wake：检测与迁移零 spawn（deps.spawn 计数恒 0）', async () => {
    const root = makeRoot('xc-intr-b2-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const spawnCalls: SpawnResumeOptions[] = [];
    const fakeSpawn = (opts: SpawnResumeOptions): SpawnResumeResult => {
      spawnCalls.push(opts);
      return { pid: 1, logFile: opts.logFile };
    };
    const resume = vi.fn(async () => {}); // 补醒路径注入为观察哨——spawn 只能来自它内部
    const handle = await startInterruptRecovery(depsOf(root, fakeSpawn), {
      connector: tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath)),
      sessionId: 'run-1',
      resume,
      intervalMs: INTERVAL,
    });
    await advance(INTERVAL * 2);
    await waitFor(async () => (await readSession(root, 'run-1'))?.liveness === 'idle', '检测迁移已完成');
    expect((await readSession(root, 'run-1'))?.liveness).toBe('idle');
    expect(spawnCalls).toHaveLength(0); // B2：检测与状态迁移本身不触发任何回合
    handle?.stop();
  });

  it('interrupt-recovery-existing-resume-wakes-member：默认补醒 = 既有 idle 补醒（未读派单经 fake spawn 唤醒）', async () => {
    const root = makeRoot('xc-intr-b4-');
    const peerRoot = makeRoot('xc-intr-b4-peers-');
    // 团队：lead a + 成员 b（b 即被中断的会话）。
    const { newTeamState, writeTeam } = await import('../core/teamstate.js');
    const { appendMailbox, createMessage } = await import('../core/mailbox.js');
    const team = newTeamState({
      teamId: 'default', founderKey: 'a', now: 1,
      founder: { key: 'a', sessionId: 'sess_a', role: 'worker', joinedAt: 1, lastSeen: 1 },
    });
    team.members.push({ key: 'b', sessionId: 'run-1', role: 'worker', joinedAt: 1, lastSeen: 1 });
    // 任务板在场（未读判据 isCurrentMail 要求任务现行——与 watchdog 补醒测试同款夹具）。
    team.tasks.push({
      id: 't-1', title: '派给 b 的单', prompt: 'p', dependsOn: [], status: 'pending', assignee: null,
      attempt: 0, attemptId: null, createdBy: 'a', createdAt: NOW - 60_000, updatedAt: NOW - 60_000,
      lastProgressTs: NOW - 60_000, result: null, error: null, evidence: [], history: [], to: 'b',
    } as Parameters<typeof writeTeam>[1]['tasks'][number]);
    await writeTeam(root, team);
    // 未读派单（须处理消息在 b 中断期间积压）。
    const message = createMessage('a', 'b', 'task-assignment 派给 b 的单', { taskId: 't-1' });
    await appendMailbox(root, 'default', 'b', message);
    // b：running（被中断残留）——宿主库有取消标记。
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    await writeSession(root, {
      sessionId: 'stale-outside-team', cwd: root, startedAt: NOW - 7_200_000, lastSeen: NOW - 7_200_000,
      liveness: 'running', livenessTs: NOW - 3_700_000, lastEventTs: NOW - 3_700_000, lastTurnTs: NOW - 3_700_000,
    });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const spawnCalls: SpawnResumeOptions[] = [];
    const fakeSpawn = (opts: SpawnResumeOptions): SpawnResumeResult => {
      spawnCalls.push(opts);
      return { pid: 4242, logFile: opts.logFile };
    };
    const deps: WatchdogDeps = {
      stateRoot: root,
      workspace: root,
      // XC_MEM_WAKE_GATE=off：请求 env 显式声明容量闸关（docs/TESTING.md §4——单元
      // 测试不依赖宿主当时可用内存；唤醒判定本身不是本用例的被测面）。
      env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      spawn: fakeSpawn,
    };
    // 不注入 resume —— 走缺省既有补醒路径（sweepMembersOnce）。
    const handle = await startInterruptRecovery(deps, {
      connector: tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath)),
      sessionId: 'run-1',
      intervalMs: INTERVAL,
    });
    await advance(INTERVAL * 2);
    // 缺省补醒是一次完整 sweep（多轮真实 IO）——按事实轮询到 fake spawn 与审计落盘。
    await waitFor(() => spawnCalls.length >= 1, '未读派单经既有补醒路径真唤醒（fake spawn）');
    await waitFor(() => readEngineEvents(root).some((event) => event['event'] === 'dispatch-resume'), 'dispatch-resume 审计落盘');
    expect((await readSession(root, 'run-1'))?.liveness).toBe('idle');
    // 既有补醒：b 空闲 + 未读派单 → dispatch-resume 真唤醒（fake spawn 恰一次）。
    expect(spawnCalls).toHaveLength(1);
    const resumeEvents = readEngineEvents(root).filter((event) => event['event'] === 'dispatch-resume');
    expect(resumeEvents).toHaveLength(1);
    expect(resumeEvents[0]).toMatchObject({ to: 'b', sessionId: 'run-1' });
    // F1：默认 resume 只补醒，不夹带完整 sweep 的 stale 清扫/判亡通知。
    expect((await readSession(root, 'stale-outside-team'))?.liveness).toBe('running');
    expect(readEngineEvents(root).filter((event) => event['event'] === 'member-dead')).toEqual([]);
    handle?.stop();
  });

  it('interrupt-idle-uncovered-mail-boundary：无 wakeDeferred 且不属既有候选的须处理消息 → 零新增唤醒', async () => {
    const root = makeRoot('xc-intr-b4-bound-');
    const peerRoot = makeRoot('xc-intr-b4-bound-peers-');
    // steer 消息（must-process）但无 taskId、非回执、无 wakeDeferred——不在既有补醒
    // 候选（派单/紧急回执/延后须处理）里：B4 不新增消息类别，恢复后不唤醒、pull 兜底。
    const { newTeamState, writeTeam } = await import('../core/teamstate.js');
    const { appendMailbox, createMessage } = await import('../core/mailbox.js');
    const team = newTeamState({
      teamId: 'default', founderKey: 'a', now: 1,
      founder: { key: 'a', sessionId: 'sess_a', role: 'worker', joinedAt: 1, lastSeen: 1 },
    });
    team.members.push({ key: 'b', sessionId: 'run-1', role: 'worker', joinedAt: 1, lastSeen: 1 });
    await writeTeam(root, team);
    const message = { ...createMessage('a', 'b', '纠偏：方向错了，停下来'), steer: true } as ReturnType<typeof createMessage>;
    await appendMailbox(root, 'default', 'b', message);
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const spawnCalls: SpawnResumeOptions[] = [];
    const deps: WatchdogDeps = {
      stateRoot: root,
      workspace: root,
      env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      spawn: (opts: SpawnResumeOptions): SpawnResumeResult => {
        spawnCalls.push(opts);
        return { pid: 9, logFile: opts.logFile };
      },
    };
    const handle = await startInterruptRecovery(deps, {
      connector: tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath)),
      sessionId: 'run-1',
      intervalMs: INTERVAL,
    });
    // v0.10.7-09：改 runTick 直驱——await 返回即「迁移 + 缺省补醒整链已完整返回」，
    // 「零唤醒/零 resume 审计」的否定性断言不再踩「补醒还在途」的假绿窗口。
    await handle?.runTick();
    await advance(INTERVAL * 2);
    await handle?.runTick(); // 后续一拍同样直驱完成：幂等零新增唤醒
    expect((await readSession(root, 'run-1'))?.liveness).toBe('idle');
    expect(spawnCalls).toHaveLength(0); // 既有路径本来不覆盖的类别：零新增唤醒
    const resumeEvents = readEngineEvents(root).filter((event) => event['event'] === 'dispatch-resume' || event['event'] === 'report-resume');
    expect(resumeEvents).toHaveLength(0);
    // 消息不动（未读仍在邮箱，pull 兜底不丢）。
    const { readMailbox } = await import('../core/mailbox.js');
    const box = await readMailbox(root, 'default', 'b');
    expect(box.find((entry) => entry.id === message.id)?.readAt).toBeUndefined();
    handle?.stop();
  });

  it('interrupt-idle-mailbox-unchanged：检测与迁移不改邮箱字节（readAt 不被写坏）', async () => {
    const root = makeRoot('xc-intr-b4-mail-');
    const { appendMailbox, createMessage } = await import('../core/mailbox.js');
    const { inboxFile } = await import('../core/paths.js');
    const message = createMessage('a', 'b', '积压消息');
    await appendMailbox(root, 'default', 'b', message);
    const mailboxFile = inboxFile(root, 'default', 'b');
    const bytesBefore = readFileSync(mailboxFile);
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const handle = await startInterruptRecovery(depsOf(root), {
      connector: tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath)),
      sessionId: 'run-1',
      resume: vi.fn(async () => {}),
      intervalMs: INTERVAL,
    });
    await advance(INTERVAL * 2);
    await waitFor(async () => (await readSession(root, 'run-1'))?.liveness === 'idle', '检测迁移已完成');
    expect((await readSession(root, 'run-1'))?.liveness).toBe('idle');
    expect(readFileSync(mailboxFile).equals(bytesBefore)).toBe(true);
    handle?.stop();
  });
});

// ───────────────── A2/B3/C2：门槛、竞态与未覆盖边界 ─────────────────

describe('v0.10.6 A2/B3/C2：时效门槛与边界', () => {
  it('interrupt-then-immediate-prompt-keeps-running：中断后立即输入 → 新 lastTurnTs 让旧标记被忽略', async () => {
    const root = makeRoot('xc-intr-b3-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    // 用户中断后马上又输入：UserPromptSubmit 盖写 lastTurnTs 并重新标 running。
    await refreshSessionLastSeen(root, 'run-1', { now: NOW - 1_000 });
    const record = await readSession(root, 'run-1');
    expect(record?.liveness).toBe('running');
    expect(record?.lastTurnTs).toBe(NOW - 1_000);
    const connector = countingConnector(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const handle = await startInterruptRecovery(depsOf(root), {
      connector,
      sessionId: 'run-1',
      resume: vi.fn(async () => {}),
      intervalMs: INTERVAL,
    });
    // v0.10.7-09：三拍均直驱到完整返回，否定性断言前整拍判定已结束。
    await handle?.runTick();
    await handle?.runTick();
    await handle?.runTick();
    expect((await readSession(root, 'run-1'))?.liveness).toBe('running'); // 新回合不被误翻
    expect(readEngineEvents(root).filter((event) => event['event'] === 'session-idle')).toHaveLength(0);
    handle?.stop();
  });

  it('interrupt-new-turn-wins-query-race：标记查询挂起时真实新回合写入 lastTurnTs，返回后不迁移', async () => {
    const root = makeRoot('xc-intr-b3-query-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const inner = tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    let release!: () => void;
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => { arrived = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const connector: HostDbConnector = {
      open: (): HostDbConnection => {
        const conn = inner.open();
        return {
          get: async (sql: string, ...params: unknown[]): Promise<unknown> => {
            if (sql.includes('FROM turn_usage') && params[0] === 'run-1') {
              arrived();
              await gate;
            }
            return await conn.get(sql, ...params);
          },
          close: (): void | Promise<void> => conn.close(),
        };
      },
    };
    const resume = vi.fn(async () => {});
    const handle = await startInterruptRecovery(depsOf(root), { connector, sessionId: 'run-1', resume, intervalMs: INTERVAL });
    await advance(INTERVAL);
    await reached;
    await refreshSessionLastSeen(root, 'run-1', { now: NOW });
    release();
    // v0.10.7-09：锁屏障——若本拍发起了迁移，它此刻已在锁内按新 lastTurnTs 复验完，
    // 「最终保持 running」的断言不再踩「迁移还在途」的假绿窗口。
    await withRegistryLock(root, async () => {});
    await advance(INTERVAL * 2);
    expect((await readSession(root, 'run-1'))?.liveness).toBe('running');
    expect((await readSession(root, 'run-1'))?.lastTurnTs).toBe(NOW);
    expect(resume).not.toHaveBeenCalled();
    handle?.stop();
  });

  it('interrupt-new-turn-wins-lock-queue-race：迁移锁排队期间新回合写入，最终保持 running', async () => {
    // v0.10.7-09：改真时钟——假时钟下 withFileLock 的退避/冲突重试 setTimeout 无人推进，
    // 释放与再获取在 Windows 上偶发 unlink/open 冲突时 Promise.all 永久挂起（全量里
    // 两次 20s 超时的真因：负载越高文件竞争概率越大）。本用例不测节拍，tick 用 runTick
    // 直驱，不依赖定时器面。
    vi.useRealTimers();
    const root = makeRoot('xc-intr-b3-lock-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    const connector = countingConnector(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    let releaseLock!: () => void;
    let locked!: () => void;
    const lockAcquired = new Promise<void>((resolve) => { locked = resolve; });
    const holding = withRegistryLock(root, async () => {
      locked();
      await new Promise<void>((resolve) => { releaseLock = resolve; });
    });
    await lockAcquired;
    const handle = await startInterruptRecovery(depsOf(root), { connector, sessionId: 'run-1', resume: vi.fn(async () => {}), intervalMs: INTERVAL });
    // 第一拍只发起不 await：迁移此刻正在锁队列里排队，await 会与「先观测再 releaseLock」
    // 的用例时序互等死锁（原 advance(INTERVAL) 的 void tick() 同款 fire-and-forget）。
    const tick1 = handle?.runTick();
    await waitFor(() => connector.queriedSessions().includes('run-1'), '迁移已进入锁队列');
    const promptWrite = refreshSessionLastSeen(root, 'run-1', { now: NOW });
    releaseLock();
    await Promise.all([holding, promptWrite, tick1 ?? Promise.resolve()]); // 真定时器下锁退避自然推进
    await handle?.runTick(); // 再直驱一拍完成（原 advance(INTERVAL * 2)）
    expect((await readSession(root, 'run-1'))?.liveness).toBe('running');
    expect((await readSession(root, 'run-1'))?.lastTurnTs).toBe(NOW);
    handle?.stop();
  });

  it('interrupt-marker-start-hook-race：SessionStart 在标记之后改写 lastTurnTs → 标记被忽略、保持 running', async () => {
    const root = makeRoot('xc-intr-b3-ss-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    // SessionStart 写入路径（refreshSessionLastSeen，与 UserPromptSubmit 同一写入面）。
    await refreshSessionLastSeen(root, 'run-1', { now: NOW - 2_000, ensureRegToken: true, pid: 4321 });
    const connector = countingConnector(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const handle = await startInterruptRecovery(depsOf(root), {
      connector,
      sessionId: 'run-1',
      resume: vi.fn(async () => {}),
      intervalMs: INTERVAL,
    });
    // v0.10.7-09：三拍均直驱到完整返回，否定性断言前整拍判定已结束。
    await handle?.runTick();
    await handle?.runTick();
    await handle?.runTick();
    const record = await readSession(root, 'run-1');
    expect(record?.liveness).toBe('running'); // 已知边界：由 60 分钟清扫兜底
    handle?.stop();
  });

  it('interrupt-host-crash-not-covered：宿主异常退出不落取消行（最新行 completed）→ 不恢复', async () => {
    const root = makeRoot('xc-intr-c2-');
    await seedRecord(root, 'run-1', { lastTurnTs: NOW - 10_000 });
    const host = makeHostDb();
    // 上一个回合正常结束（宿主崩溃时当前回合不写行——库里最新一行仍是旧的 completed）。
    host.addCompletedTurn('run-1', 'turn-0', NOW - 8_000);
    const connector = countingConnector(createNodeSqliteConnector({ DatabaseSync }, host.dbPath));
    const handle = await startInterruptRecovery(depsOf(root), {
      connector,
      sessionId: 'run-1',
      resume: vi.fn(async () => {}),
      intervalMs: INTERVAL,
    });
    // v0.10.7-09：三拍均直驱到完整返回，否定性断言前整拍判定已结束。
    await handle?.runTick();
    await handle?.runTick();
    await handle?.runTick();
    expect((await readSession(root, 'run-1'))?.liveness).toBe('running');
    expect(readEngineEvents(root).filter((event) => event['event'] === 'session-idle')).toHaveLength(0);
    handle?.stop();
  });

  it('interrupt-marker-crash-window：进程在写记录与审计之间退出（记录已 idle+台账、审计缺失）→ 后续轮询不补迁移不补审计', async () => {
    const root = makeRoot('xc-intr-crash-');
    const host = makeHostDb();
    host.addMarker('run-1', 'turn-1', NOW - 5_000);
    // B1 允许的崩溃后形态：writeSession 已落（idle + handledInterruptTurnId）、
    // logEngineEvent 未及写（engine.jsonl 缺 session-idle 审计）。
    await writeSession(root, {
      sessionId: 'run-1', cwd: root, startedAt: NOW - 60_000, lastSeen: NOW,
      liveness: 'idle', livenessTs: NOW - 4_000, lastEventTs: NOW - 60_000, lastTurnTs: NOW - 10_000,
      handledInterruptTurnId: 'turn-1', idleReason: 'interrupt-marker',
    });
    await writeSessionWitness(root, 'run-1', 'idle', NOW - 4_000);
    const resume = vi.fn(async () => {});
    const handle = await startInterruptRecovery(depsOf(root), {
      connector: tracked(createNodeSqliteConnector({ DatabaseSync }, host.dbPath)),
      sessionId: 'run-1',
      resume,
      intervalMs: INTERVAL,
    });
    await advance(INTERVAL * 4);
    // v0.10.7-09：此断言无时序窗口——记录已 idle，后续拍在 listRunning 候选层就被过滤
    // （零查询零动作）；「零再补醒」需要 listRunning 过滤与 B5 复验两层同时失效才可能
    // 被违反，无需等待锚（runTick 直驱对 idle 记录也是 no-op）。
    // B5 三条件之① 失败（已非 running）且③ 命中：零再迁移、零补审计、零补醒——
    // 审计缺失被接受（尽力而为、不回滚、不重试），不会由后续轮询补写。
    expect((await readSession(root, 'run-1'))?.livenessTs).toBe(NOW - 4_000);
    expect(readEngineEvents(root)).toHaveLength(0);
    expect(resume).not.toHaveBeenCalled();
    handle?.stop();
  });
});
