/** Hook-only durable staging: pending file first, queue commit second, output confirm last. */
import { preparePeerQueuePending, type PeerQueueItem } from "../core/peermsg.js";
import type { InjectBudget, LayoutResult } from "../core/budget.js";
import { selectPeerInjection, type PeerInjectionSelection } from "./peer-inject.js";

export interface PendingPeerInjection extends PeerInjectionSelection {
  items: PeerQueueItem[];
  leftover: number;
  malformed: number;
  pendingFile?: string;
}

/** Select inside the queue lock and persist selected lines before removing them. */
export async function preparePeerInjection(
  root: string,
  sessionId: string,
  limit: number,
  budget: InjectBudget,
): Promise<PendingPeerInjection> {
  let selection: PeerInjectionSelection | undefined;
  const prepared = await preparePeerQueuePending(root, sessionId, limit, (candidates) => {
    selection = selectPeerInjection(candidates, budget, false);
    return selection.msgIds;
  });
  return {
    items: prepared.items,
    leftover: prepared.remaining,
    malformed: prepared.malformed,
    pendingFile: prepared.pendingFile,
    msgIds: prepared.selection,
    layout: selection?.layout ?? { blocks: [], truncatedCount: 0, budgetTruncated: false, totalChars: 0 } satisfies LayoutResult,
    urgentCount: selection?.urgentCount ?? 0,
  };
}
