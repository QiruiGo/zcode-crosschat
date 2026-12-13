/** v0.10.8-04：工具边界的可行动未读提醒，真实 MCP 入口与只读/噪音对抗。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { pendingInterruptNotice } from "./server.js";
import { identityStore } from "./identity.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import { appendMailbox, createMessage } from "../core/mailbox.js";
import { engineLogFile, inboxFile, sessionsDir } from "../core/paths.js";
import { readSession, writeSession } from "../core/registry.js";
import type { TeamMessage } from "../core/types.js";

let root: string;
let stateRoot: string;
let client: Client;
let closeClient: () => Promise<void>;
let turnStart: number;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "xc-v0108-actionable-"));
  stateRoot = join(root, ".crosschat");
  turnStart = Date.now() - 10_000;
  const team = newTeamState({ teamId: "default", founderKey: "a", now: turnStart - 30_000 });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "worker", joinedAt: turnStart - 30_000, lastSeen: turnStart },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: turnStart - 30_000, lastSeen: turnStart },
  );
  await writeTeam(stateRoot, team);
  identityStore.bind("__stdio__", {
    sessionKey: "xc:default:a", teamId: "default", name: "a", agentKey: "a",
    sessionId: "sess_a", role: "worker", boundAt: turnStart,
  });
  await writeSession(stateRoot, {
    sessionId: "sess_a", cwd: root, startedAt: turnStart - 30_000, lastSeen: turnStart,
    pid: process.pid, liveness: "running", livenessTs: turnStart, lastTurnTs: turnStart,
  });
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: join(root, "peers"), XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
  }, { decoratePendingNotices: true });
  client = connection.client;
  closeClient = connection.close;
});

afterEach(async () => {
  await closeClient();
  identityStore.unbind("__stdio__");
  rmSync(root, { recursive: true, force: true });
  rmSync(join(root, "peers"), { recursive: true, force: true });
});

function message(id: string, content: string, ts: number, extra: Partial<TeamMessage> = {}): TeamMessage {
  return { ...createMessage("b", "a", content, extra), id, ts };
}

function dispatchMessage(id: string, text: string, ts: number, taskId: string): TeamMessage {
  return message(id, JSON.stringify({ type: "task-assignment", taskId, title: text, prompt: text }), ts, { taskId });
}

async function seed(messages: TeamMessage[]): Promise<void> {
  for (const entry of messages) await appendMailbox(stateRoot, "default", "a", entry);
}

function lastText(result: Awaited<ReturnType<typeof callTool>>): string {
  return String(result.content[result.content.length - 1]?.text ?? "");
}

function actionablePayload(result: Awaited<ReturnType<typeof callTool>>): Record<string, unknown> | undefined {
  for (const block of result.content) {
    if (block.type !== "text" || typeof block.text !== "string") continue;
    try {
      const value = JSON.parse(block.text) as Record<string, unknown>;
      if (value["pendingActionable"] !== undefined) return value["pendingActionable"] as Record<string, unknown>;
    } catch { /* summary text */ }
  }
  return undefined;
}

async function callWithSession(lastTurnTs: number | undefined): Promise<Awaited<ReturnType<typeof callTool>>> {
  const record = (await readSession(stateRoot, "sess_a"))!;
  await writeSession(stateRoot, { ...record, lastTurnTs });
  return callTool(client, "xc_overview", { view: "team" });
}

describe("v0.10.8-04：真实 MCP 入口", () => {
  it("回合中途新到派单：下一次工具调用尾部一行提醒，按回合起点分组", async () => {
    await seed([
      message("old", "urgent old", turnStart - 1_000, { urgent: true }),
      dispatchMessage("new", "new dispatch", turnStart + 1_000, "t-new"),
    ]);
    const result = await callTool(client, "xc_dispatch", { to: "b", title: "next", prompt: "work" });
    expect(result.isError).toBeFalsy();
    expect(lastText(result)).toContain("可行动未读");
    expect(lastText(result)).toContain("本回合新到 1");
    expect(lastText(result)).toContain("之前遗留 1");
    expect(lastText(result)).not.toContain("\n");
    expect(actionablePayload(result)).toEqual({ total: 2, currentTurn: 1, earlier: 1, interrupt: 0 });
  });

  it("读完邮箱后提醒消失，后续工具结果不残留", async () => {
    await seed([dispatchMessage("new", "new dispatch", turnStart + 1_000, "t-new")]);
    expect(lastText(await callTool(client, "xc_dispatch", { to: "b", title: "before", prompt: "work" }))).toContain("可行动未读");
    expect((await callTool(client, "xc_read", { scope: "inbox" })).isError).toBeFalsy();
    const result = await callTool(client, "xc_dispatch", { to: "b", title: "after", prompt: "work" });
    expect(JSON.stringify(result)).not.toContain("可行动未读");
    expect(actionablePayload(result)).toBeUndefined();
  });

  it("普通聊天不触发；completed 回执与审批门控请求也不是可行动未读", async () => {
    await seed([
      message("chat", "hello", turnStart + 1),
      message("done", JSON.stringify({ type: "task-receipt", status: "completed", taskId: "t-done" }), turnStart + 2),
      message("gate", JSON.stringify({ type: "tool_request", requestId: "r", tool: "x", reason: "y" }), turnStart + 3, { urgent: true }),
    ]);
    const result = await callTool(client, "xc_dispatch", { to: "b", title: "quiet", prompt: "work" });
    expect(JSON.stringify(result)).not.toContain("可行动未读");
    expect(actionablePayload(result)).toBeUndefined();
  });
});

describe("v0.10.8-04：范围、兼容与只读对抗", () => {
  it("撤令与 blocked 回执计入；普通 in_progress 回执不计入", async () => {
    await seed([
      message("withdraw", JSON.stringify({ type: "withdrawal-notice", messageIds: ["x"] }), turnStart + 1),
      message("blocked", JSON.stringify({ type: "task-receipt", status: "blocked", taskId: "t-b" }), turnStart + 2),
      message("progress", JSON.stringify({ type: "task-receipt", status: "in_progress", taskId: "t-p" }), turnStart + 3),
    ]);
    const result = await callTool(client, "xc_overview", { view: "team" });
    expect(result.isError).toBeFalsy();
    expect(lastText(result)).toContain("可行动未读共 2 条");
    expect(actionablePayload(result)).toMatchObject({ total: 2, currentTurn: 2, earlier: 0 });
  });

  it("interrupt/steer 保留原提示前缀与 pendingInterrupt，只追加一个可行动块", async () => {
    await seed([
      message("int", "interrupt", turnStart + 1, { interrupt: true }),
      message("steer", "steer", turnStart - 1, { steer: true } as Partial<TeamMessage>),
    ]);
    const result = await callTool(client, "xc_overview", { view: "team" });
    expect(result.content).toHaveLength(3);
    expect(lastText(result).startsWith(pendingInterruptNotice(2))).toBe(true);
    expect(lastText(result)).toContain("可行动未读共 2 条");
    expect(lastText(result)).not.toContain("\n");
    expect(toolPayload(result)).toMatchObject({ pendingInterrupt: 2, pendingActionable: { total: 2, interrupt: 2 } });
  });

  it("大量消息仍只追加一行，分组计数不丢失", async () => {
    await seed(Array.from({ length: 100 }, (_, index) => dispatchMessage(`m-${index}`, "dispatch", turnStart + (index % 2), `t-${index}`)));
    const result = await callTool(client, "xc_overview", { view: "team" });
    expect(result.content).toHaveLength(3);
    expect(lastText(result)).not.toContain("\n");
    expect(actionablePayload(result)).toMatchObject({ total: 100, currentTurn: 50, earlier: 50 });
  });

  it("提示读取是只读观测：邮箱、团队与审计字节均不变", async () => {
    await seed([dispatchMessage("new", "dispatch", turnStart + 1, "t-new")]);
    const files = [inboxFile(stateRoot, "default", "a"), join(stateRoot, "teams", "default", "team.json"), engineLogFile(stateRoot)];
    const before = files.map((file) => existsSync(file) ? readFileSync(file) : undefined);
    const result = await callTool(client, "xc_overview", { view: "team" });
    expect(actionablePayload(result)).toMatchObject({ total: 1 });
    expect(readFileSync(inboxFile(stateRoot, "default", "a"))).toEqual(before[0]);
    expect(readFileSync(join(stateRoot, "teams", "default", "team.json"))).toEqual(before[1]);
    // 引擎日志：旧内容按 Buffer 逐字节前缀比较（旧内容含多字节字符时，把 Buffer 的
    // length 当 utf8 字符串下标 slice 会多切掉新增部分的头部），新增部分单独检查。
    const afterLog = existsSync(engineLogFile(stateRoot)) ? readFileSync(engineLogFile(stateRoot)) : undefined;
    const prevLog = before[2];
    const appended = (() => {
      if (afterLog === undefined) return Buffer.alloc(0);
      if (prevLog === undefined) return afterLog;
      expect(afterLog.subarray(0, prevLog.length).equals(prevLog)).toBe(true);
      return afterLog.subarray(prevLog.length);
    })();
    const appendedText = appended.toString("utf8");
    expect(appendedText).not.toContain('"event":"message"');
    expect(appendedText).not.toContain('"event":"wake');
  });

  it("带 taskId 的普通聊天不触发提醒（含引擎附加 taskId 场景）", async () => {
    await seed([message("chat-task", "普通聊天", turnStart + 1, { taskId: "t-chat" })]);
    const result = await callTool(client, "xc_overview", { view: "team" });
    expect(JSON.stringify(result)).not.toContain("可行动未读");
    expect(actionablePayload(result)).toBeUndefined();
  });

  it("lastTurnTs 缺失时全部归之前遗留；等于起点不算新到；压缩后新起点重置分组", async () => {
    await seed([message("old", "old", turnStart - 1, { urgent: true }), message("equal", "equal", turnStart, { urgent: true })]);
    expect(actionablePayload(await callWithSession(undefined))).toEqual({ total: 2, currentTurn: 0, earlier: 2, interrupt: 0 });
    expect(actionablePayload(await callWithSession(turnStart))).toEqual({ total: 2, currentTurn: 0, earlier: 2, interrupt: 0 });
    const compacted = turnStart + 10_000;
    await seed([message("new", "new", compacted + 1, { urgent: true })]);
    expect(actionablePayload(await callWithSession(compacted))).toEqual({ total: 3, currentTurn: 1, earlier: 2, interrupt: 0 });
  });

  it("坏行单独披露；与可行动未读同箱时同时给出准确计数和坏行数", async () => {
    mkdirSync(sessionsDir(stateRoot), { recursive: true });
    writeFileSync(inboxFile(stateRoot, "default", "a"), '{broken urgent line\n');
    const onlyBad = await callTool(client, "xc_overview", { view: "team" });
    expect(lastText(onlyBad)).toContain("邮箱有 1 条坏行");
    expect(actionablePayload(onlyBad)).toBeUndefined();
    // 纯坏行场景的 JSON 面与混合场景口径一致：附 malformedLines、不写 pendingActionable。
    expect(toolPayload(onlyBad)).toMatchObject({ malformedLines: 1 });
    expect(toolPayload(onlyBad)["pendingActionable"]).toBeUndefined();
    expect((await callTool(client, "xc_overview", { view: "status" })).isError).toBeFalsy();
    await seed([message("urgent", "urgent", turnStart + 1, { urgent: true })]);
    const mixed = await callTool(client, "xc_overview", { view: "team" });
    expect(lastText(mixed)).toContain("可行动未读共 1 条");
    expect(lastText(mixed)).toContain("邮箱有 1 条坏行");
    expect(toolPayload(mixed)).toMatchObject({ pendingActionable: { total: 1 }, malformedLines: 1 });
  });
});
