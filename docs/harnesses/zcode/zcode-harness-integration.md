# ZCode Adapter

插件 ID 为 `zcode`，直接运行已安装 ZCode Desktop 自带的 Agent CLI 执行独立会话，复用同机登录的 Start Plan、个人 Coding Plan（Z.AI / BigModel）及个人自定义 Provider。团队 Coding Plan 尚未接入。不需要构建运行包，不修补 ZCode，不依赖 Desktop 窗口、官方远控 Relay 或配对链接；CLI 随 Desktop 自动更新。

Adapter 拥有每个 Session 的 CLI 进程、原 ZCode Services 在转发之外承担的少量职责（账号配置推送、请求期鉴权应答、反向请求应答、参数投影）以及 Host 事件投影。CLI 拥有 Provider 注册表、Agent 执行和会话持久化。Host 仍通过公共 Loader、Adapter/Session 契约、共享 Harness 路由及 Mapping Store 管理任务。

首版只创建和恢复 codexhost 自己的会话，不导入 Desktop 已有会话。

## 安装

安装 ZCode Desktop，并在其中登录 Start Plan、连接个人 Coding Plan，或配置个人自定义 Provider，然后在 codexhost 中重新检测。个人 Coding Plan 必须先在 Desktop 选择该连接并完成账号凭据初始化；codexhost 不代为登录、刷新 OAuth 或创建 Key。各平台默认安装位置如下：

- macOS (`darwin`): `/Applications/ZCode.app`
- Windows (`win32`): NSIS assisted installer 提供每用户安装路径 `%LOCALAPPDATA%\Programs\ZCode` 与每机器安装路径 `%ProgramFiles%\ZCode`，默认按此顺序检测
- Linux (`linux`): deb/rpm/pacman 默认安装于 `/opt/ZCode`

AppImage 格式因没有固定安装路径而不作自动检测；用户可自行解压 AppImage 并将解压目录保存在连接设置中作为应用路径使用。

可以在本地连接设置中保存应用位置（插件启动路径），或设置 `CODEXHOST_ZCODE_APP`，保存的路径优先。SSH 管理的 Host 不读取桌面连接页的启动路径；非默认安装位置应在远端 Host 的环境中设置 `CODEXHOST_ZCODE_APP`，再重启该 Host。Windows 和 Linux 遵循 ZCode 的打包结构（Packaging Layout）。

连接页不提供自动安装或更新：CLI 随 ZCode Desktop 发布，未安装时只给出下载链接和本机的应用路径输入框（保存后重启 codexhost 生效）；已安装时版本面板只显示 `app.asar` 中的 App 版本，最新版本为未知，更新由 ZCode Desktop 自己完成。插件因此只实现 `installation("check")`，不实现 `install`。

检测统一从 `<resources>/app.asar` 的 `package.json` 中读取 `productName` 和 `version`。缺少 `app.asar`、对应的 CLI 运行时可执行文件（macOS 为 `<app>/Contents/Frameworks/<productName> Helper.app/Contents/MacOS/<productName> Helper`，Windows 为 `<dir>\<productName>.exe`，Linux 为小写连字符命名的 `<dir>/<linuxExecutableName>`，如 `zcode` 或 `zcode-preview`）、`<resources>/glm/zcode.cjs` 或内置 Provider 配置时，检测结果为未安装。对 Host 的 Node 版本没有额外要求。

检测会建立一个 deferred 草稿会话读取模型目录后立即关闭；草稿在首条输入前不落库，检测不会留下会话，也不发送 Prompt。

## 进程与协议

每个 Session 一个进程：`<runtime> <resources>/glm/zcode.cjs app-server --stdio --surface desktop`，cwd 为工作区，并设置 `ELECTRON_RUN_AS_NODE=1`。其中 `<runtime>` 在 macOS 下为 Electron Helper 可执行文件，Windows 下为 `<productName>.exe`，Linux 下为 `<linuxExecutableName>`。这与 ZCode Desktop 启动自带 CLI 的方式相同（开源 `zcodeAgentProcessManager.ts` 的 `resolveBundledWorkspaceZCodeAgentCommand`，Desktop Host 作为 utilityProcess 并在 spawn 时使用 `process.execPath` 即 Helper / 主可执行文件）：CLI 运行在 App 自带的 Electron Node 运行时上，在 macOS 下属于后台 `UIElement` 进程不会在 Dock 栏产生独立应用图标，其插件中为 Electron 预编译的原生模块也因此可用。与 Desktop 一样，CLI 的工具子进程会继承 `ELECTRON_RUN_AS_NODE`。环境变量为 Thread 环境加上：

- `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`：按「内置 Provider 配置」选取的文件（环境中已显式设置时沿用该路径）。
- `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`：`{ZCODE_DATA_BASE_DIR || HOME}/.zcode/v2/provider_config.json`（已显式设置时沿用）。
- `ZCODE_APP_VERSION`：已装 App 的版本。Desktop 启动 CLI 时注入同样的版本；缺失时 CLI 在请求指纹头（`User-Agent`、`X-ZCode-App-Version`）里以自身内部版本自报，Start Plan 网关会把这种请求按异常活动拒绝。

两者都显式传入，CLI 才直接使用这份内置配置，账号配置的 revision 才能对上。

协议为按行 JSON-RPC，只按 LF 拆帧（模型文本可能含 U+2028/U+2029），单行上限 64 MiB。CLI 的参数 schema 是 strict，Adapter 在 `src/methods.ts` 一处把会话操作投影为 CLI 请求：补 `workspace` 引用、V4 订阅的 `topic`/`connectionId`/`clientMode`，并按方法设置超时（默认 3 分钟，compact 5 分钟；V4 `sendText` 在原生 TurnStarted 提交后才确认）。创建和输入使用原生 V4 命令；`session/subscribe` 订阅事件流，事件按 `sessionId` 分发。

CLI 发来的反向请求（`src/transport.ts`）：

| 请求 | 应答 |
| --- | --- |
| `session/requestRuntimePreferences` | 显式回 strict 结果；`askUserQuestionAutoResolutionEnabled: false`，提问由 Host 用户作答，不自动结束 |
| `interaction/requestPermission`、`requestUserInput` | 按业务 `requestId` 去重，只上报一次；不回 RPC，经 `v4/command resolveInteraction` 作答 |
| `interaction/requestProviderRuntimeHeaders` | 见下文账号与鉴权 |
| `interaction/requestOfficialMcpAuthHeaders` | `{ok:false, reason:"official_auth_unavailable"}` |
| `interaction/browserList` / `browserExecute` | 空列表 / `backend_unavailable` |
| `automation/*`、`offPeak/*` 及其他 | `-32601`；创建会话不开启 Off-Peak 与动态工作流工具 |

## 内置 Provider 配置

ZCode Desktop 的安装包自带 `config/provider/zcode-builtin.json`，并从 Endpoint 把更新后的配置刷新到 `{ZCODE_DATA_BASE_DIR || HOME}/.zcode/v2/runtime/provider/<平台>/<App 版本>/endpoint-<键>/zcode-builtin.json`（Desktop 的 `resolveZCodeBuiltinCachePaths`）；它启动自带 CLI 时传入的是刷新后的文件。App 发布后新增的 Model 只存在于刷新后的文件中。

Adapter 按以下顺序选取传给 CLI 的 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`：

1. 环境中已显式设置的 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`。
2. 已安装 App 版本在上述目录下的 `zcode-builtin.json`。文件须能按 Adapter 读取内置配置的结构解析（`revision` 与 `config.providerConfigRules.providerRules`），且 `revision` 不低于安装包自带文件（同版本时优先使用用户可写目录中的副本，避免只读安装目录触发 CLI 文件锁重试）；同一版本有多个 Endpoint 目录时取 `revision` 最高者。
3. 安装包自带的 `config/provider/zcode-builtin.json`。

刷新后的文件缺失、无法解析或 `revision` 不高于安装包文件时，仍使用安装包自带文件，检测结果不受影响。`basedOnZCodeBuiltinRevision` 随所选文件计算。

实测（Windows x64，ZCode 4.0.0）：安装包自带文件为 revision 44，不含 GLM-5.4；Desktop 刷新后的文件为 revision 48，含 GLM-5.4。

## 账号与鉴权

支持 Start Plan 与个人 Coding Plan，团队 Coding Plan 暂不支持。凭据只读：Adapter 读取 ZCode Desktop 写入的 `{ZCODE_DATA_BASE_DIR || HOME}/.zcode/v2/credentials.json`，从不写入，也不复制到 codexhost 配置、Native Ref、日志、错误信息或磁盘。

- `enc:v1:` 使用旧版 AES-256-GCM，密钥取自 `ZCODE_CREDENTIAL_SECRET`，未设置时按 Desktop 的平台、用户目录和用户名派生。
- ZCode 3.18.2 的 `enc:v2:` 校验存储来源、密钥指纹和 AES-GCM 认证标签。`enc:v2:env:` 使用与 Desktop 一致的 `ZCODE_CREDENTIAL_SECRET`、`ZCODE_CREDENTIAL_SECRET_FILE` 或同目录私有 `credential-secret`；`enc:v2:os:` 只读 Host 用户会话的系统凭据库：macOS Keychain、Windows Credential Manager 或 Linux Secret Service。Linux 需要安装提供 `/usr/bin/secret-tool` 的 libsecret 工具包，并能连接该用户会话中已解锁的 Secret Service。
- macOS 下 `enc:v2:os:` 按需读取 `ZCode Credential Encryption` 条目（每次最多等待 30 秒）：冷启动预热、后台可用性探测、窗口焦点刷新与 Web 批量刷新只复用 Host 进程内已缓存的密钥，不主动触发钥匙串弹窗；仅在用户主动选择 ZCode、打开/创建非预热 ZCode 会话、或显式重检（如点击连接页刷新、ZCode 模型刷新、CLI `codexhost harness inspect zcode`）时才允许尝试读取。读取成功后的密钥缓存在当前 Host 进程内存中；若被拒绝、超时或密钥指纹不匹配，则记录在当前进程内，后续探测、切换、重开或请求期鉴权不再自动重试弹窗（仅显式重检才再试一次），且不尝试将密文当作认证值。未授权且没有独立个人 Provider 时返回 `credentialAccessRequired`（`retryable: false`），Desktop 仍允许在 Picker 中点选 ZCode 触发授权，Web 模型列表也保留对应的刷新入口。

- **账号配置**：进程启动后、任何会话操作之前推送 `provider/updateAccountConfig`。只接受 `oauth:active_provider` 的 `zai`、`bigmodel`、`zai_cn` 三个渠道；`zai_cn` 的 Start Plan 属于 `bigmodel` 家族，不要求关联 BigModel。Start Plan 权益按 Desktop 的做法判定：Adapter 在内存中读取 JWT 及 `~/.zcode/v2/telemetry-state.json` 中的 `deviceMid`，请求 `GET <origin>/api/v1/zcode-plan/billing/balance?app_version=<version>`（Bearer JWT 与 `X-Device-Mid`，缺少后者服务端返回 400；超时 15 秒；`<origin>` 为 `ZCODE_BASE_URL`，默认 `https://zcode.z.ai`）。有效套餐指 status 为 active、`plan_id` 或 `name` 含 `start-plan`（或两者都缺失）、且 `ends_at` 未过的套餐；可用模型取属于有效套餐的余额中的 `model:*` capability（没有时取 `show_name`），按内置配置该 Provider 的 `builtinModelIds` 统一大小写。模型列表非空才算 entitled，并只下发这些模型；没有订阅、已过期、尚未生效、缺少 JWT 或设备 ID、请求失败时一律按无权处理（`entitled: false`、`availability: "unavailable"`、`unavailableReason: "not-entitled"`，不下发模型），因此未订阅的账号不会看到 Start Plan 模型，没有指定模型的会话也不会落到它上面。Overlay revision 随计算出的 providers/states 摘要变化。`basedOnZCodeBuiltinRevision` 为 `zcode-builtin:<内置配置的 revision>:<sha256(内置配置绝对路径)>`，与 CLI 自己的内置层不一致时 CLI 会静默保留旧注册表，因此回执的 `receivedRevision` 必须等于发出的 revision。未登录时推送空 Overlay，只剩个人 Provider。账号在进程生命周期内不重新推送，切换账号后需重新打开 Thread。
- **请求期鉴权**：CLI 对 Start Plan 的每次模型请求发出 Header 请求。Adapter 在内存中读取并按上述规则解密 `zcodejwttoken`，调用验证器取得一次性验证码 Header，回 `{headersApplied:true, requestAuth:{apiKey, headers}}`。未支持的账号模式、凭据缺失或解密失败回 `{headersApplied:false, errorMessage}`。个人 Coding Plan 不使用这条 JWT / 验证码路径。收到 `interaction/providerRuntimeHeadersCancelled` 时中止对应请求的验证。设置了 `ZCODE_DATA_BASE_DIR` 或 `ZCODE_CREDENTIAL_SECRET` 时须与 Desktop 登录环境一致。

### 个人 Coding Plan

实现位于 `src/personal-coding-plan.ts` 与 `src/project-token.ts`。项目令牌路径依据已安装的 ZCode 3.16.3 的 `ProjectAccessTokenClient`、`ProjectAccessTokenCache` 与 `AccountProviderRequestAuthService`；旧版 Key 路径依据为 ZCode 3.14.4 及官方仓库 `29628c9acdb81b703bbd4080c207a0e7ce5e276e` 的 `accountProviderCredentialKey`、`accountProviderConnectionResolver`、`codingPlanProviderAvailability` 与 `accountProviderRequestAuthService`。

- **账号与连接**：按活动登录渠道读取 `oauth:<channel>:user_info`（标准 OAuth Profile 的 `id`，或 Z.AI 原始 Profile 的 `user_id`）。`zai_cn` 的上游 OAuth 令牌只用于确认登录；个人 Coding Plan 必须有 `oauth:linked_bigmodel` 且其中的 `userId` 匹配当前 ZCode 用户，使用关联的 `customerId` 和 BigModel 令牌，不把中国区令牌发送给套餐业务接口。套餐选择只读 `{ZCODE_DESKTOP_HOME_DIR || HOME || USERPROFILE || homedir()}/.zcode/v2/setting.json` 的 `providerFamilyDomain`、`providerFamilyConnectionSelections`；设置目录与凭据目录的环境覆盖规则不同。只有活动家族一致且选择 `individual-coding-plan` 才标记 `current: true`。兼容旧版个人套餐选择字段，但不写入迁移结果，也不猜测团队身份。
- **旧版 Key**：按 `account-provider:coding-plan:<providerId>:account:<encodeURIComponent(accountId)>:api-key` 精确读取并解密 Desktop 缓存。不搜索其他账号的 Key，不用 Start Plan JWT 或 OAuth Access Token 代替，不创建远端 Key。缓存缺失或失效时需回 Desktop 完成个人 Coding Plan 连接，再重新检测、重新打开 Thread。
- **项目凭据**：新版 Desktop 只保存 `project-key-location:v1:<encodeURIComponent(JSON.stringify([origin, family, accountId, null, 1, "non-team"]))>`，包含 organizationId、projectId、apiKeyId。Adapter 精确读取当前账号的个人项目定位，不搜索其他账号或团队，不创建 API Key，不写入凭据。缺少定位时需先在 Desktop 打开个人套餐。需要检查权益或请求鉴权时，以该家族的 OAuth 令牌向业务域名的 `/api/biz/v1/organization/<organizationId>/projects/<projectId>/api_keys/<apiKeyId>/access_tokens` 发起 POST，使用 Desktop 版本作为 clientVersion；禁止重定向、15 秒超时并跟随请求取消。短期令牌只留在 Transport 内存中，按登录、项目及到期时间隔离，临近到期时按需刷新，没有后台轮询。
- **权益**：与 Desktop 的模型可用性检查一致，使用个人 API Key 或换取的项目令牌作为 `Authorization`，GET `/api/biz/subscription/list`，15 秒超时、禁止重定向。业务域名沿用原生规则：Z.AI 默认 `https://api.z.ai`，BigModel 默认 `https://bigmodel.cn`；支持 `ZAI_BUSINESS_BASE_URL` / `BIGMODEL_API_BASE_URL` 及 `ZCODE_ENV` 对应的 `*_TEST_*`、`*_PRODUCTION_*` 覆盖，不能把 Start Plan 的 `ZCODE_BASE_URL` 当成 Coding Plan 业务域名。有效订阅要求 `productId` 或 `productName` 含 Coding、`status === "VALID"`、`inCurrentPeriod === true`。无有效订阅为 `not-entitled`；HTTP 401/403 或缺失 Key 为凭据失败；网络、格式或无法判定的业务错误为 `unknown`，不伪装成未购买。首次未知结果不放行，不影响独立的 Start Plan 与自定义 Provider。
- **配置**：通过已有 `provider/updateAccountConfig` 发布权益及账号状态，不在 Overlay 放 Key。模型与能力沿用安装包的内置 Coding Plan Provider 配置，不从 Start Plan 余额推导，不硬编码模型。官方个人套餐的显示前缀缩为 `Z.AI` / `BigModel`，避免遮住模型名；Provider/Model 身份与自定义名称不变。`entitled` 与 `current` 分开表达；Start Plan、当前个人 Coding Plan、自定义 Provider 可共存。
- **请求**：CLI 的 `interaction/requestProviderRuntimeHeaders` 必须匹配检测时已授权的 Provider、家族与 Model Provider；每次请求重新读取账号、选择及 Key，确认仍是该 Transport 的账号，旧版返回 `{headersApplied:true, requestAuth:{apiKey}}`，新版的 requestAuth 同时携带项目令牌、apiKeyId 与 accountScope，均不调用验证码。Coding Plan 的客户端签名、签名配置查询与握手仍由原生 CLI 负责，不由 Adapter 仿造或关闭。
- **切换与失败**：权益查询结束后复核账号身份、选择与 Key，拒绝发布跨账号的过期结果；查询结果的 revision 包含不携带凭据的连接摘要。当前 Transport 中账号切换、退出或连接不再匹配时拒绝请求，不复用旧账号 Key。账号配置不做热更新；重新打开 Thread 会按新的 Desktop 连接重新检测。不承诺跨重开固定旧账号或旧计费来源。恢复会话、Model 选择和持久化仍归原生 CLI，Host 不另存套餐选择。

项目令牌返回前再次核对账号、登录、选择与项目定位；校验 CLI 的 expectedAccountScope，并按 rejectedProjectTokenFingerprint 按需更新已拒绝的令牌。仅在当前选择为个人 Coding Plan 时显示其凭据读取或验证诊断，避免覆盖 Start Plan 的引导。调用方取消时保留取消原因，在请求 Header 边界返回未应用 Header 且不附认证错误文本；项目令牌请求超时映射为可重试的 `unavailable` 错误，不提示重新登录。

### 账号用量显示

Adapter 实现公共 `inspectAccount()` / `inspectAccounts()` 与会话胶囊用的 `credits()` / `refreshCredits()`，编排在 `src/account-quota.ts`，投影分别在 `src/account.ts` 与 `src/personal-coding-plan.ts`。设置页与 Web 额度悬浮球经 Host 的账号接口展示同一快照，不发起模型 Turn，不写回或轮换原生凭据。

- **Start Plan**：复用权益判定同一条 `GET /api/v1/zcode-plan/billing/balance`（Bearer JWT 与 `X-Device-Mid`，用量查询限时 10 秒、禁止重定向）。有效套餐下每条余额按 `used_units` / `total_units` 投影为一个 Token 额度窗口（单位取 `unit_type` 的规范化值，缺失时为 `tokens`；只有 `remaining_units` / `available_units` 时由总额倒推已用量），最紧缺的一条作主窗口，其余作附属窗口。Start Plan 是一次性授予，余额的截止时间不是周期重置，因此不报告重置时间，周期记为未知。
- **个人 Coding Plan**：仅当 Desktop 当前选择是该账号家族的个人套餐时查询。旧版 API Key 或项目令牌交换得到的短期令牌以原始 `Authorization`（不带 Bearer）发送到该家族业务域名（Z.AI 为 `api.z.ai`，BigModel 为 `bigmodel.cn`，含既有环境覆盖）的 `GET /api/monitor/usage/quota/limit`，禁止重定向，限时 10 秒。窗口只按原生 `type + unit + number` 识别：`TOKENS_LIMIT` / `CREDIT_LIMIT` 的 `unit=3, number=5` 为 5 小时池，`unit=6, number=1` 为周池（部分账号不返回，缺失即隐藏），`TIME_LIMIT` 的 `unit=5, number=1` 为月度工具调用（已用取 `currentValue`，上限取 `usage`）；`level` / `planName` 作套餐名。`allowCredentialRefresh: false`（维护路由）时不交换项目令牌，该路径返回无数据。响应返回后按与权益查询相同的方式复核账号、选择与 Key/定位，跨账号变化的结果丢弃。
- **按套餐刷新**时，使用快照中的 `billingSourceId` 指定 `start-plan` 或 `individual-coding-plan`，只查询所选套餐并保留另一套餐的缓存。缺省时查询全部套餐，未知标识返回空结果。只有来源范围和凭据刷新权限都相同的请求才合并。单独刷新不会延长完整查询的冷却期。
- **并存与缓存**：Start Plan 与当前个人 Coding Plan 可同时报告，各为一行 Billing Source，快照顺序为个人 Coding Plan 在前、Start Plan 在后。`inspectAccount(s)` 每次新鲜查询（Host 侧仍有 15 秒缓存与 12 秒超时）；`credits()` 只读进程内缓存，`refreshCredits()` 对同一账号冷却 60 秒；并发合并与冷却新鲜度按 `allowCredentialRefresh` 分隔，强制新鲜查询不会复用仍在冷却判定阶段的在途读取。个人 Coding Plan 查询复用同一账号对象，其项目令牌交换与配额请求共用 10 秒预算。账号指纹（登录渠道、会话修订号与 Start Plan JWT 的哈希）变化时先清空旧缓存。没有可展示窗口、未安装、未登录或接口失败时不产生账号行。
- **钥匙串边界**：与模型探测一致，`enc:v2:os:` 只复用 Host 进程内已缓存的系统密钥，用量查询不主动触发 macOS 钥匙串弹窗；在当前 Host 进程内打开过 ZCode 会话后才可读到该类账号的用量，`enc:v1:` 与 `enc:v2:env:` 不受影响。

## 账号验证页

验证器在 `src/verification/`，接口为 `verify(signal) → headers`、`prewarm()` 与 `close()`。与 ZCode Desktop 一个窗口服务所有会话一致，整个 Adapter（即一个 Host）共用一个验证器：懒创建，Adapter 关闭时关闭。所有 Session 的验证请求进入同一个串行队列；每个请求只由自己的 signal 取消，Session 或其 CLI 进程关闭时只取消它自己进行中和排队中的验证，不关闭共享页面，也不影响其他 Session。页面的打开归验证器所有，发起打开的请求被取消时，页面仍继续加载供后续请求使用。

验证码公开配置按所用 ZCode.app（与 CLI 同一个安装位置，含连接设置中保存的路径）的版本请求。当配置中 `enabled === false` 或 ZCode 3.14.4+ 的 `skip_model_request === true` 时，Adapter 视为无需验证码，请求期回空 Header，验证记录记为 `not_required`，不打开验证页。当需要验证时，验证页常驻 Codex 内置浏览器的后台标签页，复用页面和 SDK 脚本，每次验证新建一个 SDK 实例：页面生命周期内脚本只加载一次、任务连接只建立一次；每个任务清空挂载元素后重新调用 `initAliyunCaptcha`，拿到实例后按 Desktop 的规则等到距脚本加载满 2 秒，再调用一次 `startTracelessVerification()`，任务以任何结果结束后丢弃该实例。服务端的无感超时从页面实际开始验证时起算，等实例的时限为 10 秒，均与 Desktop 一致。SDK 回调绑定到所属实例和任务，已丢弃实例的回调只记诊断；SDK 在弹出挑战时重复调用 `getInstance` 不影响进行中的任务。需要人工操作时才显示页面。验证结果只用于对应请求，不缓存、复用或写入历史/日志。

预热：第一个 Session 成功打开（新建或恢复）且当前账号实际具备 Start Plan 权益（`startPlan === true`）时，触发一次 `prewarm()`：配置启用且未跳过模型验证时打开常驻页、加载 SDK 脚本并初始化一个实例，不执行验证，这个实例只供第一次验证使用；检测（inspect）不触发。配置未启用或没有本地页面能力时不做任何事。预热失败只让页面暂不可用，不影响 Session 打开，下一次验证按常规重新打开。用户关闭标签或页面所属任务失效后，下一次验证或预热会重新打开页面。受管远程 Host 不提供本地页面能力。

内置浏览器的存储是一个全局分区（`codex-browser-app`），不按任务区分；标签页只是按 conversationId 挂在某个任务的侧栏下。这一点是根据 Codex Desktop 的数据目录结构推断的，不是公开契约。常驻页挂在打开时可见的任务下。

2026-09-28 在真实 Codex Desktop 中用探针页（不是真实验证码 SDK）实测了后台页的存活：页面在创建时的任务中加载后，用户切到另一个任务停留两分钟以上，服务端推送（SSE）与页面回传（POST）始终正常（50/50，往返不超过 3 ms），页面没有被卸载或暂停；`show()` 能切回所属任务并使页面可见。之后主控在真实 Codex Desktop 中复测，用户切到其他任务后后台页仍持续运行。

同日的真实 Start Plan 验收（当时仍是每个 Session 一个页面）：第 1 轮带工具的多步任务成功，恢复后第 2 轮也成功。第 1 轮在新页面、刚加载 SDK 后的首次验证要求了用户手动完成；第 2 轮换成新会话、新页面后无感通过。改为 Host 共用并预热，是为了和 Desktop 一样让 SDK 在首次请求前就绪、跨会话复用页面，但风控结果由服务端决定，不能保证总是无感。

2026-09-28 的诊断实验（真实账号、隐藏页，两轮分别用 8 秒和 30 秒无感超时，每轮一个带工具的多步任务）确认了根因：每个页面的第 1 次验证都在隐藏状态下约 0.5 秒无感通过（此时 `requestAnimationFrame` 超过 1 秒未回调），隐藏页限流不是原因。当时的实现在同一页面复用 SDK 实例，第 2 次验证时 SDK 连续回 `fail`（`verifyCode: F008`，重复提交）而转人工；`show()` 后 SDK 又调用 `getInstance`，旧实现据此重建任务连接并清掉当前任务，用户完成挑战后的 `success` 无法归到任务上，任务在 120 秒后过期。Desktop 每次验证结束都重置控制器，下一次重新初始化实例，并忽略过期控制器的回调；现实现照此修正。

F008 的处理：本次验证失败（结果记 `error`，诊断带 `duplicate: true`），丢弃该实例，不关闭页面，下一次验证用新实例。这与 Desktop 识别到重复提交后的处理一致；Desktop 不在同一次验证内重试，CLI 的 `captcha-retry` 只在服务端以错误码 3007 拒绝验证结果时重新请求一次 Header，与 SDK 的 F008 无关。其他实例级失败（`onError`、无法归类的 `fail`、实例 10 秒内未就绪）同样只让本次验证失败；只有 SDK 脚本加载失败或尚无任务时的初始化失败才关闭页面。

诊断：每次验证在 stderr 写一行 `[zcode-verification] {JSON}`，由 Host Runtime 记入 `host-runtime-<pid>.log`（见 [Host Runtime 日志](../../operations/host-runtime-log.md)）。字段包括页面序号、存活时长与第几次验证，排队与开页耗时，任务送达页面的耗时，所用 SDK 实例序号（`instance`）与从推送到开始无感验证的耗时（`startedMs`），是否 F008（`duplicate`），页面开始验证时的 `visibilityState` 与一次 `requestAnimationFrame` 的实际延迟（超过 1 秒记 `>1000`，页面未回报记 `unreported`），SDK 回调（success / fail 的 `success`、`verifyResult`、`verifyCode` / onError 的错误码或名称），转人工的来源（`sdk` 为 fail 且 `verifyResult=false`，`timeout` 为服务端无感超时），是否调用 `show()`，以及结果（`traceless_passed`、`interactive_passed`、`cancelled`、`expired`、`page_closed`、`error`、`not_required`）与总耗时。页面生命周期另记 `page_open`、`page_script_loaded`、`page_instance`（含实例序号，重复回调同样记录）、`page_ready`、`page_visibilitychange`、`page_closed`（含原因）；已丢弃实例的回调记为 `page_sdk_callback`，带 `stale: true`。页面回报经服务端白名单过滤，日志中不出现证明、JWT、页面 token 或 URL。`createZcodeVerifier` 可注入无感超时、就绪超时、实例等待和交互时限，仅供测试和实验，默认值与 Desktop 一致。

## 能力与限制

- 支持独立创建、多轮、取消后继续、可写恢复、只读历史、Model/Thinking/权限选择、工具输出、原生文件差异、Approval/Question 与 Usage。模型目录与推理档位（含默认档位）来自 CLI 的会话快照；显示名为 `Provider / Model`。Usage 的上下文窗口取完整模型目录中当前 Model 的 `contextWindow`：CLI 的会话投影（`projection.contextWindow`）固定为初始的 200000，不随所选 Model 更新，`session/read` 还会用它覆盖当前 Model 条目；目录没有给出窗口时才使用投影值。已用上下文、缓存读写 Token 与最近一次请求的缓存命中率取会话快照的 `runtime.contextUsage`（Desktop 展示的同一来源）：`projection.contextUsed` 在恢复会话后归零，要到下一轮结束才更新；`session/getTaskTokenUsage` 的两个缓存计数恒为 0。会话尚无请求时没有 `runtime.contextUsage`，已用量取投影值。
- 不导入 Desktop 已有会话，不开放 Fork、修订上一条消息或子代理 Transcript。子代理状态与自主 Turn 按原生事件投影。
- 空 V4 草稿由原生以 deferred 语义持有，首条发送才持久化；尚未发送的草稿关闭后不能恢复。未落盘草稿的 `session/resume` 会以 `sessionNotFound` 上报，0-turn 空记录可由 Host 重建。
- 官方 MCP 插件拿不到身份 Header；浏览器、Computer Use、Off-Peak、自动化和账号切换 UI 不提供。会话标题生成同样会请求 Header 并触发一次验证，结果不影响主轮。

## Host 用量计量

ZCode 3.14.4 已接入 Host 请求级计量，规则见[会话用量计量](../../product/usage-metering.md)。恢复时通过原生 RPC 快照回放 assistant `info.tokens`，运行中关联主请求的开始、输出和完成事件，按消息 ID 去重，轮末补齐最终快照；不直接读数据库，不增加持久化账本。输入已包含缓存、输出已包含思考，模型取请求自身的 ID，不传账号/个人 Provider 别名。

`v4/conversation/usage` 的输入是上下文增量合计（不是每次请求输入之和），主请求的缓存计数为零，因此只保留其原生 Token 展示，不用于费用或平均缓存计算。缓存字段在流中缺失的请求等轮末快照补齐。速度只使用可靠关联的请求事件时间；原生协议不提供思考开始事件，明确含思考 Token 的请求暂不计速度。失败/取消且原生只有零占位、没有 Provider 用量时不计入，系统时间线记录不计入；错误计量记录只令会话派生指标失效，不影响会话执行。

## 验证

个人 Coding Plan 聚焦测试为 `test/personal-coding-plan.test.ts`、`test/project-token.test.ts` 与 `test/personal-coding-plan.native.test.ts`。前两者覆盖两个账号家族、权益边界、只读凭据、精确账号 Key / 项目定位、设置目录与旧版选择、账号变更、令牌到期和拒绝后的按需刷新、错误脱敏及取消。原生测试分别使用旧版 Key 和项目令牌，需设置 `CODEXHOST_TEST_ZCODE_APP` 并安装 `openssl`：用隔离目录、合成凭据、原生 CLI 和本地 HTTPS 模型服务，验证仅有个人 Coding Plan 时的模型发现、默认选择、请求鉴权、多轮、恢复，以及与自定义 Provider 的切换。临时证书仅通过子进程 `NODE_EXTRA_CA_CERTS` 信任，不关闭 TLS 验证；模拟服务兼容旧版签名开关，并为新版签名握手返回服务不可用，使用 CLI 原生的回退路径；因此不覆盖真实签名握手、真实付费账号或真实扣费。ZCode 3.16.3 上的四组原生测试（Z.AI / BigModel × 旧版 Key / 项目令牌）已在 Windows、macOS 和 Linux 通过。真实 BigModel 个人套餐在三平台通过了模型发现、首轮、恢复后续轮以及 build / edit / yolo 权限切换；Windows 客户端通过 SSH 访问 macOS、Linux 时，也验证了连接断开后恢复同一 ZCode 会话、上下文与两轮历史。

原生测试运行已装 CLI，`HOME` 与 `ZCODE_DATA_BASE_DIR` 指向临时目录，模型请求指向本地模拟 Provider，Start Plan 用例使用自行加密的合成凭据、指向本地的内置配置副本和假验证器，不读取真实 `~/.zcode`：

```sh
CODEXHOST_TEST_ZCODE_APP=/Applications/ZCode.app npx vitest run --config tests/vitest.config.js packages/adapters/zcode/test/native.test.ts packages/host-runtime/test/app-server-host.zcode.real.test.ts
```

Host 集成测试需要先 `npm run build:typescript` 生成插件包。2026-09-28 在 macOS arm64 / ZCode 3.14.3（CLI 0.16.9）上，Host 分别使用 Node 22.22 与 Node 24 均通过：目录、检测不留会话、多轮/恢复、取消后继续、并行工作区工具环境、原生提问、审批、配置、文件差异，以及 Start Plan 的 JWT 与验证码 Header 注入、多个 Session 共用一个验证器且只预热一次；真实 Loader → Host 路由 → 原生 Turn → 历史路径另有集成测试。验证页的共享队列、取消隔离、预热、每次验证新实例、过期回调隔离、F008 与“`show()` 后再次 `getInstance` 再 success”另有单元测试。真实 Start Plan 验收见上文“账号验证页”。2026-09-30 在 macOS arm64 / ZCode 3.14.4 上实测：CLI 及其 MCP 子进程以 Helper 运行，登记为 `UIElement`，Dock 无图标；服务端配置 `skip_model_request: true` 时多步工具任务的 6 次模型请求均未触发验证；目录只列出套餐允许的 Start Plan 模型；自定义 Provider 会话正常；恢复后的会话立即给出已用上下文与缓存用量。这些历史验证针对 Start Plan 与通用 CLI 能力；ZCode 3.16.3 的三平台个人 Coding Plan 和 SSH 验证范围见本节开头。

内置 Provider 配置的选取由 `test/installation.test.ts` 覆盖。2026-11-27 在 Windows x64 / ZCode 4.0.0 上，以源码构建的 Host 在独立数据目录实测，环境未设置 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`：ZCode 的模型目录含 `account:bigmodel-individual-coding-plan/GLM-5.4`，未指定 Model 的委派以 GLM-5.4 执行；同一环境下不含该选取逻辑的构建不含 GLM-5.4。macOS 与 Linux 未实测。
