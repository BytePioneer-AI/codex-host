# 跨 Harness 上下文交接（Cross-Harness Handoff）

跨 Harness 上下文交接允许用户从任意已有 Thread（官方 Codex 或外部 Harness）的已完成 Turn 出发，在相同工作目录（`cwd`）下派生一个目标 Harness 的独立新 Thread，并将按规则裁剪的上下文注入目标会话。每个 Thread 仍严格归属单一 Harness，正向交接保留源 Thread 的历史。用户也可以将后续进展交回链中较早的 Thread，继续在原会话工作。

## 契约与持久化

- **共享契约**（`packages/shared-contracts/src/thread-handoff.ts`）：
  - Host RPC：`codexhost/thread/handoff`（`THREAD_HANDOFF_METHOD`），参数为 `sourceThreadId`、可选 `lastTurnId`、`targetHarnessId`、可选 `targetModel`（原始模型 ID 或 `harnessModelRefKey`）、可选 `targetThinkingOptionId`、可选 `rebindWatches`（默认关闭）、可选 `rebindGroupMembers`（默认 `true`）与可选 `expectedGroupMember`（`{ roomId, memberId }`，用于群内发起交接时前置校验目标座位尚未切换至其他 Thread）。
  - 返回必填的 `{ threadId, handoff }` 及按请求提供的重绑清单，其中 `handoff`（`ThreadHandoffMetadata`）记录来源与目标 Harness/Model、总轮数、交接点轮次号、携带轮次列表、省略轮次数、`<handoff_context>` 预览文本与创建时间；当源 Thread 属于群聊的非移出成员且未关闭 `rebindGroupMembers` 时，Host 先在构建交接包前拒绝仍有进行中 Turn 或座位已变更的请求，创建目标 Thread 后再自动将对应群成员座位重绑至目标 Thread（保留身份、角色、`showInSidebar` 与未读游标，迁移旧 Thread 上待处理唤醒至目标 Thread，并在 `reboundGroups` / `groupRebindFailures` 中显式返回成功与失败房间）。为兼容 `v0.35.1` 等以 `.strict()` 解析 `{ threadId, handoff }` 的旧版客户端，当请求同时省略 `rebindGroupMembers`、`expectedGroupMember` 与 `rebindWatches` 时，Host 仍默认执行群席位重绑并广播 `GROUPS_CHANGED_EVENT`，但响应仅返回 `{ threadId, handoff }`；新版 Web 前端始终显式传递 `rebindGroupMembers` 以获取完整重绑结果。
  - `codexhost/thread/inspect` 与 `ClientThreadSnapshot` 均携带可选 `handoff` 字段；Web 端投影键为 `codexhostHandoff`（`WEB_HANDOFF_PROJECTION`）。
- **元数据持久化**（`packages/mapping-store/src/thread-handoffs.ts`）：
  - 以目标 `targetThreadId` 为键写入 `<store>/handoffs/handoffs.json`，官方 Codex 与外部 Harness 目标统一保存。
  - 删除目标 Thread 时自动清理对应交接记录；读取该元数据不唤醒冷态会话。

## 活跃 watch 承接

`rebindWatches: true` 承接源 Thread 在交接时持有的活跃订阅。仅在交接点位于源 Thread 的最新轮次时迁移。历史切点保留源 Thread 的活跃订阅。省略此参数或传 `false` 时，现有 watch 继续通知源 Thread，返回值省略 watch 清单。

Web 网关收到显式布尔值时，用同一源 Thread 路由调用只读方法 `codexhost/thread/handoff/capabilities`。确认 `watchRebindV1: true` 后可发送新字段。旧 Host 缺少该能力时，显式开启会在创建目标前报错，显式关闭会省略新字段。未提供参数的客户端按原协议直接交接。

Host 在当前 Runtime 中为源 Thread 设置内存守卫，拟承接订阅的摘要计入上下文字节预算。另一笔同源承接在创建目标前返回冲突。目标上下文就绪后，群席位与 watch 分别执行重绑。已建目标的结果可以同时包含成功项和失败项：

- `reboundWatches` 含订阅标识、观察对象、原状态，以及成功改写的状态 `rebound`。
- 集合条目使用 `provider: "thread-watch"`、`kind: "watchSet"`、集合 ID 和成员数 `memberCount`。交接摘要按集合展示，整个交接包上限为 16,000 个 UTF-8 字节。
- `inFlightWatches` 记录已经向源 Thread 发起投递的单路通知，以及已开始发送或缺少投递行的 `inFlight` 集合；尚处于发送前写盘中的集合仍按待投递迁移。
- `watchRebindFailures` 记录条件冲突或写入失败等原因。

订阅范围、信箱承诺和重启时序见[异步 Thread 观察](thread-watch.md#交接承接)。

## 上下文打包规则

由 `packages/host-runtime/src/thread-handoff.ts` 纯规则构建，不调用 LLM 总结，总大小硬上限为 `16,000` UTF-8 字节（`<handoff_context>...</handoff_context>`）：

1. **交接头与最新 Plan**：包含防注入说明（声明内容为历史记录而非新指令）、来源 `thread://`、来源与目标 Harness/Model、`cwd`、轮次边界、以及现有 CLI 原文回查命令：
   `"$CODEXHOST_CLI_PATH" thread read <sourceThreadId> --view messages --from <n> --to <m> --format text`
   若源会话存在 Plan，紧随其后附上（上限 2 KB）。
2. **初始需求锚点（Turn 1）**：仅保留第 1 轮用户输入，超长时按 UTF-8 字符边界截前段（`cutStartUtf8`）。
3. **尾部倒序完整轮次**：从交接边界 `K` 往前倒序装填，至少保底包含第 `K` 轮。单条消息上限 5 KB，采用非对称截断——用户输入留开头，助手回复留结尾以保留结论；最近 1–2 轮附简短 `[edited <path>]` 与 `[command: ... (ok|failed|cancelled)]` 摘要以补齐 `thread read --view messages` 不含工具记录的空白。
4. **中间省略轮次目录**：当存在被省略的中间轮次时，在剩余预算内附每轮 1 行索引（最多 25 行、上限 2 KB，取用户首句前 50 字符），超出上限仅标明省略区间供新 Agent 通过 CLI 按需分页读取。

## 双通道注入与边界

由 `packages/host-runtime/src/thread-handoff-executor.ts` 统一执行四向交接（`Codex ↔ 外部 Harness`、`外部 A ↔ 外部 B`、`Codex → Codex`），仅以 `status === "completed"` 的 Turn 作为有效交接边界，且仅当 `livePlan.turnId` 落在边界内才附带实时 Plan：

- **目标为官方 Codex**：通过官方 `thread/start` 创建新会话（如指定思考档位则写入 `config.model_reasoning_effort`；若源 Thread 绑定了自定义 Role，则同步传入 `developerInstructions` 并保存 `officialRoleSnapshot`），再调用原生 `thread/inject_items` 写入 `<handoff_context>`；注入失败时回滚清理新建 Thread、角色快照与交接记录。
- **目标为外部 Harness**：创建新外部 Thread（继承源 Thread 的 `roleSnapshot` 与 `projectlessWorkspace`），将角色启动指令（如有）与 `<handoff_context>` 写入 `pendingInjectedText`，首轮发送时由 `withInjectedText`（1:1 会话）或 `withRoleOnlyInjectedText`（群聊唤醒，仅校验放行未释放的角色指令与持久化匹配的 `<handoff_context>`，继续严格隔离后续 1:1 私有 `thread/inject_items`）自动置前、回放时由 `withoutInjectedText` 按 SHA-256 剥离前缀以保持气泡干净。对于延迟生成 `nativeRef` 的外部 Harness（如 Claude Code、Antigravity、Pi），带有待注入上下文的 `creating` 记录会立即进入 `thread/list` 并在重启后保留，冷态打开或首轮发送时懒创建底层会话、注入上下文并绑定 `nativeRef`。已注册的原生 Harness 斜杠命令在 `#beginExternalInputTurn` 中走 `#beginExternalCommand` 而不经过普通 Turn 注入路径，因此自然延后至下一条普通用户消息再注入，而 `/tmp ...` 等普通路径文本则正常注入上下文。

## Web 与 Desktop 入口

Web 的 Harness 选择器接受 `completed` 和 `unknown` 两种 `turn/end` 作为交接点。宿主在 Turn 映射中保存外部 Harness 实时报告的成功或取消结果，执行失败仍由 `failedTurns` 记录。如果轮次先成功、原生身份稍后才确定，宿主在匹配到该轮次时保存成功结果。只有原生历史结果为 `unknown` 时，回放才使用映射中的结果。仅有历史时间戳的轮次仍显示「已结束」。如果最近一轮失败或中断，选择器回溯到前一个可交接的轮次。

- **Web 网关与前端**（`packages/web-server/src/ch-thread-handoff.ts`、`apps/web-ui`）：
  - `session/handoff` 解析消息边界 `atSeq`（缺省时取最新已完成轮次）并透传 `rebindGroupMembers` 与可选 `expectedGroupMember`，调用 `codexhost/thread/handoff`，刷新会话后通过 `codexhostHandoff` 投影持续展示；若源会话为群成员（或群列表状态尚未确认），交接弹窗默认展示「同步切换群成员会话」开关，本地群聊页成员操作菜单亦提供「交接至其他 Agent」直接入口；席位重绑成功后无需移出重加即可继续在群聊中正常对话，若目标会话已创建但席位重绑部分或全部失败，前端保留目标会话并提示用户打开新会话或进入单独重试重绑恢复流程。
  - 已绑定本地会话的 Composer Harness 选择器（`HarnessSelect`）在当前 Harness 下方列出可交接的目标 Harness，点击后打开目标选择弹窗（`HandoffModal`）并自动预选该 Harness 与其默认模型；消息尾操作栏（`TurnTailNodeView`）保留任意历史轮次切点的「上下文交接」入口。新会话顶部在首轮已加载时渲染居中可折叠的 `HandoffDivider`（显示来源 → 目标图标与名称、轮次摘要、跳回源会话按钮及只读预览）。
- **Codex Desktop 扩展**（`packages/renderer-extension/src/renderer-agent-picker.ts`、`renderer-handoff-control.ts`、`renderer-handoff-view.ts`）：
  - 与 Web 端保持一致：已绑定会话的 Composer Agent 选择器不再锁死，展开后顶部显示当前 Agent（`✓`），下方列出可交接目标（含折叠的「更多 Agent」与未安装引导），点击目标后按当前 Host 路由（`clientForHost`）打开目标选择弹窗并自动预选该 Harness（模型选项保留 `harnessModelRefKey`），确认后通过 `openRendererThread` 切入新会话。
  - 打开带 `handoff` 元数据的会话时，在首轮消息前（空会话回退至 Composer 上方）渲染居中可折叠的交接分割条，支持跳回源会话与只读预览，切换会话或卸载时完整清理。


## 交回已有 Thread

打开已经交出工作的会话时，Web 在输入框上方显示当前主对话的标题、Agent 和可用的模型名称。用户可以打开主对话，也可以选择「交回此对话」。Web 与 Desktop 的确认框显示增量包的预览、参与棒数和轮数。「同时把仍在运行的子任务通知转给此对话」默认勾选，切换后会刷新预览。若来源仍坐在目标原先的群成员座位上，确认框还提供换回座位的开关。确认框按宿主错误码显示本地化提示，可重试刷新预览。恢复已接受的交回时，群座位和订阅开关都锁定为原选择。成功后，目标记录显示可展开的「上下文交回」，来源记录提供返回目标的链接。Desktop 的入口复用当前 Composer 和 Host 连接。

交回支持官方 Codex 和本机的外部 Harness。Host RPC 为 `codexhost/thread/handoff/return`，公开接口为 `POST /v1/thread/handoff/return`。两端必须存在且不同，目标必须是曾承担这项工作的链成员、尚未归档且空闲。归档已进入处理流程时，交回返回临时忙碌。若目标在故障恢复前已归档，解除归档后才能继续收尾。待回答问题和待审批请求也会阻止交回。来源最后一轮须已结束。提供 `lastTurnId` 时，Host 核对来源最后一轮的 ID，包括中断或失败的轮次。新客户端还会把预览中的 `previewRevision` 原样提交。这个值绑定链的连线、链首和各成员的轮次进展。中间成员新增或更新轮次、补齐会影响打包的起始时间，都会使旧确认失效。提交时 Host 在同一组预留下复核整条链，任何一棒还有在途轮次都要等它结束后再确认。Desktop 收到链首变化时关闭旧确认框。预览使用只读 Host RPC `codexhost/thread/handoff/return/preview`。CLI 可分别选择换回群成员座位和承接订阅。公开接口、CLI 和 MCP 的 `rebindWatches` 默认关闭。

```sh
codexhost thread handback <source> --to <target> [--last-turn-id <turn>] [--rebind-group-members] [--rebind-watches]
```

Host 从目标最近一次交出工作的时刻起，按时间整理其他成员的新进展。比如 O → N → N2 后交回 O，预览会按先后列出 N 和 N2 的工作。中断轮次可以贡献已产生的回复和操作摘要。目标自己的新轮次触发核对两边进展的提醒。包尾记录来源工作区的分支、HEAD、改动统计、状态，以及仍在运行或等待回答的子对话。原生端已明确删除的子对话会从清单中略去。读不到 Git 信息时注明不可用。

整个包沿用正向交接的 16,000 字节 UTF-8 预算，优先给每一棒留出空间，再纳入较新的轮次。`includedTurns` 和 `omittedTurns` 分别报告携带和省略的轮次。插件通过普通消息传递历史时，应在消息开头用 `<handoff_context>…</handoff_context>` 包住历史部分。Host 组包时剥离这个前缀，保留闭合标记之后的新要求。在旧版官方历史缺少轮次时间时，Host 可以用本机 rollout 中同一会话、同一轮次的结束事件定位边界。若已有会话的轮次仍无法归属到交接前后，例如插件登记时刻与完成时间落在同一秒且缺少更精确的证据，Host 返回 `UNSUPPORTED`。

确认之后，Host 向已有 Codex Thread 调用 `thread/inject_items`，或把上下文加入外部 Harness 的待发队列。交回本身不启动模型轮次。交回记录写在 mapping-store 的 `handoffs/links.json`，与原生正向交接的 `handoffs/handoffs.json` 分开。线程树的 `handoffs[target]` 表示正向来源，`handoffReturns[target]` 表示最近的交回来源，两种边都要求端点出现在 `nodes` 中。旧版快照可省略 `handoffReturns`。

交回包列出来源仍在运行或等待回答的直属子对话，包括可识别的 Subagent 和 Side Chat。启用 `rebindWatches` 后，包尾另列拟承接的订阅快照，计入同一字节预算。来源持有的活动单项 watch、信箱的 `watchAfterDelivery` 承诺及整个 `watch-all` 集合都可以承接，范围不限于直属子对话。关闭时，订阅继续通知来源。

交回复用正向交接的订阅守卫。Host 在注入前占用来源和目标，两端任一已有重绑时返回可重试的 `THREAD_BUSY`。校验和注入均成功、交回关系落盘后，Host 才按原 ID 将活动订阅改为通知目标。集合保留成员状态、指定轮次与截止时间；信箱正文继续发往原收件人。已开始投递的通知由来源接收。提交回执中的 `reboundWatches`、`inFlightWatches`、`watchRebindFailures` 分别给出实际搬运、在途和失败的条目。若目标已有相同订阅、搬运会造成自订阅或写入失败，该项保留原归属。详见[异步 Thread 观察](thread-watch.md#交接承接)。

来源空闲时，直接发给它的私聊信箱消息照常单独送达。下次订阅通知或已排队的信箱消息自动唤醒来源时，才会一起送达英文留言 `This task was handed back to [the main conversation](thread://<id>). If you are woken again, reply only: Handed back.`，其中 `<id>` 是交回目标的 Thread ID。每个来源单独保留一条交回提示，信箱容量留给普通邮件。提示使用交回操作 ID 持久化。明确未起轮的拒绝保留提示，投递结果未知或已经确认的提示在重启后也不会再次附送。

启用群聊换座时，Host 只自动更新本机协调房间里的本机成员。混合群的本机座位也可换回。预览与提交按当前来源和原座位历史匹配，取得房间锁后再核对同一个成员。换座成功时更新目标工作目录，无法核实时清除旧目录。请求换座时若无法读取原座位清单，Host 在注入前返回可重试错误。回执在 `reboundGroups` 中列出已换回的座位，在 `groupRebindFailures` 中说明已变更的候选，以及本机房间中与这次交回匹配但由 Peer 执行的座位。失败条目的可选 `code` 标明远程成员、席位变更、群聊已删除或目标已是成员。对于 `REMOTE_MEMBER`，Web 和 Desktop 提示用户在该群聊的协调宿主上手动换回席位。其他主机协调的房间由各自的协调者管理。

若个别房间暂时无法写入，Host 仍会在守卫释放前处理已请求的订阅搬运，并登记来源留言。已发布的交回日志保留未完成的换座，待房间恢复后补办。

外部 Harness 的本机群唤醒只有在成员座位实际换回，且待发队列位置和已保存的交回预览都匹配时，才能携带这个包。手动换座会清除旧绑定的授权。远程群唤醒的文本和附件都由成员 Host 过滤，私聊待发内容留给下一次私聊。新的 Hub 显式区分群唤醒和直接输入。新的 Peer 也识别以前的 `group-wake:<uuid>` 请求，无法判定来源时保留待发交回包。旧 Peer 可以继续使用原有的混合群聊。

### 注入后恢复关系记录

Host 在注入前为这次交回分配操作 ID，并将源、目标、原确认轮次、当时的链、换座和订阅搬运选择及预览存入目标专属的恢复日志。收到注入确认后先保存回执，再发布 `links.json`。如果发布失败，重新打开同一来源和目标的交回预览，沿用原确认轮次、换座和订阅搬运选择提交。Host 以原包和原创建时间补登关系，再按原选择处理换座和订阅搬运。关系发布和后续处理分别记录。若关系已生效而收尾暂时失败，交回 RPC 在错误数据中返回 `code: "DELEGATION_FAILED"`、`published: true` 和 `retryable: true`。Web 和 Desktop 会说明上下文已交回，并可用原请求继续收尾。短暂的写入失败会触发后台重试。重启后，持有这些关系的 Host 扫描已发布且尚未收尾的操作。调用方也可用原参数重试。两条路径都按操作 ID 继续未完成的换座、订阅搬运和提示登记。恢复只处理原操作记下的座位和订阅。较早版本的日志如果缺少稳定的座位或订阅标识，回执会列出无法安全恢复的项目，供用户手动核对。明确拒绝注入的请求可以重新预览、提交。

外部 Harness 的待发队列与操作回执在同一条 Thread 记录中原子保存。对原生 Codex 目标，Host 在新预览时检查目标 rollout 的文件身份与偏移，在派发前重新读取并保存当时的位置。若无法取得有效位置，操作返回可重试的 `RUNTIME_UNREACHABLE`，此时尚未派发注入。仅打开新的目标会话不能保证生成 rollout。新目标可在 Codex 保存首轮 Turn 后重试，已有目标可在本机能重新读取其原生历史后重试。

若 Codex 在注入发出后丢失确认，请保留操作 ID 和 `handoffs/pending-return-*.json`。Host 需要在同一份已核验的原生 rollout 中，从派发前的偏移起读到与冻结预览完全匹配的用户上下文包，才能确认这次投递。原文件已轮换、暂时不可读或仍缺少匹配记录时，操作保持未决。已有注入回执的操作可按日志继续发布和收尾，无需再次注入。

链未变化时，确认投递后可用原参数继续。若 N → O 的投递结果仍未知，插件又登记了 N → N2，从 N2 到 O 的预览和提交均会返回 `CONFLICT`。用户可以继续在 N2 工作，并用原操作 ID 核对 O 的历史。待 Host 能确认旧包已送达，且链上有尚未交回的进展时，再从 N2 预览并确认。Host 用旧回执识别 O 已收到的进展，失效操作的换座和通知搬运不会作用到新链。

## 插件登记与读链

| 接口 | 参数 | 行为 |
| --- | --- | --- |
| `POST /v1/thread/handoff/link` | `sourceThreadId`、`targetThreadId`、`provider`，可选 `createdAtMs` | 登记一次已发生的本地交接。重复登记同一对保留原时间和归属，目标已有其他来源时报冲突。 |
| `POST /v1/thread/handoff/unlink` | `targetThreadId`、`provider` | 撤下该插件登记的正向边。原生交接或其他插件登记的边会返回冲突。 |
| `POST /v1/thread/handoff/chain` | `threadId` | 返回 `headThreadId`、成员及其最近接收时间、按创建顺序排列的正向与交回连线。孤立会话返回自身。 |

这里的 `provider` 是登记关系的插件 ID。登记和撤销只改变关系，不传递上下文。三项写操作沿用 `thread/send` 的调度权限，读链使用只读权限。旧版 Host 会将新路径报告为未知路由，插件可据此退回原有行为。

主对话是最近一次收到上下文的会话。接收时间相同时按连线创建顺序，再按 Thread ID 决定。需要精确判定主对话的客户端应读取 `headThreadId`。公开链视图最多返回 32 个成员，包含查询会话和主对话，只显示端点都在视图中的连线。Host 组包时读取完整关系，不受显示上限影响。
