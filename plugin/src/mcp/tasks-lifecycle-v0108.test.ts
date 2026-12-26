/**
 * v0.10.8-02（任务槽与续接）：
 * 1. blocked 不占可执行槽——xc_claim 的「已有未结任务」闸只数 claimed/in_progress
 *    （与派单忙闸口径一致）；blocked 单留在任务板上，成员可领新单；
 *    阴性对照：claimed / in_progress 在途时仍拒绝领新单。
 * 2. 清扫回执——stale sweep 把任务扫回 pending 时，给创建者的回执 status=pending
 *    （v0.10.8-02 有意变更，旧值 failed）、原因前缀 stale-swept 保留；回执 status 的
 *    消费面逐个有断言（must-process / 收件箱排序 / completed 矛盾检测 / isCurrentMail /
 *    xc_overview 计数 / xc_read 渲染 / 回池后 claim 不误触 rollback_conflict）。
 * 3. 续接说明——任务被扫回 pending 后，原 attempt 恰可再提交一次续接说明：
 *    不改任务状态、写进任务 journal（下一个认领者 xc_read 可见）；同一 attempt 第二次
 *    拒绝；非 attempt 持有者拒绝；重新 claim 后旧 attempt 不得续接。
 *
 * 工具层全部走真实 MCP 入口（McpServer + Client + InMemoryTransport）；
 * 清扫由 sweepStaleTasksOnce（server 周期清扫的同一实现路径）驱动。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import type { TeamMessage } from "../core/types.js";
import { createMessage, isCurrentMail, readMailbox, staleCompletedReceiptTaskIds } from "../core/mailbox.js";
import { groupMailByThread, messagePriority, mustProcessMessage, renderMailSummary } from "../core/mail-summary.js";
import { handoffUnreadView } from "../core/handoff.js";
import { createOutboxUnseenCollector } from "./tools-overview-outbox.js";
import { engineLogFile, witnessFile } from "../core/paths.js";
import { shortId } from "./render.js";
import { markSessionIdle, writeSession } from "../core/registry.js";
import { sweepStaleTasksOnce } from "./task-edges.js";
import * as wakeModule from "../engine/wake.js";
import type { ToolDeps } from "./core.js";

let root: string;
let stateRoot: string;
let peerRoot: string;
let client: Client;
let closeClient: () => Promise<void>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "xc-v0108-tasks-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = mkdtempSync(join(tmpdir(), "xc-v0108-tasks-peers-"));
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
    { key: "c", sessionId: "sess_c", role: "worker", joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const sid of ["sess_a", "sess_b", "sess_c"]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  }
  as("a");
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
  });
  client = connection.client;
  closeClient = connection.close;
});

afterEach(async () => {
  await closeClient();
  identityStore.unbind("__stdio__");
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
  rmSync(peerRoot, { recursive: true, force: true });
});

/** 真实客户端的连接键恒为 "__stdio__"（connectionKeyOf 无 sessionId 时的常量键）——换绑即换操作者。 */
function as(name: "a" | "b" | "c"): void {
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

function sweepDeps(): ToolDeps {
  return {
    stateRoot, workspace: root,
    env: {
      XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off",
      XC_STALE_TASK_MINUTES: "1",
    },
  };
}

/** a 派一张无依赖单给 b，返回任务 id。 */
async function dispatchToB(title: string): Promise<string> {
  as("a");
  const res = await callTool(client, "xc_dispatch", { to: "b", title, prompt: `做 ${title}` });
  expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
  return toolPayload(res)["taskId"] as string;
}

/** b 认领并推进到 in_progress，返回 attemptId。 */
async function claimAndStartAsB(taskId: string): Promise<string> {
  as("b");
  const claim = await callTool(client, "xc_claim", { taskId });
  expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();
  const attemptId = toolPayload(claim)["attemptId"] as string;
  const started = await callTool(client, "xc_report", { taskId, attemptId, status: "in_progress" });
  expect(started.isError, JSON.stringify(toolPayload(started))).toBeFalsy();
  return attemptId;
}

/** 把任务 updatedAt 回拨成僵尸并跑一轮周期清扫（swept=1 断言内建）。
 *  真实入口的每个队内工具调用都会写引擎证言（withPeerDrain 心跳）——属主「刚还在
 *  干活」会被活性豁免挡扫（生产行为）。夹具在这里删掉属主证言 = 成员此后死亡、
 *  再无引擎事件，清扫按真路径执行。 */
async function sweepTask(taskId: string, minusMs = 2 * 60_000): Promise<void> {
  const team = (await readTeam(stateRoot, "default"))!;
  const task = team.tasks.find((t) => t.id === taskId)!;
  task.updatedAt = Date.now() - minusMs;
  await writeTeam(stateRoot, team);
  rmSync(witnessFile(stateRoot, "sess_b"), { force: true });
  const summary = await sweepStaleTasksOnce(sweepDeps());
  expect(summary).toMatchObject({ swept: 1, skipped: false });
}

/** 僵尸清扫后的标准夹具：t1 已回 pending，创建者 a 邮箱里躺着清扫回执。 */
async function sweptFixture(title = "僵尸单"): Promise<{ taskId: string; attemptId: string }> {
  const taskId = await dispatchToB(title);
  const attemptId = await claimAndStartAsB(taskId);
  await sweepTask(taskId);
  const rec = await taskOf(taskId);
  expect(rec.status).toBe("pending");
  expect(rec.assignee).toBeNull();
  return { taskId, attemptId };
}

async function taskOf(taskId: string) {
  const team = (await readTeam(stateRoot, "default"))!;
  return team.tasks.find((t) => t.id === taskId)!;
}

/** a 邮箱里的清扫回执（按 stale-swept 原因前缀过滤）。 */
async function sweepReceipt(): Promise<{ message: TeamMessage; frame: Record<string, unknown> }> {
  const box = await readMailbox(stateRoot, "default", "a");
  const hit = box.find((m) => m.content.includes("stale-swept"));
  expect(hit).toBeDefined();
  return { message: hit!, frame: JSON.parse(hit!.content) as Record<string, unknown> };
}

// ─────────────────────────── ① blocked 不占可执行槽 ───────────────────────────

describe("v0.10.8-02：blocked 不占可执行槽（xc_claim 领单闸）", () => {
  it("blocked 在途时可领新单；blocked 单留在任务板上；派单忙闸口径一致（真实入口）", async () => {
    const t1 = await dispatchToB("挂起等裁决");
    const attempt1 = await claimAndStartAsB(t1);
    as("b");
    const blocked = await callTool(client, "xc_report", { taskId: t1, attemptId: attempt1, status: "blocked", error: "等上游数据裁决" });
    expect(blocked.isError, JSON.stringify(toolPayload(blocked))).toBeFalsy();
    expect((await taskOf(t1)).status).toBe("blocked");

    // 派单忙闸口径一致：blocked 不算忙 → 给 b 派 t2 不落 busy 延后（deferred 键缺席）。
    // （b 刚报完 blocked，其回合在跑是忙闸的另一判据——先走生产同款 idle 迁移收掉回合，
    // 让本断言只检验「任务板口径」这一个维度。）
    await markSessionIdle(stateRoot, "sess_b");
    as("a");
    const dispatch2 = await callTool(client, "xc_dispatch", { to: "b", title: "新单", prompt: "做 新单" });
    expect(dispatch2.isError).toBeFalsy();
    const t2 = toolPayload(dispatch2)["taskId"] as string;
    expect(toolPayload(dispatch2)["deferred"]).toBeUndefined();

    as("b");
    const claim = await callTool(client, "xc_claim", { taskId: t2 });
    expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();
    expect(typeof toolPayload(claim)["attemptId"]).toBe("string");

    // blocked 单留在任务板上：assignee/attempt 保留（unblock/接管路径不受影响）。
    const t1rec = await taskOf(t1);
    expect(t1rec.status).toBe("blocked");
    expect(t1rec.assignee).toBe("b");
    expect(t1rec.attemptId).toBe(attempt1);
    expect((await taskOf(t2)).status).toBe("claimed");
  });

  it("阴性对照：claimed / in_progress 在途时仍拒绝领新单（already_has_open_task）", async () => {
    const t1 = await dispatchToB("单1");
    const t2 = await dispatchToB("单2");
    const t3 = await dispatchToB("单3");
    as("b");
    const firstClaim = await callTool(client, "xc_claim", { taskId: t1 });
    expect(firstClaim.isError).toBeFalsy();
    const attempt1 = toolPayload(firstClaim)["attemptId"] as string;

    const doubleClaimed = await callTool(client, "xc_claim", { taskId: t2 });
    expect(doubleClaimed.isError).toBe(true);
    expect(toolPayload(doubleClaimed)).toMatchObject({ error: "already_has_open_task", taskId: t1 });

    expect((await callTool(client, "xc_report", { taskId: t1, attemptId: attempt1, status: "in_progress" })).isError).toBeFalsy();
    const doubleInProgress = await callTool(client, "xc_claim", { taskId: t3 });
    expect(doubleInProgress.isError).toBe(true);
    expect(toolPayload(doubleInProgress)).toMatchObject({ error: "already_has_open_task", taskId: t1 });
  });
});

// ─────────────────────────── ② 清扫回执 status=pending ───────────────────────────

describe("v0.10.8-02：清扫回执 status=pending（有意变更，旧值 failed）", () => {
  it("sweep 回执：status=pending + stale-swept 原因 + 回待领池；信封 sourceTaskStatus=pending", async () => {
    const { taskId, attemptId } = await sweptFixture();
    const { message, frame } = await sweepReceipt();
    // v0.10.8-02 有意变更：任务被扫回待领池不是「成员报失败」——status 由 failed 改 pending。
    expect(frame).toMatchObject({ type: "task-receipt", taskId, status: "pending" });
    expect(frame["attemptId"]).toBe(attemptId); // 被 revoke 的 attempt 关联保留
    expect(String(frame["error"])).toContain("stale-swept");
    expect(String(frame["error"])).toContain("pending pool");
    // 信封快照如实：任务此刻就是 pending（不触发 completed 矛盾检测的域）。
    expect(message.sourceTaskStatus).toBe("pending");
    expect(message.from).toBe("engine");
  });

  it("消费面：must-process 保持、收件箱排序不降级、completed 矛盾检测与现行裁决不受 pending 影响", async () => {
    await sweptFixture();
    const { message } = await sweepReceipt();
    // from=engine 分支：清扫回执仍是须处理邮件（Stop 守卫/摘要计数不降级）。
    expect(mustProcessMessage(message)).toBe(true);
    // 收件箱五档排序：pending 清扫回执与改前的 failed 同档（回执高档，不降为通知/聊天档）。
    expect(messagePriority(message)).toBe(2);
    const team = (await readTeam(stateRoot, "default"))!;
    expect(staleCompletedReceiptTaskIds(team, [message])).toEqual([]);
    expect(isCurrentMail(team, message)).toBe(true);

    // 不依赖 from=engine 特例：成员发出的 pending 清扫回执仍须处理，且与同任务
    // 其它回执合并为一组；摘要、交接包与发出未读均不按 pending 丢弃。
    const memberPending = createMessage("b", "a", message.content, { taskId: message.taskId, sourceTaskId: message.taskId, sourceTaskStatus: "pending" });
    expect(mustProcessMessage(memberPending)).toBe(true);
    const failed = createMessage("b", "a", JSON.stringify({ type: "task-receipt", taskId: message.taskId, status: "failed" }), { sourceTaskId: message.taskId });
    const groups = groupMailByThread([memberPending, failed], [], team);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ key: message.taskId, mustProcess: 2 });
    expect(renderMailSummary({ messages: [memberPending], team }).text).toContain("status=pending");
    expect(handoffUnreadView({ kind: "self" }, [memberPending]).count).toBe(1);
    const outbox = createOutboxUnseenCollector("b");
    outbox.add("a", memberPending);
    expect(outbox.summary()).toMatchObject({ unseen: 1, totalRecipients: 1 });
  });

  it("真实入口：xc_overview 计入创建者未读、xc_read 渲染 status=pending；回池任务可被他人领走（不误触 rollback_conflict）", async () => {
    const { taskId } = await sweptFixture();

    as("a");
    const overview = await callTool(client, "xc_overview", { view: "team" });
    expect(overview.isError).toBeFalsy();
    const payload = toolPayload(overview);
    expect((payload["unread"] as Record<string, number>)["a"]).toBe(1);
    expect(payload["staleCompletedReceipts"]).toBeUndefined(); // pending 回执不进 completed 矛盾面
    as("a");
    const status = await callTool(client, "xc_overview", { view: "status" });
    expect(status.isError).toBeFalsy();
    expect(toolPayload(status)["taskCounts"]).toMatchObject({ pending: 1, failed: 0 });
    expect((toolPayload(status)["unread"] as Record<string, number>)["a"]).toBe(1);

    // 创建者邮箱躺着未读 pending 回执时，他人认领回池任务不被 rollback_conflict 误拒。
    as("c");
    const claim = await callTool(client, "xc_claim", { taskId });
    expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();

    as("a");
    const inbox = await callTool(client, "xc_read", { scope: "inbox" });
    expect(inbox.isError).toBeFalsy();
    const messages = toolPayload(inbox)["messages"] as Array<{ content: string }>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content).toContain('"status":"pending"');
    expect(messages[0]!.content).toContain("stale-swept");
    expect(toolPayload(inbox)["unreadCount"]).toBe(0);
  });
});

// ─────────────────────────── ③ 旧 attempt 续接说明 ───────────────────────────

describe("v0.10.8-02：旧 attempt 续接说明（xc_report status=continuation，恰一次）", () => {
  it("原 attempt 恰一次：不改任务状态、history 记 continuation、journal 落字、审计 task-continuation、零回执零唤醒", async () => {
    const { taskId, attemptId } = await sweptFixture();
    const reportsBefore = events().filter((e) => e["event"] === "report").length;
    const wakeSpy = vi.spyOn(wakeModule, "attemptWake");

    as("b");
    const res = await callTool(client, "xc_report", {
      taskId, attemptId, status: "continuation",
      result: "已抓完全量数据；接手者直接从 schema.sql 的迁移段继续，不要重跑抓取",
    });
    expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
    expect(toolPayload(res)).toMatchObject({ taskId, status: "continuation", attemptId });

    // 不改变任务状态：仍 pending、无属主、无当前 attempt、result 不落。
    const rec = await taskOf(taskId);
    expect(rec.status).toBe("pending");
    expect(rec.assignee).toBeNull();
    expect(rec.attemptId).toBeNull();
    expect(rec.result).toBeNull();

    // 任务日志（journal.md）：下一个认领者 xc_read({scope:"journal"}) 可读。
    const journalPath = join(stateRoot, "tasks", taskId, "journal.md");
    expect(existsSync(journalPath)).toBe(true);
    const journalText = readFileSync(journalPath, "utf8");
    expect(journalText).toContain("续接说明");
    expect(journalText).toContain("b");
    expect(journalText).toContain("schema.sql");

    // 台账：task history 记 continuation（attempt 归属）；engine.jsonl 专项审计。
    const last = rec.history[rec.history.length - 1]!;
    expect(last).toMatchObject({ event: "continuation", by: "b", attemptId });
    const contEvents = events().filter((e) => e["event"] === "task-continuation");
    expect(contEvents).toHaveLength(1);
    expect(contEvents[0]).toMatchObject({ taskId, by: "b", attemptId });

    // 零回执、零新增 report 审计、零唤醒：a 邮箱仍只有那一张清扫回执。
    expect(await readMailbox(stateRoot, "default", "a")).toHaveLength(1);
    expect(events().filter((e) => e["event"] === "report").length).toBe(reportsBefore);
    expect(events().filter((e) => e["event"] === "report-urgent")).toHaveLength(0);
    expect(wakeSpy).not.toHaveBeenCalled();
  });

  it("同一 attempt 第二次 → continuation_already_filed；journal/history 不重复", async () => {
    const { taskId, attemptId } = await sweptFixture();
    as("b");
    const first = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "第一段上下文" });
    expect(first.isError, JSON.stringify(toolPayload(first))).toBeFalsy();
    const journalAfterFirst = readFileSync(join(stateRoot, "tasks", taskId, "journal.md"), "utf8");

    const second = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "第二段上下文" });
    expect(second.isError).toBe(true);
    expect(toolPayload(second)).toMatchObject({ error: "continuation_already_filed", taskId });
    const rec = await taskOf(taskId);
    expect(rec.history.filter((e) => e.event === "continuation")).toHaveLength(1);
    expect(readFileSync(join(stateRoot, "tasks", taskId, "journal.md"), "utf8")).toBe(journalAfterFirst);
    expect(events().filter((e) => e["event"] === "task-continuation")).toHaveLength(1);
  });

  it("journal 写入失败：不记 continuation、不改任务、无审计；排障后重试恰好落一条", async () => {
    const { taskId, attemptId } = await sweptFixture();
    const taskDir = join(stateRoot, "tasks", taskId);
    mkdirSync(join(stateRoot, "tasks"), { recursive: true });
    writeFileSync(taskDir, "block journal directory", "utf8");
    as("b");
    const failed = await callTool(client, "xc_report", {
      taskId, attemptId, status: "continuation", result: "排障后可重试的说明",
    });
    expect(failed.isError).toBe(true);
    const rec = await taskOf(taskId);
    expect(rec.status).toBe("pending");
    expect(rec.assignee).toBeNull();
    expect(rec.attemptId).toBeNull();
    expect(rec.history.some((entry) => entry.event === "continuation")).toBe(false);
    expect(events().filter((event) => event["event"] === "task-continuation")).toHaveLength(0);

    unlinkSync(taskDir);
    const retried = await callTool(client, "xc_report", {
      taskId, attemptId, status: "continuation", result: "排障后可重试的说明",
    });
    expect(retried.isError, JSON.stringify(toolPayload(retried))).toBeFalsy();
    const journalText = readFileSync(join(taskDir, "journal.md"), "utf8");
    expect(journalText.split("续接说明")).toHaveLength(2);
    expect((await taskOf(taskId)).history.filter((entry) => entry.event === "continuation")).toHaveLength(1);
    expect(events().filter((event) => event["event"] === "task-continuation")).toHaveLength(1);
  });

  it("journal 已写但 writeTeam 失败：重试最多重复说明且资格不丢失", async () => {
    const { taskId, attemptId } = await sweptFixture();
    const teamState = await import("../core/teamstate.js");
    const originalWrite = teamState.writeTeam;
    const failure = new Error("injected team write failure");
    const writeSpy = vi.spyOn(teamState, "writeTeam").mockRejectedValueOnce(failure);
    as("b");
    const failed = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "写团队状态前留下的说明" });
    expect(failed.isError).toBe(true);
    expect(toolPayload(failed)["error"]).toBe("internal");
    expect(readFileSync(join(stateRoot, "tasks", taskId, "journal.md"), "utf8")).toContain("写团队状态前留下的说明");
    expect((await taskOf(taskId)).history.some((entry) => entry.event === "continuation")).toBe(false);
    writeSpy.mockRestore();
    expect(teamState.writeTeam).toBe(originalWrite);
    const retried = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "写团队状态前留下的说明" });
    expect(retried.isError, JSON.stringify(toolPayload(retried))).toBeFalsy();
    const journal = readFileSync(join(stateRoot, "tasks", taskId, "journal.md"), "utf8");
    expect(journal.split("写团队状态前留下的说明")).toHaveLength(3);
    expect((await taskOf(taskId)).history.filter((entry) => entry.event === "continuation")).toHaveLength(1);
    const third = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "不允许第三次" });
    expect(toolPayload(third)).toMatchObject({ error: "continuation_already_filed" });
    expect(readFileSync(join(stateRoot, "tasks", taskId, "journal.md"), "utf8")).toBe(journal);
  });

  it("冒用防护：创建者拿回执里的 attemptId 冒充 → not_attempt_owner；陌生 attemptId → continuation_attempt_unknown", async () => {
    const { taskId, attemptId } = await sweptFixture();
    // 创建者 a 从清扫回执里读得到 attemptId（帧内字段），但不是该 attempt 的认领人。
    as("a");
    const forged = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "冒充成员的说明" });
    expect(forged.isError).toBe(true);
    expect(toolPayload(forged)).toMatchObject({ error: "not_attempt_owner", taskId });

    as("b");
    const unknown = await callTool(client, "xc_report", {
      taskId, attemptId: "00000000-0000-0000-0000-000000000000", status: "continuation", result: "陌生令牌",
    });
    expect(unknown.isError).toBe(true);
    expect(toolPayload(unknown)).toMatchObject({ error: "continuation_attempt_unknown", taskId });
    expect(existsSync(join(stateRoot, "tasks", taskId, "journal.md"))).toBe(false);
  });

  it("无续接说明：claim 文本与 payload 保持原形", async () => {
    const taskId = await dispatchToB("无续接单");
    as("b");
    const claim = await callTool(client, "xc_claim", { taskId });
    expect(claim.isError).toBeFalsy();
    const attemptId = toolPayload(claim)["attemptId"] as string;
    expect(claim.content[0]).toMatchObject({
      type: "text", text: `Task ${taskId} claimed (attempt 1, attemptId ${shortId(attemptId)}).`,
    });
    expect(toolPayload(claim)).toEqual({
      taskId, attemptId, attempt: 1, title: "无续接单", dependsOn: [],
      prompt: "做 无续接单", acceptance: "",
      pendingActionable: { currentTurn: 0, earlier: 1, interrupt: 0, total: 1 },
    });
  });

  it("有续接说明：claim 文本提示先读 journal，payload 带计数", async () => {
    const { taskId, attemptId } = await sweptFixture();
    as("b");
    const note = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "接手指引" });
    expect(note.isError).toBeFalsy();
    as("c");
    const claim = await callTool(client, "xc_claim", { taskId });
    expect(claim.isError).toBeFalsy();
    expect(toolPayload(claim)["continuationCount"]).toBe(1);
    expect(claim.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(
      `任务日志中有 1 条续接说明；先调用 xc_read({scope:"journal", id:"${taskId}"}) 阅读。`,
    ) });
  });

  it("重新 claim 后：旧 attempt 续接被拒（not_assignee）；新认领者经 xc_read journal 读到续接说明", async () => {
    const { taskId, attemptId } = await sweptFixture();
    as("b");
    const note = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "接手指引：先看迁移日志" });
    expect(note.isError, JSON.stringify(toolPayload(note))).toBeFalsy();

    // 回池单任何人可领（to 已清）；领走后旧 attempt 的续接通道关闭
    // （既有硬闸顺序：not_assignee 先于 attempt 校验——c 已是属主，b 的一切报告都被拒）。
    as("c");
    const reclaim = await callTool(client, "xc_claim", { taskId });
    expect(reclaim.isError, JSON.stringify(toolPayload(reclaim))).toBeFalsy();
    as("b");
    const late = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "迟到的说明" });
    expect(late.isError).toBe(true);
    expect(toolPayload(late)).toMatchObject({ error: "not_assignee", taskId });

    // 新认领者读得到续接说明（xc_read journal，真实入口）。
    as("c");
    const journal = await callTool(client, "xc_read", { scope: "journal", id: taskId });
    expect(journal.isError).toBeFalsy();
    expect(String(toolPayload(journal)["text"])).toContain("接手指引：先看迁移日志");
  });

  it("重新认领后再次 stale 回 pending：旧 attempt 不得续接", async () => {
    const { taskId, attemptId } = await sweptFixture();
    const team = (await readTeam(stateRoot, "default"))!;
    const task = team.tasks.find((entry) => entry.id === taskId)!;
    task.history.push(
      { ts: Date.now(), event: "claimed", by: "c", attemptId: "attempt-reclaimed" },
      { ts: Date.now(), event: "revoked-stale", by: "engine", attemptId: "attempt-reclaimed" },
    );
    task.status = "pending";
    task.assignee = null;
    task.attemptId = null;
    await writeTeam(stateRoot, team);
    as("b");
    const result = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "旧窗口已关闭" });
    expect(result.isError).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: "continuation_attempt_unknown", taskId });
    expect(existsSync(join(stateRoot, "tasks", taskId, "journal.md"))).toBe(false);
  });

  it("真实并发：旧 attempt 续交与重新 claim 线性化，不出现双写", async () => {
    const { taskId, attemptId } = await sweptFixture();
    const deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" } };
    const oldConn = await connectToolClient(deps, { transportSessionId: "old-attempt" });
    const newConn = await connectToolClient(deps, { transportSessionId: "new-claim" });
    identityStore.bind("old-attempt", { sessionKey: "xc:default:b", teamId: "default", name: "b", agentKey: "b", sessionId: "sess_b", role: "worker", boundAt: Date.now() });
    identityStore.bind("new-claim", { sessionKey: "xc:default:c", teamId: "default", name: "c", agentKey: "c", sessionId: "sess_c", role: "worker", boundAt: Date.now() });
    try {
      const [continuation, reclaim] = await Promise.all([
        callTool(oldConn.client, "xc_report", { taskId, attemptId, status: "continuation", result: "并发补交" }),
        callTool(newConn.client, "xc_claim", { taskId }),
      ]);
      expect(reclaim.isError).toBeFalsy();
      const rec = await taskOf(taskId);
      expect(rec.status).toBe("claimed");
      expect(rec.assignee).toBe("c");
      if (continuation.isError) {
        expect(toolPayload(continuation)).toMatchObject({ error: "not_assignee" });
        expect(rec.history.filter((entry) => entry.event === "continuation")).toHaveLength(0);
      } else {
        expect(rec.history.filter((entry) => entry.event === "continuation" && entry.attemptId === attemptId)).toHaveLength(1);
        expect(readFileSync(join(stateRoot, "tasks", taskId, "journal.md"), "utf8")).toContain("并发补交");
      }
      const late = await callTool(oldConn.client, "xc_report", { taskId, attemptId, status: "continuation", result: "二次补交" });
      expect(late.isError).toBe(true);
      expect(toolPayload(late)).toMatchObject({ error: "not_assignee" });
    } finally {
      await oldConn.close();
      await newConn.close();
      identityStore.unbind("old-attempt");
      identityStore.unbind("new-claim");
    }
  });

  it("入口闸：在途 attempt 申报 → continuation_not_available；evidence / urgent 组合与空说明 → 拒绝且零写入", async () => {
    const t1 = await dispatchToB("在途单");
    const currentAttempt = await claimAndStartAsB(t1);
    as("b");
    const live = await callTool(client, "xc_report", { taskId: t1, attemptId: currentAttempt, status: "continuation", result: "还没被清扫" });
    expect(live.isError).toBe(true);
    expect(toolPayload(live)).toMatchObject({ error: "continuation_not_available", taskId: t1 });
    await sweepTask(t1); // 收掉在途夹具，避免它继续占用 b 的可执行槽。

    const { taskId, attemptId } = await sweptFixture();
    const withEvidence = await callTool(client, "xc_report", {
      taskId, attemptId, status: "continuation", result: "带证据的说明",
      evidence: [{ path: join(root, "nope.txt") }],
    });
    expect(withEvidence.isError).toBe(true);
    expect(toolPayload(withEvidence)["error"]).toBe("invalid_params");
    const withUrgent = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "插队说明", urgent: true });
    expect(withUrgent.isError).toBe(true);
    expect(toolPayload(withUrgent)["error"]).toBe("invalid_params");
    const blank = await callTool(client, "xc_report", { taskId, attemptId, status: "continuation", result: "   " });
    expect(blank.isError).toBe(true);
    expect(toolPayload(blank)["error"]).toBe("continuation_note_required");

    // 零写入：journal 未建、history 无 continuation、无专项审计。
    expect(existsSync(join(stateRoot, "tasks", taskId, "journal.md"))).toBe(false);
    expect((await taskOf(taskId)).history.some((e) => e.event === "continuation")).toBe(false);
    expect(events().filter((e) => e["event"] === "task-continuation")).toHaveLength(0);
  });
});
