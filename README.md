# zcode-crosschat

[![Release](https://img.shields.io/github/v/release/QiruiGo/zcode-crosschat)](https://github.com/QiruiGo/zcode-crosschat/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

让多个**互相独立**的 zcode 会话协同完成**大型长期任务**（跨天、换会话、人不在是常态）：一个会话把可检验的任务派出去，另一个会话认领、执行、带证据回传；也可以跨会话直接互发消息、插队介入。纯插件形态（技能 + 斜杠命令 + 进程钩子 + MCP server），文件邮箱是唯一持久真源——装好即用，无必填配置。任务状态机与消息协议与开源的 dsh-agent-teams 插件机制等价（机制对照见 [docs/DESIGN.md](docs/DESIGN.md)）。

三种玩法：**两会话任务闭环**（0 配置）、**跨会话 peer 消息**（0 配置）、**lead-成员团队自动开工**（引擎成员免开关，主控默认唤醒须处理消息；zcode 路径自动探测）。长期任务协作约定（任务日志 / 交接 / 压缩前检查点与留档）由内置 `longtask` 技能承载。

## 环境要求

- zcode 桌面版；
- Node.js ≥ 22（自测 v24）——预构建包运行时也需要：宿主用系统 node 拉起插件的 MCP server 与钩子；
- git 仅「从源码安装」的开发者路径需要；
- 兼容性声明：自测与验收在 Windows 上完成；**其他操作系统未经测试**（不宣称可用，也不宣称不可用）。

## 快速开始（3 步）

主路径 = GitHub Release 的预构建包：**下载后不需要任何构建**，装上就能用。

### 第 1 步：下载并解包

1. 打开 <https://github.com/QiruiGo/zcode-crosschat/releases>，下载资产 **`zcode-crosschat-<版本号>-prebuilt-slim.tar.gz`**（Release 页面默认列出最新版本；下文所有 `<版本号>` 都换成页面上显示的那串）。预构建包按发布脚本裁包：包含运行所需的 `plugin/dist` 与插件资源，不含 `plugin/node_modules`、`src/**/*.test.ts` 或 `plugin/vitest.config.ts`；具体内容以对应 Release 资产为准。**保留原文件名**——随包发布的 `.sha256` 校验和按原名录，改名后校验会失败。
2. （可选）校验完整性：在文件所在目录执行 `sha256sum -c zcode-crosschat-<版本号>-prebuilt-slim.tar.gz.sha256`（PowerShell 可用 `Get-FileHash` 对照 `.sha256` 文件里的值），期望输出 `OK`。
3. 解包（Windows 10+ 自带 tar，PowerShell / Git Bash 均可）：

   ```bash
   tar -xzf zcode-crosschat-<版本号>-prebuilt-slim.tar.gz
   ```

   得到目录 `zcode-crosschat-<版本号>/`（下称「解包目录」，其下应有 `marketplace.json`）。

### 第 2 步：安装

zcode 命令行**不在系统 PATH 里**（它是桌面版内置的入口），要用「可执行文件 + 入口脚本」形态调用。先定位 zcode 安装目录：

- 默认位置 `%LOCALAPPDATA%\Programs\ZCode`；
- 不在默认位置时：打开注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`（以及 `HKLM` 同路径与 `HKLM\WOW6432Node` 下同名路径），找 DisplayName 含「ZCode」的项，其 `UninstallString` 里的程序路径（形如 `<某目录>\Uninstall ZCode.exe`）所在目录就是安装目录；
- 入口脚本在 `<安装目录>\resources\<variant>\zcode.cjs`（`<variant>` 常见为 `glm`；不确定就打开 `resources` 目录看哪个子目录下有 `zcode.cjs`）。

**Git Bash**（推荐：定义一次函数，后面命令都很短）：

```bash
ZC() { ELECTRON_RUN_AS_NODE=1 "<安装目录>/ZCode.exe" "<安装目录>/resources/<variant>/zcode.cjs" "$@"; }

ZC plugins marketplace add "<解包目录>/zcode-crosschat-<版本号>"
# 期望：Added marketplace dev-zcode-crosschat (1 plugins)

ZC plugins install zcode-crosschat@dev-zcode-crosschat
# 期望：Installed plugin zcode-crosschat@dev-zcode-crosschat (<版本号>) [enabled]
```

**PowerShell**：

```powershell
function ZC { $env:ELECTRON_RUN_AS_NODE = "1"; & "<安装目录>\ZCode.exe" "<安装目录>\resources\<variant>\zcode.cjs" @args }

ZC plugins marketplace add "<解包目录>/zcode-crosschat-<版本号>"
ZC plugins install zcode-crosschat@dev-zcode-crosschat
```

**不想用命令行？** 桌面 UI 路径：打开 zcode 桌面端 → 插件市场 → 添加 → 添加插件市场 → 粘贴解包目录 → 找到 ZCode CrossChat → 安装 → 启用（此路径未做真实点击验证，UI 入口与文案以桌面实际界面为准）。

**生效口径（安装/更新后何时跑上新码）**：marketplace 安装源刷新后，**新起的插件进程即加载新码**（钩子与 MCP server 随每个新会话、每个新无头回合各自启动）；桌面重载只是用户侧确认动作，不是生效前提。实测依据（2026-11-21 断联日）：未经桌面重载，运行中的插件进程已吐出新版独有事件 `watchdog-wake`（本机 0.9.1 安装源码全目录无此事件名、0.9.2 的 watchdog.ts 有；已按 tag 树复核）

### 第 3 步：验证装通

```bash
ZC plugins list
```

期望输出包含（`commands: 1` 与插件实际自带的斜杠命令文件数不一致——属宿主计数行为，非安装异常）：

```text
- zcode-crosschat@dev-zcode-crosschat [enabled]
  skills: 1, commands: 1, hooks: 3, mcp: plugin:zcode-crosschat:crosschat
```

判据：**`[enabled]` 且 skills / commands / hooks / mcp 计数非零**。

**没有合适的 Release 资产？从源码安装（开发者路径）**：git clone → `npm install && npm run build` → **先构建再添加**（顺序红线），GitHub 直连不畅的兜底通道与完整步骤见 [docs/RELEASING.md](docs/RELEASING.md) §7。

## 第一次协作：两会话闭环（0 配置）

开两个 zcode 会话，工作区设为**同一个空目录**（协作状态落在这个目录的 `.crosschat/` 下，人可直接阅读；会话首启钉住状态根，之后 cd 到子目录仍写回该根；删掉该目录即重置协作状态）。跟着敲（整个闭环**不需要任何配置**，约 5 分钟内可以跑通，不含安装时间）：

```text
（会话 A） /xc-work a
          → 注册进协作网络，返回花名册
（会话 B） /xc-work b

（会话 A） /xc-dispatch b 计算 17*23，把结果只写数字到 result-a2b.txt
          → 回报 taskId 与投递状态

（会话 B） 继续            ← 随便说一句；B 的下一回合自动注入「有 1 条未读协作消息」
          → B：xc_read({scope:"inbox"}) → xc_claim 拿 attemptId → xc_report(in_progress) → 写文件
               → xc_report(completed, result:"391", evidence=[{path:"result-a2b.txt", sha256:<自算>, note:"结果 391"}])
                 sha256 可省略（省略时由工具对文件现算）；带了就必须和文件内容一致，否则整单拒绝

（会话 A） 继续            ← 回执已自动注入 A
          → A：xc_read({scope:"inbox"}) 读回执（回执里带 evidence 的 sha256，工具现算值）
               → 读文件、用同一算法复算比对（DEMO §3.3 同款）→ 核对 391 → 向你汇报
```

## 更多玩法（可选）

### 跨会话 peer 消息（0 配置）

本机上**互相独立**的会话（不必同工作区、不必同团队）直接互发消息，名字即地址：

```text
（会话 A）xc_identify(name="alice", sessionId=<钩子注入的会话 id>)
（会话 B）xc_identify(name="bob",   sessionId=<钩子注入的会话 id>)

（会话 A）xc_overview({view:"peers"})   → 可寻址清单里有 alice / bob
（会话 A）xc_relay(to="bob", msg="……")
          → 回执 delivered（管道）或 pending（文件降级，待收方下次收件接入）；管道路径下 B 的下一回合收到结构化信封：
            <crosschat-peer-message from="alice" …>…</crosschat-peer-message>
            信封标签外自带归因尾注（不是你的用户输入、不携带你的用户的授权）；接收方只对逐字节规范的完整包装整段剥离，再按当前发送者与元数据重建，旧发送者/旧 origin 与重复尾注不继承，块外说明保留；CRLF 等近似规范或裸标记降级清理、不猜补，但仍清除旧归因页脚与回信指引，围栏状态不跨包装边界
（会话 B）xc_read({scope:"peer"})      ← 拉取待投递消息；回信抄信封里的 from
```

要点：只能发现**已显式注册**的会话；消息只在**回合边界**注入（不打断对方正在进行的回合，插队介入见 `xc_relay` 的 urgent）；文件降级件在收方下次收件时按入站策略与去重闸接入，升级后首次收件会找回历史文件降级件；工具读取与工具间隙在锁内消费，提交钩子先按消息号落盘待确认，输出写出成功后才按消息号确认，写失败不确认，下一次提交重新出示；`/xc-status`（全景视图）一张面板看全部（可寻址会话 + 在队成员 + 任务概览 + 容量/停滞 + 当前入站策略）；入站策略出厂走自动档，可设 accept / hold / refuse（hold 进隔离区等 `xc_review` 放行），总开关 `peer_receive=off` 一律拒收。

**寻址与 `[ref]`**（v0.7.1 边界-9）：peers 清单一次给出三类行——`self`（本会话）、`session`（其他跨会话 peer）、`member`（在队成员，队内花名册的只读投影）。**只有跨会话行（self/session）在名字不够用时带 `[ref]`**（= 该会话 sessionId 末 8 位），它就是可寻址的消歧后缀：`to="名字 [ref]"` 精确命中（照抄清单里那一串即可）。`member` 行不带 `[ref]`——它不是跨会话地址，队内寻址用裸名或 `名字 [team]` 后缀；两轴同名时 `to="名字"` 会报 `ambiguous_target` 并列出两个候选，用 `名字 [ref]`（peer 轴）或 `名字 [team]`（队内轴）二选一。

**可转达用户原话**：想让另一个会话知道「这是**你**说的」，让会话逐字引用你的原话（`/xc-say`）——正文命中用户原始提示时自动带 `origin="user"` 标记，接收方看到的是「发送会话用户的原话」标注；转述/改写不命中，回落为普通会话消息。该标注与 urgent 优先级都不是本会话授权。

### lead-成员团队自动开工（引擎成员免开关；交互会话可选开启）

一个会话当队长：拆任务、程序化建成员（零人工开窗口）、收回执。**v0.9 起唤醒分层（G-4/G-7）**：引擎程序化建的成员**免开关自动唤醒**——派单即开回合，不再需要先开 `wake_enabled`（旧口径「团队自动开工必须开 wake_enabled」自 v0.9 废止）；交互式主控在文件与环境都未设开关时默认只唤醒须处理消息（来源 `interactive-lead`），普通聊天等下一回合边界；显式 `false` 优先，非主控交互会话默认仍不唤醒。想让某个工作区的交互会话也参与自动开工时，在该工作区 `.crosschat/config.json` 里一行开启（文件优先级高于插件设置，钩子每回合重读、改文件即生效）。插件设置里可确认的常规项：

- `zcode_exe` / `zcode_cjs`：**通常留空即可**——插件自动探测本机 zcode 安装（自动探测仅在 Windows 上实现）；探测失败时运行 `xc_doctor`（或看报错文案），会告诉你填什么、去哪里找；
- `member_model`：留空 = 自动选第一个可用模型——它可能是当前账号不可用的模型；若建员因模型失败，失败回执会给出可选模型与填写指引，届时再填本项即可。
- `member_reasoning`：缺省**留空**（v0.9.6 起，留空 = 不指定档位、由模型自身声明的档位表取生效档——v0.9.7 起按 app-server 真实形状解析，模型声明的 `defaultLevel` 优先、否则支持表末位）。生效口径：由插件设置（userConfig）经 manifest 注入进程——**进程级 env `XC_MEMBER_REASONING` 会被该注入覆盖，单独设进程级 env 不生效**；模型不支持所配档位时按 high → medium → 省略 有界降级（审计 `member-reasoning-fallback`，回执披露实际档位；详见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md) 第 25 条）。

然后在一个会话里：

```text
/xc-team 把 1 到 10 的平方拆成三份给三个新成员算，结果分别写 result-m1.txt / result-m2.txt / result-m3.txt
→ 队长立队 → 引擎程序化建 3 个成员（自动注册）→ 派发 3 单
→ 成员被自动唤醒（无人值守回合）：注册 → 认领 → 执行 → 带证据汇报 → 没活自动领下一单
→ 回执回到队长邮箱；队长核对证据（读文件）后汇总给你
```

配套操作：`/xc-status` 看板（成员状态 / 任务板 / 依赖图 / 停滞标红）、`/xc-team stop <名字> [原因]` 停止成员（默认先留档；停员事实先提交再发通知，重试按预分配消息号幂等补件、不覆盖留档；旧写者抹掉证据时返回「已提交但无法确认」）、`xc_team({action:"cancel", taskId})` 取消任务；派发时用 `dependsOn` 表达依赖、`priority` 表达优先级（只影响取单顺序，不抢占），上游完成后下游自动收到解除阻塞通知并开工。长任务暂停用 `xc_report(status:"blocked")`（原因必填；无论是否 urgent 都给创建者一条 urgent 回执并尝试唤醒，不占 urgent 回报额度；blocked 不占可执行槽，成员可另领新单），解除用 `xc_team({action:"unblock"})`（成员已有执行单时恢复为 claimed 并排队，可显式 `xc_report(in_progress)` 并行）。换会话接手用 `/xc-handoff`（30 秒接手包，≤3 次工具调用进入状态），压缩或交接前先 `/xc-checkpoint` 落检查点。成员回合跑偏、必须立刻纠偏时用 `xc_relay({to:"<成员>", steer:true, msg:"…"})`（硬插队：终止其当前回合并带着纠偏重开新回合，未落盘进度可能丢；催办、软中断、硬插队三档怎么选见内置 `crosschat` 技能 §3）。给在途成员（名下有在途任务，或会话回合在跑）再派单会被忙闲闸挡下——不重复 spawn、只落邮箱，回执带 `deferred{reason:"busy", openTaskIds}`，成员回合一结束由看门狗补醒（冷却 120s，`XC_DISPATCH_RESUME_COOLDOWN_MS` 可调；同一成员 10 分钟窗内最多 5 次真唤醒补醒，超出只落邮箱不唤醒，`XC_RESUME_WAKE_MAX` 可调）；回合异常结束（进程被杀/崩溃）留下的 running 残留由引擎自愈——唤醒子退出即翻回空闲、看门狗对花名册外且无新鲜引擎证据的残留做 stale 清扫；用户手动中断（宿主不走 Stop 钩子）由 v0.10.6 起的宿主库取消标记只读轮询恢复空闲（3 秒一拍，检测延迟取决于轮询相位：0–3 秒再加宿主持久化耗时，应用层实测约 30 毫秒、磁盘落盘未测；需 Node 22.5 及以上，低于则检测静默关闭；宿主关闭/崩溃/断电不落该标记、不在覆盖范围，见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md) 第 32 条）；重要发现半截就报走 `xc_report({urgent:true})` 插队回单（同一成员 10 分钟内最多 5 次，`XC_URGENT_REPORT_MAX` 可调）。任务超时扫回 pending 时创建者收到 `status=pending`、原因 `stale-swept` 的回执；旧 attempt 的原认领者可用 `xc_report(status:"continuation")` 补交一次接手说明（只写任务日志、不唤醒）。每次本插件工具返回后，若有可行动未读（插队/纠偏、未读派单、撤令、blocked 回执），尾部追加一行「本回合新到 / 之前遗留」计数提醒，`xc_read({scope:"inbox"})` 消费后消失。

### 长期任务：任务日志与交接（longtask）

内置 `longtask` 技能给出三行约定：任务日志写在 `.crosschat/tasks/<任务 id>/journal.md`（每进展一行摘要 + 产物指针）；新会话接手走 `/xc-handoff`（= `xc_read({scope:"handoff"})`，`id` 可收窄到任务 id 或花名）**一次拿全七要素**（身份 / 我的任务 / 待领池 / 未读摘要 / 容量水位 / 最近检查点 / 建议下一步），再按 `suggestions` 直接 claim/续作——**≤3 次工具调用进入状态**（`xc_identify` → handoff → claim/续作；全文仍按 `xc_read({scope:"journal"})` 读档 + `xc_read({scope:"task"})` 读任务原文分页取，超 4000 字符的接手包按章截断并在末行披露指针）；压缩前先 `/xc-checkpoint`（= `xc_team({action:"checkpoint"})`，服务端直接落盘 `.crosschat/checkpoints/<你>/<ISO>.md`，每 agent 保留最近 20 份）落检查点、再落 journal。成员停机（`/xc-team stop`，`archive` 缺省 true）会把 journal 与元数据写到 `.crosschat/archive/<名字>/`，恢复 = 新会话 identify + 读档——停机花名的重启用有两条可达路径：lead 的 `xc_team({action:"member-add"})` 幂等重供给（removed 成员的唯一重启用入口，之后新会话 identify 绑回该名），或使用新会话注册新花名；原会话不能直接用新花名接手，请等待队长重供给，或使用新会话注册。两条路都靠读档续上下文（留档 journal 的「交接注意」节按 v0.7.2 起写明这两条路径——同名 identify 在 removed 门处被显式拒绝，不再给出走不通的指令）。

**容量标红与压缩联动（C9，建议级）**：`xc_overview` 的 team/panel 视图惰性采样并写派生容量缓存，status 视图只读磁盘缓存、不写且不进进程内窗口；`xc_doctor` 与 `xc_team checkpoint` 的只读容量采样全程不写磁盘缓存，同进程窗口内复用上一次的内存样本，只刷新设备水位，跨进程或出窗后先读磁盘缓存，磁盘缓存缺失或过期时才完整采样（无定时器；缓存最小间隔 60s，窗口内设备水位仍与 `os.freemem()` 实时交叉复核）。三条预警规则任一命中即标红（`capacity.red`，`violated` 给出明细）：①可用内存 < 15%（`XC_MEM_WARN_WATERMARK`）；②单会话 working set > 800MB（`XC_MEM_SESSION_LIMIT_BYTES`）；③并发 headless 回合数 × 单回合预估 1.5GB > 可用内存（`XC_TURN_ESTIMATE_BYTES`，建议减少并发回合或让成员休眠）。标红时面板附 `compress-advice` 建议行——先按 longtask 技能 §3 的压缩前 checklist 落盘（`/xc-checkpoint` 检查点 + journal「当前进度」与产物路径），**之后**才接受压缩；lead 可 `xc_relay` 要求目标先 `xc_report(status:"in_progress")` 附 journal 路径，看到板面指针即算落盘。平台无宿主压缩钩子接口（zcode 3.18.2 无 PreCompact/PostCompact），插件**不能拦截压缩**；触发面 v0.10.1 起有了——lead 可 `xc_team({action:"compact"})` 对空闲引擎成员代压（见上方 xc_team 动作行），v0.8 起的压缩防护是两级降级：一键 `/xc-checkpoint` 服务端落盘 + UserPromptSubmit 轻量提醒（有活跃任务且距上次检查点 >30min 时提示一次，每 30min 最多一次，`XC_CHECKPOINT_NUDGE=0` 可关）——详见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md) 第 16 条。**v0.9.1 起容量预警不再只停在展示面**：`attemptWake` 在 spawn 无头回合前读同一份 verdict（水位低于硬底 ∨ 单回合预估 > 可用内存）→ 不 spawn、`deliver=mailbox` + payload `wakeDeferred:{reason:"capacity-red", watermark, freeBytes, cooldownMs, retryAfterMs, cooldownActive}` + 冷却重试（`XC_MEM_WAKE_COOLDOWN_MS` 缺省 120s，`XC_MEM_WAKE_GATE=off` 可关闸）——消息照常落邮箱、pull 兜底不丢，详见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md) 第 22 条。

## 工具与命令

**8 个斜杠命令**（v0.7.0 起 `/xc-agents`、`/xc-member` 弃用存根已删文件——功能早已并入 `/xc-status` 与 `/xc-team`；v0.8.0 起新增 `/xc-checkpoint`、`/xc-handoff`）：

| 命令 | 行为 |
|---|---|
| `/xc-work [名字] [worker]` | 注册进协作网络（=`xc_identify`），返回花名册 |
| `/xc-dispatch <目标名> <任务描述>` | 把描述整理成可检验任务（标题/内容/验收标准）并派发 |
| `/xc-inbox` | 查看本会话协作收件箱并逐条摘要（=`xc_read({scope:"inbox"})`） |
| `/xc-status [全景]` | 任务板全景：任务七态、成员状态、依赖图、未读数、容量/停滞（=`xc_overview`） |
| `/xc-team [目标描述]` \| `stop <名字>` \| `transfer <成员名>` \| `release` \| `takeover` | 立队拆解；建员/停员；lead 是可指派可移交的元数据角色 |
| `/xc-say` | 用户亲述使用指引：让会话「把我的话带给 X」时如何逐字引用原话（=`xc_relay`） |
| `/xc-checkpoint [一句话备注]` | 写一份交接检查点到 `.crosschat/checkpoints/<你>/`（服务端落盘：身份/我的任务/待领池/journal 摘要/未读/建议下一步/note；容量完整采样但不写缓存），压缩或换会话前先用它落盘（=`xc_team({action:"checkpoint"})`） |
| `/xc-handoff [任务id\|花名]` | 读一份 30 秒接手包（七要素 + 建议下一步），新会话接手或换人续作时用；可按任务 id 或花名收窄（=`xc_read({scope:"handoff"})`） |

**10 个 MCP 工具**（v0.6.0 起工具面收敛；22 个更名旧名的弃用垫片已按 [docs/MIGRATION.md](docs/MIGRATION.md) §5 承诺于 v0.7.0 移除——调用旧名得标准错误 `Tool <name> not found`）：

| 工具 | 作用 |
|---|---|
| `xc_identify(name, sessionId, …)` | 注册/重绑/改名/接管（队内 + 跨会话两轴合一；`sessionId` 取钩子注入值；`takeover:true` 显式接管崩溃成员；peer 轴附 `kind`/`modeClass`/`contextChars`；可选 `duty` = 一句话职能声明，≤120 字符，落 `team.json` 成员行、改名/接管不丢，`xc_overview` 与 handoff 花名册可见；wakeToken 须匹配当前成员行与供给代次；名字索引缺项不释放已占用成员；任一方向有在途转办时禁止直接改名） |
| `xc_dispatch(to, title, prompt, {acceptance, dependsOn, priority, delivery, force, writeKeys})` | 派发可检验任务；可选 `writeKeys` 声明写入资源键，回执与团队视图以真实任务对为准（组带 `pairs`、`taskIds` 上限 8、`pairs` 上限 64 与省略数），提示不拦、不锁、不授权；`priority`（high/normal/low）只影响取单顺序；`delivery:"mailbox"` 本次只落邮箱、不尝试唤醒；`force:true` 只越同票活任务查重，不越未读信封层；先建任务后落信封，信封失败回执 `committed:true`、同票重派补落；多张同票待落候选返回 `dispatch_recovery_ambiguous` 且零写入，需先人工对账；回执是投递时刻的状态；之后某条有没有被取走，拿 payload 的 `messageId` 调 `xc_read({scope:"mail", id, statusOnly:true})` 查一次；dispatch 不接收 urgent/steer/interrupt，这些未知参数会被 schema 剥离，不触发互斥拒绝（互斥拒绝适用于 xc_relay）；同一张票重复派发幂等（见下） |
| `xc_claim(taskId)` | 原子认领 pending 任务，返回一次性 attemptId 凭证；blocked 不占可执行槽，但已有 claimed/in_progress 在途仍不能双线；解除时成员已有执行单则恢复为 claimed 并排队，认领闸不变；history 有续接说明时提示先读 journal，payload 条件性带 `continuationCount` |
| `xc_report(taskId, attemptId, status, {result, error, evidence, note, urgent})` | 回报 in_progress / completed（证据=工作区内普通文件 + 现算 sha256 + 可选摘要）/ failed / blocked（原因必填）/ continuation（stale 撤销 attempt 的原认领者补交一次非空续接说明，只写任务日志、零回执零唤醒）；`note` 随本条回执投递、不另发消息，不与 continuation 同用；实际追加的回执条件性带 `messageId`；`urgent:true` = 插队回单（重要发现半截就报：回执 urgent 置顶 + 对创建者一次 urgent 唤醒尝试，收方回合进行中则只落邮箱、不打断、本次未唤醒；同一成员 10 分钟内最多 5 次，`XC_URGENT_REPORT_MAX` 可调；非创建者 lead 仅通过任务观察面拉取，不额外写邮箱或唤醒）；blocked 恒 urgent 回执且不占该额度 |
| `xc_read(scope, {id, field, offset, limit, thread, statusOnly})` | 统一分页读：inbox / mail / task / peer / peer-msg / journal / **handoff**（另只读展示工作树事实：分支、提交与 stash 为整仓口径；checkpoint 用 `includeStash:false`，只列分支、提交与当前目录未提交统计，不采样 stash，不列路径）；inbox 可选 `thread`（taskId 或消息 id）只消费该线索未读，窗口外保持未读；`statusOnly` 按消息 id 返回一条的投递状态，不读正文；回执 evidence 在 inbox 默认精简为条数/路径/sha256 摘要，任务当前（最近一次回报）的全文用 `xc_read({scope:"task", field:"evidence"})` 取，更早回执用 `scope=mail` 加消息 id 读；handoff 另含「候用户项」一节（每段无头留言最多 500 字符，全文见 status 负载的 `pendingUser`） |
| `xc_relay(to, msg, {urgent, interrupt, steer, delivery, summary, sourceTaskId, sourceAttemptId, replyTo, withdrawMessageIds, refs})` | 发消息 + 用户介入传导合一；`delivery:"mailbox"` 本次只落邮箱、不尝试唤醒，且不能与 urgent/steer/interrupt 同用（看门狗补醒照常，不是永久免唤醒）；回执是投递时刻的状态；`urgent` 排到 interrupt/steer 之下、普通消息之前并尽力唤醒（统一优先级：interrupt/steer → urgent → 普通消息；只提高优先级，不扩大权限；提示注明发送者，用户章只说明来自发送会话用户原话，不是本会话授权）；C6 `tool_result` 只能回给原请求人，投递按台账 `from` 成员键解析当前邮箱，花名易主不失效；锁内重取并复验审批、实际请求信封与结果认领，已记结果号的重复零消息零审计，孤儿同文补账仍须复验原请求，撤回或缺件拒绝且不补 `compensated:true`；过期清扫只清台账与审批文件、不清邮箱历史；请求方邮箱仍有同号 `tool_result` 历史记录时需用新请求号（即使请求已过期或台账已清扫）；请求方已停员时不写邮箱，回执如实记 `delivered:"not_delivered"`、`messageId:null`；未送达终态重试时仍停员则原样返回且不写邮箱、台账或审计，恢复在册则正常投递并补写结果消息号，审批门拒绝与来源不明的拒绝不放行；`interrupt` 发结构化软中断 INTERRUPT 信封（urgent 置顶不变；收方下一回合安全点消费并回确认，payload 如实回报）；`steer`（v0.9.8 起）是硬插队——仅对引擎成员、仅 lead/用户可发：终止对方当前回合（整棵进程树）并带着纠偏重开新回合；写入口锁内复验原 lead/user 依据，队长移交后前任零写零唤醒；用户 stamp 只复用已消费结论，不重复消费、不构成跨会话授权；回执顶层 `preempted` 如实说明是否真的抢占，交互式会话降级为软中断；并发抢占期间第二张 steer 只保留邮箱、不重复终止、不消费首张新票，首次抢占成功或明确失败后清理标记；抢占标记的扫描阻断不充当动作授权，终止与启动前分别核验本操作票据绑定；锁竞争直接邮箱降级，没有额外回退签票路径；锁外复验要求成员仍为 ready，优雅终止完成后再次核对 SID、加入时间与供给代次，停员或换代则恢复前序租约、作废新票、不启动且保留已发生的旧回合终止事实；只有终止前已决定跳过才保证旧回合不动；租约须实际命中全部消息才签票，部分命中恢复原租约并只删除本次新盖租约；默认交互式 lead 预判读箱失败保留 `messageId`、`receiptIds` 与 `message-reverification-failed` 原因并按邮箱降级，正常 wake 回执仍维持单消息契约；摘要票只走正文摘要与渲染摘要双校验，正文相等不短路；`withdrawMessageIds`（仅队内轴）撤回自己发给该目标且仍未读的消息（整单语义，含已读件整单拒绝并逐条报状态）；`replyTo`（可选，仅队内轴）回复既有消息 id，找不到整单拒绝；请求帧的组标题、留档预览与所有持久回复摘录在审批前固定遮蔽，持久 `replyToExcerpt` 一律替换为中性占位 `[回复摘录已省略]`，不宣称旧数据已修复；`refs`（可选）随消息带工作区内真实文件的 path+sha256（+可选 mime/note），接收面渲染「用 Read 打开该路径」提示——传引用不传内容，不内联、不 base64；非送达回执（dropped/held/…）在 payload `detail` 里附原因与恢复动作 |
| `xc_overview({view, summary, history, offset, limit})` | 全景观测：任务板（team）/ peer 清单（peers）/ 面板（panel：成员+任务+容量+停滞+入站策略；team 视图另只读提示 `writeConflicts`）/ 时间线（timeline：engine.jsonl 尾部事件，`limit` 缺省 20、上限 100；`summary:"wake"` 附唤醒失败归并，按目标与原因分组、同票据去重，只读；完整中性 JSON 按对象级语义判定，结构化状态优先，路径数字不误归传输；限流/认证/额度不主动通知，摘要 note 只给稳定原因的固定恢复指引）/ 紧凑状态（status：任务七态计数+stalled+容量色+离线成员+checkpoint 年龄+未读+发出未读——v0.10.6：我发出且对方未知情的 queued/delivered 消息按收件人最老升序列 8 个，只读零写入，一眼瞭望）；status 另显示候用户项汇总与 `pendingUser` 负载（含 2048 字符内的无头留言全文）；capacity 块附唤醒闸状态（阻塞条件/下次重判/本窗 wake-deferred 计数）；全部视图、handoff、审批清单绑定核对与 statusOnly 邮箱读取静默，不因坏板、坏邮箱或坏台账写审计，overview 的 team/panel 视图与 handoff 只累计普通邮箱坏行/拒帧，statusOnly 邮箱读取另覆盖 held 坏行，主时间戳与五个状态章均须有限且在日期范围内，status、panel 与审批清单不披露邮箱计数，审批清单以 `unreadableLedgers` 披露实际无法读取的台账；team/panel 派生缓存仍按既有规则保留 |
| `xc_team(action, …)` | 指挥族：init / transfer / release / member-add / member-stop / idle / cancel / unblock / **checkpoint**（服务端落盘一份交接检查点；git 工作区追加第八章只读工作树事实（`includeStash:false`，只列分支、提交与当前目录未提交统计，不采样 stash，不列路径）；`note`=写进检查点第 7 章的一句话；容量采样不写缓存）/ **compact**（v0.10.1，仅 lead：压缩一个空闲引擎成员的上下文，返回前后 token 数；无新检查点时默认先唤醒它去落检查点、不压，`force:true` 才强压）；预检后同名换会话或同会话重供给返回 `compact_target_changed`；首次签票锁内完整复验 SID、加入/供给时刻、供给代次与 ready 状态，目标复验、签票与租约盖章共用 registry→team 临界区；普通消息重试最终签票锁内重跑成员状态与新鲜压缩标记门；首次签票锁内复验实际信封、正文与读/作废状态并允许本轮已有租约，首次最终读板后重验新鲜压缩标记；首次与重试独立读取当前 SID 会话记录，无法确认时保留邮箱、不签票不 spawn，steer 只在锁外重新核实供给身份、PID 与运行记录后抢占，目标变化或无法确认即保留邮箱、不终止不 spawn；签票统一先 claim 成功，摘要票锁内校验完整正文 SHA-256 与渲染摘要，读邮箱复验失败仍说明已落箱；steer 重试只确认在途票据抢占资格，全部闸与最终签票复验通过后才在组合锁外抢占；检查点请求只对原对象有效。完成状态改拉取式，不写完成通知、不因完成主动唤醒，成员下次正常回合按需核对；只对压缩窗口内合格新到消息条件化补醒，补醒与 pending 审计共用协议帧资格筛选，基线未知记空候选、窗口读取失败记 null；基线未知时取消并披露拉取方式（清标前记 `member-compact-resume-pending`、收尾记 `member-compact-resume-finished`），对象已变、无法核对、团队板缺失或目标成员行缺失均不补醒，无新消息不补醒；清标与补醒之间中断时未读不丢但自动补醒不跨进程续接。首次清标失败会按目标/供给/操作号条件化重试并披露 `residualMarkClear`，不越过其他操作的新标记。已停员连接调用 init（含 takeover）得 `member_removed`；同名重供给为新持有者后按新对象判定。member-add 默认约 20 秒返回（名义软预算 20000ms；宿主侧实测另加 9–26ms 传输开销）；供给未完成时返回 `state:"provisioning"`（后台同进程续跑），终态在 `xc_overview({view:"team"})` 同名成员行与创建者邮箱可见；member-stop 先提交 removed/回池/停员证据，首次通知直接追加、不读收件箱，仅补发严格读箱并按预分配消息号判重，`noticeDelivery` 区分 complete/repaired/unknown；补发读箱失败返回 `notice_delivery_failed{committed:true,deliveryUnknown:true}`，旧 lead 写入的停员事实不会由新 lead 自动补发；停员收尾只向原停员会话分批展示，`guardAt` 仅为 stdout 写成功回执、不是宿主展示确认，回执落盘前中断可下次 Stop 重放（至少一次恢复）；会话仍有活跃成员身份时说明活跃身份照常可用，停用说明只点名已停用成员身份，均不把停员收尾消息指向 `xc_read` |
| `xc_review({action, axis, ids, id, ttlMs, note})` | 入站审阅（队内/跨会话两轴隔离区；省略 `ids` 只处理所选轴全部，显式 `ids:[]` 零操作零审计；`axis:"approval"` 用于转办审批，approve 仅现任 lead；pending/无结果辞谢可 deny，撤销有效批准仅现任 lead；已回答请求不重开；工具轨只写本请求专属审批路径，旧自定义路径只读）；队内 held 的 list/accept/discard 响应一律遮蔽持久回复摘录与旧 `tool_request` 正文，accept/discard 移动原消息、批准后门后读取仍保留原文；待批清单以 `approvalPathStatus`、`approvable`/`bindingReason` 披露旧路径与可批性，审批路径须为状态根严格子路径，状态根自身与目录非法；规范路径被目录占用仍标 `approvalPathCanonical:true`，非法形状标 `false` 且不读文件，approve 均为 `invalid_approval_path`；再次 deny 可覆盖审批文件、裁决人/时刻/批注与回执，提交须实际迁移，恢复按磁盘裁决核对；审批前台账读取失败写审计并返回 `approval_ledger_unavailable`，写审批文件前退出；标准审批文件只有 `ENOENT` 视为缺失，其他读取失败标 `approval_file_unreadable`/`approval file unreadable` 且裁决零写入，清单披露 `approvalPathStatus:"unreadable"`；批准在慢绑定后重算剩余窗，回执迁移与台账终态合并提交，写文件前关窗无本次审批文件、台账、回执或审批审计写入；文件已写、台账提交前关窗带 `approvalFileWritten:true`/`ledgerPendingRecovery:true` 且台账未变；台账提交后、通知前关窗带 `decisionCommitted:true`/`notificationPending:true`，不补发成功批准回执；显式 TTL 按原裁决时刻规范化恢复，批准过期后不补发成功批准回执；审批文件写入后台账未确认返回 `approval_half_committed`，恢复存储后按磁盘事实重试；旧路径只读一次，不可读分别指引存储恢复或文件轨修复；清扫按 Windows 大小写不敏感的扩展名与规范化身份保护非终态显式/隐含审批路径与终态标准审批文件，并核对实际文件名和台账内容，无法确定归属时跳过本轮审批删除，统一适用保留期；台账状态按 `ToolRequestState` 集合校验，非法状态视为不可读，审批写文件前检查允许迁移状态；半提交恢复仅对同一动作/裁决人/批注/工具/原始期限相符的磁盘裁决复用 `decidedAt`/`expiresAt` 补账，不重写审批文件，越窗或已过期均拒绝续批；任何 unreadable/损坏台账都跳过全部审批删除，坏终态时间不删除；队内 held 的 null 可选时间章按未设置处理，坏行审计不复制原文；批准入口缺绑定、绑定不符或不安全工具标识需重发，回读 reason 用带空格文案，拒绝入口不要求绑定；不安全标识零写入；队内 list 最多等待团队锁 15 秒，超时只标记 team 轴不可用 |
| `xc_doctor` | 缺省只读体检（插件版本、运行时、zcode 路径探测线索、只读容量采样与 `hooks` 观测，不写缓存）；`action:"prune-preview"` 只读预览清理、`action:"secret-scan"` 只读扫描状态根与 peer 根凭据形状（跳过 `node_modules`、`.git`、`dist`，最多 5000 个文件、64 MiB，单文件 2 MiB），两者均不写盘、不审计、不发消息、不唤醒；`action:"repair-team"` 是显式写入动作，修复重复成员键并保全残损文件，不是体检只读面。secret-scan 命中与跳过项均带 `root`（state/peer），返回相对路径、行列、规则号与首命中打码预览（仅保留命中前上下文）；所有路径独立保守遮蔽并对已检出值同值遮蔽；缺失、相对、不可读、超限与排除项均披露，状态根异常或扫描不完整时 `ok:false` |

所有工具做硬校验而非仅靠提示词纪律：未注册连接拒绝、目标必须在册、任务状态机非法转移拒绝、过期凭证硬拒、completed 缺证据拒收、证据必须是工作区内真实存在的**普通文件**且 sha256 与工具现算值一致、保留名注册拒绝、花名严格文法（全角/同形/路径符等会被静默归一到碰撞键的写法一律拒绝）、派单指定了受领人时仅限该受领人认领（not_assignee）；回池任务的受领指定一并清除，进入共享待领池；重复派发幂等去重。协议纪律（派发必须写验收标准、等待让位不轮询、认领失败不重试）由 `crosschat` 技能承载，随安装自动进入会话。

**证据门**（`xc_report` 的 `evidence`）：每条 = 工作区内一个真实普通文件 + 工具现算的 sha256 + 可选一句话摘要（`note`）。三道硬闸：路径越出工作区 → `evidence_path_outside_workspace`；不是普通文件（目录/设备文件）→ `evidence_not_a_file`；不存在/不可读 → `evidence_file_missing`。`sha256` 可省略（由工具现算后落库，回执随带）；**带了就必须与文件内容一致**（hex 大小写不敏感），否则整单拒绝 `evidence_checksum_mismatch`。`note` 可省略（按空串入库），控制字符入库前清洗为空格、长度钳 500 字符。

**重复派发幂等**（`xc_dispatch`）：去重键 = `(收方成员键, 任务票文本)` ∧ 该派发信封**未被读过** ∧ 仍是现行信封——**不含发送方**。同一张票、同一个收方、还没被读走，就算重复派发：不建新单，返回既有 `taskId` 与 `delivered:"duplicate"`，并在 payload 披露 `duplicateKey`（`to=<收方>|ticket=<票面 sha256 前 16 hex>`）与 `originalCreatedBy`（首派方，可能是别人）。收方已读旧票、或票面（标题/内容/验收标准）不同 → 过第一层；再看任务板上有没有同一张票的活任务（pending/claimed/in_progress，blocked 不计）：有则缺省拒绝 duplicate_active_task，确需第二张时带 force:true（只越这一层，不越未读信封层）。键的完整定义见 [docs/PROTOCOL.md](docs/PROTOCOL.md) §4。

**派单目标生命周期闸**（`xc_dispatch`，v0.7.2 C8-B3）：`to` 指向已停机（`xc_team member-stop`，state=removed）成员时**显式拒绝** `member_removed`——不建单、不投递（否则任务永久搁浅：他人 `not_assignee`、停机成员无法认领、pending 不在僵尸清扫域、创建者无回执），文案指引改派活成员或 lead 的 `xc_team member-add` 幂等重供给，审计落 `dispatch-refused`。详见 [docs/PROTOCOL.md](docs/PROTOCOL.md) §4.3。

## 配置项参考（插件设置）

完整 env 表（含仅代码读取的演练变量与默认值/关闭方式/读取文件，`XC_STALL_MINUTES` / `XC_MEM_*` / `XC_TURN_UNCLOSED_MINUTES` / `XC_DEAD_RETENTION_DAYS` 等）见 [docs/PROTOCOL.md](docs/PROTOCOL.md) §9。队内协作状态都在工作区 `.crosschat/` 下（peer 轴状态在机器全局注册表，默认插件数据目录下 `peers/`）。常用项：

| 配置 | 默认 | 说明 |
|---|---|---|
| `wake_enabled` | `false` | 推送唤醒总开关（**交互会话**口径）。引擎供给成员免开关；交互式主控在 file/env 均未设时默认只唤醒须处理消息（`interactive-lead`），显式 false 优先，非主控默认仍关闭。开启后派发/回传/告警在目标空闲时用无头回合唤醒（失败回落邮箱） |
| `zcode_exe` / `zcode_cjs` | 空 | 留空 = 自动探测本机安装；显式配置后严格校验，无效即报错不静默回落 |
| `max_members` | `8` | 活成员上限（lead、failed、removed 不计）。触顶时报错 `team_at_member_cap`，payload 分报 `activeMembers`（当前活成员数）与 `activeAfterAdd`（本次写入后的数目） |
| `member_model` / `member_provider` / `member_reasoning` | 空 / 空 / 留空 | 新建成员会话的模型与推理档位（`member_reasoning` 进程级 env 不生效——由插件设置经 manifest 注入，见「lead-成员团队自动开工」节生效口径） |
| `member_bootstrap_timeout_ms` | `300000` | 建员等待欢迎回合上限（毫秒）。超时判据随 provisioning 记录落盘（deadline=本值+60s 宽限）：lead 的 MCP server 中途死亡也不会让成员永久卡 provisioning——后续 `xc_team member-add` 调用或任一存活会话的回合钩子把过期记录清扫为 failed（审计 `member-provision-timeout`、名额释放、同名重试干净接管）。高级 env `XC_MEMBER_ADD_SOFT_BUDGET_MS` 缺省 20000，仅控制工具返回；默认约 20 秒返回，宿主侧实测另加 9–26ms 传输开销。设得接近或超过宿主工具时限会使超时问题重现 |
| `inbound_mode` | `accept` | 队内自由消息入站裁决：accept / hold / refuse（协议帧不受影响）。仅缺省、空/空白、`unset` 或插件清单声明的完整占位符按未设置默认 accept；合法 `policy.json` 优先：没有合法策略文件时，非法环境值一律隔离；有合法策略文件时以文件为准，被覆盖的非法环境值只记审计。损坏或不可读策略文件一律隔离并审计，异常诊断只展示短安全值或码点数 |
| `stale_task_minutes` | `30` | 在途任务超时无更新且无在途唤醒 → 清扫回 pending 并给创建者 pending 回执（原因 `stale-swept`；blocked 不在清扫域）。**`0`/负数/非数字 = 回落缺省 30min**（不是立即清扫、也不是关闭清扫；想调小窗口就设正值，如 `1`） |
| `cross_session_inbound` | 空 | 跨会话入站用户层：accept / hold / refuse；与项目层/会话层取最严 |
| `peer_receive` | `on` | 跨会话接收总开关：`off` 一律拒收 |
| `hold_ttl_ms` | `43200000`（12h） | hold 件等待放行的存活时长，到期回执 `expired` |
| `messaging_dir` | 空 | 机器全局 peer 注册表根目录（留空=插件数据目录下 `peers/`） |
| `context_chars` | `200000` | 注入预算刻度（声明值；按 0.25×~4× 缩放单条/批次预算，防卡死） |

## 已知限制与威胁模型

53 条已知限制（平台缺口、威胁模型边界与「不修行为」的如实声明；第 33–40 条覆盖 mailbox、blocked/续接、回执合并、工具边界提醒、只读审计/登记清理与状态根锚，以及 evidence 分页切分与唤醒降级审计判定两条已知边界；第 41–49 条覆盖写入资源声明、工作树与检查点事实、钩子版本观测、派单补偿（同票重派、多候选与回池对账）、唤醒摘要、只读密钥扫描、无会话号钩子与原始唤醒日志边界；第 50–53 条覆盖唤醒失败块边界、不透明块、无失败日志扫描开销与清标记失败回执口径，第 15 条兼含 Stop 展示回执边界）与 v0.6 口径威胁模型见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md)（v0.9.4 起从 README 搬家：README 正文 ≤220 行预算，内容零丢失、逐条可比对）。

## 版本记录

逐版摘要（v0.5.x 起，含各版不变式声明）见 [CHANGELOG.md](CHANGELOG.md)——v0.9.4 起新版本条目只进 CHANGELOG，README 不再内联版本历史。

License: [MIT](./LICENSE)
