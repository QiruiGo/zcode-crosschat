import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from '../mcp/identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, writeSession } from '../core/registry.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import type { ToolDeps } from '../mcp/core.js';

const SID = 'sid-active-and-stopped';
let root: string;
let stateRoot: string;
let deps: ToolDeps;
let lead: ToolClientConnection;
let member: ToolClientConnection;
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-active-stopped-hint-');
  stateRoot = join(root, '.crosschat');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  await mkdir(deps.env.XC_MESSAGING_DIR!, { recursive: true });
  saved = [];
  for (const key of ['ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'CLAUDE_SESSION_ID', 'XC_MESSAGING_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    saved.push([key, process.env[key]]);
  }
  process.env['ZCODE_PROJECT_DIR'] = root;
  delete process.env['CLAUDE_PROJECT_DIR'];
  process.env['CLAUDE_SESSION_ID'] = SID;
  process.env['XC_MESSAGING_DIR'] = deps.env.XC_MESSAGING_DIR;
  process.env['HOME'] = root;
  process.env['USERPROFILE'] = root;
  process.env['APPDATA'] = join(root, 'AppData', 'Roaming');
  process.env['LOCALAPPDATA'] = join(root, 'AppData', 'Local');
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now });
  team.members.push(
    { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: now, lastSeen: now },
    { key: 'worker', sessionId: SID, role: 'worker', joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  for (const [key, sid] of [['lead', 'sid-lead'], ['worker', SID]] as const) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
    await bindName(stateRoot, key, { sessionId: sid, role: key === 'lead' ? 'peer' : 'worker', registeredAt: now });
  }
  [lead, member] = await Promise.all([
    connectToolClient(deps, { transportSessionId: 'conn-lead' }),
    connectToolClient(deps, { transportSessionId: 'conn-worker' }),
  ]);
  identityStore.bind('conn-lead', { sessionKey: 'xc:default:lead', teamId: 'default', name: 'lead', agentKey: 'lead', sessionId: 'sid-lead', role: 'peer', boundAt: now });
  identityStore.bind('conn-worker', { sessionKey: 'xc:default:worker', teamId: 'default', name: 'worker', agentKey: 'worker', sessionId: SID, role: 'worker', boundAt: now });
});

afterEach(async () => {
  await Promise.all([lead.close(), member.close()]);
  for (const [key, value] of saved.splice(0)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function stopWorkerAndAddActiveAlias(): Promise<void> {
  const stopped = await callToolWithWire(lead, 'xc_team', { action: 'member-stop', name: 'worker' });
  expect(stopped.result.isError, JSON.stringify(stopped.result)).not.toBe(true);
  const now = Date.now();
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.push({ key: 'active-alias', sessionId: SID, role: 'worker', joinedAt: now, lastSeen: now });
  await writeTeam(stateRoot, team);
  await bindName(stateRoot, 'active-alias', { sessionId: SID, role: 'worker', registeredAt: now });
}

async function runStop(): Promise<string> {
  vi.resetModules();
  delete process.env['CLAUDE_SESSION_ID'];
  const shared = await import('./shared.js');
  const input = vi.spyOn(shared, 'readStdinPayload').mockReturnValue(undefined);
  const { runStopHook } = await import('./stop.js');
  input.mockReturnValue({
    raw: { session_id: SID },
    str: (snake: string, camel: string) => snake === 'session_id' || camel === 'sessionId' ? SID : undefined,
  });
  let output = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
    output += String(args[0]);
    const callback = args.find((arg) => typeof arg === 'function') as ((error?: Error | null) => void) | undefined;
    if (callback !== undefined) queueMicrotask(() => callback());
    return true;
  });
  try { await runStopHook(); } finally { spy.mockRestore(); }
  return output;
}

describe('stopped final hints with an active alias', () => {
  it('keeps active tools available when only stopped final mail is shown', async () => {
    await stopWorkerAndAddActiveAlias();
    const output = await runStop();
    expect(output.trim().split('\n')).toHaveLength(1);
    const payload = JSON.parse(output.trim()) as Record<string, unknown>;
    expect(payload['decision']).toBeUndefined();
    const text = String(payload['additionalContext']);
    expect(text).not.toContain('本会话的成员身份已停用');
    expect(text).not.toContain('队内工具不可用');
    expect(text).not.toContain('不要重试');
    expect(text).toContain('活跃成员身份照常可用');
    expect(text).toContain('仅展示一次');
    expect(text).toContain('不要对已停用成员调用 xc_read');
    const team = (await readTeam(stateRoot, 'default'))!;
    const finalId = team.stopNotices![0]!.shutdownMessageId;
    expect((await readMailbox(stateRoot, 'default', 'worker')).find((message) => message.id === finalId)?.guardAt)
      .toEqual(expect.any(Number));
    expect((await runStop()).trim()).toBe('');
  });

  it('names the stopped identity while guiding reads for active unread', async () => {
    await stopWorkerAndAddActiveAlias();
    const assignment = createMessage('lead', 'active-alias', JSON.stringify({
      type: 'task-assignment', taskId: 'active-task', prompt: 'handle active work',
    }), { taskId: 'active-task' });
    await appendMailbox(stateRoot, 'default', 'active-alias', assignment);
    const output = await runStop();
    expect(output.trim().split('\n')).toHaveLength(1);
    const payload = JSON.parse(output.trim()) as Record<string, unknown>;
    expect(payload['decision']).toBe('block');
    const text = String(payload['reason']);
    expect(text).toContain('xc_read({scope:"inbox", thread:"active-task"})');
    expect(text).toContain('已停用的成员身份 worker 不可再用队内工具');
    expect(text).toContain('不要以它重试');
    expect(text).toContain('其收尾消息仅展示一次');
    expect(text).not.toContain('本会话的成员身份已停用');
    expect(text).not.toContain('队内工具不可用');
    expect(text).not.toContain('不要重试');
    expect(text).not.toContain('xc_read({scope:"inbox", thread:"worker"})');
  });

  it('keeps the original wording when every bound identity is stopped', async () => {
    const stopped = await callToolWithWire(lead, 'xc_team', { action: 'member-stop', name: 'worker' });
    expect(stopped.result.isError, JSON.stringify(stopped.result)).not.toBe(true);
    const output = await runStop();
    const payload = JSON.parse(output.trim()) as Record<string, unknown>;
    expect(payload['decision']).toBeUndefined();
    expect(String(payload['additionalContext'])).toContain(
      '行动提示：本会话的成员身份已停用，队内工具不可用，不要重试。以上收尾消息仅展示一次。',
    );
  });
});
