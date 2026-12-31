# Grok Bot Harness 接入

`grok-bot` 插件（`packages/adapters/grok-bot`，界面名 Grok Bot）通过纯 Node.js ConnectRPC v1 协议把 Grok Bot（`grok.com/bot`）云端沙盒接入为独立外部 Harness Thread。无需安装本地 CLI，也不包含本机文件读写或宿主机 Shell 执行能力；完整能力清单见 [`CAPABILITIES.md`](../../../packages/adapters/grok-bot/CAPABILITIES.md)。

## 原生接口与协议边界

| 用途 | 接口 | 说明 |
| --- | --- | --- |
| 认证登录（本机桌面端复用） | 本机 `sand-secrets.json` + 系统 `safeStorage` 解密（macOS Keychain / Windows `Local State` DPAPI + `v10` AES-256-GCM / Linux `secret-tool`） | 本地无已保存活跃槽位时按需单飞尝试提取并调 `ListGrokBotAgents` 验活，通过即存入 `local-desktop` 槽位；缺失、拒绝、超时、解密失败或验活失败时平滑回退到手动登录，并提供显式 `import-local-desktop` 手动同步入口 |
| 认证登录（主路径） | `https://cursor.com/loginDeepControl?redirectTarget=sand&...` + `GET https://api2.cursor.sh/auth/poll` | PKCE 浏览器登录（`browser-oauth`），支持多账号槽位 |
| 认证登录（兜底） | Token JSON / Session Cookie / `POST /auth/exchange_user_api_key` | `secret-form`，先调 `ListGrokBotAgents` 验活成功后才落盘 |
| 令牌刷新 | 双租户 OAuth 刷新端点（`POST https://api2.cursor.sh/oauth/token` 与 `POST ${issuer}/oauth2/token`） | JWT 距过期不足 5 分钟时单飞互斥刷新，受 `credentialRevision` 保护防切槽串台 |
| 会话与消息 | `aiserver.v1.GrokBotService` Unary JSON（`ListGrokBotAgents`、`CreateGrokBotAgent`、`SendGrokBotUserMessage`、`GetGrokBotSendStatus`、`ListGrokBotTranscriptEntries`、`InterruptGrokBotAgentRun`） | 协议头与 `x-cursor-checksum` 收口在 `src/checksum.ts`，每账号槽位持久化独立随机 `machineId` |
| 实时流 | `WatchGrokBotTranscripts`（`application/connect+json` 5 字节分帧服务端流） | 1 个活跃账号仅维护 1 条共享长流，按 `(agentId, sessionId)` 分发给并发打开的多个 Bot Thread |
| 审批与提问 | 4 类审批 RPC + Widget / User Form / Secret / Messaging Card RPC | 映射为公共 `HostApprovalInteraction` 与 `HostQuestionInteraction` |
| 账号额度 | `aiserver.v1.DashboardService` Unary JSON（`GetSandUsageStatus`、`GetCurrentPeriodUsage`、`GetMe`、`ListSandBankedResets`、`GetSandEnterpriseSpendLimit`） | 纯只读查询双租户配额、试用金、企业共享池、重置卡与预付余额，复用现有 Sand 协议头与 OAuth 凭证，不启动 Watch 流、不创建 Bot |

## 认证与多账号槽位

- 凭据通过公共 `createAuthSlotStore` 存在 `<authSlotsDir>/grok-bot`（`0600` 权限、拒绝符号链接），每槽保存独立 OAuth tokens 与随机 `machineId`，并提供完整中英文（`en` / `zh-CN`）引导文案。
- 本地无已保存活跃凭据时：Windows / Linux 静默尝试解密本机 Grok Bot 桌面端 `sand-secrets.json`；macOS 在模块级按 `authSlotsDir` 做跨并发连接单飞去重，仅按需触发一次 Keychain 授权（用户拒绝时立即中止，拒绝或 60s 超时后缓存失败结果不再重复弹窗），失败平滑回退至「浏览器登录」或「手动粘贴凭证」。
- `inspect({ purpose: "availability" })` 不启动 `WatchGrokBotTranscripts` 长流；目录返回单一默认云端模型 `grok-bot-default`（`selectModel: false`）。

## Session、流复用与群聊协作

- **无本地 `cwd` 语义**：`open()` 与 `sessionImport` 仅将 `cwd` 作为元数据，不读写本地工作区。
- **新建与导入**：`open({ kind: "create" })` 调 `CreateGrokBotAgent` 绑定新 `botId` 为 `NativeSessionRef`（`prewarm` 推迟至首次 `turn.start` 创建，不留空 Bot）；`sessionImport` 调 `ListGrokBotAgents` 列出账号下全部已有 Bot，默认/主 Bot 自动置顶并标注 `[Primary]`，支持一键导入为独立 Thread 并拉入群聊协作。
- **共享流与降级轮询**：账号级 `GrokWatchManager` 监听 `absolute_lifetime_ms - 3s` 主动预重连，收到 `cursor_too_old` 后通过 `ListGrokBotTranscriptEntries` 补洞。流断开或不健康时，活动 Turn 自动降级为每 4 秒轮询 `ListGrokBotTranscriptEntries` + `GetGrokBotSendStatus`（锚定 `echo_entry_id`）。
- **幂等发送**：`SendGrokBotUserMessage` 收到服务端确认后标记已接收，后续流中断不会自动重发。
- **云端自主回合**：无前景 Turn 时收到云端新完成的助手回复，发布 `turn.autonomous.completed`。
- **审批与提问**：支持 `AutoReviewApproval`、`ConnectorGrant`、`VirtualCardApproval`、`LocalToolPermission` 及审批类 Messaging Card；User Form、Secret Request、Option Widget 与 Choice Messaging Card 映射为标准 `HostQuestionInteraction`。

## 账号额度与缓存

- `GrokBotAdapter` 实现 `inspectAccount()`、`accountCacheVersion()`、`credits()`、`refreshCredits()`、`balance()` 与 `refreshBalance()`，统一接入 Settings 账号与额度页、Composer 额度胶囊与 Web Usage Dock。
- 主接口 `DashboardService/GetSandUsageStatus` 与条件辅助接口（`GetCurrentPeriodUsage`、`GetMe`、`ListSandBankedResets`、`GetSandEnterpriseSpendLimit`）均走单次短超时只读 Unary JSON，任一辅助接口失败静默降级不阻断主结果；主接口无有效配额且无预付余额时返回 `null`。
- `credits()` 与 `balance()` 严格同步纯内存读、零 I/O；`refreshCredits()` / `refreshBalance()` 内置 60 秒冷却窗口，`inspectAccount({ refresh: true })` 绕过冷却；请求按 `allowCredentialRefresh` 分桶单飞去重。
- 额度探测仅读取已保存活跃槽位凭证，绝不触发本机桌面端钥匙串发现；`allowCredentialRefresh: false` 时若令牌已过期或收到 401 绝不调用刷新端点，直接返回 `null`。
- 成功刷新后将有效 `cachedCredits` / `cachedBalance` / `plan` / `email` / `cachedQuotaUpdatedAt` 回写至活跃槽位元数据（经 `parseHarnessAccountCredits` / `parseHarnessAccountBalance` 校验），并向活跃会话广播 `session.accountCredits.changed`；每轮成功完成的 Turn 后异步触发一次受冷却保护的被动刷新；登录、切槽或登出时立即失效缓存并更新 `accountCacheVersion()`（`${slotId}:${credentialRevision}`）。

## 不支持的能力与约束

- 不支持切换 Model、Thinking 或权限模式。
- 不支持 `fork`、`forkAcrossCwd`、`rollbackLastTurn`、`turn.steer` 与 `unattended-full-access`，均诚实声明 `false` 并返回类型化 `unsupported`。
- 不提供本地文件变更（`fileChange`）、本地 Shell 执行（`commandExecution`）或本地会话 Token 用量统计。

## 第三方许可

第三方开源许可与版权归属见 [`THIRD_PARTY_NOTICES.md`](../../../packages/adapters/grok-bot/THIRD_PARTY_NOTICES.md) 及发行归档清单。
