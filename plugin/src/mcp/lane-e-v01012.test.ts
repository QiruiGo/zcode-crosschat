/** v0.10.12-08/10/11: real MCP wire regressions for stop repair, init and zero-write sampling. */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore, xcRegister } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, unbindName, writeSession } from '../core/registry.js';
import { readMailbox } from '../core/mailbox.js';
import { provisionMember } from '../engine/provision.js';
import { inboxFile, teamFile } from '../core/paths.js';
import { capacityCacheFile } from '../core/capacity.js';
import type { Task, TeamMember, TeamState } from '../core/types.js';
import type { ToolDeps } from './core.js';

const faults = vi.hoisted(() => ({
  failAppendAt: 0, appendCalls: 0, observedCommitted: false, wakeCalls: 0,
  failNextWrite: false, stopLockBypass: false, stopLockEntered: false, stopLockWaiting: false, reprovisionDone: false,
}));
vi.mock('../engine/provision.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/provision.js')>();
  return { ...actual, provisionMember: vi.fn() };
});
vi.mock('../core/teamstate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/teamstate.js')>();
  return {
    ...actual,
    writeTeam: async (...args: Parameters<typeof actual.writeTeam>) => {
      if (faults.failNextWrite) {
        faults.failNextWrite = false;
        throw new Error('injected stop team write failure');
      }
      return actual.writeTeam(...args);
    },
  };
});
vi.mock('../core/lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/lock.js')>();
  return {
    ...actual,
    withTeamLock: async <T>(stateRoot: string, teamId: string, fn: () => Promise<T> | T): Promise<T> => {
      if (faults.stopLockEntered && fn.toString().includes('stop_precondition_changed') && !faults.stopLockBypass) {
        faults.stopLockEntered = false;
        faults.stopLockWaiting = true;
        while (!faults.reprovisionDone) await nextTurn();
        faults.stopLockWaiting = false;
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
      if (faults.failAppendAt === faults.appendCalls) {
        faults.failAppendAt = 0;
        const team = JSON.parse(await readFile(teamFile(args[0], args[1]), 'utf8')) as TeamState;
        faults.observedCommitted = team.members.some((member) => member.key === 'b' && member.state === 'removed')
          && (team.stopNotices?.length ?? 0) > 0;
        throw new Error('injected stop notice append failure');
      }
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
let member: ToolClientConnection;
const connections: ToolClientConnection[] = [];
const SID_LEAD = 'sid-lane-e-lead';
const SID_MEMBER = 'sid-lane-e-member';

function row(key: string, sessionId: string): TeamMember {
  return { key, sessionId, role: key === 'lead' ? 'peer' : 'worker', identity: 'self', joinedAt: 1, lastSeen: 1, state: 'ready' };
}
function task(id: string, status: Task['status'], assignee: string | null, to?: string): Task {
  return {
    id, title: id, prompt: 'p', dependsOn: [], status, assignee,
    ...(to === undefined ? {} : { to }),
    attempt: assignee === null ? 0 : 1,
    attemptId: assignee === null ? null : `${id}-attempt`,
    createdBy: 'lead', createdAt: 1, updatedAt: 1, lastProgressTs: 1,
    result: null, error: null, evidence: [], history: [],
  };
}
async function seed(tasks: Task[] = []): Promise<void> {
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now: 1 });
  team.members.push(row('lead', SID_LEAD), row('b', SID_MEMBER), row('c', 'sid-lane-e-c'), row('d', 'sid-lane-e-d'));
  team.leadKey = 'lead';
  team.tasks = tasks;
  for (const entry of team.members) {
    await writeSession(stateRoot, { sessionId: entry.sessionId, cwd: root, startedAt: 1, lastSeen: 1 });
    await bindName(stateRoot, entry.key, { sessionId: entry.sessionId, role: entry.role, registeredAt: 1 });
  }
  await writeTeam(stateRoot, team);
}
async function bind(connection: ToolClientConnection, key: string, sid: string, connectionKey: string): Promise<void> {
  identityStore.bind(connectionKey, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: sid, role: key === 'lead' ? 'peer' : 'worker', boundAt: 1,
  });
}
async function connectAs(key: string, sid: string): Promise<ToolClientConnection> {
  const connectionKey = `lane-e-${key}-${connections.length}`;
  const connection = await connectToolClient(deps, { transportSessionId: connectionKey });
  connections.push(connection);
  await bind(connection, key, sid, connectionKey);
  return connection;
}
async function stop(name: string, archive = false, reason?: string) {
  return callToolWithWire(lead, 'xc_team', { action: 'member-stop', name, archive, ...(reason === undefined ? {} : { reason }) });
}
async function reprovision(name: string, sid: string): Promise<ToolClientConnection> {
  vi.mocked(provisionMember).mockResolvedValue({
    sessionId: sid, providerId: 'p', modelId: 'm', reasoningLevel: 'max', welcomeResponse: 'ok', reprovisioned: true,
  });
  const added = await callToolWithWire(lead, 'xc_team', { action: 'member-add', name });
  expect(added.result.isError, JSON.stringify(toolPayload(added.result))).toBeFalsy();
  for (let i = 0; i < 300; i += 1) {
    const row = (await readTeam(stateRoot, 'default'))?.members.find((entry) => entry.key === name);
    if (row?.state === 'ready' && row.sessionId === sid) break;
    await nextTurn(10);
  }
  expect((await readTeam(stateRoot, 'default'))?.members.find((entry) => entry.key === name)).toMatchObject({ state: 'ready', sessionId: sid });
  const connectionKey = `registered-${name}-${connections.length}`;
  const connection = await connectToolClient(deps, { transportSessionId: connectionKey });
  connections.push(connection);
  const outcome = await xcRegister(stateRoot, { name, sessionId: sid }, connectionKey);
  expect(outcome.sessionKey).toBe(`xc:default:${name}`);
  return connection;
}
async function events(): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(join(stateRoot, 'logs', 'engine.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(async () => {
  faults.failAppendAt = 0;
  faults.appendCalls = 0;
  faults.observedCommitted = false;
  faults.wakeCalls = 0;
  faults.failNextWrite = false;
  faults.stopLockBypass = false;
  faults.stopLockEntered = false;
  faults.stopLockWaiting = false;
  faults.reprovisionDone = false;
  vi.mocked(provisionMember).mockReset();
  root = await mkdtemp(join(tmpdir(), 'xc-lane-e-'));
  stateRoot = join(root, '.crosschat');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off', XC_MEM_SAMPLE_MIN_MS: '0' } };
  await seed();
  lead = await connectAs('lead', SID_LEAD);
  member = await connectAs('b', SID_MEMBER);
});
afterEach(async () => {
  faults.stopLockBypass = true;
  faults.reprovisionDone = true;
  for (const connection of connections.splice(0)) await connection.close();
  identityStore.unbind('__stdio__');
  await rm(root, { recursive: true, force: true });
});

describe('v0.10.12-08 stop facts commit before notices', () => {
  it('append failure leaves committed stop facts; retry repairs exactly once without archiving', async () => {
    const team = (await readTeam(stateRoot, 'default'))!;
    team.tasks = [task('open', 'in_progress', 'b'), task('reserved', 'pending', null, 'b')];
    await writeTeam(stateRoot, team);
    faults.failAppendAt = 1;
    const failed = await stop('b');
    expect(failed.result.isError).toBe(true);
    expect(faults.observedCommitted).toBe(true);
    const committed = (await readTeam(stateRoot, 'default'))!;
    expect(committed.members.find((entry) => entry.key === 'b')?.state).toBe('removed');
    expect(committed.stopNotices).toHaveLength(1);
    expect(committed.tasks.find((entry) => entry.id === 'open')).toMatchObject({ status: 'pending', assignee: null, attempt: 2 });
    expect(committed.tasks.find((entry) => entry.id === 'reserved')).toMatchObject({ status: 'pending', assignee: null });
    expect(committed.tasks.find((entry) => entry.id === 'reserved')?.to).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual([]);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toEqual([]);

    const repaired = await stop('b', true);
    expect(repaired.result.isError, JSON.stringify(toolPayload(repaired.result))).toBeFalsy();
    expect(toolPayload(repaired.result)).toMatchObject({ name: 'b', noticeDelivery: 'repaired' });
    const shutdownId = toolPayload(repaired.result)['shutdownMessageId'];
    expect(typeof shutdownId).toBe('string');
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual([expect.objectContaining({ id: shutdownId })]);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(2);
    expect(existsSync(join(stateRoot, 'archive', 'b'))).toBe(false);
    expect(faults.wakeCalls).toBe(1);

    const repeated = await stop('b', true);
    expect(repeated.result.isError).toBeFalsy();
    expect(toolPayload(repeated.result)).toMatchObject({ noticeDelivery: 'complete', shutdownMessageId: shutdownId });
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(1);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(2);
    expect((await events()).filter((event) => event['event'] === 'member-stopped')).toHaveLength(1);  });

  it('partial append is repaired by id without duplicating the first receipt', async () => {
    const team = (await readTeam(stateRoot, 'default'))!;
    team.tasks = [task('partial-open', 'in_progress', 'b')];
    await writeTeam(stateRoot, team);
    faults.failAppendAt = 2;
    const failed = await stop('b');
    expect(failed.result.isError).toBe(true);
    expect(faults.observedCommitted).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(1);
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual([]);
    const repaired = await stop('b');
    expect(repaired.result.isError).toBeFalsy();
    expect(toolPayload(repaired.result)['noticeDelivery']).toBe('repaired');
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(1);
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(1);
    const overview = await callToolWithWire(lead, 'xc_overview', { view: 'team' });
    expect(JSON.stringify(toolPayload(overview.result))).not.toContain('stopNotices');
  });

  it('same-name reprovision gets a distinct stop fact and non-lead cannot repair', async () => {
    const first = await stop('b', false, 'rotation');
    expect(first.result.isError).toBeFalsy();
    const firstId = toolPayload(first.result)['shutdownMessageId'];
    await reprovision('b', 'sid-lane-e-new');
    const second = await stop('b', false, 'rotation');
    expect(second.result.isError).toBeFalsy();
    expect(toolPayload(second.result)['shutdownMessageId']).not.toBe(firstId);
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(2);
    expect((await readMailbox(stateRoot, 'default', 'b')).map((message) => message.id)).toEqual([firstId, toolPayload(second.result)['shutdownMessageId']]);
    const teamAfterSecondStop = (await readTeam(stateRoot, 'default'))!;
    expect(teamAfterSecondStop.stopNotices).toHaveLength(2);
    expect(teamAfterSecondStop.stopNotices?.map((fact) => fact.targetSessionId)).toEqual([SID_MEMBER, 'sid-lane-e-new']);
    expect(teamAfterSecondStop.stopNotices?.map((fact) => fact.reason)).toEqual(['rotation', 'rotation']);
    const other = await stop('c');
    expect(other.result.isError).toBeFalsy();
    expect(toolPayload(other.result)['shutdownMessageId']).not.toBe(toolPayload(second.result)['shutdownMessageId']);
    expect((await readTeam(stateRoot, 'default'))?.stopNotices).toHaveLength(3);

    const c = await connectAs('d', 'sid-lane-e-d');
    const before = await readTeam(stateRoot, 'default');
    const denied = await callToolWithWire(c, 'xc_team', { action: 'member-stop', name: 'b', archive: false });
    expect(toolPayload(denied.result)['error']).toBe('not_lead');
    expect(await readTeam(stateRoot, 'default')).toEqual(before);
  });

  it('reclaimed task and a changed lead use new stop facts on both generations', async () => {
    const initial = (await readTeam(stateRoot, 'default'))!;
    initial.tasks = [task('same-task', 'in_progress', 'b')];
    await writeTeam(stateRoot, initial);
    const first = await stop('b', false, 'first-reason');
    expect(first.result.isError).toBeFalsy();
    const firstFact = (await readTeam(stateRoot, 'default'))!.stopNotices![0]!;
    const newMember = await reprovision('b', 'sid-lane-e-reclaim');
    const claimed = await callToolWithWire(newMember, 'xc_claim', { taskId: firstFact.taskIds[0] });
    expect(claimed.result.isError, JSON.stringify(toolPayload(claimed.result))).toBeFalsy();
    const team = (await readTeam(stateRoot, 'default'))!;
    team.leadKey = 'c';
    await writeTeam(stateRoot, team);
    const newLead = await connectAs('c', 'sid-lane-e-c');
    faults.stopLockBypass = true;
    const second = await callToolWithWire(newLead, 'xc_team', { action: 'member-stop', name: 'b', reason: 'new-lead-reason', archive: false });
    expect(second.result.isError, JSON.stringify(toolPayload(second.result))).toBeFalsy();
    const after = (await readTeam(stateRoot, 'default'))!;
    expect(after.stopNotices).toHaveLength(2);
    expect(after.stopNotices?.[1]).toMatchObject({ leadKey: 'c', reason: 'new-lead-reason', targetSessionId: 'sid-lane-e-reclaim' });
    expect(after.stopNotices?.[1]!.taskIds).toContain(firstFact.taskIds[0]);
    expect(after.stopNotices?.[1]!.shutdownMessageId).not.toBe(firstFact.shutdownMessageId);
  });

  it('team write failure commits no removal and sends no notices', async () => {
    const before = await readTeam(stateRoot, 'default');
    const mailBefore = await readMailbox(stateRoot, 'default', 'b');
    faults.failNextWrite = true;
    const result = await stop('b');
    expect(result.result.isError).toBe(true);
    expect(await readTeam(stateRoot, 'default')).toEqual(before);
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual(mailBefore);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toEqual([]);
    expect((await events()).some((event) => event['event'] === 'member-stopped')).toBe(false);
  });

  it('rebind after preflight returns stop_precondition_changed without touching the new holder', async () => {
    expect((await stop('b')).result.isError).toBeFalsy();
    await reprovision('b', 'sid-lane-e-before-race');
    const mailBeforeRace = await readMailbox(stateRoot, 'default', 'b');
    await nextTurn(50);
    faults.stopLockEntered = true;
    const stopping = stop('b', false, 'stale-preflight');
    for (let i = 0; i < 300 && !faults.stopLockWaiting; i += 1) await nextTurn(10);
    expect(faults.stopLockWaiting).toBe(true);
    faults.stopLockBypass = true;
    try {
      await writeSession(stateRoot, { sessionId: 'sid-lane-e-race', cwd: root, startedAt: 1, lastSeen: 1 });
      const takeoverConnection = await connectToolClient(deps, { transportSessionId: 'lane-e-race-takeover' });
      connections.push(takeoverConnection);
      const takeover = await callToolWithWire(takeoverConnection, 'xc_identify', { name: 'b', sessionId: 'sid-lane-e-race', takeover: true });
      expect(takeover.result.isError, JSON.stringify(toolPayload(takeover.result))).toBeFalsy();
    } finally {
      faults.reprovisionDone = true;
      faults.stopLockBypass = false;
    }
    const result = await stopping;
    expect(toolPayload(result.result)).toMatchObject({ error: 'stop_precondition_changed', name: 'b' });
    expect((await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'b')).toMatchObject({ state: 'ready', sessionId: 'sid-lane-e-race' });
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual(mailBeforeRace);
  });

  it('missing evidence reports unknown with no invented shutdown id or repair', async () => {
    expect((await stop('b')).result.isError).toBeFalsy();
    const wakesBeforeUnknown = faults.wakeCalls;
    const team = (await readTeam(stateRoot, 'default'))!;
    delete team.stopNotices;
    await writeTeam(stateRoot, team);
    const result = await stop('b');
    expect(result.result.isError).toBeFalsy();
    expect(toolPayload(result.result)).toMatchObject({ noticeDelivery: 'unknown' });
    expect(toolPayload(result.result)['shutdownMessageId']).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(1);
    expect(faults.wakeCalls).toBe(wakesBeforeUnknown);
  });

  it('malformed mailbox is an error, never evidence that a notice is absent', async () => {
    faults.failAppendAt = 1;
    expect((await stop('b')).result.isError).toBe(true);
    await mkdir(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
    await writeFile(inboxFile(stateRoot, 'default', 'b'), '{broken\n', 'utf8');
    const failed = await stop('b');
    expect(failed.result.isError).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual([]);
    await writeFile(inboxFile(stateRoot, 'default', 'b'), '', 'utf8');
    expect((await stop('b')).result.isError).toBeFalsy();
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(1);
  });
});

describe('v0.10.12-10 stopped connection cannot init or take over', () => {
  it('removed caller is rejected for both init forms with no lead/history/mail change', async () => {
    expect((await stop('lead')).result.isError).toBeFalsy();
    const beforeTeam = await readTeam(stateRoot, 'default');
    const beforeMail = await readMailbox(stateRoot, 'default', 'lead');
    for (const takeover of [false, true]) {
      const result = await callToolWithWire(lead, 'xc_team', { action: 'init', ...(takeover ? { takeover: true } : {}) });
      expect(result.result.isError).toBe(true);
      expect(toolPayload(result.result)).toMatchObject({ error: 'member_removed', agentKey: 'lead' });
      expect(await readTeam(stateRoot, 'default')).toEqual(beforeTeam);
      expect(await readMailbox(stateRoot, 'default', 'lead')).toEqual(beforeMail);
    }
  });

  it('removed caller is rejected with no lead in both init forms', async () => {
    expect((await stop('lead')).result.isError).toBeFalsy();
    const team = (await readTeam(stateRoot, 'default'))!;
    delete team.leadKey;
    await writeTeam(stateRoot, team);
    const before = await readTeam(stateRoot, 'default');
    for (const takeover of [false, true]) {
      const result = await callToolWithWire(lead, 'xc_team', { action: 'init', ...(takeover ? { takeover: true } : {}) });
      expect(result.result.isError).toBe(true);
      expect(toolPayload(result.result)).toMatchObject({ error: 'member_removed' });
      expect(await readTeam(stateRoot, 'default')).toEqual(before);
    }
  });

  it('stale old connection stays rejected after same-name reprovision', async () => {
    expect((await stop('b')).result.isError).toBeFalsy();
    await reprovision('b', 'sid-lane-e-new-b');
    const result = await callToolWithWire(member, 'xc_team', { action: 'init', takeover: true });
    expect(result.result.isError).toBe(true);
    expect(toolPayload(result.result)).toMatchObject({ error: 'identity_stale', currentSessionId: 'sid-lane-e-new-b' });
    expect((await readTeam(stateRoot, 'default'))?.members.find((entry) => entry.key === 'b')).toMatchObject({ state: 'ready', sessionId: 'sid-lane-e-new-b' });
  });

  it('existing identity gate rejects a new name until the old binding is released', async () => {
    expect((await stop('b')).result.isError).toBeFalsy();
    await expect(xcRegister(stateRoot, { name: 'new-name', sessionId: SID_MEMBER }, 'lane-e-new-name')).rejects.toMatchObject({
      payload: { error: 'session_already_bound', boundName: 'b' },
    });
  });

  it('stopped session can register a released new name and take over explicitly', async () => {
    expect((await stop('b')).result.isError).toBeFalsy();
    // Fixture models an existing binding-release step without changing identity.ts:
    // use its production conditional unbind entry, then register the same SID under a new name.
    await unbindName(stateRoot, 'b', SID_MEMBER);
    const connection = await connectToolClient(deps, { transportSessionId: 'lane-e-new-name' });
    connections.push(connection);
    const registered = await xcRegister(stateRoot, { name: 'new-name', sessionId: SID_MEMBER }, 'lane-e-new-name');
    expect(registered.sessionKey).toBe('xc:default:new-name');
    const result = await callToolWithWire(connection, 'xc_team', { action: 'init', takeover: true });
    expect(result.result.isError, JSON.stringify(toolPayload(result.result))).toBeFalsy();
    expect((await readTeam(stateRoot, 'default'))?.leadKey).toBe('new-name');
    expect((await readTeam(stateRoot, 'default'))!.members.find((entry) => entry.key === 'b')?.state).toBe('removed');
  });

  it('ready member and an explicitly unregistered takeover keep their existing behavior', async () => {
    const ready = await callToolWithWire(member, 'xc_team', { action: 'init', takeover: true });
    expect(ready.result.isError).toBeFalsy();
    expect((await readTeam(stateRoot, 'default'))?.leadKey).toBe('b');
    const outsider = await connectAs('outsider', 'sid-lane-e-outsider');
    const taken = await callToolWithWire(outsider, 'xc_team', { action: 'init', takeover: true });
    expect(taken.result.isError).toBeFalsy();
    expect((await readTeam(stateRoot, 'default'))?.leadKey).toBe('outsider');
  });
});

describe('v0.10.12-11 doctor and checkpoint sample without cache writes', () => {
  it('cold doctor and checkpoint retain full samples and create no capacity directory', async () => {
    const doctor = await callToolWithWire(lead, 'xc_doctor', {});
    expect(doctor.result.isError).toBeFalsy();
    const report = JSON.parse((doctor.result.content as Array<{ text: string }>)[1]!.text) as { capacity?: { degraded: string | null; steadyTreeBytes: number | null } };
    expect(report.capacity).toBeDefined();
    expect(report.capacity?.degraded).toBeNull();
    expect(typeof report.capacity?.steadyTreeBytes).toBe('number');
    expect(existsSync(join(stateRoot, 'capacity'))).toBe(false);
    const checkpoint = await callToolWithWire(lead, 'xc_team', { action: 'checkpoint' });
    expect(checkpoint.result.isError, JSON.stringify(toolPayload(checkpoint.result))).toBeFalsy();
    expect(toolPayload(checkpoint.result)['capacity']).not.toBeNull();
    expect(existsSync(join(stateRoot, 'capacity'))).toBe(false);
  });

  it('stale cache bytes and mtime stay unchanged for both callers', async () => {
    const cache = capacityCacheFile(stateRoot);
    await mkdir(join(stateRoot, 'capacity'), { recursive: true });
    const stale = JSON.stringify({ sampledAt: 1, totalBytes: 100, freeBytes: 50, watermark: 0.5, steadyTreeBytes: 1, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null });
    await writeFile(cache, stale, 'utf8');
    const before = await stat(cache);
    const doctor = await callToolWithWire(lead, 'xc_doctor', {});
    expect(doctor.result.isError).toBeFalsy();
    const checkpoint = await callToolWithWire(lead, 'xc_team', { action: 'checkpoint' });
    expect(checkpoint.result.isError).toBeFalsy();
    expect(await readFile(cache, 'utf8')).toBe(stale);
    expect((await stat(cache)).mtimeMs).toBe(before.mtimeMs);
  });
});
