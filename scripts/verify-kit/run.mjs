#!/usr/bin/env node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CONFIG, isolatedBuild, junctionCount } from './lib.mjs';
import { checkA00, checkA02, checkA11, checkA15, checkA16, checkA17, checkA18, checkA19, checkA20, checkA21, checkTestGroups } from './checks.mjs';
import { checkMutations } from './mutations.mjs';

function usage() {
  return '用法：node scripts/verify-kit/run.mjs --root <仓库或导出目录> [--base <基线导出目录>] [--json <输出路径>] [--only A15,A17] [--skip-mutations] [--skip-tests] [--strict] [--strict-legacy] [--coexistence <文件>]';
}

function parseArgs(argv) {
  const options = { root: '', base: '', json: '', only: '', skipMutations: false, skipTests: false, strict: false, strictLegacy: false, coexistence: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-mutations') options.skipMutations = true;
    else if (arg === '--skip-tests') options.skipTests = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--strict-legacy') options.strictLegacy = true;
    else if (['--root', '--base', '--json', '--only', '--coexistence'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少值`);
      options[arg.slice(2)] = value;
    } else throw new Error(`未知参数：${arg}`);
  }
  if (!options.root) throw new Error(usage());
  options.root = resolve(options.root);
  options.base = options.base ? resolve(options.base) : '';
  options.json = options.json ? resolve(options.json) : '';
  options.coexistence = options.coexistence ? resolve(options.coexistence) : '';
  options.selected = new Set(options.only.split(',').map((s) => s.trim()).filter(Boolean));
  return options;
}

const started = Date.now();
let options;
try { options = parseArgs(process.argv.slice(2)); }
catch (error) { console.error(String(error)); process.exit(1); }
const tempDir = mkdtempSync(join(tmpdir(), 'xc-verify-kit-'));
options.tempDir = tempDir;
const builds = new Map();
const build = (root, label) => {
  if (!builds.has(root)) builds.set(root, isolatedBuild(root, label));
  return builds.get(root);
};
const selected = (id) => options.selected.size === 0 || options.selected.has(id) || (id.startsWith('T') && options.selected.has('T'));
const results = [];
try {
  const a00 = checkA00(options.root, options);
  if (a00 && selected('A00')) results.push(a00);
  if (selected('A02')) results.push(checkA02(options.root));
  if (selected('A11')) results.push(checkA11(options.root));
  if (selected('A15')) results.push(await checkA15(options.root, build));
  if (selected('A16')) results.push(await checkA16(options.root, options.base, build));
  if (selected('A17')) results.push(checkA17(options.root));
  if (selected('A18')) results.push(await checkA18(options.root, options.base, build));
  if (selected('A19')) results.push(checkA19(options.root, options.base, options.strictLegacy));
  if (selected('A20')) results.push(checkA20(options.root, options.base));
  if (selected('A21')) results.push(checkA21(options.coexistence));
  const testIds = Object.keys(CONFIG.testMappings);
  if (!options.skipTests && testIds.some(selected)) results.push(...await checkTestGroups(options.root, options));
  if (!options.skipMutations && (options.selected.size === 0 || [...options.selected].some((id) => id === 'M' || /^M\d+$/.test(id)))) {
    results.push(...await checkMutations(options.root, options));
  }
} catch (error) {
  results.push({ id: 'KIT', status: 'fail', summary: `检验脚本异常：${String(error)}`, evidence: { stack: error?.stack ?? '' } });
}
const durationMs = Date.now() - started;
const counts = { pass: 0, fail: 0, unverified: 0 };
for (const item of results) counts[item.status]++;
const report = { generatedAt: new Date().toISOString(), durationMs, root: options.root, base: options.base || null, strictLegacy: options.strictLegacy, counts, results };
if (options.json) {
  mkdirSync(dirname(options.json), { recursive: true });
  writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}
const width = Math.max(4, ...results.map((item) => item.id.length));
console.log('编号      状态       一句话');
for (const item of results) console.log(`${item.id.padEnd(width)}  ${item.status.padEnd(10)}  ${item.summary.replace(/\s+/g, ' ')}`);
console.log(`合计：pass ${counts.pass}，fail ${counts.fail}，unverified ${counts.unverified}；耗时 ${(durationMs / 1000).toFixed(1)} 秒`);
if (options.json) console.log(`JSON：${options.json}`);
if (junctionCount(tempDir) === 0) rmSync(tempDir, { recursive: true, force: true });
else console.error(`临时目录仍含目录联接，停止删除：${tempDir}`);
process.exit(counts.fail > 0 ? 1 : counts.unverified > 0 && options.strict ? 2 : 0);
