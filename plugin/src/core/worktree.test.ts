import * as childProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyGitStatusError, formatWorktreeLine, parseWorktreeStatus, readWorktreeFacts, worktreeWorkspace } from './worktree.js';
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xc-worktree-'));
  dirs.push(dir);
  return dir;
}
function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(repo, '.git', 'absent-global-config'),
    },
  }).trim();
}
function repo(): string {
  const dir = temp();
  git(dir, ['init', '-b', 'feat-x']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  writeFileSync(join(dir, 'b.txt'), 'b\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  return dir;
}
function indexFacts(dir: string): { mtimeMs: number; hash: string } {
  const path = join(dir, '.git', 'index');
  return { mtimeMs: statSync(path).mtimeMs, hash: createHash('sha256').update(readFileSync(path)).digest('hex') };
}
afterEach(async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  vi.mocked(childProcess.spawn).mockReset().mockImplementation(actual.spawn);
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe('worktree facts: v2 status parsing and read-only behavior', () => {
  it('counts staged, unstaged, untracked and rename; preserves spaces/Chinese; index unchanged', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'staged\n');
    git(dir, ['add', 'a.txt']);
    writeFileSync(join(dir, 'a.txt'), 'staged then unstaged\n');
    git(dir, ['mv', 'b.txt', 'renamed 文件.txt']);
    writeFileSync(join(dir, 'new file.txt'), 'new\n');
    writeFileSync(join(dir, '中文 文件.txt'), 'new\n');
    const before = indexFacts(dir);
    const facts = await readWorktreeFacts(dir);
    expect(facts).toEqual({
      kind: 'git', branch: 'feat-x', head: git(dir, ['rev-parse', 'HEAD']).slice(0, 8),
      staged: 2, unstaged: 1, untracked: 2, total: 4, stashCount: 0,
      paths: ['a.txt', 'renamed 文件.txt', 'new file.txt', '中文 文件.txt'], truncated: 0,
    });
    expect(indexFacts(dir)).toEqual(before);
    expect((await readWorktreeFacts(dir, { maxPaths: 2 })).kind).toBe('git');
    const capped = await readWorktreeFacts(dir, { maxPaths: 2 });
    expect(capped.kind === 'git' && capped.paths).toEqual(['a.txt', 'renamed 文件.txt']);
    expect(capped.kind === 'git' && capped.truncated).toBe(2);
  });
  it('detached HEAD keeps the commit and reports branch null', async () => {
    const dir = repo();
    const head = git(dir, ['rev-parse', 'HEAD']).slice(0, 8);
    git(dir, ['checkout', '--detach']);
    expect(await readWorktreeFacts(dir)).toEqual({
      kind: 'git', branch: null, head, total: 0, staged: 0, unstaged: 0, untracked: 0, stashCount: 0, paths: [], truncated: 0,
    });
  });
  it('counts two stash entries and returns null when stash listing fails', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'one\n'); git(dir, ['stash', 'push', '-m', 'one']);
    writeFileSync(join(dir, 'a.txt'), 'two\n'); git(dir, ['stash', 'push', '-m', 'two']);
    expect(await readWorktreeFacts(dir)).toMatchObject({ kind: 'git', stashCount: 2 });
    expect(await readWorktreeFacts(dir, { maxOutputBytes: 80 })).toMatchObject({ kind: 'git', stashCount: null });
  });
  it('includeStash:false skips the repository-wide git stash list', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'one\n'); git(dir, ['stash', 'push', '-m', 'one']);
    vi.mocked(childProcess.spawn).mockClear();
    const facts = await readWorktreeFacts(dir, { includeStash: false });
    expect(facts).toMatchObject({ kind: 'git', stashCount: null });
    const spawnArgs = vi.mocked(childProcess.spawn).mock.calls.map((call) => (call[1] as string[]).join(' '));
    expect(spawnArgs.some((line) => line.includes('stash'))).toBe(false);
  });
  it('initial repository reports an empty head', async () => {
    const dir = temp();
    git(dir, ['init', '-b', 'feat-x']);
    vi.stubEnv('GIT_DIR', join(dir, 'missing'));
    const facts = await readWorktreeFacts(dir);
    expect(facts).toMatchObject({ kind: 'git', branch: 'feat-x', head: '' });
  });
  it('non-git directory degrades to not-git', async () => {
    expect(await readWorktreeFacts(temp())).toEqual({ kind: 'not-git' });
  });
  it('missing git degrades to no-git without throwing', async () => {
    vi.stubEnv('PATH', '');
    expect(await readWorktreeFacts(temp())).toEqual({ kind: 'no-git' });
  });
  it('tiny timeout degrades to timeout without throwing', async () => {
    expect(await readWorktreeFacts(repo(), { timeoutMs: 1 })).toEqual({ kind: 'timeout' });
  });
  it('does not expose worktree file contents', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'secret.txt'), 'not read\n');
    const facts = await readWorktreeFacts(dir);
    expect(JSON.stringify(facts)).not.toContain('not read');
  });
  it('classifies 128 errors and bounds oversized stdout', async () => {
    expect(classifyGitStatusError('fatal: not a git repository')).toEqual({ kind: 'not-git' });
    expect(classifyGitStatusError('fatal: dubious ownership in repository')).toEqual({ kind: 'error', code: 'dubious-ownership' });
    expect(classifyGitStatusError('fatal: cannot change to missing')).toEqual({ kind: 'error', code: 'git-status-failed' });
    expect(await readWorktreeFacts(join(temp(), 'missing'))).toEqual({ kind: 'error', code: 'git-status-failed' });
    expect(await readWorktreeFacts(repo(), { maxOutputBytes: 1 })).toEqual({ kind: 'error', code: 'output-too-large' });
  });
  it('selects related dependency workspaces and rejects unrelated or sibling directories', () => {
    const base = temp();
    const workspace = join(base, 'subrepo');
    expect(worktreeWorkspace(join(base, '.crosschat'), workspace)).toBe(workspace);
    expect(worktreeWorkspace(join(workspace, '.crosschat'), workspace)).toBe(workspace);
    expect(worktreeWorkspace(join(base, 'anchor', '.crosschat'), workspace)).toBeUndefined();
    expect(worktreeWorkspace(join(base, 'other', '.crosschat'), workspace)).toBeUndefined();
    const unrelatedBase = temp();
    expect(worktreeWorkspace(join(unrelatedBase, 'x', '.crosschat'), join(unrelatedBase, 'elsewhere', 'other'))).toBeUndefined();
    expect(worktreeWorkspace(join(base, '.crosschat'))).toBe(base);
  });
  it('counts untracked directories once and sanitizes control characters in JSON paths', async () => {
    const dir = repo();
    mkdirSync(join(dir, 'newdir'));
    writeFileSync(join(dir, 'newdir', 'a.txt'), 'a');
    writeFileSync(join(dir, 'newdir', 'b.txt'), 'b');
    expect(await readWorktreeFacts(dir)).toMatchObject({ untracked: 1, paths: ['newdir/'] });
    expect(parseWorktreeStatus('# branch.oid abcdef012345\0# branch.head main\0? bad\nname\0')).toMatchObject({ paths: ['bad name'] });
  });
  it('matches raw paths against the workspace prefix before cleaning display values', () => {
    expect(parseWorktreeStatus('? a\tb/f\0', 8, 'a\tb/')).toMatchObject({
      total: 1, untracked: 1, paths: ['f'], truncated: 0,
    });
  });
  it('skips truncated unmerged records with no path', () => {
    const facts = parseWorktreeStatus('u UU N... 100644 100644 100644 100644 h1 h2 h3\0');
    expect(facts).toMatchObject({ total: 0, staged: 0, unstaged: 0, paths: [] });
  });
  it('parses unmerged paths from field 10', () => {
    expect(parseWorktreeStatus('u UU N... 100644 100644 100644 100644 h1 h2 h3 src/a b.ts\0')).toMatchObject({ paths: ['src/a b.ts'] });
  });
  it('parses a SHA-1 unmerged record with a 40-character object id', () => {
    const h1 = '1'.repeat(40);
    const h2 = '2'.repeat(40);
    const h3 = '3'.repeat(40);
    const facts = parseWorktreeStatus(`u UU N... 100644 100644 100644 100644 ${h1} ${h2} ${h3} src/a.ts\0`);
    expect(facts).toMatchObject({ total: 1, staged: 1, unstaged: 1, paths: ['src/a.ts'] });
    expect(facts.paths[0]).not.toContain(h3);
  });
  it('parses a SHA-256 unmerged record with a 64-character object id without leaking ids into the path', () => {
    const h1 = 'a'.repeat(64);
    const h2 = 'b'.repeat(64);
    const h3 = 'c'.repeat(64);
    const facts = parseWorktreeStatus(`u UU N... 100644 100644 100644 100644 ${h1} ${h2} ${h3} src/a.ts\0`);
    expect(facts).toMatchObject({ total: 1, staged: 1, unstaged: 1, paths: ['src/a.ts'] });
    expect(facts.paths[0]).not.toContain(h3);
    expect(facts.paths[0]).not.toMatch(/[0-9a-f]{64}/);
  });
  it('keeps an unmerged path containing spaces complete', () => {
    const h1 = 'd'.repeat(64);
    const h2 = 'e'.repeat(64);
    const h3 = 'f'.repeat(64);
    const facts = parseWorktreeStatus(`u UU N... 100644 100644 100644 100644 ${h1} ${h2} ${h3} src/中文 空格/a  b.ts\0`);
    expect(facts.paths).toEqual(['src/中文 空格/a  b.ts']);
  });
  it('maps an untracked workspace directory itself to "." instead of an empty path', () => {
    const facts = parseWorktreeStatus('? newdir/\0', 8, 'newdir/');
    expect(facts).toMatchObject({ total: 1, untracked: 1, paths: ['.'], truncated: 0 });
  });
  it('reports the workspace directory itself as "." when it is the untracked entry', async () => {
    const dir = temp();
    git(dir, ['init', '-b', 'feat-x']);
    mkdirSync(join(dir, 'newdir'));
    writeFileSync(join(dir, 'newdir', 'a.txt'), 'a\n');
    const facts = await readWorktreeFacts(join(dir, 'newdir'));
    expect(facts).toMatchObject({
      kind: 'git', branch: 'feat-x', total: 1, staged: 0, unstaged: 0, untracked: 1, paths: ['.'], truncated: 0,
    });
    const line = formatWorktreeLine(facts);
    expect(line).toContain('主要：本目录（整体未跟踪）');
    expect(line).not.toContain('主要：；');
  });
  it('parses a SHA-256 unmerged record from real git output without leaking object ids', async () => {
    const dir = temp();
    git(dir, ['init', '-b', 'feat-x', '--object-format=sha256']);
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a b.txt'), 'base\n');
    git(dir, ['add', '.']);
    git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base']);
    git(dir, ['checkout', '-b', 'other']);
    writeFileSync(join(dir, 'src', 'a b.txt'), 'other\n');
    git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-am', 'other']);
    git(dir, ['checkout', 'feat-x']);
    writeFileSync(join(dir, 'src', 'a b.txt'), 'main\n');
    git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-am', 'main']);
    try {
      git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'merge', 'other']);
    } catch {
      // 预期合并冲突
    }
    const facts = await readWorktreeFacts(dir);
    expect(facts).toMatchObject({
      kind: 'git', branch: 'feat-x', staged: 1, unstaged: 1, total: 1, paths: ['src/a b.txt'], truncated: 0,
    });
    if (facts.kind === 'git') {
      expect(facts.paths.join(' ')).not.toMatch(/[0-9a-f]{64}/);
    }
  });
  it('merge conflicts count as both staged and unstaged once', async () => {
    const dir = repo();
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a b.txt'), 'base\n');
    git(dir, ['add', '.']); git(dir, ['commit', '-m', 'nested']);
    git(dir, ['checkout', '-b', 'other']);
    writeFileSync(join(dir, 'src', 'a b.txt'), 'other\n');
    git(dir, ['commit', '-am', 'other']);
    git(dir, ['checkout', 'feat-x']);
    writeFileSync(join(dir, 'src', 'a b.txt'), 'main\n');
    git(dir, ['commit', '-am', 'main']);
    try {
      execFileSync('git', ['-C', dir, 'merge', 'other'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      // 预期合并冲突
    }
    const facts = await readWorktreeFacts(dir);
    expect(facts).toMatchObject({ kind: 'git', staged: 1, unstaged: 1, total: 1, paths: ['src/a b.txt'] });
  });
  it('limits status to a nested workspace and displays paths relative to it', async () => {
    const dir = repo();
    const nested = join(dir, 'packages', '中文 空格', 'app');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'inside.txt'), 'base\n');
    git(dir, ['add', '.']); git(dir, ['commit', '-m', 'nested workspace']);
    writeFileSync(join(nested, 'inside.txt'), 'staged\n');
    git(dir, ['add', 'packages/中文 空格/app/inside.txt']);
    writeFileSync(join(nested, 'inside.txt'), 'staged then unstaged\n');
    writeFileSync(join(nested, 'new.txt'), 'new\n');
    writeFileSync(join(dir, 'a.txt'), 'outside\n');
    writeFileSync(join(dir, 'outside-new.txt'), 'outside\n');
    const facts = await readWorktreeFacts(nested);
    expect(facts).toMatchObject({
      kind: 'git', branch: 'feat-x', total: 2, staged: 1, unstaged: 1, untracked: 1,
      paths: ['inside.txt', 'new.txt'], truncated: 0,
    });
    const line = formatWorktreeLine(facts);
    expect(line).toContain('本目录未提交 2 处');
    expect(line).toContain('主要：inside.txt、new.txt');
    expect(line).not.toContain('packages/中文 空格/app/');
    expect(line).not.toContain('outside');
  });
  it('keeps counts and marks a distinct path error when prefix sampling fails', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    const spawn = vi.mocked(childProcess.spawn);
    const realSpawn = spawn.getMockImplementation()!;
    spawn.mockImplementation(((command: string, args: string[], options: childProcess.SpawnOptions) => {
      if (args.includes('--show-prefix')) {
        const child = new EventEmitter() as childProcess.ChildProcess;
        child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
        queueMicrotask(() => child.emit('close', 1, null));
        return child;
      }
      return realSpawn(command, args, options);
    }) as typeof childProcess.spawn);
    const facts = await readWorktreeFacts(dir);
    expect(facts).toMatchObject({
      kind: 'git', branch: 'feat-x', total: 1, staged: 0, unstaged: 1, untracked: 0,
      stashCount: 0, paths: [], truncated: 0, pathError: 'git-prefix-failed',
    });
  });
  it('counts a rename leaving the workspace as one deletion without exposing the destination', async () => {
    const dir = repo();
    const nested = join(dir, 'nested');
    mkdirSync(nested);
    writeFileSync(join(nested, 'inside.txt'), 'base\n');
    git(dir, ['add', '.']); git(dir, ['commit', '-m', 'nested rename']);
    git(dir, ['mv', 'nested/inside.txt', 'outside.txt']);
    expect(await readWorktreeFacts(nested)).toMatchObject({
      kind: 'git', total: 1, staged: 1, unstaged: 0, paths: ['inside.txt'], truncated: 0,
    });
  });
  it('starts all three git probes with the same timeout and degrades a hung status to timeout', async () => {
    const spawn = vi.mocked(childProcess.spawn);
    const timeouts: number[] = [];
    spawn.mockImplementation(((_command: string, _args: string[], options: childProcess.SpawnOptions) => {
      timeouts.push(options.timeout!);
      const child = new EventEmitter() as childProcess.ChildProcess;
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
      setTimeout(() => child.emit('close', null, 'SIGKILL'), options.timeout);
      return child;
    }) as typeof childProcess.spawn);
    const started = Date.now();
    expect(await readWorktreeFacts(temp(), { timeoutMs: 20 })).toEqual({ kind: 'timeout' });
    expect(timeouts).toEqual([20, 20, 20]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('counts one MM record once in the displayed uncommitted total', () => {
    const facts = parseWorktreeStatus('1 MM N... 100644 100644 100644 h1 h2 src/a.ts\0');
    expect(facts).toMatchObject({ total: 1, staged: 1, unstaged: 1 });
    expect(formatWorktreeLine(facts, false)).toContain('本目录未提交 1 处（已暂存 1 / 未暂存 1 / 未跟踪 0）');
  });
});
