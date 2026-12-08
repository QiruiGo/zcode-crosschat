/**
 * v0.10.7（N4 / P5）：status 视图折叠已判死成员。
 *
 * 判死成员批量残留花名册时，status 的 checkpoint/unread/context 行逐名罗列死成员
 * 条目（payload 还带全员 byMember/checkpoints/unread/context 块）——与决策无关的
 * 死成员事实每轮重复。新口径：文本三行剔除 dead 键、在 headless 汇总行之后追加
 * 一行 `dead: N 个成员已判死（…[；名下未读 M 待回池]）`；dead 为 0 时该行不出现；
 * payload 一律不动（成员明细仍可在 team 视图与 status payload 看到）。
 *
 * 临时 stateRoot 端到端；peer 根指向临时目录（XC_MESSAGING_DIR），不碰全局注册表。
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { payloadOf, type ToolResult } from "./protocol.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { connectToolClient, callTool } from "../test-setup/mcp-client.js";
import { writeSession } from "../core/registry.js";
import { appendMailbox, createMessage } from "../core/mailbox.js";
import { newTeamState, writeTeam } from "../core/teamstate.js";
import type { TeamMember } from "../core/types.js";
import type { ToolDeps } from "./core.js";

const GREEN_ENV = {
  XC_MEM_WARN_WATERMARK: "0.0000001",
  XC_MEM_SESSION_LIMIT_BYTES: "999999999999",
  XC_TURN_ESTIMATE_BYTES: "1",
};

let workDir: string;
let stateRoot: string;
let deps: ToolDeps;
let client: Client;
let closeClient: () => Promise<void>;

function member(key: string): TeamMember {
  return { key, sessionId: `sess-${key}`, role: "worker", joinedAt: 1, lastSeen: 1, state: "ready" };
}

async function status(): Promise<{ text: string; payload: Record<string, unknown> }> {
  const res: ToolResult = await callTool(client, "xc_overview", { view: "status" });
  expect(res.isError).toBeFalsy();
  return {
    text: (res.content[0] as { text?: string }).text ?? "",
    payload: payloadOf(res) as Record<string, unknown>,
  };
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "xc-v0107-n4-dead-"));
  stateRoot = join(workDir, ".crosschat");
  const peerRoot = join(workDir, "peer-root");
  await mkdir(join(peerRoot, "sessions"), { recursive: true });
  deps = { stateRoot, workspace: workDir, env: { ...GREEN_ENV, XC_MESSAGING_DIR: peerRoot } };
  const connection = await connectToolClient(deps);
  client = connection.client;
  closeClient = connection.close;
  await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
});

afterEach(async () => {
  await closeClient();
  await rm(workDir, { recursive: true, force: true });
});

describe("v0.10.7 N4：status 折叠 dead 成员（checkpoint/unread/context 三行 + 一行汇总）", () => {
  it("2 活 + 3 dead：三行不含 dead 键、恰一行汇总、unread 行仍含活成员条目；payload 原样", async () => {
    const team = newTeamState({ teamId: "default", founderKey: "lead", founder: member("lead"), now: 1 });
    team.members.push(member("alice"), member("bob"), member("carol"), member("dan"));
    await writeTeam(stateRoot, team);
    const baseline = await status();
    // 判死判据 = 会话记录自述 dead（liveness.ts memberLivenessView：自述 dead ∧ 无活证据）。
    for (const key of ["bob", "carol", "dan"]) {
      await writeSession(stateRoot, {
        sessionId: `sess-${key}`, cwd: workDir, startedAt: 1, lastSeen: 1,
        liveness: "dead", livenessTs: Date.now() - 5_000,
      });
    }

    const { text, payload } = await status();
    const lines = text.split("\n");
    const checkpointLine = lines.find((l) => l.startsWith("checkpoint:"))!;
    const unreadLine = lines.find((l) => l.startsWith("unread:"))!;
    // 三行剔除 dead 键（防空转：活成员条目仍在——被测路径走到了，不是整行消失）。
    expect(checkpointLine).toContain("lead=");
    expect(checkpointLine).toContain("alice=");
    for (const dead of ["bob", "carol", "dan"]) expect(checkpointLine).not.toContain(`${dead}=`);
    expect(unreadLine).toContain("lead=0");
    expect(unreadLine).toContain("alice=0");
    for (const dead of ["bob", "carol", "dan"]) expect(unreadLine).not.toContain(`${dead}=`);
    // 恰一行汇总（出现且仅出现一次）。
    const deadLines = lines.filter((l) => l.startsWith("dead:"));
    expect(deadLines).toHaveLength(1);
    expect(deadLines[0]).toBe("dead: 3 个成员已判死（bob、carol、dan）——明细 xc_overview({view:\"team\"})");
    // payload 不动：byMember 仍全员在（dead 三态如实）。
    const liveness = payload["liveness"] as { dead?: number; byMember?: Record<string, { state?: string }> };
    expect(liveness.dead).toBe(3);
    expect(liveness.byMember?.["bob"]?.state).toBe("dead");
    expect(liveness.byMember?.["alice"]?.state).toBe("idle");
    expect(payload["checkpoints"]).toEqual(baseline.payload["checkpoints"]);
    expect(payload["unread"]).toEqual(baseline.payload["unread"]);
  });

  it("dead 成员名下有未读派单 → 汇总行带未读数（待回池事实不因折叠而丢）", async () => {
    const team = newTeamState({ teamId: "default", founderKey: "lead", founder: member("lead"), now: 1 });
    team.members.push(member("alice"), member("bob"), member("carol"));
    await writeTeam(stateRoot, team);
    for (const key of ["bob", "carol"]) {
      await writeSession(stateRoot, {
        sessionId: `sess-${key}`, cwd: workDir, startedAt: 1, lastSeen: 1,
        liveness: "dead", livenessTs: Date.now() - 5_000,
      });
    }
    await appendMailbox(stateRoot, "default", "bob", createMessage("lead", "bob", "给死成员的派单"));
    await appendMailbox(stateRoot, "default", "carol", createMessage("lead", "carol", "另一张"));
    await appendMailbox(stateRoot, "default", "alice", createMessage("lead", "alice", "活成员的在途"));

    const { text } = await status();
    const deadLine = text.split("\n").find((l) => l.startsWith("dead:"))!;
    expect(deadLine).toBe("dead: 2 个成员已判死（bob、carol；名下未读 2 待回池）——明细 xc_overview({view:\"team\"})");
    const unreadLine = text.split("\n").find((l) => l.startsWith("unread:"))!;
    // 防空转：活成员未读仍逐名可见。
    expect(unreadLine).toContain("alice=1");
    expect(unreadLine).not.toContain("bob=");
  });

  it("context 行剔除超阈值 dead 成员、保留活成员；payload 仍含 dead 阈值事实", async () => {
    const team = newTeamState({ teamId: "default", founderKey: "lead", founder: member("lead"), now: 1 });
    team.members.push(member("alice"), member("bob"));
    await writeTeam(stateRoot, team);
    await writeSession(stateRoot, {
      sessionId: "sess-bob", cwd: workDir, startedAt: 1, lastSeen: 1,
      liveness: "dead", livenessTs: Date.now() - 5_000,
    });
    for (const key of ["alice", "bob"]) {
      for (let i = 0; i < 500; i += 1) {
        await appendMailbox(stateRoot, "default", key, createMessage("lead", key, `context-${i}`));
      }
    }

    const { text, payload } = await status();
    const contextLine = text.split("\n").find((l) => l.startsWith("context:"))!;
    // 防空转：活成员确在 context 行；dead 的 payload 阈值事实仍证明其曾被采样。
    expect(contextLine).toContain("alice(");
    expect(contextLine).not.toContain("bob(");
    const context = payload["context"] as { overThreshold?: string[] };
    expect(context.overThreshold).toEqual(expect.arrayContaining(["alice", "bob"]));
    // 真实联调 S3：dead 汇总必须位于 context 提醒之后，处于整个 status 文本末尾。
    expect(text.split("\n").at(-1)).toMatch(/^dead: 1 个成员已判死（bob[；)]/);
  });

  it("【恒绿】全活成员：无 dead 行，checkpoint/unread 仍全员逐名（折叠只在有 dead 时发生）", async () => {
    const team = newTeamState({ teamId: "default", founderKey: "lead", founder: member("lead"), now: 1 });
    team.members.push(member("alice"));
    await writeTeam(stateRoot, team);

    const { text } = await status();
    const lines = text.split("\n");
    expect(lines.some((l) => l.startsWith("dead:"))).toBe(false);
    expect(lines.find((l) => l.startsWith("checkpoint:"))!).toContain("alice=");
    expect(lines.find((l) => l.startsWith("unread:"))!).toContain("alice=");
  });

  it("【恒绿】team 视图对同一花名册仍逐行列出 dead 成员（明细不折叠）", async () => {
    const team = newTeamState({ teamId: "default", founderKey: "lead", founder: member("lead"), now: 1 });
    team.members.push(member("alice"), member("bob"));
    await writeTeam(stateRoot, team);
    await writeSession(stateRoot, {
      sessionId: "sess-bob", cwd: workDir, startedAt: 1, lastSeen: 1,
      liveness: "dead", livenessTs: Date.now() - 5_000,
    });

    const res: ToolResult = await callTool(client, "xc_overview", { view: "team" });
    expect(res.isError).toBeFalsy();
    const payload = payloadOf(res) as {
      members?: Array<{ key?: string; liveness?: { state?: string } }>;
    };
    const bob = payload.members?.find((m) => m.key === "bob");
    // 防空转：team 板面确有该成员行，且活性如实为 dead。
    expect(bob).toBeDefined();
    expect(bob?.liveness?.state).toBe("dead");
  });
});
