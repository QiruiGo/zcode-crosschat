import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // 不靠重试：默认 retry 0。失败必须暴露出来，用确定性夹具修复，不用重试吸收。
    // 背景：v0.9.2 收尾时曾用 retry 3 吸收一次负载抖动；0.10.4 的流水线证明重试会放过
    // 顺序相关的失败（一条 mock 一次性实现队列污染造成的稳定失败被门禁放过），所以撤掉。
    retry: 0,
    // 每个用例开始前重置全部 mock：清调用记录、清一次性实现队列、把 vi.fn(impl) 恢复成 impl。
    // clearAllMocks 与 resetMocks 都不清一次性实现队列。
    mockReset: true,
    // 有界并行：全量固定 4 个 worker，不随机器核数（本仓实测机 32 线程）放大。
    // 实测放开并行 + 默认 5s 超时在负载下大量「Test timed out」；限 4 worker 并放宽
    // 超时后三遍全量 0 条超时失败。口径与判读见 docs/TESTING.md。
    maxWorkers: 4,
    // 放宽超时：testTimeout 20s / hookTimeout 30s（默认 5s/10s）。负载下变慢的是调度
    // 不是逻辑；实测放宽后三遍全量超时失败为 0。禁止在命令行另加超时参数覆盖本值。
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // 测试环境默认关容量闸：单元测试不得依赖宿主当时的可用内存（<15% 时唤醒路径会
    // 静默降级 mailbox，同机跑点别的就把套件染红）。经 process.env 读闸的路径（钩子
    // 真入口、真实子进程）由本项统一关掉；engine/mcp 用例显式传 env 的，闸状态在各自
    // 请求 env 里声明（默认不带 XC_MEM_WAKE_GATE 即闸开）。容量闸专项用例自会显式
    // 打开并注入样本。规则见 docs/TESTING.md。
    env: { XC_MEM_WAKE_GATE: "off" },
  },
});
