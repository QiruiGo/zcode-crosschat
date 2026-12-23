import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { CONFIG, NODE, codeMask, lineOf, matchingBrace, parseVitest, readJson, result, run, sourceFiles, testCommand, textualFiles } from './lib.mjs';

function text(root, rel) { return readFileSync(join(root, rel), 'utf8'); }
function evidenceOf(...items) { return { checks: items.filter(Boolean) }; }

export function checkA00(root, options) {
  if (options.skipTests) return null;
  const checks = [];
  const controlled = textualFiles(root).length;
  const typecheck = run(NODE, [join(root, 'plugin/node_modules/typescript/bin/tsc'), '--noEmit'], { cwd: join(root, 'plugin') });
  checks.push({ label: 'typecheck', ...typecheck.evidence });
  const output = join(options.tempDir, 'a00-tests.json');
  const [command, args, cwd] = testCommand(root, [], output);
  const tests = run(command, args, { cwd });
  checks.push({ label: 'full-tests-retry-0', ...tests.evidence, report: output });
  const parsed = parseVitest(output);
  const failedTests = [...parsed.byFile.entries()].flatMap(([file, value]) => value.failed.map((test) => ({ file, test })));
  const ok = typecheck.status === 0 && tests.status === 0;
  return result('A00', ok ? 'pass' : 'fail', ok ? `类型检查与全量测试通过；受控文件 ${controlled} 个` : `类型检查或全量测试失败；受控文件 ${controlled} 个`, evidenceOf({ controlledFiles: controlled }, ...checks, { failedTests }));
}

export function checkA02(root) {
  const files = sourceFiles(root);
  const failures = [];
  const uncertain = [];
  let teamLocks = 0;
  for (const rel of files) {
    const raw = text(root, rel);
    const masked = codeMask(raw);
    const re = /\bwithTeamLock\s*(?:<[^>]*>)?\s*\(/g;
    for (const match of masked.matchAll(re)) {
      const open = masked.indexOf('{', match.index + match[0].length);
      if (open < 0) { uncertain.push({ file: rel, line: lineOf(raw, match.index), reason: '找不到团队锁回调左花括号' }); continue; }
      const close = matchingBrace(masked, open);
      if (close < 0) { uncertain.push({ file: rel, line: lineOf(raw, match.index), reason: '团队锁回调花括号未配平' }); continue; }
      teamLocks++;
      const body = masked.slice(open, close);
      for (const [pattern, label] of [[/\bwithRegistryLock\s*\(/, 'registry'], [/\bwithRegistryThenTeamLocks\s*\(/, 'registry'], [/\bwithSessionTurnLock\s*\(/, 'turn(sid)']]) {
        const nested = pattern.exec(body);
        if (nested) failures.push({ file: rel, line: lineOf(raw, match.index), reason: `团队锁回调内嵌获取${label}锁` });
      }
    }
    if (relative(root, join(root, rel)).replaceAll('\\', '/') === 'plugin/src/core/mailbox.ts') continue;
    const writes = /\b(writeFile|appendFile)\s*\(/g;
    for (const match of masked.matchAll(writes)) {
      const start = match.index + match[0].length;
      const comma = masked.indexOf(',', start);
      const target = masked.slice(start, comma < 0 ? start + 160 : comma).trim();
      if (/mailbox|inbox/i.test(target)) failures.push({ file: rel, line: lineOf(raw, match.index), reason: `邮箱模块外直接写入主邮箱：${match[1]}` });
      else if (!/temporary|journal|corrupt|toolRequestFile/i.test(target) && !(rel === 'plugin/src/core/atomic.ts' && target === 'file')) uncertain.push({ file: rel, line: lineOf(raw, match.index), reason: `无法静态确认写入目标不是主邮箱：${match[1]}` });
    }
  }
  const status = failures.length ? 'fail' : uncertain.length ? 'unverified' : 'pass';
  return result('A02', status, failures.length ? `发现 ${failures.length} 处锁序或邮箱写入违规` : uncertain.length ? `${uncertain.length} 处静态判断不确定` : `锁序与邮箱写入点通过（扫描 ${files.length} 个非测试源码，${teamLocks} 个团队锁回调）`, { files: files.length, teamLocks, failures, uncertain });
}

export function checkA11(root) {
  const allowed = new Set(CONFIG.derivedWhitelist);
  const found = [];
  const failures = [];
  for (const rel of sourceFiles(root)) {
    const raw = text(root, rel);
    const masked = codeMask(raw);
    const re = /\{\s*derived\s*:\s*true\s*\}/g;
    for (const match of masked.matchAll(re)) {
      const before = masked.slice(Math.max(0, match.index - 600), match.index);
      const calls = [...before.matchAll(/\bwriteFileAtomic\s*\(\s*([A-Za-z_$][\w$]*)/g)];
      const target = calls.at(-1)?.[1] ?? '未识别';
      const item = `${rel.replace(/^plugin\/src\//, '')}:${target}`;
      found.push({ file: rel, line: lineOf(raw, match.index), target });
      if (!allowed.has(item)) failures.push({ file: rel, line: lineOf(raw, match.index), target });
    }
  }
  return result('A11', failures.length ? 'fail' : 'pass', failures.length ? `派生写入超出白名单：${failures.map((f) => `${f.file}:${f.target}`).join('、')}` : `派生文件白名单通过（${found.length} 处）`, { whitelist: [...allowed], found, failures });
}

function sourceToolCount(root) {
  const mcp = join(root, 'plugin/src/mcp');
  const names = [];
  for (const name of readdirSync(mcp)) {
    if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
    const masked = codeMask(readFileSync(join(mcp, name), 'utf8'));
    for (const match of masked.matchAll(/\bserver\.tool\s*\(\s*"([^"]+)"/g)) names.push(match[1]);
    for (const match of masked.matchAll(/\breg\s*\(\s*"([^"]+)"/g)) names.push(match[1]);
  }
  return [...new Set(names)].sort();
}

export async function checkA15(root, build) {
  const commands = readdirSync(join(root, 'plugin/commands')).filter((f) => /^xc-.*\.md$/.test(f)).sort();
  const hooks = Object.keys(readJson(join(root, 'plugin/hooks/hooks.json')).hooks ?? {});
  const skills = ['longtask', 'crosschat'].filter((name) => existsSync(join(root, `plugin/skills/${name}/SKILL.md`)));
  const checks = [];
  let tools = [];
  let status = 'pass';
  let reason = '';
  try {
    const built = await build(root, 'A15');
    tools = built.tools.map((tool) => tool.name);
    checks.push(...built.evidence);
  } catch (error) {
    tools = sourceToolCount(root);
    status = 'unverified';
    reason = `构建产物不可用，回退源码注册计数：${String(error)}`;
  }
  const actual = { tools: tools.length, commands: commands.length, hooks: hooks.length, skills: skills.length };
  const bad = Object.entries(CONFIG.counts).filter(([key, expected]) => actual[key] !== expected);
  if (bad.length && status !== 'unverified') status = 'fail';
  const summary = bad.length ? `数量契约不符：${bad.map(([k, v]) => `${k}=${actual[k]}/${v}`).join('、')}` : reason || `工具 ${actual.tools}、命令 ${actual.commands}、钩子 ${actual.hooks}、技能 ${actual.skills}`;
  return result('A15', status, summary, { actual, expected: CONFIG.counts, tools, commands, hooks, skills, reason, checks });
}

function flattenSchemas(schemas, prefix = '', required = [], out = new Map()) {
  for (const [name, schema] of Object.entries(schemas ?? {})) {
    const path = prefix ? `${prefix}.${name}` : name;
    out.set(path, { ...schema, required: required.includes(name) });
    if (schema?.properties) flattenSchemas(schema.properties, path, schema.required ?? [], out);
    if (schema?.items?.properties) flattenSchemas(schema.items.properties, `${path}[]`, schema.items.required ?? [], out);
  }
  return out;
}

export async function checkA16(root, base, build) {
  if (!base) return result('A16', 'unverified', '未提供 --base，无法对拍 schema');
  try {
    const [currentBuilt, baseBuilt] = await Promise.all([build(root, 'A16-current'), build(base, 'A16-base')]);
    const current = new Map(currentBuilt.tools.map((t) => [t.name, t.inputSchema]));
    const old = new Map(baseBuilt.tools.map((t) => [t.name, t.inputSchema]));
    const failures = [];
    const additions = [];
    for (const [tool, schema] of old) {
      if (!current.has(tool)) { failures.push(`${tool}: 工具被删除`); continue; }
      const oldFields = flattenSchemas(schema?.properties);
      const newFields = flattenSchemas(current.get(tool)?.properties);
      for (const [path, oldField] of oldFields) {
        const newField = newFields.get(path);
        if (!newField) { failures.push(`${tool}.${path}: 参数被删除`); continue; }
        if (newField.required && !oldField.required) failures.push(`${tool}.${path}: 新增必填参数`);
        if (Array.isArray(oldField.enum)) {
          const values = new Set(Array.isArray(newField.enum) ? newField.enum : []);
          for (const value of oldField.enum) if (!values.has(value)) failures.push(`${tool}.${path}: 枚举值被收窄或删除 ${JSON.stringify(value)}`);
        }
      }
      for (const path of newFields.keys()) if (!oldFields.has(path)) additions.push(`${tool}.${path}`);
    }
    return result('A16', failures.length ? 'fail' : 'pass', failures.length ? `schema 发现 ${failures.length} 处不兼容变化` : `schema 稳定性通过；新增可选字段 ${additions.length} 个`, { failures, optionalAdditions: additions, checks: [...currentBuilt.evidence, ...baseBuilt.evidence] });
  } catch (error) {
    return result('A16', 'unverified', `无法取得两份导出工具的 schema：${String(error)}`);
  }
}

export function checkA17(root) {
  const versionText = text(root, 'plugin/src/core/version.ts');
  const version = /export\s+const\s+PLUGIN_VERSION\s*=\s*["']([^"']+)["']/.exec(versionText)?.[1];
  const lock = readJson(join(root, 'plugin/package-lock.json'));
  const places = [
    ['plugin/src/core/version.ts', version],
    ['plugin/.zcode-plugin/plugin.json', readJson(join(root, 'plugin/.zcode-plugin/plugin.json')).version],
    ['marketplace.json', readJson(join(root, 'marketplace.json')).plugins?.[0]?.version],
    ['plugin/package.json', readJson(join(root, 'plugin/package.json')).version],
    ['plugin/package-lock.json(root)', lock.version],
    ['plugin/package-lock.json(packages[""])', lock.packages?.['']?.version],
  ];
  const failures = places.filter(([, got]) => !version || got !== version).map(([file, got]) => ({ file, expected: version, actual: got }));
  const extraLiterals = [];
  for (const rel of sourceFiles(root)) {
    if (rel === 'plugin/src/core/version.ts') continue;
    const raw = text(root, rel);
    for (const match of raw.matchAll(/["'](\d+\.\d+\.\d+)["']/g)) extraLiterals.push({ file: rel, line: lineOf(raw, match.index), value: match[1] });
  }
  const changelog = text(root, 'CHANGELOG.md');
  const title = /^##\s+\[?(\d+\.\d+(?:\.\d+)?)\]?/m.exec(changelog)?.[1];
  if (title !== version) failures.push({ file: 'CHANGELOG.md', expected: version, actual: title });
  if (extraLiterals.length) failures.push(...extraLiterals.map((item) => ({ file: item.file, line: item.line, reason: '源码出现额外版本字面量', value: item.value })));
  return result('A17', failures.length ? 'fail' : 'pass', failures.length ? `版本或变更日志不一致（${failures.length} 处）` : `六处版本与 CHANGELOG 顶部一致：${version}`, { version, places, changelogTitle: title, failures });
}

export async function checkA18(root, base, build) {
  const readme = text(root, 'README.md');
  const readmeLines = readme.split(/\r?\n/).length - (readme.endsWith('\n') ? 1 : 0);
  const limitations = text(root, 'docs/LIMITATIONS.md');
  const actualLimits = (limitations.match(/^\d+\. \*\*/gm) ?? []).length;
  const declared = Number(/(\d+)\s*条已知限制/.exec(readme)?.[1]);
  const failures = [];
  if (readmeLines > 220) failures.push(`README ${readmeLines} 行超过 220`);
  if (declared !== actualLimits) failures.push(`README 声明 ${declared} 条，实际 ${actualLimits} 条`);
  const missingDescriptions = [];
  const addedParameters = [];
  const missingDestinations = [];
  let toolCount = 0;
  let parameterCount = 0;
  try {
    const built = await build(root, 'A18');
    toolCount = built.tools.length;
    const schemas = new Map(built.tools.map((tool) => [tool.name, tool.inputSchema]));
    for (const [tool, schema] of schemas) {
      for (const [path, field] of flattenSchemas(schema?.properties)) {
        parameterCount++;
        if (typeof field.description !== 'string' || field.description.trim() === '') missingDescriptions.push(`${tool}.${path}`);
      }
    }
    if (missingDescriptions.length) failures.push(`${missingDescriptions.length} 个参数缺少非空 description`);
    if (base) {
      const baseBuilt = await build(base, 'A18-base');
      const oldSchemas = new Map(baseBuilt.tools.map((tool) => [tool.name, tool.inputSchema]));
      for (const [tool, schema] of schemas) {
        const oldFields = flattenSchemas(oldSchemas.get(tool)?.properties);
        for (const path of flattenSchemas(schema?.properties).keys()) if (!oldFields.has(path)) addedParameters.push(`${tool}.${path}`);
      }
      const changelog = text(root, 'CHANGELOG.md');
      const heading = /^##\s+\[?(\d+\.\d+(?:\.\d+)?)\]?/m.exec(changelog);
      let entry = '';
      if (heading) {
        const rest = changelog.slice(heading.index + heading[0].length);
        const next = /^(?:##\s+\[?\d+\.\d+|-\s+\*\*v\d+\.\d+)/m.exec(rest);
        entry = rest.slice(0, next?.index ?? rest.length);
      }
      const docs = `${readme}\n${text(root, 'docs/PROTOCOL.md')}\n${entry}`;
      for (const parameter of addedParameters) {
        const name = parameter.slice(parameter.indexOf('.') + 1).split('.').at(-1);
        if (!docs.includes(name)) missingDestinations.push(parameter);
      }
      if (missingDestinations.length) failures.push(`${missingDestinations.length} 个新增参数在变更日志或文档中无去向`);
    }
  } catch (error) {
    failures.push(`无法取得 inputSchema：${String(error)}`);
  }
  const status = failures.length ? 'fail' : base ? 'pass' : 'unverified';
  const summary = failures.length ? failures.join('；') : base
    ? `README ${readmeLines} 行、限制 ${actualLimits} 条、${toolCount} 个工具 ${parameterCount} 个参数均已自文档化；新增参数 ${addedParameters.length} 个去向明确`
    : `README 与限制数通过，${parameterCount} 个参数均已自文档化；新增参数去向需要基线`;
  return result('A18', status, summary, { readmeLines, declaredLimits: declared, actualLimits, toolCount, parameterCount, missingDescriptions, addedParameters, missingDestinations, failures });
}

export function checkA19(root, base, strictLegacy = false) {
  const files = textualFiles(root);
  const decode = (codes) => String.fromCharCode(...codes);
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const banned = CONFIG.bannedCodepoints.map(decode);
  const rules = [
    ['Windows 盘符路径', /\b[A-Za-z]:[\\/][A-Za-z_\-.]/],
    ['类 Unix 用户目录', /\/(?:Users|home)\/[A-Za-z]/],
    ['凭据形状 sk-', /sk-[A-Za-z0-9]{16,}/],
    ['凭据形状 ghp_', /ghp_[A-Za-z0-9]{20,}/],
    ['凭据形状 github_pat_', /github_pat_[A-Za-z0-9_]{20,}/],
    ['凭据形状 AKIA', /AKIA[0-9A-Z]{16}/],
    ['PEM 私钥头', new RegExp('-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----')],
    ['JWT', /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
    ['被禁词表', new RegExp(banned.map(escape).join('|'), 'i')],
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
  for (const rel of files) {
    for (const hit of scan(text(root, rel))) legacyHits.push({ file: rel, ...hit });
  }
  const legacyByFile = new Map();
  for (const hit of legacyHits) legacyByFile.set(hit.file, (legacyByFile.get(hit.file) ?? 0) + 1);
  const distribution = [...legacyByFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([file, count]) => `${file}(${count})`).join('、');
  const addedHits = [];
  let addedFiles = 0;
  let addedLines = 0;
  if (base) {
    const baseFiles = new Set(textualFiles(base));
    for (const rel of files) {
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
      } else {
        addedFiles++;
        addedLines += headRaw.split(/\r?\n/).length - (headRaw.endsWith('\n') ? 1 : 0);
      }
      for (const hit of scan(addedRaw)) addedHits.push({ file: rel, ...hit });
    }
  }
  const legacyFailure = strictLegacy && legacyHits.length > 0;
  const status = addedHits.length || legacyFailure ? 'fail' : base ? 'pass' : 'unverified';
  const legacySummary = `历史遗留：${legacyHits.length} 处，分布：${distribution || '无'}`;
  const summary = !base
    ? `新增文字需要基线；${legacySummary}`
    : addedHits.length
      ? `新增文字红线命中 ${addedHits.length} 处；${legacySummary}`
      : legacyFailure
        ? `历史遗留红线命中 ${legacyHits.length} 处；${legacySummary}`
        : `新增文字红线通过；${legacySummary}`;
  return result('A19', status, summary, {
    base: base || null,
    strictLegacy,
    scannedFiles: files.length,
    addedFiles,
    addedLines,
    addedHitCount: addedHits.length,
    addedHits,
    legacyHitCount: legacyHits.length,
    legacyByFile: Object.fromEntries(legacyByFile),
    legacyHits,
  });
}

export function checkA20(root, base) {
  const pkg = readJson(join(root, 'plugin/package.json'));
  const actual = Object.keys(pkg.dependencies ?? {}).sort();
  const expected = [...CONFIG.runtimeDependencies].sort();
  const failures = [];
  if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push({ reason: '运行时依赖集合不符', actual, expected });
  const envOf = (dir) => {
    const names = new Set();
    for (const rel of sourceFiles(dir)) for (const match of text(dir, rel).matchAll(/\bXC_[A-Z0-9_]+\b/g)) names.add(match[0]);
    return [...names].sort();
  };
  const linesOf = (dir) => sourceFiles(dir).reduce((sum, rel) => sum + text(dir, rel).split(/\r?\n/).length, 0);
  const currentEnv = envOf(root);
  const currentLines = linesOf(root);
  const detail = { dependencies: actual, expectedDependencies: expected, env: currentEnv, sourceLines: currentLines };
  if (base) {
    const baseEnv = envOf(base);
    const addedEnv = currentEnv.filter((name) => !baseEnv.includes(name));
    const protocol = text(root, 'docs/PROTOCOL.md');
    const undocumented = addedEnv.filter((name) => !protocol.includes(name));
    Object.assign(detail, { baseEnv, addedEnv, undocumentedEnv: undocumented, baseSourceLines: linesOf(base), sourceLineDelta: currentLines - linesOf(base) });
    if (undocumented.length) failures.push({ reason: '新增环境变量缺少协议文档', names: undocumented });
  }
  return result('A20', failures.length ? 'fail' : 'pass', failures.length ? JSON.stringify(failures) : `运行时依赖仅 ${actual.join('、')}${base ? '；环境变量增量有文档' : ''}`, { ...detail, failures });
}

export function checkA21(file) {
  if (!file) return result('A21', 'unverified', '新旧并存需人工评审；未提供 --coexistence 证据文件');
  return result('A21', 'pass', '已记录新旧并存证据，内容真实性由评审者判断', { file, content: readFileSync(file, 'utf8') });
}

export async function checkTestGroups(root, options) {
  if (options.skipTests) return [];
  const selected = new Set(options.selected);
  const ids = Object.keys(CONFIG.testMappings).filter((id) => selected.size === 0 || selected.has(id));
  if (!ids.length) return [];
  const files = [...new Set(ids.flatMap((id) => CONFIG.testMappings[id]))];
  const missing = files.filter((file) => !existsSync(join(root, `plugin/src/${file}`)));
  const output = join(options.tempDir, 't-tests.json');
  const [command, args, cwd] = testCommand(root, files, output);
  const spawned = run(command, args, { cwd });
  const checks = [{ label: 'mapped-tests', ...spawned.evidence, report: output }];
  const initial = parseVitest(output);
  const finalByFile = new Map(initial.byFile);
  const reran = new Set();
  for (const file of files) {
    const failedNames = finalByFile.get(file)?.failed ?? [];
    const flaky = failedNames.filter((name) => CONFIG.knownFlakyTests.some((entry) => name.includes(entry) || file.includes(entry)));
    if (flaky.length && !reran.has(file)) {
      reran.add(file);
      const retryOutput = join(options.tempDir, `t-retry-${files.indexOf(file)}.json`);
      const [retryCommand, retryArgs, retryCwd] = testCommand(root, [file], retryOutput);
      const retry = run(retryCommand, retryArgs, { cwd: retryCwd });
      checks.push({ label: `flaky-retry:${file}`, ...retry.evidence, report: retryOutput });
      const retried = parseVitest(retryOutput);
      const value = retried.byFile.get(file) ?? { status: 'failed', failed: ['重跑未产生文件结果'] };
      finalByFile.set(file, value);
    }
  }
  return ids.map((id) => {
    const mapped = CONFIG.testMappings[id];
    const absent = mapped.filter((file) => missing.includes(file));
    const failed = mapped.flatMap((file) => (finalByFile.get(file)?.failed ?? []).map((name) => ({ file, test: name })));
    const unavailable = absent.length ? `映射文件不存在：${absent.join('、')}` : '';
    const unresolved = mapped.filter((file) => !missing.includes(file) && finalByFile.get(file)?.status !== 'passed');
    const status = absent.length ? 'unverified' : failed.length ? 'fail' : unresolved.length ? 'unverified' : 'pass';
    const summary = absent.length ? unavailable : failed.length ? `测试失败：${failed.map((f) => `${f.file} :: ${f.test}`).join('；')}` : unresolved.length ? 'vitest 未能完整归属结果' : `现有测试背书通过（${mapped.length} 个文件）`;
    return result(id, status, summary, { files: mapped, failedTests: failed, missingFiles: absent, checks });
  });
}
