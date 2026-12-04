import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendPeerQueue, drainPeerQueue } from './peermsg.js';

interface Gate {
  target: string;
  promise: Promise<void>;
  arrived(): void;
  release(): void;
}

const io = vi.hoisted(() => ({
  readGate: undefined as Gate | undefined,
  renameGate: undefined as Gate | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const pathText = (path: unknown): string => String(path).replaceAll('\\', '/').toLowerCase();
  return {
    ...actual,
    readFile: (async (path: unknown, options?: unknown) => {
      const gate = io.readGate;
      if (gate !== undefined && pathText(path).startsWith(`${gate.target}.drain-`)) {
        io.readGate = undefined;
        gate.arrived();
        await gate.promise;
      }
      return (actual.readFile as (p: unknown, o?: unknown) => Promise<string>)(path, options);
    }) as typeof actual.readFile,
    rename: (async (from: unknown, to: unknown) => {
      const gate = io.renameGate;
      if (gate !== undefined && pathText(to) === gate.target) {
        io.renameGate = undefined;
        gate.arrived();
        await gate.promise;
      }
      return actual.rename(from as Parameters<typeof actual.rename>[0], to as Parameters<typeof actual.rename>[1]);
    }) as typeof actual.rename,
  };
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xc-peermsg-'));
  io.readGate = undefined;
  io.renameGate = undefined;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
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

function gateFor(target: string): Gate {
  let arrived!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { arrived = resolve; });
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { target, promise, arrived, release };
}

function normalized(file: string): string {
  return file.replaceAll('\\', '/').toLowerCase();
}

function delay(ms: number): Promise<'pending'> {
  return new Promise((resolve) => setTimeout(() => resolve('pending'), ms));
}

describe('peer queue drain/append mutual exclusion', () => {
  it('blocks append while a drain has swapped out the queue', async () => {
    const file = join(dir, 'queue', 'sess_a.jsonl');
    await appendPeerQueue(dir, 'sess_a', item('m1'));
    const gate = gateFor(normalized(file));
    io.readGate = gate;

    const draining = drainPeerQueue(dir, 'sess_a');
    // 等排空真正停在换出文件的读取点，追加不可能抢先取得锁。
    await vi.waitFor(() => expect(io.readGate).toBeUndefined());
    const appending = appendPeerQueue(dir, 'sess_a', item('m2'));
    const state = await Promise.race([appending.then(() => 'done'), delay(300)]);
    gate.release();

    const [first] = await Promise.all([draining, appending]);
    expect(state).toBe('pending');
    expect(first.map((entry) => entry.msgId)).toEqual(['m1']);
    expect((await drainPeerQueue(dir, 'sess_a')).map((entry) => entry.msgId)).toEqual(['m2']);
  });

  it('does not lose an append made while leftovers are written back', async () => {
    const file = join(dir, 'queue', 'sess_a.jsonl');
    for (const id of ['m1', 'm2', 'm3']) await appendPeerQueue(dir, 'sess_a', item(id));
    const gate = gateFor(normalized(file));
    io.renameGate = gate;

    const draining = drainPeerQueue(dir, 'sess_a', 2);
    // 目标等于队列路径的 rename 正是 writeFileAtomic 的回写提交点。
    await vi.waitFor(() => expect(io.renameGate).toBeUndefined());
    const appending = appendPeerQueue(dir, 'sess_a', item('m4'));
    const state = await Promise.race([appending.then(() => 'done'), delay(300)]);
    gate.release();

    const [first] = await Promise.all([draining, appending]);
    expect(first.map((entry) => entry.msgId)).toEqual(['m1', 'm2']);
    expect((await drainPeerQueue(dir, 'sess_a')).map((entry) => entry.msgId)).toEqual(['m3', 'm4']);
    expect(state).toBe('pending');
  });
});
