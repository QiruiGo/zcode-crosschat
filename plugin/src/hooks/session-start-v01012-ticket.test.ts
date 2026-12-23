/** v0.10.12-06: real SessionStart child process against explicit temporary state. */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createWakeNonce, readNames, readSession, readWakeNonce, writeNames } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { readPeerBaseRecord } from '../core/peerdir.js';
import { withTeamLock } from '../core/lock.js';

let root: string;
let bundle: string;
let bundleRoot: string;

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
  await build({ entryPoints: [fileURLToPath(new URL('./session-start.ts', import.meta.url))], outfile: bundle,
    bundle: true, platform: 'node', target: 'node22', format: 'esm', logLevel: 'silent',
    plugins: [{ name: 'observe-real-ticket-consumption', setup(build) {
      build.onResolve({ filter: /^\.\.\/core\/registry\.js$/ }, () => ({ path: registryStub }));
    } }],
    alias: { 'node:child_process': stub } });
});
afterAll(async () => { await rm(bundleRoot, { recursive: true, force: true }); });
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'xc-v01012-hook-')); });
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

function runHook(): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(process.execPath, [bundle], { cwd: root, encoding: 'utf8', timeout: 20_000, windowsHide: true,
    input: JSON.stringify({ session_id: 'sid-current', source: 'startup' }),
    env: { ...process.env, ZCODE_PROJECT_DIR: root, XC_MESSAGING_DIR: join(root, 'peers'),
      XC_ADOPT_BY_PPID: '1', XC_WAKE_ENABLED: 'false', XC_WATCHDOG_MS: '0' } });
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

describe('v0.10.12-06 SessionStart ticket authorization', () => {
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
      await rm(join(stateRoot, 'registry/wake', `${ticket.token}.json`));
      afterMutation = await bindingSnapshot();
    });
    expect(child.status, child.stderr).toBe(0);
    expect(await readWakeNonce(stateRoot, ticket.token)).toBeUndefined();
    await expectBindingSnapshotUnchanged(afterMutation);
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
