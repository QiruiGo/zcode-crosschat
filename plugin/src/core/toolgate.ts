/**
 * v0.7 C6/C7（DESIGN-V0.7 §2.7/§3，M2）：审批门（approval gate）——插件侧确定性
 * 校验 + 两个读取面共用的渲染门。
 *
 * 为什么门在读取面（E4 §7.1 实测「传得到、收不到」+ R2）：审批门下沉到插件侧后，
 * 挂在**两个读取面共用的帧渲染函数**上——inbox 消费（xc_read scope:"inbox"）与
 * mail 历史分页（xc_read scope:"mail"）都先过本模块的 {@link gateToolRequestRender}：
 * - 未放行的 tool_request 在两侧都被转成遮蔽占位，**原始帧全文不进模型注入面**
 *   （mail 路的原文旁路由此修掉：v0.6.1 的 xc_mail_read 直接 paginateText 原始
 *   content，无门）；
 * - tool_request 帧一律不唤醒投递（发送侧强制，tools-relay.ts）——wake prompt 的
 *   正文由调用方 ticket 原样携带（engine/wake.ts bodyText=req.ticket），任何
 *   delivered="wake" 的 relay 都把全文带进 prompt，只禁 urgent 挡不住（§2.2）；
 * - 台账缺失/不可读 → fail-closed 遮蔽（安全方向；审批原子写，丢失概率极低，
 *   遮蔽代价仅是「重新批准」）。
 *
 * 门只对 `type:"tool_request"` 帧生效；其他帧/chat 早返回原路径（零影响）。
 *
 * 侧效应纪律（§2.7）：首次门拒（状态迁移发生）才回投请求方 + 通知 lead + 审计；
 * 已处于拒绝态的复读只出遮蔽占位（mail 路可重复触发门，防回投风暴）。
 * v0.7.2（F-01）：拒绝态复读前先重读审批文件——合法批准文件使台账迁回 approved
 * （写者胜），这也是一次状态迁移，同样只审计不回投（请求方已收到过首拒回执，
 * 执行结果会照常回投）。
 *
 * @module core/toolgate
 */
import { appendMailboxLocked, createMessage, readMailbox, readMailboxQuiet } from './mailbox.js';
import { logEngineEvent } from './log.js';
import { leadKeyOf, readTeam } from './teamstate.js';
import {
  appendGateReceiptMessageId,
  createToolRequest,
  readToolRequest,
  readToolRequestStatus,
  ToolRequestUpdateUnavailableError,
  toolRequestFingerprint,
  transitionToolRequest,
  updateToolRequest,
  type ToolRequestLedger,
  type ToolRequestState,
} from './toolledger.js';
import {
  checkApproval,
  isToolRequestAnswered,
  isToolRequestFirstRefusable,
  readApprovalFile,
} from './toolapproval.js';
import {
  buildApprovalRequest,
  buildRefusedToolResult,
  parseToolFrameType,
  REQUEST_ID_RE,
  safeToolIdentifier,
  type ToolRequestFrame,
} from './toolrelay.js';
import { planApprovalDecision } from './approval-decision.js';
import { approvalsFile } from './paths.js';
import { sanitizeKey, scanTextSecrets } from './sanitize.js';
import type { TeamMessage } from './types.js';

export interface ToolGateContext {
  stateRoot: string;
  teamId: string;
  /** 读取者成员键（执行方候选；必须 === 台账.to）。 */
  readerKey: string;
  now: number;
  /** 调用方是否已持该团队锁；决定门内回执使用锁内还是自动追加形态。 */
  teamLockHeld: true;
}

export type ToolGateOutcome = 'pass' | 'refuse';

/**
 * v0.10.12-03: side-effect-free result authorization, called with the team lock held.
 * A ledger's approved state is not an authorization by itself: the current approval
 * file and both windows are revalidated before any result mailbox append.
 */
export async function validateToolResultSubmission(
  stateRoot: string,
  ledger: ToolRequestLedger,
  options: { teamId?: string; requireRequestEnvelope?: boolean } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (ledger.approvalFileInvalid === true) return { ok: false, reason: 'request binding mismatch' };
  if (typeof ledger.requestMessageId !== 'string' || ledger.requestMessageId === ''
    || typeof ledger.requestFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(ledger.requestFingerprint)) {
    return { ok: false, reason: 'request binding missing' };
  }
  if (options.requireRequestEnvelope === true) {
    if (options.teamId === undefined) return { ok: false, reason: 'request binding missing' };
    const binding = await checkToolRequestBinding(stateRoot, options.teamId, ledger);
    if (!binding.ok) return binding;
  }
  if (Date.now() > ledger.expiresAt) return { ok: false, reason: 'request expired' };
  const answered = isToolRequestAnswered(ledger);
  if (ledger.state !== 'approved' && !answered) return { ok: false, reason: 'request not approved' };
  const read = await readApprovalFile(stateRoot, ledger.requestId, ledger.approvalFile);
  // Binding and approval-file I/O may outlive either window; sample only after
  // the authoritative file has returned, with the request boundary checked first.
  const checkedAt = Date.now();
  if (checkedAt > ledger.expiresAt) return { ok: false, reason: 'request expired' };
  const verdict = checkApproval(
    read,
    { requestId: ledger.requestId, tool: ledger.tool, from: ledger.from, to: ledger.to, expiresAt: ledger.expiresAt },
    checkedAt,
  );
  return verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason };
}

/** 审批/读取/回投共用请求实例绑定核对；信封缺失或摘要不同均不放行。 */
export async function checkToolRequestBinding(
  stateRoot: string,
  teamId: string,
  ledger: ToolRequestLedger,
  options: { quiet?: boolean } = {},
): Promise<{ ok: true } | { ok: false; reason: 'request_binding_missing' | 'request_binding_mismatch' }> {
  if (ledger.approvalFileInvalid === true) return { ok: false, reason: 'request_binding_mismatch' };
  if (typeof ledger.requestMessageId !== 'string' || ledger.requestMessageId === ''
    || typeof ledger.requestFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(ledger.requestFingerprint)) {
    return { ok: false, reason: 'request_binding_missing' };
  }
  const mailbox = options.quiet === true
    ? await readMailboxQuiet(stateRoot, teamId, ledger.to)
    : { messages: await readMailbox(stateRoot, teamId, ledger.to) };
  const envelope = mailbox.messages.find((entry) => entry.id === ledger.requestMessageId);
  if (envelope === undefined || envelope.from !== ledger.from || envelope.to !== ledger.to) {
    return { ok: false, reason: 'request_binding_mismatch' };
  }
  try {
    const frame = readRequestShape(envelope.content);
    if (frame === undefined || frame.requestId !== ledger.requestId || frame.from !== ledger.from
      || frame.tool !== ledger.tool
      || toolRequestFingerprint(envelope.content) !== ledger.requestFingerprint) {
      return { ok: false, reason: 'request_binding_mismatch' };
    }
  } catch {
    return { ok: false, reason: 'request_binding_mismatch' };
  }
  return { ok: true };
}

/**
 * v0.10.13: 团队锁内只读核对首拒回执的半提交并返回待迁移号。
 * 预分配号本身不是送达证明，只有实际信封存在时才可由调用方与裁决合并迁移；
 * 本函数不写台账，批准窗最终判断前调用不会产生关窗写账。
 */
export async function recoverLandedGateReceipt(stateRoot: string, teamId: string, requestId: string): Promise<string | undefined> {
  const result = await readToolRequestStatus(stateRoot, requestId);
  if (result.unreadable !== undefined) {
    await logEngineEvent(stateRoot, { event: 'tool-ledger-unreadable', requestId, reason: result.unreadable });
    throw new ToolRequestUpdateUnavailableError(result.unreadable, requestId);
  }
  const ledger = result.ledger;
  const pending = ledger?.gateReceiptPendingMessageId;
  if (ledger === undefined || pending === undefined) return undefined;
  const history = await readMailbox(stateRoot, teamId, ledger.from);
  if (!history.some((entry) => entry.id === pending)) return undefined;
  return pending;
}

export interface ToolGateRenderResult {
  gate: ToolGateOutcome;
  requestId?: string;
  /** 裁决时的台账状态；台账缺失/帧畸形时为 'unknown'（fail-closed）。 */
  state?: ToolRequestState | 'unknown';
  reason?: string;
  /** 两个读取面共用的最终渲染文本：遮蔽占位，或「APPROVAL VERIFIED」头 + 全文。 */
  text: string;
  /** 本次门是否发生了台账状态迁移（首次拒/首次放行记账）。 */
  transitioned: boolean;
}

// ---------------------------------------------------------------------------
// 渲染文本（单一事实源；mcp 面不重复实现）
// ---------------------------------------------------------------------------

/** 遮蔽占位（§2.7）：带 requestId/state/reason，请求方可自勘，不出正文。 */
export function maskedToolRequestText(requestId: string | undefined, state: ToolRequestState | 'unknown', reason: string): string {
  const id = requestId ?? '(unparseable)';
  return `[gated tool_request ${id}: state=${state} —— 未放行，正文不可见（${reason}）]`;
}

/** 放行头（§2.7）：APPROVAL VERIFIED + 台账事实，随后接请求全文。 */
export function approvedToolRequestText(requestId: string, tool: string, approvedBy: string | undefined, content: string): string {
  const normalized = approvedBy === undefined ? '' : sanitizeKey(approvedBy);
  const by = normalized !== '' && normalized.length <= 48 && normalized === approvedBy?.trim().toLowerCase()
    && scanTextSecrets(approvedBy ?? '').length === 0
    && /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(normalized)
    ? normalized : undefined;
  return [
    `[CrossChat APPROVAL VERIFIED requestId=${requestId} tool=${safeToolIdentifier(tool)}${by === undefined ? '' : ` approvedBy=${by}`} —— 以下为已放行的转办请求全文]`,
    content,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 帧形状的最小读取（门只需要 requestId/from/tool；完整校验在发送侧）
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRequestShape(content: string): ToolRequestFrame | undefined {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value['type'] !== 'tool_request') return undefined;
  if (typeof value['requestId'] !== 'string' || typeof value['from'] !== 'string' || typeof value['tool'] !== 'string') {
    return undefined;
  }
  return value as unknown as ToolRequestFrame;
}

// ---------------------------------------------------------------------------
// 侧效应（首次拒 / lead 待批通知）
// ---------------------------------------------------------------------------

/** 回投请求方一帧 tool_result{refused,reason}（§2.6/§2.7；from=执行方）。 */
function createRefusalReceipt(ctx: ToolGateContext, ledger: ToolRequestLedger, reason: string): TeamMessage {
  const frame = buildRefusedToolResult(ledger.requestId, ledger.tool, ledger.to, reason, ctx.now);
  return createMessage(ledger.to, ledger.from, JSON.stringify(frame), { deliveryClaimedAt: ctx.now });
}

async function replyRefusal(
  ctx: ToolGateContext,
  ledger: ToolRequestLedger,
  reason: string,
  receipt: TeamMessage = createRefusalReceipt(ctx, ledger, reason),
): Promise<string> {
  await appendMailboxLocked(ctx.stateRoot, ctx.teamId, ledger.from, receipt);
  return receipt.id;
}

/** 无审批时向 lead 发待批通知（§3.1；只通知不带授权语义；一次性，approvalNotifiedAt 记档）。 */
async function notifyLeadApprovalRequest(
  ctx: ToolGateContext,
  ledger: ToolRequestLedger,
): Promise<string | undefined> {
  const team = await readTeam(ctx.stateRoot, ctx.teamId);
  const leadKey = team !== undefined ? leadKeyOf(team) : null;
  if (leadKey === null || leadKey === '') return undefined;
  const approveHow =
    `write the approval file ${approvalsFile(ctx.stateRoot, ledger.requestId)} `
    + `({requestId, decision:"approved", approvedBy, decidedAt, expiresAt, tool}) `
    + `or call xc_review({action:"approve", axis:"approval", id:"${ledger.requestId}"})`;
  const frame = buildApprovalRequest(ledger.requestId, ledger.from, ledger.tool, ledger.reason, ledger.expiresAt, approveHow);
  const msg = createMessage('engine', leadKey, JSON.stringify(frame), { deliveryClaimedAt: ctx.now });
  await appendMailboxLocked(ctx.stateRoot, ctx.teamId, leadKey, msg);
  await logEngineEvent(ctx.stateRoot, {
    event: 'tool-approval-request',
    teamId: ctx.teamId,
    requestId: ledger.requestId,
    to: leadKey,
    messageId: msg.id,
  });
  return msg.id;
}

// ---------------------------------------------------------------------------
// 共享渲染门（inbox/mail 双路共用；纯帧类型早返回）
// ---------------------------------------------------------------------------

/**
 * 对一条邮箱消息跑审批门并给出渲染文本。
 *
 * - 非 tool_request 帧（chat/其他协议帧）→ 原样透传（gate:"pass", text=content）；
 * - tool_request → 按台账 state 裁决（§2.7 七步：台账缺失 → 目标不符 → 请求方
 *   不符 → 请求过期 → 已终态放行 → 审批文件校验）；
 * - 首次拒绝发生状态迁移时回投请求方 +（无审批时）通知 lead + 审计 tool-decision；
 * - 放行：pending 且有有效审批文件 → 台账记 approved（门放行≥1 次，§2.5）。
 *
 * v0.7.2（F-01 修复，写者胜）：**审批文件校验不再被台账的拒绝态短路**。旧实现
 * 在 `denied/refused/expired` 分支直接渲染-only 返回，磁盘上已变为合法批准的
 * 文件永不被重读——README「用户/lead 落盘 ≡ xc_review 代写同格式」与 PROTOCOL
 * §11.2「显式批准可从 refused/denied 转入——后者写者胜」在文件轨静默失效
 * （裁决日志 b01.jsonl/b01b.jsonl：门连已变成 decision:"approved" 的文件都不看）。
 * 现在除「请求窗已关闭」（③，安全边界）与「已终态 executed/error / 执行方辞谢」
 * （④/④b，回投已发生）外，任何台账状态都重读审批文件：有效 → 放行并按需迁回
 * approved（refused/denied 复活）；无效 → 沿用该状态的历史理由渲染-only 遮蔽
 * （无文件时的 fail-closed 行为不变）。
 */
export async function gateToolRequestRender(message: TeamMessage, ctx: ToolGateContext): Promise<ToolGateRenderResult> {
  if (parseToolFrameType(message.content) !== 'tool_request') {
    return { gate: 'pass', text: message.content, transitioned: false };
  }
  const frame = readRequestShape(message.content);
  if (frame === undefined) {
    const reason = 'request frame malformed (unparseable JSON)';
    await logEngineEvent(ctx.stateRoot, {
      event: 'tool-decision',
      teamId: ctx.teamId,
      decision: 'refused',
      reason,
      recipient: ctx.readerKey,
      messageId: message.id,
    });
    return { gate: 'refuse', state: 'unknown', reason, text: maskedToolRequestText(undefined, 'unknown', reason), transitioned: false };
  }

  const ledger = await readToolRequest(ctx.stateRoot, frame.requestId);
  if (ledger === undefined) {
    // fail-closed：台账缺失（从未建立/被清/损坏）——遮蔽 + 回投信封 from + 审计。
    const reason = 'request ledger missing';
    // 04：台账缺失没有可迁移的真源，以请求方箱内同 requestId 的拒收回执去重。
    const existing = (await readMailbox(ctx.stateRoot, ctx.teamId, message.from)).some((entry) => {
      try {
        const receiptFrame = JSON.parse(entry.content) as Record<string, unknown>;
        return receiptFrame['type'] === 'tool_result' && receiptFrame['status'] === 'refused' && receiptFrame['requestId'] === frame.requestId;
      } catch { return false; }
    });
    if (existing) {
      await logEngineEvent(ctx.stateRoot, {
        event: 'tool-decision', teamId: ctx.teamId, requestId: frame.requestId,
        decision: 'refused', reason, from: message.from, to: message.to, tool: safeToolIdentifier(frame.tool), duplicateReceipt: true,
      });
      return { gate: 'refuse', requestId: frame.requestId, state: 'unknown', reason, text: maskedToolRequestText(frame.requestId, 'unknown', reason), transitioned: false };
    }
    const receiptFrame = buildRefusedToolResult(frame.requestId, frame.tool, message.to, reason, ctx.now);
    const receipt = createMessage(message.to, message.from, JSON.stringify(receiptFrame), { deliveryClaimedAt: ctx.now });
    // 缺失台账不伪造可复活授权：只落已关闭的 tombstone，把引擎回执号留在台账真源。
    const created = REQUEST_ID_RE.test(frame.requestId) ? await createToolRequest(ctx.stateRoot, {
      requestId: frame.requestId, from: frame.from, to: message.to, tool: frame.tool,
      reason, ttlMs: 0, maxResultChars: 0, state: 'expired', createdAt: ctx.now,
      expiresAt: ctx.now, decidedAt: ctx.now, decidedBy: 'engine', decisionReason: reason,
      gateReceiptMessageIds: [receipt.id],
    }).then(() => true).catch(() => false) : false;
    if (!created && REQUEST_ID_RE.test(frame.requestId)) {
      // 并发补写了真台账时只尽力记录回执号，不覆盖其授权状态。
      await updateToolRequest(ctx.stateRoot, frame.requestId, (current) => ({ ...current, gateReceiptMessageIds: appendGateReceiptMessageId(current, receipt.id) })).catch(() => undefined);
    }
    await appendMailboxLocked(ctx.stateRoot, ctx.teamId, message.from, receipt);
    await logEngineEvent(ctx.stateRoot, {
      event: 'tool-decision',
      teamId: ctx.teamId,
      requestId: frame.requestId,
      decision: 'refused',
      reason,
      from: message.from,
      to: message.to,
      tool: safeToolIdentifier(frame.tool),
      receiptMessageId: receipt.id,
    });
    return {
      gate: 'refuse',
      requestId: frame.requestId,
      state: 'unknown',
      reason,
      text: maskedToolRequestText(frame.requestId, 'unknown', reason),
      transitioned: false,
    };
  }

  // ① 执行方身份：读取者必须就是台账指定的执行方（防错投/越权读取）。
  if (ledger.to !== ctx.readerKey) {
    const reason = 'ledger target mismatch';
    await logEngineEvent(ctx.stateRoot, {
      event: 'tool-decision',
      teamId: ctx.teamId,
      requestId: ledger.requestId,
      decision: 'refused',
      reason,
      from: ledger.from,
      to: ledger.to,
      reader: ctx.readerKey,
      tool: safeToolIdentifier(ledger.tool),
    });
    return { gate: 'refuse', requestId: ledger.requestId, state: ledger.state, reason, text: maskedToolRequestText(ledger.requestId, ledger.state, reason), transitioned: false };
  }

  // ② 请求方身份：帧 from 必须与台账 from 一致（防篡改）。
  if (frame.from !== ledger.from) {
    const reason = 'request from mismatch';
    await logEngineEvent(ctx.stateRoot, {
      event: 'tool-decision',
      teamId: ctx.teamId,
      requestId: ledger.requestId,
      decision: 'refused',
      reason,
      from: ledger.from,
      frameFrom: frame.from,
      to: ledger.to,
      tool: safeToolIdentifier(ledger.tool),
    });
    return { gate: 'refuse', requestId: ledger.requestId, state: ledger.state, reason, text: maskedToolRequestText(ledger.requestId, ledger.state, reason), transitioned: false };
  }

  // ②b 请求实例绑定：同号重发不得借用旧请求的批准，即使工具名相同。
  if (typeof ledger.requestMessageId !== 'string' || ledger.requestMessageId === ''
    || typeof ledger.requestFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(ledger.requestFingerprint)) {
    const reason = 'request binding missing';
    return { gate: 'refuse', requestId: ledger.requestId, state: ledger.state, reason, text: maskedToolRequestText(ledger.requestId, ledger.state, reason), transitioned: false };
  }
  if (message.id !== ledger.requestMessageId || message.to !== ledger.to) {
    const reason = 'request binding mismatch';
    return { gate: 'refuse', requestId: ledger.requestId, state: ledger.state, reason, text: maskedToolRequestText(ledger.requestId, ledger.state, reason), transitioned: false };
  }
  try {
    if (toolRequestFingerprint(message.content) !== ledger.requestFingerprint || frame.tool !== ledger.tool) {
      const reason = 'request binding mismatch';
      return { gate: 'refuse', requestId: ledger.requestId, state: ledger.state, reason, text: maskedToolRequestText(ledger.requestId, ledger.state, reason), transitioned: false };
    }
  } catch {
    const reason = 'request binding mismatch';
    return { gate: 'refuse', requestId: ledger.requestId, state: ledger.state, reason, text: maskedToolRequestText(ledger.requestId, ledger.state, reason), transitioned: false };
  }
  const binding = await checkToolRequestBinding(ctx.stateRoot, ctx.teamId, ledger, { quiet: true });
  if (!binding.ok) {
    const reason = binding.reason === 'request_binding_missing' ? 'request binding missing' : 'request binding mismatch';
    return { gate: 'refuse', requestId: ledger.requestId, state: ledger.state, reason, text: maskedToolRequestText(ledger.requestId, ledger.state, reason), transitioned: false };
  }

  // ②c 门首拒的半提交恢复：预分配号只是待投递事实，按原号补落并确认。
  if (ledger.state === 'refused' && ledger.gateReceiptPendingMessageId !== undefined) {
    const receipt = createRefusalReceipt(ctx, ledger, ledger.decisionReason ?? 'approval refused');
    receipt.id = ledger.gateReceiptPendingMessageId;
    const history = await readMailbox(ctx.stateRoot, ctx.teamId, ledger.from);
    if (!history.some((entry) => entry.id === receipt.id)) await replyRefusal(ctx, ledger, ledger.decisionReason ?? 'approval refused', receipt);
    await updateToolRequest(ctx.stateRoot, ledger.requestId, (l) => l.state !== 'refused' ? undefined : ({
      ...l,
      gateReceiptPendingMessageId: undefined,
      gateReceiptMessageIds: appendGateReceiptMessageId(l, receipt.id),
    }));
    const notifyLead = ledger.decisionReason === 'approval missing' && ledger.approvalNotifiedAt === undefined;
    const notified = notifyLead ? await notifyLeadApprovalRequest(ctx, ledger) : undefined;
    if (notified !== undefined) {
      await updateToolRequest(ctx.stateRoot, ledger.requestId, (l) => l.state === 'refused' ? { ...l, approvalNotifiedAt: ctx.now } : undefined);
    }
    await logEngineEvent(ctx.stateRoot, {
      event: 'tool-decision', teamId: ctx.teamId, requestId: ledger.requestId,
      decision: 'refused', reason: ledger.decisionReason ?? 'approval refused',
      from: ledger.from, to: ledger.to, tool: safeToolIdentifier(ledger.tool),
      receiptMessageId: receipt.id, recoveredPendingReceipt: true,
      ...(notified !== undefined ? { leadNotified: true } : {}),
    });
    return { gate: 'refuse', requestId: ledger.requestId, state: 'refused', reason: ledger.decisionReason, text: maskedToolRequestText(ledger.requestId, 'refused', ledger.decisionReason ?? 'approval refused'), transitioned: false };
  }

  // ③ 请求过期（ttl 超期；sweeper 亦会标 expired——同一迁移，幂等）。
  //    等锁与绑定复验可能耗时；每条请求在此重新取裁决时间。
  //    安全边界优先于审批文件：请求窗关闭后任何批准窗都不可能同时满足
  //    「> now」与「≤ 请求 expiresAt」（checkApproval 的两条判据），故此处
  //    拒绝即终局，不存在「过期请求被审批文件复活」的合法路径。
  ctx = { ...ctx, now: Date.now() };
  if (ctx.now > ledger.expiresAt) {
    const reason = 'request expired';
    let transitioned = false;
    if (ledger.state === 'pending' || ledger.state === 'approved') {
      const receipt = createRefusalReceipt(ctx, ledger, reason);
      const next = await transitionToolRequest(ctx.stateRoot, ledger.requestId, ['pending', 'approved'], (l) => ({
        ...l,
        state: 'expired',
        decidedAt: ctx.now,
        decidedBy: 'engine',
        decisionSource: 'engine',
        decisionReason: reason,
        gateReceiptMessageIds: appendGateReceiptMessageId(l, receipt.id),
      }));
      transitioned = next !== undefined;
      if (transitioned) {
        const receiptId = await replyRefusal(ctx, next!, reason, receipt);
        await logEngineEvent(ctx.stateRoot, {
          event: 'tool-decision',
          teamId: ctx.teamId,
          requestId: ledger.requestId,
          decision: 'refused',
          reason,
          from: ledger.from,
          to: ledger.to,
          tool: safeToolIdentifier(ledger.tool),
          receiptMessageId: receiptId,
        });
      }
    }
    const state: ToolRequestState = transitioned ? 'expired' : ledger.state;
    return { gate: 'refuse', requestId: ledger.requestId, state, reason, text: maskedToolRequestText(ledger.requestId, state, reason), transitioned };
  }

  // ④ 已终态（executed/error）：回投已发生，请求帧保持可见（带头全文）。
  if (ledger.state === 'executed' || ledger.state === 'error') {
    return {
      gate: 'pass',
      requestId: ledger.requestId,
      state: ledger.state,
      text: approvedToolRequestText(ledger.requestId, ledger.tool, undefined, message.content),
      transitioned: false,
    };
  }

  // ④b 执行方带结果的辞谢终态：与门自动拒的 refused 同形不同义——**不**被审批文件复活
  //     （一请求一结果：否则辞谢后重读即可复活、再回投一次 ok = 双结果）。
  if (isToolRequestAnswered(ledger) && ledger.state === 'refused') {
    const reason = ledger.decisionReason ?? 'approval refused';
    await logEngineEvent(ctx.stateRoot, {
      event: 'tool-decision',
      teamId: ctx.teamId,
      requestId: ledger.requestId,
      decision: 'refused',
      reason,
      from: ledger.from,
      to: ledger.to,
      tool: safeToolIdentifier(ledger.tool),
      answered: true,
    });
    return { gate: 'refuse', requestId: ledger.requestId, state: 'refused', reason, text: maskedToolRequestText(ledger.requestId, 'refused', reason), transitioned: false };
  }

  // ⑤⑥ 审批文件校验（**任意台账状态**都重读：pending/approved/denied/refused/expired
  //     ——写者胜，§11.2）。授权只认文件，§2.3。
  const read = await readApprovalFile(ctx.stateRoot, ledger.requestId, ledger.approvalFile);
  const verdict = checkApproval(
    read,
    { requestId: ledger.requestId, tool: ledger.tool, from: ledger.from, to: ledger.to, expiresAt: ledger.expiresAt },
    Date.now(),
  );
  if (verdict.ok && read.status === 'ok') {
    const plan = planApprovalDecision({
      request: { requestId: ledger.requestId, tool: ledger.tool, from: ledger.from, to: ledger.to, expiresAt: ledger.expiresAt },
      ledger,
      read,
      action: 'approve',
      approvedBy: read.approval.approvedBy,
      now: Date.now(),
    });
    // A different valid file-track approval still wins; only closed or unidentifiable
    // recovery is blocked by the shared decision plan.
    if (plan.kind !== 'recover' && plan.kind !== 'replay' && plan.kind !== 'replace') {
      const reason = plan.kind === 'closed' || plan.kind === 'conflict' ? plan.reason : 'approval decision unavailable';
      return { gate: 'refuse', requestId: ledger.requestId, state: ledger.state, reason, text: maskedToolRequestText(ledger.requestId, ledger.state, reason), transitioned: false };
    }
    // 放行：pending → approved（门放行≥1 次，§2.5）；approved 保持；
    //      refused/denied → approved（F-01 写者胜：合法批准文件复活拒绝态台账）。
    let transitioned = false;
    let current = ledger;
    if (ledger.state !== 'approved') {
      const decidedBy = read.status === 'ok' ? read.approval.approvedBy : undefined;
      const decidedAt = read.status === 'ok' ? read.approval.decidedAt : undefined;
      const next = await transitionToolRequest(
        ctx.stateRoot,
        ledger.requestId,
        ['pending', 'approved', 'denied', 'refused', 'expired'],
        (l) => ({
          ...l,
          state: 'approved',
          decidedAt: decidedAt ?? ctx.now,
          decidedBy: decidedBy ?? '(file-track approval)',
          decisionSource: 'review',
          decisionReason: `approved via approval file (revived from ${l.state})`,
        }),
      );
      if (next !== undefined) {
        current = next;
        transitioned = true;
      } else {
        const reason = 'approval ledger transition unavailable';
        return { gate: 'refuse', requestId: ledger.requestId, state: ledger.state, reason, text: maskedToolRequestText(ledger.requestId, ledger.state, reason), transitioned: false };
      }
    }
    await logEngineEvent(ctx.stateRoot, {
      event: 'tool-decision',
      teamId: ctx.teamId,
      requestId: ledger.requestId,
      decision: 'approved',
      from: ledger.from,
      to: ledger.to,
      tool: safeToolIdentifier(ledger.tool),
      ...(transitioned ? { firstPass: true, revivedFrom: ledger.state } : {}),
    });
    const approvedBy = current.decidedBy ?? (read.status === 'ok' ? read.approval.approvedBy : undefined);
    return {
      gate: 'pass',
      requestId: ledger.requestId,
      state: 'approved',
      text: approvedToolRequestText(ledger.requestId, ledger.tool, approvedBy, message.content),
      transitioned,
    };
  }

  // 拒绝：仅 pending → refused 的首次迁移带侧效应（回投 + lead 待批通知 + 审计）。
  const reason = verdict.ok ? 'approval decision unavailable' : verdict.reason;
  if (isToolRequestFirstRefusable(ledger)) {
    const notifyLead = reason === 'approval missing' && ledger.approvalNotifiedAt === undefined;
    const receipt = createRefusalReceipt(ctx, ledger, reason);
    const next = await transitionToolRequest(ctx.stateRoot, ledger.requestId, ['pending'], (l) => ({
      ...l,
      state: 'refused',
      decidedAt: ctx.now,
      decidedBy: 'gate',
      decisionSource: 'gate',
      decisionReason: reason,
      gateReceiptPendingMessageId: receipt.id,
    }));
    if (next !== undefined) {
      const receiptId = await replyRefusal(ctx, next, reason, receipt);
      // 只有 append 成功后才把预分配号迁入已送达集合。
      await updateToolRequest(ctx.stateRoot, ledger.requestId, (l) => l.state !== 'refused' ? undefined : ({
        ...l,
        gateReceiptPendingMessageId: undefined,
        gateReceiptMessageIds: appendGateReceiptMessageId(l, receipt.id),
      }));
      let notified: string | undefined;
      if (notifyLead) {
        notified = await notifyLeadApprovalRequest(ctx, next);
        if (notified !== undefined) {
          await updateToolRequest(ctx.stateRoot, ledger.requestId, (l) =>
            l.state === 'refused' ? { ...l, approvalNotifiedAt: ctx.now } : undefined,
          );
        }
      }
      await logEngineEvent(ctx.stateRoot, {
        event: 'tool-decision',
        teamId: ctx.teamId,
        requestId: ledger.requestId,
        decision: 'refused',
        reason,
        from: ledger.from,
        to: ledger.to,
        tool: safeToolIdentifier(ledger.tool),
        receiptMessageId: receiptId,
        ...(notified !== undefined ? { leadNotified: true } : {}),
      });
      return { gate: 'refuse', requestId: ledger.requestId, state: 'refused', reason, text: maskedToolRequestText(ledger.requestId, 'refused', reason), transitioned: true };
    }
  }

  // 渲染-only 拒绝（非 pending 态：拒绝态台账复读 / approved 后审批失效）。
  // 拒绝态台账用历史理由（denied→approval denied；refused→首拒理由；expired→request
  // expired），避免把「用户还没落文件」误报成首拒当时的具体缺陷；审批文件在场但
  // 非法时用本次校验理由（更有信息量）。
  const renderReason = ledger.state === 'denied'
    ? 'approval denied'
    : ledger.state === 'expired'
      ? 'request expired'
      : ledger.state === 'refused' && read.status === 'missing'
        ? (ledger.decisionReason ?? 'approval refused')
        : reason;
  await logEngineEvent(ctx.stateRoot, {
    event: 'tool-decision',
    teamId: ctx.teamId,
    requestId: ledger.requestId,
    decision: 'refused',
    reason: renderReason,
    from: ledger.from,
    to: ledger.to,
    tool: safeToolIdentifier(ledger.tool),
  });
  return {
    gate: 'refuse',
    requestId: ledger.requestId,
    state: ledger.state,
    reason: renderReason,
    text: maskedToolRequestText(ledger.requestId, ledger.state, renderReason),
    transitioned: false,
  };
}
