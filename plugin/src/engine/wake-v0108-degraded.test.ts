/** v0.10.8-05: APICallError transport failures are audit-only wake-degraded reasons. */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markMailboxDelivered, readMailbox, appendMailbox, createMessage, mutateMailbox } from '../core/mailbox.js';
import { engineLogFile } from '../core/paths.js';
import { findInflightWakeNonce, writeSession } from '../core/registry.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import type { CapacitySample } from '../core/capacity.js';
import { attemptWake, findProviderFailureEvidence, findProviderTransportEvidence, startWakeLifecycleWatch, type WakeLifecycleWatchConfig, type WakeRequest } from './wake.js';
import { renderWakeSummary, summarizeWakeTail } from '../core/wake-summary.js';

const dirs: string[] = [];
let root: string;
const SUCCESS_WITH_TRAP_WORDS = `${JSON.stringify({
  sessionId: 'sess-bob',
  response: 'tool arguments {"timeout":60000}; status 502; connect completed; wrapped Timeout Error and Headers Timeout Error; undici UND_ERR_CONNECT_TIMEOUT',
  usage: { total_tokens: 42 },
})}\n`;
const DETAIL_FIRST_SUCCESS = '{\n  "detail": "APICallError HTTP 401 Unauthorized",\n  "response": "ok",\n  "usage": {"total_tokens": 1}\n}\n';

function credentialShape(): string {
  return ['sk', 'PROBESECRET123456'].join('-');
}

function nestedMalformed(depth: number): string {
  return '{\n'.repeat(depth) + '}\n'.repeat(depth);
}

function paddingLines(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `  "pad${index}": ${index},`);
}

function largeSuccessBlock(totalLines: number): string {
  const body = [
    '{',
    '  "detail": "APICallError HTTP 401 Unauthorized",',
    '  "response": "ok",',
    '  "usage": {"total_tokens": 1},',
    ...paddingLines(Math.max(0, totalLines - 5)),
  ];
  body[body.length - 1] = body[body.length - 1]!.replace(/,$/, '');
  body.push('}');
  return body.join('\n') + '\n';
}

function largeNeutralBlock(totalLines: number): string {
  const body = [
    '{',
    '  "status": 401,',
    '  "message": "Unauthorized",',
    ...paddingLines(Math.max(0, totalLines - 5)),
  ];
  body[body.length - 1] = body[body.length - 1]!.replace(/,$/, '');
  body.push('}');
  return body.join('\n') + '\n';
}

function largeWrapperBlock(inner: string): string {
  return '{\n  "detail": "APICallError HTTP 401 Unauthorized",\n  "inner":\n'
    + inner
    + paddingLines(70).join('\n') + '\n'
    + '}\n';
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xc-degraded-transport-'));
  dirs.push(root);
  mkdirSync(join(root, 'logs'), { recursive: true });
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function events(name: string): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event['event'] === name);
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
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

async function runWatch(logText: string, overrides: Partial<WakeLifecycleWatchConfig> = {}): Promise<void> {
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
    ...overrides,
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
  const request: WakeRequest = {
    stateRoot: root, teamId: 'default', toAgentKey: 'bob', toSessionId: 'sess-bob',
    workspace: '/workspace', reason: 'message', receiptIds: ['m1'], ticket: 'transport test',
    env: { XC_WAKE_ENABLED: 'true', XC_MESSAGING_DIR: join(root, 'peers'), ZCODE_PLUGIN_DATA: join(root, 'peers') },
    cfg: { zcodeExe: 'fixture.exe', zcodeCjs: 'fixture.cjs' }, capacitySample: greenSample(),
    watchWindowMs: 300, watchPollMs: 10, limboTimeoutMs: 3_600_000,
    wakeSlowMs: 3_600_000, fakeSuccessMs: 3_600_000, lifecycleWindowMs: 1_000,
    lifecyclePollMs: 10,
    watchTickProbe: ticks, pidAliveProbe: () => true,
    spawn: (opts) => {
      mkdirSync(dirname(opts.logFile), { recursive: true });
      appendFileSync(opts.logFile, logText);
      opts.onHelperSpawned?.(process.pid);
      return { pid: process.pid, logFile: opts.logFile };
    },
  };
  request.beforeNonceCreate = async () => {
    const history = await readMailbox(root, 'default', 'bob');
    for (const [index, id] of request.receiptIds.entries()) {
      let message = history.find((entry) => entry.id === id);
      if (message === undefined && history.length === request.receiptIds.length) message = history[index];
      if (message === undefined) {
        const created = createMessage('lead', 'bob', request.ticket);
        created.id = id;
        await appendMailbox(root, 'default', 'bob', created);
      } else {
        await mutateMailbox(root, 'default', 'bob', [message.id], (entry) => entry.readAt === undefined && entry.discardedAt === undefined
          ? { ...entry, id, content: request.ticket }
          : entry);
      }
    }
  };
  return request;
}

function allStateFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    return entry.isDirectory() ? allStateFiles(file) : [file];
  });
}

function lifecycleExited(): boolean {
  return readdirSync(join(root, 'logs')).filter((file) => file.startsWith('wake-lifecycle-'))
    .some((file) => readFileSync(join(root, 'logs', file), 'utf8').includes('"wake-child-exit"'));
}

async function runAttemptRace(text: string, lifecyclePollMs: number, watchPollMs: number, expectedMail: number): Promise<void> {
  await seedTeam();
  await seedIdleBob();
  const message = createMessage('lead', 'bob', 'provider race', { deliveryClaimedAt: Date.now() });
  await appendMailbox(root, 'default', 'bob', message);
  let ticks = 0;
  let settled = false;
  const request = wakeRequest(text, () => { ticks += 1; });
  request.failureSettledProbe = () => { settled = true; };
  request.pidAliveProbe = () => false;
  request.lifecyclePollMs = lifecyclePollMs;
  request.watchPollMs = watchPollMs;
  request.watchWindowMs = 2_000;
  request.lifecycleWindowMs = 5_000;
  request.wakeSlowMs = 60;
  request.fakeSuccessMs = 60;
  request.limboTimeoutMs = 60;
  await attemptWake(request);
  expect(await waitUntil(() => events('wake-failed').length === 1
    && events('wake-degraded').length >= 1, 7_000)).toBe(true);
  expect(await waitUntil(() => lifecycleExited(), 7_000)).toBe(true);
  expect(await waitUntil(() => settled, 7_000)).toBe(true);
  expect(await readMailbox(root, 'default', 'lead')).toHaveLength(expectedMail);
  expect(events('wake-slow')).toHaveLength(0);
  expect(events('delivery-unconfirmed')).toHaveLength(0);
  expect(events('message-limbo')).toHaveLength(0);
}

async function runCredentialProbe(padding: number): Promise<void> {
  await seedTeam();
  await seedIdleBob();
  const message = createMessage('lead', 'bob', 'credential probe', { deliveryClaimedAt: Date.now() });
  await appendMailbox(root, 'default', 'bob', message);
  const text = `Error: APICallError: 502 Bad Gateway ${'x'.repeat(padding)} ${credentialShape()}\n`;
  const request = wakeRequest(text, () => {});
  request.pidAliveProbe = () => false;
  let inputLogFile = '';
  request.spawn = (opts) => {
    inputLogFile = opts.logFile;
    writeFileSync(opts.logFile, text);
    opts.onHelperSpawned?.(process.pid);
    return { pid: process.pid, logFile: opts.logFile };
  };
  await attemptWake(request);
  expect(await waitUntil(() => events('wake-failed').length === 1 && lifecycleExited())).toBe(true);
  expect(await waitUntil(async () => (await readMailbox(root, 'default', 'lead')).length === 1)).toBe(true);
  // 原始唤醒日志由被唤醒进程直接写盘，是本线明确的未脱敏例外。
  const credentialFiles = allStateFiles(root).filter((file) => readFileSync(file).toString('utf8').includes('sk-PROB'));
  expect(credentialFiles).toEqual([inputLogFile]);
  expect(credentialFiles[0]).toMatch(/[\\/]logs[\\/]wake-.*\.json$/);
  expect(JSON.stringify(await readMailbox(root, 'default', 'lead'))).not.toContain('sk-PROB');
}

describe('v0.10.13 provider reason classification', () => {
  it.each([
    ['Error: APICallError: AuthenticationError: 401 Unauthorized (invalid api key)\n', 'provider-auth'],
    ['Error: APICallError: 403 AuthenticationError\n', 'provider-auth'],
    ['Error: APICallError: 402 insufficient_quota\n', 'provider-quota'],
    ['Error: APICallError: billing balance exhausted\n', 'provider-quota'],
    ['Error: APICallError: 余额不足\n', 'provider-quota'],
    ['Error: APICallError: 429 Too Many Requests\n', 'provider-rate-limit'],
    ['Error: RateLimitError: too many requests\n', 'provider-rate-limit'],
    ['Error: APICallError: 502 Bad Gateway\n', 'provider-http-502'],
    ['Error: invalid argument\n', undefined],
  ])('classifies %s as %s', (text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it.each([
    ['Error: Session not found: sess-bob\n' + SUCCESS_WITH_TRAP_WORDS],
    ['Error: Session not found: sess-x\n{"response":"the API said HTTP 429 Too Many Requests earlier","usage":{"total_tokens":1}}\n'],
    ['Error: transient\n{"response":"AuthenticationError happened in my code","usage":{"total_tokens":1}}\n'],
    ['Error: transient\n"response": "the API said HTTP 429 Too Many Requests earlier"\n'],
    ['Error: transient\n{\n  "response": "APICallError HTTP 401 Unauthorized",\n  "usage": {"total_tokens": 1}\n}\n'],
    ['Error: transient\n{\n  "response": "text with } and \\"quotes\\" plus HTTP 502",\n  "usage": {"total_tokens": 1}\n}\n'],
    ['Error: transient\n{\n  "detail": "APICallError HTTP 401 Unauthorized",\n  "response": "ok",\n  "usage": {"total_tokens": 1}\n}\n'],
    ['Error: transient\n{\n  "detail": "APICallError HTTP 401 Unauthorized",\n  "response": "ok",\n  "usage": {"total_tokens": 1},\n  "items": [{"value": 1}, {"value": 2}]\n}\n'],
    ['Error: transient\n' + DETAIL_FIRST_SUCCESS.replace(/\n/g, '\r\n')],
    ['Error: transient\n' + DETAIL_FIRST_SUCCESS + DETAIL_FIRST_SUCCESS],
    ['Error: transient\n{"response":"ok","usage":{"total_tokens":1}} {"response":"ok","usage":{"total_tokens":2}}'],
  ])('successful response after failure is a block boundary: %s', (text) => {
    expect(findProviderFailureEvidence(text)).toBeUndefined();
  });

  it.each([
    ['stray quote', `Error: transient\nstray " quote\n${DETAIL_FIRST_SUCCESS}`],
    ['unmatched outer brace', `Error: transient\n{\n  "bad": 1\n${DETAIL_FIRST_SUCCESS}`],
    ['invalid payload prefix', `Error: invalid JSON payload: {\n${DETAIL_FIRST_SUCCESS}`],
    ['unterminated string', `Error: transient\n{"a": "unterminated\n${DETAIL_FIRST_SUCCESS}`],
    ['BOM before multiline success', `Error: transient\n\uFEFF${DETAIL_FIRST_SUCCESS}`],
    ['single-line success after invalid prefix', 'Error: invalid JSON payload: {\n{ "detail": "APICallError HTTP 401 Unauthorized", "response": "ok", "usage": {"total_tokens": 1} }'],
  ])('malformed prefix does not disable a later success block: %s', (_name, text) => {
    expect(findProviderFailureEvidence(text)).toBeUndefined();
  });

  it.each([
    ['status auth', '{\n  "status": 401,\n  "message": "Unauthorized"\n}', 'provider-auth'],
    ['status rate limit', '{\n  "statusCode": 429,\n  "message": "Too Many Requests"\n}', 'provider-rate-limit'],
    ['detail transport', '{\n  "detail": "HTTP 502 Bad Gateway"\n}', 'provider-http-502'],
    ['null error detail auth', '{\n  "error": null,\n  "detail": "APICallError HTTP 401 Unauthorized"\n}', 'provider-auth'],
  ])('does not swallow neutral multiline JSON evidence: %s', (_name, block, reason) => {
    expect(findProviderFailureEvidence(`Error: transient\n${block}`)?.reason).toBe(reason);
  });

  it.each([
    ['Error: transient\n{"statusCode":429}', 'provider-rate-limit'],
    ['Error: request failed\n{"statusCode":502}', 'provider-http-502'],
    ['Error: transient\n{"status":200,"message":"ok"}\nHTTP 502 Bad Gateway', 'provider-http-502'],
  ])('keeps provider classification across complete neutral objects: %s', (text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it.each([
    ['separate failures', 'Error: APICallError: HTTP 429 Too Many Requests\nError: APICallError: HTTP 503 Service Unavailable\n', 'provider-http-502'],
    ['one failure block', 'Error: APICallError: HTTP 429 Too Many Requests\nHTTP 503 Service Unavailable\n', 'provider-rate-limit'],
    ['bare 502 then separate 503', 'Error: APICallError: HTTP 429 Too Many Requests trace 502\nError: APICallError: HTTP 503 Service Unavailable\n', 'provider-http-502'],
  ])('limits explicit rate-limit priority to a transport-matching block: %s', (_name, text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it('settles a separate 503 after a bare-502 rate-limit block as transport with a lead alert', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'cross-block transport', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest('Error: APICallError: HTTP 429 Too Many Requests trace 502\n'
      + 'Error: APICallError: HTTP 503 Service Unavailable\n', () => {});
    request.pidAliveProbe = () => false;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && events('wake-failed').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-http-502' });
    expect(events('wake-failed')[0]).toMatchObject({ reason: 'provider-http-502' });
    expect(await waitUntil(async () => (await readMailbox(root, 'default', 'lead')).length === 1)).toBe(true);
    expect((await readMailbox(root, 'default', 'lead'))[0]).toMatchObject({ urgent: true });
  });

  it.each([
    'Error: APICallError: status code 502',
    'Error: APICallError [AI_APICallError]: f3 stub forced 502',
    'Error: APICallError: HTTP 503 Service Unavailable',
    'Error: APICallError: {"error":"upstream","status":502}',
    'Error: APICallError: status:502',
  ])('keeps bare transport status evidence in ordinary text: %s', (text) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe('provider-http-502');
  });

  it.each([
    'Error: APICallError: HTTP 429 Too Many Requests at /fixture/503.txt',
    'APICallError: HTTP 429 Too Many Requests at /fixture/503.txt',
  ])('does not treat a numeric path segment as transport evidence in ordinary text: %s', (text) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe('provider-rate-limit');
  });

  it.each([
    'Error: APICallError: HTTP 429 Too Many Requests trace=req1503',
    'Error: APICallError: HTTP 429 Too Many Requests trace=req_503',
    'Error: APICallError: HTTP 429 Too Many Requests trace=req-502',
  ])('prioritizes explicit rate-limit status over identifier suffixes: %s', (text) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe('provider-rate-limit');
  });

  it.each([
    'Error: APICallError: HTTP 429 Too Many Requests trace=req1503',
    'Error: APICallError: HTTP 429 Too Many Requests trace=req_503',
    'Error: APICallError: HTTP 429 Too Many Requests trace=req-502',
  ])('keeps identifier-suffixed rate limits silent at the attemptWake boundary: %s', async (text) => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'identifier suffix', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest(text + '\n', () => {});
    request.pidAliveProbe = () => false;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && events('wake-failed').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-rate-limit' });
    expect(events('wake-failed')[0]).toMatchObject({ reason: 'provider-rate-limit' });
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });

  it.each([
    ['Error: APICallError: HTTP 429 Too Many Requests trace=req1503', 'provider-rate-limit'],
    ['Error: APICallError: HTTP 429 Too Many Requests trace=req2502', 'provider-rate-limit'],
    ['Error: APICallError: HTTP 429 Too Many Requests trace=req-503', 'provider-rate-limit'],
    ['Error: APICallError: status code 502', 'provider-http-502'],
    ['Error: APICallError: forced 502', 'provider-http-502'],
    ['Error: APICallError: {"status":502}', 'provider-http-502'],
    ['Error: APICallError: HTTP 503', 'provider-http-502'],
    ['Error: APICallError: /fixture/503.txt', undefined],
  ])('requires standalone bare transport numbers while retaining explicit status: %s', (text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it.each([
    ['compact event', '{"ts":1,"statusCode":503,"event":"other"}\n'],
    ['pretty event', JSON.stringify({ ts: 1, statusCode: 503, event: 'other' }, null, 2) + '\n'],
    ['removed event', ''],
  ])('keeps a timestamped neutral event out of the prior rate-limit block: %s', async (_name, suffix) => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'event boundary', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest('Error: APICallError: HTTP 429 Too Many Requests\n' + suffix, () => {});
    request.pidAliveProbe = () => false;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && events('wake-failed').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-rate-limit' });
    expect(events('wake-failed')[0]).toMatchObject({ reason: 'provider-rate-limit' });
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });

  it.each([
    [250, 65], [250, 70], [2000, 65], [2000, 70],
  ])('keeps large success blocks opaque after budget exhaustion: %s/%s', (depth, totalLines) => {
    const prefix = nestedMalformed(depth);
    expect(findProviderFailureEvidence(`Error: transient\n${prefix}${largeSuccessBlock(totalLines)}`)).toBeUndefined();
  });

  it.each([250, 2000])('does not extract neutral large-block evidence after budget exhaustion: %s', (depth) => {
    expect(findProviderFailureEvidence(`Error: transient\n${nestedMalformed(depth)}${largeNeutralBlock(70)}`))
      .toBeUndefined();
  });

  it.each([
    [100, 'provider-auth'],
    [250, undefined],
  ])('budget floor governs neutral large-block evidence: %s', (depth, reason) => {
    expect(findProviderFailureEvidence(`Error: transient\n${nestedMalformed(depth)}${largeNeutralBlock(200)}`)?.reason)
      .toBe(reason);
  });

  it('suppresses continuations after a failure line inside an opaque candidate', () => {
    const inner = 'Error: request failed\nHTTP 502 Bad Gateway\n';
    const text = `Error: transient\n${nestedMalformed(250)}${largeWrapperBlock(inner)}`;
    expect(findProviderFailureEvidence(text)).toBeUndefined();
  });

  it('attributes the first line after an opaque candidate to the current failure block', () => {
    const text = `Error: transient\n${nestedMalformed(250)}${largeNeutralBlock(70)}HTTP 502 Bad Gateway\n`;
    expect(findProviderFailureEvidence(text)?.reason).toBe('provider-http-502');
  });

  it('recognizes a small success candidate inside an opaque large candidate', () => {
    const text = `Error: transient\n${nestedMalformed(250)}${largeWrapperBlock(DETAIL_FIRST_SUCCESS)}`;
    expect(findProviderFailureEvidence(text)).toBeUndefined();
  });

  it('recognizes a small failure candidate inside an opaque large candidate', () => {
    const inner = '{\n  "error": "boom",\n  "detail": "APICallError HTTP 401 Unauthorized"\n}\n';
    const text = `Error: transient\n${nestedMalformed(250)}${largeWrapperBlock(inner)}`;
    expect(findProviderFailureEvidence(text)?.reason).toBe('provider-auth');
  });

  it('recognizes a single-line success inside an opaque large candidate', () => {
    const inner = '{"response":"ok","usage":{"total_tokens":1}}\n';
    const text = `Error: transient\n${nestedMalformed(250)}${largeWrapperBlock(inner)}`;
    expect(findProviderFailureEvidence(text)).toBeUndefined();
  });

  it('opens a failure block for a line-start error inside an opaque large candidate', () => {
    const inner = 'Error: APICallError: 429 Too Many Requests\n';
    const text = `Error: transient\n${nestedMalformed(250)}${largeWrapperBlock(inner)}`;
    expect(findProviderFailureEvidence(text)?.reason).toBe('provider-rate-limit');
  });

  it.each([
    ['prose response transport', 'Error: transient\nhint: response: HTTP 502 Bad Gateway', 'provider-http-502'],
    ['prose response after APICallError', 'Error: transient\nAPICallError: HTTP 502 Bad Gateway, response: upstream', 'provider-http-502'],
    ['prose usage rate limit', 'Error: transient\nhint: usage: 429 Too Many Requests', 'provider-rate-limit'],
    ['JSON string value response', 'Error: transient\n{"message":"the response: 429 Too Many Requests"}', 'provider-rate-limit'],
    ['partial JSON string value response', 'Error: transient\n"detail": "the response: 401 Unauthorized"', 'provider-auth'],
  ])('does not treat prose as a success key: %s', (_name, text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it.each([
    ['message error', '"message": "error: something", "response": "APICallError HTTP 401 Unauthorized"'],
    ['detail error', '"detail": "the error: field", "response": "APICallError HTTP 401 Unauthorized"'],
    ['detail is_error', '"detail": "is_error: true", "response": "APICallError HTTP 401 Unauthorized"'],
    ['detail success', '"detail": "success: false", "response": "APICallError HTTP 401 Unauthorized"'],
    ['message error field', '"message": "the error: field", "response": "APICallError HTTP 401 Unauthorized"'],
  ])('does not scan string values as JSON keys: %s', (_name, line) => {
    expect(findProviderFailureEvidence(`Error: transient\n${line}`)).toBeUndefined();
  });

  it('does not let balanced malformed outer hide a nested success block', () => {
    expect(findProviderFailureEvidence(`Error: transient\n{\n  "bad": 1\n${DETAIL_FIRST_SUCCESS}\n}`)).toBeUndefined();
  });

  it('keeps a valid failure object whole despite a nested success-shaped block', () => {
    const text = `Error: transient\n{\n  "error": "boom",\n  "inner":\n${DETAIL_FIRST_SUCCESS}\n}`;
    expect(findProviderFailureEvidence(text)?.reason).toBe('provider-auth');
  });

  it('keeps fallback keys case sensitive', () => {
    expect(findProviderFailureEvidence('Error: transient\n"Error": "bad", "response": "APICallError HTTP 401 Unauthorized"'))
      .toBeUndefined();
  });

  it('accepts a response key immediately after an array bracket', () => {
    expect(findProviderFailureEvidence('Error: transient\n["response": "HTTP 429 Too Many Requests"]'))
      .toBeUndefined();
  });

  it.each([
    ['Error: transient\n{"usage":null,"detail":"HTTP 429 Too Many Requests"}', 'provider-rate-limit'],
    ['Error: transient\n{"response":null,"detail":"HTTP 429 Too Many Requests"}', 'provider-rate-limit'],
    ['Error: transient\n{"isError":true,"usage":{"total_tokens":1},"detail":"HTTP 429 Too Many Requests"}', 'provider-rate-limit'],
    ['{"is_error":true,"response":"APICallError HTTP 401 Unauthorized","usage":{"total_tokens":1}}', 'provider-auth'],
    ['Error: transient\n"usage": null\n"detail": "HTTP 429 Too Many Requests"', 'provider-rate-limit'],
  ])('does not treat failed or null response shapes as success: %s', (text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it('does not confuse is_error false with an error key', () => {
    expect(findProviderFailureEvidence('Error: transient\n"is_error": false, "response": "APICallError HTTP 401 Unauthorized"'))
      .toBeUndefined();
  });

  it.each(['null', '""', "''", 'false', '0', '{}', '[]'])('treats error=%s on a successful object as no error', (error) => {
    const text = `Error: transient\n{"response":"APICallError HTTP 401 Unauthorized","usage":{"total_tokens":1},"error":${error}}`;
    expect(findProviderFailureEvidence(text)).toBeUndefined();
  });

  it.each(['"bad"', 'true', '1', '{"message":"bad"}', '["bad"]'])('treats non-empty error=%s as failure evidence', (error) => {
    const text = `Error: transient\n{"response":"APICallError HTTP 401 Unauthorized","usage":{"total_tokens":1},"error":${error}}`;
    expect(findProviderFailureEvidence(text)?.reason).toBe('provider-auth');
  });

  it('keeps pathological unmatched JSON scanning linear', () => {
    const durations: number[] = [];
    for (const count of [1000, 2000, 4000, 8000]) {
      const started = performance.now();
      expect(findProviderFailureEvidence('{"a": 1\n'.repeat(count))).toBeUndefined();
      durations.push(performance.now() - started);
    }
    // 8000 行实测约数十毫秒；阈值留约 5 倍以上余量，旧平方级实现会超时。
    expect(durations[3]).toBeLessThan(500);
    const nestedStarted = performance.now();
    expect(findProviderFailureEvidence('{\n'.repeat(2000) + '}\n'.repeat(2000))).toBeUndefined();
    expect(performance.now() - nestedStarted).toBeLessThan(500);
  });

  it.each([
    ['{"ts":1,"error":"upstream error","statusCode":429}', 'provider-rate-limit'],
    ['{"ts":1,"error":"upstream error","status":401}', 'provider-auth'],
    ['Error: request failed\n{"statusCode":502}', 'provider-http-502'],
    ['{"ts":1,"error":"upstream error","statusCode":"429"}', 'provider-rate-limit'],
    ['Error: request failed\n"status":"401"', 'provider-auth'],
    ['Error: request failed\n"statusCode":"502"', 'provider-http-502'],
  ])('classifies quoted JSON status fields: %s', (text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it('prioritizes auth over quota and rate limit', () => {
    expect(findProviderFailureEvidence('Error: APICallError: 401 unauthorized, 402 insufficient_quota, 429\n')?.reason)
      .toBe('provider-auth');
  });

  it('ordinary response text with failure words is not provider failure evidence', () => {
    expect(findProviderFailureEvidence(SUCCESS_WITH_TRAP_WORDS + 'quota authentication billing 余额 额度不足\n')).toBeUndefined();
    expect(findProviderFailureEvidence('{"response":"explain 401 unauthorized and insufficient_quota","usage":{"total_tokens":1}}\n'))
      .toBeUndefined();
  });

  it.each([
    ['{"ts":1,"error":"HTTP 429 Too Many Requests"}', 'provider-rate-limit'],
    ['2026-01-01T00:00:00Z Error: APICallError: 401 Unauthorized', 'provider-auth'],
    ['[2026-01-01T00:00:00Z] Error: APICallError: 401 Unauthorized', 'provider-auth'],
    ['2026-01-01T00:00:00Z APICallError: 401 Unauthorized', 'provider-auth'],
    ['Error: request failed\n{"ts":1,"error":"quota exceeded"}', 'provider-quota'],
    ['Error: Session not found: sess-bob\nINFO quota default 10', undefined],
    ['Error: Session not found: sess-bob\nDEBUG rate limit config', undefined],
    ['Error: Session not found: sess-bob\nWARNING HTTP 429', undefined],
    ['Error: Session not found: sess-bob\nWARNING APICallError: quota exceeded', undefined],
    ['INFO {"response":"APICallError HTTP 401 Unauthorized","usage":{"total_tokens":1}}', undefined],
    ['  "response": "APICallError HTTP 401 Unauthorized",', undefined],
    ['INFO APICallError HTTP 502 Bad Gateway', undefined],
  ])('classifies failure block boundary probe: %s', (text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it.each([
    ['Error: APICallError: 401 Unauthorized\nHTTP 502 Bad Gateway', 'provider-http-502'],
    ['Error: APICallError\nHTTP 502 Bad Gateway', 'provider-http-502'],
    ['Error: Session not found: sess-bob\nport 502', undefined],
    ['Error: Session not found: sess-bob\nfile-502.log', undefined],
    ['Error: Session not found: sess-bob\n502 bad gateway', undefined],
    ['Error: APICallError: 401 Unauthorized\nhint: connect Timeout Error', 'provider-auth'],
    ['Error: APICallError: 401 Unauthorized\nhint: failed to connect to proxy', 'provider-auth'],
    ['Error: APICallError: 401 Unauthorized\nhint: connection reset', 'provider-auth'],
    ['Error: APICallError: 401 Unauthorized\ncause: ConnectTimeoutError: Connect Timeout Error', 'provider-timeout'],
    ['Error: APICallError: 401 Unauthorized\nhint: ECONNREFUSED', 'provider-connect'],
    ['Error: Session not found: sess-bob\nconnection reset', undefined],
    ['Error: Session not found: sess-bob\nECONNRESET', 'provider-connect'],
  ])('transport continuation evidence stays contextual: %s', (text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it.each([
    `Error: unauthorized access to ${"C" + ":/tmp/x"}`,
    'Error: unauthorized access to "C' + ':/tmp/x"',
    'Error: unauthorized access to \\\\server\\share\\x',
    'Error: unauthorized access to "/tmp/x"',
    'Error: unauthorized access to ./tmp/x',
    'Error: unauthorized access to ../x',
  ])('excludes filesystem unauthorized access: %s', (text) => {
    expect(findProviderFailureEvidence(text)).toBeUndefined();
  });

  it.each([
    ['APICallError: 401 Unauthorized\n', 'provider-auth'],
    ['APICallError: 429 Too Many Requests\n', 'provider-rate-limit'],
  ])('lifecycle classifies bare provider line without generic failure evidence: %s', async (text, reason) => {
    await seedTeam();
    await runWatch(text, { wakeSlowMs: 60, fakeSuccessMs: 60, limboTimeoutMs: 60, windowMs: 400 });
    expect(events('wake-degraded')[0]).toMatchObject({ reason });
    expect(events('wake-slow')).toHaveLength(0);
    expect(events('delivery-unconfirmed')).toHaveLength(0);
    expect(events('message-limbo')).toHaveLength(0);
    const expectedMail = 0;
    expect(await waitUntil(async () => (await readMailbox(root, 'default', 'lead')).length === expectedMail)).toBe(true);
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(expectedMail);
  });

  it.each([
    ['APICallError: 401 Unauthorized\n', 0, 'provider-auth'],
    ['APICallError: 429 Too Many Requests\n', 0, 'provider-rate-limit'],
  ])('failure watcher handles bare provider line without proactive mail: %s', async (text, expectedMail, reason) => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'bare provider', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    let ticks = 0;
    const request = wakeRequest(text, () => { ticks += 1; });
    request.pidAliveProbe = () => false;
    request.wakeSlowMs = 60;
    request.fakeSuccessMs = 60;
    request.limboTimeoutMs = 60;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && lifecycleExited())).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason });
    expect(await waitUntil(async () => (await readMailbox(root, 'default', 'lead')).length === expectedMail)).toBe(true);
    expect(events('wake-slow')).toHaveLength(0);
    expect(events('delivery-unconfirmed')).toHaveLength(0);
    expect(events('message-limbo')).toHaveLength(0);
  });

  it.each([
    [10, 800, 'Error: APICallError: 429 Too Many Requests\n', 0],
    [800, 10, 'Error: APICallError: 429 Too Many Requests\n', 0],
    [10, 800, 'Error: APICallError: AuthenticationError: invalid api key\n', 0],
    [800, 10, 'Error: APICallError: AuthenticationError: invalid api key\n', 0],
    [10, 800, 'Error: APICallError: insufficient_quota\n', 0],
    [800, 10, 'Error: APICallError: insufficient_quota\n', 0],
    [10, 800, 'Error: APICallError: 502 Bad Gateway\n', 1],
    [800, 10, 'Error: APICallError: 502 Bad Gateway\n', 1],
  ])('supplier urgent is stable across polling order %s/%s: %s', async (lifecyclePollMs, watchPollMs, text, expectedMail) => {
    await runAttemptRace(text, lifecyclePollMs, watchPollMs, expectedMail);
    expect(events('wake-degraded').length).toBeGreaterThanOrEqual(1);
    expect(events('wake-degraded').every((event) => event['reason'] === events('wake-degraded')[0]!['reason'])).toBe(true);
    expect(events('wake-failed')).toHaveLength(1);
  });

  it('keeps rate-limit recovery in the timeline without mail, wake or raw evidence', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'recovered rate limit', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const marker = 'fixture-private-path';
    const text = `Error: APICallError: HTTP 429 Too Many Requests at /${marker}\n`
      + SUCCESS_WITH_TRAP_WORDS;
    let spawns = 0;
    const request = wakeRequest(text, () => {});
    const realSpawn = request.spawn!;
    request.spawn = (opts) => { spawns += 1; return realSpawn(opts); };
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-completed-with-retries').length === 1)).toBe(true);
    expect(spawns).toBe(1);
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
    expect(events('wake-degraded')).toEqual([]);
    expect(JSON.stringify(events('wake-completed-with-retries'))).not.toContain(marker);
  });

  it('records stable rate-limit reasons without raw log evidence or proactive mail', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'rate limit', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const marker = 'fixture-private-path';
    const request = wakeRequest(`Error: APICallError: HTTP 429 Too Many Requests at /${marker}\n`, () => {});
    request.pidAliveProbe = () => false;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && events('wake-failed').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-rate-limit', to: 'bob', scene: 'message' });
    expect(events('wake-degraded')[0]).not.toHaveProperty('evidence');
    expect(JSON.stringify(events('wake-degraded'))).not.toContain(marker);
    expect(events('wake-failed')[0]).not.toHaveProperty('error');
    expect(JSON.stringify(events('wake-failed'))).not.toContain(marker);
    const lifecycle = readdirSync(join(root, 'logs')).filter((file) => file.startsWith('wake-lifecycle-'))
      .map((file) => readFileSync(join(root, 'logs', file), 'utf8')).join('\n');
    expect(lifecycle).not.toContain(marker);
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });

  it.each([
    ['numeric transport path', JSON.stringify({ error: 'HTTP 429 Too Many Requests at /fixture/503.txt' }), 0, 'provider-rate-limit'],
    ['ordinary path', JSON.stringify({ error: 'HTTP 429 Too Many Requests at /fixture/file.txt' }), 0, 'provider-rate-limit'],
    ['real transport failure', JSON.stringify({ error: 'HTTP 503 Service Unavailable at /fixture/file.txt' }), 1, 'provider-http-502'],
  ])('classifies complete JSON without path-driven lead mail: %s', async (_name, text, expectedMail, reason) => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'classified provider failure', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest(text + '\n', () => {});
    request.pidAliveProbe = () => false;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && events('wake-failed').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason });
    if (expectedMail > 0) {
      expect(await waitUntil(async () => (await readMailbox(root, 'default', 'lead')).length === expectedMail)).toBe(true);
    }
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(expectedMail);
  });

  it('does not let an earlier rate-limit poll suppress a later transport alert', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'poll-order transport');
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest('Error: APICallError: HTTP 429 Too Many Requests trace 502\n', () => {});
    request.ticket = message.content;
    request.receiptIds = [message.id];
    request.pidAliveProbe = () => false;
    let logFile = '';
    let ticks = 0;
    request.watchTickProbe = () => {
      ticks++;
      if (ticks === 2) appendFileSync(logFile, 'Error: APICallError: HTTP 503 Service Unavailable\n');
    };
    const realSpawn = request.spawn!;
    request.spawn = (opts) => {
      logFile = opts.logFile;
      return realSpawn(opts);
    };
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-failed').length === 1)).toBe(true);
    expect(events('wake-failed')[0], JSON.stringify(events('wake-failed'))).toMatchObject({ reason: 'provider-http-502' });
    expect(await waitUntil(async () => (await readMailbox(root, 'default', 'lead')).length === 1)).toBe(true);
    expect((await readMailbox(root, 'default', 'lead'))[0]).toMatchObject({ urgent: true });
  });

  it('does not retry a provider failure whose diagnostic contains session-not-found text', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'provider diagnostic');
    await appendMailbox(root, 'default', 'bob', message);
    const marker = 'fixture-private-path';
    const request = wakeRequest(JSON.stringify({
      statusCode: 429, error: `Session not found: sess-bob /${marker}`,
    }) + '\n', () => {});
    request.ticket = message.content;
    request.receiptIds = [message.id];
    request.pidAliveProbe = () => false;
    let spawns = 0;
    const realSpawn = request.spawn!;
    request.spawn = (opts) => { spawns++; return realSpawn(opts); };
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && events('wake-failed').length === 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(spawns).toBe(1);
    expect(events('wake-retry')).toEqual([]);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-rate-limit' });
    expect(JSON.stringify(events('wake-failed'))).not.toContain(marker);
  });

  it('keeps raw transport evidence out of lead mail, alert tickets and the timeline summary', async () => {
    await seedTeam();
    await seedIdleBob();
    const privatePath = '/fixture/private.txt';
    const message = createMessage('lead', 'bob', 'transport alert', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest(JSON.stringify({ error: `HTTP 503 Service Unavailable at ${privatePath}` }) + '\n', () => {});
    request.pidAliveProbe = () => false;
    const prompts: string[] = [];
    const realSpawn = request.spawn!;
    request.spawn = (opts) => { prompts.push(opts.prompt); return realSpawn(opts); };
    await attemptWake(request);
    expect(await waitUntil(async () => (await readMailbox(root, 'default', 'lead')).length === 1
      && events('wake-failed').length === 1)).toBe(true);
    const alert = (await readMailbox(root, 'default', 'lead'))[0]!;
    expect(alert.urgent).toBe(true);
    expect(alert.content).toContain('provider-http-502');
    expect(alert.content).not.toContain(privatePath);
    expect(prompts.join('\n')).not.toContain(privatePath);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-http-502' });
    const records = readFileSync(engineLogFile(root), 'utf8').split('\n').filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const summary = renderWakeSummary(summarizeWakeTail({
      events: [], records, skippedEvents: 0, olderEventsOmitted: false,
    }));
    expect(summary).toContain('provider-http-502');
    expect(summary).toContain('请检查 provider 服务状态后重发');
    expect(summary).not.toContain(privatePath);
  });

  it.each([
    'Error: APICallError: HTTP 429 Too Many Requests at /fixture/503.txt',
    'APICallError: HTTP 429 Too Many Requests at /fixture/503.txt',
  ])('keeps non-JSON rate-limit paths silent without lead mail: %s', async (text) => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'non-JSON rate limit', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest(text + '\n', () => {});
    request.pidAliveProbe = () => false;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && events('wake-failed').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-rate-limit' });
    expect(events('wake-failed')[0]).toMatchObject({ reason: 'provider-rate-limit' });
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });

  it('keeps neutral structured rate-limit status silent without losing classification', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'neutral status', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest('Error: transient\n{"statusCode":429}\n', () => {});
    request.pidAliveProbe = () => false;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && events('wake-failed').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-rate-limit' });
    expect(events('wake-failed')[0]).toMatchObject({ reason: 'provider-rate-limit' });
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });

  it('keeps provider log paths and credentials out of sender receipts', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'safe provider receipt', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const privatePath = '/fixture/private.txt';
    const credential = credentialShape();
    const request = wakeRequest(JSON.stringify({ error: `HTTP 429 Too Many Requests at ${privatePath} ${credential}` }) + '\n', () => {});
    request.pidAliveProbe = () => false;
    const result = await attemptWake(request);
    expect(result.wakeFailureSeen).toBe(true);
    expect(result.note).not.toContain(privatePath);
    expect(result.failureEvidence).not.toContain(privatePath);
    expect(JSON.stringify(result)).not.toContain(credential);
    expect(await waitUntil(() => events('wake-degraded').length === 1 && events('wake-failed').length === 1)).toBe(true);
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });

  it.each([
    ['compact', JSON.stringify({ meta: { success: false } })],
    ['multiline', JSON.stringify({ meta: { success: false } }, null, 2)],
  ])('does not settle or release a neutral nested failure flag: %s', async (_shape, text) => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'neutral object', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest(text + '\n', () => {});
    request.watchWindowMs = 150;
    const result = await attemptWake(request);
    expect(result.delivered).toBe('wake');
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(events('wake-failed')).toEqual([]);
    expect(events('wake-degraded')).toEqual([]);
    expect((await readMailbox(root, 'default', 'bob'))[0]!.deliveredAt).toBeDefined();
    expect((await readMailbox(root, 'default', 'bob'))[0]!.deliveryClaimedAt).toBeUndefined();
    expect(await findInflightWakeNonce(root, 'bob', { teamId: 'default' })).toBeDefined();
  });

  it('merges completion before lifecycle degradation and omits raw exit evidence', async () => {
    await seedTeam();
    const marker = 'fixture-private-path';
    await runWatch(`Error: APICallError: HTTP 429 Too Many Requests at /${marker}\n` + SUCCESS_WITH_TRAP_WORDS);
    expect(events('wake-degraded')).toEqual([]);
    const lifecycle = readdirSync(join(root, 'logs')).filter((file) => file.startsWith('wake-lifecycle-'))
      .map((file) => readFileSync(join(root, 'logs', file), 'utf8')).join('\n');
    expect(lifecycle).toContain('wake-child-exit');
    expect(lifecycle).not.toContain(marker);
  });

  it('completion wins over session-not-found and provider failure in a mixed log', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'mixed recovery', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const marker = 'fixture-private-path';
    const request = wakeRequest('Error: Session not found: sess-bob\n'
      + `Error: APICallError: HTTP 429 Too Many Requests at /${marker}\n` + SUCCESS_WITH_TRAP_WORDS, () => {});
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-completed-with-retries').length === 1)).toBe(true);
    expect(events('wake-failed')).toEqual([]);
    expect(events('wake-degraded')).toEqual([]);
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
  });

  it('spawn failure receipts and audits redact credentials', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'spawn credential', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest('', () => {});
    request.spawn = () => { throw new Error(`spawn failed ${credentialShape()}`); };
    const result = await attemptWake(request);
    expect(result.note).toContain('operation-error');
    expect(result.note).not.toContain('spawn failed');
    expect(result.note).not.toContain('sk-PROB');
    expect(JSON.stringify(events('wake-failed'))).not.toContain('sk-PROB');
    expect(JSON.stringify(await readMailbox(root, 'default', 'lead'))).not.toContain('sk-PROB');
  });

  it.each([false, true])('throwing settlement probe cannot change spawn failure behavior (injected=%s)', async (injected) => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'probe spawn', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    const request = wakeRequest('', () => {});
    request.spawn = () => { throw new Error('spawn failed'); };
    if (injected) request.failureSettledProbe = () => { throw new Error('probe boom'); };
    await expect(attemptWake(request)).resolves.toMatchObject({ delivered: 'mailbox' });
    expect(events('wake-failed').filter((event) => event['to'] === 'bob')).toHaveLength(1);
  });

  it.each([false, true])('throwing settlement probe cannot change async failure behavior (injected=%s)', async (injected) => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'probe async', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    let unhandled = 0;
    const onUnhandled = (): void => { unhandled += 1; };
    process.on('unhandledRejection', onUnhandled);
    try {
      let probeCalls = 0;
      let asyncError: ((error: Error) => void) | undefined;
      const request = wakeRequest('', () => {});
      request.spawn = (opts) => {
        asyncError = opts.onAsyncError;
        return { pid: process.pid, logFile: opts.logFile };
      };
      if (injected) request.failureSettledProbe = () => {
        probeCalls += 1;
        throw new Error('probe boom');
      };
      await expect(attemptWake(request)).resolves.toMatchObject({ delivered: 'wake' });
      asyncError?.(new Error('async failed'));
      expect(await waitUntil(() => events('wake-failed').some((event) => event['to'] === 'bob'))).toBe(true);
      if (injected) expect(await waitUntil(() => probeCalls === 1)).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it.each([0, 150])('recursively redacts credentials from every state file with padding %s', async (padding) => {
    await runCredentialProbe(padding);
  });

  it.each([
    ['Error: APICallError: AuthenticationError: invalid api key\n', 'provider-auth'],
    ['Error: APICallError: 402 insufficient_quota\n', 'provider-quota'],
    ['Error: APICallError: 429 Too Many Requests\n', 'provider-rate-limit'],
    ['Error: APICallError: 502 Bad Gateway\n', 'provider-http-502'],
  ])('lifecycle ticks stay silent after supplier failure: %s', async (text) => {
    await seedTeam();
    const old = Date.now() - 10_000;
    await writeSession(root, { sessionId: 'sess-bob', cwd: root, startedAt: old, lastSeen: old, liveness: 'idle', livenessTs: old });
    const message = createMessage('lead', 'bob', 'lifecycle silence');
    await appendMailbox(root, 'default', 'bob', message);
    await markMailboxDelivered(root, 'default', 'bob', [message.id], old);
    await runWatch(text, {
      stampedAt: Date.now() - 1_000, spawnedAt: Date.now() - 1_000,
      receiptIds: [message.id], wakeSlowMs: 60, fakeSuccessMs: 60,
      limboTimeoutMs: 60, windowMs: 400,
    });
    expect(await waitUntil(() => events('wake-degraded').length === 1)).toBe(true);
    expect(events('wake-slow')).toHaveLength(0);
    expect(events('delivery-unconfirmed')).toHaveLength(0);
    expect(events('message-limbo')).toHaveLength(0);
    const expectedMail = 0;
    expect(await waitUntil(async () => (await readMailbox(root, 'default', 'lead')).length === expectedMail)).toBe(true);
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(expectedMail);
  });

  it.each([
    ['Session not found: sess-403\n', undefined],
    ['failed to read file-401.log\n', undefined],
    ['APICallError: connect ECONNREFUSED 127.0.0.1:403\n', 'provider-connect'],
    ['APICallError: HTTP 502 Bad Gateway on port 401\n', 'provider-http-502'],
    ['unauthorized access to /tmp/x\n', undefined],
    ['billing department unreachable\n', undefined],
    ['Error: Session not found: sess-403\n', undefined],
    ['Error: failed to read file-401.log\n', undefined],
    ['Error: unauthorized access to /tmp/x\n', undefined],
    ['Error: billing department unreachable\n', undefined],
  ])('does not infer auth or quota from ambiguous failure text: %s', (text, reason) => {
    expect(findProviderFailureEvidence(text)?.reason).toBe(reason);
  });

  it('classifies bare quota in a failure block as quota', () => {
    expect(findProviderFailureEvidence('{"error":"quota exceeded"}\n')?.reason).toBe('provider-quota');
  });

  it('scans continuation lines only inside a failure block', () => {
    expect(findProviderFailureEvidence('Error: request failed\nHTTP 429 Too Many Requests\n')?.reason)
      .toBe('provider-rate-limit');
    expect(findProviderFailureEvidence('Error: request failed\n2026-01-01T00:00:00Z INFO quota exceeded\n'))
      .toBeUndefined();
    expect(findProviderFailureEvidence('Error: request failed\n{"ts":1,"event":"status","detail":"quota exceeded"}\n'))
      .toBeUndefined();
    expect(findProviderFailureEvidence('{"response":"APICallError HTTP 401 Unauthorized","usage":{"total_tokens":1}}\n'))
      .toBeUndefined();
  });

  it('redacts raw provider diagnostics from all wake audit files', async () => {
    await seedTeam();
    await runWatch(`Error: APICallError: 502 Bad Gateway ${credentialShape()}\n`);
    const lifecycle = readFileSync(join(root, 'logs', 'wake-lifecycle-bob-1.jsonl'), 'utf8');
    const engine = readFileSync(engineLogFile(root), 'utf8');
    expect(lifecycle).not.toContain(credentialShape());
    expect(engine).not.toContain(credentialShape());
    expect(lifecycle).not.toContain('Bad Gateway');
    expect(engine).not.toContain('Bad Gateway');
  });

  it.each([
    ['Error: APICallError: AuthenticationError: invalid api key\n', 'provider-auth'],
    ['Error: APICallError: 402 insufficient_quota\n', 'provider-quota'],
  ])('lifecycle audit for %s is audit-only', async (text, reason) => {
    await seedTeam();
    await runWatch(text);
    expect(await waitUntil(() => events('wake-degraded').length === 1)).toBe(true);
    expect(events('wake-degraded')[0]).toMatchObject({ reason, where: 'wake-child-exit', to: 'bob' });
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
    expect(events('wake-spawn-ok')).toHaveLength(0);
    const audit = JSON.stringify(events('wake-degraded'));
    expect(audit).not.toMatch(/invalid api key|insufficient_quota|sk-[a-z0-9]/i);
    expect(events('wake-degraded')[0]).not.toHaveProperty('evidence');
  });

  it.each([
    [`Error: APICallError: AuthenticationError: invalid api key ${credentialShape()}\n`, 'provider-auth', 'invalid api key'],
    [`Error: APICallError: 402 insufficient_quota ${credentialShape()}\n`, 'provider-quota', 'insufficient_quota'],
    [`Error: APICallError: 502 Bad Gateway ${credentialShape()}\n`, 'provider-http-502', 'Bad Gateway'],
  ])('fatal monitor carries reason %s without new urgent path', async (text, reason, diagnostic) => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'provider reason test', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    let ticks = 0;
    const request = wakeRequest(text, () => { ticks += 1; });
    request.pidAliveProbe = () => false;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-failed').length === 1)).toBe(true);
    expect(events('wake-failed')[0]).toMatchObject({ reason, where: 'wake-child' });
    expect(JSON.stringify(events('wake-failed'))).not.toContain(credentialShape());
    expect(events('wake-failed')[0]).not.toHaveProperty('error');
    expect(await waitUntil(() => lifecycleExited())).toBe(true);
    if (reason === "provider-auth" || reason === "provider-quota") {
      expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
    }
    expect(events('wake-spawn-ok')).toHaveLength(1);
  });

  it('retry failure carries the classified provider reason', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'provider retry test', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    let spawns = 0;
    const request = wakeRequest('', () => {});
    request.reason = 'dispatch';
    request.pidAliveProbe = () => false;
    request.spawn = (opts) => {
      spawns += 1;
      mkdirSync(dirname(opts.logFile), { recursive: true });
      appendFileSync(opts.logFile, spawns === 1
        ? 'Error: Session not found: sess-bob\n'
        : 'Error: APICallError: AuthenticationError: invalid api key\n');
      return { pid: process.pid, logFile: opts.logFile };
    };
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-retry').length === 1), JSON.stringify([...events('wake-retry-skipped'), ...events('wake-failed')])).toBe(true);
    expect(await waitUntil(() => events('wake-retry-failed').length === 1), JSON.stringify(events('wake-degraded'))).toBe(true);
    expect(events('wake-retry-failed')[0]).toMatchObject({ reason: 'provider-auth', where: 'wake-retry-child' });
    const leadMail = await readMailbox(root, 'default', 'lead');
    expect(leadMail).toHaveLength(1);
    expect(JSON.stringify(leadMail)).not.toContain('invalid api key');
  });

  it('one fatal rate limit attempt merges to one concrete summary group', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'provider reason test', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    let ticks = 0;
    const request = wakeRequest('Error: APICallError: 429 Too Many Requests\n', () => { ticks += 1; });
    request.pidAliveProbe = () => false;
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-failed').length === 1)).toBe(true);
    const rows = [...events('wake-degraded'), ...events('wake-failed')];
    expect(rows).toHaveLength(2);
    expect(rows[0]!['nonce']).toBe(rows[1]!['nonce']);
    const summary = summarizeWakeTail({ events: [], records: rows, skippedEvents: 0, olderEventsOmitted: false });
    expect(summary.groups).toHaveLength(1);
    expect(summary.groups[0]).toMatchObject({ reason: 'provider-rate-limit', class: 'rate-limit', count: 1 });
  });
});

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

  it('retry success after a missing session emits no degraded audit or provider urgent', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'retry success', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    let spawns = 0;
    let retryTicks = 0;
    const request = wakeRequest('', () => { if (spawns === 2) retryTicks += 1; });
    request.reason = 'dispatch';
    request.watchWindowMs = 5_000;
    request.pidAliveProbe = () => false;
    request.spawn = (opts) => {
      if (opts.sessionId !== 'sess-bob') return { pid: process.pid, logFile: opts.logFile };
      spawns += 1;
      mkdirSync(dirname(opts.logFile), { recursive: true });
      appendFileSync(opts.logFile, spawns === 1
        ? 'Error: Session not found: sess-bob\n'
        : 'Error: Session not found: sess-x\n' + SUCCESS_WITH_TRAP_WORDS);
      opts.onHelperSpawned?.(process.pid);
      return { pid: process.pid, logFile: opts.logFile };
    };
    await attemptWake(request);
    expect(await waitUntil(() => events('wake-retry').length === 1 && lifecycleExited())).toBe(true);
    expect(await waitUntil(() => retryTicks >= 1 && events('wake-completed-with-retries').length === 1)).toBe(true);
    // 供应商审计与完成事件都是异步落盘，等完成事件后再留一个短等待窗口。
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spawns).toBe(2);
    expect(events('wake-degraded')).toHaveLength(0);
    const leadMail = await readMailbox(root, 'default', 'lead');
    // 首轮会话不存在仍按既有行为通知 lead；成功响应不得再追加供应商归因告警。
    expect(leadMail).toHaveLength(1);
    expect(leadMail[0]!.urgent).toBe(true);
    expect(leadMail[0]!.content).toContain('wake-failed');
    expect(leadMail[0]!.content).not.toContain('wake-degraded');
  });

  it('lifecycle rate limit after the failure watcher window emits one audit without urgent', async () => {
    await seedTeam();
    await seedIdleBob();
    const message = createMessage('lead', 'bob', 'late rate limit', { deliveryClaimedAt: Date.now() });
    await appendMailbox(root, 'default', 'bob', message);
    let logFile = '';
    let wroteLog = false;
    const request = wakeRequest('', () => {});
    request.pidAliveProbe = () => {
      if (wroteLog) return false;
      wroteLog = true;
      writeFileSync(logFile, 'Error: APICallError: 429 Too Many Requests\n');
      return false;
    };
    request.watchWindowMs = 1;
    request.watchPollMs = 1;
    request.lifecyclePollMs = 50;
    request.lifecycleWindowMs = 2_000;
    request.spawn = (opts) => {
      if (opts.sessionId !== 'sess-bob') return { pid: process.pid, logFile: opts.logFile };
      logFile = opts.logFile;
      mkdirSync(dirname(opts.logFile), { recursive: true });
      opts.onHelperSpawned?.(process.pid);
      return { pid: process.pid, logFile: opts.logFile };
    };
    await attemptWake(request);
    expect(await waitUntil(() => lifecycleExited(), 3_000)).toBe(true);
    expect(events('wake-degraded')).toHaveLength(1);
    expect(events('wake-degraded')[0]).toMatchObject({ reason: 'provider-rate-limit', where: 'wake-child-exit' });
    expect(await readMailbox(root, 'default', 'lead')).toHaveLength(0);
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
