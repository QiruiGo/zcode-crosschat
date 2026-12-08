/**
 * v0.10.7（N3）定向测试：失败证据命中后先核对回合完成度，再决定 wake-failed。
 *
 * 现场形态：限流重试类报错出现在回合中途，回合随后真的跑完并以完整收尾 JSON 结束
 * ——旧实现命中失败证据立即结算 wake-failed（失败率虚增、误告警、「苦斗后成功」
 * 不可分辨）。修复后：命中失败证据 → 挂起等待（完成判据 / 唤醒子退出 / 持满上限），
 * 收尾到场记 wake-completed-with-retries（不发 urgent、不释放租约/nonce）。
 *
 * 磁盘类测试用系统 TEMP 临时 stateRoot + 真实读写（与 wake.test.ts 同纪律）；
 * 拍数断言经 watchTickProbe 注入（防空转：轮询确实跑过才允许断言终态）。
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appendMailbox, createMessage, readMailbox } from "../core/mailbox";
import { newTeamState, writeTeam } from "../core/teamstate";
import type { TeamMessage } from "../core/types";
import type { SpawnResumeOptions, SpawnResumeResult } from "./resume-cli";
import * as wakeModule from "./wake";
import { attemptWake, type WakeRequest } from "./wake";

/**
 * 被测新面（v0.10.7 N3）：回合完成判据纯函数。红阶段以命名空间读取——修复前
 * 缺席时逐用例失败（“不是函数”），不做 import 期整文件炸掉的假红。
 */
const findWakeTurnCompletion: (logText: string) => number | undefined = wakeModule.findWakeTurnCompletion;
const findWakeCompletionAfterFailure: (logText: string) => number | undefined = wakeModule.findWakeCompletionAfterFailure;

const dirs: string[] = [];
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "xc-wake-n3-"));
  dirs.push(root);
});
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

function readEngineEvents(): Array<Record<string, unknown>> {
  const file = join(root, "logs", "engine.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function waitUntil(check: () => boolean, timeoutMs = 3000, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = (): void => {
      if (check()) resolve(true);
      else if (Date.now() > deadline) resolve(false);
      else setTimeout(tick, stepMs);
    };
    tick();
  });
}

type CapturedSpawn = SpawnResumeOptions;

function fakeSpawn(pid: number | undefined, captured: CapturedSpawn[]): (opts: SpawnResumeOptions) => SpawnResumeResult {
  return (opts) => {
    captured.push(opts);
    return { pid, logFile: opts.logFile };
  };
}

function baseReq(overrides: Partial<WakeRequest> = {}): WakeRequest {
  return {
    stateRoot: root,
    teamId: "default",
    toAgentKey: "b",
    toSessionId: "sess_b",
    workspace: root,
    reason: "dispatch",
    receiptIds: ["m1"],
    ticket: "计算 17*23，把结果只写数字到 result-a2b.txt",
    env: { XC_WAKE_ENABLED: "true", XC_MEM_WAKE_GATE: "off" },
    cfg: { zcodeExe: "Z.exe", zcodeCjs: "z.cjs" },
    ...overrides,
  };
}

/** 团队：lead a + 成员 b（ready）——urgent 告知的收件面在场。 */
async function seedTeamWithLeadAndMember(): Promise<void> {
  const team = newTeamState({ teamId: "default", founderKey: "a", now: 1 });
  team.members.push({
    key: "a", sessionId: "sess_a", role: "worker", joinedAt: 1, lastSeen: 1,
  } as (typeof team.members)[number]);
  team.members.push({
    key: "b", sessionId: "sess_b", role: "worker", joinedAt: 1, lastSeen: 1,
  } as (typeof team.members)[number]);
  mkdirSync(join(root, "teams", "default", "inbox"), { recursive: true });
  await writeTeam(root, team);
}

/** 在当前临时 root 的 b 邮箱落一条派单消息。 */
async function seedMailbox(): Promise<TeamMessage> {
  mkdirSync(join(root, "teams", "default", "inbox"), { recursive: true });
  const message = createMessage("a", "b", "计算 17*23，把结果只写数字到 result-a2b.txt", {
    deliveryClaimedAt: Date.now(),
  });
  await appendMailbox(root, "default", "b", message);
  return message;
}

// ─────────────────────── findWakeTurnCompletion（纯函数） ───────────────────────

describe("findWakeTurnCompletion（N3：回合完成判据，只认真源收尾形态）", () => {
  it("命中：projection{status:idle}（完整收尾 JSON）", () => {
    const text = 'Error: transient\n{"sessionId":"s","response":"done","usage":{"total_tokens":9},"projection":{"status":"idle"}}\n';
    expect(findWakeTurnCompletion(text)).toBeDefined();
    expect(findWakeTurnCompletion(text)).toBe(2); // 非空行计数（证据行摘要）
  });
  it("命中：response + usage（无 projection 的完整结果对象）", () => {
    expect(findWakeTurnCompletion('{"sessionId":"s","response":"ok","usage":{"total_tokens":1}}\n')).toBeDefined();
  });
  it("从尾部向前找：收尾行之后还有非完成 JSON 行也命中", () => {
    const text = '{"sessionId":"s","response":"ok","usage":{"total_tokens":1}}\n{"subsystem":"logger","level":"info"}\n';
    expect(findWakeTurnCompletion(text)).toBeDefined();
  });
  it("只接受最后失败证据之后的完成行：完成后的新失败不能借旧收尾报成功", () => {
    const completion = '{"sessionId":"s","response":"done","usage":{}}\n';
    expect(findWakeCompletionAfterFailure(`Error: first\n${completion}`)).toBe(2);
    expect(findWakeCompletionAfterFailure(`${completion}Error: later failure\n`)).toBeUndefined();
    expect(findWakeCompletionAfterFailure(`${completion}{"isError":true,"message":"later"}\n`)).toBeUndefined();
    expect(findWakeCompletionAfterFailure(`${completion}Error: later\n${completion}`)).toBe(3);
  });
  it("失败行带前导空白时仍覆盖更早完成行，不得误报 completed-with-retries", () => {
    const completion = '{"sessionId":"s","response":"done","usage":{}}\n';
    expect(findWakeCompletionAfterFailure(`Error: first\n${completion}   Error: later failure\n`)).toBeUndefined();
    expect(findWakeCompletionAfterFailure(`   Error: first\n${completion}`)).toBe(2);
  });

  it("不虚报：非 idle projection / 半行 JSON / 错误形状 / 空文本", () => {
    expect(findWakeTurnCompletion('{"sessionId":"s","response":"ok","usage":{},"projection":{"status":"running"}}\n')).toBeUndefined();
    expect(findWakeTurnCompletion('{"sessionId":"s","response":"ok","usage":{"total_tok')).toBeUndefined();
    expect(findWakeTurnCompletion('{"isError":true,"message":"boom"}\n')).toBeUndefined();
    expect(findWakeTurnCompletion("Error: boom\n")).toBeUndefined();
    expect(findWakeTurnCompletion("")).toBeUndefined();
  });
});

// ─────────────────────── 失败侦听的完成度核对（集成） ───────────────────────

describe("attemptWake 失败侦听（N3：落 failed 前核对回合完成度）", () => {
  it("【红转绿】中段报错后回合完整收尾 → 无 wake-failed，记 wake-completed-with-retries，urgent 不发", async () => {
    await seedTeamWithLeadAndMember();
    const message = await seedMailbox();
    let ticks = 0;
    const res = await attemptWake(baseReq({
      receiptIds: [message.id],
      now: 2_000_000,
      watchWindowMs: 1500,
      watchPollMs: 20,
      watchTickProbe: () => { ticks += 1; },
      spawn: (opts) => {
        // 回合中途的瞬态报错（刻意避开 provider 限流关键词——那条链另有 wake-degraded 告警）。
        setTimeout(() => {
          mkdirSync(dirname(opts.logFile), { recursive: true });
          appendFileSync(opts.logFile, "Error: ECONNRESET transient network failure, retrying\n");
        }, 40);
        // 数拍后回合以完整收尾 JSON 结束（重试后苦斗成功）。
        setTimeout(() => {
          appendFileSync(
            opts.logFile,
            '{"sessionId":"sess_b","response":"done after retry","usage":{"total_tokens":9},"projection":{"status":"idle"}}\n',
          );
        }, 140);
        // 唤醒子存活（本进程 pid）：pending 期间每拍探测不到退出。
        return { pid: process.pid, logFile: opts.logFile };
      },
    }));
    expect(res.delivered).toBe("wake");

    const sawCompleted = await waitUntil(() =>
      readEngineEvents().some((e) => e["event"] === "wake-completed-with-retries"));
    expect(sawCompleted).toBe(true);

    // 防空转：轮询确实跑过多拍（报错 40ms、收尾 140ms、20ms 一拍）。
    expect(ticks).toBeGreaterThanOrEqual(4);

    const events = readEngineEvents();
    expect(events.some((e) => e["event"] === "wake-failed")).toBe(false);
    const completed = events.find((e) => e["event"] === "wake-completed-with-retries");
    expect(completed!["where"]).toBe("wake-child");
    expect(Number(completed!["evidenceLines"])).toBeGreaterThanOrEqual(2);

    // urgent 不发：lead a 的邮箱没有任何 engine 紧急告知。
    const leadMail = await readMailbox(root, "default", "a");
    expect(leadMail.filter((m) => m.from === "engine")).toEqual([]);

    // 租约与 nonce 不释放（completed 不是失败）：投递章仍在、票据仍占位（阻断重复唤醒）。
    const after = (await readMailbox(root, "default", "b")).find((m) => m.id === message.id);
    expect(after?.deliveredAt).toBeDefined();
    expect(readdirSync(join(root, "registry", "wake"))).toHaveLength(1);
  });

  it("【红转绿】中段报错后唤醒子即退、无收尾 → wake-failed 照旧（判失败发生在子退之后；租约释放 + nonce 消费断言不变）", async () => {
    await seedTeamWithLeadAndMember();
    const message = await seedMailbox();
    let ticks = 0;
    let childAlive = true;
    let exitedAt = 0;
    await attemptWake(baseReq({
      receiptIds: [message.id],
      now: 3_000_000,
      watchWindowMs: 1500,
      watchPollMs: 20,
      watchTickProbe: () => { ticks += 1; },
      pidAliveProbe: (pid) => (pid === 4242 ? childAlive : true),
      spawn: (opts) => {
        setTimeout(() => {
          mkdirSync(dirname(opts.logFile), { recursive: true });
          appendFileSync(opts.logFile, "Error: ECONNRESET transient network failure, retrying\n");
        }, 40);
        // 报错之后唤醒子退出（无收尾）：判失败必须等这一刻，而不是见到报错即判。
        setTimeout(() => {
          childAlive = false;
          exitedAt = Date.now();
        }, 120);
        return { pid: 4242, logFile: opts.logFile };
      },
    }));

    const sawFailure = await waitUntil(() => readEngineEvents().some((e) => e["event"] === "wake-failed"));
    expect(sawFailure).toBe(true);

    // 防空转：轮询确实跑过多拍（报错 40ms、子退 120ms、20ms 一拍）。
    expect(ticks).toBeGreaterThanOrEqual(4);

    const failed = readEngineEvents().find((e) => e["event"] === "wake-failed");
    expect(failed!["where"]).toBe("wake-child");
    // 关键口径：失败结算晚于唤醒子退出（先等收尾、等不到才判死）。
    expect(Number(failed!["ts"])).toBeGreaterThanOrEqual(exitedAt);
    expect(readEngineEvents().some((e) => e["event"] === "wake-completed-with-retries")).toBe(false);

    // 投递租约已释放：pull 立即可见（deliveryClaimedAt 移除，消息未丢）。
    const after = (await readMailbox(root, "default", "b")).find((m) => m.id === message.id);
    expect(after).toBeDefined();
    expect(after?.deliveryClaimedAt).toBeUndefined();

    // nonce 已消费：15min 在途标记不再挡重试 → 立即重试成功。
    const retry: CapturedSpawn[] = [];
    const res2 = await attemptWake(baseReq({ receiptIds: [message.id], spawn: fakeSpawn(9, retry) }));
    expect(res2.delivered).toBe("wake");
    expect(retry).toHaveLength(1);
  });

  it("【红转绿】回执面：失败证据与完整收尾同时在盘 → wakeFailureSeen 不置位", async () => {
    await seedTeamWithLeadAndMember();
    await seedMailbox();
    let ticks = 0;
    const res = await attemptWake(baseReq({
      watchWindowMs: 1000,
      watchPollMs: 20,
      watchTickProbe: () => { ticks += 1; },
      spawn: (opts) => {
        mkdirSync(dirname(opts.logFile), { recursive: true });
        appendFileSync(
          opts.logFile,
          'Error: ECONNRESET transient, retried\n'
          + '{"sessionId":"sess_b","response":"done after retry","usage":{"total_tokens":9},"projection":{"status":"idle"}}\n',
        );
        return { pid: process.pid, logFile: opts.logFile };
      },
    }));
    expect(res.delivered).toBe("wake");
    expect(res.wakeFailureSeen).toBeUndefined();
    expect(res.failureEvidence).toBeUndefined();
    expect(res.note).not.toContain("失败侦听");

    // 防空转：回执面之外，失败侦听至少实际轮询过一拍。
    await waitUntil(() => ticks >= 1);
    expect(ticks).toBeGreaterThanOrEqual(1);
  });

  it("完成行之后又出现失败 → 不记 completed-with-retries，回执仍披露失败", async () => {
    await seedTeamWithLeadAndMember();
    await seedMailbox();
    let childAlive = true;
    let ticks = 0;
    const res = await attemptWake(baseReq({
      watchWindowMs: 1000,
      watchPollMs: 20,
      watchTickProbe: () => { ticks += 1; },
      pidAliveProbe: (pid) => (pid === 4242 ? childAlive : true),
      spawn: (opts) => {
        mkdirSync(dirname(opts.logFile), { recursive: true });
        appendFileSync(opts.logFile,
          'Error: transient first\n{"sessionId":"sess_b","response":"done","usage":{}}\nError: fatal after completion\n');
        setTimeout(() => { childAlive = false; }, 60);
        return { pid: 4242, logFile: opts.logFile };
      },
    }));
    expect(res.delivered).toBe("wake");
    expect(res.wakeFailureSeen).toBe(true);
    expect(String(res.failureEvidence)).toContain("fatal after completion");
    expect(await waitUntil(() => readEngineEvents().some((e) => e["event"] === "wake-failed"))).toBe(true);
    expect(ticks).toBeGreaterThanOrEqual(2);
    expect(readEngineEvents().some((e) => e["event"] === "wake-completed-with-retries")).toBe(false);
  });

  it("成功回执写明失败后最多等 15 分钟，不再承诺只在 120 秒内处理", async () => {
    await seedTeamWithLeadAndMember();
    await seedMailbox();
    const res = await attemptWake(baseReq({ spawn: fakeSpawn(process.pid, []) }));
    expect(res.note).toContain("最多 900s");
    expect(res.note).not.toContain("失败由本进程在 120s");
  });

  it("sessionNotFound 立即结算并触发一次重绑重试，不等 15 分钟", async () => {
    vi.useFakeTimers();
    try {
      await seedTeamWithLeadAndMember();
      await seedMailbox();
      const captured: CapturedSpawn[] = [];
      await attemptWake(baseReq({
        spawn: (opts) => {
          captured.push(opts);
          if (captured.length === 1) {
            mkdirSync(dirname(opts.logFile), { recursive: true });
            appendFileSync(opts.logFile, "Error: Session not found: sess_b\n");
          }
          return { pid: process.pid, logFile: opts.logFile };
        },
      }));
      await vi.advanceTimersByTimeAsync(20);
      await vi.waitFor(() => expect(readEngineEvents().some((e) => e["event"] === "wake-retry")).toBe(true));
      expect(readEngineEvents().filter((e) => e["event"] === "wake-failed")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("普通失败无收尾时持满 15 分钟才结算，并释放租约", async () => {
    vi.useFakeTimers();
    try {
      await seedTeamWithLeadAndMember();
      const message = await seedMailbox();
      const res = await attemptWake(baseReq({
        receiptIds: [message.id],
        spawn: (opts) => {
          mkdirSync(dirname(opts.logFile), { recursive: true });
          appendFileSync(opts.logFile, "Error: persistent transient failure\n");
          return { pid: process.pid, logFile: opts.logFile };
        },
      }));
      await vi.advanceTimersByTimeAsync(899_999);
      expect(readEngineEvents().some((e) => e["event"] === "wake-failed")).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(readEngineEvents().some((e) => e["event"] === "wake-failed")).toBe(true));
      const after = (await readMailbox(root, "default", "b")).find((m) => m.id === message.id);
      expect(after?.deliveryClaimedAt).toBeUndefined();
      const remaining = readdirSync(join(root, "registry", "wake"))
        .map((name) => JSON.parse(readFileSync(join(root, "registry", "wake", name), "utf8")) as { token?: string });
      expect(remaining.some((entry) => entry.token === res.nonce)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
