import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { readMailbox } from '../core/mailbox.js';
import { cleanupToolArtifacts, readToolRequest, updateToolRequest } from '../core/toolledger.js';
import { approvalsFile, engineLogFile, inboxFile, toolRequestFile } from '../core/paths.js';
import { readJsonl } from '../core/jsonl.js';

const TOOL = 'mcp__fixture__result-retry';
const REQUEST = 'req-result-retry';
let root: string;
let stateRoot: string;
let clients: ToolClientConnection[];
let deps: { stateRoot: string; workspace: string; env: Record<string, string> };

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-result-retry-');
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

function request(): string {
  return JSON.stringify({ type: 'tool_request', requestId: REQUEST, from: 'a', tool: TOOL, args: {}, reason: 'retry probe', approval: { required: true } });
}

function refusal(): string {
  return JSON.stringify({ type: 'tool_result', requestId: REQUEST, from: 'b', tool: TOOL, status: 'refused', reason: 'execution declined', ts: 123 });
}

function errorResult(): string {
  return JSON.stringify({ type: 'tool_result', requestId: REQUEST, from: 'b', tool: TOOL, status: 'error', error: 'execution failed', ts: 123 });
}

function result(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'tool_result', requestId: REQUEST, from: 'b', tool: TOOL, status: 'ok', result: { pong: true }, ts: 123, ...overrides });
}

async function relay(client: ToolClientConnection, msg: string) {
  return callToolWithWire(client, 'xc_relay', { to: 'a', msg, delivery: 'mailbox' });
}

async function approve(): Promise<void> {
  const sent = await callToolWithWire(clients[0]!, 'xc_relay', { to: 'b', msg: request(), delivery: 'mailbox' });
  expect(sent.result.isError, JSON.stringify(toolPayload(sent.result))).not.toBe(true);
  const approved = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
  expect(approved.result.isError, JSON.stringify(toolPayload(approved.result))).not.toBe(true);
}

async function setRequesterState(state: 'ready' | 'removed'): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  Object.assign(team.members.find((member) => member.key === 'a')!, { state });
  await writeTeam(stateRoot, team);
}

async function removeRequester(): Promise<void> {
  await setRequesterState('removed');
}

async function snapshot() {
  const audit = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> => !!value && typeof value === 'object');
  return {
    ledger: await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8'),
    inbox: await readFile(inboxFile(stateRoot, 'default', 'a'), 'utf8').catch(() => ''),
    audit,
  };
}

async function expectNoWrites(before: Awaited<ReturnType<typeof snapshot>>): Promise<void> {
  expect(await snapshot()).toEqual(before);
}

async function expectNoLedgerOrInboxWrites(before: Awaited<ReturnType<typeof snapshot>>): Promise<void> {
  const after = await snapshot();
  expect(after.ledger).toBe(before.ledger);
  expect(after.inbox).toBe(before.inbox);
}

async function prepareUndelivered(kind: 'ok' | 'error' | 'refused') {
  await approve();
  await removeRequester();
  const msg = kind === 'ok' ? result() : kind === 'error' ? errorResult() : refusal();
  const first = await relay(clients[1]!, msg);
  expect(first.result.isError, JSON.stringify(toolPayload(first.result))).not.toBe(true);
  expect(toolPayload(first.result)).toMatchObject({ delivered: 'not_delivered', messageId: null, requestId: REQUEST });
  return { first, msg };
}

async function approvalPayload(overrides: Record<string, unknown> = {}): Promise<string> {
  const now = Date.now();
  return JSON.stringify({
    requestId: REQUEST, decision: 'approved', approvedBy: 'lead', decidedAt: now, expiresAt: now + 30_000, tool: TOOL, ...overrides,
  });
}

async function refuseWithoutApproval(): Promise<void> {
  const sent = await callToolWithWire(clients[0]!, 'xc_relay', { to: 'b', msg: request(), delivery: 'mailbox' });
  expect(sent.result.isError).not.toBe(true);
  const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
  await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox', id: requestMessage.id });
  expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'refused', decidedBy: 'gate' });
}

describe('tool result retry after stopped requester', () => {
  it('repeats the undelivered receipt without rewriting the ledger or mailbox', async () => {
    const { first, msg } = await prepareUndelivered('ok');
    const before = await snapshot();
    const second = await relay(clients[1]!, msg);
    const third = await relay(clients[1]!, msg);
    expect(second.result.isError, JSON.stringify(toolPayload(second.result))).not.toBe(true);
    expect(third.result.isError, JSON.stringify(toolPayload(third.result))).not.toBe(true);
    expect(toolPayload(second.result)).toEqual(toolPayload(first.result));
    expect(toolPayload(third.result)).toEqual(toolPayload(first.result));
    await expectNoWrites(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'executed', resultChars: 13 });
  });

  it('delivers the retry after the requester returns to the roster', async () => {
    const { msg } = await prepareUndelivered('ok');
    await setRequesterState('ready');
    const second = await relay(clients[1]!, msg);
    expect(second.result.isError, JSON.stringify(toolPayload(second.result))).not.toBe(true);
    expect(toolPayload(second.result)).toMatchObject({ delivered: 'mailbox', messageId: expect.any(String) });
    const results = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result');
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe(toolPayload(second.result)['messageId']);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'executed', resultMessageId: results[0]!.id });
  });

  it('repeats an undelivered refusal without rewriting the ledger or mailbox', async () => {
    const { first, msg } = await prepareUndelivered('refused');
    const before = await snapshot();
    const second = await relay(clients[1]!, msg);
    const third = await relay(clients[1]!, msg);
    expect(second.result.isError, JSON.stringify(toolPayload(second.result))).not.toBe(true);
    expect(third.result.isError, JSON.stringify(toolPayload(third.result))).not.toBe(true);
    expect(toolPayload(second.result)).toEqual(toolPayload(first.result));
    expect(toolPayload(third.result)).toEqual(toolPayload(first.result));
    await expectNoWrites(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'refused' });
    expect((await readToolRequest(stateRoot, REQUEST))?.resultMessageId).toBeUndefined();
  });

  it('delivers an undelivered refusal after the requester returns to the roster', async () => {
    const { msg } = await prepareUndelivered('refused');
    await setRequesterState('ready');
    const second = await relay(clients[1]!, msg);
    expect(second.result.isError, JSON.stringify(toolPayload(second.result))).not.toBe(true);
    expect(toolPayload(second.result)).toMatchObject({ delivered: 'mailbox', messageId: expect.any(String) });
    const results = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result');
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0]!.content)).toMatchObject({ type: 'tool_result', status: 'refused' });
    expect(results[0]!.id).toBe(toolPayload(second.result)['messageId']);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'refused', resultMessageId: results[0]!.id });
  });

  it('repeats an undelivered error without rewriting the ledger, mailbox, or audit', async () => {
    const { first, msg } = await prepareUndelivered('error');
    const before = await snapshot();
    const second = await relay(clients[1]!, msg);
    const third = await relay(clients[1]!, msg);
    expect(second.result.isError, JSON.stringify(toolPayload(second.result))).not.toBe(true);
    expect(third.result.isError, JSON.stringify(toolPayload(third.result))).not.toBe(true);
    expect(toolPayload(second.result)).toEqual(toolPayload(first.result));
    expect(toolPayload(third.result)).toEqual(toolPayload(first.result));
    await expectNoWrites(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'error' });
    expect((await readToolRequest(stateRoot, REQUEST))?.resultMessageId).toBeUndefined();
  });

  it('delivers an undelivered error after the requester returns to the roster', async () => {
    const { msg } = await prepareUndelivered('error');
    await setRequesterState('ready');
    const second = await relay(clients[1]!, msg);
    expect(second.result.isError, JSON.stringify(toolPayload(second.result))).not.toBe(true);
    expect(toolPayload(second.result)).toMatchObject({ delivered: 'mailbox', messageId: expect.any(String) });
    const results = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result');
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0]!.content)).toMatchObject({ type: 'tool_result', status: 'error' });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'error', resultMessageId: results[0]!.id });
  });

  it('returns the same undelivered receipt for different content while the requester is stopped', async () => {
    const { first } = await prepareUndelivered('ok');
    const before = await snapshot();
    const second = await relay(clients[1]!, result({ result: { pong: false } }));
    expect(second.result.isError, JSON.stringify(toolPayload(second.result))).not.toBe(true);
    expect(toolPayload(second.result)).toEqual(toolPayload(first.result));
    await expectNoWrites(before);
  });

  it.each(['removed', 'ready'] as const)('keeps the baseline conflict for an unknown-provenance refusal while requester is %s', async (state) => {
    const { msg } = await prepareUndelivered('refused');
    await updateToolRequest(stateRoot, REQUEST, (ledger) => {
      const next = { ...ledger };
      delete next.decidedBy;
      delete next.decisionSource;
      return next;
    });
    await setRequesterState(state);
    const before = await snapshot();
    const response = await relay(clients[1]!, msg);
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'tool_result_rejected', errorClass: 'request_result_conflict', submission: 'not_committed' });
    await expectNoWrites(before);
  });

  it('legacy refused provenance matching gate never enters undelivered retry', async () => {
    await prepareUndelivered('refused');
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members.push({ key: 'gate', sessionId: 'sid-gate', role: 'worker', joinedAt: Date.now(), lastSeen: Date.now() });
    await writeTeam(stateRoot, team);
    await updateToolRequest(stateRoot, REQUEST, (ledger) => {
      const next = { ...ledger, to: 'gate', decidedBy: 'gate' };
      delete next.decisionSource;
      delete next.resultMessageId;
      return next;
    });
    const gateClient = await connectToolClient(deps, { transportSessionId: 'conn-gate' });
    clients.push(gateClient);
    identityStore.bind('conn-gate', {
      sessionKey: 'xc:default:gate', teamId: 'default', name: 'gate', agentKey: 'gate',
      sessionId: 'sid-gate', role: 'worker', boundAt: Date.now(),
    });
    const msg = refusal().replace('"from":"b"', '"from":"gate"');
    const before = await snapshot();
    const response = await relay(gateClient, msg);
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'tool_result_rejected', errorClass: 'request_not_approved' });
    await expectNoLedgerOrInboxWrites(before);
    const rejectionAudits = (await snapshot()).audit.filter((event) => event['event'] === 'tool-result-rejected');
    expect(rejectionAudits).toHaveLength(1);
    expect(rejectionAudits[0]).toMatchObject({ from: 'gate', requestId: REQUEST, reason: 'request_not_approved' });
  });

  it('still rejects an executor result after an approval gate refusal', async () => {
    await refuseWithoutApproval();
    const before = await snapshot();
    const response = await relay(clients[1]!, refusal());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'tool_result_rejected', errorClass: 'request_not_approved' });
    await expectNoLedgerOrInboxWrites(before);
  });

  it('does not migrate a gate refusal when a valid approval file arrives later', async () => {
    await refuseWithoutApproval();
    await mkdir(join(stateRoot, 'approvals'), { recursive: true });
    await writeFile(approvalsFile(stateRoot, REQUEST), await approvalPayload());
    const before = await snapshot();
    const response = await relay(clients[1]!, refusal());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'tool_result_rejected', errorClass: 'request_not_approved' });
    await expectNoLedgerOrInboxWrites(before);
  });

  it('rejects request id reuse after cleanup while a historical result remains', async () => {
    await approve();
    const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
    await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox', id: requestMessage.id });
    const first = await relay(clients[1]!, result());
    expect(first.result.isError).not.toBe(true);
    await callToolWithWire(clients[0]!, 'xc_read', { scope: 'inbox' });
    expect((await cleanupToolArtifacts(stateRoot, Date.now(), 0)).ledgers).toContain(REQUEST);
    const before = await readMailbox(stateRoot, 'default', 'b');
    const reused = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', msg: request().replace('"args":{}', '"args":{"n":2}'), delivery: 'mailbox',
    });
    expect(reused.result.isError).toBe(true);
    expect(toolPayload(reused.result)).toMatchObject({ error: 'request_result_conflict', requestId: REQUEST });
    expect(await readToolRequest(stateRoot, REQUEST)).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual(before);
  });

  it('rejects an identical request resend after cleanup instead of returning its stale unread delivery', async () => {
    await approve();
    const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
    await callToolWithWire(clients[1]!, 'xc_read', { scope: 'mail', id: requestMessage.id });
    const first = await relay(clients[1]!, result());
    expect(first.result.isError).not.toBe(true);
    expect((await cleanupToolArtifacts(stateRoot, Date.now(), 0)).ledgers).toContain(REQUEST);
    const before = await readMailbox(stateRoot, 'default', 'b');
    const reused = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', msg: request(), delivery: 'mailbox',
    });
    expect(reused.result.isError).toBe(true);
    expect(toolPayload(reused.result)).toMatchObject({ error: 'request_result_conflict', requestId: REQUEST });
    expect(await readToolRequest(stateRoot, REQUEST)).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual(before);
  });

  it('rejects an identical unread request resend after cleanup when no historical result exists', async () => {
    const sent = await callToolWithWire(clients[0]!, 'xc_relay', { to: 'b', msg: request(), delivery: 'mailbox' });
    expect(sent.result.isError).not.toBe(true);
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, state: 'expired', decidedAt: Date.now() - 1 }));
    expect((await cleanupToolArtifacts(stateRoot, Date.now(), 0)).ledgers).toContain(REQUEST);
    const before = await readMailbox(stateRoot, 'default', 'b');
    expect(before).toHaveLength(1);
    const reused = await callToolWithWire(clients[0]!, 'xc_relay', { to: 'b', msg: request(), delivery: 'mailbox' });
    expect(reused.result.isError).toBe(true);
    expect(toolPayload(reused.result)).toMatchObject({ error: 'request_result_conflict', requestId: REQUEST });
    expect(await readToolRequest(stateRoot, REQUEST)).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual(before);
  });

  it('rejects the first result after the approved request envelope is withdrawn', async () => {
    await approve();
    const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
    const withdrawn = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', withdrawMessageIds: [requestMessage.id],
    });
    expect(withdrawn.result.isError, JSON.stringify(toolPayload(withdrawn.result))).not.toBe(true);
    const before = await snapshot();
    const response = await relay(clients[1]!, result());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({
      error: 'tool_result_rejected', errorClass: 'request_binding_mismatch', submission: 'not_committed',
    });
    await expectNoWrites(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved' });
  });

  it('rejects the first result after an undelivered retry when the request was withdrawn', async () => {
    const { msg } = await prepareUndelivered('ok');
    await setRequesterState('ready');
    const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
    const withdrawn = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', withdrawMessageIds: [requestMessage.id],
    });
    expect(withdrawn.result.isError).not.toBe(true);
    const before = await snapshot();
    const response = await relay(clients[1]!, msg);
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({
      error: 'tool_result_rejected', errorClass: 'request_binding_mismatch', submission: 'not_committed',
    });
    await expectNoWrites(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'executed' });
  });

  it('rejects same-text orphan compensation after an undelivered retry and withdrawal', async () => {
    const { msg } = await prepareUndelivered('ok');
    await setRequesterState('ready');
    const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
    const { createMessage } = await import('../core/mailbox.js');
    const { appendMailboxLocked } = await import('../core/mailbox.js');
    const orphan = createMessage('b', 'a', msg);
    await appendMailboxLocked(stateRoot, 'default', 'a', orphan);
    const withdrawn = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', withdrawMessageIds: [requestMessage.id],
    });
    expect(withdrawn.result.isError).not.toBe(true);
    const before = await snapshot();
    const response = await relay(clients[1]!, msg);
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({
      error: 'tool_result_rejected', errorClass: 'request_binding_mismatch', submission: 'not_committed',
    });
    await expectNoWrites(before);
    expect((await readToolRequest(stateRoot, REQUEST))?.resultMessageId).toBeUndefined();
    const results = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result');
    expect(results.map((entry) => entry.id)).toEqual([orphan.id]);
  });

  it('keeps same-text orphan compensation when the original request remains valid', async () => {
    const { msg } = await prepareUndelivered('ok');
    await setRequesterState('ready');
    const { createMessage } = await import('../core/mailbox.js');
    const { appendMailboxLocked } = await import('../core/mailbox.js');
    const orphanContent = msg.replace('"ts":123', '"ts":456');
    expect(orphanContent).not.toBe(msg);
    const orphan = createMessage('b', 'a', orphanContent);
    await appendMailboxLocked(stateRoot, 'default', 'a', orphan);
    expect((await readMailbox(stateRoot, 'default', 'a')).find((entry) => entry.id === orphan.id)?.content).toBe(orphanContent);
    expect((await readToolRequest(stateRoot, REQUEST))?.resultMessageId).toBeUndefined();
    const response = await relay(clients[1]!, msg);
    expect(response.result.isError).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'duplicate', messageId: orphan.id });
    expect((await snapshot()).audit.filter((event) => event['event'] === 'tool-executed' && event['messageId'] === orphan.id)).toEqual([
      expect.objectContaining({ messageId: orphan.id, delivered: 'duplicate', compensated: true }),
    ]);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'executed', resultMessageId: orphan.id });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result')).toHaveLength(1);
  });

  it('rejects a first result when only the ledger tool differs from the request', async () => {
    await approve();
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, tool: 'mcp__fixture__other' }));
    const before = await snapshot();
    const response = await relay(clients[1]!, result());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({
      error: 'tool_result_rejected', errorClass: 'request_binding_mismatch', submission: 'not_committed',
    });
    await expectNoWrites(before);
  });

  it('keeps confirmed-result idempotency independent of a later request withdrawal', async () => {
    await approve();
    const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
    const first = await relay(clients[1]!, result());
    const messageId = toolPayload(first.result)['messageId'];
    const withdrawn = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', withdrawMessageIds: [requestMessage.id],
    });
    expect(withdrawn.result.isError).not.toBe(true);
    const second = await relay(clients[1]!, result({ ts: 456 }));
    expect(second.result.isError).not.toBe(true);
    expect(toolPayload(second.result)).toMatchObject({ delivered: 'duplicate', messageId });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result')).toHaveLength(1);
  });

  it('keeps duplicate semantics for a registered requester', async () => {
    await approve();
    const first = await relay(clients[1]!, result());
    expect(toolPayload(first.result)).toMatchObject({ delivered: 'mailbox', messageId: expect.any(String) });
    const messageId = toolPayload(first.result)['messageId'];
    const second = await relay(clients[1]!, result({ ts: 456 }));
    expect(second.result.isError).not.toBe(true);
    expect(toolPayload(second.result)).toMatchObject({ delivered: 'duplicate', messageId });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result')).toHaveLength(1);
  });

  it('keeps a conflict when a different result follows a stored result', async () => {
    await approve();
    const first = await relay(clients[1]!, result());
    const messageId = toolPayload(first.result)['messageId'];
    const second = await relay(clients[1]!, result({ status: 'error', result: undefined, error: 'different' }));
    expect(second.result.isError).toBe(true);
    expect(toolPayload(second.result)).toMatchObject({ error: 'tool_result_rejected', errorClass: 'request_result_conflict', submission: 'not_committed' });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'executed', resultMessageId: messageId });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result')).toHaveLength(1);
  });

  it.each((['ready', 'removed'] as const).flatMap((state) => [
    ['deleted', 'approval_missing'],
    ['denied', 'approval_denied'],
    ['tool mismatch', 'approval_tool_mismatch'],
    ['approval expired', 'approval_expired'],
    ['request expired', 'request_expired'],
  ].map(([scenario, errorClass]) => ({ state, scenario: scenario!, errorClass: errorClass! }))))(
    'revalidates $scenario on an undelivered retry for a $state requester',
    async ({ state, scenario, errorClass }) => {
      const { msg } = await prepareUndelivered('ok');
      await setRequesterState(state);
      if (scenario === 'deleted') {
        await rm(approvalsFile(stateRoot, REQUEST));
      } else if (scenario === 'denied') {
        await writeFile(approvalsFile(stateRoot, REQUEST), await approvalPayload({ decision: 'denied' }));
      } else if (scenario === 'tool mismatch') {
        await writeFile(approvalsFile(stateRoot, REQUEST), await approvalPayload({ tool: 'mcp__fixture__other' }));
      } else if (scenario === 'approval expired') {
        await writeFile(approvalsFile(stateRoot, REQUEST), await approvalPayload({ expiresAt: Date.now() - 1 }));
      } else {
        await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, expiresAt: Date.now() - 1 }));
      }
      const before = await snapshot();
      const response = await relay(clients[1]!, msg);
      expect(response.result.isError).toBe(true);
      expect(toolPayload(response.result)).toMatchObject({ error: 'tool_result_rejected', errorClass, submission: 'not_committed' });
      await expectNoWrites(before);
    },
  );
});
