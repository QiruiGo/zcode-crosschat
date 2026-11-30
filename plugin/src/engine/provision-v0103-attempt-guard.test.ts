/** v0.10.3 F1/F5: persisted attempt identity and pre-welcome supersession guard. */
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppServerKeeper } from "./appserver.js";
import { ProvisionSupersededError, provisionMember } from "./provision.js";
import { makeTask, readTeam, writeTeam } from "../core/teamstate.js";
import { readMailbox } from "../core/mailbox.js";
import type { TeamState } from "../core/types.js";
import type { ToolDeps } from "../mcp/core.js";

vi.mock("./zcode-locate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./zcode-locate.js")>();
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
  dir = await mkdtemp(join(tmpdir(), "xc-v0103-attempt-"));
  deps = { stateRoot: join(dir, ".crosschat"), workspace: dir, env: {} };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function teamWith(attemptId: string): TeamState {
  return {
    teamId: "default", name: "default", founderKey: "ldr", leadKey: "ldr", phase: "open",
    members: [{ key: "m", sessionId: "", role: "worker", state: "provisioning", provisionAttemptId: attemptId, provisionedAt: Date.now(), provisionDeadlineAt: Date.now() + 300_000, joinedAt: 1, lastSeen: 1 }],
    tasks: [], seq: 0, createdAt: 1,
  } as TeamState;
}

describe("v0.10.3 provisioning attempt guard", () => {
  it("F1 provisionAttemptId survives writeTeam/readTeam coercion", async () => {
    await writeTeam(deps.stateRoot, teamWith("attempt-1"));
    expect((await readTeam(deps.stateRoot, "default"))!.members[0]!.provisionAttemptId).toBe("attempt-1");
  });

  it("F5 stale attempt is rejected before session/send welcome", async () => {
    await writeTeam(deps.stateRoot, teamWith("current-attempt"));
    const request = vi.fn(async (method: string) => {
      if (method === "session/create") {
        return {
          session: { sessionId: "sess_new" },
          settings: { model: { available: [{ ref: { providerId: "p", modelId: "m" }, reasoning: { levels: [{ value: "high" }], defaultLevel: "high" } }] } },
        };
      }
      return {};
    });
    const keeper = {
      request,
      absorbModels: vi.fn(),
      getModels: vi.fn(() => [{ providerId: "p", modelId: "m", reasoningLevels: ["high"], defaultReasoningLevel: "high" }]),
      kill: vi.fn(),
    };
    vi.spyOn(AppServerKeeper, "start").mockReturnValue(keeper as unknown as AppServerKeeper);

    const error = await provisionMember(deps, { key: "m", mode: "fresh", attemptId: "old-attempt" }).then(
      () => null,
      (value: unknown) => value,
    );
    expect(error).toBeInstanceOf(ProvisionSupersededError);
    expect(request.mock.calls.some(([method]) => method === "session/send")).toBe(false);
    expect(keeper.kill).toHaveBeenCalledTimes(1);
  });

  it("old attempt failure does not repool tasks or receipt the creator after a new attempt takes over", async () => {
    const team = teamWith("attempt-2");
    makeTask(team, { title: "new attempt task", prompt: "work", to: "m", createdBy: "ldr" });
    await writeTeam(deps.stateRoot, team);
    const request = vi.fn(async (method: string) => {
      if (method === "session/create") throw new Error("create failed before welcome");
      return {};
    });
    const keeper = {
      request,
      absorbModels: vi.fn(),
      getModels: vi.fn(() => []),
      kill: vi.fn(),
    };
    vi.spyOn(AppServerKeeper, "start").mockReturnValue(keeper as unknown as AppServerKeeper);

    const error = await provisionMember(deps, { key: "m", mode: "fresh", attemptId: "attempt-1" }).then(
      () => null,
      (value: unknown) => value,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("create failed before welcome");
    const stored = (await readTeam(deps.stateRoot, "default"))!;
    expect(stored.tasks[0]).toMatchObject({ status: "pending", assignee: null, to: "m" });
    expect(await readMailbox(deps.stateRoot, "default", "ldr")).toEqual([]);
    const log = join(deps.stateRoot, "logs", "engine.jsonl");
    const rows = existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    expect(rows.filter((row) => row.event === "member-unclaimed-repooled")).toEqual([]);
    expect(rows.filter((row) => row.event === "member-unclaimed-repool-skipped")).toEqual([]);
  });
});
