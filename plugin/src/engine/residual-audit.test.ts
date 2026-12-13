/** v0.10.8-05: residual audit predicates, watchdog integration and deduplication. */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { logEngineEvent } from '../core/log.js';
import { engineLogFile, wakeLifecycleFile, wakeLogFile } from '../core/paths.js';
import { listRunningSessionRecords, readSession, writeSession } from '../core/registry.js';
import type { ProcRow } from '../core/capacity.js';
import type { SessionRecord } from '../core/types.js';
import * as registryModule from '../core/registry.js';
import { readWatchdogState } from './watchdog-state.js';
import {
  LINGERING_AFTER_MS,
  TURN_UNCLOSED_MINUTES_DEFAULT,
  turnUnclosedCandidate,
  turnUnclosedMinutesFromEnv,
  wakeChildLingeringCandidate,
  runResidualAuditSweep,
} from './residual-audit.js';

const MINUTE = 60_000;
const dirs: string[] = [];
let root: string;
let now: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xc-residual-audit-'));
  dirs.push(root);
  mkdirSync(join(root, 'logs'), { recursive: true });
  now = Date.now();
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function rows(pid: number): ProcRow[] {
  return [
    { pid, ppid: 1, name: 'ZCode.exe', commandLine: 'zcode --resume sess-b', wsBytes: 100 * 1024 * 1024 },
    { pid: pid + 1, ppid: pid, name: 'tool.exe', commandLine: 'tool', wsBytes: 28 * 1024 * 1024 },
  ];
}

function events(name: string): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event['event'] === name);
}

function seedLingering(pid: number, completedAt = now - 3 * MINUTE, lifecycleMtime = now - 10 * MINUTE): void {
  const startedAt = now - 10 * MINUTE;
  const lifecycle = wakeLifecycleFile(root, 'bob', startedAt);
  writeFileSync(lifecycle, [
    JSON.stringify({ ts: startedAt, event: 'wake-child-start', to: 'bob', sid: 'sess-bob', scene: 'dispatch' }),
    JSON.stringify({ ts: startedAt + 100, event: 'wake-child-start-confirmed', pid }),
  ].join('\n') + '\n');
  utimesSync(lifecycle, new Date(lifecycleMtime), new Date(lifecycleMtime));
  const log = wakeLogFile(root, 'bob', startedAt);
  writeFileSync(log, JSON.stringify({ sessionId: 'sess-bob', projection: { status: 'idle' } }) + '\n');
  utimesSync(log, new Date(completedAt), new Date(completedAt));
}

function seedTurn(sessionId: string, turnTs: number, overrides: Partial<SessionRecord> = {}): Promise<void> {
  return writeSession(root, {
    sessionId, cwd: '/workspace', startedAt: turnTs, lastSeen: now, pid: process.pid,
    liveness: 'running', livenessTs: now, lastTurnTs: turnTs, lastEventTs: now,
    ...overrides,
  });
}

describe('v0.10.8-05 pure predicates', () => {
  it('parses XC_TURN_UNCLOSED_MINUTES with default 30 and zero off', () => {
    expect(TURN_UNCLOSED_MINUTES_DEFAULT).toBe(30);
    expect(turnUnclosedMinutesFromEnv({})).toBe(30);
    expect(turnUnclosedMinutesFromEnv({ XC_TURN_UNCLOSED_MINUTES: '0' })).toBe(0);
    expect(turnUnclosedMinutesFromEnv({ XC_TURN_UNCLOSED_MINUTES: '45' })).toBe(45);
    expect(turnUnclosedMinutesFromEnv({ XC_TURN_UNCLOSED_MINUTES: '-1' })).toBe(30);
  });

  it('lingering requires completion, live pid and strictly more than two minutes since completion', () => {
    const base = { completionSeen: true, pidAlive: true, sinceCompletionMs: LINGERING_AFTER_MS + 1, processAgeMs: 10 * MINUTE };
    expect(wakeChildLingeringCandidate(base)).toBe(true);
    expect(wakeChildLingeringCandidate({ ...base, sinceCompletionMs: LINGERING_AFTER_MS })).toBe(false);
    expect(wakeChildLingeringCandidate({ ...base, completionSeen: false })).toBe(false);
    expect(wakeChildLingeringCandidate({ ...base, pidAlive: false })).toBe(false);
  });

  it('turn-unclosed uses lastTurnTs, requires running and live pid, and honors the strict threshold', () => {
    const old = now - 31 * MINUTE;
    const record: SessionRecord = {
      sessionId: 'sess-bob', cwd: '/workspace', startedAt: old, lastSeen: now, pid: process.pid,
      liveness: 'running', livenessTs: now, lastTurnTs: old,
    };
    expect(turnUnclosedCandidate(record, now, 30, true)).toBe(true);
    expect(turnUnclosedCandidate({ ...record, lastTurnTs: now - 30 * MINUTE }, now, 30, true)).toBe(false);
    expect(turnUnclosedCandidate({ ...record, liveness: 'idle' }, now, 30, true)).toBe(false);
    expect(turnUnclosedCandidate({ ...record, pid: undefined }, now, 30, true)).toBe(false);
    expect(turnUnclosedCandidate(record, now, 30, false)).toBe(false);
    expect(turnUnclosedCandidate({ ...record, lastTurnTs: now }, now, 30, true)).toBe(false);
  });
});

describe('v0.10.8-05 residual audit sweep', () => {
  it('completed wake child still alive: one audit with treeMb, no kill and no repeat', async () => {
    seedLingering(process.pid);
    const deps = { sampleTree: async () => rows(process.pid), pidAlive: () => true };
    expect(await runResidualAuditSweep(root, {}, now, deps)).toEqual({ lingering: 1, turnUnclosed: 0 });
    expect(await runResidualAuditSweep(root, {}, now + 1, deps)).toEqual({ lingering: 0, turnUnclosed: 0 });
    const audit = events('wake-child-lingering');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ pid: process.pid, treeMb: 128, to: 'bob', sid: 'sess-bob' });
    expect(process.kill(process.pid, 0)).toBe(true);
    expect((await readWatchdogState(root)).lingering).toBeDefined();
  });

  it('real lingering child process is audited but not killed', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    try {
      seedLingering(child.pid!);
      const result = await runResidualAuditSweep(root, {}, now + 3 * MINUTE, {
        sampleTree: async () => rows(child.pid!), pidAlive: (pid) => pid === child.pid,
      });
      expect(result.lingering).toBe(1);
      expect(events('wake-child-lingering')[0]).toMatchObject({ pid: child.pid, treeMb: 128 });
      expect(child.exitCode).toBeNull();
    } finally {
      if (child.exitCode === null) {
        child.kill();
        await new Promise<void>((resolve) => child.once('close', () => resolve()));
      }
    }
  });

  it('negative: exited child and child inside the two-minute completion window produce no audit', async () => {
    seedLingering(process.pid, now - MINUTE);
    expect((await runResidualAuditSweep(root, {}, now, { sampleTree: async () => rows(process.pid), pidAlive: () => true })).lingering).toBe(0);
    const lifecycle = wakeLifecycleFile(root, 'bob', now - 10 * MINUTE);
    appendFileSync(lifecycle, JSON.stringify({ ts: now, event: 'wake-child-exit', pid: process.pid }) + '\n');
    expect((await runResidualAuditSweep(root, {}, now, { sampleTree: async () => rows(process.pid), pidAlive: () => true })).lingering).toBe(0);
    expect(events('wake-child-lingering')).toHaveLength(0);
  });

  it('long running turn: one audit per turn, new turn may audit once, env zero disables', async () => {
    const old = now - 31 * MINUTE;
    await seedTurn('sess-bob', old);
    expect((await readSession(root, 'sess-bob'))?.liveness).toBe('running');
    expect(await listRunningSessionRecords(root)).toHaveLength(1);
    const deps = { sampleTree: async () => rows(process.pid), pidAlive: () => true };
    expect(await runResidualAuditSweep(root, {}, now, deps)).toEqual({ lingering: 0, turnUnclosed: 1 });
    expect(await runResidualAuditSweep(root, {}, now + 1, deps)).toEqual({ lingering: 0, turnUnclosed: 0 });
    expect(events('turn-unclosed')).toHaveLength(1);
    expect(events('turn-unclosed')[0]).toMatchObject({ sid: 'sess-bob', treeMb: 128 });

    await seedTurn('sess-bob', now - MINUTE);
    expect(await runResidualAuditSweep(root, {}, now, deps)).toEqual({ lingering: 0, turnUnclosed: 0 });
    await seedTurn('sess-bob', old - MINUTE);
    expect(await runResidualAuditSweep(root, {}, now, deps)).toEqual({ lingering: 0, turnUnclosed: 1 });
    expect(events('turn-unclosed')).toHaveLength(2);

    await seedTurn('sess-carol', old);
    expect(await runResidualAuditSweep(root, { XC_TURN_UNCLOSED_MINUTES: '0' }, now, deps)).toEqual({ lingering: 0, turnUnclosed: 0 });
    expect(events('turn-unclosed')).toHaveLength(2);
    expect((await readSession(root, 'sess-carol'))?.liveness).toBe('running');
  });

  it('lifecycle mtime prefilter skips fresh files and reads the old negative control', async () => {
    seedLingering(process.pid, now - 3 * MINUTE, now);
    const deps = { sampleTree: async () => rows(process.pid), pidAlive: () => true };
    expect(await runResidualAuditSweep(root, {}, now, deps)).toEqual({ lingering: 0, turnUnclosed: 0 });
    expect(events('wake-child-lingering')).toHaveLength(0);
    seedLingering(process.pid, now - 3 * MINUTE, now - 10 * MINUTE);
    expect(await runResidualAuditSweep(root, {}, now, deps)).toEqual({ lingering: 1, turnUnclosed: 0 });
    expect(events('wake-child-lingering')).toHaveLength(1);
  });

  it('watchdog invokes residual auditing only on its five-minute tick', async () => {
    await seedTurn('sess-bob', now - 31 * MINUTE);
    let calls = 0;
    const { sweepMembersOnce } = await import('./watchdog.js');
    const deps = {
      stateRoot: root, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers') },
      residualAudit: { sampleTree: async () => rows(process.pid), pidAlive: () => true },
      onResidualAudit: () => { calls += 1; },
    };
    expect(await sweepMembersOnce(deps, now)).toMatchObject({ team: false, scannedMembers: 0 });
    expect(await sweepMembersOnce(deps, now + 60_000)).toMatchObject({ team: false, scannedMembers: 0 });
    expect(calls).toBe(1);
    expect(events('turn-unclosed')).toHaveLength(1);
    expect(await sweepMembersOnce(deps, now + 5 * MINUTE)).toMatchObject({ team: false, scannedMembers: 0 });
    expect(calls).toBe(2);
    expect(events('turn-unclosed')).toHaveLength(1);
  });

  it('audit-only sweep writes no mailbox and does not wake', async () => {
    seedLingering(process.pid);
    await logEngineEvent(root, { event: 'test-before' });
    await runResidualAuditSweep(root, {}, now, { sampleTree: async () => rows(process.pid), pidAlive: () => true });
    expect(existsSync(join(root, 'teams'))).toBe(false);
    expect(events('wake-spawn-ok')).toHaveLength(0);
    expect(events('wake-child')).toHaveLength(0);
  });

  it('large running registry is read concurrently instead of serially blocking the tick', async () => {
    await Promise.all(Array.from({ length: 200 }, (_, index) => seedTurn(`sess-scale-${index}`, now)));
    const originalRead = registryModule.readSession;
    let active = 0;
    let maxActive = 0;
    const readSpy = vi.spyOn(registryModule, 'readSession').mockImplementation(async (...args) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try { return await originalRead(...args); } finally { active -= 1; }
    });
    try {
      expect(await runResidualAuditSweep(root, { XC_TURN_UNCLOSED_MINUTES: '30' }, now, { sampleTree: async () => null, pidAlive: () => true }))
        .toEqual({ lingering: 0, turnUnclosed: 0 });
      expect(maxActive).toBeGreaterThan(1);
    } finally { readSpy.mockRestore(); }
  });

  it('dedupe ledger not persisted suppresses the event and reports exactly once after recovery', async () => {
    await seedTurn('sess-bob', now - 31 * MINUTE);
    const deps = { sampleTree: async () => rows(process.pid), pidAlive: () => true };
    // 真实磁盘故障：普通文件占位 capacity 目录名，writeWatchdogState 内部 mkdir 失败
    // 被吞（best-effort 永不抛）——这正是 F6 的生产形态，不经任何模块 mock。
    writeFileSync(join(root, 'capacity'), 'blocked by regular file', 'utf8');
    expect(await runResidualAuditSweep(root, {}, now, deps)).toEqual({ lingering: 0, turnUnclosed: 0 });
    expect(events('turn-unclosed')).toHaveLength(0);
    // 第二轮仍处故障：不重复报告（旧实现每轮都会落一条事件）。
    expect(await runResidualAuditSweep(root, {}, now + 1, deps)).toEqual({ lingering: 0, turnUnclosed: 0 });
    expect(events('turn-unclosed')).toHaveLength(0);
    unlinkSync(join(root, 'capacity'));
    expect(await runResidualAuditSweep(root, {}, now + 2, deps)).toEqual({ lingering: 0, turnUnclosed: 1 });
    expect(await runResidualAuditSweep(root, {}, now + 3, deps)).toEqual({ lingering: 0, turnUnclosed: 0 });
    expect(events('turn-unclosed')).toHaveLength(1);
    expect(Object.keys((await readWatchdogState(root)).turns!)).toHaveLength(1);
  });

  it('fresh multi-megabyte wake log is not read as completion evidence', async () => {
    seedLingering(process.pid, now - 3 * MINUTE, now - 10 * MINUTE);
    const log = wakeLogFile(root, 'bob', now - 10 * MINUTE);
    writeFileSync(log, `${'x'.repeat(4 * 1024 * 1024)}\n`);
    utimesSync(log, new Date(now), new Date(now));
    expect(await runResidualAuditSweep(root, {}, now, { sampleTree: async () => rows(process.pid), pidAlive: () => true }))
      .toEqual({ lingering: 0, turnUnclosed: 0 });
    expect(events('wake-child-lingering')).toHaveLength(0);
  });

  it('multi-megabyte wake log with completion evidence before the tail window still records lingering', async () => {
    // 完成行在文件头部，其后被 >256KB 的后续输出顶出尾窗；mtime 与进程年龄均超阈值。
    seedLingering(process.pid, now - 3 * MINUTE, now - 10 * MINUTE);
    const log = wakeLogFile(root, 'bob', now - 10 * MINUTE);
    const completionLine = JSON.stringify({ sessionId: 'sess-bob', projection: { status: 'idle' } });
    writeFileSync(log, `${completionLine}\n${'x'.repeat(4 * 1024 * 1024)}\n`);
    utimesSync(log, new Date(now - 3 * MINUTE), new Date(now - 3 * MINUTE));
    expect(await runResidualAuditSweep(root, {}, now, { sampleTree: async () => rows(process.pid), pidAlive: () => true }))
      .toEqual({ lingering: 1, turnUnclosed: 0 });
    expect(events('wake-child-lingering')).toHaveLength(1);
    expect(events('wake-child-lingering')[0]).toMatchObject({ pid: process.pid, to: 'bob', sid: 'sess-bob' });
  });

  it('state shape remains backward compatible when residual fields are absent', async () => {
    mkdirSync(join(root, 'capacity'), { recursive: true });
    writeFileSync(join(root, 'capacity', 'watchdog-state.json'), JSON.stringify({ version: 1, members: {}, limbo: {}, nonces: {} }));
    const loaded = await readWatchdogState(root);
    expect(loaded.lingering).toBeUndefined();
    expect(loaded.turns).toBeUndefined();
    expect(loaded.members).toEqual({});
  });
});
