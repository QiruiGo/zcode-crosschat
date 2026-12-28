import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { payloadOf, type ToolResult } from "./protocol.js";
import { handleTeamCompact } from "./tools-team.js";
import { identityStore } from "./identity.js";
import { writeSession } from "../core/registry.js";
import { LockBusyError } from "../core/lock.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import { appendMailbox, createMessage, readMailbox } from "../core/mailbox.js";
import { attemptWake } from "../engine/wake.js";
import type { ToolDeps } from "./core.js";

const wordingFault = vi.hoisted(() => ({
  mode: "none" as "none" | "clear-notice-busy" | "normal-recheck-busy",
  protocolDone: false,
  callsAfterProtocol: 0,
  normalRecheckFailed: false,
}));
let stateRootRef: string | undefined;

vi.mock("../engine/compact.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/compact.js")>();
  return {
    ...actual,
    compactMemberSession: vi.fn(async () => {
      const arrival = createMessage("lead", "worker", "arrived during compact");
      await appendMailbox(stateRootRef!, "default", "worker", arrival);
      wordingFault.protocolDone = true;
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
      if (wordingFault.protocolDone && wordingFault.mode !== "none") {
        wordingFault.callsAfterProtocol++;
        if (wordingFault.mode === "clear-notice-busy"
          || (wordingFault.mode === "normal-recheck-busy" && wordingFault.callsAfterProtocol >= 2)) {
          if (wordingFault.mode === "normal-recheck-busy") wordingFault.normalRecheckFailed = true;
          throw new LockBusyError("injected-wording-lock");
        }
      }
      return (actual.withTeamLock as (...input: unknown[]) => Promise<unknown>)(...args);
    },
  };
});

let workDir: string;
let stateRoot: string;
let deps: ToolDeps;

beforeEach(async () => {
  wordingFault.mode = "none";
  wordingFault.protocolDone = false;
  wordingFault.callsAfterProtocol = 0;
  wordingFault.normalRecheckFailed = false;
  workDir = await mkdtemp(join(tmpdir(), "xc-compact-wording-"));
  stateRoot = join(workDir, ".crosschat");
  stateRootRef = stateRoot;
  deps = { stateRoot, workspace: workDir, env: {} };
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "lead", now });
  team.members.push(
    { key: "lead", sessionId: "sess_lead", role: "peer", joinedAt: 1, lastSeen: now },
    { key: "worker", sessionId: "sess_worker", role: "worker", identity: "engine", joinedAt: 1, lastSeen: now, state: "ready" },
  );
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

describe("compact outcome wording", () => {
  it("reports a missing notice and a sent catch-up separately after clear failure", async () => {
    wordingFault.mode = "clear-notice-busy";
    const { result, payload, text } = await compact();
    expect(result.isError).toBeFalsy();
    expect(payload["objectChanged"]).toBe(false);
    expect(payload["noticeMessageId"]).toBeUndefined();
    expect(payload["warnings"]).toEqual([
      "清标记失败，且无法核对对象：未补唤醒；完成状态由 compact 回执拉取。请主控核对成员行后再处理。",
    ]);
    expect(text).toContain("completion status is pull-only");
    expect(text).toContain("无法核对对象");
    expect(attemptWake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, "default", "worker")).toHaveLength(1);
  });

  it("does not blame clear marking when the normal post-notice recheck is unavailable", async () => {
    wordingFault.mode = "normal-recheck-busy";
    const { result, payload, text } = await compact();
    expect(result.isError).toBeFalsy();
    expect(wordingFault.normalRecheckFailed).toBe(true);
    expect(payload["objectChanged"]).toBe(false);
    expect(payload["noticeDelivery"]).toBe("pull");
    expect(payload["warnings"]).toEqual([
      "无法核对对象：未补唤醒；完成状态由 compact 回执拉取。请主控核对成员行后再处理。",
    ]);
    expect(text).toContain("无法核对对象");
    expect(text).not.toContain("清标记失败");
    expect(attemptWake).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, "default", "worker")).toHaveLength(1);
  });
});
