# Doubao Harness 接入

`doubao` 插件（`packages/adapters/doubao`，界面名 Doubao）把官方豆包 CLI 作为外部 Harness Thread 运行。插件只通过公共 Adapter 契约工作，组合 `@codexhost/adapter-acp` 的 `AcpProcess`、`AcpSessionRouter`、`AcpTurnOutput`、`AcpInteractions` 和 `groupReplayTurns`；能力清单见 [`CAPABILITIES.md`](../../../packages/adapters/doubao/CAPABILITIES.md)。

## 原生接口

| 用途 | 原生接口 | 说明 |
| --- | --- | --- |
| 会话、Turn、配置、历史回放 | `doubao acp serve`（ACP v1，stdio） | 每个 Session 一个进程，进程 cwd 即 Session cwd |
| 安装与版本 | `doubao --version`、npm `@bytedance/doubao-cli` | 只在识别出的全局 npm prefix 中更新 |
| 登录状态 | `doubao auth status` | 未登录时 stderr 输出 `login_required: …`，退出码 4 |
| 模型目录 | `doubao model list --json` | `{ok,result:{type:"model_list",models:[{id,name,is_default,efforts,default_effort}]}}` |
| 导入列表 | ACP `session/list`（不带 cwd） | 返回本设备 Session 的 ACP ID |

CLI 发现顺序：`CODEXHOST_DOUBAO_COMMAND` → PATH → npm 全局与 Node 版本管理器目录。显式指定的路径不存在时报告未安装，不回退到其他安装。子进程环境带上 npm 启动器自身的 `DOUBAO_CLI_NO_UPDATE_CHECK=1`，避免启动前查询 registry；启动器只在三个 stdio 都是终端时才提示更新，ACP 管道不受影响。

## 检查（inspect）

- 未找到 CLI：`notInstalled`。
- `auth status` 报告 `login_required`：`unavailable` + `authenticationRequired`，消息含 CLI 版本，例如 `Doubao CLI 2.39.2 is not logged in`。
- `purpose: "availability"` 只运行 `--version` 与 `auth status`，返回空目录。
- 完整检查再读取 `model list --json`：每个模型的 `efforts` 成为 `supportedThinkingOptionIds`，默认模型的 `default_effort` 成为默认 Thinking；同时提供权限模式目录。目录属于登录账号，按 `purpose` 缓存，`refresh` 重新读取；失败结果不缓存，登录后无需手动刷新。

## Session

- `create`：`session/new` 后依次应用请求的 Model、Thinking、权限模式，每项都等原生确认。原生在第一次 prompt 后才把 Session 绑定到云端会话，预热创建的 Session 不在原生侧留下空会话，也不能在首个 Turn 前恢复。
- `resume`：`session/load` 回放历史，原生同时恢复该 Session 保存的模型、推理强度和权限，Host 传入的配置提示不再覆盖。`session/load` 要求与原 Session 相同的 cwd。
- `fork`、`rollbackLastTurn`：原生没有对应操作，返回 `unsupported`。

### 配置

| Host 配置 | 原生写入 | 确认依据 |
| --- | --- | --- |
| Model | `session/set_config_option`（`model`） | 返回的 `configOptions` 中 `currentValue` |
| Thinking | `session/set_config_option`（`effort`，`thought_level`） | 同上；当前模型不可调时声明不可选 |
| 权限模式 | `session/set_mode` | 原生先校验权限真正生效，再发送 `current_mode_update` |

权限模式 `default`、`auto`、`plan`、`bypass_permissions` 分别对应原生权限级别 always ask、ask when risky、计划模式（always ask）和 allow all。可选模式以 Session 返回的 `availableModes` 为准。Turn 运行中原生会以 busy 拒绝配置写入，插件原样返回 `sessionBusy`。

### 无人值守

`unattended-full-access` 以 `doubao acp serve --permission-mode bypass_permissions` 启动并核对 `currentModeId`；未生效时调用 `session/set_mode` 再核对，仍不是 `bypass_permissions` 则关闭进程并返回 `unsupported`。同时指定其他权限模式时拒绝创建。插件不使用 `-y/--yolo`：它与 `--permission-mode` 互斥，且没有可核对的原生回执。

### Turn 与取消

- 输出由 `AcpTurnOutput` 投影：文本、思考、命令（`kind: execute`，命令取 `rawInput.command`）和其他工具。原生把编辑 diff 作为文本内容放在只有一个 `locations` 的编辑工具里；内容是标准 unified hunk 时另外产生 `fileChange`，`sourceItemIds` 指向该工具。结构化 ACP diff 由 `AcpTurnOutput` 产生 `fileChange`。原生 `plan` 更新没有公共 Item，不投影。
- `AcpProcess` 按线序投递更新，prompt 响应之前的尾部更新都归入本轮；Turn 任务结束前 Session 保持 busy。
- 取消分三段：prompt 写出前取消直接以 cancelled 结束、不发原生请求；prompt 进行中发送 `session/cancel`，10 秒内未结算则关闭进程并报告故障；prompt 已结算后取消不改变原生结果。
- 审批与提问使用 `AcpInteractions`。初始化声明 `elicitation.form`，原生提问才会走 `elicitation/create`；否则豆包会把问题转为文本并中断 Turn。拒绝或取消提问时，原生会取消当前 Turn。
- 动态斜杠命令来自 `available_commands_update`，经 `LiveHarnessCommandCatalog` 合并并排除 Desktop 拥有的命令，执行时作为 `/name` prompt 发送。

### Turn 身份与快照

原生在流式和回放的文本块上都带历史消息 ID（`messageId`），流式改写追加 `/<修订号>`。`nativeTurnKey` 取本轮第一条助手消息（含思考）的 ID 去掉修订后缀，记为 `m:<id>`；没有文本时取第一个工具调用 ID（`t:<id>`）。回放分组在此之后依次退回用户消息 ID（`u:<id>`）和组序号（`p:<n>`，仅用于没有任何原生 ID 的历史，历史变化时可能移位）。成功但没有任何原生 ID 的 Turn（例如 `/compact`）以 `ephemeral` 完成。身份不作为 Fork 检查点。

`readSnapshot()` 返回打开时的原生回放加上本进程已完成的 Turn，不重新加载、不触发 Agent；回放 Turn 的 outcome 为 `unknown`，因为原生历史不记录每轮的停止原因。

## 导入

`doubao --list` 与 `--export` 使用云端会话 ID（纯数字），而 `session/load` 只接受 ACP 会话 ID（ACP 创建的 UUID，或 CLI 会话首次被列出时生成的 `conversation-<id>`）。ACP 创建的 Session 无法从 `--list` 反查其 UUID，因此导入使用 ACP `session/list`：候选、`nativeRef` 与恢复使用同一个 ID。不带 cwd 时原生只列出本设备的 Session，其他设备的会话不出现在导入页。

## 不支持的能力

Fork、跨目录 Fork、回滚、原生 Subagent 转写、会话用量与请求级计量、全局用量统计、账号额度、运行中插入（steer）和向下委派均无原生出口。原生 ACP 不在 prompt 之外推送输出，没有自主 Turn。

## 待登录态复验

以下行为已按 2.39.2 原生源码实现，并由模拟测试覆盖，尚未在已登录账号上实测：

1. 回放与 prompt 中 `messageId` 的稳定性，以及据此得到的 Turn 身份在恢复后能否对齐。
2. 取消时序：`session/cancel` 后 prompt 返回 `cancelled` 的耗时与尾部更新。
3. 权限模式与 `bypass_permissions` 的实际生效。
4. `_ext/session/executing_session` 的返回内容（源码为 `{hasExecutingSession, sessionId, title}`）；插件当前不使用该扩展。
