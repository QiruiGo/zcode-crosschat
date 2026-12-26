import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, writeSession } from '../core/registry.js';
import { readMailbox } from '../core/mailbox.js';
import { provisionMember } from '../engine/provision.js';
import { inboxFile } from '../core/paths.js';
import type { Task, TeamMember, TeamState } from '../core/types.js';
import type { ToolDeps } from './core.js';

const faults = vi.hoisted(() => ({
  appendCalls: 0,
  failAppendAt: 0,
  wakeCalls: 0,
  stopLockWaiting: false,
  lockObserved: false,
  releaseLock: false,
}));
vi.mock('../engine/provision.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/provision.js')>();
  return { ...actual, provisionMember: vi.fn() };
});
vi.mock('../core/lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/lock.js')>();
  return {
    ...actual,
    withTeamLock: async <T>(stateRoot: string, teamId: string, fn: () => Promise<T> | T): Promise<T> => {
      if (faults.stopLockWaiting && fn.toString().includes('stop_precondition_changed')) {
        faults.lockObserved = true;
        while (!faults.releaseLock) await nextTurn();
      }
      return actual.withTeamLock(stateRoot, teamId, fn);
    },
  };
});
vi.mock('../core/mailbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/mailbox.js')>();
  return {
    ...actual,
    appendMailboxLocked: async (...args: Parameters<typeof actual.appendMailboxLocked>) => {
      faults.appendCalls += 1;
      if (faults.failAppendAt === faults.appendCalls) throw new Error('injected notice append failure');
      return actual.appendMailboxLocked(...args);
    },
  };
});
vi.mock('../engine/wake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/wake.js')>();
  return {
    ...actual,
    attemptWake: async () => {
      faults.wakeCalls += 1;
      return { delivered: 'mailbox' as const };
    },
  };
});

let root: string;
let stateRoot: string;
let deps: ToolDeps;
let lead: ToolClientConnection;
const connections: ToolClientConnection[] = [];
const SID_LEAD = 'sid-stop-lead';
const SID_MEMBER = 'sid-stop-member';

function row(key: string, sessionId: string): TeamMember {
  return { key, sessionId, role: key === 'lead' ? 'peer' : 'worker', identity: 'self', joinedAt: 1, lastSeen: 1, state: 'ready' };
}
function openTask(): Task {
  return {
    id: 'open', title: 'open', prompt: 'p', dependsOn: [], status: 'in_progress', assignee: 'b',
    attempt: 1, attemptId: 'open-attempt', createdBy: 'lead', createdAt: 1, updatedAt: 1,
    lastProgressTs: 1, result: null, error: null, evidence: [], history: [],
  };
}
async function seed(tasks: Task[] = []): Promise<void> {
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now: 1 });
  team.members.push(row('lead', SID_LEAD), row('b', SID_MEMBER), row('c', 'sid-stop-c'));
  team.leadKey = 'lead';
  team.tasks = tasks;
  for (const entry of team.members) {
    await writeSession(stateRoot, { sessionId: entry.sessionId, cwd: root, startedAt: 1, lastSeen: 1 });
    await bindName(stateRoot, entry.key, { sessionId: entry.sessionId, role: entry.role, registeredAt: 1 });
  }
  await writeTeam(stateRoot, team);
}
async function connectAs(key: string, sid: string): Promise<ToolClientConnection> {
  const connectionKey = `stop-notice-${key}-${connections.length}`;
  const connection = await connectToolClient(deps, { transportSessionId: connectionKey });
  connections.push(connection);
  identityStore.bind(connectionKey, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: sid, role: key === 'lead' ? 'peer' : 'worker', boundAt: 1,
  });
  return connection;
}
async function stop(connection = lead) {
  return callToolWithWire(connection, 'xc_team', { action: 'member-stop', name: 'b', archive: false });
}
async function reprovision(sid: string): Promise<void> {
  vi.mocked(provisionMember).mockResolvedValue({
    sessionId: sid, providerId: 'p', modelId: 'm', reasoningLevel: 'max', welcomeResponse: 'ok', reprovisioned: true,
  });
  const added = await callToolWithWire(lead, 'xc_team', { action: 'member-add', name: 'b' });
  expect(added.result.isError, JSON.stringify(toolPayload(added.result))).toBeFalsy();
  for (let i = 0; i < 300; i += 1) {
    const member = (await readTeam(stateRoot, 'default'))?.members.find((entry) => entry.key === 'b');
    if (member?.state === 'ready' && member.sessionId === sid) return;
    await nextTurn(10);
  }
  throw new Error('member was not reprovisioned');
}

beforeEach(async () => {
  faults.appendCalls = 0;
  faults.failAppendAt = 0;
  faults.wakeCalls = 0;
  faults.stopLockWaiting = false;
  faults.lockObserved = false;
  faults.releaseLock = false;
  vi.mocked(provisionMember).mockReset();
  root = await mkdtemp(join(tmpdir(), 'xc-stop-notices-'));
  stateRoot = join(root, '.crosschat');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off', XC_MEM_SAMPLE_MIN_MS: '0' } };
  await seed([openTask()]);
  lead = await connectAs('lead', SID_LEAD);
});
afterEach(async () => {
  faults.releaseLock = true;
  for (const connection of connections.splice(0)) await connection.close();
  identityStore.unbind('__stdio__');
  await rm(root, { recursive: true, force: true });
});

describe('member stop notice delivery', () => {
  it('first delivery appends past malformed member mailbox lines', async () => {
    await mkdir(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
    await writeFile(inboxFile(stateRoot, 'default', 'b'), '{broken\n', 'utf8');
    const result = await stop();
    expect(result.result.isError, JSON.stringify(toolPayload(result.result))).toBeFalsy();
    const team = (await readTeam(stateRoot, 'default'))!;
    expect(team.members.find((entry) => entry.key === 'b')?.state).toBe('removed');
    expect(team.tasks[0]).toMatchObject({ status: 'pending', assignee: null });
    expect(team.stopNotices).toHaveLength(1);
    const shutdownId = toolPayload(result.result)['shutdownMessageId'];
    expect(typeof shutdownId).toBe('string');
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual([expect.objectContaining({ id: shutdownId })]);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(1);
    expect(faults.wakeCalls).toBe(1);
  });

  it('first delivery appends past malformed creator mailbox lines', async () => {
    await mkdir(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
    await writeFile(inboxFile(stateRoot, 'default', 'lead'), '{broken\n', 'utf8');
    const result = await stop();
    expect(result.result.isError, JSON.stringify(toolPayload(result.result))).toBeFalsy();
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(1);
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(1);
    expect(faults.wakeCalls).toBe(1);
  });

  it('an immediate committed append failure reports every notice missing and retry repairs', async () => {
    faults.failAppendAt = 1;
    const failed = await stop();
    expect(failed.result.isError).toBe(true);
    const payload = toolPayload(failed.result);
    const fact = (await readTeam(stateRoot, 'default'))!.stopNotices![0]!;
    expect(payload).toMatchObject({
      error: 'notice_delivery_failed', committed: true, stopId: fact.stopId,
      delivered: { lead: [], b: [] },
      missing: { lead: [fact.revokedReceiptMessageIds[0]], b: [fact.shutdownMessageId] },
    });
    const committed = (await readTeam(stateRoot, 'default'))!;
    expect(committed.members.find((entry) => entry.key === 'b')?.state).toBe('removed');
    expect(committed.stopNotices).toHaveLength(1);
    expect(faults.wakeCalls).toBe(0);

    const repaired = await stop();
    expect(repaired.result.isError).toBeFalsy();
    expect(toolPayload(repaired.result)).toMatchObject({ noticeDelivery: 'repaired', shutdownMessageId: fact.shutdownMessageId });
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(1);
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual([expect.objectContaining({ id: fact.shutdownMessageId })]);
    expect(faults.wakeCalls).toBe(1);
  });

  it('committed delivery failure reports delivered and missing recipient ids and retry repairs', async () => {
    faults.failAppendAt = 2;
    const failed = await stop();
    expect(failed.result.isError).toBe(true);
    const payload = toolPayload(failed.result);
    const fact = (await readTeam(stateRoot, 'default'))!.stopNotices![0]!;
    expect(payload).toMatchObject({
      error: 'notice_delivery_failed', committed: true, stopId: fact.stopId,
      targetKey: 'b', targetSessionId: SID_MEMBER, leadKey: 'lead',
    });
    expect(payload['delivered']).toEqual({ lead: [fact.revokedReceiptMessageIds[0]], b: [] });
    expect(payload['missing']).toEqual({ lead: [], b: [fact.shutdownMessageId] });
    const committed = (await readTeam(stateRoot, 'default'))!;
    expect(committed.members.find((entry) => entry.key === 'b')?.state).toBe('removed');
    expect(committed.stopNotices).toHaveLength(1);
    expect(faults.wakeCalls).toBe(0);

    const repaired = await stop();
    expect(repaired.result.isError).toBeFalsy();
    expect(toolPayload(repaired.result)).toMatchObject({ noticeDelivery: 'repaired', shutdownMessageId: fact.shutdownMessageId });
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(1);
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual([expect.objectContaining({ id: fact.shutdownMessageId })]);
    expect(faults.wakeCalls).toBe(1);
  });

  it('a former lead receives an unknown success envelope without repair or wake', async () => {
    const first = await stop();
    const firstId = toolPayload(first.result)['shutdownMessageId'];
    const team = (await readTeam(stateRoot, 'default'))!;
    team.leadKey = 'c';
    await writeTeam(stateRoot, team);
    const newLead = await connectAs('c', 'sid-stop-c');
    const wakesBefore = faults.wakeCalls;
    const retried = await stop(newLead);
    expect(retried.result.isError).toBeFalsy();
    expect(toolPayload(retried.result)).toMatchObject({ name: 'b', state: 'removed', noticeDelivery: 'unknown', shutdownWake: 'skipped' });
    expect(retried.result.content[0]?.text).toContain('停员通知属于前任 lead，当前 lead 不补发');
    expect(toolPayload(retried.result)['shutdownMessageId']).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(1);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(1);
    expect(faults.wakeCalls).toBe(wakesBefore);
    expect((await readTeam(stateRoot, 'default'))!.stopNotices).toHaveLength(1);
    expect(toolPayload(first.result)['shutdownMessageId']).toBe(firstId);
  });

  it('missing evidence inside the stop lock returns the same unknown success envelope', async () => {
    expect((await stop()).result.isError).toBeFalsy();
    const wakesBefore = faults.wakeCalls;
    faults.stopLockWaiting = true;
    const stopping = stop();
    while (!faults.lockObserved) await nextTurn();
    const team = (await readTeam(stateRoot, 'default'))!;
    delete team.stopNotices;
    await writeTeam(stateRoot, team);
    faults.releaseLock = true;
    const result = await stopping;
    expect(result.result.isError).toBeFalsy();
    expect(toolPayload(result.result)).toMatchObject({ name: 'b', state: 'removed', noticeDelivery: 'unknown', shutdownWake: 'skipped' });
    expect(result.result.content[0]?.text).toContain('证据不可用');
    expect(result.result.content[0]?.text).toContain('旧版本写者');
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(1);
    expect(faults.wakeCalls).toBe(wakesBefore);
  });

  it('a same-name new session never claims the previous session stop fact', async () => {
    const first = await stop();
    const firstId = toolPayload(first.result)['shutdownMessageId'];
    await reprovision('sid-stop-replacement');
    const rebound = (await readTeam(stateRoot, 'default'))!;
    rebound.members.find((entry) => entry.key === 'b')!.state = 'removed';
    await writeTeam(stateRoot, rebound);
    const retried = await stop();
    expect(retried.result.isError).toBeFalsy();
    expect(toolPayload(retried.result)).toMatchObject({ name: 'b', noticeDelivery: 'unknown', shutdownWake: 'skipped' });
    expect(toolPayload(retried.result)['shutdownMessageId']).toBeUndefined();
    const team = (await readTeam(stateRoot, 'default'))!;
    expect(team.stopNotices).toHaveLength(1);
    expect(team.stopNotices?.[0]).toMatchObject({ targetSessionId: SID_MEMBER, shutdownMessageId: firstId });
    expect((await readMailbox(stateRoot, 'default', 'b')).map((message) => message.id)).toEqual([firstId]);
    expect(faults.wakeCalls).toBe(1);
  });
});
