/** N6：从源码构建真实 UserPromptSubmit 处理入口并 spawn，验证宿主最终注入文本。 */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { writeSession, bindName } from '../core/registry.js';
import { writePeerBaseRecord } from '../core/peerdir.js';

const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('v0.10.7 N6：真实 prompt-submit 入口注入积压提醒', () => {
  it('邮箱积压超阈值：stdout 单行 JSON 的 additionalContext 含先消费再 checkpoint 新文案', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xc-n6-hook-'));
    dirs.push(root);
    const stateRoot = join(root, '.crosschat');
    const peerRoot = join(root, 'peers');
    await mkdir(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
    await mkdir(join(peerRoot, 'sessions'), { recursive: true });
    const now = Date.now();
    const team = newTeamState({
      teamId: 'default', founderKey: 'alice', now,
      founder: { key: 'alice', sessionId: 'sess-alice', role: 'worker', joinedAt: now, lastSeen: now },
    });
    await writeTeam(stateRoot, team);
    await writeSession(stateRoot, { sessionId: 'sess-alice', cwd: root, startedAt: now, lastSeen: now, liveness: 'running', livenessTs: now });
    await bindName(stateRoot, 'alice', { sessionId: 'sess-alice', role: 'worker', registeredAt: now });
    await writePeerBaseRecord(peerRoot, { sessionId: 'sess-alice', cwd: root, source: 'startup', startedAt: now, lastSeen: now });
    for (let i = 0; i < 500; i += 1) {
      await appendMailbox(stateRoot, 'default', 'alice', createMessage('bob', 'alice', `积压 ${i}`));
    }
    const bundle = join(root, 'prompt-submit.mjs');
    await build({
      entryPoints: [join(pluginRoot, 'src', 'hooks', 'prompt-submit.ts')],
      outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent',
    });
    const child = spawnSync(process.execPath, [bundle], {
      input: JSON.stringify({ session_id: 'sess-alice', cwd: root, prompt: '继续工作' }),
      encoding: 'utf8', timeout: 15_000, windowsHide: true,
      env: {
        ...process.env, CLAUDE_SESSION_ID: 'sess-alice', ZCODE_PROJECT_DIR: root,
        XC_MESSAGING_DIR: peerRoot, XC_STATE_ROOT: stateRoot, XC_CONTEXT_NUDGE: '1',
        XC_WATCHDOG_WAKE_LEAD: '0',
      },
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    const lines = child.stdout.trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    const injected = String((JSON.parse(lines[0]!) as { additionalContext: string }).additionalContext);
    expect(injected, `stdout=${child.stdout} stderr=${child.stderr}`).not.toBe("");
    const readAt = injected.indexOf('xc_read({scope:"inbox"})');
    const checkpointAt = injected.indexOf('xc_team({action:"checkpoint"})');
    expect(readAt, injected).toBeGreaterThanOrEqual(0);
    expect(checkpointAt).toBeGreaterThan(readAt);
    expect(injected).toContain('checkpoint 不搬走信箱全文');
    expect(injected).toContain('不自动压缩');
    expect(injected).toContain('XC_CONTEXT_NUDGE=0');
    const engineText = await readFile(join(stateRoot, 'logs', 'engine.jsonl'), 'utf8');
    const events = engineText.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.some((event) => event['event'] === 'hook-context-nudge' && event['reason'] === 'emit')).toBe(true);
    expect(await readFile(join(stateRoot, 'teams', 'default', 'inbox', 'alice.jsonl'), 'utf8')).toContain('积压 499');
  }, 20_000);
});
