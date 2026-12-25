import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
export const KIT_DIR = dirname(fileURLToPath(import.meta.url));
export const CONFIG = JSON.parse(readFileSync(join(KIT_DIR, 'config.json'), 'utf8'));
export const NODE = process.execPath;
export { realpathSync };
const TEXT_BYTES = 8192;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', '.crosschat', '.cache', '.vitest']);
export const COPY_WHITELIST = ['docs', 'plugin/src', 'plugin/scripts', 'plugin/skills', 'plugin/commands', 'plugin/hooks', 'plugin/.zcode-plugin', 'plugin/package.json', 'plugin/package-lock.json', 'plugin/tsconfig.json', 'plugin/vitest.config.ts', 'README.md', 'CHANGELOG.md', 'marketplace.json', 'LICENSE'];
export function result(id, status, summary, evidence = {}) {
  return { id, status, summary, evidence };
}
export function commandEvidence(command, args, cwd, spawned) {
  const lines = (value) => String(value ?? '').split(/\r?\n/).filter(Boolean).slice(-80);
  return { command: [command, ...args].join(' '), cwd, exitCode: spawned.status, signal: spawned.error?.code ?? spawned.signal ?? null, stdout: lines(spawned.stdout), stderr: lines(spawned.stderr) };
}
export function run(command, args, options = {}) {
  const spawned = spawnSync(command, args, { cwd: options.cwd, env: options.env ?? process.env, encoding: 'utf8', windowsHide: true, timeout: options.timeout ?? 600_000, maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ...spawned, evidence: commandEvidence(command, args, options.cwd, spawned) };
}
export function readJson(path) { return JSON.parse(readFileSync(path, 'utf8')); }
/** 与守卫测试一致：BOM 优先，其余含 NUL 视为二进制。 */
export function readTextIfTextual(path) {
  if (!lstatSync(path).isFile()) return null;
  const bytes = readFileSync(path);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes).swap16().toString('utf16le');
  return bytes.subarray(0, TEXT_BYTES).includes(0) ? null : bytes.toString('utf8');
}
export function text(root, rel) {
  const value = readTextIfTextual(join(root, rel));
  if (value === null) throw new Error(`不是可读文本：${rel}`);
  return value;
}
export function textualFiles(root) {
  let tracked = null;
  const git = run('git', ['-C', root, 'ls-files', '-z']);
  if (git.status === 0 && git.stdout.length > 0) tracked = git.stdout.split('\0').filter(Boolean);
  const files = tracked ?? walk(root).map((p) => relative(root, p).replaceAll('\\', '/'));
  return files.sort().filter((rel) => existsSync(join(root, rel)) && readTextIfTextual(join(root, rel)) !== null);
}
function walk(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) stack.push(abs); }
      else if (entry.isFile()) out.push(abs);
    }
  }
  return out;
}
export function sourceFiles(root) {
  return walk(join(root, 'plugin/src')).filter((p) => /\.tsx?$/.test(p) && !p.endsWith('.test.ts') && !p.replaceAll('\\', '/').includes('/test-setup/'))
    .map((p) => relative(root, p).replaceAll('\\', '/')).sort();
}
/** 注释与字符串替换为空格，保留换行与偏移。 */
export function codeMask(value) {
  const chars = [...value];
  let state = 'code', quote = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i], n = value[i + 1];
    if (state === 'line') { if (c === '\n') state = 'code'; else chars[i] = ' '; }
    else if (state === 'block') {
      if (c === '*' && n === '/') { chars[i] = chars[i + 1] = ' '; i++; state = 'code'; }
      else if (c !== '\n') chars[i] = ' ';
    } else if (state === 'string') {
      if (c === '\\') { chars[i] = ' '; if (i + 1 < value.length && value[i + 1] !== '\n') chars[++i] = ' '; }
      else if (c === quote) { chars[i] = ' '; state = 'code'; }
      else if (c !== '\n') chars[i] = ' ';
    } else if (c === '/' && n === '/') { chars[i] = chars[i + 1] = ' '; i++; state = 'line'; }
    else if (c === '/' && n === '*') { chars[i] = chars[i + 1] = ' '; i++; state = 'block'; }
    else if (c === '"' || c === "'" || c === '`') { chars[i] = ' '; state = 'string'; quote = c; }
  }
  return chars.join('');
}
export function matchingBrace(masked, open) {
  let depth = 0;
  for (let i = open; i < masked.length; i++) { if (masked[i] === '{') depth++; else if (masked[i] === '}' && --depth === 0) return i; }
  return -1;
}
/** 白名单复制；任何点目录与 .env 默认排除，不跟随联接。 */
export function copyForMutation(root, parent) {
  const dest = mkdtempSync(join(parent, 'xc-verify-copy-'));
  try {
    for (const rel of COPY_WHITELIST) {
      const source = join(root, rel);
      if (!existsSync(source) || !lstatSync(source).isDirectory() && !lstatSync(source).isFile()) continue;
      cpSync(source, join(dest, rel), { recursive: true, dereference: false, errorOnExist: true, filter: (src) => {
        const parts = relative(root, src).split(/[\\/]/);
        return !parts.some((part) => part.startsWith('.') && part !== '.zcode-plugin') && !/^\.env(?:\.|$)/i.test(parts.at(-1));
      } });
    }
    return dest;
  } catch (error) { rmSync(dest, { recursive: true, force: true }); throw error; }
}
export function junctionCount(root) {
  let count = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) count++;
      else if (entry.isDirectory()) stack.push(join(dir, entry.name));
    }
  }
  return count;
}
export function detachJunction(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isSymbolicLink()) throw new Error(`拒绝删除非联接路径：${path}`);
  unlinkSync(path);
}
export function linkDependencies(root, realModules) {
  const target = join(root, 'plugin/node_modules');
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(realModules, target, 'junction');
}
export function cleanupMutationCopy(copy, dependencyTarget) {
  const errors = [];
  try { detachJunction(dependencyTarget); } catch (error) { errors.push(`摘除依赖联接：${String(error)}`); }
  try { if (junctionCount(copy) !== 0) throw new Error('副本仍含目录联接'); } catch (error) { errors.push(String(error)); }
  if (!errors.length) {
    try { rmSync(copy, { recursive: true, force: true }); } catch (error) { errors.push(`删除副本：${String(error)}`); }
  }
  if (errors.length) throw new Error(errors.join('；'));
}
export function testCommand(root, files, output) {
  return [NODE, [join(root, 'plugin/node_modules/vitest/vitest.mjs'), 'run', '--retry=0', '--reporter=json', `--outputFile=${output}`, ...files.map((f) => `src/${f}`)], join(root, 'plugin')];
}
export function parseVitest(output) {
  try {
    const report = JSON.parse(readFileSync(output, 'utf8'));
    const byFile = new Map();
    for (const file of report.testResults ?? []) {
      const name = String(file.name ?? '').replaceAll('\\', '/');
      const at = name.indexOf('/plugin/src/');
      const rel = at >= 0 ? name.slice(at + '/plugin/src/'.length) : name;
      const failed = (file.assertionResults ?? []).filter((a) => a.status === 'failed').map((a) => a.fullName || a.title || '未命名用例');
      if (file.status === 'failed' && !failed.length) failed.push('测试文件加载或套件失败');
      byFile.set(rel, { status: failed.length ? 'failed' : 'passed', failed });
    }
    return { success: report.success === true && report.numFailedTests === 0, byFile, numTotalTests: report.numTotalTests ?? 0 };
  } catch (error) { return { success: false, byFile: new Map(), error: String(error) }; }
}
export async function toolsList(root) {
  const workspace = mkdtempSync(join(tmpdir(), 'xc-verify-stdio-'));
  let cwd = workspace;
  for (let i = 0; i < 14; i++) { cwd = join(cwd, 's'); mkdirSync(cwd); }
  mkdirSync(join(workspace, 'peers'), { recursive: true });
  const { spawn } = await import('node:child_process');
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR, HOME: workspace, USERPROFILE: workspace, APPDATA: join(workspace, 'AppData'), LOCALAPPDATA: join(workspace, 'AppData'), ZCODE_PLUGIN_DATA: join(workspace, 'plugin-data'), XC_WAKE_ENABLED: 'false', XC_MESSAGING_DIR: join(workspace, 'peers') };
  const proc = spawn(NODE, [join(root, 'plugin/dist/mcp/server.mjs')], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  const messages = [];
  proc.stderr.on('data', (d) => { stderr += String(d); });
  proc.stdout.on('data', (chunk) => { for (const line of String(chunk).split('\n')) { try { messages.push(JSON.parse(line)); } catch { /* 非协议行 */ } } });
  const send = (message) => proc.stdin.write(`${JSON.stringify(message)}\n`);
  const wait = (id) => new Promise((done, reject) => {
    const deadline = Date.now() + 30_000;
    const poll = () => {
      const found = messages.find((m) => m?.id === id);
      if (found) return done(found);
      if (Date.now() > deadline) return reject(new Error(`stdio 响应 ${id} 超时：${stderr.slice(-800)}`));
      setTimeout(poll, 20);
    };    poll();
  });  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'verify-kit', version: '1.0.0' } } });
    const init = await wait(1);
    if (init.error) throw new Error(`initialize 失败：${JSON.stringify(init.error)}`);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listed = await wait(2);
    if (listed.error || !Array.isArray(listed.result?.tools)) throw new Error(`tools/list 失败：${JSON.stringify(listed)}`);
    return listed.result.tools;
  } finally {
    proc.kill();
    if (proc.exitCode === null && proc.signalCode === null) await new Promise((done) => { proc.once('exit', done); setTimeout(() => { proc.kill(); done(); }, 2000).unref(); });
    rmSync(workspace, { recursive: true, force: true });
  }
}
export async function isolatedBuild(root, label) {
  if (!existsSync(join(root, 'plugin/node_modules'))) throw new Error('plugin/node_modules 不存在，无法构建');
  const realModules = realpathSync(join(root, 'plugin/node_modules')); const copy = copyForMutation(root, tmpdir());
  const dependencyTarget = join(copy, 'plugin/node_modules'); const evidence = [];
  try {
    linkDependencies(copy, realModules);    const built = run(NODE, ['scripts/build.mjs'], { cwd: join(copy, 'plugin'), timeout: 180_000 }); evidence.push({ label: `${label}-build`, ...built.evidence });
    if (built.status !== 0) throw new Error(`构建失败（exit=${built.status}）`); const tools = await toolsList(copy);    evidence.push({ label: `${label}-tools-list`, command: `${NODE} plugin/dist/mcp/server.mjs`, exitCode: 0, stdout: [`tools/list=${tools.length}`, ...tools.map((t) => t.name)] });
    return { tools, evidence };
  } finally { cleanupMutationCopy(copy, dependencyTarget); }
} export function lineOf(value, index) { return value.slice(0, index).split('\n').length; }
export async function importModule(path) { return import(pathToFileURL(resolve(path)).href); }
