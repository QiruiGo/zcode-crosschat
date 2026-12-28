/**
 * v0.7 C6/C7（M2）单测：core/toolgate.ts —— 审批门七步校验 + 共享渲染门。
 *
 * 覆盖面（DESIGN-V0.7 §2.7 + E4 §6.4 失败模式全表）：
 * - 非 tool_request 帧早返回原路径（零影响）；
 * - 台账缺失（fail-closed）/ 目标不符 / 请求方不符 → 遮蔽 + 审计；
 * - 请求过期 → expired 迁移 + 回投请求方；
 * - denied/refused 既往态 → 渲染-only（不重复回投）；
 * - v0.7.2（F-01）拒绝态台账 + 合法审批文件 → 重读并复活（写者胜）；
 * - executed/error → 放行（带头全文）；
 * - pending + 审批缺失 → 首拒侧效应三连（回投 + 台账 refused + lead 待批通知）；
 * - pending + 有效审批文件（文件轨）→ 放行 + 台账 approved；
 * - pending + 自批/畸形/过期/工具不符审批 → 对应 reason 首拒；
 * - approved 后审批失效 → 渲染-only（不迁移不重复回投）；
 * - 遮蔽占位不含请求正文（安全方向）；复读不产生第二张回执（防回投风暴）。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gateToolRequestRender, maskedToolRequestText, approvedToolRequestText, validateToolResultSubmission, type ToolGateContext } from './toolgate.js';
import { createToolRequest, readToolRequest, toolRequestFingerprint, updateToolRequest, type ToolRequestLedger } from './toolledger.js';
import { writeApprovalFile, type ApprovalFile } from './toolapproval.js';
import * as approvalFiles from './toolapproval.js';
import { toolRequestFile } from './paths.js';
import { newTeamState, writeTeam } from './teamstate.js';
import * as mailbox from './mailbox.js';
import { appendMailbox, createMessage, deleteMailboxMessagesLocked, readMailbox } from './mailbox.js';
import { readJsonl } from './jsonl.js';
import type { TeamMessage } from './types.js';

let stateRoot: string;

const NOW = 1_000_000;
const REQUEST_ID = 'r-001';
const SECRET_ARG = 'SUPER-SECRET-ARG-VALUE';

beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  stateRoot = join(mkdtempSync(join(tmpdir(), 'xc-toolgate-')), '.crosschat');
  const team = newTeamState({ teamId: 'default', founderKey: 'bee', now: NOW });
  team.members.push(
    { key: 'bee', sessionId: 'sess_bee', role: 'peer', joinedAt: NOW, lastSeen: NOW },
    { key: 'aye', sessionId: 'sess_aye', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    { key: 'lead', sessionId: 'sess_lead', role: 'peer', joinedAt: NOW, lastSeen: NOW },
  );
  team.leadKey = 'lead';
  await writeTeam(stateRoot, team);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(join(stateRoot, '..'), { recursive: true, force: true });
});

function requestContent(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'tool_request', requestId: REQUEST_ID, from: 'bee', tool: 'mcp__probe__ping',
    args: { token: SECRET_ARG }, reason: '宿主注入类工具，B 侧不可达', approval: { required: true },
    ...overrides,
  });
}

function toolRequestMessage(overrides: Record<string, unknown> = {}): TeamMessage {
  return { ...createMessage('bee', 'aye', requestContent(overrides)), id: 'bound-request-message' };
}

async function seedLedger(overrides: Partial<ToolRequestLedger> = {}): Promise<void> {
  const message = toolRequestMessage({
    ...(overrides.tool !== undefined ? { tool: overrides.tool } : {}),
    ...(overrides.reason !== undefined ? { reason: overrides.reason } : {}),
  });
  await appendMailbox(stateRoot, 'default', 'aye', message);
  await createToolRequest(stateRoot, {
    requestId: REQUEST_ID,
    from: 'bee',
    to: 'aye',
    tool: 'mcp__probe__ping',
    reason: '宿主注入类工具，B 侧不可达',
    ttlMs: 3_600_000,
    maxResultChars: 64_000,
    requestMessageId: message.id,
    requestFingerprint: toolRequestFingerprint(message.content),
    state: 'pending',
    createdAt: NOW - 10_000,
    expiresAt: NOW + 3_600_000,
    ...overrides,
  });
}

function ctx(now = NOW, readerKey = 'aye'): ToolGateContext {
  return { stateRoot, teamId: 'default', readerKey, now, teamLockHeld: true };
}

async function approvalFile(overrides: Partial<ApprovalFile> = {}): Promise<void> {
  await writeApprovalFile(stateRoot, {
    requestId: REQUEST_ID,
    decision: 'approved',
    approvedBy: 'lead',
    decidedAt: NOW - 5_000,
    expiresAt: NOW + 60_000,
    tool: 'mcp__probe__ping',
    ...overrides,
  });
}

async function receiptsIn(mailbox: string): Promise<Array<Record<string, unknown>>> {
  return (await readMailbox(stateRoot, 'default', mailbox))
    .map((m) => { try { return JSON.parse(m.content) as Record<string, unknown>; } catch { return {}; } })
    .filter((f) => f['type'] === 'tool_result' || f['type'] === 'approval_result' || f['type'] === 'approval_request');
}

describe('toolgate v0.7: 早返回与 fail-closed', () => {
  it('非 tool_request 帧原样透传（chat/其他协议帧零影响）', async () => {
    const chat = createMessage('bee', 'aye', '普通消息');
    const result = await gateToolRequestRender(chat, ctx());
    expect(result).toEqual({ gate: 'pass', text: '普通消息', transitioned: false });
    const otherFrame = createMessage('bee', 'aye', JSON.stringify({ type: 'task-receipt', taskId: 't1' }));
    expect((await gateToolRequestRender(otherFrame, ctx())).text).toContain('task-receipt');
  });

  it('台账缺失 → 遮蔽 + 回投信封 from + 审计（fail-closed）', async () => {
    const message = toolRequestMessage({ requestId: 'r-ghost' });
    const result = await gateToolRequestRender(message, ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('request ledger missing');
    expect(result.text).not.toContain(SECRET_ARG);
    const receipts = await receiptsIn('bee');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'request ledger missing', from: 'aye' });
    const events = await readJsonl<{ event: string }>(join(stateRoot, 'logs', 'engine.jsonl'), (v): v is { event: string } => typeof v === 'object' && v !== null && typeof (v as { event?: unknown }).event === 'string');
    expect(events.some((e) => e.event === 'tool-decision')).toBe(true);
  });

  it('读取者不是台账指定的执行方 → ledger target mismatch（无回投）', async () => {
    await seedLedger();
    const result = await gateToolRequestRender(toolRequestMessage(), ctx(NOW, 'bee'));
    expect(result.reason).toBe('ledger target mismatch');
    expect(await receiptsIn('bee')).toHaveLength(0);
  });

  it('帧 from 与台账 from 不符 → request from mismatch（防篡改）', async () => {
    await seedLedger();
    const result = await gateToolRequestRender(toolRequestMessage({ from: 'ghost' }), ctx());
    expect(result.reason).toBe('request from mismatch');
    expect(result.text).not.toContain(SECRET_ARG);
  });

  it('missing ledger with an unsafe request id does not create a tombstone outside the ledger directory', async () => {
    const result = await gateToolRequestRender(toolRequestMessage({ requestId: '../escaped' }), ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('request ledger missing');
    expect(existsSync(join(stateRoot, 'toolrequests', '..', 'escaped.json'))).toBe(false);
  });

  it('帧畸形（不可解析/缺字段）→ 遮蔽 + 审计', async () => {
    const broken = createMessage('bee', 'aye', JSON.stringify({ type: 'tool_request', requestId: 42 }));
    const result = await gateToolRequestRender(broken, ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('request frame malformed (unparseable JSON)');
  });
});

describe('toolgate v0.7: 过期与既往拒绝态', () => {
  it('请求过期 → expired 迁移 + 回投 request expired', async () => {
    await seedLedger({ expiresAt: NOW - 1 });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('request expired');
    expect(result.state).toBe('expired');
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('expired');
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.gateReceiptMessageIds).toContain((await readMailbox(stateRoot, 'default', 'bee'))[0]?.id);
    const receipts = await receiptsIn('bee');
    expect(receipts[0]).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'request expired' });
  });

  it('denied → approval denied（渲染-only）', async () => {
    await seedLedger({ state: 'denied' });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('approval denied');
    expect(result.transitioned).toBe(false);
    expect(await receiptsIn('bee')).toHaveLength(0);
  });

  it('refused → 用台账 decisionReason 复述（渲染-only，不重复回投）', async () => {
    await seedLedger({ state: 'refused', decisionReason: 'approval expired' });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.reason).toBe('approval expired');
    expect(await receiptsIn('bee')).toHaveLength(0);
  });

  it('executed/error → 放行（带头全文；回投已发生）', async () => {
    await seedLedger({ state: 'executed', decidedBy: 'lead' });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('pass');
    expect(result.text).toContain('APPROVAL VERIFIED');
    expect(result.text).toContain(SECRET_ARG);
    expect(result.transitioned).toBe(false);
  });
});

describe('toolgate v0.7: 审批缺失首拒三连', () => {
  it('pending + 无审批文件 → 回投 + 台账 refused + lead 待批通知（一次性）', async () => {
    await seedLedger();
    const first = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(first.gate).toBe('refuse');
    expect(first.reason).toBe('approval missing');
    expect(first.state).toBe('refused');
    expect(first.transitioned).toBe(true);
    expect(first.text).not.toContain(SECRET_ARG);

    const ledger = await readToolRequest(stateRoot, REQUEST_ID);
    expect(ledger?.state).toBe('refused');
    expect(ledger?.decidedBy).toBe('gate');
    expect(ledger?.gateReceiptMessageIds).toContain((await readMailbox(stateRoot, 'default', 'bee'))[0]?.id);
    expect(ledger?.approvalNotifiedAt).toBe(NOW);

    // 回执给 bee（tool_result refused），通知给 lead（approval_request）。
    const beeReceipts = await receiptsIn('bee');
    expect(beeReceipts).toHaveLength(1);
    expect(beeReceipts[0]).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'approval missing', from: 'aye' });
    const leadNotes = await receiptsIn('lead');
    expect(leadNotes).toHaveLength(1);
    expect(leadNotes[0]).toMatchObject({ type: 'approval_request', requestId: REQUEST_ID, from: 'bee', tool: 'mcp__probe__ping' });
    expect(String(leadNotes[0]!['approveHow'])).toContain('xc_review');

    // 复读（mail 路可重复触发）：渲染-only，无第二张回执、无第二个 lead 通知。
    const second = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(second.gate).toBe('refuse');
    expect(second.transitioned).toBe(false);
    expect(await receiptsIn('bee')).toHaveLength(1);
    expect(await receiptsIn('lead')).toHaveLength(1);
  });

  it('自批（approvedBy=from）→ self-approval refused 首拒', async () => {
    await seedLedger();
    await approvalFile({ approvedBy: 'bee' });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.reason).toBe('self-approval refused');
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('refused');
  });

  it('畸形审批（截断 JSON）→ approval file malformed (unparseable JSON)', async () => {
    await seedLedger();
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { approvalsFile } = await import('./paths.js');
    mkdirSync(join(stateRoot, 'approvals'), { recursive: true });
    writeFileSync(approvalsFile(stateRoot, REQUEST_ID), '{"requestId":"r-001","decisi');
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.reason).toBe('approval file malformed (unparseable JSON)');
  });

  it('审批过期 / 工具不符 → 对应 reason', async () => {
    await seedLedger();
    await approvalFile({ expiresAt: NOW - 1 });
    expect((await gateToolRequestRender(toolRequestMessage(), ctx())).reason).toBe('approval expired');
    await approvalFile({ expiresAt: NOW + 60_000, tool: 'mcp__other__x' });
    // 上一次已 refused；重置台账再测工具不符。
    const { createToolRequest } = await import('./toolledger.js');
    const secondMessage = { ...toolRequestMessage({ requestId: 'r-002', reason: 'x' }), id: 'bound-request-r-002' };
    await appendMailbox(stateRoot, 'default', 'aye', secondMessage);
    await createToolRequest(stateRoot, {
      requestId: 'r-002', from: 'bee', to: 'aye', tool: 'mcp__probe__ping', reason: 'x',
      ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 3_600_000,
      requestMessageId: secondMessage.id, requestFingerprint: toolRequestFingerprint(secondMessage.content),
    });
    await writeApprovalFile(stateRoot, {
      requestId: 'r-002', decision: 'approved', approvedBy: 'lead', decidedAt: NOW, expiresAt: NOW + 60_000, tool: 'mcp__other__x',
    });
    const result = await gateToolRequestRender(secondMessage, ctx());
    expect(result.reason).toBe('approval tool mismatch');
  });
});

describe('toolgate v0.7: 文件轨放行', () => {
  it('pending + 有效审批文件 → 放行 + 台账 approved（门放行≥1 次）', async () => {
    await seedLedger();
    await approvalFile();
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('pass');
    expect(result.state).toBe('approved');
    expect(result.transitioned).toBe(true);
    expect(result.text).toContain('APPROVAL VERIFIED');
    expect(result.text).toContain('approvedBy=lead');
    expect(result.text).toContain(SECRET_ARG);
    const ledger = await readToolRequest(stateRoot, REQUEST_ID);
    expect(ledger?.state).toBe('approved');
    expect(ledger?.decidedBy).toBe('lead');
    expect(await receiptsIn('bee')).toHaveLength(0);
  });

  it('refuses without exposing the body when the ledger becomes unreadable before approval migration', async () => {
    await seedLedger();
    await approvalFile();
    const originalRead = approvalFiles.readApprovalFile;
    const readSpy = vi.spyOn(approvalFiles, 'readApprovalFile').mockImplementationOnce(async (...args) => {
      const read = await originalRead(...args);
      const ledger = JSON.parse(await readFile(toolRequestFile(stateRoot, REQUEST_ID), 'utf8')) as Record<string, unknown>;
      ledger['state'] = 'broken';
      await writeFile(toolRequestFile(stateRoot, REQUEST_ID), JSON.stringify(ledger), 'utf8');
      return read;
    });

    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(readSpy).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ gate: 'refuse', state: 'pending', transitioned: false, reason: 'approval ledger transition unavailable' });
    expect(result.text).not.toContain(SECRET_ARG);
    expect(result.text).not.toContain('APPROVAL VERIFIED');
    expect(await receiptsIn('bee')).toHaveLength(0);
    const events = await readJsonl<{ event: string }>(join(stateRoot, 'logs', 'engine.jsonl'), (v): v is { event: string } => typeof v === 'object' && v !== null && typeof (v as { event?: unknown }).event === 'string');
    expect(events.some((event) => event.event === 'tool-decision')).toBe(false);
  });

  it('approved 后审批文件过期 → 渲染-only 拒绝（不迁移、不重复回投）', async () => {
    await seedLedger({ state: 'approved', decidedBy: 'lead' });
    await approvalFile({ expiresAt: NOW - 1 });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('approval expired');
    expect(result.transitioned).toBe(false);
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('approved');
    expect(await receiptsIn('bee')).toHaveLength(0);
  });

  it('复读放行态 → 不再迁移（transitioned=false）', async () => {
    await seedLedger();
    await approvalFile();
    expect((await gateToolRequestRender(toolRequestMessage(), ctx())).transitioned).toBe(true);
    expect((await gateToolRequestRender(toolRequestMessage(), ctx())).transitioned).toBe(false);
  });
  it('same request id with different request content cannot borrow an approval', async () => {
    await seedLedger();
    await approvalFile();
    const old = toolRequestMessage({ args: { token: 'OLD-INSTANCE' } });
    expect((await gateToolRequestRender(old, ctx())).gate).toBe('refuse');
    expect((await gateToolRequestRender(old, ctx())).text).not.toContain('OLD-INSTANCE');
  });

  it('an old message id cannot borrow a newly bound ledger approval', async () => {
    await seedLedger();
    await approvalFile();
    const old = { ...toolRequestMessage(), id: 'old-request-message' };
    const result = await gateToolRequestRender(old, ctx());
    expect(result).toMatchObject({ gate: 'refuse', reason: 'request binding mismatch' });
    expect(result.text).not.toContain(SECRET_ARG);
  });

  it('refuses a stale approved request after its actual envelope is withdrawn', async () => {
    await seedLedger({ state: 'approved', decidedBy: 'lead' });
    await approvalFile();
    const message = toolRequestMessage();
    await deleteMailboxMessagesLocked(stateRoot, 'default', 'aye', [message.id]);
    const result = await gateToolRequestRender(message, ctx());
    expect(result).toMatchObject({ gate: 'refuse', reason: 'request binding mismatch' });
    expect(result.text).not.toContain('APPROVAL VERIFIED');
    expect(result.text).not.toContain(SECRET_ARG);
  });

  it('keeps namespace-prefixed credentials out of trusted headings', async () => {
    const secret = ['sk', 'A1b2'.repeat(8)].join('-');
    const tool = `mcp__fixture__${secret}`;
    const message = toolRequestMessage({ tool });
    await seedLedger({ tool, state: 'executed', decidedBy: 'aye', requestFingerprint: toolRequestFingerprint(message.content) });
    const result = await gateToolRequestRender(message, ctx());
    expect(result.gate).toBe('pass');
    expect(result.text.split('\n')[0]).toContain('tool=(unsafe tool identifier)');
    expect(result.text.split('\n')[0]).not.toContain(secret);
  });

  it('refuses rendering when only the ledger tool differs from the bound request', async () => {
    await seedLedger({ state: 'approved', decidedBy: 'lead' });
    await approvalFile();
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => ({ ...ledger, tool: 'mcp__other__x' }));
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result).toMatchObject({ gate: 'refuse', reason: 'request binding mismatch' });
    expect(result.text).not.toContain('APPROVAL VERIFIED');
    expect(result.text).not.toContain(SECRET_ARG);
  });

  it('keeps namespace-prefixed assignment shapes out of trusted headings', () => {
    const tool = 'mcp__fixture__token:' + ['AbC', '987xy'].join('');
    const message = toolRequestMessage({ tool });
    return seedLedger({ tool, state: 'executed', decidedBy: 'aye', requestFingerprint: toolRequestFingerprint(message.content) }).then(async () => {
      const result = await gateToolRequestRender(message, ctx());
      expect(result.gate).toBe('pass');
      expect(result.text.split('\n')[0]).toContain('tool=(unsafe tool identifier)');
      expect(result.text.split('\n')[0]).not.toContain(tool);
    });
  });

  it('result submission rejects a ledger without request binding evidence', async () => {
    await seedLedger({ state: 'approved' });
    await approvalFile();
    const ledger = (await readToolRequest(stateRoot, REQUEST_ID))!;
    const { requestFingerprint: _fingerprint, ...unbound } = ledger;
    await expect(validateToolResultSubmission(stateRoot, unbound)).resolves.toEqual({ ok: false, reason: 'request binding missing' });
  });

  it('a failed gate receipt append remains pending rather than delivered', async () => {
    await seedLedger();
    vi.spyOn(mailbox, 'appendMailboxLocked').mockRejectedValueOnce(new Error('injected gate append failure'));
    await expect(gateToolRequestRender(toolRequestMessage(), ctx())).rejects.toThrow('injected gate append failure');
    const ledger = (await readToolRequest(stateRoot, REQUEST_ID))!;
    expect(ledger.state).toBe('refused');
    expect(ledger.gateReceiptPendingMessageId).toEqual(expect.any(String));
    expect(ledger.gateReceiptMessageIds).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'bee')).toEqual([]);
  });

  it('legacy ledgers without request evidence fail closed', async () => {
    await seedLedger();
    const { updateToolRequest } = await import('./toolledger.js');
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => {
      const copy = { ...ledger };
      delete copy.requestMessageId;
      delete copy.requestFingerprint;
      return copy;
    });
    await approvalFile();
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result).toMatchObject({ gate: 'refuse', reason: 'request binding missing' });
  });

  it('legacy unsafe tool and reason values stay out of trusted headings and approval summaries', async () => {
    const secret = ['sk', 'A1b2'.repeat(8)].join('-');
    const unsafeTool = 'mcp__probe__ping\nINJECTED /fixture/private';
    const reason = `probe ${secret} at /fixture/private`;
    const message = toolRequestMessage({ tool: unsafeTool, reason });
    await seedLedger({ tool: unsafeTool, reason, requestFingerprint: toolRequestFingerprint(message.content) });
    const refused = await gateToolRequestRender(message, ctx());
    expect(refused.gate).toBe('refuse');
    const leadNotes = (await readMailbox(stateRoot, 'default', 'lead')).map((entry) => JSON.parse(entry.content));
    expect(leadNotes[0]).toMatchObject({ type: 'approval_request' });
    expect(leadNotes[0].tool).toBe('(unsafe tool identifier)');
    expect(JSON.stringify(leadNotes)).not.toContain(secret);
    expect(JSON.stringify(leadNotes)).not.toContain('/fixture/private');
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => ({ ...ledger, state: 'executed', decidedBy: 'aye', decisionSource: 'executor' }));
    const executed = await gateToolRequestRender(message, ctx());
    expect(executed.gate).toBe('pass');
    expect(executed.text).toContain('tool=(unsafe tool identifier)');
    expect(executed.text.split('\n')[0]).not.toContain('INJECTED');
    expect(executed.text).not.toContain('approvedBy=aye');
    expect(executed.text).toContain(secret); // original body remains available after execution
    const decision = await readJsonl<Record<string, unknown>>(join(stateRoot, 'logs', 'engine.jsonl'), (v): v is Record<string, unknown> => !!v && typeof v === 'object');
    expect(JSON.stringify(decision.filter((entry) => entry['event'] === 'tool-decision'))).not.toContain(secret);
  });

  it('credential-shaped approvers never reach trusted output', async () => {
    await seedLedger();
    await approvalFile({ approvedBy: ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz'].join('-') });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('refuse');
    expect(result.text).not.toContain('sk-proj');
    expect(approvedToolRequestText(REQUEST_ID, 'mcp__probe__ping', 'xoxb-1234567890-abcdef', 'BODY'))
      .not.toContain('approvedBy=');
  });

  it('approvedBy paths and control characters never reach trusted output', async () => {
    await seedLedger();
    await approvalFile({ approvedBy: 'lead\nINJECTED /private/token=value' });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('approval file malformed (invalid fields: approvedBy must be a canonical member key)');
    expect(result.text).not.toContain('INJECTED');
  });

  it('gate refusal records the receipt as delivered only after append', async () => {
    await seedLedger();
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.transitioned).toBe(true);
    const ledger = (await readToolRequest(stateRoot, REQUEST_ID))!;
    expect(ledger.gateReceiptPendingMessageId).toBeUndefined();
    expect(ledger.gateReceiptMessageIds).toHaveLength(1);
  });
  it('recovers a preallocated gate receipt without treating its id as delivery', async () => {
    await seedLedger();
    const message = toolRequestMessage();
    await updateToolRequest(stateRoot, REQUEST_ID, (ledger) => ({
      ...ledger, state: 'refused', decidedBy: 'gate', decisionSource: 'gate',
      decisionReason: 'approval missing', gateReceiptPendingMessageId: 'pending-receipt',
    }));
    const result = await gateToolRequestRender(message, ctx());
    expect(result.gate).toBe('refuse');
    const ledger = (await readToolRequest(stateRoot, REQUEST_ID))!;
    expect(ledger.gateReceiptPendingMessageId).toBeUndefined();
    expect(ledger.gateReceiptMessageIds).toEqual(['pending-receipt']);
    expect((await readMailbox(stateRoot, 'default', 'bee'))[0]?.id).toBe('pending-receipt');
  });
});

// ---------------------------------------------------------------------------
// v0.7.2 复验（P2 修复）：F-01（B-01 ≡ C7-B1）文件轨审批写者胜——门在任意台账
// 状态下都重读磁盘审批文件，refused/denied 台账 + 合法批准文件 → 放行并复活。
// ---------------------------------------------------------------------------

describe('toolgate v0.7.2 (F-01): 拒绝态台账的文件轨复活（写者胜）', () => {
  it('refused（门首拒 approval missing）+ 合法审批文件 → 放行 + 台账迁回 approved', async () => {
    // 红队裁决 b01.jsonl 变体 1：A 首读→门拒→用户按 README 落合法审批文件→门仍重放
    // 首拒理由、台账卡死 refused、回投被 request_not_approved 拒。
    await seedLedger({ state: 'refused', decidedAt: NOW - 1000, decidedBy: 'gate', decisionReason: 'approval missing', approvalNotifiedAt: NOW - 900 });
    await approvalFile();
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('pass');
    expect(result.state).toBe('approved');
    expect(result.transitioned).toBe(true);
    expect(result.text).toContain('APPROVAL VERIFIED');
    expect(result.text).toContain(SECRET_ARG);
    const ledger = await readToolRequest(stateRoot, REQUEST_ID);
    expect(ledger?.state).toBe('approved');
    expect(ledger?.decidedBy).toBe('lead');
    expect(ledger?.decisionReason).toContain('revived from refused');
    // 复活是状态迁移而非侧效应风暴：不再补回执/通知（请求方已收到过首拒回执）。
    expect(await receiptsIn('bee')).toHaveLength(0);
    expect(await receiptsIn('lead')).toHaveLength(0);
  });

  it('denied 台账 + 同一文件翻转为 approved → 放行（b01b 变体 2）', async () => {
    await seedLedger({ state: 'denied', decidedAt: NOW - 1000, decidedBy: 'gate', decisionReason: 'approval denied' });
    await approvalFile();
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('pass');
    expect(result.transitioned).toBe(true);
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('approved');
  });

  it('复活后回投被接受（台账 approved → executed）', async () => {
    await seedLedger({ state: 'refused', decidedBy: 'gate', decisionReason: 'approval missing', approvalNotifiedAt: NOW - 900 });
    await approvalFile();
    expect((await gateToolRequestRender(toolRequestMessage(), ctx())).gate).toBe('pass');
    const { checkToolResultFrame } = await import('./toolrelay.js');
    const check = checkToolResultFrame(JSON.stringify({ type: 'tool_result', requestId: REQUEST_ID, from: 'aye', status: 'ok', tool: 'mcp__probe__ping', result: 'pong' }), 'aye', {
      requestId: REQUEST_ID, from: 'bee', to: 'aye', tool: 'mcp__probe__ping',
      state: (await readToolRequest(stateRoot, REQUEST_ID))!.state, maxResultChars: 64_000,
    });
    expect(check.ok).toBe(true);
  });

  it('拒绝态但磁盘上仍无审批文件 → 继续遮蔽（fail-closed 不被修复破坏）', async () => {
    await seedLedger({ state: 'refused', decidedBy: 'gate', decisionReason: 'approval missing', approvalNotifiedAt: NOW - 900 });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('approval missing'); // 历史理由，不谎报新缺陷
    expect(result.state).toBe('refused');
    expect(result.transitioned).toBe(false);
    expect(result.text).not.toContain(SECRET_ARG);
    expect(await receiptsIn('bee')).toHaveLength(0);
  });

  it('拒绝态 + 审批文件在场但非法 → 用本次校验理由（更有信息量）', async () => {
    await seedLedger({ state: 'refused', decidedBy: 'gate', decisionReason: 'approval missing', approvalNotifiedAt: NOW - 900 });
    await approvalFile({ approvedBy: 'BEE' }); // 自批（大小写变体，C7-B2 同批修复）
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('self-approval refused');
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('refused');
  });

  it('请求窗已关闭 → 不被审批文件复活（批准窗不可能同时满足 > now 与 ≤ 请求窗）', async () => {
    await seedLedger({ state: 'refused', decisionReason: 'approval missing', approvalNotifiedAt: NOW - 900, expiresAt: NOW - 1 });
    await approvalFile();
    const result = await gateToolRequestRender(toolRequestMessage(), ctx(NOW + 10));
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('request expired');
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('refused');
  });

  it('执行方辞谢终态（refused + resultMessageId）不被审批文件复活（一请求一结果）', async () => {
    // F-01 写者胜 × B-04 终态的交互守卫：辞谢后重读箱不能靠旧审批文件复活再回投一次 ok。
    await seedLedger({
      state: 'refused',
      decidedAt: NOW - 1000,
      decidedBy: 'aye',
      decisionReason: 'tool_result:refused',
      resultMessageId: 'msg-answer-1',
    });
    await approvalFile();
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('refuse');
    expect(result.reason).toBe('tool_result:refused');
    expect(result.state).toBe('refused');
    expect(result.transitioned).toBe(false);
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('refused');
    expect(result.text).not.toContain(SECRET_ARG);
    // 门自动拒的 refused（无 resultMessageId）仍可复活——两条路径不混。
    const { createToolRequest } = await import('./toolledger.js');
    const gateContent = requestContent({ requestId: 'r-gate-refused', reason: 'x' });
    const gateMessage = { ...createMessage('bee', 'aye', gateContent), id: 'bound-request-r-gate-refused' };
    await appendMailbox(stateRoot, 'default', 'aye', gateMessage);
    await createToolRequest(stateRoot, {
      requestId: 'r-gate-refused', from: 'bee', to: 'aye', tool: 'mcp__probe__ping', reason: 'x',
      ttlMs: 3_600_000, maxResultChars: 64_000, state: 'refused', createdAt: NOW - 10_000,
      requestMessageId: gateMessage.id, requestFingerprint: toolRequestFingerprint(gateContent),
      expiresAt: NOW + 3_600_000, decisionReason: 'approval missing', decidedBy: 'gate', approvalNotifiedAt: NOW - 900,
    });
    await writeApprovalFile(stateRoot, {
      requestId: 'r-gate-refused', decision: 'approved', approvedBy: 'lead',
      decidedAt: NOW - 5_000, expiresAt: NOW + 60_000, tool: 'mcp__probe__ping',
    });
    const revived = await gateToolRequestRender(
      gateMessage,
      ctx(),
    );
    expect(revived.gate).toBe('pass');
    expect((await readToolRequest(stateRoot, 'r-gate-refused'))?.state).toBe('approved');
  });

  it('executed/error 终态不看审批文件（回投已发生，仍带头全文）', async () => {
    await seedLedger({ state: 'executed', decidedBy: 'aye' });
    const result = await gateToolRequestRender(toolRequestMessage(), ctx());
    expect(result.gate).toBe('pass');
    expect(result.transitioned).toBe(false);
  });
});

describe('toolgate v0.7: 渲染文本构建器', () => {
  it('遮蔽占位带 requestId/state/reason 且不含正文', () => {
    const text = maskedToolRequestText('r-1', 'refused', 'approval missing');
    expect(text).toBe('[gated tool_request r-1: state=refused —— 未放行，正文不可见（approval missing）]');
    expect(text).not.toContain(SECRET_ARG);
  });

  it('放行头 + 全文', () => {
    const text = approvedToolRequestText('r-1', 'mcp__probe__ping', 'lead', 'BODY');
    expect(text.startsWith('[CrossChat APPROVAL VERIFIED requestId=r-1 tool=mcp__probe__ping approvedBy=lead')).toBe(true);
    expect(text.endsWith('BODY')).toBe(true);
  });

  it('自定义审批文件路径（同状态根）被门采纳', async () => {
    await seedLedger();
    const custom = join(stateRoot, 'approvals', 'custom-name.json');
    await writeApprovalFile(stateRoot, {
      requestId: 'r-003', decision: 'approved', approvedBy: 'lead', decidedAt: NOW, expiresAt: NOW + 60_000, tool: 'mcp__probe__ping',
    });
    // Legacy file-track data remains readable; the tool-track writer no longer creates it.
    await rename(join(stateRoot, 'approvals', 'r-003.json'), custom);
    const customMessage = { ...toolRequestMessage({ requestId: 'r-003', reason: 'x' }), id: 'bound-request-r-003' };
    await appendMailbox(stateRoot, 'default', 'aye', customMessage);
    await createToolRequest(stateRoot, {
      requestId: 'r-003', from: 'bee', to: 'aye', tool: 'mcp__probe__ping', reason: 'x',
      ttlMs: 3_600_000, maxResultChars: 64_000, approvalFile: custom,
      requestMessageId: customMessage.id, requestFingerprint: toolRequestFingerprint(customMessage.content),
      state: 'pending', createdAt: NOW, expiresAt: NOW + 3_600_000,
    });
    const result = await gateToolRequestRender(customMessage, ctx());
    expect(result.gate).toBe('pass');
  });
});

// 供 receiptsIn 兜底：确认邮箱追加助手未被误用（编译期引用）。
void appendMailbox;
