/**
 * W4 stop 钩子单测（DESIGN-V0.2.md §7.3.1 机制 2）：
 * - 回合收尾仅当「本会话在花名册中（含 lead；判定 = readNames 命中本 sid）」才刷新快照；
 * - 无 sid / 花名未命中 → 不刷新；
 * - 刷新失败 → 经 auditHookFailure 静默降级（guarded 包装，恒不抛、恒 exit 0）。
 *
 * 依赖隔离：shared.js 的 stdin/上下文解析与 W3 的 refreshSnapshot 全部 mock——
 * 本测试不触盘、不依赖钩子宿主环境。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sharedMocks = vi.hoisted(() => ({
  MailboxReadError: class MailboxReadError extends Error {},
  readStdinPayload: vi.fn<() => undefined>(() => undefined),
  resolveHookContext: vi.fn(() => ({ workspace: "ws", stateRoot: "<stateRoot>", sessionId: undefined as string | undefined, event: "Stop" })),
  logHookEvent: vi.fn(async (_stateRoot: string, _event: Record<string, unknown>) => {}),
  auditHookFailure: vi.fn(async (_stateRoot: string | undefined, _hook: string, _error: unknown) => {}),
  emitAdditionalContext: vi.fn((_text: string) => {}),
  boundNamesForSession: vi.fn<(root: string, sid: string) => Promise<string[]>>(async () => []),
  boundOrStoppedNamesForSession: vi.fn<(root: string, sid: string) => Promise<string[]>>(async () => []),
  readBoundStoppedMemberFinalMessages: vi.fn(async (_root: string, _sid: string, _names: readonly string[]) => ({ names: [] as string[], messages: [] as Array<Record<string, unknown>> })),
  markStoppedMemberFinalMessagesShown: vi.fn(async () => {}),
  boundNameStillOwned: vi.fn(async () => true),
  collectBoundUnread: vi.fn(async (_root: string, _sid: string) => ({
    names: [] as string[], messages: [] as Array<Record<string, unknown>>, history: [] as Array<Record<string, unknown>>,
    team: undefined, peers: [] as Array<{ name: string; sessionId?: string }>,
  })),
  summarizeBoundUnread: vi.fn((_collection: unknown, options?: { twoStepAction?: boolean; messages?: Array<Record<string, unknown>> }) => ({
    text: "summary", groups: [] as Array<Record<string, unknown>>, count: options?.messages?.length ?? 0, urgentCount: 0, mustProcessCount: 0,
  })),
  // v0.9（G-9）：stop 钩子接活性 idle 标记（core/registry.markSessionIdle）——
  // 沿用钩子锁预算常量（本测试整体 mock shared.js，须随实现同步补出口）。
  HOOK_LOCK_WAIT_MS: 2_000,
}));

const snapshotMocks = vi.hoisted(() => ({
  refreshSnapshot: vi.fn(async () => {}),
}));

// v0.9（G-9）：registry 的 idle 标记 mock（本测试不触盘；真实状态机行为在
// core/liveness.test.ts 端到端覆盖）。
const registryMocks = vi.hoisted(() => ({
  markSessionIdle: vi.fn(async (_stateRoot: string, _sessionId: string, _options?: { now?: number; waitMs?: number }) => null),
}));
const mailboxMocks = vi.hoisted(() => ({ markMailboxGuarded: vi.fn(async () => {}) }));
const lockMocks = vi.hoisted(() => ({
  SessionTurnBusyError: class SessionTurnBusyError extends Error {},
  withSessionTurnLock: vi.fn(async (_root: string, _sid: string, fn: () => Promise<void>) => fn()),
  withTeamLock: vi.fn(async (_root: string, _team: string, fn: () => Promise<void>) => fn()),
}));

vi.mock("./shared.js", () => sharedMocks);
vi.mock("../core/snapshot.js", () => snapshotMocks);
vi.mock("../core/registry.js", () => registryMocks);
vi.mock("../core/mailbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/mailbox.js")>();
  return { ...actual, ...mailboxMocks };
});
vi.mock("../core/lock.js", () => lockMocks);

async function importStop(): Promise<typeof import("./stop.js")> {
  return await import("./stop.js");
}

beforeEach(() => {
  vi.clearAllMocks();
  sharedMocks.resolveHookContext.mockReturnValue({
    workspace: "ws",
    stateRoot: "<stateRoot>",
    sessionId: undefined,
    event: "Stop",
  });
  sharedMocks.boundNamesForSession.mockResolvedValue([]);
  sharedMocks.boundOrStoppedNamesForSession.mockImplementation(async (_root, sid) => sharedMocks.boundNamesForSession(_root, sid));
  sharedMocks.readBoundStoppedMemberFinalMessages.mockResolvedValue({ names: [], messages: [] });
  sharedMocks.collectBoundUnread.mockImplementation(async () => ({
    names: await sharedMocks.boundNamesForSession("<stateRoot>", "sess-x"),
    messages: [], history: [], team: undefined, peers: [],
  }));
  snapshotMocks.refreshSnapshot.mockResolvedValue(undefined);
  registryMocks.markSessionIdle.mockResolvedValue(null);
  mailboxMocks.markMailboxGuarded.mockResolvedValue(undefined);
  // clearAllMocks does not drain queued once implementations. In particular,
  // F11 deliberately leaves a SessionTurnBusyError queued on an unused lock.
  lockMocks.withTeamLock.mockReset();
  lockMocks.withSessionTurnLock.mockReset();
  lockMocks.withTeamLock.mockImplementation(async (_root, _team, fn) => fn());
  lockMocks.withSessionTurnLock.mockImplementation(async (_root, _sid, fn) => fn());
});

describe("stop hook: 回合收尾快照刷新（§7.3.1 机制 2）", () => {
  it("无 sessionId（未锚定会话）→ 不刷新快照", async () => {
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(sharedMocks.boundNamesForSession).not.toHaveBeenCalled();
    expect(snapshotMocks.refreshSnapshot).not.toHaveBeenCalled();
    // v0.1.0 探针行保留（模块加载自启 + 本次显式调用都会写探针，只断言发生过）。
    expect(sharedMocks.logHookEvent).toHaveBeenCalled();
    expect(sharedMocks.logHookEvent.mock.calls.every((c) => c[1]?.["event"] === "hook-stop-probe")).toBe(true);
  });

  it("花名册未命中本 sid → 不刷新快照", async () => {
    const { runStopHook } = await importStop();
    sharedMocks.resolveHookContext.mockReturnValue({
      workspace: "ws",
      stateRoot: "<stateRoot>",
      sessionId: "sess-x",
      event: "Stop",
    });
    sharedMocks.boundNamesForSession.mockResolvedValue([]);
    await runStopHook();
    expect(sharedMocks.boundNamesForSession).toHaveBeenCalledWith("<stateRoot>", "sess-x");
    expect(snapshotMocks.refreshSnapshot).not.toHaveBeenCalled();
  });

  it("本会话在花名册中（成员或 lead；readNames 命中）→ 刷新快照一次（stateRoot，缺省队）", async () => {
    const { runStopHook } = await importStop();
    sharedMocks.resolveHookContext.mockReturnValue({
      workspace: "ws",
      stateRoot: "<stateRoot>",
      sessionId: "sess-lead",
      event: "Stop",
    });
    sharedMocks.boundNamesForSession.mockResolvedValue(["a"]); // leadKey 亦是 roster 成员
    await runStopHook();
    expect(snapshotMocks.refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(snapshotMocks.refreshSnapshot).toHaveBeenCalledWith("<stateRoot>");
  });

  // v0.9（G-9，PROTOCOL §12.4）：回合结束 → 活性标 idle（best-effort，锁预算随钩子）。
  it("回合结束（有 sessionId）→ markSessionIdle 恰一次（2s 钩子锁预算）", async () => {
    const { runStopHook } = await importStop();
    sharedMocks.resolveHookContext.mockReturnValue({
      workspace: "ws",
      stateRoot: "<stateRoot>",
      sessionId: "sess-a",
      event: "Stop",
    });
    await runStopHook();
    expect(registryMocks.markSessionIdle).toHaveBeenCalledTimes(1);
    // v0.10.6（B1）：Stop 正常结束显式写 idleReason:"stop"（与中断恢复的
    // "interrupt-marker" 区分）；既有 2s 钩子锁预算不变。
    expect(registryMocks.markSessionIdle).toHaveBeenCalledWith("<stateRoot>", "sess-a", { waitMs: 2_000, idleReason: "stop" });
  });

  it("无 sessionId（未锚定会话）→ 不做活性标记", async () => {
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(registryMocks.markSessionIdle).not.toHaveBeenCalled();
  });

  it("refreshSnapshot 抛错 → runStopHook 向上抛（调用方决定降级）", async () => {
    const { runStopHook } = await importStop();
    sharedMocks.resolveHookContext.mockReturnValue({
      workspace: "ws",
      stateRoot: "<stateRoot>",
      sessionId: "sess-a",
      event: "Stop",
    });
    sharedMocks.boundNamesForSession.mockResolvedValue(["a"]);
    snapshotMocks.refreshSnapshot.mockRejectedValue(new Error("disk full"));
    await expect(runStopHook()).rejects.toThrow("disk full");
  });
});

describe("stop hook: 失败降级（hooks 永不阻断会话）", () => {
  it("runStopHookGuarded 吞掉刷新错误 → auditHookFailure 且不再抛出", async () => {
    const { runStopHookGuarded } = await importStop();
    sharedMocks.resolveHookContext.mockReturnValue({
      workspace: "ws",
      stateRoot: "<stateRoot>",
      sessionId: "sess-a",
      event: "Stop",
    });
    sharedMocks.boundNamesForSession.mockResolvedValue(["a"]);
    snapshotMocks.refreshSnapshot.mockRejectedValue(new Error("boom"));
    await expect(runStopHookGuarded()).resolves.toBeUndefined();
    expect(sharedMocks.auditHookFailure).toHaveBeenCalledTimes(1);
    expect(sharedMocks.auditHookFailure).toHaveBeenCalledWith("<stateRoot>", "stop", expect.any(Error));
  });

  it("runStopHookGuarded 正常路径不产生审计", async () => {
    const { runStopHookGuarded } = await importStop();
    sharedMocks.resolveHookContext.mockReturnValue({
      workspace: "ws",
      stateRoot: "<stateRoot>",
      sessionId: "sess-a",
      event: "Stop",
    });
    sharedMocks.boundNamesForSession.mockResolvedValue(["a"]);
    await runStopHookGuarded();
    expect(snapshotMocks.refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(sharedMocks.auditHookFailure).not.toHaveBeenCalled();
  });

  // v0.9（G-9）：活性标记失败同样降级（hook 永不因 idle 标记失败）。
  it("markSessionIdle 抛错 → auditHookFailure('stop-liveness') 且钩子不抛", async () => {
    const { runStopHookGuarded } = await importStop();
    sharedMocks.resolveHookContext.mockReturnValue({
      workspace: "ws",
      stateRoot: "<stateRoot>",
      sessionId: "sess-a",
      event: "Stop",
    });
    sharedMocks.boundNamesForSession.mockResolvedValue(["a"]);
    registryMocks.markSessionIdle.mockRejectedValue(new Error("lock busy"));
    await expect(runStopHookGuarded()).resolves.toBeUndefined();
    expect(sharedMocks.auditHookFailure).toHaveBeenCalledWith("<stateRoot>", "stop-liveness", expect.any(Error));
  });
});

describe('v0.10.4 Stop delivery guard', () => {
  const urgent = { id: 'u1', from: 'alice', to: 'lead', content: 'urgent body', ts: 1, urgent: true };
  const ordinary = { id: 'c1', from: 'alice', to: 'lead', content: 'chat body', ts: 2 };
  async function setup(messages: Array<Record<string, unknown>>, names = ['lead']): Promise<{ stdout: ReturnType<typeof vi.spyOn> }> {
    sharedMocks.resolveHookContext.mockReturnValue({ workspace: 'ws', stateRoot: '<stateRoot>', sessionId: 'sess-lead', event: 'Stop' });
    sharedMocks.boundNamesForSession.mockResolvedValue(names);
    sharedMocks.collectBoundUnread.mockResolvedValue({ names, messages, history: messages, team: undefined, peers: [] });
    sharedMocks.summarizeBoundUnread.mockImplementation((_c, options) => ({
      text: options?.twoStepAction === true
        ? '须处理摘要\n按组处理：对每个须处理的组调 xc_read({scope:"inbox", thread:"<线索键>"}) 取正文，处理完再进下一组；不要一次取全部'
        : '普通摘要',
      groups: messages.map((m) => ({ key: String(m.id), kind: 'thread', title: String(m.content), messages: [m], mustProcess: 1 })),
      count: messages.length, urgentCount: messages.filter((m) => m.urgent === true).length, mustProcessCount: messages.length,
    }));
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    return { stdout };
  }
  function output(stdout: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
    return JSON.parse(String(stdout.mock.calls.at(-1)?.[0] ?? '{}')) as Record<string, unknown>;
  }

  it('stop-guard-blocks-must-process-without-idle', async () => {
    const { stdout } = await setup([urgent]);
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(output(stdout)).toMatchObject({ decision: 'block', reason: expect.stringContaining('须处理摘要') });
    expect(registryMocks.markSessionIdle).not.toHaveBeenCalled();
    expect(mailboxMocks.markMailboxGuarded).toHaveBeenCalledWith('<stateRoot>', 'default', 'lead', ['u1']);
  });

  it('stop-guard-blocks-unframed-engine-notice：无帧 engine 通知按须处理拦截', async () => {
    const { stdout } = await setup([{ id: 'engine-notice', from: 'engine', to: 'lead', content: 'member-dead 告警', ts: 1 }]);
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(output(stdout).decision).toBe('block');
    expect(mailboxMocks.markMailboxGuarded).toHaveBeenCalledWith('<stateRoot>', 'default', 'lead', ['engine-notice']);
  });

  it('stop-guard-once-per-message', async () => {
    const { stdout } = await setup([{ ...urgent, guardAt: 10 }]);
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(sharedMocks.emitAdditionalContext).toHaveBeenCalledWith('普通摘要');
    expect(registryMocks.markSessionIdle).toHaveBeenCalledTimes(1);
  });

  it('stop-guard-new-message-after-guard', async () => {
    const { stdout } = await setup([{ ...urgent, guardAt: 10 }, { ...ordinary, id: 'u2', urgent: true }]);
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(output(stdout).decision).toBe('block');
    expect(mailboxMocks.markMailboxGuarded).toHaveBeenCalledWith('<stateRoot>', 'default', 'lead', ['u2']);
  });

  it('stop-guard-additional-context-and-idle', async () => {
    const { stdout } = await setup([ordinary]);
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(sharedMocks.emitAdditionalContext).toHaveBeenCalledWith('普通摘要');
    expect(registryMocks.markSessionIdle).toHaveBeenCalledTimes(1);
  });

  it('stop-guard-no-output-cases', async () => {
    const { stdout } = await setup([]);
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(stdout).not.toHaveBeenCalled();
    const unbound = await setup([urgent], []);
    sharedMocks.collectBoundUnread.mockResolvedValue({ names: [], messages: [urgent], history: [], team: undefined, peers: [] });
    await runStopHook();
    expect(stdout).not.toHaveBeenCalled();
    expect(unbound.stdout).not.toHaveBeenCalled();
  });

  it('stop-guard-summary-counts-all-unread-not-only-blocking', async () => {
    await setup([urgent, ordinary]);
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(sharedMocks.summarizeBoundUnread).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [urgent, ordinary] }),
      { twoStepAction: true, stoppedNames: [] },
    );
  });

  it('F11 unbound session stays silent even when the turn lock is busy', async () => {
    sharedMocks.resolveHookContext.mockReturnValue({ workspace: 'ws', stateRoot: '<stateRoot>', sessionId: 'sess-subagent', event: 'Stop' });
    sharedMocks.boundNamesForSession.mockResolvedValue([]);
    lockMocks.withSessionTurnLock.mockRejectedValueOnce(new lockMocks.SessionTurnBusyError('busy'));
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(lockMocks.withSessionTurnLock).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(sharedMocks.logHookEvent.mock.calls.map((call) => call[1]).some((event) => event?.['event'] === 'stop-guard-block')).toBe(false);
  });

  it('stop-guard-block-audit', async () => {
    const { stdout } = await setup([urgent]);
    const { runStopHook } = await importStop();
    await runStopHook();
    const audit = sharedMocks.logHookEvent.mock.calls.map((call) => call[1]).filter((event) => event?.['event'] === 'stop-guard-block');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ sessionId: 'sess-lead', messageIds: ['u1'], guardRecorded: true });
    expect(output(stdout).decision).toBe('block');
  });

  it('stop-guard-guardat-write-failure', async () => {
    const { stdout } = await setup([urgent]);
    lockMocks.withTeamLock.mockRejectedValueOnce(new Error('disk full'));
    const { runStopHook } = await importStop();
    await runStopHook();
    expect(output(stdout).decision).toBe('block');
    expect(sharedMocks.logHookEvent.mock.calls.map((call) => call[1]).find((event) => event?.['event'] === 'stop-guard-block'))
      .toMatchObject({ guardRecorded: false });
  });

  it('stop-guard-mailbox-read-failure-blocks-without-idle', async () => {
    sharedMocks.resolveHookContext.mockReturnValue({ workspace: 'ws', stateRoot: '<stateRoot>', sessionId: 'sess-lead', event: 'Stop' });
    sharedMocks.boundNamesForSession.mockResolvedValue(['lead']);
    sharedMocks.collectBoundUnread.mockRejectedValue(new sharedMocks.MailboxReadError('EACCES'));
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { runStopHookGuarded } = await importStop();
    await runStopHookGuarded();
    expect(output(stdout)).toMatchObject({ decision: 'block', reason: expect.stringContaining('邮箱读取失败') });
    expect(output(stdout).reason).toContain('xc_read');
    expect(registryMocks.markSessionIdle).not.toHaveBeenCalled();
    expect(sharedMocks.logHookEvent.mock.calls.map((call) => call[1]).find((event) => event?.['event'] === 'stop-guard-block'))
      .toMatchObject({ sessionId: 'sess-lead', messageIds: [], guardRecorded: false });
  });

  it('stop-guard-reason-two-step-thread-action', async () => {
    const { stdout } = await setup([urgent, { ...urgent, id: 'u2', taskId: 'task-2' }]);
    const { renderMailSummary } = await import('../core/mail-summary.js');
    sharedMocks.summarizeBoundUnread.mockImplementation((collection, options) => renderMailSummary({
      messages: (options?.messages ?? (collection as { messages: import('../core/types.js').TeamMessage[] }).messages) as unknown as import('../core/types.js').TeamMessage[],
      history: (collection as { history: import('../core/types.js').TeamMessage[] }).history,
      ...(options?.twoStepAction === true ? { twoStepAction: true } : {}),
    }) as unknown as ReturnType<typeof sharedMocks.summarizeBoundUnread>);
    const { runStopHook } = await importStop();
    await runStopHook();
    const reason = String(output(stdout).reason);
    expect(reason).toContain('xc_read({scope:"inbox", thread:"u1"})');
    expect(reason).toContain('xc_read({scope:"inbox", thread:"task-2"})');
    expect(reason).toContain('处理完再进下一组；不要一次取全部');
  });

  it('stop-guard-reason-stays-within-ten-lines-for-mixed-mail', async () => {
    const messages = [
      { ...urgent, id: 'mixed-interrupt', interrupt: true, content: '纠偏插队' },
      ...Array.from({ length: 12 }, (_, index) => ({
        ...urgent,
        id: `mixed-${index}`,
        taskId: `task-${index}`,
        content: `mixed ${index} ${'x'.repeat(120)}`,
      })),
    ];
    const { stdout } = await setup(messages);
    const { renderMailSummary } = await import('../core/mail-summary.js');
    sharedMocks.summarizeBoundUnread.mockImplementation((collection, options) => renderMailSummary({
      messages: (options?.messages ?? (collection as { messages: import('../core/types.js').TeamMessage[] }).messages) as unknown as import('../core/types.js').TeamMessage[],
      history: (collection as { history: import('../core/types.js').TeamMessage[] }).history,
      ...(options?.twoStepAction === true ? { twoStepAction: true } : {}),
    }) as unknown as ReturnType<typeof sharedMocks.summarizeBoundUnread>);
    const { runStopHook } = await importStop();
    await runStopHook();
    const reason = String(output(stdout).reason);
    const lines = reason.split('\n');
    expect(lines[0]?.startsWith('⛔ 插队/纠偏待处理')).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(10);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(160);
    expect(reason).toContain('行动提示');
    expect(reason).toContain('处理完再进下一组；不要一次取全部');
    expect(reason.length).toBeLessThanOrEqual(2500);
  });
});
