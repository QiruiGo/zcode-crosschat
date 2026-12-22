import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, expect, it } from 'vitest';
import { appendPeerQueue, readPeerQueue } from '../core/peermsg.js';
import { peerQueueFile, writePeerBaseRecord } from '../core/peerdir.js';

const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'prompt-process-'));
  dirs.push(root);
  const workspace = join(root, 'ws');
  const stateRoot = join(workspace, '.crosschat');
  const peerRoot = join(root, 'peers');
  mkdirSync(join(stateRoot, 'registry', 'sessions'), { recursive: true });
  mkdirSync(join(stateRoot, 'teams', 'default'), { recursive: true });
  mkdirSync(join(stateRoot, 'logs'), { recursive: true });
  mkdirSync(peerRoot, { recursive: true });
  const sid = 'sess_hook';
  await writePeerBaseRecord(peerRoot, { sessionId: sid, cwd: workspace, pid: process.pid, startedAt: Date.now(), lastSeen: Date.now(), permissionMode: 'prompting', source: null });
  const hook = join(root, 'prompt-submit.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('./prompt-submit.ts', import.meta.url))], outfile: hook,
    bundle: true, platform: 'node', target: 'node22', format: 'esm', logLevel: 'silent',
  });
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: tmpdir(), TMP: tmpdir(),
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    XC_MESSAGING_DIR: peerRoot, ZCODE_PROJECT_DIR: workspace, CLAUDE_SESSION_ID: sid,
    XC_INJECT_ITEM_CHARS: '1000', XC_INJECT_TOTAL_CHARS: '1000',
  };
  const queueFile = peerQueueFile(peerRoot, sid);
  const pendingFiles = () => existsSync(dirname(queueFile))
    ? readdirSync(dirname(queueFile)).filter((name) => name.includes('.pending-') && name.endsWith('.jsonl'))
    : [];
  const inboundAudits = () => {
    const file = join(stateRoot, 'logs', 'engine.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event?: string }).filter((event) => event.event === 'hook-peer-inbound');
  };
  const run = (preload?: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [...(preload === undefined ? [] : ['--import', pathToFileURL(preload).href]), hook], {
      cwd: workspace, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ prompt: 'hi' }));
  });
  return { root, workspace, stateRoot, peerRoot, sid, queueFile, pendingFiles, inboundAudits, run };
}

const base = { from: 'a', fromSessionId: 'a-session', hopChain: ['a'], via: 'pipe' as const };

it('real hook process leaves OLD pending and never represents NEW twice', async () => {
  const { peerRoot, sid, pendingFiles, inboundAudits, run } = await fixture();
  await appendPeerQueue(peerRoot, sid, { ...base, msgId: 'old-msg', text: 'OLD' + 'x'.repeat(4000), ts: 1 });
  await appendPeerQueue(peerRoot, sid, { ...base, msgId: 'new-msg', text: 'NEW', ts: 2 });
  const first = await run();
  expect(first.code).toBe(0);
  const firstText = (JSON.parse(first.stdout) as { additionalContext: string }).additionalContext;
  expect(firstText).toContain('NEW');
  expect(firstText).not.toContain('OLD');
  expect(pendingFiles()).toEqual([]);
  expect(inboundAudits()).toHaveLength(1);
  expect((await readPeerQueue(peerRoot, sid)).map((item) => item.msgId)).toEqual(['old-msg']);
  const second = await run();
  expect(second.code).toBe(0);
  const secondText = (JSON.parse(second.stdout) as { additionalContext: string }).additionalContext;
  expect(secondText).toContain('OLD');
  expect(secondText).not.toContain('NEW');
  expect(inboundAudits()).toHaveLength(2);
  expect(await readPeerQueue(peerRoot, sid)).toEqual([]);
}, 30000);

it('real hook process does not confirm when stdout write fails', async () => {
  const { root, peerRoot, sid, pendingFiles, inboundAudits, run } = await fixture();
  await appendPeerQueue(peerRoot, sid, { ...base, msgId: 'm-1', text: 'RETRY-ME', ts: 1 });
  const preload = join(root, 'fail-write.mjs');
  writeFileSync(preload, `process.stdout.write = (_chunk, encodingOrCallback, callback) => {
    const cb = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    queueMicrotask(() => cb?.(new Error('EPIPE-simulated')));
    return true;
  };\n`);
  const failed = await run(preload);
  expect(failed.code, failed.stderr).toBe(0);
  expect(failed.stdout).toBe('');
  expect(pendingFiles()).toHaveLength(1);
  expect(inboundAudits()).toEqual([]);
  expect(await readPeerQueue(peerRoot, sid)).toEqual([]);
  const retry = await run();
  expect(retry.code).toBe(0);
  expect((JSON.parse(retry.stdout) as { additionalContext: string }).additionalContext).toContain('RETRY-ME');
  expect(pendingFiles()).toEqual([]);
}, 30000);

it('real hook process audits confirmation failure and keeps pending for retry', async () => {
  const { root, stateRoot, peerRoot, sid, pendingFiles, run } = await fixture();
  await appendPeerQueue(peerRoot, sid, { ...base, msgId: 'm-1', text: 'CONFIRM-RETRY', ts: 1 });
  const preload = join(root, 'fail-confirm.mjs');
  writeFileSync(preload, `import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const original = fs.rm;
    fs.rm = async (path, ...args) => {
      if (String(path).includes('.pending-')) throw new Error('confirm-failed');
      return original(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const first = await run(preload);
  expect(first.code, first.stderr).toBe(0);
  expect((JSON.parse(first.stdout) as { additionalContext: string }).additionalContext).toContain('CONFIRM-RETRY');
  expect(pendingFiles()).toHaveLength(1);
  const log = readFileSync(join(stateRoot, 'logs', 'engine.jsonl'), 'utf8');
  expect(log).toContain('prompt-submit-peer-write');
  expect(log).toContain('confirm-failed');
  const retry = await run();
  expect(retry.code, retry.stderr).toBe(0);
  expect((JSON.parse(retry.stdout) as { additionalContext: string }).additionalContext).toContain('CONFIRM-RETRY');
  expect(pendingFiles()).toEqual([]);
}, 30000);

it('real hook process killed before output redelivers its durable pending record', async () => {
  const { root, peerRoot, sid, pendingFiles, run } = await fixture();
  await appendPeerQueue(peerRoot, sid, { ...base, msgId: 'm-1', text: 'KILL-RETRY', ts: 1 });
  const preload = join(root, 'stop-before-write.mjs');
  writeFileSync(preload, `process.stdout.write = () => { process.stderr.write('BEFORE_OUTPUT\\n'); return true; };\n`);
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, join(root, 'prompt-submit.mjs')], {
    cwd: join(root, 'ws'), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: tmpdir(), TMP: tmpdir(),
      HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
      XC_MESSAGING_DIR: peerRoot, ZCODE_PROJECT_DIR: join(root, 'ws'), CLAUDE_SESSION_ID: sid,
      XC_INJECT_ITEM_CHARS: '1000', XC_INJECT_TOTAL_CHARS: '1000',
    },
  });
  children.push(child);
  child.stdin.end(JSON.stringify({ prompt: 'hi' }));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('hook did not reach output')), 10000);
    child.stderr!.once('data', () => { clearTimeout(timer); resolve(); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
  child.kill();
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  expect(pendingFiles()).toHaveLength(1);
  expect(await readPeerQueue(peerRoot, sid)).toEqual([]);
  const retry = await run();
  expect(retry.code).toBe(0);
  expect((JSON.parse(retry.stdout) as { additionalContext: string }).additionalContext).toContain('KILL-RETRY');
  expect(pendingFiles()).toEqual([]);
}, 30000);
