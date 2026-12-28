import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { identityStore } from './identity.js';
import { payloadOf, type ToolResult } from './protocol.js';
import { createTeamRelayCore } from './tools-relay.js';
import { createMailboxReadCore } from './tools-read.js';
import { composeCore } from './core.js';
import { heldInboxFile } from '../core/policy.js';
import { engineLogFile } from '../core/paths.js';
import { renderMailSummary, messagePriority } from '../core/mail-summary.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerRelay } from './tools-relay.js';
import { registerReadTools } from './tools-read.js';

vi.mock('../engine/wake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/wake.js')>();
  return { ...actual, attemptWake: vi.fn(async () => ({ delivered: 'mailbox' as const })) };
});
let workDir: string;
let stateRoot: string;
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'xc-v0104-tools-'));
  stateRoot = join(workDir, '.crosschat');
});
afterEach(async () => {
  for (const { client, server } of relayClients.splice(0)) {
    await client.close();
    await server.close();
  }
  rmSync(workDir, { recursive: true, force: true });
});
async function seed(): Promise<void> {
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
  team.members.push(
    { key: 'a', sessionId: 'sess_a', role: 'peer', joinedAt: now, lastSeen: now },
    { key: 'b', sessionId: 'sess_b', role: 'worker', joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  identityStore.bind('conn-a', { sessionKey: 'xc:default:a', teamId: 'default', name: 'a', agentKey: 'a', sessionId: 'sess_a', role: 'peer', boundAt: now });
  identityStore.bind('conn-b', { sessionKey: 'xc:default:b', teamId: 'default', name: 'b', agentKey: 'b', sessionId: 'sess_b', role: 'worker', boundAt: now });
}
function deps(): { stateRoot: string; workspace: string; env: Record<string, string> } {
  return { stateRoot, workspace: workDir, env: { XC_MESSAGING_DIR: join(workDir, 'peers') } };
}
function payload(result: ToolResult): Record<string, unknown> { return payloadOf(result) as Record<string, unknown>; }
const relayClients: Array<{ client: Client; server: McpServer }> = [];
async function connectRelay(mode?: string): Promise<Client> {
  identityStore.bind('__stdio__', {
    sessionKey: 'xc:default:a', teamId: 'default', name: 'a', agentKey: 'a', sessionId: 'sess_a', role: 'peer', boundAt: 1,
  });
  const server = new McpServer({ name: 'xc-relay-thread-test', version: '0.10.4' });
  const registry = new Map();
  const modeDeps = mode === undefined ? deps() : { ...deps(), env: { ...deps().env, XC_INBOUND_MODE: mode } };
  registerRelay(server, modeDeps, composeCore(modeDeps), registry);
  const client = new Client({ name: 'xc-relay-thread-test-client', version: '0.10.4' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  relayClients.push({ client, server });
  return client;
}
/** 经真实 McpServer + Client 连接 xc_read（v0.10.4 覆盖表 D1/L2、D5/L2 补齐）。 */
async function connectRead(envExtra: Record<string, string> = {}): Promise<Client> {
  identityStore.bind('__stdio__', {
    sessionKey: 'xc:default:b', teamId: 'default', name: 'b', agentKey: 'b', sessionId: 'sess_b', role: 'worker', boundAt: 1,
  });
  const server = new McpServer({ name: 'xc-read-client-test', version: '0.10.4' });
  const registry = new Map();
  const readDeps = { ...deps(), env: { ...deps().env, ...envExtra } };
  registerReadTools(server, readDeps, composeCore(readDeps), registry);
  const client = new Client({ name: 'xc-read-client-test-client', version: '0.10.4' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  relayClients.push({ client, server });
  return client;
}
async function readViaClient(client: Client, args: Record<string, unknown>): Promise<ToolResult> {
  return await client.callTool({ name: 'xc_read', arguments: args }) as ToolResult;
}
async function relay(client: Client, args: Record<string, unknown>): Promise<ToolResult> {
  return await client.callTool({ name: 'xc_relay', arguments: args }) as ToolResult;
}
function snapshotFiles(dir = stateRoot): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else out[path] = readFileSync(path, 'utf8');
    }
  };
  walk(dir);
  return out;
}

describe('v0.10.4 relay/read threading', () => {
  it('relay-replyto-validation-and-render', async () => {
    await seed();
    const root = createMessage('a', 'b', 'root first line\nSECOND-LINE-MUST-NOT-LEAK');
    await appendMailbox(stateRoot, 'default', 'b', root);
    const core = createTeamRelayCore(deps());
    const result = payload(await core.xc_message({ to: 'b', msg: 'reply body', replyTo: root.id }, 'conn-a'));
    expect(result['isError']).toBeUndefined();
    const stored = (await readMailbox(stateRoot, 'default', 'b')).find((message) => message.id === result['messageId']);
    expect(stored?.replyTo).toBe(root.id);
    expect(stored).toMatchObject({ replyToFrom: 'a' });
    expect(stored?.replyToExcerpt).toContain(root.id);
    expect(stored?.replyToExcerpt).not.toContain('root first line');
    expect(stored?.replyToExcerpt).not.toContain('SECOND-LINE-MUST-NOT-LEAK');
    expect(renderMailSummary({ messages: [stored!] }).text).toContain('回复 a的[回复摘录已省略]；reply body');
    const audit = () => existsSync(engineLogFile(stateRoot)) ? readFileSync(engineLogFile(stateRoot), 'utf8') : '';
    const auditBefore = audit();
    const before = await readMailbox(stateRoot, 'default', 'b');
    const rejected = await core.xc_message({ to: 'b', msg: 'bad', replyTo: 'missing' }, 'conn-a');
    expect(rejected.isError).toBe(true);
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual(before);
    expect(audit()).toBe(auditBefore);
    for (const mode of ['hold', 'refuse']) {
      const client = await connectRelay(mode);
      // Warm the tool-call liveness heartbeat before measuring rejection writes.
      await relay(client, { to: 'b', msg: 'bad', replyTo: 'missing' });
      const filesBefore = snapshotFiles(workDir);
      const held = await relay(client, { to: 'b', msg: 'bad', replyTo: 'missing' });
      expect(held.isError).toBe(true);
      expect(existsSync(heldInboxFile(stateRoot, 'default', 'b'))).toBe(false);
      expect(snapshotFiles(workDir)).toEqual(filesBefore);
    }
  });

  it('production xc_relay guard rejects invalid replyTo before hold/refuse writes', async () => {
    await seed();
    const { readTeam, writeTeam } = await import('../core/teamstate.js');
    const state = (await readTeam(stateRoot, 'default'))!;
    state.members.push({ key: 'c', sessionId: 'sess_c', role: 'worker', joinedAt: 1, lastSeen: 1 });
    await writeTeam(stateRoot, state);
    const hidden = createMessage('c', 'b', 'private third-party message');
    await appendMailbox(stateRoot, 'default', 'b', hidden);

    const baselineClient = await connectRelay();
    const missingBaseline = await relay(baselineClient, { to: 'b', msg: 'bad', replyTo: 'missing' });
    const hiddenBaseline = await relay(baselineClient, { to: 'b', msg: 'probe', replyTo: hidden.id });
    expect(missingBaseline.isError).toBe(true);
    expect(hiddenBaseline.isError).toBe(true);
    expect(JSON.stringify(hiddenBaseline)).toBe(JSON.stringify(missingBaseline));

    for (const mode of ['accept', 'hold', 'refuse']) {
      const client = await connectRelay(mode);
      // Snapshot includes quarantine, both mailboxes, engine audit and every dedup-related state file.
      const before = snapshotFiles(workDir);
      const missing = await relay(client, { to: 'b', msg: 'bad', replyTo: 'missing' });
      expect(JSON.stringify(missing)).toBe(JSON.stringify(missingBaseline));
      expect(snapshotFiles(workDir)).toEqual(before);
      const denied = await relay(client, { to: 'b', msg: 'probe', replyTo: hidden.id });
      expect(JSON.stringify(denied)).toBe(JSON.stringify(hiddenBaseline));
      expect(JSON.stringify(denied)).toBe(JSON.stringify(missing));
      expect(snapshotFiles(workDir)).toEqual(before);
      expect(existsSync(heldInboxFile(stateRoot, 'default', 'b'))).toBe(false);
    }
  });

  it('replyto-permissions-and-dedup-key', async () => {
    await seed();
    const { readTeam } = await import('../core/teamstate.js');
    const state = (await readTeam(stateRoot, 'default'))!;
    state.members.push({ key: 'c', sessionId: 'sess_c', role: 'worker', joinedAt: 1, lastSeen: 1 });
    await writeTeam(stateRoot, state);
    const hidden = createMessage('c', 'b', 'private third-party message');
    await appendMailbox(stateRoot, 'default', 'b', hidden);
    const core = createTeamRelayCore(deps());
    const hiddenResult = await core.xc_message({ to: 'b', msg: 'probe', replyTo: hidden.id }, 'conn-a');
    expect(hiddenResult.isError).toBe(true);
    expect(JSON.stringify(hiddenResult)).not.toContain('private third-party message');
    const parent1 = createMessage('a', 'b', 'parent one');
    const parent2 = createMessage('a', 'b', 'parent two');
    await appendMailbox(stateRoot, 'default', 'b', parent1);
    await appendMailbox(stateRoot, 'default', 'b', parent2);
    const one = payload(await core.xc_message({ to: 'b', msg: 'same reply', replyTo: parent1.id }, 'conn-a'));
    const two = payload(await core.xc_message({ to: 'b', msg: 'same reply', replyTo: parent2.id }, 'conn-a'));
    expect(one['delivered']).not.toBe('duplicate');
    expect(two['delivered']).not.toBe('duplicate');
    expect(two['messageId']).not.toBe(one['messageId']);
  });

  it('read-inbox-thread-accepts-task-id', async () => {
    await seed();
    const { readTeam, writeTeam } = await import('../core/teamstate.js');
    const state = (await readTeam(stateRoot, 'default'))!;
    state.tasks.push({ id: 'task-1', title: 'task', prompt: 'p', status: 'in_progress', createdBy: 'a', assignee: 'b',
      attemptId: 'attempt-1', attempt: 1, dependsOn: [], result: null, error: null, evidence: [], history: [], createdAt: 1, updatedAt: 1 });
    await writeTeam(stateRoot, state);
    const message = createMessage('a', 'b', 'task mail', { taskId: 'task-1' });
    const outside = createMessage('a', 'b', 'outside');
    await appendMailbox(stateRoot, 'default', 'b', message);
    await appendMailbox(stateRoot, 'default', 'b', outside);
    const result = payload(await createMailboxReadCore(deps()).xc_check_inbox({ thread: 'task-1' }, 'conn-b'));
    expect((result['messages'] as Array<{ id: string }>).map((entry) => entry.id)).toEqual([message.id]);
    expect(result['thread']).toMatchObject({ key: 'task-1', matched: 1, group: { kind: 'task' } });
  });

  it('read-inbox-thread-filter-and-window', async () => {
    await seed();
    const root = createMessage('a', 'b', 'thread root');
    const child = createMessage('a', 'b', 'thread child', { replyTo: root.id });
    const outside = createMessage('a', 'b', 'outside thread');
    for (const message of [root, child, outside]) await appendMailbox(stateRoot, 'default', 'b', message);
    const core = createMailboxReadCore(deps());
    const result = payload(await core.xc_check_inbox({ thread: root.id }, 'conn-b'));
    expect((result['messages'] as Array<{ id: string }>).map((message) => message.id)).toEqual([root.id, child.id]);
    expect(result['thread']).toMatchObject({ key: root.id, matched: 2, returned: 2, group: { kind: 'thread', count: 2 } });
    const after = await readMailbox(stateRoot, 'default', 'b');
    expect(after.find((message) => message.id === outside.id)?.readAt).toBeUndefined();
    const middleRoot = createMessage('a', 'b', 'second thread root');
    const middleChild = createMessage('a', 'b', 'second thread child', { replyTo: middleRoot.id });
    await appendMailbox(stateRoot, 'default', 'b', middleRoot);
    await appendMailbox(stateRoot, 'default', 'b', middleChild);
    const middle = payload(await core.xc_check_inbox({ thread: middleChild.id }, 'conn-b'));
    expect((middle['messages'] as Array<{ id: string }>).map((message) => message.id)).toEqual([middleRoot.id, middleChild.id]);
    const empty = payload(await core.xc_check_inbox({ thread: 'no-match' }, 'conn-b'));
    expect(empty['messages']).toEqual([]);
    expect(empty['thread']).toMatchObject({ matched: 0, returned: 0, group: null });
  });

  it('client-read-inbox-default-priority-order-and-count-fallback', async () => {
    await seed();
    // 固定优先级（纠错 > 插队 > 普通）+ 同级按 ts；低优先级大消息被批次预算留在窗外退成计数。
    const chatEarly = createMessage('a', 'b', '最早普通');
    chatEarly.ts = 1_000;
    const receiptBlocked = createMessage('a', 'b', JSON.stringify({ type: 'task-receipt', taskId: 't1', status: 'blocked', error: '缺输入' }));
    receiptBlocked.ts = 1_500;
    const urgentEarly = createMessage('a', 'b', '较早插队', { urgent: true });
    urgentEarly.ts = 2_000;
    const urgentLate = createMessage('a', 'b', '较晚插队', { urgent: true });
    urgentLate.ts = 4_000;
    const interruptLast = createMessage('a', 'b', '纠错置顶', { interrupt: true });
    interruptLast.ts = 5_000;
    const chatHuge = createMessage('a', 'b', `低优先级大消息 ${'x'.repeat(5_000)}`);
    chatHuge.ts = 6_000;
    // 物理写入顺序打乱（呈现序与物序解耦）。
    for (const message of [chatHuge, urgentLate, chatEarly, interruptLast, receiptBlocked, urgentEarly]) {
      await appendMailbox(stateRoot, 'default', 'b', message);
    }
    const client = await connectRead({ XC_INJECT_ITEM_CHARS: '4000', XC_INJECT_TOTAL_CHARS: '8000' });
    const result = await readViaClient(client, { scope: 'inbox' });
    const body = payload(result);
    expect((body['messages'] as Array<{ id: string }>).map((entry) => entry.id))
      .toEqual([interruptLast.id, urgentEarly.id, urgentLate.id, receiptBlocked.id, chatEarly.id]);
    expect(body['unreadCount']).toBe(1);
    expect(body['batchTruncated']).toBe(true);
    expect(body['batchTotalUnread']).toBe(6);
    // 低优先级退成计数：信封尾部披露「本批消费 5/6 条」，窗外消息保持未读。
    const envelope = result.content[2];
    expect(envelope !== undefined && 'text' in envelope ? envelope.text : '').toContain('本批消费 5/6 条');
    const after = await readMailbox(stateRoot, 'default', 'b');
    expect(after.find((message) => message.id === chatHuge.id)?.readAt).toBeUndefined();
    for (const consumed of [interruptLast, urgentEarly, urgentLate, chatEarly, receiptBlocked]) {
      expect(after.find((message) => message.id === consumed.id)?.readAt).toBeDefined();
    }
  });

  it('client-read-inbox-thread-only-unread-outside-untouched-empty-match', async () => {
    await seed();
    const root = createMessage('a', 'b', 'client thread root');
    const child = createMessage('a', 'b', 'client thread child', { replyTo: root.id });
    const outside = createMessage('a', 'b', 'outside client thread');
    const otherRoot = createMessage('a', 'b', 'second root');
    const otherChild = createMessage('a', 'b', 'second child', { replyTo: otherRoot.id });
    for (const message of [root, otherRoot, outside, child, otherChild]) await appendMailbox(stateRoot, 'default', 'b', message);
    const client = await connectRead();
    const result = payload(await readViaClient(client, { scope: 'inbox', thread: root.id }));
    expect((result['messages'] as Array<{ id: string }>).map((entry) => entry.id)).toEqual([root.id, child.id]);
    expect(result['thread']).toMatchObject({ key: root.id, matched: 2, returned: 2, group: { kind: 'thread', count: 2 } });
    // 窗口外不消费：其余线索与散件保持未读。
    const after = await readMailbox(stateRoot, 'default', 'b');
    for (const untouched of [outside, otherRoot, otherChild]) {
      expect(after.find((message) => message.id === untouched.id)?.readAt).toBeUndefined();
    }
    expect(after.find((message) => message.id === root.id)?.readAt).toBeDefined();
    // 无匹配返回空。
    const miss = payload(await readViaClient(client, { scope: 'inbox', thread: 'no-such-thread' }));
    expect(miss['messages']).toEqual([]);
    expect(miss['thread']).toMatchObject({ key: 'no-such-thread', matched: 0, returned: 0, group: null });
  });

  it('client-read-inbox-fixed-category-priority：插队、加急、回执、通知、聊天严格按类别排序', async () => {
    await seed();
    const chatOld = createMessage('a', 'b', 'chat-old');
    const interrupt = createMessage('a', 'b', 'interrupt', { interrupt: true });
    const urgent = createMessage('a', 'b', 'urgent', { urgent: true });
    const failed = createMessage('a', 'b', JSON.stringify({ type: 'task-receipt', taskId: 't1', status: 'failed' }));
    const progress = createMessage('a', 'b', JSON.stringify({ type: 'task-receipt', taskId: 't1', status: 'in_progress' }));
    const done = createMessage('a', 'b', JSON.stringify({ type: 'task-receipt', taskId: 't1', status: 'completed' }));
    const notice = createMessage('system', 'b', 'system-notice');
    expect(messagePriority(notice)).toBe(5);
    expect(messagePriority(chatOld)).toBe(6);
    const chatNew = createMessage('a', 'b', 'chat-new');
    for (const message of [chatOld, notice, done, interrupt, progress, chatNew, failed, urgent]) {
      await appendMailbox(stateRoot, 'default', 'b', message);
    }
    const client = await connectRead();
    const result = payload(await readViaClient(client, { scope: 'inbox' }));
    expect((result['messages'] as Array<{ id: string }>).map((entry) => entry.id)).toEqual([
      interrupt.id, urgent.id, failed.id, progress.id, done.id, notice.id, chatOld.id, chatNew.id,
    ]);
  });

  it('client-read-inbox-thread-keeps-three-tier-order：thread 内派单先于其回执，不套用五档类别优先级', async () => {
    await seed();
    const { readTeam, writeTeam } = await import('../core/teamstate.js');
    const state = (await readTeam(stateRoot, 'default'))!;
    state.tasks.push({ id: 't-thread', title: 'thread task', prompt: 'p', status: 'in_progress', createdBy: 'a', assignee: 'b',
      attemptId: 'attempt-1', attempt: 1, dependsOn: [], result: null, error: null, evidence: [], history: [], createdAt: 1, updatedAt: 1 });
    await writeTeam(stateRoot, state);
    const assignment = createMessage('a', 'b', JSON.stringify({ type: 'task-assignment', taskId: 't-thread', prompt: 'do work' }), { taskId: 't-thread' });
    assignment.ts = 1_000;
    const receipt = createMessage('a', 'b', JSON.stringify({ type: 'task-receipt', taskId: 't-thread', status: 'completed' }), { replyTo: assignment.id, taskId: 't-thread' });
    receipt.ts = 2_000;
    await appendMailbox(stateRoot, 'default', 'b', receipt);
    await appendMailbox(stateRoot, 'default', 'b', assignment);
    const client = await connectRead();
    const result = payload(await readViaClient(client, { scope: 'inbox', thread: 't-thread' }));
    expect((result['messages'] as Array<{ id: string }>).map((entry) => entry.id)).toEqual([assignment.id, receipt.id]);
  });

  it('client-read-inbox-thread-ignores-frame-taskId：正文帧里的 taskId 不参与线程归并，只有信封 taskId 才算', async () => {
    await seed();
    const { readTeam, writeTeam } = await import('../core/teamstate.js');
    const state = (await readTeam(stateRoot, 'default'))!;
    state.members.push({ key: 'c', sessionId: 'sess_c', role: 'worker', joinedAt: 1, lastSeen: 1 });
    state.tasks.push({ id: 't-frame', title: 'frame task', prompt: 'p', status: 'in_progress', createdBy: 'a', assignee: 'b',
      attemptId: 'attempt-1', attempt: 1, dependsOn: [], result: null, error: null, evidence: [], history: [], createdAt: 1, updatedAt: 1 });
    await writeTeam(stateRoot, state);
    const assignment = createMessage('a', 'b', JSON.stringify({ type: 'task-assignment', taskId: 't-frame', prompt: 'do work' }), { taskId: 't-frame' });
    assignment.ts = 1_000;
    const receipt = createMessage('a', 'b', JSON.stringify({ type: 'task-receipt', taskId: 't-frame', status: 'completed' }), { replyTo: assignment.id, taskId: 't-frame' });
    receipt.ts = 2_000;
    // 另一成员的普通消息：正文伪装成带 taskId 的帧，但信封无任务号——不得并入线程。
    const impostor = createMessage('c', 'b', JSON.stringify({ taskId: 't-frame', note: '伪装带 taskId 的普通消息' }));
    impostor.ts = 3_000;
    for (const message of [impostor, receipt, assignment]) await appendMailbox(stateRoot, 'default', 'b', message);
    const client = await connectRead();
    const result = payload(await readViaClient(client, { scope: 'inbox', thread: 't-frame' }));
    expect((result['messages'] as Array<{ id: string }>).map((entry) => entry.id)).toEqual([assignment.id, receipt.id]);
    // 不带 thread 再读一次：前两条已消费，剩下的是窗口外保持未读的伪装消息。
    const rest = payload(await readViaClient(client, { scope: 'inbox' }));
    expect((rest['messages'] as Array<{ id: string }>).map((entry) => entry.id)).toEqual([impostor.id]);
  });
});
