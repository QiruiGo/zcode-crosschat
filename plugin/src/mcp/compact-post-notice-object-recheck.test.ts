import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { payloadOf, type ToolResult } from "./protocol.js";
import { handleTeamCompact } from "./tools-team.js";
import { identityStore } from "./identity.js";
import { writeSession } from "../core/registry.js";
import { readTeam, writeTeam } from "../core/teamstate.js";
import { appendMailbox, createMessage, readMailbox } from "../core/mailbox.js";
import { attemptWake } from "../engine/wake.js";
import { compactMemberSession } from "../engine/compact.js";
import { engineLogFile } from "../core/paths.js";
import { readJsonl } from "../core/jsonl.js";
import type { TeamMember, TeamState } from "../core/types.js";
import type { ToolDeps } from "./core.js";

const windowFault = vi.hoisted(() => ({
  mode: "none" as "none" | "different-sid" | "same-sid-new-supply",
  replaced: false,
}));
let stateRootRef: string | undefined;

vi.mock("../engine/compact.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/compact.js")>();
  return {
    ...actual,
    compactMemberSession: vi.fn(async () => {
      const arrival = createMessage("lead", "worker", "arrived during compact");
      await appendMailbox(stateRootRef!, "default", "worker", arrival);
      return { preCompactTokenCount: 7, postCompactTokenCount: 3, durationMs: 1 };
    }),
  };
});
vi.mock("../engine/wake.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/wake.js")>();
  return { ...actual, attemptWake: vi.fn(async () => ({ delivered: "wake", startConfirmed: true })) };
});
vi.mock("../core/lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/lock.js")>();
  return {
    ...actual,
    withTeamLock: async (...args: Parameters<typeof actual.withTeamLock>) => {
      const value = await (actual.withTeamLock as (...input: unknown[]) => Promise<unknown>)(...args);
      if (windowFault.mode !== "none" && !windowFault.replaced && stateRootRef !== undefined
        && (await readTeam(stateRootRef, "default"))?.members.some((row) => row.key === "worker" && row.compactInProgressAt === undefined)) {
        windowFault.replaced = true;
        const team = (await readTeam(stateRootRef, "default"))!;
        const row = team.members.find((member) => member.key === "worker")!;
        row.joinedAt = (row.joinedAt ?? 1) + 1000;
        row.provisionedAt = Date.now();
        row.provisionAttemptId = "replacement-attempt";
        if (windowFault.mode === "different-sid") row.sessionId = "sess_worker_new";
        await writeTeam(stateRootRef, team);
      }
      return value;
    },
  };
});

let workDir: string;
let stateRoot: string;
let deps: ToolDeps;

function member(key: string): TeamMember {
  return { key, sessionId: `sess_${key}`, role: "worker", identity: "engine", joinedAt: 1, lastSeen: Date.now(), state: "ready" };
}

beforeEach(async () => {
  windowFault.mode = "none";
  windowFault.replaced = false;
  workDir = await mkdtemp(join(tmpdir(), "xc-compact-post-notice-"));
  stateRoot = join(workDir, ".crosschat");
  stateRootRef = stateRoot;
  deps = { stateRoot, workspace: workDir, env: {} };
  const now = Date.now();
  const team: TeamState = {
    teamId: "default", name: "default", founderKey: "lead", leadKey: "lead", phase: "open",
    members: [
      { key: "lead", sessionId: "sess_lead", role: "peer", joinedAt: 1, lastSeen: now },
      member("worker"),
    ],
    tasks: [], seq: 0, createdAt: 1,
  };
  await writeTeam(stateRoot, team);
  await writeSession(stateRoot, { sessionId: "sess_lead", cwd: workDir, startedAt: now, lastSeen: now });
  await writeSession(stateRoot, { sessionId: "sess_worker", cwd: workDir, startedAt: now, lastSeen: now, boundName: "worker" });
  identityStore.bind("conn-lead", {
    sessionKey: "xc:default:lead", teamId: "default", name: "lead", agentKey: "lead",
    sessionId: "sess_lead", role: "peer", boundAt: now,
  });
  vi.mocked(attemptWake).mockClear();
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function compact(): Promise<{ result: ToolResult; payload: Record<string, unknown>; text: string }> {
  const result = await handleTeamCompact(deps, { name: "worker", force: true }, "conn-lead");
  return {
    result,
    payload: payloadOf(result) as Record<string, unknown>,
    text: result.content.map((part) => ("text" in part ? part.text : "")).join("\n"),
  };
}

describe("compact object binding after completion notice", () => {
  it("reports a missing target row as changed and skips catch-up", async () => {
    vi.mocked(compactMemberSession).mockImplementationOnce(async () => {
      const current = (await readTeam(stateRoot, "default"))!;
      current.members = current.members.filter((row) => row.key !== "worker");
      await writeTeam(stateRoot, current);
      return { preCompactTokenCount: 7, postCompactTokenCount: 3, durationMs: 1 };
    });
    const { result, payload, text } = await compact();
    expect(result.isError).toBeFalsy();
    expect(payload["objectChanged"]).toBe(true);
    expect(payload["warnings"]).toEqual([expect.stringContaining("已换人")]);
    expect(text).toContain("已换人");
    expect(attemptWake).not.toHaveBeenCalled();
    const events = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value));
    const operationEvents = events.filter((event) => event["compactOperationId"] === payload["compactOperationId"]);
    expect(operationEvents.find((event) => event["event"] === "member-compact-resume-finished")?.["objectCheck"]).toBe("changed");
    expect(operationEvents.find((event) => event["event"] === "member-compacted")?.["objectChanged"]).toBe(true);
  });

  it("keeps finished objectCheck changed when the clear step already observed a replacement", async () => {
    vi.mocked(compactMemberSession).mockImplementationOnce(async () => {
      const current = (await readTeam(stateRoot, "default"))!;
      current.members.find((row) => row.key === "worker")!.sessionId = "sess_worker_replaced";
      await writeTeam(stateRoot, current);
      return { preCompactTokenCount: 7, postCompactTokenCount: 3, durationMs: 1 };
    });
    const { result, payload } = await compact();
    expect(result.isError).toBeFalsy();
    expect(payload["objectChanged"]).toBe(true);
    const events = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value));
    const operationEvents = events.filter((event) => event["compactOperationId"] === payload["compactOperationId"]);
    expect(operationEvents.find((event) => event["event"] === "member-compact-resume-finished")?.["objectCheck"]).toBe("changed");
    expect(operationEvents.find((event) => event["event"] === "member-compacted")?.["objectChanged"]).toBe(true);
    expect(attemptWake).not.toHaveBeenCalled();
  });

  it.each(["different-sid", "same-sid-new-supply"] as const)("does not catch up after the target becomes %s once the notice lock is released", async (mode) => {
    windowFault.mode = mode;
    const { result, payload, text } = await compact();
    expect(windowFault.replaced).toBe(true);
    expect(result.isError).toBeFalsy();
    expect(payload["objectChanged"]).toBe(true);
    expect(payload["warnings"]).toEqual([expect.stringContaining("已换人")]);
    expect(text).toContain("已换人");
    expect(attemptWake).not.toHaveBeenCalled();
    const mailbox = await readMailbox(stateRoot, "default", "worker");
    expect(mailbox).toHaveLength(1);
    expect(mailbox.some((message) => message.content.includes("你的上下文已被主控"))).toBe(false);
    const events = await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value));
    const operationEvents = events.filter((event) => event["compactOperationId"] === payload["compactOperationId"]);
    expect(operationEvents.find((event) => event["event"] === "member-compact-resume-finished")?.["objectCheck"]).toBe("changed");
    expect(operationEvents.find((event) => event["event"] === "member-compacted")?.["objectChanged"]).toBe(true);
  });
});
