/**
 * v0.10.6（中断后恢复空闲）L3：真实钩子入口的三条接线（契约 B1/B3/B4）。
 *
 * - B1 L3：Stop 正常结束经真实 `runStopHook` 写 `idleReason:"stop"`，不写中断来源与
 *   中断 turnId（与中断恢复区分）。
 * - B3 L3：中断标记已落盘后，真实 UserPromptSubmit 入口（模块自启 main）盖写新
 *   `lastTurnTs` 并保持 running——旧标记被 A2 门槛忽略，轮询不误翻新回合。
 * - B4 L3：检测把会话恢复 idle 之后，下一次 UserPromptSubmit 的未读摘要照常输出，
 *   `readAt` 不被检测写坏（摘要/消费语义不变）。
 *
 * 隔离纪律：状态根/peer 根全部 TEMP 夹具；`XC_MESSAGING_DIR` 指向测试临时目录
 * （不读写真实 `~/.zcode`）；宿主库是测试自建 SQLite 夹具；真实时钟（时序断言用
 * 「标记早于钩子时刻 5 秒」的事实差，不依赖毫秒级窗口）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as shared from './shared.js';
import { readSession, writeSession } from '../core/registry.js';
import { engineLogFile } from '../core/paths.js';
import { createNodeSqliteConnector } from '../core/interrupt.js';

const NOW = 1_700_000_000_000;
const dirs: string[] = [];
let savedMessagingDir: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  savedMessagingDir = process.env.XC_MESSAGING_DIR;
});

afterEach(() => {
  vi.useRealTimers();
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

function readEngineEvents(root: string): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** TEMP 宿主库夹具（与宿主同表结构），落一条用户中断取消标记。 */
function seedHostMarker(dbPath: string, sessionId: string, turnId: string, completedAt: number): void {
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE IF NOT EXISTS session (session_id text primary key, last_outcome text, time_updated integer);'
    + 'CREATE TABLE IF NOT EXISTS turn_usage (session_id text, turn_id text, status text, started_at integer,'
    + ' completed_at integer, cancelled_by_user integer, error_type text, error_code text,'
    + ' primary key(session_id, turn_id));',
  );
  db.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?)')
    .run(sessionId, turnId, 'cancelled', completedAt - 5_000, completedAt, 1, 'turn_cancelled', 'TURN_CANCELLED');
  db.prepare('INSERT OR REPLACE INTO session VALUES (?,?,?)').run(sessionId, 'interrupted', completedAt);
  db.close();
}

/** 运行真实 UserPromptSubmit 入口（模块 import 自启 main()）并捕获 stdout 一行。 */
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
    await vi.waitFor(() => { expect(writes).toHaveLength(1); });
    return writes;
  } finally {
    spy.mockRestore();
  }
}

describe('v0.10.6 L3：真实钩子入口（Stop/UserPromptSubmit）', () => {
  it('interrupt-idle-stop-hook-writes-stop-reason：Stop 正常结束写 idleReason=stop、审计不带中断字段', async () => {
    const root = makeRoot('xc-l3-stop-');
    const sid = 'sess-stop-1';
    const now = NOW;
    await writeSession(root, {
      sessionId: sid, cwd: root, startedAt: now - 60_000, lastSeen: now,
      liveness: 'running', livenessTs: now, lastEventTs: now, lastTurnTs: now - 10_000,
    });
    // 先以「无 sessionId」的上下文导入（stop.ts 模块体自启一次），再换成真实 sid 调入口。
    const ctx = { workspace: root, stateRoot: root, sessionId: undefined as string | undefined, event: 'Stop' as const };
    vi.spyOn(shared, 'readStdinPayload').mockImplementation(() => ({
      raw: { session_id: ctx.sessionId },
      str: () => ctx.sessionId,
    }));
    const ctxSpy = vi.spyOn(shared, 'resolveHookContext').mockReturnValue(ctx);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { runStopHook } = await import('./stop.js');
    ctx.sessionId = sid;
    await runStopHook();
    const record = await readSession(root, sid);
    expect(record?.liveness).toBe('idle');
    expect(record?.idleReason).toBe('stop');            // B1：正常结束的原因字段
    expect(record?.handledInterruptTurnId).toBeUndefined(); // Stop 不写中断台账
    const idles = readEngineEvents(root).filter((event) => event['event'] === 'session-idle');
    expect(idles).toHaveLength(1);
    expect(idles[0]).not.toHaveProperty('source');      // 审计与中断恢复区分
    expect(idles[0]).not.toHaveProperty('turnId');
    ctxSpy.mockRestore();
  });

  it('interrupt-then-immediate-prompt-keeps-running：标记落盘后真实 UserPromptSubmit 盖写 lastTurnTs → 旧标记被忽略、新回合不被翻', async () => {
    const root = makeRoot('xc-l3-prompt-');
    const peerRoot = makeRoot('xc-l3-prompt-peers-');
    const hostDb = join(makeRoot('xc-l3-prompt-db-'), 'db.sqlite');
    const sid = 'sess-prompt-1';
    const now = NOW;
    await writeSession(root, {
      sessionId: sid, cwd: root, startedAt: now - 120_000, lastSeen: now - 60_000,
      liveness: 'running', livenessTs: now - 60_000, lastEventTs: now - 60_000, lastTurnTs: now - 60_000,
    });
    // 用户在 5 秒前手动中断（取消标记已持久化）。
    seedHostMarker(hostDb, sid, 'turn-int', now - 5_000);
    // 中断后马上又输入：真实 UserPromptSubmit 入口盖写 lastTurnTs 并保持 running。
    const writes = await runPromptSubmit(root, root, sid, peerRoot);
    expect(writes).toHaveLength(1);
    expect(() => JSON.parse(writes[0]!)).not.toThrow();
    const record = await readSession(root, sid);
    expect(record?.liveness).toBe('running');
    expect(record?.lastTurnTs).toBeGreaterThan(now - 5_000); // 新回合开始时刻晚于标记
    // 轮询照常跑（真实定时器、注入短间隔）：旧标记被 A2 门槛忽略，若干拍后仍 running。
    const { startInterruptRecovery } = await import('../engine/interrupt-recovery.js');
    const handle = await startInterruptRecovery(
      { stateRoot: root, workspace: root, env: {} },
      { connector: createNodeSqliteConnector({ DatabaseSync }, hostDb), sessionId: sid, resume: vi.fn(async () => {}), intervalMs: 60 },
    );
    await vi.advanceTimersByTimeAsync(500); // ≥8 拍（假时钟）
    handle?.stop();
    const after = await readSession(root, sid);
    expect(after?.liveness).toBe('running'); // B3：不得把正在跑的新回合误判为空闲
    expect(readEngineEvents(root).filter((event) => event['event'] === 'session-idle')).toHaveLength(0);
  });

  it('interrupt-idle-prompt-summary-unchanged：恢复 idle 后下一次 UserPromptSubmit 摘要照常、readAt 不被写坏', async () => {
    const root = makeRoot('xc-l3-summary-');
    const peerRoot = makeRoot('xc-l3-summary-peers-');
    const hostDb = join(makeRoot('xc-l3-summary-db-'), 'db.sqlite');
    const sid = 'sess-summary-1';
    const now = NOW;
    // 队内绑定 + 中断期间积压的未读 urgent 消息（须处理）。
    const { newTeamState, writeTeam } = await import('../core/teamstate.js');
    const { appendMailbox, createMessage, readMailbox } = await import('../core/mailbox.js');
    const { writeNames } = await import('../core/registry.js');
    const team = newTeamState({
      teamId: 'default', founderKey: 'lead', now: now - 60_000,
      founder: { key: 'lead', sessionId: 'sess-lead', role: 'worker', joinedAt: now - 60_000, lastSeen: now - 60_000 },
    });
    team.members.push({ key: 'b', sessionId: sid, role: 'worker', joinedAt: now - 60_000, lastSeen: now - 60_000 });
    await writeTeam(root, team);
    await writeNames(root, { b: { sessionId: sid, role: 'worker', registeredAt: now - 60_000 } });
    const message = createMessage('lead', 'b', '中断期间积压的紧急消息', { urgent: true });
    await appendMailbox(root, 'default', 'b', message);
    await writeSession(root, {
      sessionId: sid, cwd: root, startedAt: now - 120_000, lastSeen: now - 60_000,
      liveness: 'running', livenessTs: now - 60_000, lastEventTs: now - 60_000, lastTurnTs: now - 60_000,
    });
    seedHostMarker(hostDb, sid, 'turn-int', now - 5_000);
    // 检测：把被中断的会话恢复 idle（注入 resume 观察哨——摘要语义不依赖补醒）。
    const { startInterruptRecovery } = await import('../engine/interrupt-recovery.js');
    const resume = vi.fn(async () => {});
    const handle = await startInterruptRecovery(
      { stateRoot: root, workspace: root, env: { XC_MESSAGING_DIR: peerRoot } },
      { connector: createNodeSqliteConnector({ DatabaseSync }, hostDb), sessionId: sid, resume, intervalMs: 50 },
    );
    await vi.advanceTimersByTimeAsync(50);
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledTimes(1); });
    handle?.stop();
    expect(await (async () => (await readSession(root, sid))?.liveness)()).toBe('idle');
    // 下一次 UserPromptSubmit：未读摘要照常输出（既有渲染面不变）。
    const writes = await runPromptSubmit(root, root, sid, peerRoot);
    expect(writes).toHaveLength(1);
    const parsed = JSON.parse(writes[0]!) as { additionalContext: string };
    expect(parsed.additionalContext).toContain('未读');
    expect(parsed.additionalContext).toContain('紧急消息');
    // readAt 不被检测/摘要路径写坏（消息仍未读；consumedAt 是钩子既有注入记账语义）。
    const stored = (await readMailbox(root, 'default', 'b')).find((entry) => entry.id === message.id);
    expect(stored?.readAt).toBeUndefined();
    // 新回合照常 running（摘要钩子本身刷新活性）。
    expect((await readSession(root, sid))?.liveness).toBe('running');
  });
});
