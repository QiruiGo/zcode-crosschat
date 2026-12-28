import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import * as atomic from '../core/atomic.js';
import * as lock from '../core/lock.js';
import * as registry from '../core/registry.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { engineLogFile, sessionFile, teamFile, wakeDir, wakeFile, wakeLifecycleFile } from '../core/paths.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import type { TeamMessage, TeamState } from '../core/types.js';
import { attemptWake, type WakeRequest } from '../engine/wake.js';
import type { SpawnResumeOptions, SpawnResumeResult } from '../engine/resume-cli.js';

export interface WakeEvidence {
  tickets: number;
  consumed: number;
  consumedTokens: string[];
  cancelledTokens: string[];
  ticketStates: Array<Record<string, unknown>>;
  markers: string[];
  terminations: number;
  spawns: number;
  leases: { before: Array<number | undefined>; after: Array<number | undefined> };
  lifecycle: Array<{ file: string; events: string[] }>;
  receipts: number;
}

export interface WakeFixture {
  root: string;
  stateRoot: string;
  request: (overrides?: Partial<WakeRequest>) => WakeRequest;
  requestFor: (id: string, overrides?: Partial<WakeRequest>) => WakeRequest;
  seedMessage: () => Promise<string>;
  seedMessageTo: (to: string) => Promise<string>;
  setSpawnLine: (line: string) => void;
  spawnCount: () => number;
  recordSpawnFailure: () => void;
  enableSteer: () => Promise<void>;
  steerKill: (kills: number[]) => NonNullable<WakeRequest['steer']>['kill'];
  stopTarget: (pid?: number) => void;
  writeLiveSession: (pid?: number) => void;
  mutateMessage: (id: string, change: 'withdrawn' | 'read' | 'discarded' | 'changed') => void;
  mutateMember: (change: 'removed' | 'provisionAttemptId') => void;
  addCompact: () => void;
  clock: { advance: (ms: number) => void };
  run: (request: WakeRequest) => Promise<Awaited<ReturnType<typeof attemptWake>>>;
  waitForRetry: () => Promise<void>;
  waitFor: (predicate: () => boolean | Promise<boolean>) => Promise<void>;
  evidence: () => Promise<WakeEvidence>;
  events: () => Array<Record<string, unknown>>;
  createPendingPreemption: () => Promise<{ token: string; file: string }>;
  dispose: () => void;
}

let current: WakeFixture | undefined;
const timers: NodeJS.Timeout[] = [];

beforeEach(() => {
  current = createWakeFixture();
});
afterEach(() => {
  current?.dispose();
  current = undefined;
});

export function useWakeFixture(): WakeFixture {
  if (current === undefined) throw new Error('wake fixture has not been initialized');
  return current;
}

export function createWakeFixture(): WakeFixture {
  const root = mkdtempSync(join(tmpdir(), 'xc-wake-matrix-'));
  const stateRoot = root;
  const initialNow = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now: initialNow });
  team.members.push(
    { key: 'lead', sessionId: '', role: 'worker', joinedAt: initialNow, lastSeen: initialNow },
    { key: 'b', sessionId: 'sid-b', role: 'worker', joinedAt: initialNow, lastSeen: initialNow },
  );
  mkdirSync(dirname(teamFile(root, 'default')), { recursive: true });
  writeFileSync(teamFile(root, 'default'), JSON.stringify(team));
  let now = initialNow;
  let clockMocked = false;
  const captured: SpawnResumeOptions[] = [];
  const kills: number[] = [];
  let failedSpawns = 0;
  const livePids = new Set([5252, 6262]);

  const request = (overrides: Partial<WakeRequest> = {}): WakeRequest => ({
    stateRoot, teamId: 'default', toAgentKey: 'b', toSessionId: 'sid-b', workspace: root,
    reason: 'message', receiptIds: [], ticket: 'message body', now,
    env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off', XC_WAKE_RECEIPT_RECHECK_MS: '0', XC_WAKE_RECEIPT_RECHECK_ROUNDS: '0' },
    cfg: { zcodeExe: 'host', zcodeCjs: 'host.cjs' }, spawn,
    watchWindowMs: 2_000, watchPollMs: 10, lifecycleWindowMs: 100,
    pidAliveProbe: (pid) => livePids.has(pid),
    ...overrides,
  });

  function spawn(opts: SpawnResumeOptions): SpawnResumeResult {
    captured.push(opts);
    livePids.add(5252);
    mkdirSync(dirname(opts.logFile), { recursive: true });
    writeFileSync(opts.logFile, '');
    const line = requestOverrideLine ?? 'host accepted';
    timers.push(setTimeout(() => {
      if (existsSync(opts.logFile)) appendFileSync(opts.logFile, `${line}\n`);
    }, 25));
    return { pid: captured.length === 1 ? 5253 : 6253, logFile: opts.logFile };
  }
  let requestOverrideLine: string | undefined;

  const fixture: WakeFixture = {
    root, stateRoot, request,
    requestFor: (id, overrides) => request({ receiptIds: [id], ...overrides }),
    seedMessage: async () => {
      const message = createMessage('a', 'b', 'message body', { deliveryClaimedAt: Date.now() });
      await appendMailbox(root, 'default', 'b', message);
      return message.id;
    },
    seedMessageTo: async (to) => {
      const message = createMessage('a', to, `${to} body`, { deliveryClaimedAt: Date.now() });
      await appendMailbox(root, 'default', to, message);
      return message.id;
    },
    setSpawnLine: (line) => { requestOverrideLine = line; },
    spawnCount: () => captured.length,
    recordSpawnFailure: () => { failedSpawns += 1; },
    enableSteer: async () => {
      const team = (await readTeam(root, 'default'))!;
      team.members.find((member) => member.key === 'b')!.identity = 'engine';
      await writeTeam(root, team);
      writeLiveSession();
    },
    steerKill: (terminations) => (pid) => { terminations.push(pid); return { ok: true }; },
    stopTarget: (pid = 5252) => { livePids.delete(pid); },
    writeLiveSession,
    mutateMessage,
    mutateMember,
    addCompact,
    clock: { advance: (ms) => { now += ms; if (!clockMocked) { vi.spyOn(Date, 'now').mockImplementation(() => now); clockMocked = true; } } },
    run: attemptWake,
    waitForRetry: async () => {
      await fixture.waitFor(() => captured.length >= 2 || fixture.events().some((event) => event['event'] === 'wake-retry-skipped' || event['event'] === 'wake-retry-failed' || event['event'] === 'wake-skipped'));
    },
    waitFor: async (predicate) => {
      for (let i = 0; i < 600; i += 1) {
        if (await predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out: ${JSON.stringify(fixture.events())}`);
    },
    evidence: async () => {
      const before = await readMailbox(root, 'default', 'b');
      const leaseSnapshot = before.map((entry) => entry.deliveryClaimedAt);
      const after = await readMailbox(root, 'default', 'b');
      return {
        tickets: ticketRecords(root).length,
        consumed: consumedTickets(root),
        consumedTokens: ticketRecords(root).filter((ticket) => ticket['used'] === true && ticket['cancelledAt'] === undefined).map((ticket) => String(ticket['token'])),
        cancelledTokens: ticketRecords(root).filter((ticket) => ticket['cancelledAt'] !== undefined).map((ticket) => String(ticket['token'])),
        ticketStates: ticketRecords(root),
        markers: existsSync(wakeDir(root)) ? readdirSync(wakeDir(root)).filter((name) => name.endsWith('.steer-preempting.json')) : [],
        terminations: Math.max(kills.length, events().filter((event) => event['event'] === 'steer-stopped').length),
        spawns: captured.length + failedSpawns,
        leases: { before: leaseSnapshot, after: after.map((entry) => entry.deliveryClaimedAt) },
        lifecycle: existsSync(wakeDir(root)) ? readdirSync(wakeDir(root)).filter((name) => name.endsWith('.json')).map((name) => ({
          file: name,
          events: lifecycleEvents(name.endsWith('.steer-preempting.json') ? undefined : wakeLifecycleFile(root, 'b', JSON.parse(readFileSync(wakeFile(root, name.slice(0, -5)), 'utf8')).ts)),
        })).filter((entry) => entry.events.length > 0) : [],
        receipts: after.filter((entry) => entry.deliveredAt !== undefined).length,
      };
    },
    events,
    createPendingPreemption: async () => {
      const created = await registry.createWakeNonce(root, {
        teamId: 'default', agentKey: 'b', sid: 'sid-b', now, voiceOwner: 'sid-b', issuedToSid: 'sid-b', name: 'b',
        steerPreemptionExpiresAt: now + 120_000, steerPreemptionStage: 'prepared',
      });
      const file = wakeFile(root, `${created.token}.steer-preempting`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ teamId: 'default', to: 'b', sid: 'sid-b', expiresAt: now + 120_000 }));
      return { token: created.token, file };
    },
    dispose: () => {
      for (const timer of timers.splice(0)) clearTimeout(timer);
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    },
  };
  // The recorder intentionally snapshots before an operation; tests can pass a prepared
  // state through the same helpers without duplicating mailbox and lifecycle readers.
  fixture.evidence = async () => {
    const after = await readMailbox(root, 'default', 'b');
    return {
      tickets: ticketRecords(root).length,
      consumed: consumedTickets(root),
      consumedTokens: ticketRecords(root).filter((ticket) => ticket['used'] === true && ticket['cancelledAt'] === undefined).map((ticket) => String(ticket['token'])),
      cancelledTokens: ticketRecords(root).filter((ticket) => ticket['cancelledAt'] !== undefined).map((ticket) => String(ticket['token'])),
      ticketStates: ticketRecords(root),
      markers: existsSync(wakeDir(root)) ? readdirSync(wakeDir(root)).filter((name) => name.endsWith('.steer-preempting.json')) : [],
      terminations: Math.max(kills.length, events().filter((event) => event['event'] === 'steer-stopped').length),
      spawns: captured.length + failedSpawns,
      leases: { before: beforeLeases, after: after.map((entry) => entry.deliveryClaimedAt) },
      lifecycle: existsSync(wakeDir(root)) ? readdirSync(wakeDir(root)).filter((name) => name.endsWith('.json') && !name.endsWith('.steer-preempting.json')).flatMap((name) => {
        try {
          const stored = JSON.parse(readFileSync(wakeFile(root, name.slice(0, -5)), 'utf8')) as { ts?: unknown } | null;
          if (stored === null || typeof stored.ts !== 'number') return [];
          return [{ file: name, events: lifecycleEvents(wakeLifecycleFile(root, 'b', stored.ts)) }];
        } catch { return []; }
      }).filter((entry) => entry.events.length > 0) : [],
      receipts: after.filter((entry) => entry.deliveredAt !== undefined).length,
    };
  };
  let beforeLeases: Array<number | undefined> = [];
  const originalRun = fixture.run;
  fixture.run = async (wakeRequest) => {
    beforeLeases = (await readMailbox(root, 'default', 'b')).map((entry) => entry.deliveryClaimedAt);
    return originalRun(wakeRequest);
  };
  return fixture;
}

function writeLiveSession(pid = 5252): void {
  // The active fixture is installed before a scenario calls this helper.
  const root = useWakeFixture().root;
  const file = sessionFile(root, 'sid-b');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    sessionId: 'sid-b', cwd: root, startedAt: Date.now() - 1_000, lastSeen: Date.now(),
    boundName: 'b', liveness: 'running', livenessTs: Date.now(), pid,
  }));
}

function mutateMessage(id: string, change: 'withdrawn' | 'read' | 'discarded' | 'changed'): void {
  const fixture = useWakeFixture();
  const file = join(fixture.root, 'teams', 'default', 'inbox', 'b.jsonl');
  const lines = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
  writeFileSync(file, lines.map((line) => {
    const message = JSON.parse(line) as TeamMessage;
    if (message.id !== id) return line;
    return JSON.stringify(change === 'read' ? { ...message, readAt: Date.now() }
      : change === 'changed' ? { ...message, content: 'replacement body' }
        : { ...message, discardedAt: Date.now(), discardReason: change === 'withdrawn' ? 'withdrawn' : 'other' });
  }).join('\n') + '\n');
}

function mutateMember(change: 'removed' | 'provisionAttemptId'): void {
  const team = JSON.parse(readFileSync(teamFile(useWakeFixture().root, 'default'), 'utf8')) as TeamState;
  const member = team.members.find((entry) => entry.key === 'b')!;
  if (change === 'removed') member.state = 'removed';
  else member.provisionAttemptId = 'next-supply';
  writeFileSync(teamFile(useWakeFixture().root, 'default'), JSON.stringify(team));
}

function addCompact(): void {
  const team = JSON.parse(readFileSync(teamFile(useWakeFixture().root, 'default'), 'utf8')) as TeamState;
  team.members.find((entry) => entry.key === 'b')!.compactInProgressAt = Date.now();
  writeFileSync(teamFile(useWakeFixture().root, 'default'), JSON.stringify(team));
}

function ticketRecords(root: string): Array<Record<string, unknown>> {
  if (!existsSync(wakeDir(root))) return [];
  return readdirSync(wakeDir(root)).filter((name) => name.endsWith('.json') && !name.endsWith('.steer-preempting.json')).flatMap((name) => {
    try {
      const value = JSON.parse(readFileSync(wakeFile(root, name.slice(0, -5)), 'utf8')) as unknown;
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? [{ ...value as Record<string, unknown>, token: name.slice(0, -5) }] : [];
    } catch { return []; }
  });
}

function consumedTickets(root: string): number {
  return ticketRecords(root).filter((ticket) => ticket['used'] === true && ticket['cancelledAt'] === undefined).length;
}

function lifecycleEvents(file: string | undefined): string[] {
  if (file === undefined || !existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => String((JSON.parse(line) as Record<string, unknown>)['event']));
}

function events(): Array<Record<string, unknown>> {
  const file = engineLogFile(useWakeFixture().root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export async function holdFirstMarkerWrite(): Promise<{ entered: Promise<void>; release: () => void; token: () => string }> {
  let entered!: () => void;
  let release!: () => void;
  let token = '';
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const realWrite = (await vi.importActual<typeof atomic>('../core/atomic.js')).writeFileAtomic;
  vi.spyOn(atomic, 'writeFileAtomic').mockImplementation(async (...args) => {
    await realWrite(...args);
    if (String(args[0]).endsWith('.steer-preempting.json')) {
      token = String(args[0]).slice(0, -'.steer-preempting.json'.length).split(/[\\/]/).pop()!;
      entered();
      await held;
    }
  });
  return { entered: enteredPromise, release, token: () => token };
}

export function lockTimeout(kind: 'registry' | 'team'): void {
  if (kind === 'registry') vi.spyOn(lock, 'withRegistryThenTeamLocks').mockRejectedValueOnce(new lock.LockBusyError('registry'));
  else vi.spyOn(lock, 'withTeamLock').mockRejectedValueOnce(new lock.LockBusyError('team'));
}
