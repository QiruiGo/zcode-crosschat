/**
 * M4 hooks-and-face: UserPromptSubmit hook — lastSeen refresh + inbox pull.
 *
 * v0.2 behavior（DESIGN.md §2.3-1、§7 M4）：刷新 registry/sessions/<sid>.json 的
 * lastSeen；有未读队内邮件时用 additionalContext 提示「有 N 条未读，先 xc_read({scope:"inbox"})」。
 *
 * v0.3 增量（DESIGN-V0.3.md §7.1 面 A、§6.2 档类新鲜度）：
 * - 跨会话 peer 消息的信封注入：排空机器全局 peers/queue/<sid>.jsonl，把每条渲染成
 *   <crosschat-peer-message> 信封块（含标签外的归因尾注）。
 * - 顺带刷新 peers/base/<sid>.json 的 permissionMode（载荷现成）。
 * - **一次调用一次输出**：队内提示与 peer 信封块合并成一段文本后 emit 一次。
 *
 * v0.8.0 增量（A1，DESIGN-V0.8.md §3.5）：检查点提醒——平台无 PreCompact 钩子，
 * 压缩防护是「一键 /xc-checkpoint + 本钩子轻量提醒」两级降级。判据（有活跃任务 ∧
 * 距上次检查点 >30min ∧ 30min 内没提醒过 ∧ 未设 XC_CHECKPOINT_NUDGE=0）在
 * core/checkpoint.ts 的纯函数里，钩子只取数/判据/拼一行；读路径无锁、失败只审计。
 *
 * v0.9.1 增量（G-14，方案 §二 组B）：队内未读提示升级为**回合开始强提醒**——
 * 未读>0 或任务板有 completed 未接力项时，注入置顶的阻塞式提醒块（未读条数、
 * xc_read 指令、「本回合已开始」的事实、平台只能注入不能否决工具调用的边界声明）。
 * 判据全从落盘真源现算，消费后自然消失（= 重复注入直到消费）；详见
 * {@link renderTurnStartReminder} 的三条硬口径。
 *
 * v0.9.2 增量（A3，方案 §二 组A）：**回合开始事故摘要**——自上一回合（registry 的
 * `lastTurnTs`）至今的成员死亡 / limbo 降级 / 唤醒失败计数，注入置顶块。看门狗
 * （engine/watchdog.ts）只在 lead 的 MCP server 存活期间推得住；本块是它未覆盖时
 * 的最后保险（只要还有人开回合就看得见）。无事故零注入；计数真源与文案属主
 * core/incidents.ts。
 *
 * v0.10.0 增量（组 D / R4）：**后台回合进行中**提示——有成员正被无头唤醒跑回合时
 * （引擎事件判据，core/teamstate.ts headlessTurnMembers，与 xc_overview 三视图同源），
 * 在回合开始提示里加一句「后台回合进行中：<名字列表>」。只列其他成员；无人有后台
 * 回合则零注入。
 *
 * Build entry: dist/hooks/prompt-submit.mjs (scripts/build.mjs).
 */
import {
  auditHookFailure,
  auditStateRootAnchorStale,
  boundOrStoppedNamesForSession,
  emitAdditionalContext,
  logHookEvent,
  peerRootFromEnv,
  readHookPermissionMode,
  readStdinPayload,
  refreshPeerBaseRecord,
  refreshSessionRegistration,
  resolveHookContext,
  sweepStaleProvisioning,
  collectBoundUnread,
  confirmBoundUnread,
  summarizeBoundUnread,
} from './shared.js';
// v0.9.2（A3）：回合开始事故摘要——计数真源与文案属主 core/incidents.ts（M1），
// 「上一回合开始时刻」读自 registry 的会话记录（lastTurnTs，core/registry.ts 写）。
import { readIncidentsSince, renderIncidentSummary } from '../core/incidents.js';
import { readSession } from '../core/registry.js';
import { recoverPeerInbox } from '../mcp/peer-inbox.js';
import { preparePeerInjection } from '../mcp/peer-inject-pending.js';
import { peerInjectionBudget } from '../mcp/peer-inject.js';
import { confirmPeerQueuePending } from '../core/peermsg.js';
import { uservoiceWrite } from '../core/uservoice.js';
import { isInterruptOrSteer } from '../core/mailbox.js';
// v0.9.1（G-14）：回合开始强提醒的「已完成未接力」判据（纯函数属主 core/teamstate.ts，M1）
// 与任务板读取——M4 → M1 纪律不变（不碰 engine/MCP）。
import { DEFAULT_TEAM_ID } from '../core/types.js';
import { clearHeadlessTurnMarker, collectPendingUser, renderPendingUserPointer } from '../core/attention.js';
import { headlessTurnMembers, readTeam, unrelayedCompletedTasks } from '../core/teamstate.js';
// v0.8.0（A1，DESIGN-V0.8.md §3.5）：检查点提醒（判据/取数/文案属主 core/checkpoint.ts）。
// v0.9.8（组 O C1）：同族增「上下文体积提醒」三件套（判据四态/取数/文案，
// 与 checkpoint 提醒共用 .nudge 节流标记——30min 合计最多一条）。
import {
  checkpointNudgeDecision,
  checkpointNudgeState,
  contextNudgeDecision,
  readContextSize,
  renderCheckpointNudgeLine,
  renderContextNudgeLine,
  writeNudgeMarker,
} from '../core/checkpoint.js';

async function main(): Promise<void> {
  const stdin = readStdinPayload();
  const sessionId = process.env['CLAUDE_SESSION_ID']?.trim() || stdin?.str('session_id', 'sessionId');
  if (sessionId === undefined) return;
  const ctx = resolveHookContext('UserPromptSubmit', stdin);

  // v0.9.2（A3）：**先**取上一回合的开始时刻（registry 的 lastTurnTs）——下面的
  // refreshSessionRegistration 会把 lastTurnTs 盖成本回合的新值，事故窗口
  // 「自上次回合至今」因此由读取次序天然保证，不依赖任何内存状态。
  // 取不到（存量会话首回合 / 读盘失败）→ 无窗口 → 零注入（不回归、不虚报）。
  let previousTurnTs: number | undefined;
  if (ctx.sessionId !== undefined) {
    try {
      previousTurnTs = (await readSession(ctx.stateRoot, ctx.sessionId))?.lastTurnTs;
    } catch {
      previousTurnTs = undefined; // 读盘失败：观测面不为难
    }
  }

  if (ctx.sessionId !== undefined) {
    try {
      await refreshSessionRegistration(ctx.stateRoot, ctx.sessionId, ctx.workspace);
    } catch (error) {
      await auditHookFailure(ctx.stateRoot, 'prompt-submit-refresh', error);
    }
  }

  if (ctx.sessionId === undefined) return;

  // --- v0.7.1（红队四番战 故障注-1）：provisioning 超时清扫（钩子面）---
  // lead 的 MCP server 中途死亡时，建员欢迎回合的超时只存在于那个进程的内存里
  // （红队 fi1：成员永久卡 provisioning、无回执、无审计、还占名额）。v0.7.1 起
  // deadline 随 provisioning 记录落盘，任一存活会话的回合（本钩子）都能把过期
  // 记录清扫成 failed + 审计。best-effort：锁忙（2s 预算）跳过，下回合再扫；
  // 任何失败只审计不阻断（钩子永不失败会话）。
  try {
    await sweepStaleProvisioning(ctx.stateRoot);
  } catch (error) {
    await auditHookFailure(ctx.stateRoot, 'prompt-submit-provision-sweep', error);
  }

  const blocks: string[] = [];
  const hookBudget = peerInjectionBudget(process.env);
  let interruptBanner: string | undefined;
  let peerAck: (() => Promise<void>) | undefined;
  let peerWriteError: ((error: Error) => void) | undefined;

  // --- v0.3：跨会话 peer 信封注入（面 A：保证路径）---
  try {
    const root = peerRootFromEnv(process.env);
    // 档类刷新：会话中途改权限模式时，自动档判定不吃陈旧快照。
    const mode = readHookPermissionMode(stdin);
    // v0.10.8（-07）：锚失效时的**重钉面**——与 SessionStart 同一首写锚定口径带上
    // 本回合解析根（既有锚有效则合并不动；失效才重钉到回落发现的结果）。第一个
    // 看到失效锚的钩子先落 state-root-anchor-stale 再重钉，之后的钩子看到有效锚，
    // 一个失效期每会话只有一条。审计只读，重钉走既有的基记录写入原语。
    try {
      if (ctx.stateRootAnchorStale === true) {
        await auditStateRootAnchorStale(ctx, async () => {
          await refreshPeerBaseRecord(root, ctx.sessionId!, {
            ...(mode !== undefined ? { permissionMode: mode } : {}),
            lastSeen: Date.now(),
            stateRoot: ctx.stateRoot,
          });
        });
      } else if (mode !== undefined) {
        await refreshPeerBaseRecord(root, ctx.sessionId, {
          permissionMode: mode,
          lastSeen: Date.now(),
        });
      }
    } catch (error) {
      // 基记录刷新只是尽力而为的活性/档类元数据，失败不阻断后续排空与注入。
      await auditHookFailure(ctx.stateRoot, 'prompt-submit-peer-base-refresh', error);
    }
    // v0.5（R-12）：记录本轮用户原始提示（盖章链第一步；失败只审计不阻断）。
    // V-4 未确认项：载荷中用户提示文本的键名现有代码未读取过——首项实验落键名审计，取不到不写记录。
    try {
      const promptText = stdin?.str('prompt', 'prompt') ?? stdin?.str('user_prompt', 'userPrompt');
      if (promptText !== undefined) {
        await uservoiceWrite(root, ctx.sessionId, promptText, Date.now());
      } else {
        await logHookEvent(ctx.stateRoot, {
          event: 'hook-uservoice-no-prompt',
          sessionId: ctx.sessionId,
          keys: Object.keys(stdin?.raw ?? {}).sort(),
        });
      }
    } catch (error) {
      await auditHookFailure(ctx.stateRoot, 'uservoice-write', error);
    }
    await recoverPeerInbox({ stateRoot: ctx.stateRoot, workspace: ctx.workspace, env: process.env }, root, ctx.sessionId);
    const budget = hookBudget;
    const injected = await preparePeerInjection(root, ctx.sessionId, 20, budget);
    if (injected.items.length > 0) {
      const { items, layout, leftover, pendingFile, msgIds } = injected;
      if (layout.blocks.length > 0) {
        blocks.push(layout.blocks.join('\n\n'));    // ★推入外层 string[]——emitAdditionalContext 的唯一出口
        peerAck = async () => {
          if (pendingFile !== undefined) await confirmPeerQueuePending(root, ctx.sessionId!, pendingFile, msgIds);
          await logHookEvent(ctx.stateRoot, {
            event: 'inject-budget',
            face: 'A',
            budget: budget.total,
            truncatedCount: layout.truncatedCount,
            totalChars: layout.totalChars,
          });
          await logHookEvent(ctx.stateRoot, {
            event: 'hook-peer-inbound',
            sessionId: ctx.sessionId,
            count: items.length,
            from: items.map((i) => i.from),
            leftover,
          });
        };
        peerWriteError = (error) => { void auditHookFailure(ctx.stateRoot, 'prompt-submit-peer-write', error); };
      }
    }
  } catch (error) {
    await auditHookFailure(ctx.stateRoot, 'prompt-submit-peer-inbound', error);
  }

  // --- v0.10.4: all bound mailboxes, one deduplicated summary renderer ---
  let names: string[] = [];
  try {
    names = await boundOrStoppedNamesForSession(ctx.stateRoot, ctx.sessionId!);
  } catch (error) {
    await auditHookFailure(ctx.stateRoot, 'prompt-submit-names', error);
  }
  if (names.length > 0) {
    try {
      const collected = await collectBoundUnread(ctx.stateRoot, ctx.sessionId!);
      const collection = await confirmBoundUnread(ctx.stateRoot, ctx.sessionId!, collected, Date.now(), { consume: true });
      const ownedNames = collection.names;
      // Removed members' final mail belongs exclusively to the one-time Stop
      // display; PromptSubmit must not replay it on every turn.
      names = ownedNames;
      const summary = summarizeBoundUnread(collection);
      let unrelayed: Array<{ id: string; title: string }> = [];
      if (collection.team !== undefined) unrelayed = unrelayedCompletedTasks(collection.team, summary.groups.flatMap((group) => group.messages));
      if (summary.count > 0 || unrelayed.length > 0) {
        const handoff = unrelayed.length > 0
          ? `\n另有 ${unrelayed.length} 个已完成任务尚未被你接力：${unrelayed.map((task) => `${task.id}「${task.title}」`).join('、')}。`
          : '';
        if (ownedNames.length > 0) {
          blocks.unshift(summary.text + handoff);
          if (summary.text.startsWith('⛔')) {
            const [banner, ...rest] = summary.text.split('\n');
            interruptBanner = banner;
            blocks[0] = rest.join('\n') + handoff;
          }
        }
        await logHookEvent(ctx.stateRoot, {
          event: 'hook-prompt-submit-unread',
          sessionId: ctx.sessionId,
          names: collection.names,
          unread: summary.count,
          urgent: summary.urgentCount,
          mustProcess: summary.mustProcessCount,
          interrupt: summary.groups.flatMap((group) => group.messages).filter(isInterruptOrSteer).length,
          interruptSenders: [...new Set(summary.groups.flatMap((group) => group.messages).filter(isInterruptOrSteer).map((message) => message.from))],
          unrelayedCompleted: unrelayed.map((task) => task.id),
        });
        if (summary.text.startsWith('⛔')) {
          await logHookEvent(ctx.stateRoot, {
            event: 'hook-prompt-submit-interrupt',
            sessionId: ctx.sessionId,
            names: collection.names,
            interrupt: summary.groups.flatMap((group) => group.messages).filter(isInterruptOrSteer).length,
            senders: [...new Set(summary.groups.flatMap((group) => group.messages).filter(isInterruptOrSteer).map((message) => message.from))],
            unread: summary.count,
          });
        }
      }
    } catch (error) {
      await auditHookFailure(ctx.stateRoot, 'prompt-submit-inbox', error);
    }
  }

  // --- v0.8.0（A1，DESIGN-V0.8.md §3.5）：检查点提醒（无 PreCompact 的降级替代）---
  // 判据（core/checkpoint.ts 纯函数，负例在 core/checkpoint.test.ts 逐条覆盖）：
  // XC_CHECKPOINT_NUDGE=0 关；无活跃任务不提醒；距上次检查点 ≤30min 不提醒；
  // 距上次提醒 ≤30min 不提醒（每 agent 30min 最多一次）；其余才注入。
  // 读路径无锁（与 unreadSummary 同纪律：纯读、不判定新鲜度、不丢弃）；
  // agentKey 沿用未读提醒的现成机制（boundNamesForSession 取 names[0]）——取不到
  // （未注册会话）就没有「我的任务/我的检查点目录」可言，不提醒。
  // 任何异常只审计不阻断（钩子永不失败会话）。
  if (names.length > 0) {
    const agentKey = names[0]!;
    try {
      const now = Date.now();
      const decision = checkpointNudgeDecision({
        env: process.env,
        ...(await checkpointNudgeState(ctx.stateRoot, agentKey, process.env, now)),
        now,
      });
      if (decision.nudge) {
        // 先把本回合记进节流标记（best-effort）再注入：标记写失败仍注入（提醒比记账重要）。
        try {
          await writeNudgeMarker(ctx.stateRoot, agentKey, now);
        } catch (error) {
          await auditHookFailure(ctx.stateRoot, 'checkpoint-nudge-marker-failed', error);
        }
        blocks.push(renderCheckpointNudgeLine(decision.ageMin));
        await logHookEvent(ctx.stateRoot, {
          event: 'hook-checkpoint-nudge',
          sessionId: ctx.sessionId,
          agentKey,
          reason: decision.reason,
          ...(decision.ageMin !== undefined ? { ageMin: decision.ageMin } : {}),
        });
      }
    } catch (error) {
      await auditHookFailure(ctx.stateRoot, 'prompt-submit-checkpoint-nudge', error);
    }
  }

  // --- v0.9.8（组 O C1）：上下文体积提醒（回合提醒面；48-v098 验收 lane「互通与面板」
  //     实测确认此前该面零注入，方案要求「超阈值在 xc_overview(status) 与回合提醒中
  //     各给一条」，故补上钩子这一处）---
  // 判据四态（core/checkpoint.ts contextNudgeDecision）：disabled（XC_CONTEXT_NUDGE=0）/
  // below-threshold（两维度都在阈值内——**正常不打扰**）/ rate-limited（超阈值但 30min
  // 内已提醒过）/ emit。节流与上面的 checkpoint 提醒**共用 .nudge 标记**：谁先写，
  // 另一方 30min 内不出（两类「该去 checkpoint」的建议不叠加刷屏）。
  // 取数口径诚实边界：插件读不到宿主模型上下文，测的是该会话花名册键对应邮箱的
  // 字节+条数积压（唯一可测信号）——文案不假装测到模型窗口。
  // agentKey 同样沿用 names[0]（未注册会话没有「我的邮箱」，不提醒）。
  // 任何异常只审计不阻断（钩子永不失败会话）。
  if (names.length > 0) {
    const agentKey = names[0]!;
    try {
      const now = Date.now();
      const sample = await readContextSize(ctx.stateRoot, agentKey);
      const decision = contextNudgeDecision({
        env: process.env,
        bytes: sample.bytes,
        messages: sample.messages,
        lastNudgeAt: (await checkpointNudgeState(ctx.stateRoot, agentKey, process.env, now)).lastNudgeAt,
        now,
      });
      if (decision.nudge) {
        // 与 checkpoint 提醒同一个节流标记：先写后注入（写失败仍注入——提醒比记账重要）。
        try {
          await writeNudgeMarker(ctx.stateRoot, agentKey, now);
        } catch (error) {
          await auditHookFailure(ctx.stateRoot, 'context-nudge-marker-failed', error);
        }
        blocks.push(renderContextNudgeLine(sample));
        await logHookEvent(ctx.stateRoot, {
          event: 'hook-context-nudge',
          sessionId: ctx.sessionId,
          agentKey,
          reason: decision.reason,
          bytes: decision.bytes,
          messages: decision.messages,
          ...(decision.over !== undefined ? { over: decision.over } : {}),
        });
      }
    } catch (error) {
      await auditHookFailure(ctx.stateRoot, 'prompt-submit-context-nudge', error);
    }
  }

  // --- v0.9.2（A3，方案 §二 组A）：回合开始**事故摘要**（看门狗未覆盖时的最后保险）---
  // 判据：自上一回合（registry lastTurnTs）至今，engine.jsonl 里有成员死亡 / limbo
  // 降级 / 唤醒失败三类事件 → 注入置顶块（计数 + 点名 + 处置指引 + 平台边界声明）。
  // **无事故零注入**：三个计数全 0（或无窗口可言）→ 不产块——数据即收口条件，与
  // G-14 未读提醒同口径，不回归 v0.8.1 的零块 stdout 契约。
  // 置顶：unshift 在未读强提醒之后执行 ⇒ 最终次序为「事故摘要 → 未读提醒 → peer
  // 信封 → 检查点提醒」——先让会话知道「有人死了/有消息降级/有唤醒失败」，再谈消费。
  // 任何异常只审计不阻断（钩子永不失败会话）。
  if (previousTurnTs !== undefined) {
    try {
      const counts = await readIncidentsSince(ctx.stateRoot, previousTurnTs);
      if (counts.total > 0) {
        blocks.unshift(renderIncidentSummary(counts, Date.now()));
        await logHookEvent(ctx.stateRoot, {
          event: 'hook-prompt-submit-incidents',
          sessionId: ctx.sessionId,
          since: previousTurnTs,
          memberDead: counts.memberDead,
          limboDowngraded: counts.limboDowngraded,
          wakeFailed: counts.wakeFailed,
          deadMembers: counts.deadMembers,
        });
      }
    } catch (error) {
      await auditHookFailure(ctx.stateRoot, 'prompt-submit-incident-summary', error);
    }
  }

  // --- v0.10.0（组 D / R4）：**后台回合进行中**提示（桌面看得见谁在被无头唤醒跑回合）---
  // 判据与 xc_overview team/panel/status 三视图同一函数（core/teamstate.ts
  // headlessTurnMembers）：只看引擎事件（session-running 晚于 session-idle 且其间
  // 有过 wake），注册表自述活性不参与（G-12/G-24 已实证不可信）。
  // 只加一句提示：列**其他**成员（本会话自己的后台回合不进列表——钩子就跑在该回合里），
  // 无人有后台回合则零注入（数据即收口条件，同 A3/G-14 口径）。
  // 任何异常只审计不阻断（钩子永不失败会话）。
  // The same engine-event判定 drives both the background banner and attention:
  // a user prompt in a non-headless interval takes ownership back from a stale marker.
  let selfHeadless = false;
  try {
    const team = await readTeam(ctx.stateRoot, DEFAULT_TEAM_ID);
    if (team !== undefined) {
      const headless = await headlessTurnMembers(ctx.stateRoot, team);
      const self = team.members.find((member) => member.sessionId === ctx.sessionId);
      selfHeadless = self !== undefined && headless.get(self.key)?.sessionId === ctx.sessionId;
      const others = names.length > 0 ? [...headless.keys()].filter((key) => key !== names[0]) : [];
      if (others.length > 0) {
        blocks.push(
          `[zcode-crosschat] 后台回合进行中：${others.join('、')}`
          + '（这些成员正被无头唤醒跑回合——引擎事件判定；给他们派单/发消息前先看 xc_overview 看板，避免双路并发）',
        );
        await logHookEvent(ctx.stateRoot, {
          event: 'hook-prompt-submit-headless-turn',
          sessionId: ctx.sessionId,
          name: names[0],
          headlessMembers: others,
        });
      }
    }
  } catch (error) {
    await auditHookFailure(ctx.stateRoot, 'prompt-submit-headless-turn', error);
  }

  if (interruptBanner !== undefined) blocks.unshift(interruptBanner);

  // The attention pointer is advisory: drop it before any established block when
  // the combined injection would exceed the receiver's declared budget.
  try {
    if (!selfHeadless) {
      clearHeadlessTurnMarker(ctx.stateRoot, ctx.sessionId!);
      const pendingUser = await collectPendingUser(ctx.stateRoot, Date.now());
      const pointer = renderPendingUserPointer(pendingUser);
      const used = blocks.join("\n\n").length;
      if (pendingUser.count > 0 && used + (used > 0 ? 2 : 0) + pointer.length <= hookBudget.total) {
        blocks.push(pointer);
      }
    }
  } catch (error) {
    await auditHookFailure(ctx.stateRoot, 'prompt-submit-attention', error);
  }

  // 一次 emit、一次输出（stdout 严格单键单行，hooks/shared.ts 契约）。
  // v0.8.1（29 红队 C1-B03 修复）：零注入块时也输出一行 JSON（additionalContext=""）
  // ——§14.2/§11.3 的 stdout 契约是「恰一行 JSON、恰一个 additionalContext 键」，
  // 旧实现零块时 stdout 为空串（连 JSON.parse 都失败），形状随内容有无而变；
  // 空串 additionalContext 对宿主是无注入语义（strict schema 认可该键的字符串值），
  // 形状却恒定可解析。stop 钩子「零 stdout」是另一事件的既有契约，不随本改动。
  emitAdditionalContext(blocks.join("\n\n"), peerAck, peerWriteError);
}

main().catch(async (error: unknown) => {
  // Final guard: a hook must never exit non-zero (would mark the run failed).
  const stdin = readStdinPayload();
  const ctx = resolveHookContext('UserPromptSubmit', stdin);
  await auditHookFailure(ctx.stateRoot, 'prompt-submit', error);
});
