/**
 * v0.10.7 定向单测：**自述 dead 的会话只认会话专属正向证据才复活**（core/liveness.ts
 * memberLivenessView 的 dead 谓词）。
 *
 * 缺陷形态（生产实测，2026-12-04~12-06 六次翻转）：已判死成员的 peer 残留记录
 * （lastSeen 停在两天前）其 pid 被系统回收复用给无关进程 → scanPeers 把死行归类
 * `lastSeen-stale`（peerregistry.ts 只看该行 pid 当拍是否存在）→ memberLiveness 判
 * `heartbeat-stale`（offline.ts dead 行任一 reason≠pid-dead 分支）→ 旧视图谓词
 * 「heartbeat-stale 压过记录自述 dead」把死人洗成活 → 看门狗重新武装
 * （clearSessionDead 落裸 session-idle{prev:"dead"}）→ 60s 后 suspect、120s 后重新
 * 判死并重复发 member-dead 告警。同族路径：记录 pid 被复用（offline.ts 注册表活 pid
 * 一票否决分支）同样只制造 heartbeat-stale。
 *
 * 修法口径：自述 dead 的记录只有「该会话自己的心跳在 60 秒内」（peer active 行 →
 * live）或「该会话自己的钩子把记录写回非 dead」（记录不再自述 dead）才算复活；
 * heartbeat-stale（可由 pid 复用制造，不是会话专属的正向证据）不再压过 dead 自述。
 *
 * 覆盖（与 engine/watchdog-v0107-rearm-pid-reuse.test.ts 的集成面互补，本文件只锚
 * 视图纯函数三分支）：
 *  1. 记录自述 dead + dead 行 reason=lastSeen-stale（peer 记录 pid 被复用）→ 仍 dead；
 *  2. 记录自述 dead + dead 行全 pid-dead + 注入 sessionPid.alive===true（记录 pid 被
 *     复用，offline.ts:221 一票否决路径）→ 仍 dead；
 *  3. 记录自述 dead + peer active 行心跳新鲜（live，会话自己的 server 在跳）→ 不判
 *     dead（复活的合法证据照常放行，防修法收紧过度）。
 */
import { describe, expect, it } from "vitest";
import { memberLivenessView } from "./liveness.js";
import type { PeerScanResult, PeerRecord } from "./peerregistry.js";
import { localPidDomain } from "./peerdir.js";
import type { SessionRecord, TeamMember } from "./types.js";

const NOW = 10 * 60_000;

function member(): TeamMember {
  return { key: "worker-1", sessionId: "sess_w1", role: "worker", joinedAt: 1_000, lastSeen: 1_000 };
}

/** 自述 dead 的会话记录（判亡翻转后、钩子再未写回的形态）。 */
function deadClaimingRecord(): SessionRecord {
  return {
    sessionId: "sess_w1",
    cwd: "",
    startedAt: NOW - 3_600_000,
    lastSeen: NOW - 90_000,
    pid: 2_147_483_645, // 近 INT32_MAX：真实系统不会分配，pidAlive 恒 false
    liveness: "dead",
    livenessTs: NOW - 60_000,
    lastEventTs: NOW - 60_000,
  };
}

function peerRow(overrides: Partial<PeerRecord> = {}): PeerRecord {
  return {
    pid: process.pid, // 本测试进程：pidAlive 恒 true（「pid 被无关进程复用」的模拟）
    sessionId: "sess_w1",
    messagingSocketPath: "\\\\.\\pipe\\LOCAL\\xc-v0107-dead-claim",
    pidDomain: localPidDomain(),
    peerProtocol: 1,
    peerFeatures: [],
    kind: "interactive",
    formerNames: [],
    startedAt: NOW - 3 * 24 * 60 * 60_000,
    lastSeen: NOW - 2 * 24 * 60 * 60_000, // 残留：lastSeen 停在两天前
    ...overrides,
  };
}

describe("v0.10.7：自述 dead 的会话只认会话专属正向证据才复活（memberLivenessView dead 谓词）", () => {
  it("记录自述 dead + dead 行 reason=lastSeen-stale（peer 记录 pid 被无关进程复用）→ 仍判 dead", () => {
    const scan: PeerScanResult = {
      active: [],
      dead: [{ record: peerRow(), reason: "lastSeen-stale" }],
      foreign: [],
      skipped: 0,
    };
    const view = memberLivenessView(member(), deadClaimingRecord(), scan, NOW, {
      sessionPid: { pid: 2_147_483_645, alive: false },
    });
    // 修复前红：heartbeat-stale 压过 dead 自述 → state 为 idle（死人被洗成活）
    expect(view.state).toBe("dead");
    expect(view.endpointLive).toBe(false);
  });

  it("记录自述 dead + dead 行全 pid-dead + 记录 pid 被复用（sessionPid.alive=true，一票否决路径）→ 仍判 dead", () => {
    const scan: PeerScanResult = {
      active: [],
      dead: [{ record: peerRow({ pid: 2_147_483_647 }), reason: "pid-dead" }],
      foreign: [],
      skipped: 0,
    };
    const view = memberLivenessView(member(), deadClaimingRecord(), scan, NOW, {
      // offline.ts 的「注册表活 pid 一票否决」路径：记录 pid 存活 → heartbeat-stale
      sessionPid: { pid: 4_242, alive: true },
    });
    expect(view.state).toBe("dead");
  });

  it("记录自述 dead + peer active 行心跳新鲜（live，该会话自己的 server 在跳）→ 不判 dead（复活照常放行）", () => {
    const scan: PeerScanResult = {
      active: [peerRow({ lastSeen: NOW - 1_000 })],
      dead: [],
      foreign: [],
      skipped: 0,
    };
    const view = memberLivenessView(member(), deadClaimingRecord(), scan, NOW, {
      sessionPid: { pid: 2_147_483_645, alive: false },
    });
    // 防修法过度收紧：真心跳（≤60s）仍是压过 dead 自述的合法复活证据
    expect(view.state).not.toBe("dead");
    expect(view.endpointLive).toBe(true);
  });
});
