/**
 * W5 msg-core: the cross-session message store.
 *
 * Three zones (DESIGN-V0.3.md §7.1):
 *
 * | file | role | writer | reader |
 * |---|---|---|---|
 * | `inbox/<sid>.jsonl` | transport level (degradation path, pre-gate) | sender (peer absent) | receiving MCP server |
 * | `queue/<sid>.jsonl` | delivery level (post-gate, model visible) | receiving MCP server | the three consumption faces |
 * | `held/<sid>/<msgId>.json` | hold quarantine | receiving MCP server | `xc_peer_review` |
 *
 * Drain protocol = locked read + atomic leftover replacement:
 * 1. read the formal file while holding the per-file lock;
 * 2. parse and select consumed items; the trailing half line stays at EOF;
 * 3. atomically replace the formal file with leftovers, or remove it when empty.
 * A crash before replacement leaves the original queue intact; a crash after
 * replacement leaves a consistent queue. Tool faces consume in one lock; the
 * hook face first persists selected lines to a `.pending-*` file, then replaces
 * the queue, and removes confirmed pending ids only after output succeeds.
 * Legacy `<file>.drain-*` swap files are merged by msgId under the same lock
 * before any read/drain, then removed only after the merged file is committed.
 *
 * Admission gates (DESIGN-V0.3 §6.5, four gates; CC gate vocabulary @2954304
 * and the admission gate `D()` @34186804):
 * | gate | v0.3 default |
 * |---|---|
 * | per-sender token bucket | 30 messages / 10 s |
 * | msgId de-duplication | last 256 msgIds on the receiving side |
 * | relay-depth guard | depth > 2 is dropped (zcode's stricter face) |
 * | in-flight queue cap | 1024 (v0.5.2 起；此前 64，可配 `XC_PEER_MAX_QUEUE_DEPTH`) |
 *
 * NOTE on the relay-depth gate and `selfSent`: CC's `k()` lets a self-sent
 * message through as the FIRST branch (`if(e?.selfSent) return {policy:"accept"}`
 * @34185568), so `selfSent` is NOT subject to the relay-depth gate (the
 * previous zcode design wrongly dropped it — DESIGN-V0.3 §6.5).
 *
 * @module core/peermsg
 */
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve, basename } from 'node:path';
import { writeFileAtomic, stripLeadingBom } from './atomic.js';
import { appendJsonl } from './jsonl.js';
import { withFileLock, pidAlive } from './lock.js';
import type { MessageRef } from './types.js';
// v0.6（C1，M3）：urgent-first 呈现序的唯一实现在 core/mailbox.ts（peermsg 与
// hooks/shared、peer-drain 共用同一函数，规则不分叉）。
import { urgentFirst } from './mailbox.js';
import { logPeerEvent } from './peerregistry.js';
import {
  canonicalSocketDigest,
  peerHeldDir,
  peerHeldFile,
  peerInboxFile,
  peerQueueFile,
} from './peerdir.js';

export { renderPeerReceipt, renderPeerEnvelope, parsePeerEnvelope } from './peerenvelope.js';
export type { PeerEnvelopeAttrs, PeerReceiptState } from './peerenvelope.js';

// ---------------------------------------------------------------------------
// 记录结构
// ---------------------------------------------------------------------------

/** One queued peer message (DESIGN-V0.3 §7.2; CC's flattened @36100801 entry). */
export interface PeerQueueItem {
  /** Idempotency key (de-duplication gate). */
  msgId: string;
  /** Sender peer name. */
  from: string;
  /** Sender session id. */
  fromSessionId?: string;
  /** Sender display name (CJK allowed; never used for addressing). */
  fromName?: string;
  /** Sender's asserted permission class. */
  fromMode?: 'bypass' | 'prompting';
  /** Relay chain (loop guard). */
  hopChain: string[];
  /** Free text — the only message body shape in this domain. */
  text: string;
  /** Optional summary (mirrors the SendMessage argument shape @34233387). */
  summary?: string;
  /** Timestamp. */
  ts: number;
  /** How the message arrived. */
  via: 'pipe' | 'file';
  /** v0.5（R-11）：作者身份标记（wire 帧 origin；absent = agent）。 */
  origin?: 'user' | 'agent';
  /** v0.5（R-11）：最初作者会话。 */
  originSessionId?: string;
  /**
   * v0.6（C1，DESIGN-V0.6.md §3.1 数据面）：urgent 消息在一切读取面排最前
   * （urgentFirst 排序键，peer 轴；core/mailbox.ts 同款规则）。absent=false。
   *
   * 载体边界（E1 §1.1 / DESIGN §2.2 行 5：transport/frames.ts 白名单冻结）：
   * 管道 MsgFrame 不携带 urgent（封闭字段集不动，避免混合版本端点整帧拒收）；
   * 发送侧构造的队列项（xc_relay 文件退化 fallbackItem）与暂存晋升
   * （heldItemToQueueItem 透传）原样携带本字段。isPeerQueueItem 不校验本键——
   * 旧队列行无此键照常解析（宽容读取）。
   */
  urgent?: boolean;
  /**
   * v0.9.1（G-10）：随消息传递的文件引用（可选；PROTOCOL §15.1）。
   *
   * 载体边界（同 urgent 的既有纪律）：**管道 MsgFrame 白名单冻结**（transport/frames.ts
   * 封闭字段集，混合版本端点对未知字段整帧拒收），因此 pipe 路径不携带本键——只有
   * 发送侧构造的文件退化队列项（xc_relay fallbackItem）与 held 晋升路径原样携带。
   * 发送侧在 via=pipe 时于 payload 如实披露「refs 未随管道帧传递」。
   * isPeerQueueItem 不校验本键——旧队列行无此键照常解析（宽容读取）。
   */
  refs?: MessageRef[];
  // v0.6（DESIGN-V0.6.md §2.2 行 3）：`forged` 可疑信封标记已随对抗检测砍除；
  // 存量队列/held 行里的 forged 字段经 isPeerQueueItem 宽容读取（多余键不拒）。
}

// ---------------------------------------------------------------------------
// 限额常量（§6.5）
// ---------------------------------------------------------------------------

/** Per-sender token bucket: messages per window. */
export const PEER_RATE_LIMIT = 30;
/** Token bucket window. */
export const PEER_RATE_WINDOW_MS = 10_000;
/** De-duplication window size (recently accepted msgIds). */
export const PEER_DEDUP_LIMIT = 256;
/**
 * In-flight queue cap per session.
 *
 * v0.5.2（SCALE-2 修复）：默认 64 → **1024**。红队二番战实测（10 发送方 ×10 条、
 * 不 drain）队列在第 64/65 条起以 `queue-full` 永久丢弃，而队内邮箱同规模
 * （1,000 条）全部入队——peer 轴这道闸既未文档化又与队内行为不一致。
 * 提高默认值后 fan-in 突发（红队 300 条扇入）不再丢消息；上限本身保留
 * （无界队列 = 接收方磁盘无界增长），且改为可配（`XC_PEER_MAX_QUEUE_DEPTH`）。
 */
export const PEER_MAX_QUEUE_DEPTH = 1024;

/**
 * 入站队列深度上限（可配：env `XC_PEER_MAX_QUEUE_DEPTH`）。
 * 口径与 `XC_INJECT_*` 一致：未设 / 空串 / 非正 / 非安全整数 = 未设 → 内置默认。
 */
export function peerMaxQueueDepthFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env['XC_PEER_MAX_QUEUE_DEPTH'];
  if (raw === undefined || raw.trim() === '') return PEER_MAX_QUEUE_DEPTH;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : PEER_MAX_QUEUE_DEPTH;
}
/** Relay depth above which a message is dropped. */
export const PEER_MAX_HOP_DEPTH = 2;
/** Hold quarantine capacity (CC `Q` = 100, @34182692). */
export const PEER_HOLD_CAPACITY = 100;
/** Default hold TTL (12 h — zcode's own value, CC's is unmeasured, SPEC R-21). */
export const PEER_HOLD_TTL_MS = 12 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

/** Single-file drain/append lock wait limit. */
const PEERMSG_LOCK_WAIT_MS = 5_000;

/** A fresh pending record is not recovered while its owner may still be alive. */
export const PEER_PENDING_GRACE_MS = 120_000;

/**
 * v0.10.7：peermsg 跨进程锁的集中锁根目录名——建在 peer 根的**父目录**下。
 * 同一父目录下的所有 peer 根共用这一个锁目录（锁名按数据文件路径摘要区分，
 * 不同 peer 根不会串锁）；peer 根保持纯数据目录，锁文件不再混进真实 peer 注册表。
 */
const PEERMSG_LOCK_ROOT_DIR_NAME = 'zcode-crosschat-peermsg';

/** 旁置锁根可用性缓存（peer 根 → 是否创建成功；失败后不再每次取锁都做系统调用）。 */
const peerMsgLockRootOk = new Map<string, boolean>();

/**
 * v0.10.7：peermsg 锁的 stateRoot。
 *
 * 首选 peer 根父目录下的 `zcode-crosschat-peermsg`（父目录不可写——mkdirSync 抛
 * EACCES/EPERM/EROFS——时退回原位置：peer 根自身，锁落在 `<peer根>/locks/`，
 * 与 v0.10.6 行为完全一致）；结论按 peer 根缓存。锁目录本身的创建/复用仍由
 * core/lock.ts 的 acquireFileLock 负责（locks/ 子目录），本函数只决定锁根在哪。
 */
function peerMsgLockStateRoot(peerRoot: string): string {
  const fallback = peerRoot;
  const external = join(dirname(peerRoot), PEERMSG_LOCK_ROOT_DIR_NAME);
  const cached = peerMsgLockRootOk.get(peerRoot);
  if (cached !== undefined) return cached ? external : fallback;
  try {
    const locks = join(external, 'locks');
    mkdirSync(locks, { recursive: true });
    // 根目录已存在不代表可写：继续创建/打开/删除一个探测锁文件，覆盖后续 mkdir
    // locks 与实际 open 的权限失败（父目录只读、ACL 拒绝、只读文件系统）。
    const probe = join(locks, `.probe-${randomUUID()}.lock`);
    const fd = openSync(probe, 'wx');
    closeSync(fd);
    unlinkSync(probe);
    peerMsgLockRootOk.set(peerRoot, true);
    return external;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'EROFS') throw error;
    peerMsgLockRootOk.set(peerRoot, false);
    return fallback;
  }
}

/**
 * 同一数据文件的锁身份：锁根（v0.10.7 起 = peer 根父目录下的
 * `zcode-crosschat-peermsg`，不可写时退回 peer 根）+ 规范化路径摘要。
 * resolve 消去拼写差异；Windows 再统一大小写与斜杠，确保跨进程落到同一锁文件。
 */
function peerMsgFileLock(file: string): { stateRoot: string; name: string } {
  const resolved = resolve(file);
  return {
    stateRoot: peerMsgLockStateRoot(dirname(dirname(resolved))),
    name: `peermsg-${canonicalSocketDigest(resolved).slice(0, 16)}`,
  };
}

/** Append one item to the transport-level inbox (degradation path). */
export async function appendPeerInbox(root: string, sessionId: string, item: PeerQueueItem): Promise<void> {
  await appendPeerQueueFile(peerInboxFile(root, sessionId), item);
}

/** Append one pre-encoded inbox line under the same lock used by cleanup. */
export async function appendPeerInboxLine(file: string, line: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const { stateRoot, name } = peerMsgFileLock(file);
  await withFileLock(stateRoot, name, () => appendJsonl(file, [line]), {
    waitMs: PEERMSG_LOCK_WAIT_MS,
  });
}

/** Append one item to the delivery-level queue (post-gate, model visible). */
export async function appendPeerQueue(root: string, sessionId: string, item: PeerQueueItem): Promise<void> {
  await appendPeerQueueFile(peerQueueFile(root, sessionId), item);
}

async function appendPeerQueueFile(file: string, item: PeerQueueItem): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const { stateRoot, name } = peerMsgFileLock(file);
  // 追加的尾部探测与写入也必须和排空互斥，不能落在换出文件或覆盖回写结果上。
  await withFileLock(stateRoot, name, () => appendJsonl(file, [JSON.stringify(item)]), {
    waitMs: PEERMSG_LOCK_WAIT_MS,
  });
}

// ---------------------------------------------------------------------------
// 排空（锁内读取 + 原子余项替换）
// ---------------------------------------------------------------------------

/** Outcome of one drain. */
export interface PeerDrainResult {
  /** Consumed items (already valid). */
  items: PeerQueueItem[];
  /** Number of malformed lines that were skipped. */
  malformed: number;
}

/** Whether a value looks like a queue item. */
export function isPeerQueueItem(value: unknown): value is PeerQueueItem {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item['msgId'] === 'string'
    && typeof item['from'] === 'string'
    && typeof item['text'] === 'string'
    && typeof item['ts'] === 'number'
    && (item['via'] === 'pipe' || item['via'] === 'file')
    && Array.isArray(item['hopChain']);
}

interface PeerPendingOwner {
  pid: number;
  startedAt: number;
  committed?: boolean;
}

function pendingOwnerFile(pendingFile: string): string {
  return `${pendingFile}.owner.json`;
}

async function peerMsgIds(file: string): Promise<Set<string>> {
  const ids = new Set<string>();
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ids;
    throw error;
  }
  for (const line of raw.split('\n')) {
    try {
      const parsed: unknown = JSON.parse(stripLeadingBom(line));
      if (isPeerQueueItem(parsed)) ids.add(parsed.msgId);
    } catch {
      // Ignore damaged lines; valid ids still describe the atomic commit.
    }
  }
  return ids;
}

/**
 * Decide whether a pending batch is still owned, safely recoverable, or proof
 * of a crash before the formal queue commit. The queue commit is atomic under
 * this same lock: if every pending id is still queued, that commit did not
 * happen, so the duplicate pending copy has no value.
 */
async function pendingRecoveryAction(
  pendingFile: string,
  queueFile: string,
): Promise<'keep' | 'recover' | 'discard'> {
  let owner: Partial<PeerPendingOwner>;
  try {
    owner = JSON.parse(readFileSync(pendingOwnerFile(pendingFile), 'utf8')) as Partial<PeerPendingOwner>;
  } catch {
    // Legacy or partially-written pending records have no live-owner proof.
    return 'recover';
  }
  if (typeof owner.pid !== 'number' || typeof owner.startedAt !== 'number') return 'recover';
  const liveOwner = Date.now() - owner.startedAt <= PEER_PENDING_GRACE_MS && pidAlive(owner.pid);
  if (owner.committed === true) return liveOwner ? 'keep' : 'recover';
  let pendingIds: Set<string>;
  let queueIds: Set<string>;
  try {
    pendingIds = await peerMsgIds(pendingFile);
    queueIds = await peerMsgIds(queueFile);
  } catch {
    return 'recover';
  }
  // We hold the queue lock, so a live owner cannot be between pending write
  // and queue commit here. Still-queued ids therefore prove no commit happened.
  if (pendingIds.size === 0 || [...pendingIds].every((id) => queueIds.has(id))) return 'discard';
  return liveOwner ? 'keep' : 'recover';
}

async function discardUncommittedPeerPending(pendingFile: string): Promise<void> {
  await rm(pendingFile, { force: true }).catch(() => undefined);
  await rm(pendingOwnerFile(pendingFile), { force: true }).catch(() => undefined);
  await rm(`${pendingFile}.merged`, { force: true }).catch(() => undefined);
  await rm(`${pendingFile}.delete-audited`, { force: true }).catch(() => undefined);
}

/** Tool faces drop provably uncommitted pending copies before consuming queue evidence. */
async function discardUncommittedPeerPendingLocked(queueFile: string): Promise<void> {
  const dir = dirname(queueFile);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const prefix = `${basename(queueFile)}.pending-`;
  for (const name of entries.filter((entry) => entry.startsWith(prefix) && entry.endsWith('.jsonl')).sort()) {
    const pendingFile = join(dir, name);
    if (await pendingRecoveryAction(pendingFile, queueFile) === 'discard') {
      await discardUncommittedPeerPending(pendingFile);
    }
  }
}

/** Best-effort cleanup of crash leftovers; active atomic writes are far younger. */
function sweepPeerMsgTempFilesLocked(file: string, entries: readonly string[]): void {
  const dir = dirname(file);
  const prefix = basename(file);
  for (const name of entries) {
    const temp = name.startsWith(prefix) && name.endsWith('.tmp');
    const orphanMarker = (name.includes('.drain-') || name.includes('.pending-'))
      && (name.endsWith('.merged') || name.endsWith('.delete-audited'))
      && !existsSync(join(dir, name.replace(/\.(merged|delete-audited)$/, '')));
    if (!temp && !orphanMarker) continue;
    try {
      if (Date.now() - statSync(join(dir, name)).mtimeMs <= PEER_PENDING_GRACE_MS) continue;
      unlinkSync(join(dir, name));
    } catch {
      // Temp cleanup is best-effort and never blocks message recovery.
    }
  }
}

/** Merge legacy rename-swap leftovers by msgId and commit before deleting them. */
async function recoverPeerSwapFilesLocked(file: string, kind: 'drain' | 'pending'): Promise<void> {
  const dir = dirname(file);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const prefix = `${basename(file)}.${kind}-`;
  sweepPeerMsgTempFilesLocked(file, entries);
  const allSwaps = entries.filter((name) => name.startsWith(prefix)
    && !name.endsWith('.merged') && !name.endsWith('.delete-audited')
    && (kind !== 'pending' || name.endsWith('.jsonl'))).sort().map((name) => join(dir, name));
  const swaps: string[] = [];
  for (const swap of allSwaps) {
    if (kind !== 'pending') {
      swaps.push(swap);
      continue;
    }
    const action = await pendingRecoveryAction(swap, file);
    if (action === 'discard') await discardUncommittedPeerPending(swap);
    else if (action === 'recover') swaps.push(swap);
  }
  if (swaps.length === 0) return;
  const unmerged = swaps.filter((swap) => !existsSync(`${swap}.merged`));
  if (unmerged.length === 0) {
    await removeMergedPeerSwaps(dirname(dirname(file)), swaps, kind);
    return;
  }

  const raws: string[] = [];
  try {
    raws.push(await readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const swap of unmerged) raws.push(await readFile(swap, 'utf8'));

  const seen = new Set<string>();
  const lines: string[] = [];
  const fragments: string[] = [];
  for (const raw of raws) {
    const lastNewline = raw.lastIndexOf('\n');
    const complete = lastNewline >= 0 ? raw.slice(0, lastNewline) : '';
    const fragment = lastNewline >= 0 ? raw.slice(lastNewline + 1) : raw;
    for (const line of complete.split('\n')) {
      if (stripLeadingBom(line).trim() === '') continue;
      try {
        const parsed = JSON.parse(stripLeadingBom(line)) as { msgId?: unknown };
        if (isPeerQueueItem(parsed)) {
          if (seen.has(parsed.msgId)) continue;
          seen.add(parsed.msgId);
        }
      } catch {
        // Preserve malformed complete lines; they are not valid message ids.
      }
      lines.push(line);
    }
    if (fragment !== '') fragments.push(fragment);
  }
  // Normally only one half line exists. Keep the first at EOF; preserve any
  // additional fragments as separate malformed lines rather than merging them.
  const trailing = fragments.shift() ?? '';
  lines.push(...fragments);
  const next = lines.length > 0 ? `${lines.join('\n')}\n${trailing}` : trailing;
  if (next === '') await rm(file, { force: true });
  else await writeFileAtomic(file, next);
  for (const swap of unmerged) {
    await writeFileAtomic(`${swap}.merged`, 'merged\n');
  }
  await removeMergedPeerSwaps(dirname(dirname(file)), swaps, kind);
}

/** Delete already-merged swap files best-effort; failures stay for the next round. */
async function removeMergedPeerSwaps(root: string, swaps: readonly string[], kind: 'drain' | 'pending'): Promise<void> {
  for (const swap of swaps) {
    try {
      await rm(swap, { force: true });
      await rm(`${swap}.merged`, { force: true });
      await rm(`${swap}.delete-audited`, { force: true });
      await rm(pendingOwnerFile(swap), { force: true }).catch(() => undefined);
    } catch {
      const auditMarker = `${swap}.delete-audited`;
      if (!existsSync(auditMarker)) {
        await logPeerEvent(root, { event: "peer-swap-delete-error", kind, file: swap });
        await writeFileAtomic(auditMarker, 'audited\n').catch(() => undefined);
      }
    }
  }
}

/**
 * Drain one JSONL peer file by atomically replacing its leftovers.
 * @param file the inbox/queue file
 * @param limit maximum number of items to return; the rest stay in the file
 */
export async function drainPeerFile(file: string, limit?: number): Promise<PeerDrainResult> {
  const { stateRoot, name } = peerMsgFileLock(file);
  // Recovery, selection and leftover replacement share the appender lock.
  const result = await withFileLock(stateRoot, name, () => drainPeerFileLocked(file, limit), {
    waitMs: PEERMSG_LOCK_WAIT_MS,
  });
  return { items: result.items, malformed: result.malformed };
}

async function drainPeerFileLocked(
  file: string,
  limit?: number,
  select?: (candidates: PeerQueueItem[]) => ReadonlySet<string>,
  mode: 'consume' | 'pending' = 'consume',
): Promise<PeerDrainResult & { selection?: ReadonlySet<string>; remaining?: number; pendingFile?: string }> {
  await recoverPeerSwapFilesLocked(file, 'drain');
  if (mode === 'consume') await discardUncommittedPeerPendingLocked(file);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { items: [], malformed: 0 };
    throw error;
  }

  const lastNewline = raw.lastIndexOf('\n');
  const head = lastNewline >= 0 ? raw.slice(0, lastNewline) : '';
  const fragment = lastNewline >= 0 ? raw.slice(lastNewline + 1) : raw;
  const lines = head.split('\n').filter((line) => stripLeadingBom(line).trim() !== '');

  const items: PeerQueueItem[] = [];
  let malformed = 0;
  const validLines: { line: string; item: PeerQueueItem }[] = [];
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripLeadingBom(line));
    } catch {
      malformed += 1;
      continue;
    }
    if (!isPeerQueueItem(parsed)) {
      malformed += 1;
      continue;
    }
    validLines.push({ line, item: parsed });
  }

  // urgent-first ordering is shared by all drain/read faces; unselected items
  // retain their existing order when written back.
  const lineByItem = new Map(validLines.map((entry) => [entry.item, entry.line]));
  const ordered = urgentFirst(validLines.map((entry) => entry.item))
    .map((item) => ({ line: lineByItem.get(item)!, item }));
  const candidates = limit === undefined ? ordered : ordered.slice(0, Math.min(limit, ordered.length));
  const selection = select?.(candidates.map((entry) => entry.item));
  const selectedIds = selection === undefined ? undefined : new Set(selection);
  const consumed = selectedIds === undefined
    ? candidates
    : candidates.filter((entry) => selectedIds.has(entry.item.msgId));
  for (const entry of consumed) items.push(entry.item);
  const consumedSet = new Set(consumed.map((entry) => entry.item));
  const leftoverLines = ordered.filter((entry) => !consumedSet.has(entry.item)).map((entry) => entry.line);
  const next = leftoverLines.length > 0 ? `${leftoverLines.join('\n')}\n${fragment}` : fragment;
  let pendingFile: string | undefined;
  let pendingOwner: string | undefined;
  let pendingOwnerRecord: PeerPendingOwner | undefined;
  if (mode === 'pending' && consumed.length > 0) {
    pendingFile = `${file}.pending-${Date.now()}-${randomUUID().slice(0, 8)}.jsonl`;
    pendingOwner = pendingOwnerFile(pendingFile);
    pendingOwnerRecord = {
      pid: process.pid,
      startedAt: Math.round(Date.now() - process.uptime() * 1000),
      committed: false,
    };
    await writeFileAtomic(pendingOwner, `${JSON.stringify(pendingOwnerRecord)}\n`);
    try {
      await writeFileAtomic(pendingFile, `${consumed.map((entry) => entry.line).join('\n')}\n`);
    } catch (error) {
      await rm(pendingOwner, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  try {
    if (next === '') await rm(file, { force: true });
    else await writeFileAtomic(file, next);
  } catch (error) {
    if (pendingFile !== undefined) await rm(pendingFile, { force: true }).catch(() => undefined);
    if (pendingOwner !== undefined) await rm(pendingOwner, { force: true }).catch(() => undefined);
    throw error;
  }
  if (pendingOwner !== undefined && pendingOwnerRecord !== undefined) {
    // If this marker write is interrupted, recovery infers the committed state
    // from the selected ids having left the formal queue atomically.
    await writeFileAtomic(pendingOwner, `${JSON.stringify({ ...pendingOwnerRecord, committed: true })}\n`)
      .catch(() => undefined);
  }
  return { items, malformed, selection, remaining: ordered.length - consumed.length, pendingFile };
}

/**
 * Select and drain under one peer-file lock. The callback runs after parsing and
 * urgent-first ordering, before any consumed line is removed; unselected items
 * are written back in their existing order.
 */
export async function drainPeerQueueSelected(
  root: string,
  sessionId: string,
  limit: number,
  select: (candidates: PeerQueueItem[]) => ReadonlySet<string>,
): Promise<PeerDrainResult & { selection: ReadonlySet<string>; remaining: number }> {
  const file = peerQueueFile(root, sessionId);
  const { stateRoot, name } = peerMsgFileLock(file);
  const selected = await withFileLock(stateRoot, name, () => drainPeerFileLocked(file, limit, select), {
    waitMs: PEERMSG_LOCK_WAIT_MS,
  });
  await recordConsumedInboxIds(root, sessionId, selected.items);
  return { ...selected, selection: selected.selection ?? new Set<string>(), remaining: selected.remaining ?? 0 };
}

/** Hook-only: recover prior pending output, then durably stage this selection. */
export async function preparePeerQueuePending(
  root: string,
  sessionId: string,
  limit: number,
  select: (candidates: PeerQueueItem[]) => ReadonlySet<string>,
): Promise<PeerDrainResult & { selection: ReadonlySet<string>; remaining: number; pendingFile?: string }> {
  const file = peerQueueFile(root, sessionId);
  const { stateRoot, name } = peerMsgFileLock(file);
  return withFileLock(stateRoot, name, async () => {
    await recoverPeerSwapFilesLocked(file, 'drain');
    await recoverPeerSwapFilesLocked(file, 'pending');
    const result = await drainPeerFileLocked(file, limit, select, 'pending');
    return { ...result, selection: result.selection ?? new Set<string>(), remaining: result.remaining ?? 0 };
  }, { waitMs: PEERMSG_LOCK_WAIT_MS });
}

/** Confirm a hook output by deleting its durable pending file. */
export async function confirmPeerQueuePending(
  root: string,
  sessionId: string,
  pendingFile: string,
  msgIds: ReadonlySet<string>,
): Promise<void> {
  const file = peerQueueFile(root, sessionId);
  if (dirname(pendingFile) !== dirname(file) || !basename(pendingFile).startsWith(`${basename(file)}.pending-`)) {
    throw new Error('invalid peer pending file');
  }
  const { stateRoot, name } = peerMsgFileLock(file);
  await withFileLock(stateRoot, name, async () => {
    let raw: string;
    try {
      raw = await readFile(pendingFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const kept = raw.split('\n').filter((line) => {
      if (line === '') return false;
      try {
        const parsed = JSON.parse(stripLeadingBom(line)) as { msgId?: unknown };
        return typeof parsed.msgId !== 'string' || !msgIds.has(parsed.msgId);
      } catch {
        return true;
      }
    });
    if (kept.length === 0) {
      await rm(pendingFile, { force: true });
      await rm(pendingOwnerFile(pendingFile), { force: true }).catch(() => undefined);
    } else await writeFileAtomic(pendingFile, `${kept.join('\n')}\n`);
  }, { waitMs: PEERMSG_LOCK_WAIT_MS });
}

/** Best-effort ids already staged by a hook, used to keep inbox recovery one-shot. */
export async function peerPendingMessageIds(root: string, sessionId: string): Promise<Set<string>> {
  const file = peerQueueFile(root, sessionId);
  const ids = new Set<string>();
  try {
    const entries = await readdir(dirname(file));
    for (const name of entries.filter((entry) => entry.startsWith(`${basename(file)}.pending-`) && entry.endsWith('.jsonl'))) {
      try {
        const raw = await readFile(join(dirname(file), name), 'utf8');
        for (const line of raw.split('\n')) {
          try {
            const parsed = JSON.parse(stripLeadingBom(line)) as { msgId?: unknown };
            if (typeof parsed.msgId === 'string') ids.add(parsed.msgId);
          } catch {
            // Ignore incomplete pending lines; the file itself remains authoritative.
          }
        }
      } catch {
        // A concurrent confirmation may remove one pending file; keep other ids.
      }
    }
  } catch {
    // Best effort only; admission must not fail on a pending-file read.
  }
  return ids;
}

/** Durable one-shot inbox verdict ledger (survives queue consumption). */
function peerInboxProcessedFile(root: string, sessionId: string): string {
  return `${peerInboxFile(root, sessionId)}.processed.jsonl`;
}

export async function readPeerInboxProcessedIds(root: string, sessionId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  try {
    const raw = await readFile(peerInboxProcessedFile(root, sessionId), 'utf8');
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const value: unknown = JSON.parse(line);
        if (typeof value === 'string') ids.add(value);
      } catch {
        // Ignore a damaged ledger line; the inbox itself remains authoritative.
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ids;
    await logPeerEvent(root, { event: "peer-inbox-ledger-error", operation: "read", message: error instanceof Error ? error.message : String(error) });
    return ids;
  }
  return ids;
}

export async function markPeerInboxProcessed(root: string, sessionId: string, msgId: string): Promise<boolean> {
  try {
    await appendJsonl(peerInboxProcessedFile(root, sessionId), [JSON.stringify(msgId)]);
    return true;
  } catch {
    return false;
  }
}

/** A queued copy winning over an inbox copy must remain one-shot after consumption. */
async function recordConsumedInboxIds(root: string, sessionId: string, items: readonly PeerQueueItem[]): Promise<void> {
  if (items.length === 0) return;
  try {
    try {
      await readFile(peerInboxFile(root, sessionId));
    } catch {
      return;
    }
    let failed = false;
    for (const item of items) if (!(await markPeerInboxProcessed(root, sessionId, item.msgId))) failed = true;
    if (failed) await logPeerEvent(root, { event: "peer-inbox-ledger-error", operation: "record-consumed", message: "one or more inbox verdict ids could not be recorded" });
  } catch (error) {
    await logPeerEvent(root, { event: "peer-inbox-ledger-error", operation: "record-consumed", message: error instanceof Error ? error.message : String(error) });
  }
}

/** Serialize snapshot -> admission -> inbox cleanup across recovery instances. */
export async function withPeerInboxRecoveryLock<T>(root: string, sessionId: string, fn: () => Promise<T>): Promise<T> {
  const { stateRoot, name } = peerMsgFileLock(peerInboxFile(root, sessionId));
  return withFileLock(stateRoot, `${name}-inbox-recovery`, fn, { waitMs: PEERMSG_LOCK_WAIT_MS });
}

/** Whether the inbox has any content, including an unrecoverable tail. */
export async function peerInboxHasContent(root: string, sessionId: string): Promise<boolean> {
  try {
    return (await readFile(peerInboxFile(root, sessionId), 'utf8')).trim() !== '';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Read complete, valid transport inbox items without consuming the file. */
export async function readPeerInbox(root: string, sessionId: string): Promise<PeerQueueItem[]> {
  const file = peerInboxFile(root, sessionId);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const lastNewline = raw.lastIndexOf('\n');
  // A trailing fragment may still be in flight; it is not a recoverable item.
  const complete = lastNewline >= 0 ? raw.slice(0, lastNewline) : '';
  const items: PeerQueueItem[] = [];
  for (const line of complete.split('\n')) {
    if (stripLeadingBom(line).trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(stripLeadingBom(line));
      if (isPeerQueueItem(parsed)) items.push(parsed);
    } catch {
      // Recovery discards malformed lines; later complete lines still recover.
    }
  }
  return items;
}

/** Recovery removes every adjudicated inbox line, so old verdict ids are stale. */
export async function prunePeerInboxProcessed(root: string, sessionId: string): Promise<void> {
  try {
    await rm(peerInboxProcessedFile(root, sessionId), { force: true });
  } catch (error) {
    await logPeerEvent(root, { event: "peer-inbox-ledger-error", operation: "prune", message: error instanceof Error ? error.message : String(error) });
  }
}

/** Remove adjudicated ids and unrecoverable lines under the inbox lock. */
export async function discardPeerInboxMessages(
  root: string,
  sessionId: string,
  msgIds: ReadonlySet<string>,
): Promise<number | undefined> {
  const file = peerInboxFile(root, sessionId);
  const { stateRoot, name } = peerMsgFileLock(file);
  return withFileLock(stateRoot, name, async () => {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
    const lastNewline = raw.lastIndexOf('\n');
    const fragment = lastNewline >= 0 ? raw.slice(lastNewline + 1) : raw;
    const complete = lastNewline >= 0 ? raw.slice(0, lastNewline + 1) : '';
    const kept: string[] = [];
    let malformed = fragment === '' ? 0 : 1;
    for (const line of complete.split('\n')) {
      if (line === '') continue;
      try {
        const parsed = JSON.parse(stripLeadingBom(line)) as { msgId?: unknown };
        if (!isPeerQueueItem(parsed)) {
          malformed += 1;
          continue;
        }
        if (msgIds.has(parsed.msgId)) continue;
      } catch {
        malformed += 1;
        continue;
      }
      kept.push(line);
    }
    const next = kept.length > 0 ? `${kept.join('\n')}\n` : '';
    // Older senders do not take this lock. If one appended after our first
    // snapshot, leave the inbox intact for the next recovery instead of
    // replacing or deleting that newly appended line.
    let latest: string;
    try {
      latest = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
    if (latest !== raw) return undefined;
    if (next === '') await rm(file, { force: true });
    else if (next !== raw) {
      await mkdir(dirname(file), { recursive: true });
      await writeFileAtomic(file, next);
    }
    return malformed;
  }, { waitMs: PEERMSG_LOCK_WAIT_MS });
}

/** Drain the delivery-level queue of one session. */
export async function drainPeerQueue(root: string, sessionId: string, limit?: number): Promise<PeerQueueItem[]> {
  const result = await drainPeerFile(peerQueueFile(root, sessionId), limit);
  await recordConsumedInboxIds(root, sessionId, result.items);
  return result.items;
}

/**
 * v0.7.1（红队四番战 故障注-4 修复）：带坏行计数的投递级队列排空。
 *
 * `drainPeerFile` 一直统计 `malformed`（坏行条数），但旧 `drainPeerQueue`
 * 只回传 items 把计数丢了——读取面因此无法披露（队内 inbox 有 malformedLines、
 * held 有 corrupted，peer 队列三方不一致；红队 fi4：乱码行 + 半行 JSON 追加进
 * 队列后 xc_read({scope:"peer"}) 只报 count:1，零提示）。本函数保留计数，
 * 供 PeerServices.inbox → xc_read peer scope 披露（口径与 inbox 一致）。
 */
export async function drainPeerQueueDetailed(root: string, sessionId: string, limit?: number): Promise<PeerDrainResult> {
  const result = await drainPeerFile(peerQueueFile(root, sessionId), limit);
  await recordConsumedInboxIds(root, sessionId, result.items);
  return result;
}

/** Drain the transport-level inbox of one session. */
export async function drainPeerInbox(root: string, sessionId: string, limit?: number): Promise<PeerQueueItem[]> {
  const result = await drainPeerFile(peerInboxFile(root, sessionId), limit);
  return result.items;
}

/** v0.7.1（故障注-4）：传输级收件箱的带坏行计数排空（同 drainPeerQueueDetailed 口径）。 */
export async function drainPeerInboxDetailed(root: string, sessionId: string, limit?: number): Promise<PeerDrainResult> {
  return drainPeerFile(peerInboxFile(root, sessionId), limit);
}

/** Read the queue without consuming it (observation only).
 *  v0.6（C1）：呈现序 urgent-first（与 drainPeerFile 排空口径一致，见其注释）；
 *  深度计数（peerQueueDepth）不受顺序影响。 */
export async function readPeerQueue(root: string, sessionId: string): Promise<PeerQueueItem[]> {
  const file = peerQueueFile(root, sessionId);
  const { stateRoot, name } = peerMsgFileLock(file);
  try {
    await withFileLock(stateRoot, name, () => recoverPeerSwapFilesLocked(file, 'drain'), { waitMs: PEERMSG_LOCK_WAIT_MS });
  } catch {
    // Observation/depth checks stay best-effort; consuming faces recover under lock.
  }
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return [];
  }
  const items: PeerQueueItem[] = [];
  for (const line of raw.split('\n')) {
    if (stripLeadingBom(line).trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(stripLeadingBom(line));
      if (isPeerQueueItem(parsed)) items.push(parsed);
    } catch {
      // Malformed lines are ignored by the read-only view.
    }
  }
  return urgentFirst(items);
}

/** Number of items currently queued for one session. */
export async function peerQueueDepth(root: string, sessionId: string): Promise<number> {
  return (await readPeerQueue(root, sessionId)).length;
}

// ---------------------------------------------------------------------------
// 入队闸（四闸）
// ---------------------------------------------------------------------------

/** One sender's token bucket. */
export interface RateBucket {
  count: number;
  windowStart: number;
}

/** Rate + de-duplication state (owned by the caller, passed into the gate). */
export interface RateBuckets {
  /** Per-sender buckets. */
  bySender: Map<string, RateBucket>;
  /** Recently accepted msgIds (insertion ordered). */
  byMsgId: Map<string, number>;
}

/** Fresh rate/de-duplication state. */
export function createRateBuckets(): RateBuckets {
  return { bySender: new Map(), byMsgId: new Map() };
}

/** Admission input (DESIGN-V0.3 §10.2, W5 block). */
export interface PeerAdmissionInput {
  /** Current time. */
  now: number;
  /** Sender name (bucket key). */
  sender: string;
  /** Message id (de-duplication key). */
  msgId: string;
  /** Relay chain. */
  hopChain: string[];
  /** Whether the message was sent by this session itself. */
  selfSent: boolean;
  /** Current in-flight queue depth. */
  queueDepth: number;
  /**
   * Queue cap override (v0.5.2 SCALE-2：`XC_PEER_MAX_QUEUE_DEPTH` 可配)。
   * 缺省 = {@link PEER_MAX_QUEUE_DEPTH}。
   */
  maxQueueDepth?: number;
  /** Rate + de-duplication state (mutated on admission). */
  buckets: RateBuckets;
}

/** Admission verdict. */
export interface PeerAdmissionVerdict {
  ok: boolean;
  /** Machine-readable drop reason. */
  reason?: 'rate-limited' | 'duplicate' | 'loop-depth' | 'queue-full';
}

/** Whether a msgId was already accepted inside the de-duplication window. */
export function peerMsgIdSeen(buckets: RateBuckets, msgId: string): boolean {
  return buckets.byMsgId.has(msgId);
}

/** Remember an accepted msgId, keeping the window at {@link PEER_DEDUP_LIMIT}. */
export function rememberPeerMsgId(buckets: RateBuckets, msgId: string): void {
  buckets.byMsgId.set(msgId, Date.now());
  while (buckets.byMsgId.size > PEER_DEDUP_LIMIT) {
    const oldest = buckets.byMsgId.keys().next();
    if (oldest.done === true) break;
    buckets.byMsgId.delete(oldest.value);
  }
}

/**
 * Consume one token from a sender's bucket.
 * @returns false when the sender is over the limit.
 */
export function consumePeerRate(buckets: RateBuckets, sender: string, now: number): boolean {
  const bucket = buckets.bySender.get(sender);
  if (bucket === undefined || now - bucket.windowStart >= PEER_RATE_WINDOW_MS) {
    buckets.bySender.set(sender, { count: 1, windowStart: now });
    return true;
  }
  if (bucket.count >= PEER_RATE_LIMIT) return false;
  bucket.count += 1;
  return true;
}

/**
 * The four admission gates (DESIGN-V0.3 §6.5).
 * Order: rate limit -> de-duplication -> relay depth -> queue depth.
 * `selfSent` skips the relay-depth gate (CC `k()` first branch).
 */
export function admitPeerMessage(input: PeerAdmissionInput): PeerAdmissionVerdict {
  const { now, sender, msgId, hopChain, selfSent, queueDepth, buckets } = input;
  const maxQueueDepth = input.maxQueueDepth ?? PEER_MAX_QUEUE_DEPTH;

  if (!consumePeerRate(buckets, sender, now)) {
    return { ok: false, reason: 'rate-limited' };
  }
  if (peerMsgIdSeen(buckets, msgId)) {
    return { ok: false, reason: 'duplicate' };
  }
  if (!selfSent && hopChain.length > PEER_MAX_HOP_DEPTH) {
    return { ok: false, reason: 'loop-depth' };
  }
  if (queueDepth >= maxQueueDepth) {
    return { ok: false, reason: 'queue-full' };
  }
  rememberPeerMsgId(buckets, msgId);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// hold 隔离区（W4 的语义层调用这里的 IO 原语）
// ---------------------------------------------------------------------------

/**
 * One quarantined (held) message.
 *
 * The on-disk shape is the one W4's reader understands
 * (`{item, cause, announcedCauses, heldAt, expiresAt}`); W4's reader is
 * tolerant, so a file written here is readable there and vice versa.
 */
export interface HeldPeerMessage {
  item: PeerQueueItem;
  /** The most recent hold cause. */
  cause: string;
  /** Causes already announced for this message (CC @2901183). */
  announcedCauses: string[];
  /** When it was held. */
  heldAt: number;
  /** When the approval window ends. */
  expiresAt: number;
  /** Absolute path of the quarantine file (the file name is not derivable from
   *  the msgId alone — the segment is sanitized). */
  file: string;
}

/** Read one quarantine file (tolerant: a broken file reads as undefined). */
async function readHeldFile(file: string): Promise<HeldPeerMessage | undefined> {
  try {
    const parsed: unknown = JSON.parse(stripLeadingBom(await readFile(file, 'utf8')));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    if (!isPeerQueueItem(record['item'])) return undefined;
    const cause = typeof record['cause'] === 'string' ? record['cause'] : 'unknown';
    const heldAt = typeof record['heldAt'] === 'number' ? record['heldAt'] : 0;
    const announcedCauses = Array.isArray(record['announcedCauses'])
      ? (record['announcedCauses'] as unknown[]).filter((c): c is string => typeof c === 'string')
      : [cause];
    const expiresAt = typeof record['expiresAt'] === 'number' ? record['expiresAt'] : heldAt + PEER_HOLD_TTL_MS;
    return { item: record['item'], cause, announcedCauses, heldAt, expiresAt, file };
  } catch {
    return undefined;
  }
}

/** Write one message into the hold quarantine. */
export async function writeHeldPeerMessage(
  root: string,
  sessionId: string,
  item: PeerQueueItem,
  cause: string,
  now: number = Date.now(),
  ttlMs: number = PEER_HOLD_TTL_MS,
): Promise<{ evicted?: HeldPeerMessage }> {
  const dir = peerHeldDir(root, sessionId);
  await mkdir(dir, { recursive: true });
  const file = peerHeldFile(root, sessionId, item.msgId);
  // Fast path: only the target file is read (the quarantine is a flat
  // directory; a full enumeration on every write is O(n) per write).
  const current = await readHeldFile(file);
  if (current !== undefined) {
    // Same message, new cause: keep the announced-cause history (CC @2901183).
    const announcedCauses = current.announcedCauses.includes(cause)
      ? current.announcedCauses
      : [...current.announcedCauses, cause];
    const updated: HeldPeerMessage = { ...current, cause, announcedCauses };
    await writeFileAtomic(current.file, `${JSON.stringify(updated, null, 2)}\n`);
    return { evicted: undefined };
  }
  let evicted: HeldPeerMessage | undefined;
  let entries: string[] = [];
  try {
    entries = await readdir(dir);
  } catch {
    entries = [];
  }
  if (entries.filter((name) => name.endsWith('.json')).length >= PEER_HOLD_CAPACITY) {
    // CC evicts the OLDEST entry when the buffer is full (@34187621) and
    // reports it as `expired`.
    const all = await listHeldPeerMessages(root, sessionId);
    const oldest = all[0];
    if (oldest !== undefined) {
      evicted = oldest;
      await rm(oldest.file, { force: true });
    }
  }
  const held: HeldPeerMessage = {
    item,
    cause,
    announcedCauses: [cause],
    heldAt: now,
    expiresAt: now + ttlMs,
    file,
  };
  await writeFileAtomic(file, `${JSON.stringify(held, null, 2)}\n`);
  return { evicted };
}

/** List the held messages of one session (oldest first). */
export async function listHeldPeerMessages(root: string, sessionId: string): Promise<HeldPeerMessage[]> {
  const dir = peerHeldDir(root, sessionId);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const held: HeldPeerMessage[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const message = await readHeldFile(join(dir, entry));
    if (message !== undefined) held.push(message);
  }
  held.sort((a, b) => (a.heldAt - b.heldAt) || a.item.msgId.localeCompare(b.item.msgId));
  return held;
}

/** Remove one held message (released or discarded) by its msgId. */
export async function removeHeldPeerMessage(root: string, sessionId: string, msgId: string): Promise<void> {
  const entries = await listHeldPeerMessages(root, sessionId);
  const target = entries.find((entry) => entry.item.msgId === msgId);
  if (target !== undefined) {
    await rm(target.file, { force: true });
    return;
  }
  await rm(peerHeldFile(root, sessionId, msgId), { force: true });
}

/** Number of held messages of one session. */
export async function countHeldPeerMessages(root: string, sessionId: string): Promise<number> {
  return (await listHeldPeerMessages(root, sessionId)).length;
}

/**
 * Drop the held messages whose TTL expired.
 * @returns the expired messages (the caller turns them into `expired` receipts).
 */
export async function expireHeldPeerMessages(
  root: string,
  sessionId: string,
  ttlMs: number = PEER_HOLD_TTL_MS,
  now: number = Date.now(),
): Promise<HeldPeerMessage[]> {
  const held = await listHeldPeerMessages(root, sessionId);
  const expired: HeldPeerMessage[] = [];
  for (const message of held) {
    const deadline = message.expiresAt > 0 ? message.expiresAt : message.heldAt + ttlMs;
    if (now < deadline) continue;
    expired.push(message);
    await rm(message.file, { force: true });
  }
  return expired;
}
