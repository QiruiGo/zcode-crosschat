/** Durable takeover intent survives interruption between name unbind and rebind. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { bindName, readNames, writeSession } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import type { ToolDeps } from './core.js';
import { identityStore } from './identity.js';

const fault = vi.hoisted(() => ({ interruptAfterUnbind: false, changeMemberBeforeLock: false }));
vi.mock('../core/lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/lock.js')>();
  return {
    ...actual,
    async withRegistryThenTeamLocks<T>(stateRoot: string, teamId: string, fn: () => Promise<T> | T, options?: Parameters<typeof actual.withRegistryThenTeamLocks>[3]) {
      if (fault.changeMemberBeforeLock) {
        fault.changeMemberBeforeLock = false;
        const team = (await readTeam(stateRoot, teamId))!;
        team.members[0]!.sessionId = 'concurrent-holder';
        await writeTeam(stateRoot, team);
      }
      return actual.withRegistryThenTeamLocks(stateRoot, teamId, fn, options);
    },
  };
});
vi.mock('../core/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/registry.js')>();
  return {
    ...actual,
    unbindName: async (...args: Parameters<typeof actual.unbindName>) => {
      const removed = await actual.unbindName(...args);
      if (removed && fault.interruptAfterUnbind) {
        fault.interruptAfterUnbind = false;
        throw new Error('injected process interruption after name unbind');
      }
      return removed;
    },
  };
});

const OLD = 'takeover-old';
const NEW = 'takeover-new';
let root: string;
let stateRoot: string;
let deps: ToolDeps;
let clients: ToolClientConnection[];
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-takeover-recovery-'));
  stateRoot = join(root, '.crosschat');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false' } };
  clients = [];
  saved = [];
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    saved.push([key, process.env[key]]);
    process.env[key] = join(root, 'home');
  }
  fault.interruptAfterUnbind = false;
  fault.changeMemberBeforeLock = false;
  const now = Date.now();
  await writeTeam(stateRoot, newTeamState({ teamId: 'default', founderKey: 'holder', now,
    founder: { key: 'holder', sessionId: OLD, role: 'worker', joinedAt: now, lastSeen: now } }));
  await bindName(stateRoot, 'holder', { sessionId: OLD, role: 'worker', registeredAt: now });
  await writeSession(stateRoot, { sessionId: OLD, cwd: root, startedAt: now, lastSeen: now, liveness: 'dead' });
  await writeSession(stateRoot, { sessionId: NEW, cwd: root, startedAt: now, lastSeen: now });
});

afterEach(async () => {
  for (const client of clients) await client.close();
  identityStore.unbind('takeover-retry');
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

async function identify(takeover = true) {
  const client = await connectToolClient(deps, { transportSessionId: 'takeover-retry' });
  clients.push(client);
  return callToolWithWire(client, 'xc_identify', { name: 'holder', sessionId: NEW, takeover });
}

describe('takeover recovery', () => {
  it('retries the same explicit takeover after interruption with the name index removed', async () => {
    fault.interruptAfterUnbind = true;
    const interrupted = await identify();
    expect(interrupted.result.isError).toBe(true);
    expect((await readNames(stateRoot))['holder']).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({
      sessionId: OLD,
      takeover: { previousSessionId: OLD, sessionId: NEW },
    });

    const retried = await identify();
    expect(retried.result.isError, JSON.stringify(toolPayload(retried.result))).toBeFalsy();
    expect(toolPayload(retried.result)).toMatchObject({ takeover: true, takeoverApplied: ['team'] });
    expect((await readNames(stateRoot))['holder']?.sessionId).toBe(NEW);
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({ sessionId: NEW });
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.takeover).toBeUndefined();
  });

  it('rechecks the member SID under the combined lock during recovery', async () => {
    fault.interruptAfterUnbind = true;
    await identify();
    fault.changeMemberBeforeLock = true;
    const retried = await identify();
    expect(retried.result.isError).toBe(true);
    expect(toolPayload(retried.result)).toMatchObject({
      error: 'takeover_precondition_changed', previousSessionId: OLD, memberSessionId: 'concurrent-holder',
    });
    expect((await readNames(stateRoot))['holder']).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('concurrent-holder');
  });

  it('does not let a missing name index bypass the occupied roster without an intent', async () => {
    await writeNamesFixture();
    const result = await identify();
    expect(result.result.isError).toBe(true);
    expect(toolPayload(result.result)).toMatchObject({ error: 'name_taken', boundSessionId: OLD });
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe(OLD);
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.takeover).toBeUndefined();
  });

  it('rechecks old-holder liveness when recovering an interrupted takeover', async () => {
    fault.interruptAfterUnbind = true;
    await identify();
    await writeSession(stateRoot, { sessionId: OLD, cwd: root, startedAt: Date.now(), lastSeen: Date.now(), pid: process.pid });
    const retried = await identify();
    expect(retried.result.isError).toBe(true);
    expect(toolPayload(retried.result)).toMatchObject({ error: 'takeover_live_holder', source: 'session-record' });
    expect((await readNames(stateRoot))['holder']).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe(OLD);
  });

  it('requires explicit takeover on recovery', async () => {
    fault.interruptAfterUnbind = true;
    await identify();
    const retried = await identify(false);
    expect(retried.result.isError).toBe(true);
    expect(toolPayload(retried.result)).toMatchObject({ error: 'name_taken', boundSessionId: OLD });
  });

  it('also recovers when the new name binding committed before the member row', async () => {
    fault.interruptAfterUnbind = true;
    await identify();
    await bindName(stateRoot, 'holder', { sessionId: NEW, role: 'peer', registeredAt: Date.now() });
    const retried = await identify();
    expect(retried.result.isError, JSON.stringify(toolPayload(retried.result))).toBeFalsy();
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({ sessionId: NEW });
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.takeover).toBeUndefined();
  });

  it('rechecks the new SID anchor and name occupancy when recovering', async () => {
    fault.interruptAfterUnbind = true;
    await identify();
    await bindName(stateRoot, 'other', { sessionId: NEW, role: 'worker', registeredAt: Date.now() });
    const occupied = await identify();
    expect(occupied.result.isError).toBe(true);
    expect(toolPayload(occupied.result)).toMatchObject({ error: 'session_already_bound', boundName: 'other' });

    const { unbindName } = await import('../core/registry.js');
    await unbindName(stateRoot, 'other', NEW);
    const { sessionFile } = await import('../core/paths.js');
    const { unlink } = await import('node:fs/promises');
    await unlink(sessionFile(stateRoot, NEW));
    const unanchored = await identify();
    expect(unanchored.result.isError).toBe(true);
    expect(toolPayload(unanchored.result)).toMatchObject({ error: 'session_not_anchored' });
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({ sessionId: OLD, takeover: { previousSessionId: OLD, sessionId: NEW } });
  });
});

async function writeNamesFixture(): Promise<void> {
  const { writeNames } = await import('../core/registry.js');
  await writeNames(stateRoot, {});
}
