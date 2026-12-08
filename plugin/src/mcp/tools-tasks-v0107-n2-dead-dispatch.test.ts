/**
 * v0.10.7（N2 / R13）：派单前拒绝已判死成员。
 *
 * ready 成员的会话记录自述 dead 且 livenessTs 可信时，在团队锁内、建单与写邮箱前
 * 显式拒绝并落 dispatch-refused 审计；读盘失败或未来时刻继续 fail-open。临时
 * stateRoot 隔离真实协作状态，attemptWake 只做 spy，不启动任何宿主子进程。
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { attemptWakeMock } = vi.hoisted(() => ({ attemptWakeMock: vi.fn() }));
vi.mock("../engine/wake.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../engine/wake.js")>();
  return { ...original, attemptWake: (...args: unknown[]) => attemptWakeMock(...args) };
});

import { payloadOf, type ToolResult } from "./protocol.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { connectToolClient, callTool } from "../test-setup/mcp-client.js";
import { createToolCore, type ToolCore } from "./core.js";
import { identityStore } from "./identity.js";
import { readMailbox } from "../core/mailbox.js";
import { engineLogFile } from "../core/paths.js";
import { writeSession } from "../core/registry.js";
import { readTeam } from "../core/teamstate.js";

const TICKET = {
  title: "dead 目标派单拒绝票",
  prompt: "已判死成员不得再收到新任务",
  acceptance: "member_dead，零新任务、零邮箱、零唤醒、恰一条拒绝审计",
} as const;

let workDir: string;
let stateRoot: string;
let core: ToolCore;
let client: Client;
let closeClient: () => Promise<void>;

beforeEach(async () => {
  attemptWakeMock.mockReset();
  attemptWakeMock.mockResolvedValue({ delivered: "wake", startConfirmed: true });
  workDir = await mkdtemp(join(tmpdir(), "xc-v0107-n2-dead-"));
  stateRoot = join(workDir, ".crosschat");
  core = createToolCore({
    stateRoot,
    workspace: workDir,
    env: { XC_MESSAGING_DIR: join(workDir, "peers-root") },
  });
  await register("conn-a", "a", "sess-a");
  await register("conn-b", "b", "sess-b");
  const connection = await connectToolClient({ stateRoot, workspace: workDir, env: { XC_MESSAGING_DIR: join(workDir, "peers-root"), XC_WAKE_ENABLED: "false" } });
  client = connection.client;
  closeClient = connection.close;
  const bound = identityStore.get("conn-a")!;
  identityStore.bind("__stdio__", bound);
});

afterEach(async () => {
  await closeClient();
  identityStore.unbind("__stdio__");
  await rm(workDir, { recursive: true, force: true });
});

async function register(conn: string, name: string, sid: string): Promise<void> {
  await writeSession(stateRoot, { sessionId: sid, cwd: workDir, startedAt: Date.now(), lastSeen: Date.now() });
  await core.xc_register({ name, sessionId: sid }, conn);
}

async function markDead(livenessTs: number | null = Date.now() - 5_000): Promise<void> {
  await writeSession(stateRoot, {
    sessionId: "sess-b", cwd: workDir, startedAt: Date.now() - 60_000, lastSeen: Date.now() - 60_000,
    liveness: "dead", ...(livenessTs !== null ? { livenessTs } : {}),
  });
}

async function engineEvents(): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await readFile(engineLogFile(stateRoot), "utf8");
    return raw.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function taskCount(): Promise<number> {
  return (await readTeam(stateRoot, "default"))?.tasks.length ?? 0;
}

function textOf(res: ToolResult): string {
  const first = res.content[0];
  return first !== undefined && "text" in first ? first.text : "";
}

describe("v0.10.7 N2：dead 成员派单前置拒绝", () => {
  it("可信 dead 记录派单 → member_dead + 零新任务 + 零邮箱 + 零唤醒 + 恰一条拒绝审计", async () => {
    await markDead();
    const res = await callTool(client, "xc_dispatch", { to: "b", ...TICKET });
    expect(res.isError).toBe(true);
    const payload = payloadOf(res);
    expect(payload["error"]).toBe("member_dead");
    expect(payload["assignee"]).toBe("b");
    expect(payload["livenessAgeMin"]).toEqual(expect.any(Number));
    expect(Number(payload["livenessAgeMin"])).toBeGreaterThanOrEqual(0);
    expect(String(payload["message"])).toContain("xc_overview");
    expect(String(payload["message"])).toContain("member-add");
    expect(String(payload["message"])).toContain("re-dispatch");
    expect(await taskCount()).toBe(0);
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(0);
    expect(attemptWakeMock).not.toHaveBeenCalled();
    const events = await engineEvents();
    const refused = events.filter((e) => e["event"] === "dispatch-refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ reason: "member_dead", to: "b" });
    expect(events.filter((e) => String(e["event"]).startsWith("wake"))).toHaveLength(0);
  });

  it("dead 成员名下已有同票 active 任务 → 仍先拒 member_dead，不新增任务或邮箱", async () => {
    const first = await callTool(client, "xc_dispatch", { to: "b", ...TICKET });
    expect(first.isError).toBeFalsy();
    expect(await taskCount()).toBe(1);
    attemptWakeMock.mockClear();
    await markDead();

    const res = await callTool(client, "xc_dispatch", { to: "b", ...TICKET });
    expect(res.isError).toBe(true);
    expect(payloadOf(res)["error"]).toBe("member_dead");
    expect(await taskCount()).toBe(1);
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
    expect(attemptWakeMock).not.toHaveBeenCalled();
    const refused = (await engineEvents()).filter((e) => e["event"] === "dispatch-refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]!["reason"]).toBe("member_dead");
  });

  it("【恒绿】idle 成员派单行为不变：原样建单、唤醒与文本，零拒绝审计", async () => {
    const res = await callTool(client, "xc_dispatch", { to: "b", ...TICKET });
    expect(res.isError).toBeFalsy();
    const taskId = payloadOf(res)["taskId"];
    expect(typeof taskId).toBe("string");
    expect(attemptWakeMock).toHaveBeenCalledTimes(1);
    expect(await taskCount()).toBe(1);
    expect(await readMailbox(stateRoot, "default", "b")).toHaveLength(1);
    expect(textOf(res)).toBe(`Task ${taskId} dispatched to b via wake.`);
    expect((await engineEvents()).filter((e) => e["event"] === "dispatch-refused")).toHaveLength(0);
  });

  it("【恒绿】会话记录读失败 → fail-open，照旧派单与唤醒", async () => {
    await rm(join(stateRoot, "registry", "sessions"), { recursive: true, force: true });
    await writeFile(join(stateRoot, "registry", "sessions"), "not-a-directory");
    const res = await callTool(client, "xc_dispatch", { to: "b", ...TICKET });
    expect(res.isError).toBeFalsy();
    expect(payloadOf(res)["delivered"]).toBe("wake");
    expect(attemptWakeMock).toHaveBeenCalledTimes(1);
    expect(await taskCount()).toBe(1);
    expect((await engineEvents()).filter((e) => e["event"] === "dispatch-refused")).toHaveLength(0);
  });

  it("【恒绿】dead 但 livenessTs 为未来值或缺失 → 不可信，不拒", async () => {
    await markDead(Date.now() + 10 * 60_000);
    const future = await callTool(client, "xc_dispatch", { to: "b", ...TICKET });
    expect(future.isError).toBeFalsy();
    expect(payloadOf(future)["delivered"]).toBe("wake");
    expect(await taskCount()).toBe(1);

    await markDead(null);
    const missing = await callTool(client, "xc_dispatch", { to: "b", title: "另一张票", prompt: "缺失时刻不拒" });
    expect(missing.isError).toBeFalsy();
    expect(payloadOf(missing)["delivered"]).toBe("wake");
    expect(attemptWakeMock).toHaveBeenCalledTimes(2);
    expect(await taskCount()).toBe(2);
    expect((await engineEvents()).filter((e) => e["event"] === "dispatch-refused")).toHaveLength(0);
  });
});
