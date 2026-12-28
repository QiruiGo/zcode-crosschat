import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { appendMailboxLocked, createMessage, readMailbox } from '../core/mailbox.js';
import { createToolRequest, readToolRequest, toolRequestFingerprint, updateToolRequest, type ToolRequestLedger } from '../core/toolledger.js';
import { approvalsFile, engineLogFile, toolRequestFile } from '../core/paths.js';
import { readJsonl } from '../core/jsonl.js';
import * as approval from '../core/toolapproval.js';
import * as mailbox from '../core/mailbox.js';
import * as ledgerModule from '../core/toolledger.js';
import * as toolgate from '../core/toolgate.js';
import * as approvalDecision from '../core/approval-decision.js';

const ledgerIo = vi.hoisted(() => ({ fail: false, reads: 0, failAtRead: 0, onRead: undefined as (() => void) | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    readFile: vi.fn(async (file: unknown, options: unknown) => {
      if (String(file).replaceAll('\\', '/').endsWith('/toolrequests/req-consistency.json')) {
        ledgerIo.reads += 1;
        if (ledgerIo.fail || ledgerIo.failAtRead === ledgerIo.reads) {
          throw Object.assign(new Error('ledger io failure'), { code: 'EIO' });
        }
        ledgerIo.onRead?.();
      }
      return await (original.readFile as (path: unknown, opts: unknown) => Promise<unknown>)(file, options);
    }),
  };
});

vi.mock('../core/toolledger.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../core/toolledger.js')>();
  return { ...original, readToolRequest: vi.fn(original.readToolRequest) };
});

const NOW = 1_800_000_000_000;
const TOOL = 'mcp__fixture__consistency';
const REQUEST = 'req-consistency';
let root: string;
let stateRoot: string;
let clients: ToolClientConnection[];
let deps: { stateRoot: string; workspace: string; env: Record<string, string> };

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-review-consistency-');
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
  ledgerIo.fail = false;
  ledgerIo.reads = 0;
  ledgerIo.failAtRead = 0;
  ledgerIo.onRead = undefined;
  await Promise.all(clients.map((client) => client.close()));
  await rm(root, { recursive: true, force: true });
});

async function seed(withPendingReceipt = false): Promise<string | undefined> {
  const content = JSON.stringify({
    type: 'tool_request', requestId: REQUEST, from: 'a', to: 'b', tool: TOOL,
    args: {}, reason: 'consistency probe', approval: { required: true, ttlMs: 10_000 },
  });
  const message = createMessage('a', 'b', content, { deliveryClaimedAt: NOW });
  await appendMailboxLocked(stateRoot, 'default', 'b', message);
  let receiptId: string | undefined;
  if (withPendingReceipt) {
    const receipt = createMessage('engine', 'a', JSON.stringify({
      type: 'tool_result', requestId: REQUEST, from: 'b', tool: TOOL, status: 'refused', reason: 'approval missing', ts: NOW,
    }), { deliveryClaimedAt: NOW });
    await appendMailboxLocked(stateRoot, 'default', 'a', receipt);
    receiptId = receipt.id;
  }
  await createToolRequest(stateRoot, {
    requestId: REQUEST, from: 'a', to: 'b', tool: TOOL, reason: 'consistency probe',
    requestMessageId: message.id, requestFingerprint: toolRequestFingerprint(content),
    ttlMs: 10_000, maxResultChars: 1_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 10_000,
    ...(receiptId !== undefined ? { gateReceiptPendingMessageId: receiptId } : {}),
  });
  return receiptId;
}

async function successAudits(): Promise<Array<Record<string, unknown>>> {
  const events = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> => !!value && typeof value === 'object');
  return events.filter((event) => event['event'] === 'tool-approval');
}

async function assertApprovalEvidence(beforeApproval: string | undefined, expected: {
  approval?: Record<string, unknown>;
  ledgerState: string;
  decidedAt?: number;
  receipts: number;
  audits: number;
}): Promise<void> {
  const currentApproval = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8').catch(() => undefined);
  expect(currentApproval).toBe(beforeApproval);
  if (expected.approval !== undefined) expect(JSON.parse(currentApproval!)).toMatchObject(expected.approval);
  expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({
    state: expected.ledgerState,
    ...(expected.decidedAt !== undefined ? { decidedAt: expected.decidedAt } : {}),
  });
  expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(expected.receipts);
  expect(await successAudits()).toHaveLength(expected.audits);
}

describe('approval operation recovery', () => {
  it('closes an expired pending request before deny writes any artifact', async () => {
    await seed();
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    vi.mocked(Date.now).mockReturnValue(NOW + 10_001);
    const args = { action: 'deny' as const, axis: 'approval' as const, id: REQUEST };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await callToolWithWire(clients[2]!, 'xc_review', args);
      expect(response.result.isError).toBe(true);
      expect(toolPayload(response.result)).toMatchObject({ error: 'approval_window_closed' });
      await expect(readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
      expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
      expect(await successAudits()).toEqual([]);
    }
  });

  it('does not finish a pre-expiry deny half commit after the request window closes', async () => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    const args = { action: 'deny' as const, axis: 'approval' as const, id: REQUEST };
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', args);
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const beforeFile = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    vi.mocked(Date.now).mockReturnValue(NOW + 10_001);

    const retry = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(retry.result.isError).toBe(true);
    expect(toolPayload(retry.result)).toMatchObject({ error: 'approval_window_closed' });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeFile);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });
  it('preserves committed pending notification disclosure when deny replay crosses the request deadline', async () => {
    await seed();
    const args = { action: 'deny' as const, axis: 'approval' as const, id: REQUEST, note: 'pending denial' };
    vi.spyOn(mailbox, 'appendMailboxLocked').mockRejectedValueOnce(new Error('receipt storage unavailable'));
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(toolPayload(first.result)).toMatchObject({
      error: 'approval_notification_pending', decisionCommitted: true, notificationPending: true, ledgerState: 'denied',
    });
    const beforeFile = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...readArgs) => {
      approvalReads += 1;
      const result = await originalRead(...readArgs);
      if (approvalReads === 2) vi.mocked(Date.now).mockReturnValue(NOW + 10_001);
      return result;
    });
    vi.mocked(Date.now).mockReturnValue(NOW + 9_999);

    const replay = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(replay.result.isError).toBe(true);
    expect(toolPayload(replay.result)).toMatchObject({
      error: 'approval_notification_pending', decisionCommitted: true, notificationPending: true,
    });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeFile);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it('closes deny half-commit recovery when final file verification crosses the request deadline', async () => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    const args = { action: 'deny' as const, axis: 'approval' as const, id: REQUEST };
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', args);
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const beforeFile = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...readArgs) => {
      approvalReads += 1;
      const result = await originalRead(...readArgs);
      if (approvalReads === 2) vi.mocked(Date.now).mockReturnValue(NOW + 10_001);
      return result;
    });
    vi.mocked(Date.now).mockReturnValue(NOW + 9_999);

    const retry = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(retry.result.isError).toBe(true);
    expect(toolPayload(retry.result)).toMatchObject({ error: 'approval_window_closed' });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeFile);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it.each(['approve', 'deny'] as const)('does not duplicate the receipt when the same %s operation repeats', async (action) => {
    await seed();
    const args = { action, axis: 'approval' as const, id: REQUEST, note: 'same operation' };
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(first.result.isError, JSON.stringify(toolPayload(first.result))).not.toBe(true);
    const firstId = toolPayload(first.result)['receiptMessageId'];
    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    const repeated = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(repeated.result.isError, JSON.stringify(toolPayload(repeated.result))).not.toBe(true);
    expect(toolPayload(repeated.result)['receiptMessageId']).toBe(firstId);
    const receipts = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.id).toBe(firstId);
    expect(await successAudits()).toHaveLength(1);
  });

  it('recovers a clamped explicit TTL with the same original argument after a half commit', async () => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 20_000, note: 'clamped' };
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', args);
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    expect(JSON.parse(before)).toMatchObject({ decidedAt: NOW, expiresAt: NOW + 10_000 });
    vi.mocked(Date.now).mockReturnValue(NOW + 500);

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({ expiresAt: NOW + 10_000 });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(before);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it('repeats a successful clamped approval with the same original TTL without conflict', async () => {
    await seed();
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 20_000 };
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(first.result.isError, JSON.stringify(toolPayload(first.result))).not.toBe(true);
    const receiptId = toolPayload(first.result)['receiptMessageId'];
    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    const repeated = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(repeated.result.isError, JSON.stringify(toolPayload(repeated.result))).not.toBe(true);
    expect(toolPayload(repeated.result)).toMatchObject({ expiresAt: NOW + 10_000, receiptMessageId: receiptId });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it('rekeys an uncommitted approval when the file track changes its decision but keeps old IDs', async () => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    const approveArgs = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 5_000, note: 'same note' };
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', approveArgs);
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const file = JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')) as Record<string, unknown>;
    expect(file['reviewOperationId']).toEqual(expect.any(String));
    expect(file['reviewOperationBinding']).toEqual(expect.any(String));
    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    await writeFile(approvalsFile(stateRoot, REQUEST), JSON.stringify({
      ...file, decision: 'denied', decidedAt: NOW + 500, expiresAt: NOW + 500,
    }));

    const denied = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'deny', axis: 'approval', id: REQUEST, note: 'same note',
    });
    expect(denied.result.isError, JSON.stringify(toolPayload(denied.result))).not.toBe(true);
    expect(toolPayload(denied.result)['receiptMessageId']).not.toBe(file['reviewReceiptMessageId']);
    const current = JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')) as Record<string, unknown>;
    expect(current).toMatchObject({ decision: 'denied', decidedAt: NOW + 500, expiresAt: NOW + 500 });
    expect(current['reviewOperationId']).not.toBe(file['reviewOperationId']);
    expect(current['reviewReceiptMessageId']).not.toBe(file['reviewReceiptMessageId']);
    expect(current['reviewOperationBinding']).not.toBe(file['reviewOperationBinding']);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({
      state: 'denied', decidedAt: NOW + 500, reviewOperation: { receiptConfirmed: true, decision: 'denied' },
    });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it('restores a confirmed historical denial after the gate migrated the ledger to approved', async () => {
    await seed();
    const deniedArgs = { action: 'deny' as const, axis: 'approval' as const, id: REQUEST, note: 'historical denial' };
    const first = await callToolWithWire(clients[2]!, 'xc_review', deniedArgs);
    expect(first.result.isError, JSON.stringify(toolPayload(first.result))).not.toBe(true);
    const deniedFile = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const operationId = (await readToolRequest(stateRoot, REQUEST))?.reviewOperation?.operationId;
    expect(operationId).toEqual(expect.any(String));

    vi.mocked(Date.now).mockReturnValue(NOW + 100);
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW + 100,
      expiresAt: NOW + 5_000, tool: TOOL,
    });
    const gated = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(gated.result.isError).not.toBe(true);
    expect(toolPayload(gated.result)['toolRequests']).toMatchObject({ gatedPassed: 1, gatedRefused: 0 });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({
      state: 'approved', decidedAt: NOW + 100, reviewOperation: { operationId, decision: 'denied', receiptConfirmed: true },
    });

    await writeFile(approvalsFile(stateRoot, REQUEST), deniedFile);
    vi.mocked(Date.now).mockReturnValue(NOW + 200);
    const restored = await callToolWithWire(clients[2]!, 'xc_review', deniedArgs);
    expect(restored.result.isError, JSON.stringify(toolPayload(restored.result))).not.toBe(true);
    expect(toolPayload(restored.result)).toMatchObject({ decision: 'denied', ledgerState: 'denied' });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(deniedFile);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({
      state: 'denied', decidedAt: NOW, decidedBy: 'c', reviewOperation: { operationId, decision: 'denied', receiptConfirmed: true },
    });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it.each(['first-read', 'plan-read', 'final-verify', 'commit-read'] as const)('reports ledger migration pending when historical denial replay closes at %s', async (stage) => {
    await seed();
    const deniedArgs = { action: 'deny' as const, axis: 'approval' as const, id: REQUEST, note: 'historical denial' };
    const first = await callToolWithWire(clients[2]!, 'xc_review', deniedArgs);
    expect(first.result.isError, JSON.stringify(toolPayload(first.result))).not.toBe(true);
    const deniedFile = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const operationId = (await readToolRequest(stateRoot, REQUEST))?.reviewOperation?.operationId;

    vi.mocked(Date.now).mockReturnValue(NOW + 100);
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW + 100,
      expiresAt: NOW + 5_000, tool: TOOL,
    });
    const gated = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(toolPayload(gated.result)['toolRequests']).toMatchObject({ gatedPassed: 1 });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({
      state: 'approved', reviewOperation: { operationId, decision: 'denied', receiptConfirmed: true },
    });
    await writeFile(approvalsFile(stateRoot, REQUEST), deniedFile);
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const receiptsBefore = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result').length;
    const auditsBefore = (await successAudits()).length;

    if (stage === 'final-verify') {
      const originalPlan = approvalDecision.planApprovalDecision;
      vi.spyOn(approvalDecision, 'planApprovalDecision').mockImplementation((input) => {
        const result = originalPlan(input);
        vi.mocked(Date.now).mockReturnValue(NOW + 10_001);
        return result;
      });
    } else {
      const originalRead = approval.readApprovalFile;
      let approvalReads = 0;
      vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...readArgs) => {
        approvalReads += 1;
        const result = await originalRead(...readArgs);
        if (stage === 'first-read' && approvalReads === 1) vi.mocked(Date.now).mockReturnValue(NOW + 10_001);
        if (stage === 'plan-read' && approvalReads === 2) vi.mocked(Date.now).mockReturnValue(NOW + 10_001);
        if (stage === 'commit-read' && approvalReads === 2) {
          ledgerIo.reads = 0;
          ledgerIo.onRead = () => vi.mocked(Date.now).mockReturnValue(NOW + 10_001);
        }
        return result;
      });
    }
    vi.mocked(Date.now).mockReturnValue(NOW + 9_999);

    const replay = await callToolWithWire(clients[2]!, 'xc_review', deniedArgs);
    expect(replay.result.isError).toBe(true);
    expect(toolPayload(replay.result)).toMatchObject({ error: 'approval_window_closed', ledgerPendingRecovery: true });
    expect(toolPayload(replay.result)).not.toHaveProperty('decisionCommitted');
    expect(toolPayload(replay.result)).not.toHaveProperty('notificationPending');
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(deniedFile);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(receiptsBefore);
    expect(await successAudits()).toHaveLength(auditsBefore);
  });

  it('keeps legacy approvals without operation identities recoverable', async () => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW + 5_000, tool: TOOL, note: 'legacy',
    });
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, note: 'legacy',
    });
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', decidedAt: NOW });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it('rekeys a committed approval when the file track changes its decision but keeps old IDs', async () => {
    await seed();
    const approved = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 5_000, note: 'approve',
    });
    expect(approved.result.isError).not.toBe(true);
    const oldReceiptId = toolPayload(approved.result)['receiptMessageId'];
    const file = JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')) as Record<string, unknown>;
    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    await writeFile(approvalsFile(stateRoot, REQUEST), JSON.stringify({
      ...file, decision: 'denied', decidedAt: NOW + 500, expiresAt: NOW + 500, note: 'deny',
    }));

    const denied = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'deny', axis: 'approval', id: REQUEST, note: 'deny',
    });
    expect(denied.result.isError, JSON.stringify(toolPayload(denied.result))).not.toBe(true);
    expect(toolPayload(denied.result)['receiptMessageId']).not.toBe(oldReceiptId);
    const current = JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')) as Record<string, unknown>;
    expect(current).toMatchObject({ decision: 'denied', decidedAt: NOW + 500, note: 'deny' });
    expect(current['reviewOperationId']).not.toBe(file['reviewOperationId']);
    expect(current['reviewReceiptMessageId']).not.toBe(oldReceiptId);
    expect(current['reviewOperationBinding']).not.toBe(file['reviewOperationBinding']);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({
      state: 'denied', decidedAt: NOW + 500, reviewOperation: { receiptConfirmed: true, decision: 'denied' },
    });
    const receipts = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result');
    expect(receipts).toHaveLength(2);
    expect(JSON.parse(receipts[1]!.content)).toMatchObject({ decision: 'denied', decidedAt: NOW + 500 });
    expect(await successAudits()).toHaveLength(2);
  });

  it('converts a receipt confirmation write rejection into recoverable notification pending', async () => {
    await seed();
    const originalCommit = ledgerModule.commitToolRequest;
    let calls = 0;
    vi.spyOn(ledgerModule, 'commitToolRequest').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('confirmation write failed'), { code: 'EIO' });
      return await originalCommit(...args);
    });
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 5_000 };
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(first.result.isError).toBe(true);
    expect(toolPayload(first.result)).toMatchObject({
      error: 'approval_notification_pending', decisionCommitted: true, notificationPending: true,
      receiptMessageId: expect.any(String), ledgerState: 'approved',
    });
    const receiptId = toolPayload(first.result)['receiptMessageId'];
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ reviewOperation: { receiptConfirmed: false } });
    expect(await successAudits()).toEqual([]);

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(toolPayload(recovered.result)['receiptMessageId']).toBe(receiptId);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it('keeps the committed ledger identity when file metadata changes', async () => {
    await seed();
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 5_000 };
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    const firstId = toolPayload(first.result)['receiptMessageId'];
    const file = JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')) as Record<string, unknown>;
    await writeFile(approvalsFile(stateRoot, REQUEST), JSON.stringify({
      ...file,
      reviewOperationId: '11111111-1111-4111-8111-111111111111',
      reviewReceiptMessageId: '22222222-2222-4222-8222-222222222222',
    }));
    const repeated = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(repeated.result.isError, JSON.stringify(toolPayload(repeated.result))).not.toBe(true);
    expect(toolPayload(repeated.result)['receiptMessageId']).toBe(firstId);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it.each(['before', 'after'] as const)('discloses a committed decision and recovers a receipt failure %s landing', async (failurePoint) => {
    await seed();
    const originalAppend = mailbox.appendMailboxLocked;
    let fail = true;
    vi.spyOn(mailbox, 'appendMailboxLocked').mockImplementation(async (...args) => {
      if (fail && failurePoint === 'after') await originalAppend(...args);
      if (fail) {
        fail = false;
        throw new Error('receipt storage unavailable');
      }
      return await originalAppend(...args);
    });
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 5_000 };
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(first.result.isError).toBe(true);
    expect(toolPayload(first.result)).toMatchObject({ error: 'approval_notification_pending', decisionCommitted: true, notificationPending: true, ledgerState: 'approved' });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', reviewOperation: { receiptConfirmed: false } });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result'))
      .toHaveLength(failurePoint === 'after' ? 1 : 0);
    expect(await successAudits()).toEqual([]);

    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    const recovered = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', reviewOperation: { receiptConfirmed: true } });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it('confirms an already landed legacy approval receipt without expiresAt without duplicating it', async () => {
    await seed();
    const originalAppend = mailbox.appendMailboxLocked;
    vi.spyOn(mailbox, 'appendMailboxLocked').mockImplementationOnce(async (...args) => {
      const receipt = args[3];
      const frame = JSON.parse(receipt.content) as Record<string, unknown>;
      delete frame['expiresAt'];
      await originalAppend(args[0], args[1], args[2], { ...receipt, content: JSON.stringify(frame) });
      throw new Error('confirmation interrupted');
    });
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 5_000 };
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(toolPayload(first.result)).toMatchObject({ error: 'approval_notification_pending', decisionCommitted: true });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ reviewOperation: { receiptConfirmed: true } });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it('reports the committed ledger state when receipt confirmation conflicts', async () => {
    await seed();
    const originalCommit = ledgerModule.commitToolRequest;
    let calls = 0;
    vi.spyOn(ledgerModule, 'commitToolRequest').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) {
        const current = await readToolRequest(stateRoot, REQUEST);
        return { status: 'conflict', ledger: current! };
      }
      return await originalCommit(...args);
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 5_000,
    });
    expect(toolPayload(response.result)).toMatchObject({
      error: 'approval_notification_pending', decisionCommitted: true, ledgerState: 'approved',
    });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(1);
    expect(await successAudits()).toEqual([]);
  });

  it('does not resend a successful approval notification after the original window closed', async () => {
    await seed();
    vi.spyOn(mailbox, 'appendMailboxLocked').mockRejectedValueOnce(new Error('receipt storage unavailable'));
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 1_000, note: 'original' };
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(toolPayload(first.result)).toMatchObject({ error: 'approval_notification_pending', ledgerState: 'approved' });
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({
      ...ledger, state: 'executed', resultMessageId: 'executor-result', decidedAt: NOW + 100,
      decidedBy: 'b', decisionSource: 'executor',
    }));
    vi.mocked(Date.now).mockReturnValue(NOW + 2_000);

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(recovered.result.isError).toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({
      error: 'request_already_finalized', ledgerState: 'executed',
      decisionCommitted: true, notificationPending: true,
    });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({
      state: 'executed', resultMessageId: 'executor-result', reviewOperation: { receiptConfirmed: false },
    });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it('does not advise retry when a finalized request approval file no longer matches the pending receipt', async () => {
    await seed();
    vi.spyOn(mailbox, 'appendMailboxLocked').mockRejectedValueOnce(new Error('receipt storage unavailable'));
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 5_000 };
    await callToolWithWire(clients[2]!, 'xc_review', args);
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, state: 'error', resultMessageId: 'executor-error' }));
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'denied', approvedBy: 'c', decidedAt: NOW, expiresAt: NOW, tool: TOOL,
    });

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(recovered.result.isError).toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({
      error: 'request_already_finalized', ledgerState: 'error', decisionCommitted: true, notificationPending: true,
    });
    expect(JSON.stringify(toolPayload(recovered.result))).not.toContain('retry the same decision');
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it('authorizes a short tool-track approval at the gate without replaying review TTL policy', async () => {
    await seed();
    const approved = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 5_000,
    });
    expect(approved.result.isError, JSON.stringify(toolPayload(approved.result))).not.toBe(true);
    const gated = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(gated.result.isError).not.toBe(true);
    expect(toolPayload(gated.result)['toolRequests']).toMatchObject({ gatedPassed: 1, gatedRefused: 0 });
  });

  it('lets a valid file-track approver replace the ledger decision at the gate', async () => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'guest', decidedAt: NOW,
      expiresAt: NOW + 5_000, tool: TOOL,
    });
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({
      ...ledger, state: 'approved', decidedAt: NOW, decidedBy: 'c', decisionSource: 'review',
    }));
    const gated = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(gated.result.isError).not.toBe(true);
    expect(toolPayload(gated.result)['toolRequests']).toMatchObject({ gatedPassed: 1, gatedRefused: 0 });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', decidedBy: 'c' });
  });

  it('reports an unrecoverable closed window when the receipt mailbox read crosses expiry', async () => {
    await seed();
    const originalRead = mailbox.readMailbox;
    vi.spyOn(mailbox, 'readMailbox').mockImplementation(async (...args) => {
      const result = await originalRead(...args);
      if ((await readToolRequest(stateRoot, REQUEST))?.state === 'approved') {
        vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
      }
      return result;
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000,
    });
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({
      error: 'approval_window_closed', decisionCommitted: true, notificationPending: true,
    });
    expect(String(toolPayload(response.result)['message'])).not.toContain('retry the same decision');
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', reviewOperation: { receiptConfirmed: false } });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it('reports a closed approval window when receipt mailbox reading crosses expiry and fails', async () => {
    await seed();
    const originalRead = mailbox.readMailbox;
    let failed = false;
    vi.spyOn(mailbox, 'readMailbox').mockImplementation(async (...args) => {
      if (!failed && (await readToolRequest(stateRoot, REQUEST))?.state === 'approved') {
        failed = true;
        vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
        throw Object.assign(new Error('mailbox read failed'), { code: 'EIO' });
      }
      return await originalRead(...args);
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000,
    });
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({
      error: 'approval_window_closed', decisionCommitted: true, notificationPending: true,
    });
    expect(String(toolPayload(response.result)['message'])).not.toContain('retry the same decision');
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', reviewOperation: { receiptConfirmed: false } });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it('discloses committed pending notification when recovery happens after the approval window closed', async () => {
    await seed();
    vi.spyOn(mailbox, 'appendMailboxLocked').mockRejectedValueOnce(new Error('receipt storage unavailable'));
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 1_000 };
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(toolPayload(first.result)).toMatchObject({ error: 'approval_notification_pending', decisionCommitted: true });
    vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
    const recovered = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(recovered.result.isError).toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({
      error: 'approval_notification_pending', decisionCommitted: true, notificationPending: true,
    });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it('does not report a file write when reusing an existing approval and the ledger read fails', async () => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW + 5_000, tool: TOOL, note: 'same note',
    });
    const beforeFile = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const write = vi.spyOn(approval, 'writeApprovalFile');
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...args) => {
      approvalReads += 1;
      const result = await originalRead(...args);
      if (approvalReads === 2) {
        ledgerIo.reads = 0;
        ledgerIo.failAtRead = 1;
      }
      return result;
    });
    let response: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      response = await callToolWithWire(clients[2]!, 'xc_review', {
        action: 'approve', axis: 'approval', id: REQUEST, note: 'same note',
      });
    } finally {
      ledgerIo.fail = false;
      ledgerIo.failAtRead = 0;
    }
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_half_committed', ledgerPendingRecovery: true });
    expect(toolPayload(response.result)).not.toHaveProperty('approvalFileWritten');
    expect(write).not.toHaveBeenCalled();
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeFile);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it('does not claim the current call wrote an existing file when post-write verification fails', async () => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW + 5_000, tool: TOOL,
    });
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...args) => {
      approvalReads += 1;
      if (approvalReads === 3) return { status: 'unreadable', reason: 'approval file unreadable' };
      return await originalRead(...args);
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_file_conflict' });
    expect(toolPayload(response.result)).not.toHaveProperty('approvalFileWritten');
  });

  it('does not report a file write when an existing approval closes during final verification', async () => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW + 1_000, tool: TOOL,
    });
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...args) => {
      approvalReads += 1;
      if (approvalReads === 3) vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
      return await originalRead(...args);
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000,
    });
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_window_closed', ledgerPendingRecovery: true });
    expect(toolPayload(response.result)).not.toHaveProperty('approvalFileWritten');
  });

  it('rechecks approval expiry after the final file verification and does not send a success receipt', async () => {
    await seed();
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...args) => {
      approvalReads += 1;
      if (approvalReads === 3) vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
      return await originalRead(...args);
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000,
    });
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_window_closed', approvalFileWritten: true, ledgerPendingRecovery: true });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'pending' });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it('discloses the written file when post-write verification is unreadable', async () => {
    await seed();
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...args) => {
      approvalReads += 1;
      if (approvalReads === 3) return { status: 'unreadable', reason: 'approval file unreadable' };
      return await originalRead(...args);
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000,
    });
    expect(toolPayload(response.result)).toMatchObject({
      error: 'approval_file_conflict', approvalFileWritten: true, ledgerPendingRecovery: true,
    });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'pending' });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it.each([false, true] as const)('stops deny before ledger mutation when the commit read crosses the deadline (existingFile=%s)', async (existingFile) => {
    await seed();
    const args = { action: 'deny' as const, axis: 'approval' as const, id: REQUEST, note: 'same note' };
    if (existingFile) {
      await approval.writeApprovalFile(stateRoot, {
        requestId: REQUEST, decision: 'denied', approvedBy: 'c', decidedAt: NOW,
        expiresAt: NOW, tool: TOOL, note: 'same note',
      });
    }
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const beforeFile = existingFile ? await readFile(approvalsFile(stateRoot, REQUEST), 'utf8') : undefined;
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...readArgs) => {
      approvalReads += 1;
      const result = await originalRead(...readArgs);
      if (approvalReads === (existingFile ? 2 : 3)) {
        ledgerIo.reads = 0;
        ledgerIo.onRead = () => vi.mocked(Date.now).mockReturnValue(NOW + 10_001);
      }
      return result;
    });
    vi.mocked(Date.now).mockReturnValue(NOW + 9_999);

    const response = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(ledgerIo.reads).toBeGreaterThanOrEqual(1);
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_window_closed' });
    if (existingFile) expect(toolPayload(response.result)).not.toHaveProperty('approvalFileWritten');
    else expect(toolPayload(response.result)).toHaveProperty('approvalFileWritten', true);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    if (existingFile) expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeFile);
    else expect(JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8'))).toMatchObject({ decision: 'denied' });
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it('preserves confirmed approval facts when the second file read crosses the approval deadline', async () => {
    await seed();
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 1_000, note: 'confirmed replay' };
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(first.result.isError, JSON.stringify(toolPayload(first.result))).not.toBe(true);
    const beforeFile = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const receiptsBefore = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result').length;
    const auditsBefore = (await successAudits()).length;
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...readArgs) => {
      approvalReads += 1;
      const result = await originalRead(...readArgs);
      if (approvalReads === 2) vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
      return result;
    });
    vi.mocked(Date.now).mockReturnValue(NOW + 500);

    const replay = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(replay.result.isError).toBe(true);
    expect(toolPayload(replay.result)).toMatchObject({ error: 'approval_window_closed', decisionCommitted: true });
    expect(toolPayload(replay.result)).not.toHaveProperty('notificationPending');
    expect(toolPayload(replay.result)).not.toHaveProperty('ledgerPendingRecovery');
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeFile);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(receiptsBefore);
    expect(await successAudits()).toHaveLength(auditsBefore);
  });

  it('preserves pending denial facts when the first file read crosses the request deadline', async () => {
    await seed();
    const args = { action: 'deny' as const, axis: 'approval' as const, id: REQUEST, note: 'pending replay' };
    vi.spyOn(mailbox, 'appendMailboxLocked').mockRejectedValueOnce(new Error('receipt storage unavailable'));
    const first = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(toolPayload(first.result)).toMatchObject({ error: 'approval_notification_pending', decisionCommitted: true, notificationPending: true });
    const beforeFile = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...readArgs) => {
      approvalReads += 1;
      const result = await originalRead(...readArgs);
      if (approvalReads === 1) vi.mocked(Date.now).mockReturnValue(NOW + 10_001);
      return result;
    });
    vi.mocked(Date.now).mockReturnValue(NOW + 9_999);

    const replay = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(replay.result.isError).toBe(true);
    expect(toolPayload(replay.result)).toMatchObject({
      error: 'approval_notification_pending', decisionCommitted: true, notificationPending: true,
    });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeFile);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });

  it.each([
    { confirmed: true, stage: 'file' as const },
    { confirmed: true, stage: 'commit' as const },
    { confirmed: false, stage: 'file' as const },
    { confirmed: false, stage: 'commit' as const },
  ])('reports replay closure accurately when confirmed=$confirmed and crossing occurs at $stage', async ({ confirmed, stage }) => {
    await seed();
    const args = { action: 'approve' as const, axis: 'approval' as const, id: REQUEST, ttlMs: 1_000, note: 'replay' };
    if (confirmed) {
      const first = await callToolWithWire(clients[2]!, 'xc_review', args);
      expect(first.result.isError, JSON.stringify(toolPayload(first.result))).not.toBe(true);
    } else {
      vi.spyOn(mailbox, 'appendMailboxLocked').mockRejectedValueOnce(new Error('receipt storage unavailable'));
      const first = await callToolWithWire(clients[2]!, 'xc_review', args);
      expect(toolPayload(first.result)).toMatchObject({ error: 'approval_notification_pending', decisionCommitted: true });
    }
    const beforeFile = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const receiptsBefore = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result').length;
    const auditsBefore = (await successAudits()).length;
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...readArgs) => {
      approvalReads += 1;
      const result = await originalRead(...readArgs);
      if (approvalReads === 3) {
        if (stage === 'file') vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
        else {
          ledgerIo.reads = 0;
          ledgerIo.onRead = () => vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
        }
      }
      return result;
    });
    vi.mocked(Date.now).mockReturnValue(NOW + 500);

    const replay = await callToolWithWire(clients[2]!, 'xc_review', args);
    expect(replay.result.isError).toBe(true);
    expect(toolPayload(replay.result)).toMatchObject({ error: 'approval_window_closed', decisionCommitted: true });
    expect(toolPayload(replay.result)).not.toHaveProperty('ledgerPendingRecovery');
    if (confirmed) expect(toolPayload(replay.result)).not.toHaveProperty('notificationPending');
    else expect(toolPayload(replay.result)).toHaveProperty('notificationPending', true);
    expect(String(toolPayload(replay.result)['message'])).not.toContain('retry the same decision');
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeFile);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(receiptsBefore);
    expect(await successAudits()).toHaveLength(auditsBefore);
  });

  it('keeps the ledger unchanged when its commit read crosses the approval deadline', async () => {
    await seed();
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const originalRead = approval.readApprovalFile;
    let approvalReads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...args) => {
      approvalReads += 1;
      const result = await originalRead(...args);
      if (approvalReads === 3) {
        ledgerIo.reads = 0;
        ledgerIo.onRead = () => vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
      }
      return result;
    });
    const response = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000,
    });
    expect(ledgerIo.reads).toBeGreaterThanOrEqual(1);
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_window_closed', approvalFileWritten: true });
    expect(toolPayload(response.result)).not.toHaveProperty('decisionCommitted');
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result')).toHaveLength(0);
    expect(await successAudits()).toEqual([]);
  });
});

describe('approval decision matrix', () => {
  it.each([
    { marker: false, state: 'pending' },
    { marker: false, state: 'approved' },
    { marker: false, state: 'refused' },
    { marker: true, state: 'approved' },
  ] as const)('preserves the original window for $state recovery (marker=$marker)', async ({ marker, state }) => {
    await seed();
    const original = {
      requestId: REQUEST, decision: 'approved' as const, approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW + 1_000, tool: TOOL, note: 'original',
      ...(marker ? { reviewOperation: 'xc_review-v1' as const } : {}),
    };
    await approval.writeApprovalFile(stateRoot, original);
    if (state !== 'pending') {
      await updateToolRequest(stateRoot, REQUEST, (ledger) => ({
        ...ledger, state, decidedAt: NOW, decidedBy: 'c', decisionSource: state === 'refused' ? 'gate' : 'review',
      }));
    }
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const write = vi.spyOn(approval, 'writeApprovalFile');
    vi.mocked(Date.now).mockReturnValue(NOW + 500);

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, note: 'original', ...(marker ? { ttlMs: 1_000 } : {}),
    });
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({ expiresAt: NOW + 1_000 });
    expect(write).not.toHaveBeenCalled();
    await assertApprovalEvidence(before, { approval: original, ledgerState: 'approved', decidedAt: NOW, receipts: 1, audits: 1 });
  });

  it('recovers an old file after the gate migrated it to approved without reopening its window', async () => {
    await seed();
    const original = {
      requestId: REQUEST, decision: 'approved' as const, approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW + 1_000, tool: TOOL, note: 'original',
    };
    await approval.writeApprovalFile(stateRoot, original);
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    const gated = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(toolPayload(gated.result)['toolRequests']).toMatchObject({ gatedPassed: 1 });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', decidedAt: NOW, decidedBy: 'c' });
    const write = vi.spyOn(approval, 'writeApprovalFile');

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, note: 'original',
    });
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(write).not.toHaveBeenCalled();
    await assertApprovalEvidence(before, { approval: original, ledgerState: 'approved', decidedAt: NOW, receipts: 1, audits: 1 });
  });

  it.each([
    { marker: false, state: 'pending' },
    { marker: false, state: 'denied' },
    { marker: true, state: 'denied' },
    { marker: false, state: 'refused' },
  ] as const)('recovers the original denial for $state (marker=$marker)', async ({ marker, state }) => {
    await seed();
    const original = {
      requestId: REQUEST, decision: 'denied' as const, approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW, tool: TOOL, note: 'original',
      ...(marker ? { reviewOperation: 'xc_review-v1' as const } : {}),
    };
    await approval.writeApprovalFile(stateRoot, original);
    if (state !== 'pending') {
      await updateToolRequest(stateRoot, REQUEST, (ledger) => ({
        ...ledger, state, decidedAt: NOW, decidedBy: 'c', decisionSource: state === 'refused' ? 'gate' : 'review',
      }));
    }
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const write = vi.spyOn(approval, 'writeApprovalFile');
    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'deny', axis: 'approval', id: REQUEST, note: 'original',
    });
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(write).not.toHaveBeenCalled();
    await assertApprovalEvidence(before, { approval: original, ledgerState: 'denied', decidedAt: NOW, receipts: 1, audits: 1 });
  });

  it.each(['approved', 'denied', 'refused'] as const)('keeps a closed original approval closed after gate migration (%s)', async (state) => {
    await seed();
    const original = {
      requestId: REQUEST, decision: 'approved' as const, approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW, tool: TOOL,
    };
    await approval.writeApprovalFile(stateRoot, original);
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({
      ...ledger, state, decidedAt: NOW, decidedBy: 'c', decisionSource: state === 'refused' ? 'gate' : 'review',
    }));
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const write = vi.spyOn(approval, 'writeApprovalFile');

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(recovered.result.isError).toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({ error: 'approval_window_closed' });
    expect(write).not.toHaveBeenCalled();
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    await assertApprovalEvidence(before, { ledgerState: state, decidedAt: NOW, receipts: 0, audits: 0 });
  });

  it.each([
    { ttlMs: 1_000, error: undefined },
    { ttlMs: 2_000, error: 'approval_decision_conflict' },
    { ttlMs: 20_000, error: 'approval_decision_conflict' },
  ])('keeps explicit short-window conflict semantics ($ttlMs)', async ({ ttlMs, error }) => {
    await seed();
    const original = {
      requestId: REQUEST, decision: 'approved' as const, approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW + 1_000, tool: TOOL, note: 'original', reviewOperation: 'xc_review-v1' as const,
    };
    await approval.writeApprovalFile(stateRoot, original);
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const write = vi.spyOn(approval, 'writeApprovalFile');
    vi.mocked(Date.now).mockReturnValue(NOW + 500);

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, note: 'original', ttlMs,
    });
    if (error === undefined) {
      expect(recovered.result.isError).not.toBe(true);
      await assertApprovalEvidence(before, { ledgerState: 'approved', decidedAt: NOW, receipts: 1, audits: 1 });
    } else {
      expect(toolPayload(recovered.result)).toMatchObject({ error });
      expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
      await assertApprovalEvidence(before, { ledgerState: 'pending', receipts: 0, audits: 0 });
    }
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['approve', 'deny'] as const)('replaces a different legacy file-track %s decision with explicit new evidence', async (action) => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: action === 'approve' ? 'denied' : 'approved', approvedBy: 'c',
      decidedAt: NOW, expiresAt: action === 'approve' ? NOW : NOW + 5_000, tool: TOOL,
    });
    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    const response = await callToolWithWire(clients[2]!, 'xc_review', { action, axis: 'approval', id: REQUEST });
    expect(response.result.isError, JSON.stringify(toolPayload(response.result))).not.toBe(true);
    const text = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    expect(JSON.parse(text)).toMatchObject({ decision: action === 'approve' ? 'approved' : 'denied', decidedAt: NOW + 500, reviewOperation: 'xc_review-v1' });
    await assertApprovalEvidence(text, { ledgerState: action === 'approve' ? 'approved' : 'denied', decidedAt: NOW + 500, receipts: 1, audits: 1 });
  });

  it('conflicts on ambiguous legacy review provenance instead of silently renewing it', async () => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW + 5_000, tool: TOOL,
    });
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({
      ...ledger, state: 'approved', decidedAt: NOW + 1, decidedBy: 'c', decisionSource: 'review',
    }));
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const response = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(toolPayload(response.result)).toMatchObject({ error: 'approval_decision_conflict' });
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    await assertApprovalEvidence(before, { ledgerState: 'approved', decidedAt: NOW + 1, receipts: 0, audits: 0 });
  });
});

describe('approval commit consistency', () => {
  it.each(['approve', 'deny'] as const)('reports a half commit and recovers the pending receipt when %s hits ledger EIO', async (action) => {
    const receiptId = await seed(true);
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    let response: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      response = await callToolWithWire(clients[2]!, 'xc_review', { action, axis: 'approval', id: REQUEST });
    } finally {
      ledgerIo.fail = false;
    }
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({
      error: 'approval_half_committed', requestId: REQUEST, approvalFileWritten: true,
      ledgerPendingRecovery: true, ledgerState: 'pending',
    });
    expect(JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8'))).toMatchObject({
      requestId: REQUEST, decision: action === 'approve' ? 'approved' : 'denied',
    });
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).some((entry) => {
      return JSON.parse(entry.content).type === 'approval_result';
    })).toBe(false);
    expect(await successAudits()).toEqual([]);
    const unreadableAudits = (await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> => !!value && typeof value === 'object'))
      .filter((event) => event['event'] === 'tool-ledger-unreadable');
    expect(unreadableAudits).toHaveLength(1);
    expect(unreadableAudits[0]).toMatchObject({ event: 'tool-ledger-unreadable', requestId: REQUEST, reason: 'read-failed' });

    const retry = await callToolWithWire(clients[2]!, 'xc_review', { action, axis: 'approval', id: REQUEST });
    expect(retry.result.isError, JSON.stringify(toolPayload(retry.result))).not.toBe(true);
    const next = await readToolRequest(stateRoot, REQUEST);
    expect(next).toMatchObject({ state: action === 'approve' ? 'approved' : 'denied' });
    expect(next?.gateReceiptPendingMessageId).toBeUndefined();
    expect(next?.gateReceiptMessageIds).toContain(receiptId);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => {
      return JSON.parse(entry.content).type === 'approval_result';
    })).toHaveLength(1);
    expect(await successAudits()).toHaveLength(1);
  });

  it('rejects an illegal ledger state before writing an approval and keeps the executor gated', async () => {
    await seed();
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const ledger = JSON.parse(beforeLedger) as Record<string, unknown>;
    ledger['state'] = 'broken';
    await writeFile(toolRequestFile(stateRoot, REQUEST), JSON.stringify(ledger), 'utf8');

    const rejected = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(rejected.result.isError).toBe(true);
    expect(toolPayload(rejected.result)).toMatchObject({ error: 'tool_request_not_found', requestId: REQUEST });
    await expect(readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(JSON.stringify(ledger));

    const gated = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(gated.result.isError).not.toBe(true);
    expect(toolPayload(gated.result)['toolRequests']).toMatchObject({ gatedRefused: 1, gatedPassed: 0 });
    expect(JSON.stringify(toolPayload(gated.result))).not.toContain('consistency probe');
    expect((await readMailbox(stateRoot, 'default', 'a')).some((entry) => {
      return JSON.parse(entry.content).type === 'approval_result';
    })).toBe(false);
  });

  it('enforces the write-time state guard when a caller bypasses ledger shape validation', async () => {
    await seed();
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const current = await readToolRequest(stateRoot, REQUEST);
    vi.mocked(readToolRequest).mockResolvedValueOnce({ ...current!, state: 'broken' as ToolRequestLedger['state'] });

    const rejected = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(rejected.result.isError).toBe(true);
    expect(toolPayload(rejected.result)).toMatchObject({ error: 'approval_state_not_allowed', ledgerState: 'broken' });
    expect(readToolRequest).toHaveBeenCalled();
    await expect(readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).some((entry) => {
      return JSON.parse(entry.content).type === 'approval_result';
    })).toBe(false);
    expect(await successAudits()).toEqual([]);
  });

  it('rejects half-commit recovery when the existing approval window exceeds the request window', async () => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW,
      expiresAt: NOW + 20_000, tool: TOOL,
    });
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const beforeApproval = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');

    const rejected = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(rejected.result.isError).toBe(true);
    expect(toolPayload(rejected.result)).toMatchObject({ error: 'approval_window_exceeds_request', requestId: REQUEST });
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(beforeApproval);
    expect((await readMailbox(stateRoot, 'default', 'a')).some((entry) => {
      return JSON.parse(entry.content).type === 'approval_result';
    })).toBe(false);
    expect(await successAudits()).toEqual([]);
  });

  it.each(['approve', 'deny'] as const)('restores the original %s decision time instead of extending its window after a half commit', async (action) => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', {
        action, axis: 'approval', id: REQUEST, ...(action === 'approve' ? { ttlMs: 1_000 } : {}),
      });
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const before = JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')) as Record<string, unknown>;
    expect(before).toMatchObject({ decision: action === 'approve' ? 'approved' : 'denied', decidedAt: NOW });

    vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action, axis: 'approval', id: REQUEST, ...(action === 'approve' ? { ttlMs: 1_000 } : {}),
    });
    if (action === 'approve') {
      expect(recovered.result.isError).toBe(true);
      expect(toolPayload(recovered.result)).toMatchObject({ error: 'approval_window_closed' });
      expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(JSON.stringify(before, null, 2));
      expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'pending' });
      expect(await successAudits()).toEqual([]);
    } else {
      expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
      expect(toolPayload(recovered.result)).toMatchObject({ decision: 'denied', ledgerState: 'denied' });
      expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'denied', decidedAt: NOW });
      expect(await successAudits()).toHaveLength(1);
    }
    expect(JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8'))).toEqual(before);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((entry) => {
      return JSON.parse(entry.content).type === 'approval_result';
    })).toHaveLength(action === 'approve' ? 0 : 1);
  });

  it('recovers an unexpired approval with its original decision time, deadline, and receipt time', async () => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', {
        action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000, note: 'original',
      });
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const halfFile = JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')) as Record<string, unknown>;
    expect(halfFile['reviewOperationId']).toEqual(expect.any(String));
    expect(halfFile['reviewReceiptMessageId']).toEqual(expect.any(String));
    vi.mocked(Date.now).mockReturnValue(NOW + 500);

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000, note: 'original',
    });
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({ expiresAt: NOW + 1_000, receiptMessageId: halfFile['reviewReceiptMessageId'] });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', decidedAt: NOW, decisionReason: 'original' });
    expect(JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8'))).toMatchObject({ decidedAt: NOW, expiresAt: NOW + 1_000 });
    const receipts = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result');
    expect(receipts).toHaveLength(1);
    expect(JSON.parse(receipts[0]!.content)).toMatchObject({ decidedAt: NOW, expiresAt: NOW + 1_000 });
  });

  it('does not reopen an expired approval after executor reading migrated the half-committed ledger', async () => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', {
        action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000, note: 'original',
      });
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');

    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    const executorRead = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(toolPayload(executorRead.result)['toolRequests']).toMatchObject({ gatedPassed: 1 });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved' });
    expect((await readToolRequest(stateRoot, REQUEST))?.gateReceiptPendingMessageId).toBeUndefined();

    vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000, note: 'original',
    });
    expect(recovered.result.isError).toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({ error: 'approval_window_closed', requestId: REQUEST });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', decidedAt: NOW });
    expect(await successAudits()).toEqual([]);
  });

  it.each(['approve', 'deny'] as const)('recovers a legacy %s file without a review operation marker', async (action) => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: action === 'approve' ? 'approved' : 'denied', approvedBy: 'c',
      decidedAt: NOW, expiresAt: action === 'approve' ? NOW + 1_000 : NOW, tool: TOOL, note: 'original',
    });
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const write = vi.spyOn(approval, 'writeApprovalFile');
    vi.mocked(Date.now).mockReturnValue(NOW + 500);

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action, axis: 'approval', id: REQUEST, ...(action === 'approve' ? { ttlMs: 1_000 } : {}), note: 'original',
    });
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({
      decision: action === 'approve' ? 'approved' : 'denied', ledgerState: action === 'approve' ? 'approved' : 'denied',
    });
    expect(write).not.toHaveBeenCalled();
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({
      state: action === 'approve' ? 'approved' : 'denied', decidedAt: NOW,
    });
    expect(await successAudits()).toHaveLength(1);
  });

  it('reports a decision conflict when an explicit approval window is omitted on retry', async () => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', {
        action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000, note: 'original',
      });
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    vi.mocked(Date.now).mockReturnValue(NOW + 500);

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, note: 'original',
    });
    expect(recovered.result.isError).toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({ error: 'approval_decision_conflict', requestId: REQUEST });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(before);
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect(await successAudits()).toEqual([]);
  });

  it('recovers the original times after executor reading migrated an unexpired approval', async () => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', {
        action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000, note: 'original',
      });
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');

    vi.mocked(Date.now).mockReturnValue(NOW + 500);
    const executorRead = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(toolPayload(executorRead.result)['toolRequests']).toMatchObject({ gatedPassed: 1 });
    const recovered = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000, note: 'original',
    });
    expect(recovered.result.isError, JSON.stringify(toolPayload(recovered.result))).not.toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({ decision: 'approved', expiresAt: NOW + 1_000 });
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(before);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'approved', decidedAt: NOW });
    const receipts = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result');
    expect(receipts).toHaveLength(1);
    expect(JSON.parse(receipts[0]!.content)).toMatchObject({ decidedAt: NOW, expiresAt: NOW + 1_000 });
  });

  it('keeps the original deadline without rewriting when an approved request repeats its approval', async () => {
    await seed();
    const first = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000, note: 'original',
    });
    expect(first.result.isError).not.toBe(true);
    const before = await readFile(approvalsFile(stateRoot, REQUEST), 'utf8');
    const write = vi.spyOn(approval, 'writeApprovalFile');
    vi.mocked(Date.now).mockReturnValue(NOW + 500);

    const repeated = await callToolWithWire(clients[2]!, 'xc_review', {
      action: 'approve', axis: 'approval', id: REQUEST, ttlMs: 1_000, note: 'original',
    });
    expect(repeated.result.isError, JSON.stringify(toolPayload(repeated.result))).not.toBe(true);
    expect(toolPayload(repeated.result)).toMatchObject({ decision: 'approved', expiresAt: NOW + 1_000 });
    expect(write).not.toHaveBeenCalled();
    expect(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).toBe(before);
  });

  it.each(['approve', 'deny'] as const)('aborts %s recovery when the approval file changes on the file track before commit', async (action) => {
    await seed();
    const originalWrite = approval.writeApprovalFile;
    vi.spyOn(approval, 'writeApprovalFile').mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      ledgerIo.fail = true;
      return file;
    });
    let half: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      half = await callToolWithWire(clients[2]!, 'xc_review', { action, axis: 'approval', id: REQUEST, note: 'original' });
    } finally {
      ledgerIo.fail = false;
    }
    expect(toolPayload(half.result)).toMatchObject({ error: 'approval_half_committed' });
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const beforeMail = (await readMailbox(stateRoot, 'default', 'a')).map((entry) => entry.id);
    const originalRecover = toolgate.recoverLandedGateReceipt;
    vi.spyOn(toolgate, 'recoverLandedGateReceipt').mockImplementationOnce(async (...args) => {
      const receiptId = await originalRecover(...args);
      const file = approvalsFile(stateRoot, REQUEST);
      const replacement = join(root, 'replacement-approval.json');
      await writeFile(replacement, JSON.stringify({
        requestId: REQUEST, decision: action === 'approve' ? 'denied' : 'approved', approvedBy: 'c',
        decidedAt: NOW, expiresAt: action === 'approve' ? NOW : NOW + 5_000, tool: TOOL,
      }), 'utf8');
      const { rename } = await import('node:fs/promises');
      await rename(replacement, file);
      return receiptId;
    });

    const recovered = await callToolWithWire(clients[2]!, 'xc_review', { action, axis: 'approval', id: REQUEST, note: 'original' });
    expect(recovered.result.isError).toBe(true);
    expect(toolPayload(recovered.result)).toMatchObject({ error: 'approval_file_conflict', requestId: REQUEST });
    expect(JSON.parse(await readFile(approvalsFile(stateRoot, REQUEST), 'utf8'))).toMatchObject({
      decision: action === 'approve' ? 'denied' : 'approved',
    });
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).map((entry) => entry.id)).toEqual(beforeMail);
    expect(await successAudits()).toEqual([]);

    const executorRead = await callToolWithWire(clients[1]!, 'xc_read', { scope: 'inbox' });
    expect(toolPayload(executorRead.result)['toolRequests']).toMatchObject({
      gatedPassed: action === 'approve' ? 0 : 1,
    });
  });

  it('aborts before writing when the pending receipt check hits a transient ledger EIO', async () => {
    const receiptId = await seed(true);
    const beforeLedger = await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8');
    const beforeMail = (await readMailbox(stateRoot, 'default', 'a')).map((entry) => entry.id);
    ledgerIo.reads = 0;
    ledgerIo.failAtRead = 2;
    let response: Awaited<ReturnType<typeof callToolWithWire>>;
    try {
      response = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    } finally {
      ledgerIo.failAtRead = 0;
    }
    expect(ledgerIo.reads).toBe(2);
    expect(response.result.isError).toBe(true);
    expect(toolPayload(response.result)).toMatchObject({
      error: 'approval_ledger_unavailable', requestId: REQUEST, approvalFileWritten: false,
    });
    await expect(readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')).toBe(beforeLedger);
    expect((await readMailbox(stateRoot, 'default', 'a')).map((entry) => entry.id)).toEqual(beforeMail);
    expect(await successAudits()).toEqual([]);
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'pending', gateReceiptPendingMessageId: receiptId });
  });

  it('marks a non-string approvalFile malformed without reading it as a canonical file', async () => {
    await seed();
    const ledger = JSON.parse(await readFile(toolRequestFile(stateRoot, REQUEST), 'utf8')) as Record<string, unknown>;
    ledger['approvalFile'] = 123;
    await writeFile(toolRequestFile(stateRoot, REQUEST), JSON.stringify(ledger), 'utf8');
    const presence = vi.spyOn(approval, 'approvalFilePresence');
    const listed = await callToolWithWire(clients[0]!, 'xc_review', { action: 'list', axis: 'approval' });
    expect(listed.result.isError).not.toBe(true);
    const row = (toolPayload(listed.result)['rows'] as Array<Record<string, unknown>>)[0];
    expect(row).toMatchObject({
      requestId: REQUEST, approvable: false, bindingReason: 'invalid_approval_path',
      approvalPathCanonical: false, approvalPathStatus: 'malformed',
    });
    expect(row).not.toHaveProperty('approvalFile');
    expect(presence).not.toHaveBeenCalled();
    const rejected = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(toolPayload(rejected.result)).toMatchObject({ error: 'invalid_approval_path', requestId: REQUEST });
    await expect(readFile(approvalsFile(stateRoot, REQUEST), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'pending', approvalFileInvalid: true });
  });

  it('keeps a canonical approval path canonical when a directory occupies the file location', async () => {
    await seed();
    await mkdir(approvalsFile(stateRoot, REQUEST), { recursive: true });
    const listed = await callToolWithWire(clients[0]!, 'xc_review', { action: 'list', axis: 'approval' });
    expect(listed.result.isError).not.toBe(true);
    const row = (toolPayload(listed.result)['rows'] as Array<Record<string, unknown>>)[0];
    expect(row).toMatchObject({
      requestId: REQUEST, approvable: false, bindingReason: 'invalid_approval_path',
      approvalPathCanonical: true, approvalPathStatus: 'malformed',
    });
    expect(row?.['approveHow']).not.toContain('legacy');
    const text = JSON.stringify(listed.result);
    expect(text).not.toContain('legacy');
    const rejected = await callToolWithWire(clients[2]!, 'xc_review', { action: 'approve', axis: 'approval', id: REQUEST });
    expect(toolPayload(rejected.result)).toMatchObject({ error: 'invalid_approval_path', requestId: REQUEST });
    expect(await readToolRequest(stateRoot, REQUEST)).toMatchObject({ state: 'pending' });
  });

  it('lists a row as lapsed when approval reading crosses the request window', async () => {
    await seed();
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, expiresAt: NOW + 1_000 }));
    const original = approval.approvalFilePresence;
    vi.spyOn(approval, 'approvalFilePresence').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      vi.mocked(Date.now).mockReturnValue(NOW + 1_001);
      return result;
    });
    const response = await callToolWithWire(clients[0]!, 'xc_review', { action: 'list', axis: 'approval' });
    expect(response.result.isError).not.toBe(true);
    expect(toolPayload(response.result)).toMatchObject({ count: 0, lapsedWindowClosed: 1, rows: [] });
  });

  it('guides storage recovery for an unreadable canonical file without calling it legacy', async () => {
    await seed();
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW, expiresAt: NOW + 5_000, tool: TOOL,
    });
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, state: 'pending' }));
    const original = approval.approvalFilePresence;
    vi.spyOn(approval, 'approvalFilePresence').mockImplementationOnce(async () => 'unreadable');
    const response = await callToolWithWire(clients[0]!, 'xc_review', { action: 'list', axis: 'approval' });
    expect(response.result.isError).not.toBe(true);
    const payload = toolPayload(response.result);
    expect((payload['rows'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      approvable: false, bindingReason: 'approval_file_unreadable',
      approvalPathCanonical: true, approvalPathStatus: 'unreadable',
    });
    expect((payload['rows'] as Array<Record<string, unknown>>)[0]?.['approveHow']).toContain('storage');
    expect(JSON.stringify(payload)).not.toContain('legacy');
  });

  it('keeps legacy file-track repair guidance when a custom path is unreadable', async () => {
    await seed();
    const legacy = join(stateRoot, 'approvals', 'legacy-custom.json');
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, approvalFile: legacy }));
    vi.spyOn(approval, 'readApprovalFile').mockResolvedValueOnce({ status: 'unreadable', reason: 'approval file unreadable' });
    const response = await callToolWithWire(clients[0]!, 'xc_review', { action: 'list', axis: 'approval' });
    expect(response.result.isError).not.toBe(true);
    const row = (toolPayload(response.result)['rows'] as Array<Record<string, unknown>>)[0];
    expect(row).toMatchObject({
      approvable: false, bindingReason: 'approval_file_unreadable',
      approvalPathCanonical: false, approvalPathStatus: 'unreadable',
    });
    expect(row?.['approveHow']).toContain('legacy custom approval path');
    expect(row?.['approveHow']).toContain('file-track repair');
    expect(row?.['approveHow']).toContain('storage');
  });

  it('uses one legacy read result when a transient read failure recovers', async () => {
    await seed();
    const legacy = join(stateRoot, 'approvals', 'legacy-custom.json');
    await approval.writeApprovalFile(stateRoot, {
      requestId: REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: NOW, expiresAt: NOW + 5_000, tool: TOOL,
    });
    const { rename } = await import('node:fs/promises');
    await rename(approvalsFile(stateRoot, REQUEST), legacy);
    await updateToolRequest(stateRoot, REQUEST, (ledger) => ({ ...ledger, approvalFile: legacy }));
    const originalRead = approval.readApprovalFile;
    const originalPresence = approval.approvalFilePresence;
    vi.spyOn(approval, 'approvalFilePresence').mockImplementationOnce(async (...args) => {
      await originalPresence(...args);
      return 'unreadable';
    });
    vi.spyOn(approval, 'readApprovalFile').mockImplementationOnce(async (...args) => await originalRead(...args));
    const response = await callToolWithWire(clients[0]!, 'xc_review', { action: 'list', axis: 'approval' });
    expect(response.result.isError).not.toBe(true);
    const row = (toolPayload(response.result)['rows'] as Array<Record<string, unknown>>)[0];
    expect(row).toMatchObject({ approvable: true, approvalPathStatus: 'ok', approvalDecision: 'approved' });
    expect(row).not.toHaveProperty('bindingReason');
  });
});
