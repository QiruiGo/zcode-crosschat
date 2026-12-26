import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { payloadOf } from "./protocol.js";
import { createTeamRelayCore } from "./tools-relay.js";
import { identityStore } from "./identity.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import { readMailbox } from "../core/mailbox.js";
import { writeInboundPolicy } from "../core/policy.js";
import { engineLogFile } from "../core/paths.js";
import { readJsonl } from "../core/jsonl.js";
import type { ToolDeps } from "./core.js";

const race = vi.hoisted(() => ({ reads: 0, transferLead: false }));

vi.mock("../core/teamstate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/teamstate.js")>();
  return {
    ...actual,
    readTeam: async (...args: Parameters<typeof actual.readTeam>) => {
      race.reads++;
      const team = await actual.readTeam(...args);
      if (race.transferLead && race.reads === 2 && team !== undefined) {
        team.leadKey = "b";
        await actual.writeTeam(args[0], team);
      }
      return team;
    },
  };
});

let workDir: string;
let stateRoot: string;
let deps: ToolDeps;

beforeEach(() => {
  race.reads = 0;
  race.transferLead = false;
  workDir = mkdtempSync(join(tmpdir(), "xc-steer-refuse-recheck-"));
  stateRoot = join(workDir, ".crosschat");
  deps = { stateRoot, workspace: workDir, env: {} };
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

async function seedTeam(): Promise<void> {
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  identityStore.bind("conn-a", {
    sessionKey: "xc:default:a", teamId: "default", name: "a", agentKey: "a",
    sessionId: "sess_a", role: "peer", boundAt: now,
  });
  await writeInboundPolicy(stateRoot, "default", "refuse");
}

describe("direct relay core refuse revalidation", () => {
  it("rejects a lead steer when lead authority changes before the locked refuse write", async () => {
    await seedTeam();
    race.transferLead = true;
    const result = await createTeamRelayCore(deps).xc_message({ to: "b", msg: "steer before refuse", steer: true }, "conn-a");
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({ error: "steer_not_authorized", leadKey: "b" });
    expect(await readMailbox(stateRoot, "default", "a")).toHaveLength(0);
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
    const events = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value));
    expect(events.filter((event) => event["event"] === "steer-rejected")).toHaveLength(1);
    expect(events.some((event) => event["event"] === "inbound-refused")).toBe(false);
  });
});
