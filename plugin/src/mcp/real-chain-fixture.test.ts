import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { writeSession } from '../core/registry.js';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { writePeerBaseRecord } from '../core/peerdir.js';
import { identityStore } from '../mcp/identity.js';
import { clearPeerSessionContext, getPeerSessionContext, setPeerSessionContext } from '../mcp/peer-drain.js';
import { resetPeerServicesForTests } from '../mcp/peer-services.js';
import { stopPeerEndpoint } from '../transport/pipe.js';
import type { ToolDeps } from '../mcp/core.js';
import {
  callToolWithWire,
  connectToolClient,
  toolPayload,
  type ToolClientConnection,
} from '../test-setup/mcp-client.js';

let root: string;
let deps: ToolDeps;
const connections: ToolClientConnection[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xc-real-chain-fixture-'));
  const stateRoot = join(root, '.crosschat');
  const peerRoot = join(root, 'peers');
  mkdirSync(peerRoot, { recursive: true });
  deps = {
    stateRoot,
    workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
  };
  resetPeerServicesForTests();
});

afterEach(async () => {
  clearPeerSessionContext();
  resetPeerServicesForTests();
  for (const connection of connections.splice(0)) await connection.close();
  await stopPeerEndpoint();
  rmSync(root, { recursive: true, force: true });
});

async function connect(transportSessionId: string): Promise<ToolClientConnection> {
  const connection = await connectToolClient(deps, { transportSessionId });
  connections.push(connection);
  return connection;
}

async function anchor(sessionId: string): Promise<void> {
  const now = Date.now();
  await writePeerBaseRecord(deps.env['XC_MESSAGING_DIR']!, {
    sessionId,
    cwd: root,
    pid: process.pid,
    startedAt: now,
    lastSeen: now,
    permissionMode: 'prompting',
    source: null,
  });
  await writeSession(deps.stateRoot, { sessionId, cwd: root, startedAt: now, lastSeen: now });
}

it('registers the production tool set including doctor and verifies bytes by request ID', async () => {
  const connection = await connect('fixture-doctor');
  const { tools } = await connection.client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual([
    'xc_claim', 'xc_dispatch', 'xc_doctor', 'xc_identify', 'xc_overview',
    'xc_read', 'xc_relay', 'xc_report', 'xc_review', 'xc_team',
  ]);

  const exchange = await callToolWithWire(connection, 'xc_doctor', {});
  expect(exchange.request.id).toBeTypeOf('number');
  expect(exchange.response.id).toBe(exchange.request.id);
  expect(exchange.response.result).toEqual(exchange.result);
  expect(JSON.parse(exchange.responseBytes)).toEqual(exchange.response);
  expect(toolPayload(exchange.result)['plugin']).toMatchObject({ name: 'zcode-crosschat' });
}, 30000);

it('keeps two same-process team connections distinct and correlates concurrent calls by ID', async () => {
  const first = await connect('fixture-first');
  const second = await connect('fixture-second');
  const now = Date.now();
  await anchor('sess_fixture_first');
  await anchor('sess_fixture_second');

  const [firstRegistration, secondRegistration] = await Promise.all([
    callToolWithWire(first, 'xc_identify', { name: 'fixture-first', sessionId: 'sess_fixture_first' }),
    callToolWithWire(second, 'xc_identify', { name: 'fixture-second', sessionId: 'sess_fixture_second' }),
  ]);
  expect(firstRegistration.result.isError, JSON.stringify(toolPayload(firstRegistration.result))).toBeFalsy();
  expect(secondRegistration.result.isError, JSON.stringify(toolPayload(secondRegistration.result))).toBeFalsy();
  expect(firstRegistration.response.id).toBe(firstRegistration.request.id);
  expect(secondRegistration.response.id).toBe(secondRegistration.request.id);
  expect(firstRegistration.responseBytes).toContain('xc:default:fixture-first');
  expect(firstRegistration.responseBytes).not.toContain('xc:default:fixture-second');
  expect(secondRegistration.responseBytes).toContain('xc:default:fixture-second');
  expect(secondRegistration.responseBytes).not.toContain('xc:default:fixture-first');
  expect(identityStore.get('fixture-first')).toMatchObject({ name: 'fixture-first', sessionId: 'sess_fixture_first', boundAt: expect.any(Number) });
  expect(identityStore.get('fixture-second')).toMatchObject({ name: 'fixture-second', sessionId: 'sess_fixture_second', boundAt: expect.any(Number) });
  expect(identityStore.get('fixture-first')?.sessionId).not.toBe(identityStore.get('fixture-second')?.sessionId);

  const [firstStatus, secondStatus] = await Promise.all([
    callToolWithWire(first, 'xc_overview', { view: 'status' }),
    callToolWithWire(second, 'xc_overview', { view: 'status' }),
  ]);
  for (const exchange of [firstStatus, secondStatus]) {
    expect(exchange.response.id).toBe(exchange.request.id);
    expect(JSON.parse(exchange.responseBytes)).toEqual(exchange.response);
  }
  expect(identityStore.get('fixture-first')?.sessionId).toBe('sess_fixture_first');
  expect(identityStore.get('fixture-second')?.sessionId).toBe('sess_fixture_second');
}, 30000);

it('matches production pending-interrupt decoration by default and supports explicit opt-out', async () => {
  const defaultConnection = await connect('fixture-default');
  const optOutConnection = await connectToolClient(deps, {
    transportSessionId: 'fixture-optout', decoratePendingNotices: false,
  });
  connections.push(optOutConnection);
  await anchor('sess_fixture_default');
  await anchor('sess_fixture_optout');
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'fixture-default', now });
  team.leadKey = 'fixture-default';
  team.members.push(
    { key: 'fixture-default', sessionId: 'sess_fixture_default', role: 'worker', joinedAt: now, lastSeen: now },
    { key: 'fixture-optout', sessionId: 'sess_fixture_optout', role: 'peer', joinedAt: now, lastSeen: now },
  );
  await writeTeam(deps.stateRoot, team);
  for (const [connection, name, sessionId] of [
    [defaultConnection, 'fixture-default', 'sess_fixture_default'],
    [optOutConnection, 'fixture-optout', 'sess_fixture_optout'],
  ] as const) {
    const identified = await callToolWithWire(connection, 'xc_identify', { name, sessionId });
    expect(identified.result.isError, JSON.stringify(toolPayload(identified.result))).not.toBe(true);
    await appendMailbox(deps.stateRoot, 'default', name, createMessage('fixture-peer', name, 'interrupt', { interrupt: true }));
  }
  const decorated = await callToolWithWire(defaultConnection, 'xc_doctor', {});
  expect(toolPayload(decorated.result)).toMatchObject({ pendingInterrupt: 1 });
  const plain = await callToolWithWire(optOutConnection, 'xc_doctor', {});
  expect(toolPayload(plain.result)).not.toHaveProperty('pendingInterrupt');
}, 30000);

it('close releases streams and identity before the caller removes its explicit root', async () => {
  const connection = await connect('fixture-close');
  await anchor('sess_fixture_close');
  const identified = await callToolWithWire(connection, 'xc_identify', { name: 'fixture-close', sessionId: 'sess_fixture_close' });
  expect(identified.result.isError, JSON.stringify(toolPayload(identified.result))).not.toBe(true);
  expect(identityStore.get('fixture-close')).toMatchObject({ name: 'fixture-close', sessionId: 'sess_fixture_close' });
  setPeerSessionContext({ sessionId: 'sess_fixture_close', root });
  expect(getPeerSessionContext()?.sessionId).toBe('sess_fixture_close');
  await connection.close();
  connections.splice(connections.indexOf(connection), 1);
  expect(identityStore.get('fixture-close')).toBeUndefined();
  expect(connection.closed).toBe(true);
  expect(connection.serverStdin.destroyed).toBe(true);
  expect(connection.serverStdout.destroyed).toBe(true);
  clearPeerSessionContext();
  rmSync(root, { recursive: true, force: true });
  expect(existsSync(root)).toBe(false);
}, 30000);
