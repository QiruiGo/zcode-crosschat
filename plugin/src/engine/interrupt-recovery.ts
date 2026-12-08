/**
 * v0.10.6（中断后恢复空闲）：宿主取消标记轮询器——挂在 MCP 服务器生命周期上。
 *
 * 行为（契约 A3/B 组）：
 * - 仅当注册表把**本会话**标为 `running` 时才查询宿主库（`core/registry.ts
 *   listRunningSessionRecords`；idle/dead/无记录零查询）；每 3 秒一拍（unref，不拖
 *   进程退出）；上一拍未结束不叠加。
 * - 每次查询只读、短超时、用完即关（`core/interrupt.ts lookupInterruptMarker`）；
 *   临时错误（locked/busy/schema 中途变化）静默忽略，不报错不审计（A3）。
 * - 命中标记且过 A2 时效门槛 → `markSessionIdleFromInterruptMarker`（B5 锁内三条件
 *   原子迁移 + 至多一条审计）——检测与迁移本身**不 spawn、不唤醒**（B2）。
 * - 迁移成功后调用**既有空闲补醒路径**一次（缺省 `resumeIdleMembersOnce`：只做未读
 *   派单 / 紧急回执 / 带 wakeDeferred 的须处理消息补醒，不夹带清扫、判亡、回池或通知；
 *   候选、冷却、容量与防风暴闸按既有规则行事——不新增消息类别）。
 * - A4 降级（缺库/非 SQLite/缺表缺列/权限/Node 不支持 node:sqlite）：检测静默关闭，
 *   向 stderr 写一行原因（只记一次），不进审计、不写 stdout；60 分钟 stale 清扫
 *   保留为兜底（不归本模块管）。
 *
 * @module engine/interrupt-recovery
 */
import { homedir } from 'node:os';
import { listRunningSessionRecords, markSessionIdleFromInterruptMarker } from '../core/registry.js';
import {
  INTERRUPT_POLL_INTERVAL_MS,
  createNodeSqliteConnector,
  loadNodeSqlite,
  lookupInterruptMarker,
  markerFollowsTurnStart,
  resolveHostDbPath,
  type HostDbConnector,
  type HostDbDegradeReason,
} from '../core/interrupt.js';
import { resumeIdleMembersOnce, type WatchdogDeps } from './watchdog.js';

/**
 * 启动探测用的会话 id（真实会话 id 形如 `sess_<uuid>`，此哨兵值不与任何真实会话
 * 相撞；探测只跑真实 SQL 验证库可开、表与列在场，读不到任何行）。
 */
const PROBE_SESSION_ID = '__zcode_crosschat_interrupt_probe__';

/** 测试注入面（生产全缺省：node:sqlite worker 只读连接 + resumeIdleMembersOnce + stderr）。 */
export interface InterruptRecoveryOptions {
  /** 轮询间隔（缺省 {@link INTERRUPT_POLL_INTERVAL_MS}=3000；测试用假时钟注入）。 */
  intervalMs?: number;
  /** env 缺省取 deps.env（`ZCODE_HOME` 解析用；测试注入指向夹具目录）。 */
  env?: NodeJS.ProcessEnv;
  /** homedir 解析（缺省 node:os homedir；测试注入避免触真实用户目录）。 */
  homedir?: () => string;
  /** 降级原因行出口（缺省 process.stderr.write；测试捕获）。 */
  stderr?: (line: string) => void;
  /** 只读连接工厂（缺省 node:sqlite；测试注入内存库/临时库连接驱动真实 SQL）。 */
  connector?: HostDbConnector;
  /** node:sqlite 加载器（缺省 {@link loadNodeSqlite}；测试模拟 Node<22.5 降级）。 */
  loadSqlite?: () => Promise<typeof import('node:sqlite') | undefined>;
  /** 本会话 id（缺省取 deps.env.CLAUDE_SESSION_ID）；缺失时轮询不查询任何会话。 */
  sessionId?: string;
  /** 迁移成功后的补醒路径（缺省 resumeIdleMembersOnce(deps)；测试注入观察调用）。 */
  resume?: () => Promise<void>;
}

/** 轮询器句柄：stop 停定时器并让在途/后续 tick 立即失效（shutdown 纪律）。 */
export interface InterruptRecoveryHandle {
  stop(): void;
  /** 手动执行并等待一拍（测试用可控定时器入口；生产定时器仍为 unref setInterval）。 */
  runTick(): Promise<void>;
}

/**
 * 启动中断恢复轮询（async：启动探测含动态 import 与一次真实只读查询）。
 *
 * @returns 句柄；启动即降级（A4）时返回 undefined——原因行已写 stderr（恰一行），
 *   其余功能不受影响，60 分钟 stale 清扫兜底。
 */
export async function startInterruptRecovery(
  deps: WatchdogDeps,
  options: InterruptRecoveryOptions = {},
): Promise<InterruptRecoveryHandle | undefined> {
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line); });
  let degradeLineWritten = false;
  let failureLineWritten = false;
  let consecutiveFailures = 0;
  let lastFailureKey = '';
  const writeDegradeLine = (reason: HostDbDegradeReason): void => {
    if (degradeLineWritten) return; // 只记一次
    degradeLineWritten = true;
    stderr(`[zcode-crosschat] interrupt-idle detection disabled (${reason}); stale sweep remains the fallback\n`);
  };
  const noteTransientFailure = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    const key = `${error instanceof Error ? error.name : ''}:${message}`;
    consecutiveFailures = key === lastFailureKey ? consecutiveFailures + 1 : 1;
    lastFailureKey = key;
    if (consecutiveFailures >= 20 && !failureLineWritten) {
      failureLineWritten = true;
      stderr(`[zcode-crosschat] 中断检测连续读取失败：${message.replace(/[\r\n]+/g, ' ')}，仍在重试\n`);
    }
  };

  let connector: HostDbConnector;
  if (options.connector !== undefined) {
    connector = options.connector;
  } else {
    let sqlite: Awaited<ReturnType<NonNullable<InterruptRecoveryOptions['loadSqlite']>>>;
    try {
      sqlite = await (options.loadSqlite ?? loadNodeSqlite)();
    } catch {
      sqlite = undefined; // 加载器自身抛错与加载失败同口径（A4 降级，不外抛）
    }
    if (sqlite === undefined || typeof sqlite.DatabaseSync !== 'function') {
      // A4：加载失败或 DatabaseSync 不可用（Node < 22.5 等）一律按降级处理。
      writeDegradeLine('node-sqlite-unavailable');
      return undefined;
    }
    connector = createNodeSqliteConnector(
      sqlite,
      resolveHostDbPath(options.env ?? deps.env, (options.homedir ?? homedir)()),
    );
  }
  // A4 启动探测：真实只读连接跑一次真实 SQL（缺库/非 SQLite/缺表缺列/权限在此
  // 暴露为降级）；临时错误（locked/busy）不算降级——轮询照常开始，按 A3 静默重试。
  const probe = await lookupInterruptMarker(connector, PROBE_SESSION_ID);
  if (probe.kind === 'degrade') {
    writeDegradeLine(probe.reason);
    return undefined;
  }

  const sessionId = options.sessionId ?? deps.env['CLAUDE_SESSION_ID']?.trim() ?? '';
  if (sessionId === '') {
    // 目标会话未知不等于检测被关闭：轮询仍启动，只跳过目标查询；与 A4 disabled 区分。
    stderr('[zcode-crosschat] interrupt-idle detection idle: CLAUDE_SESSION_ID not set; polling continues without a target session\n');
  }
  const resume = options.resume ?? (async (): Promise<void> => {
    // B4：只执行既有 idle 补醒候选与唤醒闸；不夹带 stale 清扫、判亡、回池或通知。
    await resumeIdleMembersOnce(deps);
  });

  let stopped = false;
  let inFlight = false; // 上一拍未结束不叠加
  // 定时器句柄先声明后赋值：tick 闭包引用它，保证任何调用路径（含运行中途降级的
  // clearInterval）都发生在赋值之后——不存在「首次调用早于赋值」的窗口（tick 只由
  // 下面的 setInterval 回调触发，而回调最早也在本同步块结束后才入队）。
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      if (sessionId === '') return;
      const running = await listRunningSessionRecords(deps.stateRoot, sessionId);
      for (const record of running) {
        if (stopped) return;
        if (record.sessionId !== sessionId) continue;
        let transientThisLookup = false;
        const lookup = await lookupInterruptMarker(connector, record.sessionId, (error) => {
          transientThisLookup = true;
          noteTransientFailure(error);
        });
        if (!transientThisLookup) {
          consecutiveFailures = 0;
          lastFailureKey = '';
        }
        if (stopped) return; // 查询在途时 shutdown：本拍立即失效，不迁移、不补醒
        if (lookup.kind === 'degrade') {
          // 运行中途确认的永久形态（缺表/缺列/库被删）：按 A4 关闭，只此一次。
          // return 经 finally 复位 inFlight；此后 stopped=true 让后续拍（若有）立即
          // 返回，resume 不再被调用——检测已关闭，补醒归既有看门狗。
          writeDegradeLine(lookup.reason);
          stopped = true;
          if (timer !== undefined) clearInterval(timer);
          return;
        }
        if (lookup.kind !== 'marker') continue; // none / transient：下一拍再看
        // A2 时效门槛（锁外预筛；markSessionIdleFromInterruptMarker 锁内还会复验）。
        if (!markerFollowsTurnStart(lookup, record.lastTurnTs)) continue;
        let transitioned = false;
        try {
          transitioned = await markSessionIdleFromInterruptMarker(deps.stateRoot, record.sessionId, lookup) !== null;
        } catch {
          transitioned = false; // 锁忙/IO：本拍放弃（判据自销，下一拍再判）
        }
        if (stopped) return;
        if (transitioned) {
          if (stopped) return;
          try {
            await resume(); // B4：恰一次既有补醒
          } catch {
            /* 补醒失败：看门狗既有兜底（下一轮定时扫描再试） */
          }
        }
      }
    } catch {
      /* tick 自身失败：静默（A3 口径），下一拍再试 */
    } finally {
      inFlight = false;
    }
  };

  const interval = options.intervalMs ?? INTERRUPT_POLL_INTERVAL_MS;
  timer = setInterval(() => { void tick(); }, interval);
  timer.unref?.();
  return {
    stop(): void {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
    },
    runTick: tick,
  };
}
