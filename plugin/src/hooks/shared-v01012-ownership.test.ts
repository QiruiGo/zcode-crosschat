/** v0.10.12-06: consumption stamps require the calling session's current member binding. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { boundNameStillOwned, finalMessageIdsForStoppedMember, markInjectedConsumed, markStoppedMemberFinalMessagesShown, readBoundStoppedMemberFinalMessages, readStoppedMemberFinalMessages } from './shared.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { bindName, writeNames } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { withRegistryLock, withTeamLock } from '../core/lock.js';
import { lockFile, locksDir, teamLockNames } from '../core/paths.js';
import type { TeamState } from '../core/types.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'xc-v01012-consume-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function seed(): Promise<string> {
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'm', now,
    founder: { key: 'm', sessionId: 'sid-new', role: 'worker', joinedAt: now, lastSeen: now } });
  await writeTeam(root, team);
  await writeNames(root, { m: { sessionId: 'sid-new', role: 'worker', registeredAt: now } });
  const message = createMessage('peer', 'm', 'finish explicitly');
  await appendMailbox(root, 'default', 'm', message);
  return message.id;
}

async function seedStoppedFinal(): Promise<{ id: string; otherId: string }> {
  const id = await seed();
  const other = createMessage('peer', 'm', 'not authorized for display');
  await appendMailbox(root, 'default', 'm', other);
  const team = (await readTeam(root, 'default'))!;
  team.members[0]!.state = 'removed';
  const final = (await readMailbox(root, 'default', 'm')).find((message) => message.id === id)!;
  team.stopNotices = [{ stopId: 's', targetKey: 'm', targetSessionId: 'sid-new', leadKey: 'm',
    stoppedAt: 1, taskIds: [], revokedReceiptMessageIds: [], shutdownMessageId: id, notices: [final] }];
  await writeTeam(root, team);
  return { id, otherId: other.id };
}

interface TeamLockWatch {
  cycle: Promise<void>;
  close: () => void;
}

async function startTeamLockWatch(): Promise<TeamLockWatch> {
  const dir = locksDir(root);
  await mkdir(dir, { recursive: true });
  const target = basename(lockFile(root, teamLockNames(root, 'default').file));
  let resolveCycle!: () => void;
  let rejectCycle!: (error: Error) => void;
  const cycle = new Promise<void>((resolve, reject) => {
    resolveCycle = resolve;
    rejectCycle = reject;
  });
  // The caller may still be awaiting watcher readiness when an error occurs;
  // observe the deferred rejection here, then await the original below.
  void cycle.catch(() => {});
  let acquired = false;
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const finish = (error?: Error): void => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    watcher.close();
    if (error === undefined) resolveCycle();
    else rejectCycle(error);
  };
  const watcher = watch(dir, (_event, filename) => {
    if (String(filename) !== target) return;
    if (!acquired) {
      acquired = true;
      return;
    }
    finish();
  });
  timer = setTimeout(() => finish(new Error('timed out waiting for the stop-fact whitelist lock cycle')), 3_000);
  watcher.on('error', (error) => finish(error));
  return { cycle, close: () => finish() };
}

async function expectLockRecheckRefusal(mutate: (team: TeamState) => void): Promise<void> {
  const { id } = await seedStoppedFinal();
  expect(await finalMessageIdsForStoppedMember(root, 'sid-new', 'm')).toEqual([id]);
  let pending: Promise<void> | undefined;
  let watch: TeamLockWatch | undefined;
  try {
    await withRegistryLock(root, async () => {
      watch = await startTeamLockWatch();
      pending = markStoppedMemberFinalMessagesShown(root, 'sid-new', 'm', [id], 42);
      // The whitelist has finished its team-lock read; the display call is now
      // blocked on our registry lock. Change the member before its lock recheck.
      await watch.cycle;
      const team = (await readTeam(root, 'default'))!;
      mutate(team);
      await writeTeam(root, team);
    });
  } finally {
    watch?.close();
    // A timeout must not leave the display call blocked or rejected unobserved.
    await pending;
  }
  expect((await readMailbox(root, 'default', 'm')).every((message) => message.guardAt === undefined)).toBe(true);
}

describe('v0.10.12-06 current-holder consumption', () => {
  it('an old session cannot stamp the new holder\'s message', async () => {
    const id = await seed();
    await bindName(root, 'm', { sessionId: 'sid-old', role: 'worker', registeredAt: 1 });
    expect(await markInjectedConsumed(root, 'm', [id], Date.now(), { sessionId: 'sid-old' })).toBe(0);
    expect((await readMailbox(root, 'default', 'm')).find((message) => message.id === id)?.consumedAt).toBeUndefined();
    await bindName(root, 'm', { sessionId: 'sid-new', role: 'worker', registeredAt: 1 });
    expect(await markInjectedConsumed(root, 'm', [id], Date.now(), { sessionId: 'sid-new' })).toBe(1);
  });

  it('a member stopped before the consumption stamp cannot be stamped by its old sid', async () => {
    const id = await seed();
    let pending: Promise<number> | undefined;
    await withTeamLock(root, 'default', async () => {
      pending = markInjectedConsumed(root, 'm', [id], Date.now(), { sessionId: 'sid-new' });
      // The lock holder changes the member before releasing the consumption
      // critical section; no fixed sleep is used to create the interleaving.
      const team = (await readTeam(root, 'default'))!;
      team.members[0]!.state = 'removed';
      await writeTeam(root, team);
    });
    await expect(pending).resolves.toBe(0);
    expect((await readMailbox(root, 'default', 'm')).find((message) => message.id === id)?.consumedAt).toBeUndefined();
  });

  it('a failed member cannot receive a consumption stamp', async () => {
    const id = await seed();
    const team = (await readTeam(root, 'default'))!;
    team.members[0]!.state = 'failed';
    await writeTeam(root, team);
    expect(await markInjectedConsumed(root, 'm', [id], Date.now(), { sessionId: 'sid-new' })).toBe(0);
    expect((await readMailbox(root, 'default', 'm')).find((message) => message.id === id)?.consumedAt).toBeUndefined();
  });

  it('stopped final-message reads require the original sid and explicit ids', async () => {
    const id = await seed();
    const other = createMessage('peer', 'm', 'not selected');
    await appendMailbox(root, 'default', 'm', other);
    const team = (await readTeam(root, 'default'))!;
    team.members[0]!.state = 'removed';
    await writeTeam(root, team);
    expect(await readStoppedMemberFinalMessages(root, 'sid-new', 'm', [id])).toMatchObject([{ id }]);
    expect(await readStoppedMemberFinalMessages(root, 'sid-old', 'm', [id])).toEqual([]);
    expect(await readStoppedMemberFinalMessages(root, 'sid-new', 'm', [])).toEqual([]);
    expect(await readStoppedMemberFinalMessages(root, 'sid-new', 'missing', [id])).toEqual([]);
    expect(await boundNameStillOwned(root, 'sid-new', 'm')).toBe(false);
  });

  it('stopped final ids come only from the matching durable stop fact', async () => {
    const id = await seed();
    const final = createMessage('peer', 'm', 'final');
    await appendMailbox(root, 'default', 'm', final);
    const revoked = createMessage('peer', 'm', 'revoked');
    await appendMailbox(root, 'default', 'm', revoked);
    const team = (await readTeam(root, 'default'))!;
    team.members[0]!.state = 'removed';
    team.stopNotices = [{ stopId: 's', targetKey: 'm', targetSessionId: 'sid-new', leadKey: 'm',
      stoppedAt: 1, taskIds: [], revokedReceiptMessageIds: [], shutdownMessageId: final.id,
      notices: [revoked, final] }];
    await writeTeam(root, team);
    expect(await finalMessageIdsForStoppedMember(root, 'sid-new', 'm')).toEqual([revoked.id, final.id]);
    expect((await readStoppedMemberFinalMessages(root, 'sid-new', 'm')).map((message) => message.id)).toEqual(expect.arrayContaining([revoked.id, final.id]));
    team.members[0]!.state = 'ready';
    await writeTeam(root, team);
    expect(await finalMessageIdsForStoppedMember(root, 'sid-new', 'm')).toEqual([]);
    expect(await readStoppedMemberFinalMessages(root, 'sid-new', 'm')).toEqual([]);
    team.members[0]!.state = 'removed';
    team.stopNotices = undefined;
    await writeTeam(root, team);
    expect(await finalMessageIdsForStoppedMember(root, 'sid-new', 'm')).toEqual([]);
    expect(await readStoppedMemberFinalMessages(root, 'sid-new', 'm')).toEqual([]);
    await writeFile(join(root, 'teams', 'default', 'team.json'), '{broken', 'utf8');
    expect(await finalMessageIdsForStoppedMember(root, 'sid-new', 'm')).toEqual([]);
    expect(await readStoppedMemberFinalMessages(root, 'sid-new', 'm')).toEqual([]);
    expect(id).not.toBe(final.id);
  });

  it('stopped final display stamps only authorized mail and hides it from later hook reads', async () => {
    const id = await seed();
    const team = (await readTeam(root, 'default'))!;
    team.members[0]!.state = 'removed';
    const final = (await readMailbox(root, 'default', 'm'))[0]!;
    team.stopNotices = [{ stopId: 's', targetKey: 'm', targetSessionId: 'sid-new', leadKey: 'm',
      stoppedAt: 1, taskIds: [], revokedReceiptMessageIds: [], shutdownMessageId: id, notices: [final] }];
    await writeTeam(root, team);
    await markStoppedMemberFinalMessagesShown(root, 'sid-new', 'm', [id], 42);
    const stored = (await readMailbox(root, 'default', 'm'))[0]!;
    expect(stored.guardAt).toBe(42);
    expect(stored.readAt).toBeUndefined();
    expect(stored.consumedAt).toBeUndefined();
    expect(await readBoundStoppedMemberFinalMessages(root, 'sid-new', ['m'])).toEqual({ names: ['m'], messages: [] });
    expect((await readStoppedMemberFinalMessages(root, 'sid-new', 'm', [id])).map((message) => message.id)).toEqual([id]);
  });

  it('stopped final display rejects an unauthorized message id', async () => {
    const { otherId } = await seedStoppedFinal();
    await markStoppedMemberFinalMessagesShown(root, 'sid-new', 'm', [otherId], 42);
    expect((await readMailbox(root, 'default', 'm')).every((message) => message.guardAt === undefined)).toBe(true);
  });

  it('stopped final display rejects a mismatched session id', async () => {
    const { id } = await seedStoppedFinal();
    await markStoppedMemberFinalMessagesShown(root, 'sid-old', 'm', [id], 42);
    expect((await readMailbox(root, 'default', 'm')).every((message) => message.guardAt === undefined)).toBe(true);
  });

  it('stopped final display rejects a mismatched names binding', async () => {
    const { id } = await seedStoppedFinal();
    await bindName(root, 'm', { sessionId: 'sid-other', role: 'worker', registeredAt: 1 });
    await markStoppedMemberFinalMessagesShown(root, 'sid-new', 'm', [id], 42);
    expect((await readMailbox(root, 'default', 'm')).every((message) => message.guardAt === undefined)).toBe(true);
  });

  it('stopped final display rejects a member that is not stopped', async () => {
    const { id } = await seedStoppedFinal();
    const team = (await readTeam(root, 'default'))!;
    team.members[0]!.state = 'ready';
    await writeTeam(root, team);
    await markStoppedMemberFinalMessagesShown(root, 'sid-new', 'm', [id], 42);
    expect((await readMailbox(root, 'default', 'm')).every((message) => message.guardAt === undefined)).toBe(true);
  });

  it('stopped final display lock recheck rejects a member that became active after the whitelist', async () => {
    await expectLockRecheckRefusal((team) => { team.members[0]!.state = 'ready'; });
  });

  it('stopped final display lock recheck rejects an empty member session after the whitelist', async () => {
    await expectLockRecheckRefusal((team) => { team.members[0]!.sessionId = ''; });
  });

  it('stopped final display lock recheck rejects a changed member session after the whitelist', async () => {
    await expectLockRecheckRefusal((team) => { team.members[0]!.sessionId = 'sid-other'; });
  });

  it('stopped final display is idempotent and never rewrites the first receipt', async () => {
    const { id } = await seedStoppedFinal();
    await markStoppedMemberFinalMessagesShown(root, 'sid-new', 'm', [id], 42);
    await markStoppedMemberFinalMessagesShown(root, 'sid-new', 'm', [id], 99);
    expect((await readMailbox(root, 'default', 'm')).find((message) => message.id === id)?.guardAt).toBe(42);
  });

  it('missing members, empty member sids, and missing names fail closed', async () => {
    const id = await seed();
    const team = (await import('../core/teamstate.js').then((module) => module.readTeam(root, 'default')))!;
    team.members[0]!.sessionId = '';
    await writeTeam(root, team);
    expect(await boundNameStillOwned(root, 'sid-new', 'm')).toBe(false);
    expect(await markInjectedConsumed(root, 'm', [id], Date.now(), { sessionId: 'sid-new' })).toBe(0);
    team.members = [];
    await writeTeam(root, team);
    expect(await boundNameStillOwned(root, 'sid-new', 'm')).toBe(false);
    await bindName(root, 'other', { sessionId: 'sid-new', role: 'worker', registeredAt: 1 });
    expect(await boundNameStillOwned(root, 'sid-new', 'm')).toBe(false);
  });
});
