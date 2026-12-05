/**
 * v0.10.4 遗留缺口的 L2 补齐：经 MCP Client（McpServer + InMemoryTransport）真实调用
 * xc_relay / xc_report / xc_dispatch，补齐覆盖表 B2、B3、B4、B6 的 L2；D1、D5 的 L2
 * 在 tools-read-v0104-thread.test.ts 的 Client 用例。
 *
 * - B2/L2：Client 调 xc_relay → interactive-lead 消息过滤——普通聊天不唤醒、只落邮箱；
 *   须处理（urgent）消息照常唤醒。
 * - B3/L2：Client 调 xc_report 报 blocked——创建者收到 urgent 回执并尝试唤醒、审计
 *   urgentSource=blocked、绕过普通 urgent 额度。
 * - B4/L2：主控通知双态——成员回执 lead 通知与唤醒失败告警（notifyLeadUrgent）在
 *   主控 idle 时尝试唤醒、忙时只落邮箱（看门狗事故告警源不经 MCP 工具入口，见备注）。
 * - B6/L2：Client 调 xc_relay 观察统一忙闸——忙目标零唤醒、只落邮箱、写结构化
 *   wakeDeferred 与 wake-skipped 审计。
 *
 * 隔离纪律：attemptWake 走真实实现（分层闸/忙闸/interactive-lead 过滤都是被测对象），
 * 只把 spawn 面（engine/resume-cli.js 的 spawnResume）与 zcode 探测面
 * （engine/zcode-locate.js）mock 成记录桩——绝不拉起真实宿主进程；每请求 env 显式
 * XC_MEM_WAKE_GATE=off（容量闸读请求 env）；peer 根钉到 TEMP。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { writeSession } from '../core/registry.js';
import { engineLogFile } from '../core/paths.js';
import { logEngineEvent } from '../core/log.js';
import { identityStore } from './identity.js';
import { payloadOf, type ToolResult } from './protocol.js';
import { createToolCore } from './core.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerRelay } from './tools-relay.js';
import { registerTaskTools } from './tools-tasks.js';

const spawnCalls: Array<{ sessionId: string; prompt: string; logFile: string; failed: boolean }> = [];
vi.mock('../engine/resume-cli.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/resume-cli.js')>();
  return {
    ...actual,
    spawnResume: (opts: { sessionId: string; prompt: string; logFile: string }) => {
      const failed = opts.sessionId === 'sess-boom';
      spawnCalls.push({ sessionId: opts.sessionId, prompt: opts.prompt, logFile: opts.logFile, failed });
      if (failed) throw new Error('synthetic spawn failure for alarm source');
      return { pid: 424_242, logFile: opts.logFile };
    },
  };
});
vi.mock('../engine/zcode-locate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/zcode-locate.js')>();
  return {
    ...actual,
    explicitSpawnConfigError: () => undefined,
    resolveZcodeSpawnConfig: () => ({
      zcodeExe: 'zcode-test-exe',
      zcodeCjs: 'zcode-test.cjs',
      outcome: { found: true, source: 'exec_path', pair: { exe: 'zcode-test-exe', cjs: 'zcode-test.cjs' }, attempts: [], guidance: '' },
    }),
  };
});

let workDir: string;
let stateRoot: string;
const pairs: Array<{ client: Client; server: McpServer }> = [];

beforeEach(() => {
  spawnCalls.length = 0;
  workDir = mkdtempSync(join(tmpdir(), 'xc-l2-wake-'));
  stateRoot = join(workDir, '.crosschat');
});

afterEach(async () => {
  for (const { client, server } of pairs.splice(0)) {
    await client.close();
    await server.close();
  }
  rmSync(workDir, { recursive: true, force: true });
});

function deps(extraEnv: Record<string, string> = {}): { stateRoot: string; workspace: string; env: Record<string, string> } {
  return {
    stateRoot,
    workspace: workDir,
    env: { XC_MESSAGING_DIR: join(workDir, 'peers'), XC_MEM_WAKE_GATE: 'off', ...extraEnv },
  };
}

/** founder a=lead（交互式）+ 成员若干；registry 记录可选带活性/花名。 */
async function seedTeam(members: Array<{ key: string; sid: string; engine?: boolean; busy?: boolean }>): Promise<void> {
  const now = Date.now();
  const team = newTeamState({
    teamId: 'default', founderKey: 'a', now,
    founder: { key: 'a', sessionId: 'sess_a', role: 'peer', joinedAt: now, lastSeen: now },
  });
  for (const member of members) {
    if (member.key === 'a') continue;
    team.members.push({
      key: member.key, sessionId: member.sid, role: 'worker', joinedAt: now, lastSeen: now,
      ...(member.engine ? { identity: 'engine' as const } : {}),
    });
  }
  await writeTeam(stateRoot, team);
  for (const member of members) {
    await writeSession(stateRoot, {
      sessionId: member.sid, cwd: workDir, startedAt: now, lastSeen: now,
      ...(member.engine ? { boundName: member.key } : {}),
      ...(member.busy ? { liveness: 'running' as const, livenessTs: Date.now(), pid: member.engine ? 424_243 : undefined } : {}),
    });
  }
}

function bindStdioAs(key: string, sid: string): void {
  identityStore.bind('__stdio__', {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key, sessionId: sid,
    role: 'worker', boundAt: 1,
  });
}

/** 起一个真实 McpServer + Client（InMemoryTransport），注册 relay 与 tasks 家族。 */
async function connectClient(envExtra: Record<string, string> = {}): Promise<Client> {
  const server = new McpServer({ name: 'xc-l2-wake-test', version: '0.10.4' });
  const registry = new Map();
  const toolDeps = deps(envExtra);
  registerRelay(server, toolDeps, undefined, registry);
  registerTaskTools(server, toolDeps, createToolCore(toolDeps), registry);
  const client = new Client({ name: 'xc-l2-wake-test-client', version: '0.10.4' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  pairs.push({ client, server });
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args }) as ToolResult;
  return payloadOf(result) as Record<string, unknown>;
}

function events(): Array<Record<string, unknown>> {
  const file = engineLogFile(stateRoot);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

describe('v0.10.4 L2：Client 调 xc_relay 走 interactive-lead 消息过滤（B2）', () => {
  it('client-relay-interactive-lead-chat-deferred-must-process-wakes', async () => {
    await seedTeam([{ key: 'a', sid: 'sess_a' }, { key: 'b', sid: 'sess_b' }]);
    bindStdioAs('b', 'sess_b');
    const client = await connectClient();

    // 普通聊天：interactive-lead 默认不唤醒，只落邮箱。
    const chat = await call(client, 'xc_relay', { to: 'a', msg: '普通聊天不唤醒' });
    expect(chat['delivered']).toBe('mailbox');
    expect(spawnCalls).toHaveLength(0);
    const chatMail = (await readMailbox(stateRoot, 'default', 'a')).find((m) => m.content === '普通聊天不唤醒');
    expect(chatMail).toBeDefined();
    expect(chatMail?.readAt).toBeUndefined();
    const skip = events().find((e) => e['event'] === 'wake-skipped');
    expect(skip?.['reason']).toContain('interactive-lead-chat-only');
    expect(skip?.['to']).toBe('a');

    // 须处理消息（urgent）：过滤放行，照常发起唤醒。
    const urgent = await call(client, 'xc_relay', { to: 'a', msg: '须处理消息要唤醒', urgent: true });
    expect(urgent['delivered']).toBe('wake');
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.sessionId).toBe('sess_a');
    expect(spawnCalls[0]?.prompt).toContain('须处理消息要唤醒');
    expect(spawnCalls[0]?.prompt).toContain('URGENT');
  });
});

describe('v0.10.4 L2：Client 调 xc_report 报 blocked（B3）', () => {
  it('client-report-blocked-urgent-receipt-wake-audit-and-quota-bypass', async () => {
    await seedTeam([{ key: 'a', sid: 'sess_a' }, { key: 'b', sid: 'sess_b' }]);
    // 建单/认领走 core（conn-a/conn-b 两个身份）；被测的 xc_report 经 Client。
    const core = createToolCore(deps({ XC_URGENT_REPORT_MAX: '1' }));
    identityStore.bind('conn-a', { sessionKey: 'xc:default:a', teamId: 'default', name: 'a', agentKey: 'a', sessionId: 'sess_a', role: 'peer', boundAt: 1 });
    identityStore.bind('conn-b', { sessionKey: 'xc:default:b', teamId: 'default', name: 'b', agentKey: 'b', sessionId: 'sess_b', role: 'worker', boundAt: 1 });
    // 普通额度已耗尽（窗口内 1 次 report-urgent，上限=1）——blocked 必须绕过它。
    await logEngineEvent(stateRoot, { event: 'report-urgent', taskId: 'old', from: 'b', to: 'a', woke: true });
    const dispatched = await core.xc_dispatch({ to: 'b', title: 'blocked 票', prompt: 'p' }, 'conn-a');
    const taskId = payloadOf(dispatched)['taskId'] as string;
    const claimed = await core.xc_claim({ taskId }, 'conn-b');
    const attemptId = payloadOf(claimed)['attemptId'] as string;

    bindStdioAs('b', 'sess_b');
    const client = await connectClient({ XC_URGENT_REPORT_MAX: '1' });
    // 普通额度已耗尽（上限 1）仍不被降级：显式 urgent 的 blocked 绕过防风暴闸。
    // 注意：urgent:true 在本用例是承重参数——显式 urgent 的 blocked 才走「绕过防风暴
    // 额度」与 report-urgent 审计（实现按 urgentRequested 判定；blocked 恒给 urgent
    // 回执与唤醒这半条由 forcedUrgent 兜底，无显式 urgent 也成立，见 L1 锚点
    // blocked-always-receipts-and-wakes）。去掉该参数会使 payload 无 urgent 键且
    // report-urgent 审计不落（2026-12-05 审查轮实测），预期须随之改变，故保留。
    const result = await call(client, 'xc_report', { taskId, attemptId, status: 'blocked', error: '缺主控裁令', urgent: true });
    expect(result['isError']).toBeUndefined();
    expect(result['urgent']).toBe(true);
    expect(result['urgentDowngraded']).toBeUndefined();

    // 创建者 a 收到 urgent 回执，唤醒尝试恰一次（目标 a）。
    const box = await readMailbox(stateRoot, 'default', 'a');
    const receipt = box.find((m) => m.content.includes('task-receipt'));
    expect(receipt?.urgent).toBe(true);
    expect(receipt?.content).toContain('blocked');
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.sessionId).toBe('sess_a');
    expect(spawnCalls[0]?.prompt).toContain('blocked');

    // 审计：report 事件 urgentSource=blocked；report-urgent 带同样标记（不计普通额度）。
    const reportEvent = events().find((e) => e['event'] === 'report' && e['taskId'] === taskId);
    expect(reportEvent).toMatchObject({ urgentSource: 'blocked', status: 'blocked' });
    const urgentEvents = events().filter((e) => e['event'] === 'report-urgent' && e['taskId'] === taskId);
    expect(urgentEvents).toHaveLength(1);
    expect(urgentEvents[0]).toMatchObject({ urgentSource: 'blocked', from: 'b', to: 'a' });
  });
});

describe('v0.10.4 L2：主控通知双态——idle 尝试唤醒 / busy 只落邮箱（B4）', () => {
  it('client-lead-notice-idle-wakes-and-busy-mailboxes-only', async () => {
    await seedTeam([{ key: 'a', sid: 'sess_a' }, { key: 'b', sid: 'sess_b' }, { key: 'c', sid: 'sess_c' }]);
    const core = createToolCore(deps());
    identityStore.bind('conn-a', { sessionKey: 'xc:default:a', teamId: 'default', name: 'a', agentKey: 'a', sessionId: 'sess_a', role: 'peer', boundAt: 1 });
    identityStore.bind('conn-b', { sessionKey: 'xc:default:b', teamId: 'default', name: 'b', agentKey: 'b', sessionId: 'sess_b', role: 'worker', boundAt: 1 });
    identityStore.bind('conn-c', { sessionKey: 'xc:default:c', teamId: 'default', name: 'c', agentKey: 'c', sessionId: 'sess_c', role: 'worker', boundAt: 1 });
    const dispatched = await core.xc_dispatch({ to: 'b', title: 'lead 通知票', prompt: 'p' }, 'conn-c');
    const taskId = payloadOf(dispatched)['taskId'] as string;
    const claimed = await core.xc_claim({ taskId }, 'conn-b');
    const attemptId = payloadOf(claimed)['attemptId'] as string;

    // ① 主控 idle：urgent 回执 → lead 通知尝试唤醒主控（成员回执通知源；创建者 c
    // 是交互式非主控成员，默认闸关——其回执唤醒被挡属既有语义，不在本格范围）。
    bindStdioAs('b', 'sess_b');
    let client = await connectClient();
    const idleReport = await call(client, 'xc_report', { taskId, attemptId, status: 'in_progress', result: '半截发现', urgent: true });
    expect(idleReport['isError']).toBeUndefined();
    expect(spawnCalls.map((entry) => entry.sessionId)).toEqual(['sess_a']);
    const leadNotice = (await readMailbox(stateRoot, 'default', 'a'))[0];
    expect(leadNotice?.urgent).toBe(true);
    expect(leadNotice?.content).toContain('半截发现');

    // ② 主控 busy：同一通知源只落邮箱（带补醒标记），不再对 lead 发起唤醒。
    // 先把 t1 报成终态（b 才能认领第二张票），再把主控标成回合进行中。
    await core.xc_report({ taskId, attemptId, status: 'failed', error: '收尾' }, 'conn-b');
    const busyTs = Date.now();
    await writeSession(stateRoot, { sessionId: 'sess_a', cwd: workDir, startedAt: 1, lastSeen: busyTs, liveness: 'running', livenessTs: busyTs });
    const second = await core.xc_dispatch({ to: 'b', title: 'busy lead 票', prompt: 'p' }, 'conn-c');
    const taskId2 = payloadOf(second)['taskId'] as string;
    const claimed2 = await core.xc_claim({ taskId: taskId2 }, 'conn-b');
    client = await connectClient();
    const busyReport = await call(client, 'xc_report', { taskId: taskId2, attemptId: payloadOf(claimed2)['attemptId'] as string, status: 'in_progress', result: '忙时通知', urgent: true });
    expect(busyReport['isError']).toBeUndefined();
    const leadWakeCalls = spawnCalls.filter((entry) => entry.sessionId === 'sess_a');
    expect(leadWakeCalls).toHaveLength(1); // 只有 idle 那次；busy 态零新增
    const busyNotice = (await readMailbox(stateRoot, 'default', 'a')).find((m) => m.content.includes('忙时通知'));
    expect(busyNotice?.urgent).toBe(true);
    expect(busyNotice?.content).toContain('wakeDeferred:"recipient-turn-running"');
    const deferred = events().filter((e) => e['event'] === 'report-urgent-deferred' && e['target'] === 'lead-notice');
    expect(deferred.length).toBeGreaterThanOrEqual(1);
  });

  it('client-dispatch-spawn-failure-alarm-wakes-idle-lead-and-defers-when-busy', async () => {
    // 唤醒失败告警源（notifyLeadUrgent）：spawn 失败 → urgent 告警进主控邮箱并尝试唤醒。
    // 派单方用成员 c（不是主控本人）——主控自己派单时告警嵌在自己的回合锁内，
    // deferIfOwnTurnLockHeld 会按既有语义让位，观察不到 idle 态。
    // 告警落盘是异步善后（releaseOnFailure → notifyLeadUrgent → appendMailbox），负载高
    // 时可能晚于任何固定等待——按事实轮询（20ms 步进、5s 上限），等不到再断言失败。
    const alarmCount = async (): Promise<number> =>
      (await readMailbox(stateRoot, 'default', 'a')).filter((m) => m.from === 'engine' && m.content.includes('唤醒 "boom" 失败')).length;
    async function waitAlarm(count: number): Promise<void> {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (await alarmCount()) < count) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    await seedTeam([{ key: 'a', sid: 'sess_a' }, { key: 'c', sid: 'sess_c' }, { key: 'boom', sid: 'sess-boom', engine: true }]);
    bindStdioAs('c', 'sess_c');
    let client = await connectClient();
    const idleDispatch = await call(client, 'xc_dispatch', { to: 'boom', title: '告警票', prompt: 'p' });
    expect(idleDispatch['isError']).toBeUndefined();
    await waitAlarm(1);
    const alarmIdle = (await readMailbox(stateRoot, 'default', 'a')).find((m) => m.from === 'engine' && m.content.includes('唤醒 "boom" 失败'));
    expect(alarmIdle?.urgent).toBe(true);
    expect(spawnCalls.map((entry) => entry.sessionId)).toEqual(['sess-boom', 'sess_a']);
    expect(events().some((e) => e['event'] === 'wake-failed' && e['to'] === 'boom')).toBe(true);

    // 主控 busy：同一告警源只落邮箱，不对 lead 发起唤醒。
    spawnCalls.length = 0;
    const busyTs = Date.now();
    await writeSession(stateRoot, { sessionId: 'sess_a', cwd: workDir, startedAt: 1, lastSeen: busyTs, liveness: 'running', livenessTs: busyTs });
    client = await connectClient();
    const busyDispatch = await call(client, 'xc_dispatch', { to: 'boom', title: '告警票 2', prompt: 'p', force: true });
    expect(busyDispatch['isError']).toBeUndefined();
    await waitAlarm(2);
    const alarmBusy = (await readMailbox(stateRoot, 'default', 'a')).filter((m) => m.from === 'engine' && m.content.includes('唤醒 "boom" 失败'));
    expect(alarmBusy.length).toBe(2);
    expect(spawnCalls.map((entry) => entry.sessionId)).toEqual(['sess-boom']);
    // 告警源忙态走统一忙闸：补醒标记打在消息字段上（notifyLeadUrgent 路径）。
    expect(alarmBusy.at(-1)?.wakeDeferred).toBe('recipient-turn-running');
  });
});

describe('v0.10.4 L2：Client 调 xc_relay 观察统一忙闸（B6）', () => {
  it('client-relay-busy-target-zero-wake-mailbox-with-wake-deferred-audit', async () => {
    await seedTeam([{ key: 'a', sid: 'sess_a' }, { key: 'w', sid: 'sess_w', engine: true, busy: true }]);
    bindStdioAs('a', 'sess_a');
    const client = await connectClient();

    const result = await call(client, 'xc_relay', { to: 'w', msg: '忙时投递', urgent: true });
    expect(result['delivered']).toBe('mailbox');
    expect(String(result['note'])).toContain('recipient-turn-running');
    expect(spawnCalls).toHaveLength(0);

    // 只落邮箱：消息在盘上带结构化 wakeDeferred，未读未消费。
    const stored = (await readMailbox(stateRoot, 'default', 'w')).find((m) => m.content === '忙时投递');
    expect(stored?.wakeDeferred).toBe('recipient-turn-running');
    expect(stored?.readAt).toBeUndefined();

    // 审计：wake-skipped 带 wakeDeferred 结构化字段。
    const skipped = events().find((e) => e['event'] === 'wake-skipped');
    expect(skipped?.['reason']).toContain('recipient-turn-running');
    expect(skipped?.['wakeDeferred']).toBe('recipient-turn-running');
    expect(skipped?.['to']).toBe('w');
  });
});
