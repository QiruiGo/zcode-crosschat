/**
 * v0.10.8-05: read-only residual auditing for lingering wake children and
 * unclosed turns. Events are deduplicated in watchdog-state; this module never
 * sends mail, wakes a session, or kills a process.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { memberTreesFromLedger, sampleZcodeTree, type ProcRow } from '../core/capacity.js';
import { LockBusyError } from '../core/lock.js';
import { logEngineEvent } from '../core/log.js';
import { logsDir, wakeLogFile } from '../core/paths.js';
import { listRunningSessionRecords, readSession } from '../core/registry.js';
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
  try {
    const text = await readFile(wakeLog, 'utf8');
    if (findWakeTurnCompletion(text) === undefined) return undefined;
    const info = await stat(wakeLog);
    return info.mtimeMs <= now ? info.mtimeMs : undefined;
  } catch {
    return undefined;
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
  for (const record of await listRunningSessionRecords(stateRoot)) {
    if (record.pid === undefined || !pidAlive(record.pid)) continue;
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
          await logEngineEvent(stateRoot, {
            event: 'turn-unclosed', sid: candidate.sessionId, treeMb: treeMb.get(candidate.pid) ?? null,
            ageMin: Math.max(0, Math.floor((now - candidate.startedAt) / 60_000)),
          });
          result.turnUnclosed += 1;
        }
      }
      await writeWatchdogState(stateRoot, state);
    });
  } catch (error) {
    if (error instanceof LockBusyError) return { lingering: 0, turnUnclosed: 0 };
    throw error;
  }
  return result;
}
