import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import type { TeamState } from '../core/types.js';
import { readMailbox, appendMailboxLocked, createMessage } from '../core/mailbox.js';
import { createToolRequest, readToolRequest, toolRequestFingerprint, updateToolRequest } from '../core/toolledger.js';
import { approvalsFile, engineLogFile, toolRequestFile } from '../core/paths.js';
import * as ledgerModule from '../core/toolledger.js';
import * as mailboxModule from '../core/mailbox.js';
import * as lockModule from '../core/lock.js';
import { sweepToolRequestsOnce } from './task-edges.js';
import { readJsonl } from '../core/jsonl.js';
import type { ToolClientConnection } from '../test-setup/mcp-client.js';

const lockHarness = vi.hoisted(() => ({ actual: undefined as undefined | typeof import('../core/lock.js').withTeamLock }));
const ledgerHarness = vi.hoisted(() => ({ actualExpire: undefined as undefined | typeof import('../core/toolledger.js').expireToolRequests }));
vi.mock('../core/lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/lock.js')>();
  lockHarness.actual = actual.withTeamLock;
  return { ...actual, withTeamLock: vi.fn(actual.withTeamLock) };
});
vi.mock('../core/toolledger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/toolledger.js')>();
  ledgerHarness.actualExpire = actual.expireToolRequests;
  return { ...actual, expireToolRequests: vi.fn(actual.expireToolRequests) };
});

const REQUEST = 'req-01012-03';
const TOOL = 'mcp__fixture__probe';
let root: string;
let stateRoot: string;
let a: ToolClientConnection;
let b: ToolClientConnection;
let c: ToolClientConnection;
let deps: { stateRoot: string; workspace: string; env: Record<string, string> };

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-relay-result-');
  stateRoot = join(root, 'state');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
  team.members.push(
    { key: 'a', sessionId: 'sid-a', role: 'worker', joinedAt: now, lastSeen: now },
    { key: 'b', sessionId: 'sid-b', role: 'worker', joinedAt: now, lastSeen: now },
    { key: 'c', sessionId: 'sid-c', role: 'worker', joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  [a, b, c] = await Promise.all(['a', 'b', 'c'].map((key) => connectToolClient(deps, { transportSessionId: `conn-${key}` })));
  for (const key of ['a', 'b', 'c']) identityStore.bind(`conn-${key}`, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: `sid-${key}`, role: 'worker', boundAt: now,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([a, b, c].map((client) => client.close()));
  await rm(root, { recursive: true, force: true });
});

function request(): string {
  return JSON.stringify({ type: 'tool_request', requestId: REQUEST, from: 'a', tool: TOOL, args: {}, reason: 'probe', approval: { required: true } });
}
function result(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'tool_result', requestId: REQUEST, from: 'b', tool: TOOL, status: 'ok', result: { pong: true }, ts: 123, ...overrides });
}
async function seed(state = 'approved', approval?: 'approved' | 'denied'): Promise<void> {
  const now = Date.now();
  await createToolRequest(stateRoot, {
    requestId: REQUEST, from: 'a', to: 'b', tool: TOOL, reason: 'probe', ttlMs: 60_000,
    maxResultChars: 10_000, state: state as 'approved', createdAt: now, expiresAt: now + 60_000,
    requestMessageId: 'fixture-request', requestFingerprint: '0'.repeat(64),
  });
  if (approval !== undefined) {
    await mkdir(join(stateRoot, 'approvals'), { recursive: true });
    await writeFile(approvalsFile(stateRoot, REQUEST), JSON.stringify({
      requestId: REQUEST, decision: approval, approvedBy: 'lead', decidedAt: now, expiresAt: now + 30_000, tool: TOOL,
    }));
  }
}
async function relay(client: ToolClientConnection, to: string, msg: string) {
  return callToolWithWire(client, 'xc_relay', { to, msg, delivery: 'mailbox' });
}
async function setMember(key: string, patch: Partial<TeamState['members'][number]>): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  const member = team.members.find((entry) => entry.key === key)!;
  Object.assign(member, patch);
  await writeTeam(stateRoot, team);
}
async function withRelayWaitingForLock<T>(whileHeld: () => Promise<void>, run: () => Promise<T>): Promise<T> {
  const actual = lockHarness.actual!;
  let release!: () => void;
  let markEntered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const holding = actual(stateRoot, 'default', async () => { markEntered(); await gate; });
  await entered;
  let markWaiting!: () => void;
  const waiting = new Promise<void>((resolve) => { markWaiting = resolve; });
  vi.mocked(lockModule.withTeamLock).mockImplementationOnce(async (rootArg, teamArg, fn, options) => {
    markWaiting();
    return actual(rootArg, teamArg, fn, options);
  });
  try {
    const pending = run();
    await waiting;
    await whileHeld();
    release();
    await holding;
    return await pending;
  } finally {
    release();
    await holding;
    vi.restoreAllMocks();
  }
}
async function messageEvents(): Promise<Array<Record<string, unknown>>> {
  const events = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (v): v is Record<string, unknown> => !!v && typeof v === 'object');
  return events.filter((event) => event['event'] === 'message');
}

describe('locked result recipient and consistency', () => {
  it('registered non-requester is rejected with recipient_mismatch and zero writes', async () => {
    await seed('approved', 'approved');
    const response = await relay(b, 'c', result());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toEqual({ error: 'tool_result_rejected', errorClass: 'recipient_mismatch', requestId: REQUEST, expectedFrom: 'a' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
    expect(await readMailbox(stateRoot, 'default', 'c')).toHaveLength(0);
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('approved');
  });

  it('nonexistent target remains not_a_member', async () => {
    await seed('approved', 'approved');
    const response = await relay(b, 'ghost', result());
    expect(toolPayload(response.result)).toMatchObject({ error: 'not_a_member' });
  });

  it('file-track revocation wins over the ordinary duplicate check', async () => {
    await seed('approved', 'approved');
    const first = await relay(b, 'a', result());
    expect(toolPayload(first.result)['delivered']).toBe('mailbox');
    await writeFile(approvalsFile(stateRoot, REQUEST), JSON.stringify({
      requestId: REQUEST, decision: 'denied', approvedBy: 'lead', decidedAt: Date.now(), expiresAt: Date.now() + 30_000, tool: TOOL,
    }));
    const second = await relay(b, 'a', result());
    expect(second.result.isError).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
  });

  it('an approved ledger with a missing approval file cannot receive a new result', async () => {
    await seed('approved');
    const response = await relay(b, 'a', result());
    expect(response.result.isError).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('approved');
  });

  it('a read identical result is claimed without a second message or audit', async () => {
    await seed('approved', 'approved');
    const first = await relay(b, 'a', result());
    const id = toolPayload(first.result)['messageId'];
    await callToolWithWire(a, 'xc_read', { scope: 'inbox', id });
    const second = await relay(b, 'a', result({ ts: 999 }));
    expect(toolPayload(second.result)).toMatchObject({ delivered: 'duplicate', messageId: id });
    expect(second.result.content.some((part) => part.type === 'text' && part.text.includes(`已有同文结果，messageId=${id}`))).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
    const events = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (v): v is Record<string, unknown> => !!v && typeof v === 'object');
    expect(events.filter((event) => event['event'] === 'tool-executed')).toHaveLength(1);
    expect(events.filter((event) => event['event'] === 'message')).toHaveLength(1);
  });

  it('a conflicting result for an answered request is rejected without a second result', async () => {
    await seed('approved', 'approved');
    await relay(b, 'a', result());
    const response = await relay(b, 'a', result({ status: 'error', result: undefined, error: 'different' }));
    expect(response.result.isError).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('executed');
  });

  it('a definite transition miss removes only this call\'s just-appended line through the real ledger file', async () => {
    await seed('approved', 'approved');
    await relay(b, 'a', 'unrelated');
    const actual = ledgerModule.transitionToolRequest;
    vi.spyOn(ledgerModule, 'transitionToolRequest').mockImplementationOnce(async (rootArg, id, from, patch) => {
      await actual(rootArg, id, from, patch);
      const current = await readToolRequest(rootArg, id);
      await writeFile(toolRequestFile(rootArg, id), JSON.stringify({ ...current, state: 'expired' }));
      return undefined;
    });
    const response = await relay(b, 'a', result());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ errorClass: 'ledger-state-changed', submission: 'not_committed' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
    expect((await readMailbox(stateRoot, 'default', 'a'))[0]!.content).toBe('unrelated');
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('expired');
  });

  it('an unknown commit outcome does not delete the appended result', async () => {
    await seed('approved', 'approved');
    vi.spyOn(ledgerModule, 'updateToolRequest').mockImplementationOnce(async () => {
      throw Object.assign(new Error('commit unknown'), { code: 'EIO' });
    });
    vi.spyOn(ledgerModule, 'transitionToolRequest').mockImplementationOnce(async () => {
      throw Object.assign(new Error('commit unknown'), { code: 'EIO' });
    });
    const response = await relay(b, 'a', result());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ errorClass: 'result_commit_unknown', submission: 'unknown' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
  });

  it('a third member cannot claim an answered result by copying the executor frame', async () => {
    await seed('approved', 'approved');
    const first = await relay(b, 'a', result());
    const id = toolPayload(first.result)['messageId'];
    const forged = await relay(c, 'a', result({ ts: 999 }));
    expect(forged.result.isError).toBe(true);
    expect(toolPayload(forged.result)).toMatchObject({ error: 'tool_result_rejected', errorClass: 'tool_result_from_mismatch' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
    expect(await messageEvents()).toHaveLength(1);
    expect(id).toBeTypeOf('string');
  });

  it('a request window that expires while waiting for the team lock is rejected with lock-time validation', async () => {
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    await seed('approved', 'approved');
    const response = await withRelayWaitingForLock(async () => { clock += 120_000; }, () => relay(b, 'a', result()));
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ errorClass: 'request_expired', submission: 'not_committed' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
  });

  it('an approval window that expires while waiting for the team lock is rejected', async () => {
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    await seed('approved', 'approved');
    await writeFile(approvalsFile(stateRoot, REQUEST), JSON.stringify({
      requestId: REQUEST, decision: 'approved', approvedBy: 'lead', decidedAt: clock,
      expiresAt: clock + 1_000, tool: TOOL,
    }));
    const response = await withRelayWaitingForLock(async () => { clock += 2_000; }, () => relay(b, 'a', result()));
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ submission: 'not_committed' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
  });

  it('a denied approval interleaved while waiting for the lock wins before append', async () => {
    await seed('approved', 'approved');
    const response = await withRelayWaitingForLock(async () => {
      await writeFile(approvalsFile(stateRoot, REQUEST), JSON.stringify({
        requestId: REQUEST, decision: 'denied', approvedBy: 'lead', decidedAt: Date.now(), expiresAt: Date.now(), tool: TOOL,
      }));
      await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, state: 'denied' }));
    }, () => relay(b, 'a', result()));
    expect(response.result.isError).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('denied');
  });

  it('same-name rebound sessions are rejected before a result write', async () => {
    await seed('approved', 'approved');
    await setMember('b', { sessionId: 'sid-b-new' });
    const response = await relay(b, 'a', result());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'identity_stale', currentSessionId: 'sid-b-new' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
  });

  it.each(['ready', 'provisioning', 'failed'] as const)('executor state %s does not bypass result authorization', async (state) => {
    await seed('approved', 'approved');
    await setMember('b', { state });
    const response = await relay(b, 'a', result());
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
  });

  it('removed executor state is rejected with zero result writes', async () => {
    await seed('approved', 'approved');
    await setMember('b', { state: 'removed' });
    const response = await relay(b, 'a', result());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'member_removed' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
  });

  it('task and priority changes do not turn an answered claim into a second result', async () => {
    await seed('approved', 'approved');
    const first = await relay(b, 'a', result());
    const id = toolPayload(first.result)['messageId'];
    const team = (await readTeam(stateRoot, 'default'))!;
    team.tasks.push({
      id: 'task-1', title: 'changed', prompt: 'changed', assignee: 'b', status: 'claimed', priority: 'high',
      attempt: 1, attemptId: 'attempt-1', createdBy: 'a', createdAt: Date.now(), updatedAt: Date.now(),
      dependsOn: [], result: null, error: null, evidence: [], history: [],
    });
    await writeTeam(stateRoot, team);
    const second = await callToolWithWire(b, 'xc_relay', { to: 'a', msg: result({ ts: 999 }), urgent: true });
    expect(toolPayload(second.result)).toMatchObject({ delivered: 'duplicate', messageId: id });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
    expect(await messageEvents()).toHaveLength(1);
  });

  it('the same terminal state with a different message number is a conflict, not success', async () => {
    await seed('approved', 'approved');
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, state: 'executed', resultMessageId: 'different-message' }));
    const response = await relay(b, 'a', result());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ errorClass: 'request_result_conflict' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
  });

  it('append failure reports not_committed and leaves the approved ledger unchanged', async () => {
    await seed('approved', 'approved');
    vi.spyOn(mailboxModule, 'appendMailboxLocked').mockRejectedValueOnce(new Error('append failed'));
    const response = await relay(b, 'a', result());
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ errorClass: 'result_append_failed', submission: 'not_committed' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('approved');
  });

  it('approval file success followed by ledger failure leaves no receipt or false approval audit', async () => {
    await seed('pending');
    const message = createMessage('a', 'b', request(), { deliveryClaimedAt: Date.now() });
    await appendMailboxLocked(stateRoot, 'default', 'b', message);
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({
      ...ledger, requestMessageId: message.id, requestFingerprint: toolRequestFingerprint(message.content),
    }));
    const team = (await readTeam(stateRoot, 'default'))!;
    team.leadKey = 'c';
    await writeTeam(stateRoot, team);
    vi.spyOn(ledgerModule, 'updateToolRequest').mockRejectedValueOnce(new Error('ledger write failed'));
    const response = await callToolWithWire(c, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(response.result.isError).toBe(true);
    expect(JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8'))).toMatchObject({ decision: 'approved', approvedBy: 'c' });
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('pending');
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
    const events = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (v): v is Record<string, unknown> => !!v && typeof v === 'object');
    expect(events.filter((event) => event['event'] === 'tool-approval')).toHaveLength(0);
    const retry = await relay(b, 'a', result());
    expect(retry.result.isError).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
  });

  async function refuseApproveAndRevive(): Promise<string> {
    await callToolWithWire(a, 'xc_relay', { to: 'b', msg: request(), delivery: 'mailbox' });
    const requestMessage = (await readMailbox(stateRoot, 'default', 'b'))[0]!;
    await callToolWithWire(b, 'xc_read', { scope: 'inbox', id: requestMessage.id });
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('refused');
    const gateReceipt = (await readMailbox(stateRoot, 'default', 'a'))[0]!;
    expect(JSON.parse(gateReceipt.content)).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'approval missing' });
    const team = (await readTeam(stateRoot, 'default'))!;
    team.leadKey = 'c';
    await writeTeam(stateRoot, team);
    const approval = await callToolWithWire(c, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(approval.result.isError, JSON.stringify(toolPayload(approval.result))).not.toBe(true);
    await callToolWithWire(b, 'xc_read', { scope: 'inbox', id: requestMessage.id });
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('approved');
    return gateReceipt.id;
  }

  it('a gate refusal receipt does not block an ok result after approval and mailbox revival', async () => {
    const gateReceiptId = await refuseApproveAndRevive();
    const response = await relay(b, 'a', result());
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    const mail = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result');
    expect(mail).toHaveLength(2);
    const ledger = await readToolRequest(stateRoot, REQUEST);
    expect(ledger).toMatchObject({ state: 'executed', resultMessageId: mail[1]!.id });
    expect(ledger?.resultMessageId).not.toBe(gateReceiptId);
  });

  it('a same-shaped executor refusal after revival is a new result, not duplicate compensation', async () => {
    const gateReceiptId = await refuseApproveAndRevive();
    const response = await relay(b, 'a', result({ status: 'refused', result: undefined, reason: 'approval missing' }));
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    const mail = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result');
    expect(mail).toHaveLength(2);
    const ledger = await readToolRequest(stateRoot, REQUEST);
    expect(ledger).toMatchObject({ state: 'refused', decidedBy: 'b', resultMessageId: mail[1]!.id });
    expect(ledger?.resultMessageId).not.toBe(gateReceiptId);
    const reread = await callToolWithWire(b, 'xc_read', { scope: 'mail', id: (await readMailbox(stateRoot, 'default', 'b'))[0]!.id });
    expect(toolPayload(reread.result)['text']).toContain('gated tool_request');
  });

  it('an identical retry compensates an orphan result ledger without adding a result', async () => {
    await seed('approved', 'approved');
    vi.spyOn(ledgerModule, 'updateToolRequest').mockImplementationOnce(async () => { throw new Error('first commit failed'); });
    vi.spyOn(ledgerModule, 'transitionToolRequest').mockImplementationOnce(async () => { throw new Error('first commit failed'); });
    const first = await relay(b, 'a', result());
    expect(first.result.isError).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('approved');
    const second = await relay(b, 'a', result());
    expect(toolPayload(second.result)).toMatchObject({ delivered: 'duplicate' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'executed', resultMessageId: (await readMailbox(stateRoot, 'default', 'a'))[0]!.id });
    expect(await messageEvents()).toHaveLength(0);
    const events = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (v): v is Record<string, unknown> => !!v && typeof v === 'object');
    expect(events.filter((event) => event['event'] === 'tool-executed')).toEqual([
      expect.objectContaining({ requestId: REQUEST, messageId: (await readMailbox(stateRoot, 'default', 'a'))[0]!.id, compensated: true }),
    ]);
  });

  it('a different-body retry cannot create a second result after an orphan append', async () => {
    await seed('approved', 'approved');
    vi.spyOn(ledgerModule, 'updateToolRequest').mockImplementationOnce(async () => { throw new Error('first commit failed'); });
    vi.spyOn(ledgerModule, 'transitionToolRequest').mockImplementationOnce(async () => { throw new Error('first commit failed'); });
    expect((await relay(b, 'a', result())).result.isError).toBe(true);
    const second = await relay(b, 'a', result({ result: { pong: false } }));
    expect(second.result.isError).toBe(true);
    expect(toolPayload(second.result)).toMatchObject({ errorClass: 'request_result_conflict', submission: 'not_committed' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(1);
    expect((await readToolRequest(stateRoot, REQUEST))?.state).toBe('approved');
    expect(await messageEvents()).toHaveLength(0);
  });

  it('a sweeper expiration receipt is not claimed as an executor result after clock rollback', async () => {
    await seed('approved');
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, expiresAt: Date.now() - 1 }));
    await sweepToolRequestsOnce({ stateRoot, workspace: root, env: {} });
    const expired = await readToolRequest(stateRoot, REQUEST);
    expect(expired).toMatchObject({ state: 'expired', gateReceiptMessageIds: expect.any(Array) });
    const receipt = (await readMailbox(stateRoot, 'default', 'a'))[0]!;
    expect(expired?.gateReceiptMessageIds).toContain(receipt.id);
    expect(JSON.parse(receipt.content)).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'request expired' });
    const now = Date.now();
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, state: 'approved', expiresAt: now + 60_000 }));
    await mkdir(join(stateRoot, 'approvals'), { recursive: true });
    await writeFile(approvalsFile(stateRoot, REQUEST), JSON.stringify({
      requestId: REQUEST, decision: 'approved', approvedBy: 'lead', decidedAt: now, expiresAt: now + 30_000, tool: TOOL,
    }));
    const response = await relay(b, 'a', result({ status: 'refused', result: undefined, reason: 'request expired' }));
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ delivered: 'mailbox' });
    const ledger = await readToolRequest(stateRoot, REQUEST);
    expect(ledger).toMatchObject({ state: 'refused', decidedBy: 'b', resultMessageId: expect.any(String) });
    expect(ledger?.resultMessageId).not.toBe(receipt.id);
  });

  it('sweep state transitions and cleanup run while the team lock is held', async () => {
    await seed('approved');
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, expiresAt: Date.now() - 1 }));
    let probeFailure: unknown;
    vi.mocked(ledgerModule.expireToolRequests).mockImplementationOnce(async (rootArg, nowArg) => {
      try {
        await expect(lockHarness.actual!(rootArg, 'default', async () => undefined, { waitMs: 0 }))
          .rejects.toMatchObject({ name: 'LockBusyError' });
      } catch (error) {
        probeFailure = error;
        throw error;
      }
      return ledgerHarness.actualExpire!(rootArg, nowArg);
    });
    const outcome = await sweepToolRequestsOnce({ stateRoot, workspace: root, env: {} });
    if (probeFailure !== undefined) throw probeFailure;
    expect(ledgerModule.expireToolRequests).toHaveBeenCalled();
    expect(outcome.expired).toBe(1);
  });
});
