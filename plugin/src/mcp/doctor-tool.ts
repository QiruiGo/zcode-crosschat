/**
 * v0.4：xc_doctor —— 只读体检（免注册，DESIGN-V0.4 §2.5）。
 * 把「探测成功与否、用了哪个 exe/cjs、失败时填什么」变成可主动查看的面。
 * 纯只读：除 zcode-locate 的只读探测（进程表/注册表，单步 4s 超时）外不触碰任何状态，
 * 不写 user_config、不写磁盘真源。
 *
 * v0.7.2（C9-B6 修复，25-能力反向检验）：容量挂载。PROTOCOL §5 承诺容量采样
 * 「仅在 xc_overview/xc_doctor 调用时惰性采样」——此前 doctor 这一半完全不成立
 * （既不采样也不展示）。现在 doctor 与 overview 走同一容量采样/判定入口，但 doctor
 * 使用禁写缓存形态：冷/过期时仍完整采样，不创建或改写 capacity/sample.json。
 * overview 继续维护派生缓存。采样/判定任何意外都按 overview 同纪律降级为
 * 「不挂载」，体检其余面不受影响。
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
// v0.8.1（M01 修复）：zod **只作类型**导入（编译期擦除，不进 bundle）。
// 刻意不在本模块 import zod 运行时：doctor-tool 是 server.ts 静态导入链的末端，新增
// zod 主入口的运行时依赖边会翻转 esbuild 的模块初始化次序，使 SDK types.js 的模块体
// 在 zod/v4 core 初始化之前跑（`z.custom(...)` 命中 TDZ：Class2 is not a constructor，
// server 起不来）。action 的 zod shape 由入口模块 server.ts 构建后经参数传入。
import type { z } from "zod";
import { locateZcodePair, type LocateAttempt } from "../engine/zcode-locate.js";
import { engineLogFile, sessionsDir } from "../core/paths.js";
import { readSession } from "../core/registry.js";
import { readTimelineTailWindow } from "../core/timeline.js";
import { DEFAULT_TEAM_ID } from "../core/types.js";
import { maskPathSecrets, maskTextSecrets, scanTextSecrets, scanTextSecretValues } from "../core/sanitize.js";
import { peerRootFromEnv } from "../core/peerdir.js";
import {
  capacityCacheFile,
  formatCapacityLines,
  judgeCapacity,
  memWarnWatermarkInfoFromEnv,
  MEM_WATERMARK_FALLBACK_WARNING,
  sampleCapacityWithoutCache,
  type CapacitySample,
  type CapacityVerdict,
} from "../core/capacity.js";

/** doctor 的容量块（与 xc_overview payload.capacity 同字段同口径）。 */
export interface DoctorCapacity {
  sampledAt: number;
  totalBytes: number;
  freeBytes: number;
  watermark: number;
  steadyTreeBytes: number | null;
  headlessTurnCount: number;
  headlessTurnMaxRssBytes: number | null;
  degraded: "cim-unavailable" | null;
  categoryCounts?: Record<string, number>;
  red: boolean;
  violated: CapacityVerdict["violated"];
  detail: string[];
  /** v0.8.1（C4-O1）：XC_MEM_WARN_WATERMARK 越界已回落内置缺省（人可读面另出 WARNING 行）。 */
  memWarnWatermarkFallback?: boolean;
}

export interface DoctorHooks {
  serverVersion: string;
  /** Live registrations only (running/idle/legacy absent); records marked dead are excluded. */
  sessionsByPluginVersion: Record<string, number> | null;
  staleSessions: number | null;
  staleSessionsUnknown: number | null;
  recentHookActivity: {
    count: number | null;
    windowMinutes: number;
    skippedEvents?: number;
    olderEventsOmitted?: boolean;
    note?: string;
  };
  skippedUnreadable?: number;
  summary: string;
}

function validIdentifiers(value: string, forbidNumericLeadingZero: boolean): boolean {
  return value.split(".").every((part) =>
    /^[0-9A-Za-z-]+$/.test(part)
    && (!forbidNumericLeadingZero || !/^\d+$/.test(part) || part.length === 1 || !part.startsWith("0")));
}
function parseVersion(version: string): Array<number | string> | undefined {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(version);
  if (match === null) return undefined;
  const core = [match[1]!, match[2]!, match[3]!].map(Number);
  if (core.some((part) => !Number.isSafeInteger(part))) return undefined;
  const pre = match[4];
  const build = match[5];
  if ((pre !== undefined && !validIdentifiers(pre, true)) || (build !== undefined && !validIdentifiers(build, false))) return undefined;
  if ([pre, build].some((ids) => ids?.split(".").some((part) =>
    /^\d+$/.test(part) && !Number.isSafeInteger(Number(part))))) return undefined;
  return [...core, ...(pre === undefined ? [1] : [
    0, ...pre.split(".").map((part) => /^\d+$/.test(part) ? Number(part) : part),
  ])];
}

/** Registration versions are bounded plain semver strings, never opaque object keys. */
function validPluginVersion(value: unknown): value is string {
  return typeof value === "string" && value.length <= 32
    && /^\d/.test(value) && parseVersion(value) !== undefined;
}

/** Semantic-version precedence; -1/0/1, or undefined when either side is not comparable. */
export function comparePluginVersions(left: string, right: string): -1 | 0 | 1 | undefined {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === undefined || b === undefined) return undefined;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (typeof x === "number" && typeof y === "number") {
      if (x !== y) return x < y ? -1 : 1;
    } else if (x !== y) {
      // Numeric prerelease identifiers sort before alphanumeric identifiers.
      const xn = typeof x === "number";
      const yn = typeof y === "number";
      if (xn !== yn) return xn ? -1 : 1;
      return String(x) < String(y) ? -1 : 1;
    }
  }
  return 0;
}

/** Read-only hook/version view. All failures degrade to unavailable rather than breaking doctor. */
export async function inspectDoctorHooks(stateRoot: string, serverVersion: string, now = Date.now()): Promise<DoctorHooks> {
  let entries: string[] = [];
  let sessionsUnavailable = false;
  try {
    entries = await readdir(sessionsDir(stateRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") sessionsUnavailable = true;
  }
  const sessionsByPluginVersion = new Map<string, number>();
  let staleSessions = 0;
  let staleSessionsUnknown = 0;
  let skippedUnreadable = 0;
  const sessionFiles = entries.filter((entry) => entry.endsWith(".json"));
  // Bound pending reads; version keys are sorted below for deterministic text/JSON output.
  for (let offset = 0; offset < sessionFiles.length; offset += 32) {
    await Promise.all(sessionFiles.slice(offset, offset + 32).map(async (entry) => {
      try {
        const record = await readSession(stateRoot, entry.slice(0, -5));
        if (record === undefined) {
          skippedUnreadable += 1;
          return;
        }
        if (record.liveness === "dead") return;
        const version = validPluginVersion(record.pluginVersion) ? record.pluginVersion : "unknown";
        sessionsByPluginVersion.set(version, (sessionsByPluginVersion.get(version) ?? 0) + 1);
        const order = version === "unknown" ? undefined : comparePluginVersions(version, serverVersion);
        if (order === undefined) staleSessionsUnknown += 1;
        else if (order < 0) staleSessions += 1;
      } catch {
        skippedUnreadable += 1;
      }
    }));
  }
  const tail = await readTimelineTailWindow(engineLogFile(stateRoot));
  const activity = tail === null
    ? { count: null, windowMinutes: 60, note: "engine log unavailable" }
    : {
      count: tail.events.filter((event) =>
        (event.event === "hook-session-start" || event.event === "hook-stop-probe")
        && event.ts >= now - 3_600_000 && event.ts <= now).length,
      windowMinutes: 60,
      ...(tail.skippedEvents > 0 ? { skippedEvents: tail.skippedEvents } : {}),
      ...(tail.olderEventsOmitted ? { olderEventsOmitted: true } : {}),
    };
  const versions = sessionsUnavailable ? null : Object.fromEntries(
    [...sessionsByPluginVersion].sort(([left], [right]) =>
      left === "unknown" ? 1 : right === "unknown" ? -1 : comparePluginVersions(left, right) ?? left.localeCompare(right)),
  );
  const total = [...sessionsByPluginVersion.values()].reduce((sum, count) => sum + count, 0);
  const summary = sessionsUnavailable
    ? `MCP 服务 ${serverVersion}；部分会话登记不可读，版本统计不完整。`
    : `MCP 服务 ${serverVersion}；登记会话 ${total} 个，其中 ${staleSessions} 个由旧版钩子登记，`
      + `${staleSessionsUnknown} 个版本未知；旧版登记可能尚未随升级生效，重启宿主后生效。`
      + (skippedUnreadable > 0 ? `另有 ${skippedUnreadable} 个登记文件不可读，已跳过。` : "");
  return {
    serverVersion,
    sessionsByPluginVersion: versions,
    staleSessions: sessionsUnavailable ? null : staleSessions,
    staleSessionsUnknown: sessionsUnavailable ? null : staleSessionsUnknown,
    ...(skippedUnreadable > 0 ? { skippedUnreadable } : {}),
    recentHookActivity: activity,
    summary,
  };
}

export interface DoctorReport {
  plugin: { name: string; version: string };
  runtime: { node: string; execPath: string; platform: string; cwd: string };
  spawnPaths: {
    zcode_exe_env_set: boolean;
    zcode_cjs_env_set: boolean;
    member_model_env_value: string;
    locate: {
      found: boolean; source: string; exe: string; cjs: string; attempts: LocateAttempt[];
      /** v0.5.3（A5 修复）：显式配置无效的根因文案（人可读面另出 WARNING 行）；否则 absent。 */
      configError?: string;
    };
  };
  /**
   * v0.7.2（C9-B6）：容量块。stateRoot 未给（隔离单测只验 locate 面）或采样意外时
   * absent——按 overview 同纪律「不挂载、不报错」。
   */
  capacity?: DoctorCapacity;
  /** Default read-only hook/version view; absent only for state-root-less unit construction. */
  hooks?: DoctorHooks;
  guidance: string;
}

/** 容量采样缝（单测注入；生产 = 完整采样 + 禁写缓存）。 */
export type CapacitySamplerFn = (
  env: NodeJS.ProcessEnv,
  cacheFile: string,
  now: number,
) => Promise<CapacitySample>;

/**
 * v0.7.2（C9-B6）：doctor 的容量惰性采样（PROTOCOL §5 的 doctor 一半）。
 * 与 xc_overview 的 capacityMount 同一入口/缓存/判定；任何意外返回 null = 不挂载。
 */
export async function sampleDoctorCapacity(input: {
  env: NodeJS.ProcessEnv;
  stateRoot: string;
  now?: number;
  capacitySampler?: CapacitySamplerFn;
}): Promise<DoctorCapacity | null> {
  try {
    const sampler = input.capacitySampler ?? sampleCapacityWithoutCache;
    const sample = await sampler(input.env, capacityCacheFile(input.stateRoot), input.now ?? Date.now());
    const verdict = judgeCapacity(sample, input.env);
    // v0.8.1（29 红队 C4-O1 修复）：XC_MEM_WARN_WATERMARK 越界（0/负数/≥1/非数字）
    // 不再静默按缺省判定——doctor 的诊断面同样给出 payload 键 + WARNING 行
    // （裁决建议「至少在 xc_doctor 或 payload detail 里给一条提示」的两处都落）。
    const watermark = memWarnWatermarkInfoFromEnv(input.env);
    return {
      sampledAt: sample.sampledAt,
      totalBytes: sample.totalBytes,
      freeBytes: sample.freeBytes,
      watermark: sample.watermark,
      steadyTreeBytes: sample.steadyTreeBytes,
      headlessTurnCount: sample.headlessTurnCount,
      headlessTurnMaxRssBytes: sample.headlessTurnMaxRssBytes,
      degraded: sample.degraded,
      ...(sample.categoryCounts !== undefined ? { categoryCounts: sample.categoryCounts } : {}),
      red: verdict.red,
      violated: verdict.violated,
      detail: verdict.detail,
      ...(watermark.fellBack ? { memWarnWatermarkFallback: true } : {}),
    };
  } catch {
    return null; // 观测面永不为难体检面
  }
}

export function buildDoctorReport(input: {
  version: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** v0.7.2（C9-B6）：已采样的容量块（由 sampleDoctorCapacity 产出）；absent=不挂载。 */
  capacity?: DoctorCapacity | null;
  hooks?: DoctorHooks;
}): DoctorReport {
  const exeSet = (input.env["XC_ZCODE_EXE"] ?? "").trim() !== "";
  const cjsSet = (input.env["XC_ZCODE_CJS"] ?? "").trim() !== "";
  const outcome = locateZcodePair(input.env);   // 成功结果在 zcode-locate 内缓存，重复调用零探测成本
  return {
    plugin: { name: "zcode-crosschat", version: input.version },
    runtime: {
      node: process.version, execPath: process.execPath,
      platform: process.platform, cwd: input.cwd,
    },
    spawnPaths: {
      zcode_exe_env_set: exeSet,
      zcode_cjs_env_set: cjsSet,
      member_model_env_value: (input.env["XC_MEMBER_MODEL"] ?? "").trim(),
      locate: {
        found: outcome.found, source: outcome.source,
        exe: outcome.pair?.exe ?? "", cjs: outcome.pair?.cjs ?? "",
        attempts: outcome.attempts,
        ...(outcome.configError !== undefined ? { configError: outcome.configError } : {}),
      },
    },
    ...(input.capacity != null ? { capacity: input.capacity } : {}),
    ...(input.hooks !== undefined ? { hooks: input.hooks } : {}),
    guidance: outcome.guidance,
  };
}

/** buildDoctorReport 的人可读文本面（registerDoctorTool 与 server.ts 分发面共用，防两处漂移）。 */
export function renderDoctorText(report: DoctorReport): string {
  const lines = [
    `zcode-crosschat ${report.plugin.version}`,
    `runtime: node ${report.runtime.node} @ ${report.runtime.execPath} (${report.runtime.platform})`,
    `zcode_exe/zcode_cjs: env(set=${report.spawnPaths.zcode_exe_env_set}/${report.spawnPaths.zcode_cjs_env_set})` +
      ` locate(found=${report.spawnPaths.locate.found}, source=${report.spawnPaths.locate.source || "-"})`,
    `exe: ${report.spawnPaths.locate.exe || "(未定)"}`,
    `cjs: ${report.spawnPaths.locate.cjs || "(未定)"}`,
    `member_model(XC_MEMBER_MODEL): ${report.spawnPaths.member_model_env_value || "(空=枚举表自动选第一个)"}`,
    // v0.5.3（A5 修复）：显式配置无效 → WARNING 显式报错（红队 a5：此前 doctor
    // env(set=true) 却显示探测路径、配置被静默弃用且无任何警告）。
    ...(report.spawnPaths.locate.configError !== undefined
      ? [`WARNING: ${report.spawnPaths.locate.configError}`]
      : []),
    ...report.spawnPaths.locate.attempts.map((a) => `- [${a.hit ? "命中" : "未中"}] ${a.step}: ${a.detail}`),
    ...(report.guidance !== "" ? [`指引: ${report.guidance}`] : []),
  ];
  // v0.7.2（C9-B6）：容量行（与 xc_overview 的 formatCapacityLines 逐字同源，
  // 含标红明细与 compress-advice 建议行——诊断面也要能回答「为什么红」）。
  const cap = report.capacity;
  if (cap !== undefined) {
    const sample: CapacitySample = {
      sampledAt: cap.sampledAt,
      totalBytes: cap.totalBytes,
      freeBytes: cap.freeBytes,
      watermark: cap.watermark,
      steadyTreeBytes: cap.steadyTreeBytes,
      headlessTurnCount: cap.headlessTurnCount,
      headlessTurnMaxRssBytes: cap.headlessTurnMaxRssBytes,
      degraded: cap.degraded,
      ...(cap.categoryCounts !== undefined ? { categoryCounts: cap.categoryCounts } : {}),
    };
    const verdict: CapacityVerdict = { red: cap.red, violated: cap.violated, detail: cap.detail };
    lines.push(...formatCapacityLines(sample, verdict));
    // v0.8.1（C4-O1）：水位预警线越界回落披露（与 xc_overview 的 capacityMount 同句）。
    if (cap.memWarnWatermarkFallback === true) lines.push(MEM_WATERMARK_FALLBACK_WARNING);
  }
  if (report.hooks !== undefined) {
    const hooks = report.hooks;
    lines.push(
      "hooks:",
      `- serverVersion: ${hooks.serverVersion}`,
      `- sessionsByPluginVersion: ${hooks.sessionsByPluginVersion === null ? "unavailable" : JSON.stringify(hooks.sessionsByPluginVersion)} (live registrations; dead excluded)`,
      `- staleSessions: ${hooks.staleSessions ?? "unknown"} (below serverVersion)`,
      `- staleSessionsUnknown: ${hooks.staleSessionsUnknown ?? "unknown"}`
        + (hooks.skippedUnreadable !== undefined ? `; skippedUnreadable=${hooks.skippedUnreadable}` : ""),
      `- recentHookActivity: ${hooks.recentHookActivity.count ?? "unknown"} (last 60m; hook-session-start + hook-stop-probe)`
        + (hooks.recentHookActivity.skippedEvents !== undefined ? `; skippedEvents=${hooks.recentHookActivity.skippedEvents}` : "")
        + (hooks.recentHookActivity.olderEventsOmitted === true ? "; olderEventsOmitted=true" : "")
        + (hooks.recentHookActivity.note !== undefined ? `; ${hooks.recentHookActivity.note}` : ""),
      `- ${hooks.summary}`,
    );
  }
  return lines.join("\n");
}

/** xc_doctor 的 ToolResult（两块 content：人可读文本 + JSON 载体）。 */
export function doctorToolResult(report: DoctorReport): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [
      { type: "text" as const, text: renderDoctorText(report) },
      { type: "text" as const, text: JSON.stringify(report) },
    ],
  };
}

// ---------------------------------------------------------------------------
// v0.8.1（29 红队 M01 修复）：中毒 team.json 的工具面自愈入口。
//
// M01 的持久伤害是「team.json 双重复员键 → .bak 同步中毒 → 全队 team-axis 工具
// internal」，而彼时唯一还能应答的工具就是免注册的 xc_doctor——自愈路径必须落在
// 这里：`xc_doctor({action:"repair-team"})`。缺省调用（无 action）仍是纯只读体检，
// 一个字节都不写；本 action 是 doctor 唯一的写面，且只写「修复重复成员键」这一
// 种确定性变更（判据与留痕见 core/teamstate.ts repairTeamState）。
// ---------------------------------------------------------------------------

/** repair-team 的结构化结果（= core repairTeamState 的返回 + teamId）。 */
export interface DoctorTeamRepair {
  teamId: string;
  repaired: boolean;
  reason: "repaired" | "not-corrupt" | "unrepairable";
  defect?: string;
  kept: Array<{ key: string; sessionId: string }>;
  dropped: Array<{ key: string; sessionId: string }>;
  fallbackKeys: string[];
  preserved?: string;
}

/** repair-team 的人可读文本（同一函数供注册面与分发面共用，防两处漂移）。 */
export function renderTeamRepairText(repair: DoctorTeamRepair): string {
  if (repair.reason === "not-corrupt") {
    return `team "${repair.teamId}": state file is healthy — nothing to repair.`;
  }
  if (repair.reason === "unrepairable") {
    return (
      `team "${repair.teamId}": state file is corrupt (${repair.defect ?? "unknown defect"}) and this defect is ` +
      `outside the deterministic repair scope (duplicate member keys only) — restore team.json from the ` +
      `last-known-good team.json.bak manually, or delete the team directory to reset. The corrupt bytes were ` +
      `NOT touched.`
    );
  }
  const kept = repair.kept.map((k) => `${k.key}→${k.sessionId}`).join(", ") || "(none)";
  const dropped = repair.dropped.map((k) => `${k.key}→${k.sessionId}`).join(", ") || "(none)";
  return (
    `team "${repair.teamId}": REPAIRED duplicate member keys — kept [${kept}], dropped [${dropped}]` +
    (repair.fallbackKeys.length > 0 ? ` (fallback rule for: ${repair.fallbackKeys.join(", ")})` : "") +
    `. Poisoned bytes preserved at ${repair.preserved ?? "(n/a)"}; team.json and team.json.bak were rewritten ` +
    `with the repaired state. Verify the board with xc_overview.`
  );
}

/**
 * 执行 repair-team（core 自愈 + 披露整形）。`teamId` 缺省 default——产品只建 default
 * 这一个队（identity.ts / tools-*.ts 全线 DEFAULT_TEAM_ID）。
 */
export async function runTeamRepair(stateRoot: string, teamId: string = DEFAULT_TEAM_ID): Promise<DoctorTeamRepair> {
  const { repairTeamState } = await import("../core/teamstate.js");
  const result = await repairTeamState(stateRoot, teamId);
  return { teamId, ...result };
}

/** repair-team 的 ToolResult（人可读文本 + JSON 载体，与体检面同形制）。 */
export function teamRepairToolResult(repair: DoctorTeamRepair): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [
      { type: "text" as const, text: renderTeamRepairText(repair) },
      { type: "text" as const, text: JSON.stringify(repair) },
    ],
  };
}

// ---------------------------------------------------------------------------
// v0.10.9-02：清理只读预览。登记清理器此前只有删除路径，没有任何只读入口能看到
// 「按当前判据有多少登记与见证可清理」；本 action 复用清理的发现阶段代码给出预览
// （core/registry-prune.ts previewDeadSessionRecords），不持锁、不写盘、不认领、
// 不写审计——与缺省体检同样是只读面。
// ---------------------------------------------------------------------------

/** 预览载荷 = core PrunePreview（note 键统一由核心类型出：fail closed / 状态根不可用）。 */
export type DoctorPrunePreview = import("../core/registry-prune.js").PrunePreview;

/** 执行 prune-preview（动态 import 与 runTeamRepair 同风格，不新增静态依赖边）。 */
export async function runPrunePreview(stateRoot: string): Promise<DoctorPrunePreview> {
  const { previewDeadSessionRecords } = await import("../core/registry-prune.js");
  return await previewDeadSessionRecords(stateRoot);
}

/** prune-preview 的人可读文本（同一函数供注册面与分发面共用，防两处漂移）。 */
export function renderPrunePreviewText(preview: DoctorPrunePreview): string {
  if (preview.note !== undefined && !preview.enabled) {
    return `dead-record prune preview unavailable: ${preview.note}.`;
  }
  if (!preview.enabled) {
    return "dead-record prune is disabled (XC_DEAD_RETENTION_DAYS=0); nothing will be deleted.";
  }
  const days = `${preview.retentionDays} day${preview.retentionDays === 1 ? "" : "s"}`;
  const lines = [
    `dead-record prune preview (read-only discovery pass; the registry lock is not held):`,
    `retention: ${days} (XC_DEAD_RETENTION_DAYS)`,
    `prunable session registrations: ${preview.sessions} (total eligible, not capped per sweep)`,
    `witness files to delete: ${preview.witnesses} (same-name witnesses of prunable sessions + orphan witnesses)`,
    `per sweep at most ${preview.maxPerSweep} files are deleted`,
  ];
  if (preview.note !== undefined) {
    // 通用处理：有 note 就输出（如 fail closed——计数全零但原因是判不了，不是没有陈旧登记）。
    lines.push(`note: ${preview.note}`);
  }
  for (const sample of preview.samples) {
    // 人可读面给 ISO 时刻；JSON 载荷里保持 fileMtimeMs 毫秒数不变。
    lines.push(`- ${sample.kind} ${sample.sessionId} (file mtime ${new Date(sample.fileMtimeMs).toISOString()})`);
  }
  lines.push(
    "note: counts come from the lock-free discovery pass; the real sweep revalidates each candidate " +
      "under the registry lock, so actual deletions may differ slightly.",
  );
  return lines.join("\n");
}

/** prune-preview 的 ToolResult（人可读文本 + JSON 载体，与体检面同形制）。 */
export function prunePreviewToolResult(preview: DoctorPrunePreview): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [
      { type: "text" as const, text: renderPrunePreviewText(preview) },
      { type: "text" as const, text: JSON.stringify(preview) },
    ],
  };
}

/**
 * v0.8.1（29 红队 M01 修复）：xc_doctor 的 action 入参形状（repair-team 是唯一写面；
 * 缺省 = 纯只读体检）。v0.10.9-02 加只读 action prune-preview（清理预览，零写盘）。
 * 形状由入口模块 server.ts 构建传入——本模块不 import zod 运行时
 * （见文件头：会翻转 bundle 初始化次序使 server 起不来）。
 */
export type DoctorActionShape = z.ZodRawShape;

// ---------------------------------------------------------------------------
// 按需只读密钥形状扫描：只遍历状态根与 peer 根，不跟随链接，不写盘、不审计。
// ---------------------------------------------------------------------------

export interface SecretScanLimits {
  maxFileBytes: number;
  maxFiles: number;
  maxTotalBytes: number;
}

const SECRET_SCAN_DEFAULT_LIMITS: SecretScanLimits = {
  maxFileBytes: 2 * 1024 * 1024,
  maxFiles: 5000,
  maxTotalBytes: 64 * 1024 * 1024,
};
const SECRET_PREVIEW_CONTEXT = 24;
const SECRET_SCAN_EXCLUDED_DIRS = new Set(["node_modules", ".git", "dist"]);

type SecretScanRoot = "state" | "peer";
type SecretScanRootStatus = "scanned" | "missing" | "relative-root" | "unreadable" | "stopped" | "not-scanned";

export interface DoctorSecretHit {
  root: SecretScanRoot;
  /** Relative to the identified state or peer root. */
  file: string;
  line: number;
  /** One-based UTF-16 column. */
  column: number;
  ruleId: string;
  /** Present only for the first hit on a line; never includes following text. */
  maskedPreview?: string;
}

export interface DoctorSecretScan {
  ok: boolean;
  roots: Record<SecretScanRoot, SecretScanRootStatus>;
  scannedFiles: number;
  skippedFiles: number;
  hitCount: number;
  byRule: Record<string, number>;
  hits: DoctorSecretHit[];
  skipped: Array<{
    root: SecretScanRoot;
    file: string;
    reason: "too-large" | "binary" | "unreadable" | "symbolic-link" | "missing" | "relative-root" | "excluded-directory";
  }>;
  stoppedAt?: { root: SecretScanRoot; file: string; limit: "files" | "bytes" };
}

/** Clean controls, then mask credentials in every path before displaying scan output. */
function sanitizeSecretScanText(text: string): string {
  return maskTextSecrets(text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " "));
}

/** Detected values stay internal to the scan report and never enter its JSON shape. */
const detectedSecretValues = new WeakMap<DoctorSecretScan, ReadonlySet<string>>();

function maskSecretValues(text: string, values: Iterable<string>): string {
  let masked = sanitizeSecretScanText(text);
  for (const value of [...values].sort((left, right) => right.length - left.length)) {
    masked = masked.split(value).join("[redacted]");
  }
  return masked;
}

/** Use one sanitized report for both the human-readable and structured output blocks. */
function sanitizeSecretScanReport(report: DoctorSecretScan): DoctorSecretScan {
  const values = detectedSecretValues.get(report) ?? [];
  const maskPath = (file: string): string => maskSecretValues(maskPathSecrets(file), values);
  return {
    ...report,
    hits: report.hits.map((hit) => ({
      ...hit,
      file: maskPath(hit.file),
      ...(hit.maskedPreview !== undefined
        ? { maskedPreview: maskSecretValues(hit.maskedPreview, values) }
        : {}),
    })),
    skipped: report.skipped.map((entry) => ({
      ...entry,
      file: maskPath(entry.file),
    })),
    ...(report.stoppedAt !== undefined
      ? { stoppedAt: { ...report.stoppedAt, file: maskPath(report.stoppedAt.file) } }
      : {}),
  };
}

/** Keep only pre-match context, rescan and redact that prefix, then stop at the match. */
function secretPreview(line: string, matches: ReturnType<typeof scanTextSecrets>): string {
  const first = matches[0]!;
  const prefix = line.slice(0, first.start);
  const priorMatches = scanTextSecrets(prefix);
  let cursor = 0;
  let safePrefix = "";
  for (const match of priorMatches) {
    safePrefix += `${prefix.slice(cursor, match.start)}[redacted: ${match.end - match.start} chars]`;
    cursor = match.end;
  }
  safePrefix += prefix.slice(cursor);
  return `${safePrefix.slice(-SECRET_PREVIEW_CONTEXT)}[redacted: ${first.end - first.start} chars]...`;
}

function configuredPeerRoot(env: NodeJS.ProcessEnv): string {
  const messaging = env["XC_MESSAGING_DIR"]?.trim();
  if (messaging) return messaging;
  const pluginData = env["ZCODE_PLUGIN_DATA"]?.trim();
  if (pluginData) return join(pluginData, "peers");
  return peerRootFromEnv(env);
}

/** Scan only existing absolute plugin-owned roots, with hard traversal budgets. */
export async function runSecretScan(
  stateRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  limits: SecretScanLimits = SECRET_SCAN_DEFAULT_LIMITS,
): Promise<DoctorSecretScan> {
  const report: DoctorSecretScan = {
    ok: true,
    roots: { state: "not-scanned", peer: "not-scanned" },
    scannedFiles: 0, skippedFiles: 0, hitCount: 0, byRule: {}, hits: [], skipped: [],
  };
  let seenFiles = 0;
  let readBytes = 0;
  let stopped = false;
  const secretValues = new Set<string>();
  const skip = (
    root: SecretScanRoot,
    file: string,
    reason: DoctorSecretScan["skipped"][number]["reason"],
    failsOk = true,
  ): void => {
    report.skippedFiles += 1;
    report.skipped.push({ root, file, reason });
    if (failsOk) report.ok = false;
  };
  const stop = (root: SecretScanRoot, file: string, limit: "files" | "bytes"): void => {
    stopped = true;
    report.ok = false;
    report.roots[root] = "stopped";
    report.stoppedAt = { root, file, limit };
  };
  const walk = async (absolute: string, base: string, root: SecretScanRoot, isRoot: boolean): Promise<void> => {
    if (stopped) return;
    const identity = resolve(absolute);
    const file = relative(base, absolute).split("\\").join("/") || ".";
    let stat;
    try {
      stat = await lstat(absolute);
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
      report.roots[root] = reason;
      skip(root, file, reason, reason !== "missing" || root === "state");
      return;
    }
    if (stat.isSymbolicLink()) {
      report.roots[root] = "unreadable";
      skip(root, file, "symbolic-link");
      return;
    }
    if (isRoot && !stat.isDirectory()) {
      report.roots[root] = "unreadable";
      skip(root, file, "unreadable");
      return;
    }
    if (isRoot && stat.isDirectory() && SECRET_SCAN_EXCLUDED_DIRS.has(basename(identity))) {
      report.roots[root] = "not-scanned";
      skip(root, ".", "excluded-directory");
      return;
    }
    if (visited.has(identity)) {
      if (isRoot) report.roots[root] = "scanned";
      return;
    }
    visited.add(identity);
    if (stat.isDirectory()) {
      if (SECRET_SCAN_EXCLUDED_DIRS.has(basename(absolute))) {
        skip(root, file, "excluded-directory", false);
        return;
      }
      let entries;
      try {
        entries = await readdir(absolute, { withFileTypes: true });
      } catch (error) {
        const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
        if (isRoot) report.roots[root] = reason;
        skip(root, file, reason, !isRoot || reason !== "missing" || root === "state");
        return;
      }
      if (isRoot) report.roots[root] = "scanned";
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        await walk(join(absolute, entry.name), base, root, false);
        if (stopped) return;
      }
      return;
    }
    if (!stat.isFile()) {
      skip(root, file, "unreadable");
      return;
    }
    seenFiles += 1;
    if (seenFiles >= limits.maxFiles) {
      // The current file is still scanned; the next one is beyond the budget.
      if (seenFiles > limits.maxFiles) {
        seenFiles -= 1;
        stop(root, file, "files");
        return;
      }
    }
    if (stat.size > limits.maxFileBytes) {
      skip(root, file, "too-large");
      return;
    }
    if (readBytes + stat.size > limits.maxTotalBytes) {
      stop(root, file, "bytes");
      return;
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(absolute);
    } catch {
      skip(root, file, "unreadable");
      return;
    }
    readBytes += bytes.length;
    if (readBytes > limits.maxTotalBytes) {
      stop(root, file, "bytes");
      return;
    }
    if (bytes.length > limits.maxFileBytes) {
      skip(root, file, "too-large");
      return;
    }
    const text = bytes.toString("utf8");
    if (text.includes("\0") || text.includes("\ufffd")) {
      skip(root, file, "binary");
      return;
    }
    report.scannedFiles += 1;
    let lineIndex = 0;
    for (const line of text.split(/\r?\n/)) {
      const matches = scanTextSecrets(line);
      const lineValues = scanTextSecretValues(line);
      for (const value of lineValues) secretValues.add(value);
      for (const [matchIndex, match] of matches.entries()) {
        report.hitCount += 1;
        report.byRule[match.ruleId] = (report.byRule[match.ruleId] ?? 0) + 1;
        report.hits.push({
          root, file, line: lineIndex + 1, column: match.start + 1, ruleId: match.ruleId,
          ...(matchIndex === 0 ? { maskedPreview: maskSecretValues(secretPreview(line, matches), lineValues) } : {}),
        });
      }
      lineIndex += 1;
    }
  };
  const visited = new Set<string>();
  const roots: Array<[SecretScanRoot, string | undefined]> = [
    ["state", stateRoot], ["peer", configuredPeerRoot(env)],
  ];
  for (const [root, configured] of roots) {
    if (stopped) break;
    if (configured === undefined || configured.trim() === "") {
      report.roots[root] = "missing";
      skip(root, ".", "missing", root === "state");
      continue;
    }
    if (!isAbsolute(configured)) {
      report.roots[root] = "relative-root";
      skip(root, ".", "relative-root", root === "state");
      continue;
    }
    const absolute = resolve(configured);
    await walk(absolute, absolute, root, true);
  }
  detectedSecretValues.set(report, secretValues);
  return report;
}

export function renderSecretScanText(report: DoctorSecretScan): string {
  report = sanitizeSecretScanReport(report);
  const lines = [
    "secret-scan (read-only; credential-shaped matches, not proof of a live credential):",
    `roots: state=${report.roots.state}; peer=${report.roots.peer}`,
    `scannedFiles: ${report.scannedFiles}; skippedFiles: ${report.skippedFiles}; hitCount: ${report.hitCount}`,
    `ok: ${report.ok}`,
  ];
  if (report.stoppedAt !== undefined) {
    lines.push(`stoppedAt: ${report.stoppedAt.root}/${report.stoppedAt.file} (${report.stoppedAt.limit})`);
  }
  for (const hit of report.hits) {
    lines.push(`- ${hit.root}/${hit.file}:${hit.line}:${hit.column} [${hit.ruleId}] ${hit.maskedPreview ?? "(preview omitted)"}`);
  }
  for (const entry of report.skipped) lines.push(`- skipped ${entry.root}/${entry.file}: ${entry.reason}`);
  return lines.join("\n");
}

export function secretScanToolResult(report: DoctorSecretScan): {
  content: Array<{ type: "text"; text: string }>;
} {
  const sanitized = sanitizeSecretScanReport(report);
  return {
    content: [
      { type: "text" as const, text: renderSecretScanText(sanitized) },
      { type: "text" as const, text: JSON.stringify(sanitized) },
    ],
  };
}

/** 注册（server.ts 调用；与 tools.ts 的 server.tool 形态一致）。 */
export function registerDoctorTool(server: McpServer, input: {
  version: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** v0.7.2（C9-B6）：状态根；给定时 xc_doctor 一并惰性采样并展示容量。 */
  stateRoot?: string;
  capacitySampler?: CapacitySamplerFn;
  /** v0.8.1（M01 修复）：action 入参形状（server.ts 构建）；缺省 = 空 shape（无 action 面）。 */
  actionShape?: DoctorActionShape;
  /** Internal scan budgets for tests; never exposed through the tool schema. */
  secretScanLimits?: SecretScanLimits;
}): void {
  const shape = input.actionShape ?? {};
  server.tool(
    "xc_doctor",
    "Read-only self check of plugin version, runtime, detected zcode paths/probes, capacity watermarks and hook registration/recent activity; registration is not required and the default writes nothing. action=\"secret-scan\" reads only existing plugin state and peer roots for high-confidence credential shapes, masks previews and all reported paths, and does not write, audit, message or wake; hits are suspicious shapes, not proof of valid credentials. action=\"prune-preview\" read-only previews dead registration/witness pruning under current retention without locking or writing. action=\"repair-team\" is the only write face: it repairs duplicate-member-key team.json poisoning while preserving the authoritative names rows and corrupt bytes; other defects require manual recovery. Observation failures and incomplete scans are disclosed rather than treated as clean results.",
    shape,
    async (args: { action?: "repair-team" | "prune-preview" | "secret-scan" }) => {
      if (args.action === "secret-scan") {
        return secretScanToolResult(await runSecretScan(input.stateRoot, input.env, input.secretScanLimits));
      }
      if (args.action === "repair-team") {
        if (input.stateRoot === undefined) {
          return teamRepairToolResult({
            teamId: DEFAULT_TEAM_ID,
            repaired: false,
            reason: "unrepairable",
            defect: "state root unavailable",
            kept: [], dropped: [], fallbackKeys: [],
          });
        }
        return teamRepairToolResult(await runTeamRepair(input.stateRoot));
      }
      if (args.action === "prune-preview") {
        // 与 repair-team 一样绕开缺省体检的容量采样，保证本 action 零写盘。
        if (input.stateRoot === undefined) {
          const { PRUNE_LIMIT_DEFAULT } = await import("../core/registry-prune.js");
          return prunePreviewToolResult({
            enabled: false, retentionDays: 0, sessions: 0, witnesses: 0,
            maxPerSweep: PRUNE_LIMIT_DEFAULT, samples: [],
            note: "state root unavailable",
          });
        }
        return prunePreviewToolResult(await runPrunePreview(input.stateRoot));
      }
      const capacity = input.stateRoot !== undefined
        ? await sampleDoctorCapacity({
          env: input.env,
          stateRoot: input.stateRoot,
          ...(input.capacitySampler !== undefined ? { capacitySampler: input.capacitySampler } : {}),
        })
        : null;
      const hooks = input.stateRoot !== undefined
        ? await inspectDoctorHooks(input.stateRoot, input.version)
        : undefined;
      return doctorToolResult(buildDoctorReport({
        version: input.version,
        env: input.env,
        cwd: input.cwd,
        capacity,
        hooks,
      }));
    },
  );
}
