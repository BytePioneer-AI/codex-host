---
name: codexhost-release
description: 发布 codexhost 正式版、预览版，编写或确认 Release Notes，检查发布 CI，暂停、恢复或排查发布。支持正常正式发布，以及 npm latest + GitHub Prerelease、不给现有用户更新提示的预览发行。不用于普通代码提交或 Harness CLI 更新。
---

# codexhost 版本发布

目标：通过仓库既有 GitHub Actions 发布，不在本地执行 `npm publish`，不手动创建 GitHub Release。是否等待 CI 由用户每次选择（见“确认 CI 策略”），跳过 CI 时其他发布校验不变。

## 必须先读

完整读取 [发布提交指南](references/release-guide.md)。该参考收录用户提供的发布指南，并补充正式与预览发行的区别。

所有命令在仓库根目录执行。开始操作前核对当前的：

- `AGENTS.md`、`package.json` 和 `scripts/release/prepare-version.mjs`
- `.github/workflows/release-packages.yml` 与 `.github/workflows/ci.yml`
- `packages/repository-automation/src/release.mjs`
- `docs/operations/repository-maintenance.md`
- 涉及更新提示时：`packages/update-manager/src/github-release.ts`

源码和工作流是执行行为的依据。发现指南与当前实现不一致时，说明差异；不要假装已有不支持的发布能力。

## 1. 确认版本与渠道

先区分 npm 和 GitHub 两个渠道，不能把“预览版”一概等同于 npm `next`。

| 模式 | 版本例子 | npm dist-tag | GitHub Release | 普通用户更新提示 |
| --- | --- | --- | --- | --- |
| 正式发布 | `0.12.2` | `latest` | 正式、latest | 满足更新条件时提示 |
| 静默预览发行 | `0.12.2` | `latest` | Prerelease、非 latest | 不提示此版本 |
| SemVer 预发布 | `0.12.2-rc.1` | `next` | Prerelease | 不提示此版本 |
| npm 测试发行 | `0.12.2-test.1` | `test` | 当前工作流不创建 Release | 不提示此版本 |

“正常发布”走正式发布。“用户能正常从 npm 下载新版，但不要更新提示”走静默预览发行：稳定 SemVer，手动运行工作流时 `github_prerelease=true`、`skip_npm=false`。

静默预览发行仍是公开发行，不是私有版，也不阻止用户通过 npm 更新。当前更新提示读取 GitHub 正式 latest Release，而不是 npm latest。

用户意图不清楚时，先问清两个渠道的目标。最终执行前明确报告版本、npm dist-tag、GitHub 状态与是否提示更新。

### 确认 CI 策略

开始前请用户二选一，后续每一步沿用；请求里已经说明时直接沿用，不重复询问。

| 路径 | 做法 | 代价 |
| --- | --- | --- |
| 等待 CI | 推送版本提交，等确切 SHA 的 `main push` CI 成功后推 Tag，自动发布 | 多等一轮 CI（工作流最多等 30 分钟） |
| 不等 CI | 手动运行 `Release packages` 并设 `skip_ci=true`（见第 4 节“可选 CI 门禁”）；新 Tag 需先获临时禁用发布工作流的授权 | CI 能发现的问题可能随版本发布 |

## 2. 检查现场与验证

1. 检查工作区、当前分支、远端与已有标签；快进同步 `main`，不覆盖无关修改。
2. 检查目标版本是否已存在于 npm 或 GitHub，是否有正在运行的发布。已推送标签不等于已发布；取消发布也不保证 npm 从未接受某个平台包。
3. 新版本用 `npm run release:prepare -- <version>` 同步七个版本文件（根目录 `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock` 与 `apps/desktop-shell/src-tauri/` 下的 `Cargo.toml`、`Cargo.lock`、`tauri.conf.json`），核对全部 diff。
4. 选择等待 CI 时，仅核对这七个版本文件的 diff，不在本地跑全套 `npm run check`；选择不等 CI 时，才在本地执行 `npm run check` 兜底（已有无关问题阻断时，报告具体文件、步骤和未执行检查，不顺手修复；不得声称全部通过）。
5. 只提交这七个版本文件（务必包含 `apps/desktop-shell/src-tauri/` 下三个文件，否则打包阶段 `--locked` 会失败），使用 `chore: prepare v<version>`，推送 `main`。
6. 选择等待 CI 时，确认**标签目标 SHA 对应的 `main push` CI**成功，包含四个基线 job。不能用另一提交的 CI、本地检查、PR CI 或手动单平台 CI 代替。选择不等 CI 时，使用下述手动发布选项；不得将跳过报告为通过。

CI 失败时查看失败 step 和原始诊断。不自动重试测试或放宽超时；只有核实为可重试的临时故障并获授权后才重跑失败 jobs。重跑完成前不得报告 CI 通过。

## 3. 文案与人工确认

从上一个实际 Release Tag 到目标提交梳理变化，核实已合入 PR 和真实贡献者。按参考指南编写 `.git/release-notes-v<version>.md`：

- 中文在前：一句话总结 → 主题（每个主题带作者）→ 新功能 → 修复，再是同结构英文，最后 Install & Upgrade 和致谢。模板和写作规范见参考指南。
- 每条一句话，关键词开头，写用户可见结果；零碎修复合并为"另有 N 项"。不列内部 CI、测试、chore 或 docs 改动。
- Install & Upgrade 只用英文；PR 编号、主题作者和致谢里的用户名必须有证据。
- 预览发行的 Install & Upgrade 增加实际安装渠道说明；静默预览版使用普通 npm 安装命令，`rc` 等使用 `@next`。

**向用户展示全文，并取得明确确认后才能创建或推送 Tag。**文案确认后有实质修改，需要再次确认。模糊回复、仅要求查看文案或准备 Skill，不是发布授权。

## 4. 触发发布

### 正式发布 / SemVer 预发布 / npm 测试发行

默认在远端确切提交 CI 成功、文案确认后，在版本提交上创建 annotated Tag：

```bash
git tag -a v<version> <release-sha> --cleanup=verbatim -F .git/release-notes-v<version>.md
git show --no-patch v<version>
git push origin v<version>
```

Tag 推送触发自动发布，版本决定渠道。

### 静默预览发行：npm latest + GitHub Prerelease

**不要先推送 Tag 再取消默认正式发布**：这是竞态，可能来不及阻止 npm 或 GitHub 发布。

1. 核实默认分支工作流支持 `github_prerelease`。
2. 已存在且核实正确的远端 annotated Tag 可直接复用，不移动标签。
3. 新标签仍会触发默认正式发布，当前工作流没有仅推送预览标签的开关。先明确告知用户并取得**临时禁用整个 Release packages 工作流**的授权，核实没有其他发布需要触发；在 CI 和文案确认后，记录工作流原状态，临时禁用、创建并推送 annotated Tag、恢复工作流，再确认没有默认 tag push 发布 run。发生失败也要恢复原状态并报告。没有该授权就停在准备阶段，不推送新标签。
4. 从 `main` 手动运行 `Release packages`，输入：

```text
tag=v<version>
github_prerelease=true
skip_npm=false
```

手动流程固定标签提交，并保留版本及确切提交 CI 校验（用户明确选择 `skip_ci=true` 时仅跳过 CI）。工作流的禁用、启用、dispatch 均可通过 `gh workflow` 或 GitHub Actions REST API 操作，先确认权限和原状态。

若权限不足、无法安全恢复工作流或有并行发布，停下并说明阻碍，不退回有竞态的“推送后取消”方案，也不假定用 Git refs API 创建标签一定不会触发工作流。未来若源码增加安全的 tag push 预览路由，优先使用经过验证的新入口并同步本指南。

### 可选 CI 门禁（仅手动发布）

默认 `skip_ci=false`：等待确切提交的 `main push` CI，最多 30 分钟，四项基线 job 必须成功，发布前再次校验同一 run / attempt。

用户明确要求不等待且不校验 CI 时，从 `main` 手动运行 `Release packages`，指定正确的既有 annotated tag 和 `skip_ci=true`；同时保留目标渠道所需的 `github_prerelease`、`skip_npm` 输入。此模式不查询 CI，缺失、失败或未完成的 CI 均不阻止发布，但保留 Tag、版本、Release Notes、提交仍在 `main`、构建和产物校验。Actions Summary 和 `release-evidence.json` 明确记录 CI 已跳过。

不要将 `skip_ci` 与 `skip_npm` 混淆；重启发布时须保持用户确认的 CI 策略。Tag push 始终使用默认 CI 门禁；新 Tag 若只走手动发布，仍须先取得临时禁用工作流的授权，再禁用、推送 Tag、恢复并手动运行，沿用静默预览发行的竞态保护。此模式只例外处理远端 CI，不自动免除本地验证或文案确认。

## 5. 跟踪、暂停与恢复

- 检查实际 workflow run ID、事件、目标 tag / SHA 和输入，不只看工作流名字。
- 没有 `gh` 时可用 GitHub REST API；凭据只在进程内读取，不打印 Token，不写入日志或文档，不把凭据放到命令行参数中。
- **Windows SignPath 签名审批（当仓库变量 `SIGNPATH_RELEASE_SIGNING_POLICY` 已启用时）**：
  - `release-packages.yml` 的 Windows `package` jobs（`windows-x64`、`windows-arm64`）会对每个架构依次提交 2 轮 SignPath 签名请求（第 1 轮：7 个自研 `.exe`；第 2 轮：Inno Setup 安装包 `.exe`），在 SignPath `CodexHost [OSS]` 组织（`https://app.signpath.io/Web/dbf57498-fa81-4e2e-b059-cc7e8cf83a55/SigningRequests`）等待审批（单步超时 3600 秒）。
  - 仅在用户已明确确认本次发布的版本、Tag / Commit SHA 与文案并授权本次发布流程后，若用户处于远程/不方便手动操作，Agent 可使用本地 `ego-browser`（复用用户已登录会话）打开 SignPath `SigningRequests` 页面协助审批。
  - 每次点击 `Approve` 前，**必须核对待审批请求的 GitHub Workflow Run ID、Commit SHA / Tag 与本次用户授权的发布完全一致**；发现不一致或来源不明的请求必须停止并报告，不得批准。
  - 若 `ego-browser` 未登录 SignPath 或触发密码 / 2FA 验证，按 `ego-browser` 规范调用 `handOff()` 交回用户完成登录，不猜测凭据；严禁编写绕过审批或脱离本次发布授权的无人值守后台自动审批脚本。
- 用户说“暂停”：取消本次发布 run，不默认禁用整个工作流。取消后核实各 job 与已发布包 / Release；GitHub Actions 不支持暂停后原地续跑。
- 恢复静默预览发行时，继续从 `main` 手动 dispatch 并显式传 `github_prerelease=true`。**不要直接重跑原来的 tag push run**，否则仍会按默认正式发行执行。
- 默认只重跑失败 jobs；npm 若已接受某个版本，先核实产物与重跑脚本的幂等性，不修改内容再发布同一版本。
- 不删除、移动或覆盖已推送 Tag；确需处理时必须取得针对该操作的明确确认。

## 6. 完成标准

分别核实并报告：

1. 确切发布 SHA 的 CI 结果，或用户明确授权的 `skip_ci` 及实际跳过记录。
2. npm 元包及全部目标平台包的版本、目标 dist-tag。
3. GitHub Release 的 prerelease 标记、正式 latest 是否符合预期及四个安装包。
4. 静默预览发行没有成为 GitHub latest；不能只凭 `prerelease` 输入推断成功。
5. 工作区状态、运行链接，以及实际执行 / 阻断 / 跳过的检查。

排队、构建中、等待 CI 都只能称为“已启动”，不能称为“发布完成”。只完成其中一个渠道时明确报告部分发布。
