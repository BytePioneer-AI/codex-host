# Meta Muse 能力清单

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | `muse-app`（界面名 Meta Muse，包 `@codexhost/adapter-muse-app`） |
| 原生接口与传输方式 | 纯 Node/TS 云端协议：HTTPS 控制面（`https://muse.ai/api/*`）+ `node:crypto` `Noise_XX_25519_AESGCM_SHA256` + Protobuf 分片 HTTP-over-Noise + WSS 网关（`wss://hatch.metaaivm.com/v1/noise`，支持环境变量 HTTP CONNECT 代理与 `daemon`/`sentinel`/`vault`/`authd`/`ssh_access` 路由复用） |
| 已验证的原生版本 | 2026-12-30 线上真实 `muse.ai` 云端网关 + 本地 Mock HTTPS / 真实 `Noise_XX` Mock WSS 服务端全链路协议与契约验证 |
| 交付范围 | 用户插件、预装发行（基于公共 `HarnessAdapter` / `HarnessSession` / `HarnessAuthCapability` / `HarnessSessionImportCapability` 契约） |
| 最后验证 | 2026-12-30，macOS，Node 24；单测 20/20、预装插件加载 24/24、发布包校验 108/108 及独立 Web 预览实机端到端验收通过 |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json`、`assets/icon.svg` | `packages/host-runtime/test/installed-harness-plugins.test.ts`、`tests/release/host-bundle.test.mjs` | ID `muse-app` 与 Adapter、Session、Native Ref 一致，附官方矢量 SVG 图标与中英文说明 |
| A2 | 工厂 | 必做 | P0 | 支持 | `src/plugin.ts` | `installed-harness-plugins.test.ts`、`test/muse-app.test.ts` | 纯工厂零副作用，按连接独立实例 |
| A3 | 检查 | 必做 | P0 | 支持 | `src/adapter.ts`（`inspect`）、`src/control-plane.ts`、`src/local-browser-cookies.ts` | `test/muse-app.test.ts`、`test/local-browser-cookies.test.ts` | 无活跃槽位时优先尝试复用本机浏览器 Cookie（经 `/api/auth/check` + `/api/session` 验活后自动落盘），失败平滑回退 `authenticationRequired`；`purpose: "availability"` 不唤醒 VM；返回固定默认云端模型 `muse-default` |
| A4 | 创建 Session | 必做 | P0 | 支持 | `src/adapter.ts`（`open`）、`src/session.ts` | `test/muse-app.test.ts` | 仅将 `cwd` 作非执行元数据；预热不产生云端空会话；新建会话自动分配独立 UUID 旁聊（`is_thread: true`），不污染账号主聊天 |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `src/session.ts`、`src/gateway.ts` | `test/muse-app.test.ts` | 新建旁聊 `chat.stream` 收到 ack 后立即发起定向 `chat.subscribe({ session_id })` 并补拉历史；ack 后幂等防双发，断线按 `seq` 补洞 |
| A6 | 取消 | 必做 | P0 | 支持 | `src/session.ts`（`turn.cancel`） | `test/muse-app.test.ts` | 调 `chat.cancel`，10 秒内未结算则本地释放本轮；取消后可立即开启新一轮且迟到事件不污染 |
| A7 | 只读快照 | 必做 | P0 | 支持 | `src/session.ts`（`readSnapshot`）、`src/chat-projection.ts` | `test/muse-app.test.ts`、`test/protocol.test.ts` | 调 `chat.history` 解析 `result.chat_events` 投影为 `HostThreadSnapshot` |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | `src/adapter.ts`、`src/session.ts` | `test/muse-app.test.ts` | 绑定云端 `sessionId` 作为 `NativeSessionRef`，支持关闭后恢复并拉取 `chat.history` 校准 |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `src/errors.ts`、`src/session.ts`、`src/control-plane.ts` | `test/muse-app.test.ts` | 忙碌返回 `sessionBusy`；关闭/故障后返回 `invalidState`；四级风控归一化（`needs_login` 连续 2 次 401/403 才失效）；CVM 显式拦截；诊断经 `sanitizeDiagnosticTail` 脱敏 |
| A10 | 关闭 | 必做 | P0 | 支持 | `src/adapter.ts`、`src/session.ts`、`src/gateway.ts`、`src/auth.ts` | `test/muse-app.test.ts` | 幂等关闭 outputs、WS、订阅、心跳/空闲定时器及临时浏览器登录会话 |
| B1 | 切换 Model | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`、`src/session.ts` | `test/muse-app.test.ts` | 云端网关不暴露多模型切换，`catalog.models` 仅含默认项 `muse-default`，`selectModel: false`，`model.select` 返回 `unsupported` |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`、`src/session.ts` | `test/muse-app.test.ts` | 原生无 Thinking 档位切换接口，`selectThinkingOption: false` |
| B3 | 权限模式 | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`、`src/session.ts` | `test/muse-app.test.ts` | 云端空间由 Sentinel 出网审批控制，无本地权限模式 |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 不支持 | `src/adapter.ts`（`open`） | `test/muse-app.test.ts` | 云端空间无法跳过 Sentinel 审批策略，`unattended-full-access` 明确返回 `unsupported` |
| B5 | Fork | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`（`open`） | `test/muse-app.test.ts` | 原生网关无会话 Fork 接口，`history.fork: false` |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 不支持 | `src/adapter.ts` | `test/muse-app.test.ts` | 依赖 B5 且云端无本地 `cwd` 语义，`forkAcrossCwd: false` |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`（`open`） | `test/muse-app.test.ts` | 原生不提供会话级 rollback 接口，`rollbackLastTurn: false` |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 受限 | `src/session.ts` | `test/muse-app.test.ts` | 延迟 `delta.presentation` 媒体投影为后台 `item.background.started`；无本地 Shell / 文件改动 |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | `src/approvals.ts`、`src/session.ts` | `test/muse-app.test.ts` | 对接 `sentinel` 的 `egress.approvals` 与 `egress.approval.decide`，支持 `allowOnce` / `allowAlways` / `deny` |
| B10 | 提问 | 原生有则必做 | P0 | 不支持 | — | 原生仅通过 `sentinel` 发出出网审批，无独立结构化提问协议 | 不伪造 Question 交互 |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 不支持 | 不声明 `capabilities.subagents` | `muse.ai` 无子会话 Transcript 读取出口 | — |
| B12 | 自主 Turn | 原生有则必做 | P1 | 支持 | `src/session.ts` | `test/muse-app.test.ts` | 声明 `autonomousTurns.observe: true`，通过 `turn.autonomous.completed` 投影云端主动推送消息 |
| B13 | 会话用量 | 原生有则必做 | P1 | 不支持 | `initialUsage: null` | 原生聊天流与历史不返回精确 token 用量 | — |
| B14 | 请求级计量 | 原生有则必做 | P2 | 不支持 | 不发送 `usage.*` | 同上 | — |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | `src/adapter.ts`、`src/session.ts` | `test/muse-app.test.ts` | 支持普通可写 Thread 与群聊协作（无本地 `cwd` 副作用）；不支持 `unattended-full-access` |
| B16 | 向下委派 | 原生有则必做 | P2 | 不支持 | — | 云端 VM 无法访问本机 `codexhost` CLI | — |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json`、`assets/icon.svg` | `installed-harness-plugins.test.ts`、`host-bundle.test.mjs` | 矢量 SVG 图标、`links.website` 与中英文 `notice` |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `manifest.json`（`installation`） | 同上 | 云端免安装说明与双语登录引导 |
| C3 | 版本检查与更新 | 必做 | P1 | 不适用 | — | 纯 Node 云端插件无本机原生 CLI 二进制 | — |
| C4 | 首次安装 | 可选 | P2 | 不适用 | — | 无需安装本地 CLI | — |
| C5 | 自定义启动路径 | 条件必做 | P1 | 不适用 | — | 无本机 CLI 可执行文件 | — |
| C6 | 会话导入 | 可选 | P2 | 支持 | `src/adapter.ts`（`sessionImport`）、`src/chat-projection.ts` | `test/muse-app.test.ts` | 调 `sessions.list` 列出云端主聊天与旁聊，自动将主会话（`is_primary: true`）置顶并标注 `[Primary]` |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | 不提供 `usageStatistics` | 原生无本地用量存储 | — |
| C8 | 账号额度 | 可选 | P2 | 支持 | `src/quota.ts`、`src/adapter.ts`、`src/auth.ts`、`src/session.ts` | `test/quota.test.ts` | 只读 HTTPS 控制面（`fetchSubscriptionAction` Server Action 动态发现 + `/settings` RSC 兜底，不唤醒 VM），支持 `inspectAccount` / `accountCacheVersion` / `credits` / `refreshCredits`、活跃槽 `cachedCredits` 回写与 `session.accountCredits.changed` 推送；严格风控隔离 |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | 根 `tsconfig.json` | `npx tsc -b packages/adapters/muse-app` | 仅依赖既有运行包 `ws` 与 Node 内置模块 |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | `scripts/release/harness-plugins.json` | `tests/release/host-bundle.test.mjs` | 新增 `packages/adapters/muse-app`，零新增 `runtimePackages` |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | `packages/host-runtime/test/installed-harness-plugins.test.ts` | 该测试通过 | 验证预装集合与独立实例加载 |
| D4 | 文档 | 预装时必做 | P1 | 支持 | `docs/harnesses/muse-app/muse-app-harness-integration.md`、`docs/index.md`、`THIRD_PARTY_NOTICES.md` | 构建与 release 许可测试 | 同步纳入发行第三方许可归档 |
| D5 | 其他 | 可选 | P2 | 不支持 | — | 未修改 Host / Picker 排序逻辑 | — |

## 受限与已知缺口

1. **云端工具与无本地环境（B8/B15）**：`muse-app` 运行于 `muse.ai` 云端空间，忽略本地 `cwd`，不暴露本地文件读写或 Shell 命令，也不支持 `unattended-full-access`。
2. **机密虚拟机（CVM）限制**：当 Noise Msg2 返回 `OwnerRvChallenge` 时立即返回 `configurationRequired` 引导用户使用 `muse.ai` 网页端，不处理 CVM 恢复密钥。

## 插件外改动

| 文件 | 原因 |
|---|---|
| `tsconfig.json` | 注册 `packages/adapters/muse-app` TypeScript project reference |
| `scripts/release/harness-plugins.json` | 将 `packages/adapters/muse-app` 加入 `plugins` 预装清单（零新增 `runtimePackages`） |
| `packages/host-runtime/test/installed-harness-plugins.test.ts` | 预装插件集合补充 `muse-app` |
| `scripts/release/licenses/botark-MIT.txt`、`scripts/release/prepare-payload.mjs`、`scripts/release/prepare-npm.mjs`、`tests/release/payload.test.mjs`、`tests/release/npm-package.test.mjs` | 按仓库规范纳入第三方 MIT 许可归档 |
| `docs/harnesses/muse-app/muse-app-harness-integration.md`、`docs/index.md` | 新增现行接入文档与目录索引 |

## 验证记录

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| Adapter 公共行为与原生边界 | `npx vitest run --config tests/vitest.config.js packages/adapters/muse-app/test/` | 通过：握手/CVM 拦截、分片与串行帧保护、Fetch Metadata CSRF、HTTP CONNECT 代理、本机浏览器 Cookie 复用与回退、临时浏览器登录、四级风控、独立旁聊 UUID 分配与定向订阅时序、`chat_events` 历史解析、Sentinel 审批、取消、主会话置顶导入、群聊无 `cwd` 副作用、账号额度 Flight 解码/匿名 chunk 动态发现/RSC 兜底/风控隔离与多槽缓存回写 |
| 插件打包、加载与发行校验 | `npx tsc -b packages/adapters/* packages/host-runtime && npm run build:plugins` + `installed-harness-plugins.test.ts` + `tests/release/npm-package.test.mjs` + `tests/release/payload.test.mjs` + `check-boundaries` + `check-file-size` + `eslint` | 通过：装配 24/24（1 跳过）、发布包 108/108（1 跳过）、0 lint/边界错误 |
| 真实线上验收 | 隔离 Web 预览环境实测 | 通过：真实 `muse.ai` 登录、双语切换、输入栏直选、连续新建 2 条独立旁聊 1~4s 流式完成（无旧历史串入、无持久化冲突） |
