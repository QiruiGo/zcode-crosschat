/** prompt/stop consume only stopNotices-authorized final messages. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import { bindName, writeSession } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import type { StopNoticeRecord } from '../core/types.js';
import type { HookContext } from './shared.js';

const SID = 'stopped-sid';
let root: string;
let stateRoot: string;
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-stopped-final-'));
  stateRoot = join(root, '.crosschat');
  saved = [];
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'XC_MESSAGING_DIR']) saved.push([key, process.env[key]]);
  process.env['HOME'] = root; process.env['USERPROFILE'] = root;
  process.env['APPDATA'] = join(root, 'AppData', 'Roaming'); process.env['LOCALAPPDATA'] = join(root, 'AppData', 'Local');
  process.env['HOMEDRIVE'] = root.slice(0, 2); process.env['HOMEPATH'] = root.slice(2);
  process.env['XC_MESSAGING_DIR'] = join(root, 'peers');
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'm', now,
    founder: { key: 'm', sessionId: SID, role: 'worker', joinedAt: now, lastSeen: now } });
  await writeTeam(stateRoot, team);
  await writeSession(stateRoot, { sessionId: SID, cwd: root, startedAt: now, lastSeen: now, boundName: 'm' });
  await bindName(stateRoot, 'm', { sessionId: SID, role: 'worker', registeredAt: now });
  const ordinary = createMessage('lead', 'm', 'ordinary unread must stay hidden');
  const final = createMessage('lead', 'm', JSON.stringify({ type: 'shutdown-request', message: 'authorized final shutdown' }));
  await appendMailbox(stateRoot, 'default', 'm', ordinary);
  await appendMailbox(stateRoot, 'default', 'm', final);
  const fact: StopNoticeRecord = { stopId: 'stop-1', targetKey: 'm', targetSessionId: SID,
    leadKey: 'm', stoppedAt: now, taskIds: [], revokedReceiptMessageIds: [],
    shutdownMessageId: final.id, notices: [final] };
  const current = (await readTeam(stateRoot, 'default'))!;
  current.stopNotices = [fact];
  current.members[0]!.state = 'removed';
  await writeTeam(stateRoot, current);
});
afterEach(async () => {
  for (const [key, value] of saved.splice(0)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  vi.restoreAllMocks();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function mockShared(): Promise<void> {
  vi.resetModules();
  const shared = await import('./shared.js');
  vi.spyOn(shared, 'readStdinPayload').mockReturnValue({
    raw: { session_id: SID },
    str: (keySnake, keyCamel) => keySnake === 'session_id' || keyCamel === 'sessionId' ? SID : undefined,
  });
  vi.spyOn(shared, 'resolveHookContext').mockReturnValue({ workspace: root, stateRoot, sessionId: SID, event: 'Stop' } as HookContext);
}
async function hooks(): Promise<{ stop: () => Promise<void> }> {
  await mockShared();
  const stop = await import('./stop.js');
  return { stop: stop.runStopHook };
}
async function capture(run: () => Promise<void>): Promise<string> {
  let text = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
    text += String(args[0]);
    const callback = args.find((arg) => typeof arg === 'function') as ((error?: Error | null) => void) | undefined;
    if (callback !== undefined) queueMicrotask(() => callback());
    return true;
  });
  try { await run(); return text; } finally { spy.mockRestore(); }
}
async function submit(): Promise<string> {
  await mockShared();
  return capture(async () => { await import('./prompt-submit.js'); await new Promise((resolve) => setTimeout(resolve, 150)); });
}
function context(text: string): string {
  return text.split('\n').map((line) => { try { return String((JSON.parse(line) as Record<string, unknown>)['additionalContext'] ?? ''); } catch { return ''; } }).join('\n');
}

describe('v0.10.12 stopped final production consumers', () => {
  it('prompt-submit never replays authorized final mail from a stopped member', async () => {
    const text = context(await submit());
    expect(text).not.toContain('authorized final shutdown');
    expect(text).not.toContain('ordinary unread must stay hidden');
  });
  it('stop renders authorized final mail once without a read action', async () => {
    const handle = await hooks();
    const first = context(await capture(handle.stop));
    expect(first).toContain('authorized final shutdown');
    expect(first).toContain('本会话的成员身份已停用，队内工具不可用，不要重试');
    expect(first).not.toContain('xc_read');
    expect(first).not.toContain('ordinary unread must stay hidden');
    expect(context(await capture(handle.stop))).toBe('');
  });
  it('missing stopNotices fail closed in both hooks', async () => {
    const team = (await readTeam(stateRoot, 'default'))!;
    delete team.stopNotices;
    await writeTeam(stateRoot, team);
    expect(context(await submit())).not.toContain('authorized final shutdown');
    const handle = await hooks();
    expect(context(await capture(handle.stop))).not.toContain('authorized final shutdown');
  });
  it('a stop fact for another session cannot expose final mail to this stopped session', async () => {
    const team = (await readTeam(stateRoot, 'default'))!;
    team.stopNotices![0]!.targetSessionId = 'another-sid';
    await writeTeam(stateRoot, team);
    expect(context(await submit())).not.toContain('authorized final shutdown');
    const handle = await hooks();
    expect(context(await capture(handle.stop))).not.toContain('authorized final shutdown');
  });
});
