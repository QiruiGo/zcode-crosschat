import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { appendMailbox, readMailbox } from '../core/mailbox.js';
import { readJsonl } from '../core/jsonl.js';
import { LockBusyError } from '../core/lock.js';
import { engineLogFile } from '../core/paths.js';
import { writeSession } from '../core/registry.js';
import { readTeam, writeTeam } from '../core/teamstate.js';
import type { TeamState } from '../core/types.js';
import type { ToolDeps } from './core.js';

const effects = vi.hoisted(() => ({ compact: vi.fn(), wake: vi.fn() }));
const fault = vi.hoisted(() => ({ mode: 'none' as 'none' | 'write' | 'lock' | 'uncheckable', remaining: 0, armed: false, failClearRead: false }));

vi.mock('../engine/compact.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../engine/compact.js')>(),
  compactMemberSession: effects.compact,
}));
vi.mock('../engine/wake.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../engine/wake.js')>(),
  attemptWake: effects.wake,
}));
vi.mock('../core/teamstate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/teamstate.js')>();
  return {
    ...actual,
    readTeam: async (...args: Parameters<typeof actual.readTeam>) => {
      if (fault.armed && fault.failClearRead) {
        fault.failClearRead = false;
        throw new LockBusyError('injected-clear-lock');
      }
      if (fault.armed && fault.mode === 'uncheckable' && fault.remaining === 0) {
        throw new Error('injected board read failure');
      }
      return actual.readTeam(...args);
    },
    writeTeam: async (...args: Parameters<typeof actual.writeTeam>) => {
      if (fault.armed && fault.mode !== 'none' && fault.remaining > 0) {
        const team = await actual.readTeam(args[0], args[1].teamId);
        if (team?.members.some((row) => row.compactInProgressAt !== undefined)) {
          fault.remaining--;
          if (fault.mode === 'lock' || fault.mode === 'uncheckable') throw new LockBusyError('injected-clear-lock');
          throw new Error('injected clear write failure');
        }
      }
      return actual.writeTeam(...args);
    },
  };
});

let root: string;
let stateRoot: string;
let deps: ToolDeps;
let lead: ToolClientConnection;
let team: TeamState;

beforeEach(async () => {
  fault.mode = 'none';
  fault.remaining = 0;
  fault.armed = false;
  fault.failClearRead = false;
  root = createTemporaryFixtureRoot('xc-compact-failure-clear-');
  stateRoot = join(root, 'state');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  team = {
    teamId: 'default', name: 'default', founderKey: 'lead', leadKey: 'lead', phase: 'open',
    members: [
      { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: 1, lastSeen: Date.now() },
      { key: 'member', sessionId: 'sid-member', role: 'worker', identity: 'engine', joinedAt: 1, lastSeen: Date.now(), state: 'ready' },
    ],
    tasks: [], seq: 0, createdAt: 1,
  };
  await writeTeam(stateRoot, team);
  for (const key of ['lead', 'member']) await writeSession(stateRoot, {
    sessionId: `sid-${key}`, cwd: root, startedAt: Date.now(), lastSeen: Date.now(), boundName: key,
  });
  lead = await connectToolClient(deps, { transportSessionId: 'conn-lead' });
  identityStore.bind('conn-lead', {
    sessionKey: 'xc:default:lead', teamId: 'default', name: 'lead', agentKey: 'lead',
    sessionId: 'sid-lead', role: 'peer', boundAt: Date.now(),
  });
  effects.compact.mockReset();
  effects.wake.mockReset();
  effects.wake.mockResolvedValue({ delivered: 'wake', startConfirmed: true });
});

afterEach(async () => {
  await lead.close();
  await rm(root, { recursive: true, force: true });
});

async function seedCheckpoint(): Promise<void> {
  await mkdir(join(stateRoot, 'checkpoints', 'member'), { recursive: true });
  await writeFile(join(stateRoot, 'checkpoints', 'member', '2026-12-23T12-00-00.md'), '---\ncreatedAt: 2026-12-23T12:00:00.000Z\n---\n# checkpoint\n');
}

async function arriveDuringCompact(): Promise<string> {
  const message = { id: 'during', from: 'lead', to: 'member', content: 'arrived during compact', ts: Date.now() };
  await appendMailbox(stateRoot, 'default', 'member', message);
  return message.id;
}

async function events(): Promise<Array<Record<string, unknown>>> {
  return readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value));
}

async function runCompact(): Promise<{ result: Awaited<ReturnType<typeof callToolWithWire>>['result']; payload: Record<string, unknown> }> {
  const { result } = await callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member', force: true });
  return { result, payload: toolPayload(result) };
}

describe('compact failure clear object recheck', () => {
  it.each(['write', 'lock'] as const)('catches up after protocol and %s clear failures when the object is unchanged', async (mode) => {
    await seedCheckpoint();
    let arrivalId = '';
    effects.compact.mockImplementation(async () => {
      fault.armed = true;
      arrivalId = await arriveDuringCompact();
      throw new Error('protocol failed');
    });
    fault.mode = mode;
    fault.remaining = 1;
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ error: 'compact_failed', detail: 'protocol failed', objectChanged: false });
    expect(payload['message']).toEqual(expect.stringContaining('清标记失败，但核对确认对象未变'));
    expect(effects.wake).toHaveBeenCalledTimes(1);
    expect(effects.wake).toHaveBeenCalledWith(expect.objectContaining({ reason: 'compact-resume', receiptIds: [arrivalId] }));
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(1);
    const audit = await events();
    expect(audit.filter((event) => event['event'] === 'member-compact-flag-clear-failed')).toHaveLength(1);
    expect(audit.filter((event) => event['event'] === 'member-compact-failed')).toHaveLength(1);
    expect(audit.find((event) => event['event'] === 'member-compact-failed')).toMatchObject({ objectChanged: false });
    expect((await readTeam(stateRoot, 'default'))!.members.find((row) => row.key === 'member')!.compactInProgressAt).toBeDefined();
  });

  it('does not wake a same-name replacement after protocol and clear failures', async () => {
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      fault.armed = true;
      await arriveDuringCompact();
      const current = (await readTeam(stateRoot, 'default'))!;
      current.members.find((row) => row.key === 'member')!.sessionId = 'sid-replacement';
      await writeTeam(stateRoot, current);
      fault.failClearRead = true;
      throw new Error('protocol failed');
    });
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ error: 'compact_failed', objectChanged: true });
    expect(payload['message']).toEqual(expect.stringContaining('清标记失败'));
    expect(payload['message']).not.toEqual(expect.stringContaining('核对确认对象未变'));
    expect(effects.wake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(1);
    const audit = await events();
    expect(audit.filter((event) => event['event'] === 'member-compact-flag-clear-failed')).toHaveLength(1);
    expect(audit.find((event) => event['event'] === 'member-compact-failed')).toMatchObject({ objectChanged: true });
  });

  it('does not wake when protocol and clear failures leave the object uncheckable', async () => {
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      fault.armed = true;
      await arriveDuringCompact();
      throw new Error('protocol failed');
    });
    fault.mode = 'uncheckable';
    fault.remaining = 1;
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ error: 'compact_failed', objectChanged: false });
    expect(payload['message']).toEqual(expect.stringContaining('清标记失败，且无法核对对象'));
    expect(effects.wake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(1);
    expect((await events()).find((event) => event['event'] === 'member-compact-failed')).toMatchObject({ objectChanged: false });
  });
});
