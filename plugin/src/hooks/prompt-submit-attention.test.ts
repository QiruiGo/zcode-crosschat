import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  root: '',
  headlessSelf: false,
  interrupt: false,
  budget: 16000,
  nudge: false,
  names: [] as string[],
}));
vi.mock('./shared.js', async () => {
  const actual = await vi.importActual<typeof import('./shared.js')>('./shared.js');
  return {
    ...actual,
    readStdinPayload: () => ({ raw: { session_id: 'sess-a', prompt: 'hello' }, str: (a: string, b: string) => a === 'session_id' || b === 'sessionId' ? 'sess-a' : a === 'prompt' ? 'hello' : undefined }),
    resolveHookContext: () => ({ workspace: state.root, stateRoot: state.root, sessionId: 'sess-a', event: 'UserPromptSubmit' }),
    logHookEvent: vi.fn(async () => {}),
    auditHookFailure: vi.fn(async () => {}),
    refreshSessionRegistration: vi.fn(async () => {}),
    sweepStaleProvisioning: vi.fn(async () => []),
    boundOrStoppedNamesForSession: vi.fn(async () => state.names),
    collectBoundUnread: vi.fn(async () => ({ names: state.names, messages: [], history: [], team: undefined, peers: [] })),
    confirmBoundUnread: vi.fn(async (_root: string, _sid: string, collection: unknown) => collection),
    summarizeBoundUnread: vi.fn(() => ({ text: state.interrupt ? '⛔ urgent\nbody' : '', groups: [], count: state.interrupt ? 1 : 0, urgentCount: 0, mustProcessCount: 0 })),
    peerRootFromEnv: () => '<peerRoot>',
    readHookPermissionMode: () => undefined,
    refreshPeerBaseRecord: vi.fn(async () => {}),
  };
});
vi.mock('../core/peermsg.js', () => ({}));
vi.mock('../mcp/peer-inbox.js', () => ({ recoverPeerInbox: vi.fn(async () => {}) }));
vi.mock('../mcp/peer-inject.js', () => ({ peerInjectionBudget: () => ({ item: 4000, total: state.budget, scale: 1 }) }));
vi.mock('../mcp/peer-inject-pending.js', () => ({ preparePeerInjection: vi.fn(async () => ({ items: [], layout: { blocks: [], truncatedCount: 0, totalChars: 0 }, leftover: 0, msgIds: new Set() })) }));
vi.mock('../core/peerenvelope.js', () => ({}));
vi.mock('../core/uservoice.js', () => ({ uservoiceWrite: vi.fn(async () => {}) }));
vi.mock('../core/checkpoint.js', () => ({
  checkpointNudgeState: vi.fn(async () => ({ openTaskCount: 1, lastCheckpointAt: null, lastNudgeAt: null })),
  checkpointNudgeDecision: vi.fn(() => ({ nudge: state.nudge, reason: 'old' })),
  renderCheckpointNudgeLine: () => 'x'.repeat(80),
  contextNudgeDecision: vi.fn(() => ({ nudge: false, reason: 'below-threshold', bytes: 0, messages: 0 })),
  renderContextNudgeLine: () => '',
  readContextSize: vi.fn(async () => ({ bytes: 0, messages: 0 })),
  writeNudgeMarker: vi.fn(async () => {}),
}));
vi.mock('../core/teamstate.js', () => ({
  readTeam: vi.fn(async () => ({ teamId: 'default', members: [{ key: 'alice', sessionId: 'sess-a' }] })),
  readTeamForObservation: vi.fn(async () => undefined),
  unrelayedCompletedTasks: vi.fn(() => []),
  headlessTurnMembers: vi.fn(async () => state.headlessSelf
    ? new Map([['alice', { key: 'alice', sessionId: 'sess-a', wakeTs: 1, runningTs: 2 }]])
    : new Map()),
}));
vi.mock('../core/incidents.js', () => ({ readIncidentsSince: vi.fn(async () => ({ total: 0 })), renderIncidentSummary: () => '' }));
vi.mock('../core/registry.js', () => ({ readSession: vi.fn(async () => undefined) }));

function seedReply(): void {
  mkdirSync(join(state.root, 'attention'), { recursive: true });
  writeFileSync(join(state.root, 'attention', 'default.jsonl'), JSON.stringify({ id: 'r1', ts: Date.now(),
    kind: 'headless-reply', by: 'alice', turnId: 't1', scene: 'message', text: 'reply body must not appear' }) + '\n');
}
function seedMarker(): void {
  mkdirSync(join(state.root, 'attention', 'inflight'), { recursive: true });
  writeFileSync(join(state.root, 'attention', 'inflight', 'sess-a.json'), JSON.stringify({ spawnedAt: Date.now() - 10,
    scene: 'message', by: 'alice', teamId: 'default' }));
}

async function runHook(): Promise<string> {
  vi.resetModules();
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { writes.push(String(chunk)); return true; });
  try {
    await import('./prompt-submit.js');
    for (let i = 0; i < 40 && writes.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return JSON.parse(writes[0]!).additionalContext as string;
  } finally {
    spy.mockRestore();
  }
}

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'xc-prompt-attention-'));
  state.headlessSelf = false;
  state.interrupt = false;
  state.budget = 16000;
  state.nudge = false;
  state.names = [];
});
afterEach(() => rmSync(state.root, { recursive: true, force: true }));

describe('PromptSubmit attention pointer', () => {
  it('injects exactly one fixed pointer through the real collector without reply text', async () => {
    seedReply();
    const text = await runHook();
    expect(text).toBe('有 1 条候用户项（阻塞 0 / 失败 0 / 待批 0 / 无头留言 1）：先调用 xc_overview({view:"status"}) 查看 pendingUser，把需要用户决定的事转告用户。');
    expect(text).not.toContain('reply body');
  });
  it('injects nothing when the count is zero', async () => {
    expect(await runHook()).toBe('');
  });
  it('does not inject in an engine-detected headless turn even when marker writing failed', async () => {
    seedReply();
    state.headlessSelf = true;
    expect(existsSync(join(state.root, 'attention', 'inflight', 'sess-a.json'))).toBe(false);
    expect(await runHook()).toBe('');
  });
  it('clears a stale marker on user prompt so the following Stop is not captured', async () => {
    seedReply();
    seedMarker();
    expect(await runHook()).toContain('候用户项');
    expect(existsSync(join(state.root, 'attention', 'inflight', 'sess-a.json'))).toBe(false);
    const { captureHeadlessReply } = await import('../core/attention.js');
    captureHeadlessReply(state.root, { raw: { session_id: 'sess-a', timestamp: Date.now(), last_assistant_message: 'interactive answer' },
      str: (a, b) => a === 'session_id' || b === 'sessionId' ? 'sess-a' : undefined });
    expect(readFileSync(join(state.root, 'attention', 'default.jsonl'), 'utf8')).not.toContain('interactive answer');
  });
  it('drops the pointer before established blocks when the budget is tight', async () => {
    seedReply();
    state.budget = 20;
    state.nudge = true;
    state.names = ['alice'];
    const text = await runHook();
    expect(text).not.toContain('候用户项');
    expect(text).toContain('x'.repeat(80));
  });
  it('counts the interrupt banner before dropping the pointer under a tight budget', async () => {
    seedReply();
    state.interrupt = true;
    state.nudge = true;
    state.names = ['alice'];
    state.budget = '⛔ urgent'.length + 2 + 'body'.length + 2 + 80;
    const text = await runHook();
    expect(text).toContain('⛔ urgent');
    expect(text).not.toContain('候用户项');
    expect(text.length).toBeLessThanOrEqual(state.budget);
  });
});
