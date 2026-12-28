import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as approval from '../core/toolapproval.js';
import type { ApprovalFile } from '../core/toolapproval.js';
import * as atomic from '../core/atomic.js';
import * as ledger from '../core/toolledger.js';
import * as toolgate from '../core/toolgate.js';
import { readMailbox } from '../core/mailbox.js';
import { callToolWithWire } from '../test-setup/mcp-client.js';
import { approvalsDir, approvalsFile, toolRequestFile } from '../core/paths.js';
import { validateToolResultSubmission } from '../core/toolgate.js';
import { APPROVAL_NOW, APPROVAL_REQUEST, approvalPayload, commitSpy, ledgerFile, receiptFailure, recoverSpy, requestMessage, useApprovalFixture, writeCustomApproval } from '../test-setup/approval-recovery-fixture.js';

const approvalReadFault = vi.hoisted(() => ({ path: '', remaining: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (approvalReadFault.path !== '' && String(args[0]) === approvalReadFault.path && approvalReadFault.remaining > 0) {
        approvalReadFault.remaining -= 1;
        throw Object.assign(new Error('approval read EIO'), { code: 'EIO' });
      }
      return actual.readFile(...args);
    },
  };
});
afterEach(() => { approvalReadFault.path = ''; approvalReadFault.remaining = 0; });

describe('approval recovery cross-stage matrix', () => {
  it.each(['approve', 'deny'] as const)('%s discloses a file-written ledger-unwritten half commit and recovers original times', async (action) => {
    const fixture = useApprovalFixture();
    await fixture.seed(true);
    const originalWrite = approval.writeApprovalFile;
    vi.mocked(approval.writeApprovalFile).mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      vi.mocked(ledger.commitToolRequest).mockRejectedValueOnce(new Error('ledger unavailable'));
      return file;
    });
    const args = { action, axis: 'approval', id: APPROVAL_REQUEST, note: 'original', ...(action === 'approve' ? { ttlMs: 1_000 } : {}) };
    const first = await fixture.review(args);
    expect(approvalPayload(first)).toMatchObject({ error: 'approval_half_committed', approvalFileWritten: true, ledgerPendingRecovery: true });
    const before = await ledgerFile(fixture);
    expect((await fixture.evidence()).ledger?.state).toBe('pending');
    expect((await fixture.evidence()).receipts).toBe(0);
    fixture.advance(500);
    const recovered = await fixture.review(args);
    expect(approvalPayload(recovered)).toMatchObject({ decision: action === 'approve' ? 'approved' : 'denied', ledgerState: action === 'approve' ? 'approved' : 'denied' });
    expect(await ledgerFile(fixture)).not.toBe(before);
    expect((await fixture.evidence()).approval).toMatchObject({ decidedAt: APPROVAL_NOW, expiresAt: action === 'approve' ? APPROVAL_NOW + 1_000 : APPROVAL_NOW });
    expect((await fixture.evidence()).receipts).toBe(1);
    expect((await fixture.evidence()).audits).toBe(1);
  });

  it('gate-first approved migration does not reopen the original window', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    await fixture.writeApproval('approved', APPROVAL_NOW + 1_000);
    const before = await ledgerFile(fixture);
    const message = await requestMessage(fixture);
    const gated = await fixture.gate(message);
    expect(gated.gate).toBe('pass');
    expect((await fixture.evidence()).ledger).toMatchObject({ state: 'approved', decidedAt: APPROVAL_NOW });
    fixture.advance(500);
    const recovered = await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST, note: 'original' });
    expect(approvalPayload(recovered)).toMatchObject({ expiresAt: APPROVAL_NOW + 1_000 });
    expect(await ledgerFile(fixture)).not.toBe(before);
    expect((await fixture.evidence()).approvalWrites).toBe(1);
    expect((await fixture.evidence()).receipts).toBe(1);
  });

  it.each(['pending', 'approved'] as const)('legacy file without marker preserves its deadline from %s ledger state', async (state) => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    await fixture.writeApproval();
    if (state === 'approved') await ledger.updateToolRequest(fixture.stateRoot, APPROVAL_REQUEST, (row) => ({ ...row, state: 'approved', decidedAt: APPROVAL_NOW, decidedBy: 'c', decisionSource: 'review' }));
    fixture.advance(500);
    const response = await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST, note: 'original' });
    expect(approvalPayload(response)).toMatchObject({ expiresAt: APPROVAL_NOW + 1_000 });
    expect((await fixture.evidence()).approvalWrites).toBe(1);
    expect((await fixture.evidence()).approval).toMatchObject({ decidedAt: APPROVAL_NOW, expiresAt: APPROVAL_NOW + 1_000 });
  });

  it('rejects recovery when the written approval exceeds the request window', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    await approval.writeApprovalFile(fixture.stateRoot, {
      requestId: APPROVAL_REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: APPROVAL_NOW,
      expiresAt: APPROVAL_NOW + 20_000, tool: 'mcp__fixture__matrix',
    });
    const response = await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST });
    expect(approvalPayload(response)).toMatchObject({ error: 'approval_window_exceeds_request' });
    expect((await fixture.evidence()).receipts).toBe(0);
  });

  it('does not send a success receipt when approval expires during recovery', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    await fixture.writeApproval();
    const originalRead = approval.readApprovalFile;
    let reads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...args) => {
      const result = await originalRead(...args);
      reads += 1;
      if (reads === 3) fixture.advance(1_001);
      return result;
    });
    const response = await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST, ttlMs: 1_000, note: 'original' });
    expect(approvalPayload(response)).toMatchObject({ error: 'approval_window_closed', ledgerPendingRecovery: true });
    expect((await fixture.evidence()).ledger?.state).toBe('pending');
    expect((await fixture.evidence()).receipts).toBe(0);
    expect((await fixture.evidence()).audits).toBe(0);
    const repeated = await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST, ttlMs: 1_000, note: 'original' });
    expect(approvalPayload(repeated)).toMatchObject({ error: 'approval_window_closed' });
    expect((await fixture.evidence()).receipts).toBe(0);
    expect((await fixture.evidence()).audits).toBe(0);
  });

  it.each(['approve', 'deny'] as const)('%s aborts when the file track flips the decision before commit', async (action) => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    const originalWrite = approval.writeApprovalFile;
    vi.mocked(approval.writeApprovalFile).mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      vi.mocked(ledger.commitToolRequest).mockRejectedValueOnce(new Error('ledger unavailable'));
      return file;
    });
    const args = { action, axis: 'approval', id: APPROVAL_REQUEST, note: 'original' };
    expect(approvalPayload(await fixture.review(args))).toMatchObject({ error: 'approval_half_committed' });
    const originalRecover = toolgate.recoverLandedGateReceipt;
    recoverSpy().mockImplementationOnce(async (...args: Parameters<typeof toolgate.recoverLandedGateReceipt>) => {
      const result = await originalRecover(...args);
      await fixture.writeApproval(action === 'approve' ? 'denied' : 'approved', action === 'approve' ? APPROVAL_NOW : APPROVAL_NOW + 5_000);
      return result;
    });
    const response = await fixture.review(args);
    expect(approvalPayload(response)).toMatchObject({ error: 'approval_file_conflict' });
    expect((await fixture.evidence()).approval).toMatchObject({ decision: action === 'approve' ? 'denied' : 'approved' });
    expect((await fixture.evidence()).receipts).toBe(0);
  });

  it('first approval read EIO is not treated as a missing decision', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    await fixture.writeApproval();
    approvalReadFault.path = approvalsFile(fixture.stateRoot, APPROVAL_REQUEST);
    approvalReadFault.remaining = 1;
    const response = await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST, ttlMs: 1_000, note: 'original' });
    expect(approvalPayload(response)).toMatchObject({ error: 'approval_file_unreadable' });
    expect((await fixture.evidence()).ledger?.state).toBe('pending');
    expect((await fixture.evidence()).receipts).toBe(0);
  });

  it('post-write verification EIO discloses the written file and pending recovery', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    const originalRead = approval.readApprovalFile;
    let reads = 0;
    vi.spyOn(approval, 'readApprovalFile').mockImplementation(async (...args) => {
      reads += 1;
      if (reads === 3) return { status: 'unreadable', reason: 'approval file unreadable' };
      return originalRead(...args);
    });
    const response = await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST, ttlMs: 1_000 });
    expect(approvalPayload(response)).toMatchObject({ error: 'approval_file_conflict', approvalFileWritten: true, ledgerPendingRecovery: true });
    expect((await fixture.evidence()).approval).toMatchObject({ decision: 'approved' });
    expect((await fixture.evidence()).ledger?.state).toBe('pending');
    expect((await fixture.evidence()).receipts).toBe(0);
  });

  it.each(['approve', 'deny'] as const)('clamped %s TTL survives identical half-commit recovery without reopening the request window', async (action) => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    const originalWrite = approval.writeApprovalFile;
    vi.mocked(approval.writeApprovalFile).mockImplementationOnce(async (...args) => {
      const file = await originalWrite(...args);
      vi.mocked(ledger.commitToolRequest).mockRejectedValueOnce(new Error('ledger unavailable'));
      return file;
    });
    const args = { action, axis: 'approval', id: APPROVAL_REQUEST, note: 'clamped operation', ttlMs: 20_000 };
    expect(approvalPayload(await fixture.review(args))).toMatchObject({ error: 'approval_half_committed' });
    const before = await ledgerFile(fixture);
    fixture.advance(500);
    const recovered = await fixture.review(args);
    expect(approvalPayload(recovered)).toMatchObject({ decision: action === 'approve' ? 'approved' : 'denied',
      ...(action === 'approve' ? { approvalWindowClamped: true } : {}) });
    expect(await ledgerFile(fixture)).not.toBe(before);
    expect((await fixture.evidence()).approval).toMatchObject({ decidedAt: APPROVAL_NOW,
      expiresAt: action === 'approve' ? APPROVAL_NOW + 10_000 : APPROVAL_NOW });
    expect((await fixture.evidence()).receipts).toBe(1);
  });

  it('rekeys a replacement decision instead of confirming the previous operation receipt', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    const firstResponse = await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST, note: 'same note' });
    const firstReceiptId = approvalPayload(firstResponse)['receiptMessageId'];
    const previous = (await fixture.evidence()).approval!;
    const replacement = { ...previous, decision: 'denied', expiresAt: APPROVAL_NOW };
    await approval.writeApprovalFile(fixture.stateRoot, replacement as ApprovalFile);
    const response = await fixture.review({ action: 'deny', axis: 'approval', id: APPROVAL_REQUEST, note: 'same note' });
    expect(approvalPayload(response)).toMatchObject({ decision: 'denied', ledgerState: 'denied' });
    const current = (await fixture.evidence()).approval!;
    expect(current['reviewOperationId']).not.toBe(previous['reviewOperationId']);
    expect(current['reviewReceiptMessageId']).not.toBe(previous['reviewReceiptMessageId']);
    expect(approvalPayload(response)['receiptMessageId']).toBe(current['reviewReceiptMessageId']);
    expect(approvalPayload(response)['receiptMessageId']).not.toBe(firstReceiptId);
    expect((await fixture.evidence()).ledger).toMatchObject({ state: 'denied',
      reviewOperation: { operationId: current['reviewOperationId'], receiptMessageId: current['reviewReceiptMessageId'], receiptConfirmed: true } });
    expect((await fixture.evidence()).receipts).toBe(2);
    expect((await fixture.evidence()).audits).toBe(2);
  });

  it.each(['approve', 'deny'] as const)('completed %s operation repeated with identical parameters has one effective receipt', async (action) => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    const args = { action, axis: 'approval', id: APPROVAL_REQUEST, note: 'same operation' };
    const first = await fixture.review(args);
    const firstId = approvalPayload(first)['receiptMessageId'];
    fixture.advance(500);
    const repeated = await fixture.review(args);
    expect(approvalPayload(repeated)['receiptMessageId']).toBe(firstId);
    expect((await fixture.evidence()).receipts).toBe(1);
    expect((await fixture.evidence()).audits).toBe(1);
    expect(commitSpy()).toHaveBeenCalledTimes(3);
  });

  it.each(['before', 'after'] as const)('retry after receipt failure %s landing only confirms the existing receipt', async (point) => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    receiptFailure(point);
    const args = { action: 'approve', axis: 'approval', id: APPROVAL_REQUEST, ttlMs: 1_000 };
    const first = await fixture.review(args);
    expect(approvalPayload(first)).toMatchObject({ error: 'approval_notification_pending', decisionCommitted: true });
    expect((await fixture.evidence()).receipts).toBe(point === 'after' ? 1 : 0);
    fixture.advance(500);
    const recovered = await fixture.review(args);
    expect(recovered.result.isError).not.toBe(true);
    expect((await fixture.evidence()).receipts).toBe(1);
    expect((await fixture.evidence()).audits).toBe(1);
    expect(commitSpy()).toHaveBeenCalledTimes(3);
  });

  it('turns a receipt confirmation write failure into pending notification without a success audit', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    const actualWrite = (await vi.importActual<typeof atomic>('../core/atomic.js')).writeFileAtomic;
    let confirmationFailed = false;
    vi.spyOn(atomic, 'writeFileAtomic').mockImplementation(async (...args) => {
      if (!confirmationFailed && /"receiptConfirmed"\s*:\s*true/.test(String(args[1]))) {
        confirmationFailed = true;
        throw new Error('confirmation storage unavailable');
      }
      return actualWrite(...args);
    });
    const args = { action: 'approve', axis: 'approval', id: APPROVAL_REQUEST, ttlMs: 1_000 };
    const first = await fixture.review(args);
    expect(confirmationFailed).toBe(true);
    expect(approvalPayload(first)).toMatchObject({ error: 'approval_notification_pending', decisionCommitted: true });
    expect((await fixture.evidence()).ledger).toMatchObject({ state: 'approved', reviewOperation: { receiptConfirmed: false } });
    expect((await fixture.evidence()).receipts).toBe(1);
    expect((await fixture.evidence()).audits).toBe(0);
    fixture.advance(500);
    const recovered = await fixture.review(args);
    expect(approvalPayload(recovered)).toMatchObject({ decision: 'approved' });
    expect((await fixture.evidence()).ledger).toMatchObject({ state: 'approved', reviewOperation: { receiptConfirmed: true } });
    expect((await fixture.evidence()).receipts).toBe(1);
    expect((await fixture.evidence()).audits).toBe(1);
  });

  it('rejects first result delivery after the request envelope is withdrawn', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    expect((await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST })).result.isError).not.toBe(true);
    const message = await requestMessage(fixture);
    const { callToolWithWire: callTool } = await import('../test-setup/mcp-client.js');
    const withdrawn = await callTool(fixture.clients[0]!, 'xc_relay', { to: 'b', withdrawMessageIds: [message.id] });
    expect(withdrawn.result.isError).not.toBe(true);
    const validation = await validateToolResultSubmission(fixture.stateRoot, (await fixture.evidence()).ledger!, { teamId: 'default', requireRequestEnvelope: true });
    expect(validation).toEqual({ ok: false, reason: 'request_binding_mismatch' });
    expect((await fixture.evidence()).ledger?.state).toBe('approved');
  });

  it('confirmed result remains idempotent after a later withdrawal', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    await fixture.review({ action: 'approve', axis: 'approval', id: APPROVAL_REQUEST });
    const first = await callToolWithWire(fixture.clients[1]!, 'xc_relay', { to: 'a', msg: fixture.resultFrame() });
    const messageId = approvalPayload(first)['messageId'];
    const request = await requestMessage(fixture);
    await callToolWithWire(fixture.clients[0]!, 'xc_relay', { to: 'b', withdrawMessageIds: [request.id] });
    const repeated = await callToolWithWire(fixture.clients[1]!, 'xc_relay', { to: 'a', msg: fixture.resultFrame().replace('"ts":1800000000000', '"ts":1800000000456') });
    expect(approvalPayload(repeated)).toMatchObject({ delivered: 'duplicate', messageId });
    expect((await readMailbox(fixture.stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'tool_result')).toHaveLength(1);
  });

  it('Windows casing and old custom paths keep live approval references alive', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    const custom = join(approvalsDir(fixture.stateRoot), 'REQ-MATRIX.json');
    await writeCustomApproval(fixture, custom);
    await ledger.updateToolRequest(fixture.stateRoot, APPROVAL_REQUEST, (row) => ({ ...row, approvalFile: process.platform === 'win32' ? custom.toUpperCase() : custom }));
    const result = await fixture.cleanup();
    expect(result.approvals).toEqual([]);
    await expect(readMailbox(fixture.stateRoot, 'default', 'b')).resolves.toHaveLength(1);
  });

  it('incomplete ledger scanning retains every approval file', async () => {
    const fixture = useApprovalFixture();
    await fixture.seed();
    await fixture.writeApproval();
    await ledger.updateToolRequest(fixture.stateRoot, APPROVAL_REQUEST, (row) => ({ ...row, state: 'executed', resultMessageId: 'result-id', decidedAt: APPROVAL_NOW }));
    const requests = toolRequestFile(fixture.stateRoot, APPROVAL_REQUEST).replace(/[^\\/]+$/, '');
    await mkdir(requests, { recursive: true });
    await writeFile(join(requests, 'req-broken.json'), '{broken', 'utf8');
    const result = await fixture.cleanup();
    expect(result.approvals).toEqual([]);
    const read = await approval.readApprovalFile(fixture.stateRoot, APPROVAL_REQUEST);
    expect(read.status).toBe('ok');
  });
});
