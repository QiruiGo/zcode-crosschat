# RELEASING：发布 runbook（DESIGN-V0.4 §3 的可执行版）

> 红线（RELEASE-RECON 实测）：① `gh release create --target` 必须传 commit SHA（tag 名 422）；
> ② 禁用 `gh release delete`（连带删远程 tag）；改资产用 `gh release upload --clobber`；
> ③ 直接创建正式 release（draft 资产对匿名 404）；
> ④ git 协议不通时用 Git Data API 快进推送（§5.1），不强推、不改全局代理配置。

> **版本占位**：下文 `<VER>` = 本次发布版本号（如 `v0.5.0`），`<VERNUM>` = 去掉 `v` 的版本号（如 `0.5.0`）。
> 每次发布前先把 `<VER>` / `<VERNUM>` 替换为实值——占位未替换即发布是本 runbook 唯一的硬性失败模式。

## 1. 前置（全部满足才开工）
- [ ] 本版功能与文档已合入 main（README 与 docs 反映本版能力；本机路径/会话 id 等敏感信息不入库）
- [ ] `cd plugin && npm run typecheck && npm test` 全绿（上一版基线不回退：v0.9.2 全量 = 118 文件 / 1999 例，口径见 `plugin/vitest.config.ts` 注释；默认不重试（vitest 配置 retry 0）；失败必须修复后重跑，不得靠重试放行）
- [ ] 跨阶段矩阵门禁通过：`cd plugin && npx vitest run --retry=0 src/engine/wake-attempt-matrix.test.ts src/mcp/approval-recovery-matrix.test.ts`；关键并发矩阵重复至少 20 次，Windows 专属清扫与至少一个大小写敏感平台的完整回归均有实际执行证据，跳过的平台用例不计为通过
- [ ] 矩阵覆盖仍包含唤醒签票、抢占、终止、重试与补偿，以及审批半提交、恢复、回执确认、撤回和清扫的相邻阶段；新增缺口已通过场景参数补入，夹具证据未发现未解释的副作用
- [ ] 矩阵具备变异敏感性证据：在仓库外副本分别破坏抢占租约 owner 校验与审批旧文件恢复身份，对应矩阵必须变红；原始通过与恢复后结果均已记录
- [ ] `docs/RELEASE-RECON.md` 已提交；README 走查通过（DESIGN-V0.4 §4.5 检查单）

## 2. 版本冻结（唯一写入窗口）
1. `plugin/.zcode-plugin/plugin.json` version → `<VERNUM>`
2. `marketplace.json` plugins[0].version → `<VERNUM>`
3. `plugin/package.json` version → `<VERNUM>`
4. `plugin/package-lock.json` 根 `version` 与 `packages[""].version` → `<VERNUM>`
5. `plugin/src/core/version.ts` 的共享常量 `PLUGIN_VERSION` → `"<VERNUM>"`（MCP 握手与 SessionStart 登记共用此来源，勿在 `server.ts` 写版本字面量）
6. 检查 `git diff --name-only` 与 `git ls-files --others --exclude-standard`，确认只有本版文件；
   按明确路径暂存并提交（示例路径须替换为实际清单，禁止 `git add -A` / `git add .`）：
   `git add <path>... && git commit`
   → 记录 SHA：`git rev-parse HEAD`（步骤 5 要用）
   → 创建附注标签：`git tag -a <VER> -m "zcode-crosschat <VER>"`

## 3. 打包
    node scripts/pack-release.mjs <VER> [--keep-stage]
（脚本自断言六处版本一致：三份元数据（`plugin/.zcode-plugin/plugin.json`、`marketplace.json`、`plugin/package.json`）、锁文件两处（`plugin/package-lock.json` 根 `version` 与 `packages[""].version`），以及 `plugin/src/core/version.ts` 的 `PLUGIN_VERSION`；另断言 `server.ts` 的 `SERVER_VERSION` 引用该共享常量。v0.9.4 瘦身后依次执行：
① worktree 导出 tag 树（git 调用带 `-c core.autocrlf=false`——不变式「包内无 CRLF」，
   Git for Windows 安装级 autocrlf=true 会把 LF blob 检出成 CRLF）；
② `npm ci --no-audit --no-fund → npm run build → npm prune --omit=dev`（build 依赖 devDependencies 的 esbuild）；
③ 裁包：移走 `plugin/node_modules`、`src/**/*.test.ts`、`plugin/vitest.config.ts`，以及只被测试引用的 `scripts/verify-kit/`、`scripts/verify-kit.test.mjs`、`plugin/src/test-setup/`、`plugin/src/mcp/peer-envelope-v01012-child.ts`、`plugin/src/mcp/write-overlap-golden.json`（dist 自包含 + 测试运行时零加载；清单路径缺项即失败；`plugin/scripts/build.mjs`、`tsconfig.json`、src 生产文件保留）；
④ 自包含冒测：在**无 node_modules** 的树上跑 dist import（IMPORT_OK）+ MCP stdio 握手
   `tools/list` 恰 10——零件箱缺失即打包失败；
⑤ CRLF 全树兜底扫描；⑥ `tar czf` + SHA256（`<hex>  <文件名>`，sha256sum -c 兼容）。
打包后不带 `--numeric-owner` 再读 tar 清单，确认头部没有用户名与组名、所有条目属主与组均为 0/0；冒测在系统临时目录的独立场景中运行，场景根若含 `.crosschat` 段会直接失败，失败也会先清理场景再非零退出。
`--keep-stage` 仅用于失败排障；正常发布不传。硬指标：包 ≤8 MB、文件数 ≤300、README ≤220 行（步骤 4 实测）。）

## 4. 本地验证（上传前）
- `tar -tzf .scratch-release/zcode-crosschat-<VERNUM>-prebuilt-slim.tar.gz | head`
  → 顶层 `zcode-crosschat-<VERNUM>/`，含 `marketplace.json` 与 `plugin/dist/mcp/server.mjs`
- 瘦身后形态（v0.9.4 B1/B2，逐条实测记入验收证据）：
  - `tar -tzf … | grep -c node_modules` → **0**；`tar -tzf … | grep -c "\.test\.ts"` → **0**
  - `tar -tzf … | grep -c -E 'verify-kit|test-setup|peer-envelope-v01012-child|write-overlap-golden.json'` → **0**
  - 文件数 ≤300：`tar -tzf … | wc -l`（v0.9.3 树实测 148）
  - 体积 ≤8 MB：`ls -l` 看字节数（v0.9.3 树实测 1.69 MB；解包后 5.9 MB）
  - README ≤220 行：解包后 `wc -l README.md`（v0.9.3 树为搬迁前旧文；v0.9.4 起 ≤220）
  - 包内无 CRLF：`grep -rl $'\r' <解包目录>` 为空
  - 生产文件在场：`plugin/dist/{mcp/server.mjs,mcp/wake-helper.mjs,hooks/*.mjs}`、`plugin/hooks/hooks.json`、
    `plugin/skills/`（2）、`plugin/commands/`（8）、`docs/`、`plugin/src` 生产文件（85）、`README.md`、`LICENSE`
- 隔离装一次：预构建包**不需要 npm install**（dist 自包含，零件箱已裁）。必须在临时空目录中同时重写
  Windows 的 `HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`（POSIX 只需 `HOME`），再调用宿主 CLI；
  这些变量要在同一条命令链中生效，不能只改其中一个。通用 Bash 示例（`<解包目录>` 换成实际绝对路径）：

  ```bash
  smoke_root="$(mktemp -d)"
  mkdir -p "$smoke_root/home" "$smoke_root/appdata" "$smoke_root/localappdata"
  (
    export HOME="$smoke_root/home" USERPROFILE="$smoke_root/home"
    export APPDATA="$smoke_root/appdata" LOCALAPPDATA="$smoke_root/localappdata"
    zcode plugins marketplace add "<解包目录>" &&
      zcode plugins install zcode-crosschat@dev-zcode-crosschat &&
      zcode plugins validate "<解包目录>" &&
      zcode plugins list
  )
  status=$?
  rm -rf "$smoke_root"
  [ "$status" -eq 0 ]
  ```

  `plugins list` 应显示 `[enabled]`，且 hooks/skills/commands 随安装物化。
  **不使用 `ZCODE_STORAGE_DIR` 做隔离**：它只隔离插件注册表、会话库等，不隔离 `config.json` 与宿主日志；
  空存储中的插件钩子不会进入宿主钩子链，验证会漏掉真实接线，甚至执行用户真实配置里的钩子。

## 5. 发布

    git push origin main <VER>
    gh release create <VER> --target <步骤2的SHA> --title "zcode-crosschat <VER>" \
      --notes-file .scratch-release/notes-<VER>.md
    gh release upload <VER> \
      .scratch-release/zcode-crosschat-<VERNUM>-prebuilt-slim.tar.gz \
      .scratch-release/zcode-crosschat-<VERNUM>-prebuilt-slim.tar.gz.sha256

### 5.1 git 推送不通时的替代通道（Git Data API）

`github.com` 的 git 协议被重置、但 API 可达时，可用 `gh api` 逐对象推送。先演练本地提交，
确认其 parent 等于远端 `main`；只允许 fast-forward，禁止强推。下列 `<COMMIT>` 是本地发布提交，
`<PARENT>` 是远端原 `main`，`tree.json` 须列出本版全部变更路径及各自 blob SHA。

```bash
repo=QiruiGo/zcode-crosschat
remote_sha="$(gh api "repos/$repo/git/ref/heads/main" --jq .object.sha)"
test "<PARENT>" = "$remote_sha" || exit 1

# 对每个变更文件创建 blob，记录返回的 sha；二进制文件须先 base64 编码。
gh api "repos/$repo/git/blobs" --method POST \
  -F content=@<file> -f encoding=utf-8 --jq .sha
# 二进制文件改用：-f content=<base64> -f encoding=base64
base_tree="$(gh api "repos/$repo/git/commits/$remote_sha" --jq .tree.sha)"
# tree.json: {"base_tree":"<base-tree-sha>","tree":[{"path":"<path>","mode":"100644","type":"blob","sha":"<blob-sha>"}]}
# 删文件时对应条目的 sha 写 null。
tree_sha="$(gh api "repos/$repo/git/trees" --method POST \
  --input tree.json --jq .sha)"
commit_sha="$(gh api "repos/$repo/git/commits" --method POST \
  -f tree="$tree_sha" -f "parents[]=$remote_sha" \
  -f message="<提交说明>" --jq .sha)"

# 推送前核对树与远端 ref；任一项不符即停止。
test "$(git rev-parse '<COMMIT>^{tree}')" = "$tree_sha" || exit 1
test "$(gh api "repos/$repo/git/commits/$commit_sha" --jq .tree.sha)" = "$tree_sha" || exit 1
test "$(gh api "repos/$repo/git/ref/heads/main" --jq .object.sha)" = "$remote_sha" || exit 1
gh api "repos/$repo/git/refs/heads/main" --method PATCH \
  -f sha="$commit_sha" -F force=false --silent

# 附注标签：先建 tag object，再建 tag ref；不得用轻量 ref 代替。
gh api "repos/$repo/git/tags" --method POST \
  -f tag='<VER>' -f message="zcode-crosschat <VER>" \
  -f object="$commit_sha" -f type=commit --jq .sha
gh api "repos/$repo/git/refs" --method POST \
  -f ref='refs/tags/<VER>' -f sha='<tag-object-sha>' --silent
gh api "repos/$repo/git/ref/tags/<VER>" --jq '.object.type, .object.sha'
```

Git Bash 会改写以 `/` 开头的 API 端点，故端点不写前导斜杠。发布后复核远端 `main` 的 tree SHA、
发布提交 SHA 与 tag object 指向的 commit SHA。Release 用 `gh release create <VER> --target <commit-sha>`
绑定发布提交；更新资产用 `gh release upload --clobber`，**绝不执行 `gh release delete`**。

## 6. 发布后自检（输出全部记入验收证据）
    gh release view <VER> --json isDraft,tagName,assets   # isDraft=false、两资产在、body 含 SHA256
    # 匿名下载（无凭证语义；保留资产原名——.sha256 内记录的是原名，改名后 -c 会 FAILED open or read，复核轮 F1 实测）：
    curl -LO <browser_download_url> && sha256sum -c *.sha256
    # 解包 → 按 §4 的 HOME 四件套隔离 → marketplace add → install → plugins list [enabled]

## 7. 从源码安装与安装 FAQ（v0.9.4 B3：自 README 搬迁，逐条比对零丢失）

### 没有合适的 Release 资产？从源码安装（开发者路径）

```bash
git clone https://github.com/QiruiGo/zcode-crosschat.git
cd zcode-crosschat/plugin
npm install && npm run build
```

然后回到 README「快速开始」第 2 步，把「解包目录」换成克隆的仓库根目录。**顺序红线：必须先 `npm install && npm run build` 再添加市场**——安装是纯目录拷贝，源码形态不先构建会得到一个「安装显示正常、实际不可用」的插件（缺构建产物且零报错）。GitHub 直连不畅时的兜底通道（实测更稳）：`curl -L -o zcode-crosschat.tar.gz https://codeload.github.com/QiruiGo/zcode-crosschat/tar.gz/refs/heads/main`，解包后同样**先构建再添加**。

### 常见问题（FAQ）

**`zcode: command not found`？** zcode CLI 不在 PATH，它是桌面版内置入口。按「快速开始第 2 步」的方式调用（可执行文件 + 入口脚本，Git Bash 函数或 PowerShell 函数任选）；安装目录定位法同处（默认 `%LOCALAPPDATA%\Programs\ZCode`，否则用注册表 Uninstall 项反推）。

**`npm install` 报 esbuild 的 allowScripts 警告？** npm 较新版本的安装脚本审批提示，**可忽略**（实测不影响构建）——只有从源码安装的开发者路径会遇到。

**装完想更新？** 解包目录/克隆目录是市场源（添加市场时做快照），**删除后无法更新**，请长期保留。出新版后：下载新 Release 资产 → 解包到新目录 → `plugins marketplace add <新解包目录>`（刷新快照）→ `plugins install zcode-crosschat@dev-zcode-crosschat`（版本递增触发重新物化）。从源码更新则需先递增 `plugin/.zcode-plugin/plugin.json` 与 `marketplace.json` 的 `version` 再重装，否则宿主不会重新物化。

**GitHub 访问不畅？** Release 资产下载失败可换时间重试；或用实测更稳的源码压缩包兜底：`curl -L -o zcode-crosschat.tar.gz https://codeload.github.com/QiruiGo/zcode-crosschat/tar.gz/refs/heads/main`（解包后按开发者路径先构建再添加）。注意 `plugins marketplace add QiruiGo/zcode-crosschat` 这种让 zcode 内部克隆的形态只认 `ZCODE_HTTP_PROXY` 环境变量。
