# Doubao 能力清单

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | `doubao`（界面名 Doubao，包 `@codexhost/adapter-doubao`） |
| 原生接口与传输方式 | 官方 ACP：`doubao acp serve`（ACP v1，stdio，每个 Session 一个进程）；只读 CLI：`--version`、`auth status`、`model list --json`；npm `@bytedance/doubao-cli` 安装渠道 |
| 已验证的原生版本 | doubao 2.39.2（npm 包与原生运行时同版本）；协议形状核对自该版本 `resources/js_app/entry-cli-router/main.js` 的 ACP 服务端源码 |
| 交付范围 | 用户插件、预装发行；Desktop 产品接入与完整委派待登录态实测 |
| 参考插件 | `devin`：薄 ACP 插件组织、三阶段取消、类型化拒绝；`codebuddy`：npm 安装检查与更新、Manifest 安装指引；`kiro-cli` / `claude-code`：动态斜杠命令合并 |
| 最后验证 | 2026-12-05，macOS arm64，Node 22.22.0；本机 doubao 2.39.2 未登录（0-token）；其余行为由 0-token 模拟测试覆盖 |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json` | `packages/host-runtime/test/installed-harness-plugins.test.ts`；`tests/release/host-bundle.test.mjs` | ID 与 Adapter、Session、Native Ref 一致 |
| A2 | 工厂 | 必做 | P0 | 支持 | `src/plugin.ts` | `installed-harness-plugins.test.ts`（真实 Loader、独立实例、显式命令不回退） | 工厂只构造对象，不启动进程 |
| A3 | 检查 | 必做 | P0 | 支持 | `src/doubao-adapter.ts`（`inspect`）、`src/command.ts`、`src/models.ts` | `test/doubao-cli.test.ts`「separates not installed…」；`test/real-cli.test.ts` 本机实测 | 未安装 / 未登录 / ready 分别返回；`availability` 只跑 `--version` 与 `auth status`；按账号缓存 ready 目录 |
| A4 | 创建 Session | 必做 | P0 | 支持 | `src/doubao-adapter.ts`（`open`）、`src/connection.ts` | `doubao-cli.test.ts`「creates, runs…」（环境传播、Model/Thinking 确认） | 省略配置时保持原生默认；原生首个 prompt 前不落云端会话 |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `src/doubao-session.ts`（`#run`）、`src/projection.ts` | `test/doubao-session.test.ts`「streams text…」、`doubao-cli.test.ts` | 线序投递保尾；每个 Turn 唯一终态 |
| A6 | 取消 | 必做 | P0 | 支持 | `src/doubao-session.ts`（`#cancel`） | `doubao-session.test.ts`「cancels an in-flight prompt…」「settles a Turn cancelled before…」 | 三阶段取消；登录态时序待复验，见缺口 2 |
| A7 | 只读快照 | 必做 | P0 | 支持 | `src/doubao-session.ts`（`readSnapshot`）、`src/projection.ts`（`doubaoReplayTurns`） | `doubao-cli.test.ts`（恢复后重复读取相等）、`doubao-session.test.ts` | 打开时原生回放 + 本进程已完成 Turn；回放 outcome 为 `unknown` |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | `src/doubao-adapter.ts`（`open` resume）、`src/connection.ts`（`loadSession`） | `doubao-cli.test.ts`（关闭后 `session/load` 恢复并继续第二个 Turn） | Turn 身份取原生 `messageId`，见缺口 1 |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `src/errors.ts`、`src/doubao-session.ts` | `doubao-session.test.ts`（`sessionBusy`、关闭/故障后 `invalidState`）、`doubao-cli.test.ts`（`authenticationRequired`、`sessionNotFound`） | CLI `login_required/not_found/invalid_arguments/busy` 与 JSON-RPC `-32000/-32002/-32602/-32901` 归一化；诊断经 `sanitizeDiagnosticTail` |
| A10 | 关闭 | 必做 | P0 | 支持 | `src/doubao-session.ts`（`close`）、`src/doubao-adapter.ts`（`close`）、`AcpProcess` | `doubao-session.test.ts`「closes idempotently…」；`doubao-cli.test.ts`（关闭后进程不存活）；`real-cli.test.ts` | 幂等；关闭待决交互、终结 Turn、结束 outputs |
| B1 | 切换 Model | 原生有则必做 | P1 | 支持 | `src/doubao-session.ts`（`configure`）、`src/models.ts` | `doubao-cli.test.ts`「switches Model…」 | `session/set_config_option`（`model`），以返回的 `currentValue` 确认 |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 支持 | 同上 | 同上 | `effort`（`thought_level`），列表随 Model 整体替换；当前 Model 不可调时返回 `unsupported` |
| B3 | 权限模式 | 原生有则必做 | P1 | 支持 | `src/doubao-session.ts`（`configure`）、`src/models.ts`（`DOUBAO_PERMISSION_MODES`） | `doubao-cli.test.ts`「switches…」 | `session/set_mode`，原生先校验权限生效再发 `current_mode_update`；`live` 作用域；实际生效待复验，见缺口 3 |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 支持 | `src/doubao-adapter.ts`（`open`） | `doubao-cli.test.ts`「maps unattended-full-access…」（确认、冲突拒绝、原生拒绝时 `unsupported` 且无残留进程） | `--permission-mode bypass_permissions` + `currentModeId` 核对，未确认再 `set_mode`，仍不生效则拒绝 |
| B5 | Fork | 原生有则必做 | P1 | 不支持 | `src/doubao-adapter.ts`（`open` 返回 `unsupported`）、`src/models.ts`（`history.fork: false`） | `doubao-cli.test.ts`「rejects Fork…」 | 原生 2.39.2 ACP 无 `session/fork`，CLI 无 fork 命令 |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 不支持 | `src/models.ts`（`forkAcrossCwd: false`） | 同上 | 依赖 B5 |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 不支持 | `src/doubao-adapter.ts`（`open` 返回 `unsupported`）、`src/models.ts`（`rollbackLastTurn: false`） | 同上 | 原生无回滚 / rewind 接口 |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 受限 | `src/projection.ts`（`classifyDoubaoTool`、`DoubaoTurnProjection`） | `doubao-session.test.ts`「projects commands, tools…」 | 原生 diff 以文本给出，见缺口 5；`plan` 无公共 Item |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | `src/doubao-session.ts`（`AcpInteractions.requestPermission`） | `doubao-session.test.ts`「forwards the allow_once / reject_once…」 | 选项 ID 原样回传 |
| B10 | 提问 | 原生有则必做 | P0 | 支持 | `src/connection.ts`（声明 `elicitation.form`）、`src/doubao-session.ts` | `doubao-session.test.ts`「answers or cancels a Doubao form question…」 | 原生 `elicitation/create` 表单；取消时原生取消当前 Turn |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 不支持 | 不声明 `capabilities.subagents` | 原生 ACP 只把 agent 消息投影为 `kind: other` 的 `tool_call`，无转写出口（2.39.2 源码） | 作为普通工具显示 |
| B12 | 自主 Turn | 原生有则必做 | P1 | 不适用 | — | 原生 ACP 只在 `session/prompt` 期间发送更新（2.39.2 源码中会话订阅只处理绑定与计划审批状态） | 不声明 `autonomousTurns` |
| B13 | 会话用量 | 原生有则必做 | P1 | 不支持 | `initialUsage: null` | 原生 ACP 服务端不发送 `usage_update`，CLI 无用量命令（2.39.2 源码） | |
| B14 | 请求级计量 | 原生有则必做 | P2 | 不支持 | 不发送 `usage.*` | 同上 | |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | 公共 `open` / `execute`；环境经 `src/doubao-adapter.ts` 传入 ACP 进程 | `doubao-cli.test.ts`（`CODEXHOST_THREAD_ID` 到达原生进程、可写恢复、无人值守） | 未在登录态实测，见缺口 6 |
| B16 | 向下委派 | 原生有则必做 | P2 | 不支持 | — | `acp serve` 无附加系统提示参数；未确认原生读取 `~/.agents/skills` 或 `~/.claude/skills`，也无运行时注册 Skill 接口 | 环境变量照常传播，但不声称可发现 CLI |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json`（`icon`、`iconStyle`、`links`）、`src/models.ts`（权限模式中英文） | `installed-harness-plugins.test.ts`、`host-bundle.test.mjs`（Manifest schema 校验） | |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `manifest.json`（`installation`） | 同上 | `npm install -g @bytedance/doubao-cli --foreground-scripts`，中英文前后说明 |
| C3 | 版本检查与更新 | 必做 | P1 | 支持 | `src/installation.ts` | `real-cli.test.ts` 本机实测（current 2.39.2 / latest 2.39.2 / canUpdate true） | `npmInstallation` 只更新准确的全局 prefix，允许安装脚本；无法识别时手动更新说明 |
| C4 | 首次安装 | 可选 | P2 | 支持 | `src/plugin.ts`（`createHarnessInstaller` npm） | 公共安装器既有测试；未在本机执行安装 | |
| C5 | 自定义启动路径 | 条件必做 | P1 | 不适用 | — | 原生经 npm 安装在 PATH / npm 全局目录，不随桌面应用分发 | `CODEXHOST_DOUBAO_COMMAND` 覆盖仍可用 |
| C6 | 会话导入 | 可选 | P2 | 受限 | `src/session-import.ts`、`src/doubao-adapter.ts`（`sessionImport`） | `doubao-cli.test.ts`「lists and resolves importable Sessions…」 | 仅本设备，见缺口 4 |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | 不提供 `usageStatistics` | 原生无本地用量存储或统计命令 | |
| C8 | 账号额度 | 可选 | P2 | 不支持 | 不提供 `inspectAccount` / `credits` | 原生 CLI 与 ACP 无额度查询 | |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 受限 | 根 `tsconfig.json` references | `npm run build:typescript` | `package-lock.json` 在合流阶段统一同步，本分支未修改 |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | `scripts/release/harness-plugins.json` | `host-bundle.test.mjs` | 无新增运行依赖 |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | `packages/host-runtime/test/installed-harness-plugins.test.ts` | 该测试通过 | |
| D4 | 文档 | 预装时必做 | P1 | 支持 | `docs/harnesses/doubao/doubao-harness-integration.md`、`docs/index.md`、`docs/harnesses/capability-boundaries.md`、`docs/architecture/harness-plugin-runtime.md`、README 徽章行 | `npx prettier --check docs/harnesses/doubao`；`docs/index.md` 链接指向新文档 | 仓库 README 以徽章行列出 Harness，无独立能力表 |
| D5 | 其他 | 可选 | P2 | 不支持 | — | 未调整 Picker 默认顺序与诊断名单 | |

## 受限与已知缺口

1. **Turn 身份（A7/A8，待登录态复验）**：原生在流式与回放的文本块上带历史消息 ID（`messageId`），流式改写追加 `/<修订号>`。`nativeTurnKey` 为本轮第一条助手消息（含思考）的 ID（`m:`），无文本时为第一个工具调用 ID（`t:`）；prompt 响应不含用户消息 ID。回放分组另外按序退回用户消息 ID（`u:`）和组序号（`p:`，仅用于完全没有原生 ID 的历史，历史变化时可能移位）。成功但没有原生 ID 的 Turn 以 `ephemeral` 完成；取消且未产生输出的 Turn 不带身份，恢复后可能以 `u:` 身份出现。身份不作为 Fork 检查点。规则来自 2.39.2 源码，尚未用已登录账号核对实时与回放是否一致。
2. **取消时序（A6，待登录态复验）**：prompt 进行中发送 `session/cancel`，原生中断后以 `cancelled` 返回；10 秒内未结算则关闭进程并报告 Session 故障，Host 可恢复。实际中断耗时与尾部更新未实测。
3. **权限真生效确认（B3/B4，待登录态复验）**：源码中 `session/set_mode` 在原生权限未生效时返回错误，成功后才发送 `current_mode_update`；启动参数 `--permission-mode bypass_permissions` 通过 `session/new` 的 `currentModeId` 核对。工具是否真正免确认未实测。不使用 `-y/--yolo`（与 `--permission-mode` 互斥且无可核对回执）。
4. **会话导入范围（C6）**：`doubao --list` / `--export` 的云端会话 ID（`^[1-9]\d*$`）不是 `session/load` 接受的 ACP 会话 ID；ACP 创建的 Session 为 UUID，无法从 `--list` 反查。导入因此使用 ACP `session/list`（不带 cwd 时原生只列出本设备的 Session），其他设备的会话不出现在导入页；缺少更新时间的条目按 0 排序。`running` 为 null。
5. **文件变更（B8）**：原生 ACP 把编辑 diff 作为工具的文本内容（`detail.diff`），不发送结构化 ACP diff。只有恰好一个 `locations` 且文本含标准 unified hunk 时才另产生 `fileChange`（`sourceItemIds` 指向工具），否则只保留为工具输出；真实 diff 文本格式未在登录态核对。原生 `plan` 更新没有公共 Item，不投影。命令无退出码。
6. **接收委派（B15）**：普通可写 Thread、无人值守与环境传播已由模拟测试覆盖，真实登录态委派未实测；Turn 运行中原生以 busy 拒绝配置写入，插件原样返回 `sessionBusy`。
7. **`_ext/session/executing_session`（待登录态复验）**：2.39.2 源码中该扩展返回 `{hasExecutingSession, sessionId, title}`，未登录时报认证错误；插件不使用它，载荷未实测。
8. **构建（D1）**：本分支按并行约定不修改 `package-lock.json`，新 workspace 包的 lockfile 条目在合流阶段补齐。

## 插件外改动

| 文件 | 原因 |
|---|---|
| `tsconfig.json` | 新增 `packages/adapters/doubao` 的 project reference |
| `scripts/release/harness-plugins.json` | 将 `packages/adapters/doubao` 加入预装插件；无新增运行依赖 |
| `packages/host-runtime/test/installed-harness-plugins.test.ts` | 预装集合加入 `doubao`，并验证 `CODEXHOST_DOUBAO_COMMAND` 不回退到其他安装 |
| `docs/harnesses/doubao/doubao-harness-integration.md` | 新增现行接入文档 |
| `docs/index.md`、`docs/harnesses/capability-boundaries.md`、`docs/architecture/harness-plugin-runtime.md` | 文档索引、能力边界、安装与更新表 |
| `README.md`、`docs/project/README.zh-CN.md`、`docs/project/README.ko.md` | 支持的 Agent 徽章行加入 Doubao |

没有 Host、Renderer、`protocol-core` 或 `shared-contracts` 改动，没有 Harness 专用分支。

## 验证记录

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| Adapter 公共行为 | `npx vitest run --config tests/vitest.config.js packages/adapters/doubao/test/`（内存 `FakeAcpAgent`） | 通过：流式文本/思考、同帧尾部、命令/工具/diff、审批允许/拒绝、提问回答/取消、取消后续轮、写出前取消、并发 busy、崩溃故障、关闭清理 |
| 原生边界 | 同上（子进程模拟 doubao 2.39.2 CLI + ACP：`test/fixtures/doubao-cli.mjs`） | 通过：inspect 三态与缓存、create/resume、配置确认、无人值守确认与拒绝、Fork/rollback 拒绝、导入、进程清理 |
| 插件加载 | `packages/host-runtime/test/installed-harness-plugins.test.ts` | 通过 |
| Host 集成 | `tests/release/host-bundle.test.mjs`（搬移后的预装 Bundle） | 通过；`app-server-host` 共享路由未单独运行 |
| 真实原生验收 | `CODEXHOST_DOUBAO_REAL_COMMAND=…/bin/doubao npx vitest run … test/real-cli.test.ts`；doubao 2.39.2，macOS arm64，未登录 | 通过（0-token）：inspect / availability 返回 `authenticationRequired`（`Doubao CLI 2.39.2 is not logged in…`），真实 `initialize` 握手后 `session/new` 映射为 `authenticationRequired`，版本检查 2.39.2；无残留进程。登录态 Model、权限、取消、恢复未实测 |
| Desktop / 委派 | — | 未执行（需登录） |
