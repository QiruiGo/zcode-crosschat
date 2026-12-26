/**
 * v0.10.4 遗留缺口 A5/L3 补齐：真实 UserPromptSubmit 处理入口（模块自启 main）的
 * stdout——同一会话两个花名（同 sid 多绑定）共用全绑定汇总，按消息 id 去重后每条
 * 只出现一行。
 *
 * 与 delivery-shared.test.ts 的差别：那边直调 collectBoundUnread/summarizeBoundUnread
 * 纯函数；本文件走真实钩子入口，断言 stdout 恰一行 JSON、additionalContext 里重复 id
 * 的消息只渲染一行、两个花名各自的独有消息都在场。
 *
 * 隔离纪律：状态根/peer 根全部 TEMP 夹具；XC_MESSAGING_DIR 指向测试临时目录（不读写
 * 真实 ~/.zcode）；真实时钟只用于等待钩子完成（轮询 stdout，不依赖毫秒窗口）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as shared from './shared.js';
import { writeNames } from '../core/registry.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { DEFAULT_TEAM_ID } from '../core/types.js';

const dirs: string[] = [];
let savedMessagingDir: string | undefined;

beforeEach(() => {
  savedMessagingDir = process.env.XC_MESSAGING_DIR;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedMessagingDir === undefined) delete process.env.XC_MESSAGING_DIR;
  else process.env.XC_MESSAGING_DIR = savedMessagingDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** 运行真实 UserPromptSubmit 入口（模块 import 自启 main()）并捕获 stdout 行。 */
async function runPromptSubmit(stateRoot: string, workspace: string, sessionId: string, peerRoot: string): Promise<string[]> {
  vi.resetModules();
  process.env.XC_MESSAGING_DIR = peerRoot;
  const sharedFresh = await import('./shared.js');
  vi.spyOn(sharedFresh, 'readStdinPayload').mockReturnValue({
    raw: { session_id: sessionId },
    str: (keySnake, keyCamel) => keySnake === 'session_id' || keyCamel === 'sessionId' ? sessionId : undefined,
  });
  vi.spyOn(sharedFresh, 'resolveHookContext').mockReturnValue({ workspace, stateRoot, sessionId, event: 'UserPromptSubmit' });
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  });
  try {
    await import('./prompt-submit.js');
    for (let i = 0; i < 100 && writes.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return writes;
  } finally {
    spy.mockRestore();
  }
}

describe('v0.10.4 L3：真实 UserPromptSubmit 入口的多绑定汇总与按 id 去重（A5）', () => {
  it('prompt-submit-entry-multibinding-summary-dedupes-by-message-id', async () => {
    const root = makeRoot('xc-l3-multi-');
    const peerRoot = makeRoot('xc-l3-multi-peers-');
    const sid = 'sess-multi-1';
    const now = Date.now();
    // 队内两个花名绑定同一 sid（lead 与 alice 都指向 sess-multi-1）。
    const team = newTeamState({
      teamId: DEFAULT_TEAM_ID, founderKey: 'lead', now: now - 60_000,
      founder: { key: 'lead', sessionId: sid, role: 'peer', joinedAt: now - 60_000, lastSeen: now - 60_000 },
    });
    team.members.push({ key: 'alice', sessionId: sid, role: 'worker', joinedAt: now - 60_000, lastSeen: now - 60_000 });
    await writeTeam(root, team);
    await writeNames(root, {
      lead: { sessionId: sid, role: 'peer', registeredAt: now - 60_000 },
      alice: { sessionId: sid, role: 'worker', registeredAt: now - 60_000 },
    });
    // 同一条消息（同 id）落进两个花名的邮箱 + 每个花名各一条独有消息。
    const duplicate = createMessage('bob', 'lead', '同 id 跨箱只出现一次', { urgent: true });
    await appendMailbox(root, DEFAULT_TEAM_ID, 'lead', duplicate);
    await appendMailbox(root, DEFAULT_TEAM_ID, 'alice', duplicate);
    const leadOnly = createMessage('carol', 'lead', 'lead 独有未读');
    await appendMailbox(root, DEFAULT_TEAM_ID, 'lead', leadOnly);
    const aliceOnly = createMessage('dave', 'alice', 'alice 独有未读');
    await appendMailbox(root, DEFAULT_TEAM_ID, 'alice', aliceOnly);
    const before = {
      lead: await readMailbox(root, DEFAULT_TEAM_ID, 'lead'),
      alice: await readMailbox(root, DEFAULT_TEAM_ID, 'alice'),
    };

    const writes = await runPromptSubmit(root, root, sid, peerRoot);
    expect(writes).toHaveLength(1);
    const parsed = JSON.parse(writes[0]!) as { additionalContext: string };
    expect(Object.keys(parsed)).toEqual(['additionalContext']);
    const text = parsed.additionalContext;
    // 按消息 id 去重：4 条物理消息汇总成 3 条未读；同 id 的消息只渲染一行消息行
    // （「▸ 线索 …（1 条）」组头引用的是线索标题，不是第二条消息行）。
    expect(text).toContain('未读 3 条');
    const duplicateRows = text.split('\n').filter((line) => line.includes('同 id 跨箱只出现一次') && (/^\[须处理\]/.test(line.trim()) || /^→/.test(line.trim())));
    expect(duplicateRows).toHaveLength(1);
    expect(text.split('\n').filter((line) => line.startsWith('▸ 线索 同 id 跨箱只出现一次'))).toHaveLength(1);
    expect(text).toContain('lead 独有未读');
    expect(text).toContain('alice 独有未读');
    // 汇总不消费邮箱：消息条数不变、readAt 不被写（consumedAt 是钩子既有注入记账语义）。
    const afterLead = await readMailbox(root, DEFAULT_TEAM_ID, 'lead');
    const afterAlice = await readMailbox(root, DEFAULT_TEAM_ID, 'alice');
    expect(afterLead).toHaveLength(before.lead.length);
    expect(afterAlice).toHaveLength(before.alice.length);
    for (const message of [...afterLead, ...afterAlice]) {
      expect(message.readAt).toBeUndefined();
    }
  });
});
