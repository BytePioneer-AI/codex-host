# WorkBuddy CN 能力清单

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | `workbuddy-cn`；国内版 WorkBuddy CN，与 `workbuddy` 国际版身份隔离 |
| 原生接口与传输方式 | WorkBuddy 桌面应用内置 CodeBuddy CLI 的 ACP stdio；共用 `@codexhost/adapter-codebuddy` |
| 已验证的原生版本 | 国内版 App 5.11.3 / 内置 CLI 2.176.0：Linux 真实 Adapter 启动路径已完成 ACP `initialize`、`session/new`、`session/set_config_option` 与模型目录/自定义模型选择探测，未发送模型请求；macOS 同版本只静态读取 `product.json` 与 CLI 入口、控制流字符串；真实对话、历史、Fork/修订与后台 Turn 未在线验收；共用实现的历史在线验证来自国际版 CLI 2.137.1 |
| 交付范围 | 预装发行候选；B12 已随共用 CodeBuddy Session 接入，国内版真实对话、Desktop 与完整委派未验收 |
| 参考插件 | `qoder` / `qoder-cn`：独立 Harness ID 与薄工厂；`workbuddy`：共用 Adapter、Session 与历史实现 |
| 最后验证 | 2026-12-02，macOS 27.2 / arm64 / Node 24.21.0：静态读取国内版 CLI 文件，未启动 Desktop 或 Host；另引用 2026-11-25 Linux 无模型请求 ACP 探测 |

## 能力

下表按国内版插件登记。实现位于共用的 `packages/adapters/workbuddy` 与 `packages/adapters/codebuddy`；证据列中的测试是共用实现回归，不等于国内版真实产品验收。

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | manifest.json | packages/host-runtime/test/installed-harness-plugins.test.ts、test/plugin.test.ts | ID、显示名、入口与工厂一致 |
| A2 | 工厂 | 必做 | P0 | 支持 | src/plugin.ts | test/plugin.test.ts、packages/host-runtime/test/installed-harness-plugins.test.ts | 薄工厂调用 `@codexhost/adapter-workbuddy/plugin`，每个 Host 连接独立实例 |
| A3 | 检查 | 必做 | P0 | 支持 | packages/adapters/workbuddy/src/workbuddy-adapter.ts、packages/adapters/codebuddy/src/codebuddy-adapter.ts | packages/adapters/workbuddy/test/workbuddy-adapter.test.ts、packages/adapters/workbuddy/test/distributions.test.ts | 共用检查路径；显式指向另一发行时返回 unavailable |
| A4 | 创建 Session | 必做 | P0 | 支持 | packages/adapters/workbuddy/src/workbuddy-adapter.ts | packages/adapters/workbuddy/test/workbuddy-adapter.test.ts、packages/adapters/workbuddy/test/delegation.test.ts | 传播 Session 环境；未显式选择时使用原生默认 |
| A5 | 执行 Turn | 必做 | P0 | 支持 | packages/adapters/codebuddy/src/session.ts | packages/adapters/workbuddy/test/streaming-boundaries.test.ts、packages/adapters/workbuddy/test/workbuddy-adapter.test.ts | ACP 流式输出与单一终态 |
| A6 | 取消 | 必做 | P0 | 支持 | packages/adapters/codebuddy/src/session.ts | packages/adapters/codebuddy/test/codebuddy-adapter.test.ts（busy/cancel 用例）、packages/adapters/workbuddy/test/workbuddy-adapter.test.ts | 只取消匹配 Turn，取消后可进入下一轮；此处引用的测试不证明迟到输出隔离 |
| A7 | 只读快照 | 必做 | P0 | 支持 | packages/adapters/codebuddy/src/history.ts、packages/adapters/workbuddy/src/common.ts | packages/adapters/workbuddy/test/history-path.test.ts、packages/adapters/workbuddy/test/history-derivation.test.ts | 按发行根只读，不触发 Agent |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | packages/adapters/workbuddy/src/workbuddy-adapter.ts、packages/adapters/workbuddy/src/distribution.ts | packages/adapters/workbuddy/test/distributions.test.ts | 两身份 Native Ref 分开；跨身份 resume/fork/rollback 拒绝 |
| A9 | 错误与并发 | 必做 | P0 | 支持 | packages/adapters/codebuddy/src/codebuddy-adapter.ts、packages/adapters/codebuddy/src/session.ts | packages/adapters/codebuddy/test/codebuddy-adapter.test.ts（busy/cancel 用例）、packages/adapters/workbuddy/test/native-auth-errors.test.ts | 类型化错误、诊断脱敏、活动 Turn 互斥 |
| A10 | 关闭 | 必做 | P0 | 支持 | packages/adapters/codebuddy/src/codebuddy-adapter.ts | test/plugin.test.ts、packages/host-runtime/test/installed-harness-plugins.test.ts | 关闭工厂实例与插件注册，不残留进程 |
| B1 | 切换 Model | 原生有则必做 | P1 | 支持 | packages/adapters/workbuddy/src/product-models.ts、packages/adapters/codebuddy/src/configuration.ts | packages/adapters/workbuddy/test/workbuddy-adapter.test.ts、packages/adapters/workbuddy/test/product-models.test.ts、下文「国内版 CLI 2.176.0 原生静态依据」与集成文档 2026-11-25 Linux 验证 | Windows 用产品文件补目录；macOS 使用 ACP 目录；Linux 实测模型目录与选择确认 |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 支持 | packages/adapters/codebuddy/src/configuration.ts、packages/adapters/codebuddy/src/session.ts | packages/adapters/workbuddy/test/workbuddy-adapter.test.ts、下文「国内版 CLI 2.176.0 原生静态依据」 | 原生 `thought_level` 选项与读回；切换行为未在线验收 |
| B3 | 权限模式 | 原生有则必做 | P1 | 支持 | packages/adapters/codebuddy/src/configuration.ts、packages/adapters/codebuddy/src/session.ts | packages/adapters/workbuddy/test/workbuddy-adapter.test.ts、packages/adapters/workbuddy/test/delegation.test.ts、下文「国内版 CLI 2.176.0 原生静态依据」 | 原生 `mode` 选项含 `fullAccess`；活动 Session 内切换；无人值守冲突拒绝 |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 支持 | packages/adapters/workbuddy/src/workbuddy-adapter.ts | packages/adapters/workbuddy/test/delegation.test.ts、packages/adapters/workbuddy/test/workbuddy-adapter.test.ts | unattended 映射 fullAccess；冲突返回 invalidRequest |
| B5 | Fork | 原生有则必做 | P1 | 支持 | packages/adapters/workbuddy/src/common.ts | packages/adapters/workbuddy/test/distributions.test.ts、packages/adapters/workbuddy/test/history-derivation.test.ts | 共用实现并静态确认国内版 CLI 2.176.0 入口；国内版在线未验收 |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 支持 | packages/adapters/workbuddy/src/common.ts | packages/adapters/workbuddy/test/distributions.test.ts、packages/adapters/workbuddy/test/history-derivation.test.ts | `forkAcrossCwd` 声明 true；国内版在线未验收 |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 支持 | packages/adapters/workbuddy/src/common.ts | packages/adapters/workbuddy/test/distributions.test.ts、packages/adapters/workbuddy/test/history-derivation.test.ts | `rollbackLastTurn` 声明 true；国内版在线未验收 |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 支持 | packages/adapters/codebuddy/src/session.ts | packages/adapters/workbuddy/test/streaming-boundaries.test.ts、packages/adapters/codebuddy/test/turn-output.test.ts、packages/adapters/codebuddy/test/history-projection.test.ts、下文「国内版 CLI 2.176.0 原生静态依据」 | 原生 `tool_call` / `tool_call_update`、`terminal_output_chunk`、edit diff、`agent_thought_chunk` 与压缩元数据投影 |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | packages/adapters/codebuddy/src/session.ts | packages/adapters/codebuddy/test/interactions.test.ts、下文「国内版 CLI 2.176.0 原生静态依据」 | 原生 `requestPermission` 审批交互 |
| B10 | 提问 | 原生有则必做 | P0 | 支持 | packages/adapters/codebuddy/src/session.ts | packages/adapters/codebuddy/test/codebuddy-adapter.test.ts（approval/question 关联与响应验证用例）、下文「国内版 CLI 2.176.0 原生静态依据」 | 原生 `AskUserQuestion` / `_codebuddy.ai/question` 提问交互，不自动作答，拒绝无效或重复响应 |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 支持 | packages/adapters/codebuddy/src/subagents.ts、packages/adapters/codebuddy/src/subagent-history.ts | packages/adapters/workbuddy/test/subagent-configuration.test.ts、packages/adapters/codebuddy/test/subagent-observer.test.ts、packages/adapters/codebuddy/test/workbuddy-root-cache.test.ts、下文「国内版 CLI 2.176.0 原生静态依据」 | 原生 `isSubagent` / `parentToolCallId` / `subagentType` 元数据；观察与只读 transcript；缓存命中的 read/locate 仍校验根；国内版在线未验收 |
| B12 | 自主 Turn | 原生有则必做 | P1 | 支持 | packages/adapters/codebuddy/src/autonomous.ts、packages/adapters/codebuddy/src/session.ts、packages/adapters/codebuddy/src/configuration.ts | packages/adapters/codebuddy/test/autonomous-turns.test.ts、tests/integration/codebuddy-autonomous-host.test.ts、packages/adapters/workbuddy/test/distributions.test.ts | 受限支持实时观测；国内版真实后台运行未验收，详见下述「B12 原生依据与接入核对」 |
| B13 | 会话用量 | 原生有则必做 | P1 | 支持 | packages/adapters/codebuddy/src/session.ts、packages/adapters/codebuddy/src/history.ts | packages/adapters/workbuddy/test/workbuddy-adapter.test.ts、packages/adapters/codebuddy/test/usage-metering.test.ts、packages/adapters/codebuddy/test/history-projection.test.ts、下文「国内版 CLI 2.176.0 原生静态依据」 | 原生 `usage_update` 累计 usage 与上下文窗口；`totalCredits` 对齐原生 `collectRequestCreditsFromHistory` 去重/归属规则并容忍父链自父/环记录，纯 BYOK 无积分记录时不伪造 `0`；国际版本地真实历史只读复核 79/79 与原生参考一致 |
| B14 | 请求级计量 | 原生有则必做 | P2 | 支持 | packages/adapters/codebuddy/src/session.ts | packages/adapters/workbuddy/test/workbuddy-adapter.test.ts、packages/adapters/codebuddy/test/usage-metering.test.ts、下文「国内版 CLI 2.176.0 原生静态依据」 | 原生 `providerData.rawUsage` 与 `cli.model_request.usage`；发布 `usage.request` / `usage.history` |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | packages/adapters/workbuddy/src/workbuddy-adapter.ts、packages/adapters/workbuddy/src/delegation.ts | packages/adapters/workbuddy/test/delegation.test.ts | 执行策略与 Thread 环境有测试；真实委派未验收 |
| B16 | 向下委派 | 原生有则必做 | P2 | 待验证 | packages/adapters/workbuddy/src/delegation.ts | packages/adapters/workbuddy/test/delegation.test.ts | 仅验证系统提示与 Runtime 环境注入；国内版真实向下委派未验收 |
| C1 | 展示元数据 | 必做 | P1 | 支持 | manifest.json、assets/icon.svg | packages/host-runtime/test/installed-harness-plugins.test.ts | 名称、图标、链接 |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | manifest.json | packages/host-runtime/test/installed-harness-plugins.test.ts | 安装指引与官方下载地址 |
| C3 | 版本检查与更新 | 必做 | P1 | 支持 | packages/adapters/workbuddy/src/installation.ts | packages/adapters/workbuddy/test/installation.test.ts | 国内版公共更新通道；只提供手动安装包 |
| C4 | 首次安装 | 可选 | P2 | 不适用 | — | — | WorkBuddy 以桌面应用安装，插件只提供安装指引 |
| C5 | 自定义启动路径 | 条件必做 | P1 | 支持 | manifest.json、packages/adapters/workbuddy/src/command.ts、packages/adapters/workbuddy/src/plugin.ts | packages/adapters/workbuddy/test/distributions.test.ts、test/plugin.test.ts | `launchCommand` 与 `CODEXHOST_WORKBUDDYCN_COMMAND`；显式路径校验发行 |
| C6 | 会话导入 | 可选 | P2 | 支持 | packages/adapters/codebuddy/src/session-import.ts、packages/adapters/workbuddy/src/distribution.ts | packages/adapters/workbuddy-cn/test/data-consumers.test.ts、packages/adapters/codebuddy/test/session-import.test.ts | 列表与解析通过 profile 的同一根身份校验；真实插件工厂回归，未在线验收 |
| C7 | 全局用量统计 | 可选 | P2 | 支持 | packages/adapters/codebuddy/src/usage-statistics.ts、packages/adapters/workbuddy/src/distribution.ts | packages/adapters/workbuddy-cn/test/data-consumers.test.ts、packages/adapters/codebuddy/test/usage-statistics.test.ts | 枚举与直接读取均验证根，持久化 source ID 须位于所选根的 projects 内 |
| C8 | 账号额度 | 可选 | P2 | 支持 | packages/adapters/workbuddy/src/account-balance.ts、packages/adapters/workbuddy/src/account-balance-http.ts、packages/adapters/workbuddy/src/account-balance-script.ts、packages/adapters/workbuddy/src/workbuddy-adapter.ts | packages/adapters/workbuddy/test/account-balance.test.ts、packages/adapters/workbuddy/test/workbuddy-adapter.test.ts | 只读查询剩余 Credits 余额：个人版汇总资源包剩余积分，国内版纯免费账号跳过付费包查询（显式刷新仍核对），企业版查 `/v2` 用量并支持 `limitNum: -1` 无限额度；不刷新 OAuth Token、不改写本地凭据 |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | package.json、tsconfig.json、根 tsconfig.json、package-lock.json | `npm run build:typescript` | 新 workspace 包与 TS reference |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | scripts/release/harness-plugins.json | packages/host-runtime/test/installed-harness-plugins.test.ts | 预装清单包含 `workbuddy-cn` |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | src/plugin.ts | packages/host-runtime/test/installed-harness-plugins.test.ts | 真实 Loader 与可搬移 bundle |
| D4 | 文档 | 预装时必做 | P1 | 支持 | docs/harnesses/workbuddy/workbuddy-harness-integration.md、docs/index.md、docs/architecture/harness-plugin-runtime.md、docs/architecture/harness-executable-discovery.md | 人工核对链接与描述 | 两身份、发现、配置隔离与未验证边界 |
| D5 | 其他 | 可选 | P2 | 支持 | packages/shared-contracts/src/harness-display-settings.ts | packages/renderer-extension/test/workbuddy-selection.test.ts、packages/renderer-extension/test/renderer-binding-probe.test.ts | 默认显示顺序紧随 `workbuddy`；使用共享路由，无 Renderer 专用分支 |

## 受限与已知缺口

- B5–B7、B11、C6：能力与共用实现测试一致，国内版 CLI 2.176.0 静态包含公开 `--fork-session` 与 `_codebuddy.ai/session/rollback` 入口；国内版真实对话、历史、Fork/修订、子 Agent 与会话导入尚未在线验收，不能把国际版实机结果当国内版证据。
- B12：共用 CodeBuddy Session 已接入自主 Turn 并声明 `autonomousTurns.observe`；国内版插件经 `workbuddy-cn` → `@codexhost/adapter-workbuddy/plugin` → `WorkBuddyAdapter` → `CodeBuddyAdapter` 使用同一路径。支持仅限同一连接上的实时观测：不分配 `nativeTurnRef`，不从历史推断身份、成败或分组，重开后可能与实时分组不同；国内版真实后台运行仍未验收。
- B15：执行策略、权限模式与 Thread 环境已有测试；真实跨 Harness 委派链路未验收。
- B16：只注入系统提示与 Runtime 环境变量并验证参数；原生 Agent 工具入口能运行子任务，但不能据此认定它能发现并调用 codexhost CLI。国内版真实向下委派仍待后续 P2 验收，不能作为完整委派交付。
- C8：已接入只读账号额度查询（个人版资源摘要/付费包/免费包汇总、企业版 `/v2` 用量与 `limitNum: -1` 无限额度），通过原生 Electron 子进程只读 `.info` 并复用共用 `WorkBuddyAdapter`，不刷新 Token、不改写本地凭据；2026-12-26 以真实账号只读核对国际版与国内版余额查询成功。

### 国内版 CLI 2.176.0 原生静态依据

2026-12-02 静态读取国内版 App 5.11.3 随附的 `cli/dist/codebuddy-lite-wb.mjs`（内嵌 CLI 版本 2.176.0；SHA-256 `c4f1e9d05a51e1bc2e7db20cdcfb4b42875676dd5f8f9a701b4c40e8d458f5cf`），没有启动 CLI 或访问账号目录。行号按该哈希对应文件计算：

- Model / Thinking / Permission：`:580` 的 `getConfigOptions` 构造 `id:"model"`、`id:"thought_level"` 与 `id:"mode"` 三类 select 配置，权限选项包含 `fullAccess`；`:582` 分发 `session/set_config_option`，并分别处理 `model`、`thought_level` 与 `mode`。集成文档记录的 2026-11-25 Linux 5.11.3 真实 Adapter 探测中，`session/set_config_option` 成功，模型目录返回 80 项，选择自定义模型后 `currentValue` 正确确认；该探测未发送模型请求。
- 工具、命令、文件与推理内容：`:558` 将 `agent_thought_chunk`、`agent_message_chunk`、`tool_call` 与 `tool_call_update` 转成 ACP 输出，并为 edit 工具收集文件 artifact；`:2434` 的 edit 工具输出包含 `type:"diff"`、`oldText` 与 `newText`；`:7` 构造 `terminal_output_chunk`；`:585` 为压缩内部输出标记 `codebuddy.ai/isCompactInternal`。
- 审批与提问：`:582` 调用 `connection.requestPermission`，允许/拒绝选项包含 `allow_once`、`allow_always` 与 `reject_once`；`:585` 的 `AskUserQuestion` 构造 `inputType:"question"` 的问题 schema 并调用 `_codebuddy.ai/question`（扩展名定义见 `:3710`）。
- 原生 Subagent：`:2434` 为子代理工具输出写入 `codebuddy.ai/isSubagent`、`subagentType` 与 `isBackground` 元数据；`:580` 用 `codebuddy.ai/parentToolCallId` 关联父工具调用。
- 用量：`:7` 生成 `sessionUpdate:"usage_update"`；`:8` 的 `buildSessionUsageUpdate` 读取原生 input tokens 与上下文窗口；`:2604` 在持久化模型响应上写入 `providerData.usage` / `providerData.rawUsage`；`:2052` 发出 `cli.model_request.usage`，包含 input、output 与 cache token 字段。

这些依据证明国内版 CLI 暴露相应原生入口或数据形状；除特别注明的 Linux 无模型请求探测外，不代表对应功能已完成国内版在线验收。

### B12 原生依据与接入核对

上述同一国内版 CLI 文件的静态读取还显示：

- `AcpView.triggerDrain` 在没有外部 Prompt 时注入 `prompt: []`、`isDrain: true` 的内部请求。
- `drainBackgroundTaskNotifications` 调用 `announceUnsolicitedTurn`，建立 ACP 事件转发，运行 `agentService.runDefault`，最后发送 `session_end`。
- `announceUnsolicitedTurn` 通过 `buildUnsolicitedTurnUpdate` 向 ACP 连接发送自主 Turn 开始通知。因此「原生有则必做」条件成立。

2026-11-29 上游 #1034 以合并提交 `5bbaeb4eb` 合入共用 CodeBuddy Session 的受限实时支持；当前基座包含该提交。国内版路径核对如下：`packages/adapters/workbuddy-cn/src/plugin.ts` 以 `createWorkBuddyAdapter(context, "cn")` 复用国际版工厂，`WorkBuddyAdapter` 只替换发行身份、发现和数据根并继承 `CodeBuddyAdapter`；`capabilitiesForProfile` 为所有 CodeBuddy profile 声明 `autonomousTurns.observe`，`session.ts` 与 `autonomous.ts` 承接公告、帧、终态、取消和交互归属。

自动化证据：`packages/adapters/workbuddy/test/distributions.test.ts` 的参数化用例同时覆盖 `global` 与 `cn`，断言两个发行版 Session 都声明 `autonomousTurns.observe`；`packages/adapters/codebuddy/test/autonomous-turns.test.ts` 覆盖共用 Session 的自主 Turn 行为；`tests/integration/codebuddy-autonomous-host.test.ts` 覆盖 Host 投影与队列行为。

结论：B12 在本分支按受限实时观测支持。该支持不分配 `nativeTurnRef`，不从历史推断身份、成败或分组；国内版真实后台任务、cron、取消与重开后的历史分组仍未在线验收。

## 插件外改动

- `packages/adapters/codebuddy/src/common.ts`、`packages/adapters/codebuddy/src/history.ts`：产品 profile 的数据根校验回调，在公共根解析边界调用，不包含 WorkBuddy 分类规则。
- `packages/adapters/codebuddy/src/usage-statistics.ts`：直接读取持久化 source ID 也经过同一根校验，不依赖先枚举。
- `packages/adapters/codebuddy/src/subagent-history.ts`：父历史缓存命中也调用公共根解析，不把上次读取时的根身份当作长期授权。
- `packages/adapters/workbuddy/src/command.ts`：发行身份、数据根与产品配置校验。
- `packages/adapters/workbuddy/src/common.ts`：按发行的运行 profile 与历史能力。
- `packages/adapters/workbuddy/src/discovery.ts`：按发行选择安装。
- `packages/adapters/workbuddy/src/distribution.ts`：发行表与身份判定。
- `packages/adapters/workbuddy/src/installation.ts`：按发行的版本检查。
- `packages/adapters/workbuddy/src/plugin.ts`：按发行的工厂与启动覆盖。
- `packages/adapters/workbuddy/src/product-models.ts`：Windows 产品文件模型目录。
- `packages/adapters/workbuddy/src/workbuddy-adapter.ts`：按发行的 Adapter 绑定。
- `packages/adapters/workbuddy/test/command.test.ts`：命令行与产品配置回归。
- `packages/adapters/workbuddy/test/credential-bootstrap.test.ts`：凭据引导随发行参数。
- `packages/adapters/workbuddy/test/delegation.test.ts`：发行环境与无人值守委派。
- `packages/adapters/workbuddy/test/discovery.test.ts`：按发行发现。
- `packages/adapters/workbuddy/test/distributions.test.ts`：发行身份、数据根与产品配置隔离。
- `packages/adapters/workbuddy/test/root-isolation.test.ts`：真实文件布局中的独立 CLI、显式配置、权限与符号链接数据根隔离。
- `packages/adapters/workbuddy/test/nonregular-snapshot.test.ts`：独立子进程中的 FIFO 快照有界回归。
- `packages/adapters/workbuddy/test/installation.test.ts`：按发行的版本检查。
- `packages/adapters/workbuddy/test/product-models.test.ts`：Windows 产品模型目录。
- `packages/host-runtime/test/harness-plugin-loader.test.ts`：真实插件 Loader。
- `packages/host-runtime/test/installed-harness-plugins.test.ts`：预装组合与显式启动覆盖。
- `packages/renderer-extension/test/renderer-binding-probe.test.ts`：共享路由。
- `packages/renderer-extension/test/settings/pages.test.ts`：连接页。
- `packages/renderer-extension/test/workbuddy-selection.test.ts`：按 Agent 的选择状态。
- `packages/shared-contracts/src/harness-display-settings.ts`：默认显示顺序。
- `scripts/release/harness-plugins.json`：预装清单。
- `scripts/release/prepare-npm.mjs`：npm remote Broker 集合。
- `tests/release/npm-package.test.mjs`：npm remote 的 Broker 安装/状态/停止/卸载断言。
- `tsconfig.json`：Workspace TS reference。
- `package-lock.json`：新 workspace 包依赖锁定。
- `docs/architecture/harness-executable-discovery.md`：发现文档。
- `docs/architecture/harness-plugin-runtime.md`：插件运行时文档。
- `docs/harnesses/workbuddy/workbuddy-harness-integration.md`：功能文档。
- `docs/index.md`：文档索引。

## 验证记录

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| Adapter 公共行为（2026-11-16，基于 `3acf888f7` 的子 Agent 缓存修订） | `npx vitest run --config tests/vitest.config.js packages/adapters/codebuddy/test packages/adapters/workbuddy/test packages/adapters/workbuddy-cn/test`（与插件加载、发行用例合并执行） | exit 0；CodeBuddy 23 files、202 passed；WorkBuddy/CN 19 files、283 passed，含 54 条启动矩阵、12 条真实工厂数据消费、1 条 FIFO 及 4 条预热后根切换回归 |
| B12 接入核对（2026-11-30，包含 #1034 的 `main@ae26a1b38`） | `npx vitest run --config tests/vitest.config.js packages/adapters/workbuddy/test/distributions.test.ts packages/adapters/workbuddy-cn/test/plugin.test.ts packages/adapters/codebuddy/test/autonomous-turns.test.ts` | exit 0；3 files、97 passed；`global` 与 `cn` 参数化用例均声明 `autonomousTurns.observe` |
| B12 Host 集成（2026-11-30） | `npx vitest run --config tests/vitest.config.js tests/integration/codebuddy-autonomous-host.test.ts` | exit 0；1 file、6 passed |
| 插件加载（同批执行） | `packages/host-runtime/test/harness-plugin-loader.test.ts`、`packages/host-runtime/test/installed-harness-plugins.test.ts` | exit 0；2 files、77 passed、1 skipped；跳过的是需要 `CODEXHOST_OPENCODE_REAL_COMMAND` 的 OpenCode 真实 CLI 用例 |
| 发行（同批执行） | `tests/release/npm-package.test.mjs`、`tests/release/payload.test.mjs` | exit 0；2 files、85 passed、1 skipped；跳过的是 Windows 专用 npm CLI 启动用例 |
| 原生边界（Linux 无模型请求探测） | 2026-11-25 Linux WorkBuddy 5.11.3 / 内置 CLI 2.176.0，真实 Adapter 启动路径；ACP `initialize`、`session/new`、`session/set_config_option`、模型目录与自定义模型选择 | 成功；未发送模型请求，详见集成文档「验证状态」 |
| 原生边界（macOS 静态核对） | 读取国内版 App 5.11.3 / 内置 CLI 2.176.0 的 `product.json`、公开入口与控制流字符串 | 未启动 CLI；只作为静态原生依据 |
| Host 集成 | 未启动 Host 或 Desktop | 未验证 |
| 真实原生验收 | 国内版真实对话、历史、Fork/修订、取消与后台 Turn | 未执行；OpenSpec tasks 4.2 仍未完成 |
| Desktop / 委派 | 国内版连接页、选择器、设置卡片与真实委派 | 未验收 |
| 静态检查（数据根修订） | `npm run build:typescript`、`npm run typecheck`、`npm run lint` | 均 exit 0；逐项日志随交付记录 |
| Renderer（`bc441fa0f` 的既有记录） | `npm run build:renderer` | exit 0；数据根修订没有重跑 Renderer |
