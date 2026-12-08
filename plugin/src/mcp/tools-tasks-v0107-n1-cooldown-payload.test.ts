/** 真实联调 S6：dispatch 第二次冷却压制必须把 wakeSuppressedCooldownMs 透传到 payload。 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connectToolClient, callTool, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { engineLogFile } from '../core/paths.js';

let root: string;
let stateRoot: string;
let client: Client;
let closeClient: () => Promise<void>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-n1-dispatch-payload-'));
  stateRoot = join(root, '.crosschat');
  await mkdir(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
  const now = Date.now();
  const team = newTeamState({
    teamId: 'default', founderKey: 'a', now,
    founder: { key: 'a', sessionId: 'sess-a', role: 'worker', joinedAt: now, lastSeen: now },
  });
  team.members.push({ key: 'b', sessionId: 'sess-b', role: 'worker', joinedAt: now, lastSeen: now });
  await writeTeam(stateRoot, team);
  identityStore.bind('__stdio__', {
    sessionKey: 'xc:default:a', teamId: 'default', name: 'a', agentKey: 'a',
    sessionId: 'sess-a', role: 'worker', boundAt: now,
  });
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
  });
  client = connection.client;
  closeClient = connection.close;
});

afterEach(async () => {
  await closeClient();
  identityStore.unbind('__stdio__');
  await rm(root, { recursive: true, force: true });
});

describe('v0.10.7 N1：dispatch 冷却回执 payload', () => {
  it('首次派单落全文与一条审计；第二次同收件人payload带120000且零新增wake-skipped', async () => {
    const first = await callTool(client, 'xc_dispatch', { to: 'b', title: '第一张', prompt: 'first' });
    expect(first.isError).toBeFalsy();
    expect(toolPayload(first)['delivered']).toBe('mailbox');
    expect(toolPayload(first)['wakeSuppressedCooldownMs']).toBeUndefined();
    expect(String(toolPayload(first)['note'])).toContain('一行开启');

    const second = await callTool(client, 'xc_dispatch', { to: 'b', title: '第二张', prompt: 'second' });
    expect(second.isError).toBeFalsy();
    expect(toolPayload(second)['delivered']).toBe('mailbox');
    expect(toolPayload(second)['wakeSuppressedCooldownMs']).toBe(120_000);
    expect(String(toolPayload(second)['note'])).toContain('已记录完整指引');
    const events = (await readFile(engineLogFile(stateRoot), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.filter((event) => event['event'] === 'wake-skipped')).toHaveLength(1);
  });
});
