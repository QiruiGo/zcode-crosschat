/** v0.10.7-02：只读 worker 无响应时单拍硬超时，并保证后续拍照常查询。 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const workers = vi.hoisted(() => ({
  created: 0,
  posted: 0,
  terminated: 0,
  reset(): void { this.created = 0; this.posted = 0; this.terminated = 0; },
}));

vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    threadId = 1;
    constructor() { super(); workers.created += 1; }
    postMessage(): void { workers.posted += 1; }
    async terminate(): Promise<number> { workers.terminated += 1; this.threadId = -1; this.emit('exit', 0); return 0; }
  },
}));

import { startInterruptRecovery } from './interrupt-recovery.js';
import { writeSession } from '../core/registry.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('v0.10.7-02：连接层硬超时', () => {
  it('worker 不回报 ready 时放弃本拍并终止，后续两拍仍重新查询', async () => {
    workers.reset();
    const root = mkdtempSync(join(tmpdir(), 'xc-intr-timeout-'));
    dirs.push(root);
    const dbDir = join(root, 'cli', 'db');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'db.sqlite');
    writeFileSync(dbPath, 'fixture sentinel');
    await writeSession(root, {
      sessionId: 's-timeout', cwd: root, startedAt: 1_699_999_000_000, lastSeen: 1_700_000_000_000,
      liveness: 'running', livenessTs: 1_700_000_000_000, lastEventTs: 1_700_000_000_000, lastTurnTs: 1_699_999_990_000,
    });
    const stderr = vi.fn();
    const handle = await startInterruptRecovery(
      { stateRoot: root, workspace: root, env: { ZCODE_HOME: root } },
      { sessionId: 's-timeout', stderr, resume: async () => {}, intervalMs: 3_000 },
    );
    expect(handle).toBeDefined();
    expect(workers.terminated).toBe(1); // 启动探测已超时关闭，轮询仍照常启动
    const started = Date.now();
    await handle!.runTick();
    await handle!.runTick();
    expect(Date.now() - started).toBeLessThan(5_000); // 两拍各自在 2 秒硬上限内放弃
    expect(workers.created).toBe(3); // 探测 + 两拍，inFlight 未卡死
    expect(workers.posted).toBe(0); // ready 永不返回，查询消息从未发出
    expect(workers.terminated).toBe(3); // 每个 worker 均已退出
    expect(stderr).not.toHaveBeenCalled(); // 超时按 transient 静默重试
    handle!.stop();
  }, 10_000);
});
