import { isRecord } from "./types.js";
import { isTimelineTs, timelineTextField, type TimelineEvent } from "./timeline.js";
export type WakeReasonClass =
  | "auth" | "quota" | "rate-limit" | "transport" | "capacity" | "busy" | "disabled" | "unknown";
/** wake.ts/watchdog.ts 的稳定 reason 代码 → 固定类别；未收录代码归 unknown。 */
export const WAKE_REASON_CLASS = {
  "provider-rate-limit": "rate-limit", "provider-auth": "auth", "provider-quota": "quota", "provider-http-502": "transport", "provider-timeout": "transport", "provider-connect": "transport",
  "capacity-red": "capacity", "resume-wake-cap": "unknown", "recipient-turn-running": "busy", "owner-present": "unknown",
  "inflight-nonce": "busy", "member-compacting": "unknown", "wake-disabled": "disabled", "provision-failed": "unknown",
  "duplicate": "unknown", "watchdog-alert": "unknown", "wake-child-exit": "unknown", "fake-success-suspected": "unknown",
  "member-state": "unknown", "interactive-lead-chat-only": "unknown", "spawn-config-invalid": "unknown", "message-not-deliverable": "unknown",
  "stale-sweep": "unknown", "member-dead": "unknown", "lead-dead-no-other-live-members": "unknown", "no-live-recipients": "unknown",
  "compact-target-changed": "unknown", "target-member-changed": "unknown", "session-not-found": "unknown",
  "steer-target-unconfirmed": "unknown", "steer-preemption-ownership-unknown": "unknown", "message-delivery-claim-failed": "unknown",
  "team-state-unconfirmed": "unknown", "wake-prompt-preparation-failed": "unknown", "wake-ticket-issue-failed": "unknown",
  "wake-scan-failed": "unknown",
} as const satisfies Readonly<Record<string, WakeReasonClass>>;
const SUMMARY_EVENTS = new Set([
  "wake-degraded", "wake-deferred", "wake-skipped", "wake-retry-skipped",
  "wake-failed", "wake-retry-failed", "wake-orphan-nonce", "wake-nonce-revoked", "wake-abandoned-rebound", "resume-wake-deferred",
]);
export interface WakeSummaryGroup {
  to: string;
  reason: string;
  class: WakeReasonClass;
  count: number;
  lastAt: number;
  retryAfterMs?: number;
  /** Stable recovery guidance from the latest wake-degraded event in this group. */
  note?: string;
}
export interface WakeSummary {
  available: boolean;
  note?: string;
  groups: WakeSummaryGroup[];
  observedFrom: number | null;
  observedTo: number | null;
  skippedEvents: number;
  olderEventsOmitted: boolean;
  omittedGroups?: number;
  counting?: "nonce-deduped" | "nonce-or-event";
  uncorrelatedEvents?: number;
}
export interface WakeTailWindow {
  events: TimelineEvent[];
  records: readonly unknown[];
  skippedEvents: number;
  olderEventsOmitted: boolean;
}
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
function target(value: unknown): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  const cleaned = timelineTextField(raw);
  return cleaned.trim() === '' ? undefined : cleaned;
}
function targetText(value: string): string {
  const points = [...timelineTextField(value)];
  return points.length <= 48 ? points.join('') : `${points.slice(0, 48).join('')}…`;
}
function reasonCode(value: unknown): string {
  const raw = text(value);
  if (raw === undefined) return "unspecified";
  const code = raw.match(/^([a-z][a-z0-9-]*)/)?.[1];
  return code !== undefined && Object.hasOwn(WAKE_REASON_CLASS, code) ? code : "unknown";
}
function groupClass(reason: string): WakeReasonClass {
  return reason === "unspecified" ? "unknown" : WAKE_REASON_CLASS[reason as keyof typeof WAKE_REASON_CLASS] ?? "unknown";
}
const WAKE_DEGRADED_RECOVERY_NOTES: Readonly<Record<string, string>> = {
  "provider-rate-limit": "消息仍在邮箱；限流消退后可重发",
  "provider-auth": "消息仍在邮箱；请检查 provider 认证配置后重发",
  "provider-quota": "消息仍在邮箱；请检查 provider 额度后重发",
  "provider-http-502": "消息仍在邮箱；请检查 provider 服务状态后重发",
  "provider-timeout": "消息仍在邮箱；请检查 provider 连接后重发",
  "provider-connect": "消息仍在邮箱；请检查 provider 连接后重发",
  "capacity-red": "消息仍在邮箱；请缓解内存压力后重发",
  "wake-disabled": "消息仍在邮箱；请确认推送唤醒已开启",
  "fake-success-suspected": "消息仍在邮箱；请先核对目标会话的实际进度",
};

/** 恢复指引只由稳定原因生成；事件 note 是外部文本，不得作为指令展示。 */
export function wakeDegradedRecoveryNote(reason: string): string | undefined {
  return Object.hasOwn(WAKE_DEGRADED_RECOVERY_NOTES, reason)
    ? WAKE_DEGRADED_RECOVERY_NOTES[reason]
    : undefined;
}

/** 纯归并：只消费时间线尾窗，不读状态根、不解析错误正文、不产生副作用。 */
export function summarizeWakeTail(tail: WakeTailWindow | null): WakeSummary {
  if (tail === null) {
    return {
      available: false, note: "引擎日志不可读", groups: [], observedFrom: null, observedTo: null,
      skippedEvents: 0, olderEventsOmitted: false,
    };
  }
  let observedFrom: number | null = null;
  let observedTo: number | null = null;
  for (const event of tail.events) {
    if (!isTimelineTs(event.ts)) continue;
    observedFrom = observedFrom === null ? event.ts : Math.min(observedFrom, event.ts);
    observedTo = observedTo === null ? event.ts : Math.max(observedTo, event.ts);
  }
  const nonceReasons = new Map<string, string>();
  const nonc = tail.records.map((record) => {
    if (!isRecord(record) || record["teamId"] !== "default") return undefined;
    const event = text(record["event"]);
    const to = target(record["to"]);
    const ts = record["ts"];
    if (event === undefined || !SUMMARY_EVENTS.has(event) || to === undefined || !isTimelineTs(ts)) return undefined;
    if (event === "wake-skipped" && text(record["reason"])?.startsWith("suppressed") === true) return undefined;
    const reason = reasonCode(record["reason"]);
    const failureEvent = event === "wake-degraded" || event === "wake-failed" || event === "wake-retry-failed";
    const reasonSource = failureEvent && (event === "wake-degraded" || reason !== "unspecified");
    return { record, event, reason, reasonSource, failureEvent, to, ts };
  });
  // 先按目标+nonce 归并：具体原因覆盖 unspecified，多个具体原因以最后一条为准。
  for (const row of nonc) {
    if (row === undefined) continue;
    if (!row.reasonSource) continue;
    const nonce = text(row.record["nonce"]);
    if (nonce === undefined) continue;
    const key = JSON.stringify([row.to, nonce]);
    const previous = nonceReasons.get(key);
    if (previous === undefined || previous === "unspecified" || row.reason !== "unspecified") {
      nonceReasons.set(key, row.reason);
    }
  }
  const groups = new Map<string, WakeSummaryGroup & { nonces: Set<string>; retryAt?: number; noteAt?: number }>();
  let uncorrelatedEvents = 0;
  for (const row of nonc) {
    if (row === undefined) continue;
    const { record, event, to, ts } = row;
    const nonce = text(record["nonce"]);
    const reason = nonce === undefined || !row.failureEvent ? row.reason : nonceReasons.get(JSON.stringify([to, nonce])) ?? row.reason;
    const key = JSON.stringify([to, reason]);
    let group = groups.get(key);
    if (group === undefined) {
      group = { to, reason, class: groupClass(reason), count: 0, lastAt: ts, nonces: new Set() };
      groups.set(key, group);
    }
    if (nonce === undefined) {
      group.count += 1;
      uncorrelatedEvents += 1;
    } else if (!group.nonces.has(nonce)) {
      group.nonces.add(nonce);
      group.count += 1;
    }
    group.lastAt = Math.max(group.lastAt, ts);
    const note = event === "wake-degraded" && text(record["note"]) !== undefined
      ? wakeDegradedRecoveryNote(reason)
      : undefined;
    if (note !== undefined && (group.noteAt === undefined || ts >= group.noteAt)) {
      group.note = timelineTextField(note);
      group.noteAt = ts;
    }
    if (group.retryAt === undefined || ts >= group.retryAt) {
      group.retryAt = ts;
      const retryAfterMs = record["retryAfterMs"];
      if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) group.retryAfterMs = retryAfterMs;
      else delete group.retryAfterMs;
    }
  }
  const all = [...groups.values()].sort((a, b) => b.lastAt - a.lastAt || a.to.localeCompare(b.to) || a.reason.localeCompare(b.reason));
  const omittedGroups = Math.max(0, all.length - 20);
  return {
    available: true,
    groups: all.slice(0, 20).map(({ nonces: _nonces, retryAt: _retryAt, noteAt: _noteAt, ...group }) => group),
    observedFrom, observedTo, skippedEvents: tail.skippedEvents, olderEventsOmitted: tail.olderEventsOmitted,
    ...(omittedGroups > 0 ? { omittedGroups } : {}),
    counting: uncorrelatedEvents > 0 ? "nonce-or-event" : "nonce-deduped",
    ...(uncorrelatedEvents > 0 ? { uncorrelatedEvents } : {}),
  };
}
export function renderWakeSummary(summary: WakeSummary, maxChars?: number): string {
  if (!summary.available) return `[唤醒失败归并不可用：${summary.note ?? "引擎日志不可读"}]`;
  const range = summary.observedFrom === null || summary.observedTo === null
    ? "尾窗无事件"
    : `${new Date(summary.observedFrom).toISOString()}..${new Date(summary.observedTo).toISOString()}`;
  const header = [
    `唤醒失败归并（${range}；${summary.groups.length} 组）`,
    summary.counting === "nonce-or-event" ? "计数口径：同目标同 nonce 合并（具体原因优先）；缺 nonce 按事件计" : "计数口径：同目标同 nonce 合并（具体原因优先）"
  ];
  const groupLines = summary.groups.map((group) =>
    `${targetText(group.to)} | ${group.reason} | ${group.class} | ${group.count} | last ${new Date(group.lastAt).toISOString()}`
    + (group.retryAfterMs === undefined ? "" : ` | retryAfterMs ${group.retryAfterMs}`)
    + (group.note === undefined ? "" : ` | ${group.note}`));
  const footer: string[] = [];
  if (summary.omittedGroups !== undefined) footer.push(`[省略 ${summary.omittedGroups} 组（最多展示 20 组）]`);
  if (summary.olderEventsOmitted) footer.push("[更早事件未读入（olderEventsOmitted）]");
  if (summary.skippedEvents > 0) footer.push(`[${summary.skippedEvents} 行未能归一化，已跳过]`);
  if (maxChars === undefined || maxChars === Infinity) return [...header, ...groupLines, ...footer].join("\n");
  const limit = Math.max(200, Number.isFinite(maxChars) ? Math.floor(maxChars) : 200);
  const complete = [...header, ...groupLines, ...footer].join("\n");
  if (complete.length <= limit) return complete;
  const disclosure = (shown: number): string => `[唤醒摘要按预算截断：展示 ${shown}/${summary.groups.length} 组]`;
  const render = (shown: number, notes: readonly string[]): string =>
    [...header, ...groupLines.slice(0, shown), ...notes, disclosure(shown)].join("\n");
  // 标题与计数口径常驻；空间不足时省略附加尾注，也要为截断披露留位。
  const notes = render(0, footer).length <= limit ? footer : [];
  let low = 0;
  let high = groupLines.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (render(middle, notes).length <= limit) low = middle;
    else high = middle - 1;
  }
  return render(low, notes);
}
