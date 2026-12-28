/**
 * v0.6 server：stdio MCP 入口（DESIGN-V0.6.md §4.2-M8 组装块）。
 *
 * manifest 经 mcpServers.crosschat 拉起本进程（command:"node",
 * args:["${CLAUDE_PLUGIN_ROOT}/dist/mcp/server.mjs"], cwd:"${ZCODE_PROJECT_DIR}"），
 * 因此 process.cwd() = 会话工作区，状态根 = <workspace>/.crosschat（§2.2）。
 *
 * stdio 纪律：协议独占 stdout——任何日志/报错只准写 stderr，否则握手即坏。
 *
 * v0.6 工具面（26→10）：server.tool() 只注册 10 个新名（tools/list 恰 10 个——
 * 条款 1 硬验收）。
 * v0.7.0（MIGRATION §5 承诺执行）：22 个旧名弃用覆盖层（alias.ts）整体移除——
 * 未知名经 dispatcher 抛标准 `Tool <name> not found`（InvalidParams，本文件
 * dispatchPrimary），不再有 [DEPRECATED] 垫片。
 * 「双入口单实现」：dispatcher 与 server.tool 回调共用同一 handler（PrimaryRegistry）。
 *
 * 组装链不变：composeCore = base → withTaskEdges → withGuards → withPeerDrain。
 * GuardedStdioTransport / startStaleSweeper / stdin EOF 纪律全部原样保留。
 *
 * v0.9.8（J3，方案 §二 组J）：**工具调用边界的插队提示**——`decorateToolCallsWith
 * PendingInterruptNotice` 在本模块给 `server.tool()` 套一层：该会话每次 MCP 工具
 * 调用返回时，若调用者邮箱里还有未读的 interrupt/steer 消息，就在**文本尾部**追加
 * 一行「你有 N 条插队待读」，并在 **JSON 面**加可选键 `pendingInterrupt`；没有插队
 * 时一个字节都不加（工具结果形状与 v0.9.7 逐字节一致）。语义不变、不新增工具、
 * 不新增必填配置（不变式 1）。
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ErrorCode, McpError, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { composeCore, resolveDeps, type PrimaryRegistry, type ResolvedDeps, type ToolDeps } from "./core.js";
import { connectionKeyOf, identityStore } from "./identity.js";
import { logEngineEvent } from "../core/log.js";
import { classifyFrame, isInterruptOrSteer, readMailboxQuiet } from "../core/mailbox.js";
import { groupActionableUnreadByFreshness, mustProcessMessage, type ActionableUnreadFreshness } from "../core/mail-summary.js";
import { isTaskAssignmentFrame, isTaskReceiptMessage, startMemberWatchdog } from "../engine/watchdog.js";
import { readSession } from "../core/registry.js";
import type { ToolResult } from "./protocol.js";
import { registerIdentifyTools } from "./tools-identify.js";
import { registerTaskTools } from "./tools-tasks.js";
import { registerReadTools } from "./tools-read.js";
import { registerRelay } from "./tools-relay.js";
import { registerOverviewTools } from "./tools-overview.js";
import { registerTeamTools } from "./tools-team.js";
import { registerReviewTools } from "./tools-review.js";
import { registerDoctorTool } from "./doctor-tool.js";
import { startStaleSweeper } from "./task-edges.js";
import { startInterruptRecovery, type InterruptRecoveryOptions } from "../engine/interrupt-recovery.js";
import { stopPeerEndpoint } from "../transport/pipe.js";
import { GuardedStdioTransport } from "../transport/mcpstdio.js";
import { PLUGIN_VERSION } from "../core/version.js";

const SERVER_NAME = "zcode-crosschat";
// 版本号只在发布窗口统一改动（docs/RELEASING.md §2）；
// 未发布状态由 CHANGELOG 顶部条目承载。
const SERVER_VERSION = PLUGIN_VERSION;


// v0.8.1（29 红队 M01 修复）：xc_doctor 的 action 形状在**入口模块**构建——本模块是
// bundle 入口（模块体最后求值），此处用 zod 无初始化次序风险；而 doctor-tool.ts 若自建
// zod 依赖边会翻转 esbuild 模块次序使 SDK types.js 先于 zod/v4 core 求值（server 起不来）。
// 语义：缺省调用 = 纯只读体检；action="prune-preview"（v0.10.9-02）= 清理只读预览；
// action="repair-team" = 自愈双重复员键中毒的 team.json。导出供工具层测试用真形状。
export const DOCTOR_ACTION_SHAPE = {
  action: z.enum(["repair-team", "prune-preview", "secret-scan"]).optional().describe(
    '缺省 = 纯只读体检（不写任何字节）。"secret-scan" = 只读扫描插件状态根与 peer 根的凭据形状，正文预览与所有路径输出均打码；'
    + '不写盘、不写审计、不发消息、不唤醒。"prune-preview" = 只读预览死登记清理：'
    + '按当前保留判据有多少登记/见证可删（不持锁、不写盘）。'
    + '"repair-team" = 自愈被双重复员键中毒的 team.json'
    + '（M01 的持久伤害：names 权威索引保留原持有者行、丢弃改名残留行，残损字节保全为 team.json.corrupt，'
    + '真源与 .bak 一并重写）；其他缺陷形态不猜，交还原人工恢复路径',
  ),
} as const;

let shuttingDown = false;
// v0.10.9（-03）：状态根来源审计的每进程闸——main() 可能被测试在同一进程多次调用，
// 生产每进程只解析一次也只该留一条；先置位再写，写失败（尽力而为）也不重试。
let stateRootAuditEmitted = false;
// v0.10.6（中断后恢复空闲）：宿主取消标记轮询器句柄——shutdown 时停止（启动是
// async 的，句柄就绪前退出也无妨：定时器 unref，进程退出即随之消亡）。
let stopInterruptRecoveryPoller: (() => void) | undefined;

// ---------------------------------------------------------------------------
// v0.9.8（J3）起：工具调用边界的未读提醒；v0.10.8（-04）扩展为可行动未读
// ---------------------------------------------------------------------------

/** J3 提示行（固定文案；N=该调用者邮箱里未读的 interrupt/steer 条数）。 */
export function pendingInterruptNotice(count: number): string {
  return `⛔ 你有 ${count} 条插队待读（interrupt/steer）——先 xc_read({scope:"inbox"}) 消费掉再继续；`
    + "纠错消息在注入排布里置顶并单独预留预算、绝不降级成摘要。"
    + "本提示每次工具调用都会重复，直到插队全部消费完为止（宿主无回合中注入原语，这是工具间隙的唯一提醒面）。";
}

/** v0.10.8（-04）：可行动未读的一行提醒；插队提示仍完整保留在前缀。 */
export function pendingActionableNotice(counts: ActionableUnreadFreshness): string {
  const prefix = counts.interrupt > 0 ? `${pendingInterruptNotice(counts.interrupt)} ` : "";
  return `${prefix}可行动未读共 ${counts.total} 条（本回合新到 ${counts.currentTurn} / 之前遗留 ${counts.earlier}）`
    + "——先 xc_read({scope:\"inbox\"}) 消费掉再继续。";
}

/** Only the four approved categories; dispatch uses the strict assignment-frame predicate
 *  (v0.10.8: plain chat with an engine-attached taskId must not nag), the rest reuse hook/wake predicates. */
export function isActionableUnreadMessage(message: import("../core/types.js").TeamMessage): boolean {
  const classified = classifyFrame(message.content);
  if (classified.kind === "frame" && classified.frameType === "tool_request") return false;
  if (isInterruptOrSteer(message) || isTaskAssignmentFrame(message)) return true;
  if (classified.kind === "frame" && classified.frameType === "withdrawal-notice") return true;
  if (!mustProcessMessage(message)) return false;
  if (message.urgent === true) return true;
  if (!isTaskReceiptMessage(message)) return false;
  try {
    return (JSON.parse(message.content) as Record<string, unknown>)["status"] === "blocked";
  } catch {
    return false;
  }
}

/** Tool callback的最小形状（SDK `ToolCallback` 的结构面，避免在本模块依赖 SDK 泛型）。 */
type ToolCallbackShape = (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;

/** MCP 传输的最小结构面；保持与 SDK Transport 结构兼容，但不新增第三方 import。 */
interface ServerTransport {
  start(): Promise<void>;
  send(message: JSONRPCMessage): Promise<void>;
  close(): Promise<void>;
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
  onmessage?: (<T extends JSONRPCMessage>(message: T) => void) | undefined;
  sessionId?: string | undefined;
  setProtocolVersion?: ((version: string) => void) | undefined;
}

/**
 * 给单个工具回调套上「可行动未读」提示（J3 / v0.10.8-04）。
 *
 * 顺序纪律：**先跑原 handler**（工具语义与副作用不变），再按会话 lastTurnTs 分组、追加提示。
 * 邮箱用 readMailboxQuiet 只读形态；未注册连接（identityStore 取不到身份）→ 不附。
 * 原 interrupt/steer 文案与 pendingInterrupt 键保留，新范围见 isActionableUnreadMessage。
 */
export function withPendingInterruptNotice(
  handler: ToolCallbackShape,
  deps: ToolDeps,
): ToolCallbackShape {
  return async (args: Record<string, unknown>, extra: unknown): Promise<ToolResult> => {
    const result = await handler(args, extra);
    const connectionKey = connectionKeyOf(extra);
    let turnStart: number | undefined;
    try {
      const me = identityStore.get(connectionKey);
      if (me !== undefined) turnStart = (await readSession(deps.stateRoot, me.sessionId))?.lastTurnTs;
    } catch {
      turnStart = undefined; // 无回合起点时全部归入「之前遗留」
    }
    return await appendPendingInterruptNotice(result, deps, connectionKey, turnStart);
  };
}

/**
 * J3 的落点：给一个已注册工具的返回结果附「可行动未读」一行。
 *
 * - 文本尾部：**追加**一个 text 块（既有块逐字节不动，不改变工具结果语义）；
 * - JSON 面：保留可选键 pendingInterrupt，并加 pendingActionable{total,currentTurn,earlier,interrupt}；
 * - **无行动未读不附**：原样返回；读取坏盘/未注册也不附，整个观测路径零写入。
 */
export async function appendPendingInterruptNotice(
  result: ToolResult,
  deps: ToolDeps,
  connectionKey: string,
  turnStart?: number,
): Promise<ToolResult> {
  let counts: ActionableUnreadFreshness | undefined;
  let malformedCount = 0;
  try {
    const me = identityStore.get(connectionKey);
    if (me !== undefined) {
      const mailbox = await readMailboxQuiet(deps.stateRoot, me.teamId, me.agentKey);
      malformedCount = mailbox.malformed.length;
      const unread = mailbox.messages.filter((message) => message.readAt === undefined && message.discardedAt === undefined);
      const actionable = unread.filter(isActionableUnreadMessage);
      if (actionable.length > 0) counts = groupActionableUnreadByFreshness(actionable, turnStart);
    }
  } catch {
    counts = undefined; // 读不出邮箱就不附（不谎报「0 条」）
  }
  if (counts === undefined && malformedCount === 0) return result;
  const malformedNotice = malformedCount > 0
    ? `邮箱有 ${malformedCount} 条坏行，可能包含无法解析的紧急消息或派单；请人工核对邮箱文件。`
    : "";
  const content = [...(result.content ?? [])];
  // 坏行披露的 JSON 面与可行动提醒解耦：只要坏行数大于 0，结果里是 JSON 的文本块都
  // 附可选键 malformedLines（与 xc_read 响应里的同名键同名同义，PROTOCOL §20.4）——
  // 有没有可行动未读两种场景口径一致；零可行动未读时不写 pendingActionable。
  if (counts !== undefined || malformedCount > 0) {
    for (let i = 0; i < content.length; i += 1) {
      const block = content[i] as { type?: string; text?: string } | undefined;
      if (block === undefined || block.type !== "text" || typeof block.text !== "string") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(block.text);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      content[i] = {
        type: "text",
        text: JSON.stringify({
          ...(parsed as Record<string, unknown>),
          ...(counts !== undefined && counts.interrupt > 0 ? { pendingInterrupt: counts.interrupt } : {}),
          ...(counts !== undefined ? { pendingActionable: counts } : {}),
          ...(malformedCount > 0 ? { malformedLines: malformedCount } : {}),
        }, null, 2),
      };
    }
  }
  if (counts !== undefined) content.push({ type: "text", text: `${pendingActionableNotice(counts)}${malformedNotice}` });
  else content.push({ type: "text", text: malformedNotice });
  return { ...result, content };
}

/**
 * v0.9.8（J3）：把 `server.tool()` 的**注册面**套上插队提示——本模块在家族注册器
 * 之前调用一次，之后注册的 10 个工具（发现面）全部带上提示。
 *
 * 实现选择（为什么在 server.ts 而不在 runCore）：runCore 在 mcp/core.ts（非本组文件域），
 * 而「每次 MCP 工具调用返回」的公共收口就在本模块的注册面上；包装只换回调引用，
 * 不改任何家族的 handler 签名，也不新增工具/必填配置（不变式 1）。
 *
 * 纪律：只包 `server.tool()`（真实 MCP 线的发现面）；`PrimaryRegistry` 的分发面
 * （dispatchPrimary，测试与历史入口）不包——避免同一结果被附两次。
 */
export function decorateToolCallsWithPendingInterruptNotice(server: McpServer, deps: ToolDeps): void {
  const target = server as unknown as { tool: (...args: unknown[]) => unknown };
  const rawTool = target.tool.bind(server);
  target.tool = (...args: unknown[]): unknown => {
    const call = [...args];
    const last = call.length > 0 ? call[call.length - 1] : undefined;
    if (typeof last === "function") {
      call[call.length - 1] = withPendingInterruptNotice(last as ToolCallbackShape, deps);
    }
    return rawTool(...call);
  };
}

/** 优雅关闭：先停常驻轮询/摘注册表记录与管道端点，再退出。写失败/关闭失败都不得阻塞退出。 */
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    stopInterruptRecoveryPoller?.();
  } catch {
    /* best effort：退出纪律优先于清理结果 */
  }
  try {
    await stopPeerEndpoint();
  } catch {
    /* best effort：退出纪律优先于清理结果 */
  }
  process.exit(0);
}

export interface MainOptions {
  /** 测试可替换传输；生产缺省仍为 GuardedStdioTransport。 */
  transport?: ServerTransport;
  /** 测试可注入真实轮询器的连接器/时钟；生产缺省不新增任何配置。 */
  interruptRecovery?: InterruptRecoveryOptions;
}

export async function main(options: MainOptions = {}): Promise<void> {
  const deps: ResolvedDeps = resolveDeps(process.cwd(), process.env);
  // v0.10.9（-03）：MCP 入口的状态根来源审计——解析结果不是裸拼（stateRootVia !==
  // 'bare'）时往解析出的根落一条 `state-root-resolved{via, root, source:'mcp'}`，
  // 用户排查「这个会话为什么用了那个根」时 MCP 侧不再是空白。口径与钩子侧同名审计
  // （hooks/shared.ts auditStateRootResolution）对齐但有别：多 `source:'mcp'` 标入口、
  // 不带 sessionId（MCP 进程没有会话 id）；'bare' 不写（零噪声口径一致）；每进程至多
  // 一条（闸先置位，写失败也不重试——logEngineEvent 本身永不抛，失败不影响启动）。
  if (deps.stateRootVia !== 'bare' && !stateRootAuditEmitted) {
    stateRootAuditEmitted = true;
    await logEngineEvent(deps.stateRoot, {
      event: 'state-root-resolved',
      via: deps.stateRootVia,
      root: deps.stateRoot,
      source: 'mcp',
    });
  }
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  // v0.9.8（J3）：先给注册面套上「插队待读」提示，再让家族注册器注册——
  // 之后注册的 10 个工具每次调用返回都会带上那一行（无插队时不附）。
  decorateToolCallsWithPendingInterruptNotice(server, deps);
  const core = composeCore(deps);
  const registry: PrimaryRegistry = new Map();

  // v0.6：家族注册器——server.tool()（tools/list 发现面）+ registry（分发面）。
  registerIdentifyTools(server, deps, core, registry);   // xc_identify
  registerTaskTools(server, deps, core, registry);       // xc_dispatch / xc_claim / xc_report
  registerReadTools(server, deps, core, registry);       // xc_read
  registerRelay(server, deps, core, registry);           // xc_relay（M4 家族注册器）
  registerOverviewTools(server, deps, core, registry);   // xc_overview
  registerTeamTools(server, deps, core, registry);       // xc_team
  registerReviewTools(server, deps, core, registry);     // xc_review
  registerDoctorTool(server, {                           // xc_doctor（免注册体检；action=repair-team 为唯一写面）
    version: SERVER_VERSION, env: process.env, cwd: process.cwd(),
    // doctor 与 checkpoint 使用只读采样，全程不写磁盘缓存；同进程窗口内复用上一次
    // 内存样本、只刷新设备水位，跨进程或出窗后先读磁盘缓存，缓存缺失或过期时才完整
    // 采样。overview 的 team/panel 视图读写磁盘缓存，status 视图只读、不进进程内窗口；
    // 三者共用 capacityCacheFile(stateRoot)、XC_MEM_SAMPLE_MIN_MS 窗口与 judgeCapacity。
    stateRoot: deps.stateRoot,
    actionShape: DOCTOR_ACTION_SHAPE,
  });
  // doctor 的 handler 也登记进分发面：tools/call 的应答走注册面回调（doctor-tool.ts
  // 的 server.tool 注册）；分发面保留与注册面同一 handler 形状，供 dispatchPrimary
  // 这类分发辅助使用，目前没有生产接线（alias 覆盖层 v0.7.0 已整体删除）。
  // v0.8.1（29 红队 M01 修复）：分发面与注册面同一 handler 形状——缺省只读体检，
  // `action:"repair-team"` 走 core 的自愈（中毒 team.json 时唯一还能应答的工具）。
  // v0.10.9-02：`action:"prune-preview"` = 清理只读预览（与注册面同一 handler 形状）。
  registry.set("xc_doctor", {
    description:
      "Read-only self check: plugin version, runtime, auto-detected zcode_exe/zcode_cjs paths and probe attempts, capacity sample (watermark / red rules), hook version registration counts and recent hook activity. Does not require registration. The default call writes nothing; the optional action \"secret-scan\" scans only the plugin state and peer roots for high-confidence credential shapes and masks both previews and reported paths (hit, skipped and stop locations) without writing, auditing, messaging or waking; the optional action \"prune-preview\" is a read-only preview of dead-record pruning (how many registrations/witnesses the current retention would delete); \"repair-team\" remains the one write face — it self-heals a team.json poisoned with duplicate member keys (the M01 aftermath, where every team-axis tool answers \"internal\" and the .bak is poisoned too).",
    shape: DOCTOR_ACTION_SHAPE,
    handler: async (args: Record<string, unknown>) => {
      const { buildDoctorReport, sampleDoctorCapacity, doctorToolResult, inspectDoctorHooks, runTeamRepair, teamRepairToolResult, runPrunePreview, prunePreviewToolResult, runSecretScan, secretScanToolResult } =
        await import("./doctor-tool.js");
      if (args["action"] === "secret-scan") {
        return secretScanToolResult(await runSecretScan(deps.stateRoot, process.env));
      }
      if (args["action"] === "repair-team") {
        return teamRepairToolResult(await runTeamRepair(deps.stateRoot));
      }
      if (args["action"] === "prune-preview") {
        // deps.stateRoot 类型上恒有值（resolveDeps 锚定）；registerDoctorTool 注册面
        // 另有 stateRoot 未给时的 enabled:false + note 分支。
        return prunePreviewToolResult(await runPrunePreview(deps.stateRoot));
      }
      const capacity = await sampleDoctorCapacity({ env: process.env, stateRoot: deps.stateRoot });
      return doctorToolResult(buildDoctorReport({
        version: SERVER_VERSION, env: process.env, cwd: process.cwd(), capacity,
        hooks: await inspectDoctorHooks(deps.stateRoot, SERVER_VERSION),
      }));
    },
  });

  // v0.7.0：旧名弃用覆盖层已按 MIGRATION §5 承诺移除（alias.ts 整文件删除）——
  // 22 个旧名调用经 dispatcher 得标准 `Tool <name> not found`（InvalidParams）；
  // `xc_relay({forwardOf})` 的显式错误由 relay 轴守卫 assertNoForwardOf 承担
  // （tools-relay.ts 主路径调用，防 zod object 默认 strip 静默丢参）。
  // doctor 的 handler 虽登记进分发面（registry），但 tools/call 的应答由注册面回调
  // 承担（doctor-tool.ts 的 server.tool 注册）；分发面登记仅供 dispatchPrimary 这类
  // 分发辅助使用，目前没有生产接线。

  // v0.5.1（CONC-2 修复）：带大帧守卫的 stdio 传输——≥10MiB 帧 JSON-RPC 拒收且
  // server 继续服务（transport/mcpstdio.ts）。
  const transport = options.transport ?? new GuardedStdioTransport();
  transport.onclose = () => {
    void shutdown();
  };
  await server.connect(transport);

  // v0.5.1（故障注-8 修复）：周期僵尸清扫（unref 不改退出语义）。
  startStaleSweeper(deps);

  // v0.9.2（A2，方案 §二 组A）：成员看门狗——本进程（lead 的 MCP server）内的轻量
  // 定时器，扫在册成员 pid（C8 offline 判据）/ 在途 nonce 生命周期 / limbo 判据；
  // 仅 alive→dead 迁移发一次（状态真源 capacity/watchdog-state.json），发 = engine
  // 事件 member-dead + lead 邮箱 urgent + 尝试唤醒 lead（容量闸约束，失败记事件）；
  // lead 自己死 → 通知其余在册成员并唤醒。XC_WATCHDOG_MS 缺省 60s、0=关（返回
  // undefined）；unref 不拖进程退出。看门狗随本进程死亡时，告警链由 UserPromptSubmit
  // 的回合开始事故摘要（core/incidents.ts，A3）兜底。
  startMemberWatchdog(deps);

  // v0.10.6（中断后恢复空闲）：宿主取消标记轮询——用户手动中断（宿主不走 Stop 钩子）
  // 残留的 running 由只读轮询宿主库取消标记恢复为 idle（3 秒一拍、unref；仅 running
  // 会话查询；迁移后走一次既有补醒路径）。启动即降级（缺库/Node<22.5 等）时只写一行
  // stderr、检测关闭，其余功能不变（60 分钟 stale 清扫兜底）。stdout 仍只归 MCP 协议。
  void startInterruptRecovery(deps, options.interruptRecovery).then((handle) => {
    if (shuttingDown) handle?.stop();
    else stopInterruptRecoveryPoller = handle?.stop;
  }).catch(() => undefined);

  // v0.3 EOF 纪律（FEASIBILITY-V0.3 §3.3）：SDK 不监听 stdin 'end'，必须自建。
  process.stdin.once("end", () => {
    void shutdown();
  });
  process.stdin.once("close", () => {
    void shutdown();
  });
}

/** PRIMARY 分发：zod 校验（SDK 同款错误口径）→ handler（extra 原样透传，L1）。 */
export async function dispatchPrimary(
  registry: PrimaryRegistry,
  name: string,
  args: Record<string, unknown>,
  extra: unknown,
): Promise<unknown> {
  const entry = registry.get(name);
  if (entry === undefined) {
    throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`);
  }
  const parsed = z.object(entry.shape).safeParse(args);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${name}: ${message}`);
  }
  return await entry.handler(parsed.data as Record<string, unknown>, extra);
}

// 只在直接执行（dist 产物被 node 运行）时启动；被测试 import 时不自启。
// ESM 下没有 require.main，用 import.meta.url 与 argv[1] 对比近似判断。
const invokedDirectly = process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop() ?? "");

if (invokedDirectly) {
  main().catch((err: unknown) => {
    // stdout 被协议占用，错误只能去 stderr。
    console.error("[zcode-crosschat] mcp server failed:", err instanceof Error ? err.stack ?? err.message : err);
    process.exit(1);
  });
}
