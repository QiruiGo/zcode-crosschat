/**
 * M1 core-store: per-agent JSONL mailboxes + message freshness adjudication.
 *
 * Ports from dsh-agent-teams-0.1.29/lib/mailbox.js (file line numbers cited
 * in each function; all read this session):
 * - isCurrentMail: ported from mailbox.js:6-17 (attemptId is the message's
 *   capability token; after a reassignment old mail self-invalidates);
 *   v0.10.10 起收件侧状态集补认 blocked，与上游不再 1:1（见 isCurrentMail 注）
 * - readCurrentMailboxLocked: mailbox.js:29-40, 1:1 (tolerant read with
 *   onMalformed, stale mail discarded on disk)
 * - mailboxContent/mailboxBody/mailboxPrompt: mailbox.js:19-27/49-51 (the
 *   machine-parseable receipt prefix, re-branded per DESIGN.md §2.4)
 * - ack/discard/claim/release/append: state.js:371-519, JSONL append instead
 *   of whole-file rewrite (DESIGN.md §2.7-5)
 *
 * v0.2 (DESIGN-V0.2.md §7.4-I3, hardening G6): frame-type whitelist at READ
 * time, the 1:1 port of CC's "team_permission_update frames are dropped —
 * permission rules are never accepted from messages". Content that parses to
 * a JSON object carrying a `type` field is a NAMED frame; named frames outside
 * FRAME_TYPES are dropped from every read view and audited
 * `{event:"frame-rejected", frameType}`. Free text (and JSON without a type
 * field) stays a chat message — backward compatible with v0.1.0. The
 * whitelist lives here (the read side needs it); mcp/guards.ts re-exports it
 * per the §9.2 module contract. Enforced as data-plane structure, not
 * prompt discipline: no message can ever carry grant/permission semantics.
 *
 * Lock contract: the `*Locked` functions require the caller to hold the team
 * lock (in-process + cross-process, e.g. via lock.ts withTeamLock); the
 * non-Locked convenience wrappers take the locks themselves.
 *
 * @module core/mailbox
 */
import { randomUUID } from 'node:crypto';
import { open, readFile, readdir } from 'node:fs/promises';
import { appendJsonl, scanJsonl, rewriteJsonl, type MalformedLine, type ParsedJsonlEntry } from './jsonl.js';
import { writeFileAtomic, stripLeadingBom } from './atomic.js';
import { sanitizeKey } from './sanitize.js';
import { isRecord, isTeamMessage, normalizeMessage, OPEN_TASK_STATUSES, TERMINAL_TASK_STATUSES, type TeamMessage, type TeamState } from './types.js';
import { logEngineEvent } from './log.js';
import { withFileLock, withProcessLock, withTeamLock } from './lock.js';
import { engineLogFile, inboxDir, inboxFile, teamLockNames } from './paths.js';
import { readTeam } from './teamstate.js';
import { sameMemberSupply } from './member-snapshot.js';

// ---------------------------------------------------------------------------
// Frame-type whitelist (v0.2 §7.4-I3; CC "permission rules are never accepted
// from messages", 11-cc逆向 §3b-1). Single definition point lives here; the
// mcp face re-exports FRAME_TYPES from guards.ts (§9.2 contract).
// ---------------------------------------------------------------------------

/** v0.2 协议帧白名单：未知具名帧一律拒收（W3 unblock-notice / W2 shutdown-request /
 * W4 idle-notification / W5 delivery-refused 均已列入）。
 * v0.5（DESIGN-V0.5 §3.1，M3 的白名单扩展 hunk）：第七值 lead-transfer——lead 移交/
 * 接管/释放的通知与回执帧（字段固定模板，R-15-4 可控字段纪律；只是通知，不带授权语义）。
 * v0.7（DESIGN-V0.7 §2.2，C6/C7 M1）：再扩 4 值——tool_request/tool_result（转办请求/
 * 回投）与 approval_request/approval_result（审批通知/回执）。E4 §7.1 实测：未加白的
 * 具名帧被读取面静默剔除（frame-rejected 审计），「传得到、收不到」——故 C6 帧型
 * 必须进本表。**新帧型只做通知/回执，不带授权语义**（授权只认审批文件，§2.3/C7）；
 * 混合版本降级（v0.6.1 端点收新帧）走 readMailboxDetailed 的剔除+审计路径，不崩。
 * v0.9（G-3）：再扩 1 值——withdrawal-notice（发送方撤回未读件后给收方的通知帧；
 * 纯通知，不带授权语义）。软中断（G-2）不走具名帧——它是 TeamMessage.interrupt
 * 元数据 + 读取面渲染横幅，正文保持原话（uservoice 盖章字节匹配不受影响）。 */
export const FRAME_TYPES = [
  'task-assignment',
  'task-receipt',
  'idle-notification',
  'unblock-notice',
  'shutdown-request',
  'delivery-refused',
  'lead-transfer',
  'tool_request',
  'tool_result',
  'approval_request',
  'approval_result',
  'withdrawal-notice',
] as const;

const FRAME_TYPE_SET: ReadonlySet<string> = new Set<string>(FRAME_TYPES);

/**
 * One message content's frame classification (pure, test-facing):
 * - `{kind:"chat"}` — not a named frame: free text, non-object JSON, or a JSON
 *   object without a `type` field (v0.1.0 free-text compatibility, §11.1);
 * - `{kind:"frame"}` — JSON object with a `type` field; `accepted` is the
 *   whitelist verdict. A non-string `type` is still a named frame (its name
 *   can never match the whitelist -> rejected).
 */
export type FrameClassification =
  | { kind: 'chat' }
  | { kind: 'frame'; frameType: string; accepted: boolean };

export function classifyFrame(content: string): FrameClassification {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return { kind: 'chat' };
  }
  if (!isRecord(value)) return { kind: 'chat' };
  if (!('type' in value)) return { kind: 'chat' };
  const raw = value['type'];
  // v0.10.3: engine lifecycle notice, not a protocol frame. Keep FRAME_TYPES frozen.
  if (raw === 'member-provision-receipt'
    && value['from'] === undefined
    && typeof value['teamId'] === 'string'
    && typeof value['name'] === 'string'
    && (value['state'] === 'ready' || value['state'] === 'failed')
    && typeof value['at'] === 'number') {
    return { kind: 'chat' };
  }
  const frameType = typeof raw === 'string' ? raw : JSON.stringify(raw) ?? '<non-string-type>';
  return { kind: 'frame', frameType, accepted: FRAME_TYPE_SET.has(frameType) };
}

/** A crashed delivery attempt becomes retryable after this interval (state.js:26). */
export const MAILBOX_DELIVERY_LEASE_MS = 60_000;

/**
 * v0.9.3（A1）：**claimed-未投递**的租约超时阈值默认值（ms）——一次投递尝试盖了
 * `deliveryClaimedAt` 却始终没走到 `deliveredAt` 盖章，超过这么久即视为被无声放弃：
 * 看门狗释放租约（消息回 pending 可重投）+ `delivery-lease-expired` 事件 + urgent lead。
 *
 * 与 {@link MAILBOX_DELIVERY_LEASE_MS}（60s）**不是同一个计时**，刻意保留两个常量：
 * - 60s = 「重试资格」：`readPendingMailbox`/`isWakeDeliveryPending` 的放行线——租约
 *   到期后消息即可被再次推送尝试（既有语义，dsh state.js:26 移植，不变）；
 * - 10min = 「放弃认定」：超过这么久仍未盖章，说明那次尝试已不可能成功（引擎进程死在
 *   「盖租约 → spawn」之间，或补盖章始终没抢到锁），需要**显式释放 + 告警**——只看
 *   重试资格的话，这类放弃是无声的（没有任何事件告诉 lead 有一次投递没有发生）。
 */
export const DELIVERY_LEASE_EXPIRY_DEFAULT_MS = 600_000;

/**
 * v0.9.3（A1）：租约超时阈值 env 解析（`XC_DELIVERY_LEASE_MS`，正整数 ms；
 * 未设/空串/非正/不可解析 → 缺省 10min）。与 limbo/wake-slow 家族同口径（监视类阈值
 * 不接受「关闭用 0」——要停看门狗用 XC_WATCHDOG_MS=0）。
 */
export function deliveryLeaseMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['XC_DELIVERY_LEASE_MS'];
  if (raw === undefined || raw.trim() === '') return DELIVERY_LEASE_EXPIRY_DEFAULT_MS;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : DELIVERY_LEASE_EXPIRY_DEFAULT_MS;
}

/** Machine-parseable wake-prompt receipt prefix (DESIGN.md §2.4; dsh mailbox.js:5). */
export const RECEIPT_PREFIX = '[CrossChat inbox receipt: ';
const RECEIPT_SUFFIX = ']';

/** Build a fresh message record (port of state.js:371-373 createMessage + extras).
 *  v0.5（M3 帧域契约）：extra 白名单扩含 origin/originSessionId（队内盖章写入，R-11/R-12；
 *  只有 'origin' | 'originSessionId' 两个新增键，其余白名单行逐字节不动）。
 *  v0.6（C1，DESIGN-V0.6.md §3.1 数据面）：白名单再扩含 urgent——xc_relay
 *  urgent/interrupt 写入侧唯一新增键，其余白名单行逐字节不动。
 *  v0.9（G-2）：白名单再扩含 interrupt——软中断信封元数据唯一新增键，其余白名单行
 *  逐字节不动。 */
export function createMessage(
  from: string,
  to: string,
  content: string,
  extra: Partial<Pick<TeamMessage, 'taskId' | 'attemptId' | 'sourceTaskId' | 'sourceAttemptId' | 'sourceTaskStatus' | 'deliveryClaimedAt' | 'origin' | 'originSessionId' | 'urgent' | 'interrupt' | 'replyTo' | 'compactTarget'>> = {},
): TeamMessage {
  return { id: randomUUID(), from, to, content, ts: Date.now(), ...extra };
}

// ---------------------------------------------------------------------------
// v0.6（C1，DESIGN-V0.6.md §4.2-M3）：urgent-first 呈现序（唯一实现，读取面共用）
// ---------------------------------------------------------------------------

/**
 * urgent 消息在一切读取面排最前（DESIGN-V0.6.md §3.1 读取序）。
 *
 * 规则：urgent=true 在前；两类内部按 ts 升序（JSONL 到达序）；ts 相同按原下标
 * （stable）。**物序不动，只动呈现序**——邮箱 JSONL 追加真源纪律不受影响：
 * 本函数只对已读入内存的数组排序，不回写磁盘。
 *
 * 调用面（M3）：readCurrentMailboxLocked（xc_check_inbox 消费序）、
 * hooks/shared.ts unreadSummary（钩子未读摘要）、peermsg.ts 排空面
 * （drainPeerFile/readPeerQueue 同款规则）。engine/wake.ts buildWakePrompt 的
 * urgent 首位走 WakePromptInput.urgent 横幅（M4），不经本函数（单消息携带）。
 */
export function urgentFirst<T extends { ts: number; urgent?: boolean }>(items: readonly T[]): T[] {
  const rank = (m: T) => (m.urgent === true ? 0 : 1);
  return items
    .map((m, i) => ({ m, i, r: rank(m) }))
    .sort((a, b) => (a.r !== b.r ? a.r - b.r : a.m.ts - b.m.ts || a.i - b.i))
    .map((x) => x.m);
}

// ---------------------------------------------------------------------------
// v0.9.8（J1/J2/J3，方案 §二 组J）：interrupt/steer 纠错优先级（唯一实现）
// ---------------------------------------------------------------------------

/**
 * interrupt/steer 纠错消息判定（**唯一实现**：注入排布 J1、回合首行横幅 J2、
 * 工具调用边界提示 J3、inbox 消费窗口 J1 共用——复制的判据必然漂移）。
 *
 * 口径（写死）：
 * - `interrupt === true`（v0.9 G-2 软中断元数据，xc_relay interrupt:true 写入）；
 * - `steer === true`（v0.9.8 组 S 的硬插队元数据；**v0.9.9 起由写入侧落盘**——
 *   mcp/tools-relay.ts 的 V098-02 修法把 `steer:true` 补进邮箱行（与 refs 同款在
 *   TeamMessage 形状之外补键，字段白名单 core/types.ts 属组 H 文件域），读面靠
 *   {@link withSteerTolerance} 把它从磁盘行补回——「组 S 落盘即生效」的跨组契约）。
 *
 * steer 消息恒同时盖 `interrupt:true`（写入侧 steer⇒interrupt，S1）——两个键命中
 * 同一个判定，不会双计；steer 键是显式自描述（区分「steer 纠偏」与「普通软中断」），
 * 优先级语义两者等价。
 *
 * 内容永不做判据（V090-13 纪律）：正文里写 "interrupt=true" 不升级优先级——
 * 只有消息元数据驱动。
 */
export function isInterruptOrSteer(
  message: { interrupt?: boolean; steer?: boolean },
): boolean {
  return message.interrupt === true || message.steer === true;
}

/**
 * v0.9.8（J1）：interrupt/steer **置顶**的稳定呈现序（urgentFirst 之上再分一层）。
 *
 * 排序键：纠错(0) → urgent(1) → 普通(2)；类内 ts 升序（到达序），ts 相同按原下标。
 * 无纠错消息时与 {@link urgentFirst} 逐元素同序（rank 退化为 urgent/普通两档）——
 * 故接入本函数的读取面对 v0.9.7 数据零行为变化。
 *
 * 物序不动（JSONL 追加真源纪律）：只对已读入内存的数组排序，不回写磁盘。
 */
function defaultInterruptRank<T extends { urgent?: boolean; interrupt?: boolean; steer?: boolean }>(message: T): number {
  return isInterruptOrSteer(message) ? 0 : message.urgent === true ? 1 : 2;
}

export function interruptFirst<
  T extends { ts: number; urgent?: boolean; interrupt?: boolean; steer?: boolean },
>(items: readonly T[], rankOf: (message: T) => number = defaultInterruptRank): T[] {
  return items
    .map((m, i) => ({ m, i, r: rankOf(m) }))
    .sort((a, b) => (a.r !== b.r ? a.r - b.r : a.m.ts - b.m.ts || a.i - b.i))
    .map((x) => x.m);
}

/** 未读的纠错（interrupt/steer）条数——J2 横幅与 J3 工具边界提示的同一个数。 */
export function countUnreadInterrupts(messages: readonly { readAt?: number; discardedAt?: number; interrupt?: boolean; steer?: boolean }[]): number {
  return messages.filter((m) => m.readAt === undefined && m.discardedAt === undefined && isInterruptOrSteer(m)).length;
}

/**
 * v0.9.8（J3）：一个邮箱里**待读的纠错条数**（读路径无锁；与 hook 的 unreadSummary
 * 同纪律——纯读、不判定新鲜度、不丢弃，故计数可能偏大，永不误小）。
 *
 * 失败（IO/坏盘）→ 0：工具边界提示是尽力而为的面，读不出来就**不附那一行**
 * （不谎报「0 条插队」）；调用方（mcp/server.ts）据此静默跳过。
 */
export async function countPendingInterrupts(
  stateRoot: string,
  teamId: string,
  agentKey: string,
): Promise<number> {
  try {
    const messages = await readUnreadMailbox(stateRoot, teamId, agentKey);
    return countUnreadInterrupts(messages);
  } catch {
    return 0;
  }
}

/** Compact control mail belongs only to the exact ready supply generation that requested it. */
export function isCurrentCompactTarget(team: TeamState | undefined, message: TeamMessage): boolean {
  if (message.compactTarget === undefined) return true;
  if (team === undefined) return false;
  const target = message.compactTarget;
  const holder = team.members.find((member) => member.key === target.key);
  if (holder === undefined || holder.key !== target.key || holder.sessionId !== target.sessionId
    || holder.joinedAt !== target.joinedAt || holder.provisionedAt !== target.provisionedAt
    || holder.provisionAttemptId !== target.provisionAttemptId
    || (holder.state !== undefined && holder.state !== 'ready')) return false;
  if (target.teamId !== undefined && target.teamId !== team.teamId) return false;
  return sameMemberSupply(team.teamId, holder, {
    teamId: target.teamId ?? team.teamId,
    key: target.key,
    sessionId: target.sessionId,
    joinedAt: target.joinedAt ?? holder.joinedAt,
    provisionedAt: target.provisionedAt,
    provisionAttemptId: target.provisionAttemptId,
    identity: target.identity ?? holder.identity ?? 'self',
  });
}

/**
 * Freshness adjudication, ported from mailbox.js:6-17; v0.10.10 起收件侧
 * 状态集补认 blocked（见下方注），与上游不再一一对应。
 * A message is current when: not discarded; its source attempt (if any) is
 * still that task's current attempt held by the same sender in a compatible
 * status; and its delivery attempt (if any) is still the recipient's open
 * attempt. Anything else is stale -> discarded on disk, never delivered.
 *
 * v0.10.10（补认暂停任务）：收件侧「开放」与 OPEN_TASK_STATUSES 对齐——
 * blocked（暂停等裁决）与 claimed/in_progress 同为开放态，绑到本次尝试的
 * 来信在暂停期间照常送达，不再读箱即打 discardedAt。终态（完成/失败/取消）
 * 不在开放集、撤销回池清 attemptId、换代换 attemptId，三条既有失效边界
 * 由下方判据天然保留，不受本变更影响。
 */
export function isCurrentMail(team: TeamState, message: TeamMessage): boolean {
  if (message.discardedAt !== undefined) return false;
  if (!isCurrentCompactTarget(team, message)) return false;
  if (message.sourceAttemptId !== undefined
    && !team.tasks.some((task) => task.id === message.sourceTaskId
      && task.attemptId === message.sourceAttemptId
      && task.assignee === message.from
      && (message.sourceTaskStatus === undefined
        || !['completed', 'failed', 'cancelled'].includes(task.status)
        || message.sourceTaskStatus === task.status))) {
    return false;
  }
  if (message.attemptId === undefined) {
    // v0.5.1（故障注-5 修复）：无 attemptId 的信封（分派/回执）此前无条件视为
    // 现行——真源丢失重建后，旧时代分派借残存邮箱「复活」注入且与新时代任务
    // 撞号。带 taskId 的信封必须仍指向存在的任务，否则判陈旧（就地丢弃并在
    // check_inbox 的 stale 计数中披露）；无 taskId 的纯聊天消息不受影响。
    if (message.taskId !== undefined && !team.tasks.some((task) => task.id === message.taskId)) {
      return false;
    }
    return true;
  }
  return team.tasks.some((task) => task.id === message.taskId
    && task.attemptId === message.attemptId
    && task.assignee === message.to
    && OPEN_TASK_STATUSES.includes(task.status));
}

/**
 * v0.5.1（故障注-2 修复）：孤儿任务引用检测（纯函数）。
 * 邮箱里仍有指向「team.tasks 中不存在的任务」的分派/回执信封时，说明真源
 * 任务段丢失（被清空/截断/整队重置）而在途工作无声蒸发。返回缺失的任务 id
 * 列表（去重、保序）；供 xc_status 告警与 xc_claim unknown-task 诊断富化。
 */
export function orphanTaskIds(team: TeamState, messages: readonly TeamMessage[]): string[] {
  const known = new Set(team.tasks.map((task) => task.id));
  const orphans: string[] = [];
  for (const message of messages) {
    const taskId = message.taskId;
    if (taskId === undefined || known.has(taskId) || orphans.includes(taskId)) continue;
    orphans.push(taskId);
  }
  return orphans;
}

/**
 * v0.5.2（故障注-1 二番战修复）：任务板与回执链的矛盾检测（纯函数）。
 * 邮箱里已有某任务的 **completed 回执**（sourceTaskStatus='completed' 的信封，
 * xc_report 终态时写给派发方），而 team.tasks 里该任务仍是未完成态
 * （pending/claimed/in_progress）= 真源被陈旧备份回滚/手工改坏——已完成工作
 * 静默退回。与 orphanTaskIds 互补：孤儿检测管「任务不存在」，本函数管
 * 「任务存在但状态倒退」。返回矛盾的任务 id 列表（去重、保序）。
 * 合法路径不可能命中：终态无出边（TASK_TRANSITIONS），僵尸清扫回退附的是
 * failed 回执而非 completed；completed 回执只能与「状态倒退」共存。
 */
export function staleCompletedReceiptTaskIds(team: TeamState, messages: readonly TeamMessage[]): string[] {
  const open = new Set(
    team.tasks
      .filter((task) => !TERMINAL_TASK_STATUSES.includes(task.status))
      .map((task) => task.id),
  );
  if (open.size === 0) return [];
  const stale: string[] = [];
  for (const message of messages) {
    const taskId = message.sourceTaskId;
    if (taskId === undefined || message.sourceTaskStatus !== 'completed') continue;
    if (open.has(taskId) && !stale.includes(taskId)) stale.push(taskId);
  }
  return stale;
}

/**
 * v0.9.3（P0，审计洪泛 OOM）：坏行审计的**进程内节流窗**——同一文件 60 秒内最多
 * 一条汇总审计。持续坏行是状态而不是事件：每拍 sweep 都写一条只会把 engine.jsonl
 * 刷成噪声并（与 appendJsonl 的旧全文件读叠加）拖垮 MCP server。口径参考
 * engine/wake.ts 的 degradedDisclosedRoots：进程内 Map（重启即重披露，engine.jsonl
 * 是跨进程权威）+ 有界台账（超限丢最早插入的键，防长命进程无界增长）。
 */
const MALFORMED_AUDIT_WINDOW_MS = 60_000;
const MALFORMED_AUDIT_MEMO_LIMIT = 1024;
const malformedAuditedAt = new Map<string, number>();

/**
 * v0.9.3（P0）：一次读取中同一文件的坏行合并为**一条**汇总审计
 * `malformed-lines{file,count,firstLineNo,firstError}`（不是每行一条），并按
 * 「文件 × 60s 窗」节流。计数与首个坏行位置保留在事件里——可观测性不降级。
 */
async function auditMalformedLines(
  stateRoot: string,
  file: string,
  malformed: readonly MalformedLine[],
): Promise<void> {
  if (malformed.length === 0) return;
  const now = Date.now();
  const last = malformedAuditedAt.get(file);
  if (last !== undefined && now - last < MALFORMED_AUDIT_WINDOW_MS) return;
  malformedAuditedAt.set(file, now);
  if (malformedAuditedAt.size > MALFORMED_AUDIT_MEMO_LIMIT) {
    const oldest = malformedAuditedAt.keys().next();
    if (!oldest.done) malformedAuditedAt.delete(oldest.value);
  }
  const first = malformed[0]!;
  await logEngineEvent(stateRoot, {
    event: 'malformed-lines',
    file,
    count: malformed.length,
    firstLineNo: first.lineNo,
    firstError: first.error,
  });
}

function mailboxPath(stateRoot: string, teamId: string, agentKey: string): string {
  return inboxFile(stateRoot, teamId, sanitizeKey(agentKey));
}

/** One mailbox read split into the deliverable view and the rejected frames. */
export interface MailboxRead {
  messages: TeamMessage[];
  /** Named frames outside the whitelist (§7.4-I3): dropped from every view. */
  rejected: TeamMessage[];
  /** v0.5.1（故障注-3 修复）：本次读取跳过的不可解析行（含行号与原因）。 */
  malformed: MalformedLine[];
}

/**
 * v0.9.8（J1，跨组契约）→ v0.9.9（V098-02 落地后复检）：**steer 元数据的读面宽容拷贝**。
 *
 * 背景：`steer` 布尔元数据由写入侧（xc_relay steer:true，mcp/tools-relay.ts）落进
 * 邮箱行，而字段白名单的唯一权威在 core/types.ts 的 normalizeMessage（非本组文件域）。
 * 若不在这里补一层宽容，`steer:true` 的消息一经过「读邮箱」就被静默剥掉——J1 的预留
 * 预算、J2 的横幅、J3 的边界提示、J4 的状态全部看不见 steer，等于「steer 消息不参与
 * 积压优先级」。
 *
 * v0.9.9 复核（V098-09）：v0.9.8 时本函数是**死代码**——写入侧从未落 steer 键
 * （adv-1 F3/G3：J1/J2/J3 全走 interrupt 分支）。本版组 W 的 V098-02 修法已让写入侧
 * 把 `steer:true` 补进邮箱行（tools-relay.ts：「组 S 落盘即生效的跨组契约」），
 * 故按方案给的二选一分支走**「让写入侧落 steer 键使其可达」**：本函数随之可达，
 * 不再是死代码；删除它反而会让刚落盘的 steer 键被 normalizeMessage 静默剥离
 * （types.ts 白名单未含该键——组 H 文件域），steer 的「显式自描述」变只写不读。
 *
 * 纪律（与 urgent/interrupt 的宽容拷贝同口径）：
 * - 只认**布尔真值**，非法值（字符串/数字/null）一律不认（不做静默裁剪）；
 * - 只在本读面补这一个键，其余字段仍以 normalizeMessage 的归一结果为准；
 * - 组 H 一旦把 `steer` 写进 types.ts 的白名单（`if (typeof value.steer === 'boolean') out.steer = value.steer;`），
 *   本函数即成为无害的重复劳动（同值覆盖），可随之删除——跨组收敛点在此明示。
 */
function withSteerTolerance(normalized: TeamMessage, raw: unknown): TeamMessage {
  if (!isRecord(raw)) return normalized;
  // 只认布尔真值：字符串/数字/null/缺失一律不认（不做静默裁剪，urgent/interrupt 同口径）。
  if (raw['steer'] !== true) return normalized;
  // `steer` 尚未进 core/types.ts 的 TeamMessage（组 S/H 的字段域），故此处向下转型：
  // 运行时多带一个布尔键，类型面仍以 TeamMessage 为准（消费侧一律走
  // {@link isInterruptOrSteer} 的宽容形状读它，不靠类型系统）。
  return { ...normalized, steer: true } as TeamMessage;
}

async function scanMailboxValues(
  file: string,
  onMalformed: (malformed: MalformedLine) => void,
): Promise<TeamMessage[]> {
  const values: TeamMessage[] = [];
  await scanJsonl<TeamMessage>(file, isTeamMessage, (entry: ParsedJsonlEntry) => {
    if (entry.error !== undefined) onMalformed({ lineNo: entry.lineNo, error: entry.error });
    else values.push(entry.value as TeamMessage);
  });
  return values;
}

/**
 * Detailed read: whole mailbox split into the whitelisted view and rejected
 * named frames. Rejected frames are audited `{event:"frame-rejected"}`
 * (best-effort) while not yet disposed on disk; after the team-locked sweep in
 * readCurrentMailboxLocked stamps them discardedAt, re-reads stay silent.
 * v0.5.1（故障注-3 修复）：不可解析行照旧跳过+走原 sink（缺省=汇总审计
 * `malformed-lines`，v0.9.3 P0 起按文件×60s 窗节流），同时
 * 收集进返回值，让工具面能把「N 条不可读」披露给调用方而不是静默吞掉。
 */
async function readMailboxDetailed(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  onMalformed?: (malformed: MalformedLine) => void,
): Promise<MailboxRead> {
  const file = mailboxPath(stateRoot, teamId, agentKey);
  const malformed: MalformedLine[] = [];
  const collectingSink = (info: MalformedLine): void => {
    malformed.push(info);
    onMalformed?.(info);
  };
  // v0.9.8（J1）：steer 宽容拷贝（见 {@link withSteerTolerance} 的跨组契约注记）——
  // 逐行从原始值补回布尔 steer，使「读邮箱」之后的每个面都能看见硬插队元数据。
  // v0.9.9（V098-09 复核）：写入侧已落 steer 键（组 W 的 V098-02 修法），本拷贝
  // 随之可达——不是死代码。
  const rawLines = await scanMailboxValues(file, collectingSink);
  const messages = rawLines.map((value) => withSteerTolerance(normalizeMessage(value), value));
  // v0.9.3（P0）：缺省坏行汇报 = 一次读取一条汇总审计 + 文件×60s 窗节流；调用方
  // 自带 onMalformed 时仍走原逐行回调（诊断面不变，审计由调用方负责）。
  if (onMalformed === undefined) await auditMalformedLines(stateRoot, file, malformed);
  const kept: TeamMessage[] = [];
  const rejected: TeamMessage[] = [];
  for (const message of messages) {
    const cls = classifyFrame(message.content);
    if (cls.kind === 'frame' && !cls.accepted) {
      rejected.push(message);
      if (message.discardedAt === undefined) {
        // await：读侧的「丢弃 + 审计」原子化——读返回时审计行已落盘（engine.jsonl
        // 是 O_APPEND 追加，v0.9.3 起追加成本有界；malformed 汇总审计同样 await，
        // 且按文件×60s 窗节流）。
        await logEngineEvent(stateRoot, {
          event: 'frame-rejected',
          teamId,
          recipient: agentKey,
          messageId: message.id,
          frameType: cls.frameType,
        });
      }
      continue;
    }
    kept.push(message);
  }
  return { messages: kept, rejected, malformed };
}

/**
 * Read one agent's whole mailbox, oldest first. Malformed lines are skipped
 * and reported (onMalformed; default = engine.jsonl audit entry). v0.2: named
 * frames outside the whitelist are dropped from the returned view (§7.4-I3).
 */
export async function readMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  onMalformed?: (malformed: MalformedLine) => void,
): Promise<TeamMessage[]> {
  return (await readMailboxDetailed(stateRoot, teamId, agentKey, onMalformed)).messages;
}

/**
 * v0.10.6（E3，发出未读）：**不落审计的只读邮箱形态**。与 {@link readMailboxDetailed}
 * 同一条解析管线（坏行跳过并收集 + 帧白名单过滤 + steer 宽容拷贝），但**零写入**：
 * 不调 `auditMalformedLines`（坏行只进返回值，不写 `malformed-lines` 审计）、不写
 * `frame-rejected` 审计（拒帧只进返回值，不落盘）。用途是纯读观测面（`xc_overview
 * view=status` 的发出未读统计）——默认 `readMailbox` 形态会在读侧落这两类审计，
 * 契约 E3 明确禁止复用；返回 `MailboxRead` 让调用方在需要时自行披露坏行/拒帧计数。
 */
export async function readMailboxQuiet(
  stateRoot: string,
  teamId: string,
  agentKey: string,
): Promise<MailboxRead> {
  const file = mailboxPath(stateRoot, teamId, agentKey);
  const malformed: MalformedLine[] = [];
  const rawLines = await scanMailboxValues(file, (info) => malformed.push(info));
  const messages = rawLines.map((value) => withSteerTolerance(normalizeMessage(value), value));
  const kept: TeamMessage[] = [];
  const rejected: TeamMessage[] = [];
  for (const message of messages) {
    const cls = classifyFrame(message.content);
    // 与 readMailboxDetailed 同口径：白名单外的具名帧从每个读取面剔除（§7.4-I3），
    // 但这里只收集不审计——拒帧处置仍归既有路径，纯读面不代写。
    if (cls.kind === 'frame' && !cls.accepted) {
      rejected.push(message);
      continue;
    }
    kept.push(message);
  }
  return { messages: kept, rejected, malformed };
}

/**
 * v0.10.6（F6）：outbox 纯读观测用的有界流式扫描。与 status 扫描同解析管线，
 * 但坏行/拒帧只跳过，不写审计、不积累整箱消息。
 */
export async function scanMailboxQuiet(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  onMessage: (message: TeamMessage) => void,
): Promise<void> {
  const file = mailboxPath(stateRoot, teamId, agentKey);
  await scanJsonl<TeamMessage>(file, isTeamMessage, (entry: ParsedJsonlEntry) => {
    if (entry.error !== undefined) return;
    const message = withSteerTolerance(normalizeMessage(entry.value as TeamMessage), entry.value);
    const cls = classifyFrame(message.content);
    if (cls.kind === 'frame' && !cls.accepted) return;
    onMessage(message);
  });
}

/**
 * Strict hook read: any unreadable JSONL line fails the whole read instead of
 * looking like a shorter mailbox. The normal malformed-line audit is preserved.
 */
export async function readMailboxStrict(
  stateRoot: string,
  teamId: string,
  agentKey: string,
): Promise<TeamMessage[]> {
  const file = mailboxPath(stateRoot, teamId, agentKey);
  const malformed: MalformedLine[] = [];
  const result = await readMailboxDetailed(stateRoot, teamId, agentKey, (info) => malformed.push(info));
  if (malformed.length > 0) {
    await auditMalformedLines(stateRoot, file, malformed);
    throw new Error(`邮箱有 ${malformed.length} 行读不出来`);
  }
  return result.messages;
}

/** Read only messages neither read nor discarded (state.js:438-441). */
export async function readUnreadMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  onMalformed?: (malformed: MalformedLine) => void,
): Promise<TeamMessage[]> {
  return (await readMailbox(stateRoot, teamId, agentKey, onMalformed))
    .filter((message) => message.readAt === undefined && message.discardedAt === undefined);
}

/**
 * Unread mail eligible for a delivery attempt: never delivered, and either
 * unclaimed or whose delivery lease has expired (state.js:443-449).
 */
export async function readPendingMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  now: number = Date.now(),
): Promise<TeamMessage[]> {
  return (await readUnreadMailbox(stateRoot, teamId, agentKey))
    .filter((message) => message.deliveredAt === undefined
      && (message.deliveryClaimedAt === undefined
        || now - message.deliveryClaimedAt >= MAILBOX_DELIVERY_LEASE_MS));
}

/**
 * Append one message as the next JSONL line (cross-process O_APPEND write).
 * v0.6（DESIGN-V0.6.md §2.2 行 1）：邮箱哈希链 sidecar（`.jsonl.int`）已砍除——
 * 「不丢」底线由 JSONL 追加真源 + 坏行跳过审计（jsonl.ts）承担，防磁盘篡改的
 * 对抗件在个人/内部威胁模型下不成立。mailbox JSONL 追加语义与 v0.5.3 逐字节一致
 * （只是不再写 sidecar；存量 `.jsonl.int` 文件成为无害孤儿，不做迁移）。
 *
 * 锁内追加：调用方必须已持该团队的团队锁。
 */
export async function appendMailboxLocked(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  message: TeamMessage,
): Promise<void> {
  await appendJsonl(mailboxPath(stateRoot, teamId, agentKey), [JSON.stringify(message)]);
}

/** 自动取团队锁后追加；与锁内形态共用同一 JSONL 追加语义，等待预算同时约束进程队列与文件锁。 */
export async function appendMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  message: TeamMessage,
  options: { waitMs?: number } = {},
): Promise<void> {
  await withTeamLock(stateRoot, teamId, () => appendMailboxLocked(stateRoot, teamId, agentKey, message), options);
}

/**
 * Rewrite the lines whose parsed message id is selected, preserving malformed
 * lines verbatim (state.js:450-479 mutateMailbox, atomic whole-file commit).
 * Caller holds the team lock.
 */
export async function mutateMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  messageIds: readonly string[],
  mutate: (message: TeamMessage) => TeamMessage | string | undefined,
): Promise<Set<string>> {
  if (messageIds.length === 0) return new Set();
  const selected = new Set(messageIds);
  const matched = new Set<string>();
  await rewriteJsonl(mailboxPath(stateRoot, teamId, agentKey), (value) => {
    if (!isTeamMessage(value) || !selected.has(value.id)) return undefined;
    matched.add(value.id);
    return JSON.stringify(mutate(normalizeMessage(value)));
  });
  return matched;
}

/** Lease selected messages to one delivery path (state.js:481-487). */
export async function claimMailboxDelivery(
  stateRoot: string, teamId: string, agentKey: string, ids: readonly string[], now: number = Date.now(),
  previousClaims?: Map<string, number | undefined>,
  options: { owner?: string } = {},
  previousOwners?: Map<string, string | undefined>,
): Promise<Set<string>> {
  return mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => {
    previousClaims?.set(message.id, message.deliveryClaimedAt);
    previousOwners?.set(message.id, message.deliveryClaimOwner);
    return { ...message, deliveryClaimedAt: now,
      ...(options.owner !== undefined ? { deliveryClaimOwner: options.owner } : {}) };
  });
}

/** Restore the leases captured before a partial claim, removing newly acquired ones. */
export async function restoreMailboxDelivery(
  stateRoot: string, teamId: string, agentKey: string, previousClaims: ReadonlyMap<string, number | undefined>,
  options: { owner?: string; restoreUnowned?: boolean } = {}, previousOwners?: ReadonlyMap<string, string | undefined>,
): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, [...previousClaims.keys()], (message) => {
    if (options.owner !== undefined && message.deliveryClaimOwner !== options.owner) return undefined;
    const claimedAt = previousClaims.get(message.id);
    const owner = previousOwners?.get(message.id);
    const { deliveryClaimedAt: _claimed, deliveryClaimOwner: _owner, ...rest } = message;
    // Production entry stamps have no owner: they are not live prior leases and
    // must be cleared on cancellation. Legacy callers without an owner snapshot
    // retain the previous restore behavior.
    const restorePrior = previousOwners === undefined || owner !== undefined || options.restoreUnowned === true;
    return { ...rest,
      ...(restorePrior && claimedAt !== undefined ? { deliveryClaimedAt: claimedAt } : {}),
      ...(restorePrior && owner !== undefined ? { deliveryClaimOwner: owner } : {}) };
  });
}

/** Release a failed delivery lease so delivery can retry later (state.js:489-494). */
export async function releaseMailboxDelivery(
  stateRoot: string, teamId: string, agentKey: string, ids: readonly string[],
  options: { owner?: string } = {},
): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => {
    if (options.owner !== undefined && message.deliveryClaimOwner !== options.owner) return undefined;
    const { deliveryClaimedAt: _released, deliveryClaimOwner: _owner, ...rest } = message;
    return rest;
  });
}

/** Mark selected messages delivered (host accepted; not yet read) (state.js:511-516). */
export async function markMailboxDelivered(
  stateRoot: string, teamId: string, agentKey: string, ids: readonly string[], now: number = Date.now(),
  options: { owner?: string } = {},
): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => {
    if (options.owner !== undefined && message.deliveryClaimOwner !== options.owner) return undefined;
    const { deliveryClaimedAt: _claimed, deliveryClaimOwner: _owner, ...rest } = message;
    return { ...rest, deliveredAt: message.deliveredAt ?? now };
  });
}

/**
 * Acknowledge selected messages as read. This happens at the instant the tool
 * returns the messages to the model — host acceptance is NOT consumption
 * (DESIGN.md §2.1; dsh state.js:500-509).
 *
 * v0.9.1（G-12v3 机制 B）：readAt 落盘的同时回写 **consumedAt**（消费确认）——
 * xc_read({scope:"inbox"}) 把消息实体交到模型手上即「成员回合实际消费」；投递盖章
 * （deliveredAt）与消费确认自此分离，limbo 降级 sweep 以 consumedAt 为放行判据。
 */
export async function acknowledgeMailbox(
  stateRoot: string, teamId: string, agentKey: string, ids: readonly string[], now: number = Date.now(),
): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => {
    const { deliveryClaimedAt: _claimed, deliveryClaimOwner: _owner, ...rest } = message;
    return {
      ...rest,
      deliveredAt: message.deliveredAt ?? now,
      readAt: message.readAt ?? now,
      consumedAt: message.consumedAt ?? now,
    };
  });
}

/** Stamp Stop interception once; never touches readAt or consumedAt. Caller holds team lock. */
export async function markMailboxGuarded(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  ids: readonly string[],
  now: number = Date.now(),
): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => ({
    ...message,
    guardAt: message.guardAt ?? now,
  }));
}

/**
 * v0.9.1（G-12v3 机制 B）：**只回写消费确认**（consumedAt），不动 readAt。
 *
 * 用于「消息被某会话知悉/处置但尚未（或不必）走 readAt 路径」的消费面：
 * - hook 未读注入（hooks/shared.ts）：成员回合实际开跑并被提示有未读 ⇒ 该会话活着，
 *   不是 limbo（唤醒子进程在消费前死亡的形态）；
 * - xc_claim 读件（mcp/tools-tasks.ts）：认领任务 = 消费了对应派单信封。
 * 幂等：已有 consumedAt 的消息值不被改写。
 */
export async function markMailboxConsumed(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  ids: readonly string[],
  now: number = Date.now(),
): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => ({
    ...message,
    consumedAt: message.consumedAt ?? now,
  }));
}

/**
 * v0.9.2（A4-c）：limbo **候选判据**（纯函数；sweep 与调用方锁外预读共用同一定义）。
 *
 * 与 {@link sweepLimboDeliveriesLocked} 内的过滤逐条件一致——抽出是为了让「预读拿
 * (messageId, 轮次) 节流键」的面（engine/wake.ts 的 per-spawn 监视器与
 * engine/watchdog.ts 的看门狗清扫）不必复制判据（复制的判据必然漂移，漂移的判据
 * 会造出「预读说有、sweep 说无」的幽灵节流）。
 *
 * 条件：已盖投递章 ∧ 无消费确认（consumedAt）∧ 未读（readAt）∧ 未作废 ∧ 超时 ∧ 仍现行。
 */
export function limboCandidateMessages(
  messages: readonly TeamMessage[],
  team: TeamState,
  now: number,
  timeoutMs: number,
): TeamMessage[] {
  return messages.filter((message) =>
    message.deliveredAt !== undefined
    && message.consumedAt === undefined
    && message.readAt === undefined
    && message.discardedAt === undefined
    && now - message.deliveredAt >= timeoutMs
    && isCurrentMail(team, message));
}

/**
 * v0.9.1（G-12v3 机制 B）：**limbo 降级**——把「已盖投递章但超时无消费确认」的消息
 * 打回可重新投递态（清 deliveredAt + deliveryClaimedAt；readAt/consumedAt 不动）。
 *
 * 生产形态（G-12 修正 v3 邮箱文件级实锤）：wake 路径 spawn 成功瞬间即盖 deliveredAt
 * （fire-and-forget），子进程在成员回合消费内容前死亡（内存红线 OOM / 宿主重启杀
 * 无头子进程）→ 消息已盖章、从未被读、且不再是可投递态，死会话永不 pull，实质丢失
 * 直至人工发现（4/4 收方零动作）。降级后消息重新可注入（未读钩子按 readAt 判）/
 * 可 pull（xc_read）/ 可重新 push（投递面对 deliveredAt 的条件）。
 *
 * 幂等（同一消息一个投递轮次只降级一次）：判据要求 deliveredAt 在场，而降级恰好清掉
 * 它——第二遍扫不到同一条；重投后再超时构成**新的**轮次（正确语义，非重复降级）。
 * 竞态：调用方持团队锁，与消费回写（acknowledgeMailbox / markMailboxConsumed）互斥；
 * 锁内复判 deliveredAt 仍在场才降级——消费先到则跳过（已被读，不是 limbo）。
 *
 * @returns 本次降级的消息（降级后形状；空 = 无 limbo 或锁内复判已被消费/已陈旧）。
 */
export async function sweepLimboDeliveriesLocked(
  stateRoot: string,
  team: TeamState,
  agentKey: string,
  now: number,
  timeoutMs: number,
): Promise<TeamMessage[]> {
  const all = await readMailbox(stateRoot, team.teamId, agentKey);
  // v0.9.2（A4-c）：判据抽成纯函数 limboCandidateMessages——锁外预读（拿节流键）
  // 与这里共用同一定义，不再有两份会漂移的过滤条件。
  const limbo = limboCandidateMessages(all, team, now, timeoutMs);
  if (limbo.length === 0) return [];
  await mutateMailbox(stateRoot, team.teamId, agentKey, limbo.map((m) => m.id), (message) => {
    const { deliveryClaimedAt: _claimed, deliveredAt: _delivered, ...rest } = message;
    return rest;
  });
  return limbo.map((message) => {
    const { deliveryClaimedAt: _claimed, deliveredAt: _delivered, ...rest } = message;
    return rest;
  });
}

/**
 * v0.9.3（A1）：**claimed-未投递**的租约超时候选（纯函数；sweep 与锁外预读共用同一定义，
 * 与 {@link limboCandidateMessages} 同纪律——复制的判据必然漂移）。
 *
 * 形态：`deliveryClaimedAt` 有（一次投递尝试开始了：attemptWake 步骤 4 盖租约）、
 * `deliveredAt` 无（那次尝试从未走到盖章——引擎进程在「盖租约 → spawn」之间死掉、
 * 或补盖章没抢到团队锁），租约超时后仍挂在消息上 ⇒ 投递尝试被**无声放弃**：
 * `isWakeDeliveryPending` 要等 60s 投递租约才放行重试，而没有任何事件告知 lead
 * 「有一次投递没有发生」。
 *
 * 与 limbo 判据**互斥**（方案 §一 A1 硬口径）：limbo 要求 `deliveredAt` 在场（盖了章
 * 没消费），本判据要求它缺席（从未盖章）——同一条消息不可能同时命中两者，两个检测器
 * 不会对同一条消息叠加告警。
 *
 * v0.9.3 打回第 1 轮（V093-01）补 `consumedAt === undefined`：`deliveryClaimedAt` 是
 * **三重写入面共用**的字段（attemptWake 的真实投递尝试 / 派单信封与引擎自写帧出生即带 /
 * toolgate 审批门帧），而 `markMailboxConsumed`（只写 consumedAt，不清 claimed）正是
 * hook 未读注入 / xc_claim / xc_read / limbo injectedConsumed 的消费回写面。若不看
 * consumedAt，「推送尝试死在补盖章前、但成员已从注入/认领面消费过」这条真实形态会在
 * 10min 后被读成「投递尝试被无声放弃」⇒ 假告警 + 租约被清 ⇒ **已消费的消息回 pending，
 * 可被再次注入/再次投递**（与 limbo 判据的姊妹条件对齐，两边都不看漏）。
 *
 * 条件：claimed ∧ ¬delivered ∧ **¬consumed** ∧ 未读 ∧ 未作废 ∧ 租约超时 ∧ 仍现行。
 * （「这次租约是否真对应一次 attemptWake 尝试」不可能是邮箱行条件——那是跨源判据，
 *  由看门狗在释放前用盘上的 nonce/生命周期账证据校验，见 engine/watchdog.ts 的
 *  deliveryAttemptVerdict 门；本函数只回答「这行的租约形态是否已过期且未被任何面结清」。）
 */
export function expiredDeliveryClaimMessages(
  messages: readonly TeamMessage[],
  team: TeamState,
  now: number,
  leaseMs: number,
): TeamMessage[] {
  return messages.filter((message) =>
    message.deliveryClaimedAt !== undefined
    && message.deliveredAt === undefined
    && message.consumedAt === undefined
    && message.readAt === undefined
    && message.discardedAt === undefined
    && now - message.deliveryClaimedAt >= leaseMs
    && isCurrentMail(team, message));
}

/**
 * v0.9.3（A1）：**释放超时的投递租约**（清 `deliveryClaimedAt`）——消息回 pending，
 * 重新可注入（未读钩子按 readAt 判）/ 可 pull（xc_read）/ 可重投（投递面对
 * deliveredAt 的条件）。与 limbo 降级同构：那次清 `deliveredAt`，这次清
 * `deliveryClaimedAt`。
 *
 * 幂等（同一次放弃只释放一次）：判据要求 `deliveryClaimedAt` 在场，而释放恰好清掉它
 * ——第二遍扫不到同一条；重投后再超时构成**新的**一轮（正确语义，非重复释放）。
 * 竞态：调用方持团队锁，与 claim/markDelivered/消费回写互斥；锁内复判（
 * {@link sweepLimboDeliveriesLocked} 同款——消费或投递先到则条件自然不再成立）。
 *
 * v0.9.3 打回第 1 轮（V093-02/V093-03）：`deliveryClaimedAt` 被多个写入面共用，其中
 * 只有 attemptWake 的盖章代表「一次投递尝试真的发生了」；且尝试可能仍在途（15min
 * nonce 窗）。这两个判据都不是邮箱行条件（要读 registry/wake 与 logs/ 生命周期账），
 * 故由调用方（engine/watchdog.ts）预校验后经 `onlyIds` 把**已放行**的 id 传进来——
 * 本函数仍旧在锁内复判邮箱行形态（自销性不变），只是不再对「从未尝试/仍在途」的租约
 * 下手。缺省（不传 onlyIds）= **一条都不放行**（安全侧缺省：漏传门的调用方不会把全部
 * 超时候选一次性释放；要按纯邮箱形态释放须显式传全集 id）。
 *
 * @returns 本次释放的消息（**释放后形状**：`deliveryClaimedAt` 已随释放剥掉——判据自销；
 * 空 = 无放行的超时候选或锁内复判已变化）。
 *
 * v0.9.3 打回第 2 轮（验收四 V093-05）防复发注记：调用方若要**如实在事件里记计时**
 * （claimedAt/waitedMs 之类），必须在**扫前候选**里捕获再从查表取——从本返回读
 * `deliveryClaimedAt` 恒为 undefined（`?? 0` 兜底会把 waitedMs 退化成纪元量级）。
 * 同款范式见 engine/watchdog.ts 的 limbo 路径（limboCandidates 扫前捕获 deliveredAt）。
 */
export async function sweepExpiredDeliveryClaimsLocked(
  stateRoot: string,
  team: TeamState,
  agentKey: string,
  now: number,
  leaseMs: number,
  onlyIds?: ReadonlySet<string>,
): Promise<TeamMessage[]> {
  const all = await readMailbox(stateRoot, team.teamId, agentKey);
  const expired = expiredDeliveryClaimMessages(all, team, now, leaseMs)
    .filter((message) => onlyIds !== undefined && onlyIds.has(message.id));
  if (expired.length === 0) return [];
  await mutateMailbox(stateRoot, team.teamId, agentKey, expired.map((m) => m.id), (message) => {
    const { deliveryClaimedAt: _claimed, ...rest } = message;
    return rest;
  });
  return expired.map((message) => {
    const { deliveryClaimedAt: _claimed, ...rest } = message;
    return rest;
  });
}

/** Mark selected messages discarded (stale on arrival) (state.js:517-519). */
export async function discardMailboxMessages(
  stateRoot: string, teamId: string, agentKey: string, ids: readonly string[], now: number = Date.now(),
): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => ({
    ...message,
    discardedAt: message.discardedAt ?? now,
  }));
}

/**
 * v0.9（G-3 撤回原语）：把选中 id 的消息行从邮箱 JSONL **整行删除**（非打标）——
 * mutateMailbox 只能改写行、无法删行，撤回的语义是收方永远读不到（连 readAt 历史都不留）。
 * 原子整文件提交（writeFileAtomic，与 rewriteJsonl 同纪律）：坏行/空行逐字节保留，
 * 只删「解析为 TeamMessage 且 id 命中」的行；命中数返回给调用方对账。
 * 调用方必须已持团队锁（与一切邮箱变更同规）。撤回的其余语义（未读校验、整单拒绝、
 * 给收方投 withdrawal-notice 帧、engine 事件）在 xc_relay 的队内轴核心实现。
 */
export async function deleteMailboxMessagesLocked(
  stateRoot: string, teamId: string, agentKey: string, ids: readonly string[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const selected = new Set(ids);
  const file = mailboxPath(stateRoot, teamId, agentKey);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  const lines = raw.split('\n').filter((rawLine) => {
    const line = stripLeadingBom(rawLine);
    if (line.trim() === '') return true;
    try {
      const value: unknown = JSON.parse(line);
      if (isTeamMessage(value) && selected.has(value.id)) {
        removed += 1;
        return false;
      }
    } catch {
      // 坏行不是撤回对象——逐字节保留（readMailboxDetailed 会在读取面披露）。
    }
    return true;
  });
  if (removed > 0) await writeFileAtomic(file, lines.join('\n'));
  return removed;
}

/**
 * Read current (non-stale) unread mail while the caller holds the team lock:
 * stale messages are discarded on disk and not returned. 1:1 port of
 * mailbox.js:29-40 readCurrentMailboxLocked. v0.2: whitelist-rejected frames
 * are additionally stamped discardedAt on disk under the lock (the only place
 * a mailbox mutation may run), so later lockless reads stop re-auditing them.
 */
/** v0.5.1：读取诊断收集器（故障注-3/5）——不可解析行明细 + 本次新丢弃的陈旧件数。 */
export interface MailboxReadDiagnostics {
  malformed: MalformedLine[];
  discarded: number;
}

export async function readCurrentMailboxLocked(
  stateRoot: string,
  team: TeamState,
  recipient: string,
  onMalformed?: (malformed: MalformedLine) => void,
  // v0.5.1（故障注-3 修复）：调用方可选诊断收集器——本次读取跳过的不可解析行
  // 与就地丢弃的陈旧件数（工具面据此在响应中披露，不再静默当空箱/静默清扫）。
  // v0.10.7（N6/P4）：discarded 只数**本次才打标**的新丢弃（discardedAt 原先为空）——
  // 已打标的历史行留在 JSONL 真源里、每次读取都会被重新扫进 staleIds，若按总量
  // 计数则每次收件都复读同一个非零数；计数不变时不披露（工具面按 >0 才带键）。
  diagnostics?: MailboxReadDiagnostics,
): Promise<TeamMessage[]> {
  const read = await readMailboxDetailed(stateRoot, team.teamId, recipient, onMalformed);
  if (diagnostics !== undefined) diagnostics.malformed.push(...read.malformed);
  const current: TeamMessage[] = [];
  const staleIds: string[] = [];
  const newlyDiscardedIds: string[] = [];
  for (const message of read.rejected) {
    if (message.discardedAt === undefined) newlyDiscardedIds.push(message.id);
    staleIds.push(message.id);
  }
  for (const message of read.messages) {
    if (isCurrentMail(team, message)) current.push(message);
    else {
      if (message.discardedAt === undefined) newlyDiscardedIds.push(message.id);
      staleIds.push(message.id);
    }
  }
  await discardMailboxMessages(stateRoot, team.teamId, recipient, staleIds);
  if (diagnostics !== undefined) diagnostics.discarded = newlyDiscardedIds.length;
  // v0.6（C1，DESIGN-V0.6.md §3.1 读取序 1）：消费面 urgent-first——urgent 消息排到
  // 一切未读之前（类内 ts 升序，stable）。xc_check_inbox 的批次窗口（batchWindowCount
  // 按到达序前缀开窗）据此先消费 urgent；JSONL 物理序不动（追加真源纪律）。
  // 生产调用面唯一（mcp/tools.ts xc_check_inbox）；mail_read 历史分页走 readMailbox
  // （到达序），不受本排序影响。
  return urgentFirst(current);
}

/**
 * Standalone current-mail read: takes the in-process chain AND the
 * cross-process team lock itself (for hook/engine callers outside a tool
 * transaction). Tools that already hold the lock must call
 * readCurrentMailboxLocked instead (nesting the same lock deadlocks).
 */
export async function readCurrentMailbox(
  stateRoot: string,
  teamId: string,
  recipient: string,
  onMalformed?: (malformed: MalformedLine) => void,
  options: { waitMs?: number; diagnostics?: MailboxReadDiagnostics } = {},
): Promise<TeamMessage[]> {
  const names = teamLockNames(stateRoot, teamId);
  return withProcessLock(names.processKey, async () => {
    return withFileLock(stateRoot, names.file, async () => {
      const team = await readTeam(stateRoot, teamId);
      if (team === undefined) return [];
      return readCurrentMailboxLocked(stateRoot, team, recipient, onMalformed, options.diagnostics);
    }, options);
  });
}

// ---------------------------------------------------------------------------
// Receipt prefix + human body (port of mailbox.js:19-27/49-70, re-branded)
// ---------------------------------------------------------------------------

export interface MailReceipt {
  teamId: string;
  recipient: string;
  ids: string[];
}

/** Serialize the receipt payload the wake prompt carries (DESIGN.md §2.4). */
export function formatReceipt(teamId: string, recipient: string, ids: readonly string[]): string {
  return `${RECEIPT_PREFIX}${JSON.stringify({ teamId, recipient, ids: [...ids] })}${RECEIPT_SUFFIX}`;
}

/** Parse one text block's receipt line; undefined when the text is not one. */
export function parseReceipt(text: string): MailReceipt | undefined {
  if (!text.startsWith(RECEIPT_PREFIX)) return undefined;
  try {
    const body = text.slice(RECEIPT_PREFIX.length).split('\n')[0];
    const parsed = JSON.parse(body.endsWith(RECEIPT_SUFFIX) ? body.slice(0, -RECEIPT_SUFFIX.length) : body);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const raw = parsed as Record<string, unknown>;
    if (typeof raw['teamId'] !== 'string' || typeof raw['recipient'] !== 'string'
      || !Array.isArray(raw['ids']) || !raw['ids'].every((id) => typeof id === 'string')) {
      return undefined;
    }
    return { teamId: raw['teamId'], recipient: raw['recipient'], ids: raw['ids'] as string[] };
  } catch {
    return undefined;
  }
}

/** Structured provenance header for task-sourced messages (mailbox.js:19-22). */
export function mailboxContent(message: TeamMessage): string {
  return (message.sourceTaskId === undefined
    ? ''
    : `[Source task ${message.sourceTaskId}, attempt_id ${message.sourceAttemptId ?? ''}${message.sourceTaskStatus === undefined ? '' : `, status=${message.sourceTaskStatus}`}]\n`)
    + message.content;
}

/** Human-readable body for a batch of messages (mailbox.js:23-27, no captain branch). */
export function mailboxBody(recipient: string, messages: readonly TeamMessage[]): string {
  return messages.map((message) => `CrossChat message from ${message.from}${message.attemptId === undefined ? '' : ` for task ${message.taskId ?? ''}, attempt_id ${message.attemptId}`}:\n\n${mailboxContent(message)}`).join('\n\n');
}

/** Full wake-prompt mail section: receipt line first, then the body (mailbox.js:49-51). */
export function mailboxPrompt(teamId: string, recipient: string, messages: readonly TeamMessage[]): string {
  return `${formatReceipt(teamId, recipient, messages.map((message) => message.id))}\n\n${mailboxBody(recipient, messages)}`;
}

// ---------------------------------------------------------------------------
// v0.9.8（J4，方案 §二 组J）：一行消息状态（messageId → 状态阶梯）
// ---------------------------------------------------------------------------

/**
 * J4 状态词表（**写死**，与 docs/V098-J4-MESSAGE-STATUS.md 同源）：
 *
 * | 状态 | 邮箱真源判据 |
 * |---|---|
 * | `queued` | 在主邮箱 ∧ ¬deliveredAt（排队等投递；含只盖了投递租约 `deliveryClaimedAt` 的形态） |
 * | `delivered` | `deliveredAt` ∧ ¬consumedAt ∧ ¬readAt（已进对方邮箱，对方尚未知悉） |
 * | `injected` | `consumedAt` ∧ ¬readAt（已进对方回合提示：钩子回合注入 / 唤醒全文 / 认领 / 历史分页） |
 * | `read` | `readAt`（对方调了读取面 `xc_read({scope:"inbox"})`） |
 * | `consumed` | 保留态：现行 `acknowledgeMailbox` 把 readAt/consumedAt **同时**盖章，故读取面消费恒报 `read`；`consumed` 只在 readAt 缺席而确认到齐时单独出现（与 `injected` 同条件，按读面优先归并） |
 * | `held` | 躺在收方隔离区 `inbox/<key>.held.jsonl`（入站策略 hold，未经 xc_review 放行） |
 * | `refused` | **引擎凭据确认**的 `delivery-refused` 回执帧（入站策略 refuse 的凭据；判据见 {@link refusalReceiptEvidence}——v0.9.9 V098-03 起只认引擎回执，正文不可伪造） |
 * | `discarded` | `discardedAt`（陈旧 / 审批门拒 / 已作废） |
 * | `unknown` | 本队任何邮箱（主箱 + 隔离区）都找不到该 id——**不是 8 态之一**：拒绝对未知 id 猜态 |
 *
 * 纪律：判据只读邮箱行上的印章与隔离区位置，**不读消息正文**（J4 权限模型要求
 * 「不开放读别人邮箱内容」——返回行只有状态与 stamps，没有 content）。`refused` 是
 * 唯一例外口径：帧形状（`isDeliveryRefusedReceipt`）只是**必要不充分**条件，真正
 * 判据是引擎自己的凭据（{@link refusalReceiptEvidence} 对账 engine.jsonl 的
 * `inbound-refused` 事件）——正文可被任意成员复刻，只解析正文等于伪造权威状态面。
 */
export type MessageStatus =
  | "queued"
  | "delivered"
  | "injected"
  | "read"
  | "consumed"
  | "held"
  | "refused"
  | "discarded"
  | "unknown";

/**
 * 帧形状判据：一行是否是 `delivery-refused` 回执帧（guards.ts / tools-relay.ts
 * 的入站策略 refuse 分支写给发送方的那条）。
 *
 * **必要不充分条件**（v0.9.9 V098-03）：形状可被任意成员经 xc_relay 复刻——
 * 回执帧与「正文恰好是同一段 JSON 的普通消息」在邮箱行上字节级不可区分
 * （from/to/content/印章全部可仿造）。故本函数**单独不**判定 `refused` 态；
 * 真正判据是 {@link refusalReceiptEvidence} 的引擎凭据对账。
 */
export function isDeliveryRefusedReceipt(message: TeamMessage): boolean {
  const cls = classifyFrame(message.content);
  return cls.kind === "frame" && cls.frameType === "delivery-refused";
}

/**
 * v0.9.9（V098-03）：`refused` 态的**引擎凭据**判据——按 messageId 对账
 * engine.jsonl 里的 `inbound-refused` 审计事件。
 *
 * 为什么必须对账审计日志：refuse 分支（mcp/guards.ts 的入站策略执行面与
 * mcp/tools-relay.ts 的队内轴核心）在写回执的同一请求里落一条
 * `{event:"inbound-refused", teamId, from, to, messageId, policySource}`——
 * 成员发消息（哪怕正文是同一段 JSON）产生不了这条事件。v0.9.8 的判据只解析
 * 正文（adv-2 F1，P2）：任一成员即可让自己发出的消息恒报 `refused`，权威状态面
 * （lead 据它判断投递结果）可说谎；carve-out（「回执收方本人可查」）也被扩大成
 * 「任何消息的收方本人可查」。
 *
 * 口径（写死）：
 * - 只认 `event==="inbound-refused"` ∧ `teamId` 相符 ∧ `messageId` 相符的行；
 * - 只读 engine.jsonl 的**尾部窗口**（{@link REFUSAL_EVIDENCE_TAIL_BYTES}，可经
 *   `tailBytes` 覆盖供测试）——与 core/incidents.ts 的读取纪律同源（观测面有界，
 *   不整文件读入）；
 * - 文件缺失/不可读/解析失败/窗口内无匹配 ⇒ `false`（保守侧：宁可少报 refused，
 *   不伪造权威状态；引擎凭据缺失时该行按印章态报 queued/delivered/…）；
 * - 同机可写 engine.jsonl 是既定边界（PROTOCOL §10/§11.5：不做签名/哈希链）——
 *   本判据把「伪造 refused」从「发一条消息」提到「改审计日志」，与其余引擎凭据同族。
 *
 * 尾部窗口的已知限制（如实声明）：回执事件早于窗口起点时 genuine 回执也报不到
 * refused——状态查询通常紧随 `inbound_refused` 错误（其 payload 带 receiptMessageId），
 * 超长历史的回执请以 engine.jsonl 的 `inbound-refused` 事件为权威。
 */
export const REFUSAL_EVIDENCE_TAIL_BYTES = 2 * 1024 * 1024;

export async function refusalReceiptEvidence(
  stateRoot: string,
  teamId: string,
  messageId: string,
  tailBytes: number = REFUSAL_EVIDENCE_TAIL_BYTES,
): Promise<boolean> {
  let handle;
  try {
    handle = await open(engineLogFile(stateRoot), 'r');
  } catch {
    return false; // 缺文件/不可开：无凭据可对账（不猜）
  }
  try {
    const size = (await handle.stat()).size;
    if (size === 0) return false;
    const start = Math.max(0, size - tailBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      // 窗口首行大概率是半行：丢到第一个换行为止（incidents.ts 同纪律——
      // 宁可少算窗口边界上的一条，也不把半行当凭据）。
      const newline = text.indexOf('\n');
      text = newline >= 0 ? text.slice(newline + 1) : '';
    }
    for (const line of text.split('\n')) {
      // 廉价预滤：messageId 是 uuid，命不中就不必 JSON.parse。
      if (line.trim() === '' || !line.includes(messageId)) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue; // 坏行不是凭据（engine.jsonl 的坏行由 incidents/读取面各自披露）
      }
      if (!isRecord(value)) continue;
      if (value['event'] !== 'inbound-refused') continue;
      if (value['teamId'] !== teamId || value['messageId'] !== messageId) continue;
      return true;
    }
    return false;
  } catch {
    return false; // 读取意外：观测面尽力而为（保守 = 不判 refused）
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * J4 状态阶梯（纯函数；`held` = 该行是在隔离区读到的；
 * `refusalEvidence` = {@link refusalReceiptEvidence} 的引擎凭据对账结果）。
 *
 * 优先级（写死，取第一个命中的）：held → refused → discarded → read → injected
 * → delivered → queued。
 *
 * v0.9.9（V098-03）：`refused` 要求**引擎凭据**（第三参显式为 true）——帧形状
 * 只是必要不充分条件（正文可伪造，见 {@link isDeliveryRefusedReceipt}）。纯函数
 * 调用方（单测/无审计日志的场景）不传第三参 = 无凭据 ⇒ 不判 refused，该行按
 * 印章态归并；工具面（mcp/tools-read.ts 的 J4 查询）负责先对账再传凭据。
 */
export function messageStatusOf(message: TeamMessage, held: boolean, refusalEvidence = false): MessageStatus {
  if (held) return "held";
  if (refusalEvidence && isDeliveryRefusedReceipt(message)) return "refused";
  if (message.discardedAt !== undefined) return "discarded";
  if (message.readAt !== undefined) return "read";
  if (message.consumedAt !== undefined) return "injected";
  if (message.deliveredAt !== undefined) return "delivered";
  return "queued";
}

/** J4 状态查询可见的印章真值（不含正文——权限模型「不开放读别人邮箱内容」）。 */
export interface MessageStatusStamps {
  deliveredAt?: number;
  consumedAt?: number;
  readAt?: number;
  discardedAt?: number;
  deliveryClaimedAt?: number;
}

export function messageStatusStamps(message: TeamMessage): MessageStatusStamps {
  return {
    ...(message.deliveryClaimedAt !== undefined ? { deliveryClaimedAt: message.deliveryClaimedAt } : {}),
    ...(message.deliveredAt !== undefined ? { deliveredAt: message.deliveredAt } : {}),
    ...(message.consumedAt !== undefined ? { consumedAt: message.consumedAt } : {}),
    ...(message.readAt !== undefined ? { readAt: message.readAt } : {}),
    ...(message.discardedAt !== undefined ? { discardedAt: message.discardedAt } : {}),
  };
}

/**
 * 枚举一个队的全部邮箱键（主箱 `<key>.jsonl` 与隔离区 `<key>.held.jsonl` 并集）。
 * 读不到目录（新队/无 inbox）→ 空数组（J4 查询据此报 unknown，不猜）。
 */
export async function listMailboxKeys(stateRoot: string, teamId: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(inboxDir(stateRoot, teamId));
  } catch {
    return [];
  }
  const keys = new Set<string>();
  for (const name of names) {
    if (name.endsWith(".held.jsonl")) keys.add(name.slice(0, -".held.jsonl".length));
    else if (name.endsWith(".jsonl")) keys.add(name.slice(0, -".jsonl".length));
  }
  keys.delete("");
  return [...keys].sort();
}
