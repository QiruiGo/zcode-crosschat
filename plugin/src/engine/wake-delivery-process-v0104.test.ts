/**
 * v0.10.4 遗留缺口的 L4 补齐：真实 Node 子进程串起「工具 core → attemptWake（真实
 * 实现）→ spawnResume（真实实现）→ 真实 wake-helper → 真实唤醒子进程」全链。
 *
 * - B2/L4：真实进程串起 interactive-lead 消息过滤链——普通聊天零唤醒子进程、只落
 *   邮箱；须处理（urgent）消息照常拉起唤醒子进程。
 * - B3/L4：真实子进程串起 blocked 回执到唤醒——创建者 urgent 回执落盘 + 唤醒子进程
 *   真被拉起 + 审计 urgentSource=blocked。
 * - B5/L4：读取实际唤醒 prompt（唤醒子进程收到的 --prompt 原文）——正文首位带摘要
 *   要点与行动提示（xc_read），总长不超过 4000。
 * - B6/L4：真实 spawn 层验证忙目标零进程（busy 成员唤醒被统一忙闸挡下、无唤醒子进
 *   程），steer 忙时例外照常拉起（终止旧 pid → 拉起新唤醒子进程）。
 *
 * 隔离纪律：绝不拉起真实 ZCode 宿主——spawn 配置指向本测试自己写的夹具脚本
 * （node 进程：wake-target.mjs 落 marker 后退出）；wake-helper 用 esbuild 从仓库真实
 * 源码 src/engine/wake-helper.ts 打包到 TEMP；所有子进程 windowsHide: true；临时目录
 * 全部在系统 TEMP 并在用例结束清理；每请求 env 显式 XC_MEM_WAKE_GATE=off。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readMailbox } from '../core/mailbox.js';
import { engineLogFile } from '../core/paths.js';

const PLUGIN_SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
const sleepers: Array<ReturnType<typeof spawn>> = [];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'xc-l4-wake-'));
  dirs.push(dir);
  return dir;
});

/** v0.10.7-25：kill 后等子进程退出（或 2s 到期）再删目录——Windows 下不等退出就 rmSync 偶发 EPERM。 */
async function waitChildExit(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

afterAll(async () => {
  for (const child of sleepers) {
    child.kill();
    await waitChildExit(child);
  }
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
    "const prompt = arg('--prompt');",
    "const markerDir = process.env.XC_L4_MARKER_DIR ?? '';",
    "const record = JSON.stringify({ pid: process.pid, sid, prompt, ts: Date.now() });",
    "if (markerDir !== '') { mkdirSync(markerDir, { recursive: true }); writeFileSync(join(markerDir, `wake-${sid}-${process.pid}.json`), record); }",
    "process.stdout.write(JSON.stringify({ sessionId: sid, response: 'wake-fixture-ok' }) + '\\n');",
    '',
  ].join('\n'), 'utf8');
  return target;
}

/** esbuild 打包真实源码模块的场景入口（工具 core + registry + teamstate）到 TEMP。 */
async function bundleHarness(caseDir: string, scenario: string): Promise<string> {
  const source = `
import { newTeamState, writeTeam } from './core/teamstate.js';
import { writeSession } from './core/registry.js';
import { createTeamRelayCore } from './mcp/tools-relay.js';
import { createTaskCore } from './mcp/tools-tasks.js';
import { identityStore } from './mcp/identity.js';
import { payloadOf } from './mcp/protocol.js';

const [scenario, stateRoot, workspace, peersRoot, busyPidArg] = process.argv.slice(2);
const env = {
  XC_MESSAGING_DIR: peersRoot,
  XC_MEM_WAKE_GATE: 'off',
  XC_STEER_GRACE_MS: '1000',
  XC_ZCODE_EXE: process.env.XC_ZCODE_EXE ?? '',
  XC_ZCODE_CJS: process.env.XC_ZCODE_CJS ?? '',
  ...(scenario === 'b5' ? { XC_WAKE_ENABLED: 'true' } : {}),
};
const deps = { stateRoot, workspace, env };
const now = Date.now();
async function team(members) {
  const state = newTeamState({
    teamId: 'default', founderKey: 'a', now,
    founder: { key: 'a', sessionId: 'sess_a', role: 'peer', joinedAt: now, lastSeen: now },
  });
  for (const m of members) {
    if (m.key === 'a') continue;
    state.members.push({ key: m.key, sessionId: m.sid, role: 'worker', joinedAt: now, lastSeen: now, ...(m.engine ? { identity: 'engine' } : {}) });
  }
  await writeTeam(stateRoot, state);
  for (const m of members) {
    await writeSession(stateRoot, {
      sessionId: m.sid, cwd: workspace, startedAt: now, lastSeen: now,
      ...(m.engine ? { boundName: m.key } : {}),
      ...(m.busy ? { liveness: 'running', livenessTs: Date.now(), pid: m.engine ? Number(busyPidArg) : undefined } : {}),
    });
  }
}
function bind(conn, key, sid) {
  identityStore.bind(conn, { sessionKey: 'xc:default:' + key, teamId: 'default', name: key, agentKey: key, sessionId: sid, role: 'worker', boundAt: 1 });
}
const relay = createTeamRelayCore(deps);
const tasks = createTaskCore(deps);
// 唤醒链的定时器全部 unref（生产宿主是常驻 MCP server）——harness 是一次性进程，
// 用一个 ref'd 心跳把事件循环撑住，否则 await 中途事件循环清空、进程带 TLA 警告退出。
const keepAlive = setInterval(() => {}, 50);
const out = { scenario };
if (scenario === 'b2') {
  await team([{ key: 'a', sid: 'sess_a' }, { key: 'b', sid: 'sess_b' }]);
  bind('conn-b', 'b', 'sess_b');
  out.chat = payloadOf(await relay.xc_message({ to: 'a', msg: '普通聊天不唤醒' }, 'conn-b'))['delivered'];
  out.urgent = payloadOf(await relay.xc_message({ to: 'a', msg: '须处理消息要唤醒', urgent: true }, 'conn-b'))['delivered'];
} else if (scenario === 'b3' || scenario === 'b5') {
  const creator = scenario === 'b5' ? 'c' : 'a';
  const members = [{ key: 'a', sid: 'sess_a' }, { key: 'b', sid: 'sess_b' }];
  if (scenario === 'b5') members.push({ key: 'c', sid: 'sess_c' });
  await team(members);
  bind('conn-a', 'a', 'sess_a');
  bind('conn-b', 'b', 'sess_b');
  if (scenario === 'b5') bind('conn-c', 'c', 'sess_c');
  const dispatched = await tasks.xc_dispatch({ to: 'b', title: 'L4 blocked 票', prompt: 'p' }, 'conn-' + creator);
  const taskId = payloadOf(dispatched)['taskId'];
  const claimed = await tasks.xc_claim({ taskId }, 'conn-b');
  const attemptId = payloadOf(claimed)['attemptId'];
  const reported = await tasks.xc_report({ taskId, attemptId, status: 'blocked', error: '缺主控裁令：先例在哪' }, 'conn-b');
  out.reportError = payloadOf(reported)['isError'] ?? null;
} else if (scenario === 'b6') {
  await team([{ key: 'a', sid: 'sess_a' }, { key: 'w', sid: 'sess_w', engine: true, busy: true }]);
  bind('conn-a', 'a', 'sess_a');
  out.busy = payloadOf(await relay.xc_message({ to: 'w', msg: '忙时投递不拉进程', urgent: true }, 'conn-a'));
  out.steer = payloadOf(await relay.xc_message({ to: 'w', msg: '硬纠偏照常拉起', urgent: true, interrupt: true, steer: true }, 'conn-a'));
}
clearInterval(keepAlive);
console.log(JSON.stringify(out));
`;
  const outFile = join(caseDir, `harness-${scenario}.mjs`);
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

/** 起真实 Node 子进程跑场景 harness，收齐 stdout 末行 JSON 与退出码。 */
function runScenario(entry: string, args: string[], env: Record<string, string>): Promise<{ code: number; out: Record<string, unknown> | null; stderr: string }> {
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
    .filter((name) => name.startsWith('wake-') && (sid === undefined || name.includes(`-${sid}-`) || name === `wake-${sid}-` || name.includes(sid!)))
    .map((name) => JSON.parse(readFileSync(join(markerDir, name), 'utf8')) as Record<string, unknown>);
}

function engineEvents(stateRoot: string): Array<Record<string, unknown>> {
  const file = engineLogFile(stateRoot);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

/** 起一个真活 sleeper 进程（steer 抢占要终止的真实 pid）。 */
async function startSleeper(caseDir: string): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise<void>((resolve) => child.once('spawn', () => resolve()));
  child.unref();
  sleepers.push(child);
  return child.pid!;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function setupCase(scenario: string): Promise<{ caseDir: string; stateRoot: string; markerDir: string; harness: string; env: Record<string, string> }> {
  const caseDir = dirs[dirs.length - 1]!;
  const stateRoot = join(caseDir, 'ws', '.crosschat');
  const markerDir = join(caseDir, 'markers');
  const pluginRoot = await buildRealHelper(caseDir);
  const wakeTarget = writeWakeTarget(caseDir);
  const harness = await bundleHarness(caseDir, scenario);
  const env = {
    ZCODE_PLUGIN_ROOT: pluginRoot,
    XC_ZCODE_EXE: process.execPath,
    XC_ZCODE_CJS: wakeTarget,
    XC_L4_MARKER_DIR: markerDir,
  };
  return { caseDir, stateRoot, markerDir, harness, env };
}

describe('v0.10.4 L4：真实子进程串起投递/唤醒链', () => {
  it('b2-process-interactive-lead-chain-chat-zero-spawn-must-process-spawns', async () => {
    const { stateRoot, markerDir, harness, env } = await setupCase('b2');
    const result = await runScenario(harness, ['b2', stateRoot, join(stateRoot, '..'), join(markerDir, 'peers')], env);
    expect(result.code, result.stderr).toBe(0);
    expect(result.out).toMatchObject({ chat: 'mailbox', urgent: 'wake' });
    // 普通聊天零唤醒子进程、只落邮箱（未读）。
    const events = engineEvents(stateRoot);
    expect(events.filter((e) => e['event'] === 'wake')).toHaveLength(1);
    expect(events.find((e) => e['event'] === 'wake-skipped')?.['reason']).toContain('interactive-lead-chat-only');
    const chatMail = (await readMailbox(stateRoot, 'default', 'a')).find((m) => m.content === '普通聊天不唤醒');
    expect(chatMail?.readAt).toBeUndefined();
    // 须处理消息真拉起唤醒子进程（marker 由真实 wake-target 进程写）。
    const markers = await waitForMarker(markerDir, 'sess_a', 15_000);
    expect(markers).toHaveLength(1);
    expect(markers[0]?.['prompt']).toContain('须处理消息要唤醒');
  }, 60_000);

  it('b3-process-blocked-receipt-to-real-wake-and-audit', async () => {
    const { stateRoot, markerDir, harness, env } = await setupCase('b3');
    const result = await runScenario(harness, ['b3', stateRoot, join(stateRoot, '..'), join(markerDir, 'peers')], env);
    expect(result.code, result.stderr).toBe(0);
    expect(result.out).toMatchObject({ reportError: null });
    // 创建者（主控 a）收到 urgent 回执。
    const receipt = (await readMailbox(stateRoot, 'default', 'a')).find((m) => m.content.includes('task-receipt'));
    expect(receipt?.urgent).toBe(true);
    expect(receipt?.content).toContain('blocked');
    // 唤醒子进程真被拉起。
    const markers = await waitForMarker(markerDir, 'sess_a', 15_000);
    expect(markers).toHaveLength(1);
    // 审计：report 事件 urgentSource=blocked，唤醒对目标 a 发生。
    const events = engineEvents(stateRoot);
    expect(events.find((e) => e['event'] === 'report')).toMatchObject({ urgentSource: 'blocked', status: 'blocked' });
    expect(events.some((e) => e['event'] === 'wake' && e['to'] === 'a')).toBe(true);
  }, 60_000);

  it('b5-process-reads-actual-wake-prompt-summary-first-and-4000-cap', async () => {
    const { stateRoot, markerDir, harness, env } = await setupCase('b5');
    const result = await runScenario(harness, ['b5', stateRoot, join(stateRoot, '..'), join(markerDir, 'peers')], env);
    expect(result.code, result.stderr).toBe(0);
    // 创建者 c（非主控，XC_WAKE_ENABLED=true 开闸）与主控 a 各收到一次唤醒。
    const markers = await waitForMarker(markerDir, 'sess_c', 15_000);
    const leadMarkers = await waitForMarker(markerDir, 'sess_a', 15_000);
    expect(markers).toHaveLength(1);
    expect(leadMarkers).toHaveLength(1);
    // report 场景 prompt：URGENT 横幅之后正文首位是摘要要点（未读计数 + status=blocked
    // 行 + 阻塞原因），摘要里的行动提示带 xc_read；回执指针正文在其后；总长 ≤ 4000。
    const reportPrompt = String(markers[0]?.['prompt']);
    expect(reportPrompt.length).toBeLessThanOrEqual(4000);
    const bannerAt = reportPrompt.indexOf('[URGENT]');
    expect(bannerAt).toBeGreaterThanOrEqual(0);
    const body = reportPrompt.slice(bannerAt + reportPrompt.slice(bannerAt).indexOf('\n') + 1);
    expect(body.startsWith('[zcode-crosschat] 未读')).toBe(true);
    expect(reportPrompt).toContain('status=blocked');
    expect(reportPrompt).toContain('缺主控裁令：先例在哪');
    expect(reportPrompt.indexOf('status=blocked')).toBeLessThan(reportPrompt.indexOf('收到 CrossChat 回执'));
    expect(reportPrompt).toContain('xc_read');
    // lead-notice 场景 prompt：同样正文首位带摘要要点（含 blocked 阻塞原因摘录）与
    // 行动提示，总长 ≤ 4000。
    const noticePrompt = String(leadMarkers[0]?.['prompt']);
    expect(noticePrompt.length).toBeLessThanOrEqual(4000);
    const noticeBody = noticePrompt.slice(noticePrompt.indexOf('[URGENT]') + noticePrompt.slice(noticePrompt.indexOf('[URGENT]')).indexOf('\n') + 1);
    expect(noticeBody.startsWith('[zcode-crosschat] 未读')).toBe(true);
    expect(noticePrompt).toContain('阻塞原因：缺主控裁令：先例在哪');
    expect(noticePrompt).toContain('xc_read');
    expect(noticePrompt).toContain('主控须处理回单通知');
  }, 60_000);

  it('b6-process-busy-target-zero-spawn-and-steer-busy-exception-spawns', async () => {
    const { stateRoot, markerDir, harness, env } = await setupCase('b6');
    const busyPid = await startSleeper(dirs[dirs.length - 1]!);
    const result = await runScenario(harness, ['b6', stateRoot, join(stateRoot, '..'), join(markerDir, 'peers'), String(busyPid)], env);
    expect(result.code, result.stderr).toBe(0);
    const busy = result.out?.['busy'] as Record<string, unknown>;
    const steer = result.out?.['steer'] as Record<string, unknown>;
    // 忙目标：零唤醒子进程、只落邮箱（结构化补醒标记）。
    expect(busy?.['delivered']).toBe('mailbox');
    const stored = (await readMailbox(stateRoot, 'default', 'w')).find((m) => m.content === '忙时投递不拉进程');
    expect(stored?.wakeDeferred).toBe('recipient-turn-running');
    expect(stored?.readAt).toBeUndefined();
    const events = engineEvents(stateRoot);
    expect(events.find((e) => e['event'] === 'wake-skipped')?.['reason']).toContain('recipient-turn-running');
    // steer 忙时例外：旧 pid 真被终止，新唤醒子进程照常拉起。
    expect(steer?.['delivered']).toBe('wake');
    expect(pidAlive(busyPid)).toBe(false);
    const markers = await waitForMarker(markerDir, 'sess_w', 15_000);
    expect(markers).toHaveLength(1);
    expect(markers[0]?.['prompt']).toContain('硬纠偏照常拉起');
    expect(events.filter((e) => e['event'] === 'wake' && e['to'] === 'w')).toHaveLength(1);
  }, 120_000);
});
