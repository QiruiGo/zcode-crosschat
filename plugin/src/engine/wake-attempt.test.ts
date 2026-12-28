import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as mailbox from '../core/mailbox.js';
import * as registry from '../core/registry.js';
import * as log from '../core/log.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { engineLogFile, sessionFile, teamFile, wakeDir } from '../core/paths.js';
import { attemptWake, type WakeRequest } from './wake.js';
import { createWakeAttempt } from './wake-attempt.js';
import type { SpawnResumeOptions, SpawnResumeResult } from './resume-cli.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'xc-wake-attempt-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

async function seed(): Promise<string> {
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now: Date.now() });
  team.members.push(
    { key: 'lead', sessionId: '', role: 'worker', joinedAt: Date.now(), lastSeen: Date.now() },
    { key: 'worker', sessionId: 'sid', role: 'worker', joinedAt: Date.now(), lastSeen: Date.now(), identity: 'engine' },
  );
  await writeTeam(root, team);
  const message = mailbox.createMessage('lead', 'worker', 'body');
  await mailbox.appendMailbox(root, 'default', 'worker', message);
  return message.id;
}

function request(id: string, spawn: (opts: SpawnResumeOptions) => SpawnResumeResult): WakeRequest {
  return {
    stateRoot: root, teamId: 'default', toAgentKey: 'worker', toSessionId: 'sid', workspace: root,
    reason: 'message', receiptIds: [id], ticket: 'body', env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
    cfg: { zcodeExe: 'z.exe', zcodeCjs: 'z.cjs' }, spawn,
  };
}

function events(): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function storedMessage(id: string) {
  return (await mailbox.readMailbox(root, 'default', 'worker')).find((message) => message.id === id);
}

describe('wake attempt failure boundaries', () => {
  it('creates an isolated operation context with the signed body and member identity', async () => {
    const id = await seed();
    const member = (await readTeam(root, 'default'))!.members[1]!;
    const req = request(id, () => ({ pid: 1, logFile: 'unused' }));
    const attempt = createWakeAttempt({ kind: 'primary', request: req,
      memberSnapshot: { teamId: 'default', key: member.key, sessionId: member.sessionId,
        joinedAt: member.joinedAt, provisionedAt: member.provisionedAt,
        provisionAttemptId: member.provisionAttemptId, identity: 'engine' },
      bodyDigest: 'digest' });
    expect(attempt).toMatchObject({ kind: 'primary', leaseOwner: attempt.attemptId,
      messageIds: [id], bodyDigest: 'digest', spawnCommitted: false });
    expect(attempt.previousClaims.size).toBe(0);
  });

  it('returns mailbox degradation and restores only its lease when claim fails', async () => {
    const id = await seed();
    vi.spyOn(mailbox, 'claimMailboxDelivery').mockRejectedValueOnce(new Error('claim failed'));
    const spawn = vi.fn();
    const result = await attemptWake(request(id, spawn));
    expect(result.delivered).toBe('mailbox');
    expect(result.note).toContain('message-delivery-claim-failed');
    expect(spawn).not.toHaveBeenCalled();
    expect((await storedMessage(id))?.deliveryClaimedAt).toBeUndefined();
  });

  it('returns mailbox degradation instead of throwing when nonce issuance fails', async () => {
    const id = await seed();
    const prior = Date.now() - 1_000;
    await mailbox.claimMailboxDelivery(root, 'default', 'worker', [id], prior, undefined, { owner: 'prior-attempt' });
    vi.spyOn(registry, 'createWakeNonce').mockRejectedValueOnce(new Error('nonce write failed'));
    const spawn = vi.fn();
    const result = await attemptWake(request(id, spawn));
    expect(result.delivered).toBe('mailbox');
    expect(result.note).toContain('wake-ticket-issue-failed');
    expect(spawn).not.toHaveBeenCalled();
    expect(await storedMessage(id)).toMatchObject({ deliveryClaimedAt: prior, deliveryClaimOwner: 'prior-attempt' });
  });

  it('preserves mailbox delivery when the preemption sidecar cannot be written', async () => {
    const id = await seed();
    mkdirSync(dirname(sessionFile(root, 'sid')), { recursive: true });
    writeFileSync(sessionFile(root, 'sid'), JSON.stringify({ sessionId: 'sid', cwd: root,
      startedAt: Date.now() - 1, lastSeen: Date.now(), pid: 5252, boundName: 'worker', liveness: 'running', livenessTs: Date.now() }));
    const realCreate = registry.createWakeNonce;
    vi.spyOn(registry, 'createWakeNonce').mockImplementation(async (...args) => {
      const created = await realCreate(...args);
      mkdirSync(join(wakeDir(root), `${created.token}.steer-preempting.json`), { recursive: true });
      return created;
    });
    let alive = true;
    const req = request(id, () => ({ pid: 1, logFile: 'unused' }));
    req.reason = 'steer';
    req.steer = { by: 'lead', kill: () => { alive = false; return { ok: true }; }, sleep: async () => {} };
    req.pidAliveProbe = () => alive;
    const result = await attemptWake(req);
    expect(result.delivered).toBe('mailbox');
    expect(result.note).toContain('preemption-marker-write-failed');
    expect((await storedMessage(id))?.deliveryClaimedAt).toBeUndefined();
  });

  it('does not spawn after final member revalidation fails', async () => {
    const id = await seed();
    const realLog = log.logEngineEvent;
    vi.spyOn(log, 'logEngineEvent').mockImplementation(async (...args) => {
      if (args[1].event === 'zcode-locate') {
        const team = (awaitReadTeam());
        team.members[1]!.provisionAttemptId = 'replacement';
        writeFileSync(teamFile(root, 'default'), JSON.stringify(team));
      }
      return realLog(...args);
    });
    const spawn = vi.fn();
    const result = await attemptWake(request(id, spawn));
    expect(result.delivered).toBe('mailbox');
    expect(spawn).not.toHaveBeenCalled();
    expect((await storedMessage(id))?.deliveryClaimedAt).toBeUndefined();
  });

  it('keeps the mailbox fact and clears its own lease after synchronous spawn failure', async () => {
    const id = await seed();
    const result = await attemptWake(request(id, () => { throw new Error('spawn failed'); }));
    expect(result.delivered).toBe('mailbox');
    expect(result.receiptIds).toEqual([id]);
    expect(result.note).toContain('spawn-failed');
    expect((await storedMessage(id))?.deliveryClaimedAt).toBeUndefined();
  });
});

function awaitReadTeam() {
  return JSON.parse(readFileSync(teamFile(root, 'default'), 'utf8')) as ReturnType<typeof newTeamState>;
}
