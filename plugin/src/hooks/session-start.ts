/**
 * M4 hooks-and-face: SessionStart hook — identity anchoring + v0.3 peer 基记录。
 *
 * v0.2 behavior（DESIGN.md §2.3-1、§7 M4）：写/刷新 registry/sessions/<sessionId>.json，
 * 再用严格单键 additionalContext 注入会话身份。
 *
 * v0.3 增量（DESIGN-V0.3.md §3.1、§10.1）：
 * 1. 额外写**机器全局**的 peer 基记录 peers/base/<sessionId>.json：
 *    { sessionId, cwd, permissionMode, source, startedAt, lastSeen }。
 *    permissionMode 来自钩子 stdin 载荷的 permission_mode/mode（实测载荷含
 *    "permission_mode":"yolo" / "mode":"yolo"，FEASIBILITY-V0.3 §1.2）；
 *    它是 mode-parity 自动档的档类真源（收方档类 + 发方档类都出自这里）。
 * 2. 注入文案追加一行 peer 注册指引（xc_identify）。
 *
 * v0.9.4 增量（39-v094 方案 §二 组A）：
 * - **A1 成员 pid 证据**：会话记录与 peer 基记录补 `pid`（宿主进程 pid，见
 *   {@link hookSessionPid} 的取值口径）——memberLiveness 的 pid 判据（pid-dead）
 *   与看门狗的成员死亡检测据此在「无 peer 注册记录的引擎成员」上也能成立；
 * - **A6 唤醒一次到位（机制合并）**：本钩子消费以本 sid 为目标的**唤醒票据**
 *   （registry/wake/<nonce>.json，一次性、非目标 sid 拒）并**自动绑定身份**
 *   （队内轴 names.json/roster + peer 轴基记录 boundName 盖章），不经模型回合；
 *   成员被唤醒后的首回合因此只需 xc_claim（wake prompt 的行动行同步改口径）。
 *
 * v0.9.5 增量（41-v095 方案 §一 组A）：
 * - **A1（V094-02）ppid 采纳默认关**：上面的 A6 票据消费+自动绑定随之**默认关**
 *   （`XC_ADOPT_BY_PPID=1` 才启用，core/registry.ts adoptByPpidEnabledFromEnv）——
 *   默认把票据留给模型回合的 wakeToken xc_identify 兜底（2 次调用），宁可多一次
 *   调用，不许 ppid 采纳在多会话宿主上错绑身份；
 * - **A6（V094-03）钩子消费失败回滚票据**：启用档下票据已置 used 而绑定失败
 *   （锁忙/花名被别人持有/本会话已有别的 boundName）时，把票据恢复未用形态
 *   （core/registry.ts restoreWakeNonce）——wake prompt 承诺的 wakeToken 兜底路径
 *   不再因「已消费」断裂（旧实现只审计不回滚，兜底必失败）。
 *
 * v0.9.6 r2 增量（回二 V096-12，P1）：**会话↔server 进程绑定锚**——开启档票据消费
 * 成功后枚举宿主子进程里本插件的 MCP server（cmdline 匹配
 * <pluginRoot>/dist/mcp/server.mjs；宿主同时携带其他插件的 server.mjs，必须按插件
 * 根路径限定），把「本会话 ↔ 该 server 进程 pid」写成绑定锚
 * （registry/adopt-anchor/<serverPid>.json，core/registry.ts AdoptAnchor）。MCP
 * 连接的 ppid 采纳据此获得「我就是这个会话」的自证通道（server pid 是活进程事实，
 * 零痕迹会话无法借他人记录冒名）。恰一个本插件 server 子进程才写；零个/多个不写并
 * 审计（adopt-anchor-written / adopt-anchor-skipped）——锚缺失时采纳面一律拒绝
 * （fail-closed，回落 wakeToken 票据兜底）。默认档不写锚（行为逐字节不变）。
 *
 * v0.9.6 r3 增量（回三 V096-21，P1）：**绑定锚归属闸**——回二的「恰一个 server 子
 * 进程」判据无法回答「这个子进程属于哪个会话」（正是写锚要解决的问题本身）：实测
 * 受害者会话的钩子把锚写到先于其在位的外来 server 子进程（宿主下恰一个本插件
 * server）→ 恶意连接读自身 pid 的锚全吻合 → 零凭据采纳受害者。修法：宿主必须是
 * **本会话的唤醒子 CLI**——宿主 cmdline 含 `--resume <本 sid>`（engine spawnDirect
 * 的拉起形态）才写锚；桌面 app-server/交互宿主（非 --resume）一律不写锚（该拓扑
 * 归属不可判定，采纳回落票据兜底）。server 侧护栏 6b（mcp/identity.ts）独立复核
 * 同一宿主事实，双向闭合。
 *
 * v0.10.0 增量（C2 / R1 / G-27）：**状态根解析的漂移审计**——resolveHookContext 的
 * 状态根改走既存根发现（core/paths.ts resolveStateRootWithDiscovery：向上 ≤12 层找
 * 既存协作根、起点在 `.crosschat` 里时向内归一，不再按 cwd 裸拼）之后，本钩子在
 * 会话记录刷新**之前**调用 shared.ts 的 auditStateRootResolution：解析结果不是裸拼
 * 时落 `state-root-resolved{root, via}`，与注册表记录里的根不一致时再落
 * `state-root-drift{registered, resolved}`（正常路径零新增日志）。
 *
 * 降级规则不变：无 sessionId → 不锚定（静默 exit 0）；任何异常 → engine.jsonl 审计 → exit 0。
 *
 * Build entry: dist/hooks/session-start.mjs (scripts/build.mjs).
 */
import {
  auditHookFailure,
  auditStateRootResolution,
  boundNamesForSession,
  emitAdditionalContext,
  HOOK_LOCK_WAIT_MS,
  logHookEvent,
  peerRootFromEnv,
  readHookPermissionMode,
  readPeerBaseRecord,
  readStdinPayload,
  refreshSessionRegistration,
  resolveHookContext,
} from './shared.js';
// v0.9.4（A6）：票据消费 + 身份绑定的 M1 原语（M4 → M1 纪律：只 import core）。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  adoptByPpidEnabledFromEnv,
  consumeWakeTicketForSession,
  probeHostResumeSidSync,
  readNames,
  readSession,
  readWakeNonce,
  restoreWakeNonce,
  writeAdoptAnchor,
  writeNames,
  writeSession,
} from '../core/registry.js';
import { authorizeWakeTicket } from '../core/wake-ticket-authorization.js';
import { readTeam, writeTeam } from '../core/teamstate.js';
import { LockBusyError, withRegistryLock, withRegistryThenTeamLocks } from '../core/lock.js';
import { DEFAULT_TEAM_ID } from '../core/types.js';
import { readPeerStateRootAnchorSync, upsertPeerBaseRecord } from '../core/peerdir.js';
import { logEngineEvent } from '../core/log.js';
import { isUsableStateRootAnchor } from '../core/paths.js';
import { PLUGIN_VERSION } from '../core/version.js';

/**
 * v0.9.4（A1）：本会话的**宿主进程 pid**（写进会话记录/基记录的 pid 证据）。
 *
 * 取值口径（写死，勿改）：钩子进程自身是短命的——hooks.json `type:"process"` +
 * timeoutMs 10000，写完 additionalContext 即退出。记它自己的 pid，秒级之后就是
 * 「进程已亡」，memberLiveness 的 pid 判据会把每个**活**会话误判成 pid-dead
 * （成员死亡告警全面误报）。因此记的是**拉起本钩子的宿主会话进程**（钩子的父进程）：
 * 桌面会话的宿主进程 / 无头 --resume 的 CLI 进程——杀它即会话亡，正是 A1 验收
 * 「kill 该 pid 后 90s 内 member-dead 恰一条」要观测的对象。
 * 取不到（ppid 非法/0）→ undefined（无 pid 证据，判据不参与，不猜）。
 */
export function hookSessionPid(): number | undefined {
  const ppid = process.ppid;
  return Number.isSafeInteger(ppid) && ppid > 0 ? ppid : undefined;
}

// ---------------------------------------------------------------------------
// v0.9.6 r2（V096-12）：会话↔server 进程绑定锚（采纳护栏 6 的数据源）
// ---------------------------------------------------------------------------

/** 绑定锚枚举的轮询拍点（毫秒偏移；首拍命中即写，未命中逐拍重试，总窗 ~1.6s）。 */
export const ADOPT_ANCHOR_POLL_SCHEDULE_MS: readonly number[] = [0, 800, 1600];

/** cmdline 归一化（Windows 路径分隔/大小写不敏感语义）。 */
function normalizePathForMatch(value: string): string {
  return value.replaceAll('\\', '/').toLowerCase();
}

/**
 * 本插件 MCP server 的 cmdline 判据（归一化后的绝对路径片段）。
 * pluginRoot 取 ZCODE_PLUGIN_ROOT（生产钩子由宿主注入），缺省从本钩子自身位置推导
 * （构建产物 <pluginRoot>/dist/hooks/session-start.mjs → 上两级即插件根）。测试经
 * {@link listPluginServerChildPids} 的 options 显式注入 enumerate/marker，不依赖推导。
 */
function pluginServerMarker(pluginRoot: string): string {
  return normalizePathForMatch(join(pluginRoot, 'dist', 'mcp', 'server.mjs'));
}

function defaultPluginRoot(): string {
  const fromEnv = process.env['ZCODE_PLUGIN_ROOT'];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  try {
    return dirname(dirname(fileURLToPath(import.meta.url)));
  } catch {
    return process.cwd();
  }
}

/**
 * 宿主子进程枚举（PowerShell Get-CimInstance；wmic 在新 Win11 已移除——实测本机
 * 26300 不可用）。单拍实测 ~0.74s。失败/超时/解析不出 → []（fail-closed：无锚 →
 * 采纳面护栏 6 拒绝，回落 wakeToken 票据兜底）。
 */
function enumerateHostChildrenViaCim(hostPid: number): Array<{ pid: number; commandLine: string }> {
  try {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${hostPid}' | `
        + 'Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress',
      ],
      { timeout: 6_000, encoding: 'utf8', windowsHide: true },
    );
    const stdout = (result.stdout ?? '').trim();
    if (result.status !== 0 || stdout === '') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return [];
    }
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const out: Array<{ pid: number; commandLine: string }> = [];
    for (const row of rows) {
      if (typeof row !== 'object' || row === null) continue;
      const rec = row as Record<string, unknown>;
      const pid = rec['ProcessId'];
      const commandLine = rec['CommandLine'];
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) continue;
      out.push({ pid, commandLine: typeof commandLine === 'string' ? commandLine : '' });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * v0.9.6 r2（V096-12）：枚举宿主进程的直接子进程里**本插件的 MCP server**。
 * 判据 = cmdline 归一化后包含 `<pluginRoot>/dist/mcp/server.mjs`——宿主同时携带其他
 * 插件的 server.mjs（实测：video-generation/zcode-context/pdf 等），必须按插件根
 * 路径限定，不能只匹配文件名。
 */
export function listPluginServerChildPids(
  hostPid: number,
  options: {
    pluginRoot?: string;
    enumerate?: (hostPid: number) => Array<{ pid: number; commandLine: string }>;
  } = {},
): number[] {
  if (!Number.isSafeInteger(hostPid) || hostPid <= 0) return [];
  const marker = pluginServerMarker(options.pluginRoot ?? defaultPluginRoot());
  const rows = (options.enumerate ?? enumerateHostChildrenViaCim)(hostPid);
  const pids: number[] = [];
  for (const row of rows) {
    if (normalizePathForMatch(row.commandLine).includes(marker)) pids.push(row.pid);
  }
  return pids;
}

/**
 * v0.9.6 r2（V096-12）：写**会话↔server 进程绑定锚**（core/registry.ts AdoptAnchor；
 * 采纳护栏 6 的数据源）。票据消费成功后调用（仅开启档到达此处；默认档行为不变）。
 *
 * 纪律：
 * - **宿主必须是本会话的唤醒子 CLI**（v0.9.6 r3，V096-21）：宿主 cmdline 须含
 *   `--resume <本 sid>`（引擎 spawnDirect 的拉起形态）——桌面 app-server/交互宿主
 *   一律不写锚：一个宿主挂多个会话/多条 server 连接时，钩子无法把「唯一的本插件
 *   server 子进程」归属到具体会话（回二实测 R4：外来 server 子进程被误绑受害者
 *   sid → 零凭据采纳）。锚缺失时采纳面护栏 6 一律拒绝（fail-closed），回落
 *   wakeToken 票据兜底 2 次调用；
 * - **恰一个本插件 server 子进程才写**——零个（枚举失败/server 未起/启动序未到）与
 *   多个（无法归属到具体连接）都不写；
 * - 轮询兜底启动序（钩子先于 server 拉起的形态）：未命中逐拍重试（总窗 ~1.6s+枚举
 *   耗时），首拍命中立即写；
 * - 尽力而为：任何异常只审计（auditHookFailure），钩子永不失败；
 * - 审计事件 adopt-anchor-written / adopt-anchor-skipped（reason: no-host-pid |
 *   host-cmdline-unavailable | host-not-wake-resume | host-resume-sid-mismatch |
 *   no-server-child | ambiguous-server-children）。
 */
export async function writeAdoptAnchorsForHostServers(input: {
  stateRoot: string;
  sessionId: string;
  hostPid: number | undefined;
  now: number;
  /** 测试注入（替代真实 PowerShell 宿主 cmdline 探测）。 */
  hostProbe?: { available: boolean; resumeSid?: string };
  /** 测试注入（替代真实 PowerShell 枚举）。 */
  lister?: (hostPid: number) => number[];
  /** 测试注入（缩短/取消轮询）。 */
  pollScheduleMs?: readonly number[];
}): Promise<void> {
  try {
    if (input.hostPid === undefined) {
      await logEngineEvent(input.stateRoot, {
        event: 'adopt-anchor-skipped', reason: 'no-host-pid', sessionId: input.sessionId,
      }).catch(() => undefined);
      return;
    }
    // v0.9.6 r3（V096-21）：宿主唤醒子归属闸——宿主 cmdline 必须含 --resume <本 sid>。
    // 非唤醒子宿主（桌面 app-server 承载多会话/交互 CLI）上「唯一 server 子进程」无法
    // 归属到本会话（回二 R4 实测外来子进程被误绑）→ 一律不写锚。
    const hostProbe = input.hostProbe ?? probeHostResumeSidSync(input.hostPid);
    if (!hostProbe.available) {
      await logEngineEvent(input.stateRoot, {
        event: 'adopt-anchor-skipped', reason: 'host-cmdline-unavailable', sessionId: input.sessionId, hostPid: input.hostPid,
      }).catch(() => undefined);
      return;
    }
    if (hostProbe.resumeSid === undefined || hostProbe.resumeSid !== input.sessionId) {
      await logEngineEvent(input.stateRoot, {
        event: 'adopt-anchor-skipped',
        reason: hostProbe.resumeSid === undefined ? 'host-not-wake-resume' : 'host-resume-sid-mismatch',
        sessionId: input.sessionId,
        hostPid: input.hostPid,
        ...(hostProbe.resumeSid !== undefined ? { resumeSid: hostProbe.resumeSid } : {}),
      }).catch(() => undefined);
      return;
    }
    const schedule = input.pollScheduleMs ?? ADOPT_ANCHOR_POLL_SCHEDULE_MS;
    const lister = input.lister ?? ((pid: number) => listPluginServerChildPids(pid));
    let serverPids: number[] = [];
    for (const delay of schedule) {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      serverPids = lister(input.hostPid);
      if (serverPids.length > 0) break;
    }
    if (serverPids.length === 0) {
      await logEngineEvent(input.stateRoot, {
        event: 'adopt-anchor-skipped', reason: 'no-server-child', sessionId: input.sessionId, hostPid: input.hostPid,
      }).catch(() => undefined);
      return;
    }
    if (serverPids.length > 1) {
      await logEngineEvent(input.stateRoot, {
        event: 'adopt-anchor-skipped', reason: 'ambiguous-server-children', count: serverPids.length,
        sessionId: input.sessionId, hostPid: input.hostPid,
      }).catch(() => undefined);
      return;
    }
    const serverPid = serverPids[0]!;
    await writeAdoptAnchor(input.stateRoot, {
      sessionId: input.sessionId,
      hostPid: input.hostPid,
      serverPid,
      ts: input.now,
    });
    await logEngineEvent(input.stateRoot, {
      event: 'adopt-anchor-written', sessionId: input.sessionId, hostPid: input.hostPid, serverPid,
    }).catch(() => undefined);
  } catch (error) {
    await auditHookFailure(input.stateRoot, 'session-start-adopt-anchor', error);
  }
}

/** v0.9.4（A6）：一次票据消费 + 自动绑定的结局（审计/测试用）。 */
export interface WakeTicketBindingOutcome {
  /** true = 票已消费且身份绑定落地；false = 无票可消或状态冲突（模型回合兜底）。 */
  bound: boolean;
  /** 票据签发的花名（无票时缺省）。 */
  name?: string;
  /** 结局细目（审计事件 reason 同值）。 */
  detail: 'bound' | 'no-ticket' | 'name-bound-elsewhere' | 'bound-name-conflict' | 'lock-busy' | 'ticket-revoked'
    | 'member-missing' | 'empty-session-id' | 'session-mismatch' | 'provisioning' | 'attempt-mismatch' | 'removed' | 'failed';
}

/**
 * v0.9.4（A6）：**唤醒票据一次性消费 + 身份自动绑定**（SessionStart 钩子专用，
 * 不经模型回合——「唤醒一次到位」的机制本体）。
 *
 * 顺序（消费先行，绑定随后）：
 * 1. {@link consumeWakeTicketForSession} 按 sid 找票并原子置 used（registry 锁内）——
 *    只认 sid/issuedToSid 都指向本会话的票（非目标 sid 拒）；无票 = 普通会话启动，
 *    零副作用返回；
 * 2. 冲突预检（只读）：花名已被**别的 sid**持有、或本会话记录已有**别的** boundName
 *    → 不绑（与 xc_identify 的 name_taken/session_already_bound 同口径，但钩子不抛，
 *    只留审计——模型回合随后会拿到明确错误而非静默错绑）；
 * 3. 落盘（registry → team 固定锁序）：names.json 缺绑才绑（同 sid 幂等刷新）、
 *    roster 行 sid 刷新（仅 ready 态的在册行；不新建行——钩子不虚构成员）、
 *    会话记录 wakeTicketBound 记账标记 + pid 投影（**不写 boundName**——V098-01，
 *    见下方注释；既有 boundName（member-add 供给代写）原样保留）；
 * 4. peer 轴盖章：机器全局基记录 boundName + pid（xc_identify 的同款盖章面）。
 *
 * 边界（如实声明）：票据消费属同机信任域（PROTOCOL §10/§11.5：同机进程可读写状态
 * 文件，不做签名/哈希链）；本机制把身份绑定从模型回合前移到钩子，不防同机伪造。
 * v0.9.9（V098-01）：正因同机信任域包含「引擎给行 sid 签发票据」这一产品路径，
 * 票据消费**不得**触碰 boundName（无头持有者判据字段）——否则 takeover + 一次唤醒
 * 期派单即可自签该字段（adv-1 G1）。记账改走 wakeTicketBound 专用标记。
 */
async function bindWakeTicketIdentity(input: {
  stateRoot: string;
  sessionId: string;
  /** A1 的宿主进程 pid（一并盖章进基记录）。 */
  pid: number | undefined;
  peerRoot: string;
  now: number;
}): Promise<WakeTicketBindingOutcome> {
  const consumed = await consumeWakeTicketForSession(input.stateRoot, { sid: input.sessionId, now: input.now });
  if (consumed === undefined) return { bound: false, detail: 'no-ticket' };
  const name = consumed.nonce.name ?? consumed.nonce.agentKey;

  const restoreOnlyCurrentTicket = async (): Promise<boolean> =>
    await withRegistryLock(input.stateRoot, async () => {
      const current = await readWakeNonce(input.stateRoot, consumed.token);
      if (current === undefined || current.used !== true) return false;
      if (current.sid !== consumed.nonce.sid || current.agentKey !== consumed.nonce.agentKey
        || current.provisionAttemptId !== consumed.nonce.provisionAttemptId) return false;
      await restoreWakeNonce(input.stateRoot, consumed);
      return true;
    }, { waitMs: 2_000 });

  /**
   * v0.9.5（A6/V094-03）：绑定失败的善后——**回滚票据**（恢复未用）+ 审计留痕。
   * 票据已置 used 而绑定没落地时，wake prompt 承诺的 wakeToken 兜底路径（模型回合
   * 用同一 token 调 xc_identify）才会可用；旧实现只审计不回滚，兜底必撞
   * "already used"（V094-03）。回滚失败只审计不抛（钩子永不失败；最坏后果回到
   * 旧行为——兜底撞 used，模型回合仍可走 hook 路径显式 identify）。
   * 审计事件沿用 wake-ticket-binding-skipped 家族并补 `ticketRolledBack` 位——
   * reason/上下文字段与旧事件逐字段一致（不新增事件名，观测面无新键）。
   */
  const rollbackTicket = async (
    payload: Record<string, unknown> & { reason: string; note: string },
  ): Promise<void> => {
    let rolledBack = true;
    try {
      rolledBack = await restoreOnlyCurrentTicket();
    } catch (error) {
      rolledBack = false;
      await logEngineEvent(input.stateRoot, {
        event: 'wake-ticket-rollback-failed',
        reason: payload.reason,
        name,
        sessionId: input.sessionId,
        error: error instanceof Error ? error.message : String(error),
      }).catch(() => undefined);
    }
    await logEngineEvent(input.stateRoot, {
      ...payload,
      event: 'wake-ticket-binding-skipped',
      name,
      sessionId: input.sessionId,
      ticketRolledBack: rolledBack,
      note: rolledBack
        ? `${payload.note}（票据已回滚未用——wakeToken 兜底路径可用）`
        : `${payload.note}（票据回滚失败——兜底 xc_identify 将撞 already used，可走 hook 路径显式 identify）`,
    }).catch(() => undefined);
  };

  // The combined lock below is the sole authority for ticket authorization and
  // every binding write. A failed read or ownership change cannot degrade to an
  // empty index and overwrite a live holder.
  const locked = await withRegistryThenTeamLocks(
    input.stateRoot,
    DEFAULT_TEAM_ID,
    async () => {
      const names = await readNames(input.stateRoot);
      const team = await readTeam(input.stateRoot, DEFAULT_TEAM_ID);
      const record = await readSession(input.stateRoot, input.sessionId);
      const currentTicket = await readWakeNonce(input.stateRoot, consumed.token);
      if (currentTicket === undefined || currentTicket.used !== true
        || currentTicket.sid !== consumed.nonce.sid || currentTicket.agentKey !== consumed.nonce.agentKey
        || currentTicket.provisionAttemptId !== consumed.nonce.provisionAttemptId) {
        return { ok: false as const, reason: 'ticket-revoked' };
      }
      const row = team?.members.find((m) => m.key === name);
      const authorization = authorizeWakeTicket(consumed.nonce, row);
      const current = names[name];
      const conflict = authorization.ok
        ? (current !== undefined && current.sessionId !== input.sessionId
          ? { reason: 'name-bound-elsewhere', boundSessionId: current.sessionId }
          : record?.boundName !== undefined && record.boundName !== name
            ? { reason: 'bound-name-conflict', boundName: record.boundName }
            : undefined)
        : authorization;
      if (conflict !== undefined) return { ok: false as const, ...conflict };
      if (!authorization.ok) return { ok: false as const, reason: authorization.reason };

      names[name] = {
        sessionId: input.sessionId,
        role: current?.role ?? row?.role ?? 'worker',
        registeredAt: input.now,
      };
      await writeNames(input.stateRoot, names);
      if (team !== undefined && row !== undefined) {
        row.sessionId = input.sessionId;
        row.lastSeen = input.now;
        await writeTeam(input.stateRoot, team);
      }
      if (record !== undefined) {
        const next = {
          ...record,
          ...(input.pid !== undefined ? { pid: input.pid } : {}),
          wakeTicketBound: { name, ts: input.now },
        };
        if (next.pid !== record.pid || next.wakeTicketBound.name !== record.wakeTicketBound?.name) {
          await writeSession(input.stateRoot, next);
        }
      }
      return { ok: true as const };
    },
    { waitMs: 2_000 },
  ).catch(async (error: unknown) => {
    // v0.9.5（A6/V094-03）：锁忙/IO——绑定落盘放弃，票据回滚未用（保 wakeToken 兜底）。
    // 审计留痕——本会话首回合可经 wakeToken xc_identify 自证（兜底不再必撞 used）。
    let rolledBack = false;
    try {
      rolledBack = await restoreOnlyCurrentTicket();
    } catch (rollbackError) {
      await logEngineEvent(input.stateRoot, {
        event: 'wake-ticket-rollback-failed',
        reason: 'lock-busy',
        name,
        sessionId: input.sessionId,
        error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
      }).catch(() => undefined);
    }
    await logEngineEvent(input.stateRoot, {
      event: 'wake-ticket-binding-skipped',
      reason: 'lock-busy',
      name,
      sessionId: input.sessionId,
      ticketRolledBack: rolledBack,
      error: error instanceof Error ? error.message : String(error),
      note: rolledBack
        ? '绑定落盘遇锁忙/IO——票据已回滚未用，wakeToken 兜底路径可用（首回合 xc_identify 即自证）'
        : '绑定落盘遇锁忙/IO 且票据回滚失败——首回合可走 hook 路径显式 xc_identify（兜底将撞 already used）',
    }).catch(() => undefined);
    return { ok: false as const, reason: 'lock-busy' };
  });
  if (locked.ok === false && locked.reason === 'lock-busy') {
    return { bound: false, name, detail: 'lock-busy' };
  }
  if (locked.ok === false) {
    await rollbackTicket({
      reason: locked.reason,
      ...('boundSessionId' in locked ? { boundSessionId: locked.boundSessionId } : {}),
      ...('boundName' in locked ? { boundName: locked.boundName } : {}),
      note: `唤醒票据未通过锁内授权（${locked.reason}）——未写任何身份绑定`,
    });
    return { bound: false, name, detail: locked.reason as WakeTicketBindingOutcome['detail'] };
  }

  // Adoption anchors are written only after the combined-lock binding succeeds.
  await writeAdoptAnchorsForHostServers({
    stateRoot: input.stateRoot,
    sessionId: input.sessionId,
    hostPid: input.pid,
    now: input.now,
  });

  // 4. peer 轴基记录盖章（队内绑定标记 + A1 的 pid 投影；与 xc_identify 的盖章同面）。
  // v0.9.8（D6）：盖章面也改走 upsertPeerBaseRecord 的「读旧→合并→写」——与主路径
  // 同一合并口径（startedAt 只认首次、白名单外字段保留、pid 缺省不丢），不再另用
  // 一份字段白名单重建（两张写面各写一份白名单，正是 D6 的失真源）。
  // v0.9.9（V098-14）：source 不再无条件覆盖——本票据路径不掌握来源事实，传
  // `base?.source ?? null`（null=缺省）由 upsertPeerBaseRecord 保留旧值，不抹既有。
  // 注意：基记录的 boundName 是 peer 轴**观测标记**（peer-services.ts 注册面软校验），
  // 与队内轴的无头持有者判据字段（sessions/<sid>.json 的 boundName）分路，不受
  // V098-01 影响。
  try {
    const base = await readPeerBaseRecord(input.peerRoot, input.sessionId);
    await upsertPeerBaseRecord(input.peerRoot, input.sessionId, {
      cwd: base?.cwd ?? process.cwd(),
      source: base?.source ?? null,
      now: input.now,
      ...(input.pid !== undefined ? { pid: input.pid } : {}),
      boundName: name, // 冲突字段以最新为准（陈旧绑定标记被本次注册名覆盖）
    });
  } catch (error) {
    await auditHookFailure(input.stateRoot, 'session-start-wake-ticket-peer-base', error);
  }
  await logEngineEvent(input.stateRoot, {
    event: 'wake-ticket-bound',
    name,
    sessionId: input.sessionId,
    // v0.9.1（V091-01）同款纪律：nonce 真值不进共享日志——只落不可反查摘要
    // （sha256 前 12 hex），运维对账可做、收割不可行。
    nonce: createHash('sha256').update(consumed.token).digest('hex').slice(0, 12),
    note: 'SessionStart 钩子一次性消费唤醒票据并自动绑定身份（队内轴 + peer 轴），不经模型回合',
  });
  return { bound: true, name, detail: 'bound' };
}

/**
 * v0.9.8（D6/V097-16 + D5/V097-15）：SessionStart 的**机器全局基记录**写入口——
 * 「读旧→合并→写」且**读-改-写进 registry 锁**。
 *
 * D6（白名单整记录重建失真）：旧实现每次 SessionStart 用字段白名单**整记录重建**
 * （sessionId/cwd/permissionMode/source/startedAt/lastSeen/regToken/boundName/pid）：
 * - `startedAt` 每次重置为当前时刻——会话起始时刻被抹掉；
 * - 本回合载荷没有 permission_mode 时键被丢掉，先前记录的档类真源抹成未知；
 * - 白名单外字段（其他写入面/未来扩展留下的）整记录重建即消失。
 * 现在经 core/peerdir.ts 的 {@link upsertPeerBaseRecord} 合并：startedAt 只认首次、
 * permissionMode 缺省保留旧值、白名单外字段原样带回（逐字段口径见该函数注释）。
 *
 * D5（与 identify 合并写互相覆盖）：xc_identify 的基记录盖章（mcp/identity.ts）在
 * `withRegistryThenTeamLocks` 内做「读旧→合并→写」，而本钩子旧实现**不设锁**整记录
 * 重写——两边互不知情时，identify 盖的 boundName/pid 或钩子写的 permissionMode/
 * startedAt 可被对方整记录覆盖（并发盖章压测下丢字段）。现在钩子侧读-改-写进
 * **同一把 registry 锁**（workspace 状态根的 registry 锁，identify 组合锁的第一把），
 * 锁忙重试一次（钩子 2s 预算 ×2）后放弃并审计——钩子永不因它失败；丢失一次回写
 * 无害（下回合 SessionStart 再补，与 refreshSessionRegistration 的降级口径一致）。
 */
export async function writeSessionPeerBaseRecord(input: {
  stateRoot: string;
  peerRoot: string;
  sessionId: string;
  workspace: string;
  /** 本回合载荷的权限档（undefined = 载荷没给；合并时保留旧值）。 */
  permissionMode: 'bypass' | 'prompting' | undefined;
  source: string | null;
  /** 本回合 workspace 侧铸造/延续的锚定令牌（undefined = 保留旧值）。 */
  regToken: string | undefined;
  /** A1 的宿主进程 pid 证据（undefined = 保留旧值）。 */
  pid: number | undefined;
  /** v0.10.8 修复轮：解析时观察到失效锚；与重钉在同一 registry 锁内披露。 */
  anchorStale?: boolean;
  now: number;
  /**
   * v0.10.8（-07）：`stateRoot` 兼作本回合的**状态根锚**值——锚已参与 resolveHookContext
   * 的解析（锚有效时与它同值；失效回落时它是发现结果）。upsert 侧按首写锚定合并：
   * 既有锚有效不覆盖、失效才重钉（「会话启动时钉死状态根」的落锚点）。
   */
}): Promise<void> {
  const write = async (): Promise<void> => {
    const priorAnchor = readPeerStateRootAnchorSync(input.peerRoot, input.sessionId);
    const shouldAuditStale = input.anchorStale === true
      && (priorAnchor === undefined || !isUsableStateRootAnchor(priorAnchor));
    await upsertPeerBaseRecord(input.peerRoot, input.sessionId, {
      cwd: input.workspace,
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
      // v0.9.9（V098-14）：source 缺省（null = 本回合载荷没给来源）时**保留旧值**——
      // 钩子回合不掌握来源事实，不得把 identify 等其他写面盖的 source 抹成 null。
      source: input.source,
      now: input.now,
      ...(input.regToken !== undefined ? { regToken: input.regToken } : {}),
      ...(input.pid !== undefined ? { pid: input.pid } : {}),
      stateRoot: input.stateRoot,
    });
    if (shouldAuditStale) {
      await logEngineEvent(input.stateRoot, {
        event: 'state-root-anchor-stale',
        ...(priorAnchor !== undefined ? { anchor: priorAnchor } : {}),
        root: input.stateRoot,
        sessionId: input.sessionId,
      });
    }
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      await withRegistryLock(input.stateRoot, write, { waitMs: HOOK_LOCK_WAIT_MS });
      return;
    } catch (error) {
      // 锁忙：重试一次（总预算 2×HOOK_LOCK_WAIT_MS）；其余 IO 错误或第二次仍忙 →
      // 审计后放弃（钩子永不失败；下回合 SessionStart 会再合并一次）。
      if (attempt >= 2 || !(error instanceof LockBusyError)) {
        await auditHookFailure(input.stateRoot, 'session-start-peer-base', error);
        return;
      }
    }
  }
}

/**
 * SessionStart 钩子主体（v0.9.4：与 stop.ts 同款形态导出——模块加载自启 +
 * 单测可显式驱动；`hookSessionPid` 经测试注入父进程 pid 的替代通道见其注释）。
 */
export async function runSessionStartHook(): Promise<void> {
  const stdin = readStdinPayload();
  const sessionId = process.env['CLAUDE_SESSION_ID']?.trim() || stdin?.str('session_id', 'sessionId');
  if (sessionId === undefined) return;
  const ctx = resolveHookContext('SessionStart', stdin);

  if (ctx.sessionId === undefined) return;

  // v0.10.0（C2 / R1 / G-27）：状态根解析漂移审计——**必须排在下面的会话记录刷新
  // 之前**读：刷新路径（refreshSessionLastSeen）会在记录缺 cwd 时把它补成本回合
  // workspace，之后再读就再也观察不到「上一回合注册在哪个根」这个事实。审计本身
  // 只读、尽力而为（shared.ts auditStateRootResolution 的纪律见其注释）。
  await auditStateRootResolution(ctx, { skipAnchorStale: true });

  // v0.9.4（A1）：宿主进程 pid（钩子父进程；钩子自身短命不能当会话进程证据）。
  const pid = hookSessionPid();

  // v0.5.3（安全对-1/a6 修复）：SessionStart 铸造/延续锚定令牌 regToken——
  // (name, sessionId) 对可经 xc_overview 公开读到，不构成凭据；重绑队内身份或
  // 认领已绑定队内身份的 sid（xc_identify）时必须出示本令牌。令牌只进
  // 本会话上下文（additionalContext）与两份锚定记录，不出现在任何工具输出里。
  // v0.9.4（A1）：同一点写入 pid 证据（读改写单点落盘，与 lastEventTs 同一原子写）。
  let regToken: string | undefined;
  try {
    const upserted = await refreshSessionRegistration(ctx.stateRoot, ctx.sessionId, ctx.workspace, {
      ensureRegToken: true,
      pluginVersion: PLUGIN_VERSION,
      ...(pid !== undefined ? { pid } : {}),
    });
    regToken = upserted?.regToken;
  } catch (error) {
    await auditHookFailure(ctx.stateRoot, 'session-start-refresh', error);
  }

  // v0.3：机器全局 peer 基记录（跨会话域的档类真源 + 兜底身份来源）。
  // v0.5.3（a6/a8）：同步锚定令牌（与 workspace 侧 sessions/<sid>.json 同值），
  // 并保留既有 boundName（xc_identify 盖的队内绑定标记）。
  // v0.9.4（A1）：同步 pid 证据（与 workspace 侧同值同口径）。
  // v0.9.8（D5/D6）：改为「读旧→合并→写」且读-改-写进 registry 锁——不再字段
  // 白名单整记录重建（丢 permissionMode/白名单外字段、重置 startedAt），也不再与
  // identify 的合并写无锁互踩（writeSessionPeerBaseRecord 的纪律见其注释）。
  try {
    const peerRoot = peerRootFromEnv(process.env);
    // 令牌取值：本回合 workspace 侧铸造/延续的 regToken 优先；锁忙没拿到时回退
    // 基记录既有值（跨记录两处必须同值）——读取在锁内合并时完成，此处只取提示值。
    const existing = await readPeerBaseRecord(peerRoot, ctx.sessionId);
    const baseToken = regToken ?? existing?.regToken;
    await writeSessionPeerBaseRecord({
      stateRoot: ctx.stateRoot,
      peerRoot,
      sessionId: ctx.sessionId,
      workspace: ctx.workspace,
      permissionMode: readHookPermissionMode(stdin),
      source: stdin?.str('source', 'source') ?? null,
      regToken: baseToken,
      pid,
      now: Date.now(),
      anchorStale: ctx.stateRootAnchorStale,
    });
  } catch (error) {
    await auditHookFailure(ctx.stateRoot, 'session-start-peer-base', error);
  }

  // v0.9.4（A6）：唤醒票据一次性消费 + 身份自动绑定（队内轴 + peer 轴，不经模型回合）。
  // 无票据（普通会话启动）= 零副作用；任何异常只审计不阻断（钩子永不失败）。
  // v0.9.5（A1/V094-02）：**默认关**——XC_ADOPT_BY_PPID=1 才执行本段。默认把票据
  // 留给模型回合的 wakeToken xc_identify 兜底（2 次调用：identify + claim）；ppid
  // 采纳在「本会话记录缺失 + 同宿主陈旧记录成唯一命中」时会错绑身份（V094-02），
  // 宁可 2 次调用也不默认开启。绑定失败时票据回滚（A6，见 bindWakeTicketIdentity）。
  if (adoptByPpidEnabledFromEnv(process.env)) {
    try {
      const peerRoot = peerRootFromEnv(process.env);
      await bindWakeTicketIdentity({
        stateRoot: ctx.stateRoot,
        sessionId: ctx.sessionId,
        pid,
        peerRoot,
        now: Date.now(),
      });
    } catch (error) {
      await auditHookFailure(ctx.stateRoot, 'session-start-wake-ticket', error);
    }
  }

  let names: string[] = [];
  try {
    names = await boundNamesForSession(ctx.stateRoot, ctx.sessionId);
  } catch (error) {
    await auditHookFailure(ctx.stateRoot, 'session-start-names', error);
  }

  let stoppedNames: string[] = [];
  try {
    const team = await readTeam(ctx.stateRoot, DEFAULT_TEAM_ID);
    stoppedNames = team?.members.filter((row) => row.state === 'removed' && row.sessionId === ctx.sessionId)
      .map((row) => row.key) ?? [];
  } catch (error) {
    await auditHookFailure(ctx.stateRoot, 'session-start-stopped-members', error);
  }

  const registered = stoppedNames.length > 0 && names.length === 0
    ? `本会话原属花名已停用：${stoppedNames.join('、')}。收尾只读取明确指定的收尾消息；不要调用 xc_identify 重注册，等待队长重供给或使用新会话。`
    : names.length > 0
      ? `已注册花名：${names.join('、')}。`
      : '尚未注册跨会话花名：用 /xc-work <名字> 注册（或调用 xc_identify，name=花名，sessionId=上方值）。';
  const lines = [
    `[zcode-crosschat] 本会话 sessionId：${ctx.sessionId}（已登记进协作注册表）。`,
    registered,
    '注册后可用：xc_dispatch 派发任务、xc_read({scope:"inbox"}) 查收、xc_claim/xc_report 认领与回报、xc_overview 看任务板。工作区协作状态根：' + ctx.stateRoot + '。',
    `[zcode-crosschat] 跨会话消息轴（peer）：如需与本机其他会话直接对话，调用 xc_identify（name=<短小写英文名>，sessionId=${ctx.sessionId}）；之后用 xc_overview({view:"peers"}) 找地址、xc_relay 发信。`,
  ];
  // v0.5.3（a6/a8）：把锚定令牌注入本会话上下文——这是攻击者拿不到的唯一凭据面
  // （注册表文件里的令牌需要文件读权限，超出「纯 MCP API」威胁模型，README 限制 5/12）。
  if (regToken !== undefined) {
    lines.push(
      `[zcode-crosschat] 本会话锚定令牌 regToken=${regToken}：xc_identify 重绑身份（队内轴与 peer 轴同一入口）时须原样携带；它只属于本会话，不外传。`,
    );
  }
  emitAdditionalContext(lines.join('\n'));
  await logHookEvent(ctx.stateRoot, { event: 'hook-session-start', sessionId: ctx.sessionId, names });
}

/** guarded 自启包装（与 stop.ts 同款：钩子永不因异常退出非零）。 */
export async function runSessionStartHookGuarded(): Promise<void> {
  try {
    await runSessionStartHook();
  } catch (error: unknown) {
    // Final guard: a hook must never exit non-zero (would mark the run failed).
    const stdin = readStdinPayload();
    const ctx = resolveHookContext('SessionStart', stdin);
    await auditHookFailure(ctx.stateRoot, 'session-start', error);
  }
}

void runSessionStartHookGuarded();
