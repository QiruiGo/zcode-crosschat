/** Pending-user attention: capture headless replies and derive read-only pull views. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { maskTextSecrets } from './sanitize.js';
import { engineLogFile } from './paths.js';
import { approvalFilePresence } from './toolapproval.js';
import { readTeamForObservation } from './teamstate.js';
import { listPendingToolRequests } from './toolledger.js';

export const ATTENTION_TTL_MS = 72 * 60 * 60 * 1000;
export const ATTENTION_INFLIGHT_TTL_MS = 2 * 60 * 60 * 1000;
export const ATTENTION_REPLY_MAX_CHARS = 2048;
const TRUNCATE_MARKER = '…[truncated]';
const COMPACT_AFTER_LINES = 500;
const MAX_ROTATED_FILES = 3;

export interface HeadlessReply {
  id: string;
  ts: number;
  kind: 'headless-reply';
  by: string;
  turnId: string;
  scene: string;
  text: string;
}

export interface PendingUserReply {
  by: string;
  ts: number;
  turnId: string;
  text: string;
}

export interface PendingUser {
  count: number;
  blocked: string[];
  failed: string[];
  approvals: string[];
  replies: PendingUserReply[];
}

interface InflightTurn {
  spawnedAt: number;
  scene: string;
  by: string;
  teamId: string;
}

interface HookPayload {
  raw: Record<string, unknown>;
  str(keySnake: string, keyCamel: string): string | undefined;
}

function inflightDir(stateRoot: string): string {
  return join(stateRoot, 'attention', 'inflight');
}

function inflightFile(stateRoot: string, sessionId: string): string {
  return join(inflightDir(stateRoot), `${sessionId}.json`);
}

function repliesFile(stateRoot: string): string {
  // The current protocol has one fixed team per state root.
  return join(stateRoot, 'attention', 'default.jsonl');
}

function safeSessionId(sessionId: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(sessionId) && sessionId !== '.' && sessionId !== '..';
}

function auditFailure(stateRoot: string, error: unknown): void {
  try {
    mkdirSync(join(stateRoot, 'logs'), { recursive: true });
    appendFileSync(engineLogFile(stateRoot), `${JSON.stringify({
      ts: Date.now(), event: 'attention-capture-failed',
      error: error instanceof Error ? error.name : 'unknown-error',
    })}\n`);
  } catch {
    // Audit storage may be the unavailable resource; never escape the hook.
  }
}

/** Best-effort marker written only after the headless spawn succeeds. */
export function markHeadlessTurn(stateRoot: string, sessionId: string, scene: string, by: string): void {
  if (!safeSessionId(sessionId)) return;
  try {
    mkdirSync(inflightDir(stateRoot), { recursive: true });
    const marker: InflightTurn = { spawnedAt: Date.now(), scene, by, teamId: 'default' };
    writeFileSync(inflightFile(stateRoot, sessionId), `${JSON.stringify(marker)}\n`);
  } catch (error) {
    auditFailure(stateRoot, error);
  }
}

/** A user prompt takes ownership back from a stale wake marker. */
export function clearHeadlessTurnMarker(stateRoot: string, sessionId: string): void {
  if (!safeSessionId(sessionId)) return;
  try {
    unlinkSync(inflightFile(stateRoot, sessionId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') auditFailure(stateRoot, error);
  }
}

function sweepStaleInflight(stateRoot: string, now: number): Set<string> {
  const invalid = new Set<string>();
  let entries: string[];
  try {
    entries = readdirSync(inflightDir(stateRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') auditFailure(stateRoot, error);
    return invalid;
  }
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    try {
      const marker = JSON.parse(readFileSync(join(inflightDir(stateRoot), entry), 'utf8')) as Partial<InflightTurn>;
      if (typeof marker.spawnedAt === 'number' && Number.isFinite(marker.spawnedAt)
        && now - marker.spawnedAt > ATTENTION_INFLIGHT_TTL_MS) {
        unlinkSync(join(inflightDir(stateRoot), entry));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      invalid.add(entry);
      auditFailure(stateRoot, error);
      try { unlinkSync(join(inflightDir(stateRoot), entry)); } catch { /* already audited */ }
    }
  }
  return invalid;
}

export function attentionCodePointLength(text: string): number {
  return Array.from(text).length;
}

/** UTF-8-safe code-point truncation, including the disclosure marker in the cap. */
export function truncateAttentionText(text: string, maxChars = ATTENTION_REPLY_MAX_CHARS): string {
  const points = Array.from(text);
  if (points.length <= maxChars) return text;
  return points.slice(0, Math.max(0, maxChars - Array.from(TRUNCATE_MARKER).length)).join('') + TRUNCATE_MARKER;
}

export function prepareAttentionText(text: string): string {
  const cleaned = maskTextSecrets(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
  return truncateAttentionText(cleaned);
}

/** Capture once per marked turn; every failure is audited and swallowed. */
export function captureHeadlessReply(stateRoot: string, stdin: HookPayload): void {
  const sessionId = stdin.str('session_id', 'sessionId');
  if (sessionId === undefined || !safeSessionId(sessionId)) return;
  try {
    const rawTs = stdin.raw['timestamp'];
    const parsedTs = typeof rawTs === 'string'
      ? (/^-?\d+(?:\.\d+)?$/.test(rawTs.trim()) ? Number(rawTs) : Date.parse(rawTs))
      : rawTs;
    const now = typeof parsedTs === 'number' && Number.isFinite(parsedTs) ? parsedTs : Date.now();
    const invalidMarkers = sweepStaleInflight(stateRoot, now);
    const file = inflightFile(stateRoot, sessionId);
    if (invalidMarkers.has(`${sessionId}.json`) || !existsSync(file)) return;
    const marker = JSON.parse(readFileSync(file, 'utf8')) as Partial<InflightTurn>;
    if (typeof marker.spawnedAt !== 'number' || !Number.isFinite(marker.spawnedAt)) return;
    if (now < marker.spawnedAt) return;
    // Claim the turn before writing: the host's second Stop has no marker left.
    unlinkSync(file);
    const rawText = stdin.raw['last_assistant_message'];
    if (typeof rawText !== 'string') return;
    const text = prepareAttentionText(rawText);
    if (text === '') return;
    const rawTurnId = stdin.raw['turnId'] ?? stdin.raw['turn_id'];
    const reply: HeadlessReply = {
      id: randomUUID(), ts: now, kind: 'headless-reply',
      by: typeof marker.by === 'string' ? marker.by : 'unknown',
      turnId: typeof rawTurnId === 'string' ? rawTurnId : randomUUID(),
      scene: typeof marker.scene === 'string' ? marker.scene : 'unknown',
      text,
    };
    mkdirSync(join(stateRoot, 'attention'), { recursive: true });
    appendFileSync(repliesFile(stateRoot), `${JSON.stringify(reply)}\n`);
    if (readFileSync(repliesFile(stateRoot), 'utf8').split('\n').length - 1 > COMPACT_AFTER_LINES) {
      compactReplies(stateRoot);
    }
    cleanupRotatedReplies(stateRoot, now);
  } catch (error) {
    auditFailure(stateRoot, error);
  }
}

function rotatedReplyFiles(stateRoot: string): string[] {
  try {
    return readdirSync(join(stateRoot, 'attention'))
      .filter((name) => /^default\.\d+\.rot$/.test(name))
      .sort((a, b) => Number(a.slice(8, -4)) - Number(b.slice(8, -4)));
  } catch {
    return [];
  }
}

/** Rotation preserves concurrent appends, including writes through an already-open fd. */
function compactReplies(stateRoot: string): void {
  const file = repliesFile(stateRoot);
  let stamp = Date.now();
  let rotated = join(stateRoot, 'attention', `default.${stamp}.rot`);
  while (existsSync(rotated)) rotated = join(stateRoot, 'attention', `default.${++stamp}.rot`);
  renameSync(file, rotated);
}

function replyRows(file: string): HeadlessReply[] {
  const rows: HeadlessReply[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const value = JSON.parse(line) as HeadlessReply;
      if (value.kind === 'headless-reply' && Number.isFinite(value.ts)) rows.push(value);
    } catch {
      // Malformed rows remain isolated to their file.
    }
  }
  return rows;
}

function cleanupRotatedReplies(stateRoot: string, now: number): void {
  const files = rotatedReplyFiles(stateRoot);
  for (const name of files) {
    const file = join(stateRoot, 'attention', name);
    let rows: HeadlessReply[];
    try { rows = replyRows(file); } catch { continue; }
    if (rows.length > 0 && rows.every((row) => row.ts < now - ATTENTION_TTL_MS)) unlinkSync(file);
  }
  const remaining = rotatedReplyFiles(stateRoot);
  for (const name of remaining.slice(0, Math.max(0, remaining.length - MAX_ROTATED_FILES))) {
    unlinkSync(join(stateRoot, 'attention', name));
  }
}

function readReplies(stateRoot: string, now: number): PendingUserReply[] {
  const latest = new Map<string, PendingUserReply>();
  const files = [repliesFile(stateRoot), ...rotatedReplyFiles(stateRoot).map((name) => join(stateRoot, 'attention', name))];
  for (const file of files) {
    if (!existsSync(file)) continue;
    let rows: HeadlessReply[];
    try { rows = replyRows(file); } catch { continue; }
    for (const value of rows) {
      if (typeof value.by !== 'string' || typeof value.text !== 'string'
        || typeof value.turnId !== 'string' || value.ts < now - ATTENTION_TTL_MS || value.ts > now) continue;
      const previous = latest.get(value.by);
      if (previous === undefined || value.ts >= previous.ts) {
        latest.set(value.by, { by: value.by, ts: value.ts, turnId: value.turnId, text: value.text });
      }
    }
  }
  return [...latest.values()].sort((a, b) => b.ts - a.ts);
}

/** Pure observation: no repairs, audits, marker cleanup or other writes. */
export async function collectPendingUser(stateRoot: string, now: number): Promise<PendingUser> {
  const blocked: string[] = [];
  const failed: string[] = [];
  try {
    const team = await readTeamForObservation(stateRoot, 'default');
    for (const task of team?.tasks ?? []) {
      if (task.status === 'blocked' && typeof task.blockedReason === 'string' && task.blockedReason.trim() !== '') blocked.push(task.id);
      if (task.status === 'failed' && typeof task.error === 'string' && task.error.trim() !== ''
        && task.updatedAt >= now - ATTENTION_TTL_MS && task.updatedAt <= now) failed.push(task.id);
    }
  } catch {
    // Observation failures produce an empty group, never a write.
  }
  const approvals: string[] = [];
  try {
    const pending = await listPendingToolRequests(stateRoot, { quiet: true });
    for (const request of pending) {
      if (request.expiresAt <= now) continue;
      if (await approvalFilePresence(stateRoot, request.requestId) !== 'file') approvals.push(request.requestId);
    }
  } catch {
    // Missing or unreadable approval state contributes no items.
  }
  const replies = readReplies(stateRoot, now);
  return { count: blocked.length + failed.length + approvals.length + replies.length, blocked, failed, approvals, replies };
}

export function renderPendingUserLine(pending: PendingUser): string {
  if (pending.count === 0) return '候用户项 0';
  return `候用户项 ${pending.count}（阻塞 ${pending.blocked.length} / 失败 ${pending.failed.length} / 待批 ${pending.approvals.length} / 无头留言 ${pending.replies.length}）`;
}

export function renderPendingUserPointer(pending: PendingUser): string {
  return `有 ${pending.count} 条候用户项（阻塞 ${pending.blocked.length} / 失败 ${pending.failed.length} / 待批 ${pending.approvals.length} / 无头留言 ${pending.replies.length}）：先调用 xc_overview({view:"status"}) 查看 pendingUser，把需要用户决定的事转告用户。`;
}
