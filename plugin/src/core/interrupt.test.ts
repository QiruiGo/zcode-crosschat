/**
 * v0.10.6（中断后恢复空闲）L1/L2：宿主取消标记检测的纯判定与真实只读 SQL。
 *
 * 覆盖契约 A1（路径解析/三条件/最新一行 SQL/只读）、A2（严格边界）、B5（三条件
 * 真值表）、A3/A4（错误分类矩阵）。宿主库一律是**测试自建夹具**（TEMP 下真实
 * SQLite 文件或注入内存连接），绝不打开真实 `~/.zcode` 宿主库。
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyHostDbFailure,
  createNodeSqliteConnector,
  interruptIdleTransitionAllowed,
  interruptMarkerOf,
  lookupInterruptMarker,
  markerFollowsTurnStart,
  resolveHostDbPath,
  type HostDbConnection,
  type HostDbConnector,
  type HostTurnUsageRow,
} from './interrupt.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xc-interrupt-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 建与宿主同表结构的夹具库（TEMP 真实 SQLite 文件，WAL 与否不影响判定）。 */
function createFixtureDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE session (session_id text primary key, last_outcome text, time_updated integer);'
    + 'CREATE TABLE turn_usage (session_id text, turn_id text, status text, started_at integer,'
    + ' completed_at integer, cancelled_by_user integer, error_type text, error_code text,'
    + ' primary key(session_id, turn_id));',
  );
  db.close();
}

function insertTurn(
  dbPath: string,
  row: { sid: string; turnId: string; status: string; startedAt: number; completedAt: number | null; cancelledByUser: number; errorType?: string; errorCode?: string },
): void {
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO turn_usage (session_id, turn_id, status, started_at, completed_at, cancelled_by_user, error_type, error_code) VALUES (?,?,?,?,?,?,?,?)')
    .run(row.sid, row.turnId, row.status, row.startedAt, row.completedAt, row.cancelledByUser, row.errorType ?? null, row.errorCode ?? null);
  db.close();
}

function setOutcome(dbPath: string, sid: string, outcome: string | null): void {
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO session (session_id, last_outcome, time_updated) VALUES (?,?,?)')
    .run(sid, outcome, 1);
  db.close();
}

/** 注入内存连接的包装：close 为 no-op（同一个内存库供多次查询复用）。 */
function memoryConnector(db: DatabaseSync, onOpen?: (conn: HostDbConnection) => void): HostDbConnector {
  let opened = 0;
  let closed = 0;
  const connector: HostDbConnector & { openCount(): number; closeCount(): number } = {
    open(): HostDbConnection {
      opened += 1;
      const conn: HostDbConnection = {
        get: (sql: string, ...params: unknown[]): unknown => db.prepare(sql).get(...(params as never[])),
        close: (): void => { closed += 1; },
      };
      onOpen?.(conn);
      return conn;
    },
    openCount: () => opened,
    closeCount: () => closed,
  };
  return connector;
}

describe('v0.10.6 A1：resolveHostDbPath（参数注入，不改环境变量）', () => {
  it('host-db-path-injected-resolution', () => {
    // ZCODE_HOME 优先（非空才认）。
    expect(resolveHostDbPath({ ZCODE_HOME: 'D:\\zchome' }, 'C:\\Users\\u')).toBe(
      join('D:\\zchome', 'cli', 'db', 'db.sqlite'),
    );
    // 空串/空白 → 回退 homedir 下的 .zcode。
    expect(resolveHostDbPath({ ZCODE_HOME: '' }, 'C:\\Users\\u')).toBe(
      join('C:\\Users\\u', '.zcode', 'cli', 'db', 'db.sqlite'),
    );
    expect(resolveHostDbPath({ ZCODE_HOME: '   ' }, 'C:\\Users\\u')).toBe(
      join('C:\\Users\\u', '.zcode', 'cli', 'db', 'db.sqlite'),
    );
    expect(resolveHostDbPath({}, 'C:\\Users\\u')).toBe(
      join('C:\\Users\\u', '.zcode', 'cli', 'db', 'db.sqlite'),
    );
  });
});

describe('v0.10.6 A1：三条件判定（interruptMarkerOf）', () => {
  const cancelledRow = (over: Partial<HostTurnUsageRow> = {}): HostTurnUsageRow => ({
    turnId: 'turn-1',
    status: 'cancelled',
    startedAt: 100,
    completedAt: 200,
    cancelledByUser: 1,
    errorType: 'turn_cancelled',
    errorCode: 'TURN_CANCELLED',
    ...over,
  });

  it('interrupt-marker-three-way-match：仅三条件同时满足才命中', () => {
    expect(interruptMarkerOf(cancelledRow(), 'interrupted')).toEqual({ turnId: 'turn-1', completedAt: 200 });
    // 逐项破坏：status 非 cancelled / cancelled_by_user 非 1 / last_outcome 非 interrupted。
    expect(interruptMarkerOf(cancelledRow({ status: 'completed' }), 'interrupted')).toBeUndefined();
    expect(interruptMarkerOf(cancelledRow({ cancelledByUser: 0 }), 'interrupted')).toBeUndefined();
    expect(interruptMarkerOf(cancelledRow(), 'completed')).toBeUndefined();
    expect(interruptMarkerOf(cancelledRow(), null)).toBeUndefined();
    // 行缺失 / completed_at 非正有限数 / turnId 非法：不命中（防御性）。
    expect(interruptMarkerOf(undefined, 'interrupted')).toBeUndefined();
    expect(interruptMarkerOf(cancelledRow({ completedAt: null }), 'interrupted')).toBeUndefined();
    expect(interruptMarkerOf(cancelledRow({ completedAt: Number.NaN }), 'interrupted')).toBeUndefined();
    expect(interruptMarkerOf(cancelledRow({ turnId: '' }), 'interrupted')).toBeUndefined();
  });
});

describe('v0.10.6 A2：时效门槛（markerFollowsTurnStart，严格边界）', () => {
  const marker = { turnId: 'turn-1', completedAt: 1_000 };

  it('interrupt-marker-completed-at-strict-boundary', () => {
    expect(markerFollowsTurnStart(marker, 999)).toBe(true);    // 回合开始早 1ms、取消后落盘 → 命中
    expect(markerFollowsTurnStart(marker, 1_000)).toBe(false); // completed_at == lastTurnTs → 忽略
    expect(markerFollowsTurnStart(marker, 1_001)).toBe(false); // 回合开始晚于标记（旧回合标记）→ 忽略
    expect(markerFollowsTurnStart(marker, undefined)).toBe(false); // lastTurnTs 缺失 → 忽略
    expect(markerFollowsTurnStart(marker, Number.NaN)).toBe(false); // 非法值 → 忽略
    expect(markerFollowsTurnStart(marker, 0)).toBe(false);
  });
});

describe('v0.10.6 B5：幂等三条件（interruptIdleTransitionAllowed 真值表）', () => {
  const marker = { turnId: 'turn-9', completedAt: 2_000 };
  const base = { liveness: 'running' as const, lastTurnTs: 1_000, handledInterruptTurnId: undefined as string | undefined };

  it('interrupt-marker-idempotent-three-conditions：三者同时成立才迁移', () => {
    expect(interruptIdleTransitionAllowed(base, marker)).toBe(true);
    expect(interruptIdleTransitionAllowed({ ...base, liveness: 'idle' }, marker)).toBe(false);   // ① 失败
    expect(interruptIdleTransitionAllowed({ ...base, liveness: 'dead' }, marker)).toBe(false);
    expect(interruptIdleTransitionAllowed({ ...base, lastTurnTs: 2_000 }, marker)).toBe(false);  // ② 失败（等于）
    expect(interruptIdleTransitionAllowed({ ...base, lastTurnTs: 2_500 }, marker)).toBe(false);  // ② 失败（未来）
    expect(interruptIdleTransitionAllowed({ ...base, lastTurnTs: undefined }, marker)).toBe(false);
    expect(interruptIdleTransitionAllowed({ ...base, handledInterruptTurnId: 'turn-9' }, marker)).toBe(false); // ③ 命中
    expect(interruptIdleTransitionAllowed({ ...base, handledInterruptTurnId: 'turn-8' }, marker)).toBe(true);  // 他回合不挡
    expect(interruptIdleTransitionAllowed(undefined, marker)).toBe(false);
  });
});

describe('v0.10.6 A3/A4：错误分类（classifyHostDbFailure）', () => {
  const err = (message: string, extra: { code?: string; errcode?: number } = {}): Error =>
    Object.assign(new Error(message), extra);

  it('interrupt-detect-error-classification：永久降级与临时错误分流', () => {
    // A4 永久形态。
    expect(classifyHostDbFailure(err('no such table: turn_usage'))).toEqual({ kind: 'degrade', reason: 'schema-missing' });
    expect(classifyHostDbFailure(err('no such column: cancelled_by_user'))).toEqual({ kind: 'degrade', reason: 'schema-missing' });
    expect(classifyHostDbFailure(err('file is not a database', { errcode: 26 }))).toEqual({ kind: 'degrade', reason: 'not-a-database' });
    expect(classifyHostDbFailure(err('unable to open database file', { code: 'ENOENT' }))).toEqual({ kind: 'degrade', reason: 'db-missing' });
    expect(classifyHostDbFailure(err('permission denied', { code: 'EACCES' }))).toEqual({ kind: 'degrade', reason: 'permission' });
    expect(classifyHostDbFailure(err('permission denied', { code: 'EPERM' }))).toEqual({ kind: 'degrade', reason: 'permission' });
    // A3 临时形态（locked/busy/schema 中途变化）与未知错误默认临时。
    expect(classifyHostDbFailure(err('database is locked', { errcode: 5 }))).toEqual({ kind: 'transient' });
    expect(classifyHostDbFailure(err('database table is locked', { errcode: 6 }))).toEqual({ kind: 'transient' });
    expect(classifyHostDbFailure(err('database schema has changed', { errcode: 17 }))).toEqual({ kind: 'transient' });
    expect(classifyHostDbFailure(err('something unexpected'))).toEqual({ kind: 'transient' });
    expect(classifyHostDbFailure(undefined)).toEqual({ kind: 'transient' });
  });
});

describe('v0.10.6 A1：真实只读 SQL 路径（TEMP SQLite 夹具 + 生产连接器）', () => {
  it('interrupt-marker-latest-row-order：ORDER BY started_at DESC, rowid DESC 取最后写入行', () => {
    const dbPath = join(dir, 'host.sqlite');
    createFixtureDb(dbPath);
    // 同 started_at 两行：rowid 决胜——后写入的 turn-2 是最新一行（其非取消形态应压过
    // 早写入的取消行，证明真的按 rowid 取行而不是按主键/偶然顺序）。
    insertTurn(dbPath, { sid: 's1', turnId: 'turn-1', status: 'cancelled', startedAt: 500, completedAt: 600, cancelledByUser: 1 });
    insertTurn(dbPath, { sid: 's1', turnId: 'turn-2', status: 'running', startedAt: 500, completedAt: null, cancelledByUser: 0 });
    setOutcome(dbPath, 's1', 'interrupted');
    const connector = createNodeSqliteConnector({ DatabaseSync }, dbPath);
    expect(lookupInterruptMarker(connector, 's1')).toEqual({ kind: 'none' });
    // 再写入一行更晚 started_at 的取消行 → 命中它（started_at 优先于 rowid）。
    insertTurn(dbPath, { sid: 's1', turnId: 'turn-3', status: 'cancelled', startedAt: 900, completedAt: 950, cancelledByUser: 1 });
    expect(lookupInterruptMarker(connector, 's1')).toEqual({ kind: 'marker', turnId: 'turn-3', completedAt: 950 });
    // 其他会话的取消行不串扰。
    insertTurn(dbPath, { sid: 's2', turnId: 'turn-x', status: 'cancelled', startedAt: 9_000, completedAt: 9_500, cancelledByUser: 1 });
    setOutcome(dbPath, 's2', 'interrupted');
    expect(lookupInterruptMarker(connector, 's1')).toEqual({ kind: 'marker', turnId: 'turn-3', completedAt: 950 });
    expect(lookupInterruptMarker(connector, 's-other')).toEqual({ kind: 'none' });
  });

  it('interrupt-marker-real-host-cancel-vs-complete：取消与正常结束对照（内存库驱动同一段 SQL）', () => {
    const mem = new DatabaseSync(':memory:');
    mem.exec(
      'CREATE TABLE session (session_id text primary key, last_outcome text, time_updated integer);'
      + 'CREATE TABLE turn_usage (session_id text, turn_id text, status text, started_at integer,'
      + ' completed_at integer, cancelled_by_user integer, error_type text, error_code text,'
      + ' primary key(session_id, turn_id));',
    );
    const insert = (sid: string, turnId: string, status: string, cancelled: number): void => {
      mem.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?)')
        .run(sid, turnId, status, 100, 200, cancelled, status === 'cancelled' ? 'turn_cancelled' : null, status === 'cancelled' ? 'TURN_CANCELLED' : null);
      mem.prepare('INSERT INTO session VALUES (?,?,?)').run(sid, status === 'cancelled' ? 'interrupted' : 'completed', 1);
    };
    const connector = memoryConnector(mem);
    insert('s-cancel', 't1', 'cancelled', 1);
    insert('s-complete', 't2', 'completed', 0);
    insert('s-error', 't3', 'error', 0);
    expect(lookupInterruptMarker(connector, 's-cancel')).toEqual({ kind: 'marker', turnId: 't1', completedAt: 200 });
    expect(lookupInterruptMarker(connector, 's-complete')).toEqual({ kind: 'none' });
    expect(lookupInterruptMarker(connector, 's-error')).toEqual({ kind: 'none' });
    mem.close();
  });

  it('interrupt-marker-readonly-sqlite：只读打开、用完即关、库文件字节不变', () => {
    const dbPath = join(dir, 'ro.sqlite');
    createFixtureDb(dbPath);
    insertTurn(dbPath, { sid: 's1', turnId: 't1', status: 'cancelled', startedAt: 100, completedAt: 200, cancelledByUser: 1 });
    setOutcome(dbPath, 's1', 'interrupted');
    const bytesBefore = readFileSync(dbPath);
    let closed = 0;
    const connector = createNodeSqliteConnector({ DatabaseSync }, dbPath);
    const tracked: HostDbConnector = {
      open: (): HostDbConnection => {
        const conn = connector.open();
        return { get: conn.get, close: (): void => { closed += 1; conn.close(); } };
      },
    };
    expect(lookupInterruptMarker(tracked, 's1')).toEqual({ kind: 'marker', turnId: 't1', completedAt: 200 });
    expect(closed).toBe(1); // 每次查询新开连接、用完即关
    // 库文件字节不变（只读打开不落任何字节）。
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
    expect(statSync(dbPath).size).toBe(bytesBefore.length);
    // 只读连接上写入被拒（read-only database）——测试夹具自身校验只读语义。
    const conn = connector.open();
    expect(() => conn.get('CREATE TABLE x (a)')).toThrow(/readonly|read-only/i);
    conn.close();
  });

  it('interrupt-marker-query-failures：坏库/缺表/缺列按 A4 降级，locked 按临时忽略', () => {
    // 非 SQLite 文件：open 不报错、prepare 时才暴露（errcode 26）。
    const badPath = join(dir, 'bad.sqlite');
    writeFileSync(badPath, 'this is not a sqlite database');
    expect(lookupInterruptMarker(createNodeSqliteConnector({ DatabaseSync }, badPath), 's1'))
      .toEqual({ kind: 'degrade', reason: 'not-a-database' });
    // 库存在但缺表 → schema-missing。
    const emptyDb = join(dir, 'empty.sqlite');
    const w = new DatabaseSync(emptyDb);
    w.exec('CREATE TABLE session (session_id text primary key, last_outcome text)');
    w.close();
    expect(lookupInterruptMarker(createNodeSqliteConnector({ DatabaseSync }, emptyDb), 's1'))
      .toEqual({ kind: 'degrade', reason: 'schema-missing' });
    // 库不存在 → db-missing（A1：路径不存在按 A4 降级）。
    expect(lookupInterruptMarker(createNodeSqliteConnector({ DatabaseSync }, join(dir, 'missing.sqlite')), 's1'))
      .toEqual({ kind: 'degrade', reason: 'db-missing' });
    // 注入连接抛 busy 形态错误 → 临时忽略（A3）。
    const busyConnector: HostDbConnector = {
      open: (): HostDbConnection => {
        const error = Object.assign(new Error('database is locked'), { errcode: 5 });
        throw error;
      },
    };
    expect(lookupInterruptMarker(busyConnector, 's1')).toEqual({ kind: 'transient' });
  });
});
