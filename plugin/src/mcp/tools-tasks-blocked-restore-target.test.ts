import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createToolCore } from './core.js';
import { identityStore } from './identity.js';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { readTeam } from '../core/teamstate.js';
import { writeSession } from '../core/registry.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

let root: string;
let stateRoot: string;
let core: ReturnType<typeof createToolCore>;
let client: Client;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-blocked-restore-'));
  stateRoot = join(root, '.crosschat');
  const deps = {
    stateRoot,
    workspace: root,
    env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
  };
  core = createToolCore(deps);
  for (const [name, sid] of [['a', 'sess-a'], ['b', 'sess-b']]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: Date.now(), lastSeen: Date.now() });
    await core.xc_register({ name, sessionId: sid }, `conn-${name}`);
  }
  ({ client } = await connectToolClient(deps));
});

afterEach(async () => {
  await client.close();
  await rm(root, { recursive: true, force: true });
});

function as(name: 'a' | 'b'): void {
  identityStore.bind('__stdio__', {
    sessionKey: `xc:default:${name}`, teamId: 'default', name, agentKey: name,
    sessionId: `sess-${name}`, role: name === 'a' ? 'peer' : 'worker', boundAt: Date.now(),
  });
}

describe('repeated blocked reports preserve the restore target', () => {
  it.each(['claimed', 'in_progress'] as const)('keeps the first target, assignee and attempt from %s', async (startStatus) => {
    as('a');
    const dispatch = await callTool(client, 'xc_dispatch', { to: 'b', title: '核对', prompt: '核对' });
    const taskId = toolPayload(dispatch).taskId as string;
    as('b');
    const claim = await callTool(client, 'xc_claim', { taskId });
    const attemptId = toolPayload(claim).attemptId as string;
    if (startStatus === 'in_progress') {
      expect((await callTool(client, 'xc_report', { taskId, attemptId, status: 'in_progress' })).isError).toBeFalsy();
    }
    const before = (await readTeam(stateRoot, 'default'))!.tasks.find((task) => task.id === taskId)!;
    expect(before.status).toBe(startStatus);
    const historyLength = before.history.length;
    expect((await callTool(client, 'xc_report', { taskId, attemptId, status: 'blocked', error: '等输入' })).isError).toBeFalsy();
    expect((await callTool(client, 'xc_report', { taskId, attemptId, status: 'blocked', error: '仍在等输入' })).isError).toBeFalsy();
    const repeated = (await readTeam(stateRoot, 'default'))!.tasks.find((task) => task.id === taskId)!;
    expect(repeated.history).toHaveLength(historyLength + 2);
    expect(repeated.history.slice(historyLength).map((entry) => entry.event)).toEqual(['blocked', 'blocked']);
    expect(repeated.blockedReason).toBe('仍在等输入');

    as('a');
    const unblock = await callTool(client, 'xc_team', { action: 'unblock', taskId });
    expect(unblock.isError, JSON.stringify(toolPayload(unblock))).toBeFalsy();
    const restored = (await readTeam(stateRoot, 'default'))!.tasks.find((task) => task.id === taskId)!;
    expect({
      status: restored.status,
      assignee: restored.assignee,
      attemptId: restored.attemptId,
      attempt: restored.attempt,
    }).toEqual({ status: startStatus, assignee: 'b', attemptId, attempt: 1 });
  });
});
