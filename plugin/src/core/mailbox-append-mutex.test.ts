/** v0.10.10-03：团队锁内整文件改写与邮箱追加的丢失窗口（进程内栅栏）。 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({
  armed: false,
  target: null as string | null,
  entered: false,
  release: null as (() => void) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const writeFile = async (file: unknown, data: unknown, options: unknown) => {
    if (gate.armed && gate.target !== null && typeof file === 'string'
      && file.startsWith(gate.target) && file.endsWith('.tmp')) {
      if (!gate.entered) {
        gate.entered = true;
        gate.release = () => { gate.armed = false; };
      }
      while (gate.armed) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return (actual.writeFile as (f: unknown, d: unknown, o: unknown) => Promise<void>)(file, data, options);
  };
  return { ...actual, writeFile };
});

import { acknowledgeMailbox, appendMailbox, createMessage } from './mailbox.js';
import { inboxFile } from './paths.js';
import { LockBusyError, withTeamLock } from './lock.js';

let root: string;
const savedEnv: Array<[string, string | undefined]> = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-mailbox-mutex-'));
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    savedEnv.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
});

afterEach(async () => {
  for (const [key, value] of savedEnv.splice(0)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  gate.release?.();
  gate.armed = false;
  gate.target = null;
  gate.entered = false;
  gate.release = null;
  await rm(root, { recursive: true, force: true });
});

async function rows(stateRoot: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(inboxFile(stateRoot, 'default', 'ldr'), 'utf8');
  return raw.split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForParked(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!gate.entered) {
    if (Date.now() > deadline) throw new Error('mailbox rewrite window was not reached');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function settledWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return Promise.race([
    promise.then(() => true, () => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

function seedMessage(text: string) {
  const stateRoot = join(root, '.crosschat');
  const x = createMessage('engine', 'ldr', text);
  return { stateRoot, x };
}

describe('v0.10.10-03：邮箱追加互斥', () => {
  it('M1 改写停在窗口内时另一方追加不返回；放行后 X/Y 各一行且 X 已读', async () => {
    const { stateRoot, x } = seedMessage('seed X');
    await appendMailbox(stateRoot, 'default', 'ldr', x);
    const y = createMessage('watchdog', 'ldr', 'alert Y');
    gate.target = inboxFile(stateRoot, 'default', 'ldr');
    gate.armed = true;
    const mutating = withTeamLock(stateRoot, 'default', () =>
      acknowledgeMailbox(stateRoot, 'default', 'ldr', [x.id]));
    let appending: Promise<void> | undefined;
    try {
      await waitForParked();
      appending = appendMailbox(stateRoot, 'default', 'ldr', y);
      expect(await settledWithin(appending, 2_000)).toBe(false);
      expect((await rows(stateRoot)).filter((row) => row['id'] === y.id)).toHaveLength(0);
      gate.release?.();
      await mutating;
      await appending;
      const onDisk = await rows(stateRoot);
      expect(onDisk.filter((row) => row['id'] === x.id)).toHaveLength(1);
      expect(onDisk.find((row) => row['id'] === x.id)?.['readAt']).toBeDefined();
      expect(onDisk.filter((row) => row['id'] === y.id)).toHaveLength(1);
    } finally {
      gate.release?.();
      await mutating;
      await appending;
    }
  }, 15_000);

  it('M2 同一交错下 Y 恰好一行（原 reversed 用例的有用断言翻转）', async () => {
    const { stateRoot, x } = seedMessage('seed X');
    await appendMailbox(stateRoot, 'default', 'ldr', x);
    const y = createMessage('watchdog', 'ldr', 'alert Y');
    gate.target = inboxFile(stateRoot, 'default', 'ldr');
    gate.armed = true;
    const mutating = withTeamLock(stateRoot, 'default', () =>
      acknowledgeMailbox(stateRoot, 'default', 'ldr', [x.id]));
    let appending: Promise<void> | undefined;
    try {
      await waitForParked();
      appending = appendMailbox(stateRoot, 'default', 'ldr', y);
      await settledWithin(appending, 300);
      gate.release?.();
      await mutating;
      await appending;
      const onDisk = await rows(stateRoot);
      expect(onDisk.filter((row) => row['id'] === x.id)).toHaveLength(1);
      expect(onDisk.filter((row) => row['id'] === y.id)).toHaveLength(1);
    } finally {
      gate.release?.();
      await mutating;
      await appending;
    }
  }, 15_000);

  it('M3 窗口外对照：追加先于改写读文件，两条都在', async () => {
    const { stateRoot, x } = seedMessage('seed X');
    await appendMailbox(stateRoot, 'default', 'ldr', x);
    const y = createMessage('watchdog', 'ldr', 'alert Y');
    await appendMailbox(stateRoot, 'default', 'ldr', y);
    await withTeamLock(stateRoot, 'default', () =>
      acknowledgeMailbox(stateRoot, 'default', 'ldr', [x.id]));
    const onDisk = await rows(stateRoot);
    expect(onDisk.filter((row) => row['id'] === x.id)).toHaveLength(1);
    expect(onDisk.filter((row) => row['id'] === y.id)).toHaveLength(1);
  }, 15_000);

  it('M4a 预算传到进程队列：同进程持锁时 200ms 以 LockBusyError 拒绝', async () => {
    const { stateRoot, x } = seedMessage('seed X');
    await appendMailbox(stateRoot, 'default', 'ldr', x);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const holder = withTeamLock(stateRoot, 'default', async () => { entered(); await held; });
    try {
      await ready;
      const started = Date.now();
      await expect(appendMailbox(stateRoot, 'default', 'ldr', x, { waitMs: 200 })).rejects.toBeInstanceOf(LockBusyError);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      release();
      await holder;
    }
  }, 5_000);

  it('M4b 不传预算时继续排队，持锁释放后才成功', async () => {
    const { stateRoot, x } = seedMessage('seed X');
    await appendMailbox(stateRoot, 'default', 'ldr', x);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const holder = withTeamLock(stateRoot, 'default', async () => { entered(); await held; });
    let appending: Promise<void> | undefined;
    try {
      await ready;
      appending = appendMailbox(stateRoot, 'default', 'ldr', x);
      expect(await settledWithin(appending, 300)).toBe(false);
      release();
      await holder;
      await appending;
    } finally {
      release();
      await holder;
      await appending;
    }
  }, 5_000);
});
