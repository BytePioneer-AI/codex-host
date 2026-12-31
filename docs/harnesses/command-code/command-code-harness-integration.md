# Command Code Harness

Codexhost 主发行包预装 Command Code Harness 插件（`packages/adapters/command-code`，界面名 Command Code），不包含原生 CLI。插件通过官方 `command-code acp`（`cmd acp` / Windows `cmdc acp`）接入，每个打开的 Session 使用一个 ACP v1 子进程，保留原生认证、项目配置、Taste、工具与权限引擎。原生 CLI 由 npm 包 `command-code` 安装。能力与验证记录见 [`CAPABILITIES.md`](../../../packages/adapters/command-code/CAPABILITIES.md)。

## 安装与连接

按 [Command Code 官方说明](https://commandcode.ai/docs/quickstart) 安装 CLI：

```sh
npm install -g command-code
```

CLI 需要 Node.js 22 或更高版本。安装包提供 `command-code`、`cmd` 和 Windows 专用 `cmdc` 入口；Windows 上 `cmd` 是系统命令解释器，插件不会把 `cmd.exe` 当作 Command Code CLI，自动发现只搜索 `command-code` 与 `cmdc`（POSIX 额外兼容 `cmd`）。连接页可指定可执行文件、安装目录（含 `bin/`）或 npm 包目录，也可设置 `CODEXHOST_COMMAND_CODE_COMMAND`。显式指定的路径不存在时报告未安装，不回退到其他安装。子进程使用 Host 的 Node Runtime PATH 与 `--no-auto-update`，不修改用户配置。

登录可运行 `command-code login`（Windows 可运行 `cmdc login`），或在连接设置的站内登录中保存 Command Code Studio 的 API Key 到 Host 账号槽位；激活槽位的 Key 通过 `COMMAND_CODE_API_KEY` 注入子进程，不拼入命令行参数。插件也读取环境中的 `COMMAND_CODE_API_KEY` 与原生 `~/.commandcode/auth.json` 用于状态展示；原生 CLI 凭据只读展示，不在 Host 内删除。

可用性检查只运行 `--version` 与 `status --json`，不启动 ACP；成功结果按工作目录短暂缓存。完整连接检查打开临时 ACP Session，读取原生 Model、Effort 和权限模式后关闭；未登录时返回 `authenticationRequired` 并提示先在终端完成登录。

## Model、Effort、权限模式与无人值守

连接页与 Session 的配置都来自原生 ACP 广告：

- Model 目录来自 `session/new` 的 `configOptions`（`model`），兼容 `provider/model`、冒号后缀等任意原生 ID；选择后通过 `session/set_config_option` 写入，并用返回的 `configOptions.currentValue` 与 `config_option_update` 确认。
- Effort 来自 `effort`（`category: thought_level`）。原生 Effort 选项随当前 Model 变化，切换 Model 后目录与当前值整体刷新；当前 Model 无 Effort 选项时声明不可选。切到新 Model 时执行顺序为 Model → Effort → 权限模式。
- 权限模式来自 `modes`：`default`（Standard）、`auto-accept`（Accept Edits）、`plan`、`dont-ask`、`bypass`（Bypass Permissions，危险）。插件保留原生标签与描述，并为已知模式提供中文翻译。权限模式是 Session/子进程级实时配置，通过 `session/set_mode` 修改并等待 `current_mode_update` 确认。
- `unattended-full-access` 在新建 Session 后选择并核对 `bypass`；同时指定其他权限模式会在启动原生进程前返回 `invalidRequest`，原生未广告或未确认 `bypass` 时返回 `unsupported` 并关闭 Session。不通过猜测 CLI 启动参数实现无人值守。

## Taste

Command Code 的 Taste 由原生 CLI 管理，插件原样沿用，不强制关闭也不复制一套 Host 状态：

- CLI 自动读取全局 `~/.commandcode/taste/taste.md` 与项目 `<cwd>/.commandcode/taste/taste.md` 作为当前 Taste 内容；`tasteLearning` 开关按 `.commandcode/settings.local.json` → `.commandcode/settings.json` → `~/.commandcode/config.json` 的优先级解析，默认开启。
- 在交互式终端使用 `/taste`、`command-code taste enable|disable`（或 `npx taste …`）与 `command-code config set taste-learning …` 管理 Taste 包与学习开关；项目/全局 Taste 文件也可直接编辑。
- Command Code 的 ACP 服务端没有逐 Session 的 Taste 选择器或配置项，因此插件不伪造宿主下拉项；启动 ACP 时只附加 `--no-auto-update`，不传 `--skip-onboarding`，也不覆盖 Taste 或模型配置。切换项目工作区即切换项目级 Taste 文件。

## Session 与 Turn 身份

- `create` 调用 `session/new` 并依次应用请求的 Model、Effort、权限模式，每项等待原生确认。
- `resume` 先按原生数据目录与工作目录校验 `~/.commandcode/projects/<project>/<sessionId>.jsonl` 存在且属于该工作区，再调用 `session/resume`（旧版没有时退回 `session/load`，丢弃回放通知），保留原生恢复的配置；Host 传入的旧配置提示不会覆盖权威原生状态。
- `fork` 与 `rollbackLastTurn` 没有 ACP 接口，返回 `unsupported`。
- 命令目录来自 `available_commands_update`，经公共 `LiveHarnessCommandCatalog` 过滤掉 Desktop 拥有的命令，保留原生自定义命令与 Skill 命令（如 `/review`、`/skill:config`）；执行时以 `/name 参数` 作为 Prompt 发送。
- Prompt 期间的原生输出通过 `AcpTurnOutput` 投影：文本、思考、命令（`shell_command`、`powershell` 等，输出与退出文本）、`edit_file`/`write_file` 的结构化 diff（`fileChange`，含统一 diff）以及其他工具调用。原生的待办 `plan` 更新没有公共 Item，不投影。
- 原生审批走 `session/request_permission` 的标准选项（Allow once / Always allow / Reject / Always reject），映射为 Host Approval。Command Code 把 `ask_user_question` 也放在同一方法中：所有选项为 `allow_once` 且 ID 形如 `option_<n>`，工具类型为 `other`，`rawInput` 携带 `question` 与选项标签；插件把它映射为单选 Host Question 并把所选 `option_<n>` 原样返回。原生 ACP 桥不提供多选、自由输入或表单预填。
- 取消分三段：Prompt 写出前取消直接以 cancelled 结束；进行中发送 `session/cancel`，10 秒未结算则关闭进程并报告故障；Prompt 已结算后取消不改变原生结果。
- Turn 身份取本轮首条可见用户 Prompt 在原生转录中的 `meta.messageId`，记为 `u:<messageId>`。Prompt 完成后有界等待转录写入并据此返回 Native Turn Ref；普通 Prompt 超时未观察到转录时以 `identityPending` 交 Host 下次历史对齐，无转录的斜杠命令（如 `/compact`）以 `ephemeral` 结算。失败/取消的 Prompt 尽力关联已写入的原生身份。

## 只读历史与快照

`readSnapshot` 不启动 CLI，直接读取原生 V3 `.jsonl` 会话转录，按 `meta.source === "user"` 的可见用户消息切分 Turn，与实时 Turn 使用同一 `u:<messageId>` 身份。历史投影包含文本、思考、命令输出、`edit_file`/`write_file` 的统一 diff、其他工具输出、同轮插话（`source: "steering"` 显示为 `userMessage` Item）与 `contextCompaction`；`isMeta`/`isSummary` 隐藏消息跳过。历史 Turn 的终态在原生转录中没有记录，返回 `unknown` 并在 Host 对齐时采用实时结果。

转录格式只支持 V3；更旧版本由原生 CLI 在恢复时迁移后再读取。缺少会话文件、工作目录不匹配或会话 ID 非法分别返回 `sessionNotFound` / `invalidRequest`。`readSnapshot` 会校验工作目录与转录头部 `cwd`（Windows 大小写不敏感，符号链接按真实路径回退比较）。

## 错误、用量与关闭

- ACP 错误与原生错误统一归一化：未认证（`-32000` 或认证消息）→ `authenticationRequired`；额度/积分不足→ `quotaExhausted`；429→ `rateLimited`；`-32602`→ `invalidRequest`；`-32601`→ `unsupported`；未知 Session→ `sessionNotFound`；并发 Prompt→ `sessionBusy`；超时或 5xx→可重试 `unavailable`；其余保留脱敏后的原生消息。
- 会话用量来自 ACP `usage_update`：显示有效的已用上下文与窗口 Token，以及带 `costSource: "native"` 的 USD 成本；缺失或无效字段省略。没有请求级计量、缓存率或全局用量统计。
- 账号额度使用当前活跃凭据，通过只读的 Command Code 账单接口读取。额度卡片展示服务端返回的 5 小时和周窗口，以及可用余额。已验证的 Go 套餐显示 10 积分月度窗口，重置时间来自订阅周期。其他套餐只展示已知余额和窗口，不推算未返回的月度上限。
- `close` 幂等：取消待决交互与进行中的 Turn、尝试原生 `session/close`、关闭子进程并结束输出流。

## 不支持的能力

Fork、跨目录 Fork、回滚、会话导入、原生 Subagent 转写/委派卡片、自主 Turn、运行中插话（steer）、请求级计量、全局用量统计、浏览器/终端站内登录流程均未提供。子代理任务只作为普通工具调用显示；Taste 由原生配置与文件管理，不是宿主可选项。

## 已知限制

1. 本机真实账号额度不足，真实 Prompt 只验证了 `quotaExhausted` 错误映射；完整模型回合、审批与提问由合成 CLI 夹具覆盖，尚未在已登录且有额度的账号上完成真实端到端验收。
2. Command Code ACP 的 `ask_user_question` 只支持选项单选；多选与自由文本没有原生 ACP 表达。
3. 历史读取仅支持 V3 转录；未在旧版本 CLI 上验证兼容性。原生 CLI 版本须与 ACP 握手 `agentInfo.version` 一致，否则拒绝连接。
4. 原生 `session/resume` 的配置恢复（Model/Effort/权限模式）以 CLI 实际恢复结果为准；插件不重放历史配置。权限模式在原生恢复后若为 `default`，界面会如实显示原生值。
