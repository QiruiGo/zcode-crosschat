/** M2：wake-off 告警通知必须在冷却账文件锁释放后执行，不能嵌套自死锁。 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { engineLogFile } from '../core/paths.js';
import { withFileLock } from '../core/lock.js';
import { attemptWake } from './wake.js';
import { emptyWakeAlertState, writeWakeAlertState } from './wake.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('M2：wake-off-alert 通知在锁外', () => {
  it('阈值触发不因嵌套 attemptWake 等锁 2 秒，通知后立即可非阻塞获取同一文件锁', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xc-n1-alert-lock-'));
    dirs.push(root);
    const stateRoot = join(root, '.crosschat');
    await mkdir(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
    const now = Date.now();
    const team = newTeamState({
      teamId: 'default', founderKey: 'a', now,
      founder: { key: 'a', sessionId: 'sess-a', role: 'worker', joinedAt: now, lastSeen: now },
    });
    team.members.push({ key: 'b', sessionId: 'sess-b', role: 'worker', joinedAt: now, lastSeen: now });
    await writeTeam(stateRoot, team);
    const message = createMessage('a', 'b', 'pending work');
    await appendMailbox(stateRoot, 'default', 'b', message);
    const state = emptyWakeAlertState();
    state.wakeOff = { since: now - 2_000, alertedAt: 0 };
    await writeWakeAlertState(stateRoot, state);

    const started = Date.now();
    const result = await attemptWake({
      stateRoot, teamId: 'default', toAgentKey: 'b', toSessionId: 'sess-b', workspace: root,
      reason: 'dispatch', receiptIds: [message.id], ticket: 'wake disabled',
      env: { XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off', XC_WAKE_OFF_ALERT_MS: '1000' },
    });
    const elapsed = Date.now() - started;
    expect(result.delivered).toBe('mailbox');
    // 旧实现通知内嵌套 attemptWake 申请同一锁，必等满 2s；修复后通知在锁外立即完成。
    expect(elapsed).toBeLessThan(1_500);
    let lockFree = false;
    await withFileLock(stateRoot, 'wake-alert-state', async () => { lockFree = true; }, { waitMs: 0 });
    expect(lockFree).toBe(true);
    const events = (await readFile(engineLogFile(stateRoot), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.filter((event) => event['event'] === 'wake-off-alert')).toHaveLength(1);
    expect((await readMailbox(stateRoot, 'default', 'a')).filter((mail) => mail.from === 'engine')).toHaveLength(1);
  }, 10_000);
});
