/**
 * v0.10.6（契约 E 组，发出未读汇总）：`xc_overview({view:"status"})` 的「发出未读」
 * 行与 `outbox` 负载的单一实现。
 *
 * 设计约束（E1–E5）：
 * - **按需拉取的纯只读观测**：零消息、零唤醒、零写入——不靠回执/通知/状态同步消息
 *   实现「对方读没读」（这是本功能的存在理由）；邮箱读取用 {@link scanMailboxQuiet}
 *   （不落审计的有界流式读形态，坏行/拒帧不写 engine 审计）。
 * - 统计口径（E2）：本队每个成员**主箱**里 `from === 调用者` 且 `messageStatusOf(
 *   message, false)` 判定为 queued/delivered 的消息；injected/read/discarded 不计，
 *   隔离区 `<key>.held.jsonl` 不读，他人与系统消息不进入计数与收件人列表。
 * - 文本与 JSON 同源（E1）：{@link createOutboxUnseenCollector} 产出唯一结构化结果，
 *   {@link renderOutboxLine} 与 {@link outboxPayloadOf} 都从它渲染——排序/截断只有
 *   一份实现，两面永不漂移。
 */
import { messageStatusOf } from "../core/mailbox.js";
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

export interface OutboxUnseenCollector {
  add(key: string, message: TeamMessage): void;
  merge(other: OutboxUnseenCollector): void;
  summary(): OutboxUnseenSummary;
}

class OutboxUnseenCollectorImpl implements OutboxUnseenCollector {
  readonly rows = new Map<string, OutboxRecipientRow>();
  unseen = 0;

  add(key: string, message: TeamMessage): void {
    this.unseen += 1;
    const row = this.rows.get(key);
    if (row === undefined) this.rows.set(key, { to: key, count: 1, oldestTs: message.ts });
    else {
      row.count += 1;
      if (message.ts < row.oldestTs) row.oldestTs = message.ts;
    }
  }

  merge(other: OutboxUnseenCollector): void {
    if (!(other instanceof OutboxUnseenCollectorImpl)) return;
    this.unseen += other.unseen;
    for (const row of other.rows.values()) {
      const current = this.rows.get(row.to);
      if (current === undefined) this.rows.set(row.to, { ...row });
      else {
        current.count += row.count;
        if (row.oldestTs < current.oldestTs) current.oldestTs = row.oldestTs;
      }
    }
  }

  summary(): OutboxUnseenSummary {
    const recipients = [...this.rows.values()]
      .sort((a, b) => a.oldestTs - b.oldestTs || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0))
      .slice(0, OUTBOX_RECIPIENT_LIMIT);
    return { unseen: this.unseen, recipients, totalRecipients: this.rows.size };
  }
}

/** 流式汇总器：status 每读到一条消息即加入，不保留整箱消息。 */
export function createOutboxUnseenCollector(senderKey: string): OutboxUnseenCollector {
  const collector = new OutboxUnseenCollectorImpl();
  const add = collector.add.bind(collector);
  collector.add = (key: string, message: TeamMessage): void => {
    if (!countsAsOutboxUnseen(message, senderKey)) return;
    add(key, message);
  };
  return collector;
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
