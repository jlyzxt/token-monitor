# Token Monitor 本地维护版

这是 [Javis603/token-monitor](https://github.com/Javis603/token-monitor) 的个人 fork。原项目统计 AI 工具的 Token 用量和费用，并提供额度卡片、历史趋势与多设备同步。本 fork 不重新实现这些功能：它只改变指定场景的**额度来源**。Token 用量与订阅剩余额度是两套数据，不能互相换算。

## 分支与工作方式

- [jlyzxt/token-monitor](https://github.com/jlyzxt/token-monitor) 的 `dev-local` 是唯一长期自定义开发分支，包含 Mac CCGuard 和 Windows Hub-only 两套改动。从它开临时分支，验证后合回。
- `main` 只用来跟踪官方上游，不放 fork 定制，不把自定义分支推到上游。不用强推。官方发布和本 fork 的本地包是两回事。
- 开工先看 `git status --short --branch`，在改动前定位入口和关联测试。优先改对应平台的代码，不顺手改 Hub 协议、Worker、共享额度协议、发布流程或另一平台的默认行为。不要提交真实缓存、凭据、运行日志、数据库或打包产物。

## Mac：CCGuard 本地额度，兼任 Hub

- 日用包为独立的 **Token Monitor CCGuard**（`com.javis.tokenmonitor.ccguard`），通常在 `/Applications`；它自己的应用数据在 `~/Library/Application Support/Token Monitor CCGuard`。不使用官方自动更新，不带上游 macOS 小组件。
- CCGuard 是单独维护的缓存生产者。Token Monitor 只读取 `~/Library/Application Support/CCGuard Quota/usage.json`，使用 `observed_at` 判新鲜度，快照满 15 分钟即过期。刷新 Token Monitor 只是重读文件；要得到新数据，刷新 CCGuard。
- 本地模式在缺失、无效、过期时都**不回退**：不请求 Claude/Anthropic，不读取登录凭据、不调用 Claude CLI。保留原生 5 小时/每周卡片、额度历史和趋势，以及本地 Token 统计。相同观测不重复写入历史。
- 入口：[`localQuota.js`](src/shared/providers/claude/localQuota.js)、[`Claude limits`](src/shared/providers/claude/limits.js) 和 [Electron 主进程](src/electron/main.js)。Mac 以现有 Hub 配对向 Windows 提供同步数据；保留已安装 App 的数据目录和配对，别新建第二个 Hub 抢同一端口。

## Windows：Hub-only 额度测试版

- 上游 Windows 仅连接 Hub 不会自动禁用本机查询；只需 Token 同步时可继续使用官方客户端并关闭对应本机额度查询。
- fork 的 Windows 测试版在 Hub 客户端模式下按提供方选择只读 Hub 来源和指定的 Mac 设备。启用后 Claude / Antigravity 不从本机查额度、登录、读凭据、探测或起 CLI；断网、缺快照、过期时也不回退。Windows 本地 Token 统计和上传、其他未选用 Hub-only 的提供方保持原逻辑。
- 使用 Mac 原始 `updatedAt` 做 15 分钟过期判断。HTTP 和 SSE 都可以收到快照；接收时间不能把旧额度变新。Windows 原生额度历史从收到的新鲜观测开始按来源隔离、去重，不回填 Mac 的旧历史。
- 入口：[`hubQuotaSource.js`](src/shared/limits/hubQuotaSource.js)、[`statsPresentation.js`](src/electron/limits/statsPresentation.js)、[`windowsHubOnlyQuota.test.js`](tests/electron/windowsHubOnlyQuota.test.js)。测试包独立于日用版（`com.javis.tokenmonitor.winhubquotatest`），不走官方更新。还需在 Windows 真机验收；仓库回归不等于系统级网络验收。

## 验证、打包和交付

```sh
npm ci
npm run verify
node --test tests/electron/windowsHubOnlyQuota.test.js
```

最低 Node.js 22.22.0，优先用 CI 对齐的 Node 22/24。最少验证原生额度、历史、Token 同步互不影响；模拟缓存故障、Hub 断线与恢复、HTTP 可用但 SSE 断开、15 分钟过期及设备切换。不用真实 Claude/Antigravity 请求来验证禁网行为，使用注入的请求/CLI 替身或观察客户端。Windows 真机验收应同时复查其他提供方与 Hub 同步。

- **Mac Apple Silicon:** `npm run pack:mac:ccguard`。输出 `dist/ccguard/mac-arm64/Token Monitor CCGuard.app`，本地 ad-hoc 签名，不是公证发行包。用 `codesign --verify --deep --strict` 和实际 App 的 `CFBundleShortVersionString` 检查产物。可用 `TOKEN_MONITOR_CCGUARD_ELECTRON_DIST` 指向与锁定版本一致的已验证 Electron arm64 ZIP。
- **Windows x64:** 在具备 Windows 打包工具（包括 `csc.exe`）的 Windows 环境运行 `npm run pack:win:hub-quota-test`。不要用测试包覆盖现有安装，也不要自动发布。
- **Hermes:** 本机定时检查官方稳定发布，以本地 `dev-local` 最新提交和官方发布标签在隔离目录合并，先回归再打 Mac 包。出现冲突、测试失败、签名失败或版本不符就停止，不交付旧包。只通知产物位置，不推送、不自动安装、不重启 Hub。它按官方版本检查，不会因同版本新增提交自动重打；定时脚本不在此仓库。解决上游合并冲突时保留 fork 入口，检查上游新增的文档测试是否依赖已移除的根目录旧 README。
- **人工替换 Mac 包:** 先备份并正常退出 App，再只替换 App，保留数据目录。确认显示版本、Mac Hub 恢复、Windows 收到新数据，以及新鲜 CCGuard 快照进入 Claude 原生额度卡片。

上游技术参考：[架构](docs/architecture.md)、[Hub 同步](docs/architecture/hub-sync.md)、[额度刷新](docs/architecture/limits.md)、[测试](docs/testing.md)、[许可证](LICENSE)。这里是 fork 项目入口；子项目文档及发布工具依赖的说明仍各自维护。
