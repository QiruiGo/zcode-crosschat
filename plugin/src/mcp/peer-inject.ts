/** Shared select-then-drain injection for the prompt and tool-gap faces. */
import {
  contextCharsFromEnv,
  layoutInjectBlocksDetailed,
  receiverInjectBudget,
  type InjectBudget,
  type LayoutResult,
} from "../core/budget.js";
import { queueItemToInjectBlock, renderPeerEnvelope } from "../core/peerenvelope.js";
import { drainPeerQueueSelected, type PeerQueueItem } from "../core/peermsg.js";

export interface PeerInjectionResult {
  items: PeerQueueItem[];
  layout: LayoutResult;
  leftover: number;
  malformed: number;
  urgentCount: number;
  msgIds: ReadonlySet<string>;
}

export interface PeerInjectionSelection {
  msgIds: ReadonlySet<string>;
  layout: LayoutResult;
  urgentCount: number;
}

/** Pure shared selector used by consuming tool faces and pending hook faces. */
export function selectPeerInjection(
  candidates: readonly PeerQueueItem[],
  budget: InjectBudget,
  urgentPriority: boolean,
): PeerInjectionSelection {
  const entries = candidates.map((item) => ({
    item,
    block: queueItemToInjectBlock(item, renderPeerEnvelope(item)),
  })).filter((entry) => entry.block.rendered !== "");
  if (!urgentPriority) {
    const detailed = layoutInjectBlocksDetailed(entries.map((entry) => entry.block), budget, "peer");
    return {
      msgIds: new Set(detailed.shownIndices.map((index) => entries[index]!.item.msgId)),
      layout: detailed.layout,
      urgentCount: 0,
    };
  }
  const urgentEntries = entries.filter((entry) => entry.item.urgent === true);
  const normalEntries = entries.filter((entry) => entry.item.urgent !== true);
  const urgent = urgentEntries.length > 0
    ? layoutInjectBlocksDetailed(urgentEntries.map((entry) => entry.block), budget, "peer")
    : undefined;
  const normalBudget = urgent === undefined
    ? budget
    : { ...budget, total: Math.max(0, budget.total - urgent.layout.totalChars) };
  const normal = layoutInjectBlocksDetailed(normalEntries.map((entry) => entry.block), normalBudget, "peer");
  return {
    msgIds: new Set([
      ...(urgent?.shownIndices.map((index) => urgentEntries[index]!.item.msgId) ?? []),
      ...normal.shownIndices.map((index) => normalEntries[index]!.item.msgId),
    ]),
    layout: {
      blocks: [...(urgent?.layout.blocks ?? []), ...normal.layout.blocks],
      truncatedCount: (urgent?.layout.truncatedCount ?? 0) + normal.layout.truncatedCount,
      budgetTruncated: (urgent?.layout.budgetTruncated ?? false) || normal.layout.budgetTruncated,
      totalChars: (urgent?.layout.totalChars ?? 0) + normal.layout.totalChars,
    },
    urgentCount: urgentEntries.length,
  };
}

/**
 * Lay out and consume one atomic selection for tool responses. Full text,
 * item-truncated text, hard cuts and summary lines all count as shown;
 * everything else stays queued. The selector runs inside the queue file lock.
 */
export async function drainPeerInjection(
  root: string,
  sessionId: string,
  limit: number,
  budget: InjectBudget,
  urgentPriority: boolean,
): Promise<PeerInjectionResult> {
  let selection: PeerInjectionSelection | undefined;
  const drained = await drainPeerQueueSelected(root, sessionId, limit, (candidates) => {
    selection = selectPeerInjection(candidates, budget, urgentPriority);
    return selection.msgIds;
  });
  return {
    items: drained.items,
    layout: selection?.layout ?? { blocks: [], truncatedCount: 0, budgetTruncated: false, totalChars: 0 },
    leftover: drained.remaining,
    malformed: drained.malformed,
    urgentCount: selection?.urgentCount ?? 0,
    msgIds: drained.selection,
  };
}

/** Default receiver budget used by both automatic injection faces. */
export function peerInjectionBudget(env: NodeJS.ProcessEnv): InjectBudget {
  return receiverInjectBudget(contextCharsFromEnv(env), env);
}
