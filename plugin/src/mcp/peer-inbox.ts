/** Shared peer admission and transport-inbox recovery (no session-context dependency). */
import { logPeerEvent } from "../core/peerregistry.js";
import {
  holdPeerMessage,
  readReceiverModeClass,
  resolveInboundDecision,
  type PeerModeClass,
} from "../core/peerpolicy.js";
import {
  admitPeerMessage,
  appendPeerQueue,
  createRateBuckets,
  discardPeerInboxMessages,
  PEER_MAX_HOP_DEPTH,
  PEER_RATE_LIMIT,
  PEER_RATE_WINDOW_MS,
  peerMaxQueueDepthFromEnv,
  peerQueueDepth,
  readPeerInbox,
  readPeerQueue,
  peerInboxHasContent,
  peerPendingMessageIds,
  prunePeerInboxProcessed,
  readPeerInboxProcessedIds,
  markPeerInboxProcessed,
  withPeerInboxRecoveryLock,
  type PeerQueueItem,
  type RateBuckets,
} from "../core/peermsg.js";
import { storePeerMessageFull } from "../core/msgstore.js";
import type { ToolDeps } from "./core.js";

export type PeerStatusReceipt = Exclude<import("./peer-services.js").PeerReceipt, "pending">;

/** Process-local rate/de-duplication state shared by pipe, recovery and held release. */
const bucketCache = new Map<string, RateBuckets>();
export function peerRateBucketsFor(root: string): RateBuckets {
  const cached = bucketCache.get(root);
  if (cached !== undefined) return cached;
  const buckets = createRateBuckets();
  bucketCache.set(root, buckets);
  return buckets;
}

/** v0.5.2（SCALE-2）：入队闸丢弃原因 → 可行动的 detail。 */
export function admissionDropDetail(reason: string | undefined, maxQueueDepth: number): string {
  switch (reason) {
    case 'queue-full':
      return `queue-full: the receiver's pending peer queue is at its cap (${maxQueueDepth} messages) — `
        + 'this message was NOT delivered; ask the receiver to drain with xc_read({scope:"peer"}), or retry later';
    case 'rate-limited':
      return `rate-limited: the receiver's per-sender inbound rate limit is ${PEER_RATE_LIMIT} messages / `
        + `${PEER_RATE_WINDOW_MS / 1000}s — this message was NOT delivered; pace your sends (e.g. ~5s apart) and retry`;
    case 'duplicate':
      return 'duplicate: this msgId was already accepted by the receiver (de-duplication window) — nothing to retry';
    case 'loop-depth':
      return `loop-depth: the relay chain is deeper than ${PEER_MAX_HOP_DEPTH} hops — forwarding loops are dropped`;
    default:
      return reason ?? 'admission-gate';
  }
}

/** Store after enqueue; failure is audited and never blocks delivery. */
export async function storeAfterEnqueue(root: string, item: PeerQueueItem, toSessionId: string): Promise<void> {
  try {
    await storePeerMessageFull(root, {
      msgId: item.msgId,
      text: item.text,
      ...(item.from !== undefined ? { from: item.from } : {}),
      ...(item.fromSessionId !== undefined ? { fromSessionId: item.fromSessionId } : {}),
      ...(item.origin !== undefined ? { origin: item.origin } : {}),
      ...(item.originSessionId !== undefined ? { originSessionId: item.originSessionId } : {}),
      hopChain: item.hopChain,
      toSessionId,
    });
  } catch (error) {
    await logPeerEvent(root, {
      event: "msgstore-write-error",
      msgId: item.msgId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Shared pipe/file admission: policy -> four gates -> queue -> store. */
export async function acceptPeerItem(
  deps: ToolDeps,
  root: string,
  sessionId: string,
  item: PeerQueueItem,
  receiverClass?: PeerModeClass,
  queuedIds?: ReadonlySet<string>,
  deferTransientDrop = false,
): Promise<{ type: 'status'; msgId: string; state: PeerStatusReceipt; detail?: string }> {
  const { decision, resolution } = await resolveInboundDecision({
    workspace: deps.workspace,
    sessionId,
    env: deps.env,
    ...(receiverClass !== undefined ? { recvClass: receiverClass } : {}),
    ...(item.fromMode !== undefined ? { senderClass: item.fromMode } : {}),
    selfSent: false,
  });

  if (decision.policy === "refuse") {
    await logPeerEvent(root, { event: "peer-refused", msgId: item.msgId, from: item.from, cause: decision.cause });
    return { type: "status", msgId: item.msgId, state: "refused", detail: decision.cause };
  }

  if (decision.policy === "hold") {
    const held = await holdPeerMessage(root, sessionId, item, decision.cause, { workspace: deps.workspace });
    await logPeerEvent(root, {
      event: "peer-hold", msgId: item.msgId, from: item.from, cause: decision.cause, announced: held.announced,
    });
    return { type: "status", msgId: item.msgId, state: "held", detail: decision.cause };
  }

  // The persisted queue is the cross-restart de-duplication source. Check it
  // before consuming rate tokens so a retry cannot be throttled as a new send.
  if (queuedIds?.has(item.msgId) === true) {
    await logPeerEvent(root, { event: "peer-dropped", msgId: item.msgId, from: item.from, reason: "duplicate" });
    return { type: "status", msgId: item.msgId, state: "dropped", detail: "duplicate" };
  }

  const admitted = admitPeerMessage({
    now: Date.now(),
    sender: item.from,
    msgId: item.msgId,
    hopChain: item.hopChain,
    selfSent: false,
    queueDepth: await peerQueueDepth(root, sessionId),
    maxQueueDepth: peerMaxQueueDepthFromEnv(deps.env),
    buckets: peerRateBucketsFor(root),
  });
  if (!admitted.ok) {
    const transient = admitted.reason === 'rate-limited' || admitted.reason === 'queue-full';
    if (!(deferTransientDrop && transient)) {
      await logPeerEvent(root, { event: "peer-dropped", msgId: item.msgId, from: item.from, reason: admitted.reason });
    }
    return {
      type: "status",
      msgId: item.msgId,
      state: "dropped",
      detail: admissionDropDetail(admitted.reason, peerMaxQueueDepthFromEnv(deps.env)),
    };
  }

  await appendPeerQueue(root, sessionId, item);
  await storeAfterEnqueue(root, item, sessionId);
  await logPeerEvent(root, {
    event: "peer-delivered", msgId: item.msgId, from: item.from, decidedBy: resolution.decidedBy,
  });
  return { type: "status", msgId: item.msgId, state: "delivered" };
}

/**
 * Recover this session's transport inbox without draining it first. Each item
 * uses the exact pipe admission chain; adjudicated ids and malformed lines are
 * removed afterward, while rate-limited or queue-full items remain for retry.
 * A crash between append and cleanup is harmless: the queue id is persistent.
 */
export async function recoverPeerInbox(deps: ToolDeps, root: string, sessionId: string): Promise<void> {
  // Fast path: no inbox content means no cross-process lock on the hot path.
  if (!(await peerInboxHasContent(root, sessionId))) return;
  await withPeerInboxRecoveryLock(root, sessionId, async () => {
    const items = await readPeerInbox(root, sessionId);
    const receiver = items.length > 0 ? await readReceiverModeClass(root, sessionId) : undefined;
    const processed = await readPeerInboxProcessedIds(root, sessionId);
    const processedIds = new Set<string>();
    const blockedSenders = new Set<string>();
    let ledgerFailed = false;
    for (const item of items) {
      if (blockedSenders.has(item.from)) continue;
      if (processed.has(item.msgId)) {
        processedIds.add(item.msgId);
        continue;
      }
      // Refresh both durable sources per item: a prior line in this same inbox
      // may already have been queued or staged for hook output.
      const queuedIds = await readPeerQueue(root, sessionId);
      const knownIds = new Set(queuedIds.map((queued) => queued.msgId));
      for (const id of await peerPendingMessageIds(root, sessionId)) knownIds.add(id);
      if (!knownIds.has(item.msgId)) {
        const result = await acceptPeerItem(deps, root, sessionId, item, receiver?.cls, undefined, true);
        if (result.state === 'dropped'
          && (result.detail?.startsWith('rate-limited:') || result.detail?.startsWith('queue-full:'))) {
          blockedSenders.add(item.from);
          continue;
        }
      }
      if (!(await markPeerInboxProcessed(root, sessionId, item.msgId))) ledgerFailed = true;
      processed.add(item.msgId);
      processedIds.add(item.msgId);
    }
    let malformed: number | undefined = 0;
    let discarded = false;
    try {
      malformed = await discardPeerInboxMessages(root, sessionId, processedIds);
      discarded = malformed !== undefined;
      if (malformed !== undefined && malformed > 0) await logPeerEvent(root, { event: "peer-inbox-malformed", malformed });
    } catch (error) {
      // Verdicts are durable; an occupied inbox can be cleaned up next time.
      await logPeerEvent(root, { event: "peer-inbox-discard-error", message: error instanceof Error ? error.message : String(error) });
    }
    if (ledgerFailed) await logPeerEvent(root, { event: "peer-inbox-ledger-error", operation: "recover", message: "one or more inbox verdict ids could not be recorded" });
    // Keep the ledger until cleanup succeeds so consumed ids cannot be revived.
    if (discarded) await prunePeerInboxProcessed(root, sessionId);
  });
}
