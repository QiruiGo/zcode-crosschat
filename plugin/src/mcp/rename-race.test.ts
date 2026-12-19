/**
 * v0.10.10-04 正式回归（改名竞态）：xc_identify 改名路径的预检全部在组合锁外
 * （mcp/tools-identify.ts 改名分支：花名册占用检查 → peer 占用预检 → 改名守卫
 * teamMemberCleanForRename 都在 withRegistryThenTeamLocks 之前），锁内只复验
 * names.json，不复验花名册是否已有新键、也不复验指定受领。预检与取锁之间的
 * 竞态窗口里盘面再变化（另一会话把新花名注册进册 / 有人向旧花名派了一张指定
 * 受领单），改名继续执行即写出坏状态：
 * - A1：花名册两行同键 → readTeam 拒读，备份被同一份坏内容镜像，全队 team 轴
 *   工具报错；
 * - A2：指定受领的 pending 单 to 仍指旧名，旧名已不在册，任务搁浅（他人认领
 *   得 not_assignee）。
 *
 * 断言锁定 team_rename_blocked、两轴都拒与零写入，新契约
 * 在旧实现上失败。A0 对照（不注入）在任何结果下都应通过，用来证明夹具打到了
 * 改名路径。
 *
 * 注入点：mock core/mailbox.js 的 readMailbox——改名取锁前只有改名守卫的一次
 * 读邮箱。武装后第一次 readMailbox：先按原实现读出原值，落盘交错动作（用注册
 * 与派单同款落盘原语，等价「另一会话已完成注册 / 已完成派单」的盘上状态），
 * 再把原值交回。时序正好落在预检之后、取锁之前。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectToolClient, callTool, toolPayload } from "../test-setup/mcp-client.js";
import { identityStore } from "./identity.js";
import { bindName, readNames, writeSession } from "../core/registry.js";
import { appendMailbox, createMessage } from "../core/mailbox.js";
import { appendTaskHistory, makeTask, readTeam, writeTeam } from "../core/teamstate.js";
import { namesFile, teamBackupFile, teamFile } from "../core/paths.js";
import type { MemberRole, TeamMember, TeamState } from "../core/types.js";
import type { ToolDeps } from "./core.js";

// ---------------------------------------------------------------------------
// 注入 harness（vi.mock 工厂被提升，状态容器须经 vi.hoisted 与工厂共享）
// ---------------------------------------------------------------------------

const harness = vi.hoisted(() => ({
  /** 武装：下一次 readMailbox（即改名守卫的那一次）交回原值前先落盘交错动作。 */
  armed: false,
  /** 交错动作已执行（每次武装只打一次）。 */
  fired: false,
  /** 交错动作的归属（夹具自证：必须是改名守卫读旧花名箱的那一次）。 */
  firedFor: null as null | { teamId: string; agentKey: string },
  /** 交错动作本体（每条用例注入自己的写盘原语序列）。 */
  interleave: null as null | (() => Promise<void>),
  /** 交错动作刚完成时的状态基线（改名若被正确拒绝，调用自身应零写入）。 */
  teamJsonAfterInterleave: "",
  namesJsonAfterInterleave: "",
  /** A2：交错动作建出的 pending 单 id（记录性认领用）。 */
  strandedTaskId: "",
}));

vi.mock("../core/mailbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/mailbox.js")>();
  return {
    ...actual,
    readMailbox: vi.fn(
      async (
        stateRoot: string,
        teamId: string,
        agentKey: string,
        onMalformed?: (info: { lineNo: number; error: string }) => void,
      ) => {
        const messages = await actual.readMailbox(stateRoot, teamId, agentKey, onMalformed);
        if (harness.armed && !harness.fired) {
          harness.fired = true;
          harness.firedFor = { teamId, agentKey };
          await harness.interleave?.();
        }
        return messages;
      },
    ),
  };
});

// ---------------------------------------------------------------------------
// 夹具（钉根纪律）：临时状态根 + 临时 peer 根 + 假 HOME；真实 MCP 入口
// （真实 McpServer + Client + InMemoryTransport），每条连接独立
// transportSessionId；身份经 identityStore 按连接注入（生产注册已完成的
// 等价形态），改名全程走真实 xc_identify 工具路径。
// ---------------------------------------------------------------------------

const TEAM = "default";
const ALICE_SID = "raceA-sid-alice";
const BOB_SID = "raceA-sid-bob";
const CAROL_SID = "raceA-sid-carol";
const DAVE_SID = "raceA-sid-dave";
const ALICE_CONN = "raceA-conn-alice";
const BOB_CONN = "raceA-conn-bob";

let root: string;
let stateRoot: string;
let peerRoot: string;
let fakeHome: string;
let deps: ToolDeps;
let aliceConn: Awaited<ReturnType<typeof connectToolClient>>;
let bobConn: Awaited<ReturnType<typeof connectToolClient>>;

function memberRow(key: string, sid: string, now: number): TeamMember {
  return { key, sessionId: sid, role: "worker", joinedAt: now, lastSeen: now, state: "ready" };
}

beforeEach(async () => {
  harness.armed = false;
  harness.fired = false;
  harness.firedFor = null;
  harness.interleave = null;
  harness.teamJsonAfterInterleave = "";
  harness.namesJsonAfterInterleave = "";
  harness.strandedTaskId = "";

  root = mkdtempSync(join(tmpdir(), "xc-raceA-"));
  stateRoot = join(root, ".crosschat");
  peerRoot = mkdtempSync(join(tmpdir(), "xc-raceA-peers-"));
  fakeHome = mkdtempSync(join(tmpdir(), "xc-raceA-home-"));
  deps = {
    stateRoot,
    workspace: root,
    env: {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      APPDATA: join(fakeHome, "AppData", "Roaming"),
      LOCALAPPDATA: join(fakeHome, "AppData", "Local"),
      HOMEDRIVE: fakeHome.slice(0, 2),
      HOMEPATH: fakeHome.slice(2),
      XC_MESSAGING_DIR: peerRoot,
      XC_WAKE_ENABLED: "false",
      XC_MEM_WAKE_GATE: "off",
    },
  };

  const now = Date.now();
  const team: TeamState = {
    teamId: TEAM,
    name: TEAM,
    founderKey: "bob",
    leadKey: "bob",
    phase: "open",
    members: [
      memberRow("alice", ALICE_SID, now),
      memberRow("bob", BOB_SID, now),
      memberRow("carol", CAROL_SID, now),
    ],
    tasks: [],
    seq: 0,
    createdAt: now,
  };
  await writeTeam(stateRoot, team);
  for (const [key, sid] of [["alice", ALICE_SID], ["bob", BOB_SID], ["carol", CAROL_SID]] as const) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
    await bindName(stateRoot, key, { sessionId: sid, role: "worker" as MemberRole, registeredAt: now });
  }
  aliceConn = await connectToolClient(deps, { transportSessionId: ALICE_CONN });
  bobConn = await connectToolClient(deps, { transportSessionId: BOB_CONN });
  identityStore.bind(ALICE_CONN, {
    sessionKey: `xc:${TEAM}:alice`,
    teamId: TEAM,
    name: "alice",
    agentKey: "alice",
    sessionId: ALICE_SID,
    role: "worker",
    boundAt: now,
  });
  identityStore.bind(BOB_CONN, {
    sessionKey: `xc:${TEAM}:bob`,
    teamId: TEAM,
    name: "bob",
    agentKey: "bob",
    sessionId: BOB_SID,
    role: "worker",
    boundAt: now,
  });
});

afterEach(async () => {
  await aliceConn.close();
  await bobConn.close();
  identityStore.unbind(ALICE_CONN);
  identityStore.unbind(BOB_CONN);
  rmSync(root, { recursive: true, force: true });
  rmSync(peerRoot, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
});

describe("v0.10.10-04：改名预检与组合锁之间的竞态窗口", () => {
  it("A0 对照（不注入）：改名成功，名字表与花名册一致，readTeam 正常", async () => {
    const rename = await callTool(aliceConn.client, "xc_identify", { name: "dave", sessionId: ALICE_SID });
    expect(rename.isError, JSON.stringify(toolPayload(rename))).toBeFalsy();
    const team = await readTeam(stateRoot, TEAM);
    expect(team?.members.map((m) => m.key).sort()).toEqual(["bob", "carol", "dave"]);
    const names = await readNames(stateRoot);
    expect(names["dave"]?.sessionId).toBe(ALICE_SID);
    expect(names["alice"]).toBeUndefined();
    const backup = JSON.parse(readFileSync(teamBackupFile(stateRoot, TEAM), "utf8")) as TeamState;
    expect(backup.members.map((m) => m.key).sort()).toEqual(["bob", "carol", "dave"]);
  });

  it("A1 预检后新花名被占用：team_rename_blocked、两轴都拒且零写入", async () => {
    harness.interleave = async () => {
      // 交错动作 = 另一个会话已完成一次 xc_identify({name:"dave"}) 的等价落盘：
      // 会话锚定 + 名字表绑定 + 花名册成员行（注册临界区同款原语）。
      const now = Date.now();
      await writeSession(stateRoot, { sessionId: DAVE_SID, cwd: root, startedAt: now, lastSeen: now });
      await bindName(stateRoot, "dave", { sessionId: DAVE_SID, role: "worker" as MemberRole, registeredAt: now });
      const team = await readTeam(stateRoot, TEAM);
      team!.members.push(memberRow("dave", DAVE_SID, now));
      await writeTeam(stateRoot, team!);
      // 注入刚完成的盘面 = 改名调用自身「调用前」基线（拒绝分支的零写入对比基准）。
      harness.teamJsonAfterInterleave = readFileSync(teamFile(stateRoot, TEAM), "utf8");
      harness.namesJsonAfterInterleave = readFileSync(namesFile(stateRoot), "utf8");
    };
    harness.armed = true;
    const rename = await callTool(aliceConn.client, "xc_identify", { name: "dave", sessionId: ALICE_SID });
    harness.armed = false;

    // 夹具自证：武装后第一次读邮箱必须是改名守卫读旧花名箱的那一次。
    expect(harness.fired, "注入未触发：武装后没有任何读邮箱调用").toBe(true);
    expect(harness.firedFor, "武装后第一次读邮箱不是改名守卫的那一次").toEqual({ teamId: TEAM, agentKey: "alice" });

    const teamAfterRename = readFileSync(teamFile(stateRoot, TEAM), "utf8");
    const namesAfterRename = readFileSync(namesFile(stateRoot), "utf8");
    // 记录性证据（不参与断言）：A1 调用之后，全队 team 轴工具的实况。
    const overview = await callTool(bobConn.client, "xc_overview", { view: "team" });
    console.log(`[A1-evidence] xc_overview view=team isError=${overview.isError} ${JSON.stringify(toolPayload(overview)).slice(0, 300)}`);
    const dispatch = await callTool(bobConn.client, "xc_dispatch", { to: "carol", title: "窗口后派单", prompt: "探测派单是否可用" });
    console.log(`[A1-evidence] xc_dispatch isError=${dispatch.isError} ${JSON.stringify(toolPayload(dispatch)).slice(0, 300)}`);

    const payload = toolPayload(rename);
    expect(rename.isError, JSON.stringify(payload)).toBe(true);
    expect(payload["error"], JSON.stringify(payload)).toBe("team_rename_blocked");
    expect(payload["renamed"]).toEqual({ peer: false, team: false });
    expect(teamAfterRename, "被拒后花名册应与注入刚完成时逐字节相同").toBe(harness.teamJsonAfterInterleave);
    expect(namesAfterRename, "被拒后名字表应与注入刚完成时逐字节相同").toBe(harness.namesJsonAfterInterleave);
  });

  it("A2 预检后旧花名收到指定派单：改名不得留下搁浅的指定受领单", async () => {
    const title = "窗口内落盘的指定派单";
    const prompt = "竞态窗口里派给旧花名的单";
    harness.interleave = async () => {
      // 交错动作 = bob 已完成一次 xc_dispatch(to:"alice") 的等价落盘：
      // 建 pending 指定受领单 + 往旧花名邮箱追加派单信封（派单临界区同款原语）。
      const now = Date.now();
      const team = await readTeam(stateRoot, TEAM);
      const task = makeTask(team!, { title, prompt, to: "alice", createdBy: "bob" }, now);
      appendTaskHistory(task, "created", "bob", undefined, now);
      await appendMailbox(stateRoot, TEAM, "alice", createMessage(
        "bob",
        "alice",
        JSON.stringify({ type: "task-assignment", teamId: TEAM, title, prompt, acceptance: "" }),
        { taskId: task.id, deliveryClaimedAt: now },
      ));
      await writeTeam(stateRoot, team!);
      harness.teamJsonAfterInterleave = readFileSync(teamFile(stateRoot, TEAM), "utf8");
      harness.namesJsonAfterInterleave = readFileSync(namesFile(stateRoot), "utf8");
      harness.strandedTaskId = task.id;
    };
    harness.armed = true;
    const rename = await callTool(aliceConn.client, "xc_identify", { name: "dave", sessionId: ALICE_SID });
    harness.armed = false;

    expect(harness.fired, "注入未触发：武装后没有任何读邮箱调用").toBe(true);
    expect(harness.firedFor, "武装后第一次读邮箱不是改名守卫的那一次").toEqual({ teamId: TEAM, agentKey: "alice" });

    const payload = toolPayload(rename);
    expect(rename.isError, JSON.stringify(payload)).toBe(true);
    expect(payload["error"], JSON.stringify(payload)).toBe("team_rename_blocked");
    expect(payload["renamed"]).toEqual({ peer: false, team: false });
    expect(readFileSync(teamFile(stateRoot, TEAM), "utf8")).toBe(harness.teamJsonAfterInterleave);
    expect(readFileSync(namesFile(stateRoot), "utf8")).toBe(harness.namesJsonAfterInterleave);
  });
});
