/**
 * v0.6 M1（DESIGN-V0.6.md §1.2 T8）：xc_team —— 指挥族合一（action 分发）。
 *
 * 合并 init/transfer/release/member-add/member-stop/idle/cancel/unblock 各旧指挥
 * 工具的调用面；每个 action 的核心逻辑 = 现行对应工具原样平移（v0.5.3 的
 * core 函数整体迁入，
 * 权限矩阵不变：init/transfer/release/member-add/member-stop 仅 lead；cancel
 * 仅 lead 或任务创建者；idle 是成员自己上报；unblock 允许 lead、任务创建者或
 * 该任务认领者）。
 *
 * v0.6 增量：
 * - `unblock`（C2，§3.2）：blocked 任务解除——回 preBlockedStatus；名下已有执行单时
 *   回到已认领并排在该执行单之后，unblock-notice 帧回投认领者 + 尽力唤醒；core 半边 =
 *   teamstate.unblockTask（M2）。
 * - `member-stop` 增 `archive`（C4，§3.4，缺省 true）：停止前先写
 *   `.crosschat/archive/<name>/`（journal.md + meta.json，core/archive.ts）；
 *   写失败不阻断停止（任务照常回池 = 「不丢」），失败详情入 payload + 审计。
 *
 * 身份/并发纪律与 tools.ts 完全一致（identityStore.require(connectionKey)；
 * attemptWake 只在团队锁外）。
 *
 * v0.8.0（A1，DESIGN-V0.8.md §3）增量：`checkpoint` action——服务端直接落盘 7 章
 * 交接检查点到 `.crosschat/checkpoints/<me>/<ISO>.md`（core/checkpoint.ts；每 agent
 * 保留最近 20 份）。平台无 PreCompact 钩子，这是一键落盘的补偿入口；**无 lead 闸**
 * （每人只写自己的目录），读路径无锁，不碰 team.json/邮箱/锁/任务状态机。
 *
 * v0.9.9 增量（V098-06）：`member-stop` 除收回**已认领**在途单（既有 §7.3.3 语义）
 * 外，把该成员名下**未认领单**（pending ∧ assignee 空 ∧ to 命中）一并回池——旧实现
 * 只覆盖在途单，派了没人领的单在停机后永久搁浅（他人 claim 得 not_assignee、停机
 * 成员无法认领、pending 不在 stale 清扫域、创建者零回执）。回池与在途收回同一团队
 * 锁临界段落盘（崩在中间即永久搁浅），创建者回执 + `member-unclaimed-repooled`
 * 审计与供给失败面（engine/provision.ts）、看门狗判死面（engine/watchdog.ts）同源。
 */

import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { attemptWake } from "../engine/wake.js";
import { wakeReceiptFailurePhrase, type WakeReceiptState } from "./render.js";
import { bootstrapTimeoutFromEnv, provisionMember, ProvisionError, ProvisionSupersededError } from "../engine/provision.js";
// v0.10.1（G-26）：主控代成员压缩的协议客户端（app-server 瞬态 keeper）。
import { COMPACT_IN_PROGRESS_STALE_MS, compactMemberSession, type CompactOutcome } from "../engine/compact.js";
import { engineHolderIsHeadless } from "../core/config.js";
import { LOCK_WAIT_MS, LockBusyError, SessionTurnBusyError, pidAlive, withRegistryThenTeamLocks, withSessionTurnLock, withTeamLock } from "../core/lock.js";
import { logEngineEvent, logEngineEventChecked } from "../core/log.js";
import { toolRequestObservationMask } from "../core/mail-summary.js";
import { appendMailbox, appendMailboxLocked, classifyFrame, createMessage, isCurrentMail, mutateMailbox, readMailbox, readMailboxStrict, readUnreadMailbox, urgentFirst } from "../core/mailbox.js";
import { bindName, readNames, readSession, readSessionWitness, writeSession } from "../core/registry.js";
import { sanitizeKey, validateMemberName } from "../core/sanitize.js";
import { clearBlockedMarkers, getTask, leadKeyOf, memberOpenTasks, newTeamState, orderedExecutingTasks, prepareUnclaimedRepoolLocked, readTeam, readTeamObservation, sortTasksForBoard, transitionTask, unblockTask, writeTeam, provisionStaleAfterMs, sweepStaleProvisioningLocked, memberAddSoftBudgetFromEnv } from "../core/teamstate.js";
import { sameMemberSupply, type MemberSnapshot } from "../core/member-snapshot.js";
import { taskJournalPath, writeArchive } from "../core/archive.js";
// v0.8.0（A1，DESIGN-V0.8.md §3）：checkpoint 服务端落盘 + 容量水位推导（与 handoff/status 共用同一助手）。
// v0.9.8（组 O D7/V097-21）：未读裁决统一到 core/checkpoint.ts 单一真源
// （currentUnreadMessages/unreadCountFor：未读 ∧ 未丢弃 ∧ isCurrentMail）——本文件
// 三处「未读」声明（checkpoint 第 5 章 / 投产 backlog / 停机留档索引）不再各自
// readUnreadMailbox（不过 isCurrentMail，与全部观测面矛盾）。
import {
  CHECKPOINT_JOURNAL_MAX_BYTES,
  CHECKPOINT_JOURNAL_MAX_TASKS,
  capacityViewOf,
  checkpointStamp,
  checkpointUnreadRef,
  currentUnreadMessages,
  listCheckpoints,
  maintainCheckpointDir,
  readTaskJournalTail,
  writeCheckpoint,
  type CapacityView,
  type CheckpointOwnership,
  type CheckpointWriteResult,
} from "../core/checkpoint.js";
import { checkLinkContainment, checkpointFile } from "../core/paths.js";
import { capacityCacheFile, judgeCapacity, sampleCapacityWithoutCache } from "../core/capacity.js";
import { stallThresholdMs } from "../core/stall.js";
import {
  DEFAULT_TEAM_ID,
  MAX_LEAD_HISTORY,
  OPEN_TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  memberIdentity,
  memberState,
  sanitizeDuty,
} from "../core/types.js";
import { applyLivenessTransition, freshEvidence, PROVISION_FLATTEN_FRESH_MS, sessionRecordPid, sessionTurnInProgress } from "../core/liveness.js";
import type { LeadHistoryEntry, MemberState, StopNoticeRecord, TeamMember, TeamMessage, TeamState } from "../core/types.js";
import { deadlockedDependents, revokeAttempt } from "../core/graph.js";
import { cascadeDependencyDeadlockLocked, staleThresholdMsFromEnv } from "./task-edges.js";
import { errorResult, invalidParamsError, mapToolError, okResult, ToolError, type ToolResult } from "./protocol.js";
import { identityStore, type BoundIdentity } from "./identity.js";
import { requireCurrentMember, requireCurrentMemberRead } from "./member-binding.js";
import type { ToolDeps } from "./core.js";
import { readWorktreeFacts, worktreeWorkspace } from "../core/worktree.js";

const TEAM_ID = DEFAULT_TEAM_ID;

/** createMemberToolCore 的最小依赖形状（与 tools.ts ToolDeps 结构一致；测试可直接构造）。 */
export interface ToolDepsLike {
  stateRoot: string;
  workspace: string;
  env: NodeJS.ProcessEnv;
}

// ---------------------------------------------------------------------------
// R1 唤醒门控（§5.1 E-c / §6.3）
// ---------------------------------------------------------------------------

/** R1 唤醒门控（§5.1 E-c / §6.3）：供给中、失败或已移除的成员只入箱，不触发唤醒。 */
export function blocksWake(provisionState: MemberState): boolean {
  return provisionState === "provisioning" || provisionState === "failed" || provisionState === "removed";
}

// ---------------------------------------------------------------------------
// zod 入参 schema（§1.2 T8）
// ---------------------------------------------------------------------------

/** action=idle 的 idleReason 取值约定（§5.3，对齐 11-cc逆向 §3c-4 idle_notification）。 */
export const IDLE_REASONS = ["no-claimable-task", "inbox-empty", "blocked-only"] as const;

export const TeamShape = {
  action: z.enum(["init", "transfer", "release", "member-add", "member-stop", "idle", "cancel", "unblock", "checkpoint", "compact"]).describe("要执行的团队动作：建队/移交/释放/建员/停员/报空闲/取消或解除任务/落检查点/压缩成员上下文"),
  takeover: z.boolean().optional().describe("仅 action=init：接管现任 lead（用户明确指令时；R-1/F-4）"),
  to: z.string().min(1).optional().describe("action=transfer：移交目标"),
  name: z.string().min(1).optional().describe("action=member-add/member-stop/compact：成员名；compact 在锁内按 key+sessionId 复验原对象，同名换会话返回 compact_target_changed，不压新行"),
  model: z.string().optional().describe("action=member-add：模型 id（缺省用 member_model 配置，再缺省用枚举首个；显式指定但枚举里不存在 → 显式报错并列可用 modelId，不静默取首个）"),
  reasoningLevel: z.string().optional().describe("action=member-add：推理档位"),
  note: z.string().optional().describe("action=member-add：备注（仅审计）；action=checkpoint：写进检查点第 7 章的一句话；action=compact：传给宿主的压缩说明（摘要保留重点），缺省用内置默认句"),
  contextChars: z.number().int().positive().optional().describe("action=member-add：该成员上下文字符数声明（预算刻度，R-18；缺省 XC_CONTEXT_CHARS/200k）"),
  reason: z.string().optional().describe("action=transfer/member-stop：原因（入审计）"),
  // v0.10.0（组 D / G-25）：供给时一并声明该成员的职能（与 xc_identify 的 duty 同字段
  // 同口径：一句话、≤120 字符、控制字符清洗；缺省=不声明，重供给时保留既有声明）。
  duty: z.string().max(2000).optional().describe(
    "action=member-add：该成员的职能声明（一句话说明它负责什么；最长 120 字符，控制字符清掉；缺省=不声明/保留既有声明。写入 team.json 成员行，xc_overview 与 handoff 花名册可见）",
  ),
  // v0.10.1（G-26）：压缩退出开关与无检查点强压。
  compact: z.boolean().optional().describe(
    "action=member-add：该成员是否允许主控压缩其上下文（xc_team compact 的退出开关；缺省 true=允许，false=退出——lead 对它发起 compact 恒拒 compact_opted_out。写入 team.json 成员行；旧成员行无该字段按允许处理）",
  ),
  force: z.boolean().optional().describe(
    "action=compact：无新检查点也强压（跳过 checkpoint_required 闸；默认说明前会加「该成员未落新检查点——」前缀。成员回合进行中/退出压缩等其余闸不因此放行；完成前换人只保留新行标记并向主控披露 objectChanged，不向新持有者通知或补醒）",
  ),
  taskId: z.string().min(1).optional().describe("action=cancel/unblock：任务 id"),
  summary: z.string().min(1).optional().describe("action=idle：空闲摘要（守则 v2 第 3 条）"),
  idleReason: z.enum(IDLE_REASONS).optional().describe("action=idle：缺省 no-claimable-task"),
  completedTaskId: z.string().optional().describe("action=idle：刚完成任务 id"),
  completedStatus: z.string().optional().describe("action=idle：刚完成任务状态"),
  failureReason: z.string().optional().describe("action=idle：失败原因"),
  result: z.string().optional().describe("action=idle：最终答案全文"),
  archive: z.boolean().optional().describe("action=member-stop：停止前先写留档（缺省 true，C4）"),
  unblockNote: z.string().optional().describe("action=unblock：解除说明（回投给认领者）"),
} as const;

// ---------------------------------------------------------------------------
// 纯函数（导出供单元测试；V15「上限逻辑为纯插件侧」）
// ---------------------------------------------------------------------------

/**
 * XC_MAX_MEMBERS 解析（V18 防御：非有限正整数的任何值取默认值 8）。
 */
export function maxMembersFromEnv(env: NodeJS.ProcessEnv, fallback = 8): number {
  const raw = env["XC_MAX_MEMBERS"];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 占名额的成员数（v0.5.3 A12 修复口径：**lead、failed、removed 均不计**）。
 */
export function countActiveMembers(team: TeamState): number {
  const lead = leadKeyOf(team);
  return team.members.filter((m) => {
    if (m.key === lead) return false;
    const state = memberState(m);
    return state !== "removed" && state !== "failed";
  }).length;
}

/**
 * 写入（新建/幂等重供给）后的占名额成员数（v0.5.3 A12 修复）。
 */
export function activeMembersAfterUpsert(team: TeamState, existing: TeamMember | undefined): number {
  const stateBefore = existing !== undefined ? memberState(existing) : undefined;
  return (
    countActiveMembers(team)
    + (stateBefore === undefined || stateBefore === "removed" || stateBefore === "failed" ? 1 : 0)
  );
}

/**
 * lead 判定（§6.1 step 1）：team.leadKey，未设置时 founder 视为 lead。
 *
 * v0.7 集成收口：实现已在 core/teamstate.ts 提供单一事实源（core 侧审批门/台账清扫
 * 需要它而 core 不能 import mcp）；本文件改为转出同一实现，删除逐字节重复的第二份
 * （防未来两处漂移）。既有 `from "./tools-team.js"` 的导入方不受影响。
 */
export { leadKeyOf };

/**
 * 同名重调的分流（§6.4/§6.1）。
 *
 * v0.7.1（故障注-1 修复）：停滞口径改走 core 的 `provisionStaleAfterMs`
 * 单一事实源（与 provisioning deadline 清扫同值：超时 + 60s 宽限）。
 */
export function resolveReprovision(
  existing: TeamMember | undefined,
  now: number,
  bootstrapTimeoutMs: number,
): { kind: "fresh" | "auto" | "ready" | "in-progress" } {
  if (existing === undefined) return { kind: "fresh" };
  const state = memberState(existing);
  if (state === "ready") return { kind: "ready" };
  if (state === "removed") return { kind: "fresh" };
  if (state === "failed") return { kind: "auto" };
  const staleAfterMs = provisionStaleAfterMs(bootstrapTimeoutMs);
  const startedAt = existing.provisionedAt ?? existing.joinedAt;
  return now - startedAt > staleAfterMs ? { kind: "auto" } : { kind: "in-progress" };
}

/**
 * v0.5（R-15-4 系统通知可控字段纪律 / P9）：lead-transfer 的 reason 进帧/史前清洗。
 */
export function sanitizeLeadReason(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  const cleaned = reason.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 500);
  return cleaned === "" ? undefined : cleaned;
}

/** leadHistory 追加 + ≤32 条 FIFO 截尾（R-6）。 */
export function pushLeadHistory(
  team: { leadHistory?: LeadHistoryEntry[] },
  entry: LeadHistoryEntry,
): void {
  team.leadHistory = [...(team.leadHistory ?? []), entry].slice(-MAX_LEAD_HISTORY);
}

// ---------------------------------------------------------------------------
// 渲染（人可读一行摘要；机器负载在 okResult 第二块）
// ---------------------------------------------------------------------------

export function renderTeamInit(teamId: string, leadKey: string, alreadyLead: boolean): string {
  const head = alreadyLead ? `Already the lead of team "${teamId}".` : `Team "${teamId}" lead set.`;
  return `${head} lead=${leadKey}.`;
}

/**
 * v0.9.4（A3）：通知类回执的投递结果措辞——wake 成功才可写「已发起唤醒」（且仍非送达
 * 确认）；mailbox 降级（wake-skipped：分层闸/在途 nonce/成员状态/容量闸/spawn 失败）
 * 只写「已落邮箱、本次未唤醒」。旧文案统一写 "delivered to X via mailbox"——"delivered"
 * 会被读成「已送达」，A3 判据（wake-skipped 场景禁出现已送达/已消费）据此收口。
 *
 * v0.9.6（V095-14）：wake 态增**启动两态**参数——`startConfirmed:false`（已发起但
 * 未见启动证据）不再与确认态混写同一句。缺省（undefined）保持 v0.9.4 措辞（旧调用方
 * 零行为变化）；与 render.ts 的同名函数措辞逐字一致（两处组装链由定向测试对拍锁定）。
 *
 * v0.10.11：增可选第三参 `wake`（WakeReceiptState）——已见失败证据时输出失败措辞，
 * 优先于「已发起唤醒」。
 */
export function renderDeliveryOutcome(
  delivered: "wake" | "mailbox",
  startConfirmed?: boolean,
  wake?: WakeReceiptState,
): string {
  if (delivered === "wake") {
    const failure = wakeReceiptFailurePhrase(wake);
    if (failure !== undefined) return failure;
    return startConfirmed === false
      ? "已发起唤醒但未见启动证据（wake，非送达确认）"
      : "已发起唤醒（wake，非送达确认）";
  }
  return "已落邮箱、本次未唤醒（投递时刻的状态，pull 兜底）";
}

export function renderIdle(from: string, to: string, delivered: "wake" | "mailbox", startConfirmed?: boolean, wake?: WakeReceiptState): string {
  return `Idle notification from ${from} to ${to}: ${renderDeliveryOutcome(delivered, startConfirmed, wake)}.`;
}

export function renderCancel(
  taskId: string,
  cancelledBy: string,
  receiptTo: string,
  delivered: "wake" | "mailbox",
  startConfirmed?: boolean,
  wake?: WakeReceiptState,
): string {
  return `Task ${taskId} cancelled by ${cancelledBy}; receipt sent to ${receiptTo}（${renderDeliveryOutcome(delivered, startConfirmed, wake)}）.`;
}

export function renderLeadTransfer(
  from: string,
  to: string,
  delivered: "wake" | "mailbox",
  startConfirmed?: boolean,
  warnings: readonly string[] = [],
  wake?: WakeReceiptState,
): string {
  const warningText = warnings.length > 0 ? ` Warnings: ${warnings.join('; ')}.` : '';
  return `Lead role transferred from ${from} to ${to}. This is a metadata role: no tasks, mailboxes or registrations moved (new lead notice: ${renderDeliveryOutcome(delivered, startConfirmed, wake)}).${warningText}`;
}

export function renderLeadRelease(released: boolean, teamId: string): string {
  return released
    ? `Lead role released. Team "${teamId}" is back to founder-fallback (no explicit lead); collaboration is unaffected.`
    : `No explicit lead to release (founder-fallback state).`;
}

// ---------------------------------------------------------------------------
// 工具核心（SDK 无关；原 lead-tools.ts / member-tools.ts 平移）
// ---------------------------------------------------------------------------

/** core 层统一入口：LockBusyError → {error:"busy"}，其余经 protocol.mapToolError。 */
async function runTeamTool(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof LockBusyError) return errorResult(err.toStructured());
    return mapToolError(err);
  }
}

/** v0.10.10-05-D：从原取消历史恢复回执种类、发送者与死锁上游。 */
function cancellationHistory(task: TeamState["tasks"][number]): { kind: "manual" | "dependency-deadlock"; from: string; upstreamTaskId?: string; upstreamStatus?: "failed" | "cancelled" } {
  const entry = [...task.history].reverse().find((item) => item.event === "cancelled" || item.event === "dependency-deadlock");
  if (entry?.event === "dependency-deadlock") {
    const upstream = /upstream task (\S+) (failed|cancelled)/.exec(task.error ?? "");
    return {
      kind: "dependency-deadlock", from: "engine",
      ...(upstream ? { upstreamTaskId: upstream[1], upstreamStatus: upstream[2] as "failed" | "cancelled" } : {}),
    };
  }
  return { kind: "manual", from: entry?.by ?? task.assignee ?? "engine" };
}

/** 按原取消历史重建回执；不新增任务状态或消息类别。 */
function cancellationReceiptText(task: TeamState["tasks"][number], teamId: string, from: string): string {
  return JSON.stringify({
    type: "task-receipt",
    teamId,
    taskId: task.id,
    attemptId: task.attemptId ?? "",
    status: "cancelled",
    result: task.result,
    error: task.error,
    evidence: task.evidence,
    cancelledBy: from,
  });
}

function hasCancellationReceipt(mailbox: TeamMessage[], task: TeamState["tasks"][number], from: string): boolean {
  return mailbox.some((message) => {
    if (message.from !== from || message.to !== task.createdBy) return false;
    try {
      const frame = JSON.parse(message.content) as Record<string, unknown>;
      return frame["type"] === "task-receipt" && frame["taskId"] === task.id
        && frame["status"] === "cancelled" && frame["attemptId"] === (task.attemptId ?? "");
    } catch {
      return false;
    }
  });
}

/** v0.10.10-05：通知与补发失败审计，与 03 接管同形；补发路径没有改板。 */
async function logNoticeDeliveryFailed(stateRoot: string, payload: Record<string, unknown>, error: unknown): Promise<void> {
  await logEngineEvent(stateRoot, {
    event: "notice-delivery-failed", teamId: payload["teamId"] ?? TEAM_ID,
    action: payload["action"], missingNotice: payload["missingNotice"],
    ...(typeof payload["taskId"] === "string" ? { taskId: payload["taskId"] } : {}),
    ...(Array.isArray(payload["cascadeIncomplete"]) ? { cascadeIncomplete: payload["cascadeIncomplete"] } : {}),
    ...(Array.isArray(payload["cascadeCommitted"]) ? { cascadeCommitted: payload["cascadeCommitted"] } : {}),
    ...(typeof payload["to"] === "string" ? { to: payload["to"] } : {}),
    error: String(error instanceof Error ? error.message : error),
  });
}

/**
 * 快照刷新（观测面，best-effort，§7.3.1）。
 */
async function refreshSnapshotBestEffort(stateRoot: string, teamId: string): Promise<void> {
  try {
    const { refreshSnapshot } = await import("../core/snapshot.js");
    await refreshSnapshot(stateRoot, teamId);
  } catch {
    /* 观测面失败静默降级（§7.3.1 快照纪律） */
  }
}

function truncate(text: string, budget = 400): string {
  return text.length <= budget ? text : `${text.slice(0, Math.max(0, budget - 1))}…`;
}

/** 供给期间的规格（Phase 1 锁内产出 → Phase 2/3/4 锁外消费）。 */
interface MemberAddPlan {
  key: string;
  mode: "fresh" | "auto";
  /** v0.7.1（故障注-1）：本次 Phase 1 清扫（超期 provisioning → failed）的成员键。 */
  swept: string[];
  /**
   * v0.10.2（联调 S3 修正）：Phase 1 捕获的**旧绑定 sid**（供给开始前 names.json 对该
   * 花名的指认；空串/缺失 = 没有旧化身）。必须在 Phase 1 读：Phase 2 欢迎回合里新成员
   * 自注册（`mcp/identity.ts` bindName）已把 names.json 改绑成**新 sid**，Phase 3 再读
   * 绑定只能拿到新 sid——旧 sid 翻平块的进入条件（旧 sid ≠ 新 sid）会恒假而被整个跳过
   * （真实联调 S3 实证：旧残留孤立成孤儿 running）。sid 复用在真实宿主不可达
   * （probeSession 恒假），重供给恒换新 sid，翻平的生产落点就是这条旧记录。
   */
  prevSid?: string;
  /** v0.10.3: snapshot of old liveness timestamp; undefined is meaningful. */
  prevLivenessTs?: number;
  attemptId: string;
  startedAt: number;
  deadline: number;
  creatorKey: string;
  teamId: string;
  alreadyProvisioning?: boolean;
}

function provisioningResult(plan: MemberAddPlan, alreadyProvisioning = false): ToolResult {
  return okResult(
    `Member "${plan.key}" is provisioning in the background; terminal state will appear in ` +
      `xc_overview({view:"team"}) and the creator's mailbox.`,
    {
      name: plan.key,
      state: "provisioning",
      startedAt: plan.startedAt,
      deadline: plan.deadline,
      resultLocation: 'xc_overview({view:"team"}) member row and creator mailbox',
      ...(alreadyProvisioning ? { alreadyProvisioning: true } : {}),
    },
  );
}

async function freshFlattenEvidence(
  stateRoot: string,
  sessionId: string,
  record: { lastEventTs?: number },
  now: number,
): Promise<"witness" | "lastEventTs" | "both" | "unreadable" | undefined> {
  let witness: Awaited<ReturnType<typeof readSessionWitness>>;
  try {
    witness = await readSessionWitness(stateRoot, sessionId);
  } catch {
    // F2：witness IO 失败只否决「翻平」这一局部动作，不能把整个供给判成 failed。
    return "unreadable";
  }
  const witnessFresh = freshEvidence([witness?.ts], now, PROVISION_FLATTEN_FRESH_MS);
  const eventFresh = freshEvidence([record.lastEventTs], now, PROVISION_FLATTEN_FRESH_MS);
  if (witnessFresh && eventFresh) return "both";
  if (witnessFresh) return "witness";
  if (eventFresh) return "lastEventTs";
  return undefined;
}

async function provisionReceipt(
  deps: ToolDeps,
  plan: MemberAddPlan,
  state: "ready" | "failed",
  detail: { sessionId?: string; error?: string },
): Promise<void> {
  const at = Date.now();
  const message = createMessage("engine", plan.creatorKey, JSON.stringify({
    type: "member-provision-receipt",
    teamId: plan.teamId,
    name: plan.key,
    state,
    at,
    ...detail,
  }));
  try {
    await appendMailbox(deps.stateRoot, plan.teamId, plan.creatorKey, message, { waitMs: LOCK_WAIT_MS });
  } catch (error) {
    await logEngineEvent(deps.stateRoot, {
      event: 'mailbox-notice-append-failed', teamId: plan.teamId,
      to: plan.creatorKey, kind: 'provision-receipt', error: String(error instanceof Error ? error.message : error),
    });
    throw error;
  }
}

async function reportReceiptFailure(
  deps: ToolDeps,
  plan: MemberAddPlan,
  state: "ready" | "failed",
  error: unknown,
): Promise<void> {
  await logEngineEvent(deps.stateRoot, {
    event: "member-provision-receipt-failed",
    teamId: plan.teamId,
    name: plan.key,
    state,
    error: error instanceof Error ? error.message : String(error),
  });
}

/** F7：superseded 只在锁外审计一次；被取代不是失败，不投创建者回执。 */
async function notifySuperseded(
  deps: ToolDeps,
  plan: MemberAddPlan,
  currentAttemptId: string | null,
  sessionId?: string,
): Promise<void> {
  await logEngineEvent(deps.stateRoot, {
    event: "member-add-superseded", teamId: plan.teamId, name: plan.key,
    attemptId: plan.attemptId, currentAttemptId, sessionId: sessionId ?? null,
  });
}

/** F13：Node setTimeout 上限约 2^31-1ms；超大软预算必须分段，不能 1ms 提前返回。 */
export async function raceWithSoftBudget<T>(
  promise: Promise<T>,
  enteredAt: number,
  budgetMs: number,
): Promise<T | undefined> {
  const deadline = enteredAt + budgetMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        promise,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), Math.min(remaining, 2_147_483_647));
        }),
      ]);
      if (outcome !== undefined) return outcome;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

async function memberAdd(deps: ToolDeps, args: { name: string; model?: string; reasoningLevel?: string; note?: string; contextChars?: number; duty?: string; compact?: boolean }, me: BoundIdentity, connectionKey: string): Promise<ToolResult> {
  const { stateRoot, workspace, env } = deps;
  // v0.10.0（组 D / G-25）：职能声明清洗（与 xc_identify 同一纯函数；控制字符清掉、
  // ≤120 字符；声明为空 = 不声明）。锁外快洗，零副作用。
  const duty = sanitizeDuty(args.duty);
  // v0.6.1（红队四番战 安全对-2/安全对-5 修复）：与 xc_identify 同一道花名闸
  // （validateMemberName：严格文法 + 保留名两轴一致）。此前这里只 sanitizeKey +
  // RESERVED_MEMBER_KEYS，全角/同形等碰撞写法可入册（"Ａｌｉｃｅ" → 键 alice，
  // 抢占/覆盖他人花名）。锁外快拒，零副作用。
  const nameCheck = validateMemberName(args.name);
  if (!nameCheck.ok) {
    throw new ToolError(
      { error: nameCheck.error, name: nameCheck.name, message: nameCheck.message },
      nameCheck.message,
    );
  }
  const key = nameCheck.key;
  const maxMembers = maxMembersFromEnv(env);
  const bootstrapTimeoutMs = bootstrapTimeoutFromEnv(env);
  const softBudgetMs = memberAddSoftBudgetFromEnv(env);
  const enteredAt = Date.now();

  // ---- Phase 1（团队锁内）：lead 校验 + 名额 + 写 provisioning 记录（§6.1 step 1-4）----
  // v0.7.1（故障注-1 修复）：provisioning 超时的落盘 deadline 与锁内清扫。
  const preparePlan = (waitMs?: number): Promise<MemberAddPlan> => withTeamLock(stateRoot, me.teamId, async (): Promise<MemberAddPlan> => {
    const now = Date.now();
    const team = await readTeam(stateRoot, me.teamId);
    if (team === undefined) {
      throw new ToolError({
        error: "not_lead",
        agentKey: me.agentKey,
        message: 'no team on disk; register first (xc_identify) or run xc_team init to become lead',
      });
    }
    await requireCurrentMember(stateRoot, team, me, connectionKey, "team-axis");
    if (leadKeyOf(team) !== me.agentKey) {
      throw new ToolError({
        error: "not_lead",
        agentKey: me.agentKey,
        leadKey: leadKeyOf(team),
        message: `only the team lead ("${leadKeyOf(team)}") can add members`,
      });
    }
    // 锁内清扫：lead server 曾中途死亡（或欢迎回合从未完成）的 provisioning
    // 记录超期置 failed——释放名额并留下审计/回执，不再无限期卡死占位。
    const swept = sweepStaleProvisioningLocked(team, now, provisionStaleAfterMs(bootstrapTimeoutMs));
    const existing = team.members.find((m) => m.key === key);
    const reprovision = resolveReprovision(existing, now, bootstrapTimeoutMs);
    if (reprovision.kind === "ready") {
      throw invalidParamsError(
        `member name "${key}" has already been used in team "${team.teamId}" (dsh tools.js:1210-1212 同语义)`,
      );
    }
    if (reprovision.kind === "in-progress") {
      await writeTeam(stateRoot, team); // persist any stale sweep performed above
      return {
        key,
        mode: "fresh",
        swept: swept.map((s) => s.key),
        attemptId: existing!.provisionAttemptId ?? "",
        startedAt: existing!.provisionedAt ?? existing!.joinedAt,
        deadline: existing!.provisionDeadlineAt ?? (existing!.provisionedAt ?? existing!.joinedAt) + provisionStaleAfterMs(bootstrapTimeoutMs),
        creatorKey: me.agentKey,
        teamId: me.teamId,
        alreadyProvisioning: true,
      };
    }
    const attemptId = randomUUID();
    const activeAfter = activeMembersAfterUpsert(team, existing);
    if (activeAfter > maxMembers) {
      // v0.7.1（规模压-B2）：报文自洽化。旧文案 `(max, active=activeAfter; lead/failed/removed 不计入)`
      // 把「本次写入后的名额数」报成 activeMembers——实际活成员只有 activeNow 个，读者
      // 按同句的「lead 不计入」反推只能得出「lead 被算进去了」的矛盾结论。
      // 现在两个数分开报：activeMembers = 当前活成员，activeAfterAdd = 本次写入后。
      const activeNow = countActiveMembers(team);
      throw new ToolError({
        error: "team_at_member_cap",
        teamId: team.teamId,
        maxMembers,
        activeMembers: activeNow,
        activeAfterAdd: activeAfter,
        name: key,
        message: `team "${team.teamId}" is at its member cap (max=${maxMembers}): adding "${key}" would make `
          + `${activeAfter} active members, over the cap (${activeNow} active now; lead/failed/removed 不计入) `
          + `(dsh tools.js:1214-1215 同语义)`,
      });
    }
    const record: TeamMember = existing !== undefined
      ? {
          ...existing,
          sessionId: "",
          role: "worker",
          state: "provisioning",
          identity: "engine",
          provisionedAt: now,
          // v0.7.1（故障注-1）：超时判据落盘——不依赖本进程存活（红队 fi1：
          // lead server 中途死亡时内存 deadline 随之蒸发，成员永久卡 provisioning）。
          provisionDeadlineAt: now + provisionStaleAfterMs(bootstrapTimeoutMs),
          provisionAttemptId: attemptId,
          lastSeen: now,
          error: undefined,
          stopReason: undefined,
          ...(args.contextChars !== undefined ? { contextChars: args.contextChars } : {}),
          // v0.10.0（组 D / G-25）：重供给时可（重）声明职能；未声明则 spread 保留
          // 既有 duty——「同键重新供给不丢」（G-25 设计建议 3）。
          ...(duty !== undefined ? { duty } : {}),
          // v0.10.1（G-26）：重供给时可（重）声明压缩退出开关；未声明则 spread 保留
          // 既有 compact（与 duty 同款「不丢」口径）。
          ...(args.compact !== undefined ? { compact: args.compact } : {}),
          // v0.10.1（评审 F1）：瞬态「压缩进行中」标记**绝不随重供给存活**——布尔标记
          // 时代它无时间戳/无清扫/无超时失效，旧 lead MCP server 崩溃即永久残留，且
          // `...existing` spread 会把残留带进新供给行（同键重供给正是 removed/failed
          // 成员的唯一常规恢复路径），成员从此只入箱不唤醒。显式复位：JSON 落盘时
          // undefined 键不出现，新供给行干净（旧键按未知字段自然丢弃，无兼容分支——
          // 该形态从未随发布版本落盘）。陈旧残留的另两层兜底：compact 工具面置位时
          // 的锁内清扫 + 唤醒路径对超窗标记 fail-open（wake.ts）。
          compactInProgressAt: undefined,
          compactOperationId: undefined,
        }
      : {
          key,
          sessionId: "",
          role: "worker",
          state: "provisioning",
          identity: "engine",
          provisionedAt: now,
          provisionDeadlineAt: now + provisionStaleAfterMs(bootstrapTimeoutMs),
          provisionAttemptId: attemptId,
          joinedAt: now,
          lastSeen: now,
          ...(args.contextChars === undefined ? {} : { contextChars: args.contextChars }),
          ...(duty === undefined ? {} : { duty }),
          ...(args.compact === undefined ? {} : { compact: args.compact }),
        };
    if (existing === undefined) team.members.push(record);
    else team.members[team.members.indexOf(existing)] = record;
    // 隐式成为 lead（§3.1）：leadKey 未设置时，本次建员动作把 founder 材料化成 leadKey。
    if (team.leadKey === undefined) team.leadKey = me.agentKey;
    await writeTeam(stateRoot, team);
    // v0.10.2（联调 S3 修正）：**旧绑定 sid 必须在供给开始前捕获**。读 names.json 绑定
    // （name → sid 的权威指认，provision.ts 的 sid 复用判据同源；成员行的 sessionId 在
    // 上方已被清成 ""，且 Phase 2 欢迎回合的自注册会把绑定改绑成新 sid——之后任何时点
    // 都读不到旧 sid）。锁内纯读，零副作用。
    const prevBinding = (await readNames(stateRoot))[key];
    const prevRecord = prevBinding?.sessionId ? await readSession(stateRoot, prevBinding.sessionId) : undefined;
    return {
      key,
      attemptId,
      startedAt: now,
      deadline: record.provisionDeadlineAt!,
      creatorKey: me.agentKey,
      teamId: me.teamId,
      ...(prevRecord !== undefined ? { prevLivenessTs: prevRecord.livenessTs } : {}),
      mode: reprovision.kind === "auto" ? "auto" : "fresh",
      // 本次调用把哪个（些）卡的 provisioning 记录清扫成了 failed（回执披露用）。
      swept: swept.map((s) => s.key),
      ...(prevBinding !== undefined && prevBinding.sessionId.trim() !== ""
        ? { prevSid: prevBinding.sessionId }
        : {}),
    };
  }, waitMs === undefined ? {} : { waitMs });

  const runBackground = async (plan: MemberAddPlan): Promise<ToolResult> => {
  let terminal: "ready" | "failed" | "superseded" | undefined;
  let supersededNotified = false;
  const completeSuperseded = async (currentAttemptId: string | null, sessionId?: string): Promise<void> => {
    if (supersededNotified) return;
    supersededNotified = true;
    terminal = "superseded";
    await notifySuperseded(deps, plan, currentAttemptId, sessionId);
  };
  try {
    await logEngineEvent(stateRoot, {
      event: "member-add-started", teamId: me.teamId, name: plan.key, mode: plan.mode,
      note: args.note, by: me.agentKey,
    });
    // F11：同名重调的 in-progress 早退也必须在返回前完成本轮 stale 清扫审计。
    for (const sweptKey of plan.swept) {
      await logEngineEvent(stateRoot, {
        event: "member-provision-timeout", teamId: me.teamId, name: sweptKey, by: me.agentKey,
        via: "member-add",
      });
    }
    const result = await provisionMember(deps, {
      key: plan.key,
      mode: plan.mode,
      attemptId: plan.attemptId,
      ...(args.model === undefined ? {} : { model: args.model }),
      ...(args.reasoningLevel === undefined ? {} : { reasoningLevel: args.reasoningLevel }),
    });

    // ---- Phase 3（registry→team 锁序）：收尾（§6.1 step 6）----
    let supersededBy: string | null | undefined;
    const completed = await withRegistryThenTeamLocks(stateRoot, me.teamId, async () => {
      // F9：freshness 必须用锁内当前时间；排队期间到达的新心跳不是未来值。
      const readyAt = Date.now();
      const currentTeam = await readTeam(stateRoot, me.teamId);
      const current = currentTeam?.members.find((m) => m.key === plan.key);
      if (current?.state !== "provisioning" || current.provisionAttemptId !== plan.attemptId) {
        supersededBy = current?.provisionAttemptId ?? null;
        return false;
      }
      // v0.10.2（联调 S3 修复）：**旧绑定 sid 的残留翻平**——真实宿主里 sid 复用不可达
      // （provision.ts:452 的 probeSession 是一次 session/messages，只认本 app-server
      // 实例已激活的会话；每次供给起全新瞬态 keeper，probe 恒假 → 恒走 session/create
      // 新 sid），重供给因此**恒换新 sid**：上面「新 sid 的 prebound 翻平」在生产里是
      // no-op（新记录不存在或已被 bootstrap 的 Stop 钩子写成 idle），旧化身的活性残留
      // 记录被孤立成孤儿 running（无 pid 的归 60min stale 清扫、活 pid 的等到 pid 消亡）。
      // 契约①-B 的「残留不跨化身延续」在生产路径上的落点必须是**旧 sid 的那条记录**。
      // 旧 sid 取自 **Phase 1 的捕获**（plan.prevSid）——Phase 2 欢迎回合里新成员自注册
      // （mcp/identity.ts bindName）已把 names.json 改绑成新 sid，此处再读绑定只能拿到
      // 新 sid、翻平块会被整个跳过（真实联调 S3 实证的根因）。
      const prevSid = plan.prevSid;
      // 04/C1：换会话号的重供给在计算投产积压之前作废上一任的停机命令。
      if (prevSid !== result.sessionId) {
        try {
          const shutdownIds = (await readMailbox(stateRoot, me.teamId, plan.key))
            .filter((message) => {
              const frame = classifyFrame(message.content);
              return frame.kind === "frame" && frame.frameType === "shutdown-request";
            })
            .map((message) => message.id);
          if (shutdownIds.length > 0) {
            await mutateMailbox(stateRoot, me.teamId, plan.key, shutdownIds, (message) => ({
              ...message, discardedAt: message.discardedAt ?? readyAt,
            }));
            await logEngineEvent(stateRoot, {
              event: "member-provision-shutdown-invalidated", teamId: me.teamId,
              name: plan.key, previousSessionId: prevSid, sessionId: result.sessionId,
              messageIds: shutdownIds, reason: "superseded-holder-shutdown",
            });
          }
        } catch (error) {
          await logEngineEvent(stateRoot, {
            event: "member-provision-shutdown-invalidate-failed", teamId: me.teamId,
            name: plan.key, previousSessionId: prevSid, sessionId: result.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await bindName(stateRoot, plan.key, {
        sessionId: result.sessionId,
        role: "worker",
        registeredAt: readyAt,
        issuedBy: "engine",
      });
      // sessions/<sid>.json 代写（identity.ts wakeToken 路径同形态）；v0.5.3（a6）：
      // 代写保留钩子已写的锚定令牌（v0.6 起令牌仅作钩子延续用，不再构成闸）。
      // v0.9.4（A1）：**清掉旧 pid 证据**——重供给（auto 续用同 sid）时，记录里可能
      // 留着上一轮已亡宿主进程的 pid；不清则「running 自述 + 旧 pid 已亡」会让看门狗
      // 把刚供给好的成员误判 pid-dead（member-dead 误报）。新宿主进程的首个
      // SessionStart 会写入新 pid（供给代写本身没有宿主进程可记）。
      // v0.10.2（活性残留修复①后半）：**旧化身的活性残留不再跨化身延续**——53 排查
      // A 路 §4.4：本处旧实现 spread `preboundRest` 把旧记录的 `liveness/livenessTs/
      // lastEventTs` 原样带回，上一化身崩溃/被杀遗留的 running 残留会延续到新化身，
      // 继续顶死 compact 闸 5、派单忙闸、告警忙闸（member_busy 恒报）。现在经
      // applyLivenessTransition 翻平成 `idle`（时刻 = 本次供给时刻 readyAt：供给完成
      // 是真实的引擎事件，member-added 审计同一时刻落账；idle 语义 =「尚无回合在跑」，
      // 与 PID 清除的防误判方向一致）。选翻平 idle 而非删字段：下游缺省虽也读 idle
      // （types.ts coerce），但显式三字段保持「凡触过 registry 的记录都带活性三字段」
      // 的形状不变式，不依赖缺省路径；且 dead → idle 的判亡残留同样被覆盖。
      // 翻平有唯一例外（评审组5-c 存活豁免，见下方 prebound 处）：旧记录 pid 活着且
      // 自述活回合时不翻平——供给超时后的孤儿宿主可能是真回合，翻平即误伤。
      // 直写不走 markSessionIdle：Phase 3 已在 withRegistryThenTeamLocks 的 registry
      // 锁内，而 withRegistryLock = withProcessLock(同一 processKey) + 文件锁——同进程
      // 同键**重入是进程内 Promise 链互等、永久挂起**（内层排队等外层 gate，外层等内层
      // 返回），根本到不了文件锁的 waitMs，不是「等满 waitMs 后静默失败」（评审 F11 修正
      // 原注释的机制描述；锁内直写的决策本身不变）。本翻转不落迁移事件（member-added
      // 事件即本时刻的审计锚，撤销旧化身的 running 不构成一次可对账的回合终点）。
      // v0.10.2（评审组5-c）：**存活豁免**——旧记录自述一个忙闸看得见的活回合
      // （`sessionTurnInProgress`：running 且时刻可信）且其 pid 真判为活时**不翻平**
      // （活性三字段原样保留）。合法流程可达形态：failed→auto 重供给复用 sid 时，供给
      // 超时/杀不尽的孤儿宿主进程仍可能在旧 sid 上跑真回合（`provision.ts` finally 的
      // `keeper.kill()` 只杀瞬态 AppServerKeeper，杀不到它拉起的宿主进程）——此刻翻平
      // 会把真回合的 running 抹成 idle，忙闸误开至下一钩子事件（纯工具心跳形态最长约
      // 30s；方向保守、不丢单、可自愈，但契约①-B 未声明覆盖该形态，安全论证留有缺口）。
      // 与 stale 清扫同口径（pid 存活不猜）：pid 缺失或已亡 → 照常翻平（崩溃遗留 running
      // 与判亡遗留 dead 正是这两种形态，豁免只保护「进程活着且在自述回合中」）。
      // pid 仍按 A1 剥掉（新宿主首回合会写新 pid；保留旧 pid 会把刚供给好的成员误判
      // pid-dead）——豁免后留下的「running + 无 pid」花名册残留不再归 stale 清扫
      // （所有花名册成员一律豁免），由下一钩子事件自愈，不会永久顶死忙闸。
      const prebound = await readSession(stateRoot, result.sessionId);
      const { pid: _stalePid, ...preboundRest } = prebound ?? {};
      const orphanPid = sessionRecordPid(prebound);
      const orphanTurnLive = orphanPid !== undefined && pidAlive(orphanPid);
      const base = {
        ...preboundRest,
        sessionId: result.sessionId,
        cwd: workspace,
        startedAt: prebound?.startedAt ?? readyAt,
        lastSeen: readyAt,
        boundName: plan.key,
        regToken: prebound?.regToken ?? randomUUID(),
      };
      const freshEvidenceKind = await freshFlattenEvidence(stateRoot, result.sessionId, prebound ?? {}, readyAt);
      const written = (orphanTurnLive && sessionTurnInProgress(prebound, readyAt)) || freshEvidenceKind !== undefined
        ? base // 活回合在场：活性三字段原样保留（不翻平），其余字段照旧代写
        : applyLivenessTransition(base, "idle", readyAt).record;
      if (freshEvidenceKind !== undefined && freshEvidenceKind !== "unreadable") {
        await logEngineEvent(stateRoot, {
          event: "member-provision-flatten-skipped", sessionId: result.sessionId, name: plan.key,
          scope: "same-sid", reason: "fresh-evidence", evidence: freshEvidenceKind,
        });
      }
      await writeSession(stateRoot, written);
      // v0.10.2（联调 S3）：旧绑定 sid 的残留翻平——只在新旧 sid 不同（生产恒如此）时
      // 发生。判据与上面的存活豁免同款（pid 真判存活 ∧ 自述活回合 → 不翻：孤儿宿主可能
      // 在跑真回合）；已 idle 的旧记录不写（no-op 不制造无谓写盘）。只翻活性三字段，
      // 不动旧记录的 pid/其它字段（它已不在花名册上：带亡 pid 由 stale 清扫的 pid 判据
      // 收尾、带活 pid 按「pid 存活不扫」等其消亡——与清扫口径一致）。同样不落迁移事件
      // （member-added 即本时刻审计锚）。
      if (prevSid !== undefined && prevSid.trim() !== "" && prevSid !== result.sessionId) {
        const oldRecord = await readSession(stateRoot, prevSid);
        if (oldRecord !== undefined && oldRecord.liveness !== "idle") {
          if (oldRecord.livenessTs !== plan.prevLivenessTs) {
            await logEngineEvent(stateRoot, {
              event: "member-provision-flatten-skipped", sessionId: prevSid, name: plan.key,
              scope: "old-sid", reason: "liveness-changed",
              capturedLivenessTs: plan.prevLivenessTs ?? null, currentLivenessTs: oldRecord.livenessTs ?? null,
            });
          } else {
            const oldPid = sessionRecordPid(oldRecord);
            const oldTurnLive = oldPid !== undefined && pidAlive(oldPid);
            const evidence = await freshFlattenEvidence(stateRoot, prevSid, oldRecord, readyAt);
            if (evidence === "unreadable") {
              // F2：无法证明陈旧 → 本条旧 sid 不翻，供给继续。
            } else if (evidence !== undefined) {
              await logEngineEvent(stateRoot, {
                event: "member-provision-flatten-skipped", sessionId: prevSid, name: plan.key,
                scope: "old-sid", reason: "fresh-evidence", evidence,
              });
            } else if (!(oldTurnLive && sessionTurnInProgress(oldRecord, readyAt))) {
              await writeSession(stateRoot, applyLivenessTransition(oldRecord, "idle", readyAt).record);
            }
          }
        }
      }
      const team = await readTeam(stateRoot, me.teamId);
      if (team !== undefined) {
        const idx = team.members.findIndex((m) => m.key === plan.key);
        if (idx >= 0) {
          team.members[idx] = {
            ...team.members[idx]!,
            sessionId: result.sessionId,
            state: "ready",
            provisionedAt: readyAt,
            lastSeen: readyAt,
            error: undefined,
          };
        }
        await writeTeam(stateRoot, team);
        terminal = "ready";
      }
      return true;
    });
    if (completed === false) {
      await completeSuperseded(supersededBy ?? null, result.sessionId);
      return errorResult({ error: "member_provision_superseded", name: plan.key });
    }
    await logEngineEvent(stateRoot, {
      event: "member-added", teamId: me.teamId, name: plan.key, sessionId: result.sessionId,
      providerId: result.providerId, modelId: result.modelId, reasoningLevel: result.reasoningLevel,
      ...(result.reasoningFallback !== undefined ? { reasoningFallback: result.reasoningFallback } : {}),
      reprovisioned: result.reprovisioned, by: me.agentKey,
    });

    // ---- Phase 4（锁外）：投产边沿 E-e（§5.1/§6.1 step 7）----
    // v0.9.8（组 O D7/V097-21）：backlog 判据与全部观测面统一（未读 ∧ 未丢弃 ∧
    // isCurrentMail，core/checkpoint.ts currentUnreadMessages 单一真源）。旧实现
    // readUnreadMailbox 不过新鲜度裁决——陈旧信封会触发一次投产唤醒，且回执/票文
    // 报「邮箱有 N 条未读」而 panel/板面同刻报 0（V097-21 实测的同形矛盾：
    // 「同一邮箱两面未读数不一致」）。锁外重读 team.json 只为拿新鲜度判据
    // （读路径无锁纯读；读不到 → 空 backlog = 不唤醒，保守方向：不制造假回执）。
    let backlog: TeamMessage[] = [];
    let delivered: "wake" | "mailbox" | "skipped" = "skipped";
    let wakeNote: string | undefined;
    // v0.9.6（V095-14）：wake 态回执的结构化披露键（startConfirmed/wakeTiers/失败第三态）
    // ——旧实现只透传 delivered+note，payload 无启动面（grep 零命中，adv3-F1）。
    let wakeStartConfirmed: boolean | undefined;
    let wakeTiers: { spawnOk: "ok"; childAlive: "ok" | "no"; consumed: "pending" } | undefined;
    let wakeFailureSeen: boolean | undefined;
    let failureEvidence: string | undefined;
    try {
      const backlogTeam = await readTeam(stateRoot, me.teamId);
      backlog = backlogTeam === undefined
        ? []
        : currentUnreadMessages(backlogTeam, await readMailbox(stateRoot, me.teamId, plan.key));
    if (backlog.length > 0) {
      const sent = await attemptWake({
        stateRoot,
        teamId: me.teamId,
        toAgentKey: plan.key,
        toSessionId: result.sessionId,
        workspace,
        // v0.9.4（A5）：供给唤醒与派单唤醒同一套三级指标（wake-spawn-ok/child-alive/
        // consumed），scene=post-provision 供漏斗面区分「投产唤醒」与「派单唤醒」。
        reason: "post-provision",
        receiptIds: backlog.map((m) => m.id),
        // v0.9.4（A6）：票文不再预设「先 xc_read」——行动由唤醒 prompt 的结构段
        // （身份已自动绑定 / 任务票 taskId / 正文是否内嵌）按场景分流，这里只给
        //  backlog 事实与守则指针，避免两处指令互相矛盾。
        ticket:
          `成员供给完成：你的邮箱有 ${backlog.length} 条未读消息。` +
          "请按成员守则开工——按本 prompt 的行动行走：有任务票直接 xc_claim(taskId)，其余未读再 xc_read({scope:\"inbox\"}) 查收。",
        env,
      });
      delivered = sent.delivered;
      wakeNote = sent.note;
      wakeStartConfirmed = sent.startConfirmed;
      wakeTiers = sent.wakeTiers;
      wakeFailureSeen = sent.wakeFailureSeen;
      failureEvidence = sent.failureEvidence;
      await logEngineEvent(stateRoot, {
        event: "post-provision-wake", teamId: me.teamId, name: plan.key,
        backlog: backlog.length, delivered: sent.delivered,
        ...(sent.startConfirmed !== undefined ? { startConfirmed: sent.startConfirmed } : {}),
        ...(sent.wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
      });
    }
    } catch (error) {
      // F4：Phase 4 是 ready 后的投递增强；其 IO 失败不得把成员终态改判 failed。
      await logEngineEvent(stateRoot, {
        event: "post-provision-wake-failed", teamId: me.teamId, name: plan.key,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // v0.7.1（故障注-1）：本次供给接手了一个超期卡死的 provisioning 记录
    // （如 lead server 曾中途死亡）——回执如实披露，调用方知道旧尝试的结局。
    const recoveredFromTimeout = plan.swept.includes(plan.key);
    // v0.9.4（A3）：backlog 投递结果的文案分流——wake 成功才可写「已发起唤醒」；
    // 降级/未唤醒只写「已落邮箱、本次未唤醒」，禁出现已送达/已消费字样。
    // v0.9.6（V095-14）：wake 态文本追加启动两态（未见证据时不再只写「已发起」）。
    const backlogText = backlog.length > 0
      ? delivered === "wake"
        ? `; backlog ${backlog.length} message(s) → ${renderDeliveryOutcome("wake", wakeStartConfirmed, { startConfirmed: wakeStartConfirmed, wakeFailureSeen, failureEvidence })}`
        : `; backlog ${backlog.length} message(s) → mailbox（已落邮箱、本次未唤醒）`
      : "";
    try {
      await provisionReceipt(deps, plan, "ready", { sessionId: result.sessionId });
    } catch (error) {
      // F4：回执写失败只披露，不得回滚已落盘的 ready 终态。
      await reportReceiptFailure(deps, plan, "ready", error);
    }
    return okResult(
      `Member "${plan.key}" ready (session ${result.sessionId}, ` +
        `${result.providerId}/${result.modelId} reasoning ${result.reasoningLevel}` +
        `${result.reasoningFallback !== undefined ? `（降级自 ${result.reasoningFallback.from}，R2 审计 member-reasoning-fallback）` : ""}` +
        `${result.reprovisioned ? ", reprovisioned" : ""}` +
        `${recoveredFromTimeout ? ", previous provisioning attempt had timed out (swept to failed)" : ""})` +
        `${backlogText}.`,
      {
        name: plan.key,
        sessionId: result.sessionId,
        state: "ready",
        identity: "engine",
        // v0.10.0（组 D / G-25）：本次（重）声明的职能回显（缺省 = 未声明；
        // 未声明时既有 duty 仍在成员行里，重供给不丢）。
        ...(duty !== undefined ? { duty } : {}),
        // v0.10.1（G-26）：本次（重）声明的压缩退出开关回显（缺省 = 未声明，按允许）。
        ...(args.compact !== undefined ? { compact: args.compact } : {}),
        // v0.9.6（R2）：model 块与 reasoningFallback 都带**实际生效**档位（缺省配置
        // 首试即成功；降级路径如实披露 from→to，不再虚报所配档位）。
        model: { providerId: result.providerId, modelId: result.modelId, reasoningLevel: result.reasoningLevel },
        ...(result.reasoningFallback !== undefined ? { reasoningFallback: result.reasoningFallback } : {}),
        reprovisioned: result.reprovisioned,
        ...(recoveredFromTimeout ? { recovered: "provision-timeout" as const } : {}),
        welcomeResponse: truncate(result.welcomeResponse),
        ...(result.turnModelId === undefined ? {} : { turnModelId: result.turnModelId }),
        ...(result.turnProviderId === undefined ? {} : { turnProviderId: result.turnProviderId }),
        backlog: backlog.length,
        delivered,
        // v0.9.6（V095-14）：wake 态的启动确认/三级指标/失败第三态结构化键。
        ...(wakeStartConfirmed !== undefined ? { startConfirmed: wakeStartConfirmed } : {}),
        ...(wakeTiers !== undefined ? { wakeTiers } : {}),
        ...(wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
        ...(failureEvidence !== undefined ? { failureEvidence } : {}),
        ...(wakeNote === undefined ? {} : { note: wakeNote }),
      },
    );
  } catch (err) {
    const detail = err instanceof ProvisionError
      ? `${err.step}: ${err.message}`
      : String(err instanceof Error ? err.message : err);
    const failedSessionId = err instanceof Error && "sessionId" in err && typeof err.sessionId === "string"
      ? err.sessionId
      : undefined;
    if (terminal === "ready") {
      // F4：ready 已落盘后任何意外都不得再改判 failed。
      await logEngineEvent(stateRoot, {
        event: "member-provision-postprocess-failed", teamId: me.teamId, name: plan.key, error: detail,
      });
      return errorResult({ error: "member_provision_postprocess_failed", name: plan.key, state: "ready", detail: truncate(detail, 500) });
    }
    if (terminal === "superseded") {
      return errorResult({ error: "member_provision_superseded", name: plan.key });
    }
    if (err instanceof ProvisionSupersededError) {
      await completeSuperseded(err.currentAttemptId, err.sessionId);
      return errorResult({ error: "member_provision_superseded", name: plan.key });
    }

    let superseded = false;
    let currentAttemptId: string | null = null;
    let persisted = false;
    let cleanupError: unknown;
    try {
      await withTeamLock(stateRoot, me.teamId, async () => {
        const team = await readTeam(stateRoot, me.teamId);
        const current = team?.members.find((m) => m.key === plan.key);
        if (current?.state !== "provisioning" || current.provisionAttemptId !== plan.attemptId) {
          superseded = true;
          currentAttemptId = current?.provisionAttemptId ?? null;
          return;
        }
        const idx = team?.members.findIndex((m) => m.key === plan.key) ?? -1;
        if (team !== undefined && idx >= 0) {
          team.members[idx] = {
            ...team.members[idx]!,
            state: "failed",
            error: truncate(detail, 500),
            lastSeen: Date.now(),
          };
          await writeTeam(stateRoot, team);
          persisted = true;
          terminal = "failed";
        }
      });
    } catch (error) {
      cleanupError = error;
    }
    if (superseded) {
      await completeSuperseded(currentAttemptId, failedSessionId);
      return errorResult({ error: "member_provision_superseded", name: plan.key });
    }
    if (!persisted) {
      // F10：成员终态尚未落盘时不能投 failed 回执，否则邮箱与 overview 会裂态。
      const cleanupDetail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError ?? "member row missing");
      await logEngineEvent(stateRoot, {
        event: "member-add-cleanup-failed", teamId: me.teamId, name: plan.key,
        attemptId: plan.attemptId, error: detail, cleanupError: cleanupDetail,
      });
      return errorResult({
        error: "member_provision_cleanup_failed", name: plan.key, state: "provisioning",
        detail: truncate(detail, 500), cleanupError: truncate(cleanupDetail, 500),
      });
    }
    await logEngineEvent(stateRoot, {
      event: "member-add-failed", teamId: me.teamId, name: plan.key, error: detail, by: me.agentKey,
      ...(err instanceof ProvisionError && err.nonceRevocation !== undefined
        ? { nonceRevoked: err.nonceRevocation }
        : {}),
    });
    try {
      await provisionReceipt(deps, plan, "failed", { error: truncate(detail, 500) });
    } catch (receiptError) {
      await reportReceiptFailure(deps, plan, "failed", receiptError);
      return errorResult({
        error: "member_provision_receipt_failed", name: plan.key, state: "failed",
        detail: truncate(detail, 500),
        receiptError: receiptError instanceof Error ? receiptError.message : String(receiptError),
      });
    }
    return errorResult(new ToolError({
      error: "member_provision_failed",
      name: plan.key,
      detail: truncate(detail, 500),
      ...(err instanceof ProvisionError && err.nonceRevocation !== undefined
        ? { nonceRevoked: err.nonceRevocation }
        : {}),
      message:
        `member "${plan.key}" provisioning failed: ${detail} — ` +
        "roster state=failed; retry xc_team {action:\"member-add\"} with the same name (idempotent reprovision, §6.4)",
    }).payload);
  }
  };

  const auditSwept = async (plan: MemberAddPlan): Promise<void> => {
    for (const sweptKey of plan.swept) {
      await logEngineEvent(stateRoot, {
        event: "member-provision-timeout", teamId: me.teamId, name: sweptKey, by: me.agentKey,
        via: "member-add",
      });
    }
  };
  const finishPlan = async (plan: MemberAddPlan): Promise<ToolResult> => {
    if (plan.alreadyProvisioning === true) {
      // F11：in-progress 早退前，本轮 stale 清扫审计必须先完成。
      await auditSwept(plan);
      return provisioningResult(plan, true);
    }
    return runBackground(plan);
  };

  // F3：从入口计时，包含 Phase 1 同进程/跨进程锁等待与 started/timeout 审计。
  // 预算耗尽时返回既有 busy 形状，但同一个 proceeding promise 会在后台继续：先等本次
  // Phase 1，若文件锁等待耗尽则按默认锁预算重试，直到拿到计划并接管 Phase 2–4。
  const remaining = Math.max(1, softBudgetMs - (Date.now() - enteredAt));
  const initialPlan = preparePlan(remaining);
  let preparedPlan: MemberAddPlan | undefined;
  const proceeding = (async (): Promise<ToolResult> => {
    let plan: MemberAddPlan;
    try {
      plan = await initialPlan;
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      for (;;) {
        try {
          plan = await preparePlan();
          break;
        } catch (retryError) {
          if (!(retryError instanceof LockBusyError)) throw retryError;
        }
      }
    }
    preparedPlan = plan;
    return finishPlan(plan);
  })();
  const deadlineAt = enteredAt + softBudgetMs;
  void proceeding.catch(async (error) => {
    if (Date.now() < deadlineAt) return; // 预算内拒绝仍由调用方按原错误路径处理
    await logEngineEvent(stateRoot, {
      event: "member-add-failed", teamId: me.teamId, name: key,
      error: error instanceof Error ? error.message : String(error), by: me.agentKey,
      phase: "prepare",
    });
  });
  const outcome = await raceWithSoftBudget(proceeding, enteredAt, softBudgetMs);
  if (outcome !== undefined) return outcome;
  return preparedPlan === undefined
    ? errorResult({ error: "busy", lock: "team" })
    : provisioningResult(preparedPlan, preparedPlan.alreadyProvisioning === true);
}

interface MemberStopOutcome {
  key: string;
  stopReason: string | undefined;
  revoked: { taskId: string; title: string; previousStatus: string }[];
  /**
   * v0.9.9（V098-06）：连带回池的**未认领单**（pending ∧ assignee 空 ∧ to 命中该成员
   * 的派单）——与开放任务收回（revoked）是两族：前者从未被认领（attempt=0），后者是
   * 在途被收回。absent/空数组 = 无未认领单（旧行为逐字节保持）。
   */
  repooledUnclaimed: { taskId: string; title: string }[];
  fact: StopNoticeRecord;
  fresh: boolean;
  repaired: boolean;
  shutdownAppended: boolean;
  toSessionId: string;
  archive?: { dir: string; journalPath: string; metaPath: string; skippedJournals?: string[]; warnings?: string[] };
  archiveError?: string;
  /** v0.9.9（V098-06）：未认领单回池的尽力清理失败详情（停止本身照常完成；如实披露，不谎称已回池）。 */
  repoolError?: string;
}

/** C4（§3.4）：停止前留档——任务清单 + 未读索引 + 各任务 journal 聚合（best-effort）。
 *
 * v0.9.2（V092R-07 修复，P1）：任务 journal 读取装**链接逃逸闸**——与 xc_read journal /
 * 检查点 / evidence / refs 同一函数（core/paths.ts checkLinkContainment，锚点=**状态根**：
 * journal 是 .crosschat 内部文件，容状态根整体经 junction 搬迁，不过度遏制）。
 *
 * 缺口事实（adv2-r2-F1 实测复现）：本循环原先只靠 taskJournalPath 的段闸 + readFile，
 * 而 readFile **跟随**链接——预置 `<stateRoot>/tasks/<taskId>` junction 指向工作区外
 * 文件时，被停成员名下在途任务的 journal 可把 ≤8 MiB 任意文件全文读入并**持久化进
 * 留档 journal.md**（状态根内真实文件），再经已装闸的
 * `xc_read({scope:"journal", id:"archive:<name>"})` 放行（闸不挡根内真实文件）送进
 * 任一会话模型上下文——构成完整遏制突破链（fix-b §一宣称覆盖的 junction 形态漏掉的
 * 第 5 个读取入口）。闸先于 readFile：逃逸目标一个字节都不读；该任务 journal 缺席
 * 留档（与「无 journal」同一 degrade 口径，三节正文照常聚合、停止照常完成——任务
 * 不丢），且 taskId 记入 skippedJournals 如实披露（留档缺节不静默）。
 *
 * 体积闸（V092R-07 同入口同类缺口）：journal 是**整文件 readFile**，与
 * `xc_read({scope:"journal"})` 的 B4 闸（tools-read.ts:414 JOURNAL_MAX_BYTES=8 MiB）
 * 同口径——超限不读入内存、不写进留档 journal，记 warning 后照常完成停止。
 */
const JOURNAL_MAX_BYTES = 8 * 1024 * 1024;

async function archiveBeforeStop(deps: ToolDeps, key: string, sessionId: string, reason: string, now: number): Promise<MemberStopOutcome["archive"]> {
  const team = await readTeam(deps.stateRoot, TEAM_ID);
  const tasks = (team?.tasks ?? [])
    .filter((t) => t.assignee === key && OPEN_TASK_STATUSES.includes(t.status))
    .map((t) => ({ taskId: t.id, title: t.title, status: t.status }));
  // v0.9.8（组 O D7/V097-21）：留档未读索引与全部观测面同一判据（未读 ∧ 未丢弃 ∧
  // isCurrentMail）——旧实现 readUnreadMailbox 会把所有观测面都不计的陈旧件写进
  // 「未读索引」（同一邮箱两个数字的同形矛盾）。team 读失败 → 空索引（保守）。
  const unread = (team === undefined
    ? []
    : currentUnreadMessages(team, await readMailbox(deps.stateRoot, TEAM_ID, key))
  ).map((m) => ({
    msgId: m.id,
    from: m.from,
    ts: m.ts,
    preview: toolRequestObservationMask(m.content) ?? m.content.slice(0, 200),
  }));
  const taskJournals: Array<{ taskId: string; body: string }> = [];
  const skippedJournals: string[] = [];
  const warnings: string[] = [];
  for (const t of tasks) {
    const journalPath = taskJournalPath(deps.stateRoot, t.taskId);
    try {
      // V092R-07：链接逃逸闸先于 readFile——不读逃逸目标一个字节。
      const linkGate = await checkLinkContainment(deps.stateRoot, journalPath);
      if (linkGate.escaped) {
        skippedJournals.push(t.taskId);
        warnings.push(`journal 读入被跳过：链接逃逸工作区（task ${t.taskId} → ${linkGate.real}）`);
        continue;
      }
      // 体积闸先于 readFile（与 tools-read.ts JOURNAL_MAX_BYTES 同口径）。
      let sizeBytes: number;
      try {
        sizeBytes = (await stat(journalPath)).size;
      } catch {
        continue; // 无 journal 的任务照常留档（与既有 degrade 口径一致）
      }
      if (sizeBytes > JOURNAL_MAX_BYTES) {
        skippedJournals.push(t.taskId);
        warnings.push(`journal 读入被跳过：超过 ${JOURNAL_MAX_BYTES / 1048576} MiB 体积上限（task ${t.taskId}，${sizeBytes} bytes）`);
        continue;
      }
      taskJournals.push({ taskId: t.taskId, body: await readFile(journalPath, "utf8") });
    } catch {
      /* 无 journal 的任务照常留档（三节正文由 buildJournalSections 兜底） */
    }
  }
  const result = await writeArchive(deps.stateRoot, { name: key, sessionId }, {
    reason,
    tasks,
    unread,
    taskJournals,
    now,
  });
  return {
    dir: result.dir,
    journalPath: result.journalPath,
    metaPath: result.metaPath,
    ...(skippedJournals.length > 0 ? { skippedJournals } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * v0.9.2（V092R-08 修复，P1）：member-stop 的**授权/入参预检**——与锁内校验同一批
 * 判据、逐字一致的错误信封，但在任何副作用（留档落盘、member-archive-written 审计
 * 行）**之前**执行。
 *
 * 缺口事实（adv2-r2-F2 实测复现）：修复前 memberStop 先跑 archiveBeforeStop 并写
 * `member-archive-written` 引擎事件，之后才进 withTeamLock 才做 not_lead 闸——任意
 * 非 lead 成员一次调用即可把 `archive/<任意花名>/{journal.md,meta.json}` 写进团队
 * 共享状态根、为仍在册活成员制造「幻影留档」，审计行还把写入者记成该非 lead（被拒
 * 调用记成成功留档），违反 §10「失败=无副作用、可直接重试」；该写入路径同时是
 * V092R-07 逃逸链的入口。同类缺陷在 takeover 路径已于 v0.8.1（C6-BUG-1）修复——
 * tools-identify.ts:713-730 把校验前置到任何状态变更之前，member-stop 未同步应用。
 *
 * 锁内保留原校验为**权威**副本：预检与加锁之间队状态可变（TOCTOU），锁内闸兜底
 * （同机敌对进程换链属威胁模型明示边界，paths.ts:440-443 同口径不防）。
 */
function assertStopAuthorized(team: TeamState, me: BoundIdentity, key: string, allowCommittedRemoval = false): TeamMember {
  if (leadKeyOf(team) !== me.agentKey) {
    throw new ToolError({
      error: "not_lead",
      agentKey: me.agentKey,
      leadKey: leadKeyOf(team),
      message: `only the team lead ("${leadKeyOf(team)}") can stop members`,
    });
  }
  const member = team.members.find((m) => m.key === key);
  if (member === undefined) {
    throw invalidParamsError(`no member "${key}" in team "${team.teamId}"`);
  }
  if (memberState(member) === "removed" && !allowCommittedRemoval) {
    throw new ToolError({
      error: "member_removed",
      name: key,
      message: `member "${key}" is already removed`,
    });
  }
  if (memberState(member) === "provisioning") {
    throw invalidParamsError(
      `member "${key}" is provisioning right now; retry after it turns ready/failed`,
    );
  }
  return member;
}

function stopFactFor(team: TeamState, key: string, sessionId: string, leadKey: string): StopNoticeRecord | undefined {
  return team.stopNotices?.findLast((fact) => (
    fact.targetKey === key && fact.targetSessionId === sessionId && fact.leadKey === leadKey
  ));
}

/** Missing evidence is a confirmed committed stop, not a retryable member_removed error. */
function unavailableStopResult(team: TeamState, key: string, sessionId: string, leadKey: string): ToolResult {
  const formerLeadFact = team.stopNotices?.some((fact) => (
    fact.targetKey === key && fact.targetSessionId === sessionId && fact.leadKey !== leadKey
  )) === true;
  const message = formerLeadFact
    ? `Member "${key}" was already removed; its stop notices belong to the former lead, so the current lead will not resend them（停员通知属于前任 lead，当前 lead 不补发）。`
    : `Member "${key}" was already removed; stop-notice evidence is unavailable（证据不可用，可能被旧版本写者抹掉）; the committed stop cannot be confirmed or repaired.`;
  return okResult(
    message,
    { name: key, state: "removed", revokedTasks: [], repooledUnclaimed: [], noticeDelivery: "unknown", shutdownWake: "skipped" },
  );
}

/** First delivery has fresh ids and skips reads; repair keeps strict id-based deduplication. */
async function deliverStopNoticesLocked(stateRoot: string, teamId: string, fact: StopNoticeRecord, append: (notice: TeamMessage) => Promise<void>, firstDelivery: boolean): Promise<string[]> {
  const recipients = [...new Set(fact.notices.map((notice) => notice.to))];
  const delivered = new Map(recipients.map((recipient) => [recipient, new Set<string>()]));
  const factIdentity = {
    error: "notice_delivery_failed", committed: true, action: "member-stop",
    stopId: fact.stopId, targetKey: fact.targetKey, targetSessionId: fact.targetSessionId, leadKey: fact.leadKey,
  };
  if (!firstDelivery) {
    try {
      for (const recipient of recipients) {
        for (const message of await readMailboxStrict(stateRoot, teamId, recipient)) {
          if (delivered.get(recipient)?.has(message.id) === true) throw new Error(`duplicate message id in mailbox "${recipient}": ${message.id}`);
          delivered.get(recipient)?.add(message.id);
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new ToolError({
        ...factIdentity,
        deliveryUnknown: true,
        message: `成员 "${fact.targetKey}" 已停员，但收件箱读不出来，无法确认通知是否已在；修好邮箱后再执行 member-stop 补发。${detail}`,
      });
    }
  }
  try {
    const appendedIds: string[] = [];
    for (const notice of fact.notices) {
      if (delivered.get(notice.to)?.has(notice.id) === true) continue;
      await append(notice);
      delivered.get(notice.to)?.add(notice.id);
      appendedIds.push(notice.id);
    }
    return appendedIds;
  } catch (err) {
    const deliveredByRecipient = Object.fromEntries(recipients.map((recipient) => [
      recipient,
      fact.notices.filter((notice) => notice.to === recipient && delivered.get(recipient)?.has(notice.id) === true).map((notice) => notice.id),
    ]));
    const missingByRecipient = Object.fromEntries(recipients.map((recipient) => [
      recipient,
      fact.notices.filter((notice) => notice.to === recipient && delivered.get(recipient)?.has(notice.id) !== true).map((notice) => notice.id),
    ]));
    const detail = err instanceof Error ? err.message : String(err);
    throw new ToolError({
      ...factIdentity,
      delivered: deliveredByRecipient, missing: missingByRecipient,
      message: `成员 "${fact.targetKey}" 已停员，通知未全部送达；再次执行 member-stop 可按预分配消息号补发。${detail}`,
    });
  }
}

async function memberStop(deps: ToolDeps, args: { name: string; reason?: string; archive?: boolean }, me: BoundIdentity, connectionKey: string): Promise<ToolResult> {
  const { stateRoot, workspace, env } = deps;
  const key = sanitizeKey(args.name);
  if (key === "") throw invalidParamsError(`name ${JSON.stringify(args.name)} sanitizes to an empty key`);
  const now = Date.now();

  // Authorization still precedes archive/audit. A committed removal with matching
  // evidence is repairable; an older writer that dropped the evidence is unknown.
  const preflightTeam = await readTeam(stateRoot, me.teamId);
  if (preflightTeam === undefined) {
    throw new ToolError({ error: "no_team", message: "no team on disk yet" });
  }
  await requireCurrentMember(stateRoot, preflightTeam, me, connectionKey, "team-axis");
  const preflightMember = assertStopAuthorized(preflightTeam, me, key, true);
  const preflightFact = memberState(preflightMember) === "removed"
    ? stopFactFor(preflightTeam, key, preflightMember.sessionId, me.agentKey)
    : undefined;
  if (memberState(preflightMember) === "removed" && preflightFact === undefined) {
    return unavailableStopResult(preflightTeam, key, preflightMember.sessionId, me.agentKey);
  }

  let archiveOutcome: MemberStopOutcome["archive"];
  let archiveError: string | undefined;
  if (preflightFact === undefined && args.archive !== false) {
    try {
      archiveOutcome = await archiveBeforeStop(deps, key, "", args.reason ?? "", now);
      await logEngineEvent(stateRoot, {
        event: "member-archive-written", teamId: me.teamId, name: key, by: me.agentKey,
        ...(archiveOutcome?.warnings !== undefined && archiveOutcome.warnings.length > 0
          ? { skippedJournals: archiveOutcome.skippedJournals ?? [], warning: archiveOutcome.warnings.join("；") }
          : {}),
      });
    } catch (err) {
      archiveError = err instanceof Error ? err.message : String(err);
      await logEngineEvent(stateRoot, {
        event: "member-archive-failed", teamId: me.teamId, name: key, by: me.agentKey, error: archiveError,
      });
    }
  }

  let unavailable: ToolResult | undefined;
  const out = await withTeamLock(stateRoot, me.teamId, async (): Promise<MemberStopOutcome | undefined> => {
    const team = await readTeam(stateRoot, me.teamId);
    if (team === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
    await requireCurrentMember(stateRoot, team, me, connectionKey, "team-axis");
    const member = assertStopAuthorized(team, me, key, true);
    if (member.sessionId !== preflightMember.sessionId) {
      throw new ToolError({
        error: "stop_precondition_changed", name: key,
        message: `member "${key}" was rebound before the stop lock was acquired; retry for the current holder`,
      });
    }
    const priorFact = memberState(member) === "removed"
      ? stopFactFor(team, key, member.sessionId, me.agentKey)
      : undefined;
    if (memberState(member) === "removed") {
      if (priorFact === undefined) {
        unavailable = unavailableStopResult(team, key, member.sessionId, me.agentKey);
        return undefined;
      }
      const appendedIds = await deliverStopNoticesLocked(stateRoot, me.teamId, priorFact, async (notice) => { await appendMailboxLocked(stateRoot, me.teamId, notice.to, notice); }, false);
      return {
        key, stopReason: priorFact.reason, revoked: [], repooledUnclaimed: [], fact: priorFact,
        fresh: false, repaired: appendedIds.length > 0,
        shutdownAppended: appendedIds.includes(priorFact.shutdownMessageId),
        toSessionId: member.sessionId,
      };
    }

    const revoked: { taskId: string; title: string; previousStatus: string }[] = [];
    const revokedReceipts: TeamMessage[] = [];
    for (const task of memberOpenTasks(team.tasks, key)) {
      const previousStatus = task.status;
      revokeAttempt(task, { event: "revoked-member-stop", by: me.agentKey, now });
      revoked.push({ taskId: task.id, title: task.title, previousStatus });
      revokedReceipts.push(createMessage(
        key,
        task.createdBy,
        JSON.stringify({
          type: "task-receipt",
          teamId: me.teamId,
          taskId: task.id,
          status: "failed",
          error: `revoked: member "${key}" stopped by lead; task returned to the pending pool`,
          title: task.title,
        }),
        { taskId: task.id, sourceTaskId: task.id, sourceTaskStatus: task.status, deliveryClaimedAt: now },
      ));
    }

    const shutdown = createMessage(
      me.agentKey,
      key,
      JSON.stringify({ type: "shutdown-request", teamId: me.teamId, from: me.agentKey, reason: args.reason ?? "" }),
      { deliveryClaimedAt: now },
    );
    const idx = team.members.findIndex((entry) => entry.key === key);
    team.members[idx] = {
      ...team.members[idx]!, state: "removed",
      ...(args.reason === undefined ? {} : { stopReason: args.reason }), lastSeen: now,
    };

    let repooledUnclaimed: { taskId: string; title: string }[] = [];
    let repoolError: string | undefined;
    let unclaimedReceipts: TeamMessage[] = [];
    try {
      const prepared = prepareUnclaimedRepoolLocked(team, key, {
        reason: "member-stopped", ...(args.reason === undefined ? {} : { detail: args.reason }),
        by: me.agentKey, now,
      });
      repooledUnclaimed = prepared.released.map((entry) => ({ taskId: entry.taskId, title: entry.title }));
      unclaimedReceipts = prepared.receipts;
    } catch (error) {
      repoolError = error instanceof Error ? error.message : String(error);
    }

    const fact: StopNoticeRecord = {
      stopId: shutdown.id,
      targetKey: key,
      targetSessionId: member.sessionId,
      leadKey: me.agentKey,
      stoppedAt: now,
      ...(args.reason === undefined ? {} : { reason: args.reason }),
      taskIds: [...revoked, ...repooledUnclaimed].map((entry) => entry.taskId),
      revokedReceiptMessageIds: revokedReceipts.map((receipt) => receipt.id),
      shutdownMessageId: shutdown.id,
      notices: [...revokedReceipts, ...unclaimedReceipts, shutdown],
    };
    team.stopNotices = [...(team.stopNotices ?? []), fact];
    await writeTeam(stateRoot, team);
    if (repoolError !== undefined) {
      await logEngineEvent(stateRoot, {
        event: "member-stop-repool-failed", teamId: me.teamId, name: key, by: me.agentKey, error: repoolError,
      });
    }
    await deliverStopNoticesLocked(stateRoot, me.teamId, fact, async (notice) => { await appendMailboxLocked(stateRoot, me.teamId, notice.to, notice); }, true);
    return {
      key, stopReason: args.reason, revoked, repooledUnclaimed, fact,
      fresh: true, repaired: false, shutdownAppended: true, toSessionId: member.sessionId,
      ...(archiveOutcome !== undefined ? { archive: archiveOutcome } : {}),
      ...(archiveError !== undefined ? { archiveError } : {}),
      ...(repoolError !== undefined ? { repoolError } : {}),
    };
  });
  if (out === undefined) return unavailable!;

  if (out.fresh || out.repaired) {
    await logEngineEvent(stateRoot, {
      event: "member-stopped", teamId: me.teamId, name: out.key, by: me.agentKey,
      stopReason: out.stopReason ?? null, revokedTasks: out.revoked.map((entry) => entry.taskId),
      repooledUnclaimedTasks: out.repooledUnclaimed.map((entry) => entry.taskId),
    });
  }
  if (out.repooledUnclaimed.length > 0) {
    await logEngineEvent(stateRoot, {
      event: "member-unclaimed-repooled", teamId: me.teamId, name: out.key,
      taskIds: out.repooledUnclaimed.map((entry) => entry.taskId), reason: "member-stopped", by: me.agentKey,
    });
  }

  let delivered: "wake" | "mailbox" | "skipped" = "skipped";
  let wakeNote: string | undefined;
  let wakeStartConfirmed: boolean | undefined;
  let wakeTiers: { spawnOk: "ok"; childAlive: "ok" | "no"; consumed: "pending" } | undefined;
  let wakeFailureSeen: boolean | undefined;
  let failureEvidence: string | undefined;
  if (out.shutdownAppended && out.toSessionId.trim() !== "") {
    const sent = await attemptWake({
      stateRoot, teamId: me.teamId, toAgentKey: out.key, toSessionId: out.toSessionId,
      workspace, reason: "shutdown", receiptIds: [out.fact.shutdownMessageId],
      ticket: `成员 "${out.key}" 已被 lead 停止：不要再领取新任务；如手头仍有单，其 attempt 已被引擎收回，直接结束回合即可。`,
      env,
    });
    delivered = sent.delivered;
    wakeNote = sent.note;
    wakeStartConfirmed = sent.startConfirmed;
    wakeTiers = sent.wakeTiers;
    wakeFailureSeen = sent.wakeFailureSeen;
    failureEvidence = sent.failureEvidence;
  }

  return okResult(
    `Member "${out.key}" removed (state removed${out.stopReason === undefined ? "" : `, reason: ${out.stopReason}`}); ` +
      `requeued tasks: ${out.revoked.map((entry) => entry.taskId).join(", ") || "none"}; ` +
      `unclaimed tasks returned to the pending pool: ${out.repooledUnclaimed.map((entry) => entry.taskId).join(", ") || "none"}` +
      `${out.repoolError !== undefined ? ` (REPOOL FAILED: ${out.repoolError})` : ""}; ` +
      `shutdown notice → ${delivered === "skipped" ? "skipped（未尝试唤醒）" : renderDeliveryOutcome(delivered, wakeStartConfirmed, { startConfirmed: wakeStartConfirmed, wakeFailureSeen, failureEvidence })}` +
      `${out.archive !== undefined ? `; archive → ${out.archive.dir}` : ""}` +
      `${out.archive?.skippedJournals !== undefined && out.archive.skippedJournals.length > 0
        ? `; archive journals skipped (link containment, V092R-07): ${out.archive.skippedJournals.join(", ")}`
        : ""}` +
      `${out.archiveError !== undefined ? `; ARCHIVE FAILED: ${out.archiveError}` : ""}.`,
    {
      name: out.key, state: "removed",
      ...(out.stopReason === undefined ? {} : { stopReason: out.stopReason }),
      revokedTasks: out.revoked, repooledUnclaimed: out.repooledUnclaimed,
      shutdownMessageId: out.fact.shutdownMessageId,
      noticeDelivery: out.fresh ? "complete" : out.repaired ? "repaired" : "complete",
      shutdownWake: delivered,
      ...(wakeStartConfirmed !== undefined ? { startConfirmed: wakeStartConfirmed } : {}),
      ...(wakeTiers !== undefined ? { wakeTiers } : {}),
      ...(wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
      ...(failureEvidence !== undefined ? { failureEvidence } : {}),
      ...(out.archive !== undefined ? { archive: out.archive } : {}),
      ...(out.archiveError !== undefined ? { archiveError: out.archiveError } : {}),
      ...(out.repoolError !== undefined ? { repoolError: out.repoolError } : {}),
      ...(wakeNote === undefined ? {} : { note: wakeNote }),
    },
  );
}

/** 队内成员工具核心（原 member-tools.ts 的 registerMemberTools 两个 handler 主体）。 */
export interface MemberToolCore {
  xc_member_add(args: { name: string; model?: string; reasoningLevel?: string; note?: string; contextChars?: number; duty?: string; compact?: boolean }, connectionKey: string): Promise<ToolResult>;
  xc_member_stop(args: { name: string; reason?: string; archive?: boolean }, connectionKey: string): Promise<ToolResult>;
}

export function createMemberToolCore(deps: ToolDeps): MemberToolCore {
  return {
    async xc_member_add(args, connectionKey) {
      return runTeamTool(async () => {
        const me = identityStore.require(connectionKey);
        return memberAdd(deps, args, me, connectionKey);
      });
    },
    async xc_member_stop(args, connectionKey) {
      return runTeamTool(async () => {
        const me = identityStore.require(connectionKey);
        return memberStop(deps, args, me, connectionKey);
      });
    },
  };
}

/** 队内 lead 工具核心（原 lead-tools.ts createLeadToolCore 1:1 平移）。 */
export interface LeadToolCore {
  xc_team_init(args: { takeover?: boolean }, connectionKey: string): Promise<ToolResult>;
  xc_idle(args: {
    summary: string;
    idleReason?: (typeof IDLE_REASONS)[number];
    completedTaskId?: string;
    completedStatus?: string;
    failureReason?: string;
    result?: string;
  }, connectionKey: string): Promise<ToolResult>;
  xc_cancel(args: { taskId: string }, connectionKey: string): Promise<ToolResult>;
  xc_lead_transfer(args: { to: string; reason?: string }, connectionKey: string): Promise<ToolResult>;
  xc_lead_release(args: Record<string, never>, connectionKey: string): Promise<ToolResult>;
}

export function createLeadToolCore(deps: ToolDepsLike): LeadToolCore {
  const { stateRoot, workspace } = deps;

  return {
    async xc_team_init(args, connectionKey) {
      return runTeamTool(async () => {
        const me = identityStore.require(connectionKey);
        const now = Date.now();

        const out = await withTeamLock(stateRoot, me.teamId, async () => {
          let team = await readTeam(stateRoot, me.teamId);
          const hadTeam = team !== undefined;
          if (team === undefined) {
            // 防御分支：注册路径已建队；异常丢失时此处重建（founder=调用者）。
            team = newTeamState({
              teamId: me.teamId,
              name: me.teamId,
              founderKey: me.agentKey,
              founder: { key: me.agentKey, sessionId: me.sessionId, role: me.role, joinedAt: now, lastSeen: now },
              now,
            });
          }
          if (hadTeam) {
            const caller = team.members.find((entry) => entry.key === me.agentKey);
            if (caller !== undefined && memberState(caller) === "removed") {
              throw new ToolError({
                error: "member_removed", agentKey: me.agentKey, teamId: me.teamId,
                message: `member "${me.agentKey}" was removed from team "${me.teamId}"; a stopped connection cannot init or take over`,
              });
            }
            requireCurrentMemberRead(team, me, "team-init");
          }
          // ★R-1：lead_exists 错误载荷补现任 lead 的 sessionId；F-4 接管须显式传 {takeover:true}。
          if (team.leadKey !== undefined && team.leadKey !== me.agentKey && args.takeover !== true) {
            throw new ToolError({
              error: "lead_exists",
              leadKey: team.leadKey,
              sessionId: team.members.find((m) => m.key === team.leadKey)?.sessionId ?? null,
              message: `team "${me.teamId}" already has a lead ("${team.leadKey}"); a second lead cannot take over (§3.2 L1); ` +
                "use {takeover:true} only on explicit user instruction (the old lead is notified; the takeover is audited)",
            });
          }
          const takeoverFrom = args.takeover === true && team.leadKey !== undefined && team.leadKey !== me.agentKey
            ? team.leadKey
            : undefined;
          const alreadyLead = team.leadKey === me.agentKey;
          if (!alreadyLead) {
            team.leadKey = me.agentKey;
            team.leadSince = now;
            // ★P9：set 枚举写入点——空位认领 from:null；接管 from:旧 lead（reason 固定 "takeover"）。
            pushLeadHistory(team, {
              event: "set",
              from: takeoverFrom ?? null,
              to: me.agentKey,
              ts: now,
              ...(takeoverFrom !== undefined ? { reason: "takeover" } : {}),
            });
            await writeTeam(stateRoot, team);
          }
          return { alreadyLead, leadKey: me.agentKey, takeoverFrom };
        });

        // 接管已经提交：先留审计与快照，再尝试锁外通知；通知失败不得抹掉已提交事实。
        await refreshSnapshotBestEffort(stateRoot, me.teamId);
        await logEngineEvent(stateRoot, {
          event: "lead-set",
          teamId: me.teamId,
          by: me.agentKey,
          alreadyLead: out.alreadyLead,
          ...(out.takeoverFrom !== undefined ? { takeover: true, from: out.takeoverFrom } : {}),
        });

        // 锁外（F-4 hunk ③）：接管时通知旧 lead（mailbox+唤醒；唤醒失败=mailbox 兜底）。
        if (out.takeoverFrom !== undefined) {
          const notice = createMessage(me.agentKey, out.takeoverFrom, JSON.stringify({
            type: "lead-transfer", teamId: me.teamId, from: me.agentKey, to: me.agentKey, status: "taken-over",
          }), { deliveryClaimedAt: Date.now() });
          try {
            await appendMailbox(stateRoot, me.teamId, out.takeoverFrom, notice);
          } catch (error) {
            const detail = String(error instanceof Error ? error.message : error);
            return errorResult({
              error: 'notice_delivery_failed', committed: true, action: 'team-init-takeover',
              missingNotice: 'takeover-notice-to-previous-lead', to: out.takeoverFrom,
              message: `接管已生效；给旧主控的通知未入箱：${detail}`,
            });
          }
          const oldSessionId = (await readTeam(stateRoot, me.teamId))?.members
            .find((m) => m.key === out.takeoverFrom)?.sessionId ?? null;
          if (oldSessionId !== null && oldSessionId !== "") {
            await attemptWake({
              stateRoot,
              teamId: me.teamId,
              toAgentKey: out.takeoverFrom,
              toSessionId: oldSessionId,
              workspace,
              reason: "lead-transfer",
              receiptIds: [notice.id],
              ticket: `CrossChat lead 变更：${me.agentKey} 已接管队长角色（用户指令）`,
              env: deps.env,
            });
          }
        }

        return okResult(renderTeamInit(me.teamId, out.leadKey, out.alreadyLead), {
          teamId: me.teamId,
          leadKey: out.leadKey,
          alreadyLead: out.alreadyLead,
          ...(out.takeoverFrom !== undefined ? { takeover: true, from: out.takeoverFrom } : {}),
        });
      });
    },

    async xc_idle(args, connectionKey) {
      return runTeamTool(async () => {
        const me = identityStore.require(connectionKey);
        const summary = args.summary.trim();
        if (summary === "") throw invalidParamsError("summary is required (§5.3 idle-notification)");

        const prepared = await withTeamLock(stateRoot, me.teamId, async () => {
          const team = await readTeam(stateRoot, me.teamId);
          if (team === undefined) {
            throw new ToolError({ error: "no_team", message: "no team on disk yet; register first" });
          }
          await requireCurrentMember(stateRoot, team, me, connectionKey, "team-axis");
          if (!team.members.some((m) => m.key === me.agentKey)) {
            throw new ToolError({
              error: "not_a_member",
              agentKey: me.agentKey,
              message: `"${me.agentKey}" is not a member of team "${team.teamId}"; register first (xc_identify)`,
            });
          }
          const to = team.leadKey ?? team.founderKey;
          if (to === me.agentKey) {
            throw invalidParamsError("caller is the lead; there is no one to notify idle (§5.3 recipient=lead)");
          }
          // R1 门控：供给中/失败的调用者只入箱（§5.1 E-c）。
          const mine = team.members.find((m) => m.key === me.agentKey);
          const mailboxOnly = mine !== undefined && blocksWake(memberState(mine));
          // v0.5.3（安全对-4 a9 修复）：completedTaskId 任务归属校验。
          // v0.9.2（V090-03 P2 修复）：帧自称状态与任务板矛盾 → **硬拒**（v0.5.3~v0.9.1 为
          // 帧内 integrityWarning 告警不阻断——谎报 completed 而板面 in_progress/0 证据的
          // 假帧照发入 lead 邮箱，第 3 轮裁决确认此口径不足；矛盾即拒，帧不投递）。
          const claimedTaskId = args.completedTaskId !== undefined && args.completedTaskId.trim() !== ""
            ? args.completedTaskId
            : undefined;
          if (claimedTaskId !== undefined) {
            const task = getTask(team, claimedTaskId);
            if (task === undefined) {
              throw new ToolError({
                error: "unknown_task",
                taskId: claimedTaskId,
                message: `idle frame references unknown task "${claimedTaskId}"; completedTaskId must be an existing task on the team board`,
              });
            }
            if (task.assignee !== me.agentKey) {
              throw new ToolError({
                error: "not_task_owner",
                taskId: task.id,
                assignee: task.assignee,
                message: `task ${task.id} is not yours (assignee=${task.assignee ?? "null"}); idle completedTaskId must reference a task assigned to you`,
              });
            }
            if (args.completedStatus !== undefined && args.completedStatus.trim() !== ""
              && (task.status !== args.completedStatus
                || (args.completedStatus === "completed" && task.evidence.length === 0))) {
              throw new ToolError({
                error: "idle_status_contradiction",
                taskId: task.id,
                boardStatus: task.status,
                evidenceCount: task.evidence.length,
                claimedStatus: args.completedStatus,
                message: `idle frame claims status "${args.completedStatus}" for task ${task.id} but the board says `
                  + `"${task.status}" with ${task.evidence.length} evidence item(s) — the frame was NOT sent; `
                  + "verify with xc_overview/xc_read and report the true status (xc_report) before idling",
              });
            }
          }
          // v0.9.2（V090-03 P2 修复）：假空闲帧门控——idle 的契约是「没有可做的活」，
          // 调用者名下还有**非 blocked 开放任务**（claimed/in_progress）时不得报空闲：
          // 先把手头的单报告掉（completed/failed）或 blocked（原因必填）。单开槽位模型
          // （OPEN_TASK_STATUSES）同口径：blocked 是合法暂停，仅 blocked 在途时允许
          // idleReason="blocked-only" 的滞留上报；no-claimable-task/inbox-empty 与之矛盾。
          // 位置在 completedTaskId 校验之后：帧内任务引用矛盾优先报具体错误码。
          const openTasks = memberOpenTasks(team.tasks, me.agentKey);
          const activeOpen = openTasks.filter((t) => t.status !== 'blocked');
          if (activeOpen.length > 0) {
            throw new ToolError({
              error: "has_open_task",
              openTaskIds: activeOpen.map((t) => t.id),
              openTasks: activeOpen.map((t) => ({ taskId: t.id, status: t.status })),
              message: `cannot report idle while holding open task(s) `
                + `${activeOpen.map((t) => `${t.id} (${t.status})`).join(", ")}: `
                + "finish them first (xc_report completed/failed) or park with xc_report(blocked, error=原因)",
            });
          }
          if (openTasks.length > 0 && (args.idleReason ?? "no-claimable-task") !== "blocked-only") {
            throw invalidParamsError(
              `caller's only open task(s) ${openTasks.map((t) => t.id).join(", ")} are blocked (legal pause); `
                + 'idleReason must be "blocked-only" when the slot holds a parked task',
            );
          }
          // idle-notification 帧（§5.3 契约）。
          const frame = JSON.stringify({
            type: "idle-notification",
            teamId: me.teamId,
            from: me.agentKey,
            idleReason: args.idleReason ?? "no-claimable-task",
            summary,
            completedTaskId: claimedTaskId ?? null,
            completedStatus: args.completedStatus ?? null,
            failureReason: args.failureReason ?? null,
            result: args.result ?? null,
          });
          const message = createMessage(me.agentKey, to, frame, { deliveryClaimedAt: Date.now() });
          await appendMailboxLocked(stateRoot, me.teamId, to, message);
          return {
            to,
            messageId: message.id,
            mailboxOnly,
            toSessionId: team.members.find((m) => m.key === to)?.sessionId ?? null,
          };
        });

        // 锁外唤醒（§2.7-4）：mailboxOnly 门控/无 sessionId → mailbox 兜底，消息不丢。
        // v0.9.6（V095-14）：wake 态回执带启动确认/三级指标/失败第三态结构化键。
        let delivered: "wake" | "mailbox" = "mailbox";
        let note: string | undefined = prepared.mailboxOnly
          ? "caller is provisioning/failed: mailbox-only (R1 gate, §5.1 E-c)"
          : undefined;
        let wakeStartConfirmed: boolean | undefined;
        let wakeTiers: { spawnOk: "ok"; childAlive: "ok" | "no"; consumed: "pending" } | undefined;
        let wakeFailureSeen: boolean | undefined;
        let failureEvidence: string | undefined;
        if (!prepared.mailboxOnly && prepared.toSessionId !== null) {
          const sent = await attemptWake({
            stateRoot,
            teamId: me.teamId,
            toAgentKey: prepared.to,
            toSessionId: prepared.toSessionId,
            workspace,
            reason: "idle",
            receiptIds: [prepared.messageId],
            ticket: `收到 CrossChat 空闲通知：from=${me.agentKey} summary=${summary}`,
            env: deps.env,
          });
          delivered = sent.delivered;
          note = sent.note ?? note;
          wakeStartConfirmed = sent.startConfirmed;
          wakeTiers = sent.wakeTiers;
          wakeFailureSeen = sent.wakeFailureSeen;
          failureEvidence = sent.failureEvidence;
        }
        await logEngineEvent(stateRoot, {
          event: "idle",
          teamId: me.teamId,
          from: me.agentKey,
          to: prepared.to,
          delivered,
          mailboxOnly: prepared.mailboxOnly,
          messageId: prepared.messageId,
          ...(wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
        });
        return okResult(renderIdle(me.agentKey, prepared.to, delivered, wakeStartConfirmed, { startConfirmed: wakeStartConfirmed, wakeFailureSeen, failureEvidence }), {
          to: prepared.to,
          delivered,
          ...(prepared.mailboxOnly ? { mailboxOnly: true } : {}),
          ...(wakeStartConfirmed !== undefined ? { startConfirmed: wakeStartConfirmed } : {}),
          ...(wakeTiers !== undefined ? { wakeTiers } : {}),
          ...(wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
          ...(failureEvidence !== undefined ? { failureEvidence } : {}),
          ...(note !== undefined ? { note } : {}),
        });
      });
    },

    async xc_cancel(args, connectionKey) {
      return runTeamTool(async () => {
        const me = identityStore.require(connectionKey);

        const prepared = await withTeamLock(stateRoot, me.teamId, async () => {
          const team = await readTeam(stateRoot, me.teamId);
          if (team === undefined) {
            throw new ToolError({ error: "no_team", message: "no team on disk yet" });
          }
          await requireCurrentMember(stateRoot, team, me, connectionKey, "team-axis");
          if (!team.members.some((m) => m.key === me.agentKey)) {
            throw new ToolError({
              error: "not_a_member",
              agentKey: me.agentKey,
              message: `"${me.agentKey}" is not a member of team "${team.teamId}"`,
            });
          }
          const isLead = team.leadKey !== undefined
            ? team.leadKey === me.agentKey
            : team.founderKey === me.agentKey;
          const task = getTask(team, args.taskId);
          if (task === undefined) throw invalidParamsError(`unknown task "${args.taskId}"`);
          if (!isLead && task.createdBy !== me.agentKey) {
            throw new ToolError({
              error: "not_lead",
              taskId: task.id,
              // v0.8.1（M05 收口）：与 isLead 门闸、message 文案、其余 lead 闸错误信封
              // （member-add/stop/transfer 等均用 leadKeyOf）同源——直读 team.leadKey
              // 会在无显式 lead 时给 null，而同一报文里门闸按 founder 兜底判 isLead、
              // message 也展示 founder，payload 键自相矛盾。
              leadKey: leadKeyOf(team) ?? null,
              message: `only the team lead ("${team.leadKey ?? team.founderKey}") or the task creator ("${task.createdBy}") can cancel task ${task.id} (§7.3.3)`,
            });
          }
          if (task.status === "cancelled") {
            const history = cancellationHistory(task);
            let existing: boolean;
            try {
              existing = hasCancellationReceipt(await readMailbox(stateRoot, me.teamId, task.createdBy), task, history.from);
            } catch (err) {
              const payload = {
                error: "notice_delivery_failed", committed: true, action: "team-cancel", missingNotice: "cancel-receipt",
                taskId: task.id, to: task.createdBy,
                message: `任务已取消，但创建者邮箱读不了，无法确认取消回执是否已在；请恢复邮箱后再次执行 xc_team cancel。${String(err instanceof Error ? err.message : err)}`,
              };
              await logNoticeDeliveryFailed(stateRoot, payload, err);
              throw new ToolError(payload);
            }
            let messageId: string | null = null;
            if (!existing) {
              const message = createMessage(history.from, task.createdBy,
                cancellationReceiptText(task, me.teamId, history.from), {
                  taskId: task.id,
                  sourceTaskId: history.upstreamTaskId ?? task.id,
                  sourceTaskStatus: history.upstreamStatus ?? "cancelled",
                  deliveryClaimedAt: Date.now(),
                });
              try {
                await appendMailboxLocked(stateRoot, me.teamId, task.createdBy, message);
              } catch (err) {
                const payload = {
                  error: "notice_delivery_failed", committed: true, action: "team-cancel", missingNotice: "cancel-receipt",
                  taskId: task.id, to: task.createdBy,
                  message: `任务已取消，取消回执未送达；再次执行 xc_team cancel 即可补发。${String(err instanceof Error ? err.message : err)}`,
                };
                await logNoticeDeliveryFailed(stateRoot, payload, err);
                throw new ToolError(payload);
              }
              messageId = message.id;
            }
            const cascadeTasks = team.tasks.filter((other) => other.id !== task.id && other.status === "cancelled"
              && other.history.some((entry) => entry.event === "dependency-deadlock")
              && (other.error ?? "").includes(`upstream task ${task.id} `));
            const cascadeReceipts: Array<{
              taskId: string; to: string; reissued: boolean; failed: boolean; failureReason?: "read" | "append"; kind: "manual" | "dependency-deadlock";
              from: string; messageId: string | null; toSessionId: string | null; wakeAllowed: boolean;
            }> = [];
            const reissueWarnings: string[] = [];
            for (const downstream of cascadeTasks) {
              const downstreamHistory = cancellationHistory(downstream);
              let downstreamExists = false;
              let downstreamMessageId: string | null = null;
              let downstreamFailed = false;
              let downstreamFailureReason: "read" | "append" | undefined;
              let downstreamMailbox: TeamMessage[] | undefined;
              try {
                downstreamMailbox = await readMailbox(stateRoot, me.teamId, downstream.createdBy);
              } catch (err) {
                downstreamFailed = true;
                downstreamFailureReason = "read";
                const detail = String(err instanceof Error ? err.message : err);
                const payload = {
                  error: "notice_delivery_failed", committed: true, action: "team-cancel", missingNotice: "cancel-receipt",
                  taskId: downstream.id, to: downstream.createdBy,
                  message: `任务已取消，但创建者邮箱读不了，无法确认取消回执是否已在；请恢复邮箱后再次执行 xc_team cancel。${detail}`,
                };
                await logNoticeDeliveryFailed(stateRoot, payload, err);
                reissueWarnings.push(`task ${downstream.id} to ${downstream.createdBy}: creator mailbox unreadable, cannot confirm whether the cancel receipt is already there: ${detail}`);
              }
              if (!downstreamFailed && downstreamMailbox !== undefined) {
                try {
                  downstreamExists = hasCancellationReceipt(downstreamMailbox, downstream, downstreamHistory.from);
                  if (!downstreamExists) {
                    const downstreamMessage = createMessage(downstreamHistory.from, downstream.createdBy,
                      cancellationReceiptText(downstream, me.teamId, downstreamHistory.from), {
                        taskId: downstream.id,
                        sourceTaskId: downstreamHistory.upstreamTaskId ?? downstream.id,
                        sourceTaskStatus: downstreamHistory.upstreamStatus ?? "cancelled",
                        deliveryClaimedAt: Date.now(),
                      });
                    await appendMailboxLocked(stateRoot, me.teamId, downstream.createdBy, downstreamMessage);
                    downstreamMessageId = downstreamMessage.id;
                  }
                } catch (err) {
                  downstreamFailed = true;
                  downstreamFailureReason = "append";
                  const payload = {
                    error: "notice_delivery_failed", committed: true, action: "team-cancel", missingNotice: "cancel-receipt",
                    taskId: downstream.id, to: downstream.createdBy,
                    message: `任务已取消，取消回执未送达；再次执行 xc_team cancel 即可补发。${String(err instanceof Error ? err.message : err)}`,
                  };
                  await logNoticeDeliveryFailed(stateRoot, payload, err);
                  reissueWarnings.push(`cancel receipt not delivered for task ${downstream.id} to ${downstream.createdBy}: ${String(err instanceof Error ? err.message : err)}`);
                }
              }
              const downstreamMember = team.members.find((member) => member.key === downstream.createdBy);
              cascadeReceipts.push({
                taskId: downstream.id, to: downstream.createdBy, reissued: downstreamMessageId !== null,
                failed: downstreamFailed,
                ...(downstreamFailureReason !== undefined ? { failureReason: downstreamFailureReason } : {}),
                kind: downstreamHistory.kind, from: downstreamHistory.from, messageId: downstreamMessageId,
                toSessionId: downstreamMember?.sessionId ?? null,
                wakeAllowed: memberOpenTasks(team.tasks, downstream.createdBy).length === 0
                  && (downstreamMember === undefined || !blocksWake(memberState(downstreamMember))),
              });
            }
            const creatorMember = team.members.find((member) => member.key === task.createdBy);
            return {
              reissue: true as const, kind: history.kind, taskId: task.id, createdBy: task.createdBy,
              messageId, createdBySessionId: creatorMember?.sessionId ?? null,
              ownReissued: !existing, cascadeReceipts, warnings: reissueWarnings, ownFrom: history.from,
              cascadeIncomplete: deadlockedDependents(team.tasks, task.id).map((item) => item.id),
              wakeAllowed: history.kind === "manual" || (memberOpenTasks(team.tasks, task.createdBy).length === 0
                && (creatorMember === undefined || !blocksWake(memberState(creatorMember)))),
            };
          }
          if (TERMINAL_TASK_STATUSES.includes(task.status)) {
            throw new ToolError({
              error: "task_already_terminal",
              taskId: task.id,
              status: task.status,
              message: `task ${task.id} is already ${task.status}; terminal tasks cannot be cancelled (§7.3.3)`,
            });
          }
          transitionTask(team, task.id, "cancelled", me.agentKey, { now: Date.now() });
          await writeTeam(stateRoot, team);

          const receipt = JSON.stringify({
            type: "task-receipt",
            teamId: me.teamId,
            taskId: task.id,
            attemptId: task.attemptId ?? "",
            status: "cancelled",
            result: task.result,
            error: task.error,
            evidence: task.evidence,
            cancelledBy: me.agentKey,
          });
          const message = createMessage(me.agentKey, task.createdBy, receipt, {
            taskId: task.id,
            sourceTaskId: task.id,
            sourceTaskStatus: "cancelled",
            deliveryClaimedAt: Date.now(),
          });
          let receiptFailure: string | undefined;
          try {
            await appendMailboxLocked(stateRoot, me.teamId, task.createdBy, message);
          } catch (err) {
            receiptFailure = String(err instanceof Error ? err.message : err);
          }
          // v0.5.3（A3 修复）：cancelled 上游的依赖死锁解除。
          const deadlock = await cascadeDependencyDeadlockLocked(stateRoot, team, task.id, "cancelled", Date.now());
          const failureWarnings = [
            ...deadlock.warnings,
            ...(receiptFailure !== undefined ? [`cancel receipt not delivered for task ${task.id} to ${task.createdBy}: ${receiptFailure}`] : []),
          ];
          if (deadlock.incomplete.length > 0) {
            const payload = {
              error: "notice_delivery_failed", committed: true, action: "team-cancel", missingNotice: "cascade-cancel",
              taskId: task.id, cascadeIncomplete: deadlock.incomplete,
              cascadeCommitted: deadlock.deadlocked.map((item) => item.taskId),
              ...(receiptFailure !== undefined ? { to: task.createdBy } : {}),
              ...(failureWarnings.length > 0 ? { warnings: failureWarnings } : {}),
              message: `任务 ${task.id} 已取消；级联已提交下游：${deadlock.deadlocked.map((item) => item.taskId).join(", ") || "无"}；未提交下游：${deadlock.incomplete.join(", ")}。${receiptFailure !== undefined ? `上游取消回执也未送达；再次执行 xc_team cancel 可补发上游回执。` : ""}请人工处理未完成的下游。`,
            };
            await logEngineEvent(stateRoot, {
              event: "cancel", teamId: me.teamId, taskId: task.id, by: me.agentKey,
              receiptTo: task.createdBy, committed: true,
              ...(deadlock.deadlocked.length > 0 ? { deadlocked: deadlock.deadlocked.length } : {}),
            });
            await logNoticeDeliveryFailed(stateRoot, payload, deadlock.writeError ?? "cascade board write failed");
            await refreshSnapshotBestEffort(stateRoot, me.teamId);
            return { failure: payload, deadlock };
          }
          if (receiptFailure !== undefined) {
            const missingRecipients = [...new Set([
              task.createdBy,
              ...deadlock.deadlocked.filter((item) => item.receiptDelivered === false).map((item) => item.createdBy),
            ])];
            const payload = {
              error: "notice_delivery_failed", committed: true, action: "team-cancel", missingNotice: "cancel-receipt",
              taskId: task.id, to: missingRecipients.join(", "),
              ...(failureWarnings.length > 0 ? { warnings: failureWarnings } : {}),
              message: `任务已取消（级联取消的下游：${deadlock.deadlocked.map((item) => item.taskId).join(", ") || "无"}），取消回执未送达给：${missingRecipients.join(", ")}；再次执行 xc_team cancel 即可一并补发。${receiptFailure}`,
            };
            await logEngineEvent(stateRoot, {
              event: "cancel", teamId: me.teamId, taskId: task.id, by: me.agentKey,
              receiptTo: task.createdBy, committed: true,
              ...(deadlock.deadlocked.length > 0 ? { deadlocked: deadlock.deadlocked.length } : {}),
            });
            await logNoticeDeliveryFailed(stateRoot, payload, receiptFailure);
            await refreshSnapshotBestEffort(stateRoot, me.teamId);
            return { failure: payload, deadlock };
          }
          return {
            taskId: task.id,
            createdBy: task.createdBy,
            messageId: message.id,
            createdBySessionId: team.members.find((m) => m.key === task.createdBy)?.sessionId ?? null,
            deadlock,
          };
        });

        if ("failure" in prepared && prepared.failure !== undefined && prepared.deadlock !== undefined) {
          for (const item of prepared.deadlock.wakePlan) {
            if (item.to === me.agentKey || item.sessionId === null) continue;
            try {
              await attemptWake({
                stateRoot, teamId: me.teamId, toAgentKey: item.to, toSessionId: item.sessionId,
                workspace, reason: "dependency-deadlock", receiptIds: item.receiptIds,
                ticket: `收到 CrossChat 回执：任务依赖的上游 ${prepared.failure.taskId} 已取消，pending 下游已被引擎解除`, env: deps.env,
              });
            } catch {
              // 唤醒失败不影响已提交事实，邮箱回执兜底。
            }
          }
          return errorResult(prepared.failure);
        }

        if ("reissue" in prepared && prepared.reissue) {
          const targets = [
            ...(prepared.messageId !== null ? [{
              taskId: prepared.taskId, to: prepared.createdBy, from: prepared.ownFrom, kind: prepared.kind,
              messageId: prepared.messageId, toSessionId: prepared.createdBySessionId,
              wakeAllowed: prepared.wakeAllowed, reason: prepared.kind === "dependency-deadlock" ? "dependency-deadlock" : "cancel",
            }] : []),
            ...prepared.cascadeReceipts.filter((item) => item.messageId !== null).map((item) => ({
              taskId: item.taskId, to: item.to, from: item.from, kind: item.kind,
              messageId: item.messageId!, toSessionId: item.toSessionId,
              wakeAllowed: item.wakeAllowed, reason: "dependency-deadlock",
            })),
          ];
          let wakeReceipt: Awaited<ReturnType<typeof attemptWake>> | undefined;
          const wakeByTarget: Array<{
            to: string; delivered: "wake" | "mailbox"; wakeDeferred?: string; note?: string;
            startConfirmed?: boolean; wakeFailureSeen?: boolean; failureEvidence?: string;
          }> = [];
          const loggedAudits = new Set<string>();
          const groups = new Map<string, {
            to: string; sessionId: string; reason: string; receiptIds: string[];
            targets: Array<(typeof targets)[number]>;
          }>();
          for (const target of targets) {
            if (!target.wakeAllowed || target.to === me.agentKey || target.toSessionId === null) continue;
            const group = groups.get(target.to) ?? {
              to: target.to, sessionId: target.toSessionId, reason: target.reason,
              receiptIds: [], targets: [],
            };
            group.receiptIds.push(target.messageId);
            group.targets.push(target);
            if (target.reason === "dependency-deadlock") group.reason = "dependency-deadlock";
            groups.set(target.to, group);
          }
          for (const group of groups.values()) {
            const sent = await attemptWake({
              stateRoot, teamId: me.teamId, toAgentKey: group.to, toSessionId: group.sessionId,
              workspace, reason: group.reason, receiptIds: group.receiptIds,
              ticket: `收到 CrossChat 补发取消回执：${group.targets.map((target) => `task ${target.taskId} = cancelled（${target.kind}）`).join("；")}`,
              env: deps.env,
            });
            wakeReceipt ??= sent;
            wakeByTarget.push({
              to: group.to, delivered: sent.delivered,
              ...(sent.wakeDeferredReason !== undefined ? { wakeDeferred: sent.wakeDeferredReason } : {}),
              ...(sent.note !== undefined ? { note: sent.note } : {}),
              ...(sent.startConfirmed !== undefined ? { startConfirmed: sent.startConfirmed } : {}),
              ...(sent.wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
              ...(sent.failureEvidence !== undefined ? { failureEvidence: sent.failureEvidence } : {}),
            });
            for (const target of group.targets) {
              loggedAudits.add(target.taskId);
              await logEngineEvent(stateRoot, {
                event: "cancel-receipt-reissued", teamId: me.teamId, taskId: target.taskId,
                by: me.agentKey, from: target.from, to: target.to, kind: target.kind,
                woke: sent.delivered === "wake", wakeBack: sent.delivered,
                ...(sent.wakeDeferredReason !== undefined ? { wakeDeferred: sent.wakeDeferredReason } : {}),
                ...(sent.startConfirmed !== undefined ? { startConfirmed: sent.startConfirmed } : {}),
                ...(sent.wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
              });
            }
          }
          // 每个目标只写一条补发审计；已写入的目标由 loggedAudits 去重。
          for (const target of targets) {
            if (loggedAudits.has(target.taskId)) continue;
            await logEngineEvent(stateRoot, {
              event: "cancel-receipt-reissued", teamId: me.teamId, taskId: target.taskId,
              by: me.agentKey, from: target.from, to: target.to, kind: target.kind,
              woke: false, wakeBack: "mailbox",
            });
          }
          const reissuedFailure = (to: string): string | undefined => wakeReceiptFailurePhrase(
            wakeByTarget.find((item) => item.to === to && item.delivered === "wake"),
          );
          const ownLine = prepared.messageId !== null
            ? `Task ${prepared.taskId} already cancelled (${prepared.kind}): cancel receipt re-issued to ${prepared.createdBy}.${reissuedFailure(prepared.createdBy) !== undefined ? ` ${reissuedFailure(prepared.createdBy)}` : ""}`
            : `Task ${prepared.taskId} already cancelled (${prepared.kind}): cancel receipt already present, nothing appended.`;
          const cascadeLines = prepared.cascadeReceipts.map((item) => item.failed
            ? item.failureReason === "read"
              ? `Task ${item.taskId} already cancelled (${item.kind}): creator mailbox unreadable, cannot confirm whether the cancel receipt is already there.`
              : `Task ${item.taskId} already cancelled (${item.kind}): cancel receipt not delivered to ${item.to}.`
            : item.reissued
              ? `Task ${item.taskId} already cancelled (${item.kind}): cancel receipt re-issued to ${item.to}.${reissuedFailure(item.to) !== undefined ? ` ${reissuedFailure(item.to)}` : ""}`
              : `Task ${item.taskId} already cancelled (${item.kind}): cancel receipt already present, nothing appended.`);
          const anyReissued = prepared.ownReissued || prepared.cascadeReceipts.some((item) => item.reissued);
          const wakeBack = wakeReceipt?.delivered ?? "mailbox";
          const wakeDeferred = wakeReceipt?.wakeDeferredReason;
          const incompleteWarning = prepared.cascadeIncomplete.length > 0
            ? `cascade incomplete: downstream task(s) ${prepared.cascadeIncomplete.join(", ")} remain pending; no automatic retry`
            : undefined;
          const warnings = [...(incompleteWarning !== undefined ? [incompleteWarning] : []), ...prepared.warnings];
          const wakeNotes = wakeByTarget.filter((item) => item.delivered !== "wake")
            .map((item) => `本次未唤醒：${item.to}${item.wakeDeferred !== undefined ? `（${item.wakeDeferred}）` : ""}${item.note !== undefined ? ` ${item.note}` : ""}`);
          return okResult(
            `${[ownLine, ...cascadeLines].join(" ")}${wakeNotes.length > 0 ? ` ${wakeNotes.join("; ")}` : ""}${warnings.length > 0 ? ` ${warnings.join("; ")}` : ""}`,
            {
              taskId: prepared.taskId, status: "cancelled", receiptReissued: anyReissued,
              receiptTo: prepared.createdBy, delivered: wakeBack,
              cascadeReceiptsReissued: prepared.cascadeReceipts.map(({ taskId, to, reissued }) => ({ taskId, to, reissued })),
              ...(prepared.cascadeIncomplete.length > 0 ? { cascadeIncomplete: prepared.cascadeIncomplete } : {}),
              ...(warnings.length > 0 ? { warnings } : {}),
              ...(wakeByTarget.length > 0 ? { wakeByTarget } : {}),
              ...(wakeDeferred !== undefined ? { wakeDeferred } : {}),
              ...(wakeReceipt?.startConfirmed !== undefined ? { startConfirmed: wakeReceipt.startConfirmed } : {}),
              ...(wakeReceipt?.wakeTiers !== undefined ? { wakeTiers: wakeReceipt.wakeTiers } : {}),
              ...(wakeReceipt?.wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
              ...(wakeReceipt?.failureEvidence !== undefined ? { failureEvidence: wakeReceipt.failureEvidence } : {}),
            },
          );
        }

        // 锁外唤醒 createdBy（§2.7-4）；取消者即 createdBy 时不自唤醒。
        // v0.9.6（V095-14）：wake 态回执带启动确认/三级指标/失败第三态结构化键。
        let delivered: "wake" | "mailbox" = "mailbox";
        let note: string | undefined;
        let wakeStartConfirmed: boolean | undefined;
        let wakeTiers: { spawnOk: "ok"; childAlive: "ok" | "no"; consumed: "pending" } | undefined;
        let wakeFailureSeen: boolean | undefined;
        let failureEvidence: string | undefined;
        if (prepared.createdBy !== me.agentKey && prepared.createdBySessionId !== null) {
          const sent = await attemptWake({
            stateRoot,
            teamId: me.teamId,
            toAgentKey: prepared.createdBy,
            toSessionId: prepared.createdBySessionId,
            workspace,
            reason: "cancel",
            receiptIds: [prepared.messageId],
            ticket: `收到 CrossChat 回执：task ${prepared.taskId} = cancelled（被 ${me.agentKey} 取消）`,
            env: deps.env,
          });
          delivered = sent.delivered;
          note = sent.note;
          wakeStartConfirmed = sent.startConfirmed;
          wakeTiers = sent.wakeTiers;
          wakeFailureSeen = sent.wakeFailureSeen;
          failureEvidence = sent.failureEvidence;
        }
        for (const item of prepared.deadlock?.wakePlan ?? []) {
          if (item.to === me.agentKey || item.sessionId === null) continue;
          try {
            await attemptWake({
              stateRoot,
              teamId: me.teamId,
              toAgentKey: item.to,
              toSessionId: item.sessionId,
              workspace,
              reason: "dependency-deadlock",
              receiptIds: item.receiptIds,
              ticket: `收到 CrossChat 回执：task 依赖的上游 ${prepared.taskId} = cancelled，其 pending 下游已被引擎解除（cancelled）`,
              env: deps.env,
            });
          } catch {
            // 唤醒失败不影响工具结果：邮箱回执兜底。
          }
        }
        const deadlockedCount = prepared.deadlock?.deadlocked.length ?? 0;
        const warnings = prepared.deadlock?.warnings ?? [];
        await refreshSnapshotBestEffort(stateRoot, me.teamId);
        await logEngineEvent(stateRoot, {
          event: "cancel",
          teamId: me.teamId,
          taskId: prepared.taskId,
          by: me.agentKey,
          receiptTo: prepared.createdBy,
          delivered,
          ...(deadlockedCount > 0 ? { deadlocked: deadlockedCount } : {}),
        });
        return okResult(`${renderCancel(prepared.taskId, me.agentKey, prepared.createdBy, delivered, wakeStartConfirmed, { startConfirmed: wakeStartConfirmed, wakeFailureSeen, failureEvidence })}${warnings.length > 0 ? ` ${warnings.join("; ")}` : ""}`, {
          taskId: prepared.taskId,
          status: "cancelled",
          cancelledBy: me.agentKey,
          receiptTo: prepared.createdBy,
          delivered,
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(wakeStartConfirmed !== undefined ? { startConfirmed: wakeStartConfirmed } : {}),
          ...(wakeTiers !== undefined ? { wakeTiers } : {}),
          ...(wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
          ...(failureEvidence !== undefined ? { failureEvidence } : {}),
          ...(deadlockedCount > 0
            ? { deadlocked: prepared.deadlock?.deadlocked.map((d) => ({ taskId: d.taskId, createdBy: d.createdBy, deadlockedBy: d.deadlockedBy, woken: d.woken, receiptDelivered: d.receiptDelivered })) }
            : {}),
          ...(note !== undefined ? { note } : {}),
        });
      });
    },

    async xc_lead_transfer(args, connectionKey) {
      return runTeamTool(async () => {
        const me = identityStore.require(connectionKey);
        const to = sanitizeKey(args.to);
        if (to === "") throw invalidParamsError(`name ${JSON.stringify(args.to)} sanitizes to an empty key`);
        const reason = sanitizeLeadReason(args.reason);
        if (to === me.agentKey) {
          throw invalidParamsError("transferring the lead role to yourself is a no-op");
        }
        const now = Date.now();

        const prepared = await withTeamLock(stateRoot, me.teamId, async () => {
          const team = await readTeam(stateRoot, me.teamId);
          if (team === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet; register first" });
          await requireCurrentMember(stateRoot, team, me, connectionKey, "team-axis");
          if (!team.members.some((m) => m.key === me.agentKey)) {
            throw new ToolError({
              error: "not_a_member",
              agentKey: me.agentKey,
              message: `"${me.agentKey}" is not a member; register first`,
            });
          }
          if (leadKeyOf(team) !== me.agentKey) {
            throw new ToolError({
              error: "not_lead",
              agentKey: me.agentKey,
              leadKey: leadKeyOf(team),
              message: `only the current lead ("${leadKeyOf(team)}") can transfer the role`,
            });
          }
          const target = team.members.find((m) => m.key === to);
          if (target === undefined || memberState(target) === "removed") {
            throw invalidParamsError(`transfer target "${to}" is not an active member of team "${team.teamId}"`);
          }
          team.leadKey = to;
          team.leadSince = now;
          pushLeadHistory(team, {
            event: "transfer",
            from: me.agentKey,
            to,
            ts: now,
            ...(reason === undefined ? {} : { reason }),
          });
          await writeTeam(stateRoot, team);
          const notice = createMessage(me.agentKey, to, JSON.stringify({
            type: "lead-transfer",
            teamId: me.teamId,
            from: me.agentKey,
            to,
            ...(reason === undefined ? {} : { reason }),
          }), { deliveryClaimedAt: now });
          try {
            await appendMailboxLocked(stateRoot, me.teamId, to, notice);
          } catch (err) {
            const payload = {
              error: "notice_delivery_failed", committed: true, action: "lead-transfer", missingNotice: "lead-transfer-notice",
              to,
              message: `主控已移交；通知未送达，用 xc_relay 告知。${String(err instanceof Error ? err.message : err)}`,
            };
            await logNoticeDeliveryFailed(stateRoot, payload, err);
            await logEngineEvent(stateRoot, {
              event: "lead-transfer", teamId: me.teamId, from: me.agentKey, to,
              ...(reason === undefined ? {} : { reason }), committed: true,
            });
            await refreshSnapshotBestEffort(stateRoot, me.teamId);
            throw new ToolError(payload);
          }
          return { to, noticeId: notice.id, toSessionId: target.sessionId };
        });

        const receipt = createMessage(me.agentKey, me.agentKey, JSON.stringify({
          type: "lead-transfer", teamId: me.teamId, from: me.agentKey, to: prepared.to, status: "completed",
        }), { deliveryClaimedAt: Date.now() });
        const warnings: string[] = [];
        try {
          await appendMailbox(stateRoot, me.teamId, me.agentKey, receipt);
        } catch (error) {
          warnings.push(`receipt to self not delivered: ${String(error instanceof Error ? error.message : error)}`);
        }
        // v0.9.6（V095-14）：wake 态回执带启动确认/三级指标/失败第三态结构化键。
        let delivered: "wake" | "mailbox" = "mailbox";
        let note: string | undefined;
        let wakeStartConfirmed: boolean | undefined;
        let wakeTiers: { spawnOk: "ok"; childAlive: "ok" | "no"; consumed: "pending" } | undefined;
        let wakeFailureSeen: boolean | undefined;
        let failureEvidence: string | undefined;
        if (prepared.toSessionId !== null && prepared.toSessionId !== "") {
          const sent = await attemptWake({
            stateRoot,
            teamId: me.teamId,
            toAgentKey: prepared.to,
            toSessionId: prepared.toSessionId,
            workspace,
            reason: "lead-transfer",
            receiptIds: [prepared.noticeId],
            ticket: `收到 CrossChat lead 移交：${me.agentKey} → ${prepared.to}，你现在分别是本队的队长（元数据角色）`,
            env: deps.env,
          });
          delivered = sent.delivered;
          note = sent.note ?? note;
          wakeStartConfirmed = sent.startConfirmed;
          wakeTiers = sent.wakeTiers;
          wakeFailureSeen = sent.wakeFailureSeen;
          failureEvidence = sent.failureEvidence;
        }
        await refreshSnapshotBestEffort(stateRoot, me.teamId);
        await logEngineEvent(stateRoot, {
          event: "lead-transfer",
          teamId: me.teamId,
          from: me.agentKey,
          to: prepared.to,
          ...(reason === undefined ? {} : { reason }),
          messageId: prepared.noticeId,
        });
        return okResult(renderLeadTransfer(me.agentKey, prepared.to, delivered, wakeStartConfirmed, warnings, { startConfirmed: wakeStartConfirmed, wakeFailureSeen, failureEvidence }), {
          teamId: me.teamId,
          from: me.agentKey,
          to: prepared.to,
          leadSince: now,
          messageId: prepared.noticeId,
          delivered,
          ...(wakeStartConfirmed !== undefined ? { startConfirmed: wakeStartConfirmed } : {}),
          ...(wakeTiers !== undefined ? { wakeTiers } : {}),
          ...(wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
          ...(failureEvidence !== undefined ? { failureEvidence } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      });
    },

    async xc_lead_release(_args, connectionKey) {
      return runTeamTool(async () => {
        const me = identityStore.require(connectionKey);
        const now = Date.now();
        const out = await withTeamLock(stateRoot, me.teamId, async () => {
          const team = await readTeam(stateRoot, me.teamId);
          if (team === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
          requireCurrentMemberRead(team, me, "lead-release");
          if (leadKeyOf(team) !== me.agentKey) {
            throw new ToolError({
              error: "not_lead",
              agentKey: me.agentKey,
              leadKey: leadKeyOf(team),
              message: `only the current lead ("${leadKeyOf(team)}") can release the role`,
            });
          }
          if (team.leadKey === undefined) {
            return { released: false, alreadyDefault: true };
          }
          delete team.leadKey;
          delete team.leadSince;
          pushLeadHistory(team, { event: "release", from: me.agentKey, to: null, ts: now });
          await writeTeam(stateRoot, team);
          return { released: true, alreadyDefault: false };
        });
        await refreshSnapshotBestEffort(stateRoot, me.teamId);
        await logEngineEvent(stateRoot, {
          event: "lead-release",
          teamId: me.teamId,
          from: me.agentKey,
          released: out.released,
        });
        return okResult(renderLeadRelease(out.released, me.teamId), {
          teamId: me.teamId,
          from: me.agentKey,
          released: out.released,
          ...(out.alreadyDefault ? { alreadyDefault: true } : {}),
        });
      });
    },
  };
}

// ---------------------------------------------------------------------------
// xc_team：action 分发（§1.2 T8）
// ---------------------------------------------------------------------------

/** xc_team 的 action 载荷（按 action 收窄；未用字段忽略）。 */
export type TeamActionArgs = {
  action: "init" | "transfer" | "release" | "member-add" | "member-stop" | "idle" | "cancel" | "unblock" | "checkpoint" | "compact";
  takeover?: boolean;
  to?: string;
  name?: string;
  model?: string;
  reasoningLevel?: string;
  note?: string;
  contextChars?: number;
  // v0.10.0（组 D / G-25）：action=member-add 的职能声明（可选；同 xc_identify duty）。
  duty?: string;
  // v0.10.1（G-26）：action=member-add 的压缩退出开关；action=compact 的强压开关。
  compact?: boolean;
  force?: boolean;
  reason?: string;
  taskId?: string;
  summary?: string;
  idleReason?: (typeof IDLE_REASONS)[number];
  completedTaskId?: string;
  completedStatus?: string;
  failureReason?: string;
  result?: string;
  archive?: boolean;
  unblockNote?: string;
};

/**
 * v0.8.0（A1，DESIGN-V0.8.md §3）：`xc_team({action:"checkpoint", note?})`——服务端
 * 直接落盘 7 章检查点（front-matter + 身份/我的任务/待领池/journal/未读/建议下一步/note）。
 *
 * 权限：`identityStore.require`（未注册连接拒，与所有成员动作一致）；**不设 lead 闸**——
 * 每个成员只能写自己的 `<root>/checkpoints/<自己>/` 目录，没有越权面。
 * 前置：team.json 不存在 → `no_team`（tools-read.ts 同族）；成员不在花名册 → 仍可写，
 * 「身份」章如实记 `(not on roster)`（不阻断——检查点的价值是落盘）。
 * 副作用面：**只写 `checkpoints/<me>/`**——不写 team.json、不进邮箱、不唤醒、
 * 不改任务状态机；仅在提交段持团队锁复验身份与写盘。读路径无锁（§2.7-5 纪律）。
 * 容量采样失败 → payload `capacity: null` + front-matter `level: UNKNOWN`（不谎报水位）。
 */
export async function handleTeamCheckpoint(deps: ToolDeps, args: { note?: string }, connectionKey: string): Promise<ToolResult> {
  return runTeamTool(async () => {
    // 绑定查找只用于路由采样目录；真正授权在团队锁内的提交段复验。
    const me = identityStore.require(connectionKey);
    const now = Date.now();
    const team = await readTeam(deps.stateRoot, me.teamId);
    if (team === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
    // v0.10.13：在任何慢采样之前按当前成员身份拒绝被接管淘汰的旧会话（identity_stale）——
    // 旧实现先跑完 git/邮箱/容量采样、读到新持有者的邮箱，才在锁内被拒。
    requireCurrentMemberRead(team, me, "team-axis");
    const openTasksForSampling = memberOpenTasks(team.tasks, me.agentKey);
    // 所有可能慢的采样都在锁外完成。检查点因此是近似快照：宁可未读/容量/journal
    // 稍旧，也不能让身份校验与写盘之间再出现慢操作。持久检查点不列路径，故不采样
    // 整仓 git stash list（交接包保留这一步）；工作区与状态根没有目录关系时不采样。
    const worktreeWorkspacePath = worktreeWorkspace(deps.stateRoot, deps.workspace);
    const worktree = worktreeWorkspacePath === undefined
      ? { kind: 'workspace-unrelated' as const }
      : await readWorktreeFacts(worktreeWorkspacePath, { includeStash: false });
    // 未读读取失败 → 第 5 章如实记「（未读读取失败）」+ payload warnings[]（§3.6），
    // 不让邮箱读取问题毁掉整份检查点。
    const warnings: string[] = [];
    let unreadMessages: TeamMessage[];
    let unreadError: string | undefined;
    try {
      // v0.9.8（组 O D7/V097-21）：第 5 章未读与全部观测面同一判据（未读 ∧ 未丢弃 ∧
      // isCurrentMail，core/checkpoint.ts currentUnreadMessages 单一真源）——旧实现
      // readUnreadMailbox 不过新鲜度裁决，checkpoint 会发布与 panel/status/板面
      // 矛盾的未读数（V097-21：观测四面 0、checkpoint 2）。
      unreadMessages = urgentFirst(currentUnreadMessages(team, await readMailbox(deps.stateRoot, me.teamId, me.agentKey)));
    } catch (err) {
      unreadMessages = [];
      unreadError = err instanceof Error ? err.message : String(err);
      warnings.push(`unread read failed: ${unreadError}`);
    }
    const unread = unreadMessages.map(checkpointUnreadRef);
    // journal 尾部读取是慢 I/O：锁外按预读任务板采样，锁内只做重读任务板/身份复验/写盘。
    const journalTails = await Promise.all(
      openTasksForSampling.slice(0, CHECKPOINT_JOURNAL_MAX_TASKS).map((t) => readTaskJournalTail(deps.stateRoot, t.id)),
    );
    // C3 容量采样（与 overview 同款惰性采样 + 判定；失败只降级为 UNKNOWN，不阻断写盘）。
    let capacity: CapacityView | null = null;
    try {
      const sample = await sampleCapacityWithoutCache(deps.env, capacityCacheFile(deps.stateRoot), now);
      capacity = capacityViewOf(sample, judgeCapacity(sample, deps.env));
    } catch {
      capacity = null;
    }
    const stallMs = stallThresholdMs(deps.env, staleThresholdMsFromEnv(deps.env)).ms;

    let result: CheckpointWriteResult;
    let lockedOpenTasks = openTasksForSampling;
    let writeFailure: { cause: unknown } | undefined;
    try {
      result = await withTeamLock(deps.stateRoot, me.teamId, async () => {
        // 提交段只做锁内重读任务板、当前持有者校验与立即写盘；采样数据有意保留为
        // 校验前的近似快照，任务板派生内容（我的任务/待领池/依赖/身份）一律取锁内版本。
        const currentTeam = await readTeam(deps.stateRoot, me.teamId);
        if (currentTeam === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
        requireCurrentMemberRead(currentTeam, me, "team-axis");
        const currentMember = currentTeam.members.find((m) => m.key === me.agentKey);
        const currentOpenTasks = memberOpenTasks(currentTeam.tasks, me.agentKey);
        const currentPool = sortTasksForBoard(currentTeam.tasks.filter((t) => t.status === "pending"));
        lockedOpenTasks = currentOpenTasks;
        try {
          return await writeCheckpoint(deps.stateRoot, {
            agentKey: me.agentKey,
            teamId: me.teamId,
            // v0.8.1（29 红队 M05 修复）：lead 渲染跨面同源——team.leadKey 缺省时 founder
            // 读作 lead（core/teamstate.ts leadKeyOf；types.ts 的 TeamState.leadKey 注释
            // 与 DESIGN-V0.2 §6.1 的公开口径）。此前直读 team.leadKey ?? null，无显式 lead
            // 时 front-matter/身份章渲染 `(none)`，而 status/team 视图展示 founder——
            // 同一团队两个答案（且 handoff 同时 isLead:true 自相矛盾）。
            leadKey: leadKeyOf(currentTeam) ?? null,
            member: currentMember === undefined
              ? null
              : { role: currentMember.role, state: memberState(currentMember), sessionId: currentMember.sessionId, lastSeen: currentMember.lastSeen },
            openTasks: currentOpenTasks,
            allTasks: currentTeam.tasks,
            pool: currentPool,
            unread,
            unreadTotal: unread.length,
            ...(unreadError !== undefined ? { unreadError } : {}),
            capacity,
            stallThresholdMs: stallMs,
            journalTails,
            ...(args.note !== undefined ? { note: args.note } : {}),
            now,
            worktree,
          }, { deferMaintenance: true });
        } catch (cause) {
          writeFailure = { cause };
          throw cause;
        }
      });
    } catch (err) {
      if (writeFailure === undefined) throw err; // 身份/锁错误保持原语义，不改写成检查点写失败。
      const message = writeFailure.cause instanceof Error ? writeFailure.cause.message : String(writeFailure.cause);
      let path: string | undefined;
      try {
        path = checkpointFile(deps.stateRoot, me.agentKey, checkpointStamp(now));
      } catch {
        path = undefined; // 段闸拒绝（防御纵深）→ 不带 path
      }
      await logEngineEvent(deps.stateRoot, {
        event: "checkpoint-write-failed",
        teamId: me.teamId,
        agentKey: me.agentKey,
        ...(path !== undefined ? { path } : {}),
        error: message,
      });
      throw new ToolError({
        error: "checkpoint_write_failed",
        message,
        ...(path !== undefined ? { path } : {}),
      });
    }
    // 锁外维护：滚动删除超帽份数 + 残留 .tmp 清扫（写盘已成功；维护失败只披露不阻断）。
    const maintenance = await maintainCheckpointDir(deps.stateRoot, me.agentKey);
    result = { ...result, ...maintenance };

    await logEngineEvent(deps.stateRoot, {
      event: "checkpoint",
      teamId: me.teamId,
      agentKey: me.agentKey,
      path: result.path,
      bytes: result.bytes,
      openTasks: result.openTasks,
      unread: result.unread,
      pruned: result.pruned,
    });
    if (result.pruneError !== undefined) {
      // 滚动删除失败不阻断已成功的写入：写盘事实保持成功，删除失败单独审计 + payload 披露。
      await logEngineEvent(deps.stateRoot, {
        event: "checkpoint-prune-failed",
        teamId: me.teamId,
        agentKey: me.agentKey,
        path: result.path,
        pruned: result.pruned,
        pruneError: result.pruneError,
      });
    }
    // v0.9.3（C3）：journal 体积超限未读入——检查点第 4 章只留占位，此处把同一条 warning
    // 透出到 payload `warnings[]`（与 unread 读取失败同渠道；§14.1 既有可选键，不增键）。
    if (result.journalSkips !== undefined && result.journalSkips.length > 0) {
      warnings.push(
        `journal 读入被跳过：超过 ${CHECKPOINT_JOURNAL_MAX_BYTES / 1048576} MiB 体积上限`
        + `（task ${result.journalSkips.join(", ")}）——请切分/归档该 journal 后再写检查点`,
      );
    }
    // v0.8.1（C1-B01）：排他落盘实际撞名进位——同毫秒并发的可见信号（payload 不加键：
    // §14.1 冻结形状不增不减，披露走审计事件）。
    if (result.stampCollisions !== undefined && result.stampCollisions > 0) {
      await logEngineEvent(deps.stateRoot, {
        event: "checkpoint-stamp-collision",
        teamId: me.teamId,
        agentKey: me.agentKey,
        path: result.path,
        stamp: result.stamp,
        bumped: result.stampCollisions,
      });
    }
    // v0.8.1（C1-B02）：被杀进程残留 .tmp 的清扫披露（清到才记；失败同样只审计）。
    if (result.tmpRemoved !== undefined && result.tmpRemoved > 0) {
      await logEngineEvent(deps.stateRoot, {
        event: "checkpoint-tmp-swept",
        teamId: me.teamId,
        agentKey: me.agentKey,
        removed: result.tmpRemoved,
      });
    }
    if (result.tmpSweepError !== undefined) {
      await logEngineEvent(deps.stateRoot, {
        event: "checkpoint-tmp-sweep-failed",
        teamId: me.teamId,
        agentKey: me.agentKey,
        error: result.tmpSweepError,
      });
    }
    const level = result.capacity?.level ?? "UNKNOWN";
    return okResult(
      `Checkpoint written: ${result.path} (${result.bytes} bytes, ${result.openTasks} open task(s), ${result.unread} unread, capacity ${level}).`,
      {
        path: result.path,
        createdAt: result.createdAt,
        tasks: lockedOpenTasks.map((t) => ({ taskId: t.id, status: t.status })),
        unread: result.unread,
        capacity: result.capacity,
        bytes: result.bytes,
        pruned: result.pruned,
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(result.pruneError !== undefined ? { pruneError: result.pruneError } : {}),
        ...(result.worktree !== undefined ? { worktree: result.worktree } : {}),
      },
    );
  });
}

/** unblock 权限闸：lead、任务创建者或该任务认领者（§1.2 T8 权限矩阵）。 */
export async function handleTeamUnblock(deps: ToolDeps, args: { taskId: string; unblockNote?: string }, connectionKey: string): Promise<ToolResult> {
  return runTeamTool(async () => {
    const me = identityStore.require(connectionKey);
    const prepared = await withTeamLock(deps.stateRoot, me.teamId, async () => {
      const team = await readTeam(deps.stateRoot, me.teamId);
      if (team === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
      await requireCurrentMember(deps.stateRoot, team, me, connectionKey, "team-axis");
      if (!team.members.some((m) => m.key === me.agentKey)) {
        throw new ToolError({
          error: "not_a_member",
          agentKey: me.agentKey,
          message: `"${me.agentKey}" is not a member of team "${team.teamId}"`,
        });
      }
      const task = getTask(team, args.taskId);
      if (task === undefined) throw invalidParamsError(`unknown task "${args.taskId}"`);
      const isLead = team.leadKey !== undefined ? team.leadKey === me.agentKey : team.founderKey === me.agentKey;
      const isCreator = task.createdBy === me.agentKey;
      const isClaimant = task.assignee === me.agentKey;
      if (!isLead && !isCreator && !isClaimant) {
        throw new ToolError({
          error: "not_authorized",
          taskId: task.id,
          // v0.8.1（M05 收口）：同 cancel 闸——payload leadKey 与 isLead 门闸（founder
          // 兜底）及 message 文案同源，不再无显式 lead 时给 null 而门闸认 founder。
          leadKey: leadKeyOf(team) ?? null,
          createdBy: task.createdBy,
          assignee: task.assignee,
          message: `unblock is allowed for the lead ("${team.leadKey ?? team.founderKey}"), the task creator ("${task.createdBy}") or the claimant ("${task.assignee ?? "none"}") only`,
        });
      }
      // 时刻必须在团队锁内、读完任务板之后取；锁外旧 now 可能早于等待期间落盘的认领。
      let now = Date.now();
      const back = task.preBlockedStatus ?? "pending";
      // v0.10.10（恢复排队与直接唤醒）：成员名下已有别的执行单（claimed/in_progress）
      // 时，恢复默认**排队**——目标态落 claimed（未开工），回执与通知带 queuedBehind
      //（orderedExecutingTasks 的确定顺序，本任务除外）；成员可显式 xc_report(in_progress)
      // 并行推进。冲不冲突由主控与成员判断，插件不做冲突检测。
      let queuedBehind: string[] | undefined;
      if (
        task.assignee !== null
        && (back === "claimed" || back === "in_progress")
        && orderedExecutingTasks(team.tasks, task.assignee).some((t) => t.id !== task.id)
      ) {
        const queuedTasks = orderedExecutingTasks(team.tasks, task.assignee)
          .filter((t) => t.id !== task.id);
        queuedBehind = queuedTasks.map((t) => t.id);
        // 排队单的进入时刻不得早于它后面的任务：取其中最晚的进入已认领时刻作为下界。
        const latestQueuedEnterTs = Math.max(0, ...queuedTasks.map((queued) => {
          for (let i = queued.history.length - 1; i >= 0; i -= 1) {
            const entry = queued.history[i]!;
            if (entry.event === "claimed" || entry.event === "unblocked->claimed") return entry.ts;
          }
          return 0;
        }));
        // 同刻仍按任务号字典序，故排队单必须严格晚于前单，才能稳定排在其后。
        now = now > latestQueuedEnterTs ? now : latestQueuedEnterTs + 1;
      }
      const err = unblockTask(task, now, { by: me.agentKey, ...(queuedBehind !== undefined ? { queue: true } : {}) });
      if (err === "restore_target_invalid") {
        // 防御分支：恢复目标缺失或非法（手工编辑/宽容读取丢弃）——按回池的字段口径清
        // 干净（属主、尝试号、指定受领），不再留「状态 pending 而字段还在」的半恢复形态。
        revokeAttempt(task, { by: me.agentKey, now, event: "unblocked-repool" });
        clearBlockedMarkers(task);
        await writeTeam(deps.stateRoot, team);
        return {
          taskId: task.id,
          status: task.status,
          unblockedBy: me.agentKey,
          assignee: null,
          messageId: undefined,
          toSessionId: null,
          repooled: true as const,
        };
      }
      if (err !== undefined) {
        throw new ToolError({
          error: err,
          taskId: task.id,
          status: task.status,
          message: `task ${task.id} is ${task.status}; only blocked tasks can be unblocked`,
        });
      }
      await writeTeam(deps.stateRoot, team);
      // unblock-notice 帧回投认领者（复用既有帧型；排队时正文多一个 queuedBehind）。
      const assignee = task.assignee;
      let messageId: string | undefined;
      if (assignee !== null) {
        const notice = createMessage(me.agentKey, assignee, JSON.stringify({
          type: "unblock-notice",
          teamId: me.teamId,
          taskId: task.id,
          unblockedBy: me.agentKey,
          ...(queuedBehind !== undefined ? { queuedBehind } : {}),
          ...(args.unblockNote !== undefined ? { unblockNote: args.unblockNote } : {}),
        }), { taskId: task.id, deliveryClaimedAt: now });
        try {
          await appendMailboxLocked(deps.stateRoot, me.teamId, assignee, notice);
        } catch (err) {
          const restored = queuedBehind !== undefined
            ? `已恢复并排在任务 ${queuedBehind.join(", ")} 之后`
            : `已恢复到 ${task.status}`;
          const payload = {
            error: "notice_delivery_failed", committed: true, action: "team-unblock", missingNotice: "unblock-notice",
            taskId: task.id, status: task.status, to: assignee,
            ...(queuedBehind !== undefined ? { queuedBehind } : {}),
            message: `任务 ${task.id} ${restored}；解除通知未送达；用 xc_relay 告知成员，或等看门狗补醒、成员自己查板。${String(err instanceof Error ? err.message : err)}`,
          };
          await logNoticeDeliveryFailed(deps.stateRoot, payload, err);
          await logEngineEvent(deps.stateRoot, {
            event: "unblock", teamId: me.teamId, taskId: task.id, by: me.agentKey,
            status: task.status, delivered: "skipped", committed: true,
            ...(queuedBehind !== undefined ? { queuedBehind } : {}),
          });
          await refreshSnapshotBestEffort(deps.stateRoot, me.teamId);
          throw new ToolError(payload);
        }
        messageId = notice.id;
      }
      return {
        taskId: task.id,
        status: task.status,
        unblockedBy: me.agentKey,
        assignee,
        messageId,
        // 空串会话号按无会话号处理（唤醒门 no-session-id；与看门狗的空串判 null 同口径）。
        toSessionId: assignee !== null
          ? ((memberRow) => (memberRow !== undefined && memberRow.sessionId !== "" ? memberRow.sessionId : null))(team.members.find((m) => m.key === assignee))
          : null,
        ...(queuedBehind !== undefined ? { queuedBehind } : {}),
      };
    });

    // 锁外尽力唤醒认领者。v0.10.10（恢复排队与直接唤醒）：直接唤醒门去掉「开放任务数
    // 为 0」（恢复的任务本身就是开放任务，旧门恒 skipped）——按固定次序判真实原因：
    // 回池/无通知 → no-notice/repooled；无会话号 → no-session-id；供给中/已失效 →
    // member-state；成员回合进行中 → turn-running（通知留箱，看门狗按既有宽口径补醒）；
    // 都不命中才 attemptWake。v0.9.6（V095-14）：wake 态回执带启动确认/三级指标/失败
    // 第三态结构化键。
    let delivered: "wake" | "mailbox" | "skipped" = "skipped";
    let wakeSkipped: "no-notice" | "repooled" | "no-session-id" | "member-state" | "turn-running" | "rebound" | undefined;
    let memberStateSkipText: string | undefined;
    let wakeStartConfirmed: boolean | undefined;
    let wakeTiers: { spawnOk: "ok"; childAlive: "ok" | "no"; consumed: "pending" } | undefined;
    let wakeFailureSeen: boolean | undefined;
    let failureEvidence: string | undefined;
    if (prepared.repooled === true) {
      wakeSkipped = "repooled";
    } else if (prepared.assignee === null || prepared.messageId === undefined) {
      wakeSkipped = "no-notice";
    } else if (prepared.toSessionId === null) {
      wakeSkipped = "no-session-id";
    } else {
      const team = await readTeam(deps.stateRoot, me.teamId);
      const memberRecord = team?.members.find((m) => m.key === prepared.assignee);
      if (memberRecord !== undefined && memberRecord.sessionId !== prepared.toSessionId) {
        wakeSkipped = "rebound";
      } else if (memberRecord === undefined) {
        wakeSkipped = "member-state";
        memberStateSkipText = "成员已不在板上";
      } else if (blocksWake(memberState(memberRecord))) {
        wakeSkipped = "member-state";
        memberStateSkipText = memberState(memberRecord) === "removed" ? "成员已移除" : "成员供给中或已失效";
      } else {
        // 与派单忙闲闸第二项同源（liveness.sessionTurnInProgress：running 自述 ∧ 时刻可信）。
        let record;
        try {
          record = await readSession(deps.stateRoot, prepared.toSessionId);
        } catch {
          record = undefined; // 记录缺失/损坏按空闲处理（与派单忙闸同口径，不猜进程状态）
        }
        if (sessionTurnInProgress(record, Date.now())) {
          wakeSkipped = "turn-running";
        } else {
          const sent = await attemptWake({
            stateRoot: deps.stateRoot,
            teamId: me.teamId,
            toAgentKey: prepared.assignee,
            toSessionId: prepared.toSessionId,
            workspace: deps.workspace,
            reason: "unblock",
            receiptIds: [prepared.messageId],
            ticket: `收到 CrossChat 解除通知：task ${prepared.taskId} 已解除阻塞（by ${me.agentKey}）${args.unblockNote !== undefined ? `——${args.unblockNote}` : ""}`,
            env: deps.env,
          });
          delivered = sent.delivered;
          wakeStartConfirmed = sent.startConfirmed;
          wakeTiers = sent.wakeTiers;
          wakeFailureSeen = sent.wakeFailureSeen;
          failureEvidence = sent.failureEvidence;
        }
      }
    }
    await logEngineEvent(deps.stateRoot, {
      event: "unblock",
      teamId: me.teamId,
      taskId: prepared.taskId,
      by: me.agentKey,
      status: prepared.status,
      delivered,
      ...(wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
      ...(prepared.repooled === true ? { repooled: true } : {}),
    });
    // v0.10.10：解除提交后、返回之前锁外刷一次快照（观测面 best-effort）——恢复排队
    // 改变了单槽指针（openTaskId），快照不再等下一次查板才更新。
    await refreshSnapshotBestEffort(deps.stateRoot, me.teamId);
    // v0.9.6（O3/B2）+ v0.10.10：回执措辞按实际发生的事分流——wake → 启动两态措辞；
    // mailbox → 已落邮箱、本次未唤醒；skipped 按五种真实原因（no-notice/repooled/no-session-id/
    // member-state/turn-running）如实写，不许被读成「已投递」。
    const unblockNoticeText = delivered === "skipped"
      ? wakeSkipped === "repooled" || wakeSkipped === "no-notice"
        ? "无通知可投（任务回待领池，没有认领者通知）；未尝试唤醒"
        : wakeSkipped === "no-session-id"
          ? "已入箱（未尝试唤醒：成员没有会话号；pull 兜底）"
          : wakeSkipped === "member-state"
            ? `已入箱（未尝试唤醒：${memberStateSkipText ?? "成员状态挡唤醒"}）`
            : wakeSkipped === "rebound"
              ? "已入箱（未尝试唤醒：该花名已换人）"
              : wakeSkipped === "turn-running"
                ? "已入箱（未尝试唤醒：成员回合进行中）"
                : "已入箱（未尝试唤醒）"
      : renderDeliveryOutcome(delivered, wakeStartConfirmed, { startConfirmed: wakeStartConfirmed, wakeFailureSeen, failureEvidence });
    if (prepared.repooled === true) {
      return okResult(
        `Task ${prepared.taskId} had no valid restore target and was returned to the pending pool (assignee, attempt and recipient reservation cleared); no notice, no wake.`,
        {
          taskId: prepared.taskId,
          status: prepared.status,
          unblockedBy: me.agentKey,
          delivered,
          repooled: true,
          wakeSkipped,
          ...(wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
          ...(args.unblockNote !== undefined ? { unblockNote: args.unblockNote } : {}),
        },
      );
    }
    const actionText = prepared.queuedBehind !== undefined
      ? `Task ${prepared.taskId} unblocked and queued behind ${prepared.queuedBehind.join(", ")} (status=claimed, not started; the member may xc_report(in_progress) to run it in parallel)`
      : `Task ${prepared.taskId} unblocked (status=${prepared.status})`;
    return okResult(
      `${actionText}; notice ${unblockNoticeText}.`,
      {
        taskId: prepared.taskId,
        status: prepared.status,
        unblockedBy: me.agentKey,
        delivered,
        ...(wakeSkipped !== undefined ? { wakeSkipped } : {}),
        ...(prepared.queuedBehind !== undefined ? { queuedBehind: prepared.queuedBehind } : {}),
        ...(wakeStartConfirmed !== undefined ? { startConfirmed: wakeStartConfirmed } : {}),
        ...(wakeTiers !== undefined ? { wakeTiers } : {}),
        ...(wakeFailureSeen === true ? { wakeFailureSeen: true } : {}),
        ...(failureEvidence !== undefined ? { failureEvidence } : {}),
        ...(args.unblockNote !== undefined ? { unblockNote: args.unblockNote } : {}),
      },
    );
  });
}

// ---------------------------------------------------------------------------
// v0.10.1（G-26）：action=compact —— 主控代成员会话执行上下文压缩
// ---------------------------------------------------------------------------

/** 检查点新鲜度缺省窗（分钟；任务书契约 N=30）。 */
export const COMPACT_CHECKPOINT_MAX_AGE_MIN_DEFAULT = 30;

/**
 * v0.10.1（对抗检验 3a/3b）：检查点时刻的**未来容差**（ms）——`latestCheckpoint` 的
 * `createdAt`（front-matter 优先、mtime 回退）晚于 now 超过它即判**不可信时刻**：
 * 负年龄会让「now - createdAt ≤ 窗宽」恒真、过期检查点恒判新鲜。
 * 触发面有两条：① 伪造 front-matter / utimes（同机伪造前提）；② **无伪造触发**——
 * 检查点写入后系统时钟回拨超窗宽，旧文件的时刻读成未来。与同仓纪律对齐：
 * `types.ts LIVENESS_TS_FUTURE_SKEW_MS`（活性时刻的未来容差）与 compact 标记
 * `compactInProgressAt` 的 -60s 容差同款口径（60s 足够吸收正常时钟毛刺）。
 */
export const CHECKPOINT_TS_FUTURE_SKEW_MS = 60_000;

/** 闸 6 的时刻可信性判据（纯函数，测试锚点）：createdAt 早于 now 至多容差内 → 可信。 */
export function checkpointAgeTrustworthy(createdAt: number, now: number): boolean {
  return now - createdAt >= -CHECKPOINT_TS_FUTURE_SKEW_MS;
}

/** 检查点新鲜度环境变量（可选；非正数/非有限值回落缺省，防御同 maxMembersFromEnv）。 */
export function compactCheckpointMaxAgeMinutes(env: NodeJS.ProcessEnv, fallback = COMPACT_CHECKPOINT_MAX_AGE_MIN_DEFAULT): number {
  const raw = env["XC_COMPACT_CHECKPOINT_MAX_AGE_MIN"];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 缺省压缩说明（任务书契约原文；给了 note 就不用它）。 */
export const DEFAULT_COMPACT_INSTRUCTIONS =
  "这是主控发起的上下文压缩。摘要必须保留：当前任务与验收标准、已完成与未完成项、关键文件路径与已知的坑、下一步。";

/** force 前缀（任务书契约原文）。 */
const COMPACT_FORCE_PREFIX = "该成员未落新检查点——";

/** 组装传给宿主的压缩说明：note 优先；force 时加前缀（纯函数，测试锚点）。 */
export function buildCompactInstructions(note: string | undefined, force: boolean | undefined): string {
  const body = note !== undefined && note.trim() !== "" ? note : DEFAULT_COMPACT_INSTRUCTIONS;
  return force === true ? `${COMPACT_FORCE_PREFIX}${body}` : body;
}

/**
 * v0.10.1（评审 F7）：压缩结束后的补唤醒——压缩窗口内到达的消息被 wake.ts 的
 * compactInProgressAt 闸跳过（只入箱不 spawn），压缩结束后若无人补发唤醒，成员可能
 * 长期带未读闲置（「压缩结束后照常唤醒」此前无机制支撑）。本函数对「超出压缩前
 * 未读基线」的未读消息尽力补发一次 attemptWake（scene `compact-resume`）；
 * attemptWake 自身的闸（成员状态/分层/在途/容量）照常生效——被闸挡下也只是落邮箱，
 * pull 兜底不丢消息。best-effort：读失败/唤醒失败一律不抛（不得掩盖压缩本身的结果）。
 *
 * 基线口径：只补**压缩窗口内到达**的消息（超出 baselineUnreadIds 的未读）；压缩前
 * 就已未读的消息属既有状态，由派单回执/看门狗补醒等既有机制负责（不在这里重复补）。
 * excludeIds：本函数不该当作「新到消息」的 id（保留给显式排除项）。
 */
type CompactCatchUpResult = {
  messageIds: string[];
  delivered: "wake" | "mailbox";
  warning?: string;
  residualMarkClear?: "cleared" | "not-cleared" | "failed" | "not-needed";
};

/** Engine provision receipts are pull-only notifications even though legacy wire parsing calls them chat. */
function isProvisionReceiptNotification(team: TeamState, message: TeamMessage): boolean {
  if (message.from !== "engine") return false;
  try {
    const frame: unknown = JSON.parse(message.content);
    if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return false;
    const value = frame as Record<string, unknown>;
    return value["type"] === "member-provision-receipt"
      && value["teamId"] === team.teamId
      && typeof value["name"] === "string" && value["name"] !== ""
      && (value["state"] === "ready" || value["state"] === "failed")
      && typeof value["at"] === "number";
  } catch {
    return false;
  }
}

function compactCatchUpMessageIds(
  team: TeamState,
  messages: readonly TeamMessage[],
  baselineUnreadIds: ReadonlySet<string>,
  excludeIds: ReadonlySet<string>,
): string[] {
  return messages
    .filter((message) => {
      if (baselineUnreadIds.has(message.id) || excludeIds.has(message.id) || !isCurrentMail(team, message)) return false;
      const frame = classifyFrame(message.content);
      if (isProvisionReceiptNotification(team, message)) return false;
      // Notifications, approvals and transfer receipts stay pull-only.
      return frame.kind === "chat" || !["tool_request", "tool_result", "approval_request", "approval_result"].includes(frame.frameType ?? "");
    })
    .map((message) => message.id);
}

async function compactWindowMessages(
  stateRoot: string,
  teamId: string,
  toAgentKey: string,
  baselineUnreadIds: ReadonlySet<string> | undefined,
  excludeIds: ReadonlySet<string>,
): Promise<{ ids: string[]; unknown: boolean; error?: string }> {
  if (baselineUnreadIds === undefined) return { ids: [], unknown: true };
  try {
    const team = await readTeam(stateRoot, teamId);
    if (team === undefined) return { ids: [], unknown: true, error: "团队板缺失，无法确认窗口消息" };
    const ids = compactCatchUpMessageIds(
      team, await readUnreadMailbox(stateRoot, teamId, toAgentKey), baselineUnreadIds, excludeIds,
    );
    return { ids, unknown: false };
  } catch (error) {
    return { ids: [], unknown: true, error: String(error instanceof Error ? error.message : error) };
  }
}

async function catchUpWakeAfterCompact(
  stateRoot: string,
  teamId: string,
  toAgentKey: string,
  toSessionId: string,
  workspace: string,
  env: NodeJS.ProcessEnv,
  baselineUnreadIds: ReadonlySet<string> | undefined,
  excludeIds: ReadonlySet<string>,
  finishedNote: string,
  byAgentKey: string,
  compactTarget?: CompactObject,
  finishedOperation?: { operationId: string; markedAt: number },
  residualMark = false,
): Promise<CompactCatchUpResult | undefined> {
  const recoveryWarnings: string[] = [];
  let clearWarning: string | undefined;
  let residualMarkClear: CompactCatchUpResult["residualMarkClear"] = "not-needed";
  // Retry this operation's failed clear even when the window has no new mail.
  // Otherwise a successful compact can leave its own fresh mark blocking wakes.
  if (residualMark && compactTarget !== undefined && finishedOperation !== undefined) {
    try {
      clearWarning = await withTeamLock(stateRoot, teamId, async () => {
        const team = await readCompactTeam(stateRoot, teamId);
        const row = team?.members.find((entry) => entry.key === compactTarget.key);
        if (row === undefined || !compactObjectMatches(row, compactTarget)
          || row.compactInProgressAt !== finishedOperation.markedAt
          || row.compactOperationId !== finishedOperation.operationId) {
          residualMarkClear = "not-cleared";
          return "本次残留压缩标记未解除：对象、供给代次或操作号已变化；未越过其他操作的标记；消息保留在邮箱，需拉取。";
        }
        delete row.compactInProgressAt;
        delete row.compactOperationId;
        await writeTeam(stateRoot, team!);
        residualMarkClear = "cleared";
        return undefined;
      });
    } catch (error) {
      residualMarkClear = "failed";
      clearWarning = `本次残留标记未能解除：${String(error instanceof Error ? error.message : error)}；消息保留在邮箱，需拉取或等标记陈旧。`;
    }
  }
  let arrivedIds: string[];
  try {
    const window = await compactWindowMessages(stateRoot, teamId, toAgentKey, baselineUnreadIds, excludeIds);
    if (window.unknown) {
      return { messageIds: [], delivered: "mailbox", residualMarkClear,
        warning: [clearWarning, baselineUnreadIds === undefined
          ? "压缩前未读基线读取失败，无法确认窗口新消息；未补唤醒，需自行查收未读（xc_read({scope:\"inbox\"})）。"
          : `无法读取成员邮箱或团队板以确认压缩窗口消息${window.error !== undefined ? `（${window.error}）` : ""}；未补唤醒，需自行查收未读。`]
          .filter((part): part is string => part !== undefined).join("；") };
    }
    arrivedIds = window.ids;
  } catch {
    return { messageIds: [], delivered: "mailbox", residualMarkClear,
      warning: [clearWarning, "无法读取成员邮箱以确认压缩窗口消息；未补唤醒，需自行查收未读。"]
        .filter((part): part is string => part !== undefined).join("；") };
  }
  if (arrivedIds.length === 0) {
    return { messageIds: [], delivered: "mailbox", residualMarkClear,
      ...(clearWarning !== undefined ? { warning: clearWarning } : {}) };
  }
  const ticket =
    `你的上下文压缩（主控 ${byAgentKey} 经 xc_team compact 发起）${finishedNote}。`
    + `压缩期间有 ${arrivedIds.length} 条消息到达并已放进你的邮箱（当时为避免并发写，唤醒被跳过）。`
    + "请查收处理未读（xc_read({scope:\"inbox\"})），名下任务照常推进。";
  try {
    const sent = await attemptWake({
      stateRoot,
      teamId,
      toAgentKey,
      toSessionId,
      workspace,
      reason: "compact-resume",
      compactTarget,
      receiptIds: arrivedIds,
      ticket,
      env,
    });
    const finalWarning = [clearWarning, ...recoveryWarnings,
      sent.delivered === "wake" ? undefined : `补醒未发起：${sent.note ?? "唤醒 degraded to mailbox"}`]
      .filter((part): part is string => part !== undefined && part !== "").join("；");
    return { messageIds: arrivedIds, delivered: sent.delivered === "wake" ? "wake" : "mailbox",
      residualMarkClear, ...(finalWarning !== "" ? { warning: finalWarning } : {}) };
  } catch (error) {
    const warning = [clearWarning, ...recoveryWarnings,
      error instanceof LockBusyError
        ? `补醒没能发起：${error.lock.includes('team-') ? `团队锁 ${error.lock}` : `锁 ${error.lock}`} 被占用；消息已在邮箱，成员需自行查收或等下次唤醒。`
        : `补醒没能发起：${String(error instanceof Error ? error.message : error)}；消息已在邮箱，成员需自行查收。`]
      .filter((part): part is string => part !== undefined && part !== "").join("；");
    return { messageIds: arrivedIds, delivered: "mailbox", residualMarkClear, warning };
  }
}

/**
 * v0.10.1（G-26）：`xc_team({action:"compact", name, note?, force?})` —— 主控（lead）
 * 对一个**引擎供给的空闲成员**发起上下文压缩：插件自起 app-server 实例
 * （`session/resume` → `session/compact`），等完成事件拿压缩前后 token 数。
 *
 * 闸门顺序（命中即返回，后面的不执行）：
 * 1. 调用方不是主控 → `not_lead`（member-add 同款判定：无团队/非 leadKey）；
 * 2. 成员不存在 → `unknown_member`；目标是自己 → `self_not_allowed`；已停机成员
 *    （state=removed，评审 F3）→ `member_removed`（member-stop/dispatch 同语义：
 *    会话已不在，压什么）；
 * 3. 供给中/供给失败（state=provisioning|failed，评审 F4）→ `member_provisioning`
 *    （准确状态 + 重试指引，不误报成交互式接管）；交互式会话（非引擎供给，或 engine
 *    粘滞标但当前持有者非无头——steer 的 classifySteerTarget / engineHolderIsHeadless
 *    同源判据）→ `interactive_unsupported`；
 * 4. 成员退出压缩（成员行 `compact:false`）→ `compact_opted_out`；
 * 5. 成员忙（评审 F6：成员行 `compactInProgressAt` 在新鲜窗内 = 另一路 compact 在跑
 *    → `member_busy`；会话记录 liveness=running ∧ 时刻可信——插件自己的活性视图，
 *    派单忙闲闸/§16.8 告警忙闸同款判据；宿主不拦跨实例压缩，这一关必须由插件把）
 *    → `member_busy`；
 * 6. 无新检查点（最新检查点的 createdAt——front-matter 优先、mtime 回退，与
 *    xc_overview/handoff 展示同一真源，评审 F25——不在
 *    `XC_COMPACT_CHECKPOINT_MAX_AGE_MIN`（缺省 30）分钟内）且未给 `force`
 *    → 先给该成员发一条**会唤醒**的消息（要求它立刻 `xc_team checkpoint`、
 *    落完保持空闲），然后返回 `checkpoint_required`，提示主控等它回到空闲后重试；
 * 7. 协议调用失败或超时（180s 等完成）→ `compact_failed` 带根因。turn 锁竞争
 *    （SessionTurnBusyError）与团队锁等待耗尽（LockBusyError，评审 F6）都映射
 *    `member_busy`，不误报 compact_failed。
 *
 * 副作用（成功）：`member-compacted` 审计（谁/对谁/前后 token/force/检查点路径）+
 * 拉取式完成回执（不写完成通知）+ 条件化补唤醒（压缩窗口内到达、其唤醒被
 * 标记闸跳过的消息，scene `compact-resume`；补醒前持久化 pending 审计，清标或进程
 * 中断后仍可观察未读与操作身份。失败路径同样补偿后才报 compact_failed）。压缩全程：G-16 `withSessionTurnLock`
 * 挡住对该 sid 的 MCP 侧写 + 成员行 `compactInProgressAt`（置位时刻，评审 F1）
 * 标记挡住唤醒路径（wake.ts 成员状态门控：新鲜窗内只入箱不 spawn，超窗 fail-open）；
 * 置位在团队锁内做 lead/在册/标记/活性的权威复验（评审 F14/F6/F13 缩窗）并顺路清扫
 * 陈旧残留；无论成功失败都解除（finally，清标记自兜错不掩盖主结果，评审 F5）。
 */
interface CompactObject extends MemberSnapshot {}

/** Compact authorization and commits require this read's healthy primary board. */
async function readCompactTeam(stateRoot: string, teamId: string): Promise<TeamState | undefined> {
  const observed = await readTeamObservation(stateRoot, teamId);
  if (observed.recovery !== undefined) {
    throw new ToolError({
      error: 'team-state-unconfirmed', teamId,
      message: 'team state was recovered from backup; compact requires a healthy primary board',
    });
  }
  return observed.state;
}

function compactObjectMatches(row: TeamMember, target: CompactObject): boolean {
  return sameMemberSupply(target.teamId, row, target);
}

function compactCompletionObjectCurrent(row: TeamMember, target: CompactObject, operationId: string, markedAt: number): boolean {
  return compactObjectMatches(row, target) && memberState(row) !== "removed"
    && row.compactInProgressAt === undefined && row.compactOperationId === undefined
    && operationId !== "" && markedAt > 0;
}

function compactTargetChanged(target: CompactObject, row: TeamMember): ToolError {
  const sameSession = target.sessionId === row.sessionId;
  return new ToolError({
    error: "compact_target_changed", name: target.key, sessionId: target.sessionId, currentSessionId: row.sessionId,
    message: sameSession
      ? `member "${target.key}" was re-supplied in the same session while preparing the compact; write a fresh checkpoint for the current supply and retry (the previous supply was not compacted, cleared or notified)`
      : `member "${target.key}" changed session while preparing the compact (expected "${target.sessionId}", current "${row.sessionId}"); the replacement was not compacted, cleared or notified`,
  });
}

/** Team lock held: caller and target must still be the exact preflight objects. */
async function requireCompactObjectLocked(
  stateRoot: string,
  team: TeamState,
  me: BoundIdentity,
  connectionKey: string,
  target: CompactObject,
): Promise<TeamMember> {
  if (leadKeyOf(team) !== me.agentKey) {
    throw new ToolError({ error: "not_lead", agentKey: me.agentKey, leadKey: leadKeyOf(team), message: `lead changed while preparing the compact — "${me.agentKey}" is no longer the lead` });
  }
  await requireCurrentMember(stateRoot, team, me, connectionKey, "xc_team.compact");
  const row = team.members.find((entry) => entry.key === target.key);
  if (row === undefined) throw new ToolError({ error: "unknown_member", name: target.key, message: `member "${target.key}" left the team while preparing the compact` });
  if (!compactObjectMatches(row, target)) throw compactTargetChanged(target, row);
  const state = memberState(row);
  if (state === "removed") throw new ToolError({ error: "member_removed", name: target.key, message: `member "${target.key}" was removed while preparing the compact` });
  if (state === "provisioning" || state === "failed") throw new ToolError({ error: "member_provisioning", name: target.key, memberState: state, message: `member "${target.key}" is ${state}; retry after provisioning settles` });
  if (memberIdentity(row) !== "engine" || !engineHolderIsHeadless(stateRoot, row)) throw new ToolError({ error: "interactive_unsupported", name: target.key, message: `member "${target.key}" is no longer an engine-supplied headless session` });
  if (row.compact === false) throw new ToolError({ error: "compact_opted_out", name: target.key, message: `member "${target.key}" opted out of context compaction` });
  const now = Date.now();
  if (row.compactInProgressAt !== undefined && now - row.compactInProgressAt > -60_000 && now - row.compactInProgressAt <= COMPACT_IN_PROGRESS_STALE_MS) {
    throw new ToolError({ error: "member_busy", name: target.key, message: `member "${target.key}" is being compacted by another xc_team compact` });
  }
  let record;
  try { record = await readSession(stateRoot, row.sessionId); } catch { record = undefined; }
  if (sessionTurnInProgress(record, now)) throw new ToolError({ error: "member_busy", name: target.key, message: `member "${target.key}" has a turn in progress — wait for the turn to end, then retry` });
  return row;
}

async function compactObjectStatus(
  stateRoot: string,
  teamId: string,
  target: CompactObject,
  operationId: string,
  markedAt: number,
  requireCleared: boolean,
): Promise<"current" | "changed" | "unknown"> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await withTeamLock(stateRoot, teamId, async () => {
        const team = await readCompactTeam(stateRoot, teamId);
        if (team === undefined) return "unknown";
        const row = team.members.find((entry) => entry.key === target.key);
        if (row === undefined) return "changed";
        const current = requireCleared
          ? compactCompletionObjectCurrent(row, target, operationId, markedAt)
          : compactObjectMatches(row, target) && memberState(row) !== "removed";
        return current ? "current" : "changed";
      }, { waitMs: 1_000 });
    } catch {
      // 只读核对再等一次短超时；仍失败才保守报无法核对。
    }
  }
  return "unknown";
}

export async function handleTeamCompact(
  deps: ToolDeps,
  args: { name: string; note?: string; force?: boolean },
  connectionKey: string,
): Promise<ToolResult> {
  return runTeamTool(async () => {
    const { stateRoot, workspace, env } = deps;
    const me = identityStore.require(connectionKey);
    const key = sanitizeKey(args.name);
    if (key === "") throw invalidParamsError(`name ${JSON.stringify(args.name)} sanitizes to an empty key`);
    const now = Date.now();

    // ---- 闸 1：lead-only（member-add 同款判定与信封）----
    const team = await readCompactTeam(stateRoot, me.teamId);
    requireCurrentMemberRead(team, me, "team-axis");
    if (team === undefined) {
      throw new ToolError({
        error: "not_lead",
        agentKey: me.agentKey,
        message: 'no team on disk; register first (xc_identify) or run xc_team init to become lead',
      });
    }
    if (leadKeyOf(team) !== me.agentKey) {
      throw new ToolError({
        error: "not_lead",
        agentKey: me.agentKey,
        leadKey: leadKeyOf(team),
        message: `only the team lead ("${leadKeyOf(team)}") can compact a member's context`,
      });
    }
    // ---- 闸 2：成员在册 + 不是自己 + 不对已停机成员压 ----
    const member = team.members.find((m) => m.key === key);
    if (member === undefined) {
      throw new ToolError({
        error: "unknown_member",
        name: key,
        teamId: team.teamId,
        message: `no member "${key}" in team "${team.teamId}"`,
      });
    }
    if (key === me.agentKey) {
      throw new ToolError({
        error: "self_not_allowed",
        name: key,
        message: `cannot compact your own context via xc_team compact ("${key}" is the caller); run /compact yourself instead`,
      });
    }
    // 评审 F3：removed 成员（member-stop 只置 state 不清 sessionId）按「不存在」拒绝，
    // 与 member-stop 的 member_removed（assertStopAuthorized）及 dispatch 的生命周期闸
    // 同语义——否则它能一路走到 resume+compact、落审计、还给它已停机的邮箱投通知。
    if (memberState(member) === "removed") {
      throw new ToolError({
        error: "member_removed",
        name: key,
        teamId: team.teamId,
        message: `member "${key}" is already removed (xc_team member-stop) — its session is gone, nothing to compact; `
          + "re-provision with xc_team {action:\"member-add\"} (the only revival path for a removed name) if you want the name back",
      });
    }
    // ---- 闸 3：供给中/供给失败不压（评审 F4：准确报 member_provisioning，不误报成
    //      交互式接管——半途真引擎成员 sessionId=""，下方的 engineHolderIsHeadless
    //      空 sid 判 false 会把它误分类 interactive_unsupported，让 lead 误以为成员被
    //      交互式接管；member-stop :797-801 同款准确状态 + 重试指引）----
    const lifecycleState = memberState(member);
    if (lifecycleState === "provisioning" || lifecycleState === "failed") {
      throw new ToolError({
        error: "member_provisioning",
        name: key,
        teamId: team.teamId,
        memberState: lifecycleState,
        message: lifecycleState === "provisioning"
          ? `member "${key}" is provisioning right now (no engine holder yet) — retry after it turns ready`
          : `member "${key}"'s provisioning failed (state=failed) — fix the root cause, re-provision with `
            + "xc_team {action:\"member-add\"}, then retry compact",
      });
    }
    // ---- 闸 3（续）：交互式会话不压（steer 同源判据：identity 粘滞标 + 无头持有者）----
    if (memberIdentity(member) !== "engine" || !engineHolderIsHeadless(stateRoot, member)) {
      throw new ToolError({
        error: "interactive_unsupported",
        name: key,
        message: `member "${key}" is not currently held by an engine-supplied headless session `
          + "(identity≠engine, or the row's current sid holder is not headless — V098-01 holder check); "
          + "compacting an interactive session would rewrite the user's context and is refused",
      });
    }
    // ---- 闸 4：成员退出压缩（成员行 compact:false；absent = 允许）----
    if (member.compact === false) {
      throw new ToolError({
        error: "compact_opted_out",
        name: key,
        message: `member "${key}" opted out of context compaction (member row compact:false); `
          + "re-provision with xc_team {action:\"member-add\", compact:true} to re-enable",
      });
    }
    // ---- 闸 5：成员忙（插件自己的活性视图；宿主不拦跨实例压缩）----
    // 评审 F6 前半：无锁闸先读成员行的压缩标记（新鲜窗内）——并发二次 compact 在此
    // 直接收 member_busy，不进 turn 锁；锁内的权威重验见下方置位块。
    const gateMarkAt = member.compactInProgressAt;
    const gateCompacting = gateMarkAt !== undefined
      && now - gateMarkAt > -60_000
      && now - gateMarkAt <= COMPACT_IN_PROGRESS_STALE_MS;
    if (gateCompacting) {
      throw new ToolError({
        error: "member_busy",
        name: key,
        message: `member "${key}" is being compacted by another xc_team compact (compactInProgressAt is fresh) — `
          + "wait for that compaction to finish, then retry",
      });
    }
    let record;
    try {
      record = await readSession(stateRoot, member.sessionId);
    } catch {
      record = undefined; // 记录缺失/损坏：按空闲处理（与派单忙闸/steer 同口径，不猜进程状态）
    }
    const turnInProgress = sessionTurnInProgress(record, now);
    if (turnInProgress) {
      throw new ToolError({
        error: "member_busy",
        name: key,
        message: `member "${key}" has a turn in progress (session liveness=running, ts plausible) — `
          + "the host does not refuse cross-instance compaction, so the plugin must gate it: wait for the turn to end, then retry",
      });
    }
    // ---- 闸 6：检查点新鲜度 + 归属核验（v0.10.13：时刻归属 + 身份归属；两条都成立
    //      才算有效检查点。createdAt 仍取 front-matter 优先、mtime 回退（v0.10.13）：
    //      与 xc_overview status/handoff 展示的检查点年龄同一真源。目录里最新一份不
    //      属于当前会话时，向前找更旧但仍在新鲜窗内的一份；都没有则走既有
    //      checkpoint_required 路径。force 可跳过，但不得引用归属不符的检查点路径）----
    // Freeze every object field before the first checkpoint lookup. The locked
    // mark revalidates this snapshot rather than adopting a replacement supply.
    const target: CompactObject = {
      teamId: me.teamId,
      key, sessionId: member.sessionId, joinedAt: member.joinedAt,
      provisionedAt: member.provisionedAt, provisionAttemptId: member.provisionAttemptId,
      identity: memberIdentity(member),
    };
    const maxAgeMinutes = compactCheckpointMaxAgeMinutes(env);
    const candidates = await listCheckpoints(stateRoot, key, now, {
      currentSessionId: member.sessionId,
      ...(record?.startedAt !== undefined ? { sessionStartedAt: record.startedAt } : {}),
      ...(member.provisionedAt !== undefined ? { provisionedAt: member.provisionedAt } : {}),
      joinedAt: member.joinedAt,
    });
    const checkpointIsFresh = (createdAt: number): boolean =>
      checkpointAgeTrustworthy(createdAt, now) && now - createdAt <= maxAgeMinutes * 60_000;
    const ownedFresh = candidates.find((c) => c.ownership === "matched" && checkpointIsFresh(c.createdAt));
    const considered = ownedFresh ?? candidates[0];
    const checkpointOwnership: CheckpointOwnership = ownedFresh !== undefined
      ? "matched"
      : considered?.ownership ?? "none";
    const checkpointFresh = ownedFresh !== undefined;
    // 可引用的检查点：新鲜且归属成立的一份；否则仅当目录最新一份归属成立（如超龄但
    // 属于当前会话）才可引用。归属不符或无法确认（mismatch/unknown）时不得引用其路径
    // （force:true 跳过闸时同样不引用）。
    const referenced = ownedFresh ?? (considered?.ownership === "matched" ? considered : undefined);
    const checkpointPath = referenced?.path;
    const checkpointAgeMin = referenced !== undefined ? Math.max(0, Math.round((now - referenced.createdAt) / 60_000)) : undefined;
    // 对抗检验 3a/3b：未来时刻守卫——createdAt/mtime 晚于 now 超 60s 容差 = 不可信时刻
    // （负年龄会让 ≤窗宽 判据恒真；时钟回拨可无伪造触发）→ 按超窗处理（判不新鲜，
    // 要求重落 / force），payload 与审计如实披露 skew。取目录最新一份（considered）披露。
    const checkpointTsFutureSkewMs = considered !== undefined && !checkpointAgeTrustworthy(considered.createdAt, now)
      ? Math.round(considered.createdAt - now)
      : undefined;
    if (!checkpointFresh && args.force !== true) {
      // 命中闸 6：给成员发一条**会唤醒**的消息（要求立刻落检查点），然后如实拒绝。
      const instructions = buildCompactInstructions(args.note, args.force);
      const wakeText =
        `主控 ${me.agentKey} 要求你立刻执行 xc_team({action:"checkpoint", note:"<当前进度与下一步>"}) 落一份新检查点。\n`
        + `背景：主控准备压缩你的上下文（xc_team compact）。压缩说明将按：${instructions}\n`
        + "落完检查点后保持空闲、不要领取新任务；主控看到你回到空闲后会压缩你的上下文。完成状态由主控读取（拉取式），不会另发完成通知；请在下次正常回合按需核对状态。";
      // No checkpoint instruction may outlive the exact preflight supply.
      const message = createMessage(me.agentKey, key, wakeText, { deliveryClaimedAt: now, compactTarget: target });
      await withTeamLock(stateRoot, me.teamId, async () => {
        const lockedTeam = await readCompactTeam(stateRoot, me.teamId);
        if (lockedTeam === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
        await requireCompactObjectLocked(stateRoot, lockedTeam, me, connectionKey, target);
        await appendMailboxLocked(stateRoot, me.teamId, key, message);
      });
      let delivered: "wake" | "mailbox" = "mailbox";
      if (target.sessionId.trim() !== "") {
        // The wake remains pinned to the preflight sid. attemptWake's holder
        // revalidation refuses a same-name replacement instead of waking it.
        const sent = await attemptWake({
          stateRoot,
          teamId: me.teamId,
          toAgentKey: target.key,
          toSessionId: target.sessionId,
          workspace,
          reason: "compact-checkpoint",
          compactTarget: target,
          receiptIds: [message.id],
          ticket: wakeText,
          env,
        });
        delivered = sent.delivered;
      }
      await logEngineEvent(stateRoot, {
        event: "member-compact-checkpoint-required",
        teamId: me.teamId,
        name: key,
        sessionId: target.sessionId,
        by: me.agentKey,
        ...(checkpointPath !== undefined ? { checkpointPath } : {}),
        ...(checkpointAgeMin !== undefined ? { checkpointAgeMin } : {}),
        ...(checkpointTsFutureSkewMs !== undefined ? { checkpointTsFutureSkewMs } : {}),
        checkpointOwnership,
        delivered,
        maxAgeMinutes,
      });
      const checkpointDetail = checkpointPath !== undefined
        ? `(latest: ${checkpointPath})`
        : checkpointOwnership === "mismatch"
          ? "(the newest checkpoint on disk does not belong to the current session or predates its tenure)"
          : checkpointOwnership === "unknown"
            ? "(the newest checkpoint on disk has no verifiable owner)"
            : "(no checkpoint on disk)";
      throw new ToolError({
        error: "checkpoint_required",
        name: key,
        ...(checkpointPath !== undefined ? { checkpointPath } : {}),
        ...(checkpointAgeMin !== undefined ? { checkpointAgeMin } : {}),
        ...(checkpointTsFutureSkewMs !== undefined ? { checkpointTsFutureSkewMs } : {}),
        checkpointOwnership,
        maxAgeMinutes,
        checkpointRequested: true,
        checkpointRequestDelivered: delivered,
        message: `member "${key}" has no checkpoint written within ${maxAgeMinutes} min `
          + `${checkpointDetail}; `
          + (checkpointTsFutureSkewMs !== undefined
            ? `its timestamp reads ${Math.round(checkpointTsFutureSkewMs / 1000)}s in the future (clock skew or untrusted stamp) and is treated as stale; `
            : "")
          + `a checkpoint request was sent to it (${delivered === "wake" ? "wake attempted" : "mailbox only"}). `
          + "Wait for the member to write one and go idle, then retry xc_team compact (or pass force:true to compact anyway).",
      });
    }

    // ---- 过闸：代压（turn 锁外层挡 MCP 侧写；compactInProgressAt 标记挡唤醒路径）----
    const instructions = buildCompactInstructions(args.note, args.force);
    // 评审 F7：压缩前邮箱未读基线——结束后超出基线的未读 = 压缩窗口内到达的消息
    // （其唤醒被标记闸跳过、只入箱），由补唤醒机制补偿（见 catchUpWakeAfterCompact）。
    let resumePendingAuditWarning: string | undefined;
    let baselineUnreadIds: ReadonlySet<string> | undefined;
    try {
      baselineUnreadIds = new Set((await readUnreadMailbox(stateRoot, me.teamId, key)).map((m) => m.id));
    } catch {
      baselineUnreadIds = undefined; // Unknown baseline must not turn old unread into new arrivals.
      resumePendingAuditWarning = "压缩前未读基线读取失败；未自动补唤醒，需自行查收未读（xc_read({scope:\"inbox\"})）。";
    }
    const operationId = randomUUID();
    const recordResumePendingBeforeClear = async (): Promise<void> => {
      let messageIds: string[] | null = null;
      if (baselineUnreadIds === undefined) {
        messageIds = [];
      } else {
        const window = await compactWindowMessages(stateRoot, me.teamId, key, baselineUnreadIds, new Set<string>());
        messageIds = window.unknown ? null : window.ids;
        if (window.unknown) {
          resumePendingAuditWarning = `补醒前未能读取窗口消息：${window.error ?? "未知原因"}；仍记录待补醒操作，需拉取邮箱核对。`;
        }
      }
      const written = await logEngineEventChecked(stateRoot, {
        event: "member-compact-resume-pending", teamId: me.teamId, to: key,
        sessionId: target.sessionId, compactOperationId: operationId,
        messageIds, baselineUnreadIds: baselineUnreadIds === undefined ? null : [...baselineUnreadIds], compactTarget: target,
      });
      if (!written.ok) {
        resumePendingAuditWarning = `压缩补醒义务未能写入审计：${written.error}；若进程中断，只能通过邮箱未读恢复。`;
      }
    };
    const finishResumeRecovery = async (
      result: CompactCatchUpResult | undefined,
      objectCheck: "current" | "changed" | "unknown",
    ): Promise<void> => {
      const warning = [result?.warning, resumePendingAuditWarning]
        .filter((part): part is string => part !== undefined && part !== "").join("；");
      await logEngineEvent(stateRoot, {
        event: "member-compact-resume-finished", teamId: me.teamId, to: key,
        sessionId: target.sessionId, compactOperationId: operationId,
        messageIds: result?.messageIds ?? [], wakeAttempted: result !== undefined && result.messageIds.length > 0,
        delivered: result?.delivered ?? "mailbox", objectCheck,
        ...(result?.residualMarkClear !== undefined ? { residualMarkClear: result.residualMarkClear } : {}),
        ...(warning !== "" ? { warning } : {}),
      });
    };
    let markedAt = 0;
    let objectChanged = false;
    let clearObjectCheck: "current" | "changed" | "unknown" = "current";
    let operationSnapshot: { operationId: string; markedAt: number } | undefined;
    let clearFailed = false;
    let markSubmission: "not-started" | "unknown" | "committed" = "not-started";
    let protocolEntered = false;
    let outcome: CompactOutcome | undefined;
    try {
      outcome = await withSessionTurnLock(stateRoot, member.sessionId, async (): Promise<CompactOutcome> => {
        // 置进行中标记（团队锁内；G-16 锁序：turn 锁外层、团队锁内层，tools-tasks.ts 同款）。
        // 评审 F14：闸面读盘与置位之间隔着多个 await，lead 可能被 transfer、成员可能被
        // stop/重供给换 sid（TOCTOU）——置位前在团队锁内**权威复验**授权与在册
        // （member-stop assertStopAuthorized 的锁内副本同款纪律：锁内闸兜底）。
        // 评审 F13：闸 5（读盘判空闲）到此置位之间存在毫秒~秒级 TOCTOU 窗口，turn 锁
        // 挡不住 attemptWake 的 spawn——锁内重读 liveness 把可利用窗口缩到「锁内两次
        // 读盘」量级；残余窗口在本架构内无法彻底关闭，按 fail-open 纪律明示接受
        // （PROTOCOL §17 已写明：普通/urgent 唤醒仍可能与随后的 resume+compact 交错，
        // 概率极低且消息不丢）。
        await withTeamLock(stateRoot, me.teamId, async () => {
          const marked = await readCompactTeam(stateRoot, me.teamId);
          if (marked === undefined) throw new ToolError({ error: "no_team", message: "no team on disk yet" });
          const row = await requireCompactObjectLocked(stateRoot, marked, me, connectionKey, target);
          // 锁内清扫：只清陈旧标记；新供给/另一操作的标记绝不代清。
          for (const m of marked.members) {
            const at = m.compactInProgressAt;
            if (at !== undefined && (now - at > COMPACT_IN_PROGRESS_STALE_MS || now - at <= -60_000)) {
              delete m.compactInProgressAt;
              delete m.compactOperationId;
            }
          }
          markedAt = Date.now();
          row.compactInProgressAt = markedAt;
          row.compactOperationId = operationId;
          // writeTeam is atomic, but only a successful return confirms submission.
          // The catch path verifies an uncertain result by operation identity.
          markSubmission = "unknown";
          await writeTeam(stateRoot, marked);
          markSubmission = "committed";
        });
        try {
          protocolEntered = true;
          return await compactMemberSession({
            sessionId: target.sessionId,
            workspace,
            env,
            instructions,
          });
        } finally {
          await recordResumePendingBeforeClear();
          // 无论成功失败都解除（G-26 契约；标记清除即唤醒路径恢复放行）。
          // 评审 F5：清标记须**自兜错**——这把团队锁一旦抛（15s 等待耗尽/磁盘错误），
          // 不得顶替 compactMemberSession 的真实结果被外层报成 compact_failed；
          // 标记若因此残留，由新鲜窗 fail-open（wake.ts）+ 置位时锁内清扫 + member-add
          // 重供给复位三层兜底。清标失败另记，随后只读复核对象身份，
          // 不把残留标记本身误报成对象已变。落审计 best-effort（磁盘连审计也写不进时
          // 不再放大故障）。
          try {
            await withTeamLock(stateRoot, me.teamId, async () => {
              const marked = await readCompactTeam(stateRoot, me.teamId);
              if (marked === undefined) {
                clearObjectCheck = "unknown";
                return;
              }
              const row = marked.members.find((m) => m.key === target.key);
              if (row === undefined) {
                clearObjectCheck = "changed";
                return;
              }
              if (row.sessionId === target.sessionId
                && row.compactInProgressAt === markedAt && row.compactOperationId === operationId) {
                operationSnapshot = { operationId, markedAt };
                delete row.compactInProgressAt;
                delete row.compactOperationId;
                await writeTeam(stateRoot, marked);
              } else {
                clearObjectCheck = "changed";
                objectChanged = true;
              }
            });
          } catch (clearErr) {
            clearFailed = true;
            const clearDetail = String(clearErr instanceof Error ? clearErr.message : clearErr);
            try {
              await logEngineEvent(stateRoot, {
                event: "member-compact-flag-clear-failed",
                teamId: me.teamId,
                name: key,
                by: me.agentKey,
                error: clearDetail.slice(0, 500),
              });
            } catch {
              /* 审计面也失败：静默——主结果不受影响，残留标记走三层兜底 */
            }
          }
        }
      });
    } catch (err) {
      // 评审 F6 后半：turn 锁被另一活进程持有（SessionTurnBusyError）或团队锁等待
      // 耗尽（LockBusyError，15s——并发二次 compact 的本进程等待路径）都映射为契约
      // 的 member_busy，不再被误报成 compact_failed。
      if (err instanceof SessionTurnBusyError || err instanceof LockBusyError) {
        throw new ToolError({
          error: "member_busy",
          name: key,
          message: `member "${key}"'s session is being written by another live process — retry when it settles`,
        });
      }
      // 锁内复验抛出的既有契约错误（not_lead/unknown_member/member_busy）原样透传：
      // 无审计、不改写语义（失败=无副作用纪律）。
      if (err instanceof ToolError) throw err;
      if (!protocolEntered) {
        // The protocol was never entered. An unstarted mark is known absent;
        // an uncertain submission must be verified by operation identity.
        // None of these paths may invent compact-window recovery.
        const detail = String(err instanceof Error ? err.message : err);
        // Assignments inside the locked callback are not reflected in TS's outer narrowing.
        const submission = markSubmission as "not-started" | "unknown" | "committed";
        let markCheck: "not-marked" | "marked" | "changed" | "unknown" =
          submission === "not-started" ? "not-marked" : "unknown";
        if (submission === "unknown") {
          try {
            markCheck = await withTeamLock(stateRoot, me.teamId, async () => {
              const board = await readCompactTeam(stateRoot, me.teamId);
              if (board === undefined) return "unknown";
              const row = board.members.find((entry) => entry.key === target.key);
              if (row === undefined || !compactObjectMatches(row, target)) return "changed";
              if (row.compactOperationId !== operationId || row.compactInProgressAt !== markedAt) return "not-marked";
              delete row.compactInProgressAt;
              delete row.compactOperationId;
              await writeTeam(stateRoot, board);
              return "marked";
            });
          } catch {
            markCheck = "unknown";
          }
        } else if (submission === "committed") {
          markCheck = "marked";
        }
        await logEngineEvent(stateRoot, {
          event: "member-compact-failed",
          teamId: me.teamId,
          name: key,
          sessionId: target.sessionId,
          compactOperationId: operationId,
          objectChanged: markCheck === "changed",
          markSubmission: submission,
          markCheck,
          by: me.agentKey,
          error: detail.slice(0, 500),
          ...(checkpointPath !== undefined ? { checkpointPath } : {}),
          checkpointOwnership,
          ...(args.force === true ? { force: true } : {}),
        });
        throw new ToolError({
          error: "compact_failed",
          name: key,
          sessionId: target.sessionId,
          compactOperationId: operationId,
          objectChanged: markCheck === "changed",
          markSubmission: submission,
          markCheck,
          detail: detail.slice(0, 500),
          message: `compaction of member "${key}" failed before protocol invocation: ${detail}`
            + (markCheck === "unknown" ? "；压缩标记提交结果未知，未补唤醒，请按操作号核对" : "；未进入压缩协议，未补唤醒"),
        });
      }
      // 评审 F7 失败路径补偿：压缩窗口内到达的消息（其唤醒被标记闸跳过）也要补醒，
      // 之后才如实报失败。
      const operation = operationSnapshot;
      const objectCheck = clearFailed
        ? await compactObjectStatus(stateRoot, me.teamId, target, operationId, markedAt, false)
        : operation === undefined
          ? clearObjectCheck
          : await compactObjectStatus(stateRoot, me.teamId, target, operation.operationId, operation.markedAt, true);
      objectChanged = objectCheck === "changed";
      let catchUpResult: Awaited<ReturnType<typeof catchUpWakeAfterCompact>>;
      if (objectCheck === "current") {
        catchUpResult = await catchUpWakeAfterCompact(
          stateRoot, me.teamId, target.key, target.sessionId, workspace, env, baselineUnreadIds,
          new Set<string>(), "已失败（详情见主控的 compact 回执）", me.agentKey,
          target, { operationId, markedAt }, clearFailed,
        );
      }
      await finishResumeRecovery(catchUpResult, objectCheck);
      const detail = String(err instanceof Error ? err.message : err);
      await logEngineEvent(stateRoot, {
      event: "member-compact-failed",
      teamId: me.teamId,
      name: key,
      sessionId: target.sessionId,
      compactOperationId: operationId,
      objectChanged,
        ...(catchUpResult !== undefined ? { catchUpWake: catchUpResult } : {}),
        by: me.agentKey,
        error: detail.slice(0, 500),
        ...(checkpointPath !== undefined ? { checkpointPath } : {}),
        checkpointOwnership,
        ...(args.force === true ? { force: true } : {}),
      });
      throw new ToolError({
        error: "compact_failed",
        name: key,
        sessionId: target.sessionId,
        compactOperationId: operationId,
        objectChanged,
        ...(catchUpResult !== undefined ? { catchUpWake: catchUpResult } : {}),
        detail: detail.slice(0, 500),
        message: `compaction of member "${key}" failed: ${detail}`
          + (clearFailed ? "；清标记失败" + (objectCheck === "unknown" ? "，且无法核对对象" : objectCheck === "current" ? "，但核对确认对象未变" : "") : "")
          + (catchUpResult?.warning !== undefined ? `；${catchUpResult.warning}` : "")
          + (resumePendingAuditWarning !== undefined ? `；${resumePendingAuditWarning}` : ""),
      });
    }

    // ---- 成功：审计 + 不唤醒的通知 + 回执 ----
    const tokensSummary =
      outcome.preCompactTokenCount !== undefined && outcome.postCompactTokenCount !== undefined
        ? `${outcome.preCompactTokenCount} → ${outcome.postCompactTokenCount}`
        : "unknown";
    // Completion is pull-only: the compact result, token counts and operation
    // identity are returned below; no mailbox write can lose that committed fact.
    const warnings: string[] = resumePendingAuditWarning !== undefined ? [resumePendingAuditWarning] : [];
    let objectCheck = clearObjectCheck as "current" | "changed" | "unknown";
    objectChanged = objectCheck === "changed";
    const operation = operationSnapshot;
    if (clearFailed) {
      objectCheck = await compactObjectStatus(stateRoot, me.teamId, target, operationId, markedAt, false);
      objectChanged = objectCheck === "changed";
    }
    // Catch up only the pre-existing unread baseline. Completion itself is
    // returned to the lead, not appended to the member's mailbox.
    const recheckOperation = clearFailed ? { operationId, markedAt } : operation;
    if (!objectChanged && recheckOperation !== undefined) {
      objectCheck = await compactObjectStatus(
        stateRoot, me.teamId, target, recheckOperation.operationId, recheckOperation.markedAt, !clearFailed,
      );
      objectChanged = objectCheck === "changed";
    }
    let catchUpResult: Awaited<ReturnType<typeof catchUpWakeAfterCompact>>;
    let catchUpSummary = "";
    if (objectCheck === "unknown") {
      warnings.push((clearFailed ? "清标记失败，且无法核对对象：" : "无法核对对象：")
        + "未补唤醒；完成状态由 compact 回执拉取。请主控核对成员行后再处理。");
    } else if (objectChanged) {
      warnings.push(`压缩对象 ${target.key}@${target.sessionId} 在完成前已换人；未清新持有者标记、未向其投递旧对象通知或补唤醒。压缩结果仍属于原会话 ${target.sessionId}。`);
    } else {
      const catchUp = await catchUpWakeAfterCompact(
        stateRoot, me.teamId, target.key, target.sessionId, workspace, env, baselineUnreadIds,
        new Set<string>(),
        args.force === true ? "已完成（force，无新鲜检查点依据）" : "已完成",
        me.agentKey, target, { operationId, markedAt }, clearFailed,
      );
      catchUpResult = catchUp;
      if (catchUp?.warning !== undefined) {
        warnings.push(catchUp.warning);
        catchUpSummary = ` Catch-up wake (${catchUp.delivered}) for ${catchUp.messageIds.length} message(s); see warnings.`;
      }
      if (catchUp !== undefined && catchUp.warning === undefined && catchUp.messageIds.length > 0) {
        warnings.push(`Catch-up wake (${catchUp.delivered}) sent for ${catchUp.messageIds.length} message(s) that arrived during the compact window (scene compact-resume).`);
        catchUpSummary = ` Catch-up wake (${catchUp.delivered}) sent for ${catchUp.messageIds.length} message(s) that arrived during the compact window (scene compact-resume).`;
      }
    }
    if (clearFailed && objectCheck === "current" && catchUpResult !== undefined) {
      warnings.push(catchUpResult.residualMarkClear === "cleared"
        ? "压缩已完成，但首次清标记失败；本次残留标记已解除。"
        : "压缩已完成，但首次清标记失败；本次残留标记仍未解除，需拉取邮箱或等标记陈旧。");
    }
    await finishResumeRecovery(catchUpResult, objectCheck);
    const noticeSummary = "; completion status is pull-only (no completion mailbox notice)";
    const clearFailureSummary = clearFailed
      ? objectCheck === "unknown"
        ? " 清标记失败，且无法核对对象；未补醒；完成状态由回执拉取。"
        : objectCheck === "current"
          ? ` 已完成，但首次清标记失败；${catchUpResult?.residualMarkClear === "cleared" ? "本次残留标记已解除" : "本次残留标记仍未解除"}，${catchUpResult === undefined || catchUpResult.messageIds.length === 0 ? "未发起补醒" : `补醒结果（${catchUpResult.delivered}）`}。`
          : " 清标记失败；核对确认对象已变。"
      : "";
    await logEngineEvent(stateRoot, {
      event: "member-compacted",
      teamId: me.teamId,
      name: key,
      sessionId: target.sessionId,
      compactOperationId: operationId,
      objectChanged,
      by: me.agentKey,
      ...(outcome.preCompactTokenCount !== undefined ? { preCompactTokenCount: outcome.preCompactTokenCount } : {}),
      ...(outcome.postCompactTokenCount !== undefined ? { postCompactTokenCount: outcome.postCompactTokenCount } : {}),
      ...(outcome.truePostCompactTokenCount !== undefined ? { truePostCompactTokenCount: outcome.truePostCompactTokenCount } : {}),
      ...(outcome.operationId !== undefined ? { operationId: outcome.operationId } : {}),
      ...(checkpointPath !== undefined ? { checkpointPath } : {}),
      checkpointOwnership,
      ...(args.force === true ? { force: true } : {}),
    });
    return okResult(
      `Member "${key}" context compacted by lead: tokens ${tokensSummary}`
        + `${outcome.truePostCompactTokenCount !== undefined ? ` (host truePost ${outcome.truePostCompactTokenCount})` : ""}`
        + (checkpointPath !== undefined
          ? `; checkpoint ${checkpointPath}`
          : checkpointOwnership === "mismatch"
            ? "; checkpoint on disk not used (force: ownership mismatch)"
            : checkpointOwnership === "unknown"
              ? "; checkpoint on disk not used (force: ownership unknown)"
              : "; no checkpoint on disk (force)")
        + `${noticeSummary}; audit member-compacted.`
        + clearFailureSummary
        + catchUpSummary,
      {
        name: key,
        sessionId: target.sessionId,
        compactOperationId: operationId,
        objectChanged,
        ...(outcome.preCompactTokenCount !== undefined ? { preCompactTokenCount: outcome.preCompactTokenCount } : {}),
        ...(outcome.postCompactTokenCount !== undefined ? { postCompactTokenCount: outcome.postCompactTokenCount } : {}),
        ...(outcome.truePostCompactTokenCount !== undefined ? { truePostCompactTokenCount: outcome.truePostCompactTokenCount } : {}),
        ...(outcome.operationId !== undefined ? { operationId: outcome.operationId } : {}),
        ...(checkpointPath !== undefined ? { checkpointPath } : {}),
        checkpointOwnership,
        ...(args.force === true ? { force: true } : {}),
        noticeDelivery: "pull" as const,
        ...(catchUpResult !== undefined ? { catchUpWake: catchUpResult } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        durationMs: outcome.durationMs,
      },
    );
  });
}

/** xc_team 工具层（action 分发到对应核心实现；无 lead/成员等调用者限制之外的重排）。 */
export async function handleTeam(deps: ToolDeps, args: TeamActionArgs, connectionKey: string): Promise<ToolResult> {
  const core = createLeadToolCore(deps);
  const memberCore = createMemberToolCore(deps);
  switch (args.action) {
    case "init":
      return core.xc_team_init({ ...(args.takeover !== undefined ? { takeover: args.takeover } : {}) }, connectionKey);
    case "transfer":
      if (args.to === undefined) throw new ToolError({ error: "invalid_params", message: "action=transfer requires \"to\"" });
      return core.xc_lead_transfer({ to: args.to, ...(args.reason !== undefined ? { reason: args.reason } : {}) }, connectionKey);
    case "release":
      return core.xc_lead_release({}, connectionKey);
    case "member-add":
      if (args.name === undefined) throw new ToolError({ error: "invalid_params", message: "action=member-add requires \"name\"" });
      return memberCore.xc_member_add({
        name: args.name,
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.reasoningLevel !== undefined ? { reasoningLevel: args.reasoningLevel } : {}),
        ...(args.note !== undefined ? { note: args.note } : {}),
        ...(args.contextChars !== undefined ? { contextChars: args.contextChars } : {}),
        // v0.10.0（组 D / G-25）：供给时一并声明职能（可选；与 xc_identify duty 同字段）。
        ...(args.duty !== undefined ? { duty: args.duty } : {}),
        // v0.10.1（G-26）：供给时一并声明压缩退出开关（可选；缺省允许）。
        ...(args.compact !== undefined ? { compact: args.compact } : {}),
      }, connectionKey);
    case "member-stop":
      if (args.name === undefined) throw new ToolError({ error: "invalid_params", message: "action=member-stop requires \"name\"" });
      return memberCore.xc_member_stop({
        name: args.name,
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
        ...(args.archive !== undefined ? { archive: args.archive } : {}),
      }, connectionKey);
    case "idle":
      if (args.summary === undefined) throw new ToolError({ error: "invalid_params", message: "action=idle requires \"summary\"" });
      return core.xc_idle({
        summary: args.summary,
        ...(args.idleReason !== undefined ? { idleReason: args.idleReason } : {}),
        ...(args.completedTaskId !== undefined ? { completedTaskId: args.completedTaskId } : {}),
        ...(args.completedStatus !== undefined ? { completedStatus: args.completedStatus } : {}),
        ...(args.failureReason !== undefined ? { failureReason: args.failureReason } : {}),
        ...(args.result !== undefined ? { result: args.result } : {}),
      }, connectionKey);
    case "cancel":
      if (args.taskId === undefined) throw new ToolError({ error: "invalid_params", message: "action=cancel requires \"taskId\"" });
      return core.xc_cancel({ taskId: args.taskId }, connectionKey);
    case "unblock":
      if (args.taskId === undefined) throw new ToolError({ error: "invalid_params", message: "action=unblock requires \"taskId\"" });
      return handleTeamUnblock(deps, { taskId: args.taskId, ...(args.unblockNote !== undefined ? { unblockNote: args.unblockNote } : {}) }, connectionKey);
    case "checkpoint":
      return handleTeamCheckpoint(deps, { ...(args.note !== undefined ? { note: args.note } : {}) }, connectionKey);
    case "compact":
      if (args.name === undefined) throw new ToolError({ error: "invalid_params", message: "action=compact requires \"name\"" });
      return handleTeamCompact(deps, {
        name: args.name,
        ...(args.note !== undefined ? { note: args.note } : {}),
        ...(args.force !== undefined ? { force: args.force } : {}),
      }, connectionKey);
  }
}

// ---------------------------------------------------------------------------
// SDK 接线（FamilyRegistrar 形态；server.ts 持有 PrimaryRegistry）
// ---------------------------------------------------------------------------

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolCore } from "./core.js";
import type { ToolDeps as _TD, PrimaryRegistry } from "./core.js";
import { connectionKeyOf } from "./identity.js";

/** 注册 xc_team（指挥族合一；action 分发）。 */
export function registerTeamTools(
  server: McpServer,
  deps: _TD,
  _core: ToolCore,
  registry: PrimaryRegistry,
): void {
  const description =
    "Command family in one tool (actions: init/transfer/release/member-add/member-stop/idle/cancel/unblock/checkpoint/compact). " +
    "action=init becomes lead (takeover:true ONLY on explicit user instruction); v0.10.0 removed-member identity checks reject an in-roster removed caller with member_removed; transfer/release move/drop the metadata lead role (a committed transfer whose new-lead notice fails returns notice_delivery_failed); " +
    "member-add provisions an engine member (lead only; duty (optional, v0.10.0) declares what the member is responsible for — one line, <=120 chars, kept on the team.json member row and shown on xc_overview member rows / the xc_read handoff roster); member-stop removes a member, requeues its open tasks and returns its unclaimed dispatches (pending tasks reserved via `to`) to the shared pending pool — both with creator receipts — and (default archive:true) writes .crosschat/archive/<name>/ first (C4); the stop fact commits before notices, and retries repair missing notices by their preallocated ids without rewriting the archive (noticeDelivery complete/repaired/unknown); " +
    "idle reports idleness to the lead; cancel cancels a task (lead or creator), and cancelling an already-cancelled task reissues any missing manual or dependency-deadlock receipts; unblock restores a blocked task: when the member has executing tasks it defaults to claimed and queues behind them (the member may explicitly xc_report(in_progress) to run in parallel; lead/creator/claimant); otherwise it returns to the preBlocked status, with an unblock-notice to the claimant; a committed board change whose notice fails returns notice_delivery_failed; " +
    "checkpoint writes the 7-section handoff checkpoint to .crosschat/checkpoints/<you>/<ISO>.md server-side (keeps the newest 20 per member; note goes into section 7; capacity is fully sampled without writing its cache), plus an optional section 8 with read-only worktree branch/commit and current-directory uncommitted counts for git workspaces (the persisted checkpoint does not list file paths or run a repository-wide stash listing; the handoff view may show paths); this display is not a clean-or-safe guarantee, and path names come from version-control status without file contents; " +
    "there is no PreCompact hook on this platform, so use it before accepting compression or handing over; " +
    "compact (lead only, v0.10.13) compacts an idle engine member's context via a transient app-server (session/resume + session/compact): gates run in order not_lead/unknown_member/self_not_allowed/member_removed/interactive_unsupported (state=provisioning/failed reports member_provisioning instead)/compact_opted_out/member_busy/checkpoint_required (a fresh checkpoint within XC_COMPACT_CHECKPOINT_MAX_AGE_MIN, default 30 min, else a wake asking the member to run xc_team checkpoint first — force:true skips this gate)/compact_failed. The target key, session, join time and supply identity are frozen before checkpoint sampling and revalidated before marking; replacement sessions or supply generations are never compacted or woken with the old instruction. Success returns committed pre/post token counts, the checkpoint path used and compactOperationId; completion status is pull-only (noticeDelivery:pull, no completion mailbox write or wake). Only when new unread mail arrived during the compact window does a best-effort catch-up wake (scene compact-resume) run; object changes, wake gates and capacity can reduce it to mailbox delivery, and warnings disclose why. Before that catch-up, a failed clear is retried only for the same operation id, supply identity and session; other operations' marks are never cleared.";
  const handler = async (args: Record<string, unknown>, extra: unknown): Promise<ToolResult> =>
    handleTeam(deps, args as unknown as TeamActionArgs, connectionKeyOf(extra));
  server.tool("xc_team", description, TeamShape, handler);
  registry.set("xc_team", { description, shape: TeamShape, handler });
}
