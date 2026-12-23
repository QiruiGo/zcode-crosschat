/** v0.10.6 L2：真实 McpServer/Client/Transport 与真实轮询器的生命周期接线。 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeSession } from '../core/registry.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import type { HostDbConnection, HostDbConnector } from '../core/interrupt.js';
import type { InterruptRecoveryOptions } from '../engine/interrupt-recovery.js';

const pipeMocks = vi.hoisted(() => ({ stopPeerEndpoint: vi.fn(async () => {}) }));
vi.mock('../transport/pipe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transport/pipe.js')>()),
  ...pipeMocks,
}));
const sweeperMocks = vi.hoisted(() => ({ startStaleSweeper: vi.fn() }));
vi.mock('./task-edges.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./task-edges.js')>()),
  ...sweeperMocks,
}));
const watchdogMocks = vi.hoisted(() => ({ startMemberWatchdog: vi.fn() }));
vi.mock('../engine/watchdog.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine/watchdog.js')>()),
  ...watchdogMocks,
}));

const NOW = 1_700_000_000_000;
const dirs: string[] = [];
let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;
let exitSpy: ReturnType<typeof vi.spyOn> | undefined;
let stdoutSpy: ReturnType<typeof vi.spyOn> | undefined;
let stderrSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  pipeMocks.stopPeerEndpoint.mockClear();
  sweeperMocks.startStaleSweeper.mockClear();
  watchdogMocks.startMemberWatchdog.mockClear();
  const workDir = mkdtempSync(join(tmpdir(), 'xc-server-v0106-'));
  dirs.push(workDir);
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(workDir);
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.useRealTimers();
  stdoutSpy?.mockRestore();
  stderrSpy?.mockRestore();
  exitSpy?.mockRestore();
  cwdSpy?.mockRestore();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function connectorOf(onGet?: (sql: string) => void): HostDbConnector & { opens(): number } {
  let opens = 0;
  return {
    opens: () => opens,
    open: (): HostDbConnection => {
      opens += 1;
      return {
        get: (sql: string): unknown => { onGet?.(sql); return undefined; },
        close: (): void => {},
      };
    },
  };
}

async function connectMain(interruptRecovery: InterruptRecoveryOptions) {
  const { main } = await import('./server.js');
  const client = new Client({ name: 'lifecycle-client', version: '0.10.6' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const stdinEndBefore = process.stdin.listenerCount('end');
  const stdinCloseBefore = process.stdin.listenerCount('close');
  await main({ transport: serverTransport, interruptRecovery });
  await client.connect(clientTransport);
  return {
    client,
    async close(): Promise<void> {
      await client.close();
      await serverTransport.close();
      for (const listener of process.stdin.listeners('end').slice(stdinEndBefore)) process.stdin.removeListener('end', listener as () => void);
      for (const listener of process.stdin.listeners('close').slice(stdinCloseBefore)) process.stdin.removeListener('close', listener as () => void);
    },
  };
}

describe('v0.10.6 L2：真实 server 与真实轮询器生命周期', () => {
  it('v0106-server-starts-and-stops-interrupt-recovery：真实注册面 10 工具、3 秒轮询、unref、shutdown 停止且 stdout 零污染', async () => {
    const root = join(process.cwd(), '.crosschat');
    await writeSession(root, {
      sessionId: 'sess-server', cwd: root, startedAt: NOW - 60_000, lastSeen: NOW,
      liveness: 'running', livenessTs: NOW, lastEventTs: NOW, lastTurnTs: NOW - 10_000,
    });
    const connector = connectorOf();
    const nativeSetInterval = globalThis.setInterval;
    let pollerTimer: ReturnType<typeof setInterval> | undefined;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void, timeout?: number) => {
      pollerTimer = nativeSetInterval(handler, timeout);
      return pollerTimer;
    }) as typeof setInterval);
    const connection = await connectMain({ connector, sessionId: 'sess-server' });
    try {
      const listed = await connection.client.listTools();
      expect(listed.tools).toHaveLength(10);
      await vi.waitFor(() => { expect(connector.opens()).toBe(1); }); // 启动探测
      expect(pollerTimer?.hasRef()).toBe(false);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(connector.opens()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => { expect(connector.opens()).toBe(2); });
      expect(stderrSpy).not.toHaveBeenCalled();
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
    } finally {
      await connection.close();
    }
    await vi.waitFor(() => { expect(exitSpy).toHaveBeenCalledWith(0); });
    const opensAtShutdown = connector.opens();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(connector.opens()).toBe(opensAtShutdown);
    expect(pipeMocks.stopPeerEndpoint).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('v0106-server-degrade-at-startup-keeps-shutdown：真实轮询器启动降级只写一行 stderr、零审计，关闭序列照常', async () => {
    const connection = await connectMain({ loadSqlite: async () => undefined });
    try {
      await vi.waitFor(() => { expect(stderrSpy).toHaveBeenCalledTimes(1); });
      expect(String(stderrSpy!.mock.calls[0]![0])).toContain('node-sqlite-unavailable');
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
      expect(readdirSync(process.cwd())).not.toContain('logs');
    } finally {
      await connection.close();
    }
    await vi.waitFor(() => { expect(exitSpy).toHaveBeenCalledWith(0); });
    expect(pipeMocks.stopPeerEndpoint).toHaveBeenCalledTimes(1);
  });

  it('v0106-main-decorates-real-tool-registration：真实 main 注册面给工具结果附插队提示', async () => {
    const root = join(process.cwd(), '.crosschat');
    const team = newTeamState({ teamId: 'default', founderKey: 'a', now: NOW });
    team.members.push(
      { key: 'a', sessionId: 'sess-decorated-a', role: 'worker', joinedAt: NOW, lastSeen: NOW },
      { key: 'b', sessionId: 'sess-decorated-b', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    );
    await writeTeam(root, team);
    await writeSession(root, {
      sessionId: 'sess-decorated-a', cwd: root, startedAt: NOW, lastSeen: NOW, lastTurnTs: NOW,
    });
    await appendMailbox(root, 'default', 'a', createMessage('b', 'a', '纠偏', { interrupt: true }));

    const connection = await connectMain({ loadSqlite: async () => undefined });
    const { identityStore } = await import('./identity.js');
    try {
      identityStore.bind('__stdio__', {
        sessionKey: 'xc:default:a', teamId: 'default', name: 'a', agentKey: 'a',
        sessionId: 'sess-decorated-a', role: 'worker', boundAt: NOW,
      });
      const result = await connection.client.callTool({ name: 'xc_overview', arguments: { view: 'team' } });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result)).toContain('你有 1 条插队待读');
      const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
      const payloads = content.flatMap((block) => {
        if (block.type !== 'text' || typeof block.text !== 'string') return [];
        try { return [JSON.parse(block.text) as Record<string, unknown>]; } catch { return []; }
      });
      expect(payloads).toContainEqual(expect.objectContaining({ pendingInterrupt: 1 }));
    } finally {
      identityStore.unbind('__stdio__');
      await connection.close();
    }
    await vi.waitFor(() => { expect(exitSpy).toHaveBeenCalledWith(0); });
  });

  it('v0106-tool-and-command-surface-unchanged：真实 main() 注册面工具仍恰 10、命令目录仍恰 8', async () => {
    const connection = await connectMain({ loadSqlite: async () => undefined });
    try {
      const listed = await connection.client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
        'xc_claim', 'xc_dispatch', 'xc_doctor', 'xc_identify', 'xc_overview',
        'xc_read', 'xc_relay', 'xc_report', 'xc_review', 'xc_team',
      ]);
      const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
      expect(readdirSync(join(pluginRoot, 'commands')).filter((name) => /^xc-.*\.md$/.test(name))).toHaveLength(8);
    } finally {
      await connection.close();
    }
    await vi.waitFor(() => { expect(exitSpy).toHaveBeenCalledWith(0); });
  });
});
