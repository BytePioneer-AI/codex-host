---
name: codexhost-isolated-testing
description: 用当前工作树的代码启动独立隔离环境的 Web 或 Desktop，进行功能实测、双引擎（Chrome CDP / 原生 macOS WKWebView）性能与内存 A/B 压测、边界态造数或 UI 渲染截图（桌面/手机、亮暗色、双语），不影响用户正在用的 Host 和数据。用于“实测这个功能”“启动测试环境试一下”“测一下性能/内存/卡顿”“给 UI 改动截图验收”；不用于单元测试或 Desktop 更新兼容审计。
---

# 隔离实测与 UI 截图

目标：用隔离环境验证当前工作树的可观测行为，或在 UI 改动 / 文档更新时产出可自检的渲染截图。单测已经能证明的，不再实测。

所有临时状态收进同一个独立目录（例：`/tmp/codexhost-try-<id>`），包含 Host 数据目录、临时测试仓库、独立浏览器 `user-data-dir` 与输出截图；在包含待测改动的工作树根目录执行。

## 1. Web（首选，零侵入，不影响用户的服务）

```bash
CODEXHOST_DATA_DIR=/tmp/codexhost-try npm start web -- --port 4401 --ch-data /tmp/codexhost-try
```

端口避开用户正在用的 Web（默认 4400）。启动后打开终端输出的地址手动试用，或按第 3 节接入独立 Chrome CDP 做自动化验证与截图。

## 2. Desktop（会替换正在运行的 Codex Desktop）

```bash
CODEXHOST_DATA_DIR=/tmp/codexhost-try npm start
```

仅在必须验证官方 Codex Desktop 宿主壳集成时使用；会替换正在运行的 Codex Desktop，用完后由用户在自己的工作树运行不带 `CODEXHOST_DATA_DIR` 的 `npm start` 恢复。

## 3. 浏览器驱动与测试模式选型

按测试目标选择最匹配、噪声最小的驱动方式，避免混用：

| 场景 | 推荐驱动 | 原因与参考 |
| --- | --- | --- |
| 单路真人视角交互实测、复现线上 Bug、同屏协作验收或需借用登录态 | `ego-browser`（ego-lite） | 语义 `page.snapshot()` / `page.screenshot()` / `page.cdp()` 更贴近真人操作；共享 profile 下避免执行全局清 Cookie/缓存 |
| 多路并行后台实测、无人值守多矩阵截图、CDP `Fetch.enable` 网络层拦截造数 | 独立无头 Chrome CDP | 独立 `--user-data-dir` 零噪声、不抢屏；详见 [references/cdp-testing-and-screenshots.md](references/cdp-testing-and-screenshots.md) |
| 前端性能 / HTTP/1.1 并发排队 / 内存 A/B 压测、滚动与 WebKit（Tauri macOS 壳 / Safari）专属实测 | 独立 Chrome CDP + 原生 macOS `WKWebView` | `ego-browser` 与 Chrome 均为 Chromium，无法复现 WebKit 橡皮筋回弹、无 `overflow-anchor` 与 4 进程 RSS 内存特征；详见 [references/perf-and-webkit-benchmarking.md](references/perf-and-webkit-benchmarking.md) |
| 官方 Codex Desktop（Electron）宿主集成或私有绑定兼容 | 隔离 Desktop（见第 2 节） | Desktop 升级兼容或输入卡顿排查转用 `codexhost-update-impact-audit` |

适用场景：

- 为带可见 UI 改动的 PR 拍摄渲染截图（桌面端 / 手机端、亮暗主题、中英文矩阵）。
- 复现高成本、多机或历史聚合态（如 30 天用量看板、多节点 Remote Peers 拓扑、异常/空态）等难以自然触发的边界态。
- 对会话切换、长列表滚动、启动并发或内存占用做 Baseline vs Branch 的 A/B 性能压测与交互不回退验收。
- 驱动固定交互流程并批量验证回归。

核心原则：

- **能走完真实全流程的优先走完闭环**：涉及会话建线程、回复后状态、设置持久化或跨步交互的功能，实测时不要因为顾虑模型调用而跳过真实首轮 Turn（可优先选轻量模型发简短测试消息），避免只测草稿态而漏掉后半程。
- 独立 Chrome 方案需带独立 `--user-data-dir` 与 `--remote-debugging-port`，一套实例同时覆盖桌面视口与手机视口，不碰用户日常浏览器配置；使用 `ego-browser` 时注意不要在共享 profile 上执行影响用户全局站点的清理操作。
- 仅在无法自然触发的边界态或确定性性能压测中使用 CDP `Fetch.enable` / 隔离 Mock Host，不修改业务代码、不在页面内覆盖 `window.fetch`。
- 截完图必须用读图工具逐张肉眼检查对比度、排版截断、焦点框残留与隐私脱敏，确认无误后再交付。

## 4. 隔离与清理规则

- 不加 `--restart-host`，不运行 `npm stop`，不改 `~/.codexhost`。
- Codex 账号与各 Harness 的原生登录状态与用户共用：需要验证真实建线程、模型回复或状态切换的链路时，直接用简短测试消息（优先轻量模型）跑完完整流程；高成本聚合态或罕见异常态再用 CDP Fixture 造数。
- 用完按以下顺序清理，不遗留后台进程与临时目录：
  1. 结束本次启动的独立 Chrome 与 Web 进程；
  2. 停止隔离 Host：
     `target/debug/codexhost host stop --node <node> --host-runtime <工作树绝对路径>/packages/host-runtime/dist/main.js --data /tmp/codexhost-try`
  3. 删除 `/tmp/codexhost-try`。
- 验证 Bug 修复：先用基线代码（如 `main`）复现原问题，再用改动后的代码验证修复，并抽查相邻既有功能；复现不了如实说明。
- 并行实测：Web 每路使用独立数据目录与递增端口（`/tmp/codexhost-try-<编号>`，`4401+`）；Desktop 同一时间只能跑一个。
- 隔离 worktree 依赖：不要直接软链主仓库的 `node_modules`（npm workspaces 的相对软链会指回主仓库的 `packages/*`，导致改了 worktree 代码却加载主仓库产物）；macOS 用 `cp -cR <主仓库>/node_modules <worktree>/node_modules` 做写时复制，并同步复制嵌套的 `apps/web-ui/node_modules`（否则构建 Web UI 会回退到根 Vite 导致 chunk 构建失败），同时修正指向源 worktree 的绝对软链。
- 并行建树与清理：多路并行实测或小修 PR 时，由主会话统一 `git fetch` 并创建各路 worktree，再分派并行任务，避免并发抢占 `.git` 锁；完成后统一删除临时 worktree、测试 ref 并执行 `git worktree prune`。
- 汇报：说明试了什么、结果如何、哪些场景用了 Fixture Mock、哪些未覆盖。
