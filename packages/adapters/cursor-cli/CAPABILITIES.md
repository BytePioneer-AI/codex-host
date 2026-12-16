# Cursor CLI 能力清单

Harness ID 为 `cursor-cli`。插件通过 stdio 调用原生 `cursor-agent acp`，通过 PTY 执行会话派生。共享 ACP 包负责进程生命周期、会话路由、交互注册、回放分组和补丁生成。本文记录插件包内的能力与验证范围。

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置与依据 |
| --- | --- | --- | --- | --- | --- |
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json` 声明 ID 和工厂入口 |
| A2 | 工厂 | 必做 | P0 | 支持 | `plugin.ts` 提供 `createHarnessAdapter`，托管远程 macOS 使用原生 Broker |
| A3 | 检查 | 必做 | P0 | 支持 | `adapter.ts` 通过空 ACP Session 读取原生目录，`transport.test.ts` 覆盖未登录状态 |
| A4 | 创建 Session | 必做 | P0 | 支持 | `transport.ts` 调用 `session/new`，见 `transport.test.ts` |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `adapter.ts` 调用 `session/prompt` 并核验持久身份，见 `cursor.test.ts` |
| A6 | 取消 | 必做 | P0 | 支持 | `adapter.ts` 调用 `session/cancel` 并回收卡片，见 `cursor.test.ts` |
| A7 | 只读快照 | 必做 | P0 | 支持 | `projection.ts` 核验 ACP 回放与只读 SQLite 历史，见 `fork-adapter.test.ts` |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | `native-history.ts` 读取原生 ID，`session/load` 恢复原会话，见 `native-history.test.ts` 和 `session-import.test.ts` |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `adapter.ts` 处理忙碌、故障及流错误，见 `cursor.test.ts`、`stream-lifecycle.test.ts` |
| A10 | 关闭 | 必做 | P0 | 支持 | `transport.ts` 使用 `AcpProcess.close`，`adapter.ts` 结束会话输出，见 `transport.test.ts` |
| B1 | 切换 Model | 原生有则必做 | P1 | 支持 | `models.ts` 解析 `cursor/list_available_models` 与 ACP 配置，见 `capabilities.test.ts` |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 支持 | `thinking.ts` 保留参数组合及 Auto 优化选项，见 `capabilities.test.ts` |
| B3 | 权限模式 | 原生有则必做 | P1 | 支持 | `adapter.ts` 以 ACP 确认为准更新 Agent、Plan、Ask，见 `capabilities.test.ts` |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 支持 | `transport.ts` 启用 `--force`，`interactions.ts` 拒绝原生审批及计划，见 `cursor.test.ts` |
| B5 | Fork | 原生有则必做 | P1 | 支持 | `fork-terminal.ts` 执行原生 `/fork` 和对话回退，限 macOS/Linux，见 `fork*.test.ts` |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 不支持 | `models.ts` 声明 `forkAcrossCwd: false`，适配器校验工作目录 |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 支持 | `fork.ts` 用原生派生保留前缀，见 `fork-adapter.test.ts` |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 支持 | `projection.ts` 投影原生工具与补丁，`slash-commands.ts` 提供原生命令，见 `file-changes.test.ts` 和 `capabilities.test.ts` |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | `interactions.ts` 保留 ACP 工具审批和 `cursor/create_plan` 响应，见 `cursor.test.ts` |
| B10 | 提问 | 原生有则必做 | P0 | 支持 | `interactions.ts` 处理 `cursor/ask_question`，见 `cursor.test.ts` |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 受限 | `subagents.ts` 使用原生 Task 状态与结果，见 `subagents.test.ts` 和 `subagent-history.test.ts` |
| B12 | 自主 Turn | 原生有则必做 | P1 | 受限 | `native-history.ts` 识别原生后台通知记录，回放保留这些记录 |
| B13 | 会话用量 | 原生有则必做 | P1 | 不支持 | `adapter.ts` 返回 `initialUsage = null` |
| B14 | 请求级计量 | 原生有则必做 | P2 | 不支持 | `adapter.ts` 的 Turn 输出不包含请求级计量 |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | `session-ref.ts` 持久化执行策略，`cursor.test.ts` 验证执行策略与故障优先级 |
| B16 | 向下委派 | 原生有则必做 | P2 | 受限 | `adapter.ts` 和 `transport.ts` 向原生 shell 传入 Host 环境，可通过 Host CLI 委派 |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json` 声明图标和文档，`models.ts` 提供权限模式本地化 |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `manifest.json` 提供平台安装命令和登录说明 |
| C3 | 版本检查与更新 | 必做 | P1 | 支持 | `installation.ts` 调用原生 `about` 和 `update`，见 `installation.test.ts` |
| C4 | 首次安装 | 可选 | P2 | 支持 | `plugin.ts` 通过 `createHarnessInstaller` 提供官方安装入口 |
| C5 | 自定义启动路径 | 条件必做 | P1 | 支持 | `command.ts` 接受显式命令或 `CODEXHOST_CURSOR_COMMAND`，见 `command.test.ts` |
| C6 | 会话导入 | 可选 | P2 | 支持 | `session-import.ts` 仅导入已核验本地 ACP 会话，见 `session-import.test.ts` |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | `adapter.ts` 未提供 `usageStatistics` |
| C8 | 账号额度 | 可选 | P2 | 支持 | `account-usage.ts` 按 CLI 当前 OAuth 存储（明文文件、macOS 钥匙串、Windows DPAPI 或凭据管理器、Linux secret-tool）读取后查询 Dashboard 的 Auto/API 原生额度，见 `account-usage.test.ts` |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | 包内依赖和 TypeScript 项目引用指向 ACP 共享包 |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | `scripts/release/harness-plugins.json` 已包含 `packages/adapters/cursor-cli`，见 `tests/release/payload.test.mjs` |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | `packages/host-runtime/test/installed-harness-plugins.test.ts` 验证预装加载与工厂调用 |
| D4 | 文档 | 预装时必做 | P1 | 支持 | `docs/harnesses/cursor/cursor-cli-experimental.md` 记录原生语义和限制 |
| D5 | 其他 | 可选 | P2 | 不适用 | 包内迁移不影响 Desktop 界面与排序 |

## 受限与已知缺口

- Cursor Task 的内部步骤流不可用，子 Thread 展示可核验的原生输入与结果。ACP 未确认结束的后台 Task 在父 Turn 结束时标为中断。
- 后台通知可随原生历史恢复。适配器不把它们投影成实时自主 Turn。
- 委派覆盖执行策略和环境传递，真实委派与 Desktop 端到端验收由相应集成验证覆盖。
- 会话检查会创建一个空的原生 ACP Session 来读取目录，不提交提示。历史 Turn 结果为 `unknown`，因为 ACP 回放未提供其 stop reason。

## 插件外改动

无。

## 本次迁移验证

- TypeScript 构建、包边界和 Cursor CLI 回归套件通过。19 个测试文件共 221 个用例，使用合成进程和本地历史 fixture。
- 独立插件打包通过，实际 Host Loader 读取候选包并调用工厂，合成 ACP 目录检查返回 `ready`。
- macOS 原生 CLI `2026.09.28-64d2043` 的 `CursorAdapter.inspect()` 完成 ACP 初始化，创建空会话时返回 `authenticationRequired`。认证后的原生模型目录未验证。检查使用临时目录且没有发送 `session/prompt`。
