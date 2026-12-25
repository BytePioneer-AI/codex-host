# Design

## Context

动机与范围见 [proposal.md](./proposal.md)。当前基线（`origin/main`）关键现状与约束：

- 现有桌面壳位于 `apps/desktop-shell/src-tauri/`（Tauri v2，独立 Cargo workspace，含 32 个源码文件、`build.rs` 声明的 **47 条 IPC 命令**、9 份 capability ACL、5 个 macOS Obj-C `.m` 文件、`session_window.rs` 多会话窗与 `windows_badge.rs` 任务栏角标），前端复用 `apps/desktop-shell/ui/` 引导/加载页，并向实时 Web 页注入 `init_script.js`（暴露 24 个 `window.__*` 全局对象、4 个 `CustomEvent`、`data-codexhost-shell` 等根属性及 Windows 自定义标题栏 Shadow DOM）。
- 电脑端保持单一安装包与唯一共享后台：`crates/launcher` 与 `crates/updater` 负责 `AppServerHost`、`web-server`、内置 Node `v24.22.1` 及桌面壳生命周期；`crates/launcher/Cargo.toml` 刻意不引入 HTTP/TLS/解压重依赖；官方 Codex Desktop（Electron，`com.openai.codex`）可与自有桌面壳（`com.codexhost.shell`）同时开启。
- `origin/main` 正式 macOS 发布走 Apple Developer ID + Hardened Runtime（`--options runtime --timestamp`）+ Notary 公证（`scripts/release/macos/package.sh`、`.github/workflows/release-packages.yml`）；`scripts/release/prepare-payload.mjs` 当前禁止 Payload 内出现任何符号链接。
- `packages/extension-backend/src/windows.ts` 当前通过独立 `spawn(executable, ["--extension-window"])` 拉起浮窗，且 `packages/extension-backend/src/index.ts:510` 通过 `createExtensionWindows.toString()` 将其序列化注入独立子进程。
- 仓库已有双源镜像发布体系（GitHub Releases + R2 保留 5 版 + CNB 保留 15 版），且 `@codexhost/cli` 周下载约 7.5k、每周发布约 10 版，平台子包解压体积已达 ~103 MiB。

## Decisions

### 1. 架构定位：Electron 纯前端薄壳 + 独立内置 Node（禁止 `ELECTRON_RUN_AS_NODE`）
- **决策**：保留 Rust `crates/launcher` / `crates/updater` / `crates/platform` / `crates/shim` 与独立内置 Node `v24.22.1`，`apps/desktop-shell/` 重写为独立 Electron 前端薄壳包（置于根 `package.json` `workspaces` 之外，避免根 `npm ci` 在无头 CI 和后端开发中下载 ~110 MB Electron 二进制），仍连接本机 `web-server`。初版锁定稳定版 **Electron `45.8.2`**（`@electron/fuses@2.1.3`、`rcedit@5.0.2`）。
- **放弃**：使用 `ELECTRON_RUN_AS_NODE=1` 复用 Electron 内置 Node 来对冲体积（Windows `koffi.load(null)` `uv_get_osfhandle`、OpenSSH shebang、30+ `process.execPath` 假定、Node 24 + OpenSSL 约束、Linux 无头发行与 macOS TCC 安全边界均构成硬阻断）。

### 2. 目录布局与三种启动形态契约
- **源码与构建产物**：
  - 源码位于 `apps/desktop-shell/src/{shared,main,preload}/`，macOS 原生 N-API 源码位于 `apps/desktop-shell/native/`，品牌图标迁至 `apps/desktop-shell/icons/`，Node 侧运行时下载器为 `apps/desktop-shell/runtime-installer.mjs`，复用 `apps/desktop-shell/ui/`。
  - `esbuild` 编译输出至 `apps/desktop-shell/dist/`（`main/bootstrap.cjs`、`main/main.cjs`、`preload/main-preload.cjs`、`preload/extension-window-preload.cjs`）；macOS 下 `clang` 编译输出 `apps/desktop-shell/dist/native/codexhost_macos_bridge.node`。
- **三种启动形态统一加载规则**：
  1. **图形安装包（DMG / Windows 安装器）**：
     - macOS：`codexhost.app/Contents/Helpers/CodexHost.app/Contents/MacOS/CodexHost`（`Resources/app/` 内含固定 `bootstrap.cjs`、壳编译产物 `shell/`、`ui/`、`icons/` 及签名后的 `native/codexhost_macos_bridge.node`）；
     - Windows：`<install_root>/libexec/codexhost-shell/codexhost-shell.exe`（收拢到独立子目录，`resources/app/` 内含相同结构）。
     - 未传 `CODEXHOST_SHELL_APP_DIR` 时，`bootstrap.cjs` 直接加载内置 `./shell/main.cjs`。
  2. **npm 平台包 + 共享预签运行时缓存**：
     - npm 平台包（`darwin-*` / `win32-*`）不内置 Electron 二进制，仅携带轻量 JS 壳代码 `app/desktop-shell/`（含 `main.cjs`、`preload/*.cjs`、`ui/`、`icons/`、`runtime-installer.mjs`）与 `app/desktop-shell-runtime.json`；
     - 共享缓存目录：`~/.codexhost/runtime/electron-<runtimeVersion>-<target>/`（或由 `CODEXHOST_RUNTIME_CACHE_DIR` 覆写），就绪标记 `.runtime-ready.json`，并发锁 `.runtime-install.lock`；
     - Launcher 通过环境变量 `CODEXHOST_SHELL_APP_DIR=<npm_pkg>/app/desktop-shell` 启动缓存中的预签骨架（macOS 经 `/usr/bin/open -n -g -a <bundle> --env ...` 保持 LaunchServices 前台 QoS），`bootstrap.cjs` 严格校验该目录为绝对路径、非全局可写（Unix 校验 mode & 0o002 == 0）、存在 `main.cjs` 后加载，骨架包自身签名永不被 npm 升级破坏。
  3. **源码开发态（`npm start app`）**：
     - Launcher 与 `tools/dev-desktop/app.mjs` 定位本地开发 Electron（`apps/desktop-shell/node_modules/electron/dist/...`）并以 `<repo>/apps/desktop-shell` 作为入口启动（或经 `CODEXHOST_DESKTOP_SHELL_PATH` 覆写）。

### 3. 预定制 Electron 运行时骨架包、镜像隔离与零询问自动拉取
- **骨架包构建**：新增 `scripts/release/build-electron-runtime.mjs` 与 `.github/workflows/build-electron-runtime.yml`，按固定 `electronVersion`（初版 `45.8.2`）构建并校验 4 端骨架包（`darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`）：
  1. 下载官方 Electron zip 并校验官方 `SHASUMS256.txt`；
  2. 品牌定制：macOS 改名 `CodexHost.app`、替换 `AppIcon.icns`、生成 `CFBundleIdentifier=com.codexhost.shell` / `codexhost://` / `LSUIElement=true` / `NSMicrophoneUsageDescription` 的 `Info.plist`，并内嵌预编签名的 `codexhost_macos_bridge.node`；Windows 改名 `codexhost-shell.exe` 并用 `rcedit` 写入图标与元数据；
  3. 裁剪非必需 Chromium locale `.pak`/`.lproj`（保留 `en`/`en-US`/`zh-CN`/`zh-TW` 等受支持语言）；
  4. 写入固定 `bootstrap.cjs` 并应用 `@electron/fuses`：`RunAsNode=false`, `EnableNodeOptionsEnvironmentVariable=false`, `EnableNodeCliInspectArguments=false`, `OnlyLoadAppFromAsar=false`；
  5. macOS 使用 Developer ID + Hardened Runtime 深度签名并公证骨架包；
  6. 发布至独立前缀/标签：`releases/electron-runtime/<runtimeVersion>/`（R2）与 `electron-runtime-v<runtimeVersion>`（GitHub Releases & CNB），**并在 `sync-r2.mjs` / `sync-cnb.mjs` 滚动清理逻辑中显式豁免 `electron-runtime-*`**。
- **npm 零询问自动拉取分工（零新 Rust HTTP 依赖）**：
  - `crates/launcher` 在图形会话执行 `codexhost` / `codexhost app` 且安装包存在 `app/desktop-shell-runtime.json` 时：
    - **快路径**：Rust 直接读取并验证 `~/.codexhost/runtime/electron-<runtimeVersion>-<target>/.runtime-ready.json` 与可执行文件存在（<1 ms，不启动 Node）；
    - **冷启动缺失路径或 `codexhost app --install-runtime`**：Rust 通过既有 `fs2` 持 `.runtime-install.lock` 锁并二次检查缓存；仍未命中时**不经交互确认**直接拉起 `node --disable-warning=UNDICI-EHPA --use-system-ca <pkg>/app/desktop-shell/runtime-installer.mjs --manifest <manifest> --cache-dir <cacheDir>`（继承 TTY 输出简洁进度提示）；脚本内完成 CNB/R2/GitHub 并发探测、流式下载、字节数与 SHA-256 校验、系统 `ditto`/`tar` 解压至同目录临时目录并原子 `rename` 写入 `.runtime-ready.json`；失败则清理临时产物，Launcher 打印原因并自动回落浏览器打开本机 Web。

### 4. 桥接契约对等、三层 Origin 安全隔离与原生能力映射
- **前端零侵入契约 & `contextIsolation: true` 跨世界细节**：
  - `main-preload.cjs` 启用 `contextIsolation: true` 与 `sandbox: true`，通过 `contextBridge.exposeInMainWorld` 暴露全部冻结桥接对象（`__CODEXHOST_DESKTOP_SHELL__`, `__CODEXHOST_NATIVE_SHELL__`, `__codexhostShell`, `__codexhostZoom`, `__codexhostNotifications`, `__codexhostDownloads`, `__codexhostDesktopHostSwitcher`, `__codexhostFonts`, `__codexhostWindows`, `__codexhostHostNavigation`, `__codexhostShortcutRecording`, `__codexhostCodexDesktop`, `__codexhostSetDraftInMemory`, `__DSH_HOST_PATHS__` 等）以及一个受限只读事件订阅接口；
  - 因为 `contextBridge` 暴露的值不可原地变更且 `CustomEvent.detail` 不跨世界可读，preload 通过极简只读 main-world 胶水维护可实时读取的 `window.__codexhostWindowHidden` 布尔属性并在 main world 派发 4 个 `CustomEvent`（`codexhost:window-hidden-change`、`codexhost:menu-command`、`codexhost:sidebar-browser-state`、`codexhost://notification-click`），同步写入 `data-codexhost-shell`/`data-windows-titlebar`/`data-platform="darwin"` 属性、Windows 自定义标题栏 Shadow DOM、Zoom Toast 与 ServiceWorker 注销，且绝不向主世界泄漏 `ipcRenderer` 或 Node API。
- **三层源主进程强校验**：所有 `ipcMain.handle` 均校验 `event.senderFrame.url` 归属（`Embedded` / `ActiveWeb` / `HomeWeb`），严格复用现有权限矩阵，切至远端 Peer 源或第三方页时主进程直接拒绝本机特权调用。
- **关键原生能力选型**：
  - **文件/文件夹拖放**：`preload` 使用 `webUtils.getPathForFile(file)` 支撑 `window.__DSH_HOST_PATHS__.folderPath(file)`（仅 `HomeWeb` 生效），替代 999 行三端原生拖放钩子；
  - **工作区流式下载**：主进程使用 Node `http.request` + `.part` 原子落盘 + `session.on('will-download')` 兜底 + `shell.showItemInFolder`，替代 2,067 行手写下载器；
  - **侧栏内置浏览器**：主窗 `contentView.addChildView(new WebContentsView({ webPreferences: { partition: 'persist:sidebar-browser', nodeIntegration: false, contextIsolation: true, sandbox: true } }))`，严禁非 `http:`/`https:` 与自身 origin，沿用 `apps/web-ui` 既有浮层遮挡隐藏机制；
  - **多会话窗 & 预览窗 & 红绿灯**：最多 12 个独立 `BrowserWindow` 会话窗、只读图片预览窗（`javascript: false, sandbox: true`）；macOS 直接使用 Electron 原生 `titleBarStyle: 'hidden'` + `trafficLightPosition: { x: 16, y: 18 }`（淘汰 `macos_traffic_lights.m`）；
  - **Windows 任务栏角标与托盘角标**：纯 JS 32×32 RGBA 绘制 + `BrowserWindow.setOverlayIcon(nativeImage, label)` + `Tray.setImage` / `setToolTip`；
  - **3 项 Electron 无内置 API 的原生能力 100% 保留**：
    1. **精确进程启动时间 (`started_at_micros`)**：由 `crates/launcher` 提供 `codexhost internal process-identity --pid <pid>`（输出 JSON `{ pid, parentPid, startedAtMicros, executable }`，复用 `crates/platform`）；
    2. **系统字体枚举**：将 `system_fonts.rs` 迁入 `crates/platform`，由 `crates/launcher` 提供 `codexhost internal list-fonts`（输出 JSON 字符串数组），全平台零额外原生插件；
    3. **macOS 通知真实权限 (`UNUserNotificationCenter`) 与窗口完全遮挡 (`NSWindowDidChangeOcclusionState`)**：复用现有 `macos_notifications.m` 与 `macos_occlusion.m`，外包 ~100 行纯 C **N-API v8**（`napi_threadsafe_function` 安全桥接后台 GCD Block 回调到 V8 主线程；`win.getNativeWindowHandle()` 返回 `NSView*`，通过 `[nsView window]` 取 `NSWindow*`），用系统 `clang` 编译为 ~40 KB ABI 稳定 `codexhost_macos_bridge.node` 并随预签 `CodexHost.app` 分发（零 `node-gyp`、零 `koffi` 跨线程风险、Windows/Linux 零原生编译）；Windows 侧调用 `app.setAppUserModelId('com.codexhost.shell')` + Electron `Notification`。
  - **单实例、休眠与崩溃恢复**：启动首行 `app.setPath('userData', path.join(canonicalDataDir, 'desktop-shell-electron'))` 后调用 Chromium 原生 `app.requestSingleInstanceLock()`，主实例立即绑定 `127.0.0.1:0` nonce TCP 控制服务写入 `desktop-shell-instance.json`（兼容既有协议并支持扩展浮窗指令）；次实例优先直连 `desktop-shell-instance.json` 毫秒级转发并辅以 `second-instance` 事件兜底；保留 5 分钟隐藏休眠销毁主窗（macOS 通过 `app.setActivationPolicy('accessory' | 'regular')` 切换 Dock 图标）与 `render-process-gone` 60 秒 3 次熔断。

### 5. 扩展独立浮窗单主进程托管协议
- **决策**：改造 `packages/extension-backend/src/windows.ts`，不再 `spawn(shell, ["--extension-window"])`：
  - **`createExtensionWindows` 必须保持 100% 单函数自包含**（因 `packages/extension-backend/src/index.ts:510` 经 `createExtensionWindows.toString()` 序列化注入子进程，函数内仅使用 `process.getBuiltinModule("node:...")`，不引用模块级 helper 或外部 import）；
  - `open()` / `close()` / `showHost()` 通过 `<hostDataDir>/desktop-shell-instance.json` 本地回环 nonce TCP 通道向主壳发送 JSON 指令；若 `desktop-shell-instance.json` 不存在或进程已退，先经由 `CODEXHOST_LAUNCHER_EXECUTABLE`（或兜底直接启动壳）以 `--tray` 后台拉起并等待实例就绪；
  - 主壳内创建无边框置顶透明 `BrowserWindow`，受限 `extension-window-preload.cjs` 暴露既有 `window.codexhostWindow.{ clickThroughSupported, startDragging(), setHitRegions(regions) }`：
    - macOS/Windows 使用 `win.setIgnoreMouseEvents(true, { forward: true })` + 渲染层命中热区动态切换穿透；Linux X11 使用 `screen.getCursorScreenPoint()` 40ms 轻量检测；Linux Wayland 维持 `clickThroughSupported: false`；
    - `startDragging()` 由浮窗主/渲染协作实现窗口拖动（记录起始指针与窗口坐标并平滑 `setPosition`，结束时持久化 `positionPath`）；
  - 保留严格校验（仅允许 `http://127.0.0.1:<port>`、无凭据、宽高 `96..640`、位置在可见屏幕内）。

### 6. macOS 深度签名/公证、Windows 进程树清理与外围工具链更新
- **macOS**：
  - `scripts/release/prepare-payload.mjs` 仅在 `libexec/CodexHost.app/**` 范围内放行指向 bundle 内部合法目标的相对符号链接（禁止绝对路径与越界逃逸）；
  - 新增 `scripts/release/macos/entitlements-electron.plist`（`allow-jit`, `allow-unsigned-executable-memory`, `disable-library-validation`, `device.audio-input`）与 `entitlements-electron-helper.plist`（不含 audio-input）；
  - `scripts/release/macos/package.sh` 与 `macos-shell-bundle.mjs` 改用 `ditto` 保留框架符号链接，执行自底向上深度签名：`.dylib`/`.so`/`.node` → 嵌套 `.framework` → `CodexHost Helper*.app` → `CodexHost.app` → 外层 `codexhost.app`，通过 `codesign --verify --deep --strict` 与 Notary 公证。
- **Windows & Launcher/Updater**：
  - `crates/launcher/src/installation_layout.rs` 与 `crates/updater/src/restart.rs` 增加 `libexec/codexhost-shell/codexhost-shell.exe`（及 Linux `libexec/codexhost-shell/codexhost-shell`）与源码开发态 Electron 探测；
  - `crates/launcher/src/desktop_shell.rs` 启动前显式 `env_remove("ELECTRON_RUN_AS_NODE")`；`stop()` 改为终止桌面壳主进程及其全部子进程树；
  - `crates/updater/src/prepare_install.rs` 扩展为同时枚举并停止 `<install_root>/libexec/codexhost-shell/` 下所有 `.exe` 进程。
- **仓库工具链同步**：
  - 图标源迁至 `apps/desktop-shell/icons/` 并同步 `scripts/release/generate-brand-icons.mjs`；
  - 更新 `scripts/release/prepare-version.mjs`（改为同步 `apps/desktop-shell/package.json`，移除旧 Tauri 3 文件耦合）、`tools/check-file-size.mjs`（`SCAN_ROOTS` 改为 `apps/desktop-shell/src` 并清理 `tools/file-size-baseline.json`）、`package.json`（`build:shell`）、`tests/vitest.config.js`、`.github/workflows/ci.yml` 及 3 个直读 `init_script.js` 的单测文件。

### 7. 跨轨冻结契约（Frozen Cross-Track Contracts）

所有并行子会话必须严格遵守以下接口与格式（TypeScript 类型单一事实源见 `apps/desktop-shell/src/shared/contracts.ts`）：

1. **`app/desktop-shell-runtime.json`**（npm 平台包内运行时清单）：
   ```json
   {
     "schemaVersion": 1,
     "runtimeVersion": "45.8.2-1",
     "electronVersion": "45.8.2",
     "target": "darwin-arm64",
     "assetName": "codexhost-electron-runtime-45.8.2-1-darwin-arm64.tar.gz",
     "archiveFormat": "tar.gz",
     "executableRelativePath": "CodexHost.app/Contents/MacOS/CodexHost",
     "size": 98765432,
     "sha256": "<64-hex>",
     "mirrors": {
       "cnb": "https://...",
       "r2": "https://...",
       "github": "https://..."
     }
   }
   ```
2. **共享缓存就绪标记 `~/.codexhost/runtime/electron-<runtimeVersion>-<target>/.runtime-ready.json`**：
   ```json
   {
     "schemaVersion": 1,
     "runtimeVersion": "45.8.2-1",
     "electronVersion": "45.8.2",
     "target": "darwin-arm64",
     "sha256": "<64-hex>",
     "executableRelativePath": "CodexHost.app/Contents/MacOS/CodexHost",
     "installedAt": "2026-12-23T16:00:00Z"
   }
   ```
3. **`desktop-shell-ready.json`**（mode `0o600`，保持与 `crates/launcher` 字节级兼容）：
   `{ "pid": number, "started_at_micros": number, "executable": string, "version": string }`
4. **`desktop-shell-instance.json`**（mode `0o600`）与本地回环 TCP 换行 JSON 协议：
   - 记录：`{ "pid": number, "started_at_micros": number, "port": number, "nonce": "<64-hex>" }`
   - 请求行：`{ "nonce": "<64-hex>", "action": <Action> }\n`，响应行：`"ok\n"` / `"denied\n"` / `{"ok":true,...}\n`（兼容既有 `"ok\n"` 文本响应：传统激活指令返回 `"ok\n"` / `"denied\n"`，扩展浮窗指令同样支持 `"ok\n"` 或 JSON `{"ok":true}\n` / `{"ok":false,"error":"..."}\n`）：
     - 既有动作（完全兼容）：`"onboarding"` | `"show"` | `"tray"` | `{ "route": "/?..." }`
     - 新增扩展浮窗动作：
       - `{ "extensionWindowOpen": { "windowId": string, "url": string, "width": number, "height": number, "positionPath": string } }`
       - `{ "extensionWindowClose": { "windowId": string } }`
5. **Launcher 内部只读子命令（Rust `crates/launcher`）**：
   - `codexhost internal process-identity [--pid <u32>]` → stdout JSON：`{ "pid": number, "parentPid": number, "startedAtMicros": number, "executable": string }`
   - `codexhost internal list-fonts` → stdout JSON：`string[]`
   - `codexhost app --install-runtime [--force]` → 强制/按需预装当前 npm 包声明的桌面运行时骨架
6. **环境变量契约**：
   - `CODEXHOST_SHELL_APP_DIR`：npm 模式由 Launcher 传入，指向 `<npm_pkg>/app/desktop-shell`（含 `main.cjs`），供预签骨架 `bootstrap.cjs` 校验后加载；
   - `CODEXHOST_RUNTIME_CACHE_DIR`：测试/高级用户覆写共享运行时缓存根目录（默认 `<dataDir>/runtime` 或 `~/.codexhost/runtime`）；
   - `CODEXHOST_DESKTOP_SHELL_PATH`、`CODEXHOST_DATA_DIR`、`CODEXHOST_LAUNCHER_EXECUTABLE`：沿用既有语义；启动 Electron 前 Rust 侧必清 `ELECTRON_RUN_AS_NODE`。
7. **波次与低冲突目录划分**：
   - Wave 1（4 路并行）：轨 A `apps/desktop-shell/src/{shared,main/core,preload}` + `test/core`；轨 B `apps/desktop-shell/{native,src/main/native,test/native}`；轨 C `crates/{launcher,platform,updater}` + `apps/desktop-shell/runtime-installer.mjs`；轨 D `packages/extension-backend/**` + `apps/desktop-shell/src/{main,preload}/extension-window*`。
   - Wave 2（2 路并行）：轨 E `scripts/release/**` + `.github/workflows/**` + `tools/**` + `tests/release/**` + 根 `package.json`/`tests/vitest.config.js`；轨 F `apps/web-ui/**` + `tests/integration/desktop-shell-startup.test.ts`。

## Risks / Trade-offs

- **[macOS 嵌套 Electron `.framework` 符号链接与公证失败]** → `prepare-payload.mjs` 仅定向放行 `CodexHost.app` 内部相对符号链接、`package.sh` 使用 `ditto` 与自底向上深度签名、独立提供 Electron Hardened Runtime entitlements，并在 CI 真实跑通 `codesign --verify --deep --strict` 与 Notary 验证。
- **[Windows 覆盖安装/更新时被 Chromium 辅助子进程锁文件]** → 将 Windows 壳隔离至 `libexec/codexhost-shell/` 子目录，改造 `prepare_install.rs` 与 `desktop_shell::stop` 按目录与进程树清理全部子进程后再做文件替换。
- **[npm 首次自动拉取遇代理/断网或并发争用]** → Rust 持 `fs2` 文件锁、Node `runtime-installer.mjs` 继承 `--use-system-ca` 与系统代理并发探测 CNB/R2/GitHub + SHA-256 校验 + 原子目录替换；失败清理临时文件并平滑回落浏览器 Web。
- **[常规发版滚动清理误删 Electron 骨架包]** → 骨架包使用独立目录前缀/标签（`electron-runtime-*`），并在 `sync-r2.mjs` / `sync-cnb.mjs` 单测中锁死豁免规则。
- **[`WebContentsView` 原生层级压过主页面弹窗]** → 复用 `apps/web-ui` 既有浮层触发隐藏机制，打开弹窗/菜单时隐藏侧栏视图，关闭后恢复。
- **[常驻 `--tray` 后台基线内存高于纯 Rust 托盘（约 +80–150 MB）]** → 保留 5 分钟隐藏销毁主窗口释放渲染与 GPU 进程的能力，换取重度使用时的 Chrome 级流畅度与稳定内存曲线。

## Migration

1. **阶段 1（契约冻结与核心联调）**：Wave 0 冻结契约 → Wave 1 四路并行实现 Electron 核心、原生桥接、Rust 底座与扩展浮窗 → 主会话审查合入并在隔离数据目录跑通首版 Electron 窗口。
2. **阶段 2（骨架构建、发布打包与前端校准）**：Wave 2 两路并行完成骨架制作/打包签名/CI/工具链与前端微调/旧单测切换。
3. **阶段 3（隔离全量真机验收与退场）**：Wave 3 完成 macOS 亮暗主题、缩放、红绿灯、侧栏遮挡、拖拽、下载、通知角标、扩展浮窗、双开官方 Codex Desktop 与流畅度实测截图验收，移除 `apps/desktop-shell/src-tauri/`，更新文档与发布指南。
4. **回滚路径**：最终合入 `main` 前所有改动隔离在独立分支与独立 worktree；若发布后发现阻断性回归，可通过既有 Release 回退链路回滚至上一 Tauri 版本，用户数据目录（`~/.codexhost`）完全兼容不受破坏。
