import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptHeldMessages, appendHeldMessage, heldInboxFile } from '../core/policy.js';
import { appendMailbox, createMessage, readMailboxStrict } from '../core/mailbox.js';

const ioFault = vi.hoisted(() => ({ rewrite: false, unlink: false }));
vi.mock('../core/atomic.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/atomic.js')>();
  return { ...actual, writeFileAtomic: async (...args: Parameters<typeof actual.writeFileAtomic>) => {
    if (ioFault.rewrite) throw new Error('injected held rewrite failure');
    return actual.writeFileAtomic(...args);
  } };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, unlink: async (...args: Parameters<typeof actual.unlink>) => {
    if (ioFault.unlink) throw Object.assign(new Error('injected unlink failure'), { code: 'EACCES' });
    return actual.unlink(...args);
  } };
});

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'xc-accept-once-')); ioFault.rewrite = false; ioFault.unlink = false; });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('held accept recovery', () => {
  it('clears an identical held copy already committed to the main mailbox', async () => {
    const message = createMessage('a', 'b', 'accept-once');
    await appendHeldMessage(root, 'default', 'b', message);
    await appendMailbox(root, 'default', 'b', { ...message, deliveredAt: 1234, deliveryClaimedAt: undefined });
    await acceptHeldMessages(root, 'default', 'b', [message.id], 5678);
    const box = await readMailboxStrict(root, 'default', 'b');
    expect(box.filter((entry) => entry.id === message.id)).toHaveLength(1);
    expect(box[0]).toMatchObject({ id: message.id, content: 'accept-once', deliveredAt: 1234 });
    expect(existsSync(heldInboxFile(root, 'default', 'b'))).toBe(false);
  });
  it('discloses committed ids and preserves held copies when cleanup fails, then retries once', async () => {
    const first = createMessage('a', 'b', 'first');
    const second = createMessage('a', 'b', 'second');
    await appendHeldMessage(root, 'default', 'b', first);
    await appendHeldMessage(root, 'default', 'b', second);
    ioFault.rewrite = true;
    await expect(acceptHeldMessages(root, 'default', 'b', [first.id])).rejects.toThrow(`committed mailbox ids: ${first.id}; held copies retained for retry`);
    expect((await readMailboxStrict(root, 'default', 'b')).map((message) => message.id)).toEqual([first.id]);
    expect(readFileSync(heldInboxFile(root, 'default', 'b'), 'utf8')).toContain(first.id);
    ioFault.rewrite = false;
    await acceptHeldMessages(root, 'default', 'b', [first.id]);
    expect(await readMailboxStrict(root, 'default', 'b')).toHaveLength(1);
    const held = readFileSync(heldInboxFile(root, 'default', 'b'), 'utf8');
    expect(held).not.toContain(first.id);
    expect(held).toContain(second.id);
  });
  it('rethrows non-ENOENT held deletion failures and retains the committed message', async () => {
    const message = createMessage('a', 'b', 'delete-failure');
    await appendHeldMessage(root, 'default', 'b', message);
    ioFault.unlink = true;
    await expect(acceptHeldMessages(root, 'default', 'b', [message.id])).rejects.toThrow(`committed mailbox ids: ${message.id}; held copies retained for retry`);
    expect(existsSync(heldInboxFile(root, 'default', 'b'))).toBe(true);
    expect(await readMailboxStrict(root, 'default', 'b')).toHaveLength(1);
  });
  it('rejects same-id different content without appending or clearing held', async () => {
    const message = createMessage('a', 'b', 'accepted');
    await appendHeldMessage(root, 'default', 'b', message);
    await appendMailbox(root, 'default', 'b', { ...message, content: 'different' });
    await expect(acceptHeldMessages(root, 'default', 'b', [message.id])).rejects.toThrow();
    expect(await readMailboxStrict(root, 'default', 'b')).toHaveLength(1);
    expect(readFileSync(heldInboxFile(root, 'default', 'b'), 'utf8')).toContain('accepted');
  });
});
