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
 *
 * 子进程载荷用 esbuild（devDependency）从真实源码模块打包到 TEMP（stdin entry +
 * resolveDir=plugin/src），子进程跑的是与生产同一份 `core/interrupt.ts` /
 * `core/registry.ts`。spawn 一律 `windowsHide: true`。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeSqliteConnector, lookupInterruptMarker, INTERRUPT_POLL_INTERVAL_MS } from '../core/interrupt.js';
import { startInterruptRecovery } from './interrupt-recovery.js';
import { readSession, writeSession } from '../core/registry.js';
import { engineLogFile } from '../core/paths.js';

const PLUGIN_SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'xc-l4-intr-'));
  dirs.push(dir);
  return dir;
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

/** 跑一个真实 Node 子进程，收齐 stdout 的单行 JSON 与退出码。 */
function runNode<T>(entry: string, args: string[]): Promise<{ code: number; out: T | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      const lines = out.split('\n').filter((line) => line.trim() !== '');
      resolve({ code: code ?? -1, out: lines.length > 0 ? JSON.parse(lines[lines.length - 1]!) as T : null, stderr: err });
    });
  });
}

/** TEMP 真实 SQLite 夹具库（与宿主同表结构）。 */
function makeHostDb(dir: string): string {
  const dbPath = join(dir, 'db.sqlite');
  const db = new DatabaseSync(dbPath);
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

describe('v0.10.6 L4：真实子进程（只读字节不变 + 跨进程幂等 + 相位延迟）', () => {
  it('interrupt-marker-readonly-bytes-unchanged-in-subprocess：子进程只读查询前后库文件字节不变、连接关闭、零 sidecar', async () => {
    const dir = dirs[0]!;
    const dbPath = makeHostDb(dir);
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
const lookup = lookupInterruptMarker(connector, sid);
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

  it('interrupt-detection-latency-documented-and-measured：真实定时器下两种相位的检出延迟取决于轮询相位', async () => {
    const dir = dirs[0]!;
    const stateRoot = mkdtempSync(join(dir, 'state-'));
    const dbPath = makeHostDb(dir);
    const sid = 'sess-phase';
    const interval = 400; // 注入短间隔（生产常量 3000 的同一段代码路径；3s 真等超出单测预算）
    expect(INTERRUPT_POLL_INTERVAL_MS).toBe(3_000); // C1：实现常量 = 3 秒（文档口径同源）
    const now = Date.now();
    await writeSession(stateRoot, {
      sessionId: sid, cwd: stateRoot, startedAt: now - 60_000, lastSeen: now,
      liveness: 'running', livenessTs: now, lastEventTs: now, lastTurnTs: now,
    });
    // 相位 A：标记落在「刚过一拍」之后——要等几乎整个间隔。
    const handleA = await startInterruptRecovery(
      { stateRoot, workspace: stateRoot, env: {} },
      { connector: createNodeSqliteConnector({ DatabaseSync }, dbPath), resume: async () => {}, intervalMs: interval },
    );
    // 等第一拍过去（该拍无标记、零效果），然后立刻落标记 = 刚过拍点相位。
    await new Promise((resolve) => setTimeout(resolve, interval + 60));
    const markerAt = Date.now();
    addMarker(dbPath, sid, 'turn-phase-a', markerAt);
    for (let i = 0; i < 600 && (await readSession(stateRoot, sid))?.liveness !== 'idle'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const latencyA = Date.now() - markerAt;
    expect((await readSession(stateRoot, sid))?.liveness).toBe('idle');
    expect(latencyA).toBeGreaterThan(interval * 0.4); // 刚过拍点：接近一个完整间隔
    expect(latencyA).toBeLessThan(interval * 3);
    handleA?.stop();

    // 相位 B：标记落在「临近下一拍」之前——延迟远小于一个间隔。
    const stateRootB = mkdtempSync(join(dir, 'state-b-'));
    const sidB = 'sess-phase-b';
    const nowB = Date.now();
    await writeSession(stateRootB, {
      sessionId: sidB, cwd: stateRootB, startedAt: nowB - 60_000, lastSeen: nowB,
      liveness: 'running', livenessTs: nowB, lastEventTs: nowB, lastTurnTs: nowB,
    });
    const handleB = await startInterruptRecovery(
      { stateRoot: stateRootB, workspace: stateRootB, env: {} },
      { connector: createNodeSqliteConnector({ DatabaseSync }, dbPath), resume: async () => {}, intervalMs: interval },
    );
    await new Promise((resolve) => setTimeout(resolve, interval + 60)); // 过第一拍
    await new Promise((resolve) => setTimeout(resolve, interval * 0.7)); // 走到本间隔的 70% 处
    const markerAtB = Date.now();
    addMarker(dbPath, sidB, 'turn-phase-b', markerAtB);
    for (let i = 0; i < 600 && (await readSession(stateRootB, sidB))?.liveness !== 'idle'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const latencyB = Date.now() - markerAtB;
    expect((await readSession(stateRootB, sidB))?.liveness).toBe('idle');
    expect(latencyB).toBeGreaterThan(0);
    expect(latencyB).toBeLessThan(interval * 0.6); // 临近下一拍：明显短于一个间隔
    handleB?.stop();
  });
});
