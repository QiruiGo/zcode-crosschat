/**
 * v0.7 C7（M3）单测：xc_review 审批轨（DESIGN-V0.7 §3.2/§3.3）。
 *
 * 覆盖面：
 * - list axis:"approval"：待批清单（规范路径 pending 且无审批文件；旧自定义路径保留并披露状态）；
 * - approve：仅现任 lead（not_lead）；自批闸（lead=from/to 仍拒）；批准窗缺省=剩余 ttl、
 *   显式 ttl 超请求窗时钳制并披露；审批文件落地 + 台账 approved + 审计 tool-approval +
 *   请求方收 approval_result 回执帧；approve 可从无结果门拒 refused 转入（后者写者胜）；
 * - approve 请求已过期 → approval_window_closed；requestId 未知 → tool_request_not_found；
 * - deny：无有效批准时任何成员可代拒；撤销有效批准仅现任 lead；台账 denied + 审批文件
 *   decision=denied + 回执；带结果的辞谢与执行终态不可重开；
 * - axis:"approval" + accept/discard → invalid_params（轴用错显式拒）；
 * - 旧 list/accept/discard 路径零影响（回归抽查）。
 */
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as approvalFiles from '../core/toolapproval.js';
import { payloadOf } from './protocol.js';
import { identityStore } from './identity.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { readMailbox, appendMailboxLocked, createMessage } from '../core/mailbox.js';
import { readToolRequest, toolRequestFingerprint } from '../core/toolledger.js';
import { readApprovalFile } from '../core/toolapproval.js';
import { readJsonl } from '../core/jsonl.js';
import { approvalsFile, engineLogFile, inboxFile, toolRequestFile } from '../core/paths.js';
import { handleReview, mapReviewError } from './tools-review.js';

let stateRoot: string;

const NOW = Date.now();
const REQUEST_ID = 'review-0001-4b8e';

beforeEach(async () => {
  stateRoot = join(mkdtempSync(join(tmpdir(), 'xc-review-approval-')), '.crosschat');
  const team = newTeamState({ teamId: 'default', founderKey: 'bee', now: NOW });
  team.members.push(
    { key: 'bee', sessionId: 'sess_bee', role: 'peer', joinedAt: NOW, lastSeen: NOW },
    { key: 'aye', sessionId: 'sess_aye', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    { key: 'lead', sessionId: 'sess_lead', role: 'peer', joinedAt: NOW, lastSeen: NOW },
  );
  team.leadKey = 'lead';
  await writeTeam(stateRoot, team);
  for (const [conn, key, sid] of [['conn-bee', 'bee', 'sess_bee'], ['conn-aye', 'aye', 'sess_aye'], ['conn-lead', 'lead', 'sess_lead']] as const) {
    identityStore.bind(conn, {
      sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
      sessionId: sid, role: 'peer', boundAt: NOW,
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(join(stateRoot, '..'), { recursive: true, force: true });
});

/** 直驱 handleReview 的入口包装：与注册器 handler 同口径（ToolError → 错误信封）。 */
async function review(args: Parameters<typeof handleReview>[1], conn: string): Promise<Awaited<ReturnType<typeof handleReview>>> {
  try {
    // peer 根钉到临时目录，评审工具不读写宿主真实注册表。
    return await handleReview({ stateRoot, workspace: stateRoot, env: { XC_MESSAGING_DIR: join(stateRoot, "peer-root") } }, args, conn);
  } catch (err) {
    return mapReviewError(err);
  }
}

async function seedRequest(state: 'pending' | 'refused' = 'pending', ttlMs = 3_600_000, bound = true): Promise<void> {
  const { createToolRequest } = await import('../core/toolledger.js');
  const content = JSON.stringify({
    type: 'tool_request', requestId: REQUEST_ID, from: 'bee', to: 'aye', tool: 'mcp__probe__ping',
    args: {}, reason: '宿主注入类工具', approval: { required: true },
  });
  const message = createMessage('bee', 'aye', content, { deliveryClaimedAt: NOW });
  if (bound) await appendMailboxLocked(stateRoot, 'default', 'aye', message);
  await createToolRequest(stateRoot, {
    requestId: REQUEST_ID, from: 'bee', to: 'aye', tool: 'mcp__probe__ping', reason: '宿主注入类工具',
    ttlMs, maxResultChars: 64_000, state, createdAt: NOW - 1000, expiresAt: NOW + ttlMs,
    ...(bound ? { requestMessageId: message.id, requestFingerprint: toolRequestFingerprint(content) } : {}),
    ...(state === 'refused' ? { decidedBy: 'gate', decisionReason: 'approval missing' } : {}),
  });
}

describe('xc_review v0.7: axis approval 待批清单', () => {
  it('explicit non-approval axis cannot approve a transfer request', async () => {
    await seedRequest();
    const result = await review({ action: 'approve', axis: 'peer', id: REQUEST_ID }, 'conn-lead');
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({ error: 'invalid_params' });
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('pending');
  });
  it('pending 且无审批文件 → 在列；规范路径有审批文件/已拒 → 不在列', async () => {
    await seedRequest('pending');
    const { createToolRequest } = await import('../core/toolledger.js');
    await createToolRequest(stateRoot, {
      requestId: 'with-file', from: 'bee', to: 'aye', tool: 't2', reason: 'r2',
      ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 3_600_000,
    });
    await createToolRequest(stateRoot, {
      requestId: 'unbound-one', from: 'bee', to: 'aye', tool: 't2', reason: 'r2',
      ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 3_600_000,
    });
    const { writeApprovalFile } = await import('../core/toolapproval.js');
    await writeApprovalFile(stateRoot, {
      requestId: 'with-file', decision: 'approved', approvedBy: 'lead', decidedAt: NOW, expiresAt: NOW + 60_000, tool: 't2',
    });
    await createToolRequest(stateRoot, {
      requestId: 'refused-one', from: 'bee', to: 'aye', tool: 't3', reason: 'r3',
      ttlMs: 3_600_000, maxResultChars: 64_000, state: 'refused', createdAt: NOW, expiresAt: NOW + 3_600_000,
    });
    const result = await review( { action: 'list', axis: 'approval' }, 'conn-bee');
    const payload = payloadOf(result);
    expect(payload['count']).toBe(2);
    const rows = payload['rows'] as Array<Record<string, unknown>>;
    expect(rows.find((row) => row['requestId'] === REQUEST_ID)).toMatchObject({
      requestId: REQUEST_ID, from: 'bee', to: 'aye', tool: 'mcp__probe__ping', approvable: true,
    });
    expect(rows.find((row) => row['requestId'] === 'unbound-one')).toMatchObject({ approvable: false, bindingReason: 'request_binding_missing' });
    expect(rows.find((row) => row['requestId'] === 'refused-one')).toBeUndefined();
    expect(typeof rows.find((row) => row['requestId'] === REQUEST_ID)!['remainingTtlMs']).toBe('number');
  });

  it('空清单 → 零行（不缺省炸）', async () => {
    const result = await review( { action: 'list', axis: 'approval' }, 'conn-bee');
    expect(payloadOf(result)['count']).toBe(0);
  });
});

describe('xc_review approval decision replacement', () => {
  it('replaces a previous deny with the second member decision in the file, ledger, and receipt', async () => {
    await seedRequest();
    const first = await review({ action: 'deny', axis: 'approval', id: REQUEST_ID, note: '第一次拒绝' }, 'conn-aye');
    expect(first.isError, JSON.stringify(payloadOf(first))).not.toBe(true);
    const firstDecidedAt = (await readToolRequest(stateRoot, REQUEST_ID))?.decidedAt;
    vi.spyOn(Date, 'now').mockReturnValue(NOW + 1_000);
    const second = await review({ action: 'deny', axis: 'approval', id: REQUEST_ID, note: '第二次拒绝' }, 'conn-lead');
    expect(second.isError, JSON.stringify(payloadOf(second))).not.toBe(true);
    expect(payloadOf(second)).toMatchObject({ decision: 'denied', approvedBy: 'lead', ledgerState: 'denied' });
    const file = await readApprovalFile(stateRoot, REQUEST_ID);
    expect(file.status).toBe('ok');
    if (file.status !== 'ok') return;
    expect(file.approval).toMatchObject({
      decision: 'denied', approvedBy: 'lead', decidedAt: NOW + 1_000, note: '第二次拒绝',
    });
    expect(file.approval.decidedAt).not.toBe(firstDecidedAt);
    expect(await readToolRequest(stateRoot, REQUEST_ID)).toMatchObject({
      state: 'denied', decidedBy: 'lead', decisionReason: '第二次拒绝', decidedAt: file.approval.decidedAt,
    });
    const results = (await readMailbox(stateRoot, 'default', 'bee'))
      .map((entry) => JSON.parse(entry.content) as Record<string, unknown>)
      .filter((frame) => frame['type'] === 'approval_result');
    expect(results).toHaveLength(2);
    expect(results[1]).toMatchObject({ requestId: REQUEST_ID, decision: 'denied', decidedBy: 'lead' });
    const events = await readJsonl<Record<string, unknown>>(
      engineLogFile(stateRoot), (value): value is Record<string, unknown> => !!value && typeof value === 'object',
    );
    expect(events.filter((event) => event['event'] === 'tool-approval')).toHaveLength(2);
    expect(events.filter((event) => event['event'] === 'tool-approval')[1]).toMatchObject({
      requestId: REQUEST_ID, decision: 'denied', approvedBy: 'lead',
    });
  });
});

describe('xc_review v0.7: approve（lead 轨）', () => {
  it('lead 批准：审批文件落地 + 台账 approved + 审计 + 请求方回执帧', async () => {
    await seedRequest('pending');
    const result = await review(
      { action: 'approve', axis: 'approval', id: REQUEST_ID, note: '同意本次代执行' },
      'conn-lead',
    );
    const payload = payloadOf(result);
    expect(payload).toMatchObject({ decision: 'approved', approvedBy: 'lead', ledgerState: 'approved' });
    expect(typeof payload['expiresAt']).toBe('number');
    const read = await readApprovalFile(stateRoot, REQUEST_ID);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') {
      expect(read.approval).toMatchObject({ decision: 'approved', approvedBy: 'lead', tool: 'mcp__probe__ping', note: '同意本次代执行' });
      // 批准窗 ≤ 请求窗。
      expect(read.approval.expiresAt).toBeLessThanOrEqual(NOW + 3_600_000);
    }
    expect(await readToolRequest(stateRoot, REQUEST_ID)).toMatchObject({ state: 'approved', decidedBy: 'lead' });
    const beeMail = await readMailbox(stateRoot, 'default', 'bee');
    expect(beeMail).toHaveLength(1);
    expect(JSON.parse(beeMail[0]!.content)).toMatchObject({ type: 'approval_result', decision: 'approved', decidedBy: 'lead' });
  });

  it('显式 ttlMs 超请求剩余窗 → 钳制并披露（approvalWindowClamped）', async () => {
    await seedRequest('pending', 600_000); // 请求窗 10min
    const result = await review(
      { action: 'approve', axis: 'approval', id: REQUEST_ID, ttlMs: 7_200_000 },
      'conn-lead',
    );
    const payload = payloadOf(result);
    expect(payload['approvalWindowClamped'], JSON.stringify(payload)).toBe(true);
    const read = await readApprovalFile(stateRoot, REQUEST_ID);
    if (read.status !== 'ok') throw new Error('expected ok');
    expect(read.approval.expiresAt).toBeLessThanOrEqual(NOW + 600_000);
  });

  it('非 lead 批准 → not_lead（指引文件轨）', async () => {
    await seedRequest('pending');
    const result = await review(
      { action: 'approve', axis: 'approval', id: REQUEST_ID },
      'conn-aye',
    );
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({ error: 'not_lead', leadKey: 'lead' });
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('pending');
  });

  it('lead 恰为请求方/执行方 → self-approval refused（只能走文件轨）', async () => {
    // lead=bee（请求方）。
    const team = (await import('../core/teamstate.js')).newTeamState({ teamId: 'default', founderKey: 'bee', now: NOW });
    team.members.push(
      { key: 'bee', sessionId: 'sess_bee', role: 'peer', joinedAt: NOW, lastSeen: NOW },
      { key: 'aye', sessionId: 'sess_aye', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    );
    team.leadKey = 'bee';
    await writeTeam(stateRoot, team);
    await seedRequest('pending');
    const result = await review(
      { action: 'approve', axis: 'approval', id: REQUEST_ID },
      'conn-bee',
    );
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({ error: 'self-approval refused' });
  });

  it('approve 可从无结果门拒 refused 转入（后者写者胜）；请求已过期 → approval_window_closed', async () => {
    await seedRequest('refused');
    const revived = await review(
      { action: 'approve', axis: 'approval', id: REQUEST_ID },
      'conn-lead',
    );
    expect(payloadOf(revived)).toMatchObject({ decision: 'approved', ledgerState: 'approved' });

    // 同一请求把 expiresAt 拨到过去（模拟过期；requestId 不可复用）。
    const { updateToolRequest } = await import('../core/toolledger.js');
    await updateToolRequest(stateRoot, REQUEST_ID, (l) => ({ ...l, expiresAt: NOW - 1000 }));
    const closed = await review(
      { action: 'approve', axis: 'approval', id: REQUEST_ID },
      'conn-lead',
    );
    expect(closed.isError).toBe(true);
    expect(payloadOf(closed)).toMatchObject({ error: 'approval_window_closed' });
  });

  it('未知 requestId → tool_request_not_found；缺 id → invalid_params', async () => {
    const unknown = await review(
      { action: 'approve', axis: 'approval', id: 'ghost' },
      'conn-lead',
    );
    expect(unknown.isError).toBe(true);
    expect(payloadOf(unknown)).toMatchObject({ error: 'tool_request_not_found' });
    const noId = await review(
      { action: 'approve', axis: 'approval' },
      'conn-lead',
    );
    expect(noId.isError).toBe(true);
    expect(payloadOf(noId)).toMatchObject({ error: 'invalid_params' });
  });
});

describe('xc_review v0.10.13: request binding at approval entry', () => {
  it('lists an unbound legacy request as not approvable and rejects approval before any write', async () => {
    await seedRequest('pending', 3_600_000, false);
    const before = await readToolRequest(stateRoot, REQUEST_ID);
    const listed = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(payloadOf(listed)['rows']).toEqual([expect.objectContaining({
      requestId: REQUEST_ID, approvable: false, bindingReason: 'request_binding_missing',
    })]);
    expect(String(listed.content[0]?.text)).toContain('request_binding_missing');
    const result = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({ error: 'request_binding_missing', requestId: REQUEST_ID });
    expect(await readToolRequest(stateRoot, REQUEST_ID)).toEqual(before);
    expect((await readApprovalFile(stateRoot, REQUEST_ID)).status).toBe('missing');
    expect(await readMailbox(stateRoot, 'default', 'bee')).toEqual([]);
  });

  it('returns request_binding_missing when approval binding evidence is absent', async () => {
    await seedRequest();
    const { updateToolRequest } = await import('../core/toolledger.js');
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => {
      const next = { ...ledger };
      delete next.requestMessageId;
      delete next.requestFingerprint;
      return next;
    });
    const result = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({ error: 'request_binding_missing', requestId: REQUEST_ID });
    expect((await readApprovalFile(stateRoot, REQUEST_ID)).status).toBe('missing');
    expect(await readMailbox(stateRoot, 'default', 'bee')).toEqual([]);
  });

  it('returns request_binding_mismatch for a changed fingerprint or missing bound envelope', async () => {
    await seedRequest();
    const { updateToolRequest } = await import('../core/toolledger.js');
    const original = (await readToolRequest(stateRoot, REQUEST_ID))!;
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => ({ ...ledger, requestFingerprint: '0'.repeat(64) }));
    const mismatched = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(mismatched.isError).toBe(true);
    expect(payloadOf(mismatched)).toMatchObject({ error: 'request_binding_mismatch', requestId: REQUEST_ID });

    await updateToolRequest(stateRoot, REQUEST_ID, () => ({ ...original, requestMessageId: 'missing-envelope' }));
    const missing = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(missing.isError).toBe(true);
    expect(payloadOf(missing)).toMatchObject({ error: 'request_binding_mismatch', requestId: REQUEST_ID });
    expect((await readApprovalFile(stateRoot, REQUEST_ID)).status).toBe('missing');
    expect(await readMailbox(stateRoot, 'default', 'bee')).toEqual([]);
  });

  it('rejects a ledger tool name that differs from the bound request in list and approve', async () => {
    await seedRequest();
    const { updateToolRequest } = await import('../core/toolledger.js');
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => ({ ...ledger, tool: 'mcp__probe__other' }));
    const before = await readToolRequest(stateRoot, REQUEST_ID);
    const listed = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(payloadOf(listed)['rows']).toEqual([expect.objectContaining({
      requestId: REQUEST_ID, approvable: false, bindingReason: 'request_binding_mismatch',
    })]);
    const approved = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(approved.isError).toBe(true);
    expect(payloadOf(approved)).toMatchObject({ error: 'request_binding_mismatch', requestId: REQUEST_ID });
    expect(await readToolRequest(stateRoot, REQUEST_ID)).toEqual(before);
    expect((await readApprovalFile(stateRoot, REQUEST_ID)).status).toBe('missing');
  });

  it('isolates a malformed approval path and reports a fixed approval diagnostic', async () => {
    await seedRequest();
    const { createToolRequest } = await import('../core/toolledger.js');
    const secondId = 'review-path-healthy';
    const content = JSON.stringify({
      type: 'tool_request', requestId: secondId, from: 'bee', to: 'aye', tool: 'mcp__probe__pong',
      args: {}, reason: 'healthy request', approval: { required: true },
    });
    const message = createMessage('bee', 'aye', content, { deliveryClaimedAt: NOW });
    await appendMailboxLocked(stateRoot, 'default', 'aye', message);
    await createToolRequest(stateRoot, {
      requestId: secondId, from: 'bee', to: 'aye', tool: 'mcp__probe__pong', reason: 'healthy request',
      ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 3_600_000,
      requestMessageId: message.id, requestFingerprint: toolRequestFingerprint(content),
    });
    const { toolRequestFile } = await import('../core/paths.js');
    const damaged = JSON.parse(readFileSync(toolRequestFile(stateRoot, REQUEST_ID), 'utf8'));
    damaged.approvalFile = 123;
    writeFileSync(toolRequestFile(stateRoot, REQUEST_ID), JSON.stringify(damaged));
    const listed = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(listed.isError).not.toBe(true);
    expect(payloadOf(listed)['rows']).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestId: REQUEST_ID, approvable: false, bindingReason: 'invalid_approval_path' }),
      expect.objectContaining({ requestId: secondId, approvable: true }),
    ]));
    const approved = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(approved.isError).toBe(true);
    expect(payloadOf(approved)).toMatchObject({ error: 'invalid_approval_path', requestId: REQUEST_ID });
    expect((await readApprovalFile(stateRoot, REQUEST_ID)).status).toBe('missing');
  });

  it.each(['relative.json', ''])('isolates an unusable string approval path %j without reading it', async (approvalFile) => {
    await seedRequest();
    const damaged = JSON.parse(readFileSync(toolRequestFile(stateRoot, REQUEST_ID), 'utf8'));
    damaged.approvalFile = approvalFile;
    writeFileSync(toolRequestFile(stateRoot, REQUEST_ID), JSON.stringify(damaged));
    const readSpy = vi.spyOn(approvalFiles, 'readApprovalFile');
    const listed = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(listed.isError).not.toBe(true);
    expect(payloadOf(listed)['rows']).toEqual([
      expect.objectContaining({
        requestId: REQUEST_ID, approvable: false, bindingReason: 'invalid_approval_path', approvalPathStatus: 'malformed',
      }),
    ]);
    expect(readSpy).not.toHaveBeenCalled();
    const approved = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(approved.isError).toBe(true);
    expect(payloadOf(approved)).toMatchObject({ error: 'invalid_approval_path', requestId: REQUEST_ID });
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('allows a non-lead deny after the approval window closes during file reading', async () => {
    await seedRequest();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const approved = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID, ttlMs: 1_000 }, 'conn-lead');
    expect(approved.isError).not.toBe(true);
    const original = approvalFiles.readApprovalFile;
    const readSpy = vi.spyOn(approvalFiles, 'readApprovalFile').mockImplementationOnce(async (...args) => {
      const read = await original(...args);
      clock.mockReturnValue(NOW + 1_001);
      return read;
    });
    expect(JSON.parse(readFileSync(approvalsFile(stateRoot, REQUEST_ID), 'utf8')).expiresAt).toBe(NOW + 1_000);
    const denied = await review({ action: 'deny', axis: 'approval', id: REQUEST_ID }, 'conn-bee');
    expect(readSpy).toHaveBeenCalled();
    const observed = await Promise.all(readSpy.mock.results.map((result) => result.value));
    expect(observed[0]).toMatchObject({ status: 'ok', approval: { decision: 'approved' } });
    expect(observed.at(-1)).toMatchObject({ status: 'ok', approval: { decision: 'denied' } });
    expect(denied.isError, JSON.stringify(payloadOf(denied))).not.toBe(true);
    expect(await readToolRequest(stateRoot, REQUEST_ID)).toMatchObject({ state: 'denied', decidedBy: 'bee' });
    expect(await readApprovalFile(stateRoot, REQUEST_ID)).toMatchObject({ status: 'ok', approval: { decision: 'denied' } });
  });

  it('keeps approval-list ledger reads quiet while approval mutations still audit bad ledgers', async () => {
    await seedRequest();
    const { createToolRequest } = await import('../core/toolledger.js');
    const healthyId = 'review-ledger-healthy';
    const content = JSON.stringify({
      type: 'tool_request', requestId: healthyId, from: 'bee', to: 'aye', tool: 'mcp__probe__pong',
      args: {}, reason: 'healthy request', approval: { required: true },
    });
    const message = createMessage('bee', 'aye', content, { deliveryClaimedAt: NOW });
    await appendMailboxLocked(stateRoot, 'default', 'aye', message);
    await createToolRequest(stateRoot, {
      requestId: healthyId, from: 'bee', to: 'aye', tool: 'mcp__probe__pong', reason: 'healthy request',
      ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 3_600_000,
      requestMessageId: message.id, requestFingerprint: toolRequestFingerprint(content),
    });
    const { toolRequestFile } = await import('../core/paths.js');
    writeFileSync(toolRequestFile(stateRoot, 'review-ledger-bad'), '{truncated');

    const listed = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(listed.isError).not.toBe(true);
    expect(payloadOf(listed)).toMatchObject({ unreadableLedgers: 1 });
    expect(payloadOf(listed)['rows']).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestId: REQUEST_ID, approvable: true }),
      expect.objectContaining({ requestId: healthyId, approvable: true }),
    ]));
    expect(existsSync(engineLogFile(stateRoot))).toBe(false);

    const approved = await review({ action: 'approve', axis: 'approval', id: 'review-ledger-bad' }, 'conn-lead');
    expect(approved.isError).toBe(true);
    expect(payloadOf(approved)).toMatchObject({ error: 'tool_request_not_found', requestId: 'review-ledger-bad' });
    expect(readFileSync(engineLogFile(stateRoot), 'utf8')).toContain('"event":"tool-ledger-unreadable"');
  });

  it('rejects unsafe legacy tool identifiers in list, approve, and deny without writes', async () => {
    await seedRequest();
    const { updateToolRequest } = await import('../core/toolledger.js');
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => ({ ...ledger, tool: 'mcp__probe__ping\nINJECTED' }));
    const before = await readToolRequest(stateRoot, REQUEST_ID);
    const listed = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(payloadOf(listed)['rows']).toEqual([expect.objectContaining({
      requestId: REQUEST_ID, approvable: false, bindingReason: 'unsafe_tool_identifier',
    })]);
    for (const action of ['approve', 'deny'] as const) {
      const result = await review({ action, axis: 'approval', id: REQUEST_ID }, action === 'approve' ? 'conn-lead' : 'conn-aye');
      expect(result.isError).toBe(true);
      expect(payloadOf(result)).toMatchObject({ error: 'unsafe_tool_identifier', requestId: REQUEST_ID });
      expect(await readToolRequest(stateRoot, REQUEST_ID)).toEqual(before);
      expect((await readApprovalFile(stateRoot, REQUEST_ID)).status).toBe('missing');
      expect(await readMailbox(stateRoot, 'default', 'bee')).toEqual([]);
    }
  });

  it('keeps authorization and window errors ahead of binding and receipt recovery', async () => {
    await seedRequest('pending', 3_600_000, false);
    const { updateToolRequest } = await import('../core/toolledger.js');
    const { createMessage } = await import('../core/mailbox.js');
    const { appendMailboxLocked } = await import('../core/mailbox.js');
    const receipt = createMessage('aye', 'bee', JSON.stringify({
      type: 'tool_result', requestId: REQUEST_ID, from: 'aye', tool: 'mcp__probe__ping', status: 'refused', reason: 'approval missing',
    }));
    await appendMailboxLocked(stateRoot, 'default', 'bee', receipt);
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => ({
      ...ledger, state: 'refused', decidedBy: 'gate', decisionReason: 'approval missing',
      gateReceiptPendingMessageId: receipt.id,
    }));
    const before = await readToolRequest(stateRoot, REQUEST_ID);
    const nonLead = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-aye');
    expect(payloadOf(nonLead)).toMatchObject({ error: 'not_lead' });
    expect(await readToolRequest(stateRoot, REQUEST_ID)).toEqual(before);
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => ({ ...ledger, expiresAt: Date.now() - 1 }));
    const expired = await readToolRequest(stateRoot, REQUEST_ID);
    const closed = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(payloadOf(closed)).toMatchObject({ error: 'approval_window_closed' });
    expect(await readToolRequest(stateRoot, REQUEST_ID)).toEqual(expired);
    expect((await readApprovalFile(stateRoot, REQUEST_ID)).status).toBe('missing');
  });

  it('isolates a damaged request envelope while keeping healthy requests approvable', async () => {
    await seedRequest();
    const { createToolRequest } = await import('../core/toolledger.js');
    const secondId = 'review-0002';
    const secondContent = JSON.stringify({
      type: 'tool_request', requestId: secondId, from: 'bee', to: 'aye', tool: 'mcp__probe__pong',
      args: {}, reason: 'healthy request', approval: { required: true },
    });
    const secondMessage = createMessage('bee', 'aye', secondContent, { deliveryClaimedAt: NOW });
    await appendMailboxLocked(stateRoot, 'default', 'aye', secondMessage);
    await createToolRequest(stateRoot, {
      requestId: secondId, from: 'bee', to: 'aye', tool: 'mcp__probe__pong', reason: 'healthy request',
      ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 3_600_000,
      requestMessageId: secondMessage.id, requestFingerprint: toolRequestFingerprint(secondContent),
    });
    const path = inboxFile(stateRoot, 'default', 'aye');
    const damaged = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    damaged[0].content = 'fixture damaged';
    writeFileSync(path, damaged.map((line) => JSON.stringify(line)).join('\n') + '\n');

    const listed = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(listed.isError).not.toBe(true);
    expect(payloadOf(listed)['rows']).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestId: REQUEST_ID, approvable: false, bindingReason: 'request_binding_mismatch' }),
      expect.objectContaining({ requestId: secondId, approvable: true }),
    ]));
    const approved = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(approved.isError).toBe(true);
    expect(payloadOf(approved)).toMatchObject({ error: 'request_binding_mismatch', requestId: REQUEST_ID });
    expect((await readApprovalFile(stateRoot, REQUEST_ID)).status).toBe('missing');
  });

  it('keeps approval-list mailbox reads quiet while approval mutations still audit malformed lines', async () => {
    await seedRequest();
    appendFileSync(inboxFile(stateRoot, 'default', 'aye'), 'fixture damaged\n');
    const listed = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(listed.isError).not.toBe(true);
    expect(payloadOf(listed)['rows']).toEqual([expect.objectContaining({ requestId: REQUEST_ID, approvable: true })]);
    expect(existsSync(engineLogFile(stateRoot))).toBe(false);

    const approved = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(approved.isError).not.toBe(true);
    expect(readFileSync(engineLogFile(stateRoot), 'utf8')).toContain('"event":"malformed-lines"');
  });

  it('rejects credential-shaped tool identifiers behind an MCP namespace', async () => {
    await seedRequest();
    const secret = ['sk', 'A1b2'.repeat(8)].join('-');
    const tool = `mcp__fixture__${secret}`;
    const { updateToolRequest } = await import('../core/toolledger.js');
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => ({ ...ledger, tool }));
    const listed = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(payloadOf(listed)['rows']).toEqual([expect.objectContaining({
      requestId: REQUEST_ID, tool: '(unsafe tool identifier)', approvable: false, bindingReason: 'unsafe_tool_identifier',
    })]);
    expect(JSON.stringify(listed)).not.toContain(secret);
    const approved = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
    expect(approved.isError).toBe(true);
    expect(payloadOf(approved)).toMatchObject({ error: 'unsafe_tool_identifier', requestId: REQUEST_ID });
    expect(JSON.stringify(approved)).not.toContain(secret);
  });
});

describe('xc_review v0.7: deny（无有效批准时无 lead 门）', () => {
  it('任何成员可代拒：台账 denied + 审批文件 denied + 回执帧', async () => {
    await seedRequest('pending');
    const result = await review(
      { action: 'deny', axis: 'approval', id: REQUEST_ID, note: '本次不需要' },
      'conn-aye',
    );
    expect(payloadOf(result)).toMatchObject({ decision: 'denied', approvedBy: 'aye', ledgerState: 'denied' });
    expect(await readToolRequest(stateRoot, REQUEST_ID)).toMatchObject({ state: 'denied', decisionReason: '本次不需要' });
    const read = await readApprovalFile(stateRoot, REQUEST_ID);
    if (read.status !== 'ok') throw new Error('expected ok');
    expect(read.approval.decision).toBe('denied');
    const beeMail = await readMailbox(stateRoot, 'default', 'bee');
    expect(JSON.parse(beeMail[0]!.content)).toMatchObject({ type: 'approval_result', decision: 'denied' });
  });
});

describe('xc_review v0.7: 轴纪律与回归', () => {
  it('axis:"approval" + accept → invalid_params（轴用错显式拒）', async () => {
    const result = await review(
      { action: 'accept', axis: 'approval' },
      'conn-bee',
    );
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({ error: 'invalid_params' });
  });

  it('旧路径回归：list/accept/discard held 队列照常（axis 缺省 all）', async () => {
    const listed = await review( {}, 'conn-bee');
    expect(payloadOf(listed)).toMatchObject({ action: 'list', count: 0 });
  });
});

// ---------------------------------------------------------------------------
// v0.7.2 复验（P3 修复）：C7-B6 approve 对 executed 台账仍成功 + C7-B7 list 呈现
// 已过期 pending 为可批
// ---------------------------------------------------------------------------

describe('xc_review v0.7.2 (C7-B6): 终态台账不接受审批动作', () => {
  // 红队裁决 c7b6.jsonl：完整链路至 executed 后 lead approve → ok（ledgerState:
  // "executed"）、重写审批文件、B 收到 approval_result{approved, decidedAt:执行之后}。
  for (const state of ['executed', 'error', 'expired'] as const) {
    it(`${state} 台账 → approve 被拒（不写审批文件、不发回执、不改台账）`, async () => {
      await seedRequest('pending');
      const { updateToolRequest } = await import('../core/toolledger.js');
      await updateToolRequest(stateRoot, REQUEST_ID, (l) => ({ ...l, state, decidedAt: NOW - 500, decidedBy: 'aye', decisionReason: `tool_result:${state}` }));
      const result = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID }, 'conn-lead');
      expect(result.isError).toBe(true);
      expect(payloadOf(result)).toMatchObject({ error: 'request_already_finalized', ledgerState: state });
      // 台账未被破坏；没有审批文件落盘；没有回执帧。
      expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe(state);
      expect((await readApprovalFile(stateRoot, REQUEST_ID)).status).toBe('missing');
      expect(await readMailbox(stateRoot, 'default', 'bee')).toHaveLength(0);
    });

    it(`${state} 台账 → deny 同样被拒（终态不被审批动作改写）`, async () => {
      await seedRequest('pending');
      const { updateToolRequest } = await import('../core/toolledger.js');
      await updateToolRequest(stateRoot, REQUEST_ID, (l) => ({ ...l, state, decidedAt: NOW - 500 }));
      const result = await review({ action: 'deny', axis: 'approval', id: REQUEST_ID }, 'conn-bee');
      expect(result.isError).toBe(true);
      expect(payloadOf(result)).toMatchObject({ error: 'request_already_finalized' });
      expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe(state);
    });
  }

  it('executed 台账 + 已存在的审批文件 → 不被重写（decidedAt 不变）', async () => {
    await seedRequest('pending');
    const { writeApprovalFile } = await import('../core/toolapproval.js');
    const { updateToolRequest } = await import('../core/toolledger.js');
    await writeApprovalFile(stateRoot, {
      requestId: REQUEST_ID, decision: 'approved', approvedBy: 'lead', decidedAt: NOW - 60_000, expiresAt: NOW + 60_000, tool: 'mcp__probe__ping',
    });
    await updateToolRequest(stateRoot, REQUEST_ID, (l) => ({ ...l, state: 'executed', decidedAt: NOW - 30_000, decidedBy: 'aye' }));
    const result = await review({ action: 'approve', axis: 'approval', id: REQUEST_ID, note: 'late blessing' }, 'conn-lead');
    expect(result.isError).toBe(true);
    const file = await readApprovalFile(stateRoot, REQUEST_ID);
    expect(file.status).toBe('ok');
    if (file.status === 'ok') {
      expect(file.approval.decidedAt).toBe(NOW - 60_000); // 未被覆写
      expect(file.approval.note).toBeUndefined();
    }
    // 请求方也没有收到迟到回执。
    expect(await readMailbox(stateRoot, 'default', 'bee')).toHaveLength(0);
  });

  it('非终态（pending/approved/无结果门拒 refused/denied）仍可被 approve 或 deny（合法流程不破坏）', async () => {
    for (const state of ['pending', 'approved', 'refused', 'denied'] as const) {
      for (const action of ['approve', 'deny'] as const) {
        await seedRequest('pending');
        const { updateToolRequest } = await import('../core/toolledger.js');
        await updateToolRequest(stateRoot, REQUEST_ID, (l) => ({
          ...l, state,
          ...(state === 'refused' ? { decidedBy: 'gate', decisionReason: 'approval missing', resultMessageId: undefined } : {}),
        }));
        const result = await review({ action, axis: 'approval', id: REQUEST_ID }, action === 'approve' ? 'conn-lead' : 'conn-aye');
        expect(payloadOf(result), `${state}/${action}`).toMatchObject({
          decision: action === 'approve' ? 'approved' : 'denied',
          ledgerState: action === 'approve' ? 'approved' : 'denied',
        });
        rmSync(join(stateRoot, 'toolrequests'), { recursive: true, force: true });
        rmSync(join(stateRoot, 'approvals'), { recursive: true, force: true });
        rmSync(join(stateRoot, 'inbox'), { recursive: true, force: true });
      }
    }
  });
});

describe('xc_review v0.7.2 (C7-B7): 已过窗的 pending 不进可批清单', () => {
  // 红队裁决 c7b7.jsonl：ttlMs=4000 的请求在 expiresAt 已过 4s、sweeper 未动时，
  // xc_review list 仍列其为待批（remainingTtlMs:0）并附 approveHow。
  it('expiresAt 已过的 pending → 不在 rows，单列 lapsedWindowClosed 计数', async () => {
    const { createToolRequest } = await import('../core/toolledger.js');
    await seedRequest('pending', 4000);
    await createToolRequest(stateRoot, {
      requestId: 'lapsed-one', from: 'bee', to: 'aye', tool: 't2', reason: 'r2',
      ttlMs: 4000, maxResultChars: 64_000, state: 'pending',
      createdAt: NOW - 9000, expiresAt: NOW - 5000,
    });
    const result = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    const payload = payloadOf(result);
    expect(payload['count']).toBe(1);
    expect((payload['rows'] as Array<Record<string, unknown>>).map((r) => r['requestId'])).toEqual([REQUEST_ID]);
    expect(payload['lapsedWindowClosed']).toBe(1);
    const text = String(result.content[0]?.text ?? '');
    expect(text).not.toContain('lapsed-one'); // 过期请求不进行列、不出现在文本面
    expect(text).toContain('另有 1 条已过 expiresAt');
    // 每条可批行都带 approveHow（未被过滤逻辑误伤）。
    for (const row of payload['rows'] as Array<Record<string, unknown>>) {
      expect(row['approveHow']).toContain('xc_review({action:"approve"');
      expect(row['remainingTtlMs'] as number).toBeGreaterThan(0);
    }
  });

  it('全部过期 → 空清单 + 说明（不再误导可批）', async () => {
    await seedRequest('pending', 4000);
    const { updateToolRequest } = await import('../core/toolledger.js');
    await updateToolRequest(stateRoot, REQUEST_ID, (l) => ({ ...l, expiresAt: NOW - 5000 }));
    const result = await review({ action: 'list', axis: 'approval' }, 'conn-lead');
    expect(payloadOf(result)['count']).toBe(0);
    expect(String(result.content[0]?.text ?? '')).toContain('没有待批准的转办请求');
  });
});
