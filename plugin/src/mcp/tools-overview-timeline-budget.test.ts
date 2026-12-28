import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleOverview } from "./tools-overview.js";
import { okResult, payloadOf, type ToolResult } from "./protocol.js";
import type { ToolDeps } from "./core.js";
import { TAIL_READ_MAX_BYTES } from "../core/timeline.js";
import { renderWakeSummary, type WakeSummary } from "../core/wake-summary.js";
import { teamBackupFile, teamCorruptFile, teamFile, inboxFile } from "../core/paths.js";
import { newTeamState } from "../core/teamstate.js";

let workDir: string;
let stateRoot: string;
let deps: ToolDeps;
beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "xc-timeline-budget-"));
  stateRoot = join(workDir, ".crosschat");
  const peerRoot = join(workDir, "peers");
  await mkdir(join(peerRoot, "sessions"), { recursive: true });
  deps = { stateRoot, workspace: workDir, env: { XC_CONTEXT_CHARS: "200000", XC_MESSAGING_DIR: peerRoot } };
});
afterEach(async () => { await rm(workDir, { recursive: true, force: true }); });

function view(args: Parameters<typeof handleOverview>[1]): Promise<ToolResult> {
  return handleOverview(deps, args, "conn-none");
}
function textOf(result: ToolResult): string {
  return (result.content[0] as { text: string }).text;
}
async function writeLog(records: unknown[], extra: string[] = [], prefix: string[] = []): Promise<void> {
  await mkdir(join(stateRoot, "logs"), { recursive: true });
  await writeFile(join(stateRoot, "logs", "engine.jsonl"), [...prefix, ...records.map((row) => JSON.stringify(row)), ...extra].join("\n") + "\n", "utf8");
}
async function writeBoundaryLog(firstActorChars: number): Promise<void> {
  await writeLog(Array.from({ length: 20 }, (_, index) => {
    const ts = index + 1;
    return {
      ts, event: "wake-deferred", teamId: "default", to: `member-${index}-${"x".repeat(80)}`,
      agentKey: "x".repeat(ts === 20 ? firstActorChars : 100),
      reason: "capacity-red", nonce: `n${ts}`, retryAfterMs: 1000,
    };
  }));
}
async function bodyAtLength(target: number): Promise<void> {
  await writeBoundaryLog(100);
  const baseline = textOf(await view({ view: "timeline", limit: 2 }));
  await writeBoundaryLog(100 + target - baseline.length);
  expect(textOf(await view({ view: "timeline", limit: 2 })).length).toBe(target);
}
async function writeSingleFailure(actorChars: number): Promise<void> {
  await writeLog([{ ts: 1, event: "wake-failed", teamId: "default", to: "alice", nonce: "n1", agentKey: "x".repeat(actorChars) }]);
}
async function singleBodyAtLength(target: number): Promise<void> {
  await writeSingleFailure(20);
  const baseline = textOf(await view({ view: "timeline" }));
  await writeSingleFailure(20 + target - baseline.length);
  expect(textOf(await view({ view: "timeline" })).length).toBe(target);
}
function eventLines(text: string): string[] {
  return text.split("\n").filter((line) => /^\d{4}-\d{2}-\d{2}T/.test(line));
}

describe("timeline read-only observation", () => {
  it("uses a valid backup without repairing the corrupt primary or auditing", async () => {
    await mkdir(dirname(teamFile(stateRoot, "default")), { recursive: true });
    await mkdir(join(stateRoot, "logs"), { recursive: true });
    await writeFile(teamFile(stateRoot, "default"), "{bad\n");
    await writeFile(teamBackupFile(stateRoot, "default"), JSON.stringify(newTeamState({ teamId: "default", founderKey: "lead", now: 1 })));
    await writeFile(join(stateRoot, "logs", "engine.jsonl"), JSON.stringify({ ts: 1, event: "status", teamId: "default", summary: "ready" }) + "\n");
    const before = await snapshotTree(stateRoot);
    const result = await view({ view: "timeline", summary: "wake" });
    expect(textOf(result)).toContain("引擎事件");
    expect(await snapshotTree(stateRoot)).toEqual(before);
    await expect(readFile(teamCorruptFile(stateRoot, "default"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a healthy primary clears an earlier observation recovery notice", async () => {
    await mkdir(dirname(teamFile(stateRoot, "default")), { recursive: true });
    const healthy = JSON.stringify(newTeamState({ teamId: "default", founderKey: "lead", now: 1 }));
    await writeFile(teamFile(stateRoot, "default"), "{bad\n");
    await writeFile(teamBackupFile(stateRoot, "default"), healthy);
    expect(payloadOf(await view({ view: "team" }))["stateRecovery"]).toBeDefined();
    await writeFile(teamFile(stateRoot, "default"), healthy);
    const observed = await view({ view: "team" });
    expect(observed.isError).toBeUndefined();
    expect(payloadOf(observed)["stateRecovery"]).toBeUndefined();
  });

  it("a missing primary does not inherit a prior observation recovery notice", async () => {
    await mkdir(dirname(teamFile(stateRoot, "default")), { recursive: true });
    const healthy = JSON.stringify(newTeamState({ teamId: "default", founderKey: "lead", now: 1 }));
    await writeFile(teamFile(stateRoot, "default"), "{bad\n");
    await writeFile(teamBackupFile(stateRoot, "default"), healthy);
    expect(payloadOf(await view({ view: "team" }))["stateRecovery"]).toBeDefined();
    await rm(teamFile(stateRoot, "default"));
    const observed = await view({ view: "team" });
    expect(payloadOf(observed)["stateRecovery"]).toBeUndefined();
    expect(textOf(observed)).not.toContain("recovered from");
  });

  it.each(["team", "status"] as const)("%s observation does not append a status audit", async (viewName) => {
    await mkdir(dirname(teamFile(stateRoot, "default")), { recursive: true });
    await writeFile(teamFile(stateRoot, "default"), JSON.stringify(newTeamState({ teamId: "default", founderKey: "lead", now: 1 })));
    const result = await view({ view: viewName });
    expect(result.isError).toBeUndefined();
    await expect(readFile(join(stateRoot, "logs", "engine.jsonl"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("team observation does not audit malformed member mailbox lines", async () => {
    const team = newTeamState({ teamId: "default", founderKey: "lead", now: 1 });
    team.members.push({ key: "alice", sessionId: "sess-alice", role: "worker", joinedAt: 1, lastSeen: 1 });
    await mkdir(dirname(teamFile(stateRoot, "default")), { recursive: true });
    await writeFile(teamFile(stateRoot, "default"), JSON.stringify(team));
    const mailbox = inboxFile(stateRoot, "default", "alice");
    await mkdir(dirname(mailbox), { recursive: true });
    await appendFile(mailbox, "fixture damaged\n");
    const result = await view({ view: "team" });
    expect(result.isError).toBeUndefined();
    expect(payloadOf(result)).toMatchObject({ mailboxMalformedLines: 1 });
    await expect(readFile(join(stateRoot, "logs", "engine.jsonl"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["team", "status", "panel"] as const)("%s observes a valid backup without repairing or auditing", async (viewName) => {
    await mkdir(dirname(teamFile(stateRoot, "default")), { recursive: true });
    await writeFile(teamFile(stateRoot, "default"), "{bad\n");
    await writeFile(teamBackupFile(stateRoot, "default"), JSON.stringify(newTeamState({ teamId: "default", founderKey: "lead", now: 1 })));
    const result = await view({ view: viewName });
    expect(result.isError).toBeUndefined();
    expect(await readFile(teamFile(stateRoot, "default"), "utf8")).toBe("{bad\n");
    await expect(readFile(teamCorruptFile(stateRoot, "default"))).rejects.toMatchObject({ code: "ENOENT" });
    const engine = join(stateRoot, "logs", "engine.jsonl");
    if (await readdir(join(stateRoot, "logs")).then((files) => files.includes("engine.jsonl")).catch(() => false)) {
      expect(await readFile(engine, "utf8")).not.toContain("team-state-recovered");
    }
  });
});

async function snapshotTree(dir: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) for (const [key, value] of await snapshotTree(file)) result.set(`${entry.name}/${key}`, value);
    else result.set(entry.name, await readFile(file, "utf8"));
  }
  return result;
}

describe("timeline wake summary budget boundaries", () => {
  it("rendered length exactly one below remaining still displays", async () => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: "1000", XC_INJECT_ITEM_CHARS: "1000" };
    await writeLog(Array.from({ length: 20 }, (_, i) => ({
      ts: i + 1, event: "wake-deferred", teamId: "default", to: `member-${i}-${"x".repeat(80)}`,
      reason: "capacity-red", nonce: `n${i}`, retryAfterMs: 1000,
    })));
    const summary = payloadOf(await view({ view: "timeline", summary: "wake", limit: 1 }))["wakeSummary"] as WakeSummary;
    let boundary: { cap: number; below: string; at: string } | undefined;
    for (let cap = 200; cap < 1000; cap += 1) {
      const below = renderWakeSummary(summary, cap);
      const at = renderWakeSummary(summary, cap + 1);
      if (below.length === cap) {
        boundary = { cap, below, at };
        break;
      }
    }
    expect(boundary).toBeDefined();
    await bodyAtLength(999 - boundary!.cap);
    const result = await view({ view: "timeline", summary: "wake", limit: 2 });
    const text = textOf(result);
    expect(text).toContain(boundary!.below);
    expect(text).not.toContain("[唤醒摘要未展示：预算余量不足]");
    expect(text.length).toBeLessThanOrEqual(1000);
  });

  it("rendered length exactly equal to remaining still displays truncated groups", async () => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: "1000", XC_INJECT_ITEM_CHARS: "1000" };
    await writeLog(Array.from({ length: 20 }, (_, i) => ({
      ts: i + 1, event: "wake-deferred", teamId: "default", to: `member-${i}-${"x".repeat(80)}`,
      reason: "capacity-red", nonce: `n${i}`, retryAfterMs: 1000,
    })));
    const summary = payloadOf(await view({ view: "timeline", summary: "wake", limit: 1 }))["wakeSummary"] as WakeSummary;
    let boundary: { cap: number; below: string; at: string } | undefined;
    for (let cap = 200; cap < 1000; cap += 1) {
      const below = renderWakeSummary(summary, cap);
      const at = renderWakeSummary(summary, cap + 1);
      if (at.length === cap + 1 && below.length < cap + 1) {
        boundary = { cap, below, at };
        break;
      }
    }
    expect(boundary).toBeDefined();
    await bodyAtLength(1000 - boundary!.cap - 1);
    const result = await view({ view: "timeline", summary: "wake", limit: 2 });
    const text = textOf(result);
    expect(text).toContain(boundary!.below);
    expect(text).toContain("[唤醒摘要按预算截断：展示");
    expect(text).not.toContain("[唤醒摘要未展示：预算余量不足]");
    expect(text.length).toBeLessThanOrEqual(1000);
  });

  it("keeps whole event lines and timeline disclosures when only the short summary disclosure fits", async () => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: "1540", XC_INJECT_ITEM_CHARS: "1540" };
    await writeLog(Array.from({ length: 21 }, (_, index) => index + 1).map((ts) => ({
      ts, event: "wake-deferred", teamId: "default", to: `m${ts}`,
      agentKey: "x".repeat(53), reason: "capacity-red", nonce: `n${ts}`,
    })), ["{bad"], [JSON.stringify({ ts: 0, event: "status", pad: "x".repeat(TAIL_READ_MAX_BYTES) })]);
    const result = await view({ view: "timeline", summary: "wake" });
    const text = textOf(result);
    expect(text).toContain("[唤醒摘要未展示：预算余量不足]");
    expect(text).toContain("时间线已按注入预算（1523 字符）");
    expect(text).toContain("[窗口内 1 行未能归一化（坏行/缺 ts/缺 event）已跳过——total 只计成功事件]");
    expect(text.split("\n").filter((line) => line.includes(" | wake-deferred | "))).toHaveLength(9);
    expect(payloadOf(result)["truncated"]).toMatchObject({ shown: 9, total: 21, budgetChars: 1523 });
    expect(text.length).toBeLessThanOrEqual(1540);
  });

  it("returns only the truncated short disclosure and zero retained payload rows when the total cannot hold it", async () => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: "1", XC_INJECT_ITEM_CHARS: "1" };
    await writeLog([
      { ts: 1, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" },
      { ts: 2, event: "wake-deferred", teamId: "default", to: "bob", reason: "capacity-red", nonce: "n2" },
    ]);
    const result = await view({ view: "timeline", summary: "wake", offset: 1 });
    expect(textOf(result)).toBe("[");
    expect(payloadOf(result)).toMatchObject({
      count: 0, events: [], total: 2, offset: 1,
      truncated: { shown: 1, total: 2, offset: 1, budgetChars: 0 },
    });
  });

  it("keeps the pre-fix no-summary output byte for byte", async () => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: "300", XC_INJECT_ITEM_CHARS: "300" };
    await writeLog([
      { ts: 1, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" },
      { ts: 2, event: "wake-failed", teamId: "default", to: "bob", nonce: "n2" },
      { ts: 3, event: "status", teamId: "default", summary: "ready" },
    ], ["{bad"]);
    expect(JSON.stringify(await view({ view: "timeline" }))).toBe(JSON.stringify(okResult(
      "引擎事件（窗口内 3 条，新→旧；本页 3 条，offset 0）：\n"
      + "1970-01-01T00:00:00.003Z | status | other | - | - | status\n"
      + "1970-01-01T00:00:00.002Z | wake-failed | other | bob | - | wake-failed\n"
      + "1970-01-01T00:00:00.001Z | wake-deferred | other | alice | - | wake-deferred\n"
      + "[窗口内 1 行未能归一化（坏行/缺 ts/缺 event）已跳过——total 只计成功事件]",
      {
        count: 3,
        events: [
          { ts: 3, event: "status", family: "other", actor: null, taskId: null, summary: "status" },
          { ts: 2, event: "wake-failed", family: "other", actor: "bob", taskId: null, summary: "wake-failed" },
          { ts: 1, event: "wake-deferred", family: "other", actor: "alice", taskId: null, summary: "wake-deferred" },
        ],
        total: 3, offset: 0, limit: 20, skippedEvents: 1,
      },
    )));
  });

  it("fits long default-budget rows by dropping oldest events and keeps payload pointers aligned", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "16000", XC_INJECT_TOTAL_CHARS: "16000" };
    await writeLog(Array.from({ length: 20 }, (_, index) => ({
      ts: index + 1, event: "wake-deferred", teamId: "default", to: `${"😀".repeat(48)}${index}`,
      agentKey: "x".repeat(3889), reason: "capacity-red", nonce: `n${index}`,
      retryAfterMs: 12345678901234567890,
    })));
    const result = await view({ view: "timeline", summary: "wake" });
    const text = textOf(result);
    const payload = payloadOf(result);
    const lines = eventLines(text);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(20);
    expect(lines.every((line) => line.split(" | ").length === 6 && line.endsWith("wake-deferred"))).toBe(true);
    expect(payload["events"]).toHaveLength(lines.length);
    expect(payload["count"]).toBe(lines.length);
    expect(payload["truncated"]).toMatchObject({ shown: lines.length, total: 20, budgetChars: 15983 });
    expect(text).toContain(`offset:${lines.length}`);
    expect(text).toContain("（15983 字符）");
    expect(text).toContain("时间线已按注入预算");
    expect(text.length).toBeLessThanOrEqual(16000);
  });

  it.each([100, 200, 500])("keeps complete timeline content at small budget %i", async (total) => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: String(total), XC_INJECT_ITEM_CHARS: String(total) };
    await writeLog([1, 2, 3].map((ts) => ({
      ts, event: "wake-deferred", teamId: "default", to: `m${ts}`,
      agentKey: "x".repeat(80), reason: "capacity-red", nonce: `n${ts}`,
    })), ["{bad"]);
    const result = await view({ view: "timeline", summary: "wake" });
    const text = textOf(result);
    const payload = payloadOf(result);
    const lines = eventLines(text);
    expect(text).not.toBe("[唤醒摘要未展示：预算余量不足]");
    expect(text.length).toBeLessThanOrEqual(total);
    expect(lines.every((line) => line.split(" | ").length === 6 && line.endsWith("wake-deferred"))).toBe(true);
    expect(payload["events"]).toHaveLength(lines.length);
    expect(payload["count"]).toBe(lines.length);
    expect(payload["truncated"]).toMatchObject({ shown: lines.length, total: 3, budgetChars: total - 17 });
    if (text.includes("时间线已按注入预算")) expect(text).toContain(`（${total - 17} 字符）`);
    if (lines.length === 0 && text.includes("时间线已按注入预算")) {
      expect(text).toContain("预算放不下任何一条完整事件行，本次没有可续读的位置");
      expect(text).not.toContain("xc_overview");
      expect(text).not.toContain("位置游标");
    }
    expect(text.endsWith("[唤醒摘要未展示：预算余量不足]")).toBe(true);
  });

  it("drops disclosure rows in order after events and finally drops the header", async () => {
    await writeLog(Array.from({ length: 5 }, (_, index) => index + 1).map((ts) => ({
      ts, event: "wake-deferred", teamId: "default", to: `m${ts}`,
      agentKey: "x".repeat(200), reason: "capacity-red", nonce: `n${ts}`,
    })), ["{bad"], [JSON.stringify({ ts: 0, event: "status", pad: "x".repeat(TAIL_READ_MAX_BYTES) })]);
    const masks: number[] = [];
    for (let total = 17; total <= 700; total += 1) {
      deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: String(total), XC_INJECT_ITEM_CHARS: String(total) };
      const text = textOf(await view({ view: "timeline", summary: "wake" }));
      if (eventLines(text).length > 0) break;
      const mask = Number(text.includes("时间线已按注入预算"))
        + Number(text.includes("olderEventsOmitted")) * 2
        + Number(text.includes("行未能归一化")) * 4;
      masks.push(mask);
    }
    expect(masks).toContain(0);
    expect(masks).toContain(1);
    expect(masks).toContain(3);
    expect(masks).toContain(7);
    expect(masks).toEqual([...masks].sort((a, b) => a - b));
  });

  it.each([17, 20])("returns only the short disclosure without a leading newline at budget %i", async (total) => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: String(total), XC_INJECT_ITEM_CHARS: String(total) };
    await writeSingleFailure(20);
    expect(textOf(await view({ view: "timeline", summary: "wake" }))).toBe("[唤醒摘要未展示：预算余量不足]");
  });

  it("handles the renderer floor at remaining minus one, equal, and plus one", async () => {
    await writeSingleFailure(20);
    const summary = payloadOf(await view({ view: "timeline", summary: "wake" }))["wakeSummary"] as WakeSummary;
    const complete = renderWakeSummary(summary);
    expect(complete.length).toBeLessThan(200);
    const bodyLength = 103;
    for (const remaining of [complete.length - 1, complete.length, complete.length + 1]) {
      deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: String(bodyLength + remaining), XC_INJECT_ITEM_CHARS: String(bodyLength + remaining) };
      await singleBodyAtLength(bodyLength);
      const text = textOf(await view({ view: "timeline", summary: "wake" }));
      expect(text.length).toBeLessThanOrEqual(bodyLength + remaining);
      if (remaining <= complete.length) {
        expect(text.endsWith("[唤醒摘要未展示：预算余量不足]")).toBe(true);
      } else {
        expect(text.endsWith(complete)).toBe(true);
      }
      expect(text).not.toContain("last 1970-01-01T00:00:00.001\n");
    }
  });

  it("creates truncated payload and a no-pointer disclosure when one unread row cannot fit", async () => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: "130", XC_INJECT_ITEM_CHARS: "130" };
    await writeSingleFailure(20);
    const result = await view({ view: "timeline", summary: "wake" });
    const text = textOf(result);
    expect(payloadOf(result)).toMatchObject({
      count: 0, events: [], total: 1, offset: 0,
      truncated: { shown: 0, total: 1, offset: 0, budgetChars: 113 },
    });
    expect(text).toContain("引擎事件（窗口内 1 条，新→旧；本页 0 条，offset 0）：");
    expect(text).toContain("[时间线已按注入预算（113 字符）截断：本页 0/1 条——预算放不下任何一条完整事件行，本次没有可续读的位置]");
    expect(text).not.toContain("xc_overview");
    expect(text).not.toContain("位置游标");
    expect(text.endsWith("[唤醒摘要未展示：预算余量不足]")).toBe(true);
  });

  it("creates truncated payload after rendering drops a row and resumes at that exact row", async () => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: "400", XC_INJECT_ITEM_CHARS: "400" };
    await writeLog([1, 2, 3].map((ts) => ({
      ts, event: "wake-deferred", teamId: "default", to: `m${ts}`,
      agentKey: "x".repeat(80), reason: "capacity-red", nonce: `n${ts}`,
    })), ["{bad"]);
    const result = await view({ view: "timeline", summary: "wake", offset: 1 });
    const text = textOf(result);
    const payload = payloadOf(result);
    expect(eventLines(text)).toHaveLength(1);
    expect(payload).toMatchObject({
      count: 1, total: 3, offset: 1,
      truncated: { shown: 2, total: 3, offset: 1, budgetChars: 383 },
    });
    expect(payload["events"]).toHaveLength(1);
    expect(text).toContain("offset:2");
    expect(text).toContain("行未能归一化");
    const resumed = payloadOf(await view({ view: "timeline", offset: 2 }));
    expect((resumed["events"] as Array<{ ts: number }>)[0]?.ts).toBe(1);
  });

  it.each([20, 49])("renders an available summary without a leading newline when the body is empty at budget %i", async (total) => {
    deps.env = { ...deps.env, XC_INJECT_TOTAL_CHARS: String(total), XC_INJECT_ITEM_CHARS: String(total) };
    const text = textOf(await view({ view: "timeline", summary: "wake" }));
    expect(text.startsWith("[唤醒失败归并不可用：引擎日志不可读]")).toBe(true);
    expect(text.startsWith("\n")).toBe(false);
  });
});
