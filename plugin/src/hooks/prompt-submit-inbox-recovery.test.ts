import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { appendPeerInbox } from '../core/peermsg.js';
import { peerInboxFile, peerQueueFile, writePeerBaseRecord } from '../core/peerdir.js';

const h = vi.hoisted(() => ({ stateRoot: '', peerRoot: '', workspace: '', sessionId: 'b-session' }));
vi.mock('./shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shared.js')>();
  return {
    ...actual,
    readStdinPayload: vi.fn(() => ({
      raw: { session_id: h.sessionId },
      str: (keySnake: string, keyCamel: string) => keySnake === "session_id" || keyCamel === "sessionId" ? h.sessionId : undefined,
    })),
    resolveHookContext: vi.fn(() => ({ workspace: h.workspace, stateRoot: h.stateRoot, sessionId: h.sessionId, event: 'UserPromptSubmit' })),
    peerRootFromEnv: vi.fn(() => h.peerRoot),
    logHookEvent: vi.fn(async () => {}),
    auditHookFailure: vi.fn(async () => {}),
  };
});
const dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('recovers a transport inbox message on prompt submit and never injects it twice', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'prompt-inbox-state-'));
  const peerRoot = mkdtempSync(join(tmpdir(), 'prompt-inbox-peers-'));
  const workspace = mkdtempSync(join(tmpdir(), 'prompt-inbox-ws-'));
  dirs.push(stateRoot, peerRoot, workspace);
  for (const key of ['XC_CROSSCHAT_INBOUND', 'XC_PEER_RECEIVE', 'XC_PEER_MAX_QUEUE_DEPTH']) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  Object.assign(h, { stateRoot, peerRoot, workspace });
  const now = Date.now();
  await writePeerBaseRecord(peerRoot, { sessionId: h.sessionId, cwd: workspace, pid: process.pid, startedAt: now, lastSeen: now, permissionMode: 'prompting', source: null });
  await appendPeerInbox(peerRoot, h.sessionId, {
    msgId: 'prompt-inbox-id', from: 'a', fromSessionId: 'a-session', hopChain: ['a'],
    text: 'PROMPT-INBOX', ts: now, via: 'file',
  });
  const run = async (): Promise<string> => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
      writes.push(String(args[0]));
      const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
      if (callback !== undefined) queueMicrotask(callback);
      return true;
    });
    vi.resetModules();
    try {
      await import('./prompt-submit.js');
      await vi.waitFor(() => expect(writes).toHaveLength(1));
      await vi.waitFor(() => expect(readdirSync(dirname(peerQueueFile(peerRoot, h.sessionId))).filter((name) => name.includes('.pending-'))).toEqual([]));
    } finally {
      spy.mockRestore();
    }
    expect(writes).toHaveLength(1);
    return (JSON.parse(writes[0]!) as { additionalContext: string }).additionalContext;
  };
  expect(await run()).toContain('PROMPT-INBOX');
  expect(existsSync(peerInboxFile(peerRoot, h.sessionId))).toBe(false);
  expect(await run()).not.toContain('PROMPT-INBOX');
}, 20000);
