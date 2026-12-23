import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { writeSession } from '../core/registry.js';
import { uservoiceWrite } from '../core/uservoice.js';
import type { ToolClientConnection } from '../test-setup/mcp-client.js';

const { attemptWakeSpy } = vi.hoisted(() => ({ attemptWakeSpy: vi.fn() }));
vi.mock('../engine/wake.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../engine/wake.js')>(),
  attemptWake: attemptWakeSpy,
}));

let root: string;
let stateRoot: string;
let a: ToolClientConnection;
let b: ToolClientConnection;
beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-v01012-04-relay-');
  stateRoot = join(root, 'state');
  const deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' } };
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
  team.members.push(
    { key: 'a', sessionId: 'sid-a', role: 'worker', joinedAt: now, lastSeen: now },
    { key: 'b', sessionId: 'sid-b', role: 'worker', joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  [a, b] = await Promise.all(['a', 'b'].map((key) => connectToolClient(deps, { transportSessionId: `conn-${key}` })));
  for (const key of ['a', 'b']) identityStore.bind(`conn-${key}`, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: `sid-${key}`, role: 'worker', boundAt: now,
  });
  attemptWakeSpy.mockReset();
  attemptWakeSpy.mockResolvedValue({ delivered: 'mailbox' });
});
afterEach(async () => {
  await Promise.all([a, b].map((client) => client.close()));
  await rm(root, { recursive: true, force: true });
});

describe('v0.10.12-04 real MCP relay attribution', () => {
  it('ordinary urgent passes the sender without a user stamp', async () => {
    await callToolWithWire(a, 'xc_relay', { to: 'b', msg: 'urgent body', urgent: true });
    expect(attemptWakeSpy).toHaveBeenCalledTimes(1);
    expect(attemptWakeSpy.mock.calls[0]![0]).toMatchObject({ urgent: true, source: { by: 'a', stampHit: false } });
  });
  it('interrupt carries the same descriptive source', async () => {
    await callToolWithWire(a, 'xc_relay', { to: 'b', msg: 'interrupt body', interrupt: true });
    expect(attemptWakeSpy.mock.calls[0]![0]).toMatchObject({ urgent: true, source: { by: 'a', stampHit: false } });
  });
  it('a real user-voice stamp is forwarded as non-authorizing attribution', async () => {
    const body = 'literally typed by the sending user';
    await writeSession(stateRoot, { sessionId: 'sid-a', cwd: root, startedAt: Date.now(), lastSeen: Date.now() });
    await uservoiceWrite(join(root, 'peers'), 'sid-a', body, Date.now());
    await callToolWithWire(a, 'xc_relay', { to: 'b', msg: body, urgent: true });
    expect(attemptWakeSpy.mock.calls[0]![0]).toMatchObject({ source: { by: 'a', stampHit: true } });
  });
});
