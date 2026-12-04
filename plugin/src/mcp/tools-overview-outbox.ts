/**
 * v0.10.6（契约 E 组，发出未读汇总）：`xc_overview({view:"status"})` 的「发出未读」
 * 行与 `outbox` 负载的单一实现。
 *
 * 设计约束（E1–E5）：
 * - **按需拉取的纯只读观测**：零消息、零唤醒、零写入——不靠回执/通知/状态同步消息
 *   实现「对方读没读」（这是本功能的存在理由）；邮箱读取用 {@link readMailboxQuiet}
 *   （不落审计的读形态，坏行/拒帧不写 engine 审计）。
 * - 统计口径（E2）：本队每个成员**主箱**里 `from === 调用者` 且 `messageStatusOf(
 *   message, false)` 判定为 queued/delivered 的消息；injected/read/discarded 不计，
 *   隔离区 `<key>.held.jsonl` 不读，他人与系统消息不进入计数与收件人列表。
 * - 文本与 JSON 同源（E1）：{@link summarizeOutboxUnseen} 产出唯一结构化结果，
 *   {@link renderOutboxLine} 与 {@link outboxPayloadOf} 都从它渲染——排序/截断只有
 *   一份实现，两面永不漂移。
 */
import { messageStatusOf, readMailboxQuiet } from "../core/mailbox.js";
import { relativeAge } from "../core/peeraddr.js";
import type { TeamMessage } from "../core/types.js";

/** 文本与 payload 共同的收件人列出上限（E1：最多列 8 个，超出接「 等共 K 个收件人」）。 */
export const OUTBOX_RECIPIENT_LIMIT = 8;

/** 一个收件人的发出未读行（payload `outbox.recipients[]` 的元素形状，E1 冻结）。 */
export interface OutboxRecipientRow {
  to: string;
  count: number;
  oldestTs: number;
}

/** 发出未读的结构化结果——文本行与 payload 块的唯一共同真源。 */
export interface OutboxUnseenSummary {
  /** 全量未读数（不随收件人列表截断缩水，E1）。 */
  unseen: number;
  /** 已按最老时间升序（同刻按收件人名称字典序升序）排序并截断到 {@link OUTBOX_RECIPIENT_LIMIT}。 */
  recipients: OutboxRecipientRow[];
  /** 全量收件人数（文本「等共 K 个收件人」的 K）。 */
  totalRecipients: number;
}

/** E2 单条判定：主箱里的这条消息是否计入调用者的发出未读。 */
function countsAsOutboxUnseen(message: TeamMessage, senderKey: string): boolean {
  // 只统计调用者自己发出的——他人的消息与系统消息（from 非调用者）一律排除。
  if (message.from !== senderKey) return false;
  // E6：状态真源只用 messageStatusOf(message, false)——held=false（主箱）、不查引擎
  // 拒收凭据（纯读面不读 engine.jsonl）；只认 queued 与 delivered。
  const status = messageStatusOf(message, false);
  return status === "queued" || status === "delivered";
}

/**
 * 纯汇总（E1/E2）：对每个成员邮箱的一批已读消息，按调用者聚合出 unseen、每收件人
 * count/oldestTs（各自最老一条的 ts），再按「最老时间从早到晚、同刻按收件人名称
 * 字典序升序」排序并截断到 8 个。排序用原始 `oldestTs`，不用渲染后的时长文本。
 */
export function summarizeOutboxUnseen(
  senderKey: string,
  boxes: ReadonlyArray<{ key: string; messages: readonly TeamMessage[] }>,
): OutboxUnseenSummary {
  const rows = new Map<string, OutboxRecipientRow>();
  let unseen = 0;
  for (const box of boxes) {
    for (const message of box.messages) {
      if (!countsAsOutboxUnseen(message, senderKey)) continue;
      unseen += 1;
      const row = rows.get(box.key);
      if (row === undefined) {
        rows.set(box.key, { to: box.key, count: 1, oldestTs: message.ts });
      } else {
        row.count += 1;
        if (message.ts < row.oldestTs) row.oldestTs = message.ts;
      }
    }
  }
  const recipients = [...rows.values()]
    .sort((a, b) => a.oldestTs - b.oldestTs || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0))
    .slice(0, OUTBOX_RECIPIENT_LIMIT);
  return { unseen, recipients, totalRecipients: rows.size };
}

/** E1 文本行：`发出未读：<unseen> 条——<收件人> <n>（最老 <时长>）、…`；0 条写「无」。 */
export function renderOutboxLine(summary: OutboxUnseenSummary, now: number): string {
  if (summary.unseen === 0) return "发出未读：无";
  const parts = summary.recipients.map(
    (row) => `${row.to} ${row.count}（最老 ${relativeAge(row.oldestTs, now)}）`,
  );
  const suffix = summary.totalRecipients > OUTBOX_RECIPIENT_LIMIT
    ? ` 等共 ${summary.totalRecipients} 个收件人`
    : "";
  return `发出未读：${summary.unseen} 条——${parts.join("、")}${suffix}`;
}

/** E1 payload 块：与文本同序、同截断；`unseen` 恒为全量数。 */
export function outboxPayloadOf(summary: OutboxUnseenSummary): {
  unseen: number;
  recipients: OutboxRecipientRow[];
} {
  return { unseen: summary.unseen, recipients: summary.recipients };
}

/**
 * E2/E4 的读取编排：逐成员主箱 quiet 读取（{@link readMailboxQuiet}，零写入）+ 汇总。
 * 单个成员邮箱读取失败（权限/IO 意外）只让该成员贡献为零，不让整个视图失败
 * （E4：按既有 readMailbox 口径——缺箱=空、坏行跳过；不区分「空」与「读失败」）；
 * 隔离区 `<key>.held.jsonl` 不枚举不读取（E2）。
 */
export async function collectOutboxUnseen(
  stateRoot: string,
  teamId: string,
  senderKey: string,
  memberKeys: readonly string[],
): Promise<OutboxUnseenSummary> {
  const boxes: Array<{ key: string; messages: TeamMessage[] }> = [];
  for (const key of memberKeys) {
    try {
      boxes.push({ key, messages: (await readMailboxQuiet(stateRoot, teamId, key)).messages });
    } catch {
      // E4 降级：读不出来的成员不计入（视图其余部分照常返回，观测面永不为难）。
    }
  }
  return summarizeOutboxUnseen(senderKey, boxes);
}
