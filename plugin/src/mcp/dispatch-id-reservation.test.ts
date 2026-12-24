/** v0.10.13：派单先提交任务板，再落信封，最后补投递状态。 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createToolCore, type ToolCore } from "./core.js";
import { identityStore } from "./identity.js";
import { payloadOf, type ToolResult } from "./protocol.js";
import { makeTask, newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { isCurrentMail, readMailbox } from "../core/mailbox.js";
import { handleRead } from "./tools-read.js";
import { engineLogFile, inboxFile, teamFile } from "../core/paths.js";
import { writeSession } from "../core/registry.js";
import { createTeamOverviewCore } from "./tools-overview.js";

const inject = vi.hoisted(() => ({
  failBoard: null as "first" | "second" | null,
  failEnvelope: false,
  boardHits: 0,
  envelopeHits: 0,
  wakeHits: 0,
}));
vi.mock("../core/mailbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/mailbox.js")>();
  return {
    ...actual,
    appendMailboxLocked: async (...args: Parameters<typeof actual.appendMailboxLocked>): Promise<void> => {
      if (inject.failEnvelope && args[2] === "b") {
        inject.envelopeHits++;
        throw new Error("injected envelope write failure");
      }
      await actual.appendMailboxLocked(...args);
    },
  };
});
vi.mock("../core/atomic.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/atomic.js")>();
  return {
    ...actual,
    writeFileAtomic: async (file: string, content: string): Promise<void> => {
      const target = file.replaceAll("\\", "/");
      if (inject.failBoard !== null && target.endsWith("/team.json")) {
        inject.boardHits++;
        if (inject.failBoard === "first" || inject.boardHits === 2) {
          throw new Error("injected team write failure");
        }
      }
      await actual.writeFileAtomic(file, content);
    },
  };
});
vi.mock("../engine/wake.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/wake.js")>();
  return {
    ...actual,
    attemptWake: async () => {
      inject.wakeHits++;
      return { delivered: "mailbox" as const, note: "wake-disabled: test" };
    },
  };
});

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
let root: string;
let stateRoot: string;
let peerRoot: string;
let core: ToolCore;
let secondCore: ToolCore;
let recipientCore: ToolCore;
let overviewCore: ReturnType<typeof createTeamOverviewCore>;
let bundle: string;

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeAll(async () => {
  const entry = join(temp("xc-v01013-dispatch-bundle-"), "dispatch-child.ts");
  const out = join(dirname(entry), "dispatch-child.mjs");
  const source = `
import { createToolCore } from ${JSON.stringify(join(SRC, "mcp", "core.ts").replaceAll("\\", "/"))};
import { identityStore } from ${JSON.stringify(join(SRC, "mcp", "identity.ts").replaceAll("\\", "/"))};
import { payloadOf } from ${JSON.stringify(join(SRC, "mcp", "protocol.ts").replaceAll("\\", "/"))};
const [stateRoot, workspace, peerRoot, sender] = process.argv.slice(2);
const core = createToolCore({ stateRoot, workspace, env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" } });
identityStore.bind("child", { sessionKey: "xc:default:" + sender, teamId: "default", name: sender, agentKey: sender, sessionId: "sess_" + sender, role: "peer", boundAt: Date.now() });
const result = await core.xc_dispatch({ to: "b", title: "same-ticket", prompt: "cross-process" }, "child");
process.stdout.write(JSON.stringify(payloadOf(result)));
`;
  await build({ stdin: { contents: source, resolveDir: SRC, loader: "ts" }, outfile: out, bundle: true, platform: "node", target: "node22", format: "esm", logLevel: "silent" });
  bundle = out;
}, 60_000);

beforeEach(async () => {
  inject.failBoard = null;
  inject.failEnvelope = false;
  inject.boardHits = 0;
  inject.envelopeHits = 0;
  inject.wakeHits = 0;
  root = temp("xc-v01013-dispatch-");
  stateRoot = join(root, ".crosschat");
  peerRoot = join(root, "peers");
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
    { key: "c", sessionId: "sess_c", role: "peer", joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const sid of ["sess_a", "sess_b", "sess_c"]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  }
  const deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" } };
  core = createToolCore(deps);
  secondCore = createToolCore(deps);
  recipientCore = createToolCore(deps);
  overviewCore = createTeamOverviewCore(deps);
  as("a", core);
  as("c", secondCore);
  as("b", recipientCore);
});

afterEach(async () => {
  inject.failBoard = null;
  inject.failEnvelope = false;
  identityStore.unbind("conn-a");
  identityStore.unbind("conn-c");
  identityStore.unbind("conn-b");
  rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function as(name: "a" | "b" | "c", target: ToolCore = core): void {
  const conn = name === "a" ? "conn-a" : name === "b" ? "conn-b" : "conn-c";
  identityStore.unbind(conn);
  identityStore.bind(conn, {
    sessionKey: `xc:default:${name}`, teamId: "default", name, agentKey: name,
    sessionId: `sess_${name}`, role: name === "b" ? "worker" : "peer", boundAt: Date.now(),
  });
  void target;
}

const OLD_PROMPT = "v01013-dispatch-old-prompt";
const NEW_PROMPT = "v01013-dispatch-new-prompt";

async function dispatch(title: string, prompt: string, target: ToolCore = core): Promise<ToolResult> {
  return target.xc_dispatch({ to: "b", title, prompt }, target === core ? "conn-a" : "conn-c");
}

function mailboxBytes(): string | null {
  const file = inboxFile(stateRoot, "default", "b");
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

async function engineEvents(): Promise<Array<Record<string, unknown>>> {
  try {
    return readFileSync(engineLogFile(stateRoot), "utf8")
      .split("\n").filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function failedDispatch(): Promise<string> {
  const before = readFileSync(teamFile(stateRoot, "default"), "utf8");
  const mailBefore = mailboxBytes();
  inject.failBoard = "first";
  const failed = await dispatch("RESERVED-TICKET", OLD_PROMPT);
  inject.failBoard = null;
  expect(failed.isError).toBe(true);
  expect(payloadOf(failed)["error"]).toBe("internal");
  expect(inject.boardHits).toBe(1);
  expect(readFileSync(teamFile(stateRoot, "default"), "utf8")).toBe(before);
  expect(mailboxBytes()).toBe(mailBefore);
  expect(inject.wakeHits).toBe(0);
  return `${(await readTeam(stateRoot, "default"))!.era}-t${(await readTeam(stateRoot, "default"))!.seq + 1}`;
}

function runChild(sender: "a" | "c"): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle, stateRoot, root, peerRoot, sender], {
      cwd: root,
      env: { ...process.env, XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off", TEMP: tmpdir(), TMP: tmpdir() },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`child exit ${code}: ${stderr}`));
      else {
        try { resolve(JSON.parse(stdout) as Record<string, unknown>); }
        catch (error) { reject(new Error(`child output invalid: ${stdout}; ${stderr}; ${String(error)}`)); }
      }
    });
  });
}

describe("v0.10.13 派单写序与补偿", () => {
  it("R1 任务板提交失败：板面与邮箱字节不变、无唤醒、回执报错", async () => {
    const expectedId = await failedDispatch();
    expect(expectedId).toContain("-t1");
  });

  it("R2 任务板提交失败后同票重派：安全复用原号且无旧信封", async () => {
    const expectedId = await failedDispatch();
    const next = await dispatch("RESERVED-TICKET", OLD_PROMPT);
    expect(next.isError).toBeFalsy();
    expect(payloadOf(next)["taskId"]).toBe(expectedId);
    const box = await readMailbox(stateRoot, "default", "b");
    expect(box).toHaveLength(1);
    expect(box[0]!.content).toContain(OLD_PROMPT);
  });

  it("R3 正常路径：回执字段、落箱内容与唤醒次数保持不变", async () => {
    const res = await dispatch("normal-ticket", NEW_PROMPT);
    expect(res.isError).toBeFalsy();
    expect(payloadOf(res)).toMatchObject({ status: "pending", delivered: "mailbox", messageId: expect.any(String) });
    expect(payloadOf(res)["warnings"]).toBeUndefined();
    expect(inject.wakeHits).toBe(1);
    const team = (await readTeam(stateRoot, "default"))!;
    expect(team.tasks).toHaveLength(1);
    expect(team.tasks[0]!.dispatchDelivery).toBe("sent");
    const box = await readMailbox(stateRoot, "default", "b");
    expect(box).toHaveLength(1);
    expect(box[0]!.taskId).toBe(team.tasks[0]!.id);
    expect(box[0]!.content).toBe(JSON.stringify({ type: "task-assignment", teamId: "default", title: "normal-ticket", prompt: NEW_PROMPT, acceptance: "" }));
  });

  it("R4 任务板提交失败后读侧无孤儿，认领仍得 unknown task", async () => {
    const taskId = await failedDispatch();
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
    const claim = await core.xc_claim({ taskId }, "conn-a");
    expect(claim.isError).toBe(true);
    expect(JSON.stringify(payloadOf(claim))).toContain("unknown task");
  });

  it("R5 并发同票：一个 created、一个 duplicate，恰一单一封", async () => {
    const results = await Promise.all([dispatch("same-ticket", OLD_PROMPT), dispatch("same-ticket", OLD_PROMPT, secondCore)]);
    expect(results.filter((r) => !r.isError && payloadOf(r)["delivered"] !== "duplicate")).toHaveLength(1);
    expect(results.filter((r) => !r.isError && payloadOf(r)["delivered"] === "duplicate")).toHaveLength(1);
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(1);
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
  });

  it("R6 并发不同票：任务号不同，板上两张、信封两条", async () => {
    const results = await Promise.all([dispatch("ticket-one", OLD_PROMPT), dispatch("ticket-two", NEW_PROMPT, secondCore)]);
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(payloadOf(results[0]!)["taskId"]).not.toBe(payloadOf(results[1]!)["taskId"]);
    const team = (await readTeam(stateRoot, "default"))!;
    expect(team.tasks).toHaveLength(2);
    const box = await readMailbox(stateRoot, "default", "b");
    expect(box).toHaveLength(2);
    expect(box.every((m) => isCurrentMail(team, m))).toBe(true);
  });

  it("R7 任务板提交失败：序号与任务不变，下一单仍拿原号", async () => {
    const before = (await readTeam(stateRoot, "default"))!;
    const expectedId = await failedDispatch();
    const after = (await readTeam(stateRoot, "default"))!;
    expect(after.seq).toBe(before.seq);
    expect(after.tasks).toHaveLength(0);
    const next = await dispatch("RESERVED-TICKET", NEW_PROMPT);
    expect(payloadOf(next)["taskId"]).toBe(expectedId);
  });

  it("R8 信封落盘失败：已提交 pending、回执 committed:true、审计一条；同票重派补落", async () => {
    inject.failEnvelope = true;
    const failed = await dispatch("envelope-failure", OLD_PROMPT);
    inject.failEnvelope = false;
    expect(failed.isError).toBe(true);
    expect(payloadOf(failed)).toMatchObject({ error: "receipt_delivery_failed", committed: true, status: "pending", to: "b" });
    expect(inject.envelopeHits).toBe(1);
    expect(inject.wakeHits).toBe(0);
    const pending = (await readTeam(stateRoot, "default"))!;
    expect(pending.tasks).toHaveLength(1);
    expect(pending.tasks[0]!.dispatchDelivery).toBe("pending");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
    const audits = (await engineEvents()).filter((e) => e["event"] === "dispatch-delivery-failed");
    expect(audits).toHaveLength(1);
    expect(audits[0]!["taskId"]).toBe(pending.tasks[0]!.id);

    const retry = await dispatch("envelope-failure", OLD_PROMPT);
    expect(retry.isError).toBeFalsy();
    expect(payloadOf(retry)).toMatchObject({ taskId: pending.tasks[0]!.id, recovered: true, envelopeReused: false });
    expect(payloadOf(retry)["deliveryState"]).toBeUndefined();
    expect(payloadOf(retry)["messageId"]).toBe((await readMailbox(stateRoot, "default", "b"))[0]!.id);
    const sent = (await readTeam(stateRoot, "default"))!;
    expect(sent.tasks).toHaveLength(1);
    expect(sent.tasks[0]!.dispatchDelivery).toBe("sent");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
    expect(inject.wakeHits).toBe(1);
  });

  it("R9 任务板提交失败后重读：序号与磁盘一致且无任务", async () => {
    const before = (await readTeam(stateRoot, "default"))!;
    await failedDispatch();
    const reread = (await readTeam(stateRoot, "default"))!;
    expect(reread.seq).toBe(before.seq);
    expect(reread.tasks).toHaveLength(0);
    const disk = JSON.parse(readFileSync(teamFile(stateRoot, "default"), "utf8")) as { seq: number };
    expect(reread.seq).toBe(disk.seq);
  });

  it("R10 投递状态补写失败：回执披露 pending；同票重派复用原信封补写", async () => {
    inject.failBoard = "second";
    const first = await dispatch("state-write-failure", OLD_PROMPT);
    inject.failBoard = null;
    expect(first.isError).toBeFalsy();
    expect(payloadOf(first)["deliveryState"]).toBe("pending");
    expect(payloadOf(first)["warnings"]).toEqual([expect.stringContaining("投递状态补写失败")]);
    expect((await readTeam(stateRoot, "default"))!.tasks[0]!.dispatchDelivery).toBe("pending");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
    expect((await engineEvents()).filter((e) => e["event"] === "dispatch-delivery-state-failed")).toHaveLength(1);

    const messageId = payloadOf(first)["messageId"];
    expect(inject.wakeHits).toBe(0); // 状态仍待落，本次不唤醒

    const retry = await dispatch("state-write-failure", OLD_PROMPT);
    expect(retry.isError).toBeFalsy();
    expect(payloadOf(retry)).toMatchObject({ taskId: payloadOf(first)["taskId"], messageId, recovered: true, envelopeReused: true });
    expect(payloadOf(retry)["deliveryState"]).toBeUndefined();
    expect(payloadOf(retry)["warnings"]).toBeUndefined();
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(1);
    expect((await readTeam(stateRoot, "default"))!.tasks[0]!.dispatchDelivery).toBe("sent");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
    expect(inject.wakeHits).toBe(1); // 首次补写失败不唤醒，仅本次补写成功后唤醒
  });

  it("R16 来源尝试已换：不复用失效信封，新信封送达且旧信封留箱待丢弃", async () => {
    const team = (await readTeam(stateRoot, "default"))!;
    const source = makeTask(team, { title: "source", prompt: "source-attempt", createdBy: "a" }, Date.now());
    source.status = "in_progress";
    source.assignee = "a";
    source.attempt = 1;
    source.attemptId = "source-attempt-1";
    await writeTeam(stateRoot, team);

    inject.failBoard = "second";
    const first = await dispatch("stale-source-envelope", OLD_PROMPT);
    inject.failBoard = null;
    expect(first.isError).toBeFalsy();
    expect(payloadOf(first)["deliveryState"]).toBe("pending");
    expect(inject.wakeHits).toBe(0);
    const taskId = payloadOf(first)["taskId"];
    const oldMessageId = payloadOf(first)["messageId"];
    const teamBeforeRetry = (await readTeam(stateRoot, "default"))!;
    const oldEnvelope = (await readMailbox(stateRoot, "default", "b"))[0]!;
    expect(oldEnvelope).toMatchObject({ id: oldMessageId, taskId, sourceTaskId: source.id, sourceAttemptId: "source-attempt-1" });
    expect(isCurrentMail(teamBeforeRetry, oldEnvelope)).toBe(true);

    const currentSource = teamBeforeRetry.tasks.find((item) => item.id === source.id)!;
    currentSource.attempt = 2;
    currentSource.attemptId = "source-attempt-2";
    await writeTeam(stateRoot, teamBeforeRetry);
    expect(isCurrentMail(teamBeforeRetry, oldEnvelope)).toBe(false);

    const retry = await dispatch("stale-source-envelope", OLD_PROMPT);
    expect(retry.isError).toBeFalsy();
    expect(payloadOf(retry)).toMatchObject({ taskId, recovered: true, envelopeReused: false, delivered: "mailbox" });
    expect(payloadOf(retry)["messageId"]).not.toBe(oldMessageId);
    expect(payloadOf(retry)["deliveryState"]).toBeUndefined();
    expect(inject.wakeHits).toBe(1); // 失效信封改落新信封后唤醒一次
    const sent = (await readTeam(stateRoot, "default"))!;
    expect(sent.tasks.find((item) => item.id === taskId)!.dispatchDelivery).toBe("sent");
    const box = await readMailbox(stateRoot, "default", "b");
    expect(box).toHaveLength(2);
    expect(box[0]).toMatchObject({ id: oldMessageId });
    expect(box[0]!.discardedAt).toBeUndefined();
    const current = box[1]!;
    expect(current).toMatchObject({ id: payloadOf(retry)["messageId"], taskId, sourceTaskId: source.id, sourceAttemptId: "source-attempt-2" });
    expect(isCurrentMail(sent, current)).toBe(true);

    const inbox = await handleRead({ stateRoot, workspace: root, env: {} }, { scope: "inbox" }, "conn-b");
    expect(inbox.isError).toBeFalsy();
    expect(payloadOf(inbox)["staleDiscarded"]).toBe(1);
    expect(payloadOf(inbox)["messages"]).toEqual([expect.objectContaining({ id: current.id, content: current.content })]);
    expect((await readMailbox(stateRoot, "default", "b"))[0]!.discardedAt).toEqual(expect.any(Number));
  });

  it("R12 已认领任务同票重派：返回 duplicate、状态如实、零写入零唤醒", async () => {
    const first = await dispatch("claimed-ticket", OLD_PROMPT);
    const taskId = payloadOf(first)["taskId"] as string;
    const team = (await readTeam(stateRoot, "default"))!;
    const task = team.tasks.find((item) => item.id === taskId)!;
    task.status = "claimed";
    task.assignee = "b";
    task.attempt = 1;
    task.attemptId = "attempt-claimed";
    task.dispatchDelivery = "pending";
    await writeTeam(stateRoot, team);
    const boardBefore = readFileSync(teamFile(stateRoot, "default"), "utf8");
    const mailBefore = mailboxBytes();
    inject.wakeHits = 0;

    const retry = await dispatch("claimed-ticket", OLD_PROMPT);
    expect(retry.isError).toBeFalsy();
    expect(payloadOf(retry)).toMatchObject({ taskId, status: "claimed", delivered: "duplicate" });
    expect(readFileSync(teamFile(stateRoot, "default"), "utf8")).toBe(boardBefore);
    expect(mailboxBytes()).toBe(mailBefore);
    expect(inject.wakeHits).toBe(0);
  });

  it("R13 信封待落任务不可认领：dispatch_delivery_pending 零写入，补落后认领恢复", async () => {
    inject.failEnvelope = true;
    const failed = await dispatch("claim-gate", OLD_PROMPT);
    inject.failEnvelope = false;
    const taskId = payloadOf(failed)["taskId"] as string;
    const boardBefore = readFileSync(teamFile(stateRoot, "default"), "utf8");
    const mailBefore = mailboxBytes();

    const claim = await recipientCore.xc_claim({ taskId }, "conn-b");
    expect(claim.isError).toBe(true);
    expect(payloadOf(claim)).toMatchObject({ error: "dispatch_delivery_pending", taskId, status: "pending" });
    expect(String(payloadOf(claim)["message"])).toContain("同一张票重派");
    expect(readFileSync(teamFile(stateRoot, "default"), "utf8")).toBe(boardBefore);
    expect(mailboxBytes()).toBe(mailBefore);

    const overview = await overviewCore.xc_status({}, "conn-a");
    expect(overview.isError).toBeFalsy();
    expect((payloadOf(overview)["tasks"] as Array<Record<string, unknown>>)[0]).toMatchObject({ id: taskId, dispatchDelivery: "pending" });
    expect(overview.content.map((item) => item.text).join("\n")).toContain("dispatch-delivery:pending");

    const retry = await dispatch("claim-gate", OLD_PROMPT);
    expect(retry.isError).toBeFalsy();
    const claimed = await recipientCore.xc_claim({ taskId }, "conn-b");
    expect(claimed.isError).toBeFalsy();
    expect(payloadOf(claimed)["taskId"]).toBe(taskId);
  });

  it("R14 补落声明不一致：披露 declarationMismatch，保留原 writeKeys 并审计 force", async () => {
    inject.failEnvelope = true;
    const failed = await core.xc_dispatch({ to: "b", title: "declaration-recovery", prompt: OLD_PROMPT, writeKeys: ["a"] }, "conn-a");
    inject.failEnvelope = false;
    const taskId = payloadOf(failed)["taskId"] as string;

    const retry = await core.xc_dispatch({ to: "b", title: "declaration-recovery", prompt: OLD_PROMPT, writeKeys: ["b"], force: true }, "conn-a");
    expect(retry.isError).toBeFalsy();
    expect(payloadOf(retry)).toMatchObject({ taskId, recovered: true, declarationMismatch: true });
    expect((await readTeam(stateRoot, "default"))!.tasks[0]!.writeKeys).toEqual(["a"]);
    const events = await engineEvents();
    expect(events.filter((event) => event["event"] === "dispatch-force-duplicate")).toHaveLength(1);
    expect(events.filter((event) => event["event"] === "dispatch-recovered")).toHaveLength(1);
  });

  it("R15 已读信封只补状态： recovered/envelopeReused 明示且不重复唤醒", async () => {
    inject.failBoard = "second";
    const first = await dispatch("read-envelope-recovery", OLD_PROMPT);
    inject.failBoard = null;
    const taskId = payloadOf(first)["taskId"] as string;
    const messageId = payloadOf(first)["messageId"];
    const inbox = await recipientCore.xc_check_inbox({}, "conn-b");
    expect(inbox.isError).toBeFalsy();
    inject.wakeHits = 0;

    const retry = await dispatch("read-envelope-recovery", OLD_PROMPT);
    expect(retry.isError).toBeFalsy();
    expect(payloadOf(retry)).toMatchObject({ taskId, messageId, recovered: true, envelopeReused: true, delivered: "mailbox" });
    expect(String(payloadOf(retry)["note"])).toContain("已读");
    expect(inject.wakeHits).toBe(0);
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
  });

  it("R11 两个进程同时派同票同收方：恰建一单、恰落一封", async () => {
    const results = await Promise.all([runChild("a"), runChild("c")]);
    expect(results.filter((r) => r["delivered"] !== "duplicate" && r["error"] === undefined)).toHaveLength(1);
    expect(results.filter((r) => r["delivered"] === "duplicate")).toHaveLength(1);
    const team = (await readTeam(stateRoot, "default"))!;
    expect(team.tasks).toHaveLength(1);
    expect(team.tasks[0]!.dispatchDelivery).toBe("sent");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
  }, 60_000);
});
