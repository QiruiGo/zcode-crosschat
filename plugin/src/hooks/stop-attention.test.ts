import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  payload: undefined as undefined | { raw: Record<string, unknown>; str: (a: string, b: string) => string | undefined },
  root: '',
  readStdinPayload: vi.fn(() => mocks.payload),
  resolveHookContext: vi.fn(() => ({ workspace: mocks.root, stateRoot: mocks.root, sessionId: 'sess-a', event: 'Stop' })),
  logHookEvent: vi.fn(async () => {}),
  auditHookFailure: vi.fn(async () => {}),
  boundOrStoppedNamesForSession: vi.fn(async () => []),
  emitAdditionalContext: vi.fn(),
  readBoundStoppedMemberFinalMessages: vi.fn(async () => ({ names: [], messages: [] })),
  markStoppedMemberFinalMessagesShown: vi.fn(async () => {}),
}));
vi.mock('./shared.js', () => ({ ...mocks, MailboxReadError: class MailboxReadError extends Error {}, HOOK_LOCK_WAIT_MS: 2000 }));
vi.mock('../core/registry.js', () => ({ markSessionIdle: vi.fn(async () => null) }));
vi.mock('../core/snapshot.js', () => ({ refreshSnapshot: vi.fn(async () => {}) }));

let root: string;
let runStopHook: typeof import('./stop.js').runStopHook;

function input(text: string, active = false): void {
  const raw = { session_id: 'sess-a', timestamp: Date.now(), turnId: 'turn-1', last_assistant_message: text, stop_hook_active: active };
  mocks.payload = { raw, str: (a, b) => typeof raw[a as keyof typeof raw] === 'string' ? raw[a as keyof typeof raw] as string : typeof raw[b as keyof typeof raw] === 'string' ? raw[b as keyof typeof raw] as string : undefined };
}
function mark(): void {
  mkdirSync(join(root, 'attention', 'inflight'), { recursive: true });
  writeFileSync(join(root, 'attention', 'inflight', 'sess-a.json'), JSON.stringify({ spawnedAt: Date.now() - 10, scene: 'message', by: 'alice', teamId: 'default' }));
}

beforeEach(async () => {
  vi.clearAllMocks();
  delete process.env['CLAUDE_SESSION_ID'];
  root = mkdtempSync(join(tmpdir(), 'xc-stop-attention-'));
  mocks.root = root;
  mocks.payload = undefined;
  ({ runStopHook } = await import('./stop.js'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('Stop attention integration', () => {
  it('captures a marked headless reply without changing Stop stdout', async () => {
    mark();
    input('请用户确认');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runStopHook();
    expect(readFileSync(join(root, 'attention', 'default.jsonl'), 'utf8')).toContain('请用户确认');
    expect(stdout).not.toHaveBeenCalled();
  });
  it('does not capture an unmarked interactive reply', async () => {
    input('interactive');
    await runStopHook();
    expect(existsSync(join(root, 'attention', 'default.jsonl'))).toBe(false);
  });
  it('does not duplicate the second Stop of the same turn', async () => {
    mark();
    input('first');
    await runStopHook();
    input('second', true);
    await runStopHook();
    expect(readFileSync(join(root, 'attention', 'default.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
  });
  it('keeps output and completion intact when attention storage fails', async () => {
    mark();
    mkdirSync(join(root, 'attention', 'default.jsonl'), { recursive: true });
    input('cannot persist');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(runStopHook()).resolves.toBeUndefined();
    expect(stdout).not.toHaveBeenCalled();
    expect(readFileSync(join(root, 'logs', 'engine.jsonl'), 'utf8')).toContain('attention-capture-failed');
  });
});
