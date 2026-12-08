/** N1：跨进程冷却账读改写必须尊重同一把文件锁，不能被进程内锁假保护。 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { withFileLock } from '../core/lock.js';
import { waitChildExit } from '../test-setup/wait-child-exit.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
    await waitChildExit(child);
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function bundleRacer(dir: string): Promise<string> {
  const outfile = join(dir, 'racer.mjs');
  await build({
    stdin: {
      contents: `
        import { writeFileSync } from 'node:fs';
        import { attemptWake } from './engine/wake.js';
        const [stateRoot, workspace, target, callingFile] = process.argv.slice(2);
        writeFileSync(callingFile, String(process.pid));
        const result = await attemptWake({
          stateRoot, teamId: 'default', toAgentKey: target, toSessionId: 'sess_' + target,
          workspace, reason: 'dispatch', receiptIds: [], ticket: 'cross-process cooldown',
          env: { XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
        });
        console.log(JSON.stringify({ delivered: result.delivered, note: result.note }));
      `,
      resolveDir: SRC,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'silent',
  });
  return outfile;
}

function runRacer(entry: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [entry, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr!.on('data', (chunk) => { stderr += String(chunk); });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('v0.10.7 N1：冷却账跨进程互斥', () => {
  it('父进程持有 wake-alert-state 文件锁时，子进程不得读改写冷却账或落审计；释放后才完成', async () => {
    const root = mkdtempSync(join(tmpdir(), 'xc-n1-cross-lock-'));
    dirs.push(root);
    const stateRoot = join(root, '.crosschat');
    const team = newTeamState({
      teamId: 'default', founderKey: 'a', now: 1,
      founder: { key: 'a', sessionId: 'sess_a', role: 'worker', joinedAt: 1, lastSeen: 1 },
    });
    team.members.push({ key: 'b', sessionId: 'sess_b', role: 'worker', joinedAt: 1, lastSeen: 1 });
    await writeTeam(stateRoot, team);
    const entry = await bundleRacer(root);
    const callingFile = join(root, 'calling');
    let release!: () => void;
    let locked!: () => void;
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const holder = withFileLock(stateRoot, 'wake-alert-state', async () => { locked(); await hold; }, { waitMs: 2_000 });
    await acquired;
    let exited = false;
    const racer = runRacer(entry, [stateRoot, root, 'b', callingFile]).then((result) => { exited = true; return result; });
    try {
      await waitForFile(callingFile);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(exited).toBe(false);
      expect(existsSync(join(stateRoot, 'capacity', 'wake-alert-state.json'))).toBe(false);
      expect(existsSync(join(stateRoot, 'logs', 'engine.jsonl'))).toBe(false);
      release();
      const result = await racer;
      expect(result.code, result.stderr).toBe(0);
      const payload = JSON.parse(result.stdout.trim()) as { delivered: string; note: string };
      expect(payload.delivered).toBe('mailbox');
      expect(payload.note).toContain('一行开启');
      const state = JSON.parse(readFileSync(join(stateRoot, 'capacity', 'wake-alert-state.json'), 'utf8')) as {
        wakeDisabledCooldown: Record<string, { at: number; fingerprint: string }>;
      };
      expect(Object.keys(state.wakeDisabledCooldown)).toEqual(['sess_b']);
      const events = readFileSync(join(stateRoot, 'logs', 'engine.jsonl'), 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events.filter((event) => event['event'] === 'wake-skipped')).toHaveLength(1);
    } finally {
      release();
      await holder;
      await racer;
    }
  }, 20_000);
});
