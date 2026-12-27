---
name: codexhost-isolated-testing
description: 用当前工作树的代码启动独立隔离环境的 Web 或 Desktop，优先使用 CodexHost 内置侧栏浏览器（`codexhost browser`，不可用时回退本机 Chrome/Edge CDP 或手动真实浏览器）进行端到端真实能力实测与 UI 渲染截图（桌面/手机、亮暗色、双语），并支持双引擎（Chrome CDP / 原生 macOS WKWebView）性能与内存 A/B 压测，不影响用户正在用的 Host 和数据。用于“实测这个功能”“启动测试环境试一下”“测一下性能/内存/卡顿”“给 UI 改动截图验收”；不用于单元测试或 Desktop 更新兼容审计。
---

# 隔离实测与 UI 截图

目标：用隔离环境验证当前工作树的可观测真实行为，或在 UI 改动 / 文档更新时产出可自检的渲染截图。单测已经能证明的，不再实测。

所有临时状态收进同一个独立目录（例：`/tmp/codexhost-try-<id>`），包含 Host 数据目录、临时测试仓库与输出截图（回退独立 Chrome 时亦放其 `user-data-dir`）；在包含待测改动的工作树根目录执行。

## 1. Web（首选，零侵入，不影响用户的服务）

```bash
CODEXHOST_DATA_DIR=/tmp/codexhost-try npm start web -- --port 4401 --ch-data /tmp/codexhost-try
```

端口避开用户正在用的 Web（默认 4400）。启动后按第 3 节优先使用 CodexHost 内置侧栏浏览器（`codexhost browser`，侧栏浏览器桥不可用时回退本机 Chrome/Edge CDP 或手动打开真实浏览器）访问终端输出的地址，完成真实能力验证与渲染截图。

## 2. Desktop（会替换正在运行的 Codex Desktop）

```bash
CODEXHOST_DATA_DIR=/tmp/codexhost-try npm start
```

仅在必须验证官方 Codex Desktop 宿主壳集成时使用；会替换正在运行的 Codex Desktop，用完后由用户在自己的工作树运行不带 `CODEXHOST_DATA_DIR` 的 `npm start` 恢复。

## 3. 浏览器驱动与测试模式选型

**默认铁律：Web 功能实测、发版冒烟验收、Bug 复现与 UI 截图，一律优先使用 CodexHost 内置侧栏浏览器（`codexhost browser`）测试真实能力；若当前环境无活跃侧栏浏览器桥（`SIDEBAR_BROWSER_UNAVAILABLE`）或需要底层 CDP 网络拦截造数，不得因此跳过实测或 PR 截图，必须按下方回退阶梯完成真实能力测试与渲染截图。**

| 优先级 / 场景 | 驱动要求 | 说明与参考 |
| --- | --- | --- |
| **第 1 档（默认首选）：常规 Web 功能实测、端到端真实能力验收、发版全量冒烟、Bug 复现与 UI 截图** | **CodexHost 内置侧栏浏览器（`codexhost browser`）** | 通过 `"$CODEXHOST_CLI_PATH" browser`（或 `PATH` 上的 `codexhost browser`）驱动：用 `browser open <url> --new` 打开隔离端口页，结合 `browser snapshot`、`browser run --steps` / `browser run-code` 做真实点击、输入、建会话、切换状态与断言，用 `browser console` / `browser network` 查错；拍桌面/手机渲染图时切 `--viewport 1280x800` 或 `--device phone` 后执行 `browser screenshot --out <path>`，测完执行 `browser close --tab <key>` 关闭本次测试标签页（如改过视口同步恢复 `--viewport auto`） |
| **第 2 档（侧栏浏览器不可用、无图形界面或需 CDP 拦截造数的标准回退）** | **本机 Chrome / Edge / Chromium 独立 CDP（有头优先，无头兜底）** | 当出现 `SIDEBAR_BROWSER_UNAVAILABLE`（常见于纯 CLI / 外部贡献者未启动 CodexHost 侧栏或无图形界面远端环境），或需要 CDP `Fetch.enable` 网络层拦截造数 / 隔离实例自身侧栏桥自测时自动回退：使用独立 `--user-data-dir` + `--remote-debugging-port` 驱动真实能力闭环与多视口/亮暗色截图；详见 [references/cdp-testing-and-screenshots.md](references/cdp-testing-and-screenshots.md)，并在测试汇报中注明实际所用驱动 |
| **第 3 档（CDP 自动化也受限时的保底回退）** | **手动打开本机真实浏览器** | 直接打开隔离 Web 地址手动走完功能闭环并手动拍摄脱敏截图附入 PR 描述，确保可见 UI 改动提 PR 仍满足截图验收要求 |
| WebKit（Tauri macOS 壳 / Safari）专属滚动/内存压测，或需完全零背景噪声的 A/B 性能基准 | 原生 macOS `WKWebView` / 独立 Chrome CDP | CodexHost 内置侧栏浏览器与 Chrome 均为 Chromium，无法复现 WebKit 橡皮筋回弹、无 `overflow-anchor` 与 4 进程 RSS 内存特征；详见 [references/perf-and-webkit-benchmarking.md](references/perf-and-webkit-benchmarking.md) |
| 官方 Codex Desktop（Electron）宿主集成或私有绑定兼容 | 隔离 Desktop（见第 2 节） | Desktop 升级兼容或输入卡顿排查转用 `codexhost-update-impact-audit` |

适用场景：

- 验证端到端真实能力：真实创建/切换 Thread、发送消息并观察完整回复流、设置保存与刷新持久化、跨页签与交互反馈。
- 为带可见 UI 改动的 PR 拍摄真实渲染截图（桌面端 / 手机端、亮暗主题、中英文矩阵）。
- 复现高成本、多机或历史聚合态（如 30 天用量看板、多节点 Remote Peers 拓扑、异常/空态）等难以自然触发的边界态。
- 对会话切换、长列表滚动、启动并发或内存占用做 Baseline vs Branch 的 A/B 性能压测与交互不回退验收。

核心原则：

- **必须测试真实能力，走完端到端闭环**：涉及会话建线程、模型回复后状态、设置持久化、工作区/Worktree/群聊或跨步交互的功能，无论使用 CodexHost 内置侧栏浏览器还是回退的 Chrome/Edge CDP，都必须真实操作跑完完整链路（可优先选轻量模型发简短测试消息），严禁只测静态页面、只测草稿态或用假数据糊弄过关。
- **不因缺特定浏览器阻断贡献者与 PR 截图**：在活跃 CodexHost 会话中默认直接使用 `codexhost browser`；若侧栏浏览器桥不可用，顺畅回退到本机 Chrome/Edge CDP 或手动真实浏览器完成实测与脱敏截图，绝不因为无侧栏浏览器报错卡死或省掉 PR 渲染截图。
- **CodexHost 侧栏浏览器协作与隔离守则**：始终用 `--new` 打开独立协作标签页访问隔离端口，严禁修改或关闭用户的其它标签页；遇到 `[ERRORS DETECTED]` 必须立刻排查 `browser console` / `browser network`，遇到 `USER_TOOK_OVER` / `USER_IN_CONTROL` 立即停手等待用户交还；任务结束后必须用 `browser close --tab <key>` 关闭本次测试标签页（必要时恢复 `--viewport auto`）。
- 仅在确实无法自然触发的高成本聚合态/罕见异常态或确定性性能压测中使用独立 CDP `Fetch.enable` / 隔离 Mock Host，不修改业务代码、不在页面内覆盖 `window.fetch`，并在汇报中明示实际所用浏览器驱动与 Mock 范围。
- 截完图必须用读图工具逐张肉眼检查对比度、排版截断、焦点框残留与隐私脱敏，确认无误后再交付。

## 4. 隔离与清理规则

- 不加 `--restart-host`，不运行 `npm stop`，不改 `~/.codexhost`。
- Codex 账号与各 Harness 的原生登录状态与用户共用：需要验证真实建线程、模型回复或状态切换的链路时，直接用简短测试消息（优先轻量模型）跑完完整流程；高成本聚合态或罕见异常态再用 CDP Fixture 造数。
- 用完按以下顺序清理，不遗留后台进程与临时目录：
  1. 关闭本次 CodexHost 侧栏测试标签页（`browser close --tab <key>`，必要时恢复 `--viewport auto`），若回退使用了独立 Chrome 则结束该进程，并停止本次 Web 进程；
  2. 停止隔离 Host：
     `target/debug/codexhost host stop --node <node> --host-runtime <工作树绝对路径>/packages/host-runtime/dist/main.js --data /tmp/codexhost-try`
  3. 删除 `/tmp/codexhost-try`。
- 验证 Bug 修复：先用基线代码（如 `main`）复现原问题，再用改动后的代码验证修复，并抽查相邻既有功能；复现不了如实说明。
- 并行实测：Web 每路使用独立数据目录与递增端口（`/tmp/codexhost-try-<编号>`，`4401+`）；Desktop 同一时间只能跑一个。
- 隔离 worktree 依赖：不要直接软链主仓库的 `node_modules`（npm workspaces 的相对软链会指回主仓库的 `packages/*`，导致改了 worktree 代码却加载主仓库产物）；macOS 用 `cp -cR <主仓库>/node_modules <worktree>/node_modules` 做写时复制，并同步复制嵌套的 `apps/web-ui/node_modules`（否则构建 Web UI 会回退到根 Vite 导致 chunk 构建失败），同时修正指向源 worktree 的绝对软链。
- 并行建树与清理：多路并行实测或小修 PR 时，由主会话统一 `git fetch` 并创建各路 worktree，再分派并行任务，避免并发抢占 `.git` 锁；完成后统一删除临时 worktree、测试 ref 并执行 `git worktree prune`。
- 汇报：说明试了什么、结果如何、哪些场景用了 Fixture Mock、哪些未覆盖。
