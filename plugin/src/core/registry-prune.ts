/**
 * v0.10.8-06: confirmed-dead session registration and witness pruning.
 *
 * The five session gates are pure and exported for negative-control tests.
 * Discovery is read-only; every candidate is re-read and re-evaluated while
 * holding the registry lock. Roster/name/task reads fail closed.
 */
import { readdir, stat, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pidAlive as processPidAlive, withRegistryLock } from './lock.js';
import { logEngineEvent } from './log.js';
import { isValidTeamId, sessionFile, sessionsDir, witnessDir, witnessFile } from './paths.js';
import { namesBoundToSession, readNames, readSession, readSessionWitness } from './registry.js';
import { lastTeamRecoveryNotice, readTeam } from './teamstate.js';
import type { NameBindings, SessionRecord, SessionWitness, TeamState } from './types.js';
import { claimWatchdogSweep, WATCHDOG_SWEEP_INTERVAL_MS } from '../engine/watchdog-sweep-claim.js';

export const DEAD_RETENTION_DAYS_DEFAULT = 7;
export const PRUNE_LIMIT_DEFAULT = 100;
export const REGISTRY_PRUNE_INTERVAL_MS = WATCHDOG_SWEEP_INTERVAL_MS;
const DAY_MS = 86_400_000;

export interface SessionPruneInput {
  sessionId: string;
  record: SessionRecord;
  fileMtimeMs?: number;
  rosterSessionIds: ReadonlySet<string>;
  nameBound: boolean;
  openTaskAssignees: ReadonlySet<string>;
  currentSessionId?: string;
  pidAlive: boolean;
  now: number;
  retentionDays: number;
}

function finiteTimestamp(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Newest of the four activity sources fixed by the approved design. */
export function latestSessionActivityTs(record: SessionRecord, fileMtimeMs?: number): number | undefined {
  const values = [record.lastEventTs, record.lastSeen, record.livenessTs, fileMtimeMs];
  const valid = values.filter(finiteTimestamp);
  return valid.length === 0 ? undefined : Math.max(...valid);
}

function olderThanRetention(ts: number | undefined, now: number, retentionDays: number): boolean {
  return finiteTimestamp(ts) && now - ts > retentionDays * DAY_MS;
}

/** Discovery-only coarse filter; correctness is guaranteed by locked revalidation. */
function mtimeOutsideRetention(mtimeMs: number, now: number, retentionDays: number): boolean {
  return now - mtimeMs > retentionDays * DAY_MS;
}

/** All five approved gates must pass; running self-report alone is not life. */
export function sessionPruneCandidate(input: SessionPruneInput): boolean {
  if (input.rosterSessionIds.has(input.sessionId)) return false;
  if (input.currentSessionId === input.sessionId) return false;
  if (input.nameBound) return false;
  if (input.record.pid !== undefined && input.pidAlive) return false;
  if (!olderThanRetention(latestSessionActivityTs(input.record, input.fileMtimeMs), input.now, input.retentionDays)) return false;
  const taskKeys = [input.sessionId, input.record.boundName, input.record.wakeTicketBound?.name];
  return !taskKeys.some((key) => key !== undefined && input.openTaskAssignees.has(key));
}

export interface OrphanWitnessPruneInput {
  sessionId: string;
  witness: SessionWitness;
  fileMtimeMs?: number;
  rosterSessionIds: ReadonlySet<string>;
  nameBound: boolean;
  openTaskAssignees: ReadonlySet<string>;
  currentSessionId?: string;
  now: number;
  retentionDays: number;
}

/** Orphans still honor roster/name/current-session exclusions and strict age. */
export function orphanWitnessPruneCandidate(input: OrphanWitnessPruneInput): boolean {
  if (input.rosterSessionIds.has(input.sessionId)) return false;
  if (input.nameBound || input.currentSessionId === input.sessionId) return false;
  if (input.openTaskAssignees.has(input.sessionId)) return false;
  const latest = [input.witness.ts, input.fileMtimeMs].filter(finiteTimestamp);
  return latest.length > 0 && olderThanRetention(Math.max(...latest), input.now, input.retentionDays);
}

export function deadRetentionDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['XC_DEAD_RETENTION_DAYS'];
  if (raw === undefined || raw.trim() === '') return DEAD_RETENTION_DAYS_DEFAULT;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : DEAD_RETENTION_DAYS_DEFAULT;
}

interface PruneContext {
  rosterSessionIds: Set<string>;
  namedSessionIds: Set<string>;
  names: NameBindings;
  openTaskAssignees: Set<string>;
}

async function loadPruneContext(stateRoot: string): Promise<PruneContext | undefined> {
  let names: NameBindings;
  try {
    names = await readNames(stateRoot);
  } catch {
    return undefined; // name references unknown: fail closed
  }
  let teamIds: string[];
  try {
    teamIds = (await readdir(join(stateRoot, 'teams'))).filter(isValidTeamId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    teamIds = [];
  }
  const rosterSessionIds = new Set<string>();
  const openTaskAssignees = new Set<string>();
  for (const teamId of teamIds) {
    let team: TeamState | undefined;
    try {
      team = await readTeam(stateRoot, teamId);
    } catch {
      return undefined;
    }
    if (team === undefined || lastTeamRecoveryNotice(stateRoot, teamId) !== undefined) return undefined;
    for (const member of team.members) {
      if (member.sessionId !== '') rosterSessionIds.add(member.sessionId);
    }
    for (const task of team.tasks) {
      if (task.assignee !== null && ['pending', 'claimed', 'in_progress', 'blocked'].includes(task.status)) {
        openTaskAssignees.add(task.assignee);
      }
    }
  }
  return {
    rosterSessionIds,
    namedSessionIds: new Set(Object.values(names).map((binding) => binding.sessionId)),
    names,
    openTaskAssignees,
  };
}

function sessionInput(
  sessionId: string,
  record: SessionRecord,
  fileMtimeMs: number | undefined,
  context: PruneContext,
  options: PruneOptions & { now: number; retentionDays: number },
): SessionPruneInput {
  return {
    sessionId, record, fileMtimeMs,
    rosterSessionIds: context.rosterSessionIds,
    nameBound: context.namedSessionIds.has(sessionId),
    // Task assignees are member keys. Resolve this session's current/historical
    // names as well as the literal sid, so an old assignment cannot be orphaned.
    openTaskAssignees: new Set(
      [sessionId, record.boundName, record.wakeTicketBound?.name, ...namesBoundToSession(context.names, sessionId)]
        .filter((key): key is string => key !== undefined && context.openTaskAssignees.has(key)),
    ),
    currentSessionId: options.currentSessionId,
    pidAlive: record.pid === undefined ? false : (options.pidAlive ?? processPidAlive)(record.pid),
    now: options.now,
    retentionDays: options.retentionDays,
  };
}

export interface PruneOptions {
  now?: number;
  retentionDays?: number;
  currentSessionId?: string;
  pidAlive?: (pid: number) => boolean;
  waitMs?: number;
  maxPerSweep?: number;
  /** Test injection: preserve the exact filesystem error object. */
  unlinkFile?: (file: string) => Promise<void>;
  /** Test injection: observe discovery listings without changing their semantics. */
  listFiles?: (directory: string) => Promise<CandidateFile[]>;
}

export interface PruneResult {
  sessions: number;
  witnesses: number;
  /** v0.10.9-01：本轮 ENOENT 之外的删除失败清单（逐项容错，不再中断整轮）。 */
  failures: Array<{ sessionId: string; kind: 'session' | 'witness'; code: string | undefined }>;
  retentionDays: number;
}

interface CandidateFile {
  sessionId: string;
  mtimeMs: number;
}

async function mtime(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return undefined;
  }
}

async function fileExists(file: string): Promise<boolean | undefined> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return undefined;
  }
}

/**
 * v0.10.9-01：单文件删除的三态结局。ENOENT 仍是「本来就没有」（absent）；
 * 其余错误不再上抛中断整轮，折成 failed（code 取法与 lock-open-conflict 审计
 * 一致：直接读 errno 的 `.code`，缺省即 undefined）。
 */
type UnlinkOutcome =
  | { status: 'deleted' }
  | { status: 'absent' }
  | { status: 'failed'; code: string | undefined };

async function unlinkIfExists(file: string, unlinkFile: (file: string) => Promise<void> = unlink): Promise<UnlinkOutcome> {
  try {
    await unlinkFile(file);
    return { status: 'deleted' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'absent' };
    return { status: 'failed', code };
  }
}

async function listCandidateFiles(directory: string): Promise<CandidateFile[]> {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const files: CandidateFile[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const sessionId = entry.slice(0, -'.json'.length);
    const mtimeMs = await mtime(join(directory, entry));
    if (mtimeMs !== undefined) files.push({ sessionId, mtimeMs });
  }
  return files.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

export function claimRegistryPruneSweep(stateRoot: string, now: number = Date.now()): Promise<boolean> {
  return claimWatchdogSweep(stateRoot, 'registryPruneAt', now);
}

/** v0.10.9-02：发现阶段的产物——候选（含样本要的 mtime）+ 见证目录实际列到的文件号集。 */
interface PruneDiscovery {
  sessionCandidates: CandidateFile[];
  orphanCandidates: CandidateFile[];
  /** witness 目录里列到的全部文件号（不论新旧）：预览用来数「同名见证实际存在」。 */
  witnessFilesPresent: Set<string>;
}

/**
 * v0.10.9-02：把 pruneDeadSessionRecords 锁外的发现阶段抽成内部函数——清理与只读
 * 预览（previewDeadSessionRecords）调用**同一段代码**，判据不会分叉。纯读：列目录、
 * 读登记/见证/名册/团队，不持锁、不写盘。
 */
async function discoverPruneCandidates(
  stateRoot: string,
  resolved: PruneOptions & { now: number; retentionDays: number },
): Promise<PruneDiscovery | undefined> {
  const discoveryContext = await loadPruneContext(stateRoot);
  if (discoveryContext === undefined) return undefined;
  const sessionCandidates: CandidateFile[] = [];
  const listedSessionFiles = await (resolved.listFiles ?? listCandidateFiles)(sessionsDir(stateRoot));
  for (const file of listedSessionFiles) {
    // 粗筛：mtime 是四个活动来源之一，仍在保留期内必然不是候选，直接不读内容。
    // 这里只减少发现开销；正确性完全由清理侧锁内完整重读与五道判据保证。
    if (!mtimeOutsideRetention(file.mtimeMs, resolved.now, resolved.retentionDays)) continue;
    const record = await readSession(stateRoot, file.sessionId).catch(() => undefined);
    if (record === undefined) continue;
    if (sessionPruneCandidate(sessionInput(file.sessionId, record, file.mtimeMs, discoveryContext, resolved))) {
      sessionCandidates.push(file);
    }
  }
  const sessionFiles = new Set(listedSessionFiles.map((file) => file.sessionId));
  const orphanCandidates: CandidateFile[] = [];
  const witnessFilesPresent = new Set<string>();
  for (const file of await (resolved.listFiles ?? listCandidateFiles)(witnessDir(stateRoot))) {
    witnessFilesPresent.add(file.sessionId);
    if (sessionFiles.has(file.sessionId)) continue;
    // 同登记发现循环：mtime 粗筛后再读见证内容；锁内复验仍完整读取并重判。
    if (!mtimeOutsideRetention(file.mtimeMs, resolved.now, resolved.retentionDays)) continue;
    const witness = await readSessionWitness(stateRoot, file.sessionId).catch(() => undefined);
    if (witness === undefined) continue;
    if (orphanWitnessPruneCandidate({
      sessionId: file.sessionId, witness, fileMtimeMs: file.mtimeMs,
      rosterSessionIds: discoveryContext.rosterSessionIds,
      nameBound: discoveryContext.namedSessionIds.has(file.sessionId),
      openTaskAssignees: discoveryContext.openTaskAssignees,
      currentSessionId: resolved.currentSessionId, now: resolved.now, retentionDays: resolved.retentionDays,
    })) orphanCandidates.push(file);
  }
  return { sessionCandidates, orphanCandidates, witnessFilesPresent };
}

/** v0.10.9-02：只读预览的样本条目——fileMtimeMs 是登记/见证文件的修改时间（活动来源之一，不是「最后活动时间」）。 */
export interface PrunePreviewSample {
  sessionId: string;
  kind: 'session' | 'witness';
  fileMtimeMs: number;
}

/** v0.10.9-02：previewDeadSessionRecords 的返回（发现阶段口径，不持锁）。 */
export interface PrunePreview {
  enabled: boolean;
  retentionDays: number;
  /** 全部可清理登记数——不受每轮 maxPerSweep 额度限制。 */
  sessions: number;
  /** 可清理登记的同名见证中实际存在的个数 + 孤儿见证数。 */
  witnesses: number;
  maxPerSweep: number;
  /** 至多 20 条，按清理的处理顺序：登记候选在前、孤儿见证在后，各按会话号排序。 */
  samples: PrunePreviewSample[];
  /**
   * 取数或判定不可用时的说明（absent = 正常预览）。两种情况会设：
   * 发现上下文读不了（fail closed，计数全零但**不是**「没有陈旧登记」）；
   * 工具面状态根不可用（enabled:false）。正常预览与「已关闭」都不设这个键。
   */
  note?: string;
}

/**
 * v0.10.9-02：按与清理完全相同的判据**只读预览**可清理量。不持锁、不写盘、不认领
 * （不写 registryPruneAt）、不写审计；实际删除前清理会在锁内逐条复验，数字可能有小出入。
 * 已关闭（retentionDays === 0）时不列目录，直接返回 enabled:false 与全零计数。
 */
export async function previewDeadSessionRecords(
  stateRoot: string,
  options: PruneOptions = {},
): Promise<PrunePreview> {
  const retentionDays = options.retentionDays ?? deadRetentionDaysFromEnv();
  const maxPerSweep = options.maxPerSweep ?? PRUNE_LIMIT_DEFAULT;
  if (retentionDays === 0) {
    return { enabled: false, retentionDays: 0, sessions: 0, witnesses: 0, maxPerSweep, samples: [] };
  }
  const now = options.now ?? Date.now();
  const currentSessionId = options.currentSessionId ?? (process.env['CLAUDE_SESSION_ID']?.trim() || undefined);
  const resolved: PruneOptions & { now: number; retentionDays: number } = { ...options, now, retentionDays, currentSessionId };
  const discovery = await discoverPruneCandidates(stateRoot, resolved);
  if (discovery === undefined) {
    // 发现上下文读不了（readNames 抛错、teams 目录读失败、team.json 读失败、恢复
    // 通知期等——不止「损坏」）→ 清理 fail closed 一字不删。预览同口径报零，但必须
    // 说清「判不了」而非「没有陈旧登记」，否则读的人会误解为零可清理。
    return {
      enabled: true,
      retentionDays,
      sessions: 0,
      witnesses: 0,
      maxPerSweep,
      samples: [],
      note: 'prune context unreadable (names or team state could not be read); eligibility cannot be judged, '
        + 'and the next sweep would delete nothing until it is fixed',
    };
  }
  const sessionCandidates = discovery.sessionCandidates;
  const orphanCandidates = discovery.orphanCandidates;
  const witnesses = sessionCandidates.filter((file) => discovery.witnessFilesPresent.has(file.sessionId)).length
    + orphanCandidates.length;
  return {
    enabled: true,
    retentionDays,
    sessions: sessionCandidates.length,
    witnesses,
    maxPerSweep,
    samples: [
      ...sessionCandidates.map((file) => ({ sessionId: file.sessionId, kind: 'session' as const, fileMtimeMs: file.mtimeMs })),
      ...orphanCandidates.map((file) => ({ sessionId: file.sessionId, kind: 'witness' as const, fileMtimeMs: file.mtimeMs })),
    ].slice(0, 20),
  };
}

/**
 * Prune at most maxPerSweep files. The registry lock is the cross-process
 * claim: the second server observes absent files and emits no second audit.
 */
export async function pruneDeadSessionRecords(
  stateRoot: string,
  options: PruneOptions = {},
): Promise<PruneResult> {
  const retentionDays = options.retentionDays ?? deadRetentionDaysFromEnv();
  const result: PruneResult = { sessions: 0, witnesses: 0, failures: [], retentionDays };
  if (retentionDays === 0) return result;
  const now = options.now ?? Date.now();
  const maxPerSweep = options.maxPerSweep ?? PRUNE_LIMIT_DEFAULT;
  const currentSessionId = options.currentSessionId ?? (process.env['CLAUDE_SESSION_ID']?.trim() || undefined);
  const resolved: PruneOptions & { now: number; retentionDays: number } = { ...options, now, retentionDays, currentSessionId };

  // v0.10.9-02：发现阶段与只读预览共用同一段代码（discoverPruneCandidates）。
  const discovery = await discoverPruneCandidates(stateRoot, resolved);
  if (discovery === undefined) return result;
  const sessionCandidates = discovery.sessionCandidates.map((file) => file.sessionId);
  const orphanCandidates = discovery.orphanCandidates.map((file) => file.sessionId);

  await withRegistryLock(stateRoot, async () => {
    const auditCompletedDeletions = async (): Promise<void> => {
      if (result.sessions > 0 || result.witnesses > 0) {
        await logEngineEvent(stateRoot, {
          event: 'registry-prune', sessions: result.sessions, witnesses: result.witnesses, retentionDays,
        });
      }
    };
    // v0.10.9-01：有失败即写一条（零删除也写——否则失败轮毫无痕迹）；failed 是真实
    // 失败数，errors 是最多 5 条样本，file 用相对状态根的正斜杠路径（不落绝对路径）。
    // 无需额外限流：5 分钟认领窗口已保证每个状态根至多 5 分钟一条。
    const auditPruneErrors = async (): Promise<void> => {
      if (result.failures.length === 0) return;
      await logEngineEvent(stateRoot, {
        event: 'registry-prune-errors',
        failed: result.failures.length,
        errors: result.failures.slice(0, 5).map((failure) => ({
          file: relative(stateRoot, failure.kind === 'session'
            ? sessionFile(stateRoot, failure.sessionId)
            : witnessFile(stateRoot, failure.sessionId)).split('\\').join('/'),
          code: failure.code,
        })),
        retentionDays,
      });
    };
    try {
      const context = await loadPruneContext(stateRoot);
      if (context === undefined) return;
      for (const sessionId of sessionCandidates) {
        if (result.sessions + result.witnesses >= maxPerSweep) break;
        const record = await readSession(stateRoot, sessionId).catch(() => undefined);
        if (record === undefined) continue;
        const sessionMtime = await mtime(sessionFile(stateRoot, sessionId));
        if (!sessionPruneCandidate(sessionInput(sessionId, record, sessionMtime, context, resolved))) continue;
        // 派单新增任务与登记删除共用 registry 锁（锁序 registry → team），
        // 因此复验后到实际 unlink 之间不会插入新派单；仍保守地限制本次见证删除。
        // v0.10.9-01：单文件删除失败不再中断整轮——记入 failures 继续下一个；
        // 失败不占每轮额度（额度只数真删掉的），登记未删则同名见证这一轮不碰。
        const sessionOutcome = await unlinkIfExists(sessionFile(stateRoot, sessionId), options.unlinkFile);
        if (sessionOutcome.status === 'failed') {
          result.failures.push({ sessionId, kind: 'session', code: sessionOutcome.code });
          continue;
        }
        if (sessionOutcome.status === 'absent') continue;
        result.sessions += 1;
        if (result.sessions + result.witnesses >= maxPerSweep) continue;
        const witnessOutcome = await unlinkIfExists(witnessFile(stateRoot, sessionId), options.unlinkFile);
        if (witnessOutcome.status === 'deleted') result.witnesses += 1;
        else if (witnessOutcome.status === 'failed') result.failures.push({ sessionId, kind: 'witness', code: witnessOutcome.code });
      }
      for (const sessionId of orphanCandidates) {
        if (result.sessions + result.witnesses >= maxPerSweep) break;
        if (await fileExists(sessionFile(stateRoot, sessionId)) !== false) continue;
        const witness = await readSessionWitness(stateRoot, sessionId).catch(() => undefined);
        if (witness === undefined) continue;
        const witnessMtime = await mtime(witnessFile(stateRoot, sessionId));
        if (!orphanWitnessPruneCandidate({
          sessionId, witness, fileMtimeMs: witnessMtime,
          rosterSessionIds: context.rosterSessionIds,
          nameBound: context.namedSessionIds.has(sessionId),
          openTaskAssignees: context.openTaskAssignees,
          currentSessionId, now, retentionDays,
        })) continue;
        const outcome = await unlinkIfExists(witnessFile(stateRoot, sessionId), options.unlinkFile);
        if (outcome.status === 'deleted') result.witnesses += 1;
        else if (outcome.status === 'failed') result.failures.push({ sessionId, kind: 'witness', code: outcome.code });
      }
    } catch (error) {
      // Preserve the original failure, but never lose the count already deleted.
      await auditCompletedDeletions().catch(() => undefined);
      await auditPruneErrors().catch(() => undefined);
      throw error;
    }
    await auditCompletedDeletions();
    await auditPruneErrors();
  }, { waitMs: options.waitMs ?? 2_000 });
  return result;
}
