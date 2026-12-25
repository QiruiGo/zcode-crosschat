import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToolCore, type ToolDeps } from "./core.js";
import { DispatchShape, registerTaskTools } from "./tools-tasks.js";
import { handleOverview, registerOverviewTools } from "./tools-overview.js";
import { payloadOf } from "./protocol.js";
import { statusTaskRowText } from "./render.js";
import { readTeam, releaseUnclaimedTask, writeTeam } from "../core/teamstate.js";
import { computeWriteOverlaps, dispatchWriteOverlaps, parseWriteKeys } from "../core/write-overlap.js";
import { callToolWithWire, connectToolClient } from "../test-setup/mcp-client.js";
import { writeSession } from "../core/registry.js";
import { inboxFile, teamFile } from "../core/paths.js";
import type { Task } from "../core/types.js";
vi.mock("../core/capacity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/capacity.js")>();
  return {
    ...actual,
    sampleCapacity: async () => ({
      sampledAt: 1_700_000_000_000, totalBytes: 1024, freeBytes: 512, watermark: 0.5,
      steadyTreeBytes: null, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: "cim-unavailable",
    }),
  };
});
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
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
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
function compareCodeUnits(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0 }
function referenceWriteOverlaps(tasks: readonly Task[]): Array<{ key: string; relation: "overlap" | "ordered"; taskIds: string[]; taskIdsOmitted: number; pairs: Array<[string, string]>; pairsOmitted: number }> {
  const active = tasks.filter((row) => ["pending", "claimed", "in_progress", "blocked"].includes(row.status) && Array.isArray(row.writeKeys));
  const groups = new Map<string, { key: string; relation: "overlap" | "ordered"; taskIds: Set<string>; pairs: Array<[string, string]> }>();
  const sorted = [...active].sort((a, b) => compareCodeUnits(a.id, b.id));
  const reaches = (from: string, to: string): boolean => {
    const pending = [from];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const row of active) if (row.dependsOn.includes(id)) pending.push(row.id);
    }
    return false;
  };
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const left = sorted[i]!;
      const right = sorted[j]!;
      const keys = new Set<string>();
      for (const rawLeft of left.writeKeys!) for (const rawRight of right.writeKeys!) {
        const x = rawLeft.trim().replaceAll("\\", "/").toLowerCase();
        const y = rawRight.trim().replaceAll("\\", "/").toLowerCase();
        const a = x.replace(/\/+$/, "");
        const b = y.replace(/\/+$/, "");
        if (a === b) keys.add(x.length === y.length ? (x < y ? x : y) : (x.length < y.length ? x : y));
        else if (a.startsWith(`${b}/`)) keys.add(y);
        else if (b.startsWith(`${a}/`)) keys.add(x);
      }
      const relation = reaches(left.id, right.id) || reaches(right.id, left.id) ? "ordered" : "overlap";
      for (const key of keys) {
        const id = `${key}\u0000${relation}`;
        const group = groups.get(id) ?? { key, relation, taskIds: new Set<string>(), pairs: [] };
        group.taskIds.add(left.id); group.taskIds.add(right.id); group.pairs.push([left.id, right.id]);
        groups.set(id, group);
      }
    }
  }
  return [...groups.values()].sort((a, b) => compareCodeUnits(a.key, b.key) || compareCodeUnits(a.relation, b.relation)).map((group) => ({
    key: group.key, relation: group.relation, taskIds: [...group.taskIds].sort(compareCodeUnits).slice(0, 8),
    taskIdsOmitted: Math.max(0, group.taskIds.size - 8), pairs: group.pairs.slice(0, 64),
    pairsOmitted: group.pairs.length - Math.min(group.pairs.length, 64),
  }));
}

describe("write resource declarations", () => {
  it("exact and ancestor matches compose identically in team and dispatch receipts", () => {
    const nested = task("a", ["src", "src/a"]);
    const root = task("b", ["src/"]);
    const expected = referenceWriteOverlaps([nested, root]);
    expect(expected.map((group) => group.key)).toEqual(["src", "src/"]);
    for (const tasks of [[nested, root], [root, nested], [task("a", ["src/"]), task("b", ["src", "src/a"])]]) {
      const team = computeWriteOverlaps(tasks);
      expect(team.writeConflicts).toEqual(expected);
      for (const current of tasks) {
        const receipt = dispatchWriteOverlaps(tasks, current.id).writeOverlap;
        const other = tasks.find((row) => row.id !== current.id)!;
        expect(receipt).toEqual(expected.map((group) => ({ key: group.key, withTask: other.id, relation: "overlap" })));
      }
    }
  });

  it("multi-slash ancestor keys win over shorter descendant spellings in both views", () => {
    for (const [ancestor, descendant] of [["src/////", "src/a"], ["src//", "src/-"]]) {
      for (const [leftId, rightId] of [["a", "b"], ["b", "a"]]) {
        const tasks = [task(leftId, [ancestor]), task(rightId, [descendant])];
        const team = computeWriteOverlaps(tasks).writeConflicts;
        expect(team.map((group) => group.key)).toEqual([ancestor]);
        for (const current of tasks) {
          const receipt = dispatchWriteOverlaps(tasks, current.id).writeOverlap;
          expect(receipt.map((row) => row.key)).toEqual([ancestor]);
        }
        expect(computeWriteOverlaps([...tasks].reverse()).writeConflicts).toEqual(team);
      }
    }
  });

  it("nested chains count every independently matching key pair", () => {
    const chain = Array.from({ length: 30 }, (_, i) => `root/${Array.from({ length: i + 1 }, (_, j) => `a${j}`).join("/")}`);
    const tasks = [...chain.map((key, i) => task(`plain-${i}`, [key])), ...chain.map((key, i) => task(`slash-${i}`, [key.toUpperCase().replaceAll("/", "\\") + "\\"]))];
    const reference = referenceWriteOverlaps(tasks);
    expect(reference.reduce((sum, group) => sum + group.pairs.length + group.pairsOmitted, 0)).toBe(1770);
    expect(computeWriteOverlaps(tasks).writeConflicts).toEqual(reference);
  });

  it("fixed-seed random declarations match exhaustive reference in every task order", () => {
    let seed = 0x5eed;
    const random = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x1_0000_0000; };
    const pool = ["src", "src/", "SRC", "src/////", "src//", "src/-", "src/a", "src/a/", "src/a/b", "src/ab", "docs", "docs/////x", "docs/x", "docs\\x\\"];
    const ids = ["z", "a10", "a2", "m", "A", "_", "a1", "b"];
    for (let round = 0; round < 20; round += 1) {
      const tasks = Array.from({ length: 8 }, (_, i) => task(ids[(i + round) % ids.length]!, Array.from({ length: 4 }, () => pool[Math.floor(random() * pool.length)]!),
        i > 0 && random() < 0.35 ? [ids[(i - 1 + round) % ids.length]!] : []));
      const reference = referenceWriteOverlaps(tasks);
      const expected = JSON.stringify({ writeConflicts: reference, undeclaredCount: 0 });
      expect(JSON.stringify(computeWriteOverlaps(tasks))).toBe(expected);
      for (let i = tasks.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [tasks[i], tasks[j]] = [tasks[j]!, tasks[i]!];
      }
      expect(JSON.stringify(computeWriteOverlaps(tasks))).toBe(expected);
      for (const current of tasks) {
        const result = dispatchWriteOverlaps(tasks, current.id);
        const expectedReceipt = reference.flatMap((group) => group.pairs
          .filter((pair) => pair.includes(current.id)).map((pair) => `${group.key}|${pair.find((id) => id !== current.id)}|${group.relation}`))
          .sort((a, b) => {
            const [ak, at, ar] = a.split("|");
            const [bk, bt, br] = b.split("|");
            return compareCodeUnits(ak!, bk!) || compareCodeUnits(at!, bt!) || compareCodeUnits(ar!, br!);
          });
        expect(result.writeOverlap.map((row) => `${row.key}|${row.withTask}|${row.relation}`)).toEqual(expectedReceipt.slice(0, 32));
        expect(result.writeOverlapOmitted).toBe(Math.max(0, expectedReceipt.length - 32));
      }
    }
  });

  it("same key on different recipients hints once; repeated overview is byte/read stable", async () => {
    const first = await dispatch("a", "b", "one", ["Docs/A.md"]);
    const second = await dispatch("a", "c", "two", ["docs/a.md"]);
    expect(first.writeOverlap).toBeUndefined();
    expect(second.writeOverlap).toEqual([{ key: "docs/a.md", withTask: first.taskId, relation: "overlap" }]);
    expect(second).not.toHaveProperty("declarationMismatch");
    expect((await overview()).writeConflicts).toEqual([{ key: "docs/a.md", taskIds: [first.taskId, second.taskId].sort(), relation: "overlap", taskIdsOmitted: 0, pairs: [[first.taskId, second.taskId]], pairsOmitted: 0 }]);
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
    expect((await overview()).writeConflicts).toContainEqual({ key: "src/", taskIds: [a.taskId, c.taskId, d.taskId].sort(), relation: "overlap", taskIdsOmitted: 0, pairs: [[a.taskId, d.taskId], [c.taskId, d.taskId]], pairsOmitted: 0 });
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
    const tasks = [task("old"), task("bad", "src/"), task("partial", ["src/", 3]), task("ctrl", ["a\nb"]), task("root", ["/"]), task("valid", ["src/"])];
    expect(computeWriteOverlaps(tasks)).toEqual({ writeConflicts: [], undeclaredCount: 5 });
    expect(parseWriteKeys([" a ", "a", "b"])).toEqual(["a", "b"]);
    expect(parseWriteKeys([])).toBeUndefined();
    for (const rootKey of ["/", "//", "\\"]) expect(parseWriteKeys([rootKey])).toBeUndefined();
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
    for (const writeKeys of [Array.from({ length: 33 }, (_, i) => `k${i}`), [""], ["a\nb"], ["/"], ["//"], ["\\"], ["x".repeat(161)]]) {
      const res = await core.xc_dispatch({ to: "b", title: "bad", prompt: "bad", writeKeys }, "conn-a");
      expect(payloadOf(res).error).toBe("invalid_write_keys");
    }
    expect(await readFile(teamFile(deps.stateRoot, "default"), "utf8")).toBe(before);
    const team = (await readTeam(deps.stateRoot, "default"))!;
    team.tasks.push(task("legacy", ["ok", 7]), task("legacy-root", ["ok", "//"]), task("valid-old", ["Docs/A.md"]), task("dups", ["a", "a"]));
    await writeTeam(deps.stateRoot, team);
    const reread = (await readTeam(deps.stateRoot, "default"))!;
    expect(reread.tasks.find((row) => row.id === "legacy")!.writeKeys).toBeUndefined();
    expect(reread.tasks.find((row) => row.id === "legacy-root")!.writeKeys).toBeUndefined();
    expect(reread.tasks.find((row) => row.id === "valid-old")!.writeKeys).toEqual(["Docs/A.md"]);
    expect(reread.tasks.find((row) => row.id === "dups")!.writeKeys).toEqual(["a"]);
    expect(await overview()).toMatchObject({ writeConflicts: [], undeclaredCount: 2 });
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
  it("matching is byte-identical across task orders, including nested resources", () => {
    const tasks = [task("a", ["src", "src/a"]), task("b", ["src/a/b"]), task("c", ["src/a/b/c"]), task("d", ["docs"])];
    const expected = JSON.stringify(computeWriteOverlaps(tasks));
    expect(computeWriteOverlaps(tasks.slice(0, 2)).writeConflicts.map((group) => group.key)).toEqual(["src", "src/a"]);
    expect(JSON.parse(expected).writeConflicts.map((group: P) => group.key)).toEqual(["src", "src/a", "src/a/b"]);
    for (let i = 0; i < tasks.length; i += 1) {
      for (let j = i + 1; j < tasks.length; j += 1) {
        const swapped = [...tasks];
        [swapped[i], swapped[j]] = [swapped[j]!, swapped[i]!];
        expect(JSON.stringify(computeWriteOverlaps(swapped))).toBe(expected);
        expect(JSON.stringify(computeWriteOverlaps([...swapped].reverse()))).toBe(expected);
      }
    }
    expect(JSON.stringify(dispatchWriteOverlaps(tasks, "b"))).toBe(JSON.stringify(dispatchWriteOverlaps([...tasks].reverse(), "b")));
  });

  it("2000 same-key tasks count every pair while retaining at most 64 and bounded dedup state", () => {
    const tasks = Array.from({ length: 2000 }, (_, i) => task(`t${i}`, ["same"]));
    let peakPairsTracked = 0;
    let progressCalls = 0;
    const result = computeWriteOverlaps(tasks, (stats) => { progressCalls += 1; peakPairsTracked = Math.max(peakPairsTracked, stats.pairIdsTracked); });
    expect(progressCalls).toBe(2000);
    expect(result.writeConflicts).toHaveLength(1);
    expect(result.writeConflicts[0]).toMatchObject({ pairsOmitted: 1998936, taskIdsOmitted: 1992 });
    expect(result.writeConflicts[0]!.pairs.length + result.writeConflicts[0]!.pairsOmitted).toBe(1_999_000);
    expect(result.writeConflicts[0]!.pairs).toHaveLength(64);
    expect(result.writeConflicts[0]!.taskIds).toHaveLength(8);
    expect(peakPairsTracked).toBeGreaterThan(0);
    expect(peakPairsTracked).toBeLessThan(2_000);
  });

  it("protocol documents order independence and the bounded pair accounting", async () => {
    const protocol = await readFile(new URL("../../../docs/PROTOCOL.md", import.meta.url), "utf8");
    expect(protocol).toContain("结果与任务遍历顺序无关");
    expect(protocol).toContain("计算只保留当前任务的局部去重状态并累计真实对数");
    expect(protocol).toContain("writeOverlapWarning");
    expect(protocol).toContain("WARNING write overlap unavailable");
    expect(protocol).toContain("派生失败不改变已提交的任务、声明与投递事实");
    expect(protocol).toContain("一方路径覆盖另一方时统一报告祖先一方声明的键");
  });

  it("300 tasks by 32 keys stay within the lock-friendly budget", () => {
    const keys = Array.from({ length: 32 }, (_, j) => `resource/key-${j}`);
    const tasks = Array.from({ length: 300 }, (_, i) => task(`perf-${i}`, keys));
    const samples: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      expect(computeWriteOverlaps(tasks).writeConflicts).toHaveLength(32);
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    const elapsed = samples[1]!;
    console.info(`性能用例 300x32 中位数: ${elapsed.toFixed(1)} ms`);
    expect(elapsed).toBeLessThan(5_000);
  });
  it("no declarations preserve the HEAD golden overview and dispatch bytes", async () => {
    const fixed = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(fixed);
    for (const name of ["a", "b", "c"]) {
      await writeSession(deps.stateRoot, { sessionId: `sess-${name}`, cwd: root, startedAt: fixed, lastSeen: fixed });
    }
    const team = (await readTeam(deps.stateRoot, "default"))!;
    for (const member of team.members) member.lastSeen = fixed;
    const golden = JSON.parse(await readFile(new URL("./write-overlap-golden.json", import.meta.url), "utf8")) as {
      dispatchEra: string; expectedTaskCount: number; expectedShown: number;
    };
    expect(Object.keys(golden).sort()).toEqual(["dispatchEra", "expectedShown", "expectedTaskCount"]);
    team.era = golden.dispatchEra;
    for (let i = 0; i < 30; i += 1) team.tasks.push({ ...task(`budget-${i}`), createdAt: fixed, updatedAt: fixed });
    await writeTeam(deps.stateRoot, team);
    deps.env.XC_INJECT_TOTAL_CHARS = "1400";
    deps.env.XC_INJECT_ITEM_CHARS = "100";
    const overview = await handleOverview(deps, { view: "team" }, "ghost");
    const dispatch = await core.xc_dispatch({ to: "b", title: "golden", prompt: "golden" }, "conn-a");
    const normalize = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, row) => _key === "messageId" ? "<messageId>" : row));
    const overviewPayload = payloadOf(overview) as P;
    const dispatchPayload = normalize(payloadOf(dispatch)) as P;
    expect(overviewPayload.boardTruncated).toMatchObject({ shown: golden.expectedShown, total: golden.expectedTaskCount });
    expect(overviewPayload.tasks).toHaveLength(golden.expectedShown);
    expect(overviewPayload).not.toHaveProperty("writeConflicts");
    expect(dispatchPayload.taskId).toMatch(new RegExp(`^${golden.dispatchEra}-t1$`));
    expect(dispatchPayload).toMatchObject({ status: "pending", delivered: "mailbox" });
    expect(dispatchPayload).not.toHaveProperty("writeOverlap");
    expect(dispatchPayload).not.toHaveProperty("writeOverlapOmitted");
  });
  it("small declaration budgets preserve member and observation shapes", async () => {
    const team = (await readTeam(deps.stateRoot, "default"))!;
    team.tasks.push({ ...task("shape", ["same"]), createdAt: Date.now(), updatedAt: Date.now() });
    await writeTeam(deps.stateRoot, team);
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    deps.env.XC_INJECT_TOTAL_CHARS = "2000";
    deps.env.XC_INJECT_ITEM_CHARS = "100";
    const declaredResult = await handleOverview(deps, { view: "team" }, "ghost");
    const declared = payloadOf(declaredResult) as P;
    const declaredText = (declaredResult.content[0] as { text: string }).text;
    const reread = (await readTeam(deps.stateRoot, "default"))!;
    delete reread.tasks.find((row) => row.id === "shape")!.writeKeys;
    await writeTeam(deps.stateRoot, reread);
    const baseline = await overview();
    const baselineResult = await handleOverview(deps, { view: "team" }, "ghost");
    const baselineText = (baselineResult.content[0] as { text: string }).text;
    expect(declared.members).toEqual(baseline.members);
    for (const key of ["liveness", "duties", "headlessTurns", "stalled", "capacity", "offlineMembers", "wake"]) {
      expect(declared[key], key).toEqual(baseline[key]);
    }
    const withoutWriteLine = (text: string): string => text.split("\n").filter((line) => !line.startsWith("Write declarations:")).join("\n");
    expect(withoutWriteLine(declaredText)).toBe(withoutWriteLine(baselineText));
  });

  it("ended declarations do not attach a write section to an undeclared team", async () => {
    const team = (await readTeam(deps.stateRoot, "default"))!;
    team.tasks.push(task("ended", ["old/resource"], [], "completed"));
    await writeTeam(deps.stateRoot, team);
    const result = await handleOverview(deps, { view: "team" }, "ghost");
    expect(payloadOf(result)).not.toHaveProperty("writeConflicts");
    expect((result.content[0] as { text: string }).text).not.toContain("Write declarations:");
  });

  it("overview gives the task board priority and discloses budget-omitted groups", async () => {
    const team = (await readTeam(deps.stateRoot, "default"))!;
    for (let i = 0; i < 20; i += 1) team.tasks.push(task(`t${i}`, [`key${i}`]), task(`u${i}`, [`key${i}`]));
    await writeTeam(deps.stateRoot, team);
    deps.env.XC_INJECT_TOTAL_CHARS = "800";
    deps.env.XC_INJECT_ITEM_CHARS = "100";
    const payload = await overview();
    expect(payload.tasks.length).toBeGreaterThan(0);
    expect(payload.writeConflictsOmitted).toBe(20);
    expect(payload.undeclaredCount).toBe(0);
  });
  it("dispatch receipts contain only true pairs involving the current task", () => {
    const a = task("a", ["src"]);
    const b = task("b", ["src/b"]);
    const c = task("c", ["src/c"]);
    const computed = computeWriteOverlaps([a, b, c]).writeConflicts[0]!;
    expect(computed.taskIds).toEqual(["a", "b", "c"]);
    expect(computed.pairs).toEqual([["a", "b"], ["a", "c"]]);
    expect(dispatchWriteOverlaps([a, b, c], "c").writeOverlap).toEqual([{ key: "src", withTask: "a", relation: "overlap" }]);
  });

  it("repeated multi-key matches count each task pair once per group", () => {
    for (const keys of [["src/a.ts", "src/", "SRC/A.TS"], ["src/", "src"]]) {
      const group = computeWriteOverlaps([task("a", keys), task("b", keys)]).writeConflicts
        .find((row) => row.key === "src/")!;
      expect(group.pairs).toEqual([["a", "b"]]);
      expect(group.pairsOmitted).toBe(0);
    }
    const nested = computeWriteOverlaps([task("a", ["src"]), task("b", ["src/x", "src/y"])]).writeConflicts[0]!;
    expect(nested.pairs).toEqual([["a", "b"]]);
    expect(nested.pairsOmitted).toBe(0);
  });

  it("a dependency pair is not also reported as an unordered overlap", () => {
    const tasks = [task("a", ["x"]), task("b", ["x"], ["a"]), task("c", ["x"])];
    const groups = computeWriteOverlaps(tasks).writeConflicts;
    expect(groups.find((group) => group.relation === "ordered")!.pairs).toEqual([["a", "b"]]);
    expect(groups.find((group) => group.relation === "overlap")!.pairs).toEqual([["a", "c"], ["b", "c"]]);
    expect(dispatchWriteOverlaps(tasks, "b").writeOverlap).toEqual([
      { key: "x", withTask: "a", relation: "ordered" },
      { key: "x", withTask: "c", relation: "overlap" },
    ]);
  });

  it("real MCP calls cover invalid inputs, byte stability, and omission wiring", async () => {
    const names = ["a", "b", "c"];
    const readBytes = async (): Promise<Array<Buffer | null>> => Promise.all([
      readFile(teamFile(deps.stateRoot, "default")).catch(() => null),
      ...names.map((name) => readFile(inboxFile(deps.stateRoot, "default", name)).catch(() => null)),
    ]);
    const before = await readBytes();
    const connection = await connectToolClient(deps, { transportSessionId: "conn-a" });
    try {
      for (const writeKeys of [
        Array.from({ length: 33 }, (_, i) => `k${i}`), [""], ["a\nb"], ["/"], ["//"], ["\\"], ["ok", "//"],
      ]) {
        const result = await callToolWithWire(connection, "xc_dispatch", { to: "b", title: "bad", prompt: "bad", writeKeys });
        expect(result.result.isError).toBe(true);
        expect(payloadOf(result.result).error).toBe("invalid_write_keys");
        expect(await readBytes()).toEqual(before);
      }

      const wrongType = await callToolWithWire(connection, "xc_dispatch", { to: "b", title: "wrong-type", prompt: "bad", writeKeys: [7] });
      expect(wrongType.result.isError).toBe(true);
      expect(JSON.stringify(wrongType.result)).toMatch(/Input validation error|Invalid params|writeKeys|string/i);
      expect(await readBytes()).toEqual(before);

      const team = (await readTeam(deps.stateRoot, "default"))!;
      for (let i = 0; i < 40; i += 1) team.tasks.push(task(`cap-${i}`, ["same"]));
      await writeTeam(deps.stateRoot, team);
      const capped = await callToolWithWire(connection, "xc_dispatch", { to: "b", title: "capped", prompt: "ok", writeKeys: ["same"] });
      const cappedPayload = payloadOf(capped.result) as P;
      expect(capped.result.isError).toBeUndefined();
      expect(cappedPayload.writeOverlap).toHaveLength(32);
      expect(cappedPayload.writeOverlapOmitted).toBe(8);
      expect((capped.result.content[0] as { text: string }).text).toContain("omitted=8");

      const solo = await callToolWithWire(connection, "xc_dispatch", { to: "b", title: "solo", prompt: "ok", writeKeys: ["solo/key"] });
      const soloPayload = payloadOf(solo.result) as P;
      expect(soloPayload).not.toHaveProperty("writeOverlap");
      expect(soloPayload).not.toHaveProperty("writeOverlapOmitted");
      expect((solo.result.content[0] as { text: string }).text).not.toContain("Write declaration overlap");
    } finally { await connection.close(); }
  });

  it("undeclared dispatch skips overlap work and declared dispatch stays bounded", async () => {
    const keys = Array.from({ length: 32 }, (_, i) => `src/key-${i}`);
    const tasks = Array.from({ length: 300 }, (_, i) => task(`perf-${i}`, keys));
    tasks.push(...Array.from({ length: 50 }, (_, i) => task(`done-${i}`, keys, [`perf-${i}`], "completed")));
    tasks.push(task("new", undefined, ["done-0"]));
    const bareTasks = [tasks[tasks.length - 1]!, ...tasks.slice(0, -1)];
    const bareSamples: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      for (let i = 0; i < 5_000; i += 1) expect(dispatchWriteOverlaps(bareTasks, "new").writeOverlap).toEqual([]);
      bareSamples.push(performance.now() - started);
    }
    bareSamples.sort((a, b) => a - b);
    const bareElapsed = bareSamples[1]!;
    const declaredSamples: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      const started = performance.now();
      expect(dispatchWriteOverlaps(tasks, "perf-299").writeOverlap).toHaveLength(32);
      declaredSamples.push(performance.now() - started);
    }
    declaredSamples.sort((a, b) => a - b);
    const declaredElapsed = declaredSamples[2]!;
    console.info(`性能用例 5000 次无声明中位数: ${bareElapsed.toFixed(1)} ms; 300x32 声明派单中位数: ${declaredElapsed.toFixed(1)} ms`);
    expect(bareElapsed).toBeLessThan(250);
    expect(declaredElapsed).toBeLessThan(500);

    const team = (await readTeam(deps.stateRoot, "default"))!;
    team.tasks.push(...tasks.filter((row) => row.status === "pending").map((row) => ({ ...row, id: `board-${row.id}` })));
    await writeTeam(deps.stateRoot, team);
    const dispatchSamples: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      for (let i = 0; i < 20; i += 1) await dispatch("a", "b", `bare-${round}-${i}`);
      dispatchSamples.push(performance.now() - started);
    }
    dispatchSamples.sort((a, b) => a - b);
    const dispatchElapsed = dispatchSamples[1]!;
    console.info(`性能用例 300 开放任务连续 20 次无声明派单中位数: ${dispatchElapsed.toFixed(1)} ms`);
    expect(dispatchElapsed).toBeLessThan(5_000);
  });

  it("dispatch and team groups cap large pair sets and disclose omissions", () => {
    const tasks = Array.from({ length: 40 }, (_, i) => task(`t${i}`, ["same"]));
    const dispatched = dispatchWriteOverlaps(tasks, "t39");
    expect(dispatched.writeOverlap).toHaveLength(32);
    expect(dispatched.writeOverlapOmitted).toBe(7);
    const group = computeWriteOverlaps(tasks).writeConflicts[0]!;
    expect(group.taskIds).toHaveLength(8);
    expect(group.taskIdsOmitted).toBe(32);
    expect(group.pairs).toHaveLength(64);
    expect(group.pairsOmitted).toBe(716);
  });

  it("a no-overlap declaration line is visible and included in the budget", async () => {
    const team = (await readTeam(deps.stateRoot, "default"))!;
    team.tasks.push({ ...task("solo", ["solo/key"]), createdAt: Date.now(), updatedAt: Date.now() });
    await writeTeam(deps.stateRoot, team);
    deps.env.XC_INJECT_TOTAL_CHARS = "800";
    deps.env.XC_INJECT_ITEM_CHARS = "100";
    const result = await handleOverview(deps, { view: "team" }, "ghost");
    const payload = payloadOf(result) as P;
    const text = (result.content[0] as { text: string }).text;
    const writeLine = text.split("\n").find((line) => line.startsWith("Write declarations:"))!;
    expect(writeLine).toContain("(no overlap)");
    expect(payload.tasks).toHaveLength(1);
    const budgetedCost = statusTaskRowText((payload.tasks as P[])[0] as Parameters<typeof statusTaskRowText>[0]).length
      + JSON.stringify((payload.tasks as P[])[0]).length + writeLine.length
      + JSON.stringify({ writeConflicts: [], undeclaredCount: 0 }).length;
    expect(budgetedCost).toBeLessThanOrEqual(800);
  });

  it("300 same-key tasks keep the board visible under an 800-character budget", async () => {
    const team = (await readTeam(deps.stateRoot, "default"))!;
    for (let i = 0; i < 300; i += 1) team.tasks.push({ ...task(`t${i}`, ["same"]), createdAt: Date.now(), updatedAt: Date.now() });
    await writeTeam(deps.stateRoot, team);
    deps.env.XC_INJECT_TOTAL_CHARS = "800";
    deps.env.XC_INJECT_ITEM_CHARS = "100";
    const result = await handleOverview(deps, { view: "team" }, "ghost");
    const payload = payloadOf(result) as P;
    const text = (result.content[0] as { text: string }).text;
    expect(payload.tasks.length).toBeGreaterThan(0);
    expect(payload.boardTruncated).toBeDefined();
    expect(payload.writeConflictsOmitted).toBe(1);
    const writeLine = text.split("\n").find((line) => line.startsWith("Write declarations:"))!;
    expect(writeLine).toContain("(omitted by budget)");
    expect(writeLine).toContain("omitted=1");
    const budgetedCost = (payload.tasks as P[]).reduce((sum, row) => sum + statusTaskRowText(row as Parameters<typeof statusTaskRowText>[0]).length + JSON.stringify(row).length, 0)
      + writeLine.length + JSON.stringify({ writeConflicts: payload.writeConflicts, undeclaredCount: payload.undeclaredCount, writeConflictsOmitted: 1 }).length;
    expect(budgetedCost).toBeLessThanOrEqual(800);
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
    expect((await overview()).writeConflicts).toEqual([{ key: "same", taskIds: [...ids].sort(), relation: "overlap", taskIdsOmitted: 0, pairs: [[...ids].sort()], pairsOmitted: 0 }]);
  });
});
