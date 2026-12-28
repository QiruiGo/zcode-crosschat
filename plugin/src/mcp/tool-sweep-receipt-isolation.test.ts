/** v0.10.10-03：后台转办回执逐条隔离与等待预算。 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const appendGate = vi.hoisted(() => ({
  active: false,
  entered: false,
  proceed: null as (() => void) | null,
  release: null as (() => void) | null,
}));

vi.mock('../core/mailbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/mailbox.js')>();
  return {
    ...actual,
    appendMailbox: async (...args: Parameters<typeof actual.appendMailbox>) => {
      if (appendGate.active && !appendGate.entered) {
        appendGate.entered = true;
        appendGate.proceed = () => { appendGate.entered = false; };
      }
      while (appendGate.entered) await new Promise((resolve) => setTimeout(resolve, 5));
      return actual.appendMailbox(...args);
    },
  };
});

import { sweepToolRequestsOnce } from './task-edges.js';
import { createToolRequest, type ToolRequestLedger } from '../core/toolledger.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { readMailbox } from '../core/mailbox.js';
import { engineLogFile, inboxFile } from '../core/paths.js';
import { withTeamLock } from '../core/lock.js';
import type { ToolDeps } from './core.js';

let root: string;
let stateRoot: string;
const NOW = 5_000_000;
const savedEnv: Array<[string, string | undefined]> = [];
const realSetTimeout = globalThis.setTimeout.bind(globalThis) as unknown as typeof setTimeout;
const realYield = (): Promise<void> => new Promise((resolve) => realSetTimeout(resolve, 0));

/** 与同仓压缩用例同款：真事件循环让路 + 假时钟推进到落定。 */
async function driveToSettle<T>(promise: Promise<T>): Promise<T> {
  const settled = promise.then(() => true, () => true);
  for (let i = 0; i < 600; i += 1) {
    if (await Promise.race([settled, Promise.resolve(false)])) break;
    await vi.advanceTimersByTimeAsync(3_000);
    await realYield();
  }
  return promise;
}

async function waitForAppendGate(): Promise<void> {
  for (let i = 0; i < 500 && !appendGate.entered; i += 1) await realYield();
  expect(appendGate.entered).toBe(true);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-sweep-isolation-'));
  stateRoot = join(root, '.crosschat');
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    savedEnv.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now: NOW });
  team.members.push(
    { key: 'lead', sessionId: 'sess_lead', role: 'peer', joinedAt: NOW, lastSeen: NOW },
    { key: 'aye', sessionId: 'sess_aye', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    { key: 'bee', sessionId: 'sess_bee', role: 'worker', joinedAt: NOW, lastSeen: NOW },
  );
  team.leadKey = 'lead';
  await writeTeam(stateRoot, team);
});

afterEach(async () => {
  appendGate.active = false;
  appendGate.proceed?.();
  appendGate.entered = false;
  appendGate.proceed = null;
  appendGate.release = null;
  for (const [key, value] of savedEnv.splice(0)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

function deps(): ToolDeps {
  return { stateRoot, workspace: root, env: {} };
}

function ledger(requestId: string, from: string): ToolRequestLedger {
  return {
    requestId, from, to: 'lead', tool: 'mcp__probe__ping', reason: 'why',
    ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending',
    createdAt: NOW, expiresAt: NOW - 1,
  };
}

async function events(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await readFile(engineLogFile(stateRoot), 'utf8')).split('\n')
      .filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe('v0.10.10-03：后台回执隔离', () => {
  it('B1 首张过期回执失败不吞掉后续请求方，落 mailbox-notice-append-failed 审计', async () => {
    await createToolRequest(stateRoot, ledger('expired-aye', 'aye'));
    await createToolRequest(stateRoot, ledger('expired-bee', 'bee'));
    await mkdir(inboxFile(stateRoot, 'default', 'aye'), { recursive: true });
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(out.expired).toBe(2);
    const beeMail = await readMailbox(stateRoot, 'default', 'bee');
    expect(beeMail).toHaveLength(1);
    expect(JSON.parse(beeMail[0]!.content)).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'request expired' });
    const failures = (await events()).filter((event) => event['event'] === 'mailbox-notice-append-failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ teamId: 'default', to: 'aye', kind: 'tool-expired' });
    expect(typeof failures[0]!['error']).toBe('string');
    expect(JSON.stringify(failures)).not.toContain(stateRoot);
    expect(String(failures[0]!['error'])).toContain('approval-error');
  }, 10_000);

  it('B2 持锁不放时后台追加带预算，以 LockBusyError 结束并落审计，不挂起', async () => {
    await createToolRequest(stateRoot, ledger('expired-bee', 'bee'));
    appendGate.active = true;
    appendGate.entered = false;
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    vi.useFakeTimers();
    let sweeping: ReturnType<typeof sweepToolRequestsOnce> | undefined;
    let holder: Promise<void> | undefined;
    try {
      sweeping = sweepToolRequestsOnce(deps(), NOW);
      await waitForAppendGate();
      holder = withTeamLock(stateRoot, 'default', async () => { entered(); await held; });
      await ready;
      appendGate.proceed?.();
      const out = await driveToSettle(sweeping);
      expect(out.expired).toBe(1);
      const failures = (await events()).filter((event) => event['event'] === 'mailbox-notice-append-failed');
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ to: 'bee', kind: 'tool-expired' });
      expect(String(failures[0]!['error'])).toContain('lock is busy');
    } finally {
      appendGate.proceed?.();
      release();
      try {
        if (sweeping !== undefined) await driveToSettle(sweeping);
        await holder;
      } finally {
        vi.useRealTimers();
      }
    }
  }, 25_000);
});
