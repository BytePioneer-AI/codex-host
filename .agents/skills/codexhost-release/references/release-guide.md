# codexhost 发布提交指南

本文收录用户提供的 `docsp/发布提交指南.md`，并按当前工作流补充预览发行及渠道规则。本文作为仓库 Skill 的一部分维护，不依赖原来的本地绝对路径；原 `docsp/` 文件保持不动。

正式发布由 annotated Git Tag 触发 GitHub Actions；静默预览发行从默认分支手动运行工作流。不要在本地执行 `npm publish` 或手动创建 GitHub Release。操作清单和已有标签恢复流程见 [Skill](../SKILL.md)。

## 发布前确认

- 目标版本是新的 SemVer，且从未发布过。
- 当前分支基于最新 `main`。
- 不覆盖、回退或提交无关的工作区改动。
- GitHub Actions 已配置有效的 npm 发布凭据。

版本渠道：

| 版本格式 | npm dist-tag | GitHub Release |
| --- | --- | --- |
| `*-test.*` | `test` | 当前工作流不创建 GitHub Release |
| `*-alpha.*`、`*-beta.*`、`*-rc.*` | `next` | Prerelease |
| 稳定 SemVer，默认发布 | `latest` | 正式 Release、latest |
| 稳定 SemVer，手动发布且 `github_prerelease=true` | `latest` | Prerelease、非 latest |

静默预览发行用于“小修复让用户自行下载，但不推送更新提示”：npm 正常发布到 `latest`，GitHub 标记为 Prerelease。当前更新检查读取 GitHub 正式 latest Release，不读取 npm dist-tag；预览发行仍公开可下载。SemVer 预发布则在 npm 使用 `next`，用户需显式安装 `@codexhost/cli@next`。

## 发布步骤

1. 检查并同步代码：

```powershell
git status --short --branch
git pull --ff-only
```

2. 准备版本：

```powershell
npm run release:prepare -- <version>
```

该命令同步以下六个文件：

```text
package.json
package-lock.json
Cargo.toml
Cargo.lock
apps/desktop-shell/package.json
apps/desktop-shell/package-lock.json
```

3. 检查版本文件 diff（默认走 `skip_ci=true`，不在本地强跑全套 `npm run check`；仅在用户明确要求本地兜底时才执行）：

```powershell
git diff
```

若执行本地 `npm run check` 时被已有的、与本次版本无关的问题阻断，必须报告问题，不要顺手修改无关文件。

4. 提交并推送版本变更：

```powershell
git add package.json package-lock.json Cargo.toml Cargo.lock apps/desktop-shell/package.json apps/desktop-shell/package-lock.json
git commit -m "chore: prepare v<version>"
git push origin main
```

常规版本发布直接复用并核验 `scripts/release/electron-runtime-config.json` 中锁定的预定制 Electron 运行时骨架包（独立工作流 `.github/workflows/build-electron-runtime.yml` 以不可变 Tag `electron-runtime-v<runtimeVersion>` 发布且豁免 R2/CNB 常规旧版滚动清理；macOS 骨架须经 Apple Developer ID 深度签名、公证并 staple，正式发布禁止 ad-hoc 或跳过公证；Windows 骨架当前以 SHA-256 清单校验分发，待配置 Authenticode 证书后启用代码签名）。仅当需要升级 Electron 版本、修改 `bootstrap.cjs` 或 macOS N-API 原生桥接时，先递增 `runtimeVersion` 修订号（如 `-2`，禁止覆盖已有骨架 Release），手动运行 `Build Electron Runtime Skeletons` 发布新骨架并将输出的 `sha256` 与 `size` 锁定写回 `scripts/release/electron-runtime-config.json`（常规发版在未锁定 `sha256` 时会直接失败；仅首次冷启动或本地测试允许显式设置 `CODEXHOST_ALLOW_UNPINNED_ELECTRON_RUNTIME=1`）。

默认走 `skip_ci=true`，推送版本提交后可直接准备 Release Notes 并待用户确认后推 Tag 自动发版，无需等待远端 `main push` CI。仅当用户明确要求执行 CI 时，才在推送 Tag 前等待该版本提交对应的 `main push` CI 成功，或手动运行 `Release packages` 并显式传入 `skip_ci=false` 启用远端 CI 门禁（最多等待 30 分钟）。

5. 编写 Release Notes 到临时文件 `.git/release-notes-v<version>.md`。首行是 Tag 标题 `codexhost v<version>`，空一行后是正文，正文必须非空。按下面的模板和写作规范写：

````markdown
codexhost v<version>

本次更新带来 Composer 命令按钮和 Grok 上下文压缩，并改进了 Windows 和手机端体验。

### ⌨️ Composer 命令按钮与模型搜索
输入框旁新增 Harness 命令按钮，模型列表支持搜索。
— @maintainer · @contributor-a

### 🗜 Grok 上下文压缩
支持自动或手动压缩长对话上下文，压缩后可在同一个 Thread 内继续对话。
— @contributor-b

---

This release brings a Composer commands button and Grok context compaction, with improvements to Windows and mobile.

### ⌨️ Composer commands & searchable model picker
A Harness commands button now sits next to the input, and the model list supports search.
— @maintainer · @contributor-a

### 🗜 Grok context compaction
Long conversations can now be compacted automatically or on demand without leaving the Thread.
— @contributor-b

## 📋 完整更新清单与致谢 / Full Changelog & Thanks

<details>
<summary>展开查看完整更新清单与致谢 / Show full changelog & thanks</summary>

### 🚀 新功能
- Composer：新增 Harness 命令按钮 (#123)
- 模型选择器：支持搜索
- 设置：支持复制 Agent 连接诊断

### 🐛 修复
- Usage：对话过程中不再停止更新 (#126, #127)
- Linux：修复 Inspector 无法打开 Codex Desktop
- 另有 12 项稳定性修复
- ⚠️ 已知问题：<一句话>

### 🚀 Features
- Composer: add Harness commands button (#123)
- Model picker: add search
- Settings: copy Agent connection diagnostics

### 🐛 Fixes
- Usage: no longer stops updating mid-conversation (#126, #127)
- Linux: fix Inspector failing to open Codex Desktop
- 12 more stability fixes
- ⚠️ Known issue: <one sentence>

### 🙏 致谢 / Thanks
@maintainer · @contributor-a (#123, #124) · @contributor-b (#125)

</details>
````

### Release Notes 写作规范

读者主要有两类：在应用内更新弹窗看版本要点的现有用户；在 GitHub 下载安装包的新用户。Tag 正文保持精炼纯净，顶部下载跳转行和底部极简下载区由发布流水线在创建 GitHub Release 时自动拼装，**不要在 Tag 正文中手写下载链接、安装/升级命令或 `## Install & Upgrade`**。

- **结构**：中文（一句摘要 → 精炼要点）→ `---` → 英文（同结构）→ 底部单一 `## 📋 完整更新清单与致谢 / Full Changelog & Thanks`（内部用单个 `<details><summary>...</summary>...</details>` 默认折叠完整中英文清单与 `### 🙏 致谢 / Thanks`）。摘要和要点前不加 `## ` 二级标题；`## 📋 完整更新清单与致谢 / Full Changelog & Thanks` 保留 `## ` 二级标题，使应用内更新公告解析器按首个 `## ` 截断，只提取精炼要点而不吞入折叠明细。有破坏性变更时，在摘要之后、要点之前用 `### ⚠️ 破坏性变更` 单列（不使用 `## ` 以免截断要点），英文同样处理。
- **应用内更新公告**：总结和 `###` 要点会作为该版本的应用内更新公告，在用户升级后弹出，规则见 [更新公告](../../../../docs/product/release-announcement.md)。`release-manifest.json` 继续读取原始纯净的 Tag 正文（不含 CI 自动拼装的顶部跳转与底部下载区），确保客户端弹窗 100% 向后兼容；没有 `###` 要点的 Release 不弹公告。发布后修改 Release 正文，只影响尚未确认的用户和手动查看。
- **一句摘要**：正文第一段，`本次更新带来……，并改进了……。`，点出最重要的两三件事和涉及的方面。
- **精炼要点**：3～6 个，按用户能感知的方面归并（一个要点可以合并多个 PR 和修复），每个要点保持精简三行：`### <图标> <短标题>`、一句面向收益的大白话说明（先说用户现在能做什么或省掉什么麻烦，少术语、不写大段散文、不带 PR 编号）、`— @a · @b`（该要点涉及 PR 的作者，维护者直接提交的记维护者）。图标每个要点不同，每位贡献者至少出现在一个要点里。
- **可选应用内微型 UI SVG 配图（`scripts/release/announcement-visuals.json`）**：如需给部分要点配应用内微型 UI 示意图，可在版本提交中覆写 `scripts/release/announcement-visuals.json`（格式 `{ "version": "<version>", "zh": ["<svg ...>...</svg>", null], "en": ["<svg ...>...</svg>", null] }`，按要点下标对应，单条 `<= 8192` UTF-8 字节，使用 `--announcement-*` / `--settings-*` CSS 变量以自动适配亮暗色）。发布流水线仅在 `version` 与当前发布版本一致时将其内嵌进 `release-manifest.json`，完全不污染 GitHub Release Markdown；文件缺失或版本不匹配时自动跳过，不会让后续补丁版本误用旧图。
- **完整更新清单（折叠内）**：每条只写一件事，一句话。开头写关键词（Harness 名、平台或功能区，如 `Claude Code：`、`Windows：`），方便用户扫到跟自己相关的条目。新功能写用户能做什么；修复写用户遇到过的现象，不写原因和实现。新功能不超过约 10 条，修复不超过约 16 条，其余合并为最后一条"另有 N 项…修复"。
- **不写内部细节**：不出现内部名词、文件、字段和机制；不列 docs、chore、测试、CI 改动。
- **已知问题**：没有固定栏目。有时在修复列表末尾加一行 `⚠️ 已知问题：…`，没有就不写。
- **术语不翻译**：`codexhost`、`Harness`、`Composer`、`Thread`、`Fork`、`Model`、`Thinking` 等保持英文，嵌在中文句子里。
- **Issue / PR 编号**：条目末尾写 `(#123)`，多个写 `(#123, #124)`。只标能从 Git 历史、GitHub 关联或 PR 内容核实的已合入编号；没有对应 PR 就不写。同一条的中英文使用相同编号。
- **禁止手写安装/升级区**：顶部跳转与底部常用版本下载区由 CI 发布流水线自动拼装，Tag 正文中不要出现 `Install & Upgrade`、`npm install`、`codexhost update` 等升级或 CLI 命令。
- **致谢**：放在底部单一 `<details>` 折叠内的 `### 🙏 致谢 / Thanks` 小节（保留 `### ` 三级标题，且不放外层以免与 GitHub 原生 Contributors 头像区冲突），一行用 ` · ` 分隔。以从上一个 Release Tag 到目标提交的实际 Git/GitHub 贡献者为准，使用 GitHub 用户名；同一人的多个提交身份合并；维护者也列入。有已合入 PR 时写 `@user (#123, #124)`，没有就只写用户名。测试机器人、合并机器人和纯自动化账号不列入。

6. Release Notes 完成后，必须向用户展示全文并取得明确确认。用户未确认或要求修改时，必须暂停，不得创建或推送 Tag。

7. 用户确认文案后（若用户明确要求执行 CI，还须确认确切提交远端 CI 成功或通过手动发布传 `skip_ci=false`），选择发布入口。

### 正式发布或 SemVer 预发布

在刚推送的版本提交上创建并推送 annotated Tag：

```powershell
git tag -a v<version> --cleanup=verbatim -F .git/release-notes-v<version>.md
git show --no-patch v<version>
git push origin v<version>
```

`--cleanup=verbatim` 用于保留 Markdown 标题和正文格式。若 HEAD 已发生变化，明确指定刚验证的版本 commit SHA，不把后续提交误打进标签。

### 静默预览发行：npm latest + GitHub Prerelease

使用稳定版本号，从默认分支 `main` 手动运行 `Release packages`，指定：

```text
tag=v<version>
github_prerelease=true
skip_npm=false
```

复用正确的现有 annotated Tag，不覆盖或移动它。新标签正常推送会立即触发默认正式发布，**不能推送后再靠取消规避**。当前安全操作是在用户明确授权、确认没有并行发布后，短暂禁用 Release packages 工作流，推送 annotated Tag，再恢复原状态并手动 dispatch；具体授权、状态恢复与失败处理见 [Skill](../SKILL.md#静默预览发行npm-latest--github-prerelease)。没有授权则停在准备阶段。

该输入只影响新建 GitHub Release 的状态，不改变 npm dist-tag，不修改已有 Release。恢复此类发布时不能直接重跑旧的 tag push run，必须重新手动 dispatch 并保持 `github_prerelease=true`。

### 可选 CI 门禁（默认 `skip_ci=true`）

默认无论 Tag 推送还是从 `main` 手动运行 `Release packages`，`skip_ci` 均为 `true`：不等待、不查询或校验远端 CI，但版本、annotated Tag、Release Notes、提交在 `main`、构建及产物校验保持不变；跳过记录写入 `release-evidence.json` 和 Actions Summary，并发出警告，不视为 CI 通过。

仅当用户明确要求执行 CI 时，从 `main` 手动运行 `Release packages` 并显式传 `skip_ci=false`（可与 `github_prerelease` 和 `skip_npm` 组合），或在确切提交的 `main push` CI 四项基线 job 全部成功后再推送 Tag。`skip_ci=false` 会最多等待 30 分钟并要求确切提交的四项基线 CI job 成功，发布前复验同一 run / attempt。重启发布时须保持用户确认的 CI 策略。默认跳过远端 CI 不免除文案确认或 Tag 操作授权。

## 自动发布结果

Tag 推送后，GitHub Actions 会自动：

- 校验 Tag、npm 版本、Cargo Workspace 版本和 `apps/desktop-shell/package.json` 版本一致。
- 拉取并核验 `scripts/release/electron-runtime-config.json` 锁定的 Electron 运行时骨架包（macOS 为 Apple Developer ID 深度签名、公证并 staple 的骨架，Windows 当前以 SHA-256 清单校验分发），构建 Windows x64/arm64 EXE 与 macOS x64/arm64 DMG（内置 Electron 桌面壳），Linux 继续输出无头 `.tar.gz` 归档。
- 发布 macOS、Windows、Linux 的 x64/arm64 共六个平台 npm 包和 `@codexhost/cli` 元包（npm 平台包仅含轻量化 JS 壳与运行时清单，不内置 Electron 二进制）。
- 根据版本及手动发布输入创建公开 GitHub Release Prerelease 或正式 Release；`test` 渠道不创建 GitHub Release。
- GitHub Release（与 CNB 镜像）正文由流水线自动在 Tag 正文顶部拼装锚点跳转、底部拼装常用安装包文件名与官网下载链接；`release-manifest.json` 仍保留原始纯净的 Tag 正文以兼容应用内更新弹窗。
- GitHub Release 上传各平台安装包、Relay v2 二进制及 `release-manifest.json`，不上传 npm tarball。

## 失败处理

- 构建或最终发布失败：先查看失败步骤，核实原因与已发布产物，再决定是否重跑失败 jobs；不默认放宽测试超时；若用户要求带 CI 校验重试，显式传入 `skip_ci=false`。
- 用户要求暂停时取消当前运行，核实 jobs 已停止及是否部分发布，不默认禁用整个工作流。GitHub Actions 不支持原地暂停后续跑。
- 手动发布的模式输入必须保持一致；原 tag push 的默认正式发布不能作为静默预览发行的恢复入口。
- npm 已接受某个版本后，不得修改内容并重新发布同一版本。
- 不得强制移动、删除或覆盖已推送 Tag；确需处理时先取得用户明确确认。
- 不得提交凭据、构建产物、日志、临时 Release Notes、`image.png`、`nul` 或其他无关文件。
