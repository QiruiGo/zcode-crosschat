import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { payloadOf, type ToolResult } from "./protocol.js";
import { handleTeamCompact } from "./tools-team.js";
import { identityStore } from "./identity.js";
import { writeSession } from "../core/registry.js";
import { readTeam, writeTeam } from "../core/teamstate.js";
import { engineLogFile } from "../core/paths.js";
import { LockBusyError } from "../core/lock.js";
import { appendMailbox, createMessage, readMailbox } from "../core/mailbox.js";
import { readJsonl } from "../core/jsonl.js";
import { compactMemberSession, type CompactOutcome } from "../engine/compact.js";
import { attemptWake } from "../engine/wake.js";
import type { TeamMember, TeamState } from "../core/types.js";
import type { ToolDeps } from "./core.js";

const fault = vi.hoisted(() => ({ mode: "none" as "none" | "lock" | "write" | "uncheckable", remaining: 0, armed: false }));

vi.mock("../engine/compact.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/compact.js")>();
  return { ...actual, compactMemberSession: vi.fn() };
});
vi.mock("../engine/wake.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/wake.js")>();
  return { ...actual, attemptWake: vi.fn(async () => ({ delivered: "wake", startConfirmed: true })) };
});
vi.mock("../core/teamstate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/teamstate.js")>();
  return {
    ...actual,
    readTeamObservation: async (...args: Parameters<typeof actual.readTeam>) => {
      const read = async (): Promise<TeamState | undefined> => actual.readTeam(...args);
      if (fault.armed && fault.mode === "uncheckable" && fault.remaining === 0) {
        throw new Error("injected board read failure");
      }
      return { state: await read() };
    },
    writeTeam: async (...args: Parameters<typeof actual.writeTeam>) => {
      if ((fault.mode === "write" || fault.mode === "lock" || fault.mode === "uncheckable") && fault.remaining > 0) {
        const team = await actual.readTeam(args[0], args[1].teamId);
        if (team?.members.some((row) => row.compactInProgressAt !== undefined)) {
          fault.remaining--;
          // 只在 finally 清标回调的写盘点注入锁忙，之前的置位与之后的核对不受影响。
          if (fault.mode === "lock" || fault.mode === "uncheckable") throw new LockBusyError("injected-clear-lock");
          throw new Error("injected clear write failure");
        }
      }
      return actual.writeTeam(...args);
    },
  };
});

let workDir: string;
let stateRoot: string;
let deps: ToolDeps;

beforeEach(async () => {
  fault.mode = "none";
  fault.remaining = 0;
  fault.armed = false;
  workDir = await mkdtemp(join(tmpdir(), "xc-compact-clear-"));
  stateRoot = join(workDir, ".crosschat");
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
  vi.mocked(compactMemberSession).mockReset();
  vi.mocked(attemptWake).mockClear();
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function member(key: string): TeamMember {
  return { key, sessionId: `sess_${key}`, role: "worker", identity: "engine", joinedAt: 1, lastSeen: Date.now(), state: "ready" };
}

async function seedCheckpoint(): Promise<void> {
  await mkdir(join(stateRoot, "checkpoints", "worker"), { recursive: true });
  const { checkpointFile } = await import("../core/paths.js");
  const { checkpointStamp } = await import("../core/checkpoint.js");
  await (await import("node:fs/promises")).writeFile(
    checkpointFile(stateRoot, "worker", checkpointStamp(Date.now())),
    `---\ncreatedAt: ${new Date().toISOString()}\n---\n# checkpoint\n`,
  );
}

async function arriveDuringCompact(): Promise<string> {
  const message = createMessage("lead", "worker", "arrived during compact");
  await appendMailbox(stateRoot, "default", "worker", message);
  return message.id;
}

async function runCompact(): Promise<{ result: ToolResult; payload: Record<string, unknown> }> {
  const result = await handleTeamCompact(deps, { name: "worker", force: true }, "conn-lead");
  return { result, payload: payloadOf(result) as Record<string, unknown> };
}

async function events(): Promise<Array<Record<string, unknown>>> {
  return readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value));
}

function expectCurrentAfterClearFailure(payload: Record<string, unknown>, arrivalId: string): void {
  expect(payload["objectChanged"]).toBe(false);
  expect(payload["noticeDelivery"]).toBe("pull");
  expect(payload["noticeMessageId"]).toBeUndefined();
  expect(payload["warnings"]).toEqual(expect.arrayContaining([
    expect.stringContaining("清标记失败"),
  ]));
  expect(attemptWake).toHaveBeenCalledTimes(1);
  expect(vi.mocked(attemptWake).mock.calls[0]![0]).toMatchObject({ reason: "compact-resume", receiptIds: [arrivalId] });
}

describe("compact clear failure outcome", () => {
  it.each(["lock", "write"] as const)("rechecks the unchanged object after a %s failure and still notifies and catches up", async (mode) => {
    await seedCheckpoint();
    let arrivalId = "";
    vi.mocked(compactMemberSession).mockImplementation(async (): Promise<CompactOutcome> => {
      fault.armed = true;
      arrivalId = await arriveDuringCompact();
      return { preCompactTokenCount: 7, postCompactTokenCount: 3, durationMs: 1 };
    });
    fault.mode = mode;
    fault.remaining = 1;
    const { result, payload } = await runCompact();
    expect(result.isError).toBeFalsy();
    expectCurrentAfterClearFailure(payload, arrivalId);
    expect(result.content.map((part) => ("text" in part ? part.text : "")).join("\n")).toContain("清标记失败");
    const mailbox = await readMailbox(stateRoot, "default", "worker");
    expect(mailbox).toHaveLength(1);
    const audit = await events();
    expect(audit.filter((event) => event["event"] === "member-compact-flag-clear-failed")).toHaveLength(1);
    expect(audit.filter((event) => event["event"] === "member-compacted")).toHaveLength(1);
    expect(audit.find((event) => event["event"] === "member-compacted")).toMatchObject({ objectChanged: false });
    const row = (await readTeam(stateRoot, "default"))!.members.find((entry) => entry.key === "worker")!;
    expect(row.compactInProgressAt).toBeUndefined();
    expect(row.compactOperationId).toBeUndefined();
  });

  it("reports an uncheckable object conservatively when clear fails and both readonly rechecks cannot read the board", async () => {
    await seedCheckpoint();
    vi.mocked(compactMemberSession).mockImplementation(async () => {
      fault.armed = true;
      return { preCompactTokenCount: 7, postCompactTokenCount: 3, durationMs: 1 };
    });
    fault.mode = "uncheckable";
    fault.remaining = 1;
    const { result, payload } = await runCompact();
    expect(result.isError).toBeFalsy();
    expect(payload["objectChanged"]).toBe(false);
    expect(payload["noticeMessageId"]).toBeUndefined();
    expect(payload["warnings"]).toEqual(expect.arrayContaining([expect.stringContaining("无法核对对象")]));
    expect(result.content.map((part) => ("text" in part ? part.text : "")).join("\n")).toContain("无法核对对象");
    expect(result.content.map((part) => ("text" in part ? part.text : "")).join("\n")).not.toContain("已换人");
    expect(attemptWake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, "default", "worker")).toHaveLength(0);
  });

  it("does not notify or catch up when the target is removed during the protocol call", async () => {
    await seedCheckpoint();
    vi.mocked(compactMemberSession).mockImplementation(async () => {
      fault.armed = true;
      const team = (await readTeam(stateRoot, "default"))!;
      team.members.find((row) => row.key === "worker")!.state = "removed";
      await writeTeam(stateRoot, team);
      return { preCompactTokenCount: 7, postCompactTokenCount: 3, durationMs: 1 };
    });
    const { result, payload } = await runCompact();
    expect(result.isError).toBeFalsy();
    expect(payload["objectChanged"]).toBe(true);
    expect(payload["noticeMessageId"]).toBeUndefined();
    expect(await readMailbox(stateRoot, "default", "worker")).toHaveLength(0);
    expect(attemptWake).not.toHaveBeenCalled();
  });

  it("keeps the existing changed-object outcome when an older writer erases the operation id", async () => {
    await seedCheckpoint();
    vi.mocked(compactMemberSession).mockImplementation(async () => {
      fault.armed = true;
      const team = (await readTeam(stateRoot, "default"))!;
      delete team.members.find((row) => row.key === "worker")!.compactOperationId;
      await writeTeam(stateRoot, team);
      return { preCompactTokenCount: 7, postCompactTokenCount: 3, durationMs: 1 };
    });
    const { result, payload } = await runCompact();
    expect(result.isError).toBeFalsy();
    expect(payload["objectChanged"]).toBe(true);
    expect(payload["noticeMessageId"]).toBeUndefined();
    expect(await readMailbox(stateRoot, "default", "worker")).toHaveLength(0);
    expect(attemptWake).not.toHaveBeenCalled();
    const row = (await readTeam(stateRoot, "default"))!.members.find((entry) => entry.key === "worker")!;
    expect(row.compactInProgressAt).toBeDefined();
    expect(row.compactOperationId).toBeUndefined();
  });
});
