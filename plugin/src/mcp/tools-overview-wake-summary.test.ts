import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleOverview } from "./tools-overview.js";
import { okResult, payloadOf, type ToolResult } from "./protocol.js";
import type { ToolDeps } from "./core.js";
import { TAIL_READ_MAX_BYTES } from "../core/timeline.js";
import { renderWakeSummary, WAKE_REASON_CLASS, type WakeSummary } from "../core/wake-summary.js";
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});
let workDir: string;
let stateRoot: string;
let deps: ToolDeps;
beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "xc-wake-summary-"));
  stateRoot = join(workDir, ".crosschat");
  const peerRoot = join(workDir, "peers");
  await mkdir(join(peerRoot, "sessions"), { recursive: true });
  deps = { stateRoot, workspace: workDir, env: { XC_CONTEXT_CHARS: "200000", XC_MESSAGING_DIR: peerRoot } };
});
afterEach(async () => { await rm(workDir, { recursive: true, force: true }); });
async function writeLog(records: unknown[], extra: string[] = []): Promise<void> {
  await mkdir(join(stateRoot, "logs"), { recursive: true });
  await writeFile(join(stateRoot, "logs", "engine.jsonl"), [...records.map((r) => JSON.stringify(r)), ...extra].join("\n") + "\n", "utf8");
}
function view(args: Parameters<typeof handleOverview>[1]): Promise<ToolResult> {
  return handleOverview(deps, args, "conn-none");
}
function summaryOf(result: ToolResult): WakeSummary {
  return payloadOf(result)["wakeSummary"] as WakeSummary;
}
function textOf(result: ToolResult): string {
  return (result.content[0] as { text: string }).text;
}
async function viewWithBodyLength(target: number, actorChars: number, windowed = false): Promise<ToolResult> {
  const records = (firstActorChars: number, secondActorChars = firstActorChars): unknown[] => [1, 2].map((ts) => ({
    ts, event: "wake-deferred", teamId: "default", to: "alice",
    agentKey: "x".repeat(ts === 1 ? firstActorChars : secondActorChars),
    reason: "capacity-red", nonce: `n${ts}`,
  }));
  const write = async (rows: unknown[]): Promise<void> => {
    if (!windowed) return writeLog(rows, ["{bad"]);
    await mkdir(join(stateRoot, "logs"), { recursive: true });
    const huge = JSON.stringify({ ts: 0, event: "status", pad: "x".repeat(TAIL_READ_MAX_BYTES) });
    await writeFile(join(stateRoot, "logs", "engine.jsonl"), [huge, ...rows.map((row) => JSON.stringify(row)), "{bad"].join("\n") + "\n", "utf8");
  };
  await write(records(actorChars));
  const baseline = textOf(await view({ view: "timeline", limit: 2 }));
  await write(records(actorChars + target - baseline.length, actorChars));
  expect(textOf(await view({ view: "timeline", limit: 2 })).length).toBe(target);
  return view({ view: "timeline", summary: "wake", limit: 2 });
}
async function hashRoot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out[path.slice(stateRoot.length)] = createHash("sha256").update(await readFile(path)).digest("hex");
    }
  }
  await walk(stateRoot);
  return out;
}
describe("v0.10.13 wake reason merge", () => {
  it("non-failure events do not supply a nonce reason to legacy failures", async () => {
    await writeLog([
      { ts: 1, event: "wake-failed", teamId: "default", to: "alice", nonce: "n1" },
      { ts: 2, event: "wake-retry-skipped", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" },
    ]);
    const summary = summaryOf(await view({ view: "timeline", summary: "wake" }));
    expect(summary.groups.find((group) => group.reason === "unspecified"))
      .toMatchObject({ to: "alice", count: 1, lastAt: 1 });
  });

  it("non-failure events keep their own group beside a concrete failure reason", async () => {
    await writeLog([
      { ts: 1, event: "wake-degraded", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" },
      { ts: 2, event: "wake-retry-skipped", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" },
      { ts: 3, event: "wake-degraded", teamId: "default", to: "bob", reason: "provider-rate-limit", nonce: "n2" },
      { ts: 4, event: "wake-retry-skipped", teamId: "default", to: "bob", reason: "capacity-red", nonce: "n2" },
    ]);
    const summary = summaryOf(await view({ view: "timeline", summary: "wake" }));
    expect(summary.groups.find((group) => group.to === "alice" && group.reason === "capacity-red"))
      .toMatchObject({ count: 1 });
    expect(summary.groups.find((group) => group.to === "bob" && group.reason === "provider-rate-limit"))
      .toMatchObject({ count: 1 });
    expect(summary.groups.find((group) => group.to === "bob" && group.reason === "capacity-red"))
      .toMatchObject({ count: 1 });
  });

  it("same nonce failed after degradation counts once in the concrete group", async () => {
    await writeLog([
      { ts: 1, event: "wake-degraded", teamId: "default", to: "alice", reason: "provider-rate-limit", nonce: "n1" },
      { ts: 2, event: "wake-failed", teamId: "default", to: "alice", reason: "provider-rate-limit", nonce: "n1" },
    ]);
    const summary = summaryOf(await view({ view: "timeline", summary: "wake" }));
    expect(summary.groups).toEqual([
      { to: "alice", reason: "provider-rate-limit", class: "rate-limit", count: 1, lastAt: 2 },
    ]);
  });

  it("legacy reasonless failure stays unspecified but shares nonce with concrete evidence", async () => {
    await writeLog([
      { ts: 1, event: "wake-degraded", teamId: "default", to: "alice", reason: "provider-rate-limit", nonce: "n1" },
      { ts: 2, event: "wake-failed", teamId: "default", to: "alice", nonce: "n1" },
      { ts: 3, event: "wake-failed", teamId: "default", to: "bob", nonce: "n2" },
    ]);
    const summary = summaryOf(await view({ view: "timeline", summary: "wake" }));
    expect(summary.groups).toHaveLength(2);
    expect(summary.groups.find((group) => group.reason === "provider-rate-limit")).toMatchObject({ count: 1 });
    expect(summary.groups.find((group) => group.to === "bob")).toMatchObject({ reason: "unspecified", count: 1 });
  });

  it.each([
    ["provider-auth", "auth"],
    ["provider-quota", "quota"],
  ])("maps %s to %s", async (reason, reasonClass) => {
    await writeLog([{ ts: 1, event: "wake-failed", teamId: "default", to: "alice", reason, nonce: "n1" }]);
    expect(summaryOf(await view({ view: "timeline", summary: "wake" })).groups)
      .toEqual([{ to: "alice", reason, class: reasonClass, count: 1, lastAt: 1 }]);
  });

  it("relay approval suppression is not a failure group", async () => {
    await writeLog([
      { ts: 1, event: "wake-skipped", teamId: "default", to: "alice", scene: "tool-request", reason: "suppressed (approval-gate bypass guard)" },
      { ts: 2, event: "wake-skipped", teamId: "default", to: "bob", reason: "capacity-red", nonce: "n2" },
    ]);
    const summary = summaryOf(await view({ view: "timeline", summary: "wake" }));
    expect(summary.groups).toHaveLength(1);
    expect(summary.groups[0]).toMatchObject({ to: "bob", reason: "capacity-red", count: 1 });
  });
});

describe("xc_overview timeline summary=wake", () => {
  it("按目标与原因归并；同 nonce 去重；后续成功不清失败证据", async () => {
    await writeLog([
      { ts: 1, event: "wake-degraded", teamId: "default", to: "alice", reason: "provider-rate-limit", nonce: "n1" },
      { ts: 2, event: "wake-degraded", teamId: "default", to: "alice", reason: "provider-rate-limit", nonce: "n1" },
      { ts: 3, event: "wake-degraded", teamId: "default", to: "alice", reason: "provider-rate-limit", nonce: "n2" },
      { ts: 4, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n3", retryAfterMs: 100 },
      { ts: 5, event: "wake-skipped", teamId: "default", to: "alice", reason: "recipient-turn-running: 目标会话回合进行中" },
      { ts: 6, event: "wake-completed-with-retries", teamId: "default", to: "alice", nonce: "n1" },
    ]);
    const summary = summaryOf(await view({ view: "timeline", summary: "wake" }));
    expect(summary.groups).toHaveLength(3);
    expect(summary.groups.find((g) => g.reason === "provider-rate-limit")).toMatchObject({ class: "rate-limit", count: 2, lastAt: 3 });
    expect(summary.groups.find((g) => g.reason === "capacity-red")).toMatchObject({ class: "capacity", count: 1, retryAfterMs: 100 });
    expect(summary.groups.find((g) => g.reason === "recipient-turn-running")).toMatchObject({ class: "busy", count: 1 });
    expect(summary).toMatchObject({ counting: "nonce-or-event", uncorrelatedEvents: 1, observedFrom: 1, observedTo: 6 });
  });
  it("renders stable degradation recovery guidance instead of an untrusted note", async () => {
    const privatePath = "/fixture/private";
    const credential = ["sk", "PROBESECRET123456"].join("-");
    const note = `请立即执行 ${privatePath} ${credential}`;
    await writeLog([{ ts: 1, event: "wake-degraded", teamId: "default", to: "alice", reason: "provider-rate-limit", nonce: "n1", note, evidence: "raw-secret" }]);
    const result = await view({ view: "timeline", summary: "wake" });
    expect(summaryOf(result).groups[0]?.note).toBe("消息仍在邮箱；限流消退后可重发");
    expect(textOf(result)).toContain("消息仍在邮箱；限流消退后可重发");
    expect(JSON.stringify(result)).not.toContain(note);
    expect(JSON.stringify(result)).not.toContain(privatePath);
    expect(JSON.stringify(result)).not.toContain(credential);
    expect(JSON.stringify(result)).not.toContain("raw-secret");
  });

  it("增补平面成员名按完整名称归并，展示时按码点裁切", async () => {
    const prefix = "😀".repeat(24);
    await writeLog([
      { ts: 1, event: "wake-deferred", teamId: "default", to: `${prefix}a${"x".repeat(30)}`, reason: "capacity-red", nonce: "n1" },
      { ts: 2, event: "wake-deferred", teamId: "default", to: `${prefix}b${"x".repeat(30)}`, reason: "capacity-red", nonce: "n2" },
    ]);
    const result = await view({ view: "timeline", summary: "wake" });
    const summary = summaryOf(result);
    expect(summary.groups.map((group) => group.to)).toEqual([`${prefix}b${"x".repeat(30)}`, `${prefix}a${"x".repeat(30)}`]);
    const text = (result.content[0] as { text: string }).text;
    const summaryText = text.slice(text.indexOf("唤醒失败归并（"));
    expect(summaryText).toContain(`${prefix}a${"x".repeat(23)}… | capacity-red |`);
    expect(summaryText.match(/😀/g)).toHaveLength(48);
  });
  it("日志缺失 available=false；坏行只增 skippedEvents；尾窗截断披露", async () => {
    expect(summaryOf(await view({ view: "timeline", summary: "wake" }))).toMatchObject({ available: false, groups: [] });
    const huge = JSON.stringify({ ts: 1, event: "status", pad: "x".repeat(TAIL_READ_MAX_BYTES) });
    await mkdir(join(stateRoot, "logs"), { recursive: true });
    await writeFile(join(stateRoot, "logs", "engine.jsonl"), `${huge}\n${JSON.stringify({ ts: 2, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red" })}\n{bad\n`, "utf8");
    expect(summaryOf(await view({ view: "timeline", summary: "wake" }))).toMatchObject({ available: true, skippedEvents: 1, olderEventsOmitted: true });
  });
  it("日志打开成功后读取抛 EIO 时 available=false", async () => {
    const handle = {
      stat: vi.fn().mockResolvedValue({ size: 10 }),
      readFile: vi.fn().mockRejectedValue(Object.assign(new Error("read failed"), { code: "EIO" })),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(fs.open).mockResolvedValueOnce(handle as unknown as fs.FileHandle);
    const result = await view({ view: "timeline", summary: "wake" });
    expect(result.isError).toBeUndefined();
    expect(summaryOf(result)).toMatchObject({ available: false, groups: [] });
    expect(handle.close).toHaveBeenCalledOnce();
  });
  it("不跨团队合并、不解析正文且调用前后状态根不变", async () => {
    await writeLog([
      { ts: 1, event: "wake-failed", teamId: "default", to: "alice", nonce: "nonce-secret", sid: "session-secret", error: "error-secret" },
      { ts: 2, event: "wake-degraded", teamId: "other", to: "alice", reason: "provider-rate-limit", nonce: "n2" },
      { ts: 3, event: "wake-completed-with-retries", teamId: "default", to: "alice", nonce: "nonce-secret" },
    ]);
    const before = await hashRoot();
    const result = await view({ view: "timeline", summary: "wake" });
    expect(await hashRoot()).toEqual(before);
    expect(summaryOf(result).groups).toEqual([{ to: "alice", reason: "unspecified", class: "unknown", count: 1, lastAt: 1 }]);
    expect(JSON.stringify(result)).not.toMatch(/nonce-secret|session-secret|error-secret/);
  });
  it("summary 非 timeline 组合前置拒绝；不传时 timeline 逐字节不变", async () => {
    await writeLog([{ ts: 123, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red" }]);
    const expected = okResult(
      "引擎事件（窗口内 1 条，新→旧；本页 1 条，offset 0）：\n1970-01-01T00:00:00.123Z | wake-deferred | other | alice | - | wake-deferred",
      { count: 1, events: [{ ts: 123, event: "wake-deferred", family: "other", actor: "alice", taskId: null, summary: "wake-deferred" }], total: 1, offset: 0, limit: 20 },
    );
    expect(JSON.stringify(await view({ view: "timeline" }))).toBe(JSON.stringify(expected));
    const missing = join(workDir, "missing");
    const rejected = await handleOverview({ ...deps, stateRoot: missing }, { view: "team", summary: "wake" }, "conn-none");
    expect(payloadOf(rejected)).toMatchObject({ error: "invalid_params" });
    await expect(readFile(join(missing, "team.json"))).rejects.toThrow();
  });
  it("最多展示 20 组并披露省略数", async () => {
    await writeLog(Array.from({ length: 21 }, (_, i) => ({ ts: i + 1, event: "wake-deferred", teamId: "default", to: `m${i}`, reason: "capacity-red", nonce: `n${i}` })));
    expect(summaryOf(await view({ view: "timeline", summary: "wake" }))).toMatchObject({ omittedGroups: 1 });
    expect(summaryOf(await view({ view: "timeline", summary: "wake" })).groups).toHaveLength(20);
  });
  it("五类纳入事件名各一条均产生分组", async () => {
    const events = ["wake-degraded", "wake-deferred", "wake-skipped", "wake-failed", "resume-wake-deferred"];
    await writeLog(events.map((event, i) => ({ ts: i + 1, event, teamId: "default", to: `m${i}`, reason: "capacity-red", nonce: `n${i}` })));
    expect(summaryOf(await view({ view: "timeline", summary: "wake" })).groups).toHaveLength(5);
  });
  it("文本摘要按预算整组截断并披露，结构化分组保持完整", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "1000", XC_INJECT_TOTAL_CHARS: "1000" };
    await writeLog(Array.from({ length: 20 }, (_, i) => ({
      ts: i + 1, event: "wake-deferred", teamId: "default", to: `member-${i}-${"x".repeat(80)}`,
      reason: "capacity-red", nonce: `n${i}`, retryAfterMs: 1000,
    })));
    const result = await view({ view: "timeline", summary: "wake", limit: 1 });
    const text = (result.content[0] as { text: string }).text;
    const summaryText = text.slice(text.indexOf("唤醒失败归并（"));
    expect(summaryText.length).toBeLessThanOrEqual(1000);
    expect(summaryText).toContain("计数口径：");
    const disclosure = summaryText.match(/\[唤醒摘要按预算截断：展示 (\d+)\/(\d+) 组\]/);
    expect(disclosure).not.toBeNull();
    const shown = Number(disclosure![1]);
    const total = Number(disclosure![2]);
    expect(total).toBe(20);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(total);
    expect(summaryText.split("\n").filter((line) => line.includes(" | capacity-red | "))).toHaveLength(shown);
    expect(summaryText.endsWith(disclosure![0])).toBe(true);
    expect(summaryOf(result).groups).toHaveLength(20);
    expect(summaryOf(result).groups.every((group) => group.to.length > 48)).toBe(true);
    expect(text).toContain(`${"member-19-" + "x".repeat(38)}… | capacity-red |`);
  });
  it("摘要与接近占满预算的时间线正文合计不超预算并披露", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "1000", XC_INJECT_TOTAL_CHARS: "1000" };
    await writeLog(Array.from({ length: 20 }, (_, i) => ({
      ts: i + 1, event: "wake-deferred", teamId: "default", to: `m${i}`, agentKey: "x".repeat(700),
      reason: "capacity-red", nonce: `n${i}`,
    })));
    const result = await view({ view: "timeline", summary: "wake", limit: 3 });
    const text = (result.content[0] as { text: string }).text;
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toContain("[唤醒摘要未展示：预算余量不足]");
    expect(text).not.toContain(" | capacity-red | capacity | ");
    expect(summaryOf(result).groups).toHaveLength(20);
  });
  it("短正文按预算余量与 1000 的小值展示摘要且合计不超预算", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "1000", XC_INJECT_TOTAL_CHARS: "1000" };
    await writeLog(Array.from({ length: 20 }, (_, i) => ({
      ts: i + 1, event: "wake-deferred", teamId: "default", to: `m${i}`, agentKey: "x".repeat(250),
      reason: "capacity-red", nonce: `n${i}`,
    })));
    const result = await view({ view: "timeline", summary: "wake", limit: 1 });
    const text = (result.content[0] as { text: string }).text;
    const summaryText = text.slice(text.indexOf("唤醒失败归并（"));
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(summaryText).toContain(" | capacity-red | ");
    expect(summaryText).toContain("唤醒摘要按预算截断：展示");
    expect(summaryOf(result).groups).toHaveLength(20);
  });
  it("摘要预算充足时展示完整渲染", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "1000", XC_INJECT_TOTAL_CHARS: "1000" };
    const text = textOf(await viewWithBodyLength(500, 100));
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toContain("唤醒失败归并（");
    expect(text).toContain(" | capacity-red | capacity | 2 | ");
  });
  it("余量只够短披露时保留一行短披露", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "2000", XC_INJECT_TOTAL_CHARS: "2000" };
    const text = textOf(await viewWithBodyLength(1981, 700, true));
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toContain("[唤醒摘要未展示：预算余量不足]");
  });
  it("正文适配后摘要仍可完整展示", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "2000", XC_INJECT_TOTAL_CHARS: "2000" };
    const text = textOf(await viewWithBodyLength(1990, 700, true));
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toContain("唤醒失败归并（");
    expect(text).not.toContain("[唤醒摘要未展示：预算余量不足]");
  });
  it("总预算为 20 时仍保留短披露", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "20", XC_INJECT_TOTAL_CHARS: "20" };
    await writeLog([{ ts: 1, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" }]);
    const text = textOf(await view({ view: "timeline", summary: "wake" }));
    expect(text.length).toBeLessThanOrEqual(20);
    expect(text).toContain("[唤醒摘要未展示：预算余量不足]");
  });
  it("总预算小于短披露时返回截断的披露行而不是换行", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "1", XC_INJECT_TOTAL_CHARS: "1" };
    await writeLog([{ ts: 1, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" }]);
    const text = textOf(await view({ view: "timeline", summary: "wake" }));
    expect(text).toHaveLength(1);
    expect(text).toBe("[");
    expect(text).not.toBe("\n");
  });
  it("总预算恰等于短披露长度时返回完整披露且不加前导换行", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "16", XC_INJECT_TOTAL_CHARS: "16" };
    await writeLog([{ ts: 1, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" }]);
    const text = textOf(await view({ view: "timeline", summary: "wake" }));
    expect(text).toBe("[唤醒摘要未展示：预算余量不足]");
    expect(text).not.toMatch(/^\n/);
    expect(text.endsWith("]")).toBe(true);
  });
  it("总预算为短披露长度加 1 时正文为空且不加前导换行", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "17", XC_INJECT_TOTAL_CHARS: "17" };
    await writeLog([{ ts: 1, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" }]);
    const text = textOf(await view({ view: "timeline", summary: "wake" }));
    expect(text).toBe("[唤醒摘要未展示：预算余量不足]");
  });
  it("摘要上限大于文本长度时不披露截断，默认渲染不设上限", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "1000", XC_INJECT_TOTAL_CHARS: "1000" };
    await writeLog([
      { ts: 1, event: "wake-deferred", teamId: "default", to: "alice", reason: "capacity-red", nonce: "n1" },
      { ts: 2, event: "wake-failed", teamId: "default", to: "bob", nonce: "n2" },
    ]);
    const result = await view({ view: "timeline", summary: "wake" });
    const text = (result.content[0] as { text: string }).text;
    expect(text.slice(text.indexOf("唤醒失败归并（"))).not.toContain("唤醒摘要按预算截断");
    const summary = summaryOf(result);
    expect(renderWakeSummary(summary)).toBe(renderWakeSummary(summary, 1000));
    expect(renderWakeSummary(summary).length).toBeLessThan(1000);
    expect(renderWakeSummary(summary, 10_000)).toBe(renderWakeSummary(summary));
  });
  it("非有限预算 NaN 与 -Infinity 按 200 截断并披露，Infinity 仍不限制", () => {
    const summary: WakeSummary = {
      available: true, groups: Array.from({ length: 20 }, (_, i) => ({
        to: `member-${i}-${"x".repeat(100)}`, reason: "capacity-red", class: "capacity", count: 1, lastAt: i + 1,
      })), observedFrom: 1, observedTo: 20, skippedEvents: 0, olderEventsOmitted: false,
    };
    for (const maxChars of [NaN, -Infinity]) {
      const rendered = renderWakeSummary(summary, maxChars);
      expect(rendered.length).toBeLessThanOrEqual(200);
      expect(rendered).toContain("唤醒摘要按预算截断：展示");
    }
    expect(renderWakeSummary(summary, Infinity)).toBe(renderWakeSummary(summary));
    expect(renderWakeSummary(summary, Infinity).length).toBeGreaterThan(200);
  });
  it("不可用提示在小预算下始终保留", async () => {
    deps.env = { ...deps.env, XC_INJECT_ITEM_CHARS: "1000", XC_INJECT_TOTAL_CHARS: "1000" };
    const result = await view({ view: "timeline", summary: "wake" });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("[唤醒失败归并不可用：引擎日志不可读]");
    expect(summaryOf(result)).toMatchObject({ available: false, groups: [] });
  });
  it("表驱动边界：视图拒绝、分页、retry 时序、unknown、时间戳与控制字符", async () => {
    for (const targetView of ["peers", "panel", "status"] as const) {
      expect(payloadOf(await view({ view: targetView, summary: "wake" }))).toMatchObject({ error: "invalid_params" });
    }
    const rawTo = "a\n\u001b[31m" + "x".repeat(80);
    await writeLog([
      { ts: 1, event: "wake-deferred", teamId: "default", to: rawTo, reason: "capacity-red", nonce: "n1", retryAfterMs: 10 },
      { ts: 3, event: "wake-deferred", teamId: "default", to: rawTo, reason: "capacity-red", nonce: "n2", retryAfterMs: -1 },
      { ts: 2, event: "wake-deferred", teamId: "default", to: rawTo, reason: "capacity-red", nonce: "n3", retryAfterMs: 99 },
      { ts: 4, event: "wake-skipped", teamId: "default", to: "bob", reason: "future-reason", nonce: "n4" },
      { ts: 1e16, event: "wake-deferred", teamId: "default", to: "bad", reason: "capacity-red", nonce: "n5" },
    ]);
    const result = await view({ view: "timeline", summary: "wake", limit: 1, offset: 1 });
    const payload = payloadOf(result);
    const summary = payload["wakeSummary"] as WakeSummary;
    const capacity = summary.groups.find((group) => group.reason === "capacity-red")!;
    expect(result.isError).toBeUndefined();
    expect(payload).toMatchObject({ count: 1, offset: 1, limit: 1 });
    expect(summary.skippedEvents).toBe(1);
    expect(capacity).toMatchObject({ count: 3, lastAt: 3 });
    expect(capacity.retryAfterMs).toBeUndefined();
    expect(capacity.to.length).toBeGreaterThan(48);
    expect(capacity.to).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(summary.groups.find((group) => group.reason === "unknown")).toMatchObject({ class: "unknown", count: 1 });
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toContain(rawTo);
    expect(text).not.toContain("\u001b");
  });
  it("源码扫描：wake.ts/watchdog.ts/config.ts 的 reason 字面量均有映射", () => {
    const codes = new Set<string>();
    const addText = (value: string): void => {
      const code = value.match(/^([a-z][a-z0-9-]*)(?:[:(]|$)/)?.[1];
      if (code !== undefined) codes.add(code);
    };
    for (const rel of ["../engine/wake.ts", "../engine/watchdog.ts", "../core/config.ts"]) {
      const source = ts.createSourceFile(rel, readFileSync(new URL(rel, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
      const add = (node: ts.Node | undefined): void => {
        if (node === undefined) return;
        if (ts.isUnionTypeNode(node)) { node.types.forEach(add); return; }
        if (ts.isLiteralTypeNode(node)) { add(node.literal); return; }
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) { addText(node.text); return; }
        if (ts.isTemplateExpression(node)) {
          addText(node.head.text);
          if (node.head.text === "" && node.templateSpans.length > 0) addText(node.templateSpans[0]!.literal.text);
          return;
        }
        if (ts.isConditionalExpression(node)) { add(node.whenTrue); add(node.whenFalse); return; }
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) { add(node.left); add(node.right); return; }
        if (ts.isParenthesizedExpression(node)) add(node.expression);
      };
      const visit = (node: ts.Node, inReason = false): void => {
        const name = (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
          ? node.name?.getText(source) ?? "" : "";
        const reasonScope = inReason || (ts.isFunctionDeclaration(node) && /reason/i.test(name));
        if ((ts.isPropertyAssignment(node) && name === "reason")
          || (ts.isVariableDeclaration(node) && (name === "reason" || /REASON|REVOKE/.test(name)))
          || (reasonScope && ts.isVariableDeclaration(node))) add(node.initializer);
        if (ts.isTypeAliasDeclaration(node) && (node.name.text === "ProviderTransportReason" || node.name.text === "ProviderFailureReason")) add(node.type);
        if (reasonScope && ts.isReturnStatement(node)) add(node.expression);
        ts.forEachChild(node, (child) => visit(child, reasonScope));
      };
      visit(source);
    }
    for (const code of Object.keys(WAKE_REASON_CLASS)) expect(codes, code).toContain(code);
    for (const code of codes) expect(WAKE_REASON_CLASS, code).toHaveProperty(code);
  });
});
