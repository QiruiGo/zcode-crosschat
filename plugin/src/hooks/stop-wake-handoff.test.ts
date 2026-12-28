import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { writeNames, writeSession, writeSessionWitness } from '../core/registry.js';
import * as lock from '../core/lock.js';
import * as shared from './shared.js';
import type { SpawnResumeOptions } from '../engine/resume-cli.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('Stop/wake handoff', () => {
  it('wake after mailbox read but before idle is rechecked after Stop releases the turn lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xc-stop-wake-race-'));
    roots.push(root);
    const readDone = deferred();
    const resumeStop = deferred();
    const wakeWaiting = deferred();
    const state = newTeamState({ teamId: 'default', founderKey: 'lead', now: 1,
      founder: { key: 'lead', sessionId: 'sid', role: 'peer', joinedAt: 1, lastSeen: 1 } });
    await writeTeam(root, state);
    await writeNames(root, { lead: { sessionId: 'sid', role: 'peer', registeredAt: 1 } });
    await writeSession(root, { sessionId: 'sid', cwd: root, startedAt: 1, lastSeen: 1,
      liveness: 'running', livenessTs: Date.now() });
    const message = createMessage('alice', 'lead', 'ordinary chat');
    await appendMailbox(root, 'default', 'lead', message);

    const actualCollect = shared.collectBoundUnread;
    let inputSessionId: string | undefined;
    vi.spyOn(shared, 'readStdinPayload').mockImplementation(() => inputSessionId === undefined ? undefined : ({
      raw: { session_id: inputSessionId },
      str: () => inputSessionId,
    }));
    vi.spyOn(shared, 'resolveHookContext').mockReturnValue({ workspace: root, stateRoot: root, sessionId: undefined, event: 'Stop' });
    vi.spyOn(shared, 'collectBoundUnread').mockImplementation(async (...args) => {
      const collection = await actualCollect(...args);
      readDone.resolve();
      await resumeStop.promise;
      return collection;
    });
    const actualFileLock = lock.withFileLock;
    vi.spyOn(lock, 'withFileLock').mockImplementation(((
      rootArg: string, name: string, fn: () => Promise<unknown>, options?: import('../core/lock.js').FileLockOptions,
    ) => {
      if (name.startsWith('turn-')) wakeWaiting.resolve();
      return actualFileLock(rootArg, name, fn, options);
    }) as typeof lock.withFileLock);

    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
      const callback = args.find((arg) => typeof arg === 'function') as ((error?: Error | null) => void) | undefined;
      if (callback !== undefined) queueMicrotask(() => callback());
      return true;
    });
    const { runStopHook } = await import('./stop.js');
    const { attemptWake } = await import('../engine/wake.js');
    vi.mocked(shared.resolveHookContext).mockReturnValue({ workspace: root, stateRoot: root, sessionId: 'sid', event: 'Stop' });
    inputSessionId = 'sid';
    const stopping = runStopHook();
    await readDone.promise;
    const captured: SpawnResumeOptions[] = [];
    const waking = attemptWake({ stateRoot: root, teamId: 'default', toAgentKey: 'lead', toSessionId: 'sid', workspace: root,
      reason: 'message', receiptIds: [message.id], ticket: message.content, env: { XC_WAKE_ENABLED: 'true' },
      capacitySample: { sampledAt: Date.now(), totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3,
        watermark: 0.5, steadyTreeBytes: 1024 ** 3, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null },
      spawn: (opts) => { captured.push(opts); return { pid: 123, logFile: opts.logFile }; } });
    const handoff = await Promise.race([wakeWaiting.promise.then(() => 'waiting'), waking.then((result) => result.delivered)]);
    expect(handoff).toBe('waiting');
    resumeStop.resolve();
    await Promise.all([stopping, waking]);
    expect(captured).toHaveLength(1);
    expect(stdout).not.toHaveBeenCalledWith(expect.stringContaining('"decision":"block"'));
  });

  it('Stop lock timeout defers wake and the next idle watchdog round resumes all deferred must-process mail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xc-stop-wake-timeout-'));
    roots.push(root);
    const readDone = deferred();
    const resumeStop = deferred();
    const now = Date.now();
    const state = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid', role: 'peer', joinedAt: now, lastSeen: now } });
    await writeTeam(root, state);
    await writeNames(root, { lead: { sessionId: 'sid', role: 'peer', registeredAt: now } });
    await writeSession(root, { sessionId: 'sid', cwd: root, startedAt: now, lastSeen: now,
      liveness: 'running', livenessTs: now });
    const message = createMessage('alice', 'lead', JSON.stringify({ type: 'lead-transfer', teamId: 'default' }));
    await appendMailbox(root, 'default', 'lead', message);

    const actualCollect = shared.collectBoundUnread;
    vi.spyOn(shared, 'readStdinPayload').mockReturnValue({
      raw: { session_id: 'sid' },
      str: () => 'sid',
    });
    vi.spyOn(shared, 'resolveHookContext').mockReturnValue({ workspace: root, stateRoot: root, sessionId: 'sid', event: 'Stop' });
    vi.spyOn(shared, 'collectBoundUnread').mockImplementation(async (...args) => {
      const collection = await actualCollect(...args);
      readDone.resolve();
      await resumeStop.promise;
      return collection;
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
      const callback = args.find((arg) => typeof arg === 'function') as ((error?: Error | null) => void) | undefined;
      if (callback !== undefined) queueMicrotask(() => callback());
      return true;
    });
    const { runStopHook } = await import('./stop.js');
    const { attemptWake } = await import('../engine/wake.js');
    const stopping = runStopHook();
    await readDone.promise;
    const captured: SpawnResumeOptions[] = [];
    const waking = attemptWake({ stateRoot: root, teamId: 'default', toAgentKey: 'lead', toSessionId: 'sid', workspace: root,
      reason: 'message', receiptIds: [message.id], ticket: message.content, turnLockWaitMs: 30,
      env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      capacitySample: { sampledAt: Date.now(), totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3,
        watermark: 0.5, steadyTreeBytes: 1024 ** 3, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null },
      spawn: (opts) => { captured.push(opts); return { pid: 123, logFile: opts.logFile }; } });
    const deferredWake = await waking;
    expect(deferredWake.delivered).toBe('mailbox');
    expect(captured).toHaveLength(0);
    expect((await readMailbox(root, 'default', 'lead')).find((entry) => entry.id === message.id)?.wakeDeferred)
      .toBe('recipient-turn-running');
    resumeStop.resolve();
    await stopping;

    // The host later becomes idle; the deferred urgent message remains unread.
    await writeSession(root, { sessionId: 'sid', cwd: root, startedAt: now, lastSeen: Date.now(),
      pid: process.pid, liveness: 'idle', livenessTs: Date.now(), lastEventTs: Date.now() });
    await writeSessionWitness(root, 'sid', 'idle', Date.now());
    const { sweepMembersOnce } = await import('../engine/watchdog.js');
    const summary = await sweepMembersOnce({ stateRoot: root, workspace: root,
      env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      capacitySample: { sampledAt: Date.now(), totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3,
        watermark: 0.5, steadyTreeBytes: 1024 ** 3, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null },
      spawn: (opts) => { captured.push(opts); return { pid: 124, logFile: opts.logFile }; } });
    expect(summary.dispatchResumed).toContainEqual(expect.objectContaining({ key: 'lead', messageIds: [message.id] }));
    expect(captured).toHaveLength(1);
  });
});
