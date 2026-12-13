/**
 * v0.10.8-05: read-only residual auditing for lingering wake children and
 * unclosed turns. Events are deduplicated in watchdog-state; this module never
 * sends mail, wakes a session, or kills a process.
 */
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { memberTreesFromLedger, sampleZcodeTree, type ProcRow } from '../core/capacity.js';
import { LockBusyError } from '../core/lock.js';
import { logEngineEvent } from '../core/log.js';
import { logsDir, sessionsDir, wakeLogFile } from '../core/paths.js';
import { readSession } from '../core/registry.js';
import type { SessionRecord } from '../core/types.js';
import { findWakeTurnCompletion } from './wake.js';
import { claimWatchdogSweep, WATCHDOG_SWEEP_INTERVAL_MS, withStateLock } from './watchdog-sweep-claim.js';
import {
  readWatchdogState,
  writeWatchdogState,
  type WatchdogResidualRecord,
  type WatchdogState,
} from './watchdog-state.js';

export const LINGERING_AFTER_MS = 2 * 60_000;
export const RESIDUAL_AUDIT_INTERVAL_MS = WATCHDOG_SWEEP_INTERVAL_MS;
export const TURN_UNCLOSED_MINUTES_DEFAULT = 30;
/** Wake logs are completion evidence only; never load an unbounded fresh log. */
const WAKE_COMPLETION_READ_MAX_BYTES = 256 * 1024;

export function turnUnclosedMinutesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['XC_TURN_UNCLOSED_MINUTES'];
  if (raw === undefined || raw.trim() === '') return TURN_UNCLOSED_MINUTES_DEFAULT;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : TURN_UNCLOSED_MINUTES_DEFAULT;
}

export interface LingeringPredicateInput {
  completionSeen: boolean;
  pidAlive: boolean;
  sinceCompletionMs: number;
  processAgeMs: number;
}

/** Completion must be older than two minutes; age alone never proves lingering. */
export function wakeChildLingeringCandidate(input: LingeringPredicateInput): boolean {
  return input.completionSeen && input.pidAlive
    && input.processAgeMs > LINGERING_AFTER_MS
    && input.sinceCompletionMs > LINGERING_AFTER_MS;
}

function turnStartedAt(record: SessionRecord): number | undefined {
  const value = record.lastTurnTs ?? record.livenessTs;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Pure turn predicate: lastTurnTs anchors the round, not heartbeat-refreshed livenessTs. */
export function turnUnclosedCandidate(
  record: SessionRecord | undefined,
  now: number,
  thresholdMinutes: number,
  pidAlive: boolean,
): boolean {
  if (record === undefined || record.liveness !== 'running' || record.pid === undefined || !pidAlive) return false;
  if (thresholdMinutes === 0) return false;
  const startedAt = turnStartedAt(record);
  return startedAt !== undefined && now - startedAt > thresholdMinutes * 60_000;
}

export interface LingeringCandidate {
  key: string;
  lifecycleFile: string;
  wakeLog: string;
  pid: number;
  to: string;
  sid: string;
  scene?: string;
  startedAt: number;
  completedAt: number;
}

export interface TurnCandidate {
  key: string;
  sessionId: string;
  pid: number;
  startedAt: number;
}

interface LifecycleFacts {
  startedAt: number;
  pid?: number;
  to: string;
  sid: string;
  scene?: string;
  exited: boolean;
}

async function readLifecycleFacts(file: string, fallbackTs: number): Promise<LifecycleFacts | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  let startedAt = fallbackTs;
  let pid: number | undefined;
  let to = '';
  let sid = '';
  let scene: string | undefined;
  let exited = false;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const row = parsed as Record<string, unknown>;
    const ts = row['ts'];
    if (row['event'] === 'wake-child-start') {
      if (typeof ts === 'number' && Number.isFinite(ts)) startedAt = ts;
      if (typeof row['to'] === 'string') to = row['to'];
      if (typeof row['sid'] === 'string') sid = row['sid'];
      if (typeof row['scene'] === 'string') scene = row['scene'];
    }
    if (row['event'] === 'wake-child-start-confirmed' && typeof row['pid'] === 'number'
      && Number.isSafeInteger(row['pid']) && row['pid'] > 0) pid = row['pid'];
    if (row['event'] === 'wake-child-exit') exited = true;
  }
  if (to === '') return undefined;
  return { startedAt, pid, to, sid, scene, exited };
}

async function completionMtime(wakeLog: string, now: number, pidAlive: (pid: number) => boolean, pid: number): Promise<number | undefined> {
  if (!pidAlive(pid)) return undefined;
  let handle;
  try {
    handle = await open(wakeLog, 'r');
    const info = await handle.stat();
    // Completion evidence older than the threshold is required before reading content.
    if (info.mtimeMs > now || now - info.mtimeMs <= LINGERING_AFTER_MS) return undefined;
    const start = Math.max(0, info.size - WAKE_COMPLETION_READ_MAX_BYTES);
    const length = info.size - start;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    const lines = buffer.toString('utf8').split(/\r?\n/);
    if (start > 0) lines.shift();
    let completion = findWakeTurnCompletion(lines.join('\n'));
    if (completion === undefined && start > 0) {
      // 尾窗未命中且文件大于窗口：完成证据可能被后续输出顶出尾窗。此时 mtime 已
      // 严格早于 2 分钟（上方门控，非热文件），回退读整个文件再找一次——否则大
      // 日志的完成证据漏读会让 wake-child-lingering 漏记（契约 K5.2）。
      const whole = Buffer.alloc(info.size);
      await handle.read(whole, 0, info.size, 0);
      completion = findWakeTurnCompletion(whole.toString('utf8'));
    }
    if (completion === undefined) return undefined;
    return info.mtimeMs;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function scanLingering(
  stateRoot: string,
  now: number,
  pidAlive: (pid: number) => boolean,
): Promise<{ candidates: LingeringCandidate[]; activeKeys: Set<string> }> {
  const candidates: LingeringCandidate[] = [];
  const activeKeys = new Set<string>();
  let entries: string[];
  try {
    entries = await readdir(logsDir(stateRoot));
  } catch {
    return { candidates, activeKeys };
  }
  for (const entry of entries) {
    const matched = /^wake-lifecycle-(.+)-(\d+)\.jsonl$/.exec(entry);
    if (matched === null) continue;
    const file = join(logsDir(stateRoot), entry);
    const fallbackTs = Number(matched[2]);
    if (!Number.isFinite(fallbackTs)) continue;
    // A process younger than two minutes cannot be lingering; do not read its log.
    try {
      if (now - (await stat(file)).mtimeMs < LINGERING_AFTER_MS) continue;
    } catch {
      continue;
    }
    const facts = await readLifecycleFacts(file, fallbackTs);
    if (facts === undefined || facts.exited) continue;
    activeKeys.add(entry);
    if (facts.pid === undefined) continue;
    const wakeLog = wakeLogFile(stateRoot, facts.to, fallbackTs);
    const completedAt = await completionMtime(wakeLog, now, pidAlive, facts.pid);
    if (completedAt === undefined) continue;
    if (!wakeChildLingeringCandidate({
      completionSeen: true, pidAlive: true, sinceCompletionMs: now - completedAt,
      processAgeMs: now - facts.startedAt,
    })) continue;
    candidates.push({
      key: entry, lifecycleFile: file, wakeLog, pid: facts.pid, to: facts.to,
      sid: facts.sid, ...(facts.scene !== undefined ? { scene: facts.scene } : {}),
      startedAt: facts.startedAt, completedAt,
    });
  }
  return { candidates, activeKeys };
}

async function scanTurns(
  stateRoot: string,
  now: number,
  thresholdMinutes: number,
  pidAlive: (pid: number) => boolean,
): Promise<{ candidates: TurnCandidate[]; activeKeys: Set<string> }> {
  const candidates: TurnCandidate[] = [];
  const activeKeys = new Set<string>();
  if (thresholdMinutes === 0) return { candidates, activeKeys };
  // 1000 条登记若逐条 await 会串行阻塞看门狗数秒；并发读取后仍串行做轻量判据。
  const records = await readdir(sessionsDir(stateRoot)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  const jsonRecords = records.filter((entry) => entry.endsWith('.json'));
  const loaded: Array<{ sessionId: string; record: SessionRecord | undefined }> = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++;
      if (index >= jsonRecords.length) return;
      const entry = jsonRecords[index]!;
      const sessionId = entry.slice(0, -'.json'.length);
      loaded[index] = { sessionId, record: await readSession(stateRoot, sessionId).catch(() => undefined) };
    }
  };
  // 有界并发：避免 1000 个 readFile 同时打开触发文件描述符上限。
  await Promise.all(Array.from({ length: Math.min(32, jsonRecords.length) }, worker));
  for (const { sessionId, record } of loaded) {
    if (record === undefined || record.liveness !== 'running' || record.pid === undefined || !pidAlive(record.pid)) continue;
    const startedAt = turnStartedAt(record);
    if (startedAt === undefined) continue;
    const key = `${record.sessionId}|${startedAt}`;
    activeKeys.add(key);
    if (turnUnclosedCandidate(record, now, thresholdMinutes, true)) {
      candidates.push({ key, sessionId: record.sessionId, pid: record.pid, startedAt });
    }
  }
  return { candidates, activeKeys };
}

export interface ResidualAuditDeps {
  sampleTree?: () => Promise<ProcRow[] | null>;
  pidAlive?: (pid: number) => boolean;
}

export interface ResidualAuditResult {
  lingering: number;
  turnUnclosed: number;
}

/** Claim this state root's next residual sweep; all servers share the timestamp. */
export function claimResidualAuditSweep(stateRoot: string, now: number = Date.now()): Promise<boolean> {
  return claimWatchdogSweep(stateRoot, 'residualAuditAt', now);
}

function reconcile(state: WatchdogState, lingeringKeys: ReadonlySet<string>, turnKeys: ReadonlySet<string>): boolean {
  let dirty = false;
  for (const key of Object.keys(state.lingering ?? {})) {
    if (!lingeringKeys.has(key)) {
      delete state.lingering![key];
      dirty = true;
    }
  }
  for (const key of Object.keys(state.turns ?? {})) {
    if (!turnKeys.has(key)) {
      delete state.turns![key];
      dirty = true;
    }
  }
  return dirty;
}

function treeMbByPid(rows: ProcRow[] | null, pids: Iterable<number>, now: number): Map<number, number | null> {
  const unique = [...new Set(pids)];
  const samples = rows === null ? [] : memberTreesFromLedger(rows, unique.map((pid) => ({ member: '', rootPid: pid, lastTs: now })), now);
  const byPid = new Map(samples.map((sample) => [sample.rootPid, Math.round(sample.bytes / 1_048_576)]));
  return new Map(unique.map((pid) => [pid, byPid.get(pid) ?? null]));
}

async function lingeringStillValid(candidate: LingeringCandidate, now: number, pidAlive: (pid: number) => boolean): Promise<boolean> {
  const match = /^wake-lifecycle-(.+)-(\d+)\.jsonl$/.exec(basename(candidate.lifecycleFile));
  if (match === null) return false;
  const facts = await readLifecycleFacts(candidate.lifecycleFile, Number(match[2]));
  if (facts === undefined || facts.exited || facts.pid !== candidate.pid) return false;
  const completedAt = await completionMtime(candidate.wakeLog, now, pidAlive, candidate.pid);
  return completedAt !== undefined && wakeChildLingeringCandidate({
    completionSeen: true, pidAlive: true, sinceCompletionMs: now - completedAt,
    processAgeMs: now - facts.startedAt,
  });
}

/** One watchdog tick. Sampling happens outside locks; claiming/logging is atomic. */
export async function runResidualAuditSweep(
  stateRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
  deps: ResidualAuditDeps = {},
): Promise<ResidualAuditResult> {
  const result: ResidualAuditResult = { lingering: 0, turnUnclosed: 0 };
  const pidAlive = deps.pidAlive ?? ((pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  });
  const lingeringScan = await scanLingering(stateRoot, now, pidAlive);
  const turnScan = await scanTurns(stateRoot, now, turnUnclosedMinutesFromEnv(env), pidAlive);

  let fresh: Array<{ kind: 'lingering'; candidate: LingeringCandidate } | { kind: 'turn'; candidate: TurnCandidate }> = [];
  try {
    await withStateLock(stateRoot, async () => {
      const state = await readWatchdogState(stateRoot);
      fresh = [
        ...lingeringScan.candidates
          .filter((candidate) => state.lingering?.[candidate.key] === undefined)
          .map((candidate) => ({ kind: 'lingering' as const, candidate })),
        ...turnScan.candidates
          .filter((candidate) => state.turns?.[candidate.key] === undefined)
          .map((candidate) => ({ kind: 'turn' as const, candidate })),
      ];
      if (fresh.length === 0 && reconcile(state, lingeringScan.activeKeys, turnScan.activeKeys)) {
        await writeWatchdogState(stateRoot, state);
      }
    });
  } catch (error) {
    if (error instanceof LockBusyError) return result;
    throw error;
  }
  if (fresh.length === 0) return result;

  // Process-tree sampling is the expensive step and never runs under a file lock.
  const rows = await (deps.sampleTree ?? sampleZcodeTree)();
  const treeMb = treeMbByPid(rows, fresh.map((item) => item.candidate.pid), now);
  try {
    await withStateLock(stateRoot, async () => {
      const state = await readWatchdogState(stateRoot);
      reconcile(state, lingeringScan.activeKeys, turnScan.activeKeys);
      for (const item of fresh) {
        if (item.kind === 'lingering') {
          const candidate = item.candidate;
          if (state.lingering?.[candidate.key] !== undefined) continue;
          if (!(await lingeringStillValid(candidate, now, pidAlive))) continue;
          (state.lingering ??= {})[candidate.key] = { at: now } satisfies WatchdogResidualRecord;
          // 去重账写是 best-effort（writeWatchdogState 内部吞错、永不抛）：仅调整写入
          // 顺序挡不住「账未落盘而事件已出」的每轮重报。必须重读盘上状态确认键已
          // 持久化，确认成功才披露事件；未确认则本轮跳过（不计数），下轮重试。
          await writeWatchdogState(stateRoot, state);
          const persistedLingering = await readWatchdogState(stateRoot);
          if (persistedLingering.lingering?.[candidate.key]?.at !== now) continue;
          await logEngineEvent(stateRoot, {
            event: 'wake-child-lingering', pid: candidate.pid, treeMb: treeMb.get(candidate.pid) ?? null,
            ageMin: Math.max(0, Math.floor((now - candidate.startedAt) / 60_000)),
            to: candidate.to, sid: candidate.sid, ...(candidate.scene !== undefined ? { scene: candidate.scene } : {}),
          });
          result.lingering += 1;
        } else {
          const candidate = item.candidate;
          if (state.turns?.[candidate.key] !== undefined) continue;
          const record = await readSession(stateRoot, candidate.sessionId).catch(() => undefined);
          if (!turnUnclosedCandidate(record, now, turnUnclosedMinutesFromEnv(env), pidAlive(record?.pid ?? 0))) continue;
          if (record!.pid !== candidate.pid || turnStartedAt(record!) !== candidate.startedAt) continue;
          (state.turns ??= {})[candidate.key] = { at: now } satisfies WatchdogResidualRecord;
          // 同 lingering：持久化确认成功才披露，去重状态未落盘时不重复报告。
          await writeWatchdogState(stateRoot, state);
          const persistedTurns = await readWatchdogState(stateRoot);
          if (persistedTurns.turns?.[candidate.key]?.at !== now) continue;
          await logEngineEvent(stateRoot, {
            event: 'turn-unclosed', sid: candidate.sessionId, treeMb: treeMb.get(candidate.pid) ?? null,
            ageMin: Math.max(0, Math.floor((now - candidate.startedAt) / 60_000)),
          });
          result.turnUnclosed += 1;
        }
      }
      if (reconcile(state, lingeringScan.activeKeys, turnScan.activeKeys)) {
        await writeWatchdogState(stateRoot, state);
      }
    });
  } catch (error) {
    if (error instanceof LockBusyError) return { lingering: 0, turnUnclosed: 0 };
    throw error;
  }
  return result;
}
