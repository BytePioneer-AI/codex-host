# Command Code 能力清单

## 基本信息

| 项 | 内容 |
| --- | --- |
| Harness ID | `command-code`（界面名 Command Code，包 `@codexhost/adapter-command-code`） |
| 原生接口与传输方式 | 官方 `command-code acp`（`cmd acp` / `cmdc acp`，ACP v1，stdio，每个 Session 一个进程）；只读 CLI：`--version`、`status --json` |
| 已验证的原生版本 | `1.100.1`（Windows，Node 26，隔离 `HOME` 的只读握手、检查、Session 创建、配置切换、历史读取与恢复；未发起成功 Model Turn） |
| 交付范围 | 主发行包预装插件；原生 CLI 单独安装；原生 Taste 配置与文件原样沿用 |
| 参考插件 | `doubao`：薄 ACP 插件结构、三阶段取消、配置确认；`devin`：API Key 槽位与环境注入；`minimax-code`：ACP 握手身份校验、历史读取 |
| 最后验证 | 2026-12-20，Windows，Node 26，`command-code@1.100.1`，账号已登录但额度不足；真实检查、配置切换、历史读取与恢复 + 合成 CLI 夹具全部 Adapter 行为 |
| CLI 兼容范围 | ACP 握手必须声明 Protocol v1 与 `loadSession`；CLI 版本须与 `agentInfo.version` 一致；不设版本上限 |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json` | 预装插件加载与 Host Loader 测试 | `launchCommand` 路径设置、官方图标、中英文安装说明 |
| A2 | 工厂 | 必做 | P0 | 支持 | `src/plugin.ts`、`src/command-code-adapter.ts` | 真实 Loader、独立实例、显式命令不回退 | 工厂不启动进程 |
| A3 | 检查 | 必做 | P0 | 支持 | `src/command-code-adapter.ts`（`inspect`）、`src/command.ts`、`src/models.ts` | `command-code-adapter.test.ts`；真实 CLI `1.100.1` 隔离 HOME 检查 | 未安装 / 未登录 / ready；`availability` 只跑 `--version` 与 `status --json`，按 cwd 缓存 30 秒；完整检查打开临时 ACP Session 读取 Model、Effort 与权限模式 |
| A4 | 创建 Session | 必做 | P0 | 支持 | `src/command-code-adapter.ts`（`open`）、`src/connection.ts` | 真实 CLI `session/new` 返回 115 个 Model、5 个权限模式；夹具覆盖创建与配置应用 | ACP `session/new`；每个 Session 一个进程 |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `src/session.ts`（`#run`）、`src/projection.ts` | 夹具（合成 CLI + ACP）覆盖文本、思考、命令、文件变更、审批与提问；未在登录态完成真实 Model Turn | 文本/思考流、工具与 diff、`usage_update`；真实账号实测 Prompt 返回 `400 insufficient credits` 并映射为 `quotaExhausted` |
| A6 | 取消 | 必做 | P0 | 支持 | `src/session.ts`（`#cancel`、`#run`） | 夹具覆盖写出 Prompt 前取消与流式输出中取消 | 发出前取消不发原生请求；进行中发送 `session/cancel`，10 秒未结算则关闭进程；已结算后取消不改变结果 |
| A7 | 只读快照 | 必做 | P0 | 支持 | `src/history.ts`、`src/session.ts`（`readSnapshot`）、`src/command-code-adapter.ts`（`readSnapshot`） | `command-code-history.test.ts`；真实历史 `b01b985a…` 读取 4 个 Turn；夹具恢复后冷读一致 | 直接解析 `~/.commandcode/projects/<project>/<sessionId>.jsonl`（V3）；不启动 CLI；失败 `tool_result` 的 `is_error` 保留为失败 Item；实时身份读取使用增量偏移，不重复扫描全文件 |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | `src/history.ts`、`src/session.ts`、`src/connection.ts` | 夹具关闭后 `session/resume` 并继续第二轮；真实历史隔离 `session/resume` 成功 | `nativeTurnKey = u:<首条可见 user 消息 meta.messageId>`；实时与冷读使用同一规则；旧于 V3 的转录明确拒绝 |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `src/errors.ts`、`src/session.ts`、`src/connection.ts` | 夹具覆盖配额、认证、最大轮次、忙碌与重复提交；真实 CLI 配额错误验证 | `-32000`/消息认证错误→`authenticationRequired`；credits/quota→`quotaExhausted`；429→`rateLimited`；-32602→`invalidRequest`；-32601→`unsupported`；Prompt 并发→`sessionBusy` |
| A10 | 关闭 | 必做 | P0 | 支持 | `src/session.ts`（`close`）、`src/connection.ts`（`close`）、`AcpProcess` | 夹具关闭与幂等关闭 | 发送 `session/close`（声明时）后关闭子进程；结束输出流并释放交互 |
| B1 | 切换 Model | 原生有则必做 | P1 | 支持 | `src/session.ts`（`configure`）、`src/models.ts` | 真实 CLI `1.100.1` 切换 `z-ai/glm-5.3-flash` 与 `deepseek/deepseek-v4-flash` 确认；夹具覆盖 | `session/set_config_option`（`model`），以返回 `configOptions` 的 `currentValue` 确认；目录与选择均来自原生广告 |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 支持 | 同上 | 真实 CLI 切换 Effort `high` 确认；夹具覆盖按 Model 替换选项 | `session/set_config_option`（`effort`，`thought_level`）；切换 Model 后选项整体更新；当前 Model 无选项时返回 `unsupported` |
| B3 | 权限模式 | 原生有则必做 | P1 | 支持 | `src/session.ts`（`configure`）、`src/models.ts` | 真实 CLI 切换 `auto-accept`、`bypass` 并收到 `current_mode_update`；夹具覆盖 | 原生模式 `default`/`auto-accept`/`plan`/`dont-ask`/`bypass`；`live` 作用域；提供中文本地化与 `bypass` 危险标记 |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 支持 | `src/command-code-adapter.ts`（`open`）、`src/session.ts` | 夹具覆盖显式冲突拒绝、正常 `bypass` 确认、原生无 `bypass` 时 `unsupported`；真实 CLI `set_mode bypass` 确认 | 新建 Session 后选择并核对 `bypass`；不通过 CLI 启动参数猜测 |
| B5 | Fork | 原生有则必做 | P1 | 不支持 | `src/command-code-adapter.ts`（`open` 返回 `unsupported`）、`src/models.ts` | 夹具拒绝用例 | Command Code 交互式 CLI 有 `/fork`，但 ACP 服务端没有 `session/fork`，也无法按历史 Turn 检查点分叉 |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 不适用 | — | — | 依赖 B5 |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 不支持 | `src/command-code-adapter.ts`、`src/models.ts` | 夹具拒绝用例 | ACP 无回滚/恢复检查点接口 |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 支持 | `src/projection.ts`、`src/history.ts` | 夹具实时命令输出与 `fileChange`；`command-code-history.test.ts` 覆盖写入/编辑、读取、命令与合并 | 命令类工具识别 `shell_command`/`powershell` 等；`edit_file`/`write_file` 生成统一 diff；其他工具保留 `toolExecution` |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | `src/interactions.ts`、`src/session.ts` | 夹具覆盖 Allow once 与 Deny 往返 | 标准 `session/request_permission` 选项→Host Approval 动作，原样回传 `optionId` |
| B10 | 提问 | 原生有则必做 | P0 | 支持 | `src/interactions.ts` | 夹具覆盖选择 `option_1` 并返回原生 | Command Code 把 `ask_user_question` 复用为 `session/request_permission`（`option_<n>` + `kind: other` + `rawInput.question`），插件映射为 Host Choice Question；原生 ACP 桥只发选项，不提供自定义输入或表单 |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 不支持 | — | — | 原生 `agent`/任务工具在实时与历史中显示为普通工具调用，不声明 `subagents` |
| B12 | 自主 Turn | 原生有则必做 | P1 | 不适用 | — | — | ACP 只在 `session/prompt` 期间输出 |
| B13 | 会话用量 | 原生有则必做 | P1 | 支持 | `src/connection.ts`（`projectUsage`）、`src/session.ts` | 夹具覆盖 `usage_update` 上下文与 USD 成本；真实会话检查收到 `used=14, size=1000000` | 只使用有效 `used`/`size` 与 USD `cost`，带 `costSource: "native"`；缺失或无效字段省略 |
| B14 | 请求级计量 | 原生有则必做 | P2 | 不支持 | — | — | 原生 ACP 不在流中提供请求级 token 事件；不伪造 |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | 公共 `open` / `execute`；环境经 `src/connection.ts` 传入 | 夹具验证普通 Prompt、审批、提问与可写恢复；未做真实委派 | 普通文本与环境传播可用；原生未验证 `codexhost-delegation` Skill 注入与多成员委派 |
| B16 | 向下委派 | 原生有则必做 | P2 | 不支持 | — | — | 未提供运行时 Skill/系统提示注入接口 |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json`、`assets/icon.png`、`src/models.ts` | Manifest schema 与真实 Loader | 官方站点图标（256×256 PNG）、链接、中英文权限模式本地化 |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `manifest.json`（`installation`） | Manifest schema | `npm install -g command-code`、Node.js 22 要求、Windows `cmdc` 说明与登录后操作 |
| C3 | 版本检查与更新 | 必做 | P1 | 受限 | `src/installation.ts` | 夹具安装检查；真实插件工厂检查 | `--version` 读取当前版本；识别的全局 npm 安装查询 registry 并更新原 prefix；其他安装提示 `command-code update` 或原包管理器 |
| C4 | 首次安装 | 可选 | P2 | 支持 | `src/plugin.ts` | 复用公共 npm 安装器 | `createHarnessInstaller(environment, { npm: "command-code" })` |
| C5 | 自定义启动路径 | 条件必做 | P1 | 支持 | `src/command.ts`、`src/plugin.ts`、Manifest `launchCommand` | 夹具覆盖目录与 npm 包目录解析；真实 Loader 显式命令不回退 | 支持可执行文件、`.cmd`/`.js` 入口、安装目录（含 `bin/`）与 npm 包目录；Windows 拒绝把系统 `cmd.exe` 当作 CLI |
| C6 | 会话导入 | 可选 | P2 | 不支持 | — | — | ACP 提供 `session/list`，但首版未接入导入界面；可恢复已有原生会话 |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | — | — | 未提供只读本地用量统计 |
| C8 | 账号额度 | 可选 | P2 | 不支持 | — | — | 未调用账户额度接口 |
| C9 | 站内登录/账号槽位 | 可选 | P2 | 受限 | `src/auth.ts` | `command-code-auth.test.ts` | 支持 `secret-form` API Key 槽位与 `COMMAND_CODE_API_KEY` 注入，读取原生 `~/.commandcode/auth.json` 与宿主环境 Key，支持切回原生账号；不发起浏览器登录，不代删原生凭据 |
| C10 | Taste 配置沿用 | 需求项 | P1 | 支持（原生沿用） | 无 Host 侧改写；`docs/harnesses/command-code/command-code-harness-integration.md` | 启动参数仅附加 `--no-auto-update acp`，不传 `--skip-onboarding` 或 `--config`；真实 CLI 读取原生配置 | Command Code 从 `~/.commandcode/taste/taste.md` 与 `<cwd>/.commandcode/taste/taste.md` 自动加载 Taste，并由 `tasteLearning` 设置控制学习；ACP 不暴露逐 Session Taste 选择器，因此不伪造 Host 选项 |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | 根 `tsconfig.json`、`package-lock.json`、包 `tsconfig.json` | `tsc -b packages/adapters/command-code`；`npm run build:typescript` | 依赖 `@agentclientprotocol/sdk`、`@codexhost/adapter-acp`、`harness-discovery`、`diff` |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | `scripts/release/harness-plugins.json` | 预装构建与 Host Loader | 无新增运行依赖 |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | `packages/host-runtime/test/installed-harness-plugins.test.ts` | 该测试通过 | 覆盖类名与显式命令 |
| D4 | 文档 | 预装时必做 | P1 | 支持 | `docs/harnesses/command-code/command-code-harness-integration.md`、`docs/index.md`、`docs/harnesses/capability-boundaries.md`、`docs/architecture/harness-plugin-runtime.md`、`docs/architecture/harness-in-app-auth.md`、`docs/operations/environment-variables.md`、README 徽章 | Prettier 检查；文档索引更新 | |
| D5 | 其他 | 可选 | P2 | 支持 | `tests/platform-tests.mjs` | 新 Adapter 测试加入跨平台清单 | |

## 受限与已知缺口

1. **未完成真实 Model Turn**：本机已登录账号额度不足，真实 Prompt 返回 `POST /v1/generate → 400 … insufficient credits`，插件已实测映射为 `quotaExhausted`。文本/思考流、工具、diff、审批、提问、取消与多轮恢复均由合成 CLI 夹具覆盖，尚未在已登录且有额度的账号完成端到端模型回合验收。
2. **Taste**：Command Code 的原生 Taste（`taste.md`、`taste-1`、`tasteLearning` 项目/用户设置）由 CLI 自动读取和更新，ACP 没有逐 Session 选择开关；插件不强制关闭、不改写配置，也不提供 Host 侧 Taste 选择器。需要切换或管理 Taste 时使用原生 CLI（`command-code taste …`、`command-code config set taste-learning …`）或项目/用户配置文件。
3. **历史格式**：只读解析 V3 `.jsonl`；恢复时先校验转录位置并调用原生 `session/resume`，再读取快照，让原生 CLI 有机会迁移旧转录，若仍不是 V3 格式则返回 `protocolError`。解析跳过损坏行与 `isMeta`/`isSummary` 隐藏消息；Turn 终态历史结果为 `unknown`，由 Host 映射保留实时结果。检查点（`.checkpoints.jsonl`）在压缩后会重置计数，因此不作为 Turn 身份来源；Turn 身份取首条可见 User 消息的 `meta.messageId`。失败 `tool_result` 的 `is_error` 保留为失败 Item；实时身份读取使用增量字节偏移，晚到转录在下一次 `readSnapshot` 时合并到待定 Turn。
4. **身份延迟**：普通 Prompt 成功后最多等待 2.5 秒读取新转录中的 User 消息 ID；若仍不可见则 `identityPending` 交由 Host 在下次历史对齐时确认。斜杠命令无新转录消息时按 `ephemeral` 结算。失败/取消 Prompt 最多等待 0.8 秒，找不到身份时不带 Ref。
5. **提问形态**：Command Code ACP 桥把 `ask_user_question` 表达为单选 `option_<n>` 的权限请求，因此只映射为无自定义输入的单选 Question；多选、自由文本与表单预填没有 ACP 表达。
6. **账号登录**：站内只支持 API Key 槽位；浏览器/终端 `command-code login` 仍由用户在终端完成。原生 `auth.json` 账号只读展示且不可在 Host 内删除。
7. **会话导入与 Fork**：未实现 `session/list` 导入；ACP 没有 Fork/回滚接口（交互式 `/fork` 不是 ACP 能力）。
8. **子代理**：原生 `agent`/任务工具只投影为工具调用，不提供子会话转写或委派卡片。
9. **用量**：只发布原生 `usage_update` 的上下文 Token 与 USD 累计成本；没有请求级计量、缓存命中率、全局用量统计或账号额度。
10. **版本更新（C3 受限）**：只对可识别的全局 npm 安装查询 registry 并更新原 prefix；通过其他包管理器、手动安装或目录/包入口运行时只展示当前版本并提示 `command-code update` 或原包管理器。
11. **委派（B15 受限）**：普通可写 Session、环境传播、审批、提问与恢复已由夹具覆盖；未在真实模型额度下验证 `codexhost-delegation` Skill 注入或多成员端到端委派。
12. **站内登录（C9 受限）**：仅支持 API Key 槽位，不包含浏览器/终端登录流程，也不在 Host 内删除原生 `auth.json` 凭据。

## 插件外改动

| 文件 | 原因 |
| --- | --- |
| `tsconfig.json` | 新增 `packages/adapters/command-code` 项目引用 |
| `scripts/release/harness-plugins.json` | 加入预装插件列表 |
| `package-lock.json` | 新增 Workspace 插件记录 |
| `packages/host-runtime/test/installed-harness-plugins.test.ts` | 预装集合与显式命令覆盖 |
| `tests/platform-tests.mjs` | 新 Adapter 测试加入跨平台共享清单 |
| `crates/platform/src/windows_installer.rs`、`crates/platform/src/windows_installer_tests.rs` | Windows Restart Manager 关闭控制台目标时发送 `CTRL_C_EVENT`；调用期间保护调用进程，测试夹具使用独立控制台，避免 Windows CI 的 `codexhost-platform` 测试进程被终止 |
| `docs/harnesses/command-code/command-code-harness-integration.md` | 新增接入文档 |
| `docs/index.md`、`docs/harnesses/capability-boundaries.md`、`docs/architecture/harness-plugin-runtime.md`、`docs/architecture/harness-in-app-auth.md`、`docs/operations/environment-variables.md` | 文档索引、能力边界、安装更新表、认证矩阵与环境变量 |
| `README.md`、`docs/project/README.zh-CN.md` | 支持的 Agent 徽章行加入 Command Code |

没有 Host、Renderer、`protocol-core` 或 `shared-contracts` 代码改动，没有 Harness 专用分支。

## 验证记录

| 层次 | 命令或方式 | 结果 |
| --- | --- | --- |
| Adapter 公共行为 | `npx vitest run --config tests/vitest.config.js packages/adapters/command-code` | 通过（18 项）：流式文本/思考、命令/diff、审批与提问、取消、配置切换与确认、无人值守、配额/认证/最大轮次/忙碌错误、历史解析、恢复与冷读、API Key 槽位与环境注入 |
| 真实 CLI 握手与配置 | Windows，`command-code@1.100.1`，隔离 `HOME`，Node 26 | 通过：availability/完整检查（115 Model、5 权限模式、中英文模式）、`session/new`、Model/Effort/权限模式切换与回执、`session/resume`、真实历史 `b01b985a…` 4 个 Turn 的 `readSnapshot` 与恢复；失败 Prompt 映射 `quotaExhausted` |
| 类型、Lint、格式 | `npx tsc -b packages/adapters/command-code`、`npx eslint packages/adapters/command-code`、`npx prettier --check packages/adapters/command-code` | 通过 |
| 预装构建与加载 | `npm run build:typescript`、`npx vitest run --config tests/vitest.config.js packages/host-runtime/test/installed-harness-plugins.test.ts` | 见交付记录 |
| Desktop / 委派 | — | 未执行（需真实可用模型额度与 Desktop 环境） |
