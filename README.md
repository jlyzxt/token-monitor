# Token Monitor 本地维护版

这是 [Javis603/token-monitor](https://github.com/Javis603/token-monitor) 的个人 fork。原项目统计 AI 工具的 Token 用量和费用，并提供额度卡片、历史趋势与多设备同步。本 fork 不重新实现这些功能：它只改变指定场景的**额度来源**。Token 用量与订阅剩余额度是两套数据，不能互相换算。

## 分支与工作方式

- [jlyzxt/token-monitor](https://github.com/jlyzxt/token-monitor) 的 `dev-local` 是唯一长期自定义开发分支，包含 Mac CCGuard、Windows WSL 本地缓存与 Windows Hub-only 改动。从它开临时分支，验证后合回。
- `main` 只用来跟踪官方上游，不放 fork 定制，不把自定义分支推到上游。不用强推。官方发布和本 fork 的本地包是两回事。
- 开工先看 `git status --short --branch`，在改动前定位入口和关联测试。优先改对应平台的代码，不顺手改 Hub 协议、Worker、共享额度协议、发布流程或另一平台的默认行为。不要提交真实缓存、凭据、运行日志、数据库或打包产物。

## Mac：CCGuard 本地额度，兼任 Hub

- 日用包为独立的 **Token Monitor CCGuard**（`com.javis.tokenmonitor.ccguard`），通常在 `/Applications`；它自己的应用数据在 `~/Library/Application Support/Token Monitor CCGuard`。不使用官方自动更新，不带上游 macOS 小组件。
- CCGuard 是单独维护的缓存生产者。Token Monitor 只读取 `~/Library/Application Support/CCGuard Quota/usage.json`，不再按 15 分钟硬过期，而是按各窗口的 `resets_at` 判断是否已重置。刷新 Token Monitor 只是重读文件；要得到新数据，刷新 CCGuard。
- 本地模式在缺失、无效时都**不回退**：不请求 Claude/Anthropic，不读取登录凭据、不调用 Claude CLI。保留原生 5 小时/每周卡片、额度历史和趋势，以及本地 Token 统计。默认与 Windows WSL 本地缓存共享同一 `accountKey`，经现有 Hub 实现双向同步；相同观测不重复写入历史。
- 入口：[`localQuota.js`](src/shared/providers/claude/localQuota.js)、[`localQuotaFreshness.js`](src/shared/providers/claude/localQuotaFreshness.js)、[`Claude limits`](src/shared/providers/claude/limits.js)、[`claudeLocalQuota.test.js`](tests/electron/claudeLocalQuota.test.js) 和 [Electron 主进程](src/electron/main.js)。Mac 以现有 Hub 配对向 Windows 提供同步数据；保留已安装 App 的数据目录和配对，别新建第二个 Hub 抢同一端口。

## Windows：WSL 本地缓存与 Hub-only 测试版

- **Claude（WSL 本地缓存）**：前置条件是 WSL 中 CCGuard 的 `quota_statusline.py` 自动将额度写入 `~/.local/share/ccguard-quota/usage.json`。在 Windows 开启「使用 Claude 本地额度缓存」后，只读扫描运行中 WSL 发行版的 `\\wsl$\<distro>\home\<user>\.local\share\ccguard-quota\usage.json`（及 `/root/...`，不唤醒已停止发行版），与 Claude Hub-only 模式互斥。启用后同样禁网、禁读凭据、禁起 CLI、禁轮询服务状态，不回退到本机。与 Mac CCGuard 本地缓存默认共享同一 `accountKey`，经 Hub 双向同步，并以观测时间 `observed_at` 择新，不因设备离线（`device.stale`）而倒退回旧快照。
- **Hub-only 模式**：在 Hub 客户端模式下按提供方选择只读 Hub 来源和指定的 Mac 设备（**Antigravity Hub-only 保持不变**，也保留可选的 Claude Hub-only）。启用后不从本机查额度、登录、读凭据、探测或起 CLI；断网、缺快照、过期时也不回退。Windows 本地 Token 统计和上传、其他未选用 Hub-only 的提供方保持原逻辑。
- **重置周期与过期规则**：Claude 本地缓存不再按 15 分钟强制失效，仅在单窗口跨过 `resets_at` 后于展示层隐藏旧占用并提示「已重置 · 下次使用更新」（全窗口重置时显示「已重置」，不向 SQLite 历史写入假 `0%`）。Antigravity Hub-only 及其他非本地来源遵循 Hub/刷新过期阈值（`max(refreshMs * 2, staleAfterMs)`，默认 10 分钟）。
- 入口：[`localQuota.js`](src/shared/providers/claude/localQuota.js)、[`hubQuotaSource.js`](src/shared/limits/hubQuotaSource.js)、[`statsPresentation.js`](src/electron/limits/statsPresentation.js)、[`claudeLocalQuota.test.js`](tests/electron/claudeLocalQuota.test.js)、[`windowsHubOnlyQuota.test.js`](tests/electron/windowsHubOnlyQuota.test.js)。Windows 定制包与 Mac 保持一致，命名为 **Token Monitor CCGuard**（`com.javis.tokenmonitor.ccguard`，数据目录 `%APPDATA%\Token Monitor CCGuard`），独立于官方日用版且不走官方更新。还需在 Windows 真机验收；仓库回归不等于系统级网络验收。

## 验证、打包和交付

```sh
npm ci
npm run verify
node --test tests/electron/claudeLocalQuota.test.js tests/electron/windowsHubOnlyQuota.test.js
```

最低 Node.js 22.22.0，优先用 CI 对齐的 Node 22/24。最少验证原生额度、历史、Token 同步互不影响；模拟缓存故障、Hub 断线与恢复、HTTP 可用但 SSE 断开、WSL 未启动、窗口重置感知、跨设备离线择新、Antigravity 过期及设备切换。不用真实 Claude/Antigravity 请求来验证禁网行为，使用注入的请求/CLI 替身或观察客户端。Windows 真机验收应同时复查其他提供方与 Hub 同步。

### CCGuard 云端打包

普通分支推送不会打包。首次使用时，确认 [Fork 的 Actions](https://github.com/jlyzxt/token-monitor/actions) 已启用，目标提交已推到 `dev-local` 并包含[打包工作流](.github/workflows/pack-ccguard.yml)。新建并单独推送 `ccguard-YYYYMMDD-NN` 标签打双端，末尾加 `-mac` 或 `-win` 只打对应平台。每天从 `01` 起跨平台递增，保留旧标签。

```sh
git fetch origin dev-local
git log -1 --oneline origin/dev-local
git ls-remote --tags --refs origin 'ccguard-20261222-*'
# 示例，按实际日期和下一个可用序号修改
tag=ccguard-20261222-01
git tag "$tag" origin/dev-local
git push origin "refs/tags/$tag"
```

登录 GitHub，在 [Actions](https://github.com/jlyzxt/token-monitor/actions) 中按标签找到对应运行，从 Artifacts 下载平台 ZIP（保留 14 天），用 Mac 的 `shasum -a 256` 或 Windows 的 `Get-FileHash` 核对构建摘要中的 SHA256。单端失败可单独重跑该任务。工作流不发布 Release，不自动安装。标签指向的提交决定包内代码，应用版本号可能相同。

### 本地打包与手动替换

- **Mac Apple Silicon:** `npm run pack:mac:ccguard`。输出 `dist/ccguard/mac-arm64/Token Monitor CCGuard.app`，本地 ad-hoc 签名，不是公证发行包。用 `codesign --verify --deep --strict` 和实际 App 的 `CFBundleShortVersionString` 检查产物。可用 `TOKEN_MONITOR_CCGUARD_ELECTRON_DIST` 指向与锁定版本一致的已验证 Electron arm64 ZIP。
- **Windows x64:** 在具备 Windows 打包工具（包括 `csc.exe`）的 Windows 环境运行 `npm run pack:win:ccguard`（保留别名 `pack:win:hub-quota-test`）。只生成绿色目录版 `dist/ccguard/win-unpacked`（并自动尝试重置 NTFS 完整性级别为 `Medium`）。退出旧程序后将旧目录改名备份，再把完整新目录放到原路径，避免残留旧文件。保留数据目录，不覆盖官方安装。
- **Hermes:** 本机定时检查官方稳定发布，以本地 `dev-local` 最新提交和官方发布标签在隔离目录合并，先回归再打 Mac 包。出现冲突、测试失败、签名失败或版本不符就停止，不交付旧包。只通知产物位置，不推送、不自动安装、不重启 Hub。它按官方版本检查，不会因同版本新增提交自动重打；定时脚本不在此仓库。解决上游合并冲突时保留 fork 入口，检查上游新增的文档测试是否依赖已移除的根目录旧 README。
- **人工替换 Mac 包:** 先备份并正常退出 App，再只替换 App，保留数据目录。确认显示版本、Mac Hub 恢复、Windows 收到新数据、新鲜 CCGuard 快照进入 Claude 原生额度卡片，以及 Mac CCGuard 与 Windows WSL 双向 Claude 额度同步正常。

上游技术参考：[架构](docs/architecture.md)、[Hub 同步](docs/architecture/hub-sync.md)、[额度刷新](docs/architecture/limits.md)、[测试](docs/testing.md)、[许可证](LICENSE)。这里是 fork 项目入口；子项目文档及发布工具依赖的说明仍各自维护。
