/**
 * v0.10.6（中断后恢复空闲）C1/D1/C3 文档与面不变式门禁（静态断言）。
 *
 * - C1：实现常量 = 3 秒轮询；三份用户文档都写明「检测延迟取决于轮询相位（0–3 秒 +
 *   宿主持久化耗时；应用层约 30 毫秒、磁盘落盘未测）」与「需 Node 22.5 及以上」；
 *   中断检测相关行不出现「上界」表述（不把相位公式当严格上界承诺）。
 * - C3：CHANGELOG 顶部有 v0.10.6 条目；README/PROTOCOL/LIMITATIONS 三处同步了
 *   新边界（SessionStart 改写 lastTurnTs 的竞态、宿主异常退出不落标记）。
 * - D1：运行时依赖清单未变（无 SQLite 驱动依赖）、无新配置项（无 XC_INTERRUPT 族
 *   env、plugin.json 配置面不含 interrupt）、轮询间隔是常量不读 env。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INTERRUPT_POLL_INTERVAL_MS } from './interrupt.js';

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO_ROOT = join(PLUGIN_ROOT, '..');
const readRepo = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

describe('v0.10.6 C1：检测延迟口径（轮询相位，无「上界」表述）', () => {
  it('interrupt-detection-latency-documented-and-measured（文档面）：常量 3 秒 + 三份文档写明相位与 30 毫秒口径', () => {
    expect(INTERRUPT_POLL_INTERVAL_MS).toBe(3_000); // 实现常量与文档同源
    for (const rel of ['README.md', 'docs/PROTOCOL.md', 'docs/LIMITATIONS.md']) {
      const text = readRepo(rel);
      expect(text, `${rel} 缺轮询相位口径`).toContain('轮询相位');
      expect(text, `${rel} 缺 0–3 秒表述`).toMatch(/0–3 秒|3 秒间隔内的任意时刻/);
      expect(text, `${rel} 缺 30 毫秒实测口径`).toContain('30 毫秒');
      expect(text, `${rel} 缺磁盘落盘未测声明`).toContain('磁盘落盘');
      expect(text, `${rel} 缺 Node 22.5 要求`).toContain('22.5');
    }
  });

  it('中断检测相关行不出现「上界」表述（C1 裁决 9）', () => {
    for (const rel of ['README.md', 'docs/PROTOCOL.md', 'docs/LIMITATIONS.md', 'CHANGELOG.md']) {
      const text = readRepo(rel);
      for (const line of text.split('\n')) {
        if (line.includes('取消标记') || line.includes('中断后恢复空闲') || line.includes('轮询相位')) {
          expect(line, `${rel} 中断检测行出现「上界」表述：${line.slice(0, 80)}`).not.toContain('上界');
        }
      }
    }
  });
});

describe('v0.10.6 C3：文档同步与 CHANGELOG 条目', () => {
  it('v0106-docs-and-surface-unchanged：CHANGELOG v0.10.6 条目在场且含四要素；三份文档写明两条新边界', () => {
    const changelog = readRepo('CHANGELOG.md');
    const entry = changelog.split('\n').find((line) => line.startsWith('- **v0.10.6**'));
    expect(entry, 'CHANGELOG 缺 v0.10.6 条目').toBeDefined();
    expect(entry!).toContain('2026-12-06');
    expect(entry!).toContain('中断后恢复空闲');
    expect(entry!).toContain('发出未读');
    // 发出未读是本版第二部分的正式描述（E5）：只读拉取（零消息/零唤醒/零写入）+
    // queued/delivered 口径 + 最老升序与字典序决胜 + 8 人截断与「等共 K」+ 读取失败降级
    // + 无队/未注册省略。第二部分已实现，此处钉正式口径关键词（比旧预告断言更严）。
    expect(entry!).toContain('发出未读汇总**：');
    expect(entry!).toContain('零消息、零唤醒、零写入');
    expect(entry!).toContain('queued/delivered');
    expect(entry!).toContain('从早到晚排序');
    expect(entry!).toContain('字典序升序');
    expect(entry!).toContain('最多列 8 个');
    expect(entry!).toContain('等共 K 个收件人');
    expect(entry!).toContain('恒为全量数');
    expect(entry!).toContain('不落审计');
    expect(entry!).toContain('降级');
    expect(entry!).toContain('未注册时该行与该块省略');
    expect(entry!).toContain('peer 队列排空与追加共用同一把文件锁');
    // 新边界①：SessionStart 改写 lastTurnTs 的竞态（A2 裁决 3）。
    for (const rel of ['docs/PROTOCOL.md', 'docs/LIMITATIONS.md']) {
      expect(readRepo(rel), `${rel} 缺 SessionStart 竞态边界`).toContain('SessionStart 在标记之后改写');
    }
    // 新边界②：宿主异常退出不落标记（C2）。
    for (const rel of ['README.md', 'docs/PROTOCOL.md', 'docs/LIMITATIONS.md']) {
      expect(readRepo(rel), `${rel} 缺宿主异常退出（断电）边界`).toContain('断电');
    }
  });
  it('v0106-resume-dedup-race-disclosed-and-v0107-fixed：历史条目保留现象与旧计划，LIMITATIONS 写明已修复', () => {
    const changelog = readRepo('CHANGELOG.md');
    const entry = changelog.split('\n').find((line) => line.startsWith('- **v0.10.6**'));
    expect(entry).toBeDefined();
    // v0.10.6 发布条目一字不改：保留当时的现象、条件、后果与计划。
    expect(entry!).toContain('同一会话可能出现两路短暂并发的无头补醒回合');
    expect(entry!).toContain('多个 MCP 服务器进程且看门狗拍点');
    expect(entry!).toContain('第一张唤醒票据尚未签发');
    expect(entry!).toContain('派单类消息有认领互斥，不会重复执行');
    expect(entry!).toContain('转述类消息可能被处理两次，多耗一次回合');
    expect(entry!).toContain('计划在 0.10.7 让在途检查与票据签发在同一把锁内完成');
    const limitations = readRepo('docs/LIMITATIONS.md');
    expect(limitations).toContain('补醒去重竞态（v0.10.6 提出，v0.10.7 已修复）');
    expect(limitations).toContain('在途复验与票据签发在同一把注册表锁内完成');
    expect(limitations).toContain('锁等待上限 2 秒');
    expect(limitations).toContain('拿不到锁按疑似在途降级到邮箱');
  });
});

describe('v0.10.7-06：CLAUDE_SESSION_ID 依赖文档', () => {
  it('v0107-wakeDeferred-union-type-documented：顶层联合类型说明与不改名边界在场', () => {
    const protocol = readRepo('docs/PROTOCOL.md');
    expect(protocol).toContain('wakeDeferred');
    expect(protocol).toContain('联合类型');
    expect(protocol).toContain('不改名');
  });

  it('limitations-interrupt-session-id-dependency：LIMITATIONS 第 32 条写明环境变量依赖', () => {
    const text = readRepo('docs/LIMITATIONS.md');
    const item = text.split('\n').find((line) => line.startsWith('32. '));
    expect(item).toBeDefined();
    expect(item).toContain('依赖宿主注入 `CLAUDE_SESSION_ID`');
    expect(item).toContain('无法强行中断同步原生 SQLite C++ 调用');
    expect(item).toContain('200ms `busy_timeout`');
  });
});

describe('v0.10.6 D1：依赖/配置/面不变式', () => {
  it('v0106-no-new-deps-config-tools-commands：零新增运行时依赖、零新增配置项、轮询间隔为常量', () => {
    const pkg = JSON.parse(readRepo('plugin/package.json')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    // 依赖清单未变：运行时仍只有 MCP SDK 与 zod（检测用内置 node:sqlite，零新增驱动）。
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@modelcontextprotocol/sdk', 'zod']);
    // 无新配置项：不引入 XC_INTERRUPT 族 env；PROTOCOL §9 env 表无 interrupt 行。
    const protocol = readRepo('docs/PROTOCOL.md');
    expect(protocol).not.toMatch(/XC_[A-Z_]*INTERRUPT/);
    expect(readRepo('plugin/src/core/interrupt.ts')).not.toMatch(/env\[('|")XC_/);
    expect(readRepo('plugin/src/engine/interrupt-recovery.ts')).not.toMatch(/env\[('|")XC_/);
    // 轮询间隔是写死常量（不读 env——A3「不新增配置项」）。
    expect(readRepo('plugin/src/core/interrupt.ts')).toContain('INTERRUPT_POLL_INTERVAL_MS = 3_000');
    // 配置面（插件 manifest）不含 interrupt 配置项。
    expect(readRepo('plugin/.zcode-plugin/plugin.json')).not.toContain('interrupt');
  });
});

describe('v0.10.6 E5：发出未读文档同步', () => {
  it('outbox-status-docs-sync-and-readme-budget：PROTOCOL 新增小节写清五要素；README status 描述含发出未读且 ≤220 行', () => {
    // PROTOCOL：新增「发出未读」小节，口径/排序/截断/只读保证/降级五要素齐全。
    const protocol = readRepo('docs/PROTOCOL.md');
    const start = protocol.indexOf('### 14.6 发出未读');
    expect(start, 'PROTOCOL 缺「### 14.6 发出未读」小节').toBeGreaterThanOrEqual(0);
    const next = protocol.indexOf('\n## ', start); // 下一节边界取二级标题（\n## 不匹配 \n###）
    const protocolSection = protocol.slice(start, next === -1 ? undefined : next);
    expect(protocolSection).toContain('零消息、零唤醒、零写入');
    expect(protocolSection).toContain('queued');
    expect(protocolSection).toContain('delivered');
    expect(protocolSection).toContain('messageStatusOf');
    expect(protocolSection).toContain('从早到晚');
    expect(protocolSection).toContain('字典序');
    expect(protocolSection).toContain('最多列 8 个');
    expect(protocolSection).toContain('等共');
    expect(protocolSection).toContain('读取失败');
    // README：xc_overview 的 status 描述含「发出未读」（替换而非追加），行数 ≤220。
    const readme = readRepo('README.md');
    const statusRow = readme.split(/\r?\n/).find((line) => line.includes('xc_overview({view,'));
    expect(statusRow, 'README 缺 xc_overview 工具行').toBeDefined();
    expect(statusRow!).toContain('发出未读');
    const lines = readme.split(/\r?\n/);
    const lineCount = lines.length - (readme.endsWith('\n') ? 1 : 0);
    expect(lineCount, `README ${lineCount} 行 > 220`).toBeLessThanOrEqual(220);
  });
});
