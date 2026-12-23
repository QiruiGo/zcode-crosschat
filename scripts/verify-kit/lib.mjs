import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KIT_DIR = dirname(fileURLToPath(import.meta.url));
export const CONFIG = JSON.parse(readFileSync(join(KIT_DIR, 'config.json'), 'utf8'));
export const NODE = CONFIG.nodePath;
export { realpathSync };
const TEXT_BYTES = 8192;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', '.crosschat', '.cache', '.vitest']);

export function result(id, status, summary, evidence = {}) {
  return { id, status, summary, evidence };
}

export function commandEvidence(command, args, cwd, spawned) {
  const lines = (value) => String(value ?? '').split(/\r?\n/).filter(Boolean).slice(-80);
  return {
    command: [command, ...args].join(' '),
    cwd,
    exitCode: spawned.status,
    signal: spawned.error?.code ?? spawned.signal ?? null,
    stdout: lines(spawned.stdout),
    stderr: lines(spawned.stderr),
  };
}

export function run(command, args, options = {}) {
  const spawned = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout ?? 600_000,
    maxBuffer: 128 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { ...spawned, evidence: commandEvidence(command, args, options.cwd, spawned) };
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function textualFiles(root) {
  let tracked = null;
  const git = run('git', ['-C', root, 'ls-files', '-z']);
  if (git.status === 0 && git.stdout.length > 0) tracked = git.stdout.split('\0').filter(Boolean);
  const files = tracked ?? walk(root).map((p) => relative(root, p).replaceAll('\\', '/'));
  return files.sort().filter((rel) => {
    const abs = join(root, rel);
    try {
      if (!statSync(abs).isFile()) return false;
      return !readFileSync(abs).subarray(0, TEXT_BYTES).includes(0);
    } catch { return false; }
  });
}

function walk(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(abs);
      } else if (entry.isFile()) out.push(abs);
    }
  }
  return out;
}

export function sourceFiles(root) {
  const src = join(root, 'plugin/src');
  return walk(src).filter((p) => /\.tsx?$/.test(p) && !p.endsWith('.test.ts') && !p.replaceAll('\\', '/').includes('/test-setup/'))
    .map((p) => relative(root, p).replaceAll('\\', '/')).sort();
}

/** 注释与字符串替换为空格，保留换行与偏移，避免注释触发静态规则。 */
export function codeMask(text) {
  const chars = [...text];
  let state = 'code';
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (state === 'line') {
      if (c === '\n') state = 'code';
      else chars[i] = ' ';
    } else if (state === 'block') {
      if (c === '*' && n === '/') { chars[i] = chars[i + 1] = ' '; i++; state = 'code'; }
      else if (c !== '\n') chars[i] = ' ';
    } else if (state === 'string') {
      if (c === '\\') { chars[i] = ' '; if (i + 1 < text.length && text[i + 1] !== '\n') chars[++i] = ' '; }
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
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '{') depth++;
    else if (masked[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

export function copyForMutation(root, parent) {
  const dest = mkdtempSync(join(parent, 'xc-verify-copy-'));
  cpSync(root, dest, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      const rel = relative(root, src);
      if (!rel) return true;
      const parts = rel.split(/[\\/]/);
      if (parts.includes('node_modules') || parts.includes('.git') || parts.includes('dist')) return false;
      if (parts[0] === 'scripts' && parts[1] === 'verify-kit') return false;
      return true;
    },
  });
  return dest;
}

export function junctionCount(root) {
  let count = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) count++;
      else if (entry.isDirectory()) stack.push(abs);
    }
  }
  return count;
}

export function detachJunction(path) {
  if (!existsSync(path) && !lstatSync(path, { throwIfNoEntry: false })) return;
  if (!lstatSync(path).isSymbolicLink()) throw new Error(`拒绝删除非联接路径：${path}`);
  const removed = spawnSync('cmd', ['/d', '/s', '/c', `rmdir "${path}"`], {
    encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (removed.status !== 0) throw new Error(`摘除联接失败：${removed.stderr || removed.stdout}`);
}

export function linkDependencies(root, realModules) {
  const target = join(root, 'plugin/node_modules');
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(realModules, target, 'junction');
}

export function cleanupMutationCopy(copy, dependencyTarget) {
  detachJunction(dependencyTarget);
  if (junctionCount(copy) !== 0) throw new Error('副本仍含目录联接，停止删除');
  rmSync(copy, { recursive: true, force: true });
}

export function testCommand(root, files, output) {
  return [NODE, [join(root, 'plugin/node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', `--outputFile=${output}`, ...files.map((f) => `src/${f}`)], join(root, 'plugin')];
}

export function parseVitest(output) {
  try {
    const report = JSON.parse(readFileSync(output, 'utf8'));
    const byFile = new Map();
    for (const file of report.testResults ?? []) {
      const name = String(file.name ?? '').replaceAll('\\', '/');
      const marker = '/plugin/src/';
      const at = name.indexOf(marker);
      const rel = at >= 0 ? name.slice(at + marker.length) : name;
      const failed = (file.assertionResults ?? []).filter((a) => a.status === 'failed').map((a) => a.fullName || a.title || '未命名用例');
      if (file.status === 'failed' && failed.length === 0) failed.push('测试文件加载或套件失败');
      byFile.set(rel, { status: failed.length ? 'failed' : 'passed', failed });
    }
    return { success: report.success === true && report.numFailedTests === 0, byFile, numTotalTests: report.numTotalTests ?? 0 };
  } catch (error) {
    return { success: false, byFile: new Map(), error: String(error) };
  }
}

export async function toolsList(root) {
  const server = join(root, 'plugin/dist/mcp/server.mjs');
  const workspace = mkdtempSync(join(tmpdir(), 'xc-verify-stdio-'));
  let cwd = workspace;
  for (let i = 0; i < 14; i++) { cwd = join(cwd, 's'); mkdirSync(cwd); }
  const peers = join(workspace, 'peers');
  mkdirSync(peers, { recursive: true });
  const { spawn } = await import('node:child_process');
  const proc = spawn(NODE, [server], {
    cwd,
    env: {
      PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC,
      HOME: workspace, USERPROFILE: workspace, APPDATA: join(workspace, 'AppData'), LOCALAPPDATA: join(workspace, 'AppData'),
      ZCODE_PLUGIN_DATA: join(workspace, 'plugin-data'), XC_WAKE_ENABLED: 'false', XC_MESSAGING_DIR: peers,
    },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  const messages = [];
  proc.stderr.on('data', (d) => { stderr += String(d); });
  proc.stdout.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      try { messages.push(JSON.parse(line)); } catch { /* 非协议行忽略 */ }
    }
  });
  const send = (message) => proc.stdin.write(`${JSON.stringify(message)}\n`);
  const wait = (id) => new Promise((resolvePromise, reject) => {
    const deadline = Date.now() + 30_000;
    const poll = () => {
      const found = messages.find((m) => m?.id === id);
      if (found) return resolvePromise(found);
      if (Date.now() > deadline) return reject(new Error(`stdio 响应 ${id} 超时：${stderr.slice(-800)}`));
      setTimeout(poll, 20);
    };
    poll();
  });
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'verify-kit', version: '1.0.0' } } });
    const init = await wait(1);
    if (init.error) throw new Error(`initialize 失败：${JSON.stringify(init.error)}`);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listed = await wait(2);
    if (listed.error) throw new Error(`tools/list 失败：${JSON.stringify(listed.error)}`);
    const tools = listed.result?.tools ?? [];
    if (!Array.isArray(listed.result?.tools)) throw new Error(`tools/list 结果异常：${JSON.stringify(listed).slice(0,1000)}；stderr=${stderr.slice(-1000)}`);
    return tools;
  } finally {
    proc.kill();
    if (proc.exitCode === null && proc.signalCode === null) await new Promise((resolveExit) => {
      proc.once('exit', resolveExit);
      setTimeout(() => { proc.kill(); resolveExit(); }, 2000).unref();
    });
    rmSync(workspace, { recursive: true, force: true });
  }
}

export async function isolatedBuild(root, label) {
  if (!existsSync(join(root, 'plugin/node_modules'))) throw new Error('plugin/node_modules 不存在，无法构建');
  const realModules = realpathSync(join(root, 'plugin/node_modules'));
  const copy = copyForMutation(root, tmpdir());
  const dependencyTarget = join(copy, 'plugin/node_modules');
  const evidence = [];
  try {
    linkDependencies(copy, realModules);
    const built = run(NODE, ['scripts/build.mjs'], { cwd: join(copy, 'plugin'), timeout: 180_000 });
    evidence.push({ label: `${label}-build`, ...built.evidence });
    if (built.status !== 0) throw new Error(`构建失败（exit=${built.status}）`);
    const tools = await toolsList(copy);
    evidence.push({ label: `${label}-tools-list`, command: `${NODE} plugin/dist/mcp/server.mjs`, exitCode: 0, stdout: [`tools/list=${tools.length}`, ...tools.map((t) => t.name)] });
    return { tools, evidence };
  } finally {
    cleanupMutationCopy(copy, dependencyTarget);
  }
}

export function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

export function resolveRoot(value) {
  return resolve(value);
}
