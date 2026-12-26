# Account 独立信令服务原型方案（Cloudflare Durable Objects WebSocket Hibernation）

> 状态：**PR 1 独立隔离原型（零生产配置与旧接口变更）**
>
> 目标：把账号实时在线态与跨网络 E2EE 配对信令从官方 Relay v2 节点与高频 D1 轮询中彻底解耦，复用 `services/account-worker` 部署一套按 `userId` 分片的 SQLite-backed Durable Object 独立信令原型，面向 Cloudflare Workers Free Plan 设计，统一覆盖官方中转、自建中转、Tailscale 与局域网设备。

---

## 1. 隔离边界与模块布局

PR 1 严格保持现有生产配置 `services/account-worker/wrangler.toml` 与生产入口 `services/account-worker/src/index.mjs` 零改动，全部原型代码收敛在独立配置、入口与子目录内：

| 文件                                                            | 职责                                                                                                                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/account-worker/wrangler.signal-prototype.toml`        | 独立原型 Wrangler 配置：绑定 SQLite-backed `UserSignalDO`（`SIGNAL_HUB` / `new_sqlite_classes`），预留正式域名 `signal.chost.dev`（由 CF 运维独立配置） |
| `services/account-worker/src/signal-prototype-entry.mjs`        | 独立原型入口：挂载 `/v1/signal/*`，包装既有 `createAccountWorkerHandler`，并在既有 D1 撤销接口成功后通过内部 DO binding 派发主动踢线                    |
| `services/account-worker/src/signal/constants.mjs`              | 协议常量、输入校验与三轴状态归一化（`signalOnline` / `remoteAccessEnabled` / `reachability` + `transportKinds`）                                        |
| `services/account-worker/src/signal/auth.mjs`                   | 独立 `signalToken` 签发、严格验签、D1 权威会话检查、`Bearer` / `Sec-WebSocket-Protocol` 鉴权解析（禁用 URL query 传参）                                 |
| `services/account-worker/src/signal/signal-do-store.mjs`        | DO SQLite 状态封装（`do_meta`、`device_epochs`、`revoked_entries`、`pair_sessions`），零明文/零密文落盘                                                 |
| `services/account-worker/src/signal/signal-do-pairing.mjs`      | DO 侧 E2EE 配对转发状态机（`pair_request` / `pair_response` / `pair_finalize` / `pair_cancel`），零密文落盘                                             |
| `services/account-worker/src/signal/user-signal-do.mjs`         | `UserSignalDO`：严格遵循 WebSocket Hibernation API、连接代次 `connEpoch`、惰性判活、主动撤销与 D1 补偿                                                  |
| `services/account-worker/src/signal/routes.mjs`                 | `/v1/signal/*` HTTP/WS 路由、CORS、D1 目录合并与带有限重试的 DO 撤销 RPC                                                                                |
| `services/account-worker/src/signal/pair-crypto.mjs`            | WebCrypto ECDH P-256 + HKDF-SHA256 + AES-256-GCM 加解密工具（与现有 Desktop/Web/Mobile 配对算法逐字节兼容）                                             |
| `services/account-worker/src/signal/local-signal-runtime.mjs`   | 本地 Hibernation DO 仿真运行时（含红线拦截、2048B attachment 限制、自动回复保活、冷驱逐重启、RPC 故障注入与请求/D1/DO 计数）                            |
| `services/account-worker/src/signal/signal-prototype.test.mjs`  | 聚焦单元测试套件（红线、令牌隔离、跨账号隔离、乱序断连、休眠恢复、混合配对、撤销与补偿）                                                                |
| `services/account-worker/src/signal/simulate-three-clients.mjs` | 三端模拟验证脚本（1 台官方中转电脑 + 1 台自建/Tailscale 电脑 + 1 部手机）与额度指标观测                                                                 |

---

## 2. 三类凭据严格隔离

| 凭据          | `aud`                | `scope`        | 典型 TTL       | 允许访问范围                                                                                                                                                  |
| ------------- | -------------------- | -------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessToken` | `codexhost-account`  | `account sync` | 15 分钟        | 账号信息、云同步、设备管理、签发 `relayToken` / `signalToken`（不可直连 `/v1/signal/ws`）                                                                     |
| `relayToken`  | `codexhost-relay-v2` | —              | 1 小时         | 仅官方 Relay v2 离线验签与 `u:<userId>` 额度归属（不可签发或访问 `/v1/signal/*`）                                                                             |
| `signalToken` | `codexhost-signal`   | `signal`       | 1 小时（可配） | 仅 `/v1/signal/ws`、`/v1/signal/devices`、`/v1/signal/directory`、`/v1/signal/reconcile`（不可访问 `/v1/me`、`/v1/sync/*`、`/v1/devices`、`/v1/relay-token`） |

`signalToken` 载荷固定绑定：

```json
{
  "iss": "https://account.chost.dev",
  "aud": "codexhost-signal",
  "sub": "<userId>",
  "sid": "<sessionId>",
  "did": "<deviceId>",
  "scope": "signal",
  "jti": "sig_<16hex>",
  "iat": 1766600000,
  "exp": 1766603600
}
```

浏览器端连接 `/v1/signal/ws` 必须同时携带 `Sec-WebSocket-Protocol: codexhost-signal-v1, codexhost-sig.<jwt>`，服务端响应头仅回显非机密子协议 `codexhost-signal-v1`；若缺少 `codexhost-signal-v1` 直接返回 `400 missing_signal_subprotocol`（严禁任何情况下回显含 JWT 的子协议字符串）；任何 `?token=` 或 `?signalToken=` 查询参数直接返回 `400 token_in_query_forbidden`。

---

## 3. HTTP 与 WebSocket 协议契约

### 3.1 HTTP 接口（`/v1/signal/*`）

| 路径                        | 认证                             | 说明                                                                                                                                                                            |
| --------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/signal/token`     | Bearer `accessToken`             | 请求 `{ deviceId }`，经 D1 校验会话未撤销后签发 `signalToken`，同时返回 `signalUrl`、`keepaliveIntervalMs`（60s）、`onlineTimeoutMs`（150s）、`directoryRenewIntervalMs`（24h） |
| `GET /v1/signal/ws`         | Bearer / WS 子协议 `signalToken` | Worker 校验签名与 D1 活跃会话后，通过内部 binding 转发至 `SIGNAL_HUB.idFromName("user:" + sub)` 完成 101 升级                                                                   |
| `GET /v1/signal/devices`    | Bearer `signalToken`             | 读取 DO 实时在线设备（触发惰性判活与 D1 对账），并合入 D1 `account_devices` 近 30 天离线名录；D1 行固定标记 `signalOnline: false`，绝不覆盖 DO 实时在线状态                     |
| `PUT /v1/signal/directory`  | Bearer `signalToken`             | 低频 Host 名录续期（启动/属性变更/每 24h），强校验 `body.deviceId === claims.did` 且仅允许 `clientRole === "host"`（`client` 返回 `400 directory_host_only`）                   |
| `POST /v1/signal/reconcile` | Bearer `signalToken`             | 显式触发当前账号 DO 活跃连接与 D1 会话状态对账，踢除残留已撤销连接                                                                                                              |

### 3.2 三轴设备状态表达

每个设备视图明确拆分三条独立维度，不再混用「在线」与「可远程访问」：

1. `signalOnline`（`boolean`）：信令通道实时在线（仅由 DO 活跃 WS + 惰性保活窗口 `<= 150s` 决定）。
2. `remoteAccessEnabled`（`boolean`）：设备本地是否开启远程访问；为 `false` 时强制 `reachability = "none"`、`transportKinds = []`，并拒绝作为配对目标（`target_remote_access_disabled`）。
3. `reachability`（`"global" | "tailscale" | "lan" | "none"`）与 `transportKinds`（`["official_relay", "self_hosted_relay", "tailscale", "lan", "direct"]`）：声明非敏感接入能力；实际连接地址、访问 Token、自建 Relay URL 与 Pin 仅在 E2EE 加密配对载荷中端到端传递。

### 3.3 WebSocket 消息与 Hibernation 约束

- **Hibernation 红线**：`UserSignalDO` 强制使用 `ctx.acceptWebSocket(server, tags)`、`ws.serializeAttachment()` / `ws.deserializeAttachment()` 与 `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))`；严禁 `ws.accept()`、`ws.addEventListener()`、`setInterval`、`setTimeout`，跨唤醒不依赖内存态。
- **惰性判活**：客户端每 60s 发送文本帧 `"ping"`，CF 边缘直接回复 `"pong"` 不唤醒 DO；DO 在查询或配对时通过 `Math.max(attachment.lastSeenAt, ctx.getWebSocketAutoResponseTimestamp(ws))` 惰性判定 150s 超时并清理静默死连接（`4408 keepalive_timeout`）。
- **连接代次 `connEpoch`**：DO SQLite 表 `device_epochs` 为每个 `deviceId` 单调递增 `connEpoch`。同设备重连立即踢除旧连接（`4409 replaced_by_newer_connection`）；旧连接若迟到触发 `webSocketClose` 或残余消息，因 `attachment.connEpoch < currentEpoch` 直接丢弃，绝不覆盖新连接在线状态或广播误离线。
- **E2EE 配对消息**：`pair_request` → `pair_response` → `pair_finalize`（及 `pair_cancel` / `pair_aborted`）。DO SQLite `pair_sessions` 仅存路由元信息与 `connEpoch`，**不存任何密文或凭据**；`pair_finalize` 仅在目标在线、D1 鉴权有效且成功投递后才返回 `pair_finalized`，否则明确返回 `pair_error`（`target_offline` / `target_revoked` / `target_unreachable`）。
- **在线凭据续期**：长连接可在过期前发送 `{ type: "auth_refresh", signalToken }` 原位刷新 `tokenExpSec` 而不断链；过期未续期连接在下次消息或查询时被惰性断开（`4401 token_expired`）。

---

## 4. 主动撤销闭环与 RPC 失败补偿

1. **D1 权威源 + 独立设备归属表 + 内部 binding 主动踢线**：
   - 原型在 D1 中通过 `db.prepare(...).run()`（避免 CF D1 `db.exec()` 按换行拆分多行 DDL 报 `incomplete input`）懒建独立于可删除展示名录 `account_devices` 的权威归属高水位表 `signal_device_ownership(user_id, device_id, owner_session_id, owner_created_at, owner_rowid, revoked_at, updated_at)`：撤销设备时仅标记 `revoked_at` 而不删除高水位记录（仅用户销号时级联清理），彻底避免目录删除后旧会话重新登记复活。
   - `POST /v1/signal/token`、`GET /v1/signal/ws`、`PUT /v1/signal/directory`、DO `register/update_profile`、`checkSessionActiveInD1` 以及原型入口拦截的旧版 `PUT /v1/devices/heartbeat`（含 `?dir=1`）与旧版自清理退出 `DELETE /v1/devices/:deviceId` 全部统一执行归属校验：被取代的旧会话通过任何新旧路径均返回 `409 device_session_superseded`，绝不误踢或锁死新登录会话；远程主动踢设备仍统一走 `POST /v1/devices/:deviceId/revoke`。
   - 既有撤销入口落库 D1 后，通过内部 `SIGNAL_HUB` binding 调用 `/internal/revoke`（最多 2 次重试，每次重新调用 `SIGNAL_HUB.get(id)` 获取新 stub，严禁复用抛错后的损坏 stub）。
2. **会话级撤销与设备级撤销严格隔离**：`scope: "session"` 仅写 `session` 墓碑并只踢匹配 `sessionId` 的连接与在途配对，绝不写 `device` 墓碑、绝不误伤同设备重新登录后的新会话。
3. **RPC 失败三层补偿**：即使 DO `/internal/revoke` 全部失败，D1 撤销响应不受影响，且由三层防线兜底：
   - **重连/查询网关层**：所有 `/v1/signal/ws` 与 `/v1/signal/*` 必先核对 D1 `users.disabled_at` 与 `refresh_sessions.revoked_at`，命中即拒绝并向 DO 发起严格限定对应作用域的补偿踢线；
   - **配对与活动检查层**：`UserSignalDO` 处理任何 `pair_request` / `pair_response` / `pair_finalize`（及非保活消息每 5 分钟）时直查 `this.env.DB`，命中已撤销会话立即断开残留连接并拒绝配对；
   - **显式对账接口**：`/v1/signal/reconcile` 与 `/v1/signal/devices` 对 DO 活跃连接执行 D1 对账清理，并结合 DO `device_roles` 与平台推断保留离线设备角色。
4. **撤销后重新登录不自锁**：`device` / `user` 墓碑基于 `sessionCreatedAt <= revokedAt` 判定，`session` 墓碑精确匹配旧 `sessionId`，因此同一台设备后续重新登录获取新 `sessionId` 后可立即恢复上线。

---

## 5. 验证边界划分（本地已验证 vs 必须上 CF 验证）

### 5.1 本地已验证项（PR 1 可重复自动化执行）

- 源码静态扫描 + 运行时拦截：锁死 `UserSignalDO` 零 `ws.accept()`、零 `setInterval`/`setTimeout`、零 `addEventListener`，attachment 严控 `<= 2048B`。
- 三类令牌严格隔离、禁止 URL 传参、`Sec-WebSocket-Protocol` 不回显 JWT。
- 跨账号 DO 分片与 `do_meta.owner_user_id` 强校验隔离。
- 同设备重连 `connEpoch` 递增、重复连接 `4409` 顶号、旧连接乱序迟到 `close` 不误离线。
- DO 冷驱逐重启后从 attachment + SQLite 无损恢复；10 分钟 3 端 60s 保活 30 次 `"ping"` 触发 **0 次 DO 唤醒、0 次 D1 读写**；静默超时连接 > 150s 惰性清理（`4408`）。
- 三轴状态独立表达 + D1 名录不覆盖实时离线状态。
- 官方中转电脑 + 自建/Tailscale 电脑 + 手机真实 WebCrypto ECDH P-256 + HKDF-SHA256 + AES-256-GCM 混合配对，验证自建配置保持 `trustDomain: "self-hosted"` 且 DO SQLite 零密文留存。
- 主动撤销、在途配对中止、注入 DO RPC 全部失败后的三层补偿、令牌原位刷新与过期踢线、撤销后同设备重新登录。
- 既有生产入口 `services/account-worker/src/index.mjs` 与 25 项基线单测零回归。

### 5.2 必须上 Cloudflare 隔离环境才能验证的项目（由 CF 运维负责部署后实测）

- **真实边缘 Hibernation 账单与零唤醒确认**：在真实 CF Free Plan 观测 `setWebSocketAutoResponse("ping" -> "pong")` 的边缘自动回复是否真正不计入 DO 唤醒请求数与 Duration 账单，以及 `ctx.getWebSocketAutoResponseTimestamp(ws)` 在真实冷休眠后的返回值精度。
- **CF Free Plan 真实并发容量与限额压测**：实测每日 100k Worker 请求与 SQLite DO 读写行数在 800–3,000 台在线设备规模下的真实消耗曲线与 70% 预警水位。
- **真实网络栈与边缘路由验证**：`signal.chost.dev` 自定义域名 TLS/WSS 升级、WAF 规则放行、跨运营商/弱网/移动蜂窝切网下真实 TCP 半开连接检测与重连延迟。
- **真实多实例 D1 读写延迟与一致性的端到端延迟**：跨区域边缘节点访问 D1 校验会话与 DO SQLite 写入的 P95 延迟。

---

## 6. Phase 2 落地内容（PR 2：凭据生命周期拆分、D1 正式迁移、批量查询与 Desktop 灰度接入）

| 能力项                                           | 实现位置                                                                                                    | 核心收益与边界                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **D1 正式迁移**                                  | `services/account-worker/migrations/0007_signal_device_ownership.sql`                                       | 正式落地 `signal_device_ownership` 表与 `(user_id, owner_session_id)` 索引，含 `ON DELETE CASCADE` 外键约束                                                                                                                                                                                                                                                                                            |
| **DO 批量 D1 对账查询**                          | `services/account-worker/src/signal/auth.mjs`（`checkSessionsActiveBatchInD1`）、`user-signal-do.mjs`       | 将 `_reconcileActiveSocketsWithD1` 从 $N$ 次串行 D1 查询折叠为 **1 次 `db.batch`**（3 条索引查询，≤64 设备常数级往返）                                                                                                                                                                                                                                                                                 |
| **三类凭据生命周期拆分**                         | `packages/web-server/src/account-client.ts`、`account-rpc.ts`、`main.ts`                                    | `accessToken`（15m）彻底改为**纯按需刷新**（消除闲置桌面端每 10 分钟、每日 ~144 次 D1 写入）；`relayToken`（1h）仅在官方中转活跃时按 1h 周期独立续期（优先零 D1 写 `POST /v1/relay-token`）；新增独立 `mintSignalToken`                                                                                                                                                                                |
| **Desktop 统一信令客户端（灰度门禁默认关闭）**   | `packages/web-server/src/signal-account-client.ts`、`signal-pairing-bridge.ts`、`account-device-pairing.ts` | 统一覆盖官方中转、自建中转、Tailscale、局域网与本地模式；60s 自动回复保活 + 150s 超时重连 + 原位 `auth_refresh` 退避重试与过期自愈重连 + `Retry-After` / 15m 退避上限 + `autoPair=false` 严格拒绝 + 24h 低频名录续期 + 完整接入 `listDevices()` / `pairStart()` 双向 E2EE 配对（自建保持 `trustDomain: "self-hosted"`）；通过 `enableSignalChannel` 灰度开关控制（默认 `false`，**暂不切换生产流量**） |
| **运行期零 DDL、12h 有效期上限与服务端一键回滚** | `services/account-worker/src/signal/{constants,auth,user-signal-do,routes}.mjs`                             | 移除热路径运行期 D1 建表（依赖 `0007` 幂等重建外键级联迁移，`d1DdlCalls=0`）；`MAX_SIGNAL_TOKEN_TTL_SEC` 开放至 12h（默认仍为 1h），DO 撤销墓碑同步延长至 13h；新增服务端 `SIGNAL_ENABLED=false` 与 `SIGNAL_ALLOWLIST_USER_IDS` 纯服务端灰度/一键回滚开关（返回 `503 signal_disabled` + `Retry-After: 900`，在线连接在 `auth_refresh` 时以 `4410` 平滑断开）                                           |

### 6.1 官服与自建桌面端 24 小时全天模拟验收基准（单台电脑，60s 自动保活 + DO 冷驱逐）

| 场景                               | Worker 请求 | `/v1/auth/refresh` | `/v1/signal/token` | D1 读（语句） | D1 写（语句） | D1 估算计费写入行（~3 行/refresh） | D1 DDL | DO 唤醒 | 自动保活 Ping |
| ---------------------------------- | ----------: | -----------------: | -----------------: | ------------: | ------------: | ---------------------------------: | -----: | ------: | ------------: |
| 自建 / LAN / Tailscale（默认 1h）  |          56 |                 27 |                 27 |           278 |            30 |                             ~84–90 |      0 |      28 |         1,440 |
| 自建 / LAN / Tailscale（配置 12h） |           8 |                  3 |                  3 |            38 |             6 |                             ~12–15 |      0 |       4 |         1,440 |
| 官方中转 v2（默认 1h，25m 错峰）   |          56 |                 28 |                 26 |           276 |            31 |                             ~87–93 |      0 |      27 |         1,415 |
| 官方中转 v2（配置 12h，25m 错峰）  |          32 |                 28 |                  2 |           132 |            31 |                             ~87–93 |      0 |       3 |         1,415 |

> 说明：上表明确区分 **SQL 写入语句数** 与 **Cloudflare D1 实际计费写入行数**（每次 `/v1/auth/refresh` 更新 `refresh_sessions` 主表行及 2 个二级索引，按 CF D1 计费口径约计 **3 行写入**；名录与归属 upsert 按 1–2 行估算）。

## Phase 3 多端统一接入摘要（Web / iOS / Android）

- **默认不切生产流量**：Web（`AccountPairClient`）、iOS（`AccountAPIClient`）、Android（`AccountApiClient`）统一提供 `enableSignalChannel` 开关（默认 `false`），在灰度放量前对现有生产行为零改动。
- **独立信令令牌与统一 15 分钟退避**：三端均以 `clientRole: "client"` 向 `POST /v1/signal/token` 申请隔离 `signalToken`，仅用于 `/v1/signal/devices` 与 `/v1/signal/ws`；收到 `503 signal_disabled`、`429`、`Retry-After` 或 WS 关闭码 `4410` 时，即使本地仍有缓存令牌也会在冷却期内静默跳过所有 `/v1/signal/*` 请求并无缝回退旧接口，且 503 绝不触发退出登录。
- **权威在线状态与旧版兼容**：合并 `GET /v1/signal/devices` 与官方 Relay v2 `/v2/account/hosts` 时，对 `signalManaged = true` 设备以 `signalOnline` 为唯一权威（断连即离线，不被陈旧 Relay/D1 覆盖）；对 `signalManaged = false` 的旧版桌面端继续保留 Relay v2 兼容。
- **跨网络 1-RTT E2EE 配对**：启用后对 `supportsSignalPair = true` 的在线电脑优先走 DO WebSocket（Web 使用 `Sec-WebSocket-Protocol: codexhost-signal-v1, codexhost-sig.<token>`，iOS/Android 使用 `Authorization: Bearer <token>`），复用既有 ECDH P-256 + HKDF-SHA256 + AES-256-GCM 密文信封并在解密后发送 `pair_finalize { initiatorShareUnavailable: true }`；自建中转的 `relayUrl` 与 `trustDomain: "self-hosted"` 完整保留，绝不自动导流到官方中转；主机返回 `rejected`/`suppressed` 时直接终止不回退。
- **本地缓存优先与弱网恢复**：三端均按 `userId` 缓存最近一次非敏感设备目录并在登出/会话失效时立即清空；弱网或账号服瞬时故障时保留已缓存设备列表，已配对电脑（Web/iOS/Android）始终保持本地凭据直连能力。
