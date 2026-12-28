/** v0.10.10（审查后修订）：后台邮箱追加对任何失败都落审计并降级，后续条目继续。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as mailboxModule from "../core/mailbox.js";
import { LockBusyError } from "../core/lock.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import { createToolRequest } from "../core/toolledger.js";
import { sweepToolRequestsOnce } from "./task-edges.js";
import type { ToolDeps } from "./core.js";

const HOME_KEYS = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"] as const;
const savedEnv: Record<string, string | undefined> = {};
let root: string;
let stateRoot: string;
let deps: ToolDeps;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "xc-append-faults-"));
  const fakeHome = join(root, "home");
  mkdirSync(fakeHome, { recursive: true });
  for (const key of HOME_KEYS) {
    savedEnv[key] = process.env[key];
    process.env[key] = key === "HOMEDRIVE" ? fakeHome.slice(0, 2)
      : key === "HOMEPATH" ? fakeHome.slice(2)
      : fakeHome;
  }
  stateRoot = join(root, ".crosschat");
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, "peers") } };
  const team = newTeamState({ teamId: "default", founderKey: "a", now: 1 });
  team.members.push({ key: "a", sessionId: "sess_a", role: "peer", joinedAt: 1, lastSeen: 1 });
  team.members.push({ key: "b", sessionId: "sess_b", role: "worker", joinedAt: 1, lastSeen: 1 });
  team.members.push({ key: "c", sessionId: "sess_c", role: "worker", joinedAt: 1, lastSeen: 1 });
  await writeTeam(stateRoot, team);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of HOME_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function seedExpired(approvalNotified: boolean): Promise<void> {
  const now = Date.now();
  await createToolRequest(stateRoot, {
    requestId: approvalNotified ? "approval-expired" : "tool-expired",
    from: "b", to: "a", tool: "mcp__probe__ping", reason: "fault test",
    ttlMs: 1_000, maxResultChars: 1_000, state: "pending",
    createdAt: now - 2_000, expiresAt: now - 1_000,
    ...(approvalNotified ? { approvalNotifiedAt: now - 1_500 } : {}),
  });
}

function events(): Array<Record<string, unknown>> {
  const file = join(stateRoot, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("v0.10.10（审查后修订）：task-edges 后台追加异常边界", () => {
  it("A2 tool-expired 追加遇 LockBusyError：落审计并跳过这一条", async () => {
    await seedExpired(false);
    const fault = new LockBusyError("test-team-lock");
    vi.spyOn(mailboxModule, "appendMailbox").mockRejectedValueOnce(fault);
    await expect(sweepToolRequestsOnce(deps)).resolves.toMatchObject({ expired: 1 });
    expect(events().some((event) => event["event"] === "mailbox-notice-append-failed"
      && event["kind"] === "tool-expired" && String(event["error"]).includes("shared lock is busy"))).toBe(true);
    expect(events().some((event) => event["event"] === "tool-expired")).toBe(false);
  });

  it("A2 tool-expired 追加遇其他异常：同样落审计并降级，清扫不抛且后续请求方照常回执", async () => {
    await seedExpired(false);
    const now = Date.now();
    await createToolRequest(stateRoot, {
      requestId: "tool-expired-later", from: "c", to: "a", tool: "mcp__probe__ping", reason: "fault test",
      ttlMs: 1_000, maxResultChars: 1_000, state: "pending",
      createdAt: now - 2_000, expiresAt: now - 1_000,
    });
    const fault = new Error("append-disk-failure");
    const actual = mailboxModule.appendMailbox;
    vi.spyOn(mailboxModule, "appendMailbox").mockImplementation(async (...args) => {
      if (args[2] === "b") throw fault;
      return actual(...args);
    });
    await expect(sweepToolRequestsOnce(deps)).resolves.toEqual({ expired: 2, cleanedLedgers: 0, cleanedApprovals: 0 });
    const laterMail = await mailboxModule.readMailbox(stateRoot, "default", "c");
    expect(laterMail).toHaveLength(1);
    expect(JSON.parse(laterMail[0]!.content)).toMatchObject({ type: "tool_result", status: "refused" });
    const failure = events().find((event) => event["event"] === "mailbox-notice-append-failed"
      && event["kind"] === "tool-expired");
    expect(failure).toMatchObject({ to: "b" });
    expect(String(failure!["error"])).toContain("approval-error");
  });

  it("A2 approval-expired 追加遇 LockBusyError：落审计并结束该收尾", async () => {
    await seedExpired(true);
    const fault = new LockBusyError("test-team-lock");
    const actual = mailboxModule.appendMailbox;
    vi.spyOn(mailboxModule, "appendMailbox").mockImplementation(async (...args) => {
      if (args[3].content.includes('"approval_result"')) throw fault;
      return actual(...args);
    });
    await expect(sweepToolRequestsOnce(deps)).resolves.toMatchObject({ expired: 1 });
    expect(events().some((event) => event["event"] === "approval-expired-notice-failed"
      && event["kind"] === "approval-expired" && event["requestId"] === "approval-expired"
      && event["to"] === "a" && String(event["error"]).includes("shared lock is busy"))).toBe(true);
  });

  it("A2 approval-expired 追加遇其他异常：同样落审计并降级，清扫不抛", async () => {
    await seedExpired(true);
    const secret = "sk-" + "A1b2".repeat(8);
    const fault = new Error(`EIO: open '${stateRoot}/private/approval.json'\nuser=private-user token=valid-token-123 secret=${secret}`);
    const actual = mailboxModule.appendMailbox;
    vi.spyOn(mailboxModule, "appendMailbox").mockImplementation(async (...args) => {
      if (args[3].content.includes('"approval_result"')) throw fault;
      return actual(...args);
    });
    await expect(sweepToolRequestsOnce(deps)).resolves.toEqual({ expired: 1, cleanedLedgers: 0, cleanedApprovals: 0 });
    const failure = events().find((event) => event["event"] === "approval-expired-notice-failed"
      && event["kind"] === "approval-expired");
    expect(failure).toMatchObject({ to: "a", requestId: "approval-expired" });
    expect(String(failure!["error"])).toContain("approval-error");
    const serialized = JSON.stringify(events());
    for (const value of [stateRoot, "private-user", "valid-token-123", secret, "EIO: open"]) {
      expect(serialized).not.toContain(value);
    }
  });
});
