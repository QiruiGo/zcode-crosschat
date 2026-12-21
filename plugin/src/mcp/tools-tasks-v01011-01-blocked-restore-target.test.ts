import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createToolCore } from './core.js';
import { payloadOf } from './protocol.js';
import { handleTeamUnblock } from './tools-team.js';
import { readTeam } from '../core/teamstate.js';
import { writeSession } from '../core/registry.js';

let root: string;
let stateRoot: string;
let core: ReturnType<typeof createToolCore>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01011-01-'));
  stateRoot = join(root, '.crosschat');
  core = createToolCore({
    stateRoot,
    workspace: root,
    env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
  });
  for (const [name, sid] of [['a', 'sess-a'], ['b', 'sess-b']]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: Date.now(), lastSeen: Date.now() });
    await core.xc_register({ name, sessionId: sid }, `conn-${name}`);
  }
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('repeated blocked reports preserve the restore target', () => {
  it.each(['claimed', 'in_progress'] as const)('keeps the first target, assignee and attempt from %s', async (startStatus) => {
    const dispatch = await core.xc_dispatch({ to: 'b', title: '核对', prompt: '核对' }, 'conn-a');
    const taskId = payloadOf(dispatch).taskId as string;
    const claim = await core.xc_claim({ taskId }, 'conn-b');
    const attemptId = payloadOf(claim).attemptId as string;
    if (startStatus === 'in_progress') {
      expect((await core.xc_report({ taskId, attemptId, status: 'in_progress' }, 'conn-b')).isError).toBeFalsy();
    }
    const before = (await readTeam(stateRoot, 'default'))!.tasks.find((task) => task.id === taskId)!;
    expect(before.status).toBe(startStatus);
    const historyLength = before.history.length;
    expect((await core.xc_report({ taskId, attemptId, status: 'blocked', error: '等输入' }, 'conn-b')).isError).toBeFalsy();
    expect((await core.xc_report({ taskId, attemptId, status: 'blocked', error: '仍在等输入' }, 'conn-b')).isError).toBeFalsy();
    const repeated = (await readTeam(stateRoot, 'default'))!.tasks.find((task) => task.id === taskId)!;
    expect(repeated.history).toHaveLength(historyLength + 2);
    expect(repeated.history.slice(historyLength).map((entry) => entry.event)).toEqual(['blocked', 'blocked']);
    expect(repeated.blockedReason).toBe('仍在等输入');

    const unblock = await handleTeamUnblock({
      stateRoot,
      workspace: root,
      env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
    }, { taskId }, 'conn-a');
    expect(unblock.isError, JSON.stringify(payloadOf(unblock))).toBeFalsy();
    const restored = (await readTeam(stateRoot, 'default'))!.tasks.find((task) => task.id === taskId)!;
    expect({
      status: restored.status,
      assignee: restored.assignee,
      attemptId: restored.attemptId,
      attempt: restored.attempt,
    }).toEqual({ status: startStatus, assignee: 'b', attemptId, attempt: 1 });
  });
});
