/**
 * v0.10.6（契约 E 组，发出未读汇总）：xc_overview({view:"status"}) 的「发出未读」行
 * 与 `outbox` 负载。
 *
 * - L1：summarizeOutboxUnseen / renderOutboxLine 纯函数（零值、单/多收件人、同刻决胜、
 *   乱序写入、8/9 人截断、极端 ts）；collectOutboxUnseen 经真实邮箱文件（状态矩阵、
 *   隔离区不读、缺箱/读取错误降级、大邮箱对拍、只读证明——前后目录快照一致）。
 * - L2：经 handleOverview 真实入口（view=status 免注册可调）——文本/负载双面逐值、
 *   无队/未注册省略、既有字段不回归、零写入零唤醒（spawn 计数 + 状态根快照）、
 *   坏行/超长行/缺箱降级、并发追加、预算降级留名。
 *
 * 纪律：TEMP 隔离状态根；peer 根一律 XC_MESSAGING_DIR 指向测试临时目录（不碰机器
 * 全局注册表）；deps.env 显式声明 XC_MEM_WAKE_GATE=off；本文件零真 spawn
 * （node:child_process 经 vi.mock 包一层计数后原样转发——容量采样的 CIM 子进程
 * 照常工作，计数只在断言窗口内归零复读）。
 */
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { payloadOf, type ToolResult } from "./protocol.js";
import { registerOverviewTools } from "./tools-overview.js";
import * as outboxModule from "./tools-overview-outbox.js";
import {
  OUTBOX_RECIPIENT_LIMIT,
  createOutboxUnseenCollector,
  outboxPayloadOf,
  renderOutboxLine,
  type OutboxUnseenSummary,
} from "./tools-overview-outbox.js";
import { identityStore, type BoundIdentity } from "./identity.js";
import * as mailboxModule from "../core/mailbox.js";
import { appendMailbox, messageStatusOf, readMailbox, readMailboxQuiet, scanMailboxQuiet } from "../core/mailbox.js";
import { logEngineEvent } from "../core/log.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import type { Task, TeamMember, TeamMessage, TeamState } from "../core/types.js";
import type { ToolDeps } from "./core.js";
import { createToolCore } from "./core.js";

/** 容量颜色钉成 GREEN（三条 red 规则都不命中；同 tools-overview-views.test.ts）。 */
const GREEN_ENV = {
  XC_MEM_WARN_WATERMARK: "0.0000001",
  XC_MEM_SESSION_LIMIT_BYTES: "999999999999",
  XC_TURN_ESTIMATE_BYTES: "1",
};

/** spawn/exec 计数探针（hoisted：vi.mock 工厂可引用）——只计数，行为原样转发。 */
const spawnProbe = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const counting = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
    spawnProbe.count += 1;
    return fn(...args);
  };
  return {
    ...actual,
    spawn: counting(actual.spawn),
    spawnSync: counting(actual.spawnSync),
    exec: counting(actual.exec),
    execFile: counting(actual.execFile),
  };
});

const MIN = 60_000;
const T0 = 1_700_000_000_000;
/** 相对当前时刻的固定过去时刻（渲染成「1 分钟前」——测试执行余量远小于 30 秒）。 */
const AGE_90S = T0 - 90_000;
const AGE_30S = T0 - 30_000;
const AGE_20S = T0 - 20_000;

let workDir: string;
let stateRoot: string;
let peerRoot: string;
let deps: ToolDeps;
const boundConns: string[] = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  workDir = await mkdtemp(join(tmpdir(), "xc-overview-outbox-"));
  stateRoot = join(workDir, ".crosschat");
  peerRoot = join(workDir, "peer-root");
  await mkdir(join(peerRoot, "sessions"), { recursive: true }); // 空 peer 根：无活 peer
  deps = {
    stateRoot,
    workspace: workDir,
    env: { ...GREEN_ENV, XC_MESSAGING_DIR: peerRoot, XC_MEM_WAKE_GATE: "off" },
  };
  spawnProbe.count = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  for (const conn of boundConns) identityStore.unbind(conn);
  boundConns.length = 0;
  await rm(workDir, { recursive: true, force: true });
});

function bindConn(_conn: string, name: string): void {
  const identity: BoundIdentity = {
    sessionKey: `sess-${name}:${name}`,
    teamId: "default",
    name,
    agentKey: name,
    sessionId: `sess-${name}`,
    role: "peer" as const,
    boundAt: T0,
  };
  // InMemoryTransport 的 SDK extra 没有 sessionId，真实 connectionKeyOf 落 "__stdio__"。
  identityStore.bind("__stdio__", identity);
  boundConns.push("__stdio__");
}

function member(key: string): TeamMember {
  return {
    key,
    sessionId: `sess-${key}`,
    role: "worker",
    joinedAt: T0 - 300 * MIN,
    lastSeen: T0 - MIN,
    state: "ready",
    identity: "engine",
  };
}

function pendingTask(): Task {
  return {
    id: "t-1",
    title: "任务",
    prompt: "p",
    dependsOn: [],
    status: "pending",
    assignee: null,
    attempt: 0,
    attemptId: null,
    createdBy: "lead",
    createdAt: T0 - 60 * MIN,
    updatedAt: T0 - 20 * MIN,
    lastProgressTs: T0 - 20 * MIN,
    result: null,
    error: null,
    evidence: [],
    history: [{ ts: T0 - 20 * MIN, event: "report", by: "lead" }],
  };
}

/** 建队（v1 单队 default；lead + 指定成员），落 team.json。 */
async function seedTeamWith(memberKeys: readonly string[]): Promise<TeamState> {
  const team = newTeamState({ teamId: "default", name: "default", founderKey: "lead", founder: member("lead"), now: T0 });
  team.leadKey = "lead";
  for (const key of memberKeys) {
    if (key !== "lead") team.members.push(member(key));
  }
  team.tasks = [pendingTask()];
  await writeTeam(stateRoot, team);
  return team;
}

let idSeq = 0;
function msg(from: string, to: string, ts: number, extra: Partial<TeamMessage> = {}): TeamMessage {
  idSeq += 1;
  return { id: `m-${idSeq}`, from, to, content: "hi", ts, ...extra };
}

/** 测试侧全量扫描基准：独立实现筛选/排序/截断，不与生产 collector 共用。 */
function summarizeOutboxUnseen(
  senderKey: string,
  boxes: ReadonlyArray<{ key: string; messages: readonly TeamMessage[] }>,
): OutboxUnseenSummary {
  const rows = new Map<string, { to: string; count: number; oldestTs: number }>();
  let unseen = 0;
  for (const box of boxes) {
    for (const message of box.messages) {
      if (message.from !== senderKey) continue;
      const status = messageStatusOf(message, false);
      if (status !== "queued" && status !== "delivered") continue;
      unseen += 1;
      const row = rows.get(box.key);
      if (row === undefined) rows.set(box.key, { to: box.key, count: 1, oldestTs: message.ts });
      else {
        row.count += 1;
        if (message.ts < row.oldestTs) row.oldestTs = message.ts;
      }
    }
  }
  const all = [...rows.values()].sort((a, b) => a.oldestTs - b.oldestTs || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  return { unseen, recipients: all.slice(0, OUTBOX_RECIPIENT_LIMIT), totalRecipients: all.length };
}

/** 测试侧全量文件读取基准，用于对拍生产 status 的有界流式扫描。 */
async function collectOutboxUnseen(
  stateRoot: string,
  teamId: string,
  senderKey: string,
  memberKeys: readonly string[],
): Promise<OutboxUnseenSummary> {
  const boxes: Array<{ key: string; messages: TeamMessage[] }> = [];
  for (const key of memberKeys) {
    try { boxes.push({ key, messages: (await readMailboxQuiet(stateRoot, teamId, key)).messages }); }
    catch { /* 与生产 E4 降级口径一致 */ }
  }
  return summarizeOutboxUnseen(senderKey, boxes);
}

async function view(_conn: string, envOverride: Record<string, string> = {}): Promise<ToolResult> {
  const use: ToolDeps = Object.keys(envOverride).length > 0
    ? { ...deps, env: { ...deps.env, ...envOverride } }
    : deps;
  const server = new McpServer({ name: "xc-outbox-l2", version: "0.10.6" });
  registerOverviewTools(server, use, createToolCore(use), new Map());
  const client = new Client({ name: "xc-outbox-l2-client", version: "0.10.6" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await client.callTool({ name: "xc_overview", arguments: { view: "status" } }) as ToolResult;
  } finally {
    await client.close();
    await server.close();
  }
}

function textOf(res: ToolResult): string {
  return (res.content[0] as { text?: string }).text ?? "";
}

/** 全树快照（相对路径 → 字节数 + mtimeMs）——只读证明的对账面。 */
async function dirSnapshot(root: string): Promise<Record<string, { size: number; mtimeMs: number }>> {
  const snap: Record<string, { size: number; mtimeMs: number }> = {};
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 目录不存在 = 空
    }
    for (const ent of entries) {
      const path = join(dir, ent.name);
      if (ent.isDirectory()) await walk(path);
      else {
        const info = await stat(path);
        snap[relative(root, path).split(sep).join("/")] = { size: info.size, mtimeMs: info.mtimeMs };
      }
    }
  }
  await walk(root);
  return snap;
}

// ---------------------------------------------------------------------------
// L1：纯函数（summarizeOutboxUnseen / renderOutboxLine）
// ---------------------------------------------------------------------------

describe("v0.10.6 E1 L1：发出未读纯函数（汇总/排序/截断/渲染）", () => {
  const NOW = 1_700_000_000_000;

  it("生产模块只保留流式 collector 与渲染函数，不导出无调用全量扫描入口", () => {
    expect(outboxModule).not.toHaveProperty("summarizeOutboxUnseen");
    expect(outboxModule).not.toHaveProperty("collectOutboxUnseen");
    expect(mailboxModule).not.toHaveProperty("scanMailboxForStatus");
  });

  it("outbox-status-empty-and-single：零值写「无」；单收件人 count/oldestTs 逐值", () => {
    const empty = summarizeOutboxUnseen("alice", [{ key: "bob", messages: [] }]);
    expect(empty).toEqual({ unseen: 0, recipients: [], totalRecipients: 0 });
    expect(renderOutboxLine(empty, NOW)).toBe("发出未读：无");
    expect(outboxPayloadOf(empty)).toEqual({ unseen: 0, recipients: [] });

    const single = summarizeOutboxUnseen("alice", [
      { key: "bob", messages: [msg("alice", "bob", NOW - 5 * 60_000), msg("alice", "bob", NOW - 30_000)] },
    ]);
    expect(single).toEqual({ unseen: 2, recipients: [{ to: "bob", count: 2, oldestTs: NOW - 5 * 60_000 }], totalRecipients: 1 });
    expect(renderOutboxLine(single, NOW)).toBe("发出未读：2 条——bob 2（最老 5 分钟前）");
    expect(outboxPayloadOf(single)).toEqual({
      unseen: 2,
      recipients: [{ to: "bob", count: 2, oldestTs: NOW - 5 * 60_000 }],
    });
  });

  it("outbox-status-text-json-render：多收件人最老升序 + 同刻字典序决胜 + 乱序写入，文本与 payload 双面", () => {
    const H2 = 2 * 3_600_000;
    const summary = summarizeOutboxUnseen("alice", [
      // bob：两条，最老 1 分钟前；数组内新行在前（乱序写入）
      { key: "bob", messages: [msg("alice", "bob", NOW - 5_000), msg("alice", "bob", NOW - 60_000)] },
      // dave：最老与 carol 同刻（2 小时前）——同刻按名称字典序，carol < dave
      { key: "dave", messages: [msg("alice", "dave", NOW - 30_000), msg("alice", "dave", NOW - H2)] },
      // carol：最老 2 小时前（全场最早，排第一）
      { key: "carol", messages: [msg("alice", "carol", NOW - H2)] },
      // 自己也是成员：主箱里 from=自己的消息照常计（收件人=箱主）
      { key: "alice", messages: [msg("alice", "alice", NOW)] },
      // 他人与系统消息：不进计数与收件人列表
      { key: "erin", messages: [msg("bob", "erin", NOW - H2), msg("system", "erin", NOW - H2)] },
    ]);
    expect(summary.unseen).toBe(6);
    expect(summary.totalRecipients).toBe(4);
    expect(summary.recipients.map((r) => r.to)).toEqual(["carol", "dave", "bob", "alice"]);
    expect(renderOutboxLine(summary, NOW)).toBe(
      "发出未读：6 条——carol 1（最老 2 小时前）、dave 2（最老 2 小时前）、bob 2（最老 1 分钟前）、alice 1（最老 刚刚）",
    );
    expect(outboxPayloadOf(summary)).toEqual({
      unseen: 6,
      recipients: [
        { to: "carol", count: 1, oldestTs: NOW - H2 },
        { to: "dave", count: 2, oldestTs: NOW - H2 },
        { to: "bob", count: 2, oldestTs: NOW - 60_000 },
        { to: "alice", count: 1, oldestTs: NOW },
      ],
    });
  });

  it("outbox-status-nine-recipients-truncate：9 人截 8 接「 等共 K 个收件人」；恰好 8 人不截；unseen 恒全量", () => {
    const boxes = Array.from({ length: 9 }, (_, i) => {
      const key = `r0${i + 1}`;
      const oldest = NOW - (9 - i) * 60_000; // r01 最老、r09 最新：截断必须留最老的 8 个
      const messages = [msg("alice", key, oldest)];
      for (let extra = 0; extra < i % 3; extra += 1) messages.push(msg("alice", key, oldest + 5_000 + extra));
      return { key, messages };
    });
    const nine = summarizeOutboxUnseen("alice", boxes);
    expect(nine.totalRecipients).toBe(9);
    expect(nine.recipients).toHaveLength(OUTBOX_RECIPIENT_LIMIT);
    expect(nine.recipients.map((r) => r.to)).toEqual(["r01", "r02", "r03", "r04", "r05", "r06", "r07", "r08"]);
    expect(nine.unseen).toBe(18); // 全量数：每收件人 1 + (i%3) 条，不随截断缩水
    expect(renderOutboxLine(nine, NOW)).toContain(" 等共 9 个收件人");
    expect(renderOutboxLine(nine, NOW)).not.toContain("r09");
    expect(outboxPayloadOf(nine).unseen).toBe(18);
    expect(outboxPayloadOf(nine).recipients).toHaveLength(8);

    const eight = summarizeOutboxUnseen("alice", Array.from({ length: 8 }, (_, i) => ({
      key: `r0${i + 1}`,
      messages: [msg("alice", `r0${i + 1}`, NOW - (8 - i) * 60_000)],
    })));
    expect(renderOutboxLine(eight, NOW)).not.toContain("等共");
    expect(eight.recipients.map((r) => r.to)).toEqual(["r01", "r02", "r03", "r04", "r05", "r06", "r07", "r08"]);
  });

  it("极端 oldestTs（0/负数/远未来/NaN）不抛，时长渲染降级（未知/天前）", () => {
    const summary = summarizeOutboxUnseen("alice", [
      { key: "bob", messages: [msg("alice", "bob", Number.NaN)] },
      { key: "carol", messages: [msg("alice", "carol", 0), msg("alice", "carol", -5)] },
      { key: "dave", messages: [msg("alice", "dave", NOW + 10 * 86_400_000)] },
    ]);
    expect(summary.unseen).toBe(4);
    const line = renderOutboxLine(summary, NOW);
    expect(line).toContain("发出未读：4 条");
    expect(line).toContain("（最老 未知）"); // NaN → relativeAge 非有限值降级
    expect(line).toMatch(/carol 2（最老 \d+ 天前）/); // 1970 纪元时刻 → 按天渲染
    expect(line).toContain("dave 1（最老 刚刚）"); // 未来时刻 → 刚刚（不抛、不为负）
  });
});

// ---------------------------------------------------------------------------
// L1：collectOutboxUnseen 经真实邮箱文件（状态矩阵与边界）
// ---------------------------------------------------------------------------

describe("v0.10.6 E2/E4 L1：发出未读只读采集（真实邮箱文件）", () => {
  it("outbox-status-queued-delivered-only：queued/delivered 计入（urgent/interrupt 元数据不影响状态真源）", async () => {
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", 1_000)); // queued
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", 2_000, { deliveredAt: 1_500 })); // delivered
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", 3_000, { urgent: true, interrupt: true })); // queued（元数据不改状态）
    const summary = await collectOutboxUnseen(stateRoot, "default", "alice", ["bob"]);
    expect(summary).toEqual({ unseen: 3, recipients: [{ to: "bob", count: 3, oldestTs: 1_000 }], totalRecipients: 1 });
  });

  it("outbox-status-held-and-injected-excluded：injected/read/discarded 不计；隔离区不读；拒收场景不计数", async () => {
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", 1_000, { consumedAt: 1_200 })); // injected
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", 2_000, { readAt: 2_500 })); // read
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", 3_000, { discardedAt: 3_500 })); // discarded
    // 隔离区：from=alice 的未读消息躺在 <bob>.held.jsonl——主箱口径不读（E2）
    await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
    await writeFile(
      join(stateRoot, "teams", "default", "inbox", "bob.held.jsonl"),
      `${JSON.stringify(msg("alice", "bob", 500))}\n`,
      "utf8",
    );
    // 拒收场景：B 的入站策略拒了 A 的消息——原消息未落 B 的主箱；回执帧 from=B 落 A 自己的箱
    const receiptFromBob = { ...msg("bob", "alice", 4_000), content: JSON.stringify({ type: "delivery-refused", messageId: "m-x" }) };
    await appendMailbox(stateRoot, "default", "alice", receiptFromBob);
    const summary = await collectOutboxUnseen(stateRoot, "default", "alice", ["bob", "alice"]);
    expect(summary).toEqual({ unseen: 0, recipients: [], totalRecipients: 0 });

    // E6 钉死：状态真源只用 messageStatusOf(message, false)——不带引擎拒收凭据时
    // 回执帧按印章态归并（queued），带凭据才是 refused；发出未读的纯读面不读凭据。
    const receiptFromCaller = { ...msg("alice", "bob", 7_000), content: receiptFromBob.content };
    expect(messageStatusOf(receiptFromCaller, false)).toBe("queued");
    expect(messageStatusOf(receiptFromCaller, false, true)).toBe("refused");
    await appendMailbox(stateRoot, "default", "bob", receiptFromCaller);
    const after = await collectOutboxUnseen(stateRoot, "default", "alice", ["bob"]);
    expect(after).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: 7_000 }], totalRecipients: 1 });
  });

  it("outbox-status-own-sender-only（L1 文件面）：from 他人与系统消息不进计数与收件人列表", async () => {
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", 1_000));
    await appendMailbox(stateRoot, "default", "bob", msg("carol", "bob", 500)); // 他人
    await appendMailbox(stateRoot, "default", "bob", msg("system", "bob", 250)); // 系统消息
    await appendMailbox(stateRoot, "default", "carol", msg("alice", "carol", 2_000, { readAt: 2_500 })); // 已读
    const forAlice = await collectOutboxUnseen(stateRoot, "default", "alice", ["bob", "carol"]);
    expect(forAlice).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: 1_000 }], totalRecipients: 1 });
    const forCarol = await collectOutboxUnseen(stateRoot, "default", "carol", ["bob", "carol"]);
    expect(forCarol).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: 500 }], totalRecipients: 1 });
  });

  it("outbox-status-member-read-failure-degrades（L1）：缺箱=空；邮箱路径被目录占用（读取错误）不抛、该成员贡献 0", async () => {
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", 1_000));
    await mkdir(join(stateRoot, "teams", "default", "inbox", "dave.jsonl"), { recursive: true }); // readFile 必失败（非 ENOENT）
    const summary = await collectOutboxUnseen(stateRoot, "default", "alice", ["ghost", "dave", "bob"]);
    expect(summary).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: 1_000 }], totalRecipients: 1 });
  });

  it("outbox-status-large-mailbox-bounded-equivalent：3000 行大邮箱与逐行参考扫描对拍，最老取首行（全量可见）", async () => {
    const TOTAL = 3_000;
    const lines: string[] = [];
    const messages: TeamMessage[] = [];
    for (let i = 0; i < TOTAL; i += 1) {
      const extra: Partial<TeamMessage> = {};
      if (i % 7 === 3) extra.readAt = 1;
      if (i % 11 === 5) extra.discardedAt = 1;
      if (i % 13 === 9) extra.consumedAt = 1;
      const from = i % 5 === 4 ? "carol" : "alice";
      const message = msg(from, "bob", 1_000 + i, extra);
      messages.push(message);
      lines.push(JSON.stringify(message));
    }
    await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
    await writeFile(join(stateRoot, "teams", "default", "inbox", "bob.jsonl"), lines.join("\n") + "\n", "utf8");
    // 参考扫描（测试侧独立实现，不复用生产过滤代码）
    const expectedRows = new Map<string, { count: number; oldestTs: number }>();
    let expectedUnseen = 0;
    for (const message of messages) {
      if (message.from !== "alice") continue;
      if (message.discardedAt !== undefined || message.readAt !== undefined || message.consumedAt !== undefined) continue;
      expectedUnseen += 1;
      const row = expectedRows.get("bob");
      if (row === undefined) expectedRows.set("bob", { count: 1, oldestTs: message.ts });
      else {
        row.count += 1;
        if (message.ts < row.oldestTs) row.oldestTs = message.ts;
      }
    }
    const quietRead = vi.spyOn(mailboxModule, "readMailboxQuiet");
    const collector = createOutboxUnseenCollector("alice");
    await scanMailboxQuiet(stateRoot, "default", "bob", (message) => collector.add("bob", message));
    const summary = collector.summary();
    expect(quietRead).not.toHaveBeenCalled(); // 生产 outbox 走有界流式扫描，不整箱读
    quietRead.mockRestore();
    expect(summary.unseen).toBe(expectedUnseen);
    expect(summary.unseen).toBeGreaterThan(1_000); // 真被统计到了，不是空跑
    expect(summary.recipients).toEqual([...expectedRows.values()].map((r) => ({ to: "bob", ...r })));
    expect(summary.recipients[0]!.oldestTs).toBe(1_000); // 首行即最老：扫描看到全文件，不是尾部窗口
  });

  it("outbox-status-readonly-no-audit-no-wake（L1）：坏行/拒帧邮箱前后快照一致；默认 readMailbox 同夹具落审计（对照）", async () => {
    const rejectedFrame = { ...msg("alice", "bob", 2_000), content: JSON.stringify({ type: "bogus-frame" }) };
    await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
    await writeFile(
      join(stateRoot, "teams", "default", "inbox", "bob.jsonl"),
      ["{not json", JSON.stringify(msg("alice", "bob", 1_000)), JSON.stringify(rejectedFrame)].join("\n") + "\n",
      "utf8",
    );
    const before = await dirSnapshot(workDir);
    const summary = await collectOutboxUnseen(stateRoot, "default", "alice", ["bob"]);
    // 白名单外具名帧从每个读取面剔除（§7.4-I3），坏行跳过——都计不进发出未读
    expect(summary).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: 1_000 }], totalRecipients: 1 });
    expect(await dirSnapshot(workDir)).toEqual(before); // 零写入：目录清单/字节/mtime 全一致

    // 对照（夹具有牙）：默认 readMailbox 形态会在读侧落两类审计——quiet 形态正是为此存在
    await readMailbox(stateRoot, "default", "bob");
    const engineText = await readFile(join(stateRoot, "logs", "engine.jsonl"), "utf8");
    expect(engineText).toContain('"event":"malformed-lines"');
    expect(engineText).toContain('"event":"frame-rejected"');
    expect(await dirSnapshot(workDir)).not.toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// L2：xc_overview view=status 真实入口（handleOverview）
// ---------------------------------------------------------------------------

describe("v0.10.6 E1–E4 L2：xc_overview view=status 的发出未读（真实入口）", () => {
  it("outbox-status-text-json-render（L2）：注册调用者的新增行与 outbox 负载逐值；既有字段不回归", async () => {
    await seedTeamWith(["alice", "bob"]);
    await appendMailbox(stateRoot, "default", "alice", msg("bob", "alice", AGE_30S));
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_90S));
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_30S));
    await appendMailbox(stateRoot, "default", "bob", msg("carol", "bob", AGE_30S));
    bindConn("conn-alice", "alice");

    const res = await view("conn-alice");
    expect(res.isError).toBeUndefined();
    const payload = payloadOf(res) as Record<string, unknown>;
    // 新增行：unread 行之后、格式逐值（最老 AGE_90S 渲染「1 分钟前」）
    const lines = textOf(res).split("\n");
    expect(lines[4]).toBe("unread: lead=0, alice=1, bob=3");
    expect(lines[5]).toBe("发出未读：2 条——bob 2（最老 1 分钟前）");
    expect(textOf(res).split("发出未读").length - 1).toBe(1); // 恰一行
    // outbox 负载：与文本同源同截断，unseen 恒全量数
    expect(payload["outbox"]).toEqual({ unseen: 2, recipients: [{ to: "bob", count: 2, oldestTs: AGE_90S }] });
    // 既有字段不回归（七态/unread/checkpoints/members/liveness 照旧）
    expect(payload["taskCounts"]).toMatchObject({ pending: 1, claimed: 0, in_progress: 0, blocked: 0, completed: 0, failed: 0, cancelled: 0 });
    expect(payload["unread"]).toEqual({ lead: 0, alice: 1, bob: 3 });
    expect(payload["checkpoints"]).toMatchObject({ lead: { ageMin: null }, alice: { ageMin: null }, bob: { ageMin: null } });
    // 无人离线时 offline 块按既有口径挂 null（offlineMembersMount：空清单+无钳制 → null）
    expect(payload["members"]).toEqual({ total: 3, offline: null });
    expect(payload["truncated"]).toBeUndefined();
  });

  it("无队或未注册：该行与 outbox 块都省略，视图其余部分不变", async () => {
    // 无队（未写 team.json）
    const noTeam = await view("conn-alice");
    expect(noTeam.isError).toBeUndefined();
    expect(textOf(noTeam)).toContain("team: (none)");
    expect(textOf(noTeam)).not.toContain("发出未读");
    expect(payloadOf(noTeam)).not.toHaveProperty("outbox");

    // 有队、未注册连接
    await seedTeamWith(["alice", "bob"]);
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_90S));
    const unregistered = await view("conn-nobody");
    expect(unregistered.isError).toBeUndefined();
    const payload = payloadOf(unregistered) as Record<string, unknown>;
    expect(textOf(unregistered)).not.toContain("发出未读");
    expect(payload).not.toHaveProperty("outbox");
    // 视图其余部分照旧（行序冻结的前五行齐全）
    const lines = textOf(unregistered).split("\n");
    expect(lines[0]).toBe("team: default | lead: lead | members: 3"); // 无人离线 → 无 offline 后缀（既有口径）
    expect(lines[4]).toBe("unread: lead=0, alice=0, bob=1");
    expect(payload["unread"]).toEqual({ lead: 0, alice: 0, bob: 1 });
  });

  it("outbox-status-own-sender-only（L2）：A、C 都发给 B——A 的 outbox 只含 A 的消息；B 查不到别人发给自己且尚未知的在途", async () => {
    await seedTeamWith(["alice", "bob", "carol"]);
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_90S));
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_30S));
    await appendMailbox(stateRoot, "default", "bob", msg("carol", "bob", AGE_30S));
    await appendMailbox(stateRoot, "default", "alice", msg("lead", "alice", AGE_30S));

    bindConn("conn-alice", "alice");
    const asAlice = await view("conn-alice");
    expect(payloadOf(asAlice)["outbox"]).toEqual({ unseen: 2, recipients: [{ to: "bob", count: 2, oldestTs: AGE_90S }] });

    bindConn("conn-bob", "bob");
    const asBob = await view("conn-bob");
    expect(payloadOf(asBob)["outbox"]).toEqual({ unseen: 0, recipients: [] });
    expect(textOf(asBob).split("\n")[5]).toBe("发出未读：无");
  });

  it("outbox-status-readonly-no-audit-no-wake（L2）：真实入口前后状态根快照一致、spawn 为零、重复查看零写入", async () => {
    await seedTeamWith(["alice", "bob", "carol"]);
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_90S));
    await appendMailbox(stateRoot, "default", "alice", msg("bob", "alice", AGE_30S));
    // 隔离区文件在场：纯读面不得枚举/读取它
    await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
    await writeFile(
      join(stateRoot, "teams", "default", "inbox", "bob.held.jsonl"),
      `${JSON.stringify(msg("alice", "bob", AGE_90S))}\n`,
      "utf8",
    );
    // engine.jsonl 预置一条事件：唤醒路径若被触发必写引擎事件（快照能抓到）
    await logEngineEvent(stateRoot, { event: "dispatch", teamId: "default", to: "bob", createdBy: "alice", taskId: "t-1" });
    bindConn("conn-alice", "alice");

    // 预热一次：让容量采样缓存落盘（既有行为，与发出未读无关），对账窗口从这之后起算
    const warm = await view("conn-alice");
    expect(warm.isError).toBeUndefined();
    const before = await dirSnapshot(workDir);
    spawnProbe.count = 0;

    const res = await view("conn-alice");
    expect(res.isError).toBeUndefined();
    expect(payloadOf(res)["outbox"]).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: AGE_90S }] });
    // 零写入：全树（邮箱/隔离区/注册表/team/engine 审计/容量缓存）清单、字节、mtime 一致
    expect(await dirSnapshot(workDir)).toEqual(before);
    // 零唤醒：无任何子进程被拉起（唤醒/spawn 都会出现在这里）
    expect(spawnProbe.count).toBe(0);
    // 重复查看：仍是零写入（拉取式观测无节流副作用）
    const again = await view("conn-alice");
    expect(again.isError).toBeUndefined();
    expect(await dirSnapshot(workDir)).toEqual(before);
    expect(spawnProbe.count).toBe(0);
  });

  it("outbox-status-bad-rows-and-rejected-frame-no-audit（L2）：其他成员箱坏行与拒帧零审计、零落盘", async () => {
    await seedTeamWith(["alice", "bob"]);
    bindConn("conn-alice", "alice");
    await view("conn-alice"); // 预热既有 capacity 缓存，对账窗口从此后开始
    const valid = msg("alice", "bob", AGE_90S);
    const rejected = { ...msg("alice", "bob", AGE_30S), content: JSON.stringify({ type: "bogus-frame" }) };
    await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
    await writeFile(
      join(stateRoot, "teams", "default", "inbox", "bob.jsonl"),
      [JSON.stringify(valid), "{not json", JSON.stringify(rejected)].join("\n") + "\n",
      "utf8",
    );
    const before = await dirSnapshot(workDir);
    const res = await view("conn-alice");
    expect(res.isError).toBeUndefined();
    expect(payloadOf(res)["outbox"]).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: AGE_90S }] });
    expect(await dirSnapshot(workDir)).toEqual(before);
    const engine = await readFile(join(stateRoot, "logs", "engine.jsonl"), "utf8").catch(() => "");
    expect(engine).not.toContain('"event":"malformed-lines"');
    expect(engine).not.toContain('"event":"frame-rejected"');
  });

  it("outbox-status-concurrent-half-line-no-audit（L2）：追加未完成的半行零审计、零落盘", async () => {
    await seedTeamWith(["alice", "bob"]);
    bindConn("conn-alice", "alice");
    await view("conn-alice");
    const valid = msg("alice", "bob", AGE_90S);
    await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
    await writeFile(
      join(stateRoot, "teams", "default", "inbox", "bob.jsonl"),
      JSON.stringify(valid) + '\n{"id":"unfinished"',
      "utf8",
    );
    const before = await dirSnapshot(workDir);
    const res = await view("conn-alice");
    expect(res.isError).toBeUndefined();
    expect(payloadOf(res)["outbox"]).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: AGE_90S }] });
    expect(await dirSnapshot(workDir)).toEqual(before);
    const engine = await readFile(join(stateRoot, "logs", "engine.jsonl"), "utf8").catch(() => "");
    expect(engine).not.toContain('"event":"malformed-lines"');
  });

  it("outbox-status-mailbox-bytes-unchanged（L2）：邮箱/隔离区/注册表/team/engine 字节与 mtime 不变，消息状态字段不变", async () => {
    await seedTeamWith(["alice", "bob", "carol"]);
    const seeded = [msg("alice", "bob", AGE_90S), msg("alice", "bob", AGE_30S, { deliveredAt: AGE_20S })];
    for (const message of seeded) await appendMailbox(stateRoot, "default", "bob", message);
    await appendMailbox(stateRoot, "default", "alice", msg("carol", "alice", AGE_30S));
    await logEngineEvent(stateRoot, { event: "claim", teamId: "default", taskId: "t-1", assignee: "bob", attempt: 1 });
    bindConn("conn-alice", "alice");

    const watched = [
      join(stateRoot, "teams", "default", "inbox", "alice.jsonl"),
      join(stateRoot, "teams", "default", "inbox", "bob.jsonl"),
      join(stateRoot, "teams", "default", "team.json"),
      join(stateRoot, "logs", "engine.jsonl"),
    ];
    const before = new Map<string, { size: number; mtimeMs: number }>();
    for (const path of watched) {
      const info = await stat(path);
      before.set(path, { size: info.size, mtimeMs: info.mtimeMs });
    }
    const res = await view("conn-alice");
    expect(res.isError).toBeUndefined();
    for (const path of watched) {
      const info = await stat(path);
      expect({ size: info.size, mtimeMs: info.mtimeMs }, path).toEqual(before.get(path));
    }
    // 消息状态字段不变：读回逐值对拍（deliveredAt 印章原样）
    const reread = await readMailbox(stateRoot, "default", "bob");
    expect(reread.map((m) => ({ id: m.id, from: m.from, ts: m.ts, deliveredAt: m.deliveredAt }))).toEqual(
      seeded.map((m) => ({ id: m.id, from: m.from, ts: m.ts, deliveredAt: m.deliveredAt })),
    );
    expect(payloadOf(res)["outbox"]).toEqual({ unseen: 2, recipients: [{ to: "bob", count: 2, oldestTs: AGE_90S }] });
  });

  it("outbox-status-member-read-failure-degrades（L2）：单箱真实读取异常不中止视图，其余字段完整", async () => {
    await seedTeamWith(["alice", "bob", "carol"]);
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_90S));
    await mkdir(join(stateRoot, "teams", "default", "inbox", "carol.jsonl"), { recursive: true });
    bindConn("conn-alice", "alice");
    const res = await view("conn-alice");
    expect(res.isError).toBeUndefined();
    const payload = payloadOf(res) as Record<string, unknown>;
    expect(payload["unread"]).toEqual({ lead: 0, alice: 0, bob: 1, carol: 0 });
    expect(payload["outbox"]).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: AGE_90S }] });
    expect(payload["checkpoints"]).toHaveProperty("carol");
  });

  it("outbox-status-scans-each-member-mailbox-once：status 的 unread/context/outbox 共用一次有界扫描，不走整箱 readMailbox", async () => {
    await seedTeamWith(["alice", "bob"]);
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_90S));
    bindConn("conn-alice", "alice");
    const readSpy = vi.spyOn(mailboxModule, "readMailbox");
    const res = await view("conn-alice");
    expect(res.isError).toBeUndefined();
    expect(payloadOf(res)["outbox"]).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: AGE_90S }] });
    expect(readSpy).not.toHaveBeenCalled(); // 旧实现会为 unread 与 outbox 各整箱读一次
    readSpy.mockRestore();
  });

  it("outbox-status-member-read-failure-degrades（L2）：坏行/超长行/缺箱下仍返回完整 status（复看零写入）", async () => {
    await seedTeamWith(["alice", "bob", "carol"]);
    const bigValid = { ...msg("alice", "bob", AGE_30S), content: "x".repeat(1_000_000) }; // 超长但可解析
    const lines = [
      "{not json", // 坏行（既有 readMailbox 口径：跳过）
      JSON.stringify(msg("alice", "bob", AGE_90S)),
      JSON.stringify(bigValid),
      "y".repeat(1_000_000), // 超长且不可解析 → 坏行
    ];
    await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
    await writeFile(join(stateRoot, "teams", "default", "inbox", "bob.jsonl"), lines.join("\n") + "\n", "utf8");
    // carol 无邮箱文件（缺箱 = 空）；alice 自己的箱正常
    await appendMailbox(stateRoot, "default", "alice", msg("bob", "alice", AGE_30S));
    bindConn("conn-alice", "alice");

    // 预热一次：既有 unread 路径对坏行的汇总审计（60s 窗节流）在这次落盘；
    // 发出未读路径（quiet 读）前后都不写——对账窗口从这之后起算。
    const warm = await view("conn-alice");
    expect(warm.isError).toBeUndefined();
    const before = await dirSnapshot(workDir);

    const res = await view("conn-alice");
    expect(res.isError).toBeUndefined();
    const payload = payloadOf(res) as Record<string, unknown>;
    // 完整 status：既有字段都在（unread 对每个成员都留键，缺箱的 carol=0），坏行没有拖垮视图
    expect(payload["taskCounts"]).toMatchObject({ pending: 1 });
    expect(payload["unread"]).toEqual({ lead: 0, alice: 1, bob: 2, carol: 0 });
    expect(payload["checkpoints"]).toHaveProperty("bob");
    // outbox：坏行/不可解析行不计，可解析的超长行照常计（AGE_30S 的 bigValid 与
    // AGE_90S 的小行都 from=alice）——缺箱的 carol 贡献 0
    expect(payload["outbox"]).toEqual({ unseen: 2, recipients: [{ to: "bob", count: 2, oldestTs: AGE_90S }] });
    expect(textOf(res).split("\n")[5]).toBe("发出未读：2 条——bob 2（最老 1 分钟前）");
    // 复看零写入（含既有路径的坏行审计已被 60s 窗节流）
    expect(await dirSnapshot(workDir)).toEqual(before);
  });

  it("并发追加下仍能返回；追加落定后计数可见", async () => {
    await seedTeamWith(["alice", "bob"]);
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_90S));
    bindConn("conn-alice", "alice");

    const appending = appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_30S));
    const mid = await view("conn-alice"); // 追加进行中：不抛、不坏
    expect(mid.isError).toBeUndefined();
    await appending;
    const after = await view("conn-alice");
    expect(payloadOf(after)["outbox"]).toEqual({ unseen: 2, recipients: [{ to: "bob", count: 2, oldestTs: AGE_90S }] });
  });

  it("预算降级：发出未读与 unread 同级留名（droppedSections 固定序含 outbox）", async () => {
    await seedTeamWith(["alice", "bob"]);
    await appendMailbox(stateRoot, "default", "bob", msg("alice", "bob", AGE_90S));
    bindConn("conn-alice", "alice");

    const res = await view("conn-alice", { XC_INJECT_ITEM_CHARS: "50", XC_INJECT_TOTAL_CHARS: "260" });
    const payload = payloadOf(res) as { truncated?: { droppedSections: string[] }; outbox?: unknown };
    const text = textOf(res);
    expect(text).toContain("字符预算截断"); // 降级标记在场
    expect(text).not.toContain("发出未读：1 条"); // 全量行不出现（该预算下降级/截去）
    // outbox 负载不随文本降级缩水（与 unread 的 payload 口径一致：负载仍是事实）
    expect(payload.outbox).toEqual({ unseen: 1, recipients: [{ to: "bob", count: 1, oldestTs: AGE_90S }] });
    expect(payload.truncated).toBeDefined();
    const dropped = payload.truncated!.droppedSections;
    expect(dropped).toContain("unread");
    expect(dropped).toContain("outbox");
    expect(dropped.indexOf("unread")).toBeLessThan(dropped.indexOf("outbox"));
  });
});
