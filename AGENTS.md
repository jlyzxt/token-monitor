# AGENTS.md

This file provides shared project guidance for coding agents that load it. Read linked documents as needed. [Tripwires](#tripwires) cover constraints that are easy to break across subsystems.

## Commands

```bash
npm start          # launch the Electron widget (= npm run widget / npm run dev)
npm run hub        # start the Node hub on port 17321
npm run agent      # start the headless collector→hub agent
npm run agent:once # one-shot collect+post, then exit (useful for cron/launchd)
npm test           # run the node:test suite (node --test "tests/**/*.test.js")
npm run lint       # ESLint flat config (eslint.config.js)
npm run typecheck  # TypeScript and opt-in JavaScript checks (no emit)
npm run verify     # lint + typecheck + test (single local entry point)
```

Automated verification is `npm run verify`; CI uses Node 22 and 24, with a smaller [docs-only matrix](docs/testing.md#ci-selection-and-time-zone-tests). Chokidar 6 sets the minimum supported Node version to 22.22.0.

New shared JavaScript modules start with `// @ts-check`. Existing JavaScript files opt in with JSDoc when touched for a reason. Desktop main-process `.mts` modules use erasable TypeScript with explicit import extensions and no emit. Keep their dependency graphs synchronous for CommonJS callers. See [Testing](docs/testing.md#typescript-in-the-desktop-main-process).

To dry-run the agent without posting: `npm run agent:once -- --dry-run`.

## Where guidance lives

Start with the section for the behavior you are changing. Follow other links only when you cross that boundary. For a long file, scan its headings first.

| Changing… | Read first |
|---|---|
| Runtime ownership, Worker isolation or generated state | [Entry points](docs/architecture.md#entry-points-and-the-worker-boundary) or [build identity](docs/architecture.md#generated-and-registered-state) |
| Usage accounting, archive or worker | [Scans and anchors](docs/architecture/collection.md#scans-and-anchors), [retention](docs/architecture/collection.md#session-retention) or [worker](docs/architecture/collection.md#usage-worker) |
| Watch roots, events or targeted refreshes | [Watching](docs/architecture.md#watching), [partition invariants](docs/providers/README.md#partition-invariants), and the matching provider note's source rules |
| Session grouping or live activity | [Relationships](docs/architecture.md#session-relationships) or [activity](docs/architecture/desktop.md#live-activity) |
| Limits runtime or provider requests | [Refresh](docs/architecture/limits.md#refresh-and-retention) or [transport](docs/architecture/limits.md#outbound-transport) |
| Settings, credentials or account identity | [Storage and redaction](docs/architecture.md#settings-and-credentials), [slots](docs/architecture/limits.md#account-storage) or [account owners](docs/desktop-account-owners.md) |
| Existing provider under `src/{shared,electron}/providers/<id>/` | Match the id with `grep -lE '^ids:.*[[, ]<id>[],]' docs/providers/*.md` and use `read_when`. If absent, check [layout](docs/providers/README.md#where-provider-code-lives), code and tests |
| Add or rename a tracked client | [Client checklist](docs/providers/README.md#adding-a-tracked-client) and [partition invariants](docs/providers/README.md#partition-invariants) |
| Add or rename a limits provider | [Limits checklist](docs/providers/README.md#adding-a-limits-provider) |
| Desktop windows, publication or plugins | [Desktop](docs/architecture/desktop.md) or [publication](docs/architecture/desktop.md#publication) |
| Hub persistence, sync or subscriptions | [Storage](docs/architecture/hub-sync.md#storage-and-shutdown), [sync](docs/architecture/hub-sync.md#shared-sync-content) or [subscriptions](docs/architecture/hub-sync.md#shared-subscriptions) |
| Device wire fields or HTTP endpoints | Matching endpoint in [API](docs/API.md). For ingest start with the [field index](docs/API.md#post-apiingest) |

Before changing runtime behavior, identify the relevant entry point, authoritative implementation, and affected callers. Scale investigation to the task; resolve any mismatch with documented contracts before editing.

Reading guidance does not require editing it. Update the narrowest relevant section in the same change when that change invalidates guidance or introduces a constraint a future change could silently break. Correct or remove stale text in place rather than appending history. Restoring documented behavior or refactoring usually needs no documentation edit.

## Tripwires

- **Worker isolation.** `worker/` cannot import above itself. Edit `src/shared/`, never the `@generated` copies under `worker/src/shared/`, then run `npm run sync:worker`; CI fails on drift. Modules in that closure stay free of Node built-ins. → `docs/architecture.md` (Entry points)
- **Hub build marker.** Run `npm run update:hub-build` once after the final Hub/shared change; never hand-edit generated Worker metadata. `limits/providers.js` is in the Hub core, so adding, reordering or renaming a limits provider moves the marker too. → `docs/architecture.md` (Generated and registered state)
- **tokscale binary.** Only app, agent and packaging entry points run `ensure:tokscale`; install, hub, lint, test and verify must never download it. → `docs/architecture.md` (Generated and registered state)
- **One full scan, exact deltas.** Full ticks read today/month/allTime from one `--window` scan, or serially on binaries without it; watch ticks scan `--today` only and apply an exact delta. Do not parallelise the scans or turn the delta into an estimate. → [Accounting](docs/architecture/collection.md#scans-and-anchors)
- **No watch cooldown.** The product promises 3–5 s updates; a mid-tick watch event re-arms the debounce. Do not add a cooldown, and do not watch the self-synced tokscale cache dirs (they re-trigger forever). → `docs/architecture.md` (Watching)
- **Client ids are partition keys.** Each tracked-client id must be a fixed point of `normalizeClientName()`, every tokscale alias must filter back to its parent, and the filter must never emit `synthetic`. → `docs/providers/README.md` (Partition invariants)
- **Limits refresh triggers.** Local token usage never triggers a limits refresh, and `burn-rate` stays out of `COOLDOWN_BYPASS_REASONS`. → [Refresh](docs/architecture/limits.md#refresh-and-retention)
- **Electron transport.** Provider calls take the injected transport. Under Chromium never set a `Host` header, keep `credentials: 'omit'`, and expect a cross-origin `Referer` with a path to be cancelled. → [Transport](docs/architecture/limits.md#outbound-transport)
- **Credentials stay in main.** Renderer settings are default-deny; a raw credential crosses only through an explicit allowlist. New fixed credentials declare a `storePath` in the provider's `account.js` (`CREDENTIAL_SETTING_PATHS` derives from it) — never a literal entry in `credentialStore.js`, never a provider-specific store. Limits account leaves must stay require-free; renderer form DTOs expose display/action metadata, never store paths, resolvers or secrets. → `docs/architecture.md` (Settings and credentials)
- **Public stats stay public.** In the Worker, the subscription version stamp and sync-settings revisions are added by `statsWithSubscriptionVersion()` on authenticated paths only; folding them into `getStats()` leaks through the unauthenticated public route. The Node hub has no public route, so its `getStats()` sets both directly. → [Subscriptions](docs/architecture/hub-sync.md#shared-subscriptions)
- **Balance quotas.** Key money display off `windows[].metric === 'credits'` through `limits/balanceDisplay.js`, never a provider whitelist; display-only percentages stay out of the wire shape. → [Balance quotas](docs/architecture/limits.md#balance-quotas)
- **Compatibility surfaces.** Settings keys, env vars, CLI flags, Hub endpoints and the wire shape have external users. Treat changes as breaking and plan the migration.

## Conventions

- **Consider ecosystem conventions first.** Justify a custom solution after weighing the standard library, framework or established pattern.
- **Work from evidence.** Fix demonstrated bugs and expected failures within scope without routine confirmation. Avoid speculative safeguards. Rarity alone cannot dismiss a correctness or security issue. Report material unresolved risks with evidence.
- **Validate at boundaries.** Normalize external and persisted data where it enters. Trust internal guarantees instead of repeating checks or masking invalid internal values with empty defaults, unless a new boundary or stronger invariant requires validation. Preserve compatibility checks.
- **Keep abstractions useful.** Extract helpers for meaningful duplication, clarity or ownership, including single-use helpers when appropriate. Avoid speculative reuse.
- **Don't add dependencies or new tooling without discussing it first** (in the issue or PR description).
- **Document a rule once.** Keep cross-runtime ownership and the reasons for shared constraints in [architecture](docs/architecture.md). Link to subsystem or provider guidance for exceptions. Keep local mechanics beside the code, regression scenarios in tests and change history in the PR. For public docs describe supported behavior, limits and examples. Verify claims against the implementation and prefer a lookup over a list that will drift.

### Commit messages

Use `<type>(<scope>): <subject>` with a conventional type (`feat`, `fix`, `refactor`, `docs`, `chore`, `perf`, `test`, …). Prefer the provider id for single-provider changes, otherwise the subsystem. Omit scope for cross-cutting changes. Aim for ≤72 characters. Add a body only for non-obvious rationale, tradeoffs or relevant issue context. Keep paragraphs unwrapped.

**Do:**

```
fix(dashboard): balance stat card widths
feat(wsl): scan usage from running WSL distros
docs(i18n): add Japanese README
```

**Don't** — vague subjects, or internal review/agent jargon (`P0`/`P1`, "review findings", "hardening pass"):

```
fix: address P0 review findings   ❌
fix: hardening pass round 2       ❌
fix: various improvements         ❌
```

Never add an AI `Co-Authored-By` trailer. **Do** keep the genuine human `Co-authored-by:` trailer on a multi-author squash (e.g. a maintainer follow-up on a contributor PR) and keep the `(#NN)` PR-number suffix GitHub appends to squash subjects.

### Pull requests

- PR titles follow the commit-message convention above — they become the squash-merge subject.
- In the description: summarize the change and why it is needed, link any related issue, and record checks and results, including `npm run verify` or why it could not be completed. For bug fixes, include a regression check that fails before and passes after the fix, or explain why that proof is unavailable.
- Match further validation to the changed behaviour: include reproducible before/after evidence where applicable (screenshots/GIFs for UI changes), and state relevant untested platforms and outstanding manual acceptance checks. Documentation-only edits need relevant guidance/link checks; unrelated manual runtime checks are not required.

### Authoring GitHub content via `gh`

Pass PR/issue bodies and comments via file (`gh issue comment --body-file <path>`, `gh api -X PATCH … -F body=@<path>`). Inline shell interpolation can corrupt Markdown backticks. Keep paragraphs continuous and let GitHub wrap them.

## Token Monitor 本地维护版

这是 [Javis603/token-monitor](https://github.com/Javis603/token-monitor) 的个人 fork。原项目统计 AI 工具的 Token 用量和费用，并提供额度卡片、历史趋势与多设备同步。本 fork 不重新实现这些功能：它只改变指定场景的**额度来源**。Token 用量与订阅剩余额度是两套数据，不能互相换算。

### 分支与工作方式

- [jlyzxt/token-monitor](https://github.com/jlyzxt/token-monitor) 的 `dev-local` 是唯一长期自定义开发分支，包含 Mac CCGuard、Windows WSL 本地缓存与 Windows Hub-only 改动。从它开临时分支，验证后合回。
- `main` 只用来跟踪官方上游，不放 fork 定制，不把自定义分支推到上游。不用强推。官方发布和本 fork 的本地包是两回事。
- 开工先看 `git status --short --branch`，在改动前定位入口和关联测试。优先改对应平台的代码，不顺手改 Hub 协议、Worker、共享额度协议、发布流程或另一平台的默认行为。不要提交真实缓存、凭据、运行日志、数据库或打包产物。

### Mac：CCGuard 本地额度，兼任 Hub

- 日用包为独立的 **Token Monitor CCGuard**（`com.javis.tokenmonitor.ccguard`），通常在 `/Applications`；它自己的应用数据在 `~/Library/Application Support/Token Monitor CCGuard`。不使用官方自动更新，不带上游 macOS 小组件。
- CCGuard 是单独维护的缓存生产者。Token Monitor 只读取 `~/Library/Application Support/CCGuard Quota/usage.json`，不再按 15 分钟硬过期，而是按各窗口的 `resets_at` 判断是否已重置。刷新 Token Monitor 只是重读文件；要得到新数据，刷新 CCGuard。
- 本地模式在缺失、无效时都**不回退**：不请求 Claude/Anthropic，不读取登录凭据、不调用 Claude CLI。保留原生 5 小时/每周卡片、额度历史和趋势，以及本地 Token 统计。默认与 Windows WSL 本地缓存共享同一 `accountKey`，经现有 Hub 实现双向同步；相同观测不重复写入历史。
- 入口：[`localQuota.js`](src/shared/providers/claude/localQuota.js)、[`localQuotaFreshness.js`](src/shared/providers/claude/localQuotaFreshness.js)、[`Claude limits`](src/shared/providers/claude/limits.js)、[`claudeLocalQuota.test.js`](tests/electron/claudeLocalQuota.test.js) 和 [Electron 主进程](src/electron/main.js)。Mac 以现有 Hub 配对向 Windows 提供同步数据；保留已安装 App 的数据目录和配对，别新建第二个 Hub 抢同一端口。

### Windows：WSL 本地缓存与 Hub-only 测试版

- **Claude（WSL 本地缓存）**：前置条件是 WSL 中 CCGuard 的 `quota_statusline.py` 自动将额度写入 `~/.local/share/ccguard-quota/usage.json`。在 Windows 开启「使用 Claude 本地额度缓存」后，只读扫描运行中 WSL 发行版的 `\\wsl$\<distro>\home\<user>\.local\share\ccguard-quota\usage.json`（及 `/root/...`，不唤醒已停止发行版），与 Claude Hub-only 模式互斥。启用后同样禁网、禁读凭据、禁起 CLI、禁轮询服务状态，不回退到本机。与 Mac CCGuard 本地缓存默认共享同一 `accountKey`，经 Hub 双向同步，并以观测时间 `observed_at` 择新，不因设备离线（`device.stale`）而倒退回旧快照。
- **Hub-only 模式**：在 Hub 客户端模式下按提供方选择只读 Hub 来源和指定的 Mac 设备（**Antigravity Hub-only 保持不变**，也保留可选的 Claude Hub-only）。启用后不从本机查额度、登录、读凭据、探测或起 CLI；断网、缺快照、过期时也不回退。Windows 本地 Token 统计和上传、其他未选用 Hub-only 的提供方保持原逻辑。
- **重置周期与过期规则**：Claude 本地缓存不再按 15 分钟强制失效，仅在单窗口跨过 `resets_at` 后于展示层隐藏旧占用并提示「已重置 · 下次使用更新」（全窗口重置时显示「已重置」，不向 SQLite 历史写入假 `0%`）。Antigravity Hub-only 及其他非本地来源遵循 Hub/刷新过期阈值（`max(refreshMs * 2, staleAfterMs)`，默认 10 分钟）。
- 入口：[`localQuota.js`](src/shared/providers/claude/localQuota.js)、[`hubQuotaSource.js`](src/shared/limits/hubQuotaSource.js)、[`statsPresentation.js`](src/electron/limits/statsPresentation.js)、[`claudeLocalQuota.test.js`](tests/electron/claudeLocalQuota.test.js)、[`windowsHubOnlyQuota.test.js`](tests/electron/windowsHubOnlyQuota.test.js)。Windows 定制包与 Mac 保持一致，命名为 **Token Monitor CCGuard**（`com.javis.tokenmonitor.ccguard`，数据目录 `%APPDATA%\Token Monitor CCGuard`），独立于官方日用版且不走官方更新。还需在 Windows 真机验收；仓库回归不等于系统级网络验收。

### 验证、打包和交付

```sh
npm ci
npm run verify
node --test tests/electron/claudeLocalQuota.test.js tests/electron/windowsHubOnlyQuota.test.js
```

最低 Node.js 22.22.0，优先用 CI 对齐的 Node 22/24。最少验证原生额度、历史、Token 同步互不影响；模拟缓存故障、Hub 断线与恢复、HTTP 可用但 SSE 断开、WSL 未启动、窗口重置感知、跨设备离线择新、Antigravity 过期及设备切换。不用真实 Claude/Antigravity 请求来验证禁网行为，使用注入的请求/CLI 替身或观察客户端。Windows 真机验收应同时复查其他提供方与 Hub 同步。

#### CCGuard 云端打包

用 `ccguard-v<上游稳定版本>-r<本地修订号>` 标记交付，例如 `ccguard-v0.116.0-r1`。版本必须与待发提交的 `package.json` 一致，同一版本从 `r1` 起递增。每个标签固定一个 `dev-local` 提交，两个平台的 ZIP 都来自该 SHA。普通分支推送不会启动 CCGuard 构建。通常由用户明确要求后单独推送标签。Hermes 在下述限定范围内可自动触发。

```sh
git fetch origin dev-local
git log -1 --oneline origin/dev-local
git ls-remote --tags --refs origin 'ccguard-v0.116.0-r*'
# 示例。按经完整验证的提交、实际版本和下一个可用修订号修改
tag=ccguard-v0.116.0-r1
git tag "$tag" <verified-sha>
git push origin "refs/tags/$tag"
```

启用 fork 的 Actions 后，从 [Actions](https://github.com/jlyzxt/token-monitor/actions) 按标签跟踪[公共验证、Windows 和发布](.github/workflows/pack-ccguard.yml)，以及[独立的 macOS 运行](.github/workflows/pack-ccguard-mac.yml)。Windows 和 Mac 各自在云端构建。公共验证或 Windows 失败时停止发布。Mac 最多三次（含首次），只重试 Mac。Ubuntu 协调任务在观察到同标签、同 SHA 的 Mac 运行后，对每次尝试最多等待 10 分钟分配 runner。排队超时会取消该 Mac 运行，等 GitHub 确认结束后再计为一次失败。已分配 runner 的尝试有 30 分钟执行限制。日志分别记录 runner 未启动、构建及签名、解包验签等阶段。协调任务启动后最多等待 5 分钟发现 Mac 运行，取消或重试各等待 GitHub 确认最多 2 分钟，协调总预算为 140 分钟。如果协调任务本身一直在排队，Hermes 应报告未启动，可按原 run ID 继续跟踪。平台未确认终态、协调器或 API 失败时停止发布，不能用超时推定三次失败。

两端通过时，发布同一个 GitHub 预发布 `Token Monitor CCGuard v<version>-rN`，包含 `Token-Monitor-CCGuard-v<version>-rN-win-x64.zip` 和 `Token-Monitor-CCGuard-v<version>-rN-mac-arm64.zip`。Windows 通过且 Mac 三次均有终态失败时，只发布 Windows，说明各次 Mac 失败原因。可另行手动打 Mac 包。发布任务按具体 run、attempt、已通过任务和 SHA 校验产物，云端按 Artifact ID 下载并复核 SHA256。校验完成才公开草稿，已经公开的资产不会被覆盖。预发布不设为 Latest，临时 Artifacts 保留 14 天。

GitHub 要求 `workflow_dispatch` 的工作流存在于默认分支。此 fork 在 `dev-local` 维护工作流，触发方式是推送上面的语义标签。`main` 保持跟踪上游。新流程不再使用日期标签和平台后缀。已有标签的历史运行仍使用原提交上的工作流，旧标签迁移和旧产物发布是各自独立的授权操作。

**一次性恢复 0.116.0-r1**。确认语义标签仍指向 `8b99dd1255249102162455e44f12fb6a220760bf`，旧 Windows run `52483000119` 的 Artifact `18127194247` 未过期。经单独授权后，把包含修复后恢复流程、已验证且已推到 `dev-local` 的提交标记为 `ccguard-recover-v0.116.0-r1-02`，单独推送这个控制标签。首次控制标签 `ccguard-recover-v0.116.0-r1` 保留原提交，重跑会使用原流程。恢复只接受已固定的 Windows Artifact，按其原始 `dist/ccguard/win-unpacked/` 目录结构复核主程序和 Dock 辅助程序，然后在原语义标签下发布。新 Windows 包直接把主程序放在 ZIP 根目录。原语义标签和 Release 的产物来源仍是 `8b99dd12`。仅允许接续固定 ID `502117952` 的草稿（草稿须已关联该语义标签且目标为源 SHA），发现额外或不匹配的已上传附件立即停止。审批、迁移和已发布资产不由恢复流程处理。此入口完成交付后应移除。

#### 本地打包与手动替换

- **Mac Apple Silicon:** `npm run pack:mac:ccguard`。输出 `dist/ccguard/mac-arm64/Token Monitor CCGuard.app`，本地 ad-hoc 签名，不是公证发行包。用 `codesign --verify --deep --strict` 和实际 App 的 `CFBundleShortVersionString` 检查产物。可用 `TOKEN_MONITOR_CCGUARD_ELECTRON_DIST` 指向与锁定版本一致的已验证 Electron arm64 ZIP。
- **Windows x64:** 在具备 Windows 打包工具（包括 `csc.exe`）的 Windows 环境运行 `npm run pack:win:ccguard`（保留别名 `pack:win:hub-quota-test`）。只生成绿色目录版 `dist/ccguard/win-unpacked`（并自动尝试重置 NTFS 完整性级别为 `Medium`）。退出旧程序后将旧目录改名备份，再把完整新目录放到原路径，避免残留旧文件。保留数据目录，不覆盖官方安装。
- **Hermes** 定时检查官方稳定版本，在隔离目录合并到 `dev-local` 基线。低风险且能明确验证的冲突可确定性处理，涉及行为语义的冲突交 Sol。只有完整验收通过，且 fork、分支、远端基线、提交及版本均已核对，才获准自动提交并快进推送到 `jlyzxt/token-monitor` 的 `dev-local`，再推送对应的唯一语义标签，由 GitHub Actions 公开预发布。发生合并、验证、基线或标签冲突立即停止并报告，不强推、不发布旧包。自动化不安装、不替换应用、不重启 Hub。
- **Hermes 的云端交接** 用语义标签和同一源 SHA 定位两条 Actions 记录。等待发布任务给出终态，报告 run ID、Mac 各运行 attempt、Release 链接、各资产平台和 SHA256。若 Actions、公共验证或 Windows 不成功，保留已获取的证据并报告阻塞。Mac 队列监控与有界重试由上述 Ubuntu 任务负责，Hermes 不重复启动构建，也不把缺少运行记录当成成功。
- **人工替换 Mac 包:** 先备份并正常退出 App，再只替换 App，保留数据目录。确认显示版本、Mac Hub 恢复、Windows 收到新数据、新鲜 CCGuard 快照进入 Claude 原生额度卡片，以及 Mac CCGuard 与 Windows WSL 双向 Claude 额度同步正常。

上游技术参考：[架构](docs/architecture.md)、[Hub 同步](docs/architecture/hub-sync.md)、[额度刷新](docs/architecture/limits.md)、[测试](docs/testing.md)、[许可证](LICENSE)。
