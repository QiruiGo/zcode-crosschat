import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callTool, connectToolClient, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { writeSession } from "../core/registry.js";
import { engineLogFile } from "../core/paths.js";

let root: string;
let stateRoot: string;
let client: Awaited<ReturnType<typeof connectToolClient>>["client"];
let closeClient: (() => Promise<void>) | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "xc-readme-collab-"));
  stateRoot = join(root, ".crosschat");
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const sessionId of ["sess_a", "sess_b"]) {
    await writeSession(stateRoot, { sessionId, cwd: root, startedAt: now, lastSeen: now });
  }
  const connection = await connectToolClient({
    stateRoot,
    workspace: root,
    env: { XC_MESSAGING_DIR: join(root, "peers"), XC_WAKE_ENABLED: "false" },
  });
  client = connection.client;
  closeClient = connection.close;
  as("a");
});

afterEach(async () => {
  await closeClient?.();
  identityStore.unbind("__stdio__");
  await rm(root, { recursive: true, force: true });
});

function as(name: "a" | "b"): void {
  identityStore.unbind("__stdio__");
  identityStore.bind("__stdio__", {
    sessionKey: `xc:default:${name}`,
    teamId: "default",
    name,
    agentKey: name,
    sessionId: `sess_${name}`,
    role: name === "a" ? "peer" : "worker",
    boundAt: Date.now(),
  });
}

const TICKET = {
  to: "b",
  title: "计算 17*23",
  prompt: "把结果只写数字到 result-a2b.txt",
  acceptance: "result-a2b.txt 内容为 391",
} as const;

describe("v0.10.11-06 README first collaboration example", () => {
  it("completes the documented flow and pins both duplicate gates plus force audit", async () => {
    const first = await callTool(client, "xc_dispatch", TICKET);
    expect(first.isError).toBeFalsy();
    const firstTaskId = String(toolPayload(first)["taskId"]);

    const duplicate = await callTool(client, "xc_dispatch", TICKET);
    expect(duplicate.isError).toBeFalsy();
    expect(toolPayload(duplicate)["delivered"]).toBe("duplicate");
    expect(toolPayload(duplicate)["taskId"]).toBe(firstTaskId);

    as("b");
    const inbox = await callTool(client, "xc_read", { scope: "inbox" });
    expect(inbox.isError).toBeFalsy();
    expect(inbox.content.map((block) => block.text).join("\n")).toContain(firstTaskId);
    const claim = await callTool(client, "xc_claim", { taskId: firstTaskId });
    expect(claim.isError).toBeFalsy();
    const attemptId = String(toolPayload(claim)["attemptId"]);

    as("a");
    const active = await callTool(client, "xc_dispatch", TICKET);
    expect(active.isError).toBe(true);
    expect(toolPayload(active)["error"]).toBe("duplicate_active_task");
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(1);

    const forced = await callTool(client, "xc_dispatch", { ...TICKET, force: true });
    expect(forced.isError).toBeFalsy();
    const forcedTaskId = String(toolPayload(forced)["taskId"]);
    expect(forcedTaskId).not.toBe(firstTaskId);
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(2);
    const events = (await readFile(engineLogFile(stateRoot), "utf8")).split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.find((event) => event["event"] === "dispatch-force-duplicate")).toMatchObject({
      existingTaskId: firstTaskId,
      to: "b",
    });

    as("b");
    const progress = await callTool(client, "xc_report", { taskId: firstTaskId, attemptId, status: "in_progress" });
    expect(progress.isError).toBeFalsy();
    await writeFile(join(root, "result-a2b.txt"), "391");
    const previousCwd = process.cwd();
    process.chdir(root);
    let completed: Awaited<ReturnType<typeof callTool>>;
    try {
      completed = await callTool(client, "xc_report", {
        taskId: firstTaskId,
        attemptId,
        status: "completed",
        result: "391",
        evidence: [{ path: "result-a2b.txt", sha256: createHash("sha256").update("391").digest("hex"), note: "结果 391" }],
      });
    } finally {
      process.chdir(previousCwd);
    }
    expect(completed.isError).toBeFalsy();
    expect(toolPayload(completed)["status"]).toBe("completed");
  });
});
