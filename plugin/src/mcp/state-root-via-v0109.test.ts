/**
 * v0.10.9（-03）定向测试：MCP 入口状态根审计的**进程内**两半——
 *
 * 1. `resolveDeps` 带出 `stateRootVia`（解析口径）且**自身零写盘**（-03 验收 2）：
 *    调用前后根下快照（相对路径 + sha256）逐项不变，也不在子目录另起 `.crosschat`；
 * 2. 进程内 `main()`（InMemoryTransport + 注入 interruptRecovery，工作目录钉到
 *    临时工作区子目录，照 state-root-anchor-v0108-entries.test.ts 的写法）：启动即
 *    落恰一条 `state-root-resolved{via, root, source:'mcp'}`；**同一测试进程再调一次
 *    main() 仍是恰一条**（每进程至多一条，-03 验收 3）。
 *
 * 隔离：工作目录用 vi.spyOn(process, "cwd") 钉到 TEMP 临时目录（不靠测试进程当前
 * 目录定根）；peer 根钉到本用例临时目录；临时目录用例结束清理。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { main } from './server.js';
import { resolveDeps } from './core.js';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** 造既存协作根 <base>/.crosschat/{registry,teams,logs}。 */
function makeStateRoot(base: string): string {
  const root = join(base, '.crosschat');
  mkdirSync(join(root, 'registry', 'sessions'), { recursive: true });
  mkdirSync(join(root, 'teams', 'default'), { recursive: true });
  mkdirSync(join(root, 'logs'), { recursive: true });
  return root;
}

/** 目录树快照：相对路径 → 文件内容 sha256（解析零写盘的判据）。 */
function snapshotTree(root: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  if (!existsSync(root)) return snapshot;
  for (const entry of readdirSync(root, { recursive: true })) {
    const full = join(root, String(entry));
    if (!statSync(full).isFile()) continue;
    snapshot.set(relative(root, full).replace(/\\/g, '/'), createHash('sha256').update(readFileSync(full)).digest('hex'));
  }
  return snapshot;
}

function engineEvents(root: string): Array<Record<string, unknown>> {
  const file = join(root, 'logs', 'engine.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
}

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

describe('v0.10.9-03：resolveDeps 带解析口径且零写盘', () => {
  it('v0109-resolve-deps-ancestor-zero-write：子目录解析 → via:ancestor，根下快照不变', () => {
    const caseDir = tempDir('xc-v0109-deps-');
    const ws = join(caseDir, 'ws');
    const root = makeStateRoot(ws);
    const sub = join(ws, 'sub');
    mkdirSync(sub, { recursive: true });
    const before = snapshotTree(root);
    const deps = resolveDeps(sub, {});
    expect(deps.stateRootVia).toBe('ancestor');
    expect(resolve(deps.stateRoot)).toBe(resolve(root));
    expect(deps.workspace).toBe(resolve(sub));
    expect([...snapshotTree(root).entries()]).toEqual([...before.entries()]);
    expect(existsSync(join(sub, '.crosschat'))).toBe(false);
  });

  it('v0109-resolve-deps-bare-via：工作区裸拼 → via:bare（字段随形状出口携带）', () => {
    const caseDir = tempDir('xc-v0109-bare-');
    const ws2 = join(caseDir, 'ws2');
    makeStateRoot(ws2);
    const deps = resolveDeps(ws2, {});
    expect(deps.stateRootVia).toBe('bare');
    expect(resolve(deps.stateRoot)).toBe(resolve(join(ws2, '.crosschat')));
  });
});

describe('v0.10.9-03：进程内 main() 的状态根审计（每进程至多一条）', () => {
  it('v0109-main-audit-once-per-process：钉 cwd 到子目录 → 恰一条 source:mcp；再调 main() 仍恰一条', async () => {
    const caseDir = tempDir('xc-v0109-main-');
    const ws = join(caseDir, 'ws');
    const root = makeStateRoot(ws);
    const sub = join(ws, 'sub');
    mkdirSync(sub, { recursive: true });
    const priorCwd = process.cwd();
    const priorEnv = { ...process.env };
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(sub);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stdinEndBefore = process.stdin.listenerCount('end');
    const stdinCloseBefore = process.stdin.listenerCount('close');
    delete process.env['CLAUDE_SESSION_ID'];
    process.env['XC_MESSAGING_DIR'] = join(caseDir, 'peers');
    process.env['XC_WATCHDOG_MS'] = '0';
    const connection = new Client({ name: 'v0109-audit', version: '0.10.9' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await main({ transport: serverTransport, interruptRecovery: { loadSqlite: async () => undefined, stderr: () => {} } });
      await connection.connect(clientTransport);
      let resolved = engineEvents(root).filter((event) => event['event'] === 'state-root-resolved');
      expect(resolved, `engine events: ${JSON.stringify(engineEvents(root))}`).toHaveLength(1);
      expect(resolved[0]!['via']).toBe('ancestor');
      expect(resolved[0]!['source']).toBe('mcp');
      expect(resolve(String(resolved[0]!['root']))).toBe(resolve(root));
      expect(Object.keys(resolved[0]!).sort()).toEqual(['event', 'root', 'source', 'ts', 'via']);

      // 同一测试进程再调一次 main()：模块级闸保证仍是恰一条。
      const second = new Client({ name: 'v0109-audit-2', version: '0.10.9' });
      const [clientTransport2, serverTransport2] = InMemoryTransport.createLinkedPair();
      try {
        await main({ transport: serverTransport2, interruptRecovery: { loadSqlite: async () => undefined, stderr: () => {} } });
        await second.connect(clientTransport2);
        resolved = engineEvents(root).filter((event) => event['event'] === 'state-root-resolved');
        expect(resolved).toHaveLength(1);
      } finally {
        await second.close();
        await serverTransport2.close();
      }
    } finally {
      await connection.close();
      await serverTransport.close();
      exitSpy.mockRestore();
      cwdSpy.mockRestore();
      process.env = priorEnv;
      for (const listener of process.stdin.listeners('end').slice(stdinEndBefore)) process.stdin.removeListener('end', listener as () => void);
      for (const listener of process.stdin.listeners('close').slice(stdinCloseBefore)) process.stdin.removeListener('close', listener as () => void);
    }
  }, 30_000);
});
