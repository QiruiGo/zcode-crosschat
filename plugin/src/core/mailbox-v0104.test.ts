import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendMailbox, createMessage, markMailboxConsumed, markMailboxGuarded, readMailbox } from './mailbox.js';
import { isTeamMessage, normalizeMessage } from './types.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('v0.10.4 mailbox fields', () => {
  it('guardAt and replyTo survive validation and normalization', () => {
    const message = { ...createMessage('a', 'b', 'x'), replyTo: 'root', guardAt: 123 };
    expect(isTeamMessage(message)).toBe(true);
    expect(normalizeMessage(message)).toMatchObject({ replyTo: 'root', guardAt: 123 });
    expect(isTeamMessage({ ...message, guardAt: 'bad' })).toBe(false);
  });

  it('guardAt is idempotent and leaves readAt/consumedAt untouched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xc-v0104-mailbox-'));
    roots.push(root);
    const message = createMessage('a', 'b', 'x', { urgent: true });
    await appendMailbox(root, 'default', 'b', message);
    await markMailboxGuarded(root, 'default', 'b', [message.id], 10);
    await markMailboxGuarded(root, 'default', 'b', [message.id], 20);
    await markMailboxConsumed(root, 'default', 'b', [message.id], 30);
    const stored = (await readMailbox(root, 'default', 'b'))[0]!;
    expect(stored.guardAt).toBe(10);
    expect(stored.readAt).toBeUndefined();
    expect(stored.consumedAt).toBe(30);
  });
});
