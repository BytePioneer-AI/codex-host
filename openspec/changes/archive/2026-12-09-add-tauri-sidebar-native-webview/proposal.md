# Proposal

## Why

在 CodexHost Tauri 2 Desktop 壳（`apps/desktop-shell`）中使用右侧栏浏览器时，此前所有非远端转发页面都会走后端无头浏览器的 Screencast 图片流渲染，存在帧率受限、交互延迟和清晰度折损的问题。桌面壳本身已经运行在本机原生 Webview 容器中，直接使用 Tauri 2 原生子 Webview 承载右侧栏浏览器，可以让外网、本机开发服务以及远程 Peer 本地端口转发页面全部实现零图片帧的原生渲染与真实浏览器导航体验。

## What Changes

- 在 `apps/desktop-shell/src-tauri` 启用 Tauri 2 `unstable` 多 Webview 特性，将主窗口命令与查找由单 Webview 专用的 `WebviewWindow` 迁移为多 Webview 兼容的 `Window` + `Webview`，确保附加子 Webview 后窗口控制、缩放、可见性、下载与通知均零回归。
- 新增 `apps/desktop-shell/src-tauri/src/sidebar_webview.rs`，在支持精确定位子 Webview 的平台（macOS WKWebView、Windows WebView2）提供受控命令集（`sidebar_browser_ensure`、`sidebar_browser_navigate`、`sidebar_browser_set_bounds`、`sidebar_browser_nav_action`、`sidebar_browser_close`）与状态回传事件，并施加严格隔离（独立存储配置、不注入 `init_script.js`、零 Tauri IPC 能力、仅放行 `http:`/`https:`、禁止嵌套 CodexHost 自身 origin、LRU 数量上限与主窗口重载/退出全量清理）。
- 在 `apps/desktop-shell/src-tauri/src/init_script.js` 中，仅面向主 Web 应用页面（且仅在受支持平台）通过 `window.__codexhostShell.sidebarBrowser` 暴露带能力版本号的受控桥接对象；Linux 平台由于上游 Tauri 2.12 GTK 容器不支持子 Webview 精确定位，不暴露该桥接并无缝保持既有 Web 路径。
- 在 `apps/web-ui/packages/client/ui-sidebar-browser/src/client/tauri/` 新增遵循 `BrowserPage`（`BrowserFrame` + `BrowserPresentation`）契约的 Tauri 原生载体，按 Electron → Tauri → Remote 优先级选择；支持远程 Peer 回环地址经 `requestSidebarBrowserForward` 解析后直连 `localUrl` 并保留 `displayUrl` 与映射提示，同时通过布局监听、缩放换算与前端浮层相交检测实时同步子 Webview 矩形与显隐。

## Decisions

- **保持主应用权限零泄漏**：子 Webview 使用独立前缀标签 `sidebar-browser-*`，不匹配任何 Tauri capability，不加载 `init_script.js`，且全部命令强制通过 `require_live_web_window` 校验调用方必须是主窗口的 live Web origin。
- **浮层防遮挡采用矩形相交隐藏/恢复**：检测到弹窗、下拉菜单、Modal、Popover 或 DockKit 拖拽与槽位相交时立即隐藏原生子 Webview，浮层消失后恢复显示，不引入截图冻结 Worker。
- **Linux 优雅回退不硬凑**：Tauri 2.12 在 Linux 上通过 `default_vbox()`（`GtkBox`）挂载子 Webview 且 `set_bounds` 为空实现，因此在 Linux 不暴露 `sidebarBrowser` 桥接，自动沿用既有链路，保证全平台编译、测试与 UI 零破坏。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `web-right-sidebar`：补充 Tauri 2 Desktop 壳右侧栏浏览器使用本机原生子 Webview 渲染公网、本机回环及远程 Peer 本地转发地址的要求、浮层防遮挡显隐同步与安全隔离边界。

## Impact

- `apps/desktop-shell/src-tauri/`：`Cargo.toml`、`build.rs`、`tauri.conf.json`、`capabilities/sidebar-browser.json`、`src/lib.rs`、`src/download.rs`、`src/notifications.rs`、`src/navigation.rs`、`src/init_script.js`、`src/sidebar_webview.rs`。
- `apps/web-ui/packages/client/ui-sidebar-browser/`：`src/client/tauri/*`、`src/client/index.ts`、`src/client/browser/BrowserFrame.ts`、`src/client/view/BrowserBody.tsx`、`test/tauri-browser.test.ts`。
