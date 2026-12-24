import { appendFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hookState = vi.hoisted(() => ({
  stateRoot: '',
  workspace: '',
  sessionId: 'sess-b',
  summaryCalls: 0,
  collectionCount: 0,
  appendAfterSummary: false,
}));

vi.mock('./shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shared.js')>();
  return {
    ...actual,
    readStdinPayload: () => ({
      raw: { prompt: 'go', session_id: hookState.sessionId },
      str: (keySnake: string, keyCamel: string) => {
        if (keySnake === 'session_id' || keyCamel === 'sessionId') return hookState.sessionId;
        return keySnake === 'prompt' ? 'go' : undefined;
      },
    }),
    resolveHookContext: () => ({
      workspace: hookState.workspace,
      stateRoot: hookState.stateRoot,
      sessionId: hookState.sessionId,
      event: 'UserPromptSubmit',
    }),
    peerRootFromEnv: () => join(hookState.workspace, 'peers'),
    summarizeBoundUnread: (collection: Parameters<typeof actual.summarizeBoundUnread>[0]) => {
      hookState.summaryCalls += 1;
      hookState.collectionCount = collection.messages.length;
      const summary = actual.summarizeBoundUnread(collection);
      if (hookState.appendAfterSummary) {
        const late = { id: 'late-second', from: 'a', to: 'b', content: 'SECOND', ts: Date.now() + 1 };
        appendFileSync(join(hookState.stateRoot, 'teams', 'default', 'inbox', 'b.jsonl'), `${JSON.stringify(late)}\n`, 'utf8');
        hookState.appendAfterSummary = false;
      }
      return summary;
    },
  };
});

import { bindName, writeSession } from '../core/registry.js';
import { appendMailboxLocked, createMessage, limboCandidateMessages, mutateMailbox, readMailbox } from '../core/mailbox.js';
import { withTeamLock } from '../core/lock.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';

let root: string;
let stateRoot: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-inject-stamp-'));
  stateRoot = join(root, '.crosschat');
  hookState.stateRoot = stateRoot;
  hookState.workspace = root;
  hookState.summaryCalls = 0;
  hookState.collectionCount = 0;
  hookState.appendAfterSummary = false;
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
  team.members.push(
    { key: 'a', sessionId: 'sess-a', role: 'peer', joinedAt: now, lastSeen: now },
    { key: 'b', sessionId: 'sess-b', role: 'worker', joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const [name, sid] of [['a', 'sess-a'], ['b', 'sess-b']]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
    await bindName(stateRoot, name, { sessionId: sid, registeredAt: now, role: 'peer' });
  }
  await appendMailboxLocked(stateRoot, 'default', 'b', createMessage('a', 'b', 'FIRST'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function runHook(): Promise<string> {
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  });
  try {
    vi.resetModules();
    await import('./prompt-submit.js');
    await vi.waitFor(() => expect(writes).toHaveLength(1));
  } finally {
    spy.mockRestore();
  }
  expect(writes).toHaveLength(1);
  return (JSON.parse(writes[0]!) as { additionalContext: string }).additionalContext;
}

describe('prompt hook stamps only injected mail', () => {
  it('leaves mail arriving after the summary unread until the next turn', async () => {
    hookState.appendAfterSummary = true;
    const context = await runHook();
    expect(context).not.toContain('SECOND');
    expect(hookState.summaryCalls).toBe(1);
    expect(hookState.collectionCount).toBe(1);
    const firstRows = await readMailbox(stateRoot, 'default', 'b');
    expect(firstRows.find((message) => message.content === 'FIRST')?.consumedAt).toBeDefined();
    const late = firstRows.find((message) => message.id === 'late-second');
    expect(late).toBeDefined();
    expect(late?.consumedAt).toBeUndefined();

    const nextContext = await runHook();
    expect(nextContext).toContain('SECOND');
    expect((await readMailbox(stateRoot, 'default', 'b')).find((message) => message.id === 'late-second')?.consumedAt).toBeDefined();
  });

  it('stamps summary-input chat messages omitted by the rendering budget', async () => {
    for (let index = 0; index < 12; index += 1) {
      await appendMailboxLocked(stateRoot, 'default', 'b', createMessage('a', 'b', `MAIL-${String(index).padStart(2, '0')}`));
    }
    const context = await runHook();
    expect(context).toContain('MAIL-');
    expect(context).toContain('其余');
    const rows = await readMailbox(stateRoot, 'default', 'b');
    const rendered = rows.filter((message) => context.includes(message.content));
    const omitted = rows.filter((message) => !context.includes(message.content));
    expect(rendered.length).toBeGreaterThan(0);
    expect(omitted.length).toBeGreaterThan(0);
    expect(rendered.every((message) => message.consumedAt !== undefined)).toBe(true);
    expect(omitted.every((message) => message.consumedAt !== undefined)).toBe(true);
  });

  it('stamps all overflow must-process summary inputs so they do not become limbo candidates', async () => {
    const initialId = (await readMailbox(stateRoot, 'default', 'b'))[0]!.id;
    await withTeamLock(stateRoot, 'default', async () => {
      await mutateMailbox(stateRoot, 'default', 'b', [initialId], (message) => ({
        ...message,
        readAt: Date.now(),
        consumedAt: Date.now(),
      }));
    });
    const ids: string[] = [];
    for (let thread = 0; thread < 6; thread += 1) {
      let previous: string | undefined;
      for (let receipt = 0; receipt < 2; receipt += 1) {
        const message = createMessage('a', 'b', JSON.stringify({
          type: 'task-receipt', taskId: `task-${thread}`, status: 'completed', result: `done ${thread}/${receipt}`,
        }), previous === undefined ? {} : { replyTo: previous });
        previous = message.id;
        ids.push(message.id);
        await appendMailboxLocked(stateRoot, 'default', 'b', message);
      }
    }
    const context = await runHook();
    expect(context).toContain('未读 12 条');
    const stamped = await readMailbox(stateRoot, 'default', 'b');
    expect(stamped.filter((message) => ids.includes(message.id) && message.consumedAt !== undefined)).toHaveLength(12);

    const now = Date.now();
    await withTeamLock(stateRoot, 'default', async () => {
      await mutateMailbox(stateRoot, 'default', 'b', ids, (message) => ({
        ...message,
        deliveredAt: now - 11 * 60_000,
      }));
    });
    const rows = await readMailbox(stateRoot, 'default', 'b');
    const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
    team.members.push(
      { key: 'a', sessionId: 'sess-a', role: 'peer', joinedAt: now, lastSeen: now },
      { key: 'b', sessionId: 'sess-b', role: 'worker', joinedAt: now, lastSeen: now },
    );
    expect(limboCandidateMessages(rows, team, now, 10 * 60_000)).toEqual([]);
  });
});
