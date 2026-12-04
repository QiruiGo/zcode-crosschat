/**
 * v0.10.6（中断后恢复空闲）L1/L4：注册表侧的中断迁移（B1/B5）与增量字段兼容。
 *
 * 真实临时状态根 + 真实 registry 文件锁与原子写；审计读 engine.jsonl 逐行断言。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  listRunningSessionRecords,
  markSessionIdle,
  markSessionIdleFromInterruptMarker,
  readSession,
  readSessionWitness,
  refreshSessionLastSeen,
  writeSession,
} from './registry.js';
import { engineLogFile } from './paths.js';
import { coerceSessionRecord } from './types.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xc-registry-interrupt-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function readEngineEvents(): Array<Record<string, unknown>> {
  const file = engineLogFile(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** 自述 running、lastTurnTs 早于标记 completed_at 的会话记录（B5 三条件全过的形态）。 */
async function seedRunning(sid = 'sess_x', lastTurnTs = 1_000): Promise<void> {
  await writeSession(root, {
    sessionId: sid, cwd: 'D:\\ws', startedAt: 500, lastSeen: lastTurnTs,
    liveness: 'running', livenessTs: lastTurnTs, lastEventTs: lastTurnTs, lastTurnTs,
  });
}

describe('v0.10.6 B1/B5：markSessionIdleFromInterruptMarker', () => {
  it('interrupt-idle-transition-and-audit：迁移/字段/审计/证言一体', async () => {
    await seedRunning();
    const transition = await markSessionIdleFromInterruptMarker(root, 'sess_x', { turnId: 'turn-7', completedAt: 1_500 }, { now: 2_000 });
    expect(transition).toEqual({ from: 'running', to: 'idle' });
    const record = await readSession(root, 'sess_x');
    expect(record?.liveness).toBe('idle');
    expect(record?.idleReason).toBe('interrupt-marker');
    expect(record?.handledInterruptTurnId).toBe('turn-7');
    expect(record?.livenessTs).toBe(2_000);
    // 审计恰一条：session-idle + prev/state + source/turnId（与正常 Stop 区分）。
    const idles = readEngineEvents().filter((event) => event['event'] === 'session-idle');
    expect(idles).toHaveLength(1);
    expect(idles[0]).toMatchObject({ sessionId: 'sess_x', prev: 'running', state: 'idle', source: 'interrupt-marker', turnId: 'turn-7' });
    // 证言同步 idle（补醒/待续跑两条 idle 闸立即可用）。
    expect(await readSessionWitness(root, 'sess_x')).toMatchObject({ kind: 'idle', ts: 2_000 });
  });

  it('interrupt-idle-lock-recheck：锁内三条件复验不满足 → 零写入零事件', async () => {
    const cases: Array<{ name: string; record: Parameters<typeof writeSession>[1] }> = [
      { name: 'idle', record: { sessionId: 'sess_a', cwd: '', startedAt: 1, lastSeen: 1, liveness: 'idle', livenessTs: 1, lastTurnTs: 500 } },
      { name: 'dead', record: { sessionId: 'sess_a', cwd: '', startedAt: 1, lastSeen: 1, liveness: 'dead', livenessTs: 1, lastTurnTs: 500 } },
      { name: 'lastTurnTs 等于 completedAt', record: { sessionId: 'sess_a', cwd: '', startedAt: 1, lastSeen: 1, liveness: 'running', livenessTs: 1, lastTurnTs: 2_000 } },
      { name: 'lastTurnTs 晚于标记（新回合）', record: { sessionId: 'sess_a', cwd: '', startedAt: 1, lastSeen: 1, liveness: 'running', livenessTs: 1, lastTurnTs: 3_000 } },
      { name: 'lastTurnTs 缺失', record: { sessionId: 'sess_a', cwd: '', startedAt: 1, lastSeen: 1, liveness: 'running', livenessTs: 1 } },
      { name: 'handledInterruptTurnId 已命中', record: { sessionId: 'sess_a', cwd: '', startedAt: 1, lastSeen: 1, liveness: 'running', livenessTs: 1, lastTurnTs: 500, handledInterruptTurnId: 'turn-7' } },
    ];
    for (const { name, record } of cases) {
      await writeSession(root, record);
      const file = join(root, 'registry', 'sessions', 'sess_a.json');
      const bytesBefore = readFileSync(file);
      const mtimeBefore = statSync(file).mtimeMs;
      const transition = await markSessionIdleFromInterruptMarker(root, 'sess_a', { turnId: 'turn-7', completedAt: 2_000 }, { now: 9_000 });
      expect(transition, name).toBeNull();
      expect(readFileSync(file).equals(bytesBefore), `${name}：记录字节不变`).toBe(true);
      expect(statSync(file).mtimeMs, `${name}：mtime 不变`).toBe(mtimeBefore);
      expect(readEngineEvents().filter((event) => event['event'] === 'session-idle'), `${name}：零迁移事件`).toHaveLength(0);
    }
    // 无记录：同样零写入零事件。
    expect(await markSessionIdleFromInterruptMarker(root, 'sess_none', { turnId: 't', completedAt: 2_000 })).toBeNull();
  });

  it('interrupt-idle-audit-best-effort：审计写失败不回滚迁移、不重试', async () => {
    await seedRunning('sess_b', 1_000);
    // 占用 engine.jsonl 路径（目录）→ logEngineEvent 追加必失败（自吞，log.ts 纪律）。
    mkdirSync(engineLogFile(root), { recursive: true });
    const transition = await markSessionIdleFromInterruptMarker(root, 'sess_b', { turnId: 'turn-1', completedAt: 1_200 }, { now: 2_000 });
    expect(transition).toEqual({ from: 'running', to: 'idle' });
    const record = await readSession(root, 'sess_b');
    expect(record?.liveness).toBe('idle');
    expect(record?.handledInterruptTurnId).toBe('turn-1');
    expect(await readSessionWitness(root, 'sess_b')).toMatchObject({ kind: 'idle' });
  });

  it('interrupt-marker-idempotent-same-turn：同 turn_id 重复输入只迁移一次、审计至多一条', async () => {
    await seedRunning('sess_c', 1_000);
    const marker = { turnId: 'turn-5', completedAt: 1_400 };
    expect(await markSessionIdleFromInterruptMarker(root, 'sess_c', marker, { now: 2_000 })).not.toBeNull();
    expect(await markSessionIdleFromInterruptMarker(root, 'sess_c', marker, { now: 3_000 })).toBeNull();
    expect(await markSessionIdleFromInterruptMarker(root, 'sess_c', marker, { now: 4_000 })).toBeNull();
    expect(readEngineEvents().filter((event) => event['event'] === 'session-idle')).toHaveLength(1);
    expect((await readSession(root, 'sess_c'))?.handledInterruptTurnId).toBe('turn-5');
  });

  it('interrupt-marker-idempotent-cross-process：并发两路（真实文件锁串行）只迁移一次', async () => {
    await seedRunning('sess_d', 1_000);
    const marker = { turnId: 'turn-3', completedAt: 1_100 };
    const results = await Promise.all([
      markSessionIdleFromInterruptMarker(root, 'sess_d', marker, { now: 2_000 }),
      markSessionIdleFromInterruptMarker(root, 'sess_d', marker, { now: 2_000 }),
    ]);
    expect(results.filter((transition) => transition !== null)).toHaveLength(1);
    expect(readEngineEvents().filter((event) => event['event'] === 'session-idle')).toHaveLength(1);
    expect((await readSession(root, 'sess_d'))?.liveness).toBe('idle');
  });

  it('interrupt-idle-distinct-from-stop：Stop 路径写 idleReason=stop、审计不带中断来源', async () => {
    await seedRunning('sess_e', 1_000);
    // stop.ts 的调用形态（B1 L3 的写入面在此钉住；钩子入口见 hooks 测试）。
    const transition = await markSessionIdle(root, 'sess_e', { now: 2_000, idleReason: 'stop' });
    expect(transition).toEqual({ from: 'running', to: 'idle' });
    const record = await readSession(root, 'sess_e');
    expect(record?.idleReason).toBe('stop');
    expect(record?.handledInterruptTurnId).toBeUndefined();
    const idles = readEngineEvents().filter((event) => event['event'] === 'session-idle');
    expect(idles).toHaveLength(1);
    expect(idles[0]).not.toHaveProperty('source');
    expect(idles[0]).not.toHaveProperty('turnId');
    expect(idles[0]).not.toHaveProperty('reason');
  });

  it('markSessionIdle 不带 idleReason 时清除旧值（自愈面不冒名 Stop/中断）', async () => {
    await seedRunning('sess_f', 1_000);
    await markSessionIdleFromInterruptMarker(root, 'sess_f', { turnId: 't', completedAt: 1_200 }, { now: 2_000 });
    expect((await readSession(root, 'sess_f'))?.idleReason).toBe('interrupt-marker');
    // 再次 running（新一轮）后被 stale-sweep 形态的 markSessionIdle（不带 idleReason）翻转。
    await refreshSessionLastSeen(root, 'sess_f', { now: 3_000 });
    await markSessionIdle(root, 'sess_f', { now: 4_000, reason: 'stale-sweep' });
    const record = await readSession(root, 'sess_f');
    expect(record?.idleReason).toBeUndefined();
    expect(record?.handledInterruptTurnId).toBe('t'); // 去重台账保留（同 turn 幂等不受影响）
  });
});

describe('v0.10.6 B1：增量字段兼容（coerceSessionRecord）', () => {
  it('interrupt-idle-incremental-fields-compat：旧记录缺字段照读；合法值透传；非法值整字段丢弃', () => {
    const now = 10_000;
    // 旧记录（无新字段）：照常解析，两字段 absent。
    const legacy = coerceSessionRecord({ sessionId: 's', cwd: '', startedAt: 1, lastSeen: 2 }, 's', now);
    expect(legacy.ok).toBe(true);
    if (legacy.ok) {
      expect(legacy.record.idleReason).toBeUndefined();
      expect(legacy.record.handledInterruptTurnId).toBeUndefined();
    }
    // 合法增量值透传。
    const withFields = coerceSessionRecord(
      { sessionId: 's', cwd: '', startedAt: 1, lastSeen: 2, idleReason: 'interrupt-marker', handledInterruptTurnId: 'turn-1' },
      's', now,
    );
    expect(withFields.ok).toBe(true);
    if (withFields.ok) {
      expect(withFields.record.idleReason).toBe('interrupt-marker');
      expect(withFields.record.handledInterruptTurnId).toBe('turn-1');
    }
    // 枚举外取值/空串：整字段丢弃，不拒整条记录（与 regToken 等字符串字段同款宽容纪律）。
    const invalid = coerceSessionRecord(
      { sessionId: 's', cwd: '', startedAt: 1, lastSeen: 2, idleReason: 'stale-sweep', handledInterruptTurnId: '' },
      's', now,
    );
    expect(invalid.ok).toBe(true);
    if (invalid.ok) {
      expect(invalid.record.idleReason).toBeUndefined();
      expect(invalid.record.handledInterruptTurnId).toBeUndefined();
    }
  });
});

describe('v0.10.6 A3：listRunningSessionRecords（轮询候选面）', () => {
  it('只列自述 running 的记录；idle/dead/坏记录/无目录不列', async () => {
    expect(await listRunningSessionRecords(root)).toEqual([]); // 目录不存在 → 空清单
    await writeSession(root, { sessionId: 'r1', cwd: '', startedAt: 1, lastSeen: 1, liveness: 'running', livenessTs: 1 });
    await writeSession(root, { sessionId: 'i1', cwd: '', startedAt: 1, lastSeen: 1, liveness: 'idle', livenessTs: 1 });
    await writeSession(root, { sessionId: 'd1', cwd: '', startedAt: 1, lastSeen: 1, liveness: 'dead', livenessTs: 1 });
    await writeSession(root, { sessionId: 'n1', cwd: '', startedAt: 1, lastSeen: 1 }); // 无 liveness 字段
    mkdirSync(join(root, 'registry', 'sessions'), { recursive: true });
    const corruptPath = join(root, 'registry', 'sessions', 'bad.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(corruptPath, '{broken', 'utf8');
    const running = await listRunningSessionRecords(root);
    expect(running.map((record) => record.sessionId)).toEqual(['r1']);
  });
});
