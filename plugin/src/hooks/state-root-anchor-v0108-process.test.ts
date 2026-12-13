/**
 * v0.10.8（-07）L3 定向测试：**真实钩子子进程链**——SessionStart 落锚后，会话 cwd
 * 移到有自己 `.crosschat` 的子目录，后续 SessionStart 与 UserPromptSubmit（都是真实
 * Node 子进程，跑 esbuild 打包的仓库源码）仍把状态写回锚定根（v0.10.7-24 场景复现）。
 *
 * 纪律（84-v0108 实施计划 §5-2/§5-5）：
 * - 钩子走**真实入口**：真进程 + 真 stdin 载荷，不做模块 mock；
 * - 子进程 env **不继承宿主**的 ZCODE_PROJECT_DIR / CLAUDE_SESSION_ID /
 *   CLAUDE_PROJECT_DIR（工作区与 sid 只经 stdin 载荷传递，正是宿主注入变量的缺席形态）；
 * - 触达 peer 目录的路径全部钉根（XC_MESSAGING_DIR / ZCODE_PLUGIN_DATA 双钉临时目录）；
 * - 所有子进程 windowsHide: true；临时目录在系统 TEMP，用例结束清理。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import { writeSession } from "../core/registry.js";
import type { SessionRecord } from "../core/types.js";

const PLUGIN_SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

/** 造既存协作根 <base>/.crosschat/{registry,teams,logs}。 */
function makeStateRoot(base: string): string {
  const root = join(base, ".crosschat");
  mkdirSync(join(root, "registry", "sessions"), { recursive: true });
  mkdirSync(join(root, "teams", "default"), { recursive: true });
  mkdirSync(join(root, "logs"), { recursive: true });
  return root;
}

/** esbuild 打包真实钩子源码到 TEMP（真实入口：无 mock、无 vitest 运行时）。 */
async function bundleHook(caseDir: string, entry: string, outFile: string): Promise<string> {
  const out = join(caseDir, outFile);
  await build({
    entryPoints: [join(PLUGIN_SRC, "hooks", entry)],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  return out;
}

interface ChildOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * 跑一个真实钩子子进程：stdin 喂 JSON 载荷；env 是**显式最小集**——刻意不含
 * ZCODE_PROJECT_DIR / CLAUDE_SESSION_ID / CLAUDE_PROJECT_DIR（宿主变量零继承），
 * 工作区与 sid 只能经载荷进来。
 */
function runHookProcess(
  script: string,
  payload: Record<string, unknown>,
  cwd: string,
  peerRoot: string,
): Promise<ChildOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      cwd,
      env: {
        SystemRoot: process.env["SystemRoot"],
        PATH: process.env["PATH"],
        TEMP: tmpdir(),
        TMP: tmpdir(),
        XC_MESSAGING_DIR: peerRoot,
        ZCODE_PLUGIN_DATA: peerRoot,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(`${JSON.stringify(payload)}\n`);
  });
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

function engineEvents(root: string): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
}

describe("v0.10.8-07 L3：真实钩子进程链——锚定根跨目录移动保持", () => {
  it("SessionStart 落锚 → cwd 移到有自己 .crosschat 的子目录 → 两个钩子仍写锚定根", async () => {
    const caseDir = mkdtempSync(join(tmpdir(), "xc-a8-proc-"));
    dirs.push(caseDir);
    const peerRoot = join(caseDir, "peers");
    const sid = "sess_v0108_proc";
    const startScript = await bundleHook(caseDir, "session-start.ts", "session-start.mjs");
    const promptScript = await bundleHook(caseDir, "prompt-submit.ts", "prompt-submit.mjs");

    // 1) 首启：项目根有既存主根，SessionStart（真进程）落锚
    const proj = join(caseDir, "proj");
    const mainRoot = makeStateRoot(proj);
    let outcome = await runHookProcess(
      startScript,
      { session_id: sid, cwd: proj, source: "startup", permission_mode: "default" },
      proj,
      peerRoot,
    );
    expect(outcome.code, `session-start #1 stderr: ${outcome.stderr}`).toBe(0);
    expect(readJson(join(peerRoot, "base", `${sid}.json`))["stateRoot"]).toBe(mainRoot);
    const recordFile = join(mainRoot, "registry", "sessions", `${sid}.json`);
    expect(existsSync(recordFile)).toBe(true);

    // 2) 子目录里另起既存根（v0.10.7-24 漂移形态：0.10.7 会写进子根）
    const sub = join(proj, "feature-work");
    const subRoot = makeStateRoot(sub);

    // 3) 同一会话在子目录再启（真进程）：仍写回锚定根
    outcome = await runHookProcess(
      startScript,
      { session_id: sid, cwd: sub, source: "restart", permission_mode: "default" },
      sub,
      peerRoot,
    );
    expect(outcome.code, `session-start #2 stderr: ${outcome.stderr}`).toBe(0);
    expect(existsSync(join(subRoot, "registry", "sessions", `${sid}.json`))).toBe(false);
    expect(existsSync(recordFile)).toBe(true);
    expect(readJson(join(peerRoot, "base", `${sid}.json`))["stateRoot"]).toBe(mainRoot);
    const resolved = engineEvents(mainRoot).filter((event) => event["event"] === "state-root-resolved");
    expect(resolved.length).toBeGreaterThanOrEqual(1);
    expect(resolved[resolved.length - 1]!["via"]).toBe("anchored");
    expect(resolved[resolved.length - 1]!["root"]).toBe(mainRoot);

    // 4) UserPromptSubmit（真进程）在子目录：lastSeen 刷新仍落在锚定根
    const before = readJson(recordFile) as unknown as SessionRecord;
    await writeSession(mainRoot, { ...before, lastSeen: 1000, lastEventTs: 1000 });
    outcome = await runHookProcess(
      promptScript,
      { session_id: sid, cwd: sub, prompt: "v0108 anchor process check" },
      sub,
      peerRoot,
    );
    expect(outcome.code, `prompt-submit stderr: ${outcome.stderr}`).toBe(0);
    const after = readJson(recordFile) as unknown as SessionRecord;
    expect(Number(after.lastSeen)).toBeGreaterThan(1000);
    expect(existsSync(join(subRoot, "registry", "sessions", `${sid}.json`))).toBe(false);
  });
});

describe("v0.10.8-07 L3：真实钩子进程链——锚失效重钉（每会话至多一条的保证来源）", () => {
  /** 造「上层既有根 qRoot + 自有根 main2」的两层布局，返回 [qRoot, main2, p2]。 */
  function twoRootLayout(caseDir: string): [string, string, string] {
    const q = join(caseDir, "q");
    const qRoot = makeStateRoot(q);
    const p2 = join(q, "proj", "P2");
    const main2 = makeStateRoot(p2);
    return [qRoot, main2, p2];
  }

  it("SessionStart 落锚 → 删锚目录 → PromptSubmit 恰一条 stale 且锚重钉 → Stop 无第二条", async () => {
    const caseDir = mkdtempSync(join(tmpdir(), "xc-a8-stale-ps-"));
    dirs.push(caseDir);
    const peerRoot = join(caseDir, "peers");
    const sid = "sess_v0108_stale_ps";
    const startScript = await bundleHook(caseDir, "session-start.ts", "session-start.mjs");
    const promptScript = await bundleHook(caseDir, "prompt-submit.ts", "prompt-submit.mjs");
    const stopScript = await bundleHook(caseDir, "stop.ts", "stop.mjs");
    const [qRoot, main2, p2] = twoRootLayout(caseDir);

    // 首启：锚 = 自有根 main2
    let outcome = await runHookProcess(
      startScript,
      { session_id: sid, cwd: p2, source: "startup", permission_mode: "default" },
      p2,
      peerRoot,
    );
    expect(outcome.code, `session-start stderr: ${outcome.stderr}`).toBe(0);
    expect(readJson(join(peerRoot, "base", `${sid}.json`))["stateRoot"]).toBe(main2);

    // 锚目录被删 → 锚失效
    rmSync(main2, { recursive: true, force: true });

    // PromptSubmit（真进程）：回落向上发现 qRoot，恰一条 stale，锚重钉 qRoot
    outcome = await runHookProcess(
      promptScript,
      { session_id: sid, cwd: p2, prompt: "anchor stale check" },
      p2,
      peerRoot,
    );
    expect(outcome.code, `prompt-submit stderr: ${outcome.stderr}`).toBe(0);
    const stale = engineEvents(qRoot).filter((event) => event["event"] === "state-root-anchor-stale");
    expect(stale).toHaveLength(1);
    expect(stale[0]!["anchor"]).toBe(main2);
    expect(stale[0]!["root"]).toBe(qRoot);
    expect(stale[0]!["sessionId"]).toBe(sid);
    expect(readJson(join(peerRoot, "base", `${sid}.json`))["stateRoot"]).toBe(qRoot);
    // 回落走向上发现，不在原位裸拼另起根
    expect(existsSync(main2)).toBe(false);

    // Stop（真进程）：看到的是有效锚 → 无第二条 stale；钩子事件落在锚根
    outcome = await runHookProcess(
      stopScript,
      { session_id: sid, cwd: p2 },
      p2,
      peerRoot,
    );
    expect(outcome.code, `stop stderr: ${outcome.stderr}`).toBe(0);
    expect(engineEvents(qRoot).filter((event) => event["event"] === "state-root-anchor-stale")).toHaveLength(1);
    expect(engineEvents(qRoot).some((event) => event["event"] === "hook-stop-probe")).toBe(true);
  });

  it("PromptSubmit 与 Stop 真实并发：stale 恰一条且锚一致", async () => {
    const caseDir = mkdtempSync(join(tmpdir(), "xc-a8-stale-concurrent-"));
    dirs.push(caseDir);
    const peerRoot = join(caseDir, "peers");
    const sid = "sess_v0108_stale_concurrent";
    const startScript = await bundleHook(caseDir, "session-start.ts", "session-start.mjs");
    const promptScript = await bundleHook(caseDir, "prompt-submit.ts", "prompt-submit.mjs");
    const stopScript = await bundleHook(caseDir, "stop.ts", "stop.mjs");
    const [qRoot, main2, p2] = twoRootLayout(caseDir);
    expect((await runHookProcess(startScript, { session_id: sid, cwd: p2, source: "startup" }, p2, peerRoot)).code).toBe(0);
    rmSync(main2, { recursive: true, force: true });
    const outcomes = await Promise.all([
      runHookProcess(promptScript, { session_id: sid, cwd: p2, prompt: "concurrent" }, p2, peerRoot),
      runHookProcess(stopScript, { session_id: sid, cwd: p2 }, p2, peerRoot),
    ]);
    expect(outcomes.map((entry) => entry.code)).toEqual([0, 0]);
    expect(engineEvents(qRoot).filter((event) => event["event"] === "state-root-anchor-stale")).toHaveLength(1);
    expect(readJson(join(peerRoot, "base", `${sid}.json`))["stateRoot"]).toBe(qRoot);
  });

  it("对照（Stop 先看到）：删锚目录 → Stop 恰一条 stale 且锚重钉 → PromptSubmit 无第二条", async () => {
    const caseDir = mkdtempSync(join(tmpdir(), "xc-a8-stale-stop-"));
    dirs.push(caseDir);
    const peerRoot = join(caseDir, "peers");
    const sid = "sess_v0108_stale_stop";
    const startScript = await bundleHook(caseDir, "session-start.ts", "session-start.mjs");
    const promptScript = await bundleHook(caseDir, "prompt-submit.ts", "prompt-submit.mjs");
    const stopScript = await bundleHook(caseDir, "stop.ts", "stop.mjs");
    const [qRoot, main2, p2] = twoRootLayout(caseDir);

    let outcome = await runHookProcess(
      startScript,
      { session_id: sid, cwd: p2, source: "startup", permission_mode: "default" },
      p2,
      peerRoot,
    );
    expect(outcome.code, `session-start stderr: ${outcome.stderr}`).toBe(0);
    expect(readJson(join(peerRoot, "base", `${sid}.json`))["stateRoot"]).toBe(main2);

    rmSync(main2, { recursive: true, force: true });

    // Stop（真进程）先看到失效锚：恰一条 stale + 重钉
    outcome = await runHookProcess(stopScript, { session_id: sid, cwd: p2 }, p2, peerRoot);
    expect(outcome.code, `stop stderr: ${outcome.stderr}`).toBe(0);
    const stale = engineEvents(qRoot).filter((event) => event["event"] === "state-root-anchor-stale");
    expect(stale).toHaveLength(1);
    expect(stale[0]!["anchor"]).toBe(main2);
    expect(stale[0]!["root"]).toBe(qRoot);
    expect(readJson(join(peerRoot, "base", `${sid}.json`))["stateRoot"]).toBe(qRoot);

    // PromptSubmit（真进程）：无第二条 stale
    outcome = await runHookProcess(
      promptScript,
      { session_id: sid, cwd: p2, prompt: "after stop reanchor" },
      p2,
      peerRoot,
    );
    expect(outcome.code, `prompt-submit stderr: ${outcome.stderr}`).toBe(0);
    expect(engineEvents(qRoot).filter((event) => event["event"] === "state-root-anchor-stale")).toHaveLength(1);
  });
});
