#!/usr/bin/env node
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as lib from './lib.mjs';
import * as checks from './checks.mjs';
const USAGE = '用法：node scripts/verify-kit/run.mjs --root <仓库或导出目录> [--base <基线导出目录>] [--json <输出路径>] [--only <编号或标签>] [--extra-config <检查模块>] [--extra-arg <键值>] [--skip-tests] [--strict] [--strict-legacy]';
export function parseArgs(argv) {
  const options = { root: '', base: '', json: '', only: '', extraConfig: '', extraArgs: {}, skipTests: false, strict: false, strictLegacy: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-tests') options.skipTests = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--strict-legacy') options.strictLegacy = true;
    else if (['--root', '--base', '--json', '--only', '--extra-config', '--extra-arg'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少值`);
      if (arg === '--extra-arg') { const at = value.indexOf('='); options.extraArgs[at < 0 ? value : value.slice(0, at)] = at < 0 ? true : value.slice(at + 1); }
      else options[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    } else throw new Error(`未知参数：${arg}`);
  }
  if (!options.root) throw new Error(USAGE);
  for (const key of ['root', 'base', 'json', 'extraConfig']) options[key] = options[key] ? resolve(options[key]) : '';
  options.selected = new Set(options.only.split(',').map((s) => s.trim()).filter(Boolean));
  return options;
}
export function isSelected(options, id, tags = []) {
  return options.selected.size === 0 || options.selected.has(id) || tags.some((tag) => options.selected.has(tag));
}
const started = Date.now();
let options;
try { options = parseArgs(process.argv.slice(2)); }
catch (error) { console.error(String(error)); process.exit(1); }
const tempDir = mkdtempSync(join(tmpdir(), 'xc-verify-kit-'));
options.tempDir = tempDir;
const builds = new Map();
const build = (root, label) => { if (!builds.has(root)) builds.set(root, lib.isolatedBuild(root, label)); return builds.get(root); };
const results = [];
try {
  const generic = [
    { id: 'A00', run: () => checks.checkA00(options.root, options) },
    { id: 'A15', run: () => checks.checkA15(options.root, build) },
    { id: 'A16', run: () => checks.checkA16(options.root, options.base, build) },
    { id: 'A19', run: () => checks.checkA19(options.root, options.base, options.strictLegacy) },
    { id: 'A20', run: () => checks.checkA20(options.root, options.base) },
  ];
  let extra = [];
  if (options.extraConfig) {
    const module = await lib.importModule(options.extraConfig);
    if (typeof module.createChecks !== 'function') throw new Error('外挂模块必须导出 createChecks(context)');
    extra = await module.createChecks({ options, root: options.root, base: options.base, tempDir, build, lib, checks, config: lib.CONFIG });
    if (!Array.isArray(extra)) throw new Error('createChecks 必须返回检查项数组');
  }
  const handlers = [...generic, ...extra];
  const ids = handlers.map((item) => item.id); if (new Set(ids).size !== ids.length) throw new Error(`检查编号重复：${ids.join(',')}`);
  const selectedItem = (item) => isSelected(options, item.id, item.tags);
  const unmatched = [...options.selected].filter((value) => !handlers.some((item) => value === item.id || item.tags?.includes(value)));
  if (unmatched.length) results.push(lib.result('KIT', 'fail', `没有匹配的检查项：${unmatched.join(',')}`));
  else {
    const needsA00 = isSelected(options, 'A00') || extra.some((item) => item.requiresA00 && selectedItem(item));
    if (needsA00) results.push(await generic[0].run());
    for (const item of [...generic.slice(1), ...extra]) if (selectedItem(item)) results.push(await item.run());
  }
} catch (error) { results.push(lib.result('KIT', 'fail', `检验脚本异常：${String(error)}`, { stack: error?.stack ?? '' })); }
try { lib.cleanupMutationCopy(tempDir, join(tempDir, 'plugin/node_modules')); } catch (error) { results.push(lib.result('KIT', 'fail', `临时目录清理失败：${String(error)}`, { path: tempDir })); }
const durationMs = Date.now() - started;
const counts = { pass: 0, fail: 0, unverified: 0 };
for (const item of results) counts[item.status]++;
const notes = options.extraConfig ? [] : ['未提供 --extra-config：项目专有检查未运行'];
const report = { generatedAt: new Date().toISOString(), durationMs, root: options.root, base: options.base || null, extraConfig: options.extraConfig || null, strictLegacy: options.strictLegacy, notes, counts, results };
if (options.json) { mkdirSync(dirname(options.json), { recursive: true }); writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`, 'utf8'); }
const width = Math.max(4, ...results.map((item) => item.id.length));
console.log('编号      状态       一句话');
for (const item of results) console.log(`${item.id.padEnd(width)}  ${item.status.padEnd(10)}  ${item.summary.replace(/\s+/g, ' ')}`);
console.log(`合计：pass ${counts.pass}，fail ${counts.fail}，unverified ${counts.unverified}；耗时 ${(durationMs / 1000).toFixed(1)} 秒`);
if (options.json) console.log(`JSON：${options.json}`);
for (const note of notes) console.log(note);
process.exit(counts.fail > 0 ? 1 : counts.unverified > 0 && options.strict ? 2 : 0);
