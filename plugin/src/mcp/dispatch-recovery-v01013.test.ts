/** v0.10.13: dispatch recovery after repool, ambiguity, receipts, and read hints. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToolCore, type ToolCore } from "./core.js";
import { handleTeam } from "./tools-team.js";
import { handleRead } from "./tools-read.js";
import { identityStore } from "./identity.js";
import { payloadOf, type ToolResult } from "./protocol.js";
import { makeTask, newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { isCurrentMail, readMailbox } from "../core/mailbox.js";
import { inboxFile, teamFile } from "../core/paths.js";
import { writeSession } from "../core/registry.js";

const inject = vi.hoisted(() => ({
  failEnvelope: false,
  failBoard: null as "first" | "second" | null,
  boardHits: 0,
  wakeHits: 0,
  failProvision: false,
}));
vi.mock("../core/mailbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/mailbox.js")>();
  return {
    ...actual,
    appendMailboxLocked: async (...args: Parameters<typeof actual.appendMailboxLocked>): Promise<void> => {
      if (inject.failEnvelope && args[2] === "b") throw new Error("injected envelope failure");
      await actual.appendMailboxLocked(...args);
    },
  };
});
vi.mock("../core/atomic.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/atomic.js")>();
  return {
    ...actual,
    writeFileAtomic: async (file: string, content: string): Promise<void> => {
      if (inject.failBoard !== null && file.replaceAll("\\", "/").endsWith("/team.json")) {
        inject.boardHits += 1;
        if (inject.failBoard === "first" || inject.boardHits === 2) throw new Error("injected board failure");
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
      inject.wakeHits += 1;
      return { delivered: "mailbox" as const, note: "test wake" };
    },
  };
});

vi.mock("../engine/provision.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/provision.js")>();
  return {
    ...actual,
    provisionMember: async (_deps: unknown, spec: { key: string }) => {
      if (inject.failProvision && spec.key === "b") {
        throw new actual.ProvisionError("welcome", "injected provision failure");
      }
      return {
        sessionId: `sess_${spec.key}_readded`, providerId: "test", modelId: "test",
        reasoningLevel: "high", welcomeResponse: "ready", reprovisioned: false,
      };
    },
  };
});

const TICKET = { title: "recovery-ticket", prompt: "recover this exact ticket", acceptance: "recover exactly once" } as const;
const GREEN_ENV = {
  XC_MEM_WARN_WATERMARK: "0.0000001",
  XC_MEM_SESSION_LIMIT_BYTES: "999999999999",
  XC_TURN_ESTIMATE_BYTES: "1",
};
let root: string;
let stateRoot: string;
let deps: { stateRoot: string; workspace: string; env: Record<string, string> };
let core: ToolCore;

beforeEach(async () => {
  inject.failEnvelope = false;
  inject.failBoard = null;
  inject.boardHits = 0;
  inject.wakeHits = 0;
  inject.failProvision = false;
  root = mkdtempSync(join(tmpdir(), "xc-dispatch-recovery-"));
  stateRoot = join(root, ".crosschat");
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, "peers"), ...GREEN_ENV } };
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
    { key: "c", sessionId: "sess_c", role: "worker", joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const key of ["a", "b", "c"]) {
    await writeSession(stateRoot, { sessionId: `sess_${key}`, cwd: root, startedAt: now, lastSeen: now });
    identityStore.bind(`conn-${key}`, {
      sessionKey: `xc:default:${key}`, teamId: "default", name: key, agentKey: key,
      sessionId: `sess_${key}`, role: "peer", boundAt: now,
    });
  }
  core = createToolCore(deps);
});

afterEach(() => {
  inject.failEnvelope = false;
  inject.failBoard = null;
  inject.failProvision = false;
  for (const key of ["a", "b", "c"]) identityStore.unbind(`conn-${key}`);
  rmSync(root, { recursive: true, force: true });
});

async function failedDispatch(to: "b" | "c" = "b", extra: Record<string, unknown> = {}): Promise<string> {
  inject.failEnvelope = true;
  const result = await core.xc_dispatch({ to, ...TICKET, ...extra }, "conn-a");
  inject.failEnvelope = false;
  expect(result.isError).toBe(true);
  expect(payloadOf(result)).toMatchObject({ error: "receipt_delivery_failed", committed: true, status: "pending" });
  return payloadOf(result)["taskId"] as string;
}

async function markActive(taskId: string): Promise<void> {
  const team = (await readTeam(stateRoot, "default"))!;
  const task = team.tasks.find((item) => item.id === taskId)!;
  task.status = "claimed";
  task.assignee = "b";
  task.attempt = 1;
  task.attemptId = `attempt-${taskId}`;
  await writeTeam(stateRoot, team);
}

async function addPendingCandidate(title: string = TICKET.title, to: "b" | "c" = "b"): Promise<string> {
  const team = (await readTeam(stateRoot, "default"))!;
  const task = makeTask(team, { ...TICKET, title, to, createdBy: "a" }, Date.now());
  task.dispatchDelivery = "pending";
  await writeTeam(stateRoot, team);
  return task.id;
}

function textOf(result: ToolResult): string {
  return result.content.map((item) => item.text ?? "").join("\n");
}

describe("v0.10.13 dispatch recovery gaps", () => {
  it("repool terminates pending delivery, allows another member to claim, and lets dependents progress", async () => {
    const upstreamId = await failedDispatch();
    const team = (await readTeam(stateRoot, "default"))!;
    const downstream = makeTask(team, {
      title: "downstream", prompt: "continue after upstream", to: "c", createdBy: "a", dependsOn: [upstreamId],
    }, Date.now());
    await writeTeam(stateRoot, team);

    const stopped = await handleTeam(deps, { action: "member-stop", name: "b", archive: false }, "conn-a");
    expect(stopped.isError, textOf(stopped)).toBeFalsy();
    const repooled = (await readTeam(stateRoot, "default"))!.tasks.find((item) => item.id === upstreamId)!;
    expect(repooled.to).toBeUndefined();
    expect(repooled.dispatchDelivery).toBeUndefined();
    expect(repooled.history).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "dispatch-delivery-repooled", by: "a" }),
    ]));

    const claimed = await core.xc_claim({ taskId: upstreamId }, "conn-c");
    expect(claimed.isError).toBeFalsy();
    const waiting = await core.xc_claim({ taskId: downstream.id }, "conn-c");
    expect(payloadOf(waiting)["error"]).toBe("dependencies_unmet");
    writeFileSync(join(root, "result.txt"), "upstream complete\n", "utf8");
    const started = await core.xc_report({
      taskId: upstreamId, attemptId: payloadOf(claimed)["attemptId"] as string, status: "in_progress", result: "working",
    }, "conn-c");
    expect(started.isError, textOf(started)).toBeFalsy();
    const reported = await core.xc_report({
      taskId: upstreamId, attemptId: payloadOf(claimed)["attemptId"] as string, status: "completed", result: "done",
      evidence: [{ path: join(root, "result.txt") }],
    }, "conn-c");
    expect(reported.isError, textOf(reported)).toBeFalsy();
    expect((await core.xc_claim({ taskId: downstream.id }, "conn-c")).isError).toBeFalsy();

    const redispatched = await core.xc_dispatch({ to: "c", ...TICKET }, "conn-a");
    expect(redispatched.isError).toBeFalsy();
    expect(payloadOf(redispatched)["taskId"]).not.toBe(upstreamId);
    expect((await readTeam(stateRoot, "default"))!.tasks.filter((item) => item.title === TICKET.title)).toHaveLength(2);
  });

  it("repooled completed task no longer blocks same-ticket dispatch through its stale unread envelope", async () => {
    const originalId = await failedDispatch();
    // 模拟信封已落、状态补写失败：邮箱留下未读现行信封，板上仍有待落标记。
    const pending = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    expect(pending.isError).toBeFalsy();
    const envelope = (await readMailbox(stateRoot, "default", "b"))[0]!;
    expect(envelope.readAt).toBeUndefined();
    expect(isCurrentMail((await readTeam(stateRoot, "default"))!, envelope)).toBe(true);

    expect((await handleTeam(deps, { action: "member-stop", name: "b", archive: false }, "conn-a")).isError).toBeFalsy();
    const stopped = (await readTeam(stateRoot, "default"))!;
    stopped.tasks.find((item) => item.id === originalId)!.status = "completed";
    await writeTeam(stateRoot, stopped);
    const readded = await handleTeam(deps, { action: "member-add", name: "b" }, "conn-a");
    expect(readded.isError, textOf(readded)).toBeFalsy();
    expect((await readTeam(stateRoot, "default"))!.members.find((item) => item.key === "b")!.state).toBe("ready");

    const result = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    expect(result.isError).toBeFalsy();
    expect(payloadOf(result)["delivered"]).not.toBe("duplicate");
    expect(payloadOf(result)["taskId"]).not.toBe(originalId);
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(2);
  });

  it("repooled shared task no longer blocks same-ticket dispatch through its stale unread envelope", async () => {
    const originalId = await failedDispatch();
    expect((await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a")).isError).toBeFalsy();
    expect((await handleTeam(deps, { action: "member-stop", name: "b", archive: false }, "conn-a")).isError).toBeFalsy();
    const readded = await handleTeam(deps, { action: "member-add", name: "b" }, "conn-a");
    expect(readded.isError, textOf(readded)).toBeFalsy();
    const repooled = (await readTeam(stateRoot, "default"))!.tasks.find((item) => item.id === originalId)!;
    expect(repooled.status).toBe("pending");
    expect(repooled.to).toBeUndefined();

    const result = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    expect(result.isError).toBeFalsy();
    expect(payloadOf(result)["delivered"]).not.toBe("duplicate");
    expect(payloadOf(result)["taskId"]).not.toBe(originalId);
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(2);
  });

  it("normal retry recovers the pending task even when an older same-ticket task is active", async () => {
    const activeId = await failedDispatch();
    await markActive(activeId);
    inject.failEnvelope = true;
    const forced = await core.xc_dispatch({ to: "b", ...TICKET, force: true }, "conn-a");
    inject.failEnvelope = false;
    expect(payloadOf(forced)["error"]).toBe("receipt_delivery_failed");
    const pendingId = payloadOf(forced)["taskId"] as string;
    expect(pendingId).not.toBe(activeId);
    inject.wakeHits = 0;

    const retried = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    expect(retried.isError).toBeFalsy();
    expect(payloadOf(retried)).toMatchObject({ taskId: pendingId, recovered: true });
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(2);
  });

  it("unique pending candidate wins over an older active task's unread current envelope", async () => {
    const active = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    expect(active.isError).toBeFalsy();
    const activeId = payloadOf(active)["taskId"] as string;
    await markActive(activeId);
    const oldEnvelope = (await readMailbox(stateRoot, "default", "b"))[0]!;
    expect(oldEnvelope.taskId).toBe(activeId);
    expect(oldEnvelope.readAt).toBeUndefined();
    expect(isCurrentMail((await readTeam(stateRoot, "default"))!, oldEnvelope)).toBe(true);

    const pendingId = await addPendingCandidate();

    const retried = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    expect(retried.isError).toBeFalsy();
    expect(payloadOf(retried)).toMatchObject({ taskId: pendingId, recovered: true });
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(2);
  });

  it("forced retry also recovers the pending task instead of creating a third task", async () => {
    const activeId = await failedDispatch();
    await markActive(activeId);
    inject.failEnvelope = true;
    const forced = await core.xc_dispatch({ to: "b", ...TICKET, force: true }, "conn-a");
    inject.failEnvelope = false;
    const pendingId = payloadOf(forced)["taskId"] as string;

    const retried = await core.xc_dispatch({ to: "b", ...TICKET, force: true }, "conn-a");
    expect(retried.isError).toBeFalsy();
    expect(payloadOf(retried)).toMatchObject({ taskId: pendingId, recovered: true });
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(2);
  });

  it("multiple pending candidates return ambiguous with all ids and zero writes on normal and forced retry", async () => {
    const activeId = await failedDispatch();
    await markActive(activeId);
    const firstPending = await addPendingCandidate();
    const secondPending = await addPendingCandidate();
    const boardBefore = readFileSync(teamFile(stateRoot, "default"), "utf8");
    const mailBefore = existsSync(inboxFile(stateRoot, "default", "b")) ? readFileSync(inboxFile(stateRoot, "default", "b"), "utf8") : null;

    for (const force of [false, true]) {
      const result = await core.xc_dispatch({ to: "b", ...TICKET, force }, "conn-a");
      expect(result.isError).toBe(true);
      expect(payloadOf(result)).toMatchObject({
        error: "dispatch_recovery_ambiguous",
        taskIds: expect.arrayContaining([firstPending, secondPending]),
      });
      expect((payloadOf(result)["taskIds"] as string[]).sort()).toEqual([firstPending, secondPending].sort());
      expect(readFileSync(teamFile(stateRoot, "default"), "utf8")).toBe(boardBefore);
      expect(existsSync(inboxFile(stateRoot, "default", "b")) ? readFileSync(inboxFile(stateRoot, "default", "b"), "utf8") : null).toBe(mailBefore);
      expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(3);
    }
    expect(inject.wakeHits).toBe(0);
  });

  it("recovery receipt uses persisted priority and ticket fields instead of retry arguments", async () => {
    const taskId = await failedDispatch("b", { priority: "low" });
    const retried = await core.xc_dispatch({ to: "b", ...TICKET, priority: "high" }, "conn-a");
    expect(retried.isError).toBeFalsy();
    expect(payloadOf(retried)).toMatchObject({ taskId, recovered: true, priority: "low" });
    const persisted = (await readTeam(stateRoot, "default"))!.tasks.find((item) => item.id === taskId)!;
    expect(persisted.priority).toBe("low");
    expect(persisted.title).toBe(TICKET.title);
    expect(persisted.prompt).toBe(TICKET.prompt);
    expect(persisted.acceptance).toBe(TICKET.acceptance);
  });

  it("delivery-state write failure does not wake and distinguishes retry from watchdog wake", async () => {
    inject.failBoard = "second";
    const result = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    inject.failBoard = null;
    expect(result.isError).toBeFalsy();
    expect(inject.wakeHits).toBe(0);
    expect(payloadOf(result)).toMatchObject({ deliveryState: "pending" });
    const expected = "投递状态待补落；同票重派复用仍现行的原信封、只补写状态而不追加信封，成功后才由派单路径唤醒；看门狗仍可能按未读派单补醒";
    expect(String(payloadOf(result)["message"] ?? textOf(result))).toContain("成功后才由派单路径唤醒；看门狗仍可能按未读派单补醒");
    expect(payloadOf(result)["note"]).toBe(`${expected}；按需用 xc_read({scope:"mail", id, statusOnly:true}) 查询`);
    expect((await readTeam(stateRoot, "default"))!.tasks[0]!.dispatchDelivery).toBe("pending");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
  });

  it("unread-envelope recovery write failure says dispatch-path wake waits for a successful retry", async () => {
    inject.failBoard = "second";
    const first = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    inject.failBoard = null;
    expect(payloadOf(first)["deliveryState"]).toBe("pending");
    inject.wakeHits = 0;

    inject.failBoard = "first"; // 补落分支只写一次任务板：即第 3 步补写失败
    const retry = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    inject.failBoard = null;
    expect(retry.isError).toBeFalsy();
    expect(payloadOf(retry)).toMatchObject({ recovered: true, envelopeReused: true, deliveryState: "pending" });
    const expected = "投递状态待补落；同票重派复用仍现行的原信封、只补写状态而不追加信封，成功后才由派单路径唤醒；看门狗仍可能按未读派单补醒";
    expect((payloadOf(retry)["warnings"] as string[])[0]).toContain(expected);
    expect(payloadOf(retry)["note"]).toBe(`${expected}；按需用 xc_read({scope:"mail", id, statusOnly:true}) 查询`);
    expect(inject.wakeHits).toBe(0);
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
  });

  it("read-envelope recovery write failure says retry only repairs state without waking", async () => {
    inject.failBoard = "second";
    const first = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    inject.failBoard = null;
    const inbox = await createToolCore(deps).xc_check_inbox({}, "conn-b");
    expect(inbox.isError).toBeFalsy();
    inject.wakeHits = 0;

    inject.failBoard = "first";
    const retry = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    inject.failBoard = null;
    expect(retry.isError).toBeFalsy();
    expect(payloadOf(retry)).toMatchObject({ recovered: true, envelopeReused: true, deliveryState: "pending" });
    const expected = "投递状态待补落；原信封已读，重派只补写投递状态、不再唤醒";
    expect((payloadOf(retry)["warnings"] as string[])[0]).toContain(expected);
    expect(payloadOf(retry)["note"]).toContain(expected);
    expect(payloadOf(retry)["note"]).not.toContain("看门狗仍可能按未读派单补醒");
    expect(inject.wakeHits).toBe(0);
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
  });

  it("recovery state repair write failure stays asleep and a later successful retry wakes once", async () => {
    inject.failBoard = "second";
    const first = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    inject.failBoard = null;
    expect(payloadOf(first)["deliveryState"]).toBe("pending");
    inject.wakeHits = 0;

    inject.failBoard = "first";
    const failedRepair = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    inject.failBoard = null;
    expect(failedRepair.isError).toBeFalsy();
    expect(payloadOf(failedRepair)["deliveryState"]).toBe("pending");
    expect(inject.wakeHits).toBe(0);

    const repaired = await core.xc_dispatch({ to: "b", ...TICKET }, "conn-a");
    expect(repaired.isError).toBeFalsy();
    expect(payloadOf(repaired)).toMatchObject({ recovered: true, envelopeReused: true });
    expect(payloadOf(repaired)["deliveryState"]).toBeUndefined();
    expect(inject.wakeHits).toBe(1);
    expect((await readTeam(stateRoot, "default"))!.tasks[0]!.dispatchDelivery).toBe("sent");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
  });

  it("handoff excludes pending-delivery tasks from the pool and replaces single-task claim advice", async () => {
    const pendingId = await failedDispatch();
    const claimableId = await addPendingCandidate("ordinary-pending", "c");
    const team = (await readTeam(stateRoot, "default"))!;
    const ordinary = team.tasks.find((item) => item.id === claimableId)!;
    ordinary.dispatchDelivery = "sent";
    await writeTeam(stateRoot, team);

    const self = await handleRead(deps, { scope: "handoff" }, "conn-c");
    expect(self.isError).toBeUndefined();
    const selfPayload = payloadOf(self) as { pool: Array<{ taskId: string }>; suggestions: string[] };
    expect(selfPayload.pool.map((item) => item.taskId)).toEqual([claimableId]);
    expect(selfPayload.suggestions.join("\n")).toContain(claimableId);
    expect(JSON.stringify(selfPayload)).not.toContain(pendingId);

    const single = await handleRead(deps, { scope: "handoff", id: pendingId }, "conn-c");
    expect(single.isError).toBeUndefined();
    const suggestions = (payloadOf(single) as { suggestions: string[] }).suggestions.join("\n");
    expect(suggestions).toContain("投递待补落，等派单方同票重派");
    expect(suggestions).not.toContain("xc_claim");
    expect((payloadOf(single) as { pool: Array<{ taskId: string }> }).pool.map((item) => item.taskId)).toEqual([claimableId]);
  });

  it("checkpoint excludes pending-delivery tasks from its pool and claim suggestion", async () => {
    const pendingId = await failedDispatch();
    const claimableId = await addPendingCandidate("ordinary-pending", "c");
    const team = (await readTeam(stateRoot, "default"))!;
    team.tasks.find((item) => item.id === claimableId)!.dispatchDelivery = "sent";
    await writeTeam(stateRoot, team);

    const result = await handleTeam(deps, { action: "checkpoint" }, "conn-c");
    expect(result.isError).toBeFalsy();
    const markdown = readFileSync(payloadOf(result)["path"] as string, "utf8");
    expect(markdown).not.toContain(pendingId);
    expect(markdown).toContain(claimableId);
    expect(markdown).toContain(`可认领 ${claimableId}`);
  });
});
