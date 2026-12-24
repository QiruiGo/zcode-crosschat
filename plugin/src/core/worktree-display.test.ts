import { describe, expect, it } from 'vitest';
import { assembleHandoff, HANDOFF_BUDGET_CHARS, type HandoffInput } from './handoff.js';
import { buildCheckpointMarkdown, type CheckpointData } from './checkpoint.js';
import type { WorktreeFacts } from './worktree.js';
const NOW = 1_800_000_000_000;
const gitFacts: WorktreeFacts = {
  kind: 'git', branch: 'feat-x', head: '00bb898c', total: 12, staged: 2, unstaged: 7, untracked: 3, stashCount: 2,
  paths: ['src/a.ts', 'src/b.ts', 'docs/c.md'], truncated: 2,
};
function handoff(worktree?: WorktreeFacts): HandoffInput {
  return {
    now: NOW, filter: { kind: 'self' },
    identity: { agentKey: 'alice', teamId: 'default', leadKey: 'alice', role: 'worker', memberState: 'ready', isLead: true },
    tasks: [], pool: [], poolTotal: 0, unread: { count: 0, urgentCount: 0, top: [] },
    capacity: { watermarkPct: 50, freeGb: 8, level: 'GREEN', sampledAt: NOW },
    checkpoint: { path: '/cp.md', createdAt: NOW, ageMin: 0, bytes: 1 }, stalled: [], myOpenTaskId: null,
    ...(worktree === undefined ? {} : { worktree }),
  };
}
function checkpoint(worktree?: WorktreeFacts): CheckpointData {
  return {
    agentKey: 'alice', teamId: 'default', leadKey: 'alice', member: null,
    openTasks: [], allTasks: [], pool: [], unread: [], unreadTotal: 0,
    capacity: { watermarkPct: 50, freeGb: 8, level: 'GREEN' }, stallThresholdMs: 1000, now: NOW,
    ...(worktree === undefined ? {} : { worktree }),
  };
}
describe('worktree display integration', () => {
  it('absent facts keep pure builders free of worktree output and JSON keys', () => {
    const h = assembleHandoff(handoff());
    expect(h.text).not.toContain('工作树');
    expect(h.payload).not.toHaveProperty('worktree');
    expect(buildCheckpointMarkdown(checkpoint()).match(/^## \d+\./gm)).toHaveLength(7);
  });
  it('git facts render between checkpoint and suggestions, in JSON, and as checkpoint chapter 8', () => {
    const h = assembleHandoff(handoff(gitFacts));
    expect(h.text).toContain('\n\n- 工作树：feat-x @ 00bb898c（整仓）；本目录未提交 12 处');
    expect(h.text.indexOf('工作树：feat-x @ 00bb898c（整仓）')).toBeGreaterThan(h.text.indexOf('## 6. 最近检查点'));
    expect(h.text.indexOf('工作树：feat-x @ 00bb898c（整仓）')).toBeLessThan(h.text.indexOf('## 7. 建议下一步'));
    expect(h.payload.worktree).toEqual(gitFacts);
    const md = buildCheckpointMarkdown(checkpoint(gitFacts));
    expect(md).toContain('## 8. 工作树\n- 工作树：feat-x @ 00bb898c（整仓）；本目录未提交 12 处（已暂存 2 / 未暂存 7 / 未跟踪 3）\n');
    expect(md).not.toContain('stash');
    expect(md).not.toContain('主要：');
    expect(md).not.toContain('src/a.ts');
  });
  it('renders an untracked workspace root as a readable path without empty entries', () => {
    const facts: WorktreeFacts = {
      ...gitFacts, total: 1, staged: 0, unstaged: 0, untracked: 1, paths: ['.'], truncated: 0,
    };
    const h = assembleHandoff(handoff(facts));
    expect(h.text).toContain('主要：本目录（整体未跟踪）');
    expect(h.text).not.toContain('主要：；');
    expect(h.text).not.toContain('、、');
    expect(h.payload.worktree).toEqual(facts);
    expect(buildCheckpointMarkdown(checkpoint(facts))).not.toContain('主要：');
  });
  it('unrelated workspace facts disclose the reason without paths in handoff or checkpoint', () => {
    const facts: WorktreeFacts = { kind: 'workspace-unrelated' };
    const h = assembleHandoff(handoff(facts));
    expect(h.text).toContain('工作树：工作区与状态根无目录关系，未采样');
    expect(h.text).not.toContain('主要：');
    expect(h.payload.worktree).toEqual(facts);
    const md = buildCheckpointMarkdown(checkpoint(facts));
    expect(md).toContain('## 8. 工作树\n- 工作树：工作区与状态根无目录关系，未采样');
    expect(md).not.toContain('主要：');
  });
  it('non-git facts render one degraded handoff line but no checkpoint chapter', () => {
    const facts: WorktreeFacts = { kind: 'not-git' };
    const h = assembleHandoff(handoff(facts));
    expect(h.text).toContain('工作树：非 git 工作区');
    expect(h.payload.worktree).toEqual(facts);
    expect(buildCheckpointMarkdown(checkpoint(facts)).match(/^## \d+\./gm)).toHaveLength(7);
  });
  it('over-budget handoff drops paths first and keeps counts within 4000 chars', () => {
    const longPaths = Array.from({ length: 8 }, (_, i) => `${'p'.repeat(120)}-${i}.txt`);
    const input = handoff({ ...gitFacts, paths: longPaths });
    input.pool = Array.from({ length: 10 }, (_, i) => ({
      taskId: `t-${i}`, title: 'x'.repeat(250), priority: 'normal', dependsOn: [], unmetDependsOn: [],
    }));
    input.poolTotal = 10;
    input.unread = { count: 1, urgentCount: 0, top: [{ msgId: 'm12345678', from: 'bob', subject: 'keep unread', urgent: false }] };
    const { text } = assembleHandoff(input);
    expect(text.length).toBeLessThanOrEqual(HANDOFF_BUDGET_CHARS);
    expect(text).toContain('工作树：feat-x @ 00bb898c（整仓）；本目录未提交 12 处（已暂存 2 / 未暂存 7 / 未跟踪 3）');
    expect(text).not.toContain('主要：');
    expect(text).not.toContain('stash');
    expect(text).toContain('keep unread');
  });
  it('hard truncation degrades paths before omitting and discloses omission', () => {
    const input = handoff({ ...gitFacts, paths: Array.from({ length: 8 }, (_, i) => `${'p'.repeat(120)}-${i}.txt`) });
    input.checkpoint!.path = 'c'.repeat(3500);
    const compact = assembleHandoff(input);
    expect(compact.text).toContain('工作树：feat-x @ 00bb898c（整仓）；本目录未提交 12 处');
    expect(compact.text).not.toContain('主要：');
    input.checkpoint!.path = 'c'.repeat(3900);
    const omitted = assembleHandoff(input);
    expect(omitted.payload.truncated?.droppedSections).toContain('worktree');
  });
});
