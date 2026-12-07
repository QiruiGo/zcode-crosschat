/**
 * v0.10.7（N6 / P7）：status 视图 context 超阈值行与 hook 提醒同步改口径——
 * 先 xc_read 消费未读（或 handoff 换新会话），再 xc_team checkpoint 落盘摘要，
 * 并明说 checkpoint 不搬走信箱全文（checkpoint 只含未读索引，清不掉积压）。
 * 临时 stateRoot 端到端；peer 根指向临时目录（XC_MESSAGING_DIR），不碰全局注册表。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { payloadOf, type ToolResult } from "./protocol.js";
import { handleOverview } from "./tools-overview.js";
import { createMessage } from "../core/mailbox.js";
import { inboxFile } from "../core/paths.js";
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

function member(key: string): TeamMember {
  return { key, sessionId: `sess-${key}`, role: "worker", joinedAt: 1, lastSeen: 1, state: "ready" };
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "xc-v0107-n6-ctx-"));
  stateRoot = join(workDir, ".crosschat");
  const peerRoot = join(workDir, "peer-root");
  await mkdir(join(peerRoot, "sessions"), { recursive: true });
  deps = { stateRoot, workspace: workDir, env: { ...GREEN_ENV, XC_MESSAGING_DIR: peerRoot } };
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe("v0.10.7 N6：status 的 context 超阈值行建议「先消费、再 checkpoint」", () => {
  it("超阈值成员的 context 行：xc_read({scope:\"inbox\"}) 先于 xc_team checkpoint，明说不搬走信箱全文", async () => {
    const team = newTeamState({ teamId: "default", founderKey: "lead", founder: member("lead"), now: 1 });
    team.members.push(member("alice"));
    await writeTeam(stateRoot, team);
    // 501 条普通消息 → 超 CONTEXT_NUDGE_MESSAGES(500) 阈值（一次 writeFile，别 501 次追加）。
    const lines = Array.from({ length: 501 }, (_, i) =>
      JSON.stringify(createMessage("lead", "alice", `msg-${i}`))).join("\n") + "\n";
    await mkdir(join(stateRoot, "teams", "default", "inbox"), { recursive: true });
    await writeFile(inboxFile(stateRoot, "default", "alice"), lines, "utf8");

    const res: ToolResult = await handleOverview(deps, { view: "status" }, "conn-anon");
    expect(res.isError).toBeFalsy();
    const text = (res.content[0] as { text?: string }).text ?? "";
    const contextLine = text.split("\n").find((l) => l.startsWith("context:"));
    // 防空转：行确实出现且点名了超阈值成员（被测路径走到了）。
    expect(contextLine).toBeDefined();
    expect(contextLine).toContain("alice(");
    const readIdx = contextLine!.indexOf('xc_read({scope:"inbox"})');
    const checkpointIdx = contextLine!.indexOf('xc_team({action:"checkpoint"})');
    expect(readIdx).toBeGreaterThanOrEqual(0);
    expect(checkpointIdx).toBeGreaterThanOrEqual(0);
    expect(readIdx).toBeLessThan(checkpointIdx);
    expect(contextLine).toContain("不搬走信箱全文");
    expect(contextLine).toContain("XC_CONTEXT_NUDGE=0");
    // payload 估算块照旧（事实恒在，不受文案影响）。
    const payload = payloadOf(res) as { context?: { byMember?: Record<string, unknown> } };
    expect(payload.context?.byMember?.["alice"]).toMatchObject({ messages: 501 });
  });
});
