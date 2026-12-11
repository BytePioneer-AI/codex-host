# Tasks

- [x] 核实 Tauri 2.12 `unstable` 多 Webview API 与现有 `apps/desktop-shell/src-tauri` 各模块兼容性及平台边界。
- [x] 将 `apps/desktop-shell/src-tauri` 主窗口查找与命令参数从 `WebviewWindow` 迁移为 `Window` + `Webview`，并在 Windows 保留无边框缩放钩子。
- [x] 新增 `apps/desktop-shell/src-tauri/src/sidebar_webview.rs`、Capability 配置与命令注册，完成受控子 Webview 生命周期、协议/Origin 拦截、坐标缩放换算、原生前进/后退/刷新、状态回传与 LRU/退出清理。
- [x] 在 `apps/desktop-shell/src-tauri/src/init_script.js` 仅面向主 Web 页面暴露 `window.__codexhostShell.sidebarBrowser` 桥接对象。
- [x] 在 `apps/web-ui/packages/client/ui-sidebar-browser/src/client/tauri/` 实现 `TauriWebViewFrame`、`TauriWebViewPresentation`、浮层防遮挡检测与载体工厂，并接入 `index.ts` 与 `BrowserBody.tsx`。
- [x] 补充 Rust 单元测试与前端聚焦单元测试，执行 `cargo test`、`vitest`、`build:web:ui`、`openspec validate` 及禁词自检。
