/** v0.10.8-05: APICallError transport failures are audit-only wake-degraded reasons. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readMailbox } from '../core/mailbox.js';
import { engineLogFile } from '../core/paths.js';
import { writeSession } from '../core/registry.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { findProviderTransportEvidence, startWakeLifecycleWatch } from './wake.js';

const dirs: string[] = [];
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xc-degraded-transport-'));
  dirs.push(root);
  mkdirSync(join(root, 'logs'), { recursive: true });
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function events(name: string): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event['event'] === name);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

async function seedTeam(): Promise<void> {
  const now = Date.now();
  const team = newTeamState({
    teamId: 'default', founderKey: 'lead', now,
    founder: { key: 'lead', sessionId: 'sess-lead', role: 'worker', joinedAt: now, lastSeen: now },
  });
  team.members.push({ key: 'bob', sessionId: 'sess-bob', role: 'worker', joinedAt: now, lastSeen: now });
  await writeTeam(root, team);
  await writeSession(root, { sessionId: 'sess-bob', cwd: root, startedAt: now, lastSeen: now, liveness: 'running', livenessTs: now, pid: 123 });
}

async function runWatch(logText: string): Promise<void> {
  const wakeLog = join(root, 'logs', 'wake-bob-1.json');
  const lifecycleFile = join(root, 'logs', 'wake-lifecycle-bob-1.jsonl');
  writeFileSync(wakeLog, logText);
  writeFileSync(lifecycleFile, JSON.stringify({ ts: Date.now() - 1_000, event: 'wake-child-start', to: 'bob', sid: 'sess-bob' }) + '\n');
  const handle = startWakeLifecycleWatch({
    stateRoot: root, teamId: 'default', to: 'bob', nonce: `transport-${Date.now()}-${Math.random()}`,
    sid: 'sess-bob', scene: 'dispatch', wakeLog, lifecycleFile,
    stampedAt: Date.now() - 1_000, spawnedAt: Date.now() - 1_000,
    getChildPid: () => 123, pidAliveProbe: () => false,
    pollMs: 10, limboTimeoutMs: 3_600_000, wakeSlowMs: 3_600_000,
    fakeSuccessMs: 3_600_000, windowMs: 300,
  });
  try {
    expect(await waitUntil(() => readFileSync(lifecycleFile, 'utf8').includes('"wake-child-exit"'))).toBe(true);
  } finally {
    handle.stop();
  }
}

describe('v0.10.8-05 provider transport degradation', () => {
  it.each([
    ['Error: APICallError: HTTP 502 Bad Gateway\n', 'provider-http-502'],
    ['Error: APICallError: request timeout\n', 'provider-timeout'],
    ['Error: APICallError: connect ECONNREFUSED\n', 'provider-connect'],
  ])('classifies %s', (text, reason) => {
    expect(findProviderTransportEvidence(text)).toMatchObject({ reason, evidence: expect.any(String) });
  });

  it('normal completion and unrelated errors are not transport degradation', () => {
    expect(findProviderTransportEvidence('{"response":"ok","usage":{"total_tokens":1}}')).toBeUndefined();
    expect(findProviderTransportEvidence('Error: invalid argument')).toBeUndefined();
  });

  it.each([
    ['Error: APICallError: HTTP 502 Bad Gateway\n', 'provider-http-502'],
    ['Error: APICallError: request timeout\n', 'provider-timeout'],
    ['Error: APICallError: connect ECONNREFUSED\n', 'provider-connect'],
  ])('real lifecycle watcher emits one audit and no lead message for %s', async (text, reason) => {
    await seedTeam();
    await runWatch(text);
    expect(await waitUntil(() => events('wake-degraded').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason, where: 'wake-child-exit', to: 'bob', sid: 'sess-bob' });
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
    expect(events('wake-spawn-ok')).toHaveLength(0);
  });

  it('normal wake completion produces no degraded audit', async () => {
    await seedTeam();
    await runWatch('{"response":"ok","usage":{"total_tokens":1}}\n');
    expect(events('wake-degraded')).toHaveLength(0);
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });
});
