import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RelayShape } from '../mcp/tools-relay.js';
import { ReadShape } from '../mcp/tools-read.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(`${repo}${path}`, 'utf8');

describe('v0.10.4 docs and surface', () => {
  it('limitations-delivery-boundaries', () => {
    const text = read('docs/LIMITATIONS.md');
    expect(text).toContain('没有插件外部可用的回合中注入/排队通道');
    expect(text).toContain('另起无头 --resume 回合');
    expect(text).toContain('连续拦截上限为 3 次');
    expect(text).toContain('跨 app-server/桌面 UI 是否共享并发保护未核实');
  });

  it('docs-v0104-delivery-sync', () => {
    expect(read('CHANGELOG.md')).toContain('**v0.10.5**（2026-12-02，修正版');
    expect(read('CHANGELOG.md')).toContain('修复 replyTo 摘录未只取首行；更正 v0.10.4 说明中的三类通知表述。');
    expect(read('CHANGELOG.md')).toContain('urgent 回执的主控通知、看门狗事故告警、唤醒失败与容量告警（notifyLeadUrgent）三类主控通知在主控空闲时唤醒');
    expect(read('CHANGELOG.md')).not.toContain('派单通知、团队动作通知、看门狗告警三类主控通知在主控空闲时唤醒');
    expect(read('CHANGELOG.md')).toContain('**v0.10.4**（2026-12-02');
    const readme = read('README.md');
    const readmeLines = readme.split(/\r?\n/).length - (readme.endsWith('\n') ? 1 : 0);
    expect(readmeLines).toBeLessThanOrEqual(219);
    for (const file of ['README.md', 'docs/PROTOCOL.md', 'CHANGELOG.md']) {
      expect(read(file)).toContain('replyTo');
      expect(read(file)).toContain('thread');
      if (file !== 'CHANGELOG.md') expect(read(file)).toContain('interactive-lead');
    }
    expect(read('plugin/.zcode-plugin/plugin.json')).toContain('"version": "0.10.13"');
  });

  it('F13-F14 watchdog docs match busy-gate-first lead wake semantics', () => {
    const text = read('docs/PROTOCOL.md');
    expect(text).toContain('全部收件人（含 lead）先过忙闲闸，再调 `attemptWake`');
    expect(text).toContain('lead 空闲时会被死亡告警唤醒');
    expect(text).toContain('由 Stop 拦截或看门狗补醒');
    expect(text).not.toContain('消息永远躺着');
    expect(text).not.toContain('先 lead 分支（默认只写邮箱');
    expect(text).toContain('v0.10.4 起已删除“先 lead 分支、lead 默认只写邮箱”的旧顺序');
    expect(text).toContain('`XC_WATCHDOG_WAKE_LEAD` 也不再控制 lead 是否唤醒');
    expect(text).not.toContain('收件人空闲时行为逐字节不变（wake 调用 / 审计 / 回执三面不变）');
  });

  it('review hardening docs cover strict mailbox reads, lock wait and deferred resume scope', () => {
    const text = read('docs/PROTOCOL.md');
    expect(text).toContain('邮箱任一 JSONL 行不可解析或形状非法时按整箱读取失败处理');
    expect(text).toContain('唤醒侧 turn 锁等待上限为 12s');
    expect(text).toContain('未读**带结构化 `wakeDeferred:"recipient-turn-running"` 的须处理消息**');
    expect(text).toContain('则降级普通唤醒并立即复过忙闸');
  });

  it('tool-command-count-with-optional-params', () => {
    expect(RelayShape.replyTo.isOptional()).toBe(true);
    expect(ReadShape.thread.isOptional()).toBe(true);
    const mcp = readdirSync(`${repo}plugin/src/mcp`).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => readFileSync(`${repo}plugin/src/mcp/${name}`, 'utf8')).join('\n');
    for (const name of ['xc_identify', 'xc_dispatch', 'xc_claim', 'xc_report', 'xc_read', 'xc_relay', 'xc_overview', 'xc_team', 'xc_review', 'xc_doctor']) {
      expect(mcp).toContain(name);
    }
    expect(readdirSync(`${repo}plugin/commands`).filter((name) => /^xc-.*\.md$/.test(name))).toHaveLength(8);
  });

  it('v0104-delivery-regression-suite', () => {
    const names = [
      'stop-guard-blocks-must-process-without-idle', 'stop-guard-once-per-message',
      'stop-guard-new-message-after-guard', 'stop-guard-guardat-write-failure',
      'stop-guard-additional-context-and-idle', 'stop-guard-no-output-cases',
      'mail-summary-priority-budget-and-groups', 'prompt-submit-shared-summary-all-bindings',
      'prompt-submit-peer-regression', 'hooks-do-not-consume-mailbox', 'stop-guard-block-audit',
      'wake-gate-interactive-lead-matrix', 'interactive-lead-filters-chat-only',
      'explicit-wake-chat-regression', 'blocked-always-receipts-and-wakes',
      'blocked-bypasses-urgent-report-quota', 'wake-prompt-carries-summary-points',
      'attemptwake-busy-gate-unified', 'summary-source-index-no-regtoken',
      'thread-key-task-reply-root-independent', 'thread-key-bad-chain-bounded',
      'relay-replyto-validation-and-render', 'read-inbox-thread-filter-and-window',
      'stop-guard-reason-two-step-thread-action', 'summary-priority-and-low-priority-fallback',
    ];
    const tests = readdirSync(`${repo}plugin/src`, { recursive: true })
      .filter((name) => String(name).endsWith('.test.ts'))
      .map((name) => readFileSync(`${repo}plugin/src/${String(name)}`, 'utf8')).join('\n');
    for (const name of names) expect(tests).toContain(name);
  });
});
