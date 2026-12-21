import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendPeerQueue, drainPeerQueue } from './peermsg.js';

// v0.10.7 锁位置回归的注入面（参照 peermsg-lock.test.ts / tools-client-wake-v0104.test.ts
// 的部分 mock 纪律：展开 actual，只包一层开关控制的包装）：
// - node:fs 的 mkdirSync 在目标为旁置锁根 zcode-crosschat-peermsg 时抛 EACCES（兜底用例）；
// - node:fs/promises 的 readFile 在读到正式 queue 文件时挂在屏障上（并发持锁观测用例）。
const io = vi.hoisted(() => ({
  lockRootDenied: false,
  lockLocksDenied: false,
  lockOpenDenied: false,
  drainBarrier: undefined as { need: number; arrived: number; promise: Promise<void> } | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((path: unknown, flags?: unknown, ...rest: unknown[]) => {
      if (io.lockOpenDenied && String(path).replaceAll('\\', '/').includes('/zcode-crosschat-peermsg/locks/')) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      return (actual.openSync as (...args: unknown[]) => number)(path, flags, ...rest);
    }) as typeof actual.openSync,
    mkdirSync: ((path: unknown, options?: unknown) => {
      // 必须保持同步抛出：被测的兜底判定是同步 try/catch（async 包装会把异常变成
      // rejected promise，同步 catch 捕不到）。
      if (io.lockRootDenied && String(path).replaceAll('\\', '/').includes('/zcode-crosschat-peermsg')) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      if (io.lockLocksDenied && String(path).replaceAll('\\', '/').endsWith('/zcode-crosschat-peermsg/locks')) {
        throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
      }
      return actual.mkdirSync(path as Parameters<typeof actual.mkdirSync>[0], options as Parameters<typeof actual.mkdirSync>[1]);
    }) as typeof actual.mkdirSync,
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const normalized = (path: unknown): string => String(path).replaceAll('\\', '/').toLowerCase();
  return {
    ...actual,
    readFile: (async (path: unknown, options?: unknown) => {
      const gate = io.drainBarrier;
      // 正式队列的读取点正是排空持锁的确定位置；屏障 promise 由用例手动放开。
      if (gate !== undefined && (normalized(path).endsWith('/queue/sess_a.jsonl') || normalized(path).endsWith('/queue/sess_b.jsonl'))) {
        gate.arrived += 1;
        await gate.promise;
      }
      return (actual.readFile as (p: unknown, o?: unknown) => Promise<string>)(path, options);
    }) as typeof actual.readFile,
  };
});

let work: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'xc-peermsg-loc-'));
  io.lockRootDenied = false;
  io.lockLocksDenied = false;
  io.lockOpenDenied = false;
  io.drainBarrier = undefined;
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function item(msgId: string): Parameters<typeof appendPeerQueue>[2] {
  return {
    msgId,
    from: 'alice',
    fromSessionId: 'sess_a',
    hopChain: ['alice'],
    text: msgId,
    ts: 1000,
    via: 'pipe',
  };
}

/** 递归收集 root 下所有 .lock 文件（peer 根内必须一个都没有）。 */
function collectLockFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) found.push(...collectLockFiles(full));
    else if (entry.name.endsWith('.lock')) found.push(full);
  }
  return found;
}

describe('peermsg lock file location', () => {
  it('keeps the lock directory out of the peer root', async () => {
    const peers = join(work, 'peers');
    await appendPeerQueue(peers, 'sess_a', item('m1'));
    const drained = await drainPeerQueue(peers, 'sess_a');
    expect(drained.map((entry) => entry.msgId)).toEqual(['m1']);

    // peer 根是纯数据目录：没有 locks 条目，递归也找不到任何 .lock 文件。
    expect(existsSync(join(peers, 'locks'))).toBe(false);
    expect(collectLockFiles(peers)).toEqual([]);

    // 锁目录在 peer 根的父目录下，且操作结束后没有残留的锁文件。
    const locksDir = join(work, 'zcode-crosschat-peermsg', 'locks');
    expect(existsSync(locksDir)).toBe(true);
    expect(readdirSync(locksDir).filter((name) => name.endsWith('.lock'))).toEqual([]);
  });

  it('falls back to the peer root when the sibling lock root is unwritable', async () => {
    const peers = join(work, 'peers');
    // 兜底判定有 per-peer-root 缓存：必须在 mock 生效后的第一次调用发生——
    // 本用例用独立临时 peer 根，缓存必然未命中。
    io.lockRootDenied = true;
    await appendPeerQueue(peers, 'sess_a', item('m1'));
    const drained = await drainPeerQueue(peers, 'sess_a');
    expect(drained.map((entry) => entry.msgId)).toEqual(['m1']);

    // 退回原位置：peer 根下出现 locks；旁置目录没有建出来。
    expect(existsSync(join(peers, 'locks'))).toBe(true);
    expect(existsSync(join(work, 'zcode-crosschat-peermsg'))).toBe(false);
    expect(collectLockFiles(peers).length).toBe(0);
  });

  it.each(['locks', 'open'] as const)('falls back when creating %s fails after the sibling root exists', async (stage) => {
    const peers = join(work, `peers-${stage}`);
    io.lockLocksDenied = stage === 'locks';
    io.lockOpenDenied = stage === 'open';
    await appendPeerQueue(peers, 'sess_a', item('m1'));
    const drained = await drainPeerQueue(peers, 'sess_a');
    expect(drained.map((entry) => entry.msgId)).toEqual(['m1']);
    expect(existsSync(join(peers, 'locks'))).toBe(true);
    expect(collectLockFiles(peers)).toEqual([]);
  });

  it('keeps two peer roots under one parent on distinct locks', async () => {
    const a = join(work, 'a');
    const b = join(work, 'b');
    await appendPeerQueue(a, 'sess_a', item('m1'));
    await appendPeerQueue(b, 'sess_b', item('m2'));

    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    io.drainBarrier = { need: 2, arrived: 0, promise: hold };
    const drainingA = drainPeerQueue(a, 'sess_a');
    const drainingB = drainPeerQueue(b, 'sess_b');
    // 两个排空都停在正式队列的读取点：两把锁同时持有中。
    await vi.waitFor(() => expect(io.drainBarrier?.arrived).toBe(2));

    const locksDir = join(work, 'zcode-crosschat-peermsg', 'locks');
    const lockFiles = readdirSync(locksDir).filter((name) => name.endsWith('.lock'));
    expect(lockFiles).toHaveLength(2);
    expect(new Set(lockFiles).size).toBe(2);
    expect(lockFiles.every((name) => name.startsWith('peermsg-'))).toBe(true);

    release();
    const [itemsA, itemsB] = await Promise.all([drainingA, drainingB]);
    expect(itemsA.map((entry) => entry.msgId)).toEqual(['m1']);
    expect(itemsB.map((entry) => entry.msgId)).toEqual(['m2']);
  });
});
