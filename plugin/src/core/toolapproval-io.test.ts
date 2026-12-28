import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    stat: vi.fn(async (file: unknown, options: unknown) => {
      if (String(file).endsWith('r-001.json')) return { isDirectory: () => false };
      return await (original.stat as (path: unknown, opts: unknown) => Promise<unknown>)(file, options);
    }),
    readFile: vi.fn(async (file: unknown, options: unknown) => {
      if (String(file).endsWith('r-001.json')) throw Object.assign(new Error('io failure'), { code: 'EIO' });
      return await (original.readFile as (path: unknown, opts: unknown) => Promise<unknown>)(file, options);
    }),
  };
});

import { approvalFilePresence, readApprovalFile } from './toolapproval.js';

let fixtureRoot: string;

beforeEach(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'xc-approval-io-'));
});

afterEach(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

it('EIO is unreadable rather than missing', async () => {
  expect(await readApprovalFile(join(fixtureRoot, '.crosschat'), 'r-001')).toEqual({
    status: 'unreadable', reason: 'approval file unreadable',
  });
});

it('EIO is unreadable in the approval file presence check', async () => {
  expect(await approvalFilePresence(join(fixtureRoot, '.crosschat'), 'r-001')).toBe('unreadable');
});
