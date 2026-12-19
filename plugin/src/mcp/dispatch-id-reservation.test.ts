/** v0.10.10-05：派单先预留持久化序号，再写信封，最后写完整任务板。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { isCurrentMail, readMailbox } from "../core/mailbox.js";
import { inboxFile, teamFile } from "../core/paths.js";
import { writeSession } from "../core/registry.js";

const inject = vi.hoisted(() => ({ failFinal: false, failFirst: false, failEnvelope: false, hits: 0, envelopeHits: 0 }));
vi.mock("../core/mailbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/mailbox.js")>();
  return {
    ...actual,
    appendMailboxLocked: async (...args: Parameters<typeof actual.appendMailboxLocked>): Promise<void> => {
      if (inject.failEnvelope && args[2] === "b") {
        inject.envelopeHits++;
        throw new Error("injected envelope write failure");
      }
      await actual.appendMailboxLocked(...args);
    },
  };
});
vi.mock("../core/atomic.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/atomic.js")>();
  return {
    ...actual,
    writeFileAtomic: async (file: string, content: string): Promise<void> => {
      const target = file.replaceAll("\\", "/");
      if ((inject.failFinal || inject.failFirst) && target.endsWith("/team.json")) {
        const parsed = JSON.parse(content) as { tasks: Array<{ title: string }> };
        const final = parsed.tasks.some((task) => task.title === "RESERVED-TICKET");
        if (inject.failFirst || final) {
          inject.hits++;
          throw new Error("injected team write failure");
        }
      }
      await actual.writeFileAtomic(file, content);
    },
  };
});

let root: string;
let stateRoot: string;
let peerRoot: string;
let fakeHome: string;
let client: Client;
let closeClient: () => Promise<void>;
const savedEnv = { ...process.env };

beforeEach(async () => {
  inject.failFinal = false;
  inject.failFirst = false;
  inject.failEnvelope = false;
  inject.hits = 0;
  inject.envelopeHits = 0;
  root = mkdtempSync(join(tmpdir(), "xc-v01010-dispatch-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = join(root, "peers");
  fakeHome = join(root, "fake-home");
  mkdirSync(fakeHome, { recursive: true });
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"]) {
    process.env[key] = key === "HOMEDRIVE" ? fakeHome.slice(0, 2) : fakeHome;
  }
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const sid of ["sess_a", "sess_b"]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  }
  as("a");
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
  });
  client = connection.client;
  closeClient = connection.close;
});

afterEach(async () => {
  inject.failFinal = false;
  inject.failFirst = false;
  inject.failEnvelope = false;
  await closeClient();
  identityStore.unbind("__stdio__");
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

function as(name: "a" | "b"): void {
  identityStore.unbind("__stdio__");
  identityStore.bind("__stdio__", {
    sessionKey: `xc:default:${name}`, teamId: "default", name, agentKey: name,
    sessionId: `sess_${name}`, role: name === "a" ? "peer" : "worker", boundAt: Date.now(),
  });
}

const OLD_PROMPT = "v01010-dispatch-old-prompt";
const NEW_PROMPT = "v01010-dispatch-new-prompt";

async function dispatch(title: string, prompt: string) {
  as("a");
  return callTool(client, "xc_dispatch", { to: "b", title, prompt });
}

async function failedDispatch(): Promise<string> {
  inject.failFinal = true;
  const failed = await dispatch("RESERVED-TICKET", OLD_PROMPT);
  inject.failFinal = false;
  expect(failed.isError).toBe(true);
  expect(inject.hits).toBe(1);
  const box = await readMailbox(stateRoot, "default", "b");
  expect(box).toHaveLength(1);
  expect(box[0]!.content).toContain(OLD_PROMPT);
  const taskId = box[0]!.taskId!;
  expect(taskId).not.toBe("");
  expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(0);
  return taskId;
}

describe("v0.10.10-05 派单序号预留", () => {
  it("R1 任务板写失败后，下一张派单不复用同一个任务号", async () => {
    const oldId = await failedDispatch();
    const next = await dispatch("fresh-ticket", NEW_PROMPT);
    expect(next.isError).toBeFalsy();
    expect(toolPayload(next)["taskId"]).not.toBe(oldId);
  });

  it("R2 重派后只会收到新任务的 prompt，旧信封已丢弃", async () => {
    await failedDispatch();
    const next = await dispatch("fresh-ticket", NEW_PROMPT);
    expect(next.isError).toBeFalsy();
    as("b");
    const inbox = await callTool(client, "xc_read", { scope: "inbox" });
    expect(inbox.isError).toBeFalsy();
    const messages = toolPayload(inbox)["messages"] as Array<{ content: string }>;
    expect(messages.filter((m) => m.content.includes(NEW_PROMPT))).toHaveLength(1);
    expect(messages.filter((m) => m.content.includes(OLD_PROMPT))).toHaveLength(0);
    const box = await readMailbox(stateRoot, "default", "b");
    expect(box.find((m) => m.content.includes(OLD_PROMPT))!.discardedAt).toBeDefined();
  });

  it("R3 对照：连续派两张，号不同、板上两张、信封两条且现行", async () => {
    const first = await dispatch("ticket-one", OLD_PROMPT);
    const second = await dispatch("ticket-two", NEW_PROMPT);
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(toolPayload(first)["taskId"]).not.toBe(toolPayload(second)["taskId"]);
    const team = (await readTeam(stateRoot, "default"))!;
    expect(team.tasks).toHaveLength(2);
    const box = await readMailbox(stateRoot, "default", "b");
    expect(box).toHaveLength(2);
    expect(box.every((m) => isCurrentMail(team, m))).toBe(true);
  });

  it("R4 读侧自愈：先读箱则孤儿件被丢弃，认领得 unknown task", async () => {
    const taskId = await failedDispatch();
    as("b");
    const inbox = await callTool(client, "xc_read", { scope: "inbox" });
    expect(toolPayload(inbox)["messages"]).toHaveLength(0);
    expect((await readMailbox(stateRoot, "default", "b"))[0]!.discardedAt).toBeDefined();
    const claim = await callTool(client, "xc_claim", { taskId });
    expect(claim.isError).toBe(true);
    expect(JSON.stringify(toolPayload(claim))).toContain("unknown task");
  });

  it("R5 并发同票：一个 created、一个 duplicate，板上只有一张", async () => {
    const results = await Promise.all([dispatch("same-ticket", OLD_PROMPT), dispatch("same-ticket", OLD_PROMPT)]);
    expect(results.filter((r) => !r.isError && toolPayload(r)["delivered"] !== "duplicate")).toHaveLength(1);
    expect(results.filter((r) => !r.isError && toolPayload(r)["delivered"] === "duplicate")).toHaveLength(1);
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(1);
  });

  it("R6 并发不同票：任务号不同，板上两张", async () => {
    const results = await Promise.all([dispatch("ticket-one", OLD_PROMPT), dispatch("ticket-two", NEW_PROMPT)]);
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(toolPayload(results[0]!)["taskId"]).not.toBe(toolPayload(results[1]!)["taskId"]);
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(2);
  });

  it("R7 预留写失败：报错且不写信封，序号与任务不变，下一单仍拿原号", async () => {
    const before = (await readTeam(stateRoot, "default"))!;
    const next = await dispatch("control-ticket", NEW_PROMPT);
    const expectedId = toolPayload(next)["taskId"] as string;
    const reset = (await readTeam(stateRoot, "default"))!;
    reset.tasks = [];
    reset.seq = before.seq;
    await writeTeam(stateRoot, reset);
    rmSync(inboxFile(stateRoot, "default", "b"), { force: true });
    inject.failFirst = true;
    const failed = await dispatch("reservation-ticket", OLD_PROMPT);
    inject.failFirst = false;
    expect(failed.isError).toBe(true);
    expect(inject.hits).toBe(1);
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
    expect((await readTeam(stateRoot, "default"))!.seq).toBe(before.seq);
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(0);
    const after = await dispatch("reservation-ticket", NEW_PROMPT);
    expect(toolPayload(after)["taskId"]).toBe(expectedId);
  });

  it("R8 信封写失败：序号已预留，下一单拿不同号", async () => {
    const before = (await readTeam(stateRoot, "default"))!;
    inject.failEnvelope = true;
    const failed = await dispatch("envelope-failure", OLD_PROMPT);
    inject.failEnvelope = false;
    expect(failed.isError, JSON.stringify(toolPayload(failed))).toBe(true);
    expect(inject.envelopeHits).toBe(1);
    const after = (await readTeam(stateRoot, "default"))!;
    expect(after.seq).toBe(before.seq + 1);
    expect(after.tasks).toHaveLength(0);
    const next = await dispatch("envelope-failure", NEW_PROMPT);
    expect(next.isError).toBeFalsy();
    expect(toolPayload(next)["taskId"]).not.toBe(`${before.era}-t${before.seq + 1}`);
  });

  it("R9 重读恢复：无该任务，序号加一且与磁盘一致", async () => {
    const before = (await readTeam(stateRoot, "default"))!;
    const failedId = await failedDispatch();
    const reread = (await readTeam(stateRoot, "default"))!;
    expect(reread.tasks.find((t) => t.id === failedId)).toBeUndefined();
    expect(reread.seq).toBe(before.seq + 1);
    const disk = JSON.parse(readFileSync(teamFile(stateRoot, "default"), "utf8")) as { seq: number };
    expect(reread.seq).toBe(disk.seq);
  });
});
