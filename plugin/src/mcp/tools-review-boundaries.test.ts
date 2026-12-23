import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { readMailbox } from '../core/mailbox.js';
import { readHeldMessages } from '../core/policy.js';
import { createToolRequest, readToolRequest, updateToolRequest } from '../core/toolledger.js';
import { readApprovalFile, writeApprovalFile } from '../core/toolapproval.js';
import { listHeldPeerMessages, writeHeldPeerMessage } from '../core/peermsg.js';
import { peerAuditLogFile } from '../core/peerdir.js';
import { engineLogFile } from '../core/paths.js';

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
  await createToolRequest(stateRoot, {
    requestId: id, from: 'alice', to: 'bob', tool: 'mcp__probe__ping', reason: 'fixture request',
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

describe('v0.10.12-01 real-link selected-axis gates', () => {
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

  it('list distinguishes unselected and unavailable axes', async () => {
    const teamOnly = await review('alice', { action: 'list', axis: 'team' });
    expect(toolPayload(teamOnly.result)['peer']).toBeUndefined();
    expect(toolPayload(teamOnly.result)['peerError']).toBeUndefined();
    const all = await review('alice', { action: 'list' });
    expect(toolPayload(all.result)['peerError']).toMatchObject({ error: 'not_registered' });
    expect(String(all.result.content[0]?.text)).toContain('peer 轴不可用');
  });
});

describe('v0.10.12-01 real-link approval matrix', () => {
  it('refused with a resultMessageId is final for approve and deny with zero writes', async () => {
    await seedRequest('answered', 'refused');
    await updateToolRequest(stateRoot, 'answered', (l) => ({ ...l, resultMessageId: 'result-one' }));
    const before = await readToolRequest(stateRoot, 'answered');
    for (const action of ['approve', 'deny']) {
      const result = await review('lead', { action, axis: 'approval', id: 'answered' });
      expect(toolPayload(result.result)).toMatchObject({ error: 'request_already_finalized', ledgerState: 'refused' });
      expect(await readToolRequest(stateRoot, 'answered')).toEqual(before);
      expect((await readApprovalFile(stateRoot, 'answered')).status).toBe('missing');
      expect(await readMailbox(stateRoot, 'default', 'alice')).toEqual([]);
    }
  });

  it('refused without a stored result id fails closed for approve and deny', async () => {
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
});

describe('v0.10.12-01 real-link held ownership', () => {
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
