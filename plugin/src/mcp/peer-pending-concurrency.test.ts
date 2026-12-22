import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, expect, it, vi } from 'vitest';
import { appendPeerQueue, drainPeerQueue, preparePeerQueuePending, confirmPeerQueuePending, PEER_PENDING_GRACE_MS } from '../core/peermsg.js';
import { pidAlive } from '../core/lock.js';
import { peerQueueFile, writePeerBaseRecord } from '../core/peerdir.js';

const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const base = { from: 'a', fromSessionId: 'a-session', hopChain: ['a'], via: 'pipe' as const };

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'peer-pending-process-'));
  dirs.push(root);
  const workspace = join(root, 'ws');
  const stateRoot = join(workspace, '.crosschat');
  const peerRoot = join(root, 'peers');
  mkdirSync(join(stateRoot, 'registry', 'sessions'), { recursive: true });
  mkdirSync(join(stateRoot, 'teams', 'default'), { recursive: true });
  mkdirSync(join(stateRoot, 'logs'), { recursive: true });
  mkdirSync(peerRoot, { recursive: true });
  const sid = 'sess_hook';
  await writePeerBaseRecord(peerRoot, {
    sessionId: sid, cwd: workspace, pid: process.pid, startedAt: Date.now(), lastSeen: Date.now(), source: null,
  });
  const hook = join(root, 'prompt-submit.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../hooks/prompt-submit.ts', import.meta.url))],
    outfile: hook, bundle: true, platform: 'node', target: 'node22', format: 'esm', logLevel: 'silent',
  });
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: tmpdir(), TMP: tmpdir(),
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    XC_MESSAGING_DIR: peerRoot, ZCODE_PROJECT_DIR: workspace, CLAUDE_SESSION_ID: sid,
    XC_INJECT_ITEM_CHARS: '10000', XC_INJECT_TOTAL_CHARS: '10000',
  };
  const queueFile = peerQueueFile(peerRoot, sid);
  const pendingFiles = () => existsSync(dirname(queueFile))
    ? readdirSync(dirname(queueFile)).filter((name) => name.includes('.pending-') && name.endsWith('.jsonl'))
    : [];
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
  return { root, peerRoot, sid, queueFile, pendingFiles, run };
}

function contextOf(result: { stdout: string }): string {
  return (JSON.parse(result.stdout) as { additionalContext: string }).additionalContext;
}

it('does not merge a live hook owner pending batch into a second overlapping hook', async () => {
  const { root, peerRoot, sid, pendingFiles, run } = await fixture();
  for (let i = 0; i < 5; i += 1) {
    await appendPeerQueue(peerRoot, sid, { ...base, msgId: `live-${i}`, text: `LIVE-${i}`, ts: i + 1 });
  }
  const gate = join(root, 'release-output');
  const preload = join(root, 'hold-output.mjs');
  writeFileSync(preload, `import { existsSync } from 'node:fs';
    const original = process.stdout.write.bind(process.stdout);
    let pendingArgs;
    process.stdout.write = (...args) => {
      if (!existsSync(${JSON.stringify(gate)})) {
        pendingArgs = args;
        process.stderr.write('AT_OUTPUT\\n');
        const timer = setInterval(() => {
          if (!existsSync(${JSON.stringify(gate)})) return;
          clearInterval(timer);
          original(...pendingArgs);
        }, 10);
        return true;
      }
      return original(...args);
    };
  `);
  const firstPromise = run(preload);
  await vi.waitFor(() => expect(pendingFiles()).toHaveLength(1));
  const ownerFile = join(dirname(peerQueueFile(peerRoot, sid)), `${pendingFiles()[0]}.owner.json`);
  const owner = JSON.parse(readFileSync(ownerFile, 'utf8')) as { pid: number; startedAt: number };
  expect(owner.pid).toBeGreaterThan(0);
  expect(owner.startedAt).toBeLessThanOrEqual(Date.now());
  expect(Date.now() - owner.startedAt).toBeLessThan(120000);
  expect(pidAlive(owner.pid)).toBe(true);
  const second = await run();
  expect(second.code).toBe(0);
  expect(contextOf(second), second.stderr).not.toContain('LIVE-');
  writeFileSync(gate, 'go');
  const first = await firstPromise;
  expect(first.code).toBe(0);
  const combined = contextOf(first) + contextOf(second);
  for (let i = 0; i < 5; i += 1) expect(combined.match(new RegExp(`LIVE-${i}`, 'g'))).toHaveLength(1);
  expect(pendingFiles()).toEqual([]);
}, 30000);

it('recovers a pending record whose live owner exceeded the grace period', async () => {
  const { peerRoot, sid, pendingFiles } = await fixture();
  await appendPeerQueue(peerRoot, sid, { ...base, msgId: 'stale-owner', text: 'STALE-OWNER', ts: 1 });
  const first = await preparePeerQueuePending(peerRoot, sid, 10, (candidates) => new Set(candidates.map((entry) => entry.msgId)));
  expect(first.items.map((entry) => entry.msgId)).toEqual(['stale-owner']);
  const ownerFile = join(dirname(peerQueueFile(peerRoot, sid)), `${pendingFiles()[0]}.owner.json`);
  const owner = JSON.parse(readFileSync(ownerFile, 'utf8')) as { pid: number; startedAt: number };
  writeFileSync(ownerFile, `${JSON.stringify({ ...owner, startedAt: Date.now() - PEER_PENDING_GRACE_MS - 1 })}\n`);
  const second = await preparePeerQueuePending(peerRoot, sid, 10, (candidates) => new Set(candidates.map((entry) => entry.msgId)));
  expect(second.items.map((entry) => entry.msgId)).toEqual(['stale-owner']);
  expect(second.pendingFile).toBeDefined();
  await confirmPeerQueuePending(peerRoot, sid, second.pendingFile!, new Set(['stale-owner']));
  expect(pendingFiles()).toEqual([]);
}, 30000);

it('recovers a committed batch when the success marker write was interrupted', async () => {
  const { peerRoot, sid, pendingFiles } = await fixture();
  await appendPeerQueue(peerRoot, sid, { ...base, msgId: 'marker-missing', text: 'MARKER-MISSING', ts: 1 });
  const first = await preparePeerQueuePending(peerRoot, sid, 10, (candidates) => new Set(candidates.map((entry) => entry.msgId)));
  expect(first.items.map((entry) => entry.msgId)).toEqual(['marker-missing']);
  const ownerFile = join(dirname(peerQueueFile(peerRoot, sid)), `${pendingFiles()[0]}.owner.json`);
  const owner = JSON.parse(readFileSync(ownerFile, 'utf8')) as { pid: number; startedAt: number; committed?: boolean };
  writeFileSync(ownerFile, `${JSON.stringify({ pid: owner.pid, startedAt: Date.now() - PEER_PENDING_GRACE_MS - 1, committed: false })}\n`);
  const second = await preparePeerQueuePending(peerRoot, sid, 10, (candidates) => new Set(candidates.map((entry) => entry.msgId)));
  expect(second.items.map((entry) => entry.msgId)).toEqual(['marker-missing']);
  await confirmPeerQueuePending(peerRoot, sid, second.pendingFile!, new Set(['marker-missing']));
}, 30000);

it('discards a dead owner pending batch when the crash happened before queue commit', async () => {
  const { root, peerRoot, sid, queueFile, pendingFiles, run } = await fixture();
  await appendPeerQueue(peerRoot, sid, { ...base, msgId: 'crash-before-commit', text: 'CRASH-BEFORE-COMMIT', ts: 1 });
  const preload = join(root, 'crash-before-commit.mjs');
  writeFileSync(preload, `import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const originalRm = fs.rm;
    const target = ${JSON.stringify(queueFile.replaceAll('\\', '/').toLowerCase())};
    fs.rm = async (path, ...args) => {
      if (String(path).replaceAll('\\\\', '/').toLowerCase() === target) process.exit(99);
      return originalRm(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const crashed = await run(preload);
  expect(crashed.code, crashed.stderr).toBe(99);
  expect(crashed.stdout).toBe('');
  expect(pendingFiles()).toHaveLength(1);
  expect(readFileSync(queueFile, 'utf8')).toContain('CRASH-BEFORE-COMMIT');

  const toolItems = await drainPeerQueue(peerRoot, sid);
  expect(toolItems.map((entry) => entry.msgId)).toEqual(['crash-before-commit']);
  const next = await run();
  expect(next.code, next.stderr).toBe(0);
  expect(contextOf(next)).not.toContain('CRASH-BEFORE-COMMIT');
  expect(pendingFiles()).toEqual([]);
}, 30000);

it('removes failed hook staging so tool and next hook present each message once', async () => {
  const { root, peerRoot, sid, queueFile, pendingFiles, run } = await fixture();
  for (let i = 0; i < 3; i += 1) {
    await appendPeerQueue(peerRoot, sid, { ...base, msgId: `commit-${i}`, text: `COMMIT-${i}`, ts: i + 1 });
  }
  const preload = join(root, 'fail-queue-commit.mjs');
  writeFileSync(preload, `import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const originalRename = fs.rename;
    const originalRm = fs.rm;
    const target = ${JSON.stringify(queueFile.replaceAll('\\', '/').toLowerCase())};
    const matches = (path) => String(path).replaceAll('\\\\', '/').toLowerCase() === target;
    fs.rename = async (from, to) => {
      if (matches(to)) throw Object.assign(new Error('queue commit busy'), { code: 'EBUSY' });
      return originalRename(from, to);
    };
    fs.rm = async (path, ...args) => {
      if (matches(path)) throw Object.assign(new Error('queue commit busy'), { code: 'EBUSY' });
      return originalRm(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const failed = await run(preload);
  expect(failed.code, failed.stderr).toBe(0);
  expect(contextOf(failed)).toBe('');
  expect(pendingFiles()).toEqual([]);
  const toolItems = await drainPeerQueue(peerRoot, sid);
  expect(toolItems.map((entry) => entry.msgId)).toEqual(['commit-0', 'commit-1', 'commit-2']);
  const retry = await run();
  expect(retry.code).toBe(0);
  const combined = JSON.stringify(toolItems.map((entry) => entry.text)) + contextOf(retry);
  for (let i = 0; i < 3; i += 1) expect(combined.match(new RegExp(`COMMIT-${i}`, 'g'))).toHaveLength(1);
}, 30000);
