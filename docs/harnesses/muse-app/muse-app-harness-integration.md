# Meta Muse (`muse-app`) Harness 接入

`muse-app` 插件（`packages/adapters/muse-app`，界面名 Meta Muse）以纯 Node/TS 内置预装插件接入 `muse.ai` 云端空间，通过 codexhost 公共 `HarnessAdapter` / `HarnessSession` / `HarnessAuthCapability` / `HarnessSessionImportCapability` 契约工作；完整能力清单见 [`CAPABILITIES.md`](../../../packages/adapters/muse-app/CAPABILITIES.md)。

## 协议与传输边界

| 层 | 实现 | 说明 |
| --- | --- | --- |
| HTTPS 控制面 | `src/control-plane.ts` | `POST /api/auth/check`、`GET /api/session`、`POST /api/hatch/lease-vm`（`{"vmType":"standard"}`）、`POST /api/hatch/vm/wake`、`POST /api/hatch/token`、`POST /api/hatch/noise-notary-token`，统一附带同源 Fetch Metadata 请求头 |
| 端到端加密 | `src/noise.ts` | 基于 `node:crypto` 的 `Noise_XX_25519_AESGCM_SHA256`；Msg1 携带 32B freshness nonce；Msg2 出现 `OwnerRvChallenge` 时返回 `configurationRequired` 引导回网页端 |
| 分片帧传输 | `src/protobuf.ts` | proto3 wire 编解码（`NoiseTransportFrame` / `ServiceRequest` / `ServiceResponse` / `ServiceFrame`），支持 `65489B × 256` 分片与重组 |
| WSS 网关 | `src/gateway.ts`、`src/gateway-handshake.ts` | 连接 `wss://hatch.metaaivm.com/v1/noise`，内置零依赖 HTTP CONNECT 隧道代理支持 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`；单连接严格串行读写队列、空闲 10 分钟自动断连、活跃期 20s 心跳、指数退避 `12s → 5min`；复用 `daemon` / `sentinel` / `vault` / `authd` / `ssh_access` 路由 |

## 认证与多账号槽位

`src/auth.ts` 与 `src/local-browser-cookies.ts` 复用 `@codexhost/harness-adapter` 的 `createAuthSlotStore`（`0600` 权限、拒绝符号链接），每槽持久化独立 Cookie 集合与随机 `nodeId`，并提供完整中英文（`en` / `zh-CN`）引导文案：

- **自动尝试复用本机已登录浏览器会话**：无活跃槽位且处于非受管本地环境时，后台优先扫描零弹窗来源（本机 CDP 调试口与 Firefox `cookies.sqlite`），显式授权时扫描 Chromium 系浏览器 `Cookies` 并经 `/api/auth/check` + `/api/session` 验活后自动落盘；未命中、拒绝或验活失败时平滑回退 `authenticationRequired`。
- **浏览器登录（`browser-oauth`，本机存在 Chrome/Edge 时可见）**：启动临时独立 `--user-data-dir` 调试 Profile 打开 `https://muse.ai/`，用户手工完成登录与 2FA 后经 CDP 提取 Cookie 并验活，完成后立即关闭进程并删除临时目录；不做自动点击或 OTP 抓取。
- **手动粘贴 Cookie（`secret-form`，Desktop / Web 通用）**：支持粘贴 `Cookie:` 头、`Copy as cURL`、Netscape cookie jar 或 JSON；验活通过后原子落盘。

### 四级风控归一化

- `anomaly` / `checkpoint`：命中上游风控或人工核验信号时立即熔断当前账号槽重试，提示前往 `https://muse.ai` 核验。
- `quota`：映射为 `rateLimited` / `quotaExhausted`。
- `needs_login`：连续 2 次 401/403 才标记凭据失效，成功请求即清零计数；所有诊断文本均经 `sanitizeDiagnosticTail` 脱敏。

## 会话、审批、导入与群聊

- **无本地 `cwd` 副作用**：`open({ cwd })` 仅将 `cwd` 保留为非执行元数据，不读写本地文件系统，不提供 Shell 执行。
- **检查（`inspect`）**：`purpose: "availability"` 与常规检查均走轻量 `/api/auth/check`，不唤醒云端 VM；目录返回单一默认云端模型 `muse-default`（`selectModel: false`）。
- **独立旁聊与定向订阅**：新建会话自动分配全新客户端 UUID 作为 `session_id` 创建独立旁聊（`is_thread: true`），避免混入账号主聊天历史或引发 `nativeSessionId` 持久化冲突；首轮 `chat.stream` 收到 ack 后立即建立 `{ session_id }` 定向 `chat.subscribe` 并按 `seq` 补拉历史。
- **延迟媒体与自主推送**：Turn 完成后到达的 `delta.presentation` 通过 `item.background.started` 追加；云端主动推送通过 `turn.autonomous.completed` 投影。
- **Sentinel 出网审批**：`src/approvals.ts` 对接 `sentinel` 的 `egress.approvals` / `egress.approval.decide`，映射为 `HostApprovalInteraction`（`allowOnce` / `allowAlways` / `deny`）。
- **会话导入（`sessionImport`）**：调用 `sessions.list` 导入账号已有主聊天或旁聊，自动将主会话（`is_primary: true`）置顶并标注 `[Primary]`。
- **群聊协作**：直接复用 codexhost 群聊运行时与 `@mention` 文本路由，各群聊成员拥有独立旁聊上下文。
- **不支持项**：`fork`、`forkAcrossCwd`、`rollbackLastTurn`、`turn.steer`、`unattended-full-access` 以及 Model / Thinking / PermissionMode 切换均诚实声明不支持并返回 `unsupported`。

## 第三方许可

第三方开源许可与版权归属见 [`THIRD_PARTY_NOTICES.md`](../../../packages/adapters/muse-app/THIRD_PARTY_NOTICES.md) 及发行归档清单。
