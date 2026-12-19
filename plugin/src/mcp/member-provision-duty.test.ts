/**
 * v0.10.10-04 审查后修订正式回归。
 * 每条用例经真实 MCP 入口逐条断言；所有写入都发生在系统 TEMP 下的临时状态根。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';





import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, writeSession } from '../core/registry.js';
import { engineLogFile } from '../core/paths.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { provisionMember } from '../engine/provision.js';
import { attemptWake } from '../engine/wake.js';
import type { ToolDeps } from './core.js';
import type { CapacitySample } from '../core/capacity.js';
import type { SpawnResumeOptions, SpawnResumeResult } from '../engine/resume-cli.js';
import type { WakeRequest, WakeResult } from '../engine/wake.js';

const probe = vi.hoisted(() => ({
  rebindBeforeWake: false,
  wakeCalls: [] as string[],
  doRebind: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('../engine/provision.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/provision.js')>();
  return { ...actual, provisionMember: vi.fn() };
});
const mockedProvision = vi.mocked(provisionMember);

vi.mock('../engine/wake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/wake.js')>();
  return {
    ...actual,
    attemptWake: async (req: WakeRequest): Promise<WakeResult> => {
      probe.wakeCalls.push(`${req.toAgentKey}@${req.toSessionId}`);
      if (probe.rebindBeforeWake) await probe.doRebind?.();
      return actual.attemptWake(req);
    },
  };
});

const OLD_SID = 'sess_probe_old';
const NEW_SID = 'sess_probe_new';
let root: string;
let stateRoot: string;
let peerRoot: string;
let deps: ToolDeps;
let clients: Array<Awaited<ReturnType<typeof connectToolClient>>>;
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-review-probe-'));
  stateRoot = join(root, '.crosschat');
  peerRoot = join(root, 'peers');
  saved = [];
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    saved.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' } };
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'ldr', now });
  team.members.push(
    { key: 'ldr', sessionId: 'sess_probe_ldr', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
    { key: 'm1', sessionId: OLD_SID, role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
    { key: 'm2', sessionId: 'sess_probe_m2', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' },
  );
  team.leadKey = 'ldr';
  await writeTeam(stateRoot, team);
  for (const sid of ['sess_probe_ldr', OLD_SID, NEW_SID, 'sess_probe_m2', 'sess_probe_m3']) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  }
  await bindName(stateRoot, 'm1', { sessionId: OLD_SID, role: 'worker', registeredAt: now });
  mockedProvision.mockReset();
  probe.rebindBeforeWake = false;
  probe.wakeCalls = [];
  clients = [];
  for (const id of ['lead', 'lead2', 'old', 'old2', 'fresh']) clients.push(await connectToolClient(deps, { transportSessionId: `transport-${id}` }));
  identityStore.bind('transport-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_probe_ldr', role: 'worker', boundAt: now });
  identityStore.bind('transport-lead2', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_probe_ldr', role: 'worker', boundAt: now });
  identityStore.bind('transport-old', { sessionKey: 'xc:default:m1', teamId: 'default', name: 'm1', agentKey: 'm1', sessionId: OLD_SID, role: 'worker', boundAt: now });
  identityStore.bind('transport-old2', { sessionKey: 'xc:default:m1', teamId: 'default', name: 'm1', agentKey: 'm1', sessionId: OLD_SID, role: 'worker', boundAt: now });
});

afterEach(async () => {
  for (const connection of clients ?? []) await connection.close().catch(() => undefined);
  for (const id of ['lead', 'lead2', 'old', 'old2', 'fresh', 'refuse-lead']) identityStore.unbind(`transport-${id}`);
  for (const [key, value] of saved?.splice(0) ?? []) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

function client(id: string): Client {
  return (clients[['lead', 'lead2', 'old', 'old2', 'fresh'].indexOf(id)]?.client) as Client;
}
async function rebind(): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.find((member) => member.key === 'm1')!.sessionId = NEW_SID;
  await writeTeam(stateRoot, team);
  await bindName(stateRoot, 'm1', { sessionId: NEW_SID, role: 'worker', registeredAt: Date.now() });
}
async function events(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await readFile(engineLogFile(stateRoot), 'utf8')).split('\n').filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch { return []; }
}
function wakeReq(overrides: Partial<WakeRequest> = {}): WakeRequest {
  const capacitySample: CapacitySample = { sampledAt: Date.now(), totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3, watermark: 0.5, steadyTreeBytes: 1024 ** 3, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null };
  const spawn = (opts: SpawnResumeOptions): SpawnResumeResult => { opts.onHelperSpawned?.(0x7ffffff2); return { pid: 4242, logFile: opts.logFile }; };
  return { stateRoot, teamId: 'default', toAgentKey: 'm1', toSessionId: OLD_SID, workspace: root, reason: 'message', receiptIds: [], ticket: 'probe', env: { XC_WAKE_ENABLED: 'true' }, cfg: { zcodeExe: 'Z.exe', zcodeCjs: 'z.cjs' }, capacitySample, watchWindowMs: 0, lifecycleWindowMs: 100, pidAliveProbe: () => false, spawn, ...overrides };
}

describe('v0.10.10-04 审查后修订：供给、职能与历史分页', () => {
  it('PD 供给窗口内主控改名：member-add 成功、成员 ready，旧连接下次调用失配', async () => {
    const renamed: Array<unknown> = [];
    mockedProvision.mockImplementation(async () => {
      const outcome = await callTool(client('lead'), 'xc_identify', { name: 'ldr-renamed', sessionId: 'sess_probe_ldr' });
      renamed.push({ isError: outcome.isError, payload: toolPayload(outcome)['error'] });
      return { sessionId: 'sess_probe_m3', providerId: 'p', modelId: 'm', reasoningLevel: 'max', welcomeResponse: 'ok', reprovisioned: false };
    });
    const add = await callTool(client('lead'), 'xc_team', { action: 'member-add', name: 'm3' });
    expect(add.isError, JSON.stringify(toolPayload(add))).toBeFalsy();
    expect(renamed).toHaveLength(1);
    expect(renamed[0]).toMatchObject({ isError: undefined, payload: undefined });
    let row: Record<string, unknown> | undefined;
    for (let index = 0; index < 400; index += 1) {
      row = (await readTeam(stateRoot, 'default'))?.members.find((member) => member.key === 'm3') as unknown as Record<string, unknown> | undefined;
      if (row !== undefined && row['state'] !== 'provisioning') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(row).toMatchObject({ state: 'ready', sessionId: 'sess_probe_m3' });
    const next = await callTool(client('lead2'), 'xc_overview', { view: 'team' });
    expect(next.isError).toBeFalsy(); // overview 豁免；随后用写入入口验证旧连接失配
    const beforeTeam = await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8');
    const beforeMail = await readMailbox(stateRoot, 'default', 'm2');
    const dispatch = await callTool(client('lead2'), 'xc_dispatch', { to: 'm2', title: 'old lead', prompt: 'refused' });
    expect(dispatch.isError).toBe(true);
    expect(toolPayload(dispatch)).toMatchObject({ error: 'not_a_member', agentKey: 'ldr' });
    expect(await readFile(join(stateRoot, 'teams', 'default', 'team.json'), 'utf8')).toBe(beforeTeam);
    expect(await readMailbox(stateRoot, 'default', 'm2')).toEqual(beforeMail);
  });

  it('PF-1 已有旧身份的连接接管并声明 duty：注册后身份落盘且无 warning', async () => {
    const result = await callTool(client('old2'), 'xc_identify', { name: 'm1', sessionId: NEW_SID, takeover: true, duty: 'PF-1 新职能' });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect(toolPayload(result)['warnings']).toBeUndefined();
    expect((await readTeam(stateRoot, 'default'))!.members.find((member) => member.key === 'm1')).toMatchObject({ sessionId: NEW_SID, duty: 'PF-1 新职能' });
  });

  it('PI 已停员成员读非 tool_request 历史件：成功且照旧盖 consumedAt', async () => {
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members.find((member) => member.key === 'ldr')!.state = 'removed';
    await writeTeam(stateRoot, team);
    const message = createMessage('m2', 'ldr', 'PI plain history message', { deliveryClaimedAt: Date.now() });
    await appendMailbox(stateRoot, 'default', 'ldr', message);
    const result = await callTool(client('lead'), 'xc_read', { scope: 'mail', id: message.id });
    expect(result.isError, JSON.stringify(toolPayload(result))).toBeFalsy();
    expect((await readMailbox(stateRoot, 'default', 'ldr')).find((entry) => entry.id === message.id)?.consumedAt).toBeDefined();
  });

  it('PP 名字表绑第三会话而成员行仍旧：错误文案写明稳定事实与重试无用', async () => {
    await bindName(stateRoot, 'm1', { sessionId: 'sess_probe_other', role: 'worker', registeredAt: Date.now() });
    const result = await callTool(client('fresh'), 'xc_identify', { name: 'm1', sessionId: NEW_SID, takeover: true });
    expect(result.isError).toBe(true);
    expect(toolPayload(result)).toMatchObject({ error: 'takeover_precondition_changed' });
    expect(String(toolPayload(result)['message'])).toContain('sess_probe_other');
    expect(String(toolPayload(result)['message'])).toContain('retry is useless');
    expect((await readTeam(stateRoot, 'default'))!.members.find((member) => member.key === 'm1')?.sessionId).toBe(OLD_SID);
  });


  it('PC-2 真实 xc_relay steer：目标换人时回执与审计带真实降级原因', async () => {
    probe.rebindBeforeWake = true;
    probe.doRebind = rebind;
    const result = await callTool(client('lead'), 'xc_relay', { to: 'm1', msg: 'PC-2 steer message', steer: true });
    const payload = toolPayload(result) as Record<string, unknown>;
    expect(payload['delivered']).toBe('mailbox');
    expect(JSON.stringify(payload['interrupt'])).toContain('换人');
    const message = (await events()).find((event) => event['event'] === 'message');
    expect(message?.['steerResult']).toBeDefined();
    expect((await events()).filter((event) => event['event'] === 'steer-degraded')).toHaveLength(1);
  });

  it('PC-1 steer 目标已换人：返回 steer 降级块并落一条审计', async () => {
    await rebind();
    const result = await attemptWake(wakeReq({ toSessionId: OLD_SID, steer: { by: 'ldr' } }));
    expect(result.delivered).toBe('mailbox');
    expect(result.steer).toBeDefined();
    expect(JSON.stringify(result.steer)).toContain('换人');
    expect((await events()).filter((event) => event['event'] === 'steer-degraded')).toHaveLength(1);
  });
});
