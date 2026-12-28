/**
 * v0.7 C6（DESIGN-V0.7 §2.5，M2）：tool_request 台账（`.crosschat/toolrequests/<requestId>.json`）。
 *
 * 台账 = 转办请求的单一可检索状态源（E4 §7.4 建议的最小实现）：发送时建（pending），
 * 门放行/门拒/审批决定/回投终填/清扫过期各有一次写入点；读者 = 读取面审批门、
 * xc_review axis:"approval"、sweeper 过期节拍。邮箱原文 + 台账 + 审计三轨
 * （「不丢/可核对」底线，JSONL 追加真源纪律的台账对应物）。
 *
 * 状态机（§2.5/§3.1 同一套枚举，不设第二套词表）：
 *   pending → approved（门放行≥1 次或工具轨批准）
 *           → denied（审批文件 decision=denied）
 *           → refused（门拒：缺失/畸形/过期/工具不符/自批；v0.7.2 起亦含执行方
 *             回投 status:"refused" 的辞谢——一请求一结果，辞谢同样是终态）
 *           → executed（收到 ok 回投）/ error（收到 error 回投）
 *           → expired（sweeper 判 ttl 超期）
 * approved 亦可由 refused/denied 经显式批准动作转入（后者写者胜，§10.3-4）。
 * v0.7.2（F-01 修复）：写者胜对**两条轨**都成立——门在任意台账状态下都重读磁盘
 * 审批文件，refused/denied 台账 + 合法批准文件 → 门放行并迁回 approved。
 *
 * 锁纪律：写路径的调用方（relay 核心/xc_review/门/sweeper）各自持团队锁或接受
 * 无锁读改写（O_APPEND/原子 rename 的单文件语义；单人内部场景竞态有界）。
 *
 * @module core/toolledger
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { logEngineEvent } from './log.js';
import { approvalsDir, approvalsFile, toolRequestFile, toolRequestsDir } from './paths.js';
import { readMailbox } from './mailbox.js';
import { isToolRequestSweepable, isUsableApprovalPath, TOOL_REQUEST_SWEEP_STATES } from './toolapproval.js';

/** 台账状态枚举（§2.5；approval 文件侧只有 approved/denied 两词——denied=显式拒绝，
 *  refused=门自动拒，executed/error=回投终态，expired=ttl 超期）。 */
export type ToolRequestState =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'refused'
  | 'executed'
  | 'error'
  | 'expired';

export const TOOL_REQUEST_STATES: readonly ToolRequestState[] = ['pending', 'approved', 'denied', 'refused', 'executed', 'error', 'expired'];

export function isToolRequestState(state: unknown): state is ToolRequestState {
  return typeof state === 'string' && (TOOL_REQUEST_STATES as readonly string[]).includes(state);
}

/** 终态集合（§3.3 清理域；error 与 executed 同为回投终态——设计 §3.3 列举四项时
 *  未含 error，实现按状态机语义并入，避免 error 台账永驻）。 */
export const TERMINAL_TOOL_STATES: readonly ToolRequestState[] = TOOL_REQUEST_SWEEP_STATES;

export function isTerminalToolState(state: ToolRequestState): boolean {
  return isToolRequestSweepable({ state });
}

/** 门放行态（§2.7：state ∈ approved/executed/error 出全文）。 */
export function isGatePassState(state: ToolRequestState): boolean {
  return state === 'approved' || state === 'executed' || state === 'error';
}

export interface ToolReviewOperation {
  operationId: string;
  receiptMessageId: string;
  decision: 'approved' | 'denied';
  approvedBy: string;
  decidedAt: number;
  expiresAt: number;
  note?: string;
  receiptConfirmed: boolean;
}

export interface ToolRequestLedger {
  requestId: string;
  /** 请求方（B）。 */
  from: string;
  /** 执行方（A；= relay 的 to）。 */
  to: string;
  tool: string;
  reason: string;
  ttlMs: number;
  maxResultChars: number;
  /** 生效审批文件路径（缺省 <stateRoot>/approvals/<requestId>.json）。 */
  approvalFile?: string;
  /** 损坏的可选路径字段：保留条目供清单隔离，但绝不进入文件读取。 */
  approvalFileInvalid?: boolean;
  /** 新请求帧的邮箱消息号；与摘要共同构成请求实例绑定。 */
  requestMessageId?: string;
  /** 规范化请求帧的 SHA-256；旧台账缺此证据时不得放行。 */
  requestFingerprint?: string;
  state: ToolRequestState;
  /** 裁决来源，与合法成员名 decidedBy 完全分离。 */
  decisionSource?: 'gate' | 'executor' | 'engine' | 'review';
  /** 已预分配但尚未确认落箱的门回执号；不是送达证明。 */
  gateReceiptPendingMessageId?: string;
  createdAt: number;
  /** 请求过期时刻 = createdAt + ttlMs（§2.5）。 */
  expiresAt: number;
  /** 最近一次裁决/终态时刻（批准/拒绝/回投/过期）；清理年龄锚点。 */
  decidedAt?: number;
  decidedBy?: string;
  decisionReason?: string;
  /** lead 待批通知（approval_request 帧）已发送时刻——防每次读箱重复通知。 */
  approvalNotifiedAt?: number;
  /**
   * v0.7.2（C7-B5 修复）：lead 待批通知的**收尾回执**（approval_result{expired}）已发送
   * 时刻——防 sweeper 每节拍重复补发。只对「通知过但始终无人批准」的请求置位
   * （门拒后停在 refused/denied，不在 expireToolRequests 的 pending/approved 域内）。
   */
  approvalClosedAt?: number;
  /** 回投结果字符数（tool-executed 审计同值）。 */
  resultChars?: number;
  /** 回投帧落箱后的 messageId（可按 id 检索）。 */
  resultMessageId?: string;
  /** 引擎门/清扫器写的拒绝回执号集合；不是执行方答案，不参与已回答判定。 */
  gateReceiptMessageIds?: string[];
  /** Current tool-track decision identity and its durable receipt delivery fact. */
  reviewOperation?: ToolReviewOperation;
}

/** 规范化 JSON 的请求摘要：对象键排序，数组顺序保留。 */
export function toolRequestFingerprint(content: string): string {
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonicalize(entry)]));
    }
    return value;
  };
  return createHash('sha256').update(JSON.stringify(canonicalize(JSON.parse(content)))).digest('hex');
}

/** 追加门回执号，按值去重并只保留最新 16 个；旧台账缺字段或类型错误时按空集合处理。 */
export function appendGateReceiptMessageId(ledger: ToolRequestLedger, messageId: string): string[] {
  const current = Array.isArray(ledger.gateReceiptMessageIds)
    ? ledger.gateReceiptMessageIds.filter((id): id is string => typeof id === 'string')
    : [];
  return (current.includes(messageId) ? current : [...current, messageId]).slice(-16);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isReviewOperation(value: unknown): value is ToolReviewOperation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const operation = value as Record<string, unknown>;
  return typeof operation['operationId'] === 'string' && UUID_RE.test(operation['operationId'])
    && typeof operation['receiptMessageId'] === 'string' && UUID_RE.test(operation['receiptMessageId'])
    && (operation['decision'] === 'approved' || operation['decision'] === 'denied')
    && typeof operation['approvedBy'] === 'string'
    && typeof operation['decidedAt'] === 'number' && Number.isFinite(operation['decidedAt'])
    && typeof operation['expiresAt'] === 'number' && Number.isFinite(operation['expiresAt'])
    && (operation['note'] === undefined || typeof operation['note'] === 'string')
    && typeof operation['receiptConfirmed'] === 'boolean';
}

function isLedgerShape(value: unknown): value is ToolRequestLedger {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v['requestId'] === 'string'
    && typeof v['from'] === 'string'
    && typeof v['to'] === 'string'
    && typeof v['tool'] === 'string'
    && typeof v['reason'] === 'string'
    && typeof v['ttlMs'] === 'number'
    && typeof v['maxResultChars'] === 'number'
    && isToolRequestState(v['state'])
    && typeof v['createdAt'] === 'number'
    && typeof v['expiresAt'] === 'number'
    && (v['decidedAt'] === undefined
      || (typeof v['decidedAt'] === 'number' && Number.isFinite(v['decidedAt'])))
    && (v['reviewOperation'] === undefined || isReviewOperation(v['reviewOperation']));
}

export interface ToolRequestReadOptions {
  /** 观察读取不写 tool-ledger-unreadable 审计；变更路径缺省保留审计。 */
  quiet?: boolean;
}

export interface ToolRequestListOptions extends ToolRequestReadOptions {
  /** 静默扫描时由调用方披露坏台账数量，不持久化审计。 */
  onUnreadable?: (requestId: string, reason: 'shape-mismatch' | 'unparseable-json' | 'read-failed') => void;
  /** 观察入口在目录不可读时明确失败，不能把不可用误报为空清单。 */
  failOnUnavailable?: boolean;
}

export class ToolRequestListUnavailableError extends Error {
  constructor() {
    super('tool request ledger directory is unavailable');
    this.name = 'ToolRequestListUnavailableError';
  }
}

type ToolRequestUnreadable = 'shape-mismatch' | 'unparseable-json' | 'read-failed';

export async function readToolRequestStatus(
  stateRoot: string,
  requestId: string,
): Promise<{ ledger?: ToolRequestLedger; unreadable?: ToolRequestUnreadable }> {
  let text: string;
  try {
    text = await readFile(toolRequestFile(stateRoot, requestId), 'utf8');
  } catch (error) {
    if (error !== null && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    return { unreadable: 'read-failed' };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { unreadable: 'unparseable-json' };
  }
  if (!isLedgerShape(value) || value.requestId !== requestId) return { unreadable: 'shape-mismatch' };
  if (value.approvalFile !== undefined
    && (typeof value.approvalFile !== 'string' || !isUsableApprovalPath(stateRoot, value.approvalFile))) {
    if (typeof value.approvalFile !== 'string') {
      const { approvalFile: _invalid, ...rest } = value;
      return { ledger: { ...rest, approvalFileInvalid: true } };
    }
    return { ledger: { ...value, approvalFileInvalid: true } };
  }
  return { ledger: value };
}

/**
 * 读一条台账。文件缺失 → undefined；不可解析/形状不符 → undefined + 审计
 * （门侧 fail-closed 遮蔽；「台账丢了」不等于「请求没了」——邮箱原文仍在）。
 * quiet 用于审批清单等观察路径。
 */
export async function readToolRequest(
  stateRoot: string,
  requestId: string,
  options: ToolRequestReadOptions = {},
): Promise<ToolRequestLedger | undefined> {
  const result = await readToolRequestStatus(stateRoot, requestId);
  if (result.unreadable !== undefined && options.quiet !== true) {
    await logEngineEvent(stateRoot, { event: 'tool-ledger-unreadable', requestId, reason: result.unreadable });
  }
  return result.ledger;
}

/** 台账与审批目录共用平台文件身份：Windows 扩展名不区分大小写。 */
function jsonRequestId(name: string): string | undefined {
  if (process.platform === 'win32' && name.toLowerCase().endsWith('.json')) return name.slice(0, -'.json'.length);
  return name.endsWith('.json') ? name.slice(0, -'.json'.length) : undefined;
}

/** 列全部台账（xc_review axis:"approval" 与 sweeper 用；坏行跳过）。 */
export async function listToolRequests(stateRoot: string, options: ToolRequestListOptions = {}): Promise<ToolRequestLedger[]> {
  let names: string[];
  try {
    names = await readdir(toolRequestsDir(stateRoot));
  } catch (error) {
    if (options.failOnUnavailable === true
      && !(error !== null && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT')) {
      throw new ToolRequestListUnavailableError();
    }
    return [];
  }
  const out: ToolRequestLedger[] = [];
  for (const name of names) {
    const requestId = jsonRequestId(name);
    if (requestId === undefined) continue;
    const result = await readToolRequestStatus(stateRoot, requestId);
    if (result.ledger !== undefined) {
      out.push(result.ledger);
    } else if (result.unreadable !== undefined) {
      if (options.quiet === true) options.onUnreadable?.(requestId, result.unreadable);
      else await logEngineEvent(stateRoot, { event: 'tool-ledger-unreadable', requestId, reason: result.unreadable });
    }
  }
  return out;
}

/**
 * 建台账（pending）。requestId 占用即拒（Error: requestId-in-use）——用 OS 级
 * 独占创建（flag wx）做查建原子化，防并发同 id 双写。
 */
export async function createToolRequest(stateRoot: string, entry: ToolRequestLedger): Promise<void> {
  await mkdir(toolRequestsDir(stateRoot), { recursive: true });
  try {
    await writeFile(toolRequestFile(stateRoot, entry.requestId), JSON.stringify(entry, null, 2), { flag: 'wx' });
  } catch (err) {
    if (err !== null && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`requestId-in-use: ${entry.requestId}`);
    }
    throw err;
  }
}

/** 请求号复用前检查请求方邮箱中的历史结果；清扫台账不会删除这些邮箱凭据。 */
export async function hasToolResultHistory(
  stateRoot: string,
  teamId: string,
  requesterKey: string,
  requestId: string,
): Promise<boolean> {
  return (await readMailbox(stateRoot, teamId, requesterKey)).some((entry) => {
    try {
      const frame = JSON.parse(entry.content) as Record<string, unknown>;
      return frame['type'] === 'tool_result' && frame['requestId'] === requestId;
    } catch {
      return false;
    }
  });
}

/** 变更提交遇到不可读台账时显式失败，不能与文件缺失或 mutate 放弃混同。 */
export class ToolRequestUpdateUnavailableError extends Error {
  constructor(readonly reason: ToolRequestUnreadable, readonly requestId?: string) {
    super(`tool request ledger update unavailable: ${reason}`);
    this.name = 'ToolRequestUpdateUnavailableError';
  }
}

export interface ToolRequestCommitCondition {
  requestBinding?: { requestMessageId?: string; requestFingerprint?: string };
  allowedStates?: readonly ToolRequestState[];
  expected?: Partial<Pick<ToolRequestLedger,
    'state' | 'decidedAt' | 'decidedBy' | 'decisionSource' | 'gateReceiptPendingMessageId' | 'reviewOperation'>>;
}

export interface ToolRequestCommitOptions {
  /** Request deadline rechecked after the asynchronous ledger read and condition match. */
  expiresAt?: number;
}

export type ToolRequestCommitResult =
  | { status: 'committed'; ledger: ToolRequestLedger }
  | { status: 'unchanged'; ledger: ToolRequestLedger }
  | { status: 'missing' }
  | { status: 'unreadable'; reason: ToolRequestUnreadable }
  | { status: 'conflict'; ledger: ToolRequestLedger }
  | { status: 'closed'; ledger: ToolRequestLedger };

function matchesCommitCondition(ledger: ToolRequestLedger, condition: ToolRequestCommitCondition): boolean {
  if (condition.requestBinding !== undefined
    && (ledger.requestMessageId !== condition.requestBinding.requestMessageId
      || ledger.requestFingerprint !== condition.requestBinding.requestFingerprint)) return false;
  if (condition.allowedStates !== undefined && !condition.allowedStates.includes(ledger.state)) return false;
  if (condition.expected !== undefined) {
    for (const key of Object.keys(condition.expected) as Array<keyof ToolRequestCommitCondition['expected']>) {
      if (JSON.stringify(ledger[key]) !== JSON.stringify(condition.expected[key])) return false;
    }
  }
  return true;
}

/** Commit only when the complete read-side condition still holds; report the actual migration outcome. */
export async function commitToolRequest(
  stateRoot: string,
  requestId: string,
  condition: ToolRequestCommitCondition,
  mutate: (ledger: ToolRequestLedger) => ToolRequestLedger | undefined,
  options: ToolRequestCommitOptions = {},
): Promise<ToolRequestCommitResult> {
  const current = await readToolRequestStatus(stateRoot, requestId);
  if (current.unreadable !== undefined) {
    await logEngineEvent(stateRoot, { event: 'tool-ledger-unreadable', requestId, reason: current.unreadable });
    return { status: 'unreadable', reason: current.unreadable };
  }
  if (current.ledger === undefined) return { status: 'missing' };
  if (!matchesCommitCondition(current.ledger, condition)) return { status: 'conflict', ledger: current.ledger };
  if (options.expiresAt !== undefined && options.expiresAt <= Date.now()) return { status: 'closed', ledger: current.ledger };
  const next = mutate(current.ledger);
  if (next === undefined || next === current.ledger) return { status: 'unchanged', ledger: current.ledger };
  await writeFileAtomic(toolRequestFile(stateRoot, requestId), JSON.stringify(next, null, 2));
  return { status: 'committed', ledger: next };
}

/**
 * 读改写一条台账（mutate 返回 undefined = 放弃本次写入）。
 * 返回写入后的台账；文件缺失 → undefined。审批文件已落盘的调用方使用
 * failOnUnreadable，使读取故障显式失败，以便披露半提交而不是宣布成功；
 * requireMutation 使 mutate 放弃也返回 undefined，供审批提交确认本次确实迁移。
 */
export async function updateToolRequest(
  stateRoot: string,
  requestId: string,
  mutate: (ledger: ToolRequestLedger) => ToolRequestLedger | undefined,
  options: { failOnUnreadable?: boolean; requireMutation?: boolean } = {},
): Promise<ToolRequestLedger | undefined> {
  const current = await readToolRequestStatus(stateRoot, requestId);
  if (current.unreadable !== undefined) {
    await logEngineEvent(stateRoot, { event: 'tool-ledger-unreadable', requestId, reason: current.unreadable });
    if (options.failOnUnreadable === true) throw new ToolRequestUpdateUnavailableError(current.unreadable, requestId);
    return undefined;
  }
  if (current.ledger === undefined) return undefined;
  const next = mutate(current.ledger);
  if (next === undefined) return options.requireMutation === true ? undefined : current.ledger;
  await writeFileAtomic(toolRequestFile(stateRoot, requestId), JSON.stringify(next, null, 2));
  return next;
}

/**
 * v0.7.2（B-02 修复）：带状态闸的台账迁移——**只有真正发生写入**才返回新台账。
 *
 * 与 `updateToolRequest` 的差别就在返回值语义：后者在 mutate 放弃时返回**当前**
 * 台账（读改写探针的既有契约），调用方无法区分「我迁移的」与「别人已经迁移好了」。
 * sweeper 的过期迁移正是踩了这个坑：多进程同相位各读一次 pending、各自写一次
 * expired、各自都拿到 `state==='expired'` 的返回值 → 各自回投一条
 * `tool_result{refused,"request expired"}`（裁决日志 b02-b02c.jsonl：3 条审计 +
 * 3 条同内容回执）。本函数把「闸命中即写、未命中不写也不返回」显式化，跨进程
 * （与跨调用）都只有一个赢家能拿到返回值。
 */
export async function transitionToolRequest(
  stateRoot: string,
  requestId: string,
  from: readonly ToolRequestState[],
  patch: (ledger: ToolRequestLedger) => ToolRequestLedger,
): Promise<ToolRequestLedger | undefined> {
  const current = await readToolRequest(stateRoot, requestId);
  if (current === undefined) return undefined;
  if (!from.includes(current.state)) return undefined;
  const next = patch(current);
  await writeFileAtomic(toolRequestFile(stateRoot, requestId), JSON.stringify(next, null, 2));
  return next;
}

/** 待批清单（§3.2 list axis:"approval" 的数据源；审批文件存在性由调用面判）。 */
export async function listPendingToolRequests(stateRoot: string, options: ToolRequestListOptions = {}): Promise<ToolRequestLedger[]> {
  return (await listToolRequests(stateRoot, options)).filter((l) => l.state === 'pending');
}

/**
 * 过期节拍（§2.5/§2.6：sweeper 扫台账标 expired）。
 * 只动 pending（approved 未执行的请求也允许过期——执行窗随请求窗关闭）。
 * 返回本次**由本调用**迁移的台账（调用方负责回投请求方）。
 *
 * v0.7.2（B-02 修复）：迁移走 {@link transitionToolRequest}——只有闸命中（读到
 * pending/approved）并真正落盘的那一次才进返回列表，因此多进程同相位竞态下
 * 只有一个进程拿到「该回投」的台账（另一个读到已 expired → 闸不命中 → 不进列表）。
 */
export async function expireToolRequests(stateRoot: string, now: number): Promise<ToolRequestLedger[]> {
  const expired: ToolRequestLedger[] = [];
  for (const ledger of await listToolRequests(stateRoot)) {
    if (ledger.state !== 'pending' && ledger.state !== 'approved') continue;
    if (now < ledger.expiresAt) continue;
    const next = await transitionToolRequest(stateRoot, ledger.requestId, ['pending', 'approved'], (l) => ({
      ...l,
      state: 'expired',
      decidedAt: now,
      decidedBy: 'engine',
      decisionReason: 'request expired',
    }));
    if (next !== undefined) expired.push(next);
  }
  return expired;
}

/**
 * 终态清理（§3.3）：终态台账与审批文件保留 TOOL_APPROVAL_KEEP_MS（7 天，常量不新增
 * env）后删除。年龄锚点 = decidedAt ?? expiresAt（回投/裁决时刻，缺省落请求过期时刻）。
 * 邮箱帧不预清理（JSONL 追加真源纪律，v0.6 起不做 TTL）。
 */
export const TOOL_APPROVAL_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export interface ToolArtifactCleanupResult {
  ledgers: string[];
  approvals: string[];
}

/** Windows 审批读取与目录枚举共用大小写不敏感身份；其他平台保持精确路径比较。 */
function approvalPathIdentity(file: string): string {
  return process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);
}

/** 只有锚点与期限均可计算且已到期，才允许删除终态残留。 */
function hasRetentionElapsed(ledger: ToolRequestLedger, now: number, keepMs: number): boolean {
  const anchor = ledger.decidedAt ?? ledger.expiresAt;
  const deadline = anchor + keepMs;
  return Number.isFinite(anchor) && Number.isFinite(deadline) && now >= deadline;
}

export async function cleanupToolArtifacts(
  stateRoot: string,
  now: number,
  keepMs: number = TOOL_APPROVAL_KEEP_MS,
): Promise<ToolArtifactCleanupResult> {
  const result: ToolArtifactCleanupResult = { ledgers: [], approvals: [] };
  for (const ledger of await listToolRequests(stateRoot)) {
    // A damaged path is the only evidence of where its approval may live; retain the ledger
    // until ownership can be repaired instead of deleting that evidence.
    if (ledger.approvalFileInvalid === true) continue;
    if (!isTerminalToolState(ledger.state)) continue;
    if (!hasRetentionElapsed(ledger, now, keepMs)) continue;
    try {
      await unlink(toolRequestFile(stateRoot, ledger.requestId));
      result.ledgers.push(ledger.requestId);
    } catch {
      // 已删/不可删：下轮重试（best-effort，不影响回池）。
    }
  }
  // 审批文件：无对应台账的孤儿（台账已清）或台账终态且同锚点超期的，一并清。
  // 目录不可读时不能把台账误判为空；任一不可读/损坏台账都可能引用任意旧自定义路径，
  // 扫描不完整时保留全部审批文件，完整扫描时保护存活台账引用的路径。
  const unreadable = new Set<string>();
  let liveLedgers: Map<string, ToolRequestLedger>;
  try {
    liveLedgers = new Map((await listToolRequests(stateRoot, {
      failOnUnavailable: true,
      quiet: true,
      onUnreadable: (requestId) => { unreadable.add(requestId); },
    })).map((l) => [l.requestId, l]));
  } catch (error) {
    // 仅跳过审批删除，保留已完成过期迁移的结果供调用方回投。
    if (error instanceof ToolRequestListUnavailableError) return result;
    throw error;
  }
  // 坏台账可能通过 approvalFile 引用任意旧路径；扫描不完整或路径损坏时不能证明任何孤儿。
  if (unreadable.size > 0 || [...liveLedgers.values()].some((ledger) => ledger.approvalFileInvalid === true)) return result;
  const referencedApprovals = new Set<string>();
  const liveApprovals = new Set<string>();
  const terminalApprovals = new Map<string, ToolRequestLedger>();
  for (const ledger of liveLedgers.values()) {
    // 无显式路径的在途台账仍引用隐含标准路径；终态标准审批文件须继续按保留期清理。
    const approval = ledger.approvalFile ?? approvalsFile(stateRoot, ledger.requestId);
    const identity = approvalPathIdentity(approval);
    if (ledger.approvalFile !== undefined) referencedApprovals.add(identity);
    if (!isTerminalToolState(ledger.state)) liveApprovals.add(identity);
    else terminalApprovals.set(approvalPathIdentity(approvalsFile(stateRoot, ledger.requestId)), ledger);
  }
  for (const name of await listApprovalNames(stateRoot)) {
    const requestId = jsonRequestId(name);
    if (requestId === undefined) continue;
    const file = resolve(approvalsDir(stateRoot), name);
    const identity = approvalPathIdentity(file);
    if (referencedApprovals.has(identity) || liveApprovals.has(identity)) continue;
    const ledger = terminalApprovals.get(identity);
    if (ledger !== undefined && !hasRetentionElapsed(ledger, now, keepMs)) continue;
    try {
      await unlink(file);
      result.approvals.push(requestId);
    } catch {
      // best-effort。
    }
  }
  return result;
}

async function listApprovalNames(stateRoot: string): Promise<string[]> {
  try {
    return await readdir(approvalsDir(stateRoot));
  } catch {
    return [];
  }
}
