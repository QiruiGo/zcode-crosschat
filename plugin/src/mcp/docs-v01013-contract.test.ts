import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { interruptFirst } from '../core/mailbox.js';
import { planApprovalDecision, type ApprovalDecisionLedger } from '../core/approval-decision.js';
import type { ApprovalFile, ApprovalRead, ApprovalRequestView } from '../core/toolapproval.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (path: string): string => readFileSync(join(repo, path), 'utf8');
const docs = {
  changelog: read('CHANGELOG.md'),
  readme: read('README.md'),
  protocol: read('docs/PROTOCOL.md'),
  limitations: read('docs/LIMITATIONS.md'),
  design: read('docs/DESIGN.md'),
  skill: read('plugin/skills/crosschat/SKILL.md'),
  relay: read('plugin/src/mcp/tools-relay.ts'),
};

describe('public document contracts', () => {
  it('keeps README within its line budget and does not inline version history', () => {
    expect(docs.readme.trimEnd().split(/\r?\n/).length).toBeLessThanOrEqual(220);
    expect(docs.readme).toContain('README 不再内联版本历史');
  });

  it('documents the shared interrupt, urgent, ordinary ordering', () => {
    for (const text of [docs.readme, docs.protocol, docs.skill, docs.relay]) {
      expect(text).toContain('interrupt/steer');
      expect(text).toContain('urgent');
      expect(text).toContain('普通');
    }
    const rows = [
      { ts: 1, id: 'ordinary' },
      { ts: 2, id: 'urgent', urgent: true },
      { ts: 3, id: 'steer', urgent: true, steer: true },
      { ts: 4, id: 'interrupt', urgent: true, interrupt: true },
    ];
    expect(interruptFirst(rows).map((row) => row.id)).toEqual(['steer', 'interrupt', 'urgent', 'ordinary']);
  });

  it('describes force kill as a refusal or timeout path, not a guaranteed grace period', () => {
    expect(docs.relay).toContain('the system refuses the graceful request');
    expect(docs.relay).toContain('a full grace period is not guaranteed');
    expect(docs.relay).not.toContain('force kill only after XC_STEER_GRACE_MS');
    expect(docs.protocol).toContain('系统拒绝');
    expect(docs.protocol).toContain('不保证完整宽限期');
  });

  it('separates synchronous stopped receipts from background retry audit', () => {
    for (const text of [docs.protocol, docs.skill, docs.limitations]) {
      expect(text).toContain('steer-stopped');
      expect(text).toContain('同步');
      expect(text).toContain('后台重试');
      expect(text).toContain('不能追溯补写原同步响应');
    }
  });

  it('distinguishes bad JSON from invalid item shape without copying content', () => {
    expect(docs.changelog).toContain('invalid JSON');
    expect(docs.changelog).toContain('invalid item shape');
    expect(docs.limitations).toContain('invalid JSON');
    expect(docs.limitations).toContain('invalid item shape');
    expect(docs.skill).toContain('invalid JSON');
    expect(docs.skill).toContain('invalid item shape');
  });

  it('distinguishes pre-write rejection from a written approval awaiting ledger commit', () => {
    expect(docs.changelog).toContain('写前');
    expect(docs.changelog).toContain('approval_half_committed');
    expect(docs.changelog).toContain('approvalFileWritten');
    expect(docs.limitations).toContain('写前');
    expect(docs.limitations).toContain('approval_half_committed');
  });

  it('documents prepared ticket exclusion and the original preemption deadline', () => {
    for (const text of [docs.protocol, docs.skill, docs.changelog]) {
      expect(text).toContain('prepared');
      expect(text).toContain('committed');
      expect(text).toContain('steerPreemptionExpiresAt');
      expect(text).toContain('原签发期限');
    }
  });

  it('documents lock-timeout mailbox fallback and independent attempt ownership', () => {
    for (const text of [docs.protocol, docs.skill, docs.changelog]) {
      expect(text).toContain('注册表锁超时');
      expect(text).toContain('邮箱降级');
      expect(text).toContain('每次 attempt');
      expect(text).toContain('WakeAttempt');
    }
  });

  it('keeps legacy approval files on their original window and preserves corrupt ledgers', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill]) {
      expect(text).toContain('无 marker');
      expect(text).toContain('原窗');
      expect(text).toContain('损坏台账');
      expect(text).toContain('跳过全部审批删除');
    }
    const request: ApprovalRequestView = {
      requestId: 'request', from: 'a', to: 'b', tool: 'tool', expiresAt: 1_000,
    };
    const ledger: ApprovalDecisionLedger = { state: 'approved', decidedAt: 200, decidedBy: 'lead' };
    const approval: ApprovalFile = {
      requestId: 'request', decision: 'approved', approvedBy: 'lead', tool: 'tool',
      decidedAt: 200, expiresAt: 800, reviewOperation: 'xc_review-v1',
    };
    const readOk = (value: ApprovalFile): ApprovalRead => ({ status: 'ok', approval: value });
    expect(planApprovalDecision({ request, ledger, read: readOk(approval), action: 'approve', approvedBy: 'lead', now: 300, ttlMs: 600 }))
      .toMatchObject({ kind: 'replay' });
    const legacy = { ...approval };
    delete legacy.reviewOperation;
    expect(planApprovalDecision({ request, ledger, read: readOk(legacy), action: 'approve', approvedBy: 'lead', now: 300 }))
      .toMatchObject({ kind: 'replay', approval: { expiresAt: 800 } });
    expect(planApprovalDecision({ request, ledger, read: readOk(legacy), action: 'approve', approvedBy: 'lead', now: 900 }))
      .toMatchObject({ kind: 'closed', reason: 'approval_window_closed' });
  });

  it('discloses durable review operations and notification recovery without renewal', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill]) {
      for (const term of ['reviewOperation', 'operationId', 'receiptConfirmed', 'approval_notification_pending', 'decisionCommitted', 'notificationPending']) {
        expect(text).toContain(term);
      }
    }
  });

  it('bounds audit disclosure and names the lock and wake limitations', () => {
    for (const text of [docs.protocol, docs.limitations]) {
      for (const term of ['errno', '逻辑锁', '票据摘要', '固定错误类别', '跨 app-server', '补偿本身失败', '时钟跳变', '双重存储故障', '子进程实际开始运行']) {
        expect(text).toContain(term);
      }
    }
    expect(docs.limitations).not.toContain('绝对互斥');
  });

  it('limits the fixed reverification note to read-back failure', () => {
    const entries = docs.changelog.split(/\r?\n/).filter((line) => /^\d+\./.test(line));
    const fixed = entries.filter((line) => line.includes('message-not-deliverable: message-reverification-failed'));
    expect(fixed.length).toBeGreaterThan(0);
    for (const line of fixed) expect(line).toContain('读箱复验失败');
  });

  it('documents backup non-authorization and full-member-hit ticket issuance', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill]) {
      expect(text).toContain('备份');
      expect(text).toContain('不授权');
      expect(text).toContain('全部命中');
      expect(text).toContain('继续签票');
    }
    expect(docs.changelog).toContain('全部命中后继续签票');
  });

  it('documents compact revalidation and explicit external-file atomicity limits', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill]) {
      expect(text).toContain('compact-checkpoint');
      expect(text).toContain('正文复验');
      expect(text).toContain('无跨文件原子性');
    }
    expect(docs.design).toContain('registry → team');
  });
});
