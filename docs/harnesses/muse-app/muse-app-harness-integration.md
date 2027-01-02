# Meta Muse (`muse-app`) Harness 接入

`muse-app` 插件（`packages/adapters/muse-app`，界面名 Meta Muse）以纯 Node/TS 内置预装插件接入 `muse.ai` 云端空间，通过 codexhost 公共 `HarnessAdapter` / `HarnessSession` / `HarnessAuthCapability` / `HarnessSessionImportCapability` 契约工作；完整能力清单见 [`CAPABILITIES.md`](../../../packages/adapters/muse-app/CAPABILITIES.md)。

## 协议与传输边界

| 层 | 实现 | 说明 |
| --- | --- | --- |
| HTTPS 控制面 | `src/control-plane.ts`、`src/quota.ts` | `POST /api/auth/check`、`GET /api/session`、`POST /api/hatch/lease-vm`（`{"vmType":"standard"}`）、`POST /api/hatch/vm/wake`、`POST /api/hatch/token`、`POST /api/hatch/noise-notary-token`，以及只读订阅额度查询（`fetchSubscriptionAction` 与 `/settings` RSC），统一附带同源 Fetch Metadata 请求头 |
| 端到端加密 | `src/noise.ts` | 基于 `node:crypto` 的 `Noise_XX_25519_AESGCM_SHA256`；Msg1 携带 32B freshness nonce；Msg2 出现 `OwnerRvChallenge` 时返回 `configurationRequired` 引导回网页端 |
| 分片帧传输 | `src/protobuf.ts` | proto3 wire 编解码（`NoiseTransportFrame` / `ServiceRequest` / `ServiceResponse` / `ServiceFrame`），支持 `65489B × 256` 分片与重组 |
| WSS 网关 | `src/gateway.ts`、`src/gateway-handshake.ts` | 连接 `wss://hatch.metaaivm.com/v1/noise`，内置零依赖 HTTP CONNECT 隧道代理支持 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`；单连接严格串行读写队列、空闲 10 分钟自动断连、活跃期 20s 心跳、指数退避 `12s → 5min`；复用 `daemon` / `sentinel` / `vault` / `authd` / `ssh_access` 路由 |

## 认证与多账号槽位

`src/auth.ts` 与 `src/local-browser-cookies.ts` 复用 `@codexhost/harness-adapter` 的 `createAuthSlotStore`（`0600` 权限、拒绝符号链接），每槽持久化独立 Cookie 集合与随机 `nodeId`，并提供完整中英文（`en` / `zh-CN`）引导文案：

- **自动尝试复用本机已登录浏览器会话**：无活跃槽位且处于非受管本地环境时，后台优先扫描零弹窗来源（本机 CDP 调试口与 Firefox `cookies.sqlite`），显式授权时扫描 Chromium 系浏览器 `Cookies` 并经 `/api/auth/check` + `/api/session` 验活后自动落盘；后台探测未命中、拒绝或验活失败时平滑回退 `authenticationRequired`。
- **浏览器登录（`browser-oauth`，本机存在 Chrome/Edge 时可见）**：启动临时独立 `--user-data-dir` 调试 Profile 打开 `https://muse.ai/`，用户手工完成登录与 2FA 后经 CDP 提取 Cookie 并验活，完成后立即关闭进程并删除临时目录；不做自动点击或 OTP 抓取。
- **手动粘贴 Cookie（`secret-form`，Desktop / Web 通用）**：支持粘贴 `Cookie:` 头、`Copy as cURL`、Netscape cookie jar 或 JSON；验活通过后原子落盘。

只有 `/api/auth/check` 和 `/api/session` 均确认登录后才保存 Cookie。浏览器登录尚未取得 Cookie，或任一接口返回 401/403、未认证状态或二次验证要求时，继续轮询，最多等待 5 分钟。

显式登录时，验活请求遇到网络错误或 HTTP 502/503/504 最多尝试 3 次，每次限时 15 秒。重试耗尽或连续 3 次读取 CDP Cookie 失败时，返回脱敏的失败原因。取消、超时或结束登录时中止验活和重试，并关闭临时浏览器。销毁认证能力时也会中止手动粘贴和本机浏览器发现触发的验活请求。

### 四级风控归一化

- `anomaly` / `checkpoint`：命中上游风控或人工核验信号时立即熔断当前账号槽重试，提示前往 `https://muse.ai` 核验。
- `quota`：映射为 `rateLimited` / `quotaExhausted`。
- `needs_login`：连续 2 次 401/403 才标记凭据失效，成功请求即清零计数；所有诊断文本均经 `sanitizeDiagnosticTail` 脱敏。

## 账号额度查询与缓存

`src/quota.ts` 通过 `https://muse.ai` 只读 HTTPS 控制面查询当前活跃槽位订阅额度，不建立 Noise WSS 连接、不唤醒云端 VM，接入公共 `inspectAccount`、`accountCacheVersion`、`credits`、`refreshCredits` 与 `session.accountCredits.changed` 契约：

- **主路径与兜底**：优先调用 Next.js Server Action `fetchSubscriptionAction`（进程级按 `origin + deploymentId` 共享缓存 Action ID；遇到 `404` / `x-nextjs-action-not-found` 或非订阅体时立即淘汰缓存，抓取页面提取 `data-dpl-id` 与同源 chunk 列表，并以匿名无 Cookie 请求并发扫描优先 chunk 提取 42 位 Action ID，上限 80 个 chunk、总预算 6s、候选探测上限 4 个）；Action 全部不可用时降级为单次 `GET /settings`（`RSC: 1`）内联 Flight 解析。
- **无失真映射**：解析 React Flight（`$n` BigInt、`$D` 日期、`$@<id>` / `$<hex>` 引用与 HTML `self.__next_f.push`）：`METERED` 映射主窗口 `usedPercent`（`0..100`）、UTC ISO `resetsAt` 与仅由 `statusSubtitle` 明确匹配得到的 `periodType`（缺省严格为 `unknown`）；`UNLIMITED` 映射为 `creditBalance: { unlimited: true }`（省略 `usedPercent`）；存在 `topupTotal > 0` 时追加无量纲百分比 `additional-tokens` 子窗口（不输出内部原始 `used`/`limit`/`unit`）；`UNKNOWN` 且无有效额外用量时返回 `null`。
- **缓存、退避与风控隔离**：单飞去重，被动刷新默认 300s 冷却（`inspectAccount({ refresh: true })` 绕过冷却），失败或 `429` 按 `60s → 5m → 15m` 指数退避；`allowCredentialRefresh: false` 时不触发本机浏览器凭据发现。探测前检查 `MuseRiskGuard` 熔断态并短路返回 `null`，探测中的 `404`/`403` 绝不写入 `recordAuthFailure`；遇到 `401` 或 `/oidc/logged-out` 清空当前槽内存缓存。每次有效刷新同步回写活跃槽 `AuthSlotMetadata.cachedCredits` / `plan` / `cachedQuotaUpdatedAt`，并在 Turn 成功完成后异步触发受冷却保护的刷新、向打开的会话发射 `session.accountCredits.changed`。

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
