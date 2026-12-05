/**
 * Peer 根隔离守卫：第一道防线是 vitest 配置的全局 XC_MESSAGING_DIR；本文件用 TypeScript
 * AST 扫描 plugin/src 下全部测试文件，作为逐文件钉根的第二道防线。
 * 会触达 peer 注册表的文件必须显式设置 XC_MESSAGING_DIR，或整体 mock peer 根模块；
 * 只测根解析/显式注入临时根的用例走带理由的豁免清单，避免把参数化隔离误报为漏写。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import vitestConfig from "../../vitest.config.js";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const PEER_CALLS = new Set([
  "createToolCore",
  "withTaskEdges",
  "startStaleSweeper",
  "scanPeers",
  "registerPeer",
  "xc_register",
]);
const ROOT_MODULES = new Set(["peerdir", "peerregistry"]);
type Exemption = { file: string; reason: string };
type Violation = { file: string; line: number; call: string };
const EXEMPTIONS: readonly Exemption[] = [
  {
    file: "core/peerdir-v099-v09814-source.test.ts",
    reason: "被测对象就是 peer 根来源解析；peerRootFromEnv 已 mock，其余路径由参数注入，不读写真实目录。",
  },
  {
    file: "core/peerregistry.test.ts",
    reason: "被测对象就是注册表 IO；scanPeers 的根目录均由测试创建的临时 dir 显式注入。",
  },
];

function callName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)) {
    return expression.argumentExpression.text;
  }
  return undefined;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  return current;
}

function objectHasPeerMethod(expression: ts.Expression | undefined): boolean {
  if (expression === undefined) return false;
  const object = unwrap(expression);
  return ts.isObjectLiteralExpression(object) && object.properties.some((property) => {
    const name = ts.isPropertyAssignment(property) || ts.isMethodDeclaration(property)
      ? property.name.getText().replace(/["']/g, "")
      : ts.isShorthandPropertyAssignment(property) ? property.name.text : "";
    return PEER_CALLS.has(name);
  });
}

/** 识别 fakeCore()/withPeerDrain(fakeCore()) 一类纯桩，避免把桩方法调用当成真实注册。 */
function isStubCall(expression: ts.Expression, declarations: Map<string, ts.VariableDeclaration[]>, functions: Map<string, ts.FunctionDeclaration>): boolean {
  const current = unwrap(expression);
  if (objectHasPeerMethod(current)) return true;
  if (ts.isIdentifier(current)) {
    const declaration = declarations.get(current.text)?.at(-1);
    return declaration?.initializer !== undefined && isStubCall(declaration.initializer, declarations, functions);
  }
  if (ts.isCallExpression(current)) {
    if (current.arguments.length > 0 && isStubCall(current.arguments[0]!, declarations, functions)) return true;
    if (ts.isIdentifier(current.expression)) {
      const fn = functions.get(current.expression.text);
      if (fn?.body !== undefined && ts.isBlock(fn.body)) {
        const returned = fn.body.statements.find(ts.isReturnStatement);
        return returned?.expression !== undefined && isStubCall(returned.expression, declarations, functions);
      }
    }
  }
  return false;
}

function analyze(source: string, file: string): Violation[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: Violation[] = [];
  const declarations = new Map<string, ts.VariableDeclaration[]>();
  const functions = new Map<string, ts.FunctionDeclaration>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const entries = declarations.get(node.name.text) ?? [];
      entries.push(node);
      declarations.set(node.name.text, entries);
    }
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) functions.set(node.name.text, node);
    ts.forEachChild(node, collect);
  };
  collect(sourceFile);
  let pinned = false;
  let mocked = false;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === "XC_MESSAGING_DIR") pinned = true;
    if (ts.isCallExpression(node)) {
      const name = callName(node.expression);
      const stubbed = name !== undefined && PEER_CALLS.has(name) &&
        (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression)) &&
        isStubCall(node.expression.expression, declarations, functions);
      if (name !== undefined && PEER_CALLS.has(name) && !stubbed) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        violations.push({ file, line, call: name });
      }
      if (name === "mock" && ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "vi" &&
          node.arguments[0] !== undefined && ts.isStringLiteral(node.arguments[0])) {
        const moduleName = node.arguments[0].text.replace(/\.js$/, "").split("/").at(-1)!;
        if (ROOT_MODULES.has(moduleName)) mocked = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return pinned || mocked ? [] : violations;
}

function collectTestFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return collectTestFiles(path);
    return entry.isFile() && entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

describe("测试 peer 根隔离", () => {
  it("vitest 配置声明并注入全局 peer 根 TEMP 兜底", () => {
    const configured = vitestConfig.test?.env?.XC_MESSAGING_DIR;
    expect(configured, "vitest.config.ts 的 test.env 必须设置 XC_MESSAGING_DIR").toEqual(expect.any(String));
    for (const value of [configured, process.env.XC_MESSAGING_DIR]) {
      expect(value, "配置声明与 worker 的 process.env 都必须有全局兜底").toEqual(expect.any(String));
      const fromTmp = relative(tmpdir(), value!);
      expect(fromTmp, "peer 根必须位于系统 TEMP 之下").toMatch(/^xc-vitest-peers-\d+$/);
    }
  });

  it("测试 worker 不继承宿主注入的工作区与会话环境变量", () => {
    for (const key of ["ZCODE_PROJECT_DIR", "CLAUDE_PROJECT_DIR", "CLAUDE_SESSION_ID"]) {
      expect(process.env[key], `${key} 必须由 setupFiles 从测试 worker 环境删除`).toBeUndefined();
    }
  });

  it.each([
    ["createToolCore({ stateRoot, env: {} })", "createToolCore"],
    ["core.xc_register({})", "xc_register"],
    ["scanPeers(root)", "scanPeers"],
  ])("缺少钉根时报告调用位置：%s", (source, call) => {
    expect(analyze(source, "fixture.test.ts")).toEqual([{ file: "fixture.test.ts", line: 1, call }]);
  });

  it("XC_MESSAGING_DIR 或 peer 模块 mock 均可隔离", () => {
    expect(analyze('createToolCore({ env: { XC_MESSAGING_DIR: peerRoot } })', "fixture.test.ts")).toEqual([]);
    expect(analyze('vi.mock("./peerdir.js");\nregisterPeer(root, record);', "fixture.test.ts")).toEqual([]);
  });

  it("假 ToolCore 上的同名方法不是真实注册调用", () => {
    const source = [
      "function fakeCore() { return { xc_register: async () => ({}) }; }",
      'const core = withPeerDrain(fakeCore(), {});',
      'core.xc_register({});',
    ].join("\n");
    expect(analyze(source, "fixture.test.ts")).toEqual([]);
  });

  it("所有触达 peer 目录的测试都显式钉根或豁免", () => {
    const violations: string[] = [];
    let scannedFiles = 0;
    for (const file of collectTestFiles(SRC_DIR).sort()) {
      scannedFiles += 1;
      const rel = relative(SRC_DIR, file).replaceAll("\\", "/");
      const result = analyze(readFileSync(file, "utf8"), rel);
      if (result.length === 0) continue;
      if (EXEMPTIONS.some((entry) => entry.file === rel)) continue;
      violations.push(...result.map((entry) => `${entry.file}:${entry.line} ${entry.call}`));
    }
    expect(scannedFiles, "应扫描到测试文件").toBeGreaterThan(0);
    expect(violations, `以下测试触达 peer 目录但未钉到临时根：\n${violations.join("\n")}`).toEqual([]);
  });
});
