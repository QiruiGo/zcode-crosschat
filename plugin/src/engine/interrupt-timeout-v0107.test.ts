/** v0.10.7-02：真实 worker ready 后查询挂起，单拍 2s 终止且下一拍照常。 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';

const tracked = vi.hoisted(() => ({ workers: [] as import('node:worker_threads').Worker[] }));
vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(...args: ConstructorParameters<typeof actual.Worker>) {
        super(...args);
        tracked.workers.push(this);
      }
    },
  };
});

import { startInterruptRecovery } from './interrupt-recovery.js';
import { writeSession } from '../core/registry.js';
import type { HostDbConnector } from '../core/interrupt.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const worker of tracked.workers.splice(0)) await worker.terminate();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function hangingQueryConnector(hangOnQuery = 0): { connector: HostDbConnector; closeAll(): Promise<void>; closeCalls(): number; querySent(index: number): Promise<void> } {
  const connections: Array<{ close(): void | Promise<void> }> = [];
  const readySignals: Array<() => void> = [];
  const querySignals: Array<() => void> = [];
  const queryPromises: Array<Promise<void> | undefined> = [];
  let closes = 0;
  return {
    closeCalls: () => closes,
    querySent: (index: number) => {
      queryPromises[index] ??= new Promise<void>((resolve) => { querySignals[index] = resolve; });
      return queryPromises[index]!;
    },
    async closeAll(): Promise<void> { await Promise.all(connections.map((connection) => connection.close())); },
    connector: {
      open() {
        const workerIndex = tracked.workers.length;
        const worker = new Worker(`
          import { parentPort, workerData } from 'node:worker_threads';
          parentPort.postMessage({ id: 'ready', ok: true });
          parentPort.on('message', (message) => {
            if (message.id === workerData.hangOnQuery + 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
            parentPort.postMessage({ id: message.id, ok: true, row: undefined });
          });
        `, { eval: true, execArgv: [], workerData: { hangOnQuery: workerIndex === 0 ? hangOnQuery : -1 } });
        let markReady!: () => void;
        const ready = new Promise<void>((resolve) => { markReady = resolve; });
        readySignals[workerIndex] = markReady;
        let sequence = 0;
        const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
        worker.on('message', (response: { id: number | string; ok: boolean; row?: unknown }) => {
          if (response.id === 'ready') { markReady(); return; }
          const request = pending.get(response.id as number);
          if (request === undefined) return;
          pending.delete(response.id as number);
          if (response.ok) request.resolve(response.row);
          else request.reject(new Error('worker query failed'));
        });
        const connection = {
          get(sql: string): unknown {
            return (async () => {
              await ready;
              const result = new Promise((resolve, reject) => {
                const id = ++sequence;
                pending.set(id, { resolve, reject });
                worker.postMessage({ id, sql });
              });
              const signalIndex = sequence - 1;
              queryPromises[signalIndex] ??= new Promise<void>((resolve) => { querySignals[signalIndex] = resolve; });
              querySignals[signalIndex]!();
              return await result;
            })();
          },
          close: async () => { closes += 1; await worker.terminate(); },
        };
        connections.push(connection);
        return connection;
      },
    },
  };
}

describe('v0.10.7-02：真实 worker 查询硬超时', () => {
  it('ready 成功后的查询挂起：假时钟钉住 1999ms 不超时、2000ms 终止，下一拍照常且无泄漏', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const root = await mkdtemp(join(tmpdir(), 'xc-intr-timeout-'));
    dirs.push(root);
    await mkdir(join(root, 'cli', 'db'), { recursive: true });
    await writeSession(root, {
      sessionId: 's-timeout', cwd: root, startedAt: 1_699_999_000_000, lastSeen: 1_700_000_000_000,
      liveness: 'running', livenessTs: 1_700_000_000_000, lastEventTs: 1_700_000_000_000, lastTurnTs: 1_699_999_990_000,
    });
    const { connector, closeAll, closeCalls, querySent } = hangingQueryConnector();
    const stderr = vi.fn();
    const started = Date.now();
    let settled = false;
    const startup = startInterruptRecovery(
      { stateRoot: root, workspace: root, env: { ZCODE_HOME: root } },
      { sessionId: 's-timeout', stderr, resume: async () => {}, intervalMs: 3_000, connector },
    ).then((value) => { settled = true; return value; });
    await querySent(0); // 真实 worker 已 ready，查询已发出并挂起
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    expect(tracked.workers[0]!.threadId).not.toBe(-1);
    await vi.advanceTimersByTimeAsync(1);
    const handle = await startup;
    expect(Date.now() - started).toBe(2_000);
    expect(tracked.workers[0]!.threadId).toBe(-1);

    const tickStarted = Date.now();
    await handle!.runTick();
    expect(Date.now() - tickStarted).toBe(0);
    expect(tracked.workers).toHaveLength(2);
    expect(tracked.workers[1]!.threadId).toBe(-1);
    expect(closeCalls()).toBe(2);
    expect(stderr).not.toHaveBeenCalled();
    handle!.stop();
    await closeAll();
    expect(tracked.workers.every((worker) => worker.threadId === -1)).toBe(true);
  }, 10_000);

  it('ready 与首查询成功后的 lastOutcome 查询挂起：假时钟同样在 2000ms 结算并终止', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const root = await mkdtemp(join(tmpdir(), 'xc-intr-timeout-outcome-'));
    dirs.push(root);
    await writeSession(root, {
      sessionId: 's-timeout', cwd: root, startedAt: 1_699_999_000_000, lastSeen: 1_700_000_000_000,
      liveness: 'running', livenessTs: 1_700_000_000_000, lastEventTs: 1_700_000_000_000, lastTurnTs: 1_699_999_990_000,
    });
    const { connector, closeAll, closeCalls, querySent } = hangingQueryConnector(1);
    const started = Date.now();
    let settled = false;
    const startup = startInterruptRecovery(
      { stateRoot: root, workspace: root, env: { ZCODE_HOME: root } },
      { sessionId: 's-timeout', stderr: () => {}, resume: async () => {}, intervalMs: 3_000, connector },
    ).then((value) => { settled = true; return value; });
    await querySent(1); // 首个查询已成功，第二次查询挂起
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    expect(tracked.workers[0]!.threadId).not.toBe(-1);
    await vi.advanceTimersByTimeAsync(1);
    const handle = await startup;
    expect(Date.now() - started).toBe(2_000);
    expect(tracked.workers).toHaveLength(1);
    expect(tracked.workers[0]!.threadId).toBe(-1);
    expect(closeCalls()).toBe(1);
    expect(handle).toBeDefined();
    handle!.stop();
    await closeAll();
  }, 10_000);
});
