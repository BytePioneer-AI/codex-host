# Tasks

## 1. Electron 桌面薄壳核心与原生能力实现

- [x] 1.1 在 `apps/desktop-shell/` 建立独立 Electron 主进程、`preload` 与共享模块，实现核心生命周期与安全隔离：按规范化数据目录隔离 `userData` 与单实例控制服务（`app.requestSingleInstanceLock` + `desktop-shell-instance.json` 回环 nonce TCP 服务 + `desktop-shell-ready.json`）、固定 `bootstrap.cjs` 外置代码路径安全校验、内置引导/加载页复用、Web 就绪轮询与切机、三层源（`Embedded`/`ActiveWeb`/`HomeWeb`）主进程权限校验、`contextIsolation: true` + `sandbox: true` 下完整兼容 24 个 `window.__*` 全局对象与 4 个 `CustomEvent` 及动态 `window.__codexhostWindowHidden`、主窗口（含 macOS 原生 `trafficLightPosition` 与 Windows Shadow DOM 标题栏）与独立多会话窗（上限 12 个）及只读图片预览窗、`codexhost://` 深度链接、11 档缩放、窗口几何状态记忆、5 分钟隐藏休眠与渲染进程崩溃 60s/3 次熔断。
  - 验证：新增壳核心单元测试覆盖三层源鉴权拦截、单实例路由转发、缩放/状态持久化、`bootstrap.cjs` 路径校验与崩溃熔断状态机，执行对应 Vitest 聚焦测试通过，并确认 `preload` 完整暴露既有 `window.__codexhost*` 契约。
- [x] 1.2 实现 Electron 壳全部原生系统集成能力与 macOS 纯 C N-API v8 桥接：侧栏隔离 `WebContentsView`（含前进/后退/刷新、协议与同源阻断、浮层避让隐藏）、工作区本机认证流式下载与 `.part` 原子提交及文件管理器定位、基于 `webUtils.getPathForFile` 的文件夹拖放、系统托盘与 macOS 顶部菜单及快捷键录制抑制、复用 `macos_notifications.m`/`macos_occlusion.m` 封装的 N-API `.node`（`UNUserNotificationCenter` 真实权限与 `NSWindow` 遮挡）、跨平台数字角标（macOS Dock + Windows 32×32 RGBA 任务栏覆盖图标与托盘角标）及通过 `codexhost internal list-fonts` 的系统字体枚举。
  - 验证：为侧栏导航安全策略、流式下载原子写入/取消、通知权限与限流、Windows 角标渲染补齐聚焦单测并通过；验证 macOS N-API `.node` 本地 `clang` 编译与加载；在隔离数据目录启动 Electron 开发壳完成各交互点实测。

## 2. 扩展独立浮窗单主进程托管改造

- [x] 2.1 改造 `packages/extension-backend/src/windows.ts`（保持 `createExtensionWindows` 100% 单函数自包含以兼容 `index.ts` `.toString()` 序列化）与 Electron 主壳浮窗托管模块：移除独立多进程 `spawn(..., ["--extension-window"])`，改为经由 `desktop-shell-instance.json` 本地回环 nonce TCP 通道请求主壳创建/关闭置顶浮窗与跳转主窗路由（主壳未运行时先通过 Launcher 以 `--tray` 后台拉起），浮窗受限 preload 暴露既有 `window.codexhostWindow.{ clickThroughSupported, startDragging(), setHitRegions(regions) }`（macOS/Windows 用 `setIgnoreMouseEvents(true, { forward: true })`，Linux X11 用光标检测兜底，Wayland 置 `false`），保留严格回环 URL、尺寸与屏幕边界校验。
  - 验证：更新并执行 `packages/extension-backend/test/windows.test.ts` 与主壳浮窗 Vitest 单测，覆盖序列化自包含执行、合法/非法 URL 与尺寸校验、主壳托管开启/关闭/路由跳转及失败超时边界；真机实测扩展浮窗点击穿透与拖动且不产生第二个桌面壳进程。

## 3. Rust 底座适配与 npm 运行时自动拉取

- [x] 3.1 升级 `crates/launcher`、`crates/platform` 并新增 `apps/desktop-shell/runtime-installer.mjs`：支持 Electron 壳安装路径（macOS `Contents/Helpers/CodexHost.app`、Windows `libexec/codexhost-shell/codexhost-shell.exe`、Linux 预留路径及源码开发态）；迁入 `system_fonts` 至 `crates/platform` 并在 `crates/launcher` 提供 `internal process-identity` 与 `internal list-fonts` 子命令；启动前显式清除 `ELECTRON_RUN_AS_NODE` 并按需传递 `CODEXHOST_SHELL_APP_DIR`；将 `desktop_shell::stop` 改造为彻底终止桌面壳整棵进程树；实现 npm 渠道首次图形启动的快路径缓存校验 + `fs2` 并发锁 + 无确认调用 `runtime-installer.mjs`（CNB/R2/GitHub 竞速、SHA-256 校验、原子解压与跨版本复用）、失败回落浏览器 Web 及 `codexhost app --install-runtime` 预装入口。
  - 验证：执行 `cargo test -p codexhost-launcher -p codexhost-platform` 与 `runtime-installer` Vitest 聚焦单测，覆盖新路径探测、`ELECTRON_RUN_AS_NODE` 清除、进程树停止、内部命令 JSON 输出、缓存命中复用、并发锁与摘要失败回落浏览器。
- [x] 3.2 升级 `crates/updater`（`prepare_install.rs`、`restart.rs`、`install.rs`）：扩展 Windows `prepare-install` 按目录枚举并停止 `libexec/codexhost-shell/` 下全部 Electron/Helper/Crashpad `.exe` 子进程；更新升级前后桌面壳路径识别与恢复拉起逻辑；确保 npm 更新在运行时版本不变时复用本地缓存。
  - 验证：执行 `cargo test -p codexhost-updater` 覆盖 Windows 子目录多进程识别清理、更新恢复路径匹配与回滚边界测试。

## 4. 预签骨架包、发布打包、CI 与前端/文档收口

- [x] 4.1 实现 Electron 运行时骨架包制作脚本（`scripts/release/build-electron-runtime.mjs`）与独立构建工作流（`.github/workflows/build-electron-runtime.yml`）：支持官方 `SHASUMS256.txt` 校验下载、品牌图标（`apps/desktop-shell/icons/`）与 `Info.plist`/Windows 元数据定制、裁剪无用多语言包、`@electron/fuses` 关闭 `RunAsNode` 等安全加固、固定 `bootstrap.cjs` 外置代码加载校验、内嵌 macOS N-API `.node` 及 Hardened Runtime 深度签名与公证，并在 `sync-r2.mjs` / `sync-cnb.mjs` 中豁免 `electron-runtime-*` 免受常规旧版滚动清理。
  - 验证：补齐并运行 `tests/release/` 下骨架包清单生成、符号链接安全边界与 R2/CNB 清理豁免单测；本地验证 macOS 骨架构建流程与 `codesign --verify --deep --strict`、Fuse 配置检查。
- [x] 4.2 升级打包发布、版本脚本、门禁与开发工具链：`scripts/release/prepare-payload.mjs`（定向放行 `CodexHost.app` 内部合法相对符号链接并改打 Electron 壳）、`scripts/release/macos/package.sh` 与 `macos-shell-bundle.mjs`（新增 Electron/Helper entitlements、`ditto` 拷贝与自底向上深度签名）、`scripts/release/windows/Installer.iss`、`scripts/release/prepare-npm.mjs`（npm 平台包仅打轻量化 JS 壳与运行时清单）、`scripts/release/prepare-version.mjs`、`scripts/release/generate-brand-icons.mjs`、`.github/workflows/{release-packages,ci}.yml`、`package.json`（`build:shell`）、`tests/vitest.config.js`、`tools/check-file-size.mjs`、`tools/file-size-baseline.json` 与 `tools/dev-desktop/`（按精确路径启停防误杀官方 Codex Desktop）。
  - 验证：运行匹配的 `tests/release/` 与 `tools/dev-desktop` 测试套件全绿；本地验证 macOS `.app` 深度签名无报错且 npm 平台包不含 Electron 二进制。
- [x] 4.3 完成 `apps/web-ui` 极少量适配（macOS 红绿灯坐标校准、确认侧栏 `WebContentsView` 弹层隐藏覆盖全部模态/菜单、切换 3 处直读 `init_script.js` 的单测）、移除 `apps/desktop-shell/src-tauri/` 与残留 Tauri 引用、更新 `docs/product/standalone-web.md`、`docs/operations/codexhost-console.md`、`docs/operations/environment-variables.md`、`docs/index.md` 及 `.agents/skills/codexhost-release/`，并在隔离环境完成 macOS 全功能与流畅度回归及截图验收。
  - 验证：按 `codexhost-isolated-testing` 完成亮/暗双主题、窄屏、缩放、红绿灯、侧栏浏览器遮挡、拖拽、下载、通知角标、扩展浮窗、与官方 Codex Desktop 双开共存及流畅度实测截图验收，确认无 Tauri 残留引用与回归。
