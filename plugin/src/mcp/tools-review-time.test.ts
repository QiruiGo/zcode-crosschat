import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { readMailbox } from '../core/mailbox.js';
import { readToolRequest, updateToolRequest } from '../core/toolledger.js';
import { approvalsFile, engineLogFile, inboxFile, toolRequestFile } from '../core/paths.js';
import { readJsonl } from '../core/jsonl.js';
import * as approval from '../core/toolapproval.js';

const approvalIo = vi.hoisted(() => ({ fail: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    readFile: vi.fn(async (file: unknown, options: unknown) => {
      if (approvalIo.fail && String(file).replaceAll('\\', '/').endsWith('/approvals/req-window-time.json')) {
        throw Object.assign(new Error('io failure'), { code: 'EIO' });
      }
      return await (original.readFile as (path: unknown, opts: unknown) => Promise<unknown>)(file, options);
    }),
  };
});

const NOW = 1_800_000_000_000;
const TOOL = 'mcp__fixture__window';
const REQUEST = 'req-window-time';
let root: string;
let stateRoot: string;
let clients: ToolClientConnection[];
let deps: { stateRoot: string; workspace: string; env: Record<string, string> };

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-review-time-');
  stateRoot = join(root, 'state');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now: NOW });
  team.leadKey = 'c';
  team.members.push(
    { key: 'a', sessionId: 'sid-a', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    { key: 'b', sessionId: 'sid-b', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    { key: 'c', sessionId: 'sid-c', role: 'peer', joinedAt: NOW, lastSeen: NOW },
  );
  await writeTeam(stateRoot, team);
  clients = await Promise.all(['a', 'b', 'c'].map((key) => connectToolClient(deps, { transportSessionId: `conn-${key}` })));
  for (const key of ['a', 'b', 'c']) identityStore.bind(`conn-${key}`, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: `sid-${key}`, role: 'worker', boundAt: NOW,
  });
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(async () => {
  vi.restoreAllMocks();
  approvalIo.fail = false;
  await Promise.all(clients.map((client) => client.close()));
  await rm(root, { recursive: true, force: true });
});

function request(ttlMs = 10_000): string {
  return JSON.stringify({ type: 'tool_request', requestId: REQUEST, from: 'a', tool: TOOL, args: {}, reason: 'window probe', approval: { required: true, ttlMs } });
}

async function seedAndApprove(): Promise<void> {
  const sent = await callToolWithWire(clients[0]!, 'xc_relay', {
    to: 'b', msg: request(), delivery: 'mailbox',
  });
  expect(sent.result.isError, JSON.stringify(toolPayload(sent.result))).not.toBe(true);
  const approved = await callToolWithWire(clients[2]!, 'xc_review', {
    action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000,
  });
  expect(approved.result.isError, JSON.stringify(toolPayload(approved.result))).not.toBe(true);
}

function result(): string {
  return JSON.stringify({ type: 'tool_result', requestId: REQUEST, from: 'b', tool: TOOL, status: 'ok', result: { pong: true }, ts: NOW });
}

describe('approval windows after asynchronous revalidation', () => {
  it.each(['approval', 'request'] as const)('rejects a first result whose %s window closes during approval file reading', async (window) => {
    await seedAndApprove();
    if (window === 'request') {
      await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, expiresAt: NOW + 1_000 }));
    }
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const beforeInbox = await readFile(join(stateRoot, 'teams', 'default', 'inbox', 'a.jsonl'), 'utf8').catch(() => '');
    const original = approval.readApprovalFile;
    vi.spyOn(approval, 'readApprovalFile').mockImplementationOnce(async (...args) => {
      const read = await original(...args);
      vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
      return read;
    });
    const response = await callToolWithWire(clients[1]!, 'xc_relay', { to: 'a', msg: result(), delivery: 'mailbox' });
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({
      error: 'tool_result_rejected', errorClass: window === 'approval' ? 'approval_expired' : 'request_expired', submission: 'not_committed',
    });
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect(await readFile(join(stateRoot, 'teams', 'default', 'inbox', 'a.jsonl'), 'utf8').catch(() => '')).toBe(beforeInbox);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result')).toHaveLength(0);
  });

  it('rejects a non-lead denial when an existing approval cannot be read, without changing approval, ledger, or mail', async () => {
    await seedAndApprove();
    const beforeApproval = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const beforeInbox = await readFile(join(stateRoot, 'teams', 'default', 'inbox', 'a.jsonl'), 'utf8');
    approvalIo.fail = true;
    let response: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      response = await callToolWithWire(clients[1]!, 'xc_review', { action: 'deny', axis: 'approval', id: REQUEST });
    } finally {
      approvalIo.fail = false;
    }
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_file_unreadable', requestId: REQUEST });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeApproval);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect(await readFile(join(stateRoot, 'teams', 'default', 'inbox', 'a.jsonl'), 'utf8')).toBe(beforeInbox);
  });

  it('lists an unreadable standard approval file as non-approvable with its path status', async () => {
    await seedAndApprove();
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, state: 'pending' }));
    approvalIo.fail = true;
    let response: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      response = await callToolWithWire(clients[0]!, 'xc_review', { action: 'list', axis: 'approval' });
    } finally {
      approvalIo.fail = false;
    }
    expect(response.result.isError).not.toBe(true);
    const rows = toolPayload(response.result)['rows'] as Array<Record<string, unknown>>;
    expect(rows.find((row) => row['requestId'] === REQUEST)).toMatchObject({
      approvable: false,
      bindingReason: 'approval_file_unreadable',
      approvalPathCanonical: true,
      approvalPathStatus: 'unreadable',
    });
  });

  it('keeps a landed pending gate receipt and ledger unchanged when approval closes during the file read', async () => {
    const sent = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', msg: request(1_000), delivery: 'mailbox',
    });
    expect(sent.result.isError).not.toBe(true);
    const gate = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(gate.result.isError).not.toBe(true);
    const history = await readMailbox(stateRoot, 'default', 'a');
    const refusal = history.find((entry) => {
      const frame = JSON.parse(entry.content) as { type?: string };
      return frame.type === 'tool_result';
    });
    expect(refusal).toBeDefined();
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({
      ...ledger,
      gateReceiptPendingMessageId: refusal!.id,
      gateReceiptMessageIds: (ledger.gateReceiptMessageIds ?? []).filter((id) => id !== refusal!.id),
    }));
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const original = approval.readApprovalFile;
    vi.spyOn(approval, 'readApprovalFile').mockImplementationOnce(async (...args) => {
      const read = await original(...args);
      vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
      return read;
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_window_closed', requestId: REQUEST });
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    await expect(readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not write an approval whose request window closes during binding revalidation', async () => {
    const sent = await callToolWithWire(clients[0]!, 'xc_relay', {
      to: 'b', msg: request(1_000), delivery: 'mailbox',
    });
    expect(sent.result.isError).not.toBe(true);
    const original = approval.readApprovalFile;
    vi.spyOn(approval, 'readApprovalFile').mockImplementationOnce(async (...args) => {
      const read = await original(...args);
      vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
      return read;
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_window_closed', requestId: REQUEST });
    await expect(readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'pending' });
    const audit = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> => !!value && typeof value === 'object');
    expect(audit.filter((event) => event['event'] === 'tool-approval')).toHaveLength(0);
  });
});
