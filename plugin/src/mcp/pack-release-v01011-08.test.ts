import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type SmokeWorkspace = {
  root: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
};

type ReleaseLib = {
  createSmokeWorkspace: (parent?: string) => SmokeWorkspace;
  runIsolatedSmoke: <T>(workspace: SmokeWorkspace, runChecks: () => T | Promise<T>) => Promise<T>;
  archiveArgs: (assetName: string, topDir: string) => string[];
  tarOwnersAreZero: (listing: string) => boolean;
  resolveTarCommand: () => string;
  tarProcessEnv: () => NodeJS.ProcessEnv;
};

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const libUrl = pathToFileURL(join(repoRoot, 'scripts', 'pack-release-lib.mjs')).href;
let workspace: SmokeWorkspace | undefined;

afterEach(() => {
  workspace?.cleanup();
  workspace = undefined;
});

async function releaseLib(): Promise<ReleaseLib> {
  return await import(libUrl) as ReleaseLib;
}

describe('v0.10.11-08 发布冒测隔离', () => {
  it('场景根深于向上发现上限，HOME 与消息根均在场景内且不继承会话锚', async () => {
    const lib = await releaseLib();
    workspace = lib.createSmokeWorkspace();
    const { root, cwd, env } = workspace;

    expect(relative(root, cwd).split(/[\\/]/).length).toBeGreaterThan(12);
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XC_MESSAGING_DIR', 'TEMP', 'TMP']) {
      expect(env[key], `${key} 应指向隔离场景`).toBeTruthy();
      expect(relative(root, env[key]!).startsWith('..')).toBe(false);
      expect(existsSync(env[key]!)).toBe(true);
    }
    for (const key of ['CLAUDE_SESSION_ID', 'ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR']) {
      expect(env[key], `${key} 不得进入冒测环境`).toBeUndefined();
    }
  });

  it('场景根路径含 .crosschat 段时在建目录前失败并提示更换 TEMP', async () => {
    const lib = await releaseLib();
    workspace = lib.createSmokeWorkspace();
    const parent = join(workspace.root, '.crosschat', 'tmp');
    mkdirSync(parent, { recursive: true });

    expect(() => lib.createSmokeWorkspace(parent)).toThrow(/\.crosschat.*TEMP/);
    const entries = readdirSync(parent);
    expect(entries).toEqual([]);
  });

  it('冒测失败时先清理场景目录，再向调用方抛出失败', async () => {
    const lib = await releaseLib();
    workspace = lib.createSmokeWorkspace();
    const { root } = workspace;

    await expect(lib.runIsolatedSmoke(workspace, async () => {
      throw new Error('probe failed');
    })).rejects.toThrow('probe failed');
    expect(existsSync(root)).toBe(false);
    workspace = undefined;
  });

  it('冒测子进程只看到显式环境，不泄漏执行者自定义变量', async () => {
    const lib = await releaseLib();
    workspace = lib.createSmokeWorkspace();
    const previous = process.env.PACK_RELEASE_SECRET_PROBE;
    process.env.PACK_RELEASE_SECRET_PROBE = 'must-not-leak';
    try {
      const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
        cwd: workspace.cwd,
        env: workspace.env,
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(child.status).toBe(0);
      const seen = JSON.parse(child.stdout) as Record<string, string>;
      expect(seen.PACK_RELEASE_SECRET_PROBE).toBeUndefined();
      expect(seen.CLAUDE_SESSION_ID).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.PACK_RELEASE_SECRET_PROBE;
      else process.env.PACK_RELEASE_SECRET_PROBE = previous;
    }
  });
});

describe('v0.10.11-08 发布包数字属主', () => {
  it('真实 tar 生成的包各条目属主与组均为数字 0，且没有用户名或主机名', async () => {
    const lib = await releaseLib();
    workspace = lib.createSmokeWorkspace();
    const topDir = 'fixture';
    mkdirSync(join(workspace.cwd, topDir));
    writeFileSync(join(workspace.cwd, topDir, 'entry.txt'), 'fixture\n', 'utf8');
    const assetName = 'fixture.tar.gz';
    const tar = lib.resolveTarCommand();
    const tarEnv = lib.tarProcessEnv();
    if (process.platform === 'win32' && tar !== 'tar') expect(tarEnv.PATH).toContain(dirname(tar));
    const created = spawnSync(tar, ['-czf', assetName, ...lib.archiveArgs(assetName, topDir)], {
      cwd: workspace.cwd,
      encoding: 'utf8',
      env: tarEnv,
      windowsHide: true,
    });
    expect(created.status, created.stderr).toBe(0);
    const listed = spawnSync(tar, ['-tvzf', assetName], {
      cwd: workspace.cwd,
      encoding: 'utf8',
      env: tarEnv,
      windowsHide: true,
    });
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout).toContain('fixture/entry.txt');
    expect(listed.stdout).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(lib.tarOwnersAreZero(listed.stdout)).toBe(true);
    expect(lib.tarOwnersAreZero('-rw-r--r-- alice/staff 0 2026-01-01 entry.txt')).toBe(false);
    expect(lib.tarOwnersAreZero('-rw-r--r-- 0/1000 0 2026-01-01 entry.txt')).toBe(false);
  });

  it('属主清单接受权限后缀与硬链接类型，拒绝用户名', async () => {
    const lib = await releaseLib();
    for (const line of [
      '-rw-r--r--+ 0/0 0 2026-01-01 entry.txt',
      '-rw-r--r--. 0/0 0 2026-01-01 entry.txt',
      '-rw-r--r--* 0/0 0 2026-01-01 entry.txt',
      'hrw-r--r-- 0/0 0 2026-01-01 entry.txt',
      'drwxr-xr-x 0 0 2026-01-01 entry.txt',
    ]) {
      expect(lib.tarOwnersAreZero(line), line).toBe(true);
    }
    expect(lib.tarOwnersAreZero('-rw-r--r-- alice/staff 0 2026-01-01 entry.txt')).toBe(false);
    expect(lib.tarOwnersAreZero('-rw-r--r-- alice 0 2026-01-01 entry.txt')).toBe(false);
  });

  it('归档参数固定写入数字属主 0 与数字组 0', async () => {
    const lib = await releaseLib();
    expect(lib.archiveArgs('asset.tar.gz', 'fixture')).toEqual([
      '--owner=0', '--group=0', '--numeric-owner', 'fixture',
    ]);
  });
});
