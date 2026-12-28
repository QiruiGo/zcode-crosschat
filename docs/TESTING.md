# TESTING：测试分层与执行口径

本文说明仓库测试的六层入口、断言纪律与隔离要求。分层的目的不是增加测试数量，而是让每条验收点都从最接近真实行为的入口得到验证，并能明确观察到结果。

## 1. 六层测试

| 层 | 入口 | 环境前提 | 固定命令 | 能观察到的结果 | 典型断言类别 |
|---|---|---|---|---|---|
| L1 纯函数单元 | 直接 import 被测函数或模块 | 依赖已安装 | `npx vitest run <文件>` | 返回值、抛错、传给依赖的参数 | value、behavior |
| L2 工具入口 | 经 McpServer 加 Client 与 InMemoryTransport 调用工具 | 依赖已安装 | `npx vitest run <文件>`（文件多在 `plugin/src/mcp` 下，特征是测试里出现 McpServer 与 InMemoryTransport） | 工具返回的 JSON、服务端记账变化 | value、behavior、write |
| L3 钩子入口 | 调用 Stop、UserPromptSubmit、SessionStart 的处理入口 | 宿主依赖与环境变量受控 | `npx vitest run src/hooks` | 钩子输出、交给宿主的决策、审计 | behavior、write |
| L4 真实进程 | 真实 spawn 子进程 | 依赖已安装 | 按用例所在文件运行 | 退出码、标准输出、落盘文件、进程数 | write、behavior |
| L5 真实宿主联调 | 真实宿主加已安装插件 | 用户目录重定向到隔离目录 | 手动执行；空闲时段按发布流程里的真实环境联调做法 | 主控实际看到的文本、注册表与审计日志的真实变化 | visible、write、behavior |
| L6 对抗 | 黑盒输入下核对行为 | 评审流水线的对抗轮或手工 | 手动或流水线执行 | 消息计数、进程数、审计字段 | behavior、write |

全量命令是 `cd plugin && npm test`。发版前必须 typecheck 与全量测试都绿。

## 2. 测试规则

- **不靠重试**：配置固定 `retry 0`；失败必须修复后重跑，不得靠重试放行。
- **mock 纪律**：在 `beforeEach` 里设置 mock；配置已全局开启 `mockReset`；不要在模块顶层给 spy 设了实现就跨用例复用。
- **确定性夹具**：使用假时钟、固定的闸值、显式关闭后台唤醒；不依赖真实时间与负载。
- **真实入口**：用例走本层的真实入口，不直接调内部函数绕过本层要验证的行为。
- **回归先行**：修 Bug 先写一个在旧实现上失败的用例，并留作回归。
- **断言深度四类**：value 验成功结果的具体值；behavior 验边界与失败的具体行为；write 验数据变化是否实际写入；visible 验用户实际看到的文本。只断言不抛错不算覆盖。
- **覆盖率**：覆盖率只用来找漏跑的分支，不用覆盖率替代行为断言。

### 覆盖表

覆盖表以验收点为行、测试层为列，每格写明用例位置、断言类别与结果。

格子取 PASS、FAIL、BLOCKED、MISSING、N/A 五种状态之一：有用例且通过写 PASS，失败写 FAIL，用例已写但跑不了写 BLOCKED 并给出原因与运行条件，适用的层还没有用例写 MISSING，本层不适用写 N/A 并给出原因。不留空格。

用例位置写成「路径::用例标题」，断言类别取 value、behavior、write、visible 之一。

写代码前逐格查缺口，交付前把实际结果回填。维护者在交付前用配套的校验脚本检查覆盖表的格式、引用与缺口。

## 3. 环境与隔离

- 测试一律在隔离的状态根里跑，不读写真实用户目录。
- Peer 根由 vitest 配置全局指向 TEMP 目录；要测「未设置时的回落」须显式 `vi.stubEnv`/`delete`，逐文件钉根仍是推荐做法，守卫测试是第二道防线。
- 测试 worker 启动时由 `setupFiles` 删除宿主注入的 `ZCODE_PROJECT_DIR`、`CLAUDE_PROJECT_DIR`、`CLAUDE_SESSION_ID`，测试进程及其默认继承环境的子进程都不会带这三个键。要验证「按 env 优先解析」的用例必须自己显式设置（`vi.stubEnv` 或写进子进程的 `env`），用完恢复。真实进程用例若要跑真实钩子入口，给子进程的 `env` 也必须确保不带这三个键：`setupFiles` 只清理测试 worker 自己的 `process.env`，手工拼一份 `env` 会绕过它。
- 会 spawn 进程的用例必须带 `windowsHide`（仓库里已有守卫测试）。
- 真实宿主联调必须重定向 `HOME`，且不得改动用户已安装的插件。

## 4. 全量执行口径

- **怎么跑**：`cd plugin && npx vitest run`（同 `npm test`）。并行度（`maxWorkers: 4`）与超时（testTimeout 20s / hookTimeout 30s）由 `plugin/vitest.config.ts` 决定，不要在命令行另加并行度或超时参数——命令行覆盖会让配置本身失去被验证的意义。
- **为什么有界并行 + 放宽超时**：实测（32 线程机器）放开并行 + 默认 5s 超时在负载下大量「Test timed out」（两遍全量红 31/13 条，几乎全是超时及连锁）；限 4 worker 并放宽到 20s/30s 后三遍全量超时失败为 0。负载下变慢的是调度，不是逻辑错误。
- **测试环境默认关容量闸**：vitest 配置注入 `XC_MEM_WAKE_GATE=off`。经 `process.env` 读闸的路径（钩子真入口、真实子进程）由它统一覆盖；显式传 env 的用例在各自请求 env 里声明闸状态（不带该键即闸开）。原因：单元测试不得依赖宿主当时的可用内存——可用内存跌破 15% 预警线时唤醒路径会静默降级 mailbox，同机跑点别的任务就把套件染红。容量闸专项用例显式打开：请求 env 不带该键（闸开）并注入红/绿容量样本成对断言「内存红 → 只入箱」与「内存充足 → 照常唤醒」（见 `plugin/src/engine/wake-v092-capacity.test.ts`、`plugin/src/engine/watchdog.test.ts` 容量闸锚点）。
- **时间敏感用例红了怎么判**：先单独重跑该文件（`npx vitest run <文件>`）。稳定红是真问题，按回归修；单独跑绿、只在全量负载下红，是隔离缺陷（真实定时器窗口太紧、依赖宿主状态、清理竞态等），只在测试侧修——轮询到事实成立或到期限、确定性夹具、清理用带重试的 `fs.rm`——并如实上报，不许忽略。
- **硬规则**：单元测试不得依赖宿主可用内存或过紧的真实时间窗口。需要容量语义就注入容量样本，需要时间语义就用注入的超时/窗口参数并按事实轮询。

## 5. 跨阶段回归矩阵

唤醒与审批分别使用共享确定性夹具，夹具位于 `plugin/src/test-setup/`：

- `wake-attempt-fixture.ts` 在 `os.tmpdir()` 下创建独立状态根，提供签票与消费统计、文件操作和锁的注入点、受控 Promise、模拟时钟及 steer 终止探针。场景可在签票前、签票后、终止等待和最终准备阶段暂停；`evidence()` 汇总票据状态、按 token 区分的正常消费与取消、抢占标记、终止数、spawn 数、租约前后值、生命周期事件与落箱回执数。目标 PID 由运行记录显式注入，终止断言记录实际传给 kill 探针的 PID，不以 spawn 返回的子进程 PID 代替。
- `approval-recovery-fixture.ts` 通过真实 MCP Client/InMemoryTransport 调用工具，提供审批文件、台账提交、回执与审计的观测点，可在文件写入、台账提交、回执落箱和写后复验处注入故障。

矩阵入口为 `src/engine/wake-attempt-matrix.test.ts` 与 `src/mcp/approval-recovery-matrix.test.ts`。覆盖按等价类与相邻阶段成对选择，不生成完整笛卡尔积；新增相邻阶段缺口时，优先向现有场景表添加一行参数，复用夹具的暂停点和证据读取，不复制整套流程。

关键并发矩阵在发布前重复运行至少 20 次；确定性暂停与真实多进程锁竞争两类用例都须保留。平台专属用例必须实际执行，`skipIf` 跳过的 Windows 或大小写敏感平台用例不能计为通过。

定向命令（在 `plugin/` 下执行，固定 `retry 0`）：

```bash
npx vitest run src/engine/wake-attempt-matrix.test.ts src/mcp/approval-recovery-matrix.test.ts
```

矩阵测试只使用显式临时状态根，不读写真实用户目录；发现生产缺陷时保留失败复现并记录，不以修改断言掩盖行为变化。故障注入必须经过真实生产入口：扫描失败同时检查审计、证据文件保留、锁释放与其他目标可用性；消费断言通过 SessionStart 或显式注册消费取得 token，并把 `used` 与 `cancelledAt` 分开统计；迟到回调必须在重试租约仍活动、交付盖章前暂停并比较回调前后的邮箱租约 owner、`deliveredAt` 与票据状态，不仅比较事件或计数。同一次请求的后台重试不得终止替换 PID；同步 `steer.stopped.pid` 保留首次终止对象，后台审计只追加事实，替换 PID 用例必须验证在目标快照复验处被拒绝。文档契约除正向关键词外，还须保留注入相反旧段落时失败的负向用例。
