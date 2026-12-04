# MiniMax Code Harness 用户插件

MiniMax Code 作为独立 Harness 接入 Codexhost。插件启动官方 `mcode acp`，每个打开的 Session 使用一个 ACP v1 子进程。当前仅接受原生 CLI 和握手都报告 `0.7.1` 的安装。验证使用 Windows 官方安装和隔离的 loopback Provider。[能力与验证记录](../../../packages/adapters/minimax-code/CAPABILITIES.md)

## 构建与安装

在仓库中运行 `node packages/adapters/minimax-code/scripts/build-user-plugin.mjs <输出目录>`。输出是包含 `manifest.json` 和 `plugin.mjs` 的独立 ESM 插件。把输出复制为本地用户插件根目录下的 `minimax-code`，再启用它。插件安装路径、启用配置和信任边界见 [Harness 插件系统](../../architecture/harness-plugin-runtime.md)。

单独安装 MiniMax Code `0.7.1`，用 `mcode --version` 核对版本，并在 MiniMax Code 中配置 Provider。使用 MiniMax 账号时，按官方说明运行 `mcode login`。插件通过原生 CLI 检查版本并枚举 Provider。连接页可指定启动路径，也可设置 `CODEXHOST_MINIMAX_CODE_COMMAND`。在 Windows 上，官方 `mcode.cmd` 和标准 npm `mcode.cmd` 会解析为直接启动 Node 与 CLI 入口。CLI 安装、账号登录和版本更新由官方工具管理。[MiniMax Code 官方说明](https://github.com/MiniMax-AI/MiniMax-Code)

## Session 与 Turn 身份

实时 Turn 的原生身份来自当前 ACP 进程观察到的 `agent_message_chunk.messageId`、`agent_thought_chunk.messageId` 或 `ask_user` 完成更新中的原生 `request_id`。插件按 `(session_id, msg_id)` 精确查询只读 SQLite journal。提问结合 Session 与原生请求 ID 核对请求表和 journal 中的 `ask_user` 工具结果。所有已观察 ID 必须指向同一原生 `turn_id`，并由原生 ingress 确认相应终态。普通 Prompt 和经 Model 执行的 Skill 即使成功，也必须能唯一关联 journal Turn，否则报协议错误。原生失败和取消保留各自的结果，缺少关联证据时省略 Turn ref。

历史快照从已验证的 Session 目录和 journal 读取，使用相同的原生 `turn_id`。journal 能保留已从 `messages.jsonl` 压缩移除的 Turn。插件检查规范数据根、workspace、目录、manifest 和 SQLite schema。数据根沿用 `MINIMAX_DATA_DIR`、`MAVIS_DATA_DIR` 或 `~/.minimax`。恢复前验证已知 Turn refs 及顺序，再调用原生 `session/load`，抑制历史回放通知。

## Composer 中的原生命令与 Skill

Composer 的目录来自 MiniMax Code 为当前原生 Session 发送的 ACP `available_commands_update`。首次加载要等原生 Session 启动并收到目录。预热只启动握手，原生 Session 会在首次 Prompt 时创建。Codexhost 可以复用同一 workspace 已发现的目录。每次通知整体替换该 Session 的目录，关闭 Session 后清空。`[Skill]` 条目显示为 Skill。`new`、`model`、`mcp` 等命令由公共规则过滤。

选中的命令或 Skill 以 `/名称 参数` 交给 MiniMax Code 的 Prompt 入口。`help`、`status`、`doctor`、`context`、`skills`、`usage`、`compact` 的直接响应显示为临时命令结果，没有原生 Turn ref。经 Model 执行的 Skill 仍按原生 journal 关联 Turn。Codexhost 的命令路由使用命令卡片，Skill 的原生 Turn 不会因此被提升为 Codexhost 对话历史。

## 能力边界

Model、Thinking 和权限模式来自原生广告与设置回执。权限模式仅作用于当前子进程。连接页只列出 CLI 返回的可用 Provider 和 Model，Session 使用 ACP 广告。MiniMax Code `0.7.1` 的 ACP 可以广告 M4 等 Model 的空变体和 Thinking 变体。原生拒绝空变体并返回 `Invalid model reasoning` 时，插件仅在有唯一的已广告非空变体时尝试该变体。

插件支持文本与思考、ACP 工具输出、命令结果、ACP diff 和标准 `session/request_permission`。隔离实机验证了原生 `ask` 规则触发的 shell 审批及 Allow once 响应。快照从 journal 读取原生 shell 的输出和退出码，并保留有可验证统一 diff 的原生 `edit` patch。其他实时 ACP diff 不一定有对应的历史 patch。

原生 `ask_user` 的 ACP 表单可作为 Question 显示，并将用户答案返回给 MiniMax Code。`0.7.1` 可能在提问 Turn 完成前把答复留在原生队列。插件在发送答复前，通过当前 ACP 进程观察到的原生请求 ID 确认提问 Turn 的 ingress 已完成。等待最多 5 秒，期间继续接收 ACP 更新。超时会返回 `unavailable`，表单仍可重新提交或取消。原生接受答复后以独立 Turn 继续。该 Turn 的 Ref 通过快照可见，冷读和恢复使用同一个 Ref。

会话用量来自 ACP `usage_update`。插件显示有效的已用上下文和窗口 Token 计数，以及可用的原生 USD 成本。缺失或无效的字段省略。请求级计量和全局用量统计尚未接入。

## 原生 Subagent

在父 Turn 中让 Model 使用 MiniMax Code 的原生 `task`。Codexhost 在发起委派的 Turn 中显示一张委派卡片；同一 Turn 发起的多个直属子会话聚合在该卡片内。原生 `task` 结果建立子会话与父 Turn 的关联，ACP 委派通知补充状态，并在后台任务于父 Turn 结束后变化时更新子会话状态。恢复父历史时使用原生 journal 工具结果和任务记录中的父 Turn ID；不会把委派树里的历史成员挂到新的 Turn。

从委派卡片打开子会话可只读查看其 `messages.jsonl` 中的用户与助手文本、推理、工具调用及结果和上下文压缩标记。插件以 `mode=ro&immutable=1` 读取 SQLite，核对数据根、工作目录及直属关系。运行中的 SQLite 尚未 checkpoint 时，仅在当前 ACP Session 已验证直属关联并报告原生创建时间的情况下，按该时间验证并读取确切的子会话目录和 manifest。原生通知触发合并后的 transcript 刷新，不轮询存储。此入口不会启动子会话或写入原生存储，不支持发送消息、恢复或停止子会话。

当前未提供无人值守执行、Fork、回滚、会话导入或自主 Turn。MiniMax Code `0.7.1` 的 ACP Fork 只能复制当前 Session，并校验工作目录，接口没有指定历史 Turn 的检查点。接收委派所需的普通 Prompt、审批和提问回落已经验证，多成员端到端委派尚未验证。插件构建与本地启用独立于 Codexhost 发行包。
