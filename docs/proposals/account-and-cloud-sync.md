# CodexHost 轻量账号体系与基础配置云同步方案

> 状态：**实施方案（Phase 1 + Phase 2a 并行落地）**

## 1. 产品定位与核心原则

1. **登录完全可选**：不登录照样完整使用全部本地功能、全部 Harness、自建中转及官方游客档中转。
2. **远程连接零破坏**：100% 保留永久不变的官方链接 `https://app.chost.dev/#2.<64c>` 与多节点全挂靠机制；不做双端核对码弹窗，不破坏「拿到链接即开网页」体验。
3. **隐私边界**：云端绝不存储明文聊天记录、本地代码、AI Provider API Key 或电脑连接密钥（E2EE PSK）。同步范围仅限非机密基础配置（自定义角色 Roles + 头像、白名单界面偏好、可选纯文本 Skill）。
4. **零密码 / 零发信 / 近零运维成本**：纯 OAuth 登录（GitHub + Apple + Google，无头 CLI/VPS 走 RFC 8628 Device Code），服务端复用 Cloudflare Workers + D1 + R2（`account.chost.dev`），直接承载登录页、设备确认页与账号注销页，不耦合静态营销官网 `codexhost-website`。
5. **平滑留口子不过度设计**：仅在用户表与令牌内预留 `tier`（默认 `"free"`），客户端同步层收口在 4 方法 `SyncStorageBackend` 接口后，后续扩展用户自带 CF R2（Phase 2b）、Artifact 一键发网页与商业化（Phase 3）零返工。

---

## 2. 总体架构

```mermaid
flowchart LR
  subgraph Client["Desktop / Web / CLI / Mobile"]
    UI["Web UI (账号与同步设置)"]
    WS["web-server (AccountClient + SyncEngine)"]
  end

  subgraph CF["Cloudflare: account.chost.dev"]
    AW["services/account-worker (Workers)"]
    D1["Cloudflare D1 (users / oauth / sessions / device_codes / sync_metadata)"]
    R2["Cloudflare R2 (users/{userId}/v1/*)"]
    AW --> D1
    AW --> R2
  end

  subgraph Relay["Relay v2 Go Fleet (ws / hk-1 / jp-1)"]
    RV2["services/relay-v2 (Ed25519 离线验签 + 双轨限流)"]
  end

  UI -- "RPC: codexhost/account/*, codexhost/sync/*" --> WS
  WS -- "OAuth / Device Code / /v1/relay-token / /v1/sync/*" --> AW
  WS -- "/v2/host RegisterMessage.relayToken & refresh_auth" --> RV2
  RV2 -. "仅启动加载公钥, 零在线依赖" .-> AW
```

---

## 3. 统一接口契约（并行开发单一事实来源）

### 3.1 `services/account-worker/`（Cloudflare Workers + D1 + R2）

#### D1 Schema（`migrations/0001_init.sql`）
- `users (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, avatar_url TEXT, email TEXT, tier TEXT NOT NULL DEFAULT 'free', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
- `oauth_identities (provider TEXT NOT NULL, provider_sub TEXT NOT NULL, user_id TEXT NOT NULL, email TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (provider, provider_sub))`
- `refresh_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, client_kind TEXT NOT NULL, client_name TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL)`
- `device_codes (device_code_hash TEXT PRIMARY KEY, user_code TEXT NOT NULL UNIQUE, client_kind TEXT NOT NULL, client_name TEXT NOT NULL, status TEXT NOT NULL, user_id TEXT, expires_at INTEGER NOT NULL, interval_sec INTEGER NOT NULL, created_at INTEGER NOT NULL)`
- `sync_metadata (user_id TEXT NOT NULL, object_key TEXT NOT NULL, etag TEXT NOT NULL, size_bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, object_key))`

#### 托管页面（Worker 直接渲染，中英双语 + 亮暗色自适应）
- `GET /login`：提供 GitHub / Apple / Google 登录按钮；当 `ALLOW_DEV_AUTH=true`（仅本地/隔离测试环境）时提供受控测试登录入口以支持端到端真实浏览器自动化验证。
- `GET /auth/{github,apple,google}/start` 与 `GET|POST /auth/{github,apple,google}/callback`（Apple 支持 `form_post`）。
- `GET /device` 与 `POST /device/approve`：RFC 8628 设备码浏览器确认页。
- `GET /account`：账号信息、已绑定登录方式、同步空间用量与**应用内注销账号**确认操作（满足 App Store 5.1.1(v)）。

#### JSON API
| 路径 | 认证 | 请求 / 响应契约 |
| --- | --- | --- |
| `GET /health` | 无 | `{ ok: true, service: "codexhost-account", version }` |
| `GET /.well-known/jwks.json` | 无 | `{ keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid, x }] }` |
| `POST /v1/device/start` | 无 | 请求 `{ clientKind, clientName }` → `{ deviceCode, userCode, verificationUri, verificationUriComplete, expiresIn, interval }` |
| `POST /v1/device/poll` | 无 | 请求 `{ deviceCode }` → `{ status: "pending" \| "slow_down" \| "expired" \| "denied" \| "approved", accessToken?, refreshToken?, relayToken?, user? }` |
| `POST /v1/auth/refresh` | 无 | 请求 `{ refreshToken }` → 轮换并签发 `{ accessToken, refreshToken, relayToken, user }`（重放旧 refreshToken 立即吊销该会话） |
| `POST /v1/auth/logout` | 无/Bearer | 请求 `{ refreshToken? }` → 吊销对应会话 |
| `GET /v1/me` | Bearer `accessToken` | `{ user: { id, displayName, avatarUrl, email, tier, providers }, syncUsage: { usedBytes, quotaBytes } }` |
| `DELETE /v1/me` | Bearer `accessToken` | 级联删除 D1 全部用户记录与 R2 `users/<userId>/*` 全部对象，返回 `{ deleted: true }` |
| `POST /v1/relay-token` | Bearer `accessToken` | 返回 `{ relayToken, expiresAt }` |
| `GET /v1/sync/list` | Bearer `accessToken` | `{ objects: [{ key, etag, sizeBytes, updatedAt }], usedBytes, quotaBytes }` |
| `GET /v1/sync/object?key=<k>` | Bearer `accessToken` | 返回对象原始内容、`ETag`、`Content-Type`；支持 `If-None-Match` 返回 `304` |
| `PUT /v1/sync/object?key=<k>` | Bearer `accessToken` | 支持 `If-Match`（冲突返回 `412`）；校验 Key 白名单与单用户存储上限（默认免费 `20 MB`），返回 `{ key, etag, sizeBytes, updatedAt }` |
| `DELETE /v1/sync/object?key=<k>` | Bearer `accessToken` | 删除对象并更新 `sync_metadata`，返回 `{ deleted: true }` |

**同步对象 Key 白名单**（严格校验，防路径穿越）：
- `v1/roles.json`
- `v1/preferences.json`
- `v1/skills.json`
- `v1/avatars/<64位小写hex sha256>.(png|jpg|jpeg|webp)`

---

### 3.2 Ed25519 `relayToken` 与 Relay v2 双轨配额（`services/relay-v2/`）

#### JWT 规范（紧凑 JWS，`header.payload.signature`）
- Header: `{ "alg": "EdDSA", "typ": "JWT", "kid": "<key-id>" }`
- Payload:
  ```json
  {
    "iss": "https://account.chost.dev",
    "aud": "codexhost-relay-v2",
    "sub": "<userId>",
    "tier": "free",
    "iat": 1766600000,
    "exp": 1766603600
  }
  ```
  可选数值覆盖字段：`dailyQuotaBytes?: number`、`rateBytesPerSec?: number`（仅当 `> 0` 时覆盖节点默认档位值）。

#### Relay v2 传输与双轨计费规则
- **Host 注册携带**：`/v2/host` 的 `RegisterMessage` 增加可选 `relayToken?: string`；运行中支持轻量控制帧 `{ "type": "refresh_auth", "relayToken": "<jwt-or-empty>" }` 在线更新或登出清空，不中断现有连接。
- **Client 连接携带**：`/v2/connect/{hostId}` 支持可选 `Authorization: Bearer <jwt>` 或浏览器 WebSocket 子协议 `Sec-WebSocket-Protocol: codexhost-rt.<jwt>`（仅在客户端发送时回显匹配的子协议）。
- **容错原则**：若 `relayToken` 过期、签名无效或节点未配置公钥，不阻断连接，直接按匿名/未登录回退，确保老版本与弱网场景 100% 可用。
- **双轨主体（`quotaSubject`）判定优先级**：
  1. Host 已验证登录 → `"u:" + hostSession.userID`（适用账号日限额 `--account-daily-quota` / `Policy.AccountDailyQuotaBytes`）；
  2. Host 未登录、Client 已验证登录 → `"u:" + clientClaims.UserID`；
  3. 双方均未登录 → `"h:" + hostID`（适用现有单机日限额 `--daily-quota` / `Policy.DailyQuotaBytes`）。
- **Web Shell 超额温和提示**：平时绝不展示任何中转限额数字或用量条；仅当真正收到 `4429 daily_quota_exceeded` 时，在 `services/relay-v2/web-shell/boot.js` 展示不带具体数字的温和提示（提示明天自动恢复，可登录账号或切换局域网/自建中转继续使用）。

---

### 3.3 本地账号服务与可插拔同步引擎（`packages/shared-contracts/` + `packages/web-server/`）

#### 共享契约与 RPC 方法（`packages/shared-contracts/src/account.ts`）
- `codexhost/account/status` → `{ configured, serviceUrl, state: "signed-out" | "signing-in" | "signed-in", user?, pendingDeviceCode?, lastError? }`
- `codexhost/account/loginStart` → 启动 Device Code（同时返回可直接点击打开的 `verificationUriComplete`、`userCode` 与 `expiresAt`），后台自动轮询直到完成或取消
- `codexhost/account/loginCancel` → 取消进行中的登录轮询
- `codexhost/account/logout` → 吊销远端 session、清除本地 `account-session-v1.json`、通知官方 Relay v2 清除 `relayToken`
- `codexhost/account/delete` → 调用 `DELETE /v1/me` 并清理本地会话
- `codexhost/sync/status` → `{ enabled, backend: "official", domains: { roles, preferences, skills }, syncing, lastSyncedAt, lastError, usage?: { usedBytes, quotaBytes } }`
- `codexhost/sync/setConfig` → 开关同步及子域（`roles` / `preferences` / `skills`）
- `codexhost/sync/runNow` → 立即触发一次双向增量同步并返回最新 `SyncStatus`

#### 本地存储与安全边界
- 凭据持久化：`<codexhost-data-dir>/account-session-v1.json`（`0600` 权限，仅存 `serviceUrl`、`refreshToken`、缓存的 `user` 与 `syncConfig`），永不进入同步内容。
- 服务地址默认 `https://account.chost.dev`，支持通过持久化配置或测试环境覆盖（如本地隔离实测指向 `http://127.0.0.1:<port>`）。
- **官方中转严格隔离**：`relayToken` 仅发往官方中转节点，绝不发往用户自建中转。

#### 可插拔同步存储抽象（为 Phase 2b 自接 CF R2 零返工铺路）
```ts
export interface SyncStorageBackend {
  list(signal?: AbortSignal): Promise<{ objects: SyncObjectMeta[]; usedBytes: number; quotaBytes: number }>;
  get(key: string, ifNoneMatch?: string, signal?: AbortSignal): Promise<SyncGetResult>;
  put(key: string, body: Uint8Array, contentType: string, ifMatch?: string, signal?: AbortSignal): Promise<SyncObjectMeta>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
}
```
- **Phase 2a**：实现 `OfficialCloudSyncStorage`（调用 `account.chost.dev/v1/sync/*`）；同步域包含：
  1. `roles`：读取/合并 `<data-dir>/roles/*.md`（含自定义头像 `<data-dir>/role-avatars/*`，按 SHA-256 去重上传到 `v1/avatars/<hash>.<ext>`）；
  2. `preferences`：仅同步白名单非敏感 UI 偏好（如语言、外观/主题、侧边栏导航顺序等），绝不打包路径、token、API Key；
  3. `skills`：默认关闭（可勾选），仅同步纯文本自定义 `SKILL.md` 摘要（严格体积上限，不同步可执行脚本/二进制）。
- **Phase 2b（后续直接挂接）**：新增 `UserR2SyncStorage`（S3 SigV4 直连用户自建 CF R2），核心 `SyncEngine` 零修改。

---

### 3.4 Web UI 账号与同步设置（`apps/web-ui/`）

- 在设置中心新增 **「账号与同步 / Account & Sync」** 标签页（`en.json` + `zh.json` 同步补齐，遵循 `DESIGN.md`）：
  - **未登录态**：说明登录完全可选、本地功能永不限制、绝不上传聊天记录/代码/API Key；提供一键登录按钮（触发 `codexhost/account/loginStart`，展示可直接点开的浏览器授权链接与 8 位设备码，登录完成后自动刷新状态）。
  - **已登录态**：展示头像、名称、已绑定登录方式、登出按钮，以及带二次确认的 **「注销账号」** 入口。
  - **基础配置同步卡片**：开启/关闭开关、三项域勾选（自定义角色与头像 / 偏好设置 / 纯文本 Skill）、立即同步按钮、最近同步时间、云端配置空间用量（仅显示配置同步存储，**绝不显示中转流量限额或进度条**），并预留「自带 Cloudflare R2 存储（即将支持）」入口说明。

---

## 4. 并行实施与验收拆解

| 工作流 | 分支 / Worktree | 独占目录范围 | 负责 Agent |
| --- | --- | --- | --- |
| **WS1: Account Worker** | `feat/account-worker` | `services/account-worker/**` | `pi`（后端 + 托管页面 + 单测） |
| **WS2: Relay v2 双轨配额** | `feat/relay-v2-account-quota` | `services/relay-v2/**` | `pi`（Go 离线验签 + 双轨限流 + Web Shell 超额文案） |
| **WS3: Web Server 账号与同步引擎** | `feat/web-server-account-sync` | `packages/shared-contracts/src/account*.ts`, `packages/web-server/src/account*.ts`, `packages/web-server/src/sync*.ts` 及接线 | `pi`（本地账号客户端 + `SyncStorageBackend` + Official R2 同步） |
| **WS4: Web UI 账号与同步界面** | `feat/web-ui-account-sync` | `apps/web-ui/packages/client/ui-codexhost/**`（新设置页 + 侧边栏入口 + `en.json`/`zh.json`） | `antigravity`（前端 UI 与视觉） |
| **WS5: 真实浏览器全链路模拟实测** | 集成验收分支 | 启动本地 `account-worker` + Go `relay-v2` + 隔离 `web-server`/`web-ui`，使用 `codexhost browser` 真实点击验证 | `antigravity`（真实浏览器点击 + 双端同步 + 截图验收） |

---

## 九、Phase 3：同账号设备发现与免确认自动双向互联（无感知 E2EE）

### 1. 目标与边界

- **登录即自动互联（零弹窗、零手动确认）**：登录同一 CodexHost 账号的在线电脑（含家里电脑、公司电脑、无桌面远程 VPS）自动在 `account.chost.dev` 注册非敏感在线状态（`deviceId = localNodeId`、电脑名、OS、版本、`shareable`），一旦发现同一账号下有尚未互联的在线设备，**自动发起并在目标端自动完成双向互联**，无需对方屏幕前有人点击确认。
- **防重复与尊重用户移除**：两台设备间由 `deviceId` 字典序较小的一端自动发起（避免双向竞态重复建单），支持失败指数退避；若用户在某台电脑上主动删除了已互联的远程主机，该设备会被加入本地静默列表不再自动重连，随时可在「同账号设备」卡片点「立即互联」重新连上。
- **链接变更自动无感续连**：设备心跳携带非明文分享指纹 `shareFingerprint`（`sha256(origin + "\0" + token)` 前 16 位）与可达性标记 `reachability`（`global` / `lan` / `none`）。已互联设备切换官方↔自建中转、变更公网地址或重置访问 Token 后，自动重新走一次无感知 ECDH 交换并在验证 `nodeId` 后**原位更新连接**（保留原 `peerId`、名称、颜色与历史远程会话）。
- **远程下线与局域网提示**：每台设备绑定其登录会话 `session_id`，可在任意同账号设备的「⋯」菜单一键「下线并移除设备」（`POST /v1/devices/:deviceId/revoke` 立即吊销该设备会话并清除记录）；仅局域网可达的设备给出简洁「仅局域网」标识与跨网开启中转提示。
- **改完角色防抖自动同步**：开启配置云同步后，本地修改自定义角色或头像将在约 5 秒防抖后自动后台同步，减少手动点击。
- **无感知零信任 E2EE 交换**：自动互联在后台依然通过内存一次性 **ECDH P-256 + HKDF-SHA256 + AES-256-GCM** 加密交换双方 `PeerShare`，`account.chost.dev` 的 D1 数据库**绝不存储**明文 `origin`、`token`、`PSK` 或 `relay_key`，双向互联完成即刻删除配对记录。
- **低开销后台运行**：有活跃前端连接时每 3 秒检查入站配对请求（秒级连通），无浏览器连接（如远程 VPS）仍通过 60 秒低频心跳响应中的 `incomingRequests` 自动完成无人值守互联。
- **现有能力 100% 保留**：官方永久固定链接 / 扫码、手动添加远程电脑、自建 Relay 与 SSH 互联完全不受影响。

### 2. D1 数据模型（`services/account-worker/migrations/0002_device_pairing.sql`）

- `account_devices(user_id, device_id, name, platform, app_version, relay_host_id, shareable, last_seen_at, updated_at)`：主键 `(user_id, device_id)`，`user_id` 外键 `ON DELETE CASCADE`；`online = nowMs - last_seen_at <= 150_000`。
- `device_pair_requests(id, user_id, from_device_id, from_name, from_platform, to_device_id, status, initiator_pub_key, responder_pub_key, responder_ciphertext, initiator_ciphertext, initiator_share_unavailable, created_at, updated_at, expires_at)`：`user_id` 外键 `ON DELETE CASCADE`；状态流转 `pending -> verifying -> approved -> completed`（或 `rejected` / 180 秒后过期）。

### 3. `account.chost.dev` 设备发现与配对接口（均需 `Bearer <accessToken>`）

| 方法与路径 | 说明 |
| --- | --- |
| `PUT /v1/devices/heartbeat` | 上报本机非敏感在线状态，顺带返回当前发往本机的活跃 `incomingRequests` |
| `GET /v1/devices` | 列出当前账号下设备及 `online` 状态（忽略 30 天未活跃设备） |
| `DELETE /v1/devices/:deviceId` | 退出登录或下线时移除本机记录并取消其未完成配对请求 |
| `POST /v1/devices/pair-requests` | 发起配对（同账号校验、禁止自连、提交 `initiatorPubKey`，TTL 180 秒） |
| `GET /v1/devices/pair-requests/incoming?deviceId=...` | 拉取发往指定 `deviceId` 的活跃配对请求 |
| `GET /v1/devices/pair-requests/:id` | 查询单条配对请求状态（仅限同账号访问） |
| `POST /v1/devices/pair-requests/:id/hello` | 目标端提交 `responderPubKey`，状态 `pending -> verifying`，两端即可算得相同 6 位核对码 |
| `POST /v1/devices/pair-requests/:id/approve` | 用户在目标端点击同意后，上传用 `keyBtoA` 加密的 B 端 `PeerShare`（`verifying -> approved`） |
| `POST /v1/devices/pair-requests/:id/finalize` | 发起端解密并连上 B 端后，上传用 `keyAtoB` 加密的 A 端 `PeerShare`（或标记 `initiatorShareUnavailable`），同时服务端清空 `responder_ciphertext`（`approved -> completed`） |
| `POST /v1/devices/pair-requests/:id/reject` | 任一端取消或拒绝配对并立即清空密文 |
| `DELETE /v1/devices/pair-requests/:id` | 目标端完成反向连接后立即删除整条配对记录（彻底清除密文） |

### 4. 临时 ECDH + SAS + AES-256-GCM 密文规范

- 密钥协商：Web Crypto `ECDH` (`P-256`)，导出 65 字节原始未压缩公钥（base64url）。
- 派生（`HKDF-SHA256`，`salt = utf8(requestId)`）：
  - **6 位核对码**：`info = utf8("codexhost-device-pair-sas-v1:" + fromDeviceId + ":" + toDeviceId)`，取 4 字节大端无符号整数 `% 1_000_000`，格式化为 `XXX-XXX`。
  - **B→A 密钥**：`info = utf8("codexhost-device-pair-b2a-v1:" + fromDeviceId + ":" + toDeviceId)`（256-bit AES-GCM）。
  - **A→B 密钥**：`info = utf8("codexhost-device-pair-a2b-v1:" + fromDeviceId + ":" + toDeviceId)`（256-bit AES-GCM）。
- 密文信封：`base64url(iv12 || aesGcmCiphertextAndTag)`，AAD 严格绑定 `utf8(requestId + ":" + fromDeviceId + ":" + toDeviceId + ":" + ("b2a" | "a2b"))`。
- 明文载荷：`{ v: 1, origin, token, name, relayV2? }`，两端解密后直接调用 `PeerHostManager.introducePeer({ origin, token, name, relayV2, expectedNodeId })` 完成连通性验证、节点身份校验与持久化。

### 5. Web Server RPC 与前端实时事件

- `ACCOUNT_DEVICE_RPC`（定义在 `packages/shared-contracts/src/account.ts`）：
  - `codexhost/account/devices/list`
  - `codexhost/account/devices/pair-status`
  - `codexhost/account/devices/pair-start`
  - `codexhost/account/devices/pair-cancel`
  - `codexhost/account/devices/pair-approve`
  - `codexhost/account/devices/pair-reject`
- 实时推送事件：`ACCOUNT_DEVICE_PAIR_CHANGED_EVENT = "codexhost/account/device-pair-changed"`，用于在目标端全局 `shell.overlay` 立即弹出 6 位核对码确认框，无需停留在设置页。

### 6. Phase 3 并行工作流拆分

| 工作流 | 负责目录 | 核心产出 |
| --- | --- | --- |
| **WS6: Account Worker 设备发现与配对中继** | `services/account-worker/**` | `0002_device_pairing.sql`、`src/devices.mjs`、全部 `/v1/devices/*` 接口、`local-dev-server.mjs` 迁移加载与跨账号隔离/级联清理单测 |
| **WS7: Shared Contracts + Web Server 双向配对引擎** | `packages/shared-contracts/src/account.ts`、`packages/web-server/src/{device-pair-crypto,account-device-pairing,account-rpc,main}.ts` | 契约 Schema、ECDH+SAS+AES-GCM 模块、自适应心跳与双向配对编排、`PeerHostManager.introducePeer` 集成与双机单测 |
| **WS8: Web UI 同账号设备列表与全局核对码弹窗** | `apps/web-ui/packages/client/ui-codexhost/**` | `AccountDevicesCard`（接入远程电脑页与账号设置页）、全局 `shell.overlay` 入站核对码确认弹窗、双语文案与单测 |
| **WS9: 双机真实浏览器 E2E 实测** | `feat/account-and-cloud-sync` 集成后 | 双隔离实例 + 本地 Worker + `codexhost browser` 真实点击：同账号发现 → 一键互联 → 双端一致 6 位核对码 → 同意后双向连通 + 零明文留存验证 |
