import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { appendPeerQueue, readPeerQueue } from '../core/peermsg.js';
import { appendPeerEnvelopes, clearPeerSessionContext, setPeerSessionContext } from './peer-drain.js';

const dirs: string[] = [];
afterEach(() => {
  clearPeerSessionContext();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('keeps an undisplayed old message on the tool-gap face and displays it on the next call', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'tool-budget-state-'));
  const peerRoot = mkdtempSync(join(tmpdir(), 'tool-budget-peers-'));
  const workspace = mkdtempSync(join(tmpdir(), 'tool-budget-ws-'));
  dirs.push(stateRoot, peerRoot, workspace);
  const deps = {
    stateRoot, workspace,
    env: { XC_MESSAGING_DIR: peerRoot, XC_INJECT_ITEM_CHARS: '1000', XC_INJECT_TOTAL_CHARS: '1000' },
  };
  const sessionId = 'b-session';
  setPeerSessionContext({ sessionId, name: 'b', pid: process.pid, root: peerRoot });
  const base = { from: 'a', fromSessionId: 'a-session', hopChain: ['a'], via: 'pipe' as const };
  await appendPeerQueue(peerRoot, sessionId, { ...base, msgId: 'old-msg', text: 'OLD' + 'x'.repeat(4000), ts: 1 });
  await appendPeerQueue(peerRoot, sessionId, { ...base, msgId: 'new-msg', text: 'NEW', ts: 2 });
  const original = { content: [{ type: 'text' as const, text: 'original' }] };
  const first = await appendPeerEnvelopes(original, deps);
  expect(first.content).toHaveLength(2);
  expect(first.content[0]).toEqual(original.content[0]);
  expect(first.content[1]).toMatchObject({ type: 'text', text: expect.stringContaining('NEW') });
  expect(JSON.stringify(first)).not.toContain('OLD');
  expect((await readPeerQueue(peerRoot, sessionId)).map((item) => item.msgId)).toEqual(['old-msg']);

  const second = await appendPeerEnvelopes(original, deps);
  expect(second.content).toHaveLength(2);
  expect(JSON.stringify(second)).toContain('OLD');
  expect(JSON.stringify(second)).not.toContain('NEW');
  expect(await readPeerQueue(peerRoot, sessionId)).toEqual([]);
});

it('consumes a message whose summary line was displayed', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'tool-summary-state-'));
  const peerRoot = mkdtempSync(join(tmpdir(), 'tool-summary-peers-'));
  const workspace = mkdtempSync(join(tmpdir(), 'tool-summary-ws-'));
  dirs.push(stateRoot, peerRoot, workspace);
  const deps = {
    stateRoot, workspace,
    env: { XC_MESSAGING_DIR: peerRoot, XC_INJECT_ITEM_CHARS: '1000', XC_INJECT_TOTAL_CHARS: '2000' },
  };
  const sessionId = 'b-session';
  setPeerSessionContext({ sessionId, name: 'b', pid: process.pid, root: peerRoot });
  const base = { from: 'a', fromSessionId: 'a-session', hopChain: ['a'], via: 'pipe' as const };
  await appendPeerQueue(peerRoot, sessionId, { ...base, msgId: 'old-msg', text: 'OLD' + 'x'.repeat(4000), ts: 1 });
  await appendPeerQueue(peerRoot, sessionId, { ...base, msgId: 'new-msg', text: 'NEW', ts: 2 });
  const result = await appendPeerEnvelopes({ content: [] }, deps);
  expect(JSON.stringify(result)).toContain('NEW');
  expect(JSON.stringify(result)).toContain('old-msg');
  expect(JSON.stringify(result)).not.toContain('OLD');
  expect(await readPeerQueue(peerRoot, sessionId)).toEqual([]);
});

it('preserves urgent-first selection while leaving an unshown normal message queued', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'tool-urgent-state-'));
  const peerRoot = mkdtempSync(join(tmpdir(), 'tool-urgent-peers-'));
  const workspace = mkdtempSync(join(tmpdir(), 'tool-urgent-ws-'));
  dirs.push(stateRoot, peerRoot, workspace);
  const deps = {
    stateRoot, workspace,
    env: { XC_MESSAGING_DIR: peerRoot, XC_INJECT_ITEM_CHARS: '1000', XC_INJECT_TOTAL_CHARS: '1000' },
  };
  const sessionId = 'b-session';
  setPeerSessionContext({ sessionId, name: 'b', pid: process.pid, root: peerRoot });
  const base = { from: 'a', fromSessionId: 'a-session', hopChain: ['a'], via: 'pipe' as const };
  await appendPeerQueue(peerRoot, sessionId, { ...base, msgId: 'normal-old-msg', text: 'NORMAL-OLD', ts: 0 });
  await appendPeerQueue(peerRoot, sessionId, { ...base, msgId: 'normal-msg', text: 'NORMAL-NEW', ts: 2 });
  await appendPeerQueue(peerRoot, sessionId, { ...base, msgId: 'urgent-msg', text: 'URGENT' + 'x'.repeat(4000), ts: 1, urgent: true });
  const result = await appendPeerEnvelopes({ content: [] }, deps);
  expect(JSON.stringify(result)).toContain('URGENT');
  expect(JSON.stringify(result)).toContain('normal-msg');
  expect(JSON.stringify(result)).not.toContain('normal-old-msg');
  expect((await readPeerQueue(peerRoot, sessionId)).map((item) => item.msgId)).toEqual(['normal-old-msg']);
});
