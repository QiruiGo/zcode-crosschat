/**
 * M4 hooks-and-face: plumbing shared by the three process hooks
 * (session-start / prompt-submit / stop).
 *
 * Responsibilities (DESIGN.md §7 M4): state-root resolution + hook output
 * JSON assembly + the M1 read paths the hooks reuse. Hooks import M1 ONLY
 * (no engine, no MCP — DESIGN.md §8.1 rule 1: M4 → M1).
 *
 * Hook process contract (verified this session against the zcode CLI bundle,
 * `_In` + `EMr` schema):
 * - stdin: one JSON object `{...run, agent_type, hook_event_name,
 *   permission_mode, session_id, transcript_path, ...}`; the runner writes it
 *   with `stdin.end(payload)` so reading to EOF always terminates. Empty or
 *   missing stdin is tolerated.
 * - env: `${CLAUDE_SESSION_ID}` and `${ZCODE_PROJECT_DIR}` are injected as
 *   environment variables too (diagnosing-hooks SKILL.md:35); env wins over
 *   stdin, process.cwd() is the last resort for the workspace.
 * - stdout: parsed against a STRICT per-event schema (extra keys fail
 *   validation). The top-level object recognizes `additionalContext`,
 *   `additional_context`, `continue`, `decision`, `hookSpecificOutput`,
 *   `reason`, `stopReason`, `suppressOutput`, `systemMessage`; SessionStart /
 *   UserPromptSubmit / Stop all push a top-level `additionalContext` into the
 *   conversation. We emit exactly `{"additionalContext": "..."}` — no other
 *   key, ever.
 * - exit codes: 0 = pass, 2 = block, anything else = error. These hooks are
 *   pull-path enhancements, never gates: they ALWAYS exit 0 and degrade to
 *   "no output" on any error (an engine.jsonl audit line keeps the failure
 *   observable, DESIGN.md §4.3).
 *
 * @module hooks/shared
 */
import { readFileSync } from 'node:fs';
import { isSameAbsolutePath, isUsableStateRootAnchor, resolveStateRootWithDiscovery, workspaceFromEnv, type StateRootVia } from '../core/paths.js';
import { readPeerStateRootAnchorSync } from '../core/peerdir.js';
import { readNames, namesBoundToSession, readSession, refreshSessionLastSeen } from '../core/registry.js';
import { isCurrentCompactTarget, readMailboxStrict, readUnreadMailbox, urgentFirst, markMailboxConsumed, markMailboxGuarded } from '../core/mailbox.js';
import { scanPeers } from '../core/peerregistry.js';
import { renderMailSummary, type MailSummary } from '../core/mail-summary.js';
import { withRegistryLock, withRegistryThenTeamLocks, withTeamLock, LockBusyError } from '../core/lock.js';
import { logEngineEvent, type EngineEvent } from '../core/log.js';
import { DEFAULT_TEAM_ID, type NameBindings, type SessionRecord, type TeamMember, type TeamMessage } from '../core/types.js';
import {
  provisionStaleAfterMsFromEnv,
  readTeam,
  readTeamForObservation,
  sweepStaleProvisioningLocked,
  writeTeam,
} from '../core/teamstate.js';
import {
  peerRootFromEnv as resolvePeerRoot,
  readPeerBaseRecord,
  refreshPeerBaseRecord as refreshBase,
  resolveStateRootAnchored,
  writePeerBaseRecord as writeBase,
} from '../core/peerdir.js';

/**
 * Registry-lock budget inside a hook. The hook runner kills hooks at 10 s
 * (hooks.json timeoutMs), so the default 15 s LOCK_WAIT_MS must never apply
 * here: on busy we skip the lastSeen refresh (harmless — the next prompt
 * refreshes again) instead of timing out the whole hook.
 */
export const HOOK_LOCK_WAIT_MS = 2_000;

const NO_NAMES: NameBindings = {};

/** Parsed hook stdin payload (keys observed in the runner, snake + camel). */
export interface HookStdin {
  raw: Record<string, unknown>;
  /** Best-effort string field accessor (snake_case first, camelCase fallback). */
  str(keySnake: string, keyCamel: string): string | undefined;
}

export interface HookContext {
  /** Session workspace directory. */
  workspace: string;
  /** Absolute `<workspace>/.crosschat`. */
  stateRoot: string;
  /**
   * v0.10.0（C1 / R1 / G-27）：本回合状态根解析走了哪条路（undefined = 旧构造面
   * 或测试替手，读作 `'bare'`）。{@link auditStateRootResolution} 据此决定是否落
   * `state-root-resolved` 审计——正常路径（裸拼且无漂移）零新增日志。
   */
  stateRootVia?: StateRootVia;
  /**
   * v0.10.8（-07）：true = 会话基记录里的状态根锚已失效，本回合回落到 G-27 发现
   * （锚仍在盘上，SessionStart 随后会重钉）。{@link auditStateRootResolution} 据此
   * 落 `state-root-anchor-stale`，每会话至多一条。
   */
  stateRootAnchorStale?: boolean;
  /** v0.10.8（-07）：失效锚的记录值（stateRootAnchorStale 时在场，审计用）。 */
  stateRootStaleAnchor?: string;
  /** Session id from CLAUDE_SESSION_ID env or stdin; undefined when absent. */
  sessionId: string | undefined;
  /** Hook event name (diagnostics only). */
  event: string;
}

/** Read and parse the hook stdin payload; undefined when unavailable. */
export function readStdinPayload(): HookStdin | undefined {
  // Interactive manual runs (TTY stdin) must not block on readFileSync(0).
  if (process.stdin.isTTY) return undefined;
  let text: string;
  try {
    text = readFileSync(0, 'utf8');
  } catch {
    return undefined;
  }
  const trimmed = text.trim();
  if (trimmed === '' || !trimmed.startsWith('{')) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const raw = value as Record<string, unknown>;
    return {
      raw,
      str(keySnake, keyCamel) {
        for (const key of [keySnake, keyCamel]) {
          const v = raw[key];
          if (typeof v === 'string' && v.trim() !== '') return v;
        }
        return undefined;
      },
    };
  } catch {
    return undefined;
  }
}

/**
 * Resolve the hook context: workspace + state root + session id.
 * Env first (the documented hook variables), stdin as fallback.
 *
 * v0.10.0（C1 / R1 / G-27）：状态根解析不再裸拼——工作区选定链不变（显式传入的
 * 工程目录环境变量优先级原样保留：ZCODE_PROJECT_DIR/CLAUDE_PROJECT_DIR → stdin
 * cwd → process.cwd()），但 `<workspace>/.crosschat` 改经
 * {@link resolveStateRootWithDiscovery}：向上 ≤12 层找既存协作根（最近祖先优先）、
 * 起点在 `.crosschat` 里时向内归一，找不到才裸拼（首启）。`workspace` 仍记当轮
 * 来源目录本身（会话记录 cwd / peer 基记录 cwd 的既有口径不动），只有 stateRoot
 * 归并到主根。
 */
export function resolveHookContext(event: string, stdin: HookStdin | undefined): HookContext {
  const env = process.env;
  const envWorkspace = env['ZCODE_PROJECT_DIR'] ?? env['CLAUDE_PROJECT_DIR'];
  const workspace = envWorkspace !== undefined && envWorkspace.trim() !== ''
    ? envWorkspace
    : stdin?.str('cwd', 'cwd') ?? workspaceFromEnv(env);
  const sessionId = env['CLAUDE_SESSION_ID']?.trim() || stdin?.str('session_id', 'sessionId');
  // v0.10.8（-07）：锚优先——会话基记录里有效锚 > G-27 发现 > 裸拼（peer 根按 env
  // 解析，与基记录写面同源）。三个钩子共用本函数，解析序与 MCP 两个入口一致。
  const resolution = resolveStateRootAnchored(workspace, sessionId, resolvePeerRoot(env));
  return {
    workspace,
    stateRoot: resolution.root,
    stateRootVia: resolution.via,
    ...(resolution.anchorStale
      ? { stateRootAnchorStale: true, ...(resolution.staleAnchor !== undefined ? { stateRootStaleAnchor: resolution.staleAnchor } : {}) }
      : {}),
    sessionId,
    event,
  };
}

/**
 * v0.10.8（-07）：`state-root-anchor-stale` 的**同进程复读节流**（进程内 Set）。
 *
 * 「每会话至多一条」的保证来源**不是**它——钩子每次调用都是独立进程，Set 留不住。
 * 真正的保证是**重钉**：第一个看到失效锚的钩子（SessionStart / UserPromptSubmit /
 * Stop 都会）在落审计后把锚重钉到本回合回落发现的结果（SessionStart 走
 * upsertPeerBaseRecord、另两个钩子走 refreshPeerBaseRecord，同为
 * mergedStateRootAnchor 的首写锚定口径），之后的钩子看到的是有效锚，自然不再落
 * 审计。本 Set 只挡同一进程内同一会话的复读（测试驱动的多回合钩子）。残余边界：
 * 回落结果本身无效（裸拼且目录未建）时重钉钉不实，失效期持续期间每个钩子进程
 * 各落一条——与 `state-root-drift` 的持续复读同族，如实反映会话失根。
 */
const anchorStaleReportedSessions = new Set<string>();

/**
 * v0.10.8（-07）：锚失效审计——`state-root-anchor-stale{anchor, root, sessionId}`
 * 落到本回合（回落后的）状态根的 engine.jsonl，**只读审计不写状态**（重钉由调用方
 * 在既有的基记录写入处做，不在本函数）。三个回合钩子共用：SessionStart 经
 * {@link auditStateRootResolution} 间接调用，UserPromptSubmit/Stop 直接调用。
 * 节流口径见 {@link anchorStaleReportedSessions} 的注释。
 */
export async function auditStateRootAnchorStale(
  ctx: HookContext,
  repin?: () => Promise<void>,
): Promise<void> {
  if (ctx.stateRootAnchorStale !== true || ctx.sessionId === undefined) return;
  if (anchorStaleReportedSessions.has(ctx.sessionId)) return;
  // 与重钉共用 registry 锁；第二个进程在锁内复读时已看到有效锚，不再重复披露。
  await withRegistryLock(ctx.stateRoot, async () => {
    const peerRoot = resolvePeerRoot(process.env);
    const anchor = readPeerStateRootAnchorSync(peerRoot, ctx.sessionId!);
    if (anchor !== undefined && isUsableStateRootAnchor(anchor)) return;
    anchorStaleReportedSessions.add(ctx.sessionId!);
    await logEngineEvent(ctx.stateRoot, {
      event: 'state-root-anchor-stale',
      ...(anchor !== undefined ? { anchor } : {}),
      root: ctx.stateRoot,
      sessionId: ctx.sessionId!,
    });
    if (repin !== undefined) await repin();
  }, { waitMs: 2_000 });
}

/**
 * v0.10.0（C2 / R1 / G-27）：状态根解析的**漂移可观测**——钩子回合边界落审计事件，
 * 让「某会话跑去别处起了根」在主根 engine.jsonl 里看得见（G-27 影响面第 3 条）。
 *
 * 两条事件（R1 建议修法 4）：
 * 1. `state-root-resolved{root, via}`：解析结果**不是**裸拼的 `<cwd>/.crosschat`
 *    时落（via = `ancestor` | `inside-root`；v0.10.8 -07 增 `anchored`——锚命中且
 *    与 cwd 派生根不一致，会话被锚拉回主根）——记录本次归并到了哪个主根、怎么归并的；
 * 2. `state-root-drift{registered, resolved}`：同一会话解析出的根与它**注册表记录
 *    里的根**（会话记录 cwd 经同一解析规则算出的根）不一致时再落——幻影根/换项目
 *    导致的根漂移由此显式化，而不是静默裂成两个根。漂移**持续期间每次 SessionStart
 *    复读**（只读审计不改记录）；另一端（幻影根）被清除后，记录 cwd 经同一规则
 *    归并回主根，事件自愈停止。
 *
 * v0.10.8（-07）新增第三条：`state-root-anchor-stale{anchor, root, sessionId}`——
 * 锚记录在场但已失效（目录被删/残缺），本回合回落 G-27 发现（经
 * {@link auditStateRootAnchorStale}，节流与「至多一条」的保证来源见其注释：
 * 第一个看到失效锚的钩子重钉，其余钩子看到有效锚）。
 *
 * 纪律：
 * - 正常路径（裸拼且无漂移）**零新增日志**；锚等值命中也不落 anchored（沿用发现
 *   口径，噪声面与 v0.10.7 一致）；
 * - 只读（不写注册表、不改任何状态）——刷新路径会在记录缺 cwd 时补写本回合
 *   workspace，故漂移审计必须排在会话记录刷新**之前**读旧值（调用方 session-start.ts
 *   已按此排序）；
 * - 尽力而为：任何 IO/解析失败只吞掉（观测面增强不许把钩子拖失败）。
 */
export async function auditStateRootResolution(ctx: HookContext, options: { skipAnchorStale?: boolean } = {}): Promise<void> {
  try {
    if (options.skipAnchorStale !== true) await auditStateRootAnchorStale(ctx);
    const via = ctx.stateRootVia ?? 'bare';
    if (via !== 'bare') {
      await logEngineEvent(ctx.stateRoot, {
        event: 'state-root-resolved',
        via,
        root: ctx.stateRoot,
        ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
      });
    }
    if (ctx.sessionId === undefined) return;
    const record = await readSession(ctx.stateRoot, ctx.sessionId).catch(() => undefined);
    if (record === undefined || typeof record.cwd !== 'string' || record.cwd.trim() === '') return;
    const registered = resolveStateRootWithDiscovery(record.cwd).root;
    if (isSameAbsolutePath(registered, ctx.stateRoot)) return;
    await logEngineEvent(ctx.stateRoot, {
      event: 'state-root-drift',
      registered,
      resolved: ctx.stateRoot,
      sessionId: ctx.sessionId,
    });
  } catch {
    // 漂移审计是观测面增强：失败静默（正常路径本来就不该有日志）。
  }
}

/** Emit the hook's context injection: exactly one strict-schema key. */
export function emitAdditionalContext(
  text: string,
  afterWrite?: () => Promise<void>,
  onWriteError?: (error: Error) => void,
): Promise<void> {
  const line = `${JSON.stringify({ additionalContext: text })}\n`;
  if (afterWrite === undefined) {
    process.stdout.write(line);
    return Promise.resolve();
  }
  // A successful write callback confirms stdout handoff, not host display.
  // Receipts run only afterwards; a failed/interrupted write stays retryable.
  return new Promise((resolve) => {
    const failed = (error: Error): void => {
      onWriteError?.(error);
      resolve();
    };
    try {
      process.stdout.write(line, (error) => {
        if (error !== undefined && error !== null) {
          failed(error);
          return;
        }
        void afterWrite().catch((ackError: unknown) => failed(ackError instanceof Error ? ackError : new Error(String(ackError)))).finally(resolve);
      });
    } catch (error) {
      failed(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Best-effort engine.jsonl audit line (log.ts already swallows IO errors). */
export async function logHookEvent(stateRoot: string, event: EngineEvent): Promise<void> {
  await logEngineEvent(stateRoot, event);
}

/**
 * Standard hook failure path: audit the error (engine.jsonl when the state
 * root is known, stderr preview otherwise) and let the hook degrade silently
 * — hooks are pull-path enhancements and must never fail the session.
 */
export async function auditHookFailure(
  stateRoot: string | undefined,
  hook: string,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  if (stateRoot !== undefined) {
    await logEngineEvent(stateRoot, { event: `hook-${hook}-error`, hook, error: message });
  } else {
    // No state root -> nowhere to audit; stderr is what the runner previews.
    process.stderr.write(`[zcode-crosschat] hook ${hook} failed: ${message}\n`);
  }
}

/**
 * Refresh the session record under the registry lock (DESIGN.md §2.3-1:
 * SessionStart writes/refreshes; UserPromptSubmit refreshes lastSeen on every
 * prompt). Busy lock or missing session id -> skip silently: losing one
 * refresh is harmless, timing out the hook is not.
 *
 * v0.5.3（安全对-1/a6 修复）：SessionStart 路径（ensureRegToken=true）会在记录缺
 * regToken 时铸造锚定令牌并随记录返回，调用方把它同步写进机器全局基记录并注入
 * 本会话上下文。锁忙（超 2s）时返回 undefined——本回合拿不到令牌就不注入，
 * 下次 SessionStart 再补，hook 永不因它失败。
 *
 * v0.9.4（A1）：`options.pid`（SessionStart 传入的宿主进程 pid）透传给
 * refreshSessionLastSeen——成员 pid 证据与 lastSeen/活性状态同一原子写落盘
 * （core/registry.ts / core/offline.ts 的 pid 判据）。undefined = 不写。
 */
export async function refreshSessionRegistration(
  stateRoot: string,
  sessionId: string,
  cwd: string,
  options: { ensureRegToken?: boolean; pid?: number; pluginVersion?: string } = {},
): Promise<SessionRecord | undefined> {
  let upserted: SessionRecord | undefined;
  await withRegistryLock(
    stateRoot,
    async () => {
      upserted = await refreshSessionLastSeen(stateRoot, sessionId, {
        cwd,
        ensureRegToken: options.ensureRegToken,
        ...(options.pid !== undefined ? { pid: options.pid } : {}),
        ...(options.pluginVersion !== undefined ? { pluginVersion: options.pluginVersion } : {}),
      });
    },
    { waitMs: HOOK_LOCK_WAIT_MS },
  );
  return upserted;
}

/**
 * Names currently bound to this session id: names.json is authoritative
 * (written by xc_register, M3 identity.ts), the session record's `boundName`
 * is a compatibility fallback for readers racing the binding write. A corrupt
 * names.json degrades to "no bindings" — hooks must not crash (§2.3-1).
 */
export async function boundNamesForSession(stateRoot: string, sessionId: string): Promise<string[]> {
  const [names, session] = await Promise.all([
    readNames(stateRoot).catch(() => NO_NAMES),
    readSession(stateRoot, sessionId).catch(() => undefined),
  ]);
  const bound = namesBoundToSession(names, sessionId);
  if (bound.length > 0) {
    const owned: string[] = [];
    for (const name of bound) {
      if (await boundNameStillOwned(stateRoot, sessionId, name, names)) owned.push(name);
    }
    return owned;
  }
  if (session?.boundName === undefined) return [];
  return await boundNameStillOwned(stateRoot, sessionId, session.boundName, names) ? [session.boundName] : [];
}

/** Shared active-owner predicate: failed and removed members never qualify. */
export function activeMemberOwnsSession(member: TeamMember, sessionId: string): boolean {
  return member.state !== 'removed' && member.state !== 'failed'
    && member.sessionId !== '' && member.sessionId === sessionId;
}

/** 04/C2：会话记录回退与盖章前共用的归属复验。 */
export async function boundNameStillOwned(
  stateRoot: string,
  sessionId: string,
  name: string,
  knownNames?: NameBindings,
): Promise<boolean> {
  if (sessionId.trim() === '') return false;
  let names: NameBindings;
  try {
    names = knownNames === undefined ? await readNames(stateRoot) : knownNames;
  } catch {
    return false;
  }
  let team;
  try {
    team = await readTeamForObservation(stateRoot, DEFAULT_TEAM_ID);
  } catch {
    return false;
  }
  const binding = names[name];
  if (binding !== undefined && binding.sessionId !== sessionId) return false;
  const member = team?.members.find((row) => row.key === name);
  return member !== undefined && activeMemberOwnsSession(member, sessionId);
}

export interface UnreadSummary {
  count: number;
  /** Distinct senders, newest-first order. */
  senders: string[];
  /** Newest-first unread messages (for callers that want previews). */
  messages: TeamMessage[];
  /**
   * v0.6（C1，DESIGN-V0.6.md §3.1 读取序 2）：urgent 未读数单列——钩子注入与
   * 预算排布据此可给 urgent 全文优先（计数口径 = urgent===true 的未读件）。
   */
  urgentCount: number;
}

/**
 * Read-only unread summary for the UserPromptSubmit injection. Pure read —
 * freshness adjudication/discarding stays the property of the MCP tool that
 * actually returns the mail to the model (DESIGN.md §2.8 xc_check_inbox), so
 * the hook count can over-count stale mail but never destroys anything.
 * Malformed JSONL lines are skipped + audited by the M1 reader.
 *
 * v0.6（C1，DESIGN-V0.6.md §3.1 读取序 2）：messages 改为 urgentFirst 排序
 * （urgent 在前、类内 ts 升序）——消费方按序渲染时 urgent 全文优先占预算；
 * senders 的「最新优先」口径不变（对全体未读按 ts 降序去重）。
 */
export async function unreadSummary(stateRoot: string, name: string): Promise<UnreadSummary> {
  const messages = urgentFirst(await readUnreadMailbox(stateRoot, DEFAULT_TEAM_ID, name));
  const senders: string[] = [];
  for (const message of [...messages].sort((a, b) => b.ts - a.ts)) {
    if (!senders.includes(message.from)) senders.push(message.from);
  }
  const urgentCount = messages.filter((message) => message.urgent === true).length;
  return { count: messages.length, senders, messages, urgentCount };
}

export class MailboxReadError extends Error {
  constructor(readonly mailboxName: string, cause: unknown) {
    super(`failed to read mailbox "${mailboxName}"`, { cause });
    this.name = 'MailboxReadError';
  }
}

export interface BoundUnreadCollection {
  names: string[];
  messages: TeamMessage[];
  history: TeamMessage[];
  team: Awaited<ReturnType<typeof readTeam>>;
  peers: Array<{ name: string; sessionId?: string }>;
}

/** Stop and UserPromptSubmit share this all-bindings, id-deduplicated collection. */
export async function collectBoundUnread(
  stateRoot: string,
  sessionId: string,
): Promise<BoundUnreadCollection> {
  const names = await boundNamesForSession(stateRoot, sessionId);
  const team = await readTeam(stateRoot, DEFAULT_TEAM_ID).catch(() => undefined);
  const boxes = await Promise.all(names.map(async (name) => {
    try {
      return { name, history: await readMailboxStrict(stateRoot, DEFAULT_TEAM_ID, name) };
    } catch (error) {
      throw new MailboxReadError(name, error);
    }
  }));
  const byId = new Map<string, TeamMessage>();
  for (const box of boxes) {
    for (const message of box.history) {
      if (message.readAt === undefined && message.discardedAt === undefined
        && isCurrentCompactTarget(team, message)) byId.set(message.id, message);
    }
  }
  const peers = await scanPeers(peerRootFromEnv()).then((scan) => scan.active
    .filter((record): record is typeof record & { name: string } => typeof record.name === 'string')
    .map((record) => ({ name: record.name, ...(record.sessionId !== null ? { sessionId: record.sessionId } : {}) })))
    .catch(() => []);
  return {
    names,
    messages: urgentFirst([...byId.values()]),
    history: boxes.flatMap((box) => box.history).filter((message) => isCurrentCompactTarget(team, message)),
    team,
    peers,
  };
}

/** Current bound names plus removed names whose durable SID still belongs to this session. */
export async function boundOrStoppedNamesForSession(stateRoot: string, sessionId: string): Promise<string[]> {
  if (sessionId.trim() === '') return [];
  const bound = await boundNamesForSession(stateRoot, sessionId);
  try {
    const [names, team] = await Promise.all([readNames(stateRoot), readTeam(stateRoot, DEFAULT_TEAM_ID)]);
    const stopped = Object.entries(names)
      .filter(([name, binding]) => binding.sessionId === sessionId && team?.members.some((member) =>
        member.key === name && member.state === 'removed' && member.sessionId === sessionId))
      .map(([name]) => name);
    return [...new Set([...bound, ...stopped])];
  } catch {
    return bound;
  }
}

/** Resolve the durable stop fact's explicit final-message whitelist; missing facts fail closed. */
export async function finalMessageIdsForStoppedMember(
  stateRoot: string,
  sessionId: string,
  agentKey: string,
): Promise<string[]> {
  if (sessionId.trim() === '' || agentKey.trim() === '') return [];
  try {
    return await withTeamLock(stateRoot, DEFAULT_TEAM_ID, async () => {
      const team = await readTeam(stateRoot, DEFAULT_TEAM_ID);
      const member = team?.members.find((row) => row.key === agentKey);
      if (member?.state !== 'removed' || member.sessionId === '' || member.sessionId !== sessionId) return [];
      const ids = (team?.stopNotices ?? [])
        .filter((fact) => fact.targetKey === agentKey && fact.targetSessionId === sessionId)
        .flatMap((fact) => [...fact.notices.map((notice) => notice.id), fact.shutdownMessageId])
        .filter((id) => id !== '');
      return [...new Set(ids)];
    }, { waitMs: HOOK_LOCK_WAIT_MS });
  } catch {
    return [];
  }
}

/** Collect only explicitly authorized final mail for removed members bound to this session. */
export async function readBoundStoppedMemberFinalMessages(
  stateRoot: string,
  sessionId: string,
  candidateNames: readonly string[],
): Promise<{ names: string[]; messages: TeamMessage[] }> {
  const team = await readTeam(stateRoot, DEFAULT_TEAM_ID).catch(() => undefined);
  const names = candidateNames.filter((name) => team?.members.some((member) =>
    member.key === name && member.state === 'removed' && member.sessionId !== '' && member.sessionId === sessionId));
  const messages: TeamMessage[] = [];
  for (const name of names) {
    const ids = await finalMessageIdsForStoppedMember(stateRoot, sessionId, name);
    messages.push(...(await readStoppedMemberFinalMessages(stateRoot, sessionId, name, ids))
      .filter((message) => message.guardAt === undefined));
  }
  return { names, messages };
}

/**
 * Record the one-time, non-blocking Stop stdout receipt of authorized final mail.
 * The caller invokes this only after the stdout write callback succeeds. There is
 * no host-display acknowledgement, so a crash before that callback may replay the
 * final mail. guardAt is a write receipt here: readAt/consumedAt stay untouched,
 * and the caller never turns these messages into a blocking delivery-guard set.
 */
export async function markStoppedMemberFinalMessagesShown(
  stateRoot: string,
  sessionId: string,
  agentKey: string,
  messageIds: readonly string[],
  now: number = Date.now(),
): Promise<void> {
  if (sessionId.trim() === '' || messageIds.length === 0) return;
  const requestedIds = new Set(messageIds);
  const allowedIds = new Set(await finalMessageIdsForStoppedMember(stateRoot, sessionId, agentKey));
  await withRegistryThenTeamLocks(stateRoot, DEFAULT_TEAM_ID, async () => {
    const team = await readTeam(stateRoot, DEFAULT_TEAM_ID);
    const member = team?.members.find((row) => row.key === agentKey);
    if (member?.state !== 'removed' || member.sessionId === '' || member.sessionId !== sessionId) return;
    const names = await readNames(stateRoot);
    const binding = names[agentKey];
    if (binding !== undefined && binding.sessionId !== sessionId) return;
    const ids = (await readMailboxStrict(stateRoot, DEFAULT_TEAM_ID, agentKey))
      .filter((message) => message.to === agentKey && requestedIds.has(message.id) && allowedIds.has(message.id))
      .map((message) => message.id);
    if (ids.length > 0) await markMailboxGuarded(stateRoot, DEFAULT_TEAM_ID, agentKey, ids, now);
  }, { waitMs: HOOK_LOCK_WAIT_MS });
}

/**
 * The only stopped-member mailbox read exception: the original stopped session
 * may read explicitly named final messages. Missing/empty/corrupt ownership
 * evidence and unlisted messages fail closed.
 */
export async function readStoppedMemberFinalMessages(
  stateRoot: string,
  sessionId: string,
  agentKey: string,
  messageIds?: readonly string[],
): Promise<TeamMessage[]> {
  if (sessionId.trim() === '') return [];
  const requestedIds = messageIds ?? await finalMessageIdsForStoppedMember(stateRoot, sessionId, agentKey);
  if (requestedIds.length === 0) return [];
  const requested = new Set(requestedIds);
  try {
    return await withRegistryThenTeamLocks(stateRoot, DEFAULT_TEAM_ID, async () => {
      const team = await readTeam(stateRoot, DEFAULT_TEAM_ID);
      const member = team?.members.find((row) => row.key === agentKey);
      if (member?.state !== 'removed' || member.sessionId === '' || member.sessionId !== sessionId) return [];
      const names = await readNames(stateRoot);
      const binding = names[agentKey];
      if (binding !== undefined && binding.sessionId !== sessionId) return [];
      return (await readMailboxStrict(stateRoot, DEFAULT_TEAM_ID, agentKey))
        .filter((message) => message.to === agentKey && requested.has(message.id));
    }, { waitMs: HOOK_LOCK_WAIT_MS });
  } catch {
    return [];
  }
}

/**
 * Recheck the collected mail under the registry/team locks. The returned
 * collection is the exact display/blocking set; consumption stamping is a
 * separate best-effort step used only by UserPromptSubmit. Lock/read failures
 * retain ordinary mail only for names whose ownership can still be read, and
 * always fail closed for unverifiable control envelopes.
 */
export async function confirmBoundUnread(
  stateRoot: string,
  sessionId: string,
  collection: BoundUnreadCollection,
  now: number = Date.now(),
  options: { consume?: boolean } = {},
): Promise<BoundUnreadCollection> {
  if (sessionId.trim() === '') return { ...collection, names: [], messages: [], history: [] };
  const requestedIds = new Set(collection.messages.map((message) => message.id));
  if (requestedIds.size === 0) {
    const names: string[] = [];
    for (const name of collection.names) {
      if (await boundNameStillOwned(stateRoot, sessionId, name)) names.push(name);
    }
    return { ...collection, names, messages: [], history: collection.history.filter((message) => names.includes(message.to)) };
  }
  const current = new Map<string, TeamMessage>();
  const currentHistory = new Map<string, TeamMessage[]>();
  const toConsume = new Map<string, TeamMessage[]>();
  const withoutControls = async (): Promise<BoundUnreadCollection> => {
    const ownedNames: string[] = [];
    const messages: TeamMessage[] = [];
    const history: TeamMessage[] = [];
    for (const name of collection.names) {
      if (!await boundNameStillOwned(stateRoot, sessionId, name)) continue;
      ownedNames.push(name);
      // Re-read each still-readable mailbox. If that also fails, only the
      // already successful locked snapshot can be used; never revive the
      // original collection or a mailbox that has not been verified at all.
      let rows: TeamMessage[];
      try {
        rows = await readMailboxStrict(stateRoot, DEFAULT_TEAM_ID, name);
      } catch {
        rows = currentHistory.get(name) ?? [];
      }
      const eligible = rows.filter((message) => message.to === name
        && message.readAt === undefined && message.discardedAt === undefined
        && message.compactTarget === undefined);
      messages.push(...eligible.filter((message) => requestedIds.has(message.id)));
      history.push(...eligible);
    }
    return { ...collection, team: undefined, names: ownedNames, messages, history };
  };
  let bindings: NameBindings;
  let team: BoundUnreadCollection['team'];
  let names: string[] = [];
  let stateUnreadable = false;
  try {
    await withRegistryThenTeamLocks(stateRoot, DEFAULT_TEAM_ID, async () => {
      try {
        team = await readTeam(stateRoot, DEFAULT_TEAM_ID);
        bindings = await readNames(stateRoot);
      } catch {
        stateUnreadable = true;
        return;
      }
      // Read every mailbox before stamping any of them, so a later read error
      // cannot leave a partially consumed batch with no corresponding output.
      for (const name of collection.names) {
        const binding = bindings[name];
        const member = team?.members.find((row) => row.key === name);
        if ((binding !== undefined && binding.sessionId !== sessionId)
          || member === undefined || !activeMemberOwnsSession(member, sessionId)) continue;
        names.push(name);
        const history = await readMailboxStrict(stateRoot, DEFAULT_TEAM_ID, name);
        currentHistory.set(name, history);
        const allowed = history
          .filter((message) => message.to === name && requestedIds.has(message.id)
            && message.readAt === undefined && message.discardedAt === undefined
            && isCurrentCompactTarget(team, message));
        if (allowed.length === 0) continue;
        for (const message of allowed) current.set(message.id, message);
        const unconsumed = allowed.filter((message) => message.consumedAt === undefined);
        if (unconsumed.length > 0) toConsume.set(name, unconsumed);
      }
      if (options.consume === true) {
        for (const [name, messages] of toConsume) {
          try {
            await markMailboxConsumed(stateRoot, DEFAULT_TEAM_ID, name, messages.map((message) => message.id), now);
          } catch {
            // Display eligibility is independent of best-effort receipt writes.
          }
        }
      }
    }, { waitMs: HOOK_LOCK_WAIT_MS });
  } catch {
    // Lock contention or unreadable state/mailbox: ordinary mail remains
    // actionable only where independent ownership reads still succeed; no
    // unverifiable compact control envelope may be shown.
    return withoutControls();
  }
  if (stateUnreadable) return { ...collection, names: [], messages: [], history: [] };
  const allowedIds = new Set(current.keys());
  return {
    ...collection,
    team,
    names,
    messages: collection.messages.filter((message) => allowedIds.has(message.id))
      .map((message) => current.get(message.id)!),
    history: names.flatMap((name) => currentHistory.get(name) ?? [])
      .filter((message) => names.includes(message.to) && message.discardedAt === undefined
        && isCurrentCompactTarget(team, message)),
  };
}

/** One summary call site policy for both hooks; rendering itself lives in core. */
export function summarizeBoundUnread(
  collection: BoundUnreadCollection,
  options: { twoStepAction?: boolean; messages?: readonly TeamMessage[]; stoppedNames?: readonly string[]; activeNames?: readonly string[] } = {},
): MailSummary {
  return renderMailSummary({
    messages: (options.messages ?? collection.messages).filter((message) => isCurrentCompactTarget(collection.team, message)),
    history: collection.history.filter((message) => isCurrentCompactTarget(collection.team, message)),
    ...(collection.team !== undefined ? { team: collection.team } : {}),
    peers: collection.peers,
    ...(options.twoStepAction === true ? { twoStepAction: true } : {}),
    ...(options.stoppedNames !== undefined ? { stoppedNames: options.stoppedNames } : {}),
    ...(options.activeNames !== undefined ? { activeNames: options.activeNames } : {}),
  });
}

/**
 * v0.9.1（G-12v3 机制 B）：hook 未读注入的**消费确认回写**（consumedAt，best-effort）。
 *
 * 语义：UserPromptSubmit 钩子把「你有 N 条未读」注入进成员回合 = 该会话**实际开跑
 * 并被知会**——不是 limbo（limbo 的生产形态是唤醒子进程在成员回合消费前死亡，钩子
 * 从未运行）。盖章（deliveredAt）与消费确认自此在数据面分离：limbo 降级 sweep 以
 * consumedAt 为放行判据（engine/wake.ts startWakeLifecycleWatch）。
 *
 * 纪律：团队锁 2s 预算（HOOK_LOCK_WAIT_MS）——锁忙即跳过（丢失一次回写无害：下回合
 * 再写；消息仍在未读态，钩子每回合重复提醒，不会丢）；无未读/全部已回写 → 不碰盘。
 * injectedIds 只取摘要输入集合（summary.groups 全部分组的消息）；锁内与当前未读再取交集，
 * 避免摘要生成之后新到、且不在摘要输入里的邮件被提前盖章。
 * readAt 不动（消费动作仍归 xc_read；本回写只证明「会话活着且被知会」）。
 *
 * @returns 本次回写的消息 id 数（0 = 无需回写或锁忙跳过）。
 */
export async function markInjectedConsumed(
  stateRoot: string,
  agentKey: string,
  injectedIds: readonly string[],
  now: number = Date.now(),
  options: { sessionId?: string } = {},
): Promise<number> {
  if (options.sessionId !== undefined && options.sessionId.trim() === '') return 0;
  try {
    const requestedIds = new Set(injectedIds);
    if (requestedIds.size === 0) return 0;
    let marked = 0;
    await withRegistryThenTeamLocks(
      stateRoot,
      DEFAULT_TEAM_ID,
      async () => {
        const team = await readTeam(stateRoot, DEFAULT_TEAM_ID);
        const member = team?.members.find((row) => row.key === agentKey);
        if (member === undefined || !activeMemberOwnsSession(member, options.sessionId ?? member.sessionId)) return;
        const expectedSid = options.sessionId ?? member.sessionId;
        const names = await readNames(stateRoot);
        const binding = names[agentKey];
        if (binding !== undefined && binding.sessionId !== expectedSid) return;
        const ids = (await readUnreadMailbox(stateRoot, DEFAULT_TEAM_ID, agentKey))
          .filter((m) => m.to === agentKey && m.consumedAt === undefined && requestedIds.has(m.id)
            && isCurrentCompactTarget(team, m))
          .map((m) => m.id);
        if (ids.length === 0) return;
        await markMailboxConsumed(stateRoot, DEFAULT_TEAM_ID, agentKey, ids, now);
        marked = ids.length;
      },
      { waitMs: HOOK_LOCK_WAIT_MS },
    );
    return marked;
  } catch {
    return 0; // 锁忙/IO：尽力而为（钩子永不因它失败）
  }
}

/**
 * v0.7.1（红队四番战 故障注-1 修复）：provisioning 超时清扫（钩子面）。
 *
 * 背景：建员欢迎回合的超时原只存在于 lead MCP server 进程的内存里——server
 * 中途死亡则成员 roster 永久卡 provisioning（无回执/无审计/占名额，红队 fi1）。
 * v0.7.1 起 deadline 随记录落盘（member-add Phase 1 写 `provisionDeadlineAt`），
 * 本函数让任一存活会话的 UserPromptSubmit 回合都能把过期记录清扫成 failed：
 *   锁内 read-modify-write（团队锁，HOOK_LOCK_WAIT_MS 预算；锁忙即跳过——
 *   丢失一次清扫无害，下回合再扫）+ engine.jsonl `member-provision-timeout` 审计。
 * 存量记录（无 deadline 字段）按 `provisionedAt/joinedAt + 超时口径` 现算兜底
 * （钩子进程无 userConfig env，用内置默认 300s + 60s 宽限——保守方向）。
 *
 * M4 → M1 纪律：只 import core（teamstate/lock/log），不碰 engine/MCP。
 * @returns 本次清扫掉的成员键（空 = 无可清扫或锁忙跳过）。
 */
export async function sweepStaleProvisioning(stateRoot: string): Promise<string[]> {
  const sweptKeys: string[] = [];
  try {
    await withTeamLock(
      stateRoot,
      DEFAULT_TEAM_ID,
      async () => {
        const team = await readTeam(stateRoot, DEFAULT_TEAM_ID);
        if (team === undefined) return;
        const swept = sweepStaleProvisioningLocked(team, Date.now(), provisionStaleAfterMsFromEnv(process.env));
        if (swept.length === 0) return;
        await writeTeam(stateRoot, team);
        for (const entry of swept) {
          sweptKeys.push(entry.key);
          await logEngineEvent(stateRoot, {
            event: 'member-provision-timeout',
            teamId: DEFAULT_TEAM_ID,
            name: entry.key,
            deadline: entry.deadline,
            via: 'hook',
          });
        }
      },
      { waitMs: HOOK_LOCK_WAIT_MS },
    );
  } catch (error) {
    // 锁忙：跳过本次清扫（下回合再试），不当错误上抛。
    if (error instanceof LockBusyError) return [];
    throw error;
  }
  return sweptKeys;
}

/**
 * v0.3：机器全局 peer 根目录（FEASIBILITY-V0.3 §1.2：ZCODE_PLUGIN_DATA 在钩子进程
 * 与 MCP server 进程都存在，且是用户级绝对路径 ⇒ 跨工作区可见）。
 */
export function peerRootFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return resolvePeerRoot(env);
}

/**
 * v0.3：钩子载荷里的权限档（CC 的 bypass/prompting 类）。
 * 实测载荷含 permission_mode 与 mode 两个键（"yolo"），这里取其一并映射：
 * yolo（或等价跳权限配置）→ bypass；其余 → prompting；取不到 → undefined
 * （收方档类未知时按 mode-unknown 暂存，fail-closed，CC H() 的 R()===null 分支）。
 */
export function readHookPermissionMode(stdin: HookStdin | undefined): 'bypass' | 'prompting' | undefined {
  const raw = stdin?.str('permission_mode', 'mode') ?? stdin?.str('mode', 'mode');
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'yolo' || v === 'bypass' || v === 'acceptEdits') return 'bypass';
  return 'prompting';
}

/** v0.3：写机器全局 peer 基记录（薄封装，落盘逻辑在 core/peerdir.ts）。
 *  v0.5.3（a6/a8）：记录形状放宽到含锚定令牌 regToken 与队内绑定标记 boundName。
 *  v0.10.8（-07）：形状同步含状态根锚 stateRoot（生产写面走 upsert 的首写锚定，
 *  本直写封装仅供测试种子等整记录落盘场景）。 */
export async function writePeerBaseRecord(
  root: string,
  record: {
    sessionId: string;
    cwd: string;
    permissionMode?: 'bypass' | 'prompting';
    source: string | null;
    startedAt: number;
    lastSeen: number;
    regToken?: string;
    boundName?: string;
    stateRoot?: string;
  },
): Promise<void> {
  await writeBase(root, record);
}

/** v0.5.3（a6/a8）：读机器全局 peer 基记录（SessionStart 合并既有令牌/绑定标记用）。 */
export { readPeerBaseRecord };

/**
 * v0.3：刷新基记录的档类与 lastSeen（UserPromptSubmit 每次调用）。
 * 会话中途改权限模式时，自动档判定吃的是本回合的档类而不是 SessionStart 快照。
 * v0.10.8（-07）：patch 增可选 `stateRoot`（锚重钉面，首写锚定合并——见
 * core/peerdir.ts refreshPeerBaseRecord 注释；本薄封装透传）。
 */
export async function refreshPeerBaseRecord(
  root: string,
  sessionId: string,
  patch: { permissionMode?: 'bypass' | 'prompting'; lastSeen: number; stateRoot?: string },
): Promise<void> {
  await refreshBase(root, sessionId, patch);
}
