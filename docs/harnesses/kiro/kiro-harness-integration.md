# Kiro CLI Harness

Codexhost 主发行包预装 Kiro CLI Harness 插件（`packages/adapters/kiro-cli`，界面名 Kiro CLI），不包含原生 CLI。插件通过原生 `kiro-cli acp --agent-engine v3 --auth-method cli` 接入，每个打开的 Session 持有独立 ACP v3 子进程，保留原生认证、模型与推理强度、工具审批、权限模式、本地会话存储及派生语义。能力清单与验证记录见 [`CAPABILITIES.md`](../../../packages/adapters/kiro-cli/CAPABILITIES.md)。

## 安装、更新与连接检查

原生 CLI 支持通过官方脚本安装（macOS / Linux：`curl -fsSL https://cli.kiro.dev/install | bash`；Windows PowerShell：`irm 'https://cli.kiro.dev/install.ps1' | iex`），插件在连接页提供一键首次安装及手动指引，并支持通过 `CODEXHOST_KIRO_COMMAND` 或自定义路径覆写可执行文件。

- **版本检查与更新**：通过 `kiro-cli --version` 与 `kiro-cli update --check` 读取当前版本与目标版本；可写的独立安装（如 `~/.local/bin/kiro-cli`、`~/.kiro/bin/kiro-cli`）允许执行 `kiro-cli update` 并回读确认版本变化。Homebrew、Nix、Snap 或系统只读路径回退为 `canUpdate: false` 并提示使用原安装器或包管理器更新；版本检查失败时返回 `latestVersion: "Unknown"` 与 `latestVersionKind: "unknown"`。
- **站内认证与账号槽位**：支持 `single-slot` 模式下的两种登录原语：
  - 设备码登录（`kiro-device`）：支持 AWS Builder ID（`--license free`）、Google / GitHub 社交登录（`--social google|github`）及 IAM Identity Center Pro（`--license pro --identity-provider <startUrl> --region <region>`），严格校验无凭据公网 `https:` Start URL 与 AWS Region 格式。登录完成后通过 `kiro-cli whoami --format json`（旧版回退纯文本 `whoami`）提取账号元数据。
  - API Key（`kiro-api-key`）：写入独立槽位并通过 `KIRO_API_KEY` 环境变量注入子进程。
  - 本地 `data.sqlite3` 的登录状态由只读查询 `auth_kv` 表判定，不以数据库文件存在作为已登录依据。登出或切换到 API Key 时优先执行 `kiro-cli logout` 并仅清理 `auth_kv` 表，保留 `conversations_v2`、`history`、`state` 等本地表；切槽与登出前校验 60 秒内活跃外部 `-wal` 冲突。
- **可用性与完整检查**：
  - `inspect({ purpose: "availability" })` 不启动 ACP 进程，仅做可执行文件发现与轻量认证检查（`KIRO_API_KEY`、只读 `data.sqlite3` `auth_kv`，必要时回退 `kiro-cli whoami --format json`），不污染完整检查缓存。
  - 完整 `inspect()` 启动短生命周期 ACP 握手：若 `initialize` 返回 `loadSession: false`、`authMethods` 包含 `kiro-login` 或 stderr 含未登录提示，立即返回 `authenticationRequired`，不回退到可能阻塞交互登录菜单的 `kiro-cli chat --list-models --format json`。已认证时优先通过免 Session 的 `_kiro/config/template` 拉取带逐模型 Effort 元数据的原生模型目录。

## Model、Thinking、权限模式与无人值守

- **Model 与 Thinking（Effort）**：目录与当前生效值来自 ACP `configOptions`（`model` 与 `effortLevel`）。写入经 `session/set_config_option` 发送并等待原生回执或同 Session `config_option_update` 确认；运行中或空闲时到达的 `config_option_update` 持续同步生效配置、模型目录（`session.modelCatalog()`）与 `session.state.changed`。`auto` 模型及 `hasEffort: false` 模型不提供 Effort 选项。配置请求超时会导致 Session 故障并关闭，避免继续以过期配置发送指令。
- **权限模式**：原生 ACP 的 `autopilot` 配置项对应 `autopilot`（自动执行，默认）与 `supervised`（人工监督），二者可实时切换。Agent 工作模式（`vibe`、`plan`、`spec`）通过 `session/set_mode` 与 `/kiro-vibe`、`/kiro-plan`、`/kiro-spec` 独立切换，不与权限模式混淆。
- **YOLO** 在完整检查发现 `_kiro/permissions/presets/list` 提供 `allow-all` 后才可选（已验证 Kiro CLI 3.14.0）。用户确认风险后，Adapter 在 `session/new` 或 `session/load` 请求中传入 `_meta.kiro.policyPreset: ["allow-all"]` 并开启 Autopilot。该[会话预设](https://kiro.dev/docs/permissions/#how-client-requested-presets-are-applied)可允许工作区外的文件访问，仅建议在隔离环境使用。Adapter 不写入 `permissions.yaml`。
- **切换与恢复** 依赖 Host 保存的选择。Kiro 历史中的 `autopilot: true` 无法区分普通自动执行和 YOLO。进入或退出 YOLO 时，Adapter 在空闲时用新的 ACP 进程加载同一 Session，重新应用模型和推理强度，原进程的临时授权可能丢失。加载失败时会话报错，需重新打开。
- **新会话偏好** 由客户端管理。Web 会记住草稿中选择的权限模式，之后的 Kiro 草稿可能沿用 YOLO。若只需临时放宽权限，可在已有会话中切换，并在新草稿发送前核对权限菜单。
- **无人值守委派** 仍返回 `unsupported`。V3 ACP 拒绝 `--trust-all-tools`，会话预设也保留强制询问、拒绝规则及 `sandbox_network` 限制。所有原生审批与问题仍交给用户处理。

## 输出投影、交互与命令

- **流式输出**：支持实时 `agent_thought_chunk`（投影为流式 `reasoning` Item，并过滤纯省略号占位文本）、`agent_message_chunk`（含原生 DSML 泄漏前缀过滤及 `commentary` / `final_answer` 阶段区分）、工具与命令执行、文件预览与提交态统一 Diff（`fileChange`）、自动与手动上下文压缩（`contextCompaction`）、以及 `session_info_update` 标题变更（`session.title.changed`）。
- **并发交互**：工具审批（含按会话/工作区作用域持久化的 consent 选项）映射为 `HostApprovalInteraction`；`_kiro/userInput` 与 `analyze-requirements` 类型的权限请求映射为 `HostQuestionInteraction`。支持乱序回答与严格参数校验，取消/关闭/故障时统一关闭全部待决交互。
- **命令目录**：静态提供 `/compact`、`/kiro-context`、`/kiro-usage`、`/kiro-plan`、`/kiro-spec`、`/kiro-vibe`，并合并 ACP `available_commands_update` 中的 steering 与 custom-agent 命令（过滤原生 `skill`）。查询与模式切换命令以 `ephemeral: true` 结算，不生成持久化历史 Turn 身份。
- **错误归一化**：解析 `_kiro/error/rate_limit` 通知与 `PromptResponse._meta.kiro.failureReason`（`cancelled`、`denied`、`error`）及 JSON-RPC 错误码，映射为标准 `rateLimited`（带 `resetsAt`）、`quotaExhausted`、`authenticationRequired`、`invalidRequest`、`unsupported` 或 `nativeFailure`。

## 历史、派生、子代理与用量

- **只读历史与无状态快照**：会话落盘位于 `~/.kiro/sessions/<workspaceHash>/<sessionId>/{session.json,messages.jsonl}`（`KIRO_HOME` 可覆写）。Adapter 级 `readSnapshot(input)` 与 Session 级 `readSnapshot()` 均直接只读解析本地记录与祖先压缩谱系，不启动 CLI。原生会话导入（`sessionImport`）沿用同一读取器发现有效本地会话。
- **Fork 与回滚**：通过原生 `session/fork`（带 `_meta.kiro.messageId` 检查点）支持同目录及跨目录 Fork、以及 `rollbackLastTurn`；派生后经 `session/load` 恢复并还原源会话的 Model、Effort 与 Autopilot 配置。唯一一轮已被压缩导致无前序边界时，回滚通过新建同配置空会话实现。
- **原生 Subagent**：将 `_meta.kiro.kind === "agent-subtask"` 的工具调用投影为 `subagentDelegation`，并通过父会话作用域的只读摘要提供 `subagents.readSnapshot`（ACP 不暴露子任务内部工具流）。
- **会话用量与账号额度**：
  - 会话级用量通过 `usage_summary`、`turn_completion` 与 `context_usage` 追踪原生 credits（按原生请求 ID 去重）与上下文占用比例。
  - 账号级额度（`inspectAccount()` / `credits()` / `refreshCredits()`）通过免 Session 的 `_kiro/account/getUsage` 有界查询获取套餐名（`planName`）、计费周期重置日（`billingCycleReset`）与 `CREDIT` 额度窗口，支持冷却缓存、显式刷新及切号失效清理；未登录、强刷失败或无缓存异常时安全降级为 `null`，非强刷的瞬时错误保留已有缓存。

## 不支持的能力与已知限制

- 不支持 `unattended-full-access` 无人值守委派（YOLO 仍可能触发原生审批）。
- 不支持原生同轮插话（`turn.steer`）、自主后台 Turn 观察（`autonomousTurns.observe`）、请求级 Token/费用计量（`usage.request`）与全局用量统计（`usageStatistics`）。
- 原生 Subagent 仅暴露任务提示与最终摘要，不暴露子任务内部步骤流。
