/**
 * W1 peer-registry: machine-global peer root resolution + every peer path builder.
 *
 * Layout (DESIGN-V0.3.md §3.1):
 *
 *   ${ZCODE_PLUGIN_DATA}/peers/
 *   ├── sessions/<pid>.json          ← peer 注册记录（文件名即 pid）
 *   ├── keys/<pid>.<sha256(sock)>.key← 传输令牌发布文件
 *   ├── base/<sessionId>.json        ← 钩子写的会话基记录（档类真源）
 *   ├── inbox/<sessionId>.jsonl      ← 传输级收件箱（退化投递目标）
 *   ├── queue/<sessionId>.jsonl      ← 投递级队列（过闸后，模型可见）
 *   ├── held/<sessionId>/<msgId>.json← hold 隔离区
 *   ├── uservoice/<sid>.json        ← 钩子写的用户原话记录（盖章链，DESIGN-V0.5 §4.3）
 *   ├── messages/<msgId>.json       ← 消息全文 store（接收入队即幂等落盘，R-21 经 F-3）
 *   └── logs/peer.jsonl              ← 跨会话域审计
 *
 * 根目录解析优先级（§3.1）：`XC_MESSAGING_DIR` > `ZCODE_PLUGIN_DATA` + `/peers`
 * > `~/.zcode/cli/plugins/data/<pluginId>@<marketplace>/peers`。
 *
 * 本模块只管「路径 + 基记录 IO」；记录的 schema、扫描、活性判定、清扫、名字占用
 * 在 peerregistry.ts（§10.1 所有权表）。
 *
 * @module core/peerdir
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { writeFileAtomic, stripLeadingBom } from './atomic.js';
import { isSameAbsolutePath, isUsableStateRootAnchor, resolveStateRootWithDiscovery, type StateRootVia } from './paths.js';

/** Peer 根目录名（挂在插件数据目录下）。 */
export const PEER_ROOT_DIR_NAME = 'peers';

/** 本插件的默认插件 id（回退路径用；marketplace 名见 marketplace.json）。 */
export const PEER_DEFAULT_PLUGIN_ID = 'zcode-crosschat';
/** 本插件的默认 marketplace 名（回退路径用）。 */
export const PEER_DEFAULT_MARKETPLACE = 'dev-zcode-crosschat';

/**
 * 机器全局 peer 根目录（DESIGN-V0.3 §3.1）。
 *
 * - `XC_MESSAGING_DIR`：显式覆盖（用户自定的绝对路径，SPEC R-1）。
 * - `ZCODE_PLUGIN_DATA`：插件数据目录（实测在 MCP server 进程与钩子进程都存在，
 *   FEASIBILITY-V0.3 §1.2），peer 根 = 其下的 `peers/`。
 * - 回退：`~/.zcode/cli/plugins/data/<pluginId>@<marketplace>/peers`。
 *
 * 该根目录跨工作区可见——这是「跨会话」轴的构造性前提（SPEC R-1）。
 */
export function peerRootFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['XC_MESSAGING_DIR'];
  if (typeof override === 'string' && override.trim() !== '') return resolve(override.trim());
  const pluginData = env['ZCODE_PLUGIN_DATA'];
  if (typeof pluginData === 'string' && pluginData.trim() !== '') {
    return join(resolve(pluginData.trim()), PEER_ROOT_DIR_NAME);
  }
  const pluginId = env['ZCODE_PLUGIN_ID']?.trim() || PEER_DEFAULT_PLUGIN_ID;
  return join(
    homedir(),
    '.zcode',
    'cli',
    'plugins',
    'data',
    `${pluginId}@${PEER_DEFAULT_MARKETPLACE}`,
    PEER_ROOT_DIR_NAME,
  );
}

// ---------------------------------------------------------------------------
// 路径构造（§3.1 布局）
// ---------------------------------------------------------------------------

/** `sessions/`：peer 注册记录目录。 */
export function peerSessionsDir(root: string): string {
  return join(root, 'sessions');
}

/** `sessions/<pid>.json`：单个 peer 的注册记录（文件名即 pid）。 */
export function peerRecordFile(root: string, pid: number): string {
  return join(peerSessionsDir(root), `${pid}.json`);
}

/** `keys/`：传输令牌（key 文件）目录。 */
export function peerKeysDir(root: string): string {
  return join(root, 'keys');
}

/**
 * `keys/<pid>.<sha256(规范管道路径)>.key`（SPEC R-6 / §3.1）。
 * 摘要对规范化的管道路径取：Windows 下大小写不敏感 ⇒ 先转小写再摘要。
 */
export function peerKeyFile(root: string, pid: number, socketPath: string): string {
  return join(peerKeysDir(root), `${pid}.${canonicalSocketDigest(socketPath)}.key`);
}

/** 管道路径的规范摘要（key 文件名 + 令牌查找共用）。 */
export function canonicalSocketDigest(socketPath: string): string {
  const canonical = process.platform === 'win32' ? socketPath.replaceAll('\\', '/').toLowerCase() : socketPath;
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** `base/`：钩子写的会话基记录目录。 */
export function peerBaseDir(root: string): string {
  return join(root, 'base');
}

/** `base/<sessionId>.json`：会话基记录（permissionMode 真源 + 兜底身份）。 */
export function peerBaseFile(root: string, sessionId: string): string {
  return join(peerBaseDir(root), `${sessionId}.json`);
}

/** `inbox/`：传输级收件箱目录。 */
export function peerInboxDir(root: string): string {
  return join(root, 'inbox');
}

/** `inbox/<sessionId>.jsonl`：传输级收件箱（退化投递落点）。 */
export function peerInboxFile(root: string, sessionId: string): string {
  return join(peerInboxDir(root), `${sessionId}.jsonl`);
}

/** `queue/`：投递级队列目录。 */
export function peerQueueDir(root: string): string {
  return join(root, 'queue');
}

/** `queue/<sessionId>.jsonl`：投递级队列（过闸后、模型可见）。 */
export function peerQueueFile(root: string, sessionId: string): string {
  return join(peerQueueDir(root), `${sessionId}.jsonl`);
}

/** `held/<sessionId>/`：hold 隔离区目录。 */
export function peerHeldDir(root: string, sessionId: string): string {
  return join(root, 'held', sessionId);
}

/**
 * `held/<sessionId>/<msgId>.json`：单条 hold 消息的隔离文件。
 *
 * The msgId comes from the peer (untrusted input), so it is folded into ONE
 * safe path segment: a readable id is kept as is, anything else (`..`, path
 * separators, over-long) becomes a digest name. The true msgId always lives
 * inside the file content; readers enumerate the directory instead of guessing
 * file names.
 */
export function peerHeldFile(root: string, sessionId: string, msgId: string): string {
  return join(peerHeldDir(root, sessionId), `${peerHeldFileSegment(msgId)}.json`);
}

/** Fold a msgId into one safe path segment (readable ids are kept). */
export function peerHeldFileSegment(msgId: string): string {
  const value = msgId.trim();
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value)) return value;
  return `m-${createHash('sha256').update(msgId, 'utf8').digest('hex').slice(0, 24)}`;
}

/** `uservoice/<sessionId>.json`：用户原话环形记录（盖章链真源；每会话一文件，追加最近 ≤8 条）。 */
export function peerUservoiceFile(root: string, sessionId: string): string {
  return join(root, 'uservoice', `${peerHeldFileSegment(sessionId)}.json`);
}

/** `messages/`：超大消息全文 store 目录。 */
export function peerMessagesDir(root: string): string {
  return join(root, 'messages');
}

/** `messages/<msgId>.json`：单条全文 store（文件名段消毒复用 peerHeldFileSegment 规则）。 */
export function peerMessagesFile(root: string, msgId: string): string {
  return join(peerMessagesDir(root), `${peerHeldFileSegment(msgId)}.json`);
}

/** `logs/`：跨会话域审计目录。 */
export function peerLogsDir(root: string): string {
  return join(root, 'logs');
}

/** `logs/peer.jsonl`：跨会话域审计日志（机器全局）。 */
export function peerAuditLogFile(root: string): string {
  return join(peerLogsDir(root), 'peer.jsonl');
}

// ---------------------------------------------------------------------------
// 机器域标识（pidDomain，§3.1）
// ---------------------------------------------------------------------------

/**
 * 本机域标识摘要（16 hex）。
 *
 * CC 的 `pidDomain` 是「机器域标识」（@4328914），异域记录不进本机发现集
 * （`ne()` @9603429）。zcode 的取值口径是**自定的稳定摘要**（§3.1）：
 * 机器名 + 用户名 的 sha256 前 16 hex。
 *
 * ⚠ 一致性要求（跨模块硬约束）：**写入方与判定方必须算出同一个值**，否则
 * 本机写下的记录会被判成「异域」而从发现集里消失（peer 互相看不见）。
 * W6 的 `mcp/peer-tools.ts` 用了同一口径（COMPUTERNAME:USERNAME 的 sha256
 * 前 16 hex），本函数是它的规范实现；{@link localPidDomains} 另外保留一份
 * 历史口径并以「两者都算本机」的方式判定，避免并行实现期间出现假异域。
 */
export function localPidDomain(): string {
  const material = `${process.env['COMPUTERNAME'] ?? 'unknown'}:${process.env['USERNAME'] ?? 'unknown'}`;
  return createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 16);
}

/** 已知等价的本机域口径（规范口径 + 历史口径）。 */
export function localPidDomains(): string[] {
  let user = '';
  try {
    user = userInfo().username;
  } catch {
    user = '';
  }
  const legacy = createHash('sha256')
    .update([hostname(), user, homedir(), process.platform].join('\u0000'), 'utf8')
    .digest('hex')
    .slice(0, 16);
  const canonical = localPidDomain();
  return legacy === canonical ? [canonical] : [canonical, legacy];
}

/** Whether a domain digest belongs to this machine. */
export function isLocalPidDomain(domain: string): boolean {
  return localPidDomains().includes(domain);
}

// ---------------------------------------------------------------------------
// 基记录 IO（钩子写；§11.2 / §11.4 的落盘逻辑落在这里）
// ---------------------------------------------------------------------------

/** 会话基记录（`base/<sessionId>.json`）——档类真源。 */
export interface PeerBaseRecord {
  sessionId: string;
  cwd: string;
  /** 收方权限档类：bypass / prompting；缺失 = 未知（fail-closed）。 */
  permissionMode?: 'bypass' | 'prompting';
  /** 宿主会话来源（钩子载荷的 source）。 */
  source: string | null;
  startedAt: number;
  lastSeen: number;
  /**
   * v0.5.3（安全对-3/a8 修复）：锚定令牌——与 workspace 侧 sessions/<sid>.json 的
   * regToken 同值（SessionStart 同步写）。机器全局可见（跨工作区），xc_peer_register
   * 认领已绑定队内身份的 sid 时必须出示它。
   */
  regToken?: string;
  /**
   * v0.5.3（a8）：队内绑定标记——xc_register 成功后由 MCP server 盖章（机器全局，
   * 跨工作区可见）。非空 ⇒ 该 sid 已是某队的成员身份，peer 轴认领该 sid 属受保护
   * 注册，必须出示 regToken。缺省 = 未绑定队内身份（peer 注册不要求令牌，兼容
   * 未入队的普通会话）。
   */
  boundName?: string;
  /**
   * v0.9.4（A1）：本会话**宿主进程** pid（SessionStart 钩子写入，与 workspace 侧
   * sessions/<sid>.json 的 pid 同值同口径——钩子的父进程：桌面宿主/无头 CLI；
   * 钩子自身短命，记它自己的 pid 会秒级变「已亡」误判活会话）。absent = 存量基记录
   * / 非钩子写入路径。peer 轴的进程事实仍以 sessions/<pid>.json 注册记录为准
   * （pidAlive + 心跳双判据），本字段是会话记录的 pid 证据在机器全局面的同步投影，
   * 供跨工作区读取方（红队/运维对账）一并看到。
   */
  pid?: number;
  /**
   * v0.10.8（-07，G-27 边界收敛）：本会话的**状态根锚**——SessionStart 首写锚定
   * （同一 sid 后续 SessionStart 不覆盖，除非锚指向的目录已失效，见
   * {@link upsertPeerBaseRecord} 的合并口径与 {@link resolveStateRootAnchored} 的
   * 解析序）。机器全局可见（跨工作区/跨目录），钩子与 MCP 的状态根解析优先用它，
   * 会话 cd 到别处（或被无头 --resume 以发起方 workspace 拉起）不再漂移出主根。
   * 缺省 = 存量基记录（升级前会话）：解析行为与 v0.10.7 逐字节一致。
   */
  stateRoot?: string;
}

function isPeerBaseRecord(value: unknown): value is PeerBaseRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record['sessionId'] === 'string'
    && typeof record['cwd'] === 'string'
    && typeof record['startedAt'] === 'number'
    && typeof record['lastSeen'] === 'number';
}

/**
 * 写会话基记录（钩子 SessionStart / UserPromptSubmit 调用）。
 * 原子写（core/atomic.ts 的 tmp+rename，Windows EPERM 重试降级）。
 */
export async function writePeerBaseRecord(root: string, record: PeerBaseRecord): Promise<void> {
  const file = peerBaseFile(root, record.sessionId);
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * 刷新基记录的档类与 lastSeen（读-改-写合并，CC `xn()` 语义 @4332192）。
 * 基记录不存在时**不**凭空创建（缺基记录 = 档类未知 = fail-closed hold，
 * §6.2 ③），调用方需要创建时走 writePeerBaseRecord。
 *
 * v0.10.8（-07）：patch 增可选 `stateRoot`——按 {@link mergedStateRootAnchor} 的
 * 首写锚定口径合并（既有锚有效不动；缺失/失效才重钉到本回合解析根）。这是
 * PromptSubmit/Stop 的**锚重钉面**：锚目录被删后，第一个看到失效锚的钩子经此
 * 把锚钉到回落发现的结果，后续钩子看到有效锚，`state-root-anchor-stale`
 * 「每会话至多一条」由此成立（SessionStart 的重钉走 upsertPeerBaseRecord，
 * 同一口径）。缺省（不带锚字段）→ 不动既有键。
 */
export async function refreshPeerBaseRecord(
  root: string,
  sessionId: string,
  patch: { permissionMode?: 'bypass' | 'prompting'; lastSeen: number; stateRoot?: string },
): Promise<void> {
  const file = peerBaseFile(root, sessionId);
  let current: PeerBaseRecord | undefined;
  try {
    const raw = stripLeadingBom(await readFile(file, 'utf8'));
    const parsed: unknown = JSON.parse(raw);
    if (isPeerBaseRecord(parsed)) current = parsed;
  } catch {
    current = undefined;
  }
  if (current === undefined) return;
  const mergedAnchor = mergedStateRootAnchor(current.stateRoot, patch.stateRoot);
  const next: PeerBaseRecord = {
    ...current,
    ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
    ...(mergedAnchor !== undefined ? { stateRoot: mergedAnchor } : {}),
    lastSeen: patch.lastSeen,
  };
  await writePeerBaseRecord(root, next);
}

/**
 * v0.9.8（D6/V097-16）：读基记录的**原始 JSON 对象**（含白名单外字段；缺失/坏记录 →
 * undefined，不抛）。{@link readPeerBaseRecord} 的类型化返回会把白名单外字段藏进
 * 编译期视野之外，「读旧→合并→写」要原样带回它们就必须读原始对象。
 */
export async function readPeerBaseRecordRaw(
  root: string,
  sessionId: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = stripLeadingBom(await readFile(peerBaseFile(root, sessionId), 'utf8'));
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * v0.9.8（D6/V097-16）：基记录的**读旧→合并→写**（SessionStart 钩子面；替代旧的
 * 「字段白名单整记录重建」）。
 *
 * 旧重建的三个失真（49-v098 方案 D6）：
 * 1. `startedAt` 每次 SessionStart 重置为当前时刻（会话起始时刻不可观测）；
 * 2. 本回合载荷没有 permission_mode 时键被丢掉，把先前记录的档类真源抹成未知
 *    （fail-closed hold 的误判源）；
 * 3. 白名单外的字段（其他写入面留下的/未来扩展的）整记录重建即消失。
 *
 * 合并口径（逐字段）：
 * - `startedAt`：旧记录有数字即保留，缺失才落 `now`（只认首次）；
 * - `permissionMode`：本回合载荷有值即刷新；**缺省时保留旧值**（新旧都没有则不落
 *   该键——未知档类语义不变）；
 * - `regToken`/`boundName`/`pid`：本回合有值即刷新，缺省保留旧值（与 v0.9.7 I1
 *   identify 合并写同口径——两面的合并规则一致才不会互相抵消）；
 * - `source`：v0.9.9（V098-14）起与上组同口径——本回合**带了**来源（非空串）才刷新，
 *   **缺省（undefined/null）保留旧值**。旧实现无条件 `source: patch.source`：钩子主
 *   写面的载荷常常不带 source（`stdin.str('source') ?? null`），一个不带来源的钩子
 *   回合就把 identify 等其他写面盖的 source 抹成 null（adv-3 case8 Part A，P3）。
 *   钩子回合不掌握来源事实，抹掉即失真；新旧都没有才落 null（未知来源语义不变）；
 * - `sessionId`/`cwd`/`lastSeen`：以本回合事实为准；
 * - 其余键（白名单外）：原样保留。
 *
 * 原子性由调用方的锁保证（v0.9.8 D5：钩子侧读-改-写进 registry 锁）；本函数自身
 * 只做「读-合并-原子写」。
 *
 * @returns 合并后的完整记录（测试/审计用）。
 */
export async function upsertPeerBaseRecord(
  root: string,
  sessionId: string,
  patch: {
    cwd: string;
    permissionMode?: 'bypass' | 'prompting';
    /** 本回合载荷的来源；undefined/null = 本回合没给 → 保留旧值（V098-14）。 */
    source?: string | null;
    /** startedAt 缺省取值与 lastSeen 的当前时刻。 */
    now: number;
    regToken?: string;
    boundName?: string;
    pid?: number;
    /**
     * v0.10.8（-07）：本回合解析出的状态根（SessionStart 传入）。合并口径 =
     * **首写锚定**：既有锚仍有效（{@link isUsableStateRootAnchor}）则保留既有值，
     * 不因本回合 cwd 换了就重钉；既有锚缺失/失效才落本回合值（失效重钉）。缺省
     * （其他写面不带锚字段）→ 一律不动既有键。
     */
    stateRoot?: string;
  },
): Promise<Record<string, unknown>> {
  const existing = await readPeerBaseRecordRaw(root, sessionId);
  const keep = (key: string, incoming: unknown): Record<string, unknown> =>
    incoming !== undefined
      ? { [key]: incoming }
      : existing !== undefined && existing[key] !== undefined
        ? { [key]: existing[key] }
        : {};
  const existingSource = existing !== undefined && typeof existing['source'] === 'string'
    ? existing['source']
    : null;
  // v0.10.8（-07）：锚首写锚定（mergedStateRootAnchor 的单一真源口径）。
  const existingAnchor = existing !== undefined && typeof existing['stateRoot'] === 'string'
    ? existing['stateRoot']
    : undefined;
  const mergedAnchor = mergedStateRootAnchor(existingAnchor, patch.stateRoot);
  const merged: Record<string, unknown> = {
    ...(existing ?? {}), // 白名单外字段原样保留（D6 第 3 条）
    sessionId,
    cwd: patch.cwd,
    ...keep('permissionMode', patch.permissionMode),
    // v0.9.9（V098-14）：source 保留——本回合没带来源（undefined/null）时不抹既有值；
    // 带了（非空串）才以本回合事实刷新。空串按「没给」处理（载荷空值不是来源事实）。
    source: typeof patch.source === 'string' && patch.source !== '' ? patch.source : existingSource,
    // startedAt 只认首次（D6 第 1 条）：旧记录有数字即保留。
    startedAt: typeof existing?.['startedAt'] === 'number' ? existing['startedAt'] : patch.now,
    lastSeen: patch.now,
    ...keep('regToken', patch.regToken),
    ...keep('boundName', patch.boundName),
    ...keep('pid', patch.pid),
    ...(mergedAnchor !== undefined ? { stateRoot: mergedAnchor } : {}),
  };
  // 写入面走既有原子写（tmp+rename）；形状是「已验证旧记录 + 本回合字段」的并集，
  // 结构上满足 PeerBaseRecord（sessionId/cwd/startedAt/lastSeen 恒在场）。
  await writePeerBaseRecord(root, merged as unknown as PeerBaseRecord);
  return merged;
}

/** 读会话基记录；缺失或坏记录返回 undefined（不抛）。 */
export async function readPeerBaseRecord(root: string, sessionId: string): Promise<PeerBaseRecord | undefined> {
  try {
    const raw = stripLeadingBom(await readFile(peerBaseFile(root, sessionId), 'utf8'));
    const parsed: unknown = JSON.parse(raw);
    return isPeerBaseRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// v0.10.8（-07）：状态根锚——读取与锚定解析（钩子与 MCP 三入口共用）
// ---------------------------------------------------------------------------

/**
 * v0.10.8（-07）：锚的**首写锚定合并**（upsertPeerBaseRecord 与
 * {@link refreshPeerBaseRecord} 共用的单一真源）：
 * - incoming 缺省（写面不带锚字段）→ 返回 undefined（调用方不落键，既有键原样）；
 * - 既有锚仍有效（{@link isUsableStateRootAnchor}）→ 保留既有值（不因本回合
 *   cwd 换了就重钉——「启动时钉死」的字面语义）；
 * - 既有锚缺失/失效 → 落 incoming（失效重钉：第一个看到失效锚的钩子把锚钉到
 *   本回合解析出的根，之后其余钩子看到的就是有效锚——`state-root-anchor-stale`
 *   「每会话至多一条」的保证来源正是这里的重钉，不是进程内节流）。
 */
export function mergedStateRootAnchor(
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined {
  if (incoming === undefined) return undefined;
  if (existing !== undefined && isUsableStateRootAnchor(existing)) return existing;
  return incoming;
}

/**
 * v0.10.8（-07）：**同步**读基记录里的状态根锚（未验证有效性的记录原文）。
 *
 * 同步口径的理由：三个消费入口（hooks/shared.ts 的 resolveHookContext、mcp/core.ts
 * 的 resolveDeps、mcp/identity.ts 的 adoptHookBoundIdentity）都是同步签名——锚查询
 * 是各入口解析链的第一步，改 async 会波及全部钩子与 server 组装；钩子进程本就
 * 同步读 stdin（readStdinPayload），MCP server 只在启动时解析一次，一次小文件
 * readFileSync 的代价可接受。缺失/坏记录/字段非字符串 → undefined（当无锚处理，
 * 不抛）。
 */
export function readPeerStateRootAnchorSync(peerRoot: string, sessionId: string): string | undefined {
  try {
    const raw = stripLeadingBom(readFileSync(peerBaseFile(peerRoot, sessionId), 'utf8'));
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const value = (parsed as Record<string, unknown>)['stateRoot'];
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** {@link resolveStateRootAnchored} 的结果（含锚观测，供审计面）。 */
export interface AnchoredStateRootResult {
  /** 最终状态根（锚根 / 发现根 / 裸拼）。 */
  root: string;
  /** 解析走了哪条路：锚命中且与 cwd 派生根不一致时 `anchored`；其余沿用发现口径。 */
  via: StateRootVia;
  /** `resolve()` 归一后的绝对工作区（与发现结果的 workspace 同值）。 */
  workspace: string;
  /** true = 锚记录在场但已失效（回落 G-27 发现/裸拼）——调用方据此落锚失效审计。 */
  anchorStale: boolean;
  /** 失效锚的记录值（anchorStale 时在场）。 */
  staleAnchor?: string;
}

/**
 * v0.10.8（-07，方案 A）：**锚定状态根解析**——钩子与 MCP 三入口共用的解析序：
 *
 * 1. 锚存在且有效（{@link isUsableStateRootAnchor}：目录存在且含 `registry`）→ 用锚。
 *    锚根与 cwd 派生根**等值**时沿用发现口径的 `via`（零新增噪声：等值锚不该让
 *    `state-root-resolved` 审计多出一条 anchored）；**不一致**时 `via:'anchored'`
 *    （可观测：会话被锚拉回了主根）；
 * 2. 否则按 G-27 向上发现（{@link resolveStateRootWithDiscovery}，含向内归一与裸拼）；
 * 3. 锚记录在场但失效 → 同样走 2 的结果，另带 `anchorStale:true`（+`staleAnchor`），
 *    调用方（SessionStart 的漂移审计）落 `state-root-anchor-stale`，每会话至多一条；
 *    SessionStart 随后的基记录 upsert 会把锚重钉到回落根（首写锚定的失效重钉分支）。
 *
 * 缺 sessionId（MCP 进程没有 CLAUDE_SESSION_ID 的降级）或缺 peerRoot → 完全不查锚，
 * 行为与 v0.10.7 逐字节一致（「没有锚的会话行为不变」）。
 */
export function resolveStateRootAnchored(
  workspace: string,
  sessionId: string | undefined,
  peerRoot: string | undefined,
): AnchoredStateRootResult {
  const discovery = resolveStateRootWithDiscovery(workspace);
  if (sessionId === undefined || sessionId.trim() === '' || peerRoot === undefined) {
    return { ...discovery, anchorStale: false };
  }
  const anchor = readPeerStateRootAnchorSync(peerRoot, sessionId);
  if (anchor === undefined) return { ...discovery, anchorStale: false };
  if (isUsableStateRootAnchor(anchor)) {
    if (isSameAbsolutePath(anchor, discovery.root)) return { ...discovery, anchorStale: false };
    return { root: anchor, via: 'anchored', workspace: discovery.workspace, anchorStale: false };
  }
  return { ...discovery, anchorStale: true, staleAnchor: anchor };
}
