/** v0.10.10-05-D：改板后通知缺失的结构化披露与取消回执补发。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { readMailbox } from "../core/mailbox.js";
import { engineLogFile, inboxFile, snapshotFile, teamFile } from "../core/paths.js";
import { writeSession } from "../core/registry.js";

const { attemptWakeMock, appendFailure, boardFailure } = vi.hoisted(() => ({
  attemptWakeMock: vi.fn(),
  appendFailure: { enabled: false, hits: 0, targets: [] as string[] },
  boardFailure: { enabled: false, remaining: 0, hits: 0, cancelledId: null as string | null },
}));
vi.mock("../core/mailbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/mailbox.js")>();
  return {
    ...actual,
    appendMailboxLocked: async (...args: Parameters<typeof actual.appendMailboxLocked>): Promise<void> => {
      if (appendFailure.enabled && appendFailure.targets.includes(args[2])) {
        appendFailure.hits++;
        throw new Error("injected creator append failure");
      }
      await actual.appendMailboxLocked(...args);
    },
  };
});
vi.mock("../engine/wake.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/wake.js")>();
  return { ...actual, attemptWake: (...args: unknown[]) => attemptWakeMock(...args) };
});
vi.mock("../core/teamstate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/teamstate.js")>();
  return {
    ...actual,
    writeTeam: async (...args: Parameters<typeof actual.writeTeam>): Promise<void> => {
      if (boardFailure.cancelledId !== null) {
        const target = args[1].tasks.find((item) => item.id === boardFailure.cancelledId);
        if (target !== undefined && target.status === "cancelled") {
          boardFailure.cancelledId = null;
          boardFailure.hits++;
          throw new Error("injected board write failure");
        }
      }
      if (boardFailure.enabled) {
        boardFailure.hits++;
        boardFailure.remaining -= 1;
        if (boardFailure.remaining <= 0) {
          boardFailure.enabled = false;
          throw new Error("injected board write failure");
        }
      }
      await actual.writeTeam(...args);
    },
  };
});

const HOME_KEYS = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"] as const;
type Actor = "a" | "b" | "c" | "d" | "ldr" | "t";
let root: string;
let stateRoot: string;
let peerRoot: string;
let client: Client;
let closeClient: () => Promise<void>;
const savedEnv = { ...process.env };

beforeEach(async () => {
  attemptWakeMock.mockReset();
  attemptWakeMock.mockResolvedValue({ delivered: "wake", startConfirmed: true });
  appendFailure.enabled = false;
  appendFailure.hits = 0;
  appendFailure.targets = ["a"];
  boardFailure.enabled = false;
  boardFailure.remaining = 0;
  boardFailure.hits = 0;
  boardFailure.cancelledId = null;
  root = mkdtempSync(join(tmpdir(), "xc-v01010-notice-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = join(root, "peers");
  const fakeHome = join(root, "home");
  mkdirSync(fakeHome, { recursive: true });
  for (const key of HOME_KEYS) process.env[key] = key === "HOMEDRIVE" ? fakeHome.slice(0, 2) : fakeHome;
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
    { key: "c", sessionId: "sess_c", role: "worker", joinedAt: now, lastSeen: now },
    { key: "d", sessionId: "sess_d", role: "worker", joinedAt: now, lastSeen: now },
    { key: "ldr", sessionId: "sess_ldr", role: "peer", joinedAt: now, lastSeen: now },
    { key: "t", sessionId: "sess_t", role: "peer", joinedAt: now, lastSeen: now },
  );
  team.leadKey = "ldr";
  team.leadSince = now;
  await writeTeam(stateRoot, team);
  for (const sid of ["sess_a", "sess_b", "sess_c", "sess_d", "sess_ldr", "sess_t"]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  }
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
  });
  client = connection.client;
  closeClient = connection.close;
});

afterEach(async () => {
  appendFailure.enabled = false;
  boardFailure.enabled = false;
  boardFailure.cancelledId = null;
  await closeClient();
  identityStore.unbind("__stdio__");
  for (const key of HOME_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

function as(name: Actor): void {
  identityStore.unbind("__stdio__");
  identityStore.bind("__stdio__", {
    sessionKey: `xc:default:${name}`, teamId: "default", name, agentKey: name,
    sessionId: `sess_${name}`, role: name === "b" || name === "c" || name === "d" ? "worker" : "peer", boundAt: Date.now(),
  });
}

function occupyBox(name: Actor): void {
  const file = inboxFile(stateRoot, "default", name);
  try { renameSync(file, `${file}.occupied`); } catch { /* 无既有文件 */ }
  mkdirSync(file);
}

function releaseBox(name: Actor): void {
  const file = inboxFile(stateRoot, "default", name);
  rmSync(file, { recursive: true, force: true });
  try { renameSync(`${file}.occupied`, file); } catch { /* 无备份 */ }
}

async function dispatchFrom(from: Actor, to: Actor, title: string, dependsOn?: string[]): Promise<string> {
  as(from);
  const result = await callTool(client, "xc_dispatch", { to, title, prompt: `work ${title}`, ...(dependsOn ? { dependsOn } : {}) });
  expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
  return toolPayload(result)["taskId"] as string;
}

async function dispatch(to: "b" | "c" = "b", title = "notice-task", dependsOn?: string[], evidencePath?: string): Promise<string> {
  const taskId = await dispatchFrom("a", to, title, dependsOn);
  if (evidencePath !== undefined) writeFileSync(evidencePath, "evidence");
  return taskId;
}

async function start(taskId: string, worker: Actor = "b"): Promise<string> {
  return claimOnly(taskId, worker).then(async (attemptId) => {
    as(worker);
    const started = await callTool(client, "xc_report", { taskId, attemptId, status: "in_progress" });
    expect(started.isError, JSON.stringify(toolPayload(started))).toBeFalsy();
    return attemptId;
  });
}

async function claimOnly(taskId: string, worker: Actor = "b"): Promise<string> {
  as(worker);
  const claim = await callTool(client, "xc_claim", { taskId });
  expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();
  return toolPayload(claim)["attemptId"] as string;
}

function failOn(...targets: Actor[]): void {
  appendFailure.targets = [...targets];
  appendFailure.hits = 0;
  appendFailure.enabled = true;
}

async function claimAndBlock(taskId: string): Promise<void> {
  as("b");
  const claim = await callTool(client, "xc_claim", { taskId });
  expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();
  const attemptId = toolPayload(claim)["attemptId"] as string;
  const blocked = await callTool(client, "xc_report", { taskId, attemptId, status: "blocked", error: "等待外部依赖" });
  expect(blocked.isError, JSON.stringify(toolPayload(blocked))).toBeFalsy();
}

function rows(name: Actor): Array<Record<string, unknown>> {
  const file = inboxFile(stateRoot, "default", name);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .map((row) => {
      let frame: Record<string, unknown> = {};
      try { frame = JSON.parse(String(row["content"])) as Record<string, unknown>; } catch { /* 非帧 */ }
      return { ...row, ...frame };
    });
}

function cancelReceipts(agent: Actor, taskId?: string): Array<Record<string, unknown>> {
  return rows(agent).filter((row) => row["type"] === "task-receipt" && row["status"] === "cancelled"
    && (taskId === undefined || row["taskId"] === taskId));
}

function mailboxText(name: Actor): string {
  const file = inboxFile(stateRoot, "default", name);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function events(name: string): Array<Record<string, unknown>> {
  const file = engineLogFile(stateRoot);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event["event"] === name);
}

async function task(taskId: string) {
  return (await readTeam(stateRoot, "default"))!.tasks.find((value) => value.id === taskId)!;
}

describe("v0.10.10-05-D 改板后通知收口", () => {
  it("D1 人工取消：首次披露已提交，重试补回执，再试零副作用", async () => {
    const taskId = await dispatch();
    occupyBox("a");
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "cancel", taskId });
    releaseBox("a");
    expect(toolPayload(first)).toMatchObject({ error: "notice_delivery_failed", committed: true, action: "team-cancel", missingNotice: "cancel-receipt", to: "a", taskId });
    expect(toolPayload(first)["message"]).toContain("再次执行 xc_team cancel 即可一并补发");
    expect((await task(taskId)).status).toBe("cancelled");
    expect(rows("a").filter((row) => row["taskId"] === taskId && row["status"] === "cancelled")).toHaveLength(0);
    attemptWakeMock.mockClear();
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId });
    expect(retry.isError, JSON.stringify(toolPayload(retry))).toBeFalsy();
    expect(toolPayload(retry)["receiptReissued"]).toBe(true);
    expect(rows("a").filter((row) => row["taskId"] === taskId && row["status"] === "cancelled")).toHaveLength(1);
    expect(attemptWakeMock).toHaveBeenCalledTimes(1);
    const before = mailboxText("a");
    attemptWakeMock.mockClear();
    const again = await callTool(client, "xc_team", { action: "cancel", taskId });
    expect(toolPayload(again)["receiptReissued"]).toBe(false);
    expect(mailboxText("a")).toBe(before);
    expect(attemptWakeMock).not.toHaveBeenCalled();
    expect(events("cancel-receipt-reissued")).toHaveLength(1);
  });

  it("D2 解除：首次结构化披露且不唤醒，重试仍 task_not_blocked", async () => {
    const taskId = await dispatch();
    await claimAndBlock(taskId);
    attemptWakeMock.mockClear();
    occupyBox("b");
    as("a");
    const first = await callTool(client, "xc_team", { action: "unblock", taskId });
    releaseBox("b");
    expect(toolPayload(first)).toMatchObject({ error: "notice_delivery_failed", committed: true, action: "team-unblock", missingNotice: "unblock-notice", to: "b", taskId });
    expect(toolPayload(first)["message"]).toContain("解除通知未送达；用 xc_relay 告知成员，或等看门狗补醒、成员自己查板");
    expect((await task(taskId)).status).toBe("claimed");
    expect(attemptWakeMock).not.toHaveBeenCalled();
    const before = mailboxText("b");
    const retry = await callTool(client, "xc_team", { action: "unblock", taskId });
    expect(toolPayload(retry)["error"]).toBe("task_not_blocked");
    expect(mailboxText("b")).toBe(before);
  });

  it("D3 移交通知：首次结构化披露且不唤醒，重试仍 not_lead", async () => {
    occupyBox("t");
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "transfer", to: "t" });
    releaseBox("t");
    expect(toolPayload(first)).toMatchObject({ error: "notice_delivery_failed", committed: true, action: "lead-transfer", missingNotice: "lead-transfer-notice", to: "t" });
    expect(toolPayload(first)["message"]).toContain("主控已移交；通知未送达，用 xc_relay 告知");
    expect((await readTeam(stateRoot, "default"))!.leadKey).toBe("t");
    expect(attemptWakeMock).not.toHaveBeenCalled();
    const before = mailboxText("t");
    const retry = await callTool(client, "xc_team", { action: "transfer", to: "t" });
    expect(toolPayload(retry)["error"]).toBe("not_lead");
    expect(mailboxText("t")).toBe(before);
  });

  it("D4 移交自回执：首次成功带 warnings，重试仍 not_lead", async () => {
    occupyBox("ldr");
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "transfer", to: "t" });
    releaseBox("ldr");
    expect(first.isError, JSON.stringify(toolPayload(first))).toBeFalsy();
    expect(toolPayload(first)["warnings"]).toEqual([expect.stringContaining("receipt to self not delivered:")]);
    expect((await readTeam(stateRoot, "default"))!.leadKey).toBe("t");
    const before = mailboxText("ldr");
    const retry = await callTool(client, "xc_team", { action: "transfer", to: "t" });
    expect(toolPayload(retry)["error"]).toBe("not_lead");
    expect(mailboxText("ldr")).toBe(before);
  });

  it("D5 failed 上游：级联取消先落板，回执失败进 warnings，之后可按死锁历史补发", async () => {
    const evidencePath = join(root, "evidence.txt");
    const upstream = await dispatch("b", "deadlock-up", undefined, evidencePath);
    const downstream = await dispatch("b", "deadlock-down", [upstream]);
    as("b");
    const claim = await callTool(client, "xc_claim", { taskId: upstream });
    expect(claim.isError).toBeFalsy();
    const attemptId = toolPayload(claim)["attemptId"] as string;
    const started = await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "in_progress" });
    expect(started.isError).toBeFalsy();
    appendFailure.enabled = true;
    const first = await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "failed", error: "boom", evidence: [{ path: evidencePath }] });
    appendFailure.enabled = false;
    expect(toolPayload(first), JSON.stringify(toolPayload(first))).toMatchObject({ error: "receipt_delivery_failed", committed: true });
    expect(toolPayload(first)["warnings"]).toEqual([expect.stringContaining(downstream)]);
    expect((await task(downstream)).status).toBe("cancelled");
    expect((await task(downstream)).history.some((entry) => entry.event === "dependency-deadlock")).toBe(true);
    expect(events("dependency-deadlock")).toHaveLength(1);
    expect(events("task-edges-failed")).toHaveLength(0);
    as("a");
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId: downstream });
    expect(retry.isError, JSON.stringify(toolPayload(retry))).toBeFalsy();
    expect(toolPayload(retry)["receiptReissued"]).toBe(true);
    const receipts = rows("a").filter((row) => row["taskId"] === downstream && row["status"] === "cancelled");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ type: "task-receipt", cancelledBy: "engine" });
    expect(String(receipts[0]!["error"])).toContain(upstream);
    expect(events("cancel-receipt-reissued")[0]).toMatchObject({ taskId: downstream, from: "engine", to: "a", kind: "dependency-deadlock" });
  });

  it("N1 failed 上游：成功载荷带级联 warnings，重报不重跑，之后可补发", async () => {
    const upstream = await dispatch("b", "n1-up");
    const downstream = await dispatchFrom("c", "d", "n1-down", [upstream]);
    const attemptId = await start(upstream);
    failOn("c");
    as("b");
    const first = await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "failed", error: "boom" });
    appendFailure.enabled = false;
    expect(first.isError).toBeFalsy();
    expect(toolPayload(first)["warnings"]).toEqual([expect.stringContaining(downstream)]);
    expect((await task(downstream)).status).toBe("cancelled");
    expect(cancelReceipts("c", downstream)).toHaveLength(0);
    attemptWakeMock.mockClear();
    const again = await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "failed", error: "boom" });
    expect(toolPayload(again)["receiptReissued"]).toBe(false);
    expect(events("dependency-deadlock")).toHaveLength(1);
    expect(attemptWakeMock).not.toHaveBeenCalled();
    as("c");
    const reissue = await callTool(client, "xc_team", { action: "cancel", taskId: downstream });
    expect(toolPayload(reissue)["receiptReissued"]).toBe(true);
    expect(cancelReceipts("c", downstream)).toHaveLength(1);
  });

  it("N3 人工回执成功、仅级联回执失败：成功带 warnings，不唤醒失败方", async () => {
    const upstream = await dispatch("b", "n3-up");
    const downstream = await dispatchFrom("c", "d", "n3-down", [upstream]);
    failOn("c");
    attemptWakeMock.mockClear();
    as("ldr");
    const result = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.enabled = false;
    expect(result.isError).toBeFalsy();
    expect(toolPayload(result)["warnings"]).toEqual([expect.stringContaining(downstream)]);
    expect(toolPayload(result)["deadlocked"]).toEqual([expect.objectContaining({ taskId: downstream, receiptDelivered: false })]);
    expect(toolPayload(result)["deadlocked"]).toEqual([expect.not.objectContaining({ messageId: expect.anything() })]);
    expect(cancelReceipts("a", upstream)).toHaveLength(1);
    expect(cancelReceipts("c", downstream)).toHaveLength(0);
    expect(attemptWakeMock.mock.calls.map((call) => (call[0] as { toAgentKey: string }).toAgentKey)).not.toContain("c");
  });

  it("N4 并发补发：恰好一条回执，一个 true 一个 false，唤醒与审计各一次", async () => {
    const taskId = await dispatch("b", "n4");
    as("ldr");
    expect((await callTool(client, "xc_team", { action: "cancel", taskId })).isError).toBeFalsy();
    rmSync(inboxFile(stateRoot, "default", "a"));
    attemptWakeMock.mockClear();
    const results = await Promise.all([
      callTool(client, "xc_team", { action: "cancel", taskId }),
      callTool(client, "xc_team", { action: "cancel", taskId }),
    ]);
    expect(results.map((result) => toolPayload(result)["receiptReissued"]).sort()).toEqual([false, true]);
    expect(cancelReceipts("a", taskId)).toHaveLength(1);
    expect(attemptWakeMock).toHaveBeenCalledTimes(1);
    expect(events("cancel-receipt-reissued")).toHaveLength(1);
  });

  it("N5 补发唤醒被挡：三态键、延迟原因与说明完整披露", async () => {
    const taskId = await dispatch("b", "n5");
    failOn("a");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId });
    appendFailure.enabled = false;
    attemptWakeMock.mockResolvedValue({
      delivered: "mailbox", note: "gate note", wakeDeferredReason: "recipient-turn-running",
      startConfirmed: false, wakeTiers: { spawnOk: "ok", childAlive: "no", consumed: "pending" },
      wakeFailureSeen: true, failureEvidence: "evidence",
    });
    const reissue = await callTool(client, "xc_team", { action: "cancel", taskId });
    expect(toolPayload(reissue)).toMatchObject({
      receiptReissued: true, delivered: "mailbox", wakeDeferred: "recipient-turn-running",
      startConfirmed: false, wakeFailureSeen: true, failureEvidence: "evidence",
      wakeTiers: { spawnOk: "ok", childAlive: "no", consumed: "pending" },
    });
    expect(reissue.content[0]!.text).toContain("recipient-turn-running");
    expect(reissue.content[0]!.text).toContain("gate note");
    expect(events("cancel-receipt-reissued")[0]).toMatchObject({ by: "ldr", woke: false, wakeBack: "mailbox", wakeDeferred: "recipient-turn-running" });
  });

  it("N5b 补发已见唤醒失败：人可读行写失败措辞并保留逐目标失败字段", async () => {
    const taskId = await dispatch("b", "n5-failed-wake");
    failOn("a");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId });
    appendFailure.enabled = false;
    attemptWakeMock.mockResolvedValue({
      delivered: "wake", startConfirmed: false,
      wakeFailureSeen: true, failureEvidence: "sessionNotFound",
    });
    const reissue = await callTool(client, "xc_team", { action: "cancel", taskId });
    const text = reissue.content[0]!.text;
    expect(text).toContain("唤醒失败");
    expect(text).toContain("sessionNotFound");
    expect(text).not.toContain("已发起唤醒");
    expect(toolPayload(reissue)["wakeByTarget"]).toEqual([
      expect.objectContaining({ to: "a", delivered: "wake", wakeFailureSeen: true, failureEvidence: "sessionNotFound" }),
    ]);
  });

  it("idle 入口已见唤醒失败：写失败措辞而不写已发起", async () => {
    attemptWakeMock.mockResolvedValue({ delivered: "wake", startConfirmed: false, wakeFailureSeen: true, failureEvidence: "sessionNotFound" });
    as("b");
    const result = await callTool(client, "xc_team", { action: "idle", summary: "当前无待办" });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(result.content[0]!.text).toContain("唤醒失败");
    expect(result.content[0]!.text).not.toContain("已发起唤醒");
  });

  it("cancel 入口已见唤醒失败：写失败措辞而不写已发起", async () => {
    const taskId = await dispatch("b", "cancel-failed-wake");
    attemptWakeMock.mockResolvedValue({ delivered: "wake", startConfirmed: false, wakeFailureSeen: true, failureEvidence: "sessionNotFound" });
    as("ldr");
    const result = await callTool(client, "xc_team", { action: "cancel", taskId });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(result.content[0]!.text).toContain("唤醒失败");
    expect(result.content[0]!.text).not.toContain("已发起唤醒");
  });

  it("member-stop 入口已见唤醒失败：停机通知写失败措辞", async () => {
    attemptWakeMock.mockResolvedValue({ delivered: "wake", startConfirmed: false, wakeFailureSeen: true, failureEvidence: "sessionNotFound" });
    as("ldr");
    const result = await callTool(client, "xc_team", { action: "member-stop", name: "b" });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(result.content[0]!.text).toContain("唤醒失败");
    expect(result.content[0]!.text).not.toContain("已发起唤醒");
  });

  it("unblock 入口已见唤醒失败：解除通知写失败措辞", async () => {
    const taskId = await dispatch("b", "unblock-failed-wake");
    await claimAndBlock(taskId);
    await writeSession(stateRoot, {
      sessionId: "sess_b", cwd: root, startedAt: 1, lastSeen: Date.now(),
      liveness: "idle", livenessTs: Date.now(),
    });
    attemptWakeMock.mockResolvedValue({ delivered: "wake", startConfirmed: false, wakeFailureSeen: true, failureEvidence: "sessionNotFound" });
    as("a");
    const result = await callTool(client, "xc_team", { action: "unblock", taskId });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(result.content[0]!.text).toContain("唤醒失败");
    expect(result.content[0]!.text).not.toContain("已发起唤醒");
  });

  it("unblock 忙闸只陈述回合进行中，不承诺下一步补醒", async () => {
    const taskId = await dispatch("b", "unblock-busy");
    await claimAndBlock(taskId);
    await writeSession(stateRoot, {
      sessionId: "sess_b", cwd: root, startedAt: 1, lastSeen: Date.now(),
      liveness: "running", livenessTs: Date.now(),
    });
    as("a");
    const result = await callTool(client, "xc_team", { action: "unblock", taskId });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(result.content[0]!.text).toContain("已入箱（未尝试唤醒：成员回合进行中）");
    expect(result.content[0]!.text).not.toContain("补醒");
  });

  it("transfer 入口已见唤醒失败：移交通知写失败措辞", async () => {
    attemptWakeMock.mockResolvedValue({ delivered: "wake", startConfirmed: false, wakeFailureSeen: true, failureEvidence: "sessionNotFound" });
    as("ldr");
    const result = await callTool(client, "xc_team", { action: "transfer", to: "t" });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(result.content[0]!.text).toContain("唤醒失败");
    expect(result.content[0]!.text).not.toContain("已发起唤醒");
  });

  it("N10 补发入口：其他终态与无权限成员仍被拒，创建者可补发", async () => {
    const evidencePath = join(root, "n10-evidence.txt");
    writeFileSync(evidencePath, "evidence");
    const done = await dispatch("b", "n10-done", undefined, evidencePath);
    const attemptId = await start(done);
    as("b");
    expect((await callTool(client, "xc_report", { taskId: done, attemptId, status: "completed", result: "ok", evidence: [{ path: evidencePath }] })).isError).toBeFalsy();
    const cancelled = await dispatch("b", "n10-cancelled");
    as("ldr");
    expect((await callTool(client, "xc_team", { action: "cancel", taskId: cancelled })).isError).toBeFalsy();
    expect(toolPayload(await callTool(client, "xc_team", { action: "cancel", taskId: done }))["error"]).toBe("task_already_terminal");
    as("d");
    expect(toolPayload(await callTool(client, "xc_team", { action: "cancel", taskId: cancelled }))["error"]).toBe("not_lead");
    as("b");
    expect(toolPayload(await callTool(client, "xc_team", { action: "cancel", taskId: cancelled }))["error"]).toBe("not_lead");
    as("a");
    expect(toolPayload(await callTool(client, "xc_team", { action: "cancel", taskId: cancelled }))["receiptReissued"]).toBe(false);
  });

  it("N6 人工取消回执失败：cancel 审计、快照与失败审计都已落盘", async () => {
    const taskId = await dispatch("b", "n6");
    failOn("a");
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "cancel", taskId });
    appendFailure.enabled = false;
    expect(toolPayload(first)["error"]).toBe("notice_delivery_failed");
    expect(events("cancel")).toHaveLength(1);
    expect(events("cancel")[0]).toMatchObject({ committed: true, taskId });
    expect(events("cancel")[0]).not.toHaveProperty("delivered");
    expect(events("notice-delivery-failed")).toHaveLength(1);
    expect(events("notice-delivery-failed")[0]).toMatchObject({ action: "team-cancel", missingNotice: "cancel-receipt", to: "a", taskId });
    const snapshot = JSON.parse(readFileSync(snapshotFile(stateRoot, "default"), "utf8")) as { tasks: Array<{ id: string; status: string }> };
    expect(snapshot.tasks.find((item) => item.id === taskId)!.status).toBe("cancelled");
    expect((await callTool(client, "xc_team", { action: "cancel", taskId })).isError).toBeFalsy();
    expect(events("cancel")).toHaveLength(1);
  });

  it("N7 移交通知失败：lead-transfer 审计与快照已落，未写自回执、未唤醒", async () => {
    failOn("t");
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "transfer", to: "t" });
    appendFailure.enabled = false;
    expect(toolPayload(first)["error"]).toBe("notice_delivery_failed");
    expect((await readTeam(stateRoot, "default"))!.leadKey).toBe("t");
    expect(events("lead-transfer")).toHaveLength(1);
    expect(events("lead-transfer")[0]).toMatchObject({ committed: true, from: "ldr", to: "t" });
    expect(events("lead-transfer")[0]).not.toHaveProperty("messageId");
    expect(events("lead-transfer")[0]).not.toHaveProperty("delivered");
    expect(events("notice-delivery-failed")).toHaveLength(1);
    expect(events("notice-delivery-failed")[0]).toMatchObject({ action: "lead-transfer", missingNotice: "lead-transfer-notice", to: "t" });
    expect(existsSync(snapshotFile(stateRoot, "default"))).toBe(true);
    expect(rows("ldr").filter((row) => row["type"] === "lead-transfer")).toHaveLength(0);
    expect(attemptWakeMock).not.toHaveBeenCalled();
  });

  it("N8 解除排队变体：通知失败仍披露 queuedBehind，审计与快照已落", async () => {
    const running = await dispatch("b", "n8-running");
    const attemptId = await start(running);
    as("b");
    expect((await callTool(client, "xc_report", { taskId: running, attemptId, status: "blocked", error: "wait" })).isError).toBeFalsy();
    const queued = await dispatch("b", "n8-queued");
    await claimOnly(queued);
    failOn("b");
    attemptWakeMock.mockClear();
    as("a");
    const first = await callTool(client, "xc_team", { action: "unblock", taskId: running });
    appendFailure.enabled = false;
    expect(toolPayload(first)).toMatchObject({ error: "notice_delivery_failed", committed: true, queuedBehind: [queued] });
    expect(toolPayload(first)["message"]).toContain(`已恢复并排在任务 ${queued} 之后`);
    expect((await task(running)).status).toBe("claimed");
    expect(events("unblock")).toHaveLength(1);
    expect(events("unblock")[0]).toMatchObject({ committed: true, taskId: running, delivered: "skipped" });
    expect(events("unblock")[0]).not.toHaveProperty("wakeFailureSeen");
    expect(events("notice-delivery-failed")).toHaveLength(1);
    expect(events("notice-delivery-failed")[0]).toMatchObject({ action: "team-unblock", to: "b", taskId: running });
    const snapshot = JSON.parse(readFileSync(snapshotFile(stateRoot, "default"), "utf8")) as { tasks: Array<{ id: string; status: string }> };
    expect(snapshot.tasks.find((item) => item.id === running)!.status).toBe("claimed");
    expect(attemptWakeMock).not.toHaveBeenCalled();
  });

  it("N11 混合收件人：故障创建者两张、健康创建者一张，不中断其余人", async () => {
    const upstream = await dispatch("b", "n11-up");
    const downA1 = await dispatch("b", "n11-a1", [upstream]);
    const downC = await dispatchFrom("c", "d", "n11-c", [upstream]);
    const downA2 = await dispatch("b", "n11-a2", [upstream]);
    const attemptId = await start(upstream);
    failOn("a");
    as("b");
    const first = await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "failed", error: "boom" });
    appendFailure.enabled = false;
    expect(toolPayload(first)).toMatchObject({ error: "receipt_delivery_failed", committed: true });
    expect((await task(downA1)).status).toBe("cancelled");
    expect((await task(downA2)).status).toBe("cancelled");
    expect((await task(downC)).status).toBe("cancelled");
    expect(cancelReceipts("c", downC)).toHaveLength(1);
    expect(cancelReceipts("a", downA1)).toHaveLength(0);
    expect(cancelReceipts("a", downA2)).toHaveLength(0);
    expect(events("dependency-deadlock")).toHaveLength(3);
  });

  it("N12 创建者自取消后由主控补发：回执 from 保留原取消者，审计另记 by", async () => {
    const taskId = await dispatch("b", "n12");
    failOn("a");
    as("a");
    expect(toolPayload(await callTool(client, "xc_team", { action: "cancel", taskId }))["error"]).toBe("notice_delivery_failed");
    appendFailure.enabled = false;
    attemptWakeMock.mockClear();
    as("ldr");
    expect((await callTool(client, "xc_team", { action: "cancel", taskId })).isError).toBeFalsy();
    expect(cancelReceipts("a", taskId)[0]).toMatchObject({ from: "a", to: "a", cancelledBy: "a" });
    expect(events("cancel-receipt-reissued")[0]).toMatchObject({ by: "ldr", from: "a", to: "a", kind: "manual" });
    expect(attemptWakeMock).toHaveBeenCalledTimes(1);
  });

  it("Q1 依赖死锁补发：创建者另有开放任务时不唤醒", async () => {
    const other = await dispatchFrom("a", "c", "q1-other");
    await claimOnly(other, "c");
    const upstream = await dispatch("b", "q1-up");
    const downstream = await dispatchFrom("c", "b", "q1-down", [upstream]);
    const attemptId = await start(upstream);
    failOn("c");
    attemptWakeMock.mockClear();
    as("b");
    expect((await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "failed", error: "boom" })).isError).toBeFalsy();
    appendFailure.enabled = false;
    attemptWakeMock.mockClear();
    as("ldr");
    const reissue = await callTool(client, "xc_team", { action: "cancel", taskId: downstream });
    expect(toolPayload(reissue)["receiptReissued"]).toBe(true);
    expect(attemptWakeMock.mock.calls.map((call) => ({ to: (call[0] as { toAgentKey: string }).toAgentKey, reason: (call[0] as { reason: string }).reason }))).toEqual([]);
    expect(cancelReceipts("c", downstream)[0]).toMatchObject({ sourceTaskId: upstream, sourceTaskStatus: "failed" });
  });

  it("P2-1 回池解除：writeTeam 后保留 unblock 审计", async () => {
    const taskId = await dispatchFrom("a", "d", "repool-unblock");
    const attemptId = await claimOnly(taskId, "d");
    as("d");
    expect((await callTool(client, "xc_report", { taskId, attemptId, status: "blocked", error: "wait" })).isError).toBeFalsy();
    const team = (await readTeam(stateRoot, "default"))!;
    delete (team.tasks.find((item) => item.id === taskId)! as { preBlockedStatus?: string }).preBlockedStatus;
    await writeTeam(stateRoot, team);
    const before = events("unblock").length;
    as("a");
    const result = await callTool(client, "xc_team", { action: "unblock", taskId });
    expect(toolPayload(result)["repooled"]).toBe(true);
    expect((await task(taskId)).status).toBe("pending");
    expect(events("unblock")).toHaveLength(before + 1);
    expect(events("unblock").at(-1)).toMatchObject({ taskId, by: "a", status: "pending", delivered: "skipped", repooled: true });
  });

  it("P2-2 成功路径：cancel、unblock、lead-transfer 审计恢复 HEAD 字段", async () => {
    const upstream = await dispatch("b", "audit-cancel");
    await dispatchFrom("c", "d", "audit-cancel-down", [upstream]);
    as("ldr");
    const cancelled = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(cancelled.isError).toBeFalsy();
    expect(events("cancel")).toHaveLength(1);
    expect(events("cancel")[0]).toMatchObject({ taskId: upstream, by: "ldr", receiptTo: "a", delivered: "wake", deadlocked: 1 });
    expect(events("cancel")[0]).not.toHaveProperty("committed");
    expect(toolPayload(cancelled)["deadlocked"]).toEqual([expect.objectContaining({ receiptDelivered: true })]);

    const blocked = await dispatch("b", "audit-unblock");
    await claimAndBlock(blocked);
    as("a");
    const unblocked = await callTool(client, "xc_team", { action: "unblock", taskId: blocked });
    expect(unblocked.isError).toBeFalsy();
    expect(events("unblock")).toHaveLength(1);
    expect(events("unblock")[0]).toMatchObject({ taskId: blocked, by: "a", status: "claimed", delivered: toolPayload(unblocked)["delivered"] });
    expect(events("unblock")[0]).not.toHaveProperty("committed");

    as("ldr");
    const transferred = await callTool(client, "xc_team", { action: "transfer", to: "t" });
    expect(transferred.isError).toBeFalsy();
    expect(events("lead-transfer")).toHaveLength(1);
    expect(events("lead-transfer")[0]).toMatchObject({ from: "ldr", to: "t", messageId: toolPayload(transferred)["messageId"] });
  });

  it("P2-3 边沿 warnings 与主控通知 warnings 合并且去重", async () => {
    const upstream = await dispatch("b", "merge-warnings");
    const downstream = await dispatchFrom("c", "d", "merge-warnings-down", [upstream]);
    const attemptId = await start(upstream);
    failOn("c", "ldr");
    as("b");
    const result = await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "failed", error: "boom", urgent: true });
    appendFailure.enabled = false;
    const payload = toolPayload(result);
    const warnings = payload["warnings"] as string[];
    expect(warnings).toHaveLength(2);
    expect(warnings.some((line) => line.includes("lead notice not delivered:"))).toBe(true);
    expect(warnings.some((line) => line.includes(downstream))).toBe(true);
    for (const warning of warnings) expect(result.content[0]!.text).toContain(warning);
  });

  it("P3-7 上游回执失败时，已落箱的级联回执仍唤醒其创建者", async () => {
    const upstream = await dispatch("b", "wake-delivered-cascade");
    const downstream = await dispatchFrom("c", "d", "wake-delivered-cascade-down", [upstream]);
    failOn("a");
    attemptWakeMock.mockClear();
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(toolPayload(first)["error"]).toBe("notice_delivery_failed");
    expect(cancelReceipts("c", downstream)).toHaveLength(1);
    expect(attemptWakeMock.mock.calls.map((call) => (call[0] as { toAgentKey: string }).toAgentKey)).toContain("c");
    appendFailure.enabled = false;
    attemptWakeMock.mockClear();
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(toolPayload(retry)["cascadeReceiptsReissued"]).toEqual([{ taskId: downstream, to: "c", reissued: false }]);
    expect(attemptWakeMock.mock.calls.map((call) => (call[0] as { toAgentKey: string }).toAgentKey)).toEqual(["a"]);
  });

  it("A2 上游回执失败叠加首张级联写板失败：to、warnings 与补发指引齐全", async () => {
    const upstream = await dispatch("b", "a2-up");
    const downstream = await dispatchFrom("c", "d", "a2-down", [upstream]);
    await claimOnly(upstream);
    failOn("a");
    boardFailure.cancelledId = downstream;
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.enabled = false;
    expect(toolPayload(first)).toMatchObject({ error: "notice_delivery_failed", committed: true, to: "a", cascadeIncomplete: [downstream], cascadeCommitted: [] });
    expect(toolPayload(first)["warnings"]).toEqual([expect.stringContaining(upstream)]);
    expect(toolPayload(first)["message"]).toContain("再次执行 xc_team cancel 可补发上游回执");
    expect(events("notice-delivery-failed")[0]).toMatchObject({ to: "a", cascadeIncomplete: [downstream], cascadeCommitted: [] });
    const again = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(toolPayload(again)["receiptReissued"]).toBe(true);
    expect(cancelReceipts("a", upstream)).toHaveLength(1);
  });

  it("B2 同创建者两张缺失级联回执：只唤醒一次", async () => {
    const upstream = await dispatch("b", "b2-up");
    const down1 = await dispatchFrom("c", "d", "b2-d1", [upstream]);
    const down2 = await dispatchFrom("c", "d", "b2-d2", [upstream]);
    failOn("a", "c");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.enabled = false;
    attemptWakeMock.mockClear();
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(retry.isError).toBeFalsy();
    expect(cancelReceipts("c", down1)).toHaveLength(1);
    expect(cancelReceipts("c", down2)).toHaveLength(1);
    const calls = attemptWakeMock.mock.calls.filter((call) => (call[0] as { toAgentKey: string }).toAgentKey === "c");
    expect(calls).toHaveLength(1);
    expect((calls[0]![0] as { receiptIds: string[] }).receiptIds).toHaveLength(2);
  });

  it("B5 部分补发：下游失败 human 行写未送达，审计与恢复后再补齐全", async () => {
    const upstream = await dispatch("b", "b5-up");
    const downstream = await dispatchFrom("c", "d", "b5-down", [upstream]);
    failOn("a", "c");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.targets = ["c"];
    const before = events("notice-delivery-failed").length;
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(retry.isError).toBeFalsy();
    expect(retry.content[0]!.text).toContain(`Task ${downstream} already cancelled (dependency-deadlock): cancel receipt not delivered to c.`);
    expect(toolPayload(retry)["warnings"]).toEqual([expect.stringContaining(downstream)]);
    expect(events("notice-delivery-failed")).toHaveLength(before + 1);
    expect(cancelReceipts("a", upstream)).toHaveLength(1);
    expect(cancelReceipts("c", downstream)).toHaveLength(0);
    appendFailure.enabled = false;
    const final = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(toolPayload(final)["cascadeReceiptsReissued"]).toEqual([{ taskId: downstream, to: "c", reissued: true }]);
    expect(cancelReceipts("c", downstream)).toHaveLength(1);
  });

  it("B6 本任务补发追加失败：失败审计递增", async () => {
    const upstream = await dispatch("b", "b6-up");
    const downstream = await dispatchFrom("c", "d", "b6-down", [upstream]);
    failOn("a", "c");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    const before = events("notice-delivery-failed").length;
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(toolPayload(retry)).toMatchObject({ error: "notice_delivery_failed", committed: true, taskId: upstream, to: "a" });
    expect(events("notice-delivery-failed")).toHaveLength(before + 1);
    expect(cancelReceipts("a", upstream)).toHaveLength(0);
    appendFailure.enabled = false;
  });

  it("B7 两级并发重试：各恰好一条，一个 true 一个 false", async () => {
    const upstream = await dispatch("b", "b7-up");
    const downstream = await dispatchFrom("c", "d", "b7-down", [upstream]);
    failOn("a", "c");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.enabled = false;
    const results = await Promise.all([
      callTool(client, "xc_team", { action: "cancel", taskId: upstream }),
      callTool(client, "xc_team", { action: "cancel", taskId: upstream }),
    ]);
    expect(results.map((result) => toolPayload(result)["receiptReissued"]).sort()).toEqual([false, true]);
    expect(cancelReceipts("a", upstream)).toHaveLength(1);
    expect(cancelReceipts("c", downstream)).toHaveLength(1);
  });

  it("C1 人工取消补发：创建者另有开放任务仍唤醒", async () => {
    await dispatchFrom("ldr", "a", "c1-open");
    const upstream = await dispatch("b", "c1-up");
    failOn("a");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.enabled = false;
    attemptWakeMock.mockClear();
    await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(attemptWakeMock.mock.calls.map((call) => (call[0] as { toAgentKey: string }).toAgentKey)).toContain("a");
  });

  it("C2 依赖死锁单独补发：reason 与级联同为 dependency-deadlock", async () => {
    const upstream = await dispatch("b", "c2-up");
    const downstream = await dispatchFrom("c", "d", "c2-down", [upstream]);
    const attemptId = await start(upstream);
    failOn("c");
    as("b");
    await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "failed", error: "boom" });
    appendFailure.enabled = false;
    attemptWakeMock.mockClear();
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId: downstream });
    expect(attemptWakeMock).toHaveBeenCalledTimes(1);
    expect(attemptWakeMock.mock.calls[0]![0]).toMatchObject({ toAgentKey: "c", reason: "dependency-deadlock" });
  });

  it("C4 多目标唤醒：第二个目标未唤醒也进 wakeByTarget 与人读行", async () => {
    const upstream = await dispatch("b", "c4-up");
    await dispatchFrom("c", "d", "c4-down", [upstream]);
    failOn("a", "c");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.enabled = false;
    attemptWakeMock.mockImplementation(async (request: unknown) => (request as { toAgentKey: string }).toAgentKey === "c"
      ? { delivered: "mailbox", note: "c busy", wakeDeferredReason: "recipient-turn-running", startConfirmed: false, wakeFailureSeen: true }
      : { delivered: "wake", startConfirmed: true });
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(toolPayload(retry)["wakeByTarget"]).toEqual([
      { to: "a", delivered: "wake", startConfirmed: true },
      { to: "c", delivered: "mailbox", wakeDeferred: "recipient-turn-running", note: "c busy", startConfirmed: false, wakeFailureSeen: true },
    ]);
    expect(retry.content[0]!.text).toContain("本次未唤醒：c");
    expect(retry.content[0]!.text).toContain("c busy");
  });

  it("F4 补发读不到创建者邮箱：文案说明无法确认已在", async () => {
    const upstream = await dispatch("b", "f4-up");
    failOn("a");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.enabled = false;
    const file = inboxFile(stateRoot, "default", "a");
    rmSync(file, { force: true });
    mkdirSync(file);
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(toolPayload(retry)["error"]).toBe("notice_delivery_failed");
    expect(toolPayload(retry)["message"]).toContain("读不了，无法确认取消回执是否已在");
    rmdirSync(file);
  });

  it("W8 下游创建者邮箱读失败：文案说明无法确认已在", async () => {
    const upstream = await dispatch("b", "w8-up");
    const downstream = await dispatchFrom("c", "d", "w8-down", [upstream]);
    failOn("a", "c");
    as("ldr");
    await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.enabled = false;
    const file = inboxFile(stateRoot, "default", "c");
    rmSync(file, { force: true });
    mkdirSync(file);
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(retry.isError).toBeFalsy();
    expect(toolPayload(retry)["warnings"]).toEqual([expect.stringContaining("creator mailbox unreadable, cannot confirm whether the cancel receipt is already there")]);
    expect(retry.content[0]!.text).toContain("creator mailbox unreadable, cannot confirm whether the cancel receipt is already there");
    expect(retry.content[0]!.text).not.toContain(`cancel receipt not delivered to c`);
    expect(cancelReceipts("a", upstream)).toHaveLength(1);
    rmdirSync(file);
  });

  it("N13a 回报级联写板中途失败：点名未完成下游，重报不偷偷补跑", async () => {
    const upstream = await dispatch("b", "n13a-up");
    const down1 = await dispatchFrom("c", "d", "n13a-d1", [upstream]);
    const down2 = await dispatchFrom("c", "d", "n13a-d2", [upstream]);
    const attemptId = await start(upstream);
    boardFailure.remaining = 3;
    boardFailure.enabled = true;
    as("b");
    const first = await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "failed", error: "boom" });
    expect(first.isError, JSON.stringify(toolPayload(first))).toBeFalsy();
    expect(toolPayload(first)["warnings"]).toEqual([expect.stringContaining(down2)]);
    expect((await task(upstream)).status).toBe("failed");
    expect((await task(down1)).status).toBe("cancelled");
    expect((await task(down2)).status).toBe("pending");
    expect(events("dependency-deadlock").map((event) => event["taskId"])).toEqual([down1]);
    expect(events("task-edges-failed")).toHaveLength(1);
    const again = await callTool(client, "xc_report", { taskId: upstream, attemptId, status: "failed", error: "boom" });
    expect(toolPayload(again)["receiptReissued"]).toBe(false);
    expect(toolPayload(again)["cascadeIncomplete"]).toEqual([down2]);
    expect(toolPayload(again)["warnings"]).toEqual([expect.stringContaining(down2)]);
    expect(again.content[0]!.text).toContain(down2);
    expect((await task(down2)).status).toBe("pending");
  });

  it("N13b 人工取消级联写板中途失败：结构化错误点名已提交与未完成下游", async () => {
    const upstream = await dispatch("b", "n13b-up");
    const down1 = await dispatchFrom("c", "d", "n13b-d1", [upstream]);
    const down2 = await dispatchFrom("c", "d", "n13b-d2", [upstream]);
    await claimOnly(upstream);
    boardFailure.remaining = 3;
    boardFailure.enabled = true;
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(toolPayload(first)).toMatchObject({ error: "notice_delivery_failed", committed: true, taskId: upstream, missingNotice: "cascade-cancel", cascadeIncomplete: [down2], cascadeCommitted: [down1] });
    expect(toolPayload(first)["message"]).toContain(down1);
    expect(toolPayload(first)["message"]).toContain(down2);
    expect((await task(upstream)).status).toBe("cancelled");
    expect((await task(down1)).status).toBe("cancelled");
    expect((await task(down2)).status).toBe("pending");
    expect(events("dependency-deadlock").map((event) => event["taskId"])).toEqual([down1]);
    expect(events("cancel")).toHaveLength(1);
    expect(events("notice-delivery-failed")[0]).toMatchObject({ taskId: upstream, cascadeIncomplete: [down2], cascadeCommitted: [down1] });
    expect(events("task-edges-failed")).toHaveLength(0);
    const snapshot = JSON.parse(readFileSync(snapshotFile(stateRoot, "default"), "utf8")) as { tasks: Array<{ id: string; status: string }> };
    expect(snapshot.tasks.find((item) => item.id === down1)!.status).toBe("cancelled");
    expect(snapshot.tasks.find((item) => item.id === down2)!.status).toBe("pending");
    const again = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(again.isError).toBeFalsy();
    expect(toolPayload(again)["cascadeIncomplete"]).toEqual([down2]);
    expect(toolPayload(again)["warnings"]).toEqual([expect.stringContaining(down2)]);
    expect(again.content[0]!.text).toContain(down2);
    expect((await task(down2)).status).toBe("pending");
  });

  it("N2 两级回执都失败：重试上游一并补出两张，再试全部 false", async () => {
    const upstream = await dispatch("b", "n2-up");
    const downstream = await dispatchFrom("c", "d", "n2-down", [upstream]);
    await claimOnly(upstream);
    failOn("a", "c");
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    appendFailure.enabled = false;
    expect(toolPayload(first)).toMatchObject({ error: "notice_delivery_failed", committed: true, to: "a, c" });
    expect(toolPayload(first)["message"]).toContain("再次执行 xc_team cancel 即可一并补发");
    expect((await task(upstream)).status).toBe("cancelled");
    expect((await task(downstream)).status).toBe("cancelled");
    const retry = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(retry.isError, JSON.stringify(toolPayload(retry))).toBeFalsy();
    expect(toolPayload(retry)["receiptReissued"]).toBe(true);
    expect(toolPayload(retry)["cascadeReceiptsReissued"]).toEqual([{ taskId: downstream, to: "c", reissued: true }]);
    expect(cancelReceipts("a", upstream)).toHaveLength(1);
    expect(cancelReceipts("c", downstream)).toHaveLength(1);
    expect(events("cancel-receipt-reissued")).toHaveLength(2);
    expect(events("cancel-receipt-reissued").map((event) => event["taskId"]).sort()).toEqual([upstream, downstream].sort());
    const beforeA = mailboxText("a");
    const beforeC = mailboxText("c");
    attemptWakeMock.mockClear();
    const again = await callTool(client, "xc_team", { action: "cancel", taskId: upstream });
    expect(toolPayload(again)["receiptReissued"]).toBe(false);
    expect(toolPayload(again)["cascadeReceiptsReissued"]).toEqual([{ taskId: downstream, to: "c", reissued: false }]);
    expect(mailboxText("a")).toBe(beforeA);
    expect(mailboxText("c")).toBe(beforeC);
    expect(attemptWakeMock).not.toHaveBeenCalled();
  });

  it("D0 人工取消对照：首次即有一条取消回执", async () => {
    const taskId = await dispatch();
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "cancel", taskId });
    expect(first.isError).toBeFalsy();
    expect(rows("a").filter((row) => row["taskId"] === taskId && row["status"] === "cancelled")).toHaveLength(1);
  });

  it("D0 解除对照：首次即有一条解除通知", async () => {
    const taskId = await dispatch();
    await claimAndBlock(taskId);
    as("a");
    const first = await callTool(client, "xc_team", { action: "unblock", taskId });
    expect(first.isError).toBeFalsy();
    expect(rows("b").filter((row) => row["taskId"] === taskId && row["type"] === "unblock-notice")).toHaveLength(1);
  });

  it("D0 移交对照：新主控通知与原主控自回执各一条", async () => {
    as("ldr");
    const first = await callTool(client, "xc_team", { action: "transfer", to: "t" });
    expect(first.isError).toBeFalsy();
    expect(rows("t").filter((row) => row["type"] === "lead-transfer")).toHaveLength(1);
    expect(rows("ldr").filter((row) => row["type"] === "lead-transfer" && row["status"] === "completed")).toHaveLength(1);
  });
});
