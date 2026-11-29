/**
 * v0.10.2（活性残留修复②）：判忙谓词**单一真源**锚定测试。
 *
 * 背景（53 排查 RC2/RC4）：v0.10.0/v0.10.1 的全部忙闸（compact 闸 5 + 锁内复验、
 * dispatch、quick-report、告警收件人、steer 分类）各自复制同款表达式（`liveness`
 * 自述 `running` 且 `plausibleLivenessTs` 可信）——第 7 份拷贝开始
 * 漂移的风险与 V094-13「判据分裂即跨面矛盾」同族。收敛到 core/liveness.ts 的
 * `sessionTurnInProgress` 后，本测试做两件事：
 * 1. 谓词行为锚定（三态 × 时刻可信度 × 缺记录）；
 * 2. **裸表达式禁止令**——扫描 plugin/src 全部 .ts 源文件，断言该表达式只出现在
 *    core/liveness.ts 的定义处（单引号/双引号两种写法都查），防止新的拷贝再出现。
 *    刻意**不加年龄窗**（53 排查 §8.2：窗口取值与真回合长静默冲突、压缩回声重新
 *    武装会造新鲜残留——本次不做，残留治理走回合终点翻 idle 与 stale 清扫）。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyLivenessTransition, sessionTurnInProgress, memberLivenessView } from "./liveness.js";
import { deriveSessionPidEvidence } from "./offline.js";
import type { SessionRecord, TeamMember } from "./types.js";

const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function walkSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkSources(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** 两种引号写法都查的裸表达式（与 53 排查 grep 同款判据）。 */
const BARE_PATTERN = /liveness\s*===\s*['"]running['"]\s*&&\s*plausibleLivenessTs\(/;

function recordOf(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return { sessionId: "sess_x", cwd: "D:\\ws", startedAt: 1, lastSeen: 1, ...overrides };
}

const member: TeamMember = { key: "m", sessionId: "sess_x", role: "worker", joinedAt: 1, lastSeen: 1 };

describe("v0.10.2 修复②：sessionTurnInProgress（判忙谓词单一真源）", () => {
  it("running + 可信时刻 → true（既有忙闸语义逐字节保持）", () => {
    const now = 1_000_000;
    expect(sessionTurnInProgress(recordOf({ liveness: "running", livenessTs: now - 60_000 }), now)).toBe(true);
    // 同态刷新后的形状（applyLivenessTransition 产物）也判 true
    const refreshed = applyLivenessTransition(recordOf({ liveness: "running", livenessTs: now - 60_000 }), "running", now).record;
    expect(sessionTurnInProgress(refreshed, now)).toBe(true);
  });

  it("idle / dead / 无自述 / 缺记录 → false（缺 liveness 字段的存量记录按不忙）", () => {
    const now = 1_000_000;
    expect(sessionTurnInProgress(recordOf({ liveness: "idle", livenessTs: now - 1 }), now)).toBe(false);
    expect(sessionTurnInProgress(recordOf({ liveness: "dead", livenessTs: now - 1 }), now)).toBe(false);
    expect(sessionTurnInProgress(recordOf(), now)).toBe(false);
    expect(sessionTurnInProgress(undefined, now)).toBe(false);
  });

  it("时刻不可信（未来超容差 / 缺失 / 非正数）→ false（伪造或损坏按不忙）", () => {
    const now = 1_000_000;
    expect(sessionTurnInProgress(recordOf({ liveness: "running", livenessTs: now + 6 * 60_000 }), now)).toBe(false);
    expect(sessionTurnInProgress(recordOf({ liveness: "running" }), now)).toBe(false);
    expect(sessionTurnInProgress(recordOf({ liveness: "running", livenessTs: -5 }), now)).toBe(false);
    // 5min 容差内的未来时刻仍可信（plausibleLivenessTs 既有口径不变）
    expect(sessionTurnInProgress(recordOf({ liveness: "running", livenessTs: now + 4 * 60_000 }), now)).toBe(true);
  });

  it("刻意无年龄上界：几小时前的 running 自述仍判 true（治理走翻 idle/清扫，不走判定面降级）", () => {
    const now = 22 * 3_600_000; // ts 必须为正数（plausible 口径），锚点取足够大的 now
    expect(sessionTurnInProgress(recordOf({ liveness: "running", livenessTs: now - 6 * 3_600_000 }), now)).toBe(true);
  });

  it("与 pid 判据单一派生点（deriveSessionPidEvidence）同判据——跨面不再分裂", () => {
    const now = 1_000_000;
    const record = recordOf({ pid: 4242, liveness: "running", livenessTs: now - 1 });
    const evidence = deriveSessionPidEvidence(record, now, () => false);
    expect(evidence?.turnInProgress).toBe(sessionTurnInProgress(record, now));
    expect(evidence?.turnInProgress).toBe(true);
  });

  it("与展示面（memberLivenessView.state）同判据：running 自述可信 → state=running", () => {
    const now = 1_000_000;
    const trusted = recordOf({ liveness: "running", livenessTs: now - 60_000 });
    const untrusted = recordOf({ liveness: "running", livenessTs: now + 6 * 60_000 });
    expect(memberLivenessView(member, trusted, undefined, now).state).toBe("running");
    expect(memberLivenessView(member, untrusted, undefined, now).state).toBe("idle");
  });
});

describe("v0.10.2 修复②：裸表达式禁止令（src 全树扫描）", () => {
  it("【锚点】裸表达式（running 自述直接与 plausibleLivenessTs 相与）只允许出现在 core/liveness.ts 的定义处", () => {
    const offenders: string[] = [];
    for (const file of walkSources(srcDir)) {
      const rel = file.replaceAll("\\", "/").split("/").slice(-2).join("/");
      const text = readFileSync(file, "utf8");
      if (!BARE_PATTERN.test(text)) continue;
      if (rel.endsWith("core/liveness.ts")) continue; // 单一定义点豁免
      offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it("定义点恰一份（防止单一定义文件内部再长出第二份拷贝）", () => {
    const text = readFileSync(join(srcDir, "core", "liveness.ts"), "utf8");
    const hits = text.match(new RegExp(BARE_PATTERN.source, "g")) ?? [];
    expect(hits).toHaveLength(1);
  });
});
