# 环境变量参考

本文汇总 `codexhost` 面向终端用户与运维/自托管部署的 `CODEXHOST_*` 环境变量。内部进程间通信变量、测试/Gate 开关与按需调试日志钩子不在此列（会话列表性能日志见 [Host Runtime 日志](host-runtime-log.md)，匿名统计调试输出见 [匿名产品统计](../product/product-telemetry.md)）。

> 优先使用设置页、Console 界面或 CLI 持久化参数；下表标注“支持 UI 配置”的项建议直接在界面中修改。

## 日常配置与目录

| 变量名 | 用途 | 默认值 / 取值范围 | UI / 持久化替代 |
| --- | --- | --- | --- |
| `CODEXHOST_VOICE_LOCAL_IDLE_MS` | 本机离线语音转写（`local` 模式）空闲多久后自动停止推理子进程（毫秒）。 | `300000`（5 分钟，正整数） | 无 |
| `CODEXHOST_DATA_DIR` | 指定 `codexhost` 持久化数据目录（日志、设置、映射、缓存等）。 | `~/.codexhost`（绝对路径） | 仅环境变量或 CLI `--data` |
| `CODEXHOST_PLUGIN_DIRECTORY` | 覆盖用户侧 Harness 插件扫描目录（不影响发行包内置 `plugins/`）。 | `<数据目录>/plugins`（必须为绝对路径） | 无 |
| `CODEXHOST_WORKTREES_DIR` | 覆盖委派 `--worktree` 与群聊隔离工作区创建独立 Git worktree 的统一根目录（高于设置页自定义目录）。 | `${数据目录}-worktrees`（默认 `~/.codexhost-worktrees`，跨盘自动分流至 `<卷根>/.codexhost-worktrees`） | 支持 UI 配置（设置页「资源管理 → 存储与 Worktrees」/ `<数据目录>/worktree-storage-v1.json`） |
| `CODEXHOST_UI_LOCALE` | 覆盖启动器、控制台与 Web 配对提示的界面语言。 | 跟随系统 `LC_ALL` / `LANG`（如 `zh-CN`、`en-US`） | Web 界面语言可在 Web 设置页切换 |
| `CODEXHOST_TELEMETRY` | 控制匿名产品统计开关；设为禁用值立即停止全部出站上报。 | 默认开启；支持 `0` / `false` / `off` / `no` / `none` 关闭 | `<数据目录>/telemetry-v1.json`（`"enabled": false`） |
| `CODEXHOST_TELEMETRY_URL` | 覆盖匿名产品统计上报基址，或设为 `off` 关闭上报。 | 官方默认端点；支持 `http(s)://...` 或 `off` | `<数据目录>/telemetry-v1.json` |
| `CODEXHOST_CONSOLE` | 控制随启本地控制台是否启动、打开与输出地址。 | 默认开启；设为 `0` 关闭 | 无 |
| `CODEXHOST_CONSOLE_PORT` | 指定本地控制台监听端口（固定绑定 `127.0.0.1`）。 | `4399`（整数 `1024`–`65535`） | 无 |
| `CODEXHOST_THREAD_LIST_STATE_DB_FAST_PATH` | 控制官方 `thread/list` 自动启用 `useStateDbOnly` 快速路径（仅影响未显式指定 `useStateDbOnly` 的新建非归档降序无搜索查询，不覆盖显式请求或已有续页游标）。 | 默认开启；设为 `0` 关闭自动快速路径 | 无 |
| `CODEXHOST_DISABLE_DEFAULT_EXTENSIONS` | 关闭桌面端首次启动时的默认 UI 扩展自动种子安装。 | 未设置时开启；设为 `1` 关闭 | 扩展可在设置页卸载或禁用 |
| `CODEXHOST_NO_SHORTCUT_PROMPT` | 跳过 npm 安装后交互式询问是否创建桌面快捷方式。 | 未设置时按需提示；设为 `1` 跳过 | 可用 `codexhost shortcut` 手动管理 |
| `CODEXHOST_SHORTCUT_DIR` | 覆盖 macOS 下 `codexhost.app` 快捷方式的写入目录。 | macOS 默认应用快捷方式目录 | 可用 `codexhost shortcut` 管理 |
| `CODEXHOST_SHORTCUT_DESKTOP_DIR` | 覆盖 Windows 桌面快捷方式写入目录。 | 当前用户 Desktop 目录 | 可用 `codexhost shortcut` 管理 |
| `CODEXHOST_SHORTCUT_START_MENU_DIR` | 覆盖 Windows 开始菜单快捷方式写入目录。 | 当前用户 Start Menu 程序目录 | 可用 `codexhost shortcut` 管理 |

## 桌面端与平台兼容

| 变量名 | 用途 | 默认值 / 取值范围 | UI / 持久化替代 |
| --- | --- | --- | --- |
| `CODEXHOST_INSTALL_ROOT` | 指定便携版或绿色解压版 Codex Desktop 安装根目录（包含 `app/ChatGPT.exe` 或直接包含 `ChatGPT.exe`）。 | 自动探测系统已安装的 Codex Desktop | CLI `--custom-install` |
| `CODEXHOST_STOCK_CODEX_PATH` | 指定官方 `codex` CLI 可执行文件路径。 | 自动探测 Desktop 内置或本机 `codex` | CLI `--stock-codex` |
| `CODEXHOST_DESKTOP_SHELL_PATH` | 覆盖 CodexHost 独立 Electron 桌面壳可执行文件路径。 | 发行包内置或 npm 运行时缓存的 Electron 桌面壳 | 无 |
| `CODEXHOST_RUNTIME_CACHE_DIR` | 覆盖 npm 桌面壳 Electron 运行时共享缓存根目录。 | `<数据目录>/runtime`（仅接受绝对路径，相对路径会被忽略） | 无 |
| `CODEXHOST_DESKTOP_PROXY_SERVER` | 仅 Windows：为通过 CodexHost 启动的官方 Codex Desktop 单独配置 Chromium 代理服务器。 | 不设置（沿用系统代理）；`http://host[:port]` 或 `https://host[:port]` | 无 |
| `CODEXHOST_DESKTOP_PROXY_BYPASS_LIST` | 仅 Windows：配合 `CODEXHOST_DESKTOP_PROXY_SERVER` 设置分号分隔的 Chromium 代理绕过规则（不可包含 `<-loopback>`）。 | 空 | 无 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | 标准代理环境变量：桌面扩展下载（市场索引、发布元数据、图标、安装包）按其路由，优先级与 HTTPS 回退到 HTTP 代理的规则同 undici。回环地址与 `NO_PROXY` 命中始终直连；SOCKS 等不支持的代理值按直连处理。 | 未设置时直连；小写名优先于大写名，空白值视为未设置（启动器会把用户代理设置注入这些变量） | 设置 → 资源管理 → [网络代理](../product/network-proxy.md)（环境变量优先） |
| `CODEXHOST_DISABLE_WAYLAND` | 仅 Linux：禁用自动附加的 Wayland Ozone/IME 参数，回退到 XWayland/X11。 | Wayland 会话默认启用；设为 `1` 或 `true` 禁用 | 无 |
| `CODEXHOST_GH_COMMAND` | 覆盖更新检查调用 GitHub CLI（`gh`）的可执行文件路径。 | 自动在 `PATH` 及常见目录查找 `gh` | 无 |
| `CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_URL` | 覆盖扩展市场主索引地址（需为有效 `https://` URL）。 | 官方主索引地址 | 无 |
| `CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_MIRROR_URL` | 配合自定义主索引覆盖扩展市场镜像索引地址（需为有效 `https://` URL）。 | 官方镜像索引地址 | 无 |
| `CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL` | 覆盖扩展安装统计上报地址，或关闭上报。 | 官方统计地址（自定义主索引时默认关闭）；设为 `0` / `false` / `off` / `none` 关闭 | 无 |

## Web、远程访问与自建中转

后台 Web 服务（`codexhost web` / 随启 Web）运行时读取 `<web-data>/service.json` 中保存的配置，不读取 `CODEXHOST_WEB_*` 环境变量；以下 `CODEXHOST_WEB_*` 变量仅适用于直接前台启动 `web-server` 且未传入对应 CLI 参数的场景。

| 变量名 | 用途 | 默认值 / 取值范围 | UI / 持久化替代 |
| --- | --- | --- | --- |
| `CODEXHOST_WEB_SERVICE` | 控制随启后台 Web 服务是否启用。 | 默认开启；设为 `0` 关闭 | 支持 UI 配置（设置页「连接设备」/ Console） |
| `CODEXHOST_WEB_HOST` | 前台 `web-server` 默认监听地址。 | `127.0.0.1` | 支持 UI / 持久化（`service.json` / `codexhost web --host`） |
| `CODEXHOST_WEB_PORT` | 前台 `web-server` 默认监听端口。 | `4400` | 支持 UI / 持久化（`service.json` / `codexhost web --port`） |
| `CODEXHOST_WEB_DATA` | 指定 Web 网关自有数据目录。 | `<host-data>/web`（默认 `~/.codexhost/web`） | CLI `--data` |
| `CODEXHOST_WEB_TOKEN` | 前台 `web-server` 显式访问令牌。 | 自动生成并持久化 | CLI `--token` |
| `CODEXHOST_WEB_PUBLIC_URL` | 指定远程访问链接与二维码首选的公开 HTTP(S) 根地址（不含路径、查询串与用户信息）。 | 未设置 | 支持持久化（`service.json` / `codexhost web --public-url`） |
| `CODEXHOST_WEB_TRUSTED_PROXIES` | 逗号分隔的可信反向代理 IP 列表，仅匹配来源才采信 `x-forwarded-*` 请求头。 | 未设置（忽略转发头） | 支持持久化（`service.json` / `codexhost web --trusted-proxy`） |
| `CODEXHOST_WEB_STUN_URLS` | 覆盖侧栏浏览器 WebRTC 直连使用的逗号分隔 `stun:` 服务器列表；设为空字符串禁用 STUN。 | 内置默认 STUN 列表 | 无 |
| `CODEXHOST_ARTIFACTS_SHARE_API_URL` | 覆盖 Artifacts 官方公网在线分享 API 端点（面向自托管或测试环境）。 | `https://share-api.chost.dev` | 无 |
| `CODEXHOST_DEFAULT_WORKSPACE` | 前台 `web-server` 默认工作区根目录。 | `~/codexhost-workspace` | CLI `--workspace` |
| `CODEXHOST_HARNESSES` | 逗号分隔的前台 Web 启用 Harness 列表（`all` 表示全部）。 | 启用全部已打包会话 Harness | CLI `--harness` |
| `CODEXHOST_IMPORT_RECENT` | 启动前台 `web-server` 时自动导入最近原生会话的条数上限。 | 未设置（不自动导入） | CLI `--import-recent` |
| `CODEXHOST_BROWSER_EXECUTABLE` | 指定 Web 侧栏内置浏览器启动的 Chrome/Edge/Chromium 可执行文件路径。 | 自动依次查找 Chrome、Edge、（Linux 上）系统 Chromium 与 Playwright Chromium | 无 |
| `CODEXHOST_EXTERNAL_CLIENT_PORT` | 指定本机外部客户端 / 委派 HTTP 监听端口（绑定 `127.0.0.1`）。 | `4398` | 无 |
| `CODEXHOST_CLIENT_TOKEN` | 外部 CLI / MCP 客户端连接本机 Host 监听端口时使用的 Bearer Token。 | 同用户本机 CLI 自动认证 | 优先使用 `CODEXHOST_CLIENT_TOKEN_FILE` |
| `CODEXHOST_CLIENT_TOKEN_FILE` | 包含外部客户端 Bearer Token 的本地文件路径。 | 未设置 | 同用户本机 CLI 自动认证 |
| `CODEXHOST_CLIENT_EVENT_RETENTION_DAYS` | 外部客户端订阅事件日志（按天分段 JSONL）的保留天数。 | `7` | 无 |
| `CODEXHOST_SHARED_DATA_DIR` | SSH 受管远端 Host 指定所连接的共享 Host 数据目录。 | 默认数据目录 | `codexhost remote install --shared-data` |
| `CODEXHOST_ALLOW_LOOPBACK_PEERS` | 允许 Peer Hub 连接回环地址的远端 `codexhost web`（默认因 SSRF 防护拒绝）。 | 默认拒绝；设为 `1` 允许 | 常规远端主机直接在 Web 设置页添加 |
| `CODEXHOST_DISABLE_PEER_PAIRING` | 禁用 `/api/peer/v1/peers` 与 SSH 互配引入端点。 | 默认开启；设为 `1` 禁用 | 无 |
| `CODEXHOST_DISABLE_PEER_DELEGATION` | 禁用 `/api/peer/v1/delegation` 跨机委派端点。 | 默认开启；设为 `1` 禁用 | 无 |
| `CODEXHOST_DISABLE_PEER_TERMINALS` | 禁用 `/api/peer/v1/terminals/*` 远端侧栏终端端点及相关能力声明。 | 默认开启；设为 `1` 禁用 | 无 |
| `CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER` | 禁用 `/api/peer/v1/sidebar-browser` 远端侧栏浏览器串流端点及相关能力声明。 | 默认开启；设为 `1` 禁用 | 无 |
| `CODEXHOST_RELAY_DATA_DIR` | 自建 `remote-relay` 服务端保存证书与注册名称的数据目录。 | `./data`（Docker 镜像默认 `/data`） | CLI `--data-dir` |
| `CODEXHOST_RELAY_ACME_DIRECTORY` | 覆盖 `remote-relay` 与 Web 端自动申请证书使用的 ACME 目录 URL（如 Let's Encrypt staging 或自建 CA）。 | 默认生产 ACME 目录 | 无 |
| `CODEXHOST_SSH_ASKPASS_TIMEOUT_MS` | 覆盖内置跨平台 OpenSSH `SSH_ASKPASS` 交互回调超时时间（毫秒）。 | `120000`（正整数） | 无 |

## Harness 命令与路径覆写

以下变量用于覆写对应外部 Harness 的 CLI、可执行文件或接入参数，未设置时由 `@codexhost/harness-discovery` 自动发现。

标注“支持 UI 配置”的 6 个插件已在桌面设置页与 Console「连接」页提供路径配置项（持久化在 `<数据目录>/harness-launch-settings/<插件>.json`），**界面中保存的路径优先级高于环境变量**。

| 变量名 | 对应 Harness | 用途 | UI 配置支持 |
| --- | --- | --- | --- |
| `CODEXHOST_ANTIGRAVITY_COMMAND` | Antigravity | 覆写 `agy` 可执行文件路径 | 否 |
| `CODEXHOST_CLAUDE_COMMAND` | Claude Code | 覆写 `claude` 可执行文件路径 | 否 |
| `CODEXHOST_CLAUDE_CODE_ENTRYPOINT` | Claude Code | 设为 `cli` 时改用 `cli` 启动入口 | 否 |
| `CODEXHOST_CODEBUDDY_COMMAND` | CodeBuddy | 覆写 `codebuddy` 可执行文件路径 | 否 |
| `CODEXHOST_COMMAND_CODE_COMMAND` | Command Code | 覆写 `command-code` / `cmdc` CLI 路径或安装目录 | 支持 UI 配置（推荐） |
| `CODEXHOST_COPILOT_COMMAND` | GitHub Copilot | 覆写 `copilot` 可执行文件路径 | 否 |
| `CODEXHOST_CURSOR_COMMAND` | Cursor CLI | 覆写 `agent` / Cursor CLI 可执行文件路径 | 否 |
| `CODEXHOST_DEEPSEEK_HARNESS_COMMAND` | DeepSeek Harness | 覆写 `dsh` 可执行文件路径 | 支持 UI 配置（推荐） |
| `CODEXHOST_DEEPSEEK_HARNESS_ENDPOINT` | DeepSeek Harness | 覆写直连 DSH 服务端地址 | 否 |
| `CODEXHOST_DEVIN_COMMAND` | Devin | 覆写 `devin` 可执行文件路径 | 否 |
| `CODEXHOST_DEVIN_API_KEY` | Devin | 覆写 Devin API Key（优先于 `DEVIN_API_KEY` 与本地 `credentials.toml`） | 否 |
| `CODEXHOST_DOUBAO_COMMAND` | Doubao | 覆写 `doubao` 可执行文件路径 | 否 |
| `CODEXHOST_GROK_COMMAND` | Grok | 覆写 `grok` 可执行文件路径 | 否 |
| `CODEXHOST_HERMES_COMMAND` | Hermes | 覆写 `hermes` 可执行文件路径 | 否 |
| `CODEXHOST_HERMES_GATEWAY_PYTHON` | Hermes | 覆写 Hermes Gateway 启动使用的 Python 解释器路径 | 否 |
| `CODEXHOST_KIMI_COMMAND` | Kimi Code | 覆写 `kimi` 可执行文件路径 | 否 |
| `CODEXHOST_KIRO_COMMAND` | Kiro CLI | 覆写 `kiro-cli` 可执行文件路径 | 否 |
| `CODEXHOST_MINIMAX_CODE_COMMAND` | MiniMax Code | 覆写 MiniMax Code 可执行文件路径 | 支持 UI 配置（推荐） |
| `CODEXHOST_MUSE_COMMAND` | Muse Code | 覆写 `muse` 可执行文件路径 | 否 |
| `CODEXHOST_MUSE_PROVIDER` | Muse Code | 覆写 `muse serve --provider`（如 `meta` / `echo` / `local`） | 否 |
| `CODEXHOST_OMP_COMMAND` | OMP | 覆写 `omp` 可执行文件路径 | 否 |
| `CODEXHOST_OPENCODE_COMMAND` | OpenCode | 覆写 `opencode` 可执行文件路径 | 否 |
| `CODEXHOST_PI_COMMAND` | Pi | 覆写 `pi` 可执行文件路径 | 否 |
| `CODEXHOST_QODER_COMMAND` | Qoder（国际版） | 覆写 `qodercli` 可执行文件路径 | 否 |
| `CODEXHOST_QODERCN_COMMAND` | Qoder（国内版） | 覆写 `qodercn` / Qoder 国内版可执行文件路径 | 否 |
| `CODEXHOST_QWEN_COMMAND` | Qwen Code | 覆写 `qwen` 可执行文件路径 | 否 |
| `CODEXHOST_WORKBUDDY_COMMAND` | WorkBuddy（国际版） | 覆写 WorkBuddy 可执行文件路径 | 支持 UI 配置（推荐） |
| `CODEXHOST_WORKBUDDYCN_COMMAND` | WorkBuddy（国内版） | 覆写 WorkBuddy 国内版可执行文件路径 | 支持 UI 配置（推荐） |
| `CODEXHOST_ZCODE_APP` | ZCode | 覆写 ZCode Desktop 应用安装路径 | 支持 UI 配置（推荐） |
