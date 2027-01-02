# 站内登录与账号槽位切换

本文档描述 `codexhost` 统一的免终端站内登录与非反代账号切换架构、安全约束，覆盖 23 个外部 Harness 以及本机文件型官方 Codex（`harnessId: "codex"`）。

## 架构概览

`codexhost` 通过单一公共 JSON-RPC 接口 `codexhost/harness/auth` 将本机官方 Codex 与外部 Harness 的登录与账号管理接入 Codex Desktop、Standalone Web 与 macOS Aqua Broker，所有流量保持直连官方 Provider，不引入反代服务器或第三方凭据代理。

- **共享契约（`packages/shared-contracts/src/harness-auth.ts`）**：定义 `HARNESS_AUTH_METHOD`、7 个动作（`status` / `loginStart` / `loginStatus` / `loginSubmit` / `loginCancel` / `switchAccount` / `logout`）、5 种交互原语、3 种账号模式及脱敏后的 `HarnessAuthAccount` / `HarnessAuthStatus` schema，绝不传输明文凭据。`harnessIdSchema` 允许 `"codex"`，而 `harnessPluginIdSchema` 严格限定为外部插件。
- **Adapter 能力与槽位存储（`packages/harness-adapter/src/auth.ts`）**：定义 `HarnessAuthCapability` 接口与通用 `AuthSlotStore`（位于 `<dataDir>/auth-slots/<harnessId>/`，权限 `0o700`/`0o600`，`open("wx")` + `fsync` + `rename` 原子落盘，按 `harnessId` 串行加锁），同时提供 `saveBeforeSwitch`、`validateLoopbackCallbackUrl` 与 `readValidatedQrPngDataUrl` 公共工具。
- **Host 路由与缓存失效（`packages/host-runtime`）**：
  - 外部 Harness 分发到对应 `adapter.auth.handle()`；写操作完成后触发 `HarnessAvailabilityCache.invalidate(harnessId)`、`HarnessAccountInspectionCache.invalidate(harnessId)`、`AppServerHost.notifyHarnessAuthChanged()`，并自动调用 `recycleSessions({ harnessId, refreshAccount: true })` 回收该 Harness 的未认领预热与空闲外部 Session、强制刷新账号/额度缓存并向 Desktop 账号页与 Web 额度悬浮球广播 `codexhost/harness/accounts/changed`，同时对抛出的异常消息统一脱敏。
  - 官方 Codex（`harnessId === "codex"`）走独立的 `CodexAuthController`（`packages/host-runtime/src/account/codex-auth.ts`），不注册进 `externalAdapters`。仅在本地 Host 且 `$CODEX_HOME/config.toml` 为 `cli_auth_credentials_store = "file"` 时支持写操作（SSH 远端返回 `-32078`）；切号/登出/覆盖登录后由 `AppServerHost` 刷新官方账号与额度缓存并广播 `account/updated`、`account/rateLimits/updated` 与 `codexhost/account/changed`。
- **Broker 透传（`packages/harness-broker`）**：`adapter.auth.handle` 独立于会话串行队列执行，不阻塞流式 Turn；`activeAuthLogins` 纳入 Broker `busy()` 判定；客户端断开或 Broker 关闭时自动取消未完成登录并调用 `auth.dispose()`。
- **共享设置 UI（`packages/renderer-extension/src/settings/`）**：在「Agent 与引擎」Inspector（`authenticationRequired`、`configurationRequired`、`credentialAccessRequired` 与 `ready` 状态）及「账号与额度」设置页统一挂载，自动响应 `hideEmails` 隐私脱敏开关，并以 `Document` 级缓存保留跨页签切换时的进行中 `loginId`。Codex 在「+ 添加账号」弹窗中排在外部 Harness 之前；活跃 Codex 登录态真正变化时，Standalone Web 与控制台自动无重载更新，Codex Desktop 通过宿主回调触发窗口重载（休眠槽增删与外部 Harness 变更不触发重载）。

## 登录失败诊断

Adapter 和 Broker 在生成错误提示前，通过 `@codexhost/harness-adapter` 展开并脱敏异常链。Pi 和 OpenCode 在 OAuth 登录期间用已提交的表单值和验证码脱敏异步错误，登录结束、取消或销毁后清除这些值。连接、代理和 TLS 等网络故障会附带[网络代理](../product/network-proxy.md)排查提示。修改代理设置后，等本地任务完成再重启 Host。

Host 在收到异常或失败状态时将 `Harness auth failed` 写入 `logs/host-runtime-<pid>.log`。同一登录的失败终态只记录一次。轮询时，同一 Harness 连续返回相同的状态错误也只记录一次，包括等待登录期间。错误消失或登录会话变化后重新计数。日志包含 Harness、操作、可用的登录方式和目标、脱敏错误链及当前生效的代理来源和地址。诊断链最多保留 16 个节点，独立于显示文本的长度限制，Host 在回复客户端前移除诊断字段。不得记录原始异常对象、请求头、URL 用户信息、查询参数或提交的凭据。

## 交互原语与账号模式

### 5 种交互原语

| 原语 | 适用场景 | 远程 Web 兼容方式 |
| --- | --- | --- |
| `device-code` | 设备码登录（Kimi、Grok、Copilot、Kiro、Hermes 等） | 展示等宽短码、一键复制验证码与验证链接（链接可复制到其他浏览器），1.5s 轮询 `loginStatus` |
| `browser-oauth` | 浏览器 OAuth 登录（Codex、Claude Code、Antigravity、OpenCode、Cursor 等） | 展示授权链接（可复制到其他浏览器），并提供可折叠的回调链接 / 授权码提交框 |
| `qr-image` | 二维码扫码登录（Doubao） | 内存读取经路径与魔数校验的 PNG，居中白底静区展示并轮询状态 |
| `secret-form` | API Key / PAT / 网关 Token 录入 | 表单提交瞬间同步清空 DOM 与内存草稿，密钥仅走环境变量 / stdin / `0o600` 文件 |
| `external-app-handoff` | 强绑定官方桌面端加密态（WorkBuddy、ZCode） | 本机拉起官方应用并在完成后重新检测，不绕过原生加密 |

### 3 种账号模式

- **`coexistence`（多账号并存）**：`opencode`、`hermes`、`pi`、`omp`。原生支持多 Provider / 多凭据共存，界面提供添加与移除，不强加全局切号。
- **`single-slot`（单活槽位）**：其余 CLI Harness。按当前原生凭据与 Host 本地槽位索引展示账号列表，支持登录、添加新槽位（`addAsNewSlot: true`）、切槽与退出；切槽采用非破坏式 `saveBeforeSwitch`，先回存当前实时凭据（保留已刷新的 Refresh Token）再切换目标槽，且绝不干扰用户的 MCP、Skills 或会话历史。
- **`external-app`（外部应用托管）**：`workbuddy`、`workbuddy-cn`、`zcode`。只读检测桌面端登录态并引导至官方应用。

## 安全与并发约束

1. **零明文暴露**：API Key、PAT、OAuth Token 严禁通过 CLI `argv` 传递（避免暴露于进程列表），严禁返回到 `HarnessAuthStatus`、错误信息或前端跨页签缓存；`secret` 表单字段不写入内存草稿表，提交时同步清空 DOM `input.value`。
2. **SSRF 防护**：`validateLoopbackCallbackUrl` 严格校验 `http:` 协议、`127.0.0.1` / `localhost`、精确端口、精确路径、无内嵌凭据、无 `..` 路径穿越，并强制重写请求主机为 `127.0.0.1` 配合 `redirect: "manual"` 与超时中断。
3. **二维码路径防护**：`readValidatedQrPngDataUrl` 先经 `lstat` 拒绝符号链接与非普通文件，再校验 `realpath` 严格位于白名单目录内、以 `O_NOFOLLOW` 打开、校验 PNG 魔数与 512 KiB 上限。
4. **macOS Keychain 与本地数据库安全**：
   - `claude-code`：NFC 规范化 `CLAUDE_CONFIG_DIR` 派生 Keychain service；仅 `exitCode === 44` 回退 `.credentials.json`，非 44 错误立即中止；通过 `security -i` stdin `-X <hex>` `-U` 写入单行 JSON；按固定顺序获取并逆序释放三级 `mkdir` 锁；保留 `mcpOAuth` 键；切槽绝不调用 `claude auth logout`。
   - `antigravity`：macOS Keychain 的 `gemini` 服务采用 `go-keyring-base64:` 编解码。切换到统一登录账号时，先写入 `antigravity-unified`，再创建 `~/.gemini/antigravity-unified-session` 空文件；切回旧版登录账号时，先写入 `antigravity`，再移除标记。原生 CLI 根据标记选择凭据，标记同步后才清理旧项。切槽前检测环境变量覆盖、拒绝活跃 Turn 与 60 秒内非空 `*.db-wal` 外部写入、关闭空闲 ACP 会话，并在写入后回读校验 `email` 与 `refresh_token`。写入、标记同步或回读校验失败时尝试恢复原账号和对应标记。`agy acp` 只在启动时读取一次 Keyring，因此每个 Session 记录启动时的 Keyring 账号；在 CodexHost 之外（如终端 `agy` 重新登录）切换账号后，下一个 Turn 开始前若 Session 空闲且账号已变化，会重启 `agy acp` 并恢复同一原生会话。
   - `kiro-cli`：切槽前同样检查活跃 Turn、关闭空闲会话并拒绝 60 秒内非空 `-wal`；严格校验 `startUrl`（仅允许无凭据的公网 `https:`）与 `region` 格式。
5. **外部应用安全启动**：Windows 平台直接 `spawn(executable, [])` 启动目标可执行文件，不经过 `cmd.exe /c start`。
6. **官方 Codex 文件型槽位与隔离登录约束**：
   - 仅在 `$CODEX_HOME/config.toml` 的 `cli_auth_credentials_store` 为 `"file"`（缺省值）且无 `OPENAI_API_KEY` / `CODEX_API_KEY` / `CODEX_AUTH_TOKEN` / `CODEX_ACCESS_TOKEN` 覆盖时允许修改活跃凭据；绝不读写系统 Keychain，也不读取或迁移历史 `.codexhost-native-accounts`。
   - 槽位原样保存 `$CODEX_HOME/auth.json` 原始字节，不修改 `state_5.sqlite`、`config.toml`、MCP 或 Skills；按 ChatGPT `(issuer, sub, accountId)` 或 API Key SHA-256 派生稳定 `slotId`，元数据仅保留脱敏展示字段。
   - 隔离新增登录默认首选 `chatgpt-browser`（`browser-oauth`，`remoteSupported: true`，支持本机自动回环回调与远程 Web 经 `validateLoopbackCallbackUrl` 校验后手动提交回调 URL），同时保留 `chatgpt-device-code`（`device-code`）与 `api-key`（`secret-form`）；ChatGPT 登录在临时隔离 `CODEX_HOME` 下启动短命 `codex app-server`，`addAsNewSlot: true` 且已有活跃号时落槽即销毁临时目录，不中断当前账号。
   - 切号先检测外部冲突（`-32089`，支持 `force: true`；不对自身托管的 `codex app-server` 误报），再中断活跃原生 Turn（宽限 1.5s 并上报 `interruptedTurnCount`）、保存旧槽缓存额度快照（`cachedCredits` / `cachedQuotaUpdatedAt`）与停机后最新 `auth.json`、原子写入目标槽并重启校验身份，任一步失败即停机回滚。
   - 休眠 Codex 槽位不发起后台 OAuth 刷新或实时额度探测，仅展示上次切出时的缓存额度快照。

## 23 个外部 Harness 覆盖矩阵

| Harness | 账号模式 | 支持原语与方式 | 关键边界与缓存清理 |
| --- | --- | --- | --- |
| `claude-code` | `single-slot` | `browser-oauth`（隔离临时 `CLAUDE_CONFIG_DIR` + `BROWSER` 钩子）、`secret-form`（API Key / 网关 Token / OAuth Token） | macOS Keychain 槽位 + Broker `auth: true`；清空检查与额度缓存 |
| `antigravity` | `single-slot` | `browser-oauth`（`agy login --no-browser`；旧版 CLI 回退到 `agy acp --login` + `SSH_CLIENT=1`） | Keyring 6 步回读校验切槽 + Broker `auth: true`；清空 `#cache` 与 `#quota` |
| `kimi-code` | `single-slot` | `device-code`（支持 `mainland-cn`/`global`）、`secret-form` | 多文件槽位 + `config.toml` 段级合并 + ACP `logout`；清空检查与命令缓存 |
| `grok` | `single-slot` | `device-code`、`secret-form`（`XAI_API_KEY`） | OAuth 与 `XAI_API_KEY` 严格互斥；切号/登出同步清空 `#credits` |
| `doubao` | `single-slot` | `qr-image`（`doubao login --qr=png`） | 换号前先 `doubao logout`；清空 `#inspections` 全部键 |
| `command-code` | `single-slot` | `secret-form`（`COMMAND_CODE_API_KEY` 槽位） | 原生 `~/.commandcode/auth.json` 只读展示；密钥仅走环境变量，不拼入 CLI `argv`；清空可用性缓存 |
| `opencode` | `coexistence` | v2 SDK `browser-oauth` / `device-code` / `secret-form` | OAuth 期间保活单一 `V2Connection` 并等待配置插件就绪 |
| `hermes` | `coexistence` | `browser-oauth`（含 Google AI Ultra）、`device-code`、`secret-form`（Python stdin） | 统一走 `HARNESS_AUTH_METHOD`；排空 `#gatewayPool` 与检查缓存 |
| `pi` | `coexistence` | 动态加载原生 `ModelRuntime.login`/`logout`（OAuth + API Key） | 委派 `codexhost-account-*` 移除给 `credentialImports`；清空 `#inspectionInFlight` |
| `omp` | `coexistence` | `secret-form`（经 `omp auth import -` stdin） | 绝不直写加密 `agent.db`；只读解析 `omp auth export` 非密元数据 |
| `qwen-code` | `single-slot` | `secret-form`（5 档百炼 / DashScope / OpenAI 兼容预设） | 冲突环境变量显式设空串避免 `@qwen-code/sdk` 从宿主环境复活旧 Key |
| `qoder` / `qoder-cn` | `single-slot` | `secret-form`（PAT 槽位）、`browser-oauth`（`NO_BROWSER=1`） | 国际版与国内版独立隔离 |
| `minimax-code` | `single-slot` | `secret-form`（CN / Global env 注入）、`browser-oauth` | 密钥仅走环境变量，不拼入 CLI `argv` |
| `codebuddy` | `single-slot` | `secret-form`（`CODEBUDDY_API_KEY` + 可选 Base URL） | 仅挂 `codebuddy` profile，不污染 `WorkBuddyAdapter`；Broker `auth: true` |
| `devin` | `single-slot` | `secret-form`（`DEVIN_API_KEY` 槽位） | 兼容 Windows `%APPDATA%\devin\credentials.toml`；无 key 时不触发 `devin-browser` |
| `deepseek-harness` | `single-slot` | `secret-form`（`DEEPSEEK_API_KEY` 槽位） | 切换 API Key 时在锁内原子更新 `$DSH_HOME/.credentials.yaml`，保留其他 `refs.*` 和 `records`，并清除余额缓存。没有活动槽位或 API Key 时，只读识别 DSH 保存在 `records["deepseek-account-platform/default"]` 的官方账号登录凭据，并按 DSH `account/getBalance` 协议向 `platform.deepseek.com` 只读查询钱包余额（不将其作为 API Key 使用，不启动 `dsh` 进程，也不改写凭据文件）。 |
| `copilot` | `single-slot` | `device-code`（含 `gh auth switch`）、`secret-form`（Fine-grained PAT） | 拒绝 classic `ghp_`；清空账号与额度缓存 |
| `cursor-cli` | `single-slot` | `browser-oauth`（`NO_OPEN_BROWSER=1`）、`secret-form`（`CURSOR_API_KEY`） | 槽位原子快照 `auth.json` 与 `CURSOR_API_KEY` 互斥 |
| `kiro-cli` | `single-slot` | `device-code`（Builder ID / Pro SSO）、`secret-form` | 活跃 Turn 与 WAL 保护下切槽；严格校验 `startUrl` 与 `region` |
| `workbuddy` / `workbuddy-cn` | `external-app` | `external-app-handoff` | 只读检测 + 拉起官方应用；绝不触发私有 owner runtime；Broker `auth: true` |
| `zcode` | `external-app` | `external-app-handoff` | 只读复用 `credentials.ts` 检测与 Keychain 授权复检 |
