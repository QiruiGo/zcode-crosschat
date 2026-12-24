/**
 * v0.10.13 第四代 I 线评审修订：守卫放行后内核二次读取的审计语义。
 * 守卫读到合法 accept 之后、内核二次读取之前策略文件损坏 → 内核仍隔离，
 * 且必须写该次隔离对应的 policy-invalid 审计（文件损坏那条），恰好一条。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const control = vi.hoisted(() => ({ first: true, stateRoot: '' }));
vi.mock('../core/policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/policy.js')>();
  const fs = await import('node:fs');
  const path = await import('node:path');
  return {
    ...actual,
    readInboundPolicy: async (...args: Parameters<typeof actual.readInboundPolicy>) => {
      const result = await actual.readInboundPolicy(...args);
      if (control.first) {
        control.first = false;
        fs.writeFileSync(path.join(control.stateRoot, 'teams', 'default', 'policy.json'), '{bad', 'utf8');
      }
      return result;
    },
  };
});

import { composeCore } from './core.js';
import { identityStore } from './identity.js';
import { payloadOf } from './protocol.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { writeInboundPolicy } from '../core/policy.js';

let workspace: string;
let root: string;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'xc-policy-race-'));
  root = join(workspace, '.crosschat');
  control.first = true;
  control.stateRoot = root;
});
afterEach(() => {
  identityStore.unbind('race-a');
  rmSync(workspace, { recursive: true, force: true });
});

it('守卫读到合法 accept 后策略文件损坏：内核返回隔离并写恰好一条文件损坏审计', async () => {
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
  team.members.push(
    { key: 'a', sessionId: 'sess_a', role: 'peer', joinedAt: now, lastSeen: now },
    { key: 'b', sessionId: 'sess_b', role: 'worker', joinedAt: now, lastSeen: now },
  );
  await writeTeam(root, team);
  identityStore.bind('race-a', {
    sessionKey: 'xc:default:a', teamId: 'default', name: 'a', agentKey: 'a',
    sessionId: 'sess_a', role: 'peer', boundAt: now,
  });
  await writeInboundPolicy(root, 'default', 'accept');
  const core = composeCore({ stateRoot: root, workspace, env: { XC_MESSAGING_DIR: join(workspace, 'peers') } });
  const result = await core.xc_message({ to: 'b', msg: 'x' }, 'race-a');
  expect(payloadOf(result).delivered).toBe('held');
  const file = join(root, 'logs', 'engine.jsonl');
  const events = existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
  expect(events.filter((event) => event['event'] === 'policy-invalid')).toEqual([
    expect.objectContaining({ teamId: 'default', source: 'policy', reason: 'not-a-mode-record' }),
  ]);
});
