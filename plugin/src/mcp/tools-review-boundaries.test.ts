import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { readMailbox, appendMailboxLocked, createMessage } from '../core/mailbox.js';
import { appendHeldMessage, heldInboxFile, readHeldMessages } from '../core/policy.js';
import { createToolRequest, readToolRequest, toolRequestFingerprint, updateToolRequest } from '../core/toolledger.js';
import { readApprovalFile, writeApprovalFile } from '../core/toolapproval.js';
import { listHeldPeerMessages, writeHeldPeerMessage } from '../core/peermsg.js';
import { peerAuditLogFile } from '../core/peerdir.js';
import { engineLogFile } from '../core/paths.js';
import { HISTORICAL_REPLY_EXCERPT_PLACEHOLDER, TOOL_REQUEST_OBSERVATION_PLACEHOLDER } from '../core/mail-summary.js';
import { sweepToolRequestsOnce } from './task-edges.js';

let root: string;
let stateRoot: string;
let peerRoot: string;
let connections: Array<Awaited<ReturnType<typeof connectToolClient>>>;
const sid = (key: string) => `sess-review-${key}`;

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-v01012-review-');
  stateRoot = join(root, 'state');
  peerRoot = join(root, 'peers');
  connections = [];
  const { resetPeerServicesForTests } = await import('./peer-services.js');
  resetPeerServicesForTests();
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now });
  team.members.push(
    { key: 'lead', sessionId: sid('lead'), role: 'peer', joinedAt: now, lastSeen: now },
    { key: 'alice', sessionId: sid('alice'), role: 'worker', joinedAt: now, lastSeen: now },
    { key: 'bob', sessionId: sid('bob'), role: 'worker', joinedAt: now, lastSeen: now },
  );
  team.leadKey = 'lead';
  await writeTeam(stateRoot, team);
});
afterEach(async () => {
  for (const connection of connections) await connection.close();
  rmSync(root, { recursive: true, force: true });
});

async function connect(key: string): Promise<Awaited<ReturnType<typeof connectToolClient>>> {
  const connection = await connectToolClient(
    { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'false' } },
    { transportSessionId: `transport-${key}` },
  );
  connections.push(connection);
  identityStore.bind(`transport-${key}`, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: sid(key), role: 'worker', boundAt: Date.now(),
  });
  return connection;
}
async function review(key: string, args: Record<string, unknown>) {
  const connection = await connect(key);
  return await callToolWithWire(connection, 'xc_review', args);
}
async function registerPeer(): Promise<void> {
  const { writePeerBaseRecord } = await import('../core/peerdir.js');
  const { getPeerServices } = await import('./peer-services.js');
  await writePeerBaseRecord(peerRoot, { sessionId: sid('alice'), cwd: root, pid: process.pid, startedAt: Date.now(), lastSeen: Date.now(), permissionMode: 'prompting', source: null });
  await getPeerServices({ stateRoot, workspace: root, env: { XC_MESSAGING_DIR: peerRoot } }).register({ name: 'alice', sessionId: sid('alice') });
}
async function seedRequest(id: string, state: 'pending' | 'refused' | 'approved' = 'pending') {
  const now = Date.now();
  const content = JSON.stringify({
    type: 'tool_request', requestId: id, from: 'alice', to: 'bob', tool: 'mcp__probe__ping',
    args: {}, reason: 'fixture request', approval: { required: true },
  });
  const message = createMessage('alice', 'bob', content, { deliveryClaimedAt: now });
  await appendMailboxLocked(stateRoot, 'default', 'bob', message);
  await createToolRequest(stateRoot, {
    requestId: id, from: 'alice', to: 'bob', tool: 'mcp__probe__ping', reason: 'fixture request',
    requestMessageId: message.id, requestFingerprint: toolRequestFingerprint(content),
    ttlMs: 60_000, maxResultChars: 1_000, state, createdAt: now, expiresAt: now + 60_000,
  });
}
async function seedApproval(id: string, decision: 'approved' | 'denied' = 'approved') {
  await writeApprovalFile(stateRoot, {
    requestId: id, decision, approvedBy: 'lead', decidedAt: Date.now(), expiresAt: Date.now() + 30_000, tool: 'mcp__probe__ping',
  });
}
async function events() {
  try {
    return readFileSync(engineLogFile(stateRoot), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}
async function peerEvents() {
  try {
    return readFileSync(peerAuditLogFile(peerRoot), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).event ?? JSON.parse(line));
  } catch { return []; }
}
async function peerAuditBytes(): Promise<string | null> {
  try { return readFileSync(peerAuditLogFile(peerRoot), 'utf8'); }
  catch { return null; }
}
async function seedTeamHeld(id: string, content: string) {
  const { appendHeldMessage } = await import('../core/policy.js');
  await appendHeldMessage(stateRoot, 'default', 'alice', held(id, content));
}
async function seedPeerHeld(msgId: string, text: string) {
  await writeHeldPeerMessage(peerRoot, sid('alice'), {
    msgId, from: 'bob', fromSessionId: sid('bob'), hopChain: ['bob'], text, ts: Date.now(), via: 'pipe',
  }, 'fixture');
}

const held = (id: string, content: string) => ({
  id, from: 'bob', to: 'alice', content, ts: Date.now(), deliveryClaimedAt: Date.now(),
});

describe('real-link selected-axis gates', () => {
  it('axis team with omitted ids leaves peer queue and peer audit unchanged', async () => {
    const connection = await connect('alice');
    await registerPeer();
    await seedPeerHeld('peer-only', 'peer held');
    await seedTeamHeld('11111111-1111-4111-8111-111111111111', 'team held');
    const peerAuditBefore = await peerAuditBytes();
    const exchange = await callToolWithWire(connection, 'xc_review', { action: 'accept', axis: 'team' });
    expect(toolPayload(exchange.result)['count']).toBe(1);
    expect(Object.hasOwn(toolPayload(exchange.result), 'peer')).toBe(false);
    expect(exchange.responseBytes).toContain('team held');
    expect(await readHeldMessages(stateRoot, 'default', 'alice')).toEqual([]);
    expect((await readMailbox(stateRoot, 'default', 'alice')).map((m) => m.id)).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect(await listHeldPeerMessages(peerRoot, sid('alice'))).toHaveLength(1);
    expect(await peerAuditBytes()).toBe(peerAuditBefore);
  });

  it('axis peer with omitted ids leaves team queue and team audit unchanged', async () => {
    const connection = await connect('alice');
    await registerPeer();
    await seedPeerHeld('peer-only', 'peer held');
    await seedTeamHeld('11111111-1111-4111-8111-111111111111', 'team held');
    const teamAuditBefore = await events();
    const result = await callToolWithWire(connection, 'xc_review', { action: 'accept', axis: 'peer' });
    expect(toolPayload(result.result)['team']).toMatchObject({ count: 0, messages: [] });
    expect(toolPayload(result.result)['peer']).toBeDefined();
    expect(await listHeldPeerMessages(peerRoot, sid('alice'))).toEqual([]);
    expect((await readHeldMessages(stateRoot, 'default', 'alice')).map((m) => m.id)).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect(await readMailbox(stateRoot, 'default', 'alice')).toEqual([]);
    expect(await events()).toEqual(teamAuditBefore);
  });

  it('empty ids on every held axis is a wire-level no-op with both queues and audits unchanged', async () => {
    const connection = await connect('alice');
    await registerPeer();
    await seedTeamHeld('11111111-1111-4111-8111-111111111111', 'team must remain held');
    await seedPeerHeld('peer-empty', 'peer must remain held');
    for (const axis of ['team', 'peer', 'all']) {
      const beforeTeamAudit = await events();
      const beforePeerAudit = await peerAuditBytes();
      const result = await callToolWithWire(connection, 'xc_review', { action: 'discard', axis, ids: [] });
      expect(toolPayload(result.result)).toMatchObject({ count: 0, messages: [] });
      expect((await readHeldMessages(stateRoot, 'default', 'alice')).map((m) => m.id)).toEqual(['11111111-1111-4111-8111-111111111111']);
      expect((await listHeldPeerMessages(peerRoot, sid('alice'))).map((m) => m.item.msgId)).toEqual(['peer-empty']);
      expect(await events()).toEqual(beforeTeamAudit);
      expect(await peerAuditBytes()).toBe(beforePeerAudit);
    }
  });

  it('explicit batch ids match the key set from real same-shaped individual calls and unknown ids still fail', async () => {
    const connection = await connect('alice');
    await registerPeer();
    await seedPeerHeld('peer-unselected', 'peer must remain held');
    const one = held('11111111-1111-4111-8111-111111111111', 'one');
    const two = held('22222222-2222-4222-8222-222222222222', 'two');
    await seedTeamHeld(one.id, one.content);
    await seedTeamHeld(two.id, two.content);
    const peerAuditBefore = await peerAuditBytes();
    const combined = await callToolWithWire(connection, 'xc_review', { action: 'discard', axis: 'all', ids: [one.id, two.id] });
    expect(toolPayload(combined.result)).toMatchObject({ count: 2 });
    const batchIds = (toolPayload(combined.result)['messages'] as Array<{ id: string }>).map((m) => m.id).sort();
    expect((await listHeldPeerMessages(peerRoot, sid('alice'))).map((m) => m.item.msgId)).toEqual(['peer-unselected']);
    expect(await peerAuditBytes()).toBe(peerAuditBefore);

    await seedTeamHeld(one.id, one.content);
    await seedTeamHeld(two.id, two.content);
    const individualIds: string[] = [];
    for (const id of [one.id, two.id]) {
      const single = await callToolWithWire(connection, 'xc_review', { action: 'discard', axis: 'team', ids: [id] });
      expect(toolPayload(single.result)).toMatchObject({ count: 1 });
      individualIds.push(...(toolPayload(single.result)['messages'] as Array<{ id: string }>).map((m) => m.id));
    }
    expect(individualIds.sort()).toEqual(batchIds);

    const unknown = await callToolWithWire(connection, 'xc_review', { action: 'accept', axis: 'team', ids: ['33333333-3333-4333-8333-333333333333'] });
    expect(toolPayload(unknown.result)).toMatchObject({ error: 'unknown_id' });
    const badAxis = await callToolWithWire(connection, 'xc_review', { action: 'accept', axis: 'approval', ids: [] });
    expect(toolPayload(badAxis.result)).toMatchObject({ error: 'invalid_params' });
  });

  it('cross-axis ids are rejected by the explicitly selected axis without modifying either queue', async () => {
    const connection = await connect('alice');
    await registerPeer();
    const teamId = '11111111-1111-4111-8111-111111111111';
    await seedTeamHeld(teamId, 'team held');
    await seedPeerHeld('peer-only', 'peer held');
    const wrongTeamAxis = await callToolWithWire(connection, 'xc_review', { action: 'discard', axis: 'team', ids: ['peer-only'] });
    expect(toolPayload(wrongTeamAxis.result)).toMatchObject({ error: 'unknown_id', id: 'peer-only' });
    const wrongPeerAxis = await callToolWithWire(connection, 'xc_review', { action: 'discard', axis: 'peer', ids: [teamId] });
    expect(toolPayload(wrongPeerAxis.result)).toMatchObject({ error: 'unknown_id', id: teamId });
    expect((await readHeldMessages(stateRoot, 'default', 'alice')).map((m) => m.id)).toEqual([teamId]);
    expect((await listHeldPeerMessages(peerRoot, sid('alice'))).map((m) => m.item.msgId)).toEqual(['peer-only']);
  });

  it('the same id on both axes is ambiguous until an explicit axis disambiguates it', async () => {
    const connection = await connect('alice');
    await registerPeer();
    const shared = '11111111-1111-4111-8111-111111111111';
    await seedTeamHeld(shared, 'team held');
    await seedPeerHeld(shared, 'peer held');
    const beforeTeamAudit = await events();
    const beforePeerAudit = await peerAuditBytes();
    const ambiguous = await callToolWithWire(connection, 'xc_review', { action: 'discard', ids: [shared] });
    expect(toolPayload(ambiguous.result)).toMatchObject({ error: 'ambiguous_id', id: shared });
    expect((await readHeldMessages(stateRoot, 'default', 'alice')).map((m) => m.id)).toEqual([shared]);
    expect((await listHeldPeerMessages(peerRoot, sid('alice'))).map((m) => m.item.msgId)).toEqual([shared]);
    expect(await events()).toEqual(beforeTeamAudit);
    expect(await peerAuditBytes()).toBe(beforePeerAudit);

    const disambiguated = await callToolWithWire(connection, 'xc_review', { action: 'discard', axis: 'team', ids: [shared] });
    expect(toolPayload(disambiguated.result)).toMatchObject({ count: 1 });
    expect(await readHeldMessages(stateRoot, 'default', 'alice')).toEqual([]);
    expect((await listHeldPeerMessages(peerRoot, sid('alice'))).map((m) => m.item.msgId)).toEqual([shared]);
  });

  it('all with omitted ids executes both axes, while omitted axis handles both', async () => {
    for (const args of [{ axis: 'all' }, {}]) {
      const connection = await connect('alice');
      await registerPeer();
      const { appendHeldMessage } = await import('../core/policy.js');
      const message = held('11111111-1111-4111-8111-111111111111', 'team held');
      await appendHeldMessage(stateRoot, 'default', 'alice', message);
      await writeHeldPeerMessage(peerRoot, sid('alice'), { msgId: 'peer-all', from: 'bob', fromSessionId: sid('bob'), hopChain: ['bob'], text: 'peer held', ts: Date.now(), via: 'pipe' }, 'fixture');
      const result = await callToolWithWire(connection, 'xc_review', { action: 'accept', ...args });
      expect(toolPayload(result.result)['team']).toMatchObject({ count: 1 });
      expect(toolPayload(result.result)['peer']).toBeDefined();
      expect(await listHeldPeerMessages(peerRoot, sid('alice'))).toEqual([]);
    }
  });

  it('team list audits invalid held stamps without copying the message or original fields', async () => {
    const marker = 'fixture-private-body';
    const credential = 'sk-' + 'live-REVIEW-0123456789';
    const excerpt = 'fixture-private-reply-excerpt';
    const invalid = {
      ...held('held-invalid-stamp', `${marker} ${credential} ${excerpt}`),
      deliveredAt: 8640000000000001,
      replyTo: 'fixture-original-reply-to',
      replyToExcerpt: excerpt,
    };
    mkdirSync(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
    writeFileSync(heldInboxFile(stateRoot, 'default', 'alice'), `${JSON.stringify(invalid)}\n`, 'utf8');

    const result = await review('alice', { action: 'list', axis: 'team' });
    expect(toolPayload(result.result)).toMatchObject({ count: 0, messages: [] });
    const malformed = (await events()).filter((event) => event.event === 'malformed-line');
    expect(malformed).toHaveLength(1);
    expect(malformed[0]).toMatchObject({ file: heldInboxFile(stateRoot, 'default', 'alice'), lineNo: 1, error: 'invalid item shape' });
    const audit = readFileSync(engineLogFile(stateRoot), 'utf8');
    for (const sensitive of [marker, credential, excerpt, invalid.id, invalid.replyTo]) {
      expect(audit).not.toContain(sensitive);
    }
    expect(await readHeldMessages(stateRoot, 'default', 'alice')).toEqual([]);
  });

  it('team review lists and accepts legacy held messages with null optional stamps', async () => {
    const message = {
      ...held('held-null-stamps', 'legacy held message'),
      deliveredAt: null,
      consumedAt: null,
      readAt: null,
      discardedAt: null,
      deliveryClaimedAt: null,
    };
    mkdirSync(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
    writeFileSync(heldInboxFile(stateRoot, 'default', 'alice'), `${JSON.stringify(message)}\n`, 'utf8');

    const listed = await review('alice', { action: 'list', axis: 'team' });
    expect(toolPayload(listed.result)).toMatchObject({ count: 1, messages: [{ msgId: message.id, from: message.from, ts: message.ts }] });
    expect((toolPayload(listed.result)['messages'] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('content');
    expect(await readHeldMessages(stateRoot, 'default', 'alice')).toHaveLength(1);

    const accepted = await review('alice', { action: 'accept', axis: 'team', ids: [message.id] });
    expect(toolPayload(accepted.result)).toMatchObject({ count: 1, messages: [{ id: message.id }] });
    expect((await readMailbox(stateRoot, 'default', 'alice')).map((entry) => entry.id)).toEqual([message.id]);
  });

  it('list distinguishes unselected and unavailable axes', async () => {
    const teamOnly = await review('alice', { action: 'list', axis: 'team' });
    expect(toolPayload(teamOnly.result)['peer']).toBeUndefined();
    expect(toolPayload(teamOnly.result)['peerError']).toBeUndefined();
    const all = await review('alice', { action: 'list' });
    expect(toolPayload(all.result)['peerError']).toMatchObject({ error: 'not_registered' });
    expect(String(all.result.content[0]?.text)).toContain('peer 轴不可用');
  });

  it('stale team identity rejects an explicit peer id before the peer axis can modify its queue', async () => {
    const connection = await connect('alice');
    await registerPeer();
    await seedPeerHeld('peer-before-identity', 'peer must remain held');
    const team = await readTeam(stateRoot, 'default');
    team!.members.find((m) => m.key === 'alice')!.sessionId = 'sess-review-new-alice';
    await writeTeam(stateRoot, team!);
    const peerAuditBefore = await peerAuditBytes();
    const result = await callToolWithWire(connection, 'xc_review', {
      action: 'accept', axis: 'all', ids: ['peer-before-identity'],
    });
    expect(toolPayload(result.result)).toMatchObject({ error: 'identity_stale' });
    expect((await listHeldPeerMessages(peerRoot, sid('alice'))).map((m) => m.item.msgId)).toEqual(['peer-before-identity']);
    expect(await peerAuditBytes()).toBe(peerAuditBefore);
  });

  it('stale team identity returns identity_stale for an old held id instead of unknown_id', async () => {
    const connection = await connect('alice');
    const oldHeldId = '11111111-1111-4111-8111-111111111111';
    await seedTeamHeld(oldHeldId, 'old holder held body');
    const team = await readTeam(stateRoot, 'default');
    team!.members.find((m) => m.key === 'alice')!.sessionId = 'sess-review-new-alice';
    await writeTeam(stateRoot, team!);
    const result = await callToolWithWire(connection, 'xc_review', {
      action: 'accept', axis: 'team', ids: [oldHeldId],
    });
    expect(toolPayload(result.result)).toMatchObject({ error: 'identity_stale' });
    expect(toolPayload(result.result)['error']).not.toBe('unknown_id');
  });

  it('list redacts every persisted reply excerpt and legacy held tool_request body', async () => {
    const { appendHeldMessage } = await import('../core/policy.js');
    const requestBody = JSON.stringify({
      type: 'tool_request', requestId: 'held-request', from: 'bob', to: 'alice',
      tool: 'mcp__probe__ping', args: { secret: 'held-args-secret' }, reason: 'held-reason-secret',
    });
    await appendHeldMessage(stateRoot, 'default', 'alice', {
      ...held('11111111-1111-4111-8111-111111111111', requestBody),
      replyToExcerpt: 'persisted-reply-secret',
    });
    await seedTeamHeld('22222222-2222-4222-8222-222222222222', 'ordinary held body');
    const result = await review('alice', { action: 'list', axis: 'team' });
    const payload = toolPayload(result.result);
    const messages = payload['team'] as { messages: Array<Record<string, unknown>> };
    expect(messages.messages[0]).toMatchObject({
      content: TOOL_REQUEST_OBSERVATION_PLACEHOLDER,
      replyToExcerpt: HISTORICAL_REPLY_EXCERPT_PLACEHOLDER,
    });
    expect(JSON.stringify(payload)).not.toContain('held-args-secret');
    expect(JSON.stringify(payload)).not.toContain('held-reason-secret');
    expect(JSON.stringify(payload)).not.toContain('persisted-reply-secret');
    expect(messages.messages[1]).toMatchObject({ content: 'ordinary held body' });
  });

  it('accept and discard responses redact held excerpts and request bodies while approved delivery keeps the original', async () => {
    const { appendHeldMessage } = await import('../core/policy.js');
    const connection = await connect('alice');
    for (const action of ['accept', 'discard'] as const) {
      const requestId = `echo-${action}`;
      const msgId = action === 'accept'
        ? '11111111-1111-4111-8111-111111111111'
        : '22222222-2222-4222-8222-222222222222';
      const argsSecret = `${action}-args-secret`;
      const excerptSecret = `${action}-excerpt-secret`;
      const reasonSecret = `${action}-reason-secret`;
      const content = JSON.stringify({
        type: 'tool_request', requestId, from: 'bob', to: 'alice',
        tool: 'mcp__probe__ping', args: { secret: argsSecret }, reason: reasonSecret,
      });
      await createToolRequest(stateRoot, {
        requestId, from: 'bob', to: 'alice', tool: 'mcp__probe__ping', reason: reasonSecret,
        requestMessageId: msgId, requestFingerprint: toolRequestFingerprint(content),
        ttlMs: 60_000, maxResultChars: 1_000, state: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      });
      await appendHeldMessage(stateRoot, 'default', 'alice', {
        ...held(msgId, content), replyToExcerpt: excerptSecret,
      });
      const mailboxBefore = await readMailbox(stateRoot, 'default', 'alice');
      const result = await callToolWithWire(connection, 'xc_review', { action, axis: 'team', ids: [msgId] });
      expect(result.responseBytes).not.toContain(argsSecret);
      expect(result.responseBytes).not.toContain(excerptSecret);
      expect(result.responseBytes).not.toContain(reasonSecret);
      const payload = toolPayload(result.result);
      expect(JSON.stringify(payload)).not.toContain(argsSecret);
      expect(JSON.stringify(payload)).not.toContain(excerptSecret);
      expect(JSON.stringify(payload)).not.toContain(reasonSecret);
      const topLevel = payload['messages'] as Array<Record<string, unknown>>;
      const team = payload['team'] as { messages: Array<Record<string, unknown>> };
      for (const message of [topLevel[0], team.messages[0]]) {
        expect(message).toMatchObject({
          content: TOOL_REQUEST_OBSERVATION_PLACEHOLDER,
          replyToExcerpt: HISTORICAL_REPLY_EXCERPT_PLACEHOLDER,
        });
      }
      expect(await readHeldMessages(stateRoot, 'default', 'alice')).toEqual([]);
      if (action === 'discard') {
        expect(await readMailbox(stateRoot, 'default', 'alice')).toEqual(mailboxBefore);
        continue;
      }
      const delivered = await readMailbox(stateRoot, 'default', 'alice');
      expect(delivered).toHaveLength(1);
      expect(delivered[0]!.content).toContain(argsSecret);
      const gated = await callToolWithWire(connection, 'xc_read', { scope: 'inbox' });
      expect(gated.responseBytes).not.toContain(argsSecret);
      expect(gated.responseBytes).not.toContain(excerptSecret);
      await seedApproval(requestId);
      const approved = await callToolWithWire(connection, 'xc_read', { scope: 'mail', id: delivered[0]!.id });
      expect(approved.responseBytes).toContain(argsSecret);
    }
  });
});

describe('real-link approval matrix', () => {
  it('refused with a resultMessageId is final for approve and deny with zero writes', async () => {
    await seedRequest('answered', 'refused');
    await updateToolRequest(stateRoot, 'answered', (l) => ({ ...l, decidedBy: 'bob', resultMessageId: 'result-one' }));
    const before = await readToolRequest(stateRoot, 'answered');
    for (const action of ['approve', 'deny']) {
      const result = await review('lead', { action, axis: 'approval', id: 'answered' });
      expect(toolPayload(result.result)).toMatchObject({ error: 'request_already_finalized', ledgerState: 'refused' });
      expect(await readToolRequest(stateRoot, 'answered')).toEqual(before);
      expect((await readApprovalFile(stateRoot, 'answered')).status).toBe('missing');
      expect(await readMailbox(stateRoot, 'default', 'alice')).toEqual([]);
    }
  });

  it('an executor refusal without a stored result can be approved again', async () => {
    await seedRequest('executor-reopen', 'refused');
    await updateToolRequest(stateRoot, 'executor-reopen', (l) => ({
      ...l, decidedBy: 'bob', decisionReason: 'declined', resultMessageId: undefined,
    }));
    const result = await review('lead', { action: 'approve', axis: 'approval', id: 'executor-reopen' });
    expect(toolPayload(result.result)).toMatchObject({ decision: 'approved', approvedBy: 'lead', ledgerState: 'approved' });
    expect(await readToolRequest(stateRoot, 'executor-reopen')).toMatchObject({ state: 'approved', decidedBy: 'lead' });
  });

  it('refused without provenance or a stored result fails closed for approve and deny', async () => {
    await seedRequest('reopen');
    await updateToolRequest(stateRoot, 'reopen', (l) => ({ ...l, state: 'refused', resultMessageId: undefined }));
    const before = await readToolRequest(stateRoot, 'reopen');
    expect(toolPayload((await review('lead', { action: 'approve', id: 'reopen' })).result)).toMatchObject({ error: 'request_already_finalized', ledgerState: 'refused' });
    await seedRequest('reopen-deny', 'refused');
    const deniedBefore = await readToolRequest(stateRoot, 'reopen-deny');
    expect(toolPayload((await review('bob', { action: 'deny', id: 'reopen-deny' })).result)).toMatchObject({ error: 'request_already_finalized', ledgerState: 'refused' });
    expect(await readToolRequest(stateRoot, 'reopen')).toEqual(before);
    expect(await readToolRequest(stateRoot, 'reopen-deny')).toEqual(deniedBefore);
  });

  it('a gate refusal without a stored result remains reopenable for approve and deny', async () => {
    await seedRequest('gate-reopen', 'refused');
    await updateToolRequest(stateRoot, 'gate-reopen', (l) => ({
      ...l, decidedBy: 'gate', decisionReason: 'approval missing', resultMessageId: undefined,
    }));
    expect(toolPayload((await review('lead', { action: 'approve', id: 'gate-reopen' })).result)).toMatchObject({ decision: 'approved', ledgerState: 'approved' });
    await seedRequest('gate-reopen-deny', 'refused');
    await updateToolRequest(stateRoot, 'gate-reopen-deny', (l) => ({
      ...l, decidedBy: 'gate', decisionReason: 'approval missing', resultMessageId: undefined,
    }));
    expect(toolPayload((await review('bob', { action: 'deny', id: 'gate-reopen-deny' })).result)).toMatchObject({ decision: 'denied', ledgerState: 'denied' });
  });

  it('pending may be denied by a member but an existing valid approval requires the current lead to revoke', async () => {
    await seedRequest('pending-deny');
    expect(toolPayload((await review('bob', { action: 'deny', id: 'pending-deny' })).result)['decision']).toBe('denied');
    await seedRequest('approved');
    await seedApproval('approved');
    await updateToolRequest(stateRoot, 'approved', (l) => ({ ...l, state: 'approved' }));
    const before = readFileSync(join(stateRoot, 'approvals', 'approved.json'), 'utf8');
    const denied = await review('bob', { action: 'deny', id: 'approved' });
    expect(toolPayload(denied.result)).toMatchObject({ error: 'not_lead', leadKey: 'lead' });
    expect(readFileSync(join(stateRoot, 'approvals', 'approved.json'), 'utf8')).toBe(before);
    expect((await readToolRequest(stateRoot, 'approved'))?.state).toBe('approved');
    expect(toolPayload((await review('lead', { action: 'deny', id: 'approved' })).result)['decision']).toBe('denied');
  });

  it('the write point independently rejects non-canonical targets, including outside, relative, other-request, and unsafe-id paths', async () => {
    await seedRequest('canonical');
    const outside = join(root, 'outside-approval.json');
    const relative = 'approvals/canonical.json';
    const otherRequest = join(stateRoot, 'approvals', 'other.json');
    for (const file of [outside, relative, otherRequest]) {
      await updateToolRequest(stateRoot, 'canonical', (l) => ({ ...l, approvalFile: file }));
      const result = await review('lead', { action: 'approve', id: 'canonical' });
      expect(toolPayload(result.result)['error']).toBe('invalid_approval_path');
      expect(await readToolRequest(stateRoot, 'canonical')).toMatchObject({ state: 'pending' });
      expect(existsSync(join(stateRoot, 'approvals', 'canonical.json'))).toBe(false);
      expect(existsSync(outside)).toBe(false);
      expect(existsSync(otherRequest)).toBe(false);
      await expect(writeApprovalFile(stateRoot, {
        requestId: 'canonical', decision: 'approved', approvedBy: 'lead', decidedAt: Date.now(), expiresAt: Date.now() + 1_000, tool: 't',
      }, file)).rejects.toThrow('canonical');
    }

    for (const requestId of ['../escape', '..\\escape', 'nested/id', '.', '..']) {
      await expect(writeApprovalFile(stateRoot, {
        requestId, decision: 'approved', approvedBy: 'lead', decidedAt: Date.now(), expiresAt: Date.now() + 1_000, tool: 't',
      })).rejects.toThrow('canonical');
    }
    expect(existsSync(join(stateRoot, 'escape.json'))).toBe(false);
    expect(existsSync(join(stateRoot, 'approvals', 'nested'))).toBe(false);
  });

  it('legacy custom paths remain readable by the gate but the tool refuses to write them', async () => {
    await seedRequest('legacy');
    const legacy = join(stateRoot, 'approvals', 'legacy-custom.json');
    await writeApprovalFile(stateRoot, {
      requestId: 'legacy', decision: 'approved', approvedBy: 'lead', decidedAt: Date.now(), expiresAt: Date.now() + 30_000, tool: 'mcp__probe__ping',
    });
    const { rename } = await import('node:fs/promises');
    await rename(join(stateRoot, 'approvals', 'legacy.json'), legacy);
    await updateToolRequest(stateRoot, 'legacy', (l) => ({ ...l, approvalFile: legacy, state: 'approved' }));
    expect((await readApprovalFile(stateRoot, 'legacy', legacy)).status).toBe('ok');
    const before = readFileSync(legacy, 'utf8');
    const result = await review('lead', { action: 'deny', id: 'legacy' });
    expect(toolPayload(result.result)['error']).toBe('invalid_approval_path');
    expect(readFileSync(legacy, 'utf8')).toBe(before);
  });

  it('a gate refusal without a stored result lets a non-lead member deny', async () => {
    await seedRequest('gate-refused-deny', 'refused');
    await updateToolRequest(stateRoot, 'gate-refused-deny', (l) => ({
      ...l, decidedBy: 'gate', decisionReason: 'approval missing', resultMessageId: undefined,
    }));
    const result = await review('bob', { action: 'deny', id: 'gate-refused-deny' });
    expect(toolPayload(result.result)).toMatchObject({ decision: 'denied', approvedBy: 'bob', ledgerState: 'denied' });
  });

  it('approved ledger with an expired approval lets a non-lead member deny', async () => {
    await seedRequest('approved-expired-deny', 'approved');
    await writeApprovalFile(stateRoot, {
      requestId: 'approved-expired-deny', decision: 'approved', approvedBy: 'lead', decidedAt: Date.now() - 60_000,
      expiresAt: Date.now() - 1_000, tool: 'mcp__probe__ping',
    });
    const result = await review('bob', { action: 'deny', id: 'approved-expired-deny' });
    expect(toolPayload(result.result)).toMatchObject({ decision: 'denied', approvedBy: 'bob', ledgerState: 'denied' });
  });

  it('approved ledger with a missing approval file lets a non-lead member deny', async () => {
    await seedRequest('approved-missing-deny', 'approved');
    const result = await review('bob', { action: 'deny', id: 'approved-missing-deny' });
    expect(toolPayload(result.result)).toMatchObject({ decision: 'denied', approvedBy: 'bob', ledgerState: 'denied' });
  });

  it('approved ledger with a malformed approval file lets a non-lead member deny', async () => {
    await seedRequest('approved-malformed-deny', 'approved');
    mkdirSync(join(stateRoot, 'approvals'), { recursive: true });
    writeFileSync(join(stateRoot, 'approvals', 'approved-malformed-deny.json'), '{not-json', 'utf8');
    const result = await review('bob', { action: 'deny', id: 'approved-malformed-deny' });
    expect(toolPayload(result.result)).toMatchObject({ decision: 'denied', approvedBy: 'bob', ledgerState: 'denied' });
  });

  it('approved ledger with a valid approval still requires the current lead to deny', async () => {
    await seedRequest('approved-valid-deny', 'approved');
    await seedApproval('approved-valid-deny');
    const result = await review('bob', { action: 'deny', id: 'approved-valid-deny' });
    expect(toolPayload(result.result)).toMatchObject({ error: 'not_lead', leadKey: 'lead' });
    expect((await readToolRequest(stateRoot, 'approved-valid-deny'))?.state).toBe('approved');
  });
});

describe('real-link approval party membership', () => {
  it('approve and deny refuse when either request party is absent or removed', async () => {
    const baseTeam = await readTeam(stateRoot, 'default');
    for (const party of ['from', 'to'] as const) {
      for (const lifecycle of ['absent', 'removed'] as const) {
        for (const action of ['approve', 'deny'] as const) {
          const requestId = `${party}-${lifecycle}-${action}`;
          await seedRequest(requestId);
          const team = structuredClone(baseTeam!);
          const memberKey = party === 'from' ? 'alice' : 'bob';
          if (lifecycle === 'absent') team!.members = team!.members.filter((m) => m.key !== memberKey);
          else team!.members.find((m) => m.key === memberKey)!.state = 'removed';
          await writeTeam(stateRoot, team!);
          const before = await readToolRequest(stateRoot, requestId);
          const result = await review('lead', { action, axis: 'approval', id: requestId });
          expect(toolPayload(result.result)).toMatchObject({ error: 'request_party_not_member', requestId, party, memberKey });
          expect(await readToolRequest(stateRoot, requestId)).toEqual(before);
          expect((await readApprovalFile(stateRoot, requestId)).status).toBe('missing');
        }
      }
    }
  });
});

describe('real-link legacy approval path listing', () => {
  it('rejects the state root itself as an approval path in the queue and tool-track approval', async () => {
    await seedRequest('approval-root-directory');
    await updateToolRequest(stateRoot, 'approval-root-directory', (ledger) => ({ ...ledger, approvalFile: stateRoot }));
    const listed = await review('alice', { action: 'list', axis: 'approval' });
    const rows = toolPayload(listed.result)['rows'] as Array<Record<string, unknown>>;
    expect(rows.find((row) => row['requestId'] === 'approval-root-directory')).toMatchObject({
      approvable: false,
      bindingReason: 'invalid_approval_path',
      approvalPathCanonical: false,
      approvalPathStatus: 'malformed',
    });
    const response = await review('lead', { action: 'approve', axis: 'approval', id: 'approval-root-directory' });
    expect(toolPayload(response.result)).toMatchObject({ error: 'invalid_approval_path', requestId: 'approval-root-directory' });
    expect(await readToolRequest(stateRoot, 'approval-root-directory')).toMatchObject({ state: 'pending' });
  });

  it('rejects an existing directory inside the state root as a legacy approval path', async () => {
    await seedRequest('approval-existing-directory');
    const directory = join(stateRoot, 'approvals');
    mkdirSync(directory, { recursive: true });
    await updateToolRequest(stateRoot, 'approval-existing-directory', (ledger) => ({ ...ledger, approvalFile: directory }));
    const listed = await review('alice', { action: 'list', axis: 'approval' });
    const rows = toolPayload(listed.result)['rows'] as Array<Record<string, unknown>>;
    expect(rows.find((row) => row['requestId'] === 'approval-existing-directory')).toMatchObject({
      approvable: false,
      bindingReason: 'invalid_approval_path',
      approvalPathCanonical: false,
      approvalPathStatus: 'malformed',
    });
    const response = await review('lead', { action: 'approve', axis: 'approval', id: 'approval-existing-directory' });
    expect(toolPayload(response.result)).toMatchObject({ error: 'invalid_approval_path', requestId: 'approval-existing-directory' });
    expect(await readToolRequest(stateRoot, 'approval-existing-directory')).toMatchObject({ state: 'pending' });
  });

  it('keeps legacy custom-path rows and reports missing, malformed, approved, or denied status', async () => {
    mkdirSync(join(stateRoot, 'approvals'), { recursive: true });
    const cases = [
      { id: 'legacy-missing', status: 'missing' },
      { id: 'legacy-malformed', status: 'malformed', bytes: '{not-json' },
      { id: 'legacy-approved', status: 'ok', decision: 'approved' },
      { id: 'legacy-denied', status: 'ok', decision: 'denied' },
    ] as const;
    for (const item of cases) {
      await seedRequest(item.id);
      const file = join(stateRoot, 'approvals', `${item.id}-custom.json`);
      await updateToolRequest(stateRoot, item.id, (l) => ({ ...l, approvalFile: file }));
      if ('bytes' in item) writeFileSync(file, item.bytes, 'utf8');
      if ('decision' in item) writeFileSync(file, JSON.stringify({
        requestId: item.id, decision: item.decision, approvedBy: 'lead', decidedAt: Date.now(),
        expiresAt: Date.now() + 30_000, tool: 'mcp__probe__ping',
      }), 'utf8');
    }
    const result = await review('alice', { action: 'list', axis: 'approval' });
    const rows = toolPayload(result.result)['rows'] as Array<Record<string, unknown>>;
    for (const item of cases) {
      const row = rows.find((candidate) => candidate['requestId'] === item.id);
      expect(row, item.id).toMatchObject({
        requestId: item.id,
        approvalPathCanonical: false,
        approvalPathStatus: item.status,
        ...('decision' in item ? { approvalDecision: item.decision } : {}),
      });
      expect(String(row!['approveHow'])).toContain('file-track');
    }
  });
  it('keeps an in-flight legacy custom approval file and its ok listing across a sweep', async () => {
    const now = Date.now();
    mkdirSync(join(stateRoot, 'approvals'), { recursive: true });
    await seedRequest('legacy-approved-sweep');
    const file = join(stateRoot, 'approvals', 'legacy-approved-sweep-custom.json');
    await updateToolRequest(stateRoot, 'legacy-approved-sweep', (ledger) => ({
      ...ledger, expiresAt: now + 60_000, approvalFile: file,
    }));
    writeFileSync(file, JSON.stringify({
      requestId: 'legacy-approved-sweep', decision: 'approved', approvedBy: 'lead', decidedAt: now,
      expiresAt: now + 30_000, tool: 'mcp__probe__ping',
    }), 'utf8');
    const listed = await review('alice', { action: 'list', axis: 'approval' });
    const rows = toolPayload(listed.result)['rows'] as Array<Record<string, unknown>>;
    expect(rows.find((row) => row['requestId'] === 'legacy-approved-sweep')).toMatchObject({ approvalPathStatus: 'ok' });

    const swept = await sweepToolRequestsOnce({ stateRoot, workspace: root, env: {} }, now);

    expect(swept).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(file)).toBe(true);
    expect((await readToolRequest(stateRoot, 'legacy-approved-sweep'))?.state).toBe('pending');
    const after = await review('alice', { action: 'list', axis: 'approval' });
    const afterRows = toolPayload(after.result)['rows'] as Array<Record<string, unknown>>;
    expect(afterRows.find((row) => row['requestId'] === 'legacy-approved-sweep')).toMatchObject({ approvalPathStatus: 'ok' });
  });

  it.skipIf(process.platform !== 'win32')('keeps a legacy approval whose actual filename casing differs across a sweep', async () => {
    const now = Date.now();
    mkdirSync(join(stateRoot, 'approvals'), { recursive: true });
    await seedRequest('legacy-case-sweep');
    const file = join(stateRoot, 'approvals', 'Legacy-Case-Sweep-Custom.json');
    await updateToolRequest(stateRoot, 'legacy-case-sweep', (ledger) => ({
      ...ledger, expiresAt: now + 60_000, approvalFile: join(dirname(file), basename(file).toLowerCase()),
    }));
    writeFileSync(file, JSON.stringify({
      requestId: 'legacy-case-sweep', decision: 'approved', approvedBy: 'lead', decidedAt: now,
      expiresAt: now + 30_000, tool: 'mcp__probe__ping',
    }), 'utf8');
    const listed = await review('alice', { action: 'list', axis: 'approval' });
    const rows = toolPayload(listed.result)['rows'] as Array<Record<string, unknown>>;
    expect(rows.find((row) => row['requestId'] === 'legacy-case-sweep')).toMatchObject({ approvalPathStatus: 'ok' });

    const swept = await sweepToolRequestsOnce({ stateRoot, workspace: root, env: {} }, now);

    expect(swept).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(file)).toBe(true);
    expect((await readToolRequest(stateRoot, 'legacy-case-sweep'))?.state).toBe('pending');
    const after = await review('alice', { action: 'list', axis: 'approval' });
    const afterRows = toolPayload(after.result)['rows'] as Array<Record<string, unknown>>;
    expect(afterRows.find((row) => row['requestId'] === 'legacy-case-sweep')).toMatchObject({ approvalPathStatus: 'ok' });
  });

  it.skipIf(process.platform !== 'win32')('keeps a pending canonical approval whose filename casing differs across a sweep', async () => {
    const now = Date.now();
    mkdirSync(join(stateRoot, 'approvals'), { recursive: true });
    await seedRequest('legacy-case-canonical');
    const file = join(stateRoot, 'approvals', 'Legacy-Case-Canonical.json');
    writeFileSync(file, JSON.stringify({
      requestId: 'legacy-case-canonical', decision: 'approved', approvedBy: 'lead', decidedAt: now,
      expiresAt: now + 30_000, tool: 'mcp__probe__ping',
    }), 'utf8');
    expect(await readApprovalFile(stateRoot, 'legacy-case-canonical')).toMatchObject({ status: 'ok' });
    const listed = await review('alice', { action: 'list', axis: 'approval' });
    const rows = toolPayload(listed.result)['rows'] as Array<Record<string, unknown>>;
    // 已有有效标准审批的 pending 请求不属于待批清单；读取状态单独核对。
    expect(rows.find((row) => row['requestId'] === 'legacy-case-canonical')).toBeUndefined();

    const swept = await sweepToolRequestsOnce({ stateRoot, workspace: root, env: {} }, now);

    expect(swept).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(file)).toBe(true);
    expect((await readToolRequest(stateRoot, 'legacy-case-canonical'))?.state).toBe('pending');
    expect(await readApprovalFile(stateRoot, 'legacy-case-canonical')).toMatchObject({ status: 'ok' });
  });
});

describe('real-link held ownership', () => {
  it('same-name reprovision makes the old list refuse instead of exposing the new holder held body', async () => {
    const { appendHeldMessage } = await import('../core/policy.js');
    await appendHeldMessage(stateRoot, 'default', 'alice', held('11111111-1111-4111-8111-111111111111', 'new holder private body'));
    const team = await readTeam(stateRoot, 'default');
    team!.members.find((m) => m.key === 'alice')!.sessionId = 'sess-review-new-alice';
    await writeTeam(stateRoot, team!);
    const old = await review('alice', { action: 'list', axis: 'team' });
    const payload = toolPayload(old.result);
    expect(old.result.isError).toBe(true);
    expect(JSON.stringify(payload)).not.toContain('new holder private body');
    expect(JSON.stringify(payload)).toContain('identity_stale');
  });
});
