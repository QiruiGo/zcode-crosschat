/** Real member-stop delivery followed by the production Stop and PromptSubmit hooks. */
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, createTemporaryFixtureRoot, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from '../mcp/identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, writeSession } from '../core/registry.js';
import { acknowledgeMailbox, appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { mustProcessMessage } from '../core/mail-summary.js';
import type { TeamMessage } from '../core/types.js';
import type { ToolDeps } from '../mcp/core.js';

const SID = 'sid-stopped';
let root: string;
let stateRoot: string;
let deps: ToolDeps;
let lead: ToolClientConnection;
let member: ToolClientConnection;
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = createTemporaryFixtureRoot('xc-stopped-hook-');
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

async function stopMember(): Promise<void> {
  const stopped = await callToolWithWire(lead, 'xc_team', { action: 'member-stop', name: 'worker' });
  expect(stopped.result.isError, JSON.stringify(toolPayload(stopped.result))).not.toBe(true);
}

async function seedFinalBatch(): Promise<TeamMessage[]> {
  const team = (await readTeam(stateRoot, 'default'))!;
  const fact = team.stopNotices![0]!;
  const finals = Array.from({ length: 12 }, (_, index) => createMessage('lead', 'worker',
    JSON.stringify({ type: 'shutdown-request', message: `final-batch-${String(index).padStart(2, '0')}` })));
  for (const message of finals) await appendMailbox(stateRoot, 'default', 'worker', message);
  fact.shutdownMessageId = finals[0]!.id;
  fact.notices = finals;
  await writeTeam(stateRoot, team);
  return finals;
}

async function appendActiveUrgent(turn: number): Promise<TeamMessage> {
  const message = createMessage('lead', 'active-alias', `active urgent ${turn}`, { urgent: true });
  await appendMailbox(stateRoot, 'default', 'active-alias', message);
  return message;
}

async function hookInput(): Promise<void> {
  vi.resetModules();
  // PromptSubmit has no separate explicit entry: clear the env fallback so
  // its automatic production entry receives the session only from stdin.
  delete process.env['CLAUDE_SESSION_ID'];
  const shared = await import('./shared.js');
  vi.spyOn(shared, 'readStdinPayload').mockReturnValue({
    raw: { session_id: SID },
    str: (snake: string, camel: string) => snake === 'session_id' || camel === 'sessionId' ? SID : undefined,
  });
}

async function runStop(): Promise<string> {
  vi.resetModules();
  // Keep the module's automatic entry silent, then supply stdin only to the
  // explicit production entry so this test exercises exactly one Stop.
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

async function runPrompt(): Promise<string> {
  await hookInput();
  let output = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
    output += String(args[0]);
    const callback = args.find((arg) => typeof arg === 'function') as ((error?: Error | null) => void) | undefined;
    if (callback !== undefined) queueMicrotask(() => callback());
    return true;
  });
  try {
    await import('./prompt-submit.js');
    await vi.waitFor(() => expect(output).not.toBe(''));
  } finally { spy.mockRestore(); }
  return output;
}

function context(raw: string): string {
  return String((JSON.parse(raw.trim()) as Record<string, unknown>)['additionalContext'] ?? '');
}

describe('stopped final hook injection', () => {
  it('shows real stop frames once at Stop, never blocks, and never injects them again', async () => {
    await stopMember();
    const fact = (await readTeam(stateRoot, 'default'))!.stopNotices![0]!;
    const finalMail = (await readMailbox(stateRoot, 'default', 'worker')).filter((message) => message.id === fact.shutdownMessageId);
    expect(finalMail).toHaveLength(1);
    expect(mustProcessMessage(finalMail[0]!)).toBe(true);
    const before = await readMailbox(stateRoot, 'default', 'worker');

    const first = await runStop();
    expect(first.trim()).not.toBe('');
    expect(first.trim().split('\n')).toHaveLength(1);
    const firstPayload = JSON.parse(first.trim().split('\n').at(-1)!) as Record<string, unknown>;
    expect(firstPayload['decision']).toBeUndefined();
    expect(String(firstPayload['additionalContext'])).toContain(finalMail[0]!.content);
    expect(String(firstPayload['additionalContext'])).toContain('本会话的成员身份已停用，队内工具不可用，不要重试');
    expect(String(firstPayload['additionalContext'])).not.toContain('xc_read');
    expect(String(firstPayload['additionalContext']).split('\n')).not.toContain('。');

    const promptAfterStop = context(await runPrompt());
    expect(promptAfterStop).not.toContain(finalMail[0]!.content);
    expect(promptAfterStop).not.toContain('成员已停用');
    expect((await runStop()).trim()).toBe('');
    expect(context(await runPrompt())).not.toContain(finalMail[0]!.content);
    expect(await readMailbox(stateRoot, 'default', 'worker')).toEqual(before.map((message) =>
      message.id === fact.shutdownMessageId ? { ...message, guardAt: expect.any(Number) } : message));
  });

  it('keeps the stopped-member action when an active alias blocks the same Stop', async () => {
    await stopMember();
    const now = Date.now();
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members.push({ key: 'active-alias', sessionId: SID, role: 'worker', joinedAt: now, lastSeen: now });
    await writeTeam(stateRoot, team);
    await bindName(stateRoot, 'active-alias', { sessionId: SID, role: 'worker', registeredAt: now });
    const urgent = createMessage('lead', 'active-alias', 'active alias urgent', { urgent: true });
    await appendMailbox(stateRoot, 'default', 'active-alias', urgent);

    const output = await runStop();
    expect(output.trim().split('\n')).toHaveLength(1);
    const payload = JSON.parse(output.trim()) as Record<string, unknown>;
    expect(payload['decision']).toBe('block');
    expect(String(payload['reason'])).toContain('已停用的成员身份 worker 不可再用队内工具');
    expect(String(payload['reason'])).not.toContain('本会话的成员身份已停用');
    expect(String(payload['reason'])).toContain('xc_read(');
  });

  it('keeps blocking receipts aligned across truncated mixed batches', async () => {
    await stopMember();
    const finals = await seedFinalBatch();
    const now = Date.now();
    const team = (await readTeam(stateRoot, 'default'))!;
    team.members.push({ key: 'active-alias', sessionId: SID, role: 'worker', joinedAt: now, lastSeen: now });
    await writeTeam(stateRoot, team);
    await bindName(stateRoot, 'active-alias', { sessionId: SID, role: 'worker', registeredAt: now });

    const shown = new Set<string>();
    for (let turn = 0; turn < 20 && shown.size < finals.length; turn += 1) {
      const active = await appendActiveUrgent(turn);
      const output = await runStop();
      expect(output.trim().split('\n')).toHaveLength(1);
      const payload = JSON.parse(output.trim()) as Record<string, unknown>;
      expect(payload['decision']).toBe('block');
      const reason = String(payload['reason']);
      const lines = reason.split('\n');
      expect(lines.length).toBeLessThanOrEqual(10);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(160);
      expect(reason).not.toContain('行摘要见 xc_read');
      if (turn === 0) {
        expect(reason).toContain('已停用成员的收尾消息下次 Stop 继续展示，其余见 xc_read');
      }
      const batch = finals.filter((message) => reason.includes(`final-batch-${String(finals.indexOf(message)).padStart(2, '0')}`));
      expect(batch.length).toBeGreaterThan(0);
      for (const message of batch) {
        expect(shown.has(message.id)).toBe(false);
        shown.add(message.id);
      }
      const stored = await readMailbox(stateRoot, 'default', 'worker');
      expect(stored.filter((message) => message.guardAt !== undefined).map((message) => message.id).sort())
        .toEqual([...shown].sort());
      expect((await readMailbox(stateRoot, 'default', 'active-alias')).find((message) => message.id === active.id)?.guardAt)
        .toBeDefined();
      await acknowledgeMailbox(stateRoot, 'default', 'active-alias', [active.id]);
    }
    expect(shown.size).toBe(finals.length);
    expect((await runStop()).trim()).toBe('');
  });

  it('receipts only the final messages that fit each Stop display batch', async () => {
    await stopMember();
    const team = (await readTeam(stateRoot, 'default'))!;
    const fact = team.stopNotices![0]!;
    const finals = Array.from({ length: 12 }, (_, index) => createMessage('lead', 'worker',
      JSON.stringify({ type: 'shutdown-request', message: `final-batch-${String(index).padStart(2, '0')}` })));
    for (const message of finals) await appendMailbox(stateRoot, 'default', 'worker', message);
    fact.shutdownMessageId = finals[0]!.id;
    fact.notices = finals;
    await writeTeam(stateRoot, team);

    const shown = new Set<string>();
    for (let turn = 0; turn < 3; turn += 1) {
      const output = await runStop();
      expect(output.trim(), `Stop batch ${turn + 1}`).not.toBe('');
      expect(output.trim().split('\n')).toHaveLength(1);
      const payload = JSON.parse(output.trim()) as Record<string, unknown>;
      expect(payload['decision']).toBeUndefined();
      const text = String(payload['additionalContext']);
      const batch = finals.filter((message) => text.includes(`final-batch-${String(finals.indexOf(message)).padStart(2, '0')}`));
      expect(batch.length).toBeGreaterThan(0);
      for (const message of batch) {
        expect(shown.has(message.id)).toBe(false);
        shown.add(message.id);
      }
      const stored = await readMailbox(stateRoot, 'default', 'worker');
      expect(stored.filter((message) => message.guardAt !== undefined).map((message) => message.id).sort())
        .toEqual([...shown].sort());
    }
    expect(shown.size).toBe(finals.length);
    expect((await runStop()).trim()).toBe('');
  });
});
