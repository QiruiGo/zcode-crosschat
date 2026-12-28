/** ticket authorization, occupied names, and conditional rollback. */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { wakeTicketAuthorizationMessage, xcRegister } from './identity.js';
import { bindName, createWakeNonce, readNames, readWakeNonce, writeSession } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { readToolRequest, updateToolRequest, type ToolRequestLedger } from '../core/toolledger.js';
import { markMailboxConsumed, readMailbox } from '../core/mailbox.js';
import { logEngineEvent } from '../core/log.js';
import { createDefaultPeerServices, resetPeerServicesForTests, setPeerServicesForTests } from './peer-services.js';
import { ToolError } from './protocol.js';
import type { TeamMember } from '../core/types.js';
import type { ToolDeps } from './core.js';

const fault = vi.hoisted(() => ({
  failSessionAnchor: false, failNameBind: false, failNameBindOnCall: 0, failMemberBind: false, nameBindCalls: 0,
}));
vi.mock('../core/atomic.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/atomic.js')>();
  return {
    ...actual,
    writeFileAtomic: async (file: string, content: string) => {
      if (file.replaceAll('\\', '/').endsWith('/names.json')) {
        fault.nameBindCalls++;
        if ((fault.failNameBind && fault.nameBindCalls === 1) || fault.nameBindCalls === fault.failNameBindOnCall) {
          throw new Error('injected name binding commit failure');
        }
      }
      if (fault.failMemberBind && file.replaceAll('\\', '/').endsWith('/team.json')) {
        throw new Error('injected member binding commit failure');
      }
      if (fault.failSessionAnchor && file.replaceAll('\\', '/').includes('/sessions/sid-current.json')) {
        throw new Error('injected session anchor commit failure');
      }
      return actual.writeFileAtomic(file, content);
    },
  };
});

let root: string;
let stateRoot: string;
let deps: ToolDeps;
let clients: ToolClientConnection[];
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01012-occupancy-'));
  stateRoot = join(root, '.crosschat');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  saved = [];
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    saved.push([key, process.env[key]]);
    process.env[key] = join(root, 'home');
  }
  clients = [];
  fault.failSessionAnchor = false;
  fault.failNameBind = false;
  fault.failNameBindOnCall = 0;
  fault.failMemberBind = false;
  fault.nameBindCalls = 0;
  resetPeerServicesForTests();
});
afterEach(async () => {
  for (const client of clients) await client.close();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  resetPeerServicesForTests();
  await rm(root, { recursive: true, force: true });
});

async function seedMember(member: Partial<TeamMember> = {}): Promise<void> {
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'm', now,
    founder: { key: 'm', sessionId: 'sid-old', role: 'worker', joinedAt: now, lastSeen: now, ...member } });
  await writeTeam(stateRoot, team);
}

async function connect(name: string): Promise<ToolClientConnection> {
  const client = await connectToolClient(deps, { transportSessionId: name });
  clients.push(client);
  return client;
}

async function identify(client: ToolClientConnection, name: string, sessionId: string): Promise<Record<string, unknown>> {
  const exchange = await callToolWithWire(client, 'xc_identify', { name, sessionId });
  expect(exchange.result.isError, JSON.stringify(toolPayload(exchange.result))).toBeFalsy();
  return toolPayload(exchange.result);
}

async function engineEvents(): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(join(stateRoot, 'logs/engine.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function renameWithTransferState(patch: Partial<ToolRequestLedger>) {
  const alpha = await connect('rename-state-alpha');
  const beta = await connect('rename-state-beta');
  await writeSession(stateRoot, { sessionId: 'rename-state-sid', cwd: root, startedAt: 1, lastSeen: Date.now() });
  await writeSession(stateRoot, { sessionId: 'rename-state-beta-sid', cwd: root, startedAt: 1, lastSeen: Date.now() });
  await identify(alpha, 'alpha', 'rename-state-sid');
  await identify(beta, 'beta', 'rename-state-beta-sid');
  const requestId = 'rename-state-transfer';
  const relay = await callToolWithWire(alpha, 'xc_relay', {
    to: 'beta[team]',
    msg: JSON.stringify({ type: 'tool_request', requestId, from: 'alpha', tool: 'mcp__probe__ping', args: {}, reason: 'rename state guard', approval: { required: true } }),
  });
  expect(relay.result.isError, JSON.stringify(toolPayload(relay.result))).toBeFalsy();
  const mail = await readMailbox(stateRoot, 'default', 'beta');
  await markMailboxConsumed(stateRoot, 'default', 'beta', mail.map((message) => message.id), Date.now());
  await updateToolRequest(stateRoot, requestId, (ledger) => ({ ...ledger, ...patch }));
  const namesBefore = await readNames(stateRoot);
  const ledgerBefore = await readFile(join(stateRoot, 'toolrequests', `${requestId}.json`), 'utf8');
  const renamed = await callToolWithWire(alpha, 'xc_identify', { name: 'renamed', sessionId: 'rename-state-sid' });
  return { renamed, namesBefore, ledgerBefore, requestId };
}

describe('ticket authorization', () => {
  it('ordinary ticket cannot occupy a provisioning member; a current welcome ticket can', async () => {
    await seedMember({ sessionId: '', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    await writeSession(stateRoot, { sessionId: 'sid-current', cwd: root, startedAt: 1, lastSeen: Date.now() });
    const ordinary = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current' });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: ordinary.token }, 'ordinary')).rejects.toMatchObject({
      payload: expect.objectContaining({
        error: 'wake_ticket_not_authorized', reason: 'empty-session-id',
        message: expect.stringContaining('member "m" has no session id yet'),
      }),
    });
    expect((await readWakeNonce(stateRoot, ordinary.token))?.used).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({ sessionId: '', state: 'provisioning' });

    const welcome = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    const outcome = await xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: welcome.token }, 'welcome');
    expect(outcome.via).toBe('wake');
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-current');
  });

  it('empty-session-id diagnostics distinguish an empty ticket target from an empty member row', () => {
    const member: TeamMember = { key: 'm', sessionId: '', role: 'worker', joinedAt: 1, lastSeen: 1 };
    expect(wakeTicketAuthorizationMessage('m', 'empty-session-id', member, 'sid-current'))
      .toContain('member "m" has no session id yet');
    expect(wakeTicketAuthorizationMessage('m', 'empty-session-id', member, ''))
      .toContain('wake ticket for "m" has no target session id');
  });

  it('an empty welcome attempt is refused without consuming the ticket', async () => {
    await seedMember({ sessionId: 'sid-old', state: 'provisioning', provisionAttemptId: '' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-old', provisionAttemptId: '' });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-old', wakeToken: ticket.token }, 'empty-welcome')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'member_provision_superseded' }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
  });

  it('a failed provisioning row refuses its welcome ticket with the failed reason and no superseded audit', async () => {
    await seedMember({ sessionId: '', state: 'failed', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: ticket.token }, 'failed-welcome')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'wake_ticket_not_authorized', reason: 'failed', message: expect.stringContaining('failed') }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    expect(await readNames(stateRoot)).toEqual({});
    expect((await engineEvents()).filter((event) => event.event === 'member-add-superseded')).toEqual([]);
  });

  it('a mismatched member SID refuses its welcome ticket without claiming the attempt is superseded', async () => {
    await seedMember({ sessionId: 'sid-holder', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: ticket.token }, 'mismatched-welcome')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'wake_ticket_not_authorized', reason: 'session-mismatch', message: expect.stringContaining('does not match') }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-holder');
    expect((await engineEvents()).filter((event) => event.event === 'member-add-superseded')).toEqual([]);
  });

  it('a missing member row reports membership rather than a superseded attempt', async () => {
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: ticket.token }, 'missing-welcome')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'wake_ticket_not_authorized', reason: 'member-missing', message: expect.stringContaining('no roster row') }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    expect((await engineEvents()).filter((event) => event.event === 'member-add-superseded')).toEqual([]);
  });

  it('a ticket without any member row is refused, including first-team bootstrap', async () => {
    for (const withOtherMember of [false, true]) {
      if (withOtherMember) {
        await seedMember({ sessionId: 'sid-other' });
        const team = (await readTeam(stateRoot, 'default'))!;
        team.founderKey = 'other';
        team.members[0]!.key = 'other';
        await writeTeam(stateRoot, team);
      }
      const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-new' });
      await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-new', wakeToken: ticket.token }, `missing-${withOtherMember}`)).rejects.toMatchObject({
        payload: expect.objectContaining({ error: 'wake_ticket_not_authorized', reason: 'member-missing' }),
      });
      expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
      expect(await readNames(stateRoot)).toEqual({});
      const team = await readTeam(stateRoot, 'default');
      expect(team?.members.some((member) => member.key === 'm')).not.toBe(true);
    }
  });

  it('old welcome attempt is refused after the member is ready', async () => {
    await seedMember({ sessionId: 'sid-old', state: 'ready', provisionAttemptId: 'attempt-2' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-old', provisionAttemptId: 'attempt-1' });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-old', wakeToken: ticket.token }, 'old-welcome')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'member_provision_superseded' }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({ sessionId: 'sid-old', state: 'ready' });
  });
});

describe('registration occupancy and rollback', () => {
  it('an otherwise valid wake ticket survives a deterministic SID occupancy rejection', async () => {
    await seedMember({ sessionId: 'sid-current', state: 'ready' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current' });
    await bindName(stateRoot, 'other', { sessionId: 'sid-current', role: 'worker', registeredAt: 1 });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: ticket.token }, 'wake-occupied')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'session_already_bound', boundName: 'other' }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    expect((await readNames(stateRoot))['m']).toBeUndefined();

    const { unbindName } = await import('../core/registry.js');
    await unbindName(stateRoot, 'other', 'sid-current');
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: ticket.token }, 'wake-retry')).resolves.toMatchObject({ via: 'wake' });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBe(true);
  });

  it('discloses a post-consumption commit failure without reviving the ticket', async () => {
    await seedMember({ sessionId: 'sid-current', state: 'ready' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current' });
    fault.failSessionAnchor = true;
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: ticket.token }, 'wake-commit-failed')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'wake_ticket_commit_failed', ticketConsumed: true, stage: 'session-anchor' }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBe(true);
  });

  it('discloses a post-consumption name-binding commit failure without reviving the ticket', async () => {
    await seedMember({ sessionId: 'sid-current', state: 'ready' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current' });
    fault.failNameBind = true;
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: ticket.token }, 'wake-name-failed')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'wake_ticket_commit_failed', ticketConsumed: true, stage: 'name-bind' }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBe(true);
    expect((await readNames(stateRoot))['m']).toBeUndefined();
  });

  it('restores the complete previous name binding when wake member binding fails', async () => {
    const now = Date.now();
    const member: TeamMember = {
      key: 'b', sessionId: 'sid-b', role: 'worker', joinedAt: 1, lastSeen: 1, state: 'ready',
    };
    await writeTeam(stateRoot, newTeamState({ teamId: 'default', founderKey: 'b', now, founder: member }));
    const previousBinding = { sessionId: 'sid-b', role: 'worker' as const, registeredAt: 1 };
    await bindName(stateRoot, 'b', previousBinding);
    const teamBefore = await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8');
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'b', sid: 'sid-b' });
    fault.failMemberBind = true;

    await expect(xcRegister(stateRoot, {
      name: 'b', sessionId: 'sid-b', role: 'peer', wakeToken: ticket.token,
    }, 'wake-member-rollback-restore')).rejects.toMatchObject({
      payload: expect.objectContaining({
        error: 'wake_ticket_commit_failed', ticketConsumed: true, stage: 'member-bind',
      }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBe(true);
    expect((await readNames(stateRoot))['b']).toEqual(previousBinding);
    expect(await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8')).toBe(teamBefore);
  });

  it('restores the complete previous name binding when hook member binding fails', async () => {
    await seedMember({ sessionId: 'sid-current', state: 'ready' });
    await writeSession(stateRoot, { sessionId: 'sid-current', cwd: root, startedAt: 1, lastSeen: Date.now() });
    const previousBinding = { sessionId: 'sid-current', role: 'worker' as const, registeredAt: 1 };
    await bindName(stateRoot, 'm', previousBinding);
    const teamBefore = await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8');
    fault.failMemberBind = true;

    await expect(xcRegister(stateRoot, {
      name: 'm', sessionId: 'sid-current', role: 'peer',
    }, 'hook-member-rollback-restore')).rejects.toThrow('injected member binding commit failure');
    expect((await readNames(stateRoot))['m']).toEqual(previousBinding);
    expect(await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8')).toBe(teamBefore);
  });

  it('removes the new name binding when wake member binding fails without a previous binding', async () => {
    await seedMember({ sessionId: 'sid-current', state: 'ready' });
    const teamBefore = await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8');
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current' });
    fault.failMemberBind = true;

    await expect(xcRegister(stateRoot, {
      name: 'm', sessionId: 'sid-current', wakeToken: ticket.token,
    }, 'wake-member-rollback-remove')).rejects.toMatchObject({
      payload: expect.objectContaining({
        error: 'wake_ticket_commit_failed', ticketConsumed: true, stage: 'member-bind',
      }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBe(true);
    expect((await readNames(stateRoot))['m']).toBeUndefined();
    expect(await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8')).toBe(teamBefore);
  });

  it('discloses both member-bind and rollback failures after ticket consumption', async () => {
    await seedMember({ sessionId: 'sid-current', state: 'ready' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current' });
    fault.failMemberBind = true;
    fault.failNameBindOnCall = 2;
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-current', wakeToken: ticket.token }, 'wake-member-and-rollback-failed')).rejects.toMatchObject({
      payload: expect.objectContaining({
        error: 'wake_ticket_commit_failed', ticketConsumed: true, stage: 'member-bind',
        rollbackError: expect.stringContaining('injected name binding commit failure'),
        message: expect.stringContaining('injected member binding commit failure'),
      }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBe(true);
  });

  it('a missing names entry does not overwrite an occupied member row', async () => {
    await seedMember();
    await writeSession(stateRoot, { sessionId: 'sid-new', cwd: root, startedAt: 1, lastSeen: Date.now() });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-new' }, 'occupied')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'name_taken', boundSessionId: 'sid-old' }),
    });
    expect((await readNames(stateRoot)).m).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-old');
  });

  it('names/member conflict and non-empty member occupancy both fail closed', async () => {
    await seedMember();
    await bindName(stateRoot, 'm', { sessionId: 'sid-conflict', role: 'worker', registeredAt: 1 });
    await writeSession(stateRoot, { sessionId: 'sid-new', cwd: root, startedAt: 1, lastSeen: Date.now() });
    const namesBefore = await readNames(stateRoot);
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-new' }, 'conflict')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'name_taken', boundSessionId: 'sid-conflict' }),
    });
    expect(await readNames(stateRoot)).toEqual(namesBefore);
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-old');
  });

  it('empty member sid is a legal first binding and an exact pair is idempotent', async () => {
    await seedMember({ sessionId: '' });
    await writeSession(stateRoot, { sessionId: 'sid-new', cwd: root, startedAt: 1, lastSeen: Date.now() });
    await xcRegister(stateRoot, { name: 'm', sessionId: 'sid-new' }, 'first');
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-new' }, 'again')).resolves.toMatchObject({ via: 'hook' });
    expect((await readNames(stateRoot)).m?.sessionId).toBe('sid-new');
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-new');
  });

  it('real identify rollback does not overwrite a new holder and discloses the failure', async () => {
    await seedMember({ sessionId: '' });
    await writeSession(stateRoot, { sessionId: 'sid-new', cwd: root, startedAt: 1, lastSeen: Date.now() });
    const client = await connect('rollback-client');
    setPeerServicesForTests({
      ...createDefaultPeerServices(deps),
      async register() {
        const team = (await readTeam(stateRoot, 'default'))!;
        team.members[0]!.sessionId = 'sid-replacement';
        await writeTeam(stateRoot, team);
        await bindName(stateRoot, 'm', { sessionId: 'sid-replacement', role: 'worker', registeredAt: Date.now() });
        throw new ToolError({ error: 'name_taken', message: 'peer name is occupied' }, 'peer name is occupied');
      },
    });
    const exchange = await callToolWithWire(client, 'xc_identify', { name: 'm', sessionId: 'sid-new' });
    expect(exchange.result.isError).toBe(true);
    expect(toolPayload(exchange.result)).toMatchObject({
      error: 'peer_axis_failed', teamAxis: { registered: true, rolledBack: false },
    });
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-replacement');
    expect((await readNames(stateRoot)).m?.sessionId).toBe('sid-replacement');
    expect((await engineEvents()).some((event) => event.event === 'identify-peer-axis-rollback-failed')).toBe(true);
  });
});

describe('rename guard answered-state matrix', () => {
  it('a gate refusal remains in flight and blocks rename', async () => {
    const { renamed, namesBefore, ledgerBefore, requestId } = await renameWithTransferState({
      state: 'refused', decidedBy: 'gate', decisionReason: 'approval missing',
    });
    expect(renamed.result.isError).toBe(true);
    expect(toolPayload(renamed.result)).toMatchObject({ error: 'team_rename_blocked' });
    expect(await readNames(stateRoot)).toEqual(namesBefore);
    expect(await readFile(join(stateRoot, 'toolrequests', `${requestId}.json`), 'utf8')).toBe(ledgerBefore);
  });

  it('an executor refusal without a result remains in flight and blocks rename', async () => {
    const { renamed, namesBefore, ledgerBefore, requestId } = await renameWithTransferState({
      state: 'refused', decidedBy: 'beta', decisionReason: 'declined',
    });
    expect(renamed.result.isError).toBe(true);
    expect(toolPayload(renamed.result)).toMatchObject({ error: 'team_rename_blocked' });
    expect(await readNames(stateRoot)).toEqual(namesBefore);
    expect(await readFile(join(stateRoot, 'toolrequests', `${requestId}.json`), 'utf8')).toBe(ledgerBefore);
  });

  it('an executor refusal with a result is answered and allows rename', async () => {
    const { renamed } = await renameWithTransferState({
      state: 'refused', decidedBy: 'beta', decisionReason: 'declined', resultMessageId: 'refusal-result',
    });
    expect(renamed.result.isError, JSON.stringify(toolPayload(renamed.result))).toBeFalsy();
    expect(toolPayload(renamed.result)).toMatchObject({ renamed: { team: true } });
  });

  it.each(['denied', 'expired'] as const)('%s is terminal and allows rename', async (state) => {
    const { renamed } = await renameWithTransferState({ state });
    expect(renamed.result.isError, JSON.stringify(toolPayload(renamed.result))).toBeFalsy();
    expect(toolPayload(renamed.result)).toMatchObject({ renamed: { team: true } });
  });

  it('a legacy refusal without provenance is answered and allows rename', async () => {
    const { renamed } = await renameWithTransferState({ state: 'refused' });
    expect(renamed.result.isError, JSON.stringify(toolPayload(renamed.result))).toBeFalsy();
    expect(toolPayload(renamed.result)).toMatchObject({ renamed: { team: true } });
  });
});

describe('in-flight tool transfer rename guard', () => {
  it('real identify and relay refuse rename for either side of an in-flight transfer', async () => {
    const alpha = await connect('rename-alpha-client');
    const beta = await connect('rename-beta-client');
    await writeSession(stateRoot, { sessionId: 'rename-sid', cwd: root, startedAt: 1, lastSeen: Date.now() });
    await writeSession(stateRoot, { sessionId: 'beta-sid', cwd: root, startedAt: 1, lastSeen: Date.now() });
    await identify(alpha, 'alpha', 'rename-sid');
    await identify(beta, 'beta', 'beta-sid');
    const requestId = 'transfer-pending';
    const relay = await callToolWithWire(alpha, 'xc_relay', {
      to: 'beta[team]',
      msg: JSON.stringify({ type: 'tool_request', requestId, from: 'alpha', tool: 'mcp__probe__ping', args: {}, reason: 'in-flight rename guard', approval: { required: true } }),
    });
    expect(relay.result.isError, JSON.stringify(toolPayload(relay.result))).toBeFalsy();
    expect(await readToolRequest(stateRoot, requestId)).toMatchObject({ from: 'alpha', to: 'beta', state: 'pending' });
    // Mark only the transport copy read so the pending ledger is the sole
    // rename blocker; relay above remains the real request creation path.
    const mail = await readMailbox(stateRoot, 'default', 'beta');
    await markMailboxConsumed(stateRoot, 'default', 'beta', mail.map((message) => message.id), Date.now());
    const ledgerBefore = await readFile(join(stateRoot, 'toolrequests', `${requestId}.json`), 'utf8');
    const namesBefore = await readNames(stateRoot);
    const teamBefore = await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8');

    for (const [client, name, sessionId] of [[alpha, 'renamed', 'rename-sid'], [beta, 'beta-renamed', 'beta-sid']] as const) {
      const exchange = await callToolWithWire(client, 'xc_identify', { name, sessionId });
      expect(exchange.result.isError).toBe(true);
      expect(toolPayload(exchange.result)).toMatchObject({ error: 'team_rename_blocked' });
      expect(await readFile(join(stateRoot, 'toolrequests', `${requestId}.json`), 'utf8')).toBe(ledgerBefore);
      expect(await readNames(stateRoot)).toEqual(namesBefore);
      expect(await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8')).toBe(teamBefore);
      expect((await readToolRequest(stateRoot, requestId))?.state).toBe('pending');
    }

    await updateToolRequest(stateRoot, requestId, (ledger) => ({ ...ledger, state: 'refused', decidedBy: 'gate', decisionReason: 'approval missing' }));
    const gateRefused = await callToolWithWire(alpha, 'xc_identify', { name: 'renamed', sessionId: 'rename-sid' });
    expect(gateRefused.result.isError).toBe(true);
    expect(toolPayload(gateRefused.result)).toMatchObject({ error: 'team_rename_blocked' });
    expect(await readNames(stateRoot)).toEqual(namesBefore);

    await updateToolRequest(stateRoot, requestId, (ledger) => ({ ...ledger, state: 'approved' }));
    const approved = await callToolWithWire(beta, 'xc_identify', { name: 'beta-renamed', sessionId: 'beta-sid' });
    expect(approved.result.isError).toBe(true);
    expect(toolPayload(approved.result)).toMatchObject({ error: 'team_rename_blocked' });
    expect(await readNames(stateRoot)).toEqual(namesBefore);

    await updateToolRequest(stateRoot, requestId, (ledger) => ({ ...ledger, state: 'executed' }));
    const renamed = await callToolWithWire(alpha, 'xc_identify', { name: 'renamed', sessionId: 'rename-sid' });
    expect(renamed.result.isError, JSON.stringify(toolPayload(renamed.result))).toBeFalsy();
    expect(toolPayload(renamed.result)).toMatchObject({ renamed: { team: true } });
  });
});
