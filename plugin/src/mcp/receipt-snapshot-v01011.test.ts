import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, connectToolClient, toolPayload } from "../test-setup/mcp-client.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ToolResult } from "./protocol.js";
import { renderMessage, renderDeliveryOutcome, renderReport, wakeReceiptFailurePhrase } from "./render.js";
import { mailboxOnlyNote } from "../engine/wake.js";
import {
  renderCancel,
  renderDeliveryOutcome as renderTeamDeliveryOutcome,
  renderIdle,
  renderLeadTransfer,
} from "./tools-team.js";
import { readMailbox } from "../core/mailbox.js";
import { writeSession } from "../core/registry.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import { identityStore } from "./identity.js";

const wakeSpawns = vi.hoisted(() => ({ count: 0 }));
vi.mock("../engine/resume-cli.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/resume-cli.js")>();
  return {
    ...actual,
    spawnResume: (...args: Parameters<typeof actual.spawnResume>) => {
      wakeSpawns.count += 1;
      return actual.spawnResume(...args);
    },
  };
});

let roots: string[];
let root: string;
let stateRoot: string;
let client: Client;
let closeClient: (() => Promise<void>) | undefined;

async function openFixture(): Promise<void> {
  root = await mkdtemp(join(tmpdir(), "xc-receipt-snapshot-"));
  roots.push(root);
  stateRoot = join(root, ".crosschat");
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess-a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess-b", role: "worker", joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const sessionId of ["sess-a", "sess-b"]) {
    await writeSession(stateRoot, { sessionId, cwd: root, startedAt: now, lastSeen: now });
  }
  const connection = await connectToolClient({
    stateRoot,
    workspace: root,
    env: { XC_MESSAGING_DIR: join(root, "peers"), XC_WAKE_ENABLED: "false" },
  });
  client = connection.client;
  closeClient = connection.close;
  as("a");
}

beforeEach(async () => {
  roots = [];
  wakeSpawns.count = 0;
  await openFixture();
});

afterEach(async () => {
  await closeClient?.();
  identityStore.unbind("__stdio__");
  for (const dir of roots) await rm(dir, { recursive: true, force: true });
});

function as(name: "a" | "b"): void {
  identityStore.unbind("__stdio__");
  identityStore.bind("__stdio__", {
    sessionKey: `xc:default:${name}`,
    teamId: "default",
    name,
    agentKey: name,
    sessionId: `sess-${name}`,
    role: name === "a" ? "peer" : "worker",
    boundAt: Date.now(),
  });
}

function textOf(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

function taskIdOf(result: ToolResult): string {
  return String(toolPayload(result).taskId);
}

function attemptIdOf(result: ToolResult): string {
  return String(toolPayload(result).attemptId);
}

function expectNoDeliveryClaim(text: string): void {
  for (const phrase of ["已送达", "已消费", "未送达", "delivered"]) {
    expect(text).not.toContain(phrase);
  }
}

async function runDisabledPair(): Promise<{ messages: number; wakes: number }> {
  const before = await readMailbox(stateRoot, "default", "b");
  const relay = await callTool(client, "xc_relay", { to: "b", msg: "回执快照" });
  const dispatch = await callTool(client, "xc_dispatch", { to: "b", title: "回执快照", prompt: "取走并查状态", acceptance: "状态为 read" });
  expect(relay.isError).toBeFalsy();
  expect(dispatch.isError).toBeFalsy();
  const after = await readMailbox(stateRoot, "default", "b");
  for (const result of [relay, dispatch]) {
    const note = String(toolPayload(result).note);
    expect(note).toContain("已落邮箱、本次未唤醒");
    expect(note).toContain('xc_read({scope:"mail", id, statusOnly:true})');
    expect(note).not.toContain("仅落邮箱");
    expect(note).not.toContain("本次未确认唤醒");
    expect(note).not.toContain("看门狗仍会补醒");
    expectNoDeliveryClaim(note);
  }
  const line = textOf(relay);
  for (const phrase of ["已落邮箱", "未唤醒", "pull 兜底"]) {
    expect(line.split(phrase).length - 1).toBeLessThanOrEqual(1);
  }
  expect(line).toContain('xc_read({scope:"mail", id, statusOnly:true})');
  expectNoDeliveryClaim(line);
  expect(toolPayload(dispatch).messageId).toEqual(expect.any(String));
  return { messages: after.length - before.length, wakes: wakeSpawns.count };
}

describe("v0.10.11-05 receipt snapshot", () => {
  it("real MCP entry: the same disabled-wake operations have stable message and zero-wake deltas", async () => {
    const first = await runDisabledPair();
    expect(first).toEqual({ messages: 2, wakes: 0 });

    await closeClient?.();
    identityStore.unbind("__stdio__");
    wakeSpawns.count = 0;
    await openFixture();
    const second = await runDisabledPair();
    expect(second).toEqual(first);
  });

  it("real MCP entry: explicit mailbox relay and dispatch state facts without next-step promises", async () => {
    const relay = await callTool(client, "xc_relay", { to: "b", msg: "显式邮箱", delivery: "mailbox" });
    const dispatch = await callTool(client, "xc_dispatch", { to: "b", title: "显式邮箱", prompt: "不唤醒", acceptance: "mailbox", delivery: "mailbox" });
    for (const result of [relay, dispatch]) {
      expect(result.isError).toBeFalsy();
      const note = String(toolPayload(result).note);
      expect(note).toContain("本次只落邮箱、不尝试唤醒");
      expect(note).toContain('xc_read({scope:"mail", id, statusOnly:true})');
      expect(note).not.toContain("看门狗仍会补醒");
      expect(note).not.toContain("回合一结束");
      expectNoDeliveryClaim(note);
    }
    expect(wakeSpawns.count).toBe(0);
  });

  it("inbox consumption does not rewrite the receipt; statusOnly reports read and both stamps", async () => {
    const dispatch = await callTool(client, "xc_dispatch", { to: "b", title: "取件核验", prompt: "读走", acceptance: "read" });
    const messageId = String(toolPayload(dispatch).messageId);
    expect(toolPayload(dispatch).messageId).toEqual(expect.any(String));
    const receiptBefore = textOf(dispatch);
    as("b");
    const inbox = await callTool(client, "xc_read", { scope: "inbox" });
    expect(inbox.content.map((block) => block.text).join("\n")).toContain("task-assignment");
    as("a");
    const status = await callTool(client, "xc_read", { scope: "mail", id: messageId, statusOnly: true });
    expect(status.isError).toBeFalsy();
    expect(textOf(status)).toContain("read");
    expect(toolPayload(status)["stamps"]).toMatchObject({ readAt: expect.any(Number), consumedAt: expect.any(Number) });
    expect((toolPayload(status)["stamps"] as { readAt: number }).readAt).toBeGreaterThan(0);
    expect((toolPayload(status)["stamps"] as { consumedAt: number }).consumedAt).toBeGreaterThan(0);
    const raw = await readFile(join(stateRoot, "teams", "default", "inbox", "b.jsonl"), "utf8");
    const row = JSON.parse(raw.trim()) as Record<string, unknown>;
    expect(row["readAt"]).toEqual(expect.any(Number));
    expect(row["consumedAt"]).toEqual(expect.any(Number));
    expect(row["readAt"]).toBeGreaterThan(0);
    expect(row["consumedAt"]).toBeGreaterThan(0);
    expect(textOf(dispatch)).toBe(receiptBefore);
  });

  it("duplicate dispatch and non-terminal report without receipt omit messageId", async () => {
    const args = { to: "b", title: "重复票", prompt: "不重建", acceptance: "duplicate" } as const;
    const first = await callTool(client, "xc_dispatch", args);
    const duplicate = await callTool(client, "xc_dispatch", args);
    expect(toolPayload(duplicate).delivered).toBe("duplicate");
    expect(toolPayload(duplicate)).not.toHaveProperty("messageId");
    as("b");
    const claim = await callTool(client, "xc_claim", { taskId: taskIdOf(first) });
    const progress = await callTool(client, "xc_report", { taskId: taskIdOf(first), attemptId: attemptIdOf(claim), status: "in_progress" });
    expect(toolPayload(progress)).not.toHaveProperty("messageId");
    expect((await readMailbox(stateRoot, "default", "a")).length).toBe(0);
  });

  it("completed report returns its delivered receipt messageId", async () => {
    const dispatch = await callTool(client, "xc_dispatch", { to: "b", title: "回报核验", prompt: "完成", acceptance: "回执" });
    as("b");
    const claim = await callTool(client, "xc_claim", { taskId: taskIdOf(dispatch) });
    const attemptId = attemptIdOf(claim);
    await callTool(client, "xc_report", { taskId: taskIdOf(dispatch), attemptId, status: "in_progress" });
    await writeFile(join(root, "result.txt"), "ok");
    const report = await callTool(client, "xc_report", {
      taskId: taskIdOf(dispatch),
      attemptId,
      status: "completed",
      result: "ok",
      evidence: [{ path: join(root, "result.txt") }],
    });
    expect(report.isError, textOf(report)).toBeFalsy();
    expect(toolPayload(report).messageId).toEqual(expect.any(String));
    expect((await readMailbox(stateRoot, "default", "a")).some((message) => message.id === toolPayload(report).messageId)).toBe(true);
  });

  it("relay renders one complete explanation for all four note shapes", () => {
    const reason = mailboxOnlyNote("capacity-red: 内存容量预警（free 1GiB）——不 spawn 无头回合，消息留邮箱，冷却 120s");
    const cases = [
      { note: reason, once: true },
      { note: "target has no sessionId on file", once: false },
      { note: "delivery=mailbox：本次只落邮箱、不尝试唤醒", once: false },
      { note: undefined, once: false },
    ];
    for (const { note, once } of cases) {
      const line = renderMessage("1a2b3c4d5e6f", "a", "b", "mailbox", note);
      expect(line).toContain("已落邮箱、本次未唤醒");
      expect(line.split("已落邮箱").length - 1).toBe(1);
      expect(line.split("未唤醒").length - 1).toBe(1);
      expect(line.split("pull 兜底").length - 1).toBeLessThanOrEqual(1);
      if (once) {
        expect(line).toContain("capacity-red");
        expect(line).toContain('xc_read({scope:"mail", id, statusOnly:true})');
      }
      expectNoDeliveryClaim(line);
    }
  });

  it("real wake reasons state only current facts without duplicating pull guidance", () => {
    const reasons = [
      "recipient-turn-running: 目标会话回合进行中",
      "member-state:provisioning: 目标成员供给中（resume 会与 app-server 持有并发，V5 未验证区），只入箱不唤醒（DESIGN-V0.2 §6.3/§7.3.3）",
      "member-compacting: lead 正在对该成员执行上下文压缩（xc_team compact，app-server 代写中），只入箱不唤醒",
      "capacity-red: 内存容量预警（free 1GiB）——不 spawn 无头回合，消息留邮箱，冷却 120s",
      "spawn-failed: boom（消息留邮箱）",
      "inflight-nonce: 注册表锁竞争，疑似已有在途唤醒，不重复 --resume（消息留邮箱）",
      "steer 终止失败（pid 4242 仍在存活）——未发起新回合（避免同会话并发 --resume），纠偏留在邮箱",
    ];
    for (const reason of reasons) {
      const line = renderMessage("1a2b3c4d5e6f", "a", "b", "mailbox", mailboxOnlyNote(reason));
      expect(line.split("已落邮箱").length - 1).toBe(1);
      expect(line.split("未唤醒").length - 1).toBe(1);
      expect(line.split("pull 兜底").length - 1).toBeLessThanOrEqual(1);
      for (const promise of ["补醒", "自动补投", "照常唤醒", "可重试", "后重新判定"]) expect(line).not.toContain(promise);
      expectNoDeliveryClaim(line);
    }
  });

  it("ordinary terminal report mailbox line states the current mailbox fact", () => {
    const line = renderReport("t1", "completed", "a", "mailbox");
    expect(line).toContain("回执已入 a 的邮箱、本次未唤醒");
    expect(line).not.toContain("receipt sent to");
    expectNoDeliveryClaim(line);
  });

  it("notification outcomes match byte for byte and expose the failure third state", () => {
    const failure = { startConfirmed: false, wakeFailureSeen: true, failureEvidence: "sessionNotFound" };
    const phrase = wakeReceiptFailurePhrase(failure)!;
    expect(renderDeliveryOutcome("wake", false, failure)).toBe(phrase);
    expect(renderTeamDeliveryOutcome("wake", false, failure)).toBe(phrase);
    for (const line of [
      renderIdle("a", "b", "wake", false, failure),
      renderCancel("t1", "a", "b", "wake", false, failure),
      renderLeadTransfer("a", "b", "wake", false, [], failure),
    ]) {
      expect(line).toContain("唤醒失败");
      expect(line).toContain("sessionNotFound");
      expect(line).not.toContain("已发起唤醒");
    }
    expect(renderDeliveryOutcome("mailbox", undefined, failure)).toBe("已落邮箱、本次未唤醒（投递时刻的状态，pull 兜底）");
  });
});
