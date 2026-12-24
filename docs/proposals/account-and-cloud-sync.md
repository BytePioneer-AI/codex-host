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
| **WS5: 真实浏览器全链路模拟实测** | 集成验收分支 | 启动本地 `account-worker` + Go `relay-v2` + 隔离 `web-server`/`web-ui`，使用 `ego-browser` 真实点击验证 | `antigravity`（真实浏览器点击 + 双端同步 + 截图验收） |
