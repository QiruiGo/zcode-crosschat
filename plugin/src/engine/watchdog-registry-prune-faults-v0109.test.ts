/**
 * v0.10.9-01 防回归单测：看门狗 registry 清理的整轮失败留痕。
 *
 * 改前：调用点空 catch 吞掉一切——发现阶段目录读失败等意外在 engine.jsonl 零记录。
 * 改后：LockBusyError 仍静默（锁忙是常态，本轮不清理），其余错误落
 * registry-prune-failed{stage, code, error}，写完仍不上抛（不阻断成员扫描）。
 *
 * 注入纪律（模块边界，不改真实 fs 的全局行为）：
 * - vi.mock('node:fs/promises') 的 readdir 只对 registry/sessions 目录抛 EIO，
 *   其余调用一律转发真实实现（与 lock-open-conflict.test.ts 同一模式）；
 * - vi.mock('../core/registry-prune.js') 仅按开关替换 claimRegistryPruneSweep，
 *   其余导出转发原实现。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireFileLock } from '../core/lock.js';
import { registryLockNames, sessionsDir } from '../core/paths.js';

type ReaddirFn = typeof import('node:fs/promises')['readdir'];
type ReaddirArgs = Parameters<ReaddirFn>;

const real = vi.hoisted(() => ({ readdir: null as null | ReaddirFn }));
const inject = vi.hoisted(() => ({ claimError: undefined as unknown }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  real.readdir = actual.readdir;
  return {
    ...actual,
    readdir: vi.fn((...args: ReaddirArgs) => real.readdir!(...args)),
  };
});

vi.mock('../core/registry-prune.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/registry-prune.js')>();
  return {
    ...actual,
    claimRegistryPruneSweep: vi.fn((stateRoot: string, now?: number) =>
      inject.claimError === undefined ? actual.claimRegistryPruneSweep(stateRoot, now) : Promise.reject(inject.claimError)),
  };
});

import { readdir } from 'node:fs/promises';
import { sweepMembersOnce } from './watchdog.js';

const readdirMock = vi.mocked(readdir);
const NOW = Date.now();
const dirs: string[] = [];
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xc-watchdog-prune-fault-'));
  dirs.push(root);
  mkdirSync(join(root, 'registry', 'sessions'), { recursive: true });
  readdirMock.mockReset();
  readdirMock.mockImplementation((...args: ReaddirArgs) => real.readdir!(...args));
  inject.claimError = undefined;
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function events(): Array<Record<string, unknown>> {
  const file = join(root, 'logs', 'engine.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('v0.10.9-01 watchdog registry-prune whole-sweep failure audit', () => {
  it("discovery EIO writes registry-prune-failed{stage:'prune', code:'EIO'} without blocking the member scan", async () => {
    readdirMock.mockImplementation(async (...args: ReaddirArgs) => {
      if (args[0] === sessionsDir(root)) {
        const error = new Error('injected directory read failure') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return real.readdir!(...args);
    });
    const summary = await sweepMembersOnce(
      { stateRoot: root, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers') } },
      NOW,
    );
    // 清理失败只留痕：成员扫描照常完成（无团队早退也是正常结算）。
    expect(summary).toMatchObject({ team: false, scannedMembers: 0 });
    const rows = events().filter((event) => event['event'] === 'registry-prune-failed');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stage: 'prune', code: 'EIO' });
    expect(typeof rows[0]!['error']).toBe('string');
    expect(events().filter((event) => event['event'] === 'registry-prune')).toHaveLength(0);
    expect(events().filter((event) => event['event'] === 'watchdog-sweep-failed')).toHaveLength(0);
  });

  it('registry lock busy stays silent: no prune audit of any kind', async () => {
    const lock = await acquireFileLock(root, registryLockNames(root).file);
    try {
      const summary = await sweepMembersOnce(
        { stateRoot: root, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers') } },
        NOW,
      );
      expect(summary).toMatchObject({ team: false, scannedMembers: 0 });
      const rows = events();
      expect(rows.filter((event) => event['event'] === 'registry-prune-failed')).toHaveLength(0);
      expect(rows.filter((event) => event['event'] === 'registry-prune')).toHaveLength(0);
      expect(rows.filter((event) => event['event'] === 'registry-prune-errors')).toHaveLength(0);
    } finally {
      await lock.release();
    }
  }, 15_000);

  it("a non-busy claim failure writes registry-prune-failed{stage:'claim'}", async () => {
    const error = new Error('injected claim failure') as NodeJS.ErrnoException;
    error.code = 'EACCES';
    inject.claimError = error;
    const summary = await sweepMembersOnce(
      { stateRoot: root, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers') } },
      NOW,
    );
    expect(summary).toMatchObject({ team: false, scannedMembers: 0 });
    const rows = events().filter((event) => event['event'] === 'registry-prune-failed');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stage: 'claim', code: 'EACCES' });
  });
});
