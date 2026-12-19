/** v0.10.10-04：真实 MCP 收件箱入口的停员基线（改契约前必须绿）。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { createMessage } from '../core/mailbox.js';

let root: string;
let stateRoot: string;
let client: Client;
let close: (() => Promise<void>) | undefined;
const connectionKey = 'transport-removed-baseline';
const saved: Array<[string, string | undefined]> = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-removed-'));
  stateRoot = join(root, '.crosschat');
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    saved.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'ldr', now });
  team.members.push({ key: 'ldr', sessionId: 'sess_ldr', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' });
  await writeTeam(stateRoot, team);
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
  }, { transportSessionId: connectionKey });
  close = connection.close;
  client = connection.client;
  identityStore.bind(connectionKey, {
    sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr',
    sessionId: 'sess_ldr', role: 'worker', boundAt: now,
  });
});

afterEach(async () => {
  try {
    await close?.();
    identityStore.unbind(connectionKey);
  } finally {
    for (const [key, value] of saved.splice(0)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

it('停员后真实 xc_read inbox 得 member_removed，停机帧仍未读', async () => {
  const now = Date.now();
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members[0]!.state = 'removed';
  await writeTeam(stateRoot, team);
  const sessionId = team.members[0]!.sessionId;
  const { appendMailbox } = await import('../core/mailbox.js');
  const frame = JSON.stringify({ type: 'shutdown-request', teamId: 'default', to: 'ldr', reason: 'test stop' });
  await appendMailbox(stateRoot, 'default', 'ldr', createMessage('engine', 'ldr', frame));
  const result = await callTool(client, 'xc_read', { scope: 'inbox' });
  expect(result.isError, JSON.stringify(toolPayload(result))).toBe(true);
  expect(toolPayload(result)).toMatchObject({ error: 'member_removed', agentKey: 'ldr' });
  const { readMailbox } = await import('../core/mailbox.js');
  expect((await readMailbox(stateRoot, 'default', 'ldr'))[0]?.readAt).toBeUndefined();
  const after = (await readTeam(stateRoot, 'default'))!;
  expect(after.members[0]).toMatchObject({ state: 'removed', sessionId });
});
