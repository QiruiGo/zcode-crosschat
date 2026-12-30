# PROTOCOL：zcode-crosschat 协议细则（v0.8.1）

> 本文是协议细节的唯一下沉处（主 README 只作导航，不复制正文）。
> 除特别注明外，路径与常量以 `plugin/src/core/paths.ts`、`peerdir.ts`、`budget.ts`、
> `mailbox.ts`、`types.ts`、`stall.ts`、`capacity.ts`、`archive.ts` 为准。

## 1. 状态根与磁盘布局

### 1.1 队内轴（工作区级）

状态根 = `<工作区>/.crosschat/`（`STATE_DIR_NAME`；MCP server 的 cwd 即 `ZCODE_PROJECT_DIR`）：

```
<workspace>/.crosschat/
├── registry/sessions/<sessionId>.json   ← 会话基记录（钩子写；权限档类真源）
├── registry/names.json                  ← 花名 → 绑定（含 formerNames 别名）
├── registry/wake/<nonce>.json           ← 唤醒票据
├── teams/<teamId>/team.json             ← 任务/成员/lead 真源（原子写 + .bak 镜像）
├── teams/<teamId>/team.json.bak         ← last-known-good 镜像（真源损坏时自愈源）
├── teams/<teamId>/team.json.corrupt     ← 损坏现场保全件
├── teams/<teamId>/inbox/<agentKey>.jsonl← 成员邮箱（append-only JSONL）
├── teams/<teamId>/snapshot.json         ← 观测快照（派生，可重建）
├── toolrequests/<requestId>.json        ← v0.7 C6 转办台账（发送时建，状态机真源）
├── approvals/<requestId>.json           ← v0.7 C7 审批授权文件（用户/lead 落盘；授权锚点）
├── tasks/<taskId>/journal.md            ← 任务日志（成员用文件工具写；xc_read journal scope 读）
├── checkpoints/<agentKey>/<ISO>.md      ← v0.8 交接检查点（xc_team action:"checkpoint" 服务端落盘；格式见 §14.1）
├── checkpoints/<agentKey>/.nudge        ← v0.8 检查点提醒节流标记（钩子写；内容=上次提醒 ISO 时间，滚动删除不碰它）
├── archive/<name>/journal.md            ← 成员留档日志（C4；member-stop archive 时写）
├── archive/<name>/meta.json             ← 留档元数据
├── capacity/sample.json                 ← 内存采样缓存（惰性采样，无定时器）
├── capacity/wake-deferred.json          ← v0.9.1 G-12-b 容量闸冷却记录（RED deferral 的 until 窗；转 GREEN 即删）
├── logs/wake-lifecycle-<to>-<ts>.jsonl  ← v0.9.1 G-12v3 wake-child 生命周期账（start 头行/exit 尾行；spawn 即写头行，0 字节日志不再出现）
├── locks/<name>.lock                    ← 跨进程锁（registry → team 固定加锁序）
└── logs/engine.jsonl | wake-<to>-<ts>.json
```

v0.6 起 inbox 侧不再有 `.jsonl.int` 哈希链 sidecar（防磁盘篡改机制已砍；存量 sidecar 成为无害孤儿，不再读写）。

v0.7.1（故障注-2 修复）：`registry/names.json` 不可解析/形状非法时，读写方抛**带文件绝对路径 + 恢复动作**的显式诊断（与 team.json 损坏文案同族）——`invalid names.json "<path>": <原因> — it is a rebuildable index: delete the file to reset (name bindings re-establish on the next xc_identify / xc_team member-add), or restore it from a backup`。names.json 是**可重建索引**（删文件即重置，会话记录里的 boundName 兼容兜底不受影响），不再裸抛 JSON token 错让运维猜。

### 1.2 跨会话 peer 轴（机器全局）

peer 根目录解析优先级（`peerdir.ts`）：`XC_MESSAGING_DIR` > `${ZCODE_PLUGIN_DATA}/peers` > `~/.zcode/cli/plugins/data/zcode-crosschat@dev-zcode-crosschat/peers`：

```
${ZCODE_PLUGIN_DATA}/peers/
├── sessions/<pid>.json              ← peer 注册记录（文件名即 pid）
├── keys/<pid>.<sha256(sock)>.key    ← 传输令牌发布文件
├── base/<sessionId>.json            ← 钩子写的会话基记录（档类真源）
├── inbox/<sessionId>.jsonl          ← 传输级收件箱（退化投递目标）
├── queue/<sessionId>.jsonl          ← 投递级队列（过闸后，模型可见）
├── held/<sessionId>/<msgId>.json    ← hold 隔离区
├── uservoice/<sid>.json             ← 钩子写的用户原话记录（盖章链）
├── messages/<msgId>.json            ← 消息全文 store（接收入队即幂等落盘）
└── logs/peer.jsonl                  ← 跨会话域审计
```

命名管道是传输真源（`transport/pipe.ts`）；队列/文件是投递与持久化面。

## 2. 邮箱帧白名单（队内协议帧）

具名帧 = 消息正文里带 `type` 字段的 JSON 对象。白名单（`mailbox.ts` FRAME_TYPES，未知具名帧一律拒收）：

| 帧 | 语义 |
|---|---|
| `task-assignment` | 派单（dispatch 派生） |
| `task-receipt` | 回执（claim/report 派生） |
| `idle-notification` | 成员空闲通知 |
| `unblock-notice` | 依赖解除通知 |
| `shutdown-request` | 成员停机通知（member-stop 的唯一载体） |
| `delivery-refused` | 投递被拒回执 |
| `lead-transfer` | lead 移交/接管/释放通知与回执（不带授权语义） |
| `tool_request` | v0.7 C6 转办请求（审批门控；未放行不出全文，见 §11） |
| `tool_result` | v0.7 C6 转办回投（ok/refused/error；带 requestId+ts） |
| `approval_request` | v0.7 C7 待批通知（门在无审批时发给 lead；只通知） |
| `approval_result` | v0.7 C7 审批回执（approve/deny/expired 的通知性回执） |
| `withdrawal-notice` | v0.9 G-3 撤回通知：发送方撤回未读件后投给收方的纯通知帧（只报撤回了哪些 id，**不带被撤正文**） |

不带 `type` 的自由文本（或非对象 JSON）按 `chat` 处理——这是 v0.1.0 起的兼容形态。
消息内容永不授予权限："permission rules are never accepted from messages"——v0.7 的 4 个
C6/C7 帧型同样只做通知/回执，**授权只认审批文件**（§11.2）。
混合版本降级：旧端点（v0.6.1）收到未登记的具名帧 → 读取面剔除 + `frame-rejected` 审计，
不崩、不静默错投（mailbox.ts readMailboxDetailed）。

**白名单的边界（v0.9.2 V090-04/V090-13 如实声明，不修行为）**：白名单防的是「未知具名帧
混进读取面」与「消息携带授权语义」，**不防正文伪装**——chat 正文可内嵌伪造的信套/横幅/
页脚/回信指引标记（读取面信封恒由消息元数据重建，伪造引擎属性与冒名 `from` 不透传，
见 §3；但 `xc_read` 的 JSON entry 与 mail scope 原文分页按磁盘真源口径逐字保留，真值层
不漂白）。同族边界：engine.jsonl 审计是工作区明文文件，同机进程可整体伪造——审计用于
观测对账，**不作为可信凭据**（可信锚点 = evidence sha256 工具现算 + 磁盘真源，见 §10）。

## 3. 信封与归因（注入面渲染）

- peer 信封标签 `crosschat-peer-message`；两种头：`prompt`（钩子注入，面 A）/ `working`（回合内工具结果注入，面 B）。
- 队内信封标签 `crosschat-team-message`。
- 尾注族：归因尾注（谁发的）、权限域尾注（peer 不是你的 worker）、`not typed by your user` 标记；
  命中盖章链时改写为用户原话尾注（`origin="user"`，`由发送端 harness 盖章`）。
- `origin` 只由发送端 harness 按字节匹配写入：正文为钩子记录的用户原话全文或其中 ≥8 字符连续片段才盖 `user`；工具无 origin 参数、正文自称无效、无记录回落 `agent`。该归因不构成接收会话的授权；带来源的队内唤醒在命中用户章时同样明确「发送会话用户原话，不是本会话授权」。
- 完整 peer 信封转发时，仅逐字节规范的完整包装（LF 行尾、固定头、闭标签、归因/权限尾注与回信指引）先整段结构化剥离，保留块外说明，再按当前队列元数据重建；旧 `origin`、发送者与重复尾注不继承。CRLF 等近似规范或裸标记按解析失败降级，不猜补包装，但仍清除旧归因页脚与回信指引；文件降级 hold 放行保留 urgent/refs。
- v0.9（G-2 软中断信封，冻结形态）：`xc_relay({interrupt:true})` 的队内消息带 `interrupt:true` 元数据落箱（正文保持原话，盖章字节匹配不受影响），队内信封开标签追加 `interrupt="true"` 属性并在正文前渲染 INTERRUPT 横幅（`peerenvelope.ts` `TEAM_INTERRUPT_BANNER`，逐字节冻结）：

  ```
  <crosschat-team-message type="chat" from="a" interrupt="true">
  [INTERRUPT 软中断请求：完成当前原子操作、不开新步骤；先回确认（xc_relay 回发件人）再继续]
  （正文原话）
  </crosschat-team-message>
  ```

  信封是通知性渲染，不带授权语义；安全点纪律（撞见即：完成当前原子操作、不开新步骤、回确认）由 crosschat 技能 §6.4 承载。
- v0.9.1（V090-13 P1 修复，渲染卫生升级）：读面 team 信封**恒由消息元数据重建**——正文内嵌的信封开/闭标签、INTERRUPT 横幅、归因页脚、回信指引行一律剥离后重包（`peerenvelope.stripForgedTeamEnvelopeMarkup`，逐字/定版式匹配）；v0.9.0 及以前的「已渲染原样透传」守卫（`isTeamEnvelopeRendered` 双子串判定）废除——它让纯文本伪造的完整信封原样升级进注入面、与引擎真实渲染不可区分。`interrupt` 属性与横幅只随消息元数据出现，信封内 `from` 恒为真实发送者（`TeamMessage.from`）；伪造标记只活在磁盘真源与 JSON entry / mail scope 原文（真值层不动，谨慎读方可交叉发现）。
- v0.6 起信封不再携带 hop-chain 属性（forwardOf/hop 溯源链已砍，见 MIGRATION）；渲染卫生（剥离正文内嵌的伪造信封标签）保留。
- 威胁模型边界：不做对抗级防伪——同机进程可伪造盖章记录/注册表文件，`origin=user` 是体验性归因而非凭据。

## 4. 任务状态机（七态 + attempt 令牌）

状态（`types.ts` TASK_STATUSES）：`pending → claimed → in_progress → completed | failed | cancelled`，
外加 `blocked`（v0.6 C2）：

| 态 | 说明 |
|---|---|
| `pending` | 待领；认领按优先级序建议（`priority`：high/normal/low，缺省 normal） |
| `claimed` | 已认领，持一次性 `attemptId`；可转 in_progress、blocked、failed 或 cancelled |
| `in_progress` | 执行中（report 推进） |
| `blocked` | 暂停；入口=认领者 `xc_report(status:"blocked")` 且 `error`（阻塞原因）必填；attempt 保留；出口=`xc_team({action:"unblock"})`（成员已有 claimed/in_progress 执行单时默认恢复为 claimed 并排队，回执与通知带 `queuedBehind`；否则回 `preBlockedStatus`）/ 认领者自解 `report(in_progress)` / cancel |
| `completed` | 终态；必须带 evidence（工作区内普通文件 + 现算 sha256 + 可选摘要） |
| `failed` | 终态；依赖闭包内 pending 下游自动解除（置 cancelled + 回执创建者） |
| `cancelled` | 终态（cancel 或依赖解除联动） |

集合口径：`OPEN_TASK_STATUSES = {claimed, in_progress, blocked}`（单开槽位；blocked 有属主不可他领）；
`TERMINAL = {completed, failed, cancelled}`；`SWEEPABLE = {claimed, in_progress}`——**blocked 不进僵尸清扫**（合法暂停不得被误回收）。v0.10.10 起单执行槽不再对解除恢复与显式启动设防：成员已有执行单时解除默认回到 claimed 并排队，成员可显式 `xc_report(in_progress)` 并行推进；`xc_claim` 的认领闸不变，插件不做冲突检测。
attempt 令牌：claim 时铸造一次性 attemptId，report 不匹配即硬拒；接管/停机经 `revokeAttempt` 回池并回执创建者。
`priority` 只影响呈现与取单建议顺序，**不做抢占**——claim 始终是显式 taskId。

### 4.1 证据门（`xc_report` 的 `evidence`，v0.7.1 边界-7/边界-8）

每条证据 = 工作区内一个**真实普通文件** + 工具现算的 sha256 + 可选一句话摘要。三道硬闸（整单拒绝，真源不动、终态回执不发）：

| 条件 | 错误码 |
|---|---|
| resolve 后路径越出工作区（`../` 穿越、绝对路径、同前缀兄弟目录） | `evidence_path_outside_workspace` |
| 不是普通文件（目录 / 设备文件 / 套接字） | `evidence_not_a_file` |
| 不存在或不可读 | `evidence_file_missing` |

sha256：**可省略**（省略或显式 `null` = 未声明，工具现算后落库，回执随带）；**带了就必须与文件内容一致**（hex 大小写不敏感、首尾空白忽略），否则 `evidence_checksum_mismatch`（payload 带 `claimed`/`computed`）。报告回执 payload 以 `evidenceSha256:[{path,sha256}]` 披露现算值——DEMO §2 的「读回执 → 与文件核对一致」按此完成。
`note`：**可选**，省略按空串入库；控制字符（C0/DEL）入库前一律清洗为空格，长度钳 500 字符。

### 4.2 重复派发幂等键（v0.7.1 规模压-B3）

`xc_dispatch` 的去重键（单一事实源 `dispatchDedupKey`，`mcp/tools-tasks.ts`）：

```
duplicateKey = (to 成员键, 任务票文本) ∧ 该派发信封未被读过(readAt 缺省) ∧ isCurrentMail(team, m)
```

- **不含发送方**：两个会话把同一张票派给同一收方，第二个不再建单，返回既有 `taskId` + `delivered:"duplicate"`。
- **不含 taskId / attempt 快照**：新 taskId 不可预知；发送方当前在途任务的快照只作 `source*` 字段透传，不进键。
- 回执披露 `duplicateKey`（`to=<收方>|ticket=<票面 sha256 前 16 hex>`）与 `originalCreatedBy`（首派方，命中他人派单时据此看出「这一单已经有人派过」）。
- 信封幂等层：收方已读走旧票、或票面（标题/内容/验收标准）不同 → 不再命中未读信封；但仍先过待落恢复层（同票有 `dispatchDelivery:"pending"` 候选时补落或报多候选歧义），再进入任务板查重层；任务板上同票活任务（pending/claimed/in_progress，blocked 不计）仍缺省拒绝 `duplicate_active_task`，确需第二张时 `force:true` 只越过这一层。三层都不能绕过，不能据此直接建新单。

### 4.3 派单目标生命周期闸（v0.7.2 C8-B3 修复）

`xc_dispatch` 的 `to` 除会籍存在性（`not_a_member`）外，还过一道**生命周期**闸：目标成员 `state === 'removed'`（`xc_team member-stop` 已留档 + 回池其开放任务）→ 显式拒绝 `member_removed`（**不建单、不投递**），payload/文案指引两条恢复动作（改派活成员 / lead 的 `xc_team member-add` 幂等重供给），并落 engine.jsonl `dispatch-refused` 审计。理由：removed 成员的 pending 派单会永久搁浅——他人 claim 得 `not_assignee`、停机成员自身无法认领、pending 不在 `SWEEPABLE` 清扫域、创建者无任何回执（红队 c8b3 实测）。`provisioning`/`failed`/`ready` 目标不受本闸影响（fail-closed 只针对已停机）。

### 4.4 写入资源声明（writeKeys，v0.10.13）

`xc_dispatch` 的可选 `writeKeys` 是字符串数组：最多 32 项，每项去除首尾空白后 1–160 字符，拒控制字符与根键（`/`、`\`），按去重后的原键保存；空数组按未提供。两层错误契约：schema 只拦非字符串；项数超限、空串、控制字符与根键由业务校验整单拒绝 `invalid_write_keys`，两种拒绝均零任务板写入。声明只用于提示，不拦派单、不加锁、不授权。

参与比较的开放状态为 `pending` / `claimed` / `in_progress` / `blocked`；终态不参与。比较键按路径段归一化：忽略大小写、统一斜杠、忽略末尾斜杠，且必须整段相等（`a/b` 不匹配 `a/bc`）；目录声明覆盖其下文件，如 `docs` 覆盖 `docs/index.md`。两任务间存在直接或传递依赖时记 `ordered`，否则记 `overlap`。

派单回执以 `writeOverlap:[{key,withTask,relation}]` 披露本次任务与其他开放任务的交叠，最多 32 条，超出计 `writeOverlapOmitted`；未声明派单不扫描、不计算，任务板写入优先于交叠预算。同一收方、同一票文本的重复派发若声明不同，返回既有任务并披露 `declarationMismatch:true`，不建新单、不覆盖原声明。团队视图输出 `writeConflicts:[{key,relation,taskIds,taskIdsOmitted,pairs,pairsOmitted}]` 与 `undeclaredCount`，两者只统计开放状态；`pairs` 保留真实任务对，`taskIds` 最多 8、`pairs` 最多 64，组内任务号不代表两两交叠，两个省略数分别披露。`undeclaredCount` 是缺声明或声明损坏的开放任务数。交叠匹配按规范化的资源键与任务对共同去重，结果与任务遍历顺序无关；一方路径覆盖另一方时统一报告祖先一方声明的键，只有路径相同而拼写不同时才按较短者、同长按字典序选择，因此同一声明集合可能比旧版多报先前被遍历顺序吞掉的祖先目录键；计算只保留当前任务的局部去重状态并累计真实对数，`pairs` 最多 64、`taskIds` 最多 8，省略数不受展示上限影响。派单交叠在锁外基于不可变快照派生；失败时回执附 `writeOverlapWarning:"write overlap unavailable"` 与文本 `WARNING write overlap unavailable`，派生失败不改变已提交的任务、声明与投递事实。旧数据与损坏声明一律按未声明，不猜补、不迁移。

## 5. 停滞检测（C5）与容量水位（C3）

- 停滞：`lastProgress` 超 `XC_STALL_MINUTES`（缺省 120 分钟）的任务在 `xc_overview` 标 `stalled` 并附建议（催/转交/取消）。v0.8.1 C4-F2 起 0/负数/非数字不再静默回落：回落内置缺省 120min 并附 WARNING + payload `stalledThresholdFallback:true`（与 §12 的 offline 家族同款两级披露）。
- 容量采样（无定时器，按调用面惰性采样）：`xc_overview` 的 team/panel 视图读写 `capacity/sample.json` 派生缓存，最小间隔 `XC_MEM_SAMPLE_MIN_MS` 缺省 60s；status 视图只读磁盘缓存、不写且不进进程内窗口。`xc_doctor` 缺省体检与 `xc_team checkpoint` 的只读容量采样全程不写磁盘缓存；`xc_read(scope:"handoff")` 的工作树事实只读，其容量采样也不落盘。同进程窗口内复用上一次的内存样本，只刷新设备水位；跨进程或出窗后先读磁盘缓存，磁盘缓存缺失或过期时才完整采样。
  设备水位 `os.totalmem/freemem` + ZCode 进程树 working set（CIM 采样）。窗口期内回缓存，但缓存样本的**设备水位字段与 `os.freemem()` 实时交叉复核**（一次系统调用）——缓存只省进程树（CIM）采样成本，不为伪造/陈新缓存制造最长一个窗口（缺省 60s）的虚假读数（v0.7.2 修复）。
- 预警规则（三条，任一命中即标红，`violated` 逐条给出明细）：
  1. `watermark`：可用内存 < `XC_MEM_WARN_WATERMARK`（缺省 0.15；合法域 **(0,1)**——v0.8.1 C4-O1 起越界值（0/负数/≥1/非数字）不静默按缺省判定：回落内置缺省 0.15 并附 WARNING + capacity payload `memWarnWatermarkFallback:true`，与 offline/stall 家族同款两级披露）；
  2. `session-limit`：headless 回合树单进程 working set > `XC_MEM_SESSION_LIMIT_BYTES`（缺省 800MB）；
  3. `turn-concurrency`：并发 headless 回合数 × `XC_TURN_ESTIMATE_BYTES`（单回合瞬时占用预估，缺省 1.5GB）> 当前可用内存（建议减少并发回合或让成员休眠）。
  CIM 不可用时降级为只报 os 水位 + `degraded:"cim-unavailable"`，进程类规则（2/3）无数据不评、不虚报。
- 压缩联动（C9，**建议级非拦截级**）：verdict 标红时 `formatCapacityLines` 追加固定 `compress-advice` 建议行——先按 longtask checklist 落 journal（`.crosschat/tasks/<taskId>/journal.md`）再接受压缩；lead 可 `xc_relay` 要求目标先 `xc_report(status:"in_progress")` 附 journal 路径。平台无宿主压缩钩子接口，插件不能拦截压缩；触发面 v0.10.1 起有了——lead 可对空闲引擎成员发起 `xc_team({action:"compact"})` 代压（§17），交互式会话与进行中回合仍不可压；team/panel 两视图都经 `capacityMount`，改一处两处生效。
- **spawn 前容量闸（v0.9.1 G-12-b）**：预警不再只停在展示面——`attemptWake` 在 `createWakeNonce` 之前读同一份 verdict（`judgeCapacity` 任一规则命中 ∨ 边际预估 `XC_TURN_ESTIMATE_BYTES` > `freeBytes`），命中即**不 spawn**、`delivered:"mailbox"` + `wake-deferred{reason:"capacity-red"}` + 冷却窗（`XC_MEM_WAKE_COOLDOWN_MS` 缺省 120s；`XC_MEM_WAKE_GATE=off` 关闸），sessionNotFound 自动重试前复检同一道闸。闸只挡唤醒不拦 pull——消息照常落邮箱，收方自己的回合随时可读（§2.5 mailbox 行兜底不变）；判据、冷却记录与冻结键集见 §15.2。

### 5.1 建员 provisioning 超时（v0.7.1，故障注-1 修复）

超时判据**落盘**：`member-add` Phase 1 写 provisioning 记录时一并写 `provisionDeadlineAt = provisionedAt + XC_MEMBER_BOOTSTRAP_TIMEOUT_MS + 60s 宽限`（`core/teamstate.ts` 的 `provisionStaleAfterMs` 为单一事实源，与 §6.4 幂等重供给的停滞口径同值）。超时不再只存在于 lead MCP server 进程的内存里——server 中途死亡时成员不再永久卡 provisioning（旧形态：无回执、无审计、还占成员名额）。

清扫（两入口，都置 `state=failed` + error 并落审计 `member-provision-timeout`）：
- **工具面**：任一 `xc_team({action:"member-add"})` 的 Phase 1（团队锁内）清扫全部过期记录；同名重试随后干净接管（§6.4），成功载荷披露 `recovered:"provision-timeout"`。
- **钩子面**：任一存活会话的 UserPromptSubmit 回合（`hooks/shared.ts` 的 `sweepStaleProvisioning`，团队锁 2s 预算内 best-effort，锁忙跳过下回合再扫）。

存量记录（无 `provisionDeadlineAt` 字段）按 `provisionedAt/joinedAt + 同一口径`现算兜底；钩子进程无 userConfig env，用内置默认 300s + 60s 宽限（保守方向）。

**v0.10.3 软预算与后台续跑**：可选高级 env `XC_MEMBER_ADD_SOFT_BUDGET_MS` 缺省 20000ms，从工具入口开始计时（包含 team 锁等待）；非数字或小于 1000 回落缺省，不设上限。默认约 20 秒返回，宿主侧实测另加 9–26ms 传输开销。它只控制工具返回，不取消供给、不缩短上面的 300 秒欢迎回合上限，也不改 15 分钟 wake nonce 在途窗；设得接近或超过宿主工具时限会使超时问题重现。供给已完成则返回既有最终结果，否则返回 `ok:true` 的 `{name,state:"provisioning",startedAt,deadline,resultLocation}`（deadline 是 Phase 1 的 `provisionDeadlineAt`，不是软预算截止时刻）；锁等待耗尽仍按既有 busy 回执返回。Phase 2–4 与失败收尾由同 MCP server 进程内的后台 runner 执行，不绑定本次工具调用生命周期；server 进程被杀后仍由 provisioning 超时清扫兜底。供给中的同名 member-add 返回当前状态并带 `alreadyProvisioning:true`，不启动第二次供给。被取代的供给回合收尾不投递 failed 回执、不回池，只记审计。欢迎票据携带 `provisionAttemptId`；注册路径在 registry→team 锁内复核成员仍为 provisioning 且 attempt 一致，被取代的供给回合晚到的注册会被拒绝。

## 6. 跨会话投递回执

**v0.10.3 member-add 终态回执**：Phase 1 为每次供给生成 `provisionAttemptId` 落在成员行。后台 runner 在 Phase 3 写回前复核该 attempt id；若已被超时清扫或同名新供给取代，只落 `member-add-superseded{sessionId,attemptId,currentAttemptId}`，不写 ready、不翻平、不回池，也不投递 failed 回执。每次尝试的成功、失败两种结局各给创建者邮箱投递恰一条 `from:"engine"` 的普通消息（不 urgent、不带投递租约、不唤醒、不插队；创建者无法确定时不投），正文是可解析 JSON：`{type:"member-provision-receipt",teamId,name,state:"ready"|"failed",at,sessionId?|error?}`。它是邮箱通知，不是新增协议帧；压缩窗口补醒与 pending 审计的 `messageIds` 资格筛选排除该规范形状的供给终态回执，普通新到消息不受影响。`xc_overview({view:"team"})` 的文本与 `payload.members[]` 同步显示同名成员的 `provisioning → ready|failed`，failed 带 error；`resultLocation` 指向该成员行与创建者邮箱。

`xc_relay` 对 peer 轴的线上状态帧回执（`PeerStatusReceipt`）：`delivered | held | denied | refused | dropped | expired`。发送侧另有 `pending`（文件降级，见 §22.2）：表示已落接收方传输收件箱、本次未唤醒，待收方下次收件按入站策略接入，不是 `delivered`。
非送达终态（dropped/expired/refused/denied）在摘要行如实改口为「未投递」并附原因与恢复动作——不自称「已投递」。
`held` 件进隔离区待 `xc_review({axis:"peer"})` 放行；`expired` 为 hold 超 `XC_HOLD_TTL_MS`（缺省 12h）到期。
`xc_review` 的 accept/discard 省略 `ids` 才表示**所选轴全部**，显式 `ids:[]` 零操作、零审计；未选轴不调用修改服务。队内 list 在团队锁内读取前后核对当前成员与 sessionId，同名重供给后旧连接得 `identity_stale`，不返回新持有者 held 正文；peer 轴独立。摘要区分未选与不可用轴。

**detail 透出（v0.7.1 规模压-B1）**：接收方在管道 `status` 帧里回的 `detail`（入队闸丢弃原因 + 恢复动作，`admissionDropDetail`）由 `xc_relay` 原样透进 payload `detail` 与摘要行（`未投递原因与恢复动作：…`），并写入 `peer-sent` / `relay-peer` 审计。四种丢弃原因的恢复动作：

| reason | 恢复动作 |
|---|---|
| `queue-full` | 收方待投递队列已达上限（`XC_PEER_MAX_QUEUE_DEPTH`，缺省 1024）——让收方 `xc_read({scope:"peer"})` 排空，或稍后重试 |
| `rate-limited` | 每发送方 30 条/10s 限速——放慢发送（约 5s 一条）后重试 |
| `duplicate` | 该 msgId 已在去重窗口内被接收——无需重试 |
| `loop-depth` | 转发链深度超限——不要继续转发这一条 |

读取面错误（v0.7.1，故障注-3 修复）：`xc_read({scope:"peer-msg"})` 查找落空时先分辨「从没收到」与「存储损坏」——`messages/<msgId>.json` 存在但不可解析/缺 text → 显式 `message_corrupt`（附文件路径 + 恢复动作：删/修该文件清障、重发得新 msgId；消息未消费时 queue/inbox/held 兜底仍可读回原文），不再把存储损坏误述成 `unknown msgId`（恢复路径阻断）。peer 审计落 `peer-msg-read-corrupt`。

坏行披露（v0.7.1，故障注-4 修复）：`xc_read({scope:"peer"})` 排空时跳过的队列坏行（不可解析/形状非法）随响应披露 `malformedLines` 计数（摘要行同步提示），与队内 inbox 的 `malformedLines`、held 审阅面的 `corrupted` 三方口径一致；peer 审计落 `peer-queue-malformed`。无坏行时不带该键（响应形状不变）。

## 7. urgent 优先队列与软中断（C1 / v0.9 G-2）

`xc_relay({urgent:true})`：统一优先级为 interrupt/steer → urgent → 普通消息；urgent 排在
interrupt/steer 之下、所有普通未读之前（队内邮箱与 peer 队列的紧急档同一规则），并尽力推送
一次 wake。离线目标由 wake 回合响应并复述 urgent 标记。urgent 只提高优先级、
不扩大权限，说明写在 urgent 唤醒的行动行；队内唤醒只要带来源就注明发送者与「不是本会话授权」，
命中用户章时明确「发送会话用户原话，不是本会话授权」，无来源的引擎通知保持中性。非 urgent
消息保留来源归因，但不带 urgent 横幅。sessionNotFound 自动重试仍恰一次；重放前
复验消息仍属目标、未撤、未作废、未读、租约已释放、仍现行且正文未变，失效时只记
`wake-retry-skipped{reason:"message-not-deliverable"}`，不重投旧正文。

**软中断（v0.9 G-2）**：`interrupt:true` 蕴含 urgent（置顶语义不变），并给队内消息写
`interrupt:true` 元数据落箱——正文保持原话（uservoice 盖章字节匹配不受影响），读取面信封按
§3 冻结形态渲染 INTERRUPT 横幅。宿主仍无回合中注入原语（E1 平台事实），不做任何 stop→send
尝试；收方在下一回合 inbox-check 撞见 INTERRUPT 信封后按安全点纪律处理（crosschat 技能
§6.4：完成当前原子操作、不开新步骤、回确认）。payload interrupt 块键集冻结：

```json
{"requested":true,"result":"deferred-next-turn","reason":"<E1 固定文案>","envelope":"team-inbox"}
```

`envelope` 仅在队内轴消息真实落箱（mailbox/wake 路径）时出现；held/duplicate 不带
（未进可读邮箱 / 重复的是既有消息）。`result` 恒为
`deferred-next-turn`——如实口径：打断的不是当前回合，是「下一回合必读 + 安全点自检」。

**peer 轴 interrupt 的如实回报（v0.9.2 V090-12 C 域）**：管道 MsgFrame 白名单冻结（v0.9
不动 wire），peer 收方**看不到任何 INTERRUPT 痕迹**（不渲染信封、不渲染横幅；文件退化件
仅带 urgent 排序）。payload 必须把这件事说清——peer 路径 interrupt 块键集冻结：

```json
{"requested":true,"result":"deferred-next-turn","reason":"<E1 固定文案>","envelope":"none","note":"<peer 轴无痕迹说明>"}
```

**去重键纳入优先级差异（v0.9.2 V090-12 C 域）**：`findDuplicateMail` 命中后，若既有件与
本次发送的 `urgent`/`interrupt` 标记不同，**不判 duplicate**——同文后发 interrupt 必须真达
收方（软中断信封不被 dedup 吞掉）、urgent 重发必须插队（否则 urgent 标记丢在旧件上）；
优先级相同才去重（防误触双发）。实现在 `mcp/tools-relay.ts` 发送路径（不动
`engine/wake.ts` 的键函数）。

**平台缺口如实声明（G-1）**：回合中注入（注入的指令在当前回合下一个工具调用边界被消费）
是宿主层能力，插件无原语、v0.9 不做——软中断信封 + 安全点纪律已是插件侧可达上界；建议另走
平台反馈渠道。

### 7.1 撤回未读消息（v0.9 G-3，仅队内轴）

`xc_relay({to:"<成员名>", withdrawMessageIds:["<messageId>", …]})` 撤回**自己发给该目标且仍未读**
的消息。语义（整单原子）：

- 可撤判据（判定次序 not_found → foreign → notice → read → discarded → unread）：消息在收方邮箱、
  `from === 发送者`、**非 withdrawal-notice 帧**、`readAt` 缺省、`discardedAt` 缺省；逐条状态随
  响应 `items` 披露。
- **通知帧不可撤（v0.9.2 V090-10 P2 修复）**：`withdrawal-notice` 帧是撤回对账的锚点（收方靠它
  知道哪些 id 被撤、原消息已不可见），结构性排除在可撤集外——v0.9.0~v0.9.1 通知帧满足全部撤回
  判据，发送者可链式撤回通知，收方最终只剩内容=上一条通知 id 的孤儿通知、原始被撤 ids 永久不可见，
  §7.1 对账契约被架空。现在撤通知 → `withdraw_rejected`（items 状态 `notice`），锚点保留。
- 全部可撤 → 整行删除（`mailbox.deleteMailboxMessages`，坏行/空行逐字节保留，原子提交）+
  给收方追加一条 `withdrawal-notice` 通知帧（**不带被撤正文**）+ engine 事件 `message-withdrawn`
  + 尽力唤醒（不带 urgent——撤回本身不是插队请求）。
- 任一件不可撤 → `withdraw_rejected` 整单拒绝：一个字节不动，`items` 逐条报状态
  （审计 `message-withdraw-rejected`）。
- 撤回模式与 `msg`/`urgent`/`interrupt`/`summary`/`sourceTaskId`/`sourceAttemptId` 互斥（冲突
  参数显式拒绝 `withdraw_exclusive_params`）；`msg` 仅在撤回模式下可省略；peer 轴显式拒收
  （`withdraw_peer_axis_unsupported`）。
- 如实边界：撤回不追回「已在途唤醒票据里携带的正文」——wake prompt 由票据原样携带正文，
  已在途的唤醒回合可能仍展示被撤正文（收方按 withdrawal-notice 对账）。
- **通知无频控（v0.9.2 V090-14 如实声明，不修行为）**：每次成功撤回各投一条
  `withdrawal-notice`，通知帧不受入站限速/频控约束——失误或恶意成员可制造通知噪音；
  但每条通知都必须对应真实撤回的未读件（无消息即无通知），且通知帧自身不可撤（见上），
  对账锚点不会被噪音消灭。

通知帧、响应与审计的键集冻结（值为占位；契约测试按 `Object.keys` 对拍）：

```json
{"type":"withdrawal-notice","withdrawnMessageIds":["<messageId>"],"withdrawnCount":1,"ts":0}
```

```json
{"withdrawn":["<messageId>"],"withdrawnCount":1,"noticeMessageId":"<messageId>","to":"<成员名>","delivered":"mailbox"}
```

```json
{"error":"withdraw_rejected","to":"<成员名>","items":[{"messageId":"<messageId>","status":"unread"}],"message":"<拒绝原因>"}
```

```json
{"event":"message-withdrawn","teamId":"default","from":"a","to":"b","messageIds":["<messageId>"],"count":1,"noticeMessageId":"<messageId>"}
```

`items[].status` 取值域冻结：`unread`（可撤）/ `read`（已读）/ `not_found`（收方邮箱无此 id，
含已撤）/ `foreign`（不是发送者发的）/ `discarded`（已作废）/ `notice`（withdrawal-notice 帧，
v0.9.2 起结构性不可撤）。成功响应 `delivered` ∈ `wake|mailbox`（尽力唤醒，同普通消息）。

### 7.2 steer 硬插队（v0.9.8 起）

**请求**：`xc_relay({to, msg, steer:true})` 的可选参数 `steer:true`（0 新增工具）——仅**队内轴**
（peer 轴显式拒 `steer_peer_axis_unsupported`）、仅以**引擎供给成员**为目标、仅 **lead 或用户**
（`origin=user` 盖章）可发；成员互发一律拒 `steer_not_authorized`（审计 `steer-rejected`，
软中断 `interrupt:true` 仍允许）。语义 = 「杀回合再续」而不是向运行中的回合注入：目标有活唤醒
回合时先请求优雅终止（`taskkill` 无 `/F`，`XC_STEER_GRACE_MS` 缺省 8s；仍在运行时带 `/T`
强杀整棵进程树），随即 `--resume` 起新回合、纠偏正文作新回合首条指令。纠偏正文上限为 2KB，
超长会被截断并附 `…[truncated]` 标记，调用方侧无提示；调用方应把 taskId 或 journal 指针随纠偏一并带上，避免成员只拿到不完整指令。
优雅请求被系统拒绝时
可直接强杀，不保证完整宽限期；目标空闲
→ 不终止，纠偏随本次投递送达、收方下回合生效；**被中止回合一刻没落盘的进度可能丢**（回执与
人可读行如实披露）。

**回执**：steer 请求时 payload 的 `interrupt` 块改带 **steer 三态**（与普通 interrupt 的
`{requested,result,reason,envelope}` 形状不同；值为占位）：

```json
{"requested":true,"result":"preempted","reason":"<为何抢占/为何未抢占>","stopped":{"pid":1234,"graceful":true,"waitedMs":8000,"tree":[1234,5678],"treeSurvivors":[]},"turn":{"nonce":"<nonce>","startConfirmed":true}}
```

- `result` 三态：`preempted`（已终止并重开）/ `deferred-next-turn`（未执行终止——目标空闲、
  重复投递、C6/C7 帧禁唤醒、目标无 sessionId、入站 hold 等，纠偏改随投递走下一回合）/
  `unsupported`（目标是交互式会话等插件无法终止的形态——降级为软中断语义，请人工 Esc）；
- `stopped`（仅抢占成功时在场）：`{pid, graceful, waitedMs}` + v0.9.9 E1 起的 `tree`
  （被终止的进程树 pids，根在前）与 `treeSurvivors`（强杀确认后树内残存 pid，空 = 无残留）；
- `turn`（仅新回合真实发起时在场）：`{nonce, startConfirmed}`——新回合是否见到启动证据；
- **顶层别名**（v0.9.9 E3）：`preempted`（布尔，`result === "preempted"` 时为 true）与同值的
  `stopped`/`turn`——v0.9.8 起抢占结果只住在 `interrupt.*` 下，按顶层解析的调用方取不到；
  别名只在 steer 请求时出现，普通 interrupt/非 interrupt 路径形状不变。

**抢占扫描阻断与对象复验**：普通票据扫描统一排除 `.steer-preempting.json` 抢占标记，覆盖在途判断、注册消费与投递证据采集；标记诊断只记 nonce 摘要。有效标记先按自身 `expiresAt` 有界过期，不依赖普通票据宽限窗。扫描阻断与动作授权分离：竞争者的保守扫描只回答是否阻断，有效同目标标记即使遇到 nonce 缺失、损坏、已消费或归属矛盾仍返回阻断并保留证据；该结果不证明当前操作可以终止进程。终止与启动提交前必须另行证明本操作的 marker 与票据同时匹配 team、目标、SID、原签发期限，票据未使用、未取消且阶段为 prepared；启动提交再次核验后写 committed。普通消费与生命周期头行都不能独立解除抢占，无关目标放行，无法归属的坏标记保留证据且不扩大阻断。抢占标记写失败时先作废新票、恢复前序租约并清理标记，再按邮箱降级返回，保留 `messageId`/`receiptIds`，固定子原因 `steer-target-unconfirmed: preemption-marker-write-failed`。优雅终止结束后、启动替代回合前，首次与重试均重新核对 ready、SID、加入时刻、供给时刻、供给代次与供给身份；目标已停员、换人或换代时不启动，恢复前序租约并作废新票，回执保留已经发生的旧回合终止事实。终止成功后的旧票取消结果区分 `cancelled`、`no-match`、`ownership:"transferred"` 与 `evidence-error`。取消扫描对候选旧票采用严格读取，区分缺席、读取失败、格式损坏与有效；候选读取失败或损坏最多重验一次，重验仍不确定则返回 `evidence-error` 并阻断替代启动、取消本次票据。已可证明的其他旧票仍取消，部分取消数量保留，但整体不报成功；保护接管方 committed 票。失去所有权时仅取消签发时间不晚于本操作票据的旧票。持续读取失败时旧票可能保留，但不会继续启动。

**抢占票据、尝试与启动提交**：租约全部命中后继续签票，零命中或部分命中不签票。steer 最终签票时在注册表锁→团队锁内写 `steerPreemptionStage:"prepared"`，只有本次操作启动提交才改为 `committed`；普通 SessionStart、显式注册与生命周期头行不能消费或解除 prepared 抢占。旧格式票据按原签发期限有界兼容，`steerPreemptionExpiresAt` 不因扫描方或恢复而延长。成员供给快照在签票时冻结，启动提交只接受健康主板，备份 ready 不授权启动，compact 授权也不采信备份板；同 SID 换代或换会话在签票与启动前拒绝。每次 attempt 独立拥有租约 owner、生命周期文件与补偿状态，共享统一 `WakeAttempt` 阶段；生命周期头行写失败不留下孤立退出行。终止动作之前已决定跳过的场景不终止旧 PID；若旧 PID 已终止，随后因停员、换人、正文变化或 prompt 准备失败而不启动替代回合，则属于已终止后不启动，必须保留该事实。启动前取消恢复前序租约并作废新票，取消优先于 SessionStart 回滚，`cancelledAt` 阻止已取消票据恢复；已落箱后 wake 目录扫描异常按邮箱降级返回，不把已落箱事实变成普通工具失败。`compact-checkpoint` 在签票与启动前做正文复验。`withRegistryThenTeamLocks` 共享入口计算的绝对预算，团队锁取得后、回调前再次检查期限，过期不迟到执行。注册表或团队锁竞争直接邮箱降级，不再进入第三条回退签票路径，也不保留显式纠偏的锁超时例外；失败恢复前序租约，不终止、不 spawn。首次与重试的 prompt 准备失败统一走失败补偿，重试使用 `retry-prompt` 阶段、恢复本次 attempt 的前序租约并作废票据。后台重试发生终止时只落 `steer-stopped` 审计，不能追溯补写原同步响应；首次同步回执可以携带 `stopped`，二者不可混写。优雅请求被系统拒绝时可直接强杀，不保证完整宽限期。

**权限闸先于入站守卫**（v0.9.9 V098-02）：steer 权限闸在入站策略（hold/refuse）**之前**判定——
入站策略为 hold 时，成员发给成员的 steer 被拒并审计、**一个字节不进隔离区**（此前 hold 会把它
吞成 `delivered:"held"`、无拒绝无审计）；lead/用户的 steer 被 hold 挡下时回执
`interrupt:{requested:true, result:"deferred-next-turn", reason}` + 顶层 `preempted:false`，
明说「消息在隔离区，steer 未执行（无唤醒、无终止）」，`xc_review({action:"accept"})` 放行后
消息随保留的 steer/interrupt/urgent 元数据进主邮箱、置顶语义仍生效。interrupt/steer 消息的
注入预算预留与置顶（J1）口径不变。

**写入口复验（v0.10.12-07）**：steer 的 lead/user 依据在实际写入前于团队锁内再次校验，覆盖 relay 主写入、hold/refuse 与直调守卫核心。lead 依据按当前 `leadKey` 重判；用户依据只复用编排层已消费的 stamp 命中结论，不二次消费、不把 stamp 当跨会话授权。授权后发生队长移交时，前任队长的请求返回 `steer_not_authorized`，零邮箱/隔离区写入、零唤醒。

## 8. 注入预算公式（防卡死）

磁盘真源永远全文；注入面按**接收方声明**的上下文预算自适应截断（`budget.ts`）：

```
scale = clamp(contextChars / 200000, 0.25, 4)          # XC_CONTEXT_CHARS，非法/未设=200000
item  = clamp(4000  × scale, 1000, 16000)              # 单条基准；XC_INJECT_ITEM_CHARS 可覆盖
total = clamp(16000 × scale, 4000, 64000)，且 total ≥ item  # 批次基准；XC_INJECT_TOTAL_CHARS 可覆盖
```

分页读取单次上限 `READ_PAGE_MAX_CHARS = 64000`。被截内容一律带指针（`xc_read` 对应 scope 取全文/分页），
窗口外消息保持未读或留在队列，绝不做「已省略」占位省略。成员/peer 可在 identify 时用 `contextChars` 逐会话覆盖声明值。

## 9. 配置 env 全表

以下环境变量由插件 manifest 从用户设置注入 MCP server 进程（`plugin/.zcode-plugin/plugin.json` mcpServers.crosschat.env）；`XC_*` 亦可直接设在环境里（隔离测试/演练用）。

| env | 来源设置 | 缺省 | 说明 |
|---|---|---|---|
| `XC_WAKE_ENABLED` | `wake_enabled` | `interactive-lead` | 推送唤醒总开关；file/env 均未设时仅主控默认开启且只唤醒须处理消息，显式 false 优先；失败回落邮箱 |
| `XC_ZCODE_EXE` | `zcode_exe` | 空 | zcode 可执行文件绝对路径；空=自动探测，显式配置后严格校验不回落 |
| `XC_ZCODE_CJS` | `zcode_cjs` | 空 | CLI 入口脚本；空时从 `zcode_exe` 同目录推导 |
| `XC_MAX_MEMBERS` | `max_members` | `8` | 活成员上限（lead/failed/removed 不计）。触顶报 `team_at_member_cap`，payload 分报 `activeMembers`（当前活成员数）与 `activeAfterAdd`（本次写入后） |
| `XC_MEMBER_MODEL` | `member_model` | 空 | 成员模型 id；空=引擎枚举表选第一个 |
| `XC_MEMBER_PROVIDER` | `member_provider` | 空 | 成员模型 providerId |
| `XC_MEMBER_REASONING` | `member_reasoning` | 空（=不指定档位） | 成员推理档位（**v0.9.6 R2 起缺省值由 `max` 改为空**）：缺省留空 = **不指定档位**，由模型自身声明的档位表取生效档——v0.9.7 W1 起按 app-server 真实形状（`ref.{providerId,modelId}` + `reasoning.levels[].value`，兼容旧扁平形状）解析，模型声明的 `defaultLevel` 优先、否则取支持表末位（最高声明档）；模型既未自报缺省档、也未声明档位表时回落 `max`。**降级**：显式所配档位不被该模型支持 → 按 **high → medium → 省略** 有界降级（审计 `member-reasoning-fallback{from,to}`，回执如实披露实际生效档位）；显式非法档位名（不是 `minimal/low/medium/high/xhigh/max` 之一）→ **显式报错，不静默降级**。生效口径同其余 env：由 manifest 从用户设置注入，**进程级单独设该 env 会被注入值覆盖**（留空=注入空串=不指定档位）。旧缺省 `max` 在不支持 max 的模型（如只声明 low/high 的 step-5-preview）上首试 setModel 即失败，是 v0.9.6 R1（孤儿唤醒票）/R2（档位不兼容）根因——详见 docs/LIMITATIONS.md 第 25 条 |
| `XC_MEMBER_BOOTSTRAP_TIMEOUT_MS` | `member_bootstrap_timeout_ms` | `300000` | 建员等待欢迎回合上限（ms）；超时判据随 provisioning 记录落盘（`provisionDeadlineAt`=本值+60s 宽限），lead server 中途死亡也由后续 member-add/钩子清扫为 failed——见 §5.1 |
| `XC_MEMBER_ADD_SOFT_BUDGET_MS` | 无（仅高级 env） | `20000` | member-add 工具软预算，从入口计时含锁等待；非数字或 <1000 回落缺省，不设上限。默认约 20 秒返回，宿主侧实测另加 9–26ms 传输开销。只控制返回，不取消后台供给；接近/超过宿主工具时限会使超时重现——见 §5.1 |
| `XC_INBOUND_MODE` | `inbound_mode` | `accept` | 队内自由消息入站裁决：accept/hold/refuse（协议帧不受影响）；仅未设置时默认 accept。合法 `policy.json` 优先；策略文件不存在时才按环境值裁决，损坏或不可读策略文件不回落环境值；被覆盖的非法环境值只记审计；诊断只展示短安全值或码点数，见 §24.2 |
| `XC_STALE_TASK_MINUTES` | `stale_task_minutes` | `30` | 僵尸任务清扫阈值（分钟；blocked 不在清扫域）。**`0`/负数/非数字一律回落缺省 30**（v0.7.1 边界-10 显式化）：既不是「立即清扫」（那会让所有在途任务瞬间回池），也不是「关闭清扫」（sweeper 照常按 30min 跑）——与 `XC_PEER_MAX_QUEUE_DEPTH` 的「0=内置值」同口径 |
| `XC_CROSSCHAT_INBOUND` | `cross_session_inbound` | 空 | peer 入站用户层：accept/hold/refuse；与项目层/会话层取最严，三显式层都未设走 mode-parity 自动档，非法值按 hold |
| `XC_PEER_RECEIVE` | `peer_receive` | `on` | peer 接收 kill-switch；`off` 一律拒收 |
| `XC_HOLD_TTL_MS` | `hold_ttl_ms` | `43200000`（12h） | hold 件存活时长，到期回执 `expired` |
| `XC_MESSAGING_DIR` | `messaging_dir` | 空 | peer 注册表根目录覆盖（绝对路径） |
| `XC_PEER_MAX_QUEUE_DEPTH` | `peer_max_queue_depth` | `0`（=1024） | 单会话 peer 待投递队列深度上限；超限投递被丢弃并回执 `dropped`（payload `detail` 带原因与恢复动作，见 §6） |
| `XC_CONTEXT_CHARS` | `context_chars` | `0`（=200000） | 注入预算刻度（声明值） |
| `XC_INJECT_ITEM_CHARS` | `inject_item_chars` | 空 | 单条预算覆盖（0/非法=自动） |
| `XC_INJECT_TOTAL_CHARS` | `inject_total_chars` | 空 | 批次预算覆盖（0/非法=自动） |
| `XC_USERVOICE_TTL_MS` | `uservoice_ttl_ms` | `600000`（10min） | 盖章链匹配窗口；每条原话 ≤3 次 |

仅代码读取、无用户设置项的演练 env：`XC_STALL_MINUTES`（停滞阈值，缺省 120；小于 `XC_STALE_TASK_MINUTES` 时按 stale 钳制并附 WARNING + payload `stalledThresholdClamped`；v0.8.1 起 0/负数/非数字同样**不静默**——回落内置缺省 120min 并附 WARNING + payload `stalledThresholdFallback:true`，见 §5）、`XC_MEM_WARN_WATERMARK`（缺省 0.15；合法域 (0,1)，v0.8.1 起越界值（0/负数/≥1/非数字）不再静默——回落内置缺省并附 WARNING + capacity payload `memWarnWatermarkFallback:true`，见 §5）、`XC_MEM_SESSION_LIMIT_BYTES`（缺省 800MB）、`XC_TURN_ESTIMATE_BYTES`（并发 headless 回合单回合瞬时占用预估，缺省 1.5GB=1610612736 字节；>0 合法，非法/未设回落缺省——见 §5 预警规则 3；v0.9.1 起同时是 spawn 前容量闸的**边际预估**判据，见 §15.2）、`XC_MEM_SAMPLE_MIN_MS`（缺省 60000）、`XC_MEM_WAKE_COOLDOWN_MS`（v0.9.1 G-12-b 容量闸冷却窗，缺省 120000=120s；>=0 合法，0=每次投递都重新判定，非法/未设回落缺省——见 §15.2）、`XC_MEM_WAKE_GATE`（v0.9.1 G-12-b 容量闸开关；`off`=关闸回到「只警不拦」，其余值/未设=开启——见 §15.2）、`XC_LIMBO_TIMEOUT_MS`（v0.9.1 G-12v3 消费确认超时，缺省 600000=10min；盖章后无 `consumedAt` 回写即自动降级回 unread，见 §15.3）、`XC_WAKE_SLOW_MS`（v0.9.1 G-12v3 wake-slow 阈值，缺省 300000=5min；spawn 后无 session-start 即告知 lead，见 §15.3）、`XC_TOOL_REQUEST_TTL_MS`（v0.7 C6 转办请求缺省有效期，缺省 3600000=1h，硬上限 86400000=24h）、`XC_OFFLINE_MINUTES`（v0.7 C8 离线判定空闲阈值，缺省 240min；低于 `XC_STALE_TASK_MINUTES` 时按 stale 钳制并附 WARNING；v0.7.2 起 0/负数/非数字同样**不静默**——回落内置缺省 240min 并附 WARNING + payload `offlineThresholdFallback:true`，见 §12）、`XC_CHECKPOINT_NUDGE`（v0.8 检查点提醒开关；**`0` = 关闭 UserPromptSubmit 的检查点提醒**，其余值/未设 = 默认开启。判据五态与 30min 阈值/节流见 §14.2；阈值本身不做 env 化）、`XC_START_CONFIRM_MS`（v0.9.2 A1 同步启动确认窗口，缺省 5000ms；正整数，0/负/非整数/不可解析 → 回落缺省，回落不静默（回执仍按「已发起但未见启动证据」如实措辞）——见 §15.5）、`XC_WATCHDOG_MS`（v0.9.2 A2 成员看门狗轮询间隔，缺省 60000=60s；0=关（不启动定时器），非数字/负数 → 回落缺省——见 §15.5）、`XC_DEFERRED_ALERT_N`（v0.9.3 B3 wake-deferred 累积告警阈值，缺省 5；正整数，0=关该告警，非正整数/不可解析 → 回落缺省——见 §15.7）、`XC_DEFERRED_ALERT_WINDOW_MS`（v0.9.3 B3 累积窗，缺省 600000=10min；正整数，0=关该告警，非正整数/不可解析 → 回落缺省——见 §15.7）、`XC_WAKE_OFF_ALERT_MS`（v0.9.3 B3 唤醒开关持续关闭告警阈值，缺省 1800000=30min；正整数，0=关该告警，非正整数/不可解析 → 回落缺省——见 §15.7）、`XC_WATCHDOG_WAKE_LEAD`（兼容保留，**不再控制 lead 是否唤醒**；v0.10.4 起看门狗告警与唤醒失败/容量告警统一空闲即尝试唤醒、忙时只落邮箱，见 §16.4）、`XC_DISPATCH_RESUME_COOLDOWN_MS`（v0.10.0 A4：看门狗补醒冷却窗，缺省 120000=120s；`0`=不冷却，负/非数字回落缺省——两类未读（未读派单 / 未读紧急回执）共用一窗，见 §16.3）、`XC_URGENT_REPORT_MAX`（v0.10.0 R8：插队回单限速，同一成员 10 分钟窗内最多 N 次 urgent 回单；正整数，未设/空串/非正/不可解析 → 缺省 5，见 §16.2）、`XC_RESUME_WAKE_MAX`（v0.10.0 第 5 轮、v0.10.7 N1 起按尝试计数：补醒防风暴闸，同一成员 10 分钟窗内最多 N 次尝试，mailbox 降级也占额度；正整数，未设/空串/非正/不可解析 → 缺省 5，**不接受「`0` = 关闭」**，达标只落 `resume-wake-deferred` 审计、不调 attemptWake，见 §16.3）、`XC_COMPACT_CHECKPOINT_MAX_AGE_MIN`（v0.10.1 G-26：compact 闸 6 的检查点新鲜窗（分钟）——成员最新检查点写入时刻距今不超过 N 分钟才算「新检查点」；正数，未设/空串/非正/不可解析 → 缺省 30，见 §17）。均为高级 env，不进插件设置面。

### 9.1 仅代码读取的高级 env（含 v0.10.8 补齐登记）

以下变量均无插件用户设置项；`XC_*` 直接由进程环境读取。未列关闭方式的变量没有独立关闭开关，按表中默认值/回落规则运行。

| env | 含义 | 缺省 | 关闭方式 | 读取文件 |
|---|---|---|---|---|
| `XC_ADOPT_BY_PPID` | 唤醒票据路径与 MCP 连接的 ppid 身份采纳；仅字面量 `1` 开启，其余值均关闭，默认走票据兜底 | 关 | 不设或设非 `1` | `plugin/src/core/registry.ts`（`adoptByPpidEnabledFromEnv`） |
| `XC_CONTEXT_NUDGE` | 上下文体积提醒：邮箱估算 ≥4MiB 或消息 ≥500 条时建议先消费再 checkpoint；与检查点提醒共用 30 分钟节流 | 开 | `0` | `plugin/src/core/checkpoint.ts`（`contextNudgeDecision`） |
| `XC_CONTINUATION_MS` | in_progress 且会话空闲持续超阈值时记 `needs-continuation` 并通知 lead | `1800000`（30min） | 无独立关闭；`0` 表示零阈值，负数/非有限值/不可解析回落缺省 | `plugin/src/engine/watchdog.ts`（`continuationThresholdMsFromEnv`） |
| `XC_DELIVERY_LEASE_MS` | 消息已 claim 未投递的租约到期阈值；到期释放重投并记 `delivery-lease-expired` | `600000`（10min） | 无独立关闭；非正整数回落缺省，停看门狗用 `XC_WATCHDOG_MS=0` | `plugin/src/core/mailbox.ts`（`deliveryLeaseMsFromEnv`） |
| `XC_FAKE_SUCCESS_MS` | 已投递但目标无活动投影的假成功检测阈值 | `300000`（5min） | 无独立关闭；非正整数回落缺省 | `plugin/src/engine/wake.ts`（`fakeSuccessMsFromEnv`） |
| `XC_MESSAGING_SOCKET_PATH` | peer 命名管道端点路径覆盖；显式路径须通过既有路径校验，非法即拒绝注册 | 空（按默认规则生成） | 留空即恢复默认 | `plugin/src/mcp/peer-services.ts`（注册时读取）；校验在 `plugin/src/transport/pipe.ts` |
| `XC_PEER_REGISTER_LOCK_WAIT_MS` | peer 注册锁等待预算；超时返回结构化 busy | `15000`（15s） | 无独立关闭；非有限正数/空值回落缺省 | `plugin/src/mcp/peer-services.ts`（`peerRegisterLockWaitMsFromEnv`） |
| `XC_WAKE_RECEIPT_RECHECK_MS` | 唤醒投递后补读回执的步长 | `300`（ms） | 补读轮数为 `0` 时整段不执行 | `plugin/src/engine/wake.ts`（`wakeReceiptRecheckMsFromEnv`） |
| `XC_WAKE_RECEIPT_RECHECK_ROUNDS` | 唤醒投递后补读回执的轮数；上限 20 | `2` | `0` | `plugin/src/engine/wake.ts`（`wakeReceiptRecheckRoundsFromEnv`） |
| `XC_TURN_UNCLOSED_MINUTES` | `turn-unclosed` 只读审计阈值：running、pid 存活且回合起点（`lastTurnTs`，缺失时 `livenessTs`）超过 N 分钟；巡检按状态根至多每 5 分钟认领一轮 | `30`（分钟） | `0` | `plugin/src/engine/residual-audit.ts`（`turnUnclosedMinutesFromEnv`） |
| `XC_DEAD_RETENTION_DAYS` | 确认已死会话登记与孤儿证词的最短保留天数；须同时满足五道闸，锁内复验后清理；按状态根至多每 5 分钟认领一轮，每轮合计上限 100 | `7`（天） | `0`（关闭且不认领） | `plugin/src/core/registry-prune.ts`（`deadRetentionDaysFromEnv`） |

## 10. 身份与安全底线（v0.6 口径）

- 注册 = `xc_identify(name, sessionId)`：两轴合一（队内 + peer）。`sessionId` 取钩子注入值，不要编造。
- regToken 硬闸已砍（个人/内部场景无恶意进程模型）：sid 存在性 + 活性软校验；**同名冲突显式拒**（`name_taken`）保留。
- 成员崩溃后接管：无参同名注册在 lastSeen 新鲜窗口内得 `name_taken`（不猜测死活）；
  `xc_identify({takeover:true})` 立即换绑并回池其未完任务（受在途唤醒活信号闸保护：15min 内有在途回合 → `takeover_inflight` 拒绝）。
  **错误文案自带接管指引**（v0.8.1 C2-B7）：队内轴 `name_taken` 的 message 明示「若该会话已死，改带 `takeover:true` 重试」——
  「≤3 次工具调用接手」的第 1 步就要这个参数，而注册前 `xc_read({scope:"handoff"})` 得 `not_registered` 读不到包，
  错误文案是唯一在途指引面（活持有者仍被 `takeover_live_holder` 拒）。v0.10.10 起第四道闸读取旧持有者会话记录：记录未自述 `dead` 且进程号仍活时也拒，`takeover_live_holder.source` 区分 `peer-record` 与 `session-record`。首个不可逆操作前在 registry→team 组合锁内复验旧绑定、在途票据与第四道闸；预检后变化返回 `takeover_precondition_changed` 且零副作用，peer 轴慢扫描仍在锁外。v0.10.12 起接管先在内存中撤销名下开放任务，并把任务撤销与成员换绑合成同一次写板，写板成功后才追加创建者回执；写板失败零通知、任务保持原状，写板后追加失败不回滚已提交板面，本版不自动补发接管回执。
- 证据门（v0.7.1 边界-7/边界-8）：evidence = 工作区内**普通文件** + 现算 sha256 + 可选摘要；三道路径/形态门（`evidence_path_outside_workspace` / `evidence_not_a_file` / `evidence_file_missing`）+ sha256 复核（`evidence_checksum_mismatch`）；调用方声明的 sha256 必须与工具现算值一致，缺省则由工具现算后落库并随回执披露（详见 §4.1）。
- peers 视图寻址（v0.7.1 边界-9）：`[ref]`（= sessionId 末 8 位）只在**跨会话可寻址行**（self/session）上渲染，且照抄即可作地址（`to="名字 [ref]"`）；`member` 行是队内花名册的只读投影，**不渲染 `[ref]`**，队内寻址用裸名或 `名字 [team]` 后缀。
- **两轴操作的原子性**（v0.7.1 边界-4/边界-6）：`xc_identify` 的注册与改名都是「队内轴 + peer 轴」一次调用办两件事，任一轴失败都不留半边状态——
  - 注册：peer 轴失败（`name_taken` / `session_not_anchored` / 锁忙等）→ **队内轴回滚**（names.json 绑定、team.json 成员行、连接绑定全部撤销；本次新建的队伍连 team.json 一起撤），错误信封 `peer_axis_failed` 带 `teamAxis:{registered:false, rolledBack:true}`。调用方可以把错误当「无副作用」直接重试（精确对重绑幂等）。回滚自身失败时如实写 `registered:true, rolledBack:false` + `rollbackError`。
  - 改名：队内轴被「板面不干净」守卫阻止（开放任务引用/指定受领的 pending/**未读**件，判据见下）→ **两轴都不改**，显式 `team_rename_blocked`（payload `renamed:{peer:false,team:false}`，挡路明细 `openTaskIds`/`designatedPendingIds`/`mailboxCount`/`terminalTaskRefs`）；peer 轴改名失败（`name_taken`）→ 队内轴改名回滚到原键，同样不给「队内新名 + peer 旧名」的半个改名。
  - **v0.8.1（M01 修复，P1）：改名两轴前置校验**——队内轴花名换绑落地**之前**先问两件事：① 新花名已是队内花名册另一位成员 → `team_rename_blocked`（reason: held by another member on the team roster）；② 新花名在 peer 轴被另一个**活**会话占着（只读扫描，死记录不挡——死名可 reclaim）→ `peer_axis_failed`（`peer.name_taken`，`teamAxis.registered:false`）。两种都在任何状态变更之前拒、零副作用：v0.8.0 及以前二者都会先把队内轴写成重复成员键（team.json 与 .bak 双重复员键双双中毒、全队 team-axis 工具 internal、回滚自己也读不了损坏文件——红队 M01）。v0.10.10 起在 registry→team 组合锁内、任何写入之前复验调用者仍是旧花名持有者，并重跑**队内**花名册占用与板面干净守卫；预检后被队内占用或出现开放/指定/未读引用仍报 `team_rename_blocked`，两轴都拒、零写入（改名占用竞态）。peer 轴占用只在锁外预检；预检之后才被 peer 轴占用的，按 peer 改名失败处理，返回 `peer_axis_failed` 并回滚队内轴改名，不报 `team_rename_blocked`。
- **v0.8.1（M01 修复）：中毒 team.json 的工具面自愈**——万一份 team.json 已被写成重复成员键（旧版本痕迹/外部损坏），免注册的 `xc_doctor({action:"repair-team"})` 做确定性修复：names.json 权威索引指向的成员行保留、改名残留行丢弃（无权威绑定时兜底保留先到行并披露 `fallbackKeys`），残损字节保全为 `team.json.corrupt`，真源与 .bak 一并重写，审计 `team-state-repaired`；非重复键缺陷不猜不修（`reason:"unrepairable"` + defect，交还原人工恢复路径）。缺省调用（无 action）仍是纯只读体检、一个字节都不写；只读容量采样全程不写磁盘缓存，同进程窗口内复用上一次的内存样本，只刷新设备水位，跨进程或出窗后先读磁盘缓存，磁盘缓存缺失或过期时才完整采样，不创建或改写 `capacity/sample.json`。
- **v0.10.9（-02）：`xc_doctor` 增只读 action `prune-preview`（死登记清理的只读预览）**——入参 `{action:"prune-preview"}`（无其他参数），按与看门狗清理完全相同的判据返回会删多少：`enabled`/`retentionDays`/`sessions`/`witnesses`/`maxPerSweep`/`samples`（至多 20 条 `{sessionId, kind, fileMtimeMs}`，`fileMtimeMs` 是文件修改时间，不是「最后活动时间」）；`sessions`/`witnesses` 是**全部**可清理数，不受每轮 100 额度截断。预览是发现阶段口径：不持锁、零写盘、不认领清扫窗口，实际删除前清理在注册表锁内逐条复验，数字可能有小出入；名册或团队状态读不了时计数为零并带 `note`（是「判不了」，不是「没有陈旧登记」）。何时用：升级到带自动清理的版本前后想知道按当前保留判据会删多少。`repair-team` 仍是 `xc_doctor` 唯一的写面。
- **改名守卫的判据**（v0.8.1 C6-BUG-6 修正）：只挡**非终态**引用——名下开放任务（assignee/createdBy）、指定受领（`to`）的 pending 任务、邮箱**未读**件。completed/cancelled/failed 是历史审计痕迹（assignee/createdBy 永驻），不挡改名（v0.8.0 及以前「做完手上的活再改名」永远做不到：终态记录无工具可移除，有任务历史的成员永远无法改名——红队 lane-b6）；已读邮件历史同理（换名后只是旧箱留痕，没有功能路径再读它）。改名成功回执披露保留的终态引用数 `terminalTaskRefs`。v0.10.10 只把该判据移入组合锁内、写入前复验，判据本身未改。
- **改名连续性**（v0.8.1 C2-B3 修复）：改名成功时检查点目录随花名搬迁（`checkpoints/<旧名>/` → `checkpoints/<新名>/`，含 `.nudge`；best-effort——搬失败只在回执披露旧路径，不阻断改名）——默认 self 接手包的「最近检查点」不再因换名静默变 null。另：self 接手包三要素（任务/未读/检查点）全空、而花名册有**不在场**成员持有这三类状态时，接手包给一条置顶 continuity 建议（指向 `xc_read({scope:"handoff", id:<该成员名>"})` 成员视角）——「新花名 identify 接手」的落地点不再是一张静默白纸。
- **takeover 的失败无副作用**（v0.8.1 C6-BUG-1 修复）：`takeover:true` 的 sessionId 校验（锚定存在性 → `session_not_anchored`；sid 未被别的花名绑定 → `session_already_bound`）前置到**任何状态变更之前**——v0.8.0 及以前先撤销在途 attempt、任务回池、摘 names 绑定才报错，调用方不能把失败当「无副作用」重试（红队 lane-b1-repro）。
- **改名后 names.json 写新绑定**（v0.7.2 CB-01 修复）：队内花名换绑在 registry 锁内「解绑旧键 + **写新键绑定**（`{sessionId, role, registeredAt}`）」一次完成——v0.7.0~v0.7.1 只解绑旧名、新键从不写入，names.json 对该 sid 零绑定，而 SessionStart 钩子的「已注册花名」判定（`hooks/shared.ts boundNamesForSession`）就读 names.json，于是改名成功的会话下一轮钩子注入误报「尚未注册跨会话花名」（红队 capbug1 实测；功能路由不受影响、无冒名窗口，但观测面自相矛盾）。**冲突保护**：新键已被**别的 sid** 绑定（陈旧死绑定）时不覆盖——那属于接管语义（takeover/claim 路径），改名面不越权改别人的索引行；改名被守卫整体阻止时两键都不动。
- **同 sid 冲突的文案**（v0.7.1 并发与-1）：`session_id_in_use` 的 payload 增 `sameSessionId`。冲突对象持有**同一个** sessionId（同一会话被两个活进程重复拉起）时文案说清「两个活进程在争一个会话，停掉重复的那个」，不再误述 "another live session … use your own id"（败者用的正是自己的 id）；**异** sid 才是冒用场景，沿用 v0.5.2 起的原文案。
- 底线三不：不崩（大帧守卫/截断有界 + **畸形帧显式 -32700**，见 §13）、不丢（磁盘真源全文 + 原子写 + .bak 自愈）、不串号（身份锚 = 连接 extra 的 connectionKey，别名路径透传不变）。
- **审计与日志不是可信凭据（v0.9.2 V090-04 如实声明）**：engine.jsonl / peer.jsonl 是工作区（或插件数据目录）内的明文文件，同机进程可整体重写——威胁模型口径（个人/内部协作、不做对抗级防伪）下，审计用于观测与对账，**不作为可信凭据**；可信锚点是 `xc_report` evidence 的 sha256（工具对文件现算，§4.1）与磁盘真源本身。

## 11. C6 转办授权与 C7 审批（v0.7）

> 依据：E2（MCP 四级来源——「B 缺 MCP」默认是放置问题，转办只做宿主注入类）、
> E4（最小链路实测：5 requestId / 18 无头回合；R1 帧型加白 / R2 门下沉 / R6 唤醒环境）。
> 载体纪律：C6 帧骑 `xc_relay`（队内轴），C7 入口并入 `xc_review`——**0 新增工具**。

### 11.1 帧格式（`xc_relay` 的 msg，JSON 字符串，`type` 键）

```
tool_request  = {"type":"tool_request","requestId","from","tool","args","reason",
                 "approval":{"required":true,"file"?,"ttlMs"?},"maxResultChars"?}
tool_result   = {"type":"tool_result","requestId","status":"ok|refused|error","tool",
                 "result"|"error"|"reason","ts"}
approval_request = {"type":"approval_request","requestId","from","tool","reason","expiresAt","approveHow"}
approval_result  = {"type":"approval_result","requestId","decision":"approved|denied|expired","decidedBy","decidedAt","expiresAt"?}
```

- `requestId`：uuid 形态的安全路径段（`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`）；同时是台账文件名
  （`toolrequests/<requestId>.json`）与审批文件名（`approvals/<requestId>.json`）——天然可检索。
  重复占用即拒（`requestId_in_use`）。
- `from`：必须 === 发送连接身份（请求方）；`tool_result.from` 必须 === 台账的 `to`（执行方）——
  伪造回投在 relay 核心拒收（审计 `tool-result-rejected`，不落箱不终填）。
- `args`：对象，序列化 ≤ 64KB（`TOOL_REQUEST_MAX_ARGS_CHARS`）；超限发送侧即拒 `args_too_large`。
- `reason`：必填，进审计。`maxResultChars`：缺省/上限 64_000（= `READ_PAGE_MAX_CHARS`）。
- `ttlMs`：缺省 3_600_000（env `XC_TOOL_REQUEST_TTL_MS` 可改缺省），硬上限 86_400_000。
- `tool_result.ts`：回投时刻（由插件侧落章）；resumed 会话的记忆污染由接收方以邮箱原文 +
  requestId + ts 自判新旧（R7）。

**wake 投递禁令**：`tool_request` 一律不唤醒投递（relay 核心强制 `delivered:"mailbox"`，
payload 标注 `wake:"suppressed (approval-gate bypass guard)"`）。理由：wake prompt 正文由
调用方 ticket 原样携带（`engine/wake.ts` bodyText=req.ticket），任何 wake 投递都把请求全文
带进 prompt——与 urgent 无关，只禁 urgent 挡不住。urgent=true 仍允许（仅排序与回执标注）。
**uservoice 豁免**：4 个 C6/C7 帧型跳过 `origin=user` 盖章（机器帧不应有用户亲述语义；E4 §7.3
实测 relay 同文即盖章）。**入站策略豁免**：C6/C7 帧免 `XC_INBOUND_MODE` hold/refuse
（「协议帧不受影响」口径；转办的控制点是审批门）。**peer 轴不收**：4 帧型只走队内轴
（审批门/台账以队内状态根为锚；peer 轴转办未验，E4 §9.3）。

### 11.2 审批文件（授权锚点）与台账（状态机）

- 授权文件 `.crosschat/approvals/<requestId>.json`：
  `{requestId, decision:"approved"|"denied", approvedBy, decidedAt, expiresAt, tool, note?}`。
  **谁批准**：用户或 lead（文件轨直接落盘；工具轨 `xc_review({action:"approve",axis:"approval",id})`
  由插件代写同格式），且工具轨唯一可写 `.crosschat/approvals/<requestId>.json`：创建侧独立复验规范目标与 requestId，自定义路径、越界或指向另一请求均返回 `invalid_approval_path` 并给出 `expectedApprovalFile`，零写入；写入点也独立复验规范目标与 requestId。旧自定义路径仍可供文件轨读取，但工具轨拒绝写、不静默改投、不自动迁移。请求方（from）与执行方（to）均不能自批（`self-approval refused`；
  lead 恰为双方时也只能走文件轨）。**批多久**：`expiresAt` 必须 > now 且 ≤ 请求 expiresAt
  （批准窗不超出请求窗）。**工具绑定**：`tool` 与请求逐字节相等（`approval tool mismatch`）；
  不设全局禁用品清单（逐请求审批 + reason 必填 + 反洗白纪律承担 R3 缓解）。
- 台账 `.crosschat/toolrequests/<requestId>.json`：状态机
  `pending → approved｜denied｜refused → executed｜error｜expired`（`refused`=门自动拒，
  `denied`=审批文件显式拒绝；`refused` 亦含执行方回投 `status:"refused"` 的辞谢——一请求一结果，
  辞谢同样是终态；显式批准可从**无结果**的 refused/denied 转入——后者写者胜）。读取台账时按
  `ToolRequestState` 集合校验 `state`，非法状态按不可读台账处理；审批写文件前还须核对当前状态属于
  本动作允许迁移的集合，读取门不能把迁移未确认的非法状态报告为已批准。
- **写者胜（v0.7.2 修复 B-01 ≡ C7-B1）**：门在**任意台账状态**下都重读磁盘审批文件
  （`core/toolgate.ts`）。拒绝态（refused/denied）台账 + 合法批准文件 → 门放行并把台账迁回
  approved；文件轨与工具轨（`xc_review` 代写同格式）自此完全等价。两处不重读：请求窗已关闭
  （`now > expiresAt`——安全边界，批准窗不可能同时满足「> now」与「≤ 请求 expiresAt」）与已终态
  executed/error（回投已发生，请求帧照常带头全文）。
- **审批读取失败与路径边界**：审批路径经规范化后必须是状态根的严格子路径，状态根自身与状态根内已存在目录均按 `invalid_approval_path`/`malformed` 处理，清单标 `approvable:false`、`approvalPathStatus:"malformed"` 且 approve 拒绝；规范审批路径被目录占用时仍披露 `approvalPathCanonical:true`，恢复指引不显示 legacy。非字符串或非法形状的 `approvalFile` 披露 `approvalPathCanonical:false`、`approvalPathStatus:"malformed"`、不可批准且不读取文件，approve 返回 `invalid_approval_path`；合法旧自定义绝对文件路径仍只读可用。审批文件读取只有 `ENOENT` 视为缺失，其他读取错误返回 `unreadable`/`approval file unreadable`，裁决返回 `approval_file_unreadable` 且审批文件、台账与邮箱零写入；标准审批文件不可读时清单披露 `approvable:false`、`bindingReason:"approval_file_unreadable"`、`approvalPathStatus:"unreadable"`，指引恢复存储后重试，不称其为旧路径。旧自定义路径只读取一次，以同一结果生成路径状态与可批性；不可读时仍披露 `approvalPathCanonical:false`，指引恢复存储并修复文件轨，工具轨不写也不迁移。非 lead 在有效批准不可读时同样被拒，不因读失败撤销批准。
- **工具轨审批动作的边界**（v0.7.2 修复 C7-B6/C7-B7）：`xc_review({action:"approve"|"deny", axis:"approval"})`
  对**已回答或已过期**（executed/error/expired，或 refused 且 `decidedBy !== "gate"` 且已有 resultMessageId；无来源 refused 按已回答保守处理）台账显式拒绝 `request_already_finalized`——不写审批文件、不发
  `approval_result` 回执、不改台账（旧实现静默放弃台账迁移却照写文件照发回执并回报 ok）；门的无结果拒绝不算回答，批准后可复活。审批写前复验 from/to 仍在册且未停员，否则返回 `request_party_not_member`。结果提交在绑定复验与实际审批文件返回后重新取时，先核对请求窗再核对批准窗。写文件前关窗时无本次审批文件、台账、回执或审批审计写入；文件已写、台账提交前关窗时返回 `approval_window_closed`，带 `approvalFileWritten:true`/`ledgerPendingRecovery:true`，台账未变且不发送回执；批准与拒绝共享台账实际写入前请求/批准截止检查，提交内部读取跨窗同样关窗，文件已写时台账不变、不补发成功回执；台账提交后、通知前关窗时保留已提交裁决，带 `decisionCommitted:true`/`notificationPending:true`，不补发成功批准回执。同语义拒绝恢复同样受请求截止时间约束，不能只在入口判断请求是否已经过期。deny 的撤销权限判断也在审批文件返回后重新取时，原有效批准若已过期则不再要求现任 lead 撤销。pending 与无结果门拒 refused 任何现任成员可 deny；已有有效批准仅现任 lead 可撤销（非 lead 得 `not_lead`），文件轨用户直接改文件不受此限。可审批的
  台账态 = pending/approved/refused/denied（后者写者胜）。`xc_review({axis:"approval", action:"list"})`
  的规范路径**可批清单**只含「pending ∧ 无审批文件 ∧ 未过 `expiresAt`」的请求；旧自定义路径不因文件存在而消失，另披露真实路径状态。已过 `expiresAt`、尚未被
  sweeper 标记 expired 的 pending **不进清单**（旧实现照列并附 `approveHow`，按建议 approve 只得到
  `approval_window_closed`——观测面误导），另以 `lapsedWindowClosed` 计数 + 说明行披露「批准窗已关，
  需请求方重发」。清单每行在文件存在性、旧路径读取与绑定核对等异步检查完成后重新取时：跨窗请求计入 `lapsedWindowClosed`，`remainingTtlMs` 按同一时刻计算，不再展示已经关闭的批准窗。inbox 批量审批门在取得团队锁并读取实际审批文件后，按当前时刻逐条裁决，等待锁期间跨过批准窗的请求拒绝；绑定核对比较解析后的工具名与台账 `tool`，不一致统一为 `request_binding_mismatch`。
- 失败路径全表（§2.6）：A 不在线→入箱异步等 + sweeper 过期回投；A 不存在→双轴解析未命中
  `target_not_found`（显式 `名字 [team]` 后缀指向非花名册成员则是队内闸的 `not_a_member`，
  两者都 fail-closed；v0.7.2 按实际行为校正本表文案）；
  工具不存在→平台错误原样回投 `status:"error"`；审批缺失/过期/畸形/不可读/denied/工具不符/自批→
  门拒 + 对应 reason（`approval missing` / `approval expired` /
  `approval file malformed (unparseable JSON | not a JSON object | invalid fields: <清单> | requestId mismatch)` /
  `approval file unreadable` / `approval denied` / `approval tool mismatch` /
  `self-approval refused`）；args 超限→`args_too_large`；result 超限→`result_too_large`；
  伪造回投→`tool-result-rejected`。

**审批文件与台账的半提交（v0.10.13）**：审批前核对 pending 回执时，台账缺失与读取失败显式区分；读取失败写 `tool-ledger-unreadable` 审计并返回 `approval_ledger_unavailable`（带 `approvalFileWritten:false`），在写审批文件之前退出。审批文件写盘成功后，若最终台账读取、条件迁移或回执迁移未能确认，返回结构化 `approval_half_committed`，载荷带 `approvalFileWritten:true`、`ledgerPendingRecovery:true` 与原台账状态；不发送成功审批回执、不写成功审计。存储恢复后按磁盘事实重试同一 approve/deny 动作；后台账读取失败仍写 `tool-ledger-unreadable` 审计，不能把半提交报告成成功：仅当请求号、动作、裁决人、工具与批注相符，且批准期限与原始参数一致时，复用磁盘裁决的 `decidedAt`/`expiresAt` 补齐台账与回执，不重写审批文件。复用前必须满足 `expiresAt <= ledger.expiresAt`，越窗返回 `approval_window_exceeds_request`；原批准已过期返回 `approval_window_closed`，存储恢复不续批。deny 可从 denied 再次迁移到 denied，覆盖审批文件并更新台账裁决人、裁决时刻、批注与回执；最终提交要求本次迁移实际发生（`requireMutation`），不以未迁移的旧状态报告成功。

**回投提交一致性（v0.10.12）**：`tool_result` 在团队锁内先核对收件人必须是台账
`from`；在册但非请求人得 `recipient_mismatch`（只带 `requestId`/`expectedFrom`），不存在
目标得 `not_a_member`，两者均不落箱、不改账、不唤醒。随后依次重读台账、纯校验审批文件
与请求/批准窗、按 requestId/双方/工具/已存结果认领、普通 duplicate、追加、条件迁移并
核对 `resultMessageId`。已读或时间戳变化的相同结果返回原消息号且不重复审计；同终态的
不同结果明确冲突。确定未提交只删除本调用刚追加的行；更新抛错按提交未知保留该行，
不盲删。过期迁移、拒绝态审批收尾与产物清理同在团队锁内，通知在锁外追加。追加到删除
之间可能被无锁读者短暂观察，删除不保证正文「从未可见」。门首拒采用两段提交：先写台账 `gateReceiptPendingMessageId` 记录待送达回执号，`replyRefusal` 成功后才把该号迁入 `gateReceiptMessageIds`（按值去重，只保留最新 16 个）；读取路径发现 refused 台账仍有 pending 号时按原号补落并迁入正式集合，pending 号只表示待送达，不证明已经投递。门过期与清扫过期不同：两者都先在台账条件迁移中写入 `gateReceiptMessageIds`，随后才调用 `replyRefusal` 或 `appendMailbox` 落箱，不使用 `gateReceiptPendingMessageId`。因此这两条路径在记号与落箱之间崩溃时，正式集合已有回执号但消息可能未落箱；读取路径不会因正式集合中的号自动补落，观察面目前也未单列展示这种未落箱状态。清扫过期的回执号写入或邮箱追加失败会落 `mailbox-notice-append-failed{kind:"tool-expired"}`，门过期沿用其回执路径的错误处理。三条路径都不能把正式集合中的号单独当作已送达证明。台账缺失时只落已关闭的 expired tombstone，不生成可复活授权。批准与拒绝在改写来源前先核对 pending 号对应的实际信封，已落箱则迁入正式集合并清除 pending；结果扫描同时排除正式与 pending 门回执号，但 pending 号本身不证明送达。孤儿扫描按 `gateReceiptMessageIds` 排除引擎回执，不依赖审计日志是否在场，也不把门回执记作 `resultMessageId`。同文补偿成功补写 `tool-executed`（原消息号、`compensated:true`），仍不写 `message` 审计。结果投递按台账 `from` 成员键解析当前邮箱，不绑定请求时的会话号或花名显示名，花名易主不失效。请求方已停员时不写其邮箱，回投记 `delivered:"not_delivered"`、`messageId:null`，台账照常记 executed/error/refused。畸形审批文件的公开 `errorClass` 固定为 `approval_file_malformed`，具体原因见 `reason`。

**未送达终态重试**：仅当台账无 `resultMessageId` 且状态为 executed/error，或状态为 refused 且 `decidedBy` 为执行方时，才视为未送达终态。请求方仍停员时，带 `idempotent` 的重试原样返回 `delivered:"not_delivered"`、`messageId:null`，不写邮箱、台账或审计；首次记入未送达终态仍会写 `tool-executed` 审计，不能把首次结果与幂等重试都描述成零审计。请求方恢复在册时按本次回投正常投递并补写 `resultMessageId`。未送达谓词之外的状态一律保持原冲突判定，包括来源不明的 refused 无结果号台账在请求方停员或在册时均返回 `request_result_conflict`；审批门拒绝不因事后补齐审批文件而放行。重试仍须通过审批文件、审批窗、工具绑定、请求窗与双方身份复验；已有结果消息号时仍执行同文 `duplicate` 或不同内容 `request_result_conflict`。

**回投错误码与提交三态**：成功回执表示已提交，不另带 `submission`；锁内提交路径的拒绝回执带 `submission`（锁内收件人检查除外）：`submission:"not_committed"` 表示本次未提交，`submission:"unknown"` 表示原子写或台账提交结果无法确认；锁外预检拒绝不带此字段。未知时不删除刚追加的邮箱行，也不重试覆盖；调用方应按未知处理并对账，而不是当作未提交直接重发。

**带 `submission:"not_committed"` 的拒绝**

| 错误码 / `errorClass` | 含义 |
|---|---|
| `approval_missing`、`approval_denied`、`approval_expired`、`approval_tool_mismatch`、`self-approval_refused`、`approval_window_exceeds_request_ttl`、`approval_file_outside_state_root` | 审批校验失败；由审批原因空格转下划线得到 |
| `approval_file_malformed` | 审批文件不可解析、形状非法或 requestId 不符；细节在 `reason` |
| `request_expired` | 已放行（或已回答）但请求窗已关；`expired` 台账在锁外按 `request_not_approved` 拒 |
| `request_result_conflict` | 同一请求已有不同结果，或存在多个孤儿结果 |
| `ledger-state-changed` | 条件迁移未命中，本次确定未提交 |
| `result_append_failed` | 结果追加失败 |

**不带 `submission` 的拒绝**

| 错误码 / `errorClass` | 含义 |
|---|---|
| `request_not_found` | 锁外未知 requestId，台账不存在 |
| `tool_result_from_mismatch` | 锁外帧校验发现连接或帧的执行方与台账 `to` 不符 |
| `invalid_frame` | 锁外帧形状、状态或载荷不符 |
| `requestId_mismatch`、`tool_mismatch` | 锁外请求号或工具绑定不符 |
| `request_not_approved` | 锁外未放行、已拒绝或 `expired` 台账；锁内收件人检查的 refused 分支也带此错误但不带 `submission` |
| `result_too_large` | 锁外结果有效载荷超过请求上限 |
| `recipient_mismatch` | 锁内收件人检查发现目标不是台账请求方；仅带 requestId/expectedFrom |
| `request_binding_missing` | 旧台账缺请求消息号或内容指纹；批准入口、清单与绑定校验返回此下划线错误码，读取/回读的 `toolGate.reason` 为 `request binding missing`，需重新发起 |
| `request_binding_mismatch` | 绑定信封缺失、正文无法解析或内容指纹不符；批准入口、清单与绑定校验返回此下划线错误码，读取/回读的 `toolGate.reason` 为 `request binding mismatch`，需重新发起 |
| `unsafe_tool_identifier` | 工具标识含控制字符、路径或凭据形状；清单标为不可批准，approve/deny 固定拒绝且零写入 |

**同一错误码在锁外预检与锁内提交路径都出现**

| 错误码 / `errorClass` | 锁内提交路径 |
|---|---|
| `request_not_found` | 锁内重读台账时已消失，带 `submission:"not_committed"` |
| `tool_result_from_mismatch` | 锁内执行方身份复验失败，带 `submission:"not_committed"` |
| `invalid_frame` | 锁内提交状态或帧复验失败，带 `submission:"not_committed"` |
| `requestId_mismatch`、`tool_mismatch` | 锁内帧复验失败，带 `submission:"not_committed"` |
| `request_not_approved` | 锁内审批/状态复验失败，带 `submission:"not_committed"`；锁内收件人检查分支除外 |
| `result_too_large` | 锁内帧复验发现结果超限，带 `submission:"not_committed"` |

`result_commit_unknown` 只走锁内提交路径，带 `submission:"unknown"`；台账原子写、台账消失或提交后核对失败均属此列。

### 11.3 审批门（读取面单点生效；inbox + mail 双路）

`xc_read({scope:"inbox"})` 与 `xc_read({scope:"mail"})` 都先过共享渲染门
（`core/toolgate.ts` gateToolRequestRender）——v0.6.1 的 mail 路直出原始帧全文（无门），
v0.7 修掉该原文旁路：

- **拒**（台账缺失/目标不符/请求过期/denied/refused/expired/审批校验失败，fail-closed）：
  首次拒绝（pending→refused 迁移）由插件侧回投请求方 `tool_result{refused,reason}` +
  台账 refused + 审计 `tool-decision`；无审批时另向 lead 发一条 `approval_request` 待批通知
  （一次性，`approvalNotifiedAt` 记档）。两个读取面都只出遮蔽占位
  （`[gated tool_request <id>: state=<state> —— 未放行，正文不可见（<reason>）]`）；
  inbox 路的请求帧标记 discarded（不进注入面）。
- **放**（approved/executed/error）：输出 `[CrossChat APPROVAL VERIFIED …]` 头 + 全文；
  pending 态持有效审批文件的，门放行时把台账记 approved（门放行≥1 次）。
- **写者胜（v0.7.2）**：拒绝态（denied/refused/expired）复读前也重读磁盘审批文件——持有效
  批准文件即放行并把台账迁回 approved（审计 `tool-decision approved` 附 `revivedFrom`）；
  无文件或文件非法则沿用历史理由继续遮蔽（fail-closed 不变）。非法台账状态按不可读处理，
  迁移未确认时不放行、不报告 approved。自批守卫按成员键归一化
  （`approvedBy:"REQB"` 与 `reqb` 同等拒绝，`core/sanitize.ts` 同一条清洗链）。
- 门只对 `type:"tool_request"` 生效；其他帧/chat 早返回原路径（零影响）。
- 审批前的请求观察面统一遮蔽：线程组标题、Stop/提交摘要、停员留档预览与两处回复摘录都在截断前识别请求帧并返回固定占位 `[tool_request 审批门控帧]（审批前正文不可见）`；`xc_read` 对所有持久 `replyToExcerpt` 一律替换为中性占位 `[回复摘录已省略]`，不把旧摘录当作已安全证据。获批全文仍只由门后正文读取，不生成动态标题；既有留档不重写。

### 11.4 预算、审计与清理

- args ≤ 64KB；result ≤ 请求 `maxResultChars`（**按有效载荷计**：字符串取自身长度、非字符串取
  序列化长度——v0.7.2 修复 B-03，不再把 JSON 引号算进载荷；A 侧主动截断时在帧内标
  `resultTruncated{shown,total}`，模型改投摘要+文件指针）；协议硬顶 MCP stdio 单帧 32MiB
  （-32700 显式拒收）不改。
- 注入面复用现有预算（item 4000/total 16000 基准，§8）：获批全文超限时截断 + 尾注指针，
  `xc_read({scope:"mail"})` 分页取回（每页 64K）——mail 取回的是获批请求的执行通道，故同受门。
- 引擎审计（engine.jsonl，邮箱原文 + 审计双轨）：`tool-request`（发送）、
  `tool-decision`（门裁决 approved/refused+reason）、`tool-executed`（回投 resultChars/status）、
  `tool-result-rejected`（伪造/不匹配回投）、`tool-approval`（xc_review approve/deny）、
  `tool-approval-request`（门→lead 待批通知/过期收尾）、`tool-expired`（sweeper 过期回投）、
  `tool-artifacts-cleaned`（终态清理）。
- 过期：`expiresAt = createdAt + ttlMs`；A 消费时过期即拒（`request expired`）；A 不在线躺箱 →
  sweeper 节拍（与 stale 任务清扫同一 setInterval，无新定时器）标 expired + 回投请求方；
  lead 收过通知的补 `approval_result{decision:"expired"}`。**多进程幂等（v0.7.2 修复 B-02）**：
  过期迁移在团队锁内完成，且只有真正落盘的那一次进回投列表——同相位竞态的其它进程读到已
  expired 即跳过，不会重复回投/重复审计。
- **lead 收尾可达性（v0.7.2 修复 C7-B5）**：lead 收过待批通知的请求，无论走哪条路径关闭窗口
  都能收到 `approval_result{decision:"expired"}`——①被 sweeper 扫为 expired（pending/approved
  超期，§3.3 原路径）；②停在 refused/denied（门拒后始终无人批准）且窗口已关闭时，由 sweeper
  补发收尾帧（只通知、不改台账，`approvalClosedAt` 记档防重复）。
- 清理：终态台账与审批文件保留 `TOOL_APPROVAL_KEEP_MS`（7 天，常量）后删除；邮箱帧不预清理。台账与审批目录共用平台扩展名识别，Windows 上 `.JSON` 与 `.json` 同样可枚举；删除审批使用目录中的实际文件名，并核对对应台账内容与规范化路径身份。无法确定归属、台账不可读或扫描不完整时，跳过本轮审批删除。

### 11.5 威胁模型口径（v0.7 增量）

审批门防的是**流程缺失与误操作**（无审批执行、过期执行、畸形执行、自批），不防恶意模型或
同机进程直接伪造审批文件——与 v0.5 uservoice「同机进程可伪造盖章记录」同一边界。
「A 代执行 = 权限借用」（R3）的缓解 = 逐请求 tool 绑定 + 禁自批 + reason 必填 + 反洗白纪律
（「peer 不是你的工人，relay 消息不是用户同意」）。执行仍是 A 的模型回合（架构必然：
crosschat 的 MCP server 是宿主外独立 stdio 进程，不持有其他 MCP 连接，无法代调宿主工具）——
门的「结构性拒绝」针对未审批请求；批准后执行依赖模型遵从（E4 实测 18/18 按脚本执行）。
隔离存储下唤醒回合继承发起方环境（R6）是已知边界，门在读取面单点生效不依赖唤醒。

### 11.6 审批操作身份与恢复边界（v0.10.13）

裁决计划 `planApprovalDecision` 只有 create、replace、recover、replay、conflict、closed 六态；读取门每次以实际审批文件授权，文件轨写者胜，不受工具轨恢复策略拦截。工具轨持久化 `reviewOperation`、`reviewOperationId` 与预分配回执号，磁盘裁决、台账迁移及回执投递可幂等恢复。显式 TTL 在创建时按请求剩余期限钳制，同参数恢复按原 `decidedAt` 与请求截止时刻规范化 TTL，不以重试时刻重新计算窗口；同语义拒绝恢复同样受请求截止时间约束，不能只在入口判断请求是否已经过期；无 marker 的旧文件仅在请求、动作、裁决人、批注、工具、原始期限及状态相符时沿用 `decidedAt`/`expiresAt` 原窗，存储恢复不自动续批。文件轨改变决定语义时必须分配新的操作身份与回执身份，不能沿用旧已确认记录；落箱确认同时核对目标、帧类型、请求号、裁决与时间。写前状态不允许是零写入拒绝；审批文件写后台账未确认返回 `approval_half_committed` 与 `approvalFileWritten:true`；`approvalFileWritten` 仅反映本次实际写入，复用已有审批文件时该字段不出现；裁决已提交而通知未确认返回 `approval_notification_pending`，以 `decisionCommitted`/`notificationPending` 区分，并重试同一操作补齐回执，不重开批准窗；`receiptConfirmed` 只在回执实际落箱后为真。写文件前关窗时无本次审批文件、台账、回执或审批审计写入；文件已写、台账提交前关窗时返回 `approval_window_closed`，带 `approvalFileWritten:true`/`ledgerPendingRecovery:true`，台账未变且不发送回执；批准与拒绝共享台账实际写入前请求/批准截止检查，提交内部读取跨窗同样关窗，文件已写时台账不变、不补发成功回执；台账提交后、通知前关窗时保留已提交裁决，带 `decisionCommitted:true`/`notificationPending:true`，不补发成功批准回执。同参数重放跨期时，只有历史操作语义匹配且当前台账的 `state`/`decidedAt`/`decidedBy`/`decisionSource`/`operationId` 也匹配本操作决定，才按 `receiptConfirmed` 披露：已确认只报 `decisionCommitted:true`，不再报 `ledgerPendingRecovery`/`notificationPending`；未确认报 `decisionCommitted:true`+`notificationPending:true` 且不可补发。当前台账不匹配（包括历史操作已确认但被读取门迁移为相反状态、尚待恢复迁移）时，即使历史操作已确认，也报 `ledgerPendingRecovery:true`，不报 `decisionCommitted`。批准过期后不补发成功批准回执；批准在读取回执邮箱期间过期且回执未落箱时，统一返回 `approval_window_closed`，保留 `decisionCommitted:true`/`notificationPending:true`，提示历史成功批准回执不可补发并请求方重发，不再要求重试同一决定，与终态分支的不可补发说明一致；回执邮箱读取跨期且抛错时同样返回 `approval_window_closed`，保留 `decisionCommitted:true`/`notificationPending:true`，不可补发且不要求重试；回执确认写入异常统一转换为 `approval_notification_pending`。公开的 `failureEvidence` 只给固定分类；票据与锁错误按固定错误类别、稳定 errno、票据摘要和逻辑锁种类投影，`safeErrorText` 对终止诊断做秘密形状、`username=`/`owner=` 赋值与绝对路径替换后仍可能保留其他自由文本，不承诺所有公开输出统一固定类别投影。慢读取后清单重新取时，可审批、已回答、可首次回投与可清扫四谓词分别裁决；损坏 `approvalFile` 台账永久保留且后续清扫跳过全部审批删除。外部文件轨无跨文件原子性，读取与提交之间仍可能被用户改文件；标记与票据双重存储故障无法同时保证精确归属、无重复和全队可用；子进程实际开始运行不同于 spawn 发起或 PID 报告。系统长时间挂起或时钟跳变时旧操作恢复后必须复验所有权，补偿本身失败可能留下可观察的待恢复租约，不承诺绝对互斥或补偿必然成功。

## 12. C8 离线任务转交（v0.7）

> 依据：E3（成员是回合制瞬态——就绪态零专属进程；优雅退出会摘除 peer 记录，
> 与「回合间隙无记录」在注册表上同形）。**空闲 ≠ 离线**：判定源全部复用现有机制，
> 不新开回池路径（stale sweeper 已做「撤销 attempt + 任务回 pending + 回执创建者 + 审计」）。

### 12.1 活性四态（`core/offline.ts` 纯函数，无 I/O、now 注入、无定时器）

| 证据（`scanPeers(root, now, {sweep:false})` 只读扫描） | 语义 | 判定 |
|---|---|---|
| 记录 `reason:'pid-dead'`（sid 持有进程亡、记录未优雅摘除） | **进程死**（硬证据，仅崩溃残留） | `liveness='pid-dead'` |
| 记录 `reason:'lastSeen-stale'`（pid 活、心跳过期；心跳 15s） | 进程活着但空闲/长回合 | `liveness='heartbeat-stale'`——**不是死** |
| 无记录（回合间隙 / 从未 peer 注册；优雅退出也会摘记录） | 未知 | `liveness='no-record'`——按空闲处理，**不可检出为离线** |
| `lastSeen` 新鲜 | 上次工具调用时刻 | `liveness='live'` |

**v0.10.0 第 5 轮增补（真实复测 mustFix #1）**：`pid-dead` 判定前多一道「注册表活 pid 一票否决」——peer 扫描落在 dead 分区、但注册表会话记录的 pid 活着（`sessionPid.alive === true`）时判 `heartbeat-stale` 而非 `pid-dead`（活证据优先：dead 分区记录可能是会话重启换 pid 不换 sid 的旧化身残留；判 `heartbeat-stale` 而非 `live` = 只证明进程没死、没有心跳证据，宁可不判进程死也不错判）。无该证据或 `alive=false` 时维持 `pid-dead` 不变。该判据同时进 `member-dead` 与 `xc_overview` 三视图成员行（`livenessSources` 展示面）——详见 §16.4。

`offlineVerdict(task, member, liveness, now, thresholdMs)`：

- `liveness === 'pid-dead'` → `{offline:true, evidence:'process-dead'}`（免 240min 空闲阈值）；
- 其余三态 → 仅当 `now - task.lastProgressTs > XC_OFFLINE_MINUTES`（缺省 240min，**长于 stall 120 与 stale 30**）才 `{offline:true, evidence:'idle-timeout'}`；
- `heartbeat-stale` / `no-record` / `live` 在阈值内 → `{offline:false, evidence:null}`（**活着但空闲不判离线**）；
- `member.state === 'removed'` → 直接 `{offline:false, evidence:null}`（已停机成员不参与离线判定）。

`task.lastProgressTs`（v0.7.2 C8-B2 修复起**落盘字段**，epoch ms）：每个进展点（建单 / 认领 / 状态转移 / blocked / unblock / 引擎回池）由 `teamstate.appendTaskHistory`（全部转移的唯一收口点）随 history 末条同步刷新，与 history 末条 ts 同值（冗余镜像，观测面可直读）。读取口径（`core/stall.ts lastProgressTs`，停滞检测与本判据共用）：history 末条 ts 与落盘字段中**较旧**的一个（二者正常恒等；仅外部改写才会分歧，取较旧者是「宁可提示、不漏报」的保守方向）；history 为空时退回 `createdAt`。v0.7.2 之前的存量记录无该字段 → 按 history 末条推导，自洽记录结果不变。

### 12.2 可达性如实声明

- **优雅退出与空闲在注册表上同形**（pipe.ts 优雅退出摘记录）——「用户主动关闭的会话」检不出离线，
  可检出的进程死只有崩溃残留。故 C8 的 lead 通知实际覆盖「成员崩溃」而非「成员主动离开」；
  主动离开靠 stale 回池 + createdBy 回执既有链路兜底。
- **崩溃残留的保留与回收（v0.7.2 F-02/C8-B1 修复）**：`pid-dead` 注册记录是进程死判据的唯一硬证据，
  因此**注册/改名路径（xc_identify）的 peer 扫描一律只读**（`scanPeers(..., {sweep:false})`）——此前默认
  惰性清扫会把**全部**死记录一并删掉，而 README 快速开始的第一动作就是 identify：「成员崩溃 →
  无人值守 → 任意会话重启后第一动作 identify」必然抹掉残留，紧接的首轮 stale 清扫只能看到
  `no-record`，task-offline 审计 / lead 转交通知 / overview offlineMembers 三样静默丢失（红队 c8b1
  实测：对照组四件套齐全、故障组全失）。死记录的回收改走**定向 GC**：认领（或改到）某花名时，只删
  该花名的死前任（其身份已被 `peer-name-reclaimed` 审计 + 新记录 `reclaimedFrom` 消费完毕），
  其余会话的崩溃残留保留给队内 sweeper 的离线判据消费（`sweepStaleTasksOnce` 的只读扫描）。
- **idle-timeout 分支窄可达**：`updatedAt ≥ lastProgressTs`，满足 240min 空闲的任务必已被 30min stale
  先回收（sweeper 常驻）——idle-timeout 只在「全员静默 ≥240min 后某会话重启触发首轮清扫」时命中，
  是兜底而非常规路径。**升级信号实际由 process-dead 证据产生。**
- 30 < 240 保证 stale 先动，C8 永不抢先、与 stale 无双闸竞态；豁免条件（在途 wake nonce）不动。

### 12.3 增量落点（复用 sweeper，无新闸）

1. sweeper 内对被扫任务算 `offlineVerdict`；`process-dead` 或 idle-timeout 命中的，除 createdBy 回执外
   **额外发转交通知**（邮箱消息 + 同一 wakePlan 机制），消息体带转交建议（用 `xc_dispatch` 重派——
   现有能力组合，不新增工具/动作）。收件人（v0.8.1 C6-BUG-4 修复）：属主**不是** lead → 通知 lead；
   属主**就是** lead 自己（founder 兜底同判）→ 通知崩溃者自己的邮箱无接收意义，改投**其他在册成员**
   （有 sessionId 的可寻址队友——队友才能认领回池的任务），无人可通知时只落审计；
   `task-offline` 审计**恒定落地**（v0.8.0 对「lead 自己离线」整体跳过通知+审计，而「lead 崩溃」
   恰是 C8 最该留信号的场景——红队 lane-b4：presweep status 已检出 pid-dead，sweep 却零 task-offline）；
2. `TaskEdgeOutcome` 增 `offline: OfflineMember[]`（进 `xc_report` 工具 payload 与 `task-offline` 审计事件）；
3. `xc_overview` team 视图挂 `offlineMembers` 块 + 文本行（`offline: <名>(证据, 名下任务 n 个 → 建议 xc_dispatch 重派)`）；
   阈值被钳制时挂 `offlineThresholdClamped` + WARNING；`XC_OFFLINE_MINUTES` 为 0/负数/非数字（回落内置缺省）时挂
   `offlineThresholdFallback` + WARNING（v0.7.2 C8-B4 修复，不再静默）。
4. 并发安全：全部裁决在 `withTeamLock` 内；peer 扫描在锁外只读做。

### 12.4 会话活性状态机与清扫联动（G-9/G-5，v0.9.0）

**活性真源**（`core/liveness.ts` 纯函数 + `core/registry.ts` 落盘属主）：`lastSeen` 是
「上次见过」，不是「正在运转」——会话状态机三态，其中 `dead` 为派生态不落盘。

**双轨分路（v0.9.1 r3 V090-01，V090-GUIDANCE-R3）**——自述与证言分开，活性豁免与新鲜度豁免也分开：

| 轨 | 文件 | 写者 | 用途 |
|---|---|---|---|
| 自述（display-only + 新鲜度输入） | `registry/sessions/<sid>.json` 的 `liveness`/`livenessTs`/`lastEventTs` | 引擎进程（hooks + 工具心跳）**同刻写**，但可被一次本地文件写伪造 | 三视图成员行展示；`lastEventTs` 可作为 stale 清扫与供给翻平的新鲜度豁免输入；`livenessTs` 仍只用于自述年龄/可信度 |
| 引擎证言（活性豁免输入 + 新鲜度输入） | `registry/witness/<sid>.json`（paths.ts `witnessFile`） | **只有引擎进程**：hooks 回合边界（`session-running`/`session-idle` 同源）+ `withPeerDrain` 包装层的队内工具调用心跳（30s 节流，dispatch/relay/report/claim 等一切被包装工具） | `sweepOwnerGuard` 活性豁免的**唯一**输入；stale 清扫与供给翻平另将其 `ts` 作为新鲜度证据 |

证言形状 `{sessionId, kind: "running"|"idle"|"heartbeat", ts}`：`running`/`idle` = hook 三态
迁移（回合起/止），`heartbeat` = 队内工具调用（引擎亲见）。`coerceSessionWitness` 对
**未来值整条拒绝且容差为 0**（v0.9.1 r4 V090-02：证言是引擎写入时刻的 Date.now()，与判定
同机同钟、无时钟漂移场景——r3 误继承自述的 5min 容差使伪造 `ts=now+4min` 的 age 为负、
恒满足 boundMs，单次写的豁免窗被放大到 skew+2×阈值，实测 360s vs 过去值 120s；5min 容差
只适用于自述记录）。纯函数 `sweepOwnerGuard` 同款防御（`witness.ts > now` 即不豁免，兜内联
构造路径）。裁决实证的攻击面（case1r3/case7br3）：成员自有 MCP server 全会话常驻
（15s 端点心跳），使「端点活性证词」（r2 修法）可被攻击者自己的存活 server 满足——故 r3
把 `sweepOwnerGuard` 的**活性豁免输入**收敛为引擎证言：一次外部写伪造自述记录**造不出证言**，
双文件伪造（连证言一起写）属活跃攻击（超出「一次本地文件写」的确认缺陷类，且留痕可见）。
v0.10.3 起，stale 清扫与供给翻平另允许 `lastEventTs` 作为**新鲜度豁免输入**；这不改变
`sweepOwnerGuard` 的证言-only 活性豁免口径，也不把 `livenessTs` 当作豁免输入。

**迁移事件**（engine.jsonl 新事件族，family=`liveness`；同态刷新不写事件——每个 prompt
只刷记录不刷日志）。键名刻意用 `prev`/`state`（不用 `from`/`to`——时间线 actor 取值链
占用这两个键，状态字符串会被误当行为方渲染）：

```json
{"ts": 0, "event": "session-running", "sessionId": "sess_6c244439", "prev": "idle", "state": "running", "name": "m3"}
{"ts": 0, "event": "session-idle", "sessionId": "sess_6c244439", "prev": "running", "state": "idle", "name": "m3"}
```

`prev` ∈ {`"running"`, `"idle"`, `null`}（null = 记录此前无活性字段）；`name` = boundName
（未注册省略）。时间线（`xc_overview({view:"timeline"})`）归一化 family=`liveness`，摘要 =
`<event> <name|sessionId>`。

**`session-idle` 的可选键 `reason`（v0.10.2，活性残留自愈）**：Stop 钩子的常态翻 idle
不携带该键（事件形状不变）；引擎自愈面用它披露翻转来源，取值两种——
`wake-child-exit`（唤醒生命周期监视观察到唤醒子退出而 Stop 钩子未及执行，见下）与
`stale-sweep`（看门狗注册表 stale 清扫，见下）。v0.10.3 起 `reason:"stale-sweep"` 另带可选 `pidState:"missing"|"dead"`，区分无 pid 与已死 pid；其它路径不携带该键。

**`session-idle` 的可选键 `source` 与 `turnId`（v0.10.6，中断后恢复空闲）**：中断恢复的迁移
事件另带 `source:"interrupt-marker"` 与 `turnId:<turn_id>`（该路径不写 `reason`；Stop 钩子与
其它自愈面不携带这两个键，既有形状不变）。会话记录同步新增两个**可选增量字段**：
`idleReason`（`"stop"` = Stop 钩子正常回合结束；`"interrupt-marker"` = 宿主取消标记恢复）与
`handledInterruptTurnId`（幂等台账：已处理过的中断回合 `turn_id`，registry 锁内三条件复验用）。
旧读者忽略这两个字段；其它 idle 写入方（`wake-child-exit`/`stale-sweep`）经 `markSessionIdle`
翻 idle 时会清除上一轮的 `idleReason`（自愈面不冒名 Stop 或中断恢复），`handledInterruptTurnId`
保留（去重台账不受影响）。中断恢复审计**尽力而为、至多一条**：迁移成功后写一条，审计写入
失败不回滚迁移、不重试，两步之间进程崩溃允许缺这条审计。

**自愈写入面（v0.10.2，残留修复）**：把自述 `running` 翻回 `idle` 的写入方从
「Stop 钩子」单点扩为四条——① Stop 钩子（常态不变）；② **唤醒子退出观测**
（`engine/wake.ts` `startWakeLifecycleWatch` ①：观察到唤醒子消失且记录自述
`running` 且 `livenessTs` ≤ 退出观测时刻、成员行压缩标记不新鲜、本轮未被重试轮
接管 → `markSessionIdle{reason:"wake-child-exit"}` + 证言 idle。选退出观测时刻作
自述上界的原因：本回合自己的 running 写入点全在 spawn 之后，以 spawn 时刻为上界
永远翻不掉本回合残留；观测之后才写入的自述属下一次唤醒的新回合，不翻。观测不到
退出〔helper 早夭未汇报 / direct 形态〕不翻，归看门狗与 stale 清扫兜底）。**监视器
寿命（联调 S2 修正）**：批次落定（回执全部 consumed/readAt/discardedAt）不再停表，
只关②假成功告警/③计数/④limbo 三面，① 退出观测继续到「观测到退出」或监视窗
（WAKE_INFLIGHT_MS 缺省 15min）末——真实派单流里 consumedAt 由成员 UserPromptSubmit
钩子在 spawn 后约 5s 写入，旧「落定即停」使①生产不可达。**pid 归属守卫**：记录 pid
缺失或正是已亡唤醒子才翻，同 sid 新一轮唤醒的 running 不误翻（锁外+锁内双点同源）。
翻转判据**两次同源**：锁外预判 + `markSessionIdle` 锁内复验（可选 `guard`，锁排队窗内
记录被改写为新鲜 running 则不翻；Stop 钩子路径不传，历史行为不变）；翻转失败
（registry 锁忙等满 waitMs / IO）**有界重试**（3 次、250ms 退避）后落
`wake-idle-flip-failed{teamId, to, sessionId, attempts, error}` 审计——唤醒目标必在
花名册上（豁免 stale 清扫）、无 pid 记录判亡链不可达，一次即弃可能留永久残留；
③ member-add 供给代写翻平（同 sid 重供给经 `applyLivenessTransition(…, "idle")` 翻平
旧化身残留，不落迁移事件，`member-added` 事件即审计锚；**存活豁免**：旧记录 pid 真判存活且
自述活回合时不翻平——供给超时后孤儿宿主进程仍可能跑真回合，与 stale 清扫同口径「pid 存活
不猜」，pid 仍剥掉；无 pid 的花名册残留不再归 stale 清扫（所有花名册成员一律豁免），由后续钩子事件或既有判亡链处理。**联调 S3 修正**：真实宿主里
probeSession 恒假（`session/messages` 只认本 app-server 实例已激活会话）→ sid 复用死代码、
重供给恒换新 sid，翻平的生产落点为**旧绑定 sid 的记录**（旧 sid 在 Phase 1 供给开始前捕获进供给计划，
判据/豁免同款——Phase 2 欢迎回合的自注册已把 names.json 改绑成新 sid，Phase 3 读当前绑定只能拿到新 sid）
——旧残留不孤立成孤儿 running）。**v0.10.3 翻平豁免**：旧记录无 pid 但 witness.ts 或 lastEventTs 在最近 60 秒内更新过（60_000ms 算新鲜、60_001ms 起不新鲜、未来值不算；witness 的 running/idle/heartbeat 任意 kind 均可），不翻平并落 `member-provision-flatten-skipped{sessionId,name,scope:"same-sid"|"old-sid",reason:"fresh-evidence",evidence:"witness"|"lastEventTs"|"both"}`；witness 读取 IO 失败时保守跳过。Phase 1 同时捕获旧记录 livenessTs，Phase 3 发现其已变化（含 undefined 语义）时不翻平，落同事件 `reason:"liveness-changed",capturedLivenessTs,currentLivenessTs`；旧 sid 缺失或等于新 sid 时旧 sid 块仍不进入。④ **注册表 stale 清扫**
（`engine/watchdog.ts` `sweepMembersOnce` 新增一类，花名册外 ∧ pid 缺失或不存活 ∧
running 自述超 60min〔2 × `LIVENESS_EVIDENCE_FRESH_MS` 推导，不新增配置〕∧ witness 心跳
不新鲜 ∧ lastEventTs 不新鲜 → `markSessionIdle{reason:"stale-sweep",pidState}`；证据窗
统一 60min，≤60min 为新鲜、>60min 为不新鲜，未来值不可信，witness 缺失/损坏视为无新鲜
证据、读取 IO 错误则跳过该条。**所有花名册成员一律豁免**（按成员行存在判定、不筛状态、
不要求带 pid），恢复归既有判亡链；带死 pid 的花名册外记录纳入本清扫。花名册使用清扫
开始时的快照（锁内不复验花名册），registry 锁内复验会话记录全部判据并重读 witness，
排队窗内任何记录/pid/witness/lastEventTs 变为新鲜或存活即放弃，不写记录、不落事件、
不写证言。花名册读取本身 fail-closed：teams 枚举非 ENOENT 失败 / 单个 team.json 读失败 / readTeam 回退到 team.json.bak = 花名不可知或可能陈旧 → 留痕 `watchdog-sweep-failed` 后本轮放弃清扫，绝不清空 roster 扩大清扫域）。

**⑤ 宿主取消标记检测（v0.10.6，中断后恢复空闲）**：用户手动中断回合时宿主不走 Stop
钩子，注册表残留 `running`——本写入方只读轮询宿主 SQLite（基目录取非空 `ZCODE_HOME`，
否则 `<homedir>/.zcode`；库路径 = `<基目录>/cli/db/db.sqlite`；`core/interrupt.ts
resolveHostDbPath`）的确定性取消标记，命中且过时效门槛即恢复 idle。判据（A 组）：
- **三条件命中（A1）**：本会话 `turn_usage` 最新一行（`ORDER BY started_at DESC,
  rowid DESC LIMIT 1`，同 `started_at` 以写入先后决胜）`status='cancelled'` 且
  `cancelled_by_user=1`，且 `session.last_outcome='interrupted'`——三者同时成立才算
  「该回合已被用户中断」；正常结束、错误回合、他因取消、其他会话的取消行均不命中。
- **时效门槛（A2）**：标记 `completed_at` 必须严格晚于会话记录的 `lastTurnTs`（本轮
  开始时刻）；等于或早于一律忽略，`lastTurnTs` 缺失/非法同样忽略。
- **轮询（A3）**：仅注册表自述 `running` 的会话才查询（`listRunningSessionRecords`）；
  3 秒一拍（`INTERRUPT_POLL_INTERVAL_MS`，不新增配置项）、`unref` 不拖进程退出、挂在
  MCP server 生命周期上（shutdown 停止）、上一拍未结束不叠加；每次只读新开连接、
  短超时、用完即关；临时性错误（locked/busy/表或列在查询中途变化）捕获后忽略该次
  轮询，不向宿主报错、不写审计。
- **降级（A4）**：库不存在、不是 SQLite、表或列缺失、权限不足、Node 版本不支持
  `node:sqlite`（需要 22.5 及以上；`engines` 仍为 `>=22` 不改，动态 `import` 用 try
  包住）——检测功能静默关闭，MCP server 启动阶段向 stderr 写一行原因（不进审计、
  不写 stdout），其余行为不变，60 分钟 stale 清扫保留为兜底。
- **原子迁移（B1/B5）**：`core/registry.ts markSessionIdleFromInterruptMarker` 在既有
  registry 锁内复读记录并复验三条件——① 仍 `running`；② `lastTurnTs` 存在且严格早于
  标记 `completed_at`；③ `handledInterruptTurnId` 不等于该 `turn_id`——三者同时成立
  才写（同一会话多个 MCP server 同拍读到同一取消行时靠此只迁移一次）；经既有原子写
  更新 `liveness`/`idleReason`/`handledInterruptTurnId` 并同步 idle 证言；审计见上
  （`source`/`turnId`，尽力而为至多一条）。
- **迁移后（B2/B4）**：调用一次既有补醒路径（§16.3 的 dispatch-resume/report-resume
  判定与执行，不新增消息类别）；检测与状态迁移本身不 spawn、不唤醒、不触发任何回合
  ——补醒可能唤醒别的空闲成员或在满足 interactive lead 既有条件时唤醒本会话，那是
  既有规则的结果。用户中断后马上又输入时，UserPromptSubmit 盖写的新 `lastTurnTs`
  让旧标记被 A2 忽略，正在跑的新回合不会被误翻（B3）。
- **边界（C1/C2，如实声明）**：检测延迟取决于轮询相位——3 秒间隔内的任意时刻，加上
  宿主持久化延迟（应用层实测约 30 毫秒，磁盘落盘时间未测）；宿主关闭、崩溃、断电
  不落该标记，不在覆盖范围（仍靠 stale 清扫与判亡链）；SessionStart 在标记之后改写
  `lastTurnTs` 时该标记被忽略、会话仍停留 running，由 60 分钟 stale 清扫兜底；需要
  Node 22.5 及以上，低于则检测关闭。

判忙面
（compact 闸 5/锁内复验、dispatch、quick-report、告警收件人、steer 分类）v0.10.2
起共用 `core/liveness.ts` 单一谓词 `sessionTurnInProgress`（语义与 `runningTrusted`
同源，**无年龄窗**——残留治理走翻 idle 与清扫，不走判定面降级）。

**引擎证言的心跳语义（G-5）**：证言由 registry 触到的各类引擎事件刷新——钩子回合边界
（SessionStart / UserPromptSubmit 标 running、Stop 标 idle）+ MCP 工具调用
（`withPeerDrain` 包装层标 heartbeat，30s 节流；dispatch/relay/report/claim 等一切被包装
的队内工具）。清扫侧口径：属主在 stale 窗口（`XC_STALE_TASK_MINUTES`，与任务 stale 时钟
同宽）内有过引擎事件 = 心跳代理，不再要求手动 `xc_report` 打卡（GAP t1「活跃等待裁决被
误扫」的修复）；他人投给属主的消息（to=member 类事件）**不算**属主心跳——防「反复戳死
会话」把僵尸任务永久挂在清扫域外。自述记录的 `lastEventTs` 与证言同刻写、仅作展示。

**清扫联动**（G-5，复用既有 sweeper，无新闸；`sweepStaleTasksOnce` 无锁预检 + 锁内重算
双层）：

1. 属主**引擎证言** `running`（回合执行中）且证言年龄 ≤ 2×阈值 → **暂停 stale 倒计时**
   （本轮跳过；GAP t17 长任务多轮误扫的修复）；
2. 属主证言年龄 ≤ 阈值（任何引擎事件：工具调用 / 回合边界）→ 心跳代理豁免，不再要求手动
   `xc_report` 打卡（GAP t1「活跃等待裁决被误扫」的修复）；他人投给属主的消息
   （to=member 类事件）**不算**属主心跳——防「反复戳死会话」把僵尸任务永久挂在清扫域外；
3. **无证言 / 证言年龄 > 2×阈值 → 照扫**（V090-GUIDANCE-R3 的有界条款：连续豁免超过
   2×stale 阈值仍无任何引擎事件则照扫，防「回合起了但永远不结束」的永久滞留）；
   `dead`（pid-dead 硬证据）立即失效不等衰减——C8 process-dead 快刀 + 转交通知口径不变；
   真僵尸（idle 且窗口内无事件）照扫（t19 边界与 v0.8 一致）；
4. `blocked` 不在 `SWEEPABLE` 清扫域的旧口径不变；
5. 豁免**必须留痕**（v0.9.1 V090-06）：每任务每超阈周期（epoch = floor(超阈时长/阈值)）
   一行 `task-sweep-deferred`（family=sweep；`{taskId, assignee, reason: "owner-running"|"heartbeat",
   peerLiveness, witnessAgeMin, staleMinutes, epoch, note}`）——预检全豁免跳过与锁内豁免同刻度
   去重（进程内台账），时间线/审计从此能回答「这单为什么一直没被扫」，而非逐 60s 节拍刷日志。
   `witnessAgeMin` = 证言年龄（豁免新鲜度）；`peerLiveness` 仅展示（端点活性非豁免输入）。
   **豁免可观测（v0.9.1 r4 V090-01 处置，V090-GUIDANCE-R4）**：连续豁免的累计期数进
   `xc_overview` 任务板——payload 任务行 `sweepExemptPeriods`（N = floor(超阈时长/阈值)，
   仅被豁免的超阈 SWEEPABLE 任务带）+ `sweepExemptReason`，team 视图文本增
   `Exempt: <taskId>(<reason>, 豁免 N×阈值)` 行（status 视图行序冻结、观测只在 payload）；
   成员行 `liveness.witness` = `{kind, ageMin}|null`（与清扫豁免**同一读取路径**的证言
   快照——「自述 state」与「豁免真实输入」并列，`state=running ∧ witness=null` 即伪造
   签名）。持续重写证言的活跃攻击是威胁模型边界（README 已知限制 20，v0.6 口径：不做
   对抗级防伪），可观测性保证 lead 可见异常长豁免。
6. **offline 通知文案分流**（v0.9.1 r3 V090-02）：转交通知按任务**是否真回池**分流——
   真回池（revokeAttempt 已重置回 pending）沿用旧文案「open task(s) requeued to the pending
   pool」；活性豁免滞留（任务仍在属主名下、未回池）如实写「open task(s) still held by
   "<成员>" under liveness exemption — NOT requeued; cancel via xc_team({action:"cancel"})
   or reassign via xc_dispatch」——旧文案对豁免任务是谎报（lead 按通知去待领池找不到任务）。
   帧载荷 `offline.tasks[]` 逐任务带 `requeued` 布尔（机器可读）；混合属主（部分回池部分
   滞留）写 split 文案并分别计数。
7. 豁免**不壅蔽 C8**（v0.9.1 r2 V090-05）：豁免只暂停**回池**，不遮蔽离线信号——豁免任务
   仍逐节拍算 `offlineVerdict`，命中（process-dead / idle-timeout）即照常 `task-offline`
   审计 + lead 转交通知；通知持久闸 = `task.offlineNoticeAt`（上次通知时刻；`now -
   offlineNoticeAt ≥ XC_OFFLINE_MINUTES` 才再通知——豁免任务不被清扫、会跨节拍持续命中，
   无闸则每 60s 刷一次 lead 邮箱）。字段未来值经 `plausibleLivenessTs` 读盘校验（伪造
   未来值压制通知在读盘即失效）。

**活性字段的信任规则（v0.9.1 r3 V090-01，durable boundary + 引擎证言）**：

- **未来值校验**（自述记录）：产品自写的活性时刻恒为写入时的 `Date.now()`，未来值只可能
  来自外部伪造/损坏。`coerceSessionRecord`（types.ts，读盘入口）对 `livenessTs`/
  `lastEventTs` 施加 `plausibleLivenessTs`：有限正数且 ≤ `now + LIVENESS_TS_FUTURE_SKEW_MS`
  （5min，同机时钟漂移容差），否则**整字段丢弃**（不整文件拒绝）。纯函数同规则防御纵深：
  未来 `lastEventTs` 不给心跳、观测面不钳 0 展示（`lastEventAgeMin=null`）；
- **证言未来值整条拒绝**（registry/witness）：`coerceSessionWitness` 对 `ts > now + 5min`
  或 `kind` 枚举外**整条拒绝**（读回 undefined = 无证言 → 不豁免）——证言是引擎写入时刻，
  无时钟漂移场景；
- **自述 vs 证言不一致审计**（r3）：自述记录声称 `running` 而证言不支持（无证言 / 证言止于
  `idle`）= 伪造签名——清扫面落 `session-record-anomaly`（family=liveness；`{sessionId,
  member, field, detail}`，进程内按状态根×会话×字段去重一次）。自述 running + heartbeat
  证言是引擎正常流（工具调用把记录拉回 running），不算异常；
- **端点活性仅展示（r3）**：`endpointLive`（peer 注册表 live）不再是豁免输入——成员自有
  MCP server 全会话常驻（15s 端点心跳），端点活性可被攻击者自己的存活 server 满足
  （裁决 case1r3/case7br3 实证：伪造自述 + 自有活端点 = 永久 owner-running 豁免）。
  字段保留供 lead 观测「自述 vs 端点」；`pid-dead` 仍是 C8 immediacy 硬开关（在场即豁免
  失效，不等证言衰减）。持续重写证言的活跃攻击超出「一次本地文件写」的确认缺陷类，
  同机进程伪造的完整防线仍在威胁模型边界外（§11.5 uservoice 同款口径）。

**观测口径（三视图统一）**：`xc_overview` 的 team / panel / status 三个视图对每个成员暴露
同形活性视图（单一实现 `memberLivenessView`）：
`{state: "running"|"idle"|"dead", stateAgeMin: number|null, lastEventAgeMin: number|null,
endpointLive: boolean, livenessSources: string[]}`（`endpointLive` 仅展示：peer 注册表端点
活性，非豁免输入——r3 起豁免只认引擎证言；`state` 取自述记录，`state=running` 而无对应
证言时审计面留痕；`livenessSources` = 四判据合判的证据来源，v0.9.3 C1 新增，见下）。

**四判据合判（v0.9.3 C1）**：`livenessSources` 列出本次活性结论实际依据的**新鲜**证据
（固定序，空 = 全静默）。四判据各自单独可判活，读取面与口径：

| 判据 | 证据 | 新鲜判据 | 备注 |
|---|---|---|---|
| `hooks-pid` | ① hooks 自述（`registry/sessions/<sid>.json` 的 `liveness=running` 且 `livenessTs` 可信）+ peer 扫描进程事实（`endpointLive`） | 自述带可信时刻 / 端点心跳新鲜 | `dead` 只由这一路的 `pid-dead` 产出 |
| `registry-lastSeen` | ② 会话记录 `lastSeen`（SessionStart/UserPromptSubmit 钩子经 `refreshSessionLastSeen` 刷新） | ≤ 新鲜窗（缺省 30min，与 stale 阈值同源，调用方按 env 注入） | 「上次见过」≠「正在运转」——只作判活证据，不改为 `state` |
| `engine-events` | ③ 引擎证言 `registry/witness/<sid>.json`（与清扫豁免**同一读取路径**） | 证言在窗内，`ts > now` 即拒（r4 容差 0） | 豁免输入不变（仍只认证言），此处只是把同一证据并进展示合判 |
| `mailbox-mtime` | ④ 成员邮箱文件 `teams/<teamId>/inbox/<key>.jsonl` 的写入 mtime | ≤ 新鲜窗 | 投递/消费确认都在动它；§12.4「他人投给属主的消息不算属主心跳」口径不变——**不作豁免输入** |

三条硬口径：① **全静默 → unknown**：四判据全无声时列表为空、`state` 落保守 `idle`，
**不自称 running**；② **`dead` 仍只认 pid-dead**：判死时列表为空（pid-dead 是「不活」的
硬证据，不是活证据），其余活判据压不过它；③ **合判是展示面合成**：不改 `state` 语义、
不清扫豁免（豁免仍由 `sweepOwnerGuard` 只认证言裁决，V090-01 r3 口径不变）。
- team / panel：payload `members[].liveness`（成员行暴露）+ 顶层 `liveness:{running,idle,dead}`
  计数 + 文本行 `liveness: running X / idle Y / dead Z`；
- status：文本行序冻结不加行，活性在 payload 顶层 `liveness:{running,idle,dead,byMember}`
  （`byMember` = 成员行等价物，值形状与 team/panel 的 `members[].liveness` 完全一致）；
- **peer 注册记录的删除一律显式**（v0.9.1 r2 V090-02）：`scanPeers` 缺省只读（死记录进
  `dead` 不删文件），删除仅限显式 `{sweep:true}` 与 claim 路径的定向回收
  （`reclaimDeadRecordsOfName`），**每一笔实际删除写机器全局清扫日志**
  `sessions/.sweeps.jsonl`（`{ts, sweptCount, swept:[{pid, sessionId, reason}]}`，
  core/peerregistry.ts `peerSweepJournalFile`/`appendPeerSweepJournal`——pid-dead 证据被
  谁/何时/按何死因清除，跨工作区可查；文件名不以数字开头，永不进 `/^\d+\.json$/` 扫描集）。
  按名寻址（xc_relay）/观测面/花名占用查询全部只读——崩溃残留不再被自家工具顺手抹掉。
  扫描不可用时降级为记录状态呈现（不猜进程死，观测面永不崩）。

**C4 panel 口径（v0.9.2）：任务计数改七态全量，文本与 payload 同源**：

`view:"panel"` 的 payload `tasks` 与文本 `tasks:` 行都由同一份七态计数渲染——键集恒为
`TASK_STATUSES`（`pending`/`claimed`/`in_progress`/`blocked`/`completed`/`failed`/`cancelled`，
未出现的状态记 0，形状稳定才能跨面对拍），不再有 v0.9.1 及以前的 `{pending, inProgress, done}`
三桶（`completed`/`failed`/`cancelled` 被并成 `done`、`claimed`/`blocked` 无键可落——同一时刻
status 视图给七态、team 板面按七态排序，三个面对不上账）。文本行格式与 status 视图的
`tasks:` 行同构（`tasks: pending 1 / claimed 1 / … / cancelled 1`），**三者数值可对账**：
panel `tasks` ≡ status `taskCounts` ≡ `team.tasks[].status` 真实分布（七态之和 = 任务条数）。
无 team.json 时七态全 0（不缺键）。

## 13. MCP stdio 传输层帧级拒收（v0.7.1 边界-5）

协议消息仍走 MCP SDK 的 stdio 传输；产品只在其上覆写**帧边界**行为（`GuardedStdioTransport`），
协议处理与 stdout 写路径原样沿用 SDK。帧级失败一律「显式 JSON-RPC 错误响应 + 传输不关 + 后续帧继续服务」：

| 帧形态 | 判据 | 回执 |
|---|---|---|
| 单帧 ≤ 32MiB 且可解析 | 正常路径 | 正常进协议层 |
| 单帧 > 32MiB（`MCP_MAX_FRAME_BYTES`） | ReadBuffer 溢出 | `-32700`，`id:null`（帧读不全，规范要求 id 为 null），message 说明上限值 |
| 行读全但读不懂（裸控制字节入 JSON 字符串 / 裸 `NaN` / 坏 JSON / 帧型不符 schema） | `readMessage()` 抛错 | `-32700`，**尽力取回请求 id**（坏行的 id 段通常完好；取不到才 `null`），message 说明「帧无法解析为 JSON-RPC 消息」 |
| 半行（尚无 `\n` 行界） | 缓冲里没有完整行 | **无回执**（帧还在途，不能把在途帧误判为坏帧）；行界补全后按合并结果处理 |

- 两类失败用**同一个错误码**（-32700，JSON-RPC 2.0 Parse error）：客户端对「读不动的大帧」与「读不懂的坏帧」
  看到同一种显式失败，不再一个静默丢弃一个有回执（v0.7.0 及以前坏帧 0 字节回执，只能靠超时发现）。
- 协议层（`onmessage`）抛错不归传输层：SDK Protocol 自己会给请求回错误帧，传输层不再重复回一条。
- server 进程**永不**因任何帧级失败退出（v0.5.1 CONC-2 纪律不变）。

## 14. 检查点、接手包与观测视图（v0.8）

> **平台事实（本节的由来）**：zcode 3.18.2 **无 PreCompact/PostCompact 钩子、无原生状态栏扩展点**——
> **无 PreCompact，故用「提醒 + 一键」**：不做自动压缩检查点、不能拦截压缩；压缩防护 = 「一键 `/xc-checkpoint` 服务端落盘 + UserPromptSubmit 轻量提醒」。
> 状态栏同理：无原生扩展点，「一眼瞭望」降级为 `xc_overview({view:"status"})` 紧凑文本视图（不是 UI）。
> 全部落在既有 10 工具面内——checkpoint → `xc_team` action；handoff → `xc_read` scope；timeline/status → `xc_overview` view；
> **0 新增工具、0 新增必填配置**（新阈值走代码常量 + 仅 1 个可关 env `XC_CHECKPOINT_NUDGE`）。
> 设计依据 [docs/DESIGN-V0.8.md](DESIGN-V0.8.md)；命令与技能口径见 README「工具与命令」与 `crosschat` / `longtask` 技能。
>
> **跨面 leadKey 口径（v0.8.1 M05，全节适用）**：凡本节（及 `xc_team` 的 lead 闸错误信封）出现 lead 标识，一律取 `leadKeyOf(team)`（`team.leadKey ?? founderKey`——无显式 lead 时 **founder 读作 lead**），不得直读 `team.leadKey ?? null`。覆盖：checkpoint front-matter `lead` 与身份章、handoff payload `identity.leadKey` 与文本章、status 文本行与 payload、team 视图 `members[].isLead` 与 `history:true` payload 的 `leadKey`、以及 `not_lead`/`not_authorized` 信封的 `leadKey`（与同一信封的 message 文案和门闸判据同源）。v0.8.0 只在部分面直读 `team.leadKey`，无显式 lead 时出现「payload `leadKey:null` 而同报文 `isLead:true` / message 展示 founder」的自相矛盾（29 红队 M05）。

### 14.1 检查点（checkpoint）

API：`xc_team({ action: "checkpoint", note?: "<一句话>" })`——只复用既有入参键 `note`（无新键、无必填项）。
权限：`identityStore.require`（未注册连接拒，与所有成员动作一致）；**不设 lead 闸**（每个成员只能写自己的目录，没有越权面）。
前置：team.json 不存在 → `no_team`（与 §4 的读面同族）；成员不在花名册仍可写，「身份」章如实记 `state: (not on roster)`（检查点的价值是落盘，不阻断）。
副作用面：检查点文件写入 `<root>/checkpoints/<me>/`，审计经 `logEngineEvent` 写入 `<root>/logs/engine.jsonl`；不写 `.nudge` 节流标记、team.json、邮箱或任务状态机，也不唤醒。提交段会取团队锁，锁内复验成员身份与 SID、重读任务板并立即写入检查点，滚动删除、残留 `.tmp` 清扫与可能较慢的采样都在锁外。这与 handoff 的只读展示面不同：后者不落检查点。只读容量采样全程不写磁盘缓存，同进程窗口内复用上一次的内存样本，只刷新设备水位，跨进程或出窗后先读磁盘缓存，磁盘缓存缺失或过期时才完整采样，冷缓存不建目录、过期缓存不改字节与 mtime。

**采样与提交顺序（v0.10.13）**：进入任何慢采样之前先按当前成员身份拒绝被接管淘汰的旧会话（`identity_stale`）；工作树（检查点不跑整仓 `git stash list`）、邮箱、容量与任务 journal 尾部读取（`readTaskJournalTail`）等可能较慢的采样全部在锁外完成；进入提交段后先重读任务板复验成员身份与 SID，并以锁内重读的任务板（我的任务/待领池/依赖/身份）立即构建并写入检查点，滚动删除与残留 `.tmp` 清扫在写盘成功后的锁外执行，锁内不做慢 I/O。git 工作区成功时追加 `## 8. 工作树`，持久文件不列具体路径也不展示整仓 stash 计数；非 git、无 git、超时与失败不追加该章。compact 对检查点归属做独立核验（见 §17 闸 6）：时刻归属与身份归属两条都成立才算有效，旧格式或解析不出按 `unknown` 保守处理。

**改名时随花名搬迁**（v0.8.1 C2-B3）：`xc_identify` 改名成功（两轴都落地）后，`checkpoints/<旧名>/` 整目录搬去
`checkpoints/<新名>/`（含 `.nudge` 节流标记；best-effort——搬失败只在改名回执披露旧路径，不阻断改名、不谎报成功）。
改名守卫保证板面干净、邮箱无未读，检查点目录是该成员仅存的每名状态——搬过去，默认 self 接手包的「最近检查点」
七要素才不因换名静默丢失（v0.8.0 及以前旧目录原地成孤儿，不再被任何工具面引用）。

路径：`.crosschat/checkpoints/<agentKey>/<ISO8601>.md`。stamp = ISO8601，`:` 与 `.` 折成 `-`（Windows 合法且字典序 = 时间序）；
`<agentKey>` 一律先过 `sanitizeKey` 再过断言级复核（`core/archive.ts` `safeSegment` 同款防御纵深，新模块内自带一份，不修改 archive.ts）；
调用方只许经路径构建器取路径，禁止自行 join。

**同毫秒并发的占位（v0.8.1 C1-B01 修复）**：「一次调用一份文件」由**排他创建**保证：候选 stamp 先做存在性预检（快路径），
落盘用 `core/atomic.ts` 的 `writeFileExclusive`（同目录 temp + `link`，目标已存在即 EEXIST 让位）——两个同刻并发调用不会
互相静默覆写（v0.8.0 的「stat 预检 → rename 落盘」两步之间有竞态：双方都报成功、同一路径、先发者内容消失；红队同刻探针
6/10 + 11/25 轮稳定复现）。输家按毫秒进位重选（≤ `CHECKPOINT_STAMP_COLLISION_MAX = 1000` 次）；进位轮次记入结果的
`stampCollisions` 并审计 `checkpoint-stamp-collision`；候选位全占满才抛错（`checkpoint_write_failed`），**绝不静默覆写**。
**残留 `.tmp` 清扫（v0.8.1 C1-B02 修复）**：被杀进程会在目录留下 `<ISO>.md.<pid>.<uuid>.tmp`（原子写的 temp；击杀落在
「temp 已写、link 未成」之间；红队 10 次击杀 6 次残留且旧实现永不清扫）。每次写检查点时按**年龄**清扫（`now - mtime > 60s`
才删——在途写是毫秒级生命周期，并发写者的 temp 不会误删）：清掉的份数审计 `checkpoint-tmp-swept`，清扫失败只审计
`checkpoint-tmp-sweep-failed`（不阻断已成功的写入）。`.nudge` 与非 `.tmp` 文件不在清扫域。

**滚动（冻结）**：每 agent 保留最近 **20** 份（`CHECKPOINT_KEEP_MAX = 20`，代码常量，无 env）——列该目录 `*.md`、按文件名升序
（= 时间升序）、删除最旧的 `len-20` 个。`.nudge` 与非 `.md` 文件不在删除域；`archive/<name>/` 完全不受影响。
删除失败**不阻断已成功的写入**：审计 `checkpoint-prune-failed`，payload 附 `pruned: 0` 与 `pruneError`（写盘成功这一事实不被删除失败抹掉）。

**文件格式（冻结：front-matter + 7 章；git 工作区可追加第 8 章）**——单文件、UTF-8、以 `\n` 结尾（`archive.ts` 同款原子写纪律）：

```md
---
agent: alice
team: default
lead: alice
createdAt: 2026-11-15T18:00:00.000Z
taskCounts: {claimed:2, in_progress:1, blocked:1}
unread: 3
capacity: {watermarkPct: 23.5, freeGb: 7.2, level: GREEN}
---

## 1. 身份
## 2. 我的进行中任务（claimed / in_progress / blocked）
## 3. 待领池（前 10，priority → createdAt）
## 4. 最近 journal（每任务末 5 行 + 路径）
## 5. 未读摘要（urgent 优先，最多 5 条）
## 6. 建议下一步
## 7. note
```

| 面 | 冻结规则 |
|---|---|
| front-matter | **7 个键固定且每行必现**：`agent` / `team` / `lead` / `createdAt` / `taskCounts` / `unread` / `capacity`；`taskCounts` 恒含 `claimed`/`in_progress`/`blocked` 三键（0 也写）；值内含换行或 `---` 的入库前折成单行（防 front-matter 被注入撑破） |
| `lead` | `leadKeyOf(team)`（`team.leadKey ?? founderKey`——无显式 lead 时 **founder 读作 lead**，v0.8.1 M05：与 status/team/handoff 三面同源；仅团队记录异常缺 founder 时才写 `(none)`，不写 null，保持标量） |
| `capacity` | `{watermarkPct, freeGb, level}`；`level` **不是**采样/判定函数的产物（`capacity.ts` 的 `CapacityVerdict` 只有 `{red, violated, detail}`），由新代码推导：`verdict.red === true` → `RED`、`false` → `GREEN`、挂载返回 null → `UNKNOWN`（并写 `watermarkPct: n/a, freeGb: n/a`，写盘继续）；`watermarkPct` = `watermark*100` 保留 1 位、`freeGb` 保留 2 位。checkpoint / handoff / status 三处共用同一推导助手，不得各写一遍 |
| 章标题 | `## 1. 身份` … `## 7. note` 七章、顺序固定、编号固定 |
| 「我的进行中任务」 | `OPEN_TASK_STATUSES`（claimed/in_progress/blocked）∧ `assignee === me`；`最后进展` = `lastProgressTs` 转 ISO + 相对分钟；blocked 追加阻塞原因；无进行中任务记「（无进行中任务）」 |
| 「待领池」 | `status === "pending"`，按 `sortTasksForBoard`（priority → createdAt）取前 10；依赖列 `-`=无依赖、尾缀 `!`=依赖未终态；池共 M 个时末行记「（待领池共 M 个，列前 10）」 |
| 「最近 journal」 | 每任务取 `.crosschat/tasks/<taskId>/journal.md` **末 5 个非空行**；最多覆盖 10 个任务（超出记「（另有 N 个任务 journal 未列入）」）；文件缺失记「（无 journal：<path> 不存在）」——**不得静默跳过**；读取失败记「（journal 读取失败：<path>）」不影响其他章 |
| 「未读摘要」 | `readUnreadMailbox` + `urgentFirst`（C1 读取序）取前 5；每条只记 `[urgent?] <from> | <正文首行截断 80 字符>（<msgId 短 8 位>）`——**只抄索引不搬原文**（与 `ARCHIVE_PREVIEW_MAX_CHARS` 同纪律）；超出记「（另有 N 条未读…）」；读取失败记「（未读读取失败）」并在 payload `warnings[]` 披露 |
| 「身份」章 sessionId | **全量渲染**（v0.9.2 V090-15：v0.9.1 及以前 `slice(0,8)` 在 `sess_`/`sess_dwf-` 前缀下恒等退化、不同成员的检查点显示同一串，与 team.json / `xc_overview` 成员行的全量口径矛盾）；`lastSeen` 仍是 ISO + 相对分钟；msgId 摘要列仍短 8 位（uuid 前缀不撞、无身份寻址职责） |
| 「建议下一步」 | 由 `stallSuggestion` + 依赖未满足项 + 单在途任务规则提示 + 容量 RED 建议行拼装；无项时记「（暂无：按 journal 指针继续）」 |
| 「note」 | 上限 **500 字符**（与 evidence note 的长度钳同口径）；控制字符折空格；缺省「（未提供）」 |

**返回面（文本 + JSON 双层）**：文本一行 `Checkpoint written: <path> (<bytes> bytes, <openTasks> open task(s), <unread> unread, capacity <level>).`；
payload `{ path, createdAt, tasks, unread, capacity, bytes, pruned?, pruneError? }`（`tasks` = 我的开放任务 `[{taskId, status}]`，
`capacity` = `{watermarkPct, freeGb, level}` 或 `null`）。

**失败路径**：目录/文件创建或写失败 → `checkpoint_write_failed`，payload 带 `path` + 首因错误，**不返回成功**（不得假装落盘）。

**审计事件**（`core/log.ts`）：`checkpoint`（`{teamId, agentKey, path, bytes, openTasks, unread, pruned}`）、`checkpoint-write-failed`、`checkpoint-prune-failed`；
v0.8.1 起新增三条披露事件（payload 冻结形状不增不减，披露只走审计）：`checkpoint-stamp-collision`（`{teamId, agentKey, path, stamp, bumped}`——同毫秒并发撞名进位）、
`checkpoint-tmp-swept`（`{teamId, agentKey, removed}`——残留 `.tmp` 清扫掉）、`checkpoint-tmp-sweep-failed`（`{teamId, agentKey, error}`）。

### 14.2 检查点提醒（无 PreCompact 的替代；UserPromptSubmit 注入）

**注入点**：`hooks/prompt-submit.ts`——在既有未读提醒块之后、单出口 `emitAdditionalContext` 之前追加一支独立 `try/catch`
（照 peer 块的「失败只审计不阻断」范式）。提醒行进 `blocks[]`，**stdout 契约不变**：仍是一行 JSON、仍只有一个 `additionalContext` 键。
**零注入块也输出（v0.8.1 C1-B03）**：`blocks[]` 为空时同样 emit 一行 `{"additionalContext":""}`——契约是「恰一行 JSON、恰一个键」的
**恒定形状**（v0.8.0 零块时 stdout 为空串，`JSON.parse` 直接失败，形状随内容有无而变；空串 additionalContext 对宿主即无注入语义）。

**判据（纯函数 `checkpointNudgeDecision`，先命中先返回，保证负例可逐条单测）**：

| 序 | 条件 | `reason` | 提醒？ |
|---|---|---|---|
| 1 | `env.XC_CHECKPOINT_NUDGE === "0"` | `disabled` | 否（开关可关） |
| 2 | `openTaskCount === 0`（我的 `OPEN_TASK_STATUSES` 任务数） | `no-active-task` | 否（负例：没活干的成员不被提醒） |
| 3 | `lastCheckpointAt !== null && now - lastCheckpointAt <= 30min` | `within-threshold` | 否（负例：刚写过不重复提醒） |
| 4 | `lastNudgeAt !== null && now - lastNudgeAt <= 30min` | `rate-limited` | 否（负例：30min 内最多一次） |
| 5 | 其余 | `emit` | 是 |

- 常量：`CHECKPOINT_NUDGE_MINUTES = 30`（提醒阈值与节流窗同值，代码常量，**不做 env 化**——多一个旋钮就多一份走查面）。
- `lastCheckpointAt === null`（从未写过）按 age = ∞ 处理 = **该提醒一次**（由第 4 条把噪声钳在每 30min 一次）：
  功能目的就是「压缩前盘上已有一份」，从不落盘的成员更该被提醒一次。该裁决已写成命名断言（`lastCheckpointAt=null ∧ openTaskCount>0 ∧ lastNudgeAt=null → emit`；
  以及 `lastCheckpointAt=null ∧ lastNudgeAt=now → rate-limited`，证明它仍受 30min 节流）。
- **开关**：`XC_CHECKPOINT_NUDGE=0` 关闭（仅此一个 env，不进插件设置面、不是必填项）。
- **注入文案**（一行）：`[zcode-crosschat] 建议先 /xc-checkpoint（距上次检查点 <ageMin>min）——长期任务随时可能被压缩，先落盘再继续；不需要可设 XC_CHECKPOINT_NUDGE=0。`
  `lastCheckpointAt === null` 时 `<ageMin>` 渲染为 `从未`，文案改为「尚未落过检查点」。
- **节流标记**：判为 `emit` 时先把 `now` 写进 `.nudge`（原子写，best-effort）再注入；标记写失败仍注入（提醒比记账重要），只审计 `checkpoint-nudge-marker-failed`。
- **agentKey 来源**：钩子先 `boundNamesForSession(stateRoot, sessionId)` 取 `names[0]`（与未读提醒同一机制）；取不到（未注册会话）→ 不提醒。
- 读路径全部无锁（纯读，与 `hooks/shared.ts` 的 unreadSummary 同纪律）；负例**不记审计事件**（避免每回合刷审计）。
- 钩子侧任何异常 → `auditHookFailure(stateRoot, 'prompt-submit-checkpoint-nudge', error)`，会话永不因钩子失败。

### 14.3 接手包（handoff packet）

API：`xc_read({ scope: "handoff" })` ｜ `xc_read({ scope: "handoff", id: "<taskId|花名>" })`（**不新增入参键**，复用既有 `id`）。
权限：`identityStore.require`；team.json 不存在 → `no_team`。

**`id` 解析（顺序固定，命中即止）**：① `id` ∈ `team.tasks[].id` → `filter:{kind:"task"}`；
② `sanitizeKey(id)` ∈ `team.members[].key` → `filter:{kind:"member"}`；③ 都不是 → `invalidParamsError`，文案给合法形态 + 至多 10 个现存 taskId / 花名候选。
花名查 checkpoint 目录时过 `sanitizeKey` + 断言复核；清洗后与原文不同 → 该成员 `checkpoint` 记 `null` 并在 `warnings[]` 说明。

**七要素（payload 七个键，冻结）**：

| 键 | 形状 | 数据源 |
|---|---|---|
| `identity` | `{agentKey, teamId, leadKey, role, memberState, isLead}` | `readTeam` + 成员记录；`leadKey` = `leadKeyOf(team)`（`team.leadKey ?? founderKey`——无显式 lead 时 founder 读作 lead，v0.8.1 M05：与 status/team/checkpoint 三面同源，v0.8.0 直读 `team.leadKey ?? null` 会渲染 `lead: (none)` 而 status 展示 founder，自相矛盾）；`memberState` 走 W2 访问器（`m.state ?? "ready"`，DESIGN-V0.2 §6.5）——`xc_identify` 入册的记录本就不落 `state` 字段，v0.8.1 起在册成员恒得其生命周期态（缺省 `ready`），只有**不在册**才 `null`（文本面记 `(not on roster)`；v0.8.0 直取原始字段，对在册成员恒报 not on roster，与 checkpoint 身份章矛盾——29 红队 M02） |
| `tasks` | `[{taskId, title, status, attempt, assignee, lastProgressTs, blockedReason?}]` | 我的（或 id 过滤后的）`OPEN_TASK_STATUSES` 任务 |
| `pool` | `[{taskId, title, priority, dependsOn, unmetDependsOn}]` | `pending` ∧ `sortTasksForBoard` 序前 10；`priority` **恒在**（缺省 `normal` 的旧记录在此归一，v0.8.1 C2-B8——JSON 序列化会丢 value 为 undefined 的键） |
| `unread` | `{count, urgentCount, top:[{msgId, from, subject}]}` | 分视角（见下表）；`subject` = 正文首行截 80 字符 |
| `capacity` | `{watermarkPct, freeGb, level, sampledAt} \| null` | `sampleCapacity` + `judgeCapacity`；`level` 由新代码推导；整体失败 = `null` + `warnings[]` |
| `checkpoint` | `{path, createdAt, ageMin, bytes} \| null` | 该 agent 目录最新 `*.md`；`createdAt` 取 **front-matter `createdAt`**（v0.8.1 C2-B4：外部拷贝/还原会重置 mtime，而 front-matter 是产品自写的事实），缺失/不可解析才回退 mtime；无 = `null` |
| `suggestions` | `string[]`（≤5） | `stallSuggestion` + 依赖未满足等待项 + 单在途任务规则提示 + 认领建议 + 容量 RED 建议行（同款文案，不造第二套） |

**`id` 三视角下七要素的冻结语义**（视角必须在输出里自明：文本面加一行 `视角：self | task <id> | member <name>`，payload 带 `filter:{kind,id}`）：

| 要素 | `id` 缺省（self） | `id=<taskId>` | `id=<花名>` |
|---|---|---|---|
| `identity` | 调用方自己 | 调用方自己（受领人信息在 `tasks[].assignee`） | 调用方自己 |
| `tasks` | 我的开放任务 | 仅该任务一条（不限 assignee、不限状态，终态也出，供复盘） | 该成员的开放任务 |
| `pool` | pending 前 10 | 同 self（接手决策需要备选池） | 同 self |
| `unread` | 我的箱前 5 | 我的箱里该任务的件前 5；0 条时记「（我的箱里没有该任务的未读）」 | 该成员的**计数** `{count, urgentCount, top: []}`，payload 附 `unreadWithheld:"subjects"` |
| `capacity` | 机器级采样 | 同 self（容量是团队级事实） | 同 self |
| `checkpoint` | 我的目录最新一份 | 该任务受领人的目录最新一份（无受领人或无检查点 → `null`） | 该成员的目录最新一份 |
| `suggestions` | 全局（我的任务 + 池 + 容量） | 仅该任务（停滞/阻塞/依赖未满足/单在途规则提示；不含认领池建议） | 该成员名下的任务逐条给建议（含单在途任务规则，v0.8.1 C2-B9：该成员有在途且池有对其可认领项时，以第三人称给「<花名> 需先 xc_report 收尾当前任务（<id>）再认领 <id>」——读者不一定是该成员，不下走不通的祈使句）；无开放任务记「（该成员无开放任务）」 |

**预算与按章截断（不得静默丢要素）**：常量 `HANDOFF_BUDGET_CHARS = 4000`（代码常量，不进配置）。
恢复告警与待回池提示也计入最终 4000 字符预算：回滚任务号按完整项截断，并披露 `N more rolled-back task id(s) omitted`，全量保留在 `stateRecovery.rolledBackTaskIds`；`shownChars` 为最终文本长度。先按基础帽渲染七章（tasks ≤5、pool ≤10、unread.top ≤5、suggestions ≤5、subject 80 字符），基础帽本身生效时在文本内披露
（「（另有 N 条未读…）」「（待领池共 M 个，列前 10）」）。超限 = **固定降级序列**（逐步重算，命中即停）：

1. `pool` 整章降为一行「（待领池按 4000 字符预算略去：xc_overview 看板）」；
2. `unread` 降为「未读 N 条（urgent M）」计数行；
3. `tasks` 只留第 1 条 + 「（另有 N 条我的任务略去）」；
4. `suggestions` 只留第 1 条；
5. 仍超限 → 整体文本按预算硬截，末行标注。

每级降级都要**留名**：payload `truncated: {budgetChars, shownChars, droppedSections: string[], cappedItems: Record<string,{shown,total}>}`；
文本末行 `[已按 4000 字符预算截断：略去/缩减 <名称…>；全文用 xc_read(scope:"inbox") / xc_overview / xc_read(scope:"task") 取]`。
**静默丢弃 = 验收失败**。降级序理由：`identity`/`tasks`/`suggestions` 是「接手」最小集，最后才动。

**payload 与文本面同帽**（v0.8.1 C2-B5）：`tasks`/`pool`/`unread.top`/`suggestions` 四个数组在 payload 里按**同一降级级**裁切，
`cappedItems.shown` 恒等于对应 payload 数组长度、`total` 为未裁全量；任一章被裁（基础帽或降级）`truncated` 即在场
（v0.8.0 的 cappedItems 描述文本层而 payload 保留全量，只读 JSON 的消费方会误判「没丢」）。JSON 面因此随降级序列同步收缩，
不被 4000 字符预算放行。

**审批门一致性**：`tool_request` 帧不得在接手包露出原文——未过门的转办请求帧 subject 渲染为
`[tool_request 审批门控帧]`（实现冻结值，`core/checkpoint.ts` `checkpointUnreadRef`；观测面包漏原文等于给 §11 的门开侧门）；
checkpoint 第 5 章同样只出索引（同一遮蔽助手）。


**空 self 包的连续性指针**（v0.8.1 C2-B3）：默认 self 接手包三要素（tasks/unread/checkpoint）全空、而花名册里有成员的会话
已不在场（peer 轴只读扫描判定：roster sessionId 与花名均无活记录）却持有这三类状态时，`suggestions` 首位给一条 continuity
建议（`continuity: 你的接手包为空，但花名册有不在场成员持有状态：<名>（N 开放任务/M 未读/有检查点）……先
xc_read({scope:"handoff", id:"<该成员名>"}) 寻回`），payload `warnings[]` 同步落同义一行——「新花名 identify 接手」的落地
点不再是一张静默白纸（数据仍可经成员视角寻址，v0.8.0 是默认面不给指针）。有自有任务/未读/检查点的成员不出该提示；
会话仍在场的持有者不出（它的活它自己干）。
**接手流程口径**：新会话 `xc_identify`（1）→ `xc_read({scope:"handoff"})`（2）→ 按 `suggestions` 直接 `xc_claim` 或续作（3），
**计数 = 真实 invoke 次数**。前提：`xc_claim` 只接 pending（非 pending 得 `task_not_pending`）；对仍归属他人的
in_progress/claimed/blocked 任务须同名 `xc_identify({takeover:true})` 或等 stale 清扫回池——`suggestions` 必须按任务真实状态
给可达指引，**不得给出走不通的指令**。

### 14.4 时间线视图（timeline）

API：`xc_overview({ view: "timeline", limit?: 20, offset?: 0 })`——免注册（overview 豁免纪律）、**不写 snapshot.json**（纯派生视图）。
读取：尾部窗口读——`stat` 得文件大小；> `TAIL_READ_MAX_BYTES`（256 KiB）时只读末段，否则全读；按 `\n` 切行后**丢弃窗口首行**
（可能被截断的半行）；解析复用 `core/jsonl.ts` 的 `parseJsonl`（坏行跳过；`jsonl.ts` 零改动）。

归一化字段（冻结）：`{ts, event, family, actor, taskId, summary}`。
`actor` 取值序（v0.8.1 冻结；29-v080 红队 C3-B1/M03 修复）：`agentKey ?? by ?? createdBy ?? approvedBy ?? from ?? assignee ?? member ?? to ?? null`——
`approvedBy`（tool-approval 的批准者）压 `from`（请求方/发送方/行为方），`from` 压 `to`（接收方），`member`（task-offline 所涉成员）垫在 `assignee` 之后；
v0.8.0 冻结链缺后三键，dispatch/message/tool-approval/tool-executed 等事件的 actor 落到接收方 `to` 或置空（审计核心「谁干的」系统性错配）。
`taskId` 归一（v0.8.1 C3-B5 文档化）：只接受非空字符串原样取之；**非字符串类型（数字/布尔/对象/null/缺省）一律归一为 `null`**（事件本身保留、不丢行）。
`summary` = 每族一个确定性模板，缺字段时退化到事件名本身——**永不为空串**；dispatch 族的「by」位只认显式派单方键
（`createdBy ?? by ?? from`），缺省时省略 by 子句（不渲染 `dispatch → X by X` 的自指句）。

| family | event 名 |
|---|---|
| `dispatch` | `dispatch`、`dispatch-refused` |
| `claim` | `claim` |
| `report` | `report` |
| `sweep` | `task-swept`、`revoked-stale`、`task-sweep-deferred`（v0.9.1 活性豁免留痕，§12.4） |
| `offline` | `task-offline` |
| `approval` | `tool-approval-request`、`tool-approval`、`tool-expired` |
| `tool` | `tool-request`、`tool-executed`、`tool-result-rejected` |
| `lead` | `lead-set`、`lead-transfer`、`lead-release` |
| `member` | `member-added`、`member-add-started`、`member-add-failed`、`member-stopped`、`member-archive-written`、`member-archive-failed`、`member-provision-timeout`、`member-takeover` |
| `liveness` | `session-running`、`session-idle`（v0.9.0 G-9，§12.4）、`session-record-anomaly`（v0.9.1 活性字段异常审计） |
| `other` | 其余全部（含 `status`/`inject-budget`/`inbox-check` 等高频噪声事件） |

`limit` 缺省 20、上限 100；`limit > 100` 钳到 100 并披露 `limitClamped: {requested, applied}`。
**排序**（v0.8.1 C3-B2 修复）：按 `ts` **降序**（稳定排序；同 `ts` 保反向文件序 = 后写者在前）——v0.8.0 按文件行位置反向，
非单调日志（手改/合并/多写者时钟漂移）下「newest-first」承诺与所显示时间戳矛盾；产品自身追加时序下两者等价（真实日志零逆序）。
`offset` 语义 = **自最新往回跳过 N 条**（与板面「自头部偏移」不同，工具描述与字段级 describe 都写明，防误用）。该指针是**位置游标**
（v0.8.1 C3-B7 披露）：日志实时追加时游标相对漂移——续读可能**跳号**（追加量 ≥ 偏移差）或**重叠**，静态日志下才精确；
需要严格不重不漏就加大 `limit` 一次取足。截断尾注文本与本节双面披露该语义。
预算：`receiverInjectBudget` + `batchWindowCount` 对 `JSON.stringify(entry).length` 开窗；刻度优先取**调用方经 `xc_identify` 逐会话声名的
`contextChars`**（§8「逐会话覆盖声明值」；v0.8.1 C3-B8 修复——v0.8.0 的 timeline 只认 env，逐会话声明被忽略），回落 env `XC_CONTEXT_CHARS`/200k。
请求 `summary:"wake"` 时：总预算小于 17 字符只返回按预算截取的短披露行；否则正文预算为总预算减 17（换行加一行短披露），正文按渲染后的实际长度整行适配——先从最旧的事件行起整行丢弃，再依次丢跳过披露、尾窗披露、截断披露，表头最后让位，不按字符硬切；表头与截断披露里的数字随保留行数重算，截断披露里的字符数为正文预算（与载荷 `truncated.budgetChars` 同值）。超限给 `truncated: {shown, total, budgetChars}` + 续读指针 `xc_overview({view:"timeline", offset:<shown+offset>})`；`truncated.budgetChars` 为正文预算。因整行适配丢弃行或总预算小于 17 时载荷 `truncated` 必有，`shown` 为保留行之后的绝对位置（原本没有 `truncated` 时新建），载荷 `events`、`count` 只含文本保留的事件行；一条完整事件行都放不下时不给续读指针，截断披露写明本次没有可续读的位置，`shown` 等于 `offset`。摘要上限为余量减一，渲染器下限也放不下时只展示短披露；正文为空时不带前导换行。不请求摘要时预算与输出口径不变。
**跳过披露**（v0.8.1 C3-B3）：窗口内非空行中未能归一化的条数（坏 JSON 行 + 形状不符：非对象/缺 `event`/`ts` 非有限数）计
`skippedEvents`，>0 时随 payload 与文本视图披露——`total` 只计归一化成功事件，两者相加才与窗口内非空行数对账（空行按 `parseJsonl` 纪律不计）。
**尾窗披露**（v0.8.1 C3-B6/M04 修复）：文件确被尾部窗口截断（size > `TAIL_READ_MAX_BYTES`）时，**每一页**都披露
`tailWindowBytes` + `olderEventsOmitted: true`（v0.8.0 只在「窗口内事件 < limit+offset」的远 offset 末页披露，默认首页看不到）——不假装看全历史。
文本视图对日志派生字段做控制字符清洗（C0/C1 折空格，v0.8.1 C3-B4）；JSON payload 保持原值（`JSON.stringify` 正常转义）。

**唤醒失败摘要（v0.10.13）**：`xc_overview({view:"timeline",summary:"wake"})` 在同一只读尾窗上附加 `wakeSummary`，不写 snapshot、不发消息、不唤醒。先按目标与 nonce 合并，再按目标与稳定原因代码归并；只有 `wake-degraded` 与带原因的 `wake-failed`/`wake-retry-failed` 能提供 nonce 的失败原因，`wake-skipped`/`wake-retry-skipped` 等非失败事件不提供原因，也不挤掉已有具体原因，仍按自身原因保留分组。同一失败的具体原因覆盖无原因记录（多个具体原因以最后一条为准）；缺 nonce 按事件计并披露 `counting:"nonce-or-event"` 与 `uncorrelatedEvents`。原因分 `auth`、`quota`、`rate-limit`、`transport`、`capacity`、`busy`、`disabled` 七类，未收录代码归 `unknown`；`provider-auth`/`provider-quota` 分别对应认证与额度，失败行上的裸 `quota` 归额度。分类直接识别失败行，不要求先有通用唤醒失败证据：先排除至少一个 `response`/`usage` 非 null、且无 `isError:true`/`is_error:true`、`success:false` 或非空 `error` 的成功响应（`error` 为 null、空串/纯空白、false、0、空对象或空数组时按无错误；允许日志级别等前缀）。键名大小写敏感，按实现字面只认双引号的 `response`、`usage`、`error`、`is_error`、`isError`、`success`；单引号键与 `Error`/`Response`/`Usage` 等大写变体不认。无外层括号或 JSON 解析失败（截断、尾逗号等）时，按行内带引号的键识别。大候选共享 `max(24 KiB, 日志长度 × 2)` 的字符预算，只对超过 64 行的候选计费；预算耗尽后大候选整块不提取续行证据，范围内行首失败行只取该行本身，它在范围内的后续续行同样不并入；范围结束后的行按原规则归属当前失败块；范围内可独立解析的小对象仍按各自形状判定，小失败对象（含非空 `error` 字符串、`isError:true`、`is_error:true`、`success:false`）仍计为失败证据。再识别失败行；失败行自身按完整规则分类，带 ISO 时间戳（含方括号）或 `ts` 的失败行另开失败块。`INFO`/`DEBUG`/`TRACE`/`WARN`/`WARNING` 行、普通时间戳事件行与 `ts` 事件行是块边界；完整中性 JSON 顶层带 `ts` 时同样按对象级事件边界切断前一失败块，无 `ts` 的状态对象仍可作为续行；续行只认 HTTP/status 语境的状态码或 `APICallError`、`insufficient_quota`、`RateLimitError`、`AuthenticationError` 等结构化标记，裸词不在续行生效。续行带 HTTP/status 语境的 5xx 才参与传输状态码判定；timeout/connect 续行只认 errno 风格错误码与含 Timeout/Connect/Connection/Network 且以 Error 结尾的结构化错误名，`Timeout Error`、`failed to connect`、`connection reset` 等散文变体不算。传输证据仍优先，但仅对收紧后的续行证据生效。完整 JSON 优先采用结构化 `status`/`statusCode`，数字状态码须有 HTTP/status 语境；非 JSON 文本的 5xx 匹配排除路径段、带扩展名 token 与标识符或数字后缀（如 `req1503`、`req_503`）；显式 HTTP/status 429 优先于同一失败块内的裸 502/503 数字，但跨失败块的显式 503 仍归 transport。状态码须有 HTTP/status 语境，端口、路径与标识符中的数字不参与；文件系统 `unauthorized access`（盘符、UNC、带引号、POSIX 与相对路径）不算认证，已确认传输证据时不再改判认证或额度。`wake-failed`/`wake-retry-failed` 可选携带稳定原因，`error` 保留脱敏后的原始正文；审计、生命周期账、邮箱消息、回执 note、`spawnFailReason` 等错误文本出口统一先脱敏再截断，`wake-retry.reason` 与重试 `trigger` 只写 `target-member-changed`、`session-not-found` 等稳定分类码，原始诊断只留本地输入日志、不进入审计 reason/trigger。已有供应商分类时不进入自由文本 `session not found` 重试。失败按块独立完成结构化状态与同块优先级裁决，再跨块选择最终类别；结算按最终类别决定告警资格，首块限流不吞掉后续独立失败块中的 503。`WAKE_REASON_CLASS` 收录 `compact-target-changed`、`target-member-changed`、`session-not-found`、`steer-target-unconfirmed`、`message-delivery-claim-failed` 等新原因码并归 `unknown`。新原因码若未登记也归 `unknown`；`wake-retry` 成功事件不进入失败摘要，重试 `trigger` 不参与原因归并。供应商失败的回执与摘要按稳定 reason 生成固定说明，不复制日志正文、路径或任意 `note`；`wake-degraded` 记录稳定原因与固定恢复指引，不保存原始日志证据，原始诊断只留本地源日志。原始 `logs/wake-*.json` 是被唤醒进程标准输出/错误输出经继承文件描述符直接落盘的输入日志，不经插件脱敏，可能含会话自己打印的凭据形状文本；引擎会读取它提取失败证据，但审计、生命周期账、邮箱消息与回执出口均经统一脱敏出口，不原样复制原文。认证与额度降级只写审计；任一供应商原因经生命周期监视判定后，该监视器的慢唤醒、假成功与 limbo 路径均不再发消息或唤醒。限流、认证与额度等供应商失败不主动发邮件、不唤醒；生命周期监视与失败侦听均遵守该静默约束。只有真正传输、容量等告警按既有规则通知，同一 nonce 不重复外发；已有 provider reason 的 `wake-failed`/`wake-retry-failed` 告警与 lead ticket 只含稳定 reason 与固定恢复指引，不含原始日志证据。转办审批门的 `wake-skipped` 安全抑制不计入失败组；旧的无原因 `wake-failed` 仍归 `unspecified`，不重新推断。每组含 `to`、`reason`、`class`、`count`、`lastAt` 与可选 `retryAfterMs`、`note`；`note` 仅在该组存在带 reason 的 `wake-degraded` 时出现，取稳定 reason 对应的固定恢复指引，不回显历史事件 note，也不用后续无原因记录挤掉。最多 20 组，超出计 `omittedGroups`。`observedFrom`/`observedTo` 标明观测窗，`olderEventsOmitted` 与 `skippedEvents` 沿用尾窗披露；日志不可读时 `available:false`，不伪装成零失败。完整的单行与多行失败 JSON 对象等价处理，多行以紧凑单行形式提取；完整中性 JSON 只按对象级语义判定，不回落片段正则，紧凑与缩进格式一致，嵌套 `success:false` 不触发失败结算。失败对象同样触发失败记录、租约释放与自动重试，并按同一份文本参与供应商原因分类；失败行只认行首 `Error` 或以大写字母开头、以 `Error` 结尾的异常类名，`onError:`、`hasError=` 这类键名行不计，失败对象解码值里的文件系统 `unauthorized access` 路径与 `status401` 这类标识符不归认证失败。完成形状的行是失败块的硬边界，该行及其后的行不并入该失败块；失败块之后的完成证据从块的最后一行之后开始找。

**v0.9.0 新事件族冻结（集成道收口，替换并行期占位段）**：组 A（活性与清扫）的会话活性事件族
`session-running` / `session-idle` → family `liveness`（§12.4 冻结，迁移键 `prev`/`state`；v0.10.2 起 `session-idle` 增可选键 `reason`，见 §12.4）——已并入上方
family 表与 `TIMELINE_FAMILY_BY_EVENT`（core/timeline.ts）。组 B（配置/唤醒/送达）新增事件
`config-malformed` / `wake-retry` / `wake-retry-failed`（`wake-skipped` payload 增 `wakeGateSource` /
`configWarning` 可选键）**不扩 family 表**——与既有 wake 系事件（`wake-child`/`wake-failed`/`wake-skipped`）
同入 `other` 族，actor 取值序沿用上方 v0.8.1 冻结链不改。组 C 本版自有的
`message-withdrawn` / `message-withdraw-rejected`（§7.1）同入 `other` 族，不扩 family 表
（表变更属渲染面；`TIMELINE_FAMILY_BY_EVENT` 之外的事件一律回落 `other`，见 core/timeline.ts `timelineFamilyOf`）。

### 14.5 紧凑状态视图（status；替代状态栏）

API：`xc_overview({ view: "status" })`——免注册、不写 snapshot。单块紧凑文本，**行序冻结**：

```text
team: default | lead: alice | members: 3 (offline 1)
tasks: pending 2 / claimed 1 / in_progress 2 / blocked 1 / completed 3 / failed 0 / cancelled 0 | stalled 1
capacity: GREEN | 水位 23.5% 可用 | 并发回合 2 | sampledAt 2026-11-15T18:00:00Z
checkpoint: alice=12min前, bob=180min前, carol=(none)   # carol 无检查点也列出（记 (none)）；carol 亦可以是调用方本人
unread: alice=3, bob=0, carol=1
```

口径（必须与真实状态一致；**复用而非重写**）：任务计数 = 按 `team.tasks[].status` 全量计数（七态一个不漏）；
`stalled` = `stalledTasks` 计数（阈值钳制/非法回落两级披露：payload `stalledThresholdClamped`/`stalledThresholdFallback` + 文本 WARNING，v0.8.1 C4-F2——`XC_STALL_MINUTES` 的 0/负数/非数字不再静默回落 120min，与 offline 家族拉齐）；`offline` = `offlineMembersMount` 成员数
（阈值钳制/非法回落两级披露：payload `offlineThresholdClamped`/`offlineThresholdFallback` + 文本 WARNING；v0.8.1 C4-F1 前 status 只有 WARNING 无 payload 键，与 team 视图不对称，现已同键）；`capacity` = `capacityMount`——挂载返回 null 时写 `UNKNOWN`
（不写 GREEN，不谎报水位），RED 时附 `COMPRESS_ADVICE_LINE`（C9 原句复用）；`XC_MEM_WARN_WATERMARK` 越界（0/负数/≥1/非数字）时 capacity 块附 `memWarnWatermarkFallback:true` + 文本 WARNING（v0.8.1 C4-O1，不再静默按缺省判定）；`checkpoint` = 对 `me`（已注册时）与**所有花名册成员**列「年龄 min 前」
（**精确分钟**，v0.8.1 C5-BUG-C5-02：v0.8.0 按 min/h/d 阶梯向下取整——26h 渲染成「1d前」，与 handoff 文本/payload 的
精确 `ageMin` 跨面粒度不一致；年龄取数 = `now - front-matter createdAt`，缺失/不可解析回退 mtime，与 handoff 同源，C2-B4），
无检查点记 `(none)`（**不省略**——与 `unread` 行的「对每个成员」平行，谁还没落检查点一眼可见；v0.8.1 C4-F3：v0.8.0 散文写「所有有检查点的成员」而同节示例含 `carol=(none)`，文档自相矛盾，实现与示例口径一致故以散文对齐示例，非改行为）；`unread` = 对每个成员 `readMailbox` + `countUnreadFor`
（与板面同口径——观测面必须自洽）。
预算：`receiverInjectBudget` + 固定降级序（`unread` 行 → `checkpoint` 行 → `offline`/`stalled` 明细行 → `capacity` 明细行），每级留名披露 `truncated`。
v0.9.0（G-9）增量：payload 顶层增 `liveness:{running,idle,dead,byMember}` 块（成员活性，§12.4 口径）——**文本行序冻结不加行**（活性只在 payload；`byMember` 值形状与 team/panel 的 `members[].liveness` 完全一致，三视图同源 `memberLivenessView` 单一实现）。

### 14.6 发出未读（status 视图的「发出未读」行与 `outbox` 负载；v0.10.6）

API：`xc_overview({ view: "status" })` 的「发出未读」行——`unread` 行之后的下一行（已注册调用者才有；无队或调用者未注册时该行与 payload 的 `outbox` 块都不出现，视图其余部分沿用既有行为）。

**只读保证（v0.10.6 的存在理由）**：纯按需拉取的只读观测——零消息、零唤醒、零写入：不写任何文件、不产生任何消息、不唤醒任何会话、不改变任何消息的状态，不靠回执/通知/状态同步消息实现「对方读没读」。邮箱读取用**不落审计的只读形态**（`core/mailbox.ts` 的 `readMailboxQuiet`）：坏行/拒帧处理不写 `malformed-lines`/`frame-rejected` 审计、不落拒帧盘；overview 的 team/panel 视图与 handoff 邮箱扫描只累计普通邮箱 `mailboxMalformedLines`/`mailboxRejectedFrames` 坏行/拒帧计数；`xc_read({scope:"mail",statusOnly:true})` 另覆盖 held 坏行并计入同一诊断字段，status 视图本身不披露这两项计数。

口径：统计**本队每个成员主箱**（`inbox/<key>.jsonl`；隔离区 `<key>.held.jsonl` 不枚举不读取——发送时已回执 held）里 `from === 调用者` 的消息；状态真源只用 `messageStatusOf(message, false)`——只计 `queued` 与 `delivered`（已进对方邮箱但无 `readAt`、无 `consumedAt`、未作废）；`injected`（已进对方回合）、`read`（对方读过）、`discarded` 不计；他人与系统消息不进入计数与收件人列表；拒收（`refused`）需要引擎凭据判定，纯读面不读 engine.jsonl，被拒的消息不落收方主箱、天然不计数。

排序与截断：收件人按各自最老一条的时间**从早到晚**排序，最老时间相同按收件人名称字典序升序；文本行与 payload `recipients` 同序、同截断——**最多列 8 个**，超出时第 8 个之后接「 等共 K 个收件人」（K = 全量收件人数）；`outbox.unseen` 恒为全量数（不随截断缩水）。文本格式：`发出未读：<unseen> 条——<收件人1> <n1>（最老 <时长>）、<收件人2> <n2>（最老 <时长>）…`；时长复用 peers 面的 `relativeAge`（「N 分钟前」）；排序按原始 `oldestTs`，不按渲染文本。0 条时写 `发出未读：无`。payload 形状：`outbox: { unseen: number, recipients: [{ to: string, count: number, oldestTs: number }] }`。预算降级序列里「发出未读」行与 `unread` 行同级（第一级换占位行并在 `truncated.droppedSections` 留名；payload `outbox` 不随文本降级缩水）。

降级与耗时：某个成员邮箱读取失败（权限/IO 意外）只让该成员贡献为零，不让整个视图失败（不区分「空」与「读失败」）；坏行/超长行按既有邮箱读取口径跳过。大邮箱**不做尾部扫描优化**：最老的合规消息可能在文件任意位置，正确性要求全量扫描——成本与既有 unread 计数同阶（每成员一次邮箱读），如实声明。

### 14.7 只读工作树事实（v0.10.13）

`xc_read({scope:"handoff"})` 可只读采集当前工作区的 git 事实：分支、短提交号、已暂存/未暂存/未跟踪计数、stash 计数与主要路径（最多 8 条，超出另计）；`xc_team({action:"checkpoint"})` 采集分支、短提交号与当前目录计数（不列具体路径，也不运行整仓 `git stash list`，`stashCount` 为 `null`）。JSON 字段为 `worktree`；文本不输出文件内容。采样使用 `git --no-optional-locks status --porcelain=v2 -z --branch`（交接包另跑 `git stash list`），共用 3 秒总预算，stash 单读失败为 `null`，不阻断其余事实。工作区与状态根无目录关系时不采样，也不回退到状态根所在目录；状态根在工作区之内时照常采样；工作区在状态根父目录之内时照常采样（会话工作目录在仓库子目录、状态根在仓库根的常见布局）。

检查点在成功识别 git 工作区时追加 `## 8. 工作树`，且不落具体路径、不展示 stash 计数；工作区与状态根无目录关系时也追加该章并标明未采样与原因；非 git、无 git、超时与失败不追加该章，payload 仍可按 `kind` 保留降级结果。交接包把工作树行插在第 6 章之后、第 7 章「建议下一步」之前；未提交统计限定当前目录，交接包的分支、提交与 stash 为整仓口径；总数按状态条目独立累计，staged/unstaged/untracked 三类可重叠。预算不足时先去路径与 stash 明细、只留计数，再略去工作树行并在 `truncated.droppedSections` 记 `worktree`，JSON 的 `worktree` 不因文本裁切而删除。此后继续既有 pool → unread → tasks → suggestions → 正文硬截的降级序。

## 15. v0.9.1 增量：文件引用（G-10）/ spawn 前容量闸（G-12-b）/ 消费确认（G-12v3）

> 本节是 v0.9.1 三组修复中【组 C 传输与容量】的协议下沉处（refs + 容量闸 + G-17 结论），
> 并冻结组 A（消息可靠性）的消费确认契约供跨组对拍。工具面仍**恰 10**、命令 8、
> **0 新增必填配置**（本节所有旋钮都是可选高级 env，见 §9）。

### 15.1 消息文件引用 `refs`（G-10：跨会话传文件 = 传引用，不传内容）

**缺口事实**（2026-11-19 实测）：消息通道是纯文本 JSON（帧硬闸 1 MiB + 注入预算
16k 字符），`[img]` 是工单系统语法、crosschat 注入面不渲染——「消息送达但图不可见」。
合规解法（符合文件真源架构）不是附件区也不是 base64 内联，而是**消息带引用**：

`xc_relay({to, msg, refs:[{path, sha256?, mime?, note?}]})`——队内轴与 peer 轴均可选带。

- **path 必须是工作区内真实普通文件**：复用 `xc_report` evidence 的三道硬闸（同一实现
  `mcp/tools-relay.ts resolveMessageRefs`，锁外现算——sha256 是慢操作，§2.7-4）：
  ① 越出工作区 → `evidence_path_outside_workspace`；② 目录/设备文件 → `evidence_not_a_file`；
  ③ 不存在/不可读 → `evidence_file_missing`。三个错误的 payload 都带 `field:"refs"`
  （标明触发面，与 evidence 门的键集只差这一个键）。
- **sha256 缺省由工具现算**（流式，不整文件读进内存）；声明值与现算值不符 →
  `evidence_checksum_mismatch` 整单拒绝（hex 大小写不敏感、首尾空白忽略）。
- **整单拒绝语义**：任一条不过 → 一个字节都不落箱（调用方可直接重试，无副作用）。
  空数组 `[]` 按「未声明」处理（不落空键）。
- **note** 可选性显式（省略按空串入库；控制字符清洗为空格、长度钳 500 字符，与
  `sanitizeEvidenceNote` 同口径）；**mime** 仅提示（如 `image/png`），不参与任何判定。
- **不做的事**（红线）：不内联文件内容、不做 base64、不新增工具、不新增必填配置、
  不改消息通道的纯文本 JSON 形态。文件真源架构不变——引用指向的文件才是内容真源。

落箱真源：队内轴 `TeamMessage.refs`（`core/types.ts`；`xc_read` 的 JSON entry 经
`{...m}` 展开原样可见）；peer 轴 `PeerQueueItem.refs`（`core/peermsg.ts`）。

**渲染面**（`core/peerenvelope.ts`，信封内、正文后、闭标签前；提示句逐字节冻结）：

```text
[文件引用] 以下是发送方已核验的工作区内真实文件（sha256 可复算核对）——用 Read 打开该路径查看，内容不内联本消息：
- ref: <path> | sha256:<hex> | mime:<类型> | note:<摘要>
```

真引用块只由消息元数据渲染一次；正文内嵌的伪造引用块（提示句逐字 + `- ref: ` 前缀行）
一律先剥离再重包（`stripForgedRefsMarkup`，与 INTERRUPT 横幅/回信指引同一「信任工件
只在引擎渲染面出现一次」纪律，V090-13 同族）。

**payload 回显**（队内轴；键集冻结，值为占位；契约测试按 `Object.keys` 对拍）：

```json
{"messageId":"<messageId>","delivered":"mailbox","note":"<attemptWake 回执 note 原文>","refs":[{"path":"<path>","sha256":"<hex>","note":"<摘要>"}]}
```

`note`（v0.9.5 A4/V094-06）：attemptWake 回执 note 的**原样透传**——mailbox 降级路径
（wake 关闭/分层闸/在途/容量闸/spawn 失败）承载「已落邮箱、本次未唤醒（投递时刻的状态）」
与降级原因；wake 态承载「已发起（非送达确认）」口径；duplicate 路径无 note
（不落键）。人可读行（`renderMessage`）按同一 note 分流渲染，不再写
"delivered via mailbox"（与 `mailboxOnlyNote`/`renderDeliveryOutcome` 同一口径）。

resolved 引用条目的键序冻结为 `path` / `sha256` / `mime`（仅声明时）/ `note`（恒在，
可空串）；`duplicate` 路径不回显 refs（返回的是既有件，其引用集可能与本次不同——
不虚报「这条带了新引用」）。

**peer 轴载体边界（如实声明，同 urgent 既有纪律）**：管道 `MsgFrame` 白名单冻结
（`transport/frames.ts` 封闭字段集，混合版本端点对未知字段整帧拒收），因此 refs 只随
**文件退化**队列项携带。`via=pipe` 时 payload 带 `refsCarried:false` + 摘要行说明
（「文件引用只在文件退化路径生效……或改走队内轴」），`via=file` 时 `refsCarried:true`：

```json
{"msgId":"<msgId>","to":"<peer 名>","receipt":"pending","via":"file","axis":"peer","refs":[{"path":"<path>","sha256":"<hex>","note":""}],"refsCarried":true}
```

**去重口径（v0.9.1 V090-12 同族增量）**：`findDuplicateMail` 命中后，若本次显式带了
refs 而既有件的引用集不同（JSON 逐字节比对），**不判 duplicate**——「同一句正文 + 一张
新截图」必须真达收方（否则 payload 报着新 refs、收方看到的旧件无引用）。无 refs 的
普通同文仍按原语义去重。键函数在 `engine/wake.ts`（组 A 文件域），比对在调用侧
`mcp/tools-relay.ts`（不改键函数）。

### 15.2 spawn 前容量闸与 `wake-deferred`（G-12-b：容量只警不拦 = 死亡螺旋）

**缺口事实**：RED 判定本身正确（仲裁 3：单回合预估与含进程树成本同量级，早先「预估高
4-5 倍」的批评被推翻），但 `attemptWake` 不读 capacity verdict——内存枯竭期继续 spawn
无头 `--resume` 子进程 → 更多 OOM（当日 wake-failed 16+、水位 8.9%、并发 13）。

**闸门位置**：`attemptWake` 步骤 3.8，在分层唤醒闸 / 在途 nonce / 成员状态门 /
spawn 配置闸之后、`createWakeNonce` **之前**——前面的门都不触发时才值得采样
（采样有 60s 缓存窗，成本 = 一次文件读 + `os.freemem()`）。与组 A 的边界：**容量闸在
spawn 前，消费确认在 spawn 后**（§15.3），两者互不覆盖。

**判据**（G-12-b 原文「水位<硬底或边际预估>freeBytes」）：
① `judgeCapacity` 任一规则命中（watermark 硬底 / session-limit / turn-concurrency，
degraded 样本只评 watermark——不虚报）；
② **边际预估**：单回合预估 `XC_TURN_ESTIMATE_BYTES` > 当前 `freeBytes`（再起一个无头
回合也放不下）。

**动作**：不 spawn、不写 nonce、不盖租约（跳过路径不留 15min 在途标记，与成员状态门
同纪律）→ `delivered:"mailbox"` + payload `wake-deferred` 块 + engine 事件
`wake-deferred` + 冷却窗。冷却窗内再来的唤醒不重复采样、不 spawn（RED 期的重试风暴
本身是放大器）；窗到期重新采样，转 GREEN 即删本键域的冷却记录、下次唤醒立即通行。

**v0.9.2 增量（34-v091验收 V091-13/14/15/18/19，五条 mustFix 全落本闸）**：

- **C3 冷却键分域**：冷却记录落 `capacity/wake-deferred.json`，形态为
  `{version:2, entries:{"<teamId>|<收方>|<urgent|normal>": {until, sampledAt, scope, …}}}`
  ——键 = teamId + 收方 + 紧急度（`wakeCooldownKeyOf`）。v0.9.1 只按 stateRoot 一个键：
  一个成员的 RED 把全队唤醒（含紧急 relay、含别的 team）在窗内一并静默转 mailbox，且窗内
  连 `judgeCapacity` 都不跑。v0.9.1 的平铺记录（无 `version`/`entries`）**不迁移**，按损坏
  处理 → 重新判定（最坏多采样一次，不把旧格式误读成别域的挡门）；损坏/过期 → 重新判定，
  不因冷却文件坏掉而永久挡唤醒。
- **C3 窗内沿用明示**：窗内命中时 `detail` 追加 `cooldown-reuse` 行，写明「未重采样，
  detail 与水位是 `<ISO 时刻>` 首次判定时刻的快照（按当时 env 阈值与水位判定），不是此刻
  读数」——兑现「跨面可对账」：五个观测面全绿而唤醒决策面称 capacity-red 时，读者能看出
  后者引用的是旧快照（V091-19）。
- **C3 冷却 env 上钳**：`XC_MEM_WAKE_COOLDOWN_MS` ≤ 3600000ms（1h，`WAKE_CAPACITY_COOLDOWN_MS_MAX`）。
  非法值（非数字/负数）→ 回落内置缺省 120000；超上钳 → 按上钳生效；两者都在 deferral
  `detail` 里写一行（`cooldown-clamped:` / `cooldown-env:`），**不静默**（V091-15 实测
  `999999999999` 曾照收 = 277777.78h）。
- **C2 degraded 披露**：CIM 不可用（采样成功但拿不到进程树）时进程类规则不评，且**放行
  路径也落事件** `wake-capacity-degraded`（`{degraded, watermark, freeBytes, detail, note}`；
  每状态根持续降级期间只落一次，采样恢复即除名）。此前「进程类规则未评」的 detail 只在
  判红时随 `wake-deferred` 落盘，GREEN 时被整体丢弃——宿主 CIM 坏了而闸静默放行，运维
  零线索（V091-14）。面板文本同口径：degraded 样本的「常驻树 / 并发回合」显示
  `n/a（CIM 进程采样不可用，未评）`，不显示 0（0 会被读成「此刻没有回合」的断言）。
- **C1 进程归类**：headless-turn 只认**唤醒子标记**（`WAKE_CHILD_COMMAND_MARKER` = 唤醒
  prompt 的冻结回执前缀，随 `--prompt` 进命令行、CIM 可见；env 标记 `XC_WAKE_CHILD=1` 由
  `spawnResume` 注入、只达子进程，CIM 读不到他人 env 故不作采样判据）。原「`zcode.cjs` ∧
  ¬app-server ∧ ¬--surface」形态规则**已删除**——它把 README 文档化的用户 CLI 误归回合树，
  单个 >800MB 的用户 CLI 即判 session-limit 红、合法唤醒被静默转 mailbox（V091-13）。
  无标记的 `--resume` 命令行归 main：宁漏计并发回合，不制造假红。
- 采样意外（os 读数异常等）→ **fail-open** + `wake-capacity-probe-failed` 事件（不因观测
  故障永久挡住协作唤醒）。

**`wake-deferred` payload 块**（键集冻结，值为占位；契约测试按 `Object.keys` 对拍）：

```json
{"reason":"capacity-red","detail":["watermark: 可用内存 8.9% < 预警线 15.0%（XC_MEM_WARN_WATERMARK；可用 2.79GB / 总 31.30GB）"],"watermark":0.089,"freeBytes":2790000000,"cooldownMs":120000,"retryAfterMs":120000,"cooldownActive":false}
```

**engine 事件 `wake-deferred`**（键集冻结，行级 `ts` 除外）：

```json
{"event":"wake-deferred","reason":"capacity-red","scene":"message","teamId":"default","to":"b","watermark":0.089,"freeBytes":2790000000,"detail":["<命中规则明细>"],"cooldownMs":120000,"retryAfterMs":120000,"cooldownActive":false,"wakeGateEnabled":true,"gateEnv":"off","urgent":false}
```

`gateEnv` = `XC_MEM_WAKE_GATE` **原值**（未设/空串 = `null`）——v0.9.2 C5/V091-18 兑现
`wakeCapacityGateEnabledFromEnv` 注释里的承诺：布尔 `wakeGateEnabled` 分不清「我没配」与
「我配错了」，原值可以（示例值 `"off"` 表示运维显式关闸；`"true"`/`"yes"` 等非 `off` 值都
按开启处理并原样落盘）。`urgent` = 本次唤醒是否紧急（冷却键域的第三维；与 `wake` 事件
的 `urgent` 同口径，恒在而非仅 true 时在场——键集冻结要求形状稳定）。

**env**（均可选，缺省即工作；`XC_MEM_WAKE_GATE=off` 关闸回到 v0.9.0「只警不拦」行为）：
`XC_MEM_WAKE_COOLDOWN_MS`（缺省 120000）、`XC_MEM_WAKE_GATE`、判据复用
`XC_MEM_WARN_WATERMARK` / `XC_TURN_ESTIMATE_BYTES`（§9）。v0.9.3 起这三个闸旋钮
（预警线/单回合预估/闸开关）亦可走工作区 `.crosschat/config.json` 的 `capacity` 段，
优先级 file > env > 内置默认、每次现读——见 §15.7。

**如实边界**：① 闸只挡**唤醒**（spawn），不拦 pull——消息照常落邮箱，收方自己的回合
随时可读；② 派单面的「RED 期排队拒绝」需在派单工具面接线（`mcp/tools-tasks.ts` 属组 B
文件域），本版只在 wake 层给出 deferral 块 + 冷却窗，派单回执经既有 `note` 字段透出
原因与 `retryAfterMs` 窗口；③ 容量采样本身是设备级读数（`os.freemem` + CIM 进程树），
宿主若限制进程枚举则降级为只评 watermark（既有 degraded 口径）。

### 15.3 消费确认 `consumedAt` 与 limbo（G-12v3 机制 B；组 A 域实现，本节冻结契约）

**缺口事实**：`deliveredAt` 在 spawn 成功瞬间盖（fire-and-forget），子进程在成员回合
**消费内容前**死亡（内存红线 OOM / 宿主重启杀无头子进程）→ 消息已盖投递章、从未被读、
且因不再是 unread 而永不被未读注入钩子呈现。生产 4 实例经收方行为实测**零动作**。

**契约**（实现 = `core/mailbox.ts` / `engine/wake.ts` / `hooks/*`，组 A 文件域）：

- `TeamMessage.compactTarget?`：内部对象身份 `{key, sessionId, joinedAt?, provisionedAt?, provisionAttemptId?}`，仅检查点请求等压缩控制信封使用。读箱、补醒与钩子注入均按 key、SID、加入/供给时刻、供给代次与 ready 状态核对；对象不匹配时保留历史、由读箱写 `discardedAt` 并排除，钩子只排除、不写 `discardedAt`，不把旧指令交给新对象；团队板不可读时不展示带目标的控制信封。普通消息无此字段，行为不变。UserPromptSubmit 与 Stop 在收集后、输出前，于 registry→team 组合锁内复验归属、未读状态与 `compactTarget` 供给代次；摘要、历史关联与 Stop 阻断均只使用复验后仍允许展示的消息集合，换代失败的控制信封被剔除且不写 `consumedAt`/`discardedAt`。展示与阻断集合不因 `consumedAt` 已写而过滤：已注入未读仍提醒，Stop 仍拦；消费章只对 `consumedAt === undefined` 的消息写且只在 UserPromptSubmit 写，Stop 只写 `guardAt`、不写 `consumedAt`。组合锁忙或复核读失败时，仅携带 `compactTarget` 的控制信封不展示、不阻断，普通未读摘要与 Stop 阻断照常且不写消费章；名字索引或团队板读取失败按拒绝语义，不展示该成员未读。
- `TeamMessage.consumedAt`：**消费确认**时刻，与 `deliveredAt`（投递盖章）分离。
  回写面 = 成员回合真实消费（hook 未读注入 / `xc_read` / `xc_claim` 读件），幂等
  （已有值不被改写）。队内邮箱注入章在输出前回写，只盖摘要输入集合（摘要生成时已在邮箱里的消息）：UserPromptSubmit 在 registry→team 组合锁内复验原集合，对仍归当前会话且 `consumedAt === undefined` 的允许消息写 `consumedAt`，再生成 stdout；Stop 不写消费章，只对实际阻断或展示的允许消息写 `guardAt`。已写 `consumedAt` 不过滤展示与阻断集合，消费章不证明 stdout 已写出，摘要之后到达的消息不盖注入章。锁忙或复核读失败时不写消费章；仅带 `compactTarget` 的控制信封不展示、不阻断，普通未读与 Stop 阻断照常。peer pending 的
  「输出写出成功后才按消息号确认」是另一条路径，见 §22.2。
- **limbo 降级**：`deliveredAt` 已盖而 `consumedAt` 超 `XC_LIMBO_TIMEOUT_MS`（缺省
  10min）未回写 → 团队锁内打回可重新投递态（清 `deliveredAt`/`deliveryClaimedAt`，
  `readAt`/`consumedAt` 不动）+ engine 事件 `message-limbo` + urgent 告知 lead。
  锁内复判「消费先到」则跳过（已被读，不是 limbo）；同一消息只降级一次。
- **wake-child 生命周期账**（`logs/wake-lifecycle-<to>-<ts>.jsonl`）：spawn 即写
  `{event:"wake-child-start", nonce, sid, to, scene, teamId, ts}` 头行；观察到子进程
  消失写 `{event:"wake-child-exit", pid, durationMs, exitCode, evidence?}` 尾行
  （孤儿化唤醒子退出码不可观测，如实记 `null`）。**0 字节日志永不出现**（至少有头行），
  且 0 字节依旧**不是**失败判据。
- **wake-slow**：spawn 后 `XC_WAKE_SLOW_MS`（缺省 5min）内目标 sid 无 session-start
  投影 → engine 事件 + urgent 告知 lead（「≥5min 且无 session-start」才判慢，慢写瞬态
  不误判）。
- 事件族键集冻结（行级 `ts` 除外；契约测试按 `Object.keys` 对拍）：

```json
{"event":"message-limbo","teamId":"default","to":"b","from":"a","messageId":"<messageId>","nonce":"<nonce>","sid":"<sid>","scene":"message","stampedAt":0,"downgradedAt":0,"waitedMs":600000,"timeoutMs":600000}
```

```json
{"event":"wake-slow","scene":"message","teamId":"default","to":"b","nonce":"<nonce>","sid":"<sid>","pid":1234,"waitedMs":300000,"thresholdMs":300000}
```

`message-limbo` 的 `taskId` 为可选键（消息绑定了任务时才出现）。

### 15.4 G-17 可行性结论：无头回合 MCP 子集加载（宿主层，本版不实现）

**诉求**（GAP 第八批仲裁 3）：主控实测每回合 ≈1GB（主进程 290MB + 7-9 个 plugin host
×85-100MB）——若只给无头回合挂 crosschat + ticket 两个 MCP server（plugin host 7-9→2），
每回合可省 ~600MB；RED 期这条与容量闸（§15.2）叠加是内存危机最直接的杠杆。

**结论：插件无法控制宿主为无头回合加载哪些 plugin——属宿主层能力，本版只出结论与
平台反馈建议，不自造实现。** 依据（均可复现）：

1. crosschat 的 MCP server 是宿主**之外**的独立 stdio 进程（README「转办怎么走」同款
   事实），看不到宿主为某个会话装配了哪些 MCP server，也没有「配置别的 server 装载集」
   的接口；
2. 唤醒路径只持有 `spawnResume`（`engine/resume-cli.ts`：`--resume <sid>` + prompt +
   `--cwd`），无「会话级 MCP 装配」参数；宿主的 CreateSession/SendToSession 侧才决定
   plugin host 的装载；
3. 插件能做的只有「少唤醒」（§15.2 容量闸）与「让回合自己少干活」（成员守则 v2 的
   不空转轮询），都不是子集加载本身。

**平台反馈建议**（转 zcode 平台侧，不在本插件交付范围）：

1. 无头/`--resume` 回合支持**按会话声明 MCP 子集**（如 `--mcp-subset crosschat,ticket`
   或会话记录里的 `mcpServers` 覆盖），使无人值守回合不为用不到的 server 起 plugin host；
2. 或提供「回合结束回收空闲 plugin host」的宿主策略（与诉求同效，插件零参与）；
3. 宿主暴露**只读**的「本会话已装载 MCP server 清单」，让插件至少能如实诊断
   「这个会话为什么有 9 个 plugin host」（当前只能靠进程树采样旁证，见 §5）。

同族边界（一并记录，本版不修）：G-15 lead 工具白名单（会拦合法操作，需用户拍板延后）；
宿主不允许插件否决工具调用 → G-14 上界只能是醒目重复注入，不得声称能拦截首条工具调用。

### 15.5 v0.9.2 增量：主动告警链（A1 同步启动确认 / A2 成员看门狗）

> 本节是 v0.9.2 组 A「主动告警链 + limbo 校准」的协议下沉处：两个新 env 与 6 个新
> engine 事件的冻结键集（值为占位；契约测试按 `Object.keys` 对拍）。工具面仍**恰 10**、
> 命令 8、**0 新增必填配置**（两个 env 均仅代码读取、可选带缺省，见 §9）。

**缺口事实**（用户核心诉求「消息发出去后，主控不能自以为进程启动了」）：① `delivered:"wake"`
只表示「已发起」，无启动确认；② 无全局看门狗——唯一监视器是每次 spawn 的 15min 有界
监视器，且宿主是派发方进程；③ `notifyLeadUrgent` 写 lead 邮箱并在空闲时尝试唤醒（失败/容量告警不递归唤醒自身），lead 忙时
消息仍落邮箱并标 `wakeDeferred:"recipient-turn-running"`，由 Stop 拦截或看门狗补醒。

**A1 同步启动确认**：spawn 后在 `XC_START_CONFIRM_MS`（缺省 5000ms）内观察 wake-child
启动证据（helper 汇报的唤醒子 pid）→ 回执 `startConfirmed:true`；窗口内未见 → `false`
+ 措辞「已发起但未见启动证据」（**仍非送达确认，也非失败**——失败由 `wake-failed` 事件
与邮箱 pull 兜底）。双通道披露：生命周期账 `logs/wake-lifecycle-<to>-<ts>.jsonl` 记
`wake-child-start-confirmed` / `wake-child-start-unconfirmed` 行（与 spawn 前的
`wake-child-start` 头行并排，运维一眼看出「发起了」与「起来了」的差别）；engine.jsonl
记 `wake-start-confirm` 事件供时间线查询（A3 的事故计数**不**消费它，唤醒失败另有
`wake-failed` 事件）。

**engine 事件 `wake-start-confirm`**（键集冻结，行级 `ts` 除外；`pid` 仅确认时在场）：

```json
{"event":"wake-start-confirm","nonce":"<nonce 摘要>","sid":"<sid>","to":"b","scene":"message","teamId":"default","waitedMs":1200,"thresholdMs":5000,"pid":1234,"startConfirmed":true}
```

**A2 成员看门狗（推）**：lead 的 MCP server 内一个轻量常驻定时器
（`XC_WATCHDOG_MS` 缺省 60s，`0`=关；unref，引擎进程退出即停，观测面不拖进程），每节拍扫
成员 pid 活性 / 在途 nonce / limbo 三类判据（全部从落盘真源现算）。**仅状态迁移时发**
（同一成员同一次死亡只发一次，状态真源 `capacity/watchdog-state.json`；跨进程认领锁保证
同一次事故只有一个通告者）；发 = engine 事件 + lead 邮箱 urgent + **尝试唤醒 lead**
（受 §15.2 容量闸约束，冷却/延迟按该节口径）。lead 自己死 → 通知其余在册成员并唤醒
（复用 C6-BUG-4「不通知崩溃者自己的邮箱」口径：**判死的成员一律不收**——v0.10.0 第 7 轮
起判死口径 = `memberLivenessView` 的 `state==='dead'`，即活性 pid-dead **或**注册表记录
自述 dead 且无 live/heartbeat-stale 活证据；含本轮刚死与往轮已死。给死会话写邮箱/唤醒死
sid 必然 sessionNotFound，只会制造 wake-failed + wake-retry-failed 双事件与双 urgent 噪音；
pid 被回收复用也不会让已判亡成员回到收件人名单，见 §16.4）。
看门狗全部随进程死亡时，由 UserPromptSubmit 的**回合开始事故摘要**（自上次回合
`lastTurnTs`：N 个成员死亡 / M 条 limbo 降级 / K 次唤醒失败）兜底。

**engine 事件 `member-dead`**（键集冻结，行级 `ts` 除外）：

```json
{"event":"member-dead","teamId":"default","member":"b","sessionId":"<sid>","liveness":"pid-dead","evidence":"process-dead","via":"watchdog"}
```

**engine 事件 `wake-orphan-nonce`**（在途 nonce 未消费而唤醒子已退出——该轮唤醒疑似
无声死亡；键集冻结，行级 `ts` 除外）：

```json
{"event":"wake-orphan-nonce","teamId":"default","to":"b","nonce":"<nonce 摘要>","nonceTs":0,"sid":"<sid>","note":"在途 nonce 未消费而唤醒子已退出——该轮唤醒疑似无声死亡（消息仍在邮箱，pull 兜底不丢）"}
```

**engine 事件 `watchdog-wake`**（键集冻结，行级 `ts` 除外；`note` / `wakeDeferred` /
`retryAfterMs` / `detail` 为可选键，仅在有值时在场——后者三个是容量闸 deferral 透出）：

```json
{"event":"watchdog-wake","teamId":"default","to":"b","delivered":"wake"}
```

`note` 是自由文本原因行（可选键，仅在有值时在场）；v0.10.0 起已知取值域：容量闸 deferral 的原因与重试窗口（§15.2）、lead 默认档「未尝试唤醒」（§16.4）、**告警收件人回合进行中而未唤醒**（第 6 轮忙闲闸挡下，§16.8）——第三种不改变键集，只给既有的 `note` 可选键新增一种取值。

**engine 事件 `watchdog-notify-skipped`**（无人可通知：lead 死且无其他活成员 / 全员
不可寻址 → 只落审计，不抛、不回退；键集冻结，行级 `ts` 除外）：

```json
{"event":"watchdog-notify-skipped","teamId":"default","reason":"lead-dead-no-other-live-members","incidents":2,"deadThisRound":["lead"]}
```

**engine 事件 `watchdog-sweep-failed`**（定时器回调纪律：永不抛，扫描意外只留痕、下轮
再试；键集冻结，行级 `ts` 除外）：

```json
{"event":"watchdog-sweep-failed","teamId":"default","error":"<error.message>"}
```

**`message-limbo` 双生产者形状**（§15.3 契约的 v0.9.2 修订）：同一事件名有两个生产者，
键集按可选键分辨，读取面不得要求任一生产者独有的键恒在：

1. **per-spawn 监视器**（`engine/wake.ts`，该唤醒轮次自己扫）——落全量键，`nonce` /
   `sid` / `scene` / `stampedAt` / `waitedMs` 在场；
2. **看门狗清扫**（`engine/watchdog.ts`，轮询面补扫）——只落最小键 + `via:"watchdog"`。

两者共用 `core/mailbox.ts` 的候选判据与 watchdog-state 的 `(messageId, 轮次)` 节流台账；
降级在团队锁内且判据自销（`deliveredAt` 被清）⇒ 同一次失效恰一次降级、告警 1:1，不被
重叠扫描放大（A4-c 节流）。

```json
{"event":"message-limbo","teamId":"default","to":"b","from":"a","messageId":"<messageId>","nonce":"<nonce 摘要>","sid":"<sid>","scene":"message","stampedAt":0,"downgradedAt":0,"waitedMs":600000,"timeoutMs":600000}
```

```json
{"event":"message-limbo","teamId":"default","to":"b","from":"a","messageId":"<messageId>","downgradedAt":0,"timeoutMs":600000,"via":"watchdog"}
```

**A4 limbo 校准**（判据交叉校验活性，复用 wake-slow 的 `sessionStartedSince`/lastSeen
投影）：(a) 锁竞争回写失败 → 宽限重试不降级；(b) wake prompt 已内嵌消息全文时记
`injectedConsumed`，不因未调 `xc_read` 而误判；(c) 降级告警按 `(messageId, 轮次)` 节流。

**env**（均可选，缺省即工作；仅代码读取、不进插件设置面，见 §9）：
`XC_START_CONFIRM_MS`（A1 启动确认窗口，缺省 5000ms；0/负/非整数/不可解析回落缺省）、
`XC_WATCHDOG_MS`（A2 轮询间隔，缺省 60000ms；`0`=关，非数字/负数回落缺省）。

**如实边界**：看门狗是**观测与告警**面，不取消任务、不撤回消息、不拦 pull（消息照常落
邮箱，pull 兜底不丢）；同机持续伪造 `consumedAt`/`lastSeen` 仍属威胁模型边界（§10 口径，
不做签名）；A1 的启动确认是**进程起来**的证据，不是**内容被消费**的证据（后者由
`consumedAt`/`readAt` 说话，§15.3）。

### 15.6 v0.9.3 增量：宿主归档态不可见（G-21）如实声明 + 平台反馈建议

> 本节是 v0.9.3 组 C 的协议下沉处：**只声明缺口 + 给平台反馈建议，本版不自造实现**
> （与 G-17 无头回合 MCP 子集加载同口径，见 §15.4）。工具面仍恰 10、命令 8、
> **0 新增必填配置**。

**缺口事实（G-21）**：插件对宿主侧的会话**归档/清理零感知**——宿主没有「该会话已被归档」
的事件可订阅，也没有查询会话归档态的接口。优雅退出时 peer 注册记录被摘除（pipe.ts），
这与「回合间隙无记录」在注册表上**同形**（§12.2 已声明的同一族边界）。一个成员会话被宿主
归档后，落盘面上发生的是：registry 会话记录与 hooks 自述停止刷新、引擎证言（witness）
停写、成员邮箱不再被写、peer 记录被摘——即 §12.4 四判据**全部无声**。

**产品侧如实处置（v0.9.3 C1 起可见）**：四判据合判（§12.4 `livenessSources`）对此的结论是
**「全静默 = unknown」**——列表为空、`state` 落保守 `idle`，**不冒充 running**；归档成员
名下的任务仍由 stale 清扫与 C8 离线转交（§12.3）兜底回池，不留永久滞留。也就是说：插件
不声称能看出「对方被归档了」，只保证「看不出的时候不装能看出」。

**平台反馈建议**（给宿主，非本版实现；两条都可独立落地）：

1. **`member-archived` 事件**：宿主归档/清理会话时对外发出该事件（或等价的生命周期事件），
   插件即可把成员置 `removed` 并走 `xc_team({action:"member-stop"})` 同一条链路（先留档、
   任务回池不丢），而不是等 stale 超时；
2. **归档态投递告警**：向已归档会话投递时宿主显式回执（如
   `delivery-refused{reason:"archived"}`），插件即可把「已盖章但无人消费」与「目标已不存在」
   分开——现在两者都要等 limbo 超时窗（`XC_LIMBO_TIMEOUT_MS`，缺省 10min）走完才统一降级，
   归档件在最坏情况下要等满窗才被发现。

**威胁模型口径不变**：同机进程持续伪造状态文件仍不防（不做签名/哈希链，§10/§11.5）。

### 15.7 v0.9.3 增量：配置可观测（B1 config.json capacity 段 / B2 闸状态上观测面 / B3 持续态告警 / B4 配置生效值变更事件）

> 本节是 v0.9.3 组 B「配置与可观测」（G-18/G-20）的协议下沉处：config.json 新段、
> overview 新挂载块、两个新 engine 事件与三个新 env 的冻结契约（值为占位；契约测试按
> `Object.keys` 对拍）。工具面仍**恰 10**、命令 8、**0 新增必填配置**（capacity 段与
> 三个 env 均可选带缺省，见 §9）。

**缺口事实**（G-18/G-20）：① 容量闸三旋钮（预警线/单回合预估/闸开关）只能走 env——工作区
级配置没有落点，换机器/换 Shell 即丢；② 闸「无声拦」——唤醒被 capacity-red 挡下时，观测面
看不到「此刻正被哪个条件挡、下次何时重判、本窗已挡几次」；③ 持续态无告警——wake-deferred
反复发生、wake 开关长期关闭且有消息积压时，lead 无从得知；④ 配置生效值静默变迁——运维
分不清「我没配」与「我配了但被哪层覆盖」。

**B1 `capacity` 段**（`.crosschat/config.json`，v0.9 起同文件的第二个配置段；解析在
`core/config.ts`，分层在 `core/capacity.ts` `resolveCapacityThresholds`）：

```json
{"wake_enabled": true, "capacity": {"warn_watermark": 0.2, "turn_estimate_bytes": 2147483648, "wake_gate": true}}
```

- 三键与 §15.2 闸旋钮一一对应：`warn_watermark`（red1 预警线，合法域 **(0,1)**）、
  `turn_estimate_bytes`（单回合预估字节，**>0**）、`wake_gate`（布尔；`false` = 关闸回到
  「只警不拦」）。未知键静默忽略（扩展位）；段缺省 = 未配置（非畸形）。
- **优先级 file > env > 内置默认**（与 `wake_enabled` 分层同款）；**每次现读无缓存**——
  改文件即热生效，不需要重启（G-6 同款契约）。
- **畸形逐层披露**：段非对象 → 整段忽略 + 一条 WARNING；某键非法 → **只忽略该键** + 一条
  WARNING（其余键与 `wake_enabled` 不受影响）。file 层披露随唤醒闸判定落
  `config-malformed` 事件（scene `capacity-gate`），并进 overview 的
  `capacity.wakeGate.warnings`；env 层越界/非法既有 `memWarnWatermarkFallback` 两级披露
  之外，`XC_TURN_ESTIMATE_BYTES` 非法现在也附 WARNING（不静默）。detail 文案里的来源标签
  听分层的（file 层生效时写 `config.json capacity.<键>` 而不是 env 名，不虚标）。

**B2 闸状态上观测面**（`xc_overview` team/status/panel 三视图同源；挂载点
`mcp/tools-overview.ts` 的 capacityMount，读数 = `engine/wake.ts` `wakeGateStatus`）：
capacity payload 增 `wakeGate` 块（键集冻结，值为占位）：

```json
{"enabled":true,"blocked":false,"conditions":[],"blockedScopes":[],"nextRetryAt":null,"deferredWindowCount":0,"deferredAlertThreshold":5,"wakeOffSince":null,"wakeOffAlertMs":1800000,"thresholds":{"warnWatermark":0.15,"turnEstimateBytes":1610612736},"thresholdSources":{"warn_watermark":"default","turn_estimate_bytes":"default","wake_gate":"default"}}
```

- `blockedScopes[]` 逐活跃冷却键域（`<teamId>|<收方>|<urgent|normal>`）给
  `{scope, teamId, to, urgent, conditions, detail, watermark, freeBytes, until, retryAfterMs, sampledAt}`；
  `conditions` = 命中条件名（`watermark` / `session-limit` / `turn-concurrency` /
  `marginal-estimate`）；`nextRetryAt` = 最早的窗到期时刻（下次重判时刻）。
- 文本面：闸摘要**拼在 capacity 行尾**（不新增行——status 视图行序冻结
  team/tasks/capacity/checkpoint/unread）。GREEN（未阻塞）不显示阻塞原因，只报
  「唤醒闸 开启·未阻塞 | 单回合预估 X | 本窗 wake-deferred n/N」；阻塞时报
  「唤醒闸 阻塞（条件名…）下次重判 `<ISO>`」；关闸时报「唤醒闸 关闭（wake_gate 生效值 false）」。
- **三视图同源**：team/status/panel 用同一 `capacityMount` 读数（同一 payload 块、同一行
  文本）；status 预算降级第 4 级丢容量明细时闸摘要随行消失（payload 仍全量）。

**B3 持续态告警**（判据在 `engine/wake.ts` 容量闸段与 attemptWake 步骤 0；状态真源
`capacity/wake-alert-state.json`，version 1：`{deferred:{count,windowStartedAt,alertedAt}, wakeOff:{since,alertedAt}}`）：

- ① **wake-deferred 累积**：窗口（`XC_DEFERRED_ALERT_WINDOW_MS`，缺省 10min）内**新鲜**
  deferral 累积 ≥ `XC_DEFERRED_ALERT_N`（缺省 5）→ urgent lead + 事件（每窗一次；窗内
  沿用的冷却命中**不重复计数**；GREEN 放行即清窗——恢复后重置）。
- ② **wake 关闭持续态**：`wake_enabled` 生效值连续 false ≥ `XC_WAKE_OFF_ALERT_MS`
  （缺省 30min）**且当前有 pending 消息**（任一成员邮箱有未读）→ urgent lead + 事件（一次；
  生效值恢复 true 即清零）。无 pending 不告警（关闭唤醒但无积压时没有说话的必要）。

**engine 事件 `wake-deferred-alert`**（键集冻结，行级 `ts` 除外）：

```json
{"event":"wake-deferred-alert","count":5,"threshold":5,"windowMs":600000,"windowStartedAt":0,"scope":"default|b|normal","watermark":0.089,"freeBytes":2790000000,"detail":["<命中规则明细>"],"note":"<一句话说明>"}
```

**engine 事件 `wake-off-alert`**（键集冻结，行级 `ts` 除外）：

```json
{"event":"wake-off-alert","offForMs":1800000,"thresholdMs":1800000,"pendingMessages":3,"wakeGateSource":"default","to":"b","scene":"message","note":"<一句话说明>"}
```

**B4 配置生效值变更事件**：唤醒闸每次现读分层配置时，与 `capacity/config-state.json`
（version 1：`{observedAt, values, sources}`）对拍——**首访静默立基线**（不是变更），
某键生效值不同才落一条事件并前移状态（不变更 → 零事件零写入，防刷屏的真源在状态文件）：

**engine 事件 `config-effective-changed`**（键集冻结，行级 `ts` 除外；`key` 取值域
`warn_watermark` / `turn_estimate_bytes` / `wake_gate`，`from`/`to` 为生效值，
`source` ∈ `file`/`env`/`default`）：

```json
{"event":"config-effective-changed","key":"warn_watermark","from":0.15,"to":0.2,"source":"file"}
```

**如实边界**（v0.9.3 组 B）：① 配置现读比对发生在**唤醒闸被咨询时**（attemptWake 走到
容量闸段）——`wake_enabled` 总开关关闭、或在更早的门（在途 nonce/成员状态/spawn 配置）
被挡下的唤醒不现读 capacity 配置，那段时间的配置变更不产生事件（下次闸被咨询时补报）；
② 告警状态文件的读-改-写**不加显式锁**（与 `wake-deferred.json` 同族）——同机多把重叠
server 最坏各发一条（方向是罕见重复而非漏报），engine.jsonl 仍是权威记录；需要「恰一次」
硬口径的成员死亡告警走 watchdog-state 显式锁（§15.5）；
③ config.json capacity 段在**唤醒闸与 overview 三视图**生效；`xc_doctor` /
`xc_read({scope:"journal"})` 容量行 / `xc_team` 的 checkpoint front-matter 容量值仍走
env 口径（不在本版文件域），未设 capacity 段时各面行为与 v0.9.2 完全一致；
④ 告警文案里的开启/关闭指引与既有口径一致（config.json 一行开启、`XC_MEM_WAKE_GATE=off`
关闸均不静默）。

## 16. v0.10.0 增量：派单忙闲闸 / 插队回单 / 看门狗判亡四道校验 / 协作根归并 / 职能声明与后台回合可见性

本节只**追加**新事件名、新回执字段与新判据，不改动 §3/§7/§7.1/§15.2/§15.3/§15.5 的任何冻结示例与既有键集（protocol-frozen-contract 系列测试按 marker 取块对拍，本节位于其全部 marker 之后，不参与既有取块）。

### 16.1 派单忙闲闸（R2/G-28）：`dispatch-deferred-busy` 与回执 `deferred` 块

`xc_dispatch` 在调用 `wake` **之前**加忙闲闸（锁内判据一次现读）：收方满足任一即判忙——① 任务板上存在它 `claimed`/`in_progress` 的在途任务；② 注册表会话记录 `liveness=running` 且 `livenessTs` 可信（`session-running` 之后无 `session-idle` 的落盘投影）。收方忙时**跳过 spawn、只落邮箱**（`delivered=mailbox`），不产生第二个无头回合（G-28：同一会话两路并发互相抢信箱）。收方不忙时 `wake` 调用、审计（`dispatch` 事件）、回执三面逐字节不变；同票去重、幂等、生命周期闸原样。

**engine 事件 `dispatch-deferred-busy`**（键集冻结，行级 `ts` 除外）：

```json
{"event":"dispatch-deferred-busy","teamId":"default","to":"b","taskId":"t-112","openTaskIds":["t-111"],"sessionRunning":true}
```

`openTaskIds` = 收方在途任务 id（仅会话回合在跑而任务板无在途单时为空数组）；`sessionRunning` = 判据②是否命中。

**回执新增字段**（`xc_dispatch` payload，仅忙路径在场；缺省不出键）：

```json
{"deferred":{"reason":"busy","openTaskIds":["t-111"]}}
```

人可读行同形携带「成员在途，已落邮箱、本次未唤醒（投递时刻的状态）」。消息已在邮箱，pull 兜底不丢单。

**忙的定义不含 `blocked`**（v0.10.0 口径，写死）：`blocked` 是认领者显式申报的暂停、不是回合在跑，不计入上面两条判据（与 claim 侧 `already_has_open_task` 的收方侧投影对齐）——成员 blocked 中再派单照旧尝试唤醒。

### 16.2 插队回单（R8）：`xc_report` 的 `urgent`、`report-urgent` 与限速

`xc_report` 提供**可选参数** `urgent`（布尔；工具面仍恰 10，0 新增必填配置）。`urgent:true` = 插队回单：回执消息 `urgent` 置顶 + 对任务创建者一次 `urgent:true` 唤醒尝试；创建者非 lead 时，lead 不额外收通知或唤醒，仅通过现有任务观察面（`xc_overview`/`xc_read`）拉取；人可读行以【插队回单】开头。半截（`in_progress`/`blocked`）回单同样可用——不必等任务 `completed`。

**防风暴**：同一成员 10 分钟内最多 5 次 urgent 回单（常量 `URGENT_REPORT_WINDOW_MS = 600000`、`URGENT_REPORT_MAX_DEFAULT = 5`，env `XC_URGENT_REPORT_MAX` 覆盖；未设/空串/非正/不可解析 → 缺省 5）。计数真源 = engine.jsonl 的 `report-urgent` 审计事件（有界尾读）。超出的**自动降级**为普通回单并在回执写明原因；降级 Attempt 不落 `report-urgent`（不占额度），只在常规 `report` 事件留 `urgentDowngraded` 与 `urgentDowngradedReason`。

**engine 事件 `report-urgent`**（键集冻结，行级 `ts` 除外；`urgentSource`/`reason`/`startConfirmed` 为可选键，仅命中时在场）：

```json
{"event":"report-urgent","teamId":"default","taskId":"t-121","from":"b","to":"lead","woke":true,"status":"in_progress"}
```

`woke` = 本次是否真的发起了唤醒（被任何闸挡下时 `false`，原因见常规 `report` 事件的 `wakeBack`/`note` 与人可读行的「已落邮箱、本次未唤醒」）。

**收件人回合进行中时不唤醒**（用户追加裁决）：判据 = 注册表 `liveness=running` ∧ `livenessTs` 可信 ∨ 有 15min 窗内新鲜未消费的在途 wake nonce（与 §15.2 的在途判据同源）。命中即**不调用 attemptWake**：回执消息照常 urgent 落邮箱排未读最前，content 的 task-receipt 帧打待补醒标记 `wakeDeferred:"recipient-turn-running"`，人可读行明说「已落邮箱、本次未唤醒：收方回合进行中（投递时刻的状态）」。

**engine 事件 `report-urgent-deferred`**（键集冻结，行级 `ts` 除外；无 `target` 可选键）：

```json
{"event":"report-urgent-deferred","teamId":"default","taskId":"t-121","from":"b","to":"alice","reason":"recipient-turn-running","status":"in_progress"}
```

创建者回合进行中时，创建者这个唤醒目标落一条（`to` 为创建者，事件不含 `target` 键）；创建者不是 lead 时也不会因此给 lead 额外记一条。该事件是「谁欠一次补醒」的耐久真源（看门狗按邮箱标记补醒，见 §16.3）。

### 16.3 看门狗补醒：`dispatch-resume` 与 `report-resume`

看门狗扫描到「成员空闲 ∧ 无在途唤醒 ∧ 收件箱有以下未读之一」时补一次唤醒（不新增状态文件，证据取 wake 生命周期账与邮箱）：

- 未读**派单**（task-assignment）→ scene `dispatch-resume`（不 urgent）；
- 未读**紧急回执**（task-receipt ∧ `urgent===true` ∨ 帧上 `wakeDeferred==="recipient-turn-running"`）→ scene `report-resume` 且 `urgent:true`；
- 未读**带结构化 `wakeDeferred:"recipient-turn-running"` 的须处理消息**（不限于回执）→ scene `report-resume` 且 `urgent:true`，与派单/回执按消息 id 去重后一并补醒。

v0.10.10 起，`xc_team({action:"unblock"})` 在 `unblock-notice` 入箱后直接尝试唤醒持有者：回池/无通知/无会话号/成员状态挡唤醒/回合进行中/目标已换人分别给 `wakeSkipped:"repooled"|"no-notice"|"no-session-id"|"member-state"|"turn-running"|"rebound"`，只有其余情况才调 `attemptWake`；看门狗只承诺条件满足时尝试补醒。唤醒提示按任务现状分流：仍可认领的 pending 派单才提示直接 `xc_claim`；本人已持有的 claimed/in_progress（含恢复与排队）改为从 `xc_overview` 任务板取 attemptId、核对属主后先 `xc_report(in_progress)`；blocked、他人任务与终态不附任务行动，避免必然被拒的认领指令。

非紧急 task-receipt（stale 清扫回执等）且无上述延后标记时**不**触发补醒。三类共用同一冷却窗（缺省 120s，env `XC_DISPATCH_RESUME_COOLDOWN_MS` 覆盖；`0` = 不冷却），照常经过容量闸、补醒防风暴闸与在途 nonce 闸（紧急不豁免）。收件人回合进行中（活性视图非 idle / 引擎证言非 idle / 有在途 nonce）**绝不补醒**。

**补醒防风暴闸（第 5 轮，对抗 ADV-02；v0.10.4–v0.10.6 口径）**：同一成员 **10 分钟窗内最多 5 次真唤醒补醒**（常量 `RESUME_WAKE_WINDOW_MS = 600000`、`RESUME_WAKE_MAX_DEFAULT = 5`，env `XC_RESUME_WAKE_MAX` 覆盖；正整数，未设/空串/非正/不可解析 → 缺省 5，**不接受「`0` = 关闭」**——把配错当成关了会让风暴重现，要停补醒语义请把冷却设成正数的大值或关看门狗）。计数真源 = engine.jsonl 的 `dispatch-resume`/`report-resume` 事件 ∧ `to` 命中 ∧ `delivered !== "mailbox"` ∧ 时刻落窗内（有界尾读；被任何闸挡下只落邮箱的行不占额度）。达标后**不调 attemptWake、不动邮箱**（零 nonce、零生命周期账），消息仍留邮箱未读、pull 兜底不丢，只落审计（事件键集见下面两个冻结块）。**v0.10.7 起改为按尝试计数，且中断恢复补醒审计增加可选 `note`/`wakeDeferredReason`，见 §19.3 与 §19.7**：

**engine 事件 `dispatch-resume` / `report-resume`**（键集冻结，行级 `ts` 除外；`wakeDeferred`/`retryAfterMs` 仅补醒被容量闸挡下时在场）：

```json
{"event":"dispatch-resume","teamId":"default","to":"b","sessionId":"sess-b","taskIds":["t-112"],"messageIds":["m-1"],"delivered":"wake","cooldownMs":120000,"note":"<判据与降级说明>"}
```

**engine 事件 `resume-wake-deferred`**（键集冻结，行级 `ts` 除外；`reason` 唯一取值 `resume-wake-cap` = 补醒防风暴闸挡下）：

```json
{"event":"resume-wake-deferred","teamId":"default","to":"b","sessionId":"sess-b","scene":"dispatch-resume","reason":"resume-wake-cap","taskIds":["t-112"],"messageIds":["m-1"],"resumeWakeMax":5,"note":"<一句话说明>"}
```

不复用 §15.2 的 `wake-deferred`：那组键集冻结为容量闸专属（watermark/freeBytes/detail/… 恒在），同名落这 9 键会破坏冻结面——按「新事件用新名」的既定纪律起新名；运维可一条事件看出「本轮想补但被防风暴闸挡下」与「补了但被容量闸挡下」（后者仍是 `dispatch-resume`/`report-resume` 的 `delivered:"mailbox"` + `wake-deferred` 原因行）的区别。

### 16.4 看门狗判亡四道校验（R3/G-29）与 `suspect-dead` / `session-dead`

判 `member-dead`（pid-dead/process-dead）**之前**先过四道校验，前三道为纯判据（`core/offline.ts` `sessionDeathGuard`），第四道为跨周期二次确认：

1. **在途唤醒**：有未消费 nonce、或生命周期账有 start 无 exit 且落在 15min 在途窗内、或 spawn 落在启动窗内而此后尚无 `session-running`、或唤醒子 pid 仍活着；
2. **在途任务**：名下存在 `claimed`/`in_progress` 任务（在途即活）；
3. **更新的 pid**：注册表已有比记录 pid 更新的活 pid（认领前的 TOCTOU 重读）；
4. **二次确认**：首次判死只记 suspect（台账 state 仍 alive），连续第二个扫描周期仍判死才发 `member-dead` 并回池。

被前三道豁免的成员不发 `member-dead`、不回池、不告警，只落审计（豁免本身必须可见，否则豁免成了新的静默区）。

**二次确认的代价（如实声明）**：真正掉线的检出比单周期晚一个扫描周期（`XC_WATCHDOG_MS` 缺省 60s，即最坏约两个轮询间隔才发 `member-dead` 并回池）——这是用「晚一个周期检出」换 R3 当日 21 次误判归零的自觉取舍，见 [docs/LIMITATIONS.md](LIMITATIONS.md) 第 28 条。

**engine 事件 `suspect-dead`**（键集冻结，行级 `ts` 除外；`reasons` 取值域 `inflight-wake`/`open-tasks`/`newer-pid`，首次判死时为空数组）：

```json
{"event":"suspect-dead","teamId":"default","member":"b","sessionId":"sess-b","liveness":"pid-dead","evidence":"process-dead","reasons":["inflight-wake"],"via":"watchdog","note":"<一句话说明>"}
```

**engine 事件 `session-dead`**（R6/G-24 注册表活性双写；`core/registry.ts` `markSessionDead`）：`member-dead` 是**告警**事件，`session-dead` 是**注册表活性翻转**事件，一次判亡两条（同成员同 sid，可逐条对账）。`running`/`idle` → `dead` 落它；重新 register（`anchorSessionForRegister`）或下一回合边界（`refreshSessionLastSeen`）翻回 `running`/`idle` 同样落它（`prev` 如实记来源态）。判亡翻转**不写证言**（`registry/witness/<sid>.json` 只记引擎亲见的活动）。

```json
{"event":"session-dead","sessionId":"sess-b","prev":"running","state":"dead","name":"b"}
```

**lead 空闲即被死亡告警唤醒**（v0.10.4）：member-dead 及其它看门狗 urgent 告警对 lead 类收件人先写 urgent 邮箱，空闲时尝试 `attemptWake`，进行中只落邮箱并交给 Stop 或看门狗补醒。`XC_WATCHDOG_WAKE_LEAD` 已不控制是否唤醒（保留 env 解析兼容），看门狗告警、唤醒失败/容量告警统一走 B6 忙闸与既有容量/nonce/冷却闸。「是否尝试过唤醒」由 `watchdog-wake` 事件如实记录（`delivered=mailbox` + note 注明未尝试唤醒）。队友收件人（lead 已死时的转移通知）与派单/回执/普通唤醒路径不受影响。

**memberLiveness 的「注册表活 pid 一票否决」（第 5 轮，真实复测 mustFix #1）**：`core/offline.ts` 的 dead 分区分支新增一票否决——peer 扫描落在 dead 分区、但注册表会话记录的 pid 活着（`sessionPid.alive === true`，SessionStart 钩子写的宿主进程 pid）时，判 `heartbeat-stale` 而非 `pid-dead`：dead 分区记录可能是**旧化身残留**（会话重启换 pid 不换 sid；曾 `xc_identify` 的会话当前回合不刷新 peer 端点时，扫描只剩过期端点记录、其 pid 已亡），peer 证据与注册表 pid 证据冲突时**活证据优先**。判 `heartbeat-stale` 而非 `live`：没有心跳证据证明它在协作面上活着，只证明进程没死（宁可不判进程死，也不错判）。无 `sessionPid` 证据或 `alive=false` 时维持 `pid-dead`（不放松既有判死）。该判据同时进 `memberLivenessView`（`core/liveness.ts`）的展示面：成员行不再因陈旧 peer 记录翻 `dead`，`livenessSources` 按其余判据如实列（全静默时仍是空列表 + 保守 idle，不冒充活跃）；`member-dead` 判据同源（看门狗 phase 1 与三视图注入同一 pid 证据，`engine/watchdog.ts` 与 `mcp/tools-overview.ts` 的 `sessionPidFor`），不会一个报 dead 一个报 running。

**判死/收件人/重新武装共用视图的 dead（第 7 轮，真实加测 R3 §6.1）**：第 7 轮起，看门狗里三处原先各自用「活性字符串 === 'pid-dead'」的判据（判死候选、告警收件人过滤、台账 dead→alive 的重新武装）统一改为 `memberLivenessView` 的 `state === 'dead'`——后者 = 活性为 `pid-dead` **或**注册表记录自述 `dead` 且没有 live/heartbeat-stale 这类活证据（记录自述 dead 由 `markSessionDead` 落盘）。**重新武装因此需要正向复活证据**：注册表记录不再自述 `dead`（该会话自己的钩子写过 `running`/`idle`），或有 live/heartbeat-stale 证据；**记录仍自述 dead 时，即使存储的 pid 已被系统回收复用**（`alive(storedPid)` 为真令 pid 证据支整支失效、活性退成 `no-record`，旧字符串判据下死人不再是 pid-dead）**也按死人处理**——不重新武装、不进告警收件人名单、不被唤醒。修的是「僵尸回路」：死成员被重新拉活 → 进收件人名单被 `watchdog-wake` 拉起一回合 → 再死，member-dead 反复（真实加测 R3 §6.1 实证：m2 于 04:50:33 被重新武装、04:51:35 被拉起）。存量形态（台账 dead ∧ 记录不自述 dead）行为逐字节不变——视图的 dead 在记录不自述 dead 时就等于「活性 === 'pid-dead'」。报告建议的「pid + 进程启动时间双要素」未做（要改 peer 注册记录格式，超出本版范围）；取舍声明见 [docs/LIMITATIONS.md](LIMITATIONS.md) 第 28 条。

### 16.5 协作状态根向上归并（R1/G-27）：`state-root-resolved` 与 `state-root-drift`

`resolveStateRoot` 不再裸拼 `<cwd>/.crosschat`：改为 `resolveStateRootWithDiscovery`——从起点目录**向上 ≤12 层**找既存根（判据 = 该目录含 `.crosschat` 且其下有 `registry`/`teams`/`logs` 之一），命中最近祖先即用它；起点本身在 `.crosschat` 内时向内归一（绝不产生嵌套根）；向上找不到才裸拼（起点目录不存在时同样直接裸拼，保持既有测试口径）。全插件唯一构造点，MCP/hooks/peer 面同一规则。进程钩子入口（SessionStart、UserPromptSubmit、Stop）在没有会话号时不解析状态根，直接静默返回。

**engine 事件 `state-root-resolved`**（钩子侧键集不变：`ts, event, via, root, sessionId`；仅解析结果**不是**裸拼时落，`via` 取值域 `ancestor`/`inside-root`〔`anchored` 由 v0.10.8 状态根锚定新增，见 §20.7〕，`sessionId` 仅钩子面可得时在场）：

```json
{"event":"state-root-resolved","via":"ancestor","root":"D:/work/proj/.crosschat","sessionId":"sess-1"}
```

**MCP 侧同名审计（v0.10.9-03）**：MCP 服务进程（宿主按 `mcpServers.crosschat` 拉起的 `dist/mcp/server.mjs`）启动时，状态根解析结果**不是**裸拼（`via` 为 `ancestor`/`inside-root`/`anchored` 之一，与钩子侧同一口径）也往解析出的根写一条 `state-root-resolved`——键集恰为 `ts, event, via, root, source`，`source` 恒 `"mcp"`（标明这条审计来自 MCP 服务进程）、**不带** `sessionId`（MCP 进程没有会话 id）；每个服务进程至多一条；裸拼（`via` 为 `bare`）不写，与钩子侧「正常路径零新增日志」同一零噪声口径。审计是尽力而为的观测面：写失败只进进程内降级台账，不影响服务启动；解析函数本身仍零写盘（解析口径字段由 `resolveDeps` 带出，审计在服务进程启动路径落）。钩子侧该事件的键集与频率不变。

**engine 事件 `state-root-drift`**（键集冻结；同一会话解析出的根与其注册表记录 cwd 经同一规则算出的根不一致时落——幻影根/换项目导致的根漂移由此显式化；只读审计不改记录，漂移持续期间每次 SessionStart 复读，幻影根被清除后自愈停止）：

```json
{"event":"state-root-drift","registered":"D:/work/proj/.crosschat/.crosschat","resolved":"D:/work/proj/.crosschat","sessionId":"sess-1"}
```

**既存根的判据与两条后果（用户可感知，如实声明）**：上面「既存根」的判据是**该目录含 `.crosschat` 且其下有 `registry`/`teams`/`logs` 之一**——三者有其一即可（只有 `config.json` 不算）。据此有两条后果，插件**不自动处理**，写进 [docs/LIMITATIONS.md](LIMITATIONS.md) 第 30 条：

1. **升级前已经在子目录里生成的 `.crosschat` 自己就是既存根**：它带 registry/teams/logs 之一，向上查找命中它自己而非主根——在这些子目录里启动的会话仍落在旧的子目录根里（身份、邮箱、任务板与主根隔离）。要并回去，须停掉相关会话后删除或迁移这些子目录里的 `.crosschat`（删除前确认其中没有要保留的状态；迁移属运维动作）。
2. **只有 `config.json` 的工作区不算既存根**：该工作区启动时会继续向上找，12 层内若上层目录已有协作根就并入上层根，它自己的 `config.json` 不生效；想让它独立成根，先在其中建好 `registry`/`teams`/`logs` 之一，或确保上层没有根。

两种情形的根漂移都有审计（`state-root-resolved` 只在解析结果不是裸拼时落，记 `ancestor`/`inside-root`/`anchored`，裸拼不落；`state-root-drift` 记注册根与解析根不一致），但**归并/迁移动作不由插件代做**——状态文件的删除与迁移属用户侧运维（同已知限制 12）。

### 16.6 职能声明 `duty`（G-25）与后台回合可见性（R4/G-30）

`xc_identify` 与 `xc_team action=member-add` 各新增**可选参数** `duty`（一句话说明这个会话负责什么；最长 120 字符，控制字符清掉，缺省 = 不声明）。写入 `team.json` 成员行，与 boundName 同生命周期维护（改名/takeover/重新供给不丢）。`xc_overview` team/panel 成员行带 `duty`、`duties` 块与文本 `duty:` 行；`xc_read({scope:"handoff"})` 花名册条目带 `duty`（文本面「职能：<duty>；」前缀）。

**成员行新增键**（`xc_overview` payload `members[]`，仅在场时出；旧花名册无该键）：

```json
{"key":"b","duty":"看门狗与活性","headlessTurn":{"key":"b","sessionId":"sess-b","wakeTs":1764000000000,"runningTs":1764000001000}}
```

`headlessTurn` = 后台回合进行中标识（R4：桌面看不到无头回合的动静）。判据**只看引擎事件**（`core/teamstate.ts` `headlessTurnMembers`）：该 sid 晚于最近一次 `session-idle` 有 `wake`（spawn 成功）、且不晚于该 `session-running`——注册表自述 running 但无 wake 不标记（宁漏不误报）。三视图同形，另在 UserPromptSubmit 注入一行提示。

### 16.7 进程树记账（R7）：capacity `memberTrees`

`capacity/sample.json` 新增可选键 `memberTrees`（`core/capacity.ts`）：按唤醒生命周期账本（`logs/wake-lifecycle-<member>-<ts>.jsonl`）取候选树，经 CIM 进程行汇总根 + 子孙工作集。**只记账不清理**（R7 建议修法的后半段——按阈值处理空闲无头树——本版明确不做）。

**采样条目形状**（`memberTrees[]`，仅采样成功且账本可读时在场；账本读取意外 → `memberTreesError`，主字段照常）：

```json
{"member":"b","rootPid":19016,"bytes":1717986918,"idleMin":12}
```

`idleMin` 的口径 = **距该唤醒树最近一条生命周期账的分钟数**（不是任务空闲判据）：对在跑回合它≈回合已进行分钟数。未来清扫器若要按「空闲无头树」处理，须自行叠加任务板在途状态。文本面列出占用最大的前 3 棵（`MEMBER_TREES_TOP_N = 3`）。

### 16.8 看门狗告警的忙闲闸（第 6 轮）：告警不拉进行中的成员

§15.5 的告警面（`notifyAndWake`）对**全部收件人（含 lead）**先过一道忙闲闸，判据与派单忙闲闸（§16.1）**同源**：① 任务板上有该收件人 `claimed`/`in_progress` 的任务（`blocked` 不算）；② 注册表会话记录 `liveness==='running'` 且 `livenessTs` 可信（`plausibleLivenessTs`）。15min 未消费 wake nonce 的备用判据同样不纳入（与 §16.1 同口径：实测已被 SessionStart 钩子消费，纳入只会误挡）。

任务板**现读一次**（通知路径在锁外执行，扫描开始时的快照可能已旧；现读失败回退快照——fail-open：闸的失败方向是「多唤醒一次」，不是「丢告警」）。命中即**不调 attemptWake**：urgent 告警本身已落邮箱（邮箱帧先落盘、再走唤醒路径，这一层不变），落一条 `delivered:"mailbox"` 的 `watchdog-wake`，`note` 写明「告警收件人 "X" 回合进行中（在途任务 … / 会话 liveness=running 且时刻可信）——不发起唤醒……urgent 告警已落邮箱，成员自己回合即可看到，pull 兜底不丢」——`note` 取值域新增的这一种见 §15.5，**不新增任何键**（§15.5 冻结的可选键枚举不动）。

顺序：全部收件人（含 lead）先过忙闲闸，再调 `attemptWake`；因此 lead 空闲时会被死亡告警唤醒，进行中时只落邮箱并标 `wakeDeferred:"recipient-turn-running"`，交给 Stop 或看门狗补醒。`attemptWake` 内部还会用统一会话 turn 锁与 `sessionTurnInProgress` 复检；显式 steer 仅在取锁确认目标忙且可抢占时绕过延后，空闲降级路径仍复过忙闸。v0.10.4 起已删除“先 lead 分支、lead 默认只写邮箱”的旧顺序，`XC_WATCHDOG_WAKE_LEAD` 也不再控制 lead 是否唤醒；lead 与非 lead 一样只受忙闲闸及既有容量/nonce/冷却闸约束。取舍声明（宁可不唤醒，也不错杀双回合）见 [docs/LIMITATIONS.md](LIMITATIONS.md) 第 31 条。

## 17. v0.10.1 增量：主控代成员会话执行上下文压缩（G-26，`xc_team` 的 `compact` 动作）

`xc_team({action:"compact", name, note?, force?})`（仅 lead；不新增工具/命令）：对一个**引擎供给的空闲成员**发起上下文压缩——插件的 MCP server 自起 app-server 瞬态实例（生命周期与 member-add 同款：调用内 spawn→kill，永不长驻），`session/resume` 目标会话后 `session/compact`（协议事实：compact 被接受 ≠ 完成，完成事件只能从 `session/events` 轮询拿；51-G26调研 Q2b/Q3 实测），等 `compact_completed`（评审 F2 三重锚定，缺一不收：① `payload.operationId` 与**本次压缩绑定**的 operationId 一致——绑定优先取 `session/compact` 响应的 `compact` 状态块（project-side.md:22 实测形状，忙态返回 `{compact:{state:"already_running"}}`；**不做 snapshot 深扫**——历史 separator 也带 cmp_ id，深扫必冒领）；② 响应没给 opId 时绑定**事件级 timestamp 不早于本次 RPC 发起时刻**的首条 `compact_started`——上一轮压缩/更早的并发源整批排除，基线 eventSeq 回落 0 全量拉历史也因此不再污染绑定；③ 发起之后出现 ≥2 个不同 opId 的 started 且无响应锚定 → 多源并发无法断言哪份是本次的，**宁等不猜**：拒绝一切 completed，等总超时报 `compact_failed`（错误结果胜过错误的 ok:true + 错误 token 数）。宿主报 `already_running` 时本次调用根本没有发起压缩，立即如实失败，绝不等在跑那份的 completed）取 `preCompactTokenCount`/`postCompactTokenCount`/`truePostCompactTokenCount`（后者更准：并发写入会把 postCompact 虚高），180s 超时（`COMPACT_COMPLETION_TIMEOUT_MS`）。传给宿主的说明：给了 `note` 用 note；没给用默认句「这是主控发起的上下文压缩。摘要必须保留：当前任务与验收标准、已完成与未完成项、关键文件路径与已知的坑、下一步。」；`force` 时前加「该成员未落新检查点——」。

**闸门顺序**（逐个判，命中即返回）：

1. `not_lead`——调用方非主控（member-add 同款判定与信封）；
2. `unknown_member`——成员不在册；`self_not_allowed`——目标是自己（自己压缩自己走宿主 /compact）；`member_removed`——已停机成员（state=removed，member-stop 只置 state 不清 sessionId，会话已不在，压什么）按 member-stop/dispatch 同语义拒绝；
3. `member_provisioning`——供给中/供给失败（state=provisioning|failed）给准确状态与重试指引（半途真引擎成员 sessionId=""，engineHolderIsHeadless 空 sid 判 false 会把它误报成下面的 interactive_unsupported，member-stop 同款准确状态）；`interactive_unsupported`——交互式会话不压（steer 同源判据：`identity≠engine`，或 engine 粘滞标但当前 sid 持有者非无头——`engineHolderIsHeadless`，V098-01）；
4. `compact_opted_out`——成员行 `compact:false`（退出开关；`member-add` 同名可选参数设置，缺省 true；旧成员行无该字段按允许处理）；
5. `member_busy`——会话记录 `liveness===running` 且 `livenessTs` 可信，或成员行 `compactInProgressAt` 在新鲜窗内（另一路 compact 在跑，并发二次 compact 在闸面直拒）（插件自己的活性视图，派单忙闲闸 §16.1 / 告警忙闸 §16.8 同款判据。**宿主不拦跨实例压缩**——忙闸必须由插件把）；turn 锁竞争（SessionTurnBusyError）与团队锁等待耗尽（LockBusyError，15s）也映射 `member_busy`，不误报 `compact_failed`；
6. `checkpoint_required`——在 `.crosschat/checkpoints/<成员>/` 的 `*.md` 里按文件名从新到旧找「新鲜且归属成立」的一份：新鲜 = `createdAt`（front-matter 优先、mtime 回退——与 xc_overview/handoff 展示同一真源，不另取 stat mtime 两口径）在 `XC_COMPACT_CHECKPOINT_MAX_AGE_MIN`（缺省 30，正数分钟，非法值回落缺省）内且不晚于 now 超 60s 未来容差（对抗检验 3a/3b：负年龄会让 ≤窗宽 判据恒真；伪造 front-matter 属同机前提，但检查点写入后系统时钟回拨超窗宽即可无伪造触发——与 liveness 的 `LIVENESS_TS_FUTURE_SKEW_MS`、compact 标记 -60s 容差同款口径；payload/审计披露 `checkpointTsFutureSkewMs`）；归属成立 = 时刻归属（`createdAt` 不早于「会话记录开始时刻、成员行 `provisionedAt`、成员行 `joinedAt`」三者最大值）与身份归属（第 1 章 `sessionId` 与成员行当前 `sessionId` 完整相等；旧格式恰好 8 字符的短 id 可作为当前会话号前缀）两条都成立，旧格式或解析不出记 `unknown` 并保守按不满足处理。最新一份不属于当前会话时继续向前找更旧但仍在新鲜窗内且归属成立的一份；都没有且未给 `force` → 先给该成员发一条**会唤醒**的消息（要求它立刻 `xc_team checkpoint`、note 写清进度与下一步、落完保持空闲；完成状态由主控读取，不会另发完成通知，成员下次正常回合按需核对状态；场景标签 `compact-checkpoint`），然后返回本错误提示主控等它回到空闲后重试。返回与审计带只读字段 `checkpointOwnership`（`matched`/`mismatch`/`unknown`/`none`，不返回身份章正文；`none` 表示目录中没有检查点，`unknown` 表示有检查点但解析不出归属）；`force:true` 可跳过本闸，成员完成状态由回执与拉取观察面读取，并区分磁盘无检查点、检查点归属不符、归属无法确认三种情形，后两种不引用该检查点路径；
7. `compact_failed`——协议调用失败/超时（带根因 detail）。

**并发写防护**（压缩全程）：G-16 `withSessionTurnLock` 挡住对该 sid 的 MCP 侧写（claim/report/dispatch 的 turn 锁同源，锁序 turn 外层、团队锁内层）+ 成员行瞬态标记 `compactInProgressAt`（**置位时刻**，epoch ms——布尔标记无时间戳/无清扫/无超时失效，lead 的 MCP server 崩溃即永久残留且 member-add 重供给 spread 传染，成员从此只入箱不唤醒；改时间戳后三层兜底：① 唤醒闸只认新鲜窗 `COMPACT_IN_PROGRESS_STALE_MS`（缺省 600s，覆盖 resume 60s+compact 60s+等完成 180s 的最坏正常耗时）内的值，超窗/异常未来值 fail-open 照常走后续闸；② compact 置位时在团队锁内顺路清扫全队陈旧残留（同一次 writeTeam，零额外开销）；③ member-add 同键重供给显式复位该标记，绝不随 `...existing` spread 传染新供给行。`attemptWake` 成员状态门控新增一闸：新鲜标记在即只入箱不 spawn、落 `wake-skipped(reason:"member-compacting…")`——turn 锁挡不住 spawn，标记必须让唤醒路径直接看到）。置位在团队锁内做**权威复验**（lead 身份/成员在册/标记新鲜/活性——TOCTOU：闸面读盘到置位之间 lead 可能被 transfer、成员可能被 stop；锁内复验同 member-stop assertStopAuthorized 的锁内副本纪律）；**边界明示（fail-open 纪律）**：闸 5 到置位之间仍有毫秒~秒级 TOCTOU 窗口，turn 锁挡不住 attemptWake 的 spawn——锁内重读 liveness 把可利用窗口缩到锁内两次读盘量级，残余窗口（普通/urgent 唤醒仍可能与随后的 resume+compact 交错，概率极低且消息不丢）在本架构内无法彻底关闭，明示接受。成功/失败 finally 都解除，清标记**自兜错**（清锁失败不掩盖压缩主结果，落 `member-compact-flag-clear-failed` 审计）。

**对象复验（v0.10.13）**：预检在首次检查点查询前冻结目标快照 `{key, sessionId, joinedAt, provisionedAt, provisionAttemptId}`；首次签票锁内再次完整复验该身份与 ready 状态，缺行、停员或换代均不签票、不 spawn；检查点请求信封携带同一 `compactTarget`，换人或换代后由读箱按陈旧丢弃；`checkpoint_required` 写请求、压缩置位与压缩调用绑定该目标及本次 `compactOperationId` + `compactInProgressAt`；finally 清标另按目标 SID、标记时刻与操作号条件化清理。置位与压缩调用的锁内复验检查调用者 SID、现任 lead、目标供给身份与生命周期/无头/忙状态，并确认没有其他操作的新标记；同 key 同 SID 重供给也是目标快照失配，返回 `compact_target_changed`，不得改压新供给对象。finally 清标只核对目标 SID、标记时刻与操作号，以清理本次标记，不重跑全部授权与生命周期闸；因此 lead 在压缩期间已移交时仍可清掉本次旧标，避免留下死标。清标后的补醒仍须核对本次操作快照、无新标记且供给身份未变。预检后同名换 SID 或同 SID 重供给均不压新对象、不清新标、零通知零唤醒。压缩完成后对象已换人时仍报告原对象 `sessionId` 的 token 结果，payload 带 `objectChanged:true` 与 warning；保留新持有者标记，不向其投递旧对象完成通知或补唤醒。成功/失败审计附原 `sessionId`、`compactOperationId` 与 `objectChanged`。

**压缩失败路径**：失败路径与成功路径对称，已提交的压缩结果不被清标或补醒故障覆盖。首次清标失败后，按本次目标、供给身份、标记时刻与操作号条件化重试清标；`residualMarkClear` 记录最终结果：重试清掉为 `cleared`，对象/供给/操作变化为 `not-cleared`，重试仍失败为 `failed`，无需重试时为 `not-needed`，不越过其他操作的新标记。对象核对为 `current` 时补醒窗口内消息，`changed`/`unknown` 时不补醒。对象未变时回执为 `objectChanged:false`，并写明「清标记失败，但核对确认对象未变」；对象已变或无法核对时回执如实写明，不多发消息。所有补醒结果与警告进入 finished 审计。

**成功面（v0.10.13 拉取式）**：回执 `ok:true` 带成员名、前后 token 数、所依据的检查点路径、`checkpointOwnership` 与一句人可读汇总；审计 `member-compacted{by, preCompactTokenCount, postCompactTokenCount, truePostCompactTokenCount?, operationId?, checkpointPath?, checkpointOwnership, force?, objectChanged, sessionId, compactOperationId}`（timeline 'member' 族；失败 `member-compact-failed`、闸 6 命中 `member-compact-checkpoint-required`、清标记失败 `member-compact-flag-clear-failed`）。成功不再向成员邮箱追加完成通知、不因此主动唤醒；完成状态由本次工具回执、审计时间线与 `xc_overview` 的拉取观察面提供。压缩窗口内**新到**的消息仍条件化补一次唤醒（场景标签 `compact-resume`；压缩前已有未读与已完成状态本身不在补醒集合内）。补醒与 pending 审计的 `messageIds` 共用同一套资格筛选：排除 `tool_request`、`tool_result`、`approval_request`、`approval_result` 等协议帧、失效信封、非当前对象消息，以及引擎来源、规范形状的 `member-provision-receipt` 供给终态回执；普通新到消息仍参与补醒。基线未读读取失败时 `baselineUnreadIds:null` 且 `messageIds:[]`，取消自动补醒并披露拉取方式；窗口读取失败时 `messageIds:null`；正常无候选时 `messageIds:[]`。补醒前先持久化 `member-compact-resume-pending`，再清标与补醒，收尾写 `member-compact-resume-finished`。无新消息时 `wakeAttempted:false`；对象已变或无法核对时不补醒；唤醒锁忙、失败或降级只进 `delivered`/`warning`，不掩盖已提交的压缩结果。

**补醒义务审计键集**：`member-compact-resume-pending{teamId,to,sessionId,compactOperationId,messageIds,baselineUnreadIds,compactTarget}`，其中 `compactTarget` 为冻结的 `{key,sessionId,joinedAt,provisionedAt,provisionAttemptId}`，`messageIds` 为通过同一资格筛选的窗口新到消息 id：基线未知时为 `[]`，窗口读取失败时为 `null`，正常无候选时为 `[]`。`member-compact-resume-finished{teamId,to,sessionId,compactOperationId,messageIds,wakeAttempted,delivered,objectCheck,residualMarkClear?,warning?}`；`objectCheck` 取 `current`/`changed`/`unknown`，`residualMarkClear` 取 `cleared`/`not-cleared`/`failed`/`not-needed`。清标与补醒之间进程退出时，pending 审计与邮箱未读仍在，但自动补醒不跨进程续接；重启后按操作号与目标 SID 查审计并用 `xc_read({scope:"inbox"})` 拉取恢复。pending 审计单次写入失败会把结果返回调用方，本次缺失披露保留在回执 warning 与 finished 审计中，后续审计成功不消除该警告；对象无法核定时只承诺邮箱未读可拉取，不虚构补醒义务已持久化。压缩成功时对象已换，回执披露 `objectChanged:true`，`member-compact-resume-finished` 审计的 `objectCheck` 为 `changed`；成功路径中团队板缺失记 `objectCheck:"unknown"`，回执 `objectChanged:false` 并带无法核对对象的 warning；目标成员行缺失记 `changed`、回执 `objectChanged:true`；两者均不补醒。

**边界**：成员回合进行中不能压（闸 5 是插件侧判断，`liveness` 由回合钩子写）；交互式会话/peer 轴不在闸面内（闸 3 拒）；压缩发生时成员实例内存里的历史不会自动刷新——成员下一回合经 resume 后由宿主按压缩后上下文续跑（宿主行为，实验 Q2/Q3 实测：外部压缩不回灌已驻留实例）。


## 18. v0.10.4 消息必达（2026-12-02）

- Stop 与 UserPromptSubmit 共用全部绑定邮箱汇总（按消息 id 去重）和 `core/mail-summary.ts` 单一渲染器。须处理 = interrupt/steer、urgent、任何状态回执、派单/团队动作通知、看门狗告警；普通聊天不唤醒。
- Stop 有未拦截须处理未读时输出单行 `{"decision":"block","reason":"..."}`，不调用 `markSessionIdle`；写入 `guardAt` 并审计 `stop-guard-block{sessionId,messageIds,threadKeys?,guardRecorded}`。`guardAt` 只代表 stdout 写入回调成功，不代表宿主确认展示。邮箱任一 JSONL 行不可解析或形状非法时按整箱读取失败处理：block、不 idle、审计 `guardRecorded:false`，reason 写明坏行数。写失败仍 block、审计 false；第二次 Stop 不再拦同批消息。无未读不输出，普通/已 guard 未读输出 `additionalContext` 后 idle。阻断路径在 stdout 写入前先记 `guardAt` 与审计，stdout 失败时存在「已记展示、实际未展示」的残余窗口，详见 LIMITATIONS 第 15 条。
- 摘要优先级为 interrupt/steer > urgent > 回执（failed/blocked/cancelled/pending > in_progress > completed）> 通知/告警 > 普通聊天；组头与消息行最多 10 行、每行 160 字符、全文 2500 字符。任务上下文优先使用信封元数据 taskId/sourceTaskId，否则沿 replyTo 追根（最多 32 层），坏链降级独立线索；正文 JSON 中的 taskId 不作为任务上下文真源。来源索引列完整 sessionId 或「系统（无会话）」「会话不可用」，不呈现任何令牌。
- 唤醒判定为 config.json `wake_enabled` > env `XC_WAKE_ENABLED` > 默认；仅主控且前两层都未设时默认 true，来源 `interactive-lead`，且只放行本次须处理消息。引擎供给成员恒 true。`attemptWake` 统一用 `sessionTurnInProgress` 忙闸：进行中只落邮箱并标记结构化 `wakeDeferred:"recipient-turn-running"`，不写 nonce。Stop 钩子宿主时限为 10s，唤醒侧 turn 锁等待上限为 12s；只有等待超时仍拿不到锁才延后。显式 steer 先取锁确认目标确实忙才抢占；若取锁时已空闲，则降级普通唤醒并立即复过忙闸，复检变忙仍落 `wakeDeferred`。Stop 的读邮箱→判定→标 idle 与忙闸取同一会话 turn 锁，取锁后重新读取活性，关闭交接漏醒窗口。
- blocked 回报不论 urgent 都给任务创建者 urgent 回执并尝试唤醒，不占也不受 `XC_URGENT_REPORT_MAX` 约束；审计 `urgentSource:"blocked"`。urgent 回单只通知任务创建者，非创建者 lead 不额外写邮箱或唤醒，仅通过现有任务观察面拉取；看门狗告警、唤醒失败/容量告警仍按各自收件人规则处理。report/告警唤醒正文首位携带同一摘要要点，行动提示保留，总长 ≤4000。
- `xc_relay` 可选 `replyTo:string`（仅队内轴）：只校验目标存在于队内邮箱历史，找不到整单拒绝且零写入，不在此处检查环；消息落盘 replyTo。请求帧作为父件时摘录固定遮蔽，普通父件仍取首行；`xc_read({scope:"inbox",thread})` 可选 `thread:string`（taskId 或消息 id）：按同一线索键只取该组未读（含 replyTo 链），保持原排序/审批门/窗口，窗口外不消费，payload `thread{key,matched,returned,group}` 标明组头。
- v0.10.10 恢复排队与直接唤醒：成员名下已有 claimed/in_progress 执行单时，解除默认恢复为 claimed 并排在执行单之后（`queuedBehind`），成员可显式 `xc_report(in_progress)` 并行；终态与暂停回执条件性带 `remainingExecutingTasks`，快照 `openTaskId` 与 self 接手包按同一执行顺序取首张，解除后刷新快照。直接唤醒的六种跳过原因与提示分流见 §16.3、§21.2。
- 边界：插件没有已证实的外部回合中注入/排队通道；空闲唤醒是另起无头回合；Stop 连续拦截上限以宿主为准（3 次）；跨 app-server 并发保护未核实。详见 LIMITATIONS 第 3/31/32 条。

## 19. v0.10.7 增量：peermsg 锁位置、活性纠正与唤醒降噪

### 19.1 peermsg 队列锁位置与跨版本限制

peer 队列文件追加与排空共用的跨进程锁文件从 peer 根下的 `locks/` 移到 peer 根父目录下的 `zcode-crosschat-peermsg/locks/`；同一父目录下的 peer 根共用该目录，锁名仍按数据文件路径区分。父目录不可写时退回原位置。`zcode-crosschat-peermsg` 目录长期保留、无需清理，锁文件用完即删。

**升级窗口限制**：新旧版本进程各用一把锁（旧版在 peer 根下、新版在父目录），跨版本并发保护不共享；重启宿主后统一使用新版位置。该限制不影响同版进程之间的互斥。

### 19.2 活性视图与看门狗误复活修复

活性视图不再接受 `heartbeat-stale` 作为自述 `dead` 会话的复活证据：系统回收复用旧 pid 可制造该归类。只有该会话自己的心跳在 60 秒内（peer live），或自己的钩子把记录写回非 `dead`，才算复活；残留 peer 记录按 pid 存活归类的 `lastSeen-stale`，与注册表记录 pid 存活的「一票否决」两路判据保持区分。

看门狗不再把已判死成员错误「重新武装」并重复发送 `member-dead` 告警；死成员不再混入告警收件人名单。派单与回执的既有认领、归属校验不放松。

### 19.3 唤醒降噪（N1）

唤醒被关闭（`wake_enabled` 生效值 false）时，挡下按**收件人**进入 120 秒冷却：键为被唤醒会话的 sessionId（无则 teamId + 成员名），窗内重复尝试零审计（不写 `wake-skipped`）；回执返回短码并带 `wakeSuppressedCooldownMs`。看门狗补醒、告警唤醒、重新通知与中断恢复补醒等引擎自动路径据该标记同样不写 `dispatch-resume`/`report-resume`/`watchdog-wake`。闸在冷却期内重新打开时，下一次尝试立即照常唤醒（先判闸、后判冷却）。

冷却窗沿用 `XC_DISPATCH_RESUME_COOLDOWN_MS` 的语义（缺省 120s、0 = 显式不冷却、非法值回落缺省）；冷却账与闸指纹存于 `capacity/wake-alert-state.json` 的 `wakeDisabledCooldown` 节，写入时清理超过 24 小时的陈旧条目。wake-disabled 的跳过原因行与回执 note 按闸指纹（来源层、takenOver 标记、畸形披露）节流：首见或指纹变更给全文，同指纹后续尝试给短码。30 分钟 wake-off 持续告警不受冷却压下影响。

**行为变更**：补醒防风暴上限改为按**尝试**计数，不再只看 `delivered !== "mailbox"` 的真唤醒行。10 分钟窗与缺省 5 次上限不变；mailbox 降级也占额度。唤醒关闭期间同一收件人 10 分钟内至多 5 次尝试，被冷却压下的尝试零审计、天然不占额度。

### 19.4 派单死成员拒绝与来源 attempt 补全（N2/N5）

`xc_dispatch` 在团队锁内、建单与写邮箱前检查 ready 目标的会话记录：已自述 `dead` 且 `livenessTs` 可信时以 `member_dead` 拒绝，落 `dispatch-refused` 审计，回执给出核实、等待重注册或改派指引。读盘失败或时刻不可信继续 fail-open；`xc_relay` 不受影响。

`xc_relay` 的双轴与 peer 轴同名报错在 message 中给出可直接复制的候选。只给 `sourceTaskId` 时从任务板补当前 attempt；未认领返回 `source_attempt_unavailable`。归属与过期校验不放松，仅给 `sourceAttemptId` 仍拒。

### 19.5 唤醒失败证据与回合收尾（N3）

唤醒子进程日志出现失败证据后不再立即判 `wake-failed`，而是继续等到回合收尾，上限复用 15 分钟在途窗。有完整收尾证据则记新事件 `wake-completed-with-retries{where:"wake-child",evidenceLines:N}` 并停止等待；子进程已退出或到时仍无收尾才走原 `wake-failed` 路径。`sessionNotFound` 分支保持立即结算；回执面的失败标记同接完成判据。已有供应商分类时不进入自由文本 `session not found` 重试。自动重绑重试仍恰一次，最终签票沿用首次签票的 registry→team 组合锁顺序，在锁内重查活体票据、当前成员与实际正文；已读、撤回、作废或正文变化即停止签票，steer 仅在全部闸与签票复验通过后于组合锁外抢占。`wake-retry.reason` 与重试 `trigger` 使用稳定分类码，原始诊断只留本地输入日志，不进入审计 reason/trigger；`wake-retry-skipped.reason` 不包含另一张在途票据原值，只保留 `inflightNonce` 摘要。

### 19.6 状态与上下文提醒（N4/N6）

`xc_overview({view:"status"})` 文本的 checkpoint/unread/context 三行折叠已判死成员，末尾追加一行 dead 汇总；成员名下有未读时带待回池数。team 视图与 status payload 的全员明细不变。

hook 与 status 的上下文积压提醒改为「先 `xc_read({scope:"inbox"})` 消费未读（或 handoff 换新会话），再 `xc_team checkpoint` 落盘摘要」，并明说 checkpoint 不搬走信箱全文。`staleDiscarded` 只数本次新丢弃；为 0 时收件文本不出该段。

### 19.7 补醒去重竞态与审计对齐

`attemptWake` 把在途复验与唤醒票据签发收进同一把注册表锁，修复多个 MCP server 进程在「会话已迁移为 idle、第一张票据尚未签发」窗口重复补醒的竞态。锁等待上限 2 秒；注册表或团队锁竞争直接邮箱降级，显式纠偏与普通唤醒适用同一规则，不再有锁超时后单独签票的例外。v0.10.13 起重试路径沿用首次路径的 registry→team 组合锁顺序，并在最终签票锁内复验活体票据、当前成员与实际正文；已读、撤回、作废或正文变化即停止签票，steer 仍可抢占在途回合。`wake-retry-skipped.reason` 不再包含另一张在途票据原值，只保留 `inflightNonce` 摘要。

中断恢复的 `resumeIdleMembersOnce` 与清扫补醒段保持审计口径：`dispatch-resume`/`report-resume` 在 attemptWake 返回 `note` 时原样记录，并在 `wakeDeferredReason` 存在时记录该原因；忙闸返回 `wakeDeferredReason:"recipient-turn-running"`。容量闸仍使用既有 `wakeDeferred`/`retryAfterMs` 标记。`wakeSuppressedCooldownMs` 路径继续零审计。

### 19.8 中断检测硬超时与缺变量提示

中断检测对宿主库的单拍读取加 2 秒硬超时；超时终止工作线程并按临时错误静默重试，下一拍照常。既有 3 秒轮询相位、只读连接、Node 22.5 要求与手动中断覆盖边界不变。

缺少 `CLAUDE_SESSION_ID` 时，启动阶段经 stderr 提示一次（`interrupt-idle detection idle`），轮询照常，但不查询任何会话。该环境变量依赖与 SessionStart 改写 `lastTurnTs` 等既有边界见 LIMITATIONS 第 32 条。

### 19.9 工具返回的 `wakeDeferred` 联合类型

`xc_relay` / `xc_dispatch` / `xc_report` 返回值顶层的 `wakeDeferred` 是同名双类型，本版不改名：

- 忙闸：字符串 `"recipient-turn-running"`；
- 容量闸：`WakeDeferral` 对象 `{reason:"capacity-red",detail:string[],watermark:number,freeBytes:number,cooldownMs:number,retryAfterMs:number,cooldownActive:boolean}`。

调用方须先区分字符串与对象，再读取对应字段；未延后时该键缺席。工具入参 schema 不变。

### 19.10 测试与兼容边界

本版测试覆盖锁位置与跨版本回退、死会话复活证据、N1–N6、补醒去重（含真实子进程形态）、中断单拍超时、缺变量提示与审计对齐。工具仍恰 10、命令仍 8、0 新增必填配置；既有配置项语义除上文明确标出的行为变更外不变。

## 20. v0.10.8 增量

### 20.1 投递方式（v0.10.8-01）

`xc_dispatch` 与 `xc_relay` 接受可选 `delivery:"auto"|"mailbox"`，缺省 `auto`（0.10.7 行为）。`mailbox` 表示本次调用不发起唤醒，消息照常入箱，新投递的回执与审计带 `delivery:"mailbox"`；它不是免补醒标记，成员空闲且唤醒开启时看门狗仍会补醒。`mailbox` 与显式 `urgent:true`、`steer:true` 或 `interrupt:true` 并用时整单拒绝、零写入（该互斥闸属于 `xc_relay`；`xc_dispatch` 的 schema 不暴露这三个参数，未知参数由 SDK 的 schema 校验剥离，因而不会触发此拒绝，也不会传递到 handler）。非法枚举值由 schema 拒绝。忙成员时 auto 与 mailbox 都落同字段的 `dispatch-deferred-busy` 审计，信封带既有 `deferred{reason:"busy"}` 语义；mailbox 给忙成员时仍带 `wakeDeferred:"recipient-turn-running"`，回合一结束由看门狗的 deferred 补醒叫起。两面口径须分清：`xc_dispatch` 回执的 `wakeDeferred` 按**忙闲闸**判定（收方有 claimed/in_progress 在途任务或回合正在跑时本次不唤醒，值为 `recipient-turn-running`）；而消息信封上的 `wakeDeferred` 标记只在收方**回合正在跑**时写入，供看门狗在回合结束后补醒。只有「在途任务而回合空闲」的投递，信封不带该标记，由看门狗把该未读派单（task-assignment 帧）作为独立补醒候选兜底。peer 轴仍走原队列/管道，不新增唤醒。

### 20.2 任务槽与续接（v0.10.8-02）

`xc_claim` 的单在途闸只数 claimed/in_progress；blocked 保留在任务板上、属主与 attempt 不变，但不占可执行槽，claimed/in_progress 在途仍拒绝再领。stale sweep 回待领池时，创建者收到 `status=pending`、原因 `stale-swept` 的 task-receipt，信封快照同为 pending；该回执仍须处理且保持回执高档排序，不触发 completed 回执矛盾检测。

被扫回 pending 的任务，其 stale 撤销 attempt 的原认领者可提交一次非空续接说明（`xc_report status=continuation`），写入任务 history 与 journal，不改变任务状态、不投递回执、不唤醒；同一 attempt 不可重复提交，任务重新 claim 后旧 attempt 不得再续接。journal 先落盘、再记已提交标记；团队状态写失败最多留下重复说明，不会使补交资格永久失效。claim 成功时若任务 history 含 continuation 事件，回执文本提示先调用 `xc_read({scope:"journal", id:taskId})`，payload 条件性带 `continuationCount`；没有续接说明时回执与之前逐字节一致。

### 20.3 回执密度（v0.10.8-03）

inbox 的 task-receipt 注入正文默认精简为 evidence 条数、路径与 sha256 摘要；磁盘消息与 JSON payload 保留完整 evidence。`xc_read({scope:"task", field:"evidence"})` 分页取回的是任务当前（最近一次回报）的证据，更早回执里的证据用 `xc_read({scope:"mail", id:<消息 id>})` 读。`xc_report` 的可选 `note` 随本条回执投递，不另发消息，也不与 `continuation` 同用；空白 note 拒绝。同任务、同发送方、同来源且无 urgent/interrupt/refs 的普通消息在 inbox 文本中合并为一个带逐条头的块；拼接前先剥离各条正文里伪造的逐条头行（行尾带空白也算），真实逐条头只由消息元数据在拼接时生成，JSON payload 原文不动。合并块按既有批次预算原子消费，高优先级消息保持优先；单个合并块自身超过批次总预算时按该预算硬切并附逐条全文指针，消费原子性不变，payload 附 `mergedBlockTruncated` 计数，注入面不随合并条数无上限增长。JSON `messages` 与磁盘邮箱仍逐条保留原形状。

### 20.4 回合中的提醒（v0.10.8-04）

每次本插件 MCP 工具返回后，若调用者存在可行动未读（插队/纠偏、未读派单、撤令、blocked 回执），结果尾部追加一行提醒，按会话 `lastTurnTs` 分为「本回合新到」与「之前遗留」两组计数，JSON 面附可选 `pendingActionable`。该观测只读、不唤醒、不发消息；`xc_read({scope:"inbox"})` 消费后提醒消失，原 `pendingInterrupt` 语义保持不变。审批门控帧、普通聊天（即使信封带 taskId）与非 blocked 回执不触发。邮箱存在坏行时追加坏行数披露（结果里是 JSON 的文本块附可选键 `malformedLines`，与 `xc_read` 响应里的同名键同名同义），提示可能包含无法解析的紧急消息或派单；不与可行动未读的精确计数混为零。整箱读取失败仍不附提醒、不谎报 0 条。

### 20.5 残留审计（v0.10.8-05）

每个状态根至多每 5 分钟认领一轮只读审计两类残留：`wake-child-lingering{pid,treeMb,ageMin}` 表示唤醒子日志已有回合完成证据、进程仍存活且完成超过 2 分钟；`turn-unclosed{sid,treeMb,ageMin}` 表示会话自述 running、pid 存活且回合起点超过 `XC_TURN_UNCLOSED_MINUTES`（缺省 30 分钟，0 关闭）。认领在 watchdog-state 锁内只比较并更新时间戳，扫描与进程树采样在锁外，各服务进程共用一轮；锁忙或认领后进程崩溃则跳过该轮、下个间隔照常。修改不足 2 分钟的生命周期文件不读取内容，更旧文件仍完整判断。各生命周期对象/回合至多一条，去重账在 watchdog state；审计写引擎日志，不发消息、不唤醒、不杀进程，`xc_overview({view:"status"})` 在数量大于 0 时显示一行。`wake-degraded` 的传输降级扩到 APICallError 的 502/timeout/connect，且只在有失败证据时记录。

### 20.6 登记清理（v0.10.8-06；v0.10.9 增补逐项容错、失败审计与只读预览）

每个状态根至多每 5 分钟认领一轮，清理确认已死的会话登记与证词。五道闸必须同时满足：不在任何花名册；记录的 pid（若有）不存活且最近活动超过保留期；名字表无绑定；名下无 pending/claimed/in_progress/blocked 未结任务；不是当前进程自己的会话。活动时间取 `lastEventTs`、`lastSeen`、`livenessTs`、文件 mtime 中最新的。主体会话已不存在且超过保留期的孤儿证词也清理；真实 peer 目录、活会话、近期活动、花名册成员与被名字表引用者一律不碰。

`XC_DEAD_RETENTION_DAYS` 缺省 7 天、0 关闭且不认领；每认领轮合计上限 100 个登记/证词文件，额度只数真正删掉的文件，积压时需后续认领轮。认领在 watchdog-state 锁内只比较并写时间戳，发现与删除在认领锁外及既有注册表锁内执行，各服务进程共用一轮；锁忙或认领后进程崩溃则跳过该轮、下个间隔照常。发现环节以 mtime 粗筛且 sessions 目录只列举一次，注册表锁内重新读取并复验全部判据后再删；花名册、名字表或团队状态读取失败时放弃该认领轮，下个间隔再试。删除顺序固定为先登记、后同名见证——登记没删掉时，同名见证这一轮不碰。有实际删除时照旧记 `registry-prune{sessions,witnesses,retentionDays}`（清理中途因意外出错的轮次也先按已成功删除的数量写该审计，审计写失败不替换原错误）。被清理会话下次输入由 SessionStart 自动重新登记。

**逐项容错与失败审计（v0.10.9-01）**：单个文件删除出错（「文件本来就不存在」不算）不再中断整轮——记下哪个会话、哪种文件（登记/见证）、错误码，然后继续下一个候选；这一轮删不掉的文件下一轮照常再试，失败项不占每轮额度。一轮里只要有失败就写一条审计 `registry-prune-errors{failed, errors, retentionDays}`：`failed` 是本轮真实失败数（不是样本数），`errors` 至多 5 条 `{file, code}` 样本（`file` 是相对状态根的正斜杠路径，`code` 是文件系统错误码、错误没有该属性时此键不出场），零删除的轮次也写。它在注册表锁内、整轮结束时写，受 5 分钟认领窗口约束（前提是认领时间戳能写进看门狗状态文件 `capacity/watchdog-state.json`——该文件尽力而为、写失败静默；写不进去而引擎日志写得进去时认领每拍成立，清理随看门狗每拍〔缺省 60 秒〕跑一轮，这条审计也随之每拍一条，属 0.10.8 认领机制的既有退化，非本版引入），每个状态根至多 5 分钟一条；常规 `registry-prune` 审计照旧独立书写，两者互不影响。

**整轮失败留痕（v0.10.9-01）**：清理函数仍会原样上抛两类错误——发现阶段的目录读失败、拿锁失败（同一个错误对象，不包装不吞）；「单个文件删不掉」不再属于上抛之列。看门狗调用点不再空吞：锁忙（别的进程正在清理，属常态）照旧静默跳过，本轮不清理、不写任何审计；其余错误写一条审计 `registry-prune-failed{stage, code, error}`（`error` 截断到 200 字符；`code` 是文件系统错误码、错误没有该属性时此键不出场，与 `registry-prune-errors` 的样本 `code` 同写法），写完仍不上抛，绝不阻断看门狗后续的成员扫描。频率按 `stage` 分口径：`stage:"prune"`（清理阶段出错，含发现、拿锁后的执行）发生在认领之后，受 5 分钟认领窗口约束（前提是认领时间戳能写进看门狗状态文件；写不进去而引擎日志写得进去时，清理与这条审计每拍一条，属认领机制的既有退化），每个状态根至多 5 分钟一条；`stage:"claim"`（认领阶段出错：保留天数解析、5 分钟认领）发生在认领之前，没有 5 分钟窗口约束，每轮看门狗扫描至多一条（与 `watchdog-sweep-failed` 同口径）。

**清理只读预览（v0.10.9-02）**：`xc_doctor({action:"prune-preview"})` 按与清理完全相同的判据预览可清理量——清理与预览共用同一段发现阶段代码，判据不会分叉。入参无其他参数；缺省调用（无 action）仍是纯只读体检，未知 action 值仍被入参校验拒绝。返回 `enabled`（`XC_DEAD_RETENTION_DAYS=0` 关闭时为 false，此路径不列目录）、`retentionDays`、`sessions`/`witnesses`（**全部**可清理数，不受每轮 100 额度截断）、`maxPerSweep`（每轮删除上限，缺省 100）、`samples`（至多 20 条 `{sessionId, kind, fileMtimeMs}`，按清理的处理顺序：登记候选在前、孤儿见证在后，各按会话号排序；`fileMtimeMs` 是登记/见证文件的修改时间——判据活动来源之一，不是「最后活动时间」）。预览是发现阶段口径：不持锁、零写盘、不认领清扫窗口、不写审计；实际删除前清理会在注册表锁内逐条复验，数字可能有小出入——预览只判「是不是候选、同名见证在不在」，不知道文件实际删不删得掉（如路径被同名目录占位），`sessions`/`witnesses` 可能多于实际删除数，差掉的文件在真正清理时落 `registry-prune-errors`。发现上下文读不了（名册或团队状态损坏等 fail-closed 场景）时预览**判不了**：计数全零并带 `note` 说明，不是「没有陈旧登记」；状态根不可用时 `enabled:false` + 全零 + `note`。升级到带自动清理的版本前后想知道会删多少时用它。

### 20.7 状态根锚定（v0.10.8-07）

状态根解析序在钩子 `resolveHookContext`、MCP `resolveDeps` 与采纳面 `adoptHookBoundIdentity` 三处一致：① 会话基记录 `peers/base/<sid>.json` 的可选 `stateRoot` 锚存在且有效（目录存在且含 `registry`）则用锚；② 否则按 G-27 向上发现（≤12 层、最近祖先优先、起点在 `.crosschat` 内时向内归一）；③ 再否则裸拼 `<workspace>/.crosschat`。MCP 的会话 id 取 `CLAUDE_SESSION_ID`，缺失则跳过①、保持旧行为。

SessionStart 首次把本回合解析根写进锚；同一 sid 的后续 SessionStart 不覆盖有效锚。锚失效（目录不存在或不含 `registry`）时，第一个看到它的 SessionStart/UserPromptSubmit/Stop 钩子记 `state-root-anchor-stale{anchor,root,sessionId}`，按首写锚定口径重钉到本回合回落结果；一个失效期每会话至多一条。`state-root-resolved` 的 `via` 新增 `anchored`（锚与 cwd 派生根不一致时；等值命中沿用发现口径）。无头 `--resume` 子进程使用被唤醒会话自己的锚根；无锚会话行为与 0.10.7 一致，不提供逐次调用覆盖开关。锚是同机可写文件，只影响状态根选择，不放松既有路径与身份闸；新旧版本并存窗口与回落根无效时的持续失根边界见 LIMITATIONS 第 38 条。

### 20.8 兼容与测试

工具仍恰 10、命令仍 8、0 新增必填配置。测试走真实 MCP 或真实钩子入口覆盖 mailbox 零唤醒与冲突零写入、blocked 槽位与续接一次性、回执精简/全文/合并、回合中提醒、残留只读审计、登记清理五道闸/锁内复验/重新登记、状态根三入口/无头子/钩子重钉。`staleDiscarded` 保持 0.10.7 的本次新丢弃口径，仅补回归覆盖。

## 21. v0.10.10 增量：暂停来信、恢复排队、邮箱互斥、旧连接守卫与半提交

本节只追加新契约，不改 §3/§7/§7.1/§15.2/§15.3/§15.5 的冻结示例与既有键集。工具仍恰 10、命令仍 8、0 新增必填配置、0 新增环境变量。以下审计键集均含行级 `ts`；可选键只在有值时在场。

### 21.1 暂停任务补认与自动绑定（01）

- 收件侧绑定来信的现行判据是三个独立条件的合取：信封 `taskId` 指向的任务仍属开放态（claimed/in_progress/blocked）；信封 `attemptId` 等于该任务当前尝试号；任务属主等于收件人。完成、失败、取消终态，撤销回池（attempt 清空），换代（attempt 变化）仍使来信失效；带来源快照的消息还须满足来源任务仍由发件人持有同一尝试，来源任务先到终态且与快照状态不同也失效。
- 自动绑定只在成员名下开放任务**总数恰一**且该任务 `attemptId != null` 时发生；多张开放任务不取数组第一张。`xc_relay` 的收件快照、发件自动快照与 `xc_dispatch` 发件快照共用该规则；显式 `sourceTaskId`/`sourceAttemptId` 分支不变。
- 无绑定消息按成员投递：顶层不带 `taskId`/`attemptId`，也不带自动 `sourceTaskId`/`sourceAttemptId`/`sourceTaskStatus`。去重键仍含任务号、尝试号与来源字段，无绑定件已读即退出去重键；线索键退回复链或消息号，按任务号读线索时看不到它，整箱读仍送达；看门狗宽口径只认带任务号的非回执消息，无绑定普通消息不进该候选，但被「回合进行中」打回的无绑定加急/中断件仍会补醒；撤回只认发件人与未读，不看任务号。
- 绑到本人暂停任务的普通来信会进入看门狗宽口径候选；唤醒提示不得对它下达必然被拒的认领指令，按 §21.2 的现状分流处理。

### 21.2 恢复排队、直接唤醒与清扫（02）

- `xc_team({action:"unblock"})` 检查成员名下是否另有 claimed/in_progress 执行单：有则恢复目标固定为 claimed，回执与 `unblock-notice` 带 `queuedBehind`；无则回 `preBlockedStatus`。执行顺序为 in_progress 在前（组内保持任务板数组序），claimed 按最近一次进入已认领（`claimed` 或 `unblocked->claimed`）时间升序，同刻按任务号字典序。两张都显式报为 in_progress 后仍按板面数组序，不按进入 in_progress 的时刻重排。
- 重复申报 blocked 只刷新原因与历史，`preBlockedStatus` 保留首次进入 blocked 前的状态，不被后续申报覆盖。恢复目标缺失或非法时任务回池并清属主、尝试号与指定受领；升级前已经坏掉的恢复目标同样在解除时回池，不在本版重建。
- 单执行槽不再对恢复与显式启动设防：成员可对排队任务显式 `xc_report(in_progress)` 并行推进，插件不做冲突检测；`xc_claim` 的认领闸与成员自解行为不变。`preBlockedStatus` 缺失或非法时按回池字段口径清属主、尝试号与指定受领，回执 `repooled:true`、`status:"pending"`，不写通知、不唤醒；任务历史记 `unblocked-repool`（任务历史事件，不是 engine 审计事件）。
- `xc_report` 的 completed/failed/blocked 回执在名下仍有执行任务时带 `remainingExecutingTasks`；in_progress 与唯一执行单完成时不带。两个快照写入者都取同一执行序的首张作为 `openTaskId`：解除后刷新快照，self 接手包任务列表按「in_progress、claimed、blocked」排列，`executionOrder` 与建议同步；执行任务不少于两张时，建议先给一行执行顺序，不被基础帽截掉。
- 解除通知入箱后直接尝试唤醒：回池/无通知/无会话号/成员状态挡唤醒/回合进行中/目标已换人分别返回 `wakeSkipped:"repooled"|"no-notice"|"no-session-id"|"member-state"|"turn-running"|"rebound"`；只有其余情况才调 `attemptWake`。成员行缺失或 removed 都归 `member-state`，文案分别说明已不在板上或已移除；看门狗只承诺条件满足时尝试补醒。
- 唤醒提示按任务**当前状态**分流：pending 且无指定受领人或受领人就是被唤醒成员时提示直接 `xc_claim`；claimed/in_progress 且属主就是被唤醒成员时改为从 `xc_overview` 任务板取 attemptId、核对属主后先 `xc_report(in_progress)`，并在有前单时列出先做哪张；blocked、他人任务与终态不附任务号或 taskAction，避免必然被拒的认领指令。板上找不到任务时保留既有兜底（派单票可能先于建单落箱），首次唤醒、sessionNotFound 重试与看门狗补醒共用同一分流。
- 排队任务清扫先看任务自身 `updatedAt` 超过 `stale_task_minutes`，再看属主在途票据与引擎证言：running 证言在两倍阈值内豁免，其他证言在一倍阈值内豁免，进程已亡证据取消豁免。被扫回时清属主、尝试号与指定受领，回执只发创建者（`status:"pending"`、原因 `stale-swept`），不通知原认领者；每次终态回报成功后的边沿立即清扫一次，本次工具心跳在边沿动作之后才写。v0.10.12 起定时入口与终态回报边沿共用同一提交顺序：锁内只准备撤销、回执与唤醒计划，先写任务板，再追加回执与审计，锁外执行 `runWakePlan`；清扫判据不变，写板失败零提前回执，写板后追加失败保留已回池板面且不执行唤醒。

### 21.3 邮箱写入互斥与通知失败（03）

- 队内邮箱追加与整文件改写共用团队锁：锁外 `appendMailbox` 自动取锁并等待，锁内调用必须用 `appendMailboxLocked`/`mutateMailbox`/`deleteMailboxMessagesLocked`；自动取锁可带整体等待预算，后台路径统一 15 秒。等不到时返回 `busy`，`lock` 只有锁文件名，不带状态根路径。进程内队列不传预算时没有缺省等待上限；隔离区暂存队列的同形问题本版未改。§7.1 提到的 `deleteMailboxMessages` 是旧名，现行符号是 `deleteMailboxMessagesLocked`（旧别名已删除，行为不变）。
- 后台追加逐条等锁、逐条隔离失败：成员供给回执、转办过期、审批过期、看门狗告警与主控告知的追加失败都落 `mailbox-notice-append-failed{teamId,to,kind,error}`，`kind` 取 `provision-receipt`/`tool-expired`/`approval-expired`/`watchdog-alert`/`lead-alert`。压缩完成状态本版不再追加邮箱通知，因此不再产生 `compact-completion-notice` 事件；补醒仍按 §17 的条件化结果披露。- 转办过期清扫的通知段逐条容错：单条失败只审计、不重试，不影响其余条目；请求方回执写不成时，已通知过 lead 的请求照常补审批过期收尾。清扫审批文件前先收集存活台账 `approvalFile` 的规范化路径，保护被引用的旧自定义审批文件；台账目录不可读，或存在任何 unreadable/损坏台账时，本轮跳过全部审批文件删除，不中断已完成的过期迁移、回投与通知段；扫描完整时才清理无台账孤儿与确定超期的终态审批文件。看门狗告警仍是全有或全无：任一收件人失败，死亡台账不标 sent，下一轮对所有收件人重发；pending 重发遇锁忙不消耗重发次数，其他通道失败仍计一次，耗尽时按无存活收件人或通知通道失败写实际原因。
- `xc_team({action:"init",takeover:true})` 的接管已生效而旧主控通知失败时返回 `notice_delivery_failed`，带 `committed:true`、`action:"team-init-takeover"`、`missingNotice:"takeover-notice-to-previous-lead"`、`to`，并不再尝试唤醒；`lead-set` 审计与快照刷新发生在通知之前。`xc_team({action:"transfer"})` 给原主控自己的回执失败时仍成功，带 `warnings`，新主控通知不受影响。
- 审批门三条路径的最终临界区：收件箱 `xc_read({scope:"inbox"})` 的守卫、审批门、消费章与拒收回执都在团队锁内；历史分页只对 `tool_request` 帧取团队锁，锁内完成守卫、审批门与消费章；转办清扫的台账过期迁移在团队锁内，回投与主控收尾在锁外逐条隔离。`ToolGateContext.teamLockHeld` 固定为 true，收件箱与历史分页 `tool_request` 走锁内形态，其他帧只判失配。策略短路与 `xc_review approve/deny` 也整段取团队锁，拿不到返回 `busy` 且零写入。缺失台账的 `tool_request` 帧以请求方邮箱中同 requestId 的拒收回执去重，至多回投一份。
- 压缩完成状态改为拉取式，不追加完成通知；补醒只针对压缩窗口内新到消息，锁忙或失败均进 warnings，不改变已提交结果，也不带 `noticeMessageId`。无新消息时不补醒；详见 §17。

### 21.4 旧连接、身份守卫与接管（04）

- 会话号不符的旧连接每次调用都得到 `identity_stale`，载荷带 `boundSessionId`、`currentSessionId`、`tool`，不清连接缓存；恢复路径是显式 `xc_identify`。审计 `identity-stale-refused{teamId,agentKey,boundSessionId,currentSessionId,tool}` 按状态根、连接、花名与新旧会话号去重，同一连接的同一次失配最多一条。
- 团队板主文件损坏且 `team.json.bak` 可用时，`readTeam` 静默恢复备份、保留残损文件并记录 `team-state-recovered`；锁内身份授权可能依据该陈旧名册放行，随后写板会把备份内容写回真源。`readNames` 损坏则直接失败，不走备份恢复。看门狗在发现该回退时仍按花名册不可信处理并放弃本轮清扫。
- 入口矩阵：dispatch/claim/report、队内 relay 发送/撤回、inbox、mail 的 tool_request 帧、team 的 transfer/member-add/member-stop/idle/cancel/unblock、review 的队内暂存 list/接受/丢弃与 approve/deny 全量判不在册、已停员、会话号失配（list 在锁内读取前后各复验一次）；team init（团队已存在时）、`xc_identify` 改名、release、checkpoint/compact，以及 mail 其他帧/statusOnly、task/handoff 只判失配。team init 额外拒绝在册且 `state=removed` 的原停员连接（含 takeover），返回 `member_removed` 且零 lead/历史/邮箱写入；不在册新会话的显式接管路径不变，已停会话重新入队成为 ready 成员后按新对象判定。peer 轴的 relay 发送与 peer 轴的审阅接受/丢弃，以及 peer/peer-msg/journal，不要求队内身份；免注册的全景与体检保持豁免。已停员成员读 inbox 从成功变为 `member_removed`，停机帧仍未读。`member-stop` 预检后、团队锁内复验时若成员会话号已变，返回 `stop_precondition_changed`，不触碰新会话持有者；调用方应针对当前成员重新发起停员。纯读取失配时 `xc_overview` 不附个人字段，其余适用入口报 `identity_stale`。
- 策略短路、审批决定与历史分页审批门都在团队锁内重读团队并守卫，锁忙返回 `busy` 且零写入；缺失台账首拒回执至多一份。member-add 只在入口校验主控，供给收尾不再校验，主控在供给窗口内改名不影响已授权供给成功；对 ready 的同名成员仍拒绝重供给。
- 普通唤醒票据注册时按上述票据授权谓词复验成员行：目标已换人得 `wake_target_rebound{name,ticketSessionId,holderSessionId}`，票据不消费，审计 `wake-target-rebound{teamId,name,ticketSessionId,holderSessionId}`；欢迎票据仍按供给代次规则并额外要求当前行处于 provisioning。`attemptWake` 入口记录目标比对结果，分层唤醒闸的既有 `wake-skipped` 语义优先；放行后在签票前于注册表锁内重读成员行，换人则放弃唤醒、不签票/不盖租约/不 spawn，返回 `delivered:"mailbox"`，审计 `wake-abandoned-rebound{teamId,to}`。两个放弃分支都挂如实 steer 降级回执；`steer-degraded{result,reason,scene,teamId,to,by,viaUser?}` 与 `message.steerResult` 同步披露。
- 接管第四道闸：旧持有者会话记录未自述 `dead` 且其中的进程号仍活时，`takeover_live_holder` 带 `source:"session-record"` 与 `boundPid`；peer 轴活记录路径带 `source:"peer-record"`。首个不可逆操作前在 registry→team 组合锁内复验旧绑定、在途票据与第四道闸，变化时返回 `takeover_precondition_changed` 且零副作用；稳定不满足（成员会话号为空、名字表绑第三会话而成员行仍旧）与判活后变化在 message 中区分，并带 `nameSessionId`/`memberSessionId`。peer 轴慢扫描留在锁外，组合锁内不复核 peer 轴第二、三道闸。注册后声明职能按注册后的身份落盘。
- 唤醒票据授权（v0.10.12）：欢迎票必须命中相同非空供给代次；当前 `provisioning` 成员行的会话号为空时允许首绑，非空时必须与票一致，`removed`/`failed` 行分别按实际原因拒绝。普通票不得占用 `provisioning` 行，且必须命中当前非 `removed`/`failed` 成员行的非空会话号。缺成员行（首次建队也不例外）、欢迎票空供给代次、普通票空会话号或索引/团队读取失败一律拒绝，票据不消费；授权结果为 `attempt-mismatch`（含票据或成员行代次任一为空、状态不符或代次不同）时，显式 `xc_identify` 路径报 `member_provision_superseded` 并落 `member-add-superseded`，SessionStart 钩子路径只写 `wake-ticket-binding-skipped` 并带授权原因；普通票会话号不符走 `wake_target_rebound`，其余授权原因报 `wake_ticket_not_authorized` 与对应 reason；显式 `xc_identify` 的 removed 成员在票据授权前先由成员门返回 `member_removed`。SessionStart 在 registry→team 组合锁内严格复验名字表、成员行与票据后才写绑定；采纳锚移到绑定成功之后，失败回滚只恢复仍是本票的 used 状态，未恢复时 `ticketRolledBack:false` 且不承诺 wakeToken 兜底可用，不复活已撤销票。
- 注册占用与条件回滚（v0.10.12）：无票注册不得因 `names.json` 缺项而覆盖既有成员行；成员行非空会话号冲突或 `provisioning` 占用均拒，空会话号的合法首次绑定与同会话号幂等重绑保留。peer 轴注册失败回滚前比较成员行当前会话号，已易主则拒绝覆盖并披露 `register-rollback-refused`。改名板面干净判据纳入转办台账：未终态或未回答辞谢的转办（pending/approved 与未回答的 refused）在途，任一方向在途时双方不得直接改名；executed/error/denied/expired，或已按共享谓词判定为已回答的辞谢不挡改名。改名或接管后，插件不对旧的在途转办请求做任何自动处理（不迁移台账、不改投、不代为执行、不另发通知）：台账与邮箱消息都按成员键保留，同名接管后的持有者仍按成员键读取或回投旧请求（已批准且未读的旧请求帧照常留在该成员邮箱里），既有审批按请求号继续生效；已执行结果的回投仍按台账里的成员键投递，同名换会话不失效。
- 钩子消费归属（v0.10.13）：成员行是唯一持有者依据，缺行、空会话号、`removed`、`failed` 或读取失败默认拒绝；failed 成员不进入队内未读收集、展示、阻断与消费。UserPromptSubmit 与 Stop 在收集后、输出前，于 registry→team 组合锁内复验归属、未读状态与 `compactTarget` 供给代次，摘要、历史关联与 Stop 阻断均只使用复验后仍允许展示的消息集合；换代失败的控制信封被剔除且不写 `consumedAt`/`discardedAt`。展示与阻断集合不因 `consumedAt` 已写而过滤，已注入未读仍提醒、Stop 仍拦；消费章只对 `consumedAt === undefined` 且只在 UserPromptSubmit 写，Stop 只写 `guardAt`、不写 `consumedAt`。组合锁忙或复核读失败时，仅携带 `compactTarget` 的控制信封不展示、不阻断，普通未读摘要与 Stop 阻断照常且不写消费章；名字索引或团队板读取失败按拒绝语义，不展示该成员未读。停员收尾例外只允许原停员会话读取明确列出的消息 id；未列出的消息不因该例外开放。Stop 另可在阻断 reason 的固定说明行或非阻断 `additionalContext` 中向原停员会话展示这些消息，每次只给实际展示的消息写 `guardAt` 展示回执，未展示的留到下一次 Stop，不写 `readAt`/`consumedAt`；该回执仅在 stdout 写回调成功后写，不表示宿主展示确认。
- 改名占用竞态：改名占用与板面干净守卫移入组合锁、任何写入之前复验，不干净报 `team_rename_blocked`，两轴都拒、零写入。同会话双连接的旧缓存：由成员行会话号守卫覆盖，旧连接不能认领或消费新持有者邮箱。重供给后旧连接仍被注入：重供给在组合锁内、计算新任积压之前作废旧任未读 `shutdown-request`（保留磁盘行并盖 `discardedAt`），审计 `member-provision-shutdown-invalidated{teamId,name,previousSessionId,sessionId,messageIds,reason}`；作废失败记 `member-provision-shutdown-invalidate-failed{teamId,name,previousSessionId,sessionId,error}` 后继续 ready。
- 钩子不在工具守卫入口矩阵内：名字表路径与会话记录回退路径共用同一个归属判定，成员行是唯一持有者依据。名字表绑旧会话而成员行已是新会话时按未归属处理；没有归属的名字在回合开始与回合结束不收进队内邮箱处理：不注入未读摘要、不动队列、不拦截，也不注入失配会话的检查点提醒、上下文体积提醒与后台回合提示，不落对应的 `hook-prompt-submit-unread`/`hook-prompt-submit-interrupt` 审计；回合开始的事故摘要块（`hook-prompt-submit-incidents`）不看归属，失配会话仍会看到。旧会话自己的 peer 信照常。解除路径锁外重读成员行发现换人时 `wakeSkipped:"rebound"`，不调 `attemptWake`。

### 21.5 派单与完成回报的半提交（05）

- `xc_dispatch` 在团队锁内按「查重 → 建任务并一次提交带 `dispatchDelivery:"pending"` 的任务板 → 追加派单信封 → 补写 `dispatchDelivery:"sent"`」落盘，可选唤醒在锁外。写板失败零邮箱写入；信封失败返回 `receipt_delivery_failed{taskId,status,committed:true,to,message}` 并审计 `dispatch-delivery-failed`，任务已提交但不建新单。同票重派命中该 pending 任务时复用原任务补落信封，成功补落返回 `recovered:true` 与 `envelopeReused`。恢复对象是受领人相同、票面相同、状态 `pending` 且 `dispatchDelivery:"pending"` 的全部候选：恰一张时恢复；多张时返回 `dispatch_recovery_ambiguous{taskIds}`，普通重试与强制重派均零写入、不新建；零张时沿用原有查重与新建规则。较早的已投递活任务或未读信封不遮住待落候选。原信封仍现行且未读时复用它并再唤醒一次（`envelopeReused:true`）；仍现行但已读时只补投递状态、不再唤醒。原信封已失效（来源尝试已换或已作废）时不复用，改落带当前来源快照的新信封并唤醒（`envelopeReused:false`）；失效信封留在收方邮箱，由读箱丢弃。信封已落而状态补写失败时保留 `deliveryState:"pending"` 并把失败写入 warnings，本次不唤醒。首次派单或原信封未读的补落失败说明「投递状态待补落；同票重派复用仍现行的原信封、只补写状态而不追加信封，成功后才由派单路径唤醒；看门狗仍可能按未读派单补醒」；原信封已读的补落失败说明「投递状态待补落；原信封已读，重派只补写投递状态、不再唤醒」。同票重派按上述规则只修状态，不重复追加仍现行的信封。引擎回池未认领任务时，删除受领人的同一步清除待落的 `dispatchDelivery`，并在任务历史记 `dispatch-delivery-repooled`，任务进入共享待领池；回池终止的是任务板上的待落义务。原收方邮箱里可能残留一条指派信封，成员回来后读箱按任务当前状态处理；该信封所属任务已终态（completed/failed/cancelled）或已回池（任务上已无指向该收方的派发对象）时，不再作为同票重派的重复依据，派单继续按活任务查重与新建规则处理。没有自动补落入口；`xc_claim` 对投递待落任务返回 `dispatch_delivery_pending`。任务号在同一份任务板延续内不复用；主文件损坏后从备份恢复可能退回序号，不在该保证内。
- completed/failed 的同终态原样重报须同时满足：状态相同；attemptId 非空且等于当前尝试；回报者是当前属主且会籍校验通过。`result`/`error` 省略表示沿用板面，提供时逐字相等（含 null 与空串区别）；`evidence` 省略表示沿用板面，提供时条数、顺序、path 相同，说明经 `sanitizeEvidenceNote` 规范化后相同；显式 sha256 去首尾空白、转小写后非空时须与板面保存值相同。不重读历史证据文件、不重算哈希。内容或证据不同仍 `illegal_transition`，attemptId 不同走既有 `stale_attempt`。`note` 与 `urgent` 在重报时不生效。
- 回执查重键为消息顶层 `from`/`to` 与正文帧的 `type:"task-receipt"`、`taskId`、`status`、`attemptId`；`readAt`/`discardedAt` 不参与已有判定。已有回执时 `receiptReissued:false`、零追加、零唤醒、零新审计；回执缺失时补一条普通回执并带 `receiptReissued:true`，随后像首次回执一样唤醒创建者，出锁唤醒后写 `report-receipt-reissued{teamId,taskId,from,to,woke,wakeBack,wakeDeferred?,startConfirmed?,wakeFailureSeen?}`。不重跑的是清扫、依赖解除、级联取消、下游通知与快照刷新，这些边沿动作自带的唤醒也不做；写板之后、返回之前被杀时边沿动作不执行，也没有重试入口。
- 首次回报的创建者回执追加失败返回 `receipt_delivery_failed{taskId,status,committed:true,to,message}`，审计 `report-receipt-failed{teamId,taskId,from,to,status,error}`；任务板已提交，边沿动作照常。重报查重读取或补发追加失败返回同形错误并带 `receiptReissued:false`，外层据此短路；非终态回执失败会说明再次回报按普通路径再记一笔历史。给主控的通知追加失败单独进 `warnings`，不误报成创建者回执未送达。
- 已取消任务再次 `xc_team cancel` 按原取消历史补发回执，区分 `manual` 与 `dependency-deadlock`，并顺带补级联下游缺失回执；结果带 `receiptReissued`、`cascadeReceiptsReissued:[{taskId,to,reissued}]`，全部已在时整体 false、零追加、零唤醒。补发只唤醒本次新追加的目标，同一创建者多张回执聚合为一次唤醒；实际进入唤醒的目标逐个列在 `wakeByTarget[{to,delivered,wakeDeferred?,note?}]`，被唤醒门挡下或没有会话号的目标不进该数组。审计 `cancel-receipt-reissued{teamId,taskId,by,from,to,kind,woke,wakeBack,wakeDeferred?,startConfirmed?,wakeFailureSeen?}` 在出锁唤醒后写；每个目标一条。
- 取消、解除、移交、停员的改板已提交而通知失败时返回 `notice_delivery_failed`，带 `committed:true`、`action`（`team-cancel`/`team-unblock`/`lead-transfer`/`member-stop`）、`to`；取消/解除/移交另带 `missingNotice`（`cancel-receipt`/`cascade-cancel`/`unblock-notice`/`lead-transfer-notice`），按情形带 `taskId`、`status`、`queuedBehind`、`warnings`、`cascadeIncomplete`、`cascadeCommitted`。取消可重试补发；解除与移交通知重试仍分别被 `task_not_blocked`/`not_lead` 挡回，只披露已提交事实与恢复指引，不承诺自动补出。停员补发读箱失败时带 `deliveryUnknown:true`、不带 `delivered` 与 `missing`，因为无法确认既有通知是否已经送达；追加失败仍带逐收件人的 `delivered` 与 `missing`。失败路径写同名审计（带 `committed:true`、不带唤醒结果）、`notice-delivery-failed{teamId,action,missingNotice,taskId?,cascadeIncomplete?,cascadeCommitted?,to?,error}` 并刷快照；成功路径的出锁唤醒后审计恢复既有完整字段。取消补发路径的四处失败只写 `notice-delivery-failed`，不写 `cancel`、不刷快照。
- 级联取消逐张先写 cancelled 板面，再写该张 `dependency-deadlock` 审计与回执；回执失败不回滚、不中断其余收件人，以 `deadlocked[].receiptDelivered` 与 warnings 点名。某张写板失败时上游保留已提交事实，返回或追加 `cascadeIncomplete`（尚未提交的下游任务号）与 `cascadeCommitted`，并落 `task-edges-failed`；未完成下游需人工处理，没有自动重试入口。failed 上游仍有 pending 下游时原样重报才带 `cascadeIncomplete`；completed 上游的 pending 下游是正常待认领状态，不报。cancelled 上游再取消时仍按同一规则点名未完成下游。
- `member-stop` 先在团队锁内准备并一次提交 removed、开放任务撤销、未认领单回池与顶层内部 `stopNotices`（目标 key/sessionId、lead、时间/reason、taskId、预分配撤销回执号/停机帧号及原始通知），写板成功后首次通知直接追加、不读取收件箱；仅补发路径严格读取收件箱，按预分配消息号判重并跳过已在箱内的通知，读箱坏行按错误处理，绝不视为通知不存在。重试只复验同一停员事实与当前 lead，通知齐全返回 `noticeDelivery:"complete"`，本次补出返回 `"repaired"`；仅对本次真补出的停机帧尝试唤醒，不重写留档。补发读箱失败返回 `notice_delivery_failed{committed:true,deliveryUnknown:true}`，不带 `delivered` 与 `missing`；修好邮箱后再次执行 `member-stop` 补发，追加失败仍带逐收件人的 `delivered` 与 `missing`。预检后、团队锁内复验时若成员会话号已变，返回 `stop_precondition_changed`，不触碰新会话持有者；调用方应针对当前成员重新发起停员。同名重供给、重新认领同任务、再次停员按新事实发号。旧写者抹掉 `stopNotices` 后返回 `"unknown"` 与「已提交但无法确认」，不猜补、不返回不存在的 `shutdownMessageId`，也不承诺跨版本恰一次。
- 改板后通知缺失：取消按原历史补回执；解除与移交返回带 `committed:true` 的结构化错误，写明通知缺给了谁与恢复指引，不承诺重试自动补出。主控通知与移交自回执的失败分别按上述 warnings 与结构化错误披露。

### 21.6 新旧版本并存与回退

| 主题 | 旧进程写、新进程读 | 新进程写、旧进程读 | 两版并发写 | 升级前残留 | 回退后残留 |
|---|---|---|---|---|---|
| 暂停任务绑定 | 旧发方仍把来信绑到数组第一张，新收方对绑到暂停任务的照常送达 | 无绑定的来信在旧收方仍现行；绑到暂停任务的仍被丢弃 | 不涉及 | 已落 `discardedAt` 的来信不复活 | 无 |
| 解除顺序 | 旧进程的解除恢复原状态，不带顺序信息 | 排队成的已认领任务在旧进程下按普通已认领处理，没有顺序提示 | 两种解除结果都合法 | 存量的两张执行单不自动拆 | 排队任务失去顺序提示 |
| 邮箱锁 | 旧进程仍无锁追加，可被新进程的改写吞掉 | 同左 | 同左 | 无 | 无 |
| 旧连接与票据 | 旧进程不校验绑定，旧连接照常操作 | 旧票据在旧进程仍可覆盖绑定 | 同左 | 无 | 新版拒绝过的旧连接恢复可用 |
| 派单半提交 | 旧进程的失败派单可能留下孤儿信封而序号没有落盘；新版随后的派单会拿到同一个号，旧票正文与新票一起送达成员，需要按任务板现状甄别 | 新版先提交 pending 任务板，旧进程可读到任务；后续信封与 sent 状态不是旧版保证 | 旧进程失败派单留下的孤儿信封，同样会被新版的下一次派单撞号 | 旧版本升级前留下的孤儿信封不会被清理，对应任务号一经派单就一起送达 | 新版预留后中断的号不会被任何版本复用（预留已落盘、序号已加一）；已写出的孤儿信封因任务不存在，读箱时按陈旧丢弃；新版已提交的 pending 任务不因回退而回滚；旧版不识别新投递状态，不承诺补落或状态修复语义 |
| 审阅、审批与回投 | 旧进程仍可能越轴、误投、落箱已否决结果、重开终态或夺队长；新版识别既有结果与冲突，不盲认领 | 新错误只在工具结果中；旧进程不受新授权规则约束 | 不承诺跨版本恰一次 | 不自动修复，不宣称安全 | 新版拒绝过的旧路径恢复旧行为 |
| 请求观察面 | 旧进程的摘录与预览会落盘；新版读取面对所有持久回复摘录一律替换，审批前请求观察面固定遮蔽 | 旧版仍可生成原摘录 | 不保证两版展示一致 | 不批量改写既有摘录 | 旧版可再次显示原摘录 |
| peer 信封 | 旧渲染文本由新版接收方重建；只升级发送方不能保证收端外层安全 | 新文本对旧版只是正文 | 两版各按自己的解析与重建规则处理 | 不迁移队列 | 旧版不执行新版的重建与降级清理 |
| 票据、身份与改名 | 旧注册/钩子仍可能越权；新钩子拒绝后旧票仍可能被旧服务消费 | 新判据不能约束旧进程 | 被覆盖身份不自动还原 | 旧请求不自动接续 | 旧进程恢复旧授权口径 |
| 停员补件 | 旧进程先发通知再写停员板面，中断后可能没有恢复证据 | 旧进程会抹去未知的 `stopNotices`，随后新版只能返回 unknown | 旧写者抹键后丧失自动补发依据 | 升级前已停但无证据的成员不自动修复 | 回退后新版停员证据被旧写者丢弃，不承诺跨版本恰一次 |
| 提交顺序 | 旧接管/清扫仍可先通知 | 新次序不被旧进程执行 | 不补历史回执 | 半提交不自动迁移 | 旧次序重新生效 |
| 零写入采样 | 缓存可由其他进程刷新 | 旧 doctor/checkpoint 仍写 | 零写入只归因当前调用 | 不清理既有缓存 | 旧进程继续写缓存 |
| 版本文档 | 文档与版本号不改变旧进程行为 | 同左 | 不改变并发结果 | 历史公开文字按范围处理 | 同左 |

钩子与 MCP server 随新会话、新无头回合启动；已经运行的旧进程可能继续持旧规则。所有参与同一状态根的旧进程退出以后，才能依赖本版的新约束。格式兼容、旧数据可读、全部进程执行新授权规则是三个不同结论；旧钩子是否继续生效取决于其启动时加载的插件目录，不能统称「旧版钩子」。peer 外层重建发生在接收方，发送方升级本身不会改写已经发出的正文。

## 22. v0.10.11 增量：恢复目标、注入记账、收件找回与发布安全

本版不新增工具、命令、必填配置或环境变量；下列变化都在既有工具、钩子与发布脚本内收口。

### 22.1 使用者可见变化

| 面 | v0.10.11 口径 |
|---|---|
| blocked 恢复 | 重复申报只刷新原因与历史，恢复目标保留首次进入 blocked 前的状态；目标缺失或非法时回池并清属主、尝试号与指定受领。 |
| 注入章 | 队内邮箱注入章只盖摘要输入集合（摘要生成时已在邮箱里的消息）；摘要之后到达的消息不盖注入章。 |
| 派单与回报 | 实际追加回执时条件性带 `messageId`，供 `xc_read({scope:"mail", id, statusOnly:true})` 查询；duplicate、skipped、回池与无回执结果不补该键，其他工具的结果也不补 `messageId`。`xc_idle` 与 `xc_team cancel` 的 `payload.note` 可指向 `statusOnly` 查询，但 payload 不带消息号。 |
| 容量延期 | `xc_dispatch`/`xc_report` 本版补齐容量闸对象透传：忙碌目标为字符串 `recipient-turn-running`，容量闸为 `WakeDeferral` 对象，透传 `reason`、`watermark`、`freeBytes`、`detail`、`cooldownMs`、`retryAfterMs`、`cooldownActive`；`xc_relay` 已使用同一联合类型。 |
| 原子写 | 默认严格替换；rename 重试耗尽即失败并保留旧文件，只有显式 `derived:true` 的可重建文件保留直接写回退。 |
| 回执 | 邮箱降级统一说明「已落邮箱、本次未唤醒」；回执是投递时刻的状态，不承诺之后已被取走或补醒一定成功，终局按需用 `statusOnly` 查询。通知类回执在唤醒已发起但失败时如实说明；机器判断请用结构化字段，不要匹配 note 原文。 |
| 首次协作示例 | README 首次协作示例补上认领后的 `in_progress` 回报与完成回报的 `result`；派单的受领指定、回池与同票活任务三处口径写准。 |
| 跨会话收件 | 文件降级件可找回；工具读取与工具间隙在锁内消费，提交钩子按消息号落盘确认，输出写出成功才确认，写失败不确认并在下一次提交重新出示。 |
| 发布脚本 | 冒测使用深场景根与显式最小环境，不继承会话锚；发布包 tar 头属主与组固定为数字 0，并逐条自检。 |

### 22.2 跨会话收件的最终设计

- **inbox 恢复**：`xc_read({scope:"peer"})`、提交钩子与工具间隙在窥视或排空 queue 前，先恢复本会话的传输收件箱。恢复不先排空 inbox，而是逐条走与管道帧相同的入站策略和四道接入闸（限速、去重、环路、队列上限），再持锁按消息号清理已裁决行；崩溃落在入队与清理之间时，下次凭 queue 中的消息号去重。refuse、hold、drop 各落既有审计。MCP 服务进程内按**每个发送方 30 条/10 秒**接入；提交钩子每次运行都是新进程，实际是**每次运行每发送方至多 30 条**。超限件留待下一次恢复，不是一次恢复合计 30 件。发送侧文件降级追加与清理共用 inbox 文件锁；清理在删除或替换前再读一次 inbox，若内容已变则放弃本轮清理，下一轮再试。升级窗口内仍在无锁追加的旧版发送方，若追加恰好落在复读与替换之间，这一行仍会丢失（毫秒级窗口），所有进程都升到本版后不再出现。收件箱文件锁被占用超过 5 秒时，发送方的文件降级会显式失败（锁忙），不会报成已落收件箱。
- **文件降级回执**：`via:"file"` 时发送方收到 `receipt:"pending"`，表示已落对方传输收件箱、待对方下次收件接入，不报 `delivered`；线上六态状态帧不变。
- **工具读取与工具间隙**：两者都在同一把 peer 文件锁内完成「读取候选 → 渲染排布 → 只移除已展示条目」；未进入版面的消息原序留队，`remaining`/`leftover` 如实披露。`xc_read({scope:"peer"})` 的窗口读取同样只消费窗口内条目。
- **提交钩子确认**：待出示消息先写入 `<queue>.pending-<ts>-<rand>.jsonl` 持久记录，并附 `<pending>.owner.json` 记录属主进程号、进程起始时刻与提交标记；只有摘要输出写出成功后才按消息号确认删除。正式队列提交成功后尽力写入 `committed:true`；若该标记写入中断，恢复按「选中消息号是否已原子离开正式队列」推断提交结果。属主仍存活的在途 pending 仍计入已知消息号，但不被后一个重叠钩子重新出示。属主已死或超过 120 秒宽限期且尚未确认提交的 pending，若其消息号仍全部在正式队列，判定为提交前崩溃并删除这份无效暂存；工具面在消费队列证据前先做该判别，避免工具取件后证据消失。写失败或正式队列提交失败不确认，下一次提交重新出示；提交失败会尽力删除刚写的 pending 与属主记录。若进程在输出已写出而确认尚未完成时被杀，最坏重复展示一次。此处是 peer 队列的提交确认，不涉及队内邮箱的注入章；队内邮箱注入章只覆盖摘要输入集合（摘要生成时已在邮箱里的消息）。
- **排空崩溃恢复**：正式队列不再先换名。持锁读正式文件、渲染排布，把余项写入同目录临时文件后原子替换；替换前正式文件始终完整可读。锁内遇到旧版遗留的 `<sid>.jsonl.drain-<ts>-<rand>` 时，按消息号合并去重写回正式队列，再删交换文件。
- **升级窗口**：升级后首次收件会接入历史文件降级件，这是找回而非新投递；新旧进程并存时，旧版仍可能写出交换文件，由新版的兼容恢复接管。新版的 `<queue>.pending-*.jsonl` 不是旧版队列文件；原子写的 `<file>.<pid>.<uuid>.tmp` 也不会被旧版当成队列。

### 22.3 发布脚本隔离与归档属主

- import 探针与 MCP stdio 握手冒测共用系统临时目录下的独立场景根，工作目录再向下 14 层，确保即使临时目录位于活状态根祖先之上，也超出状态根向上发现上限；场景根路径若含 `.crosschat` 段则直接失败并提示更换 TEMP，避免目录建在活状态根之内。
- 两个子进程都不继承执行者环境：显式提供运行所需系统变量，并把 `HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`HOMEDRIVE`、`HOMEPATH`、`TEMP`、`TMP`、`XC_MESSAGING_DIR` 与 `ZCODE_PLUGIN_DATA` 指向场景根；不提供 `CLAUDE_SESSION_ID`、`ZCODE_PROJECT_DIR`、`CLAUDE_PROJECT_DIR`。
- tar 在 Windows 上直接调用 Git for Windows 的 GNU tar，绕过 cmd 对系统 bsdtar 的解析；归档参数固定 `--owner=0 --group=0 --numeric-owner`。打包后以不带 `--numeric-owner` 的 `tar -tvzf` 再读清单，任何条目未显示数字属主与组 0/0（或 0 0）即失败，以确认头部没有用户名与组名。

## 23. v0.10.12 增量：审阅、身份、提交与观察面边界

本版工具恰 10、命令恰 8、钩子恰 3，不新增必填配置、环境变量或运行时依赖；线上帧与 wire 不新增字段。以下为公开行为变化，完整逐项摘要见 CHANGELOG 唯一 v0.10.12 条目。

### 23.1 审阅、审批与请求观察面

- `xc_review` 的 `ids` 省略与显式空数组不再同义：省略时处理所选轴全部，显式 `ids:[]` 零操作、零审计。两执行门同时要求所选轴与「ids 省略或该轴路由非空」；单轴调用不修改另一轴文件或审计。省略 `axis` 的既有兼容口径不变，显式非法轴仍拒绝。
- 队内 held 审阅队列属于每个连接自己的隔离队列：list/accept/discard 只处理当前连接能看到的 held 件，lead 不能代审其他成员的隔离件；收件成员必须用自己的连接 `xc_review({axis:"team"})` 审阅后 accept 或 discard，否则消息会一直留在隔离区。list 在读取前后复验当前成员与 SID；同名新供给取代旧持有者后，旧连接不返回新持有者 held 正文。已捕获的队内身份错误先于 peer 列表、显式 ID 路由与任何 peer 修改返回；peer 轴不加队内闸，仍独立审阅。队内 list 的团队锁等待上限为 15 秒，超时只把 team 轴标记为不可用，不遮蔽已捕获的队内身份错误。
- 队内 held 的 list/accept/discard 响应只作观测：兼容 `team.messages` 与顶层 `messages` 中的所有持久 `replyToExcerpt` 一律替换为共享固定占位，旧 held `tool_request` 正文（含 args）替换为审批门控固定占位；普通 held 正文保持可审阅。accept/discard 移动的是原消息，不写回遮蔽值，获批后的门后正文读取行为不变。定向 accept/discard 按原始行重写 held 文件，只删除已成功处置且通过展示校验的目标 ID；无法解析、身份损坏或时间越界的行原样保留，观察坏行计数不因此减少。全部有效目标均已处置且文件无剩余内容时仍删除空文件。
- 新请求只接受 `approvals/<requestId>.json`，写入点独立复验规范目标与 requestId。旧自定义审批路径保留只读兼容，工具轨拒绝写入，不自动迁移、不静默改投；待批清单始终保留这类旧数据行，并以 `approvalPathCanonical:false`、`approvalPathStatus`（missing/malformed/ok/unreadable）与 `approvalDecision`（仅 ok 时）如实披露路径状态。
- 「已回答」谓词为 executed/error，或 refused 且 `decidedBy` 不是门（`gate`）且已有 `resultMessageId`；无来源 refused 按已回答保守处理。门的拒绝（审批缺失、被拒、过期）不算回答，批准后可以复活。台账不把门写的回执记成 `resultMessageId`。approve/deny 写前拒绝已回答请求，并复验 from/to 双方仍在册且未停员；缺席或停员返回 `request_party_not_member`，零审批文件、台账与回执写入。pending 与无结果门拒 refused 可重新审批或 deny；无有效批准时任何现任成员可 deny，已有有效批准仅现任 lead 可撤销。文件轨由用户直接改文件，不受工具轨角色门限制。
- 请求帧先于截断与一般秘密遮蔽识别：审批前线程组标题、停员留档预览与两处回复父件摘录统一使用固定占位。读取面对所有持久 `replyToExcerpt` 一律替换为中性占位 `[回复摘录已省略]`，不宣称历史数据已修复；获批全文仍只从门后正文读取。

### 23.2 回投、唤醒与 peer 信封

- `tool_result` 在团队锁内先核对在册与唯一请求人，非请求人返回 `tool_result_rejected/recipient_mismatch`；已拒绝（refused）台账的非请求人得 `request_not_approved`，仅带 requestId/expectedFrom，零落箱、改账与唤醒。随后重读台账、纯校验审批文件/窗口、结果专用认领、普通 duplicate、追加与条件迁移；相同终态不同消息号不算成功。
- 确定未提交才删除本调用刚追加行，更新抛错不删，提交未知不盲删。追加到删除之间可能被无锁读者短暂观察，不承诺「从未可见」；过期/拒绝态审批收尾与产物清理在团队锁内，通知留锁外。
- urgent 唤醒横幅为中性优先级提示；urgent 行动行明确「只提高优先级、不扩大权限」。队内唤醒只要有来源就写发送者与「不是本会话授权」，命中用户章时注明「发送会话用户原话，不是本会话授权」；非 urgent 保留归因但无横幅。无来源保持中性，steer 自身归因不变。重试只重放仍属目标、可投递、未撤、未作废、未读、租约已释放、仍现行且正文未变的消息，不二次消费章。
- peer 完整转发包装仅对逐字节规范的完整包装整段剥离并按当前元数据重建，旧 origin、页脚与回信指引不继承，块外说明保留；CRLF 等近似规范或裸标记降级时不猜补，但仍清除旧归因页脚与回信指引。文件降级 hold 晋升保留 urgent/refs，wire 白名单与磁盘队列结构不变。

### 23.3 票据、注册、改名与停员

- 欢迎票必须命中当前 provisioning、相同非空供给代次与非空目标 SID；当前成员行 SID 为空时允许首绑，非空时必须与票一致。普通票不得占 provisioning 行，且要求当前成员行非空 SID 与票一致。缺成员行（含首次建队）、欢迎票空代次、普通票空 SID、removed/failed 或读取失败均拒绝且不消费；授权结果为 `attempt-mismatch`（包括票据与成员行代次任一为空、状态不符或代次不同）时，显式 `xc_identify` 路径报 `member_provision_superseded` 并记 `member-add-superseded`，SessionStart 钩子路径只写 `wake-ticket-binding-skipped` 并带授权原因；普通票会话号不符走 `wake_target_rebound`，其余授权原因按 `wake_ticket_not_authorized` 的实际 reason 分流；显式 `xc_identify` 对 removed 成员在票据授权前返回 `member_removed`。SessionStart 在 registry→team 组合锁内严格复验后才写名字索引、成员行、会话绑定标记与 peer 基记录；采纳锚移到绑定获准后，失败只条件回滚本票，未恢复时如实标 `ticketRolledBack:false` 且不承诺兜底可用，不复活已撤销票。
- 输出前按成员归属过滤失配邮箱；消费章在组合锁内核 SID、成员状态、名字索引与消息收件人，removed/failed 不盖章，failed 成员也不进入未读收集、展示、阻断与消费。组合锁忙或复核读失败时逐箱重读仍可读的邮箱，只保留请求集合中未读、未作废的普通消息及历史；某箱重读失败时只回退该箱已成功取得的锁内快照，不恢复原始收集结果，也不使用从未在锁内核验的邮箱；控制信封仍默认拒绝展示与阻断。组合锁内复验同时要求 `readAt === undefined` 且 `discardedAt === undefined`，返回锁内新读取对象；历史由同次锁内读取构造并排除已作废父件。组合锁忙或复核读失败时不写消费章；仅带 `compactTarget` 的控制信封不展示、不阻断，普通未读摘要与 Stop 阻断照常。已写 `consumedAt` 不过滤展示与阻断集合，消费章只对 `consumedAt === undefined` 且只在 UserPromptSubmit 写，Stop 只写 `guardAt`。停员收尾例外只允许原停员会话读取明确指定的消息 id，缺成员、空 SID 或读失败默认拒绝。已停员会话的收尾消息只由 Stop 分批展示；`guardAt` 是 stdout 写成功回执、不是宿主展示确认，展示回执只写 `guardAt`、不写 `readAt`/`consumedAt`。stdout 交接后、回执落盘前中断可导致下次 Stop 重放，属至少一次恢复而非逐次恰一次。阻断 reason 的固定说明行独立成行，非阻断展示的行动提示也独立成行；会话已无活跃成员身份时两处都说明成员身份已停用、队内工具不可用且不要重试；会话仍有活跃成员身份时，阻断说明行只点名已停用成员不可再用队内工具、不要以它重试，非阻断行动提示说明活跃成员身份照常可用；均不把停员收尾消息指向 `xc_read`。已成功落回执的后续 Stop 与 PromptSubmit 不再重复注入已展示消息。
- 无票注册不得借 names 缺项覆盖既有成员；空 SID 合法首次绑定与同 SID 幂等保留。peer 注册失败回滚前比较当前持有者，已易主则拒绝覆盖并披露 `register-rollback-refused`。
- 未终态或未回答辞谢的转办（pending/approved 与未回答的 refused）在途，任一方向在途时双方不得直接改名；executed/error/denied/expired，或已按共享谓词判定为已回答的辞谢不挡改名；拦阻时台账与消息零改。改名或接管后，插件不对旧的在途转办请求做任何自动处理（不迁移台账、不改投、不代为执行、不另发通知）：台账与邮箱消息都按成员键保留，同名接管后的持有者仍按成员键读取或回投旧请求（已批准且未读的旧请求帧照常留在该成员邮箱里），既有审批按请求号继续生效；已执行结果的回投仍按台账里的成员键投递，同名换会话不失效。SessionStart 只有在本会话没有其他已绑花名时才提示原属花名已停用；已绑新名时输出已注册花名，同会话仍保持一个绑定。

### 23.4 steer/compact、停员提交与只读采样

- steer 主写入、hold/refuse 与直调守卫核心均在实际写入的团队锁内复验原 lead/user 依据；用户依据只复用已消费 stamp 命中结论。队长移交后前任请求返回 `steer_not_authorized`，零邮箱/隔离区写入、零唤醒。
- compact 预检在首次检查点查询前冻结 key+SID+供给代次（joinedAt/provisionedAt/provisionAttemptId）；请求、置位、压缩与补唤醒都绑定该快照与本次操作标记；不产生完成通知。`writeTeam` 提交压缩标记确定失败时直接返回原错误，不进入窗口补醒、不伪造恢复完成记录；提交未知时先按操作号核实。finally 清标只条件化核对目标 SID、标记时刻与操作号，不重跑全部授权/生命周期闸，以免 lead 已移交时留下本次死标；清标后补醒仍复验对象。正常路径在补醒前记录 `member-compact-resume-pending`、收尾记录 `member-compact-resume-finished`；无新消息不补醒，对象变化或无法核对不补醒，清标/补醒故障不掩盖已提交结果。同名换 SID 或同 SID 重供给返回 `compact_target_changed`；完成前换人保留新行标记、不向新持有者投递旧对象通知或补醒，回执带 `objectChanged` 与原 sessionId 结果。
- member-stop 先一次提交 removed、开放任务撤销、未认领单回池与顶层 `stopNotices`（含目标 sessionId），写板成功后首次通知直接追加、不读取收件箱；仅补发路径严格读箱、按预分配消息号判重。重试不覆盖留档，`noticeDelivery` 区分 complete/repaired/unknown；补发读箱失败返回 `notice_delivery_failed{committed:true,deliveryUnknown:true}`，不带 `delivered` 与 `missing`。旧写者抹掉证据后返回「已提交但无法确认」，不猜补、不承诺跨版本恰一次。预检后、团队锁内复验时成员会话号已变则返回 `stop_precondition_changed`，不触碰新会话持有者；调用方应针对当前成员重新发起停员。
- 在册且 removed 的原停员连接 init（含 takeover）返回 `member_removed`，队长/历史/邮箱零变化；不在册新会话显式接管与 ready 成员路径不变。
- 接管先在内存撤销开放任务并一次写板，成员换绑写板成功后才追加创建者回执；写板失败零通知、任务原状，追加失败不回滚已提交板面，本版不自动补发接管回执。stale 定时入口与终态回报边沿均先写任务板，再追加回执与审计，锁外执行 `runWakePlan`；写板失败零提前回执，追加失败保留已回池板面且不唤醒。
- `xc_doctor` 缺省体检与 `xc_team checkpoint` 的只读容量采样全程不写磁盘缓存；同进程窗口内复用上一次的内存样本，只刷新设备水位；跨进程或出窗后先读磁盘缓存，磁盘缓存缺失或过期时才完整采样，不创建或改写 `capacity/sample.json`。overview team/panel 的派生缓存策略不变，status 视图只读磁盘缓存、不写且不进进程内窗口。
- `xc_team checkpoint` 在任何慢采样之前按当前成员身份拒绝被接管淘汰的旧会话；工作树（不跑整仓 `git stash list`）、邮箱、容量、任务 journal 尾部读取与检查点目录清扫都在团队锁外；锁内只重读任务板、复验身份并立即写盘，写盘内容取锁内重读的任务板。
- `xc_team compact` 闸 6 在新鲜度之外独立核验检查点归属（时刻归属 + 身份归属；旧格式或解析不出为 `unknown`，目录无检查点为 `none`，保守按不满足处理）；返回与审计带只读字段 `checkpointOwnership`，`force:true` 不引用归属不符的检查点路径。

### 23.5 混合版本窗口

| 面 | 旧版行为 | 新版行为 | 混合窗口边界 |
|---|---|---|---|
| 审批与审阅 | 省略 ids 与空数组均可能处理全部；旧路径可写 | 空数组归零；单轴隔离；专属路径才可写 | 旧进程仍可能写旧路径，新版只读兼容且拒绝工具轨写入，不自动迁移 |
| 回投 | 非请求人可能成功落箱 | 锁内唯一请求人复验，先授权后认领 | 旧进程绕过新版门时，新版不声称能限制旧进程 |
| 票据/占用 | 旧票或 names 缺项可覆盖绑定 | 共享票据谓词，严格锁内复验 | 旧进程可写坏名字索引；新版按 fail-closed 拒绝，不自动修复历史 |
| 停员补件 | 旧进程先通知后写板，可能无恢复证据 | 先提交 `stopNotices`，再按消息号补件 | 旧写者抹键后只能返回 unknown，不承诺跨版本恰一次 |
| 压缩标记 | 旧版不识别 `compactOperationId`，写板会抹掉它 | finally 发现 `compactInProgressAt`/`compactOperationId` 不一致时不清标，并直接按对象已变处理 | `compactOperationId` 是继 `compactInProgressAt` 之后本版第二个 `team.json` 成员行内部字段；旧写者抹键后标记残留到陈旧窗，`objectChanged:true`，不写完成通知、不补醒，警告仍为「已换人」 |
| 提交顺序 | 旧接管/清扫仍可先通知；旧版可在派单信封落地前认领 | 新写序先提交 `dispatchDelivery:"pending"`，再落信封、补写 `sent`；新版认领闸拒绝待落或待确认任务 | 旧进程不执行新认领闸；旧版写板不保留 `writeKeys`/`dispatchDelivery` 字段，可能丢失待落义务；新版不承诺约束旧进程 |
| 写入声明 | 旧版不识别 `writeKeys` | 以规范化资源键提示交叠，真实任务对与省略数分别披露 | 旧版写板会丢 `writeKeys`，回退或混用后声明退化为未声明，不自动迁移 |
| 门回执 | 旧门拒回执没有 `gateReceiptMessageIds`；更早台账还缺请求绑定 | 批准/拒绝先核对实际落箱的 pending 回执并迁移；批准入口缺绑定报 `request_binding_missing`，回读 `toolGate.reason` 为 `request binding missing`；绑定通过后才扫描旧门回执 | 缺绑定旧账需请求方重新发起；已有绑定旧账可能报 `request_result_conflict`，过期不清请求方邮箱历史，仍须使用新请求号，或人工对账 |
| 队长移交 | 旧进程仍可能夺队长 | 新判据不能约束旧进程 | 不自动修复已发生的移交 |
| 零写入采样 | 缓存可由其他进程刷新 | 旧 doctor/checkpoint 仍写 | 零写入只归因当前调用 |
| 回退 | 新版先写板再追加回执 | 旧版不识别新内部证据 | 回退后不承诺接管/停员补件语义，已提交板面不自动回滚 |

## 24. v0.10.13 增量：写入声明、工作树事实与体检视图

### 24.1 体检的 hooks 一节

`xc_doctor` 缺省输出新增只读 `hooks` 块：`serverVersion` 为服务进程的共享插件版本；`sessionsByPluginVersion` 为活会话登记的版本分布；`staleSessions` 为严格早于服务版本的登记数；`staleSessionsUnknown` 为缺版本、版本损坏或不可比较的登记数。版本按构建标识逐段严格校验，数值段超出安全整数即不可比较并归 unknown。`liveness:"dead"` 不计入活登记，其他活登记（含旧记录未写活性字段）计入；登记目录读不到时这些版本计数为 `null`，不是零。

`recentHookActivity` 只统计日志尾窗内最近 60 分钟的 `hook-session-start` 与 `hook-stop-probe`，字段为 `{count,windowMinutes,skippedEvents?,olderEventsOmitted?,note?}`。尾窗读不到日志时 `count:null` 并附 `note`；窗口内坏行跳过并计入 `skippedEvents`，旧事件因尾窗上限省略时以 `olderEventsOmitted` 披露。不可读登记文件跳过并以 `skippedUnreadable` 披露；所有字段只出计数，不带会话号或路径。

自本版起 SessionStart 登记开始写入 `pluginVersion`，更早记录缺该字段，按 unknown 统计。MCP handshake 与发版校验共用 `plugin/src/core/version.ts` 的 `PLUGIN_VERSION`，`server.ts` 只引用该常量，不再另写版本真源。

### 24.2 队内入站策略 fail-closed（v0.10.13）

- 未设判定：环境值缺省、空串、纯空白、`unset`（忽略大小写与首尾空白）或插件清单声明的完整占位符 `${user_config.inbound_mode}`（逐字一致，允许首尾空白）视为未设置；仅在未设置时走默认 `accept`。其它 `${user_config.*}` 模板、空字段（`${user_config.}`）与缺括号的畸形写法一律按非法环境值隔离，原因 `not-an-enum-value`。合法值仍为大小写敏感的 `accept` / `hold` / `refuse`。
- 合法 `policy.json` 优先于环境值；策略文件不存在时才按环境值裁决。非法环境值一律 `hold` 并审计 `policy-invalid{source:"env",reason:"not-an-enum-value",raw}`；若合法策略文件覆盖它，仍写同事件并带 `shadowedBy:"policy"`。损坏、非模式记录或不可读的策略文件一律 `hold` 并审计 `policy-invalid{source:"policy",reason:"not-a-mode-record"|"unreadable"}`，不回落合法环境值；策略文件损坏或不可读时，非法环境值同样写该环境值事件并带 `shadowedBy:"policy"`。审计只在裁决入口写一次：守卫层（`guards.ts`）与内核前置裁决（`tools-relay.ts`）各在其裁决入口写；守卫放行后内核的二次读取若仍为 `accept` 则不写，若得到非 `accept`（如策略文件在两次读取之间损坏或改判导致隔离）则照常写该次隔离对应的审计；快照读取不写。裁决结论只经进程内私有标记传递，不认入参里的普通字段。因此一次裁决里的非法环境值审计恰好一条（带 `shadowedBy:"policy"` 时也是同一条），快照刷新不追加。
- 因配置异常被隔离的回执（非法环境值、策略文件损坏或不可读）一律带 `policyReason` 与修复指引；按配置正常 hold 的回执不带这两项，回执文本写明来源与处置办法。有诊断展示值时带 `policyRaw`，不可读时不带。`policyRaw` 的展示规则（环境值非法与策略文件损坏/非模式记录两个来源统一）：原值去首尾空白后不超过 16 个 Unicode 码点且只含字母、数字、连字符、下划线、点，就原样展示；否则写成 `<redacted: N chars>`，`N` 为去首尾空白后的码点数。审计事件、回执字段与提示文案只用这一产出，不落原文。快照与运行时读取同一策略解析器（`inboundSource` 标明来源），避免展示面与裁决面分叉。
- **升级提示**：若升级后发现队内自由消息被隔离，按原因处置：环境值非法就把配置值改成 `accept` / `hold` / `refuse` 之一；策略文件损坏或不可读就修好或删除该文件（损坏文件改成 `{"mode":"accept"}`、`{"mode":"hold"}` 或 `{"mode":"refuse"}`）。已隔离消息可在 `xc_review` 查看并处置。协议帧不受自由消息入站模式影响。

### 24.3 体检的只读密钥形状扫描

`xc_doctor({action:"secret-scan"})` 按需只读遍历插件状态根与 peer 根（peer 根仍按 `XC_MESSAGING_DIR` > `ZCODE_PLUGIN_DATA/peers` > 默认插件数据目录解析），不扫描用户工作区，不跟随符号链接或目录联接，不写盘、不写审计、不发消息、不唤醒。两个根都必须已存在且为绝对路径；相对路径不按当前目录解析，状态根不满足时 `ok:false`。遍历跳过名为 `node_modules`、`.git`、`dist` 的目录；若配置根本身存在且为目录、并使用这些排除名，则每个被排除的配置根各报一条跳过项（`file:"."`、`reason:"excluded-directory"`）并令 `ok:false`，该根状态为 `not-scanned`；嵌套或相同的配置根也各自披露。总文件数上限 5000、总读取字节上限 64 MiB，单文件上限 2 MiB；文件数或总字节上限只有在确有文件未扫描时才停止，由 `stoppedAt:{root,file,limit}` 指向第一个未扫描文件且 `ok:false`；恰好扫满上限且无剩余文件时不停止，仍为 `ok:true` 且 `stoppedAt` 为空，单文件上限口径不变。文本文件逐行做高置信度凭据形状匹配：PEM 私钥头、`sk-`、`ghp_`、`github_pat_`、`AKIA`、`xox[baprs]-`、三段式 JWT、`api_key`/`secret`/`token`/`password` 赋值与 `Authorization: Bearer`。同一处重叠规则合并为一条，保留更具体的包围命中（如 Bearer 中的 JWT 只计 `bearer-token`）。命中是形状线索，不等于凭据仍然有效。

每条规则统一提取值（前缀类取前缀之后的部分，赋值与 Bearer 类取捕获组）后豁免：仅由 `test`/`dummy`/`example`/`redacted`/`placeholder`/`sample`/`fake`/`changeme`/`xxx`/`your`/`api`/`key`/`here` 与连字符、下划线、数字组成，全是星号，`${…}` 模板，字面量 `undefined`/`null`，或 40/64 位十六进制；Bearer 值不足 8 字符也不报。十六进制以外的低熵重复串仍按可疑形状报告。

返回 `{ok,roots,scannedFiles,skippedFiles,hitCount,byRule,hits,skipped,stoppedAt?}`；`roots` 分别给出 `state`/`peer` 的 `scanned`/`missing`/`relative-root`/`unreadable`/`stopped`/`not-scanned` 状态。`hits` 每项为 `{root,file,line,column,ruleId,maskedPreview?}`，`root` 仅为 `state` 或 `peer`，`file` 相对于该根，`column` 为一基 UTF-16 列号。每行仅第一条命中给 `maskedPreview`：只保留命中前最多 24 字符，对这段前缀重新执行全部规则并打码，命中处写成 `[redacted: N chars]`，其后内容一律省略；其余命中仍各自成条并带不同列号，但不给预览。`hits`、`skipped` 与 `stoppedAt` 中的相对文件名统一使用独立保守遮蔽，覆盖下划线连接凭据形状与赋值形状并尽量保留扩展名；已检出凭据值在路径与预览中同值遮蔽，普通文件名不误伤。正文仍按 `sanitizeSecretScanText` 的 `maskTextSecrets` 遮蔽；命中行号与列号仍指向原文件位置。

单文件超过 2 MiB、二进制、不可读文件或目录、符号链接、缺失根、相对根与排除目录计入 `skippedFiles` 并在 `skipped` 中披露 `{root,file,reason}`。状态根缺失、相对或不可读，或任一扫描读取失败时 `ok:false`；文件数或总字节上限只有在确有文件未扫描时才使 `ok:false`，并由 `stoppedAt` 指向第一个未扫描的文件；恰好用完上限且没有剩余文件时仍为 `ok:true` 且 `stoppedAt` 为空。peer 根缺失计入披露但不使 `ok:false`，它表示没有 peer 数据而非读取失败。不能把读不到解释成干净。缺省体检、`prune-preview` 与 `repair-team` 的行为不变；其中 `repair-team` 是显式写入动作。

### 24.4 审批可信边界与拉取观察面

- 审批台账除请求号外绑定 `requestMessageId` 与规范化 `requestFingerprint`。批准入口固定错误码：缺绑定为 `request_binding_missing`，信封缺失、收发方/请求号不符、正文无法解析或指纹不符为 `request_binding_mismatch`，不安全工具标识为 `unsafe_tool_identifier`，非法 `approvalFile` 或审批路径为状态根自身/状态根内目录为 `invalid_approval_path`。标准审批文件只有 `ENOENT` 视为缺失，其他读取失败为 `unreadable`/`approval file unreadable`，裁决返回 `approval_file_unreadable` 且审批文件、台账、邮箱零写入；清单对此标 `approvable:false`、`bindingReason:"approval_file_unreadable"`、`approvalPathStatus:"unreadable"`。审批清单逐条隔离坏条目并标 `approvable:false`，健康请求仍可见可批准；路径形状、文件存在性与绑定核对全部纳入单条裁决，字符串型相对路径、空串、越界路径、状态根自身、状态根内目录及非字符串等非法 `approvalFile` 统一按不可批准处理，标 `bindingReason:"invalid_approval_path"`、`approvalPathStatus:"malformed"`，不进入文件读取；合法旧自定义绝对文件路径仍只读可用，批准时报固定诊断；台账读取校验 `approvalFile` 形状并保留 `approvalFileInvalid` 标记。台账文件枚举后消失按缺失；其他读取失败按 `unreadableLedgerReasons.readFailed` 计数，不可解析或形状损坏按 `unreadableLedgerReasons.malformed` 计数，合计披露为 `unreadableLedgers`。台账目录不可读返回 `approval_queue_unavailable`，不返回空清单。观察路径零审计，变更路径审计不变，清单文案区分 I/O 读取失败与损坏台账。读取/回读路径（含历史分页在团队锁内缺件）的 `toolGate.reason` 统一使用带空格的 `request binding missing` / `request binding mismatch`，批准入口仍保留下划线错误码，三处诊断不可混写。拒绝入口只检查工具标识与撤销权限，不要求请求绑定，允许拒绝缺绑定旧账。新建台账前检查请求方邮箱的同号历史 `tool_result`，仍有历史时拒绝复用请求号。审批门裁决与执行方回投使用独立来源字段区分，门首拒与执行方辞谢不混为同一来源。历史分页在团队锁内重取实际请求信封；门放行、未送达终态恢复后即将首次追加结果信封的分支（含同文孤儿结果补账）均先在团队锁内复验原请求号、信封号与正文指纹，撤回或缺件明确拒绝，不写结果号、不补 `compensated:true`；只有已确认结果号的历史幂等查询保留豁免。
- 工具标识独立校验控制字符、换行、路径与凭据形状，凭据检测保留整串、命名空间分段与固定前缀规则，并扫描每个下划线边界后的完整后缀（含重叠下划线边界），不把下划线当作赋值形状的词边界；新请求校验、历史显示、审批清单、可信标题与审计共用同一规则；不安全标识在清单中标为不可批准，在 approve/deny 前固定拒绝 `unsafe_tool_identifier` 且零写入。审批清单以 `approvable`/`bindingReason` 披露可批性。可信标题、`tool-request` 与审批审计对工具标识和 reason 使用安全显示值，原请求正文与台账内容保留；历史放行头无独立批准者证据时省略 `approvedBy=`。审批前的组标题、留档预览、回复摘录与所有新持久 `replyToExcerpt` 仅保留中性占位与关联 ID，不复制父件原文。
- 转办协议帧不参与自由消息入站策略裁决；即使自由消息入站配置非法，回投也不因此改写策略审计或隔离。入站策略 fail-closed 只适用于自由消息。
- `xc_overview` 全部视图（含 team/panel/status/timeline）、handoff、审批清单绑定核对与 `xc_read({scope:"mail",statusOnly:true})` 的邮箱读取均为静默观察，不写 `malformed-lines`/`frame-rejected` 审计；`statusOnly` 全调用链使用观察读板与静默 held 读取，不写 `malformed-line` 审计、`.corrupt` 或恢复/损坏审计；overview 的 team/panel 视图与 handoff 邮箱扫描只累计普通邮箱 `mailboxMalformedLines`/`mailboxRejectedFrames` 坏行/拒帧计数；`xc_read({scope:"mail",statusOnly:true})` 另覆盖 held 坏行并计入既有诊断字段，主 `ts` 与五个可选状态章均须有限且在日期范围内，status、panel 与审批清单不披露这两项邮箱计数；审批清单的坏台账读取同样静默，不写 `tool-ledger-unreadable` 审计，实际无法读取的台账数以 `unreadableLedgers` 披露，变更路径仍保留台账读取审计。上述视图与 handoff 的团队板读取为观察模式：不写 `.corrupt`、不写 `team-state-recovered`/`team-state-corrupt` 或 `status` 审计；恢复结论随本次读取返回，缺主板不继承旧提示。变更路径保留修复、审计与进程台账，team/panel 派生缓存按既有披露保留。handoff 的只读工作树与容量采样不落盘，不创建或改写缓存；其分支、提交与未提交统计不能当作工作区干净或安全保证。
- 转办回执的提交顺序分三条路径：门首拒先写 `gateReceiptPendingMessageId`，回执成功后才迁入 `gateReceiptMessageIds`，读取路径可按 pending 号补落；`xc_review approve/deny` 在回执恢复阶段只读核对实际落箱的 pending 号，最终关窗判断也在迁移之前完成，已落箱回执迁移与台账终态更新合并为一次提交；写文件前关窗无本次写入；文件已写、台账提交前关窗带 `approvalFileWritten:true`/`ledgerPendingRecovery:true` 且台账未变；台账提交后、通知前关窗带 `decisionCommitted:true`/`notificationPending:true`，保留已提交裁决且不补发成功批准回执。门过期与清扫过期都先写正式 `gateReceiptMessageIds` 再落箱，不使用 pending 号。后两条路径在记号与落箱之间崩溃时，读取路径不会自动补落，观察面也未单列展示这种未落箱状态；清扫过期失败另有 `mailbox-notice-append-failed` 审计。因此台账或正式回执号集合本身都不能证明所有回执已送达。

### 24.5 压缩、身份与通知的恢复边界

- compact 重试始终绑定预检冻结的 SID 与供给代次；同 SID 重供给也使旧目标快照失配。首次检查点查询后、置位锁内发现重供给时返回 `compact_target_changed` 并终止，不把该阶段视为 `objectChanged`；置位或压缩完成后发生对象变化时，回执披露原对象结果与 `objectChanged:true`，保留新持有者标记，不向新对象引用旧检查点路径或补醒。
- 隔离件 accept/discard 后重试按消息 ID 与内容幂等，已移动的同一隔离件不重复投递主箱；每次 accept 仍会写一条 `inbound-review` 审计。
- 显式接管在名字索引写入窗口内中断后可恢复：重试核对当前成员绑定与名字索引，已被同名新持有者占用的索引不被旧接管覆盖；确定性拒绝不消费唤醒票。普通唤醒注册写成员板失败时恢复写入前的完整名字记录，同 SID 旧绑定不丢失，仅无旧绑定才删除；票据消费后的提交故障如实披露 `ticketConsumed:true`，并按实际阶段说明回滚是否成功，不复活已撤销票。
- 唤醒的确定性拒绝（目标已换人、票据不匹配等）不消费票据；消费后的故障保留已消费事实与阶段错误，后续不得假定票据仍可兜底。
- `wake-skipped` 在目标快照失配时使用原因 `compact-target-changed`，不尝试压缩后的补醒。限流证据只保留观察面与审计，不额外发邮箱消息或主动唤醒；认证/额度同样不主动通知。
- `xc_report` 的 urgent 回单只尝试唤醒任务创建者；非创建者 lead 通过 `xc_overview` 任务观察面拉取，不额外写邮箱或唤醒。`xc_overview` 的观察面只读任务板，不因主板损坏触发修复、不写审计；若没有有效备份则如实不可用。

### 24.6 钩子展示与混用提示

- SessionStart、UserPromptSubmit 与 Stop 在入口缺少会话号时静默返回，不解析状态根、不写探针或审计。宿主漏注入会话号时，需从宿主输入配置侧排查，不能把没有钩子日志解释成没有执行。
- failed 成员不进入队内未读收集、展示、阻断和消费；其历史邮箱不被 Stop 当作当前成员未读。
- 停员收尾的 `guardAt` 是 stdout 写成功回执，不是宿主展示确认。stdout 交接后、回执落盘前中断时，下次 Stop 可重放，属于至少一次恢复；阻断路径仍在 stdout 前记录回执，失败展示的残余见 LIMITATIONS 第 15 条。
- 混用或回退时须注意：旧版可在信封落地前认领；旧版写任务板会丢 `writeKeys`/`dispatchDelivery` 字段；无 SID 钩子的静默行为只适用于新版；未送达终态重试仍受批准窗、请求窗与台账成员键限制。缺请求绑定的旧台账在批准入口、清单与绑定校验中报 `request_binding_missing`，读取/回读的 `toolGate.reason` 为 `request binding missing`，需请求方重新发起；已有绑定的旧台账通过绑定校验后才进入旧门拒回执冲突扫描，可能返回 `request_result_conflict`。含不安全工具标识的旧台账与审批文件按 fail-closed 拒绝，需重发；旧版写板丢字段等既有提示保留。升级后建议重启所有插件进程并人工核对在途请求、待落任务与隔离件。

### 24.8 唤醒复验、组合锁与 held 静默读取

- 普通消息重试在最终签票锁内重跑成员状态门，removed/failed/provisioning 等非 ready 状态拒绝，并检查新鲜的 `compactInProgressAt` 压缩标记；任一不满足都不签票、不 spawn。首次签票也在锁内复验实际信封、正文、`readAt`、`discardedAt` 与现行资格，允许沿用本轮已有租约；对 `reason:"message"` 的唤醒，ticket 可以是消息正文或当前消息的渲染摘要（watchdog 告警摘要）。watchdog 摘要票额外绑定原消息完整正文摘要（`messageBodyHash`），锁内只走完整正文摘要与预期渲染摘要双校验，正文相等不短路，首行相同而详情变化也拒绝；重试要求旧租约已释放。首次最终读板后按当前时刻重验新鲜 `compactInProgressAt`，命中时记 `member-compacting` 且不签票、不 spawn。首次与重试签票点都独立读取当前 SID 会话记录，不以未消费票缺失证明空闲；steer 签票保存 SID、成员供给身份、PID、会话状态与运行记录标识，两把锁释放后重新读取并逐项核实，目标变化或无法确认即释放租约、消费新票、保留邮箱且不终止旧 PID、不 spawn。存在新鲜活体在途票时，首次 steer 必须取得可抢占目标；未登记 PID 的启动窗口保留邮箱、不 spawn。steer 重试的早期与最终复检共用同一在途资格判据，只确认活体票据的抢占资格，不提前终止旧回合；所有跳过闸、正文复验与最终签票复验通过后，才在组合锁外执行抢占并启动新回合，不持 registry/team 锁等待优雅终止。抢占失败或无法确认时恢复前序租约、作废新票、保留邮箱且不并发启动；回退路径以最终复读的 steer 分类为准，避免误杀已结束回合。只有终止动作之前已决定跳过的场景才保证旧回合不动；旧 PID 已终止后，即使因停员、换人、正文变化或 prompt 失败而不启动替代回合，也不得声称旧回合保持不动。签票复验读邮箱失败时，回执保留已落箱 `messageId`、`delivered:"mailbox"`，`note` 以 `message-not-deliverable: message-reverification-failed` 为前缀并说明未继续签票，不表示投递失败；邮箱追加阶段错误仍按原路径抛出。默认交互式 lead 的预判读箱失败同样按邮箱降级，公开载荷保留 `messageId` 与 `receiptIds`；正常 wake 回执仍维持单消息契约，不新增 `receiptIds`。普通重试在提前复检与最终签票前都检查抢占标记，命中时保留 `inflight-nonce` 原因。普通重试闸序不变。
- `withRegistryThenTeamLocks` 入口计算一次绝对截止时刻，registry/team 进程锁与两个文件锁逐层共享剩余等待预算；团队文件锁获取成功后、执行回调前复核入口绝对截止时刻，过期则释放该锁并抛 `LockBusyError`，不迟到执行；`waitMs:0` 保持单次立即尝试语义。首次签票区分 registry 与 team 锁超时文案；两者均锁竞争直接邮箱降级，不进入额外 claim 或签票路径。首次与重试签票统一先确认 claim 成功再签票；租约提交返回实际命中集合，零命中或部分命中时不签票；部分命中或启动前取消恢复前序 `deliveryClaimedAt` 与 owner，只撤销本次新盖租约。claim 失败不产生新票、不终止、不 spawn，签票失败恢复前序租约。单锁语义不变。
- held 静默读取按共享消息形状校验身份与时间字段；主 `ts` 与五个可选状态章 `deliveryClaimedAt`/`deliveredAt`/`consumedAt`/`readAt`/`discardedAt` 均须有限且 `|v| <= 8.64e15`，主 `ts` 缺失/非法或任一可选章越界计入坏行，主邮箱 `statusOnly` 同样过滤并计数，`statusOnly` 不因日期解析失败抛错。旧格式 held 的五个可选时间章显式 `null` 按未设置处理，状态渲染不出现 1970 时间戳或误报 milestones；accept 保留 `steer` 等元数据。坏行审计错误文本按 `invalid JSON` 与 `invalid item shape` 分类，均不复制原始对象、正文或持久回复摘录，只保留行号与文件；主邮箱 `malformed-lines.firstError` 同样不复制正文。变更路径的 `malformed-line` 审计语义不变。

### 24.9 唤醒抢占、租约与摘要复验（v0.10.13）

- 抢占标记是独立于普通票据的互斥侧文件，普通扫描不把它当票据。扫描阻断与动作授权分离：有效同目标标记即使遇到 nonce 缺失、损坏、已消费或归属矛盾，仍保守阻断竞争者并保留证据，但该结果不授权持有者终止进程。终止前与启动提交前必须同时核验本操作 marker 与票据的 team、目标、SID、原签发期限及 prepared 阶段；启动提交再次核验后写 committed。普通消费与生命周期头行不能独立解除抢占，无关目标放行，无法归属的坏标记保留证据且不扩大阻断。标记按非空目标字段与有限 `expiresAt` 校验，过期按墙钟有界回收，不依赖普通票据 TTL。普通首次签票、重试前复检与重试最终签票统一检查扫描阻断，普通唤醒保留 `inflight-nonce` 原因；抢占标记写失败作废新票、恢复前序租约并清理标记后按邮箱降级返回，保留 `messageId`/`receiptIds` 与固定子原因 `steer-target-unconfirmed: preemption-marker-write-failed`。
- 首次与重试都在优雅终止完成后、启动替代回合前重新核对 ready、SID、`joinedAt`、`provisionedAt`、`provisionAttemptId` 与供给身份。停员、换人或供给代次变化时不启动，清理新租约与新票；回执保留旧回合已经发生的终止事实。并发抢占完成或明确失败前，后续 steer 与普通唤醒都不重复终止或启动；标记在新回合启动成功或明确失败后清除。
- 租约提交返回实际命中消息集合；请求消息号非空但零命中或部分命中时不签票。部分命中回滚恢复原 `deliveryClaimedAt`，只删除本轮新盖租约，不撤销其它投递路径此前已有的有效租约。默认交互式 lead 的预判读箱失败按落箱后降级返回 `delivered:"mailbox"`，公开载荷保留 `messageId`、`receiptIds` 与 `message-reverification-failed` 原因，不继续签票，不把已落箱消息报告为投递失败；正常 wake 回执仍只承诺单消息 `messageId`。
- 携带 `messageBodyHash` 的摘要票只走完整正文摘要与渲染摘要双校验，正文相等不再短路；不带该摘要的普通票保留正文相等判断。消息身份、收件人、正文、已读与作废状态仍须同时通过复验。

### 24.10 候用户项（attention）

- 数据来源：收集器固定读当前唯一的 `default` 团队，汇总带 `blockedReason` 的 blocked 任务、72 小时内带 `error` 的 failed 任务、`toolrequests/` 中未过期的 pending 转办请求，以及 72 小时内的无头末段答复。pending 请求的标准 `approvals/<requestId>.json` 只有 `approvalFilePresence` 判定为可读文件才算已审批；缺失、目录或不可读均按待批。纯收集器零写入，`count` 为四组条数之和；无头答复每成员仅留最新一条并按 `ts` 倒序。
- 无头回合判据：Stop 入参不能稳定区分回合角色，因此在 `attemptWake` 首次与 session-not-found 重试的 spawn 成功返回、确认有效 pid 之后，才写在途标记 `.crosschat/attention/inflight/<sessionId>.json`（`spawnedAt`、`scene`、成员键 `by`、`teamId`）；spawn 抛错或未启动时不写标记，标记写失败只审计且不改变唤醒结果。Stop 优先取 `session_id`、缺失时取 `sessionId`，按会话号精确找标记；`timestamp` 为数值、ISO 字符串或纯数字字符串，非法值才回落 `Date.now()`。时间不早于 `spawnedAt` 且不晚于 `spawnedAt + 2h` 时命中。每次捕获全目录清扫 `inflight/` 中超过 2 小时的标记；首个 Stop 命中后先摘当前标记再写答复，故同回合第二次 Stop 不重复落盘。UserPromptSubmit 复用 `headlessTurnMembers` 的引擎事件判据识别无头回合；判为用户发话时先摘该会话残留标记，之后的 Stop 不再按无头留言捕获。若上一次无头回合异常终止、引擎事件未落 `session-idle`，UserPromptSubmit 可能把用户发话误判为无头回合：此时不清残留标记、也不注入指针，直到引擎事件更新；这是既有无头判定的边界。
- 文件与字段：答复追加到 `.crosschat/attention/default.jsonl`，每行 `{id, ts, kind:"headless-reply", by, turnId, scene, text}`。取 `last_assistant_message` 后复用 `maskTextSecrets` 遮蔽、清洗控制字符、按 UTF-8 安全码点截断到 2048 字符（上限包含 `…[truncated]`），空白文本不落盘。活动文件超过 500 行时轮转为 `default.<epochms>.rot`，后续追加自然创建新活动文件；收集器读活动文件与全部 `.rot`。捕获时删除最新一条也超过 72h TTL 的 `.rot`，轮转文件最多保留最新 3 个，超出删最旧；rename 失败则跳过本次压实，只记审计。
- 任何捕获写盘异常只记 `attention-capture-failed` 审计，不向 Stop stdout 输出、不改退出码、不抛出；既有 Stop 输出与阻断行为不变。
- 拉取与指针：`xc_overview({view:"status"})` 显示「候用户项 N（阻塞 a / 失败 b / 待批 c / 无头留言 d）」，零项只显示「候用户项 0」，并在 payload `pendingUser` 保留答复全文。`xc_read({scope:"handoff"})` 在既有 4000 字符预算内增加同名节；`count===0` 时整节省略但 payload 仍带零值；非零时每条留言按码点最多显示 500 字符（含截断标记），披露原码点数与「全文见 status 负载的 pendingUser」，`turnId` 清洗控制字符并截到 64 字符。用户发话且候用户项非零时，UserPromptSubmit 注入固定一行指针（不含留言原文）；无项、无头回合或预算紧张时优先省略该行，横幅长度计入预算。
- 唤醒 prompt 明确「本回合是无头回合，不能弹交互卡；需要用户决定或查看时，在回合末尾用一句话写明。」本功能不做推送、唤醒、写邮箱或显式登记；介入延迟下限仍是用户下次发话或拉取。

## 25. v0.10.13 恢复与观察边界

- 过期清扫只清台账与审批文件，不清请求方邮箱历史；同号历史结果仍触发 `request_result_conflict`，过期后仍须使用新请求号。终态保留期以有限数值 `decidedAt` 为优先锚点，否则使用 `expiresAt`；锚点与保留期之和须有限且已到期才删除，损坏的终态时间字段按不可读台账处理，台账与审批文件同时保留，无法证明保留期已达的条目不删除。Windows 下台账与审批目录共用大小写不敏感的扩展名识别，`.JSON` 与 `.json` 都可枚举；审批删除使用实际文件名，并按台账内容与规范化路径身份核对归属。非终态台账的显式 `approvalFile` 与隐含标准审批路径、终态台账的标准审批文件均受统一身份保护与保留期约束，其他平台保持精确路径比较。台账目录不可读，或存在任何 unreadable/损坏台账时，本轮跳过全部审批文件删除而不中断回投与通知；扫描完整时才清理无台账孤儿与确定超期的终态审批文件。已记结果号的 `tool_result` 重复零消息、零 `tool-executed` 审计；孤儿同文补偿可能补写带 `compensated:true` 的审计。审批清单的 `approvable:false` 请求不给出可执行批准指引，`bindingReason` 区分缺绑定、绑定不符、不安全工具标识、非法审批路径与审批文件不可读。
- 首次压缩签票与读箱均以完整对象身份为准；首次签票的目标复验、票据签发与租约盖章共用 registry→team 临界区，普通消息重试最终签票也在该临界区重跑成员状态与新鲜压缩标记门；检查点请求文案明确完成状态拉取式，不等待额外完成通知。补醒只使用可信基线与当前对象的合格新到消息。
- 观察面读邮箱不写 `malformed-lines`/`frame-rejected` 审计，坏行与拒帧计数只在本次结果内披露；观察模式只关闭本次读取的修复与审计副作用，不改变显式变更、修复动作或进程台账的既有写入；team/panel 的派生缓存仍按第 5 节披露。
