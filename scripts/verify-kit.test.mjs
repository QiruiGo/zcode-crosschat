import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compareSchemas, checkA19, checkA20, sourceToolNames } from './verify-kit/checks.mjs';
import { cleanupMutationCopy, copyForMutation } from './verify-kit/lib.mjs';

const tool = (required = []) => ({ properties: { value: { type: 'string' } }, required });
const temp = (t, prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test('A16 rejects optional-to-required changes', () => {
  const report = compareSchemas([{ name: 'tool', inputSchema: tool(['value']) }], [{ name: 'tool', inputSchema: tool() }]);
  assert.equal(report.status, 'fail');
  assert.match(report.failures.join('\n'), /tool.value.*必填/);
});

test('A16 rejects required-to-optional changes', () => {
  const report = compareSchemas([{ name: 'tool', inputSchema: tool() }], [{ name: 'tool', inputSchema: tool(['value']) }]);
  assert.equal(report.status, 'fail');
  assert.match(report.failures.join('\n'), /tool.value.*必填/);
});

test('A16 lists new required fields separately', () => {
  const current = tool(['value', 'added']);
  current.properties.added = { type: 'string' };
  const old = tool(['value']);
  const report = compareSchemas([{ name: 'tool', inputSchema: current }], [{ name: 'tool', inputSchema: old }]);
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.requiredAdditions, ['tool.added']);
  assert.deepEqual(report.optionalAdditions, []);
});

test('copy uses a whitelist and cleanup removes it without external commands', (t) => {
  const parent = temp(t, 'verify-kit-test-');
  const root = join(parent, 'root');
  for (const dir of ['plugin/src', 'plugin/scripts', '.local', 'docs']) mkdirSync(join(root, dir), { recursive: true });
  for (const [rel, value] of [['plugin/src/a.ts', 'source'], ['plugin/scripts/build.mjs', 'build'], ['.local/secret', 'secret'], ['.env', 'secret'], ['docs/PROTOCOL.md', 'docs'], ['loose.txt', 'loose']]) writeFileSync(join(root, rel), value);
  const copy = copyForMutation(root, parent);
  try {
    assert.equal(existsSync(join(copy, 'plugin/src/a.ts')), true);
    assert.equal(existsSync(join(copy, 'docs/PROTOCOL.md')), true);
    for (const rel of ['.local', '.env', 'loose.txt']) assert.equal(existsSync(join(copy, rel)), false, rel);
  } finally {
    cleanupMutationCopy(copy, join(copy, 'plugin/node_modules'));
    assert.equal(existsSync(copy), false);
  }
});

test('cleanup detaches a dependency junction before deleting the copy', (t) => {
  const parent = temp(t, 'verify-kit-link-');
  const root = join(parent, 'root');
  const modules = join(parent, 'modules');
  mkdirSync(join(root, 'plugin/src'), { recursive: true });
  writeFileSync(join(root, 'plugin/src/a.ts'), 'source');
  mkdirSync(modules);
  const copy = copyForMutation(root, parent);
  symlinkSync(modules, join(copy, 'plugin/node_modules'), 'junction');
  cleanupMutationCopy(copy, join(copy, 'plugin/node_modules'));
  assert.equal(existsSync(copy), false);
  assert.equal(existsSync(modules), true);
});

test('selection with no matches fails instead of producing an empty passing report', (t) => {
  const parent = temp(t, 'verify-kit-empty-');
  const root = join(parent, 'root');
  mkdirSync(root);
  const json = join(parent, 'report.json');
  const spawned = spawnSync(process.execPath, [new URL('./verify-kit/run.mjs', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), '--root', root, '--only', 'absent', '--json', json], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(spawned.status, 0);
  assert.match(spawned.stdout, /没有匹配的检查项/);
  const report = JSON.parse(readFileSync(json, 'utf8'));
  assert.equal(report.counts.pass, 0);
  assert.equal(report.results[0].status, 'fail');
});

test('source tool names ignore comments and unrelated string literals', (t) => {
  const root = temp(t, 'verify-kit-source-');
  mkdirSync(join(root, 'plugin/src/mcp'), { recursive: true });
  writeFileSync(join(root, 'plugin/src/mcp/tools.ts'), [
    '// server.tool("xc_comment", description, shape, handler);',
    '/* reg("xc_block", description, shape, handler); */',
    'const example = \'server.tool("xc_string", description, shape, handler)\';',
    'server.tool("xc_real", description, shape, handler);',
    'reg("xc_other", description, shape, handler);',
  ].join('\n'));
  assert.deepEqual(sourceToolNames(root), ['xc_other', 'xc_real']);
});

test('--only selects generic checks without starting unselected checks', (t) => {
  const parent = temp(t, 'verify-kit');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const runKit = (args) => {
    const json = join(parent, `report-${Math.random()}.json`);
    const spawned = spawnSync(process.execPath, [new URL('./verify-kit/run.mjs', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), '--root', root, '--json', json, ...args], { encoding: 'utf8', windowsHide: true });
    return { spawned, report: existsSync(json) ? JSON.parse(readFileSync(json, 'utf8')) : null };
  };
  const only = runKit(['--only', 'A20']);
  assert.equal(only.spawned.status, 0, only.spawned.stderr);
  assert.deepEqual(only.report.results.map((item) => item.id), ['A20']);
  const a00 = runKit(['--only', 'A00', '--skip-tests']);
  assert.equal(a00.spawned.status, 0, a00.spawned.stderr);
  assert.deepEqual(a00.report.results.map((item) => item.id), ['A00']);
});

test('requiresA00 gates only dependent external checks', (t) => {
  const parent = temp(t, 'verify-kit-dependency-');
  const root = join(parent, 'root');
  mkdirSync(root);
  const extra = join(parent, 'extra.mjs');
  writeFileSync(extra, `export function createChecks({lib}) { return [{id:'SYNTH_REQUIRED',requiresA00:true,run:()=>lib.result('SYNTH_REQUIRED','pass','required fixture')},{id:'SYNTH_PLAIN',run:()=>lib.result('SYNTH_PLAIN','pass','plain fixture')}]; }`);
  const runKit = (only) => {
    const json = join(parent, `${only}.json`);
    const spawned = spawnSync(process.execPath, [new URL('./verify-kit/run.mjs', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), '--root', root, '--extra-config', extra, '--only', only, '--skip-tests', '--json', json], { encoding: 'utf8', windowsHide: true });
    return { spawned, report: existsSync(json) ? JSON.parse(readFileSync(json, 'utf8')) : null };
  };
  const dependent = runKit('SYNTH_REQUIRED');
  assert.equal(dependent.spawned.status, 0, dependent.spawned.stderr);
  assert.deepEqual(dependent.report.results.map((item) => item.id), ['A00', 'SYNTH_REQUIRED']);
  assert.equal(dependent.report.results[0].status, 'unverified');
  assert.equal(dependent.report.results[1].status, 'pass');
  const plain = runKit('SYNTH_PLAIN');
  assert.equal(plain.spawned.status, 0, plain.spawned.stderr);
  assert.deepEqual(plain.report.results.map((item) => item.id), ['SYNTH_PLAIN']);
});

test('A16 rejects changes to an existing field type', () => {
  const current = tool();
  current.properties.value.type = 'number';
  const report = compareSchemas([{ name: 'tool', inputSchema: current }], [{ name: 'tool', inputSchema: tool() }]);
  assert.equal(report.status, 'fail');
  assert.match(report.failures.join('\n'), /tool\.value: 类型由 string 改为 number/);
});

test('A16 rejects primitive array item type changes', () => {
  const current = tool();
  current.properties.items = { type: 'array', items: { type: 'number' } };
  const old = tool();
  old.properties.items = { type: 'array', items: { type: 'string' } };
  const report = compareSchemas([{ name: 'tool', inputSchema: current }], [{ name: 'tool', inputSchema: old }]);
  assert.equal(report.status, 'fail');
  assert.match(report.failures.join('\n'), /tool\.items\[\]: 类型由 string 改为 number/);
});

test('A16 compares every tuple item by index', () => {
  const current = tool();
  current.properties.items = { type: 'array', items: [{ type: 'number' }, { type: 'number' }] };
  const old = tool();
  old.properties.items = { type: 'array', items: [{ type: 'string' }, { type: 'number' }] };
  const report = compareSchemas([{ name: 'tool', inputSchema: current }], [{ name: 'tool', inputSchema: old }]);
  assert.equal(report.status, 'fail');
  assert.match(report.failures.join('\n'), /tool\.items\[0\]: 类型由 string 改为 number/);
});

test('A16 compares normalized type arrays and ignores absent types', () => {
  const current = tool();
  const old = tool();
  current.properties.value.type = ['number', 'string'];
  old.properties.value.type = ['string', 'number'];
  assert.equal(compareSchemas([{ name: 'tool', inputSchema: current }], [{ name: 'tool', inputSchema: old }]).status, 'pass');
  current.properties.value.type = 'number';
  assert.equal(compareSchemas([{ name: 'tool', inputSchema: current }], [{ name: 'tool', inputSchema: old }]).status, 'fail');
  delete old.properties.value.type;
  assert.equal(compareSchemas([{ name: 'tool', inputSchema: current }], [{ name: 'tool', inputSchema: old }]).status, 'pass');
});

test('A16 rejects deleted fields and narrowed enums', () => {
  const current = tool();
  const old = tool();
  old.properties.value.enum = ['a', 'b'];
  const deleted = compareSchemas([{ name: 'tool', inputSchema: { properties: {}, required: [] } }], [{ name: 'tool', inputSchema: old }]);
  assert.equal(deleted.status, 'fail');
  assert.match(deleted.failures.join('\n'), /tool\.value: 参数被删除/);
  current.properties.value.enum = ['a'];
  const narrowed = compareSchemas([{ name: 'tool', inputSchema: current }], [{ name: 'tool', inputSchema: old }]);
  assert.equal(narrowed.status, 'fail');
  assert.match(narrowed.failures.join('\n'), /tool\.value: 枚举值被收窄或删除 "b"/);
});

test('A16 passes and counts newly added optional fields', () => {
  const current = tool();
  const old = tool();
  current.properties.extra = { type: 'string' };
  const report = compareSchemas([{ name: 'tool', inputSchema: current }], [{ name: 'tool', inputSchema: old }]);
  assert.equal(report.status, 'pass');
  assert.deepEqual(report.optionalAdditions, ['tool.extra']);
  assert.deepEqual(report.requiredAdditions, []);
});

const configFixture = (t) => {
  const parent = temp(t, 'verify-kit-config-');
  const root = join(parent, 'current');
  const base = join(parent, 'base');
  for (const dir of [root, base]) {
    for (const rel of ['plugin/src/core', 'plugin/scripts', 'docs', 'plugin/hooks', 'plugin/.zcode-plugin']) mkdirSync(join(dir, rel), { recursive: true });
    writeFileSync(join(dir, 'plugin/src/core/version.ts'), 'export const value = 1;');
    writeFileSync(join(dir, 'plugin/scripts/build.mjs'), 'export {};');
    writeFileSync(join(dir, 'plugin/hooks/hooks.json'), '{}');
    writeFileSync(join(dir, 'plugin/package.json'), JSON.stringify({ dependencies: { '@modelcontextprotocol/sdk': '*', zod: '*' } }));
    writeFileSync(join(dir, 'plugin/package-lock.json'), '{}');
    writeFileSync(join(dir, 'plugin/tsconfig.json'), '{}');
    writeFileSync(join(dir, 'docs/PROTOCOL.md'), 'protocol');
    writeFileSync(join(dir, 'marketplace.json'), '{}');
    writeFileSync(join(dir, 'plugin/.zcode-plugin/plugin.json'), JSON.stringify({ userConfig: { existing: { default: '' } } }));
  }
  return { root, base };
};
const addConfig = (dir, block, key, value) => {
  const file = join(dir, block);
  const json = JSON.parse(readFileSync(file, 'utf8'));
  json.userConfig ??= {};
  json.userConfig[key] = value;
  writeFileSync(file, JSON.stringify(json));
};

test('A20 reports newly added config keys without required markers', (t) => {
  const { root, base } = configFixture(t);
  addConfig(root, 'plugin/.zcode-plugin/plugin.json', 'added', { default: '' });
  addConfig(root, 'marketplace.json', 'market_added', { default: '' });
  const changed = checkA20(root, base);
  assert.equal(changed.status, 'pass');
  assert.deepEqual(changed.evidence.addedConfigKeys, ['marketplace.json:market_added', 'plugin/.zcode-plugin/plugin.json:added']);
  assert.deepEqual(changed.evidence.deletedConfigKeys, []);
  assert.match(changed.summary, /新增配置键 2 个/);
  const unchanged = checkA20(base, base);
  assert.equal(unchanged.status, 'pass');
  assert.deepEqual(unchanged.evidence.addedConfigKeys, []);
  addConfig(base, 'plugin/.zcode-plugin/plugin.json', 'removed', { default: '' });
  const removed = checkA20(root, base);
  assert.equal(removed.status, 'pass');
  assert.deepEqual(removed.evidence.deletedConfigKeys, ['plugin/.zcode-plugin/plugin.json:removed']);
});

test('A19 matches hyphenated credential shapes but not task prefixes', (t) => {
  const root = temp(t, 'verify-kit-credentials-');
  const secret = ['sk-', 'abcdefghijklmnop', '-q1'].join('');
  const task = ['task-', 'abcdefghijklmnop'].join('');
  writeFileSync(join(root, 'sample.txt'), `${secret}\n${task}\n`);
  const report = checkA19(root);
  assert.equal(report.evidence.legacyHitCount, 1);
  assert.equal(report.evidence.legacyHits[0].rule, '凭据形状 sk-');
});

test('missing extra config is explicit in JSON and console output', (t) => {
  const parent = temp(t, 'verify-kit-notes-');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const runKit = (args) => {
    const json = join(parent, `report-${Math.random()}.json`);
    const spawned = spawnSync(process.execPath, [fileURLToPath(new URL('./verify-kit/run.mjs', import.meta.url)), '--root', root, '--only', 'A20', '--json', json, ...args], { encoding: 'utf8', windowsHide: true });
    return { spawned, report: JSON.parse(readFileSync(json, 'utf8')) };
  };
  const plain = runKit([]);
  assert.deepEqual(plain.report.notes, ['未提供 --extra-config：项目专有检查未运行']);
  assert.match(plain.spawned.stdout, /未提供 --extra-config：项目专有检查未运行/);
  assert.match(plain.spawned.stdout.trimEnd().split(/\r?\n/).at(-1), /^未提供 --extra-config：项目专有检查未运行$/);
  const extra = join(parent, 'extra.mjs');
  writeFileSync(extra, 'export function createChecks() { return []; }');
  const withExtra = runKit(['--extra-config', extra]);
  assert.deepEqual(withExtra.report.notes, []);
  assert.doesNotMatch(withExtra.spawned.stdout, /项目专有检查未运行/);
});

test('A19 decodes BOM UTF-16 before scanning', (t) => {
  const root = temp(t, 'verify-kit-utf16-');
  mkdirSync(join(root, 'plugin/src'), { recursive: true });
  writeFileSync(join(root, 'plugin/src/note.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(['sk-', 'abcdefghijklmnop'].join(''), 'utf16le')]));
  const report = checkA19(root);
  assert.equal(report.evidence.legacyHitCount, 1);
  assert.equal(report.evidence.legacyHits[0].file, 'plugin/src/note.txt');
  assert.equal(readFileSync(join(root, 'plugin/src/note.txt')).subarray(0, 2).toString('hex'), 'fffe');
});
