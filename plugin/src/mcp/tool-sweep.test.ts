/**
 * v0.7 C6/C7（M3）单测：sweepToolRequestsOnce——转办台账节拍（DESIGN-V0.7 §2.5/§2.6/§3.3）。
 *
 * 覆盖面：
 * - 过期：pending/approved 超期 → 台账 expired + 回投请求方 tool_result{refused,
 *   "request expired"} + 审计 tool-expired；
 * - lead 收过 approval_request 通知（approvalNotifiedAt 在场）→ 补 approval_result
 *   {decision:"expired"} 收尾；
 * - 未到期/终态不动；
 * - 清理：终态超 7 天删台账 + 审批文件；窗口内不动（审计 tool-artifacts-cleaned）；
 * - 永不抛出：坏状态根 → 零计数（与 sweepStaleTasksOnce 同纪律）。
 */
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sweepToolRequestsOnce } from './task-edges.js';
import { createToolRequest, readToolRequest, TOOL_APPROVAL_KEEP_MS, type ToolRequestLedger } from '../core/toolledger.js';
import { writeApprovalFile } from '../core/toolapproval.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { readMailbox } from '../core/mailbox.js';
import { approvalsDir, approvalsFile, engineLogFile, toolRequestFile, toolRequestsDir } from '../core/paths.js';
import { readJsonl } from '../core/jsonl.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile), readdir: vi.fn(actual.readdir) };
});

const actualReadFile = vi.mocked(fs.readFile).getMockImplementation()!;
const actualReaddir = vi.mocked(fs.readdir).getMockImplementation()!;

let stateRoot: string;

const NOW = 5_000_000;

beforeEach(async () => {
  stateRoot = join(mkdtempSync(join(tmpdir(), 'xc-tool-sweep-')), '.crosschat');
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
  vi.mocked(fs.readFile).mockReset().mockImplementation(actualReadFile);
  vi.mocked(fs.readdir).mockReset().mockImplementation(actualReaddir);
  rmSync(join(stateRoot, '..'), { recursive: true, force: true });
});

function ledger(overrides: Partial<ToolRequestLedger>): ToolRequestLedger {
  return {
    requestId: 'r',
    from: 'bee',
    to: 'aye',
    tool: 'mcp__probe__ping',
    reason: 'why',
    ttlMs: 3_600_000,
    maxResultChars: 64_000,
    state: 'pending',
    createdAt: NOW,
    expiresAt: NOW + 3_600_000,
    ...overrides,
  };
}

const deps = () => ({ stateRoot, workspace: stateRoot, env: {} });

async function events(): Promise<Array<Record<string, unknown>>> {
  return readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (v): v is Record<string, unknown> => typeof v === 'object' && v !== null);
}

describe('sweepToolRequestsOnce v0.7: 过期', () => {
  it('pending 超期 → expired + 回投请求方 + 审计', async () => {
    await createToolRequest(stateRoot, ledger({ requestId: 'r-old', expiresAt: NOW - 1 }));
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(out.expired).toBe(1);
    expect((await readToolRequest(stateRoot, 'r-old'))?.state).toBe('expired');
    const beeMail = await readMailbox(stateRoot, 'default', 'bee');
    expect(beeMail).toHaveLength(1);
    expect(JSON.parse(beeMail[0]!.content)).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'request expired', from: 'aye' });
    const log = await events();
    expect(log.some((e) => e['event'] === 'tool-expired' && e['requestId'] === 'r-old')).toBe(true);
  });

  it('lead 收过待批通知 → approval_result{expired} 收尾', async () => {
    await createToolRequest(stateRoot, ledger({ requestId: 'r-notified', expiresAt: NOW - 1, approvalNotifiedAt: NOW - 5000 }));
    await sweepToolRequestsOnce(deps(), NOW);
    const leadMail = await readMailbox(stateRoot, 'default', 'lead');
    expect(leadMail).toHaveLength(1);
    expect(JSON.parse(leadMail[0]!.content)).toMatchObject({ type: 'approval_result', decision: 'expired' });
    const log = await events();
    expect(log.some((e) => e['event'] === 'tool-approval-request' && e['closedAs'] === 'expired')).toBe(true);
  });

  it('未通知过 lead 的不发收尾帧', async () => {
    await createToolRequest(stateRoot, ledger({ requestId: 'r-quiet', expiresAt: NOW - 1 }));
    await sweepToolRequestsOnce(deps(), NOW);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(0);
  });

  it('approved 超期同样过期（执行窗随请求窗关闭）；未到期不动；终态不动', async () => {
    await createToolRequest(stateRoot, ledger({ requestId: 'r-appr', state: 'approved', expiresAt: NOW - 1 }));
    await createToolRequest(stateRoot, ledger({ requestId: 'r-live' }));
    await createToolRequest(stateRoot, ledger({ requestId: 'r-done', state: 'executed', expiresAt: NOW - 1 }));
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(out.expired).toBe(1);
    expect((await readToolRequest(stateRoot, 'r-appr'))?.state).toBe('expired');
    expect((await readToolRequest(stateRoot, 'r-live'))?.state).toBe('pending');
    expect((await readToolRequest(stateRoot, 'r-done'))?.state).toBe('executed');
  });
});

describe('sweepToolRequestsOnce v0.7: 终态清理', () => {
  it('does not delete approvals when a damaged path prevents proving ownership', async () => {
    await createToolRequest(stateRoot, ledger({
      requestId: 'r-damaged', state: 'executed', decidedAt: NOW - TOOL_APPROVAL_KEEP_MS - 1,
      approvalFile: 123 as unknown as string,
    }));
    mkdirSync(approvalsDir(stateRoot), { recursive: true });
    writeFileSync(approvalsFile(stateRoot, 'r-damaged'), '{}');
    writeFileSync(approvalsFile(stateRoot, 'orphan'), '{}');

    expect(await sweepToolRequestsOnce(deps(), NOW)).toMatchObject({ cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(toolRequestFile(stateRoot, 'r-damaged'))).toBe(true);
    expect(existsSync(approvalsFile(stateRoot, 'r-damaged'))).toBe(true);
    expect(existsSync(approvalsFile(stateRoot, 'orphan'))).toBe(true);
  });
  it('终态超 7 天删台账+审批文件并审计；窗口内不动', async () => {
    const old = NOW - TOOL_APPROVAL_KEEP_MS - 1;
    await createToolRequest(stateRoot, ledger({ requestId: 'r-old', state: 'executed', decidedAt: old }));
    await writeApprovalFile(stateRoot, {
      requestId: 'r-old', decision: 'approved', approvedBy: 'lead', decidedAt: old, expiresAt: old + 1, tool: 'mcp__probe__ping',
    });
    await createToolRequest(stateRoot, ledger({ requestId: 'r-fresh', state: 'refused', decidedAt: NOW - 1000 }));
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(out.cleanedLedgers).toBe(1);
    expect(out.cleanedApprovals).toBe(1);
    expect(existsSync(toolRequestFile(stateRoot, 'r-old'))).toBe(false);
    expect(existsSync(approvalsFile(stateRoot, 'r-old'))).toBe(false);
    expect(existsSync(toolRequestFile(stateRoot, 'r-fresh'))).toBe(true);
    const log = await events();
    expect(log.some((e) => e['event'] === 'tool-artifacts-cleaned')).toBe(true);
  });

  it('executed 台账 decidedAt 损坏 → 台账与审批文件均保留', async () => {
    await createToolRequest(stateRoot, ledger({
      requestId: 'r-broken-time', state: 'executed', decidedAt: NOW, expiresAt: NOW + 3_600_000,
    }));
    await writeApprovalFile(stateRoot, {
      requestId: 'r-broken-time', decision: 'approved', approvedBy: 'lead', decidedAt: NOW,
      expiresAt: NOW + 3_600_000, tool: 'mcp__probe__ping',
    });
    const ledgerFile = toolRequestFile(stateRoot, 'r-broken-time');
    const approvalFile = approvalsFile(stateRoot, 'r-broken-time');
    writeFileSync(ledgerFile, JSON.stringify({ ...ledger({
      requestId: 'r-broken-time', state: 'executed', decidedAt: NOW, expiresAt: NOW + 3_600_000,
    }), decidedAt: 'broken' }), 'utf8');

    const out = await sweepToolRequestsOnce(deps(), NOW);

    expect(out).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(ledgerFile)).toBe(true);
    expect(existsSync(approvalFile)).toBe(true);
    expect((await events()).filter((event) => event['event'] === 'tool-artifacts-cleaned')).toHaveLength(0);
  });

  it('无台账目录 → 零成本（不炸）', async () => {
    expect(await sweepToolRequestsOnce(deps(), NOW)).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
  });

  it('永不抛出：状态根不可用（目录被文件占用）→ 零计数', async () => {
    const broken = join(mkdtempSync(join(tmpdir(), 'xc-tool-sweep-broken-')), '.crosschat');
    writeFileSync(broken, 'not a directory');
    const out = await sweepToolRequestsOnce({ stateRoot: broken, workspace: broken, env: {} }, NOW);
    expect(out).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    rmSync(join(broken, '..'), { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// unavailable ledgers must not turn valid approvals into orphans
// ---------------------------------------------------------------------------

describe('sweepToolRequestsOnce: 台账不可读保护', () => {
  async function approved(requestId: string): Promise<void> {
    await createToolRequest(stateRoot, ledger({ requestId, state: 'approved' }));
    await writeApprovalFile(stateRoot, {
      requestId, decision: 'approved', approvedBy: 'lead', decidedAt: NOW,
      expiresAt: NOW + 3_600_000, tool: 'mcp__probe__ping',
    });
  }

  it('已批准台账 readFile EACCES → 审批文件与 approved 台账均保留', async () => {
    await approved('r-eacces');
    const original = vi.mocked(fs.readFile).getMockImplementation()!;
    vi.mocked(fs.readFile).mockImplementation(async (file, ...args) => {
      if (String(file) === toolRequestFile(stateRoot, 'r-eacces')) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return original(file, ...args);
    });
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(out).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(approvalsFile(stateRoot, 'r-eacces'))).toBe(true);
    vi.mocked(fs.readFile).mockImplementation(original);
    expect((await readToolRequest(stateRoot, 'r-eacces'))?.state).toBe('approved');
  });

  it('损坏台账存在 → 所有审批文件均保留，不能按孤儿清理', async () => {
    await approved('r-malformed');
    writeFileSync(toolRequestFile(stateRoot, 'r-malformed'), '{truncated');
    await writeApprovalFile(stateRoot, {
      requestId: 'r-orphan', decision: 'approved', approvedBy: 'lead', decidedAt: NOW,
      expiresAt: NOW + 3_600_000, tool: 'mcp__probe__ping',
    });
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(out).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(toolRequestFile(stateRoot, 'r-malformed'))).toBe(true);
    expect(existsSync(approvalsFile(stateRoot, 'r-malformed'))).toBe(true);
    expect(existsSync(approvalsFile(stateRoot, 'r-orphan'))).toBe(true);
  });

  it('台账扫描不完整时保留任意自定义审批文件', async () => {
    mkdirSync(approvalsDir(stateRoot), { recursive: true });
    const custom = join(approvalsDir(stateRoot), 'unrelated-custom.json');
    writeFileSync(custom, '{}');
    mkdirSync(toolRequestsDir(stateRoot), { recursive: true });
    writeFileSync(toolRequestFile(stateRoot, 'r-broken'), '{truncated');

    const out = await sweepToolRequestsOnce(deps(), NOW);

    expect(out).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(custom)).toBe(true);
  });

  it('扫描完整时确定缺失台账的孤儿审批文件仍删除', async () => {
    await writeApprovalFile(stateRoot, {
      requestId: 'r-orphan', decision: 'approved', approvedBy: 'lead', decidedAt: NOW,
      expiresAt: NOW + 3_600_000, tool: 'mcp__probe__ping',
    });
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(out).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 1 });
    expect(existsSync(approvalsFile(stateRoot, 'r-orphan'))).toBe(false);
  });

  it('过期迁移完成后台账目录 readdir 失败 → 回投仍执行、审批保留、计数如实', async () => {
    await createToolRequest(stateRoot, ledger({ requestId: 'r-expired-dir-eacces', expiresAt: NOW - 1 }));
    await writeApprovalFile(stateRoot, {
      requestId: 'r-expired-dir-eacces', decision: 'approved', approvedBy: 'lead', decidedAt: NOW - 1000,
      expiresAt: NOW, tool: 'mcp__probe__ping',
    });
    const custom = join(approvalsDir(stateRoot), 'legacy-expired-custom.json');
    writeFileSync(custom, '{}');
    const original = vi.mocked(fs.readdir).getMockImplementation()!;
    let toolRequestDirectoryReads = 0;
    vi.mocked(fs.readdir).mockImplementation(async (dir, ...args) => {
      if (String(dir).replaceAll('\\', '/').endsWith('/toolrequests')) {
        toolRequestDirectoryReads += 1;
        if (toolRequestDirectoryReads >= 4) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
      }
      return original(dir, ...args);
    });
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(toolRequestDirectoryReads).toBeGreaterThanOrEqual(4);
    expect(out).toEqual({ expired: 1, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(approvalsFile(stateRoot, 'r-expired-dir-eacces'))).toBe(true);
    expect(existsSync(custom)).toBe(true);
    expect((await readToolRequest(stateRoot, 'r-expired-dir-eacces'))?.state).toBe('expired');
    const beeMail = await readMailbox(stateRoot, 'default', 'bee');
    expect(beeMail).toHaveLength(1);
    expect(JSON.parse(beeMail[0]!.content)).toMatchObject({
      type: 'tool_result', requestId: 'r-expired-dir-eacces', status: 'refused', reason: 'request expired',
    });
  });

  it('台账目录 readdir 失败 → 不删任何审批文件', async () => {
    await approved('r-dir-eacces');
    const original = vi.mocked(fs.readdir).getMockImplementation()!;
    vi.mocked(fs.readdir).mockImplementation(async (dir, ...args) => {
      if (String(dir).replaceAll('\\', '/').endsWith('/toolrequests')) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return original(dir, ...args);
    });
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(out).toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(existsSync(approvalsFile(stateRoot, 'r-dir-eacces'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// v0.7.2 复验（P3 修复）：B-02 多进程竞态幂等 + C7-B5 lead 过期回执可达
// ---------------------------------------------------------------------------

describe('sweepToolRequestsOnce v0.7.2 (B-02): 多进程同相位竞态只回投一次', () => {
  // 红队裁决 b02-b02c.jsonl：三 server 同相位起服，engine.jsonl 3 条 tool-expired
  // （跨 117ms）+ B 邮箱 3 条同内容 tool_result{refused,"request expired"}。
  // 修复 = 过期迁移进团队锁 + transitionToolRequest 只让真正落盘的那次进列表。
  it('并发两次清扫（同相位）：只有一次回投 + 一条审计', async () => {
    await createToolRequest(stateRoot, ledger({ requestId: 'r-race', expiresAt: NOW - 1 }));
    const [a, b] = await Promise.all([sweepToolRequestsOnce(deps(), NOW), sweepToolRequestsOnce(deps(), NOW)]);
    expect(a.expired + b.expired).toBe(1); // 锁内串行：第二个看到已 expired
    const beeMail = await readMailbox(stateRoot, 'default', 'bee');
    expect(beeMail).toHaveLength(1);
    expect(JSON.parse(beeMail[0]!.content)).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'request expired' });
    expect((await events()).filter((e) => e['event'] === 'tool-expired' && e['requestId'] === 'r-race')).toHaveLength(1);
    // 再跑一节拍仍然零新增（幂等）。
    expect((await sweepToolRequestsOnce(deps(), NOW)).expired).toBe(0);
    expect(await readMailbox(stateRoot, 'default', 'bee')).toHaveLength(1);
  });
});

describe('sweepToolRequestsOnce v0.7.2 (C7-B5): lead 收过通知的请求必得过期回执', () => {
  // 红队裁决 c7b5b.jsonl：req-read（A 读过→门拒→lead 已通知）等 100s 后台账仍
  // refused、无 tool-expired、lead 无任何过期回执——「被通知⇒已读⇒refused⇒永不被扫」
  // 与「被扫⇒从未被通知」两条路径互斥，§11.4 承诺的收尾不可达。
  // 修复 = 对「通知过但停在 refused/denied 且窗口已关闭」的请求补发收尾（不改台账）。
  it('门拒后无人批准（refused + approvalNotifiedAt）→ lead 得 approval_result{expired}，台账不变', async () => {
    await createToolRequest(stateRoot, ledger({
      requestId: 'r-notified-refused',
      state: 'refused',
      decidedAt: NOW - 10_000,
      decidedBy: 'gate',
      decisionReason: 'approval missing',
      approvalNotifiedAt: NOW - 9000,
      expiresAt: NOW - 1,
    }));
    const out = await sweepToolRequestsOnce(deps(), NOW);
    expect(out.expired).toBe(0); // 拒绝态不在过期迁移域（不被改写成 expired）
    const after = await readToolRequest(stateRoot, 'r-notified-refused');
    expect(after?.state).toBe('refused');
    expect(after?.approvalClosedAt).toBe(NOW);
    const leadMail = await readMailbox(stateRoot, 'default', 'lead');
    expect(leadMail).toHaveLength(1);
    expect(JSON.parse(leadMail[0]!.content)).toMatchObject({ type: 'approval_result', decision: 'expired', requestId: 'r-notified-refused' });
    const log = await events();
    expect(log.some((e) => e['event'] === 'tool-approval-request' && e['closedAs'] === 'expired' && e['requestId'] === 'r-notified-refused')).toBe(true);
  });

  it('收尾只发一次（approvalClosedAt 记档；下一节拍不重复）', async () => {
    await createToolRequest(stateRoot, ledger({
      requestId: 'r-notified-refused',
      state: 'refused',
      approvalNotifiedAt: NOW - 9000,
      expiresAt: NOW - 1,
    }));
    await sweepToolRequestsOnce(deps(), NOW);
    await sweepToolRequestsOnce(deps(), NOW + 60_000);
    await sweepToolRequestsOnce(deps(), NOW + 120_000);
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(1);
  });

  it('denied + 已通知同样收尾；未通知/窗口未关/已批准的都不收尾', async () => {
    await createToolRequest(stateRoot, ledger({ requestId: 'r-denied-notified', state: 'denied', approvalNotifiedAt: NOW - 9000, expiresAt: NOW - 1 }));
    await createToolRequest(stateRoot, ledger({ requestId: 'r-refused-quiet', state: 'refused', expiresAt: NOW - 1 }));
    await createToolRequest(stateRoot, ledger({ requestId: 'r-refused-open', state: 'refused', approvalNotifiedAt: NOW - 9000 }));
    await createToolRequest(stateRoot, ledger({ requestId: 'r-approved-notified', state: 'approved', approvalNotifiedAt: NOW - 9000, expiresAt: NOW - 1 }));
    await sweepToolRequestsOnce(deps(), NOW);
    const leadMail = await readMailbox(stateRoot, 'default', 'lead');
    const requestIds = leadMail.map((m) => JSON.parse(m.content).requestId);
    expect(requestIds.sort()).toEqual(['r-approved-notified', 'r-denied-notified']);
    // approved 走的是过期迁移路径（§3.3），refused 未通知/窗口未关的不收尾。
    expect((await readToolRequest(stateRoot, 'r-refused-quiet'))?.approvalClosedAt).toBeUndefined();
    expect((await readToolRequest(stateRoot, 'r-refused-open'))?.approvalClosedAt).toBeUndefined();
    expect((await readToolRequest(stateRoot, 'r-denied-notified'))?.state).toBe('denied');
  });
});

// 编译期引用守卫：approvalsDir 未直接用于本测试（经 approvalsFile 间接覆盖）。
void mkdirSync;
