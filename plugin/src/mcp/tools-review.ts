/**
 * v0.6 M1（DESIGN-V0.6.md §1.2 T9）：xc_review —— 入站审阅（两轴合一）。
 *
 * 合并队内 held 队列审阅（原 guards.ts 死码注册器主体）
 * + 跨会话 hold 队列审阅（peer-services.review）的调用面：
 * - list 合并展示两轴 held 队列，每行标注 axis；两轴消息 id 命名空间不同，
 *   accept/discard 的 ids 按形态自动路由（队内 id=UUID；歧义时按 axis 参数裁决）。
 * - hold 的默认态不变：DEFAULT_INBOUND_MODE='accept'（core/policy.ts）——审阅面
 *   保留但日常路径不出现（方案 §1-A 行 7；入站三态实现与配置完整保留）。
 * - 权限纪律不变：审阅的是**本连接身份自己**的 held 队列（无跨人审阅面）。
 *
 * v0.7 C7（DESIGN-V0.7 §3.2，M3）：审批入口并入本工具（不新增工具——工具面维持
 * 恰 10）：
 * - `action:"approve"|"deny"` + `axis:"approval"` + `id:<requestId>`：对 tool_request
 *   台账的批准/拒绝。**approve 仅限现任 lead**（not_lead 闸；lead 恰为请求双方时
 *   走文件轨——自批闸）；无有效批准时 deny 不设 lead 门，撤销已有有效批准仅现任 lead。
 *   两者写前都复验请求双方仍在册；是否可审批统一见 isToolRequestApprovable（门拒可重开，
 *   无来源 refused 保守按已回答）。
 * - 落地 = 写同一格式审批文件（core/toolapproval.ts）+ 台账迁移 + 审计 +
 *   向请求方回投 approval_result 通知帧（授权效力在审批文件里，帧只做回执）。
 * - `list axis:"approval"`：待批清单（台账 pending 且无审批文件的请求）。
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { invalidParamsError, okResult, ToolError, type ToolResult } from "./protocol.js";
import { identityStore, type BoundIdentity } from "./identity.js";
import { requireCurrentMember } from "./member-binding.js";
import { errorResult, mapToolError } from "./protocol.js";
import { LockBusyError, withTeamLock } from "../core/lock.js";
import { logEngineEvent } from "../core/log.js";
import { acceptHeldMessages, discardHeldMessages, readHeldMessages } from "../core/policy.js";
import { appendMailboxLocked, createMessage, readMailbox } from "../core/mailbox.js";
import { leadKeyOf, readTeam } from "../core/teamstate.js";
import { approvalsFile } from "../core/paths.js";
import { appendGateReceiptMessageId, commitToolRequest, isToolRequestState, listPendingToolRequests, readToolRequest, ToolRequestListUnavailableError, ToolRequestUpdateUnavailableError, updateToolRequest, type ToolRequestLedger, type ToolRequestState, type ToolReviewOperation } from "../core/toolledger.js";
import {
  approvalFilePresence,
  approvalOperationBinding,
  buildApprovalFile,
  checkApproval,
  isCanonicalApprovalPath,
  isToolRequestApprovable,
  TOOL_REQUEST_APPROVABLE_STATES,
  readApprovalFile,
  writeApprovalFile,
  type ApprovalFile,
} from "../core/toolapproval.js";
import { buildApprovalResult, isSafeToolIdentifier, safeToolIdentifier, safeToolRequestReason } from "../core/toolrelay.js";
import { approvalOperationDisclosure, planApprovalDecision } from "../core/approval-decision.js";
import { checkToolRequestBinding, recoverLandedGateReceipt } from "../core/toolgate.js";
import { renderReviewSummary } from "./peer-services.js";
import { getPeerServices } from "./peer-services.js";
import type { ToolDeps } from "./core.js";
import { runCore } from "./core.js";
import type { TeamMessage } from "../core/types.js";
import { HISTORICAL_REPLY_EXCERPT_PLACEHOLDER, toolRequestObservationMask } from "../core/mail-summary.js";

const TEAM_IDENTITY_ERRORS = new Set(["identity_stale", "member_removed", "not_a_member"]);

function isTeamIdentityError(error: { error: string } | undefined): boolean {
  return error !== undefined && TEAM_IDENTITY_ERRORS.has(error.error);
}

/** Review responses are observation surfaces: never replay persisted excerpts or gated request bodies. */
function heldMessageForResponse(message: TeamMessage): TeamMessage {
  const requestMask = toolRequestObservationMask(message.content);
  return {
    ...message,
    ...(requestMask !== undefined ? { content: requestMask } : {}),
    ...(message.replyToExcerpt !== undefined ? { replyToExcerpt: HISTORICAL_REPLY_EXCERPT_PLACEHOLDER } : {}),
  };
}

// ---------------------------------------------------------------------------
// zod 入参 schema（§1.2 T9 + v0.7 C7 §3.2 审批增量）
// ---------------------------------------------------------------------------

export const ReviewShape = {
  action: z.enum(["list", "accept", "discard", "approve", "deny"]).optional().describe("缺省 list；approve/deny 仅对 axis:\"approval\"（或缺省 all）的转办请求生效，显式其他轴拒绝"),
  axis: z.enum(["team", "peer", "approval", "all"]).optional().describe("缺省 all：两轴隔离件一起列出；approval=转办待批清单"),
  ids: z.array(z.string().describe("要接受或丢弃的 held 消息 id")).optional().describe("accept/discard 的消息 id；缺省=所选轴全部，显式 []=零操作零审计"),
  id: z.string().optional().describe("approve/deny：tool_request 的 requestId"),
  ttlMs: z.number().int().positive().optional().describe("仅 action=approve：批准窗（缺省=请求剩余 ttl；钳制 ≤ 请求窗）"),
  note: z.string().max(512).optional().describe("approve/deny 的批注（写入审批文件与台账理由，不进入审计）"),
} as const;

export type ReviewArgs = {
  action?: "list" | "accept" | "discard" | "approve" | "deny";
  axis?: "team" | "peer" | "approval" | "all";
  ids?: string[];
  id?: string;
  ttlMs?: number;
  note?: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertCanonicalApprovalTarget(stateRoot: string, requestId: string, file: string | undefined): void {
  const target = file ?? approvalsFile(stateRoot, requestId);
  if (!isCanonicalApprovalPath(stateRoot, requestId, target)) {
    throw new ToolError({
      error: "invalid_approval_path",
      requestId,
      message: "tool-track approvals may only write this request's canonical approvals/<requestId>.json; "
        + "legacy custom paths remain readable but are not migrated or redirected",
    });
  }
}

/** ids → 两轴路由（队内 id 与 peer msgId 同为 UUID；axis 显式时以其裁决）。 */
function routeIds(args: ReviewArgs, teamIds: readonly string[], peerIds: readonly string[]): { teamIds: string[]; peerIds: string[] } {
  if (args.axis === "team") return { teamIds: args.ids ?? [...teamIds], peerIds: [] };
  if (args.axis === "peer") return { teamIds: [], peerIds: args.ids ?? [...peerIds] };
  if (args.ids === undefined) return { teamIds: [...teamIds], peerIds: [...peerIds] };
  const teamSet = new Set(teamIds);
  const peerSet = new Set(peerIds);
  const out = { teamIds: [] as string[], peerIds: [] as string[] };
  for (const id of args.ids) {
    // 自动路由：两轴集合各自的成员直接归轴；同 id 双轴在场且未给 axis → 歧义报错。
    const inTeam = teamSet.has(id);
    const inPeer = peerSet.has(id);
    if (inTeam && inPeer) {
      throw new ToolError({
        error: "ambiguous_id",
        id,
        message: `id "${id}" exists on both axes; pass axis:"team"|"peer" to disambiguate`,
      });
    }
    if (inTeam) out.teamIds.push(id);
    else if (inPeer) out.peerIds.push(id);
    else {
      // 不在任何轴的集合里：按形态猜测（UUID → 队内），由对应轴的 unknown-id 错误兜底。
      if (UUID_RE.test(id)) out.teamIds.push(id);
      else out.peerIds.push(id);
    }
  }
  return out;
}

function assertSafeRequestTool(requestId: string, tool: string): void {
  if (isSafeToolIdentifier(tool)) return;
  throw new ToolError({
    error: "unsafe_tool_identifier",
    requestId,
    message: `tool-transfer request "${requestId}" has an unsafe tool identifier; ask the requester to send a fresh request`,
  });
}

/** File identity may change without changing the decision; the operation marker is metadata. */
function approvalDecisionSemantics(approval: ApprovalFile): string {
  return JSON.stringify([
    approval.requestId,
    approval.decision,
    approval.approvedBy,
    approval.tool,
    approval.decidedAt,
    approval.expiresAt,
    approval.note,
    approval.reviewOperationId,
    approval.reviewReceiptMessageId,
    approval.reviewOperationBinding,
  ]);
}

/** A file-track replacement must not be committed under an earlier tool-track read. */
async function assertApprovalFileUnchanged(
  stateRoot: string,
  requestId: string,
  approvalFile: string | undefined,
  expected: Awaited<ReturnType<typeof readApprovalFile>>,
  written = false,
): Promise<void> {
  const current = await readApprovalFile(stateRoot, requestId, approvalFile);
  if (expected.status === 'missing' && current.status === 'missing') return;
  if (expected.status === 'malformed' && current.status === 'malformed' && expected.reason === current.reason) return;
  if (current.status !== 'ok' || expected.status !== 'ok'
    || approvalDecisionSemantics(current.approval) !== approvalDecisionSemantics(expected.approval)) {
    throw new ToolError({
      error: 'approval_file_conflict',
      requestId,
      approvalFile: approvalFile ?? approvalsFile(stateRoot, requestId),
      ...(written ? { approvalFileWritten: true, ledgerPendingRecovery: true } : {}),
      message: `the approval file for tool-transfer request "${requestId}" changed before the decision could be committed; `
        + 'no ledger, receipt, or success audit was written for the earlier decision — inspect the current file and retry',
    });
  }
}


function approvalPlanError(requestId: string, reason: 'approval_window_closed' | 'approval_decision_conflict' | 'approval_window_exceeds_request' | 'request_already_finalized', notificationPending = false, decisionCommitted = false, ledgerPendingRecovery = false): ToolError {
  if (ledgerPendingRecovery) {
    return new ToolError({
      error: reason,
      requestId,
      ledgerPendingRecovery: true,
      message: `the historical decision for tool-transfer request "${requestId}" matches the approval file, but the current ledger still needs migration; the window is closed, so no retry will complete it — ask the requester to send a fresh request`,
    });
  }
  if (decisionCommitted) {
    return new ToolError({
      error: notificationPending ? 'approval_notification_pending' : reason,
      requestId,
      decisionCommitted: true,
      ...(notificationPending ? { notificationPending: true } : {}),
      message: notificationPending
        ? `the decision for tool-transfer request "${requestId}" is committed, but its notification is not confirmed and the window is closed; no historical success receipt will be sent — ask the requester to send a fresh request`
        : `the decision for tool-transfer request "${requestId}" is committed and its notification was already confirmed; the window is closed, so no new receipt will be sent`,
    });
  }
  if (reason === 'request_already_finalized') {
    return new ToolError({ error: reason, requestId, message: `tool-transfer request "${requestId}" is already final; ask the requester to send a fresh request` });
  }
  if (reason === 'approval_window_exceeds_request') {
    return new ToolError({
      error: reason,
      requestId,
      message: `the existing approval for request "${requestId}" expires after its request window; storage recovery cannot adopt this conflicting decision`,
    });
  }
  if (reason === 'approval_window_closed') {
    return new ToolError({
      error: reason,
      requestId,
      message: `the original approval for request "${requestId}" has expired; storage recovery does not renew it — ask the requester to send a fresh request`,
    });
  }
  return new ToolError({
    error: reason,
    requestId,
    message: `the approval for request "${requestId}" cannot be identified as the same operation with a compatible window; ask the requester to send a fresh request`,
  });
}

function approvalHalfCommit(
  requestId: string,
  approvalFile: string,
  ledger: ToolRequestLedger,
  fileWritten: boolean,
): ToolError {
  return new ToolError({
    error: "approval_half_committed",
    requestId,
    approvalFile,
    ...(fileWritten ? { approvalFileWritten: true } : {}),
    ledgerPendingRecovery: true,
    ledgerState: ledger.state,
    message: `the approval file for tool-transfer request "${requestId}" was written, but the ledger commit was not confirmed; retry the same decision after storage is available to finish the ledger and receipt migration`,
  });
}

function approvalNotificationPending(requestId: string, approvalFile: string, ledger: ToolRequestLedger, operation: ToolReviewOperation): ToolError {
  return new ToolError({
    error: 'approval_notification_pending',
    requestId,
    approvalFile,
    decisionCommitted: true,
    notificationPending: true,
    ledgerState: ledger.state,
    receiptMessageId: operation.receiptMessageId,
    message: `the decision for tool-transfer request "${requestId}" is committed, but its approval_result notification is not confirmed; retry the same decision to finish notification recovery`,
  });
}

function approvalNotificationClosed(requestId: string, approvalFile: string, ledger: ToolRequestLedger, operation: ToolReviewOperation): ToolError {
  return new ToolError({
    error: 'approval_window_closed',
    requestId,
    approvalFile,
    decisionCommitted: true,
    notificationPending: true,
    ledgerState: ledger.state,
    receiptMessageId: operation.receiptMessageId,
    message: `the decision for tool-transfer request "${requestId}" is committed, but its approval window closed before the success notification could be sent; no historical success approval receipt will be sent — ask the requester to send a fresh request`,
  });
}

function operationMatchesApproval(operation: ToolReviewOperation, approval: ApprovalFile): boolean {
  return operation.decision === approval.decision
    && operation.approvedBy === approval.approvedBy
    && operation.decidedAt === approval.decidedAt
    && operation.expiresAt === approval.expiresAt
    && operation.note === approval.note;
}

function operationForApproval(approval: ApprovalFile, ledger: ToolRequestLedger): ToolReviewOperation {
  const bindingMismatch = approval.reviewOperationBinding !== undefined && approval.reviewOperationBinding !== approvalOperationBinding(approval);
  const existing = ledger.reviewOperation;
  const matchesLedger = existing !== undefined && operationMatchesApproval(existing, approval);
  const operationIdConflict = !matchesLedger && existing !== undefined && approval.reviewOperationId === existing.operationId;
  const receiptIdConflict = !matchesLedger && existing !== undefined && approval.reviewReceiptMessageId === existing.receiptMessageId;
  return {
    operationId: matchesLedger ? existing.operationId : bindingMismatch || operationIdConflict ? randomUUID() : approval.reviewOperationId ?? randomUUID(),
    receiptMessageId: matchesLedger ? existing.receiptMessageId : bindingMismatch || receiptIdConflict ? randomUUID() : approval.reviewReceiptMessageId ?? randomUUID(),
    decision: approval.decision,
    approvedBy: approval.approvedBy,
    decidedAt: approval.decidedAt,
    expiresAt: approval.expiresAt,
    ...(approval.note !== undefined ? { note: approval.note } : {}),
    receiptConfirmed: matchesLedger && existing.receiptConfirmed,
  };
}

async function commitApprovalDecision(
  stateRoot: string,
  requestId: string,
  approvalFile: string,
  previous: ToolRequestLedger,
  expectedState: ToolRequestState,
  landedGateReceiptId: string | undefined,
  operation: ToolReviewOperation,
  fileWritten: boolean,
): Promise<{ ledger: ToolRequestLedger; committed: boolean }> {
  const commitOptions = { expiresAt: expectedState === 'approved' ? operation.expiresAt : previous.expiresAt };
  const matchesExpectedDecision = (ledger: ToolRequestLedger): boolean => ledger.state === expectedState
    && ledger.decidedAt === operation.decidedAt
    && ledger.decidedBy === operation.approvedBy
    && ledger.decisionSource === 'review'
    && ledger.reviewOperation?.operationId === operation.operationId;
  const patch = (ledger: ToolRequestLedger): ToolRequestLedger => ({
    ...ledger,
    state: expectedState,
    decidedAt: operation.decidedAt,
    decidedBy: operation.approvedBy,
    decisionSource: 'review',
    decisionReason: operation.note ?? `${expectedState === 'approved' ? 'approved' : 'denied'} via xc_review`,
    reviewOperation: operation,
    ...(landedGateReceiptId !== undefined ? {
      gateReceiptPendingMessageId: undefined,
      gateReceiptMessageIds: appendGateReceiptMessageId(ledger, landedGateReceiptId),
    } : {}),
  });
  let result = await commitToolRequest(stateRoot, requestId, {
    requestBinding: {
      requestMessageId: previous.requestMessageId,
      requestFingerprint: previous.requestFingerprint,
    },
    allowedStates: expectedState === 'approved' ? ['pending', 'refused', 'denied', 'approved'] : ['pending', 'approved', 'refused', 'denied'],
    expected: {
      state: previous.state,
      decidedAt: previous.decidedAt,
      decidedBy: previous.decidedBy,
      decisionSource: previous.decisionSource,
      gateReceiptPendingMessageId: previous.gateReceiptPendingMessageId,
      reviewOperation: previous.reviewOperation,
    },
  }, (ledger) => {
    if (ledger.reviewOperation?.operationId === operation.operationId
      && ledger.reviewOperation.receiptConfirmed && matchesExpectedDecision(ledger)) return undefined;
    return patch(ledger);
  }, commitOptions).catch(() => ({ status: 'unreadable' as const, reason: 'read-failed' as const }));
  // A confirmed historical receipt does not prove the current ledger still carries that
  // decision. If an unchanged result is stale, force the state migration explicitly.
  if (result.status === 'unchanged' && !matchesExpectedDecision(result.ledger)) {
    const stale = result.ledger;
    result = await commitToolRequest(stateRoot, requestId, {
      expected: {
        state: stale.state,
        decidedAt: stale.decidedAt,
        decidedBy: stale.decidedBy,
        decisionSource: stale.decisionSource,
        reviewOperation: stale.reviewOperation,
      },
    }, patch, commitOptions).catch(() => ({ status: 'unreadable' as const, reason: 'read-failed' as const }));
  }
  if (result.status === 'closed') throw approvalClosedAfterWrite(requestId, approvalFile, result.ledger, false, fileWritten, operation);
  if (result.status === 'unreadable' || result.status === 'missing' || result.status === 'conflict') {
    throw approvalHalfCommit(requestId, approvalFile, result.status === 'conflict' ? result.ledger : previous, fileWritten);
  }
  const receiptMigrated = landedGateReceiptId === undefined
    || (result.ledger.gateReceiptPendingMessageId === undefined && result.ledger.gateReceiptMessageIds?.includes(landedGateReceiptId) === true);
  if (!matchesExpectedDecision(result.ledger) || !receiptMigrated) throw approvalHalfCommit(requestId, approvalFile, result.ledger, fileWritten);
  return { ledger: result.ledger, committed: result.status === 'committed' };
}

function receiptMatchesOperation(entry: TeamMessage, requestId: string, requester: string, operation: ToolReviewOperation): boolean {
  if (entry.id !== operation.receiptMessageId || entry.from !== 'engine' || entry.to !== requester) return false;
  try {
    const frame = JSON.parse(entry.content) as Record<string, unknown>;
    const expiresMatches = frame['expiresAt'] === (operation.decision === 'approved' ? operation.expiresAt : undefined)
      || (operation.decision === 'approved' && frame['expiresAt'] === undefined);
    return frame['type'] === 'approval_result'
      && frame['requestId'] === requestId
      && frame['decision'] === operation.decision
      && frame['decidedBy'] === operation.approvedBy
      && frame['decidedAt'] === operation.decidedAt
      && expiresMatches;
  } catch {
    return false;
  }
}

async function finishApprovalReceipt(
  stateRoot: string,
  teamId: string,
  requestId: string,
  approvalFile: string,
  previous: ToolRequestLedger,
  committed: boolean,
  operation: ToolReviewOperation,
  frame: ReturnType<typeof buildApprovalResult>,
): Promise<{ ledger: ToolRequestLedger; receiptId: string; audited: boolean }> {
  const alreadyConfirmed = previous.reviewOperation?.operationId === operation.operationId && previous.reviewOperation.receiptConfirmed;
  if (alreadyConfirmed) return { ledger: previous, receiptId: operation.receiptMessageId, audited: false };
  const receipt = createMessage('engine', previous.from, JSON.stringify(frame), { deliveryClaimedAt: operation.decidedAt });
  receipt.id = operation.receiptMessageId;
  let receiptLanded = false;
  try {
    const history = await readMailbox(stateRoot, teamId, previous.from);
    receiptLanded = history.some((entry) => receiptMatchesOperation(entry, requestId, previous.from, operation));
    if (!receiptLanded && operation.decision === 'approved' && operation.expiresAt <= Date.now()) {
      throw approvalNotificationClosed(requestId, approvalFile, previous, operation);
    }
    if (!receiptLanded) await appendMailboxLocked(stateRoot, teamId, previous.from, receipt);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if (operation.decision === 'approved' && operation.expiresAt <= Date.now()) {
      throw approvalNotificationClosed(requestId, approvalFile, previous, operation);
    }
    throw approvalNotificationPending(requestId, approvalFile, previous, operation);
  }
  const confirmation = await commitToolRequest(stateRoot, requestId, {
    expected: { reviewOperation: operation },
  }, (ledger) => ledger.reviewOperation?.operationId === operation.operationId
    ? { ...ledger, reviewOperation: { ...ledger.reviewOperation, receiptConfirmed: true } }
    : undefined).catch(() => ({ status: 'unreadable' as const, reason: 'read-failed' as const }));
  if (confirmation.status !== 'committed' && confirmation.status !== 'unchanged') {
    throw approvalNotificationPending(requestId, approvalFile, confirmation.status === 'conflict' ? confirmation.ledger : previous, operation);
  }
  return { ledger: confirmation.ledger, receiptId: receipt.id, audited: committed || previous.reviewOperation?.receiptConfirmed === false };
}

function approvalClosedAfterWrite(requestId: string, approvalFile: string, ledger: ToolRequestLedger, decisionCommitted: boolean, fileWritten: boolean, operation: ToolReviewOperation): ToolError {
  const matchesOperation = ledger.state === operation.decision
    && ledger.decidedAt === operation.decidedAt
    && ledger.decidedBy === operation.approvedBy
    && ledger.decisionSource === 'review'
    && ledger.reviewOperation?.operationId === operation.operationId;
  const receiptConfirmed = matchesOperation && ledger.reviewOperation?.receiptConfirmed === true;
  const message = matchesOperation
    ? receiptConfirmed
      ? `the decision for tool-transfer request "${requestId}" is committed and its notification was already confirmed; the decision window is closed, so no new receipt will be sent`
      : `the decision for tool-transfer request "${requestId}" is committed, but its window closed before notification confirmation; no historical success receipt will be sent — ask the requester to send a fresh request`
    : `the approval window for tool-transfer request "${requestId}" closed before its success notification could be sent; do not renew it — ask the requester to send a fresh request`;
  return new ToolError({
    error: 'approval_window_closed',
    requestId,
    approvalFile,
    ...(fileWritten ? { approvalFileWritten: true } : {}),
    ...(matchesOperation
      ? {
        decisionCommitted: true,
        ...(receiptConfirmed ? {} : { notificationPending: true }),
        receiptMessageId: operation.receiptMessageId,
      }
      : decisionCommitted ? { decisionCommitted: true, notificationPending: true } : { ledgerPendingRecovery: true }),
    ledgerState: ledger.state,
    message,
  });
}

/**
 * v0.7 C7（DESIGN-V0.7 §3.2）：审批轨执行体——approve/deny。
 *
 * approve：**仅现任 lead**（not_lead 闸，与 tools-team.ts 建员闸同口径；无 lead 时
 * 同拒并指引「先立 lead 或走文件轨」）；自批闸（lead 恰为 from/to 仍拒，§2.3——
 * 此时只能走文件轨）；批准窗缺省=请求剩余 ttl 且钳制 ≤ 请求窗。落地 = 写审批文件
 * （core/toolapproval.ts 同格式）+ 台账 approved + 审计 tool-approval + 向请求方
 * 回投 approval_result 通知帧（帧只做回执，授权效力在审批文件里）。
 *
 * deny：请求尚无有效批准时任何成员可拒；撤销已有有效批准仅现任 lead。
 *
 * 状态迁移口径（§3.1 同一套枚举）：approve 可从 pending/refused/denied/approved
 * 转入（后者写者胜，§10.3-4）；deny 从 pending/approved/refused 转入；isToolRequestApprovable
 * 为真的请求不被审批动作改写（已回答口径见该函数，expired 亦为真）。
 *
 * v0.7.2（C7-B6 修复）：不可审批请求在**写审批文件之前**就显式
 * 拒绝。旧实现在 mutate 里静默放弃台账迁移，却仍然落盘审批文件、照发
 * approval_result 回执并回报 ok（`ledgerState:"executed"`）——对已执行完的请求
 * 「再批准一次」在语义与通知上都造成混乱（裁决日志 c7b6.jsonl）。
 */
async function handleApprovalDecision(
  deps: ToolDeps,
  me: BoundIdentity,
  args: ReviewArgs,
  action: "approve" | "deny",
  connectionKey: string,
): Promise<ToolResult> {
  const { stateRoot } = deps;
  const requestId = args.id;
  if (requestId === undefined || requestId === "") {
    throw invalidParamsError(`action "${action}" requires "id" (the tool_request requestId)`);
  }
  return await withTeamLock(stateRoot, me.teamId, async () => {
    const team = await readTeam(stateRoot, me.teamId);
    if (team === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
    await requireCurrentMember(stateRoot, team, me, connectionKey, "team-axis");
    const now = Date.now();
    const ledger = await readToolRequest(stateRoot, requestId);
    if (ledger === undefined) {
      throw new ToolError({
        error: "tool_request_not_found",
        requestId,
        message: `no tool_request ledger for "${requestId}" — the request may have expired and been cleaned up`,
      });
    }
    const knownApprovalState = isToolRequestState(ledger.state);
    const pendingOperation = ledger.reviewOperation;
    if (knownApprovalState && !isToolRequestApprovable(ledger) && pendingOperation !== undefined && !pendingOperation.receiptConfirmed) {
      const approvalFile = ledger.approvalFile ?? approvalsFile(stateRoot, requestId);
      const matchesInvocation = pendingOperation.decision === (action === 'approve' ? 'approved' : 'denied')
        && pendingOperation.approvedBy === me.agentKey
        && pendingOperation.note === args.note;
      const read = matchesInvocation ? await readApprovalFile(stateRoot, requestId, ledger.approvalFile) : { status: 'missing' as const };
      if (read.status !== 'ok' || read.approval.requestId !== requestId || read.approval.tool !== ledger.tool
        || !operationMatchesApproval(pendingOperation, read.approval)) {
        throw new ToolError({
          error: 'request_already_finalized',
          requestId,
          ledgerState: ledger.state,
          decisionCommitted: true,
          notificationPending: true,
          receiptMessageId: pendingOperation.receiptMessageId,
          message: `tool-transfer request "${requestId}" is already final (state=${ledger.state}); its earlier decision notification cannot be recovered safely from the current approval file, so no retry will repair it — ask the requester to send a fresh request`,
        });
      }
      if (pendingOperation.decision === 'approved' && pendingOperation.expiresAt <= Date.now()) {
        throw new ToolError({
          error: 'request_already_finalized',
          requestId,
          ledgerState: ledger.state,
          decisionCommitted: true,
          notificationPending: true,
          receiptMessageId: pendingOperation.receiptMessageId,
          message: `the earlier approval for tool-transfer request "${requestId}" is committed, but its window closed before the success notification was confirmed; no historical success approval receipt will be sent — ask the requester to send a fresh request`,
        });
      }
      const finished = await finishApprovalReceipt(
        stateRoot, me.teamId, requestId, approvalFile, ledger, false, pendingOperation,
        buildApprovalResult(requestId, pendingOperation.decision, pendingOperation.approvedBy, pendingOperation.decidedAt,
          pendingOperation.decision === 'approved' ? pendingOperation.expiresAt : undefined),
      );
      if (finished.audited) await logEngineEvent(stateRoot, {
        event: 'tool-approval',
        teamId: me.teamId,
        requestId,
        decision: pendingOperation.decision,
        approvedBy: pendingOperation.approvedBy,
        from: ledger.from,
        to: ledger.to,
        tool: safeToolIdentifier(ledger.tool),
        approvalFile,
        ledgerState: finished.ledger.state,
        receiptMessageId: finished.receiptId,
      });
      return okResult(
        `The earlier ${pendingOperation.decision} notification for finalized tool-transfer request ${requestId} was recovered (state=${finished.ledger.state}).`,
        {
          action,
          axis: 'approval',
          requestId,
          decision: pendingOperation.decision,
          approvedBy: pendingOperation.approvedBy,
          approvalFile,
          ledgerState: finished.ledger.state,
          receiptMessageId: finished.receiptId,
          notificationRecovered: true,
        },
      );
    }
    // 终态闸（§3.1；v0.7.2 C7-B6）：不可审批请求不再接受任何审批动作
    // ——不写审批文件、不发回执、不改台账。无来源 refused 保守按已回答；门拒即使带结果也可重开。
    if (knownApprovalState && !isToolRequestApprovable(ledger)) {
      throw new ToolError({
        error: "request_already_finalized",
        requestId,
        ledgerState: ledger.state,
        message: `tool-transfer request "${requestId}" is already final (state=${ledger.state}); `
          + "an approval cannot be added after the request has been answered or has expired — "
          + "ask the requester to send a fresh request",
      });
    }

    // 纵深防御：正常读取已由 toolledger.ts 的 isLedgerShape 拒绝非法状态；
    // 若调用方绕过该读取校验，写文件前仍须拦住非本动作可迁移状态。
    const allowedStates: readonly ToolRequestState[] = TOOL_REQUEST_APPROVABLE_STATES;
    if (!allowedStates.includes(ledger.state)) {
      throw new ToolError({
        error: "approval_state_not_allowed",
        requestId,
        ledgerState: ledger.state,
        message: `tool-transfer request "${requestId}" cannot be ${action === "approve" ? "approved" : "denied"} from state ${ledger.state}`,
      });
    }

    for (const party of ["from", "to"] as const) {
      const memberKey = ledger[party];
      const member = team.members.find((candidate) => candidate.key === memberKey);
      if (member === undefined || (member.state ?? "ready") === "removed") {
        throw new ToolError({
          error: "request_party_not_member",
          requestId,
          party,
          memberKey,
          message: `tool-transfer request "${requestId}" ${party} "${memberKey}" is no longer an active team member; `
            + "the request cannot be approved or denied through the tool track",
        });
      }
    }

    if (ledger.approvalFileInvalid === true) {
      throw new ToolError({
        error: "invalid_approval_path",
        requestId,
        message: `tool-transfer request "${requestId}" has an invalid approvalFile field; ask the requester to send a fresh request`,
      });
    }
    assertCanonicalApprovalTarget(stateRoot, requestId, ledger.approvalFile);
    const approvalRead = await readApprovalFile(stateRoot, requestId, ledger.approvalFile);
    if (approvalRead.status === "malformed" && approvalRead.reason === "approval file malformed (not a regular file)") {
      throw new ToolError({
        error: "invalid_approval_path",
        requestId,
        message: `tool-transfer request "${requestId}" has a directory as its approvalFile; ask the requester to send a fresh request`,
      });
    }
    if (approvalRead.status === "unreadable") {
      throw new ToolError({
        error: "approval_file_unreadable",
        requestId,
        message: `the approval file for tool-transfer request "${requestId}" could not be read; no decision was written, retry after storage is available`,
      });
    }

    if (action === "approve") {
      // lead 闸（§3.2）。
      const leadKey = leadKeyOf(team);
      if (leadKey === null || leadKey === "" || leadKey !== me.agentKey) {
        throw new ToolError({
          error: "not_lead",
          leadKey,
          message: `only the current team lead can approve tool-transfer requests (lead=${leadKey ?? "none"}); `
            + 'ask the lead to run xc_review({action:"approve", axis:"approval", id:"' + requestId + '"}), '
            + "or write the approval file yourself (file track: .crosschat/approvals/" + requestId + ".json)",
        });
      }
      // 自批闸（§2.3/§3.2）：lead 恰为请求双方时仍拒——只能走文件轨（用户落盘）。
      if (me.agentKey === ledger.from || me.agentKey === ledger.to) {
        throw new ToolError({
          error: "self-approval refused",
          requestId,
          message: `you are the requester ("${ledger.from}") or the executor ("${ledger.to}") of this request; `
            + "an approval must come from the user or a third party (write the approval file directly)",
        });
      }
      const remaining = ledger.expiresAt - now;
      if (remaining <= 0) {
        throw new ToolError({
          error: "approval_window_closed",
          requestId,
          expiresAt: ledger.expiresAt,
          message: `request "${requestId}" already expired at ${new Date(ledger.expiresAt).toISOString()}; `
            + "ask the requester to send a fresh request",
        });
      }
      assertSafeRequestTool(requestId, ledger.tool);
      const binding = await checkToolRequestBinding(stateRoot, me.teamId, ledger);
      if (!binding.ok) {
        throw new ToolError({
          error: binding.reason,
          requestId,
          message: `tool-transfer request "${requestId}" cannot be approved (${binding.reason}); ask the requester to send a fresh request`,
        });
      }
      const landedGateReceiptId = await recoverLandedGateReceipt(stateRoot, me.teamId, requestId);
      await assertApprovalFileUnchanged(stateRoot, requestId, ledger.approvalFile, approvalRead);
      let checkedAt = Date.now();
      const requestedTtl = args.ttlMs;
      const plan = planApprovalDecision({
        request: { requestId, tool: ledger.tool, from: ledger.from, to: ledger.to, expiresAt: ledger.expiresAt },
        ledger,
        read: approvalRead,
        action,
        approvedBy: me.agentKey,
        note: args.note,
        ttlMs: requestedTtl,
        now: checkedAt,
      });
      if (plan.kind === 'conflict' || plan.kind === 'closed') throw approvalPlanError(requestId, plan.reason, plan.kind === 'closed' && plan.notificationPending === true, plan.kind === 'closed' && plan.decisionCommitted === true, plan.kind === 'closed' && plan.ledgerPendingRecovery === true);
      let ttlMs: number;
      let expiresAt: number;
      let clamped: boolean;
      if (plan.kind === 'recover' || plan.kind === 'replay') {
        checkedAt = plan.approval.decidedAt;
        expiresAt = plan.approval.expiresAt;
        ttlMs = expiresAt - checkedAt;
        clamped = requestedTtl !== undefined && requestedTtl > ttlMs;
      } else {
        ttlMs = plan.ttlMs;
        expiresAt = plan.expiresAt;
        clamped = plan.clamped;
      }
      const existing = plan.kind === 'recover' || plan.kind === 'replay' ? plan.approval : undefined;
      const initialApproval = existing ?? buildApprovalFile({
        requestId,
        decision: "approved",
        approvedBy: me.agentKey,
        decidedAt: checkedAt,
        expiresAt,
        tool: ledger.tool,
        ...(args.note !== undefined ? { note: args.note } : {}),
        reviewOperation: 'xc_review-v1',
      });
      const operation = operationForApproval(initialApproval, ledger);
      const identityChanged = existing !== undefined
        && ((existing.reviewOperationId !== undefined && existing.reviewOperationId !== operation.operationId)
          || (existing.reviewReceiptMessageId !== undefined && existing.reviewReceiptMessageId !== operation.receiptMessageId)
          || (existing.reviewOperationBinding !== undefined && existing.reviewOperationBinding !== approvalOperationBinding(existing)));
      const shouldWrite = existing === undefined || identityChanged;
      const approval = shouldWrite ? {
        ...initialApproval,
        reviewOperationId: operation.operationId,
        reviewReceiptMessageId: operation.receiptMessageId,
        reviewOperationBinding: approvalOperationBinding(initialApproval),
      } : initialApproval;
      const file = shouldWrite
        ? await writeApprovalFile(stateRoot, approval, ledger.approvalFile)
        : ledger.approvalFile ?? approvalsFile(stateRoot, requestId);
      await assertApprovalFileUnchanged(stateRoot, requestId, ledger.approvalFile, { status: 'ok', approval }, shouldWrite);
      if (approval.expiresAt <= Date.now()) throw approvalClosedAfterWrite(requestId, file, ledger, false, shouldWrite, operation);
      const committed = await commitApprovalDecision(stateRoot, requestId, file, ledger, "approved", landedGateReceiptId, operation, shouldWrite);
      if (approval.expiresAt <= Date.now()) throw approvalClosedAfterWrite(requestId, file, committed.ledger, true, shouldWrite, operation);
      const finished = await finishApprovalReceipt(
        stateRoot, me.teamId, requestId, file, committed.ledger, committed.committed, operation,
        buildApprovalResult(requestId, "approved", me.agentKey, checkedAt, expiresAt),
      );
      if (finished.audited) await logEngineEvent(stateRoot, {
        event: "tool-approval",
        teamId: me.teamId,
        requestId,
        decision: "approved",
        approvedBy: me.agentKey,
        from: ledger.from,
        to: ledger.to,
        tool: safeToolIdentifier(ledger.tool),
        expiresAt,
        approvalFile: file,
        ledgerState: finished.ledger.state,
        receiptMessageId: finished.receiptId,
        ...(clamped ? { approvalWindowClamped: true } : {}),
      });
      return okResult(
        `Tool-transfer request ${requestId} approved by lead "${me.agentKey}" (window ${ttlMs}ms until ${new Date(expiresAt).toISOString()}); `
          + `an approval_result receipt was sent to "${ledger.from}".`,
        {
          action,
          axis: "approval",
          requestId,
          decision: "approved",
          approvedBy: me.agentKey,
          expiresAt,
          approvalFile: file,
          ledgerState: finished.ledger.state,
          receiptMessageId: finished.receiptId,
          ...(clamped ? { approvalWindowClamped: true, requestedTtlMs: requestedTtl, requestRemainingMs: ledger.expiresAt - checkedAt } : {}),
        },
      );
    }

    // deny：pending / 无结果门拒 refused 任何成员可拒；撤销已有有效批准仅现任 lead。
    // The approval-file read is asynchronous: an expired window no longer requires lead revocation.
    const deniedAt = Date.now();
    if (ledger.expiresAt <= deniedAt) {
      if (approvalRead.status === 'ok'
        && approvalRead.approval.requestId === requestId
        && approvalRead.approval.decision === 'denied'
        && approvalRead.approval.approvedBy === me.agentKey
        && approvalRead.approval.tool === ledger.tool
        && approvalRead.approval.note === args.note) {
        const disclosure = approvalOperationDisclosure(approvalRead.approval, ledger);
        if (disclosure !== undefined) {
          const notificationPending = 'notificationPending' in disclosure && disclosure.notificationPending === true;
          const decisionCommitted = 'decisionCommitted' in disclosure && disclosure.decisionCommitted === true;
          const ledgerPendingRecovery = 'ledgerPendingRecovery' in disclosure && disclosure.ledgerPendingRecovery === true;
          throw approvalPlanError(requestId, 'approval_window_closed', notificationPending, decisionCommitted, ledgerPendingRecovery);
        }
      }
      throw new ToolError({
        error: "approval_window_closed",
        requestId,
        expiresAt: ledger.expiresAt,
        message: `request "${requestId}" already expired at ${new Date(ledger.expiresAt).toISOString()}; `
          + "ask the requester to send a fresh request",
      });
    }
    if (checkApproval(approvalRead, ledger, deniedAt).ok) {
      const leadKey = leadKeyOf(team);
      if (leadKey === null || leadKey === "" || leadKey !== me.agentKey) {
        throw new ToolError({
          error: "not_lead",
          leadKey,
          message: `only the current team lead can revoke an existing valid approval (lead=${leadKey ?? "none"})`,
        });
      }
    }
    assertSafeRequestTool(requestId, ledger.tool);
    const landedGateReceiptId = await recoverLandedGateReceipt(stateRoot, me.teamId, requestId);
    await assertApprovalFileUnchanged(stateRoot, requestId, ledger.approvalFile, approvalRead);
    let decidedAt = Date.now();
    const plan = planApprovalDecision({
      request: { requestId, tool: ledger.tool, from: ledger.from, to: ledger.to, expiresAt: ledger.expiresAt },
      ledger,
      read: approvalRead,
      action,
      approvedBy: me.agentKey,
      note: args.note,
      now: decidedAt,
    });
    if (plan.kind === 'conflict' || plan.kind === 'closed') throw approvalPlanError(requestId, plan.reason, plan.kind === 'closed' && plan.notificationPending === true, plan.kind === 'closed' && plan.decisionCommitted === true, plan.kind === 'closed' && plan.ledgerPendingRecovery === true);
    const existing = plan.kind === 'recover' || plan.kind === 'replay' ? plan.approval : undefined;
    if (existing !== undefined) decidedAt = existing.decidedAt;
    const initialApproval = existing ?? buildApprovalFile({
      requestId,
      decision: "denied",
      approvedBy: me.agentKey,
      decidedAt: plan.kind === 'create' || plan.kind === 'replace' ? plan.decidedAt : decidedAt,
      expiresAt: plan.kind === 'create' || plan.kind === 'replace' ? plan.expiresAt : decidedAt,
      tool: ledger.tool,
      ...(args.note !== undefined ? { note: args.note } : {}),
      reviewOperation: 'xc_review-v1',
    });
    const operation = operationForApproval(initialApproval, ledger);
    const identityChanged = existing !== undefined
      && ((existing.reviewOperationId !== undefined && existing.reviewOperationId !== operation.operationId)
        || (existing.reviewReceiptMessageId !== undefined && existing.reviewReceiptMessageId !== operation.receiptMessageId)
        || (existing.reviewOperationBinding !== undefined && existing.reviewOperationBinding !== approvalOperationBinding(existing)));
    const shouldWrite = existing === undefined || identityChanged;
    const approval = shouldWrite ? {
      ...initialApproval,
      reviewOperationId: operation.operationId,
      reviewReceiptMessageId: operation.receiptMessageId,
      reviewOperationBinding: approvalOperationBinding(initialApproval),
    } : initialApproval;
    const file = shouldWrite
      ? await writeApprovalFile(stateRoot, approval, ledger.approvalFile)
      : ledger.approvalFile ?? approvalsFile(stateRoot, requestId);
    await assertApprovalFileUnchanged(stateRoot, requestId, ledger.approvalFile, { status: 'ok', approval }, shouldWrite);
    if (ledger.expiresAt <= Date.now()) throw approvalClosedAfterWrite(requestId, file, ledger, false, shouldWrite, operation);
    const committed = await commitApprovalDecision(stateRoot, requestId, file, ledger, "denied", landedGateReceiptId, operation, shouldWrite);
    const finished = await finishApprovalReceipt(
      stateRoot, me.teamId, requestId, file, committed.ledger, committed.committed, operation,
      buildApprovalResult(requestId, "denied", me.agentKey, decidedAt),
    );
    if (finished.audited) await logEngineEvent(stateRoot, {
      event: "tool-approval",
      teamId: me.teamId,
      requestId,
      decision: "denied",
      approvedBy: me.agentKey,
      from: ledger.from,
      to: ledger.to,
      tool: safeToolIdentifier(ledger.tool),
      approvalFile: file,
      ledgerState: finished.ledger.state,
      receiptMessageId: finished.receiptId,
    });
    return okResult(
      `Tool-transfer request ${requestId} denied by "${me.agentKey}"; an approval_result receipt was sent to "${ledger.from}".`,
      {
        action,
        axis: "approval",
        requestId,
        decision: "denied",
        approvedBy: me.agentKey,
        approvalFile: file,
        ledgerState: finished.ledger.state,
        receiptMessageId: finished.receiptId,
      },
    );
  });
}

/** v0.7 C7（§3.2）：axis:"approval" 待批清单——台账 pending 且无审批文件的请求。
 *  身份闸已由 handleReview 的 identityStore.require 承担（本清单不跨人）。
 *  旧自定义路径始终保留并行披露真实读取状态，不因文件存在、畸形或拒绝而消失。
 *
 *  v0.7.2（C7-B7 修复）：已过 expiresAt 的 pending **不进可批清单**（旧实现照列，
 *  附 remainingTtlMs:0 与 approveHow，按建议 approve 只得到 approval_window_closed
 *  ——观测面误导，裁决日志 c7b7.jsonl）。这类请求单列为「等待 sweeper 标记 expired」
 *  的计数说明，不附任何批准指引。 */
async function listApprovalQueue(deps: ToolDeps, teamId: string): Promise<ToolResult> {
  const rows: Array<Record<string, unknown>> = [];
  let lapsed = 0;
  let unreadableLedgers = 0;
  const unreadableLedgerReasons = { readFailed: 0, malformed: 0 };
  let pending: Awaited<ReturnType<typeof listPendingToolRequests>>;
  try {
    pending = await listPendingToolRequests(deps.stateRoot, {
      quiet: true,
      failOnUnavailable: true,
      onUnreadable: (_requestId, reason) => {
        unreadableLedgers += 1;
        if (reason === 'read-failed') unreadableLedgerReasons.readFailed += 1;
        else unreadableLedgerReasons.malformed += 1;
      },
    });
  } catch (error) {
    if (error instanceof ToolRequestListUnavailableError) {
      throw new ToolError({
        error: "approval_queue_unavailable",
        message: "the tool request ledger directory could not be read; the approval queue is unavailable",
      });
    }
    throw error;
  }
  for (const l of pending) {
    const canonicalPath = l.approvalFile === undefined
      || isCanonicalApprovalPath(deps.stateRoot, l.requestId, l.approvalFile);
    const approvalPresence = l.approvalFileInvalid === true || !canonicalPath
      ? undefined
      : await approvalFilePresence(deps.stateRoot, l.requestId, l.approvalFile);
    // 旧自定义路径只读一次：存在性、状态与可批性必须来自同一份结果。
    const legacyRead = l.approvalFileInvalid !== true && !canonicalPath
      ? await readApprovalFile(deps.stateRoot, l.requestId, l.approvalFile)
      : undefined;
    const pathInvalid = l.approvalFileInvalid === true || approvalPresence === 'directory'
      || (legacyRead?.status === 'malformed' && legacyRead.reason === 'approval file malformed (not a regular file)');
    const approvalUnreadable = approvalPresence === 'unreadable' || legacyRead?.status === 'unreadable';
    if (!pathInvalid && canonicalPath && approvalPresence === 'file') continue;
    let binding: Awaited<ReturnType<typeof checkToolRequestBinding>>;
    try {
      binding = await checkToolRequestBinding(deps.stateRoot, teamId, l, { quiet: true });
    } catch {
      binding = { ok: false, reason: 'request_binding_mismatch' };
    }
    // 全部异步检查完成后再取裁决时刻，清单不能展示已经关闭的批准窗。
    const rowNow = Date.now();
    if (l.expiresAt <= rowNow) {
      lapsed += 1;
      continue;
    }
    const bindingReason = pathInvalid
      ? 'invalid_approval_path'
      : approvalUnreadable
        ? 'approval_file_unreadable'
        : !isSafeToolIdentifier(l.tool)
          ? 'unsafe_tool_identifier'
          : binding.ok ? undefined : binding.reason;
    const approvable = !pathInvalid && !approvalUnreadable && binding.ok && isSafeToolIdentifier(l.tool);
    rows.push({
      requestId: l.requestId,
      from: l.from,
      to: l.to,
      tool: safeToolIdentifier(l.tool),
      reason: safeToolRequestReason(l.reason),
      createdAt: l.createdAt,
      expiresAt: l.expiresAt,
      remainingTtlMs: Math.max(0, l.expiresAt - rowNow),
      approvable,
      ...(bindingReason !== undefined ? { bindingReason } : {}),
      approveHow: approvalUnreadable
        ? canonicalPath
          ? "approval file is temporarily unreadable: restore storage access and retry the same list or decision"
          : "legacy custom approval path: file-track repair is required; the tool track neither writes nor migrates it; restore storage access and retry"
        : !approvable
        ? "request cannot be approved in its current form: ask the requester to send a fresh request"
        : canonicalPath
        ? 'xc_review({action:"approve", axis:"approval", id:"' + l.requestId + '"}) (lead only), '
          + "or write the approval file " + approvalsFile(deps.stateRoot, l.requestId)
        : "legacy custom approval path: file-track repair is required; the tool track neither writes nor migrates it",
      ...(pathInvalid ? {
        ...(typeof l.approvalFile === 'string' ? { approvalFile: l.approvalFile } : {}),
        approvalPathCanonical: l.approvalFileInvalid !== true && canonicalPath,
        approvalPathStatus: 'malformed',
      } : legacyRead !== undefined ? {
        approvalFile: l.approvalFile,
        approvalPathCanonical: false,
        approvalPathStatus: legacyRead.status,
        ...(legacyRead.status === "ok" ? { approvalDecision: legacyRead.approval.decision } : {}),
      } : approvalUnreadable ? {
        approvalFile: l.approvalFile ?? approvalsFile(deps.stateRoot, l.requestId),
        approvalPathCanonical: canonicalPath,
        approvalPathStatus: 'unreadable',
      } : {}),
    });
  }
  rows.sort((a, b) => (a["createdAt"] as number) - (b["createdAt"] as number));
  const lines = rows.map((r) =>
    `- ${r["requestId"]} from ${r["from"]} → ${r["to"]} tool=${r["tool"]} 剩余 ${Math.round((r["remainingTtlMs"] as number) / 1000)}s：${r["reason"]}`
      + (r["bindingReason"] !== undefined
        ? `；不可批准（${r["bindingReason"]}），${r["bindingReason"] === "approval_file_unreadable" ? "请恢复存储后重试" : "需请求方重发"}`
        : "")
      + (r["approvalPathStatus"] !== undefined
        ? `；${r["approvalPathCanonical"] === false ? "legacy " : ""}审批路径=${r["approvalPathStatus"]}${r["approvalDecision"] !== undefined ? `（${r["approvalDecision"]}）` : ""}`
        : ""),
  );
  const lapsedNote = lapsed > 0
    ? `\n（另有 ${lapsed} 条已过 expiresAt、尚未被 sweeper 标记 expired 的请求，不在可批清单内；批准窗已关，需请求方重发）`
    : "";
  const unreadableNotes: string[] = [];
  if (unreadableLedgerReasons.readFailed > 0) {
    unreadableNotes.push(`另有 ${unreadableLedgerReasons.readFailed} 条台账因文件读取失败未能检查，未写入审计；请检查存储权限或 I/O 后重试`);
  }
  if (unreadableLedgerReasons.malformed > 0) {
    unreadableNotes.push(`另有 ${unreadableLedgerReasons.malformed} 条损坏台账已跳过，未写入审计；需请求方重发`);
  }
  const unreadableNote = unreadableNotes.length > 0 ? `\n（${unreadableNotes.join('；')}）` : "";
  return okResult(
    rows.length === 0
      ? `没有待批准的转办请求（tool_request ledger pending 且无审批文件）。${lapsedNote}${unreadableNote}`
      : `转办待批清单（${rows.length} 条）：\n${lines.join("\n")}${lapsedNote}${unreadableNote}`,
    {
      action: "list", axis: "approval", count: rows.length, rows,
      ...(lapsed > 0 ? { lapsedWindowClosed: lapsed } : {}),
      ...(unreadableLedgers > 0 ? { unreadableLedgers, unreadableLedgerReasons: { ...unreadableLedgerReasons } } : {}),
    },
  );
}

/** xc_review 主处理器（注册器由 registerReviewTools 挂进 server + dispatcher）。 */
export async function handleReview(deps: ToolDeps, args: ReviewArgs, connectionKey: string): Promise<ToolResult> {
  const action = args.action ?? "list";
  const axis = args.axis ?? "all";
  const services = getPeerServices(deps);
  // 身份闸（§2.8）：审阅的是**本连接身份自己**的 held 队列——未注册连接一律
  // not_registered（与旧入站审阅契约一致；peer 轴 services.review
  // 内部同样要求已注册）。审批面的 lead 闸是 v0.7 新增的唯一角色约束（§3.2）。
  const me = identityStore.require(connectionKey);

  // v0.7 C7（§3.2）：审批轨——approve/deny 与 axis:"approval" 待批清单。
  if (action === "approve" || action === "deny") {
    if (axis !== "all" && axis !== "approval") {
      throw invalidParamsError(`action "${action}" requires axis:"approval" (or omitted axis)`);
    }
    return await handleApprovalDecision(deps, me, args, action, connectionKey);
  }
  if (axis === "approval") {
    // axis:"approval" 只服务 list（待批清单）与 approve/deny（上面已分支）——
    // accept/discard 走错轴显式报错，不静默按空队列执行。
    if (action !== "list") {
      throw invalidParamsError(`axis:"approval" only supports action:"list"|"approve"|"deny" (got ${JSON.stringify(action)})`);
    }
    return await listApprovalQueue(deps, me.teamId);
  }

  // 显式空数组是入口级零操作：不读队列、不调用修改服务、不写审计。
  if ((action === "accept" || action === "discard") && args.ids !== undefined && args.ids.length === 0) {
    return okResult("Held inbox: explicit empty ids selected no messages; no axis was modified.", {
      action, axis, count: 0, messages: [],
      team: { action, count: 0, messages: [] }, peer: undefined,
    });
  }

  // 两轴 held 清单（list/路由都需要）。队内读取前后均在锁内核对当前持有者。
  let teamHeld: TeamMessage[] = [];
  let teamError: { error: string; message: string } | undefined;
  if (axis === "all" || axis === "team") {
    try {
      teamHeld = await withTeamLock(deps.stateRoot, me.teamId, async () => {
        const before = await readTeam(deps.stateRoot, me.teamId);
        if (before === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
        await requireCurrentMember(deps.stateRoot, before, me, connectionKey, "team-axis");
        const held = await readHeldMessages(deps.stateRoot, me.teamId, me.agentKey);
        const after = await readTeam(deps.stateRoot, me.teamId);
        if (after === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
        await requireCurrentMember(deps.stateRoot, after, me, connectionKey, "team-axis");
        return held;
      });
    } catch (err) {
      const error = err instanceof ToolError ? String(err.payload["error"] ?? "team_review_failed") : "team_review_failed";
      teamError = { error, message: err instanceof Error ? err.message : String(err) };
    }
  }

  // A captured team identity failure precedes peer listing/routing: no peer read or
  // mutation may mask it, and an explicit peer id cannot bypass the stale-holder gate.
  if (isTeamIdentityError(teamError)) {
    return errorResult({ error: teamError!.error, message: teamError!.message });
  }
  let peerView: Awaited<ReturnType<typeof services.review>> | undefined;
  let peerError: { error: string; message: string } | undefined;
  if (axis === "all" || axis === "peer") {
    try {
      peerView = await services.review({ action: "list" });
    } catch (err) {
      // peer 轴未注册（同连接只注册了队内轴）→ not_registered：正常态，
      // 队内侧照常给出（两轴存储独立）。
      peerError = {
        error: err instanceof ToolError ? String((err as ToolError).payload["error"] ?? "peer_review_failed") : "peer_review_failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (action === "list") {
    const teamRows = teamHeld.map((m) => ({ axis: "team" as const, msgId: m.id, from: m.from, ts: m.ts }));
    const peerRows = (peerView?.held ?? []).map((h) => ({ axis: "peer" as const, msgId: h.msgId, from: h.from, ts: h.ts }));
    const rows = [...teamRows, ...peerRows];
    const lines = rows.length === 0
      ? []
      : rows.map((r) => `- [${r.axis}] ${r.msgId} from ${r.from}${r.ts !== undefined ? ` @ ${new Date(r.ts).toISOString()}` : ""}`);
    const corruptedNote = (peerView?.corrupted?.length ?? 0) > 0
      ? `；⚠ peer 暂存区 ${peerView!.corrupted!.length} 条损坏（structured.corrupted）`
      : "";
    const axisNotes: string[] = [];
    if (axis === "peer") axisNotes.push("team 轴未选");
    if (axis === "team") axisNotes.push("peer 轴未选");
    if (teamError !== undefined) axisNotes.push(`team 轴不可用（${teamError.error}）`);
    if (peerError !== undefined) axisNotes.push(`peer 轴不可用（${peerError.error}）`);
    return okResult(
      `Held inbox: ${teamHeld.length} team message(s), ${peerView?.held.length ?? 0} peer message(s) awaiting review.${corruptedNote}`
        + (axisNotes.length > 0 ? `；${axisNotes.join("；")}` : ""),
      {
        action,
        axis,
        count: rows.length,
        rows,
        // 兼容键（旧入站审阅的 list 形状：count + messages）。
        messages: rows,
        team: { count: teamHeld.length, messages: teamHeld.map(heldMessageForResponse) },
        peer: peerView !== undefined ? { held: peerView.held, ...(peerView.corrupted !== undefined ? { corrupted: peerView.corrupted } : {}) } : undefined,
        ...(peerError !== undefined ? { peerError } : {}),
        ...(teamError !== undefined ? { teamError } : {}),
      },
    );
  }

  // accept/discard：ids 路由到两轴分别执行；摘要行按各轴结果如实合并。
  const routed = routeIds(
    { ...args, ids: args.ids },
    teamHeld.map((m) => m.id),
    (peerView?.held ?? []).map((h) => h.msgId),
  );
  if (args.ids !== undefined) {
    const teamSet = new Set(teamHeld.map((m) => m.id));
    const peerSet = new Set((peerView?.held ?? []).map((h) => h.msgId));
    const missingTeam = routed.teamIds.find((id) => !teamSet.has(id));
    const missingPeer = routed.peerIds.find((id) => !peerSet.has(id));
    if (missingTeam !== undefined || missingPeer !== undefined) {
      const id = missingTeam ?? missingPeer;
      throw new ToolError({ error: "unknown_id", id, message: `held message "${id}" was not found on the selected axis` });
    }
  }
  const teamSelected = axis === "all" || axis === "team";
  const peerSelected = axis === "all" || axis === "peer";
  const teamGate = teamSelected && (args.ids === undefined || routed.teamIds.length > 0);
  const peerGate = peerSelected && (args.ids === undefined || routed.peerIds.length > 0);
  let teamResult: { action: string; count: number; messages: TeamMessage[] } | undefined;
  let teamActionResult: ToolResult | undefined;
  if (teamGate) {
    try {
      const moved = await withTeamLock(deps.stateRoot, me.teamId, async () => {
        const team = await readTeam(deps.stateRoot, me.teamId);
        if (team === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
        await requireCurrentMember(deps.stateRoot, team, me, connectionKey, "team-axis");
        return action === "accept"
          ? acceptHeldMessages(deps.stateRoot, me.teamId, me.agentKey, routed.teamIds, Date.now())
          : discardHeldMessages(deps.stateRoot, me.teamId, me.agentKey, routed.teamIds);
      });
      await logEngineEvent(deps.stateRoot, {
        event: "inbound-review",
        teamId: me.teamId,
        agentKey: me.agentKey,
        action,
        count: moved.length,
      });
      teamResult = { action, count: moved.length, messages: moved as TeamMessage[] };
    } catch (err) {
      if (err instanceof ToolError && ["identity_stale", "member_removed", "not_a_member"].includes(String(err.payload["error"]))) throw err;
      teamError = { error: err instanceof LockBusyError ? "busy" : "team_review_failed", message: err instanceof Error ? err.message : String(err) };
    }
  }
  let peerActionResult: Awaited<ReturnType<typeof services.review>> | undefined;
  if (peerGate) {
    try {
      peerActionResult = await services.review({
        action,
        ...(args.ids !== undefined ? { ids: routed.peerIds } : {}),
      });
    } catch (err) {
      const code = err instanceof ToolError ? String((err as ToolError).payload["error"] ?? "peer_review_failed") : "peer_review_failed";
      // peer 轴未注册 = 信息性跳过（本连接只注册了队内轴；两轴存储独立）——
      // 不算失败（旧入站审阅只碰队内轴，accept/discard 语义不回退）。
      peerError = code === "not_registered"
        ? { error: code, message: "peer axis not registered on this connection; skipped" }
        : { error: code, message: err instanceof Error ? err.message : String(err) };
    }
  }

  const teamMovedCount = teamResult?.count ?? 0;
  const teamResponse = teamResult === undefined
    ? undefined
    : { ...teamResult, messages: teamResult.messages.map(heldMessageForResponse) };
  const peerSummary = peerActionResult !== undefined ? renderReviewSummary(peerActionResult) : "peer 轴不可用";
  const failNotes: string[] = [];
  if (teamError !== undefined) failNotes.push(`team 轴失败：${teamError.error}（${teamError.message}）`);
  if (peerError !== undefined && peerError.error !== "not_registered") {
    failNotes.push(`peer 轴失败：${peerError.error}（${peerError.message}）`);
  }
  if (failNotes.length > 0) {
    return errorResult({ error: "review_partial_failure", team: teamResponse, peer: peerActionResult, failures: failNotes });
  }
  return okResult(
    `Held inbox: ${teamMovedCount} team message(s) ${action === "accept" ? "accepted into your mailbox" : "discarded"}; peer axis: ${peerSummary}`,
    {
      action,
      axis,
      // 兼容键（旧入站审阅的 accept/discard 形状：count + messages）。
      count: teamMovedCount,
      messages: teamResponse?.messages ?? [],
      team: teamResponse ?? { action, count: 0, messages: [] },
      peer: peerActionResult,
    },
  );
}

/** 兼容出口：runCore 错误映射（旧 guards.test 直接驱动的同款口径）。 */
export function mapReviewError(err: unknown): ToolResult {
  if (err instanceof LockBusyError) return errorResult(err.toStructured());
  if (err instanceof ToolRequestUpdateUnavailableError) {
    return errorResult({
      error: 'approval_ledger_unavailable',
      requestId: err.requestId,
      approvalFileWritten: false,
      message: 'the tool request ledger could not be verified before the approval decision; no decision was written, retry after storage is available',
    });
  }
  return mapToolError(err);
}

void runCore;


// ---------------------------------------------------------------------------
// SDK 接线（FamilyRegistrar 形态；server.ts 持有 PrimaryRegistry）
// ---------------------------------------------------------------------------

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolCore } from "./core.js";
import type { ToolDeps as _TD, PrimaryRegistry } from "./core.js";
import { connectionKeyOf } from "./identity.js";

/** 注册 xc_review（入站审阅两轴合一；hold 是可选配置，日常路径不出现）。 */
export function registerReviewTools(
  server: McpServer,
  deps: _TD,
  _core: ToolCore,
  registry: PrimaryRegistry,
): void {
  const description = "Review this session inbound-held messages on team and peer axes. list (default) selects axes; omitted ids means all on each selected axis, while ids:[] is a zero-operation, zero-audit no-op. axis=\"approval\" lists pending tool-transfer requests awaiting authorization. action=\"approve\"|\"deny\" with id:<requestId> writes only the canonical approvals/<requestId>.json: approve requires current lead; deny allows any current member unless revoking a valid approval, which requires current lead. Answered requests cannot reopen; legacy custom paths remain readable but reject tool-track writes. Approval and request windows, tool binding, strict paths and current ledger facts are revalidated before commit; failures disclose whether a file was written, the ledger committed or notification remains pending. Hold is optional (XC_INBOUND_MODE / XC_CROSSCHAT_INBOUND), defaults to accept, and is not part of the daily path.";
  const handler = async (args: Record<string, unknown>, extra: unknown): Promise<ToolResult> => {
    // 与旧 registerSecurityTools 同口径：handler 边界永不抛出（ToolError/LockBusy
    // 一律映射为 isError 信封——guards.test 的未注册断言依赖此契约）。
    try {
      return await handleReview(deps, args as unknown as ReviewArgs, connectionKeyOf(extra));
    } catch (err) {
      return mapReviewError(err);
    }
  };
  server.tool("xc_review", description, ReviewShape, handler);
  registry.set("xc_review", { description, shape: ReviewShape, handler });
}
