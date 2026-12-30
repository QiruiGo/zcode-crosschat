import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attemptWake, buildWakePrompt, HEADLESS_TURN_DISCIPLINE, MEMBER_RULES_V2_WAKE_FALLBACK } from './wake.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { writeNames } from '../core/registry.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'xc-wake-attention-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const base = { teamId: 'default', recipientKey: 'lead', recipientSessionId: 'sid', wakeToken: 'wake', receiptIds: [], bodyText: 'body' };

async function seedLead(): Promise<number> {
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
    founder: { key: 'lead', sessionId: 'sid', role: 'peer', joinedAt: now, lastSeen: now } });
  await writeTeam(root, team);
  await writeNames(root, { lead: { sessionId: 'sid', role: 'peer', registeredAt: now } });
  return now;
}
function wakeRequest(now: number, spawn: Parameters<typeof attemptWake>[0]['spawn']): Parameters<typeof attemptWake>[0] {
  return { stateRoot: root, teamId: 'default', toAgentKey: 'lead', toSessionId: 'sid', workspace: root,
    reason: 'message', receiptIds: [], ticket: 'body', env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
    capacitySample: { sampledAt: now, totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3, watermark: 0.5,
      steadyTreeBytes: 1024 ** 3, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null }, spawn };
}

describe('wake attention discipline', () => {
  it('adds the exact headless discipline line with and without member rules', () => {
    for (const includeMemberRules of [false, true]) {
      const prompt = buildWakePrompt({ ...base, includeMemberRules });
      expect(prompt).toContain(HEADLESS_TURN_DISCIPLINE);
      expect(prompt.split(HEADLESS_TURN_DISCIPLINE)).toHaveLength(2);
    }
    expect(HEADLESS_TURN_DISCIPLINE).toBe('本回合是无头回合，不能弹交互卡；需要用户决定或查看时，在回合末尾用一句话写明。');
    expect(MEMBER_RULES_V2_WAKE_FALLBACK).not.toContain(HEADLESS_TURN_DISCIPLINE);
  });
  it('keeps the exact discipline line within the budget for long bodies in both branches', () => {
    for (const scene of ['message', 'report']) {
      for (const includeMemberRules of [false, true]) {
        const prompt = buildWakePrompt({ ...base, bodyText: 'x'.repeat(5000), scene, includeMemberRules }, 4000);
        expect(prompt.length).toBeLessThanOrEqual(4000);
        expect(prompt).toContain(HEADLESS_TURN_DISCIPLINE);
      }
    }
  });
  it('writes the session marker only after the headless spawn succeeds', async () => {
    const now = Date.now();
    const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid', role: 'peer', joinedAt: now, lastSeen: now } });
    await writeTeam(root, team);
    await writeNames(root, { lead: { sessionId: 'sid', role: 'peer', registeredAt: now } });
    let markerAtSpawn: unknown;
    const result = await attemptWake({ stateRoot: root, teamId: 'default', toAgentKey: 'lead', toSessionId: 'sid', workspace: root,
      reason: 'message', receiptIds: [], ticket: 'body', env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' },
      capacitySample: { sampledAt: now, totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3, watermark: 0.5,
        steadyTreeBytes: 1024 ** 3, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null },
      spawn: (options) => {
        markerAtSpawn = existsSync(join(root, 'attention', 'inflight', 'sid.json'));
        return { pid: 123, logFile: options.logFile };
      } });
    expect(result.delivered).toBe('wake');
    expect(markerAtSpawn).toBe(false);
    expect(JSON.parse(readFileSync(join(root, 'attention', 'inflight', 'sid.json'), 'utf8')))
      .toMatchObject({ by: 'lead', scene: 'message', teamId: 'default' });
    expect(existsSync(join(root, 'attention', 'inflight', 'sid.json'))).toBe(true);
  });
  it('does not leave a marker when spawn throws', async () => {
    const now = await seedLead();
    const result = await attemptWake(wakeRequest(now, () => { throw new Error('spawn failed'); }));
    expect(result.delivered).toBe('mailbox');
    expect(existsSync(join(root, 'attention', 'inflight', 'sid.json'))).toBe(false);
  });
  it('does not leave a marker when spawn reports no started process', async () => {
    const now = await seedLead();
    const result = await attemptWake(wakeRequest(now, (options) => ({ pid: 0, logFile: options.logFile })));
    expect(existsSync(join(root, 'attention', 'inflight', 'sid.json'))).toBe(false);
  });
  it('audits marker write failure without changing a successful wake', async () => {
    const now = await seedLead();
    mkdirSync(join(root, 'attention'), { recursive: true });
    writeFileSync(join(root, 'attention', 'inflight'), 'occupied');
    const result = await attemptWake(wakeRequest(now, (options) => ({ pid: 123, logFile: options.logFile })));
    expect(result.delivered).toBe('wake');
    expect(readFileSync(join(root, 'logs', 'engine.jsonl'), 'utf8')).toContain('attention-capture-failed');
  });
});
