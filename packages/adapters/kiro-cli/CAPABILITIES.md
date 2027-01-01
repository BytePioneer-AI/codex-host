# Kiro CLI 能力清单

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | `kiro-cli` |
| 原生接口与传输方式 | 原生 `kiro-cli acp --agent-engine v3 --auth-method cli`（ACP v1 over stdio NDJSON，每 Session 独立子进程）+ 本地只读存储（`~/.kiro/sessions/<workspace>/<session>/` 与 `data.sqlite3` `auth_kv`） |
| 已验证的原生版本 | `kiro-cli 3.13.0` |
| 交付范围 | 预装发行 / Desktop 产品接入（不含完整无人值守委派） |
| 参考插件 | `antigravity`（`src/installation.ts`、`src/quota.ts` 账号额度冷却与缓存）、`copilot` / `devin`（`src/account.ts` 账号额度隔离与失效）、`doubao` / `command-code`（`purpose: "availability"` 轻量检查与集成文档结构） |
| 最后验证 | 2026-12-21，macOS arm64，已登录 Google 社交账号与隔离未登录 HOME |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json` | `manifest.json` 声明 `manifestVersion: 1`、`id: "kiro-cli"`、`entry: "./dist/plugin.js"`；`scripts/release/harness-plugins.json` | 图标、链接与安装指引完整 |
| A2 | 工厂 | 必做 | P0 | 支持 | `src/plugin.ts` | `test/auth.test.ts`（`createHarnessAdapter` 转发 `authSlotsDir`）；真机 ESM 导入 `dist/plugin.js` 实测 | 挂载 `installation` 与 `install` |
| A3 | 检查 | 必做 | P0 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts`、`src/auth.ts` | `test/kiro-adapter.test.ts`、`test/acp-session-lifecycle.test.ts`；真机 3.13.0：未登录 41ms 返回 `authenticationRequired`，已登录 `availability` 2ms，完整检查返回 8 模型 | `availability` 不启 ACP；未登录不回退 `chat --list-models` |
| A4 | 创建 Session | 必做 | P0 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts` | `test/kiro-adapter.test.ts`、`test/acp-effort.test.ts`；真机 3.13.0 隔离 `/tmp` 会话创建实测 | 传播环境，未指定 Model 时保留原生 `auto` |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts`、`src/turn-output.ts` | `test/kiro-adapter.test.ts`、`test/turn-output.test.ts`；真机 3.13.0 实测流式事件、`session.title.changed` 与 `nativeTurnRef` | 查询/切模式内置斜杠命令标记 `ephemeral: true` |
| A6 | 取消 | 必做 | P0 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts` | `test/kiro-adapter.test.ts`、`test/acp-session-lifecycle.test.ts` | 取消后同 Session 可立即开启后续 Turn，并关闭待决交互 |
| A7 | 只读快照 | 必做 | P0 | 支持 | `src/kiro-adapter.ts`、`src/history.ts` | `test/history.test.ts`、`test/kiro-adapter.test.ts`；真机 3.13.0 无状态 `adapter.readSnapshot()` 与实时 Turn 一致 | 同时支持 Adapter 无状态与 Session `readSnapshot()` |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts` | `test/kiro-adapter.test.ts`；真机 3.13.0 `loadSession` 恢复后通过 `_kiro/session/delete` 清理实测 | `nativeSessionRef` 绑定本地会话 ID |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts` | `test/kiro-adapter.test.ts`、`test/acp-session-lifecycle.test.ts` | 归一化 `_kiro/error/rate_limit`、`_meta.kiro.failureReason` 与 JSON-RPC 错误；诊断脱敏 |
| A10 | 关闭 | 必做 | P0 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts`、`src/account.ts`、`src/auth.ts` | `test/kiro-adapter.test.ts`、`test/acp-session-lifecycle.test.ts` | 幂等关闭全部 Session、额度探针、导入器、认证与子进程 |
| B1 | 切换 Model | 原生有则必做 | P1 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts`、`src/models.ts` | `test/kiro-adapter.test.ts`、`test/acp-effort.test.ts`、`test/acp-session-lifecycle.test.ts` | 经 `session/set_config_option` 确认；实时同步 `config_option_update` 并暴露 `session.modelCatalog()` |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts`、`src/models.ts` | `test/acp-effort.test.ts`、`test/models-and-commands.test.ts`、`test/kiro-adapter.test.ts` | 原生 `effortLevel` 随当前模型动态刷新；`auto` 与固定模型返回空列表 |
| B3 | 权限模式 | 原生有则必做 | P1 | 支持 | `src/permission-modes.ts`、`src/acp-transport.ts`、`src/kiro-adapter.ts` | `test/models-and-commands.test.ts`、`test/acp-session-lifecycle.test.ts`、`test/history.test.ts` | 实时切换 `autopilot` / `supervised`。支持 `allow-all` 时可确认启用会话级 `yolo`，进出该模式会重新加载原 Session |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 受限 | `src/kiro-adapter.ts` | `test/kiro-adapter.test.ts`；真机 3.13.0 验证 `open({ executionPolicy: "unattended-full-access" })` 返回 `unsupported` | V3 ACP 拒绝 `--trust-all-tools`，会话级预设仍可能要求用户确认 |
| B5 | Fork | 原生有则必做 | P1 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts`、`src/history.ts` | `test/kiro-adapter.test.ts`、`test/history.test.ts`、`test/acp-effort.test.ts` | 原生 `session/fork` + `_meta.kiro.messageId`，派生后恢复模型/Effort/Autopilot |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts` | `test/kiro-adapter.test.ts`（`history.forkAcrossCwd: true`） | 传入目标 `cwd` 至 `session/fork` 与 `session/load` |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 支持 | `src/kiro-adapter.ts`、`src/acp-transport.ts`、`src/history.ts` | `test/kiro-adapter.test.ts`、`test/history.test.ts`、`test/acp-effort.test.ts` | 基于前序检查点 Fork；单轮已压缩场景以同配置空 Session 回滚 |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 支持 | `src/turn-output.ts`、`src/projection.ts`、`src/file-diff.ts`、`src/history.ts` | `test/turn-output.test.ts`、`test/projection.test.ts`、`test/file-diff.test.ts`、`test/history.test.ts` | 含 `agent_thought_chunk` 流式 `reasoning`、命令、工具、统一 Diff 与 `contextCompaction` |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | `src/projection.ts`、`src/kiro-adapter.ts` | `test/projection.test.ts`、`test/kiro-adapter.test.ts`、`test/acp-session-lifecycle.test.ts` | 支持单次/会话/工作区作用域 consent 与乱序回答 |
| B10 | 提问 | 原生有则必做 | P0 | 支持 | `src/projection.ts`、`src/kiro-adapter.ts` | `test/projection.test.ts`、`test/kiro-adapter.test.ts`、`test/acp-session-lifecycle.test.ts` | 接入 `_kiro/userInput` 与 `analyze-requirements` 选项提问 |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 受限 | `src/subagents.ts`、`src/projection.ts`、`src/kiro-adapter.ts` | `test/subagent-configuration.test.ts`、`test/turn-output.test.ts` | 原生 ACP 仅暴露 `agent-subtask` 提示与结果摘要，不含子任务内部工具流 |
| B12 | 自主 Turn | 原生有则必做 | P1 | 不支持 | `src/kiro-adapter.ts`（`autonomousTurns.observe: false`） | `kiro-cli 3.13.0` ACP 无自主后台 Turn 协议出口 | 声明 `observe: false` |
| B13 | 会话用量 | 原生有则必做 | P1 | 支持 | `src/usage.ts`、`src/kiro-adapter.ts` | `test/usage.test.ts`、`test/kiro-adapter.test.ts`；真机 3.13.0 收到 `session.usage.changed` | 原生 credits（按请求 ID 去重）与上下文占用比例 |
| B14 | 请求级计量 | 原生有则必做 | P2 | 不支持 | — | `kiro-cli 3.13.0` ACP 与 `messages.jsonl` 不暴露逐请求输入/输出/缓存 Token 明细 | 不发送 `usage.request` |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | `src/kiro-adapter.ts` | `test/kiro-adapter.test.ts`；真机 3.13.0 验证交互式创建与无人值守拒绝 | 普通交互式会话支持环境传播，但因 B4 不支持 `unattended-full-access`，无法用于无人值守自动委派 |
| B16 | 向下委派 | 原生有则必做 | P2 | 待验证 | — | 依赖宿主机 shell 与已安装 `codexhost-delegation` skill，尚未做真机向下委派闭环验收 | 见受限与已知缺口 |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json`、`src/permission-modes.ts`、`src/commands.ts` | `manifest.json`、`test/models-and-commands.test.ts` | 含矢量图标、双语权限模式与 `/compact` 本地化 |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `manifest.json` | `manifest.json` | 提供 macOS/Linux 与 Windows 官方安装脚本命令 |
| C3 | 版本检查与更新 | 必做 | P1 | 支持 | `src/installation.ts`、`src/plugin.ts` | `test/installation.test.ts`；真机 3.13.0 `installation("check")` 返回 `3.13.0` 且 `canUpdate: true` | 接入 `kiro-cli update --check` 与 `kiro-cli update`；包管理器/只读路径回退 `canUpdate: false` |
| C4 | 首次安装 | 可选 | P2 | 支持 | `src/plugin.ts` | `createHarnessInstaller` 指向官方 `cli.kiro.dev/install`（`.ps1`） | 复用 `@codexhost/harness-discovery` |
| C5 | 自定义启动路径 | 条件必做 | P1 | 支持 | `src/command.ts`、`src/plugin.ts` | `test/command.test.ts` | 支持 `CODEXHOST_KIRO_COMMAND` 与显式 `command` 参数 |
| C6 | 会话导入 | 可选 | P2 | 支持 | `src/session-import.ts`、`src/kiro-adapter.ts` | `test/session-import.test.ts` | 只读扫描 `~/.kiro/sessions/` 有效本地会话 |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | — | 本地 `messages.jsonl` 仅含 credits 汇总、无逐请求 Token 明细，未接入 `usageStatistics` | 见 `docs/product/usage-statistics.md` |
| C8 | 账号额度 | 可选 | P2 | 支持 | `src/account.ts`、`src/kiro-adapter.ts`、`src/acp-transport.ts` | `test/account.test.ts`、`test/kiro-adapter.test.ts`；真机 3.13.0 `inspectAccount()` 返回 `KIRO FREE` + `CREDIT` 窗口 | 免 Session `_kiro/account/getUsage`，支持缓存、刷新与切号失效 |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | 根 `tsconfig.json`、`packages/adapters/kiro-cli/package.json` | `npx tsc -b packages/adapters/kiro-cli` 通过 | 已有 workspace reference |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | `scripts/release/harness-plugins.json` | `scripts/release/harness-plugins.json` 已收录 `packages/adapters/kiro-cli`，无新增运行依赖 | — |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | `packages/host-runtime/test/installed-harness-plugins.test.ts` | 已登记 `kiro-cli` 工厂与 `CODEXHOST_KIRO_COMMAND` 检查 | — |
| D4 | 文档 | 预装时必做 | P1 | 支持 | `docs/harnesses/kiro/kiro-harness-integration.md`、`docs/harnesses/capability-boundaries.md`、`docs/index.md`、`docs/architecture/harness-plugin-runtime.md` | 文档与当前 `3.13.0` 实现一致 | — |
| D5 | 其他 | 可选 | P2 | 不适用 | — | 已有默认显示顺序配置，无需额外改动 | — |

## 受限与已知缺口

- **B3 / B4 / B15（权限模式与委派）** 用户选择 YOLO 后，Adapter 通过 `session/new` / `session/load` 请求原生 `_meta.kiro.policyPreset: ["allow-all"]`，不修改用户或工作区权限文件。Kiro 的强制询问、拒绝和沙箱网络规则继续生效，Adapter 保留审批交互，并对 `executionPolicy: "unattended-full-access"` 返回 `unsupported`。
- **B11（原生 Subagent）**：Kiro ACP 的 `agent-subtask` 仅暴露任务提示、状态与最终结果摘要，不提供子任务内部工具调用流，因此子线程转写只包含摘要视图。
- **B16（向下委派）**：当前未执行真机环境下从 Kiro 会话内调用 `codexhost` CLI 向下委派其他 Harness 的闭环验收。
- **P1-6 可选扩展未纳入**：`_session/steer` 尚未公开稳定语义、全局 `usageStatistics` 缺乏逐请求 Token 明细，均保持不声明。

## 插件外改动

- `docs/harnesses/kiro/kiro-harness-integration.md`：新增 Kiro CLI 集成与能力边界文档。
- `docs/harnesses/capability-boundaries.md`：补充 Kiro CLI 原生接入与无人值守边界说明。
- `docs/index.md`：添加 Kiro CLI 集成文档索引项。
- `docs/architecture/harness-plugin-runtime.md`：同步更新 Kiro CLI 版本检查与更新表项。
- 未新增任何 Harness 专用的 Host 或 Renderer 分支。

## 验证记录

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| Adapter 公共行为 | `npx vitest run --config tests/vitest.config.js packages/adapters/kiro-cli/test/` | 17 个测试文件、199 项测试全部通过 |
| 类型与边界检查 | `npx tsc -b packages/adapters/kiro-cli`；`node tools/check-boundaries.mjs` | 均以退出码 0 通过 |
| 原生边界 | `test/acp-session-lifecycle.test.ts`、`test/auth.test.ts`（含真实 `node:sqlite` `auth_kv` 与表保留验证）、`test/account.test.ts`、`test/installation.test.ts` | 全部通过 |
| 插件加载 | 编译 `dist/plugin.js` 后通过 `createHarnessAdapter(...)` 在真机验收脚本中实例化并执行完整周期 | 通过（注：全仓 `installed-harness-plugins.test.ts` 需先构建其他未改动 Adapter 包，本次未全量构建其他包） |
| 真实原生验收 | `kiro-cli 3.13.0`（macOS arm64，Google 社交登录 + 隔离未登录 HOME + 隔离 `/tmp` 工作区） | 未登录 `inspect()` 41ms 返回 `authenticationRequired`；已登录 `inspect({ purpose: "availability" })` 2ms；完整 `inspect()` 返回 8 模型；`installation("check")` 返回 `3.13.0`/`canUpdate: true`；`inspectAccount()` 返回 `KIRO FREE` + `CREDIT` 额度窗口；单轮短对话实时流式事件（含 `session.title.changed`）与无状态 `adapter.readSnapshot()` 一致，测完通过 `_kiro/session/delete` 清理测试会话 |
| Desktop / 委派 | 未启动 Desktop GUI；真机实测 `open({ executionPolicy: "unattended-full-access" })` 明确返回 `unsupported` | 符合当前边界 |
