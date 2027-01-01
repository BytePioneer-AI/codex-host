# OpenAI Dots (`openai-dots`) Harness 接入

`openai-dots` 插件（`packages/adapters/openai-dots`，界面名 OpenAI Dots）以纯 Node/TS 预装插件直连 `chatgpt.com/dots` 云端房间，通过 codexhost 公共 `HarnessAdapter`、`HarnessSession` 与 `HarnessSessionImportCapability` 契约运行；完整能力清单见 [`CAPABILITIES.md`](../../../packages/adapters/openai-dots/CAPABILITIES.md)。

## 凭证复用与只读边界

`src/auth.ts` 严格以**只读模式**复用本机 Codex 的 ChatGPT OAuth 凭证（`$CODEX_HOME/auth.json`，默认 `~/.codex/auth.json`）：

- 仅读取 `tokens.access_token` 与 `tokens.account_id`（并可选解析 `id_token` 提取邮箱作展示标签），**绝不读取或刷新 `refresh_token`，绝不调用 `/oauth/token`，绝不写入或修改 `$CODEX_HOME/auth.json`**。
- 并发写入导致的单次读/解析失败会自动重试读取一次。
- 区分状态：
  - 未找到文件、令牌损坏/过期或处于 `OPENAI_API_KEY` 非 ChatGPT OAuth 模式 → 返回 `authenticationRequired`，引导用户在 Codex 中使用 ChatGPT 账号登录；
  - `/backend-api/tbo` 返回 `403` / `404` → 返回 `configurationRequired`，提示当前账号未开通 OpenAI Dots（需 Pro / Business / Enterprise 套餐）。
- 外部接口返回 `401` 时，仅重读一次磁盘确认官方 Codex 是否已换出新 `access_token`；若仍失效则立即终止重试、重连与轮询并熔断报错。

## 房间会话与传输架构

`openai-dots` 使用固定云端默认模型（`openai-dots-default` / `OpenAI Dots`，不支持模型或思考强度切换），统一通过 `RoomDotsSession` 接入真实 Calpico 房间（`room:<dotId>:<roomId>`）：

- **传输层**：Calpico HTTPS REST（`/backend-api/tbo`、`/backend-api/messaging/rooms/{roomId}/messages`、`/backend-api/tbo/{dotId}/runtime/pause`）+ Celsius 实时推送 WebSocket（`/backend-api/celsius/ws/user`，支持环境变量 HTTP CONNECT 代理）+ 自适应轮询兜底；消息分页严格限制 `limit <= 32`。
- **新建会话（`open({ kind: "create" })`）**：读取 `/backend-api/tbo` 列表并绑定主 Dot（`is_primary: true`，若无主标记取首个；账号下无任何 Dot 时返回 `configurationRequired`）。为避免预热草稿误占映射，`initialState` 不提前暴露 `nativeRef`，在首次 `turn.start` 发送成功后通过 `session.state.changed` 发布 `room:<dotId>:<roomId>`。
- **恢复与导入（`open({ kind: "resume" })` / `sessionImport`）**：`sessionImport.listCandidates()` 置顶列出主 Dot 与账号下全部已有 Dots；`resume` 仅接受 `room:<dotId>:<roomId>` 并在 `initialState.nativeRef` 中暴露持久身份，保留完整长期记忆与历史。
- **实时监听、取消与自主消息**：
  - `CelsiusClient` 连接后订阅 `calpico-chatgpt-messaging` 与 `calpico-room-live:<roomId>`，每 25 秒发送 WebSocket `ping`，断线指数退避重连，遇 `401`/`403` 立即熔断停连；
  - 活跃 Turn 期间采用自适应轮询兜底（WS 正常 8 秒，断线或静默超过 45 秒切 1.8 秒），并严格禁止对已标记 `done` 的气泡重复发送 `item.updated`；
  - `turn.cancel` 调用 `/backend-api/tbo/{dotId}/runtime/pause`（带超时兜底）；非活跃 Turn 期间收到 Dot 主动消息通过 `turn.autonomous.completed` 投影。

## 账号额度查询

`src/quota.ts` 复用只读凭证查询 `GET https://chatgpt.com/backend-api/wham/usage`，实现公共 `inspectAccount`、`accountCacheVersion`、`credits` 与 `refreshCredits` 契约：

- 带 60 秒 TTL 缓存与单飞并发合并；`inspectAccount({ refresh: true })` 绕过缓存。
- 遇到 `401` 先单次重读磁盘，仍失效则清空缓存并进入冷却；`403` / `429` 按 `60s → 5m → 15m` 指数退避（优先尊重 `Retry-After`）。
- 每次 Turn 成功完成后异步触发温和刷新，并在额度变化时向打开的会话发射 `session.accountCredits.changed`。

## 边界说明

- `openai-dots` 运行于云端房间，本地 `cwd` 仅作非执行元数据，不读写宿主机文件、不执行本机 Shell。
- 不支持模型切换、思考强度切换、本地权限模式、`fork`、`forkAcrossCwd`、`rollbackLastTurn`、`turn.steer` 与 `unattended-full-access`。
