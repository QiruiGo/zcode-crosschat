import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import * as mailboxModule from '../core/mailbox.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { createWakeNonce, writeSession } from '../core/registry.js';
import { wakeFile } from '../core/paths.js';
import { LockBusyError, sessionTurnLockName, withFileLock } from '../core/lock.js';
import { attemptWake, buildWakePrompt, WAKE_TURN_LOCK_WAIT_MS, type WakeRequest } from './wake.js';
import type { SpawnResumeOptions, SpawnResumeResult } from './resume-cli.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'xc-v0104-wake-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

async function team(identity: 'self' | 'engine' = 'self'): Promise<void> {
  const state = newTeamState({ teamId: 'default', founderKey: 'lead', now: 1,
    founder: { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: 1, lastSeen: 1 } });
  state.members.push({ key: 'worker', sessionId: 'sid-worker', role: 'worker', joinedAt: 1, lastSeen: 1, identity });
  await writeTeam(root, state);
  await writeSession(root, { sessionId: 'sid-lead', cwd: root, startedAt: 1, lastSeen: 1 });
  await writeSession(root, { sessionId: 'sid-worker', cwd: root, startedAt: 1, lastSeen: 1,
    ...(identity === 'engine' ? { boundName: 'worker' } : {}) });
}
async function mail(content: string, urgent = false): Promise<string> {
  const message = createMessage('worker', 'lead', content, { urgent });
  await appendMailbox(root, 'default', 'lead', message);
  return message.id;
}
async function mailToWorker(content: string): Promise<string> {
  const message = createMessage('lead', 'worker', content);
  await appendMailbox(root, 'default', 'worker', message);
  return message.id;
}
function req(overrides: Partial<WakeRequest> = {}): WakeRequest {
  const request: WakeRequest = { stateRoot: root, teamId: 'default', toAgentKey: 'lead', toSessionId: 'sid-lead', workspace: root,
    reason: 'message', receiptIds: [], ticket: 'ticket', env: {}, cfg: { zcodeExe: 'x', zcodeCjs: 'y' },
    capacitySample: { sampledAt: Date.now(), totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3,
      watermark: 0.5, steadyTreeBytes: 1024 ** 3, headlessTurnCount: 0,
      headlessTurnMaxRssBytes: null, degraded: null }, ...overrides };
  // Fixture requests mirror real relay calls: the embedded ticket is the actual message body.
  if (overrides.ticket === undefined && request.receiptIds.length > 0) {
    const file = join(root, 'teams', request.teamId, 'inbox', `${request.toAgentKey}.jsonl`);
    if (existsSync(file)) {
      const message = readFileSync(file, 'utf8').split('\n').filter(Boolean)
        .map((line) => JSON.parse(line) as { id?: string; content?: string })
        .find((entry) => entry.id === request.receiptIds[0]);
      if (message?.content !== undefined) request.ticket = message.content;
    }
  }
  return request;
}
function fake(captured: SpawnResumeOptions[]): (opts: SpawnResumeOptions) => SpawnResumeResult {
  return (opts) => { captured.push(opts); return { pid: 123, logFile: opts.logFile }; };
}
function events(): Array<Record<string, unknown>> {
  const file = join(root, 'logs', 'engine.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
}

describe('v0.10.4 wake delivery', () => {
  it('projects raw spawn failures out of receipts, audit and lead notifications', async () => {
    await team();
    const ticket = await createWakeNonce(root, { teamId: 'default', agentKey: 'lead', sid: 'sid-lead' });
    const secret = 'sk-' + 'A1b2'.repeat(8);
    const faultPath = wakeFile(root, ticket.token);
    const raw = `EIO: open '${faultPath}'\nuser=private-user token=${ticket.token} secret=${secret}`;
    const result = await attemptWake(req({ env: { XC_WAKE_ENABLED: 'true' },
      spawn: (() => { throw new Error(raw); }) as NonNullable<WakeRequest['spawn']> }));
    const audit = JSON.stringify(events());
    const notices = JSON.stringify(await readMailbox(root, 'default', 'lead'));
    for (const output of [audit, notices]) {
      expect(output).not.toContain(root);
      expect(output).not.toContain('private-user');
      expect(output).not.toContain(ticket.token);
      expect(output).not.toContain(secret);
      expect(output).not.toContain('EIO: open');
    }
    expect(JSON.stringify(result)).not.toContain('private-user');
    expect(JSON.stringify(result)).not.toContain(ticket.token);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain('EIO: open');
    expect(result.delivered).toBe('mailbox');
  });

  it('interactive-lead-filters-chat-only', async () => {
    await team();
    await mail('ordinary chat');
    // Historical urgent must not authorize this ordinary delivery.
    await mail('old urgent', true);
    const id = await mail('new ordinary');
    const captured: SpawnResumeOptions[] = [];
    const result = await attemptWake(req({ receiptIds: [id], spawn: fake(captured) }));
    expect(result.delivered).toBe('mailbox');
    expect(captured).toHaveLength(0);
    expect(events().some((event) => event['wakeGateSource'] === 'interactive-lead' || event['reason']?.toString().includes('interactive-lead'))).toBe(true);
  });

  it('explicit-wake-chat-regression', async () => {
    await team();
    const id = await mail('ordinary chat');
    const captured: SpawnResumeOptions[] = [];
    const result = await attemptWake(req({ receiptIds: [id], env: { XC_WAKE_ENABLED: 'true' }, spawn: fake(captured) }));
    expect(result.delivered).toBe('wake');
    expect(captured).toHaveLength(1);
  });

  it('attemptwake-busy-gate-unified', async () => {
    await team('engine');
    const message = createMessage('lead', 'worker', JSON.stringify({ type: 'task-receipt', taskId: 't1', status: 'in_progress' }), { urgent: true });
    await appendMailbox(root, 'default', 'worker', message);
    await writeSession(root, { sessionId: 'sid-worker', cwd: root, startedAt: 1, lastSeen: 1, boundName: 'worker', liveness: 'running', livenessTs: Date.now() });
    const captured: SpawnResumeOptions[] = [];
    const result = await attemptWake(req({ toAgentKey: 'worker', toSessionId: 'sid-worker', receiptIds: [message.id], spawn: fake(captured), urgent: true,
      capacitySample: { sampledAt: Date.now(), totalBytes: 1024, freeBytes: 1, watermark: 0,
        steadyTreeBytes: 0, headlessTurnCount: 0, headlessTurnMaxRssBytes: null, degraded: null } }));
    expect(result.delivered).toBe('mailbox');
    expect(result.wakeDeferred).toBeUndefined();
    expect(result.wakeDeferredReason).toBe('recipient-turn-running');
    expect(captured).toHaveLength(0);
    const deferred = (await readMailbox(root, 'default', 'worker')).find((entry) => entry.id === message.id);
    expect(JSON.parse(deferred!.content)).toMatchObject({ type: 'task-receipt', taskId: 't1', status: 'in_progress' });
    expect(deferred?.wakeDeferred).toBe('recipient-turn-running');
    expect(events().some((event) => event['event'] === 'wake-deferred' || event['reason'] === 'capacity-red')).toBe(false);
  });

  it('steer-busy-gate-exception-and-ordinary-busy-gate', async () => {
    await team('engine');
    const message = createMessage('lead', 'worker', 'hard correction', { urgent: true, interrupt: true });
    await appendMailbox(root, 'default', 'worker', message);
    await writeSession(root, { sessionId: 'sid-worker', cwd: root, startedAt: 1, lastSeen: 1,
      boundName: 'worker', liveness: 'running', livenessTs: Date.now(), pid: 4242 });
    let alive = true;
    const captured: SpawnResumeOptions[] = [];
    const result = await attemptWake(req({ toAgentKey: 'worker', toSessionId: 'sid-worker', reason: 'steer',
      receiptIds: [message.id], ticket: 'hard correction', urgent: true,
      pidAliveProbe: () => alive,
      steer: { by: 'lead', kill: () => { alive = false; return { ok: true }; }, sleep: async () => {} }, spawn: fake(captured) }));
    expect(result.delivered).toBe('wake');
    expect(captured).toHaveLength(1);
    expect(result.steer?.result).toBe('preempted');
    expect((await readMailbox(root, 'default', 'worker')).find((entry) => entry.id === message.id)?.wakeDeferred).toBeUndefined();
  });

  it('wake waits past the old 2s limit for an idle Stop lock handoff', async () => {
    expect(WAKE_TURN_LOCK_WAIT_MS).toBeGreaterThan(10_000);
    await team('engine');
    const message = createMessage('lead', 'worker', 'handoff', { urgent: true });
    await appendMailbox(root, 'default', 'worker', message);
    await writeSession(root, { sessionId: 'sid-worker', cwd: root, startedAt: 1, lastSeen: 1,
      boundName: 'worker', liveness: 'running', livenessTs: Date.now() });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const holding = withFileLock(root, sessionTurnLockName('sid-worker'), async () => { await released; });
    const captured: SpawnResumeOptions[] = [];
    const waking = attemptWake(req({ toAgentKey: 'worker', toSessionId: 'sid-worker', receiptIds: [message.id],
      urgent: true, turnLockWaitMs: 500, env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' }, spawn: fake(captured) }));
    setTimeout(async () => {
      await writeSession(root, { sessionId: 'sid-worker', cwd: root, startedAt: 1, lastSeen: 1,
        boundName: 'worker', liveness: 'idle', livenessTs: Date.now() });
      release();
    }, 80);
    const result = await waking;
    await holding;
    expect(result.delivered).toBe('wake');
    expect(captured).toHaveLength(1);
  });

  it('idle steer rechecks the busy gate and defers if the target becomes busy', async () => {
    await team('engine');
    const message = createMessage('lead', 'worker', 'steer race', { urgent: true, interrupt: true });
    await appendMailbox(root, 'default', 'worker', message);
    await writeSession(root, { sessionId: 'sid-worker', cwd: root, startedAt: 1, lastSeen: 1,
      boundName: 'worker', liveness: 'idle', livenessTs: Date.now() });
    const lockModule = await import('../core/lock.js');
    const actualFileLock = lockModule.withFileLock;
    let turnChecks = 0;
    vi.spyOn(lockModule, 'withFileLock').mockImplementation((async (...args: Parameters<typeof actualFileLock>) => {
      const result = await actualFileLock(...args);
      if (args[1] === sessionTurnLockName('sid-worker')) {
        turnChecks += 1;
        if (turnChecks === 1) {
          await writeSession(root, { sessionId: 'sid-worker', cwd: root, startedAt: 1, lastSeen: 1,
            boundName: 'worker', liveness: 'running', livenessTs: Date.now(), pid: 4242 });
        }
      }
      return result;
    }) as typeof actualFileLock);
    const captured: SpawnResumeOptions[] = [];
    const result = await attemptWake(req({ toAgentKey: 'worker', toSessionId: 'sid-worker', reason: 'steer',
      receiptIds: [message.id], ticket: 'steer race', urgent: true, pidAliveProbe: () => true,
      steer: { by: 'lead', kill: () => ({ ok: true }), sleep: async () => {} },
      env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' }, spawn: fake(captured) }));
    expect(result.delivered).toBe('mailbox');
    expect(captured).toHaveLength(0);
    expect((await readMailbox(root, 'default', 'worker')).find((entry) => entry.id === message.id)?.wakeDeferred)
      .toBe('recipient-turn-running');
  });

  it('idle steer that stays idle degrades to a normal wake', async () => {
    await team('engine');
    const message = createMessage('lead', 'worker', 'idle steer', { urgent: true, interrupt: true });
    await appendMailbox(root, 'default', 'worker', message);
    await writeSession(root, { sessionId: 'sid-worker', cwd: root, startedAt: 1, lastSeen: 1,
      boundName: 'worker', liveness: 'idle', livenessTs: Date.now() });
    const captured: SpawnResumeOptions[] = [];
    const result = await attemptWake(req({ toAgentKey: 'worker', toSessionId: 'sid-worker', reason: 'steer',
      receiptIds: [message.id], ticket: 'idle steer', urgent: true, pidAliveProbe: () => false,
      steer: { by: 'lead', kill: () => ({ ok: true }), sleep: async () => {} },
      env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off' }, spawn: fake(captured) }));
    expect(result.delivered).toBe('wake');
    expect(captured).toHaveLength(1);
    expect(result.steer?.result).toBe('deferred-next-turn');
  });

  it('A2 lead-alert 追加遇 LockBusyError：落审计并按 mailbox 收场', async () => {
    await team();
    const fault = new LockBusyError('team:test-root:default');
    const append = vi.spyOn(mailboxModule, 'appendMailbox').mockRejectedValueOnce(fault);
    try {
      const result = await attemptWake(req({
        toAgentKey: 'worker', toSessionId: 'sid-worker', reason: 'message', receiptIds: [],
        env: { XC_WAKE_ENABLED: 'true' }, spawn: (() => { throw new Error('spawn failed'); }) as NonNullable<WakeRequest['spawn']>,
      }));
      expect(result.delivered).toBe('mailbox');
      expect(events().some((event) => event['event'] === 'mailbox-notice-append-failed'
        && event['kind'] === 'lead-alert' && event['error'] === 'team lock is busy')).toBe(true);
    } finally {
      append.mockRestore();
    }
  });

  it('A2 lead-alert 追加遇其他异常：同样落审计并降级，不阻断唤醒收场', async () => {
    await team();
    const fault = new Error('append-disk-failure');
    const append = vi.spyOn(mailboxModule, 'appendMailbox').mockRejectedValueOnce(fault);
    try {
      await expect(attemptWake(req({
        toAgentKey: 'worker', toSessionId: 'sid-worker', reason: 'message', receiptIds: [],
        env: { XC_WAKE_ENABLED: 'true' }, spawn: (() => { throw new Error('spawn failed'); }) as NonNullable<WakeRequest['spawn']>,
      }))).resolves.toMatchObject({ delivered: 'mailbox' });
      expect(events().some((event) => event['event'] === 'mailbox-notice-append-failed'
        && event['kind'] === 'lead-alert' && String(event['error']).includes('mailbox-error'))).toBe(true);
    } finally {
      append.mockRestore();
    }
  });

  it('lead-notice-busy-and-recursion-guard', async () => {
    await team();
    const id = await mailToWorker('worker failed');
    let calls = 0;
    const result = await attemptWake(req({ toAgentKey: 'worker', toSessionId: 'sid-worker', reason: 'message', receiptIds: [id], env: { XC_WAKE_ENABLED: 'true' },
      spawn: (() => { calls += 1; throw new Error(calls <= 2 ? 'spawn failed' : 'recursive'); }) as NonNullable<WakeRequest['spawn']> }));
    expect(result.delivered).toBe('mailbox');
    expect(calls).toBe(2);
    const leadBox = await readMailbox(root, 'default', 'lead');
    expect(leadBox.filter((message) => message.from === 'engine' && message.urgent === true)).toHaveLength(1);
  });

  it('F1 recursive async lead-wake failure is suppressed after the alert call returns', async () => {
    await team();
    const id = await mailToWorker('worker failed');
    let leadCalls = 0;
    const result = await attemptWake(req({ toAgentKey: 'worker', toSessionId: 'sid-worker', reason: 'message', receiptIds: [id], env: { XC_WAKE_ENABLED: 'true' },
      spawn: ((opts: SpawnResumeOptions) => {
        if (opts.sessionId !== 'sid-lead') throw new Error('worker spawn failed');
        leadCalls += 1;
        if (leadCalls > 1) throw new Error('recursive lead spawn failed');
        setTimeout(() => { void opts.onAsyncError?.(new Error('async lead spawn failed')); }, 0);
        return { pid: 123, logFile: opts.logFile };
      }) as NonNullable<WakeRequest['spawn']> }));
    expect(result.delivered).toBe('mailbox');
    expect(await waitUntil(() => events().some((event) => event['event'] === 'wake-failed' && event['to'] === 'lead'))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const leadBox = await readMailbox(root, 'default', 'lead');
    expect(leadBox.filter((message) => message.from === 'engine' && message.urgent === true)).toHaveLength(1);
    expect(leadCalls).toBe(1);
  });

  it('F1 lifecycle limbo alert cannot recursively alert after notifyLeadUrgent returns', async () => {
    await team();
    const id = await mailToWorker('worker failed');
    let leadCalls = 0;
    await attemptWake(req({ toAgentKey: 'worker', toSessionId: 'sid-worker', reason: 'message', receiptIds: [id], env: { XC_WAKE_ENABLED: 'true', XC_MEM_WAKE_GATE: 'off', XC_LIMBO_TIMEOUT_MS: '50' },
      spawn: ((opts: SpawnResumeOptions) => {
        if (opts.sessionId !== 'sid-lead') throw new Error('worker spawn failed');
        leadCalls += 1;
        if (leadCalls > 1) throw new Error('recursive lead spawn failed');
        return { pid: 424242, logFile: opts.logFile };
      }) as NonNullable<WakeRequest['spawn']> }));
    expect(await waitUntil(() => events().some((event) => event['event'] === 'message-limbo' && event['to'] === 'lead'), 8000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const leadBox = await readMailbox(root, 'default', 'lead');
    expect(leadBox.filter((message) => message.from === 'engine' && message.urgent === true)).toHaveLength(1);
    expect(leadCalls).toBe(1);
  }, 10_000);

  it('F10 concurrent independent lead alerts each reach the lead mailbox', async () => {
    await team();
    const state = (await readTeam(root, 'default'))!;
    state.members.push({ key: 'worker2', sessionId: 'sid-worker2', role: 'worker', joinedAt: 1, lastSeen: 1 });
    await writeTeam(root, state);
    await writeSession(root, { sessionId: 'sid-worker2', cwd: root, startedAt: 1, lastSeen: 1 });
    const first = createMessage('lead', 'worker', 'first failure', { urgent: true });
    const second = createMessage('lead', 'worker2', 'second failure', { urgent: true });
    await appendMailbox(root, 'default', 'worker', first);
    await appendMailbox(root, 'default', 'worker2', second);
    const spawn = (() => { throw new Error('spawn failed'); }) as NonNullable<WakeRequest['spawn']>;
    await Promise.all([
      attemptWake(req({ toAgentKey: 'worker', toSessionId: 'sid-worker', receiptIds: [first.id], urgent: true, env: { XC_WAKE_ENABLED: 'true' }, spawn })),
      attemptWake(req({ toAgentKey: 'worker2', toSessionId: 'sid-worker2', receiptIds: [second.id], urgent: true, env: { XC_WAKE_ENABLED: 'true' }, spawn })),
    ]);
    const leadBox = await readMailbox(root, 'default', 'lead');
    expect(leadBox.filter((message) => message.from === 'engine' && message.urgent === true)).toHaveLength(2);
  });

  it('F6 sessionNotFound retry reuses the interactive-lead category filter', async () => {
    await team();
    const id = await mail('ordinary chat');
    const env: NodeJS.ProcessEnv = { XC_WAKE_ENABLED: 'true' };
    const captured: SpawnResumeOptions[] = [];
    await attemptWake(req({ receiptIds: [id], env, spawn: ((opts: SpawnResumeOptions) => {
      captured.push(opts);
      setTimeout(() => {
        delete env['XC_WAKE_ENABLED'];
        mkdirSync(dirname(opts.logFile), { recursive: true });
        appendFileSync(opts.logFile, 'Error: Session not found: sid-lead\n');
      }, 20);
      return { pid: 123, logFile: opts.logFile };
    }) as NonNullable<WakeRequest['spawn']> }));
    // 重试链路（500ms 失败侦听轮询 + 锁外释放 + 重试前复检）在负载下的调度延迟远超
    // 3s 缺省（全量并行实测偶发超窗）；事件本身在 120s 侦听窗口内必然落——放宽的是
    // 等待事实的期限，不是判据。
    expect(await waitUntil(() => events().some((event) => event['event'] === 'wake-retry-skipped'
      && event['reason'] === 'interactive-lead-chat-only'), 10_000)).toBe(true);
    expect(captured.filter((opts) => !opts.prompt.includes('[zcode-crosschat 引擎信号]'))).toHaveLength(1);
    expect(events().some((event) => event['event'] === 'wake-retry')).toBe(false);
  });

  it('wake-prompt-carries-summary-points', async () => {
    await team();
    const id = await mail(JSON.stringify({ type: 'task-receipt', taskId: 't1', status: 'blocked', error: 'missing input' }), true);
    const captured: SpawnResumeOptions[] = [];
    const result = await attemptWake(req({ reason: 'report', receiptIds: [id], ticket: 'receipt pointer', urgent: true, spawn: fake(captured) }));
    expect(result.delivered).toBe('wake');
    expect(captured[0]?.prompt).toContain('status=blocked');
    expect(captured[0]?.prompt).toContain('missing input');
    expect(captured[0]?.prompt).toContain('xc_read');
    expect(captured[0]!.prompt.length).toBeLessThanOrEqual(4000);
    const prompt = buildWakePrompt({ teamId: 'default', recipientKey: 'lead', recipientSessionId: 'sid', wakeToken: 'token', receiptIds: [], bodyText: 'x'.repeat(5000), summaryText: 'summary' }, 4000);
    expect(prompt.length).toBeLessThanOrEqual(4000);
  });
});
