# Design

## 1. Tauri 2 多 Webview 兼容与主窗口零回归

Tauri 2.12 中 `Window::is_webview_window()` 仅在窗口只包含与自身同名的一个 Webview 时返回 `true`。一旦通过 `Window::add_child` 挂载右侧栏子 Webview，`app.get_webview_window("main")` 将返回 `None`，任何接收 `tauri::WebviewWindow` 参数的命令都会报错 `current webview is not a WebviewWindow`。

因此：
- 主窗口仍由 `WebviewWindowBuilder` 创建（开启 `unstable` 后 `tauri-runtime-wry` 会自动把主 Webview 作为填充全窗、开启 `auto_resize` 的子 Webview 挂载），在 Windows 上构建后调用 `window.set_resizable(true)` 主动补挂 `undecorated_resizing` 边缘缩放钩子，保证无边框缩放零回归。
- 所有 `MAIN` 查找拆分迁移到 `app.get_window(MAIN)`（窗口显隐、最小化、焦点、主题）与 `app.get_webview(MAIN)`（导航、eval、URL 读取、缩放）。
- `lib.rs` 中全部 `#[tauri::command]` 参数由 `tauri::WebviewWindow` 改为 `tauri::Webview`（通过 `webview.window()` 访问宿主窗口）。
- `sidebar_browser_ensure` 声明为 `async fn` 命令，确保 `Window::add_child` 从工作线程派发至主线程，规避 Windows WebView2 同步命令死锁。
- Linux 下 `tauri-runtime-wry` 将子 Webview 打包进 `GtkBox` 且 `set_bounds` 为空操作，故通过 `sidebar_webview::is_supported_platform()`（`macos || windows`）控制能力开放，Linux 编译通过且自动回退既有 Web 载体。

## 2. 安全隔离与生命周期治理

- **来源鉴权**：所有 `sidebar_browser_*` 命令必须通过 `require_live_web_window(&webview, &shell)` 校验，仅允许主窗口处于 `Page::Web` 且 URL 属于已认证 live Web origin 时调用。
- **独立 Capability**：新增 `capabilities/sidebar-browser.json`，仅绑定 `"webviews": ["main"]` 与本地回环 URL；子 Webview 标签统一为 `sidebar-browser-<seq>`，不匹配任何 capability，具备零 Tauri IPC 权限。
- **脚本与协议隔离**：子 Webview 不注入 `init_script.js`；导航仅放行 `http:` / `https:`（及初始化 `about:blank`），严格屏蔽 `file:`、`tauri:`、`javascript:`、`data:`、`blob:`，并拒绝带 userinfo 的命令输入以及 CodexHost 应用自身 origin（含 Tauri 内置 origin 与 live Web origin），防止递归嵌套。
- **存储隔离**：macOS 通过固定 16 字节 `data_store_identifier`（macOS 14+）隔离持久化数据存储；Windows 通过 `data_dir/sidebar-browser-profile` 独立数据目录隔离 Profile。
- **弹窗与状态事件**：`on_new_window` 一律返回 `NewWindowResponse::Deny`，对合法 HTTP(S) URL 向主 Webview 派发 `openTab` 事件由前端新开侧栏标签；`on_page_load` 与 `on_document_title_changed` 向主 Webview 派发 `state` 事件（携带 URL、标题、loading、原生 `canGoBack`/`canGoForward`）。
- **资源上限与全量回收**：活跃子 Webview 上限为 8 个，超限时按 LRU 回收最久未使用的标签；主窗口重载/导航离开、切回 onboarding/loading、窗口销毁或应用退出时全量关闭全部子 Webview。

## 3. 坐标缩放换算与浮层防遮挡

- **坐标换算**：前端上报右侧栏槽位 `getBoundingClientRect()` 的 CSS 坐标 `(x, y, width, height)` 与视口尺寸 `(viewportWidth, viewportHeight)`。Rust 根据窗口逻辑内尺寸 `winLogical = inner_size / scale_factor` 计算 `scaleX = winLogical.width / viewportWidth`、`scaleY = winLogical.height / viewportHeight`（无视口尺寸时回退 `shell.zoom.scale()`），换算为窗口逻辑 DIPs 并钳制在窗口范围内，再传入 `Webview::set_bounds(Rect { LogicalPosition, LogicalSize })`。该方式同时兼容 Retina/高 DPI、任意主窗口缩放档位及缩放切换瞬间，不会出现边缝错位。
- **显隐与防遮挡**：
  - 未请求任何地址（起始空态）或处于恢复提示态时，不创建/不显示原生子 Webview，避免盖住占位与恢复按钮。
  - 监听 `ResizeObserver`、`window.resize`、`scroll`（捕获）、`document.visibilitychange`、`codexhost:window-hidden-change`、`window.__codexhostZoom.subscribe`、祖先 `[inert]` 变更以及 `document.body` 的浮层 DOM 变化。
  - 当页面存在 `[data-dockkit-pointer]`（拖拽布局中）或任意可见覆盖层（`[role="dialog"]`、`[role="alertdialog"]`、`[role="menu"]`、`[role="listbox"]`、`[aria-modal="true"]`、`[data-menu-popup]`、`[data-state="open"]`、`dialog[open]` 等）且为全屏模态或与槽位矩形相交时，立即下发 `visible: false` 隐藏子 Webview，浮层关闭后即时恢复 `visible: true`。

## 4. 前端载体选择与远程 Peer 端口转发

- `ui-sidebar-browser/src/client/index.ts` 按优先级选择载体：
  1. `dshDesktop?.protocolVersion === 1 && dshDesktop.browser` → `createElectronPage`；
  2. `window.__codexhostShell?.sidebarBrowser`（版本 >= 1 且处于本机回环源）→ `createTauriPage`（启用 `keepMounted: true`，切页时仅隐藏不重载）；
  3. 其余环境（纯浏览器 Web / 手机 / Linux Desktop）→ `createRemotePage`。
- `TauriWebViewFrame.loadUrl(target)`：
  - 若当前在本地回环源且目标命中 `isLoopbackNavigationUrl(target.url)`，调用既有 `requestSidebarBrowserForward(sessionId, target.url)`；
  - 命中 `mode: "forwarded"` 时，原生子 Webview 直接导航至 `result.localUrl`，地址栏保留 `result.displayUrl`，外部打开按钮指向 `result.localUrl`，展示简洁映射提示条（不含“切回画面流”按钮，因为当前已走原生子 Webview）；后续在同 `localOrigin` 内跳转时自动映射回 `displayOrigin` 展示，跳出该 origin 后清除映射提示；
  - 未命中转发或普通外网 URL 时，直接由原生子 Webview 加载 `target.url`。
