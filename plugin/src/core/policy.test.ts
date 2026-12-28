/**
 * W5 单测：core/policy.ts 核心函数（DESIGN-V0.2 §7.4-I4）。
 * guards.test.ts 覆盖工具面集成；此处直测：模式解析回退链、held 队列的
 * accept/discard（ids 子集与全集）、损坏行容错、路径约定。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_INBOUND_MODE,
  INBOUND_MODE_PLACEHOLDER,
  appendHeldMessage,
  acceptHeldMessages,
  discardHeldMessages,
  heldInboxFile,
  inboundHoldReceipt,
  inboundModeFromEnv,
  policyFile,
  readHeldMessages,
  readHeldMessagesQuiet,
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

describe("未展开模板豁免只认清单声明的占位符", () => {
  const manifest = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../.zcode-plugin/plugin.json", import.meta.url)), "utf8"),
  ) as { mcpServers: { crosschat: { env: Record<string, string> } } };

  it("占位符常量与插件清单里的声明逐字一致", () => {
    expect(INBOUND_MODE_PLACEHOLDER).toBe(manifest.mcpServers.crosschat.env["XC_INBOUND_MODE"]);
    expect(INBOUND_MODE_PLACEHOLDER).toBe("${user_config.inbound_mode}");
  });

  it.each([INBOUND_MODE_PLACEHOLDER, `  ${INBOUND_MODE_PLACEHOLDER}  `])(
    "声明的真实占位符 %j 视为未设置 → 默认 accept 且不审计",
    async (raw) => {
      expect(inboundModeFromEnv(raw)).toBe(DEFAULT_INBOUND_MODE);
      expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: raw })).toEqual({
        mode: "accept", source: "default",
      });
      expect(policyAudits()).toEqual([]);
    },
  );

  it.each([
    ["${user_config.}", "<redacted: 15 chars>"],
    ["${user_config.other_setting}", "<redacted: 28 chars>"],
    ["${user_config.inbound_mode", "<redacted: 26 chars>"],
  ])("非声明模板或畸形写法 %j 按非法值隔离（not-an-enum-value）", async (raw, shown) => {
    expect(inboundModeFromEnv(raw)).toBe("hold");
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: raw })).toEqual({
      mode: "hold", source: "env", reason: "not-an-enum-value", raw: shown,
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "env", reason: "not-an-enum-value", raw: shown }),
    ]);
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

  it.each([["true", "true"], ["HOLD", "HOLD"], [" hold ", "hold"]])(
    "未知 env %j → hold + 恰好一条审计（展示值 %j）",
    async (raw, shown) => {
      expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: raw })).toEqual({
        mode: "hold", source: "env", reason: "not-an-enum-value", raw: shown,
      });
      expect(policyAudits()).toEqual([
        expect.objectContaining({ teamId: "default", source: "env", reason: "not-an-enum-value", raw: shown }),
      ]);
    },
  );

  it("env 原值含控制字符或超长时按脱敏规则展示，原文不落审计", async () => {
    const raw = "bad\n\tvalue";
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: raw })).toEqual({
      mode: "hold", source: "env", reason: "not-an-enum-value", raw: "<redacted: 10 chars>",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ source: "env", raw: "<redacted: 10 chars>" }),
    ]);
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "x".repeat(250) }))
      .toMatchObject({ raw: "<redacted: 250 chars>" });
  });

  it("损坏策略原值含控制字符时按脱敏规则展示", async () => {
    mkdirSync(join(dir, "teams", "default"), { recursive: true });
    writeFileSync(policyFile(dir, "default"), '{\r\n"mode":\t"bad"}', "utf8");
    expect(await readInboundPolicy(dir, "default", {})).toMatchObject({ mode: "hold", source: "policy" });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ source: "policy", raw: "<redacted: 17 chars>" }),
    ]);
  });

  it("policy.json 非法 JSON → hold + 恰好一条审计，不回落合法 env", async () => {
    await writeInboundPolicy(dir, "default", "accept");
    writeFileSync(policyFile(dir, "default"), "not json{", "utf8");
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "refuse" })).toEqual({
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "<redacted: 9 chars>",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "not-a-mode-record" }),
    ]);
  });

  it("policy.json 语义损坏 → hold + 恰好一条审计", async () => {
    await writeInboundPolicy(dir, "default", "accept");
    writeFileSync(policyFile(dir, "default"), JSON.stringify({ mode: "block-everything" }), "utf8");
    expect(await readInboundPolicy(dir, "default", {})).toEqual({
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "<redacted: 27 chars>",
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
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "<redacted: 9 chars>",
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
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "<redacted: 9 chars>",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "not-a-mode-record", raw: "<redacted: 9 chars>" }),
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

  it("audit='never'：非法 env 与损坏策略文件都只解析、不写审计", async () => {
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "true" }, "never")).toEqual({
      mode: "hold", source: "env", reason: "not-an-enum-value", raw: "true",
    });
    expect(policyAudits()).toEqual([]);

    mkdirSync(join(dir, "teams", "default"), { recursive: true });
    writeFileSync(policyFile(dir, "default"), "{not json", "utf8");
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "true" }, "never")).toEqual({
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "<redacted: 9 chars>",
    });
    expect(policyAudits()).toEqual([]);
  });

  it("audit='non-accept'：合法策略 accept 不写审计，损坏策略 hold 照常写隔离审计", async () => {
    await writeInboundPolicy(dir, "default", "accept");
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "true" }, "non-accept")).toEqual({
      mode: "accept", source: "policy",
    });
    expect(policyAudits()).toEqual([]);

    writeFileSync(policyFile(dir, "default"), "{not json", "utf8");
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "true" }, "non-accept")).toEqual({
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "<redacted: 9 chars>",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "policy", reason: "not-a-mode-record", raw: "<redacted: 9 chars>" }),
      expect.objectContaining({
        teamId: "default", source: "env", reason: "not-an-enum-value", raw: "true", shadowedBy: "policy",
      }),
    ]);
  });

  it("audit='non-accept'：env 非法导致 hold 时照常写环境值审计", async () => {
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "true" }, "non-accept")).toEqual({
      mode: "hold", source: "env", reason: "not-an-enum-value", raw: "true",
    });
    expect(policyAudits()).toEqual([
      expect.objectContaining({ teamId: "default", source: "env", reason: "not-an-enum-value", raw: "true" }),
    ]);
  });
});

describe("policyRaw 展示规则（短安全值原样，其余只披露码点数）", () => {
  function engineLogText(): string {
    const file = join(dir, "logs", "engine.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  it("短的拼错枚举值原样展示（审计与回执同源）", async () => {
    const res = await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: "ture" });
    expect(res).toEqual({ mode: "hold", source: "env", reason: "not-an-enum-value", raw: "ture" });
    expect(policyAudits()).toEqual([expect.objectContaining({ raw: "ture" })]);
    expect(inboundHoldReceipt(res).details).toEqual({ policyReason: "not-an-enum-value", policyRaw: "ture" });
    expect(inboundHoldReceipt(res).hint).toContain('"ture"');
  });

  it("16 个安全字符原样展示，17 个转脱敏", async () => {
    const safe16 = "a".repeat(16);
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: safe16 }))
      .toMatchObject({ raw: safe16 });
    const safe17 = "a".repeat(17);
    expect(await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: safe17 }))
      .toMatchObject({ raw: "<redacted: 17 chars>" });
  });

  it("含空格长串、Bearer 合成值、非 ASCII 值都写成 <redacted: N chars>，原文不进审计与回执", async () => {
    const secret = `Bearer ${"k7Qx".repeat(8)}`;
    const cases: Array<[string, string]> = [
      ["not a valid mode value", "<redacted: 22 chars>"],
      [secret, "<redacted: 39 chars>"],
      ["非法值", "<redacted: 3 chars>"],
      ["坏😀", "<redacted: 2 chars>"],
    ];
    for (const [raw, shown] of cases) {
      const res = await readInboundPolicy(dir, "default", { XC_INBOUND_MODE: raw });
      expect(res).toEqual({ mode: "hold", source: "env", reason: "not-an-enum-value", raw: shown });
      const receipt = inboundHoldReceipt(res);
      expect(receipt.details).toEqual({ policyReason: "not-an-enum-value", policyRaw: shown });
      expect(receipt.hint).toContain(JSON.stringify(shown));
      expect(JSON.stringify(receipt)).not.toContain(raw);
    }
    const log = engineLogText();
    expect(log).not.toContain(secret);
    expect(log).not.toContain("not a valid mode value");
    expect(log).not.toContain("非法值");
  });

  it("损坏策略文件的原值走同一规则：短安全值原样，含凭据内容只披露码点数", async () => {
    mkdirSync(join(dir, "teams", "default"), { recursive: true });
    writeFileSync(policyFile(dir, "default"), "notjson", "utf8");
    expect(await readInboundPolicy(dir, "default", {})).toEqual({
      mode: "hold", source: "policy", reason: "not-a-mode-record", raw: "notjson",
    });

    const secret = `{"mode":"accept","token":"` + "sk-" + "live-SECRET-0123456789" + `"`;
    writeFileSync(policyFile(dir, "default"), secret, "utf8");
    const res = await readInboundPolicy(dir, "default", {});
    const shown = `<redacted: ${Array.from(secret.trim()).length} chars>`;
    expect(res).toEqual({ mode: "hold", source: "policy", reason: "not-a-mode-record", raw: shown });
    expect(inboundHoldReceipt(res).details).toEqual({ policyReason: "not-a-mode-record", policyRaw: shown });
    expect(engineLogText()).not.toContain("sk-" + "live-SECRET-0123456789");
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

  it("静默读取隔离区时把坏行返回给调用方，不写审计", async () => {
    await appendHeldMessage(dir, "default", "b", createMessage("a", "b", "ok"));
    const file = heldInboxFile(dir, "default", "b");
    writeFileSync(file, `${readFileSync(file, "utf8")}{broken\n`, "utf8");
    const quiet = await readHeldMessagesQuiet(dir, "default", "b");
    expect(quiet.messages).toHaveLength(1);
    expect(quiet.malformed).toEqual([expect.objectContaining({ lineNo: 2 })]);
    expect(existsSync(join(dir, "logs", "engine.jsonl"))).toBe(false);
  });

  it("静默读取隔离区时把可解析但缺身份或时间字段的行计为坏行", async () => {
    await appendHeldMessage(dir, "default", "b", createMessage("a", "b", "ok"));
    const file = heldInboxFile(dir, "default", "b");
    const malformed = [
      { id: "missing-ts", from: "a", to: "b", content: "probe" },
      { id: "invalid-ts", from: "a", to: "b", content: "probe", ts: "not-a-number" },
      { id: "out-of-range-ts", from: "a", to: "b", content: "probe", ts: 1e300 },
      { id: "missing-from", to: "b", content: "probe", ts: 1 },
      { id: "missing-to", from: "a", content: "probe", ts: 1 },
    ];
    writeFileSync(file, `${readFileSync(file, "utf8")}${malformed.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
    const quiet = await readHeldMessagesQuiet(dir, "default", "b");
    expect(quiet.messages).toHaveLength(1);
    expect(quiet.malformed.map((line) => line.lineNo)).toEqual([2, 3, 4, 5, 6]);
    expect(existsSync(join(dir, "logs", "engine.jsonl"))).toBe(false);
  });

  it.each(["accept", "discard"] as const)("%s 只移除目标行，原样保留越界时间行与坏行", async (action) => {
    const h1 = createMessage("a", "b", "selected");
    const h2 = { ...createMessage("a", "b", "retained despite invalid timestamp"), ts: 8640000000000001 };
    const h3 = createMessage("a", "b", "also retained");
    const file = heldInboxFile(dir, "default", "b");
    mkdirSync(join(dir, "teams", "default", "inbox"), { recursive: true });
    const h2Line = JSON.stringify(h2);
    writeFileSync(file, [JSON.stringify(h1), h2Line, JSON.stringify(h3), "{broken"].join("\n") + "\n", "utf8");

    const result = action === "accept"
      ? await acceptHeldMessages(dir, "default", "b", [h1.id], 1234)
      : await discardHeldMessages(dir, "default", "b", [h1.id]);
    expect(result.map((m) => m.id)).toEqual([h1.id]);
    const lines = readFileSync(file, "utf8").split("\n");
    expect(lines).toContain(h2Line);
    expect(lines).toContain(JSON.stringify(h3));
    expect(lines).toContain("{broken");
    const quiet = await readHeldMessagesQuiet(dir, "default", "b");
    expect(quiet.messages.map((m) => m.id)).toEqual([h3.id]);
    expect(quiet.malformed.map((line) => line.lineNo)).toEqual([1, 3]);
    if (action === "accept") {
      expect(readFileSync(join(dir, "teams", "default", "inbox", "b.jsonl"), "utf8")).toContain(h1.id);
    } else {
      expect(existsSync(join(dir, "teams", "default", "inbox", "b.jsonl"))).toBe(false);
    }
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
