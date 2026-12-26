import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToolCore, type ToolDeps } from "./core.js";
import { payloadOf } from "./protocol.js";
import { readTeam, writeTeam } from "../core/teamstate.js";
import { writeSession } from "../core/registry.js";

const harness = vi.hoisted(() => ({ lockDepth: 0, callDepths: [] as number[], fail: false }));
vi.mock("../core/lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/lock.js")>();
  const wrap = (kind: "registry" | "team") => async (stateRoot: string, teamIdOrFn: unknown, fnOrOptions?: unknown, options?: { waitMs?: number }) => {
    harness.lockDepth += 1;
    try {
      if (kind === "registry") return await actual.withRegistryLock(stateRoot, teamIdOrFn as () => Promise<unknown>, fnOrOptions as { waitMs?: number });
      return typeof teamIdOrFn === "string"
        ? await actual.withTeamLock(stateRoot, teamIdOrFn, fnOrOptions as () => Promise<unknown>, options)
        : await actual.withTeamLock(stateRoot, teamIdOrFn as () => Promise<unknown>, fnOrOptions as { waitMs?: number });
    } finally { harness.lockDepth -= 1; }
  };
  return { ...actual, withRegistryLock: wrap("registry"), withTeamLock: wrap("team") };
});
vi.mock("../core/write-overlap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/write-overlap.js")>();
  return {
    ...actual,
    dispatchWriteOverlaps: (...args: Parameters<typeof actual.dispatchWriteOverlaps>) => {
      harness.callDepths.push(harness.lockDepth);
      if (harness.fail) throw new Error("injected overlap failure");
      return actual.dispatchWriteOverlaps(...args);
    },
  };
});

let root: string;
let deps: ToolDeps;
let core: ReturnType<typeof createToolCore>;
const ticket = { to: "b", title: "overlap-lock", prompt: "same ticket", writeKeys: ["same"] };
beforeEach(async () => {
  harness.lockDepth = 0;
  harness.callDepths = [];
  harness.fail = false;
  root = await mkdtemp(join(tmpdir(), "xc-overlap-lock-"));
  deps = { stateRoot: join(root, ".crosschat"), workspace: root, env: { XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off", XC_MESSAGING_DIR: join(root, "peers") } };
  core = createToolCore(deps);
  for (const name of ["a", "b", "c"]) {
    const now = Date.now();
    await writeSession(deps.stateRoot, { sessionId: `sess-${name}`, cwd: root, startedAt: now, lastSeen: now });
    expect((await core.xc_register({ name, sessionId: `sess-${name}` }, `conn-${name}`)).isError).toBeUndefined();
  }
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("dispatch overlap derivation", () => {
  it("created, duplicate, and recovery receipts derive overlaps outside both locks", async () => {
    await core.xc_dispatch({ ...ticket, title: "prior" }, "conn-a");
    harness.callDepths = [];
    const createdResult = await core.xc_dispatch(ticket, "conn-a");
    expect(createdResult.isError, JSON.stringify(payloadOf(createdResult))).toBeUndefined();
    const created = payloadOf(createdResult);
    expect(created.writeOverlap).toHaveLength(1);
    const duplicate = payloadOf(await core.xc_dispatch(ticket, "conn-a"));
    expect(duplicate.delivered).toBe("duplicate");
    expect(duplicate.writeOverlap).toHaveLength(1);
    const team = (await readTeam(deps.stateRoot, "default"))!;
    team.tasks.find((row) => row.id === created.taskId)!.dispatchDelivery = "pending";
    await writeTeam(deps.stateRoot, team);
    const recovered = payloadOf(await core.xc_dispatch(ticket, "conn-a"));
    expect(recovered).toMatchObject({ taskId: created.taskId, recovered: true });
    expect(recovered.writeOverlap).toHaveLength(1);
    expect(harness.callDepths).toEqual([0, 0, 0]);
  });

  it("undeclared dispatch skips snapshot derivation", async () => {
    for (let i = 0; i < 20; i += 1) await core.xc_dispatch({ ...ticket, title: `prior-${i}` }, "conn-a");
    harness.callDepths = [];
    const result = await core.xc_dispatch({ to: "b", title: "bare", prompt: "bare" }, "conn-a");
    expect(result.isError).toBeUndefined();
    expect(payloadOf(result)).not.toHaveProperty("writeOverlap");
    expect(harness.callDepths).toEqual([]);
  });

  it("derivation failure warns without changing committed dispatch facts", async () => {
    harness.fail = true;
    const created = await core.xc_dispatch(ticket, "conn-a");
    expect(created.isError).toBeUndefined();
    expect(payloadOf(created)).toMatchObject({ writeOverlapWarning: "write overlap unavailable" });
    expect(created.content[0]).toMatchObject({ text: expect.stringContaining("WARNING write overlap unavailable") });
    const committed = await readTeam(deps.stateRoot, "default");
    expect(committed!.tasks).toHaveLength(1);
    expect(committed!.tasks[0]!.writeKeys).toEqual(["same"]);
    const duplicate = await core.xc_dispatch(ticket, "conn-a");
    expect(payloadOf(duplicate)).toMatchObject({ delivered: "duplicate", writeOverlapWarning: "write overlap unavailable" });
    expect(committed!.tasks.map((row) => row.id)).toEqual((await readTeam(deps.stateRoot, "default"))!.tasks.map((row) => row.id));
    const beforeRecovery = (await readTeam(deps.stateRoot, "default"))!;
    beforeRecovery.tasks[0]!.dispatchDelivery = "pending";
    await writeTeam(deps.stateRoot, beforeRecovery);
    const recovered = payloadOf(await core.xc_dispatch(ticket, "conn-a"));
    expect(recovered).toMatchObject({ recovered: true, writeOverlapWarning: "write overlap unavailable" });
    expect((await readTeam(deps.stateRoot, "default"))!.tasks[0]!.dispatchDelivery).toBe("sent");
  });
});
