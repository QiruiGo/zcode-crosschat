import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as atomic from '../core/atomic.js';
import * as jsonl from '../core/jsonl.js';
import * as lock from '../core/lock.js';
import * as log from '../core/log.js';
import * as registry from '../core/registry.js';
import * as mailbox from '../core/mailbox.js';
import { appendMailbox, appendMailboxLocked, createMessage, readMailbox } from '../core/mailbox.js';
import { sessionFile, teamFile, wakeDir, wakeFile } from '../core/paths.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import type { StoredWakeNonce } from '../core/registry.js';
import { attemptWake, wakeNonceDigest } from './wake.js';
import { holdFirstMarkerWrite, lockTimeout, useWakeFixture } from '../test-setup/wake-attempt-fixture.js';

const ownershipReadFault = vi.hoisted(() => ({ paths: [] as string[] }));
const directoryReadFault = vi.hoisted(() => ({ path: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      if (directoryReadFault.path !== '' && String(args[0]) === directoryReadFault.path) {
        throw Object.assign(new Error('wake directory EIO'), { code: 'EIO' });
      }
      return actual.readdir(...args);
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (ownershipReadFault.paths.includes(String(args[0]))) {
        throw Object.assign(new Error('ownership read EIO'), { code: 'EIO' });
      }
      return actual.readFile(...args);
    },
  };
});

const paths = ['primary', 'retry'] as const;
const realCreateWakeNonce = registry.createWakeNonce;
afterEach(() => { ownershipReadFault.paths = []; directoryReadFault.path = ''; });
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

  it.each(['dispatch', 'steer'] as const)('%s rejects a same-session supply change before signing', async (reason) => {
    const fixture = useWakeFixture();
    const { id } = await preparePath('primary');
    if (reason === 'steer') await fixture.enableSteer();
    const result = await fixture.run(fixture.requestFor(id, { reason,
      beforeNonceCreate: () => fixture.mutateMember('provisionAttemptId'),
      ...(reason === 'steer' ? { steer: { by: 'lead', kill: fixture.steerKill([]), sleep: async () => { fixture.stopTarget(); } } } : {}),
    }));
    const evidence = await fixture.evidence();
    expect(result.delivered).toBe('mailbox');
    expect(evidence.spawns).toBe(0);
    expect(evidence.tickets).toBe(0);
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
      if (path === 'retry' && phase === 'during-stop') {
        await fixture.waitFor(async () => (await fixture.evidence()).leases.after.every((value) => value === undefined));
      }
    }
    const evidence = await fixture.evidence();
    expect(evidence.spawns, JSON.stringify(fixture.events())).toBe(path === 'retry' ? 1 : 0);
    expect(evidence.terminations, JSON.stringify(fixture.events())).toBe(phase === 'during-stop' ? (path === 'retry' ? 2 : 1) : 0);
    expect(evidence.tickets).toBe(phase === 'before-signing' ? (path === 'primary' ? 0 : 1) : path === 'retry' ? 2 : 1);
    if (phase === 'before-signing' && path === 'primary') {
      // No claim occurred before this skip, so the production entry stamp remains untouched.
      expect(evidence.leases.after).toEqual([expect.any(Number)]);
    } else {
      expect(evidence.leases.after.every((value) => value === undefined)).toBe(true);
    }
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
    const claimedAt = Date.now() - 61_000;
    const original = (await readMailbox(fixture.root, 'default', 'b')).find((entry) => entry.id === first)!;
    const second = createMessage('a', 'b', 'message body');
    await appendMailbox(fixture.root, 'default', 'b', second);
    // Remove and reinsert the claimed envelope without touching the new envelope.
    const { withTeamLock } = await import('../core/lock.js');
    const { deleteMailboxMessagesLocked } = await import('../core/mailbox.js');
    await withTeamLock(fixture.root, 'default', async () => {
      await deleteMailboxMessagesLocked(fixture.root, 'default', 'b', [first]);
      await appendMailboxLocked(fixture.root, 'default', 'b', { ...original, deliveryClaimedAt: claimedAt, deliveryClaimOwner: 'previous-owner' });
    });
    const before = await fixture.evidence();
    if (path === 'primary') {
      const result = await fixture.run(fixture.requestFor(first, {
        reason: 'dispatch', receiptIds: [first, second.id],
        beforeNonceCreate: async () => {
          await withTeamLock(fixture.root, 'default', () => deleteMailboxMessagesLocked(fixture.root, 'default', 'b', [second.id]));
        },
      }));
      const after = await fixture.evidence();
      expect(result.delivered).toBe('mailbox');
      expect(after.tickets).toBe(before.tickets);
      expect(after.spawns).toBe(0);
    } else {
      fixture.setSpawnLine('Error: Session not found: sid-b');
      const realClaim = mailbox.claimMailboxDelivery;
      let claims = 0;
      let beforeRetryClaim: Record<string, unknown> | undefined;
      vi.spyOn(mailbox, 'claimMailboxDelivery').mockImplementation(async (...args) => {
        claims += 1;
        if (claims === 2) {
          // Re-establish a prior owned lease at the retry claim boundary, then remove one id for a partial hit.
          const file = join(fixture.root, 'teams', 'default', 'inbox', 'b.jsonl');
          const lines = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
          const remaining = lines.map((line) => {
            const message = JSON.parse(line) as Record<string, unknown>;
            return message['id'] === first
              ? JSON.stringify({ ...message, deliveryClaimedAt: claimedAt, deliveryClaimOwner: 'previous-owner' })
              : line;
          }).filter((line) => (JSON.parse(line) as Record<string, unknown>)['id'] !== second.id);
          writeFileSync(file, remaining.join('\n') + '\n');
          beforeRetryClaim = remaining.map((line) => JSON.parse(line) as Record<string, unknown>)
            .find((message) => message['id'] === first);
        }
        return realClaim(...args);
      });
      const result = await fixture.run(fixture.requestFor(first, {
        reason: 'message', receiptIds: [first, second.id],
      }));
      await fixture.waitForRetry();
      const after = await fixture.evidence();
      expect(result.delivered).toBe('wake');
      expect(after.spawns).toBe(1);
      expect(after.tickets).toBe(before.tickets + 1);
      const skipped = fixture.events().filter((event) => event['event'] === 'wake-retry-skipped');
      expect(skipped).toHaveLength(1);
      expect(skipped[0], JSON.stringify(skipped)).toMatchObject({ scene: 'message', teamId: 'default', to: 'b' });
      expect(String(skipped[0]?.['reason'])).toContain('签票前部分或全部消息未命中租约');
      expect(String(skipped[0]?.['reason'])).toContain(first);
      expect(String(skipped[0]?.['reason'])).toContain(second.id);
      expect(fixture.events().some((event) => event['event'] === 'wake-failed' && event['where'] === 'wake-child'
        && event['error'] === 'session-not-found')).toBe(true);
      expect((await readMailbox(fixture.root, 'default', 'b')).some((entry) => entry.id === second.id)).toBe(false);
      expect(beforeRetryClaim, JSON.stringify(beforeRetryClaim)).toMatchObject({
        deliveryClaimedAt: claimedAt, deliveryClaimOwner: 'previous-owner',
      });
    }
    expect((await readMailbox(fixture.root, 'default', 'b')).find((entry) => entry.id === first)).toMatchObject({
      deliveryClaimedAt: claimedAt, deliveryClaimOwner: 'previous-owner',
    });
  });

  it('full claim failure releases every newly acquired lease through attemptWake', async () => {
    const fixture = useWakeFixture();
    const first = await fixture.seedMessage();
    const second = await fixture.seedMessage();
    const result = await fixture.run(fixture.requestFor(first, {
      receiptIds: [first, second],
      spawn: () => { throw new Error('spawn unavailable'); },
    }));
    expect(result.delivered).toBe('mailbox');
    const messages = await readMailbox(fixture.root, 'default', 'b');
    expect(messages).toHaveLength(2);
    expect(messages.every((entry) => entry.deliveryClaimedAt === undefined && entry.deliveryClaimOwner === undefined), JSON.stringify(messages)).toBe(true);
    expect((await fixture.evidence()).ticketStates).toEqual([expect.objectContaining({ cancelledAt: expect.any(Number) })]);
  });

  it.each(paths)('%s clears the unowned entry stamp when cancelled after signing', async (path) => {
    const fixture = useWakeFixture();
    const { id } = await preparePath(path);
    await mutateAtPhase(path, 'after-signing', () => fixture.mutateMessage(id, 'withdrawn'));
    const result = await fixture.run(fixture.requestFor(id));
    if (path === 'retry') await fixture.waitForRetry();
    expect(result.delivered).toBe(path === 'retry' ? 'wake' : 'mailbox');
    const message = (await readMailbox(fixture.root, 'default', 'b'))[0]!;
    expect(message.deliveryClaimedAt).toBeUndefined();
    expect(message.deliveryClaimOwner).toBeUndefined();
  });

  it('primary failure clears the unowned entry stamp before session-not-found retry', async () => {
    const fixture = useWakeFixture();
    const id = await fixture.seedMessage();
    const initial = (await readMailbox(fixture.root, 'default', 'b'))[0]!;
    expect(initial.deliveryClaimedAt).toEqual(expect.any(Number));
    expect(initial.deliveryClaimOwner).toBeUndefined();
    fixture.setSpawnLine('Error: Session not found: sid-b');
    const result = await fixture.run(fixture.requestFor(id));
    await fixture.waitForRetry();
    await fixture.waitFor(() => fixture.events().some((event) => event['event'] === 'wake-retry'));
    await fixture.waitFor(async () => (await fixture.evidence()).receipts === 1);
    expect(result.delivered).toBe('wake');
    expect(fixture.events().filter((event) => event['event'] === 'wake-retry'), JSON.stringify(fixture.events())).toHaveLength(1);
    expect((await fixture.evidence()).spawns).toBe(2);
    const delivered = (await readMailbox(fixture.root, 'default', 'b'))[0]!;
    expect(delivered.deliveryClaimedAt).toBeUndefined();
    expect(delivered.deliveryClaimOwner).toBeUndefined();
    expect(delivered.deliveredAt).toEqual(expect.any(Number));
  });

  it('attemptWake cancellation cannot release a lease that a replacement owner has acquired', async () => {
    const fixture = useWakeFixture();
    const id = await fixture.seedMessage();
    const realCreate = realCreateWakeNonce;
    vi.spyOn(registry, 'createWakeNonce').mockImplementationOnce(async (...args) => {
      const created = await realCreate(...args);
      const file = join(fixture.root, 'teams', 'default', 'inbox', 'b.jsonl');
      const messages = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      writeFileSync(file, messages.map((message) => JSON.stringify({ ...message, deliveryClaimOwner: 'replacement-owner' })).join('\n') + '\n');
      return created;
    });
    const result = await fixture.run(fixture.requestFor(id, { spawn: () => { throw new Error('spawn unavailable'); } }));
    expect(result.delivered).toBe('mailbox');
    expect((await readMailbox(fixture.root, 'default', 'b'))[0]).toMatchObject({
      deliveryClaimOwner: 'replacement-owner', deliveryClaimedAt: expect.any(Number),
    });
    expect((await fixture.evidence()).ticketStates).toEqual([expect.objectContaining({ cancelledAt: expect.any(Number) })]);
  });

  it('retry prompt failure compensates both steer tickets after stopping the old target', async () => {
    const fixture = useWakeFixture();
    const { id } = await preparePath('retry');
    await fixture.enableSteer();
    const kills: number[] = [];
    const request = fixture.requestFor(id, { reason: 'steer',
      steer: { by: 'lead', kill: fixture.steerKill(kills), sleep: async () => { fixture.stopTarget(); } } });
    let promptReads = 0;
    Object.defineProperty(request, 'source', { get: () => {
      promptReads += 1;
      if (promptReads === 2) throw new Error('retry prompt failed');
      return undefined;
    } });
    await fixture.run(request);
    await fixture.waitFor(() => fixture.events().some((event) => event['event'] === 'wake-retry-failed' && event['where'] === 'retry-prompt'));
    const evidence = await fixture.evidence();
    expect(evidence.spawns).toBe(1);
    expect(kills).toEqual([5252, 5252]);
    expect(evidence.markers).toEqual([]);
    expect(evidence.ticketStates).toHaveLength(2);
    expect(evidence.ticketStates.every((ticket) => ticket['cancelledAt'] !== undefined)).toBe(true);
    expect((await readMailbox(fixture.root, 'default', 'b')).every((entry) => entry.deliveryClaimedAt === undefined)).toBe(true);
  });

  it('normal success consumes the live ticket through SessionStart without counting a cancelled ticket', async () => {
    const fixture = useWakeFixture();
    const { id } = await preparePath('retry');
    await fixture.run(fixture.requestFor(id));
    await fixture.waitForRetry();
    await fixture.waitFor(async () => (await fixture.evidence()).receipts === 1);
    const before = await fixture.evidence();
    expect(before.tickets).toBe(2);
    expect(before.spawns).toBe(2);
    expect(before.receipts).toBe(1);
    expect(before.lifecycle.some((entry) => entry.events.includes('wake-child-start'))).toBe(true);
    const consumed = await registry.consumeWakeTicketForSession(fixture.root, { sid: 'sid-b', teamId: 'default' });
    expect(consumed).toBeDefined();
    const consumedToken = consumed!.token;
    expect(before.consumedTokens).not.toContain(consumedToken);
    const after = await fixture.evidence();
    expect(after.tickets).toBe(2);
    expect(after.spawns).toBe(2);
    expect(after.receipts).toBe(1);
    expect(after.lifecycle.some((entry) => entry.events.includes('wake-child-start'))).toBe(true);
    expect(after.consumedTokens).toContain(consumedToken);
    expect(after.cancelledTokens.filter((token) => after.consumedTokens.includes(token))).toEqual([]);
    expect(after.ticketStates.find((ticket) => ticket['token'] === consumedToken)).toMatchObject({ used: true });
    const repeated = await registry.consumeWakeTicketForSession(fixture.root, { sid: 'sid-b', teamId: 'default' });
    expect(repeated).toBeUndefined();
    expect((await fixture.evidence()).consumed).toBe(1);
  });

  it('a cancelled ticket cannot be revived by SessionStart consumption or rollback', async () => {
    const fixture = useWakeFixture();
    const { id } = await preparePath('primary');
    await fixture.run(fixture.requestFor(id, { spawn: () => { throw new Error('spawn unavailable'); } }));
    const cancelled = (await fixture.evidence()).cancelledTokens;
    expect(cancelled).toHaveLength(1);
    expect(await registry.consumeWakeTicketForSession(fixture.root, { sid: 'sid-b', teamId: 'default' })).toBeUndefined();
    const stored = (await fixture.evidence()).ticketStates.find((ticket) => ticket['token'] === cancelled[0])!;
    expect(await registry.restoreWakeNonce(fixture.root, { token: cancelled[0]!, nonce: stored as unknown as StoredWakeNonce['nonce'] })).toBe(false);
    expect((await fixture.evidence()).ticketStates.find((ticket) => ticket['token'] === cancelled[0]))
      .toMatchObject({ cancelledAt: expect.any(Number) });
    expect((await fixture.evidence()).consumed).toBe(0);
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

  it('a late primary failure cannot clear the active retry lease before delivery', async () => {
    const fixture = useWakeFixture();
    const { id } = await preparePath('retry');
    const realSpawn = fixture.requestFor(id).spawn!;
    const captured: Array<Parameters<NonNullable<typeof realSpawn>>[0]> = [];
    let primaryOptions: Parameters<NonNullable<typeof realSpawn>>[0] | undefined;
    let releaseRetryLog!: () => void;
    const retryLogHeld = new Promise<void>((resolve) => { releaseRetryLog = resolve; });
    let retrySpawned = false;
    let signalMarkEntered!: () => void;
    const markEntered = new Promise<void>((resolve) => { signalMarkEntered = resolve; });
    let pendingMark: Parameters<typeof realMark> | undefined;
    const realMark = mailbox.markMailboxDelivered;
    vi.spyOn(mailbox, 'markMailboxDelivered').mockImplementation(async (...args) => {
      if (retrySpawned) {
        pendingMark = args;
        signalMarkEntered();
        return;
      }
      return realMark(...args);
    });
    const spawn: NonNullable<typeof realSpawn> = (options) => {
      captured.push(options);
      if (primaryOptions === undefined) primaryOptions = options;
      mkdirSync(dirname(options.logFile), { recursive: true });
      writeFileSync(options.logFile, '');
      if (captured.length === 1) {
        setTimeout(() => appendFileSync(options.logFile, 'Error: Session not found: sid-b\n'), 25);
      } else {
        retrySpawned = true;
        void retryLogHeld.then(() => appendFileSync(options.logFile, 'host accepted\n'));
      }
      return { pid: captured.length === 1 ? 5253 : 6253, logFile: options.logFile };
    };
    const waking = fixture.run(fixture.requestFor(id, { spawn }));
    await markEntered;
    const beforeMessages = await readMailbox(fixture.root, 'default', 'b');
    const beforeTickets = (await fixture.evidence()).ticketStates;
    expect(captured).toHaveLength(2);
    expect(beforeMessages[0]?.deliveryClaimOwner).toEqual(expect.any(String));
    expect(beforeMessages[0]?.deliveryClaimedAt).toEqual(expect.any(Number));
    const deliveredBeforeCallback = beforeMessages[0]?.deliveredAt;
    const receiptsBeforeCallback = (await fixture.evidence()).receipts;
    primaryOptions?.onAsyncError?.(new Error('late primary failure'));
    await fixture.waitFor(() => fixture.events().some((event) => event['event'] === 'wake-failed' && event['where'] === 'async'));
    expect(await readMailbox(fixture.root, 'default', 'b')).toEqual(beforeMessages);
    expect((await fixture.evidence()).ticketStates).toEqual(beforeTickets);
    expect((await fixture.evidence()).receipts).toBe(receiptsBeforeCallback);
    expect(pendingMark).toBeDefined();
    await realMark(...pendingMark!);
    await fixture.waitFor(async () => (await fixture.evidence()).receipts === 1);
    const delivered = (await readMailbox(fixture.root, 'default', 'b'))[0];
    expect(delivered?.deliveredAt).toBe(deliveredBeforeCallback);
    expect(delivered?.deliveryClaimOwner).toBeUndefined();
    expect(delivered?.deliveryClaimedAt).toBeUndefined();
    expect((await fixture.evidence()).ticketStates).toEqual(beforeTickets);
    expect((await waking).delivered).toBe('wake');
    releaseRetryLog();
  });

  it('attributes an actual background retry termination to its independently discovered PID', async () => {
    const fixture = useWakeFixture();
    const { id } = await preparePath('retry');
    await fixture.enableSteer();
    const kills: number[] = [];
    const realSpawn = fixture.requestFor(id).spawn!;
    let spawnCalls = 0;
    let inserted = false;
    const insertLiveTarget = (): void => {
      if (inserted) return;
      inserted = true;
      const created = registry.newWakeNonce({
        teamId: 'default', agentKey: 'b', sid: 'sid-b', now: Date.now(),
        voiceOwner: 'sid-b', issuedToSid: 'sid-b', name: 'b',
      });
      mkdirSync(wakeDir(fixture.root), { recursive: true });
      writeFileSync(wakeFile(fixture.root, created.token), JSON.stringify(created.nonce));
      fixture.writeLiveSession(6262);
    };
    const result = await fixture.run(fixture.requestFor(id, {
      reason: 'steer',
      failureSettledProbe: insertLiveTarget,
      spawn: (options) => {
        const spawned = realSpawn(options);
        spawnCalls += 1;
        if (spawnCalls === 1) fixture.setSpawnLine('host accepted');
        return spawned;
      },
      steer: { by: 'lead', kill: fixture.steerKill(kills), sleep: async () => {
        fixture.stopTarget(kills[kills.length - 1]!);
      } },
    }));
    await fixture.waitFor(() => fixture.events().some((event) => event['event'] === 'wake-retry')
      && fixture.events().filter((event) => event['event'] === 'steer-stopped').length === 2);
    expect(inserted).toBe(true);
    expect(kills).toEqual([5252, 6262]);
    expect(result.steer).toMatchObject({ stopped: { pid: 5252 } });
    expect(fixture.events().find((event) => event['event'] === 'steer-turn-started')).toMatchObject({ stoppedPid: 5252 });
    expect(fixture.events().filter((event) => event['event'] === 'steer-stopped').map((event) => event['pid'])).toEqual([5252, 6262]);
    expect((await fixture.evidence()).spawns).toBe(2);
  });

  it('an expired old operation cannot spawn or cancel the takeover ticket for a different PID', async () => {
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
    let signalAudit!: () => void;
    const auditLogged = new Promise<void>((resolve) => { signalAudit = resolve; });
    let releaseAudit!: () => void;
    const auditHeld = new Promise<void>((resolve) => { releaseAudit = resolve; });
    const realLog = log.logEngineEvent;
    vi.spyOn(log, 'logEngineEvent').mockImplementation(async (...args) => {
      const result = await realLog(...args);
      if (args[1].event === 'steer-stopped' && args[1].pid === 5252) {
        signalAudit();
        await auditHeld;
      }
      return result;
    });
    const firstKills: number[] = [];
    const secondKills: number[] = [];
    const first = attemptWake(fixture.requestFor(firstId, {
      reason: 'steer', env: { XC_STEER_GRACE_MS: '31000' },
      steer: { by: 'lead', kill: fixture.steerKill(firstKills), sleep: async () => { signalSleeping(); await held; fixture.stopTarget(5252); } },
    }));
    await sleeping;
    fixture.clock.advance(151_001);
    fixture.writeLiveSession(6262);
    releaseSleep();
    await auditLogged;
    fixture.setSpawnLine('host accepted');
    const realSpawn = fixture.requestFor(second.id).spawn!;
    let takeoverLeaseOwner: string | undefined;
    const secondResult = await attemptWake(fixture.requestFor(second.id, { reason: 'steer', ticket: second.content,
      spawn: (options) => {
        const file = join(fixture.root, 'teams', 'default', 'inbox', 'b.jsonl');
        const stored = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .find((message) => message['id'] === second.id);
        takeoverLeaseOwner = typeof stored?.['deliveryClaimOwner'] === 'string' ? stored['deliveryClaimOwner'] : undefined;
        return realSpawn(options);
      },
      steer: { by: 'lead', kill: fixture.steerKill(secondKills), sleep: async () => { fixture.stopTarget(6262); } } }));
    releaseAudit();
    const firstResult = await first;
    expect(firstResult.delivered).toBe('mailbox');
    expect(secondResult.delivered).toBe('wake');
    expect(firstKills).toEqual([5252]);
    expect(secondKills).toEqual([6262]);
    expect(takeoverLeaseOwner).toEqual(expect.any(String));
    expect(fixture.events().filter((event) => event['event'] === 'steer-stopped').map((event) => event['pid'])).toEqual([5252, 6262]);
    expect((await fixture.evidence()).spawns).toBe(1);

    const evidence = await fixture.evidence();
    const oldTicket = evidence.ticketStates.find((ticket) => ticket['steerPreemptionStage'] === 'prepared');
    const takeoverTicket = evidence.ticketStates.find((ticket) => ticket['steerPreemptionStage'] === 'committed');
    expect(oldTicket, JSON.stringify(evidence.ticketStates)).toBeDefined();
    expect(takeoverTicket, JSON.stringify(evidence.ticketStates)).toBeDefined();
    const oldToken = String(oldTicket!['token']);
    const takeoverToken = String(takeoverTicket!['token']);
    expect(oldTicket!['cancelledAt']).toEqual(expect.any(Number));
    expect(takeoverTicket!['cancelledAt'], JSON.stringify(evidence.ticketStates)).toBeUndefined();
    expect(evidence.lifecycle.find((entry) => entry.file === `${takeoverToken}.json`)?.events).toContain('wake-child-start');
    expect(evidence.lifecycle.some((entry) => entry.file === `${oldToken}.json` && entry.events.includes('wake-child-start'))).toBe(false);
    expect(fixture.events().find((event) => event['event'] === 'steer-turn-started')).toMatchObject({
      stoppedPid: 6262, nonce: wakeNonceDigest(takeoverToken),
    });
    const takeoverMessage = (await readMailbox(fixture.root, 'default', 'b')).find((entry) => entry.id === second.id)!;
    expect(takeoverMessage.deliveredAt).toEqual(expect.any(Number));
    expect(takeoverMessage.deliveryClaimedAt).toBeUndefined();
    expect(takeoverMessage.deliveryClaimOwner).toBeUndefined();

    const oldStored = oldTicket as unknown as StoredWakeNonce['nonce'];
    expect(await registry.restoreWakeNonce(fixture.root, { token: oldToken, nonce: oldStored })).toBe(false);
    const consumed = await registry.consumeWakeTicketForSession(fixture.root, { sid: 'sid-b', teamId: 'default' });
    expect(consumed?.token).toBe(takeoverToken);
    expect(consumed).toMatchObject({ nonce: { steerPreemptionStage: 'committed' } });
    expect(consumed?.nonce.cancelledAt).toBeUndefined();
    expect(await registry.consumeWakeTicketForSession(fixture.root, { sid: 'sid-b', teamId: 'default' })).toBeUndefined();
  });

  it('two concurrent steers inside the preemption window allow only the first replacement startup', async () => {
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
    const firstKills: number[] = [];
    const secondKills: number[] = [];
    fixture.setSpawnLine('Error: Session not found: sid-b');
    const first = attemptWake(fixture.requestFor(firstId, { reason: 'steer',
      env: { XC_STEER_GRACE_MS: '31000' }, steerNow: () => clock,
      steer: { by: 'lead', kill: fixture.steerKill(firstKills), sleep: async () => { signalSleeping(); await held; clock += 31_001; fixture.stopTarget(5252); } } }));
    await sleeping;
    fixture.writeLiveSession(6262);
    fixture.setSpawnLine('host accepted');
    const secondResult = await attemptWake(fixture.requestFor(second.id, { reason: 'steer', ticket: second.content,
      now: Date.now(), steerNow: () => clock,
      steer: { by: 'lead', kill: fixture.steerKill(secondKills), sleep: async () => { fixture.stopTarget(6262); } } }));
    releaseSleep();
    const firstResult = await first;
    expect(firstResult.delivered).toBe('wake');
    expect(secondResult.delivered).toBe('mailbox');
    expect(firstKills).toEqual([5252]);
    expect(secondKills).toEqual([]);
    expect(fixture.events().filter((event) => event['event'] === 'steer-stopped').map((event) => event['pid'])).toEqual([5252]);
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
    const kills: number[] = [];
    const installFault = async (): Promise<void> => {
      pending = await fixture.createPendingPreemption();
      nonceExpiry = (await registry.readWakeNonce(fixture.root, pending.token))?.steerPreemptionExpiresAt;
      if (fault === 'nonce-shape') writeFileSync(wakeFile(fixture.root, pending.token), 'null');
      else await failRead(fault === 'marker-eio' ? pending.file : wakeFile(fixture.root, pending.token));
    };
    if (path === 'primary') await installFault();
    const result = await fixture.run(fixture.requestFor(id, {
      reason: 'steer', steer: { by: 'lead', kill: fixture.steerKill(kills), sleep: async () => { fixture.stopTarget(); } },
      ...(path === 'retry' ? { failureSettledProbe: () => { void installFault(); } } : {}),
    }));
    if (path === 'retry') await fixture.waitForRetry();
    expect(pending).toBeDefined();
    expect(kills).toEqual(path === 'retry' ? [5252] : []);
    expect(result.delivered).toBe(path === 'retry' ? 'wake' : 'mailbox');
    expect((await fixture.evidence()).spawns).toBe(path === 'retry' ? 1 : 0);
    expect(readFileSync(pending!.file, 'utf8')).toContain('"to":"b"');
    if (fault === 'nonce-shape') expect(readFileSync(wakeFile(fixture.root, pending!.token), 'utf8')).toBe('null');
    else expect(JSON.parse(readFileSync(wakeFile(fixture.root, pending!.token), 'utf8'))).toMatchObject({ steerPreemptionExpiresAt: nonceExpiry });
    if (fault === 'nonce-eio') {
      const audit = JSON.stringify(fixture.events());
      expect(audit).not.toContain(pending!.token);
      expect(audit).not.toContain('ownership read EIO');
      expect(result.note).not.toContain(pending!.token);
      expect(result.note).not.toContain('ownership read EIO');
      if (path === 'primary') expect(result.note).toContain('steer-target-unconfirmed');
    }
  });

  it.each(paths)('%s records an uncertain boundary through its real scan when both ownership reads fail', async (path) => {
    const fixture = useWakeFixture();
    const id = await fixture.seedMessage();
    await fixture.enableSteer();
    let pending: Awaited<ReturnType<typeof fixture.createPendingPreemption>> | undefined;
    let nonceBefore = '';
    let markerBefore = '';
    const installFault = (): void => {
      if (pending === undefined) {
        const token = readdirSync(wakeDir(fixture.root)).find((name) => name.endsWith('.json') && !name.endsWith('.steer-preempting.json'))!.slice(0, -5);
        const nonceFile = wakeFile(fixture.root, token);
        const file = wakeFile(fixture.root, `${token}.steer-preempting`);
        nonceBefore = readFileSync(nonceFile, 'utf8');
        markerBefore = JSON.stringify({ teamId: 'default', to: 'b', sid: 'sid-b', expiresAt: Date.now() + 120_000 });
        writeFileSync(file, markerBefore);
        pending = { token, file };
      } else {
        nonceBefore = readFileSync(wakeFile(fixture.root, pending.token), 'utf8');
        markerBefore = readFileSync(pending.file, 'utf8');
      }
      ownershipReadFault.paths = [pending.file, wakeFile(fixture.root, pending.token)];
    };
    if (path === 'primary') {
      pending = await fixture.createPendingPreemption();
      installFault();
    }
    fixture.setSpawnLine(path === 'retry' ? 'Error: Session not found: sid-b' : 'host accepted');
    const result = await fixture.run(fixture.requestFor(id, { reason: 'steer',
      ...(path === 'retry' ? { failureSettledProbe: installFault } : {}),
      steer: { by: 'lead', kill: fixture.steerKill([]), sleep: async () => { fixture.stopTarget(); } } }));
    if (path === 'retry') await fixture.waitFor(() => fixture.events().some((event) => event['event'] === 'wake-retry-skipped'));
    expect(pending).toBeDefined();
    expect(result.delivered).toBe(path === 'retry' ? 'wake' : 'mailbox');
    expect(fixture.events().some((event) => event['event'] === 'wake-skipped'
      && String(event['reason']).includes('steer-preemption-ownership-unknown'))).toBe(true);
    expect(readFileSync(wakeFile(fixture.root, pending!.token), 'utf8')).toBe(nonceBefore);
    expect(readFileSync(pending!.file, 'utf8')).toBe(markerBefore);
    expect((await fixture.evidence()).markers).toContain(`${pending!.token}.steer-preempting.json`);
    expect((await fixture.evidence()).spawns).toBe(path === 'retry' ? 1 : 0);
    // The failed scan must not retain either registry or team lock.
    ownershipReadFault.paths = [];
    const otherTeam = newTeamState({ teamId: 'other', founderKey: 'lead', now: Date.now() });
    otherTeam.members.push({ key: 'c', sessionId: 'sid-c', role: 'worker', joinedAt: Date.now(), lastSeen: Date.now() });
    await writeTeam(fixture.root, otherTeam);
    const other = createMessage('lead', 'c', 'unrelated work');
    await appendMailbox(fixture.root, 'other', 'c', other);
    const otherResult = await fixture.run(fixture.requestFor(other.id, { teamId: 'other', toAgentKey: 'c', toSessionId: 'sid-c', ticket: other.content }));
    expect(otherResult.delivered).toBe('wake');
    expect((await fixture.evidence()).spawns).toBe(path === 'retry' ? 2 : 1);
    const bMessage = await fixture.seedMessage();
    expect((await fixture.run(fixture.requestFor(bMessage))).delivered).toBe('mailbox');
  });

  it('degrades a real wake directory scan failure to mailbox without losing the message', async () => {
    const fixture = useWakeFixture();
    const id = await fixture.seedMessage();
    directoryReadFault.path = wakeDir(fixture.root);
    const result = await fixture.run(fixture.requestFor(id));
    directoryReadFault.path = '';
    expect(result.delivered).toBe('mailbox');
    expect(fixture.events().some((event) => event['event'] === 'wake-skipped'
      && String(event['reason']).includes('wake-scan-failed'))).toBe(true);
    expect((await readMailbox(fixture.root, 'default', 'b')).map((entry) => entry.id)).toContain(id);
    expect((await fixture.evidence()).spawns).toBe(0);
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
  ownershipReadFault.paths = [file];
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
