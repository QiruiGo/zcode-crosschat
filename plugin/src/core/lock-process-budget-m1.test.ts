/** M1：进程内锁超时清理与 waitMs:0 非阻塞文件锁回归。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LockBusyError, withFileLock, withProcessLock, withRegistryLock } from './lock.js';
import { registryLockNames } from './paths.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('M1：withProcessLock 超时不提前清队尾', () => {
  it('前任挂住时第二路超时，第三路仍须等待前任；第四路与前任串行', async () => {
    const order: string[] = [];
    let releaseA!: () => void;
    let enteredA!: () => void;
    const atA = new Promise<void>((resolve) => { enteredA = resolve; });
    const holdA = new Promise<void>((resolve) => { releaseA = resolve; });
    const a = withProcessLock('m1-chain', async () => {
      order.push('A-start');
      enteredA();
      await holdA;
      order.push('A-end');
    });
    await atA;
    const b = withProcessLock('m1-chain', () => { order.push('B'); }, { waitMs: 10 });
    await expect(b).rejects.toBeInstanceOf(LockBusyError);

    let releaseC!: () => void;
    let enteredC!: () => void;
    const atC = new Promise<void>((resolve) => { enteredC = resolve; });
    const holdC = new Promise<void>((resolve) => { releaseC = resolve; });
    const c = withProcessLock('m1-chain', async () => {
      order.push('C-start');
      enteredC();
      await holdC;
      order.push('C-end');
    });
    const d = withProcessLock('m1-chain', () => { order.push('D'); });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      // 旧实现会在 B 超时时删槽，C 此时已进入并在 A 之前执行。
      expect(order).toEqual(['A-start']);
      releaseA();
      await a;
      await atC;
      expect(order).toEqual(['A-start', 'A-end', 'C-start']);
      releaseC();
      await c;
      await d;
      expect(order).toEqual(['A-start', 'A-end', 'C-start', 'C-end', 'D']);
    } finally {
      releaseA();
      releaseC();
      await Promise.allSettled([a, c, d]);
    }
  });
});

describe('M1：withRegistryLock waitMs:0 仍执行文件锁单次尝试', () => {
  it('空锁可立即获取；文件锁被持有时抛 LockBusyError 且不执行业务函数', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xc-m1-zero-'));
    dirs.push(root);
    let runs = 0;
    await expect(withRegistryLock(root, () => { runs += 1; }, { waitMs: 0 })).resolves.toBeUndefined();
    expect(runs).toBe(1); // 旧实现 remainingMs===0 会提前抛忙，拿不到空锁

    const names = registryLockNames(root);
    let release!: () => void;
    let entered!: () => void;
    const atLock = new Promise<void>((resolve) => { entered = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const holder = withFileLock(root, names.file, async () => { entered(); await hold; }, { waitMs: 0 });
    await atLock;
    try {
      await expect(withRegistryLock(root, () => { runs += 1; }, { waitMs: 0 })).rejects.toBeInstanceOf(LockBusyError);
      expect(runs).toBe(1);
    } finally {
      release();
      await holder;
    }
  });
});
