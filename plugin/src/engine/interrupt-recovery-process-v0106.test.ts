/**
 * v0.10.6（中断后恢复空闲）L4：真实 Node 子进程 + TEMP 真实 SQLite 文件。
 *
 * - 契约 A1 L4：只读打开前后库文件字节不变（sha256 对拍）、连接关闭（子进程内
 *   计数）、目录零 sidecar（-wal/-shm/-journal）。
 * - 契约 B5 L4：跨进程 registry 文件锁下的三条件幂等——两个真实子进程同时对同一
 *   会话记录跑 `markSessionIdleFromInterruptMarker`，恰一个迁移、审计恰一条。
 * - 契约 C1 L4：`interrupt-detection-latency-documented-and-measured`——真实定时器
 *   下测两种轮询相位（标记落在刚过拍点 vs 临近下一拍点）的检出延迟，验证「延迟
 *   取决于轮询相位」（0–间隔 + 宿主持久化耗时），不把它当严格上界。
 * - 覆盖表补齐轮（2026-12-05 第二轮）：A2（门槛早于/等于/缺失在真实轮询进程多拍
 *   后仍 running）、A4（三种宿主库形态的启动降级——stderr 恰一行、stdout 空、
 *   stdin 关闭后正常退出）、B2/B4（恢复 idle 后既有补醒经真实唤醒链恰拉起 1 个
 *   夹具子进程、空邮箱 0 个、多拍不叠加、下一次真实 prompt-submit 摘要不变）、
 *   B3（真实钩子进程盖写 lastTurnTs 后轮询多拍不误翻）、C2（无取消标记的夹具库
 *   多拍不恢复 + 既有 stale 清扫在真实进程里兜底翻 idle）。
 *
 * 子进程载荷用 esbuild（devDependency）从真实源码模块打包到 TEMP（stdin entry +
 * resolveDir=plugin/src），子进程跑的是与生产同一份 `core/interrupt.ts` /
 * `core/registry.ts` / `engine/interrupt-recovery.ts` / `hooks/prompt-submit.ts`。
 * 唤醒链走真实 spawnResume → 真实 wake-helper（esbuild 打包仓库源码）→ 自写唤醒
 * 夹具进程（绝不拉起真实 ZCode 宿主）。spawn 一律 `windowsHide: true`。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodeSqliteConnector, lookupInterruptMarker, INTERRUPT_POLL_INTERVAL_MS } from '../core/interrupt.js';
import { startInterruptRecovery } from './interrupt-recovery.js';
import { readSession, writeSession, writeNames } from '../core/registry.js';
import { engineLogFile } from '../core/paths.js';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';

const PLUGIN_SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = 1_700_000_000_000;
const fakeNow = (): number => {
  const value: unknown = vi.getMockedSystemTime();
  return value instanceof Date ? value.getTime() : typeof value === 'number' ? value : NOW;
};
const dirs: string[] = [];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'xc-l4-intr-'));
  dirs.push(dir);
  return dir;
});
afterEach(async () => {
  // v0.10.7-09：有界重试删目录——唤醒夹具子进程是孤儿（fire-and-forget），Windows 下
  // 其句柄迟释放时同步 rmSync 偶发 EPERM；25ms × 至多 80 次 ≈ 2s 上界。
  for (const dir of dirs.splice(0)) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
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
});

/** esbuild 打包一个引用真实源码模块的 ESM 入口到 TEMP，返回产物绝对路径。 */
async function bundleEntry(outFile: string, contents: string): Promise<string> {
  await build({
    stdin: { contents, resolveDir: PLUGIN_SRC, loader: 'ts' },
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'silent',
  });
  return outFile;
}

/**
 * 子进程 env：继承宿主 env，但剥掉钩子真实入口按 env 优先解析的三个键
 * （ZCODE_PROJECT_DIR / CLAUDE_PROJECT_DIR → workspace，CLAUDE_SESSION_ID → 会话）——
 * 不剥的话子进程里的钩子/上下文解析会被宿主会话劫持，写到宿主自己的状态根。
 * runNode 与 runNodePiped 共用，今后任何 harness 都继承不到这三个键。
 */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env['ZCODE_PROJECT_DIR'];
  delete env['CLAUDE_PROJECT_DIR'];
  delete env['CLAUDE_SESSION_ID'];
  return { ...env, ...extra };
}

/** 跑一个真实 Node 子进程，收齐 stdout 的单行 JSON 与退出码。 */
function runNode<T>(entry: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: T | null; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: childEnv(env) });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      const lines = out.split('\n').filter((line) => line.trim() !== '');
      resolve({ code: code ?? -1, out: lines.length > 0 ? JSON.parse(lines[lines.length - 1]!) as T : null, stderr: err, stdout: out });
    });
  });
}

/** TEMP 真实 SQLite 夹具库（与宿主同表结构）。 */
function makeHostDb(dir: string, wal = false): string {
  const dbPath = join(dir, 'db.sqlite');
  const db = new DatabaseSync(dbPath);
  if (wal) db.exec('PRAGMA journal_mode=WAL;');
  db.exec(
    'CREATE TABLE session (session_id text primary key, last_outcome text, time_updated integer);'
    + 'CREATE TABLE turn_usage (session_id text, turn_id text, status text, started_at integer,'
    + ' completed_at integer, cancelled_by_user integer, error_type text, error_code text,'
    + ' primary key(session_id, turn_id));',
  );
  db.close();
  return dbPath;
}

function addMarker(dbPath: string, sid: string, turnId: string, completedAt: number): void {
  const w = new DatabaseSync(dbPath);
  w.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?)')
    .run(sid, turnId, 'cancelled', completedAt - 5_000, completedAt, 1, 'turn_cancelled', 'TURN_CANCELLED');
  w.prepare('INSERT OR REPLACE INTO session VALUES (?,?,?)').run(sid, 'interrupted', completedAt);
  w.close();
}

/** 夹具库对照行：最新一行正常 completed（宿主异常退出/正常结束都不落取消标记）。 */
function addCompletedTurn(dbPath: string, sid: string, turnId: string, completedAt: number): void {
  const w = new DatabaseSync(dbPath);
  w.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?)')
    .run(sid, turnId, 'completed', completedAt - 5_000, completedAt, 0, null, null);
  w.prepare('INSERT OR REPLACE INTO session VALUES (?,?,?)').run(sid, 'completed', completedAt);
  w.close();
}

describe('v0.10.6 L4：真实子进程（只读字节不变 + 跨进程幂等 + 相位延迟）', () => {
  it('interrupt-marker-readonly-wal-bytes-unchanged-in-subprocess：WAL 夹具子进程只读查询前后库字节不变、连接关闭、零 sidecar', async () => {
    const dir = dirs[0]!;
    const dbPath = makeHostDb(dir, true);
    addMarker(dbPath, 's-sub', 'turn-1', 123_456);
    const entry = await bundleEntry(join(dir, 'readonly-probe.mjs'), `
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createNodeSqliteConnector, lookupInterruptMarker, type HostDbConnection, type HostDbConnector } from './core/interrupt.js';
const dbPath = process.argv[2]!;
const sid = process.argv[3]!;
const hash = (): string => createHash('sha256').update(readFileSync(dbPath)).digest('hex');
let closeCount = 0;
const inner = createNodeSqliteConnector({ DatabaseSync }, dbPath);
const connector: HostDbConnector = {
  open: (): HostDbConnection => {
    const conn = inner.open();
    return { get: conn.get, close: (): void => { closeCount += 1; conn.close(); } };
  },
};
const before = hash();
const lookup = await lookupInterruptMarker(connector, sid);
const after = hash();
console.log(JSON.stringify({ before, after, closeCount, kind: lookup.kind, turnId: lookup.kind === 'marker' ? lookup.turnId : null }));
`);
    const result = await runNode<{ before: string; after: string; closeCount: number; kind: string; turnId: string | null }>(entry, [dbPath, 's-sub']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.out).not.toBeNull();
    expect(result.out!.kind).toBe('marker');
    expect(result.out!.turnId).toBe('turn-1');
    expect(result.out!.before).toBe(result.out!.after); // 只读打开不落任何字节
    expect(result.out!.closeCount).toBe(1);             // 用完即关（子进程内计数）
    // 目录零 SQLite sidecar（无 -wal/-shm/-journal 残留；目录里的 .mjs 是本测试的打包产物）。
    expect(readdirSync(dir).filter((name) => /-(wal|shm|journal)$/.test(name))).toEqual([]);
  });

  it('interrupt-marker-readonly-active-wal-zero-write-in-subprocess：活动 WAL 子进程首拍只读查询不写库与 WAL、仅 SHM 读标记区可变', async () => {
    const dir = dirs[0]!;
    const dbPath = makeHostDb(dir, true);
    const writer = new DatabaseSync(dbPath);
    writer.exec('PRAGMA journal_mode=WAL;');
    addMarker(dbPath, 's-wal-active', 'turn-wal-active', 123_456);
    const bytes = (): Record<string, Buffer> => Object.fromEntries(
      readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]),
    );
    const entry = await bundleEntry(join(dir, 'readonly-active-wal.mjs'), `
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createNodeSqliteConnector, lookupInterruptMarker } from './core/interrupt.js';
const [dbPath, sid] = process.argv.slice(2);
const hash = createHash('sha256').update(readFileSync(dbPath)).digest('hex');
const result = await lookupInterruptMarker(createNodeSqliteConnector({ DatabaseSync }, dbPath), sid);
console.log(JSON.stringify({ before: hash, after: createHash('sha256').update(readFileSync(dbPath)).digest('hex'), result }));
`);
    const before = bytes();
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['db.sqlite-wal', 'db.sqlite-shm']));
    try {
      const run = await runNode<{ before: string; after: string; result: unknown }>(entry, [dbPath, 's-wal-active']);
      expect(run.code, run.stderr).toBe(0);
      expect(run.out?.before).toBe(run.out?.after);
      expect(run.out?.result).toEqual({ kind: 'marker', turnId: 'turn-wal-active', completedAt: 123_456 });
      const after = bytes();
      expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
      for (const [name, previous] of Object.entries(before)) {
        const current = after[name];
        if (current === undefined) throw new Error(`missing sidecar after read: ${name}`);
        if (name === 'db.sqlite' || name === 'db.sqlite-wal') expect(current.equals(previous)).toBe(true);
        if (name === 'db.sqlite-shm') {
          expect(current.subarray(0, 100).equals(previous.subarray(0, 100))).toBe(true);
          expect(current.subarray(120).equals(previous.subarray(120))).toBe(true);
        }
      }
    } finally {
      writer.close();
    }
  });

  it('interrupt-marker-idempotent-cross-process-subprocess：两个真实子进程并发只迁移一次、审计恰一条', async () => {
    const dir = dirs[0]!;
    const stateRoot = mkdtempSync(join(dir, 'state-'));
    const sid = 'sess-l4';
    const now = 1_700_000_000_000;
    await writeSession(stateRoot, {
      sessionId: sid, cwd: stateRoot, startedAt: now - 60_000, lastSeen: now - 10_000,
      liveness: 'running', livenessTs: now - 10_000, lastEventTs: now - 10_000, lastTurnTs: now - 10_000,
    });
    const entry = await bundleEntry(join(dir, 'transition.mjs'), `
import { markSessionIdleFromInterruptMarker } from './core/registry.js';
const [stateRoot, sid, turnId, completedAt] = process.argv.slice(2);
const transition = await markSessionIdleFromInterruptMarker(stateRoot, sid!, { turnId: turnId!, completedAt: Number(completedAt) });
console.log(JSON.stringify({ transitioned: transition !== null, from: transition?.from ?? null, pid: process.pid }));
`);
    const args = [stateRoot, sid, 'turn-l4', String(now - 5_000)];
    // 两个真实子进程同时起跑：registry 文件锁串行化，锁内三条件保证只迁移一次。
    const [a, b] = await Promise.all([
      runNode<{ transitioned: boolean; from: string | null; pid: number }>(entry, args),
      runNode<{ transitioned: boolean; from: string | null; pid: number }>(entry, args),
    ]);
    expect(a.code, a.stderr).toBe(0);
    expect(b.code, b.stderr).toBe(0);
    expect([a.out!.transitioned, b.out!.transitioned].filter(Boolean)).toHaveLength(1);
    const record = await readSession(stateRoot, sid);
    expect(record?.liveness).toBe('idle');
    expect(record?.idleReason).toBe('interrupt-marker');
    expect(record?.handledInterruptTurnId).toBe('turn-l4');
    const events = readFileSync(engineLogFile(stateRoot), 'utf8').split('\n').filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.filter((event) => event['event'] === 'session-idle')).toHaveLength(1);
  });

  it('interrupt-detection-latency-documented-and-measured：假时钟验证两种轮询相位的拍点，不依赖真实耗时', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    try {
      const dir = dirs[0]!;
      const dbPath = makeHostDb(dir);
      const interval = 3_000;
      expect(INTERRUPT_POLL_INTERVAL_MS).toBe(interval);
      for (const phase of ['just-after-tick', 'before-next-tick'] as const) {
        const stateRoot = mkdtempSync(join(dir, `state-${phase}-`));
        const sid = `sess-${phase}`;
        const now = fakeNow();
        await writeSession(stateRoot, {
          sessionId: sid, cwd: stateRoot, startedAt: now - 60_000, lastSeen: now,
          liveness: 'running', livenessTs: now, lastEventTs: now, lastTurnTs: now,
        });
        const handle = await startInterruptRecovery(
          { stateRoot, workspace: stateRoot, env: {} },
          { connector: createNodeSqliteConnector({ DatabaseSync }, dbPath), sessionId: sid, resume: async () => {}, intervalMs: interval },
        );
        await handle?.runTick(); // 第一拍无标记，等待其完整结束
        vi.setSystemTime(fakeNow() + interval * (phase === 'before-next-tick' ? 0.7 : 1));
        const markerAt = fakeNow();
        addMarker(dbPath, sid, `turn-${phase}`, markerAt);
        const untilTick = phase === 'just-after-tick' ? interval : interval * 0.3;
        vi.setSystemTime(markerAt + untilTick - 1);
        expect((await readSession(stateRoot, sid))?.liveness).toBe('running');
        vi.setSystemTime(markerAt + untilTick);
        await handle?.runTick();
        expect((await readSession(stateRoot, sid))?.liveness).toBe('idle');
        expect(fakeNow()).toBe(markerAt + untilTick);
        handle?.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─────────────── 覆盖表补齐轮（2026-12-05 第二轮）：A2/A4/B2/B3/B4/C2 的 L4 ───────────────

/** esbuild 打包真实 wake-helper 源码到 TEMP 插件根（ZCODE_PLUGIN_ROOT 指向它）。 */
async function buildRealHelper(caseDir: string): Promise<string> {
  const pluginRoot = join(caseDir, 'pluginroot');
  const outFile = join(pluginRoot, 'dist', 'mcp', 'wake-helper.mjs');
  await build({
    entryPoints: [join(PLUGIN_SRC, 'engine', 'wake-helper.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
  return pluginRoot;
}

/** 唤醒子进程夹具：node 进程，把收到的 sid 与 pid 落 marker 后退出（不碰真实宿主）。 */
function writeWakeTarget(caseDir: string): string {
  const target = join(caseDir, 'wake-target.mjs');
  writeFileSync(target, [
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] ?? '' : ''; };",
    "const sid = arg('--resume');",
    "const markerDir = process.env.XC_L4_MARKER_DIR ?? '';",
    "if (markerDir !== '') { mkdirSync(markerDir, { recursive: true }); writeFileSync(join(markerDir, `wake-${sid}-${process.pid}.json`), JSON.stringify({ pid: process.pid, sid, ts: 1700000000000 })); }",
    "process.stdout.write(JSON.stringify({ sessionId: sid, response: 'wake-fixture-ok' }) + '\\n');",
    '',
  ].join('\n'), 'utf8');
  return target;
}

/** 轮询 harness：真实 startInterruptRecovery + 真实连接器；config 经 argv JSON 传入。 */
const POLLER_HARNESS = `
import { startInterruptRecovery } from './engine/interrupt-recovery.js';
import { createNodeSqliteConnector } from './core/interrupt.js';
import { readSession } from './core/registry.js';
import { spawnResume } from './engine/resume-cli.js';
import { DatabaseSync } from 'node:sqlite';
const config = JSON.parse(process.argv[2]!);
const env = {
  XC_MESSAGING_DIR: config.peersRoot,
  XC_MEM_WAKE_GATE: 'off',
  ...(config.wake === true ? {
    XC_WAKE_ENABLED: 'true',
    XC_ZCODE_EXE: process.env.XC_ZCODE_EXE ?? '',
    XC_ZCODE_CJS: process.env.XC_ZCODE_CJS ?? '',
  } : {}),
};
// v0.10.7-09：spawn 计数注入——唤醒决策发生在 resumeIdleMembersOnce 返回之前，计数
// 不依赖唤醒子进程 marker 的落盘时序，是「恰 0/恰 1」的确定性锚（marker 终数仍按
// 事件驱动 waitMarkers 等到后核对，作为真实链路证据）。每个 target 预置 0：未唤醒的
// 会话键也在场，断言不依赖键的存在性。
const spawnBySid = {};
for (const target of config.targets) spawnBySid[target.sid] = 0;
const depsOf = (target) => {
  const deps = { stateRoot: target.root, workspace: target.root, env };
  if (config.wake === true) deps.spawn = (opts) => {
    spawnBySid[opts.sessionId] = (spawnBySid[opts.sessionId] ?? 0) + 1;
    return spawnResume(opts);
  };
  return deps;
};
const connector = createNodeSqliteConnector({ DatabaseSync }, config.dbPath);
globalThis.setInterval = () => ({ unref() {} });
globalThis.clearInterval = () => {};
const handles = [];
for (const target of config.targets) {
  handles.push(await startInterruptRecovery(
    depsOf(target),
    { connector, sessionId: target.sid, intervalMs: config.intervalMs },
  ));
}
const livenessOf = async (target) => (await readSession(target.root, target.sid))?.liveness ?? null;
async function allIdle() {
  for (const target of config.targets) {
    if ((await livenessOf(target)) !== 'idle') return false;
  }
  return true;
}
async function runAllTicks() {
  for (const handle of handles) {
    let done = false;
    const pending = Promise.resolve(handle?.runTick()).finally(() => { done = true; });
    while (!done) await new Promise(setImmediate);
    await pending;
  }
}
if (config.waitForIdle === true) {
  for (let i = 0; i < 1_000 && !(await allIdle()); i += 1) await runAllTicks();
}
const tickCount = config.tickCount ?? Math.max(1, Math.ceil((config.extraTicksMs ?? 0) / config.intervalMs));
for (let i = 0; i < tickCount; i += 1) await runAllTicks();
for (const handle of handles) handle?.stop();
const targets = [];
for (const target of config.targets) {
  const record = await readSession(target.root, target.sid);
  targets.push({ sid: target.sid, liveness: record?.liveness ?? null, idleReason: record?.idleReason ?? null });
}
// 结果行输出点在全部 runTick（每次 resumeIdleMembersOnce 完整返回）之后——先打确定性
// 完成行，调用方核 marker 终数前必须看到它；spawnBySid 是唤醒决策的终值。
console.log('resume-idle-members-returned');
console.log(JSON.stringify({ targets, spawnBySid }));
`;

/** 降级 harness：不注入 connector——生产路径自己 loadNodeSqlite + ZCODE_HOME 解析；stdin 关闭即退出。 */
const DEGRADE_HARNESS = `
import { startInterruptRecovery } from './engine/interrupt-recovery.js';
const [zcodeHome, stateRoot, peersRoot] = process.argv.slice(2);
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => { process.exit(0); });
await startInterruptRecovery(
  { stateRoot, workspace: stateRoot, env: { ZCODE_HOME: zcodeHome!, XC_MESSAGING_DIR: peersRoot! } },
  { intervalMs: 200 },
);
`;

/** stale 清扫 harness：真实 sweepStaleRunningResiduals。 */
const SWEEP_HARNESS = `
import { sweepStaleRunningResiduals } from './engine/watchdog.js';
const [stateRoot] = process.argv.slice(2);
const swept = await sweepStaleRunningResiduals(stateRoot!, 1700000000000);
console.log(JSON.stringify({ swept }));
`;

/** 真实钩子 harness：prompt-submit 模块自启 main()，stdin 收宿主载荷 JSON。 */
const PROMPT_HOOK_HARNESS = `
import './hooks/prompt-submit.js';
`;

/** 竞态 harness：手动驱动一拍，在目标会话标记查询点用 IPC 暂停，等待真实新钩子写完后放行。 */
const PROMPT_QUERY_RACE_HARNESS = `
import { startInterruptRecovery } from './engine/interrupt-recovery.js';
import { createNodeSqliteConnector } from './core/interrupt.js';
import { readSession } from './core/registry.js';
import { withRegistryLock } from './core/lock.js';
import { DatabaseSync } from 'node:sqlite';
const config = JSON.parse(process.argv[2]!);
const inner = createNodeSqliteConnector({ DatabaseSync }, config.dbPath);
let closes = 0;
let release;
const released = new Promise((resolve) => { release = resolve; });
process.once('message', () => release());
const connector = {
  open() {
    const conn = inner.open();
    return {
      async get(sql, ...params) {
        if (sql.includes('FROM turn_usage') && params[0] === config.sid) {
          process.send?.({ type: 'query-ready' });
          await released;
        }
        return await conn.get(sql, ...params);
      },
      async close() { closes += 1; await conn.close(); },
    };
  },
};
globalThis.setInterval = () => ({ unref() {} });
globalThis.clearInterval = () => {};
const handle = await startInterruptRecovery(
  { stateRoot: config.root, workspace: config.root, env: { XC_MESSAGING_DIR: config.peersRoot } },
  { connector, sessionId: config.sid, resume: async () => {}, intervalMs: 3000 },
);
await handle?.runTick();
while (closes < 2) await new Promise(setImmediate);
await new Promise(setImmediate); // 让 lookup 返回后的迁移续体先入锁队列
await withRegistryLock(config.root, async () => {}); // 锁屏障：本轮迁移判定已结束
handle?.stop();
const record = await readSession(config.root, config.sid);
console.log(JSON.stringify({ root: config.root, liveness: record?.liveness ?? null, closes }));
`;

/** 向子进程 stdin 写宿主钩子载荷并关闭（stdio pipe 下 stdin 非空）。 */
function feedHookStdin(run: ReturnType<typeof runNodePiped>, payload: Record<string, string>): void {
  run.child.stdin!.write(JSON.stringify(payload));
  run.child.stdin!.end();
}

/** 起真实子进程（stdin 可写），收齐 stdout/stderr 与退出码。 */
function runNodePiped(entry: string, args: string[], env: Record<string, string>, ipc = false): {
  child: ReturnType<typeof spawn> & { send?: (message: unknown) => void };
  stdout: () => string;
  stderr: () => string;
  stderrOnce: Promise<void>;
  closed: Promise<{ code: number }>;
} {
  const child = spawn(process.execPath, [entry, ...args], {
    stdio: ipc ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'], windowsHide: true, env: childEnv(env),
  }) as ReturnType<typeof spawn> & { send?: (message: unknown) => void };
  let out = '';
  let err = '';
  let markStderr!: () => void;
  const stderrOnce = new Promise<void>((resolve) => { markStderr = resolve; });
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdout === null || stderr === null) throw new Error('expected piped child stdout/stderr');
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => { out += chunk; });
  stderr.setEncoding('utf8');
  stderr.on('data', (chunk: string) => { err += chunk; if (err.trim() !== '') markStderr(); });
  const closed = new Promise<{ code: number }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1 }));
  });
  return { child, stdout: () => out, stderr: () => err, stderrOnce, closed };
}

function rootEvents(root: string): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

/** 数 marker 目录里指定 sid 的唤醒夹具进程 marker 文件数（进程退出后的终数口径）。 */
function countMarkers(markerDir: string, sid: string): number {
  return existsSync(markerDir)
    ? readdirSync(markerDir).filter((name) => name.includes(`-${sid}-`)).length : 0;
}

/** 事件驱动等待 marker 目录里的唤醒夹具 marker，不按真实时间轮询。 */
async function waitMarkers(markerDir: string, sid: string, atLeast: number): Promise<number> {
  for (;;) {
    const count = countMarkers(markerDir, sid);
    if (count >= atLeast) return count;
    await new Promise<void>((resolve) => {
      const watcher = watch(markerDir, () => {
        if (countMarkers(markerDir, sid) >= atLeast) {
          watcher.close();
          resolve();
        }
      });
    });
  }
}

/** 轮询进程已退出且所有 tick 已 await 完成，直接核 marker 终数。
 * v0.10.7-09：恰 N 的决策性锚是结果行里的 spawnBySid（唤醒决策在 resume 返回前已定），
 * 此处的 marker 终数是真实链路证据——调用前应已 waitMarkers 等到链路落盘。 */
async function expectFinalMarkers(markerDir: string, sid: string, expected: number): Promise<void> {
  expect(countMarkers(markerDir, sid)).toBe(expected);
}

/** B2/B4 共用夹具：lead a + 成员 b（被中断会话），b 邮箱有一条须处理未读派单。 */
async function seedInterruptedMemberWithMail(root: string, sid: string): Promise<void> {
  const now = NOW;
  const team = newTeamState({
    teamId: 'default', founderKey: 'a', now,
    founder: { key: 'a', sessionId: 'sess-lead-a', role: 'worker', joinedAt: now, lastSeen: now },
  });
  team.members.push({ key: 'b', sessionId: sid, role: 'worker', joinedAt: now, lastSeen: now });
  team.tasks.push({
    id: 't-1', title: '派给 b 的单', prompt: 'p', dependsOn: [], status: 'pending', assignee: null,
    attempt: 0, attemptId: null, createdBy: 'a', createdAt: now - 60_000, updatedAt: now - 60_000,
    lastProgressTs: now - 60_000, result: null, error: null, evidence: [], history: [], to: 'b',
  } as Parameters<typeof writeTeam>[1]['tasks'][number]);
  await writeTeam(root, team);
  await writeNames(root, { b: { sessionId: sid, role: 'worker', registeredAt: now - 60_000 } });
  await appendMailbox(root, 'default', 'b', createMessage('a', 'b', 'task-assignment 派给 b 的单', { taskId: 't-1' }));
  await writeSession(root, {
    sessionId: sid, cwd: root, startedAt: now - 60_000, lastSeen: now,
    liveness: 'running', livenessTs: now, lastEventTs: now, lastTurnTs: now - 10_000,
  });
}

describe('v0.10.6 L4 补齐：门槛忽略、启动降级、补醒恰一次、钩子竞态与清扫兜底（真实子进程）', () => {
  it('interrupt-marker-threshold-ignored-across-ticks-in-subprocess：早于、等于、缺失门槛经多拍轮询仍 running，同进程命中对照翻 idle', async () => {
    const dir = dirs[0]!;
    const dbPath = makeHostDb(dir);
    const base = NOW - 60_000;
    const roots: Array<{ root: string; sid: string; lastTurnTs?: number }> = [
      // 命中向对照：标记晚于它的 lastTurnTs——证明轮询真的在跑、真的读了库。
      { root: mkdtempSync(join(dir, 'a2-hit-')), sid: 'sess-a2-hit', lastTurnTs: base - 2_000 },
      { root: mkdtempSync(join(dir, 'a2-earlier-')), sid: 'sess-a2-earlier', lastTurnTs: base },
      { root: mkdtempSync(join(dir, 'a2-equal-')), sid: 'sess-a2-equal', lastTurnTs: base },
      { root: mkdtempSync(join(dir, 'a2-missing-')), sid: 'sess-a2-missing' },
    ];
    for (const target of roots) {
      await writeSession(target.root, {
        sessionId: target.sid, cwd: target.root, startedAt: base - 60_000, lastSeen: NOW,
        liveness: 'running', livenessTs: NOW, lastEventTs: NOW,
        ...(target.lastTurnTs !== undefined ? { lastTurnTs: target.lastTurnTs } : {}),
      });
    }
    // 标记与门槛的关系：hit=晚 1 秒（命中）、earlier=早 1 秒、equal=同毫秒、missing=记录无 lastTurnTs。
    addMarker(dbPath, 'sess-a2-hit', 'turn-a2-hit', base - 1_000);
    addMarker(dbPath, 'sess-a2-earlier', 'turn-a2-e', base - 1_000);
    addMarker(dbPath, 'sess-a2-equal', 'turn-a2-q', base);
    addMarker(dbPath, 'sess-a2-missing', 'turn-a2-m', base);
    const entry = await bundleEntry(join(dir, 'a2-poller.mjs'), POLLER_HARNESS);
    const result = await runNode<{ targets: Array<{ sid: string; liveness: string | null; idleReason: string | null }> }>(entry, [JSON.stringify({
      dbPath,
      peersRoot: join(dir, 'peers'),
      intervalMs: 150,
      extraTicksMs: 600, // 首拍要等第一个间隔——至少跑满 4 拍，不是启动即停
      targets: roots.map((target) => ({ root: target.root, sid: target.sid })),
    })]);
    expect(result.code, result.stderr).toBe(0);
    // 对照先行：命中向会话被迁移为 idle（轮询确实在跑且读了库），随后才是三个忽略向。
    expect(result.out?.targets).toEqual([
      { sid: 'sess-a2-hit', liveness: 'idle', idleReason: 'interrupt-marker' },
      { sid: 'sess-a2-earlier', liveness: 'running', idleReason: null },
      { sid: 'sess-a2-equal', liveness: 'running', idleReason: null },
      { sid: 'sess-a2-missing', liveness: 'running', idleReason: null },
    ]);
    const hitRecord = await readSession(roots[0]!.root, 'sess-a2-hit');
    expect(hitRecord?.handledInterruptTurnId).toBe('turn-a2-hit');
    expect(rootEvents(roots[0]!.root).filter((event) => event['event'] === 'session-idle')).toHaveLength(1);
    for (const target of roots.slice(1)) {
      const record = await readSession(target.root, target.sid);
      expect(record?.liveness).toBe('running');
      expect(record?.idleReason).toBeUndefined();
      expect(record?.handledInterruptTurnId).toBeUndefined();
      expect(rootEvents(target.root).filter((event) => event['event'] === 'session-idle')).toEqual([]);
    }
  }, 30_000);

  it('interrupt-detect-degrade-forms-in-subprocess：缺库、非 SQLite、缺表各起真实进程——stderr 恰一行、stdout 空、stdin 关闭后正常退出', async () => {
    const dir = dirs[0]!;
    const entry = await bundleEntry(join(dir, 'degrade.mjs'), DEGRADE_HARNESS);
    const forms: Array<{ name: string; reason: string; setup: (dbPath: string) => void }> = [
      { name: 'missing', reason: 'db-missing', setup: () => {} },
      { name: 'notadb', reason: 'not-a-database', setup: (dbPath) => writeFileSync(dbPath, 'this file is definitely not a sqlite database', 'utf8') },
      {
        name: 'schema', reason: 'schema-missing',
        setup: (dbPath) => {
          const db = new DatabaseSync(dbPath);
          db.exec('CREATE TABLE session (session_id text primary key, last_outcome text, time_updated integer);');
          db.close();
        },
      },
    ];
    for (const form of forms) {
      const home = join(dir, `home-${form.name}`);
      const dbDir = join(home, 'cli', 'db');
      mkdirSync(dbDir, { recursive: true });
      form.setup(join(dbDir, 'db.sqlite'));
      const stateRoot = mkdtempSync(join(dir, `state-${form.name}-`));
      const run = runNodePiped(entry, [home, stateRoot, join(dir, 'peers')], {});
      // 等降级原因行落 stderr（事件驱动），再关 stdin 验证「关闭后正常退出」。
      await run.stderrOnce;
      run.child.stdin!.end();
      const closed = await run.closed;
      expect(closed.code, `${form.name}: ${run.stderr()}`).toBe(0);
      expect(run.stdout(), `${form.name} stdout 必须只归协议（此处无协议即空）`).toBe('');
      const lines = run.stderr().trim().split('\n').filter((line) => line.trim() !== '');
      expect(lines, `${form.name} stderr 恰一行`).toHaveLength(1);
      expect(lines[0]).toContain(`interrupt-idle detection disabled (${form.reason})`);
      // 检测关闭不落任何审计。
      expect(rootEvents(stateRoot)).toEqual([]);
    }
  }, 30_000);

  it('interrupt-idle-resume-spawns-exactly-one-fixture-and-zero-when-empty-in-subprocess：须处理未读恰 1 个唤醒子进程、空邮箱 0 个', async () => {
    const dir = dirs[0]!;
    const pluginRoot = await buildRealHelper(dir);
    const wakeTarget = writeWakeTarget(dir);
    const markerDir = join(dir, 'markers');
    mkdirSync(markerDir, { recursive: true }); // v0.10.7-09：预创建——waitMarkers 的 watch 不因夹具子进程迟到建目录而 ENOENT
    const dbPath = makeHostDb(dir);
    const sidMail = 'sess-b2-mail';
    const sidEmpty = 'sess-b2-empty';
    const rootMail = mkdtempSync(join(dir, 'b2-mail-'));
    const rootEmpty = mkdtempSync(join(dir, 'b2-empty-'));
    await seedInterruptedMemberWithMail(rootMail, sidMail);
    const now = NOW;
    await writeSession(rootEmpty, {
      sessionId: sidEmpty, cwd: rootEmpty, startedAt: now - 60_000, lastSeen: now,
      liveness: 'running', livenessTs: now, lastEventTs: now, lastTurnTs: now - 10_000,
    });
    addMarker(dbPath, sidMail, 'turn-b2-mail', now - 5_000);
    addMarker(dbPath, sidEmpty, 'turn-b2-empty', now - 5_000);
    const entry = await bundleEntry(join(dir, 'b2-poller.mjs'), POLLER_HARNESS);
    const result = await runNode<{ targets: Array<{ sid: string; liveness: string | null }>; spawnBySid?: Record<string, number> }>(entry, [JSON.stringify({
      dbPath,
      peersRoot: join(dir, 'peers'),
      wake: true,
      intervalMs: 250,
      waitForIdle: true,
      idleTimeoutMs: 20_000,
      extraTicksMs: 1_000, // 迁移后再跑 4 拍：补醒不叠加
      targets: [
        { root: rootMail, sid: sidMail },
        { root: rootEmpty, sid: sidEmpty },
      ],
    })], {
      ZCODE_PLUGIN_ROOT: pluginRoot,
      XC_ZCODE_EXE: process.execPath,
      XC_ZCODE_CJS: wakeTarget,
      XC_L4_MARKER_DIR: markerDir,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.out?.targets).toEqual([
      { sid: sidMail, liveness: 'idle', idleReason: 'interrupt-marker' },
      { sid: sidEmpty, liveness: 'idle', idleReason: 'interrupt-marker' },
    ]);
    // v0.10.7-09：恰 1 / 恰 0 的决策性锚——结果行输出于全部 resume 完整返回之后，
    // 唤醒决策已做出且不会再变；marker 终数不受唤醒子进程落盘时序影响地下不成立。
    expect(result.stdout).toContain('resume-idle-members-returned');
    expect(result.out?.spawnBySid?.[sidMail], '须处理未读：恰 1 次唤醒决策').toBe(1);
    expect(result.out?.spawnBySid?.[sidEmpty], '空邮箱：0 次唤醒决策').toBe(0);
    // 须处理未读：既有补醒经真实唤醒链拉起唤醒子进程；空邮箱：0 个（检测与迁移不触发回合）。
    // marker 终数：waitMarkers 事件驱动等链路落盘后核对（真实链路证据，非决策锚）。
    expect(await waitMarkers(markerDir, sidMail, 1)).toBeGreaterThanOrEqual(1);
    await expectFinalMarkers(markerDir, sidMail, 1);
    await expectFinalMarkers(markerDir, sidEmpty, 0);
  }, 60_000);

  it('interrupt-then-immediate-prompt-subprocess-keeps-running：真实标记查询与真实新钩子进程交错，新回合保持 running', async () => {
    const dir = dirs[0]!;
    const dbPath = makeHostDb(dir);
    const ws = mkdtempSync(join(dir, 'b3-ws-'));
    const root = join(ws, '.crosschat');
    const sid = 'sess-b3';
    const ctl = 'sess-b3-ctl';
    const now = NOW;
    await writeSession(root, {
      sessionId: sid, cwd: ws, startedAt: now - 120_000, lastSeen: now - 60_000,
      liveness: 'running', livenessTs: now - 60_000, lastEventTs: now - 60_000, lastTurnTs: now - 30_000,
    });
    // v0.10.7-10：同根对照会话（旧 lastTurnTs、有自己的标记）——补回被改写丢掉的
    // 「钩子入口没碰对照会话」直接断言；与本用例的 IPC 竞态验证并存、互不干扰。
    await writeSession(root, {
      sessionId: ctl, cwd: ws, startedAt: now - 120_000, lastSeen: now - 60_000,
      liveness: 'running', livenessTs: now - 60_000, lastEventTs: now - 60_000, lastTurnTs: now - 30_000,
    });
    const markerAt = now - 5_000;
    addMarker(dbPath, sid, 'turn-b3', markerAt);
    addMarker(dbPath, ctl, 'turn-b3-ctl', markerAt);
    const entry = await bundleEntry(join(dir, 'b3-race-poller.mjs'), PROMPT_QUERY_RACE_HARNESS);
    const poller = runNodePiped(entry, [JSON.stringify({
      dbPath, root, sid, peersRoot: join(dir, 'peers'),
    })], {}, true);
    const queryReady = new Promise<void>((resolve, reject) => {
      poller.child.once('message', (message: unknown) => {
        if ((message as { type?: string }).type === 'query-ready') resolve();
      });
      poller.child.once('error', reject);
    });
    await queryReady; // 轮询已查到旧标记，但尚未返回判定
    const hookEntry = await bundleEntry(join(dir, 'b3-hook.mjs'), PROMPT_HOOK_HARNESS);
    const hook = runNodePiped(hookEntry, [], { XC_MESSAGING_DIR: join(dir, 'peers') });
    feedHookStdin(hook, { session_id: sid, cwd: ws });
    const hookClosed = await hook.closed;
    expect(hookClosed.code, hook.stderr()).toBe(0);
    const afterHook = await readSession(root, sid);
    expect(afterHook?.liveness).toBe('running');
    expect(afterHook?.lastTurnTs).toBeGreaterThan(markerAt);
    // v0.10.7-10：钩子入口只盖写被测会话——对照会话原样（lastTurnTs 未被新回合覆盖）。
    const afterHookCtl = await readSession(root, ctl);
    expect(afterHookCtl?.liveness).toBe('running');
    expect(afterHookCtl?.lastTurnTs).toBe(now - 30_000); // 钩子没碰对照
    poller.child.send?.({ type: 'release-query' }); // 查询返回后轮询按新 lastTurnTs 复验
    const closed = await poller.closed;
    expect(closed.code, poller.stderr()).toBe(0);
    const lines = poller.stdout().split('\n').filter((line) => line.trim() !== '');
    expect(lines).toHaveLength(1);
    const result = JSON.parse(lines[0]!) as { root: string; liveness: string; closes: number };
    expect(result.root).toBe(root);
    expect(result.closes).toBe(2); // 启动探测 + 目标会话查询，证明竞态路径真实执行
    const finalRecord = await readSession(root, sid);
    expect(finalRecord?.liveness).toBe('running');
    expect(finalRecord?.lastTurnTs).toBeGreaterThan(markerAt);
    // 对照会话全程未被钩子或轮询触碰（轮询 sessionId 只指向被测会话）。
    const finalCtl = await readSession(root, ctl);
    expect(finalCtl?.liveness).toBe('running');
    expect(finalCtl?.lastTurnTs).toBe(now - 30_000);
    expect(rootEvents(root).filter((event) => event['event'] === 'session-idle')).toEqual([]);
  }, 30_000);

  it('interrupt-idle-resume-exactly-once-and-prompt-summary-unchanged-in-subprocess：多拍补醒恰 1 个唤醒子进程，下一次真实钩子摘要照常', async () => {
    const dir = dirs[0]!;
    const pluginRoot = await buildRealHelper(dir);
    const wakeTarget = writeWakeTarget(dir);
    const markerDir = join(dir, 'markers');
    mkdirSync(markerDir, { recursive: true }); // v0.10.7-09：预创建——waitMarkers 的 watch 不因夹具子进程迟到建目录而 ENOENT
    const dbPath = makeHostDb(dir);
    const sid = 'sess-b4';
    const ws = mkdtempSync(join(dir, 'b4-ws-'));
    const root = join(ws, '.crosschat');
    await seedInterruptedMemberWithMail(root, sid);
    addMarker(dbPath, sid, 'turn-b4', NOW - 5_000);
    // ① 真实轮询进程：命中迁移 + 既有补醒；迁移后多跑 6 拍（1.5s）验证补醒恰一次。
    const entry = await bundleEntry(join(dir, 'b4-poller.mjs'), POLLER_HARNESS);
    const result = await runNode<{ targets: Array<{ sid: string; liveness: string | null }>; spawnBySid?: Record<string, number> }>(entry, [JSON.stringify({
      dbPath,
      peersRoot: join(dir, 'peers'),
      wake: true,
      intervalMs: 250,
      waitForIdle: true,
      idleTimeoutMs: 20_000,
      extraTicksMs: 1_500,
      targets: [{ root, sid }],
    })], {
      ZCODE_PLUGIN_ROOT: pluginRoot,
      XC_ZCODE_EXE: process.execPath,
      XC_ZCODE_CJS: wakeTarget,
      XC_L4_MARKER_DIR: markerDir,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.out?.targets).toEqual([{ sid, liveness: 'idle', idleReason: 'interrupt-marker' }]);
    // v0.10.7-09：与 B2 同口径——spawn 决策计数先锚「恰 1」（不受 marker 落盘时序影响）。
    expect(result.stdout).toContain('resume-idle-members-returned');
    expect(result.out?.spawnBySid?.[sid], '多拍补醒不叠加：恰 1 次唤醒决策').toBe(1);
    // 进程退出后重数终值恰 1（多拍的补醒不叠加；与 B2 同一口径）。
    expect(await waitMarkers(markerDir, sid, 1)).toBeGreaterThanOrEqual(1);
    await expectFinalMarkers(markerDir, sid, 1);
    // ② 下一次真实 UserPromptSubmit 钩子进程：stdout 恰一行 JSON，摘要照常含未读与积压消息。
    const hookEntry = await bundleEntry(join(dir, 'b4-hook.mjs'), PROMPT_HOOK_HARNESS);
    const hook = runNodePiped(hookEntry, [], { XC_MESSAGING_DIR: join(dir, 'peers') });
    feedHookStdin(hook, { session_id: sid, cwd: ws });
    const hookClosed = await hook.closed;
    expect(hookClosed.code, hook.stderr()).toBe(0);
    const hookLines = hook.stdout().split('\n').filter((line) => line.trim() !== '');
    expect(hookLines).toHaveLength(1);
    const parsed = JSON.parse(hookLines[0]!) as { additionalContext: string };
    expect(Object.keys(parsed)).toEqual(['additionalContext']);
    expect(parsed.additionalContext).toContain('未读');
    expect(parsed.additionalContext).toContain('派给 b 的单');
  }, 60_000);

  it('interrupt-host-crash-form-stays-running-until-stale-sweep-in-subprocess：无标记会话多拍不恢复，同根命中对照翻 idle、清扫兜底', async () => {
    const dir = dirs[0]!;
    const dbPath = makeHostDb(dir);
    const root = mkdtempSync(join(dir, 'c2-ws-'));
    const sid = 'sess-c2';
    const ctl = 'sess-c2-ctl';
    const now = NOW;
    // 宿主被结束的形态（刚发生）：注册表自述 running（自述尚新鲜——清扫豁免窗内，
    // 隔离「检测不据此恢复」与「60 分钟后清扫兜底」两个观察窗），宿主库最新一行是
    // 正常 completed（没有取消标记）。
    await writeSession(root, {
      sessionId: sid, cwd: root, startedAt: now - 60_000, lastSeen: now,
      liveness: 'running', livenessTs: now, lastEventTs: now, lastTurnTs: now - 30_000,
    });
    addCompletedTurn(dbPath, sid, 'turn-c2-done', now - 30_000);
    // 同根对照会话：库里有它的取消标记（晚于 lastTurnTs）——证明轮询多拍确实在读库。
    await writeSession(root, {
      sessionId: ctl, cwd: root, startedAt: now - 60_000, lastSeen: now,
      liveness: 'running', livenessTs: now, lastEventTs: now, lastTurnTs: now - 10_000,
    });
    addMarker(dbPath, ctl, 'turn-c2-ctl', now - 5_000);
    // ① 真实轮询进程多拍（至少 4 拍）：被测会话没有取消标记 → 不恢复 idle、零中断审计。
    const entry = await bundleEntry(join(dir, 'c2-poller.mjs'), POLLER_HARNESS);
    const result = await runNode<{ targets: Array<{ sid: string; liveness: string | null; idleReason: string | null }> }>(entry, [JSON.stringify({
      dbPath,
      peersRoot: join(dir, 'peers'),
      intervalMs: 150,
      extraTicksMs: 600,
      targets: [{ root, sid: ctl }, { root, sid }],
    })]);
    expect(result.code, result.stderr).toBe(0);
    // 对照先行：有标记的对照会话恢复 idle（轮询在读库）；无标记的被测会话仍 running。
    expect(result.out?.targets).toEqual([
      { sid: ctl, liveness: 'idle', idleReason: 'interrupt-marker' },
      { sid, liveness: 'running', idleReason: null },
    ]);
    const phaseOneIdles = rootEvents(root).filter((event) => event['event'] === 'session-idle');
    expect(phaseOneIdles.filter((event) => event['sessionId'] === ctl)).toHaveLength(1);
    expect(phaseOneIdles.filter((event) => event['sessionId'] === sid)).toEqual([]);
    // 时间流逝（夹具回拨自述到 61 分钟前，跨过 60 分钟清扫门槛；阈值常量无 env 旋钮）。
    const aged = NOW;
    await writeSession(root, {
      sessionId: sid, cwd: root, startedAt: aged - 62 * 60_000, lastSeen: aged - 61 * 60_000,
      liveness: 'running', livenessTs: aged - 61 * 60_000, lastEventTs: aged - 61 * 60_000, lastTurnTs: aged - 62 * 60_000,
    });
    // ② 既有 stale 清扫兜底（真实子进程跑 sweepStaleRunningResiduals；阈值常量无 env
    //    旋钮，用回拨 61 分钟的夹具记录满足 60 分钟门槛）。
    const sweepEntry = await bundleEntry(join(dir, 'c2-sweep.mjs'), SWEEP_HARNESS);
    const sweep = await runNode<{ swept: string[] }>(sweepEntry, [root]);
    expect(sweep.code, sweep.stderr).toBe(0);
    expect(sweep.out?.swept).toEqual([sid]);
    const swept = await readSession(root, sid);
    expect(swept?.liveness).toBe('idle');
    expect(swept?.idleReason).toBeUndefined(); // stale-sweep 不是中断恢复，不冒名
    const sweepIdles = rootEvents(root).filter((event) => event['event'] === 'session-idle' && event['sessionId'] === sid);
    expect(sweepIdles).toHaveLength(1);
    expect(sweepIdles[0]?.['reason']).toBe('stale-sweep');
    expect(sweepIdles[0]?.['source']).toBeUndefined();
  }, 30_000);
});
