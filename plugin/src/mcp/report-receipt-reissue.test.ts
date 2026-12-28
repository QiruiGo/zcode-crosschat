/** v0.10.10-05：同终态原样重报只补回执，不重跑边沿动作。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import type { TeamState } from "../core/types.js";
import { readMailbox } from "../core/mailbox.js";
import { engineLogFile, inboxFile, teamFile, witnessFile } from "../core/paths.js";
import { writeSession } from "../core/registry.js";

const { attemptWakeMock, receiptFailure } = vi.hoisted(() => ({
  attemptWakeMock: vi.fn(), receiptFailure: { enabled: false, hits: 0 },
}));
vi.mock("../core/mailbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/mailbox.js")>();
  return {
    ...actual,
    appendMailboxLocked: async (...args: Parameters<typeof actual.appendMailboxLocked>): Promise<void> => {
      if (receiptFailure.enabled && args[2] === "a") {
        receiptFailure.hits++;
        throw new Error("injected creator receipt append failure");
      }
      await actual.appendMailboxLocked(...args);
    },
  };
});
vi.mock("../engine/wake.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/wake.js")>();
  return { ...actual, attemptWake: (...args: unknown[]) => attemptWakeMock(...args) };
});

let root: string;
let stateRoot: string;
let peerRoot: string;
let fakeHome: string;
let evidencePath: string;
let client: Client;
let closeClient: () => Promise<void>;
const savedEnv = { ...process.env };
type Status = "completed" | "failed";

beforeEach(async () => {
  attemptWakeMock.mockReset();
  receiptFailure.enabled = false;
  receiptFailure.hits = 0;
  attemptWakeMock.mockResolvedValue({ delivered: "wake", startConfirmed: true });
  root = mkdtempSync(join(tmpdir(), "xc-v01010-report-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = join(root, "peers");
  fakeHome = join(root, "fake-home");
  mkdirSync(fakeHome, { recursive: true });
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"]) {
    process.env[key] = key === "HOMEDRIVE" ? fakeHome.slice(0, 2) : fakeHome;
  }
  evidencePath = join(root, "evidence.txt");
  writeFileSync(evidencePath, "original evidence");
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
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off", XC_STALE_TASK_MINUTES: "1" },
  });
  client = connection.client;
  closeClient = connection.close;
});

afterEach(async () => {
  await closeClient();
  identityStore.unbind("__stdio__");
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

function as(name: "a" | "b" | "c"): void {
  identityStore.unbind("__stdio__");
  identityStore.bind("__stdio__", {
    sessionKey: `xc:default:${name}`, teamId: "default", name, agentKey: name,
    sessionId: `sess_${name}`, role: name === "a" ? "peer" : "worker", boundAt: Date.now(),
  });
}

async function dispatch(from: "a" | "b", to: "b" | "c", title: string, dependsOn?: string[]): Promise<string> {
  as(from);
  const result = await callTool(client, "xc_dispatch", { to, title, prompt: `work ${title}`, ...(dependsOn ? { dependsOn } : {}) });
  expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
  return toolPayload(result)["taskId"] as string;
}

async function start(taskId: string, worker: "b" | "c" = "b"): Promise<string> {
  as(worker);
  const claim = await callTool(client, "xc_claim", { taskId });
  expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();
  const attemptId = toolPayload(claim)["attemptId"] as string;
  const started = await callTool(client, "xc_report", { taskId, attemptId, status: "in_progress" });
  expect(started.isError, JSON.stringify(toolPayload(started))).toBeFalsy();
  return attemptId;
}

interface Flow {
  taskId: string;
  attemptId: string;
  report: Awaited<ReturnType<typeof callTool>>;
  args: Record<string, unknown>;
}

async function reportFlow(status: Status = "completed", occupyCreatorBox = true): Promise<Flow> {
  const taskId = await dispatch("a", "b", `ticket-${status}`);
  const attemptId = await start(taskId);
  const args: Record<string, unknown> = {
    taskId, attemptId, status,
    ...(status === "completed" ? { result: "done" } : { error: "failed reason" }),
    evidence: [{ path: evidencePath }],
  };
  const box = inboxFile(stateRoot, "default", "a");
  if (occupyCreatorBox) mkdirSync(box);
  as("b");
  const report = await callTool(client, "xc_report", args);
  if (occupyCreatorBox) rmSync(box, { recursive: true });
  return { taskId, attemptId, report, args };
}

async function retry(flow: Flow, overrides: Record<string, unknown> = {}) {
  as("b");
  return callTool(client, "xc_report", { ...flow.args, ...overrides });
}

function events(name: string): Array<Record<string, unknown>> {
  if (!existsSync(engineLogFile(stateRoot))) return [];
  return readFileSync(engineLogFile(stateRoot), "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event["event"] === name);
}

function receiptRows(from = "a", taskId?: string): Array<Record<string, unknown>> {
  return readFileSync(inboxFile(stateRoot, "default", from), "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .map((row) => {
      const frame = JSON.parse(String(row["content"])) as Record<string, unknown>;
      return { ...row, ...frame };
    })
    .filter((row) => row["type"] === "task-receipt" && (taskId === undefined || row["taskId"] === taskId));
}

function task(taskId: string): TeamState["tasks"][number] {
  return (readTeamSync().tasks.find((t) => t.id === taskId))!;
}

function readTeamSync(): TeamState {
  // 同步读取当前任务板真源，供多个断言共用同一份快照。
  return JSON.parse(readFileSync(teamFile(stateRoot, "default"), "utf8")) as TeamState;
}

describe("v0.10.10-05 完成回报回执重发", () => {
  for (const status of ["completed", "failed"] as const) {
    it(`E1/E4 ${status}：失败那次原样重报能补出恰好一条回执`, async () => {
      const flow = await reportFlow(status);
      expect(flow.report.isError).toBe(true);
      expect(toolPayload(flow.report)["error"]).toBe("receipt_delivery_failed");
      attemptWakeMock.mockClear();
      const result = await retry(flow);
      expect(result.isError).toBeFalsy();
      expect(toolPayload(result)["receiptReissued"]).toBe(true);
      expect(receiptRows("a", flow.taskId)).toHaveLength(1);
      expect(attemptWakeMock).toHaveBeenCalledTimes(1);
      expect(attemptWakeMock.mock.calls[0]![0]).toMatchObject({ toAgentKey: "a", reason: "report" });
      expect(attemptWakeMock.mock.calls[0]![0]).not.toHaveProperty("urgent");
      expect(events("report-receipt-reissued")[0]).toMatchObject({ taskId: flow.taskId, from: "b", to: "a", woke: true });
    });

    it(`E2/E4 ${status}：失败载荷带 committed，板面终态与原值一致`, async () => {
      const flow = await reportFlow(status);
      const payload = toolPayload(flow.report);
      expect(payload).toMatchObject({ error: "receipt_delivery_failed", committed: true, taskId: flow.taskId, status });
      expect(payload["message"]).toContain("原样重报");
      const failed = events("report-receipt-failed");
      expect(failed).toHaveLength(1);
      expect(Object.keys(failed[0]!).sort()).toEqual(
        ["ts", "event", "teamId", "taskId", "from", "to", "status", "error"].sort(),
      );
      expect(failed[0]).toMatchObject({
        event: "report-receipt-failed", teamId: "default", taskId: flow.taskId,
        from: "b", to: "a", status, error: expect.any(String),
      });
      expect(failed[0]!["error"]).not.toBe("");
      const stored = task(flow.taskId);
      expect(stored.status).toBe(status);
      expect(stored.result).toBe(status === "completed" ? "done" : null);
      expect(stored.error).toBe(status === "failed" ? "failed reason" : null);
      expect(stored.evidence[0]!.path).toBe(evidencePath);
      expect(stored.evidence[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it(`E3/E4 ${status}：二次重报零副作用，不唤醒、不写重发审计`, async () => {
      const flow = await reportFlow(status);
      await retry(flow);
      attemptWakeMock.mockClear();
      const result = await retry(flow, { note: "ignored", urgent: true });
      expect(result.isError).toBeFalsy();
      expect(toolPayload(result)["receiptReissued"]).toBe(false);
      expect(receiptRows("a", flow.taskId)).toHaveLength(1);
      expect(events("report-receipt-reissued")).toHaveLength(1);
      expect(attemptWakeMock).not.toHaveBeenCalled();
    });
  }

  for (const kind of ["result", "attemptId", "evidence"] as const) {
    it(`E5 ${kind} 不同仍被拒，邮箱不新增`, async () => {
      const flow = await reportFlow("completed", false);
      const before = readFileSync(inboxFile(stateRoot, "default", "a"), "utf8");
      const other = join(root, "other.txt");
      writeFileSync(other, "other");
      const overrides = kind === "result" ? { result: "changed" }
        : kind === "attemptId" ? { attemptId: "different-attempt" } : { evidence: [{ path: other }] };
      const result = await retry(flow, overrides);
      expect(result.isError).toBe(true);
      expect(toolPayload(result)["error"]).toBe(kind === "attemptId" ? "stale_attempt" : "illegal_transition");
      expect(toolPayload(result)).not.toHaveProperty("receiptReissued");
      expect(readFileSync(inboxFile(stateRoot, "default", "a"), "utf8")).toBe(before);
    });
  }

  it("E6 证据文件已删除：原样重报跳过证据门，成功补回执", async () => {
    const flow = await reportFlow();
    unlinkSync(evidencePath);
    const result = await retry(flow);
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(toolPayload(result)["receiptReissued"]).toBe(true);
  });

  it("E7 证据被替换：无声明或旧声明成功，错误声明被拒", async () => {
    const flow = await reportFlow();
    const oldHash = task(flow.taskId).evidence[0]!.sha256;
    writeFileSync(evidencePath, "replacement evidence");
    const plain = await retry(flow);
    expect(plain.isError).toBeFalsy();
    expect(toolPayload(plain)["receiptReissued"]).toBe(true);
    const old = await retry(flow, { evidence: [{ path: evidencePath, sha256: oldHash }] });
    expect(old.isError).toBeFalsy();
    expect(toolPayload(old)["receiptReissued"]).toBe(false);
    const bad = await retry(flow, { evidence: [{ path: evidencePath, sha256: "0".repeat(64) }] });
    expect(bad.isError).toBe(true);
    expect(receiptRows("a", flow.taskId)).toHaveLength(1);
  });

  it("E8 并发重报：恰好一条回执，一个 true 一个 false", async () => {
    const flow = await reportFlow();
    const results = await Promise.all([retry(flow), retry(flow)]);
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(results.map((r) => toolPayload(r)["receiptReissued"]).sort()).toEqual([false, true]);
    expect(receiptRows("a", flow.taskId)).toHaveLength(1);
  });

  it("E9 回执已被读过：不新增，receiptReissued=false", async () => {
    const flow = await reportFlow("completed", false);
    as("a");
    const inbox = await callTool(client, "xc_read", { scope: "inbox" });
    expect(inbox.isError).toBeFalsy();
    const result = await retry(flow);
    expect(toolPayload(result)["receiptReissued"]).toBe(false);
    expect(receiptRows("a", flow.taskId)).toHaveLength(1);
  });

  it("E10 非创建者主控不追加通知：创建者回执仍在，重报不补", async () => {
    const taskId = await dispatch("b", "c", "urgent-notice");
    const attemptId = await start(taskId, "c");
    const args = { taskId, attemptId, status: "completed", result: "done", evidence: [{ path: evidencePath }], urgent: true };
    const leadBox = inboxFile(stateRoot, "default", "a");
    as("c");
    const report = await callTool(client, "xc_report", args);
    expect(report.isError, JSON.stringify(toolPayload(report))).toBeFalsy();
    expect(toolPayload(report)["warnings"] ?? []).not.toEqual(
      expect.arrayContaining([expect.stringContaining("lead notice not delivered:")]),
    );
    expect(receiptRows("b", taskId)).toHaveLength(1);
    expect(existsSync(leadBox)).toBe(false);
    const again = await callTool(client, "xc_report", args);
    expect(again.isError).toBeFalsy();
    expect(toolPayload(again)["receiptReissued"]).toBe(false);
    expect(receiptRows("b", taskId)).toHaveLength(1);
    expect(existsSync(leadBox)).toBe(false);
  });

  it("P2-1 重报补发再失败：已读下游通知不增、不唤醒", async () => {
    const upstream = await dispatch("a", "b", "reissue-failure-downstream");
    const downstream = await dispatch("a", "c", "reissue-failure-child", [upstream]);
    const attemptId = await start(upstream);
    const request = { taskId: upstream, attemptId, status: "completed", result: "done", evidence: [{ path: evidencePath }] };
    receiptFailure.enabled = true;
    as("b");
    expect((await callTool(client, "xc_report", request)).isError).toBe(true);
    const box = inboxFile(stateRoot, "default", "c");
    const before = readFileSync(box, "utf8");
    expect(before).toContain("unblock-notice");
    as("c");
    expect((await callTool(client, "xc_read", { scope: "inbox" })).isError).toBeFalsy();
    const afterRead = readFileSync(box, "utf8");
    as("b");
    attemptWakeMock.mockClear();
    const again = await callTool(client, "xc_report", request);
    expect(toolPayload(again)).toMatchObject({ error: "receipt_delivery_failed", committed: true, receiptReissued: false });
    expect(readFileSync(box, "utf8")).toBe(afterRead);
    expect(task(downstream).status).toBe("pending");
    expect(attemptWakeMock).not.toHaveBeenCalled();
  });

  it("P2-1 重报补发再失败：超时任务不被扫回", async () => {
    const upstream = await dispatch("a", "b", "reissue-failure-sweep");
    const attemptId = await start(upstream);
    const other = await dispatch("b", "c", "reissue-failure-other");
    await start(other, "c");
    const request = { taskId: upstream, attemptId, status: "completed", result: "done", evidence: [{ path: evidencePath }] };
    receiptFailure.enabled = true;
    as("b");
    expect((await callTool(client, "xc_report", request)).isError).toBe(true);
    const board = await readTeam(stateRoot, "default");
    board!.tasks.find((t) => t.id === other)!.updatedAt = Date.now() - 2 * 60_000;
    await writeTeam(stateRoot, board!);
    rmSync(witnessFile(stateRoot, "sess_c"), { force: true });
    attemptWakeMock.mockClear();
    const again = await callTool(client, "xc_report", request);
    expect(toolPayload(again)).toMatchObject({ error: "receipt_delivery_failed", committed: true, receiptReissued: false });
    expect(task(other).status).toBe("in_progress");
    expect(attemptWakeMock).not.toHaveBeenCalled();
  });

  it("P2-3 创建者邮箱不可读：重报仍返回结构化补发错误", async () => {
    const upstream = await dispatch("a", "b", "unreadable-creator-box");
    const attemptId = await start(upstream);
    const request = { taskId: upstream, attemptId, status: "completed", result: "done", evidence: [{ path: evidencePath }] };
    const box = inboxFile(stateRoot, "default", "a");
    mkdirSync(box);
    as("b");
    expect(toolPayload(await callTool(client, "xc_report", request))["error"]).toBe("receipt_delivery_failed");
    const again = await callTool(client, "xc_report", request);
    expect(toolPayload(again)).toMatchObject({ error: "receipt_delivery_failed", committed: true, receiptReissued: false, taskId: upstream, to: "a" });
    expect(toolPayload(again)["message"]).toContain("原样重报");
    rmSync(box, { recursive: true });
  });

  for (const status of ["blocked", "in_progress"] as const) {
    it(`P3-1 ${status} 回执失败：文案不冒充终态，重走普通路径会再记历史`, async () => {
      const upstream = await dispatch("a", "b", `nonterminal-${status}`);
      const attemptId = await start(upstream);
      const request = status === "blocked"
        ? { taskId: upstream, attemptId, status, error: "need info" }
        : { taskId: upstream, attemptId, status, note: "half-way" };
      receiptFailure.enabled = true;
      as("b");
      const first = await callTool(client, "xc_report", request);
      receiptFailure.enabled = false;
      expect(toolPayload(first)).toMatchObject({ error: "receipt_delivery_failed", committed: true, status });
      expect(toolPayload(first)["message"]).toContain(`任务板已记下这次回报（${status}），回执未送达`);
      expect(toolPayload(first)["message"]).toContain("再回报一次会按普通回报处理并再记一笔历史");
      const before = task(upstream).history.length;
      const again = await callTool(client, "xc_report", request);
      expect(again.isError).toBeFalsy();
      expect(task(upstream).history.length).toBe(before + 1);
    });
  }

  it("P3-2 补发唤醒被挡：披露延迟原因、三态键与说明", async () => {
    const flow = await reportFlow("failed");
    attemptWakeMock.mockResolvedValue({
      delivered: "mailbox", wakeDeferredReason: "recipient-turn-running", note: "turn running",
      startConfirmed: false, wakeFailureSeen: true, failureEvidence: { tier: "gate" },
    });
    const result = await retry(flow);
    expect(toolPayload(result)).toMatchObject({
      receiptReissued: true, wakeBack: "mailbox", wakeDeferred: "recipient-turn-running",
      startConfirmed: false, wakeFailureSeen: true, failureEvidence: { tier: "gate" },
    });
    expect(result.content[0]!.text).toContain("本次未唤醒：recipient-turn-running");
    expect(result.content[0]!.text).not.toContain(" 未唤醒：recipient-turn-running");
    expect(result.content[0]!.text).toContain("recipient-turn-running");
    expect(result.content[0]!.text).toContain("turn running");
    expect(events("report-receipt-reissued")[0]).toMatchObject({ woke: false, wakeBack: "mailbox", wakeDeferred: "recipient-turn-running" });
  });

  it("补发回执保留容量延后对象，审计仍不写该对象", async () => {
    const flow = await reportFlow("failed");
    const wakeDeferred = {
      reason: "capacity-red", detail: ["free-below-watermark"], watermark: 0.089,
      freeBytes: 2790000000, cooldownMs: 120000, retryAfterMs: 90000, cooldownActive: false,
    };
    attemptWakeMock.mockResolvedValue({ delivered: "mailbox", wakeDeferred });
    const result = await retry(flow);
    expect(toolPayload(result)).toMatchObject({ receiptReissued: true, wakeBack: "mailbox", wakeDeferred });
    expect(toolPayload(result)["wakeDeferred"]).toEqual(wakeDeferred);
    const event = events("report-receipt-reissued")[0];
    expect(event).toMatchObject({ woke: false, wakeBack: "mailbox" });
    expect(event).not.toHaveProperty("wakeDeferred");
  });

  it("W1 completed 上游带 pending 下游：原样重报不误报 cascadeIncomplete", async () => {
    const upstream = await dispatch("a", "b", "completed-downstream");
    const downstream = await dispatch("a", "c", "completed-child", [upstream]);
    const attemptId = await start(upstream);
    const request = { taskId: upstream, attemptId, status: "completed", result: "done", evidence: [{ path: evidencePath }] };
    as("b");
    expect((await callTool(client, "xc_report", request)).isError).toBeFalsy();
    expect((await readTeam(stateRoot, "default"))!.tasks.find((item) => item.id === downstream)!.status).toBe("pending");
    const again = await callTool(client, "xc_report", request);
    expect(toolPayload(again)["receiptReissued"]).toBe(false);
    expect(toolPayload(again)).not.toHaveProperty("cascadeIncomplete");
    expect(toolPayload(again)).not.toHaveProperty("warnings");
    expect(again.content[0]!.text).not.toContain("cascade incomplete");
  });

  it("W1b completed 上游带菱形 pending 下游：原样重报不误报 cascadeIncomplete", async () => {
    const upstream = await dispatch("a", "b", "diamond-completed");
    const other = await dispatch("a", "c", "diamond-other");
    await start(other, "c");
    const downstream = await dispatch("a", "b", "diamond-child", [upstream, other]);
    const attemptId = await start(upstream);
    const request = { taskId: upstream, attemptId, status: "completed", result: "done", evidence: [{ path: evidencePath }] };
    as("b");
    expect((await callTool(client, "xc_report", request)).isError).toBeFalsy();
    const board = (await readTeam(stateRoot, "default"))!;
    expect(board.tasks.find((item) => item.id === downstream)!.status).toBe("pending");
    expect(board.tasks.find((item) => item.id === other)!.status).toBe("in_progress");
    const again = await callTool(client, "xc_report", request);
    expect(toolPayload(again)).not.toHaveProperty("cascadeIncomplete");
    expect(toolPayload(again)).not.toHaveProperty("warnings");
    expect(again.content[0]!.text).not.toContain("cascade incomplete");
  });

  it("E11 下游通知已读：重报不再解除或重发通知", async () => {
    const upstream = await dispatch("a", "b", "upstream");
    const downstream = await dispatch("a", "c", "downstream", [upstream]);
    const attemptId = await start(upstream);
    const args = { taskId: upstream, attemptId, status: "completed", result: "done", evidence: [{ path: evidencePath }] };
    as("b");
    expect((await callTool(client, "xc_report", args)).isError).toBeFalsy();
    const before = task(downstream).status;
    expect(before).toBe("pending");
    as("c");
    expect((await callTool(client, "xc_read", { scope: "inbox" })).isError).toBeFalsy();
    const boxBefore = readFileSync(inboxFile(stateRoot, "default", "c"), "utf8");
    attemptWakeMock.mockClear();
    as("b");
    const again = await callTool(client, "xc_report", args);
    expect(again.isError, JSON.stringify(toolPayload(again))).toBeFalsy();
    expect(toolPayload(again)["receiptReissued"]).toBe(false);
    expect(task(downstream).status).toBe(before);
    expect(readFileSync(inboxFile(stateRoot, "default", "c"), "utf8")).toBe(boxBefore);
    expect(attemptWakeMock).not.toHaveBeenCalled();
  });

  it("E12 另有超时任务：重报不扫回该任务", async () => {
    const flow = await reportFlow("completed", false);
    const other = await dispatch("a", "c", "stale-other");
    const attempt = await start(other, "c");
    expect(attempt).not.toBe("");
    const board = await readTeam(stateRoot, "default");
    board!.tasks.find((t) => t.id === other)!.updatedAt = Date.now() - 2 * 60_000;
    await writeTeam(stateRoot, board!);
    rmSync(witnessFile(stateRoot, "sess_c"), { force: true });
    const again = await retry(flow);
    expect(again.isError).toBeFalsy();
    expect(task(other).status).toBe("in_progress");
  });

  it("E12 对照：同款超时夹具经正常终态回报会被扫回，证明夹具有牙", async () => {
    const upstream = await dispatch("a", "b", "sweep-control");
    const attemptId = await start(upstream);
    const other = await dispatch("a", "c", "sweep-control-other");
    await start(other, "c");
    const board = await readTeam(stateRoot, "default");
    board!.tasks.find((t) => t.id === other)!.updatedAt = Date.now() - 2 * 60_000;
    await writeTeam(stateRoot, board!);
    rmSync(witnessFile(stateRoot, "sess_c"), { force: true });
    as("b");
    const report = await callTool(client, "xc_report", {
      taskId: upstream, attemptId, status: "completed", result: "done", evidence: [{ path: evidencePath }],
    });
    expect(report.isError).toBeFalsy();
    expect(task(other).status).toBe("pending");
  });

  it("E13 首次提交回执失败时下游照常解除并收到通知", async () => {
    const upstream = await dispatch("a", "b", "upstream-failure");
    const downstream = await dispatch("a", "c", "downstream-failure", [upstream]);
    const attemptId = await start(upstream);
    receiptFailure.enabled = true;
    as("b");
    const result = await callTool(client, "xc_report", {
      taskId: upstream, attemptId, status: "completed", result: "done", evidence: [{ path: evidencePath }],
    });
    receiptFailure.enabled = false;
    expect(receiptFailure.hits).toBe(1);
    expect(toolPayload(result)).toMatchObject({ error: "receipt_delivery_failed", committed: true });
    expect(task(downstream).status).toBe("pending");
    const messages = readFileSync(inboxFile(stateRoot, "default", "c"), "utf8");
    expect(messages).toContain("unblock-notice");
    expect(messages).toContain(upstream);
  });

  it("E14 写入数：已有回执重报新增零行，缺失只补一行", async () => {
    const present = await reportFlow("completed", false);
    const before = readFileSync(inboxFile(stateRoot, "default", "a"), "utf8");
    expect((await retry(present)).isError).toBeFalsy();
    expect(readFileSync(inboxFile(stateRoot, "default", "a"), "utf8")).toBe(before);
    rmSync(inboxFile(stateRoot, "default", "a"));
    const missing = await reportFlow("failed");
    expect(existsSync(inboxFile(stateRoot, "default", "a")) ? readFileSync(inboxFile(stateRoot, "default", "a"), "utf8") : "").toBe("");
    expect((await retry(missing)).isError).toBeFalsy();
    expect(receiptRows("a", missing.taskId)).toHaveLength(1);
  });
});
