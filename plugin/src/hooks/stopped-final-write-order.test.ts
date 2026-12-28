/** Failed-owner filtering and stopped-final stdout write ordering regressions. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { bindName, writeSession } from '../core/registry.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { collectBoundUnread } from './shared.js';

const SID = 'sid-stopped-write-order';
const pluginRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let root: string;
let stateRoot: string;
let saved: Array<[string, string | undefined]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-stopped-write-order-'));
  stateRoot = join(root, '.crosschat');
  saved = [];
  for (const key of ['ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'CLAUDE_SESSION_ID', 'XC_MESSAGING_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    saved.push([key, process.env[key]]);
  }
  process.env['ZCODE_PROJECT_DIR'] = root;
  process.env['CLAUDE_SESSION_ID'] = SID;
  process.env['XC_MESSAGING_DIR'] = join(root, 'peers');
  process.env['HOME'] = root;
  process.env['USERPROFILE'] = root;
  process.env['APPDATA'] = join(root, 'AppData', 'Roaming');
  process.env['LOCALAPPDATA'] = join(root, 'AppData', 'Local');
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'active', now,
    founder: { key: 'active', sessionId: SID, role: 'worker', joinedAt: now, lastSeen: now } });
  team.members.push({ key: 'failed', sessionId: SID, role: 'worker', joinedAt: now, lastSeen: now });
  await writeTeam(stateRoot, team);
  await writeSession(stateRoot, { sessionId: SID, cwd: root, startedAt: now, lastSeen: now });
  await bindName(stateRoot, 'active', { sessionId: SID, role: 'worker', registeredAt: now });
  await bindName(stateRoot, 'failed', { sessionId: SID, role: 'worker', registeredAt: now });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const [key, value] of saved.splice(0)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function setFailed(): Promise<void> {
  const team = (await readTeam(stateRoot, 'default'))!;
  team.members.find((member) => member.key === 'failed')!.state = 'failed';
  await writeTeam(stateRoot, team);
}

async function stopWithFinal(): Promise<string> {
  const team = (await readTeam(stateRoot, 'default'))!;
  const final = createMessage('lead', 'active', JSON.stringify({ type: 'shutdown-request', message: 'final-only-marker' }));
  await appendMailbox(stateRoot, 'default', 'active', final);
  team.members.find((member) => member.key === 'active')!.state = 'removed';
  team.stopNotices = [{ stopId: 'stop-write-order', targetKey: 'active', targetSessionId: SID, leadKey: 'lead',
    stoppedAt: Date.now(), taskIds: [], revokedReceiptMessageIds: [], shutdownMessageId: final.id, notices: [final] }];
  await writeTeam(stateRoot, team);
  return final.id;
}

async function stopWithWriteControl(control: (callback?: (error?: Error | null) => void) => void): Promise<void> {
  vi.resetModules();
  delete process.env['CLAUDE_SESSION_ID'];
  const shared = await import('./shared.js');
  // Keep the module's automatic entry silent, then supply stdin only to the
  // explicit production entry so exactly one Stop owns the session turn lock.
  const input = vi.spyOn(shared, 'readStdinPayload').mockReturnValue(undefined);
  vi.spyOn(shared, 'resolveHookContext').mockReturnValue({ workspace: root, stateRoot, sessionId: SID, event: 'Stop' });
  vi.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
    control(args.find((arg) => typeof arg === 'function') as ((error?: Error | null) => void) | undefined);
    return true;
  });
  const { runStopHook } = await import('./stop.js');
  input.mockReturnValue({
    raw: { session_id: SID },
    str: (snake: string, camel: string) => snake === 'session_id' || camel === 'sessionId' ? SID : undefined,
  });
  await runStopHook();
}

describe('failed member ownership', () => {
  it('collect-bound-unread-excludes-failed-member-mail', async () => {
    await setFailed();
    const marker = createMessage('lead', 'failed', 'failed-marker', { urgent: true });
    await appendMailbox(stateRoot, 'default', 'failed', marker);
    const collected = await collectBoundUnread(stateRoot, SID);
    expect(collected.names).toEqual(['active']);
    expect(collected.messages).toEqual([]);
    expect(collected.history).toEqual([]);
  });

  it('stop-does-not-block-or-display-failed-member-mail', async () => {
    await setFailed();
    const marker = createMessage('lead', 'failed', 'failed-stop-marker', { urgent: true });
    await appendMailbox(stateRoot, 'default', 'failed', marker);
    let writes = 0;
    await stopWithWriteControl((callback) => { writes += 1; callback?.(); });
    expect(writes).toBe(0);
    expect((await readMailbox(stateRoot, 'default', 'failed')).find((message) => message.id === marker.id)?.guardAt).toBeUndefined();
  });

  it('prompt-submit-hides-failed-member-mail-without-consuming-it', async () => {
    await setFailed();
    const marker = createMessage('lead', 'failed', 'failed-marker', { urgent: true });
    await appendMailbox(stateRoot, 'default', 'failed', marker);
    const bundle = join(root, 'prompt-submit.mjs');
    await build({ entryPoints: [join(pluginRoot, 'src', 'hooks', 'prompt-submit.ts')], outfile: bundle,
      bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' });
    for (let turn = 0; turn < 2; turn += 1) {
      const child = await runProcess(bundle, true);
      expect(child.code, child.stderr).toBe(0);
      expect(child.stdout).not.toContain('failed-marker');
      expect(JSON.parse(child.stdout.trim())).toEqual({ additionalContext: '' });
    }
    expect((await readMailbox(stateRoot, 'default', 'failed')).find((message) => message.id === marker.id)?.consumedAt).toBeUndefined();
  });
});

describe('stopped final write ordering', () => {
  it('stop-receipts-only-after-the-stdout-write-callback', async () => {
    const id = await stopWithFinal();
    let callback: ((error?: Error | null) => void) | undefined;
    let finished = false;
    const running = stopWithWriteControl((writeCallback) => { callback = writeCallback; }).then(() => { finished = true; });
    await vi.waitFor(() => expect(callback).toBeDefined());
    expect(finished).toBe(false);
    expect((await readMailbox(stateRoot, 'default', 'active')).find((message) => message.id === id)?.guardAt).toBeUndefined();
    callback!();
    await running;
    expect((await readMailbox(stateRoot, 'default', 'active')).find((message) => message.id === id)?.guardAt).toEqual(expect.any(Number));
  });

  it('stop-blocking-response-receipts-only-after-stdout-handoff', async () => {
    const id = await stopWithFinal();
    const team = (await readTeam(stateRoot, 'default'))!;
    const now = Date.now();
    team.members.push({ key: 'active-alias', sessionId: SID, role: 'worker', joinedAt: now, lastSeen: now });
    await writeTeam(stateRoot, team);
    await bindName(stateRoot, 'active-alias', { sessionId: SID, role: 'worker', registeredAt: now });
    const urgent = createMessage('lead', 'active-alias', 'active-blocking-marker', { urgent: true });
    await appendMailbox(stateRoot, 'default', 'active-alias', urgent);
    let callback: ((error?: Error | null) => void) | undefined;
    const running = stopWithWriteControl((writeCallback) => { callback = writeCallback; });
    await vi.waitFor(() => expect(callback).toBeDefined());
    expect((await readMailbox(stateRoot, 'default', 'active')).find((message) => message.id === id)?.guardAt).toBeUndefined();
    callback!();
    await running;
    expect((await readMailbox(stateRoot, 'default', 'active')).find((message) => message.id === id)?.guardAt).toEqual(expect.any(Number));
    expect((await readMailbox(stateRoot, 'default', 'active-alias')).find((message) => message.id === urgent.id)?.guardAt).toEqual(expect.any(Number));
  });

  it('stop-write-error-leaves-final-mail-available-for-retry', async () => {
    const id = await stopWithFinal();
    await stopWithWriteControl((callback) => callback!(new Error('stdout closed')));
    expect((await readMailbox(stateRoot, 'default', 'active')).find((message) => message.id === id)?.guardAt).toBeUndefined();
    await stopWithWriteControl((callback) => callback!());
    expect((await readMailbox(stateRoot, 'default', 'active')).find((message) => message.id === id)?.guardAt).toEqual(expect.any(Number));
  });
});

interface ProcessResult { code: number | null; stdout: string; stderr: string }
function startProcess(
  script: string,
  onStdout?: () => void,
  onMessage?: (message: unknown) => void,
): ChildProcessWithoutNullStreams & { result: ProcessResult } {
  const child = spawn(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, ZCODE_PROJECT_DIR: root, CLAUDE_SESSION_ID: SID, XC_MESSAGING_DIR: join(root, 'peers') },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  const result: ProcessResult = { code: null, stdout: '', stderr: '' };
  const tracked = child as ChildProcessWithoutNullStreams & { result: ProcessResult };
  tracked.result = result;
  tracked.stdout!.setEncoding('utf8');
  tracked.stderr!.setEncoding('utf8');
  tracked.stdout!.on('data', (chunk: string) => { result.stdout += chunk; onStdout?.(); });
  tracked.stderr!.on('data', (chunk: string) => { result.stderr += chunk; });
  child.on('message', (message: unknown) => { onMessage?.(message); });
  child.once('exit', (code) => { result.code = code; });
  return tracked;
}
function runProcess(script: string, input = false): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = startProcess(script);
    const timer = setTimeout(() => { child.kill(); reject(new Error(`hook timed out: ${JSON.stringify(child.result)}`)); }, 15_000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); resolve({ ...child.result, code }); });
    child.stdin.end(input ? JSON.stringify({ session_id: SID, cwd: root }) : '{}');
  });
}

describe('stopped final process interruption recovery', () => {
  it('stop-process-killed-before-stdout-callback-replays-final-mail', async () => {
    const id = await stopWithFinal();
    const bundle = join(root, 'stop.mjs');
    await build({ entryPoints: [join(pluginRoot, 'src', 'hooks', 'stop.ts')], outfile: bundle,
      bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' });
    const runner = join(root, 'stop-before-callback.mjs');
    // Flush the complete JSON but deliberately withhold the write callback.
    // The parent kills the process in that deterministic interruption window.
    await writeFile(runner, [
      "const write = process.stdout.write.bind(process.stdout);",
      "process.stdout.write = (chunk, encoding) => {",
      "  write(chunk, typeof encoding === 'string' ? encoding : 'utf8', () => process.send({ event: 'stdout-flushed' }));",
      "  return true;",
      "};",
      "await import('./stop.mjs');",
      '',
    ].join('\n'), 'utf8');
    const first = startProcess(runner, undefined, (message) => {
      if ((message as { event?: string })?.event === 'stdout-flushed') first.kill();
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        first.kill();
        reject(new Error('first Stop did not flush stdout'));
      }, 15_000);
      first.once('error', (error) => { clearTimeout(timer); reject(error); });
      first.once('exit', () => { clearTimeout(timer); resolve(); });
      first.stdin.end(JSON.stringify({ session_id: SID, cwd: root }));
    });
    expect(JSON.parse(first.result.stdout.trim())).toHaveProperty('additionalContext');
    expect(first.result.stdout).toContain('final-only-marker');
    expect((await readMailbox(stateRoot, 'default', 'active')).find((message) => message.id === id)?.guardAt).toBeUndefined();

    const second = await runProcess(bundle);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toContain('final-only-marker');
    expect((await readMailbox(stateRoot, 'default', 'active')).find((message) => message.id === id)?.guardAt).toEqual(expect.any(Number));
  });
});
