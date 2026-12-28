import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as atomic from '../core/atomic.js';
import * as jsonl from '../core/jsonl.js';
import * as lock from '../core/lock.js';
import * as log from '../core/log.js';
import * as registry from '../core/registry.js';
import { appendMailbox, appendMailboxLocked, createMessage, readMailbox } from '../core/mailbox.js';
import { sessionFile, teamFile, wakeFile } from '../core/paths.js';
import { readTeam, writeTeam } from '../core/teamstate.js';
import { attemptWake } from './wake.js';
import { holdFirstMarkerWrite, lockTimeout, useWakeFixture } from '../test-setup/wake-attempt-fixture.js';

const ownershipReadFault = vi.hoisted(() => ({ path: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (ownershipReadFault.path !== '' && String(args[0]) === ownershipReadFault.path) {
        throw Object.assign(new Error('ownership read EIO'), { code: 'EIO' });
      }
      return actual.readFile(...args);
    },
  };
});

const paths = ['primary', 'retry'] as const;
const realCreateWakeNonce = registry.createWakeNonce;
afterEach(() => { ownershipReadFault.path = ''; });
type Path = typeof paths[number];
type Phase = 'before-signing' | 'after-signing' | 'during-stop' | 'final-preparation';

async function preparePath(path: Path): Promise<{ id: string; kills: number[] }> {
  const fixture = useWakeFixture();
  const id = await fixture.seedMessage();
  fixture.setSpawnLine(path === 'retry' ? 'Error: Session not found: sid-b' : 'host accepted');
  const kills: number[] = [];
  return { id, kills };
}

async function mutateAtPhase(path: Path, phase: Phase, mutate: () => void): Promise<void> {
  const realCreate = realCreateWakeNonce;
  if (phase === 'after-signing') {
    let calls = 0;
    vi.spyOn(registry, 'createWakeNonce').mockImplementation(async (...args) => {
      const created = await realCreate(...args);
      calls += 1;
      if (calls === (path === 'retry' ? 2 : 1)) mutate();
      return created;
    });
  } else if (phase === 'final-preparation' && path === 'retry') {
    const realRead = jsonl.readJsonl;
    let mutated = false;
    vi.spyOn(jsonl, 'readJsonl').mockImplementation(async (...args: Parameters<typeof realRead>) => {
      const result = await realRead(...args);
      if (!mutated && String(args[0]).endsWith('b.jsonl') && useWakeFixture().spawnCount() === 1) {
        mutated = true;
        mutate();
      }
      return result;
    });
  } else if (phase === 'final-preparation') {
    const realLog = log.logEngineEvent;
    let mutated = false;
    vi.spyOn(log, 'logEngineEvent').mockImplementation(async (...args) => {
      if (args[1].event === 'zcode-locate' && !mutated && useWakeFixture().spawnCount() === 0) {
        mutated = true;
        mutate();
      }
      return realLog(...args);
    });
  } else if (phase === 'before-signing') {
    if (path === 'primary') {
      const base = useWakeFixture().requestFor(await useWakeFixture().seedMessage(), { beforeNonceCreate: mutate });
      await useWakeFixture().run(base);
    } else {
      const realRead = jsonl.readJsonl;
      let mutated = false;
      vi.spyOn(jsonl, 'readJsonl').mockImplementation(async (...args: Parameters<typeof realRead>) => {
        const result = await realRead(...args);
        if (!mutated && String(args[0]).endsWith('b.jsonl') && useWakeFixture().spawnCount() === 1) {
          mutated = true;
          mutate();
        }
        return result;
      });
    }
  }
}

describe('wake attempt cross-stage matrix', () => {
  it.each(paths.flatMap((path) => [
    { path, change: 'removed' as const },
    { path, change: 'provisionAttemptId' as const },
  ]))('$path rejects a member changed to $change after signing', async ({ path, change }) => {
    const fixture = useWakeFixture();
    const { id } = await preparePath(path);
    await mutateAtPhase(path, 'after-signing', () => fixture.mutateMember(change));
    const result = await fixture.run(fixture.requestFor(id));
    if (path === 'retry') await fixture.waitForRetry();
    const evidence = await fixture.evidence();
    expect(evidence.tickets).toBe(path === 'retry' ? 2 : 1);
    expect(evidence.spawns, JSON.stringify(fixture.events())).toBe(path === 'retry' ? 1 : 0);
    expect(result.delivered).toBe(path === 'retry' ? 'wake' : 'mailbox');
  });

  it.each(paths.flatMap((path) => (['before-signing', 'after-signing', 'during-stop', 'final-preparation'] as const)
    .map((phase) => ({ path, phase }))))('$path does not start after removal at $phase', async ({ path, phase }) => {
    const fixture = useWakeFixture();
    const { id, kills } = await preparePath(path);
    if (phase === 'during-stop') await fixture.enableSteer();
    if (phase === 'before-signing' && path === 'retry') {
      const result = await fixture.run(fixture.requestFor(id, { failureSettledProbe: () => fixture.mutateMember('removed') }));
      expect(result.delivered).toBe('wake');
    } else if (phase === 'before-signing' && path === 'primary') {
      const result = await fixture.run(fixture.requestFor(id, { beforeNonceCreate: () => fixture.mutateMember('removed') }));
      expect(result.delivered).toBe('mailbox');
    } else {
      const request = fixture.requestFor(id);
      if (phase === 'during-stop') {
        request.reason = 'steer';
        let stops = 0;
        request.steer = { by: 'lead', kill: fixture.steerKill(kills), sleep: async () => {
          stops += 1;
          if (stops === (path === 'retry' ? 2 : 1)) await removeMemberLocked();
          else fixture.stopTarget();
        } };
      }
      await mutateAtPhase(path, phase, () => fixture.mutateMember('removed'));
      await fixture.run(request);
      if (path === 'retry') await fixture.waitForRetry();
    }
    const evidence = await fixture.evidence();
    expect(evidence.spawns, JSON.stringify(fixture.events())).toBe(path === 'retry' ? 1 : 0);
    expect(evidence.terminations, JSON.stringify(fixture.events())).toBe(phase === 'during-stop' ? (path === 'retry' ? 2 : 1) : 0);
    expect(evidence.tickets).toBe(phase === 'before-signing' ? (path === 'primary' ? 0 : 1) : path === 'retry' ? 2 : 1);
    expect(evidence.leases.after.every((value) => value === undefined)).toBe(true);
  });

  it.each(paths.flatMap((path) => (['after-signing', 'during-stop', 'final-preparation'] as const)
    .flatMap((phase) => (['withdrawn', 'read', 'discarded', 'changed'] as const).map((change) => ({ path, phase, change })))))(
    '$path does not forward a $change body at $phase', async ({ path, phase, change }) => {
      const fixture = useWakeFixture();
      const { id, kills } = await preparePath(path);
      if (phase === 'during-stop') await fixture.enableSteer();
      const request = fixture.requestFor(id);
      if (phase === 'during-stop') {
        request.reason = 'steer';
        let stops = 0;
        request.steer = { by: 'lead', kill: fixture.steerKill(kills), sleep: async () => {
          stops += 1;
          if (stops === (path === 'retry' ? 2 : 1)) {
            fixture.mutateMessage(id, change);
            fixture.stopTarget();
          } else fixture.stopTarget();
        } };
      }
      await mutateAtPhase(path, phase, () => fixture.mutateMessage(id, change));
      const result = await fixture.run(request);
      if (path === 'retry') await fixture.waitForRetry();
      const evidence = await fixture.evidence();
      expect(evidence.spawns, JSON.stringify(fixture.events())).toBe(path === 'retry' ? 1 : 0);
      expect(result.delivered).toBe(path === 'retry' ? 'wake' : 'mailbox');
      expect(fixture.events().some((event) => String(event['reason']).includes('message-not-deliverable'))).toBe(true);
    },
  );

  it.each(paths)('%s handles a compact marker added after signing before spawn', async (path) => {
    const fixture = useWakeFixture();
    const { id } = await preparePath(path);
    await mutateAtPhase(path, 'after-signing', () => fixture.addCompact());
    await fixture.run(fixture.requestFor(id));
    if (path === 'retry') await fixture.waitForRetry();
    expect((await fixture.evidence()).spawns).toBe(path === 'retry' ? 1 : 0);
  });

  it.each(paths)('%s keeps synchronous spawn failure inside the mailbox and compensates its ticket', async (path) => {
    const fixture = useWakeFixture();
    const { id } = await preparePath(path);
    const realSpawn = fixture.requestFor(id).spawn!;
    await fixture.run(fixture.requestFor(id, { spawn: (options) => {
      if (path === 'primary' || awaitSpawnCount(fixture) >= 1) {
        fixture.recordSpawnFailure();
        throw new Error('synchronous spawn failure');
      }
      return realSpawn(options);
    } }));
    if (path === 'retry') await fixture.waitForRetry();
    const evidence = await fixture.evidence();
    expect(evidence.spawns).toBe(path === 'retry' ? 2 : 1);
    if (path === 'primary') expect(evidence.leases.after.every((value) => value === undefined)).toBe(true);
    expect(fixture.events().some((event) => event['event'] === 'wake-failed' || event['event'] === 'wake-retry-failed')).toBe(true);
  });

  it.each(paths)('%s stops at registry lock timeout without destructive fallback', async (path) => {
    const fixture = useWakeFixture();
    const { id } = await preparePath(path);
    await fixture.enableSteer();
    const request = fixture.requestFor(id, { reason: 'steer',
      steer: { by: 'lead', kill: fixture.steerKill([]), sleep: async () => { fixture.stopTarget(); } },
      ...(path === 'retry' ? { failureSettledProbe: () => lockTimeout('registry') } : {}),
    });
    if (path === 'primary') lockTimeout('registry');
    const result = await fixture.run(request);
    if (path === 'retry') await fixture.waitForRetry();
    const evidence = await fixture.evidence();
    expect(evidence.spawns, JSON.stringify(fixture.events())).toBe(path === 'retry' ? 1 : 0);
    expect(evidence.terminations).toBe(path === 'retry' ? 1 : 0);
    expect(fixture.events().some((event) => String(event['reason']).includes('注册表锁竞争') || String(event['reason']).includes('签票锁竞争'))).toBe(true);
    expect(result.delivered).toBe(path === 'retry' ? 'wake' : 'mailbox');
  });

  it.each(paths)('%s preserves partial existing leases without signing another ticket', async (path) => {
    const fixture = useWakeFixture();
    const first = await fixture.seedMessage();
    const claimedAt = Date.now() - 1_000;
    const original = (await readMailbox(fixture.root, 'default', 'b')).find((entry) => entry.id === first)!;
    const second = createMessage('a', 'b', 'second dispatch');
    await appendMailbox(fixture.root, 'default', 'b', second);
    // Remove and reinsert the claimed envelope without touching the new envelope.
    const { withTeamLock } = await import('../core/lock.js');
    const { deleteMailboxMessagesLocked } = await import('../core/mailbox.js');
    await withTeamLock(fixture.root, 'default', async () => {
      await deleteMailboxMessagesLocked(fixture.root, 'default', 'b', [first]);
      await appendMailboxLocked(fixture.root, 'default', 'b', { ...original, deliveryClaimedAt: claimedAt });
    });
    const before = await fixture.evidence();
    const result = await fixture.run(fixture.requestFor(first, {
      reason: path === 'retry' ? 'dispatch-resume' : 'dispatch', receiptIds: [first, second.id],
      beforeNonceCreate: async () => {
        const { withTeamLock } = await import('../core/lock.js');
        const { deleteMailboxMessagesLocked } = await import('../core/mailbox.js');
        await withTeamLock(fixture.root, 'default', () => deleteMailboxMessagesLocked(fixture.root, 'default', 'b', [second.id]));
      },
    }));
    const after = await fixture.evidence();
    expect(result.delivered).toBe('mailbox');
    expect(after.tickets).toBe(before.tickets);
    expect(after.spawns).toBe(0);
    expect((await readMailbox(fixture.root, 'default', 'b')).find((entry) => entry.id === first)?.deliveryClaimedAt).toBe(claimedAt);
  });

  it('normal success signs, consumes and leaves a delivery receipt on both attempts', async () => {
    const fixture = useWakeFixture();
    const { id } = await preparePath('retry');
    await fixture.run(fixture.requestFor(id));
    await fixture.waitForRetry();
    const evidence = await fixture.evidence();
    expect(evidence.tickets).toBe(2);
    expect(evidence.spawns).toBe(2);
    expect(evidence.consumed).toBeGreaterThanOrEqual(1);
    expect(evidence.receipts).toBe(1);
    expect(evidence.lifecycle.some((entry) => entry.events.includes('wake-child-start'))).toBe(true);
  });

  it('does not append a retry lock-timeout exit to the successful primary lifecycle', async () => {
    const fixture = useWakeFixture();
    const { id } = await preparePath('retry');
    const realCreate = realCreateWakeNonce;
    let signings = 0;
    let rejected = false;
    const realLock = lock.withTeamLock;
    vi.spyOn(lock, 'withTeamLock').mockImplementation((...args) => {
      if (signings === 2 && !rejected) { rejected = true; return Promise.reject(new lock.LockBusyError('team:default')); }
      return realLock(...args);
    });
    vi.spyOn(registry, 'createWakeNonce').mockImplementation(async (...args) => {
      const created = await realCreate(...args);
      signings += 1;
      return created;
    });
    await fixture.run(fixture.requestFor(id));
    await fixture.waitForRetry();
    const evidence = await fixture.evidence();
    expect(evidence.tickets).toBe(2);
    expect(evidence.spawns).toBe(1);
    expect(evidence.lifecycle.every((entry) => !entry.events.includes('wake-child-exit'))).toBe(true);
  });

  it('a late primary failure cannot clear the successful retry lease', async () => {
    const fixture = useWakeFixture();
    const { id } = await preparePath('retry');
    const realSpawn = fixture.requestFor(id).spawn!;
    let primaryOptions: Parameters<NonNullable<typeof realSpawn>>[0] | undefined;
    await fixture.run(fixture.requestFor(id, { spawn: (options) => {
      const result = realSpawn(options);
      if (primaryOptions === undefined) primaryOptions = options;
      fixture.setSpawnLine('host accepted');
      fixture.clock.advance(10);
      return result;
    } }));
    await fixture.waitFor(() => fixture.events().some((event) => event['event'] === 'wake-retry'));
    primaryOptions?.onAsyncError?.(new Error('late primary failure'));
    await fixture.waitForRetry();
    const evidence = await fixture.evidence();
    expect(evidence.tickets).toBe(2);
    expect(evidence.spawns).toBe(2);
    expect(evidence.receipts).toBe(1);
  });

  it('an expired old operation cannot spawn after takeover by a different PID', async () => {
    const fixture = useWakeFixture();
    const firstId = await fixture.seedMessage();
    await fixture.enableSteer();
    const second = createMessage('a', 'b', 'second correction');
    await appendMailbox(fixture.root, 'default', 'b', second);
    fixture.setSpawnLine('Error: Session not found: sid-b');
    let releaseSleep!: () => void;
    let signalSleeping!: () => void;
    const sleeping = new Promise<void>((resolve) => { signalSleeping = resolve; });
    const held = new Promise<void>((resolve) => { releaseSleep = resolve; });
    const first = attemptWake(fixture.requestFor(firstId, {
      reason: 'steer', env: { XC_STEER_GRACE_MS: '31000' },
      steer: { by: 'lead', kill: fixture.steerKill([]), sleep: async () => { signalSleeping(); await held; fixture.stopTarget(); } },
    }));
    await sleeping;
    fixture.clock.advance(151_001);
    fixture.writeLiveSession();
    fixture.setSpawnLine('host accepted');
    const secondResult = await attemptWake(fixture.requestFor(second.id, { reason: 'steer', ticket: second.content,
      steer: { by: 'lead', kill: fixture.steerKill([]), sleep: async () => { fixture.stopTarget(); } } }));
    releaseSleep();
    const firstResult = await first;
    expect(secondResult.delivered).toBe('wake');
    expect(firstResult.delivered).toBe('mailbox');
    expect((await fixture.evidence()).spawns).toBe(1);
  });

  it('two concurrent steers produce one replacement startup with distinct target PIDs', async () => {
    const fixture = useWakeFixture();
    const firstId = await fixture.seedMessage();
    await fixture.enableSteer();
    const second = createMessage('a', 'b', 'second correction');
    await appendMailbox(fixture.root, 'default', 'b', second);
    let releaseSleep!: () => void;
    let signalSleeping!: () => void;
    const sleeping = new Promise<void>((resolve) => { signalSleeping = resolve; });
    const held = new Promise<void>((resolve) => { releaseSleep = resolve; });
    let clock = 0;
    fixture.setSpawnLine('Error: Session not found: sid-b');
    const first = attemptWake(fixture.requestFor(firstId, { reason: 'steer',
      env: { XC_STEER_GRACE_MS: '31000' }, steerNow: () => clock,
      steer: { by: 'lead', kill: fixture.steerKill([]), sleep: async () => { signalSleeping(); await held; clock += 31_001; fixture.stopTarget(); } } }));
    await sleeping;
    fixture.writeLiveSession();
    fixture.setSpawnLine('host accepted');
    const secondResult = await attemptWake(fixture.requestFor(second.id, { reason: 'steer', ticket: second.content,
      now: Date.now() + 31_000, steerNow: () => clock,
      steer: { by: 'lead', kill: fixture.steerKill([]), sleep: async () => { fixture.stopTarget(); } } }));
    releaseSleep();
    await first;
    expect(secondResult.delivered).toBe('mailbox');
    expect((await fixture.evidence()).spawns).toBe(1);
  });

  it('SessionStart cannot consume a prepared ticket during its first marker write', async () => {
    const fixture = useWakeFixture();
    const id = await fixture.seedMessage();
    await fixture.enableSteer();
    const marker = await holdFirstMarkerWrite();
    const waking = attemptWake(fixture.requestFor(id, { reason: 'steer',
      steer: { by: 'lead', kill: fixture.steerKill([]), sleep: async () => { fixture.stopTarget(); } } }));
    await marker.entered;
    const consuming = registry.consumeWakeTicketForSession(fixture.root, { sid: 'sid-b', teamId: 'default' });
    marker.release();
    const consumed = await consuming;
    expect(consumed).toBeUndefined();
    expect((await registry.readWakeNonce(fixture.root, marker.token()))?.used).toBeUndefined();
    expect((await waking).delivered).toBe('wake');
    expect((await fixture.evidence()).spawns).toBe(1);
  });

  it.each(paths.flatMap((path) => (['marker-eio', 'nonce-eio', 'nonce-shape'] as const)
    .map((fault) => ({ path, fault }))))('$path preserves the provable boundary for $fault', async ({ path, fault }) => {
    const fixture = useWakeFixture();
    const id = await fixture.seedMessage();
    await fixture.enableSteer();
    fixture.setSpawnLine(path === 'retry' ? 'Error: Session not found: sid-b' : 'host accepted');
    let pending: Awaited<ReturnType<typeof fixture.createPendingPreemption>> | undefined;
    let nonceExpiry: number | undefined;
    const installFault = async (): Promise<void> => {
      pending = await fixture.createPendingPreemption();
      nonceExpiry = (await registry.readWakeNonce(fixture.root, pending.token))?.steerPreemptionExpiresAt;
      if (fault === 'nonce-shape') writeFileSync(wakeFile(fixture.root, pending.token), 'null');
      else await failRead(fault === 'marker-eio' ? pending.file : wakeFile(fixture.root, pending.token));
    };
    if (path === 'primary') await installFault();
    const result = await fixture.run(fixture.requestFor(id, {
      reason: 'steer', steer: { by: 'lead', kill: fixture.steerKill([]), sleep: async () => { fixture.stopTarget(); } },
      ...(path === 'retry' ? { failureSettledProbe: () => { void installFault(); } } : {}),
    }));
    if (path === 'retry') await fixture.waitForRetry();
    expect(pending).toBeDefined();
    expect(result.delivered).toBe(path === 'retry' ? 'wake' : 'mailbox');
    expect((await fixture.evidence()).spawns).toBe(path === 'retry' ? 1 : 0);
    expect(readFileSync(pending!.file, 'utf8')).toContain('"to":"b"');
    if (fault === 'nonce-shape') expect(readFileSync(wakeFile(fixture.root, pending!.token), 'utf8')).toBe('null');
    else expect(JSON.parse(readFileSync(wakeFile(fixture.root, pending!.token), 'utf8'))).toMatchObject({ steerPreemptionExpiresAt: nonceExpiry });
  });

  it.each(paths)('%s records an uncertain boundary when both ownership reads fail', (path) => {
    const fixture = useWakeFixture();
    expect(fixture.preemptionDecision({ path, marker: { kind: 'error' }, nonce: { kind: 'error' }, now: Date.now() })).toBe('uncertain');
  });

  it('a corrupt marker held by another member survives an unrelated scan', async () => {
    const fixture = useWakeFixture();
    const id = await fixture.seedMessage();
    const pending = await fixture.createPendingPreemption();
    writeFileSync(pending.file, 'null');
    const team = (await readTeam(fixture.root, 'default'))!;
    team.members.push({ key: 'c', sessionId: 'sid-c', role: 'worker', joinedAt: Date.now(), lastSeen: Date.now() });
    await writeTeam(fixture.root, team);
    const other = createMessage('a', 'c', 'unrelated work');
    await appendMailbox(fixture.root, 'default', 'c', other);
    const result = await fixture.run(fixture.requestFor(other.id, { toAgentKey: 'c', toSessionId: 'sid-c', ticket: other.content }));
    expect(result.delivered, JSON.stringify({ result, events: fixture.events() })).toBe('wake');
    expect(readFileSync(pending.file, 'utf8')).toBe('null');
    expect(id).not.toBe(other.id);
  });
});

async function failRead(file: string): Promise<void> {
  ownershipReadFault.path = file;
}

async function removeMemberLocked(): Promise<void> {
  const fixture = useWakeFixture();
  await lock.withTeamLock(fixture.root, 'default', async () => {
    const team = (await readTeam(fixture.root, 'default'))!;
    team.members.find((member) => member.key === 'b')!.state = 'removed';
    await writeTeam(fixture.root, team);
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  fixture.stopTarget();
}

function awaitSpawnCount(fixture: ReturnType<typeof useWakeFixture>): number {
  return fixture.events().filter((event) => event['event'] === 'wake-child-start').length;
}
