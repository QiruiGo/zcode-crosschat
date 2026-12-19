/** v0.10.3 A: soft-budget return, detached completion, receipts and idempotency. */
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemberToolCore, raceWithSoftBudget } from "./tools-team.js";
import { handleOverview } from "./tools-overview.js";
import { payloadOf } from "./protocol.js";
import { identityStore } from "./identity.js";
import { provisionMember, ProvisionSupersededError } from "../engine/provision.js";
import { bindName, readSession, writeSession, writeSessionWitness } from "../core/registry.js";
import { acquireFileLock, LockBusyError, withTeamLock } from "../core/lock.js";
import { inboxFile, registryLockNames, teamFile, teamLockNames } from "../core/paths.js";
import { memberAddSoftBudgetFromEnv } from "../core/teamstate.js";
import { readTeam, writeTeam, sweepStaleProvisioningLocked } from "../core/teamstate.js";
import { appendMailbox, readMailbox } from "../core/mailbox.js";
import { logEngineEvent } from "../core/log.js";
import type { TeamState } from "../core/types.js";
import type { ToolDeps } from "./core.js";

vi.mock("../engine/provision.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/provision.js")>();
  return { ...actual, provisionMember: vi.fn() };
});
vi.mock("../core/mailbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/mailbox.js")>();
  return { ...actual, appendMailbox: vi.fn(actual.appendMailbox) };
});
vi.mock("../core/log.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/log.js")>();
  return { ...actual, logEngineEvent: vi.fn(actual.logEngineEvent) };
});
const mockedProvision = vi.mocked(provisionMember);
const mockedAppendMailbox = vi.mocked(appendMailbox);
const mockedLogEngineEvent = vi.mocked(logEngineEvent);
let dir: string;
let deps: ToolDeps;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "xc-v0103-async-"));
  deps = { stateRoot: join(dir, ".crosschat"), workspace: dir, env: {} };
  mockedProvision.mockReset();
  mockedAppendMailbox.mockClear();
  mockedLogEngineEvent.mockClear();
  identityStore.bind("lead", { sessionKey: "xc:default:ldr", teamId: "default", name: "ldr", agentKey: "ldr", sessionId: "sess_ldr", role: "worker", boundAt: Date.now() });
  await writeSession(deps.stateRoot, { sessionId: "sess_ldr", cwd: dir, startedAt: 1, lastSeen: 1 });
  await writeTeam(deps.stateRoot, { teamId: "default", name: "default", founderKey: "ldr", leadKey: "ldr", phase: "open", members: [{ key: "ldr", sessionId: "sess_ldr", role: "worker", joinedAt: 1, lastSeen: 1, state: "ready" }], tasks: [], seq: 0, createdAt: 1 } as TeamState);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
function success(key: string) {
  return { sessionId: `sess_${key}`, providerId: "p", modelId: "m", reasoningLevel: "max", welcomeResponse: "ok", reprovisioned: false };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  const { readFileSync, existsSync } = await import("node:fs");
  const log = join(deps.stateRoot, "logs", "engine.jsonl");
  throw new Error(`condition timeout: ${JSON.stringify(await readTeam(deps.stateRoot, "default"))} log=${existsSync(log) ? readFileSync(log, "utf8") : "none"}`);
}
function add(env: NodeJS.ProcessEnv = {}) {
  return createMemberToolCore({ ...deps, env }).xc_member_add({ name: "m" }, "lead");
}
function receipts() { return readMailbox(deps.stateRoot, "default", "ldr"); }
function engineEvents(): Array<Record<string, unknown>> {
  const file = join(deps.stateRoot, "logs", "engine.jsonl");
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

describe("v0.10.3 member-add background supply", () => {
  it("soft budget env: defaults and invalid/sub-second values fall back; large values are allowed", () => {
    expect(memberAddSoftBudgetFromEnv({})).toBe(20_000);
    for (const value of ["", "abc", "0", "-1", "999"]) expect(memberAddSoftBudgetFromEnv({ XC_MEMBER_ADD_SOFT_BUDGET_MS: value })).toBe(20_000);
    expect(memberAddSoftBudgetFromEnv({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" })).toBe(1_000);
    expect(memberAddSoftBudgetFromEnv({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "60000" })).toBe(60_000);
  });

  it("returns provisioning within budget, then finishes in background with one ready receipt", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    const started = Date.now();
    const result = await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    expect(Date.now() - started).toBeLessThan(1_200);
    expect(payloadOf(result)).toMatchObject({ name: "m", state: "provisioning", startedAt: expect.any(Number), deadline: expect.any(Number), resultLocation: expect.stringContaining("xc_overview") });
    const during = await handleOverview(deps, { view: "team" }, "lead");
    expect(payloadOf(during).members).toEqual(expect.arrayContaining([expect.objectContaining({ key: "m", state: "provisioning" })]));
    pending.resolve(success("m"));
    await waitFor(async () => (await receipts()).length === 1);
    expect((await readTeam(deps.stateRoot, "default"))!.members.find((m) => m.key === "m")!.state).toBe("ready");
    const mail = await receipts();
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ from: "engine", to: "ldr" });
    expect(mail[0]!.urgent).not.toBe(true);
    expect(JSON.parse(mail[0]!.content)).toMatchObject({ type: "member-provision-receipt", state: "ready", sessionId: "sess_m" });
    const after = await handleOverview(deps, { view: "team" }, "lead");
    expect(payloadOf(after).members).toEqual(expect.arrayContaining([expect.objectContaining({ key: "m", state: "ready" })]));
  });

  it("same-name call during supply returns current receipt without starting another attempt", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    const first = payloadOf(await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" }));
    const second = payloadOf(await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" }));
    expect(second).toMatchObject({ state: "provisioning", alreadyProvisioning: true, deadline: first.deadline });
    expect(mockedProvision).toHaveBeenCalledTimes(1);
    pending.resolve(success("m"));
    await waitFor(async () => (await receipts()).length === 1);
    expect(await receipts()).toHaveLength(1);
  });

  it("background rejection marks failed and sends exactly one failed receipt", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    pending.reject(new Error("boom"));
    await waitFor(async () => (await receipts()).length === 1);
    expect((await readTeam(deps.stateRoot, "default"))!.members.find((m) => m.key === "m")).toMatchObject({ state: "failed", error: expect.stringContaining("boom") });
    expect(JSON.parse((await receipts())[0]!.content)).toMatchObject({ type: "member-provision-receipt", state: "failed", error: expect.stringContaining("boom") });
  });

  it("superseded attempt cannot write ready, flatten old sid, or send any receipt", async () => {
    await bindName(deps.stateRoot, "m", { sessionId: "old", role: "worker", registeredAt: 1, issuedBy: "engine" });
    await writeSession(deps.stateRoot, { sessionId: "old", cwd: dir, startedAt: 1, lastSeen: 1, liveness: "running", livenessTs: 1, lastEventTs: 1 });
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    const team = (await readTeam(deps.stateRoot, "default"))!;
    team.members.find((m) => m.key === "m")!.provisionAttemptId = "new-attempt";
    team.members.find((m) => m.key === "m")!.sessionId = "sess_new";
    team.members.find((m) => m.key === "m")!.state = "ready";
    await writeTeam(deps.stateRoot, team);
    pending.resolve(success("m"));
    await waitFor(async () => engineEvents().some((e) => e.event === "member-add-superseded"));
    expect((await readSession(deps.stateRoot, "old"))?.liveness).toBe("running");
    expect((await readTeam(deps.stateRoot, "default"))!.members.find((m) => m.key === "m")).toMatchObject({ state: "ready", sessionId: "sess_new", provisionAttemptId: "new-attempt" });
    expect(await receipts()).toHaveLength(0);
    const rows = engineEvents();
    expect(rows.filter((e) => e.event === "member-add-superseded")).toEqual([
      expect.objectContaining({ attemptId: expect.any(String), currentAttemptId: "new-attempt", sessionId: "sess_m" }),
    ]);
    expect(rows.some((e) => e.event === "member-added")).toBe(false);
  });

  it("F1 timeout sweep immediately invalidates the persisted attempt id", () => {
    const team = {
      teamId: "default", name: "default", founderKey: "ldr", leadKey: "ldr", phase: "open",
      members: [{ key: "m", sessionId: "", role: "worker", joinedAt: 1, lastSeen: 1 }],
      tasks: [], seq: 0, createdAt: 1,
    } as TeamState;
    const row = team.members.find((m) => m.key === "m")!;
    row.state = "provisioning";
    row.provisionAttemptId = "old-attempt";
    row.provisionedAt = 1;
    row.provisionDeadlineAt = 2;
    expect(sweepStaleProvisioningLocked(team, 3, 10)).toHaveLength(1);
    expect(row.state).toBe("failed");
    expect(row.provisionAttemptId).toBeUndefined();
  });

  it("F13 chunks setTimeout for budgets above the Node 32-bit limit", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<unknown>();
      const raced = raceWithSoftBudget(pending.promise, Date.now(), 2_147_483_647 + 1_000);
      let settled = false;
      void raced.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);
      pending.resolve("done");
      await expect(raced).resolves.toBe("done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("F3 lock wait consumes the entry budget, returns busy, then continues in background", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    const held = await acquireFileLock(deps.stateRoot, teamLockNames(deps.stateRoot, "default").file, { waitMs: 1_000 });
    try {
      const started = Date.now();
      const result = await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
      expect(Date.now() - started).toBeLessThan(1_200);
      expect(payloadOf(result)).toMatchObject({ error: "busy", lock: "team" });
    } finally {
      await held.release();
    }
    await waitFor(async () => (await readTeam(deps.stateRoot, "default"))!.members.some((m) => m.key === "m" && m.state === "provisioning"));
    const row = (await readTeam(deps.stateRoot, "default"))!.members.find((m) => m.key === "m")!;
    expect(row.provisionAttemptId).toEqual(expect.any(String));
    pending.resolve(success("m"));
    await waitFor(async () => (await receipts()).length === 1);
    expect((await readTeam(deps.stateRoot, "default"))!.members.find((m) => m.key === "m")!.state).toBe("ready");
  });

  it("F3 same-process team lock wait is bounded by the entry budget and resumes in background", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    const lockAcquired = deferred<void>();
    const releaseLock = deferred<void>();
    const holding = withTeamLock(deps.stateRoot, "default", async () => {
      lockAcquired.resolve();
      await releaseLock.promise;
    });
    await lockAcquired.promise;
    try {
      const started = Date.now();
      const result = await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
      expect(Date.now() - started).toBeLessThan(1_200);
      expect(payloadOf(result)).toMatchObject({ error: "busy", lock: "team" });
    } finally {
      releaseLock.resolve();
      await holding;
    }
    await waitFor(async () => (await readTeam(deps.stateRoot, "default"))!.members.some((m) => m.key === "m" && m.state === "provisioning"));
    pending.resolve(success("m"));
    await waitFor(async () => (await receipts()).length === 1);
    expect((await readTeam(deps.stateRoot, "default"))!.members.find((m) => m.key === "m")!.state).toBe("ready");
  });

  it("F3 entry budget includes started audit and returns provisioning while audit continues", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    const auditGate = deferred<void>();
    const actualLog = await vi.importActual<typeof import("../core/log.js")>("../core/log.js");
    mockedLogEngineEvent.mockImplementationOnce(async (...args) => {
      await auditGate.promise;
      return actualLog.logEngineEvent(...args);
    });
    const started = Date.now();
    const result = await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    expect(Date.now() - started).toBeLessThan(1_200);
    expect(payloadOf(result)).toMatchObject({ name: "m", state: "provisioning", deadline: expect.any(Number) });
    expect(mockedProvision).not.toHaveBeenCalled();
    auditGate.resolve();
    await waitFor(async () => mockedProvision.mock.calls.length === 1);
    pending.resolve(success("m"));
    await waitFor(async () => (await receipts()).length === 1);
  });

  it("F10 does not send a failed receipt when the failed terminal state cannot be persisted", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    await rm(teamFile(deps.stateRoot, "default"), { force: true });
    await mkdir(teamFile(deps.stateRoot, "default"), { recursive: true });
    pending.reject(new Error("boom-after-return"));
    await waitFor(async () => engineEvents().some((e) => e.event === "member-add-cleanup-failed"));
    expect(await receipts()).toHaveLength(0);
  });

  it("F4 Phase 4 IO failure leaves ready intact and still sends one ready receipt", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    await mkdir(inboxFile(deps.stateRoot, "default", "m"), { recursive: true });
    pending.resolve(success("m"));
    await waitFor(async () => (await receipts()).length === 1);
    expect((await readTeam(deps.stateRoot, "default"))!.members.find((m) => m.key === "m")!.state).toBe("ready");
    expect(engineEvents().some((e) => e.event === "post-provision-wake-failed")).toBe(true);
    expect(JSON.parse((await receipts())[0]!.content).state).toBe("ready");
  });

  it("F4 ready receipt write failure does not roll ready back to failed", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    await mkdir(inboxFile(deps.stateRoot, "default", "ldr"), { recursive: true });
    pending.resolve(success("m"));
    await waitFor(async () => engineEvents().some((e) => e.event === "member-provision-receipt-failed" && e.state === "ready"));
    expect((await readTeam(deps.stateRoot, "default"))!.members.find((m) => m.key === "m")!.state).toBe("ready");
  });

  it("provision receipt 锁忙：先落 append-failed 审计再重抛，不回滚 ready", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    mockedAppendMailbox.mockRejectedValueOnce(new LockBusyError("team-provision-busy"));
    pending.resolve(success("m"));
    await waitFor(async () => engineEvents().some((e) => e.event === "member-provision-receipt-failed" && e.state === "ready"));
    const failures = engineEvents().filter((e) => e.event === "mailbox-notice-append-failed" && e.kind === "provision-receipt");
    expect(failures).toEqual([
      expect.objectContaining({ teamId: "default", to: "ldr", kind: "provision-receipt", error: expect.stringContaining("team-provision-busy") }),
    ]);
    expect((await readTeam(deps.stateRoot, "default"))!.members.find((m) => m.key === "m")!.state).toBe("ready");
    expect(await receipts()).toHaveLength(0);
  });

  it("F11 in-progress retry audits stale sweeps before returning", async () => {
    const team = (await readTeam(deps.stateRoot, "default"))!;
    const now = Date.now();
    team.members.push(
      { key: "expired", sessionId: "", role: "worker", state: "provisioning", provisionedAt: now - 400_000, provisionDeadlineAt: now - 1, joinedAt: now - 400_000, lastSeen: now - 400_000 },
      { key: "m", sessionId: "", role: "worker", state: "provisioning", provisionAttemptId: "current-attempt", provisionedAt: now, provisionDeadlineAt: now + 300_000, joinedAt: now, lastSeen: now },
    );
    await writeTeam(deps.stateRoot, team);
    const result = await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    expect(payloadOf(result)).toMatchObject({ name: "m", state: "provisioning", alreadyProvisioning: true, deadline: now + 300_000 });
    expect(mockedProvision).not.toHaveBeenCalled();
    expect(engineEvents().filter((e) => e.event === "member-provision-timeout" && e.name === "expired")).toHaveLength(1);
  });

  it("F5 pre-welcome supersession is audited without a creator receipt", async () => {
    mockedProvision.mockRejectedValueOnce(new ProvisionSupersededError("old-attempt", "new-attempt", "sess_old"));
    const result = await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "5000" });
    expect(payloadOf(result)).toMatchObject({ error: "member_provision_superseded", name: "m" });
    expect(engineEvents().filter((e) => e.event === "member-add-superseded")).toEqual([
      expect.objectContaining({ attemptId: expect.any(String), currentAttemptId: "new-attempt", sessionId: "sess_old" }),
    ]);
    expect(await receipts()).toHaveLength(0);
  });

  it("F7 superseded never touches an unwritable creator mailbox or duplicates the audit", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    const team = (await readTeam(deps.stateRoot, "default"))!;
    const row = team.members.find((m) => m.key === "m")!;
    row.provisionAttemptId = "new-attempt";
    row.state = "failed";
    await writeTeam(deps.stateRoot, team);
    await mkdir(inboxFile(deps.stateRoot, "default", "ldr"), { recursive: true });
    pending.resolve(success("m"));
    await waitFor(async () => engineEvents().some((e) => e.event === "member-add-superseded"));
    expect(mockedAppendMailbox).not.toHaveBeenCalled();
    expect(engineEvents().filter((e) => e.event === "member-add-superseded")).toHaveLength(1);
    expect(engineEvents().some((e) => e.event === "member-provision-receipt-failed")).toBe(false);
  });

  it("F7 superseded audit runs only after registry and team locks are released", async () => {
    const pending = deferred<ReturnType<typeof success>>();
    mockedProvision.mockReturnValueOnce(pending.promise);
    await add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" });
    const team = (await readTeam(deps.stateRoot, "default"))!;
    const row = team.members.find((m) => m.key === "m")!;
    row.provisionAttemptId = "new-attempt";
    row.state = "failed";
    await writeTeam(deps.stateRoot, team);
    const actualLog = await vi.importActual<typeof import("../core/log.js")>("../core/log.js");
    let locksWereFree = false;
    mockedLogEngineEvent.mockImplementationOnce(async (...args) => {
      if (args[1].event !== "member-add-superseded") return actualLog.logEngineEvent(...args);
      const teamProbe = await acquireFileLock(deps.stateRoot, teamLockNames(deps.stateRoot, "default").file, { waitMs: 50 });
      await teamProbe.release();
      const registryProbe = await acquireFileLock(deps.stateRoot, registryLockNames(deps.stateRoot).file, { waitMs: 50 });
      await registryProbe.release();
      locksWereFree = true;
      return actualLog.logEngineEvent(...args);
    });
    pending.resolve(success("m"));
    await waitFor(async () => engineEvents().some((e) => e.event === "member-add-superseded"));
    expect(locksWereFree).toBe(true);
    expect(engineEvents().filter((e) => e.event === "member-add-superseded")).toHaveLength(1);
    expect(await receipts()).toHaveLength(0);
  });

  it("F9 uses lock-time now so a witness arriving during registry lock wait is fresh", async () => {
    const staleTs = Date.now() - 3_600_000;
    await writeSession(deps.stateRoot, { sessionId: "sess_m", cwd: dir, startedAt: 1, lastSeen: staleTs, liveness: "running", livenessTs: staleTs, lastEventTs: staleTs });
    mockedProvision.mockResolvedValueOnce(success("m"));
    const held = await acquireFileLock(deps.stateRoot, registryLockNames(deps.stateRoot).file, { waitMs: 1_000 });
    const adding = add({ XC_MEMBER_ADD_SOFT_BUDGET_MS: "5000" });
    try {
      await waitFor(async () => mockedProvision.mock.calls.length === 1);
      await writeSessionWitness(deps.stateRoot, "sess_m", "heartbeat", Date.now());
    } finally {
      await held.release();
    }
    const result = await adding;
    expect(payloadOf(result)).toMatchObject({ state: "ready" });
    expect((await readSession(deps.stateRoot, "sess_m"))?.liveness).toBe("running");
    expect(engineEvents().some((e) => e.event === "member-provision-flatten-skipped" && e.reason === "fresh-evidence" && e.evidence === "witness")).toBe(true);
  });
});
