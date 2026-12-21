/** v0.10.7-08：中断恢复补醒撞上忙闸时，审计与清扫补醒同口径留下 note / wakeDeferredReason。 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import { engineLogFile } from '../core/paths.js';
import * as registry from '../core/registry.js';
import { makeTask, newTeamState, writeTeam } from '../core/teamstate.js';
import { resumeIdleMembersOnce } from './watchdog.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理尽力而为 */ }
  }
});

describe('v0.10.7-08 resumeIdleMembersOnce 忙闸审计', () => {
  it('候选确已进入 attemptWake 且被忙闸挡下，dispatch-resume 带原 note 与 wakeDeferredReason', async () => {
    const root = mkdtempSync(join(tmpdir(), 'xc-wd-v0107-a08-'));
    const peerRoot = mkdtempSync(join(tmpdir(), 'xc-wd-v0107-a08-peers-'));
    dirs.push(root, peerRoot);
    const now = Date.now();
    const team = newTeamState({ teamId: 'default', founderKey: 'a', now: 1 });
    team.members.push({ key: 'b', sessionId: 'sess_b', role: 'worker', joinedAt: 1, lastSeen: now });
    makeTask(team, { title: '忙闸审计派单', prompt: 'p', to: 'b', createdBy: 'a' }, now);
    await writeTeam(root, team);
    await registry.writeSession(root, {
      sessionId: 'sess_b', cwd: root, pid: process.pid, startedAt: now - 60_000, lastSeen: now,
      liveness: 'idle', livenessTs: now, lastEventTs: now,
    });
    await registry.writeSessionWitness(root, 'sess_b', 'idle', now);
    const message = createMessage('a', 'b', '忙闸审计派单', { taskId: team.tasks[0]!.id });
    await appendMailbox(root, 'default', 'b', message);

    // 防空转：补醒候选已通过 idle 筛选后，在读取证言处把会话改成 running；
    // attemptWake 自己的忙闸随即挡下（零 spawn），不是候选未生成导致无审计。
    const original = registry.readSessionWitness;
    let witnessReads = 0;
    vi.spyOn(registry, 'readSessionWitness').mockImplementation(async (stateRoot, sessionId) => {
      const witness = await original(stateRoot, sessionId);
      witnessReads += 1;
      if (witnessReads === 1) {
        await registry.writeSession(root, {
          sessionId: 'sess_b', cwd: root, pid: process.pid, startedAt: now - 60_000, lastSeen: now,
          liveness: 'running', livenessTs: now, lastEventTs: now,
        });
      }
      return witness;
    });
    const spawn = vi.fn();
    await resumeIdleMembersOnce({
      stateRoot: root, workspace: root,
      env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' }, spawn,
    }, now + 1);

    expect(witnessReads).toBeGreaterThan(0);
    expect(spawn).not.toHaveBeenCalled();
    const file = engineLogFile(root);
    expect(existsSync(file)).toBe(true);
    const events = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const skipped = events.filter((event) => event['event'] === 'wake-skipped' && event['scene'] === 'dispatch-resume');
    expect(skipped).toHaveLength(1);
    const resumed = events.filter((event) => event['event'] === 'dispatch-resume');
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ delivered: 'mailbox' });
    expect(String(resumed[0]!['note'])).toContain('已落邮箱、本次未唤醒');
    expect(resumed[0]!['wakeDeferredReason']).toBe('recipient-turn-running');
  });
});
