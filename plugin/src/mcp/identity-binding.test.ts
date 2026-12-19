/** v0.10.10-04：真实 MCP 入口的旧连接身份守卫（第一步）。 */
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { composeCore, type PrimaryRegistry } from './core.js';
import { withGuards } from './guards.js';
import { registerRelay } from './tools-relay.js';
import { lockFile, teamLockNames } from '../core/paths.js';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, writeSession } from '../core/registry.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { engineLogFile, teamFile, toolRequestFile } from '../core/paths.js';
import { createToolRequest, readToolRequest } from '../core/toolledger.js';
import { provisionMember } from '../engine/provision.js';
import type { ToolDeps } from './core.js';

vi.mock('../engine/provision.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/provision.js')>();
  return { ...actual, provisionMember: vi.fn() };
});
const mockedProvision = vi.mocked(provisionMember);
const OLD_SID = 'sess_m1_old';
const NEW_SID = 'sess_m1_new';
let root: string;
let stateRoot: string;
let peerRoot: string;
let deps: ToolDeps;
let clients: Array<Awaited<ReturnType<typeof connectToolClient>>>;
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-binding-'));
  stateRoot = join(root, '.crosschat');
  peerRoot = join(root, 'peers');
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    saved ??= [];
    saved.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'ldr', now });
  team.members.push(
    { key: 'ldr', sessionId: 'sess_ldr', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
    { key: 'm1', sessionId: OLD_SID, role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
    { key: 'm2', sessionId: 'sess_m2', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
  );
  team.leadKey = 'ldr';
  await writeTeam(stateRoot, team);
  for (const sid of ['sess_ldr', OLD_SID, 'sess_m2']) await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  await bindName(stateRoot, 'm1', { sessionId: OLD_SID, role: 'worker', registeredAt: now });
  mockedProvision.mockReset();
  mockedProvision.mockResolvedValue({ sessionId: NEW_SID, providerId: 'p', modelId: 'm', reasoningLevel: 'max', welcomeResponse: 'ok', reprovisioned: true });
  saved ??= [];
  clients = [];
  for (const id of ['lead', 'old', 'new', 'old2', 'm2']) clients.push(await connectToolClient(deps, { transportSessionId: `transport-${id}` }));
  bind('lead', 'ldr', 'sess_ldr');
  bind('old', 'm1', OLD_SID);
  bind('new', 'm1', NEW_SID);
  bind('old2', 'm1', OLD_SID);
  bind('m2', 'm2', 'sess_m2');
});

afterEach(async () => {
  try {
    for (const connection of clients ?? []) await connection.close();
    for (const id of ['lead', 'old', 'new', 'old2', 'm2', 'outsider']) identityStore.unbind(`transport-${id}`);
    identityStore.unbind('__stdio__');
  } finally {
    for (const [key, value] of saved?.splice(0) ?? []) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});

function bind(id: string, agentKey: string, sessionId: string): void {
  identityStore.bind(`transport-${id}`, { sessionKey: `xc:default:${agentKey}`, teamId: 'default', name: agentKey, agentKey, sessionId, role: 'worker', boundAt: Date.now() });
}
function client(id: string): Client { return clients.find((entry) => entry.client !== undefined) ? (clients[['lead', 'old', 'new', 'old2', 'm2'].indexOf(id)]?.client as Client) : undefined as never; }
async function rebind(): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  const row = team.members.find((member) => member.key === 'm1')!;
  row.sessionId = NEW_SID;
  row.state = 'ready';
  await writeTeam(stateRoot, team);
  await bindName(stateRoot, 'm1', { sessionId: NEW_SID, role: 'worker', registeredAt: Date.now() });
}
async function dispatch(): Promise<string> {
  const result = await callTool(client('lead'), 'xc_dispatch', { to: 'm1', title: '守卫单', prompt: '执行守卫单' });
  expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
  return toolPayload(result)['taskId'] as string;
}
async function events(): Promise<Array<Record<string, unknown>>> {
  try { return (await readFile(engineLogFile(stateRoot), 'utf8')).split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>); }
  catch { return []; }
}
async function expectStale(id: string, result: Awaited<ReturnType<typeof callTool>>): Promise<void> {
  expect(result.isError, JSON.stringify(toolPayload(result))).toBe(true);
  expect(toolPayload(result)).toMatchObject({ error: 'identity_stale', boundSessionId: OLD_SID, currentSessionId: NEW_SID });
}

describe('v0.10.10-04 身份守卫第一步', () => {
  it('I1 旧连接不能认领新持有者的任务，审计恰好一条', async () => {
    await rebind();
    const taskId = await dispatch();
    await expectStale('old', await callTool(client('old'), 'xc_claim', { taskId }));
    const team = (await readTeam(stateRoot, 'default'))!;
    expect(team.tasks.find((task) => task.id === taskId)).toMatchObject({ status: 'pending', assignee: null });
    expect((await events()).filter((event) => event['event'] === 'identity-stale-refused')).toHaveLength(1);
  });

  it('I2 旧连接不能消费新持有者的未读派单信', async () => {
    await rebind();
    const taskId = await dispatch();
    await expectStale('old', await callTool(client('old'), 'xc_read', { scope: 'inbox' }));
    const disk = await readMailbox(stateRoot, 'default', 'm1');
    const diskAssignment = disk.find((message) => message.taskId === taskId)!;
    expect(diskAssignment.readAt).toBeUndefined();
    expect(diskAssignment.consumedAt).toBeUndefined();
    expect(diskAssignment.discardedAt).toBeUndefined();
    const inbox = toolPayload(await callTool(client('new'), 'xc_read', { scope: 'inbox' }));
    const messages = inbox['messages'] as Array<{ content: string }>;
    const assignment = messages.find((message) => {
      try { return (JSON.parse(message.content) as Record<string, unknown>)['type'] === 'task-assignment'; } catch { return false; }
    }) as Record<string, unknown> | undefined;
    expect(assignment).toMatchObject({ taskId });
    expect(JSON.stringify(assignment)).toContain('执行守卫单');
  });

  it('I3 同一连接重复拒绝且审计仍一条', async () => {
    await rebind();
    const taskId = await dispatch();
    await expectStale('old', await callTool(client('old'), 'xc_claim', { taskId }));
    await expectStale('old', await callTool(client('old'), 'xc_claim', { taskId }));
    await expectStale('old', await callTool(client('old'), 'xc_read', { scope: 'inbox' }));
    expect((await events()).filter((event) => event['event'] === 'identity-stale-refused')).toHaveLength(1);
  });

  it('I4 两个独立旧连接各记录一次拒绝', async () => {
    await rebind();
    const taskId = await dispatch();
    await expectStale('old', await callTool(client('old'), 'xc_claim', { taskId }));
    await expectStale('old2', await callTool(client('old2'), 'xc_claim', { taskId }));
    expect((await events()).filter((event) => event['event'] === 'identity-stale-refused')).toHaveLength(2);
  });

  it('I5 现持有者读箱、认领、回报、发信不受影响', async () => {
    await rebind();
    const taskId = await dispatch();
    expect((await callTool(client('new'), 'xc_read', { scope: 'inbox' })).isError).toBeFalsy();
    const claim = await callTool(client('new'), 'xc_claim', { taskId });
    expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();
    const attemptId = toolPayload(claim)['attemptId'] as string;
    const report = await callTool(client('new'), 'xc_report', { taskId, attemptId, status: 'in_progress' });
    expect(report.isError, JSON.stringify(toolPayload(report))).toBeFalsy();
    expect((await callTool(client('new'), 'xc_relay', { to: 'm2', msg: '你好' })).isError).toBeFalsy();
    expect((await events()).filter((event) => event['event'] === 'identity-stale-refused')).toHaveLength(0);
  });

  it('I6 旧连接派单与队内发信均拒绝且不新增信箱', async () => {
    await rebind();
    const before = await readMailbox(stateRoot, 'default', 'm2');
    await expectStale('old', await callTool(client('old'), 'xc_dispatch', { to: 'm2', title: '拒绝', prompt: '拒绝' }));
    await expectStale('old', await callTool(client('old'), 'xc_relay', { to: 'm2', msg: '拒绝' }));
    expect(await readMailbox(stateRoot, 'default', 'm2')).toEqual(before);
  });

  it('I7 不在册连接派单得 not_a_member', async () => {
    const connection = await connectToolClient(deps, { transportSessionId: 'transport-outsider' });
    clients.push(connection);
    bind('outsider', 'ghost', 'sess_ghost');
    const result = await callTool(connection.client, 'xc_dispatch', { to: 'm1', title: '越界', prompt: '越界' });
    expect(result.isError).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: 'not_a_member', agentKey: 'ghost' });
  });

  it('I8 失配连接 overview 三视图不报错且无个人字段', async () => {
    await rebind();
    for (const view of ['team', 'peers', 'panel'] as const) {
      const result = await callTool(client('old'), 'xc_overview', { view });
      expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
      const payload = toolPayload(result) as Record<string, unknown>;
      expect(payload['me']).toBeUndefined();
      expect(payload['identity']).toBeUndefined();
      expect(payload['self']).toBeUndefined();
    }
  });

  it('I9 未注册连接的 peer、peer-msg、journal 范围照常可用', async () => {
    const connection = await connectToolClient(deps, { transportSessionId: 'transport-outsider' });
    clients.push(connection);
    // peer 面要求 peer 轴注册；这里只要求它不附加队内身份守卫。
    const peer = await callTool(connection.client, 'xc_read', { scope: 'peer' });
    expect(toolPayload(peer)['error']).not.toBe('identity_stale');
    const journal = await callTool(connection.client, 'xc_read', { scope: 'journal', id: 'missing' });
    expect(JSON.stringify(toolPayload(journal))).not.toContain('identity_stale');
    expect(JSON.stringify(toolPayload(journal))).not.toContain('not_registered');
    const msg = await callTool(connection.client, 'xc_read', { scope: 'peer-msg', id: 'missing' });
    expect(toolPayload(msg)['error']).not.toBe('not_registered');
  });


  it('I10 第一步入口矩阵逐行拒绝失配连接且团队与邮箱零变化', async () => {
    await rebind();
    const beforeTeam = await readFile(teamFile(stateRoot, 'default'), 'utf8').catch(() => '');
    const beforeBox = await readMailbox(stateRoot, 'default', 'm2');
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['xc_dispatch', { to: 'm2', title: '拒绝', prompt: '拒绝' }, 'identity_stale'],
      ['xc_relay', { to: 'm2', msg: '拒绝' }, 'identity_stale'],
      ['xc_read', { scope: 'inbox' }, 'identity_stale'],
      ['xc_read', { scope: 'task', id: 'missing' }, 'identity_stale'],
      ['xc_read', { scope: 'handoff' }, 'identity_stale'],
      ['xc_team', { action: 'init' }, 'identity_stale'],
      ['xc_team', { action: 'transfer', to: 'm2' }, 'identity_stale'],
      ['xc_team', { action: 'release' }, 'identity_stale'],
      ['xc_team', { action: 'member-add', name: 'm3' }, 'identity_stale'],
      ['xc_team', { action: 'member-stop', name: 'm2', archive: false }, 'identity_stale'],
      ['xc_team', { action: 'idle', summary: '拒绝' }, 'identity_stale'],
      ['xc_team', { action: 'cancel', taskId: 'missing' }, 'identity_stale'],
      ['xc_team', { action: 'unblock', taskId: 'missing' }, 'identity_stale'],
      ['xc_team', { action: 'checkpoint' }, 'identity_stale'],
      ['xc_team', { action: 'compact', name: 'm2' }, 'identity_stale'],
      ['xc_review', { action: 'accept', axis: 'team' }, 'identity_stale'],
      ['xc_review', { action: 'discard', axis: 'team' }, 'identity_stale'],
      ['xc_review', { action: 'approve', axis: 'approval', id: 'missing' }, 'identity_stale'],
      ['xc_review', { action: 'deny', axis: 'approval', id: 'missing' }, 'identity_stale'],
    ];
    for (const [tool, args, error] of cases) {
      const result = await callTool(client('old'), tool, args);
      expect(result.isError, `${tool} ${JSON.stringify(args)}: ${JSON.stringify(toolPayload(result))}`).toBe(true);
      expect(toolPayload(result), `${tool} ${JSON.stringify(args)}`).toMatchObject({ error });
      expect(await readFile(teamFile(stateRoot, 'default'), 'utf8').catch(() => '')).toBe(beforeTeam);
      expect(await readMailbox(stateRoot, 'default', 'm2')).toEqual(beforeBox);
    }
    expect((await readdir(join(stateRoot, 'checkpoints')).catch(() => []))).toEqual([]);
    const currentTask = await callTool(client('new'), 'xc_read', { scope: 'handoff' });
    expect(currentTask.isError, JSON.stringify(toolPayload(currentTask))).toBeFalsy();
    const currentRelay = await callTool(client('new'), 'xc_relay', { to: 'm2', msg: '现持有者可用' });
    expect(currentRelay.isError, JSON.stringify(toolPayload(currentRelay))).toBeFalsy();
  });


  it('I11 策略短路锁忙返回 busy 且零写入，释放后仅落一份拒收回执', async () => {
    await rebind();
    const server = new McpServer({ name: 'xc-v01010-guard-test', version: '0.10.10' });
    const guardedDeps: ToolDeps = { ...deps, env: { ...deps.env, XC_INBOUND_MODE: 'refuse' } };
    const guarded = withGuards(composeCore(guardedDeps), guardedDeps);
    registerRelay(server, guardedDeps, guarded, new Map() as PrimaryRegistry);
    const client = new Client({ name: 'xc-v01010-guard-client', version: '0.10.10' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.sessionId = 'transport-lead';
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push({ client, close: async () => { await client.close(); await serverTransport.close(); } });
    const path = lockFile(stateRoot, teamLockNames(stateRoot, 'default').file);
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(stateRoot, 'locks'), { recursive: true });
    await writeFile(path, JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'binding-test' }));
    const before = await readMailbox(stateRoot, 'default', 'ldr');
    const realTimeout = globalThis.setTimeout.bind(globalThis) as unknown as typeof setTimeout;
    vi.useFakeTimers();
    let result: Awaited<ReturnType<typeof callTool>>;
    let busy: Awaited<ReturnType<typeof callTool>> | undefined;
    try {
      const pending = callTool(client, 'xc_relay', { to: 'm2', msg: '锁忙' });
      const marker = pending.then(() => 'settled' as const, () => 'settled' as const);
      for (let index = 0; index < 600; index += 1) {
        if (await Promise.race([marker, Promise.resolve('pending' as const)]) === 'settled') break;
        await vi.advanceTimersByTimeAsync(3_000);
        await new Promise<void>((resolve) => realTimeout(resolve, 0));
      }
      busy = await pending;
      result = busy;
    } finally {
      vi.useRealTimers();
    }
    expect(result!.isError).toBe(true);
    expect(toolPayload(result!)).toMatchObject({ error: 'busy' });
    expect(await readMailbox(stateRoot, 'default', 'ldr')).toEqual(before);
    expect(await readMailbox(stateRoot, 'default', 'm2')).toEqual([]);
    await rm(path, { force: true });
    const refused = await callTool(client, 'xc_relay', { to: 'm2', msg: '释放后' });
    expect(toolPayload(refused)).toMatchObject({ error: 'inbound_refused' });
    expect(await readMailbox(stateRoot, 'default', 'ldr')).toHaveLength(before.length + 1);
  });


  it('B 同会话双连接：改名后另一条旧缓存连接不能认领或消费新持有者邮箱', async () => {
    const renamed = await callTool(client('old'), 'xc_identify', { name: 'renamed-m1', sessionId: OLD_SID });
    expect(renamed.isError, JSON.stringify(toolPayload(renamed))).toBeFalsy();
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members.push({ key: 'm1', sessionId: NEW_SID, role: 'worker', joinedAt: Date.now(), lastSeen: Date.now(), identity: 'self' });
    await writeTeam(stateRoot, team);
    await bindName(stateRoot, 'm1', { sessionId: NEW_SID, role: 'worker', registeredAt: Date.now() });
    const taskId = await dispatch();
    await expectStale('old2', await callTool(client('old2'), 'xc_claim', { taskId }));
    await expectStale('old2', await callTool(client('old2'), 'xc_read', { scope: 'inbox' }));
    const current = await callTool(client('new'), 'xc_read', { scope: 'inbox' });
    expect(current.isError, JSON.stringify(toolPayload(current))).toBeFalsy();
  });

  it('I10 改名与职能更新：失配旧连接拒绝且不改成员行', async () => {
    await rebind();
    const before = await readFile(teamFile(stateRoot, 'default'), 'utf8');
    const renamed = await callTool(client('old'), 'xc_identify', { name: 'renamed', sessionId: OLD_SID, duty: 'must not persist' });
    expect(renamed.isError).toBe(true);
    expect(toolPayload(renamed)).toMatchObject({ error: 'identity_stale' });
    expect(await readFile(teamFile(stateRoot, 'default'), 'utf8')).toBe(before);
  });


  it('I10 历史分页、statusOnly 与撤回：失配拒绝且台账、消费章与原信零变化', async () => {
    await rebind();
    const requestId = 'matrix-stale-request';
    await createToolRequest(stateRoot, {
      requestId, from: 'm2', to: 'm1', tool: 'mcp__probe__ping', reason: 'matrix',
      ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 3_600_000,
    });
    const request = createMessage('m2', 'm1', JSON.stringify({ type: 'tool_request', requestId, from: 'm2', tool: 'mcp__probe__ping', args: {}, reason: 'matrix', approval: { required: true } }));
    const plain = createMessage('m2', 'm1', 'matrix plain history');
    const original = createMessage('m1', 'm2', 'matrix withdraw original');
    for (const message of [request, plain]) await appendMailbox(stateRoot, 'default', 'm1', message);
    await appendMailbox(stateRoot, 'default', 'm2', original);
    const beforeTeam = await readFile(teamFile(stateRoot, 'default'), 'utf8');
    for (const args of [
      { scope: 'mail', id: request.id },
      { scope: 'mail', id: plain.id },
      { scope: 'mail', id: plain.id, statusOnly: true },
    ]) {
      const result = await callTool(client('old'), 'xc_read', args);
      expect(result.isError, JSON.stringify(toolPayload(result))).toBe(true);
      expect(toolPayload(result)).toMatchObject({ error: 'identity_stale' });
    }
    const withdraw = await callTool(client('old'), 'xc_relay', { to: 'm2', withdrawMessageIds: [original.id] });
    expect(withdraw.isError).toBe(true);
    expect(toolPayload(withdraw)).toMatchObject({ error: 'identity_stale' });
    expect((await readToolRequest(stateRoot, requestId))?.state).toBe('pending');
    const afterM1 = await readMailbox(stateRoot, 'default', 'm1');
    expect(afterM1.find((message) => message.id === request.id)?.consumedAt).toBeUndefined();
    expect(afterM1.find((message) => message.id === plain.id)?.consumedAt).toBeUndefined();
    expect((await readMailbox(stateRoot, 'default', 'm2')).some((message) => message.id === original.id)).toBe(true);
    expect(await readFile(teamFile(stateRoot, 'default'), 'utf8')).toBe(beforeTeam);
  });

  it('I11 hold 策略锁忙返回 busy 且暂存区零写入', async () => {
    await rebind();
    const server = new McpServer({ name: 'xc-v01010-hold-busy', version: '0.10.10' });
    const guardedDeps: ToolDeps = { ...deps, env: { ...deps.env, XC_INBOUND_MODE: 'hold' } };
    const guarded = withGuards(composeCore(guardedDeps), guardedDeps);
    registerRelay(server, guardedDeps, guarded, new Map() as PrimaryRegistry);
    const client = new Client({ name: 'xc-v01010-hold-busy-client', version: '0.10.10' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.sessionId = 'transport-old';
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    clients.push({ client, close: async () => { await client.close(); await serverTransport.close(); } });
    const path = lockFile(stateRoot, teamLockNames(stateRoot, 'default').file);
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(stateRoot, 'locks'), { recursive: true });
    await writeFile(path, JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'hold-busy' }));
    const realTimeout = globalThis.setTimeout.bind(globalThis) as unknown as typeof setTimeout;
    vi.useFakeTimers();
    let result: Awaited<ReturnType<typeof callTool>>;
    try {
      const pending = callTool(client, 'xc_relay', { to: 'm2', msg: 'hold busy' });
      const marker = pending.then(() => 'settled' as const, () => 'settled' as const);
      for (let index = 0; index < 600; index += 1) {
        if (await Promise.race([marker, Promise.resolve('pending' as const)]) === 'settled') break;
        await vi.advanceTimersByTimeAsync(3_000);
        await new Promise<void>((resolve) => realTimeout(resolve, 0));
      }
      result = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(result!.isError).toBe(true);
    expect(toolPayload(result!)).toMatchObject({ error: 'busy' });
    expect(await readMailbox(stateRoot, 'default', 'm2')).toEqual([]);
    const { readHeldMessages } = await import('../core/policy.js');
    expect(await readHeldMessages(stateRoot, 'default', 'm2')).toEqual([]);
    await rm(path, { force: true });
  });

  it('I12 台账缺失帧经收件箱与历史分页各读两次，缺失回执至多一份', async () => {
    const requestId = 'missing-ledger-request';
    const message = createMessage('m2', 'm1', JSON.stringify({ type: 'tool_request', requestId, from: 'm2', tool: 'mcp__probe__ping', args: {}, reason: 'missing' }));
    await appendMailbox(stateRoot, 'default', 'm1', message);
    expect(existsSync(toolRequestFile(stateRoot, requestId))).toBeFalsy();
    const current = client('new');
    await callTool(current, 'xc_read', { scope: 'inbox' });
    await callTool(current, 'xc_read', { scope: 'inbox' });
    await callTool(current, 'xc_read', { scope: 'mail', id: message.id });
    await callTool(current, 'xc_read', { scope: 'mail', id: message.id });
    const receipts = (await readMailbox(stateRoot, 'default', 'm2')).filter((entry) => entry.content.includes(requestId));
    expect(receipts.length).toBeLessThanOrEqual(1);
  });
});
