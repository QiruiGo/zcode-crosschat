import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

const { attemptWakeMock } = vi.hoisted(() => ({ attemptWakeMock: vi.fn() }));
vi.mock('../engine/wake.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../engine/wake.js')>();
  return { ...original, attemptWake: (...args: unknown[]) => attemptWakeMock(...args) };
});

import { createToolCore } from './core.js';
import { identityStore } from './identity.js';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { writeSession, markSessionIdle } from '../core/registry.js';
import { engineLogFile } from '../core/paths.js';
import type { WakeDeferral } from '../engine/wake.js';

let root: string;
let stateRoot: string;
let core: ReturnType<typeof createToolCore>;
let client: Client;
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
  root = await mkdtemp(join(tmpdir(), 'xc-wake-deferral-'));
  stateRoot = join(root, '.crosschat');
  const deps = {
    stateRoot,
    workspace: root,
    env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'on' },
  };
  core = createToolCore(deps);
  for (const [name, sid] of [['a', 'sess-a'], ['b', 'sess-b']]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: Date.now(), lastSeen: Date.now() });
    await core.xc_register({ name, sessionId: sid }, `conn-${name}`);
  }
  ({ client } = await connectToolClient(deps));
});

afterEach(async () => {
  await client.close();
  await rm(root, { recursive: true, force: true });
});

function as(name: 'a' | 'b'): void {
  identityStore.bind('__stdio__', {
    sessionKey: `xc:default:${name}`, teamId: 'default', name, agentKey: name,
    sessionId: `sess-${name}`, role: name === 'a' ? 'peer' : 'worker', boundAt: Date.now(),
  });
}

describe('task tools preserve capacity wake deferrals', () => {
  it('returns the engine object in dispatch and blocked report, keeping audit strings', async () => {
    attemptWakeMock.mockResolvedValue({ delivered: 'mailbox', wakeDeferred });
    as('a');
    const dispatch = await callTool(client, 'xc_dispatch', { to: 'b', title: '核对', prompt: '核对' });
    expect(dispatch.isError).toBeFalsy();
    expect(toolPayload(dispatch).wakeDeferred).toEqual(wakeDeferred);
    await markSessionIdle(stateRoot, 'sess-a');

    const taskId = toolPayload(dispatch).taskId as string;
    as('b');
    const claim = await callTool(client, 'xc_claim', { taskId });
    const attemptId = toolPayload(claim).attemptId as string;
    const report = await callTool(client, 'xc_report', { taskId, attemptId, status: 'blocked', error: '等输入' });
    expect(report.isError).toBeFalsy();
    expect(toolPayload(report).wakeDeferred).toEqual(wakeDeferred);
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
    as('a');
    const dispatch = await callTool(client, 'xc_dispatch', { to: 'b', title: '核对', prompt: '核对' });
    expect(dispatch.isError).toBeFalsy();
    expect(toolPayload(dispatch).wakeDeferred).toBe('recipient-turn-running');
  });

  it('omits wakeDeferred when the engine reports a normal wake', async () => {
    attemptWakeMock.mockResolvedValue({ delivered: 'wake', startConfirmed: true });
    as('a');
    const dispatch = await callTool(client, 'xc_dispatch', { to: 'b', title: '核对', prompt: '核对' });
    expect(dispatch.isError).toBeFalsy();
    expect(toolPayload(dispatch)).not.toHaveProperty('wakeDeferred');
    await markSessionIdle(stateRoot, 'sess-a');
    const taskId = toolPayload(dispatch).taskId as string;
    as('b');
    const claim = await callTool(client, 'xc_claim', { taskId });
    const report = await callTool(client, 'xc_report', {
      taskId,
      attemptId: toolPayload(claim).attemptId as string,
      status: 'blocked',
      error: '等输入',
    });
    expect(report.isError).toBeFalsy();
    expect(toolPayload(report)).not.toHaveProperty('wakeDeferred');
  });
});
