import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, expect, it, vi } from 'vitest';
import { appendPeerQueue, confirmPeerQueuePending, preparePeerQueuePending, readPeerQueue } from '../core/peermsg.js';
import { peerQueueFile, writePeerBaseRecord } from '../core/peerdir.js';
import { getPeerServices, resetPeerServicesForTests } from './peer-services.js';
import { clearPeerSessionContext, setPeerSessionContext } from './peer-drain.js';
import { handleRead } from './tools-read.js';
import { payloadOf } from './protocol.js';
import { stopPeerEndpoint } from '../transport/pipe.js';

const fault = vi.hoisted(() => ({ failCommit: false, failSwapDelete: false, target: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const normalized = (path: unknown): string => String(path).replaceAll('\\', '/').toLowerCase();
  return {
    ...actual,
    rename: async (from: unknown, to: unknown) => {
      if (fault.failCommit && normalized(to) === fault.target) {
        fault.failCommit = false;
        throw Object.assign(new Error('injected atomic commit failure'), { code: 'EIO' });
      }
      return actual.rename(from as Parameters<typeof actual.rename>[0], to as Parameters<typeof actual.rename>[1]);
    },
    rm: async (path: unknown, ...args: unknown[]) => {
      if (fault.failSwapDelete && String(path).includes('.drain-')) {
        throw Object.assign(new Error('injected swap delete failure'), { code: 'EPERM' });
      }
      return (actual.rm as (p: unknown, a: unknown) => Promise<unknown>)(path, args[0]);
    },
  };
});

const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(async () => {
  fault.failCommit = false;
  fault.failSwapDelete = false;
  for (const child of children.splice(0)) child.kill();
  clearPeerSessionContext();
  resetPeerServicesForTests();
  await stopPeerEndpoint();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const item = (msgId: string, text = msgId) => ({
  msgId, from: 'a', fromSessionId: 'a-session', hopChain: ['a'], text, ts: 1, via: 'pipe' as const,
});

async function fixture() {
  const stateRoot = mkdtempSync(join(tmpdir(), 'drain-recovery-state-'));
  const peerRoot = mkdtempSync(join(tmpdir(), 'drain-recovery-peers-'));
  const workspace = mkdtempSync(join(tmpdir(), 'drain-recovery-ws-'));
  dirs.push(stateRoot, peerRoot, workspace);
  const sid = 'b-session';
  const now = Date.now();
  await writePeerBaseRecord(peerRoot, { sessionId: sid, cwd: workspace, pid: process.pid, startedAt: now, lastSeen: now, source: null });
  const deps = { stateRoot, workspace, env: { XC_MESSAGING_DIR: peerRoot } };
  await getPeerServices(deps).register({ name: 'b', sessionId: sid });
  setPeerSessionContext({ sessionId: sid, name: 'b', pid: process.pid, root: peerRoot });
  return { deps, stateRoot, peerRoot, sid, queueFile: peerQueueFile(peerRoot, sid) };
}

async function read(deps: Awaited<ReturnType<typeof fixture>>['deps'], limit = 10) {
  return payloadOf(await handleRead(deps, { scope: 'peer', limit }, 'unused')) as { count: number; envelopes: unknown[] };
}

it('recovers a legacy swap file after restart and delivers its unread message once', async () => {
  const { deps, peerRoot, sid, queueFile } = await fixture();
  await appendPeerQueue(peerRoot, sid, item('one', 'ONE'));
  await appendPeerQueue(peerRoot, sid, item('two', 'TWO'));
  const legacy = `${queueFile}.drain-legacy`;
  renameSync(queueFile, legacy);
  expect(existsSync(queueFile)).toBe(false);
  const first = await read(deps);
  expect(first.count).toBe(2);
  expect(JSON.stringify(first.envelopes)).toContain('ONE');
  expect(JSON.stringify(first.envelopes)).toContain('TWO');
  expect((await read(deps)).count).toBe(0);
  expect(existsSync(legacy)).toBe(false);
}, 20000);

it('merges overlapping legacy swap lines by message id without duplicate delivery', async () => {
  const { deps, peerRoot, sid, queueFile } = await fixture();
  await appendPeerQueue(peerRoot, sid, item('one', 'ONE'));
  await appendPeerQueue(peerRoot, sid, item('three', 'THREE'));
  const legacy = `${queueFile}.drain-overlap`;
  writeFileSync(legacy, [JSON.stringify(item('one', 'ONE')), JSON.stringify(item('two', 'TWO'))].join('\n') + '\n');
  const first = await read(deps);
  expect(first.count).toBe(3);
  const bodies = JSON.stringify(first.envelopes);
  expect(bodies.match(/ONE/g)).toHaveLength(1);
  expect(bodies.match(/TWO/g)).toHaveLength(1);
  expect(bodies.match(/THREE/g)).toHaveLength(1);
  expect((await read(deps)).count).toBe(0);
  expect(existsSync(legacy)).toBe(false);
}, 20000);

it('keeps merged messages readable when swap-file deletion fails', async () => {
  const { deps, peerRoot, sid, queueFile } = await fixture();
  await appendPeerQueue(peerRoot, sid, item('q1', 'Q1'));
  const legacy = `${queueFile}.drain-legacy`;
  writeFileSync(legacy, `${JSON.stringify(item('d1', 'D1'))}\n`);
  fault.failSwapDelete = true;
  const first = await read(deps);
  expect(first.count).toBe(2);
  expect(existsSync(legacy)).toBe(true);
  expect((await read(deps)).count).toBe(0);
  const audits = readFileSync(join(peerRoot, 'logs', 'peer.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).event as Record<string, unknown>);
  expect(audits.filter((event) => event.event === 'peer-swap-delete-error')).toHaveLength(1);
  fault.failSwapDelete = false;
  expect((await read(deps)).count).toBe(0);
  expect(existsSync(legacy)).toBe(false);
}, 20000);

it('unit: confirms hook pending records by message id without deleting sibling lines', async () => {
  const { peerRoot, sid } = await fixture();
  await appendPeerQueue(peerRoot, sid, item('one', 'ONE'));
  await appendPeerQueue(peerRoot, sid, item('two', 'TWO'));
  const prepared = await preparePeerQueuePending(peerRoot, sid, 10, (candidates) => new Set(candidates.map((entry) => entry.msgId)));
  expect(prepared.pendingFile).toBeDefined();
  await confirmPeerQueuePending(peerRoot, sid, prepared.pendingFile!, new Set(['one']));
  const pending = readFileSync(prepared.pendingFile!, 'utf8');
  expect(pending).not.toContain('one');
  expect(pending).toContain('two');
  expect(await readPeerQueue(peerRoot, sid)).toEqual([]);
}, 20000);

it('preserves the formal queue when the atomic commit fails', async () => {
  const { deps, peerRoot, sid, queueFile } = await fixture();
  await appendPeerQueue(peerRoot, sid, item('one', 'ONE'));
  await appendPeerQueue(peerRoot, sid, item('two', 'TWO'));
  const before = readFileSync(queueFile, 'utf8');
  fault.target = queueFile.replaceAll('\\', '/').toLowerCase();
  fault.failCommit = true;
  await expect(handleRead(deps, { scope: 'peer', limit: 1 }, 'unused')).rejects.toThrow('injected atomic commit failure');
  expect(readFileSync(queueFile, 'utf8')).toBe(before);
  expect(readdirSync(dirname(queueFile)).filter((name) => name.includes('.drain-'))).toEqual([]);
  expect((await read(deps)).count).toBe(2);
  expect((await read(deps)).count).toBe(0);
}, 20000);

it('recovers after a real child is killed at the leftover atomic commit point', async () => {
  const { deps, stateRoot, peerRoot, sid, queueFile } = await fixture();
  await appendPeerQueue(peerRoot, sid, item('one', 'ONE'));
  await appendPeerQueue(peerRoot, sid, item('two', 'TWO'));
  const bundle = join(stateRoot, 'peermsg-child.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../core/peermsg.ts', import.meta.url))],
    outfile: bundle, bundle: true, platform: 'node', target: 'node22', format: 'esm', logLevel: 'silent',
  });
  const script = `
    const fs = require('node:fs/promises');
    const original = fs.rename;
    fs.rename = async (...args) => {
      if (String(args[1]).replaceAll('\\\\', '/').toLowerCase() === process.argv[1]) {
        process.stdout.write('AT_COMMIT\\n');
        await new Promise(() => {});
      }
      return original(...args);
    };
    require('node:module').syncBuiltinESMExports();
    import(process.argv[2]).then(({ drainPeerQueue }) => drainPeerQueue(process.argv[3], process.argv[4], 1));
  `;
  const child = spawn(process.execPath, ['-e', script, queueFile.replaceAll('\\', '/').toLowerCase(), pathToFileURL(bundle).href, peerRoot, sid], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: tmpdir(), TMP: tmpdir(), XC_MESSAGING_DIR: peerRoot },
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not reach atomic commit')), 10000);
    child.stdout!.once('data', () => { clearTimeout(timer); resolve(); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  child.kill();
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  expect(readFileSync(queueFile, 'utf8')).toContain('TWO');
  expect((await read(deps)).count).toBe(2);
  expect((await read(deps)).count).toBe(0);
}, 20000);

it('presents each pending id once in the same response', async () => {
  const { deps, peerRoot, sid } = await fixture();
  await appendPeerQueue(peerRoot, sid, item('one', 'ONE'));
  await appendPeerQueue(peerRoot, sid, item('two', 'TWO'));
  const payload = await read(deps);
  expect(payload.count).toBe(2);
  expect(JSON.stringify(payload.envelopes).match(/ONE/g)).toHaveLength(1);
  expect(JSON.stringify(payload.envelopes).match(/TWO/g)).toHaveLength(1);
  expect((await read(deps)).count).toBe(0);
}, 20000);
