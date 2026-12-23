/** v0.10.3: a late welcome turn from a superseded attempt cannot rebind the member. */
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { xcRegister } from "./identity.js";
import type { ToolError } from "./protocol.js";
import { bindName, createWakeNonce, readNames, readWakeNonce, writeSession } from "../core/registry.js";
import { readTeam, writeTeam } from "../core/teamstate.js";
import type { TeamState } from "../core/types.js";

let dir: string;
let stateRoot: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "xc-v0103-late-register-"));
  stateRoot = join(dir, ".crosschat");
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function errorPayload(run: () => Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return (error as ToolError).payload;
  }
  throw new Error("expected ToolError");
}

describe("v0.10.3 late welcome registration guard", () => {
  it("allows the current provisioning attempt to register normally", async () => {
    const team = {
      teamId: "default", name: "default", founderKey: "ldr", leadKey: "ldr", phase: "open",
      members: [{ key: "m", sessionId: "sess_current", role: "worker", state: "provisioning", provisionAttemptId: "attempt-1", joinedAt: 1, lastSeen: 1 }],
      tasks: [], seq: 0, createdAt: 1,
    } as TeamState;
    await writeTeam(stateRoot, team);
    const { token } = await createWakeNonce(stateRoot, {
      teamId: "default", agentKey: "m", sid: "sess_current", issuedToSid: "sess_current", name: "m",
      provisionAttemptId: "attempt-1",
    });
    const out = await xcRegister(stateRoot, { name: "m", sessionId: "sess_current", wakeToken: token }, "current-welcome");
    expect(out.via).toBe("wake");
    expect((await readNames(stateRoot)).m?.sessionId).toBe("sess_current");
    expect((await readTeam(stateRoot, "default"))!.members.find((row) => row.key === "m")).toMatchObject({
      sessionId: "sess_current", state: "provisioning", provisionAttemptId: "attempt-1",
    });
  });

  it("refuses an old attempt after the new attempt is ready without writing names or roster", async () => {
    const team = {
      teamId: "default", name: "default", founderKey: "ldr", leadKey: "ldr", phase: "open",
      members: [{ key: "m", sessionId: "sess_new", role: "worker", state: "ready", provisionAttemptId: "attempt-2", joinedAt: 1, lastSeen: 1 }],
      tasks: [], seq: 0, createdAt: 1,
    } as TeamState;
    await writeTeam(stateRoot, team);
    await bindName(stateRoot, "m", { sessionId: "sess_new", role: "worker", registeredAt: 1, issuedBy: "engine" });
    await writeSession(stateRoot, { sessionId: "sess_old", cwd: dir, startedAt: 1, lastSeen: 1 });
    const { token } = await createWakeNonce(stateRoot, {
      teamId: "default", agentKey: "m", sid: "sess_old", issuedToSid: "sess_old", name: "m",
      provisionAttemptId: "attempt-1",
    });
    const namesBefore = await readNames(stateRoot);

    const payload = await errorPayload(() => xcRegister(stateRoot, {
      name: "m", sessionId: "sess_old", wakeToken: token,
    }, "late-welcome"));

    expect(payload).toMatchObject({
      error: "member_provision_superseded",
      attemptId: "attempt-1",
      currentAttemptId: "attempt-2",
    });
    expect(await readNames(stateRoot)).toEqual(namesBefore);
    expect((await readTeam(stateRoot, "default"))!.members.find((row) => row.key === "m")).toMatchObject({
      sessionId: "sess_new", state: "ready", provisionAttemptId: "attempt-2",
    });
    expect((await readWakeNonce(stateRoot, token))?.used).not.toBe(true);
    const log = join(stateRoot, "logs", "engine.jsonl");
    const rows = existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    expect(rows.filter((row) => row.event === "member-add-superseded" && row.via === "welcome-register")).toEqual([
      expect.objectContaining({ attemptId: "attempt-1", currentAttemptId: "attempt-2", sessionId: "sess_old" }),
    ]);
  });
});
