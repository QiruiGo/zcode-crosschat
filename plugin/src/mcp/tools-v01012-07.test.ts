/**
 * v0.10.12-07: real two-connection tool calls, with only external protocol/wake
 * effects mocked. The lock boundary is the real team lock held by the fixture.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { appendMailboxLocked, readMailbox } from '../core/mailbox.js';
import { writeSession } from '../core/registry.js';
import { writeInboundPolicy } from '../core/policy.js';
import { readJsonl } from '../core/jsonl.js';
import { engineLogFile, teamLockNames } from '../core/paths.js';
import { lockFile } from '../core/paths.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import type { TeamState } from '../core/types.js';
import type { ToolDeps } from './core.js';
import { createTeamRelayCore } from './tools-relay.js';
import { withGuards } from './guards.js';
import type { ToolCore } from './core.js';

const effects = vi.hoisted(() => ({ compact: vi.fn(), wake: vi.fn() }));
const boundary = vi.hoisted(() => ({ reprovisionAfterClear: false, replacementMailboxCount: 0, error: '' }));
vi.mock('../core/teamstate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/teamstate.js')>();
  return {
    ...actual,
    writeTeam: async (...args: Parameters<typeof actual.writeTeam>) => {
      await actual.writeTeam(...args);
      const team = args[1] as TeamState;
      const row = team.members.find((entry) => entry.key === 'member');
      if (boundary.reprovisionAfterClear && row !== undefined && row.compactInProgressAt === undefined) {
        boundary.reprovisionAfterClear = false;
        try {
          row.joinedAt += 1;
          row.provisionAttemptId = 'replacement-after-clear';
          row.lastSeen = Date.now();
          await actual.writeTeam(...args);
          const replacement = {
            id: 'replacement-unread', from: 'lead', to: 'member', content: 'replacement unread', ts: Date.now(),
          };
          await appendMailboxLocked(args[0], 'default', 'member', replacement as never);
          boundary.replacementMailboxCount = (await readMailbox(args[0], 'default', 'member')).length;
        } catch (error) {
          boundary.error = String(error);
          throw error;
        }
      }
    },
  };
});
vi.mock('../engine/compact.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../engine/compact.js')>(),
  compactMemberSession: effects.compact,
}));
vi.mock('../engine/wake.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../engine/wake.js')>(),
  attemptWake: effects.wake,
}));

let root: string;
let stateRoot: string;
let deps: ToolDeps;
let lead: ToolClientConnection;
let member: ToolClientConnection;
let team: TeamState;

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-v01012-07-');
  stateRoot = join(root, 'state');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  team = newTeamState({ teamId: 'default', founderKey: 'lead', now: Date.now() });
  team.members.push(
    { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: Date.now(), lastSeen: Date.now() },
    { key: 'member', sessionId: 'sid-member', role: 'worker', identity: 'engine', joinedAt: Date.now(), lastSeen: Date.now() },
  );
  await writeTeam(stateRoot, team);
  for (const key of ['lead', 'member']) await writeSession(stateRoot, {
    sessionId: `sid-${key}`, cwd: root, startedAt: Date.now(), lastSeen: Date.now(), boundName: key,
  });
  [lead, member] = await Promise.all([connectToolClient(deps, { transportSessionId: 'conn-lead' }), connectToolClient(deps, { transportSessionId: 'conn-member' })]);
  for (const key of ['lead', 'member']) identityStore.bind(`conn-${key}`, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key, sessionId: `sid-${key}`, role: 'worker', boundAt: Date.now(),
  });
  effects.compact.mockReset();
  effects.wake.mockReset();
  effects.wake.mockResolvedValue({ delivered: 'wake', startConfirmed: true });
  boundary.reprovisionAfterClear = false;
  boundary.replacementMailboxCount = 0;
  boundary.error = '';
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([lead.close(), member.close()]);
  await rm(root, { recursive: true, force: true });
});

async function seedCheckpoint(): Promise<void> {
  await mkdir(join(stateRoot, 'checkpoints', 'member'), { recursive: true });
  await writeFile(join(stateRoot, 'checkpoints', 'member', '2026-12-23T12-00-00.md'), '---\ncreatedAt: 2026-12-23T12:00:00.000Z\n---\n# checkpoint\n');
}
async function transfer(): Promise<void> {
  const current = (await readTeam(stateRoot, 'default'))!;
  current.leadKey = 'member';
  await writeTeam(stateRoot, current);
}
async function rebind(sid: string, mark?: number): Promise<void> {
  const current = (await readTeam(stateRoot, 'default'))!;
  const row = current.members.find((entry) => entry.key === 'member')!;
  row.sessionId = sid;
  if (mark !== undefined) row.compactInProgressAt = mark;
  await writeTeam(stateRoot, current);
  await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: Date.now(), lastSeen: Date.now(), boundName: 'member' });
}
async function audit(): Promise<Array<Record<string, unknown>>> {
  return readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (v): v is Record<string, unknown> => !!v && typeof v === 'object');
}
async function relaySteer(client: ToolClientConnection) {
  return callToolWithWire(client, 'xc_relay', { to: 'member', msg: 'stop', steer: true });
}
function guardedCore(): ToolCore {
  const core = createTeamRelayCore(deps);
  return withGuards({ ...core, xc_message: core.xc_message } as unknown as ToolCore, deps);
}

/** Hold the real team lock while an invocation performs its unlocked preflight. */
async function atLockBoundary<T>(run: () => Promise<T>, change: () => Promise<void>): Promise<T> {
  await mkdir(join(stateRoot, 'locks'), { recursive: true });
  // A live foreign pid makes the real file lock wait instead of reentering.
  const { spawn } = await import('node:child_process');
  const holder = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000000)'], { stdio: 'ignore', windowsHide: true });
  try {
    await writeFile(lockFile(stateRoot, teamLockNames(stateRoot, 'default').file), JSON.stringify({ pid: holder.pid, ts: Date.now(), token: 'boundary' }));
    const pending = run();
    // The outer preflight must have completed before the roster mutation.
    await new Promise((resolve) => setTimeout(resolve, 150));
    await change();
    await rm(lockFile(stateRoot, teamLockNames(stateRoot, 'default').file), { force: true });
    return await pending;
  } finally {
    holder.kill();
    await rm(lockFile(stateRoot, teamLockNames(stateRoot, 'default').file), { force: true });
  }
}

describe('v0.10.12-07 steer authority revalidation', () => {
  it('production relay refuses the former lead after transfer under the lock, with zero writes/wakes', async () => {
    const response = await atLockBoundary(() => relaySteer(lead), transfer);
    const wire = response as Awaited<ReturnType<typeof relaySteer>>;
    expect(toolPayload(wire.result)).toMatchObject({ error: 'steer_not_authorized' });
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(0);
    expect(effects.wake).not.toHaveBeenCalled();
  });

  it.each(['hold', 'refuse'] as const)('direct guarded core also refuses the former lead under %s policy', async (mode) => {
    await writeInboundPolicy(stateRoot, 'default', mode);
    const response = await atLockBoundary(() => guardedCore().xc_message({ to: 'member', msg: 'stop', steer: true }, 'conn-lead'), transfer);
    expect((response as Awaited<ReturnType<ToolCore['xc_message']>>).isError).toBe(true);
    expect(toolPayload(response as Awaited<ReturnType<ToolCore['xc_message']>>)).toMatchObject({ error: 'steer_not_authorized' });
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(0);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(0);
    expect(effects.wake).not.toHaveBeenCalled();
  });

  it('direct relay core reuses the consumed user stamp and refuses after authority loss', async () => {
    const { uservoiceWrite } = await import('../core/uservoice.js');
    await uservoiceWrite(deps.env.XC_MESSAGING_DIR!, 'sid-member', 'user words', Date.now());
    const core = createTeamRelayCore(deps);
    const response = await atLockBoundary(() => core.xc_message({ to: 'lead', msg: 'user words', steer: true }, 'conn-member'), async () => {
      const current = (await readTeam(stateRoot, 'default'))!;
      current.members.find((entry) => entry.key === 'member')!.sessionId = 'sid-replaced';
      await writeTeam(stateRoot, current);
    });
    expect(toolPayload(response as Awaited<ReturnType<typeof core.xc_message>>)).toMatchObject({ error: 'identity_stale' });
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(0);
  });
});

describe('v0.10.12-07 compact object revalidation', () => {
  it('checkpoint_required revalidates before writing or waking; replacement sid is untouched', async () => {
    const replacementMark = Date.now() - 1_000;
    const response = await atLockBoundary(
      () => callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member' }),
      () => rebind('sid-new', replacementMark),
    );
    expect(toolPayload(response.result)).toMatchObject({ error: 'compact_target_changed' });
    expect(effects.compact).not.toHaveBeenCalled();
    expect(effects.wake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(0);
    const row = (await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!;
    expect(row.sessionId).toBe('sid-new');
    expect(row.compactInProgressAt).toBe(replacementMark);
    expect(await audit()).toHaveLength(0);
  });

  it('preflight-to-lock same-name reprovision never compacts or clears the new holder', async () => {
    await seedCheckpoint();
    const replacementMark = Date.now() - 1_000;
    const response = await atLockBoundary(
      () => callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member', force: true }),
      () => rebind('sid-new', replacementMark),
    );
    expect(toolPayload(response.result)).toMatchObject({ error: 'compact_target_changed' });
    expect(effects.compact).not.toHaveBeenCalled();
    expect(effects.wake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(0);
    const row = (await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!;
    expect(row.compactInProgressAt).toBe(replacementMark);
  });

  it('a target becoming busy before the mark is rejected without touching the new mark', async () => {
    await seedCheckpoint();
    const busyMark = Date.now();
    const response = await atLockBoundary(
      () => callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member', force: true }),
      async () => {
        await rebind('sid-member', busyMark);
        await writeSession(stateRoot, { sessionId: 'sid-member', cwd: root, startedAt: Date.now(), lastSeen: Date.now(), boundName: 'member', liveness: 'running', livenessTs: Date.now() });
      },
    );
    expect(toolPayload(response.result)).toMatchObject({ error: 'member_busy' });
    expect(effects.compact).not.toHaveBeenCalled();
    expect((await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!.compactInProgressAt).toBe(busyMark);
  });

  it('a target removed before the mark is rejected without compaction or notification', async () => {
    await seedCheckpoint();
    const response = await atLockBoundary(
      () => callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member', force: true }),
      async () => {
        const current = (await readTeam(stateRoot, 'default'))!;
        current.members.find((entry) => entry.key === 'member')!.state = 'removed';
        await writeTeam(stateRoot, current);
      },
    );
    expect(toolPayload(response.result)).toMatchObject({ error: 'member_removed' });
    expect(effects.compact).not.toHaveBeenCalled();
    expect(effects.wake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(0);
  });

  it('original object finishes normally: mark cleared, notice delivered, catch-up pinned to original sid', async () => {
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      // A message arriving during compaction belongs to the original object.
      const { appendMailbox } = await import('../core/mailbox.js');
      await appendMailbox(stateRoot, 'default', 'member', { id: 'during', from: 'lead', to: 'member', content: 'work', ts: Date.now() } as never);
      return { preCompactTokenCount: 10, postCompactTokenCount: 4, durationMs: 1 };
    });
    const response = await callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member', force: true });
    expect(response.result.isError).toBeFalsy();
    expect(toolPayload(response.result)).toMatchObject({ sessionId: 'sid-member', noticeMessageId: expect.any(String) });
    expect((await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!.compactInProgressAt).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(2);
    expect(effects.wake).toHaveBeenCalledWith(expect.objectContaining({ toSessionId: 'sid-member', reason: 'compact-resume' }));
  });

  it('finally after replacement preserves the new mark and does not notify/wake the new row; result discloses the lost object', async () => {
    await seedCheckpoint();
    const replacementMark = Date.now() - 500;
    effects.compact.mockImplementation(async () => {
      await rebind('sid-new', replacementMark);
      return { preCompactTokenCount: 10, postCompactTokenCount: 4, durationMs: 1 };
    });
    const response = await callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member', force: true });
    const payload = toolPayload(response.result);
    expect(response.result.isError).toBeFalsy();
    expect(payload['objectChanged']).toBe(true);
    expect(String(payload['warnings'])).toContain('sid-member');
    expect(payload['noticeMessageId']).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!.compactInProgressAt).toBe(replacementMark);
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(0);
    expect(effects.wake).not.toHaveBeenCalled();
  });

  it('finally matches this operation token even when a replacement keeps the same sid', async () => {
    await seedCheckpoint();
    const replacementMark = Date.now() - 100;
    effects.compact.mockImplementation(async () => {
      await rebind('sid-member', replacementMark);
      return { preCompactTokenCount: 10, postCompactTokenCount: 4, durationMs: 1 };
    });
    const response = await callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member', force: true });
    expect(toolPayload(response.result)['objectChanged']).toBe(true);
    expect((await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!.compactInProgressAt).toBe(replacementMark);
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(0);
    expect(effects.wake).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'] as const)('same-key same-sid reprovision after finally gets zero notice and zero catch-up wake (%s)', async (outcome) => {
    await seedCheckpoint();
    const originalJoinedAt = (await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!.joinedAt;
    effects.compact.mockImplementation(async () => {
      boundary.reprovisionAfterClear = true;
      if (outcome === 'failure') throw new Error('protocol failed after reprovision');
      return { preCompactTokenCount: 10, postCompactTokenCount: 4, durationMs: 1 };
    });
    const response = await callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member', force: true });
    const payload = toolPayload(response.result);
    if (outcome === 'failure') expect(payload).toMatchObject({ error: 'compact_failed', objectChanged: true });
    else {
      expect(response.result.isError).toBeFalsy();
      expect(payload).toMatchObject({ objectChanged: true });
      expect(payload['noticeMessageId']).toBeUndefined();
    }
    const row = (await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!;
    expect(row.joinedAt).toBe(originalJoinedAt + 1);
    expect(row.provisionAttemptId).toBe('replacement-after-clear');
    expect(boundary.error).toBe('');
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(boundary.replacementMailboxCount);
    expect(boundary.replacementMailboxCount).toBe(1);
    expect((await readMailbox(stateRoot, 'default', 'member'))[0]!.content).toBe('replacement unread');
    expect(effects.wake).not.toHaveBeenCalled();
    const compactAudit = (await audit()).find((event) => event['event'] === (outcome === 'failure' ? 'member-compact-failed' : 'member-compacted'));
    expect(compactAudit).toMatchObject({ sessionId: 'sid-member', objectChanged: true });
  });

  it('failed compact of the original object clears its mark and catches up without a success notice', async () => {
    await seedCheckpoint();
    effects.compact.mockRejectedValue(new Error('protocol failed'));
    const response = await callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member', force: true });
    expect(toolPayload(response.result)).toMatchObject({ error: 'compact_failed', detail: 'protocol failed' });
    expect((await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!.compactInProgressAt).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(0);
  });
});
