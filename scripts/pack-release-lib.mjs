import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, resolve, dirname, delimiter } from 'node:path';

/** 创建深于状态根向上发现上限的独立冒测场景；不读取执行者的会话锚。 */
export function createSmokeWorkspace(parent = tmpdir()) {
  const root = mkdtempSync(join(parent, 'zcode-crosschat-pack-smoke-'));
  if (resolve(root).split(/[\\/]/).includes('.crosschat')) {
    rmSync(root, { recursive: true, force: true });
    throw new Error('冒测场景根位于 .crosschat 路径段内，请更换 TEMP/TMP 后重试');
  }
  let cwd = root;
  for (let i = 0; i < 14; i += 1) {
    cwd = join(cwd, 's');
    mkdirSync(cwd);
  }
  const appData = join(root, 'AppData', 'Roaming');
  const localAppData = join(root, 'AppData', 'Local');
  const temp = join(root, 'tmp');
  const messagingDir = join(root, 'peer-state');
  const pluginData = join(root, 'plugin-data');
  for (const dir of [appData, localAppData, temp, messagingDir, pluginData]) mkdirSync(dir, { recursive: true });

  const rootPath = parse(root).root;
  const env = {
    SystemRoot: process.env.SystemRoot ?? '',
    WINDIR: process.env.WINDIR ?? '',
    COMSPEC: process.env.ComSpec ?? '',
    PATH: process.env.PATH ?? '',
    HOME: root,
    USERPROFILE: root,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    HOMEDRIVE: rootPath.replace(/[\\/]$/, ''),
    HOMEPATH: root.slice(rootPath.length - 1),
    TEMP: temp,
    TMP: temp,
    XC_MESSAGING_DIR: messagingDir,
    ZCODE_PLUGIN_DATA: pluginData,
  };
  return { root, cwd, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** 冒测无论成功或失败都先清理场景，再把失败交给调用方统一以非零码退出。 */
export async function runIsolatedSmoke(workspace, runChecks) {
  try {
    return await runChecks();
  } finally {
    workspace.cleanup();
  }
}

/** 固定发布包的数字属主参数；顶层目录相对 outDir，避免 Windows 路径被 tar 当远端主机。 */
export function archiveArgs(_assetName, topDir) {
  return ['--owner=0', '--group=0', '--numeric-owner', topDir];
}

/** tar -tvzf（不加 --numeric-owner）的每个条目都须显示 0/0（GNU tar）或 0 0（bsdtar），以确认头部没有用户名与组名。 */
export function tarOwnersAreZero(listing) {
  const lines = listing.split(/\r?\n/).filter((line) => line.trim() !== '');
  return lines.length > 0 && lines.every((line) =>
    /^[\-dlbcpsh][rwxStTs-]{9}[+.*]?\s+(?:0\/0|0\s+0)(?:\s|$)/.test(line));
}

/** Windows 优先用 Git for Windows 的 GNU tar；直接调用可绕过 cmd 对 bsdtar 的解析。 */
export function resolveTarCommand() {
  if (process.platform !== 'win32') return 'tar';
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true });
  if (git.status === 0) {
    const candidate = resolve(git.stdout.trim(), '../../../usr/bin/tar.exe');
    if (existsSync(candidate)) return candidate;
  }
  return 'tar';
}

/** GNU tar 通过 PATH 调用 gzip；把 Git 自带 bin 放在首位，避免全量测试环境缺 gzip。 */
export function tarProcessEnv() {
  const env = { ...process.env };
  const tar = resolveTarCommand();
  if (process.platform === 'win32' && tar !== 'tar') {
    const bin = dirname(tar);
    env.PATH = env.PATH ? `${bin}${delimiter}${env.PATH}` : bin;
  }
  return env;
}
