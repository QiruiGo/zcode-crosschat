/** v0.10.8-05: APICallError transport failures are audit-only wake-degraded reasons. */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readMailbox, appendMailbox, createMessage } from '../core/mailbox.js';
import { engineLogFile } from '../core/paths.js';
import { writeSession } from '../core/registry.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import type { CapacitySample } from '../core/capacity.js';
import { attemptWake, findProviderTransportEvidence, startWakeLifecycleWatch, type WakeRequest } from './wake.js';

const dirs: string[] = [];
let root: string;
const SUCCESS_WITH_TRAP_WORDS = `${JSON.stringify({
  sessionId: 'sess-bob',
  response: 'tool arguments {"timeout":60000}; status 502; connect completed; wrapped Timeout Error and Headers Timeout Error; undici UND_ERR_CONNECT_TIMEOUT',
  usage: { total_tokens: 42 },
})}\n`;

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

async function seedIdleBob(): Promise<void> {
  const now = Date.now();
  await writeSession(root, { sessionId: 'sess-bob', cwd: '/workspace', startedAt: now, lastSeen: now, liveness: 'idle', livenessTs: now });
}

function greenSample(): CapacitySample {
  return {
    sampledAt: Date.now(), totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3,
    watermark: 0.5, steadyTreeBytes: 1024 ** 3, headlessTurnCount: 0,
    headlessTurnMaxRssBytes: null, degraded: null,
  };
}

function wakeRequest(logText: string, ticks: () => void): WakeRequest {
  return {
    stateRoot: root, teamId: 'default', toAgentKey: 'bob', toSessionId: 'sess-bob',
    workspace: '/workspace', reason: 'message', receiptIds: ['m1'], ticket: 'transport test',
    env: { XC_WAKE_ENABLED: 'true', XC_MESSAGING_DIR: join(root, 'peers'), ZCODE_PLUGIN_DATA: join(root, 'peers') },
    cfg: { zcodeExe: 'fixture.exe', zcodeCjs: 'fixture.cjs' }, capacitySample: greenSample(),
    watchWindowMs: 300, watchPollMs: 10, limboTimeoutMs: 3_600_000,
    wakeSlowMs: 3_600_000, fakeSuccessMs: 3_600_000, lifecycleWindowMs: 1_000,
    watchTickProbe: ticks, pidAliveProbe: () => true,
    spawn: (opts) => {
      mkdirSync(dirname(opts.logFile), { recursive: true });
      appendFileSync(opts.logFile, logText);
      opts.onHelperSpawned?.(process.pid);
      return { pid: process.pid, logFile: opts.logFile };
    },
  };
}

describe('v0.10.8-05 provider transport degradation', () => {
  it.each([
    ['Error: APICallError: HTTP 502 Bad Gateway\n', 'provider-http-502'],
    ['Error: APICallError: ETIMEDOUT\n', 'provider-timeout'],
    ['Error: APICallError: connect ECONNREFUSED\n', 'provider-connect'],
  ])('classifies %s', (text, reason) => {
    expect(findProviderTransportEvidence(text)).toMatchObject({ reason, evidence: expect.any(String) });
  });

  it.each([
    ['APICallError [AI_APICallError]: Cannot connect to API: Headers Timeout Error\n', 'provider-timeout'],
    ['APICallError [AI_APICallError]: Cannot connect to API: Connect Timeout Error (attempted address: 192.0.2.1:44444, timeout: 10000ms)\n', 'provider-timeout'],
    ['APICallError [AI_APICallError]: request failed: HeadersTimeoutError\n', 'provider-timeout'],
    ['APICallError [AI_APICallError]: request failed: BodyTimeoutError\n', 'provider-timeout'],
    ['APICallError [AI_APICallError]: request failed: ConnectTimeoutError\n', 'provider-timeout'],
    ['APICallError [AI_APICallError]: connect failed (UND_ERR_HEADERS_TIMEOUT)\n', 'provider-timeout'],
    ['APICallError [AI_APICallError]: connect failed (UND_ERR_BODY_TIMEOUT)\n', 'provider-timeout'],
    ['APICallError [AI_APICallError]: connect failed (UND_ERR_CONNECT_TIMEOUT)\n', 'provider-timeout'],
  ])('classifies undici timeout wording, error names and codes as provider-timeout: %s', (text, reason) => {
    expect(findProviderTransportEvidence(text)).toMatchObject({ reason, evidence: expect.any(String) });
  });

  it.each([
    ['APICallError [AI_APICallError]: Cannot connect to API: connect ECONNREFUSED 127.0.0.1:8392\n', 'provider-connect'],
    ['APICallError [AI_APICallError]: f3 stub forced 502\n', 'provider-http-502'],
  ])('real host regression keeps classification: %s', (text, reason) => {
    expect(findProviderTransportEvidence(text)).toMatchObject({ reason });
  });

  it('independent 502 line is not classified as provider transport failure', () => {
    expect(findProviderTransportEvidence('proxy upstream returned 502 Bad Gateway\n')).toBeUndefined();
    expect(findProviderTransportEvidence('Error: APICallError: HTTP 502 Bad Gateway\n'))
      .toMatchObject({ reason: 'provider-http-502' });
  });

  it('normal completion and unrelated errors are not transport degradation', () => {
    expect(findProviderTransportEvidence('{"response":"ok","usage":{"total_tokens":1}}')).toBeUndefined();
    expect(findProviderTransportEvidence('Error: invalid argument')).toBeUndefined();
  });

  it('bare timeout and connect words do not match even in a failure line', () => {
    expect(findProviderTransportEvidence('Error: tool timeout parameter was 60000')).toBeUndefined();
    expect(findProviderTransportEvidence('Error: connect step returned status 200')).toBeUndefined();
  });

  it.each([
    ['Error: APICallError: HTTP 502 Bad Gateway\n', 'provider-http-502'],
    ['Error: APICallError: ETIMEDOUT\n', 'provider-timeout'],
    ['Error: APICallError: connect ECONNREFUSED\n', 'provider-connect'],
  ])('real lifecycle watcher emits one audit and no lead message for %s', async (text, reason) => {
    await seedTeam();
    await runWatch(text);
    expect(await waitUntil(() => events('wake-degraded').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason, where: 'wake-child-exit', to: 'bob', sid: 'sess-bob' });
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
    expect(events('wake-spawn-ok')).toHaveLength(0);
  });

  it('successful exit log containing timeout, 502 and connect words produces no degraded audit', async () => {
    await seedTeam();
    await runWatch(SUCCESS_WITH_TRAP_WORDS);
    expect(events('wake-degraded')).toHaveLength(0);
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });

  it('failure monitor does not scan a successful completion with trap words', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'transport monitor test', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    let ticks = 0;
    await attemptWake(wakeRequest(SUCCESS_WITH_TRAP_WORDS, () => { ticks += 1; }));
    expect(await waitUntil(() => ticks >= 2)).toBe(true);
    expect(events('wake-degraded')).toHaveLength(0);
  });

  it('failure monitor emits one transport audit for a real failed wake and deduplicates later ticks', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'transport monitor test', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    let ticks = 0;
    await attemptWake(wakeRequest('Error: APICallError: 502 Bad Gateway\n', () => { ticks += 1; }));
    expect(await waitUntil(() => events('wake-degraded').length === 1)).toBe(true);
    const firstTick = ticks;
    expect(await waitUntil(() => ticks >= firstTick + 2)).toBe(true);
    expect(events('wake-degraded')).toHaveLength(1);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-http-502', where: 'wake-child' });
  });

  it('normal wake completion produces no degraded audit', async () => {
    await seedTeam();
    await runWatch('{"response":"ok","usage":{"total_tokens":1}}\n');
    expect(events('wake-degraded')).toHaveLength(0);
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });
});
