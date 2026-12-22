import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const injection = vi.hoisted(() => ({ enabled: false, target: '', renames: 0, partialWrites: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (injection.enabled && String(args[1]) === injection.target) {
        injection.renames += 1;
        throw Object.assign(new Error('injected EBUSY'), { code: 'EBUSY' });
      }
      return actual.rename(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (injection.enabled && String(args[0]) === injection.target) {
        injection.partialWrites += 1;
        await actual.writeFile(args[0], String(args[1]).slice(0, 24), args[2]);
        throw new Error('simulated exit during truncated direct overwrite');
      }
      return actual.writeFile(...args);
    },
  };
});

import { createToolCore } from './core.js';
import { payloadOf } from './protocol.js';
import { writeSession } from '../core/registry.js';
import { inboxFile, snapshotFile } from '../core/paths.js';
import { readMailbox } from '../core/mailbox.js';
import { buildSnapshot, refreshSnapshot } from '../core/snapshot.js';
import { readTeam } from '../core/teamstate.js';
import { writeSnapshot } from './render.js';

let root: string;
let stateRoot: string;
let core: ReturnType<typeof createToolCore>;

beforeEach(async () => {
  injection.enabled = false;
  injection.target = '';
  injection.renames = 0;
  injection.partialWrites = 0;
  root = await mkdtemp(join(tmpdir(), 'xc-mailbox-atomic-'));
  stateRoot = join(root, '.crosschat');
  injection.target = inboxFile(stateRoot, 'default', 'b');
  core = createToolCore({
    stateRoot,
    workspace: root,
    env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
  });
  for (const [name, sid] of [['a', 'sess-a'], ['b', 'sess-b']]) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: Date.now(), lastSeen: Date.now() });
    await core.xc_register({ name, sessionId: sid }, `conn-${name}`);
  }
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('mailbox atomic replacement preserves the source of truth', () => {
  it('returns an error and preserves the entire old mailbox when rename stays busy', async () => {
    const first = await core.xc_message({ to: 'b', msg: 'M1' }, 'conn-a');
    const firstId = payloadOf(first).messageId as string;
    await core.xc_message({ to: 'b', msg: 'M2' }, 'conn-a');
    const before = await readFile(injection.target, 'utf8');
    injection.enabled = true;
    const result = await core.xc_check_inbox({ thread: firstId }, 'conn-b');
    expect(result.isError).toBe(true);
    expect(injection.renames).toBe(4);
    const after = await readFile(injection.target, 'utf8').catch(() => '<missing>');
    expect(after).toBe(before);
    expect(injection.partialWrites).toBe(0);
    expect((await readMailbox(stateRoot, 'default', 'b')).map((message) => message.content)).toEqual(['M1', 'M2']);
  });

  it('keeps the direct-overwrite fallback when refreshing the derived snapshot', async () => {
    injection.target = snapshotFile(stateRoot, 'default');
    injection.enabled = true;
    await expect(refreshSnapshot(stateRoot, 'default')).rejects.toThrow();
    expect(injection.renames).toBe(4);
    expect(injection.partialWrites).toBe(1);
  });

  it('keeps the direct-overwrite fallback for the derived overview snapshot path', async () => {
    const team = (await readTeam(stateRoot, 'default'))!;
    const snapshot = await buildSnapshot(stateRoot, team);
    injection.target = snapshotFile(stateRoot, 'default');
    injection.enabled = true;
    await expect(writeSnapshot(stateRoot, 'default', snapshot)).rejects.toThrow();
    expect(injection.renames).toBe(4);
    expect(injection.partialWrites).toBe(1);
  });
});
