# Muse Code 能力清单

<!--
不要修改「#」「功能」「必做」「优先级」四列。
结论只能是：支持 / 不支持 / 受限 / 待验证 / 不适用。
-->

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | `muse` |
| 原生接口与传输方式 | 原生 `muse serve`（MSP, Muse Session Protocol over stdio, newline-delimited JSON-RPC 2.0） |
| 已验证的原生版本 | `Muse Code 1.5.1 (1.5.1-R11278.1)`，MSP schema v1 (`sha256:33703b4303bfe0605a52bb2b29607a34709f1cc25acc4e429b320079c97759d2`) |
| 交付范围 | 预装发行（仓库内 `packages/adapters/muse`）；`echo` provider 已在本机真二进制实测，`meta` 线上账号待验证 |
| 参考插件 | `pi`（最小交付形态、原生 RPC Session、Manifest/工厂结构、`command.ts` / `installation.ts`）；`harness-adapter`（`HarnessOutputChannel`、审批与提问校验工具） |
| 最后验证 | 2026-12-21，Windows x64，`muse serve --provider echo`（本地无 Meta Model API 账号，当前地区未开放） |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json`, `assets/icon.svg` | `scripts/release/harness-plugins.mjs` 校验 | `id: "muse"`, `adapterApiVersion: 1` |
| A2 | 工厂 | 必做 | P0 | 支持 | `src/plugin.ts` | 动态 Loader 测试（待补） | 导出 `createHarnessAdapter(context)` |
| A3 | 检查 | 必做 | P0 | 受限 | `src/muse-adapter.ts` | 真实 `muse serve --provider echo` `initialize` + `model/list` | 支持 `purpose: "availability"`；`meta` 账号下非空模型目录待验证 |
| A4 | 创建 Session | 必做 | P0 | 支持 | `src/muse-adapter.ts` | 真实 `muse serve --provider echo` `session/start` | 透传 `cwd` 与 `OpenSessionInput.environment` |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `src/muse-adapter.ts` | 真实 `muse serve --provider echo` `turn/start` → `item/delta` → `turn/completed` | 使用 UUIDv7 `commandId`，映射文本/推理/工具/压缩事件 |
| A6 | 取消 | 必做 | P0 | 支持 | `src/muse-adapter.ts` | 协议实现 `turn/cancel`（以原生终态为准），待补自动化用例 | 仅取消当前活跃 Turn |
| A7 | 只读快照 | 必做 | P0 | 支持 | `src/muse-adapter.ts` | `readSnapshot()` + `session/read` / `view/page` 映射 | `no-session-log` 模式下返回当前内存回合快照 |
| A8 | 持久身份 + resume | 必做 | P0 | 受限 | `src/muse-adapter.ts` | 协议实现 `session/resume`；真实持久化恢复待补验 | `echo` 持久模式与 `meta` 模式待进一步实测 |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `src/muse-adapter.ts`, `src/msp-client.ts` | 协议实现（忙碌返回 `sessionBusy`），待补自动化用例 | MSP `MspErrorDataKind` 映射到 `HarnessErrorCode` |
| A10 | 关闭 | 必做 | P0 | 支持 | `src/muse-adapter.ts`, `src/msp-client.ts` | 幂等 `close()`（`session/leave` + 子进程终止） | 清理 pending 请求与定时器 |
| B1 | 切换 Model | 原生有则必做 | P1 | 待验证 | `src/muse-adapter.ts` | 协议映射 `session/setModel` | 需在 `meta` 非空模型目录下实测 |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 待验证 | `src/muse-adapter.ts` | 协议映射 `session/setReasoningEffort` | `none`..`ultra` 8 档 |
| B3 | 权限模式 | 原生有则必做 | P1 | 受限 | `src/muse-adapter.ts` | 映射 `session/setApprovalMode`（`allowAll`/`promptUnmatched`/`onRequest`/`denyUnmatched`） | 需 `meta` 工具调用场景实测 |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 支持 | `src/muse-adapter.ts` | `executionPolicy: "unattended-full-access"` 映射 `approvalMode: "allowAll"` | 不自动回答任意 `userInput/request` |
| B5 | Fork | 原生有则必做 | P1 | 不支持 | — | 暂未接入 `session/fork`，能力声明 `fork: false` | 后续 P2 迭代 |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 不支持 | — | 能力声明 `forkAcrossCwd: false` | 依赖 B5 |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 不支持 | — | MSP v1 stable schema 无回滚接口 | 声明 `rollbackLastTurn: false` |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 受限 | `src/muse-adapter.ts` | 映射 `toolCall`/`userShell`/`webSearch`/`compaction` | 需真实 `meta` 工具调用事件验证 |
| B9 | 审批 | 原生有则必做 | P0 | 受限 | `src/muse-adapter.ts` | 映射 `approval/request` ↔ `approval/decide`（含 `RequestReceipt`） | 需真实 `meta` 审批弹窗实测 |
| B10 | 提问 | 原生有则必做 | P0 | 受限 | `src/muse-adapter.ts` | 映射 `userInput/request` ↔ `userInput/answer` / `userInput/cancel` | 需真实 `meta` 提问交互实测 |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 不支持 | — | 暂未接入 `subagent/*` | 后续 P2 迭代 |
| B12 | 自主 Turn | 原生有则必做 | P1 | 不支持 | — | 暂未接入后台自主 Turn | 后续 P2 迭代 |
| B13 | 会话用量 | 原生有则必做 | P1 | 支持 | `src/muse-adapter.ts` | 真实 `muse serve --provider echo` 接收 `session/tokenUsage` | 发布 `session.usage.changed` |
| B14 | 请求级计量 | 原生有则必做 | P2 | 不支持 | — | 暂未接入 | 后续 P2 迭代 |
| B15 | 接收委派 | 必做（验证项） | P1 | 待验证 | 复用公共委派路径 | 实现 `inspect`/`open`/`execute`/`cancel`/`readSnapshot` | 需配合 Host 实测 `#muse` 委派 |
| B16 | 向下委派 | 原生有则必做 | P2 | 待验证 | `src/muse-adapter.ts` | 透传 `OpenSessionInput.environment`（含 `CODEXHOST_*`） | Muse 原生支持 `~/.agents/skills`，待 `meta` 实测 |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json` | 含 `iconStyle`、`links`、`installation`（中英双语） | 备注消费级 Muse App 订阅不互通 |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `manifest.json` | 官方 `install.sh` / `install.ps1` 命令 | — |
| C3 | 版本检查与更新 | 必做 | P1 | 受限 | `src/installation.ts` | `muse --version` + `api.meta.ai/muse-code/channels/muse-stable` | 仅检查版本，`canUpdate: false` 提示重跑官方脚本 |
| C4 | 首次安装 | 可选 | P2 | 不支持 | — | 未提供自动 `install()` | 避免 PowerShell 5.1 OOM 及交互登录问题 |
| C5 | 自定义启动路径 | 条件必做 | P1 | 不适用 | — | 通过 `CODEXHOST_MUSE_COMMAND` 和 `MUSE_INSTALL_DIR` 发现 | 非桌面应用内置 CLI |
| C6 | 会话导入 | 可选 | P2 | 不支持 | — | 暂未接入 `sessionImport` | 后续 P2 迭代 |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | — | 暂未接入 `usageStatistics` | 后续 P2 迭代 |
| C8 | 账号额度 | 可选 | P2 | 不支持 | — | 暂未接入 `usage/read` | 需 `meta` 账号实测 |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | `package.json`, `tsconfig.json`, 根 `tsconfig.json` | `npx tsc -b packages/adapters/muse/tsconfig.json --pretty false` 0 错误 | 全量 25 插件打包需先执行全仓 `tsc -b` |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | `scripts/release/harness-plugins.json` | `scripts/release/harness-plugins.mjs` 成功解析并校验 `manifest.json` | — |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | `test/muse-adapter.test.ts` | `harnessPluginManifestSchema.parse` + `createHarnessAdapter` 工厂校验通过 | 独立打包/Loader 集成待全仓构建后补测 |
| D4 | 文档 | 预装时必做 | P1 | 支持 | `CAPABILITIES.md` | 本文件 | — |
| D5 | 其他 | 可选 | P2 | 不适用 | — | — | — |

## 受限与已知缺口

- **A3 / B1 / B2 / B3 / B8 / B9 / B10 / B15 / B16**：开发机所在地区当前无法访问 Meta Model API（无 `meta` 账号），以上能力的**协议实现已按 `muse 1.5.1` 离线导出的 `msp.d.ts` 完成**，但线上 `meta` 真实模型/工具/审批/提问/额度行为仍需在可用地区由有 Meta 账号的维护者或贡献者复测。
- **A8**：`session/resume` 已实现，但需进一步验证持久日志模式下的重启恢复语义。
- **C3**：目前仅实现版本检查（解析 `1.5.1-R11278.1` 并查询官方 channel manifest），未启用自动原地更新。
- **B5 / B6 / B7 / B11 / B12 / B14 / C6 / C7 / C8**：首版 PR 聚焦 P0 + 核心 P1，暂不提供，能力声明与行为保持一致。

## 插件外改动

- `tsconfig.json`：添加 `./packages/adapters/muse/tsconfig.json` project reference。
- `scripts/release/harness-plugins.json`：将 `packages/adapters/muse` 加入预装插件清单。
- `packages/host-runtime/test/installed-harness-plugins.test.ts`：在预装插件清单测试中加入 `muse`。
- `docs/operations/environment-variables.md`：补充 `CODEXHOST_MUSE_COMMAND` 与 `CODEXHOST_MUSE_PROVIDER` 说明。

## 验证记录

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| Adapter 公共行为 | `npx vitest run --config tests/vitest.config.js packages/adapters/muse/test/muse-adapter.test.ts` | 通过（4/4） |
| 原生边界 | `parseMuseVersion` / `compareMuseVersions`、缺二进制 `notInstalled`、`fork`/`rollbackLastTurn` 返回 `unsupported` | 通过 |
| 插件加载 | `harnessPluginManifestSchema.parse(manifest.json)` + `createHarnessAdapter` 工厂调用 + `harness-plugins.mjs` 清单解析 | 通过（全仓 `build:plugins` 需先全仓 `tsc -b`） |
| Host 集成 | 未运行全仓 Host 集成测试 | 待验证 |
| 真实原生验收 | `Muse Code 1.5.1 (1.5.1-R11278.1)` Windows x64，`muse serve --provider echo --no-session-log`（`inspect`、创建会话、`allowAll`、两轮流式对话、`readSnapshot`、幂等关闭） | 通过（`meta` 线上账号待验证） |
| Desktop / 委派 | 未在 `meta` 账号环境下验证 | 待验证 |
