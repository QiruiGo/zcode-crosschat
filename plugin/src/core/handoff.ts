/**
 * v0.8.0 A2（DESIGN-V0.8.md §4）：接手包（handoff packet）——七要素组装 + 4000 字符
 * 预算降级序列 + id 三视角过滤。**纯函数模块**：now 与全部数据由调用方（MCP 工具层
 * `xc_read({scope:"handoff"})`）注入，本模块无 I/O、无时钟、无 env 解析。
 *
 * 七要素（payload 键冻结，与方案 §2 A2 逐条对应）：identity / tasks / pool / unread /
 * capacity / checkpoint / suggestions。文本面 = 同构七章紧凑渲染（与 checkpoint 的
 * 七章同构便于对照），末行按预算披露截断（未超限不披露）。
 *
 * 预算纪律（§4.3，验收 AC2「超预算有截断标注」）：
 * - `HANDOFF_BUDGET_CHARS = 4000`（代码常量，不进配置）；
 * - 先按基础帽渲染（tasks ≤5 / pool ≤10 / unread.top ≤5 / suggestions ≤5 / subject
 *   80 字符），基础帽生效时文本内披露；
 * - 超限走**固定降级序列**（逐步重算、命中即停）：pool 整章 → unread 计数行 →
 *   tasks 首条 → suggestions 首条 → 整体硬截；
 * - 每级留名：payload `truncated: {budgetChars, shownChars, droppedSections,
 *   cappedItems}`——**静默丢弃 = 验收失败**。v0.8.1（C2-B5 修复）：payload 数组与
 *   文本面按同一级裁切，`cappedItems.shown === payload 数组长度`恒成立——旧实现
 *   cappedItems 描述文本层而 payload 保留全量，只读 JSON 的消费方会误判「没丢」。
 *
 * id 三视角七要素冻结语义（§4.1 表）：tasks 按视角过滤；pool/unread/capacity 的
 * self/task/member 口径差异由本模块的纯函数钉死（selectHandoffTasks /
 * handoffUnreadView），工具层只负责取数。
 *
 * v0.9.8（组 O R2）：第 1 章身份内联「可寻址队友」名单（队内 key / peer 名，
 * payload `roster` 同帽）——与 xc_overview 成员行同一解析源注入，两面一致。
 *
 * @module core/handoff
 */
import type { MemberRole, MemberState, Task, TaskPriority, TaskStatus, TeamMessage, TeamState } from './types.js';
import { OPEN_TASK_STATUSES } from './types.js';
import { memberOpenTasks, orderedExecutingTasks } from './teamstate.js';
import { urgentFirst } from './mailbox.js';
import { lastProgressTs, stallSuggestion, type StallFlag } from './stall.js';
import { COMPRESS_ADVICE_LINE } from './capacity.js';
import { sanitizeKey } from './sanitize.js';
import { checkpointUnreadRef, type CapacityLevel } from './checkpoint.js';
import { formatWorktreeLine, type WorktreeFacts } from './worktree.js';
import { attentionCodePointLength, truncateAttentionText, type PendingUser } from './attention.js';

// ---------------------------------------------------------------------------
// 常量（代码常量，无 env——「不新增必填配置」纪律）
// ---------------------------------------------------------------------------

/** 接手包文本预算（§4.3；方案 §2 A2「默认预算 ≤4000 字符」）。 */
export const HANDOFF_BUDGET_CHARS = 4000;
/** 基础帽：tasks 章最多列几条（payload 同帽裁切，C2-B5：文本与 JSON 不分裂）。 */
export const HANDOFF_TASKS_MAX = 5;
/** 基础帽：待领池列前 N（数据源级，与 checkpoint 第 3 章同口径）。 */
export const HANDOFF_POOL_MAX = 10;
/** 基础帽：未读 top 条数（§4.2）。 */
export const HANDOFF_UNREAD_MAX = 5;
/** 基础帽：建议下一步条数（§4.2 ≤5）。 */
export const HANDOFF_SUGGESTIONS_MAX = 5;
/**
 * v0.9.8（组 O R2）：可寻址队友名单的基础帽（章 1 内联渲染，超限披露「等 N 人」；
 * payload 同帽裁切——C2-B5 纪律：文本与 JSON 不分裂）。章 1 永不被降级，故名单
 * 体积必须自带上界，否则超大花名册会把 4000 字符预算挤爆、连坐降级其他章。
 */
export const HANDOFF_ROSTER_MAX = 10;

// ---------------------------------------------------------------------------
// 类型（input = 工具层注入的数据；payload = 冻结的七要素面）
// ---------------------------------------------------------------------------

/** 视角（§4.1）：self=我自己的包；task=单任务视角；member=某成员的活儿视角。 */
export type HandoffFilter =
  | { kind: 'self' }
  | { kind: 'task'; id: string }
  | { kind: 'member'; id: string };

export interface HandoffIdentity {
  agentKey: string;
  teamId: string;
  /** null = 无显式 lead。 */
  leadKey: string | null;
  /** null = 不在花名册（identity 章如实记 (not on roster)）。 */
  role: MemberRole | null;
  memberState: MemberState | null;
  isLead: boolean;
}

export interface HandoffTask {
  taskId: string;
  title: string;
  status: TaskStatus;
  attempt: number;
  assignee: string | null;
  /** epoch ms（stall.ts lastProgressTs 口径）。 */
  lastProgressTs: number;
  blockedReason?: string;
  /** input-only：未终态依赖（建议下一步用；**不进 payload**）。 */
  unmetDependsOn: string[];
  /** input-only：派发受领人（claim 可达性用；**不进 payload**）。 */
  to?: string;
  /** input-only：投递待落任务不可认领（**不进 payload**）。 */
  dispatchDelivery?: Task['dispatchDelivery'];
}

export interface HandoffPoolItem {
  taskId: string;
  title: string;
  /** absent = normal（旧记录兼容）。 */
  priority: TaskPriority | undefined;
  dependsOn: string[];
  unmetDependsOn: string[];
  /** input-only：派发受领人（认领可达性用；**不进 payload**）。 */
  to?: string;
  /** input-only：投递待落任务不可认领（**不进 payload**）。 */
  dispatchDelivery?: Task['dispatchDelivery'];
}

export interface HandoffUnreadTop {
  msgId: string;
  from: string;
  subject: string;
  /** input-only：[urgent] 标记用；**不进 payload**（payload 只三键）。 */
  urgent: boolean;
}

export interface HandoffUnread {
  count: number;
  urgentCount: number;
  top: HandoffUnreadTop[];
  /** member 视角：主题不跨成员披露（§4.4），只给计数。 */
  withheld?: 'subjects';
}

/**
 * v0.9.8（组 O R2）：可寻址名条目——「谁能被直接找到、用什么名字找到」。
 * `key` = 队内花名册键（队内 `xc_relay({to:"<key>"})` 直达，恒在）；
 * `peerName` = 跨会话 peer 花名（absent = 当前无活跃 peer 记录，仅队内可达）。
 * 工具层经 peer-services 的 peerNameBySessionId 解析后注入（本模块无 I/O）。
 *
 * v0.10.0（组 D / G-25）：`duty` = 该成员的职能声明（一句话；来自 team.json 成员行）。
 * absent = 未声明/旧记录——渲染面不出「职能」片段（形状与 v0.9.8 逐字一致）。
 * 注入面在 mcp/tools-read.ts（别组文件域）：此处只做类型 + 渲染 + payload 透传。
 */
export interface HandoffRosterEntry {
  key: string;
  peerName?: string;
  isLead?: boolean;
  duty?: string;
}

/** 容量（level 由 core/checkpoint.ts 的推导助手产出——三视图同一口径）。 */
export interface HandoffCapacity {
  watermarkPct: number;
  freeGb: number;
  level: CapacityLevel;
  sampledAt: number;
}

export interface HandoffCheckpoint {
  path: string;
  /** front-matter createdAt（epoch ms；外部拷贝/还原后与 mtime 分歧时以它为准，回退见 checkpoint.ts）。 */
  createdAt: number;
  ageMin: number;
  bytes: number;
}

export interface HandoffInput {
  /** 当前时刻（epoch ms；注入保持纯度）。 */
  now: number;
  filter: HandoffFilter;
  identity: HandoffIdentity;
  /** 已按视角过滤的任务（self=我的开放任务；task=该任务一条；member=该成员开放任务）。 */
  tasks: HandoffTask[];
  /** 待领池（pending ∧ sortTasksForBoard 序前 10；三视角同源）。 */
  pool: HandoffPoolItem[];
  /** pending 总数（披露「待领池共 M 个」用）。 */
  poolTotal: number;
  unread: HandoffUnread;
  /** null = 采样失败（不假装 GREEN；warnings 披露）。 */
  capacity: HandoffCapacity | null;
  /** null = 无检查点（视角内目标目录最新一份缺失）。 */
  checkpoint: HandoffCheckpoint | null;
  /** 视角内任务的停滞旗标（工具层按阈值算好注入）。 */
  stalled: StallFlag[];
  /** 我的在途任务 id（task 视角的单在途规则提示用；self 视角可为 null）。 */
  myOpenTaskId: string | null;
  /**
   * v0.10.10（恢复排队与直接唤醒）：self 视角的**执行顺序**（orderedExecutingTasks
   * 的任务号序；input-only）。工具层注入且执行单 ≥2 时，建议里出一行「执行顺序：
   * 先做 <首>，再做 <次>（attemptId 从 xc_overview 任务板取）」。absent = 调用方
   * 未提供（旧形状兼容），不出该行——直接驱动 assembleHandoff 的既有用例不受影响。
   */
  executionOrder?: readonly string[];
  /**
   * v0.9.8（组 O R2）：可寻址队友名单（工具层解析后注入；self 由本模块剔除——
   * 自己的队内键已在身份行 `agent:` 给出）。absent = 调用方未提供（旧形状兼容），
   * 此时第 1 章不出寻址行、payload 无 `roster` 键。
   */
  roster?: readonly HandoffRosterEntry[];
  /**
   * v0.8.1（29 红队 C2-B3 修复）：**连续性指针**（仅 self 视角由工具层在「本包三要素
   * 全空」时算出并注入）——花名册里有成员的会话已不在场、却持有开放任务/未读/检查点，
   * 而本会话的接手包一样都没有。此时默认 self 包不得静默呈现「白纸一张」：指针行进
   * suggestions 首位（文本面可见），提示经成员视角 `xc_read({scope:"handoff", id:<名>})`
   * 寻回旧身份的状态。absent = 不出该提示（有自己任务的成员不需要）。
   */
  continuityHint?: string;
  /** 工具层披露（容量采样失败 / 花名漂移等）；原样进 payload。 */
  warnings?: string[];
  /** 七章之外的提示（恢复告警 / 待回池）；与正文共用最终预算。 */
  appendices?: readonly string[];
  /** 工作树只读事实；absent = 旧调用方，不新增文本行或 payload 键。 */
  worktree?: WorktreeFacts;
  /** Pending-user items; absent preserves the legacy seven-section packet. */
  pendingUser?: PendingUser;
}

export interface HandoffTruncation {
  budgetChars: number;
  shownChars: number;
  /** 因预算被略去/缩减的章名（pool/unread/tasks/suggestions/正文）——留名不静默。 */
  droppedSections: string[];
  /**
   * 各章 **payload 实际给出**的 shown/total（基础帽与降级都记；v0.8.1 修复 C2-B5：
   * 旧实现这里描述文本层而 payload 数组保留全量，只读 JSON 的消费方会误判「没丢」。
   * 现在 `shown === payload 数组长度`恒成立，`total` = 未裁前的全量）。
   */
  cappedItems: Record<string, { shown: number; total: number }>;
}

/** type 别名（非 interface）：使 payload 可直接赋给 ToolPayload=Record<string, unknown>。 */
export type HandoffPayload = {
  identity: HandoffIdentity;
  tasks: Array<{
    taskId: string;
    title: string;
    status: TaskStatus;
    attempt: number;
    assignee: string | null;
    lastProgressTs: number;
    blockedReason?: string;
  }>;
  pool: Array<{
    taskId: string;
    title: string;
    /** 恒在（§14.3 冻结形状）：缺省 normal 的旧记录在此归一，不丢键。 */
    priority: TaskPriority;
    dependsOn: string[];
    unmetDependsOn: string[];
  }>;
  unread: { count: number; urgentCount: number; top: Array<{ msgId: string; from: string; subject: string }> };
  capacity: HandoffCapacity | null;
  checkpoint: HandoffCheckpoint | null;
  suggestions: string[];
  filter: HandoffFilter;
  truncated?: HandoffTruncation;
  warnings?: string[];
  /** member 视角在场（§4.4：未读只给计数）。 */
  unreadWithheld?: 'subjects';
  /**
   * v0.9.8（组 O R2）：可寻址队友名单（payload 与第 1 章文本**同帽**裁切——C2-B5）。
   * 每项 {key, peerName?, isLead?, duty?}；key 恒在（队内可达），peerName absent = 仅队内，
   * duty absent = 未声明职能（v0.10.0 组 D / G-25）。absent = 调用方未提供 roster 输入。
   */
  roster?: Array<{ key: string; peerName?: string; isLead?: boolean; duty?: string }>;
  /** 工作树只读事实；仅调用方注入时在场。 */
  worktree?: WorktreeFacts;
  /** 候用户项；仅调用方注入时在场。 */
  pendingUser?: PendingUser;
};

export interface HandoffAssembly {
  text: string;
  payload: HandoffPayload;
}

// ---------------------------------------------------------------------------
// id 过滤纯函数（§4.1；顺序固定，命中即止）
// ---------------------------------------------------------------------------

/**
 * 解析 handoff 的 `id`（顺序固定）：① taskId 精确命中 → task 视角；
 * ② sanitizeKey(id) 命中花名册 → member 视角；③ 都不是 → undefined
 * （调用方抛 invalid_params 并附 {@link handoffIdCandidates} 候选）。
 */
export function resolveHandoffFilter(id: string | undefined, team: TeamState): HandoffFilter | undefined {
  if (id === undefined || id.trim() === '') return { kind: 'self' };
  if (team.tasks.some((t) => t.id === id)) return { kind: 'task', id };
  const key = sanitizeKey(id);
  if (team.members.some((m) => m.key === key)) return { kind: 'member', id };
  return undefined;
}

/** 非法 id 的可行动候选（至多 10 个 taskId + 至多 10 个花名，两组分列）。 */
export function handoffIdCandidates(team: TeamState): { taskIds: string[]; memberKeys: string[] } {
  return {
    taskIds: team.tasks.slice(0, 10).map((t) => t.id),
    memberKeys: team.members.slice(0, 10).map((m) => m.key),
  };
}

/**
 * 视角内任务选择（§4.1 冻结表）：
 * - self：我的开放任务（OPEN_TASK_STATUSES ∧ assignee=me）；
 * - task：**仅该任务一条**（不限 assignee、不限状态——终态任务也出，供复盘）；
 * - member：该成员的开放任务（OPEN_TASK_STATUSES ∧ assignee=该名）。
 *
 * v0.10.10（恢复排队与直接唤醒）：self / member 两视角的排列改为「进行中、已认领
 * （按 orderedExecutingTasks 的确定顺序）、暂停」——恢复排队后成员名下可能有多张
 * 执行单，列表首位即建议先做的那张（单在途任务规则与执行顺序行同序取数）。
 */
export function selectHandoffTasks(filter: HandoffFilter, team: TeamState, me: string): Task[] {
  if (filter.kind === 'task') {
    const task = team.tasks.find((t) => t.id === filter.id);
    return task === undefined ? [] : [task];
  }
  const assignee = filter.kind === 'self' ? me : sanitizeKey(filter.id);
  const open = memberOpenTasks(team.tasks, assignee);
  const executing = orderedExecutingTasks(team.tasks, assignee);
  const blocked = open.filter((t) => t.status === 'blocked');
  return [...executing, ...blocked];
}

/**
 * 视角内未读整形（§4.1/§4.2/§4.4）：
 * - self / task：给我的 top 5（task 视角按 `m.taskId === id` 过滤；urgent 优先）；
 * - member：只给 {count, urgentCount, top: []} + `withheld: "subjects"`
 *   （团队观测面本来就只公开各成员未读**计数**——tools-overview 同口径）。
 *
 * @param current 调用方已按新鲜度裁决的未读（未读 ∧ 未丢弃 ∧ isCurrentMail）。
 */
export function handoffUnreadView(filter: HandoffFilter, current: readonly TeamMessage[]): HandoffUnread {
  const scoped = filter.kind === 'task' ? current.filter((m) => m.taskId === filter.id) : current;
  const urgentCount = scoped.filter((m) => m.urgent === true).length;
  if (filter.kind === 'member') {
    return { count: scoped.length, urgentCount, top: [], withheld: 'subjects' };
  }
  const top = urgentFirst(scoped)
    .slice(0, HANDOFF_UNREAD_MAX)
    .map((m) => {
      const ref = checkpointUnreadRef(m); // subject 遮蔽 tool_request + 截 80 字符（与 checkpoint 第 5 章同源）
      return { msgId: ref.msgId, from: ref.from, subject: ref.subject, urgent: ref.urgent };
    });
  return { count: scoped.length, urgentCount, top };
}

// ---------------------------------------------------------------------------
// 建议下一步（§4.1 三视角语义；纯函数拼装，指令必须指向真实可达路径——C9-B5 纪律）
// ---------------------------------------------------------------------------

/** 池里第一个**可认领**项（pending 且依赖满足且无他人受领指定）；无则 null。 */
function firstClaimable(pool: readonly HandoffPoolItem[], me: string): string | null {
  for (const p of pool) {
    if (p.dispatchDelivery === 'pending') continue;
    if (p.unmetDependsOn.length > 0) continue;
    if (p.to !== undefined && p.to !== me) continue;
    return p.taskId;
  }
  return null;
}

function buildHandoffSuggestions(input: HandoffInput): string[] {
  const me = input.identity.agentKey;
  const flagById = new Map(input.stalled.map((f) => [f.taskId, f]));
  const items: string[] = [];
  // v0.8.1（C2-B3 修复）：self 视角的连续性指针置顶——本包三要素全空而花名册有
  // 不在场成员持有状态时，默认包曾静默呈现「（暂无：按 journal 指针继续）」。
  // 放首位保证 ≤5 的基础帽下仍可见（其余建议按既有语义随后）。
  if (input.filter.kind === 'self' && input.continuityHint !== undefined && input.continuityHint !== '') {
    items.push(input.continuityHint);
  }
  // v0.10.10：执行顺序必须先于逐任务建议，避免被 5 条基础帽截掉。
  if (input.filter.kind === 'self' && input.executionOrder !== undefined && input.executionOrder.length >= 2) {
    items.push(`执行顺序：先做 ${input.executionOrder[0]}，再做 ${input.executionOrder[1]}（attemptId 从 xc_overview 任务板取）`);
  }
  for (const t of input.tasks) {
    const flag = flagById.get(t.taskId);
    if (flag !== undefined) {
      items.push(`${t.taskId}：${flag.status} 超 ${flag.idleForMin}min → ${stallSuggestion(flag.kind, flag.status)}`);
    } else if (t.status === 'blocked') {
      items.push(`${t.taskId}：blocked → 处理阻塞原因（xc_team unblock）或 cancel`);
    }
    if (t.unmetDependsOn.length > 0) {
      items.push(`${t.taskId}：依赖 ${t.unmetDependsOn.join(', ')} 未终态 → 等待项（dependsOn 未满足）`);
    }
    if (input.filter.kind === 'task') {
      // 单任务视角：按任务真实状态给可达指引——不得给出走不通的指令（C9-B5）。
      if (t.status === 'pending' && t.dispatchDelivery === 'pending') {
        items.push(`${t.taskId}：投递待补落，等派单方同票重派`);
      } else if (OPEN_TASK_STATUSES.includes(t.status) && t.assignee !== null && t.assignee !== me) {
        items.push(
          `${t.taskId}：他人（${t.assignee}）${t.status} 中 → 需 xc_identify({takeover:true}) 接管`
          + `或等 stale 清扫回池后再 claim（现在 claim 会得 task_not_pending）`,
        );
      } else if (t.status === 'pending' && t.to !== undefined && t.to !== me) {
        items.push(`${t.taskId}：受领人为 ${t.to}（xc_dispatch 指定）——你 claim 会被拒（not_assignee）`);
      } else if (t.status === 'pending' && t.unmetDependsOn.length === 0) {
        const rule = input.myOpenTaskId !== null
          ? `（注意单在途任务规则：先 xc_report 收尾 ${input.myOpenTaskId}）`
          : '';
        items.push(`${t.taskId}：pending 且依赖已满足 → 可 xc_claim({taskId:"${t.taskId}"})${rule}`);
      }
    }
  }
  if (input.filter.kind === 'self') {
    if (input.capacity?.level === 'RED') items.push(COMPRESS_ADVICE_LINE);
    const claimable = firstClaimable(input.pool, me);
    // v0.10.10（恢复排队与直接唤醒）：单在途任务规则取执行单（claimed/in_progress）
    // 里排在前面的那张（selectHandoffTasks 已按执行顺序排列）；名下只有暂停任务时
    // 按「无在途任务」处理——用现有「无在途任务且有待领」模板。
    const front = input.tasks.find((t) => t.status === 'claimed' || t.status === 'in_progress');
    if (front !== undefined) {
      if (claimable !== null) {
        items.push(`单在途任务规则：先 xc_report 收尾当前任务（${front.taskId}）再认领 ${claimable}`);
      }
    } else if (claimable !== null) {
      items.push(`无在途任务且有待领 → 可认领 ${claimable}（pending 且依赖已满足）`);
    }
  }
  if (input.filter.kind === 'member' && input.tasks.length > 0) {
    // 成员视角同样给单在途任务规则（§14.3 suggestions 冻结语义「该成员名下的任务逐条给
    // 建议」；v0.8.1 修复 C2-B9：旧实现只有 self 视角给该规则，member 视角退化成
    // 「（暂无：按 journal 指针继续）」）。第三人称——读者不一定是该成员，不得给出
    // 「你替别人 xc_report」这种走不通的指令（C9-B5 纪律）；可认领项按**该成员**
    // 视角算（受领指定给他的池项对他才是可达的）。
    // v0.10.10：点名的当前任务取执行单里排在前面的那张（与 self 视角同序）。
    const memberKey = sanitizeKey(input.filter.id);
    const claimableForMember = firstClaimable(input.pool, memberKey);
    const memberFront = input.tasks.find((t) => t.status === 'claimed' || t.status === 'in_progress');
    if (claimableForMember !== null && memberFront !== undefined) {
      items.push(
        `单在途任务规则：${memberKey} 需先 xc_report 收尾当前任务（${memberFront.taskId}）再认领 ${claimableForMember}`,
      );
    }
  }
  if (input.filter.kind === 'member' && input.tasks.length === 0) {
    return ['（该成员无开放任务）'];
  }
  if (items.length === 0) return ['（暂无：按 journal 指针继续）'];
  const shown = items.slice(0, HANDOFF_SUGGESTIONS_MAX);
  if (items.length > shown.length) shown.push(`（另有 ${items.length - shown.length} 条建议略去）`);
  return shown;
}

// ---------------------------------------------------------------------------
// 小工具（折行 / 相对分钟 / ISO；与 checkpoint 渲染层同口径）
// ---------------------------------------------------------------------------

function foldLine(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function relMinutes(now: number, then: number): number {
  return Math.max(0, Math.round((now - then) / 60_000));
}

function isoTs(ts: number): string {
  return new Date(ts).toISOString();
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

// ---------------------------------------------------------------------------
// 七章渲染 + 预算降级序列（§4.3）
// ---------------------------------------------------------------------------

type DegradeLevel = 0 | 1 | 2 | 3 | 4 | 5;

interface RenderedBody {
  body: string;
  dropped: string[];
}

// ---------------------------------------------------------------------------
// 各章 shown 数（v0.8.1 修复 C2-B5）：**文本面与 payload 共用同一组数**——
// 旧实现文本按级降级而 payload 保留全量，`truncated.cappedItems` 描述文本层，
// 只读 JSON 的消费方对着「shown:0 但数组 6 条」会误判「没丢」。现在
// `cappedItems.shown === payload 数组长度`恒成立（降级级相同、取数同源）。
// ---------------------------------------------------------------------------

/** tasks：L3 起只留第 1 条；否则基础帽 5。 */
function tasksShownCount(level: DegradeLevel, total: number): number {
  return level >= 3 ? Math.min(1, total) : Math.min(HANDOFF_TASKS_MAX, total);
}

/** pool：L1 起整章略去（shown=0）；否则基础帽 10。 */
function poolShownCount(level: DegradeLevel, total: number): number {
  return level >= 1 ? 0 : Math.min(HANDOFF_POOL_MAX, total);
}

/** unread.top：L2 起只留计数行（shown=0）；否则基础帽 5。 */
function unreadShownCount(level: DegradeLevel, total: number): number {
  return level >= 2 ? 0 : Math.min(HANDOFF_UNREAD_MAX, total);
}

/** suggestions：L4 起只留第 1 条；否则展示列表全长（披露行不计入 shown）。 */
function suggestionsShownCount(level: DegradeLevel, displayed: readonly string[]): number {
  if (level >= 4) return Math.min(1, displayed.length);
  return displayed.length - (hasSuggestionDisclosure(displayed) ? 1 : 0);
}

function viewLine(filter: HandoffFilter): string {
  if (filter.kind === 'task') return `视角：task ${filter.id}`;
  if (filter.kind === 'member') return `视角：member ${filter.id}`;
  return '视角：self';
}

function chapter2Title(filter: HandoffFilter): string {
  if (filter.kind === 'task') return `## 2. 任务 ${filter.id}`;
  if (filter.kind === 'member') return `## 2. 成员 ${filter.id} 的开放任务`;
  return '## 2. 我的任务';
}

function emptyTasksLine(filter: HandoffFilter): string {
  if (filter.kind === 'member') return '（该成员无开放任务）';
  if (filter.kind === 'task') return '（该任务不存在——不应到达：resolveHandoffFilter 已命中）';
  return '（无进行中任务）';
}

function taskRow(t: HandoffTask, now: number): string {
  const progress = `${isoTs(t.lastProgressTs)}（${relMinutes(now, t.lastProgressTs)}min 前）`;
  const reason = t.status === 'blocked' && typeof t.blockedReason === 'string' && t.blockedReason.trim() !== ''
    ? `（阻塞原因：${foldLine(t.blockedReason)}）`
    : '';
  return `- ${t.taskId} | ${t.status} | ${foldLine(t.title)} | attempt ${t.attempt} | 最后进展 ${progress}${reason}`;
}

function poolRow(p: HandoffPoolItem): string {
  const deps = p.dependsOn.length === 0
    ? '-'
    : p.dependsOn.map((d) => (p.unmetDependsOn.includes(d) ? `${d}!` : d)).join(', ');
  return `- ${p.taskId} | ${p.priority ?? 'normal'} | ${foldLine(p.title)} | 依赖 ${deps}`;
}

function unreadRow(top: HandoffUnreadTop): string {
  return `- ${top.urgent ? '[urgent] ' : ''}${top.from} | ${top.subject}（${shortId(top.msgId)}）`;
}

function checkpointEmptyLine(input: HandoffInput): string {
  if (input.filter.kind === 'task') {
    const assignee = input.tasks[0]?.assignee ?? null;
    if (assignee === null) return '（该任务无受领人：无检查点可引）';
    return `（受领人 ${assignee} 尚无检查点：/xc-checkpoint 可一键落盘）`;
  }
  if (input.filter.kind === 'member') return '（该成员尚无检查点：/xc-checkpoint 可一键落盘）';
  return '（无检查点：/xc-checkpoint 可一键落盘）';
}

/**
 * R2：队友可寻址名单（self 剔除 + 基础帽）——**文本面与 payload 共用同一组数**
 * （C2-B5 纪律：`cappedItems.roster.shown === payload.roster.length` 恒成立）。
 */
function rosterEntries(input: HandoffInput): { all: readonly HandoffRosterEntry[]; shown: readonly HandoffRosterEntry[] } {
  const all = (input.roster ?? []).filter((e) => e.key !== input.identity.agentKey);
  return { all, shown: all.slice(0, HANDOFF_ROSTER_MAX) };
}

/** 固定降级序列的某一级渲染（body 不含截断尾行；尾行由 compose 拼）。 */
function renderBody(input: HandoffInput, level: DegradeLevel, suggestions: readonly string[]): RenderedBody {
  const droppedSet = new Set<string>();
  const lines: string[] = [];

  lines.push(viewLine(input.filter));

  // 1. 身份（最小集，永不被降级）
  const id = input.identity;
  lines.push('## 1. 身份');
  lines.push(
    `- agent: ${id.agentKey} | team: ${id.teamId} | lead: ${id.leadKey ?? '(none)'}`
    + ` | role: ${id.role ?? '(not on roster)'} | state: ${id.memberState ?? '(not on roster)'} | isLead: ${id.isLead}`,
  );
  // v0.9.8（组 O R2）：可寻址名——自己的队内键即身份行的 `agent:`（xc_relay({to:...})
  // 直达）；此处列**队友**的两种地址（队内 key 恒在 / peer 名 absent = 仅队内可达），
  // 与 xc_overview 成员行（team 板面 + panel）同一解析源，两面一致、可直接复制。
  const roster = rosterEntries(input);
  const rosterAll = roster.all;
  const rosterShown = roster.shown;
  if (rosterAll.length > 0) {
    // v0.10.0（组 D / G-25）：职能声明进花名册行（`职能：<duty>；` 前缀；absent =
    // 未声明，形状与 v0.9.8 逐字一致）。duty 文本面折叠控制字符（防御纵深，写入侧已洗）。
    const detail = rosterShown
      .map((e) =>
        `${e.key}${e.isLead === true ? '(lead)' : ''}（`
        + `${e.duty !== undefined && e.duty.trim() !== '' ? `职能：${foldLine(e.duty)}；` : ''}`
        + `队内 ${e.key}`
        + `${e.peerName !== undefined && e.peerName !== '' ? ` / peer ${e.peerName}` : ' / 仅队内'}）`)
      .join('、');
    lines.push(
      `- 可寻址队友: ${detail}`
      + (rosterAll.length > rosterShown.length ? ` 等 ${rosterAll.length} 人` : ''),
    );
    lines.push('- 直连: 队内 xc_relay({to:"<队内 key>"})；跨会话 xc_relay({to:"<peer 名>"})（列了 peer 名的成员）——不必经过 lead');
  }

  // 2. 任务（L3 降级：只留第 1 条）
  lines.push(chapter2Title(input.filter));
  if (input.tasks.length === 0) {
    lines.push(emptyTasksLine(input.filter));
  } else {
    const shownCount = tasksShownCount(level, input.tasks.length);
    for (const t of input.tasks.slice(0, shownCount)) lines.push(taskRow(t, input.now));
    const omitted = input.tasks.length - shownCount;
    if (omitted > 0) lines.push(`（另有 ${omitted} 条任务略去）`);
    if (level >= 3) droppedSet.add('tasks');
  }

  // 3. 待领池（L1 降级：整章一行）
  if (level >= 1) {
    lines.push('## 3. 待领池');
    lines.push(`（待领池按 ${HANDOFF_BUDGET_CHARS} 字符预算略去：xc_overview 看板）`);
    droppedSet.add('pool');
  } else {
    lines.push('## 3. 待领池（前 10，priority → createdAt）');
    const shown = input.pool.slice(0, poolShownCount(level, input.pool.length));
    if (input.pool.length === 0) {
      lines.push('（待领池为空）');
    } else {
      for (const p of shown) lines.push(poolRow(p));
      if (input.poolTotal > shown.length) {
        lines.push(`（待领池共 ${input.poolTotal} 个，列前 ${shown.length}）`);
      }
    }
  }

  // 4. 未读（L2 降级：计数行；top 防御性截到基础帽——调用方理应已截）
  const topShown = input.unread.top.slice(0, unreadShownCount(level, input.unread.top.length));
  if (level >= 2) {
    lines.push('## 4. 未读');
    lines.push(
      `- 未读 ${input.unread.count} 条（urgent ${input.unread.urgentCount}）`
      + `——主题按 ${HANDOFF_BUDGET_CHARS} 字符预算略去，用 xc_read({scope:"inbox"}) 取`,
    );
    droppedSet.add('unread');
  } else {
    lines.push('## 4. 未读');
    if (input.unread.count === 0) {
      lines.push(input.filter.kind === 'task' ? '（我的箱里没有该任务的未读）' : '（无未读）');
    } else if (topShown.length === 0) {
      lines.push(`- 未读 ${input.unread.count} 条（urgent ${input.unread.urgentCount}）（主题不跨成员披露）`);
    } else {
      for (const t of topShown) lines.push(unreadRow(t));
      if (input.unread.count > topShown.length) {
        lines.push(`（另有 ${input.unread.count - topShown.length} 条未读，xc_read({scope:"inbox"}) 消费）`);
      }
    }
  }

  // 5. 容量（永不被降级——「接手」最小集）
  lines.push('## 5. 容量');
  if (input.capacity === null) {
    lines.push('- （容量采样失败——不按 GREEN 呈现；warnings 见 payload）');
  } else {
    const c = input.capacity;
    lines.push(
      `- ${c.level} | 水位 ${c.watermarkPct.toFixed(1)}% 可用 | free ${c.freeGb.toFixed(2)} GB`
      + ` | sampledAt ${isoTs(c.sampledAt)}`,
    );
  }

  // 6. 最近检查点（永不被降级）
  lines.push('## 6. 最近检查点');
  if (input.checkpoint === null) {
    lines.push(checkpointEmptyLine(input));
  } else {
    const cp = input.checkpoint;
    lines.push(`- ${isoTs(cp.createdAt)}（${cp.ageMin}min 前，${cp.bytes} bytes）: ${cp.path}`);
  }

  // 7. 建议下一步（L4 降级：只留第 1 条）
  lines.push('## 7. 建议下一步');
  if (level >= 4) {
    lines.push(`- ${suggestions[0] ?? '（暂无：按 journal 指针继续）'}`);
    droppedSet.add('suggestions');
  } else {
    for (const s of suggestions) lines.push(`- ${s}`);
  }

  if (input.pendingUser !== undefined && input.pendingUser.count > 0) {
    lines.push('## 8. 候用户项');
    const pending = input.pendingUser;
    if (level >= 4) {
      lines.push(`（候用户项按 ${HANDOFF_BUDGET_CHARS} 字符预算略去：xc_overview({view:"status"})）`);
      droppedSet.add('pendingUser');
    } else {
      lines.push(`- 候用户项 ${pending.count}（阻塞 ${pending.blocked.length} / 失败 ${pending.failed.length} / 待批 ${pending.approvals.length} / 无头留言 ${pending.replies.length}）`);
      if (pending.blocked.length > 0) lines.push(`- 阻塞：${pending.blocked.join('、')}`);
      if (pending.failed.length > 0) lines.push(`- 失败：${pending.failed.join('、')}`);
      if (pending.approvals.length > 0) lines.push(`- 待批：${pending.approvals.join('、')}`);
      for (const reply of pending.replies) {
        const shown = truncateAttentionText(reply.text, 500);
        const originalLength = attentionCodePointLength(reply.text);
        const note = originalLength > 500
          ? `（原长度 ${originalLength} 字符，已截断，全文见 status 负载的 pendingUser）`
          : '';
        const turnId = truncateAttentionText(reply.turnId.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' '), 64);
        lines.push(`- ${reply.by} | ${isoTs(reply.ts)} | turn ${turnId}：${shown}${note}`);
      }
    }
  }

  // droppedSections 按**固定降级序**排列（不是章序）：pool → unread → tasks → suggestions。
  const DROP_ORDER = ['pool', 'unread', 'tasks', 'suggestions', 'pendingUser'] as const;
  const dropped = DROP_ORDER.filter((name) => droppedSet.has(name));
  return { body: lines.join('\n'), dropped };
}

/** suggestions 的原始条数（含被基础帽/披露行吃掉的部分；用于 cappedItems.total）。 */
function hasSuggestionDisclosure(displayed: readonly string[]): boolean {
  return displayed.some((s) => /^（另有 \d+ 条建议略去）$/.test(s));
}

function suggestionsTotal(input: HandoffInput, displayed: readonly string[]): number {
  // 展示列表可能含「（另有 N 条建议略去）」披露行——total 还原为原始条数。
  const disclosure = displayed.find((s) => /^（另有 \d+ 条建议略去）$/.test(s));
  if (disclosure !== undefined) {
    const m = /^（另有 (\d+) 条建议略去）$/.exec(disclosure);
    const extra = m === null ? 0 : Number(m[1]);
    return displayed.length - 1 + extra;
  }
  if (input.filter.kind === 'member' && input.tasks.length === 0) return 0;
  return displayed.length;
}

/** 截断尾行（§4.3 冻结文案）；L5 = 整体硬截。 */
function truncationMarker(level: DegradeLevel, dropped: readonly string[]): string {
  const names = level === 5 ? [...dropped, '正文'] : [...dropped];
  return `[已按 ${HANDOFF_BUDGET_CHARS} 字符预算截断：略去/缩减 ${names.join('、')}；`
    + '全文用 xc_read(scope:"inbox") / xc_overview / xc_read(scope:"task") 取]';
}
function compose(body: string, level: DegradeLevel, dropped: readonly string[], appendices: readonly string[] = []): string {
  const suffix = appendices.length === 0 ? "" : `\n${appendices.join("\n")}`;
  const full = `${body}${suffix}`;
  if (level === 0) {
    if (!dropped.includes('worktree')) return full;
    const worktreeNote = `\n（工作树行按 ${HANDOFF_BUDGET_CHARS} 字符预算略去，见 payload.worktree）`;
    return `${full}${worktreeNote}`;
  }
  const marker = truncationMarker(level, dropped);
  if (level < 5) return `${full}\n${marker}`;
  // Reserve appendix lines before body lines so recovery evidence is not hidden
  // by an oversized task row. Both sets are kept whole, never mid-task-id.
  const markerNames = appendices.length > 0 && full.length > HANDOFF_BUDGET_CHARS - marker.length - 1
    ? truncationMarker(level, [...dropped, '附加提示'])
    : marker;
  const keep = Math.max(0, HANDOFF_BUDGET_CHARS - markerNames.length - 1);
  const keptAppendices: string[] = [];
  let appendixUsed = 0;
  for (const line of appendices.join("\n").split("\n")) {
    const added = line.length + (keptAppendices.length === 0 ? 0 : 1);
    if (appendixUsed + added > keep) break;
    keptAppendices.push(line);
    appendixUsed += added;
  }
  const keptBody: string[] = [];
  let used = 0;
  const bodyBudget = keep - appendixUsed - (keptAppendices.length > 0 ? 1 : 0);
  for (const line of body.split('\n')) {
    const added = line.length + (keptBody.length === 0 ? 0 : 1);
    if (used + added > bodyBudget) break;
    keptBody.push(line);
    used += added;
  }
  const kept = [...keptBody, ...keptAppendices];
  return `${kept.join('\n')}\n${markerNames}`;
}

/** Fit the optional worktree section before chapter 7; degrade to counts before dropping it. */
function fitWorktreeLine(rendered: RenderedBody, facts: WorktreeFacts | undefined, level: DegradeLevel, inputAppendices: readonly string[] = []): RenderedBody {
  if (facts === undefined) return rendered;
  const full = `- ${formatWorktreeLine(facts)}`;
  const compact = facts.kind === 'git' ? `- ${formatWorktreeLine(facts, false)}` : full;
  const marker = '\n## 7. 建议下一步';
  const at = rendered.body.indexOf(marker);
  if (at < 0) return rendered;
  for (const line of full === compact ? [full] : [full, compact]) {
    const body = `${rendered.body.slice(0, at)}\n\n${line}\n${rendered.body.slice(at)}`;
    if (level === 5) {
      const keep = Math.max(0, HANDOFF_BUDGET_CHARS - truncationMarker(level, rendered.dropped).length - 1);
      if (at + 2 + line.length + 1 <= keep) return { ...rendered, body };
    } else if (compose(body, level, rendered.dropped, inputAppendices).length <= HANDOFF_BUDGET_CHARS) {
      return { ...rendered, body };
    }
  }
  return { ...rendered, dropped: [...rendered.dropped, 'worktree'] };
}

// ---------------------------------------------------------------------------
// 组装入口（纯函数；工具层取数后调用）
// ---------------------------------------------------------------------------

/**
 * 组装接手包（文本 + JSON 双层）。先按基础帽渲染七章；超 4000 字符走固定降级序列
 * （逐步重算、命中即停）：pool → unread → tasks → suggestions → 整体硬截。
 *
 * v0.8.1（C2-B5 修复）：**payload 数组与文本面按同一降级级裁切**——`cappedItems.shown`
 * 恒等于 payload 数组长度、`total` 为未裁全量；只要任一章被裁（基础帽或降级），
 * `truncated` 就在场（旧实现只在降级时给，基础帽对 JSON 消费方完全隐身）。
 * 不静默丢要素（AC2）：被裁章节在 cappedItems 留名，并用 xc_read/xc_overview 指针取全文。
 */
export function assembleHandoff(input: HandoffInput): HandoffAssembly {
  const suggestions = buildHandoffSuggestions(input);
  const inputAppendices = (input.appendices ?? []).filter((text) => text.trim() !== '');
  const levels: DegradeLevel[] = [0, 1, 2, 3, 4, 5];
  let chosen: { level: DegradeLevel; text: string; rendered: RenderedBody } | undefined;
  for (const level of levels) {
    const rendered = fitWorktreeLine(renderBody(input, level, suggestions), input.worktree, level, inputAppendices);
    const text = compose(rendered.body, level, rendered.dropped, inputAppendices);
    if (text.length <= HANDOFF_BUDGET_CHARS || level === 5) {
      chosen = { level, text, rendered };
      break;
    }
  }
  // levels 非空且 level=5 必然命中 → chosen 一定被赋值（TS 收窄用非空断言）。
  const final = chosen!;
  const { level, text, rendered } = final;

  // 文本面与 payload 共用同一组 shown 数（C2-B5：cappedItems 必须描述 payload）。
  const tasksShown = tasksShownCount(level, input.tasks.length);
  const poolShown = poolShownCount(level, input.pool.length);
  const unreadShown = unreadShownCount(level, input.unread.top.length);
  const suggestionsShown = suggestionsShownCount(level, suggestions);
  const suggestionsRawTotal = suggestionsTotal(input, suggestions);
  // v0.9.8（组 O R2）：队友名单的文本/payload 同帽（self 剔除后取前 N）。
  const roster = rosterEntries(input);
  const cappedItems: Record<string, { shown: number; total: number }> = {};
  if (tasksShown < input.tasks.length) cappedItems.tasks = { shown: tasksShown, total: input.tasks.length };
  if (poolShown < input.poolTotal) cappedItems.pool = { shown: poolShown, total: input.poolTotal };
  // member 视角的 top 为空是 §4.4 隐私 withhold（payload 另有 unreadWithheld 键说明），
  // 不是预算裁切——不进 cappedItems，免得消费方把「不披露主题」误读成「被截断」。
  if (input.unread.withheld === undefined && unreadShown < input.unread.count) {
    cappedItems.unreadTop = { shown: unreadShown, total: input.unread.count };
  }
  if (suggestionsShown < suggestionsRawTotal) {
    cappedItems.suggestions = { shown: suggestionsShown, total: suggestionsRawTotal };
  }
  // R2：名单被基础帽裁切时留名（shown 恒等于 payload.roster.length——C2-B5）。
  if (roster.shown.length < roster.all.length) {
    cappedItems.roster = { shown: roster.shown.length, total: roster.all.length };
  }
  const anyCapped = Object.keys(cappedItems).length > 0;
  const droppedSections = level === 5 ? [...rendered.dropped, '正文'] : [...rendered.dropped];
  if (text.includes('附加提示') && !droppedSections.includes('附加提示')) droppedSections.push('附加提示');

  const unreadTop = input.unread.top
    .slice(0, unreadShown)
    .map((t) => ({ msgId: t.msgId, from: t.from, subject: t.subject }));
  const payload: HandoffPayload = {
    identity: input.identity,
    tasks: input.tasks.slice(0, tasksShown).map((t) => ({
      taskId: t.taskId,
      title: t.title,
      status: t.status,
      attempt: t.attempt,
      assignee: t.assignee,
      lastProgressTs: t.lastProgressTs,
      ...(t.blockedReason !== undefined ? { blockedReason: t.blockedReason } : {}),
    })),
    pool: input.pool.slice(0, poolShown).map((p) => ({
      taskId: p.taskId,
      title: p.title,
      // §14.3 冻结形状：priority 恒在（缺省 normal 的旧记录在此归一，不丢键——C2-B8）。
      priority: p.priority ?? 'normal',
      dependsOn: p.dependsOn,
      unmetDependsOn: p.unmetDependsOn,
    })),
    unread: { count: input.unread.count, urgentCount: input.unread.urgentCount, top: unreadTop },
    capacity: input.capacity,
    checkpoint: input.checkpoint,
    suggestions: suggestions.slice(0, suggestionsShown),
    filter: input.filter,
    // v0.9.8（组 O R2）：可寻址队友名单（与第 1 章文本同帽；absent = 调用方未提供）。
    // v0.10.0（组 D / G-25）：duty 透传（absent = 未声明职能——旧调用方/旧记录无该键）。
    ...(roster.all.length > 0
      ? {
          roster: roster.shown.map((e) => ({
            key: e.key,
            ...(e.peerName !== undefined ? { peerName: e.peerName } : {}),
            ...(e.isLead !== undefined ? { isLead: e.isLead } : {}),
            ...(e.duty !== undefined && e.duty.trim() !== '' ? { duty: e.duty } : {}),
          })),
        }
      : {}),
    ...(level >= 1 || anyCapped
      ? {
          truncated: {
            budgetChars: HANDOFF_BUDGET_CHARS,
            shownChars: text.length,
            droppedSections,
            cappedItems,
          },
        }
      : {}),
    ...(input.warnings !== undefined && input.warnings.length > 0 ? { warnings: [...input.warnings] } : {}),
    ...(input.unread.withheld !== undefined ? { unreadWithheld: input.unread.withheld } : {}),
    ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
    ...(input.pendingUser !== undefined ? { pendingUser: input.pendingUser } : {}),
  };
  return { text, payload };
}
