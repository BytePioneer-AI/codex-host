# OMP 原生交互与本地命令

OMP 以原生 `--mode rpc-ui` 启动。提问与工具审批使用 `extension_ui_request` / `extension_ui_response`；原生协议转换位于 `packages/adapters/omp`，Host 只消费公共 Adapter 事件。

## 提问

必须使用 `rpc-ui`：普通 `rpc` 虽能转发扩展产生的 UI 请求，但启动时不创建内置 `ask` 工具，也不连接该工具的 UI Context。只验证扩展提问事件不能证明模型可调用 `ask`。`rpc-ui` 使用同一 RPC 协议，并启用原生交互工具；同时按 OMP 自身规则禁用 PTY，适配外部 UI。

原生 `select`、`confirm`、`input`、`editor` 分别映射为单选、确认、单行文本、多行文本问题。`select.options` 保留原生字符串作为响应值；对齐的 `optionDetails[].description` 作为选项说明展示，缺失时兼容旧版本。非法类型或长度不匹配属于协议错误，不能把说明绑定到错误选项。

新版 OMP 用一次 `form` 请求发送整张 `ask` 表单。Host 将问题和选项显示在现有提问界面，不执行 HTML、不加载外部资源。单选、多选、文本和布尔卡片按原生字段名一次性回传 `data`；选项使用原始值而非显示文字。支持的单选、复选组可填写 “Other”。默认选项只作提示，不代替用户作答。密码框等不能安全展示的表单会取消。旧版逐项 `select`、`input`、`editor` 仍逐项回答。

用户取消返回 `cancelled: true`，Host 超时另带 `timedOut: true`。OMP 发来 `cancel` 时只关闭 `targetId` 对应的问题，不再回传答案。是否在超时后采用默认值由 OMP 决定。

## 工具审批

带 `approval: true` 的原生 `select` 按 OMP 提供的授权范围显示。只允许一次时，若同时提供 `Approve Once` 与 `Approve`，回传 `Approve Once`，不保存授权。未标记的旧版请求仅将精确的 `Approve` / `Deny` 二选一视为审批。无法识别范围的选项保留原文供用户选择。

## 取消回合

原生 `abort` 会等待工具、持久化及延后工作退出，Adapter 默认允许 30 秒确认取消，长于 Host 插话替换的 20 秒等待界限。Host 等待超时本身不能证明原生 Session 已故障；真正未在 Adapter 界限内结束的取消仍会报告故障并清理进程。

普通取消保留 `agent_end` 与 `get_state` 的完成确认。对于已经暂停等待后台任务，或尚未开始执行的回合，原生取消可能不再产生新的 `agent_end`。收到取消成功回包后，Adapter 查询原生 `get_state`，仅在 `isStreaming: false`、`isSettled: true` 且没有已报告的后台任务、排队消息或压缩时结束取消。`session_settled`、`agent_start` 和等待期间每 250 毫秒一次的串行查询会重新核对；通知到达时若查询尚未返回，下一次查询会覆盖这个窗口。原生后台任务投递结果后可能自动启动新的生成，即使之前的 `abort` 已成功；Adapter 在原有 30 秒界限内再次取消这些生成，仍需原生状态确认。单独的取消回包或停止流式输出不能视为完成。旧 OMP 未提供 `isSettled` 时保留已收到的结束事件作为确认条件。回合结束、故障或关闭时清理重查定时器，不影响后续回合。

并发的关闭调用共同等待同一个进程清理 Promise，避免取消失败后恢复会话时把“已停止接收命令”误当作“旧进程已退出”。

OMP 18.4.3 的 `abort` 不取消会话拥有的后台作业。长时间 Bash 作业被 `wait` 观察时，停止 `wait` 会重新允许后台结果投递；单纯重复 `abort` 或重新载入同一文件不能停止该作业。取消已获原生确认、没有流式生成、工具执行、压缩或排队消息，且原生状态明确仍有后台工作时，Adapter 校验持久化文件的会话标识和 cwd，再执行一次原生 `new_session` 清理拥有的后台工作，随后用 `switch_session` 恢复原文件。这个原生运行状态重置不作为新的 Host 聊天发布；恢复后必须保持原会话标识和文件，并通过原生选择命令恢复已知模型与思考设置，再确认完全空闲才报告取消完成。扩展拒绝重置/恢复、配置恢复失败、后台工作仍未停止都保留真实故障及原有 30 秒界限。没有持久化文件或存在排队消息、压缩时不执行此恢复。

## 空闲时的子任务通知

`subagent_lifecycle`、`subagent_progress` 和 `subagent_event` 来自 OMP 的子任务事件总线，本身没有 Root 执行或原生 Turn 身份。父回合结束后，Adapter 仅发送会话级 `subagent.state.changed` / `subagent.transcript.changed`，不为这些通知创建普通或 ephemeral 自主回合。聊天末轮及其 Fork/Rollback 边界仍由真实原生历史决定。OMP 的 `branch(entryId)` 只接受用户消息，并在其之前派生；末轮 Fork 使用原生启动副本。

## 故障后的聊天分支

Host 创建聊天分支前会刷新源会话历史。OMP 会话故障后仍允许读取已经保存的历史：先等待原生写入进程关闭，再核对文件头的会话标识及 cwd，直接读取文件中的真实 Entry 和 checkpoint。此操作不重新启动源会话、不接受新的回合，也不清除原有故障。文件缺失、身份不匹配或进程清理失败仍返回错误。这样取消故障不会阻止从已有历史创建独立分支；同工作区和新工作树复用既有 OMP 原生 fork/cwd 绑定逻辑。

取消与分支的原生依据：OMP [v18.4.3 AgentSession](https://github.com/can1357/oh-my-pi/blob/v18.4.3/packages/coding-agent/src/session/agent-session.ts) 中的 `abort`、`newSession`、`switchSession` 和会话拥有的异步作业清理；[原生 RPC 命令](https://github.com/can1357/oh-my-pi/blob/v18.4.3/packages/coding-agent/src/modes/rpc/rpc-mode.ts)。隔离 localhost 模型探针覆盖真实后台 Bash → `wait` → 取消 → 下一回合，以及同目录和跨目录 fork 的历史前缀与独立身份。故障后历史读取另有文件夹具回归，覆盖身份/cwd 不匹配及关闭失败；这些测试不等同于完整 Desktop UI 验收。

## 不调用 Agent 的本地命令

`/context` 是本地文本报告，加入 OMP 的实时命令目录；其他内置终端命令仍不开放，`/compact` 保留专用处理。动态扩展命令也可能只在本地执行，不能从命令名推断是否启动 Agent。

- 同步 `response.prompt.data.agentInvoked: false`，或与当前请求 ID 匹配的异步 `prompt_result.agentInvoked: false`，确认本地操作结果；本地成功、失败和取消分别映射为对应终态，仍需确认整个 Session 空闲。没有原生 run 的本地操作不等待 `agent_end`；当前回合另有 `agent_start` 时，须等该 run 自身的终结事件，保留本地结果及 `agentInvoked: false` 身份。
- `command_output.text` 沿既有文本增量路径展示。该原生帧没有请求 ID，只归属当前串行、尚未完成的 Prompt；空输出也可合法完成。协议分块 ID 不作为 Prompt 或历史身份。
- 未创建原生 User Entry 的本地操作使用公共 `turn.completed.ephemeral: true`，结束活动状态但不写入历史或伪造 Checkpoint。首次 `/context` 后，OMP 可能已公布历史文件路径但尚未创建文件；仅新建会话且原生消息确认为空时接受空历史，恢复会话或已有消息时仍保留文件缺失错误。
- 普通模型轮次仍等待终结性的 `agent_end` 和空闲状态确认；后台任务仍在执行时继续等待，不把 `agent_end` 后仍 streaming 直接判为故障。`session_settled` 没有 Turn 身份，不能单独结束新回合；通知先于状态更新时做一次有界串行重查，不永久轮询或推定完成。`abort` ACK 只表示接受取消，取消完成还必须满足上文的原生状态确认规则，不能仅凭 ACK 结束。缺失或为真的 `agentInvoked` 不走本地完成路径。

本地命令核查版本为 OMP `18.4.10`，依据其 [RPC 协议](https://github.com/can1357/oh-my-pi/blob/v18.4.10/docs/rpc.md)。实际运行已编译的 Adapter、真实 OMP 和隔离 localhost 模型服务，验证同一会话依次完成 `/context`、异步本地扩展命令、普通模型轮次、运行中模型取消及取消后的 `/context`。两个本地命令均未请求模型；普通与取消轮次保留真实原生身份。另有 Host 协议回归覆盖非持久化历史和后续轮次。该验证未操作 Codex Desktop GUI，不等同于实际 Desktop 界面验收。

## 原生依据与验证边界

- [OMP 19.5.1 RPC](https://github.com/can1357/oh-my-pi/blob/v19.5.1/packages/coding-agent/src/modes/rpc/rpc-mode.ts)：`requestRpcFormDialog`、`parseFormDialogResponse` 和 `requestRpcDialog` 定义表单提交、超时和撤销。
- [OMP 工具审批](https://github.com/can1357/oh-my-pi/blob/v19.5.1/packages/coding-agent/src/tools/approval.ts)：`approvalChoiceLabels` 与 `approvalAnswerForChoice` 定义原生授权范围。
- [旧版 Ask](https://github.com/can1357/oh-my-pi/blob/b4e8e856ad40294167679a3f88417c07429fe59b/packages/coding-agent/src/tools/ask.ts)：RPC 使用 select/editor 组合提问流程。
- [权限说明](https://github.com/can1357/oh-my-pi/blob/main/docs/approval-mode.md)：权限策略属于 OMP。

聚焦测试覆盖选项说明、非法元数据、有效/非法/重复答案、原生取消与超时回包，以及既有审批行为。另在隔离临时目录运行 OMP 18.0.6 原生 RPC 扩展命令，实际收到带 optionDetails 的 select，返回 JSON 选项后获得原生成功通知；该探针不发起模型请求。合成进程测试与原生 RPC 探针不等同于真实模型或 Desktop 全链路验收。

`CODEXHOST_OMP_NATIVE_TEST_COMMAND` 指向已安装的 OMP。原生回归测试使用隔离 Agent 目录和 localhost 模型夹具，按原生 `ask` 的工具定义发送表单或旧版问题，检查 Host 选择的答案是否进入下一次模型请求，不调用外部模型。
