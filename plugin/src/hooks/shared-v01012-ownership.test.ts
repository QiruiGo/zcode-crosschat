/** v0.10.12-06: consumption stamps require the calling session's current member binding. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { boundNameStillOwned, markInjectedConsumed, readStoppedMemberFinalMessages } from './shared.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { bindName, writeNames } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { withTeamLock } from '../core/lock.js';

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
