/**
 * v0.8.0 A1（DESIGN-V0.8.md §3 / §8 AC1/AC6）：`xc_team({action:"checkpoint"})` 工具层单测。
 *
 * 临时 stateRoot 端到端（磁盘真源）：
 * - 文件存在 + 七章在场 + front-matter 7 键 + payload 键集；
 * - 21 份后恰 20 份（滚动）——每次调用各得一份文件（同毫秒进位）；
 * - `checkpoint_write_failed` 路径（不假装落盘）+ 无 team → `no_team` + 未注册 → `not_registered`；
 * - 成员不在花名册仍可写（身份章如实记 (not on roster)）；
 * - 未读只抄索引 + `tool_request` 帧遮蔽；审计事件 `checkpoint` / `checkpoint-write-failed`；
 * - 模型可见面双面同步：工具级 describe 与 `note` 字段级 describe 都覆盖 checkpoint；
 * - 工具面不新增：注册器只注册 xc_team 一个工具（精确集合 = 恰 10 由 legacy-removal.test.ts 断言）；
 * - 未知 action 走 zod 拒（`action:"checkpoint"` 之外的拼写错值）。
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { payloadOf } from "./protocol.js";
import { handleTeam, registerTeamTools, TeamShape, type ToolDepsLike } from "./tools-team.js";
import { identityStore, type BoundIdentity } from "./identity.js";
import { appendMailbox, createMessage } from "../core/mailbox.js";
import { engineLogFile, lockFile, teamLockNames } from "../core/paths.js";
import { newTeamState, readTeam, writeTeam } from "../core/teamstate.js";
import type { Task, TeamMember, TeamState } from "../core/types.js";
import type { ToolDeps } from "./core.js";
import * as worktree from "../core/worktree.js";
import * as mailbox from "../core/mailbox.js";
import * as capacity from "../core/capacity.js";
import * as checkpoint from "../core/checkpoint.js";

let workDir: string;
let stateRoot: string;
let deps: ToolDeps;

/** 容量颜色钉成 GREEN（env 注入：三条 red 规则都不命中），让断言确定。 */
const GREEN_ENV = {
  XC_MEM_WARN_WATERMARK: "0.0000001",
  XC_MEM_SESSION_LIMIT_BYTES: "999999999999",
  XC_TURN_ESTIMATE_BYTES: "1",
};

const MIN = 60_000;
const T0 = Date.now();

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "xc-team-checkpoint-"));
  stateRoot = join(workDir, ".crosschat");
  // peer 根钉到临时目录，检查点工具不读写宿主真实注册表。
  deps = { stateRoot, workspace: workDir, env: { XC_MESSAGING_DIR: join(workDir, "peer-root"), ...GREEN_ENV } };
});

afterEach(async () => {
  vi.restoreAllMocks();
  identityStore.bind("__discard__", bindIdentity("ghost", "sess-ghost")); // 防 require 泄漏到断言外
  await rm(workDir, { recursive: true, force: true });
});

function bindIdentity(name: string, sessionId: string): BoundIdentity {
  return {
    sessionKey: `${sessionId}:${name}`,
    teamId: "default",
    name,
    agentKey: name,
    sessionId,
    role: "peer" as const,
    boundAt: Date.now(),
  };
}

function member(key: string, overrides: Partial<TeamMember> = {}): TeamMember {
  return {
    key,
    sessionId: `sess-${key}`,
    role: "worker",
    joinedAt: T0 - 120 * MIN,
    lastSeen: T0 - MIN,
    state: "ready",
    identity: "engine",
    ...overrides,
  };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "86e8b61a-t1",
    title: "落盘脚本改造",
    prompt: "p",
    dependsOn: [],
    status: "in_progress",
    assignee: "alice",
    attempt: 2,
    attemptId: "att-2",
    createdBy: "lead",
    createdAt: T0 - 60 * MIN,
    updatedAt: T0 - 20 * MIN,
    lastProgressTs: T0 - 20 * MIN,
    result: null,
    error: null,
    evidence: [],
    history: [{ ts: T0 - 20 * MIN, event: "report", by: "alice" }],
    ...overrides,
  };
}

async function seedTeam(tasks: Task[] = [], members: TeamMember[] = []): Promise<TeamState> {
  const team = newTeamState({ teamId: "default", name: "default", founderKey: "lead", founder: member("lead"), now: T0 });
  team.leadKey = "lead";
  team.members.push(member("alice"), member("bob"), ...members);
  team.tasks = tasks;
  await writeTeam(stateRoot, team);
  return team;
}

async function engineEvents(): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await readFile(engineLogFile(stateRoot), "utf8");
    return raw.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function bind(name: string, conn: string): void {
  identityStore.bind(conn, bindIdentity(name, `sess-${name}`));
}

// ---------------------------------------------------------------------------
describe("xc_team action=checkpoint：服务端落盘（临时 stateRoot 端到端）", () => {
  it("写盘成功：文件在场 + 七章 + front-matter 7 键 + payload 键集", async () => {
    await seedTeam([
      task({ id: "t-a1", status: "in_progress" }),
      task({ id: "t-b2", status: "blocked", blockedReason: "等审批文件", lastProgressTs: T0 - 200 * MIN, history: [{ ts: T0 - 200 * MIN, event: "report", by: "alice" }] }),
      task({ id: "t-c3", status: "pending", assignee: null, priority: "high", title: "补单测" }),
      task({ id: "t-done", status: "completed", assignee: "alice" }),
    ]);
    await appendMailbox(stateRoot, "default", "alice", createMessage("bob", "alice", "记得先落盘再压缩", { urgent: true }));
    await appendMailbox(stateRoot, "default", "alice", createMessage("carol", "alice", "文档我看完了"));
    await appendMailbox(stateRoot, "default", "alice", createMessage("lead", "alice", JSON.stringify({ type: "tool_request", tool: "xc_claim" })));
    bind("alice", "conn-alice");

    const res = await handleTeam(deps, { action: "checkpoint", note: "先落盘再压缩" }, "conn-alice");
    expect(res.isError).toBeUndefined();

    // 文本一行
    const line = res.content[0]!.text;
    expect(line).toMatch(/^Checkpoint written: .+\(\d+ bytes, 2 open task\(s\), 3 unread, capacity GREEN\)\.$/);

    // payload 键集（§3.4）
    const payload = payloadOf(res) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(
      ["bytes", "capacity", "createdAt", "path", "pruned", "tasks", "unread", "worktree"],
    );
    expect(payload["worktree"]).toEqual({ kind: "not-git" });
    expect(payload["tasks"]).toEqual([
      { taskId: "t-a1", status: "in_progress" },
      { taskId: "t-b2", status: "blocked" },
    ]);
    expect(payload["unread"]).toBe(3);
    expect(payload["capacity"]).toMatchObject({ level: "GREEN" });
    expect(typeof payload["bytes"]).toBe("number");

    // 磁盘真源：路径落在 checkpoints/<me>/，七章 + front-matter 7 键
    const path = String(payload["path"]);
    expect(path.startsWith(join(stateRoot, "checkpoints", "alice"))).toBe(true);
    expect(path.endsWith(".md")).toBe(true);
    const text = await readFile(path, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    const headings = text.split("\n").filter((l) => l.startsWith("## "));
    expect(headings).toEqual([
      "## 1. 身份",
      "## 2. 我的进行中任务（claimed / in_progress / blocked）",
      "## 3. 待领池（前 10，priority → createdAt）",
      "## 4. 最近 journal（每任务末 5 行 + 路径）",
      "## 5. 未读摘要（urgent 优先，最多 5 条）",
      "## 6. 建议下一步",
      "## 7. note",
    ]);
    const fm = text.slice(text.indexOf("---\n") + 4, text.indexOf("\n---"));
    expect(fm.split("\n").filter((l) => l.trim() !== "").map((l) => l.split(":")[0]))
      .toEqual(["agent", "team", "lead", "createdAt", "taskCounts", "unread", "capacity"]);
    expect(fm).toContain("taskCounts: {claimed:0, in_progress:1, blocked:1}");
    expect(fm).toContain("unread: 3");
    expect(fm).toContain("level: GREEN");
    // 章节内容：我的任务 / 待领池 / 未读索引 / note
    expect(text).toContain("| t-a1 | in_progress | 落盘脚本改造 | 2 | ");
    expect(text).toContain("（阻塞原因：等审批文件）");
    expect(text).toContain("| t-c3 | high | 补单测 | - |");
    expect(text).toContain("- [urgent] bob | 记得先落盘再压缩（");
    expect(text).toContain("| [tool_request 审批门控帧]（"); // 未读索引不进 tool_request 原文
    expect(text).toContain("- t-b2：blocked 超 200min → 处理阻塞原因（xc_team unblock）或 cancel");
    expect(text).toContain("先落盘再压缩"); // 第 7 章 note
    // 审计事件 checkpoint
    const events = await engineEvents();
    const checkpoint = events.find((e) => e["event"] === "checkpoint");
    expect(checkpoint).toMatchObject({ teamId: "default", agentKey: "alice", openTasks: 2, unread: 3, pruned: 0 });
  });

  it("git workspace adds chapter 8 and worktree JSON facts", async () => {
    const runGit = (args: string[]) => execFileSync("git", ["-C", workDir, ...args], { windowsHide: true, stdio: "ignore" });
    runGit(["init", "-b", "feat-x"]);
    await writeFile(join(workDir, ".gitignore"), ".crosschat/\npeer-root/\n");
    await writeFile(join(workDir, "tracked.txt"), "base\n");
    runGit(["add", "."]);
    runGit(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base"]);
    await seedTeam();
    await writeFile(join(workDir, "tracked.txt"), "changed\n");
    bind("alice", "conn-alice");
    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    const payload = payloadOf(res) as { path: string; worktree: Record<string, unknown> };
    expect(payload.worktree).toMatchObject({ kind: "git", branch: "feat-x", staged: 0, unstaged: 1, untracked: 0, paths: ["tracked.txt"], stashCount: null });
    const md = await readFile(payload.path, "utf8");
    expect(md).toContain("## 8. 工作树\n- 工作树：feat-x @");
    expect(md).toContain("本目录未提交 1 处");
    // v0.10.13：持久检查点不列路径，也不再为它跑整仓 git stash list
    expect(md).not.toContain("stash");
    expect(md).not.toContain("主要：");
    expect(md).not.toContain("tracked.txt");
  });

  it("unrelated workspace writes a reason-only chapter without sampling paths", async () => {
    await seedTeam();
    bind("alice", "conn-alice");
    deps.workspace = `${workDir}-unrelated`;
    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    const payload = payloadOf(res) as { path: string; worktree: Record<string, unknown> };
    expect(payload.worktree).toEqual({ kind: "workspace-unrelated" });
    const md = await readFile(payload.path, "utf8");
    expect(md).toContain("## 8. 工作树\n- 工作树：工作区与状态根无目录关系，未采样");
    expect(md).not.toContain("主要：");
  });

  it("持久检查点不为整仓 git stash list 采样（读工作树时关闭 stash；交接包保留这一步）", async () => {
    await seedTeam();
    bind("alice", "conn-alice");
    const spy = vi.spyOn(worktree, "readWorktreeFacts").mockImplementation(async () => ({ kind: "not-git" }));
    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    expect(res.isError).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![1]).toMatchObject({ includeStash: false });
  });

  it("被接管淘汰的旧会话请求 checkpoint：在任何采样之前按当前成员身份拒绝（identity_stale）", async () => {
    await seedTeam([task()]);
    identityStore.bind("conn-old", bindIdentity("alice", "sess-old-superseded"));
    const git = vi.spyOn(worktree, "readWorktreeFacts");
    const mail = vi.spyOn(mailbox, "readMailbox");
    const cap = vi.spyOn(capacity, "sampleCapacityWithoutCache");
    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-old");
    expect(res.isError).toBe(true);
    expect(payloadOf(res)).toMatchObject({
      error: "identity_stale",
      agentKey: "alice",
      boundSessionId: "sess-old-superseded",
      currentSessionId: "sess-alice",
    });
    expect(git).not.toHaveBeenCalled();
    expect(mail).not.toHaveBeenCalled();
    expect(cap).not.toHaveBeenCalled();
  });

  it("锁边界：日志尾部读取与目录清扫都在锁外；锁内只重读任务板、核验身份并写盘，写盘内容取自锁内任务板", async () => {
    await seedTeam([task()]);
    bind("alice", "conn-alice");
    // 预置目录维护目标：一份超 60s 的残留 .tmp + 超出保留数的 20 份旧检查点。
    // 锁内写盘回调执行期间它们必须原样在场（清扫未在锁内发生）；工具返回时被清掉。
    const ckptDir = join(stateRoot, "checkpoints", "alice");
    await mkdir(ckptDir, { recursive: true });
    const staleTmp = `${checkpoint.checkpointStamp(T0 - 180 * MIN)}.md.999.deadbeef.tmp`;
    await writeFile(join(ckptDir, staleTmp), "stale-tmp", "utf8");
    const oldTmpTime = new Date(Date.now() - 10 * 60_000);
    await utimes(join(ckptDir, staleTmp), oldTmpTime, oldTmpTime);
    const oldNames: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const name = `${checkpoint.checkpointStamp(T0 - (120 + i) * MIN)}.md`;
      oldNames.push(name);
      await writeFile(join(ckptDir, name), `---\ncreatedAt: ${new Date(T0 - (120 + i) * MIN).toISOString()}\n---\n# old\n`, "utf8");
    }
    const oldestName = oldNames[oldNames.length - 1]!;
    const order: string[] = [];
    let writeJournalTails: unknown;
    let lockWriteSawTmp = false;
    let lockWriteSawAllOld = false;
    let lockWriteSawUnpruned = false;
    const journalOriginal = checkpoint.readTaskJournalTail;
    const journal = vi.spyOn(checkpoint, "readTaskJournalTail").mockImplementation(async (...args) => {
      order.push("journal");
      return journalOriginal(...args);
    });
    const write = checkpoint.writeCheckpoint;
    vi.spyOn(checkpoint, "writeCheckpoint").mockImplementation(async (root, data, options) => {
      order.push("write-start");
      writeJournalTails = data.journalTails;
      const out = await write(root, data, options);
      // 真实写盘函数返回前（仍持团队锁）：残留 .tmp 与超帽旧检查点必须都还在。
      // 若 deferMaintenance 被回退为 false，清扫会在锁内发生，此处会看到 .tmp 已消失。
      const namesAfterWrite = await readdir(ckptDir);
      lockWriteSawTmp = namesAfterWrite.includes(staleTmp);
      lockWriteSawAllOld = oldNames.every((name) => namesAfterWrite.includes(name));
      lockWriteSawUnpruned = namesAfterWrite.filter((name) => name.endsWith(".md")).length === 21;
      order.push("write-end");
      return out;
    });
    const maintain = checkpoint.maintainCheckpointDir;
    vi.spyOn(checkpoint, "maintainCheckpointDir").mockImplementation(async (...args) => {
      order.push("maintain-start");
      const out = await maintain(...args);
      order.push("maintain-end");
      return out;
    });
    let preflightDone!: () => void;
    const ready = new Promise<void>((resolve) => { preflightDone = resolve; });
    vi.spyOn(capacity, "sampleCapacityWithoutCache").mockImplementation(async (_env, _cache, now) => {
      preflightDone();
      return { sampledAt: now, totalBytes: 32, freeBytes: 24, watermark: 0.75, steadyTreeBytes: null, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null };
    });

    // 外部活进程占住团队锁：预检全部跑完后，提交段必须等锁。
    const holder = spawn(process.execPath, ["-e", "setInterval(()=>{},1000000)"], { stdio: "ignore", windowsHide: true });
    const lockName = teamLockNames(stateRoot, "default").file;
    try {
      await mkdir(join(stateRoot, "locks"), { recursive: true });
      await writeFile(lockFile(stateRoot, lockName), JSON.stringify({ pid: holder.pid, ts: Date.now(), token: "boundary" }));
      const pending = handleTeam(deps, { action: "checkpoint" }, "conn-alice");
      await ready;
      await new Promise((resolve) => setTimeout(resolve, 80));
      // 锁仍被占：慢采样（journal 读取）已在锁外完成；写盘与清扫还没发生。
      expect(order).toContain("journal");
      expect(order).not.toContain("write-start");
      expect(order).not.toContain("maintain-start");
      const journalCallsBeforeLock = journal.mock.calls.length;
      const namesBeforeLock = await readdir(ckptDir);
      expect(namesBeforeLock).toContain(staleTmp);
      expect(namesBeforeLock.filter((name) => name.endsWith(".md"))).toHaveLength(20);
      // 锁外读之后、加锁之前任务板被改：写盘必须用锁内重读的版本。
      const current = (await readTeam(stateRoot, "default"))!;
      current.tasks[0]!.title = "锁内重读后的标题";
      current.tasks.push(task({ id: "t-locked", title: "锁内新任务", status: "claimed", assignee: "alice", attempt: 1 }));
      await writeTeam(stateRoot, current);
      await rm(lockFile(stateRoot, lockName), { force: true });
      const res = await pending;
      expect(res.isError).toBeUndefined();
      const payload = payloadOf(res) as { path: string; tasks: Array<{ taskId: string }> };
      expect(writeJournalTails).toBeDefined();
      expect(journal.mock.calls.length).toBe(journalCallsBeforeLock); // 锁内零 journal 读取
      expect(order.filter((step) => step === "journal").length).toBe(journalCallsBeforeLock);
      expect(order.indexOf("write-start")).toBeLessThan(order.indexOf("write-end"));
      expect(order.indexOf("write-end")).toBeLessThan(order.indexOf("maintain-start"));
      expect(payload.tasks.map((t) => t.taskId)).toEqual(["86e8b61a-t1", "t-locked"]);
      // 锁内写盘回调执行期间目录维护目标都还在（清扫未在锁内发生）。
      expect(lockWriteSawTmp).toBe(true);
      expect(lockWriteSawAllOld).toBe(true);
      expect(lockWriteSawUnpruned).toBe(true);
      // 工具调用返回时：残留 .tmp 已清、超帽最旧检查点已删、新检查点在。
      expect((payloadOf(res) as { pruned: number }).pruned).toBe(1);
      const finalNames = await readdir(ckptDir);
      expect(finalNames).not.toContain(staleTmp);
      expect(finalNames.filter((name) => name.endsWith(".md"))).toHaveLength(20);
      expect(finalNames).not.toContain(oldestName);
      expect(finalNames).toContain(basename(payload.path));
      const md = await readFile(payload.path, "utf8");
      expect(md).toContain("锁内重读后的标题");
      expect(md).toContain("锁内新任务");
      expect(md).not.toContain("落盘脚本改造");
    } finally {
      holder.kill();
      await rm(lockFile(stateRoot, lockName), { force: true });
    }
  }, 20_000);

  it("每 agent 保留最近 20 份：连写 21 次后恰 20 份、最旧被删", async () => {
    await seedTeam([task()]);
    bind("alice", "conn-alice");
    for (let i = 0; i < 21; i += 1) {
      const res = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
      expect(res.isError).toBeUndefined();
    }
    const names = (await readdir(join(stateRoot, "checkpoints", "alice"))).filter((n) => n.endsWith(".md"));
    expect(names).toHaveLength(20);
    const last = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    expect((payloadOf(last) as { pruned: number }).pruned).toBe(1);
    // 22 次服务端 checkpoint 全走磁盘真源；全量并行负载下实测 ≈4.4s（vitest 默认 5s 无余量），
    // 按本仓既有口径（core/lock.test.ts 15s、core/capacity.test.ts 30s）显式申报超时。
  }, 15_000);

  it("写失败 → checkpoint_write_failed（不返回成功、不假装落盘）+ 审计", async () => {
    await seedTeam([task()]);
    bind("alice", "conn-alice");
    await import("node:fs/promises").then((fs) => fs.mkdir(stateRoot, { recursive: true }));
    await writeFile(join(stateRoot, "checkpoints"), "not a directory"); // 占住 checkpoints 路径

    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    expect(res.isError).toBe(true);
    const payload = payloadOf(res) as Record<string, unknown>;
    expect(payload["error"]).toBe("checkpoint_write_failed");
    expect(typeof payload["message"]).toBe("string");
    const events = await engineEvents();
    expect(events.some((e) => e["event"] === "checkpoint-write-failed" && e["agentKey"] === "alice")).toBe(true);
    // 不得留下任何 .md
    const names = await readdir(join(stateRoot, "checkpoints", "alice")).catch(() => [] as string[]);
    expect(names.filter((n) => n.endsWith(".md"))).toEqual([]);
  });

  it("team.json 不存在 → no_team（与 tools-read 同族错误）", async () => {
    bind("alice", "conn-alice");
    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    expect(res.isError).toBe(true);
    expect((payloadOf(res) as { error: string }).error).toBe("no_team");
  });

  it("未注册连接 → not_registered", async () => {
    await seedTeam([task()]);
    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-ghost");
    expect(res.isError).toBe(true);
    expect((payloadOf(res) as { error: string }).error).toBe("not_registered");
  });

  it("成员不在花名册仍可写，身份章如实记 (not on roster)", async () => {
    await seedTeam([task()]);
    bind("stranger", "conn-stranger");
    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-stranger");
    expect(res.isError).toBeUndefined();
    const path = String((payloadOf(res) as { path: string }).path);
    const text = await readFile(path, "utf8");
    expect(text).toContain("role: (not on roster) | state: (not on roster)");
    // 只写自己的目录
    expect(path.startsWith(join(stateRoot, "checkpoints", "stranger"))).toBe(true);
    // 不动 team.json / 邮箱
    const team = await readTeam(stateRoot, "default");
    expect(team?.tasks[0]?.status).toBe("in_progress");
  });

  it("未读读取失败（邮箱路径被占用）→ 仍写盘，第 5 章如实记 + payload warnings[] 披露", async () => {
    await seedTeam([task()]);
    bind("alice", "conn-alice");
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(join(stateRoot, "teams", "default", "inbox", "alice.jsonl"), { recursive: true }));

    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    expect(res.isError).toBeUndefined(); // 邮箱读取问题不毁掉检查点
    const payload = payloadOf(res) as Record<string, unknown>;
    expect(payload["unread"]).toBe(0);
    expect(Array.isArray(payload["warnings"])).toBe(true);
    expect(String((payload["warnings"] as string[])[0])).toContain("unread read failed");
    const text = await readFile(String(payload["path"]), "utf8");
    expect(text).toContain("（未读读取失败：");
  });

  it("副作用面干净：不写 snapshot.json、不进邮箱、不唤醒", async () => {
    await seedTeam([task()]);
    bind("alice", "conn-alice");
    await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    const names = await readdir(stateRoot);
    expect(names).not.toContain("snapshot.json");
    const teamDir = await readdir(join(stateRoot, "teams", "default"));
    expect(teamDir).not.toContain("snapshot.json");
    const inbox = await readdir(join(stateRoot, "teams", "default", "inbox")).catch(() => [] as string[]);
    expect(inbox).toEqual([]); // 无新帧入任何邮箱
  });
});

// ---------------------------------------------------------------------------
describe("xc_team action=checkpoint：模型可见面与工具面", () => {
  it("action 枚举含 checkpoint；未知拼写走 zod 拒", () => {
    expect(z.object(TeamShape).safeParse({ action: "checkpoint" }).success).toBe(true);
    expect(z.object(TeamShape).safeParse({ action: "checkpointt" }).success).toBe(false);
    expect(z.object(TeamShape).safeParse({ action: "chekpoint" }).success).toBe(false);
    expect(TeamShape.action.options).toContain("checkpoint");
  });

  it("note 字段级 describe 覆盖两个 action（member-add 审计备注 + checkpoint 第 7 章）", () => {
    // zod4 把 .describe() 存进 schema.description（模型可见面）
    const describe = (TeamShape.note as { description?: string }).description ?? "";
    expect(describe).toContain("action=member-add");
    expect(describe).toContain("action=checkpoint");
  });

  it("工具级 describe 提到 checkpoint；注册器仍只注册 xc_team 一个工具（工具面不新增）", () => {
    const registered: Array<{ name: string; description: string }> = [];
    const fakeServer = {
      tool: (name: string, description: string) => {
        registered.push({ name, description });
      },
    };
    const registry = { set: () => {} };
    registerTeamTools(fakeServer as never, deps as ToolDepsLike, {} as never, registry as never);
    expect(registered.map((r) => r.name)).toEqual(["xc_team"]);
    expect(registered[0]!.description).toContain("checkpoint");
    expect(registered[0]!.description).toContain("checkpoints/<you>/");
  });
});

// ---------------------------------------------------------------------------
// v0.8.1（29 红队 M05 / C1-B02 修复）：lead 渲染同源 + .tmp 残留清扫披露。
// ---------------------------------------------------------------------------
describe("xc_team action=checkpoint：v0.8.1 修复回归", () => {
  it("M05：无显式 leadKey → front-matter/身份章的 lead 渲染 founder（与 status/team 同源）", async () => {
    await seedTeam([task({ id: "t-a1", status: "in_progress" })]);
    const team = (await readTeam(stateRoot, "default"))!;
    delete team.leadKey; // 无显式 lead：founder（lead）读作 lead
    await writeTeam(stateRoot, team);
    bind("alice", "conn-alice");

    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    expect(res.isError).toBeUndefined();
    const text = await readFile(String((payloadOf(res) as { path: string }).path), "utf8");
    expect(text).toContain("lead: lead"); // front-matter + 身份章都不再是 (none)
    expect(text).not.toContain("lead: (none)");
  });

  it("C1-B02：残留 .tmp 被清扫且落审计 checkpoint-tmp-swept；.md 与 payload 不受影响", async () => {
    await seedTeam([task({ id: "t-a1", status: "in_progress" })]);
    const dir = join(stateRoot, "checkpoints", "alice");
    await mkdir(dir, { recursive: true });
    const stale = join(dir, "2026-11-15T17-00-00-000Z.md.999.deadbeef.tmp");
    await writeFile(stale, "x".repeat(512), "utf8");
    const old = new Date(Date.now() - 10 * 60_000); // 10min 前 → 超 60s 清扫阈值
    await utimes(stale, old, old);
    bind("alice", "conn-alice");

    const res = await handleTeam(deps, { action: "checkpoint" }, "conn-alice");
    expect(res.isError).toBeUndefined();
    // payload 冻结形状不增不减（§14.1）——披露走审计事件
    expect(Object.keys(payloadOf(res) as Record<string, unknown>).sort()).toEqual(
      ["bytes", "capacity", "createdAt", "path", "pruned", "tasks", "unread", "worktree"],
    );
    const swept = (await engineEvents()).filter((e) => e["event"] === "checkpoint-tmp-swept");
    expect(swept).toHaveLength(1);
    expect(swept[0]).toMatchObject({ teamId: "default", agentKey: "alice", removed: 1 });
    const left = await readdir(dir);
    expect(left.filter((n) => n.endsWith(".tmp"))).toEqual([]); // 在途/残留 temp 都不剩
    expect(left.filter((n) => n.endsWith(".md"))).toHaveLength(1); // 本轮检查点在场
  });

  it("C1-B01：同刻并发 6 次调用各得一份文件（工具层排他落盘，无静默覆写）", async () => {
    await seedTeam([task({ id: "t-a1", status: "in_progress" })]);
    bind("alice", "conn-alice");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => handleTeam(deps, { action: "checkpoint" }, "conn-alice")),
    );
    const paths = results.map((r) => String((payloadOf(r) as { path: string }).path));
    expect(new Set(paths).size).toBe(6);
    const dir = join(stateRoot, "checkpoints", "alice");
    expect((await readdir(dir)).filter((n) => n.endsWith(".md"))).toHaveLength(6);
  });
});
