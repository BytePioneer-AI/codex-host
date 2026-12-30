# 回合完成后的过程折叠

Codex Desktop 在回合完成后，会把最终回复之前的推理、命令和工具调用折叠到“Worked for …”分隔条后面。本文记录外部 Harness Thread 如何获得这一行为。

## Desktop 的判断条件

Desktop 只在同时满足以下条件时允许折叠（依据 Codex Desktop 26.924.2738.0 前端代码）：

- 回合最后一条 Agent 消息的 `phase` 为 `final_answer`，且有内容；
- 回合没有被取消；
- 最终回复之前存在可折叠的条目。

Desktop 处理 `turn/completed` 时只读取状态、错误和耗时，不读取其中的 `items`；`item/completed` 按条目 id 替换已有条目。分隔条有耗时时显示“Worked for {time}”，没有耗时时显示“{count} previous messages”，两者都可以折叠。

## 最终回复阶段的来源

`HostAgentMessageItem.phase` 由 Adapter 给出时始终优先。Adapter 未给出时，Protocol Core 按以下规则推断（`packages/protocol-core/src/final-answer-phase.ts`）：

- Desktop 把该回合显示为已完成：实时回合成功结束，或历史回合结果为 `succeeded` / `unknown`（即 `historicalStatus` 为 `completed`）；
- Desktop 可见的最后一个条目是 `agentMessage`，其自身结果为成功且文本非空；
- 满足时把该消息投影为 `final_answer`，其余消息保持 `phase: null`。推断只影响消息阶段，不改变回合结果。

历史回合的 `unknown` 表示原生历史没有记录终止证据，而不是失败或取消；有证据时 Adapter 会给出 `failed` 或 `cancelled`。Hermes 与 Cursor CLI 的历史不记录回合结果。Grok、CodeBuddy / WorkBuddy、Kiro CLI、Kimi Code、Qoder、Pi、OMP、OpenCode 仅在缺少终止证据时给出 `unknown`；DeepSeek Harness 不产生 `unknown`。Claude Code 的会话记录不保存 SDK Result：末条根级 assistant 带终态 stop_reason（`end_turn` / `stop_sequence`）且其后无未处理插话或工具结果时判 `succeeded`，其余保持 `unknown`。

“可见条目”按 Desktop 实际收到的顺序计算：Todo 工具、无法解析的文件写入工具和空 Reasoning 不计入；同一回合的文件变更合并为一个汇总条目，位置在首次文件变更处。

两条投影路径使用同一规则：

- 实时回合：`CodexTurnProjector` 在 `turn/completed` 之前重发该消息的 `item/completed`，使 Desktop 替换已有条目；
- 历史回合：`projectHistoricalTurn` 直接投影出带 `final_answer` 的消息。外部 Thread 的条目不持久化，每次打开都从原生历史重新投影，因此旧会话同样生效。

Adapter 需要让某条结尾消息不作为最终回复时，显式设置 `phase: "commentary"`。

## 独立 Web 的折叠

Web 通常直接消费 Host 已投影的消息阶段，无需启动 Codex Desktop。Web 桥接在轮次结束时，将最终答复的原生 Item ID 映射为显示用的 Step，通过 `turn/end.finalAssistantStep` 传递。`null` 表示没有已确认的最终答复。没有此字段的 Session 来源仍按最后一个已结算、含回复且不含工具调用的 Step 判断。

同一回合可以包含多条正式答复，例如初始请求的回复、中途追问的回复以及后台完成汇报。`turn/end.finalAssistantSteps` 保留这些答复的有序 Step 列表，原有单值字段仍指向最后一条。Web 与独立桌面端让每条正式答复的正文保持可见，工具与推理继续属于可折叠过程，最后一条答复承载折叠控制。旧记录中每个用户追问分段末尾的未标记回复（含最后一个分段），只在其后没有同步工具、且没有显式阶段与之冲突时作为兼容答复保留；显式 `commentary` 不因此升格。

Host 在叠加后台汇报时保留前面已有的正式答复阶段。CLI 的 `thread read --view messages` 按回合内真实顺序返回用户输入与全部正式答复；运行中的回合仍只返回输入。`--view result` 仍只选择最新正式结果，不改变完成条件。

最终答复正文按 Step 身份和正文分区保持可见，排序锚点只负责布局。附带推理和普通工具仍可折叠，包括最终答复之后到达的过程记录。Host 未确认最终答复时，默认保持整轮展开。

Web 的「继续任务」会另起一轮。若前一轮已停止且没有最终答复，紧接的下一轮已加载起点、没有新用户输入、插话或触发通知，并成功完成且有来源确认的最终答复，前一轮的过程可以收起。启用整轮折叠时，「已停止」和「已完成」分别控制各自的过程，最终答复保持可见。此判断只影响展示，保留原有回合边界和状态。

不同 Agent 消息分别映射到不同 Step，避免阶段说明和最终答复合并。同一消息 ID 在轮次结束时补全阶段，不重复追加正文。

旧版转换到原生 Codex 的外部会话使用 `external-import-turn-*` 回合 ID。Web 为已完成的此类回合恢复相邻且可明确配对的工具调用与结果，去除会话转换标记和用户消息中确定由 Host 追加的委托指令，并以结尾的答复恢复缺失的最终阶段。无法明确配对的条目保留原文。兼容逻辑只作用于 Web 展示。

## 工具通知与消息边界

工具首次出现可以结束前一段正文或推理，但已有工具的进度、结果和重复通知不应切断正在输出的下一段回复。Cursor CLI 对普通工具与原生 Task 委派使用这一规则，实时输出与 ACP 历史重放共用处理；Kimi Code 同样只在首次观察到工具时分段，并忽略工具终态后的重复通知。

Kimi Code 的普通 Prompt 在原生回合身份与结果确认后才完成末段正文：成功且含工具调用时标为 `final_answer`；失败、取消或原生身份验证失败时保留为 `commentary`，条目结果也不报告成功。共享投影与 Desktop 折叠规则不变。

Kimi 后台通知产生的独立回合在运行期通过 `turn.autonomous.started` 与原生 wire 记录实时投影，并在原生确认结束后以 `turn.completed` 结算。尚在处理的通知回合不以 `unknown` 历史结果投影，避免出现没有内容的“已结束”；取消请求本身不算终止证据。详见 [Kimi 后台通知回复](../harnesses/capability-boundaries.md#kimi-后台通知回复)。

## Antigravity 同轮回复边界

ACP 的文字增量没有独立的回复身份。Adapter 使用原生 SQLite 中已完成、含正文且不含工具调用的模型回复来确认分段，不使用文本长度、停顿时长或内容猜测。原生解码保留此完成边界，历史投影在边界处完成前一段正式回复，避免把后续正文拼进同一条消息。包含工具调用的模型回复不因此升格。

实时 Adapter 对活动 Prompt 的原生记录使用独立只读连接；数据库未变化时只检查版本，不重新解码。只有原生已提交的回复文本与已输出文本一致时才补阶段并开始下一段，无需等待系统唤醒记录提交。工具开始、用户追问、推理或压缩记录切换会切开当前输出，但阶段尚未确认的非空回复保持待结算，直到原生证据确认或回合结束；空白占位可以先完成，避免阻断后续匹配。每条回复只发送一次终态，不因用户追问本身推断正式阶段。这些显示边界不结束 Prompt，不改变后台任务、原生窗口、取消和完成判断。

Antigravity 有时在回复中回显输入上下文。若代码块外连续出现独占一行的 `CHARACTER_LIMIT_HINT`、`user` 和原生请求或系统通知的开头，Adapter 在实时输出、历史回放和子代理摘要中省略从该标记开始的尾部。单独出现的标记和正常用户消息保留。即使回显从首行开始、过滤后正文为空，Adapter 仍用原文匹配回复边界并结束该条消息，下一条回复独立显示。原生记录不变。

原生记录不可读或正文尚未与实时输出对齐时，Adapter 保留已经输出的完整文字，不以非法快照缩短正文。原生读取失败会保留诊断；此类路径不能据此保证实时分段与之后的冷回放相同。

隔离 Web 示例中，同轮的初始回复、追问回复和后台汇报均保持可见，过程内容仍可折叠：[桌面示例](../imgs/antigravity-multiple-replies-desktop.png)、[手机示例](../imgs/antigravity-multiple-replies-mobile.png)。截图使用确定性测试数据。

## Pi 实时与历史消息身份

Pi 1.4 的 RPC 精简格式会从 `message_update` 删除 `message` 和 `partial`，所以 Provider 的 `responseId` 虽已存在，Host 仍要到 `message_end` 才收到。实时消息不能依赖它提前确定身份。

Adapter 使用 `get_state` 确认的原生 Session ID、`message_start` 中的原生 Assistant timestamp，以及当前活动分支内同 timestamp 的 Assistant 出现序号生成 Item ID，并区分正文、推理。timestamp 也保存在最终原生消息中。启动及每次 Prompt 前，从现有 `get_entries` 的活动分支重建计数；历史 mapper 使用同一遍历规则，包含仅工具调用、错误和空正文的 Assistant。因此相同毫秒内的两条消息仍有不同身份，续聊、冷恢复和分支回退不依赖旧进程计数。Fork 的新原生 Session ID 与源聊天隔离。

正文与推理的首次增量都先切换当前消息；同一消息的推理可跨正文增量继续，下一条消息结束前一条推理及空白正文占位。空白占位不会输出到 Desktop。已有可见输出后不更换身份，也不按文本去重。

旧消息缺少有效 timestamp 时，若首个可见增量前已有原生 `responseId` 则使用它；两者都不可用时继续原有临时身份，不能保证与历史 Entry 身份一致。此规则不改变最终回复阶段推断、不修改原生会话文件，也不新增 Mapping Store 字段。

## 已知限制

- 折叠发生在回合结束时，而不是最终回复开始输出时；原生 Codex 在最终回复开始时即可折叠。
- 回合以工具调用或文件变更收尾时不推断，过程保持展开。
- 未标阶段的连续消息仍只对最后一条作结构推断；Web 与独立桌面端保留多条显式正式回复，官方 Codex Desktop 的前端折叠行为没有在此修改。
- 失败的回合和未满足上述继续任务条件的已停止回合保持展开。
- 对仅在缺少终止证据时才给出 `unknown` 的 Harness，这类回合更可能是异常结束；它们同样按已完成推断，最后一段文字会被当作最终回复，过程仍可展开查看。

## 与 Adapter 显式阶段的关系

Kiro CLI（`turn-output.ts`、`history.ts`、`kiro-adapter.ts`）、Qoder（`qoder-sdk-transport.ts`、`qoder-history.ts`，Qoder CN 复用）和 Kimi Code（`kimi-session.ts`、`history.ts`）在引入本规则前已自行标注 `final_answer`，规则与上述推断基本等价，已显式标注的消息不再参与推断。区别在于：Kimi Code 只在回合成功且含工具调用时标注；Qoder 实时路径会把不含工具调用的单条消息直接标为 `final_answer`；Kiro CLI 与 Qoder 的历史回合结果不是 `succeeded`（包括 `unknown`）时，结尾消息被显式标为 `commentary`，这类回合不折叠。

这些 Adapter 在失败或取消时标注的 `commentary` 仍有作用：委派快照据此不把失败回合的部分输出报告为最终结果。推断规则稳定后，可删除三者标注 `final_answer` 的部分，保留失败与取消时的 `commentary`。
