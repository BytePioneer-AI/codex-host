# Proposal

## Why

当前独立桌面壳基于 Tauri v2，在 macOS 上依赖系统 `WKWebView`（WebKit）。重度长对话场景下，WebKit 默认 60fps 帧率上限、第三方虚拟滚动的 WebKit 延迟回弹分支以及图形合成层与内存回收短板，导致桌面端在 macOS 上既比 Chrome 明显卡顿，又容易在长时间使用后内存膨胀，且不同平台的系统 WebView 引擎持续产生高额兼容维护税。现在需要将自有桌面壳彻底迁移至 Electron 薄壳，让桌面端获得与 Chrome 一致的渲染流畅度、稳定内存曲线与统一渲染体验（本阶段交付 macOS 与 Windows 桌面端 4 个运行时骨架 target，Linux 继续维持无头 Web/CLI 发行）。

## What Changes

- **BREAKING**：将 `apps/desktop-shell/` 彻底由 Tauri v2（Rust/Obj-C 壳）替换为 Electron 纯前端渲染薄壳（仍连接本机 `web-server`，保留全部共享后台、内置 Node 与 `apps/web-ui` 业务代码），并在迁移验收完成后移除 `apps/desktop-shell/src-tauri/`。
- 通过 `preload` 100% 保持既有 `window.__CODEXHOST_DESKTOP_SHELL__` 与 `window.__codexhost*` 桥接契约及三层 Origin 安全隔离，完整覆盖现有桌面壳能力（主窗、多会话窗、预览窗、侧栏内置原生浏览器、托盘、缩放、流式下载托盘、原生通知与角标、文件拖放、系统字体、窗口遮挡与休眠、单实例与 `codexhost://` 深度链接）。
- 重构扩展独立浮窗（`packages/extension-backend`），由“每次独立拉起壳进程”改为“由常驻 Electron 主壳单实例统一托管”，消除多实例锁冲突与双倍内存开销。
- 新增 Electron 运行时骨架包制作、镜像托管与 npm 按需首次自动拉取机制：本阶段交付 macOS 与 Windows 4 个运行时骨架 target（`darwin-arm64` / `darwin-x64` / `win32-x64` / `win32-arm64`），图形安装包（macOS DMG / Windows 安装器）开箱内置骨架包；`@codexhost/cli` npm 平台包仅携带轻量化壳业务代码，macOS/Windows 桌面用户首次执行图形启动命令时无需询问确认、直接带进度自动下载一次并跨版本长期缓存复用（失败自动回落浏览器 Web）；Linux 继续维持无头 Web/CLI 发行。
- 适配 Rust 底座与发布链路：`crates/launcher`（路径探测、清除 `ELECTRON_RUN_AS_NODE`、整棵进程树停服）、`crates/updater`（Windows 进程树与目录句柄清理、升级恢复）、`scripts/release/` 与 CI（macOS 嵌套 `.framework`/Helper 深度签名与 Hardened Runtime 公证、Windows 安装器打包、npm 包去壳、独立运行时包上传至 CNB / R2 / GitHub Releases）以及 `tools/dev-desktop/` 与产品文档。

## Decisions

- **Electron 仅作纯前端薄壳，不尝试用 `ELECTRON_RUN_AS_NODE=1` 替代内置 Node**：仓库存在 Windows FFI 符号导出、OpenSSH shebang、30+ 处 `process.execPath` 假定、Node 24 + OpenSSL 强约束、Linux 无头发行及 macOS TCC 安全边界等硬阻断，必须关闭 `RunAsNode` Fuse 并保留独立内置 Node 运行时。
- **彻底替换 Tauri，不做“macOS Electron + Windows Tauri”长期双壳混血**：长期维护两套异构壳栈会叠加双倍工程税；收敛至 Electron 可统一 macOS 与 Windows 桌面端渲染内核与侧栏浏览器体验，同时前端代码具备 Linux 兼容与降级基础（本阶段仅交付 macOS/Windows 4 个运行时骨架 target，Linux 继续维持无头 Web/CLI 发行）。
- **不将 100+ MB Electron 二进制塞进 `@codexhost/cli` npm 平台包，改为自托管预定制骨架包 + 首次图形启动零询问自动拉取并跨版本缓存**：当前 npm 平台包解压已达 ~103 MiB 且发版高频（约 10 版/周）；预定制骨架包（配好品牌图标、`com.codexhost.shell`、权限声明、安全 Fuse 与裁剪多语言；macOS 经 Apple Developer ID 深度签名、公证并 staple，Windows 当前以 SHA-256 清单校验分发、待配置 Authenticode 证书后启用代码签名）仅随 Electron 主版本更新并采用不可变标签发布，既保住 npm 轻量与国内镜像速度，又让 npm 用户零断层使用桌面端。
- **100% 保留 Electron 无内置 API 的 3 项原生能力**：macOS 通知真实权限探测、系统字体枚举与窗口完全遮挡通过轻量原生辅助 / Rust 内部命令补齐，不因迁移降级既有体验。

## Capabilities

### New Capabilities
- `electron-desktop-shell`: 基于 Electron 的桌面薄壳行为契约（本阶段交付 macOS / Windows 4 个运行时骨架 target，Electron 代码具备 Linux 前端兼容与降级基础、Linux 发行继续维持无头 Web/CLI），涵盖既有桌面壳全部窗口、托盘、下载、通知角标、多会话窗、侧栏视图、扩展浮窗单主进程托管、三层源隔离与安全边界。
- `desktop-shell-runtime-delivery`: Electron 预定制运行时骨架包的分发、不可变标签与 SHA-256 锁定校验、npm 首次图形启动无确认自动拉取、跨版本共享缓存复用及失败回落浏览器的契约。

### Modified Capabilities
- `web-right-sidebar`: 将桌面壳右侧栏原生子视图与远程 Peer 回环地址原生渲染契约从 Tauri 2 更新为 Electron 桌面壳（本阶段交付 macOS / Windows，保留 Linux 前端兼容与降级基础），保留浮层遮挡自动隐藏与严格隔离边界。
- `web-background-service`: 更新 npm 环境下首次图形启动自动准备桌面运行时及断网回落 Web 的行为，并要求 `codexhost stop` 彻底终止受管理桌面壳整棵进程树。
- `github-release-background-update`: 更新 Windows 覆盖安装与自动更新对 Electron 桌面壳进程树和安装子目录的清理边界、macOS 嵌套签名公证要求，以及 npm 更新跨版本复用已缓存桌面运行时的行为。

## Impact

- 受影响代码：`apps/desktop-shell/`（重写并移除 `src-tauri/`）、`packages/extension-backend/src/windows.ts`、`crates/launcher/`、`crates/updater/`、`crates/platform/`、`scripts/release/`、`.github/workflows/release-packages.yml`、`tools/dev-desktop/`、`apps/web-ui/`（少量样式与浮层交互校准）及 `docs/product/standalone-web.md`。
- 不受影响：`packages/host-runtime`、`packages/web-server`、全部 Harness Adapter、`packages/mapping-store`、`packages/renderer-extension`、`crates/shim`、`apps/android-shell` 与官方 Codex 流量归属。
