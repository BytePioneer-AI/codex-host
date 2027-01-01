# OpenAI Dots 能力清单

<!--
不要修改「#」「功能」「必做」「优先级」四列；结论仅取：支持 / 不支持 / 受限 / 待验证 / 不适用。
-->

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | `openai-dots`（界面名 OpenAI Dots，包 `@codexhost/adapter-openai-dots`） |
| 原生接口与传输方式 | 纯 Node/TS 云端房间协议：Calpico HTTPS REST（`https://chatgpt.com/backend-api/tbo`、`/backend-api/messaging/rooms/{roomId}/messages`、`/backend-api/tbo/{dotId}/runtime/pause`）+ Celsius 实时推送 WebSocket（`/backend-api/celsius/ws/user`，支持环境变量 HTTP CONNECT 代理）+ 自适应轮询兜底；只读复用本机 `$CODEX_HOME/auth.json` ChatGPT OAuth 凭证 |
| 已验证的原生版本 | 2027-01-01 线上真实 OpenAI Dots 接口（`tbo`、`messaging/rooms`、`celsius/ws/user`、`wham/usage`）与本地 Mock 网关全链路契约验证 |
| 交付范围 | 用户插件、预装发行（基于公共 `HarnessAdapter` / `HarnessSession` / `HarnessSessionImportCapability` 契约） |
| 参考插件 | `packages/adapters/muse-app`（HTTP CONNECT 代理隧道、固定单模型目录与预装清单结构）、`packages/adapters/grok-bot`（主会话置顶导入与只读额度结构）、`packages/host-runtime/src/account/codex-credential-export.ts` 与 `codex-wham-client.ts`（只读 `$CODEX_HOME/auth.json` 解析与 WHAM 额度请求头） |
| 最后验证 | 2027-01-01，macOS，Node 24；单测/集成、预装加载、隔离搬移 Loader、边界/ESLint 与 4403 隔离 Web 渲染验收通过 |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json`、`assets/icon.png` | `test/openai-dots.test.ts`、`packages/host-runtime/test/installed-harness-plugins.test.ts` | ID `openai-dots` 与 Adapter、Session、Native Ref 一致，附官方 128×128 小云朵图标与中英文说明 |
| A2 | 工厂 | 必做 | P0 | 支持 | `src/plugin.ts` | `test/openai-dots.test.ts`、`packages/host-runtime/test/installed-harness-plugins.test.ts` | 纯工厂函数，零全局副作用，按连接创建独立实例 |
| A3 | 检查 | 必做 | P0 | 支持 | `src/adapter.ts`（`inspect`）、`src/auth.ts`、`src/calpico-client.ts` | `test/openai-dots.test.ts`、`test/auth-and-clients.test.ts` | 只读检查 `$CODEX_HOME/auth.json` 与 `/backend-api/tbo?limit=25` 开通状态；区分未登录/API Key 模式（`authenticationRequired`）与未开通 Dots（`configurationRequired`）；返回单一固定默认模型 `openai-dots-default` |
| A4 | 创建 Session | 必做 | P0 | 支持 | `src/adapter.ts`（`open`）、`src/room-session.ts` | `test/openai-dots.test.ts` | `open({ kind: "create" })` 自动选中主 Dot（无主标记取首个；无 Dot 返回 `configurationRequired`）；`initialState` 不提前暴露 `nativeRef`，首次 `turn.start` 成功后发布 `room:<dotId>:<roomId>`；本地 `cwd` 仅作非执行元数据 |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `src/room-session.ts`、`src/calpico-client.ts`、`src/celsius-client.ts` | `test/openai-dots.test.ts` | 幂等发消息（`request_id` + `idempotency_token`），结合 Celsius 实时推送与自适应轮询（WS 正常 8s，断线/静默 >45s 切 1.8s）接收 Dot 回复并防 `done` 气泡重复更新 |
| A6 | 取消 | 必做 | P0 | 支持 | `src/room-session.ts`（`turn.cancel`）、`src/calpico-client.ts` | `test/openai-dots.test.ts` | 调用 `POST /backend-api/tbo/{dotId}/runtime/pause`（带 `cancelGraceMs` 兜底）；取消后可立即开启新一轮且迟到消息不污染 |
| A7 | 只读快照 | 必做 | P0 | 支持 | `src/room-session.ts`（`readSnapshot`）、`src/calpico-client.ts` | `test/openai-dots.test.ts` | 调用 `/backend-api/messaging/rooms/{roomId}/messages`（严格限制 `limit <= 32`），准确区分用户与 Dot 回复并投影为稳定有序 `HostTurnSnapshot[]`；未首发的草稿返回空历史 |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | `src/adapter.ts`、`src/room-session.ts` | `test/openai-dots.test.ts` | 仅接受 `room:<dotId>:<roomId>` 恢复 Calpico 房间并在 `initialState.nativeRef` 中暴露持久身份 |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `src/errors.ts`、`src/auth.ts`、`src/room-session.ts`、`src/celsius-client.ts` | `test/openai-dots.test.ts`、`test/auth-and-clients.test.ts` | 忙碌返回 `sessionBusy`；关闭/故障后返回 `invalidState`；遇 `401` 仅重读磁盘一次，仍失效立即熔断停止重连/轮询；诊断信息脱敏不泄露 JWT/Token |
| A10 | 关闭 | 必做 | P0 | 支持 | `src/adapter.ts`、`src/room-session.ts`、`src/celsius-client.ts`、`src/quota.ts` | `test/openai-dots.test.ts` | 幂等关闭 outputs、Celsius WS、心跳/轮询/结算定时器与导入作用域，零句柄残留 |
| B1 | 切换 Model | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`、`src/room-session.ts`、`src/catalog.ts` | `test/openai-dots.test.ts` | OpenAI Dots 房间沿用云端 Dot 自身配置，目录仅含固定默认项 `openai-dots-default`，`selectModel: false`，`model.select` 返回 `unsupported` |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`、`src/room-session.ts` | `test/openai-dots.test.ts` | Calpico 房间协议无思考强度切换参数，`selectThinkingOption: false`，`thinking.select` 返回 `unsupported` |
| B3 | 权限模式 | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`、`src/room-session.ts` | 云端 Dot 房间无本地权限模式接口；`selectPermissionMode: false` 且不提供 `permissionModes` | — |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 不支持 | `src/adapter.ts`（`open`） | `test/openai-dots.test.ts` | 云端运行环境无本机文件/Shell 无人值守执行语义，`unattended-full-access` 明确返回 `unsupported` |
| B5 | Fork | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`（`open`） | `test/openai-dots.test.ts` | Calpico 房间协议不暴露精确 Checkpoint Fork，`history.fork: false` 且返回 `unsupported` |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 不支持 | `src/adapter.ts` | 依赖 B5 且云端无本地 `cwd` 语义，`forkAcrossCwd: false` | — |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`（`open`） | `test/openai-dots.test.ts` | 原生无房间级回合回滚契约，`rollbackLastTurn: false` 且返回 `unsupported` |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 受限 | `src/room-session.ts` | `test/openai-dots.test.ts` | Calpico 房间以云端文本消息流为主，无本机文件读写或宿主机 Shell 执行 |
| B9 | 审批 | 原生有则必做 | P0 | 不适用 | — | OpenAI Dots 云端房间不在本机发宿主审批交互 | 不伪造审批 UI |
| B10 | 提问 | 原生有则必做 | P0 | 不适用 | — | OpenAI Dots 无独立宿主结构化提问协议 | 不伪造 Question 交互 |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 不支持 | 不声明 `capabilities.subagents` | 云端房间不暴露子会话 Transcript 读取接口 | — |
| B12 | 自主 Turn | 原生有则必做 | P1 | 支持 | `src/room-session.ts`、`src/celsius-client.ts` | `test/openai-dots.test.ts` | 声明 `autonomousTurns.observe: true`，非活跃 Turn 期间收到 Dot 主动消息时通过 `turn.autonomous.completed` 投影 |
| B13 | 会话用量 | 原生有则必做 | P1 | 不支持 | `initialUsage: null` | Calpico 房间历史不返回会话级 token 计费快照 | — |
| B14 | 请求级计量 | 原生有则必做 | P2 | 不支持 | 不发送 `usage.*` | 同上 | — |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | `src/adapter.ts`、`src/room-session.ts` | `test/openai-dots.test.ts` | 支持普通可写 Thread（无本地 `cwd` 副作用，共享目标 Dot 房间上下文）；不支持 `unattended-full-access` |
| B16 | 向下委派 | 原生有则必做 | P2 | 不支持 | — | 云端环境无法访问宿主机 `codexhost` CLI | — |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json`、`assets/icon.png` | `packages/host-runtime/test/installed-harness-plugins.test.ts` | 128×128 官方小云朵图标、`links.website` 与中英文 `notice` |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `manifest.json`（`installation`） | 同上 | 云端免安装说明与复用本机 Codex ChatGPT 登录指引 |
| C3 | 版本检查与更新 | 必做 | P1 | 不适用 | — | 纯 Node 云端插件无本机原生 CLI 二进制 | — |
| C4 | 首次安装 | 可选 | P2 | 不适用 | — | 无需安装本地 CLI | — |
| C5 | 自定义启动路径 | 条件必做 | P1 | 不适用 | — | 无本机 CLI 可执行文件 | — |
| C6 | 会话导入 | 可选 | P2 | 支持 | `src/adapter.ts`（`sessionImport`）、`src/calpico-client.ts` | `test/openai-dots.test.ts` | 调用 `/backend-api/tbo` 列出账号全部 Dots，自动将主 Dot（`is_primary: true`）置顶，直连真实 Calpico 房间 |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | 不提供 `usageStatistics` | 原生无本地用量日志文件 | — |
| C8 | 账号额度 | 可选 | P2 | 支持 | `src/quota.ts`、`src/adapter.ts` | `test/quota.test.ts` | 复用只读凭证查询 `GET https://chatgpt.com/backend-api/wham/usage`（带缓存 TTL、并发合并与 `401/403/429` 冷却退避），支持 `inspectAccount`、`accountCacheVersion`、`credits`、`refreshCredits` 与 Turn 完成后异步温和刷新 |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | 根 `tsconfig.json` | `npx tsc -b packages/adapters/openai-dots` | 仅依赖 `@codexhost/harness-adapter`、`@codexhost/shared-contracts`、`ws` |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | `scripts/release/harness-plugins.json` | `npm run build:plugins` | 加入 `packages/adapters/openai-dots`，零新增 `runtimePackages` |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | `packages/host-runtime/test/installed-harness-plugins.test.ts`、`test/openai-dots.test.ts` | 预装插件加载与隔离根目录 Loader 测试 | 确认独立实例与搬移后加载 |
| D4 | 文档 | 预装时必做 | P1 | 支持 | `docs/harnesses/openai-dots/openai-dots-harness-integration.md`、`docs/index.md` | 同步现行行为与边界说明 | — |
| D5 | 其他 | 可选 | P2 | 不支持 | — | 未修改 Host / Renderer / protocol-core 公共逻辑 | — |

## 受限与已知缺口

1. **云端沙盒边界（B8 / B15）**：`openai-dots` 运行于 OpenAI Dots 云端房间，不访问本机文件或宿主机 Shell，也不支持 `unattended-full-access`。
2. **只读凭证复用边界**：严格只读 `$CODEX_HOME/auth.json`（不调用 `/oauth/token`、不写入磁盘）。当本机 `access_token` 过期且官方 Codex 尚未刷新时，插件在单次重读确认后立即返回 `authenticationRequired`。

## 插件外改动

| 文件 | 原因 |
|---|---|
| `tsconfig.json` | 注册 `packages/adapters/openai-dots` TypeScript project reference |
| `scripts/release/harness-plugins.json` | 将 `packages/adapters/openai-dots` 加入预装 `plugins` 列表（零新增 `runtimePackages`） |
| `package-lock.json` | 登记 `@codexhost/adapter-openai-dots` workspace 条目 |
| `packages/host-runtime/test/installed-harness-plugins.test.ts` | 预装插件类集合补充 `openai-dots` |
| `docs/harnesses/openai-dots/openai-dots-harness-integration.md`、`docs/index.md` | 新增现行接入文档与目录索引 |

## 验证记录

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| Adapter 公共行为 | `npx vitest run --config tests/vitest.config.js packages/adapters/openai-dots/test/` | 通过（3 文件、16/16 用例） |
| 原生边界 | `npx tsc -b packages/adapters/openai-dots`、`node tools/check-boundaries.mjs`、`npx eslint packages/adapters/openai-dots/src` | 通过（零错误、零边界违规） |
| 插件加载 | `npm run build:plugins` + 搬移临时目录真实 `loadHarnessPlugins` 校验 | 通过（`OpenAiDotsAdapter`、`openai-dots-default`、`selectModel: false`、PNG 图标加载成功） |
| Host 集成 | 隔离 `HOME` 运行 `packages/host-runtime/test/installed-harness-plugins.test.ts` | 通过（25 passed / 1 skipped，含全部 28 个预装插件） |
| 真实原生验收 | 4403 隔离 Web（`ego-browser`）只读验收并自检 4 张 `-v3` 脱敏截图（设置页、选择器、导入页、390px 移动视口；未向真实主 Dot 房间发消息） | 通过 |
| Desktop / 委派 | 公共契约对齐，零 Host / Renderer 修改 | 通过 |
