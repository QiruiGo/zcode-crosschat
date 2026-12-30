import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleOverview } from './tools-overview.js';
import { handleRead } from './tools-read.js';
import { identityStore, type BoundIdentity } from './identity.js';
import { payloadOf, type ToolResult } from './protocol.js';
import type { ToolDeps } from './core.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import type { Task } from '../core/types.js';

let root: string;
let stateRoot: string;
let deps: ToolDeps;
const now = Date.now();

function textOf(result: ToolResult): string {
  return (result.content?.[0] as { text?: string } | undefined)?.text ?? '';
}
function bind(): void {
  const identity: BoundIdentity = { sessionKey: 'sid-lead:lead', teamId: 'default', name: 'lead', agentKey: 'lead',
    sessionId: 'sid-lead', role: 'peer', boundAt: now };
  identityStore.bind('conn-attention', identity);
}
function writeReply(text: string, turnId = 'turn-1'): void {
  mkdirSync(join(stateRoot, 'attention'), { recursive: true });
  writeFileSync(join(stateRoot, 'attention', 'default.jsonl'), JSON.stringify({ id: 'r1', ts: now,
    kind: 'headless-reply', by: 'alice', turnId, scene: 'message', text }) + '\n');
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'xc-attention-faces-'));
  stateRoot = join(root, '.crosschat');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_MEM_WARN_WATERMARK: '0.0000001', XC_MEM_SESSION_LIMIT_BYTES: '999999999999', XC_TURN_ESTIMATE_BYTES: '1' } };
});
afterEach(() => {
  identityStore.unbind('conn-attention');
  rmSync(root, { recursive: true, force: true });
});

describe('attention pull faces', () => {
  it('shows zero and an empty pendingUser payload in status without a team', async () => {
    const result = await handleOverview(deps, { view: 'status' }, 'conn-attention');
    expect(textOf(result)).toContain('候用户项 0');
    expect(payloadOf(result)).toMatchObject({ pendingUser: { count: 0, blocked: [], failed: [], approvals: [], replies: [] } });
  });
  it('shows the exact status breakdown and keeps full reply text in pendingUser', async () => {
    const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: now, lastSeen: now } });
    const task: Task = { id: 't1', title: 'decision', prompt: 'p', dependsOn: [], status: 'blocked', assignee: 'alice',
      attempt: 0, attemptId: null, createdBy: 'lead', createdAt: now, updatedAt: now, lastProgressTs: now,
      result: null, error: null, evidence: [], history: [], blockedReason: 'choose' };
    team.tasks = [task];
    await writeTeam(stateRoot, team);
    const text = 'x'.repeat(2048);
    writeReply(text);
    const before = readFileSync(join(stateRoot, 'attention', 'default.jsonl'), 'utf8');
    const result = await handleOverview(deps, { view: 'status' }, 'conn-attention');
    expect(textOf(result)).toContain('候用户项 2（阻塞 1 / 失败 0 / 待批 0 / 无头留言 1）');
    expect(payloadOf(result)).toMatchObject({ pendingUser: { count: 2, blocked: ['t1'], replies: [{ by: 'alice', text }] } });
    expect(readFileSync(join(stateRoot, 'attention', 'default.jsonl'), 'utf8')).toBe(before);
  });
  it('adds the handoff section with a 500-character reply cap and full-text pointer', async () => {
    const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: now, lastSeen: now } });
    await writeTeam(stateRoot, team);
    bind();
    writeReply('x'.repeat(900));
    const result = await handleRead(deps, { scope: 'handoff' }, 'conn-attention');
    const text = textOf(result);
    expect(text).toContain('## 8. 候用户项');
    expect(text).toContain('原长度 900 字符，已截断，全文见 status 负载的 pendingUser');
    expect(text).toContain('x'.repeat(488) + '…[truncated]');
    expect(text).not.toContain('x'.repeat(501));
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(payloadOf(result)).toMatchObject({ pendingUser: { count: 1, replies: [{ text: 'x'.repeat(900) }] } });
  });
  it('counts emoji by code points in handoff without a false truncation note', async () => {
    const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: now, lastSeen: now } });
    await writeTeam(stateRoot, team);
    bind();
    writeReply('😀'.repeat(300));
    const result = await handleRead(deps, { scope: 'handoff' }, 'conn-attention');
    expect(textOf(result)).toContain('😀'.repeat(300));
    expect(textOf(result)).not.toContain('已截断');
  });
  it('cleans control characters and caps handoff turn ids at 64 code points', async () => {
    const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: now, lastSeen: now } });
    await writeTeam(stateRoot, team);
    bind();
    writeReply('body', 'a\n' + 'b'.repeat(100));
    const text = textOf(await handleRead(deps, { scope: 'handoff' }, 'conn-attention'));
    expect(text).not.toContain('a\nb');
    expect(text).toContain('a ' + 'b'.repeat(50) + '…[truncated]');
  });
  it('omits the whole handoff section for zero items but keeps the zero payload', async () => {
    const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: now, lastSeen: now } });
    await writeTeam(stateRoot, team);
    bind();
    const result = await handleRead(deps, { scope: 'handoff' }, 'conn-attention');
    expect(textOf(result)).not.toContain('## 8. 候用户项');
    expect(payloadOf(result)).toMatchObject({ pendingUser: { count: 0 } });
    expect((payloadOf(result) as { truncated?: { droppedSections: string[] } }).truncated?.droppedSections ?? [])
      .not.toContain('pendingUser');
  });
  it('discloses a dropped attention section under the shared handoff budget', async () => {
    const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: now, lastSeen: now } });
    await writeTeam(stateRoot, team);
    bind();
    mkdirSync(join(stateRoot, 'attention'), { recursive: true });
    const rows = Array.from({ length: 12 }, (_, index) => ({ id: `r${index}`, ts: now - index, kind: 'headless-reply',
      by: `m${index}`, turnId: `t${index}`, scene: 'message', text: 'x'.repeat(900) }));
    writeFileSync(join(stateRoot, 'attention', 'default.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const result = await handleRead(deps, { scope: 'handoff' }, 'conn-attention');
    expect(textOf(result)).toContain('候用户项按 4000 字符预算略去');
    expect(textOf(result).length).toBeLessThanOrEqual(4000);
    expect(payloadOf(result)).toMatchObject({ truncated: { droppedSections: expect.arrayContaining(['pendingUser']) } });
  });
});
