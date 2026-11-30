/**
 * v0.10.2（活性残留修复①后半）：member-add 供给代写**不再延续旧化身的活性残留**。
 *
 * 背景（53 排查 A 路 §4.4）：Phase 3 代写旧实现 spread `preboundRest`，把旧记录的
 * `liveness/livenessTs/lastEventTs` 原样带回——上一化身崩溃/被杀遗留的 running 残留
 * 会跨化身延续，继续顶死 compact 闸 5、派单忙闸、告警忙闸（member_busy 恒报）。
 *
 * 修法（mcp/tools-team.ts Phase 3）：经 `applyLivenessTransition(..., "idle", readyAt)`
 * 翻平成 idle（时刻 = 本次供给时刻），与「清旧 pid 证据」（v0.9.4 A1）同一锁内直写
 * 纪律（Phase 3 已持 registry 锁，markSessionIdle 内置锁不可重入）；不落迁移事件
 * （member-added 事件即本时刻的审计锚）。选翻平 idle 而非删字段：保持「凡触过
 * registry 的记录都带活性三字段」的形状不变式，且 dead → idle 的判亡残留同样覆盖。
 *
 * provisionMember 以 mock 替身注入（零真实会话，同 tools-team-v0100d-member-add-duty
 * 模式）；供给返回的 sessionId 固定为 `sess_<key>`，预置记录即「同 sid 重供给」形态。
 *
 * v0.10.2（评审组5-c）补充锁定：翻平有唯一例外——旧记录 pid 真判存活且自述活回合时
 * **不翻平**（供给超时后孤儿宿主进程仍可能跑真回合，翻平即误伤；与 stale 清扫同口径
 * 「pid 存活不猜」）。pid 缺失/已亡仍照常翻平（崩溃 running 与判亡 dead 两种残留）。
 *
 * v0.10.2（联调 S3 修复）补充锁定：真实宿主里 sid 复用不可达（probeSession 只认本
 * app-server 实例已激活的会话，每次供给全新瞬态 keeper → probe 恒假 → 恒建新 sid），
 * 重供给恒换新 sid——翻平面的生产落点是**旧绑定 sid 的那条记录**（否则旧残留被孤立成
 * 孤儿 running）；且旧 sid 必须在 **Phase 1**（供给开始前）捕获：Phase 2 欢迎回合里新
 * 成员自注册已把 names.json 改绑成新 sid，Phase 3 读当前绑定只能拿到新 sid（本文件
 * provisionMember mock 如实复现这次改绑，全部用例跑在真实时序下）。
 * 以下五例钉住新 sid 路径：旧 sid running 残留被翻平、旧 sid 活回合（pid 真判存活）
 * 被豁免、旧 sid 已 idle 不写、无旧绑定不翻、旧 sid = 新 sid（复用形态）不重复处理。
 *
 * 本文件共 **17 例**（原 10 例全部保留，v0.10.3 新增 7 例）。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemberToolCore } from "./tools-team.js";
import { identityStore } from "./identity.js";
import { bindName, readSession, writeSession, writeSessionWitness } from "../core/registry.js";
import { provisionMember } from "../engine/provision.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readTeam, writeTeam } from "../core/teamstate.js";
import type { TeamMember, TeamState } from "../core/types.js";
import type { ToolDeps } from "./core.js";

vi.mock("../engine/provision.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/provision.js")>();
  const { bindName } = await import("../core/registry.js");
  return {
    ...actual,
    provisionMember: vi.fn(async (deps: ToolDeps, spec: { key: string }) => {
      // 真实时序（联调 S3 根因）：Phase 2 欢迎回合里新成员自注册（xc_identify →
      // mcp/identity.ts bindName）把 names.json 改绑成**新 sid**——到 Phase 3 时当前绑定
      // 已是新 sid，旧 sid 只能靠 Phase 1 的捕获（plan.prevSid）拿到。mock 如实复现这次
      // 改绑，全部用例都在真实时序下运行。
      const sid = `sess_${spec.key}`;
      await bindName(deps.stateRoot, spec.key, {
        sessionId: sid,
        role: "worker",
        registeredAt: Date.now(),
        issuedBy: "engine",
      });
      return {
        sessionId: sid,
        providerId: "prov-test",
        modelId: "glm-test",
        reasoningLevel: "max",
        welcomeResponse: "welcome (mock)",
        reprovisioned: false,
      };
    }),
  };
});

let workDir: string;
let stateRoot: string;
let deps: ToolDeps;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "xc-v0102-provision-"));
  stateRoot = join(workDir, ".crosschat");
  deps = { stateRoot, workspace: workDir, env: {} };
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function teamWith(members: TeamMember[]): TeamState {
  return {
    teamId: "default",
    name: "default",
    founderKey: "ldr1",
    leadKey: "ldr1",
    phase: "open",
    members,
    tasks: [],
    seq: 0,
    createdAt: 1,
  };
}

function member(key: string, state: TeamMember["state"], overrides: Partial<TeamMember> = {}): TeamMember {
  return { key, sessionId: key === "ldr1" ? "sess_ldr1" : "", role: "worker", identity: "engine", joinedAt: 1, lastSeen: 1, state, ...overrides };
}

async function bindLead(): Promise<void> {
  await writeSession(stateRoot, { sessionId: "sess_ldr1", cwd: workDir, startedAt: Date.now(), lastSeen: Date.now() });
  identityStore.bind("conn-lead", {
    sessionKey: "xc:default:ldr1",
    teamId: "default",
    name: "ldr1",
    agentKey: "ldr1",
    sessionId: "sess_ldr1",
    role: "worker",
    boundAt: Date.now(),
  });
}

async function addMember(key: string): Promise<void> {
  const result = await createMemberToolCore(deps).xc_member_add({ name: key }, "conn-lead");
  expect(result.isError).toBeFalsy();
}

describe("v0.10.2 修复①：member-add 供给代写翻平活性残留", () => {
  it("【锚点】同 sid 重供给：旧化身的 running 残留翻平成 idle，pid 证据照旧清除，其余字段保留", async () => {
    await bindLead();
    await writeTeam(stateRoot, teamWith([member("ldr1", "ready")]));
    const staleTs = Date.now() - 3_600_000; // 上一化身 1 小时前的 running 自述
    const regToken = "tok-keep-me";
    await writeSession(stateRoot, {
      sessionId: "sess_m1",
      cwd: "D:\\old",
      startedAt: 111,
      lastSeen: staleTs,
      pid: 0x7ffffff0, // 旧宿主进程 pid（Phase 3 的 A1 清除面）
      liveness: "running",
      livenessTs: staleTs,
      lastEventTs: staleTs,
      regToken,
    });
    await addMember("m1");
    const record = await readSession(stateRoot, "sess_m1");
    expect(record?.liveness).toBe("idle"); // 残留不跨化身延续
    expect(record?.livenessTs).toBeGreaterThan(Date.now() - 60_000); // 时刻 = 本次供给
    expect(record?.lastEventTs).toBe(record?.livenessTs);
    expect(record?.pid).toBeUndefined(); // A1 既有口径不变
    expect(record?.boundName).toBe("m1"); // 无头持有者标照旧
    expect(record?.regToken).toBe(regToken); // 锚定令牌保留（a6 口径不变）
    expect(record?.startedAt).toBe(111); // startedAt 保留
  });

  it("判亡残留（自述 dead）同样翻平成 idle——dead → idle 迁移被供给覆盖", async () => {
    await bindLead();
    await writeTeam(stateRoot, teamWith([member("ldr1", "ready")]));
    const staleTs = Date.now() - 3_600_000;
    await writeSession(stateRoot, {
      sessionId: "sess_m2",
      cwd: "D:\\old",
      startedAt: 1,
      lastSeen: staleTs,
      liveness: "dead",
      livenessTs: staleTs,
      lastEventTs: staleTs,
    });
    await addMember("m2");
    expect((await readSession(stateRoot, "sess_m2"))?.liveness).toBe("idle");
  });

  it("首供（无旧记录）→ 代写直落 idle 三字段（形状与既有供给代写一致）", async () => {
    await bindLead();
    await writeTeam(stateRoot, teamWith([member("ldr1", "ready")]));
    await addMember("m3");
    const record = await readSession(stateRoot, "sess_m3");
    expect(record?.liveness).toBe("idle");
    expect(record?.livenessTs).toBeGreaterThan(Date.now() - 60_000);
    expect(record?.boundName).toBe("m3");
    expect(record?.pid).toBeUndefined();
  });

  it("组5-c：旧记录自述活回合且 pid 真判存活 → 不翻平（活性三字段原样保留，pid 照旧剥掉）", async () => {
    // 合法流程可达形态：failed→auto 重供给复用 sid，供给超时/杀不尽的孤儿宿主进程仍在
    // 旧 sid 上跑真回合（provision.ts finally 的 keeper.kill() 杀不到它）。此时翻平会
    // 把真回合的 running 抹成 idle（忙闸误开至下一钩子事件）。存活豁免 = 与 stale 清扫
    // 同口径「pid 存活不猜」；pid 用本测试进程真判（零测试钩子，同 stale 清扫先例）。
    await bindLead();
    await writeTeam(stateRoot, teamWith([member("ldr1", "ready")]));
    const liveTs = Date.now() - 30_000; // 30s 前的 running 自述（供给超时后的孤儿真回合）
    const regToken = "tok-orphan";
    await writeSession(stateRoot, {
      sessionId: "sess_m4",
      cwd: "D:\\old",
      startedAt: 1,
      lastSeen: liveTs,
      pid: process.pid, // 活进程：真 pidAlive 判定
      liveness: "running",
      livenessTs: liveTs,
      lastEventTs: liveTs,
      regToken,
    });
    await addMember("m4");
    const record = await readSession(stateRoot, "sess_m4");
    expect(record?.liveness).toBe("running"); // 活回合不被抹
    expect(record?.livenessTs).toBe(liveTs); // 活性三字段原样保留（不翻平）
    expect(record?.lastEventTs).toBe(liveTs);
    expect(record?.pid).toBeUndefined(); // A1 剥 pid 口径不变（无 pid 残留归 stale 清扫/钩子自愈）
    expect(record?.boundName).toBe("m4"); // 其余字段照旧代写
    expect(record?.regToken).toBe(regToken);
    expect(record?.lastSeen).toBeGreaterThan(Date.now() - 60_000); // lastSeen = 供给时刻
  });

  it("组5-c 对照：pid 存活但旧记录自述 dead（判亡残留）→ 照常翻平 idle（豁免只保护活回合）", async () => {
    // 豁免判据是「pid 活 ∧ 自述活回合」二者同时成立；自述 dead 时不满足前半语义外的
    // 活回合条件（判亡翻转 + pid 复用撞活进程 = v0.10.0 僵尸回路口径：仍按死人处理），
    // 重供给后新化身以 idle 开局的口径不变。
    await bindLead();
    await writeTeam(stateRoot, teamWith([member("ldr1", "ready")]));
    const deadTs = Date.now() - 3_600_000;
    await writeSession(stateRoot, {
      sessionId: "sess_m5",
      cwd: "D:\\old",
      startedAt: 1,
      lastSeen: deadTs,
      pid: process.pid, // 活进程（pid 复用形态）
      liveness: "dead",
      livenessTs: deadTs,
      lastEventTs: deadTs,
    });
    await addMember("m5");
    const record = await readSession(stateRoot, "sess_m5");
    expect(record?.liveness).toBe("idle"); // dead → idle 照常覆盖
    expect(record?.livenessTs).toBeGreaterThan(Date.now() - 60_000);
    expect(record?.pid).toBeUndefined();
  });

  it("S3 新 sid 路径：旧绑定 sid 的 running 残留（无 pid）随重供给翻平，不再孤立成孤儿", async () => {
    // 真实宿主形态 + 真实时序（联调 S3 根因）：probeSession 恒假 → sid 复用不可达 →
    // 重供给恒换新 sid（联调实测 m2→sess_2d0ba567）；且 Phase 2 欢迎回合里新成员自注册
    // 已把 names.json 改绑成新 sid（本文件的 provisionMember mock 如实复现这次改绑）——
    // Phase 3 若去读「当前绑定」只能拿到新 sid、翻平块被整个跳过（旧实现 bug），旧 sid
    // 必须来自 Phase 1 的捕获。旧 sid 记录若不被翻平就成孤儿 running（无 pid 归 60min
    // stale 清扫、期间占用「该 sid 曾属某成员」的观测面）。
    await bindLead();
    await writeTeam(stateRoot, teamWith([
      member("ldr1", "ready"),
      member("m6", "failed", { sessionId: "sess_old6", duty: "旧职能" }),
    ]));
    // 供给前的旧绑定（成员行 sessionId 在 Phase 1 已被清空，names.json 绑定是唯一来源）
    await bindName(stateRoot, "m6", { sessionId: "sess_old6", role: "worker", registeredAt: 1, issuedBy: "engine" });
    const staleTs = Date.now() - 3_600_000;
    await writeSession(stateRoot, {
      sessionId: "sess_old6",
      cwd: "D:\\old",
      startedAt: 1,
      lastSeen: staleTs,
      liveness: "running",
      livenessTs: staleTs,
      lastEventTs: staleTs,
    });
    await addMember("m6"); // 供给返回新 sid sess_m6；欢迎回合把绑定改绑成 sess_m6
    // 旧 sid 残留：翻平 idle（时刻 = 供给时刻），pid 不动（已不在花名册，pid 判据归清扫）
    const old = await readSession(stateRoot, "sess_old6");
    expect(old?.liveness).toBe("idle");
    expect(old?.livenessTs).toBeGreaterThan(Date.now() - 60_000);
    expect(old?.lastEventTs).toBe(old?.livenessTs);
    // 新 sid 记录：照旧直落 idle 三字段（首供形状）
    const fresh = await readSession(stateRoot, "sess_m6");
    expect(fresh?.liveness).toBe("idle");
    expect(fresh?.boundName).toBe("m6");
    // 成员行改绑新 sid、duty 保留（幂等性不受影响）
    const team = (await readTeam(stateRoot, "default"))!;
    const row = team.members.find((m) => m.key === "m6")!;
    expect(row.sessionId).toBe("sess_m6");
    expect(row.state).toBe("ready");
    expect(row.duty).toBe("旧职能");
  });

  it("S3 无旧绑定：names.json 没有该花名的旧 sid（Phase 1 捕获为空）→ 不翻任何记录", async () => {
    // 保守边界：没有捕获到旧 sid 就无从判断哪条记录是「本成员的上一化身」——不猜、不翻
    // （残留归 stale 清扫/判亡链兜底）。与本次供给无关的 running 记录必须原样保留。
    await bindLead();
    await writeTeam(stateRoot, teamWith([member("ldr1", "ready")]));
    const staleTs = Date.now() - 3_600_000;
    await writeSession(stateRoot, {
      sessionId: "sess_unrelated",
      cwd: "D:\\old",
      startedAt: 1,
      lastSeen: staleTs,
      liveness: "running",
      livenessTs: staleTs,
      lastEventTs: staleTs,
    });
    await addMember("m9"); // 首供：供给前没有任何旧绑定
    expect((await readSession(stateRoot, "sess_unrelated"))?.liveness).toBe("running"); // 不被翻
    expect((await readSession(stateRoot, "sess_unrelated"))?.livenessTs).toBe(staleTs);
    expect((await readSession(stateRoot, "sess_m9"))?.liveness).toBe("idle"); // 新化身照旧
  });

  it("S3 同 sid 路径（sid 复用成立时）：旧 sid = 新 sid → 旧 sid 块不重复处理，主翻平一手包办", async () => {
    // sid 复用在真实宿主不可达（probeSession 恒假），但判据必须钉住：旧绑定就指向本次
    // 供给返回的 sid 时，prebound 就是旧记录本体，主翻平块已包办（剥 pid + 翻 idle），
    // 旧 sid 块若再进去是一次多余读盘（且会读到刚写好的 idle 记录后空转）。
    await bindLead();
    await writeTeam(stateRoot, teamWith([member("ldr1", "ready")]));
    const staleTs = Date.now() - 3_600_000;
    await writeSession(stateRoot, {
      sessionId: "sess_m10",
      cwd: "D:\\old",
      startedAt: 1,
      lastSeen: staleTs,
      pid: 0x7ffffff0, // 旧宿主 pid（A1 清除面）
      liveness: "running",
      livenessTs: staleTs,
      lastEventTs: staleTs,
      regToken: "tok-same-sid",
    });
    await bindName(stateRoot, "m10", { sessionId: "sess_m10", role: "worker", registeredAt: 1, issuedBy: "engine" });
    await addMember("m10"); // mock 返回 sess_m10 = 旧 sid（复用形态）
    const record = await readSession(stateRoot, "sess_m10");
    expect(record?.liveness).toBe("idle"); // 主翻平包办
    expect(record?.livenessTs).toBeGreaterThan(Date.now() - 60_000);
    expect(record?.pid).toBeUndefined(); // A1 剥 pid 照旧
    expect(record?.regToken).toBe("tok-same-sid"); // 锚定令牌保留
  });

  it("S3 新 sid 路径 + 存活豁免：旧 sid 自述活回合且 pid 真判存活 → 不翻平（孤儿宿主可能是真回合）", async () => {
    await bindLead();
    await writeTeam(stateRoot, teamWith([
      member("ldr1", "ready"),
      member("m7", "failed", { sessionId: "sess_old7" }),
    ]));
    await bindName(stateRoot, "m7", { sessionId: "sess_old7", role: "worker", registeredAt: 1, issuedBy: "engine" });
    const liveTs = Date.now() - 30_000;
    await writeSession(stateRoot, {
      sessionId: "sess_old7",
      cwd: "D:\\old",
      startedAt: 1,
      lastSeen: liveTs,
      pid: process.pid, // 真 pidAlive 判定活着（零测试钩子）
      liveness: "running",
      livenessTs: liveTs,
      lastEventTs: liveTs,
    });
    await addMember("m7");
    const old = await readSession(stateRoot, "sess_old7");
    expect(old?.liveness).toBe("running"); // 活回合不被抹（组5-c 同款豁免）
    expect(old?.livenessTs).toBe(liveTs);
    expect(old?.pid).toBe(process.pid); // 豁免 = 不写，pid 原样
    expect((await readSession(stateRoot, "sess_m7"))?.liveness).toBe("idle"); // 新化身照旧
  });

  it("S3 新 sid 路径 + no-op：旧 sid 已 idle → 不写（不制造无谓写盘）", async () => {
    await bindLead();
    await writeTeam(stateRoot, teamWith([
      member("ldr1", "ready"),
      member("m8", "failed", { sessionId: "sess_old8" }),
    ]));
    await bindName(stateRoot, "m8", { sessionId: "sess_old8", role: "worker", registeredAt: 1, issuedBy: "engine" });
    const idleTs = Date.now() - 3_600_000;
    await writeSession(stateRoot, {
      sessionId: "sess_old8",
      cwd: "D:\\old",
      startedAt: 1,
      lastSeen: idleTs,
      liveness: "idle",
      livenessTs: idleTs,
      lastEventTs: idleTs,
    });
    await addMember("m8");
    const old = await readSession(stateRoot, "sess_old8");
    expect(old?.liveness).toBe("idle");
    expect(old?.livenessTs).toBe(idleTs); // 未被改写（同态 no-op）
  });
});

async function seedOldForV0103(overrides: { lastEventTs?: number; livenessTs?: number } = {}): Promise<number> {
  await bindLead();
  await writeTeam(stateRoot, teamWith([member("ldr1", "ready"), member("v3", "failed", { sessionId: "old-v3" })]));
  await bindName(stateRoot, "v3", { sessionId: "old-v3", role: "worker", registeredAt: 1, issuedBy: "engine" });
  const ts = overrides.livenessTs ?? Date.now() - 3_600_000;
  await writeSession(stateRoot, { sessionId: "old-v3", cwd: workDir, startedAt: 1, lastSeen: ts,
    liveness: "running", livenessTs: ts, lastEventTs: overrides.lastEventTs ?? ts });
  return ts;
}
function flattenEvents(): Array<Record<string, unknown>> {
  const file = join(stateRoot, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((e) => e["event"] === "member-provision-flatten-skipped");
}

describe("v0.10.3 C：翻平新鲜度与 livenessTs 变化豁免", () => {
  it("无 pid + witness 新鲜 → 不翻平，审计 fresh-evidence/witness", async () => {
    await seedOldForV0103();
    await writeSessionWitness(stateRoot, "old-v3", "heartbeat", Date.now());
    await addMember("v3");
    expect((await readSession(stateRoot, "old-v3"))?.liveness).toBe("running");
    expect(flattenEvents()).toEqual([expect.objectContaining({ sessionId: "old-v3", scope: "old-sid", reason: "fresh-evidence", evidence: "witness" })]);
  });

  it("无 pid + lastEventTs 新鲜 → 不翻平，审计 fresh-evidence/lastEventTs", async () => {
    await seedOldForV0103({ lastEventTs: Date.now() });
    await addMember("v3");
    expect((await readSession(stateRoot, "old-v3"))?.liveness).toBe("running");
    expect(flattenEvents()).toEqual([expect.objectContaining({ reason: "fresh-evidence", evidence: "lastEventTs" })]);
  });

  it("60_000ms 算新鲜、60_001ms 起不新鲜", async () => {
    const fixedNow = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      await seedOldForV0103({ lastEventTs: fixedNow - 60_000 });
      await addMember("v3");
      expect((await readSession(stateRoot, "old-v3"))?.liveness).toBe("running");
      const team = (await readTeam(stateRoot, "default"))!;
      team.members.find((m) => m.key === "v3")!.state = "failed";
      await writeTeam(stateRoot, team);
      await bindName(stateRoot, "v3", { sessionId: "old-v3", role: "worker", registeredAt: 1, issuedBy: "engine" });
      await writeSession(stateRoot, { sessionId: "old-v3", cwd: workDir, startedAt: 1, lastSeen: 1,
        liveness: "running", livenessTs: fixedNow - 3_600_000, lastEventTs: fixedNow - 60_001 });
      await addMember("v3");
      expect((await readSession(stateRoot, "old-v3"))?.liveness, JSON.stringify(flattenEvents())).toBe("idle");
      clock.mockRestore();
    } finally {
      clock.mockRestore();
    }
  });

  it("Phase 1 后旧记录 livenessTs 改变 → 不翻平并审计 liveness-changed", async () => {
    await seedOldForV0103();
    const original = vi.mocked(provisionMember).getMockImplementation()!;
    vi.mocked(provisionMember).mockImplementationOnce(async (deps, spec) => {
      const old = (await readSession(stateRoot, "old-v3"))!;
      await writeSession(stateRoot, { ...old, livenessTs: Date.now() });
      return original(deps, spec);
    });
    await addMember("v3");
    expect((await readSession(stateRoot, "old-v3"))?.liveness).toBe("running");
    expect(flattenEvents()).toEqual([expect.objectContaining({ reason: "liveness-changed", capturedLivenessTs: expect.any(Number), currentLivenessTs: expect.any(Number) })]);
  });

  it("witness 与 lastEventTs 都新鲜 → evidence=both，审计恰一条", async () => {
    await seedOldForV0103({ lastEventTs: Date.now() });
    await writeSessionWitness(stateRoot, "old-v3", "idle", Date.now());
    await addMember("v3");
    expect(flattenEvents()).toEqual([expect.objectContaining({ reason: "fresh-evidence", evidence: "both" })]);
  });

  it("未来 lastEventTs 不算新鲜 → 照常翻平", async () => {
    await seedOldForV0103({ lastEventTs: Date.now() + 60_000 });
    await addMember("v3");
    expect((await readSession(stateRoot, "old-v3"))?.liveness).toBe("idle");
  });

  it("witness 读取 IO 失败 → 局部跳过翻平，供给继续并落 ready", async () => {
    await seedOldForV0103();
    mkdirSync(join(stateRoot, "registry", "witness", "old-v3.json"), { recursive: true });
    await addMember("v3");
    expect((await readSession(stateRoot, "old-v3"))?.liveness).toBe("running");
    expect((await readTeam(stateRoot, "default"))!.members.find((m) => m.key === "v3")!.state).toBe("ready");
    expect(flattenEvents()).toEqual([]);
  });
});
