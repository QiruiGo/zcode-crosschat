/**
 * v0.7 C7（M3）单测：core/toolapproval.ts —— 审批授权文件读写与校验纯函数。
 *
 * 覆盖面（DESIGN-V0.7 §2.3 + E4 §6.4 实测三形态的确定性化）：
 * - readApprovalFile：missing / malformed（不可解析 JSON 与形状不符）/ ok；
 * - override 路径逃出状态根 → malformed（fail-closed）；
 * - checkApproval 全矩阵：缺失/畸形/denied/自批（from 或 to）/工具不符/过期/
 *   批准窗超出请求窗 → 放行；
 * - writeApprovalFile：原子落地 + 返回路径；approvalFileExists；
 * - isWithinStateRoot  containment。
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  approvalFileExists,
  approvalFilePresence,
  approvalOperationBinding,
  buildApprovalFile,
  checkApproval,
  isToolRequestAnswered,
  isToolRequestApprovable,
  isToolRequestApprovalClosureCandidate,
  isToolRequestFirstRefusable,
  isToolRequestSweepable,
  isWithinStateRoot,
  readApprovalFile,
  writeApprovalFile,
  type ApprovalFile,
  type ApprovalRequestView,
} from './toolapproval.js';
import { approvalsFile } from './paths.js';
import { planApprovalDecision, type ApprovalDecisionLedger } from './approval-decision.js';

let stateRoot: string;

beforeEach(() => {
  stateRoot = resolve(join(mkdtempSync(join(tmpdir(), 'xc-toolapproval-')), '.crosschat'));
});

afterEach(() => {
  rmSync(join(stateRoot, '..'), { recursive: true, force: true });
});

describe('isToolRequestAnswered', () => {
  it('does not reflect request id or approver input in malformed diagnostics', async () => {
    await writeApprovalFile(stateRoot, approval());
    const file = approvalsFile(stateRoot, request.requestId);
    writeFileSync(file, JSON.stringify({ ...approval(), requestId: '/fixture/private-marker' }));
    expect(await readApprovalFile(stateRoot, request.requestId)).toEqual({
      status: 'malformed', reason: 'approval file malformed (requestId mismatch)',
    });
    writeFileSync(file, JSON.stringify({ ...approval(), approvedBy: 'lead\nINJECTED /fixture/private-marker' }));
    expect((await readApprovalFile(stateRoot, request.requestId))?.status).toBe('malformed');
  });
  it.each([
    [{ state: 'executed' }, true],
    [{ state: 'error' }, true],
    [{ state: 'refused', decidedBy: 'executor', resultMessageId: 'm1' }, true],
    [{ state: 'refused', resultMessageId: 'm1' }, true],
    [{ state: 'refused', decidedBy: 'executor' }, false],
    [{ state: 'refused', decidedBy: 'gate', resultMessageId: 'gate-m1' }, true],
    [{ state: 'refused', decisionSource: 'gate', decidedBy: 'gate', resultMessageId: 'gate-m1' }, false],
    [{ state: 'refused', decisionSource: 'executor', decidedBy: 'gate', resultMessageId: 'm1' }, true],
    [{ state: 'refused', decisionSource: 'executor', decidedBy: 'gate' }, false],
    [{ state: 'approved', resultMessageId: 'm1' }, false],
  ] as const)('%j => %s', (ledger, expected) => {
    expect(isToolRequestAnswered(ledger)).toBe(expected);
  });
});

describe('approval lifecycle predicates', () => {
  it.each([
    [{ state: 'pending' }, true, false, true, false],
    [{ state: 'approved' }, true, false, false, false],
    [{ state: 'denied' }, true, false, false, true],
    [{ state: 'refused', decisionSource: 'gate', decidedBy: 'gate' }, true, false, false, true],
    [{ state: 'refused', decisionSource: 'gate', decidedBy: 'gate', resultMessageId: 'gate-result' }, true, false, false, true],
    [{ state: 'refused', decisionSource: 'executor', decidedBy: 'worker' }, true, false, false, true],
    [{ state: 'refused', decisionSource: 'executor', decidedBy: 'worker', resultMessageId: 'result' }, false, true, false, true],
    [{ state: 'refused', decidedBy: 'worker' }, true, false, false, true],
    [{ state: 'executed' }, false, true, false, true],
    [{ state: 'error' }, false, true, false, true],
    [{ state: 'expired' }, false, false, false, true],
  ] as const)('%j has distinct approval, answer, first-refusal, and sweep semantics', (ledger, approvable, answered, firstRefusable, sweepable) => {
    expect(isToolRequestApprovable(ledger)).toBe(approvable);
    expect(isToolRequestAnswered(ledger)).toBe(answered);
    expect(isToolRequestFirstRefusable(ledger)).toBe(firstRefusable);
    expect(isToolRequestSweepable(ledger)).toBe(sweepable);
    expect(isToolRequestApprovalClosureCandidate(ledger)).toBe(ledger.state === 'denied' || ledger.state === 'refused');
  });
});

const NOW = 1_000_000;

const request: ApprovalRequestView = {
  requestId: 'r-001',
  tool: 'mcp__probe__ping',
  from: 'bee',
  to: 'aye',
  expiresAt: NOW + 3_600_000,
};

function approval(overrides: Partial<ApprovalFile> = {}): ApprovalFile {
  return {
    requestId: 'r-001',
    decision: 'approved',
    approvedBy: 'lead',
    decidedAt: NOW - 1000,
    expiresAt: NOW + 60_000,
    tool: 'mcp__probe__ping',
    ...overrides,
  };
}

async function writeRaw(content: string, requestId = 'r-001'): Promise<void> {
  mkdirSync(join(stateRoot, 'approvals'), { recursive: true });
  writeFileSync(approvalsFile(stateRoot, requestId), content);
}

describe('toolapproval v0.7: 读取三态', () => {
  it('missing → {status:"missing"}', async () => {
    expect(await readApprovalFile(stateRoot, 'r-001')).toEqual({ status: 'missing' });
  });

  it('不可解析 JSON → malformed (unparseable JSON)（E4 §6.4 实测形态）', async () => {
    await writeRaw('{"requestId":"r-001","decisi');
    const read = await readApprovalFile(stateRoot, 'r-001');
    expect(read).toEqual({ status: 'malformed', reason: 'approval file malformed (unparseable JSON)' });
  });

  it('可解析但形状不符 / requestId 与文件名不一致 → malformed', async () => {
    await writeRaw(JSON.stringify({ requestId: 'r-001' }));
    expect((await readApprovalFile(stateRoot, 'r-001')).status).toBe('malformed');
    await writeRaw(JSON.stringify(approval({ requestId: 'r-other' })));
    expect((await readApprovalFile(stateRoot, 'r-001')).status).toBe('malformed');
  });

  it('ok 态原样返回', async () => {
    await writeRaw(JSON.stringify(approval()));
    const read = await readApprovalFile(stateRoot, 'r-001');
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.approval.approvedBy).toBe('lead');
  });

  it('preserves a valid tool-track operation marker and rejects an invalid marker', async () => {
    await writeRaw(JSON.stringify(approval({ reviewOperation: 'xc_review-v1' })));
    expect(await readApprovalFile(stateRoot, 'r-001')).toMatchObject({
      status: 'ok', approval: { reviewOperation: 'xc_review-v1' },
    });
    await writeRaw(JSON.stringify({ ...approval(), reviewOperation: 'unknown-track' }));
    expect(await readApprovalFile(stateRoot, request.requestId)).toMatchObject({
      status: 'malformed', reason: 'approval file malformed (invalid fields: reviewOperation must be "xc_review-v1" when present)',
    });
    await writeRaw(JSON.stringify({ ...approval(), reviewOperationId: 'not-a-uuid' }));
    expect(await readApprovalFile(stateRoot, request.requestId)).toMatchObject({
      status: 'malformed', reason: 'approval file malformed (invalid fields: reviewOperationId must be a UUID)',
    });
    const bound = approval({ reviewOperationBinding: approvalOperationBinding(approval()) });
    await writeRaw(JSON.stringify(bound));
    expect(await readApprovalFile(stateRoot, 'r-001')).toMatchObject({ status: 'ok', approval: bound });
    await writeRaw(JSON.stringify({ ...bound, reviewOperationBinding: 'not-a-digest' }));
    expect(await readApprovalFile(stateRoot, request.requestId)).toMatchObject({
      status: 'malformed', reason: 'approval file malformed (invalid fields: reviewOperationBinding must be a SHA-256 hex digest)',
    });
  });

  it('override 路径逃出状态根 → malformed（fail-closed；授予理由见词表）', async () => {
    const outside = join(stateRoot, '..', 'evil.json');
    writeFileSync(outside, JSON.stringify(approval()));
    const read = await readApprovalFile(stateRoot, 'r-001', outside);
    expect(read).toEqual({ status: 'malformed', reason: 'approval file outside state root' });
  });

  it('override 路径在状态根内正常读', async () => {
    const inside = join(stateRoot, 'approvals', 'custom.json');
    mkdirSync(join(stateRoot, 'approvals'), { recursive: true });
    writeFileSync(inside, JSON.stringify(approval()));
    expect((await readApprovalFile(stateRoot, 'r-001', inside)).status).toBe('ok');
  });
});

describe('toolapproval v0.7: 校验全矩阵', () => {
  it('有效批准 → ok', () => {
    expect(checkApproval({ status: 'ok', approval: approval() }, request, NOW)).toEqual({ ok: true });
  });

  it('缺失 / 畸形 / denied / 自批 / 工具不符 / 过期 / 窗口越界', () => {
    const cases: Array<[Parameters<typeof checkApproval>[0], string]> = [
      [{ status: 'missing' }, 'approval missing'],
      [{ status: 'malformed', reason: 'approval file malformed (unparseable JSON)' }, 'approval file malformed (unparseable JSON)'],
      [{ status: 'ok', approval: approval({ decision: 'denied' }) }, 'approval denied'],
      [{ status: 'ok', approval: approval({ approvedBy: 'bee' }) }, 'self-approval refused'],
      [{ status: 'ok', approval: approval({ approvedBy: 'aye' }) }, 'self-approval refused'],
      [{ status: 'ok', approval: approval({ tool: 'mcp__other__x' }) }, 'approval tool mismatch'],
      [{ status: 'ok', approval: approval({ expiresAt: NOW }) }, 'approval expired'],
      [{ status: 'ok', approval: approval({ decidedAt: NOW, expiresAt: NOW - 1 }) }, 'approval expired'],
      [{ status: 'ok', approval: approval({ expiresAt: NOW - 1 }) }, 'approval expired'],
      [{ status: 'ok', approval: approval({ expiresAt: request.expiresAt + 1 }) }, 'approval window exceeds request ttl'],
    ];
    for (const [read, reason] of cases) {
      const verdict = checkApproval(read, request, NOW);
      expect(verdict.ok, reason).toBe(false);
      if (!verdict.ok) expect(verdict.reason, reason).toBe(reason);
    }
  });

  it('批准窗恰等于请求窗边界 → ok（≤ 请求窗）', () => {
    expect(checkApproval({ status: 'ok', approval: approval({ expiresAt: request.expiresAt }) }, request, NOW).ok).toBe(true);
  });
});

describe('toolapproval v0.7: 写入与 containment', () => {
  it('writeApprovalFile 原子落地 + 返回路径；approvalFileExists', async () => {
    const file = await writeApprovalFile(stateRoot, approval());
    expect(file).toBe(approvalsFile(stateRoot, 'r-001'));
    expect(existsSync(file)).toBe(true);
    expect(await approvalFileExists(stateRoot, 'r-001')).toBe(true);
    expect(await approvalFilePresence(stateRoot, 'r-001')).toBe('file');
    expect(await approvalFileExists(stateRoot, 'r-zzz')).toBe(false);
    expect(await approvalFilePresence(stateRoot, 'r-zzz')).toBe('missing');
    expect(await approvalFileExists(stateRoot, 'r-001', join(stateRoot, 'approvals', 'custom.json'))).toBe(false);
  });

  it('approvalFileExists 对存在目录返回 false，presence 标记 directory', async () => {
    const directory = join(stateRoot, 'approvals', 'custom.json');
    mkdirSync(directory, { recursive: true });
    expect(await approvalFileExists(stateRoot, 'r-001', directory)).toBe(false);
    expect(await approvalFilePresence(stateRoot, 'r-001', directory)).toBe('directory');
    expect(await readApprovalFile(stateRoot, 'r-001', directory)).toEqual({
      status: 'malformed', reason: 'approval file malformed (not a regular file)',
    });
  });

  it('buildApprovalFile 字段与 note 可选', () => {
    expect(buildApprovalFile({ requestId: 'r', decision: 'denied', approvedBy: 'x', decidedAt: 1, expiresAt: 2, tool: 't' }))
      .toEqual({ requestId: 'r', decision: 'denied', approvedBy: 'x', decidedAt: 1, expiresAt: 2, tool: 't' });
    expect(buildApprovalFile({ requestId: 'r', decision: 'approved', approvedBy: 'x', decidedAt: 1, expiresAt: 2, tool: 't', note: 'n' }).note).toBe('n');
  });

  it('isWithinStateRoot：严格根内/根自身/相对路径/逃逸', () => {
    expect(isWithinStateRoot(stateRoot, approvalsFile(stateRoot, 'r'))).toBe(true);
    expect(isWithinStateRoot(stateRoot, stateRoot)).toBe(false);
    expect(isWithinStateRoot(stateRoot, 'approvals/r.json')).toBe(false);
    expect(isWithinStateRoot(stateRoot, join(stateRoot, '..', 'evil.json'))).toBe(false);
  });
});

describe('planApprovalDecision', () => {
  const pending: ApprovalDecisionLedger = { state: 'pending' };
  const plan = (read: Parameters<typeof checkApproval>[0], ledger: ApprovalDecisionLedger = pending, ttlMs?: number, action: 'approve' | 'deny' = 'approve', approvedBy = 'lead', note?: string) =>
    planApprovalDecision({ request, ledger, read, action, approvedBy, note, now: NOW, ttlMs });

  it('recovers the original legacy approval window when TTL is omitted', () => {
    const existing = approval({ expiresAt: NOW + 1_000 });
    expect(plan({ status: 'ok', approval: existing })).toMatchObject({ kind: 'recover', approval: existing });
  });

  it('allows an omitted TTL for a tool-track approval using the full request window', () => {
    const existing = approval({ decidedAt: NOW, expiresAt: request.expiresAt, reviewOperation: 'xc_review-v1' });
    expect(plan({ status: 'ok', approval: existing })).toMatchObject({ kind: 'recover', approval: existing });
  });

  it('keeps the explicit short-window conflict for tool-track files when TTL is omitted', () => {
    const existing = approval({ decidedAt: NOW, expiresAt: NOW + 1_000, reviewOperation: 'xc_review-v1' });
    expect(plan({ status: 'ok', approval: existing })).toMatchObject({ kind: 'conflict', reason: 'approval_decision_conflict' });
  });

  it('preserves a matching short tool-track window', () => {
    const existing = approval({ decidedAt: NOW, expiresAt: NOW + 1_000, reviewOperation: 'xc_review-v1' });
    expect(plan({ status: 'ok', approval: existing }, pending, 1_000)).toMatchObject({ kind: 'recover', approval: existing });
  });

  it.each([2_000, 20_000])('rejects a different explicit tool-track window without reopening it (ttl=%s)', (ttlMs) => {
    const existing = approval({ decidedAt: NOW, expiresAt: NOW + 1_000, reviewOperation: 'xc_review-v1' });
    expect(plan({ status: 'ok', approval: existing }, pending, ttlMs)).toMatchObject({ kind: 'conflict', reason: 'approval_decision_conflict' });
  });

  it('closes an expired same decision instead of creating a new approval', () => {
    const existing = approval({ expiresAt: NOW });
    expect(plan({ status: 'ok', approval: existing })).toMatchObject({ kind: 'closed', reason: 'approval_window_closed' });
  });

  it.each([
    { decidedAt: NOW + 1 },
    { decidedAt: NOW + 1_001, expiresAt: NOW + 500 },
  ])('conflicts on impossible disk times (%j)', (times) => {
    expect(plan({ status: 'ok', approval: approval(times) })).toMatchObject({ kind: 'conflict', reason: 'approval_decision_conflict' });
  });

  it('rejects an existing same decision beyond the request limit before TTL handling', () => {
    const existing = approval({ expiresAt: request.expiresAt + 1 });
    expect(plan({ status: 'ok', approval: existing }, pending, 1_000)).toMatchObject({ kind: 'conflict', reason: 'approval_window_exceeds_request' });
  });

  it('recognizes a legacy approval already migrated by the gate as replay', () => {
    const existing = approval();
    expect(plan({ status: 'ok', approval: existing }, {
      state: 'approved', decidedAt: existing.decidedAt, decidedBy: existing.approvedBy, decisionSource: 'review',
    })).toMatchObject({ kind: 'replay', approval: existing });
  });

  it('reports ambiguous legacy provenance instead of silently continuing it', () => {
    expect(plan({ status: 'ok', approval: approval() }, {
      state: 'approved', decidedAt: NOW - 99, decidedBy: 'lead', decisionSource: 'review',
    })).toMatchObject({ kind: 'conflict', reason: 'approval_decision_conflict' });
  });

  it('replaces a different valid file-track decision while preserving revocation', () => {
    const existing = approval({ decision: 'denied', approvedBy: 'other', expiresAt: NOW });
    const result = plan({ status: 'ok', approval: existing }, { state: 'denied', decidedBy: 'other' }, undefined, 'approve');
    expect(result).toMatchObject({ kind: 'replace', decision: 'approved', decidedAt: NOW });
    expect(plan({ status: 'ok', approval: approval() }, { state: 'approved' }, undefined, 'deny')).toMatchObject({ kind: 'replace', decision: 'denied' });
  });

  it('recovers an unanswered gate refusal but closes answered and expired requests', () => {
    expect(plan({ status: 'ok', approval: approval() }, {
      state: 'refused', decisionSource: 'gate', decidedBy: 'gate',
    })).toMatchObject({ kind: 'recover' });
    expect(plan({ status: 'ok', approval: approval() }, {
      state: 'refused', decisionSource: 'executor', decidedBy: 'b', resultMessageId: 'result',
    })).toMatchObject({ kind: 'closed', reason: 'request_already_finalized' });
    expect(plan({ status: 'missing' }, { state: 'expired' })).toMatchObject({ kind: 'closed', reason: 'request_already_finalized' });
  });

  it('discloses a committed pending notification when an expired ledger is replanned', () => {
    const existing = approval({ expiresAt: NOW });
    const operation = {
      operationId: '11111111-1111-4111-8111-111111111111',
      receiptMessageId: '22222222-2222-4222-8222-222222222222',
      decision: 'approved' as const, approvedBy: existing.approvedBy,
      decidedAt: existing.decidedAt, expiresAt: existing.expiresAt, receiptConfirmed: false,
    };
    expect(plan({ status: 'ok', approval: existing }, { state: 'expired', reviewOperation: operation })).toMatchObject({
      kind: 'closed', reason: 'request_already_finalized', decisionCommitted: true, notificationPending: true,
    });
  });

  it('closes an expired request before creating a denial window', () => {
    expect(planApprovalDecision({
      request: { ...request, expiresAt: NOW }, ledger: pending, read: { status: 'missing' },
      action: 'deny', approvedBy: 'lead', now: NOW,
    })).toMatchObject({ kind: 'closed', reason: 'approval_window_closed' });
  });

  it('closes denial recovery and replay when the request window has elapsed', () => {
    const existing = approval({ decision: 'denied', expiresAt: NOW });
    const closedRequest = { ...request, expiresAt: NOW };
    const recovered = planApprovalDecision({
      request: closedRequest, ledger: { state: 'denied', decidedAt: existing.decidedAt, decidedBy: existing.approvedBy },
      read: { status: 'ok', approval: existing }, action: 'deny', approvedBy: existing.approvedBy, now: NOW,
    });
    expect(recovered).toMatchObject({ kind: 'closed', reason: 'approval_window_closed' });
    const replayed = planApprovalDecision({
      request: closedRequest,
      ledger: { state: 'denied', decidedAt: existing.decidedAt, decidedBy: existing.approvedBy, decisionSource: 'review' },
      read: { status: 'ok', approval: existing }, action: 'deny', approvedBy: existing.approvedBy, now: NOW,
    });
    expect(replayed).toMatchObject({ kind: 'closed', reason: 'approval_window_closed' });
  });

  it('creates a new bounded window and clamps an oversized requested TTL', () => {
    expect(plan({ status: 'missing' })).toMatchObject({ kind: 'create', decidedAt: NOW, expiresAt: request.expiresAt, ttlMs: request.expiresAt - NOW, clamped: false });
    expect(plan({ status: 'missing' }, pending, request.expiresAt)).toMatchObject({ kind: 'create', clamped: true });
    expect(planApprovalDecision({ request: { ...request, expiresAt: NOW }, ledger: pending, read: { status: 'missing' }, action: 'approve', approvedBy: 'lead', now: NOW }))
      .toMatchObject({ kind: 'closed', reason: 'approval_window_closed' });
  });
});

// ---------------------------------------------------------------------------
// v0.7.2 复验（P3 修复）：C7-B2 自批守卫大小写敏感 + C7-B3 畸形审批诊断分流
// ---------------------------------------------------------------------------

describe('toolapproval v0.7.2 (C7-B2): 自批守卫按成员键归一化', () => {
  // 红队裁决 c7b2b.jsonl：approvedBy:"REQB"/"ExecA"/"LEAD1"/"Lead1" 均放行（字面串
  // 比较），只有精确键 reqb/execa 被拒。成员键由 sanitizeKey 生成（小写折叠），
  // 故审批文件里的 approvedBy 也过同一条清洗链再比对。
  const variants = ['bee', 'BEE', 'Bee', 'bEe', 'aye', 'AYE', 'Aye', 'lead', 'LEAD', 'Lead', 'third-party', 'Third_Party'];

  it('请求方/执行方的大小写与折叠变体一律 self-approval refused', () => {
    for (const approvedBy of ['bee', 'BEE', 'Bee', 'bEe', 'bee ', 'bee-', 'aye', 'AYE', 'Aye']) {
      const verdict = checkApproval({ status: 'ok', approval: approval({ approvedBy }) }, request, NOW);
      expect(verdict.ok, approvedBy).toBe(false);
      if (!verdict.ok) expect(verdict.reason, approvedBy).toBe('self-approval refused');
    }
  });

  it('第三方（含大小写变体）照常放行', () => {
    for (const approvedBy of ['lead', 'LEAD', 'Lead', 'third-party', 'Third_Party']) {
      const verdict = checkApproval({ status: 'ok', approval: approval({ approvedBy }) }, request, NOW);
      expect(verdict.ok, approvedBy).toBe(true);
    }
    expect(variants.length).toBeGreaterThan(0);
  });

  it('空 approvedBy 不触发自批闸（由字段校验另行拒）', () => {
    // sanitizeKey('') = ''，与任何成员键都不等；空串在 readApprovalFile 侧已被
    // invalid fields 拒掉，这里只锁定「不被误判成自批」。
    const verdict = checkApproval({ status: 'ok', approval: approval({ approvedBy: '' }) }, request, NOW);
    expect(verdict.ok).toBe(true);
  });
});

describe('toolapproval v0.7.2 (C7-B3): 畸形审批文件诊断分流', () => {
  // 红队裁决 c7b3.jsonl：9 个变体全部返回同一理由 unparseable JSON。修复后按形态分流：
  // 不可解析 / 非对象 / 字段非法（逐项列出）/ requestId 与文件名不符。
  it('真·不可解析 JSON → unparseable JSON', async () => {
    await writeRaw('{"requestId":"r-001","decisi');
    expect(await readApprovalFile(stateRoot, 'r-001')).toEqual({
      status: 'malformed',
      reason: 'approval file malformed (unparseable JSON)',
    });
  });

  it('可解析但顶层不是对象 → not a JSON object', async () => {
    for (const raw of ['[{"requestId":"r-001"}]', '"just a string"', '42', 'null', 'true']) {
      await writeRaw(raw);
      const read = await readApprovalFile(stateRoot, 'r-001');
      expect(read, raw).toEqual({ status: 'malformed', reason: 'approval file malformed (not a JSON object)' });
    }
  });

  it('字段缺失/非法 → invalid fields（逐项列名，不再谎称不可解析）', async () => {
    const cases: Array<[string, unknown, RegExp]> = [
      ['decision 非法值', { ...approval(), decision: 'maybe' }, /decision must be "approved" \| "denied"/],
      ['decision 为 null', { ...approval(), decision: null }, /decision must be "approved" \| "denied"/],
      ['缺 tool', (() => { const a = approval() as unknown as Record<string, unknown>; delete a['tool']; return a; })(), /tool missing/],
      ['缺 approvedBy', (() => { const a = approval() as unknown as Record<string, unknown>; delete a['approvedBy']; return a; })(), /approvedBy missing/],
      ['缺 expiresAt', (() => { const a = approval() as unknown as Record<string, unknown>; delete a['expiresAt']; return a; })(), /expiresAt missing/],
      ['expiresAt 为字符串', { ...approval(), expiresAt: String(NOW + 60_000) }, /expiresAt must be number/],
      ['decidedAt 为字符串', { ...approval(), decidedAt: 'x' }, /decidedAt must be number/],
      ['缺 requestId', (() => { const a = approval() as unknown as Record<string, unknown>; delete a['requestId']; return a; })(), /requestId missing/],
    ];
    for (const [name, value, pattern] of cases) {
      await writeRaw(JSON.stringify(value));
      const read = await readApprovalFile(stateRoot, 'r-001');
      expect(read.status, name).toBe('malformed');
      if (read.status === 'malformed') {
        expect(read.reason, name).toMatch(/^approval file malformed \(invalid fields: /);
        expect(read.reason, name).toMatch(pattern);
      }
    }
  });

  it('requestId 与文件名不符 → requestId mismatch（附文件内实际值）', async () => {
    await writeRaw(JSON.stringify(approval({ requestId: 'r-other' })));
    const read = await readApprovalFile(stateRoot, 'r-001');
    expect(read).toEqual({
      status: 'malformed',
      reason: 'approval file malformed (requestId mismatch)',
    });
  });

  it('合法文件仍是 ok（分流不误伤）', async () => {
    await writeRaw(JSON.stringify(approval()));
    expect((await readApprovalFile(stateRoot, 'r-001')).status).toBe('ok');
  });
});
