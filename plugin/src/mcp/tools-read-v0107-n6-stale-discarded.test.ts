/**
 * v0.10.7（N6 / P4 一角）：xc_read 的 staleDiscarded 只在「本次新丢弃」时披露。
 *
 * 旧行为：readCurrentMailboxLocked 的 diagnostics.discarded 数的是 staleIds 总量，
 * 而已打 discardedAt 的历史行每次读取都被重新计入（丢弃行永不从 JSONL 删除），
 * 于是每次收件都复读同一个非零数。新口径：只数本次才打标的行——同一邮箱连读
 * 两次，第一次 N、第二次 0（文本段与 payload 键都缺席）；出现新丢弃时下一次
 * 读重新计数（恒绿守护，防「只在变化时显示」做过头）。
 *
 * 陈旧件配方：taskId 指向任务板不存在的任务（isCurrentMail 判陈旧，就地打标）。
 * 全部驱动真邮箱文件、真团队状态。
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { identityStore, type BoundIdentity } from "./identity.js";
import { payloadOf, type ToolResult } from "./protocol.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { connectToolClient, callTool } from "../test-setup/mcp-client.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import { appendMailbox, createMessage, readMailbox } from "../core/mailbox.js";
import type { ToolDeps } from "./core.js";
import type { TeamMember } from "../core/types.js";

let workDir: string;
let stateRoot: string;
let deps: ToolDeps;
let client: Client;
let closeClient: () => Promise<void>;

function member(key: string, sid: string): TeamMember {
  return { key, sessionId: sid, role: "worker", joinedAt: 1, lastSeen: 1 };
}

function bind(name: string, conn: string, sid: string): void {
  const identity: BoundIdentity = {
    sessionKey: `${sid}:${name}`,
    teamId: "default",
    name,
    agentKey: name,
    sessionId: sid,
    role: "peer",
    boundAt: Date.now(),
  };
  identityStore.bind(conn, identity);
}

async function inbox(conn = "conn-bob"): Promise<{ payload: Record<string, unknown>; text: string }> {
  const res: ToolResult = await callTool(client, "xc_read", { scope: "inbox" });
  expect(res.isError).toBeFalsy();
  return {
    payload: payloadOf(res) as Record<string, unknown>,
    text: (res.content ?? []).map((c) => (c as { text?: string }).text ?? "").join("\n"),
  };
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "xc-v0107-n6-stale-"));
  stateRoot = join(workDir, ".crosschat");
  deps = { stateRoot, workspace: workDir, env: {} };
  await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
  const team = newTeamState({
    teamId: "default",
    founderKey: "alice",
    now: 1,
    founder: member("alice", "sess-alice"),
  });
  team.members.push(member("bob", "sess-bob"));
  await writeTeam(stateRoot, team);
  bind("alice", "conn-alice", "sess-alice");
  bind("bob", "conn-bob", "sess-bob");
  const connection = await connectToolClient(deps);
  client = connection.client;
  closeClient = connection.close;
  identityStore.bind("__stdio__", identityStore.get("conn-bob")!);
});

afterEach(async () => {
  await closeClient();
  identityStore.unbind("__stdio__");
  for (const conn of ["conn-alice", "conn-bob"]) identityStore.unbind(conn);
  await rm(workDir, { recursive: true, force: true });
});

describe("v0.10.7 N6：staleDiscarded 按本次新丢弃计数、不变不显示", () => {
  it("同一邮箱连读两次：第一次 2 条新丢弃（文本+payload），第二次归零（文本段与 payload 键都缺席）", async () => {
    await appendMailbox(stateRoot, "default", "bob", createMessage("alice", "bob", "在途普通消息"));
    await appendMailbox(stateRoot, "default", "bob", createMessage("alice", "bob", "旧分派1", { taskId: "t-gone-1" }));
    await appendMailbox(stateRoot, "default", "bob", createMessage("alice", "bob", "旧分派2", { taskId: "t-gone-2" }));

    const first = await inbox();
    // 防空转：在途消息确实被消费（被测路径走到了），且丢弃计数恰为 2。
    expect((first.payload["messages"] as unknown[]).map((m) => (m as { content?: string }).content))
      .toContain("在途普通消息");
    expect(first.payload["staleDiscarded"]).toBe(2);
    expect(first.text).toContain("2 stale discarded");

    const second = await inbox();
    // 第二次：无新丢弃——文本段缺席、payload 键缺席（不再是复读同一个非零数）。
    expect(second.payload["staleDiscarded"]).toBeUndefined();
    expect(second.text).not.toContain("stale discarded");
    // 防空转：磁盘上两条已打标行仍在（真源不删），只是不再计入。
    const stamped = (await readMailbox(stateRoot, "default", "bob"))
      .filter((m) => m.discardedAt !== undefined);
    expect(stamped.map((m) => m.content)).toEqual(["旧分派1", "旧分派2"]);
  });

  it("【恒绿】出现新丢弃时下一次读重新计数（「只在变化时显示」不做过头）", async () => {
    await appendMailbox(stateRoot, "default", "bob", createMessage("alice", "bob", "首批", { taskId: "t-gone-1" }));
    const first = await inbox();
    expect(first.payload["staleDiscarded"]).toBe(1);
    expect(first.text).toContain("1 stale discarded");

    await appendMailbox(stateRoot, "default", "bob", createMessage("alice", "bob", "新到陈旧件", { taskId: "t-gone-3" }));
    const second = await inbox();
    expect(second.payload["staleDiscarded"]).toBe(1);
    expect(second.text).toContain("1 stale discarded");
  });
});
