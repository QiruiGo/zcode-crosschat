/** v0.10.10-03：真实子进程跨进程竞争（MCP 拒绝回执 + 直接追加接口）。 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({
  armed: false,
  target: null as string | null,
  entered: false,
  release: null as (() => void) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (file: unknown, data: unknown, options: unknown) => {
      if (gate.armed && gate.target !== null && typeof file === 'string'
        && file.startsWith(gate.target) && file.endsWith('.tmp')) {
        if (!gate.entered) {
          gate.entered = true;
          gate.release = () => { gate.armed = false; };
        }
        while (gate.armed) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return (actual.writeFile as (f: unknown, d: unknown, o: unknown) => Promise<void>)(file, data, options);
    },
  };
});

import { acknowledgeMailbox, appendMailbox, createMessage } from '../core/mailbox.js';
import { inboxFile } from '../core/paths.js';
import { withTeamLock } from '../core/lock.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { writeSession } from '../core/registry.js';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
const children: Array<{ child: ChildProcess; exit: Promise<void> }> = [];
let serverScript = '';
let appendScript = '';
let root = '';
let stateRoot = '';
const savedEnv: Array<[string, string | undefined]> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function isolatedEnv(caseDir: string): NodeJS.ProcessEnv {
  const fakeHome = join(caseDir, 'home');
  return {
    SystemRoot: process.env['SystemRoot'], PATH: process.env['PATH'], TEMP: tmpdir(), TMP: tmpdir(),
    HOME: fakeHome, USERPROFILE: fakeHome,
    APPDATA: join(fakeHome, 'AppData', 'Roaming'), LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'),
    HOMEDRIVE: fakeHome.slice(0, 2), HOMEPATH: fakeHome.slice(2),
    XC_MESSAGING_DIR: join(caseDir, 'peers'), ZCODE_PLUGIN_DATA: join(caseDir, 'plugin-data'),
    ZCODE_HOME: join(caseDir, 'zcode-home'), ZCODE_PLUGIN_ROOT: join(caseDir, 'plugin-root'),
    XC_WATCHDOG_MS: '0', XC_INBOUND_MODE: 'refuse', XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off',
  };
}

function launch(script: string, cwd: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  const child = spawn(process.execPath, [script, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exit = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const handle = { child, exit };
  children.push(handle);
  return handle;
}

async function closeStdinAndWait(handle: { child: ChildProcess; exit: Promise<void> }, timeoutMs = 10_000): Promise<void> {
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) return;
  handle.child.stdin!.end();
  const result = await Promise.race([
    handle.exit.then(() => 'exit' as const),
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), timeoutMs)),
  ]);
  if (result === 'timeout') throw new Error(`child pid ${handle.child.pid} did not exit after stdin EOF`);
}

interface RpcReply { jsonrpc: string; id?: number; result?: Record<string, unknown>; error?: unknown }
class Rpc {
  private nextId = 1;
  private buffer = '';
  private waiters = new Map<number, { resolve(value: RpcReply): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  constructor(private child: ChildProcess) {
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      this.buffer += chunk;
      let newline = this.buffer.indexOf('\n');
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line !== '') {
          try {
            const reply = JSON.parse(line) as RpcReply;
            if (reply.id !== undefined) {
              const waiter = this.waiters.get(reply.id);
              if (waiter !== undefined) {
                clearTimeout(waiter.timer);
                this.waiters.delete(reply.id);
                waiter.resolve(reply);
              }
            }
          } catch { /* 非协议输出不入 RPC 分派 */ }
        }
        newline = this.buffer.indexOf('\n');
      }
    });
  }
  request(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<RpcReply> {
    const id = this.nextId++;
    return new Promise<RpcReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`timeout waiting for ${method}; child pid ${this.child.pid}`));
      }, timeoutMs);
      this.waiters.set(id, { resolve, reject, timer });
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  notify(method: string): void {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }
}

function payload(reply: RpcReply): Record<string, unknown> {
  const result = reply.result ?? {};
  const content = result['content'];
  if (!Array.isArray(content)) return {};
  for (const item of content) {
    if (typeof item === 'object' && item !== null && typeof (item as { text?: unknown }).text === 'string') {
      try { return JSON.parse((item as { text: string }).text) as Record<string, unknown>; } catch { /* 人可读块 */ }
    }
  }
  return {};
}

async function seedTeam(): Promise<void> {
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
  team.members.push(
    { key: 'a', sessionId: 'sess_a', role: 'peer', joinedAt: now, lastSeen: now, identity: 'self' },
    { key: 'b', sessionId: 'sess_b', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
  );
  team.leadKey = 'a';
  await writeTeam(stateRoot, team);
  for (const sid of ['sess_a', 'sess_b']) await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(inboxFile(stateRoot, 'default', 'b'), 'utf8');
  return raw.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForParked(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!gate.entered) {
    if (Date.now() > deadline) throw new Error('rewrite window not reached');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function settledWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return Promise.race([promise.then(() => true, () => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), timeoutMs))]);
}

beforeAll(async () => {
  const bundleDir = tempDir('xc-v01010-process-bundle-');
  serverScript = join(bundleDir, 'server.mjs');
  await build({ entryPoints: [join(SRC_ROOT, 'mcp', 'server.ts')], outfile: serverScript, bundle: true, platform: 'node', target: 'node22', format: 'esm', logLevel: 'silent' });
  const entry = join(bundleDir, 'append-entry.ts');
  await writeFile(entry, `import { appendMailbox } from ${JSON.stringify(join(SRC_ROOT, 'core', 'mailbox.ts'))};\n`
    + `const [stateRoot, teamId, agentKey, raw] = process.argv.slice(2);\n`
    + `process.stdin.resume();\nprocess.stdin.once('data', async () => {\n`
    + `  await appendMailbox(stateRoot, teamId, agentKey, JSON.parse(raw));\n`
    + `  process.stdout.write('appended\\n');\n  process.stdin.pause();\n});\n`, 'utf8');
  appendScript = join(bundleDir, 'append.mjs');
  await build({ entryPoints: [entry], outfile: appendScript, bundle: true, platform: 'node', target: 'node22', format: 'esm', logLevel: 'silent' });
}, 60_000);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-process-case-'));
  dirs.push(root);
  stateRoot = join(root, '.crosschat');
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    savedEnv.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
  for (const dir of ['home/AppData/Roaming', 'home/AppData/Local', 'peers', 'plugin-data', 'zcode-home', 'plugin-root']) {
    await mkdir(join(root, dir), { recursive: true });
  }
  await seedTeam();
  await appendMailbox(stateRoot, 'default', 'b', createMessage('a', 'b', 'seed X'));
});

afterEach(async () => {
  try {
    gate.release?.();
    gate.armed = false;
    gate.target = null;
    gate.entered = false;
    gate.release = null;
    for (const handle of children.splice(0)) await closeStdinAndWait(handle);
  } finally {
    for (const [key, value] of savedEnv.splice(0)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

afterAll(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('v0.10.10-03：跨进程邮箱追加互斥', () => {
  it('Q1 真实 MCP 拒绝回执在窗口内不返回，放行后 X/拒收回执各一行', async () => {
    const handle = launch(serverScript, root, isolatedEnv(root));
    const rpc = new Rpc(handle.child);
    await rpc.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mutex-test', version: '0.0.0' } });
    rpc.notify('notifications/initialized');
    const identified = await rpc.request('tools/call', { name: 'xc_identify', arguments: { name: 'b', sessionId: 'sess_b', role: 'worker' } });
    expect(identified.error).toBeUndefined();
    gate.target = inboxFile(stateRoot, 'default', 'b');
    gate.armed = true;
    const mutating = withTeamLock(stateRoot, 'default', async () => {
      const before = await rows();
      await acknowledgeMailbox(stateRoot, 'default', 'b', [String(before[0]!['id'])]);
    });
    let relay: Promise<RpcReply> | undefined;
    try {
      await waitForParked();
      relay = rpc.request('tools/call', { name: 'xc_relay', arguments: { to: 'a', msg: 'refused Y' } }, 20_000);
      const returnedInWindow = await settledWithin(relay, 2_000);
      gate.release?.();
      await mutating;
      const reply = await relay;
      const onDisk = await rows();
      const receipts = onDisk.filter((row) => {
        try { return (JSON.parse(String(row['content'])) as Record<string, unknown>)['type'] === 'delivery-refused'; } catch { return false; }
      });
      expect({ returnedInWindow, receiptCount: receipts.length }).toEqual({ returnedInWindow: false, receiptCount: 1 });
      expect(onDisk.filter((row) => row['content'] === 'seed X')).toHaveLength(1);
      expect(onDisk.find((row) => row['content'] === 'seed X')?.['readAt']).toBeDefined();
      expect(payload(reply)).toMatchObject({ error: 'inbound_refused' });
      expect(typeof payload(reply)['receiptMessageId']).toBe('string');
    } finally {
      gate.release?.();
      await mutating;
      await relay;
    }
  }, 60_000);

  it('Q2 直接追加接口的确定性竞争：窗口内不退出，放行后退出码 0 且 Y 恰好一行', async () => {
    const y = createMessage('a', 'b', 'direct Y');
    const handle = launch(appendScript, root, isolatedEnv(root), [stateRoot, 'default', 'b', JSON.stringify(y)]);
    let appended = false;
    let stdout = '';
    let stderr = '';
    handle.child.stdout.setEncoding('utf8');
    handle.child.stdout.on('data', (chunk: string) => { stdout += chunk; if (stdout.includes('appended\n')) appended = true; });
    handle.child.stderr.setEncoding('utf8');
    handle.child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    gate.target = inboxFile(stateRoot, 'default', 'b');
    gate.armed = true;
    const mutating = withTeamLock(stateRoot, 'default', async () => {
      const before = await rows();
      await acknowledgeMailbox(stateRoot, 'default', 'b', [String(before[0]!['id'])]);
    });
    try {
      await waitForParked();
      handle.child.stdin!.write(`${JSON.stringify([stateRoot, 'default', 'b', y])}\n`);
      const returnedInWindow = await settledWithin(handle.exit, 2_000);
      gate.release?.();
      await mutating;
      await closeStdinAndWait(handle);
      const onDisk = await rows();
      expect({ returnedInWindow, appended, exitCode: handle.child.exitCode, yCount: onDisk.filter((row) => row['id'] === y.id).length, stderr })
        .toEqual({ returnedInWindow: false, appended: true, exitCode: 0, yCount: 1, stderr: '' });
    } finally {
      gate.release?.();
      await mutating;
      handle.child.stdin!.end();
      await handle.exit;
    }
  }, 60_000);
});
