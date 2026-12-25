/**
 * v0.10.10-04 第二步：tools-team.ts 与 tools-identify.ts 描述行随停机作废、解除 rebound 与接管修改下移。
 * v0.10.10（04 审查后修订）：删除第三阶段守卫与死包装后行号再次上移。
 * v0.10.0（集成员·第 6 轮）定向单测：**工具描述里的版本号必须是 v0.10.0**。
 *
 * 缺口（主会话打回）：这些功能随 0.10.0 发布，模型调用工具时会读到的 describe / 工具描述
 * 文本里却写着 v0.9.10（上一轮的标签归一按规矩只碰注释、没碰字符串）：
 *   - plugin/src/mcp/tools-tasks.ts:131（xc_report 的 urgent 参数 describe）
 *   - plugin/src/mcp/tools-tasks.ts:1464（xc_report 工具描述）
 *   - plugin/src/mcp/tools-team.ts:2002（xc_team 描述里的 duty）
 *   - plugin/src/mcp/tools-identify.ts:931（duty 参数 describe）
 *   - plugin/src/mcp/tools-overview.ts:1431（两处：duty / headlessTurn）与 :1435（一处）
 *
 * 覆盖：
 * 1. 上述每一处都含 `v0.10.0` 且不含 `v0.9.10`（行号锚定 + 内容断言，改错行也会红）；
 * 2. 仓库级护栏：plugin/src 下全部**非测试** .ts 的**字符串字面量**里不得再出现 `v0.9.10`
 *    （注释里的历史引用合法——本扫描只数字符串内容，不猜注释）；
 * 3. 版本号只允许出现在描述文本里（不新增任何必填配置/参数——本次只是改字符串）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(SRC, "..", "..");

/** 任务书点名的 6 处（文件 → 行号 → 该处应出现的版本号）。
 *  v0.10.1（G-26）：tools-team.ts 的 xc_team 描述行整体下移（2002 → 2339）——下移
 *  主因是新增约 312 行的 handleTeamCompact 块（action=compact 的闸门/协议/审计实现），
 *  TeamShape/TeamActionArgs 增补 compact/force 字段只是次因（评审 F19：原注释把主因
 *  归为字段增补，与实际代码结构不符）；评审修复轮补唤醒/锁内复验等实现使行号进一步
 *  下移到 2565，对抗检验 3a/3b 的未来值守卫块再下移到 2594。行号随实际代码更新，
 *  内容断言不变。
 *  v0.10.2（活性残留修复）：tools-tasks.ts 顶部 +1 行 import（sessionTurnInProgress）、
 *  tools-team.ts imports +1 行 + Phase 3 供给代写翻平块 +6 行——三处行号随实际代码
 *  更新（131→132 / 1464→1465 / 2594→2611），内容断言不变。
 *  v0.10.2（评审 F11 修复）：tools-team.ts Phase 3 嵌套取锁机制注释由 3 行改 6 行
 *  （+3 行）——xc_team 描述 duty 行号随之 2611→2614，内容断言不变。
 *  v0.10.2（评审组5-c 修复）：Phase 3 翻平块加存活豁免（注释 +13 行）——duty 行号
 *  随之 2614→2629，内容断言不变。
 *  v0.10.2（联调 S3 修复）：Phase 3 加旧绑定 sid 翻平块（注释 +12 行）——duty 行号
 *  随之 2629→2657，内容断言不变。
 *  v0.10.2（联调 S3 二轮修复）：旧 sid 捕获移到 Phase 1（MemberAddPlan.prevSid，
 *  注释 +11 行）——duty 行号随之 2657→2673，内容断言不变。
 *  v0.10.3（S10-F2）：superseded 收尾删除 failed 回执并补 sessionId 审计，净 -3 行——
 *  duty 行号随之 2981→2978，内容断言不变。
 *  v0.10.4（F5）：blocked 回执移出普通 urgent-report 计数时补充说明，xc_report
 *  工具描述行号随之 1475→1477，内容断言不变。
 *  v0.10.6（发出未读汇总）：tools-overview.ts 顶部新增 outbox import（+8 行）与 statusView/renderStatusLines 增量，xc_overview 两处描述行号随之 1438→1486 / 1442→1490；后续 quiet 扫描注释再 +1 行，内容断言不变。
 *  v0.10.6（M7 投递结果带 wakeDeferred）：xc_dispatch 忙目标投递补写 wakeDeferred；标记后经复审 R0 改为锁内随消息首次落盘，不再新增 import，urgent 参数 describe 仍在 132 行，xc_report 工具描述行号见下一条，内容断言不变。
 *  v0.10.6（复审 R1）：xc_report 普通终态透传 wakeDeferredReason，xc_report 工具描述行号 1482→1488，内容断言不变。
 *  v0.10.7（N2）：requireDispatchTarget 新增 dead 拒绝分支（净 +31 行），xc_report 工具描述行号 1488→1519，内容断言不变。
 *  v0.10.7（N4/N6）：status 折叠与提醒文案增量（净 +14 行），xc_overview 两处描述行号 1486→1500 / 1490→1504，内容断言不变。
 *  v0.10.7（联调 S3/S6）：dead 汇总移到末尾（净 +3 行）与 dispatch 冷却字段透传（净 +3 行），xc_report 描述 1519→1522，xc_overview 两处描述 1500→1503 / 1504→1507，内容断言不变。
 *  v0.10.8（-05）：status 残留审计与只读容量采样增量，xc_overview 两处描述 1503→1516 / 1507→1520，内容断言不变。
 *  v0.10.8（修复轮）：续接资格与派单共享锁增量（净 +6 行），xc_report 工具描述 1612→1618，内容断言不变。
 *  v0.10.10（补认暂停任务）：xc_dispatch 发件快照处净 +2 行（soleOpenTaskWithAttempt 注记），xc_report 工具描述 1618→1620，内容断言不变。
 *  v0.10.10（恢复排队与直接唤醒）：回报回执带剩余执行任务、解除排队与唤醒门增量，行号漂移——xc_report urgent 参数 describe 136→137、xc_report 工具描述 1620→1640、xc_team 描述 2978→3061、xc_overview 两处描述 1516→1520 / 1520→1524，内容断言不变。
 *  v0.10.10（邮箱写入互斥）：成员供给回执失败审计、接管通知结构化失败、移交自回执 warnings 与压缩完成通知锁忙降级增量，xc_team 描述 duty 行号 3061→3108，内容断言不变。
 *  v0.10.10（审查后修订）：解除描述改为现行排队口径，xc_team 描述 duty 行号 3108→3127，内容断言不变。
 *  v0.10.10（03 审查后修订）：接管审计/快照前移、移交 warnings 人读披露与补醒锁忙文案增量，xc_team 描述 duty 行号 3127→3136，内容断言不变。
 *  v0.10.10（05 半提交）：同终态重报、回执失败结构化与派单序号预留增量，xc_report 工具描述 1640→1766，内容断言不变。
 *  v0.10.10（05 审查后修订）：重报失败短路、唤醒披露与非终态失败文案增量，xc_report 工具描述 1766→1793，内容断言不变。
 *  v0.10.10（05 改板后通知收口）：取消补发与通知失败披露增量，xc_team 描述 duty 行号 3136→3273，内容断言不变。
 *  v0.10.10（05 复审后修订）：级联写板失败披露、多收件人补发、通知审计与唤醒门增量，xc_team 描述 duty 行号 3273→3399，内容断言不变。
 *  v0.10.10（05 收口修订）：审计字段恢复、warnings 合并与多目标唤醒增量，xc_report urgent 参数 137→138、工具描述 1793→1799、xc_team 描述 duty 3399→3484，内容断言不变。
 *  v0.10.10（05 收口补丁）：completed 重报条件与下游读失败文案增量，xc_team 描述 duty 3484→3504，内容断言不变。v0.10.11 容量延后对象透传并拆分审计字段，xc_report 工具描述 1801→1813，内容断言不变。v0.10.11 派单回报新增 messageId，xc_report 工具描述 1813→1815，内容断言不变。v0.10.11 通知类失败第三态与回执文案增量，xc_team 描述 duty 行号 3548→3558，内容断言不变。v0.10.11 取消补发失败字段与通知接线用例增量，xc_team 描述 duty 行号 3558→3570，内容断言不变。
 *  v0.10.13：01 派单声明写入资源使 xc_report 相关行号变为 142/1832，02 交接工作树事实使 xc_team 描述 duty 行号变为 3701；03 交叠修订使 xc_overview 两处描述行号变为 1593/1597；内容断言不变。
 *  v0.10.13 第二代：参数描述补全与 policyRaw 清洗未改变六处锚点行号（142/1951/3714/1007/1603/1607）；内容断言不变。 */
const PINNED: Array<{ file: string; line: number; what: string }> = [
  { file: "plugin/src/mcp/tools-tasks.ts", line: 143, what: "xc_report urgent 参数 describe" },
  { file: "plugin/src/mcp/tools-tasks.ts", line: 1996, what: "xc_report 工具描述" },
  { file: "plugin/src/mcp/tools-team.ts", line: 3765, what: "xc_team 描述 duty" },
  { file: "plugin/src/mcp/tools-identify.ts", line: 1007, what: "xc_identify duty 参数 describe" },
  { file: "plugin/src/mcp/tools-overview.ts", line: 1612, what: "xc_overview 描述 duty/headlessTurn（两处）" },
  { file: "plugin/src/mcp/tools-overview.ts", line: 1616, what: "xc_overview status 视图描述" },
];

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

function walk(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(p);
      else if (entry.name.endsWith(".ts")) out.push(p);
    }
  }
  return out;
}

/**
 * 抽出源码里的全部**字符串字面量**内容（双引号 / 单引号 / 模板字符串），跳过注释。
 * 迷你扫描器：只为本测试的「字符串里不得有旧版本号」护栏服务，不做完整语法分析。
 */
function stringLiterals(source: string): string[] {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      let text = "";
      while (i < n) {
        if (source[i] === "\\") {
          text += source[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        // 模板字符串里的 ${...} 不是字符串内容：整体跳过（嵌套括号计数）。
        if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
          let depth = 1;
          i += 2;
          while (i < n && depth > 0) {
            if (source[i] === "{") depth++;
            else if (source[i] === "}") depth--;
            i++;
          }
          continue;
        }
        text += source[i]!;
        i++;
      }
      out.push(text);
      continue;
    }
    i++;
  }
  return out;
}

describe("v0.10.0 集成员·R6：工具描述里的版本号", () => {
  it("任务书点名的 6 处都是 v0.10.0、无 v0.9.10", () => {
    for (const pin of PINNED) {
      const lines = readRepo(pin.file).split("\n");
      const text = lines[pin.line - 1];
      expect(text, `${pin.file}:${pin.line} 行不存在或已移位（${pin.what}）`).toBeDefined();
      expect(text, `${pin.file}:${pin.line}（${pin.what}）应含 v0.10.0`).toContain("v0.10.0");
      expect(text, `${pin.file}:${pin.line}（${pin.what}）不应再含 v0.9.10`).not.toContain("v0.9.10");
    }
  });

  // v0.10.1（评审 F17）：xc_team 描述第一行的动作枚举必须含 compact——此前漏了它，
  // 与 TeamShape 枚举、同串后文 compact 段落及 README/SKILL 的动作清单不一致。
  it("xc_team 描述第一行的动作枚举含 compact（与 TeamShape.action 枚举一致）", () => {
    const firstLine = readRepo("plugin/src/mcp/tools-team.ts")
      .split("\n")
      .find((line) => line.includes("Command family in one tool (actions:"));
    expect(firstLine, "xc_team 描述第一行（actions 枚举行）不存在").toBeDefined();
    expect(firstLine!).toContain("unblock/checkpoint/compact");
  });

  it("这 6 处合共 7 个版本标签（1527 行有两处：duty 与 headlessTurn）", () => {
    // 防「行号漂移后只改到一处」：逐处数标签个数。
    const expected: Array<[string, number, number]> = [
      ["plugin/src/mcp/tools-tasks.ts", 143, 1],
      ["plugin/src/mcp/tools-tasks.ts", 1996, 1],
      ["plugin/src/mcp/tools-team.ts", 3765, 1],
      ["plugin/src/mcp/tools-identify.ts", 1007, 1],
      ["plugin/src/mcp/tools-overview.ts", 1612, 2],
      ["plugin/src/mcp/tools-overview.ts", 1616, 1],
    ];
    for (const [file, line, count] of expected) {
      const text = readRepo(file).split("\n")[line - 1]!;
      expect((text.match(/v0\.10\.0/g) ?? []).length, `${file}:${line}`).toBe(count);
      expect((text.match(/v0\.9\.10/g) ?? []).length, `${file}:${line}`).toBe(0);
    }
  });

  it("仓库级护栏：plugin/src 非测试源码的字符串字面量里不得有 v0.9.10", () => {
    const files = walk(SRC).filter((f) => !f.endsWith(".test.ts"));
    const hits: string[] = [];
    for (const abs of files) {
      const rel = relative(REPO_ROOT, abs).replace(/\\/g, "/");
      for (const literal of stringLiterals(readFileSync(abs, "utf8"))) {
        if (literal.includes("v0.9.10")) hits.push(`${rel}: ${literal.slice(0, 80)}`);
      }
    }
    expect(hits, `字符串里仍有旧版本号：\n${hits.join("\n")}`).toEqual([]);
    // 自检：扫描器真的在工作（同一批文件里 v0.10.0 的字符串标签应当 > 0）。
    let okCount = 0;
    for (const abs of files) {
      for (const literal of stringLiterals(readFileSync(abs, "utf8"))) {
        if (literal.includes("v0.10.0")) okCount++;
      }
    }
    expect(okCount).toBeGreaterThan(0);
    // 覆盖的是全部 src（不是子集）
    expect(files.length).toBeGreaterThan(60); // 本仓 src 非测试源文件共 70 个
    expect(files.every((f) => statSync(f).isFile())).toBe(true);
    expect(files.some((f) => f.endsWith(join("mcp", "tools-overview.ts")))).toBe(true);
  });
});
