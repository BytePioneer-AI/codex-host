# MiniMax Code Harness

Codexhost 主发行包预装 MiniMax Code Harness 插件，不包含原生 CLI。插件启动官方 `mcode acp`，每个打开的 Session 使用一个 ACP v1 子进程。支持 `0.7.1` 及以上版本（不设版本上限）；CLI 版本须与 ACP 握手报告一致，握手协议和历史数据库结构也须通过校验。[能力与验证记录](../../../packages/adapters/minimax-code/CAPABILITIES.md)

## 安装与连接

按 [MiniMax Code 官方说明](https://github.com/MiniMax-AI/MiniMax-Code) 安装 CLI，用 `mcode --version` 核对版本，并在 MiniMax Code 中配置模型服务。服务要求登录时按提示运行 `mcode login`。连接页可指定启动路径，也可设置 `CODEXHOST_MINIMAX_CODE_COMMAND`。在 Windows 上，官方与标准 npm 的 `mcode.cmd` 会解析为直接启动 Node 和 CLI 入口。原生 CLI 的安装和更新由官方工具管理。

可用性检查只确认可执行文件与版本，不启动 ACP；成功结果按工作目录短暂缓存。完整连接检查打开一个临时原生 Session，读取原生模型、思考和权限选项后关闭；没有可用模型时会提示先配置模型服务。

## Session 与 Turn 身份

实时 Turn 的原生身份来自当前 ACP 进程观察到的 `agent_message_chunk.messageId`、`agent_thought_chunk.messageId` 或 `ask_user` 完成更新中的原生 `request_id`。插件按 `(session_id, msg_id)` 精确查询只读 SQLite journal。提问结合 Session 与原生请求 ID 核对请求表和 journal 中的 `ask_user` 工具结果。默认要求所有已观察 ID 指向同一原生 Turn。`0.8.x` 的 Prompt 响应可在 `_meta["minimax-code/turn"]` 声明初始 `turnId` 和有序的 `continuationTurnIds`。此时所有消息和提问都必须属于这条链，初始 Turn 须有用户输入，各段须由 ingress 确认完成，末段须匹配 Prompt 终态。完成事件引用初始 Turn，快照按 journal 分别呈现各段。非法声明或链外证据会产生 `protocolError`。普通 Prompt 和经 Model 执行的 Skill 即使成功，也必须能唯一关联 journal Turn，否则报协议错误。原生失败和取消保留各自的结果，缺少关联证据时省略 Turn ref。

历史快照从已验证的 Session 目录和 journal 读取，使用相同的原生 `turn_id`。journal 能保留已从 `messages.jsonl` 压缩移除的 Turn。插件检查规范数据根、workspace、目录、manifest 和 SQLite schema。数据根沿用 `MINIMAX_DATA_DIR`、`MAVIS_DATA_DIR` 或 `~/.minimax`。恢复前验证已知 Turn refs 及顺序，再调用原生 `session/load`，抑制历史回放通知。

首个输出前失败的 Prompt 可以通过原生 ingress 的进程归属记录关联。插件在发送前记录已有 Turn ID，仅接受新增、唯一、已失败且具有原始用户输入的 Turn；其 `pluginHookSession.ownership` 必须声明相同 Turn ID、已激活状态，以及当前 ACP 子进程 PID 的 `turn-lease` claim。这使 Host 能将失败结果与原生历史合并为一个回合。旧版缺少归属字段、归属不符或新增归属不唯一时仍省略 Ref，不使用输入文本或时间猜测身份。

## Composer 中的原生命令与 Skill

Composer 的目录来自 MiniMax Code 为当前原生 Session 发送的 ACP `available_commands_update`。首次加载要等原生 Session 启动并收到目录。预热只启动握手，原生 Session 会在首次 Prompt 时创建。Codexhost 可以复用同一 workspace 已发现的目录。每次通知整体替换该 Session 的目录，关闭 Session 后清空。`[Skill]` 条目显示为 Skill。`new`、`model`、`mcp` 等命令由公共规则过滤。

选中的命令或 Skill 以 `/名称 参数` 交给 MiniMax Code 的 Prompt 入口。`help`、`status`、`doctor`、`context`、`skills`、`usage`、`compact` 的直接响应显示为临时命令结果，没有原生 Turn ref。经 Model 执行的 Skill 仍按原生 journal 关联 Turn。Codexhost 的命令路由使用命令卡片，Skill 的原生 Turn 不会因此被提升为 Codexhost 对话历史。

## 能力边界

Model、Thinking 和权限模式来自原生广告与设置回执。权限模式仅作用于当前子进程。连接页与 Session 均使用原生 ACP 广告的选项。插件兼容旧版 `m:…` 和 `0.8.3+` 的 `<providerId>/<modelId>[#<variant>]`，Model ID 可含斜线。插件核对选项附带的 `_meta["minimax-code/model"]`。切到强制思考 Model 时使用其单项，切到同时广告 `#none-thinking` 和 `#thinking` 的 Model 时先选空变体；已选中的 Model 保留当前变体。原生拒绝空变体并返回 `Invalid model reasoning` 时，插件仅在有唯一的已广告非空变体时尝试该变体。

Codexhost 发起委派时使用 `unattended-full-access`。插件在新建 Session 后强制选择 `bypassPermissions` 并核对原生 `configOptions` 回执与 `effectivePermissionModeId`：调用方显式指定其他模式时返回 `invalidRequest`，原生未广告或未确认全放行时返回 `unsupported`。MiniMax Code `0.7.1` 的实机 ACP 验证中，新会话默认即为 `bypassPermissions`，全放行下执行 shell 命令不产生审批请求。

从 `0.7.8` 起，普通 Prompt 中形如 `Model replacement: requested …, served by ….` 的无 ID 文本会作为实时提示显示。提示不参与 journal 身份关联，其他普通无 ID 文本仍会触发协议错误。

插件支持文本与思考、ACP 工具输出、命令结果、ACP diff 和标准 `session/request_permission`。隔离实机验证了原生 `ask` 规则触发的 shell 审批及 Allow once 响应。快照从 journal 读取原生 shell 的输出和退出码，并保留有可验证统一 diff 的原生 `edit` patch。其他实时 ACP diff 不一定有对应的历史 patch。

原生 `ask_user` 的 ACP 表单可作为 Question 显示，并将用户答案返回给 MiniMax Code。`0.7.1` 可能在提问 Turn 完成前把答复留在原生队列。插件在发送答复前，通过当前 ACP 进程观察到的原生请求 ID 确认提问 Turn 的 ingress 已完成。同一 Prompt 再次提问时，仅用本段观察到的消息验证当前提问，最终归因使用整次 Prompt 的证据。等待最多 5 秒，期间继续接收 ACP 更新。超时会返回 `unavailable`，表单仍可重新提交或取消。原生接受答复后以独立 Turn 继续。该 Turn 的 Ref 通过快照可见，冷读和恢复使用同一个 Ref。

原生 `local_session_busy` 和并发 Prompt 错误映射为 `sessionBusy`。原生标明 `retryable: false` 时，Host 保留该标记。

其他 ACP 请求错误保留经过凭据脱敏的原生消息，例如服务返回的用量限制原因；不复制 RPC data、堆栈或子进程 stderr。Host 在同一运行时刷新失败历史时保留实时错误。Host 持久记录仍只保存错误类别；原生历史未提供具体原因时，重启后的历史只能显示通用错误。

会话用量来自 ACP `usage_update`。插件显示有效的已用上下文和窗口 Token 计数，以及可用的原生 USD 成本。缺失或无效的字段省略。请求级计量和全局用量统计尚未接入。

## 原生 Subagent

在父 Turn 中让 Model 使用 MiniMax Code 的原生 `task`。Codexhost 在发起委派的 Turn 中显示一张委派卡片；同一 Turn 发起的多个直属子会话聚合在该卡片内。原生 `task` 结果建立子会话与父 Turn 的关联，ACP 委派通知补充状态，并在后台任务于父 Turn 结束后变化时更新子会话状态。恢复父历史时使用原生 journal 工具结果和任务记录中的父 Turn ID；不会把委派树里的历史成员挂到新的 Turn。

从委派卡片打开子会话可只读查看其 `messages.jsonl` 中的用户与助手文本、推理、工具调用及结果和上下文压缩标记。插件使用父 Session 记录的规范数据根（包括会话级覆盖），核对工作目录和直属关系。SQLite 主库与子会话查询使用同一规则：没有 WAL（预写日志）等附属文件时才用不可变只读模式；存在附属文件时用普通只读模式读取尚未合并到主文件的记录。若活动数据库中还查不到子会话目录，仅在当前 ACP Session 已验证直属关联并报告创建时间时，才按该时间核实目录和 manifest。原生通知触发合并后的 transcript 刷新，不轮询存储。此入口不会启动子会话或写入原生存储，不支持发送消息、恢复或停止子会话。

## 会话导入

会话导入只读扫描 MiniMax Code 的数据根（`MINIMAX_DATA_DIR`、`MAVIS_DATA_DIR` 或 `~/.minimax`）中的 `v2/sqlite/runtime-state.sqlite` 和对应 Session 的 `messages.jsonl`，不启动 mcode、不复制 Transcript，也不改写原生文件。工作区路径先解析为真实路径并确认仍是目录，再复用恢复使用的 `readHistory` 校验 manifest、SQLite 结构、Session 身份和工作区；候选的 `cwd` 使用规范真实路径。数据根在读取时按需解析，并核对按候选工作区解析出的数据根与发现时一致，避免相对数据根下发现与恢复指向不同目录。

同一 Session ID 出现在多行、没有用户输入、清单或结构校验失败、工作区已失效的记录只跳过该行，不会让整页列表变成不可用；SQLite 行带有 `parent_session_id` 或 `session_kind` 时还会过滤掉原生 Subagent 行。`running` 始终为 `null`，因为 mcode 没有跨进程运行标记；导入前应在原生客户端关闭该会话。原生引用保存规范数据根（`mcode-data-root-v1`），打开后继续通过 ACP `session/load` 恢复同一原生 Session。

当前未提供 Fork、回滚或自主 Turn。MiniMax Code `0.7.1` 的 ACP Fork 只能复制当前 Session，并校验工作目录，接口没有指定历史 Turn 的检查点。接收委派所需的普通 Prompt、审批和提问回落已经验证，多成员端到端委派尚未验证。
