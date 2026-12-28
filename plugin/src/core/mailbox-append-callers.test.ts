/**
 * v0.10.10-03：邮箱写入调用点防复发钉桩（按文件、形态、函数、次数登记）。
 * v0.10.10-05（门禁返修）：xc_report 的同终态补回执新增一处锁内追加，登记数 2→3、总数 34→35。
 * v0.10.10-05（改板后通知收口）：xc_cancel 的取消回执补发新增一处锁内追加，登记数 1→2、总数 35→36。
 * v0.10.10-05（复审后修订）：上游补发顺带补级联回执，xc_cancel 锁内追加 2→3、总数 36→37。
 * v0.10.10-04：审批决定、策略拒收与审批门改为锁内形态；接管锁内助手提取后改名，总数仍 37。
 * 全量门禁返修时，steer 拒绝回执、compact 两处通知改为锁内形态；
 * stale 清扫与接管回执移至锁内提交函数/组合入口；离线通知并入同一 notices 提交循环，
 * 语法调用点登记函数名同步，调用点总数 37→36。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

type Form = 'locked' | 'auto' | 'context';
interface CallerRule { file: string; form: Form; fn: string; count: number }

/** §2.4「03 之后」登记表；审批门三处经同一锁态分派函数调用。 */
const CALLERS: CallerRule[] = [
  { file: 'mcp/tools-tasks.ts', form: 'locked', fn: 'xc_dispatch', count: 1 },
  { file: 'mcp/tools-tasks.ts', form: 'locked', fn: 'xc_report', count: 2 },
  { file: 'mcp/tools-relay.ts', form: 'locked', fn: 'xc_message', count: 3 },
  { file: 'mcp/tools-team.ts', form: 'locked', fn: 'memberStop', count: 2 },
  { file: 'mcp/tools-team.ts', form: 'locked', fn: 'xc_idle', count: 1 },
  { file: 'mcp/tools-team.ts', form: 'locked', fn: 'xc_cancel', count: 3 },
  { file: 'mcp/tools-team.ts', form: 'locked', fn: 'xc_lead_transfer', count: 1 },
  { file: 'mcp/tools-team.ts', form: 'locked', fn: 'handleTeamUnblock', count: 1 },
  { file: 'mcp/tools-team.ts', form: 'locked', fn: 'handleTeamCompact', count: 1 },
  { file: 'mcp/tools-team.ts', form: 'auto', fn: 'provisionReceipt', count: 1 },
  { file: 'mcp/tools-team.ts', form: 'auto', fn: 'xc_team_init', count: 1 },
  { file: 'mcp/tools-team.ts', form: 'auto', fn: 'xc_lead_transfer', count: 1 },
  { file: 'mcp/task-edges.ts', form: 'locked', fn: 'commitStaleSweepLocked', count: 1 },
  { file: 'mcp/task-edges.ts', form: 'locked', fn: 'unblockDependentsLocked', count: 1 },
  { file: 'mcp/task-edges.ts', form: 'locked', fn: 'cascadeDependencyDeadlockLocked', count: 1 },
  { file: 'mcp/task-edges.ts', form: 'auto', fn: 'sweepToolRequestsOnce', count: 1 },
  { file: 'mcp/task-edges.ts', form: 'auto', fn: 'closeLeadApprovalRequest', count: 1 },
  { file: 'core/teamstate.ts', form: 'locked', fn: 'repoolUnclaimedTasksLocked', count: 1 },
  { file: 'core/policy.ts', form: 'locked', fn: 'acceptHeldMessages', count: 1 },
  { file: 'mcp/tools-identify.ts', form: 'locked', fn: 'handleIdentify', count: 1 },
  { file: 'mcp/tools-review.ts', form: 'locked', fn: 'finishApprovalReceipt', count: 1 },
  { file: 'mcp/guards.ts', form: 'locked', fn: 'guardedMessage', count: 1 },
  { file: 'core/toolgate.ts', form: 'locked', fn: 'replyRefusal', count: 1 },
  { file: 'core/toolgate.ts', form: 'locked', fn: 'notifyLeadApprovalRequest', count: 1 },
  { file: 'core/toolgate.ts', form: 'locked', fn: 'gateToolRequestRender', count: 1 },
  { file: 'engine/watchdog.ts', form: 'auto', fn: 'notifyAndWake', count: 1 },
  { file: 'engine/wake.ts', form: 'auto', fn: 'notifyLeadUrgent', count: 1 },
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

function functionName(node: ts.Node): string | undefined {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined) {
    if (ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current)) {
      if (current.name !== undefined) return current.name.text;
    } else if (ts.isMethodDeclaration(current) && current.name !== undefined) {
      return current.name.getText();
    } else if (ts.isVariableDeclaration(current) && current.initializer !== undefined
      && (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer))) {
      return current.name.getText();
    } else if (ts.isPropertyAssignment(current)
      && (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer))) {
      return current.name.getText();
    }
    current = current.parent;
  }
  return undefined;
}

function callName(node: ts.CallExpression): string | undefined {
  const expression = node.expression;
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isParenthesizedExpression(expression) && ts.isConditionalExpression(expression.expression)) return 'context-dispatch';
  return undefined;
}

describe('v0.10.10-03：邮箱写入调用点登记', () => {
  it('33 个业务调用点的形态、函数与次数逐点匹配；未登记调用必须红', () => {
    const actual: CallerRule[] = [];
    for (const path of sourceFiles(SRC)) {
      const rel = relative(SRC, path).replaceAll('\\', '/');
      // Test support fixtures are not production mailbox call sites.
      if (rel.startsWith('test-setup/') || rel === 'core/mailbox.ts') continue;
      const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const name = callName(node);
          if (name === 'appendMailbox' || name === 'appendMailboxLocked') {
            actual.push({
              file: rel,
              form: name === 'appendMailboxLocked' ? 'locked' : name === 'appendMailbox' ? 'auto' : 'context',
              fn: functionName(node) ?? '(anonymous)',
              count: 1,
            });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    const counts = new Map<string, number>();
    for (const row of actual) {
      const key = `${row.file}|${row.form}|${row.fn}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const observed = [...counts].map(([key, count]) => {
      const [file, form, fn] = key.split('|');
      return { file: file!, form: form as Form, fn: fn!, count };
    });
    const sort = (rows: CallerRule[]) => rows.sort((a, b) => `${a.file}|${a.form}|${a.fn}`.localeCompare(`${b.file}|${b.form}|${b.fn}`));
    expect(sort(observed)).toEqual(sort(CALLERS.map((row) => ({ ...row }))));
    expect(observed.reduce((sum, row) => sum + row.count, 0)).toBe(33);
    const malformedReferences: string[] = [];
    for (const path of sourceFiles(SRC)) {
      const rel = relative(SRC, path).replaceAll('\\', '/');
      // Test support fixtures are not production mailbox call sites.
      if (rel.startsWith('test-setup/') || rel === 'core/mailbox.ts') continue;
      const text = readFileSync(path, 'utf8');
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && (node.text === 'appendMailbox' || node.text === 'appendMailboxLocked')) {
          let parent: ts.Node | undefined = node.parent;
          let inImport = false;
          let conditionalDispatch = false;
          while (parent !== undefined) {
            if (ts.isImportDeclaration(parent)) { inImport = true; break; }
            if (ts.isConditionalExpression(parent) && ts.isParenthesizedExpression(parent.parent)
              && ts.isCallExpression(parent.parent.parent) && parent.parent.parent.expression === parent.parent) {
              conditionalDispatch = true;
            }
            parent = parent.parent;
          }
          if (!inImport && !conditionalDispatch && !/^\s*\(/.test(text.slice(node.end))) {
            malformedReferences.push(`${rel}: ${text.slice(node.getStart(source), node.end + 1)}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(malformedReferences).toEqual([]);
  });

  it('审批门只允许锁内形态', () => {
    const source = readFileSync(join(SRC, 'core', 'toolgate.ts'), 'utf8');
    expect(source).toContain('teamLockHeld: true');
    expect(source).toContain('appendMailboxLocked(ctx.stateRoot, ctx.teamId');
    expect(source).not.toMatch(/appendMailbox\(/);
  });

  it('撤回整文件改写使用锁内形态，旧名不得再导出', () => {
    const mailbox = readFileSync(join(SRC, 'core', 'mailbox.ts'), 'utf8');
    const relay = readFileSync(join(SRC, 'mcp', 'tools-relay.ts'), 'utf8');
    expect(mailbox).toContain('export async function deleteMailboxMessagesLocked(');
    expect(mailbox).not.toMatch(/export\s*\{\s*deleteMailboxMessagesLocked as deleteMailboxMessages\s*\}/);
    expect(mailbox).not.toContain(' as deleteMailboxMessages');
    expect(relay).toContain('deleteMailboxMessagesLocked(stateRoot');
    expect(relay).not.toContain('deleteMailboxMessages(stateRoot');
  });

  it('除 mailbox 实现外不得把整文件写或追加原语用在邮箱主文件；隔离区三处单独登记', () => {
    const violations: string[] = [];
    const forbidden = new Set([
      'appendJsonl', 'rewriteJsonl', 'writeFileAtomic', 'appendFile', 'writeFile',
      'writeFileSync', 'appendFileSync', 'createWriteStream',
    ]);
    for (const path of sourceFiles(SRC)) {
      const rel = relative(SRC, path).replaceAll('\\', '/');
      if (rel === 'core/mailbox.ts') continue;
      const text = readFileSync(path, 'utf8');
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      const mailboxVars = new Set<string>();
      const collectVars = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && node.initializer !== undefined
          && /\b(?:inboxFile|mailboxPath)\s*\(/.test(node.initializer.getText(source))) {
          mailboxVars.add(node.name.getText(source));
        }
        ts.forEachChild(node, collectVars);
      };
      collectVars(source);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && forbidden.has(node.expression.text)) {
          const args = node.arguments.map((arg) => arg.getText(source)).join(',');
          if (/\b(?:inboxFile|mailboxPath)\s*\(/.test(args)
            || [...mailboxVars].some((name) => new RegExp(`\\b${name}\\b`).test(args))) {
            violations.push(`${rel}: ${node.getText(source)}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(violations).toEqual([]);
    const held = [
      ['core/policy.ts', 1],
      ['mcp/guards.ts', 1],
      ['mcp/tools-relay.ts', 1],
    ] as const;
    for (const [rel, count] of held) {
      const text = readFileSync(join(SRC, rel), 'utf8');
      expect(text.match(/\bappendHeldMessage\s*\(/g) ?? []).toHaveLength(count);
    }
    expect(readFileSync(join(SRC, 'core', 'policy.ts'), 'utf8')).toMatch(/export async function appendHeldMessage\s*\(/);
  });
});
