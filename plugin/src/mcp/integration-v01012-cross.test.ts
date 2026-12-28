/** Cross-lane integration regressions for the v0.10.12 merged tree. */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, createWakeNonce, readNames, readWakeNonce, unbindName, writeSession } from '../core/registry.js';
import { appendHeldMessage, readHeldMessages, writeInboundPolicy } from '../core/policy.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { readToolRequest, updateToolRequest } from '../core/toolledger.js';
import { approvalsFile } from '../core/paths.js';
import { buildApprovalFile, writeApprovalFile } from '../core/toolapproval.js';
import { TOOL_REQUEST_OBSERVATION_PLACEHOLDER } from '../core/mail-summary.js';
import { writePeerBaseRecord } from '../core/peerdir.js';
import { resetPeerServicesForTests } from './peer-services.js';
import { readStoppedMemberFinalMessages } from '../hooks/shared.js';
import type { ToolDeps } from './core.js';

const barrier = vi.hoisted(() => ({
  waiting: false,
  release: undefined as undefined | Promise<void>,
  entered: undefined as undefined | (() => void),
  policyArmed: false,
  policyReads: 0,
  policyRelease: undefined as undefined | Promise<void>,
  policyEntered: undefined as undefined | (() => void),
}));

vi.mock('../core/lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/lock.js')>();
  return {
    ...actual,
    withTeamLock: async <T>(stateRoot: string, teamId: string, fn: () => Promise<T> | T, options?: { waitMs?: number }): Promise<T> => {
      const source = fn.toString();
      if (barrier.waiting && (source.includes('heldMessage') || source.includes('heldTargetSessionId'))) {
        barrier.waiting = false;
        barrier.entered?.();
        await barrier.release!;
      }
      return actual.withTeamLock(stateRoot, teamId, fn, options);
    },
  };
});

vi.mock('../core/policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/policy.js')>();
  return {
    ...actual,
    readInboundPolicy: async (...args: Parameters<typeof actual.readInboundPolicy>) => {
      if (barrier.policyArmed) {
        barrier.policyReads += 1;
        if (barrier.policyReads === 2) {
          barrier.policyArmed = false;
          barrier.policyEntered?.();
          await barrier.policyRelease!;
          return { mode: 'hold', source: 'policy' };
        }
      }
      return actual.readInboundPolicy(...args);
    },
  };
});

const SECRET = 'CROSS-LANE-REQUEST-ARG-MUST-NOT-LEAK';
const TOOL = 'mcp__fixture__probe';
let root: string;
let stateRoot: string;
let deps: ToolDeps;
let a: ToolClientConnection;
let b: ToolClientConnection;
let c: ToolClientConnection;
let requestId: string;

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-v01012-cross-');
  stateRoot = join(root, 'state');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  await mkdir(deps.env.XC_MESSAGING_DIR!, { recursive: true });
  resetPeerServicesForTests();
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
  team.leadKey = 'c';
  team.members.push(
    { key: 'a', sessionId: 'sid-a', role: 'worker', joinedAt: now, lastSeen: now },
    { key: 'b', sessionId: 'sid-b', role: 'worker', joinedAt: now, lastSeen: now },
    { key: 'c', sessionId: 'sid-c', role: 'peer', joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const [key, sid] of [['a', 'sid-a'], ['b', 'sid-b'], ['c', 'sid-c']]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: 1, lastSeen: 1 });
    await bindName(stateRoot, key, { sessionId: sid, role: 'worker', registeredAt: 1 });
  }
  [a, b, c] = await Promise.all(['a', 'b', 'c'].map((key) => connectToolClient(deps, { transportSessionId: `conn-${key}` })));
  for (const key of ['a', 'b', 'c']) identityStore.bind(`conn-${key}`, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: `sid-${key}`, role: key === 'c' ? 'peer' : 'worker', boundAt: now,
  });
  requestId = '11111111-1111-4111-8111-111111111111';
});

afterEach(async () => {
  barrier.waiting = false;
  barrier.release = undefined;
  barrier.entered = undefined;
  barrier.policyArmed = false;
  barrier.policyReads = 0;
  barrier.policyRelease = undefined;
  barrier.policyEntered = undefined;
  await Promise.all([a, b, c].map((connection) => connection.close()));
  await rm(root, { recursive: true, force: true });
});

function request(args: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'tool_request', requestId, from: 'a', tool: TOOL, args: { secret: SECRET }, reason: 'probe', approval: { required: true }, ...args });
}
function result(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'tool_result', requestId, from: 'b', tool: TOOL, status: 'ok', result: { pong: true }, ts: 123, ...overrides });
}
async function relay(client: ToolClientConnection, to: string, msg: string, extras: Record<string, unknown> = {}) {
  return callToolWithWire(client, 'xc_relay', { to, msg, delivery: 'mailbox', ...extras });
}
async function approve(): Promise<void> {
  await writeApprovalFile(stateRoot, buildApprovalFile({
    requestId, decision: 'approved', approvedBy: 'user', decidedAt: Date.now(), expiresAt: Date.now() + 60_000, tool: TOOL,
  }));
}
async function issueRequest(): Promise<void> {
  const sent = await relay(a, 'b[team]', request());
  expect(sent.result.isError, JSON.stringify(toolPayload(sent.result))).not.toBe(true);
  expect((await readToolRequest(stateRoot, requestId))?.state).toBe('pending');
}
function armPolicySwitchToHold(): { entered: Promise<void>; release: () => void } {
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  barrier.policyArmed = true;
  barrier.policyReads = 0;
  barrier.policyEntered = entered;
  barrier.policyRelease = releasePromise;
  return { entered: enteredPromise, release };
}
function armLockBarrier(): { entered: Promise<void>; release: () => void } {
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  barrier.waiting = true;
  barrier.entered = entered;
  barrier.release = releasePromise;
  return { entered: enteredPromise, release };
}

describe('v0.10.12 cross-lane interactions', () => {
  it('A01 core hold recheck rejects a same-name takeover after the second policy read and before append', async () => {
    await writeInboundPolicy(stateRoot, 'default', 'accept');
    await appendHeldMessage(stateRoot, 'default', 'b', createMessage('c', 'b', 'existing held'));
    const replacement = await connectToolClient(deps, { transportSessionId: 'conn-b-new' });
    try {
      await writeSession(stateRoot, { sessionId: 'sid-b-new', cwd: root, startedAt: 1, lastSeen: 1 });
      const policySwitch = armPolicySwitchToHold();
      const lock = armLockBarrier();
      const pending = relay(a, 'b[team]', 'must not reach the new holder');
      await policySwitch.entered;
      await writeInboundPolicy(stateRoot, 'default', 'hold');
      policySwitch.release();
      await lock.entered;
      const takeover = await callToolWithWire(replacement, 'xc_identify', { name: 'b', sessionId: 'sid-b-new', takeover: true });
      expect(takeover.result.isError, JSON.stringify(toolPayload(takeover.result))).not.toBe(true);
      expect((await readTeam(stateRoot, 'default'))?.members.find((member) => member.key === 'b')?.sessionId).toBe('sid-b-new');
      lock.release();
      const response = await pending;
      expect((await readHeldMessages(stateRoot, 'default', 'b')).map((message) => message.content)).toEqual(['existing held']);
      expect(response.result.isError).toBe(true);
      expect(toolPayload(response.result)).toMatchObject({ error: 'identity_stale' });

      // Repeat the accept→hold policy switch without a takeover. The real MCP
      // call must complete, proving appendHeldMessage does not self-deadlock.
      await writeInboundPolicy(stateRoot, 'default', 'accept');
      const freshSwitch = armPolicySwitchToHold();
      const fresh = relay(a, 'b[team]', 'fresh held');
      await freshSwitch.entered;
      await writeInboundPolicy(stateRoot, 'default', 'hold');
      freshSwitch.release();
      const freshResponse = await fresh;
      expect(freshResponse.result.isError, JSON.stringify(toolPayload(freshResponse.result))).not.toBe(true);
      expect((await readHeldMessages(stateRoot, 'default', 'b')).map((message) => message.content)).toEqual(['existing held', 'fresh held']);
    } finally {
      barrier.waiting = false;
      barrier.release = undefined;
      barrier.entered = undefined;
      barrier.policyArmed = false;
      barrier.policyRelease = undefined;
      barrier.policyEntered = undefined;
      await replacement.close();
    }
  });

  it('P1: the production guard hold path still appends to a same-name replacement', async () => {
    await writeInboundPolicy(stateRoot, 'default', 'hold');
    await appendHeldMessage(stateRoot, 'default', 'b', createMessage('c', 'b', 'existing held'));
    const replacement = await connectToolClient(deps, { transportSessionId: 'conn-b-new' });
    try {
      await writeSession(stateRoot, { sessionId: 'sid-b-new', cwd: root, startedAt: 1, lastSeen: 1 });
      const lock = armLockBarrier();
      const pending = relay(a, 'b[team]', 'must not reach the new holder');
      await lock.entered;
      const takeover = await callToolWithWire(replacement, 'xc_identify', { name: 'b', sessionId: 'sid-b-new', takeover: true });
      expect(takeover.result.isError, JSON.stringify(toolPayload(takeover.result))).not.toBe(true);
      expect((await readTeam(stateRoot, 'default'))?.members.find((member) => member.key === 'b')?.sessionId).toBe('sid-b-new');
      lock.release();
      const response = await pending;
      expect((await readHeldMessages(stateRoot, 'default', 'b')).map((message) => message.content)).toEqual(['existing held']);
      expect(response.result.isError).toBe(true);
      expect(toolPayload(response.result)).toMatchObject({ error: 'identity_stale' });
    } finally {
      barrier.waiting = false;
      barrier.release = undefined;
      barrier.entered = undefined;
      await replacement.close();
    }
  });

  it('A01 and B03 agree that an answered refusal is final for both approval actions', async () => {
    await issueRequest();
    await approve();
    await callToolWithWire(b, 'xc_read', { scope: 'mail', id: (await readMailbox(stateRoot, 'default', 'b'))[0]!.id });
    const answered = await relay(b, 'a[team]', result({ status: 'refused', result: undefined, reason: 'declined' }));
    expect(answered.result.isError, JSON.stringify(toolPayload(answered.result))).not.toBe(true);
    expect(await readToolRequest(stateRoot, requestId)).toMatchObject({ state: 'refused', resultMessageId: expect.any(String) });
    const ledgerBefore = await readFile(approvalsFile(stateRoot, requestId), 'utf8');
    const mailboxBefore = await readMailbox(stateRoot, 'default', 'a');
    for (const action of ['approve', 'deny'] as const) {
      const review = await callToolWithWire(c, 'xc_review', { action, axis: 'approval', id: requestId });
      expect(toolPayload(review.result)).toMatchObject({ error: 'request_already_finalized', ledgerState: 'refused' });
    }
    expect(await readFile(approvalsFile(stateRoot, requestId), 'utf8')).toBe(ledgerBefore);
    expect(await readMailbox(stateRoot, 'default', 'a')).toEqual(mailboxBefore);
  });

  it('P1: A01 and B03 agree when an answered refusal has an empty resultMessageId', async () => {
    await issueRequest();
    await approve();
    await callToolWithWire(b, 'xc_read', { scope: 'mail', id: (await readMailbox(stateRoot, 'default', 'b'))[0]!.id });
    expect((await relay(b, 'a[team]', result({ status: 'refused', result: undefined, reason: 'declined' }))).result.isError).not.toBe(true);
    await updateToolRequest(stateRoot, requestId, (ledger) => ({ ...ledger, resultMessageId: '' }));
    const retry = await relay(b, 'a[team]', result({ status: 'refused', result: undefined, error: 'declined', ts: 999 }));
    expect(toolPayload(retry.result)).toMatchObject({ errorClass: 'request_result_conflict' });
    const review = await callToolWithWire(c, 'xc_review', { action: 'approve', axis: 'approval', id: requestId });
    expect(toolPayload(review.result)).toMatchObject({ error: 'request_already_finalized', ledgerState: 'refused' });
  });

  it('B03 revocation wins before an orphan identical result can be claimed', async () => {
    await issueRequest();
    await callToolWithWire(b, 'xc_read', { scope: 'mail', id: (await readMailbox(stateRoot, 'default', 'b'))[0]!.id });
    expect((await readToolRequest(stateRoot, requestId))?.state).toBe('refused');
    expect(toolPayload((await callToolWithWire(c, 'xc_review', { action: 'approve', axis: 'approval', id: requestId })).result)['decision']).toBe('approved');
    const orphan = createMessage('b', 'a', result());
    await appendMailbox(stateRoot, 'default', 'a', orphan);
    const requestResultsBeforeRetry = async () => (await readMailbox(stateRoot, 'default', 'a')).filter((message) => {
      try { const frame = JSON.parse(message.content); return frame.type === 'tool_result' && frame.requestId === requestId; } catch { return false; }
    }).map((message) => message.id);
    const beforeRetry = await requestResultsBeforeRetry();
    const nonLead = await callToolWithWire(a, 'xc_review', { action: 'deny', axis: 'approval', id: requestId });
    expect(toolPayload(nonLead.result)).toMatchObject({ error: 'not_lead' });
    expect((await readToolRequest(stateRoot, requestId))?.state).toBe('approved');
    const revoked = await callToolWithWire(c, 'xc_review', { action: 'deny', axis: 'approval', id: requestId });
    expect(toolPayload(revoked.result)['decision']).toBe('denied');
    const retry = await relay(b, 'a[team]', result({ ts: 999 }));
    expect(retry.result.isError).toBe(true);
    expect(toolPayload(retry.result)).toMatchObject({ errorClass: 'request_not_approved' });
    expect(await requestResultsBeforeRetry()).toEqual(beforeRetry);
    expect(beforeRetry).toContain(orphan.id);
    expect(await readToolRequest(stateRoot, requestId)).toMatchObject({ state: 'denied' });
  });

  it('D12 terminal non-refusal states allow rename while gate refusal blocks and answered executor refusal allows', async () => {
    await issueRequest();
    await callToolWithWire(b, 'xc_read', { scope: 'mail', id: (await readMailbox(stateRoot, 'default', 'b'))[0]!.id });
    await callToolWithWire(a, 'xc_read', { scope: 'inbox' });
    for (const state of ['executed', 'error', 'denied', 'expired'] as const) {
      await updateToolRequest(stateRoot, requestId, (ledger) => ({ ...ledger, state }));
      const renamed = await callToolWithWire(a, 'xc_identify', { name: `a-${state}`, sessionId: 'sid-a' });
      expect(renamed.result.isError, JSON.stringify(toolPayload(renamed.result))).not.toBe(true);
      expect((await readNames(stateRoot))[`a-${state}`]?.sessionId).toBe('sid-a');
      expect((await readToolRequest(stateRoot, requestId))?.from).toBe('a');
      const stale = await relay(b, `a-${state}[team]`, result());
      expect(stale.result.isError).toBe(true);
      expect(toolPayload(stale.result)).toMatchObject({
        errorClass: state === 'executed' || state === 'error' ? 'recipient_mismatch' : 'request_not_approved',
      });
      const restored = await callToolWithWire(a, 'xc_identify', { name: 'a', sessionId: 'sid-a' });
      expect(restored.result.isError, JSON.stringify(toolPayload(restored.result))).not.toBe(true);
    }

    await updateToolRequest(stateRoot, requestId, (ledger) => ({ ...ledger, state: 'refused', decidedBy: 'gate', decisionSource: 'gate', decisionReason: 'approval missing' }));
    const gateRefused = await callToolWithWire(a, 'xc_identify', { name: 'a-gate-refused', sessionId: 'sid-a' });
    expect(gateRefused.result.isError).toBe(true);
    expect(toolPayload(gateRefused.result)).toMatchObject({ error: 'team_rename_blocked' });

    await updateToolRequest(stateRoot, requestId, (ledger) => ({ ...ledger, state: 'refused', decidedBy: 'b', decisionSource: 'executor', resultMessageId: 'executor-refusal-result' }));
    const answeredRefusal = await callToolWithWire(a, 'xc_identify', { name: 'a-answered-refused', sessionId: 'sid-a' });
    expect(answeredRefusal.result.isError, JSON.stringify(toolPayload(answeredRefusal.result))).not.toBe(true);
    expect((await readNames(stateRoot))['a-answered-refused']?.sessionId).toBe('sid-a');
  });

  it('D12 pending transfer blocks both parties from rename with team_rename_blocked', async () => {
    await issueRequest();
    const ledgerBefore = await readToolRequest(stateRoot, requestId);
    const teamBefore = await readTeam(stateRoot, 'default');
    for (const [client, name] of [[a, 'a-new'], [b, 'b-new']] as const) {
      const renamed = await callToolWithWire(client, 'xc_identify', { name, sessionId: client === a ? 'sid-a' : 'sid-b' });
      expect(toolPayload(renamed.result)).toMatchObject({ error: 'team_rename_blocked' });
    }
    expect(await readToolRequest(stateRoot, requestId)).toEqual(ledgerBefore);
    expect(await readTeam(stateRoot, 'default')).toEqual(teamBefore);
  });

  it('E10 removed init guard and D06 ticket predicate allow a released new name to take over', async () => {
    const stopped = await callToolWithWire(c, 'xc_team', { action: 'member-stop', name: 'b' });
    expect(stopped.result.isError, JSON.stringify(toolPayload(stopped.result))).not.toBe(true);
    const oldInit = await callToolWithWire(b, 'xc_team', { action: 'init', takeover: true });
    expect(toolPayload(oldInit.result)).toMatchObject({ error: 'member_removed' });
    await unbindName(stateRoot, 'b', 'sid-b');
    const replacement = await connectToolClient(deps, { transportSessionId: 'conn-new-name' });
    try {
      await writeSession(stateRoot, { sessionId: 'sid-b', cwd: root, startedAt: 1, lastSeen: 1, liveness: 'dead' });
      await writePeerBaseRecord(deps.env.XC_MESSAGING_DIR!, { sessionId: 'sid-b', cwd: root, source: null, startedAt: 1, lastSeen: 1, stateRoot });
      const registered = await callToolWithWire(replacement, 'xc_identify', { name: 'new-name', sessionId: 'sid-b' });
      expect(registered.result.isError, JSON.stringify(toolPayload(registered.result))).not.toBe(true);
      const { token } = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'new-name', sid: 'sid-b', now: Date.now() });
      const woke = await callToolWithWire(replacement, 'xc_identify', { name: 'new-name', sessionId: 'sid-b', wakeToken: token });
      expect(woke.result.isError, JSON.stringify(toolPayload(woke.result))).not.toBe(true);
      expect(toolPayload(woke.result)).toMatchObject({ via: 'wake' });
      expect((await readWakeNonce(stateRoot, token))?.used).toBe(true);
      const init = await callToolWithWire(replacement, 'xc_team', { action: 'init', takeover: true });
      expect(init.result.isError, JSON.stringify(toolPayload(init.result))).not.toBe(true);
      expect((await readTeam(stateRoot, 'default'))?.leadKey).toBe('new-name');
      expect((await readTeam(stateRoot, 'default'))?.members.find((member) => member.key === 'b')?.state).toBe('removed');
    } finally {
      await replacement.close();
    }
  });

  it('D06 final-message seam is not replaced by E08 delivery-only stop notices', async () => {
    const earlier = createMessage('c', 'b', 'earlier mailbox message');
    await appendMailbox(stateRoot, 'default', 'b', earlier);
    const stopped = await callToolWithWire(c, 'xc_team', { action: 'member-stop', name: 'b' });
    expect(stopped.result.isError, JSON.stringify(toolPayload(stopped.result))).not.toBe(true);
    const fact = (await readTeam(stateRoot, 'default'))!.stopNotices![0]!;
    expect(fact.notices.map((notice) => notice.id)).not.toContain(earlier.id);
    expect(fact.notices.map((notice) => notice.id)).toContain(fact.shutdownMessageId);
    expect((await readStoppedMemberFinalMessages(stateRoot, 'sid-b', 'b', [fact.shutdownMessageId])).map((message) => message.id)).toEqual([fact.shutdownMessageId]);
    expect(await readStoppedMemberFinalMessages(stateRoot, 'sid-new', 'b', [fact.shutdownMessageId])).toEqual([]);
  });

  it('C02 masks relay reply excerpts after frame validation and keeps stop evidence free of request parameters', async () => {
    await issueRequest();
    const invalid = await relay(b, 'a[team]', result({ status: 'invalid' }), { replyTo: (await readMailbox(stateRoot, 'default', 'b'))[0]!.id });
    expect(invalid.result.isError).toBe(true);
    expect(toolPayload(invalid.result)).toMatchObject({ error: 'tool_result_rejected', errorClass: 'invalid_frame' });
    expect(await readMailbox(stateRoot, 'default', 'a')).toEqual([]);
    const reply = await relay(b, 'a[team]', 'reply body', { replyTo: (await readMailbox(stateRoot, 'default', 'b'))[0]!.id });
    expect(reply.result.isError).not.toBe(true);
    const saved = (await readMailbox(stateRoot, 'default', 'a'))[0]!;
    expect(saved.replyToExcerpt).toBe(`回复关联 ${saved.replyTo}（原消息摘录已省略）`);
    expect(saved.replyToExcerpt).not.toContain(SECRET);
    expect(reply.responseBytes).not.toContain(SECRET);
    const read = await callToolWithWire(a, 'xc_read', { scope: 'inbox' });
    expect(read.responseBytes).not.toContain(SECRET);
    const stopped = await callToolWithWire(c, 'xc_team', { action: 'member-stop', name: 'b' });
    expect(stopped.result.isError).not.toBe(true);
    const teamText = await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8');
    expect(teamText).not.toContain(SECRET);
    expect(teamText).not.toContain('"type":"tool_request"');
    const fact = (await readTeam(stateRoot, 'default'))!.stopNotices![0]!;
    expect(fact.notices.every((notice) => !notice.content.includes(SECRET))).toBe(true);
    const archive = await readFile(join(stateRoot, 'archive', 'b', 'meta.json'), 'utf8');
    expect(archive).not.toContain(SECRET);
    expect(archive).toContain(TOOL_REQUEST_OBSERVATION_PLACEHOLDER);
  });
});
