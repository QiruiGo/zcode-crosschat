/**
 * v0.10.8（-07）定向单测（L1）：**状态根锚的纯解析序与首写锚定**。
 *
 * 方案 A（84-v0108 实施计划 §2.7）：PeerBaseRecord 增可选字段 `stateRoot`——
 * SessionStart 首写锚定；解析序（锚存在且有效 → 用锚；否则 G-27 向上发现；再否则
 * 裸拼）。有效 = 锚目录存在且含 `registry`。锚失效回落时结果带 `anchorStale`
 * （调用方据此落 `state-root-anchor-stale` 审计，见 hooks/shared.ts）。
 *
 * 本文件覆盖：
 * 1. resolveStateRootAnchored 的完整解析序（锚优先 / 等值沿用发现口径 / 失效回落 /
 *    无锚与 0.10.7 逐字节一致 / 缺 sid 或 peerRoot 不查锚）；
 * 2. upsertPeerBaseRecord 对 stateRoot 的首写锚定（有效锚不覆盖、失效锚重钉、
 *    不带锚字段的写面不动锚）；
 * 3. refreshPeerBaseRecord（UserPromptSubmit 每回合刷新面）不丢锚。
 *
 * 隔离：全部落在 TEMP 临时目录；不触真实 peer 根（peerRoot 一律临时目录）。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  readPeerBaseRecord,
  refreshPeerBaseRecord,
  resolveStateRootAnchored,
  upsertPeerBaseRecord,
  writePeerBaseRecord,
} from "./peerdir.js";

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** 造既存协作根 <base>/.crosschat/{registry,teams,logs}（G-27 判定标记）。 */
function makeStateRoot(base: string): string {
  const root = join(base, ".crosschat");
  mkdirSync(join(root, "registry", "sessions"), { recursive: true });
  mkdirSync(join(root, "teams", "default"), { recursive: true });
  mkdirSync(join(root, "logs"), { recursive: true });
  return root;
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

describe("v0.10.8-07 L1：resolveStateRootAnchored 解析序", () => {
  let peerRoot: string;
  let home: string;
  let homeRoot: string;
  let foreign: string;
  const SID = "sess_v0108_l1";

  beforeEach(async () => {
    peerRoot = tempDir("xc-a8-l1-peers-");
    home = tempDir("xc-a8-l1-home-");
    homeRoot = makeStateRoot(home);
    foreign = tempDir("xc-a8-l1-foreign-");
    await writePeerBaseRecord(peerRoot, {
      sessionId: SID,
      cwd: home,
      source: null,
      startedAt: 1,
      lastSeen: 1,
      stateRoot: homeRoot,
    });
  });

  it("锚有效且与 cwd 派生根不同 → 用锚，via=anchored（cwd 移动场景）", () => {
    const res = resolveStateRootAnchored(foreign, SID, peerRoot);
    expect(res.root).toBe(homeRoot);
    expect(res.via).toBe("anchored");
    expect(res.anchorStale).toBe(false);
    expect(res.staleAnchor).toBeUndefined();
  });

  it("锚有效且等于 cwd 派生根 → 沿用发现的 via（零新增噪声纪律）", () => {
    const res = resolveStateRootAnchored(home, SID, peerRoot);
    expect(res.root).toBe(homeRoot);
    // 根就在脚下：发现口径是 bare（命中自身层），锚等值时不改成 anchored
    expect(res.via).toBe("bare");
    expect(res.anchorStale).toBe(false);
  });

  it("锚目录被删 → 回落 G-27 发现/裸拼，不失根；anchorStale 带失效锚值", () => {
    rmSync(homeRoot, { recursive: true, force: true });
    const res = resolveStateRootAnchored(foreign, SID, peerRoot);
    expect(res.root).toBe(join(foreign, ".crosschat"));
    expect(res.via).toBe("bare");
    expect(res.anchorStale).toBe(true);
    expect(res.staleAnchor).toBe(homeRoot);
  });

  it("锚目录存在但无 registry 标记 → 判失效回落（有效判据 = 含 registry）", () => {
    rmSync(join(homeRoot, "registry"), { recursive: true, force: true });
    // 还剩 teams/logs：按 -07 判据（须含 registry）仍是失效锚
    const res = resolveStateRootAnchored(foreign, SID, peerRoot);
    expect(res.anchorStale).toBe(true);
    expect(res.root).toBe(join(foreign, ".crosschat"));
  });

  it("基记录无 stateRoot（升级前会话）→ 纯发现，行为与 0.10.7 一致", async () => {
    const fresh = tempDir("xc-a8-l1-fresh-");
    const deep = join(fresh, "a", "b");
    mkdirSync(deep, { recursive: true });
    const mainRoot = makeStateRoot(fresh);
    await writePeerBaseRecord(peerRoot, {
      sessionId: "sess_v0108_noanchor",
      cwd: fresh,
      source: null,
      startedAt: 1,
      lastSeen: 1,
    });
    const res = resolveStateRootAnchored(deep, "sess_v0108_noanchor", peerRoot);
    expect(res.root).toBe(mainRoot);
    expect(res.via).toBe("ancestor");
    expect(res.anchorStale).toBe(false);
  });

  it("缺 sessionId / 缺 peerRoot → 不查锚，纯发现", () => {
    expect(resolveStateRootAnchored(foreign, undefined, peerRoot).root).toBe(join(foreign, ".crosschat"));
    expect(resolveStateRootAnchored(foreign, SID, undefined).root).toBe(join(foreign, ".crosschat"));
  });

  it("锚记录坏 JSON / 字段非字符串 → 当无锚处理（不抛、纯发现）", async () => {
    mkdirSync(join(peerRoot, "base"), { recursive: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(peerRoot, "base", "sess_v0108_bad.json"), "corrupt{{{", "utf8");
    writeFileSync(
      join(peerRoot, "base", "sess_v0108_wrongtype.json"),
      JSON.stringify({ stateRoot: 42 }),
      "utf8",
    );
    for (const sid of ["sess_v0108_bad", "sess_v0108_wrongtype"]) {
      const res = resolveStateRootAnchored(foreign, sid, peerRoot);
      expect(res.root).toBe(join(foreign, ".crosschat"));
      expect(res.anchorStale).toBe(false);
    }
  });
});

describe("v0.10.8-07 L1：upsertPeerBaseRecord 的锚首写锚定", () => {
  it("首写落锚；后续 upsert 不覆盖有效锚（即使带来不同的解析结果）", async () => {
    const peerRoot = tempDir("xc-a8-l1-peers-");
    const rootA = makeStateRoot(tempDir("xc-a8-l1-a-"));
    const rootB = makeStateRoot(tempDir("xc-a8-l1-b-"));
    const sid = "sess_v0108_firstwrite";
    await upsertPeerBaseRecord(peerRoot, sid, { cwd: "w", source: null, now: 1, stateRoot: rootA });
    expect((await readPeerBaseRecord(peerRoot, sid))?.stateRoot).toBe(rootA);
    await upsertPeerBaseRecord(peerRoot, sid, { cwd: "w", source: null, now: 2, stateRoot: rootB });
    expect((await readPeerBaseRecord(peerRoot, sid))?.stateRoot).toBe(rootA);
  });

  it("既有锚已失效 → upsert 以新解析结果重钉", async () => {
    const peerRoot = tempDir("xc-a8-l1-peers-");
    const dirA = tempDir("xc-a8-l1-a-");
    const rootA = makeStateRoot(dirA);
    const rootB = makeStateRoot(tempDir("xc-a8-l1-b-"));
    const sid = "sess_v0108_reanchor";
    await upsertPeerBaseRecord(peerRoot, sid, { cwd: "w", source: null, now: 1, stateRoot: rootA });
    rmSync(rootA, { recursive: true, force: true });
    await upsertPeerBaseRecord(peerRoot, sid, { cwd: "w", source: null, now: 2, stateRoot: rootB });
    expect((await readPeerBaseRecord(peerRoot, sid))?.stateRoot).toBe(rootB);
  });

  it("不带 stateRoot 的 upsert 不动锚字段（有效锚与失效锚都不动）", async () => {
    const peerRoot = tempDir("xc-a8-l1-peers-");
    const dirA = tempDir("xc-a8-l1-a-");
    const rootA = makeStateRoot(dirA);
    const sid = "sess_v0108_keep";
    await upsertPeerRecordSeed(peerRoot, sid, rootA);
    await upsertPeerBaseRecord(peerRoot, sid, { cwd: "w2", source: null, now: 2 });
    expect((await readPeerBaseRecord(peerRoot, sid))?.stateRoot).toBe(rootA);
    // 锚失效但本回合没给新值：原样保留（重钉只归 SessionStart 的解析结果）
    rmSync(rootA, { recursive: true, force: true });
    await upsertPeerBaseRecord(peerRoot, sid, { cwd: "w3", source: null, now: 3 });
    expect((await readPeerBaseRecord(peerRoot, sid))?.stateRoot).toBe(rootA);
  });

  it("refreshPeerBaseRecord（UserPromptSubmit 每回合刷新面）不丢锚", async () => {
    const peerRoot = tempDir("xc-a8-l1-peers-");
    const rootA = makeStateRoot(tempDir("xc-a8-l1-a-"));
    const sid = "sess_v0108_refresh";
    await upsertPeerRecordSeed(peerRoot, sid, rootA);
    await refreshPeerBaseRecord(peerRoot, sid, { permissionMode: "prompting", lastSeen: 9 });
    const record = await readPeerBaseRecord(peerRoot, sid);
    expect(record?.stateRoot).toBe(rootA);
    expect(record?.lastSeen).toBe(9);
  });

  it("refreshPeerBaseRecord 带 stateRoot（重钉面）：既有有效锚不覆盖；失效锚重钉", async () => {
    const peerRoot = tempDir("xc-a8-l1-peers-");
    const dirA = tempDir("xc-a8-l1-a-");
    const rootA = makeStateRoot(dirA);
    const rootB = makeStateRoot(tempDir("xc-a8-l1-b-"));
    const sid = "sess_v0108_refresh_reanchor";
    await upsertPeerRecordSeed(peerRoot, sid, rootA);
    // 有效锚：带新值也不覆盖（首写锚定）
    await refreshPeerBaseRecord(peerRoot, sid, { lastSeen: 2, stateRoot: rootB });
    expect((await readPeerBaseRecord(peerRoot, sid))?.stateRoot).toBe(rootA);
    // 锚失效：带新值 → 重钉
    rmSync(rootA, { recursive: true, force: true });
    await refreshPeerBaseRecord(peerRoot, sid, { lastSeen: 3, stateRoot: rootB });
    expect((await readPeerBaseRecord(peerRoot, sid))?.stateRoot).toBe(rootB);
  });
});

/** 直接写一条带锚的基记录（绕过 upsert 的首写语义做种子）。 */
async function upsertPeerRecordSeed(peerRoot: string, sid: string, stateRoot: string): Promise<void> {
  await writePeerBaseRecord(peerRoot, {
    sessionId: sid,
    cwd: "w",
    source: null,
    startedAt: 1,
    lastSeen: 1,
    stateRoot,
  });
}
