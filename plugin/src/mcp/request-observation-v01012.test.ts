import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { createMessage, appendMailbox, readMailbox } from '../core/mailbox.js';
import { buildApprovalFile, writeApprovalFile } from '../core/toolapproval.js';
import { heldInboxFile } from '../core/policy.js';
import { inboxFile } from '../core/paths.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { identityStore } from './identity.js';
import type { ToolDeps } from './core.js';

const connections: ToolClientConnection[] = [];
let root = '';
const secret = 'REQUEST-ARG-MUST-NOT-LEAK';
const placeholder = '[tool_request 审批门控帧]（审批前正文不可见）';

function readJsonl(path: string): Array<Record<string, unknown>> {
  const text = readFileSync(path, 'utf8').trim();
  return text === '' ? [] : text.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  if (root !== '') rmSync(root, { recursive: true, force: true });
  root = '';
});

async function fixture(inbound: 'accept' | 'hold') {
  root = createTemporaryFixtureRoot('xc-v01012-request-');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const stateRoot = join(root, 'state');
  const peerRoot = join(root, 'peers');
  mkdirSync(peerRoot, { recursive: true });
  const makeDeps = (mode: string): ToolDeps => ({
    stateRoot, workspace,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off', XC_CROSSCHAT_INBOUND: mode, XC_INBOUND_MODE: mode },
  });
  const team = newTeamState({ teamId: 'default', founderKey: 'alice', now: Date.now() });
  team.members.push(
    { key: 'alice', sessionId: 'sess_alice', role: 'peer', joinedAt: 1, lastSeen: 1 },
    { key: 'bob', sessionId: 'sess_bob', role: 'worker', joinedAt: 1, lastSeen: 1 },
    { key: 'carol', sessionId: 'sess_carol', role: 'peer', joinedAt: 1, lastSeen: 1 },
  );
  await writeTeam(stateRoot, team);
  const identify = async (mode: string, name: string, sessionId: string) => {
    const connection = await connectToolClient(makeDeps(mode), { transportSessionId: sessionId });
    connections.push(connection);
    identityStore.bind(sessionId, {
      sessionKey: `xc:default:${name}`, teamId: 'default', name, agentKey: name,
      sessionId, role: 'peer', boundAt: Date.now(),
    });
    return connection;
  };
  const lead = await identify('accept', 'alice', 'sess_alice');
  const recipient = await identify(inbound, 'bob', 'sess_bob');
  await identify('accept', 'carol', 'sess_carol');
  const requestId = '11111111-1111-4111-8111-111111111111';
  const sent = await callToolWithWire(lead, 'xc_relay', {
    to: 'bob[team]', msg: JSON.stringify({
      args: { secret }, type: 'tool_request', requestId, from: 'alice', tool: 'probe', reason: secret, approval: { required: true },
    }),
  });
  expect(sent.result.isError, JSON.stringify(toolPayload(sent.result))).not.toBe(true);
  return { lead, recipient, stateRoot, requestId };
}

it('masks normal delivery and historical fallback while keeping approved body readable', async () => {
  const { recipient, stateRoot, requestId } = await fixture('accept');
  await appendMailbox(stateRoot, 'default', 'bob', {
    ...createMessage('former', 'bob', 'historical reply', { replyTo: 'missing-parent' }),
    replyToFrom: 'alice', replyToExcerpt: secret,
  });
  const request = (await readMailbox(stateRoot, 'default', 'bob'))[0]!;
  const thread = await callToolWithWire(recipient, 'xc_read', { scope: 'inbox', thread: request.id });
  expect(thread.responseBytes).not.toContain(secret);
  expect(thread.responseBytes).toContain(placeholder);
  expect(toolPayload(thread.result).thread).toMatchObject({
    key: request.id,
    group: { kind: 'thread', title: placeholder },
  });
  const before = await callToolWithWire(recipient, 'xc_read', { scope: 'inbox' });
  expect(before.responseBytes).not.toContain(secret);
  expect(before.responseBytes).toContain('[回复摘录已省略]');
  const beforePayload = toolPayload(before.result) as { messages: Array<{ id: string; content: string }> };
  expect(beforePayload.messages.some((message) => message.content.includes('historical reply'))).toBe(true);
  await writeApprovalFile(stateRoot, buildApprovalFile({
    requestId, decision: 'approved', approvedBy: 'user', decidedAt: Date.now(), expiresAt: Date.now() + 60_000, tool: 'probe',
  }));
  const after = await callToolWithWire(recipient, 'xc_read', { scope: 'mail', id: request.id });
  expect(after.responseBytes).toContain(secret);
});

it('keeps the approved request thread title fixed', async () => {
  const { recipient, stateRoot, requestId } = await fixture('accept');
  const request = (await readMailbox(stateRoot, 'default', 'bob'))[0]!;
  await writeApprovalFile(stateRoot, buildApprovalFile({
    requestId, decision: 'approved', approvedBy: 'user', decidedAt: Date.now(), expiresAt: Date.now() + 60_000, tool: 'probe',
  }));
  const approvedThread = await callToolWithWire(recipient, 'xc_read', { scope: 'inbox', thread: request.id });
  expect(toolPayload(approvedThread.result).thread).toMatchObject({
    key: request.id,
    group: { kind: 'thread', title: placeholder },
  });
  expect(approvedThread.responseBytes).toContain(secret);
});

it('masks held reply summaries after hold release and writes the real member-stop archive path', async () => {
  const { lead, recipient, stateRoot } = await fixture('hold');
  const request = (await readMailbox(stateRoot, 'default', 'bob'))[0]!;
  const reply = await callToolWithWire(recipient, 'xc_relay', { to: 'alice[team]', msg: 'held reply readable', replyTo: request.id });
  expect(reply.result.isError, JSON.stringify(toolPayload(reply.result))).not.toBe(true);
  expect(toolPayload(reply.result)).toMatchObject({ delivered: 'held' });
  const heldPath = heldInboxFile(stateRoot, 'default', 'alice');
  const heldReply = readJsonl(heldPath).find((message) => message['replyTo'] === request.id);
  expect(heldReply).toMatchObject({ replyToExcerpt: `回复关联 ${request.id}（原消息摘录已省略）` });
  expect(heldReply?.['replyToExcerpt']).not.toContain(secret);
  expect(readFileSync(heldPath, 'utf8')).not.toContain(secret);
  const released = await callToolWithWire(lead, 'xc_review', { axis: 'team', action: 'accept' });
  expect(released.result.isError, JSON.stringify(toolPayload(released.result))).not.toBe(true);
  expect(existsSync(heldPath)).toBe(false);
  const mailboxPath = inboxFile(stateRoot, 'default', 'alice');
  const persistedReply = readJsonl(mailboxPath).find((message) => message['replyTo'] === request.id);
  expect(persistedReply).toMatchObject({ replyToExcerpt: `回复关联 ${request.id}（原消息摘录已省略）` });
  expect(readFileSync(mailboxPath, 'utf8')).not.toContain(secret);
  const read = await callToolWithWire(lead, 'xc_read', { scope: 'inbox' });
  expect(read.responseBytes).not.toContain(secret);
  expect(read.responseBytes).toContain('[回复摘录已省略]');
  expect(read.responseBytes).toContain('held reply readable');
  const stopped = await callToolWithWire(lead, 'xc_team', { action: 'member-stop', name: 'bob', reason: 'test' });
  expect(stopped.result.isError, JSON.stringify(toolPayload(stopped.result))).not.toBe(true);
  const archive = JSON.parse(readFileSync(join(stateRoot, 'archive', 'bob', 'meta.json'), 'utf8')) as {
    name: string; unread: Array<{ msgId: string; from: string; ts: number; preview?: string }>;
  };
  expect(archive.name).toBe('bob');
  expect(archive.unread.length).toBeGreaterThan(0);
  expect(archive.unread[0]).toMatchObject({ msgId: request.id, from: 'alice', ts: expect.any(Number) });
});

// 待 E 路集成窗口应用 C.patch 后启用：C 路边界外 tools-team.ts:1212 的留档
// preview 仍会直出审批前 tool_request 正文；禁止在 C 路工作树修改该文件。
it('masks the real member-stop archive preview', async () => {
  const { lead, stateRoot } = await fixture('hold');
  const request = (await readMailbox(stateRoot, 'default', 'bob'))[0]!;
  const stopped = await callToolWithWire(lead, 'xc_team', { action: 'member-stop', name: 'bob', reason: 'test' });
  expect(stopped.result.isError, JSON.stringify(toolPayload(stopped.result))).not.toBe(true);
  const archive = readFileSync(join(stateRoot, 'archive', 'bob', 'meta.json'), 'utf8');
  expect(archive).not.toContain(secret);
  expect(archive).toContain(placeholder);
  expect(JSON.parse(archive).unread).toEqual(expect.arrayContaining([
    expect.objectContaining({ msgId: request.id }),
  ]));
}, 60000);
