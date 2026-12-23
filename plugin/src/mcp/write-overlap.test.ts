import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToolCore, type ToolDeps } from "./core.js";
import { DispatchShape, registerTaskTools } from "./tools-tasks.js";
import { handleOverview, registerOverviewTools } from "./tools-overview.js";
import { payloadOf } from "./protocol.js";
import { readTeam, releaseUnclaimedTask, writeTeam } from "../core/teamstate.js";
import { computeWriteOverlaps, parseWriteKeys } from "../core/write-overlap.js";
import { writeSession } from "../core/registry.js";
import { inboxFile, teamFile } from "../core/paths.js";
import type { Task } from "../core/types.js";
let root: string;
let deps: ToolDeps;
let core: ReturnType<typeof createToolCore>;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "xc-write-overlap-"));
  const stateRoot = join(root, ".crosschat");
  deps = { stateRoot, workspace: root, env: { XC_WAKE_ENABLED: "false", XC_MEM_WAKE_GATE: "off", XC_MESSAGING_DIR: join(root, "peer-root") } };
  core = createToolCore(deps);
  for (const name of ["a", "b", "c"]) {
    const sessionId = `sess-${name}`;
    await writeSession(stateRoot, { sessionId, cwd: root, startedAt: Date.now(), lastSeen: Date.now() });
    expect((await core.xc_register({ name, sessionId }, `conn-${name}`)).isError).toBeUndefined();
  }
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
type P = Record<string, any>;
async function dispatch(from: string, to: string, title: string, writeKeys?: string[], dependsOn?: string[]): Promise<P> {
  const res = await core.xc_dispatch({ to, title, prompt: `prompt-${title}`, writeKeys, dependsOn }, `conn-${from}`);
  expect(res.isError, JSON.stringify(payloadOf(res))).toBeUndefined();
  return payloadOf(res) as P;
}
async function overview(): Promise<P> { return payloadOf(await handleOverview(deps, { view: "team" }, "ghost")) as P; }
function task(id: string, writeKeys?: unknown, dependsOn: string[] = [], status: Task["status"] = "pending"): Task {
  return { id, title: id, prompt: id, dependsOn, status, assignee: null, attempt: 0, attemptId: null,
    createdBy: "a", createdAt: 1, updatedAt: 1, result: null, error: null, evidence: [], history: [], ...(writeKeys === undefined ? {} : { writeKeys: writeKeys as string[] }) };
}
describe("write resource declarations", () => {
  it("same key on different recipients hints once; repeated overview is byte/read stable", async () => {
    const first = await dispatch("a", "b", "one", ["Docs/A.md"]);
    const second = await dispatch("a", "c", "two", ["docs/a.md"]);
    expect(first.writeOverlap).toBeUndefined();
    expect(second.writeOverlap).toEqual([{ key: "docs/a.md", withTask: first.taskId, relation: "overlap" }]);
    expect(second).not.toHaveProperty("declarationMismatch");
    expect((await overview()).writeConflicts).toEqual([{ key: "docs/a.md", taskIds: [first.taskId, second.taskId].sort(), relation: "overlap" }]);
    const box = inboxFile(deps.stateRoot, "default", "c");
    expect(await readFile(box, "utf8")).not.toContain("writeKeys");
    expect(await readFile(box, "utf8")).not.toContain("docs/a.md");
    expect((await core.xc_claim({ taskId: second.taskId }, "conn-c")).isError).toBeUndefined();
    const before = [await readFile(teamFile(deps.stateRoot, "default"), "utf8"), await readFile(box, "utf8")];
    await overview(); await overview();
    expect([await readFile(teamFile(deps.stateRoot, "default"), "utf8"), await readFile(box, "utf8")]).toEqual(before);
  });
  it("dependency chains are ordered; independent and blocked peers remain overlap", async () => {
    const a = await dispatch("a", "b", "A", ["src/"]);
    const b = await dispatch("a", "c", "B", undefined, [a.taskId]);
    const c = await dispatch("a", "b", "C", ["src/x.ts"], [b.taskId]);
    expect(c.writeOverlap).toEqual([{ key: "src/", withTask: a.taskId, relation: "ordered" }]);
    const d = await dispatch("a", "c", "D", ["src/"]);
    expect(d.writeOverlap).toContainEqual({ key: "src/", withTask: c.taskId, relation: "overlap" });
    const team = (await readTeam(deps.stateRoot, "default"))!;
    team.tasks.find((row) => row.id === a.taskId)!.status = "blocked";
    await writeTeam(deps.stateRoot, team);
    expect((await overview()).writeConflicts).toContainEqual({ key: "src/", taskIds: [a.taskId, c.taskId, d.taskId].sort(), relation: "overlap" });
    team.tasks.find((row) => row.id === a.taskId)!.status = "completed";
    await writeTeam(deps.stateRoot, team);
    expect(JSON.stringify((await overview()).writeConflicts)).not.toContain(a.taskId);
    team.tasks.find((row) => row.id === d.taskId)!.status = "cancelled";
    await writeTeam(deps.stateRoot, team);
    expect(JSON.stringify((await overview()).writeConflicts)).not.toContain(d.taskId);
  });
  it("same ticket with changed keys neither creates nor overwrites; repool retains declaration", async () => {
    const first = await dispatch("a", "b", "same", ["one"]);
    const before = await readFile(teamFile(deps.stateRoot, "default"), "utf8");
    const duplicate = await dispatch("a", "b", "same", ["two"]);
    expect(duplicate).toMatchObject({ taskId: first.taskId, delivered: "duplicate", declarationMismatch: true });
    expect(await readFile(teamFile(deps.stateRoot, "default"), "utf8")).toBe(before);
    expect((await readTeam(deps.stateRoot, "default"))!.tasks).toHaveLength(1);
    expect((await readTeam(deps.stateRoot, "default"))!.tasks[0]!.writeKeys).toEqual(["one"]);
    const repooled = (await readTeam(deps.stateRoot, "default"))!;
    expect(releaseUnclaimedTask(repooled.tasks[0]!)).toBe(true);
    await writeTeam(deps.stateRoot, repooled);
    expect((await readTeam(deps.stateRoot, "default"))!.tasks[0]!.writeKeys).toEqual(["one"]);
  });
  it("missing and damaged declarations are undeclared; invalid dispatch leaves board unchanged", async () => {
    const tasks = [task("old"), task("bad", "src/"), task("partial", ["src/", 3]), task("ctrl", ["a\nb"]), task("valid", ["src/"])];
    expect(computeWriteOverlaps(tasks)).toEqual({ writeConflicts: [], undeclaredCount: 4 });
    expect(parseWriteKeys([" a ", "a", "b"])).toEqual(["a", "b"]);
    expect(parseWriteKeys([])).toBeUndefined();
    expect(computeWriteOverlaps([task("done", undefined, [], "completed"), task("valid", ["x"])]).undeclaredCount).toBe(0);
    expect(computeWriteOverlaps([task("p1", ["docs"]), task("p2", ["docs/index.md"])]).writeConflicts[0]).toMatchObject({ key: "docs", relation: "overlap" });
    expect(computeWriteOverlaps([task("p1", ["a/b"]), task("p2", ["a/bc"])]).writeConflicts).toEqual([]);
    expect(computeWriteOverlaps([task("p1", ["Src\\X.ts"]), task("p2", ["src/x.ts"])]).writeConflicts).toHaveLength(1);
    expect(computeWriteOverlaps([task("p1", ["src"]), task("p2", ["src/"])]).writeConflicts[0]).toMatchObject({ key: "src", relation: "overlap" });
    expect(computeWriteOverlaps([task("c1", ["x"], ["c2"]), task("c2", ["x"], ["c1"])]).writeConflicts[0]).toMatchObject({ relation: "ordered" });
    expect(computeWriteOverlaps([task("m1", ["src/", "docs/"]), task("m2", ["src/x", "docs/y"])]).writeConflicts.map((group) => group.key)).toEqual(["docs/", "src/"]);
    expect(parseWriteKeys(["x".repeat(161)])).toBeUndefined();
    expect(parseWriteKeys(Array.from({ length: 33 }, (_, i) => `k${i}`))).toBeUndefined();
    const before = await readFile(teamFile(deps.stateRoot, "default"), "utf8");
    for (const writeKeys of [Array.from({ length: 33 }, (_, i) => `k${i}`), [""], ["a\nb"], ["x".repeat(161)]]) {
      const res = await core.xc_dispatch({ to: "b", title: "bad", prompt: "bad", writeKeys }, "conn-a");
      expect(payloadOf(res).error).toBe("invalid_write_keys");
    }
    expect(await readFile(teamFile(deps.stateRoot, "default"), "utf8")).toBe(before);
    const team = (await readTeam(deps.stateRoot, "default"))!;
    team.tasks.push(task("legacy", ["ok", 7]), task("valid-old", ["Docs/A.md"]), task("dups", ["a", "a"]));
    await writeTeam(deps.stateRoot, team);
    const reread = (await readTeam(deps.stateRoot, "default"))!;
    expect(reread.tasks.find((row) => row.id === "legacy")!.writeKeys).toBeUndefined();
    expect(reread.tasks.find((row) => row.id === "valid-old")!.writeKeys).toEqual(["Docs/A.md"]);
    expect(reread.tasks.find((row) => row.id === "dups")!.writeKeys).toEqual(["a"]);
    expect(await overview()).toMatchObject({ writeConflicts: [], undeclaredCount: 1 });
    expect(DispatchShape.writeKeys.description).toContain("不构成排他或所有权保证");
    expect(DispatchShape.writeKeys.description).toContain("src/App.ts");
    expect(DispatchShape.writeKeys.description).not.toMatch("可安全并行|已获得所有权");
    const registry = new Map<string, { description: string }>();
    const server = { tool: vi.fn() } as unknown as Parameters<typeof registerTaskTools>[0];
    registerTaskTools(server, deps, core, registry as unknown as Parameters<typeof registerTaskTools>[3]);
    registerOverviewTools(server, deps, core, registry as unknown as Parameters<typeof registerOverviewTools>[3]);
    expect(registry.get("xc_dispatch")!.description).toContain("path-segment");
    expect(registry.get("xc_overview")!.description).toContain("path-segment");
    await dispatch("a", "b", "empty-keys", []);
    expect((await readTeam(deps.stateRoot, "default"))!.tasks.find((row) => row.title === "empty-keys")!.writeKeys).toBeUndefined();
  });
  it("300 tasks by 32 keys stay within the lock-friendly budget", () => {
    const keys = Array.from({ length: 32 }, (_, j) => `resource/key-${j}`);
    const tasks = Array.from({ length: 300 }, (_, i) => task(`perf-${i}`, keys));
    const started = performance.now();
    expect(computeWriteOverlaps(tasks).writeConflicts).toHaveLength(32);
    const elapsed = performance.now() - started;
    console.info(`性能用例 300x32: ${elapsed.toFixed(1)} ms`);
    expect(elapsed).toBeLessThan(2000);
  });
  it("no declarations preserve the pre-change tight-budget team output", async () => {
    const team = (await readTeam(deps.stateRoot, "default"))!;
    for (let i = 0; i < 30; i += 1) team.tasks.push(task(`budget-${i}`));
    await writeTeam(deps.stateRoot, team);
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    deps.env.XC_INJECT_TOTAL_CHARS = "1400";
    deps.env.XC_INJECT_ITEM_CHARS = "100";
    const current = await handleOverview(deps, { view: "team" }, "ghost");
    deps.env.XC_INJECT_TOTAL_CHARS = "1398"; // 旧实现无条件多扣 2 字符，等价于新实现少 2 字符预算。
    const baseline = await handleOverview(deps, { view: "team" }, "ghost");
    const boardText = (result: typeof current): string => (result.content[0] as { text: string }).text
      .split("\n").filter((line) => !line.trimStart().startsWith("capacity:")).join("\n").replace("1398 字符", "1400 字符");
    expect(boardText(current)).toBe(boardText(baseline));
    expect((payloadOf(current) as P).tasks).toEqual((payloadOf(baseline) as P).tasks);
    vi.restoreAllMocks();
  });
  it("overview computes the full board before budget trimming and discloses omissions", async () => {
    const team = (await readTeam(deps.stateRoot, "default"))!;
    for (let i = 0; i < 20; i += 1) team.tasks.push(task(`t${i}`, [`key${i}`]), task(`u${i}`, [`key${i}`]));
    await writeTeam(deps.stateRoot, team);
    deps.env.XC_INJECT_TOTAL_CHARS = "800";
    deps.env.XC_INJECT_ITEM_CHARS = "100";
    const payload = await overview();
    expect(payload.writeConflicts).toHaveLength(1);
    expect(payload.writeConflictsOmitted).toBe(19);
    expect(payload.undeclaredCount).toBe(0);
  });
  it("concurrent dispatches converge, and both idempotent receipts disclose the peer", async () => {
    const results = await Promise.all([dispatch("a", "b", "left", ["same"]), dispatch("b", "c", "right", ["same"])]);
    const ids = results.map((res) => res.taskId);
    expect(new Set(ids).size).toBe(2);
    const left = await dispatch("a", "b", "left", ["same"]);
    const right = await dispatch("b", "c", "right", ["same"]);
    expect(left.writeOverlap).toEqual([{ key: "same", withTask: ids[1], relation: "overlap" }]);
    expect(right.writeOverlap).toEqual([{ key: "same", withTask: ids[0], relation: "overlap" }]);
    expect((await dispatch("a", "b", "left")).writeOverlap).toEqual(left.writeOverlap);
    expect((await readTeam(deps.stateRoot, "default"))!.tasks).toHaveLength(2);
    expect((await overview()).writeConflicts).toEqual([{ key: "same", taskIds: [...ids].sort(), relation: "overlap" }]);
  });
});
