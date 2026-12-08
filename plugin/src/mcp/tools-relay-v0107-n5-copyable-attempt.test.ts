/**
 * v0.10.7（N5 / P6）：relay 消歧候选可直接复制，sourceTaskId 自动补 attempt。
 *
 * 双轴与 peer 轴同名报错必须给出真名字面量；照抄候选即可重发。来源任务已认领时
 * 只给 sourceTaskId 应从任务板补当前 attempt，未认领则给结构化认领指引。临时
 * stateRoot 与 peer 根隔离真实注册表；外部假 peer 子进程一律隐藏窗口并finally 清理。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { payloadOf, type ToolResult } from "./protocol.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { connectToolClient, callTool } from "../test-setup/mcp-client.js";
import { waitChildExit } from "../test-setup/wait-child-exit.js";
import { identityStore } from "./identity.js";
import { readMailbox } from "../core/mailbox.js";
import { localPidDomain, peerInboxFile } from "../core/peerdir.js";
import { writePeerKeyFile, writePeerRecord } from "../core/peerregistry.js";
import { newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import type { Task } from "../core/types.js";
import { createTeamRelayCore, xcRelay, type RelayArgs } from "./tools-relay.js";
import { clearPeerSessionContext, setPeerSessionContext } from "./peer-drain.js";

let workDir: string;
let stateRoot: string;
let peerRoot: string;
let client: Client;
let closeClient: () => Promise<void>;
const children: ChildProcess[] = [];

async function startPeer(sessionId: string, name: string): Promise<{ pid: number; socket: string; ref: string }> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore", detached: false, windowsHide: true,
  });
  children.push(child);
  const pid = child.pid!;
  const socket = `\\\\.\\pipe\\xc-v0107-n5-${pid}`;
  const ref = sessionId.slice(-8);
  await writePeerRecord(peerRoot, {
    pid, sessionId, messagingSocketPath: socket, pidDomain: localPidDomain(),
    peerProtocol: 1, peerFeatures: [], kind: "interactive", name, formerNames: [],
    cwd: workDir, startedAt: Date.now(), lastSeen: Date.now(),
  });
  return { pid, socket, ref };
}

function payload(result: ToolResult): Record<string, unknown> {
  return payloadOf(result) as Record<string, unknown>;
}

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
  identityStore.bind("__stdio__", identityStore.get("conn-a")!);
  setPeerSessionContext({ sessionId: "sess_a", name: "a", pid: process.pid, root: peerRoot });
  await writePeerRecord(peerRoot, {
    pid: process.pid, sessionId: "sess_a", messagingSocketPath: `\\\\.\\pipe\\xc-v0107-n5-self-${process.pid}`,
    pidDomain: localPidDomain(), peerProtocol: 1, peerFeatures: [], kind: "interactive",
    name: "a", formerNames: [], cwd: workDir, startedAt: now, lastSeen: now,
  });
}

function deps() {
  return { stateRoot, workspace: workDir, env: { XC_MESSAGING_DIR: peerRoot } };
}

function task(id: string, attemptId: string | null): Task {
  const now = Date.now();
  return {
    id, title: id, prompt: "source", dependsOn: [],
    status: attemptId === null ? "pending" : "in_progress", assignee: "a",
    attempt: attemptId === null ? 0 : 1, attemptId, createdBy: "a", createdAt: now, updatedAt: now,
    result: null, error: null, evidence: [], history: [],
  };
}

beforeEach(async () => {
  clearPeerSessionContext();
  workDir = mkdtempSync(join(tmpdir(), "xc-v0107-n5-"));
  stateRoot = join(workDir, ".crosschat");
  peerRoot = mkdtempSync(join(tmpdir(), "xc-v0107-n5-peers-"));
  const connection = await connectToolClient({ stateRoot, workspace: workDir, env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false" } });
  client = connection.client;
  closeClient = connection.close;
});

afterEach(async () => {
  await closeClient();
  identityStore.unbind("__stdio__");
  clearPeerSessionContext();
  for (const child of children.splice(0)) {
    child.kill();
    await waitChildExit(child);
  }
  rmSync(workDir, { recursive: true, force: true });
  rmSync(peerRoot, { recursive: true, force: true });
});

describe("v0.10.7 N5：relay 可复制消歧与来源 attempt 自动补", () => {
  it("双轴同名：message 含两个可复制候选，照抄队内与 peer 候选重发均成功", async () => {
    await seedTeam();
    const peer = await startPeer("sess-dual-peer", "b");
    await writePeerKeyFile(peerRoot, peer.pid, peer.socket, { peerToken: "a".repeat(32), pidDomain: localPidDomain() });
    const relay = createTeamRelayCore(deps());
    const result = await callTool(client, "xc_relay", { to: "b", msg: "dual" });
    expect(payload(result)["error"]).toBe("ambiguous_target");
    const message = String(payload(result)["message"]);
    expect(message).toContain('"b[team]"');
    expect(message).toContain('"b[peer]"');
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);

    const teamCopy = message.match(/"b\[team\]"/)![0].slice(1, -1);
    const teamResult = await callTool(client, "xc_relay", { to: teamCopy, msg: "team-copy" });
    expect(teamResult.isError).toBeFalsy();
    expect(payload(teamResult)["delivered"]).toBe("mailbox");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);

    const peerCopy = message.match(/"b\[peer\]"/)![0].slice(1, -1);
    const peerResult = await callTool(client, "xc_relay", { to: peerCopy, msg: "peer-copy" });
    expect(peerResult.isError).toBeFalsy();
    expect(payload(peerResult)["receipt"]).toBe("delivered");
    expect(existsSync(peerInboxFile(peerRoot, "sess-dual-peer"))).toBe(true);
  }, 20_000);

  it("peer 轴同名：逐候选给出名字 [ref]，照抄第一个候选重发成功", async () => {
    await seedTeam();
    const first = await startPeer("sess-dup-one", "dup");
    const second = await startPeer("sess-dup-two", "dup");
    await writePeerKeyFile(peerRoot, first.pid, first.socket, { peerToken: "b".repeat(32), pidDomain: localPidDomain() });
    await writePeerKeyFile(peerRoot, second.pid, second.socket, { peerToken: "c".repeat(32), pidDomain: localPidDomain() });
    const result = await callTool(client, "xc_relay", { to: "dup[peer]", msg: "peer-dup" });
    expect(payload(result)["error"]).toBe("ambiguous_target");
    const message = String(payload(result)["message"]);
    const candidates = payload(result)["candidates"] as Array<{ name: string; ref: string }>;
    expect(candidates).toHaveLength(2);
    const expected = candidates.map((c) => `"${c.name} [${c.ref}]"`);
    for (const literal of expected) expect(message).toContain(literal);
    const copy = message.match(/"dup \[[^"\]]+\]"/)![0].slice(1, -1);
    const resent = await callTool(client, "xc_relay", { to: copy, msg: "peer-copy" });
    expect(resent.isError).toBeFalsy();
    expect(payload(resent)["receipt"]).toBe("delivered");
    const firstDelivered = existsSync(peerInboxFile(peerRoot, "sess-dup-one"));
    const secondDelivered = existsSync(peerInboxFile(peerRoot, "sess-dup-two"));
    expect([firstDelivered, secondDelivered].filter(Boolean)).toHaveLength(1);
  }, 20_000);

  it("只给 sourceTaskId 且本人已认领：自动补板上 attempt，消息 extras 记实际生效值", async () => {
    await seedTeam();
    const team = (await readTeam(stateRoot, "default"))!;
    team.tasks.push(task("source-claimed", "attempt-a-1"));
    await writeTeam(stateRoot, team);
    const result = await callTool(client, "xc_relay", { to: "b", msg: "auto-attempt", sourceTaskId: "source-claimed" });
    expect(result.isError).toBeFalsy();
    expect(payload(result)["delivered"]).toBe("mailbox");
    const box = await readMailbox(stateRoot, "default", "b");
    expect(box).toHaveLength(1);
    expect(box[0]).toMatchObject({ sourceTaskId: "source-claimed", sourceAttemptId: "attempt-a-1", sourceTaskStatus: "in_progress" });
  });

  it("真实 pending 派单 assignee=null 且 attemptId=null：返回 source_attempt_unavailable，零消息写入", async () => {
    await seedTeam();
    const team = (await readTeam(stateRoot, "default"))!;
    team.tasks.push({ ...task("source-real-pending", null), assignee: null });
    await writeTeam(stateRoot, team);
    const result = await callTool(client, "xc_relay", { to: "b", msg: "real-pending", sourceTaskId: "source-real-pending" });
    expect(result.isError).toBe(true);
    expect(payload(result)["error"]).toBe("source_attempt_unavailable");
    expect(String(payload(result)["message"])).toContain("xc_claim");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
  });

  it("sourceTaskId 属于外国 assignee：拒绝且零消息写入", async () => {
    await seedTeam();
    const team = (await readTeam(stateRoot, "default"))!;
    team.tasks.push({ ...task("source-foreign", "attempt-b-1"), assignee: "b" });
    await writeTeam(stateRoot, team);
    const result = await callTool(client, "xc_relay", { to: "b", msg: "foreign", sourceTaskId: "source-foreign" });
    expect(result.isError).toBe(true);
    expect(payload(result)["error"]).toBe("stale_source_attempt");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
  });

  it("sourceTaskId 配显式旧 attempt：拒绝且零消息写入", async () => {
    await seedTeam();
    const team = (await readTeam(stateRoot, "default"))!;
    team.tasks.push(task("source-claimed", "attempt-a-2"));
    await writeTeam(stateRoot, team);
    const result = await callTool(client, "xc_relay", {
      to: "b", msg: "old-attempt", sourceTaskId: "source-claimed", sourceAttemptId: "attempt-a-1",
    });
    expect(result.isError).toBe(true);
    expect(payload(result)["error"]).toBe("stale_source_attempt");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
  });

  it("sourceTaskId 指向未认领任务：结构化错误含先 xc_claim 指引，零消息写入", async () => {
    await seedTeam();
    const team = (await readTeam(stateRoot, "default"))!;
    team.tasks.push(task("source-pending", null));
    await writeTeam(stateRoot, team);
    const result = await callTool(client, "xc_relay", { to: "b", msg: "no-attempt", sourceTaskId: "source-pending" });
    expect(result.isError).toBe(true);
    expect(payload(result)["error"]).toBe("source_attempt_unavailable");
    expect(String(payload(result)["message"])).toContain("xc_claim");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
  });
});
