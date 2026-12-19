/** v0.10.10-04 第二步：接管会话记录第四道闸与组合锁复核。 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, readNames, writeSession } from '../core/registry.js';
import { namesFile, teamFile } from '../core/paths.js';
import type { ToolDeps } from './core.js';

const harness = vi.hoisted(() => ({ arm: false, mutate: undefined as (() => Promise<void>) | undefined }));
vi.mock('../core/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/registry.js')>();
  return { ...actual, readSession: async (...args: Parameters<typeof actual.readSession>) => {
    const record = await actual.readSession(...args);
    if (harness.arm && args[1] === 'sess-takeover-old') await harness.mutate?.();
    return record;
  } };
});
const OLD = 'sess-takeover-old';
const NEW = 'sess-takeover-new';
const OTHER = 'sess-takeover-other';
let root: string;
let stateRoot: string;
let deps: ToolDeps;
let clients: Array<Awaited<ReturnType<typeof connectToolClient>>> = [];
let saved: Array<[string, string | undefined]> = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-takeover-lock-'));
  stateRoot = join(root, '.crosschat');
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    saved.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'm1', now });
  team.members.push({ key: 'm1', sessionId: OLD, role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' });
  await writeTeam(stateRoot, team);
  for (const sid of [OLD, NEW, OTHER]) await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  await bindName(stateRoot, 'm1', { sessionId: OLD, role: 'worker', registeredAt: now });
  harness.arm = false; harness.mutate = undefined;
  clients = [];
});
afterEach(async () => {
  harness.arm = false;
  for (const client of clients) await client.close();
  for (const [key, value] of saved.splice(0)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(root, { recursive: true, force: true });
});
async function identify(): Promise<Awaited<ReturnType<typeof callTool>>> {
  const connection = await connectToolClient(deps, { transportSessionId: 'takeover-new' });
  clients.push(connection);
  return callTool(connection.client, 'xc_identify', { name: 'm1', sessionId: NEW, takeover: true });
}
async function setOldRecord(extra: Record<string, unknown>): Promise<void> {
  await writeSession(stateRoot, { sessionId: OLD, cwd: root, startedAt: Date.now(), lastSeen: Date.now(), ...extra });
}
async function snapshot(): Promise<{ team: string; names: string }> {
  return { team: await readFile(teamFile(stateRoot, 'default'), 'utf8'), names: await readFile(namesFile(stateRoot), 'utf8') };
}

describe('v0.10.10-04 接管组合锁', () => {
  it('T1 同会话号重连走常规注册，不进入接管', async () => {
    const connection = await connectToolClient(deps, { transportSessionId: 'takeover-same' });
    clients.push(connection);
    const result = await callTool(connection.client, 'xc_identify', { name: 'm1', sessionId: OLD });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(toolPayload(result)['via']).toBe('hook');
  });

  it('T8 真实哑进程活时拒绝，退出后接管成功', async () => {
    const env = { ...process.env };
    delete env['ZCODE_PROJECT_DIR']; delete env['CLAUDE_SESSION_ID'];
    const script = 'console.log("ready"); process.stdin.resume(); process.stdin.on("data", (data) => { if (String(data).includes("exit")) process.exit(0); }); setTimeout(() => process.exit(0), 60000);';
    const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('dummy process did not become ready')), 5_000);
      child.once('error', reject);
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`dummy process exited early: ${code}`)); });
      child.stdout!.once('data', () => { clearTimeout(timer); resolve(); });
    });
    try {
      await setOldRecord({ liveness: 'running', pid: child.pid });
      const live = await identify();
      expect(live.isError).toBe(true);
      expect(toolPayload(live)).toMatchObject({ error: 'takeover_live_holder', source: 'session-record', boundPid: child.pid });
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.stdin!.write('exit\n');
      await exited;
      const dead = await identify();
      expect(dead.isError, JSON.stringify(toolPayload(dead))).toBeFalsy();
    } finally {
      if (child.exitCode === null) child.stdin!.write('exit\n');
    }
  }, 30_000);

  it('T2 目标成员行会话号为空 → 拒绝且零写入', async () => {
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members[0]!.sessionId = '';
    await writeTeam(stateRoot, team);
    const before = await snapshot();
    const result = await identify();
    expect(result.isError).toBe(true);
    expect(toolPayload(result)['error']).toBe('takeover_precondition_changed');
    expect(String(toolPayload(result)['message'])).toContain('empty session id');
    expect(String(toolPayload(result)['message'])).toContain('retry is useless');
    expect(await snapshot()).toEqual(before);
  });

  it('T3 会话记录缺进程号 → 放行', async () => {
    await setOldRecord({ liveness: 'running' });
    const result = await identify();
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe(NEW);
  });

  it('T4 记录自述 dead 且带活进程号 → 不认进程号，放行', async () => {
    await setOldRecord({ liveness: 'dead', pid: process.pid });
    const result = await identify();
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
  });

  it('T5 记录带活进程号 → takeover_live_holder 且 source=session-record', async () => {
    await setOldRecord({ liveness: 'running', pid: process.pid });
    const before = await snapshot();
    const result = await identify();
    expect(result.isError).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: 'takeover_live_holder', source: 'session-record', boundPid: process.pid });
    expect(await snapshot()).toEqual(before);
  });

  it('T6 记录带已退出进程号 → 放行', async () => {
    await setOldRecord({ liveness: 'running', pid: 0x7ffffff0 });
    const result = await identify();
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
  });

  it('T7 判活后换绑 → takeover_precondition_changed 且零副作用', async () => {
    await setOldRecord({ liveness: 'dead' });
    harness.arm = true;
    harness.mutate = async () => {
      const team = (await readTeam(stateRoot, 'default'))!;
      team.members[0]!.sessionId = OTHER;
      await writeTeam(stateRoot, team);
      await bindName(stateRoot, 'm1', { sessionId: OTHER, role: 'worker', registeredAt: Date.now() });
    };
    const result = await identify();
    expect(result.isError, JSON.stringify(toolPayload(result))).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: 'takeover_precondition_changed' });
    expect((await readTeam(stateRoot, 'default'))!.members[0]!.sessionId).toBe(OTHER);
    expect((await readNames(stateRoot))['m1']?.sessionId).toBe(OTHER);
  });
});
