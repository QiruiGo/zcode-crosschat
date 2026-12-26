/**
 * 独立审查探针 C（v0.10.10-04 / C2 钩子归属复验，真实钩子模块）——正式回归用例。
 * 驱动手法照 reprovision-stale-shutdown.test.ts：resetModules 后重新导入钩子模块族，
 * 把 readStdinPayload / resolveHookContext 钉到临时根。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, writeSession } from '../core/registry.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { engineLogFile } from '../core/paths.js';
import type { TeamState } from '../core/types.js';
import type { HookContext } from './shared.js';

const SID_LEAD = 'pc-lead-1';
const SID_OLD = 'pc-old-1';
const SID_NEW = 'pc-new-1';
let root: string;
let stateRoot: string;
let peerRoot: string;
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-review-probe-c-'));
  stateRoot = join(root, '.crosschat');
  peerRoot = join(root, 'peers');
  saved = [];
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'XC_MESSAGING_DIR']) {
    saved.push([key, process.env[key]]);
  }
  process.env['HOME'] = root; process.env['USERPROFILE'] = root;
  process.env['APPDATA'] = join(root, 'AppData', 'Roaming'); process.env['LOCALAPPDATA'] = join(root, 'AppData', 'Local');
  process.env['HOMEDRIVE'] = root.slice(0, 2); process.env['HOMEPATH'] = root.slice(2);
  process.env['XC_MESSAGING_DIR'] = peerRoot;
  const now = Date.now();
  const team: TeamState = {
    teamId: 'default', name: 'default', founderKey: 'ldr', leadKey: 'ldr', phase: 'open',
    members: [
      { key: 'ldr', sessionId: SID_LEAD, role: 'worker', joinedAt: now, lastSeen: now, state: 'ready' },
      { key: 'm1', sessionId: SID_OLD, role: 'worker', joinedAt: now, lastSeen: now, state: 'ready' },
    ],
    tasks: [], seq: 0, createdAt: now,
  };
  await writeTeam(stateRoot, team);
  for (const sid of [SID_LEAD, SID_OLD, SID_NEW]) await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
  await writeSession(stateRoot, { sessionId: SID_OLD, cwd: root, startedAt: now, lastSeen: now, boundName: 'm1' });
  await bindName(stateRoot, 'm1', { sessionId: SID_OLD, role: 'worker', registeredAt: now });
});
afterEach(async () => {
  for (const [key, value] of saved.splice(0)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

interface HookHandle { setSession(sid: string | undefined, event: string): void; stop: typeof import('./stop.js'); }
async function loadHooks(): Promise<HookHandle> {
  vi.resetModules();
  const shared = await import('./shared.js');
  let inputSessionId: string | undefined;
  vi.spyOn(shared, 'readStdinPayload').mockImplementation(() => inputSessionId === undefined ? undefined : ({
    raw: { session_id: inputSessionId },
    str: () => inputSessionId,
  }));
  const resolveSpy = vi.spyOn(shared, 'resolveHookContext');
  const setSession = (sid: string | undefined, event: string): void => {
    inputSessionId = sid;
    resolveSpy.mockReturnValue({ workspace: root, stateRoot, sessionId: sid, event } as HookContext);
  };
  setSession(undefined, 'Stop');
  const stop = await import('./stop.js');
  return { setSession, stop };
}
async function captureStdout(run: () => Promise<void>): Promise<string[]> {
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { writes.push(String(chunk)); return true; });
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 60));
    return writes;
  } finally { spy.mockRestore(); }
}
async function driveSubmit(hooks: HookHandle, sid: string): Promise<string[]> {
  hooks.setSession(sid, 'UserPromptSubmit');
  return captureStdout(async () => { await import('./prompt-submit.js'); });
}
async function driveStop(hooks: HookHandle, sid: string): Promise<string[]> {
  hooks.setSession(sid, 'Stop');
  return captureStdout(() => hooks.stop.runStopHook());
}
async function events(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await readFile(engineLogFile(stateRoot), 'utf8')).split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch { return []; }
}

async function additionalContext(writes: readonly string[]): Promise<string> {
  return writes.map((chunk) => {
    try { return String((JSON.parse(chunk) as Record<string, unknown>)['additionalContext'] ?? ''); } catch { return ''; }
  }).join('\n');
}
async function inconsistentBoard(marker: string): Promise<string> {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.find((member) => member.key === 'm1')!.sessionId = SID_NEW;
  await writeTeam(stateRoot, team); // 名字表仍绑旧会话号
  await appendMailbox(stateRoot, 'default', 'm1', createMessage('ldr', 'm1', marker, { interrupt: true }));
  return marker;
}

describe('v0.10.10-04 审查后修订：不一致盘面的钩子归属', () => {
  it('PC-C 旧会话回合开始不注入新持有者正文，Stop 连续两回合不拦截、不审计', async () => {
    const marker = await inconsistentBoard('PC-C 新持有者的插队未读正文');
    const hooks = await loadHooks();
    const submit = await additionalContext(await driveSubmit(hooks, SID_OLD));
    expect(submit).not.toContain(marker);
    const first = await driveStop(hooks, SID_OLD);
    const second = await driveStop(hooks, SID_OLD);
    expect(first.join('')).not.toContain('"decision":"block"');
    expect(second.join('')).not.toContain('"decision":"block"');
    expect((await events()).filter((event) => event['event'] === 'stop-guard-block')).toHaveLength(0);
    expect((await readMailbox(stateRoot, 'default', 'm1'))[0]?.guardAt).toBeUndefined();
    expect((await readMailbox(stateRoot, 'default', 'm1'))[0]?.consumedAt).toBeUndefined();
  });

  it('PC-D 旧会话自己的跨会话信照常注入，新持有者正文不外露', async () => {
    const marker = await inconsistentBoard('PC-D 新持有者的插队未读正文');
    const { appendPeerQueue } = await import('../core/peermsg.js');
    await appendPeerQueue(peerRoot, SID_OLD, { msgId: 'pc-d-1', from: 'bob', fromSessionId: 'pc-bob-1', hopChain: ['bob'], text: 'PC-D 发给旧会话自己的跨会话消息', ts: Date.now(), via: 'pipe' });
    const hooks = await loadHooks();
    const writes = await driveSubmit(hooks, SID_OLD);
    const context = await additionalContext(writes);
    expect(context).toContain('PC-D 发给旧会话自己的跨会话消息');
    expect(context).not.toContain(marker);
  });
});
