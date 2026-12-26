/**
 * Windows 黑框防回归：用 TypeScript 语法树扫描 plugin/src 下全部 TypeScript与 scripts 下的 mjs。
 * 只把 -e/--eval/-p/--print 的脚本值或含 child_process 的文本/拼接结果当内联脚本；
 * 普通断言消息、日志模板与注释不因调用名样貌而被误报。
 * 已知限制：不做类型检查或作用域分析；同名 options 声明判定不一致时保守判失败。
 * options 来自函数返回值或跨文件导入时会报红；cp[methodName](…) 等动态属性调用、
 * 间接调用（回调/动态调用）可能被忽略；-e 后接函数返回值且脚本文本不含
 * child_process 时可能被忽略；复杂模板插值只做就近兜底；对象字面量重复写
 * windowsHide（如先 true 后 false）会按“存在 true”放过。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = PLUGIN_DIR;
const SCRIPTS_DIR = join(SRC_DIR, "..", "..", "scripts");
const MAX_EMBEDDED_DEPTH = 8;
const PROCESS_NAMES = new Set(["spawn", "execFile", "fork", "exec", "execSync", "spawnSync", "execFileSync"]);
const EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);
type Exemption = { file: string; anchor: string; depth?: number; reason: string };
type ProcessCall = { name: string; line: number; anchor: string; depth: number; fallback: boolean; route: string; reason?: string };
/** 旧两项豁免均已删除：capacity 变量可解析，session-start 长参数不再影响判定。 */
const EXEMPTIONS: readonly Exemption[] = [];
function isChildProcessModule(name: string): boolean {
  return name === "child_process" || name === "node:child_process";
}
function propertyNameText(name: ts.PropertyName | ts.BindingName | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    const expression = unwrapExpression(name.expression);
    if (ts.isIdentifier(expression) || ts.isStringLiteral(expression) || ts.isNumericLiteral(expression)) {
      return expression.text;
    }
    return undefined;
  }
  return undefined;
}
function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) || ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) current = current.expression;
  return current;
}
function isTrueExpression(expression: ts.Expression): boolean {
  return unwrapExpression(expression).kind === ts.SyntaxKind.TrueKeyword;
}
function rootIdentifier(expression: ts.Expression): ts.Identifier | undefined {
  let current = unwrapExpression(expression);
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    current = unwrapExpression(current.expression);
  }
  return ts.isIdentifier(current) ? current : undefined;
}
function isRequireChildProcess(expression: ts.Expression): boolean {
  const current = unwrapExpression(expression);
  return ts.isCallExpression(current) && ts.isIdentifier(current.expression) &&
    current.expression.text === "require" && current.arguments.length === 1 &&
    ts.isStringLiteral(current.arguments[0]!) && isChildProcessModule(current.arguments[0]!.text);
}
/** 展开在显式 true 之后时，只有空对象或自身明确 true 的对象才能证明不会覆盖。 */
function objectWindowsHideFailure(expression: ts.Expression | undefined): string | undefined {
  if (expression === undefined) return "windowsHide 不是 true";
  const object = unwrapExpression(expression);
  if (!ts.isObjectLiteralExpression(object)) return "windowsHide 不是 true";
  let explicitTrue = false;
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) {
      const operand = unwrapExpression(property.expression);
      const safe = ts.isObjectLiteralExpression(operand) &&
        (operand.properties.length === 0 || objectWindowsHideFailure(operand) === undefined);
      if (explicitTrue && !safe) return "展开可能覆盖 windowsHide";
    } else if (ts.isPropertyAssignment(property) && propertyNameText(property.name) === "windowsHide" &&
               isTrueExpression(property.initializer)) explicitTrue = true;
  }
  return explicitTrue ? undefined : "windowsHide 不是 true";
}
function collectBindings(sourceFile: ts.SourceFile): { aliases: Map<string, string>; namespaces: Set<string>; declarations: Map<string, ts.VariableDeclaration[]>; writes: Map<string, number[]> } {
  const aliases = new Map<string, string>();
  const namespaces = new Set<string>(["child_process", "cp"]);
  const declarations = new Map<string, ts.VariableDeclaration[]>();
  const writes = new Map<string, number[]>();
  const alias = (local: string, original: string): void => {
    if (PROCESS_NAMES.has(original)) aliases.set(local, original);
  };
  const addWrite = (identifier: ts.Identifier | undefined, position: number): void => {
    if (identifier === undefined) return;
    const positions = writes.get(identifier.text) ?? [];
    positions.push(position);
    writes.set(identifier.text, positions);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
        isChildProcessModule(node.moduleSpecifier.text)) {
      const clause = node.importClause;
      if (clause?.name !== undefined) namespaces.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          alias(element.name.text, propertyNameText(element.propertyName) ?? element.name.text);
        }
      }
    }
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name)) {
        const entries = declarations.get(node.name.text) ?? [];
        entries.push(node);
        declarations.set(node.name.text, entries);
        if (node.initializer !== undefined) {
          if (isRequireChildProcess(node.initializer)) namespaces.add(node.name.text);
          const initial = unwrapExpression(node.initializer);
          if (ts.isIdentifier(initial)) alias(node.name.text, aliases.get(initial.text) ?? initial.text);
        }
      } else if (ts.isObjectBindingPattern(node.name) && node.initializer !== undefined &&
                 isRequireChildProcess(node.initializer)) {
        for (const element of node.name.elements) {
          if (ts.isIdentifier(element.name)) {
            alias(element.name.text, propertyNameText(element.propertyName) ?? element.name.text);
          }
        }
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment) {
      addWrite(rootIdentifier(node.left), node.end);
      const left = unwrapExpression(node.left);
      const right = unwrapExpression(node.right);
      if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(left) &&
          ts.isIdentifier(right)) alias(left.text, aliases.get(right.text) ?? right.text);
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      addWrite(rootIdentifier(node.operand), node.end);
    }
    if (ts.isDeleteExpression(node)) addWrite(rootIdentifier(node.expression), node.end);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        ((node.expression.expression.text === "Object" && node.expression.name.text === "assign") ||
         (node.expression.expression.text === "Reflect" && node.expression.name.text === "set"))) {
      const target = node.expression.name.text === "set" ? node.arguments[1] : node.arguments[0];
      if (target !== undefined) addWrite(rootIdentifier(target), node.end);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { aliases, namespaces, declarations, writes };
}
function calledProcessName(
  expression: ts.Expression,
  aliases: Map<string, string>,
  namespaces: Set<string>,
): string | undefined {
  const current = unwrapExpression(expression);
  if (ts.isIdentifier(current)) {
    const name = aliases.get(current.text) ?? current.text;
    return PROCESS_NAMES.has(name) ? name : undefined;
  }
  if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    const name = ts.isPropertyAccessExpression(current)
      ? current.name.text
      : current.argumentExpression && ts.isStringLiteral(current.argumentExpression)
        ? current.argumentExpression.text
        : undefined;
    if (name === undefined || !PROCESS_NAMES.has(name)) return undefined;
    // RegExp.prototype.exec 等普通成员调用不是 child_process.exec。
    if (name === "exec") {
      const receiver = unwrapExpression(current.expression);
      if (!((ts.isIdentifier(receiver) && namespaces.has(receiver.text)) || isRequireChildProcess(receiver))) {
        return undefined;
      }
    }
    return name;
  }
  return undefined;
}
function optionsFailure(call: ts.CallExpression, declarations: Map<string, ts.VariableDeclaration[]>, writes: Map<string, number[]>): string | undefined {
  const candidates = call.arguments.map(unwrapExpression).filter(
    (argument) => ts.isObjectLiteralExpression(argument) || ts.isIdentifier(argument),
  );
  if (candidates.length === 0) return "没传 options";
  let failure = "windowsHide 不是 true";
  for (const candidate of candidates.reverse()) {
    if (ts.isObjectLiteralExpression(candidate)) {
      const result = objectWindowsHideFailure(candidate);
      if (result === undefined) return undefined;
      failure = result;
      continue;
    }
    const entries = (declarations.get(candidate.text) ?? []).filter((entry) => entry.getStart() < call.getStart());
    if (entries.length === 0) return "options 变量解析不到";
    const firstDeclaration = Math.min(...entries.map((entry) => entry.getStart()));
    if ((writes.get(candidate.text) ?? []).some((position) => position > firstDeclaration && position < call.getStart())) {
      return "windowsHide 不是 true（options 变量在调用前被改写）";
    }
    // 同名声明不做作用域区分；任一候选不成立即保守失败。
    failure = "windowsHide 不是 true";
    for (const entry of entries) {
      const result = objectWindowsHideFailure(entry.initializer);
      if (result !== undefined) { failure = result; break; }
    }
    if (failure === "windowsHide 不是 true" && entries.every((entry) => objectWindowsHideFailure(entry.initializer) === undefined)) return undefined;
  }
  return failure;
}
function sourceLocation(sourceFile: ts.SourceFile, source: string, position: number): { line: number; anchor: string } {
  const line = sourceFile.getLineAndCharacterOfPosition(position).line + 1;
  const starts = sourceFile.getLineStarts();
  const start = starts[line - 1]!;
  const end = line < starts.length ? starts[line]! : source.length;
  return { line, anchor: source.slice(start, end).replace(/\s/g, "").slice(0, 60) };
}
function callPattern(aliases: Map<string, string>, global = true): RegExp {
  const names = [...new Set([...PROCESS_NAMES, ...aliases.keys()])]
    .sort((a, b) => b.length - a.length).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`\\b(?:${names.join("|")})\\s*(?:<[^>]*>)?\\s*\\(`, global ? "g" : "");
}
function templateFallback(segment: string, aliases: Map<string, string>, namespaces: Set<string>): Array<{ name: string; index: number; hidden: boolean }> {
  const matches = [...segment.matchAll(callPattern(aliases))].filter((match) => {
    const before = segment.slice(0, match.index!);
    const member = /([A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*$/.exec(before);
    return member === null || namespaces.has(member[1]!);
  });
  return matches.map((match, index) => ({
    name: match[0].replace(/[\s(<].*$/, ""),
    index: match.index!,
    hidden: /\bwindowsHide\s*:\s*true\b/.test(
      segment.slice(match.index! + match[0].length, matches[index + 1]?.index ?? segment.length)),
  }));
}
function literalPart(node: ts.Node): string | undefined {
  const current = ts.isExpression(node) ? unwrapExpression(node) : node;
  if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) return current.text;
  if (ts.isTemplateExpression(current)) return current.head.text + current.templateSpans.map(
    (span, index) => `__xc_interpolation_${index}__${span.literal.text}`).join("");
  return undefined;
}
function plusParts(node: ts.Expression): string[] {
  const current = unwrapExpression(node);
  if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return [...plusParts(current.left), ...plusParts(current.right)];
  }
  return [literalPart(current) ?? "__xc_nonliteral__"];
}
function reconstruction(node: ts.Node): { root: ts.Node; text: string } | undefined {
  let current = node;
  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
  const parent = current.parent;
  if (ts.isArrayLiteralExpression(parent) && ts.isPropertyAccessExpression(parent.parent) &&
      parent.parent.name.text === "join" && ts.isCallExpression(parent.parent.parent)) {
    const call = parent.parent.parent;
    const separator = call.arguments[0] && ts.isStringLiteral(call.arguments[0]) ? call.arguments[0].text : ",";
    return { root: call, text: parent.elements.map((element) => literalPart(element) ?? "__xc_nonliteral__").join(separator) };
  }
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    let root: ts.Expression = parent;
    while (ts.isBinaryExpression(root.parent) && root.parent.operatorToken.kind === ts.SyntaxKind.PlusToken) root = root.parent;
    return { root, text: plusParts(root).join("") };
  }
  return undefined;
}
type ResolvedScript = { text: string; route: string; covered: Set<ts.Node>; template?: ts.TemplateExpression };
function resolveScript(
  node: ts.Node,
  declarations: Map<string, ts.VariableDeclaration[]>,
  seen = new Set<ts.Node>(),
): ResolvedScript | undefined {
  const current = ts.isExpression(node) ? unwrapExpression(node) : node;
  if (seen.has(current)) return undefined;
  seen.add(current);
  const covered = new Set<ts.Node>();
  if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) {
    covered.add(current);
    return { text: current.text, route: "直接解析", covered };
  }
  if (ts.isTemplateExpression(current)) {
    covered.add(current);
    return { text: literalPart(current)!, route: "直接解析", covered, template: current };
  }
  if (ts.isIdentifier(current)) {
    const declaration = (declarations.get(current.text) ?? []).filter((entry) => entry.getStart() < current.getStart()).at(-1);
    return declaration?.initializer === undefined ? undefined : resolveScript(declaration.initializer, declarations, seen);
  }
  let parts: Array<ResolvedScript | undefined>;
  let separator = "";
  let array: ts.ArrayLiteralExpression | undefined;
  if (ts.isArrayLiteralExpression(current)) array = current;
  else if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression) &&
           current.expression.name.text === "join" && ts.isArrayLiteralExpression(current.expression.expression)) {
    array = current.expression.expression;
    const separatorArgument = current.arguments[0];
    separator = separatorArgument && ts.isStringLiteral(separatorArgument) ? separatorArgument.text : ",";
  }
  if (array !== undefined) parts = array.elements.map((element) => resolveScript(element, declarations, seen));
  else if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    parts = [resolveScript(current.left, declarations, seen), resolveScript(current.right, declarations, seen)];
  } else return undefined;
  for (const part of parts) for (const literal of part?.covered ?? []) covered.add(literal);
  return { text: parts.map((part) => part?.text ?? "__xc_nonliteral__").join(separator), route: "拼接解析", covered };
}
function parseDiagnostics(sourceFile: ts.SourceFile): readonly ts.Diagnostic[] {
  return (sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
}
/** 纯函数：真实扫描与表驱动自测共用；字符串按 TS 已反转义的 text 递归解析为 JS。 */
function analyzeProcessSpawns(source: string, fileName: string): ProcessCall[] {
  const calls: ProcessCall[] = [];
  const ancestors = new Set<string>();
  const scan = (text: string, depth: number, originLine?: number, route = "直接解析", mustParse = false): boolean => {
    if (depth > MAX_EMBEDDED_DEPTH || ancestors.has(text)) return true;
    const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true,
      depth === 0 ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    if (mustParse && parseDiagnostics(sourceFile).length > 0) return false;
    ancestors.add(text);
    const { aliases, namespaces, declarations, writes } = collectBindings(sourceFile);
    const evalCovered = new Set<ts.Node>();
    const rebuiltResults = new Map<ts.Node, boolean>();
    const fallback = (value: string, location: { line: number }): void => {
      const displayLine = depth === 0 ? location.line : originLine ?? location.line;
      for (const match of templateFallback(value, aliases, namespaces)) {
        const segmentSource = ts.createSourceFile(fileName, value, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        calls.push({
          name: match.name, line: displayLine, anchor: sourceLocation(segmentSource, value, match.index).anchor,
          depth: depth + 1, fallback: true, route: "就近兜底",
          reason: match.hidden ? undefined : "兜底判定：同一调用至下一调用/字面量末尾之前没有 windowsHide: true",
        });
      }
    };
    const runText = (value: string, location: { line: number }, route: string): void => {
      const displayLine = depth === 0 ? location.line : originLine ?? location.line;
      if (!scan(value, depth + 1, displayLine, route, true)) fallback(value, location);
    };
    const candidate = (value: string, node: ts.Node, location: { line: number }): void => {
      const displayLine = depth === 0 ? location.line : originLine ?? location.line;
      if (scan(value, depth + 1, displayLine, "直接解析", true)) return;
      const rebuilt = reconstruction(node);
      if (rebuilt !== undefined) {
        let parsed = rebuiltResults.get(rebuilt.root);
        if (parsed === undefined) {
          parsed = scan(rebuilt.text, depth + 1, displayLine, "拼接解析", true);
          rebuiltResults.set(rebuilt.root, parsed);
        }
        if (parsed) return;
      }
      fallback(value, location);
    };
    const runResolved = (resolved: ResolvedScript, location: { line: number }): void => {
      for (const literal of resolved.covered) evalCovered.add(literal);
      if (resolved.template !== undefined) {
        for (const segment of [resolved.template.head, ...resolved.template.templateSpans.map((span) => span.literal)]) {
          candidate(segment.text, segment, location);
        }
      } else runText(resolved.text, location, resolved.route);
    };
    const recognized: ts.CallExpression[] = [];
    const recognize = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && calledProcessName(node.expression, aliases, namespaces) !== undefined) recognized.push(node);
      ts.forEachChild(node, recognize);
    };
    recognize(sourceFile);
    for (const call of recognized) {
      const location = sourceLocation(sourceFile, text, call.getStart(sourceFile));
      calls.push({
        name: calledProcessName(call.expression, aliases, namespaces)!,
        line: depth === 0 ? location.line : originLine ?? location.line,
        anchor: location.anchor, depth, fallback: false, route,
        reason: optionsFailure(call, declarations, writes),
      });
      const inspectEvalPairs = (elements: readonly ts.Expression[]): void => {
        for (let index = 1; index < elements.length; index += 1) {
          const flag = unwrapExpression(elements[index - 1]!);
          if (!ts.isStringLiteral(flag) || !EVAL_FLAGS.has(flag.text)) continue;
          const argument = elements[index]!;
          const resolved = resolveScript(argument, declarations);
          if (resolved !== undefined) runResolved(resolved, sourceLocation(sourceFile, text, argument.getStart(sourceFile)));
        }
      };
      const argumentArray = (node: ts.Expression): readonly ts.Expression[] | undefined => {
        const current = unwrapExpression(node);
        if (ts.isArrayLiteralExpression(current)) return current.elements;
        if (!ts.isIdentifier(current)) return undefined;
        const declaration = (declarations.get(current.text) ?? []).filter((entry) => entry.getStart() < current.getStart()).at(-1);
        return declaration?.initializer === undefined ? undefined : argumentArray(declaration.initializer);
      };
      inspectEvalPairs(call.arguments);
      for (const argument of call.arguments) {
        const elements = argumentArray(argument);
        if (elements !== undefined) inspectEvalPairs(elements);
      }
    }
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (evalCovered.has(node)) return;
        const location = sourceLocation(sourceFile, text, node.getStart(sourceFile));
        if (node.text.includes("child_process")) candidate(node.text, node, location);
        else {
          const rebuilt = reconstruction(node);
          if (rebuilt?.text.includes("child_process")) {
            let parsed = rebuiltResults.get(rebuilt.root);
            if (parsed === undefined) {
              const displayLine = depth === 0 ? location.line : originLine ?? location.line;
              parsed = scan(rebuilt.text, depth + 1, displayLine, "拼接解析", true);
              rebuiltResults.set(rebuilt.root, parsed);
            }
            if (!parsed) fallback(node.text, location);
          }
        }
      } else if (ts.isTemplateExpression(node) && !evalCovered.has(node)) {
        const templateText = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("");
        if (templateText.includes("child_process")) {
          const location = sourceLocation(sourceFile, text, node.getStart(sourceFile));
          for (const segment of [node.head, ...node.templateSpans.map((span) => span.literal)]) candidate(segment.text, segment, location);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    ancestors.delete(text);
    return true;
  };
  scan(source, 0);
  return calls;
}
function auditSource(
  source: string,
  fileName: string,
  exemptions: readonly Exemption[] = [],
): { violations: string[]; matchedExemptions: Set<string>; checkedCalls: number } {
  const violations: string[] = [];
  const matchedExemptions = new Set<string>();
  const calls = analyzeProcessSpawns(source, fileName);
  for (const call of calls) {
    if (call.reason === undefined) continue;
    const exemption = exemptions.find((entry) => entry.file === fileName && entry.anchor === call.anchor &&
      (entry.depth ?? 0) === call.depth);
    if (exemption !== undefined) {
      matchedExemptions.add(`${exemption.file}:${exemption.depth ?? 0}:${exemption.anchor}`);
      continue;
    }
    const nested = call.depth > 0 ? `（内嵌脚本第 ${call.depth} 层）` : "";
    violations.push(`${fileName}:${call.line}${nested} ${call.name}：${call.reason}（${call.route}）`);
  }
  return { violations, matchedExemptions, checkedCalls: calls.length };
}
function collectTsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return collectTsFiles(path);
    return entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".mjs")) ? [path] : [];
  });
}
const CALL = Object.fromEntries([...PROCESS_NAMES].map((name) => [name, `${name}${"("}`])) as Record<string, string>;
const fixture = (...parts: string[]): string => parts.join("");
const CP_REQUIRE = "require('child_process')";
const PASSING_SNIPPETS = [
  ["裸 spawn 对象 options", fixture(CALL.spawn, 'process.execPath, ["-e", code], { windowsHide: true });')],
  ["child_process 属性调用", fixture('child_process.', CALL.spawn, 'process.execPath, [], { windowsHide: true });')],
  ["字符串元素访问", 'cp["spawn"](process.execPath, [], { windowsHide: true });'],
  ["带类型参数", fixture("spawn", '<ChildProcessWithoutNullStreams>(process.execPath, [], { windowsHide: true });')],
  ["import 改名", 'import { spawn as sp } from "node:child_process";\nsp(process.execPath, [], { windowsHide: true });'],
  ["require 解构改名", fixture('const { spawn: sp } = ', CP_REQUIRE, ';\nsp(process.execPath, [], { windowsHide: true });')],
  ["调用前 options 变量", fixture('const opts = { stdio: "ignore", windowsHide: true };\n', CALL.spawn, 'process.execPath, [], opts);')],
  ["计算属性名", fixture(CALL.spawn, 'process.execPath, [], { ["windowsHide"]: true });')],
  ["括号与 satisfies", fixture(CALL.spawn, 'process.execPath, [], ({ windowsHide: true } as const satisfies SpawnOptions));')],
  ["类型断言", fixture(CALL.spawn, 'process.execPath, [], (<const>{ windowsHide: true }));')],
  ["空展开不覆盖", fixture(CALL.spawn, 'process.execPath, [], { windowsHide: true, ...{} });')],
  ["展开在显式 true 前", fixture(CALL.spawn, 'process.execPath, [], { ...{ stdio: "ignore" }, windowsHide: true });')],
  ["赋值别名", fixture('const s = spawn;\ns(process.execPath, [], { windowsHide: true });')],
] as const;
const FAILING_SNIPPETS = [
  ["裸 spawn 没 options", fixture(CALL.spawn, 'process.execPath, []);')],
  ["windowsHide 为 false", fixture(CALL.spawn, 'process.execPath, [], { windowsHide: false });')],
  ["相邻调用不能借用 options", fixture(CALL.spawn, 'process.execPath, []);\n', CALL.spawn, 'process.execPath, [], { windowsHide: true });')],
  ["options 变量不含 windowsHide", fixture('const opts = { stdio: "ignore" };\n', CALL.spawn, 'process.execPath, [], opts);')],
  ["options 调用前被改写", fixture('const opts = { windowsHide: true };\nopts.windowsHide = false;\n', CALL.spawn, 'process.execPath, [], opts);')],
  ["同名声明结果冲突", fixture('const opts = { windowsHide: true };\n{ const opts = { stdio: "ignore" }; ', CALL.spawn, 'process.execPath, [], opts); }')],
  ["false 展开可能覆盖", fixture(CALL.spawn, 'process.execPath, [], { windowsHide: true, ...{ windowsHide: false } });')],
  ["标识符展开可能覆盖", fixture(CALL.spawn, 'process.execPath, [], { windowsHide: true, ...opts });')],
  ["元素访问没 options", 'cp["spawn"](process.execPath, []);'],
  ["带类型参数没 options", fixture("spawn", '<ChildProcessWithoutNullStreams>(process.execPath, []);')],
  ["execFileSync 没 options", fixture(CALL.execFileSync, 'process.execPath, []);')],
  ["spawnSync 没 options", fixture(CALL.spawnSync, 'process.execPath, []);')],
  ["fork 没 options", fixture(CALL.fork, 'modulePath);')],
  ["exec 没 options", fixture(CALL.exec, 'command);')],
  ["execFile 没 options", fixture(CALL.execFile, 'process.execPath, []);')],
] as const;
const NESTED_PASSING_SNIPPETS = [
  ["内嵌脚本有 windowsHide", fixture(CALL.spawn, 'process.execPath, ["-e", "const {spawn}=', CP_REQUIRE, ';', CALL.spawn, 'process.execPath,[],{windowsHide:true});"], { windowsHide: true });')],
  ["两层嵌套", fixture(CALL.spawn, 'process.execPath, ["-e", "', CALL.spawn, 'process.execPath,[\\"-e\\",\\"', CALL.spawn, 'process.execPath,[],{windowsHide:true})\\"],{windowsHide:true})"], { windowsHide: true });')],
  ["插值模板兜底通过", fixture(CALL.spawn, 'process.execPath, ["-e", `const {spawn}=', CP_REQUIRE, ';', CALL.spawn, 'process.execPath,[],{windowsHide:true,cwd:${cwd}});`], { windowsHide: true });')],
  ["数组 join 拼接通过", fixture('const script = ["const {spawn}=', CP_REQUIRE, ';", "const c=', CALL.spawn, 'process.execPath, [], ", "{windowsHide:true});"].join("");')],
  ["加号拼接通过", fixture('const script = "const {spawn}=" + "', CP_REQUIRE, '" + ";const c=" + "', CALL.spawn, 'process.execPath, [], " + "{windowsHide:true});";')],
  ["多行数组合并", fixture('const script = ["const {spawn}=', CP_REQUIRE, ';", "const c=', CALL.spawn, 'process.execPath, [], {", "windowsHide:true});"].join("\\n");')],
  ["node:child_process 触发", fixture('const script = "const {spawn}=require(\\"node:child_process\\");', CALL.spawn, 'process.execPath,[],{windowsHide:true});";')],
] as const;
const NESTED_FAILING_SNIPPETS = [
  ["内嵌脚本缺 windowsHide", fixture(CALL.spawn, 'process.execPath, ["-e", "const {spawn}=', CP_REQUIRE, ';', CALL.spawn, 'process.execPath,[]);"], { windowsHide: true });')],
  ["-e 直接脚本无 child_process", fixture(CALL.spawn, 'process.execPath, ["-e", "', CALL.spawn, 'process.execPath,[]);"], { windowsHide: true });')],
  ["插值模板兜底失败", fixture(CALL.spawn, 'process.execPath, ["-e", `const {spawn}=', CP_REQUIRE, ';', CALL.spawn, 'process.execPath,[],{cwd:${cwd}});`], { windowsHide: true });')],
  ["数组 join 拼接失败", fixture('const script = ["const {spawn}=', CP_REQUIRE, ';", "const c=', CALL.spawn, 'process.execPath, [], ", "{stdio:\\"ignore\\"});"].join("");')],
  ["加号拼接失败", fixture('const script = "const {spawn}=" + "', CP_REQUIRE, '" + ";const c=" + "', CALL.spawn, 'process.execPath, [], " + "{stdio:\\"ignore\\"});";')],
] as const;
const IGNORED_SNIPPETS = [
  ["普通断言字符串", fixture('const message = "', CALL.spawn, 'process.execPath, [])";')],
  ["日志模板字符串", fixture('const message = `log: ', CALL.spawn, 'process.execPath, []) ${detail}`;')],
  ["注释", fixture('// ', CALL.spawn, 'process.execPath, []);\n/* ', CALL.fork, 'modulePath); */')],
  ["无关调用名", "regex.exec(input);\nconsole.log(message);\nworker.postMessage(data);"],
] as const;
describe("Windows 测试子进程窗口隐藏", () => {
  it.each(PASSING_SNIPPETS)("应通过：%s", (_label, source) => {
    const calls = analyzeProcessSpawns(source, "fixture.ts");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.reason).toBeUndefined();
  });
  it.each(FAILING_SNIPPETS)("应报错：%s", (label, source) => {
    const calls = analyzeProcessSpawns(source, "fixture.ts");
    expect(calls).toHaveLength(label === "相邻调用不能借用 options" ? 2 : 1);
    expect(calls[0]?.reason).toBeDefined();
    if (label === "相邻调用不能借用 options") expect(calls[1]?.reason).toBeUndefined();
  });
  it.each(NESTED_PASSING_SNIPPETS)("应通过：%s", (label, source) => {
    expect(auditSource(source, "fixture.ts").violations).toEqual([]);
    if (/join|加号/.test(label)) expect(analyzeProcessSpawns(source, "fixture.ts").some((call) => call.route === "拼接解析")).toBe(true);
  });
  it.each(NESTED_FAILING_SNIPPETS)("应报错：%s", (label, source) => {
    const { violations } = auditSource(source, "fixture.ts");
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("fixture.ts:1（内嵌脚本第 1 层）");
    if (/join|加号/.test(label)) expect(violations[0]).toContain("拼接解析");
    if (label === "插值模板兜底失败") expect(violations[0]).toContain("就近兜底");
  });
  it.each(IGNORED_SNIPPETS)("不应误报：%s", (_label, source) => {
    expect(analyzeProcessSpawns(source, "fixture.ts")).toEqual([]);
  });
  it("找不到调用的豁免必须失败", () => {
    const result = auditSource(fixture(CALL.spawn, 'process.execPath, []);'), "fixture.ts", [
      { file: "fixture.ts", anchor: fixture("constold=", CALL.spawn), reason: "过期豁免" },
    ]);
    expect(result.matchedExemptions.size).toBe(0);
    expect(result.violations).toHaveLength(1);
  });
  it("豁免支持内嵌脚本位置", () => {
    const source = NESTED_FAILING_SNIPPETS[0][1];
    const inner = analyzeProcessSpawns(source, "fixture.ts").find((call) => call.depth === 1)!;
    const result = auditSource(source, "fixture.ts", [{ file: "fixture.ts", anchor: inner.anchor, depth: 1, reason: "测试豁免" }]);
    expect(result.violations).toEqual([]);
    expect(result.matchedExemptions.size).toBe(1);
  });
  it("现仓三处内嵌脚本分别按 eval 参数与 child_process 文本覆盖", () => {
    const wakeFile = "engine/wake-v099-steer-tree.test.ts";
    const wake = readFileSync(join(SRC_DIR, wakeFile), "utf8");
    const wakeTargets = analyzeProcessSpawns(wake, wakeFile)
      .filter((call) => call.depth === 1 && call.route === "拼接解析");
    expect(wakeTargets).toHaveLength(2);
    expect(wakeTargets.every((call) => call.reason === undefined)).toBe(true);
    const resumeFile = "engine/resume-cli.test.ts";
    const resume = readFileSync(join(SRC_DIR, resumeFile), "utf8");
    const resumeTargets = analyzeProcessSpawns(resume, resumeFile)
      .filter((call) => call.depth === 1 && call.route === "拼接解析");
    expect(resumeTargets).toHaveLength(1);
    expect(resumeTargets[0]?.reason).toBeUndefined();
  });
  it("scripts 下的 pack-release.mjs 进程调用均隐藏窗口", () => {
    const files = collectTsFiles(SCRIPTS_DIR);
    expect(files.some((file) => file.endsWith("pack-release.mjs"))).toBe(true);
    const file = join(SCRIPTS_DIR, "pack-release.mjs");
    const calls = analyzeProcessSpawns(readFileSync(file, "utf8"), "scripts/pack-release.mjs")
      .filter((call) => call.name === "spawn" || call.name === "spawnSync");
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((call) => call.reason !== undefined).map((call) => call.anchor)).toEqual([]);
  });
  it("所有进程创建调用（含测试与内嵌脚本）都带 windowsHide:true", { timeout: 30_000 }, () => {
    const violations: string[] = [];
    const matchedExemptions = new Set<string>();
    let checkedCalls = 0;
    for (const [baseDir, files] of [[SRC_DIR, collectTsFiles(SRC_DIR)], [SCRIPTS_DIR, collectTsFiles(SCRIPTS_DIR)]] as const) {
      for (const file of files.sort()) {
        const source = readFileSync(file, "utf8");
        const rel = relative(PLUGIN_DIR, file).replaceAll("\\", "/");
        const result = auditSource(source, rel, EXEMPTIONS);
        checkedCalls += result.checkedCalls;
        violations.push(...result.violations);
        for (const key of result.matchedExemptions) matchedExemptions.add(key);
      }
    }
    const staleExemptions = EXEMPTIONS.filter((entry) => !matchedExemptions.has(`${entry.file}:${entry.depth ?? 0}:${entry.anchor}`));
    expect(checkedCalls).toBeGreaterThan(0);
    expect(staleExemptions, `以下豁免已过期或不再需要：\n${JSON.stringify(staleExemptions, null, 2)}`).toEqual([]);
    expect(violations, `以下进程创建点会弹 Windows 黑框：\n${violations.join("\n")}`).toEqual([]);
  });
});
