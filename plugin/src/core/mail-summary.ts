import { classifyFrame, isInterruptOrSteer } from './mailbox.js';
import type { TeamMember, TeamMessage, TeamState } from './types.js';

export const SUMMARY_MAX_LINES = 10;
export const SUMMARY_MAX_LINE_CHARS = 160;
export const SUMMARY_MAX_CHARS = 2500;
export const THREAD_MAX_DEPTH = 32;
/** Fixed observation text for approval-gated requests; never derived from their body. */
export const TOOL_REQUEST_OBSERVATION_PLACEHOLDER = '[tool_request 审批门控帧]（审批前正文不可见）';
/** Persisted excerpts cannot prove which frame they came from; do not replay them. */
export const HISTORICAL_REPLY_EXCERPT_PLACEHOLDER = '[回复摘录已省略]';

/** Recognize request frames before any title, preview or reply excerpt is clipped. */
export function toolRequestObservationMask(content: string): string | undefined {
  return frameOf(content)?.['type'] === 'tool_request' ? TOOL_REQUEST_OBSERVATION_PLACEHOLDER : undefined;
}

export interface SummaryPeer {
  name: string;
  sessionId?: string;
}

export interface MailSummaryInput {
  messages: readonly TeamMessage[];
  history?: readonly TeamMessage[];
  team?: TeamState;
  peers?: readonly SummaryPeer[];
  /** Stop reasons contain the two-step, per-thread action. */
  twoStepAction?: boolean;
  /** Removed recipients: final mail is display-only and never gets an xc_read action. */
  stoppedNames?: readonly string[];
  /** Active identities still owned by this session; omitted preserves recipient-based inference. */
  activeNames?: readonly string[];
}

export interface MailSummaryGroup {
  key: string;
  kind: 'task' | 'thread';
  title: string;
  messages: TeamMessage[];
  mustProcess: number;
}

export interface MailSummary {
  text: string;
  groups: MailSummaryGroup[];
  count: number;
  urgentCount: number;
  mustProcessCount: number;
  /** Message rows that survived the summary budget, before Stop compaction. */
  renderedLines: Array<{ id: string; text: string }>;
}

function frameOf(message: TeamMessage | string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(typeof message === 'string' ? message : message.content);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** The one must-process predicate shared by hooks and wake. */
export function mustProcessMessage(message: TeamMessage): boolean {
  const frame = frameOf(message);
  // Approval-gated transfer bodies are not actionable, even when marked urgent.
  if (frame?.['type'] === 'tool_request') return false;
  if (message.urgent === true || isInterruptOrSteer(message)) return true;
  if (message.from === 'engine' || message.from === 'system') return true;
  if (frame === undefined) return false;
  if (frame['type'] === 'task-receipt') {
    return ['completed', 'failed', 'blocked', 'in_progress', 'cancelled', 'pending'].includes(String(frame['status']));
  }
  return ['task-assignment', 'member-provision-receipt', 'unblock-notice', 'shutdown-request', 'lead-transfer', 'delivery-refused']
    .includes(String(frame['type']));
}

export interface ActionableUnreadFreshness {
  total: number;
  currentTurn: number;
  earlier: number;
  interrupt: number;
}

/** Group already-filtered unread messages around the caller's current turn start. */
export function groupActionableUnreadByFreshness(
  messages: readonly TeamMessage[],
  turnStart: number | undefined,
  now: number = Date.now(),
): ActionableUnreadFreshness {
  const currentTurn = turnStart !== undefined && Number.isFinite(turnStart)
    ? messages.filter((message) => message.ts > turnStart && message.ts <= now).length
    : 0;
  return {
    total: messages.length,
    currentTurn,
    earlier: messages.length - currentTurn,
    interrupt: messages.filter(isInterruptOrSteer).length,
  };
}

function receiptRank(message: TeamMessage): number {
  const frame = frameOf(message);
  const status = frame?.['type'] === 'task-receipt' ? String(frame['status']) : '';
  if (status === 'failed' || status === 'blocked' || status === 'cancelled' || status === 'pending') return 2;
  if (status === 'in_progress') return 3;
  if (status === 'completed') return 4;
  return 5;
}

/** D1: interrupt > urgent > receipts > notices > chat; stable by arrival time. */
export function messagePriority(message: TeamMessage): number {
  if (isInterruptOrSteer(message)) return 0;
  if (message.urgent === true) return 1;
  const frame = frameOf(message);
  if (frame?.['type'] === 'task-receipt') return receiptRank(message);
  if (mustProcessMessage(message)) return 5;
  return 6;
}

function firstLine(text: string): string {
  return (text.split(/\r?\n/, 1)[0] ?? '').replace(/\s+/g, ' ').trim();
}

/** Reply metadata never copies the parent body; only its opaque association id. */
export function neutralReplyExcerpt(replyTo: string): string {
  return `回复关联 ${replyTo}（原消息摘录已省略）`;
}

/** Secrets are never rendered, even if a peer mistakenly put them in body text. */
export function redactSummarySecrets(text: string): string {
  return text
    .replace(/\b(?:regToken|wakeToken|nonce)\b\s*["']?\s*[:=]\s*["']?[^"'\s,;}]+/gi, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]');
}

function clip(text: string, max: number): string {
  const clean = redactSummarySecrets(text).replace(/[\r\n]+/g, ' ');
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * D3: task context wins, otherwise follow replyTo to a valid root (max 32).
 * A self/cyclic/dangling/over-depth chain degrades to this message's own id.
 */
export function threadKeyOf(message: TeamMessage, history: readonly TeamMessage[] = []): string {
  // 正文 JSON 是低信任内容，不能把其中的 taskId 提升为合并/线程真源。
  const taskId = message.taskId ?? message.sourceTaskId;
  if (taskId !== undefined && taskId !== '') return taskId;
  if (message.replyTo === undefined || message.replyTo === '') return message.id;
  const index = new Map(history.map((entry) => [entry.id, entry]));
  index.set(message.id, message);
  const seen = new Set<string>([message.id]);
  let current = message;
  for (let depth = 0; ; depth += 1) {
    const parentId = current.replyTo;
    if (parentId === undefined || parentId === '') return current.id;
    if (depth === THREAD_MAX_DEPTH || seen.has(parentId)) return message.id;
    const parent = index.get(parentId);
    if (parent === undefined) return message.id;
    seen.add(parentId);
    current = parent;
  }
}

/** Accept a task id, root id, or any message id in the reply chain. */
export function normalizeThreadKey(thread: string, history: readonly TeamMessage[]): string {
  const entry = history.find((message) => message.id === thread);
  return entry === undefined ? thread : threadKeyOf(entry, history);
}

export function groupMailByThread(
  messages: readonly TeamMessage[],
  history: readonly TeamMessage[] = [],
  team?: TeamState,
): MailSummaryGroup[] {
  const index = new Map(history.map((message) => [message.id, message]));
  for (const message of messages) index.set(message.id, message);
  const grouped = new Map<string, TeamMessage[]>();
  for (const message of messages) {
    const key = threadKeyOf(message, [...index.values()]);
    const group = grouped.get(key) ?? [];
    group.push(message);
    grouped.set(key, group);
  }
  return [...grouped.entries()].map(([key, entries]) => {
    entries.sort((a, b) => messagePriority(a) - messagePriority(b) || a.ts - b.ts);
    const task = team?.tasks.find((entry) => entry.id === key);
    const root = index.get(key) ?? entries[0]!;
    const taskContext = task !== undefined || entries.some((message) =>
      message.taskId === key || message.sourceTaskId === key);
    return {
      key,
      kind: taskContext ? 'task' as const : 'thread' as const,
      title: task !== undefined ? task.title : toolRequestObservationMask(root.content) ?? firstLine(root.content),
      messages: entries,
      mustProcess: entries.filter(mustProcessMessage).length,
    };
  }).sort((a, b) => {
    const aRank = Math.min(...a.messages.map(messagePriority));
    const bRank = Math.min(...b.messages.map(messagePriority));
    return aRank - bRank || a.messages[0]!.ts - b.messages[0]!.ts;
  });
}

/** Compact receipt evidence for inbox injection only; stored payloads stay unchanged. */
export function compactReceiptContent(content: string): string {
  const frame = frameOf(content);
  if (frame?.['type'] !== 'task-receipt' || !Array.isArray(frame['evidence'])) return content;
  const evidence = frame['evidence'] as unknown[];
  const evidencePaths = evidence.map((item) => {
    if (typeof item !== 'object' || item === null) return String(item);
    const record = item as Record<string, unknown>;
    const hash = typeof record['sha256'] === 'string' ? record['sha256'] : '';
    const shortHash = hash.length > 12 ? `${hash.slice(0, 12)}…` : hash;
    return `${String(record['path'] ?? '?')} (sha256=${shortHash || '?'})`;
  });
  return JSON.stringify({ ...frame, evidence: `evidence=${evidence.length}`, evidencePaths });
}

function excerptOf(message: TeamMessage): string {
  const frame = frameOf(message);
  if (frame?.['type'] === 'tool_request') {
    return TOOL_REQUEST_OBSERVATION_PLACEHOLDER;
  }
  if (frame?.['type'] === 'task-receipt') {
    const detail = frame['error'] ?? frame['result'] ?? '';
    return `taskId=${String(frame['taskId'] ?? message.taskId ?? '?')} status=${String(frame['status'] ?? '?')} ${clip(firstLine(String(detail)), 120)}`;
  }
  if (frame?.['type'] === 'task-assignment') {
    return `taskId=${String(frame['taskId'] ?? message.taskId ?? '?')} ${clip(firstLine(String(frame['prompt'] ?? message.content)), 120)}`;
  }
  return clip(firstLine(message.content), 140);
}

function senderLabel(message: TeamMessage, team?: TeamState): string {
  if (message.from === 'engine') return '系统（无会话）';
  const member = team?.members.find((entry) => entry.key === message.from);
  const role = member?.role !== undefined ? `/${member.role}` : '';
  const duty = member?.duty !== undefined ? ` ${clip(member.duty, 30)}` : '';
  return `${message.from}${role}${duty}`;
}

function renderMessageLine(message: TeamMessage, team?: TeamState, history: readonly TeamMessage[] = []): string {
  const parent = message.replyTo === undefined ? undefined : history.find((entry) => entry.id === message.replyTo);
  const parentExcerpt = parent === undefined ? undefined : excerptOf(parent);
  const reply = parent !== undefined
    ? `回复 ${parent.from}的${clip(firstLine(parentExcerpt ?? ''), 40)}；`
    : message.replyToFrom !== undefined
      ? `回复 ${message.replyToFrom}的${clip(HISTORICAL_REPLY_EXCERPT_PLACEHOLDER, 40)}；`
      : '';
  const recipient = message.to !== '' ? `→${message.to} ` : '';
  const flag = mustProcessMessage(message) ? '[须处理] ' : '';
  return clip(`${flag}${recipient}${senderLabel(message, team)}: ${reply}${excerptOf(message)}`, SUMMARY_MAX_LINE_CHARS);
}

function wrapSummaryLine(text: string): string {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let current = '';
    for (const segment of paragraph.split(/(?<=[；、])/)) {
      if (current !== '' && current.length + segment.length > SUMMARY_MAX_LINE_CHARS) {
        lines.push(current);
        current = '';
      }
      if (segment.length <= SUMMARY_MAX_LINE_CHARS) {
        current += segment;
        continue;
      }
      for (let offset = 0; offset < segment.length; offset += SUMMARY_MAX_LINE_CHARS) {
        lines.push(segment.slice(offset, offset + SUMMARY_MAX_LINE_CHARS));
      }
    }
    if (current !== '') lines.push(current);
  }
  return lines.join('\n');
}

function clipSuffix(action: string, sources: string, budget: number): string {
  if (budget <= 0) return '';
  const wrappedAction = wrapSummaryLine(action);
  if (wrappedAction.length >= budget) return wrappedAction.slice(0, budget);
  if (sources === '') return wrappedAction;
  const combined = `${wrappedAction}\n${wrapSummaryLine(sources)}`;
  return combined.length <= budget ? combined : combined.slice(0, budget);
}

/** The single renderer for Stop, UserPromptSubmit, report, alerts and notify. */
export function renderMailSummary(input: MailSummaryInput): MailSummary {
  const unique = [...new Map(input.messages.map((message) => [message.id, message])).values()];
  if (unique.length === 0) return { text: '', groups: [], count: 0, urgentCount: 0, mustProcessCount: 0, renderedLines: [] };
  const history = input.history ?? unique;
  const groups = groupMailByThread(unique, history, input.team);
  const urgentCount = unique.filter((message) => message.urgent === true).length;
  const mustProcessCount = unique.filter(mustProcessMessage).length;
  const interruptCount = unique.filter(isInterruptOrSteer).length;
  const senders = [...new Set(unique.map((message) => message.from))];
  const interruptSenders = [...new Set(unique.filter(isInterruptOrSteer).map((message) => message.from))];
  const banner = interruptCount > 0
    ? clip(`⛔ 插队/纠偏待处理（${interruptCount} 条）[zcode-crosschat]：来自 ${interruptSenders.join('、')}，再处理其余 ${unique.length - interruptCount} 条普通未读；绝不降级成摘要。`, SUMMARY_MAX_LINE_CHARS)
    : undefined;
  const header = clip(`[zcode-crosschat] 未读 ${unique.length} 条（urgent ${urgentCount}，须处理 ${mustProcessCount}）`
    + (senders.length > 0 ? `，来自 ${senders.join('、')}` : ''), SUMMARY_MAX_LINE_CHARS);
  const contentLines: string[] = [];
  const totalChat = unique.filter((message) => !mustProcessMessage(message)).length;
  let renderedChat = 0;
  let omittedChat = 0;
  const chatSenders = new Set<string>();
  const renderedMessageIds = new Set<string>();
  const renderedLines: Array<{ id: string; text: string }> = [];
  const omitChat = (message: TeamMessage): void => {
    omittedChat += 1;
    chatSenders.add(message.from);
  };
  const addLine = (line: string): boolean => {
    if (contentLines.length >= SUMMARY_MAX_LINES) return false;
    contentLines.push(clip(line, SUMMARY_MAX_LINE_CHARS));
    return true;
  };
  for (const group of groups) {
    const remainingChat = unique.some((message) => !mustProcessMessage(message) && !renderedMessageIds.has(message.id));
    if (!group.messages.some(mustProcessMessage) && remainingChat
      && contentLines.length >= SUMMARY_MAX_LINES - 2) break;
    const label = group.kind === 'task'
      ? `▸ 任务 ${group.key}〈${clip(group.title, 30)}〉（${group.messages.length} 条，${group.mustProcess} 条须处理）`
      : `▸ 线索 ${clip(group.title, 30)}（${group.messages.length} 条）`;
    if (!addLine(label)) break;
    for (const message of group.messages) {
      if (!mustProcessMessage(message)) {
        // Leave one slot for the aggregate only when chat remains unrendered.
        if (contentLines.length >= SUMMARY_MAX_LINES - 1 && renderedChat < totalChat - 1) {
          omitChat(message);
          continue;
        }
      }
      const renderedLine = renderMessageLine(message, input.team, history);
      if (!addLine(renderedLine)) {
        if (!mustProcessMessage(message)) omitChat(message);
      } else {
        renderedLines.push({ id: message.id, text: renderedLine });
        renderedMessageIds.add(message.id);
        if (!mustProcessMessage(message)) renderedChat += 1;
      }
    }
  }
  const unrenderedChat = unique.filter((message) => !mustProcessMessage(message) && !renderedMessageIds.has(message.id));
  if (unrenderedChat.length > 0) {
    omittedChat = unrenderedChat.length;
    chatSenders.clear();
    for (const message of unrenderedChat) chatSenders.add(message.from);
  }
  // The fallback is advisory: never evict an already rendered high-priority row.
  if (omittedChat > 0 && contentLines.length < SUMMARY_MAX_LINES) {
    addLine(`其余 ${omittedChat} 条普通消息，来自 ${[...chatSenders].join('、')}`);
  }
  const stoppedNames = new Set(input.stoppedNames ?? []);
  const activeGroups = groups.filter((group) => group.messages.some((message) => !stoppedNames.has(message.to)));
  const stoppedOnly = stoppedNames.size > 0
    && (input.activeNames === undefined ? activeGroups.length === 0 : input.activeNames.length === 0);
  const stoppedFinalOnly = !stoppedOnly && stoppedNames.size > 0
    && input.activeNames !== undefined && input.activeNames.length > 0 && activeGroups.length === 0;
  const action = stoppedOnly
    ? '本会话的成员身份已停用，队内工具不可用，不要重试。以上收尾消息仅展示一次。'
    : stoppedFinalOnly
      ? '活跃成员身份照常可用；已停用成员的收尾消息仅展示一次，不要对已停用成员调用 xc_read。'
      : input.twoStepAction === true
        ? '按组处理：对每个须处理的组调 xc_read({scope:"inbox", thread:"<线索键>"}) 取正文，处理完再进下一组；不要一次取全部'
        : '本回合已经开始；请先按组调用 xc_read({scope:"inbox", thread:"<线索键>"}) 读取正文，再处理下一组。';
  const keys = activeGroups.map((group) => group.key);
  const shownKeys = keys.slice(0, 12);
  const readCalls = activeGroups.slice(0, 12)
    .map((group) => `xc_read({scope:"inbox", thread:${JSON.stringify(group.key)}})`)
    .join('\n');
  const stoppedList = [...stoppedNames].join('、');
  const stoppedAction = !stoppedOnly && stoppedNames.size > 0 && !stoppedFinalOnly
    ? `\n已停用的成员身份 ${stoppedList} 不可再用队内工具，不要以${stoppedNames.size === 1 ? '它' : '它们'}重试；其收尾消息仅展示一次，不要调用 xc_read。`
    : '';
  const readAction = readCalls === ''
    ? ''
    : `\n${readCalls}${keys.length > shownKeys.length ? `\n其余 ${keys.length - shownKeys.length} 组见 xc_read` : ''}。`;
  const actionText = `行动提示：${action}${stoppedAction}${readAction}`
    + (stoppedOnly ? '' : '平台边界：本提醒只能注入上下文，不能否决或拦截任何工具调用；未消费前重复注入。');
  const prefixLines = [...(banner === undefined ? [] : [banner]), header, ...contentLines];

  const members = new Map((input.team?.members ?? []).map((member) => [member.key, member]));
  const peers = new Map((input.peers ?? []).map((peer) => [peer.name, peer]));
  const sources = [...new Set(unique.map((message) => message.from))].map((sender) => {
    if (sender === 'system' || sender === 'engine') return '系统（无会话）';
    const sid = members.get(sender)?.sessionId || peers.get(sender)?.sessionId;
    return sid !== undefined && sid !== ''
      ? `${sender}（会话 ${sid}）`
      : `${sender}（会话不可用）`;
  });
  const sourceText = sources.length > 0
    ? `来源会话（可用宿主的 ReadSession 读来源对话）：${sources.join('；')}`
    : '';
  // Preserve every rendered message line; only the advisory suffix yields to the budget.
  const prefix = prefixLines.join('\n');
  const suffixBudget = Math.max(0, SUMMARY_MAX_CHARS - prefix.length - 1);
  const suffix = clipSuffix(actionText, sourceText, suffixBudget);
  return {
    text: suffix === '' ? prefix : `${prefix}\n${suffix}`,
    groups,
    count: unique.length,
    urgentCount,
    mustProcessCount,
    renderedLines,
  };
}

/** Stop reason 的最终行数预算：包含横幅、正文与行动提示，整体不超过 10 行。 */
export function compactStopReason(text: string): string {
  return compactStopReasonWithDisplay(text).text;
}

/** Compact a Stop reason while reporting which rendered message rows survived. */
export function compactStopReasonWithDisplay(
  text: string,
  renderedLines: readonly { id: string; text: string }[] = [],
  stoppedMessageIds: readonly string[] = [],
): { text: string; messageIds: string[] } {
  const lines = text.split(/\r?\n/).map((line) => clip(line, SUMMARY_MAX_LINE_CHARS));
  const actionIndex = lines.findIndex((line) => line.startsWith('行动提示：'));
  if (actionIndex < 0) return { text: lines.slice(0, SUMMARY_MAX_LINES).join('\n'), messageIds: [] };
  const beforeAction = lines.slice(0, actionIndex);
  const banner = beforeAction.find((line) => line.startsWith('⛔'));
  const header = beforeAction.find((line) => line.startsWith('[zcode-crosschat]'));
  const idsByLine = new Map<string, string[]>();
  for (const line of renderedLines) {
    const ids = idsByLine.get(line.text) ?? [];
    ids.push(line.id);
    idsByLine.set(line.text, ids);
  }
  const body = beforeAction
    .filter((line) => !line.startsWith('[zcode-crosschat]') && !line.startsWith('⛔'))
    .map((line) => ({ text: line, ids: idsByLine.get(line)?.splice(0, 1) ?? [] }));
  const actionLines = lines.slice(actionIndex);
  const actionIntro = actionLines[0] ?? '';
  const stoppedAction = actionLines.find((line) => line.startsWith('本会话的成员身份已停用')
    || line.startsWith('已停用的成员身份 '));
  const calls = actionLines.slice(1)
    .map((line) => line.split('。平台边界：')[0] ?? line)
    .filter((line) => line.startsWith('xc_read('));
  const fixedPrefix = [...(banner === undefined ? [] : [banner]), ...(header === undefined ? [] : [header]),
    ...(stoppedAction === undefined ? [] : [stoppedAction])];
  const bodyBudget = SUMMARY_MAX_LINES - fixedPrefix.length - (calls.length === 0 ? 1 : 2);
  let keptBody = body.slice(0, bodyBudget);
  if (body.length > bodyBudget) {
    keptBody = body.slice(0, bodyBudget - 1);
    const keptIds = new Set(keptBody.flatMap((line) => line.ids));
    const hasOmittedStopped = stoppedMessageIds.some((id) => !keptIds.has(id));
    keptBody.push({
      text: hasOmittedStopped
        ? `其余 ${body.length - bodyBudget + 1} 行摘要：已停用成员的收尾消息下次 Stop 继续展示，其余见 xc_read`
        : `其余 ${body.length - bodyBudget + 1} 行摘要见 xc_read`,
      ids: [],
    });
  }
  const result = [...fixedPrefix, ...keptBody.map((line) => line.text), actionIntro];
  if (calls.length > 0) {
    let callLine = '';
    let used = 0;
    for (; used < calls.length; used += 1) {
      const call = calls[used];
      if (call === undefined) break;
      const candidate = callLine === '' ? call : `${callLine}；${call}`;
      if (candidate.length > SUMMARY_MAX_LINE_CHARS) break;
      callLine = candidate;
    }
    if (used < calls.length) callLine += `${callLine === '' ? '' : '；'}其余 ${calls.length - used} 组见 xc_read`;
    result.push(clip(callLine, SUMMARY_MAX_LINE_CHARS));
  }
  return { text: result.slice(0, SUMMARY_MAX_LINES).join('\n'), messageIds: keptBody.flatMap((line) => line.ids) };
}

/** Wake scenes without a message id still map to the same category predicate. */
export function wakeSceneMustProcess(scene: string): boolean {
  return ['report', 'dispatch', 'watchdog-alert', 'lead-notice', 'unblock', 'cancel', 'shutdown', 'stale-sweep']
    .includes(scene);
}
