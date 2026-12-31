# Grok Bot 能力清单

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | `grok-bot`（界面名 Grok Bot，包 `@codexhost/adapter-grok-bot`） |
| 原生接口与传输方式 | 纯 Node.js ConnectRPC v1（`https://api2.cursor.sh/aiserver.v1.GrokBotService/*`）：Unary JSON + `application/connect+json` 5 字节分帧服务端流（`WatchGrokBotTranscripts`）；PKCE 浏览器登录与双租户 OAuth 令牌刷新 |
| 已验证的原生版本 | 2026-12-30 线上真实 Grok Bot 云端服务 + 本地 Mock ConnectRPC 服务端全链路协议与契约验证 |
| 交付范围 | 用户插件、预装发行（基于公共 `HarnessAdapter` / `HarnessSession` / `HarnessAuthCapability` / `HarnessSessionImportCapability` 契约） |
| 最后验证 | 2026-12-30，macOS arm64，Node 24；单测 25/25、预装插件加载 24/24、发布包校验 108/108 及独立 Web 预览实机端到端验收通过 |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json`、`assets/icon.png` | `packages/host-runtime/test/installed-harness-plugins.test.ts`、`tests/release/host-bundle.test.mjs` | ID `grok-bot` 与 Adapter、Session、Native Ref 一致，附官方 256×256 PNG 图标与中英文说明 |
| A2 | 工厂 | 必做 | P0 | 支持 | `src/plugin.ts` | `installed-harness-plugins.test.ts`（真实 Loader、独立实例、close 清理） | 纯工厂、零副作用，不引入第三方运行包 |
| A3 | 检查 | 必做 | P0 | 支持 | `src/adapter.ts`（`inspect`）、`src/auth.ts`、`src/local-desktop-auth.ts` | `test/grok-bot.test.ts`、`test/local-desktop-auth.test.ts` | 无已保存槽位时按需单飞尝试读取并验活本机 Grok Bot 桌面端凭证（跨并发实例去重，macOS 拒绝/超时后停止重复弹窗并平滑回退 `authenticationRequired`）；`purpose: "availability"` 不建 Watch 流；返回固定默认云端模型 `grok-bot-default` |
| A4 | 创建 Session | 必做 | P0 | 支持 | `src/adapter.ts`（`open`）、`src/connect-client.ts`（`createAgent`） | `test/grok-bot.test.ts` | `create` 调 `CreateGrokBotAgent` 绑定新 `botId` 为 `NativeSessionRef`；`prewarm` 延迟创建不留空 Bot；忽略本地 `cwd` |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `src/session.ts`、`src/watch-manager.ts`、`src/transcript-decoder.ts` | `test/grok-bot.test.ts` | 幂等发送（`SendGrokBotUserMessage` 收到 ack 后不重发）；共享 Watch 流实时投影，流不健康自动降级 4s 轮询 + `GetGrokBotSendStatus` 锚定 `echo_entry_id` |
| A6 | 取消 | 必做 | P0 | 支持 | `src/session.ts`（`turn.cancel`）、`src/connect-client.ts`（`interruptAgentRun`） | `test/grok-bot.test.ts` | 调 `InterruptGrokBotAgentRun`、关闭待决交互、发布唯一 `cancelled` 终态 |
| A7 | 只读快照 | 必做 | P0 | 支持 | `src/session.ts`（`readSnapshot`）、`src/transcript-decoder.ts` | `test/grok-bot.test.ts` | 调 `ListGrokBotTranscriptEntries` 解码为稳定 Turn/Item 快照，不触发 Agent |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | `src/adapter.ts`（`open` resume）、`src/session.ts` | `test/grok-bot.test.ts` | `botId` 作为 `NativeSessionRef.nativeSessionId`，重启或空闲释放后可恢复同一 Bot 继续对话 |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `src/errors.ts`、`src/session.ts` | `test/grok-bot.test.ts` | 忙碌返回 `sessionBusy`；关闭/故障返回 `invalidState`；401/403/429/协议过时归一化为 `HarnessError`，诊断经 `sanitizeDiagnosticTail` 脱敏 |
| A10 | 关闭 | 必做 | P0 | 支持 | `src/session.ts`（`close`）、`src/watch-manager.ts`、`src/adapter.ts`（`close`） | `test/grok-bot.test.ts` | 幂等；释放订阅，最后一个订阅退出时关闭共享 Watch 流，无定时器或流泄漏 |
| B1 | 切换 Model | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`、`src/session.ts` | `test/grok-bot.test.ts` | 云端接口不暴露多模型切换，`catalog.models` 仅含默认项 `grok-bot-default`，`selectModel: false` |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`、`src/session.ts` | `test/grok-bot.test.ts` | 原生协议无独立 Thinking 档位切换 |
| B3 | 权限模式 | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`、`src/session.ts` | `test/grok-bot.test.ts` | 云端 Bot 无本地权限模式切换 |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 不支持 | `src/adapter.ts`（`open`） | `test/grok-bot.test.ts` | 无法关闭云端审批，`unattended-full-access` 返回类型化 `unsupported` |
| B5 | Fork | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`（`open`） | `test/grok-bot.test.ts` | 声明 `history.fork: false`，返回 `unsupported` |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 不支持 | `src/adapter.ts` | `test/grok-bot.test.ts` | 依赖 B5，且云端 Bot 无本地目录语义 |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 不支持 | `src/adapter.ts`（`open`） | `test/grok-bot.test.ts` | 声明 `rollbackLastTurn: false`，返回 `unsupported` |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 受限 | `src/transcript-decoder.ts`、`src/session.ts` | `test/grok-bot.test.ts` | 投影云端工具活动为 `toolExecution`；无本机 `commandExecution` 或本地 `fileChange` |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | `src/approvals.ts`、`src/session.ts`、`src/connect-client.ts` | `test/grok-bot.test.ts` | 支持 4 类原生审批（`AutoReviewApproval` / `ConnectorGrant` / `VirtualCardApproval` / `LocalToolPermission`）及审批类 Messaging Card；`LocalToolPermission` 明确提示不含本机执行器 |
| B10 | 提问 | 原生有则必做 | P0 | 支持 | `src/approvals.ts`、`src/session.ts`、`src/connect-client.ts` | `test/grok-bot.test.ts` | 映射 User Form / Secret Request / Option Widget / Choice Messaging Card 为 `HostQuestionInteraction` |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 不支持 | 不声明 `capabilities.subagents` | 无公开子会话 Transcript 读取接口 | 不声明该能力 |
| B12 | 自主 Turn | 原生有则必做 | P1 | 支持 | `src/session.ts`、`src/watch-manager.ts` | `test/grok-bot.test.ts` | 声明 `autonomousTurns: { observe: true }`；云端主动或外部客户端提交完成的新回合发布 `turn.autonomous.completed` |
| B13 | 会话用量 | 原生有则必做 | P1 | 不支持 | `initialUsage: null` | 原生 ConnectRPC transcript 与状态接口不返回 Token 用量 | |
| B14 | 请求级计量 | 原生有则必做 | P2 | 不支持 | 不发送 `usage.*` | 同上 | |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | `src/adapter.ts`、`src/session.ts` | `test/grok-bot.test.ts` | 支持标准可写 Thread 与群聊 `@mention` 协作；不支持 `unattended-full-access` 与本地工作区文件操作 |
| B16 | 向下委派 | 原生有则必做 | P2 | 不支持 | — | 云端沙盒无法发现或调用宿主机本地 `codexhost` CLI | |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json`、`assets/icon.png` | `installed-harness-plugins.test.ts`、`host-bundle.test.mjs` | 官方图标、官网链接与中英文说明完整 |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `manifest.json`（`installation`） | `installed-harness-plugins.test.ts`、`host-bundle.test.mjs` | 纯 Node 内置协议，无需安装本地 CLI，中英文认证说明完备 |
| C3 | 版本检查与更新 | 必做 | P1 | 不适用 | — | 无本机 CLI 二进制 | |
| C4 | 首次安装 | 可选 | P2 | 不适用 | — | 无需安装本地外部二进制 | |
| C5 | 自定义启动路径 | 条件必做 | P1 | 不适用 | — | 纯 Node 网络协议，不启动外部可执行文件 | |
| C6 | 会话导入 | 可选 | P2 | 支持 | `src/adapter.ts`（`sessionImport`）、`src/connect-client.ts` | `test/grok-bot.test.ts` | 调 `ListGrokBotAgents` 列出账号下全部已有 Bot，默认/主 Bot 自动置顶并标注 `[Primary]`，支持一键导入为独立 Thread |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | 不提供 `usageStatistics` | 原生无本地用量记录 | |
| C8 | 账号额度 | 可选 | P2 | 支持 | `src/quota.ts`、`src/connect-client.ts`、`src/adapter.ts`、`src/auth.ts`、`src/session.ts` | `test/quota.test.ts` | 通过只读 `aiserver.v1.DashboardService` Unary JSON 查询双租户账号配额、试用金、企业共享池、重置卡与预付余额；支持同步 `credits()`/`balance()`、60s 冷却与单飞去重、`accountCacheVersion()`、槽位缓存回写及 Turn 完成后发 `session.accountCredits.changed`；绝不触发本机钥匙串发现、Watch 流或建 Bot |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | 根 `tsconfig.json` | `npx tsc -b packages/adapters/grok-bot` | 仅依赖 `@codexhost/harness-adapter`、`@codexhost/shared-contracts`，零新增第三方依赖 |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | `scripts/release/harness-plugins.json`、`scripts/release/licenses/botark-MIT.txt`、`scripts/release/prepare-payload.mjs`、`scripts/release/prepare-npm.mjs` | `tests/release/host-bundle.test.mjs` | 零新增 `runtimePackages`，按仓库规范纳入第三方 MIT 许可归档 |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | `packages/host-runtime/test/installed-harness-plugins.test.ts` | 该测试通过 | 真实预装插件 Loader 加载与独立实例验证 |
| D4 | 文档 | 预装时必做 | P1 | 支持 | `docs/harnesses/grok-bot/grok-bot-harness-integration.md`、`docs/index.md`、`THIRD_PARTY_NOTICES.md` | 文档与索引链接已核对 | 现行接入架构与边界文档 |
| D5 | 其他 | 可选 | P2 | 不适用 | — | 未修改 Host / Picker 排序逻辑 | |

## 受限与已知缺口

1. **云端沙盒边界（B8 / B15）**：Grok Bot 运行在远端云端沙盒，忽略本地 `cwd`，不暴露宿主机文件修改或本地 Shell 执行能力；群聊中适合作为云端协作角色与本地 Coding Agent 配合，且拒绝 `unattended-full-access`。
2. **多媒体附件上传**：当前 `TurnStartCommand` 仅携带文本输入，未对本地图片执行云端二进制附件上传；云端回复中出现的媒体路径或卡片文本按可读内容投影。

## 插件外改动

| 文件 | 原因 |
|---|---|
| `tsconfig.json` | 注册 `packages/adapters/grok-bot` TypeScript project reference |
| `scripts/release/harness-plugins.json` | 将 `packages/adapters/grok-bot` 加入预装插件清单（零新增 `runtimePackages`） |
| `scripts/release/licenses/botark-MIT.txt`、`scripts/release/prepare-payload.mjs`、`scripts/release/prepare-npm.mjs`、`tests/release/payload.test.mjs`、`tests/release/npm-package.test.mjs` | 按仓库规范纳入第三方 MIT 许可归档 |
| `packages/host-runtime/test/installed-harness-plugins.test.ts` | 预装插件集合补充 `grok-bot` |
| `docs/harnesses/grok-bot/grok-bot-harness-integration.md`、`docs/index.md` | 新增 Grok Bot 现行接入文档与目录索引 |

## 验证记录

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| Adapter 公共行为与原生边界 | `npx vitest run --config tests/vitest.config.js packages/adapters/grok-bot/test/` | 通过（4 文件 / 25 用例）：PKCE 轮询、`secret-form` 验活与切槽、双租户单飞刷新、校验头与时区头、macOS/Windows 本机桌面端凭据复用与跨实例单飞锁、4 类审批与提问卡片、取消、自主 Turn、主 Bot 置顶导入、群聊无 `cwd` 副作用、DashboardService 账号额度映射/降级/安全红线/冷却缓存/同槽位换号邮箱缓存失效与 Turn 后刷新事件 |
| 插件打包、加载与发行校验 | `npx tsc -b packages/adapters/* packages/host-runtime && npm run build:plugins` + `installed-harness-plugins.test.ts` + `tests/release/npm-package.test.mjs` + `tests/release/payload.test.mjs` + `check-boundaries` + `check-file-size` + `eslint` | 通过：装配 24/24（1 跳过）、发布包 108/108（1 跳过）、0 lint/边界错误 |
| 真实线上验收 | 隔离 Web 预览环境实测 | 通过：本机 Grok Bot App 单次钥匙串授权解锁、双语切换、输入栏直选、发消息 8s 收到真实云端回复并渲染完成 |
