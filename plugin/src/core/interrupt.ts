/**
 * v0.10.6（中断后恢复空闲）：宿主库取消标记检测——纯判定 + 可注入只读取库。
 *
 * 背景（契约 A 组）：用户手动中断回合时宿主不走 Stop 钩子，注册表里该会话停留
 * `running`。宿主 SQLite（`<基目录>/cli/db/db.sqlite`）在回合取消时留下确定性标记：
 * `turn_usage` 最新一行 `status='cancelled' ∧ cancelled_by_user=1`，且
 * `session.last_outcome='interrupted'`。本模块只负责**只读**检测：
 * - 路径解析（{@link resolveHostDbPath}）：基目录取非空 `ZCODE_HOME`，否则
 *   `<homedir>/.zcode`；库路径 = `<基目录>/cli/db/db.sqlite`。参数注入，不改环境。
 * - 三条件判定（{@link interruptMarkerOf}）：仅 `cancelled ∧ cancelled_by_user=1 ∧
 *   last_outcome=interrupted` 同时成立才算「该回合已被用户中断」。
 * - 时效门槛（{@link markerFollowsTurnStart}，A2）：标记 `completed_at` 必须严格晚于
 *   会话记录的 `lastTurnTs`（本回合开始时刻）；缺失/非法一律忽略。
 * - 幂等三条件（{@link interruptIdleTransitionAllowed}，B5）：锁内复验用——记录仍
 *   `running` ∧ `lastTurnTs` 早于 `completed_at` ∧ `handledInterruptTurnId` 未命中。
 * - 错误分类（{@link classifyHostDbFailure}）：A4 永久降级（缺库/非 SQLite/缺表缺列/
 *   权限）与 A3 临时错误（locked/busy/schema 中途变化；未知错误默认临时）分流。
 *
 * 读库封装成可注入接口（{@link HostDbConnector}）：生产实现经动态 `import('node:sqlite')`
 * 的 `DatabaseSync` 只读打开（裁决 5：不改 engines，加载失败按 A4 降级；裁决 10：测试用
 * 同表结构的内存库/临时库驱动同一段真实 SQL）。本模块不 spawn、不写宿主库、不写审计。
 *
 * @module core/interrupt
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { SessionRecord } from './types.js';

/** 轮询间隔（契约 A3：3 秒一拍；不新增配置项，常量写死）。 */
export const INTERRUPT_POLL_INTERVAL_MS = 3_000;

/** B1/B5：中断恢复的 `session-idle` 审计来源字段值（会话记录 `idleReason` 同款取值）。 */
export const INTERRUPT_MARKER_SOURCE = 'interrupt-marker';

/**
 * 只读连接的 busy 等待上限（A3「短超时」）。不支撑该选项的 Node 版本会静默忽略
 * （node:sqlite 对未知构造参数不报错），届时 SQLITE_BUSY 按临时错误忽略该次轮询。
 */
const HOST_DB_BUSY_TIMEOUT_MS = 200;
/** v0.10.7-02：打开、单次查询与关闭各自的硬上限；超时按 transient 放弃本拍并终止 worker。 */
const HOST_DB_HARD_TIMEOUT_MS = 2_000;

/** SQLite 结果码（node:sqlite 错误对象带 `errcode`；按值分类，缺省回退消息匹配）。 */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_SCHEMA = 17;
const SQLITE_NOTADB = 26;

/** A4 降级原因（归一口径；每种只写一行 stderr，检测关闭）。 */
export type HostDbDegradeReason =
  | 'node-sqlite-unavailable'
  | 'db-missing'
  | 'not-a-database'
  | 'schema-missing'
  | 'permission'
  | 'unsupported';

/** 一次只读查询的宿主侧错误分类：A3 临时（忽略该次轮询）或 A4 永久（关闭检测）。 */
export type HostDbFailure =
  | { kind: 'transient' }
  | { kind: 'degrade'; reason: HostDbDegradeReason };

/**
 * A1：宿主库路径解析（纯函数；测试经参数注入 env 与 homedir，不改环境变量）。
 * 基目录取非空 `env.ZCODE_HOME`（空白视为空），否则 `<homedir>/.zcode`；
 * 库路径 = `<基目录>/cli/db/db.sqlite`。路径不存在由打开方按 A4 降级处理。
 */
export function resolveHostDbPath(env: NodeJS.ProcessEnv, homedir: string): string {
  const zcodeHome = env['ZCODE_HOME'];
  const base = typeof zcodeHome === 'string' && zcodeHome.trim() !== ''
    ? resolve(zcodeHome.trim())
    : join(homedir, '.zcode');
  return join(base, 'cli', 'db', 'db.sqlite');
}

/** `turn_usage` 最新一行的原始投影（SQLite 动态类型，判定函数逐字段防御）。 */
export interface HostTurnUsageRow {
  turnId: unknown;
  status: unknown;
  startedAt: unknown;
  completedAt: unknown;
  cancelledByUser: unknown;
  errorType: unknown;
  errorCode: unknown;
}

/** 命中的用户中断标记（`turn_id` + 取消落盘时刻，毫秒）。 */
export interface InterruptMarker {
  turnId: string;
  completedAt: number;
}

/**
 * A1 三条件判定（纯函数）：`turn_usage` 最新一行 `status='cancelled'` ∧
 * `cancelled_by_user=1` ∧ `session.last_outcome='interrupted'` 同时成立才返回标记；
 * 任一不满足（含正常结束、错误回合、他因取消、行缺失、形状非法）返回 undefined。
 */
export function interruptMarkerOf(row: HostTurnUsageRow | undefined, lastOutcome: unknown): InterruptMarker | undefined {
  if (row === undefined) return undefined;
  if (row.status !== 'cancelled') return undefined;
  if (row.cancelledByUser !== 1) return undefined;
  if (lastOutcome !== 'interrupted') return undefined;
  const completedAt = row.completedAt;
  if (typeof completedAt !== 'number' || !Number.isFinite(completedAt) || completedAt <= 0) return undefined;
  if (typeof row.turnId !== 'string' || row.turnId === '') return undefined;
  return { turnId: row.turnId, completedAt };
}

/**
 * A2 时效门槛（纯函数）：标记 `completed_at` 必须**严格晚于** `lastTurnTs`（本回合
 * 开始时刻，UserPromptSubmit/SessionStart 写入）——等于或早于一律忽略；`lastTurnTs`
 * 缺失/非法时无法判断新旧，同样忽略（不猜，60 分钟清扫兜底）。
 */
export function markerFollowsTurnStart(marker: InterruptMarker, lastTurnTs: number | undefined): boolean {
  return typeof lastTurnTs === 'number'
    && Number.isFinite(lastTurnTs)
    && lastTurnTs > 0
    && lastTurnTs < marker.completedAt;
}

/**
 * B5 幂等三条件（纯函数；registry 锁内复验用）：① 记录仍 `running`；② `lastTurnTs`
 * 存在且严格早于标记 `completed_at`；③ `handledInterruptTurnId` 不等于该 `turn_id`。
 * 三者同时成立才允许迁移——多个 MCP server 进程同拍读到同一取消行时，靠锁内同判据
 * 保证状态只迁移一次。
 */
export function interruptIdleTransitionAllowed(
  record: Pick<SessionRecord, 'liveness' | 'lastTurnTs' | 'handledInterruptTurnId'> | undefined,
  marker: InterruptMarker,
): boolean {
  if (record === undefined || record.liveness !== 'running') return false;
  if (!markerFollowsTurnStart(marker, record.lastTurnTs)) return false;
  return record.handledInterruptTurnId !== marker.turnId;
}

/**
 * A3/A4 错误分类（纯函数）：
 * - **降级**（A4，检测关闭）：`no such table` / `no such column`（表或列缺失）、
 *   `file is not a database`（非 SQLite）、`ENOENT`（库不存在）、`EACCES`/`EPERM`
 *   （权限不足）；
 * - **临时**（A3，忽略该次轮询、不审计、不报错）：SQLITE_BUSY/LOCKED/SCHEMA
 *   （locked、busy、表或列在查询中途变化）；
 * - 其余未知错误按 A1 口径当临时错误忽略（默认不降级其它功能）。
 */
export function classifyHostDbFailure(error: unknown): HostDbFailure {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : '';
  if (error instanceof TypeError || name === 'TypeError') return { kind: 'degrade', reason: 'unsupported' };
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (code === 'ENOENT') return { kind: 'degrade', reason: 'db-missing' };
  if (code === 'EACCES' || code === 'EPERM') return { kind: 'degrade', reason: 'permission' };
  if (errcode === SQLITE_NOTADB || message.includes('file is not a database')) {
    return { kind: 'degrade', reason: 'not-a-database' };
  }
  if (message.includes('no such table') || message.includes('no such column')) {
    return { kind: 'degrade', reason: 'schema-missing' };
  }
  return { kind: 'transient' };
}

// ---------------------------------------------------------------------------
// 可注入只读取库（裁决 10）
// ---------------------------------------------------------------------------

/** 一次只读连接的最小面：单行查询 + 关闭（生产 = node:sqlite DatabaseSync 包装）。 */
export interface HostDbConnection {
  get(sql: string, ...params: unknown[]): unknown;
  close(): void | Promise<void>;
  /** 测试观测：worker 内经 fs 读取的字节数，就绪与关闭时各回报一次（生产路径恒为 0）。 */
  metrics?: { fsBytesRead: number };
}

/** 连接工厂：每次轮询新开只读连接、用完即关（不缓存长连接）。 */
export interface HostDbConnector {
  open(): HostDbConnection;
}

/**
 * 裁决 5：动态加载 `node:sqlite`（try 包住；Node < 22.5 或加载失败返回 undefined，
 * 调用方按 A4 降级）。结果进程内缓存——一次失败不反复探测。
 */
let cachedSqlite: typeof import('node:sqlite') | undefined;
let sqliteCacheResolved = false;

export async function loadNodeSqlite(): Promise<typeof import('node:sqlite') | undefined> {
  if (sqliteCacheResolved) return cachedSqlite;
  try {
    const mod = await import('node:sqlite');
    cachedSqlite = typeof mod.DatabaseSync === 'function' ? mod : undefined;
  } catch {
    cachedSqlite = undefined;
  }
  sqliteCacheResolved = true;
  return cachedSqlite;
}

/**
 * 生产连接器：`DatabaseSync` 只读打开（`readOnly: true` + busy 短超时）。库文件
 * 不存在按 ENOENT 抛出（A4 降级）；其余打开失败由调用方经
 * {@link classifyHostDbFailure} 分类。测试可用同接口注入内存库连接（`:memory:`
 * 免存在性检查——每个连接是独立空库，须由注入方持有建好表结构的那个连接）。
 */
export function createNodeSqliteConnector(
  _sqlite: Pick<typeof import('node:sqlite'), 'DatabaseSync'>,
  dbPath: string,
): HostDbConnector {
  return {
    open(): HostDbConnection {
      if (dbPath !== ':memory:' && !existsSync(dbPath)) {
        const error = new Error(`host db not found: ${dbPath}`);
        (error as NodeJS.ErrnoException).code = 'ENOENT';
        throw error;
      }
      // node:sqlite 的同步 API 会阻塞 MCP 事件循环；生产连接把打开与查询移到
      // worker。连接以 mode=ro 打开，不写 db 与 -wal、不新建文件；存在 WAL 时加
      // readonly_shm=1：-shm 可写时读者照常登记读标记，不可写时才由 SQLite 退回
      // 堆内存维护 wal-index（读标记协调不是库数据写入）。
      const hasWal = dbPath !== ':memory:' && existsSync(`${dbPath}-wal`);
      const openPath = dbPath !== ':memory:'
        ? `${pathToFileURL(dbPath).href}?mode=ro&${hasWal ? 'readonly_shm=1' : 'immutable=1'}`
        : dbPath;
      const worker = new Worker(`
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
let fsBytesRead = 0;
const readFileSync = fs.readFileSync;
fs.readFileSync = (...args) => {
  const value = readFileSync(...args);
  if (value !== undefined) fsBytesRead += Buffer.byteLength(value);
  return value;
};
let db;
try {
  db = new DatabaseSync(workerData.dbPath, { readOnly: true, timeout: workerData.timeoutMs });
  parentPort.postMessage({ id: 'ready', ok: true, fsBytesRead });
} catch (error) {
  parentPort.postMessage({ id: 'ready', ok: false, error: { name: error.name, message: error.message, code: error.code, errcode: error.errcode } });
}
parentPort.on('message', (message) => {
  try {
    const row = db.prepare(message.sql).get(...message.params);
    parentPort.postMessage({ id: message.id, ok: true, row });
  } catch (error) {
    parentPort.postMessage({ id: message.id, ok: false, error: { name: error.name, message: error.message, code: error.code, errcode: error.errcode } });
  }
});
`, {
        eval: true,
        workerData: { dbPath: openPath, timeoutMs: HOST_DB_BUSY_TIMEOUT_MS },
      });
      let sequence = 0;
      let readyError: unknown;
      let markReady!: () => void;
      let failReady!: (error: unknown) => void;
      const ready = new Promise<void>((resolvePromise, rejectPromise) => {
        markReady = resolvePromise;
        failReady = rejectPromise;
      });
      const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
      const metrics = { fsBytesRead: 0 };
      worker.on('message', (response: { id: number | string; ok: boolean; row?: unknown; fsBytesRead?: number; error?: { name?: string; message: string; code?: string; errcode?: number } }) => {
        const responseId: number | undefined = typeof response.id === 'number' ? response.id : undefined;
        if (response.fsBytesRead !== undefined) metrics.fsBytesRead = response.fsBytesRead;
        if (response.id === 'ready') {
          if (!response.ok) {
            const error = new Error(response.error?.message ?? 'host db open failed');
            error.name = response.error?.name ?? 'Error';
            readyError = Object.assign(error, {
              code: response.error?.code,
              errcode: response.error?.errcode,
            });
            failReady(readyError);
          } else markReady();
          return;
        }
        if (responseId === undefined) return;
        const request = pending.get(responseId);
        if (request === undefined) return;
        pending.delete(responseId);
        if (response.ok) request.resolve(response.row);
        else {
          const error = new Error(response.error?.message ?? 'host db query failed');
          error.name = response.error?.name ?? 'Error';
          request.reject(Object.assign(error, {
            code: response.error?.code,
            errcode: response.error?.errcode,
          }));
        }
      });
      worker.on('error', (error) => {
        failReady(error);
        for (const request of pending.values()) request.reject(error);
        pending.clear();
      });
      const terminate = async (): Promise<void> => {
        if (worker.threadId === -1) return;
        await worker.terminate();
      };
      const withHardTimeout = async <T>(operation: Promise<T>): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            operation,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                void terminate();
                reject(new Error('host db worker timed out'));
              }, HOST_DB_HARD_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
      return {
        metrics,
        get: async (sql: string, ...params: unknown[]): Promise<unknown> => {
          await withHardTimeout(ready);
          if (readyError !== undefined) throw readyError;
          return await withHardTimeout(new Promise((resolvePromise, rejectPromise) => {
            const id = ++sequence;
            pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
            worker.postMessage({ id, sql, params });
          }));
        },
        // 关闭不再发死代码 close:true：直接 terminate 即释放线程与 SQLite 句柄；
        // 因此关闭时的 fsBytesRead 回报也随之丢弃（就绪与查询回报不受影响）。
        close: async (): Promise<void> => { await terminate(); },
      };
    },
  };
}

/** 最新一行 SQL（裁决 2：顺序固定 `ORDER BY started_at DESC, rowid DESC LIMIT 1`）。 */
const LATEST_TURN_SQL =
  'SELECT turn_id AS turnId, status, started_at AS startedAt, completed_at AS completedAt,'
  + ' cancelled_by_user AS cancelledByUser, error_type AS errorType, error_code AS errorCode'
  + ' FROM turn_usage WHERE session_id = ?'
  + ' ORDER BY started_at DESC, rowid DESC LIMIT 1';

/** `session.last_outcome` 查询（行缺失 = undefined，判定按非 interrupted 处理）。 */
const LAST_OUTCOME_BY_ID_SQL = 'SELECT last_outcome AS lastOutcome FROM session WHERE id = ?';
const LAST_OUTCOME_BY_SESSION_ID_SQL = 'SELECT last_outcome AS lastOutcome FROM session WHERE session_id = ?';

async function readLastOutcome(connection: HostDbConnection, sessionId: string, closeOnce: () => Promise<void>): Promise<unknown> {
  try {
    return (await getWithHardTimeout(connection, LAST_OUTCOME_BY_ID_SQL, sessionId, closeOnce) as { lastOutcome?: unknown } | undefined)?.lastOutcome;
  } catch (error) {
    // 真实宿主 session 主键为 id；旧夹具/旧宿主使用 session_id。仅在后者的列缺失时回退。
    if (!(error instanceof Error) || !error.message.includes("no such column: id")) throw error;
    return (await getWithHardTimeout(connection, LAST_OUTCOME_BY_SESSION_ID_SQL, sessionId, closeOnce) as { lastOutcome?: unknown } | undefined)?.lastOutcome;
  }
}

/** 一次轮询查询的结果：命中标记 / 无标记 / 临时错误（A3 忽略）/ 永久降级（A4 关闭）。 */
export type HostTurnLookup =
  | ({ kind: 'marker' } & InterruptMarker)
  | { kind: 'none' }
  | { kind: 'transient' }
  | { kind: 'degrade'; reason: HostDbDegradeReason };

function lookupOfFailure(error: unknown): HostTurnLookup {
  const failure = classifyHostDbFailure(error);
  return failure.kind === 'degrade' ? { kind: 'degrade', reason: failure.reason } : { kind: 'transient' };
}

/** 单次查询的通用硬上限；超时先关闭连接（生产实现会 terminate worker），再回临时错误。 */
async function getWithHardTimeout(
  connection: HostDbConnection,
  sql: string,
  sessionId: unknown,
  closeOnce: () => Promise<void>,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => connection.get(sql, sessionId)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          try { void closeOnce(); } catch { /* best-effort */ }
          reject(new Error('host db query timed out'));
        }, HOST_DB_HARD_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 关闭不得让单拍永久挂起：正常关闭等完，原生阻塞最多再等 100ms 后放弃。 */
async function closeConnectionBestEffort(connection: HostDbConnection): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => connection.close()).catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 100); }),
    ]);
  } catch {
    /* best-effort */
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 一次完整只读查询（A1）：新开只读连接 → 查 `turn_usage` 最新一行与
 * `session.last_outcome` → 三条件判定 → 关闭连接。查询/打开错误按 A3/A4 分类；
 * 关闭失败静默（连接由进程生命周期兜底，不影响只读语义）。
 */
export async function lookupInterruptMarker(
  connector: HostDbConnector,
  sessionId: string,
  onTransientError?: (error: unknown) => void,
): Promise<HostTurnLookup> {
  let connection: HostDbConnection;
  try {
    connection = connector.open();
  } catch (error) {
    const result = lookupOfFailure(error);
    if (result.kind === 'transient') onTransientError?.(error);
    return result;
  }
  let closePromise: Promise<void> | undefined;
  const closeOnce = (): Promise<void> => {
    closePromise ??= closeConnectionBestEffort(connection);
    return closePromise;
  };
  try {
    const row = await getWithHardTimeout(connection, LATEST_TURN_SQL, sessionId, closeOnce) as HostTurnUsageRow | undefined;
    const lastOutcome = await readLastOutcome(connection, sessionId, closeOnce);
    const marker = interruptMarkerOf(row, lastOutcome);
    return marker === undefined ? { kind: 'none' } : { kind: 'marker', ...marker };
  } catch (error) {
    const result = lookupOfFailure(error);
    if (result.kind === 'transient') onTransientError?.(error);
    return result;
  } finally {
    await closeOnce();
  }
}
