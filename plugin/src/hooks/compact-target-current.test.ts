import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleTeamCompact } from '../mcp/tools-team.js';
import { payloadOf } from '../mcp/protocol.js';
import { identityStore } from '../mcp/identity.js';
import { attemptWake } from '../engine/wake.js';
import { writeSession, writeNames } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { appendMailbox, createMessage, discardMailboxMessages, mutateMailbox, readCurrentMailbox, readMailbox } from '../core/mailbox.js';
import { withRegistryLock } from '../core/lock.js';
import { handleRead } from '../mcp/tools-read.js';
import { collectBoundUnread, confirmBoundUnread, markInjectedConsumed, summarizeBoundUnread } from './shared.js';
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

async function runHook(
  event: 'UserPromptSubmit' | 'Stop',
  afterCollect?: () => Promise<void>,
  beforeHook?: (shared: typeof import('./shared.js')) => void | Promise<void>,
): Promise<string> {
  vi.resetModules();
  const sid = (await readTeam(stateRoot, 'default'))!.members.find((row) => row.key === 'b')!.sessionId;
  const shared = await import('./shared.js');
  if (afterCollect !== undefined) {
    const actualCollect = shared.collectBoundUnread;
    vi.spyOn(shared, 'collectBoundUnread').mockImplementation(async (...args) => {
      const collection = await actualCollect(...args);
      await afterCollect();
      return collection;
    });
  }
  vi.spyOn(shared, 'readStdinPayload').mockReturnValue({
    raw: { session_id: sid },
    str: (snake: string, camel: string) => snake === 'session_id' || camel === 'sessionId' ? sid : undefined,
  });
  let output = '';
  await beforeHook?.(shared);
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
    output += String(args[0]);
    const callback = args.find((arg) => typeof arg === 'function') as ((error?: Error | null) => void) | undefined;
    if (callback !== undefined) queueMicrotask(() => callback());
    return true;
  });
  try {
    if (event === 'Stop') {
      const lock = await import('../core/lock.js');
      const actualTurnLock = lock.withSessionTurnLock;
      let started!: () => void;
      let autoDone: Promise<unknown> | undefined;
      const start = new Promise<void>((resolve) => { started = resolve; });
      vi.spyOn(lock, 'withSessionTurnLock').mockImplementation(((...args: Parameters<typeof actualTurnLock>) => {
        autoDone = actualTurnLock(...args);
        started();
        return autoDone;
      }) as typeof actualTurnLock);
      await import('./stop.js');
      await start;
      await autoDone;
    } else {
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

it.each(['UserPromptSubmit', 'Stop'] as const)('%s excludes checkpoint mail when supply changes after collection', async (event) => {
  const id = await requestCheckpoint();
  const reply = createMessage('lead', 'b', 'reply to previous checkpoint', { replyTo: id });
  await appendMailbox(stateRoot, 'default', 'b', reply);
  const output = await runHook(event, async () => {
    await replaceHolder({ provisionAttemptId: 'attempt-replacement' });
  });
  expect(output).toContain('reply to previous checkpoint');
  expect(output).not.toContain('xc_team({action:"checkpoint"');
  expect(output).not.toContain('主控 lead 要求你立刻执行');
  expect(output).not.toContain('回复 lead的xc_team');
  const retained = (await readMailbox(stateRoot, 'default', 'b')).find((message) => message.id === id)!;
  expect(retained.consumedAt).toBeUndefined();
  expect(retained.discardedAt).toBeUndefined();
});

it('UserPromptSubmit still displays and consumes checkpoint mail for the same supply', async () => {
  const id = await requestCheckpoint();
  const output = await runHook('UserPromptSubmit');
  const context = JSON.parse(output) as { additionalContext: string };
  expect(context.additionalContext).toContain('xc_team({action:"checkpoint"');
  const retained = (await readMailbox(stateRoot, 'default', 'b')).find((message) => message.id === id)!;
  expect(retained.consumedAt).toEqual(expect.any(Number));
  expect(retained.guardAt).toBeUndefined();
  expect(retained.discardedAt).toBeUndefined();
});

it('Stop still displays and blocks targeted mail without writing consumedAt', async () => {
  const id = await requestCheckpoint();
  await mutateMailbox(stateRoot, 'default', 'b', [id], (message) => ({ ...message, urgent: true }));
  const output = await runHook('Stop');
  const payload = JSON.parse(output) as { decision: string; reason: string };
  expect(payload).toMatchObject({ decision: 'block' });
  expect(payload.reason).toContain('xc_team({action:"checkpoint"');
  const retained = (await readMailbox(stateRoot, 'default', 'b')).find((message) => message.id === id)!;
  expect(retained.guardAt).toEqual(expect.any(Number));
  expect(retained.consumedAt).toBeUndefined();
  expect(retained.discardedAt).toBeUndefined();
});

it('already injected unread mail is still reminded and blocked on later turns', async () => {
  const message = createMessage('lead', 'b', JSON.stringify({ type: 'lead-transfer', teamId: 'default' }), { urgent: true });
  await appendMailbox(stateRoot, 'default', 'b', message);
  expect(await runHook('UserPromptSubmit')).toContain('lead-transfer');
  expect(await runHook('UserPromptSubmit')).toContain('lead-transfer');
  const stopped = await runHook('Stop');
  expect(JSON.parse(stopped)).toMatchObject({ decision: 'block' });
  const retained = (await readMailbox(stateRoot, 'default', 'b')).find((row) => row.id === message.id)!;
  expect(retained.consumedAt).toEqual(expect.any(Number));
  expect(retained.readAt).toBeUndefined();
  expect(retained.guardAt).toEqual(expect.any(Number));
});

it('Stop retries blocking after a failed guard write because it never writes consumedAt', async () => {
  const message = createMessage('lead', 'b', JSON.stringify({ type: 'lead-transfer', teamId: 'default' }), { urgent: true });
  await appendMailbox(stateRoot, 'default', 'b', message);
  const first = await runHook('Stop', undefined, async () => {
    const mailbox = await import('../core/mailbox.js');
    vi.spyOn(mailbox, 'markMailboxGuarded').mockRejectedValueOnce(new Error('guard write failed'));
  });
  expect(JSON.parse(first)).toMatchObject({ decision: 'block' });
  expect((await readMailbox(stateRoot, 'default', 'b')).find((row) => row.id === message.id)?.consumedAt).toBeUndefined();
  const second = await runHook('Stop');
  expect(JSON.parse(second)).toMatchObject({ decision: 'block' });
});

it.each(['UserPromptSubmit', 'Stop'] as const)('%s keeps ordinary urgent mail actionable when the combined lock is busy', async (event) => {
  const id = await requestCheckpoint();
  const ordinary = createMessage('lead', 'b', JSON.stringify({ type: 'lead-transfer', teamId: 'default', note: 'ordinary urgent' }), { urgent: true });
  await appendMailbox(stateRoot, 'default', 'b', ordinary);
  const output = await runHook(event, undefined, async () => {
    const lock = await import('../core/lock.js');
    vi.spyOn(lock, 'withRegistryThenTeamLocks').mockRejectedValue(new lock.LockBusyError('default'));
  });
  expect(output).toContain('ordinary urgent');
  expect(output).not.toContain('xc_team({action:"checkpoint"');
  if (event === 'Stop') expect(JSON.parse(output)).toMatchObject({ decision: 'block' });
  const rows = await readMailbox(stateRoot, 'default', 'b');
  expect(rows.find((row) => row.id === id)?.guardAt).toBeUndefined();
  expect(rows.every((row) => row.consumedAt === undefined)).toBe(true);
});

it.each([
  ['UserPromptSubmit', 'holder session'],
  ['Stop', 'holder session'],
  ['UserPromptSubmit', 'binding only'],
  ['Stop', 'binding only'],
] as const)('%s hides ordinary mail when the %s changes before a lock-busy confirmation', async (event, change) => {
  const ordinary = createMessage('lead', 'b', 'ordinary unread');
  const urgent = createMessage('lead', 'b', JSON.stringify({ type: 'lead-transfer', teamId: 'default' }), { urgent: true });
  await appendMailbox(stateRoot, 'default', 'b', ordinary);
  await appendMailbox(stateRoot, 'default', 'b', urgent);
  const output = await runHook(event, async () => {
    if (change === 'holder session') {
      await replaceHolder({ sessionId: 'sid-replacement' });
    } else {
      await writeNames(stateRoot, {
        lead: { sessionId: 'sid-lead', role: 'peer', registeredAt: 1 },
        b: { sessionId: 'sid-replacement', role: 'worker', registeredAt: 1 },
      });
    }
  }, async () => {
    const lock = await import('../core/lock.js');
    vi.spyOn(lock, 'withRegistryThenTeamLocks').mockRejectedValue(new lock.LockBusyError('default'));
  });
  expect(output).not.toContain('ordinary unread');
  expect(output).not.toContain('lead-transfer');
  if (event === 'Stop') expect(output.trim()).toBe('');
});

it.each(['UserPromptSubmit', 'Stop'] as const)('%s excludes mail read after collection from summary and blocking', async (event) => {
  const id = await requestCheckpoint();
  const ordinary = createMessage('lead', 'b', 'ordinary read after collection');
  await appendMailbox(stateRoot, 'default', 'b', ordinary);
  const output = await runHook(event, async () => {
    await handleRead(deps, { scope: 'inbox' }, 'conn-b');
    const rows = await readMailbox(stateRoot, 'default', 'b');
    expect(rows.every((row) => row.readAt !== undefined)).toBe(true);
  });
  expect(output).not.toContain('ordinary read after collection');
  expect(output).not.toContain('xc_team({action:"checkpoint"');
  if (event === 'Stop') expect(output.trim()).toBe('');
});

it.each(['UserPromptSubmit', 'Stop'] as const)('%s excludes mail discarded after collection from summary and blocking', async (event) => {
  const id = await requestCheckpoint();
  const ordinary = createMessage('lead', 'b', 'ordinary discarded after collection');
  await appendMailbox(stateRoot, 'default', 'b', ordinary);
  const output = await runHook(event, async () => {
    await discardMailboxMessages(stateRoot, 'default', 'b', [id, ordinary.id]);
  });
  expect(output).not.toContain('ordinary discarded after collection');
  expect(output).not.toContain('xc_team({action:"checkpoint"');
  if (event === 'Stop') expect(output.trim()).toBe('');
});

it('confirmation returns locked unread objects and excludes history retired after collection', async () => {
  const parentId = await requestCheckpoint();
  const reply = createMessage('lead', 'b', 'reply to retired checkpoint', { replyTo: parentId });
  await appendMailbox(stateRoot, 'default', 'b', reply);
  const collection = await collectBoundUnread(stateRoot, SID);
  await discardMailboxMessages(stateRoot, 'default', 'b', [parentId]);
  const confirmed = await confirmBoundUnread(stateRoot, SID, collection, Date.now(), { consume: false });
  expect(confirmed.messages.map((message) => message.id)).toEqual([reply.id]);
  expect(confirmed.history.map((message) => message.id)).toEqual([reply.id]);
  const summary = summarizeBoundUnread(confirmed);
  expect(summary.text).toContain('reply to retired checkpoint');
  expect(summary.text).not.toContain('回复 lead的xc_team');
  expect(summary.text).not.toContain('xc_team({action:"checkpoint"');
});

it('confirmation uses freshly read unread fields rather than collected objects', async () => {
  const message = createMessage('lead', 'b', 'fresh unread fields');
  await appendMailbox(stateRoot, 'default', 'b', message);
  const collection = await collectBoundUnread(stateRoot, SID);
  await handleRead(deps, { scope: 'inbox' }, 'conn-b');
  const confirmed = await confirmBoundUnread(stateRoot, SID, collection, Date.now(), { consume: false });
  expect(confirmed.messages).toEqual([]);
  expect(confirmed.history).toHaveLength(1);
  expect(confirmed.history[0]?.readAt).toEqual(expect.any(Number));
});

it('a mailbox read failure cannot restore a replaced name during confirmation', async () => {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.find((row) => row.key === 'lead')!.sessionId = SID;
  await writeTeam(stateRoot, team);
  await writeNames(stateRoot, {
    lead: { sessionId: SID, role: 'peer', registeredAt: 1 },
    b: { sessionId: SID, role: 'worker', registeredAt: 1 },
  });
  const leadMail = createMessage('b', 'lead', 'still owned mail');
  const replacedMail = createMessage('b', 'b', 'replaced owner mail');
  await appendMailbox(stateRoot, 'default', 'lead', leadMail);
  await appendMailbox(stateRoot, 'default', 'b', replacedMail);
  const collection = await collectBoundUnread(stateRoot, SID);
  await replaceHolder({ sessionId: 'sid-replacement' });
  await writeNames(stateRoot, {
    lead: { sessionId: SID, role: 'peer', registeredAt: 1 },
    b: { sessionId: 'sid-replacement', role: 'worker', registeredAt: 1 },
  });
  vi.resetModules();
  const mailbox = await import('../core/mailbox.js');
  const actualRead = mailbox.readMailboxStrict;
  let leadReadFailed = false;
  vi.spyOn(mailbox, 'readMailboxStrict').mockImplementation(async (...args) => {
    if (args[2] === 'lead' && !leadReadFailed) {
      leadReadFailed = true;
      throw new Error('mailbox read failed');
    }
    return actualRead(...args);
  });
  const shared = await import('./shared.js');
  const confirmed = await shared.confirmBoundUnread(stateRoot, SID, collection, Date.now(), { consume: false });
  expect(confirmed.names).toEqual(['lead']);
  expect(confirmed.messages.map((message) => message.id)).toEqual([leadMail.id]);
  expect(confirmed.history.map((message) => message.id)).toEqual([leadMail.id]);
});

it('a later mailbox read failure cannot restore mail read from an earlier mailbox', async () => {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.find((row) => row.key === 'lead')!.sessionId = SID;
  await writeTeam(stateRoot, team);
  await writeNames(stateRoot, {
    lead: { sessionId: SID, role: 'peer', registeredAt: 1 },
    b: { sessionId: SID, role: 'worker', registeredAt: 1 },
  });
  const leadMail = createMessage('b', 'lead', 'already read first mailbox', { urgent: true });
  const workerMail = createMessage('lead', 'b', 'still unread second mailbox', { urgent: true });
  await appendMailbox(stateRoot, 'default', 'lead', leadMail);
  await appendMailbox(stateRoot, 'default', 'b', workerMail);
  const collection = await collectBoundUnread(stateRoot, SID);
  vi.resetModules();
  const mailbox = await import('../core/mailbox.js');
  const actualRead = mailbox.readMailboxStrict;
  let firstMailboxRead = false;
  let secondMailboxReadFailed = false;
  vi.spyOn(mailbox, 'readMailboxStrict').mockImplementation(async (...args) => {
    if (args[2] === 'lead') {
      const history = await actualRead(...args);
      if (!firstMailboxRead) {
        firstMailboxRead = true;
        await mailbox.mutateMailbox(stateRoot, 'default', 'lead', [leadMail.id], (message) => ({ ...message, readAt: Date.now() }));
      }
      return history;
    }
    if (args[2] === 'b' && !secondMailboxReadFailed) {
      secondMailboxReadFailed = true;
      throw new Error('second mailbox read failed');
    }
    return actualRead(...args);
  });
  const shared = await import('./shared.js');
  const confirmed = await shared.confirmBoundUnread(stateRoot, SID, collection, Date.now(), { consume: false });
  expect(confirmed.names).toEqual(['lead', 'b']);
  expect(confirmed.messages.map((message) => message.id)).toEqual([workerMail.id]);
  expect(confirmed.history.map((message) => message.id)).toEqual([workerMail.id]);
  const summary = shared.summarizeBoundUnread(confirmed);
  expect(summary.text).not.toContain('already read first mailbox');
  expect(summary.text).toContain('still unread second mailbox');
});

it('Stop does not block on first-mailbox mail read before a later mailbox failure', async () => {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.find((row) => row.key === 'lead')!.sessionId = SID;
  await writeTeam(stateRoot, team);
  await writeNames(stateRoot, {
    lead: { sessionId: SID, role: 'peer', registeredAt: 1 },
    b: { sessionId: SID, role: 'worker', registeredAt: 1 },
  });
  const leadMail = createMessage('b', 'lead', 'read first mailbox before failure', { urgent: true });
  const workerMail = createMessage('lead', 'b', 'unread second mailbox after failure', { urgent: true });
  await appendMailbox(stateRoot, 'default', 'lead', leadMail);
  await appendMailbox(stateRoot, 'default', 'b', workerMail);
  const output = await runHook('Stop', async () => {
    const mailbox = await import('../core/mailbox.js');
    const actualRead = mailbox.readMailboxStrict;
    let firstMailboxRead = false;
    let secondMailboxReadFailed = false;
    vi.spyOn(mailbox, 'readMailboxStrict').mockImplementation(async (...args) => {
      if (args[2] === 'lead') {
        const history = await actualRead(...args);
        if (!firstMailboxRead) {
          firstMailboxRead = true;
          await mailbox.mutateMailbox(stateRoot, 'default', 'lead', [leadMail.id], (message) => ({ ...message, readAt: Date.now() }));
        }
        return history;
      }
      if (args[2] === 'b' && !secondMailboxReadFailed) {
        secondMailboxReadFailed = true;
        throw new Error('second mailbox read failed');
      }
      return actualRead(...args);
    });
  });
  const payload = JSON.parse(output) as { decision: string; reason: string };
  expect(payload).toMatchObject({ decision: 'block' });
  expect(payload.reason).not.toContain('read first mailbox before failure');
  expect(payload.reason).toContain('unread second mailbox after failure');
});

it('lock-busy confirmation observes a backup without preserving or auditing corruption', async () => {
  const ordinary = createMessage('lead', 'b', 'ordinary mail with corrupt board');
  await appendMailbox(stateRoot, 'default', 'b', ordinary);
  const collection = await collectBoundUnread(stateRoot, SID);
  await writeFile(join(stateRoot, 'teams', 'default', 'team.json'), '{broken', 'utf8');
  vi.resetModules();
  const teamstate = await import('../core/teamstate.js');
  const lock = await import('../core/lock.js');
  vi.spyOn(lock, 'withRegistryThenTeamLocks').mockRejectedValue(new lock.LockBusyError('default'));
  const shared = await import('./shared.js');
  const confirmed = await shared.confirmBoundUnread(stateRoot, SID, collection, Date.now(), { consume: false });
  expect(confirmed.names).toEqual(['b']);
  expect(confirmed.messages.map((message) => message.id)).toEqual([ordinary.id]);
  expect(await readdir(join(stateRoot, 'teams', 'default'))).not.toContain('team.json.corrupt');
  const engine = await readFile(join(stateRoot, 'logs', 'engine.jsonl'), 'utf8').catch(() => '');
  expect(engine).not.toContain('team-state-recovered');
  expect(teamstate.teamRecoveryWarning(stateRoot, 'default')).toBeUndefined();
  const normalTeam = (await teamstate.readTeam(stateRoot, 'default'))!;
  expect(normalTeam.members.find((row) => row.key === 'b')?.sessionId).toBe(SID);
  expect(teamstate.teamRecoveryWarning(stateRoot, 'default')).toBeDefined();
  expect(await readdir(join(stateRoot, 'teams', 'default'))).toContain('team.json.corrupt');
});

it.each(['UserPromptSubmit', 'Stop'] as const)('%s rejects unread mail when names become unreadable after collection', async (event) => {
  const id = await requestCheckpoint();
  const ordinary = createMessage('lead', 'b', 'ordinary unread');
  await appendMailbox(stateRoot, 'default', 'b', ordinary);
  const output = await runHook(event, async () => {
    await writeFile(join(stateRoot, 'registry', 'names.json'), '{broken', 'utf8');
  });
  expect(output).not.toContain('ordinary unread');
  expect(output).not.toContain('xc_team({action:"checkpoint"');
  if (event === 'Stop') expect(output.trim()).toBe('');
  const rows = await readMailbox(stateRoot, 'default', 'b');
  expect(rows.find((row) => row.id === id)?.consumedAt).toBeUndefined();
  expect(rows.every((row) => row.consumedAt === undefined)).toBe(true);
});

it('confirmation keeps every owned name even when only one mailbox has allowed unread', async () => {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.find((row) => row.key === 'lead')!.sessionId = SID;
  await writeTeam(stateRoot, team);
  await writeNames(stateRoot, {
    lead: { sessionId: SID, role: 'peer', registeredAt: 1 },
    b: { sessionId: SID, role: 'worker', registeredAt: 1 },
  });
  const ordinary = createMessage('lead', 'b', 'alice unread');
  await appendMailbox(stateRoot, 'default', 'b', ordinary);
  const collection = await collectBoundUnread(stateRoot, SID);
  expect(collection.names).toEqual(['lead', 'b']);
  const confirmed = await confirmBoundUnread(stateRoot, SID, collection, Date.now(), { consume: false });
  expect(confirmed.names).toEqual(['lead', 'b']);
  expect(confirmed.messages.map((message) => message.id)).toEqual([ordinary.id]);
});

it('confirmation keeps owned names when every collected message becomes stale', async () => {
  await requestCheckpoint();
  const collection = await collectBoundUnread(stateRoot, SID);
  await replaceHolder({ provisionAttemptId: 'attempt-replacement' });
  const confirmed = await confirmBoundUnread(stateRoot, SID, collection, Date.now(), { consume: false });
  expect(confirmed.names).toEqual(['b']);
  expect(confirmed.messages).toEqual([]);
  expect(confirmed.history).toEqual([]);
});

it('zero unread confirmation filters ownership without taking the combined lock', async () => {
  const collection = await collectBoundUnread(stateRoot, SID);
  await writeNames(stateRoot, {
    lead: { sessionId: 'sid-lead', role: 'peer', registeredAt: 1 },
    b: { sessionId: 'sid-replacement', role: 'worker', registeredAt: 1 },
  });
  let confirmed!: Awaited<ReturnType<typeof confirmBoundUnread>>;
  await withRegistryLock(stateRoot, async () => {
    confirmed = await confirmBoundUnread(stateRoot, SID, collection, Date.now(), { consume: true });
  });
  expect(confirmed.names).toEqual([]);
  expect(confirmed.messages).toEqual([]);
  expect(confirmed.history).toEqual([]);
});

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
