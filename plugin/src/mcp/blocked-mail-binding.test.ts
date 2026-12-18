/**
 * v0.10.10-01（补认暂停任务）回归：两处契约变更的端到端钉桩。
 *
 * 1. 绑到某次尝试的来信，收件任务暂停（blocked）期间照常送达——收件侧「开放」
 *    与 OPEN_TASK_STATUSES 对齐；终态（完成/失败/取消）、撤销回池、换代仍失效
 *    （既有边界，B 组钉桩）。
 * 2. 成员名下开放任务不止一张时，自动快照不猜绑数组第一张——来信按成员投递，
 *    不带 taskId/attemptId 与 source* 字段；恰一张带非空尝试号才取（D 组）。
 *    无绑定消息的去重键、线索归组、补醒候选、撤回边界随新事实一并钉桩（D5-D7）。
 *
 * 工具层全部走真实 MCP 入口（McpServer + Client + InMemoryTransport）；
 * XC_WAKE_ENABLED=false 不 spawn；stateRoot/peer 根/HOME 系全部钉临时目录，
 * 不触真实用户目录、真实 peer 注册表与真实安装根。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { readMailbox } from "../core/mailbox.js";
import type { TeamMessage } from "../core/types.js";
import { writeSession } from "../core/registry.js";

/** 来信正文标记（断言锚点，避免与任何既有文案撞车）。 */
const GUIDANCE = "V01010-裁决：改走 B 方案，先用只读账号重跑 A-2 步骤";
const HOME_KEYS = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"] as const;

let root: string;
let stateRoot: string;
let peerRoot: string;
let client: Client;
let closeClient: () => Promise<void>;
let savedEnv: Record<string, string | undefined>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "xc-v01010-blocked-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = mkdtempSync(join(tmpdir(), "xc-v01010-blocked-peers-"));
  // 假 HOME 四件套 + HOMEDRIVE/HOMEPATH 盘符对（同 state-root 用例的钉法）。
  const fakeHome = join(root, "home");
  mkdirSync(join(fakeHome, "AppData", "Roaming"), { recursive: true });
  mkdirSync(join(fakeHome, "AppData", "Local"), { recursive: true });
  savedEnv = {};
  for (const key of HOME_KEYS) {
    savedEnv[key] = process.env[key];
    process.env[key] = key === "APPDATA" ? join(fakeHome, "AppData", "Roaming")
      : key === "LOCALAPPDATA" ? join(fakeHome, "AppData", "Local")
      : key === "HOMEDRIVE" ? fakeHome.slice(0, 2)
      : key === "HOMEPATH" ? fakeHome.slice(2)
      : fakeHome;
  }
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
  for (const key of HOME_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(peerRoot, { recursive: true, force: true });
});

/** 真实客户端的连接键恒为 "__stdio__"——换绑即换操作者。 */
function as(name: "a" | "b"): void {
  identityStore.unbind("__stdio__");
  identityStore.bind("__stdio__", {
    sessionKey: `xc:default:${name}`, teamId: "default", name, agentKey: name,
    sessionId: `sess_${name}`, role: name === "a" ? "peer" : "worker", boundAt: Date.now(),
  });
}

/** 以 from 身份派一张无依赖单给 to，返回任务 id。 */
async function dispatchAs(from: "a" | "b", to: string, title: string): Promise<string> {
  as(from);
  const res = await callTool(client, "xc_dispatch", { to, title, prompt: `做 ${title}` });
  expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
  return toolPayload(res)["taskId"] as string;
}

/** b 消费收件箱（吃掉派发信封等既有未读），返回 payload（MCP 面：xc_read scope=inbox）。 */
async function inboxAsB(): Promise<Record<string, unknown>> {
  as("b");
  const res = await callTool(client, "xc_read", { scope: "inbox" });
  expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
  return toolPayload(res);
}

/** name 认领并（可选）回报状态，返回 attemptId。 */
async function claimAs(name: "a" | "b", taskId: string, status?: "in_progress" | "blocked", error?: string): Promise<string> {
  as(name);
  const claim = await callTool(client, "xc_claim", { taskId });
  expect(claim.isError, JSON.stringify(toolPayload(claim))).toBeFalsy();
  const attemptId = toolPayload(claim)["attemptId"] as string;
  if (status !== undefined) {
    const reported = await callTool(client, "xc_report", { taskId, attemptId, status, ...(error !== undefined ? { error } : {}) });
    expect(reported.isError, JSON.stringify(toolPayload(reported))).toBeFalsy();
  }
  return attemptId;
}

/** a 发队内消息给 b，返回响应 payload。 */
async function relayAsA(msg: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  as("a");
  const res = await callTool(client, "xc_relay", { to: "b", msg, ...extra });
  expect(res.isError, JSON.stringify(toolPayload(res))).toBeFalsy();
  return toolPayload(res);
}

/** 在工作区内写一个证据文件，返回绝对路径（completed 回单的门）。 */
function writeEvidence(name: string): string {
  const path = join(root, name);
  writeFileSync(path, `evidence for ${name}\n`, "utf8");
  return path;
}

/** name 直改任务板把 blocked 任务自解成 in_progress 后报完成（带证据）。 */
async function completeAfterUnblockAs(name: "a" | "b", taskId: string, attemptId: string, evidenceName: string): Promise<void> {
  const team = (await readTeam(stateRoot, "default"))!;
  team.tasks.find((t) => t.id === taskId)!.status = "in_progress";
  await writeTeam(stateRoot, team);
  as(name);
  const report = await callTool(client, "xc_report", {
    taskId, attemptId, status: "completed", result: "已按裁决完成",
    evidence: [{ path: writeEvidence(evidenceName) }],
  });
  expect(report.isError, JSON.stringify(toolPayload(report))).toBeFalsy();
}

/** 读箱 payload 里按标记找那条消息（顶层字段即磁盘字段）。 */
function findDelivered(payload: Record<string, unknown>, mark: string): Record<string, unknown> | undefined {
  return (payload["messages"] as Array<Record<string, unknown>> | undefined)
    ?.find((m) => typeof m["content"] === "string" && (m["content"] as string).includes(mark));
}

/** 磁盘原始行里按标记找（readMailbox 不做现行性过滤）。 */
async function rawRowOfB(mark: string): Promise<TeamMessage | undefined> {
  return (await readMailbox(stateRoot, "default", "b")).find((m) => m.content.includes(mark));
}

describe("v0.10.10-01：暂停任务来信补认与自动绑定唯一性", () => {
  describe("A 复现原件转写", () => {
    it("A1 暂停等待裁决期间，裁决意见送达并归属到暂停任务", async () => {
      const t1 = await dispatchAs("a", "b", "T1 规格裁决");
      await inboxAsB(); // 消费派发信封，使后续未读只可能是裁决来信
      const attempt = await claimAs("b", t1, "blocked", "缺少 API 规格，等 a 裁决");
      const team = (await readTeam(stateRoot, "default"))!;
      expect(team.tasks.find((t) => t.id === t1)).toMatchObject({ status: "blocked", attemptId: attempt, assignee: "b" });

      await relayAsA(GUIDANCE);
      const payload = await inboxAsB();
      const hit = findDelivered(payload, GUIDANCE);
      expect(hit, `blocked 期间的裁决来信应送达 b；实际收件 payload=${JSON.stringify(payload["messages"])}`).toBeDefined();
      expect(hit!["taskId"]).toBe(t1);
      expect(hit!["attemptId"]).toBe(attempt);

      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.readAt).toBeDefined();
      expect(row!.discardedAt).toBeUndefined();
    });

    it("A2 送达后不重复投递，解除暂停后再读也不复活", async () => {
      const t1 = await dispatchAs("a", "b", "T1 规格裁决");
      await inboxAsB();
      await claimAs("b", t1, "blocked", "缺少 API 规格，等 a 裁决");
      await relayAsA(GUIDANCE);
      await inboxAsB(); // 送达一次

      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.readAt).toBeDefined();
      expect(row!.discardedAt).toBeUndefined();

      const team = (await readTeam(stateRoot, "default"))!;
      team.tasks.find((t) => t.id === t1)!.status = "in_progress";
      await writeTeam(stateRoot, team);
      const second = await inboxAsB();
      expect(JSON.stringify(second["messages"]), "已读件不复活").not.toContain(GUIDANCE);
      expect((await readMailbox(stateRoot, "default", "b")).filter((m) => m.content.includes(GUIDANCE)), "磁盘仍只有一行").toHaveLength(1);
    });

    it("A3 对照：任务进行中时同一封来信照常送达，仍绑定该任务（既有行为钉桩）", async () => {
      const t1 = await dispatchAs("a", "b", "T1 对照");
      await inboxAsB();
      const attempt = await claimAs("b", t1, "in_progress");
      await relayAsA(GUIDANCE);
      const payload = await inboxAsB();
      const hit = findDelivered(payload, GUIDANCE);
      expect(hit).toBeDefined();
      expect(hit!["taskId"]).toBe(t1);
      expect(hit!["attemptId"]).toBe(attempt);
    });

    it("A4 收件人有两张开放任务（暂停加进行中）时来信不绑任务、照常送达", async () => {
      const t1 = await dispatchAs("a", "b", "T1 旧单");
      await claimAs("b", t1, "blocked", "等裁决");
      const t2 = await dispatchAs("a", "b", "T2 新单");
      await claimAs("b", t2, "in_progress");
      expect(t2).not.toBe(t1);

      await relayAsA(GUIDANCE);
      const payload = await inboxAsB();
      const hit = findDelivered(payload, GUIDANCE);
      expect(hit, `多任务收件人来信应照常送达；实际 payload=${JSON.stringify(payload["messages"])}`).toBeDefined();
      expect(hit!["taskId"]).toBeUndefined();
      expect(hit!["attemptId"]).toBeUndefined();
    });
  });

  describe("B 现行性情形（含 failed 终态钉桩）", () => {
    it.each([
      ["已认领", undefined],
      ["进行中", "in_progress"],
      ["暂停中同一尝试", "blocked"],
    ] as const)("B 送达：收件任务%s时绑同一尝试的来信现行", async (_label, report) => {
      const t1 = await dispatchAs("a", "b", "T1");
      await inboxAsB();
      const attempt = await claimAs("b", t1, report, report === "blocked" ? "等裁决" : undefined);
      await relayAsA(GUIDANCE);
      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).toContain(GUIDANCE);
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.taskId).toBe(t1);
      expect(row!.attemptId).toBe(attempt);
      expect(row!.discardedAt).toBeUndefined();
      expect(row!.readAt).toBeDefined();
    });

    it("B 失效：任务完成后绑该尝试的来信被判陈旧并落 discardedAt（既有行为钉桩）", async () => {
      const t1 = await dispatchAs("a", "b", "T1");
      await inboxAsB();
      const attempt = await claimAs("b", t1, "blocked", "等裁决");
      await relayAsA(GUIDANCE);
      await completeAfterUnblockAs("b", t1, attempt, "evidence-b-completed.txt");

      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).not.toContain(GUIDANCE);
      expect(payload["staleDiscarded"]).toBe(1);
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.discardedAt).toBeDefined();
    });

    it("B 失效：任务报 failed 后绑该尝试的来信被判陈旧并落 discardedAt（既有行为钉桩）", async () => {
      const t1 = await dispatchAs("a", "b", "T1");
      await inboxAsB();
      const attempt = await claimAs("b", t1, "blocked", "等裁决");
      await relayAsA(GUIDANCE);
      // blocked → failed 无迁移边：照「完成」那条先自解（直改任务板）再报 failed。
      const team = (await readTeam(stateRoot, "default"))!;
      team.tasks.find((t) => t.id === t1)!.status = "in_progress";
      await writeTeam(stateRoot, team);
      as("b");
      const report = await callTool(client, "xc_report", {
        taskId: t1, attemptId: attempt, status: "failed", error: "外部依赖不可用，无法继续",
      });
      expect(report.isError, JSON.stringify(toolPayload(report))).toBeFalsy();

      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).not.toContain(GUIDANCE);
      expect(payload["staleDiscarded"]).toBe(1);
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.discardedAt).toBeDefined();
    });

    it("B 失效：任务被创建者取消后来信失效（既有行为钉桩）", async () => {
      const t1 = await dispatchAs("a", "b", "T1");
      await inboxAsB();
      await claimAs("b", t1, "blocked", "等裁决");
      await relayAsA(GUIDANCE);
      as("a");
      const cancel = await callTool(client, "xc_team", { action: "cancel", taskId: t1 });
      expect(cancel.isError, JSON.stringify(toolPayload(cancel))).toBeFalsy();

      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).not.toContain(GUIDANCE);
      expect(payload["staleDiscarded"]).toBe(1);
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.discardedAt).toBeDefined();
    });

    it("B 失效：任务撤销回池（pending、assignee 与 attemptId 置空）后来信失效（既有行为钉桩）", async () => {
      const t1 = await dispatchAs("a", "b", "T1");
      await inboxAsB();
      await claimAs("b", t1, "blocked", "等裁决");
      await relayAsA(GUIDANCE);
      const team = (await readTeam(stateRoot, "default"))!;
      const task = team.tasks.find((t) => t.id === t1)!;
      task.status = "pending";
      task.assignee = null;
      task.attemptId = null;
      await writeTeam(stateRoot, team);

      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).not.toContain(GUIDANCE);
      expect(payload["staleDiscarded"]).toBe(1);
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.discardedAt).toBeDefined();
    });

    it("B 失效：换代（attemptId 换新）后来信失效（既有行为钉桩）", async () => {
      const t1 = await dispatchAs("a", "b", "T1");
      await inboxAsB();
      await claimAs("b", t1, "blocked", "等裁决");
      await relayAsA(GUIDANCE);
      const team = (await readTeam(stateRoot, "default"))!;
      team.tasks.find((t) => t.id === t1)!.attemptId = randomUUID();
      await writeTeam(stateRoot, team);

      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).not.toContain(GUIDANCE);
      expect(payload["staleDiscarded"]).toBe(1);
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.discardedAt).toBeDefined();
    });

    it("B 失效：来源任务先到终态且与快照状态不同（既有行为钉桩）", async () => {
      const ta = await dispatchAs("b", "a", "TA 来源单");
      const attempt = await claimAs("a", ta, "in_progress");
      await relayAsA(GUIDANCE); // a 名下恰一张开放任务 → 来信带来源字段
      const sent = await rawRowOfB(GUIDANCE);
      expect(sent).toBeDefined();
      expect(sent!.sourceTaskId).toBe(ta);
      expect(sent!.sourceTaskStatus).toBe("in_progress");
      await completeAfterUnblockAs("a", ta, attempt, "evidence-a-completed.txt");

      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).not.toContain(GUIDANCE);
      expect(payload["staleDiscarded"]).toBe(1);
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.discardedAt).toBeDefined();
    });
  });

  describe("C 收件人多任务 × 消息档位（3×3）", () => {
    it.each(
      [
        { board: "仅暂停", second: "none" },
        { board: "暂停加已认领", second: "claimed" },
        { board: "暂停加进行中", second: "in_progress" },
      ].flatMap((b) => [
        { board: b.board, second: b.second, kind: "普通", args: {} as Record<string, unknown> },
        { board: b.board, second: b.second, kind: "加急", args: { urgent: true } as Record<string, unknown> },
        { board: b.board, second: b.second, kind: "中断", args: { interrupt: true } as Record<string, unknown> },
      ]),
    )("C $board 的$kind来信：送达且绑定符合唯一开放规则", async ({ board, second, kind, args }) => {
      const mark = `C-${board}-${kind}：${GUIDANCE}`;
      const t1 = await dispatchAs("a", "b", `T1 ${board}`);
      const attempt1 = await claimAs("b", t1, "blocked", "等裁决");
      if (second !== "none") {
        const t2 = await dispatchAs("a", "b", `T2 ${board}`);
        await claimAs("b", t2, second === "claimed" ? undefined : "in_progress");
      }
      await inboxAsB(); // 消费派发信封，使后续未读只可能是本次来信

      await relayAsA(mark, args);
      const payload = await inboxAsB();
      const hit = findDelivered(payload, mark);
      expect(hit, `${board} 的${kind}来信应送达；实际 payload=${JSON.stringify(payload["messages"])}`).toBeDefined();
      if (board === "仅暂停") {
        expect(hit!["taskId"]).toBe(t1);
        expect(hit!["attemptId"]).toBe(attempt1);
      } else {
        expect(hit!["taskId"]).toBeUndefined();
        expect(hit!["attemptId"]).toBeUndefined();
      }
      if (kind === "加急") expect(hit!["urgent"]).toBe(true);
      if (kind === "中断") expect(hit!["interrupt"]).toBe(true);
    });
  });

  describe("D 自动绑定唯一性", () => {
    it("D1 多任务发件人：自动来源快照只在名下恰一张带尝试的开放任务时落字段", async () => {
      const ta1 = await dispatchAs("b", "a", "TA1 暂停单");
      const attempt1 = await claimAs("a", ta1, "blocked", "等输入");
      const ta2 = await dispatchAs("b", "a", "TA2 执行单");
      const attempt2 = await claimAs("a", ta2, "in_progress");
      await inboxAsB();

      // 两张开放任务：来信与派单信封都不带来源字段。
      const mark2 = "D1-多任务发件人：无来源快照";
      await relayAsA(mark2);
      const row = await rawRowOfB(mark2);
      expect(row).toBeDefined();
      expect(row!.sourceTaskId).toBeUndefined();
      expect(row!.sourceAttemptId).toBeUndefined();
      expect(row!.sourceTaskStatus).toBeUndefined();
      const t3 = await dispatchAs("a", "b", "T3 派单信封-多任务发件人");
      const envelope = (await readMailbox(stateRoot, "default", "b")).find((m) => m.taskId === t3);
      expect(envelope).toBeDefined();
      expect(envelope!.sourceTaskId).toBeUndefined();
      expect(envelope!.sourceAttemptId).toBeUndefined();
      expect(envelope!.sourceTaskStatus).toBeUndefined();

      // 终掉执行单后名下恰一张（暂停单，带尝试）：来信与派单信封都指向它。
      as("a");
      const report = await callTool(client, "xc_report", {
        taskId: ta2, attemptId: attempt2,
        status: "completed", result: "done", evidence: [{ path: writeEvidence("evidence-d1.txt") }],
      });
      expect(report.isError, JSON.stringify(toolPayload(report))).toBeFalsy();

      const mark1 = "D1-恰一张开放任务：来源快照指向它";
      await relayAsA(mark1);
      const row1 = await rawRowOfB(mark1);
      expect(row1).toBeDefined();
      expect(row1!.sourceTaskId).toBe(ta1);
      expect(row1!.sourceAttemptId).toBe(attempt1);
      expect(row1!.sourceTaskStatus).toBe("blocked");
      const t4 = await dispatchAs("a", "b", "T4 派单信封-恰一张开放任务");
      const envelope4 = (await readMailbox(stateRoot, "default", "b")).find((m) => m.taskId === t4);
      expect(envelope4).toBeDefined();
      expect(envelope4!.sourceTaskId).toBe(ta1);
      expect(envelope4!.sourceAttemptId).toBe(attempt1);
      expect(envelope4!.sourceTaskStatus).toBe("blocked");
    });

    it("D3 两端都多任务：来信既无来源字段也无任务绑定，照常送达", async () => {
      const ta1 = await dispatchAs("b", "a", "TA1 暂停单");
      await claimAs("a", ta1, "blocked", "等输入");
      const ta2 = await dispatchAs("b", "a", "TA2 执行单");
      await claimAs("a", ta2, "in_progress");
      const t1 = await dispatchAs("a", "b", "T1 暂停单");
      await claimAs("b", t1, "blocked", "等裁决");
      const t2 = await dispatchAs("a", "b", "T2 执行单");
      await claimAs("b", t2, "in_progress");
      await inboxAsB();

      await relayAsA(GUIDANCE);
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.sourceTaskId).toBeUndefined();
      expect(row!.sourceAttemptId).toBeUndefined();
      expect(row!.sourceTaskStatus).toBeUndefined();
      expect(row!.taskId).toBeUndefined();
      expect(row!.attemptId).toBeUndefined();
      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).toContain(GUIDANCE);
    });

    it("D4 显式来源：多任务发件人显式指定仍按现行规则（既有行为钉桩）", async () => {
      const tb = await dispatchAs("a", "b", "TB 收件人单");
      const attemptB = await claimAs("b", tb, "in_progress");
      const ta1 = await dispatchAs("b", "a", "TA1 暂停单");
      const attemptA1 = await claimAs("a", ta1, "blocked", "等输入");
      const ta2 = await dispatchAs("b", "a", "TA2 执行单");
      await claimAs("a", ta2, "in_progress");
      await inboxAsB();

      // 显式成对字段：接受并落三个字段。
      const mark = "D4-显式来源：落字段";
      await relayAsA(mark, { sourceTaskId: ta1, sourceAttemptId: attemptA1 });
      const row = await rawRowOfB(mark);
      expect(row).toBeDefined();
      expect(row!.sourceTaskId).toBe(ta1);
      expect(row!.sourceAttemptId).toBe(attemptA1);
      expect(row!.sourceTaskStatus).toBe("blocked");

      // 传别人的任务：stale_source_attempt 硬拒。
      as("a");
      const foreign = await callTool(client, "xc_relay", { to: "b", msg: "D4-外国来源", sourceTaskId: tb, sourceAttemptId: attemptB });
      expect(foreign.isError).toBeTruthy();
      expect(toolPayload(foreign)["error"]).toBe("stale_source_attempt");
      expect(await rawRowOfB("D4-外国来源")).toBeUndefined();

      // 显式来源的任务完成后该来信失效。
      await completeAfterUnblockAs("a", ta1, attemptA1, "evidence-d4.txt");
      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).not.toContain(mark);
      const staleRow = await rawRowOfB(mark);
      expect(staleRow).toBeDefined();
      expect(staleRow!.discardedAt).toBeDefined();
    });

    it("D5 未读同文重发判 duplicate，磁盘只有一行", async () => {
      const t1 = await dispatchAs("a", "b", "T1 暂停单");
      await claimAs("b", t1, "blocked", "等裁决");
      const t2 = await dispatchAs("a", "b", "T2 执行单");
      await claimAs("b", t2, "in_progress");
      await inboxAsB();
      const mark = "D5-同文重发";
      await relayAsA(mark);
      const second = await relayAsA(mark);
      expect(second["delivered"]).toBe("duplicate");
      expect((await readMailbox(stateRoot, "default", "b")).filter((m) => m.content === mark)).toHaveLength(1);
    });

    it("D5 第一条读过之后再发同文，磁盘变两行", async () => {
      const t1 = await dispatchAs("a", "b", "T1 暂停单");
      await claimAs("b", t1, "blocked", "等裁决");
      const t2 = await dispatchAs("a", "b", "T2 执行单");
      await claimAs("b", t2, "in_progress");
      await inboxAsB();
      const mark = "D5-读后再发";
      await relayAsA(mark);
      await inboxAsB(); // 读走第一条（无绑定件已读即退出去重键）
      const second = await relayAsA(mark);
      expect(second["delivered"]).not.toBe("duplicate");
      expect((await readMailbox(stateRoot, "default", "b")).filter((m) => m.content === mark)).toHaveLength(2);
    });

    it("D5 收件人从恰一张开放任务变两张后再发同文，去重键不同再投一条", async () => {
      const t1 = await dispatchAs("a", "b", "T1 暂停单");
      await inboxAsB();
      await claimAs("b", t1, "blocked", "等裁决");
      const mark = "D5-绑定变化后再发";
      await relayAsA(mark); // 此刻恰一张开放任务 → 绑 T1
      const firstRow = await rawRowOfB(mark);
      expect(firstRow).toBeDefined();
      expect(firstRow!.taskId).toBe(t1);

      const t2 = await dispatchAs("a", "b", "T2 执行单");
      await claimAs("b", t2, "in_progress");
      const second = await relayAsA(mark); // 两张开放任务 → 无绑定，键不同
      expect(second["delivered"]).not.toBe("duplicate");
      const rows = (await readMailbox(stateRoot, "default", "b")).filter((m) => m.content === mark);
      expect(rows).toHaveLength(2);
      expect(rows[1]!.taskId).toBeUndefined();
      expect(rows[1]!.attemptId).toBeUndefined();
    });

    it("D6 线程读取：无绑定来信不进任务号线索窗口，整箱读仍送达", async () => {
      const t1 = await dispatchAs("a", "b", "T1 暂停单");
      await claimAs("b", t1, "blocked", "等裁决");
      const t2 = await dispatchAs("a", "b", "T2 执行单");
      await claimAs("b", t2, "in_progress");
      await inboxAsB();
      await relayAsA(GUIDANCE);

      as("b");
      const threadRead = await callTool(client, "xc_read", { scope: "inbox", thread: t2 });
      expect(threadRead.isError, JSON.stringify(toolPayload(threadRead))).toBeFalsy();
      expect(JSON.stringify(toolPayload(threadRead)["messages"]), "按任务号读线索看不到无绑定来信").not.toContain(GUIDANCE);
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.taskId, "前提：这条来信确实无任务绑定").toBeUndefined();
      expect(row!.attemptId).toBeUndefined();
      expect(row!.readAt, "窗口外保持未读").toBeUndefined();

      const payload = await inboxAsB();
      expect(JSON.stringify(payload["messages"])).toContain(GUIDANCE);
    });

    it("D7 撤回：无绑定来信未读时可整行删除并投 withdrawal-notice（既有行为钉桩）", async () => {
      const t1 = await dispatchAs("a", "b", "T1 暂停单");
      await claimAs("b", t1, "blocked", "等裁决");
      const t2 = await dispatchAs("a", "b", "T2 执行单");
      await claimAs("b", t2, "in_progress");
      await inboxAsB();
      const sent = await relayAsA(GUIDANCE);
      const messageId = sent["messageId"] as string;

      as("a");
      const withdraw = await callTool(client, "xc_relay", { to: "b", withdrawMessageIds: [messageId] });
      expect(withdraw.isError, JSON.stringify(toolPayload(withdraw))).toBeFalsy();
      expect(toolPayload(withdraw)["withdrawn"]).toEqual([messageId]);

      const raw = await readMailbox(stateRoot, "default", "b");
      expect(raw.find((m) => m.id === messageId), "整行删除").toBeUndefined();
      const notice = raw.find((m) => m.content.includes("withdrawal-notice"));
      expect(notice, "收件箱出现 withdrawal-notice").toBeDefined();
      expect(notice!.content).toContain(messageId);
    });

    it("D8 两张开放任务只有一张带尝试号（直改 T2 attemptId=null）：来信不绑任务、照常送达", async () => {
      const t1 = await dispatchAs("a", "b", "T1 暂停单");
      await claimAs("b", t1, "blocked", "等裁决");
      const t2 = await dispatchAs("a", "b", "T2 执行单");
      await claimAs("b", t2, "in_progress");
      expect(t2).not.toBe(t1);
      // 工具路径造不出「开放但无尝试号」：直改任务板清空 T2 的尝试号，
      // 钉 soleOpenTaskWithAttempt 的「开放总数恰一」条件——不是「带尝试的恰一张」。
      const team = (await readTeam(stateRoot, "default"))!;
      team.tasks.find((t) => t.id === t2)!.attemptId = null;
      await writeTeam(stateRoot, team);

      await relayAsA(GUIDANCE);
      const payload = await inboxAsB();
      const hit = findDelivered(payload, GUIDANCE);
      expect(hit, `应照常送达且不绑任务；实际 payload=${JSON.stringify(payload["messages"])}`).toBeDefined();
      expect(hit!["taskId"]).toBeUndefined();
      expect(hit!["attemptId"]).toBeUndefined();
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.taskId).toBeUndefined();
      expect(row!.attemptId).toBeUndefined();
      expect(row!.readAt).toBeDefined();
      expect(row!.discardedAt).toBeUndefined();
    });

    it("D9 数组第一张是健康任务（进行中在前、暂停在后）：来信无绑定，收件任务完成后仍送达", async () => {
      const t1 = await dispatchAs("a", "b", "T1 执行单");
      const t2 = await dispatchAs("a", "b", "T2 暂停单");
      const attempt1 = await claimAs("b", t1, "in_progress");
      expect(t2).not.toBe(t1);
      // 认领闸使工具可达的两张开放任务布局只有「暂停在前」；「健康在前」只能
      // 直改任务板构造（属主 b、带新尝试号的暂停单排在数组第二）。
      const team = (await readTeam(stateRoot, "default"))!;
      const t2task = team.tasks.find((t) => t.id === t2)!;
      t2task.status = "blocked";
      t2task.assignee = "b";
      t2task.attemptId = randomUUID();
      await writeTeam(stateRoot, team);
      await inboxAsB(); // 消费两张派发信封，使后续未读只可能是本次来信

      await relayAsA(GUIDANCE); // 来信不读，先报完成 T1 再读箱
      as("b");
      const report = await callTool(client, "xc_report", {
        taskId: t1, attemptId: attempt1, status: "completed", result: "已完成",
        evidence: [{ path: writeEvidence("evidence-d9.txt") }],
      });
      expect(report.isError, JSON.stringify(toolPayload(report))).toBeFalsy();

      const payload = await inboxAsB();
      const hit = findDelivered(payload, GUIDANCE);
      expect(hit, `第一张健康时不得猜绑，完成后仍应送达；实际 payload=${JSON.stringify(payload["messages"])}`).toBeDefined();
      expect(hit!["taskId"]).toBeUndefined();
      expect(hit!["attemptId"]).toBeUndefined();
      const row = await rawRowOfB(GUIDANCE);
      expect(row).toBeDefined();
      expect(row!.taskId).toBeUndefined();
      expect(row!.attemptId).toBeUndefined();
      expect(row!.readAt).toBeDefined();
      expect(row!.discardedAt).toBeUndefined();
    });
  });
});
