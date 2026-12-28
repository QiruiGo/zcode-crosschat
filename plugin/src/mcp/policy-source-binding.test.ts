/**
 * v0.10.10-04 正式回归（策略短路的另一条来路）。
 * 修前：守卫层对「只带 sourceTaskId、不带 sourceAttemptId」的队内发信直接放行到内核，
 * 绕过守卫层的团队锁与 requireCurrentMember；本文件锁定修订后的契约。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { composeCore, type PrimaryRegistry } from './core.js';
import { withGuards } from './guards.js';
import { registerRelay } from './tools-relay.js';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { appendTaskHistory, makeTask, newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, writeSession } from '../core/registry.js';
import { readHeldMessages } from '../core/policy.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { engineLogFile } from '../core/paths.js';
import type { ToolDeps } from './core.js';

const OLD_SID = 'sess_pd_old';
const NEW_SID = 'sess_pd_new';
let root: string;
let stateRoot: string;
let peerRoot: string;
let deps: ToolDeps;
let closers: Array<() => Promise<void>>;
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-review-probe-d-'));
  stateRoot = join(root, '.crosschat');
  peerRoot = join(root, 'peers');
  saved = []; closers = [];
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    saved.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'ldr', now });
  team.members.push(
    { key: 'ldr', sessionId: 'sess_pd_ldr', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
    { key: 'm1', sessionId: OLD_SID, role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
    { key: 'm2', sessionId: 'sess_pd_m2', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
  );
  team.leadKey = 'ldr';
  await writeTeam(stateRoot, team);
  for (const sid of ['sess_pd_ldr', OLD_SID, NEW_SID, 'sess_pd_m2']) await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  await bindName(stateRoot, 'm1', { sessionId: OLD_SID, role: 'worker', registeredAt: now });
});
afterEach(async () => {
  for (const close of closers) await close().catch(() => undefined);
  for (const id of ['pd-lead', 'pd-old', 'pd-review']) identityStore.unbind(`transport-${id}`);
  for (const [key, value] of saved.splice(0)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(root, { recursive: true, force: true });
});
async function events(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await readFile(engineLogFile(stateRoot), 'utf8')).split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch { return []; }
}
/** 与 identity-binding.test.ts 的 I11 同一手法：另起一台带入站策略的装配服务器。 */
async function policyClient(mode: 'accept' | 'refuse' | 'hold', connectionKey: string): Promise<Client> {
  const server = new McpServer({ name: 'xc-review-probe-d', version: '0' });
  const guardedDeps: ToolDeps = { ...deps, env: { ...deps.env, XC_INBOUND_MODE: mode } };
  const guarded = withGuards(composeCore(guardedDeps), guardedDeps);
  registerRelay(server, guardedDeps, guarded, new Map() as PrimaryRegistry);
  const client = new Client({ name: 'xc-review-probe-d-client', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  serverTransport.sessionId = connectionKey;
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  closers.push(async () => { await client.close(); await serverTransport.close(); });
  return client;
}
async function rebind(): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.find((member) => member.key === 'm1')!.sessionId = NEW_SID;
  await writeTeam(stateRoot, team);
  await bindName(stateRoot, 'm1', { sessionId: NEW_SID, role: 'worker', registeredAt: Date.now() });
}

async function seedSourceTask(): Promise<string> {
  const team = (await readTeam(stateRoot, 'default'))!;
  const task = makeTask(team, { title: 'source task', prompt: 'source task', createdBy: 'ldr' }, Date.now());
  task.status = 'claimed'; task.assignee = 'ldr'; task.attempt = 1; task.attemptId = 'attempt-source';
  appendTaskHistory(task, 'claimed', 'ldr', undefined, Date.now());
  await writeTeam(stateRoot, team);
  return task.id;
}
async function seedParent(): Promise<string> {
  const parent = createMessage('m2', 'ldr', 'parent message');
  await appendMailbox(stateRoot, 'default', 'ldr', parent);
  return parent.id;
}
async function acceptHeld(messageId: string): Promise<void> {
  const connection = await connectToolClient(deps, { transportSessionId: 'transport-pd-review' });
  closers.push(connection.close);
  identityStore.bind('transport-pd-review', { sessionKey: 'xc:default:m2', teamId: 'default', name: 'm2', agentKey: 'm2', sessionId: 'sess_pd_m2', role: 'worker', boundAt: Date.now() });
  const result = await callTool(connection.client, 'xc_review', { action: 'accept', axis: 'team', ids: [messageId] });
  expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
}

describe('v0.10.10-04 审查后修订：来源字段与策略短路', () => {
  it('PA 现持有者普通 refuse：恰好一条 inbound-refused 审计', async () => {
    const client = await policyClient('refuse', 'transport-pd-lead');
    identityStore.bind('transport-pd-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_pd_ldr', role: 'worker', boundAt: Date.now() });
    const result = await callTool(client, 'xc_relay', { to: 'm2', msg: 'plain refuse' });
    expect(toolPayload(result)).toMatchObject({ error: 'inbound_refused' });
    expect((await events()).filter((event) => event['event'] === 'inbound-refused')).toHaveLength(1);
  });

  it('PD-1 现持有者 refuse：一次拒收恰好一条审计且带 teamId', async () => {
    const client = await policyClient('refuse', 'transport-pd-lead');
    identityStore.bind('transport-pd-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_pd_ldr', role: 'worker', boundAt: Date.now() });
    const result = await callTool(client, 'xc_relay', { to: 'm2', msg: 'PD-1 with source', sourceTaskId: 't-not-exist' });
    expect(toolPayload(result)).toMatchObject({ error: 'inbound_refused' });
    const refused = (await events()).filter((event) => event['event'] === 'inbound-refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ teamId: 'default', from: 'ldr', to: 'm2' });
  });

  it('PD-2 refuse 失配连接只带 sourceTaskId：identity_stale 且新持有者邮箱零新行', async () => {
    await rebind();
    const client = await policyClient('refuse', 'transport-pd-old');
    identityStore.bind('transport-pd-old', { sessionKey: 'xc:default:m1', teamId: 'default', name: 'm1', agentKey: 'm1', sessionId: OLD_SID, role: 'worker', boundAt: Date.now() });
    const before = await readMailbox(stateRoot, 'default', 'm1');
    const result = await callTool(client, 'xc_relay', { to: 'm2', msg: 'PD-2 with source', sourceTaskId: 't-not-exist' });
    expect(result.isError).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: 'identity_stale' });
    expect(await readMailbox(stateRoot, 'default', 'm1')).toEqual(before);
  });

  it('PD-3 hold 失配连接只带 sourceTaskId：identity_stale 且暂存区零条', async () => {
    await rebind();
    const client = await policyClient('hold', 'transport-pd-old');
    identityStore.bind('transport-pd-old', { sessionKey: 'xc:default:m1', teamId: 'default', name: 'm1', agentKey: 'm1', sessionId: OLD_SID, role: 'worker', boundAt: Date.now() });
    const result = await callTool(client, 'xc_relay', { to: 'm2', msg: 'PD-3 with source', sourceTaskId: 't-not-exist' });
    expect(result.isError).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: 'identity_stale' });
    expect(await readHeldMessages(stateRoot, 'default', 'm2')).toEqual([]);
  });

  it('PD-4 accept 失配连接只带 sourceTaskId：identity_stale 且零写入', async () => {
    await rebind();
    const client = await policyClient('accept', 'transport-pd-old');
    identityStore.bind('transport-pd-old', { sessionKey: 'xc:default:m1', teamId: 'default', name: 'm1', agentKey: 'm1', sessionId: OLD_SID, role: 'worker', boundAt: Date.now() });
    const result = await callTool(client, 'xc_relay', { to: 'm2', msg: 'PD-4 with source', sourceTaskId: 't-not-exist' });
    expect(result.isError).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: 'identity_stale' });
    expect(await readMailbox(stateRoot, 'default', 'm2')).toEqual([]);
  });

  it('现持有者只带 sourceTaskId 在 hold 下暂存并逐键保留来源', async () => {
    const sourceTaskId = await seedSourceTask();
    const client = await policyClient('hold', 'transport-pd-lead');
    identityStore.bind('transport-pd-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_pd_ldr', role: 'worker', boundAt: Date.now() });
    const result = await callTool(client, 'xc_relay', { to: 'm2', msg: 'current holder source', sourceTaskId });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(toolPayload(result)).toMatchObject({ delivered: 'held' });
    const held = await readHeldMessages(stateRoot, 'default', 'm2');
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ sourceTaskId, sourceAttemptId: 'attempt-source', sourceTaskStatus: 'claimed' });
  });
  it('H4-1 只带 sourceTaskId + refs：暂存与放行后都保留 refs', async () => {
    const sourceTaskId = await seedSourceTask();
    const client = await policyClient('hold', 'transport-pd-lead');
    identityStore.bind('transport-pd-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_pd_ldr', role: 'worker', boundAt: Date.now() });
    const path = join(root, 'ref.txt');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, 'reference');
    const result = await callTool(client, 'xc_relay', { to: 'm2', msg: 'source refs', sourceTaskId, refs: [{ path }] });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    const held = await readHeldMessages(stateRoot, 'default', 'm2');
    expect(held).toHaveLength(1);
    expect(held[0]?.refs).toEqual([expect.objectContaining({ path })]);
    expect(held[0]).toMatchObject({ sourceTaskId, sourceAttemptId: 'attempt-source' });
    await acceptHeld(held[0]!.id);
    expect((await readMailbox(stateRoot, 'default', 'm2'))[0]?.refs).toEqual([expect.objectContaining({ path })]);
  });

  it('H4-2 只带 sourceTaskId + replyTo：暂存与放行后都保留回复链', async () => {
    const sourceTaskId = await seedSourceTask();
    const replyTo = await seedParent();
    const client = await policyClient('hold', 'transport-pd-lead');
    identityStore.bind('transport-pd-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_pd_ldr', role: 'worker', boundAt: Date.now() });
    const result = await callTool(client, 'xc_relay', { to: 'm2', msg: 'source reply', sourceTaskId, replyTo });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    const held = await readHeldMessages(stateRoot, 'default', 'm2');
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ replyTo, replyToFrom: 'm2', replyToExcerpt: `回复关联 ${replyTo}（原消息摘录已省略）`, sourceTaskId, sourceAttemptId: 'attempt-source' });
    expect(held[0]?.replyToExcerpt).not.toContain('parent message');
    await acceptHeld(held[0]!.id);
    expect((await readMailbox(stateRoot, 'default', 'm2'))[0]).toMatchObject({ replyTo, replyToFrom: 'm2', replyToExcerpt: `回复关联 ${replyTo}（原消息摘录已省略）` });
  });

  it('H4-3 不带来源字段 + refs + replyTo：同样保留', async () => {
    const replyTo = await seedParent();
    const client = await policyClient('hold', 'transport-pd-lead');
    identityStore.bind('transport-pd-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_pd_ldr', role: 'worker', boundAt: Date.now() });
    const path = join(root, 'ref.txt');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, 'reference');
    const result = await callTool(client, 'xc_relay', { to: 'm2', msg: 'plain refs reply', refs: [{ path }], replyTo });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    const held = await readHeldMessages(stateRoot, 'default', 'm2');
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ replyTo, replyToFrom: 'm2', replyToExcerpt: `回复关联 ${replyTo}（原消息摘录已省略）` });
    expect(held[0]?.replyToExcerpt).not.toContain('parent message');
    expect(held[0]?.refs).toEqual([expect.objectContaining({ path })]);
  });

  it('H4-4 只带 sourceTaskId 但任务不存在：与 accept 同错且零暂存', async () => {
    const args = { to: 'm2', msg: 'unknown source', sourceTaskId: 't-not-exist' };
    const accept = await policyClient('accept', 'transport-pd-lead');
    identityStore.bind('transport-pd-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_pd_ldr', role: 'worker', boundAt: Date.now() });
    const accepted = await callTool(accept, 'xc_relay', args);
    expect(accepted.isError).toBe(true);
    const hold = await policyClient('hold', 'transport-pd-old');
    identityStore.bind('transport-pd-old', { sessionKey: 'xc:default:m1', teamId: 'default', name: 'm1', agentKey: 'm1', sessionId: OLD_SID, role: 'worker', boundAt: Date.now() });
    const held = await callTool(hold, 'xc_relay', args);
    expect(held.isError).toBe(true);
    expect(toolPayload(held)['error']).toBe(toolPayload(accepted)['error']);
    expect(await readHeldMessages(stateRoot, 'default', 'm2')).toEqual([]);
    expect(await readMailbox(stateRoot, 'default', 'm2')).toEqual([]);
  });

});
