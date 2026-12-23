/** v0.10.12-06/12: ticket authorization, occupied names, and conditional rollback. */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callToolWithWire, connectToolClient, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { xcRegister } from './identity.js';
import { bindName, createWakeNonce, readNames, readWakeNonce, writeSession } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { readToolRequest, updateToolRequest } from '../core/toolledger.js';
import { markMailboxConsumed, readMailbox } from '../core/mailbox.js';
import type { TeamMember } from '../core/types.js';
import type { ToolDeps } from './core.js';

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
});
afterEach(async () => {
  for (const client of clients) await client.close();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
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

describe('v0.10.12-06 ticket authorization', () => {
  it('ordinary ticket cannot occupy a provisioning member; a current welcome ticket can', async () => {
    await seedMember({ sessionId: 'sid-old', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    await writeSession(stateRoot, { sessionId: 'sid-old', cwd: root, startedAt: 1, lastSeen: Date.now() });
    const ordinary = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-old' });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-old', wakeToken: ordinary.token }, 'ordinary')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'wake_ticket_not_authorized' }),
    });
    expect((await readWakeNonce(stateRoot, ordinary.token))?.used).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({ sessionId: 'sid-old', state: 'provisioning' });

    const welcomeTeam = (await readTeam(stateRoot, 'default'))!;
    welcomeTeam.members[0]!.sessionId = 'sid-old';
    await writeTeam(stateRoot, welcomeTeam);
    const welcome = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-old', provisionAttemptId: 'attempt-1' });
    const outcome = await xcRegister(stateRoot, { name: 'm', sessionId: 'sid-old', wakeToken: welcome.token }, 'welcome');
    expect(outcome.via).toBe('wake');
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-old');
  });

  it('an empty welcome attempt is refused without consuming the ticket', async () => {
    await seedMember({ sessionId: 'sid-old', state: 'provisioning', provisionAttemptId: '' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-old', provisionAttemptId: '' });
    await expect(xcRegister(stateRoot, { name: 'm', sessionId: 'sid-old', wakeToken: ticket.token }, 'empty-welcome')).rejects.toMatchObject({
      payload: expect.objectContaining({ error: 'member_provision_superseded' }),
    });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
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

describe('v0.10.12-12 registration occupancy and rollback', () => {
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

  it('rollback does not overwrite a new holder', async () => {
    await seedMember({ sessionId: '' });
    await writeSession(stateRoot, { sessionId: 'sid-new', cwd: root, startedAt: 1, lastSeen: Date.now() });
    const outcome = await xcRegister(stateRoot, { name: 'm', sessionId: 'sid-new' }, 'rollback');
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members[0]!.sessionId = 'sid-replacement';
    await writeTeam(stateRoot, team);
    await bindName(stateRoot, 'm', { sessionId: 'sid-replacement', role: 'worker', registeredAt: Date.now() });
    await expect(outcome.rollback()).resolves.toMatchObject({ ok: false });
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-replacement');
    expect((await readNames(stateRoot)).m?.sessionId).toBe('sid-replacement');
  });
});

describe('v0.10.12-12 in-flight tool transfer rename guard', () => {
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
