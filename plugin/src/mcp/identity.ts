/**
 * M3 identity：连接绑定身份表 + xc_identify 双路径校验（DESIGN.md §2.3、§2.7-3）。
 *
 * 身份模型（§2.3）：
 * - 身份绑定在 stdio 连接上，不绑进程：stdio 一条连接=一个客户端会话；无头回合
 *   每次 --resume 都是新连接（= 新的 MCP server 进程），因此每个被驱动的回合都
 *   必须重新注册。绑定随连接消亡 = 随进程消亡，模块级单例即连接级（V8 两种结果
 *   都成立；Map 结构为未来 HTTP 形态预留 per-session 键）。
 * - 路径 1（hook 锚定）：registry/sessions/<sid>.json 存在（任意年龄；lastSeen
 *   超 10 分钟仅告警不拒绝）∧ 名字未被其他 sid 绑定 ∧ sid 未被其他名字绑定 ∧
 *   v0.6.1（安全对-1）sid 未被另一个**活进程**注册（peer 轴 session_id_in_use
 *   同语义同闸；合法重启重绑不受影响）。
 *   v0.6（DESIGN-V0.6.md §2.2 行 2）：regToken 锚定硬闸砍除——(name, sid) 精确对
 *   重绑幂等成功；软校验三件套（name_taken / session_already_bound / removed 门）不变。
 * - 路径 2（wakeToken 回退）：registry/wake/<nonce>.json 命中未过期未使用且
 *   {teamId, agentKey, sid} 匹配 → 直接绑定（允许覆盖同名旧绑定：无头回合身份以
 *   nonce 为准），并由服务端代写 sessions/<sid>.json（消除对钩子落盘的依赖；
 *   v0.5.3 起代写保留/补铸 regToken——字段照写，仅作钩子延续用，不再构成闸），
 *   nonce 标记 used（M1 consumeWakeNonce）。
 * - v0.5.3（安全对-3/a8 修复）：注册成功后把 boundName 盖到机器全局基记录
 *   peers/base/<sid>.json（options.peerRoot 给出时）——peer 轴据此识别「已绑定
 *   队内身份的 sid」（v0.6 起不再强制验令牌，仅观测面保留标记）。
 * - 锁序全局固定：registry → team（§2.7-3）。xc_identify 是唯一同时持两把锁的
 *   路径，直接用 M1 的 withRegistryThenTeamLocks（先 registry 绑名、后 team 入队；
 *   join 失败经 unbindName 回滚绑名——M1 专门为回滚设计的条件删除）。
 *
 * 锁超时：M1 抛 LockBusyError（toStructured() = {error:"busy", lock}），由
 * tools.ts 的 runCore 统一映射成结构化错误信封。
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { invalidParamsError, notRegisteredError, ToolError } from "./protocol.js";
import { withRegistryThenTeamLocks } from "../core/lock.js";
import { validateMemberName } from "../core/sanitize.js";
import {
  WAKE_INFLIGHT_MS,
  ADOPT_ANCHOR_MAX_CLOCK_SKEW_MS,
  ADOPT_ANCHOR_MAX_PREBIRTH_MS,
  adoptByPpidEnabledFromEnv,
  // v0.10.0（组 A / R6）：wakeToken 注册路径的会话记录锚定改走 registry 的单一写入点
  // （anchorSessionForRegister）——旧实现整体 spread 旧记录，会把上一次化身的陈旧
  // liveness（含判亡翻转的 dead、崩溃前悬停的 running）原样带回来，「重新 register
  // 后立即翻回 running 或 idle」不成立（R6 验收口径第二句）。
  anchorSessionForRegister,
  bindName,
  consumeWakeNonce,
  probeHostResumeSidSync,
  readAdoptAnchorSync,
  readNames,
  readSession,
  readSessionByHostPidSync,
  readWakeNonce,
  unbindName,
} from "../core/registry.js";
import { peerBaseDir, peerBaseFile, peerRootFromEnv, readPeerBaseRecord, resolveStateRootAnchored, writePeerBaseRecord } from "../core/peerdir.js";
import { teamFile } from "../core/paths.js";
import { newTeamState, noteTeamReset, readTeam, writeTeam } from "../core/teamstate.js";
import { logEngineEvent } from "../core/log.js";
import { DEFAULT_TEAM_ID, memberState } from "../core/types.js";
import type { MemberRole, NameBinding, SessionRecord, TeamMember, TeamState } from "../core/types.js";
import { describeSessionIdConflict, findLiveSessionIdHolder, scanPeers } from "../core/peerregistry.js";
import type { PeerRecord } from "../core/peerregistry.js";
import { authorizeWakeTicket, type WakeTicketAuthorization } from "../core/wake-ticket-authorization.js";

export { DEFAULT_TEAM_ID };

/** hook 路径 lastSeen 新鲜度：超 10 分钟仅告警不拒绝（DESIGN §2.3-3）。 */
export const STALE_LASTSEEN_WARN_MS = 10 * 60 * 1000;

/** A consumed one-shot ticket is never revived after a commit failure. */
function wakeTicketCommitError(stage: "session-anchor" | "name-bind" | "member-bind", error: unknown): ToolError {
  const message = error instanceof Error ? error.message : String(error);
  return new ToolError({
    error: "wake_ticket_commit_failed",
    ticketConsumed: true,
    stage,
    message: `wake ticket was consumed but registration could not commit (${stage}): ${message}; the ticket cannot be reused`,
  }, `wake ticket commit failed after consumption (${stage}): ${message}`);
}

/**
 * 协议摘要：对协议要素的规范串做 sha256 截断，xc_identify 返回给调用方，
 * 让两端可核对各自理解的协议一致（DESIGN §2.8 返回字段 protocolDigest）。
 */
const PROTOCOL_CANON = [
  "zcode-crosschat/1",
  "mailbox=inbox/<agentKey>.jsonl",
  // v0.6（DESIGN-V0.6.md §3.2）：七态状态机（blocked 入列）；evidence 砍哈希复核。
  "transitions=pending>claimed|cancelled;claimed>in_progress|blocked|failed|cancelled;in_progress>completed|blocked|failed|cancelled;blocked>pending|claimed|in_progress|cancelled;terminal=no-out-edge",
  "attempt=capability-token;report-requires-current-attempt",
  "evidence>=1+file-path-on-completion",
].join(";");
export const PROTOCOL_DIGEST = createHash("sha256").update(PROTOCOL_CANON).digest("hex").slice(0, 12);

export function wakeTicketAuthorizationMessage(
  agentKey: string,
  reason: Exclude<WakeTicketAuthorization, { ok: true }>['reason'],
  member: TeamMember | undefined,
  ticketSessionId: string,
): string {
  const messages: Record<typeof reason, string> = {
    'member-missing': `member "${agentKey}" has no roster row; a wake ticket cannot create or bootstrap it`,
    'empty-session-id': ticketSessionId.trim() === ''
      ? `wake ticket for "${agentKey}" has no target session id`
      : `member "${agentKey}" has no session id yet; its current row cannot authorize this wake ticket`,
    'session-mismatch': `wake ticket session does not match the current member row (holder: ${member?.sessionId})`,
    'provisioning': `member "${agentKey}" is provisioning; only its current welcome ticket may bind it`,
    'attempt-mismatch': `member "${agentKey}" welcome ticket does not match the current provisioning attempt`,
    'removed': `member "${agentKey}" is removed; re-enable it via member-add first`,
    'failed': `member "${agentKey}" provisioning failed; re-enable it via member-add first`,
  };
  return messages[reason];
}

/** 已绑定到某条连接的身份（§2.3-2）。 */
export interface BoundIdentity {
  sessionKey: string;
  teamId: string;
  name: string;
  agentKey: string;
  sessionId: string;
  role: MemberRole;
  boundAt: number;
  /**
   * v0.9.1（G-11）：**用户语音归属**——本连接经唤醒 nonce 证明继承的原会话
   * （= sessionId；来自 WakeNonce.voiceOwner，attemptWake 盖章）。仅 wakeToken
   * 路径会设置；uservoice 盖章面据此承认「本连接是该 sid 的唤醒续跑」而不再因
   * sid 被桌面原会话（elsewhere 活进程）持有而拒章。peer/交互路径恒缺失
   * （对外部会话的拒绝线不放松）。
   *
   * v0.9.1 打回第 1 轮（V091-01/V091-02）口径校正：放宽的信任基础**不是**
   * 「nonce 只随唤醒 prompt 到达」的保密性——adv-1 实测该前提不成立（nonce 曾
   * 明文落共享日志；状态真源在同状态根本来就可读，属 README 已知限制 12 同族
   * 边界）。现行论证 = 三层收窄：① nonce 真值不落任何共享日志（engine/wake.ts
   * wakeNonceDigest，只留不可反查摘要）；② wakeToken 路径拒「已是别的 sid 的
   * 活注册会话」消费令牌（本文件 wake_token_session_mismatch 闸，且拒时不消费
   * nonce——合法无头回合不受影响）；③ 放宽仅对 voiceOwner === 本 sid 生效。
   * 残余边界如实见该闸注释（无 peer 活记录的脚本形态）。
   */
  voiceOwner?: string;
}

/**
 * 连接绑定身份表。stdio 形态下一个进程=一条连接，模块单例即连接绑定；
 * Map 键取 SDK extra.sessionId（stdio 下 undefined → 常量键），为 HTTP 预留。
 */
export class IdentityStore {
  readonly #byConnection = new Map<string, BoundIdentity>();

  bind(connectionKey: string, identity: BoundIdentity): void {
    this.#byConnection.set(connectionKey, identity);
  }

  get(connectionKey: string): BoundIdentity | undefined {
    return this.#byConnection.get(connectionKey);
  }

  /**
   * 身份类工具入口：未注册连接一律硬拒（§2.8）。
   *
   * v0.9.4（A6）：硬拒前先试**盘上自动采纳**（{@link adoptHookBoundIdentity}）——
   * 唤醒一次到位：SessionStart 钩子已把身份落盘（票据一次性消费 + 队内轴/peer 轴
   * 绑定），MCP 连接无需再调一次 xc_identify 才能开工。采纳失败/不满足护栏 →
   * 照旧 not_registered（模型回合按 wake prompt 的 wakeToken 兜底路径自证）。
   *
   * v0.9.5（A1/V094-02）：**采纳默认关**——`XC_ADOPT_BY_PPID=1` 才启用本路径；
   * 默认直接 not_registered，模型回合按唤醒 prompt 的 wakeToken 兜底（2 次调用：
   * xc_identify + xc_claim）。V094-02 实测：本会话记录因锁预算缺失而同宿主另一成员
   * 记录成唯一命中时，ppid 采纳会错绑身份（rogue 领走他人任务）——宁可 2 次调用，
   * 不许错绑，故默认关闭（开关解析见 core/registry.ts adoptByPpidEnabledFromEnv）。
   */
  require(connectionKey: string, options?: { hostResumeProbe?: { available: boolean; resumeSid?: string } }): BoundIdentity {
    const bound = this.#byConnection.get(connectionKey);
    if (bound) return bound;
    if (!adoptByPpidEnabledFromEnv()) throw notRegisteredError();
    // v0.9.6 r3（V096-21）：options 透传护栏 6b 的宿主探测（生产走真实 CIM 探测；
    // 测试经此注入宿主 cmdline 事实——spawnImpl 同款注入纪律）。
    const adopted = adoptHookBoundIdentity(process.cwd(), process.env, options);
    if (adopted !== undefined) {
      this.bind(connectionKey, adopted);
      return adopted;
    }
    throw notRegisteredError();
  }
  /**
   * v0.7.1（边界-4 修复）：解绑一条连接的持有身份（注册回滚用）。
   * 连接从未绑定过时是无操作（幂等）。
   */
  unbind(connectionKey: string): void {
    this.#byConnection.delete(connectionKey);
  }
  /**
   * v0.9.1（G-11）：本进程内持有该 sid 的连接所继承的 voiceOwner（唤醒续跑证明）。
   * 供 peer 轴盖章核验使用（peer-services 的 self 没有队内身份对象）；无匹配/
   * 未走 wakeToken 路径 → undefined（调用方按「无证明」走完整拒绝线）。
   */
  voiceOwnerForSession(sessionId: string): string | undefined {
    for (const identity of this.#byConnection.values()) {
      if (identity.sessionId === sessionId && identity.voiceOwner !== undefined) {
        return identity.voiceOwner;
      }
    }
    return undefined;
  }
}

/** 进程级单例：stdio 下一进程=一连接（见类注释，DESIGN §2.3-2）。 */
export const identityStore = new IdentityStore();

/**
 * v0.9.4（A6）：连接身份的**盘上自动采纳**（「唤醒一次到位」的 MCP 侧收口）。
 *
 * 背景：SessionStart 钩子消费唤醒票据后已把队内轴/peer 轴身份写进会话记录
 * （sessions/<sid>.json 的 boundName + pid，A1），而 MCP server 与钩子同父进程
 * （都是宿主会话拉的子进程）——本函数按 `process.ppid` 反查「本连接所属会话」的
 * 记录，把钩子已写好的身份采纳进内存缓存，成员被唤醒后的首回合因此只需
 * xc_claim（wake prompt 的行动行同步改口径，见 engine/wake.ts）。
 *
 * 四道护栏（主会话裁决，2026-11-21；按 ppid 采纳身份有误绑风险，缺一不可）：
 * 1. **唯一性才采纳**：恰有一条会话记录 pid == process.ppid ∧ 该记录 cwd == 本
 *    server 工作区 ∧ boundName 非空。零条/多条（一个宿主进程承载多个会话）→ 不
 *    采纳（宁可多一次调用，不许错绑身份）；
 * 2. **只增不改**：只在「当前连接无身份」的路径上调用（IdentityStore.require），
 *    已绑定身份绝不覆盖；采纳只写内存缓存，**不写盘、不改 team.json**；
 * 3. **不绕过任何既有闸**：name_taken / session_already_bound / session_id_in_use /
 *    takeover_live_holder / member_removed 门一律在 xc_identify（xcRegister）路径
 *    原样生效；采纳不是注册、不消费任何票据（票据已由钩子一次性消费），也不设
 *    voiceOwner（uservoice 盖章面的唤醒续跑证明只认 wakeToken 路径，不放松）；
 * 4. 任何盘读异常 → 不采纳（保持 not_registered，由调用方按旧路径显式 identify）。
 *
 * 边界（如实声明）：同机进程可写会话记录（README 已知限制 12 同族威胁模型边界，
 * 不做签名/哈希链）；采纳面只服务「钩子刚绑好的身份让本进程的连接可见」，不扩大
 * 任何信任假设。若实测发现真实宿主里 ppid 不唯一（如所有会话共用一个 app-server），
 * 本函数自然退化为 not_registered（护栏 1 的多条命中分支），调用面回 2 次调用。
 *
 * v0.9.5（A1/V094-02）：**整面默认关**（`XC_ADOPT_BY_PPID=1` 才启用；env 参数注入
 * 供测试，生产读进程环境）+ 护栏 1 追加 **token 项**——记录必须带锚定令牌
 * `regToken`（SessionStart 钩子铸造/延续，hooks/session-start.ts）：无令牌的记录
 * 不是钩子锚定形态（存量手写/伪造记录），不采纳。
 *
 * v0.9.6（A1/V095-01）：对抗轮把上述「理论残余」做成了行为级复现（C3/C8：同宿主
 * 记录缺失/损坏 → 歧义闸旁路 → rogue 零凭据领单+冒名 completed）。两条补强：
 * - **护栏 5（②）：钩子基记录佐证**——SessionStart 钩子在本回合**无锁必写**机器全局
 *   基记录 `peers/base/<sid>.json`（hooks/session-start.ts，含宿主 pid + cwd，v0.9.4
 *   A1 起）。本函数按 `process.ppid` 同步扫描基记录（cwd 过滤到本工作区），得到
 *   「本宿主进程在本工作区锚定了哪些会话」的**独立事实**：宿主锚定的 sid 必须**恰一
 *   条且等于** pid 命中的会话记录 sid，才允许采纳——本会话记录缺失时（V094-02 锁预算
 *   形态）基记录仍会说出第二个会话的存在 → 拒；勾子从未锚定（无基记录）→ 无证据 →
 *   拒。回退票据兜底（wakeToken xc_identify，2 次调用）。
 * - **①：不可解析记录计入歧义面**——{@link readSessionByHostPidSync}（registry.ts）
 *   与本函数的基记录扫描都不再把「有文件但解析不出记录」的条目静默跳过：损坏条目
 *   可能是一个 pid 命中的第二会话，损坏在场 → 歧义面不干净 → 不采纳（C3.b 旁路关闭）。
 *
 * v0.9.6 r2（V096-12，P1）：基记录佐证对本连接**两记录双缺**形态仍然失守——佐证面
 * 只剩受害者一条（恰等于 pid 命中记录 sid），唯一性判据区分不了「本连接就是该会话」
 * 与「本连接是另一个零痕迹会话」（端到端实测：采纳→claim→冒名 completed）。根因：
 * 盘上一切证据绑定在 sid 上，server 进程没有任何「我就是这个会话」的自证通道。
 * **护栏 6：钩子绑定锚**——SessionStart 钩子消费唤醒票据后枚举宿主子进程里本插件的
 * MCP server（cmdline 匹配插件根路径下的 dist/mcp/server.mjs），把「本会话 ↔ 该
 * server 进程 pid」写成绑定锚（registry/adopt-anchor/<serverPid>.json，恰一个子进程
 * 才写，{@link readAdoptAnchorSync}）。server pid 是**活进程事实**：本连接读自己
 * pid 的锚，无锚（钩子没跑/没起 server/枚举失败/双缺形态）→ 不采纳；锚的宿主 pid/
 * 时窗/sid 与 pid 命中记录任一不符 → 不采纳。恰一子进程才写的纪律使「宿主挂多个
 * 本插件 server 连接」形态天然无锚 → 全部 refuse（归属不了就不猜）。
 *
 * v0.9.6 r3（V096-21，P1）：护栏 6 的「恰一个子进程」判据**无法归属**——钩子区分
 * 不了唯一的本插件 server 子进程属于哪个会话（正是写锚要解决的问题本身）：实测受害
 * 者会话的钩子把锚写到先于其在位的外来 server 子进程（宿主下恰一个本插件 server）
 * → 恶意连接读自身 pid 的锚全吻合 → 零凭据采纳受害者并冒名 completed。修法（双向
 * 闭合，锚只在归属可判定的拓扑存在）：
 * - **写侧（hooks/session-start.ts）**：宿主必须是**本会话的唤醒子 CLI**——宿主
 *   cmdline 含 `--resume <本 sid>`（引擎 spawnDirect 拉起形态，{@link probeHostResumeSidSync}）
 *   才写锚；桌面 app-server/交互宿主（非 --resume，一个宿主可能承载多会话/多条
 *   server 连接）一律不写锚；
 * - **读侧（护栏 6b，本函数）**：server **独立复核**同一宿主事实——本连接宿主
 *   （ppid）cmdline 的 resume sid 必须等于 pid 命中记录的 sessionId，宿主 cmdline
 *   不可读/无 resume token/不一致 → 不采纳。锚即使被误写/残留在本进程 pid 下，宿主
 *   派生命令这一活进程事实不符即拒。
 *
 * 残余边界（如实声明）：token/基记录/锚/宿主 cmdline 都是**在场性**校验而非凭据
 * 出示；同机进程可写状态文件（README 已知限制 12 同族边界，不做签名/哈希链）。锚
 * 只在「宿主为本会话唤醒子」的拓扑存在——该拓扑下宿主是单会话 CLI，唯一的本插件
 * server 子进程在启动序上只能由本宿主为本会话拉起（外来子进程需同机代码执行，属
 * 边界）；桌面多会话宿主的采纳整体关闭（归属不可判定 → 拒绝，回落 wakeToken 票据
 * 兜底）。legacy 会话（V096-13）连接无锚照旧拒绝回落显式 identify。
 */
export function adoptHookBoundIdentity(
  workspace: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  options: { hostResumeProbe?: { available: boolean; resumeSid?: string } } = {},
): BoundIdentity | undefined {
  try {
    if (!adoptByPpidEnabledFromEnv(env)) return undefined; // v0.9.5（A1）：默认关
    // v0.10.8（-07）：状态根解析接入锚（与钩子/MCP server 入口同序）——会话 id 取
    // env 的 CLAUDE_SESSION_ID，缺失则不查锚（与 interrupt-recovery 的降级同款）。
    const adoptSessionId = env['CLAUDE_SESSION_ID']?.trim();
    const stateRoot = resolveStateRootAnchored(
      workspace,
      adoptSessionId !== undefined && adoptSessionId !== '' ? adoptSessionId : undefined,
      peerRootFromEnv(env),
    ).root;
    const record = readSessionByHostPidSync(stateRoot, process.ppid);
    if (record === undefined) return undefined; // 护栏 1：零条/多条命中（v0.9.6 起：损坏条目在场同样拒绝）
    if (record.cwd !== workspace) return undefined; // 护栏 1：cwd 不一致（别的会话）
    if (record.regToken === undefined || record.regToken.trim() === '') {
      return undefined; // 护栏 1（v0.9.5 A1 增补）：无锚定令牌 = 非钩子锚定形态
    }
    const name = record.boundName;
    if (name === undefined || name.trim() === '') return undefined; // 护栏 1：无绑定名
    // 护栏 5（v0.9.6 A1/V095-01 ②）：钩子基记录佐证——本宿主（ppid）在本工作区必须
    // 恰好锚定这一个会话。基记录是钩子每回合无锁必写的机器全局事实（pid+cwd），
    // 不依赖 workspace 侧会话记录写成功——本会话记录缺失（V094-02 形态）时它仍能
    // 说出第二个会话的存在。无证据/多会话/不一致 → 不采纳（回退票据兜底）。
    const baseSids = readPeerBaseSidsByHostPidSync(peerRootFromEnv(env), process.ppid, workspace);
    if (baseSids === undefined) return undefined; // 基记录目录不可读/无任何佐证：不猜
    if (baseSids.corrupt > 0) return undefined; // ①（基记录层）：损坏基记录 = 可能有被隐藏的第二会话
    if (baseSids.sids.length !== 1 || baseSids.sids[0] !== record.sessionId) {
      return undefined; // ②：宿主锚定了多个会话（歧义）或 pid 命中记录与佐证不一致 → 不采纳
    }
    // 护栏 6（v0.9.6 r2，V096-12）：钩子绑定锚——本 server 进程的 pid 必须被本会话的
    // 钩子显式锚定（锚文件按本进程 pid 寻址）。零痕迹会话（两记录双缺/钩子未跑）在此
    // 关闭：无锚 → 不采纳；锚的宿主 pid/时窗/sid 与命中记录不符 → 不采纳。
    const anchor = readAdoptAnchorSync(stateRoot, process.pid);
    if (anchor === undefined) return undefined; // 无锚：本连接的会话从未被钩子锚定到本进程
    if (anchor.hostPid !== process.ppid) return undefined; // 锚属于别的宿主（宿主 pid 复用/错位）→ 不猜
    const serverBirthMs = Date.now() - process.uptime() * 1000;
    if (anchor.ts < serverBirthMs - ADOPT_ANCHOR_MAX_PREBIRTH_MS) {
      return undefined; // 锚先于本进程存在（陈旧锚/宿主与 server pid 双重复用形态）→ 不猜
    }
    if (anchor.ts > Date.now() + ADOPT_ANCHOR_MAX_CLOCK_SKEW_MS) {
      return undefined; // 未来时刻的锚（时钟异常/伪造）→ 不猜
    }
    if (anchor.sessionId !== record.sessionId) {
      return undefined; // 锚绑定的会话 ≠ pid 命中记录的会话 → 不猜
    }
    // 护栏 6b（v0.9.6 r3，V096-21）：宿主唤醒子事实独立复核——本连接宿主（ppid）
    // cmdline 的 resume sid 必须等于命中记录的 sessionId。写侧（钩子）已按同一事实
    // 限制锚的落盘；本侧复核使误写/残留/伪造的锚也无法生效（宿主派生命令是活进程
    // 事实，与状态文件可伪造性分属两个域）。
    const hostResume = options.hostResumeProbe ?? probeHostResumeSidSync(process.ppid);
    if (!hostResume.available || hostResume.resumeSid === undefined
      || hostResume.resumeSid !== record.sessionId) {
      return undefined; // 宿主不是本会话的唤醒子 CLI → 锚与宿主事实矛盾 → 不猜
    }
    return {
      sessionKey: `xc:${DEFAULT_TEAM_ID}:${name}`,
      teamId: DEFAULT_TEAM_ID,
      name,
      agentKey: name,
      sessionId: record.sessionId,
      // 采纳身份的角色：与 member-add 供给绑定一致取 worker（唯一消费点 xc_team init
      // 的 founder 行；成员的队内角色以 roster 行为准）。
      role: 'worker',
      boundAt: Date.now(),
    };
  } catch {
    return undefined; // 护栏 4：盘读异常不采纳
  }
}

/**
 * v0.9.6（A1/V095-01 ②）：宿主 pid 的**钩子基记录佐证面**（同步扫描，供采纳护栏 5）。
 *
 * 读机器全局 `peers/base/<sid>.json` 目录（SessionStart 钩子每回合无锁必写，含宿主
 * pid + cwd——hooks/session-start.ts），按「pid == 本宿主 ∧ cwd == 本工作区」过滤出
 * 本宿主进程在本工作区锚定过的会话 sid 集合。它是 workspace 侧 sessions/ 记录之外的
 * **独立事实源**：本会话的 workspace 记录写失败（锁预算，V094-02 形态）时基记录仍在，
 * 采纳面据此发现「宿主锚定了第二个会话」而拒绝把唯一 pid 命中错当自己。
 *
 * 返回值：
 * - `undefined`：基记录目录不可读/不存在（无任何佐证证据——不猜，调用方不采纳）；
 * - `{ sids, corrupt }`：sids = 过滤后的 sid 集合（去重）；corrupt = 「有文件但解析
 *   不出基记录」的条目数（① 同族纪律：损坏基记录可能是被隐藏的第二会话，corrupt>0
 *   → 调用方不采纳）。
 *
 * 过滤细则（与 workspace 侧扫描同款保守口径）：
 * - 文件名即 sid；内部 sessionId 字段与文件名不一致 → 计入 corrupt（篡改/错位形态
 *   不猜）；与 readPeerBaseRecord 的 isPeerBaseRecord 同款 schema 判据
 *   （sessionId/cwd/startedAt/lastSeen 必备）；
 * - 无 `pid` 字段 = v0.9.4 以前的存量基记录（无法归因宿主）→ 跳过：不佐证、也不
 *   制造歧义。**如实口径（v0.9.6 r2，V096-13）**：跳过 ≠ 该会话的连接会被采纳——
 *   legacy 会话的连接没有钩子绑定锚（其会话从未经 0.9.6 钩子的票据路径锚定到任何
 *   server pid），采纳护栏 6（{@link readAdoptAnchorSync}）一律拒绝并回落显式
 *   identify；「同宿主 legacy 老会话 + 新版会话并存」时老会话连接 not_registered，
 *   不会因新会话记录恰为唯一 pid 命中而误采纳（承诺的回落由此成立）。
 * - pid 在场但非正整数 → 计入 corrupt；pid 指向别的宿主 / cwd 别的工作区 → 跳过；
 * - 列表在册但读取时 ENOENT（列表→读取间隙被删）按真缺席处理；其他读错误计入
 *   corrupt。同步小文件读与 {@link readSessionByHostPidSync} 同族口径（仅连接首次
 *   要求身份时发生一次）。
 */
function readPeerBaseSidsByHostPidSync(
  peerRoot: string,
  pid: number,
  workspace: string,
): { sids: string[]; corrupt: number } | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(peerBaseDir(peerRoot));
  } catch {
    return undefined; // 无 base 目录/不可读：无佐证证据（不猜）
  }
  const sids = new Set<string>();
  let corrupt = 0;
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const fileSessionId = entry.slice(0, -'.json'.length);
    let raw: string;
    try {
      raw = readFileSync(peerBaseFile(peerRoot, fileSessionId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; // 真缺席
      corrupt++;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      corrupt++;
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      corrupt++;
      continue;
    }
    const rec = parsed as Record<string, unknown>;
    const sessionId = rec['sessionId'];
    const cwd = rec['cwd'];
    if (
      typeof sessionId !== 'string' || sessionId.trim() === '' ||
      typeof cwd !== 'string' ||
      typeof rec['startedAt'] !== 'number' || typeof rec['lastSeen'] !== 'number'
    ) {
      corrupt++; // 非基记录形态（schema 判据不过）：不猜
      continue;
    }
    if (sessionId !== fileSessionId) {
      corrupt++; // 内部 sid 与文件名错位：篡改/错位形态 → 计入歧义面
      continue;
    }
    const recPid = rec['pid'];
    if (recPid === undefined) continue; // v0.9.4 以前存量基记录：无法归因宿主，不参与
    if (typeof recPid !== 'number' || !Number.isSafeInteger(recPid) || recPid <= 0) {
      corrupt++; // pid 字段坏：不猜
      continue;
    }
    if (recPid !== pid) continue; // 别的宿主进程
    if (cwd !== workspace) continue; // 别的工作区
    sids.add(sessionId);
  }
  return { sids: [...sids], corrupt };
}

/** 从 SDK 请求 extra 提取连接键（stdio：undefined → "__stdio__"）。 */
export function connectionKeyOf(extra: unknown): string {
  // v0.6（L1 透传纪律）：SDK extra 形状由传输层决定（stdio 下 undefined→常量键）。
  // 收窄为 unknown——家族注册器的 handler 把 extra 原样透传（alias 层与 server.tool
  // 双入口共用同一 handler，形状必须兼容两者）。
  return (extra as { sessionId?: string } | undefined)?.sessionId ?? "__stdio__";
}

export interface RegisterArgs {
  name: string;
  sessionId: string;
  role?: MemberRole;
  wakeToken?: string;
  // v0.6（DESIGN-V0.6.md §2.2 行 2）：regToken 身份锚定硬闸已砍除（个人/内部
  // 威胁模型不成立）。软身份校验保留：name_taken 同名显式拒、session_already_bound
  // 活性冲突拒（bug-12 语义）、同 (name, sid) 精确对重绑幂等成功（bug-02 语义）。
}

export interface RegisterOutcome {
  sessionKey: string;
  teamId: string;
  roster: TeamMember[];
  protocolDigest: string;
  warnings: string[];
  via: "hook" | "wake";
  /**
   * v0.7.1（红队四番战 边界-4 修复）：撤销本次注册的**队内轴**副作用。
   *
   * xc_identify 是两轴合一操作（先队内、后 peer）。v0.7.0 及以前 peer 轴失败时
   * 只把错误透出，队内轴的 names.json 绑定 / team.json 成员行 / 连接绑定全部
   * 留在盘上（回执还写着 `teamAxis.registered:true`）——调用方不能把错误当
   * 「无副作用」，重跑又会撞上自己刚建的状态（红队 g3-b4 复放：一次失败的
   * identify 之后 names.json 已绑、roster 已入、甚至成了 founderKey）。
   *
   * 本闭包把注册逆回「从未发生」：
   * - unbindName（条件删除：仍指向本 sid 才删，registry.ts 的回滚语义）；
   * - team.json：本次**新增**的成员行删掉（队伍本就空的 → 连 team.json 一起删，
   *   回到注册前的「无队伍」）；本次**已存在**的成员行恢复原 sid（不删别人的行）；
   * - identityStore 解绑（连接不再持有已不存在的身份）。
   * 幂等且**永不抛**：内部 IO 失败吞掉并审计，返回 `{ok:false,error}`——调用方
   * （peer 轴失败路径）据此在错误信封里如实披露，不把失败的回滚说成成功。
   */
  rollback: () => Promise<{ ok: boolean; error?: string }>;
}

/**
 * xc_identify 主体（双路径校验 + join default team）。
 * 成功后由本函数把身份绑定到 connectionKey（§2.3-2：校验通过即绑定）。
 * 抛出的 LockBusyError 由 tools.ts runCore 映射为 {error:"busy"} 信封。
 *
 * v0.5.3（安全对-1/a6 修复）：`options.peerRoot` 缺省 undefined——给出时（生产装配
 * 由 tools.ts 传 `peerRootFromEnv(deps.env)`），注册成功后会在机器全局基记录
 * `peers/base/<sid>.json` 上盖 `boundName` 队内绑定标记；peer 轴（xc_identify）
 * 据此识别「该 sid 已是队内成员身份」并强制验 regToken（跨工作区也可见）。
 */
export async function xcRegister(
  stateRoot: string,
  args: RegisterArgs,
  connectionKey: string,
  options: { peerRoot?: string } = {},
): Promise<RegisterOutcome> {
  return withRegistryThenTeamLocks(stateRoot, DEFAULT_TEAM_ID, () =>
    xcRegisterLocked(stateRoot, args, connectionKey, options, true));
}

/** 04：调用方已持 registry→team 组合锁的注册主体。 */
export async function xcRegisterLocked(
  stateRoot: string,
  args: RegisterArgs,
  connectionKey: string,
  options: { peerRoot?: string; allowMemberRebind?: boolean; preparedTeam?: TeamState } = {},
  locksHeld = false,
): Promise<RegisterOutcome> {
  const name = args.name.trim();
  if (!name) throw invalidParamsError("name is required");
  // v0.6.1（红队四番战 安全对-2 修复）：花名严格校验——拒绝任何会被 sanitizeKey
  // 静默归一到**碰撞键**的写法（全角/同形字/路径符/控制符/空白/连字符变形），
  // 与 peer 轴严格文法同一口径（两轴一致）；CJK 等规范键形名字不受影响。保留名
  // 校验（lead/default + peer 轴保留集 main/team-lead/user/system，安全对-5）
  // 随同一道闸。锁外快拒：hook/wake 任何路径都到不了绑定，零副作用。
  const nameCheck = validateMemberName(name);
  if (!nameCheck.ok) {
    throw new ToolError(
      { error: nameCheck.error, name: nameCheck.name, message: nameCheck.message },
      nameCheck.message,
    );
  }
  const agentKey = nameCheck.key;
  const sessionId = args.sessionId.trim();
  if (!sessionId) throw invalidParamsError("sessionId is required");
  const role: MemberRole = args.role ?? "peer";
  const teamId = DEFAULT_TEAM_ID;

  // 锁序 registry → team（§2.7-3）：M1 组合锁一次持有两把，整个校验+绑定+入队在其内。
  const registerLocked = async (): Promise<RegisterOutcome> => {
    const now = Date.now();
    const warnings: string[] = [];
    let via: "hook" | "wake";
    // v0.5.3（a6）：锚定记录（hook 路径读取；wake 路径为代写后的记录）——重绑属主
    // 校验要读它的 regToken，故提升到双路径分支之外声明。
    let sess: SessionRecord | undefined;
    // v0.6.1（验收员复验后定位修复）：hook 路径的 sid 归属/活性闸**查询结果**——
    // 在名字/sid 交叉校验之后才抛（见下方 `sidHolder` 处），以保住 v0.6.0 起文档化的
    // `name_taken` / `session_already_bound` 错误码契约（历史回归断言按旧码判）。
    let sidHolder: PeerRecord | undefined;
    // v0.9.1（G-11）：wakeToken 路径从消费掉的 nonce 取到的 voiceOwner（唤醒续跑
    // 证明；hook 路径恒 undefined）。绑定身份时转记到连接上。
    let consumedVoiceOwner: string | undefined;
    // 本次 bindName 写入前的完整记录；成员板提交失败时恢复原值，而非删除同 SID 旧绑定。
    let previousBinding: NameBinding | undefined;

    // ---- v0.2（DESIGN-V0.2 §7.4-I5/§7.3.3）：removed 成员的注册一律拒绝 ----
    // xc_team member-stop 后花名不释放（roster 记录保留）；重新启用必须由 lead 走
    // xc_team member-add 幂等重供给——供给流程会先把 roster state 置回 provisioning
    // 再发欢迎 prompt（W2 契约 §6.4），故正常的重供给注册不受此门影响。
    // 先于 wake/hook 分支：不给 removed 会话消费任何一次性 nonce 的机会。
    const teamNow = options.preparedTeam ?? await readTeam(stateRoot, teamId);
    if (teamNow !== undefined) {
      const stopped = teamNow.members.find((m) => m.key === agentKey && memberState(m) === "removed");
      if (stopped !== undefined) {
        throw new ToolError({
          error: "member_removed",
          name: agentKey,
          sessionId,
          teamId,
          message: `member "${agentKey}" was removed from team "${teamId}" (xc_team member-stop); ` +
            "re-enable it via the lead's xc_team member-add (idempotent reprovision)",
        });
      }
    }

    if (args.wakeToken !== undefined && args.wakeToken.trim() !== "") {
      // ---- 路径 2：wakeToken 回退（§2.3-4）----
      via = "wake";
      const nonce = args.wakeToken.trim();
      // 先读一次以给出精确错误（unknown/used/expired/mismatch），再原子消费。
      const stored = await readWakeNonce(stateRoot, nonce);
      if (stored === undefined) throw invalidParamsError(`wakeToken "${nonce}" is unknown`);
      if (stored.used === true) throw invalidParamsError(`wakeToken "${nonce}" was already used`);
      if (now - stored.ts > WAKE_INFLIGHT_MS) {
        throw invalidParamsError(`wakeToken "${nonce}" expired (TTL ${WAKE_INFLIGHT_MS} ms)`);
      }
      if (stored.agentKey !== agentKey || stored.sid !== sessionId) {
        throw invalidParamsError("wakeToken does not match this name/sessionId");
      }
      const member = teamNow?.members.find((row) => row.key === agentKey);
      // The roster is authoritative even when the team has no rows yet. A
      // one-shot ticket cannot create a missing member or bootstrap an identity.
      const authorization = authorizeWakeTicket(stored, member);
      if (!authorization.ok) {
        if (authorization.reason === "session-mismatch" && stored.provisionAttemptId === undefined) {
          await logEngineEvent(stateRoot, {
            event: "wake-target-rebound", teamId, name: agentKey,
            ticketSessionId: stored.sid, holderSessionId: member?.sessionId,
          });
          throw new ToolError({
            error: "wake_target_rebound", name: agentKey,
            ticketSessionId: stored.sid, holderSessionId: member?.sessionId,
            message: `wake ticket for "${agentKey}" targets ${stored.sid}, but the member now belongs to ${member?.sessionId}; the ticket was not consumed`,
          });
        }
        if (authorization.reason === "attempt-mismatch") {
          await logEngineEvent(stateRoot, {
            event: "member-add-superseded",
            teamId,
            name: agentKey,
            sessionId,
            attemptId: stored.provisionAttemptId,
            currentAttemptId: member?.provisionAttemptId ?? null,
            via: "welcome-register",
          });
          throw new ToolError({
            error: "member_provision_superseded",
            name: agentKey,
            sessionId,
            teamId,
            attemptId: stored.provisionAttemptId,
            currentAttemptId: member?.provisionAttemptId ?? null,
            message: `member "${agentKey}" provisioning attempt ${stored.provisionAttemptId} is no longer current; late welcome registration was refused`,
          });
        }
        throw new ToolError({
          error: "wake_ticket_not_authorized",
          name: agentKey,
          sessionId,
          reason: authorization.reason,
          holderSessionId: member?.sessionId,
          message: `${wakeTicketAuthorizationMessage(agentKey, authorization.reason, member, stored.sid)}; the ticket was not consumed`,
        });
      }
      // ---- v0.9.1 打回第 1 轮（V091-01/V091-02）：活会话跨 sid 冒名闸 ----
      // 背景（adv-1 裁决实测）：wake 路径明示不设 sid 活性闸（本分支下方注释），
      // 于是一次性唤醒 nonce 可被同工作区的**另一个已注册活会话**收割/抢先消费：
      // rogue 以受害者 (name, sid) 绑定成功并继承 voiceOwner（TC-2 端到端越权盖章），
      // 合法无头回合反被 "already used" 踢掉（TC-1 第 4 步，消息 10min 后误判 limbo）。
      // 修法（软校验，落在 consumeWakeNonce **之前**——拒掉时不消耗令牌，合法回合照常可用）：
      // 本进程若已是**另一个 sid** 的 peer 活注册会话（interactive/bg 心跳保鲜中），
      // 就没有合法理由消费别人的一次性唤醒令牌——那是给该 sid 新起的无头回合的。
      // 不误伤合法形态：
      // - 合法无头回合：--resume 每次都是新 MCP server 进程/新连接，注册时无任何
      //   peer 活记录（队内轴先于 peer 轴执行，tools-identify.ts 常规注册顺序）；
      //   即便某形态下 peer 轴先注册，其 sid 也是同一个（共享 sid）→ 相等 → 放行；
      // - 桌面/交互会话自己重连：走 hook 路径（有锚定记录），不消费 wakeToken。
      // 残余边界（如实声明）：无 peer 活记录的进程（如一次性脚本直连 MCP）仍可通过本闸
      // —— 但 nonce 真值已不在共享日志（V091-01：engine.jsonl/lifecycle 只落摘要），
      // 该形态必须去读 registry/wake/ 状态真源，与 README 已知限制 12（同机可读状态
      // 文件、不做密码学防御）同族；本闸挡的是「另一个真实成员会话」这一主攻击形态。
      if (options.peerRoot !== undefined) {
        const selfActive = (await scanPeers(options.peerRoot)).active.find((r) => r.pid === process.pid);
        if (selfActive !== undefined && selfActive.sessionId !== sessionId) {
          await logEngineEvent(stateRoot, {
            event: "wake-token-session-mismatch",
            teamId,
            agentKey,
            sessionId,
            heldBySessionId: selfActive.sessionId,
          });
          throw new ToolError({
            error: "wake_token_session_mismatch",
            name: agentKey,
            sessionId,
            message:
              `this connection is a live registered session of "${selfActive.sessionId}" and cannot consume a one-shot wake token for "${sessionId}": `
              + "wake tokens belong to the headless round newly spawned for the target sid. "
              + "Register with your own sessionId (hook path), or let the target session's own headless round register.",
          });
        }
      }
      // Name-index readability and deterministic occupancy refusals precede
      // consumption, under the same registry -> team combined lock.
      const names = await readNames(stateRoot);
      const existingBinding = names[agentKey];
      previousBinding = existingBinding;
      if (via !== "wake" && existingBinding && existingBinding.sessionId !== sessionId) {
        throw new ToolError({
          error: "name_taken",
          name: agentKey,
          boundSessionId: existingBinding.sessionId,
          message: `name "${agentKey}" is already bound to session "${existingBinding.sessionId}"; use the explicit takeover flow if that holder is dead`,
        });
      }
      const conflicting = Object.entries(names).find(
        ([otherName, binding]) => otherName !== agentKey && binding.sessionId === sessionId,
      );
      if (conflicting) {
        throw new ToolError({
          error: "session_already_bound",
          sessionId,
          boundName: conflicting[0],
          message: `session "${sessionId}" is already bound to name "${conflicting[0]}"`,
        });
      }
      const consumed = await consumeWakeNonce(stateRoot, nonce, { teamId, agentKey, sid: sessionId }, now);
      if (consumed === undefined) throw invalidParamsError(`wakeToken "${nonce}" is no longer usable`);
      // v0.9.1（G-11）：从消费掉的 nonce 取 voiceOwner（attemptWake 盖章的「本次唤醒
      // 续跑的原会话」）——下方绑定身份时转记到连接上，uservoice 盖章面据此承认
      // 共享 sid 的无头续跑（core/uservoice.ts 的放宽只认这一个来源）。
      consumedVoiceOwner = consumed.voiceOwner;
      // 服务端代写 sessions/<sid>.json：wakeToken 路径不依赖钩子落盘（§2.3-4 ②）。
      // v0.5.3（a6）：代写不得抹掉钩子已写的锚定令牌（保留既有 regToken；缺失则
      // 补铸一枚，令牌与后续 SessionStart 的延续逻辑同源）。
      //
      // v0.10.0（组 A / R6）：代写走 core/registry.ts anchorSessionForRegister（单一
      // 写入点）——除上述字段形状逐字节保持外，**活性翻回 running**（注册发生在回合内：
      // 模型刚发起 xc_identify 工具调用）。旧实现整体 spread 旧记录，上一次化身的
      // 陈旧 liveness（看门狗判亡翻成的 dead / 崩溃前悬停的 running）会被原样带回，
      // 「member-dead 之后翻 dead、重新 register 后翻回 running 或 idle」不闭环。
      // 迁移落 session-running 审计事件（prev 如实记 dead/idle/null）。
      //
      // v0.9.1 r4（V090-04，P2）：**不再写 boundName**（旧实现无条件
      // `boundName: agentKey`）。该字段在 v0.9.1 r3 起是「引擎供给的无头持有者」
      // 判据（core/config.ts engineHolderIsHeadless：行当前 sid 的记录带本名
      // boundName ⟺ 免开关成立）。旧写法可被交互会话**自签**：交互会话经
      // xc_identify({takeover:true}) 接管已死引擎成员花名（joinTeam 保留
      // identity="engine"、只换 sid）后，在 wake_enabled=true 期被 dispatch
      // 唤醒——wake prompt 身份行显式携带 wakeToken——接管方用它走本路径即可把
      // boundName 写进自己的会话记录；此后用户把 config.json 改
      // {"wake_enabled":false} 也无效（resolveWakeGate 对 engine 标行免开关放行），
      // G-7「全局开关保护交互会话」被一次 takeover + 一次唤醒期派单永久解除
      // （裁决证据链 r3-c3b：stubCallsToB=2、bypassedUserDisable=true）。
      // 修后 boundName 的**唯一**写入路径 = member-add 供给代写
      // （mcp/tools-team.ts Phase 3，供给即无头会话、攻击者无法让引擎为自己的
      // 交互 sid 代写）；本路径只做「不依赖钩子落盘」的记录锚定，不替代供给链。
      // 既有记录已带的 boundName 经 anchorSessionForRegister 的 spread 原样保留
      // （合法成员的记录本就由 member-add 盖过，重写不丢）；记录缺失/无 boundName
      // （交互会话钩子锚定形态）→ 保持缺失，免开关不成立（回落 file/env/默认层，fail-safe）。
      try {
        sess = await anchorSessionForRegister(stateRoot, sessionId, { cwd: process.cwd(), now });
      } catch (error) {
        throw wakeTicketCommitError("session-anchor", error);
      }
    } else {
      // ---- 路径 1：hook 锚定（§2.3-1/3）----
      via = "hook";
      sess = await readSession(stateRoot, sessionId);
      if (sess === undefined) {
        throw new ToolError({
          error: "session_not_anchored",
          sessionId,
          message:
            `no session record for "${sessionId}": the SessionStart hook did not anchor this session; ` +
            "use a wakeToken (headless rounds) or verify the hook ran",
        });
      }
      // ---- v0.6.1（红队四番战 安全对-1 修复，P0）：sid 归属/活性硬闸 ----
      // 该 sid 已被**另一个活进程**注册（peer 轴活记录：pid 存活 ∧ lastSeen 由
      // 15s 心跳保鲜）时拒绝——与 peer 轴 session_id_in_use 同一语义、同一实现
      // （findLiveSessionIdHolder，core/peerregistry.ts）。旧实现只验「workspace
      // 锚定记录存在 ∧ 花名未被别的 sid 绑」，而锚定记录同工作区任意会话可读、
      // sid 本身经 xc_overview 的 members[].sessionId 公开——零凭据冒名成立
      // （红队 sec1：rogue 用受害者 sid 注册成功，并以其身份派单/读箱）。
      // 不误伤合法流程：本进程自己的记录豁免（agent 重试/重连的幂等重注册）；
      // 死记录不在 active（只读扫描，惰性清扫留给花名 claim 路径）——会话重启/
      // 续跑（--resume 同 sid、新进程）照常重绑。wake 路径不设本闸：一次性 nonce
      // 已是更强的归属证明，且无头回合与交互会话可能同 sid 并存，误闸会破坏合法
      // 唤醒流程。
      // v0.6.1（验收员复验后定位修复）：闸口查询改用**只读扫描**（sweep:false），
      // 且抛错点移到名字/sid 交叉校验之后——前者避免把死前任的 peer 记录提前删掉
      // 而使 peer-name-reclaimed 接管留痕失明；后者保住 v0.6.0 文档化的
      // name_taken / session_already_bound 错误码（不同名占用 sid 的旧语义在前）。
      // 冒名主场景（同花名 + 他人 sid）两个旧校验都放行，仍由本闸以
      // session_id_in_use 硬拒，P0 防护不减弱。
      if (options.peerRoot !== undefined) {
        sidHolder = await findLiveSessionIdHolder(options.peerRoot, sessionId);
      }
      const ageMs = now - sess.lastSeen;
      if (ageMs > STALE_LASTSEEN_WARN_MS) {
        warnings.push(`session lastSeen is ${Math.round(ageMs / 60000)}m old (warn only, not rejected)`);
      }
    }

    // Name/sid occupancy was checked before wake-ticket consumption above.
    if (via === "hook") {
      const hookNames = await readNames(stateRoot);
      const hookBinding = hookNames[agentKey];
      previousBinding = hookBinding;
      if (hookBinding && hookBinding.sessionId !== sessionId) {
        throw new ToolError({
          error: "name_taken",
          name: agentKey,
          boundSessionId: hookBinding.sessionId,
          message:
            `name "${agentKey}" is already bound to session "${hookBinding.sessionId}" — `
            + "if that session is dead (crashed), re-run xc_identify with takeover:true to take the name over "
            + "(its open tasks are requeued with receipts; a live holder is refused with takeover_live_holder)",
        });
      }
      const hookConflict = Object.entries(hookNames).find(
        ([otherName, binding]) => otherName !== agentKey && binding.sessionId === sessionId,
      );
      if (hookConflict) {
        throw new ToolError({
          error: "session_already_bound",
          sessionId,
          boundName: hookConflict[0],
          message: `session "${sessionId}" is already bound to name "${hookConflict[0]}"`,
        });
      }
    }

    if (via === "hook" && options.allowMemberRebind !== true) {
      const member = teamNow?.members.find((row) => row.key === agentKey);
      if (member !== undefined && (member.state === "provisioning"
        || (member.sessionId !== "" && member.sessionId !== sessionId))) {
        throw new ToolError({
          error: "name_taken",
          name: agentKey,
          boundSessionId: member.sessionId,
          message:
            `name "${agentKey}" is held by member session "${member.sessionId}"` +
            (member.state === "provisioning"
              ? " while provisioning; only its current welcome ticket may bind it"
              : " — a missing names.json entry does not release an occupied roster row; use the explicit takeover flow if that holder is dead"),
        });
      }
    }

    // ---- v0.6.1（安全对-1 修复，P0）：sid 归属/活性硬闸的抛错点 ----
    // 放在名字/sid 交叉校验之后：文档化的 name_taken / session_already_bound 先行
    // （保住 v0.6.0 错误码契约），本闸兜住「同花名 + 他人 sid」的零凭据冒名
    // （旧实现在这条路径上完全放行，红队 sec1 即由此得手）。
    // v0.7.1（红队四番战 并发与-1 修复）：文案经 describeSessionIdConflict 分流——
    // 冲突对象持有**同一个** sid（同一会话被两个活进程重复拉起）时不再误述
    // "another live session … use your own id"，payload 增 sameSessionId 供程序化判断。
    if (sidHolder !== undefined) {
      const conflict = describeSessionIdConflict(sidHolder, sessionId);
      throw new ToolError(conflict.payload, conflict.text);
    }

    // ---- v0.6（DESIGN-V0.6.md §2.2 行 2）：重绑属主硬闸（identity_token_required）砍除 ----
    // (name, sid) 精确对重绑从「须出示 regToken」降级为**幂等成功**（bug-02 语义：
    // 同一对重绑照常刷新 lastSeen/成员记录；不同 sid 抢名仍 name_taken 显式拒）。
    // 威胁模型声明随 README 更新：同机冒充不做密码学防御（与 v0.5 L2 口径延续）。

    // 先绑名（registry），后 team 入队；入队失败时恢复写入前的名字记录（§2.7-3 原顺序）。
    const rollbackNameBinding = async (): Promise<void> => {
      const currentNames = await readNames(stateRoot);
      if (currentNames[agentKey]?.sessionId !== sessionId) return;
      if (previousBinding !== undefined) {
        await bindName(stateRoot, agentKey, previousBinding);
      } else {
        await unbindName(stateRoot, agentKey, sessionId);
      }
    };
    try {
      await bindName(stateRoot, agentKey, { sessionId, role, registeredAt: now });
    } catch (error) {
      if (via === "wake") throw wakeTicketCommitError("name-bind", error);
      throw error;
    }
    let team: TeamState;
    let join: Awaited<ReturnType<typeof joinTeam>>;
    try {
      join = await joinTeam(stateRoot, teamId, agentKey, sessionId, role, now, warnings, options.preparedTeam);
      team = join.team;
    } catch (err) {
      if (via === "wake") {
        let rollbackError: string | undefined;
        try {
          await rollbackNameBinding();
        } catch (error) {
          rollbackError = error instanceof Error ? error.message : String(error);
        }
        const failure = wakeTicketCommitError("member-bind", err);
        if (rollbackError !== undefined) {
          failure.payload['rollbackError'] = rollbackError;
          failure.payload['message'] = `${failure.payload['message']}; name-binding rollback also failed: ${rollbackError}`;
          failure.message = `${failure.message}; name-binding rollback also failed: ${rollbackError}`;
        }
        throw failure;
      }
      await rollbackNameBinding();
      throw err;
    }

    // ---- v0.5.3（安全对-3/a8 修复）：队内绑定标记盖章 ----
    // 注册成功 ⇒ 该 sid 已是队内成员身份。把 boundName 盖到机器全局基记录
    //（peers/base/<sid>.json，跨工作区可见）上，peer 轴 xc_identify 据此识别
    //「受保护 sid」并强制验锚定令牌——堵住「任意花名 + 队内成员真 sid」的 peer
    // 冒充。基记录缺失时按注册事实补建（cwd=进程工作区；regToken 与 workspace 侧
    // 锚定记录同值）；盖章失败只审计不回滚注册（保护是尽力面，注册本身已验证）。
    //
    // v0.9.7（I1/V096-15 修复）：盖章从「字段白名单整记录重建」改为**合并写**。
    // 旧实参只列 sessionId/cwd/source/startedAt/lastSeen/permissionMode/regToken/
    // boundName——SessionStart 钩子 v0.9.4（A1）起写进基记录的宿主 **pid 投影**
    //（hooks/session-start.ts，与 workspace 侧 sessions/<sid>.json 同值同口径）不在
    // 其中，identify 一成功即把机器全局面的 pid 证据抹掉：跨工作区对读失真 + 开启档
    // 采纳护栏 5 的宿主佐证面（readPeerBaseSidsByHostPidSync 按 pid 归因）在 identify
    // 后的窗口期缺席 → 本会话连接被拒回落 2 次调用（45-v096 验收 V096-15，P2）。
    // 修法（47-v097 方案 I1）：以旧记录为底稿（本块上方已 readPeerBaseRecord 读过，
    // 同一把 registry→team 组合锁内），本次盖章字段以最新为准覆盖，pid 及其他既有
    // 字段（含白名单外的未来/外部字段）原样保留；writePeerBaseRecord 本身即
    // tmp+rename 原子写（core/atomic.ts）。
    if (options.peerRoot !== undefined) {
      try {
        const base = await readPeerBaseRecord(options.peerRoot, sessionId);
        // 令牌取值：workspace 侧锚定记录的 regToken 优先；它缺（旧锚）时保留基记录
        // 既有值。**绝不凭空铸造**——模型只见过 SessionStart 注入的那一枚，写一枚
        // 它没见过的令牌会把合法的 peer 注册锁死。
        const stampToken = sess?.regToken ?? base?.regToken;
        await writePeerBaseRecord(options.peerRoot, {
          ...(base ?? {}), // 合并写：pid 与一切既有字段保留（旧记录缺省时为空底稿）
          sessionId,
          cwd: base?.cwd ?? process.cwd(),
          source: base?.source ?? null,
          startedAt: base?.startedAt ?? now,
          lastSeen: base?.lastSeen ?? now,
          ...(stampToken !== undefined ? { regToken: stampToken } : {}),
          boundName: agentKey, // 冲突字段以最新为准（陈旧绑定标记被本次注册名覆盖）
        });
        if (base === undefined) {
          await logEngineEvent(stateRoot, {
            event: "bound-name-stamp-created-base",
            teamId,
            agentKey,
            sessionId,
          });
        }
      } catch (error) {
        await logEngineEvent(stateRoot, {
          event: "bound-name-stamp-failed",
          teamId,
          agentKey,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const sessionKey = `xc:${teamId}:${agentKey}`;
    identityStore.bind(connectionKey, {
      sessionKey,
      teamId,
      name,
      agentKey,
      sessionId,
      role,
      boundAt: now,
      // v0.9.1（G-11）：wakeToken 路径把 nonce 的 voiceOwner 转记到连接身份——
      // 本连接=该 sid 的唤醒续跑，uservoice 盖章据此承认（共享 sid 不再被
      // session-id-held-elsewhere 一票否决）。hook 路径恒缺失（无 nonce 证明），
      // 外部会话/peer 冒充的拒绝线不放松。旧 nonce（无 voiceOwner 字段）→ 缺失，
      // 行为与 v0.9.0 一致（fail-closed 方向）。
      ...(via === "wake" && consumedVoiceOwner !== undefined ? { voiceOwner: consumedVoiceOwner } : {}),
    });

    await logEngineEvent(stateRoot, {
      event: "register",
      teamId,
      agentKey,
      sessionId,
      via,
      warnings: warnings.length,
    });

    // v0.7.1（边界-4 修复）：交出「撤销本次队内注册」的闭包。调用方（xc_identify
    // 常规注册路径）在 peer 轴失败时调它，把队内轴逆回注册前；锁序与注册一致
    // （registry → team）。永不抛：任何 IO 失败只审计，由调用方如实披露
    // `teamAxis.rolledBack:false`。
    const rollback = async (): Promise<{ ok: boolean; error?: string }> => {
      try {
        let holderChanged = false;
        await withRegistryThenTeamLocks(stateRoot, teamId, async () => {
          const current = await readTeam(stateRoot, teamId);
          const row = current?.members.find((m) => m.key === agentKey);
          holderChanged = row !== undefined && row.sessionId !== sessionId;
          if (holderChanged) return;
          await unbindName(stateRoot, agentKey, sessionId);
          if (current === undefined) return;
          if (join.memberExisted) {
            // 既有成员行：只把 sid 恢复原值（这行可能是别人的在途状态载体）。
            const idx = current.members.findIndex((m) => m.key === agentKey);
            if (idx >= 0 && join.previousSessionId !== undefined && join.previousSessionId !== sessionId) {
              current.members[idx] = { ...current.members[idx]!, sessionId: join.previousSessionId };
              await writeTeam(stateRoot, current);
            }
            return;
          }
          current.members = current.members.filter((m) => !(m.key === agentKey && m.sessionId === sessionId));
          if (current.members.length === 0 && join.created) {
            // 本次注册把队伍建出来的（本人是首个成员）→ 连 team.json 一起撤，
            // 回到注册前的「无队伍」。roster 已空而队伍是既有的，不删文件。
            await rm(teamFile(stateRoot, teamId), { force: true });
            return;
          }
          await writeTeam(stateRoot, current);
        });
        if (holderChanged) {
          await logEngineEvent(stateRoot, {
            event: "register-rollback-refused",
            teamId,
            agentKey,
            sessionId,
            reason: "member-holder-changed",
          });
          return { ok: false, error: `member "${agentKey}" is no longer held by session "${sessionId}"; rollback refused to overwrite the new holder` };
        }
        identityStore.unbind(connectionKey);
        await logEngineEvent(stateRoot, {
          event: "register-rolled-back",
          teamId,
          agentKey,
          sessionId,
          reason: "peer-axis-registration-failed",
        });
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await logEngineEvent(stateRoot, {
          event: "register-rollback-failed",
          teamId,
          agentKey,
          sessionId,
          error: message,
        });
        return { ok: false, error: message };
      }
    };

    return {
      sessionKey,
      teamId,
      roster: team.members,
      protocolDigest: PROTOCOL_DIGEST,
      warnings,
      via,
      rollback,
    };
  };
  return locksHeld ? registerLocked() : withRegistryThenTeamLocks(stateRoot, teamId, registerLocked);
}

/** team 入队：不存在则建队（首个注册者=founderKey，§2.2）；存在则 upsert 成员。
 *  v0.5.1（故障注-5 修复）：team.json 缺失但有残迹（邮箱/快照）时建队不再静默
 *  ——noteTeamReset 产出告警进注册响应的 warnings 并落 `team-reset-detected` 审计。
 *  v0.7.1（边界-4 修复）：返回 `memberExisted`/`previousSessionId`——注册回滚
 *  需要知道「这一行是不是本次新建的、原来绑的是哪个 sid」，才能把 team.json 逆回
 *  注册前而不动别人的行。 */
async function joinTeam(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  sessionId: string,
  role: MemberRole,
  now: number,
  warnings: string[],
  prepared?: TeamState,
): Promise<{ team: TeamState; created: boolean; memberExisted: boolean; previousSessionId?: string }> {
  const found = prepared ?? await readTeam(stateRoot, teamId);
  if (found === undefined) {
    const resetWarning = await noteTeamReset(stateRoot, teamId);
    if (resetWarning !== undefined) warnings.push(resetWarning);
    const member: TeamMember = { key: agentKey, sessionId, role, joinedAt: now, lastSeen: now };
    const created = newTeamState({ teamId, name: teamId, founderKey: agentKey, founder: member, now });
    await writeTeam(stateRoot, created);
    return { team: created, created: true, memberExisted: false };
  }
  const idx = found.members.findIndex((m) => m.key === agentKey);
  if (idx >= 0) {
    // 重复注册：同名字刷新（会话重启换 sid 也在此更新）。
    const previousSessionId = found.members[idx]!.sessionId;
    found.members[idx] = { ...found.members[idx]!, sessionId, role, lastSeen: now };
    await writeTeam(stateRoot, found);
    return { team: found, created: false, memberExisted: true, previousSessionId };
  }
  found.members.push({ key: agentKey, sessionId, role, joinedAt: now, lastSeen: now });
  await writeTeam(stateRoot, found);
  return { team: found, created: false, memberExisted: false };
}
