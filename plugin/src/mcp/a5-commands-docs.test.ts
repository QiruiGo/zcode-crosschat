/**
 * v0.8.0 A5 回归（命令与文档面；DESIGN-V0.8.md §7 / 方案 §2 A5 / ACCEPT15-1 文档走查项）：
 *
 * 本组（G3）只拥有「命令模板 + 两个 skill + README/PROTOCOL + 版本字段」，不碰
 * G1 的 core/checkpoint.ts、hooks/prompt-submit.ts、tools-team.ts，也不碰 G2 的
 * core/handoff.ts、core/timeline.ts、tools-read.ts、tools-overview.ts。
 * 因此本文件的断言**只读本组拥有的文件**（plugin/commands 下的命令 markdown、
 * plugin/skills 下的两个 SKILL.md、README.md、docs/PROTOCOL.md 与版本字段），
 * 不 import 任何 src 模块——这样三组可并行开发、本组测试的绿/红不被同事的进度左右。
 *
 * 覆盖：
 * 1. 命令面**恰 8**（6 旧 + 2 新；硬断言，把「命令数恰 8」从走查变成断言）；
 * 2. 两个新命令模板的冻结要点（调用哪个工具、失败码、截断披露、≤3 步口径）；
 * 3. 命令模板只引用真实存在的 10 个工具（防模板写错工具名）；
 * 4. longtask：接手模板三步 + 压缩前 checklist 三步序（checkpoint 先于 journal）；
 * 5. crosschat：工具表补 handoff/checkpoint/timeline/status + 「交接与压缩防护」小节；
 * 6. 平台缺口如实声明（README/PROTOCOL/skill 含「无 PreCompact，故用提醒+一键」；
 *    且 PreCompact / 压缩钩子只以否定句式出现——不宣称自动压缩钩子）；
 * 7. 版本号一致性（AC6 的静态面）：元数据与共享版本常量一致；README 安装段自 v0.9.10 起
 *    不写死版本号（资产名/目录名/安装回显统一 `<版本号>` 占位），没有「第五处」可钉——见 §8 注。
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = join(SRC, '..');
const REPO_ROOT = join(PLUGIN_ROOT, '..');

const read = (abs: string): string => readFileSync(abs, 'utf8');
const readRel = (rel: string): string => read(join(REPO_ROOT, rel));

/** v0.8 命令面（恰 8；v0.7.0 起 6 个，v0.8.0 加 xc-checkpoint / xc-handoff）。 */
const EXPECTED_COMMANDS = [
  'xc-checkpoint', 'xc-dispatch', 'xc-handoff', 'xc-inbox',
  'xc-say', 'xc-status', 'xc-team', 'xc-work',
] as const;

/** v0.7 起工具面恰 10（AC6 黑盒集合的静态面；命令模板只许引用这些）。 */
const EXPECTED_TOOLS = [
  'xc_identify', 'xc_dispatch', 'xc_claim', 'xc_report', 'xc_read',
  'xc_relay', 'xc_overview', 'xc_team', 'xc_review', 'xc_doctor',
] as const;

/** 本组拥有的文档/技能面（平台缺口声明与版本走查的扫描范围）。
 *  v0.9.4 B3：README 瘦身——已知限制/威胁模型搬 docs/LIMITATIONS.md、版本记录搬 CHANGELOG.md，
 *  两个搬迁宿主一并纳入扫描范围（负例检查随之覆盖，防搬家变成宣称降级的漏洞）。 */
const DOC_SOURCES = ['README.md', 'docs/LIMITATIONS.md', 'CHANGELOG.md', 'docs/PROTOCOL.md', 'plugin/skills/longtask/SKILL.md', 'plugin/skills/crosschat/SKILL.md'] as const;

/** 公开文本禁词的受控文件范围：`git ls-files` 列出的全部受控文件，按内容判定是否文本。
 *  v0.10.13 起由六份公开文档扩到全仓受控文本文件（源码注释、插件清单、技能文档、无扩展名文本一并覆盖）。
 *  无 `.git` 的导出目录（如 git archive 解包快照）里 git 不可用，回退为文件系统遍历。 */
const TEXT_SNIFF_BYTES = 8192;
/** 回退遍历排除的目录名（硬编码，不读 .gitignore）。 */
const FALLBACK_EXCLUDED_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', '.crosschat', '.cache', '.vitest']);

/** 文本判定：先读前 8 KiB；识别 UTF-16 BOM 后按对应编码解码，其余含 NUL 即跳过，确定是文本后才读全文。 */
function readTextIfTextual(abs: string): string | null {
  const fd = openSync(abs, 'r');
  try {
    const head = Buffer.alloc(TEXT_SNIFF_BYTES);
    const bytes = readSync(fd, head, 0, TEXT_SNIFF_BYTES, 0);
    const sniff = head.subarray(0, bytes);
    if (sniff[0] === 0xff && sniff[1] === 0xfe) return readFileSync(abs).toString('utf16le');
    if (sniff[0] === 0xfe && sniff[1] === 0xff) return Buffer.from(readFileSync(abs)).swap16().toString('utf16le');
    if (sniff.includes(0)) return null;
    return readFileSync(abs, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function walkTextFiles(absDir: string, relDir = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (FALLBACK_EXCLUDED_DIRS.has(entry.name)) continue;
      out.push(...walkTextFiles(join(absDir, entry.name), rel));
    } else if (entry.isFile() && readTextIfTextual(join(absDir, entry.name)) !== null) {
      out.push(rel);
    }
  }
  return out;
}

/** git 受控文本文件清单；非 git 目录、命令失败或输出为空时返回 null。 */
function gitTrackedTextFiles(): string[] | null {
  try {
    const out = execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '-z'], {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const tracked = out.split('\0').filter((rel) => rel !== '');
    if (tracked.length === 0) return null;
    return tracked.filter((rel) => readTextIfTextual(join(REPO_ROOT, rel)) !== null);
  } catch {
    return null;
  }
}

function trackedTextFiles(): string[] {
  return (gitTrackedTextFiles() ?? walkTextFiles(REPO_ROOT)).sort();
}

/** 禁词守卫的显式豁免清单（文件路径 → 原因）。只登记确需在测试夹具/快照里保留
 *  被禁词原文的受控文件；豁免必须带原因，规则本身不放宽。当前为空：全仓受控文本文件已清零。 */
const BANNED_WORD_EXEMPTIONS: Readonly<Record<string, string>> = {};

/** front-matter 解析：命令/技能 markdown 的 `--- ... ---` 头（无则抛）。 */
function frontMatter(text: string): string {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) throw new Error('missing YAML front-matter block');
  return m[1]!;
}

// ---------------------------------------------------------------------------
// 1. 命令面：恰 8
// ---------------------------------------------------------------------------

describe('A5 命令面：恰 8 个斜杠命令（v0.8.0 起 6 → 8）', () => {
  const commandDir = join(PLUGIN_ROOT, 'commands');
  const files = readdirSync(commandDir).filter((f) => f.endsWith('.md')).sort();

  it('commands/ 目录恰 8 个 .md（不多不少；防止存根复活或误删）', () => {
    expect(files.length).toBe(8);
    expect(files).toEqual([...EXPECTED_COMMANDS].map((c) => `${c}.md`).sort());
  });

  it('v0.7 的 6 个旧命令一个没少（合法流程不破坏）', () => {
    for (const cmd of ['xc-work', 'xc-dispatch', 'xc-inbox', 'xc-status', 'xc-team', 'xc-say']) {
      expect(existsSync(join(commandDir, `${cmd}.md`)), `${cmd}.md 应仍在`).toBe(true);
    }
  });

  it('/xc-agents、/xc-member 存根仍未复活（MIGRATION §3 承诺不被新命令破坏）', () => {
    expect(existsSync(join(commandDir, 'xc-agents.md'))).toBe(false);
    expect(existsSync(join(commandDir, 'xc-member.md'))).toBe(false);
  });

  it('8 个命令都有合法 front-matter（description / argument-hint / skills: crosschat）', () => {
    for (const cmd of EXPECTED_COMMANDS) {
      const text = read(join(commandDir, `${cmd}.md`));
      const fm = frontMatter(text);
      expect(fm, `${cmd} 缺 description`).toMatch(/^description: .+/m);
      expect(fm, `${cmd} 缺 argument-hint`).toMatch(/^argument-hint: /m);
      expect(fm, `${cmd} 未挂 crosschat 技能`).toMatch(/^skills: crosschat$/m);
      // 模板必须把 $ARGUMENTS 透传给技能协议（既有 6 个命令的同款契约）。
      expect(text, `${cmd} 缺 $ARGUMENTS 透传`).toContain('$ARGUMENTS');
    }
  });
});

// ---------------------------------------------------------------------------
// 2. /xc-checkpoint 模板冻结要点
// ---------------------------------------------------------------------------

describe('A5 /xc-checkpoint 命令模板（xc_team action:"checkpoint"，服务端落盘）', () => {
  const text = read(join(PLUGIN_ROOT, 'commands', 'xc-checkpoint.md'));

  it('调 xc_team({action:"checkpoint"[, note]})，并明说「服务端直接落盘、不要自己写文件」', () => {
    expect(text).toContain('xc_team({action:"checkpoint"');
    expect(text).toContain('note:"<上面的一句话备注>"');
    expect(text).toContain('由服务端直接落盘，不要自己写文件');
  });

  it('如实回报失败：写失败给错误码 checkpoint_write_failed + 恢复动作，不得声称已落盘', () => {
    expect(text).toContain('checkpoint_write_failed');
    expect(text).toContain('不得声称已落盘');
  });

  it('回报面 = path/bytes/开放任务数/未读数；容量 RED 时指向 longtask 压缩前 checklist', () => {
    expect(text).toContain('path');
    expect(text).toContain('bytes');
    expect(text).toContain('capacity.level = RED');
    expect(text).toContain('longtask');
  });

  it('description 指向落盘路径与七要素（模型可见面自明）', () => {
    expect(frontMatter(text)).toContain('.crosschat/checkpoints/<你>/');
  });
});

// ---------------------------------------------------------------------------
// 3. /xc-handoff 模板冻结要点
// ---------------------------------------------------------------------------

describe('A5 /xc-handoff 命令模板（xc_read scope:"handoff"，接手 ≤3 步）', () => {
  const text = read(join(PLUGIN_ROOT, 'commands', 'xc-handoff.md'));

  it('调 xc_read({scope:"handoff"[ , id]})，未注册先 identify（三步：identify → handoff → claim/续作）', () => {
    expect(text).toContain('xc_read({scope:"handoff"');
    expect(text).toContain('id:"<任务id或花名>"');
    expect(text).toContain('xc_identify');
    expect(text).toContain('接手三步：identify → handoff → claim/续作');
  });

  it('七要素渲染清单齐全（身份/任务/待领池/未读/容量/检查点/建议下一步）', () => {
    expect(text).toContain('我的任务（状态/attempt/最后进展/阻塞原因）');
    expect(text).toContain('待领池前 10');
    expect(text).toContain('未读摘要');
    expect(text).toContain('容量水位');
    expect(text).toContain('最近检查点路径与年龄');
    expect(text).toContain('建议下一步');
  });

  it('按 suggestions 行动：claim（单在途规则）/ unblock 或 cancel / 依赖记为等待项', () => {
    expect(text).toContain('xc_claim');
    expect(text).toContain('xc_team unblock');
    expect(text).toContain('等待项');
  });

  it('truncated 必须披露并给取全文指针，不得当作「没有这些内容」', () => {
    expect(text).toContain('truncated');
    expect(text).toContain('xc_read({scope:"inbox"})');
    expect(text).toContain('xc_overview');
    expect(text).toContain('xc_read({scope:"task"})');
    expect(text).toContain('不得当作「没有这些内容」');
  });
});

// ---------------------------------------------------------------------------
// 4. 命令模板只引用真实工具（防模板写错工具名 → 模型调一个不存在的工具）
// ---------------------------------------------------------------------------

describe('A5 命令模板引用的工具名都在 10 工具面内', () => {
  it('8 个模板里出现的 xc_* 具名工具 ⊆ EXPECTED_TOOLS', () => {
    const allowed = new Set<string>(EXPECTED_TOOLS);
    for (const cmd of EXPECTED_COMMANDS) {
      const text = read(join(PLUGIN_ROOT, 'commands', `${cmd}.md`));
      const found = new Set([...text.matchAll(/\bxc_[a-z_]+\b/g)].map((m) => m[0]));
      for (const name of found) {
        expect(allowed.has(name), `${cmd}.md 引用了不存在的工具 ${name}`).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 5. longtask skill：接手三步 + 压缩前 checklist 三步序
// ---------------------------------------------------------------------------

describe('A5 longtask skill：接手模板与压缩前 checklist', () => {
  const text = readRel('plugin/skills/longtask/SKILL.md');

  it('§2 交接第 2 步 = xc_read({scope:"handoff"}) 一次拿全七要素（含 /xc-handoff 等价命令）', () => {
    expect(text).toContain('xc_read({ "scope": "handoff" })');
    expect(text).toContain('/xc-handoff');
    expect(text).toContain('一次拿全七要素');
  });

  it('一句话恢复模板钉死 ≤3 步口径（identify → /xc-handoff → claim/续作）', () => {
    expect(text).toContain('identify → /xc-handoff（xc_read handoff）→ 按建议下一步 claim/续作');
    expect(text).toContain('工具调用口径 = 3 次');
  });

  it('给出走不通的路径的替代：claim 只接 pending，他人的 in_progress/claimed/blocked 走 takeover 或等清扫', () => {
    expect(text).toContain('task_not_pending');
    expect(text).toContain('xc_identify({takeover:true})');
    expect(text).toContain('别发出走不通的指令');
  });

  it('压缩前 checklist 三步序：/xc-checkpoint 必须排在 journal 之前（顺序即纪律）', () => {
    const at = text.indexOf('/xc-checkpoint');
    const jt = text.indexOf('journal「当前进度」写全');
    const ct = text.indexOf('以上完成**之后**才接受压缩');
    expect(at).toBeGreaterThan(0);
    expect(jt).toBeGreaterThan(at);
    expect(ct).toBeGreaterThan(jt);
  });

  it('checkpoint 由服务端落盘且每 agent 保留最近 20 份（模板不教模型自己写文件）', () => {
    expect(text).toContain('服务端直接落盘');
    expect(text).toContain('不要自己写文件');
    expect(text).toContain('每 agent 保留最近 20 份');
  });

  it('如实声明平台无压缩钩子：插件只能「提醒 + 一键」，拦不住压缩本身', () => {
    expect(text).toContain('无压缩钩子（无 PreCompact/PostCompact）');
    expect(text).toContain('拦不住压缩本身');
    expect(text).toContain('XC_CHECKPOINT_NUDGE=0');
  });
});

// ---------------------------------------------------------------------------
// 6. crosschat skill：工具表 + 「交接与压缩防护」小节
// ---------------------------------------------------------------------------

describe('A5 crosschat skill：工具表与新小节', () => {
  const text = readRel('plugin/skills/crosschat/SKILL.md');

  it('§2 工具表补 xc_read scope:"handoff"', () => {
    expect(text).toContain('scope*`(inbox/mail/task/peer/peer-msg/journal/handoff)');
    expect(text).toContain('handoff=30 秒接手包');
  });

  it('§2 工具表补 xc_team action:"checkpoint" 与 xc_overview view:"timeline"/"status"', () => {
    expect(text).toContain('idle/cancel/unblock/checkpoint');
    expect(text).toContain('checkpoint 写一份交接检查点');
    expect(text).toContain('view?`(team/peers/panel/timeline/status)');
    expect(text).toContain('时间线（engine.jsonl 尾部事件');
    expect(text).toContain('紧凑状态（一眼瞭望，替代状态栏）');
  });

  it('新增「交接与压缩防护」小节：平台事实 + 一键 + 提醒（可关/30min/每 30min 最多一次）', () => {
    expect(text).toContain('## 10. 交接与压缩防护');
    expect(text).toContain('没有 PreCompact/PostCompact 钩子，也没有原生状态栏扩展点');
    expect(text).toContain('不提供自动压缩检查点、不提供状态栏');
    expect(text).toContain('XC_CHECKPOINT_NUDGE=0');
    expect(text).toContain('距上次检查点 >30min');
    expect(text).toContain('每 30min 最多一次');
  });

  it('派发纪律要求工作树与分支，但把版本控制限制交给项目任务单', () => {
    expect(text).toContain('派代码类任务时写明工作树与分支');
    expect(text).toContain('未经授权不覆盖别人的工作');
    expect(text).toContain('由使用方项目决定并写进任务单');
    expect(text).not.toContain('禁止 `stash` / `checkout` / `reset --hard` / `clean`');
  });

  it('回执是投递时刻的状态，statusOnly 是只读查询入口', () => {
    expect(text).toContain('回执是投递时刻的状态');
    expect(text).toContain('statusOnly:true');
    expect(text).toContain('statusOnly`');
    expect(readRel('README.md')).toContain('回执是投递时刻的状态');
    expect(readRel('README.md')).toContain('statusOnly');
    expect(readRel('plugin/commands/xc-dispatch.md')).toContain('statusOnly:true');
    expect(readRel('plugin/src/mcp/tools-read.ts')).toContain('statusOnly:true returns that one message');
    expect(readRel('README.md').split('\n').length).toBeLessThanOrEqual(220);
  });

  it('首次协作示例、两层派单查重与 claimed 出口写清', () => {
    const readme = readRel('README.md');
    expect(readme).toContain('→ xc_claim 拿 attemptId → xc_report(in_progress) → 写文件');
    expect(readme).toContain('xc_report(completed, result:"391", evidence=');
    expect(readme).toContain('派单指定了受领人时仅限该受领人认领（not_assignee）；回池任务的受领指定一并清除，进入共享待领池');
    expect(readme).toContain('duplicate_active_task');
    expect(readme).toContain('force:true（只越这一层，不越未读信封层）');
    const claimed = readRel('docs/PROTOCOL.md').split('\n').find((line) => line.startsWith('| `claimed` |'));
    expect(claimed).toContain('可转 in_progress、blocked、failed 或 cancelled');
  });

  it('协议回执文案、通知查询边界与活任务口径对齐现行实现', () => {
    const protocol = readRel('docs/PROTOCOL.md');
    expect(protocol).toContain('已落邮箱、本次未唤醒（投递时刻的状态）');
    expect(protocol).toContain('成员在途，已落邮箱、本次未唤醒（投递时刻的状态）');
    expect(protocol).toContain('已落邮箱、本次未唤醒：收方回合进行中（投递时刻的状态）');
    expect(protocol).not.toContain('仅落邮箱（未唤醒）');
    expect(protocol).not.toContain('回合一结束补醒');
    expect(protocol).not.toContain('回合结束后送达');
    expect(readRel('docs/LIMITATIONS.md')).toContain('本版只有派单与回报的结果带 `messageId`');
    expect(readRel('README.md')).toContain('pending/claimed/in_progress，blocked 不计');
    expect(readRel('plugin/src/mcp/tools-tasks.ts')).toContain('a repooled task has no assignee and enters the shared pending pool');
  });

  it('队内注入章与 peer pending 确认时点分开，且只覆盖摘要生成时已有消息', () => {
    const protocol = readRel('docs/PROTOCOL.md');
    const teamSection = protocol.split('### 15.3')[1]?.split('### 15.4')[0] ?? '';
    expect(teamSection).toContain('队内邮箱注入章在输出前回写');
    expect(teamSection).not.toContain('摘要输出写出成功后按号确认');
    const line21 = readRel('docs/LIMITATIONS.md').split(/\r?\n/).find((line) => line.startsWith('21. **')) ?? '';
    expect(line21).toContain('队内邮箱注入章在输出前回写');
    expect(line21).not.toContain('摘要输出写出成功后按号确认');
    for (const file of ['docs/PROTOCOL.md', 'docs/LIMITATIONS.md']) {
      const text = readRel(file);
      expect(text).toContain('只盖摘要输入集合（摘要生成时已在邮箱里的消息）');
      expect(text).not.toContain('注入章只盖摘要实际覆盖的消息');
      expect(text).toContain('摘要之后到达的消息不盖注入章');
      expect(text).not.toContain('只盖摘要实际渲染的消息');
    }
    expect(protocol).toContain('只有摘要输出写出成功后才按消息号确认删除');
  });

  it('接手三步 + truncated 披露 + 检查点文件不自动外发的权限边界都写进技能', () => {
    expect(text).toContain('≤3 次工具调用');
    expect(text).toContain('truncated');
    expect(text).toContain('插件不会把它自动发给任何会话');
    expect(text).toContain('按项目权限管理该目录');
  });
});

// ---------------------------------------------------------------------------
// 7. 文档：平台缺口如实声明 + 不宣称自动压缩钩子
// ---------------------------------------------------------------------------

describe('A5 文档：无 PreCompact，故用提醒+一键（ACCEPT15-1 文档走查）', () => {
  it('用户文档面与 PROTOCOL 都含原句「无 PreCompact」并说明降级方案', () => {
    // v0.9.4 B3：该原句随已知限制 16 搬去 docs/LIMITATIONS.md（README 只留指针）。
    expect(readRel('docs/LIMITATIONS.md')).toContain('无 PreCompact/PostCompact 钩子，故用「提醒 + 一键」');
    expect(readRel('docs/PROTOCOL.md')).toContain('无 PreCompact，故用「提醒 + 一键」');
  });

  it('已知限制与威胁模型各登记一条（检查点权限 + 平台缺口；v0.9.4 B3 起在 docs/LIMITATIONS.md）', () => {
    const limits = readRel('docs/LIMITATIONS.md');
    expect(limits).toContain('不提供自动压缩检查点');
    expect(limits).toContain('XC_CHECKPOINT_NUDGE=0');
    expect(limits).toContain('检查点文件按项目权限管理');
    expect(limits).toContain('插件不把它自动发给任何会话');
  });

  it('PROTOCOL §14 承载四件套（检查点格式/滚动 20/提醒五态、handoff 七要素+预算降级、timeline 事件族、status 行序）', () => {
    const protocol = readRel('docs/PROTOCOL.md');
    const s14 = protocol.split('## 14. 检查点、接手包与观测视图（v0.8）')[1] ?? '';
    expect(s14.length).toBeGreaterThan(0);
    expect(s14).toContain('CHECKPOINT_KEEP_MAX = 20');
    expect(s14).toContain('`agent` / `team` / `lead` / `createdAt` / `taskCounts` / `unread` / `capacity`');
    expect(s14).toContain('## 7. note');
    expect(s14).toContain('HANDOFF_BUDGET_CHARS = 4000');
    expect(s14).toContain('no-active-task');
    expect(s14).toContain('rate-limited');
    expect(s14).toContain('XC_CHECKPOINT_NUDGE');
    expect(s14).toContain('TAIL_READ_MAX_BYTES');
    expect(s14).toContain('member-provision-timeout');
    expect(s14).toContain('tasks: pending 2 / claimed 1');
  });

  it('PROTOCOL §1.1 磁盘布局与 §9 env 表登记 checkpoints 与 XC_CHECKPOINT_NUDGE', () => {
    const protocol = readRel('docs/PROTOCOL.md');
    expect(protocol).toContain('checkpoints/<agentKey>/<ISO>.md');
    expect(protocol).toContain('checkpoints/<agentKey>/.nudge');
    const envSection = protocol.split('## 9. 配置 env 全表')[1] ?? '';
    expect(envSection).toContain('XC_CHECKPOINT_NUDGE');
    expect(envSection).toContain('见 §14.2');
  });

  it('负例：PreCompact / 压缩钩子只以否定句式出现（不得宣称自动压缩钩子）', () => {
    for (const rel of DOC_SOURCES) {
      const text = readRel(rel);
      for (const line of text.split('\n')) {
        if (line.includes('PreCompact') || line.includes('压缩钩子')) {
          expect(line, `${rel} 出现非否定式的压缩钩子宣称：${line.trim()}`).toMatch(/无|不|没有|未能/);
        }
      }
    }
  });

  it('命令面与技能面都不含「自动压缩」承诺（自动二字只与「不/无」同现）', () => {
    for (const rel of [...DOC_SOURCES, 'plugin/commands/xc-checkpoint.md', 'plugin/commands/xc-handoff.md']) {
      for (const line of readRel(rel).split('\n')) {
        if (line.includes('自动压缩')) {
          expect(line, `${rel}：${line.trim()}`).toMatch(/无|不|没有|未能/);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 8. 版本号一致性（AC6 静态面）
//
// v0.9.10 起新约定：**只有四处版本文件可钉**（marketplace.json /
// plugin/.zcode-plugin/plugin.json / plugin/package.json /
// plugin/src/core/version.ts 的共享常量 PLUGIN_VERSION；package-lock.json 两处 version 一并主动改钉）。
// MCP 握手的 SERVER_VERSION 只引用共享常量，不再保留独立版本字面量。
// README 安装段自 v0.9.10 起**不再写死版本号**（资产名 / 解包目录名 / 安装回显统一 `<版本号>`
// 占位，Release 页面显示什么就填什么）——所以没有「第五处」可钉：下方第二个 it 由「README
// 指向某个写死版本 + CHANGELOG 最新条目」改钉为「README 不含 zcode-crosschat-0.x.y 形式的
// 写死资产名 + CHANGELOG 含 v0.10.0/v0.9.10/v0.9.9/v0.9.8/v0.9.7 五条」。
// 沿革：v0.9.8/v0.9.9 两轮集成员只改了版本文件、文档 lane 未跑，第五处长期停在 0.9.7；
// v0.9.10 文档 lane 落笔时按新约定一次性收口（见 CHANGELOG v0.9.10 条目）。
// v0.10.0（集成员第 1 轮）：四处版本断言由 0.9.10 改钉 **0.10.0**；CHANGELOG 断言加
// **v0.10.0** 一条（该条目本轮只放「标题 + 一行占位」，正文归文档 lane 写——占位条目
// 的存在本身由本 it 守着，文档 lane 落笔前它不许消失）。
// ---------------------------------------------------------------------------

describe('A5 版本号一致性（元数据与共享版本常量 = 0.10.13；README 自 v0.9.10 起不写死版本，没有额外资产版本可钉）', () => {
  it('package.json / plugin.json / marketplace.json / 共享版本常量 = 0.10.13', () => {
    expect(JSON.parse(readRel('plugin/package.json')).version).toBe('0.10.13');
    expect(JSON.parse(readRel('plugin/.zcode-plugin/plugin.json')).version).toBe('0.10.13');
    expect(JSON.parse(readRel('marketplace.json')).plugins[0].version).toBe('0.10.13');
    expect(readRel('plugin/src/mcp/server.ts')).toContain('const SERVER_VERSION = PLUGIN_VERSION');
    expect(readRel('plugin/src/core/version.ts')).toContain('export const PLUGIN_VERSION = "0.10.13"');
    const lock = JSON.parse(readRel('plugin/package-lock.json')) as { version?: string; packages?: Record<string, { version?: string }> };
    expect(lock.version).toBe('0.10.13');
    expect(lock.packages?.['']?.version).toBe('0.10.13');
  });

  it('pack-release 校验共享版本常量及 server.ts 引用', () => {
    const pack = readRel('scripts/pack-release.mjs');
    expect(pack).toContain('readFileSync(join(stage, "plugin/src/core/version.ts"), "utf8").includes(`export const PLUGIN_VERSION = "${ver}";`)');
    expect(pack).toContain('readFileSync(join(stage, "plugin/src/mcp/server.ts"), "utf8").includes("const SERVER_VERSION = PLUGIN_VERSION;")');
    expect(pack).not.toContain('const SERVER_VERSION = "${ver}";');
  });

  it('v0107-changelog-protocol-releasing-and-public-docs-gates：2026-12-09 条目完整、§19 在场、RELEASING 禁批量暂存、公开文档可读', () => {
    const changelog = readRel('CHANGELOG.md');
    const entry = changelog.split(/\r?\n/).find((line) => /^-\s*\*\*v0\.10\.7\*\*/.test(line));
    expect(entry).toBeDefined();
    expect(entry).toContain('2026-12-09');
    for (const keyword of ['peermsg', '误复活', 'N1–N6', '补醒去重竞态', 'CLAUDE_SESSION_ID', 'wakeDeferred']) {
      expect(entry).toContain(keyword);
    }
    expect(readRel('docs/PROTOCOL.md')).toContain('## 19. v0.10.7 增量');
    const releasing = readRel('docs/RELEASING.md');
    expect(releasing).not.toMatch(/^\s*git\s+add\s+-A\b/m);
    for (const rel of ['README.md', 'CHANGELOG.md', 'docs/PROTOCOL.md', 'docs/LIMITATIONS.md', 'docs/RELEASING.md', 'plugin/.zcode-plugin/plugin.json']) {
      expect(readRel(rel), `${rel} 应可读`).not.toBe('');
    }
  });

  it('v0108-changelog-protocol-limitations-and-env-gates：2026-12-15 条目完整、§20 在场、11 个高级 env 登记齐全', () => {
    const changelog = readRel('CHANGELOG.md');
    const entry = changelog.split(/\r?\n/).find((line) => /^-\s*\*\*v0\.10\.8\*\*/.test(line));
    expect(entry).toBeDefined();
    expect(entry).toContain('2026-12-15');
    for (const keyword of ['v0.10.8-01', 'v0.10.8-02', 'v0.10.8-03', 'v0.10.8-04', 'v0.10.8-05', 'v0.10.8-06', 'v0.10.8-07', 'XC_TURN_UNCLOSED_MINUTES', 'XC_DEAD_RETENTION_DAYS', 'dispatch-deferred-busy', 'continuationCount', '降低每拍文件系统开销']) {
      expect(entry).toContain(keyword);
    }
    const protocol = readRel('docs/PROTOCOL.md');
    expect(protocol).toContain('## 20. v0.10.8 增量');
    expect(protocol).toContain('### 9.1 仅代码读取的高级 env');
    for (const name of ['XC_ADOPT_BY_PPID', 'XC_CONTEXT_NUDGE', 'XC_CONTINUATION_MS', 'XC_DELIVERY_LEASE_MS', 'XC_FAKE_SUCCESS_MS', 'XC_MESSAGING_SOCKET_PATH', 'XC_PEER_REGISTER_LOCK_WAIT_MS', 'XC_WAKE_RECEIPT_RECHECK_MS', 'XC_WAKE_RECEIPT_RECHECK_ROUNDS', 'XC_TURN_UNCLOSED_MINUTES', 'XC_DEAD_RETENTION_DAYS']) {
      expect(protocol).toContain('| `' + name + '` |');
    }
    const limitations = readRel('docs/LIMITATIONS.md');
    for (const n of [33, 34, 35, 36, 37, 38, 39, 40]) expect(limitations).toContain(n + '. **');
    const readme = readRel('README.md');
    expect(readme).toContain('delivery:"mailbox"');
    expect(readme).toContain('status:"continuation"');
    expect(readme).toContain('field:"evidence"');
    expect(readme).toContain('49 条已知限制');
    for (const text of ['至多每 5 分钟认领一轮', '认领后进程崩溃', '最近一次回报', '伪造的逐条头行', 'dispatch-deferred-busy', 'continuationCount']) {
      expect(protocol).toContain(text);
    }
    for (const text of ['发现延迟因此最多多 5 分钟', '合法的长回合', '每认领轮最多 100', '原样上抛']) {
      expect(limitations).toContain(text);
    }
    // SKILL.md 工具表与 README 对齐（v0.10.8 新增参数/要点钉进技能文档，防退化）。
    const skill = readRel('plugin/skills/crosschat/SKILL.md');
    const row = (tool: string): string =>
      skill.split(/\r?\n/).find((line) => line.startsWith('| `' + tool + '`')) ?? '';
    expect(row('xc_dispatch'), 'SKILL.md 工具表 xc_dispatch 行缺 delivery 参数').toContain('delivery');
    expect(row('xc_claim'), 'SKILL.md 工具表 xc_claim 行缺「不占可执行槽」要点').toContain('不占可执行槽');
    expect(row('xc_claim'), 'SKILL.md 工具表 xc_claim 行缺 continuationCount 返回说明').toContain('continuationCount');
    expect(row('xc_read'), 'SKILL.md 工具表 xc_read 行缺 field:"evidence" 全文取法').toContain('field:"evidence"');
    expect(row('xc_relay'), 'SKILL.md 工具表 xc_relay 行缺 delivery 参数').toContain('delivery');
    expect(row('xc_report'), 'SKILL.md 工具表 xc_report 行缺 note 参数').toContain('note');
    expect(row('xc_report'), 'SKILL.md 工具表 xc_report 行缺 continuation 状态说明').toContain('continuation');
  });

  it('修复轮文档：dispatch 未知参数剥离、pending/cancelled 优先级与坏行披露一致', () => {
    const protocol = readRel('docs/PROTOCOL.md');
    expect(protocol).toContain('未知参数由 SDK 的 schema 校验剥离');
    expect(protocol).toContain('failed/blocked/cancelled/pending > in_progress > completed');
    expect(protocol).toContain('正文 JSON 中的 taskId 不作为任务上下文真源');
    expect(readRel('README.md')).toContain('dispatch 不接收 urgent/steer/interrupt');
  });

  // README 自 v0.9.10 起不写死版本：安装段资产名/目录名/安装回显全是 `<版本号>` 占位——
  // 整份 README 不得再出现 zcode-crosschat-<数字>.<数字>.<数字> 形式的写死资产名/目录名
  // （负例断言；覆盖任意版本号段，不只 0.x.y——将来写回 1.0.0 也该红）。
  // CHANGELOG 按「最新条目 + 历史条目」口径钉 v0.10.1/v0.10.0/v0.9.10/v0.9.9/v0.9.8/v0.9.7 六条
  // （v0.10.1 起同款纪律：条目头在场即可，正文不钉）。
  it('README 不含写死版本的资产名（/zcode-crosschat-\\d+\\.\\d+\\.\\d+/）；CHANGELOG 含 v0.10.1/v0.10.0/v0.9.10/v0.9.9/v0.9.8/v0.9.7 六条', () => {
    const readme = readRel('README.md');
    expect(readme).not.toMatch(/zcode-crosschat-\d+\.\d+\.\d+/);
    expect(readme).toContain('8 个斜杠命令');
    const changelog = readRel('CHANGELOG.md');
    expect(changelog).toContain('**v0.10.1**');
    expect(changelog).toContain('**v0.10.0**');
    expect(changelog).toContain('**v0.9.10**（2026-11-24，只改文档的补丁版');
    expect(changelog).toContain('**v0.9.9**（2026-11-22，steer 进程树击杀');
    expect(changelog).toContain('**v0.9.8**（2026-11-22，steer 硬插队');
    expect(changelog).toContain('**v0.9.7**（2026-11-22，v0.9.6 真实复测残留 R1/R2');
  });

  it('v0.10.11 只有一条合并条目，按使用者可见后果撰写且不含内部标识', () => {
    const changelog = readRel('CHANGELOG.md');
    const headers = changelog.split(/\r?\n/).filter((line) => /^-\s*\*\*v0\.10\.11/.test(line));
    expect(headers).toHaveLength(1);
    const entry = headers[0]!;
    expect(entry).toContain('2026-12-22');
    for (const text of ['首次', '摘要生成时', 'messageId', 'wakeDeferred', '旧文件', '投递时刻', '找回', 'tar']) {
      expect(entry).toContain(text);
    }
    expect(entry).not.toMatch(/v0\.10\.11-\d|B\d+|[A-Za-z]:[\\/]/);
  });

  it('v0.10.11 文档冻结最终收件设计、限制措辞与 README 行数', () => {
    const protocol = readRel('docs/PROTOCOL.md');
    expect(protocol).toContain('## 22. v0.10.11 增量');
    expect(protocol).toContain('工具读取与工具间隙在锁内消费');
    expect(protocol).toContain('输出写出成功后才按消息号确认');
    expect(protocol).toContain('写失败不确认');
    expect(protocol).toContain('下一次提交重新出示');

    const limitations = readRel('docs/LIMITATIONS.md');
    expect(limitations.match(/^\d+\. \*\*/gm)).toHaveLength(49);
    expect(limitations).toContain('MCP 服务进程内按每个发送方 30 条/10 秒接入');
    expect(limitations).toContain('每次运行每发送方至多 30 条');
    expect(limitations).toContain('工具回执是投递时刻的状态');
    expect(limitations).toContain('恢复目标保留首次');
    expect(limitations).toContain('rename 重试耗尽');
    expect(limitations).toContain('重复展示一次');

    const readme = readRel('README.md');
    expect((readme.match(/\n/g) ?? []).length).toBeLessThanOrEqual(220);
    expect(readme).toContain('输出写出成功后才按消息号确认');
    expect(readme).toContain('写失败不确认');
    expect(readme.match(/回执是投递时刻的状态/g)).toHaveLength(2);
  });

  it('v0.10.12 合并唯一条目、公开变化齐全且无遗留编号', () => {
    const changelog = readRel('CHANGELOG.md');
    const headers = changelog.split(/\r?\n/).filter((line) => /^-\s*\*\*v0\.10\.12/.test(line));
    expect(headers).toHaveLength(1);
    const entry = headers[0]!;
    expect(entry).toContain('2026-12-23');
    for (let n = 1; n <= 13; n++) expect(entry).toContain(`v0.10.12-${String(n).padStart(2, '0')}`);
    for (const text of ['ids:[]', '单轴', 'recipient_mismatch', '已否决', 'request_not_approved', '专属审批', '撤销已有有效批准仅现任 lead', '固定遮蔽', 'stopNotices', '中性横幅', '用户章', 'peer 转发包装', 'member_removed', 'capacity/sample.json', 'pending/approved', '先写任务板']) {
      expect(entry).toContain(text);
    }
    expect(entry).not.toContain('实施中');
    expect(entry).not.toMatch(/v0\.10\.11-\d|B\d+|[A-Za-z]:[\\/]/);
  });

  it('三处 0.10.11 终审遗留清零，包体积不写死且限制仍 49 条', () => {
    expect(readRel('docs/PROTOCOL.md')).not.toContain('同名新进程取代');
    expect(readRel('docs/PROTOCOL.md')).toContain('同名新供给取代');
    expect(readRel('docs/PROTOCOL.md')).toContain('## 23. v0.10.12 增量');
    for (const text of ['compact_target_changed', 'stopNotices', 'capacity/sample.json']) {
      expect(readRel('docs/PROTOCOL.md')).toContain(text);
      expect(readRel('plugin/skills/crosschat/SKILL.md')).toContain(text);
    }
    expect(readRel('docs/PROTOCOL.md')).toContain('显式 `ids:[]` 零操作、零审计');
    expect(readRel('plugin/skills/crosschat/SKILL.md')).toContain('显式 `ids:[]` 零操作零审计');
    const readme = readRel('README.md');
    expect(readme).not.toContain('约 1.9MB');
    expect(readme.split(/\r?\n/)[22]).not.toMatch(/\d+(?:\.\d+)?\s*MB/);
    expect((readme.match(/\n/g) ?? []).length).toBeLessThanOrEqual(220);
    expect(readRel('docs/LIMITATIONS.md').match(/^\d+\. \*\*/gm)).toHaveLength(49);
  });

  it('公开清单禁词与工具/命令/钩子数量门保持', () => {
    // 扫描范围 = 全部受控文本文件（原六份公开文档 + 源码注释/技能/清单等），豁免清单按路径剔除。
    // 回退遍历只在系统 TEMP 的小型导出夹具上自检，不递归扫描真实仓库。
    const fixture = mkdtempSync(join(tmpdir(), 'xc-a5-fallback-'));
    try {
      mkdirSync(join(fixture, 'nested'));
      mkdirSync(join(fixture, 'node_modules'));
      writeFileSync(join(fixture, 'root.txt'), 'root');
      writeFileSync(join(fixture, 'nested', 'note.txt'), 'note');
      writeFileSync(join(fixture, 'utf16.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('note', 'utf16le')]));
      writeFileSync(join(fixture, 'nested', 'binary.bin'), Buffer.from([0, 1, 2]));
      writeFileSync(join(fixture, 'node_modules', 'ignored.txt'), 'ignored');
      const linked = join(fixture, 'linked');
      symlinkSync(join(fixture, 'nested'), linked, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        expect([...walkTextFiles(fixture)].sort()).toEqual(['nested/note.txt', 'root.txt', 'utf16.txt']);
      } finally {
        if (process.platform === 'win32') execFileSync('cmd', ['/c', 'rmdir', linked], { windowsHide: true, stdio: 'ignore' });
        else rmSync(linked, { recursive: true, force: true });
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
    const exempt = new Set(Object.keys(BANNED_WORD_EXEMPTIONS));
    const files = trackedTextFiles().filter((rel) => !exempt.has(rel));
    // 被禁词不在公开仓落原文：按码点拼出，只用于断言受控文本里不出现（新增词同样按码点拼）。
    const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const banned = [
      [0x6c, 0x69, 0x6d, 0x73, 0x32, 0x2e, 0x30],
      [0x47, 0x41, 0x50, 0x2d, 0x56, 0x30, 0x2e, 0x39],
      [0x52, 0x45, 0x51, 0x55, 0x49, 0x52, 0x45, 0x4d, 0x45, 0x4e, 0x54, 0x53, 0x2d, 0x48, 0x41, 0x4e, 0x44, 0x4f, 0x56, 0x45, 0x52],
      [0x5341, 0x4f1a, 0x8bdd],
      [0x78, 0x69, 0x6e, 0x67, 0x74, 0x61, 0x69],
    ].map((codes) => String.fromCharCode(...codes));
    const bannedPattern = new RegExp([...banned.map(escapeRe), `\\b${escapeRe(banned[0].slice(0, 4))}\\b`].join('|'), 'i');
    // 全仓范围自检：旧六份文档、源码注释与无扩展名受控文本都在扫描清单内（防 ls-files/文本判定失效后静默放空）。
    expect(files.length).toBeGreaterThan(400);
    expect(files).toEqual(expect.arrayContaining([...DOC_SOURCES, 'plugin/src/core/types.ts', 'plugin/src/core/registry.ts', 'plugin/.zcode-plugin/plugin.json', '.gitignore', 'plugin/.gitignore', 'LICENSE']));
    for (const file of files) {
      const text = readRel(file);
      expect(text, `${file} 含被禁词`).not.toMatch(bannedPattern);
    }
    for (const file of exempt) {
      expect(BANNED_WORD_EXEMPTIONS[file], `豁免 ${file} 缺原因`).toBeTruthy();
    }
    const currentEntry = readRel('CHANGELOG.md').split(/\r?\n/).find((line) => /^-\s*\*\*v0\.10\.12/.test(line))!;
    expect(currentEntry).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(readdirSync(join(REPO_ROOT, 'plugin', 'commands')).filter((name) => /^xc-.*\.md$/.test(name))).toHaveLength(8);
    const hooks = readRel('plugin/hooks/hooks.json');
    expect((hooks.match(/^\s*"(?:SessionStart|UserPromptSubmit|Stop)"\s*:/gm) ?? []).length).toBe(3);
  });
});
