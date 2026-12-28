import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleTeamCompact } from '../mcp/tools-team.js';
import { payloadOf } from '../mcp/protocol.js';
import { identityStore } from '../mcp/identity.js';
import { attemptWake } from '../engine/wake.js';
import { writeSession, writeNames } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { appendMailbox, createMessage, readCurrentMailbox, readMailbox } from '../core/mailbox.js';
import { collectBoundUnread, markInjectedConsumed, summarizeBoundUnread } from './shared.js';
import type { ToolDeps } from '../mcp/core.js';
import type { TeamMember } from '../core/types.js';

vi.mock('../engine/wake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/wake.js')>();
  return { ...actual, attemptWake: vi.fn(async () => ({ delivered: 'wake' as const, startConfirmed: true })) };
});

const SID = 'sid-compact-owner';
let root: string;
let stateRoot: string;
let deps: ToolDeps;
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-compact-hook-'));
  stateRoot = join(root, '.crosschat');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  saved = [];
  for (const key of ['ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'CLAUDE_SESSION_ID', 'XC_MESSAGING_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    saved.push([key, process.env[key]]);
  }
  Object.assign(process.env, {
    ZCODE_PROJECT_DIR: root, XC_MESSAGING_DIR: deps.env.XC_MESSAGING_DIR,
    HOME: root, USERPROFILE: root, APPDATA: join(root, 'AppData', 'Roaming'), LOCALAPPDATA: join(root, 'AppData', 'Local'),
  });
  delete process.env['CLAUDE_PROJECT_DIR'];
  delete process.env['CLAUDE_SESSION_ID'];
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now });
  team.members.push(
    { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: now, lastSeen: now },
    { key: 'b', sessionId: SID, role: 'worker', identity: 'engine', joinedAt: now, lastSeen: now, state: 'ready' },
  );
  await writeTeam(stateRoot, team);
  await writeNames(stateRoot, {
    lead: { sessionId: 'sid-lead', role: 'peer', registeredAt: now },
    b: { sessionId: SID, role: 'worker', registeredAt: now },
  });
  for (const [key, sid] of [['lead', 'sid-lead'], ['b', SID]] as const) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now, boundName: key });
    identityStore.bind(key === 'lead' ? 'conn-lead' : 'conn-b', {
      sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
      sessionId: sid, role: key === 'lead' ? 'peer' : 'worker', boundAt: now,
    });
  }
});

afterEach(async () => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  vi.restoreAllMocks();
  identityStore.unbind('conn-lead');
  identityStore.unbind('conn-b');
  await rm(root, { recursive: true, force: true });
});

async function requestCheckpoint(): Promise<string> {
  const result = await handleTeamCompact(deps, { name: 'b' }, 'conn-lead');
  expect(payloadOf(result)).toMatchObject({ error: 'checkpoint_required', checkpointRequested: true });
  const mail = await readMailbox(stateRoot, 'default', 'b');
  expect(mail).toHaveLength(1);
  expect(mail[0]?.content).toContain('xc_team({action:"checkpoint"');
  return mail[0]!.id;
}

async function replaceHolder(patch: Partial<TeamMember>): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  Object.assign(team.members.find((row) => row.key === 'b')!, patch);
  await writeTeam(stateRoot, team);
  await writeNames(stateRoot, {
    lead: { sessionId: 'sid-lead', role: 'peer', registeredAt: 1 },
    b: { sessionId: patch.sessionId ?? SID, role: 'worker', registeredAt: 1 },
  });
  await writeSession(stateRoot, {
    sessionId: patch.sessionId ?? SID, cwd: root, startedAt: 1, lastSeen: 1, boundName: 'b',
  });
}

async function runHook(event: 'UserPromptSubmit' | 'Stop'): Promise<string> {
  vi.resetModules();
  const shared = await import('./shared.js');
  const sid = (await readTeam(stateRoot, 'default'))!.members.find((row) => row.key === 'b')!.sessionId;
  vi.spyOn(shared, 'readStdinPayload').mockReturnValue({
    raw: { session_id: sid },
    str: (snake: string, camel: string) => snake === 'session_id' || camel === 'sessionId' ? sid : undefined,
  });
  let output = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
    output += String(args[0]);
    const callback = args.find((arg) => typeof arg === 'function') as ((error?: Error | null) => void) | undefined;
    if (callback !== undefined) queueMicrotask(() => callback());
    return true;
  });
  try {
    if (event === 'Stop') await (await import('./stop.js')).runStopHook();
    else {
      await import('./prompt-submit.js');
      await vi.waitFor(() => expect(output).not.toBe(''));
    }
  } finally {
    spy.mockRestore();
  }
  return output;
}

async function assertHiddenThenDiscarded(id: string, event: 'UserPromptSubmit' | 'Stop'): Promise<void> {
  const output = await runHook(event);
  expect(output).not.toContain('xc_team({action:"checkpoint"');
  expect(output).not.toContain('主控 lead 要求你立刻执行');
  const retained = (await readMailbox(stateRoot, 'default', 'b')).find((message) => message.id === id)!;
  expect(retained.consumedAt).toBeUndefined();
  expect(retained.discardedAt).toBeUndefined();
  const current = await readCurrentMailbox(stateRoot, 'default', 'b');
  expect(current.map((message) => message.id)).not.toContain(id);
  expect((await readMailbox(stateRoot, 'default', 'b')).find((message) => message.id === id)?.discardedAt).toEqual(expect.any(Number));
}

it.each([
  ['replacement session', { sessionId: 'sid-replacement' }],
  ['replacement supply', { provisionAttemptId: 'attempt-replacement' }],
] as const)('PromptSubmit hides a checkpoint request after a %s until xc_read discards it', async (_label, patch) => {
  const id = await requestCheckpoint();
  await replaceHolder(patch);
  await assertHiddenThenDiscarded(id, 'UserPromptSubmit');
});

it.each([
  ['replacement session', { sessionId: 'sid-replacement' }],
  ['replacement supply', { provisionAttemptId: 'attempt-replacement' }],
] as const)('Stop hides a checkpoint request after a %s without consuming it', async (_label, patch) => {
  const id = await requestCheckpoint();
  await replaceHolder(patch);
  const output = await runHook('Stop');
  expect(output.trim()).toBe('');
  const retained = (await readMailbox(stateRoot, 'default', 'b')).find((message) => message.id === id)!;
  expect(retained.consumedAt).toBeUndefined();
  expect(retained.discardedAt).toBeUndefined();
  expect(vi.mocked(attemptWake)).toHaveBeenCalledTimes(1);
});

it('unreadable team state hides targeted mail and prevents consumption while ordinary mail stays visible', async () => {
  const id = await requestCheckpoint();
  const ordinary = createMessage('lead', 'b', 'ordinary current message');
  await appendMailbox(stateRoot, 'default', 'b', ordinary);
  const collection = await collectBoundUnread(stateRoot, SID);
  expect(collection.messages.map((message) => message.id)).toEqual([id, ordinary.id]);
  await rm(join(stateRoot, 'teams', 'default', 'team.json'));
  const unreadable = await collectBoundUnread(stateRoot, SID);
  expect(unreadable.messages).toEqual([]);
  const summary = summarizeBoundUnread({ ...collection, team: undefined });
  expect(summary.groups.flatMap((group) => group.messages).map((message) => message.id)).toEqual([ordinary.id]);
  expect(summary.text).toContain('ordinary current message');
  expect(await markInjectedConsumed(stateRoot, 'b', [id, ordinary.id], Date.now(), { sessionId: SID })).toBe(0);
  expect((await readMailbox(stateRoot, 'default', 'b')).find((message) => message.id === id)?.consumedAt).toBeUndefined();
});

it('stale targeted history cannot be linked into a current reply summary', async () => {
  const id = await requestCheckpoint();
  const reply = createMessage('lead', 'b', 'reply to old checkpoint', { replyTo: id });
  await appendMailbox(stateRoot, 'default', 'b', reply);
  await replaceHolder({ provisionAttemptId: 'attempt-replacement' });
  const collection = await collectBoundUnread(stateRoot, SID);
  const summary = summarizeBoundUnread(collection);
  expect(summary.text).toContain('reply to old checkpoint');
  expect(summary.text).not.toContain('回复 lead的xc_team');
  expect(summary.text).not.toContain('xc_team({action:"checkpoint"');
});
