/** real SessionStart child process against explicit temporary state. */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import type { ToolDeps } from '../mcp/core.js';
import { createMemberToolCore } from '../mcp/tools-team.js';
import { identityStore } from '../mcp/identity.js';
import { resetPeerServicesForTests } from '../mcp/peer-services.js';
import { consumeWakeTicketForSession, createWakeNonce, readNames, readSession, readWakeNonce, restoreWakeNonce, voidWakeNonce, writeNames, writeSession } from '../core/registry.js';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import { wakeLifecycleFile } from '../core/paths.js';
import { attemptWake, wakeNonceDigest, type WakeRequest } from '../engine/wake.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { readPeerBaseRecord, writePeerBaseRecord } from '../core/peerdir.js';
import { withTeamLock } from '../core/lock.js';

let root: string;
let bundle: string;
let bundleRoot: string;
const provisioned = vi.hoisted(() => ({ tokens: [] as string[] }));

// Keep the real member-add roster path and real welcome-ticket issuance; only
// the external host process is held pending so the test controls the round.
vi.mock('../engine/provision.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/provision.js')>();
  const { createWakeNonce } = await import('../core/registry.js');
  return {
    ...actual,
    provisionMember: async (deps: ToolDeps, spec: { key: string; attemptId?: string }) => {
      const created = await createWakeNonce(deps.stateRoot, {
        teamId: 'default', agentKey: spec.key, sid: 'sid-current', issuedToSid: 'sid-current', name: spec.key,
        ...(spec.attemptId !== undefined ? { provisionAttemptId: spec.attemptId } : {}),
      });
      provisioned.tokens.push(created.token);
      return await new Promise(() => {});
    },
  };
});

beforeAll(async () => {
  bundleRoot = await mkdtemp(join(tmpdir(), 'xc-v01012-hook-bundle-'));
  bundle = join(bundleRoot, 'session-start.mjs');
  const stub = join(bundleRoot, 'child-process-stub.mjs');
  await writeFile(stub, 'export function spawnSync(){ return {status:1,stdout:"",stderr:"",signal:null,pid:0,output:[]}; }\n');
  // Notify the test only after the real one-shot consumption, before the hook
  // contends for the team lock. This is a deterministic boundary, not a delay.
  const registryPath = fileURLToPath(new URL('../core/registry.ts', import.meta.url));
  const registryStub = join(bundleRoot, 'registry-observer.mjs');
  await writeFile(registryStub, `
    export * from ${JSON.stringify(registryPath)};
    import { consumeWakeTicketForSession as consume } from ${JSON.stringify(registryPath)};
    export async function consumeWakeTicketForSession(...args) {
      const result = await consume(...args);
      if (result !== undefined) process.stdout.write('XC_TEST_CONSUMED:' + result.token + '\\n');
      return result;
    }
  `);
  const atomicPath = fileURLToPath(new URL('../core/atomic.ts', import.meta.url));
  const atomicStub = join(bundleRoot, 'atomic-observer.mjs');
  await writeFile(atomicStub, `
    export * from ${JSON.stringify(atomicPath)};
    import { writeFileAtomic as write } from ${JSON.stringify(atomicPath)};
    const counts = new Map();
    export async function writeFileAtomic(...args) {
      const path = String(args[0]);
      if (process.env.XC_TEST_ATOMIC_FAIL_PATH === path) {
        const count = (counts.get(path) ?? 0) + 1;
        counts.set(path, count);
        if (count === Number(process.env.XC_TEST_ATOMIC_FAIL_AFTER ?? '1')) {
          throw new Error('EIO: atomic write ' + path);
        }
      }
      return write(...args);
    }
  `);
  await build({ entryPoints: [fileURLToPath(new URL('./session-start.ts', import.meta.url))], outfile: bundle,
    bundle: true, platform: 'node', target: 'node22', format: 'esm', logLevel: 'silent',
    plugins: [{ name: 'observe-real-ticket-consumption', setup(build) {
      build.onResolve({ filter: /^\.\.\/core\/registry\.js$/ }, () => ({ path: registryStub }));
      build.onResolve({ filter: /^\.\/atomic\.js$/ }, () => ({ path: atomicStub }));
    } }],
    alias: { 'node:child_process': stub } });
});
afterAll(async () => { await rm(bundleRoot, { recursive: true, force: true }); });
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'xc-v01012-hook-')); provisioned.tokens.length = 0; resetPeerServicesForTests(); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function seed(member: { sessionId: string; state?: string; provisionAttemptId?: string }): Promise<string> {
  const stateRoot = join(root, '.crosschat');
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'm', now,
    founder: { key: 'm', sessionId: member.sessionId, role: 'worker', joinedAt: now, lastSeen: now,
      ...(member.state !== undefined ? { state: member.state as 'ready' | 'provisioning' } : {}),
      ...(member.provisionAttemptId !== undefined ? { provisionAttemptId: member.provisionAttemptId } : {}) } });
  await writeTeam(stateRoot, team);
  await writeNames(stateRoot, {});
  return stateRoot;
}

async function memberAddWelcome(): Promise<string> {
  const deps: ToolDeps = { stateRoot: stateRootForHook(), workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_MEMBER_ADD_SOFT_BUDGET_MS: '1000' } };
  identityStore.bind('member-add-lead', { sessionKey: 'xc:default:m', teamId: 'default', name: 'm', agentKey: 'm', sessionId: 'lead-sid', role: 'worker', boundAt: Date.now() });
  const result = await createMemberToolCore(deps).xc_member_add({ name: 'worker' }, 'member-add-lead');
  expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
  for (let i = 0; i < 200 && provisioned.tokens.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(provisioned.tokens).toHaveLength(1);
  expect((await readTeam(deps.stateRoot, 'default'))!.members.find((row) => row.key === 'worker')).toMatchObject({
    sessionId: '', state: 'provisioning', provisionAttemptId: expect.any(String),
  });
  return provisioned.tokens[0]!;
}

function runHook(extraEnv: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(process.execPath, [bundle], { cwd: root, encoding: 'utf8', timeout: 20_000, windowsHide: true,
    input: JSON.stringify({ session_id: 'sid-current', source: 'startup' }),
    env: { ...process.env, ZCODE_PROJECT_DIR: root, XC_MESSAGING_DIR: join(root, 'peers'),
      XC_ADOPT_BY_PPID: '1', XC_WAKE_ENABLED: 'false', XC_WATCHDOG_MS: '0', ...extraEnv } });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

function runHookAsync(onConsumed?: () => void): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, ZCODE_PROJECT_DIR: root, XC_MESSAGING_DIR: join(root, 'peers'),
        XC_ADOPT_BY_PPID: '1', XC_WAKE_ENABLED: 'false', XC_WATCHDOG_MS: '0' } });
    let stdout = ''; let stderr = ''; let notified = false;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (!notified && stdout.includes('XC_TEST_CONSUMED:')) { notified = true; onConsumed?.(); }
    });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({ session_id: 'sid-current', source: 'startup' }));
  });
}

async function interleaveAfterConsumption(mutate: () => Promise<void>): Promise<Awaited<ReturnType<typeof runHookAsync>>> {
  return withTeamLock(stateRootForHook(), 'default', async () => {
    let notify!: () => void;
    const consumed = new Promise<void>((resolve) => { notify = resolve; });
    const pending = runHookAsync(notify);
    try {
      await Promise.race([
        consumed,
        pending.then(() => { throw new Error('hook finished before the controlled consumption boundary'); }),
      ]);
      await mutate();
    } catch (error) {
      await pending;
      throw error;
    }
    return pending;
  }, { waitMs: 10_000 });
}

async function interleaveBeforeBinding(mutate: () => Promise<void>): Promise<Awaited<ReturnType<typeof runHookAsync>>> {
  let pending!: ReturnType<typeof runHookAsync>;
  await withTeamLock(stateRootForHook(), 'default', async () => {
    let notify!: () => void;
    const consumed = new Promise<void>((resolve) => { notify = resolve; });
    pending = runHookAsync(notify);
    await Promise.race([
      consumed,
      pending.then(() => { throw new Error('hook finished before the controlled consumption boundary'); }),
    ]);
    await mutate();
  }, { waitMs: 10_000 });
  return await pending;
}

function stateRootForHook(): string { return join(root, '.crosschat'); }

async function bindingSnapshot(): Promise<{
  names: string; team: string; sessionBinding: unknown; peerBinding: unknown; adoptAnchors: string[];
}> {
  const stateRoot = stateRootForHook();
  const session = await readSession(stateRoot, 'sid-current');
  return {
    names: await readFile(join(stateRoot, 'registry/names.json'), 'utf8'),
    team: await readFile(join(stateRoot, 'teams/default/team.json'), 'utf8'),
    sessionBinding: session?.wakeTicketBound,
    peerBinding: (await readPeerBaseRecord(join(root, 'peers'), 'sid-current'))?.boundName,
    adoptAnchors: (await readdir(join(stateRoot, 'registry/adopt-anchor')).catch(() => [] as string[])).sort(),
  };
}

function expectBindingSnapshotUnchanged(before: Awaited<ReturnType<typeof bindingSnapshot>>): Promise<void> {
  return expect(bindingSnapshot()).resolves.toEqual(before);
}

describe('SessionStart ticket authorization', () => {
  it('does not revive an old ticket claimed during steer termination waiting', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current' });
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members[0]!.identity = 'engine';
    await writeTeam(stateRoot, team);
    const now = Date.now();
    const oldTicket = await createWakeNonce(stateRoot, {
      teamId: 'default', agentKey: 'm', sid: 'sid-current', now,
      issuedToSid: 'sid-current', name: 'm',
    });
    const lifecycle = wakeLifecycleFile(stateRoot, 'm', now);
    await mkdir(dirname(lifecycle), { recursive: true });
    await writeFile(lifecycle, JSON.stringify({
      event: 'wake-child-start', nonce: wakeNonceDigest(oldTicket.token),
    }) + '\n');
    await writeSession(stateRoot, {
      sessionId: 'sid-current', cwd: root, startedAt: now, lastSeen: now,
      boundName: 'm', liveness: 'running', livenessTs: now, pid: 5252,
    });
    const message = createMessage('lead', 'm', 'correction');
    await appendMailbox(stateRoot, 'default', 'm', message);
    const livePids = new Set([5252]);
    let releaseSleep!: () => void;
    const sleeping = new Promise<void>((resolve) => { releaseSleep = resolve; });
    let signalSleeping!: () => void;
    const enteredSleep = new Promise<void>((resolve) => { signalSleeping = resolve; });
    const request: WakeRequest = {
      stateRoot, teamId: 'default', toAgentKey: 'm', toSessionId: 'sid-current', workspace: root,
      reason: 'steer', receiptIds: [message.id], ticket: message.content,
      env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      cfg: { zcodeExe: 'z.exe', zcodeCjs: 'z.cjs' }, watchWindowMs: 0, lifecycleWindowMs: 100,
      steer: { by: 'lead', kill: () => ({ ok: true }), sleep: async () => {
        signalSleeping();
        await sleeping;
        livePids.delete(5252);
      } },
      pidAliveProbe: (pid) => livePids.has(pid),
      spawn: () => ({ pid: 4242, logFile: join(root, 'unused.log') }),
    };
    const waking = attemptWake(request);
    await enteredSleep;
    // Exact SessionStart claim boundary, before its binding lock and possible rollback.
    const claimed = await consumeWakeTicketForSession(stateRoot, { sid: 'sid-current' });
    expect(claimed?.token).toBe(oldTicket.token);
    expect(claimed?.nonce).toMatchObject({ used: true, claimId: expect.any(String) });
    releaseSleep();
    const result = await waking;
    expect(result.delivered).toBe('wake');
    expect(await readWakeNonce(stateRoot, oldTicket.token)).toMatchObject({ used: true, cancelledAt: expect.any(Number) });
    expect(await restoreWakeNonce(stateRoot, claimed!)).toBe(false);
    expect((await consumeWakeTicketForSession(stateRoot, { sid: 'sid-current' }))?.token).not.toBe(oldTicket.token);
  });

  it('projects rollback write failures without leaking the ticket path', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current' });
    const ticket = await createWakeNonce(stateRoot, {
      teamId: 'default', agentKey: 'm', sid: 'sid-current', issuedToSid: 'sid-current', name: 'm',
    });
    await writeNames(stateRoot, { m: { sessionId: 'sid-other', role: 'worker', registeredAt: Date.now() } });
    const result = runHook({ XC_TEST_ATOMIC_FAIL_PATH: join(stateRoot, 'registry/wake', `${ticket.token}.json`), XC_TEST_ATOMIC_FAIL_AFTER: '2' });
    expect(result.status, result.stderr).toBe(0);
    const events = (await readFile(join(stateRoot, 'logs/engine.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const failure = events.find((event) => event.event === 'wake-ticket-rollback-failed');
    expect(failure, JSON.stringify(events)).toMatchObject({ error: 'file-error (EIO): check file permissions and retry' });
    expect(JSON.stringify(failure)).not.toContain(stateRoot);
    expect(JSON.stringify(failure)).not.toContain(ticket.token);
  });

  it('projects binding lock callback failures without leaking the state root', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current' });
    await createWakeNonce(stateRoot, {
      teamId: 'default', agentKey: 'm', sid: 'sid-current', issuedToSid: 'sid-current', name: 'm',
    });
    const namesFile = join(stateRoot, 'registry/names.json');
    await rm(namesFile);
    await mkdir(namesFile);
    const result = runHook();
    expect(result.status, result.stderr).toBe(0);
    const events = (await readFile(join(stateRoot, 'logs/engine.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const failure = events.find((event) => event.event === 'wake-ticket-binding-skipped' && event.reason === 'lock-busy');
    expect(failure).toMatchObject({ error: expect.stringContaining('file-error') });
    expect(JSON.stringify(failure)).not.toContain(stateRoot);
  });

  it('does not revive a ticket cancelled after SessionStart claimed it', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current' });
    const ticket = await createWakeNonce(stateRoot, {
      teamId: 'default', agentKey: 'm', sid: 'sid-current', issuedToSid: 'sid-current', name: 'm',
    });
    const result = await interleaveAfterConsumption(async () => {
      await voidWakeNonce(stateRoot, ticket.token, { teamId: 'default', agentKey: 'm', sid: 'sid-current' });
      await writeNames(stateRoot, { m: { sessionId: 'sid-other', role: 'worker', registeredAt: Date.now() } });
    });
    expect(result.status, result.stderr).toBe(0);
    expect(await readWakeNonce(stateRoot, ticket.token)).toMatchObject({ used: true, cancelledAt: expect.any(Number) });
    expect(await consumeWakeTicketForSession(stateRoot, { sid: 'sid-current' })).toBeUndefined();
  });

  it('does not consume a prepared preemption ticket until its spawn is committed', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current' });
    const now = Date.now();
    const created = await createWakeNonce(stateRoot, {
      teamId: 'default', agentKey: 'm', sid: 'sid-current', now,
      issuedToSid: 'sid-current', name: 'm',
      steerPreemptionExpiresAt: now + 120_000, steerPreemptionStage: 'prepared',
    });
    const before = await runHook();
    expect(before.status, before.stderr).toBe(0);
    expect(before.stdout).not.toContain('XC_TEST_CONSUMED:');
    expect(await readWakeNonce(stateRoot, created.token)).toMatchObject({
      steerPreemptionStage: 'prepared', steerPreemptionExpiresAt: now + 120_000,
    });
    expect((await readWakeNonce(stateRoot, created.token))?.used).toBeUndefined();
    const file = join(stateRoot, 'registry', 'wake', `${created.token}.json`);
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...stored, steerPreemptionStage: 'committed' }));
    const after = await runHook();
    expect(after.status, after.stderr).toBe(0);
    expect(after.stdout).toContain(`XC_TEST_CONSUMED:${created.token}`);
    expect(await readWakeNonce(stateRoot, created.token)).toMatchObject({
      steerPreemptionStage: 'committed', steerPreemptionExpiresAt: now + 120_000, used: true,
    });
  });

  it('real member-add writes an empty provisioning row and the hook binds its welcome ticket', async () => {
    await seed({ sessionId: 'lead-sid' });
    await memberAddWelcome();
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    expect((await readWakeNonce(stateRootForHook(), provisioned.tokens[0]!))?.used).toBe(true);
    expect((await readNames(stateRootForHook())).worker?.sessionId).toBe('sid-current');
    expect((await readTeam(stateRootForHook(), 'default'))!.members.find((row) => row.key === 'worker')?.sessionId).toBe('sid-current');
  });

  it('real member-add welcome ticket also succeeds through explicit xc_identify', async () => {
    await seed({ sessionId: 'lead-sid' });
    const token = await memberAddWelcome();
    await writePeerBaseRecord(join(root, 'peers'), { sessionId: 'sid-current', cwd: root, source: null, startedAt: 1, lastSeen: Date.now() });
    const client = await connectToolClient({ stateRoot: stateRootForHook(), workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers') } }, { transportSessionId: 'welcome-target' });
    try {
      const identified = await callToolWithWire(client, 'xc_identify', { name: 'worker', sessionId: 'sid-current', wakeToken: token });
      expect(identified.result.isError, JSON.stringify(toolPayload(identified.result))).toBeFalsy();
      expect(toolPayload(identified.result)).toMatchObject({ via: 'wake' });
      expect((await readNames(stateRootForHook())).worker?.sessionId).toBe('sid-current');
      expect((await readWakeNonce(stateRootForHook(), token))?.used).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('binds the current welcome ticket to an empty provisioning member SID', async () => {
    const stateRoot = await seed({ sessionId: '', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBe(true);
    expect((await readNames(stateRoot)).m?.sessionId).toBe('sid-current');
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({ sessionId: 'sid-current', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    expect((await readSession(stateRoot, 'sid-current'))?.wakeTicketBound).toMatchObject({ name: 'm' });
    expect(child.stdout).toContain('已注册花名：m');
  });

  it('reports failed provisioning accurately and does not consume its welcome ticket', async () => {
    const stateRoot = await seed({ sessionId: '', state: 'failed', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    const before = await bindingSnapshot();
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    await expectBindingSnapshotUnchanged(before);
    const events = (await readFile(join(stateRoot, 'logs/engine.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    expect(events.find((event) => event.event === 'wake-ticket-binding-skipped')).toMatchObject({
      reason: 'failed', ticketRolledBack: true, note: expect.stringContaining('failed'),
    });
  });

  it('reports a mismatched member SID accurately and does not consume its welcome ticket', async () => {
    const stateRoot = await seed({ sessionId: 'sid-holder', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    const before = await bindingSnapshot();
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    await expectBindingSnapshotUnchanged(before);
    const events = (await readFile(join(stateRoot, 'logs/engine.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    expect(events.find((event) => event.event === 'wake-ticket-binding-skipped')).toMatchObject({
      reason: 'session-mismatch', ticketRolledBack: true, note: expect.stringContaining('session-mismatch'),
    });
  });

  it('restores only the consumed ticket after lock-internal authorization fails', async () => {
    const stateRoot = await seed({ sessionId: '', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    const unrelated = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'other', sid: 'sid-other' });
    let afterMutation!: Awaited<ReturnType<typeof bindingSnapshot>>;
    const child = await interleaveBeforeBinding(async () => {
      const team = (await readTeam(stateRoot, 'default'))!;
      team.members[0]!.state = 'failed';
      await writeTeam(stateRoot, team);
      afterMutation = await bindingSnapshot();
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain(`XC_TEST_CONSUMED:${ticket.token}`);
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    expect((await readWakeNonce(stateRoot, unrelated.token))?.used).toBeUndefined();
    await expectBindingSnapshotUnchanged(afterMutation);
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({ sessionId: '', state: 'failed' });
    const events = (await readFile(join(stateRoot, 'logs/engine.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    expect(events.find((event) => event.event === 'wake-ticket-binding-skipped')).toMatchObject({
      reason: 'failed', ticketRolledBack: true, note: expect.stringContaining('票据已回滚未用'),
    });
  });

  it('does not claim rollback when the consumed ticket was replaced during lock-internal authorization', async () => {
    const stateRoot = await seed({ sessionId: '', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    let afterMutation!: Awaited<ReturnType<typeof bindingSnapshot>>;
    const child = await interleaveBeforeBinding(async () => {
      const team = (await readTeam(stateRoot, 'default'))!;
      team.members[0]!.state = 'failed';
      await writeTeam(stateRoot, team);
      const replacement = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'other', sid: 'sid-other' });
      await writeFile(join(stateRoot, 'registry/wake', `${ticket.token}.json`), await readFile(join(stateRoot, 'registry/wake', `${replacement.token}.json`), 'utf8'));
      afterMutation = await bindingSnapshot();
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain(`XC_TEST_CONSUMED:${ticket.token}`);
    expect(await readWakeNonce(stateRoot, ticket.token)).toMatchObject({ agentKey: 'other', sid: 'sid-other' });
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    await expectBindingSnapshotUnchanged(afterMutation);
    expect((await readTeam(stateRoot, 'default'))!.members[0]).toMatchObject({ sessionId: '', state: 'failed' });
    const events = (await readFile(join(stateRoot, 'logs/engine.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    expect(events.find((event) => event.event === 'wake-ticket-binding-skipped')).toMatchObject({
      reason: 'ticket-revoked', ticketRolledBack: false, note: expect.not.stringContaining('兜底路径可用'),
    });
  });

  it('rejects a stale welcome ticket after the member is ready and preserves all binding surfaces', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current', state: 'ready', provisionAttemptId: 'attempt-2' });
    await writeNames(stateRoot, {});
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    const before = await bindingSnapshot();
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    await expectBindingSnapshotUnchanged(before);
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-current');
    expect(child.stdout).not.toContain('已注册花名：m');
  });

  it('rejects an ordinary ticket for a provisioning member without consuming it', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current' });
    const before = await bindingSnapshot();
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    await expectBindingSnapshotUnchanged(before);
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe('sid-current');
    expect(await readNames(stateRoot)).toEqual({});
  });

  it('rejects an empty welcome attempt without consuming the ticket', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current', state: 'provisioning', provisionAttemptId: '' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: '' });
    const before = await bindingSnapshot();
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    await expectBindingSnapshotUnchanged(before);
  });

  it('a ticket revoked after consumption is not revived and cannot bind', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    let afterMutation!: Awaited<ReturnType<typeof bindingSnapshot>>;
    const child = await interleaveAfterConsumption(async () => {
      const replacement = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'other', sid: 'sid-other' });
      await writeFile(join(stateRoot, 'registry/wake', `${ticket.token}.json`), await readFile(join(stateRoot, 'registry/wake', `${replacement.token}.json`), 'utf8'));
      afterMutation = await bindingSnapshot();
    });
    expect(child.status, child.stderr).toBe(0);
    expect(await readWakeNonce(stateRoot, ticket.token)).toMatchObject({ agentKey: 'other', sid: 'sid-other' });
    await expectBindingSnapshotUnchanged(afterMutation);
    const events = (await readFile(join(stateRoot, 'logs/engine.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    expect(events.find((event) => event.event === 'wake-ticket-binding-skipped')).toMatchObject({
      ticketRolledBack: false, note: expect.not.stringContaining('兜底路径可用'),
    });
  });

  it('rejects a name that changes owner after ticket consumption', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    let afterMutation!: Awaited<ReturnType<typeof bindingSnapshot>>;
    const child = await interleaveAfterConsumption(async () => {
      const names = await readNames(stateRoot);
      await writeNames(stateRoot, { ...names, m: { sessionId: 'sid-replacement', role: 'worker', registeredAt: 1 } });
      expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBe(true);
      afterMutation = await bindingSnapshot();
      expect(afterMutation.names).toContain('sid-replacement');
    });
    expect(child.status, child.stderr).toBe(0);
    await expectBindingSnapshotUnchanged(afterMutation);
  });

  it('rejects a member SID that changes after ticket consumption', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    let afterMutation!: Awaited<ReturnType<typeof bindingSnapshot>>;
    const child = await interleaveAfterConsumption(async () => {
      const team = (await readTeam(stateRoot, 'default'))!;
      team.members[0]!.sessionId = 'sid-replacement';
      await writeTeam(stateRoot, team);
      afterMutation = await bindingSnapshot();
    });
    expect(child.status, child.stderr).toBe(0);
    await expectBindingSnapshotUnchanged(afterMutation);
  });

  it('guides a stopped member to explicit final messages instead of re-registration', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current', state: 'removed' });
    await writeNames(stateRoot, { m: { sessionId: 'sid-current', role: 'worker', registeredAt: 1 } });
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain('本会话原属花名已停用：m');
    expect(child.stdout).toContain('收尾只读取明确指定的收尾消息');
    expect(child.stdout).toContain('不要调用 xc_identify 重注册');
    expect(child.stdout).not.toContain('已注册花名：m');
  });

  it('shows the registered name when a stopped member has been rebound to a new name', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current', state: 'removed' });
    await writeNames(stateRoot, { replacement: { sessionId: 'sid-current', role: 'worker', registeredAt: 1 } });
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members.push({ key: 'replacement', sessionId: 'sid-current', role: 'worker', joinedAt: 1, lastSeen: 1, state: 'ready' });
    await writeTeam(stateRoot, team);
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain('已注册花名：replacement');
    expect(child.stdout).not.toContain('本会话原属花名已停用：m');
    expect(child.stdout).not.toContain('不要调用 xc_identify 重注册');
  });

  it('fails closed on a corrupt names index instead of rebuilding it', async () => {
    const stateRoot = await seed({ sessionId: 'sid-current', state: 'provisioning', provisionAttemptId: 'attempt-1' });
    const ticket = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm', sid: 'sid-current', provisionAttemptId: 'attempt-1' });
    await mkdir(join(stateRoot, 'registry'), { recursive: true });
    await writeFile(join(stateRoot, 'registry/names.json'), '{broken');
    const before = await bindingSnapshot();
    const child = runHook();
    expect(child.status, child.stderr).toBe(0);
    await expectBindingSnapshotUnchanged(before);
    expect(await readFile(join(stateRoot, 'registry/names.json'), 'utf8')).toBe('{broken');
    expect((await readWakeNonce(stateRoot, ticket.token))?.used).toBeUndefined();
    expect((await readPeerBaseRecord(join(root, 'peers'), 'sid-current'))?.boundName).toBeUndefined();
    const engine = await readFile(join(stateRoot, 'logs/engine.jsonl'), 'utf8').catch(() => '');
    expect(engine).not.toContain('adopt-anchor-');
  });
});
