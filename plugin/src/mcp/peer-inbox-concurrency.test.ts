import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { appendJsonl } from '../core/jsonl.js';
import { appendPeerInbox, readPeerInbox } from '../core/peermsg.js';
import { peerInboxFile, writePeerBaseRecord } from '../core/peerdir.js';
import { recoverPeerInbox } from './peer-inbox.js';

const barrier = vi.hoisted(() => ({ reads: 0, entered: false, target: '', release: undefined as (() => void) | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (path: unknown, ...args: unknown[]) => {
      const result = await (actual.readFile as (p: unknown, a: unknown) => Promise<unknown>)(path, args[0]);
      if (String(path) === barrier.target) {
        barrier.reads += 1;
        if (barrier.reads === 2) {
          barrier.entered = true;
          await new Promise<void>((resolve) => { barrier.release = resolve; });
        }
      }
      return result;
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  barrier.reads = 0;
  barrier.entered = false;
  barrier.release?.();
  barrier.release = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const item = (msgId: string) => ({
  msgId, from: 'a', fromSessionId: 'a-session', hopChain: ['a'], text: msgId, ts: 1, via: 'file' as const,
});

it('preserves an unlocked legacy append that arrives while inbox cleanup is replacing the file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'peer-inbox-race-'));
  dirs.push(root);
  const workspace = join(root, 'workspace');
  const stateRoot = join(workspace, '.crosschat');
  const peerRoot = join(root, 'peers');
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(peerRoot, { recursive: true });
  const sid = 'b-session';
  const inbox = peerInboxFile(peerRoot, sid);
  mkdirSync(dirname(inbox), { recursive: true });
  await writePeerBaseRecord(peerRoot, {
    sessionId: sid, cwd: workspace, pid: process.pid, startedAt: Date.now(), lastSeen: Date.now(), source: null,
  });
  await appendPeerInbox(peerRoot, sid, item('old'));
  const deps = { stateRoot, workspace, env: { XC_MESSAGING_DIR: peerRoot } as NodeJS.ProcessEnv };
  Object.assign(barrier, { target: inbox, reads: 0 });

  const recovery = recoverPeerInbox(deps, peerRoot, sid);
  await vi.waitFor(() => expect(barrier.release).toBeTypeOf('function'));
  // Model an older sender that still appends without the inbox file lock.
  await appendJsonl(inbox, [JSON.stringify(item('during-cleanup'))]);
  expect(readFileSync(inbox, 'utf8')).toContain('during-cleanup');
  barrier.release!();
  await recovery;

  const remaining = await readPeerInbox(peerRoot, sid);
  expect(remaining.map((entry) => entry.msgId)).toContain('during-cleanup');
  expect(existsSync(inbox)).toBe(true);
}, 20000);
