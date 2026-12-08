/**
 * v0.10.7（-01b）L4 守护：两个真实 Node 子进程共享同一状态根，并发对同一目标
 * attemptWake（真实实现 + 真实 wake-helper + 夹具唤醒子）——终态恰一次签票。
 *
 * -01a（进程内并发）已确定性地钉住「在途复验与签票同锁」；本用例补跨进程形态：
 * 两进程各自过锁外预检后，靠注册表文件锁 + 锁内复验保证只有一路签票/spawn。
 * 终态断言一律等两进程退出之后（进程退出确定可等，不用 sleep 赌概率）。
 *
 * 隔离纪律与 wake-delivery-process-v0104.test.ts 同款：绝不拉起真实 ZCode 宿主——
 * spawn 配置指向本测试自己的夹具脚本（node 进程：wake-target.mjs 落 marker 后退出）；
 * wake-helper 用 esbuild 从仓库真实源码打包到 TEMP；所有子进程 windowsHide: true；
 * 临时目录全部在系统 TEMP 并在用例结束清理；每请求 env 显式 XC_MEM_WAKE_GATE=off。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { engineLogFile } from '../core/paths.js';

const PLUGIN_SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'xc-01b-'));
  dirs.push(dir);
  return dir;
});

afterAll(async () => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

/** esbuild 打包真实 wake-helper 源码到 TEMP 的插件根（ZCODE_PLUGIN_ROOT 指向它）。 */
async function buildRealHelper(caseDir: string): Promise<string> {
  const pluginRoot = join(caseDir, 'pluginroot');
  const outFile = join(pluginRoot, 'dist', 'mcp', 'wake-helper.mjs');
  await build({
    entryPoints: [join(PLUGIN_SRC, 'engine', 'wake-helper.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
  return pluginRoot;
}

/** 唤醒子进程夹具：node 进程，把收到的 --prompt 原文与 pid 落 marker 后退出。 */
function writeWakeTarget(caseDir: string): string {
  const target = join(caseDir, 'wake-target.mjs');
  writeFileSync(target, [
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] ?? '' : ''; };",
    "const sid = arg('--resume');",
    "const markerDir = process.env.XC_01B_MARKER_DIR ?? '';",
    "const record = JSON.stringify({ pid: process.pid, sid, ts: Date.now() });",
    "if (markerDir !== '') { mkdirSync(markerDir, { recursive: true }); writeFileSync(join(markerDir, `wake-${sid}-${process.pid}.json`), record); }",
    "process.stdout.write(JSON.stringify({ sessionId: sid, response: 'wake-fixture-ok' }) + '\\n');",
    '',
  ].join('\n'), 'utf8');
  return target;
}

/**
 * esbuild 打包真实源码的竞态入口：等 barrier 文件出现后对同一目标发起一次
 * attemptWake（真实实现），stdout 末行回 JSON 结果。
 */
async function bundleRacer(caseDir: string): Promise<string> {
  const source = `
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { attemptWake } from './engine/wake.js';

const [, , stateRoot, workspace, readyFile, barrierFile] = process.argv;
const env = {
  XC_WAKE_ENABLED: 'true',
  XC_MEM_WAKE_GATE: 'off',
  XC_ZCODE_EXE: process.env.XC_ZCODE_EXE ?? '',
  XC_ZCODE_CJS: process.env.XC_ZCODE_CJS ?? '',
};
// ready → 等 barrier（两进程就位后才放行，对齐竞争起点）。
writeFileSync(readyFile, String(process.pid));
const deadline = Date.now() + 20_000;
while (!existsSync(barrierFile)) {
  if (Date.now() > deadline) { console.log(JSON.stringify({ error: 'barrier-timeout' })); process.exit(0); }
  await sleep(20);
}
// 唤醒链的定时器全部 unref（生产宿主是常驻 MCP server）——harness 是一次性进程，
// 用一个 ref'd 心跳把事件循环撑住，否则 await 中途事件循环清空、进程带 TLA 警告退出。
const keepAlive = setInterval(() => {}, 50);
try {
  const res = await attemptWake({
    stateRoot, teamId: 'default', toAgentKey: 'b', toSessionId: 'sess_b',
    workspace, reason: 'dispatch', receiptIds: ['m1'], ticket: 'r1-01b 两进程竞态的单',
    env,
  });
  clearInterval(keepAlive);
  console.log(JSON.stringify({ delivered: res.delivered }));
} catch (error) {
  clearInterval(keepAlive);
  console.log(JSON.stringify({ error: String(error) }));
}
`;
  const outFile = join(caseDir, 'racer.mjs');
  await build({
    stdin: { contents: source, resolveDir: PLUGIN_SRC, loader: 'ts' },
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'silent',
  });
  return outFile;
}

/** 起一个真实 Node 子进程跑竞态入口；收齐 stdout 末行 JSON 与退出码（退出确定可等）。 */
function runRacer(entry: string, args: string[], env: Record<string, string>): Promise<{ code: number; out: Record<string, unknown> | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, ...env },
    });
    let text = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { text += chunk; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { err += chunk; });
    child.once('error', reject);
    child.once('close', (code) => {
      const lines = text.split('\n').filter((line) => line.trim() !== '');
      let parsed: Record<string, unknown> | null = null;
      if (lines.length > 0) {
        try { parsed = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>; } catch { parsed = null; }
      }
      resolve({ code: code ?? -1, out: parsed, stderr: err });
    });
  });
}

/** 轮询等 marker 目录出现指定 sid 的唤醒子进程 marker。 */
async function waitForMarker(markerDir: string, sid: string, timeoutMs: number): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = listMarkers(markerDir, sid);
    if (found.length > 0 || Date.now() > deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function listMarkers(markerDir: string, sid?: string): Array<Record<string, unknown>> {
  if (!existsSync(markerDir)) return [];
  return readdirSync(markerDir)
    .filter((name) => name.startsWith('wake-') && (sid === undefined || name.includes(sid!)))
    .map((name) => JSON.parse(readFileSync(join(markerDir, name), 'utf8')) as Record<string, unknown>);
}

function engineEvents(stateRoot: string): Array<Record<string, unknown>> {
  const file = engineLogFile(stateRoot);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

describe('v0.10.7 -01b：两真实子进程共享状态根并发补醒——终态恰一次签票', () => {
  it('r1-01b-two-processes-single-ticket：nonce 恰 1、marker 恰 1、启动确认审计恰 1', async () => {
    const caseDir = dirs[dirs.length - 1]!;
    const stateRoot = join(caseDir, 'ws', '.crosschat');
    const markerDir = join(caseDir, 'markers');
    const pluginRoot = await buildRealHelper(caseDir);
    const wakeTarget = writeWakeTarget(caseDir);
    const racer = await bundleRacer(caseDir);
    // 共享状态根预置团队：lead a + 成员 b（ready）。
    const team = newTeamState({
      teamId: 'default', founderKey: 'a', now: Date.now(),
      founder: { key: 'a', sessionId: 'sess_a', role: 'worker', joinedAt: Date.now(), lastSeen: Date.now() },
    });
    team.members.push({
      key: 'b', sessionId: 'sess_b', role: 'worker', joinedAt: Date.now(), lastSeen: Date.now(),
    } as (typeof team.members)[number]);
    await writeTeam(stateRoot, team);

    const env = {
      ZCODE_PLUGIN_ROOT: pluginRoot,
      XC_ZCODE_EXE: process.execPath,
      XC_ZCODE_CJS: wakeTarget,
      XC_01B_MARKER_DIR: markerDir,
    };
    const readyA = join(caseDir, 'ready-a');
    const readyB = join(caseDir, 'ready-b');
    const barrier = join(caseDir, 'barrier');
    // 两进程并发起跑：各写 ready 文件后在 barrier 上对齐（起点对齐不靠时序运气）。
    const runA = runRacer(racer, [stateRoot, join(caseDir, 'ws'), readyA, barrier], env);
    const runB = runRacer(racer, [stateRoot, join(caseDir, 'ws'), readyB, barrier], env);
    const deadline = Date.now() + 20_000;
    while (!(existsSync(readyA) && existsSync(readyB))) {
      if (Date.now() > deadline) {
        const outcomes = await Promise.race([
          Promise.all([runA, runB]),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
        ]);
        throw new Error(`racers not ready in time: ${JSON.stringify(outcomes)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    writeFileSync(barrier, 'go');

    // 终态断言一律等两进程退出之后（进程退出确定可等）。
    const [resA, resB] = await Promise.all([runA, runB]);
    expect(resA.code, resA.stderr).toBe(0);
    expect(resB.code, resB.stderr).toBe(0);
    expect(resA.out).toMatchObject({ delivered: expect.any(String) });
    expect(resB.out).toMatchObject({ delivered: expect.any(String) });

    // 恰一路真签票：nonce 文件恰 1。
    expect(readdirSync(join(stateRoot, 'registry', 'wake'))).toHaveLength(1);
    // 恰一路真拉起唤醒子（夹具进程落 marker；两进程退出后仍可等）。
    const markers = await waitForMarker(markerDir, 'sess_b', 15_000);
    expect(markers).toHaveLength(1);
    // 启动确认审计恰 1（只有签票据那一路会结算 start-confirm）。
    const events = engineEvents(stateRoot);
    expect(events.filter((e) => e['event'] === 'wake-start-confirm')).toHaveLength(1);
    expect(events.filter((e) => e['event'] === 'wake')).toHaveLength(1);
    // 回执面：恰一路 delivered=wake，另一路 mailbox（被在途/锁竞争保守挡下）。
    const delivered = [resA.out?.['delivered'], resB.out?.['delivered']].sort();
    expect(delivered).toEqual(['mailbox', 'wake']);
  }, 120_000);
});
