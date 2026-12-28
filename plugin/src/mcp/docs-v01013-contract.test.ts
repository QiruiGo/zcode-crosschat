import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { interruptFirst } from '../core/mailbox.js';
import { decideWakePreemption, type WakePreemptionDecisionInput } from '../engine/wake-preemption.js';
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
  review: read('plugin/src/mcp/tools-review.ts'),
  approvalDecision: read('plugin/src/core/approval-decision.ts'),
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
      expect(text).toContain('锁竞争');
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
    const entries = docs.changelog.split(/\r?\n/).filter((line) => /^\d+\./.test(line));
    const fullHit = entries.filter((line) => line.includes('全部命中'));
    expect(fullHit.length).toBeGreaterThan(0);
    for (const line of fullHit) {
      expect(line).toContain('继续签票');
      expect(line).not.toContain('并释放本次租约');
      expect(line).not.toContain('并释放本轮租约');
      expect(line).not.toContain('即释放本次租约');
    }
    const leaseEntry = entries.find((line) => line.startsWith('82. '));
    expect(leaseEntry).toContain('零命中或部分命中时不签票');
    expect(leaseEntry).toContain('部分命中恢复本轮前已有租约');
    expect(leaseEntry).toContain('全部命中后继续签票，不释放本次租约');
  });

  it('documents compact revalidation and explicit external-file atomicity limits', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill]) {
      expect(text).toContain('compact-checkpoint');
      expect(text).toContain('正文复验');
      expect(text).toContain('无跨文件原子性');
    }
    expect(docs.design).toContain('registry → team');
  });

  it('removes the deleted third ticket path and lock-timeout exception', () => {
    for (const text of [docs.protocol, docs.changelog, docs.skill]) {
      expect(text).not.toContain('三条签票路径');
      expect(text).not.toContain('注册表锁超时回退');
      expect(text).not.toContain('注册表锁超时例外');
      expect(text).not.toContain('先 claim 再在团队锁内签票');
      expect(text).toContain('锁竞争直接邮箱降级');
    }
  });

  it('separates conservative scan blocking from destructive action authorization', () => {
    for (const text of [docs.protocol, docs.limitations, docs.changelog, docs.skill]) {
      expect(text).not.toContain('未消费且无');
      expect(text).not.toContain('未消费且没有');
      expect(text).toContain('扫描阻断');
      expect(text).toContain('动作授权');
      expect(text).toContain('cancelledAt');
      expect(text).toContain('取消优先');
    }
    const base: WakePreemptionDecisionInput = {
      teamId: 'team', to: 'member', now: 1_000,
      marker: { kind: 'valid', marker: { teamId: 'team', to: 'member', sid: 'sid', expiresAt: 2_000 } },
      nonce: { kind: 'missing' },
    };
    expect(decideWakePreemption(base)).toBe('block');
    expect(decideWakePreemption({ ...base, nonce: { kind: 'nonce', nonce: {
      teamId: 'team', agentKey: 'member', sid: 'sid', ts: 500,
      used: true, steerPreemptionStage: 'committed', steerPreemptionExpiresAt: 2_000,
    } } })).toBe('reclaim');
    expect(decideWakePreemption({ ...base, explicitCommit: true })).toBe('reclaim');
    expect(decideWakePreemption({ ...base, marker: { kind: 'valid', marker: {
      teamId: 'team', to: 'other', sid: 'sid', expiresAt: 2_000,
    } } })).toBe('ignore');
    expect(decideWakePreemption({ ...base, now: 2_000 })).toBe('reclaim');
  });

  it('distinguishes all three approval closure stages and their payload facts', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill, docs.changelog]) {
      expect(text).not.toContain('关窗时台账原文不变');
      expect(text).not.toContain('`approval_window_closed` 时台账原文不变');
      expect(text).not.toContain('提交前关窗返回 `approval_window_closed`，不写审批文件、台账、回执或审批审计');
      expect(text).toContain('写文件前关窗');
      expect(text).toContain('文件已写、台账提交前关窗');
      expect(text).toContain('approvalFileWritten:true');
      expect(text).toContain('ledgerPendingRecovery:true');
      expect(text).toContain('台账未变');
      expect(text).toContain('台账提交后、通知前关窗');
      expect(text).toContain('decisionCommitted:true');
      expect(text).toContain('notificationPending:true');
      expect(text).toContain('不补发成功批准回执');
    }
    const helperStart = docs.review.indexOf('function approvalClosedAfterWrite');
    const helper = docs.review.slice(helperStart, docs.review.indexOf('/**', helperStart));
    expect(helper).toContain("...(fileWritten ? { approvalFileWritten: true } : {})");
    if (helper.includes('operation: ToolReviewOperation')) {
      expect(helper).toContain('const matchesOperation = ledger.state === operation.decision');
      expect(helper).toContain('ledger.reviewOperation?.operationId === operation.operationId');
      expect(helper).toContain('const receiptConfirmed = matchesOperation && ledger.reviewOperation?.receiptConfirmed === true');
      expect(helper).toContain('...(receiptConfirmed ? {} : { notificationPending: true })');
      expect(helper).toContain(': decisionCommitted ? { decisionCommitted: true, notificationPending: true } : { ledgerPendingRecovery: true }');
      expect(helper).not.toContain('...(decisionCommitted ? { decisionCommitted: true, notificationPending: true } : { ledgerPendingRecovery: true })');
    } else {
      expect(helper).toContain("...(decisionCommitted ? { decisionCommitted: true, notificationPending: true } : { ledgerPendingRecovery: true })");
    }
    const writeStart = docs.review.indexOf('const shouldWrite = existing === undefined || identityChanged');
    const commitStart = docs.review.indexOf('const committed = await commitApprovalDecision', writeStart);
    const finishStart = docs.review.indexOf('const finished = await finishApprovalReceipt', commitStart);
    const beforeCommit = docs.review.slice(writeStart, commitStart);
    const afterCommit = docs.review.slice(commitStart, finishStart);
    expect(beforeCommit).toContain('await writeApprovalFile');
    expect(beforeCommit).toMatch(/approvalClosedAfterWrite\(requestId, file, ledger, false, shouldWrite(?:, operation)?\)/);
    expect(afterCommit).toMatch(/approvalClosedAfterWrite\(requestId, file, committed\.ledger, true, shouldWrite(?:, operation)?\)/);
  });

  it('requires current ledger facts before disclosing a committed historical operation', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill, docs.changelog]) {
      expect(text).toContain('历史操作语义匹配且当前台账');
      for (const field of ['state', 'decidedAt', 'decidedBy', 'decisionSource', 'operationId']) {
        expect(text).toContain('`' + field + '`');
      }
      expect(text).toContain('即使历史操作已确认');
      expect(text).toContain('ledgerPendingRecovery:true');
      expect(text).toContain('不报 `decisionCommitted`');
      expect(text).not.toContain('未匹配才报台账待恢复');
      expect(text).not.toContain('历史操作已确认即可披露 decisionCommitted');
    }
    const disclosureStart = docs.approvalDecision.indexOf('export function approvalOperationDisclosure');
    if (disclosureStart >= 0) {
      const disclosure = docs.approvalDecision.slice(disclosureStart, docs.approvalDecision.indexOf('\n}', disclosureStart));
      expect(disclosure).toContain('const operation = ledger.reviewOperation');
      for (const field of ['ledger.state', 'ledger.decidedAt', 'ledger.decidedBy', 'ledger.decisionSource']) {
        expect(disclosure).toContain(field);
      }
      expect(disclosure).toContain('operation.operationId !== (approval.reviewOperationId ?? operation.operationId)');
      expect(disclosure).toContain('return { ledgerPendingRecovery: true }');
      expect(disclosure).toContain('return operation.receiptConfirmed');
    }
  });

  it('applies the request deadline to same-decision denial recovery', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill]) {
      expect(text).toContain('同语义拒绝恢复同样受请求截止时间约束');
      expect(text).toContain('不能只在入口判断请求是否已经过期');
      expect(text).not.toContain('拒绝恢复不受请求截止时间约束');
    }
  });

  it('returns non-recoverable guidance when approval expires during receipt reads', () => {
    for (const text of [docs.protocol, docs.skill]) {
      expect(text).toContain('读取回执邮箱期间过期');
      expect(text).toContain('approval_window_closed');
      expect(text).toContain('decisionCommitted:true');
      expect(text).toContain('notificationPending:true');
      expect(text).toContain('不再要求重试同一决定');
      expect(text).toContain('请求方重发');
      expect(text).not.toContain('读取回执邮箱期间过期后仍要求重试同一决定');
    }
  });

  it('documents stopped-turn cancellation outcomes and persistent evidence failure', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill, docs.changelog]) {
      for (const term of ['cancelled', 'no-match', 'transferred', 'evidence-error', '候选读取失败或损坏最多重验一次', '重验仍不确定', '阻断替代启动', '取消本次票据', '签发时间不晚于本操作票据', 'committed', '持续读取失败', '不会继续启动']) {
        expect(text).toContain(term);
      }
      expect(text).not.toContain('单次读取失败可忽略');
      expect(text).not.toContain('取消结果不参与启动判定');
    }
  });

  it('strictly retries uncertain cancelled-ticket candidates and preserves partial counts', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill, docs.changelog]) {
      for (const term of ['严格读取', '缺席', '读取失败', '格式损坏', '候选旧票', '最多重验一次', '部分取消数量', '不报成功', '接管方 committed 票']) {
        expect(text).toContain(term);
      }
      expect(text).not.toContain('候选读取失败直接跳过');
      expect(text).not.toContain('部分取消仍报成功');
    }
  });

  it('applies deadline checks inside approval ledger commits for both decisions', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill]) {
      expect(text).toContain('批准与拒绝共享');
      expect(text).toContain('台账实际写入前');
      expect(text).toContain('提交内部读取跨窗同样关窗');
      expect(text).toContain('台账不变');
      expect(text).toContain('不补发成功回执');
    }
  });

  it('returns closed approval guidance for receipt-read errors after expiry', () => {
    for (const text of [docs.protocol, docs.skill]) {
      expect(text).toContain('读取跨期且抛错');
      expect(text).toContain('approval_window_closed');
      expect(text).toContain('decisionCommitted:true');
      expect(text).toContain('notificationPending:true');
      expect(text).toContain('不可补发');
      expect(text).toContain('不要求重试');
    }
  });

  it('reports approvalFileWritten only for an actual write in this invocation', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill, docs.changelog]) {
      expect(text).toContain('approvalFileWritten');
      expect(text).toContain('本次实际写入');
      expect(text).toContain('复用已有审批文件');
      expect(text).toContain('不出现');
    }
  });

  it('limits old-turn preservation to skips before termination', () => {
    for (const text of [docs.protocol, docs.changelog]) {
      expect(text).not.toContain('未发起新回合（如容量不足等跳过）时旧回合保持不动');
      expect(text).toContain('终止动作之前');
      expect(text).toContain('已终止后不启动');
    }
  });

  it('describes actual output filtering without a universal sanitization promise', () => {
    for (const text of [docs.protocol, docs.limitations, docs.changelog, docs.skill]) {
      expect(text).not.toContain('不保留原始异常、故障路径、用户名或凭据');
      expect(text).toContain('failureEvidence');
      expect(text).toContain('固定分类');
      expect(text).toContain('safeErrorText');
      expect(text).toContain('自由文本');
    }
  });

  it('documents final compensation, TTL and receipt recovery behavior', () => {
    for (const text of [docs.protocol, docs.limitations, docs.skill, docs.changelog]) {
      for (const term of ['启动前取消', '前序租约', '目录扫描异常', 'retry-prompt', '钳制', '操作身份', '回执身份', '批准过期后', '回执确认写入异常']) {
        expect(text).toContain(term);
      }
    }
    const request: ApprovalRequestView = {
      requestId: 'request', from: 'a', to: 'b', tool: 'tool', expiresAt: 1_000,
    };
    const approval: ApprovalFile = {
      requestId: 'request', decision: 'approved', approvedBy: 'lead', tool: 'tool',
      decidedAt: 900, expiresAt: 1_000, reviewOperation: 'xc_review-v1',
    };
    const read: ApprovalRead = { status: 'ok', approval };
    const ledger: ApprovalDecisionLedger = { state: 'approved', decidedAt: 900, decidedBy: 'lead' };
    expect(planApprovalDecision({ request, ledger, read, action: 'approve', approvedBy: 'lead', now: 950, ttlMs: 20_000 }))
      .toMatchObject({ kind: 'replay', approval: { expiresAt: 1_000 } });
  });
});
