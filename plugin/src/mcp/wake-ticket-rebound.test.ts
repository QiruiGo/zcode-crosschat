/** v0.10.10-04 第二步：普通唤醒票据的当前持有者复验。 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { appendTaskHistory, makeTask, newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { identityStore } from './identity.js';
import { bindName, readNames, readWakeNonce, writeSession } from '../core/registry.js';
import { engineLogFile } from '../core/paths.js';
import { attemptWake } from '../engine/wake.js';
import type { SpawnResumeOptions, SpawnResumeResult } from '../engine/resume-cli.js';
import type { WakeRequest } from '../engine/wake.js';
import type { CapacitySample } from '../core/capacity.js';

const gate = vi.hoisted(() => ({ hold: false, reached: false, release: undefined as (() => void) | undefined, interleave: undefined as (() => Promise<void>) | undefined, reads: 0, wakeCalls: [] as string[] }));
vi.mock('../engine/wake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/wake.js')>();
  return { ...actual, attemptWake: async (req: Parameters<typeof actual.attemptWake>[0]) => {
    gate.wakeCalls.push(`${req.toAgentKey}@${req.toSessionId}`);
    return actual.attemptWake(req);
  } };
});
vi.mock('../core/teamstate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/teamstate.js')>();
  return { ...actual, readTeam: async (...args: Parameters<typeof actual.readTeam>) => {
    gate.reads += 1;
    if (gate.hold && gate.reads === 2) {
      gate.reached = true;
      await new Promise<void>((resolve) => { gate.release = resolve; });
      await gate.interleave?.();
    }
    return actual.readTeam(...args);
  } };
});
let root: string;
let stateRoot: string;
let deps: { stateRoot: string; workspace: string; env: Record<string, string> };
let clients: Array<Awaited<ReturnType<typeof connectToolClient>>> = [];
let saved: Array<[string, string | undefined]> = [];
const OLD = 'sess-wake-old';
const NEW = 'sess-wake-new';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-wake-rebind-'));
  stateRoot = join(root, '.crosschat');
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    saved.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' } };
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'ldr', now });
  team.members.push({ key: 'ldr', sessionId: 'sess_ldr', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' }, { key: 'm1', sessionId: OLD, role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' });
  await writeTeam(stateRoot, team);
  for (const sid of ['sess_ldr', OLD, NEW]) await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  await bindName(stateRoot, 'm1', { sessionId: OLD, role: 'worker', registeredAt: now });
  gate.hold = false; gate.reads = 0; gate.wakeCalls = []; gate.reached = false; gate.release = undefined; gate.interleave = undefined;
  clients = [];
});
afterEach(async () => {
  gate.release?.(); gate.hold = false;
  for (const client of clients) await client.close();
  for (const [key, value] of saved.splice(0)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(root, { recursive: true, force: true });
});
function req(overrides: Partial<WakeRequest> = {}): WakeRequest {
  const capacitySample: CapacitySample = { sampledAt: Date.now(), totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3, watermark: 0.5, steadyTreeBytes: 1024 ** 3, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null };
  return { stateRoot, teamId: 'default', toAgentKey: 'm1', toSessionId: OLD, workspace: root, reason: 'message', receiptIds: [], ticket: 'wake', env: { XC_WAKE_ENABLED: 'true' }, cfg: { zcodeExe: 'Z.exe', zcodeCjs: 'z.cjs' }, capacitySample, watchWindowMs: 0, lifecycleWindowMs: 100, ...overrides };
}
async function rebind(): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.find((member) => member.key === 'm1')!.sessionId = NEW;
  await writeTeam(stateRoot, team);
  await bindName(stateRoot, 'm1', { sessionId: NEW, role: 'worker', registeredAt: Date.now() });
}
async function events(): Promise<Array<Record<string, unknown>>> {
  try { return (await readFile(engineLogFile(stateRoot), 'utf8')).split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>); } catch { return []; }
}
async function connect(): Promise<Awaited<ReturnType<typeof connectToolClient>>> {
  const connection = await connectToolClient(deps, { transportSessionId: 'wake-register' });
  clients.push(connection);
  return connection;
}

describe('v0.10.10-04 唤醒票据复验', () => {
  it('W1 签票后换人：旧票注册被拒且不消费，名字表与成员行保持新持有者', async () => {
    const spawn = vi.fn((opts: SpawnResumeOptions): SpawnResumeResult => { opts.onHelperSpawned?.(0x7ffffff0); return { pid: 4242, logFile: opts.logFile }; });
    await attemptWake(req({ spawn, pidAliveProbe: () => false }));
    const dir = join(stateRoot, 'registry', 'wake');
    const files = (await readdir(dir)).filter((name) => name.endsWith('.json'));
    let token = '';
    for (const file of files) {
      const candidate = file.replace(/\.json$/, '');
      const nonce = await readWakeNonce(stateRoot, candidate);
      if (nonce?.agentKey === 'm1' && nonce.sid === OLD) { token = candidate; break; }
    }
    expect(token).not.toBe('');
    await rebind();
    const connection = await connect();
    const result = await callTool(connection.client, 'xc_identify', { name: 'm1', sessionId: OLD, wakeToken: token });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: 'wake_target_rebound', ticketSessionId: OLD, holderSessionId: NEW });
    const stored = JSON.parse(await readFile(join(stateRoot, 'registry', 'wake', `${token}.json`), 'utf8')) as { used?: boolean };
    expect(stored.used).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members.find((member) => member.key === 'm1')!.sessionId).toBe(NEW);
    expect((await events()).some((event) => event['event'] === 'wake-target-rebound')).toBe(true);
  });

  it('W2 取目标后换人：签票前放弃，不签票、不 spawn、delivered=mailbox', async () => {
    gate.hold = true;
    gate.interleave = rebind;
    const spawn = vi.fn((opts: SpawnResumeOptions): SpawnResumeResult => { opts.onHelperSpawned?.(0x7ffffff1); return { pid: 4242, logFile: opts.logFile }; });
    const pending = attemptWake(req({ spawn, pidAliveProbe: () => false }));
    for (let index = 0; index < 500 && !gate.reached; index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(gate.reached).toBe(true);
    gate.release?.();
    const result = await pending;
    expect(result.delivered).toBe('mailbox');
    expect(spawn).not.toHaveBeenCalled();
    expect((await readdir(join(stateRoot, 'registry', 'wake')).catch(() => [])).filter((name) => name.endsWith('.json'))).toHaveLength(0);
    expect((await events()).some((event) => event['event'] === 'wake-abandoned-rebound')).toBe(true);
  });



  it('W2-steer 签票前换人：同样挂 steer 降级回执与审计', async () => {
    gate.hold = true;
    gate.interleave = rebind;
    const pending = attemptWake(req({ steer: { by: 'ldr' }, pidAliveProbe: () => false }));
    for (let index = 0; index < 500 && !gate.reached; index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(gate.reached).toBe(true);
    gate.release?.();
    const result = await pending;
    expect(result.delivered).toBe('mailbox');
    expect(result.steer).toBeDefined();
    expect(JSON.stringify(result.steer)).toContain('换人');
    expect((await events()).filter((event) => event['event'] === 'steer-degraded')).toHaveLength(1);
  });

  it('W5 解除路径取到目标后换人：不唤醒且 wakeSkipped=rebound', async () => {
    const team = (await readTeam(stateRoot, 'default'))!;
    const task = makeTask(team, { title: 'blocked', prompt: 'blocked', to: 'm1', createdBy: 'ldr' }, Date.now());
    task.status = 'blocked'; task.preBlockedStatus = 'claimed'; task.assignee = 'm1'; task.attempt = 1; task.attemptId = 'attempt-w5';
    appendTaskHistory(task, 'blocked', 'm1', 'test', Date.now());
    await writeTeam(stateRoot, team);
    const connection = await connectToolClient(deps, { transportSessionId: 'wake-unblock-lead' });
    clients.push(connection);
    identityStore.bind('wake-unblock-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_ldr', role: 'worker', boundAt: Date.now() });
    gate.reads = 0; gate.hold = true; gate.interleave = rebind;
    const pending = callTool(connection.client, 'xc_team', { action: 'unblock', taskId: task.id });
    for (let index = 0; index < 500 && !gate.reached; index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(gate.reached).toBe(true);
    gate.release?.();
    const result = await pending;
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(toolPayload(result)).toMatchObject({ wakeSkipped: 'rebound' });
    expect(gate.wakeCalls).toEqual([]);
    expect(String(result.content[0]?.text)).toContain('已入箱（未尝试唤醒：该花名已换人）');
  });
  it('W4 名字表陈旧但成员行仍是票据目标：不误拒', async () => {
    const { createWakeNonce } = await vi.importActual<typeof import('../core/registry.js')>('../core/registry.js');
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members.find((member) => member.key === 'm1')!.sessionId = NEW;
    await writeTeam(stateRoot, team);
    // 成员行已换人，票据目标必须改为新会话；名字表故意留旧绑定。
    const current = await createWakeNonce(stateRoot, { teamId: 'default', agentKey: 'm1', sid: NEW });
    const connection = await connect();
    const result = await callTool(connection.client, 'xc_identify', { name: 'm1', sessionId: NEW, wakeToken: current.token });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect((await readNames(stateRoot))['m1']?.sessionId).toBe(NEW);
  });
});
