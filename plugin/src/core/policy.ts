/**
 * W5 security core: per-team inbound message policy + held mailbox +
 * the xc_inbound_review core (DESIGN-V0.2.md §7.4-I4, G6 closure).
 *
 * Policy model (CC crossSessionInbound = accept/hold/refuse,
 * doc-cross-session-messaging.html):
 * - `accept` (default): chat messages flow to the main mailbox as in v0.1.0;
 * - `hold`: chat messages are appended to `inbox/<key>.held.jsonl` — a separate
 *   file the hooks and wake prompts never read (they only read the main
 *   mailbox, v0.1.0 mechanism unchanged), pending xc_inbound_review;
 * - `refuse`: the message never enters the target mailbox; the SENDER's
 *   mailbox receives a whitelisted `{type:"delivery-refused"}` receipt frame.
 *
 * Scope discipline: the policy governs CHAT frames ONLY. Protocol frames
 * (task-assignment / task-receipt / idle-notification / unblock-notice /
 * shutdown-request / delivery-refused) are engine-mediated and capability-
 * tokened — refusing them would cut the collaboration loop, so they are
 * always exempt (§7.4-I4). Whitelist enforcement itself lives in mailbox.ts.
 *
 * Files owned here (core/paths.ts is a no-change file in v0.2, §9.1 — the
 * policy/held layouts are defined at this single point):
 *   teams/<teamId>/policy.json          {"mode": "accept"|"hold"|"refuse"}
 *   teams/<teamId>/inbox/<key>.held.jsonl
 *
 * Lock contract: appendHeldMessage is an O_APPEND write (mailbox discipline);
 * accept/discard Hheld rewrite the held file and appendHeldMessage touches the
 * main mailbox — both MUST run under the team lock (mcp/guards.ts enforces).
 * Policy reads are lockless (rename-atomic whole-file writes, §2.7-5)；文件
 * 不存在才继续读取 env/缺省值，损坏或不可读一律隔离并审计（fail-closed）。
 *
 * @module core/policy
 */
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripLeadingBom, writeFileAtomic } from './atomic.js';
import { appendJsonl, readJsonl, type MalformedLine } from './jsonl.js';
import { appendMailboxLocked, readMailboxStrict } from './mailbox.js';
import { logEngineEvent, type EngineEvent } from './log.js';
import { sanitizeKey } from './sanitize.js';
import { isRecord, isStatusRenderableTeamMessage, type TeamMessage } from './types.js';

/** Inbound policy modes (CC crossSessionInbound; §7.4-I4). */
export type InboundMode = 'accept' | 'hold' | 'refuse';
export const INBOUND_MODES: readonly InboundMode[] = ['accept', 'hold', 'refuse'];
export const DEFAULT_INBOUND_MODE: InboundMode = 'accept';

// ---------------------------------------------------------------------------
// On-disk paths (single definition point; core/paths.ts unchanged in v0.2)
// ---------------------------------------------------------------------------

/** teams/<teamId>/policy.json — the whole policy record for one team. */
export function policyFile(stateRoot: string, teamId: string): string {
  return join(stateRoot, 'teams', teamId, 'policy.json');
}

/** teams/<teamId>/inbox/<agentKey>.held.jsonl — the held (quarantine) queue. */
export function heldInboxFile(stateRoot: string, teamId: string, agentKey: string): string {
  return join(stateRoot, 'teams', teamId, 'inbox', `${sanitizeKey(agentKey)}.held.jsonl`);
}

// ---------------------------------------------------------------------------
// Mode resolution: policy.json > XC_INBOUND_MODE env > default
// ---------------------------------------------------------------------------

/** 判断一个未知值是否属于入站三态。 */
function isInboundMode(value: unknown): value is InboundMode {
  return typeof value === 'string' && (INBOUND_MODES as readonly string[]).includes(value);
}

/** 插件清单声明的入站模式占位符（唯一字面量；未展开时视为未设置）。 */
export const INBOUND_MODE_PLACEHOLDER = '${user_config.inbound_mode}';

type InboundEnvValue =
  | { state: 'unset' }
  | { state: 'valid'; mode: InboundMode }
  | { state: 'invalid'; raw: string };

/** 与 peer 的未设判定对齐；合法枚举仍保持队内原有的大小写敏感与精确匹配。
 *  模板豁免只认清单声明的完整占位符（逐字一致，允许首尾空白）；其它模板、
 *  空字段与缺括号的畸形写法一律按非法值隔离。 */
function classifyInboundEnv(raw: string | undefined | null): InboundEnvValue {
  if (raw === undefined || raw === null) return { state: 'unset' };
  const value = raw.trim();
  if (value === '' || value.toLowerCase() === 'unset' || value === INBOUND_MODE_PLACEHOLDER) {
    return { state: 'unset' };
  }
  return isInboundMode(raw) ? { state: 'valid', mode: raw } : { state: 'invalid', raw };
}

/** 诊断面展示规则：去首尾空白后不超过 16 个码点且只含字母、数字、连字符、
 *  下划线、点，才原样展示；其余只披露码点数，绝不落原文。 */
const POLICY_RAW_MAX_SAFE_CODE_POINTS = 16;
const POLICY_RAW_SAFE_RE = /^[A-Za-z0-9._-]*$/;

function policyRaw(value: string): string {
  const trimmed = value.trim();
  const codePoints = Array.from(trimmed).length;
  if (codePoints <= POLICY_RAW_MAX_SAFE_CODE_POINTS && POLICY_RAW_SAFE_RE.test(trimmed)) {
    return trimmed;
  }
  return `<redacted: ${codePoints} chars>`;
}

/** 环境变量未设时用缺省值；显式非法值隔离，绝不静默放行。 */
export function inboundModeFromEnv(raw: string | undefined | null): InboundMode {
  const classified = classifyInboundEnv(raw);
  if (classified.state === 'unset') return DEFAULT_INBOUND_MODE;
  return classified.state === 'valid' ? classified.mode : 'hold';
}

/** 校验一个已解析的策略值；不是合法模式记录时返回 undefined。 */
export function coerceInboundPolicy(value: unknown): InboundMode | undefined {
  if (!isRecord(value)) return undefined;
  const mode = value['mode'];
  return isInboundMode(mode) ? mode : undefined;
}

/** 非法配置的机器可读原因。 */
export type InboundPolicyReason = 'not-an-enum-value' | 'not-a-mode-record' | 'unreadable';

export interface InboundPolicyResolution {
  mode: InboundMode;
  /** Where the mode came from (audit/diagnostics). */
  source: 'policy' | 'env' | 'default';
  /** 非法配置的机器可读原因；仅异常分支携带。 */
  reason?: InboundPolicyReason;
  /** 非法配置的诊断展示值（短安全值原样，其余 `<redacted: N chars>`）；env 非法与策略文件损坏分支携带，不可读时不带。 */
  raw?: string;
}

/** `policy-invalid` 审计写入模式：`always` 每次解析都写；`non-accept` 仅解析结果不是
 *  `accept` 时写；`never` 不写。 */
export type InboundPolicyAuditMode = 'always' | 'non-accept' | 'never';

/**
 * 解析一个团队的队内入站模式（无锁读取）：
 * 1. policy.json 存在且合法时以文件为准；
 * 2. 文件不存在时才读取 XC_INBOUND_MODE；
 * 3. env 也未设时用缺省 accept。
 * 显式非法 env、损坏或不可读的 policy.json 一律 hold。
 *
 * `audit` 控制 `policy-invalid` 审计的写入时机：`always`（默认，裁决入口用）每次解析都写；
 * `non-accept`（守卫已裁决放行后的内核二次读取用）仅在本次解析结果不是 `accept` 时写——
 * 若两次读取之间策略文件损坏或改判导致隔离，照常写该次隔离对应的审计；
 * `never`（快照读取用）不写，避免每次快照刷新追加审计。
 */
export async function readInboundPolicy(
  stateRoot: string,
  teamId: string,
  env: NodeJS.ProcessEnv = process.env,
  audit: InboundPolicyAuditMode = 'always',
): Promise<InboundPolicyResolution> {
  const envValue = classifyInboundEnv(env['XC_INBOUND_MODE']);
  const pending: EngineEvent[] = [];
  const queueInvalidEnv = (shadowedBy?: 'policy'): void => {
    if (envValue.state !== 'invalid') return;
    pending.push({
      event: 'policy-invalid',
      teamId,
      source: 'env',
      reason: 'not-an-enum-value',
      raw: policyRaw(envValue.raw),
      ...(shadowedBy === undefined ? {} : { shadowedBy }),
    });
  };
  const finish = async (resolution: InboundPolicyResolution): Promise<InboundPolicyResolution> => {
    const write = audit === 'always' || (audit === 'non-accept' && resolution.mode !== 'accept');
    if (write) {
      for (const event of pending) await logEngineEvent(stateRoot, event);
    }
    return resolution;
  };

  let raw: string;
  try {
    raw = await readFile(policyFile(stateRoot, teamId), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // 不可读策略按隔离处理；审计原因后不再回落 env，非法 env 同样留痕。
      pending.push({
        event: 'policy-invalid', teamId, source: 'policy', reason: 'unreadable', error: String(error),
      });
      queueInvalidEnv('policy');
      return finish({ mode: 'hold', source: 'policy', reason: 'unreadable' });
    }
    if (envValue.state === 'unset') return finish({ mode: DEFAULT_INBOUND_MODE, source: 'default' });
    if (envValue.state === 'invalid') {
      queueInvalidEnv();
      return finish({ mode: 'hold', source: 'env', reason: 'not-an-enum-value', raw: policyRaw(envValue.raw) });
    }
    return finish({
      mode: envValue.mode,
      source: envValue.mode === DEFAULT_INBOUND_MODE ? 'default' : 'env',
    });
  }
  try {
    const parsed = coerceInboundPolicy(JSON.parse(stripLeadingBom(raw)));
    if (parsed !== undefined) {
      // 文件仍是最终胜者，但非法 env 不能因短路而永久不可诊断。
      queueInvalidEnv('policy');
      return finish({ mode: parsed, source: 'policy' });
    }
  } catch {
    /* 损坏文件统一走下方审计与隔离分支 */
  }
  pending.push({
    event: 'policy-invalid', teamId, source: 'policy', reason: 'not-a-mode-record', raw: policyRaw(raw),
  });
  queueInvalidEnv('policy');
  return finish({ mode: 'hold', source: 'policy', reason: 'not-a-mode-record', raw: policyRaw(raw) });
}

export interface InboundHoldReceipt {
  /** 追加到隔离回执文本末尾的修复指引；正常 hold（无异常原因）为空串。 */
  hint: string;
  /** 回执附加字段：异常隔离带 policyReason，有诊断展示值（见 policyRaw 规则）时再带 policyRaw。 */
  details: { policyReason?: InboundPolicyReason; policyRaw?: string };
}

/**
 * 入站策略隔离回执的提示文案与结构化字段（guards.ts 与 tools-relay.ts 共用）。
 * 任何异常隔离都带 policyReason；policyRaw 只在有诊断展示值时带（非法 env、
 * 损坏策略文件，均按 policyRaw 规则处理），不可读时不带。修复指引按来源给，不含绝对路径。
 */
export function inboundHoldReceipt(policy: InboundPolicyResolution): InboundHoldReceipt {
  switch (policy.reason) {
    case 'not-an-enum-value':
      return {
        hint: ` XC_INBOUND_MODE only accepts accept/hold/refuse; received ${JSON.stringify(policy.raw ?? "")}. `
          + "Fix the setting or use xc_review accept.",
        details: { policyReason: policy.reason, policyRaw: policy.raw },
      };
    case 'not-a-mode-record':
      return {
        hint: " Policy file policy.json is not a valid mode record: change it to "
          + '{"mode":"accept"}, {"mode":"hold"} or {"mode":"refuse"}, or delete the file; '
          + "use xc_review to accept or discard held messages.",
        details: {
          policyReason: policy.reason,
          ...(policy.raw === undefined ? {} : { policyRaw: policy.raw }),
        },
      };
    case 'unreadable':
      return {
        hint: " Policy file policy.json could not be read: check its permissions or delete the file; "
          + "use xc_review to accept or discard held messages.",
        details: { policyReason: policy.reason },
      };
    default:
      return { hint: "", details: {} };
  }
}

/** Persist the team policy record (whole-file atomic; caller locks if racing). */
export async function writeInboundPolicy(
  stateRoot: string,
  teamId: string,
  mode: InboundMode,
): Promise<void> {
  const file = policyFile(stateRoot, teamId);
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify({ mode }, null, 2));
}

// ---------------------------------------------------------------------------
// Held mailbox (quarantine queue): JSONL, same tolerance rules as the inbox
// ---------------------------------------------------------------------------

/** Append one message to the held queue (O_APPEND; cross-process safe). */
export async function appendHeldMessage(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  message: TeamMessage,
): Promise<void> {
  await appendJsonl(heldInboxFile(stateRoot, teamId, agentKey), [JSON.stringify(message)]);
}

/**
 * Read the whole held queue, oldest first. Held messages are a REVIEW queue:
 * no freshness adjudication here (the reviewer decides; once accepted into the
 * main mailbox, isCurrentMail adjudicates as usual). Malformed lines are
 * skipped and audited before the read returns (deterministic for callers).
 */
export async function readHeldMessages(
  stateRoot: string,
  teamId: string,
  agentKey: string,
): Promise<TeamMessage[]> {
  const result = await readHeldMessagesQuiet(stateRoot, teamId, agentKey);
  for (const line of result.malformed) {
    await logEngineEvent(stateRoot, { event: 'malformed-line', file: heldInboxFile(stateRoot, teamId, agentKey), lineNo: line.lineNo, error: line.error });
  }
  return result.messages;
}

/** Observation-only held read: report malformed rows to the caller instead of auditing them. */
export async function readHeldMessagesQuiet(
  stateRoot: string,
  teamId: string,
  agentKey: string,
): Promise<{ messages: TeamMessage[]; malformed: MalformedLine[] }> {
  const file = heldInboxFile(stateRoot, teamId, agentKey);
  const malformed: MalformedLine[] = [];
  // Legacy held rows may spell unset optional stamps as null. Normalize only
  // those stamps so metadata outside TeamMessage (notably steer) survives accept.
  const messages = await readJsonl<TeamMessage>(
    file,
    (value): value is TeamMessage => isStatusRenderableTeamMessage(value),
    (line) => malformed.push(line),
  );
  return {
    messages: messages.map((message) => ({
      ...message,
      deliveryClaimedAt: message.deliveryClaimedAt ?? undefined,
      deliveredAt: message.deliveredAt ?? undefined,
      consumedAt: message.consumedAt ?? undefined,
      readAt: message.readAt ?? undefined,
      discardedAt: message.discardedAt ?? undefined,
    })),
    malformed,
  };
}

/**
 * Move held messages (ids; empty = all) into the recipient's MAIN mailbox.
 * Caller holds the team lock (appends to inbox/<key>.jsonl + rewrites held).
 * @returns the messages that were moved (in held order).
 */
export async function acceptHeldMessages(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  ids: readonly string[],
  now: number = Date.now(),
): Promise<TeamMessage[]> {
  const held = await readHeldMessages(stateRoot, teamId, agentKey);
  const selected = ids.length === 0 ? held : held.filter((m) => ids.includes(m.id));
  if (selected.length === 0) return [];
  const movedIds = new Set(selected.map((m) => m.id));
  const committedIds: string[] = [];
  try {
    // Strictly re-read the main mailbox under the team lock: an append followed
    // by a crash before held cleanup is recovered as the same accepted message.
    const main = await readMailboxStrict(stateRoot, teamId, agentKey);
    for (const message of selected) {
      const existing = main.filter((entry) => entry.id === message.id);
      if (existing.length > 1) {
        throw new Error(`held message ${message.id} conflicts with duplicate mailbox ids`);
      }
      if (existing.length === 1) {
        if (existing[0]!.content !== message.content || existing[0]!.to !== message.to) {
          throw new Error(`held message ${message.id} conflicts with different mailbox content`);
        }
        committedIds.push(message.id);
        continue;
      }
      // 入主邮箱的时机=审阅者放行：此刻盖 deliveredAt/readAt 语义保持 v0.1.0 惯例——
      // deliveredAt 盖 now（进入主邮箱=一次真实投递），readAt 留给收件人消费。
      await appendMailboxLocked(stateRoot, teamId, agentKey, {
        ...message,
        deliveredAt: message.deliveredAt ?? now,
        deliveryClaimedAt: undefined,
      });
      committedIds.push(message.id);
    }
    await rewriteHeldFile(stateRoot, teamId, agentKey, (m) => !movedIds.has(m.id));
  } catch (error) {
    const detail = String(error instanceof Error ? error.message : error);
    throw new Error(`${detail}; committed mailbox ids: ${committedIds.join(",") || "none"}; held copies retained for retry`);
  }
  return selected;
}

/**
 * Drop held messages (ids; empty = all) from the queue without delivering.
 * Caller holds the team lock (rewrites the held file).
 * @returns the messages that were dropped.
 */
export async function discardHeldMessages(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  ids: readonly string[],
): Promise<TeamMessage[]> {
  const held = await readHeldMessages(stateRoot, teamId, agentKey);
  const selected = ids.length === 0 ? held : held.filter((m) => ids.includes(m.id));
  if (selected.length === 0) return [];
  const droppedIds = new Set(selected.map((m) => m.id));
  await rewriteHeldFile(stateRoot, teamId, agentKey, (m) => !droppedIds.has(m.id));
  return selected;
}

/** Rewrite raw held lines, removing only renderable messages rejected by keep (atomic write). */
async function rewriteHeldFile(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  keep: (message: TeamMessage) => boolean,
): Promise<void> {
  const file = heldInboxFile(stateRoot, teamId, agentKey);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  // Never feed the observational filter's output back to disk: malformed or
  // non-renderable rows must survive a targeted accept/discard verbatim.
  const kept = raw.split('\n').filter((rawLine) => {
    const line = stripLeadingBom(rawLine);
    if (line.trim() === '') return true;
    try {
      const value: unknown = JSON.parse(line);
      return !isStatusRenderableTeamMessage(value) || keep(value);
    } catch {
      return true;
    }
  });
  if (kept.every((line) => line.trim() === '')) {
    // 空队列直接删除文件：主邮箱/钩子路径从未见过它，删除无副作用。
    try {
      await unlink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, kept.join('\n'));
}
