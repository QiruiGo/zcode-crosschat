/**
 * W5 单测：core/policy.ts 核心函数（DESIGN-V0.2 §7.4-I4）。
 * guards.test.ts 覆盖工具面集成；此处直测：模式解析回退链、held 队列的
 * accept/discard（ids 子集与全集）、损坏行容错、路径约定。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_INBOUND_MODE,
  appendHeldMessage,
  acceptHeldMessages,
  discardHeldMessages,
  heldInboxFile,
  inboundModeFromEnv,
  policyFile,
  readHeldMessages,
  readInboundPolicy,
  writeInboundPolicy,
} from "./policy.js";
import { createMessage } from "./mailbox.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "xc-policy-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("inboundModeFromEnv（未设用默认；显式非法值隔离）", () => {
  it("三个合法值逐字生效；未设用 accept", () => {
    expect(inboundModeFromEnv("accept")).toBe("accept");
    expect(inboundModeFromEnv("hold")).toBe("hold");
    expect(inboundModeFromEnv("refuse")).toBe("refuse");
    expect(inboundModeFromEnv(undefined)).toBe(DEFAULT_INBOUND_MODE);
    expect(inboundModeFromEnv(null)).toBe(DEFAULT_INBOUND_MODE);
  });

  it.each(["", "   ", "unset", " UnSeT ", "${user_config.inbound_mode}"])("未设写法 %j 用 accept", (raw) => {
    expect(inboundModeFromEnv(raw)).toBe(DEFAULT_INBOUND_MODE);
  });

  it.each(["true", "HOLD", " hold "])("未知写法 %j 一律 hold，不静默 accept", (raw) => {
    expect(inboundModeFromEnv(raw)).toBe("hold");
  });
});

function policyAudits(): Array<Record<string, unknown>> {
  const file = join(dir, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event["event"] === "policy-invalid");
}

describe("readInboundPolicy：policy.json > env > default", () => {
  it("无文件 → env 生效；env 也无 → default accept", async () => {
    expect(await readInboundPolicy(dir, "default", {})).toEqual({ mode: "accept", source: "default" });
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "hold" })).toEqual({
      mode: "hold",
      source: "env",
    });
    expect(policyAudits()).toEqual([]);
  });

  it.each(["accept", "hold", "refuse"] as const)("合法 policy.json=%s 优先于非法 env，并写一条 shadowed 审计", async (mode) => {
    await writeInboundPolicy(dir, "default", mode);
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "true" })).toEqual({ mode, source: "policy" });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "env", reason: "not-an-enum-value", raw: "true", shadowedBy: "policy" }),
    ]);
  });

  it.each(["", "   ", "unset", " UnSeT ", "${user_config.inbound_mode}"])("未设 env %j → default accept 且不审计", async (raw) => {
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: raw })).toEqual({ mode: "accept", source: "default" });
    expect(policyAudits()).toEqual([]);
  });

  it.each(["true", "HOLD", " hold "])("未知 env %j → hold + 恰好一条审计", async (raw) => {
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: raw })).toEqual({
      mode: "hold", source: "env", reason: "not-an-enum-value", raw,
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "env", reason: "not-an-enum-value", raw }),
    ]);
  });

  it("env 原值的控制字符在回执与审计中折空格，200 字符上限不变", async () => {
    const raw = "bad\n\tvalue";
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: raw })).toEqual({
      mode: "hold", source: "env", reason: "not-an-enum-value", raw: "bad  value",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ source: "env", raw: "bad  value" }),
    ]);
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "x".repeat(250) }))
      .toMatchObject({ raw: "x".repeat(200) });
  });

  it("损坏策略原值的控制字符在审计中折空格", async () => {
    mkdirSync(join(dir, "teams", "default"), { recursive: true });
    writeFileSync(policyFile(dir, "default"), '{\r\n"mode":\t"bad"}', "utf8");
    expect(await readInboundPolicy(dir, "default", {})).toMatchObject({ mode: "hold", source: "policy" });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ source: "policy", raw: '{  "mode": "bad"}' }),
    ]);
  });

  it("policy.json 非法 JSON → hold + 恰好一条审计，不回落合法 env", async () => {
    await writeInboundPolicy(dir, "default", "accept");
    writeFileSync(policyFile(dir, "default"), "not json{", "utf8");
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "refuse" })).toEqual({
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "not json{",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "not-a-mode-record" }),
    ]);
  });

  it("policy.json 语义损坏 → hold + 恰好一条审计", async () => {
    await writeInboundPolicy(dir, "default", "accept");
    writeFileSync(policyFile(dir, "default"), JSON.stringify({ mode: "block-everything" }), "utf8");
    expect(await readInboundPolicy(dir, "default", {})).toEqual({
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: JSON.stringify({ mode: "block-everything" }),
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "not-a-mode-record" }),
    ]);
  });

  it("policy.json 不可读 → hold + 恰好一条审计", async () => {
    mkdirSync(policyFile(dir, "default"), { recursive: true });
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "accept" })).toEqual({
      mode: "hold", source: "policy", reason: "unreadable",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "unreadable" }),
    ]);
  });

  it("带 BOM 的合法 policy.json 正常生效且不审计", async () => {
    await writeInboundPolicy(dir, "default", "accept");
    writeFileSync(policyFile(dir, "default"), `\uFEFF${JSON.stringify({ mode: "refuse" })}`, "utf8");
    expect(await readInboundPolicy(dir, "default", {})).toEqual({ mode: "refuse", source: "policy" });
    expect(policyAudits()).toEqual([]);
  });

  it("带 BOM 的非法 policy.json → hold + 恰好一条审计", async () => {
    await writeInboundPolicy(dir, "default", "accept");
    writeFileSync(policyFile(dir, "default"), "\uFEFFnot json{", "utf8");
    expect(await readInboundPolicy(dir, "default", {})).toEqual({
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "\uFEFFnot json{",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "not-a-mode-record" }),
    ]);
  });

  it("不可读 + 非法 env → 两条审计（策略文件 unreadable，env 带 shadowedBy:policy）", async () => {
    mkdirSync(policyFile(dir, "default"), { recursive: true });
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "true" })).toEqual({
      mode: "hold", source: "policy", reason: "unreadable",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "unreadable" }),
      expect.objectContaining({
        teamId: "default", source: "env", reason: "not-an-enum-value", raw: "true", shadowedBy: "policy",
      }),
    ]);
  });

  it("损坏 + 非法 env → 两条审计（策略文件 not-a-mode-record，env 带 shadowedBy:policy）", async () => {
    mkdirSync(join(dir, "teams", "default"), { recursive: true });
    writeFileSync(policyFile(dir, "default"), "{not json", "utf8");
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "true" })).toEqual({
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "{not json",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "not-a-mode-record", raw: "{not json" }),
      expect.objectContaining({
        teamId: "default", source: "env", reason: "not-an-enum-value", raw: "true", shadowedBy: "policy",
      }),
    ]);
  });

  it("不可读 + 合法 env → 只出一条策略文件审计，不写环境值审计", async () => {
    mkdirSync(policyFile(dir, "default"), { recursive: true });
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "refuse" })).toEqual({
      mode: "hold", source: "policy", reason: "unreadable",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "unreadable" }),
    ]);
  });
});

describe("held 队列（.held.jsonl）", () => {
  it("append → read；accept 全集/子集转主邮箱；discard 余量；空队列删文件", async () => {
    const m1 = createMessage("a", "b", "one");
    const m2 = createMessage("a", "b", "two");
    const m3 = createMessage("a", "b", "three");
    await appendHeldMessage(dir, "default", "b", m1);
    await appendHeldMessage(dir, "default", "b", m2);
    await appendHeldMessage(dir, "default", "b", m3);
    expect((await readHeldMessages(dir, "default", "b")).map((m) => m.content)).toEqual(["one", "two", "three"]);

    // 子集 accept：只放行 m2 → 主邮箱 1 行，held 剩 [one, three]。
    const moved = await acceptHeldMessages(dir, "default", "b", [m2.id], 1234);
    expect(moved.map((m) => m.id)).toEqual([m2.id]);
    const main = readFileSync(join(dir, "teams", "default", "inbox", "b.jsonl"), "utf8");
    expect(main).toContain("two");
    expect((await readHeldMessages(dir, "default", "b")).map((m) => m.content)).toEqual(["one", "three"]);

    // 转正消息盖 deliveredAt=now、清 deliveryClaimedAt（v0.1.0 投递语义）。
    const mainLine = JSON.parse(main.trim()) as { deliveredAt?: number; deliveryClaimedAt?: number };
    expect(mainLine.deliveredAt).toBe(1234);
    expect(mainLine.deliveryClaimedAt).toBeUndefined();

    // discard 全集（ids 空 = 全部）→ held 文件删除。
    const dropped = await discardHeldMessages(dir, "default", "b", []);
    expect(dropped).toHaveLength(2);
    expect(existsSync(heldInboxFile(dir, "default", "b"))).toBe(false);
  });

  it("损坏行容错（跳过 + 审计）；ids 未命中 → 空操作", async () => {
    await appendHeldMessage(dir, "default", "b", createMessage("a", "b", "ok"));
    const file = heldInboxFile(dir, "default", "b");
    writeFileSync(file, `${readFileSync(file, "utf8")}{broken\n`, "utf8");
    const held = await readHeldMessages(dir, "default", "b");
    expect(held).toHaveLength(1);
    expect(readFileSync(join(dir, "logs", "engine.jsonl"), "utf8")).toContain('"malformed-line"');

    expect(await acceptHeldMessages(dir, "default", "b", ["no-such-id"])).toEqual([]);
    expect(await discardHeldMessages(dir, "default", "b", ["no-such-id"])).toEqual([]);
    expect(readFileSync(file, "utf8")).toContain("ok");
  });
});

describe("路径约定（本文件是 policy/held 布局的唯一定义点，§7.4-I4）", () => {
  it("policy.json 与 .held.jsonl 落位", () => {
    expect(policyFile(dir, "default")).toBe(join(dir, "teams", "default", "policy.json"));
    expect(heldInboxFile(dir, "default", "Bob_01")).toBe(
      join(dir, "teams", "default", "inbox", "bob-01.held.jsonl"),
    );
  });
});
