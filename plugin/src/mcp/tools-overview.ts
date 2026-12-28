/**
 * v0.6 M1（DESIGN-V0.6.md §1.2 T7）：xc_overview —— 全景观测（+容量/停滞挂载点）。
 *
 * 合并任务板 / peer 清单 / 面板三类观测的调用面：
 * - view 缺省/"team" ≈ 原任务板观测（内部方法平移实现；teamId 参数随合并移除
 *   ——多团队从未启用，v0.1 遗留死参；snapshot.json 落盘、boardTruncated 分页指针
 *   全部保留）。任务板按 sortTasksForBoard（C2：priority → createdAt）排序呈现。
 * - view "peers" ≈ 原 peer 清单（行格式与 rowsTruncated 分页原样；旧 kind 过滤参数
 *   不保留——一次列全三类，按行首 [self]/[member]/[session] 标记自行辨识）。
 * - view "panel" ≈ 原全景面板（self+peers+members+tasks+入站策略）。
 * - 停滞挂载（C5，M5 core/stall.ts）：team/panel 附 stalled[]（XC_STALL_MINUTES，
 *   缺省 120min，小于 stale 阈值时钳制 + WARNING）；容量挂载（C3，M6）由
 *   core/capacity.ts 落位后在此追加 capacity 块（挂载点：overviewPayloadExtras）。
 * - v0.7（C8，M4 core/offline.ts）：team 视图附 offlineMembers[]（离线成员 + 其名下
 *   待转交任务 + 证据；XC_OFFLINE_MINUTES 缺省 240min，钳制 ≥ stale + WARNING）。
 *   只读 peer 扫描失败 → 不挂载（观测面永不为难任务板，同 capacityMount 纪律）。
 * - v0.8.0（A3/A4，DESIGN-V0.8.md §5/§6）：view 增 "timeline"（引擎日志时间线，
 *   core/timeline.ts 尾部窗口读 + 事件族归一化；limit 缺省 20/上限 100，offset =
 *   自最新往回跳过）与 "status"（替代状态栏的紧凑视图——任务七态计数/stalled/
 *   容量色+水位/离线成员/checkpoint 年龄/未读数；复用 capacityMount /
 *   offlineMembersMount / stalledTasks / countUnreadFor / latestCheckpoint，
 *   零重复实现）。两者都是**纯派生视图**：免注册、不写 snapshot.json。
 * - v0.8.1（29-v080 红队 C3 组修复）：timeline 的 actor 链补 approvedBy/from/member
 *   （M03）、按 ts 降序（B2）、skippedEvents 跳过披露（B3）、文本视图控制字符清洗
 *   （B4）、尾窗截断每页披露 olderEventsOmitted（M04）、续读 offset 位置游标语义
 *   披露（B7）、预算刻度接 identify 的 contextChars 逐会话声明（B8）——逐项对应
 *   PROTOCOL §14.4 冻结式同步。
 * - v0.9.8（组 O）增量：R2 成员行补可寻址名（team 板面 payload members[].peerName，
 *   与 panel agents() 同一解析 peerNameBySessionId）；D7 未读判据收敛到
 *   core/checkpoint.ts unreadCountFor 单一真源；C1 status 视图附上下文体积估算
 *   （payload context 块 + 超阈值建议行，不自动压缩）。
 * - 无需注册即可调用（只读纪律，SKILL §1 保留）。
 */

import { stat } from "node:fs/promises";
import { z } from "zod";
import { invalidParamsError, okResult, errorResult, ToolError, type ToolResult } from "./protocol.js";
import {
  renderBoardTruncationNote,
  renderStatusTable,
  renderRegister as _unusedRenderRegister,
  statusTaskRowText,
  writeSnapshot,
  STATUS_TASK_TABLE_HEADER,
  BOARD_TRUNCATION_NOTE_MAX_CHARS,
  type StatusSnapshot,
} from "./render.js";
import { identityStore } from "./identity.js";
import { memberBindingVerdict, readTeamForObservation, withTeamObservation } from "../core/teamstate.js";
import { requireCurrentMember, requireCurrentMemberRead } from "./member-binding.js";
import { engineLogFile, inboxFile, isValidTeamId } from "../core/paths.js";
// v0.9.3（A2）：唤醒三级指标（判据与取数的单一真源在 engine/wake.ts）。
import { readWakeTierCounts, wakeTierCountsLine } from "../engine/wake.js";
import { readWatchdogState, residualAuditCounts } from "../engine/watchdog-state.js";
import { computeWriteOverlaps, hasWriteDeclarations as hasActiveWriteDeclarations, type WriteOverlapGroup } from "../core/write-overlap.js";
import { headlessTurnMembers, orderedExecutingTasks, sortTasksForBoard, type HeadlessTurnFlag } from "../core/teamstate.js";
import { orphanTaskIds, readMailbox, scanMailboxQuiet, staleCompletedReceiptTaskIds } from "../core/mailbox.js";
import { logEngineEvent } from "../core/log.js";
import { receiverInjectBudget, contextCharsFromEnv, batchWindowCount, truncateField } from "../core/budget.js";
import { sha256Of } from "../core/msgstore.js";
import { lastTeamRecoveryNotice, teamRecoveryWarning } from "../core/teamstate.js";
import { stalledTasks, stallThresholdMs, stallSuggestion, type StallFlag } from "../core/stall.js";
import { staleThresholdMsFromEnv } from "./task-edges.js";
// v0.9.8（组 O R2）：成员行可寻址名的单一解析（panel agents() 与本 team 板面共用）。
import { getPeerServices, peerNameBySessionId } from "./peer-services.js";
// v0.8.1（C3-B8）：调用方 peer 会话上下文（contextChars 逐会话声名的旁路解析）。
import { getPeerSessionContext } from "./peer-drain.js";
import { leadKeyOf } from "./tools-team.js";
// v0.10.6（契约 E 组）：发出未读汇总（status 视图的「发出未读」行与 outbox 负载，
// 纯只读——零消息、零唤醒、零写入）。
import {
  outboxPayloadOf,
  renderOutboxLine,
  createOutboxUnseenCollector,
  type OutboxUnseenSummary,
} from "./tools-overview-outbox.js";
// v0.7（C8，M4）：离线成员挂载（DESIGN-V0.7.md §4.3）。
import { peerRootFromEnv } from "../core/peerdir.js";
import { scanPeers, type PeerScanResult } from "../core/peerregistry.js";
// v0.9.5（A3/V094-14）：offlineMembers 接 pid 证据——与成员行（memberLivenessView）/判死
// 面（watchdog）同一派生点 deriveSessionPidEvidence + 同一存活探测 pidAlive。
import { deriveSessionPidEvidence, offlineMemberLine, offlineMembers, offlineThresholdMsFromEnv, type OfflineMember, type SessionPidEvidence } from "../core/offline.js";
import { pidAlive } from "../core/lock.js";
// v0.9（G-9，PROTOCOL §12.4）：成员活性视图（三视图统一口径，单一实现）。
import { readSession, readSessionWitness } from "../core/registry.js";
import { memberLivenessView, sweepOwnerGuard, type SessionLivenessView, type SweepOwnerGuard } from "../core/liveness.js";
import { SWEEPABLE_TASK_STATUSES, TASK_STATUSES, type SessionWitness, type SessionWitnessKind, type TaskStatus } from "../core/types.js";
// C3 容量挂载（M6）+ v0.8.1（C4-O1）：水位越界回落披露助手。
import {
  capacityCacheFile,
  formatCapacityLines,
  judgeCapacity,
  memWarnWatermarkInfoFromEnv,
  MEM_WATERMARK_FALLBACK_WARNING,
  resolveCapacityThresholds,
  sampleCapacity,
  sampleCapacityReadOnly,
  type CapacitySample,
  type CapacityThresholds,
  type CapacityVerdict,
} from "../core/capacity.js";
// v0.9.3（B2）：闸状态读数（engine/wake.ts 容量闸段的单一真源——team/status/panel 同源）。
import { wakeGateStatus, type WakeGateStatus } from "../engine/wake.js";
// v0.8.0（A3/A4）：时间线尾部窗口读 + 事件族归一化；checkpoint 年龄/容量 level 推导助手。
// v0.8.1（C3-B4）：timelineTextField——文本视图控制字符清洗（JSON payload 不洗）。
import { readTimeline, timelineTextField } from "../core/timeline.js";
import { renderWakeSummary, summarizeWakeTail, type WakeSummary } from "../core/wake-summary.js";
// v0.9.8（组 O）：D7 未读裁决单一真源（panel/板面/checkpoint/守卫共用同一判据）+
// C1 上下文体积估算取数/判据/文案（core/checkpoint.ts；与 checkpoint 提醒同族——
// 超阈值只建议「先落盘再压缩/新会话」，不自动压缩）。
import {
  capacityLevelOf,
  CONTEXT_NUDGE_BYTES,
  CONTEXT_NUDGE_MESSAGES,
  contextOverThreshold,
  latestCheckpoint,
  readMailboxBytes,
  unreadCountFor,
  type ContextSizeSample,
} from "../core/checkpoint.js";
import type { ToolDeps } from "./core.js";
import { runCore } from "./core.js";

const _unused = _unusedRenderRegister;
void _unused;
void invalidParamsError;

// ---------------------------------------------------------------------------
// C3 容量挂载（M6）：惰性采样 + 判定（DESIGN-V0.6.md §3.3）。
// 只在 overview 调用时采样（无定时器）；采样/判定任何意外都降级为「不挂载」——
// 观测面永不为难任务板（安全底线：不崩）。
//
// v0.9.3（B2）：挂载补**闸状态**（唤醒闸读数 wakeGateStatus，engine/wake.ts 容量闸段）——
// 当前水位/单回合预估/阻塞原因（哪个条件命中）/下次重判时刻/本窗 wake-deferred 计数，
// team/status/panel 三视图同源（同一份读数进同一份 payload 与同一行文本）。
// 分层阈值（config.json capacity 段 > env > 缺省）同时进判定与展示——改文件即热生效。
// ---------------------------------------------------------------------------

interface CapacityMount {
  payload: Record<string, unknown>;
  lines: string[];
}

/** 闸状态摘要行片段（拼在 capacity 行尾；GREEN 不显示阻塞——只报未阻塞与计数）。 */
function wakeGateLineSuffix(gate: WakeGateStatus): string {
  const estimate = `单回合预估 ${formatBytesShort(gate.thresholds.turnEstimateBytes)}`;
  const count = `本窗 wake-deferred ${gate.deferredWindowCount}/${gate.deferredAlertThreshold}`;
  if (!gate.enabled) {
    return ` | 唤醒闸 关闭（wake_gate 生效值 false）| ${estimate}`;
  }
  let suffix: string;
  if (gate.blocked && gate.nextRetryAt !== null) {
    const conditions = gate.conditions.length > 0 ? gate.conditions.join(", ") : "原因见 wake-deferred 记录";
    suffix = ` | 唤醒闸 阻塞（${conditions}）下次重判 ${new Date(gate.nextRetryAt).toISOString()} | ${estimate} | ${count}`;
  } else {
    suffix = ` | 唤醒闸 开启·未阻塞 | ${estimate} | ${count}`;
  }
  // B3②：wake 关闭持续态（与容量闸正交的另一维度）在行尾披露，不另起行。
  if (gate.wakeOffSince !== null) {
    const offMin = Math.max(0, Math.round((Date.now() - gate.wakeOffSince) / 60_000));
    suffix += ` | wake 关闭持续 ${offMin}min（阈值 ${Math.round(gate.wakeOffAlertMs / 60_000)}min）`;
  }
  return suffix;
}

function formatBytesShort(n: number): string {
  if (!Number.isFinite(n) || n < 0) return String(n);
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)}GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)}MB`;
  return `${Math.round(n)}B`;
}

async function capacityMount(deps: ToolDeps, readOnly: boolean = false): Promise<CapacityMount | null> {
  let sample: CapacitySample;
  let verdict: CapacityVerdict;
  let gate: WakeGateStatus;
  let thresholds: CapacityThresholds;
  try {
    // v0.9.3（B1）：分层阈值现读（config.json capacity 段 > env > 内置默认）——判定与
    // 展示同源；闸状态读数同源（engine/wake.ts wakeGateStatus：活跃冷却 + 累积窗）。
    thresholds = resolveCapacityThresholds(deps.stateRoot, deps.env);
    sample = readOnly
      ? await sampleCapacityReadOnly(deps.env, capacityCacheFile(deps.stateRoot), Date.now())
      : await sampleCapacity(deps.env, capacityCacheFile(deps.stateRoot), Date.now());
    verdict = judgeCapacity(sample, deps.env, thresholds);
    gate = await wakeGateStatus(deps.stateRoot, deps.env, Date.now());
  } catch {
    return null;
  }
  // v0.8.1（29 红队 C4-O1 修复）：XC_MEM_WARN_WATERMARK 越界（0/负数/≥1/非数字）
  // 不再静默按缺省判定——payload 附 memWarnWatermarkFallback + 文本附 WARNING
  // （与 offline/stall 家族的回落披露同款两级）。
  const watermark = memWarnWatermarkInfoFromEnv(deps.env);
  const baseLines = formatCapacityLines(sample, verdict);
  return {
    payload: {
      capacity: {
        sampledAt: sample.sampledAt,
        totalBytes: sample.totalBytes,
        freeBytes: sample.freeBytes,
        watermark: sample.watermark,
        steadyTreeBytes: sample.steadyTreeBytes,
        headlessTurnCount: sample.headlessTurnCount,
        headlessTurnMaxRssBytes: sample.headlessTurnMaxRssBytes,
        degraded: sample.degraded,
        ...(sample.categoryCounts !== undefined ? { categoryCounts: sample.categoryCounts } : {}),
        // v0.10.0（组 D / R7）：无头进程树记账（按唤醒生命周期账本的 pid 汇总工作集）。
        // 采样失败时该字段缺席并如实标注（memberTreesError）——绝不让记账失败拖垮
        // 整个容量采样（观测面永不为难任务板）。
        ...(sample.memberTrees !== undefined ? { memberTrees: sample.memberTrees } : {}),
        ...(sample.memberTreesError !== undefined ? { memberTreesError: sample.memberTreesError } : {}),
        red: verdict.red,
        violated: verdict.violated,
        detail: verdict.detail,
        ...(watermark.fellBack ? { memWarnWatermarkFallback: true } : {}),
        // v0.9.3（B2）：闸状态块（键集冻结见 PROTOCOL §15.6；三视图同源）。
        wakeGate: {
          enabled: gate.enabled,
          blocked: gate.blocked,
          conditions: gate.conditions,
          blockedScopes: gate.blockedScopes,
          nextRetryAt: gate.nextRetryAt,
          deferredWindowCount: gate.deferredWindowCount,
          deferredAlertThreshold: gate.deferredAlertThreshold,
          wakeOffSince: gate.wakeOffSince,
          wakeOffAlertMs: gate.wakeOffAlertMs,
          thresholds: gate.thresholds,
          thresholdSources: gate.thresholdSources,
          ...(gate.warnings.length > 0 ? { warnings: gate.warnings } : {}),
        },
      },
    },
    // 闸摘要拼在容量行尾（status 视图只取 lines[0]——并入首行三视图才都看得见；
    // 不加新行：status 行序冻结 team/tasks/capacity/checkpoint/unread）。
    lines: [
      `${baseLines[0]}${wakeGateLineSuffix(gate)}`,
      ...baseLines.slice(1),
      ...(watermark.fellBack ? [MEM_WATERMARK_FALLBACK_WARNING] : []),
      // 分层畸形/越界披露（file 键畸形 + env 非法；wakeGate.warnings 同内容进 payload）。
      ...(thresholds.warnings.length > 0 ? [...new Set(thresholds.warnings)] : []),
    ],
  };
}
// ---------------------------------------------------------------------------
// v0.7（C8，M4）离线成员挂载（DESIGN-V0.7.md §4.3）：只读 peer 扫描 + 离线判据。
// 与 capacityMount 同纪律：任何意外（peer 根不可读/扫描失败）→ 返回 null = 不挂载，
// 任务板与其余观测块不受影响（安全底线：不崩）。
// ---------------------------------------------------------------------------

interface OfflineMount {
  members: OfflineMember[];
  lines: string[];
  /** XC_OFFLINE_MINUTES 低于 stale 阈值被钳制（挂载面附 WARNING）。 */
  clamped: boolean;
  /**
   * v0.7.2（C8-B4 修复）：XC_OFFLINE_MINUTES 设了非法值（0/负数/非数字）——
   * 已按内置缺省 240min 回落，挂载面附 WARNING 披露（不再静默）。
   */
  fellBack: boolean;
}

async function offlineMembersMount(deps: ToolDeps, team: TeamState, now: number, scan: PeerScanResult | null): Promise<OfflineMount | null> {
  try {
    const staleMs = staleThresholdMsFromEnv(deps.env);
    const threshold = offlineThresholdMsFromEnv(deps.env, staleMs);
    // 只读扫描（sweep:false）由调用方传入（team/status/liveness 三处共用一次扫描）；
    // 扫描失败（null）= 观测块不挂载（同 capacityMount 纪律：观测面永不为难任务板）。
    if (scan === null) return null;
    // v0.9.5（A3/V094-14）：按成员派生会话记录 pid 证据（读 sessions/<sid>.json 一次 +
    // deriveSessionPidEvidence 单一派生点 + pidAlive 探测）注入 offlineMembers——与成员
    // 行（memberLivenessView）/判死面（watchdog）同判据。旧实现不传 pid：成员行判 dead
    // 而本清单报 null 的三面自相矛盾（V094-14）由此收口。读失败 = 无证据（判据不参与，
    // 保守方向，不猜）。
    const pidEvidence = new Map<string, SessionPidEvidence | undefined>();
    for (const member of team.members) {
      try {
        const record = await readSession(deps.stateRoot, member.sessionId);
        pidEvidence.set(member.key, deriveSessionPidEvidence(record, now, pidAlive));
      } catch {
        pidEvidence.set(member.key, undefined);
      }
    }
    // v0.9.6（A8/V095-21）：注入 stale 阈值 → 每个命中任务带 requeueAtMs（待回池的预计
    // 回池时刻），Offline 行与板面任务行 / handoff / 死亡文案四面同口径。
    const members = offlineMembers(team, scan, now, threshold.ms, {
      sessionPidFor: (member) => pidEvidence.get(member.key),
      requeueStaleMs: staleMs,
    });
    if (members.length === 0 && !threshold.clamped && !threshold.fellBack) return null;
    return { members, lines: members.map(offlineMemberLine), clamped: threshold.clamped, fellBack: threshold.fellBack };
  } catch {
    return null;
  }
}

/**
 * v0.9.6（A8/V095-21）：板面任务行的「待回池 + 回池时刻」标注（纯函数）——任务挂在
 * **已判死（pid-dead）**的属主名下且仍属 stale 清扫域（claimed/in_progress）时，该任务
 * 会在 stale 阈值到期后被自动回池（graph.staleTasks 同判据）；此前的冻结窗内，板面行 /
 * Offline 行 / handoff 待回池面 / 死亡文案四面统一显示「待回池 + updatedAt+阈值」。
 * 返回 undefined = 不标注（属主未判死 / 任务不在清扫域 / 已回池无属主）。
 */
function requeuePendingAtMs(
  task: { assignee: string | null; status: string; updatedAt: number },
  liveness: LivenessMount | null,
  staleMs: number,
): number | undefined {
  if (task.assignee === null) return undefined;
  // StatusSnapshotTask.status 是宽容 string（core/snapshot.ts）；清扫域判据按值域收缩。
  if (!SWEEPABLE_TASK_STATUSES.includes(task.status as TaskStatus)) return undefined;
  if (liveness?.views.get(task.assignee)?.state !== 'dead') return undefined;
  return task.updatedAt + staleMs;
}

/**
 * v0.9（G-9，PROTOCOL §12.4）：成员活性挂载——xc_overview team/panel/status 三视图
 * 共用的取数与计数（单一实现保证跨面口径一致）。会话记录逐成员只读（失败按无记录
 * = idle 保守呈现）；peer 扫描（dead 判据）由调用方传入（与 offline 挂载共用同一
 * 次只读扫描，扫描不可用 = 不判 dead，观测面降级不崩）。
 *
 * v0.9.1 r4（V090-01 观测 + 口径统一）：挂载同时读**引擎证言**（registry/witness/<sid>.json，
 * 与清扫豁免同一读取路径），成员行展示 `liveness.witness`——「自述 state」与「豁免真实
 * 输入」在同一行并列，lead 一眼看出「展示 running 但证言缺失/陈旧」的异常长豁免形态。
 *
 * v0.9.3（C1 活性四判据合判）：挂载补第③④判据的落盘读取——证言（已有，witnessMap）
 * 与**成员邮箱文件写入 mtime**（inboxFile 的 stat；读失败 = 该判据无声），一并注入
 * memberLivenessView 的合判输入，成员行新增 `liveness.livenessSources`（四判据各自
 * 可判活；空 = 全静默）。新鲜窗按 env 解析后注入（core 不解析 env），与 stale 阈值同源。
 */
interface LivenessMount {
  /** 成员键 → 活性视图（三视图同形；r4 起含 witness 快照，v0.9.3 起含判据来源）。 */
  views: Map<string, MemberLivenessRow>;
  /** 成员键 → 引擎证言（豁免判定的真实输入；undefined = 无证言）。 */
  witness: Map<string, SessionWitness | undefined>;
  /** 三态计数（文本行紧凑呈现用）。 */
  counts: { running: number; idle: number; dead: number };
}

/** 三视图成员行的活性块（r4：自述视图 + 引擎证言快照；v0.9.3 C1：+ 判据来源）。 */
interface MemberLivenessRow extends SessionLivenessView {
  /** 引擎证言快照（清扫豁免的真实输入）；null = 无证言（不豁免）。 */
  witness: { kind: SessionWitnessKind; ageMin: number } | null;
}

async function livenessMount(deps: ToolDeps, team: TeamState, now: number, scan: PeerScanResult | null): Promise<LivenessMount> {
  const views = new Map<string, MemberLivenessRow>();
  const witnessMap = new Map<string, SessionWitness | undefined>();
  const counts = { running: 0, idle: 0, dead: 0 };
  // v0.9.3（C1）：四判据新鲜窗 = stale 清扫阈值的生效值（core 纯函数不解析 env）。
  const freshMs = staleThresholdMsFromEnv(deps.env);
  for (const member of team.members) {
    let record;
    try {
      record = await readSession(deps.stateRoot, member.sessionId);
    } catch {
      record = undefined; // 记录读失败 = 无记录（保守 idle，不崩观测面）
    }
    let witness: SessionWitness | undefined;
    try {
      witness = await readSessionWitness(deps.stateRoot, member.sessionId);
    } catch {
      witness = undefined; // 证言读失败 = 无证言（保守：不豁免）
    }
    witnessMap.set(member.key, witness);
    // 第④判据：成员邮箱文件写入 mtime（投递/消费确认都在动它）。读失败/文件缺失 =
    // 该判据无声（不猜）——stat 失败与「很久没写」是两件事，只有前者静默。
    let mailboxMtimeMs: number | undefined;
    try {
      mailboxMtimeMs = (await stat(inboxFile(deps.stateRoot, team.teamId, member.key))).mtimeMs;
    } catch {
      mailboxMtimeMs = undefined;
    }
    const view = memberLivenessView(member, record, scan ?? undefined, now, {
      freshMs,
      ...(witness !== undefined ? { witness } : {}),
      ...(mailboxMtimeMs !== undefined ? { mailboxMtimeMs } : {}),
    });
    views.set(member.key, {
      ...view,
      witness: witness === undefined
        ? null
        : { kind: witness.kind, ageMin: Math.max(0, Math.round((now - witness.ts) / 60_000)) },
    });
    counts[view.state] += 1;
  }
  return { views, counts, witness: witnessMap };
}

/** 只读 peer 扫描的安全封装（offline/liveness 挂载共用；失败 → null = 观测块降级）。 */
async function scanPeersSafe(deps: ToolDeps, now: number): Promise<PeerScanResult | null> {
  try {
    return await scanPeers(peerRootFromEnv(deps.env), now, { sweep: false });
  } catch {
    return null;
  }
}

/** 紧凑活性文本行（team/panel 文本面统一格式；status 文本行序冻结，活性只在 payload）。 */
function livenessTextLine(counts: LivenessMount["counts"]): string {
  return `liveness: running ${counts.running} / idle ${counts.idle} / dead ${counts.dead}`;
}

/**
 * v0.10.0（组 D / G-25）：职能声明的**文本面**折叠（控制字符清成空格 + trim）——
 * payload 给清洗后的入库原值（写入侧 sanitizeDuty 已洗），文本行再折一次是防御
 * 纵深（外部手改 team.json 的可能），与 handoff/checkpoint 的 foldLine 同口径。
 */
function foldForLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

/** v0.10.0（组 D / R4）：后台回合进行中的紧凑文本行（team/panel 文本面统一格式）。 */
function headlessTextLine(headless: Map<string, HeadlessTurnFlag>): string {
  return `headless: ${[...headless.keys()].join("、")} 后台回合进行中`
    + '（引擎事件：wake 后 session-running、其后未见 session-idle）';
}

// ---------------------------------------------------------------------------
// v0.9.3（A2）：唤醒三级指标挂载（spawn-ok / child-alive / consumed）。
// 判据与实现单一真源在 engine/wake.ts（readWakeTierCounts 读 engine.jsonl 尾部窗口）——
// 本文件只做**统计行**（取数 + payload 块 + 文本行），不复制任何判据。
// 与 capacityMount/offlineMembersMount 同纪律：任何读取意外 → null = 不挂载
// （观测面永不为难任务板）。全零 = 不挂载（没有唤醒发生过，不必占一行）。
// ---------------------------------------------------------------------------

interface WakeTierMount {
  payload: Record<string, unknown>;
  line: string;
}

async function wakeTierMount(deps: ToolDeps): Promise<WakeTierMount | null> {
  try {
    const counts = await readWakeTierCounts(deps.stateRoot);
    if (counts.spawnOk === 0 && counts.childAlive === 0 && counts.consumed === 0) return null;
    return {
      payload: {
        wake: {
          spawnOk: counts.spawnOk,
          childAlive: counts.childAlive,
          consumed: counts.consumed,
          windowBytes: counts.windowBytes,
          windowMs: counts.windowMs,
        },
      },
      line: wakeTierCountsLine(counts),
    };
  } catch {
    return null;
  }
}

export const OverviewShape = {
  view: z.enum(["team", "peers", "panel", "timeline", "status"]).optional().describe(
    "缺省 team：任务板+成员+未读；peers：本机可寻址 peer 清单；panel：self+peers+members+tasks+入站策略+容量+停滞；"
    + "timeline：引擎日志时间线（ts 降序；limit 缺省 20 上限 100，offset=自最新往回跳过 N 条的位置游标，预算截断披露+续读指针，跳过行计 skippedEvents，尾窗截断每页披露 olderEventsOmitted）；"
    + "status：紧凑状态视图（任务七态计数/stalled/容量色+水位/离线成员/checkpoint 年龄/未读数/上下文体积估算（context 块+超阈值建议行，不自动压缩），替代状态栏）。"
    + "timeline 只读且不修复团队板、不写审计；team/panel 的容量采样可能更新缓存",
  ),
  history: z.boolean().optional().describe("附 lead 角色变更史（R-7）"),
  offset: z.number().int().min(0).optional().describe(
    "分页起点：team=任务板自头部偏移；peers=清单自头部偏移；timeline=自最新往回跳过 N 条的位置游标（语义不同，防误用；实时追加下会漂移）",
  ),
  limit: z.number().int().min(1).optional().describe("仅 view=timeline：单页事件条数（缺省 20，上限 100，超限钳制并披露 limitClamped）"),
  summary: z.enum(["wake"]).optional().describe("仅 view=timeline：附唤醒失败归并只读摘要（按目标与稳定原因代码分组，同目标同 nonce 合并且具体原因优先）"),
} as const;

export type OverviewArgs = {
  view?: "team" | "peers" | "panel" | "timeline" | "status";
  history?: boolean;
  offset?: number;
  limit?: number;
  summary?: "wake";
};

export interface TeamOverviewCore {
  /** 队内全景（原任务板核心 1:1 平移；teamId 死参移除；板面按优先级排序）。 */
  xc_status(args: { history?: boolean; offset?: number }, connectionKey: string): Promise<ToolResult>;
}

/** 交叠组同时给出文本与 JSON 成本；pairs 是唯一交叠事实，taskIds 仅作检索提示。 */
function writeOverlapGroupText(group: WriteOverlapGroup): string {
  const omitted = `${group.taskIdsOmitted > 0 ? `; taskIdsOmitted=${group.taskIdsOmitted}` : ""}${group.pairsOmitted > 0 ? `; pairsOmitted=${group.pairsOmitted}` : ""}`;
  return `${JSON.stringify(group.key)}=[${group.taskIds.join(", ")}] (${group.relation}; pairs=${JSON.stringify(group.pairs)}${omitted})`;
}

/** 交叠固定文案与实际展示组共用同一渲染，预算按真实长度记账。 */
function writeDeclarationsText(groups: readonly WriteOverlapGroup[], undeclaredCount: number, omitted: number): string {
  return `\nWrite declarations: ${groups.map(writeOverlapGroupText).join(", ") || (omitted > 0 ? "(omitted by budget)" : "(no overlap)")}; undeclared=${undeclaredCount}`
    + (omitted > 0 ? `; omitted=${omitted}` : "")
    + ". Compared by declared keys using path-segment matching, not filesystem truth; no exclusivity or ownership guarantee. Group taskIds are not necessarily pairwise overlapping; pairs is authoritative.";
}

/** 交叠预算不足时整组省略，不借用分页原语的“首项必展示”。 */
function strictWriteWindow(costs: readonly number[], budgetTotal: number): number {
  let sum = 0;
  let count = 0;
  for (const cost of costs) {
    if (sum + cost > budgetTotal) break;
    sum += cost;
    count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// 队内全景核心（原 tools.ts 平移；差异：teamId 移除 + 板面 priority 排序 + stalled 挂载）
// ---------------------------------------------------------------------------

export function createTeamOverviewCore(deps: ToolDeps): TeamOverviewCore {
  const { stateRoot } = deps;
  return {
    async xc_status(args, connectionKey) {
      return runCore(stateRoot, async () => {
        const teamId = "default"; // v1 单队固定 default（v0.6：teamId 调用面参数移除）
        const bound = identityStore.get(connectionKey); // 豁免注册（§2.8）：未注册省略个人字段
        const team = await readTeamForObservation(stateRoot, teamId);
        const me = bound !== undefined && (team === undefined || memberBindingVerdict(team, bound.agentKey, bound.sessionId) !== "identity_stale") ? bound : undefined;
        const now = Date.now();
        // v0.5（R-23）：任务 result/error 观测面截断（磁盘真源 team.json 不动，xc_read scope:"task" 拉全文）。
        const budget = receiverInjectBudget(contextCharsFromEnv(deps.env), deps.env);
        const hasWriteDeclarations = hasActiveWriteDeclarations(team?.tasks ?? []);
        const writeOverlap = hasWriteDeclarations
          ? computeWriteOverlaps(team?.tasks ?? [])
          : { writeConflicts: [], undeclaredCount: 0 };

        const snapshot: StatusSnapshot = {
          teamId,
          generatedAt: now,
          phase: team?.phase ?? "none",
          founderKey: team?.founderKey ?? "(no team yet)",
          members: (team?.members ?? []).map((m) => ({
            key: m.key,
            sessionId: m.sessionId,
            role: m.role,
            lastSeen: m.lastSeen,
            // v0.10.10（恢复排队与直接唤醒）：查板写快照的成员行补 openTaskId——与
            // core/snapshot.ts 的 buildSnapshot 共用 orderedExecutingTasks 首位这一
            // 取值规则（两个写入者同序；没有执行任务时为 null）。
            openTaskId: orderedExecutingTasks(team?.tasks ?? [], m.key)[0]?.id ?? null,
          })),
          // v0.6（C2）：板面按 sortTasksForBoard（priority → createdAt，stable）排序呈现。
          tasks: sortTasksForBoard(team?.tasks ?? []).map((t) => {
            const result = t.result === null ? null : truncateField(t.result, budget.item, sha256Of);
            const error = t.error === null ? null : truncateField(t.error, budget.item, sha256Of);
            return {
              id: t.id,
              title: t.title,
              status: t.status,
              assignee: t.assignee,
              attempt: t.attempt,
              attemptId: t.attemptId,
              dependsOn: t.dependsOn,
              createdBy: t.createdBy,
              result: result === null ? null : result.text,
              ...(result !== null && result.truncated ? { resultTruncated: result.truncated } : {}),
              error: error === null ? null : error.text,
              ...(error !== null && error.truncated ? { errorTruncated: error.truncated } : {}),
              evidenceCount: t.evidence.length,
              updatedAt: t.updatedAt,
              ...(t.dispatchDelivery === "pending" ? { dispatchDelivery: "pending" as const } : {}),
            };
          }),
          unread: {},
        };

        if (team !== undefined) {
          // 读路径无锁（§2.7-5）：孤儿引用 + 回执矛盾检测（故障注-1/2 修复口径不变）。
          const orphanTasks: Record<string, string[]> = {};
          const staleReceipts: Record<string, string[]> = {};
          for (const m of team.members) {
            const msgs = await readMailbox(stateRoot, teamId, m.key);
            snapshot.unread[m.key] = countUnreadFor(team, msgs);
            const orphans = orphanTaskIds(team, msgs);
            if (orphans.length > 0) orphanTasks[m.key] = orphans;
            const stale = staleCompletedReceiptTaskIds(team, msgs);
            if (stale.length > 0) staleReceipts[m.key] = stale;
          }
          if (Object.keys(orphanTasks).length > 0) {
            snapshot.orphanTasks = orphanTasks;
          }
          if (Object.keys(staleReceipts).length > 0) {
            snapshot.staleCompletedReceipts = staleReceipts;
          }
          if (me !== undefined) {
            snapshot.me = { agentKey: me.agentKey, unread: snapshot.unread[me.agentKey] ?? 0 };
          }
        }
        const recoveryNotice = lastTeamRecoveryNotice(stateRoot, teamId);
        if (recoveryNotice !== undefined) {
          snapshot.stateRecovery = {
            at: recoveryNotice.at,
            defect: recoveryNotice.defect,
            backup: recoveryNotice.backup,
            rolledBackTaskIds: recoveryNotice.rolledBackTaskIds,
          };
        }

        // 快照落盘仅限**已存在**的团队（v0.5.3 A2 修复口径不变）。
        if (team !== undefined) {
          await writeSnapshot(stateRoot, teamId, snapshot);
        }
        const orphanTasks = snapshot.orphanTasks;
        const staleCompletedReceipts = snapshot.staleCompletedReceipts;

        // v0.5.2（SCALE-1 修复）：板面接入注入预算（窗口 + boardTruncated 指针）。
        const allTasks = snapshot.tasks;
        const boardOffset = Math.max(0, Math.trunc(args.offset ?? 0));
        const page = allTasks.slice(boardOffset);
        const historyEntries = args.history === true && team !== undefined ? (team.leadHistory ?? []) : [];
        const historyCosts = historyEntries.map((entry) => JSON.stringify(entry).length + 2);
        const fixedChars =
          renderStatusTable({ ...snapshot, tasks: [], ...(allTasks.length > 0 ? { boardTotal: allTasks.length } : {}) }).length
          + STATUS_TASK_TABLE_HEADER.length
          + JSON.stringify({ ...snapshot, tasks: [] }).length
          + BOARD_TRUNCATION_NOTE_MAX_CHARS;
        const writeFixedText = hasWriteDeclarations
          ? writeDeclarationsText([], writeOverlap.undeclaredCount, writeOverlap.writeConflicts.length)
          : "";
        const writePayloadFixed = hasWriteDeclarations
          ? JSON.stringify({
              writeConflicts: [], undeclaredCount: writeOverlap.undeclaredCount,
              ...(writeOverlap.writeConflicts.length > 0 ? { writeConflictsOmitted: writeOverlap.writeConflicts.length } : {}),
            }).length
          : 0;
        const nonTaskBudget = Math.max(0, budget.total - fixedChars - writeFixedText.length - writePayloadFixed);
        const boardCosts = page.map((t) => statusTaskRowText(t).length + JSON.stringify(t).length);
        let boardShown: number;
        let historyShown: number;
        let writeShown = 0;
        if (hasWriteDeclarations) {
          // 有声明时任务板优先；交叠只花任务板与历史之后的剩余预算。
          boardShown = batchWindowCount(boardCosts, nonTaskBudget);
          const boardSpent = boardCosts.slice(0, boardShown).reduce((sum, cost) => sum + cost, 0);
          const historyCostsForBoard = historyEntries.map((entry) => JSON.stringify(entry).length + 2);
          historyShown = args.history === true
            ? batchWindowCount(historyCostsForBoard, Math.max(0, nonTaskBudget - boardSpent))
            : 0;
          const historySpentForBoard = historyCostsForBoard.slice(0, historyShown).reduce((sum, cost) => sum + cost, 0);
          const writeCosts = writeOverlap.writeConflicts.map((group) => writeOverlapGroupText(group).length + JSON.stringify(group).length + 2);
          writeShown = strictWriteWindow(writeCosts, Math.max(0, nonTaskBudget - boardSpent - historySpentForBoard));
        } else {
          // 无声明路径保持原预算顺序与逐字节输出。
          historyShown = args.history === true
            ? batchWindowCount(historyCosts, nonTaskBudget)
            : 0;
          const historySpent = historyCosts.slice(0, historyShown).reduce((sum, cost) => sum + cost, 0);
          boardShown = batchWindowCount(boardCosts, Math.max(0, nonTaskBudget - historySpent));
        }
        const windowedTasks = page.slice(0, boardShown);
        const historyTruncated = historyShown < historyEntries.length;
        const boardTruncated = boardOffset + boardShown < allTasks.length;

        // v0.6（C5）：停滞挂载（team 视图；blocked 超阈以 blocked-long 单列）。
        // v0.8.1（C4-F2）：阈值解析三态一次算完（clamped 钳制 / fellBack 非法回落），
        // 与 offline 家族同款两级披露（payload 键 + WARNING）——0/负数/非数字不再静默。
        // v0.9.6（A8/V095-21）：stale 阈值一次取值两用（stall 挂载 + 板面待回池标注）。
        const staleMs = staleThresholdMsFromEnv(deps.env);
        const stall = stallThresholdMs(deps.env, staleMs);
        const stalled = team !== undefined ? stalledTasks(team.tasks, now, stall.ms) : [];
        const stallClamped = team !== undefined && stall.clamped;
        const stallFellBack = team !== undefined && stall.fellBack;

        await logEngineEvent(stateRoot, {
          event: "status",
          teamId,
          agentKey: me?.agentKey ?? null,
          tasks: snapshot.tasks.length,
          ...(orphanTasks !== undefined ? { orphanAgents: Object.keys(orphanTasks).length } : {}),
          ...(boardTruncated ? { boardShown: boardShown, boardOffset: boardOffset, boardBudgetChars: budget.total } : {}),
          ...(stalled.length > 0 ? { stalled: stalled.length } : {}),
        });

        // C3 挂载（M6）：容量采样在 payload 组装前做；采样失败只丢观测块，任务板不受影响。
        const capacity = await capacityMount(deps);
        // v0.7（C8，M4）离线成员挂载：同 capacity 纪律（扫描失败只丢观测块）。
        // v0.9（G-9）：只读 peer 扫描一次（offline 判死 + 成员活性两处共用），
        // 成员活性挂载同纪律（读失败只丢观测块）。
        // v0.9.8（组 O R2）：同一次扫描供成员行可寻址名（peerName）解析——
        // sessionId → 活跃 peer 花名（与 panel agents() 同一函数，两面一致）。
        const peerScan = team !== undefined ? await scanPeersSafe(deps, now) : null;
        const peerNames = peerNameBySessionId(peerScan);
        const offlineMount = team !== undefined ? await offlineMembersMount(deps, team, now, peerScan) : null;
        const liveness = team !== undefined ? await livenessMount(deps, team, now, peerScan) : null;
        // v0.9.3（A2）：唤醒三级指标计数（engine.jsonl 尾部窗口；无唤醒不挂载）。
        const wakeTiers = await wakeTierMount(deps);
        // v0.10.0（组 D / R4）：**后台回合进行中**（引擎事件判据：session-running
        // 晚于 session-idle 且其间有过 wake——注册表自述活性不可信，不参与本判据）。
        // 与 liveness/wakeTiers 同纪律：读取意外 → 空 Map（不虚报、不崩观测面）。
        const headless: Map<string, HeadlessTurnFlag> = team !== undefined
          ? await headlessTurnMembers(deps.stateRoot, team)
          : new Map();
        // v0.10.0（组 D / G-25）：职能声明清单（payload 机器可读面；文本行另行折叠）。
        const dutyEntries = team !== undefined
          ? team.members
              .filter((m) => m.duty !== undefined && m.duty.trim() !== '')
              .map((m) => ({ key: m.key, duty: m.duty! }))
          : [];
        // v0.9.1 r4（V090-01 观测，V090-GUIDANCE-R4）：清扫豁免连续 defer 的**累计期数**
        // （「豁免 N×阈值」）——与 sweepOwnerGuard 同一证言读取路径（livenessMount.witness），
        // lead 在任务板可见异常长豁免（自述 running 但证言缺失/陈旧另在豁免审计留痕）。
        // 只对 SWEEPABLE 且已超阈的任务计算；无豁免任务的板面形状不变。
        const exemptPeriods = new Map<string, { periods: number; reason: SweepOwnerGuard }>();
        if (team !== undefined && liveness !== null) {
          const staleMs = staleThresholdMsFromEnv(deps.env);
          for (const t of team.tasks) {
            if (!SWEEPABLE_TASK_STATUSES.includes(t.status)) continue;
            if (t.assignee === null || now - t.updatedAt <= staleMs) continue;
            const guard = sweepOwnerGuard(liveness.witness.get(t.assignee), now, staleMs);
            if (guard === null) continue;
            exemptPeriods.set(t.id, {
              periods: Math.max(1, Math.floor((now - t.updatedAt) / staleMs)),
              reason: guard,
            });
          }
        }
        const rollbackWarnings: string[] = [];
        const payload = {
          ...snapshot,
          // r4（V090-01 观测）：豁免期数进任务板行（机器可读；仅被豁免的超阈任务带）。
          // v0.9.6（A8/V095-21）：死亡成员名下的未回池任务 → 板面行统一「待回池 + 回池
          // 时刻」（requeuePending/requeueAtMs）——与 Offline 行 / handoff 待回池面 /
          // 死亡文案四面同口径，冻结窗内不再出现「建议重派 vs 任务仍 claimed」的矛盾。
          tasks: windowedTasks.map((t) => {
            const exempt = exemptPeriods.get(t.id);
            const requeueAtMs = requeuePendingAtMs(t, liveness, staleMs);
            const withRequeue = requeueAtMs === undefined
              ? t
              : { ...t, requeuePending: true, requeueAtMs };
            return exempt === undefined
              ? withRequeue
              : { ...withRequeue, sweepExemptPeriods: exempt.periods, sweepExemptReason: exempt.reason };
          }),
          ...(args.history === true && team !== undefined
            ? {
                // v0.8.1（M05 收口）：与同一 payload 的 members[].isLead（leadKeyOf 兜底）
                // 及 status 视图的 leadKey 同源——直读 team.leadKey 会在无显式 lead 时
                // 给 null，而 isLead 又按 founder 判 true，同一块自相矛盾（29 红队 M05
                // 的同类形态）。leadSince/leadHistory 仍是原始字段（无显式 lead 时
                // leadSince=null，属「角色未显式移交」的真实事实）。
                leadKey: leadKeyOf(team) ?? null,
                leadSince: team.leadSince ?? null,
                leadHistory: historyEntries.slice(0, historyShown),
                ...(historyTruncated
                  ? { leadHistoryTruncated: { shown: historyShown, total: historyEntries.length, budgetChars: budget.total } }
                  : {}),
              }
            : {}),
          ...(boardTruncated
            ? {
                boardTruncated: {
                  shown: boardShown,
                  total: allTasks.length,
                  offset: boardOffset,
                  budgetChars: budget.total,
                },
              }
            : {}),
          members: team !== undefined
            ? team.members.map((m) => ({
                // 与 snapshot.members 同基字段（key/sessionId/role/lastSeen）——直接映射
                // 花名册而非快照，只为把 duty/headlessTurn 两个新观测面带上（snapshot.ts
                // 的 StatusSnapshotMember 属别组文件域，不动）。
                key: m.key,
                sessionId: m.sessionId,
                role: m.role,
                lastSeen: m.lastSeen,
                state: m.state ?? "ready",
                ...(m.state === "failed" && m.error !== undefined ? { error: m.error } : {}),
                isLead: m.key === leadKeyOf(team),
                // v0.10.0（组 D / G-25）：职能声明（absent = 未声明/旧记录）。
                ...(m.duty !== undefined && m.duty.trim() !== '' ? { duty: m.duty } : {}),
                // v0.9（G-9）：成员行暴露活性（三视图统一口径 {state, stateAgeMin, lastEventAgeMin}）。
                ...(liveness?.views.get(m.key) !== undefined ? { liveness: liveness.views.get(m.key) } : {}),
                // v0.9.8（组 O R2）：成员行补**可寻址名**——跨会话 peer 花名（ absent =
                // 当前无活跃 peer 记录，仅队内 key 可达）。队内 key 恒在 `key` 列；
                // 解析与 panel agents() 同一函数（peerNameBySessionId），两面一致。
                ...(peerNames.get(m.sessionId) !== undefined ? { peerName: peerNames.get(m.sessionId)! } : {}),
                // v0.10.0（组 D / R4）：后台回合进行中标记（引擎事件判据；三视图同形）。
                ...(headless.get(m.key) !== undefined ? { headlessTurn: headless.get(m.key)! } : {}),
              }))
            : snapshot.members,
          // v0.9（G-9）挂载点：liveness 三态计数（成员行已逐个带 liveness 细节）。
          ...(liveness !== null ? { liveness: { ...liveness.counts } } : {}),
          // v0.10.0（组 D / G-25）挂载点：职能声明清单（无声明 = 不出键）。
          ...(dutyEntries.length > 0 ? { duties: dutyEntries } : {}),
          ...(hasWriteDeclarations
            ? {
                writeConflicts: writeOverlap.writeConflicts.slice(0, writeShown),
                undeclaredCount: writeOverlap.undeclaredCount,
                ...(writeShown < writeOverlap.writeConflicts.length
                  ? { writeConflictsOmitted: writeOverlap.writeConflicts.length - writeShown }
                  : {}),
              }
            : {}),
          // v0.10.0（组 D / R4）挂载点：后台回合进行中清单（含判定依据的两个事件时刻）。
          ...(headless.size > 0 ? { headlessTurns: [...headless.values()] } : {}),
          // C5 挂载点：stalled / 建议行 / 阈值钳制 WARNING / v0.8.1（C4-F2）非法回落披露。
          ...((stalled.length > 0 || stallClamped || stallFellBack)            ? {
                stalled: stalled.map((flag) => ({ ...flag, suggestion: stallSuggestion(flag.kind, flag.status) })),
                ...(stallClamped ? { stalledThresholdClamped: true } : {}),
                ...(stallFellBack ? { stalledThresholdFallback: true } : {}),
              }
            : {}),
          // C3 挂载（M6）：capacity 块（采样失败则不挂载，任务板不受影响）。
          ...(capacity !== null ? capacity.payload : {}),
          // v0.7（C8，M4）挂载点：offlineMembers 块（离线成员 + 名下待转交任务 + 证据）。
          ...(offlineMount !== null && (offlineMount.members.length > 0 || offlineMount.clamped || offlineMount.fellBack)            ? {
                offlineMembers: offlineMount.members,
                ...(offlineMount.clamped ? { offlineThresholdClamped: true } : {}),
                ...(offlineMount.fellBack ? { offlineThresholdFallback: true } : {}),
              }
            : {}),
          // v0.9.3（A2）挂载点：唤醒三级指标计数（spawn-ok / child-alive / consumed）。
          ...(wakeTiers !== null ? wakeTiers.payload : {}),
        };
        if (staleCompletedReceipts !== undefined) {
          const parts = Object.entries(staleCompletedReceipts)
            .map(([agentKey, ids]) => `${agentKey}: ${ids.join(", ")}`)
            .join("; ");
          rollbackWarnings.push(
            `WARNING board/receipt contradiction (tasks show unfinished but a completed receipt is on file — state was rolled back, claiming those tasks is refused): ${parts}`,
          );
        }
        const recoveryWarning = teamRecoveryWarning(stateRoot, teamId);
        if (recoveryWarning !== undefined) rollbackWarnings.push(recoveryWarning);
        if (stallClamped) {
          rollbackWarnings.push(
            "WARNING XC_STALL_MINUTES 低于僵尸清扫阈值（XC_STALE_TASK_MINUTES）——stall 阈值已按 stale 阈值钳制（无在途唤醒的死任务会先被清扫回池，stall 面轮不到展示）",
          );
        }
        // v0.8.1（C4-F2 修复）：非法值（0/负数/非数字）不再静默回落——与 offline 家族
        // （v0.7.2 C8-B4）同款两级披露：payload stalledThresholdFallback + 本 WARNING。
        if (stallFellBack) {
          rollbackWarnings.push(
            "WARNING XC_STALL_MINUTES 非法（须为有限正数；0/负数/非数字不被接受）——已回落内置缺省 120min（stall 检测本身按缺省值正常交付）；如只想用缺省值请取消该 env 设置",
          );
        }
        if (offlineMount !== null && offlineMount.clamped) {
          rollbackWarnings.push(
            "WARNING XC_OFFLINE_MINUTES 低于僵尸清扫阈值（XC_STALE_TASK_MINUTES）——离线阈值已按 stale 阈值钳制（无进展任务会先被 stale 回收，idle-timeout 分支轮不到展示）",
          );
        }
        // v0.7.2（C8-B4 修复）：非法值（0/负数/非数字）不再静默回落——明示已按缺省 240min 接管。
        if (offlineMount !== null && offlineMount.fellBack) {
          rollbackWarnings.push(
            "WARNING XC_OFFLINE_MINUTES 非法（须为有限正数；0/负数/非数字不被接受）——已回落内置缺省 240min（安全方向：取最保守的离线阈值）；如只想用缺省值请取消该 env 设置",
          );
        }
        const text = renderStatusTable({
          ...snapshot,
          tasks: windowedTasks,
          ...(windowedTasks.length !== allTasks.length
            ? { boardTotal: allTasks.length }
            : {}),
        })
          + (boardTruncated
            ? `\n${renderBoardTruncationNote(boardOffset + boardShown, allTasks.length, budget.total)}`
            : "")
          + (rollbackWarnings.length > 0 ? `\n${rollbackWarnings.join("\n")}` : "")
          + (stalled.length > 0            ? `\nStalled: ${stalled.map((f) => `${f.taskId}(${f.kind}, idle ${f.idleForMin}min → ${stallSuggestion(f.kind, f.status)})`).join(", ")}`
            : "")
          + (offlineMount !== null && offlineMount.members.length > 0            ? `\nOffline: ${offlineMount.lines.join(", ")}`
            : "")
          // v0.9（G-9）：活性计数行（成员细节在 payload members[].liveness）。
          + (liveness !== null ? `\n${livenessTextLine(liveness.counts)}` : "")
          + ((team?.members ?? []).some((m) => (m.state ?? "ready") !== "ready")
            ? `\nMember states: ${(team?.members ?? []).filter((m) => (m.state ?? "ready") !== "ready")
                .map((m) => `${m.key}=${m.state ?? "ready"}${m.state === "failed" && m.error !== undefined ? ` (${foldForLine(m.error)})` : ""}`)
                .join(", ")}`
            : "")
          // v0.10.0（组 D / G-25）：职能声明行（成员细节在 payload members[].duty）。
          + (dutyEntries.length > 0            ? `\nduty: ${dutyEntries.map((e) => `${e.key}=${foldForLine(e.duty)}`).join(", ")}`
            : "")
          + (hasWriteDeclarations
            ? writeDeclarationsText(
                writeOverlap.writeConflicts.slice(0, writeShown),
                writeOverlap.undeclaredCount,
                writeOverlap.writeConflicts.length - writeShown,
              )
            : "")
          // v0.10.0（组 D / R4）：后台回合进行中行（判定依据=引擎事件，见 headlessTurnMembers）。
          + (headless.size > 0 ? `\n${headlessTextLine(headless)}` : "")
          // v0.9.3（A2）：唤醒三级指标计数行（spawn-ok / child-alive / consumed）。
          + (wakeTiers !== null ? `\n${wakeTiers.line}` : "")
          // r4（V090-01 观测）：豁免期数文本行（任务板对人可见「豁免 N×阈值」）。
          + (exemptPeriods.size > 0            ? `\nExempt: ${[...exemptPeriods].map(([id, ex]) => `${id}(${ex.reason}, 豁免 ${ex.periods}×阈值)`).join(", ")}`
            : "")
          + (capacity !== null ? `\n${capacity.lines.join("\n")}` : "");
        return okResult(text, payload);
      });
    },
  };
}

/**
 * 当前未读（未读 ∧ 未丢弃 ∧ isCurrentMail）计数。
 * v0.9.8（组 O D7/V097-21）：判据收敛到 core/checkpoint.ts 的单一真源
 * {@link unreadCountFor}——此前本文件自带一份内联过滤，与 snapshot countUnread /
 * panel agents() / checkpoint 第 5 章 / 改名守卫是同判据的多份复制（复制的判据
 * 必然漂移：V097-21 实测同一邮箱观测面 0、守卫/checkpoint 2）。本地保留同名
 *  wrapper 只为最小改动（两处调用点与注释里的名字不变）。
 */
function countUnreadFor(team: TeamState, messages: readonly TeamMessage[]): number {
  return unreadCountFor(team, messages);
}
import type { TeamMessage, TeamState } from "../core/types.js";

// ---------------------------------------------------------------------------
// xc_overview 工具层（view 路由；peers/panel 两轴经 PeerServices）
// ---------------------------------------------------------------------------

/** xc_overview 主处理器（注册器由 registerOverviewTools 挂进 server + dispatcher）。 */
export async function handleOverview(deps: ToolDeps, args: OverviewArgs, connectionKey: string): Promise<ToolResult> {
  return withTeamObservation(() => handleOverviewInner(deps, args, connectionKey));
}

async function handleOverviewInner(deps: ToolDeps, args: OverviewArgs, connectionKey: string): Promise<ToolResult> {
  const view = args.view ?? "team";
  if (args.summary !== undefined && (view !== "timeline" || args.summary !== "wake")) {
    return errorResult({ error: "invalid_params", message: 'summary:"wake" is only supported with view:"timeline"' });
  }
  if (view === "team") {
    return createTeamOverviewCore(deps).xc_status(
      { ...(args.history !== undefined ? { history: args.history } : {}), ...(args.offset !== undefined ? { offset: args.offset } : {}) },
      connectionKey,
    );
  }
  if (view === "peers") {
    return overviewPeers(deps, args);
  }
  if (view === "timeline") {
    return timelineView(deps, args, connectionKey);
  }
  if (view === "status") {
    return statusView(deps, connectionKey);
  }
  return overviewPanel(deps);
}

/** view:"peers"（原 peer 清单 1:1；kind 过滤参数不保留——一次列全三类）。 */
export async function overviewPeers(deps: ToolDeps, args: OverviewArgs): Promise<ToolResult> {
  const services = getPeerServices(deps);
  const all = await services.list(undefined);
  // v0.5.2（SCALE-1 配套）：清单行接入注入预算（窗口 + rowsTruncated 指针）。
  const offset = Math.max(0, Math.trunc(args.offset ?? 0));
  const page = all.slice(offset);
  const budget = receiverInjectBudget(contextCharsFromEnv(deps.env), deps.env);
  const { formatPeerRows } = await import("../core/peeraddr.js");
  const lines = formatPeerRows(page);
  const rowCosts = page.map((row, i) => (lines[i]?.length ?? 0) + JSON.stringify(row).length);
  const shown = batchWindowCount(rowCosts, budget.total);
  const windowedRows = page.slice(0, shown);
  const windowedLines = lines.slice(0, shown);
  const rowsTruncated = offset + shown < all.length;
  const text = all.length === 0
    ? "本机没有可寻址的跨会话 peer。"
    : `可寻址 peer ${all.length} 个${rowsTruncated ? `（本页 ${offset + shown}/${all.length}）` : ""}：\n${windowedLines.join("\n")}`
      + (rowsTruncated
        ? `\n[清单已按注入预算（${budget.total} 字符）截断：其余 ${all.length - offset - shown} 行用 xc_overview({view:"peers", offset:${offset + shown}}) 续读]`
        : "");
  return okResult(
    text,
    {
      count: windowedRows.length,
      rows: windowedRows,
      total: all.length,
      offset,
      ...(rowsTruncated
        ? { rowsTruncated: { shown: offset + shown, total: all.length, offset, budgetChars: budget.total } }
        : {}),
    },
  );
}

/** view:"panel"（原全景面板 1:1）+ C5 stalled 计数挂载。 */
export async function overviewPanel(deps: ToolDeps): Promise<ToolResult> {
  // v0.9（G-9）：team 读数与活性只读扫描**先于** services.agents()——agents() 的
  // 花名解析走全量 scanPeers（惰性清扫死记录），其后补扫会让 pid-dead 判据因记录
  // 刚被清掉而失真（先扫 = panel 与 team/status 在同一份注册表快照上判死）。
  const team = await readTeamForObservation(deps.stateRoot, "default");
  const now = Date.now();
  const peerScanPre = team !== undefined ? await scanPeersSafe(deps, now) : null;
  const liveness = team !== undefined ? await livenessMount(deps, team, now, peerScanPre) : null;
  const services = getPeerServices(deps);
  const panel = await services.agents();
  // v0.5.2（SCALE-1 修复）：观测面板接入注入预算（peers 行窗口化 + 续读指针）。
  const budget = receiverInjectBudget(contextCharsFromEnv(deps.env), deps.env);
  const fixed = JSON.stringify({ ...panel, peers: [] }).length + 64;
  const peerCosts = panel.peers.map((row) => JSON.stringify(row).length);
  const shownPeers = batchWindowCount(peerCosts, Math.max(0, budget.total - fixed));
  const peersTruncated = shownPeers < panel.peers.length;
  const windowed = { ...panel, peers: panel.peers.slice(0, shownPeers) };
  // C5 挂载：panel 附 stalled 摘要（team 视图同源计算；team/now 即方法头的同一读数）。
  const stalled = team !== undefined
    ? stalledTasks(team.tasks, now, stallThresholdMs(deps.env, staleThresholdMsFromEnv(deps.env)).ms)
    : [];
  const stalledLine = stalled.length > 0
    ? `stalled: ${stalled.map((f) => `${f.taskId}(${f.kind}, idle ${f.idleForMin}min → ${stallSuggestion(f.kind, f.status)})`).join(", ")}`
    : "stalled: (none)";
  // v0.9（G-9）：panel 成员行同样暴露活性（与 team 视图同一 livenessMount 口径；
  // dead 判据不可用时降级为记录状态呈现——观测面永不崩）。
  // v0.10.0（组 D）：成员行补 duty（G-25）与 headlessTurn（R4）——与 team 视图同判据
  // 同形状（duty 取本函数开头读的同一份 team；headless 走同一 headlessTurnMembers）。
  const headless: Map<string, HeadlessTurnFlag> = team !== undefined
    ? await headlessTurnMembers(deps.stateRoot, team)
    : new Map();
  const panelWithLiveness = {
    ...panel,
    members: panel.members.map((m) => {
      const rosterMember = team?.members.find((tm) => tm.key === m.key);
      return {
        ...m,
        ...(liveness?.views.get(m.key) !== undefined ? { liveness: liveness.views.get(m.key) } : {}),
        ...(rosterMember?.duty !== undefined && rosterMember.duty.trim() !== '' ? { duty: rosterMember.duty } : {}),
        ...(headless.get(m.key) !== undefined ? { headlessTurn: headless.get(m.key)! } : {}),
      };
    }),
  };
  // C3 挂载（M6）：panel 同样携带 capacity 块（采样失败只丢观测块）。
  const capacity = await capacityMount(deps);
  // v0.9.3（A2）：唤醒三级指标计数（panel 与 team/status 同源同形）。
  const wakeTiers = await wakeTierMount(deps);
  // v0.9.2（C4）：任务计数文本与 payload **同源**——同一份 `panel.tasks` 七态计数渲染，
  // 不再有「文本三桶 / payload 七态」两套口径（与 status 视图 tasks 行同格式，可对账）。
  const tasksLine = `tasks: ${TASK_STATUSES.map((s) => `${s} ${panel.tasks[s] ?? 0}`).join(' / ')}`;
  // v0.10.0（组 D / G-25）：职能声明（payload 与文本行同源同形，避免「拼字符串再拆回来」）。
  const dutyRows = (team?.members ?? [])
    .filter((m) => m.duty !== undefined && m.duty.trim() !== '')
    .map((m) => ({ key: m.key, duty: m.duty! }));
  const panelLines = [
    panel.self !== undefined ? `self: ${panel.self.name} (${panel.self.status ?? "unknown"})` : "self: 未注册",
    `peers: ${panel.peers.length}${peersTruncated ? `（本页列 ${shownPeers}，其余用 xc_overview({view:"peers", offset:${shownPeers}}) 续读）` : ""}`,
    `members: ${panel.members.length}`,
    tasksLine,
    stalledLine,
    // v0.9（G-9）：活性计数行（成员细节在 payload members[].liveness）。
    ...(liveness !== null ? [livenessTextLine(liveness.counts)] : []),
    // v0.10.0（组 D / G-25）：职能声明行（无人声明则不占行）。
    ...(dutyRows.length > 0 ? [`duty: ${dutyRows.map((e) => `${e.key}=${foldForLine(e.duty)}`).join(", ")}`] : []),
    // v0.10.0（组 D / R4）：后台回合进行中行（无人有后台回合则不占行）。
    ...(headless.size > 0 ? [headlessTextLine(headless)] : []),
    // v0.9.3（A2）：唤醒三级指标计数行（spawn-ok / child-alive / consumed）。
    ...(wakeTiers !== null ? [wakeTiers.line] : []),
    panel.inboundPolicy !== undefined
      ? `inboundPolicy: ${panel.inboundPolicy.mode} (${panel.inboundPolicy.decidedBy})`
        + (panel.inboundPolicy.sessionLevelQuery !== undefined
          ? `；会话级查询: ${panel.inboundPolicy.sessionLevelQuery.policy}`
            + (panel.inboundPolicy.sessionLevelQuery.holdCause !== undefined
              ? ` (${panel.inboundPolicy.sessionLevelQuery.holdCause})`
              : "")
          : "")
      : "inboundPolicy: 未知",
    ...(capacity !== null ? capacity.lines : []),
  ];
  return okResult(
    panelLines.join("\n"),
    {
      ...windowed,
      members: panelWithLiveness.members,
      ...(liveness !== null ? { liveness: { ...liveness.counts } } : {}),
      // v0.10.0（组 D / G-25）：职能声明清单（payload 与文本行同源）。
      ...(dutyRows.length > 0 ? { duties: dutyRows } : {}),
      // v0.10.0（组 D / R4）：后台回合进行中清单（与 team 视图同形）。
      ...(headless.size > 0 ? { headlessTurns: [...headless.values()] } : {}),
      ...(wakeTiers !== null ? wakeTiers.payload : {}),
      ...(stalled.length > 0 ? { stalled: stalled.map((flag) => ({ ...flag, suggestion: stallSuggestion(flag.kind, flag.status) })) } : {}),
      ...(peersTruncated
        ? { peersTruncated: { shown: shownPeers, total: panel.peers.length, budgetChars: budget.total } }
        : {}),
      ...(capacity !== null ? capacity.payload : {}),
    },
  );
}

export type { StallFlag };
void ToolError;

// ---------------------------------------------------------------------------
// v0.8.0（A3/A4，DESIGN-V0.8.md §5/§6）：timeline / status 两个纯派生视图
// （免注册、不写 snapshot.json；timeline 读 engine.jsonl 尾部窗口，status 复用
//  capacityMount / offlineMembersMount / stalledTasks / countUnreadFor /
//  latestCheckpoint——C9 采样、C8 活性、C5 停滞判定零重复实现）
// ---------------------------------------------------------------------------

/**
 * view:"timeline"：引擎日志时间线（ts 降序）。core/timeline.ts 自持尾部窗口读
 * （256 KiB，窗口首行丢弃防半行；坏行/形状不符行跳过并计数披露 skippedEvents）；
 * limit 缺省 20/上限 100（钳制披露 limitClamped）；offset = 自最新往回跳过 N 条
 * （与板面偏移语义不同，describe 已写明；**位置游标**——实时追加下会漂移，截断
 * 尾注与 PROTOCOL §14.4 双面披露）；预算开窗超限给 truncated + 续读指针；
 * 文件被尾窗截断 ⇒ 每页披露 tailWindowBytes/olderEventsOmitted。
 * v0.8.1（C3-B8）：预算刻度优先取调用方经 identify 逐会话声名的 contextChars
 * （PROTOCOL §8 逐会话覆盖），回落 env XC_CONTEXT_CHARS/200k。
 */
export async function timelineView(deps: ToolDeps, args: OverviewArgs, connectionKey: string): Promise<ToolResult> {
  return runCore(deps.stateRoot, async () => {
    const budget = receiverInjectBudget(
      (await callerDeclaredContextChars(deps, connectionKey)) ?? contextCharsFromEnv(deps.env),
      deps.env,
    );
    let wakeSummary: WakeSummary | undefined;
    const wakeDisclosure = "[唤醒摘要未展示：预算余量不足]";
    const bodyBudget = args.summary === "wake"
      ? Math.max(0, budget.total - wakeDisclosure.length - 1)
      : budget.total;
    const result = await readTimeline(engineLogFile(deps.stateRoot), {
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
      ...(args.offset !== undefined ? { offset: args.offset } : {}),
      budgetChars: bodyBudget,
    }, args.summary === "wake" ? (tail) => { wakeSummary = summarizeWakeTail(tail); } : undefined);
    let visibleEventCount = result.events.length;
    let includeTruncated = result.truncated !== undefined;
    let includeOlderEventsOmitted = result.olderEventsOmitted === true;
    let includeSkippedEvents = result.skippedEvents !== undefined && result.skippedEvents > 0;
    const zeroRetained = wakeSummary !== undefined && budget.total < wakeDisclosure.length + 1;
    if (zeroRetained) visibleEventCount = 0;
    const visibleTruncated = (): typeof result.truncated => {
      const dropped = result.events.length - visibleEventCount;
      if (zeroRetained) {
        return result.total > 0
          ? { shown: result.offset, total: result.total, offset: result.offset, budgetChars: bodyBudget }
          : undefined;
      }
      if (result.truncated !== undefined) {
        return { ...result.truncated, shown: result.truncated.shown - dropped };
      }
      if (dropped > 0 && visibleEventCount < result.total) {
        return { shown: result.offset + visibleEventCount, total: result.total, offset: result.offset, budgetChars: bodyBudget };
      }
      return undefined;
    };
    const renderBody = (): string => {
      // v0.8.1（C3-B4）：文本视图控制字符清洗（JSON payload 保持原值）。
      const lines = result.events.slice(0, visibleEventCount).map(
        (e) =>
          `${new Date(e.ts).toISOString()} | ${timelineTextField(e.event)} | ${e.family} | ${timelineTextField(e.actor ?? "-")} | ${timelineTextField(e.taskId ?? "-")} | ${timelineTextField(e.summary)}`,
      );
      const parts: string[] = [
        result.total === 0
          ? "引擎日志暂无事件（engine.jsonl 空或不在尾部窗口内）。"
          : `引擎事件（窗口内 ${result.total} 条，新→旧；本页 ${visibleEventCount} 条，offset ${result.offset}）：`,
      ];
      if (lines.length > 0) parts.push(lines.join("\n"));
      const truncated = visibleTruncated();
      if (includeTruncated && truncated !== undefined) {
        parts.push(
          wakeSummary !== undefined && visibleEventCount === 0
            ? `[时间线已按注入预算（${truncated.budgetChars} 字符）截断：本页 0/${truncated.total} 条——预算放不下任何一条完整事件行，本次没有可续读的位置]`
            : `[时间线已按注入预算（${truncated.budgetChars} 字符）截断：本页 ${truncated.shown}/${truncated.total} 条`
              + `——用 xc_overview({view:"timeline", offset:${truncated.shown}}) 续读]`
              // v0.8.1（C3-B7）：位置游标语义披露——offset 是「自最新往回跳过 N 条」，
              // 日志实时追加时跳号/重叠都可能发生（静态日志下精确）。
              + `[续读 offset 为位置游标（自最新往回跳过 N 条）：期间若有新事件追加，可能跳号或重叠]`,
        );
      }
      if (includeOlderEventsOmitted) {
        parts.push(
          `[尾部窗口 ${result.tailWindowBytes ?? 0} 字节：更早事件未读入（olderEventsOmitted）`
          + `——引擎日志无上界，时间线只保最近窗口]`,
        );
      }
      // v0.8.1（C3-B3）：跳过披露——坏行/形状不符行不计入 total，此处显式留数。
      if (includeSkippedEvents) {
        parts.push(
          `[窗口内 ${result.skippedEvents} 行未能归一化（坏行/缺 ts/缺 event）已跳过——total 只计成功事件]`,
        );
      }
      return parts.join("\n");
    };
    let text = renderBody();
    if (wakeSummary !== undefined) {
      if (budget.total < wakeDisclosure.length + 1) {
        text = wakeDisclosure.slice(0, budget.total);
      } else {
        while (text.length > bodyBudget) {
          if (visibleEventCount > 0) {
            visibleEventCount -= 1;
            if (result.truncated === undefined && visibleEventCount < result.total) includeTruncated = true;
          }
          else if (includeSkippedEvents) includeSkippedEvents = false;
          else if (includeOlderEventsOmitted) includeOlderEventsOmitted = false;
          else if (includeTruncated) includeTruncated = false;
          else {
            text = "";
            break;
          }
          text = renderBody();
        }
        const remaining = Math.max(0, budget.total - text.length);
        const rendered = renderWakeSummary(wakeSummary, Math.min(1000, remaining - 1));
        if (rendered.length <= remaining - 1) text = text === "" ? rendered : `${text}\n${rendered}`;
        else text = text === "" ? wakeDisclosure : `${text}\n${wakeDisclosure}`;
      }
    }
    const truncated = wakeSummary === undefined ? result.truncated : visibleTruncated();
    return okResult(wakeSummary === undefined ? text : text.slice(0, budget.total), {
      count: wakeSummary === undefined ? result.events.length : visibleEventCount,
      events: wakeSummary === undefined ? result.events : result.events.slice(0, visibleEventCount),
      total: result.total,
      offset: result.offset,
      limit: result.limit,
      ...(result.limitClamped !== undefined ? { limitClamped: result.limitClamped } : {}),
      ...(truncated !== undefined ? { truncated } : {}),
      ...(result.skippedEvents !== undefined ? { skippedEvents: result.skippedEvents } : {}),
      ...(result.tailWindowBytes !== undefined ? { tailWindowBytes: result.tailWindowBytes } : {}),
      ...(result.olderEventsOmitted !== undefined ? { olderEventsOmitted: result.olderEventsOmitted } : {}),
      ...(wakeSummary !== undefined ? { wakeSummary } : {}),
    });
  });
}

/**
 * v0.8.1（C3-B8）：调用方经 xc_identify 逐会话声名的 contextChars（落 peer 注册
 * 记录的 `contextChars` 字段）——timeline 预算刻度优先取它，取不到回落
 * env XC_CONTEXT_CHARS/200k（PROTOCOL §8「成员/peer 可在 identify 时用 contextChars
 * 逐会话覆盖声明值」；v0.8.0 的 timeline 只认 env，逐会话声明被忽略）。
 *
 * 解析：连接绑定身份的 sessionId（队内轴）→ 本进程 peer 会话上下文（peer 轴）
 * → 只读扫描 peer 注册表（sweep:false）按 sessionId 取记录。任何意外
 * （未注册/扫描失败/记录无声明）→ undefined（回落 env；误声明只影响刻度，
 * 安全方向 = 多截断，观测面永不为难）。
 */
async function callerDeclaredContextChars(deps: ToolDeps, connectionKey: string): Promise<number | undefined> {
  try {
    const bound = identityStore.get(connectionKey);
    const team = await readTeamForObservation(deps.stateRoot, "default");
    const boundSessionId = bound !== undefined && (team === undefined || memberBindingVerdict(team, bound.agentKey, bound.sessionId) !== "identity_stale") ? bound.sessionId : undefined;
    const sessionId = boundSessionId ?? getPeerSessionContext()?.sessionId;
    if (sessionId === undefined) return undefined;
    const scan = await scanPeers(peerRootFromEnv(deps.env), Date.now(), { sweep: false });
    const rows = [...scan.active, ...scan.dead.map((row) => row.record)];
    const mine = rows.find((record) => record.sessionId === sessionId);
    const declared = mine?.contextChars;
    return typeof declared === 'number' && Number.isSafeInteger(declared) && declared > 0
      ? declared
      : undefined;
  } catch {
    return undefined;
  }
}

/** latestCheckpoint 的安全包装：段闸抛错按「无检查点」降级（观测面永不为难任务板）。 */
async function latestCheckpointAgeSafe(
  stateRoot: string,
  agentKey: string,
  now: number,
): Promise<{ ageMin: number | null; path: string | null }> {
  try {
    const latest = await latestCheckpoint(stateRoot, agentKey, now);
    return latest === null ? { ageMin: null, path: null } : { ageMin: latest.ageMin, path: latest.path };
  } catch {
    return { ageMin: null, path: null };
  }
}

/**
 * 检查点年龄展示：**精确分钟**（`Nmin前`；无检查点 → `(none)`）。
 * v0.8.1（C5-BUG-C5-02 修复）：旧实现按 min/h/d 阶梯向下取整（26h → 「1d前」=1440min），
 * 与 handoff 文本面的精确 ageMin（「1560min 前」）跨面粒度不一致——同一事实两种粒度。
 * PROTOCOL §14.5 散文本就承诺「年龄 min 前」；现在 status 文本 / handoff 文本 / 两视图
 * payload 的 ageMin 三者同值同粒度。
 */
function formatCheckpointAge(ageMin: number | null): string {
  if (ageMin === null) return "(none)";
  return `${ageMin}min前`;
}

/** status 视图降级级（0=全量；1=unread 行；2=checkpoint 行；3=offline/stalled 明细；4=容量明细；5=硬截）。 */
type StatusDegradeLevel = 0 | 1 | 2 | 3 | 4 | 5;

interface StatusRenderInput {
  team: TeamState;
  leadKey: string;
  counts: Record<string, number>;
  stalledCount: number;
  /** null = 离线挂载失败（扫描意外）——不猜。 */
  offlineCount: number | null;
  /** 容量挂载行（capacityMount.lines[0]）；null = 挂载失败。 */
  capacityLine: string | null;
  capacityLevel: string;
  capacityAdvice: string | null;
  checkpointEntries: Array<{ key: string; ageMin: number | null }>;
  unreadEntries: Array<{ key: string; count: number }>;
  /** v0.10.6（E1）：发出未读汇总；null = 调用者未注册（该行不出现）。 */
  outbox: OutboxUnseenSummary | null;
  /** 时钟读数（发出未读的「最老 <时长>」渲染用，与 statusView 开头的 now 同源）。 */
  now: number;
  budgetChars: number;
}

function renderStatusLines(input: StatusRenderInput, level: StatusDegradeLevel): { lines: string[]; dropped: string[] } {
  const droppedSet = new Set<string>();
  const lines: string[] = [];
  const lead = input.leadKey;
  lines.push(
    `team: ${input.team.teamId} | lead: ${lead} | members: ${input.team.members.length}`
    + (level >= 3 || input.offlineCount === null
      ? ""
      : ` (offline ${input.offlineCount})`),
  );
  if (level >= 3 && input.offlineCount !== null) droppedSet.add("offline");
  const countsText = ["pending", "claimed", "in_progress", "blocked", "completed", "failed", "cancelled"]
    .map((s) => `${s} ${input.counts[s] ?? 0}`)
    .join(" / ");
  lines.push(
    `tasks: ${countsText}`
    + (level >= 3 ? "" : ` | stalled ${input.stalledCount}`),
  );
  if (level >= 3 && input.stalledCount > 0) droppedSet.add("stalled");
  if (level >= 4 || input.capacityLine === null) {
    const detail = level >= 4 ? "（明细按预算略去）" : " | 采样失败（不按 GREEN 呈现）";
    lines.push(`capacity: ${input.capacityLevel}${detail}`);
    if (level >= 4) droppedSet.add("capacity-details");
  } else {
    lines.push(input.capacityLine);
  }
  if (level >= 2) {
    lines.push(`checkpoint: （按 ${input.budgetChars} 字符预算略去）`);
    droppedSet.add("checkpoint");
  } else {
    const entries = input.checkpointEntries.map((e) => `${e.key}=${formatCheckpointAge(e.ageMin)}`);
    lines.push(`checkpoint: ${entries.length > 0 ? entries.join(", ") : "(none)"}`);
  }
  if (level >= 1) {
    lines.push(`unread: （按 ${input.budgetChars} 字符预算略去）`);
    droppedSet.add("unread");
  } else {
    const entries = input.unreadEntries.map((e) => `${e.key}=${e.count}`);
    lines.push(`unread: ${entries.length > 0 ? entries.join(", ") : "(none)"}`);
  }
  // v0.10.6（E1）：发出未读行——未注册调用者不占行；预算降级与 unread 行同级
  // （第一级换占位行并进 droppedSections，纯读统计不改变既有降级行为与行序）。
  if (input.outbox !== null) {
    if (level >= 1) {
      lines.push(`发出未读：（按 ${input.budgetChars} 字符预算略去）`);
      droppedSet.add("outbox");
    } else {
      lines.push(renderOutboxLine(input.outbox, input.now));
    }
  }
  if (input.capacityAdvice !== null && level < 4) lines.push(input.capacityAdvice);
  // droppedSections 按**固定降级序**排列（不是行序）：unread 行 → 发出未读行 →
  // checkpoint 行 → offline/stalled 明细 → capacity 明细（DESIGN §6；v0.10.6 起
  // 发出未读与 unread 同级降级）。
  const STATUS_DROP_ORDER = ["unread", "outbox", "checkpoint", "offline", "stalled", "capacity-details"];
  const dropped = STATUS_DROP_ORDER.filter((name) => droppedSet.has(name));
  return { lines, dropped };
}

/**
 * view:"status"（A4，替代状态栏）：单块紧凑文本，**行序冻结**——
 *   team / tasks / capacity / checkpoint / unread / 发出未读（v0.10.6，已注册时）
 * 字段口径与真实状态一致（AC4）：七态计数全量；stalled = stalledTasks 计数；
 * offline = offlineMembersMount 成员数；capacity 复用 capacityMount（挂载 null → UNKNOWN，
 * 不谎报 GREEN；RED 附 C9 原句 COMPRESS_ADVICE_LINE）；checkpoint 年龄 = now − front-matter
 * createdAt（缺失/不可解析回退 mtime——C2-B4：外部拷贝/还原后 mtime 与产品事实分歧），
 * 文本按精确分钟渲染（C5-BUG-C5-02：与 handoff 同粒度，不再按天向下取整）；
 * unread 与板面同口径 countUnreadFor。预算超限走固定降级序（unread 行 → checkpoint 行
 * → offline/stalled 明细 → capacity 明细），每级留名披露 truncated。
 * v0.9.8（组 O C1）：附**上下文体积估算块** payload `context`（每成员邮箱字节/条数 +
 * overThreshold 事实）与超阈值文本行（建议 checkpoint 后压缩/新会话；不自动压缩，
 * XC_CONTEXT_NUDGE=0 可关；估算口径的诚实边界见 core/checkpoint.ts readContextSize）。
 */
export async function statusView(deps: ToolDeps, connectionKey: string): Promise<ToolResult> {
  return runCore(deps.stateRoot, async () => {
    const teamId = "default"; // v1 单队固定 default
    const bound = identityStore.get(connectionKey);
    const team = await readTeamForObservation(deps.stateRoot, teamId);
    const me = bound !== undefined && (team === undefined || memberBindingVerdict(team, bound.agentKey, bound.sessionId) !== "identity_stale") ? bound : undefined;
    const now = Date.now();
    const budget = receiverInjectBudget(contextCharsFromEnv(deps.env), deps.env);
    // v0.10.8-05：只读 watchdog 台账中的残留审计计数；不触发采样、不写状态。
    const residualAudit = residualAuditCounts(await readWatchdogState(deps.stateRoot));
    const residualLine = residualAudit.lingering + residualAudit.turnUnclosed > 0
      ? `lingering: wake-child ${residualAudit.lingering} / turn-unclosed ${residualAudit.turnUnclosed}`
      : "";

    if (team === undefined) {
      return okResult(residualLine === "" ? "team: (none) — 尚无团队（xc_identify 建队后本视图才有内容）" : `team: (none) — 尚无团队（xc_identify 建队后本视图才有内容）\n${residualLine}`, {
        teamId,
        phase: "none",
        residualAudit,
        taskCounts: { pending: 0, claimed: 0, in_progress: 0, blocked: 0, completed: 0, failed: 0, cancelled: 0 },
        members: { total: 0, offline: null },
        liveness: { running: 0, idle: 0, dead: 0, byMember: {} },
        // v0.10.0（组 D / R4）：无团队 → 空清单（键集与有团队时一致，形状稳定）。
        headlessTurns: [],
        stalled: 0,
        capacity: null,
        checkpoints: {},
        unread: {},
        // v0.9.8（组 O C1）：无团队 → 空估算块（键集与有团队时一致，形状稳定）。
        context: { threshold: { bytes: CONTEXT_NUDGE_BYTES, messages: CONTEXT_NUDGE_MESSAGES }, byMember: {}, overThreshold: [] },
      });
    }

    // C3 容量挂载（复用；挂载失败 → UNKNOWN，不写 GREEN）。status 保持零写入：
    // 缓存缺失时仍可采样，但不落 sample.json。
    const capacity = await capacityMount(deps, true);
    const capacityPayload = capacity?.payload["capacity"] as Record<string, unknown> | undefined;
    const capacityLevel = capacityLevelOf(
      capacityPayload === undefined ? null : { red: capacityPayload["red"] === true },
    );
    const capacityLine = capacity?.lines[0] ?? null;
    // C9 建议行按前缀定位（不取末行）：v0.8.1（C4-O1）起水位越界 WARNING 也可能挂在
    // 容量行之后，末行不再恒为 compress-advice。
    const capacityAdvice = capacity !== null && capacityPayload?.["red"] === true
      ? capacity.lines.find((line) => line.startsWith("compress-advice:")) ?? null
      : null;
    // v0.8.1（C4-O1）：水位阈值越界回落标记（capacityMount 已附 WARNING 行；status 的
    // 紧凑容量行只取 lines[0]，故 WARNING 走 extraWarnings 通道，文本层不丢）。
    const watermarkFellBack = capacityPayload?.["memWarnWatermarkFallback"] === true;

    // C8 离线成员挂载（复用；null = 扫描意外，不猜）
    // v0.9（G-9）：同一只读扫描供成员活性挂载（dead 判据同源；文本行序冻结——
    // status 的活性只在 payload liveness 块，成员级细节在 byMember）。
    const peerScan = await scanPeersSafe(deps, now);
    const offlineMount = await offlineMembersMount(deps, team, now, peerScan);
    const offlineCount = offlineMount === null ? null : offlineMount.members.length;
    const liveness = await livenessMount(deps, team, now, peerScan);
    // v0.10.7（N4/P5）：文本三行折叠 dead 逐名条目；payload 仍保留全员事实。
    const deadKeys = new Set(team.members.filter((m) => liveness.views.get(m.key)?.state === "dead").map((m) => m.key));
    // v0.10.0（组 D / R4）：后台回合进行中（引擎事件判据；status 给一行汇总，
    // payload 给清单——与 team/panel 同一函数同一形状，三视图不矛盾）。
    const headless = await headlessTurnMembers(deps.stateRoot, team);
    // v0.9.3（A2）：唤醒三级指标计数。status 的文本行序归 render.ts（本组只碰统计行），
    // 故此处**只进 payload**（team/panel 两视图的文本行已挂，三视图 payload 同源同形）。
    const wakeTiers = await wakeTierMount(deps);

    // C5 停滞（复用 stalledTasks；钳制披露）
    const stall = stallThresholdMs(deps.env, staleThresholdMsFromEnv(deps.env));
    const stalled = stalledTasks(team.tasks, now, stall.ms);

    // 七态计数（一个不漏）
    const counts: Record<string, number> = {
      pending: 0, claimed: 0, in_progress: 0, blocked: 0, completed: 0, failed: 0, cancelled: 0,
    };
    for (const t of team.tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;

    // 未读（与板面同口径 countUnreadFor——观测面自洽）
    // C1（v0.9.8 组 O）：同一循环顺带取上下文体积估算（messages = 本次已读条数，
    // bytes 走 stat）——不为估算二次读盘；判据/阈值/文案属主 core/checkpoint.ts。
    const unreadEntries: Array<{ key: string; count: number }> = [];
    const unreadMap: Record<string, number> = {};
    const contextByMember: Record<string, ContextSizeSample & { overThreshold: boolean }> = {};
    const outboxCollector = me === undefined ? undefined : createOutboxUnseenCollector(me.agentKey);
    for (const m of team.members) {
      let count = 0;
      let messageCount = 0;
      const memberOutbox = me === undefined ? undefined : createOutboxUnseenCollector(me.agentKey);
      try {
        // 一次有界流式读取同时供 unread/context/outbox 使用；单箱故障只降级该箱。
        // status 是纯读观测：坏行/拒帧只跳过，不写 malformed-lines/frame-rejected 审计。
        await scanMailboxQuiet(deps.stateRoot, teamId, m.key, (message) => {
          count += countUnreadFor(team, [message]);
          messageCount += 1;
          memberOutbox?.add(m.key, message);
        });
        if (memberOutbox !== undefined) outboxCollector?.merge(memberOutbox);
      } catch {
        count = 0;
        messageCount = 0;
      }
      unreadMap[m.key] = count;
      if (!deadKeys.has(m.key)) unreadEntries.push({ key: m.key, count });
      const bytes = await readMailboxBytes(deps.stateRoot, m.key, teamId);
      const sample: ContextSizeSample = { bytes, messages: messageCount };
      contextByMember[m.key] = { ...sample, overThreshold: contextOverThreshold(sample) };
    }
    const contextOverKeys = team.members
      .map((m) => m.key)
      .filter((key) => contextByMember[key]?.overThreshold === true);
    const textContextOverKeys = contextOverKeys.filter((key) => !deadKeys.has(key));

    // v0.10.6（E1–E4）：复用上方同一份流式扫描，不再逐箱二次全量读取。
    // scanMailboxQuiet 保证坏行/拒帧零审计；outbox 只累加主箱 queued/delivered，
    // 不读取隔离区、不写消息状态。单箱读取失败已在循环内降级。
    const outbox = outboxCollector?.summary() ?? null;

    // 检查点年龄：me（已注册时）+ 全部花名册成员（无检查点记 (none)）
    const checkpointKeys: string[] = [];
    if (me !== undefined && !team.members.some((m) => m.key === me.agentKey)) checkpointKeys.push(me.agentKey);
    for (const m of team.members) checkpointKeys.push(m.key);
    const checkpointEntries: Array<{ key: string; ageMin: number | null }> = [];
    const checkpointMap: Record<string, { ageMin: number | null; path: string | null }> = {};
    for (const key of checkpointKeys) {
      const entry = await latestCheckpointAgeSafe(deps.stateRoot, key, now);
      checkpointMap[key] = entry;
      if (!deadKeys.has(key)) checkpointEntries.push({ key, ageMin: entry.ageMin });
    }

    const renderInput: StatusRenderInput = {
      team,
      leadKey: leadKeyOf(team),
      counts,
      stalledCount: stalled.length,
      offlineCount,
      capacityLine,
      capacityLevel,
      capacityAdvice,
      checkpointEntries,
      unreadEntries,
      outbox,
      now,
      budgetChars: budget.total,
    };
    // 预算降级序列：逐步重算、命中即停（L5 硬截必然命中）。
    const levels: StatusDegradeLevel[] = [0, 1, 2, 3, 4, 5];
    let chosen: { level: StatusDegradeLevel; text: string; dropped: string[] } | undefined;
    for (const level of levels) {
      const { lines, dropped } = renderStatusLines(renderInput, level);
      let text = lines.join("\n");
      if (level >= 1) {
        const names = level === 5 ? [...dropped, "正文"] : dropped;
        const marker =
          `[已按 ${budget.total} 字符预算截断：略去/缩减 ${names.join("、")}；`
          + "全文用 xc_overview({view:\"team\"}) / xc_read({scope:\"inbox\"}) 取]";
        if (level === 5) {
          const keep = Math.max(0, budget.total - marker.length - 1);
          text = `${text.slice(0, keep)}\n${marker}`;
        } else {
          text = `${text}\n${marker}`;
        }
      }
      if (text.length <= budget.total || level === 5) {
        chosen = { level, text, dropped };
        break;
      }
    }
    const final = chosen!;

    const extraWarnings: string[] = [];
    // v0.8.1（C4-F1 修复）：offline 家族的阈值披露补齐 payload 键（team 视图早有；
    // status 此前只有文本 WARNING——两视图机器可读面不对称）。
    if (offlineMount !== null && offlineMount.clamped) {
      extraWarnings.push(
        "WARNING XC_OFFLINE_MINUTES 低于僵尸清扫阈值（XC_STALE_TASK_MINUTES）——离线阈值已按 stale 阈值钳制（无进展任务会先被 stale 回收，idle-timeout 分支轮不到展示）",
      );
    }
    if (offlineMount !== null && offlineMount.fellBack) {
      extraWarnings.push(
        "WARNING XC_OFFLINE_MINUTES 非法（须为有限正数；0/负数/非数字不被接受）——已回落内置缺省 240min（安全方向：取最保守的离线阈值）；如只想用缺省值请取消该 env 设置",
      );
    }
    // v0.8.1（C4-F2 修复）：stall 家族两级披露拉齐——钳制/非法回落都附 WARNING
    // （此前 status 只有 payload 键、无 WARNING；offline 反之——现在两家族同形）。
    if (stall.clamped) {
      extraWarnings.push(
        "WARNING XC_STALL_MINUTES 低于僵尸清扫阈值（XC_STALE_TASK_MINUTES）——stall 阈值已按 stale 阈值钳制（无在途唤醒的死任务会先被清扫回池，stall 面轮不到展示）",
      );
    }
    if (stall.fellBack) {
      extraWarnings.push(
        "WARNING XC_STALL_MINUTES 非法（须为有限正数；0/负数/非数字不被接受）——已回落内置缺省 120min（stall 检测本身按缺省值正常交付）；如只想用缺省值请取消该 env 设置",
      );
    }
    // v0.8.1（C4-O1 修复）：容量水位预警线越界的回落披露（与 capacityMount 同句）。
    if (watermarkFellBack) extraWarnings.push(MEM_WATERMARK_FALLBACK_WARNING);
    // v0.10.0（组 D / R4）：后台回合进行中汇总行（有人才出；空 = 无人跑无头回合）。
    // 放在固定降级序列之后、context 提醒行之前——后台回合可见性（R4）优先于上下文建议。
    if (headless.size > 0) {
      final.text = `${final.text}\nheadless: ${headless.size} 个成员后台回合进行中（${[...headless.keys()].join("、")}；引擎事件判定）`;
    }
    // v0.10.7（N4/P5）：dead 文本折叠为一行；名下有未读时披露待回池数量。
    // 必须在 context 提醒与所有其他尾部行之后追加，契约要求“末尾”。
    const deadSummary = (() => {
      if (deadKeys.size === 0) return "";
      const names = team.members.map((m) => m.key).filter((key) => deadKeys.has(key));
      const unread = names.reduce((sum, key) => sum + (unreadMap[key] ?? 0), 0);
      return `\ndead: ${names.length} 个成员已判死（${names.join("、")}`
        + (unread > 0 ? `；名下未读 ${unread} 待回池` : "")
        + '）——明细 xc_overview({view:"team"})';
    })();
    if (extraWarnings.length > 0) final.text = `${final.text}\n${extraWarnings.join("\n")}`;
    if (residualLine !== "") final.text = `${final.text}\n${residualLine}`;

    // v0.9.8（组 O C1）：上下文体积提醒行——**只在超阈值且未设 XC_CONTEXT_NUDGE=0 时**
    // 出现一次（status 是拉取式观测，不节流；回合提醒面的 30min 节流属钩子）。
    // 放在固定降级序列**之后**（行序冻结纪律：不新增降级级、不动既有行序）。
    if (textContextOverKeys.length > 0 && deps.env['XC_CONTEXT_NUDGE'] !== '0') {
      const detail = textContextOverKeys
        .map((key) => `${key}(${formatBytesShort(contextByMember[key]!.bytes)}/${contextByMember[key]!.messages} 条)`)
        .join("、");
      final.text =
        `${final.text}\ncontext: ${detail} 超阈值`
        + `（≥ ${formatBytesShort(CONTEXT_NUDGE_BYTES)} 或 ${CONTEXT_NUDGE_MESSAGES} 条）`
        // v0.10.7（N6/P7）：与 hook 提醒同口径——checkpoint 只落未读摘要，清不掉积压，
        // 先 xc_read 消费（或 handoff 换会话），再 checkpoint；明说不搬走信箱全文。
        + '——建议先 xc_read({scope:"inbox"}) 消费未读（或 xc_read({scope:"handoff"}) 换新会话），'
        + '再 xc_team({action:"checkpoint"}) 落盘摘要；checkpoint 不搬走信箱全文；不自动压缩，XC_CONTEXT_NUDGE=0 可关';
    }
    final.text += deadSummary;

    return okResult(final.text, {
      teamId,
      phase: team.phase,
      leadKey: renderInput.leadKey,
      residualAudit,
      members: { total: team.members.length, offline: offlineCount },
      // v0.9（G-9）：活性块（三视图统一口径；byMember = status 无成员行文本的
      // 成员行等价物，值形状与 team/panel 的 members[].liveness 完全一致）。
      liveness: {
        ...liveness.counts,
        byMember: Object.fromEntries(liveness.views),
      },
      // v0.10.0（组 D / R4）：后台回合进行中清单（恒在键——空数组 = 无人跑无头回合；
      // 与 team/panel 的 headlessTurns 同形状，三视图可对账）。
      headlessTurns: [...headless.values()],
      taskCounts: counts,
      stalled: stalled.length,
      // v0.9.8（组 O C1）：上下文体积估算块（**事实恒在**——与 env 开关无关；
      // 文本提醒行才受 XC_CONTEXT_NUDGE 控制）。byMember 每员一份 {bytes, messages,
      // overThreshold}；overThreshold = 命中阈值的花名册键（空 = 全员正常）。
      context: {
        threshold: { bytes: CONTEXT_NUDGE_BYTES, messages: CONTEXT_NUDGE_MESSAGES },
        byMember: contextByMember,
        overThreshold: contextOverKeys,
      },
      // v0.9.3（A2）：唤醒三级指标计数块（team/panel 文本行同源；status 文本行序归 render.ts）。
      ...(wakeTiers !== null ? wakeTiers.payload : {}),
      ...(stall.clamped ? { stalledThresholdClamped: true } : {}),
      ...(stall.fellBack ? { stalledThresholdFallback: true } : {}),
      ...(offlineMount !== null && offlineMount.clamped ? { offlineThresholdClamped: true } : {}),
      ...(offlineMount !== null && offlineMount.fellBack ? { offlineThresholdFallback: true } : {}),
      capacity: capacityPayload === undefined
        ? null
        : { ...capacityPayload, level: capacityLevel },
      checkpoints: checkpointMap,
      unread: unreadMap,
      // v0.10.6（E1）：发出未读块——与文本行同源同截断（outboxPayloadOf 从同一份
      // OutboxUnseenSummary 渲染），unseen 恒为全量数；未注册调用者不出现该块。
      ...(outbox !== null ? { outbox: outboxPayloadOf(outbox) } : {}),
      ...(final.level >= 1
        ? {
            truncated: {
              budgetChars: budget.total,
              shownChars: final.text.length,
              droppedSections: final.level === 5 ? [...final.dropped, "正文"] : [...final.dropped],
            },
          }
        : {}),
    });
  });
}

// ---------------------------------------------------------------------------
// SDK 接线（FamilyRegistrar 形态；server.ts 持有 PrimaryRegistry）
// ---------------------------------------------------------------------------

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolCore } from "./core.js";
import type { ToolDeps as _TD, PrimaryRegistry } from "./core.js";
import { connectionKeyOf } from "./identity.js";

/** 注册 xc_overview（缺省 team；peers/panel 视图；无需注册即可调用）。 */
export function registerOverviewTools(
  server: McpServer,
  deps: _TD,
  _core: ToolCore,
  registry: PrimaryRegistry,
): void {
  const description =
    "Observation snapshot (task board / members / peers / capacity / stall in one tool). view=team (default): members with isLead + session liveness (running/idle/dead + livenessSources 四判据来源, PROTOCOL §12.4) + duty (v0.10.0, 职能声明, absent=未声明) + headlessTurn (v0.10.0, 后台回合进行中——引擎事件判据：session-running 晚于 session-idle 且其间有过 wake), priority-ordered task board (budget-windowed with boardTruncated pointer), writeConflicts (full-board declared-key/directory-prefix overlap groups; task board has budget priority, each group has capped taskIds/pairs plus taskIdsOmitted/pairsOmitted, and taskIds within a group are not necessarily pairwise overlapping—pairs is authoritative; budget-windowed with writeConflictsOmitted) + undeclaredCount when any task declares writeKeys, unread counts, orphan/stale-receipt warnings, stalled flags (C5). Overlap uses path-segment comparison on declared keys, not filesystem truth, and gives no exclusivity or ownership guarantee (for example, src/App.ts and src/app.ts are two files on a case-sensitive filesystem); keys are team-visible and must not contain credentials or private content; hints never reject, lock, or authorize work. " +
    "history:true appends leadHistory; view=peers: addressable cross-session peers (self/member/session rows, rowsTruncated pointer); " +
    "view=panel: self + peers + members (+ liveness / duty / headlessTurn per member row, 含 livenessSources) + task counts + inbound policy; " +
    "view=timeline: engine.jsonl timeline ordered by ts descending (limit defaults 20, max 100 with limitClamped disclosure; offset is a positional cursor skipping back N from the newest event — drifts under live appends; budget window with truncated pointer; skippedEvents counts unnormalizable lines; olderEventsOmitted disclosed on every page when the tail window truncates the file); optional summary:\"wake\" adds a read-only wake-failure rollup grouped by target and stable reason code, deduplicated by nonce within each group; " +
    "view=status: compact status block (task counts by status / stalled / capacity level + watermark (+ memberTrees per-headless-process-tree bytes when the wake-lifecycle ledger is readable, R7) / offline members / member liveness in payload liveness block / headless-turn summary line + headlessTurns list (v0.10.0) / checkpoint ages / unread counts / outbox unseen (v0.10.6: caller's own queued/delivered messages sitting unread in member mailboxes, per-recipient oldest-first with age, max 8 listed, read-only zero-write) / context-size estimate (per-member mailbox bytes+messages, overThreshold facts + one advisory line when over threshold — suggests checkpoint then compress/new session, never auto-compresses, XC_CONTEXT_NUDGE=0 disables) — the no-statusline substitute). Does not require registration; writes snapshot.json (always the full board) only for view=team.";
  const handler = async (args: Record<string, unknown>, extra: unknown): Promise<ToolResult> =>
    handleOverview(deps, args as unknown as OverviewArgs, connectionKeyOf(extra));
  server.tool("xc_overview", description, OverviewShape, handler);
  registry.set("xc_overview", { description, shape: OverviewShape, handler });
}
