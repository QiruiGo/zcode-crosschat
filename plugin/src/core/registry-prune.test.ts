/** v0.10.8-06: confirmed-dead session/witness pruning, with negative controls. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { connectToolClient, callTool, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from '../mcp/identity.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireFileLock } from './lock.js';
import { registryLockNames, namesFile, sessionFile, witnessFile } from './paths.js';
import { bindName, readSession, readSessionWitness, writeSession, writeSessionWitness } from './registry.js';
import { newTeamState, readTeam, writeTeam } from './teamstate.js';
import type { SessionRecord, Task } from './types.js';
import {
  DEAD_RETENTION_DAYS_DEFAULT,
  PRUNE_LIMIT_DEFAULT,
  deadRetentionDaysFromEnv,
  orphanWitnessPruneCandidate,
  previewDeadSessionRecords,
  pruneDeadSessionRecords,
  sessionPruneCandidate,
} from './registry-prune.js';

const DAY = 86_400_000;
const NOW = Date.now();
const OLD = NOW - 8 * DAY;
const GHOST_PID = 0x7fffffe0;
const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));
const dirs: string[] = [];
let root: string;
const originalRetention = process.env['XC_DEAD_RETENTION_DAYS'];
const originalSessionId = process.env['CLAUDE_SESSION_ID'];

beforeEach(() => {
  process.env['XC_DEAD_RETENTION_DAYS'] = '7';
  process.env['CLAUDE_SESSION_ID'] = 'sess-test-host';
  root = mkdtempSync(join(tmpdir(), 'xc-registry-prune-'));
  dirs.push(root);
  mkdirSync(join(root, 'registry', 'sessions'), { recursive: true });
  mkdirSync(join(root, 'registry', 'witness'), { recursive: true });
});

afterEach(() => {
  if (originalRetention === undefined) delete process.env['XC_DEAD_RETENTION_DAYS'];
  else process.env['XC_DEAD_RETENTION_DAYS'] = originalRetention;
  if (originalSessionId === undefined) delete process.env['CLAUDE_SESSION_ID'];
  else process.env['CLAUDE_SESSION_ID'] = originalSessionId;
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function record(sessionId: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId, cwd: '/workspace', startedAt: OLD, lastSeen: OLD,
    liveness: 'running', livenessTs: OLD, lastEventTs: OLD, pid: GHOST_PID,
    ...overrides,
  };
}

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'sess-target', record: record('sess-target'), fileMtimeMs: OLD,
    rosterSessionIds: new Set<string>(), nameBound: false, openTaskAssignees: new Set<string>(),
    currentSessionId: 'sess-current', pidAlive: false, now: NOW, retentionDays: 7,
    ...overrides,
  };
}

async function seed(sessionId: string, overrides: Partial<SessionRecord> = {}, withWitness = true): Promise<void> {
  await writeSession(root, record(sessionId, overrides));
  const file = sessionFile(root, sessionId);
  utimesSync(file, new Date(OLD), new Date(OLD));
  if (withWitness) {
    await writeSessionWitness(root, sessionId, 'idle', OLD);
    utimesSync(witnessFile(root, sessionId), new Date(OLD), new Date(OLD));
  }
}

function task(assignee: string, status: Task['status']): Task {
  return {
    id: `t-${status}`, title: 't', prompt: 'p', dependsOn: [], status, assignee,
    attempt: status === 'pending' ? 0 : 1, attemptId: status === 'pending' ? null : 'a',
    createdBy: 'lead', createdAt: OLD, updatedAt: OLD, result: null, error: null,
    evidence: [], history: [],
  };
}

async function seedTeam(members: Array<{ key: string; sessionId: string }>, tasks: Task[] = []): Promise<void> {
  const team = newTeamState({
    teamId: 'default', founderKey: members[0]!.key, now: OLD,
    founder: { ...members[0]!, role: 'worker', joinedAt: OLD, lastSeen: OLD },
  });
  team.members.push(...members.slice(1).map((m) => ({ ...m, role: 'worker' as const, joinedAt: OLD, lastSeen: OLD })));
  team.tasks = tasks;
  await writeTeam(root, team);
}

function events(): Array<Record<string, unknown>> {
  const file = join(root, 'logs', 'engine.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitUntil timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('v0.10.8-06 pure five-criterion predicate', () => {
  it('positive: stale running self-report, dead pid, no references', () => {
    expect(sessionPruneCandidate(candidate())).toBe(true);
  });

  it('negative 1: roster reference is the only blocker', () => {
    expect(sessionPruneCandidate(candidate({ rosterSessionIds: new Set(['sess-target']) }))).toBe(false);
  });

  it('negative 2a: live pid is the only blocker', () => {
    expect(sessionPruneCandidate(candidate({ pidAlive: true }))).toBe(false);
  });

  it.each(['lastEventTs', 'lastSeen', 'livenessTs'] as const)('negative 2b: fresh %s is the only blocker', (field) => {
    expect(sessionPruneCandidate(candidate({ record: record('sess-target', { [field]: NOW - 1_000 }) }))).toBe(false);
  });

  it('negative 2c: fresh file mtime is the only blocker', () => {
    expect(sessionPruneCandidate(candidate({ fileMtimeMs: NOW - 1_000 }))).toBe(false);
  });

  it('negative 2d: exactly retention old is retained; one ms older is eligible', () => {
    expect(sessionPruneCandidate(candidate({ record: record('sess-target', { lastEventTs: NOW - 7 * DAY }) }))).toBe(false);
    expect(sessionPruneCandidate(candidate({ record: record('sess-target', { lastEventTs: NOW - 7 * DAY - 1 }) }))).toBe(true);
  });

  it('negative 2e: no activity source and no file mtime fails closed', () => {
    expect(sessionPruneCandidate(candidate({
      record: record('sess-target', { lastEventTs: undefined, lastSeen: undefined, livenessTs: undefined }),
      fileMtimeMs: undefined,
    }))).toBe(false);
  });

  it('negative 3: names binding is the only blocker', () => {
    expect(sessionPruneCandidate(candidate({ nameBound: true }))).toBe(false);
  });

  it.each(['pending', 'claimed', 'in_progress', 'blocked'] as const)('negative 4: open task is the only blocker', () => {
    expect(sessionPruneCandidate(candidate({ openTaskAssignees: new Set(['sess-target']) }))).toBe(false);
  });

  it('negative 5: current process session is the only blocker', () => {
    expect(sessionPruneCandidate(candidate({ currentSessionId: 'sess-target' }))).toBe(false);
  });

  it('orphan witness: stale and unreferenced is eligible; fresh or referenced is not', () => {
    const input = {
      sessionId: 'sess-orphan', witness: { sessionId: 'sess-orphan', kind: 'idle' as const, ts: OLD },
      fileMtimeMs: OLD, rosterSessionIds: new Set<string>(), nameBound: false,
      openTaskAssignees: new Set<string>(), currentSessionId: 'sess-current', now: NOW, retentionDays: 7,
    };
    expect(orphanWitnessPruneCandidate(input)).toBe(true);
    expect(orphanWitnessPruneCandidate({ ...input, witness: { ...input.witness, ts: NOW } })).toBe(false);
    expect(orphanWitnessPruneCandidate({ ...input, rosterSessionIds: new Set(['sess-orphan']) })).toBe(false);
    expect(orphanWitnessPruneCandidate({ ...input, nameBound: true })).toBe(false);
    expect(orphanWitnessPruneCandidate({ ...input, currentSessionId: 'sess-orphan' })).toBe(false);
  });
});

describe('v0.10.8-06 locked prune and watchdog integration', () => {
  it('deletes session and witness once and emits count-only audit', async () => {
    await seed('sess-dead');
    const first = await pruneDeadSessionRecords(root, { now: NOW });
    expect(first).toEqual({ sessions: 1, witnesses: 1, failures: [], retentionDays: 7 });
    expect(await readSession(root, 'sess-dead')).toBeUndefined();
    expect(await readSessionWitness(root, 'sess-dead')).toBeUndefined();
    expect(await pruneDeadSessionRecords(root, { now: NOW })).toEqual({ sessions: 0, witnesses: 0, failures: [], retentionDays: 7 });
    const rows = events().filter((event) => event['event'] === 'registry-prune');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessions: 1, witnesses: 1, retentionDays: 7 });
    expect(Object.keys(rows[0]!)).not.toContain('sessionId');
  });

  it('keeps roster, names, current, live-pid and open-task sessions', async () => {
    await seed('sess-roster');
    await seed('sess-named');
    await seed('sess-current');
    await seed('sess-live', { pid: process.pid });
    await seed('sess-task', { boundName: 'worker' });
    await seedTeam([
      { key: 'lead', sessionId: 'sess-roster' },
      { key: 'worker', sessionId: 'sess-other' },
    ], [task('worker', 'blocked')]);
    await bindName(root, 'named', { sessionId: 'sess-named', role: 'worker', registeredAt: OLD });
    const result = await pruneDeadSessionRecords(root, { now: NOW, currentSessionId: 'sess-current' });
    expect(result).toEqual({ sessions: 0, witnesses: 0, failures: [], retentionDays: 7 });
    for (const sid of ['sess-roster', 'sess-named', 'sess-current', 'sess-live', 'sess-task']) {
      expect(await readSession(root, sid), sid).toBeDefined();
      expect(await readSessionWitness(root, sid), sid).toBeDefined();
    }
  });

  it.each(['pending', 'claimed', 'in_progress', 'blocked'] as const)('open %s assignment resolved through boundName prevents pruning', async (status) => {
    await seed('sess-task', { boundName: 'worker' });
    await seedTeam([{ key: 'lead', sessionId: 'sess-lead' }], [task('worker', status)]);
    expect(await pruneDeadSessionRecords(root, { now: NOW })).toEqual({ sessions: 0, witnesses: 0, failures: [], retentionDays: 7 });
    expect(await readSession(root, 'sess-task')).toBeDefined();
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('terminal %s assignment does not prevent pruning', async (status) => {
    await seed('sess-task', { boundName: 'worker' });
    await seedTeam([{ key: 'lead', sessionId: 'sess-lead' }], [task('worker', status)]);
    expect(await pruneDeadSessionRecords(root, { now: NOW })).toEqual({ sessions: 1, witnesses: 1, failures: [], retentionDays: 7 });
  });

  it('removes only stale orphan witnesses and keeps corrupt session files fail-closed', async () => {
    await writeSessionWitness(root, 'sess-orphan', 'idle', OLD);
    utimesSync(witnessFile(root, 'sess-orphan'), new Date(OLD), new Date(OLD));
    await writeSessionWitness(root, 'sess-fresh-orphan', 'idle', NOW);
    writeFileSync(sessionFile(root, 'sess-corrupt'), '{broken');
    await writeSessionWitness(root, 'sess-corrupt', 'idle', OLD);
    const result = await pruneDeadSessionRecords(root, { now: NOW });
    expect(result).toEqual({ sessions: 0, witnesses: 1, failures: [], retentionDays: 7 });
    expect(await readSessionWitness(root, 'sess-orphan')).toBeUndefined();
    expect(await readSessionWitness(root, 'sess-fresh-orphan')).toBeDefined();
    expect(await readSessionWitness(root, 'sess-corrupt')).toBeDefined();
    expect(existsSync(sessionFile(root, 'sess-corrupt'))).toBe(true);
  });

  it('queue-window race: activity refreshed while waiting for registry lock prevents deletion', async () => {
    await seed('sess-race');
    const lock = await acquireFileLock(root, registryLockNames(root).file);
    let settled = false;
    const pending = pruneDeadSessionRecords(root, { now: NOW, waitMs: 5_000 })
      .finally(() => { settled = true; });
    try {
      await waitUntil(() => !settled);
      expect(settled).toBe(false);
      await writeSession(root, record('sess-race', { lastEventTs: NOW, lastSeen: NOW, livenessTs: NOW }));
    } finally {
      await lock.release();
    }
    expect(await pending).toEqual({ sessions: 0, witnesses: 0, failures: [], retentionDays: 7 });
    expect(await readSession(root, 'sess-race')).toBeDefined();
  });

  it.each(['roster', 'name', 'task', 'names-corrupt', 'team-corrupt'] as const)('queue-window race revalidates %s before deleting', async (change) => {
    await seed('sess-lock-race', { boundName: 'worker' });
    await seedTeam([{ key: 'lead', sessionId: 'sess-lead' }]);
    const lock = await acquireFileLock(root, registryLockNames(root).file);
    let settled = false;
    const pending = pruneDeadSessionRecords(root, { now: NOW, waitMs: 5_000 }).finally(() => { settled = true; });
    try {
      await waitUntil(() => !settled);
      if (change === 'roster') {
        const team = (await import('./teamstate.js')).newTeamState({ teamId: 'default', founderKey: 'lead', now: NOW });
        team.members.push({ key: 'worker', sessionId: 'sess-lock-race', role: 'worker', joinedAt: NOW, lastSeen: NOW });
        await writeTeam(root, team);
      } else if (change === 'name') {
        await bindName(root, 'worker', { sessionId: 'sess-lock-race', role: 'worker', registeredAt: NOW });
      } else if (change === 'task') {
        const team = (await readTeam(root, 'default'))!;
        team.tasks.push(task('worker', 'pending'));
        await writeTeam(root, team);
      } else if (change === 'names-corrupt') {
        mkdirSync(join(root, 'registry'), { recursive: true });
        writeFileSync(namesFile(root), '{broken');
      } else {
        writeFileSync(join(root, 'teams', 'default', 'team.json'), '{broken');
      }
    } finally {
      await lock.release();
    }
    expect(await pending).toEqual({ sessions: 0, witnesses: 0, failures: [], retentionDays: 7 });
    expect(await readSession(root, 'sess-lock-race')).toBeDefined();
  });

  it('dispatch cannot insert a task while registry prune holds the shared lock', async () => {
    await seed('sess-prune-dispatch');
    await seedTeam([
      { key: 'lead', sessionId: 'sess-lead' },
      { key: 'worker', sessionId: 'sess-prune-dispatch' },
    ]);
    const lock = await acquireFileLock(root, registryLockNames(root).file);
    const connection = await connectToolClient({ stateRoot: root, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false' } });
    identityStore.bind('__stdio__', { sessionKey: 'xc:default:lead', teamId: 'default', name: 'lead', agentKey: 'lead', sessionId: 'sess-lead', role: 'peer', boundAt: Date.now() });
    let settled = false;
    const dispatch = callTool(connection.client, 'xc_dispatch', { to: 'worker', title: 'locked', prompt: 'must wait' })
      .finally(() => { settled = true; });
    let result: Awaited<ReturnType<typeof callTool>> | undefined;
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      expect((await readTeam(root, 'default'))!.tasks).toHaveLength(0);
    } finally {
      await lock.release();
      result = await dispatch;
      await connection.close();
      identityStore.unbind('__stdio__');
    }
    expect(result.isError).toBeFalsy();
    expect((await readTeam(root, 'default'))!.tasks).toHaveLength(1);
    expect(toolPayload(result)['taskId']).toBeDefined();
    // 清理复验看到新未结任务，必须保留已关联会话。
    expect(await pruneDeadSessionRecords(root, { now: NOW })).toEqual({ sessions: 0, witnesses: 0, failures: [], retentionDays: 7 });
    expect(await readSession(root, 'sess-prune-dispatch')).toBeDefined();
  });

  it('watchdog tick invokes pruning even without a team; env 0 disables it', async () => {
    await seed('sess-watchdog');
    const { sweepMembersOnce } = await import('../engine/watchdog.js');
    const deps = { stateRoot: root, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers') } };
    await sweepMembersOnce(deps, NOW);
    expect(await readSession(root, 'sess-watchdog')).toBeUndefined();
    await seed('sess-disabled');
    await sweepMembersOnce({ ...deps, env: { ...deps.env, XC_DEAD_RETENTION_DAYS: '0' } }, NOW);
    expect(await readSession(root, 'sess-disabled')).toBeDefined();
  });

  it('lists the sessions directory only once during discovery', async () => {
    await seed('sess-dead');
    const directories: string[] = [];
    const result = await pruneDeadSessionRecords(root, {
      now: NOW,
      listFiles: async (directory) => {
        directories.push(directory);
        const { readdir, stat } = await import('node:fs/promises');
        const files: Array<{ sessionId: string; mtimeMs: number }> = [];
        for (const entry of await readdir(directory)) {
          if (!entry.endsWith('.json')) continue;
          files.push({ sessionId: entry.slice(0, -5), mtimeMs: (await stat(join(directory, entry))).mtimeMs });
        }
        return files;
      },
    });
    expect(result).toEqual({ sessions: 1, witnesses: 1, failures: [], retentionDays: 7 });
    expect(directories.filter((dir) => dir.endsWith('sessions'))).toHaveLength(1);
    expect(directories.filter((dir) => dir.endsWith('witness'))).toHaveLength(1);
  });

  it('records a mid-loop witness unlink failure instead of rethrowing, keeping completed counts', async () => {
    await seed('sess-first');
    await seed('sess-second', {}, false);
    mkdirSync(witnessFile(root, 'sess-second'), { recursive: true });
    const result = await pruneDeadSessionRecords(root, { now: NOW });
    expect(result).toEqual({
      sessions: 2, witnesses: 1,
      failures: [{ sessionId: 'sess-second', kind: 'witness', code: expect.any(String) }],
      retentionDays: 7,
    });
    expect(existsSync(sessionFile(root, 'sess-first'))).toBe(false);
    expect(existsSync(sessionFile(root, 'sess-second'))).toBe(false);
    const rows = events();
    const pruneRows = rows.filter((event) => event['event'] === 'registry-prune');
    expect(pruneRows).toHaveLength(1);
    expect(pruneRows[0]).toMatchObject({ sessions: 2, witnesses: 1, retentionDays: 7 });
    const errorRows = rows.filter((event) => event['event'] === 'registry-prune-errors');
    expect(errorRows).toHaveLength(1);
    expect(errorRows[0]).toMatchObject({ failed: 1, errors: [{ file: 'registry/witness/sess-second.json' }] });
  });

  it('records the identical witness unlink failure; an unwritable audit log never replaces the result', async () => {
    await seed('sess-error-first');
    await seed('sess-error-second', {}, false);
    mkdirSync(witnessFile(root, 'sess-error-second'), { recursive: true });
    mkdirSync(join(root, 'logs', 'engine.jsonl'), { recursive: true });
    const sentinel = Object.assign(new Error('injected unlink failure'), { code: 'EPERM' });
    const result = await pruneDeadSessionRecords(root, { now: NOW, unlinkFile: async (file) => {
      if (file === witnessFile(root, 'sess-error-second')) throw sentinel;
      const { unlink } = await import('node:fs/promises');
      await unlink(file);
    } });
    expect(result).toEqual({
      sessions: 2, witnesses: 1,
      failures: [{ sessionId: 'sess-error-second', kind: 'witness', code: 'EPERM' }],
      retentionDays: 7,
    });
    expect(existsSync(sessionFile(root, 'sess-error-first'))).toBe(false);
    expect(existsSync(sessionFile(root, 'sess-error-second'))).toBe(false);
  });

  it('watchdog invokes pruning only on its five-minute tick', async () => {
    await seed('sess-first-tick');
    let calls = 0;
    const { sweepMembersOnce } = await import('../engine/watchdog.js');
    const deps = {
      stateRoot: root, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers') },
      onRegistryPrune: () => { calls += 1; },
    };
    expect(await sweepMembersOnce(deps, NOW)).toMatchObject({ team: false, scannedMembers: 0 });
    expect(await sweepMembersOnce(deps, NOW + 60_000)).toMatchObject({ team: false, scannedMembers: 0 });
    expect(calls).toBe(1);
    expect(await readSession(root, 'sess-first-tick')).toBeUndefined();
    await seed('sess-next-tick');
    expect(await sweepMembersOnce(deps, NOW + 5 * 60_000)).toMatchObject({ team: false, scannedMembers: 0 });
    expect(calls).toBe(2);
    expect(await readSession(root, 'sess-next-tick')).toBeUndefined();
  });

  it('caps deletions at 100 files per tick', async () => {
    for (let i = 0; i < 101; i += 1) await seed(`sess-${i}`, {}, false);
    const result = await pruneDeadSessionRecords(root, { now: NOW });
    expect(result.sessions).toBe(100);
    expect(result.witnesses).toBe(0);
    expect(PRUNE_LIMIT_DEFAULT).toBe(100);
  });

  it('caps the combined session and witness deletion count at exactly 100', async () => {
    for (let i = 0; i < 99; i += 1) await seed(`sess-cap-${i}`, {}, false);
    await seed('sess-cap-last');
    const result = await pruneDeadSessionRecords(root, { now: NOW });
    expect(result.sessions + result.witnesses).toBe(100);
    expect(result.sessions).toBe(100);
    expect(result.witnesses).toBe(0);
    expect(await readSessionWitness(root, 'sess-cap-last')).toBeDefined();
  });

  it('two real service processes delete and audit only once', async () => {
    await seed('sess-concurrent');
    const bundle = join(root, 'prune-worker.mjs');
    await build({
      entryPoints: [join(pluginRoot, 'src', 'core', 'registry-prune.ts')],
      outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent',
    });
    const run = (): Promise<void> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e',
        `import { pruneDeadSessionRecords } from ${JSON.stringify(new URL(`file://${bundle.replaceAll('\\', '/')}`).href)}; await pruneDeadSessionRecords(process.argv[1], { now: ${NOW} });`,
        root], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
          env: { ...process.env, XC_DEAD_RETENTION_DAYS: '7', CLAUDE_SESSION_ID: 'sess-child-isolated' } });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.once('error', reject);
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`worker exit ${code}: ${stderr}`)));
    });
    await Promise.all([run(), run()]);
    expect(events().filter((event) => event['event'] === 'registry-prune')).toHaveLength(1);
  }, 20_000);
});

describe('v0.10.9-01 per-file unlink fault tolerance', () => {
  const eperm = (): Error & { code: string } => Object.assign(new Error('injected unlink failure'), { code: 'EPERM' });

  it('keeps sweeping past a failed session unlink, records it, and retries that file next sweep', async () => {
    await seed('sess-mid-a');
    await seed('sess-mid-b');
    await seed('sess-mid-c');
    const first = await pruneDeadSessionRecords(root, { now: NOW, unlinkFile: async (file) => {
      if (file === sessionFile(root, 'sess-mid-b')) throw eperm();
      const { unlink } = await import('node:fs/promises');
      await unlink(file);
    } });
    expect(first).toEqual({
      sessions: 2, witnesses: 2,
      failures: [{ sessionId: 'sess-mid-b', kind: 'session', code: 'EPERM' }],
      retentionDays: 7,
    });
    expect(existsSync(sessionFile(root, 'sess-mid-a'))).toBe(false);
    expect(existsSync(sessionFile(root, 'sess-mid-c'))).toBe(false);
    expect(existsSync(sessionFile(root, 'sess-mid-b'))).toBe(true);
    const pruneRows = events().filter((event) => event['event'] === 'registry-prune');
    expect(pruneRows).toHaveLength(1);
    expect(pruneRows[0]).toMatchObject({ sessions: 2, witnesses: 2, retentionDays: 7 });
    const errorRows = events().filter((event) => event['event'] === 'registry-prune-errors');
    expect(errorRows).toHaveLength(1);
    expect(errorRows[0]).toMatchObject({
      failed: 1, retentionDays: 7,
      errors: [{ file: 'registry/sessions/sess-mid-b.json', code: 'EPERM' }],
    });
    // 下一轮 unlink 恢复正常：失败的文件仍被尝试并删掉。
    const second = await pruneDeadSessionRecords(root, { now: NOW });
    expect(second).toEqual({ sessions: 1, witnesses: 1, failures: [], retentionDays: 7 });
    expect(existsSync(sessionFile(root, 'sess-mid-b'))).toBe(false);
    expect(existsSync(witnessFile(root, 'sess-mid-b'))).toBe(false);
  });

  it('keeps the same-name witness when the session unlink fails (session-first hard order)', async () => {
    await seed('sess-order');
    const result = await pruneDeadSessionRecords(root, { now: NOW, unlinkFile: async (file) => {
      if (file === sessionFile(root, 'sess-order')) throw eperm();
      const { unlink } = await import('node:fs/promises');
      await unlink(file);
    } });
    expect(result).toEqual({
      sessions: 0, witnesses: 0,
      failures: [{ sessionId: 'sess-order', kind: 'session', code: 'EPERM' }],
      retentionDays: 7,
    });
    expect(await readSession(root, 'sess-order')).toBeDefined();
    expect(await readSessionWitness(root, 'sess-order')).toBeDefined();
  });

  it('audits a failure even when nothing was deleted (zero-deletion round)', async () => {
    await seed('sess-zero-delete');
    const result = await pruneDeadSessionRecords(root, { now: NOW, unlinkFile: async () => { throw eperm(); } });
    expect(result).toEqual({
      sessions: 0, witnesses: 0,
      failures: [{ sessionId: 'sess-zero-delete', kind: 'session', code: 'EPERM' }],
      retentionDays: 7,
    });
    const rows = events();
    expect(rows.filter((event) => event['event'] === 'registry-prune')).toHaveLength(0);
    const errorRows = rows.filter((event) => event['event'] === 'registry-prune-errors');
    expect(errorRows).toHaveLength(1);
    expect(errorRows[0]).toMatchObject({
      failed: 1, retentionDays: 7,
      errors: [{ file: 'registry/sessions/sess-zero-delete.json', code: 'EPERM' }],
    });
  });

  it('reports the true failure count, caps the errors sample at five, and failures never consume quota', async () => {
    for (let i = 0; i < 6; i += 1) await seed(`sess-many-${i}`);
    // maxPerSweep=3 而 6 个候选全部失败：失败项不占额度，6 个都被尝试。
    const result = await pruneDeadSessionRecords(root, { now: NOW, maxPerSweep: 3, unlinkFile: async () => { throw eperm(); } });
    expect(result).toEqual({
      sessions: 0, witnesses: 0,
      failures: [0, 1, 2, 3, 4, 5].map((i) => ({ sessionId: `sess-many-${i}`, kind: 'session', code: 'EPERM' })),
      retentionDays: 7,
    });
    const errorRows = events().filter((event) => event['event'] === 'registry-prune-errors');
    expect(errorRows).toHaveLength(1);
    expect(errorRows[0]).toMatchObject({ failed: 6, retentionDays: 7 });
    expect(errorRows[0]!['errors']).toHaveLength(5);
  });

  it('rethrows discovery-phase errors as the identical object (nothing outside unlink is swallowed)', async () => {
    await seed('sess-discovery');
    const sentinel = new Error('sentinel discovery failure');
    let caught: unknown;
    try {
      await pruneDeadSessionRecords(root, { now: NOW, listFiles: async () => { throw sentinel; } });
    } catch (error) { caught = error; }
    expect(caught).toBe(sentinel);
    expect(events().filter((event) => event['event'] === 'registry-prune-errors')).toHaveLength(0);
  });

  it('rethrows discovery-phase errors as the identical object even when the audit log is unwritable', async () => {
    await seed('sess-discovery-audit');
    // 审计日志被目录占位（写不进去）：审计面不得以任何方式替换或吞掉原错误。
    mkdirSync(join(root, 'logs', 'engine.jsonl'), { recursive: true });
    const sentinel = new Error('sentinel discovery failure with unwritable audit log');
    let caught: unknown;
    try {
      await pruneDeadSessionRecords(root, { now: NOW, listFiles: async () => { throw sentinel; } });
    } catch (error) { caught = error; }
    expect(caught).toBe(sentinel);
    // 引擎日志目录除占位目录外没有多出任何文件（审计写失败没留半成品，也没盖掉原错误）。
    expect(readdirSync(join(root, 'logs'))).toEqual(['engine.jsonl']);
  });
});

// ---------------------------------------------------------------------------
// v0.10.9-02：只读清理预览（与清理共用同一段发现阶段代码；不持锁、不写盘、不认领、
// 不写审计）。用例逐条对应验收：预览=实际删除、零写盘、不持锁、已关闭、样本上限。
// ---------------------------------------------------------------------------

describe('v0.10.9-02 read-only prune preview', () => {
  /** 根下全部文件与目录的快照：相对路径（正斜杠）→ sha256（目录记 DIR 哨兵）。 */
  function treeSnapshot(dir: string, base: string = dir): Map<string, string> {
    const snap = new Map<string, string>();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const rel = relative(base, abs).split('\\').join('/');
      if (entry.isDirectory()) {
        snap.set(`${rel}/`, 'DIR');
        for (const [key, value] of treeSnapshot(abs, base)) snap.set(key, value);
      } else {
        snap.set(rel, createHash('sha256').update(readFileSync(abs)).digest('hex'));
      }
    }
    return snap;
  }

  it('preview equals the next real sweep: same counts, protected and ineligible entries uncounted', async () => {
    // 有鉴别力的夹具：已死登记（带/不带同名见证）、孤儿见证、新鲜孤儿见证（不该清）、
    // 活 pid / 名字绑定 / 未结任务的登记（受保护）、内容损坏的登记文件（保守保留）。
    await seed('sess-dead-with-witness');
    await seed('sess-dead-bare', {}, false);
    await writeSessionWitness(root, 'sess-orphan', 'idle', OLD);
    utimesSync(witnessFile(root, 'sess-orphan'), new Date(OLD), new Date(OLD));
    await writeSessionWitness(root, 'sess-fresh-orphan', 'idle', NOW);
    await seed('sess-live', { pid: process.pid });
    await seed('sess-named');
    await seed('sess-task', { boundName: 'worker' });
    writeFileSync(sessionFile(root, 'sess-corrupt'), '{broken');
    await writeSessionWitness(root, 'sess-corrupt', 'idle', OLD);
    await seedTeam([
      { key: 'lead', sessionId: 'sess-lead' },
      { key: 'worker', sessionId: 'sess-other' },
    ], [task('worker', 'blocked')]);
    await bindName(root, 'named', { sessionId: 'sess-named', role: 'worker', registeredAt: OLD });

    const preview = await previewDeadSessionRecords(root, { now: NOW });
    expect(preview.enabled).toBe(true);
    expect(preview.retentionDays).toBe(7);
    expect(preview.maxPerSweep).toBe(PRUNE_LIMIT_DEFAULT);
    expect(preview.sessions).toBe(2);
    expect(preview.witnesses).toBe(2); // 1 个同名见证 + 1 个孤儿见证
    // 样本按清理处理顺序：登记候选在前（会话号排序）、孤儿见证在后。
    expect(preview.samples.map((s) => `${s.kind}:${s.sessionId}`)).toEqual([
      'session:sess-dead-bare',
      'session:sess-dead-with-witness',
      'witness:sess-orphan',
    ]);
    for (const sample of preview.samples) expect(sample.fileMtimeMs).toBe(OLD);

    const pruned = await pruneDeadSessionRecords(root, { now: NOW });
    expect(pruned.sessions).toBe(preview.sessions);
    expect(pruned.witnesses).toBe(preview.witnesses);
    for (const sid of ['sess-live', 'sess-named', 'sess-task']) {
      expect(await readSession(root, sid), sid).toBeDefined();
    }
    // 内容损坏的登记文件保守保留（readSession 解析失败返回 undefined，按文件在盘断言）。
    expect(existsSync(sessionFile(root, 'sess-corrupt'))).toBe(true);
    expect(await readSessionWitness(root, 'sess-fresh-orphan')).toBeDefined();
    expect(await readSessionWitness(root, 'sess-corrupt')).toBeDefined();
  });

  it('writes nothing: identical tree snapshot, no engine events, no sweep claim, no lock files', async () => {
    await seed('sess-preview-zero');
    await writeSessionWitness(root, 'sess-preview-orphan', 'idle', OLD);
    utimesSync(witnessFile(root, 'sess-preview-orphan'), new Date(OLD), new Date(OLD));
    const before = treeSnapshot(root);
    const preview = await previewDeadSessionRecords(root, { now: NOW });
    expect(preview.sessions).toBe(1);
    expect(preview.witnesses).toBe(2);
    expect(treeSnapshot(root)).toEqual(before);
    expect(events()).toHaveLength(0);
    // 未认领：watchdog 状态文件（capacity/watchdog-state.json）根本不该出现。
    expect(existsSync(join(root, 'capacity'))).toBe(false);
    expect(existsSync(join(root, 'logs'))).toBe(false);
    expect(existsSync(join(root, 'locks'))).toBe(false);
  });

  it('returns immediately while the registry lock is held elsewhere (no lock acquisition)', async () => {
    await seed('sess-preview-lock');
    const lock = await acquireFileLock(root, registryLockNames(root).file);
    try {
      const startedAt = Date.now();
      const preview = await previewDeadSessionRecords(root, { now: NOW });
      expect(preview.sessions).toBe(1);
      // 若预览尝试持锁，会按清理缺省等 2s 后 busy——远超这个上界。
      expect(Date.now() - startedAt).toBeLessThan(1_500);
    } finally {
      await lock.release();
    }
  });

  it('retentionDays 0 disables the preview without listing any directory', async () => {
    await seed('sess-preview-off');
    let listings = 0;
    const preview = await previewDeadSessionRecords(root, {
      retentionDays: 0,
      listFiles: async () => {
        listings += 1;
        return [];
      },
    });
    expect(preview).toEqual({
      enabled: false, retentionDays: 0, sessions: 0, witnesses: 0,
      maxPerSweep: PRUNE_LIMIT_DEFAULT, samples: [],
    });
    expect(listings).toBe(0);
  });

  it('caps samples at 20 while counting all 25 eligible sessions (fixture below the sweep quota)', async () => {
    for (let i = 0; i < 25; i += 1) await seed(`sess-cap-${String(i).padStart(2, '0')}`, {}, false);
    const preview = await previewDeadSessionRecords(root, { now: NOW });
    expect(preview.sessions).toBe(25);
    expect(preview.witnesses).toBe(0);
    expect(preview.samples).toHaveLength(20);
    expect(preview.samples.every((s) => s.kind === 'session')).toBe(true);
    const ids = preview.samples.map((s) => s.sessionId);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
    expect(ids[0]).toBe('sess-cap-00');
    expect(ids[19]).toBe('sess-cap-19');
  });

  it('orders samples sessions-first: 15 sessions + 15 orphan witnesses → 15 session + 5 witness samples', async () => {
    for (let i = 0; i < 15; i += 1) {
      await seed(`sess-mix-${String(i).padStart(2, '0')}`, {}, false);
      await writeSessionWitness(root, `orph-mix-${String(i).padStart(2, '0')}`, 'idle', OLD);
      utimesSync(witnessFile(root, `orph-mix-${String(i).padStart(2, '0')}`), new Date(OLD), new Date(OLD));
    }
    const preview = await previewDeadSessionRecords(root, { now: NOW });
    expect(preview.sessions).toBe(15);
    expect(preview.witnesses).toBe(15);
    expect(preview.samples).toHaveLength(20);
    expect(preview.samples.filter((s) => s.kind === 'session')).toHaveLength(15);
    const witnessSamples = preview.samples.filter((s) => s.kind === 'witness');
    expect(witnessSamples.map((s) => s.sessionId)).toEqual([
      'orph-mix-00', 'orph-mix-01', 'orph-mix-02', 'orph-mix-03', 'orph-mix-04',
    ]);
  });

  it('fail-closed discovery context (corrupt names) previews zero deletions like the sweep', async () => {
    await seed('sess-preview-failclosed');
    mkdirSync(join(root, 'registry'), { recursive: true });
    writeFileSync(namesFile(root), '{broken');
    const preview = await previewDeadSessionRecords(root, { now: NOW });
    // 判不了 ≠ 没有可清理：note 必须在场，且同时说清「判不了」与「下一轮不会删」。
    expect(preview.enabled).toBe(true);
    expect(preview.retentionDays).toBe(7);
    expect(preview.sessions).toBe(0);
    expect(preview.witnesses).toBe(0);
    expect(preview.samples).toEqual([]);
    expect(preview.note).toContain('unreadable');
    expect(preview.note).toContain('delete nothing');
    expect(await pruneDeadSessionRecords(root, { now: NOW }))
      .toEqual({ sessions: 0, witnesses: 0, failures: [], retentionDays: 7 });
  });
});

describe('v0.10.8-06 env parsing', () => {
  it('defaults to seven days; zero disables; invalid values fail safe to default', () => {
    expect(DEAD_RETENTION_DAYS_DEFAULT).toBe(7);
    expect(deadRetentionDaysFromEnv({})).toBe(7);
    expect(deadRetentionDaysFromEnv({ XC_DEAD_RETENTION_DAYS: '0' })).toBe(0);
    expect(deadRetentionDaysFromEnv({ XC_DEAD_RETENTION_DAYS: '14' })).toBe(14);
    expect(deadRetentionDaysFromEnv({ XC_DEAD_RETENTION_DAYS: '-1' })).toBe(7);
    expect(deadRetentionDaysFromEnv({ XC_DEAD_RETENTION_DAYS: 'nope' })).toBe(7);
  });
});
