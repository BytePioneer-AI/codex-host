# Antigravity Desktop 独立插件

`antigravity-desktop` 在 CodexHost 普通线程里使用已登录的 Windows Antigravity App。适合文本问答和需要在原对话里连续讨论的任务。每条 Host 线程第一次发送时创建一条专用的 App 对话，后续消息回到同一对话。现有 `antigravity` 插件继续使用 `agy acp`。两个插件可以并存。

## 安装和启用

实测环境为 Windows、Node 24.22、CodexHost 0.48.0 / 0.48.1 和 Antigravity App 2.41.1（普通收发）、2.42.0（模型目录）。使用默认的当前用户安装路径，要求 App 能从 PATH 找到 `node`。本插件需要 App 的 [Sidecar](https://antigravity.google/docs/sidecars/#agentapi) 和 [Stop Hook](https://antigravity.google/docs/hooks/#stop)。只有在信任该插件、机器和本地账户的情况下启用。发出的文本会交给 App 当前登录的账户处理。

1. 使用发布包时，直接把压缩包内的 `antigravity-desktop` 文件夹放到 CodexHost 用户插件根目录，默认是 `~/.codexhost/plugins/`。若已自定义插件目录，请沿用该目录。使用源码时，在已安装依赖的仓库根执行 `npm run build --workspace=@codexhost/adapter-antigravity-desktop`，将本包 `bundle/` 的内容放到上述 `antigravity-desktop/` 文件夹。
2. 在安装后的插件目录运行下面的命令，将示例目录换成默认 Host 工作目录。可追加其他绝对目录参数，App 已登记的本地工作区也能新建线程。脚本只输出配置片段。输出最外层的键是目标文件名。
   ```powershell
   node .\config-example.mjs 'D:\projects\example'
   ```
3. 创建输出里指定的 `sidecars/codexhost-desktop/sidecar.json`。在 `~/.gemini/config/hooks.json` 合入独立的 `codexhost-desktop` 钩子，在同目录的 `config.json` 合入对应的 `sidecars` 条目。保留已有配置和权限。App 会为 Sidecar 分配项目，保留 App 写入的 `projectId`。
4. 在插件根目录 `enabled.json` 的 `enabled` 数组中追加 `antigravity-desktop`，保留其他已启用 ID。Host 在下一次启动时加载插件。请等当前任务结束再安排重启。实测 App 可以热加载 Sidecar 和 Hook。
5. 在允许的目录验证 `codexhost harness inspect antigravity-desktop --cwd "$PWD" --refresh true`。预期 `ready`。这一步检查连接、项目和 Hook 配置，模型登录及额度由首次发送验证。缺少 Sidecar、项目未就绪、目录不符或 Hook 被禁用时，检查会报告不可用。

升级时请一起更新插件、Sidecar 和 Stop Hook。提交、取消与恢复使用本机管道协议 v6，旧 Sidecar 需要重新加载。要在菜单里发现 Antigravity 技能，还需更新包含新 Skill 目录的共享 Host。

**目录与权限**　配置里的工作目录用于核对 Host 请求。App 的专用项目有自己的资源和权限。配置 Host 目录不会把仓库挂载给 Gemini，也不会授权文件操作。请先用纯文本任务验收。在 App 内管理工具、审批和提问。当前版本仅支持本机 Windows，使用 `%LOCALAPPDATA%\Programs\antigravity\resources\bin\language_server.exe agentapi`，直接传递参数。

## 模型目录

Sidecar 按父进程匹配本机 Desktop Hub，使用本机的 GetCascadeModelConfigData 读取排序、型号和档位。Orchestrator 规划模型按原版角色配置筛选，缺少角色字段时从 GetMendelFlags 读取。每次 Host 刷新目录都会重新查询。旧版 agy 缓存和手动列表已停用。升级时一并重载 Sidecar。只缺少角色配置时，保留普通型号和档位，暂时隐藏 Orchestrator。整个目录读取失败或超时后，菜单仅显示标注目录不可用的 `agentapi default`。使用该默认项仍可发送普通文本，新对话按 agentapi 默认档创建，续聊沿用原会话型号。两类临时目录均标记为 `partial`。请同步更新 Host 和插件，旧版 Host 可能拒绝该字段。恢复线程时保留原型号和档位，暂时无法确认时请等待目录恢复后重试。显式 Skill 和 Orchestrator 仍需要 Hub。检查原版 App、版本和 Sidecar 日志，服务恢复后刷新目录即可。已打开的会话在选择型号或档位时重新查询，查询失败时保留当前选择。

CodexHost 的模型和思考强度分别对应原版型号和档位。默认选择参考 App 上次保存的型号，同系列使用对应档位，其余系列优先 Medium。App 保存的多个协调器型号在菜单中统一对应 Orchestrator。强度菜单组合显示规划模型和档位。规划与执行使用同一型号时，沿用 Desktop 2.42 的单代理配置，保留协调器选择。规划和执行角色各自按 Desktop 顺序取首个可用系列，优先 High 档，没有 High 时按可用档位回退。暂未同步单独指定的执行模型偏好。恢复线程时，即便原版菜单只列出具体型号，插件也会保留已存的 agentapi 默认项和历史快捷档。带 Skill 引用时，插件通过 Hub 的 `GetAvailableModels` 查询快捷档对应的可用型号。旧版 `default` 新建对话使用 Flash，续聊沿用原生对话的型号。找不到指定档位时会在发送前报错。

普通请求通过 agentapi 传递具体 ID。Orchestrator 通过 Desktop Hub 的 StartCascade 和 SendUserCascadeMessage 传入规划和执行模型，沿用原项目与 Stop 回执。该路径只做了离线请求测试。Hub 接口属于 App 内部接口，版本更新后需核对兼容性。

## 收发和监听

在已启用插件的 Host 中用 `Antigravity Desktop` 创建普通线程。先从允许的目录按线程 ID 核对目标。以下示例会向该线程发送一条实际消息。

```powershell
codexhost thread list --cwd "$PWD" --format compact
codexhost thread send <thread-id> --message "请只回复 READY，勿调用工具。" --watch true
codexhost thread wait <thread-id> --timeout-ms 30000 --format json
codexhost thread read <thread-id> --view messages --format json
```

受管线程发起 `--watch true` 时，CodexHost 负责把完成通知投递给调用线程。以外部客户端提交时，通知进入其事件日志，使用 `codexhost events` 或对应客户端的 `events_poll` 查看。正文通过 `thread read` 读取。立即返回 `alreadyTerminal` 时直接取结果。目标正忙时可用本机 `--mailbox true` 等空闲。使用 CodexHost 自带的委派和信箱规则。

- `delegate start` 对外部 Harness 固定请求无人值守全权限。App 无法确认这项权限，插件会明确拒绝。先建普通线程，再使用 `thread send`。
- 支持文本和显式 Skill 引用。每轮提交时使用当前选择的模型。每条提示末尾会附上一行可见的随机请求标记。每轮最多 24,000 个 UTF-16 码元。普通文本通过 agentapi 发送，Windows 转义后的整条命令行最多 32,767 个 UTF-16 码元，包含程序路径、参数、请求标记和末尾空字符。包含大量引号的 JSON 可能提前达到此上限。Skill 和 Orchestrator 通过 Hub 提交，只受正文上限约束。保留 `[codexhost:` 前缀。回执包含最终文本。活动轮次与导入历史按步骤和调用 ID 去重显示工具名。缺少 ID 时按同一步骤内的位置和名称匹配。打开会话时，插件在回放历史用量后报告统计完整性，空会话也会报告。新一轮开始时，用量统计暂时标记为不完整。若重读历史发现 App 仍有活动轮次，插件也会通知 Host 用量不完整，后续完整快照可恢复统计。插件按步骤上报最终用量，忽略运行中的临时计数，结束时重新核对完整性。重读历史时合并 App 中直接追加的消息，按请求去重并同步用量。等待失败或关闭活动轮次后，用量统计会标记为不完整。重读历史补齐缺失的计数后可恢复完整状态。Host 只记录每个请求的首次计数。后续计数有变化时，插件保留原值并标记统计不完整，避免重复累计。

日志从第 0 步开始且首轮与原始请求匹配时，历史以 App 当前分支为准。若编号已重置且缺少首轮标记，插件暂缓对齐。App 回退后，已移除的回合仍保留在本地回执中。若原线程要求恢复的回合已经移除，打开时报告映射缺失。日志从中途开始时，插件按请求标记核对回执末尾的连续轮次，补回能定位的前缀，并保留日志里的手动消息、工具名与用量。无法确定顺序时暂缓对齐。日志文件缺失时，Sidecar 创建的线程可以从回执恢复。
- 可用 CodexHost 的停止按钮或 `codexhost thread cancel <thread-id>` 请求中断当前轮次。插件核对活动轮次、工作目录、最新请求、待处理记录和原生日志，再从可用的原生数据库确认请求标记和最新输入。核对通过后，调用 Desktop Hub 的 `CancelCascadeInvocation`。重复点击会复用同一次请求。Hub 受理后继续等待 Stop 确认结果，若原生回复先完成则保留该回复。
- 请让 App 和 Sidecar 保持运行。Hub 按原生对话 ID 定位，最后一次核对与执行中断之间仍有时间差，请避免同时在原版对话中插话。无法核对本轮输入或取消请求失败时，请在 App 内核对并停止。普通停止保留原会话，后台任务和子代理可能继续运行。关闭插件或等待超时只结束本地等待。
- 在设置的聊天记录导入页选择 Antigravity Desktop，可按标题查找本机原生主对话。首次恢复和每次续聊都会核对导入会话的工作目录、原生摘要和日志末轮。摘要需明确处于空闲状态。未知状态、缺少空闲标志或日志末轮仍在运行时，插件会提示稍后重试。带有效请求标记的用户输入在回执到达前后沿用同一轮次 ID，兼容单换行或仅含标记的输入。带标记的系统输入等待回执期间隐藏，处于末轮时暂缓快照对齐。导入恢复用户输入和最终回答，工具调用前的进度文本不计入回答。若末轮仍在活动或只有输入且无法证实已结束，公开快照返回可重试的 `sessionBusy`，保留 Host 已映射的轮次 ID。等任务结束后可重新读取。已有 Stop 回执时按回执显示。末轮仅有输入时，按轮内去重后的步骤数和原生空闲状态核对历史。已有回执的轮次沿用 Stop 记录的正文与终态，续聊写回选中的原生对话。没有工作目录的聊天归入 Sidecar 的第一个配置目录。已保存的本机历史支持离线读取。它可以把新线程或已有插件线程加入 CodexHost 群聊，按成员 @ 参与接力。主动向其他 Harness 派活、工具流、跨目录、模型切换及历史分支等能力见 [能力清单](CAPABILITIES.md)。

## 选择 Skill

在 Codex Desktop 输入框用 `#` 打开 Skills，在 Web 中可用 `/`、`@` 或 `#`。点击条目后补充任务要求。也可使用 Host 的完整引用，例如 `[$explain](C:/demo/.agents/skills/explain/SKILL.md "Read this skill")`。手输 `/explain` 不会生成原生技能指令。

带引用的消息由 Sidecar 向 Desktop Hub 查询当前项目或对话的 `GetSlashCommands`。续聊时传入原生对话的工作区 URI，以便查找项目技能。若原生对话没有工作区，保留空列表。名称与定义路径同时匹配时，采用原版返回的技能信息原位构造 `slashCommand`，通过 `SendUserCascadeMessage` 发送。多条引用保留顺序，历史显示原始提示。旧版协调器型号继续使用原生模型枚举。若该型号已停用或移除，插件会按原生目录的 `deprecatedModelIds` 查找一次替代型号，并核对它是否可用。其他来源或未匹配的引用沿用 Host 文本链接，能否读取取决于 App 的文件权限。原生目录不可用或路径冲突时，提交会在派发前失败。

Host 的 Skill 库按本地文件发现候选，原版菜单按当前项目和模型筛选。新会话归属 Sidecar 专属项目，Host 工作目录中的技能不一定在该项目中启用。要让自定义技能在多个项目中可用，可按[原版技能说明](https://antigravity.google/docs/skills/)配置到 `~/.gemini/config/skills`。

## 加入群聊

在 CodexHost 的「群聊 → 新建群聊」或群内「添加成员」中选择成员来源。Codex Desktop 需要打开「在侧边栏显示群聊」。

- 选「原生 Harness → Antigravity Desktop」，将工作目录设为配置里允许的目录。首次接收消息时，App 会新建专用对话。
- 选「已有会话」，按标题找到这台 Host 上由本插件创建的线程。加入时可关闭最近历史共享。移出群聊后仍能单独打开原线程。

把 Codex 和 Desktop 成员分别命名为 Atlas 和 Nova。在群里输入 `@`，从候选列表选择 Nova，再发送「请让 Atlas 算一下 48 加 25，回复时用 @ 点名他」。开启成员间互相提及、允许至少一次接力，并让两位成员都处于活动状态。Nova 的公开回复中出现 `@Atlas` 时，Host 按房间规则唤醒 Atlas。两人的回答分别保存在自己的线程和群记录中。静音、群主模式和接力上限会影响唤醒。

## 回传、恢复和隐私

Host 插件通过带有单次启动密钥的本机命名管道调用 Sidecar。首轮按工作目录和 Host 线程 ID 登记，缺少线程 ID 时使用回合 ID。续聊按原生对话和 Host 回合登记。首轮重试时即使已带上原生对话 ID，也会先按原键查找并核对同一轮登记。每轮在发送前保存提示、请求标记和日志位置，App 接受后先保存原生身份，再更新会话索引。重连时按登记顺序补齐遗漏的轮次。导入会话中，若 Stop 回执先于会话 ID 的保存，插件会核对回执中的请求和会话 ID 后恢复原始 Skill 提示。传输失败且接收状态不明时，Sidecar 单独写入 `starts/<请求ID>.unconfirmed`。已确认的原生会话 ID 优先，迟到的传输失败只记录标志，离线恢复会拒绝有该标志的请求。同一回合更改文本或模型会被拒绝。上一轮尚无终态时暂停续聊。

Sidecar 启动时会清理已经退出的进程留下、仍在准备阶段的请求。派发前会先写入状态，再调用原生接口。若 agentapi 进程创建失败或 Hub 在请求入口拒绝消息（HTTP 405、415），且没有原生接收证据，可修正问题后在原线程重试。进程启动后收到 agentapi 错误、丢失响应、请求超时或 Hub 返回 HTTP 400、401、403 等无法确定接收时点的错误时保留登记，避免重复执行。旧版缺少准备阶段标识的记录也按可能已发送处理。

Orchestrator 首轮在调用 `StartCascade` 前，先在 Sidecar 数据目录的 `unpaired/<候选对话 ID>.json` 保存请求 ID、项目 ID 和提交键的哈希。确认原生接收后清理该记录。创建中断或首条消息被拒绝时，可用候选 ID 在 App 核对是否留下空会话。插件不会据此认领、删除会话或重发消息。

管道中断时，插件先核对提交记录。原生 ID 尚未写入时，普通首轮按项目和自动生成的标题从本机 SQLite 索引查找唯一的主对话，Orchestrator 和带 Skill 引用的首轮使用预先分配的 ID。只有原 Host 回合可认领迟到的首轮回执。重新打开线程可恢复已经确认的历史。还需在提交位置之后的原生输入中找到完整的请求标记才能认领。证据不足时保留未确认状态。若 Host 进程在保存关联前退出且原线程无法恢复，可在 App 核对后手动导入原生对话。

全局 Stop Hook 会收到其他会话的结束事件。首轮等待确认时，Hook 暂存候选顶层会话的 ID 和结束原因。读取可见日志 `transcript.jsonl` 前，先核对事件 ID 与已绑定的会话或上述唯一候选。App 2.41 上报的 `transcript_full.jsonl` 仅用于验证路径。首轮或带本轮标记的 Stop 早于日志写入时，插件保留结束通知，等待、重读历史和下一次续聊时会再次核对。登记超时后，带唯一请求标记的首轮通知仍可暂存，待原生输入确认后处理。匹配到本轮输入后，插件识别同一对话的后台任务通知和 SDK 注入的系统提醒。新的用户输入会隔开两轮回复。首轮提前保存的无标记正常 Stop 可以采用下一次输入前本轮已完成的模型回复。正常 Stop 遇到无正文的终态会写入失败回执，工具仍在运行时继续等待。缺少标记的续聊 Stop 需要本轮最终回复、取消或错误的证据。本轮模型明确完成且没有工具调用时，空正文也能确认无回答的失败终态。若已有无标记的取消或失败通知，App 追加消息后仍可从新输入前的对应终态恢复回执。取消可以由本轮日志的 `CANCELED` 或该对话 SQLite 的请求标记、执行记录和步骤范围确认。日志和数据库中任一处出现下一条用户输入时，后续执行记录都归入新轮次。

续聊的无标记正常 Stop 需要独立核对。插件用提交前记录的执行器编号和请求标记定位本轮。存在原生数据库时，若读取执行器编号失败，插件会在发送前返回可重试的忙碌状态。最新执行器须正常结束于本轮无工具调用的模型步骤，日志与 SQLite 须一致。模型步骤报错时写入失败回执。当前轮需要桌面摘要完全空闲且步骤数一致。如果首次读日志时下一条用户输入已经出现，插件会核对日志与数据库的输入边界。两处均显示该输入紧接着本轮回复时，可独立确认上一轮。若后续执行记录仅缺少结束原因且末步已越过共同确认的输入边界，插件可跳过该记录。末步未知时继续等待。回复后的 SDK 提醒也计入原生步骤数，插件会逐条核对来源与顺序。遇到其他代理发来的消息时，只在原生日志和数据库的消息头一致、类型为 `agent_message`、本轮执行器紧邻该消息之前正常结束时，才恢复上一轮的正常 Stop。导入时沿用这一边界，独立代理的输出不会覆盖前一轮用户回复，其用量也不计入上一轮。无法判断消息归属时暂缓对齐。若数据库已有新的代理消息，即使日志尚未更新，插件也会拦截停止请求。工具报错或工具被取消后，模型仍可继续工作，此时仍可请求停止整轮。日志或执行记录尚未写完时保留通知，稍后复核。只有可见日志、没有原生数据库的配置，仅在实时收到完全空闲的 Stop 时使用当时可见的终态。

Host 通过 `turn.completed` 处理监听和通知。

`~/.gemini/antigravity/sidecar_data/codexhost-desktop/data/` 中的 `starts`、`sessions`、`pending`、`completed` 分别记录各轮提交、对话索引、处理中请求与结果。内容包括目录、明文提示和回复。`endpoint` 含本次启动密钥。仅让本地账户访问这些文件，勿提交或分享它们。原版 App 另有自己的对话历史与 Sidecar 日志。

无法核对回复时不会猜测结果或自动重发。Windows 暂时阻止替换登记文件时，插件对同一文件替换最多重试八次，累计等待 3.56 秒。目标路径已是目录时立即报错并核对提交记录。等待原生回复 30 分钟后本地报告失败，仍缺终态的会话会保持忙碌。请先在 App 查看是否需要审批或停止任务，待终态写入后可恢复原会话。若事件已丢失，请保留原生记录并新建线程，不要重复执行有副作用的任务。

### 手动解除未送达的登记

仅用于 Sidecar 写完派发登记后异常退出、且你已在 App 确认该条消息从未送达的情形。先核对 `data/pending/<请求ID>.json` 中的 `requestId` 和 `submittedAt`，以及 `data/starts/<startKey>.json` 中的工作目录和原始提示。首轮使用 CodexHost 线程 ID，续聊使用 pending 里的原生 `conversationId`。在源码包 `packages/adapters/antigravity-desktop` 下使用 Node 22.19+ 或 24.x 选择对应命令预览。

```powershell
node recover-unsent.mjs --first <Host线程ID> <请求ID>
node recover-unsent.mjs <原生对话ID> <请求ID>
```

预览会输出这次检查的 `confirmation` 值。请等其他任务完成，退出原版 App、Sidecar 和使用这个账户的 CodexHost 服务，核对实际 Host 数据目录（自定义目录使用 `CODEXHOST_DATA_DIR`）。如仍确认未送达，保持离线并执行以下命令。

```powershell
node recover-unsent.mjs --first <Host线程ID> <请求ID> --confirm-unsent <confirmation值>
node recover-unsent.mjs <原生对话ID> <请求ID> --confirm-unsent <confirmation值>
```

脚本只处理已过期的派发登记。首轮需有稳定的 Host 线程关联。若专用项目中已有匹配标题、其他活动对话或提交后更新的记录，脚本会拒绝恢复。普通首轮还会核对原生会话数据库、写入日志和对话目录的文件时间，包括尚未进入摘要索引的会话。若发现提交前两秒起有无法排除的变动，或文件状态无法核实，请保留登记并在 App 中核对。Skill 和 Orchestrator 首轮还需核实预分配的候选会话为空且空闲，保留其 `unpaired` 记录。

导入原生对话后第一次发送也用续聊命令。该次登记必须带有 `imported: true`，且原生工作区和提交目录仍一致。旧版登记缺少此标记时请保留原记录。已有 Host 历史的续聊需核实此前各轮回执。如果发布回执时中断，脚本允许同一目录内指向该回执的唯一发布临时硬链接，其他额外链接会阻止恢复。缓存缺失或落后时，脚本会按顺序核对已确认的提交记录，忽略发布中断留下的临时文件。目录按系统的绝对路径规则比较，允许末尾分隔符不同。所有续聊都需要核实原生空闲状态、日志、步骤和执行边界。已有 Stop、回执或传输失败登记时请保留原记录。

脚本完成最后一次复核后才移走 `starts` 登记，原登记和待处理文件保留在 `data/unsent-<请求ID>/`。中途退出时，用原参数重新预览。脚本也会复核旧版留下的两份归档文件。返回 `archived: true` 表示归档齐全且本次复核通过。若返回 `confirmation`，再次确认未送达后可继续。若已出现新的原生活动或 Stop，请保留现场并核对 App 历史，避免重复发送。

回滚中断可能使同一文件同时出现在活动目录和归档目录。脚本仅在这两个路径是该文件仅有的两个硬链接时允许离线确认并保留归档。其他冲突请保留现场。脚本不会发消息、修改原生数据库或关闭进程。重新打开原线程，核对历史后自行决定是否发送下一条消息。误认未送达可能造成重复执行。

## 停用

先完成或在 App 内停止未完成任务。移除 `enabled.json` 中本插件的 ID、`hooks.json` 与 `config.json` 中本插件对应的条目和专用 Sidecar 定义。Host 下次启动时不再加载此插件。保留其余配置。需要恢复历史时保留 App 项目和本地记录。
