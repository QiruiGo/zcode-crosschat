import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { payloadOf } from './protocol.js';
import { identityStore } from './identity.js';
import { appendMailbox, appendMailboxLocked, readMailbox } from '../core/mailbox.js';
import { readJsonl } from '../core/jsonl.js';
import { LockBusyError } from '../core/lock.js';
import { engineLogFile } from '../core/paths.js';
import { writeSession } from '../core/registry.js';
import { readTeam, writeTeam } from '../core/teamstate.js';
import type { TeamState } from '../core/types.js';
import type { ToolDeps } from './core.js';

const effects = vi.hoisted(() => ({ compact: vi.fn(), wake: vi.fn() }));
const auditFault = vi.hoisted(() => ({ failPending: false, failed: false }));
vi.mock('../core/jsonl.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/jsonl.js')>();
  return {
    ...actual,
    appendJsonl: async (...args: Parameters<typeof actual.appendJsonl>) => {
      if (auditFault.failPending && args[1].some((line) => line.includes('"event":"member-compact-resume-pending"'))) {
        auditFault.failPending = false;
        auditFault.failed = true;
        throw new Error('injected pending audit write failure');
      }
      return actual.appendJsonl(...args);
    },
  };
});
const fault = vi.hoisted(() => ({
  mode: 'none' as 'none' | 'write' | 'lock' | 'uncheckable', remaining: 0, armed: false, failClearRead: 0,
  replaceBeforeRetry: false, retryReadCount: 0, observePreClear: false, pendingAtClear: [] as Array<Record<string, unknown>>,
  failMark: false, commitMark: false, failPreMarkRead: false,
}));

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
    readTeamObservation: async (...args: Parameters<typeof actual.readTeam>) => {
      const read = async (): Promise<TeamState | undefined> => actual.readTeam(...args);
      if (fault.failPreMarkRead) {
        fault.failPreMarkRead = false;
        await appendMailboxLocked(args[0], args[1], 'member', {
          id: 'probe-arrival', from: 'lead', to: 'member', content: 'arrived after baseline', ts: Date.now(),
        });
        throw new Error('injected pre-mark board read failure');
      }
      if (fault.armed && fault.failClearRead > 0 && --fault.failClearRead === 0) {
        throw new LockBusyError('injected-clear-lock');
      }
      if (fault.armed && fault.mode === 'uncheckable' && fault.remaining === 0) {
        throw new Error('injected board read failure');
      }
      if (fault.replaceBeforeRetry && fault.armed && fault.remaining === 0) {
        fault.retryReadCount++;
        if (fault.retryReadCount === 2) {
          fault.replaceBeforeRetry = false;
          const current = await read();
          const row = current?.members.find((entry) => entry.key === 'member');
          if (current !== undefined && row !== undefined) {
            row.compactOperationId = 'another-operation';
            row.compactInProgressAt = Date.now();
            await actual.writeTeam(args[0], current);
          }
          return { state: current };
        }
      }
      return { state: await read() };
    },
    writeTeam: async (...args: Parameters<typeof actual.writeTeam>) => {
      if (fault.failMark) {
        const disk = await actual.readTeam(args[0], args[1].teamId);
        const row = args[1].members.find((entry) => entry.key === 'member');
        if (!disk?.members.some((entry) => entry.key === 'member' && entry.compactInProgressAt !== undefined)
          && row?.compactInProgressAt !== undefined) {
          fault.failMark = false;
          if (fault.commitMark) {
            fault.commitMark = false;
            await actual.writeTeam(args[0], args[1]);
          }
          await appendMailboxLocked(args[0], args[1].teamId, 'member', {
            id: 'after-baseline', from: 'lead', to: 'member', content: 'arrived before mark', ts: Date.now(),
          });
          throw new Error('injected mark write failure');
        }
      }
      if (fault.observePreClear) {
        const disk = await actual.readTeam(args[0], args[1].teamId);
        const next = args[1].members.find((row) => row.key === 'member');
        if (disk?.members.some((row) => row.key === 'member' && row.compactInProgressAt !== undefined)
          && next?.compactInProgressAt === undefined) {
          fault.pendingAtClear = await readJsonl<Record<string, unknown>>(engineLogFile(args[0]), (value): value is Record<string, unknown> =>
            typeof value === 'object' && value !== null && !Array.isArray(value));
        }
      }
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
  fault.failClearRead = 0;
  fault.replaceBeforeRetry = false;
  fault.retryReadCount = 0;
  fault.observePreClear = false;
  fault.pendingAtClear = [];
  fault.failMark = false;
  fault.commitMark = false;
  fault.failPreMarkRead = false;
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
  auditFault.failPending = false;
  auditFault.failed = false;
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
  return { result, payload: payloadOf(result) as Record<string, unknown> };
}

describe('compact failure clear object recheck', () => {
  it('does not wake or invent recovery when the board read fails before marking', async () => {
    const checkpoints = await import('../core/checkpoint.js');
    const spy = vi.spyOn(checkpoints, 'listCheckpoints').mockImplementationOnce(async (...args) => {
      const result = await checkpoints.listCheckpoints(...args);
      fault.failPreMarkRead = true;
      return result;
    });
    const { result, payload } = await runCompact();
    spy.mockRestore();
    expect(result.isError).toBe(true);
    expect(payload).not.toHaveProperty('catchUpWake');
    expect(payload).toMatchObject({
      error: 'compact_failed', detail: 'injected pre-mark board read failure', markSubmission: 'not-started',
    });
    expect(effects.compact).not.toHaveBeenCalled();
    expect(effects.wake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(1);
    const audit = await events();
    expect(audit.some((event) => event['event'] === 'member-compact-resume-pending')).toBe(false);
    expect(audit.some((event) => event['event'] === 'member-compact-resume-finished')).toBe(false);
    expect(audit.filter((event) => event['event'] === 'member-compact-failed')).toEqual([
      expect.objectContaining({ error: 'injected pre-mark board read failure', markSubmission: 'not-started' }),
    ]);
  });

  it('does not enter compaction, wake, or invent recovery when the initial mark write fails', async () => {
    fault.failMark = true;
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ error: 'compact_failed', detail: 'injected mark write failure', objectChanged: false });
    expect(payload).not.toHaveProperty('catchUpWake');
    expect(effects.compact).not.toHaveBeenCalled();
    expect(effects.wake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(1);
    const audit = await events();
    expect(audit.filter((event) => event['event'] === 'member-compact-resume-pending')).toHaveLength(0);
    expect(audit.filter((event) => event['event'] === 'member-compact-resume-finished')).toHaveLength(0);
    expect(audit.filter((event) => event['event'] === 'member-compact-failed')).toEqual([
      expect.objectContaining({ error: 'injected mark write failure', objectChanged: false }),
    ]);
    expect((await readTeam(stateRoot, 'default'))!.members.find((row) => row.key === 'member')!.compactInProgressAt).toBeUndefined();
  });

  it('verifies and clears only its own mark when submission fails after the write', async () => {
    fault.failMark = true;
    fault.commitMark = true;
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      error: 'compact_failed', detail: 'injected mark write failure', markSubmission: 'unknown', markCheck: 'marked',
    });
    expect(payload).not.toHaveProperty('catchUpWake');
    expect(effects.compact).not.toHaveBeenCalled();
    expect(effects.wake).not.toHaveBeenCalled();
    const audit = await events();
    expect(audit.some((event) => event['event'] === 'member-compact-resume-finished')).toBe(false);
    expect(audit.find((event) => event['event'] === 'member-compact-failed')).toMatchObject({ markCheck: 'marked' });
    expect((await readTeam(stateRoot, 'default'))!.members.find((row) => row.key === 'member')!.compactOperationId).toBeUndefined();
  });

  it('retains a one-time pending audit failure after later audit writes succeed', async () => {
    await seedCheckpoint();
    effects.compact.mockResolvedValue({ preCompactTokenCount: 10, postCompactTokenCount: 5 });
    auditFault.failPending = true;
    const { result, payload } = await runCompact();
    expect(auditFault.failed).toBe(true);
    expect(result.isError).toBeFalsy();
    expect(payload['warnings']).toEqual([expect.stringContaining('补醒义务未能写入审计')]);
    const logged = await events();
    expect(logged.some((event) => event['event'] === 'member-compact-resume-pending')).toBe(false);
    expect(logged.find((event) => event['event'] === 'member-compact-resume-finished')?.['warning'])
      .toEqual(expect.stringContaining('补醒义务未能写入审计'));
    expect(logged.some((event) => event['event'] === 'member-compacted')).toBe(true);
  });

  it('freezes the pre-checkpoint supply identity before taking the mark', async () => {
    await seedCheckpoint();
    let injected = false;
    const originalList = await import('../core/checkpoint.js');
    const spy = vi.spyOn(originalList, 'listCheckpoints').mockImplementationOnce(async (...args) => {
      const result = await originalList.listCheckpoints(...args);
      const current = (await readTeam(stateRoot, 'default'))!;
      const row = current.members.find((entry) => entry.key === 'member')!;
      row.provisionedAt = Date.now() + 1000;
      row.provisionAttemptId = 'next-supply';
      await writeTeam(stateRoot, current);
      injected = true;
      return result;
    });
    const { result } = await callToolWithWire(lead, 'xc_team', { action: 'compact', name: 'member' });
    const payload = payloadOf(result);
    spy.mockRestore();
    expect(injected).toBe(true);
    expect(result.isError, JSON.stringify(result)).toBe(true);
    expect(payload['error']).toBe('compact_target_changed');
    expect(payload['message']).toEqual(expect.stringContaining('write a fresh checkpoint for the current supply and retry'));
    expect(payload['message']).not.toEqual(expect.stringContaining('changed session'));
    expect(effects.compact).not.toHaveBeenCalled();
  });
  it('conditionally clears its failed mark before a real catch-up wake', async () => {
    const actualWake = await vi.importActual<typeof import('../engine/wake.js')>('../engine/wake.js');
    await seedCheckpoint();
    let arrivalId = '';
    effects.compact.mockImplementation(async () => {
      fault.armed = true;
      arrivalId = await arriveDuringCompact();
      throw new Error('protocol failed');
    });
    fault.mode = 'write';
    fault.remaining = 1;
    const spawned: string[] = [];
    effects.wake.mockImplementation((request) => actualWake.attemptWake({
      ...request,
      env: { ...request.env, XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      cfg: { zcodeExe: 'fixture-host', zcodeCjs: 'fixture-host.cjs' },
      spawn: (options) => {
        spawned.push(options.sessionId);
        return (async () => {
          await mkdir(dirname(options.logFile), { recursive: true });
          await writeFile(options.logFile, 'host accepted\n');
          return { pid: 4242, logFile: options.logFile };
        })();
      },
    }));
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ error: 'compact_failed', objectChanged: false });
    expect(spawned).toEqual(['sid-member']);
    expect(effects.wake).toHaveBeenCalledWith(expect.objectContaining({ reason: 'compact-resume', receiptIds: [arrivalId] }));
    expect((await readTeam(stateRoot, 'default'))!.members.find((row) => row.key === 'member')!.compactInProgressAt).toBeUndefined();
  });

  it('keeps a pure completion status available through compact state without a notice write', async () => {
    await seedCheckpoint();
    effects.compact.mockResolvedValue({ preCompactTokenCount: 10, postCompactTokenCount: 5 });
    const { result, payload } = await runCompact();
    expect(result.isError).toBeFalsy();
    expect(payload).toMatchObject({ compactOperationId: expect.any(String), noticeDelivery: 'pull' });
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(0);
  });

  it('does not turn a successful wake note into a warning', async () => {
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      await arriveDuringCompact();
      return { preCompactTokenCount: 10, postCompactTokenCount: 5 };
    });
    effects.wake.mockResolvedValue({ delivered: 'wake', startConfirmed: true, note: 'host accepted' });
    const { result, payload } = await runCompact();
    expect(result.isError).toBeFalsy();
    expect(payload['catchUpWake']).toMatchObject({ delivered: 'wake', messageIds: ['during'] });
    expect(payload['catchUpWake']).not.toHaveProperty('warning');
    expect(payload['warnings']).toEqual(['Catch-up wake (wake) sent for 1 message(s) that arrived during the compact window (scene compact-resume).']);
  });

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
    expect((await readTeam(stateRoot, 'default'))!.members.find((row) => row.key === 'member')!.compactInProgressAt).toBeUndefined();
  });

  it('does not wake a same-name replacement after protocol and clear failures', async () => {
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      fault.armed = true;
      await arriveDuringCompact();
      const current = (await readTeam(stateRoot, 'default'))!;
      current.members.find((row) => row.key === 'member')!.sessionId = 'sid-replacement';
      await writeTeam(stateRoot, current);
      // The clear path reads through readTeamObservation; fail that read directly.
      fault.failClearRead = 1;
      throw new Error('protocol failed');
    });
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ error: 'compact_failed', objectChanged: true });
    expect(payload['message'], JSON.stringify(payload)).toEqual(expect.stringContaining('清标记失败'));
    expect(payload['message']).not.toEqual(expect.stringContaining('核对确认对象未变'));
    expect(effects.wake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, 'default', 'member')).toHaveLength(1);
    const audit = await events();
    expect(audit.filter((event) => event['event'] === 'member-compact-flag-clear-failed')).toHaveLength(1);
    expect(audit.find((event) => event['event'] === 'member-compact-failed')).toMatchObject({ objectChanged: true });
  });

  it.each(['success', 'failure'] as const)('wires the frozen target through xc_team resume on the %s path', async (outcome) => {
    const actualWake = await vi.importActual<typeof import('../engine/wake.js')>('../engine/wake.js');
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      await arriveDuringCompact();
      if (outcome === 'failure') throw new Error('protocol failed');
      return { preCompactTokenCount: 10, postCompactTokenCount: 5 };
    });
    const spawned: string[] = [];
    effects.wake.mockImplementation(async (request) => {
      expect(request.compactTarget).toMatchObject({ key: 'member', sessionId: 'sid-member', joinedAt: 1 });
      const current = (await readTeam(stateRoot, 'default'))!;
      current.members.find((row) => row.key === 'member')!.provisionAttemptId = 'replacement-supply';
      await writeTeam(stateRoot, current);
      return actualWake.attemptWake({
        ...request,
        env: { ...request.env, XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
        cfg: { zcodeExe: 'fixture-host', zcodeCjs: 'fixture-host.cjs' },
        spawn: (options) => {
          spawned.push(options.sessionId);
          return (async () => {
            await mkdir(dirname(options.logFile), { recursive: true });
            await writeFile(options.logFile, 'host accepted\n');
            return { pid: 4242, logFile: options.logFile };
          })();
        },
      });
    });
    const { result, payload } = await runCompact();
    expect(Boolean(result.isError)).toBe(outcome === 'failure');
    expect(spawned).toHaveLength(0);
    expect(payload['catchUpWake']).toMatchObject({ delivered: 'mailbox', messageIds: ['during'] });
    expect((await events()).some((event) => event['event'] === 'wake-skipped' && event['reason'] === 'compact-target-changed')).toBe(true);
  });

  it('does not clear another operation mark and discloses mailbox-only recovery', async () => {
    const actualWake = await vi.importActual<typeof import('../engine/wake.js')>('../engine/wake.js');
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      fault.armed = true;
      await arriveDuringCompact();
      throw new Error('protocol failed');
    });
    fault.mode = 'write';
    fault.remaining = 1;
    fault.replaceBeforeRetry = true;
    effects.wake.mockImplementation((request) => actualWake.attemptWake({
      ...request, env: { ...request.env, XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      cfg: { zcodeExe: 'fixture-host', zcodeCjs: 'fixture-host.cjs' },
      spawn: () => { throw new Error('must not spawn behind another operation mark'); },
    }));
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ error: 'compact_failed', objectChanged: false });
    expect(payload['catchUpWake']).toMatchObject({ delivered: 'mailbox', messageIds: ['during'] });
    expect(payload['message']).toEqual(expect.stringContaining('补醒未发起'));
    expect(payload['message']).toEqual(expect.stringContaining('本次残留压缩标记未解除'));
    expect(payload['message']).toEqual(expect.stringContaining('消息保留在邮箱'));
    expect((await readTeam(stateRoot, 'default'))!.members.find((row) => row.key === 'member')!.compactOperationId).toBe('another-operation');
  });

  it('discloses mailbox-only recovery when the residual mark cannot be cleared again', async () => {
    const actualWake = await vi.importActual<typeof import('../engine/wake.js')>('../engine/wake.js');
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      fault.armed = true;
      await arriveDuringCompact();
      throw new Error('protocol failed');
    });
    fault.mode = 'write';
    fault.remaining = 2;
    effects.wake.mockImplementation((request) => actualWake.attemptWake({
      ...request, env: { ...request.env, XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      cfg: { zcodeExe: 'fixture-host', zcodeCjs: 'fixture-host.cjs' },
      spawn: () => { throw new Error('must not spawn behind a residual mark'); },
    }));
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload['catchUpWake']).toMatchObject({ delivered: 'mailbox', messageIds: ['during'] });
    expect(payload['message']).toEqual(expect.stringContaining('本次残留标记未能解除'));
    expect(payload['message']).toEqual(expect.stringContaining('消息保留在邮箱'));
  });

  it('persists exactly one pending record before mark clearing', async () => {
    await seedCheckpoint();
    fault.observePreClear = true;
    effects.compact.mockImplementation(async () => {
      await arriveDuringCompact();
      return { preCompactTokenCount: 10, postCompactTokenCount: 5 };
    });
    effects.wake.mockImplementation(async () => {
      throw new Error('host startup interrupted');
    });
    const { result, payload } = await runCompact();
    expect(result.isError).toBeFalsy();
    expect(payload['warnings']).toEqual([expect.stringContaining('host startup interrupted')]);
    const pendingAtClear = fault.pendingAtClear.filter((event) => event['event'] === 'member-compact-resume-pending');
    expect(pendingAtClear).toHaveLength(1);
    expect(pendingAtClear[0]).toMatchObject({
      compactOperationId: payload['compactOperationId'], sessionId: 'sid-member',
      messageIds: ['during'], baselineUnreadIds: [],
    });
    const audit = await events();
    expect(audit.filter((event) => event['event'] === 'member-compact-resume-pending')).toHaveLength(1);
    expect(audit.find((event) => event['event'] === 'member-compact-resume-finished')).toMatchObject({ delivered: 'mailbox', wakeAttempted: true });
  });

  it('retries residual mark clearing with no window mail and reports the cleared state', async () => {
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      fault.armed = true;
      return { preCompactTokenCount: 10, postCompactTokenCount: 5 };
    });
    fault.mode = 'write';
    fault.remaining = 1;
    const { result, payload } = await runCompact();
    expect(result.isError).toBeFalsy();
    expect(effects.wake).not.toHaveBeenCalled();
    expect(payload['catchUpWake']).toMatchObject({ messageIds: [], delivered: 'mailbox', residualMarkClear: 'cleared' });
    expect(payload['warnings']).toEqual([expect.stringContaining('本次残留标记已解除')]);
    expect(String(result.content[0]?.text)).toContain('本次残留标记已解除');
    expect(String(result.content[0]?.text)).not.toContain('补醒前已条件化重试解除本次标记，未发起补醒');
    const row = (await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!;
    expect(row.compactInProgressAt).toBeUndefined();
    expect(row.compactOperationId).toBeUndefined();
    const audit = await events();
    expect(audit.filter((event) => event['event'] === 'member-compact-resume-pending')).toHaveLength(1);
    expect(audit.find((event) => event['event'] === 'member-compact-resume-finished')).toMatchObject({
      messageIds: [], wakeAttempted: false, residualMarkClear: 'cleared',
    });
  });

  it('preserves a same-session replacement supply mark after a failed clear', async () => {
    await seedCheckpoint();
    effects.compact.mockImplementation(async () => {
      await arriveDuringCompact();
      const current = (await readTeam(stateRoot, 'default'))!;
      const row = current.members.find((entry) => entry.key === 'member')!;
      row.provisionAttemptId = 'replacement-supply';
      row.compactOperationId = 'replacement-operation';
      row.compactInProgressAt = Date.now();
      await writeTeam(stateRoot, current);
      fault.armed = true;
      throw new Error('protocol failed');
    });
    fault.mode = 'write';
    fault.remaining = 1;
    const { result, payload } = await runCompact();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ error: 'compact_failed', objectChanged: true });
    expect(effects.wake).not.toHaveBeenCalled();
    const row = (await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'member')!;
    expect(row.compactOperationId).toBe('replacement-operation');
    expect(row.compactInProgressAt).toBeTypeOf('number');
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
