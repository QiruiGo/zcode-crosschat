/** v0.10.3 S10-F2: superseded provisioning is audit-only; real failures still receipt and repool. */
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppServerKeeper } from "../engine/appserver.js";
import { readMailbox } from "../core/mailbox.js";
import { makeTask, readTeam, writeTeam } from "../core/teamstate.js";
import { writeSession } from "../core/registry.js";
import { createMemberToolCore } from "./tools-team.js";
import { identityStore } from "./identity.js";
import { payloadOf } from "./protocol.js";
import type { TeamState } from "../core/types.js";
import type { ToolDeps } from "./core.js";

vi.mock("../engine/zcode-locate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/zcode-locate.js")>();
  return {
    ...actual,
    resolveZcodeSpawnConfig: vi.fn(() => ({
      zcodeExe: "Z:\\ZCode.exe",
      zcodeCjs: "Z:\\resources\\glm\\zcode.cjs",
      outcome: { found: true, configError: undefined, guidance: "", attempts: [], pair: { exe: "Z:\\ZCode.exe", cjs: "Z:\\resources\\glm\\zcode.cjs" } },
    })),
  };
});

let dir: string;
let deps: ToolDeps;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "xc-v0103-superseded-receipt-"));
  deps = { stateRoot: join(dir, ".crosschat"), workspace: dir, env: {} };
  identityStore.bind("lead", { sessionKey: "xc:default:ldr", teamId: "default", name: "ldr", agentKey: "ldr", sessionId: "sess_ldr", role: "worker", boundAt: Date.now() });
  await writeSession(deps.stateRoot, { sessionId: "sess_ldr", cwd: dir, startedAt: 1, lastSeen: 1 });
  await writeTeam(deps.stateRoot, {
    teamId: "default", name: "default", founderKey: "ldr", leadKey: "ldr", phase: "open",
    members: [{ key: "ldr", sessionId: "sess_ldr", role: "worker", joinedAt: 1, lastSeen: 1, state: "ready" }],
    tasks: [], seq: 0, createdAt: 1,
  } as TeamState);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function keeper(send: () => Promise<unknown>) {
  return {
    request: vi.fn(async (method: string) => {
      if (method === "session/create") {
        return {
          session: { sessionId: "sess_old" },
          settings: { model: { available: [{ ref: { providerId: "p", modelId: "m" }, reasoning: { levels: [{ value: "high" }], defaultLevel: "high" } }] } },
        };
      }
      if (method === "session/send") return send();
      if (method === "session/messages") return { messages: [] };
      return {};
    }),
    absorbModels: vi.fn(),
    getModels: vi.fn(() => [{ providerId: "p", modelId: "m", reasoningLevels: ["high"], defaultReasoningLevel: "high" }]),
    probeSession: vi.fn(async () => false),
    kill: vi.fn(),
  };
}

function add() {
  return createMemberToolCore({ ...deps, env: { XC_MEMBER_ADD_SOFT_BUDGET_MS: "1000" } }).xc_member_add({ name: "m" }, "lead");
}

function events(): Array<Record<string, unknown>> {
  const file = join(deps.stateRoot, "logs", "engine.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition timeout: ${JSON.stringify(events())}`);
}

async function addPendingTask(): Promise<string> {
  const team = (await readTeam(deps.stateRoot, "default"))!;
  const task = makeTask(team, { title: "pending work", prompt: "work", to: "m", createdBy: "ldr" });
  await writeTeam(deps.stateRoot, team);
  return task.id;
}

function provisionReceipts(mail: Awaited<ReturnType<typeof readMailbox>>) {
  return mail.map((message) => JSON.parse(message.content)).filter((body) => body.type === "member-provision-receipt");
}

describe("v0.10.3 S10-F2 superseded provisioning receipt", () => {
  it("old late failure is audit-only and preserves the new attempt; the new attempt's own failure still receipts and repools", async () => {
    const taskId = await addPendingTask();
    const sendEntered = deferred<void>();
    const oldSend = deferred<unknown>();
    const oldKeeper = keeper(() => { sendEntered.resolve(); return oldSend.promise; });
    vi.spyOn(AppServerKeeper, "start").mockReturnValueOnce(oldKeeper as unknown as AppServerKeeper);
    await add();
    await sendEntered.promise;
    const team = (await readTeam(deps.stateRoot, "default"))!;
    const oldAttemptId = team.members.find((member) => member.key === "m")!.provisionAttemptId;
    team.members.find((member) => member.key === "m")!.provisionAttemptId = "new-attempt";
    team.members.find((member) => member.key === "m")!.sessionId = "sess_new";
    team.members.find((member) => member.key === "m")!.state = "failed";
    await writeTeam(deps.stateRoot, team);
    oldSend.reject(new Error("late old welcome failure"));
    await waitFor(async () => events().some((event) => event.event === "member-add-superseded"));
    expect(await readMailbox(deps.stateRoot, "default", "ldr")).toEqual([]);
    expect((await readTeam(deps.stateRoot, "default"))!.tasks.find((task) => task.id === taskId)).toMatchObject({ status: "pending", assignee: null, to: "m" });
    expect((await readTeam(deps.stateRoot, "default"))!.members.find((member) => member.key === "m")).toMatchObject({ state: "failed", sessionId: "sess_new", provisionAttemptId: "new-attempt" });
    expect(events().filter((event) => event.event === "member-add-superseded")).toEqual([
      expect.objectContaining({ sessionId: "sess_old", attemptId: oldAttemptId, currentAttemptId: "new-attempt" }),
    ]);
    expect(events().some((event) => event.event === "member-unclaimed-repooled" || event.event === "member-unclaimed-repool-skipped")).toBe(false);

    const newKeeper = keeper(async () => { throw new Error("new welcome failure"); });
    vi.mocked(AppServerKeeper.start).mockReturnValueOnce(newKeeper as unknown as AppServerKeeper);
    const failed = payloadOf(await add());
    if (failed.error !== "member_provision_failed") throw new Error(`unexpected new-attempt result: ${JSON.stringify(failed)}`);
    expect(failed).toMatchObject({ error: "member_provision_failed", name: "m" });
    const mail = await readMailbox(deps.stateRoot, "default", "ldr");
    expect(provisionReceipts(mail)).toEqual([expect.objectContaining({ state: "failed", error: expect.stringContaining("new welcome failure") })]);
    expect((await readTeam(deps.stateRoot, "default"))!.tasks.find((task) => task.id === taskId)).toMatchObject({ status: "pending", assignee: null });
    expect((await readTeam(deps.stateRoot, "default"))!.tasks.find((task) => task.id === taskId)!.to).toBeUndefined();
    expect(events().filter((event) => event.event === "member-unclaimed-repooled")).toHaveLength(1);
  });

  it("pre-welcome supersession carries the old session id and sends no receipt", async () => {
    const taskId = await addPendingTask();
    const active = keeper(async () => ({}));
    vi.spyOn(AppServerKeeper, "start").mockReturnValue(active as unknown as AppServerKeeper);
    const originalCreate = active.request.getMockImplementation()!;
    active.request.mockImplementation(async (method: string) => {
      const result = await originalCreate(method);
      if (method === "session/create") {
        const team = (await readTeam(deps.stateRoot, "default"))!;
        team.members.find((member) => member.key === "m")!.provisionAttemptId = "new-attempt";
        await writeTeam(deps.stateRoot, team);
      }
      return result;
    });
    const result = payloadOf(await add());
    expect(result).toMatchObject({ error: "member_provision_superseded", name: "m" });
    expect(await readMailbox(deps.stateRoot, "default", "ldr")).toEqual([]);
    expect((await readTeam(deps.stateRoot, "default"))!.tasks.find((task) => task.id === taskId)).toMatchObject({ status: "pending", assignee: null, to: "m" });
    expect(events().filter((event) => event.event === "member-add-superseded")).toEqual([
      expect.objectContaining({ sessionId: "sess_old", currentAttemptId: "new-attempt" }),
    ]);
  });

  it("a genuine current-attempt welcome failure keeps the failed receipt and repool", async () => {
    const taskId = await addPendingTask();
    const active = keeper(async () => { throw new Error("real welcome failure"); });
    vi.spyOn(AppServerKeeper, "start").mockReturnValue(active as unknown as AppServerKeeper);
    const result = payloadOf(await add());
    expect(result).toMatchObject({ error: "member_provision_failed", name: "m" });
    const mail = await readMailbox(deps.stateRoot, "default", "ldr");
    expect(provisionReceipts(mail)).toEqual([expect.objectContaining({ state: "failed", error: expect.stringContaining("real welcome failure") })]);
    expect((await readTeam(deps.stateRoot, "default"))!.tasks.find((task) => task.id === taskId)).toMatchObject({ status: "pending", assignee: null });
    expect((await readTeam(deps.stateRoot, "default"))!.tasks.find((task) => task.id === taskId)!.to).toBeUndefined();
    expect(events().filter((event) => event.event === "member-add-superseded")).toEqual([]);
    expect(events().filter((event) => event.event === "member-unclaimed-repooled")).toHaveLength(1);
  });
});
