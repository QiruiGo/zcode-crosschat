/** v0.10.12-09：接管与 stale 清扫先写板、后追加回执。 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { createToolCore, type ToolCore, type ToolDeps } from './core.js';
import { identityStore } from './identity.js';
import { payloadOf } from './protocol.js';
import { sweepStaleTasksOnce, withTaskEdges } from './task-edges.js';
import { readMailbox } from '../core/mailbox.js';
import { readNames, writeSession } from '../core/registry.js';
import { readTeam, writeTeam } from '../core/teamstate.js';
import type { TeamState } from '../core/types.js';

const faults = vi.hoisted(() => ({
  observeBoardTaskId: null as string | null,
  failBoardTaskId: null as string | null,
  failRebindBoard: false,
  failAppendText: null as string | null,
  events: [] as string[],
}));

vi.mock('../core/teamstate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/teamstate.js')>();
  return {
    ...actual,
    writeTeam: async (...args: Parameters<typeof actual.writeTeam>) => {
      const team = args[1] as TeamState;
      const target = team.tasks.find((task) => task.id === faults.observeBoardTaskId);
      const rebind = team.members.find((member) => member.key === 'm1' && member.sessionId === NEW);
      if ((target?.status === 'pending' && target.assignee === null) || rebind !== undefined) {
        faults.events.push('board:attempt');
        if ((target !== undefined && faults.failBoardTaskId === target.id) || (rebind !== undefined && faults.failRebindBoard)) {
          throw new Error('injected board write failure');
        }
        faults.events.push('board:ok');
      }
      return actual.writeTeam(...args);
    },
  };
});

vi.mock('../core/mailbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/mailbox.js')>();
  return {
    ...actual,
    appendMailboxLocked: async (...args: Parameters<typeof actual.appendMailboxLocked>) => {
      const text = args[3].content;
      if (faults.failAppendText !== null && text.includes(faults.failAppendText)) {
        faults.events.push('append:attempt');
        throw new Error('injected receipt append failure');
      }
      if (text.includes('stale-swept') || text.includes('revoked: member')) faults.events.push('append:ok');
      return actual.appendMailboxLocked(...args);
    },
  };
});

const OLD = 'sess-v01012-09-old';
const NEW = 'sess-v01012-09-new';
const HOME_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH'] as const;
let root: string;
let stateRoot: string;
let deps: ToolDeps;
let core: ToolCore;
let clients: Array<Awaited<ReturnType<typeof connectToolClient>>> = [];
let savedEnv: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01012-09-'));
  stateRoot = join(root, '.crosschat');
  savedEnv = HOME_KEYS.map((key) => [key, process.env[key]]);
  for (const key of HOME_KEYS) process.env[key] = join(root, 'fake-home');
  deps = {
    stateRoot,
    workspace: root,
    env: {
      XC_MESSAGING_DIR: join(root, 'peers'),
      XC_WAKE_ENABLED: 'false',
      XC_MEM_WAKE_GATE: 'off',
      XC_STALE_TASK_MINUTES: '1',
    },
  };
  core = createToolCore(deps);
  faults.observeBoardTaskId = null;
  faults.failBoardTaskId = null;
  faults.failRebindBoard = false;
  faults.failAppendText = null;
  faults.events = [];
  clients = [];
});

afterEach(async () => {
  faults.failBoardTaskId = null;
  faults.failRebindBoard = false;
  faults.failAppendText = null;
  for (const client of clients) await client.close();
  for (const key of ['conn-a', 'conn-b', 'conn-c', 'conn-m1']) identityStore.unbind(key);
  identityStore.unbind('transport-v01012-09');
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

async function register(conn: string, name: string, sid: string): Promise<void> {
  await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: Date.now(), lastSeen: Date.now() });
  const result = await core.xc_register({ name, sessionId: sid }, conn);
  expect(result.isError, JSON.stringify(payloadOf(result))).toBeFalsy();
}

async function dispatch(conn: string, to: string, title: string): Promise<string> {
  const result = await core.xc_dispatch({ to, title, prompt: `prompt:${title}` }, conn);
  const payload = payloadOf(result);
  expect(payload['error'], JSON.stringify(payload)).toBeUndefined();
  return payload['taskId'] as string;
}

async function claim(conn: string, taskId: string): Promise<string> {
  const result = await core.xc_claim({ taskId }, conn);
  const payload = payloadOf(result);
  expect(result.isError, JSON.stringify(payload)).toBeFalsy();
  return payload['attemptId'] as string;
}

async function taskOf(taskId: string) {
  const team = await readTeam(stateRoot, 'default');
  const task = team?.tasks.find((item) => item.id === taskId);
  if (task === undefined) throw new Error(`missing task ${taskId}`);
  return task;
}

async function backdate(taskId: string): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.tasks.find((task) => task.id === taskId)!.updatedAt = Date.now() - 120_000;
  await writeTeam(stateRoot, team);
}

async function takeoverFixture(): Promise<{ taskId: string; run: () => ReturnType<typeof callTool> }> {
  await register('conn-a', 'a', 'sess-v01012-09-a');
  await register('conn-m1', 'm1', OLD);
  const taskId = await dispatch('conn-a', 'm1', 'takeover task');
  await claim('conn-m1', taskId);
  faults.observeBoardTaskId = taskId;
  await writeSession(stateRoot, { sessionId: NEW, cwd: root, startedAt: Date.now(), lastSeen: Date.now() });
  return {
    taskId,
    run: async () => {
      const connection = await connectToolClient(deps, { transportSessionId: 'transport-v01012-09' });
      clients.push(connection);
      return callTool(connection.client, 'xc_identify', { name: 'm1', sessionId: NEW, takeover: true });
    },
  };
}

async function staleFixture(entry: 'timer' | 'report'): Promise<{
  taskId: string;
  run: () => Promise<unknown>;
}> {
  await register('conn-a', 'a', 'sess-v01012-09-a');
  await register('conn-b', 'b', 'sess-v01012-09-b');
  await register('conn-c', 'c', 'sess-v01012-09-c');
  const taskId = await dispatch('conn-a', 'b', 'stale task');
  await claim('conn-b', taskId);
  faults.observeBoardTaskId = taskId;
  const triggerId = await dispatch('conn-a', 'c', 'report trigger');
  const attemptId = await claim('conn-c', triggerId);
  const started = await core.xc_report({ taskId: triggerId, attemptId, status: 'in_progress' }, 'conn-c');
  expect(started.isError, JSON.stringify(payloadOf(started))).toBeFalsy();
  await backdate(taskId);
  const evidencePath = join(root, 'evidence.txt');
  await writeFile(evidencePath, 'evidence\n', 'utf8');
  return {
    taskId,
    run: async () => {
      if (entry === 'timer') return sweepStaleTasksOnce(deps);
      const result = await withTaskEdges(core, deps).xc_report({
        taskId: triggerId,
        attemptId,
        status: 'completed',
        result: 'done',
        evidence: [{ path: evidencePath }],
      }, 'conn-c');
      expect(result.isError, JSON.stringify(payloadOf(result))).toBeFalsy();
      return result;
    },
  };
}

function receipts(taskId: string, text: string) {
  return readMailbox(stateRoot, 'default', 'a').then((box) => box.filter((message) => {
    if (!message.content.includes(text)) return false;
    try {
      return (JSON.parse(message.content) as Record<string, unknown>)['taskId'] === taskId;
    } catch {
      return false;
    }
  }));
}

describe('v0.10.12-09 takeover write-before-notice', () => {
  it('写板失败：任务与名字绑定原状、零回执', async () => {
    const fixture = await takeoverFixture();
    faults.failBoardTaskId = fixture.taskId;
    const result = await fixture.run();
    expect(result.isError).toBe(true);
    expect(await taskOf(fixture.taskId)).toMatchObject({ status: 'claimed', assignee: 'm1' });
    expect((await readNames(stateRoot))['m1']?.sessionId).toBe(OLD);
    expect(await receipts(fixture.taskId, 'revoked: member')).toHaveLength(0);
  });

  it('成员换绑写板失败（原第二次写板）：任务与名字绑定原状、零回执', async () => {
    const fixture = await takeoverFixture();
    faults.failRebindBoard = true;
    const result = await fixture.run();
    expect(result.isError).toBe(true);
    expect(await taskOf(fixture.taskId)).toMatchObject({ status: 'claimed', assignee: 'm1' });
    expect((await readTeam(stateRoot, 'default'))!.members.find((member) => member.key === 'm1')?.sessionId).toBe(OLD);
    expect((await readNames(stateRoot))['m1']?.sessionId).toBe(OLD);
    expect(await receipts(fixture.taskId, 'revoked: member')).toHaveLength(0);
    expect(faults.events.at(-1)).toBe('board:attempt');
  });

  it('写板后追加失败：任务已回池、零提前回执', async () => {
    const fixture = await takeoverFixture();
    faults.failAppendText = 'revoked: member';
    const result = await fixture.run();
    expect(result.isError).toBe(true);
    expect(await taskOf(fixture.taskId)).toMatchObject({ status: 'pending', assignee: null });
    expect(await receipts(fixture.taskId, 'revoked: member')).toHaveLength(0);
  });

  it('成功：先写板后追加，回执恰一条且任务与板一致', async () => {
    const fixture = await takeoverFixture();
    const result = await fixture.run();
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(faults.events).toEqual(['board:attempt', 'board:ok', 'append:ok']);
    expect(await taskOf(fixture.taskId)).toMatchObject({ status: 'pending', assignee: null });
    expect((await readTeam(stateRoot, 'default'))!.members.find((member) => member.key === 'm1')?.sessionId).toBe(NEW);
    expect(await receipts(fixture.taskId, 'revoked: member')).toHaveLength(1);
  });
});

for (const entry of ['timer', 'report'] as const) {
  describe(`v0.10.12-09 stale sweep write-before-notice (${entry})`, () => {
    it('写板失败：任务原状、零回执', async () => {
      const fixture = await staleFixture(entry);
      faults.failBoardTaskId = fixture.taskId;
      await fixture.run();
      expect(await taskOf(fixture.taskId)).toMatchObject({ status: 'claimed', assignee: 'b' });
      expect(await receipts(fixture.taskId, 'stale-swept')).toHaveLength(0);
    });

    it('写板后追加失败：任务已回池、零提前回执', async () => {
      const fixture = await staleFixture(entry);
      faults.failAppendText = 'stale-swept';
      await fixture.run();
      expect(await taskOf(fixture.taskId)).toMatchObject({ status: 'pending', assignee: null });
      expect(await receipts(fixture.taskId, 'stale-swept')).toHaveLength(0);
    });

    it('成功：先写板后追加，回执恰一条且任务与板一致', async () => {
      const fixture = await staleFixture(entry);
      await fixture.run();
      expect(faults.events).toEqual(['board:attempt', 'board:ok', 'append:ok']);
      expect(await taskOf(fixture.taskId)).toMatchObject({ status: 'pending', assignee: null });
      expect(await receipts(fixture.taskId, 'stale-swept')).toHaveLength(1);
    });
  });
}
