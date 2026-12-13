/** v0.10.8-01：delivery=mailbox 的真实 MCP 入口、对抗与看门狗补醒。 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import { readMailbox } from "../core/mailbox.js";
import { engineLogFile, witnessFile } from "../core/paths.js";
import { writeSession, writeSessionWitness } from "../core/registry.js";
import { localPidDomain } from "../core/peerdir.js";
import { writePeerRecord } from "../core/peerregistry.js";
import { sweepMembersOnce, type WatchdogDeps } from "../engine/watchdog.js";
import * as wake from "../engine/wake.js";

let root: string;
let stateRoot: string;
let peerRoot: string;
let client: Client;
let closeClient: () => Promise<void>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "xc-v0108-delivery-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = mkdtempSync(join(tmpdir(), "xc-v0108-delivery-peers-"));
  const now = Date.now();
  const team = newTeamState({ teamId: "default", founderKey: "a", now });
  team.members.push(
    { key: "a", sessionId: "sess_a", role: "peer", joinedAt: now, lastSeen: now },
    { key: "b", sessionId: "sess_b", role: "worker", joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  identityStore.bind("__stdio__", {
    sessionKey: "xc:default:a", teamId: "default", name: "a", agentKey: "a",
    sessionId: "sess_a", role: "peer", boundAt: now,
  });
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off" },
  });
  client = connection.client;
  closeClient = connection.close;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeClient();
  identityStore.unbind("__stdio__");
  rmSync(root, { recursive: true, force: true });
  rmSync(peerRoot, { recursive: true, force: true });
});

function asLead(): void {
  identityStore.unbind("__stdio__");
  identityStore.bind("__stdio__", { sessionKey: "xc:default:a", teamId: "default", name: "a", agentKey: "a", sessionId: "sess_a", role: "peer", boundAt: Date.now() });
}

function events(): Array<Record<string, unknown>> {
  if (!existsSync(engineLogFile(stateRoot))) return [];
  return readFileSync(engineLogFile(stateRoot), "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function deps(): WatchdogDeps {
  return {
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: "true", XC_MEM_WAKE_GATE: "off" },
    spawn: vi.fn((opts: { logFile: string }) => ({ pid: 4242, logFile: opts.logFile })),
  };
}

describe("v0.10.8-01：xc_dispatch 投递方式", () => {
  it("mailbox：真实入口落箱、零 attemptWake、回执与 dispatch 审计带 delivery", async () => {
    const attempt = vi.spyOn(wake, "attemptWake");
    const result = await callTool(client, "xc_dispatch", { to: "b", title: "mailbox 派单", prompt: "work", delivery: "mailbox" });
    expect(result.isError).toBeFalsy();
    expect(toolPayload(result)).toMatchObject({ delivered: "mailbox", delivery: "mailbox", status: "pending" });
    expect(attempt).not.toHaveBeenCalled();
    const box = await readMailbox(stateRoot, "default", "b");
    expect(box).toHaveLength(1);
    expect(box[0]!.readAt).toBeUndefined();
    expect(box[0]!.content).toContain("work");
    const dispatch = events().filter((event) => event["event"] === "dispatch");
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]).toMatchObject({ delivered: "mailbox", delivery: "mailbox" });
    expect(events().filter((event) => event["event"] === "wake-skipped")).toHaveLength(0);
  });

  it("默认与 auto：回执均不带 delivery，默认投递审计形状不变", async () => {
    const first = await callTool(client, "xc_dispatch", { to: "b", title: "first", prompt: "one" });
    const second = await callTool(client, "xc_dispatch", { to: "b", title: "second", prompt: "two", delivery: "auto" });
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(toolPayload(first)["delivered"]).toBe("mailbox");
    expect(toolPayload(second)["delivered"]).toBe("mailbox");
    expect(toolPayload(first)["delivery"]).toBeUndefined();
    expect(toolPayload(second)["delivery"]).toBeUndefined();
    expect(events().filter((event) => event["event"] === "wake-skipped")).toHaveLength(1);
    expect(events().filter((event) => event["event"] === "dispatch")).toHaveLength(2);
    expect(events().filter((event) => event["event"] === "dispatch").every((event) => event["delivery"] === undefined)).toBe(true);
  });

  it("非法 delivery：schema 拒绝且零写入", async () => {
    const result = await callTool(client, "xc_dispatch", { to: "b", title: "bad", prompt: "x", delivery: "kick" });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Invalid option") });
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(0);
    expect(events()).toEqual([]);
  });

  it("与 N1 冷却叠加：mailbox 零新增唤醒审计、无冷却回执", async () => {
    const first = await callTool(client, "xc_dispatch", { to: "b", title: "auto", prompt: "one" });
    expect(first.isError).toBeFalsy();
    const attempt = vi.spyOn(wake, "attemptWake");
    const second = await callTool(client, "xc_dispatch", { to: "b", title: "mailbox", prompt: "two", delivery: "mailbox" });
    expect(second.isError).toBeFalsy();
    expect(toolPayload(second)["wakeSuppressedCooldownMs"]).toBeUndefined();
    expect(attempt).not.toHaveBeenCalled();
    expect(events().filter((event) => event["event"] === "wake-skipped")).toHaveLength(1);
  });

  it("收方正忙：mailbox 不发起唤醒，但回执照常带 busy 延后说明", async () => {
    const now = Date.now();
    await writeSession(stateRoot, {
      sessionId: "sess_b", cwd: root, startedAt: now - 60_000, lastSeen: now - 10_000,
      pid: process.pid, liveness: "running", livenessTs: now - 10_000, lastEventTs: now - 10_000,
    });
    const attempt = vi.spyOn(wake, "attemptWake");
    const result = await callTool(client, "xc_dispatch", { to: "b", title: "busy", prompt: "wait", delivery: "mailbox" });
    expect(result.isError).toBeFalsy();
    expect(toolPayload(result)).toMatchObject({ delivered: "mailbox", delivery: "mailbox" });
    expect(toolPayload(result)["deferred"]).toEqual({ reason: "busy", openTaskIds: [] });
    expect(attempt).not.toHaveBeenCalled();
    expect(events().filter((event) => event["event"] === "dispatch-deferred-busy")).toEqual([
      expect.objectContaining({
        teamId: "default", to: "b", taskId: toolPayload(result)["taskId"],
        openTaskIds: [], sessionRunning: true,
      }),
    ]);
  });

  it("dispatch schema 剥离 urgent/steer/interrupt：mailbox 正常落单，不触发 relay 互斥拒绝", async () => {
    const result = await callTool(client, "xc_dispatch", { to: "b", title: "schema strip", prompt: "work", delivery: "mailbox", urgent: true, steer: true, interrupt: true });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(toolPayload(result)).toMatchObject({ delivery: "mailbox", delivered: "mailbox" });
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(1);
    const schema = (await client.listTools()).tools.find((tool) => tool.name === "xc_dispatch")!.inputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).not.toEqual(expect.arrayContaining(["urgent", "steer", "interrupt"]));
  });

  it("仅有开放任务但会话 idle：忙回执仍带 wakeDeferred", async () => {
    const existing = await callTool(client, "xc_dispatch", { to: "b", title: "existing", prompt: "one" });
    const taskId = toolPayload(existing)["taskId"] as string;
    identityStore.unbind("__stdio__");
    identityStore.bind("__stdio__", { sessionKey: "xc:default:b", teamId: "default", name: "b", agentKey: "b", sessionId: "sess_b", role: "worker", boundAt: Date.now() });
    expect((await callTool(client, "xc_claim", { taskId })).isError).toBeFalsy();
    await writeSession(stateRoot, { sessionId: "sess_b", cwd: root, startedAt: Date.now() - 60_000, lastSeen: Date.now(), liveness: "idle", livenessTs: Date.now() });
    asLead();
    const result = await callTool(client, "xc_dispatch", { to: "b", title: "second", prompt: "two", delivery: "mailbox" });
    expect(toolPayload(result)).toMatchObject({ deferred: { reason: "busy", openTaskIds: [taskId] }, wakeDeferred: "recipient-turn-running" });
  });

  it("看门狗补醒照常，且不产生 delivery-lease-expired", async () => {
    const result = await callTool(client, "xc_dispatch", { to: "b", title: "resume", prompt: "later", delivery: "mailbox" });
    expect(result.isError).toBeFalsy();
    const now = Date.now();
    await writeSession(stateRoot, {
      sessionId: "sess_b", cwd: root, startedAt: now - 3_600_000, lastSeen: now - 60_000,
      pid: process.pid, liveness: "idle", livenessTs: now - 60_000, lastEventTs: now - 60_000,
    });
    await writeSessionWitness(stateRoot, "sess_b", "idle", now - 60_000);
    await writePeerRecord(peerRoot, {
      pid: process.pid, sessionId: "sess_a", messagingSocketPath: `\\\\.\\pipe\\xc-v0108-delivery-${process.pid}`,
      pidDomain: localPidDomain(), peerProtocol: 1, peerFeatures: [], kind: "interactive",
      formerNames: [], cwd: root, startedAt: now, lastSeen: now,
    });
    const watchdog = deps();
    const summary = await sweepMembersOnce(watchdog);
    expect(summary.dispatchResumed.filter((entry) => entry.key === "b")).toHaveLength(1);
    expect(watchdog.spawn).toHaveBeenCalledTimes(1);
    expect(events().filter((event) => event["event"] === "dispatch-resume" && event["to"] === "b")).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60_000);
    await sweepMembersOnce(watchdog);
    expect(events().filter((event) => event["event"] === "delivery-lease-expired")).toHaveLength(0);
  }, 20_000);
});

describe("v0.10.8-01：xc_relay 投递方式", () => {
  it("mailbox：真实入口落箱、零 attemptWake、回执与 message 审计带 delivery", async () => {
    const attempt = vi.spyOn(wake, "attemptWake");
    const result = await callTool(client, "xc_relay", { to: "b", msg: "plain relay", delivery: "mailbox" });
    expect(result.isError).toBeFalsy();
    expect(toolPayload(result)).toMatchObject({ delivered: "mailbox", delivery: "mailbox" });
    expect(attempt).not.toHaveBeenCalled();
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
    expect(events().filter((event) => event["event"] === "message")).toHaveLength(1);
    expect(events().find((event) => event["event"] === "message")).toMatchObject({ delivered: "mailbox", delivery: "mailbox" });
  });

  it("默认与 auto 回执不带 delivery，自动投递审计形状不变", async () => {
    const first = await callTool(client, "xc_relay", { to: "b", msg: "default" });
    const second = await callTool(client, "xc_relay", { to: "b", msg: "auto", delivery: "auto" });
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(toolPayload(first)["delivery"]).toBeUndefined();
    expect(toolPayload(second)["delivery"]).toBeUndefined();
    expect(events().filter((event) => event["event"] === "message")).toHaveLength(2);
    expect(events().filter((event) => event["event"] === "message").every((event) => event["delivery"] === undefined)).toBe(true);
  });

  it.each([{ urgent: true }, { steer: true }, { interrupt: true }, { urgent: true, steer: true }])("mailbox 与 %o 冲突：整单拒绝、零写入", async (flags) => {
    const result = await callTool(client, "xc_relay", { to: "b", msg: "conflict", delivery: "mailbox", ...flags });
    expect(result.isError).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: "delivery_exclusive_params" });
    expect(String(toolPayload(result)["message"])).toContain("delivery");
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
    expect((await readTeam(stateRoot, "default"))!.tasks).toHaveLength(0);
    expect(events()).toEqual([]);
  });

  it("非法 delivery：schema 拒绝且零写入", async () => {
    const result = await callTool(client, "xc_relay", { to: "b", msg: "bad", delivery: "visible" });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Invalid option") });
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
    expect(events()).toEqual([]);
  });

  it("mailbox 与 N1 冷却叠加：零新增 wake-skipped", async () => {
    expect((await callTool(client, "xc_relay", { to: "b", msg: "auto" })).isError).toBeFalsy();
    const attempt = vi.spyOn(wake, "attemptWake");
    expect((await callTool(client, "xc_relay", { to: "b", msg: "mailbox", delivery: "mailbox" })).isError).toBeFalsy();
    expect(attempt).not.toHaveBeenCalled();
    expect(events().filter((event) => event["event"] === "wake-skipped")).toHaveLength(1);
  });

  it("tools/list 恰 10 个工具，两工具均暴露可选 delivery 枚举", async () => {
    const listed = await client.listTools();
    // 此辅助注册器只挂 9 个家族工具；第 10 个 xc_commands 由 server.ts 额外注册，全量契约测试覆盖。
    expect(listed.tools).toHaveLength(9);
    for (const name of ["xc_dispatch", "xc_relay"]) {
      const schema = listed.tools.find((tool) => tool.name === name)!.inputSchema as {
        properties: Record<string, { enum?: string[] }>; required?: string[];
      };
      expect(schema.properties["delivery"]!.enum).toEqual(["auto", "mailbox"]);
      expect(schema.required ?? []).not.toContain("delivery");
    }
    expect(existsSync(witnessFile(stateRoot, "sess_b"))).toBe(false);
  });
});
