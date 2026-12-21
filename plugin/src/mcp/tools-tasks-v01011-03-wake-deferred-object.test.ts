import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { attemptWakeMock } = vi.hoisted(() => ({ attemptWakeMock: vi.fn() }));
vi.mock('../engine/wake.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../engine/wake.js')>();
  return { ...original, attemptWake: (...args: unknown[]) => attemptWakeMock(...args) };
});

import { createToolCore } from './core.js';
import { payloadOf } from './protocol.js';
import { writeSession } from '../core/registry.js';
import { engineLogFile } from '../core/paths.js';
import type { WakeDeferral } from '../engine/wake.js';

let root: string;
let stateRoot: string;
let core: ReturnType<typeof createToolCore>;
const wakeDeferred: WakeDeferral = {
  reason: 'capacity-red',
  cooldownMs: 120000,
  retryAfterMs: 90000,
  cooldownActive: false,
  watermark: 0.089,
  freeBytes: 2790000000,
  detail: ['free-below-watermark'],
};

beforeEach(async () => {
  attemptWakeMock.mockReset();
  root = await mkdtemp(join(tmpdir(), 'xc-v01011-03-'));
  stateRoot = join(root, '.crosschat');
  core = createToolCore({
    stateRoot,
    workspace: root,
    env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'on' },
  });
  for (const [name, sid] of [['a', 'sess-a'], ['b', 'sess-b']]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: Date.now(), lastSeen: Date.now() });
    await core.xc_register({ name, sessionId: sid }, `conn-${name}`);
  }
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('task tools preserve capacity wake deferrals', () => {
  it('returns the engine object in dispatch and blocked report, keeping audit strings', async () => {
    attemptWakeMock.mockResolvedValue({ delivered: 'mailbox', wakeDeferred });
    const dispatch = await core.xc_dispatch({ to: 'b', title: '核对', prompt: '核对' }, 'conn-a');
    expect(dispatch.isError).toBeFalsy();
    expect(payloadOf(dispatch).wakeDeferred).toEqual(wakeDeferred);

    const taskId = payloadOf(dispatch).taskId as string;
    const claim = await core.xc_claim({ taskId }, 'conn-b');
    const attemptId = payloadOf(claim).attemptId as string;
    const report = await core.xc_report({ taskId, attemptId, status: 'blocked', error: '等输入' }, 'conn-b');
    expect(report.isError).toBeFalsy();
    expect(payloadOf(report).wakeDeferred).toEqual(wakeDeferred);
    const events = (await readFile(engineLogFile(stateRoot), 'utf8')).split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const reportEvent = events.find((event) => event['event'] === 'report');
    expect(reportEvent).toBeDefined();
    expect(reportEvent?.['wakeDeferred']).toBeUndefined();
  });

  it('returns the engine busy-gate reason when the pre-dispatch snapshot was idle', async () => {
    attemptWakeMock.mockResolvedValue({
      delivered: 'mailbox',
      wakeDeferredReason: 'recipient-turn-running',
    });
    const dispatch = await core.xc_dispatch({ to: 'b', title: '核对', prompt: '核对' }, 'conn-a');
    expect(dispatch.isError).toBeFalsy();
    expect(payloadOf(dispatch).wakeDeferred).toBe('recipient-turn-running');
  });

  it('omits wakeDeferred when the engine reports a normal wake', async () => {
    attemptWakeMock.mockResolvedValue({ delivered: 'wake', startConfirmed: true });
    const dispatch = await core.xc_dispatch({ to: 'b', title: '核对', prompt: '核对' }, 'conn-a');
    expect(payloadOf(dispatch)).not.toHaveProperty('wakeDeferred');
    const taskId = payloadOf(dispatch).taskId as string;
    const claim = await core.xc_claim({ taskId }, 'conn-b');
    const report = await core.xc_report({
      taskId,
      attemptId: payloadOf(claim).attemptId as string,
      status: 'blocked',
      error: '等输入',
    }, 'conn-b');
    expect(payloadOf(report)).not.toHaveProperty('wakeDeferred');
  });
});
