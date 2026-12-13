import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { makeTask, newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { appendMailbox, createMessage, readMailbox } from "../core/mailbox.js";
import { engineLogFile } from "../core/paths.js";
import { writeSession } from "../core/registry.js";
import { renderTeamEnvelope } from "../core/peerenvelope.js";
import type { TeamMessage } from "../core/types.js";
import type { ToolDeps } from "./core.js";

let root: string;
let stateRoot: string;
let peerRoot: string;
let client: Client;
let closeClient: () => Promise<void>;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "xc-v0108-density-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = mkdtempSync(join(tmpdir(), "xc-v0108-density-peers-"));
  env = { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off", XC_INJECT_ITEM_CHARS: "4000", XC_INJECT_TOTAL_CHARS: "64000" };
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const sid of ["sess_a", "sess_b"]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  }
  await connect();
});

afterEach(async () => {
  await closeClient();
  identityStore.unbind("__stdio__");
  rmSync(root, { recursive: true, force: true });
  rmSync(peerRoot, { recursive: true, force: true });
});

async function connect(): Promise<void> {
  const deps: ToolDeps = { stateRoot, workspace: root, env };
  const connection = await connectToolClient(deps);
  client = connection.client;
  closeClient = connection.close;
  identityStore.bind("__stdio__", {
    sessionKey: "xc:default:a", teamId: "default", name: "a", agentKey: "a",
    sessionId: "sess_a", role: "peer", boundAt: Date.now(),
  });
}

function as(name: "a" | "b"): void {
  identityStore.unbind("__stdio__");
  identityStore.bind("__stdio__", {
    sessionKey: `xc:default:${name}`, teamId: "default", name, agentKey: name,
    sessionId: `sess_${name}`, role: name === "a" ? "peer" : "worker", boundAt: Date.now(),
  });
}

function events(): Array<Record<string, unknown>> {
  if (!existsSync(engineLogFile(stateRoot))) return [];
  return readFileSync(engineLogFile(stateRoot), "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function dispatch(title: string): Promise<string> {
  as("a");
  const result = await callTool(client, "xc_dispatch", { to: "b", title, prompt: `做 ${title}` });
  expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
  return toolPayload(result)["taskId"] as string;
}

async function claimAndStart(taskId: string): Promise<string> {
  as("b");
  const claim = await callTool(client, "xc_claim", { taskId });
  expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();
  const attemptId = toolPayload(claim)["attemptId"] as string;
  const started = await callTool(client, "xc_report", { taskId, attemptId, status: "in_progress" });
  expect(started.isError, JSON.stringify(toolPayload(started))).toBeFalsy();
  return attemptId;
}

async function evidenceFiles(): Promise<Array<{ path: string; note: string }>> {
  const files: Array<{ path: string; note: string }> = [];
  for (let i = 0; i < 3; i += 1) {
    const path = join(root, `evidence-${i}.txt`);
    writeFileSync(path, `evidence payload ${i}\n`, "utf8");
    files.push({ path, note: `第 ${i} 份验证材料：${"详细背景与核对说明".repeat(30)}` });
  }
  return files;
}

async function complete(taskId: string, note?: string): Promise<void> {
  const attemptId = await claimAndStart(taskId);
  as("b");
  const result = await callTool(client, "xc_report", {
    taskId, attemptId, status: "completed", result: "全部验证通过",
    evidence: await evidenceFiles(), ...(note === undefined ? {} : { note }),
  });
  expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
}

async function inbox(): Promise<{ payload: Record<string, unknown>; text: string; envelope: string }> {
  as("a");
  const result = await callTool(client, "xc_read", { scope: "inbox" });
  expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
  const texts = (result.content ?? []).map((item) => (item as { text?: string }).text ?? "");
  return { payload: toolPayload(result), text: texts.join("\n"), envelope: texts.slice(2).join("\n\n") };
}

describe("v0.10.8-03：回执密度", () => {
  it("同任务回执+relay 合并一块、逐条有头、信息不丢；附 note 不增加消息条数", async () => {
    const baselineId = await dispatch("基线单");
    await complete(baselineId);
    expect((await readMailbox(stateRoot, "default", "a")).filter((message) => message.taskId === baselineId)).toHaveLength(1);
    await inbox();

    const taskId = await dispatch("带说明单");
    await complete(taskId, "迁移已核对；下一步只补索引，不要重跑导入。");
    expect((await readMailbox(stateRoot, "default", "a")).filter((message) => message.taskId === taskId)).toHaveLength(1);
    const receipt = (await readMailbox(stateRoot, "default", "a")).find((message) => message.taskId === taskId)!;
    expect(JSON.parse(receipt.content)).toMatchObject({ note: "迁移已核对；下一步只补索引，不要重跑导入。" });

    as("b");
    const relay = await callTool(client, "xc_relay", { to: "a", msg: "另有手工核对结果：索引名称为 idx_orders_v2。", sourceTaskId: taskId });
    expect(relay.isError, JSON.stringify(toolPayload(relay))).toBeFalsy();
    expect((await readMailbox(stateRoot, "default", "a")).filter((message) => message.taskId === taskId || message.sourceTaskId === taskId)).toHaveLength(2);

    const result = await inbox();
    const envelope = result.envelope;
    expect(result.payload["messages"]).toHaveLength(2);
    expect(envelope.match(/<crosschat-team-message /g)).toHaveLength(1);
    expect(envelope).toContain("[1/2]");
    expect(envelope).toContain("[2/2]");
    expect(envelope).toContain("迁移已核对；下一步只补索引，不要重跑导入。");
    expect(envelope).toContain("另有手工核对结果：索引名称为 idx_orders_v2。");
  });

  it("同夹具回执正文显著缩短；磁盘与 inbox JSON payload 的 evidence 完整，task scope 可取全文", async () => {
    const taskId = await dispatch("证据密度单");
    await complete(taskId);
    const receipt = (await readMailbox(stateRoot, "default", "a"))[0]!;
    const legacyBody = renderTeamEnvelope({ frameType: "task-receipt", from: "b", content: receipt.content });
    const legacyChars = legacyBody.length;
    const result = await inbox();
    const compactChars = result.envelope.length;
    console.log(`receipt-body-chars legacy=${legacyChars} compact=${compactChars}`);
    expect(compactChars).toBeLessThan(legacyChars / 2);
    expect(result.envelope).toContain("evidence=3");
    expect(result.envelope).toContain("evidence-0.txt");
    expect(result.envelope).toContain("sha256=");

    const rawFrame = JSON.parse(receipt.content) as Record<string, unknown>;
    expect(rawFrame["evidence"]).toHaveLength(3);
    const entry = (result.payload["messages"] as Array<{ content: string }>)[0]!;
    expect(JSON.parse(entry.content)["evidence"]).toHaveLength(3);
    expect(entry.content).toContain("详细背景与核对说明");

    as("b");
    const taskRead = await callTool(client, "xc_read", { scope: "task", id: taskId, field: "evidence" });
    expect(taskRead.isError, JSON.stringify(toolPayload(taskRead))).toBeFalsy();
    expect(String(toolPayload(taskRead)["text"])).toContain("详细背景与核对说明");
    expect(String(toolPayload(taskRead)["text"])).toContain("evidence-2.txt");
  });

  it("合并块按批次预算原子留箱；纠错优先且不被合并块挤掉", async () => {
    await closeClient();
    env = { ...env, XC_INJECT_ITEM_CHARS: "800", XC_INJECT_TOTAL_CHARS: "3500" };
    await connect();
    const team = (await readTeam(stateRoot, "default"))!;
    const small = makeTask(team, { title: "小回执", prompt: "p", createdBy: "a" });
    const large = makeTask(team, { title: "大合并块", prompt: "p", createdBy: "a" });
    await writeTeam(stateRoot, team);
    const now = Date.now();
    const smallReceipt = createMessage("b", "a", JSON.stringify({ type: "task-receipt", taskId: small.id, status: "completed", result: "ok", evidence: [] }), { taskId: small.id });
    const largeReceipt = createMessage("b", "a", JSON.stringify({ type: "task-receipt", taskId: large.id, status: "completed", result: "R".repeat(700), evidence: [] }), { taskId: large.id });
    const largeNote = createMessage("b", "a", "L".repeat(700), { taskId: large.id });
    const correction = createMessage("b", "a", "纠偏：先保留现场", { interrupt: true });
    for (const [index, message] of [smallReceipt, largeReceipt, largeNote, correction].entries()) {
      await appendMailbox(stateRoot, "default", "a", { ...message, ts: now + index });
    }

    const result = await inbox();
    const messages = result.payload["messages"] as Array<Record<string, unknown>>;
    expect(messages.map((message) => message["id"])).toEqual([correction.id, smallReceipt.id]);
    expect(result.payload["batchTruncated"]).toBe(true);
    expect(result.payload["unreadCount"]).toBe(2);
    expect(result.envelope).toContain("纠偏：先保留现场");
    expect(result.envelope).not.toContain("[1/2]");
    expect(messages[0]!["contentTruncated"]).toBeUndefined();
    const envelope = result.envelope;
    expect(JSON.stringify(messages).length + envelope.length).toBeLessThanOrEqual(3500);
    const left = (await readMailbox(stateRoot, "default", "a")).filter((entry) => entry.readAt === undefined);
    expect(left.map((message) => message.id).sort()).toEqual([largeReceipt.id, largeNote.id].sort());
    expect((await readMailbox(stateRoot, "default", "a")).find((message) => message.id === correction.id)?.readAt).toBeDefined();
    expect((await readMailbox(stateRoot, "default", "a")).find((message) => message.id === smallReceipt.id)?.readAt).toBeDefined();
  });

  it("超大同任务合并块是批次唯一 unit 时：整块消费但注入面硬切到批次预算内并带全文指针", async () => {
    await closeClient();
    env = { ...env, XC_INJECT_ITEM_CHARS: "800", XC_INJECT_TOTAL_CHARS: "4000" };
    await connect();
    const team = (await readTeam(stateRoot, "default"))!;
    const task = makeTask(team, { title: "超大合并块", prompt: "p", createdBy: "a" });
    await writeTeam(stateRoot, team);
    const now = Date.now();
    // 12 条同任务、同发送方、同来源、无 urgent/refs 的普通消息（ADV-7 复刻形态）。
    const messages = Array.from({ length: 12 }, (_, index) =>
      createMessage("b", "a", `第 ${index} 条：${"X".repeat(900)}`, { taskId: task.id }));
    for (const [index, message] of messages.entries()) {
      await appendMailbox(stateRoot, "default", "a", { ...message, ts: now + index });
    }

    const result = await inbox();
    // 原子性不变：整块消费，12 条全部进入本批 JSON 面。
    expect(result.payload["messages"]).toHaveLength(12);
    expect(result.payload["unreadCount"]).toBe(0);
    expect(result.payload["batchTruncated"]).toBeUndefined();
    // 注入面（信封面）受批次预算硬约束：旧实现下此处约 9713 > 4000。
    expect(result.envelope.length).toBeLessThanOrEqual(4000);
    expect(result.envelope).toContain("[1/12]");
    expect(result.envelope).toContain("合并信封已按注入预算（4000 字符）截断");
    // payload 披露块级截断；JSON entry 走单条 item 截断 + 指针（既有路径）。
    expect(result.payload["mergedBlockTruncated"]).toBe(1);
    expect(result.payload["mergedBlockBudgetChars"]).toBe(4000);
    for (const entry of result.payload["messages"] as Array<Record<string, unknown>>) {
      expect(entry["contentTruncated"]).toMatchObject({ shown: 799, total: expect.any(Number) });
      expect(entry["contentPointer"]).toBe("xc_read");
    }
    // 磁盘真源逐条全文不动；复读无未读。
    const box = await readMailbox(stateRoot, "default", "a");
    expect(box).toHaveLength(12);
    for (const [index, message] of box.entries()) {
      expect(message.content).toBe(`第 ${index} 条：${"X".repeat(900)}`);
    }
    expect((await readMailbox(stateRoot, "default", "a")).every((message) => message.readAt !== undefined)).toBe(true);
  });

  it("同任务同发送方但 origin 不同不合并；urgent 消息独立且优先", async () => {
    const team = (await readTeam(stateRoot, "default"))!;
    const task = makeTask(team, { title: "来源边界", prompt: "p", createdBy: "a" });
    await writeTeam(stateRoot, team);
    const plain = createMessage("b", "a", "普通来源", { taskId: task.id });
    const userOrigin = createMessage("b", "a", "用户原话", { taskId: task.id, origin: "user", originSessionId: "sess_a" });
    const urgent = createMessage("b", "a", "紧急说明", { taskId: task.id, urgent: true });
    for (const entry of [plain, userOrigin, urgent]) await appendMailbox(stateRoot, "default", "a", entry);
    const result = await inbox();
    expect(result.payload["messages"]).toHaveLength(3);
    expect(result.envelope.match(/<crosschat-team-message /g)).toHaveLength(3);
    expect(result.envelope).not.toContain("[1/2]");
    expect((result.payload["messages"] as Array<{ id: string }>)[0]!.id).toBe(urgent.id);
  });

  it("普通在途回报附 note 只产生一条回执，不要求另发 relay", async () => {
    const taskId = await dispatch("在途说明单");
    const attemptId = await claimAndStart(taskId);
    as("b");
    const result = await callTool(client, "xc_report", { taskId, attemptId, status: "in_progress", note: "已定位慢查询，正在补索引。" });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    const receipts = (await readMailbox(stateRoot, "default", "a")).filter((message) => message.taskId === taskId);
    expect(receipts).toHaveLength(1);
    expect(JSON.parse(receipts[0]!.content)).toMatchObject({ status: "in_progress", note: "已定位慢查询，正在补索引。" });
  });

  it("补钉：空白 note 返回 invalid_params 且零写入", async () => {
    const taskId = await dispatch("空白说明单");
    const attemptId = await claimAndStart(taskId);
    const before = (await readTeam(stateRoot, "default"))!.tasks.find((task) => task.id === taskId)!;
    const eventsBefore = events().length;
    as("b");
    const result = await callTool(client, "xc_report", { taskId, attemptId, status: "in_progress", note: "   " });
    expect(result.isError).toBe(true);
    expect(toolPayload(result)["error"]).toBe("invalid_params");
    expect((await readTeam(stateRoot, "default"))!.tasks.find((task) => task.id === taskId)).toEqual(before);
    expect(await readMailbox(stateRoot, "default", "a")).toHaveLength(0);
    expect(events()).toHaveLength(eventsBefore);
  });

  it("补钉：同任务不同发送方不合并，两条独立信封都进入本批", async () => {
    const team = (await readTeam(stateRoot, "default"))!;
    const task = makeTask(team, { title: "跨发送方单", prompt: "p", createdBy: "a" });
    await writeTeam(stateRoot, team);
    const receipt = createMessage("b", "a", JSON.stringify({ type: "task-receipt", taskId: task.id, status: "completed", result: "成员回执", evidence: [] }), { taskId: task.id });
    const notice = createMessage("engine", "a", "引擎通知：任务已回待领池", { taskId: task.id });
    await appendMailbox(stateRoot, "default", "a", receipt);
    await appendMailbox(stateRoot, "default", "a", notice);

    const result = await inbox();
    expect(result.payload["messages"]).toHaveLength(2);
    expect(result.envelope.match(/<crosschat-team-message /g)).toHaveLength(2);
    expect(result.envelope).not.toContain("[1/2]");
    expect(result.envelope).toContain("成员回执");
    expect(result.envelope).toContain("引擎通知：任务已回待领池");
  });

  it("补钉：同发送方消息带 refs 时保持独立，不进入合并块", async () => {
    const team = (await readTeam(stateRoot, "default"))!;
    const task = makeTask(team, { title: "带引用单", prompt: "p", createdBy: "a" });
    await writeTeam(stateRoot, team);
    const plain = createMessage("b", "a", "普通说明正文", { taskId: task.id });
    const withRefs: TeamMessage = {
      ...createMessage("b", "a", "带文件引用的说明正文", { taskId: task.id }),
      refs: [{ path: "evidence.txt", sha256: "a".repeat(64) }],
    };
    await appendMailbox(stateRoot, "default", "a", plain);
    await appendMailbox(stateRoot, "default", "a", withRefs);

    const result = await inbox();
    expect(result.payload["messages"]).toHaveLength(2);
    expect(result.envelope.match(/<crosschat-team-message /g)).toHaveLength(2);
    expect(result.envelope).not.toContain("[1/2]");
    expect(result.envelope).toContain("普通说明正文");
    expect(result.envelope).toContain("带文件引用的说明正文");
  });

  it("note 与 continuation 同用按既有组合拒绝，零写入", async () => {
    const taskId = await dispatch("组合拒绝单");
    const attemptId = await claimAndStart(taskId);
    const before = (await readTeam(stateRoot, "default"))!.tasks.find((task) => task.id === taskId)!;
    as("b");
    const result = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", note: "不应落盘", result: "续接说明" });
    expect(result.isError).toBe(true);
    expect(toolPayload(result)["error"]).toBe("invalid_params");
    const after = (await readTeam(stateRoot, "default"))!.tasks.find((task) => task.id === taskId)!;
    expect(after.history).toEqual(before.history);
    expect(after.status).toBe(before.status);
    expect(events().filter((event) => event["event"] === "task-continuation")).toHaveLength(0);
    expect(await readMailbox(stateRoot, "default", "a")).toHaveLength(0);
  });
});
