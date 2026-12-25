/**
 * 交接包与检查点的只读工作树事实。
 *
 * 状态事实只来自一个限定当前目录的 `git status --porcelain=v2 -z --branch -- .`
 * 子进程；仓库前缀与 stash 计数来自另两个并行子进程（`includeStash:false` 时跳过
 * 整仓 `git stash list`，持久检查点用它——检查点既不列路径也不展示 stash），各自使用
 * 同一 3 秒启动超时预算。
 * `--no-optional-locks` 防止 Git 刷新 `.git/index`。不输出文件内容，
 * 但 Git 为判定变更可能读取并哈希已修改文件；失败均安静降级并给出稳定判别。
 */
import { spawn } from 'node:child_process';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
// git 事实的 total 独立按状态条目累计；staged/unstaged/untracked 三类可重叠，不以三类求和代替 total。
export type WorktreeFacts =
  | { kind: 'git'; branch: string | null; head: string; total: number; staged: number; unstaged: number; untracked: number; stashCount: number | null; paths: string[]; truncated: number; pathError?: string }
  | { kind: 'not-git' }
  | { kind: 'workspace-unrelated' }
  | { kind: 'no-git' }
  | { kind: 'timeout' }
  | { kind: 'error'; code: string };
export interface ReadWorktreeOptions {
  timeoutMs?: number; maxPaths?: number; maxOutputBytes?: number;
  /** 是否运行整仓 `git stash list`（缺省 true；持久检查点传 false）。 */
  includeStash?: boolean;
}
const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_PATHS = 8;
const MAX_OUTPUT_BYTES = 1024 * 1024; const MAX_STDERR_BYTES = 4 * 1024;
/** 状态根位于工作区内或工作区位于状态根父目录内时，优先使用工具依赖的工作区；无目录关系返回 undefined。
 *  状态根的父目录被当作项目根，其下的目录都算相关；未提供工作区时回退到状态根所在目录。 */
export function worktreeWorkspace(stateRoot: string, workspace?: string): string | undefined {
  if (workspace !== undefined && workspace !== '') {
    const root = resolve(stateRoot);
    const ws = resolve(workspace);
    if (within(ws, root) || within(dirname(root), ws)) return workspace;
    return undefined;
  }
  return dirname(stateRoot);
}
function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}
function cleanPath(path: string): string {
  return path.replace(/[\u0000-\u001f\u007f]+/g, ' ');
}
/** porcelain 路径相对仓库根；限定工作区后去掉前缀，只展示当前目录内路径。 */
function workspacePath(path: string, prefix: string): string | null {
  if (prefix === '') return cleanPath(path);
  if (!path.startsWith(prefix)) return null;
  const scoped = path.slice(prefix.length);
  // 工作区目录本身整体未跟踪时，porcelain 给出目录项本身（如 `? newdir/` 配前缀 `newdir/`）。
  return scoped === '' ? '.' : cleanPath(scoped);
}
export function classifyGitStatusError(stderr: string): WorktreeFacts {
  const text = stderr.toLowerCase();
  if (text.includes('not a git repository')) return { kind: 'not-git' };
  if (text.includes('dubious ownership') || text.includes('safe.directory')) {
    return { kind: 'error', code: 'dubious-ownership' };
  }
  return { kind: 'error', code: 'git-status-failed' };
}
/** 解析 v2 -z 记录；分类计数可重叠，total 独立按状态条目累计。 */
export function parseWorktreeStatus(output: string, maxPaths = DEFAULT_MAX_PATHS, prefix = ''): Extract<WorktreeFacts, { kind: 'git' }> {
  const records = output.split('\0');
  let branch: string | null = null;
  let head = '';
  let total = 0;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  const stagedPaths: string[] = [];
  const unstagedPaths: string[] = [];
  const untrackedPaths: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (record === '') continue;
    if (record.startsWith('# branch.oid ')) {
      const oid = record.slice('# branch.oid '.length);
      head = oid === '(initial)' ? '' : oid.slice(0, 8);
      continue;
    }
    if (record.startsWith('# branch.head ')) {
      const value = record.slice('# branch.head '.length);
      branch = value === '(detached)' ? null : value;
      continue;
    }
    if (record.startsWith('#') || record.startsWith('!')) continue;
    if (record.startsWith('? ')) {
      const path = workspacePath(record.slice(2), prefix);
      if (path === null) continue;
      total += 1;
      untracked += 1;
      untrackedPaths.push(path);
      continue;
    }
    let xy: string;
    let path: string;
    if (record.startsWith('2 ')) {
      const fields = record.split(' ');
      xy = fields[1] ?? '';
      path = fields.slice(9).join(' ');
      index += 1; // 原路径记录属于当前重命名或复制
    } else if (record.startsWith('u ')) {
      const fields = record.split(' ');
      xy = fields[1] ?? '';
      // v2 未合并记录固定 10 个字段（u xy sub m1 m2 m3 mW h1 h2 h3 path），
      // 对象号长度随仓库对象格式变化（SHA-1 40 位 / SHA-256 64 位），路径恒从下标 10 开始。
      path = fields.slice(10).join(' ');
      if (fields.length < 11 || path.trim() === '') continue;
      const scopedPath = workspacePath(path, prefix);
      if (scopedPath === null) continue;
      total += 1;
      staged += 1;
      unstaged += 1;
      stagedPaths.push(scopedPath);
      continue;
    } else if (record.startsWith('1 ')) {
      const fields = record.split(' ');
      xy = fields[1] ?? '';
      path = fields.slice(8).join(' ');
    } else {
      continue;
    }
    const x = xy[0] ?? ' ';
    const y = xy[1] ?? ' ';
    const changedX = x !== ' ' && x !== '.' && x !== '?' && x !== '!';
    const changedY = y !== ' ' && y !== '.' && y !== '?' && y !== '!';
    const scopedPath = workspacePath(path, prefix);
    if (scopedPath === null) continue;
    total += 1;
    if (changedX) staged += 1;
    if (changedY) unstaged += 1;
    if (changedX) stagedPaths.push(scopedPath);
    else if (changedY) unstagedPaths.push(scopedPath);
  }
  const ordered = [...stagedPaths, ...unstagedPaths, ...untrackedPaths];
  const unique = [...new Set(ordered)];
  const limit = positiveInt(maxPaths, DEFAULT_MAX_PATHS);
  return {
    kind: 'git',
    branch,
    head,
    total,
    staged,
    unstaged,
    untracked,
    stashCount: null,
    paths: unique.slice(0, limit),
    truncated: Math.max(0, unique.length - limit),
  };
}
function readStashCount(workspace: string, env: NodeJS.ProcessEnv, timeoutMs: number, maxOutputBytes: number): Promise<number | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', ['--no-optional-locks', '-C', workspace, 'stash', 'list', '--format=%H'],
        { windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'], env });
    } catch { resolve(null); return; }
    const chunks: Buffer[] = []; let bytes = 0; let tooLarge = false;
    child.stdout!.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxOutputBytes) { tooLarge = true; chunks.length = 0; child.kill('SIGKILL'); }
      else if (!tooLarge) chunks.push(chunk);
    });
    child.once('error', () => resolve(null));
    child.once('close', (code) => {
      if (tooLarge || code !== 0) { resolve(null); return; }
      resolve(Buffer.concat(chunks).toString('utf8').split('\n').filter((line) => line !== '').length);
    });
  });
}
function readWorkspacePrefix(workspace: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', ['--no-optional-locks', '-C', workspace, 'rev-parse', '--show-prefix'],
        { windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'], env });
    } catch { resolve(null); return; }
    const chunks: Buffer[] = []; let bytes = 0; let failed = false;
    child.stdout!.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 4096) { failed = true; chunks.length = 0; child.kill('SIGKILL'); }
      else if (!failed) chunks.push(chunk);
    });
    child.once('error', () => resolve(null));
    child.once('close', (code) => resolve(!failed && code === 0
      ? Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '').replaceAll('\\', '/')
      : null));
  });
}
/** 只读一次工作树事实；所有降级路径均不抛错。 */
export async function readWorktreeFacts(
  workspace: string,
  options: ReadWorktreeOptions = {},
): Promise<WorktreeFacts> {
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxOutputBytes = positiveInt(options.maxOutputBytes, MAX_OUTPUT_BYTES);
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete env[key];
  const stashCount = options.includeStash === false
    ? Promise.resolve<number | null>(null)
    : readStashCount(workspace, env, timeoutMs, maxOutputBytes);
  const workspacePrefix = readWorkspacePrefix(workspace, env, timeoutMs);
  return new Promise((resolve) => {
    const finish = (facts: WorktreeFacts) => {
      void Promise.all([stashCount, workspacePrefix]).then(() => resolve(facts));
    };
    const finishStatus = (output: string) => {
      void Promise.all([stashCount, workspacePrefix]).then(([count, prefix]) => {
        // 计数与路径必须用同一前缀解析；前缀失败时保留已采到的计数，只放弃路径展示。
        const facts = parseWorktreeStatus(output, options.maxPaths, prefix ?? '');
        resolve(prefix === null
          ? { ...facts, stashCount: count, paths: [], truncated: 0, pathError: 'git-prefix-failed' }
          : { ...facts, stashCount: count });
      });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        'git',
        [
          '--no-optional-locks', '-C', workspace, 'status', '--porcelain=v2', '-z',
          '--branch', '--untracked-files=normal', '--', '.',
        ],
        { windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'], env },
      );
    } catch {
      finish({ kind: 'error', code: 'spawn_failed' });
      return;
    }
    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputTooLarge = false;
    child.stdout!.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        outputTooLarge = true;
        chunks.length = 0;
        child.kill('SIGKILL');
      } else if (!outputTooLarge) chunks.push(chunk);
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      const kept = chunk.subarray(0, Math.max(0, MAX_STDERR_BYTES - stderrBytes));
      stderrBytes += kept.length;
      if (kept.length > 0) stderrChunks.push(kept);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ENOENT' ? { kind: 'no-git' } : { kind: 'error', code: 'spawn_failed' });
    });
    child.once('close', (code, signal) => {
      if (outputTooLarge) {
        finish({ kind: 'error', code: 'output-too-large' });
        return;
      }
      if (signal === 'SIGKILL') {
        finish({ kind: 'timeout' });
        return;
      }
      if (code === 128) {
        finish(classifyGitStatusError(Buffer.concat(stderrChunks).toString('utf8')));
        return;
      }
      if (code !== 0) {
        finish({ kind: 'error', code: 'git-status-failed' });
        return;
      }
      finishStatus(Buffer.concat(chunks).toString('utf8'));
    });
  });
}
/** 交接包与检查点共用的单行展示；绝不包含文件内容。 */
export function formatWorktreeLine(facts: WorktreeFacts, includePaths = true, includeStash = includePaths): string {
  if (facts.kind === 'not-git') return '工作树：非 git 工作区';
  if (facts.kind === 'workspace-unrelated') return '工作树：工作区与状态根无目录关系，未采样';
  if (facts.kind === 'no-git') return '工作树：未安装 git';
  if (facts.kind === 'timeout') return '工作树：读取超时';
  if (facts.kind === 'error') return '工作树：读取失败';
  const where = facts.branch ?? '游离 HEAD';
  const at = facts.head === '' ? '尚无提交' : `@ ${facts.head}`;
  // total 独立按状态条目累计；三类分类计数可能重叠（如同一文件 MM）。
  const counts = `本目录未提交 ${facts.total} 处（已暂存 ${facts.staged} / 未暂存 ${facts.unstaged} / 未跟踪 ${facts.untracked}）`;
  const stash = includeStash && facts.stashCount !== null ? `；stash ${facts.stashCount} 条（整仓）` : '';
  const displayPaths = facts.paths.map((path) => (path === '.' ? '本目录（整体未跟踪）' : path));
  const paths = includePaths && displayPaths.length > 0
    ? `；主要：${displayPaths.join('、')}${facts.truncated > 0 ? ` 等 ${facts.truncated} 处` : ''}`
    : '';
  return `工作树：${where} ${at}（整仓）；${counts}${stash}${paths}`;
}
