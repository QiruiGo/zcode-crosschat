import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { readMailbox } from '../core/mailbox.js';
import { approvalsFile, engineLogFile, toolRequestFile } from '../core/paths.js';
import { readToolRequest, updateToolRequest } from '../core/toolledger.js';
import { createTeamRelayCore } from './tools-relay.js';
import { payloadOf, type ToolResult } from './protocol.js';
import { readHeldMessages, writeInboundPolicy } from '../core/policy.js';
import type { TeamState } from '../core/types.js';

const TOOL = 'mcp__fixture__probe';
const REQUEST = 'req-gate-receipt';
let root: string;
let stateRoot: string;
let clients: ToolClientConnection[];
let deps: { stateRoot: string; workspace: string; env: Record<string, string> };

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-gate-receipt-');
  stateRoot = join(root, 'state');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
  team.leadKey = 'c';
  team.members.push(
    { key: 'a', sessionId: 'sid-a', role: 'worker', joinedAt: now, lastSeen: now },
    { key: 'b', sessionId: 'sid-b', role: 'worker', joinedAt: now, lastSeen: now },
    { key: 'c', sessionId: 'sid-c', role: 'peer', joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  clients = await Promise.all(['a', 'b', 'c'].map((key) => connectToolClient(deps, { transportSessionId: `conn-${key}` })));
  for (const key of ['a', 'b', 'c']) identityStore.bind(`conn-${key}`, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: `sid-${key}`, role: 'worker', boundAt: now,
  });
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await rm(root, { recursive: true, force: true });
});

async function setMember(key: string, patch: Partial<TeamState['members'][number]>): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  Object.assign(team.members.find((member) => member.key === key)!, patch);
  await writeTeam(stateRoot, team);
}

function request(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'tool_request', requestId: REQUEST, from: 'a', tool: TOOL, args: {}, reason: 'probe', approval: { required: true }, ...overrides });
}

async function seedApproved(): Promise<void> {
  const sent = await callToolWithWire(clients[0]!, 'xc_relay', { to: 'b', msg: request(), delivery: 'mailbox' });
  expect(sent.result.isError, JSON.stringify(toolPayload(sent.result))).not.toBe(true);
  const approved = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
  expect(approved.result.isError, JSON.stringify(toolPayload(approved.result))).not.toBe(true);
}

function result(): string {
  return JSON.stringify({ type: 'tool_result', requestId: REQUEST, from: 'b', tool: TOOL, status: 'ok', result: { pong: true }, ts: 123 });
}

async function issueAndRefuse(): Promise<string> {
  const sent = await callToolWithWire(clients[0]!, 'xc_relay', { to: 'b', msg: request(), delivery: 'mailbox' });
  expect(sent.result.isError, JSON.stringify(toolPayload(sent.result))).not.toBe(true);
  const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
  await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox', id: requestMessage.id });
  const gateReceipt = (await readMailbox(stateRoot, 'default', 'a'))[0]!;
  expect(JSON.parse(gateReceipt.content)).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'approval missing' });
  return gateReceipt.id;
}

async function approveAndRevive(requestMessageId: string): Promise<void> {
  const approval = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
  expect(approval.result.isError, JSON.stringify(toolPayload(approval.result))).not.toBe(true);
  await callToolWithWire(clients[1]!, 'xc_read', { scope: 'mail', id: requestMessageId });
  expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('approved');
}

async function submitHeld(entry: 'guarded' | 'core'): Promise<Record<string, unknown>> {
  const args = { to: 'b', msg: 'held target probe' };
  const coreResponse = entry === 'guarded' ? undefined : await createTeamRelayCore({ ...deps, env: { ...deps.env, XC_INBOUND_MODE: 'hold' } }).xc_message(args, 'conn-a') as ToolResult;
  const wireResponse = coreResponse === undefined ? await callToolWithWire(clients[0]!, 'xc_relay', { ...args, delivery: 'mailbox' }) : undefined;
  return coreResponse !== undefined ? payloadOf(coreResponse) : toolPayload(wireResponse!.result);
}

async function expireAndReviveAfterRollback(): Promise<string[]> {
  await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, expiresAt: Date.now() - 1 }));
  const requestMessageId = (await readMailbox(stateRoot, 'default', 'b'))[0]!.id;
  await callToolWithWire(clients[1]!, 'xc_read', { scope: 'mail', id: requestMessageId });
  expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('expired');
  const now = Date.now();
  await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, expiresAt: now + 60_000 }));
  await writeFile(approvalsFile(stateRoot, REQUEST), JSON.stringify({
    requestId: REQUEST, decision: 'approved', approvedBy: 'lead', decidedAt: now, expiresAt: now + 30_000, tool: TOOL,
  }));
  await callToolWithWire(clients[1]!, 'xc_read', { scope: 'mail', id: requestMessageId });
  expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('approved');
  return (await readMailbox(stateRoot, 'default', 'a'))
    .filter((entry) => JSON.parse(entry.content).type === 'tool_result')
    .map((entry) => entry.id);
}

describe('tool relay gate receipts and approval validation', () => {
  it('creation rejects a custom in-root approval path with the canonical target', async () => {
    const response = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', msg: request({ approval: { required: true, file: join(root, 'custom-approval.json') } }), delivery: 'mailbox',
    });
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'invalid_approval_path', expectedApprovalFile: approvalsFile(stateRoot, REQUEST) });
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(0);
  });

  it.each(['ok', 'refused'] as const)('all gate receipts stay excluded after expiry and clock-rollback revival before a %s result', async (status) => {
    const firstReceiptId = await issueAndRefuse();
    const approval = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(approval.result.isError, JSON.stringify(toolPayload(approval.result))).not.toBe(true);
    const gateReceiptIds = await expireAndReviveAfterRollback();
    expect(gateReceiptIds).toHaveLength(2);
    expect(gateReceiptIds[0]).toBe(firstReceiptId);
    const msg = status === 'ok' ? result() : JSON.stringify({
      type: 'tool_result', requestId: REQUEST, from: 'b', tool: TOOL, status: 'refused', reason: 'approval missing', ts: 123,
    });
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg, delivery: 'mailbox' });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    const ledger = await readToolRequest(stateRoot, REQUEST);
    expect(ledger).toMatchObject({ state: status === 'ok' ? 'executed' : 'refused', resultMessageId: expect.any(String) });
    expect(gateReceiptIds).not.toContain(ledger?.resultMessageId);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result')).toHaveLength(3);
  });

  it('a missing ledger receipt is recorded in a closed tombstone without enabling revival', async () => {
    const sent = await callToolWithWire(clients[0]!, 'xc_relay', { to: 'b', msg: request(), delivery: 'mailbox' });
    expect(sent.result.isError).not.toBe(true);
    const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
    await rm(toolRequestFile(stateRoot, REQUEST), { force: true });
    await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox', id: requestMessage.id });
    const receipt = (await readMailbox(stateRoot, 'default', 'a'))[0]!;
    const ledger = await readToolRequest(stateRoot, REQUEST);
    expect(ledger).toMatchObject({ state: 'expired', decidedBy: 'engine', gateReceiptMessageIds: [receipt.id] });
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(toolPayload(response.result)).toMatchObject({ errorClass: 'request_not_approved' });
  });

  it.each(['truncate', 'delete'] as const)('gate receipt survives engine log %s before approval and an ok result', async (mode) => {
    await issueAndRefuse();
    if (mode === 'truncate') await writeFile(engineLogFile(stateRoot), '');
    else await rm(engineLogFile(stateRoot), { force: true });
    await approveAndRevive((await readMailbox(stateRoot, 'default', 'b'))[0]!.id);
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'executed', resultMessageId: expect.any(String) });
  });

  it.each(['truncate', 'delete'] as const)('a same-shaped executor refusal is new after engine log %s', async (mode) => {
    const gateReceiptId = await issueAndRefuse();
    if (mode === 'truncate') await writeFile(engineLogFile(stateRoot), '');
    else await rm(engineLogFile(stateRoot), { force: true });
    await approveAndRevive((await readMailbox(stateRoot, 'default', 'b'))[0]!.id);
    const response = await callToolWithWire(clients[1]!, 'xc_relay', {
      to: 'a', msg: JSON.stringify({ type: 'tool_result', requestId: REQUEST, from: 'b', tool: TOOL, status: 'refused', reason: 'approval missing', ts: 123 }), delivery: 'mailbox',
    });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    const ledger = await readToolRequest(stateRoot, REQUEST);
    expect(ledger).toMatchObject({ state: 'refused', decidedBy: 'b', resultMessageId: expect.any(String) });
    expect(ledger?.resultMessageId).not.toBe(gateReceiptId);
  });

  it('approval reconciles a landed pending gate receipt before a normal result', async () => {
    const sent = await callToolWithWire(clients[0]!, 'xc_relay', { to: 'b', msg: request(), delivery: 'mailbox' });
    expect(sent.result.isError).not.toBe(true);
    const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
    await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox', id: requestMessage.id });
    const receipt = (await readMailbox(stateRoot, 'default', 'a'))[0]!;
    // Simulate interruption after append and before the formal receipt-set commit.
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({
      ...ledger, gateReceiptPendingMessageId: receipt.id, gateReceiptMessageIds: undefined,
    }));
    const approval = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(approval.result.isError, JSON.stringify(toolPayload(approval.result))).not.toBe(true);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({
      state: 'approved', gateReceiptMessageIds: [receipt.id],
    });
    expect((await readToolRequest(stateRoot, REQUEST))?.gateReceiptPendingMessageId).toBeUndefined();
    await callToolWithWire(clients[1]!, 'xc_read', { scope: 'mail', id: requestMessage.id });
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    expect((await readToolRequest(stateRoot, REQUEST))?.resultMessageId).not.toBe(receipt.id);
  });

  it('result scanning excludes a pending gate receipt id even before reconciliation', async () => {
    await seedApproved();
    const receipt = {
      ...JSON.parse(result()), status: 'refused', reason: 'approval missing', result: undefined,
    };
    const { createMessage } = await import('../core/mailbox.js');
    const { appendMailboxLocked } = await import('../core/mailbox.js');
    const entry = createMessage('b', 'a', JSON.stringify(receipt), { deliveryClaimedAt: Date.now() });
    await appendMailboxLocked(stateRoot, 'default', 'a', entry);
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, gateReceiptPendingMessageId: entry.id }));
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    expect((await readToolRequest(stateRoot, REQUEST))?.resultMessageId).not.toBe(entry.id);
  });

  it('an unwritable audit path does not block gate refusal, revival, or result submission', async () => {
    await rm(engineLogFile(stateRoot), { force: true });
    await mkdir(engineLogFile(stateRoot), { recursive: true });
    const gateReceiptId = await issueAndRefuse();
    expect((await readToolRequest(stateRoot, REQUEST))?.gateReceiptMessageIds).toContain(gateReceiptId);
    await approveAndRevive((await readMailbox(stateRoot, 'default', 'b'))[0]!.id);
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
  });

  it.each([
    ['unparseable JSON', '{bad json', 'approval file malformed (unparseable JSON)'],
    ['not a JSON object', '[]', 'approval file malformed (not a JSON object)'],
    ['invalid fields', '{}', 'approval file malformed (invalid fields:'],
    ['requestId mismatch', JSON.stringify({ requestId: 'other', decision: 'approved', approvedBy: 'lead', decidedAt: Date.now(), expiresAt: Date.now() + 30_000, tool: TOOL }), 'approval file malformed (requestId mismatch)'],
  ])('malformed approval (%s) reports a stable error class', async (_shape, raw, reason) => {
    await seedApproved();
    const before = await readMailbox(stateRoot, 'default', 'a');
    await writeFile(approvalsFile(stateRoot, REQUEST), raw);
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ errorClass: 'approval_file_malformed' });
    expect(String(toolPayload(response.result)['reason'])).toContain(reason);
    expect(await readMailbox(stateRoot, 'default', 'a')).toEqual(before);
  });

  it('a malformed legacy gate receipt collection does not block result submission', async () => {
    await seedApproved();
    const current = (await readToolRequest(stateRoot, REQUEST))!;
    await writeFile(toolRequestFile(stateRoot, REQUEST), JSON.stringify({ ...current, gateReceiptMessageIds: 'legacy-invalid' }));
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'executed' });
  });

  it('a removed requester records the result without writing an unreadable mailbox', async () => {
    await seedApproved();
    await setMember('a', { state: 'removed' });
    const before = await readMailbox(stateRoot, 'default', 'a');
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'not_delivered', messageId: null, frame: 'tool_result' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toEqual(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'executed', decidedBy: 'b' });
  });

  it.each(['a', 'b'] as const)('result submission rechecks that requester/executor %s is still on the roster', async (key) => {
    await seedApproved();
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members = team.members.filter((member) => member.key !== key);
    await writeTeam(stateRoot, team);
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'not_a_member' });
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('approved');
  });

  it.each(['guarded', 'core'] as const)('a provisioning target with an empty session is held through the %s entry', async (entry) => {
    await writeInboundPolicy(stateRoot, 'default', 'hold');
    await setMember('b', { state: 'provisioning', sessionId: '' });
    expect(await submitHeld(entry)).toMatchObject({ delivered: 'held' });
    expect(await readHeldMessages(stateRoot, 'default', 'b')).toHaveLength(1);
  });

  it.each(['guarded', 'core'] as const)('hold does not admit a ready target with an empty session through the %s entry', async (entry) => {
    await writeInboundPolicy(stateRoot, 'default', 'hold');
    await setMember('b', { state: 'ready', sessionId: '' });
    expect(await submitHeld(entry)).toMatchObject({ error: 'identity_stale' });
    expect(await readHeldMessages(stateRoot, 'default', 'b')).toHaveLength(0);
  });

  it.each(['guarded', 'core'] as const)('hold does not admit a removed target through the %s entry', async (entry) => {
    await writeInboundPolicy(stateRoot, 'default', 'hold');
    await setMember('b', { state: 'removed', sessionId: '' });
    expect(await submitHeld(entry)).toMatchObject({ error: 'member_removed' });
    expect(await readHeldMessages(stateRoot, 'default', 'b')).toHaveLength(0);
  });

  it.each(['guarded', 'core'] as const)('a provisioning target with a nonempty session is held through the %s entry', async (entry) => {
    await writeInboundPolicy(stateRoot, 'default', 'hold');
    await setMember('b', { state: 'provisioning', sessionId: 'sid-b' });
    expect(await submitHeld(entry)).toMatchObject({ delivered: 'held' });
    expect(await readHeldMessages(stateRoot, 'default', 'b')).toHaveLength(1);
  });

  it('a canonical approval path remains accepted', async () => {
    const response = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', msg: request({ approval: { required: true, file: approvalsFile(stateRoot, REQUEST) } }), delivery: 'mailbox',
    });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    await mkdir(join(stateRoot, 'approvals'), { recursive: true });
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(1);
  });
});
