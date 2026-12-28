import {
  isToolRequestAnswered,
  approvalTimeFailure,
  type ApprovalFile,
  type ApprovalRead,
  type ApprovalRequestView,
} from './toolapproval.js';

export interface ApprovalDecisionLedger {
  state: string;
  decidedAt?: number;
  decidedBy?: string;
  decisionSource?: string;
  resultMessageId?: string;
  gateReceiptPendingMessageId?: string;
  reviewOperation?: {
    operationId: string;
    receiptMessageId: string;
    decision: 'approved' | 'denied';
    approvedBy: string;
    decidedAt: number;
    expiresAt: number;
    note?: string;
    receiptConfirmed: boolean;
  };
}

export type ApprovalDecisionFailure =
  | 'approval_window_closed'
  | 'approval_decision_conflict'
  | 'approval_window_exceeds_request'
  | 'request_already_finalized';

export type PlannedApprovalDecision =
  | { kind: 'create'; decision: 'approved' | 'denied'; decidedAt: number; expiresAt: number; ttlMs: number; clamped: boolean }
  | { kind: 'replace'; decision: 'approved' | 'denied'; decidedAt: number; expiresAt: number; ttlMs: number; clamped: boolean }
  | { kind: 'recover'; approval: ApprovalFile }
  | { kind: 'replay'; approval: ApprovalFile }
  | { kind: 'conflict'; reason: ApprovalDecisionFailure }
  | { kind: 'closed'; reason: ApprovalDecisionFailure; decisionCommitted?: boolean; notificationPending?: boolean; ledgerPendingRecovery?: boolean };

export interface ApprovalDecisionInput {
  request: ApprovalRequestView;
  ledger: ApprovalDecisionLedger;
  read: ApprovalRead;
  action: 'approve' | 'deny';
  approvedBy: string;
  note?: string;
  ttlMs?: number;
  now: number;
}

function sameDecision(approval: ApprovalFile, input: ApprovalDecisionInput): boolean {
  return approval.requestId === input.request.requestId
    && approval.decision === (input.action === 'approve' ? 'approved' : 'denied')
    && approval.approvedBy === input.approvedBy
    && approval.tool === input.request.tool
    && approval.note === input.note;
}

export type ApprovalOperationDisclosure =
  | { decisionCommitted: true; notificationPending?: true }
  | { ledgerPendingRecovery: true };

/** Classify a historical operation only when both its semantics and the current ledger match. */
export function approvalOperationDisclosure(
  approval: ApprovalFile,
  ledger: ApprovalDecisionLedger,
): ApprovalOperationDisclosure | undefined {
  const operation = ledger.reviewOperation;
  if (operation === undefined
    || operation.decision !== approval.decision
    || operation.approvedBy !== approval.approvedBy
    || operation.decidedAt !== approval.decidedAt
    || operation.expiresAt !== approval.expiresAt
    || operation.note !== approval.note) return undefined;
  if (ledger.state !== approval.decision
    || ledger.decidedAt !== approval.decidedAt
    || ledger.decidedBy !== approval.approvedBy
    || ledger.decisionSource !== 'review'
    || operation.operationId !== (approval.reviewOperationId ?? operation.operationId)) return { ledgerPendingRecovery: true };
  return operation.receiptConfirmed
    ? { decisionCommitted: true }
    : { decisionCommitted: true, notificationPending: true };
}

type NewApprovalDecision = Extract<PlannedApprovalDecision, { kind: 'create' | 'replace' | 'closed' }>;

function newWindow(input: ApprovalDecisionInput): NewApprovalDecision {
  const decision = input.action === 'approve' ? 'approved' : 'denied';
  const remaining = input.request.expiresAt - input.now;
  if (remaining <= 0) return { kind: 'closed', reason: 'approval_window_closed' };
  if (input.action === 'deny') {
    return { kind: 'create', decision, decidedAt: input.now, expiresAt: input.now, ttlMs: 0, clamped: false };
  }
  const ttlMs = input.ttlMs === undefined ? remaining : Math.min(input.ttlMs, remaining);
  return {
    kind: 'create', decision, decidedAt: input.now, expiresAt: input.now + ttlMs, ttlMs,
    clamped: input.ttlMs !== undefined && input.ttlMs > remaining,
  };
}

/**
 * Classify a review attempt without performing I/O. The file remains the authorization source;
 * this plan only decides whether a tool call creates, adopts, or conflicts with its decision.
 */
export function planApprovalDecision(input: ApprovalDecisionInput): PlannedApprovalDecision {
  const { ledger, read, request } = input;
  if (isToolRequestAnswered(ledger) || ledger.state === 'expired') {
    const disclosure = read.status === 'ok' && sameDecision(read.approval, input)
      ? approvalOperationDisclosure(read.approval, ledger)
      : undefined;
    return { kind: 'closed', reason: 'request_already_finalized', ...disclosure };
  }
  if (request.expiresAt <= input.now) {
    const disclosure = read.status === 'ok' && sameDecision(read.approval, input)
      ? approvalOperationDisclosure(read.approval, ledger)
      : undefined;
    return { kind: 'closed', reason: 'approval_window_closed', ...disclosure };
  }
  if (read.status === 'unreadable') return { kind: 'conflict', reason: 'approval_decision_conflict' };
  if (read.status === 'missing') return newWindow(input);
  if (read.status === 'malformed') {
    const planned = newWindow(input);
    return planned.kind === 'closed' ? planned : { ...planned, kind: 'replace' };
  }

  const approval = read.approval;
  if (!sameDecision(approval, input)) {
    const planned = newWindow(input);
    return planned.kind === 'create' ? { ...planned, kind: 'replace' } : planned;
  }

  // Recoverability and the request bound precede caller TTL interpretation. In particular,
  // an expired approval must never fall through to a fresh approval window.
  const timeFailure = approvalTimeFailure(approval, request, input.now);
  if (timeFailure === 'approval_expired') {
    return { kind: 'closed', reason: 'approval_window_closed', ...approvalOperationDisclosure(approval, ledger) };
  }
  if (timeFailure !== undefined) return { kind: 'conflict', reason: timeFailure };
  const originalTtl = approval.expiresAt - approval.decidedAt;
  const normalizedTtl = input.ttlMs === undefined ? undefined : Math.min(input.ttlMs, request.expiresAt - approval.decidedAt);
  if (approval.decision === 'approved' && normalizedTtl !== undefined && normalizedTtl !== originalTtl
    || approval.decision === 'approved' && approval.reviewOperation === 'xc_review-v1' && input.ttlMs === undefined
      && originalTtl !== request.expiresAt - approval.decidedAt) {
    return { kind: 'conflict', reason: 'approval_decision_conflict' };
  }

  const expectedState = approval.decision;
  const matchesLedger = ledger.state === expectedState
    && ledger.decidedAt === approval.decidedAt
    && ledger.decidedBy === approval.approvedBy;
  if (matchesLedger) return { kind: 'replay', approval };

  // A legacy terminal review row whose identity cannot be reconciled with its file is not
  // evidence of a half commit. Require a fresh request rather than silently extending it.
  if (approval.reviewOperation === undefined && ledger.decisionSource === 'review'
    && ledger.state === expectedState && ledger.gateReceiptPendingMessageId === undefined) {
    return { kind: 'conflict', reason: 'approval_decision_conflict' };
  }
  return { kind: 'recover', approval };
}
