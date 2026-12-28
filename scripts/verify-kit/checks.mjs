import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG, NODE, codeMask, lineOf, parseVitest, readJson, result, run, sourceFiles, testCommand, text, textualFiles } from './lib.mjs';
function evidenceOf(...items) { return { checks: items.filter(Boolean) }; }
export function checkA00(root, options) {
  if (options.skipTests) return result('A00', 'unverified', 'A00 被 --skip-tests 关闭');
  const checks = [];
  const typecheck = run(NODE, [join(root, 'plugin/node_modules/typescript/bin/tsc'), '-p', join(root, 'plugin/tsconfig.json'), '--noEmit'], { cwd: join(root, 'plugin') }); checks.push({ label: 'typecheck', ...typecheck.evidence });
  const output = join(options.tempDir, 'a00-tests.json');
  const [command, args, cwd] = testCommand(root, [], output);
  const tests = run(command, args, { cwd }); checks.push({ label: 'full-tests-retry-0', ...tests.evidence, report: output });
  const parsed = parseVitest(output);
  const failedTests = [...parsed.byFile.entries()].flatMap(([file, value]) => value.failed.map((test) => ({ file, test })));
  const ok = typecheck.status === 0 && tests.status === 0;
  return result('A00', ok ? 'pass' : 'fail', ok ? '类型检查与全量测试通过' : '类型检查或全量测试失败', evidenceOf(...checks, { failedTests, totalTests: parsed.numTotalTests }));
}
export function sourceToolNames(root) {
  const mcp = join(root, 'plugin/src/mcp');
  const names = [];
  for (const entry of readdirSync(mcp)) {
    if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
    const raw = readFileSync(join(mcp, entry), 'utf8');
    const tokens = raw.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\s\S]/g) ?? [];
    let masked = '';
    for (const token of tokens) {
      if (token.startsWith('//') || token.startsWith('/*')) masked += token.replace(/[^\n]/g, ' ');
      else if (/^["'`]/.test(token) && !/\b(?:server\.tool|reg)\s*\(\s*$/.test(masked)) masked += token.replace(/[^\n]/g, ' ');
      else masked += token;
    }
    for (const match of masked.matchAll(/\b(?:server\.tool|reg)\s*\(\s*"([^"]+)"/g)) names.push(match[1]);
  }
  return [...new Set(names)].sort();
}
export async function checkA15(root, build) {
  let tools = [];
  let source = [];
  const checks = [];
  let status = 'pass';
  let summary = '';
  try {
    source = sourceToolNames(root);
    const built = await build(root, 'A15');
    tools = built.tools.map((tool) => tool.name).sort();
    checks.push(...built.evidence);
    const missing = source.filter((name) => !tools.includes(name));
    const extra = tools.filter((name) => !source.includes(name));
    if (missing.length || extra.length || !tools.length) status = 'fail';
    summary = status === 'fail' ? `tools/list 与源码注册不一致：缺失 ${missing.join('、') || '无'}；额外 ${extra.join('、') || '无'}` : `tools/list 与源码注册一致（${tools.length} 个工具）`;
    return result('A15', status, summary, { source, tools, missing, extra, checks });
  } catch (error) {
    return result('A15', 'fail', `无法完成真实 tools/list 对拍：${String(error)}`, { source, tools, checks });
  }
}
export function flattenSchemas(schemas, prefix = '', required = [], out = new Map()) {
  const visit = (schema, path, isRequired) => {
    if (!schema || typeof schema !== 'object') return;
    out.set(path, { ...schema, required: isRequired });
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      visit(child, path ? `${path}.${name}` : name, (schema.required ?? []).includes(name));
    }
    if (Array.isArray(schema.items)) {
      for (const [index, child] of schema.items.entries()) visit(child, `${path}[${index}]`, false);
    } else if (schema.items) visit(schema.items, `${path}[]`, false);
  };
  for (const [name, schema] of Object.entries(schemas ?? {})) visit(schema, prefix ? `${prefix}.${name}` : name, required.includes(name));
  return out;
}
/** 字符串或排序后的字符串数组；任一侧无 type 时不比较。 */
const normalizedType = (field) => {
  const value = field?.type;
  return typeof value === 'string' || Array.isArray(value) && value.every((item) => typeof item === 'string') ? JSON.stringify(Array.isArray(value) ? [...value].sort() : value) : null;
};
/** 纯 schema 对拍，便于不构建直接验证兼容方向。 */
export function compareSchemas(currentTools, baseTools) {
  const current = new Map(currentTools.map((t) => [t.name, t.inputSchema]));
  const old = new Map(baseTools.map((t) => [t.name, t.inputSchema]));
  const failures = [], requiredAdditions = [], optionalAdditions = [];
  for (const [tool, schema] of old) {
    if (!current.has(tool)) { failures.push(`${tool}: 工具被删除`); continue; }
    const oldFields = flattenSchemas(schema?.properties, '', schema?.required ?? []);
    const newFields = flattenSchemas(current.get(tool)?.properties, '', current.get(tool)?.required ?? []);
    for (const [path, oldField] of oldFields) {
      const newField = newFields.get(path);
      if (!newField) { failures.push(`${tool}.${path}: 参数被删除`); continue; }
      if (newField.required !== oldField.required) failures.push(`${tool}.${path}: 由${oldField.required ? '必填' : '可选'}改为${newField.required ? '必填' : '可选'}`);
      const oldType = normalizedType(oldField), newType = normalizedType(newField);
      if (oldType !== null && newType !== null && oldType !== newType) failures.push(`${tool}.${path}: 类型由 ${oldField.type} 改为 ${newField.type}`);
      if (Array.isArray(oldField.enum)) {
        const values = new Set(Array.isArray(newField.enum) ? newField.enum : []);
        for (const value of oldField.enum) if (!values.has(value)) failures.push(`${tool}.${path}: 枚举值被收窄或删除 ${JSON.stringify(value)}`);
      }
    }
    for (const [path, field] of newFields) if (!oldFields.has(path)) (field.required ? requiredAdditions : optionalAdditions).push(`${tool}.${path}`);
  }
  for (const tool of current.keys()) if (!old.has(tool)) optionalAdditions.push(`${tool}: 工具新增`);
  return { status: failures.length || requiredAdditions.length ? 'fail' : 'pass', failures, requiredAdditions, optionalAdditions };
}
export async function checkA16(root, base, build) {
  if (!base) return result('A16', 'unverified', '未提供 --base，无法对拍 schema');
  try {
    const [currentBuilt, baseBuilt] = await Promise.all([build(root, 'A16-current'), build(base, 'A16-base')]);
    const compared = compareSchemas(currentBuilt.tools, baseBuilt.tools);
    const failures = [...compared.failures, ...compared.requiredAdditions.map((path) => `${path}: 新增必填参数`)];
    return result('A16', failures.length ? 'fail' : 'pass', failures.length ? `schema 发现 ${failures.length} 处不兼容变化` : `schema 稳定性通过；新增可选字段 ${compared.optionalAdditions.length} 个`, { failures, requiredAdditions: compared.requiredAdditions, optionalAdditions: compared.optionalAdditions, checks: [...currentBuilt.evidence, ...baseBuilt.evidence] });
  } catch (error) { return result('A16', 'unverified', `无法取得两份导出工具的 schema：${String(error)}`); }
}
export function checkA19(root, base, strictLegacy = false) {
  const rules = [
    ['Windows 盘符路径', /\b[A-Za-z]:[\\/][A-Za-z_\-.]/],
    ['类 Unix 用户目录', /\/(?:Users|home)\/[A-Za-z]/],
    ['凭据形状 sk-', /\bsk-[A-Za-z0-9_-]{16,}/],
    ['凭据形状 ghp_', /ghp_[A-Za-z0-9]{20,}/],
    ['凭据形状 github_pat_', /github_pat_[A-Za-z0-9_]{20,}/],
    ['凭据形状 AKIA', /AKIA[0-9A-Z]{16}/],
    ['PEM 私钥头', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
    ['JWT', /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ];
  const scan = (raw) => {
    const hits = [];
    for (const [rule, pattern] of rules) {
      const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
      for (const match of raw.matchAll(global)) hits.push({ line: lineOf(raw, match.index), rule });
    }
    return hits;
  };
  const legacyHits = [];
  for (const rel of textualFiles(root)) for (const hit of scan(text(root, rel))) legacyHits.push({ file: rel, ...hit });
  const legacyByFile = new Map();
  for (const hit of legacyHits) legacyByFile.set(hit.file, (legacyByFile.get(hit.file) ?? 0) + 1);
  const addedHits = [];
  let addedFiles = 0;
  let addedLines = 0;
  if (base) {
    const baseFiles = new Set(textualFiles(base));
    for (const rel of textualFiles(root)) {
      const headRaw = text(root, rel);
      let addedRaw = headRaw;
      if (baseFiles.has(rel)) {
        const counts = new Map();
        for (const line of text(base, rel).split(/\r?\n/)) counts.set(line, (counts.get(line) ?? 0) + 1);
        const kept = [];
        let addedCount = 0;
        for (const line of headRaw.split(/\r?\n/)) {
          const count = counts.get(line) ?? 0;
          if (count > 0) { counts.set(line, count - 1); kept.push(''); }
          else { kept.push(line); addedCount++; }
        }
        addedRaw = kept.join('\n');
        addedLines += addedCount;
      } else { addedFiles++; addedLines += headRaw.split(/\r?\n/).length - (headRaw.endsWith('\n') ? 1 : 0); }
      for (const hit of scan(addedRaw)) addedHits.push({ file: rel, ...hit });
    }
  }
  const legacyFailure = strictLegacy && legacyHits.length > 0;
  const status = addedHits.length || legacyFailure ? 'fail' : base ? 'pass' : 'unverified';
  const distribution = [...legacyByFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([file, count]) => `${file}(${count})`).join('、');
  const legacySummary = `历史遗留：${legacyHits.length} 处，分布：${distribution || '无'}`;
  const summary = !base ? `新增文字需要基线；${legacySummary}` : addedHits.length ? `新增文字红线命中 ${addedHits.length} 处；${legacySummary}` : legacyFailure ? `历史遗留红线命中 ${legacyHits.length} 处；${legacySummary}` : `新增文字红线通过；${legacySummary}`;
  return result('A19', status, summary, { base: base || null, strictLegacy, scannedFiles: textualFiles(root).length, addedFiles, addedLines, addedHits, legacyHitCount: legacyHits.length, legacyByFile: Object.fromEntries(legacyByFile), legacyHits });
}
export function checkA20(root, base) {
  const pkg = readJson(join(root, 'plugin/package.json'));
  const actual = Object.keys(pkg.dependencies ?? {}).sort();
  const expected = [...CONFIG.runtimeDependencies].sort();
  const failures = [];
  if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push({ reason: '运行时依赖集合不符', actual, expected });
  const required = [];
  for (const rel of CONFIG.requiredFiles) {
    if (!existsSync(join(root, rel))) failures.push({ reason: '缺少必填文件', file: rel });
    else { required.push(rel); if (rel.endsWith('.json')) { try { readJson(join(root, rel)); } catch (error) { failures.push({ reason: '必填配置不是合法 JSON', file: rel, error: String(error) }); } } }
  }
  const envOf = (dir) => [...new Set(sourceFiles(dir).flatMap((rel) => [...text(dir, rel).matchAll(/\bXC_[A-Z0-9_]+\b/g)].map((m) => m[0])))].sort();
  const currentEnv = envOf(root);
  const detail = { dependencies: actual, expectedDependencies: expected, requiredFiles: required, env: currentEnv };
  const configKeys = (dir) => {
    const keys = [];
    for (const rel of ['plugin/.zcode-plugin/plugin.json', 'marketplace.json']) {
      if (!existsSync(join(dir, rel))) continue;
      const config = readJson(join(dir, rel));
      for (const key of Object.keys(config.userConfig ?? {}).sort()) keys.push(`${rel}:${key}`);
    }
    return keys.sort();
  };
  if (base) {
    const currentConfig = configKeys(root), baseConfig = configKeys(base);
    const addedConfigKeys = currentConfig.filter((key) => !baseConfig.includes(key));
    const deletedConfigKeys = baseConfig.filter((key) => !currentConfig.includes(key));
    const baseEnv = envOf(base);
    const addedEnv = currentEnv.filter((name) => !baseEnv.includes(name));
    const undocumented = addedEnv.filter((name) => !text(root, 'docs/PROTOCOL.md').includes(name));
    Object.assign(detail, { baseEnv, addedEnv, undocumentedEnv: undocumented, baseConfigKeys: baseConfig, addedConfigKeys, deletedConfigKeys });
    if (undocumented.length) failures.push({ reason: '新增环境变量缺少协议文档', names: undocumented });
  }
  const configSummary = base ? `；新增配置键 ${detail.addedConfigKeys.length} 个` : '';
  return result('A20', failures.length ? 'fail' : 'pass', failures.length ? JSON.stringify(failures) : `运行时依赖、必填配置与环境变量增量检查通过${configSummary}`, { ...detail, failures });
}
