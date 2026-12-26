# 双引擎性能 A/B 压测与零体验回退验收指南

面向 Web UI、Tauri macOS 桌面壳（WebKit）与移动端浏览器上的渲染性能、滚动稳定性、HTTP/1.1 并发排队与内存占用验证。仅在性能/内存压测或 WebKit 专项验收时阅读。

## 目录

1. [A/B 同口径压测原则](#1-ab-同口径压测原则)
2. [Chrome CDP 性能与网络排队采样](#2-chrome-cdp-性能与网络排队采样)
3. [原生 macOS WKWebView 压测与内存采样](#3-原生-macos-wkwebview-压测与内存采样)
4. [零体验回退探针（Zero-UX-Regression）](#4-零体验回退探针zero-ux-regression)
5. [报告口径与清理](#5-报告口径与清理)

---

## 1. A/B 同口径压测原则

- **同机同口径对照**：在独立 detached worktree 构建基线（通常为 `origin/main`），与待测分支使用**完全一致的构建模式、Mock Host Fixture 和视口配置**同机前后跑，比较 P50 / P95 增量与倍率，不以单次绝对值下结论。
- **使用生产构建产物**：先构建待测与基线两套 `apps/web-ui` 生产包（`dist/`）再测，避免 Vite dev/HMR 掩盖真实耗时。
- **确定性重载 Fixture**：
  - 避免依赖真实模型调用或本机实时会话历史（每次数据量和网络抖动不同）。
  - 用独立隔离的 Mock Host / 轻量本地 HTTP 服务提供固定测试集：同时包含短会话（如 5 轮）与重载长会话（如 15 轮、分页加载，单轮涵盖图片、折叠工具组、Diff、Shiki 多语言代码块、KaTeX、Mermaid）。
  - 涉及启动或后台并发优化时，在 Mock 端对后台低优先级 RPC（如额度查询、CLI 检测）显式注入稳定延迟（如 `450ms`），以复现浏览器同源 HTTP/1.1 6 连接池被占满导致的前台请求排队。

---

## 2. Chrome CDP 性能与网络排队采样

启动带独立 `--user-data-dir` 与 `--remote-debugging-port` 的无头 Chrome（命令见 [cdp-testing-and-screenshots.md](cdp-testing-and-screenshots.md)），用 Node 22+ 原生 `WebSocket` 建立单条持久 CDP 连接：

- **三层感知延迟指标**（多轮采样取 P50 / P95）：
  1. **即时反馈**：点击/按键到视觉选中态出现（如侧栏高亮），目标通常 `< 20ms`。
  2. **首帧可见（First Paint）**：目标视图关键内容首次绘制完成。
  3. **全量落稳（Settled）**：延迟水合、图片/图表/高度补偿全部结束且布局不再漂移。
- **网络并发与排队检测**：
  - 启用 `Network.enable`，按 `requestWillBeSent` / `loadingFinished` / `loadingFailed` 记录每个请求的起止时间戳。
  - 计算后台突发窗口内的**最大同时 in-flight 数**、**前台高优 RPC 在突发期的耗时**（对比空闲期基线判断是否队头阻塞），以及**重复触发次数**（如切会话期间不该重发的全局状态查询）。
- **布局与滚动漂移检测**：
  - 在每一帧 `rAF` 采样关键容器宽度（检查是否闪过默认窄宽如 `680px`）与距底偏移量 `maxBottomDrift`（贴底态应为 `0px`）。

---

## 3. 原生 macOS WKWebView 压测与内存采样

codexhost 的 Tauri macOS 桌面壳与 macOS/iOS Safari 均使用 **WebKit**，而 CodexHost 内置侧栏浏览器与 Chrome 均为 Chromium。凡涉及滚动锚定、橡皮筋回弹、大 DOM 渲染延迟或内存增长，必须在真实 `WKWebView` 上补测。

### 3.1 关键工程不变量

1. **必须使用真实可见窗口**：隐藏或最小化窗口下 WebKit 会节流 `requestAnimationFrame`，帧时间完全失真。在宿主中创建可见 `NSWindow`，并在页面内校验 `document.visibilityState === "visible"` 以及原生 `rAF` 触发占比（避免退化到 `setTimeout` 兜底）。
2. **隔离缓存与存储**：配置 `WKWebsiteDataStore.nonPersistent()`，保证每次 Baseline / Optimized 运行冷热态一致，不污染本机 WebKit 数据。
3. **原生输入事件**：验证滚轮、橡皮筋负 `scrollTop` 或拖拽交互时，优先通过 macOS 原生 `NSEvent` / `CGEvent` 派发，而非仅派发合成 JS 事件。

### 3.2 轻量 Swift 宿主壳结构

无需 Xcode 工程，直接在临时目录写单文件 `wk-bench.swift`，用 `swiftc -framework Cocoa -framework WebKit wk-bench.swift -o wk-bench` 编译执行：

- 创建带边框可见 `NSWindow`（如 `1440×900`）并挂载 `WKWebView`（`nonPersistent()` 数据存储）。
- 通过 `WKUserContentController.add(_:name:)` 注册消息桥接收页面 JSON 指标；通过 `webView.evaluateJavaScript` 驱动测试步骤。
- 完成后直接调用 `NSApp.terminate(nil)` 退出进程。

### 3.3 WebKit 4 进程物理 RSS 内存采样

`WKWebView` 的实际内存分散在 **宿主 App、`com.apple.WebKit.WebContent`、`com.apple.WebKit.GPU`、`com.apple.WebKit.Networking`** 四个系统进程中，仅采样宿主进程会严重低估真实占用：

- 在连续执行 N 次重载会话切换的每个检查点，枚举本宿主关联的 WebKit 进程组（可基于启动前后的新增 PID 或 `ps -o pid=,ppid=,rss=,comm=` 关联子进程）汇总物理 RSS（单位转换为 MB）。
- 关注**峰值 RSS** 与 **10 轮切换曲线斜率**：健康表现应为快速进入水平平台，而非随切换次数单调爬升。

---

## 4. 零体验回退探针（Zero-UX-Regression）

性能优化（延迟水合、DOM 顺序调整、缓存、CSS 选择器改写、并发节流）极易引入单测覆盖不到的交互回退。按改动涉及面挑选对应自动化探针，并与性能压测在同一次验收中执行：

| 改动类型 | 必测探针 | 通过标准 |
| --- | --- | --- |
| 调整 DOM 顺序 / 定位 / `z-index` | 在目标热区坐标调用 `document.elementFromPoint(x, y)`，并执行真实点击/拖拽与跨会话持久化检查 | 命中节点为目标交互元素（不被滚动层或遮罩截获），拖拽结果生效且切会话后保留 |
| 分帧/延迟水合、按需挂载 | 在首帧刚挂载、尚未全量落稳的窗口（`< 100ms`）立刻触发：向上滚轮、按 `Cmd/Ctrl+F`、点击折叠项、快速连点切换会话 | 向上滚轮不回弹到底部；`Cmd/Ctrl+F` 同步水合全部可搜节点；快速连点只落定最后目标不串态 |
| 滚动补偿、上滑加载历史 | 测试保存位置切出再切回、上滑触顶触发加载历史（Chrome + WebKit 橡皮筋负 `scrollTop`） | 还原偏差 `0px`；触顶加载不闪跳、不触发连锁多页拉取、不卡死在顶部 |
| 样式、CSS 选择器、工具栏布局 | 亮/暗双主题、毛玻璃/壁纸层计算样式核验、窄屏（如 `390×844`）工具栏溢出检测、可见首项间距检查 | 无视觉退化、无横向溢出、截图经读图工具肉眼确认无异常 |

---

## 5. 报告口径与清理

- **报告必须列明**：基线 commit 与待测分支、引擎清单（Chrome / WKWebView）、Mock Fixture 规格、A/B 量化对比表（含 P50 / P95 / 内存曲线 / 网络指标）、回退探针逐项结果（含失败项根因与复测证据）以及核验过的截图路径。
- **彻底清理**：所有临时 Swift 源码、编译产物、Mock 服务脚本、Chrome profile、JSON 原始采样与截图统一放入 `/tmp/codexhost-bench-<id>/`；结束后停止临时服务、清理临时 worktree 与 `/tmp/codexhost-bench-<id>/`，确保仓库工作树干净。
