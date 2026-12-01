import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { writeNames } from '../core/registry.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { DEFAULT_TEAM_ID } from '../core/types.js';
import { collectBoundUnread, MailboxReadError, summarizeBoundUnread } from './shared.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'xc-v0104-hooks-'));
  roots.push(root);
  const team = newTeamState({
    teamId: DEFAULT_TEAM_ID, founderKey: 'lead', now: 1,
    founder: { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: 1, lastSeen: 1 },
  });
  team.members.push({ key: 'alice', sessionId: 'sid-alice', role: 'worker', joinedAt: 1, lastSeen: 1 });
  await writeTeam(root, team);
  await writeNames(root, {
    lead: { sessionId: 'sid-main', role: 'peer', registeredAt: 1 },
    alice: { sessionId: 'sid-main', role: 'worker', registeredAt: 1 },
  });
  return root;
}

describe('v0.10.4 hook shared collection', () => {
  it('prompt-submit-shared-summary-all-bindings', async () => {
    const root = await fixture();
    const duplicate = createMessage('alice', 'lead', 'same id across boxes', { urgent: true });
    await appendMailbox(root, DEFAULT_TEAM_ID, 'lead', duplicate);
    await appendMailbox(root, DEFAULT_TEAM_ID, 'alice', duplicate);
    await appendMailbox(root, DEFAULT_TEAM_ID, 'alice', createMessage('bob', 'alice', 'second binding only'));
    const collection = await collectBoundUnread(root, 'sid-main');
    expect(collection.names).toEqual(['lead', 'alice']);
    expect(collection.messages).toHaveLength(2);
    const summary = summarizeBoundUnread(collection);
    expect(summary.text.split('\n').filter((line) => line.includes('same id across boxes') && line.startsWith('[须处理]'))).toHaveLength(1);
    expect(summary.text).toContain('second binding only');
    expect(summary.text).toContain('→alice');
    expect(summary.text).toContain('sid-alice');
  });

  it('collect-bound-unread-propagates-mailbox-read-failure', async () => {
    const root = await fixture();
    await mkdir(join(root, 'teams', DEFAULT_TEAM_ID, 'inbox', 'lead.jsonl'), { recursive: true });
    await expect(collectBoundUnread(root, 'sid-main')).rejects.toBeInstanceOf(MailboxReadError);
  });

  it('hooks-do-not-consume-mailbox', async () => {
    const root = await fixture();
    const message = createMessage('alice', 'lead', 'do not consume', { urgent: true });
    await appendMailbox(root, DEFAULT_TEAM_ID, 'lead', message);
    const before = await readMailbox(root, DEFAULT_TEAM_ID, 'lead');
    const collection = await collectBoundUnread(root, 'sid-main');
    summarizeBoundUnread(collection, { twoStepAction: true });
    const after = await readMailbox(root, DEFAULT_TEAM_ID, 'lead');
    expect(after).toEqual(before);
    expect(after[0]?.readAt).toBeUndefined();
    expect(after[0]?.consumedAt).toBeUndefined();
  });

  it('prompt-submit-peer-regression', async () => {
    const root = await fixture();
    const collection = await collectBoundUnread(root, 'sid-main');
    expect(collection.peers).toEqual([]);
    expect(summarizeBoundUnread(collection).text).toBe('');
  });
});
