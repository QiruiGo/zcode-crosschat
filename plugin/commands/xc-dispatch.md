---
description: 向另一个协作会话派发一个可检验任务（标题+内容+验收标准）。
argument-hint: "<目标名> <任务描述>"
skills: crosschat
---

按 `crosschat` 技能的派发纪律处理本请求：

$ARGUMENTS

向参数指定的目标会话派发任务：先把参数整理成**可检验任务**——`title`（一句话标题）、`prompt`（要做什么、写到哪个文件、以什么形式）、`acceptance`（验收标准，必须可由文件/数值核对）；参数没给全时先向用户确认，不要替用户编造验收标准。用户表达出紧迫度/优先级时填 `priority`（high/normal/low，缺省 normal——只影响取单与展示顺序，不抢占）。然后调用 `xc_dispatch`（`to` 为目标名），向用户回报 `taskId` 与 `delivered` 状态（`wake`=已推送唤醒；`mailbox`=本次未唤醒、消息已在对方邮箱（回执是投递时刻的状态，之后是否取件用 `xc_read({scope:"mail", id, statusOnly:true})` 查）；`duplicate`=同票未读信封已存在）。若任务板已建单但信封待落，同票重派会复用原任务补落，不再返回 duplicate；`receipt_delivery_failed` 且 `committed:true` 表示任务已建但信封未落，用同一张票重派补落；状态补写失败时回执带 `deliveryState:"pending"` 与 `warnings`，同样用同票重派修复，系统不会自动补落。派发后按技能的等待纪律让位等待，不轮询。
