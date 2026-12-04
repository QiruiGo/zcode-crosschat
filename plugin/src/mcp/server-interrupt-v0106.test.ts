/**
 * v0.10.6（中断后恢复空闲）L2：MCP server 生命周期接线 + 工具/命令面回归（D1）。
 *
 * 走真实 `main()`（server.ts 的可测装配入口），用 `vi.mock` 隔离 stdin/transport 与
 * 三个常驻定时器（stale sweeper / member watchdog / 中断恢复轮询）——不触真实宿主库
 * 路径（`startInterruptRecovery` 整体替换，真实连接器绝不构造），不写仓库工作区
 * （process.cwd 指向 TEMP 夹具）。断言：
 * - 启动：`startInterruptRecovery(deps)` 被调用一次（deps.stateRoot 在 TEMP 夹具内）；
 * - 工具面恰 10（真实注册器经 fake McpServer 的 `tool()` 记录面；契约 D1）；
 * - 命令面恰 8（plugin/commands 目录；契约 D1）；
 * - 关闭：transport `onclose` → shutdown → 轮询器 `stop()` 被调 + `process.exit(0)`；
 * - stdout 零污染（协议独占，stdout 只归 MCP 协议）。
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const interruptMocks = vi.hoisted(() => {
  // 共享 stop spy：每次 startInterruptRecovery 返回同一只观察哨——断言的是真实接线
  // （main() 的 .then 把 handle.stop 收进模块级变量，shutdown 调它），不是 mock 恰好
  // 返回的新对象恒真。
  const stopSpy = vi.fn();
  return {
    stopSpy,
    // 返回类型允许 undefined：生产契约里启动即降级（A4）时 startInterruptRecovery
    // 返回 undefined——反向用例据此模拟降级形态。
    startInterruptRecovery: vi.fn(async (_deps: { stateRoot: string }): Promise<{ stop: () => void } | undefined> => ({ stop: stopSpy })),
  };
});

vi.mock('../engine/interrupt-recovery.js', () => interruptMocks);

const transportInstances: Array<{ onclose: (() => void) | null }> = [];
vi.mock('../transport/mcpstdio.js', () => ({
  GuardedStdioTransport: class {
    onclose: (() => void) | null = null;
    constructor() {
      transportInstances.push(this);
    }
  },
}));

const pipeMocks = vi.hoisted(() => ({ stopPeerEndpoint: vi.fn(async () => {}) }));
vi.mock('../transport/pipe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transport/pipe.js')>()),
  ...pipeMocks,
}));

const sweeperMocks = vi.hoisted(() => ({ startStaleSweeper: vi.fn((): (() => void) | undefined => undefined) }));
vi.mock('./task-edges.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./task-edges.js')>()),
  ...sweeperMocks,
}));

const watchdogMocks = vi.hoisted(() => ({ startMemberWatchdog: vi.fn((): (() => void) | undefined => undefined) }));
vi.mock('../engine/watchdog.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine/watchdog.js')>()),
  ...watchdogMocks,
}));

/** fake McpServer：记录 `tool()` 注册面（decorate 包装后会调用它）。 */
const toolRegistrations: Array<{ name: string }> = [];
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class {
    constructor(_options: unknown) { /* 记录面不需要 */ }
    tool(...args: unknown[]): unknown {
      toolRegistrations.push({ name: String(args[0]) });
      return undefined;
    }
    async connect(_transport: unknown): Promise<void> { /* 不做真实握手 */ }
  },
}));

const dirs: string[] = [];
let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;
let exitSpy: ReturnType<typeof vi.spyOn> | undefined;
let stdoutSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeEach(() => {
  vi.resetModules();
  toolRegistrations.length = 0;
  transportInstances.length = 0;
  interruptMocks.startInterruptRecovery.mockClear();
  interruptMocks.stopSpy.mockClear();
  interruptMocks.startInterruptRecovery.mockImplementation(async () => ({ stop: interruptMocks.stopSpy }));
  pipeMocks.stopPeerEndpoint.mockClear();
  sweeperMocks.startStaleSweeper.mockClear();
  watchdogMocks.startMemberWatchdog.mockClear();
  // 工作区指到 TEMP 夹具：resolveDeps(process.cwd()) 的 stateRoot 不会落在仓库树里。
  const workDir = mkdtempSync(join(tmpdir(), 'xc-server-v0106-'));
  dirs.push(workDir);
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(workDir);
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stdoutSpy?.mockRestore();
  exitSpy?.mockRestore();
  cwdSpy?.mockRestore();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('v0.10.6 L2：server 生命周期接线（中断恢复轮询器）', () => {
  it('v0106-server-starts-and-stops-interrupt-recovery：main() 启动挂轮询器、shutdown 停止；stdout 零污染', async () => {
    const { main } = await import('./server.js');
    await main();
    // 启动：恰一次，deps.stateRoot 在 TEMP 夹具内（不触仓库树/真实用户目录）。
    expect(interruptMocks.startInterruptRecovery).toHaveBeenCalledTimes(1);
    const deps = interruptMocks.startInterruptRecovery.mock.calls[0]![0];
    expect(deps.stateRoot.startsWith(join(tmpdir()))).toBe(true);
    // onclose 之前：轮询器未被停过（启动 ≠ 停止）。
    expect(interruptMocks.stopSpy).not.toHaveBeenCalled();
    // 关闭：transport onclose → shutdown → stop（共享 spy）+ exit(0)。
    expect(transportInstances).toHaveLength(1);
    const transport = transportInstances[0]!;
    expect(typeof transport.onclose).toBe('function');
    transport.onclose!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(interruptMocks.stopSpy).toHaveBeenCalledTimes(1);
    expect(pipeMocks.stopPeerEndpoint).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
    // stdout 只归 MCP 协议：server 生命周期不写一个字节（fake transport 不产生协议帧）。
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('v0106-server-degrade-at-startup-keeps-shutdown：startInterruptRecovery 返回 undefined（启动即降级）→ main/shutdown 不抛、关闭序列照常', async () => {
    interruptMocks.startInterruptRecovery.mockImplementation(async () => undefined);
    const { main } = await import('./server.js');
    await expect(main()).resolves.toBeUndefined(); // 降级不使 server 启动失败
    expect(interruptMocks.stopSpy).not.toHaveBeenCalled(); // 无句柄可停：零调用、不抛
    expect(transportInstances).toHaveLength(1);
    transportInstances[0]!.onclose!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(pipeMocks.stopPeerEndpoint).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0); // 优雅关闭照常走完
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('v0106-tool-and-command-surface-unchanged：真实 main() 注册面工具仍恰 10、命令目录仍恰 8（契约 D1）', async () => {
    const { main } = await import('./server.js');
    await main();
    expect(toolRegistrations).toHaveLength(10);
    expect(toolRegistrations.map((entry) => entry.name).sort()).toEqual([
      'xc_claim', 'xc_dispatch', 'xc_doctor', 'xc_identify', 'xc_overview',
      'xc_read', 'xc_relay', 'xc_report', 'xc_review', 'xc_team',
    ]);
    const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const commands = readdirSync(join(pluginRoot, 'commands')).filter((name) => /^xc-.*\.md$/.test(name));
    expect(commands).toHaveLength(8);
    // 触发 shutdown 收尾（模块级 shuttingDown 状态不影响后续用例：resetModules 会重置）。
    transportInstances[0]!.onclose!();
    await new Promise((resolve) => setImmediate(resolve));
  });
});
