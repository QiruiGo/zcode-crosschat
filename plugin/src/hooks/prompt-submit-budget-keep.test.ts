import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { appendPeerQueue, readPeerQueue } from '../core/peermsg.js';
import { peerQueueFile } from '../core/peerdir.js';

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

it('leaves an undisplayed over-budget peer message queued after prompt injection', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'prompt-budget-state-'));
  const peerRoot = mkdtempSync(join(tmpdir(), 'prompt-budget-peers-'));
  const workspace = mkdtempSync(join(tmpdir(), 'prompt-budget-ws-'));
  dirs.push(stateRoot, peerRoot, workspace);
  Object.assign(h, { stateRoot, peerRoot, workspace });
  Object.assign(saved, {
    XC_INJECT_ITEM_CHARS: process.env.XC_INJECT_ITEM_CHARS,
    XC_INJECT_TOTAL_CHARS: process.env.XC_INJECT_TOTAL_CHARS,
  });
  process.env.XC_INJECT_ITEM_CHARS = '1000';
  process.env.XC_INJECT_TOTAL_CHARS = '1000';
  const base = { from: 'a', fromSessionId: 'a-session', hopChain: ['a'], via: 'pipe' as const };
  await appendPeerQueue(peerRoot, h.sessionId, { ...base, msgId: 'old-msg', text: 'OLD' + 'x'.repeat(4000), ts: 1 });
  await appendPeerQueue(peerRoot, h.sessionId, { ...base, msgId: 'new-msg', text: 'NEW', ts: 2 });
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
  const first = await run();
  expect(first).toContain('NEW');
  expect(first).not.toContain('OLD');
  expect((await readPeerQueue(peerRoot, h.sessionId)).map((item) => item.msgId)).toEqual(['old-msg']);
  const second = await run();
  expect(second).toContain('OLD');
  expect(second).not.toContain('NEW');
  expect(await readPeerQueue(peerRoot, h.sessionId)).toEqual([]);
}, 20000);
