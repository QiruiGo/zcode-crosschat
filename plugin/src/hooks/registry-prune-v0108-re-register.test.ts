/** v0.10.8-06: a pruned session is re-registered by the real prompt hook. */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import { bindName, readSession, readSessionWitness } from '../core/registry.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';

const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('v0.10.8-06 real hook re-registration', () => {
  it('prompt input recreates the pruned record/witness and still injects bound unread mail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xc-prune-hook-'));
    dirs.push(root);
    const stateRoot = join(root, '.crosschat');
    const peerRoot = join(root, 'peers');
    await mkdir(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
    await mkdir(join(peerRoot, 'base'), { recursive: true });
    const now = Date.now();
    const team = newTeamState({
      teamId: 'default', founderKey: 'alice', now,
      founder: { key: 'alice', sessionId: 'sess-reborn', role: 'worker', joinedAt: now, lastSeen: now },
    });
    await writeTeam(stateRoot, team);
    await bindName(stateRoot, 'alice', { sessionId: 'sess-reborn', role: 'worker', registeredAt: now });
    await appendMailbox(stateRoot, 'default', 'alice', createMessage('bob', 'alice', 'prune-reborn-mail'));
    expect(await readSession(stateRoot, 'sess-reborn')).toBeUndefined();

    const bundle = join(root, 'prompt-submit.mjs');
    await build({
      entryPoints: [join(pluginRoot, 'src', 'hooks', 'prompt-submit.ts')],
      outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent',
    });
    const child = spawnSync(process.execPath, [bundle], {
      input: JSON.stringify({ session_id: 'sess-reborn', cwd: root, prompt: 'continue' }),
      encoding: 'utf8', timeout: 15_000, windowsHide: true,
      env: {
        PATH: process.env['PATH'], SystemRoot: process.env['SystemRoot'], TEMP: root, TMP: root,
        XC_MESSAGING_DIR: peerRoot, ZCODE_PLUGIN_DATA: peerRoot, XC_STATE_ROOT: stateRoot,
        CLAUDE_SESSION_ID: 'sess-reborn', XC_CONTEXT_NUDGE: '1',
      },
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    const injected = String((JSON.parse(child.stdout.trim()) as { additionalContext: string }).additionalContext);
    expect(injected).toContain('prune-reborn-mail');
    const renewed = await readSession(stateRoot, 'sess-reborn');
    expect(renewed).toMatchObject({ sessionId: 'sess-reborn', liveness: 'running' });
    expect(await readSessionWitness(stateRoot, 'sess-reborn')).toMatchObject({ sessionId: 'sess-reborn', kind: 'running' });
    const engine = await readFile(join(stateRoot, 'logs', 'engine.jsonl'), 'utf8');
    expect(engine).toContain('hook-prompt-submit');
  }, 20_000);
});
