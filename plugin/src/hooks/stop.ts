/**
 * Stop: v0.10.4 delivery guard plus the original probe/snapshot refresh.
 * Only unguarded must-process mail blocks; blocking never marks the session idle.
 * The session turn lock closes the read/decide/idle handoff with attemptWake.
 */
import { refreshSnapshot } from '../core/snapshot.js';
import { markSessionIdle } from '../core/registry.js';
import { markMailboxGuarded } from '../core/mailbox.js';
import { compactStopReasonWithDisplay, mustProcessMessage } from '../core/mail-summary.js';
import { DEFAULT_TEAM_ID } from '../core/types.js';
import { SessionTurnBusyError, withSessionTurnLock, withTeamLock } from '../core/lock.js';
import {
  auditHookFailure,
  auditStateRootAnchorStale,
  boundOrStoppedNamesForSession,
  boundNameStillOwned,
  collectBoundUnread,
  emitAdditionalContext,
  HOOK_LOCK_WAIT_MS,
  logHookEvent,
  MailboxReadError,
  markStoppedMemberFinalMessagesShown,
  peerRootFromEnv,
  readStdinPayload,
  readBoundStoppedMemberFinalMessages,
  refreshPeerBaseRecord,
  resolveHookContext,
  summarizeBoundUnread,
} from './shared.js';

async function blockForReadFailure(stateRoot: string, sessionId: string, error: unknown): Promise<void> {
  await auditHookFailure(stateRoot, 'stop-mailbox-read', error);
  await logHookEvent(stateRoot, {
    event: 'stop-guard-block', sessionId, messageIds: [], guardRecorded: false,
  });
  const detail = error instanceof MailboxReadError && error.cause instanceof Error
    ? `（${error.cause.message}）` : '';
  process.stdout.write(`${JSON.stringify({
    decision: 'block', reason: `邮箱读取失败，无法确认须处理消息${detail}；请用 xc_read 核对。`,
  })}\n`);
}

/** Write one strict hook response; stdout handoff is not a host-display ack. */
async function writeStopResponse(stateRoot: string, payload: Record<string, unknown>, afterWrite?: () => Promise<void>): Promise<void> {
  const line = `${JSON.stringify(payload)}\n`;
  const failed = async (error: Error): Promise<void> => {
    await auditHookFailure(stateRoot, 'stop-stdout-write', error).catch(() => {});
  };
  await new Promise<void>((resolve) => {
    const complete = (error?: Error | null): void => {
      if (error !== undefined && error !== null) {
        void failed(error).finally(resolve);
        return;
      }
      if (afterWrite === undefined) {
        resolve();
        return;
      }
      void afterWrite().catch((ackError: unknown) => failed(ackError instanceof Error ? ackError : new Error(String(ackError)))).finally(resolve);
    };
    try {
      process.stdout.write(line, complete);
    } catch (error) {
      complete(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function recordStoppedFinalDisplay(
  stateRoot: string,
  sessionId: string,
  stopped: { names: string[]; messages: Array<{ id: string; to: string }> },
): Promise<void> {
  for (const name of stopped.names) {
    try {
      await markStoppedMemberFinalMessagesShown(stateRoot, sessionId, name,
        stopped.messages.filter((message) => message.to === name).map((message) => message.id));
    } catch (error) {
      await auditHookFailure(stateRoot, 'stop-stopped-final-display', error);
    }
  }
  await logHookEvent(stateRoot, {
    event: 'stop-stopped-final-displayed',
    sessionId,
    messageIds: stopped.messages.map((message) => message.id),
  });
}

export async function runStopHook(): Promise<void> {
  const stdin = readStdinPayload();
  const sessionId = process.env['CLAUDE_SESSION_ID']?.trim() || stdin?.str('session_id', 'sessionId');
  if (sessionId === undefined) return;
  const ctx = resolveHookContext('Stop', stdin);
  await logHookEvent(ctx.stateRoot, {
    event: 'hook-stop-probe',
    sessionId: ctx.sessionId ?? null,
    note: 'v0.10.4 delivery guard',
  });

  // v0.10.8（-07）：锚失效时的**重钉面**（与 SessionStart/UserPromptSubmit 同一首写
  // 锚定口径）——本钩子原本不刷基记录，只有看到失效锚才写这一笔：先落只读审计
  // state-root-anchor-stale，再把锚重钉到本回合回落发现的结果（refreshPeerBaseRecord
  // 的合并保证既有有效锚不动）。之后的钩子看到有效锚，一个失效期每会话只有一条。
  // best-effort：任何失败只审计不阻断（钩子永不失败会话）。
  if (ctx.stateRootAnchorStale === true) {
    try {
      await auditStateRootAnchorStale(ctx, async () => {
        await refreshPeerBaseRecord(peerRootFromEnv(process.env), ctx.sessionId!, {
          lastSeen: Date.now(),
          stateRoot: ctx.stateRoot,
        });
      });
    } catch (error) {
      await auditHookFailure(ctx.stateRoot, 'stop-anchor-reanchor', error);
    }
  }

  // Binding is resolved only from this hook payload's session id. No parent lookup.
  // Resolve it before taking the turn lock: an unbound subagent must stay silent,
  // not turn lock contention into a mailbox-read block.
  const boundNames = await boundOrStoppedNamesForSession(ctx.stateRoot, sessionId);
  if (boundNames.length === 0) {
    try {
      await markSessionIdle(ctx.stateRoot, sessionId, { waitMs: HOOK_LOCK_WAIT_MS, idleReason: "stop" });
    } catch (error) {
      await auditHookFailure(ctx.stateRoot, 'stop-liveness', error);
    }
    return;
  }
  try {
    await withSessionTurnLock(ctx.stateRoot, sessionId, async () => {
      const collected = await collectBoundUnread(ctx.stateRoot, sessionId);
      const ownedNames: string[] = [];
      for (const name of collected.names) {
        if (await boundNameStillOwned(ctx.stateRoot, sessionId, name)) ownedNames.push(name);
      }
      const stopped = await readBoundStoppedMemberFinalMessages(
        ctx.stateRoot, sessionId, boundNames.filter((name) => !collected.names.includes(name)),
      );
      const visibleNames = [...ownedNames, ...stopped.names];
      if (visibleNames.length === 0) {
        try {
          await markSessionIdle(ctx.stateRoot, sessionId, { waitMs: HOOK_LOCK_WAIT_MS, idleReason: "stop" });
        } catch (error) {
          await auditHookFailure(ctx.stateRoot, 'stop-liveness', error);
        }
        return;
      }
      const collection: typeof collected = {
        ...collected,
        names: visibleNames,
        messages: [...collected.messages.filter((message) => ownedNames.includes(message.to)), ...stopped.messages],
        history: [...collected.history.filter((message) => ownedNames.includes(message.to)), ...stopped.messages],
      };
      if (collection.names.length === 0) {
        try {
          await markSessionIdle(ctx.stateRoot, sessionId, { waitMs: HOOK_LOCK_WAIT_MS, idleReason: "stop" });
        } catch (error) {
          await auditHookFailure(ctx.stateRoot, 'stop-liveness', error);
        }
        return;
      }
      const blocking = collected.messages.filter((message) =>
        ownedNames.includes(message.to) && mustProcessMessage(message) && message.guardAt === undefined);
      const summaryOptions = { twoStepAction: true, stoppedNames: stopped.names, activeNames: ownedNames };
      if (blocking.length === 0) {
        if (stopped.messages.length > 0) {
          const stoppedSummary = summarizeBoundUnread(collection, {
            ...summaryOptions,
            messages: stopped.messages,
          });
          const displayedIds = new Set(stoppedSummary.renderedLines.map((line) => line.id));
          const displayed = stopped.messages.filter((message) => displayedIds.has(message.id));
          await emitAdditionalContext(stoppedSummary.text, async () => {
            await recordStoppedFinalDisplay(ctx.stateRoot, sessionId, { ...stopped, messages: displayed });
          }, (error) => { void auditHookFailure(ctx.stateRoot, 'stop-stopped-final-display', error); });
        } else if (collection.messages.length > 0) {
          emitAdditionalContext(summarizeBoundUnread(collection).text);
        }
        try {
          await markSessionIdle(ctx.stateRoot, sessionId, { waitMs: HOOK_LOCK_WAIT_MS, idleReason: "stop" });
        } catch (error) {
          await auditHookFailure(ctx.stateRoot, 'stop-liveness', error);
        }
        await refreshSnapshot(ctx.stateRoot);
        return;
      }

      // Counts and source context cover all unread mail; only guardAt selection
      // is restricted to the currently blocking subset.
      const summary = summarizeBoundUnread(collection, summaryOptions);
      let guardRecorded = true;
      try {
        await withTeamLock(ctx.stateRoot, DEFAULT_TEAM_ID, async () => {
          const byMailbox = new Map<string, string[]>();
          for (const message of blocking) {
            const ids = byMailbox.get(message.to) ?? [];
            ids.push(message.id);
            byMailbox.set(message.to, ids);
          }
          for (const [name, ids] of byMailbox) {
            if (await boundNameStillOwned(ctx.stateRoot, sessionId, name)) {
              await markMailboxGuarded(ctx.stateRoot, DEFAULT_TEAM_ID, name, ids);
            }
          }
        }, { waitMs: HOOK_LOCK_WAIT_MS });
      } catch (error) {
        guardRecorded = false;
        await auditHookFailure(ctx.stateRoot, 'stop-guardat-write', error);
      }
      const compact = compactStopReasonWithDisplay(summary.text, summary.renderedLines,
        stopped.messages.map((message) => message.id));
      const displayedIds = new Set(compact.messageIds);
      const displayed = stopped.messages.filter((message) => displayedIds.has(message.id));
      await writeStopResponse(ctx.stateRoot, { decision: 'block', reason: compact.text }, async () => {
        if (displayed.length > 0) {
          await recordStoppedFinalDisplay(ctx.stateRoot, sessionId, { ...stopped, messages: displayed });
        }
        await logHookEvent(ctx.stateRoot, {
          event: 'stop-guard-block',
          sessionId,
          messageIds: blocking.map((message) => message.id),
          threadKeys: summary.groups.map((group) => group.key),
          guardRecorded,
        });
      });
    });
  } catch (error) {
    if (error instanceof MailboxReadError) {
      await blockForReadFailure(ctx.stateRoot, sessionId, error);
      return;
    }
    if (error instanceof SessionTurnBusyError) {
      await blockForReadFailure(ctx.stateRoot, sessionId, error);
      return;
    }
    throw error;
  }
}

export async function runStopHookGuarded(): Promise<void> {
  try {
    await runStopHook();
  } catch (error: unknown) {
    const stdin = readStdinPayload();
    const ctx = resolveHookContext('Stop', stdin);
    await auditHookFailure(ctx.stateRoot, 'stop', error);
  }
}

void runStopHookGuarded();
