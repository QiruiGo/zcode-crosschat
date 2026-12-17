/**
 * v0.10.9（-03）L3 定向测试：**MCP server 入口的状态根来源审计**——真实子进程
 * 跑 esbuild 打包的真实源码（无 mock、无 vitest 运行时），服务进程启动时解析结果
 * 不是裸拼就往解析出的根落一条 `state-root-resolved{via, root, source:'mcp'}`。
 *
 * 覆盖（-03 验收 1）：
 * a. cwd 在带既存 `.crosschat` 的工作区子目录 → `via:'ancestor'`，恰一条，
 *    键集恰为 `ts, event, via, root, source`（无 sessionId）；
 * b. cwd 就是工作区本身（自带 `.crosschat`，裸拼形态）→ `initialize` 有应答
 *    （服务确实起来了）且**零** `state-root-resolved`（裸拼零噪声，与钩子口径一致；
 *    日志文件不存在也算没有）；
 * c. cwd 在状态根内部（`<ws>/.crosschat/x`）→ `via:'inside-root'`，恰一条。
 *
 * 隔离纪律（-03 任务单 §七，照 state-root-anchor-v0108-process.test.ts 的先例加严）：
 * - 产物与全部工作区/假 HOME/peers 都在系统 TEMP 下本用例 mkdtemp 的目录里；
 * - 子进程 env 是**显式最小集**（不继承 process.env）：宿主只给 SystemRoot/PATH/
 *   TEMP/TMP，HOME/USERPROFILE/APPDATA/LOCALAPPDATA/HOMEDRIVE/HOMEPATH 全指向
 *   临时假 HOME，XC_MESSAGING_DIR/ZCODE_PLUGIN_DATA（peer 根）与 ZCODE_HOME
 *   （宿主库基目录）、ZCODE_PLUGIN_ROOT（插件根）全部钉到临时目录——子进程不可能
 *   触到真实用户目录、真实宿主数据库、真实 peer 注册表；
 * - 刻意不含 ZCODE_PROJECT_DIR / CLAUDE_SESSION_ID / CLAUDE_PROJECT_DIR；
 * - `XC_WATCHDOG_MS=0` 不起看门狗定时器；windowsHide: true；结束子进程只按自己
 *   记下的 pid；stdout/stderr 全程收集进失败信息。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** 造既存协作根 <base>/.crosschat/{registry,teams,logs}。 */
function makeStateRoot(base: string): string {
  const root = join(base, '.crosschat');
  mkdirSync(join(root, 'registry', 'sessions'), { recursive: true });
  mkdirSync(join(root, 'teams', 'default'), { recursive: true });
  mkdirSync(join(root, 'logs'), { recursive: true });
  return root;
}

/** esbuild 打包真实 MCP server 源码到 TEMP（与 scripts/build.mjs 同款选项）。 */
async function bundleServer(caseDir: string): Promise<string> {
  const out = join(caseDir, 'server.mjs');
  await build({
    entryPoints: [join(SRC_ROOT, 'mcp', 'server.ts')],
    outfile: out,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    logLevel: 'silent',
  });
  return out;
}

/**
 * 子进程的**显式最小集** env：不展开、不继承 process.env。宿主定位类变量
 * （HOME 系 / peer 根 / 宿主库基目录 / 插件根）全部指向临时目录。
 */
function isolatedEnv(caseDir: string): NodeJS.ProcessEnv {
  const fakeHome = join(caseDir, 'home');
  mkdirSync(join(fakeHome, 'AppData', 'Roaming'), { recursive: true });
  mkdirSync(join(fakeHome, 'AppData', 'Local'), { recursive: true });
  mkdirSync(join(caseDir, 'peers'), { recursive: true });
  mkdirSync(join(caseDir, 'plugin-data'), { recursive: true });
  mkdirSync(join(caseDir, 'zcode-home'), { recursive: true });
  mkdirSync(join(caseDir, 'plugin-root'), { recursive: true });
  return {
    SystemRoot: process.env['SystemRoot'],
    PATH: process.env['PATH'],
    TEMP: tmpdir(),
    TMP: tmpdir(),
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    APPDATA: join(fakeHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'),
    HOMEDRIVE: fakeHome.slice(0, 2),
    HOMEPATH: fakeHome.slice(2),
    XC_MESSAGING_DIR: join(caseDir, 'peers'),
    ZCODE_PLUGIN_DATA: join(caseDir, 'plugin-data'),
    ZCODE_HOME: join(caseDir, 'zcode-home'),
    ZCODE_PLUGIN_ROOT: join(caseDir, 'plugin-root'),
    XC_WATCHDOG_MS: '0',
  };
}

interface ServerChild {
  child: ChildProcess;
  /** 自己记下的 pid：超时收尾只按它结束进程，绝不按进程名。 */
  pid: number | undefined;
  stdout: string;
  stderr: string;
}

function spawnServer(script: string, cwd: string, env: NodeJS.ProcessEnv): ServerChild {
  const child = spawn(process.execPath, [script], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const handle: ServerChild = { child, pid: child.pid, stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    handle.stdout += chunk;
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    handle.stderr += chunk;
  });
  return handle;
}

/** 带超时的轮询：到期仍不成立则抛出（describe() 惰性取当时的子进程输出）。 */
async function waitFor(condition: () => boolean, describe: () => string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((rest) => setTimeout(rest, 100));
  }
  if (!condition()) throw new Error(`timeout waiting for: ${describe()}`);
}

function engineEvents(root: string): Array<Record<string, unknown>> {
  const file = join(root, 'logs', 'engine.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
}

function stateRootResolvedEvents(root: string): Array<Record<string, unknown>> {
  return engineEvents(root).filter((event) => event['event'] === 'state-root-resolved');
}

function exited(handle: ServerChild): boolean {
  return handle.child.exitCode !== null || handle.child.signalCode !== null;
}

/** 关掉子进程 stdin 让它按 EOF 纪律自退；超时才按自己记下的 pid 结束它。 */
async function endStdinAndWaitExit(handle: ServerChild, timeoutMs = 10_000): Promise<void> {
  if (exited(handle)) return;
  const exitedPromise = new Promise<void>((done) => {
    handle.child.once('exit', () => done());
  });
  handle.child.stdin!.end();
  const winner = await Promise.race([
    exitedPromise.then(() => 'exit' as const),
    new Promise<'timeout'>((rest) => setTimeout(() => rest('timeout'), timeoutMs)),
  ]);
  if (winner === 'timeout') {
    if (handle.pid !== undefined) {
      try {
        process.kill(handle.pid);
      } catch {
        /* 已退出：无事可做 */
      }
    }
    await new Promise<void>((rest) => setTimeout(rest, 2_000));
  }
  expect(exited(handle), `server child did not exit; stderr: ${handle.stderr}`).toBe(true);
}

/** 兜底收尾：断言路径抛出时也只按自己记下的 pid 结束子进程。 */
async function killIfAlive(handle: ServerChild): Promise<void> {
  if (exited(handle) || handle.pid === undefined) return;
  try {
    process.kill(handle.pid);
  } catch {
    /* 已退出：无事可做 */
  }
  await new Promise<void>((rest) => setTimeout(rest, 500));
}

let serverScript = '';

beforeAll(async () => {
  serverScript = await bundleServer(tempDir('xc-v0109-bundle-'));
}, 60_000);

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

describe('v0.10.9-03 L3：MCP 入口状态根审计（真实子进程）', () => {
  it('v0109-mcp-audit-ancestor：子目录起服务 → 恰一条 state-root-resolved{via:ancestor, source:mcp}', async () => {
    const caseDir = tempDir('xc-v0109-a-');
    const ws = join(caseDir, 'ws');
    const root = makeStateRoot(ws);
    const sub = join(ws, 'sub');
    mkdirSync(sub, { recursive: true });
    const handle = spawnServer(serverScript, sub, isolatedEnv(caseDir));
    try {
      await waitFor(
        () => stateRootResolvedEvents(root).length > 0,
        () => `engine audit line in ${root}; stderr: ${handle.stderr}`,
      );
      await endStdinAndWaitExit(handle);
    } finally {
      await killIfAlive(handle);
    }
    const resolved = stateRootResolvedEvents(root);
    expect(resolved, `engine events: ${JSON.stringify(engineEvents(root))}`).toHaveLength(1);
    expect(resolved[0]!['via']).toBe('ancestor');
    expect(resolved[0]!['source']).toBe('mcp');
    expect(resolve(String(resolved[0]!['root']))).toBe(resolve(root));
    expect(Object.keys(resolved[0]!).sort()).toEqual(['event', 'root', 'source', 'ts', 'via']);
  }, 60_000);

  it('v0109-mcp-audit-bare-silent：工作区自带 .crosschat（裸拼）→ initialize 有应答且零 state-root-resolved', async () => {
    const caseDir = tempDir('xc-v0109-b-');
    const ws2 = join(caseDir, 'ws2');
    makeStateRoot(ws2);
    const handle = spawnServer(serverScript, ws2, isolatedEnv(caseDir));
    try {
      const probeId = 41;
      handle.child.stdin!.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: probeId,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'v0109-probe', version: '0.0.0' },
        },
      })}\n`);
      await waitFor(
        () => handle.stdout.includes(`"id":${probeId}}`),
        () => `initialize response on stdout; stdout: ${handle.stdout}; stderr: ${handle.stderr}`,
      );
      await endStdinAndWaitExit(handle);
    } finally {
      await killIfAlive(handle);
    }
    // 裸拼零噪声：日志文件不存在也算没有。
    expect(stateRootResolvedEvents(join(ws2, '.crosschat')), 'bare join must stay silent').toEqual([]);
  }, 60_000);

  it('v0109-mcp-audit-inside-root：工作目录在状态根内部 → 恰一条 via:inside-root', async () => {
    const caseDir = tempDir('xc-v0109-c-');
    const ws = join(caseDir, 'ws');
    const root = makeStateRoot(ws);
    const insideDir = join(root, 'x');
    mkdirSync(insideDir, { recursive: true });
    const handle = spawnServer(serverScript, insideDir, isolatedEnv(caseDir));
    try {
      await waitFor(
        () => stateRootResolvedEvents(root).length > 0,
        () => `engine audit line in ${root}; stderr: ${handle.stderr}`,
      );
      await endStdinAndWaitExit(handle);
    } finally {
      await killIfAlive(handle);
    }
    const resolved = stateRootResolvedEvents(root);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!['via']).toBe('inside-root');
    expect(resolved[0]!['source']).toBe('mcp');
    expect(resolve(String(resolved[0]!['root']))).toBe(resolve(root));
  }, 60_000);
});
