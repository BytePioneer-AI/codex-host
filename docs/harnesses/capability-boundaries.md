# Harness 能力表的边界

功能表描述 codexhost 当前插件实际可用的能力，不把上游交互终端中的功能自动视为可通过插件调用。各 Harness 使用自己的原生接口；公共 Adapter 契约不承担权限模拟、历史伪造或 Harness 专用协议。

## 各 Harness 的接入方式

- **OMP**：现有原生提问与工具审批已接入。选择题使用原生逐项说明，超时与主动取消分别回传 `timedOut` / `cancelled`，详见 [OMP 交互](omp/omp-interactions.md)。子代理投影依赖 OMP RPC 的 `set_subagent_subscription` 订阅（服务端默认 `off`）：Host 启动连接时请求 `events` 级别；不支持该命令的旧版 OMP 优雅降级为无子代理投影，不阻塞会话。子代理转写读取优先直接读父会话文件旁的 `<子代理ID>.jsonl`（OMP RPC 的子代理注册表仅存于内存，冷启动进程无法按 ID 解析已完成的子代理）；文件不存在时回退 RPC 读取。
  OMP 的 `/context` 及原生明确报告未调用 Agent 的动态命令使用非持久化完成语义，显示原生文本后释放当前轮次，不合成历史身份；普通轮次的终结与取消检查保持不变。首次本地命令不产生历史文件时，以原生空消息确认下一轮可继续。详见 [本地命令边界](omp/omp-interactions.md#不调用-agent-的本地命令)。
  会话额度在同一工作目录和启动环境下运行 `omp usage --json --no-extensions`，避免项目 `.env` 选中另一套凭证。圆环按 OMP 开始回复时报告的 Provider 与凭证编号匹配；重试换号时跟随新的流，回合结束后清除未确认的账号。打开已有会话时，从活动分支恢复最近一次完成回复所用账号；无法确认时不显示圆环。
  相同目录和启动环境的会话共享额度查询，忽略 Host 注入的逐会话委派标识；设置页显式刷新不使用会话额度缓存。原生运行摘要可以补齐缺失的回复结束事件，只更新账号归属，不补记用量。
- **CodeBuddy**：从 ACP 动态目录读取斜杠命令，按原生压缩事件及持久化结果确认上下文压缩；通过原生附加系统提示让会话发现 Host 委派 CLI。Fork 和修订通过无模型的原生复制、原生 `/fork` 与仅作用于新副本的 rollback 完成，校验完整历史前缀与源会话不变；派生配置随原生引用恢复。成功派生后通过同一临时 ACP 进程的原生 HTTP 接口删除中间副本；早期失败或强杀仍可能残留，详见专属文档。详见 [CodeBuddy 接入](codebuddy/codebuddy-harness-integration.md)。
- **Cursor**：参数化模型目录提供 Thinking 组合；ACP 原生命令目录提供命令；原生 shell 通过 Host 安装的 `codexhost-delegation` skill 调用 CLI 向外委派。详见 [Cursor 接入](cursor/cursor-cli-experimental.md)。
- **Hermes**：会话统一使用官方 Gateway，不以版本数值差异阻断，接入提问、Thinking、命令、压缩、原生 Diff，以及未压缩历史的独立 Fork/修订；通过进程内注册的私有临时 Skill 发现 Host CLI 并保留父任务环境，不向共享技能目录写入临时 Skill。不再保留 ACP 实现或 SDK 依赖；历史发现和导入使用原生 SessionDB 只读查询，导入的原生身份通过 Gateway 恢复。详见 [Hermes 能力与边界](hermes/hermes-capabilities.md)。

以上实现归各 Harness 插件所有，不在公共 Adapter、Host 或 Renderer 中添加 Harness 专用分支。跨插件参考实现不等于共用原生协议；各自保留配置确认、取消、持久化和权限语义。

## Kimi 接收委派

委派创建会话时的 `unattended-full-access` 映射到 Kimi ACP 原生 `mode=yolo`，并核对 `set_config_option` 返回的 `currentValue`。原生未确认时关闭 Transport 并返回错误；显式指定其他权限模式时拒绝创建。普通会话未指定权限模式时保留原生默认值。CLI 启动参数与 ACP 模式 ID 分别遵守各自接口，不互相替代。

## Kimi 计划审批

Kimi Code ACP 的 `ExitPlanMode` 请求包含原生 `plan_approve` / `plan_opt_N`、`plan_revise` 和 `plan_reject_and_exit` 选项时，Adapter 使用公共 Question 交互投影到 Codex 原生选择界面。计划正文、选项顺序和标签保留，选中结果原样回传 ACP `optionId`；修改计划、拒绝并退出和取消保持各自语义，不合并成同一个拒绝动作。

识别依赖工具名和完整的计划选项格式。其他工具审批、未知选项、重复标签或不完整格式仍走既有审批路径；普通会话权限、其他提问和公共审批投影不受此映射影响。

## Kimi Thinking 配置

Kimi 通过 ACP `configOptions` 提供当前会话、当前 Model 的 Thinking 列表和选中值。插件在创建、恢复、配置命令响应及 `config_option_update` 通知中读取这些事实，将列表保存在会话内存状态的 `availableThinkingOptions` 中，沿公共状态事件更新 Desktop；不轮询，也不在启动检查时遍历切换 Model。不同会话或 Host 不共享可变列表。

启动检查读取配置文件中的 Model 目录并检查认证，不创建会话。草稿目录按每个 Model 明确声明的 `capabilities`、`support_efforts` 和 `default_effort` 展示 Thinking：`thinking` 提供声明的强度列表，无强度列表时提供 `off/on`；`always_thinking` 排除 `off`；未声明思考能力的 Model 不提供选项。默认值仅在当前默认 Model 的选项内有效，显式 `[thinking]` 设置优先于 `default_effort`，不将其他 Model 的档位作为默认值。配置声明不代表后端实际支持，插件不自动补写用户配置。

会话建立后使用 ACP 原生列表和确认值，不以草稿默认值冒充已生效配置；未显式选择时保留原生默认配置。切换 Model 以返回的新配置整体替换旧列表，不自动重放旧 Thinking；原生未提供列表时清除旧列表。当前 Model 的选项不扩散到其他 Model。

显式选择或持久化恢复的 Thinking 值不在当前原生列表中时返回错误，不将 `medium` 映射为 `on`，也不静默替换用户选择。应重新选择原生支持的值或清除旧选择。`off/on` 是部分 Model 的原生取值，不是所有 Kimi Model 的固定能力。

## Kimi 后台通知回复

Kimi 原生后台任务通知可以在前台 ACP Prompt 返回后，通过 `turn.prompt` 的 `trigger=notify` 启动独立回合。Adapter 观察当前会话的 `wire.jsonl`：打开会话时已有通知回合只通过历史恢复，不重复推送；运行期间新出现的通知回合立即通过公共 `turn.autonomous.started` / `turn.started` 上报运行态，并按原生记录流式投影文本、思考与工具调用。Host 因此显示线程运行中；运行期间群聊中继与显式排队入口等待回合结束后投递，直接 `turn.start` 明确返回忙碌（`sessionBusy`），`turn.cancel` 路由到原生 `session/cancel`。回合结束后以原生终态、`nativeTurnRef` 与文件变更结算 `turn.completed`；普通用户回合仍由前台 ACP 路径负责。前台回合尚未完全结算时，通知回合延后到前台 `turn.completed` 之后启动，避免与 Host 的前台执行位冲突。

通知回合在原生确认结束前不进入展示用的历史快照，避免把仍在处理的空白回合显示为“已结束”；分叉和修订校验仍读取这些未结束回合，拒绝使用尚未稳定的原生历史。取消请求不作为结束证据，迟到的 `prompt.completed` 按原生 `promptId` 关联；未结束的新提示在真正发出 `session/prompt` 前会先检查并返回 `sessionBusy`，防止撞上原生“another turn is already in progress”。该路径不接入原生 Subagent 的独立转写与状态。关闭或故障时停止观察文件。

## Cursor 剩余边界

Cursor 当前 ACP 没有 Usage、Fork、回滚或上下文压缩出口。macOS/Linux 的 Fork 通过隔离的 CLI 会话副本执行原生 `/fork`，历史位置再用 `/rewind` 的“仅恢复对话”选项回退，最后由 ACP 恢复；修订上一条复用这条路径，包括单轮回退为空会话。会话内容不做格式转换，目标边界必须有原生回退点。Windows Fork/修订和跨工作区 Fork 仍不支持。插件不重写原生消息来合成回滚，也不把普通 `/compact` Prompt 计为压缩。

Agent 间任务协作目前是单向的：正常 Cursor Session 可以在原生 shell 中通过 `codexhost-delegation` skill 调用 Host CLI，向其他 Harness 委派、查询及跟进任务。无人值守入站需要确认原生 Full Access 已生效，但 Cursor 的 `--force` 可能被团队策略静默降级，而 ACP 只公布 Agent/Plan/Ask，不能确认最终审批策略，因此仍返回 `unsupported`。这不同于缺少向外委派能力，能力表分别标明。

## Pi subagent 插件

Pi Adapter 接入 `pi-subagents`（nicobailon）的异步 Host 状态与检查协议，以及同步 workflow 的 `workflowChildren` 摘要，复用公共子 Thread 和渲染链路。异步转写是原生有界窗口；同步 workflow 从父结果定位只读子 Session，文件不可用时可展示明确标注的原生结果摘要。没有已支持身份协议的同步单 Agent 调用及其他同名插件不自动兼容。详见 [Pi subagent 映射](pi/pi-subagents.md)。

## Pi Codex Fast

Pi 当前 Model 同时具备 Codex OAuth、Codex API 和本地 `priority` 元数据时，Composer 显示默认关闭的闪电开关。Host 自动加载随插件交付的小型 Pi 扩展，通过原生 Provider 参数设置 priority，不依赖 Provider 名称，也不改变 Thinking 或 Pi 全局配置。缺少能力事实时不显示；真实服务端速度和额度效果未作承诺。详见 [Pi Codex Fast](pi/pi-fast.md)。

## OMP 的 ChatGPT Fast 开关

使用 OMP 时，只有 `openai-codex` 提供的 GPT 模型、使用 ChatGPT Responses 协议且支持普通 `priority` 时，输入框旁才有 Fast 闪电。`openai` 的 API Key 模型和其他 Harness 不受这个开关影响。

闪电显示下一轮的速度。回复或工具调用进行中也可以开关，以最后一次确认的选择为准；当前轮的后续模型请求保持本轮开始时的速度。开启时，CH 为当前会话的这个模型添加 `priority`；关闭后恢复 OMP 原生请求。切换不会改变推理强度或 OMP 原生速度设置，服务端实际速度和额度按账号政策结算。

## Pi 权限模式

已核对本机 Pi `0.85.1` 的 RPC、get_state 和类型定义，没有原生会话权限模式目录或权限切换入口；其默认工具执行方式不等同于一个可选择的 Permission Mode。`--tools` / `--exclude-tools` 是工具装载过滤，`--approve` 是项目文件信任，均不能冒充统一的只读/询问/完全访问权限策略。

当前插件继续支持原生扩展交互，但不添加一套 Host 自行实现的 Pi 权限引擎。要支持可切换权限模式，需要 Pi 自身或明确安装的原生扩展公布策略、设置入口与生效确认；不能根据另一个 Harness 的权限名称推断 Pi 的行为。

依据：[Pi 官方 README](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/README.md) 的 Philosophy 与 Extensions，以及本机 `pi --help` / RPC 文档。官方核心不提供 permission popups，允许通过扩展自定义确认流程；permission-gate / plan-mode 扩展示例分别采用命令匹配和工具过滤，不是核心权限模式。

## Antigravity Desktop 独立插件

可选插件 [`antigravity-desktop`](../../packages/adapters/antigravity-desktop/README.md) 使用本地 Windows App 分配的 Sidecar 项目。Host 目录是请求来源限制，App 项目保留自己的文件、模型和权限。插件支持文本和 Skill 引用，按原生项目或对话的技能目录核对名称与路径，匹配后发送原生指令。

按原生 ID 续聊，用 Stop Hook 对齐本轮可见回复和终态。同轮后台任务完成引出的补充答复和此前的答复按顺序合并显示，同一步更新保留已核对的完整答复。原回执保持不变，较长版本须匹配原文前缀、请求身份、用量变化与原生终态。若较早命令的终态在答复后落盘，先核对原生工作状态，再按逻辑末步恢复答复和续聊位置。重连时按各轮提交记录恢复。确认未发送或原生明确拒绝时可重试，接收状态不明时暂停发送。插件先保存已关联的 Stop 通知，日志迟到或回执发布失败时可重试。首轮与续聊缺少 Stop 时，插件仅在输入、连续步骤、执行器终态、工具和父子会话状态一致时恢复答复、取消或有明确错误记录的失败。若原生会话在准备续聊时转忙或日志变化，插件释放未派发的登记。若 App 服务重启后重写失败的续聊输入，核对原生取消记录、重启通知和空闲状态后恢复单一中断轮次。原生记录能确认归属的子代理回报延续本轮，独立代理消息隔开回复。明确以守护进程方式启动的命令可以持续运行，续聊仍需确认会话空闲。

可在设置中导入本机主对话，恢复时核对原生工作目录与活动状态。导入日志被裁剪后，插件核对首条原生输入，无法确认历史完整时保留已有映射。普通线程重读时合并 App 追加的消息。已绑定的普通和导入会话丢失摘要行时，续聊前还要通过 Hub 核对原生工作区、执行轨迹与空闲状态。支持已配置的目录和 App 已登记的本地工作区，工作目录不会自动授予文件权限。

运行中切换型号和档位在下一轮生效。原生日志提供请求用量和工具名称。Host 账户检查与会话额度读取 Desktop Hub 当前提供的模型剩余比例和重置时间，换算为已用百分比。缺失或过期的额度留空。

普通 Thread 支持 `thread send`、完成监听和 `thread cancel`。停止按钮经 Desktop Hub 请求中断当前轮次，等待原生终态确认。客户端指定 `newTurn` 插话时，Host 确认原轮中断后另发一轮。插件不支持原地插话。主代理已正常结束时，可定向停止能核实为本轮创建的活跃直属子代理和普通后台命令。部分成功后重试时只停止原目标中仍在执行的任务，核对取消结果与主会话空闲状态后确认中断。

群聊支持新建成员、添加已有插件线程、定向 @、跨 Harness 接力、静音、恢复及移出。群消息按 Host 的接力规则唤醒普通线程。需要无人值守全权限的 `delegate start` 会被拒绝，后台任务和工具审批由 App 管理。活动轮次中的原生提问通过 Host 问题卡答复，支持多题、单选、多选和自由输入。停止后台任务后主代理提出新问题时，插件重新核对原生输入和题目后允许答题或单独停止。共享 Host 重启后需在 App 处理原先挂起的提问。该插件按需安装，已有 `antigravity` 继续使用下述 ACP 能力。

## Antigravity ACP 审批、派生、压缩与空闲唤醒

Antigravity 通过官方 `agy acp`（要求 `agy >= 1.5.8`，已用本机 `1.5.9` 与 `1.5.16` 实测）接入：

- **权限与交互**：原生提供 `default`、`accept-edits`、`auto`、`plan` 四种 ACP 模式（`session/set_mode`）及进程启动级 `dangerously-skip-permissions`；工具审批走原生 `session/request_permission`，`ask_question` 走原生客户端 `elicitation/create`（`form` 模式），不使用私有 Hook 桥。详见 [Antigravity 权限与交互](antigravity/antigravity-tool-approval.md)。
- **原生同轮插入（`turn.steer`）**：`agy acp`（`>= 1.5.0`）支持在 `session/prompt` 在途期间并发发送新的 `session/prompt` 接管前台交互而不取消活动后台任务。`AntigravitySession.capabilities.steer` 为实时 getter，仅在连接健康且当前 Turn 已提交、未取消、尚未收到最终线上响应时返回 `true`。被接管的旧 `session/prompt` 提前返回后，Adapter 保持同一 Host Turn 打开直至链上所有并发 `session/prompt` 结算，合并请求用量并等待最终原生用户输入提交后结算检查点；插入时关闭未回答的旧交互卡片。
- **历史读取**：只读 `~/.gemini/antigravity-cli/conversations/<id>.db` 的 `steps`，不启动 `agy`，不走 `session/load`（ACP 回放在 stdout 受阻时会提前回复并跨轮乱序，不可作为完整来源）。活动库读取已提交的 WAL 快照并跳过仍在生成的步骤；数据库不可读或格式未知时返回“历史不可用”，不降级。连续无回复的用户输入合并为一轮。有原生调用 ID 和工具名称的已完成工具步骤没有对应 planner 调用时，仍可按所属回合恢复；工具输出字段缺失时使用已存错误信息（若有），不影响其余历史读取。
- **前台 Turn 结算**：ACP 响应与 SQLite 提交是两个边界。结算先读取一次原生用户输入计数；成功且可能写入历史的提示若暂未看到提交，可在短预算内以新的只读快照复查，不等待 WAL checkpoint，也不把观察时间计入模型用量计时。无法确认归属时只结算实时输出，不猜测 Turn 身份或分叉检查点；已提交的内容由历史读取恢复。以上一轮已确认的计数为基线；成功结算时要求计数覆盖本轮全部预期输入（含同轮插话），并在存在步骤创建时间时校验最后一条原生输入的创建时间落在本轮最后一次提交与完成之间。
- **空闲唤醒与 Plan 续接**：`agy 1.5.15+` 在存在非 daemon 后台任务（如一次性 `schedule` 定时器、后台命令、子代理）时保持前台 `session/prompt` 打开直至任务完成，运行中可直接通过 `turn.steer` 插话而不取消后台任务；仅常驻 daemon 任务（`IsDaemon: true`）或无在途 prompt 时唤起的独立原生运行，在有已提交的最终回答后作为无用户消息的独立 Turn 展示。`step_type = 101` 的系统消息可以标记新运行，但运行 ID 变化不一定意味着新 Turn：原生 `plan_mode_handoff` 和 `plan_mode_handback` 续接原 Turn，包括自主 Turn，保留原身份与分叉检查点。ACP 空闲输出通知触发有界的 SQLite 提交观察，不显示未提交的逐字流，也不占用前台执行位。已有 Turn 所属的迟到输出不创建自主 Turn。Adapter 按原生会话持久化每轮 prompt（含同轮插话 `promptChain`）的提交至最终线上响应时间区间（Fork / Rollback 时自动继承保留前缀对应的区间），使 prompt 在途期间开始的唤醒在实时唤醒观察、SQLite 历史回放、实时被动压缩投影以及 Fork / Rollback 边界计算中统一归入该用户 Turn，不再分裂成 `wake-<step>` 或在派生时被截断。只有不在任何已记录 prompt 区间内开始的原生运行才作为独立空闲唤醒发布与回放；没有步骤创建时间或未记录窗口的旧库仍按既定规则拆分为独立唤醒。
- **历史身份与检查点**：前台回放和实时结算均用从零开始的原生用户输入序号生成 `turn-N`；没有可显示文本的输入仍计入序号。合并轮次的身份与分叉检查点均取最后一条可见原生输入的边界。自主轮次使用 `wake-<step>`；没有可确认原生边界的孤立组使用 `replay-` 前缀，不提供分叉检查点。恢复时，Mapping Store 仅在同一原生会话的快照确认了检查点、且所有已有映射都能无歧义保留时，修正错位的 `turn-N`，保留 Host Turn ID、检查点和 Fork 关系。
- **历史派生（Fork / Rollback）**：`agy acp` 1.5.9 未提供 `session/fork` RPC。Adapter 克隆原生 SQLite，按用户输入或已结算的独立唤醒边界裁剪并同步 `conversation_summaries.db`，再经 `session/resume` 打开派生会话。若迟到的独立唤醒在原生步序上夹在应保留的用户 Turn 中间，Adapter 拒绝会切掉该用户 Turn 续段的切点，不修改源会话。Rollback 只在空闲态可用；运行中 Fork 仅支持当前会话已确认、严格早于活动 Turn 的用户检查点，要求源库为 WAL 且无正在运行的子代理。
- **压缩与实时命令**：命令目录保留内置 `antigravity.compact`（`/compact`）并通过 ACP `available_commands_update` 合并原生实时命令。在 ACP 模式下，`/compact` 作为原生斜杠命令随 `session/prompt` 发送给 `agy acp` 执行；ACP 流本身不推送旧 PrintMode 专有的“进行中” `checkpoint` 通知，但 Adapter 会从原生 SQLite 已提交的 `step_type = 23`（`DONE` / `ERROR`）记录中投影已结算的 `contextCompaction` Item（包括被动自动压缩与 `/compact`，覆盖实时轮内/轮末、前台 Plan 续接、同轮插话、prompt 在途唤醒运行及历史回放），不以用量回落或文本内容猜测进行中状态。

## Command Code 原生接入

Command Code（`command-code`，`command-code acp`）通过 ACP v1 接入，每个 Session 一个子进程；可用性检查只运行 `--version` 与 `status --json`，完整检查打开临时原生 Session 读取 Model、Effort 与权限模式。Model/Effort 通过 `session/set_config_option` 写入并以回执确认，权限模式通过 `session/set_mode`，`unattended-full-access` 新建后选择并核对 `bypass`。Taste 由原生 `~/.commandcode/taste/taste.md`、项目 `.commandcode/taste/taste.md` 与 `tasteLearning` 设置自动生效，ACP 没有逐 Session Taste 选择器，插件不改写配置也不传 `--skip-onboarding`。Turn 身份取原生 V3 转录中首条可见用户消息的 `meta.messageId`（`u:<id>`），历史直接解析 `~/.commandcode/projects/<project>/<sessionId>.jsonl`；`ask_user_question` 通过 `session/request_permission` 的 `option_<n>` 选项映射为单选 Question。没有 Fork/回滚、会话导入、Subagent 转写、自主 Turn、请求级计量或账号额度；站内登录仅支持 API Key 槽位。详见 [Command Code 接入](command-code/command-code-harness-integration.md)。

## Copilot 原生接入

Copilot 使用官方 SDK 连接实际安装的 headless CLI，保留目标 Host 的原生认证和配置。本机验证为 SDK 1.0.25 / CLI 1.0.102 / macOS arm64 / gh-cli；目录为空时仍保留原生 auto，不编造 Model 或 Thinking 选项。原生会话、历史派生和公共接收委派已有实测，Desktop 及剩余自主/后台矩阵尚未完成。详见 [Copilot 接入与验证边界](copilot/copilot-harness-integration.md)。

## Doubao 原生接入

豆包 CLI（`@bytedance/doubao-cli`）通过原生 `doubao acp serve` 接入，每个 Session 一个 ACP 进程；登录检测、模型目录分别使用只读的 `doubao auth status`、`doubao model list --json`，不创建用户 Session。`unattended-full-access` 以 `--permission-mode bypass_permissions` 启动并核对 `session/new` 返回的 `currentModeId`，未确认时再经 `session/set_mode` 确认，仍不生效则拒绝创建。原生没有 Fork、回滚、用量或账号额度出口，这些能力声明为不支持；Turn 身份取原生消息 ID。导入使用 ACP `session/list`（本设备范围），因为 `doubao --list` / `--export` 的云端会话 ID 不能直接 `session/load`。详见 [Doubao 接入](doubao/doubao-harness-integration.md)。

## Kiro CLI 原生接入

Kiro CLI（`kiro-cli`，已验证 `3.13.0`）通过 `kiro-cli acp --agent-engine v3 --auth-method cli` 接入，每个 Session 一个独立 ACP 进程。可用性探测不启动 ACP，直接检查可执行文件、`KIRO_API_KEY` 与只读 `data.sqlite3` `auth_kv`（必要时回退 `whoami --format json`）；完整检查在握手发现未登录信号（`loadSession: false` 或 `authMethods` 含 `kiro-login`）时立即返回 `authenticationRequired`，不回退交互登录菜单。站内社交登录使用 `--social google|github`，登出与切换 API Key 在真实 SQLite 下仅清理 `auth_kv` 以保留本地历史与状态表。支持流式思考（`agent_thought_chunk`）、原生 Fork/跨目录 Fork/回滚、无状态 `readSnapshot`、原生 `update --check` / `update`、以及免 Session `_kiro/account/getUsage` 账号额度。V3 ACP 拒绝 `--trust-all-tools` 且无逐 Session 全放行策略，因此 `unattended-full-access` 保持明确返回 `unsupported`；不支持同轮插话、自主后台 Turn 与请求级 Token 计量。详见 [Kiro CLI 接入](kiro/kiro-harness-integration.md)。
