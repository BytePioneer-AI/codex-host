# 跨 Harness 上下文交接（Cross-Harness Handoff）

跨 Harness 上下文交接允许用户从任意已有 Thread（官方 Codex 或外部 Harness）的已结束 Turn（含 `completed`、`interrupted`、`failed`/限流等终态，仍阻止 `inProgress` 进行中轮次）出发派生一个目标 Harness 的独立新 Thread，并将按规则裁剪的上下文注入目标会话。目标默认沿用源 Thread 的工作目录（`cwd`）与标题；当交接重绑本地群成员座位时，目标工作目录按该座位的工作区规则确定（未固定为显式 `cwd`/worktree 的本地座位使用当前群 `defaultCwd`，显式 `cwd`/worktree 与旧版关联 worktree 保留自己的目录），目标标题使用成员 `displayName`。每个 Thread 仍严格归属单一 Harness，源 Thread 保持只读不动。

## 契约与持久化

- **共享契约**（`packages/shared-contracts/src/thread-handoff.ts`）：
  - Host RPC：`codexhost/thread/handoff`（`THREAD_HANDOFF_METHOD`），参数为 `sourceThreadId`、可选 `lastTurnId`、`targetHarnessId`、可选 `targetModel`（原始模型 ID 或 `harnessModelRefKey`）、可选 `targetThinkingOptionId`、可选 `targetRoleSlug`、可选 `rebindWatches`（默认关闭）、可选 `rebindGroupMembers`（默认 `true`）与可选 `expectedGroupMember`（`{ roomId, memberId }`，用于群内发起交接时前置校验目标座位尚未切换至其他 Thread）。
  - 返回必填的 `{ threadId, handoff }` 及按请求提供的重绑清单，其中 `handoff`（`ThreadHandoffMetadata`）记录来源与目标 Harness/Model、总轮数、交接点轮次号、携带轮次列表、省略轮次数、`<handoff_context>` 预览文本与创建时间；当源 Thread 属于执行交接的 Host 上的本地群聊非移出成员且未关闭 `rebindGroupMembers` 时，Host 先在构建交接包前拒绝仍有进行中 Turn 或座位已变更的请求，创建目标 Thread 后再自动将对应群成员座位重绑至目标 Thread（保留身份、角色、`showInSidebar` 与未读游标，迁移旧 Thread 上待处理唤醒至目标 Thread，并在 `reboundGroups` / `groupRebindFailures` 中显式返回成功与失败房间）。仅在该重绑路径中，目标工作目录与标题在构建交接包和创建目标前按预检时匹配的本地群席位分别解析：所有席位解析出同一有效目录时统一使用该目录（标题取 `expectedGroupMember` 对应席位或首个匹配席位的 `displayName`），`<handoff_context>` 的工作目录仍为源 `sourceCwd`，用于解释源 Turn 中的相对路径，重绑时在房间锁内再次校验每个席位的有效目录并同步写入成员 `cwd`；若预检时匹配的多个席位解析出不同目录，则在创建目标线程和任何改绑之前以 `Group handoff workspace conflict` 错误拒绝，不产生目标线程或部分写入。预检仅覆盖当时匹配的席位，不阻止其他房间随后加入源 Thread。提交阶段重新列举匹配房间；迟加入席位或目录变化导致校验不通过时，不写入任何席位，已创建的目标 Thread 及交接上下文保留，并返回 `groupRebindFailures`；单个房间保存失败时如实计入 `groupRebindFailures`，不回滚其他已保存房间，也不构成跨群事务。未重绑群座位（非群成员、`rebindGroupMembers: false` 或 `targetRoleSlug` 指定角色）的交接仍沿用源 Thread 的 `cwd` 与标题。为兼容 `v0.35.1` 等以 `.strict()` 解析 `{ threadId, handoff }` 的旧版客户端，当请求同时省略 `rebindGroupMembers`、`expectedGroupMember` 与 `rebindWatches` 时，Host 仍默认执行群席位重绑并广播 `GROUPS_CHANGED_EVENT`，但响应仅返回 `{ threadId, handoff }`；新版 Web 前端始终显式传递 `rebindGroupMembers` 以获取完整重绑结果。
  - `codexhost/thread/inspect` 与 `ClientThreadSnapshot` 均携带可选 `handoff` 字段；Web 端投影键为 `codexhostHandoff`（`WEB_HANDOFF_PROJECTION`）。
  - Web 的 `session/handoff/history` 通过 `codexhost/thread/handoff/history` 读取上一段原生会话。Host 根据目标 Thread 的已保存交接记录确定来源和轮次边界，每次最多读取 5 轮用户消息及最终回复。请求接受目标 Thread 和分页位置。历史随源 Thread 当前可读记录读取，工具过程和附件可在源 Thread 中查看。
  - **交接给角色**：传入 `targetRoleSlug` 时，Host 读取该 Role，目标 Thread 使用其 Harness、模型（`id~fast` / `id~ultrafast` 解析为 `serviceTier`）、思考档位、提示词与身份快照（名称、头像、强调色），替代源 Thread 的角色；显式传入的 `targetModel` / `targetThinkingOptionId` 仍优先。`targetHarnessId` 必须等于 Role 当前的 Harness，否则以 `-32602` 拒绝（Role 已改绑 Harness，需重新选择）；Role 不存在同样返回 `-32602`；Role 的 Harness 插件未加载或已停用时返回 `-32070`，均不创建目标 Thread。群聊席位保留各自的角色身份，因此角色交接不重绑群成员座位：显式 `rebindGroupMembers: true` 或携带 `expectedGroupMember` 时以 `-32602` 拒绝。
- **元数据持久化**（`packages/mapping-store/src/thread-handoffs.ts`）：
  - 以目标 `targetThreadId` 为键写入 `<store>/handoffs/handoffs.json`，官方 Codex 与外部 Harness 目标统一保存。
  - 删除目标 Thread 时自动清理对应交接记录；读取该元数据不唤醒冷态会话。
- **子会话父节点继承与子委派迁移**：
  - 常规最新轮次交接（与活跃 watch 承接对齐：`!targetRoleSlug` 且 `boundaryTurnNumber === totalTurns`）成功后，若源 Thread 本身为活跃本地委派子会话（`parent -> source`，非合成来源且无远端 Peer 委派祖先），Host 会先将目标 Thread 挂载到同一父节点下（`parent -> target`，状态 `completed`），使其在侧栏会话树中继承原父级归属；随后将源 Thread 的直接委派子会话（含已完成与运行中）的 `parentHostThreadId` 迁移至目标 Thread，孙节点、已脱离（`detached`）记录与无关树保持不变，并保留原有委派 `createdAt`、交接链历史与防自环/防成环约束；最后通过 `codexhost/thread/tree/changed` 刷新 Desktop、Web 与 CLI 查询视图。历史轮次切点分叉、角色交接（`targetRoleSlug`）以及源 Thread 具有远端 Peer 委派祖先（`peer:<scope>`）时跳过父节点继承与子委派迁移；交接失败时不写入任何树关系。

## 活跃 watch 承接

`rebindWatches: true` 承接源 Thread 在交接时持有的活跃订阅。仅在交接点位于源 Thread 的最新轮次时迁移。历史切点保留源 Thread 的活跃订阅。底层 `codexhost/thread/handoff` 在省略此参数或传 `false` 时，现有 watch 继续通知源 Thread，返回值省略 watch 清单。

Web 网关与 Codex Desktop 在发起常规交接时，用同一源 Thread 路由调用只读方法 `codexhost/thread/handoff/capabilities` 探测目标 Host 的 `watchRebindV1`：

- **Web 常规交接**（Web 单聊与群聊成员交接，省略 `rebindWatches` 且未传 `targetRoleSlug`）：当目标 Host 返回 `watchRebindV1: true` 时自动附带 `rebindWatches: true`；旧 Host 返回 `watchRebindV1: false` 或不支持能力查询方法时，安全省略该字段并正常交接。
- **Web 角色交接**（传入 `targetRoleSlug` 且省略 `rebindWatches`）：不启用活跃 watch 迁移，保持原会话承接既有订阅回执。
- **Web 显式参数**：显式传入 `rebindWatches: true` 时，旧 Host 缺少该能力会在创建目标前拒绝（fail-closed）；显式传入 `rebindWatches: false` 时跳过迁移，对旧 Host 省略新字段。
- **Codex Desktop 交接**：确认目标 Host 返回 `watchRebindV1: true` 时附带 `rebindWatches: true`；旧 Host 不支持时省略该字段并正常交接。

Host 在当前 Runtime 中为源 Thread 设置内存守卫，拟承接订阅的摘要计入上下文字节预算。另一笔同源承接在创建目标前返回冲突。目标上下文就绪后，群席位与 watch 分别执行重绑。已建目标的结果可以同时包含成功项和失败项：

- `reboundWatches` 含订阅标识、观察对象、原状态，以及成功改写的状态 `rebound`。
- 集合条目使用 `provider: "thread-watch"`、`kind: "watchSet"`、集合 ID 和成员数 `memberCount`。交接摘要按集合展示，整个交接包上限为 16,000 个 UTF-8 字节。
- `inFlightWatches` 记录已经向源 Thread 发起投递的单路通知，以及已开始发送或缺少投递行的 `inFlight` 集合；尚处于发送前写盘中的集合仍按待投递迁移。
- `watchRebindFailures` 记录条件冲突或写入失败等原因。

订阅范围、信箱承诺和重启时序见[异步 Thread 观察](thread-watch.md#交接承接)。

## 上下文打包规则

由 `packages/host-runtime/src/thread-handoff.ts` 纯规则构建，不调用 LLM 总结，总大小硬上限为 `16,000` UTF-8 字节（`<handoff_context>...</handoff_context>`）：

1. **交接头与最新 Plan**：包含防注入说明（声明内容为历史记录而非新指令）、来源 `thread://`、来源与目标 Harness/Model、源 `cwd`、轮次边界、以及现有 CLI 原文回查命令：
   `"$CODEXHOST_CLI_PATH" thread read <sourceThreadId> --view messages --from <n> --to <m> --format text`
   若源会话存在 Plan，紧随其后附上（上限 2 KB）。
2. **初始需求锚点（Turn 1）**：仅保留第 1 轮用户输入，超长时按 UTF-8 字符边界截前段（`cutStartUtf8`）。
3. **尾部倒序完整轮次**：从交接边界 `K` 往前倒序装填，至少保底包含第 `K` 轮。单条消息上限 5 KB，采用非对称截断——用户输入留开头，助手回复留结尾以保留结论；最近 1–2 轮附简短 `[edited <path>]` 与 `[command: ... (ok|failed|cancelled)]` 摘要以补齐 `thread read --view messages` 不含工具记录的空白。交接点之前如有失败、中断、仍在运行或状态不明的轮次，摘要会在保留的对应编号旁标注状态。仅在所有轮次都已完成时汇总为全部完成。
4. **中间省略轮次目录**：当存在被省略的中间轮次时，在剩余预算内附每轮 1 行索引（最多 25 行、上限 2 KB，取用户首句前 50 字符），超出上限仅标明省略区间供新 Agent 通过 CLI 按需分页读取。

## 双通道注入与边界

由 `packages/host-runtime/src/thread-handoff-executor.ts` 统一执行四向交接（`Codex ↔ 外部 Harness`、`外部 A ↔ 外部 B`、`Codex → Codex`），以任意已结束终态（`completed`、`failed`、`interrupted`，排除 `inProgress`）的 Turn 作为有效交接边界，且仅当 `livePlan.turnId` 落在边界内才附带实时 Plan：

- **重绑群座位时的目标上下文**：`executeThreadHandoff` 在读取源 Thread 后、构建交接包前，通过 `resolveHandoffTargetContext` 遍历源 Thread 命中的全部本地群成员座位并逐个解析有效工作目录；显式 `expectedGroupMember` 指定房间/座位时校验该座位仍指向源 Thread，未指定时匹配所有包含该本地活动成员的房间。席位目录比较按解析符号链接后的实际路径进行；可解析且含 `..` 路径段的目录复用预检的物理路径创建目标并复核重绑，防止适配器先折叠 `..` 后进入另一个目录，比较键的 Windows 小写形式不用于创建目标。普通目录别名和不可解析路径仍保留原始写法，非群交接不受此规则影响；预检时匹配的席位目录一致时解析结果用于目标创建与标题，交接包的历史目录仍使用源 `sourceCwd`；预检发现目录不一致时抛出冲突错误，不创建目标线程。自动匹配跳过带 `hostId` 的远端席位，显式指定这类席位会被拒绝；远端席位 reset 仍保留其远端工作区。群席位同步路径以严格模式读取群房间列表与锁内房间记录：房间文件损坏或不可读时在创建目标前抛错，与确认没有匹配席位的源上下文回退区分开；非同步交接与普通 `listGroupRooms` 调用保持原有容错行为。目标创建后的严格列表读取失败返回不带房间或席位标识的批次错误，保留目标且不写入席位。锁内校验或交接准备（如读取待投递消息）失败的席位按实际房间计入 `groupRebindFailures` 并标注未更新任何群席位，不写入其他席位。确实没有匹配群或席位时沿用源 Thread 上下文。
- **目标为官方 Codex**：通过官方 `thread/start` 创建新会话（如指定思考档位则写入 `config.model_reasoning_effort`；若源 Thread 绑定了自定义 Role，则同步传入 `developerInstructions` 并保存 `officialRoleSnapshot`），再调用原生 `thread/inject_items` 写入 `<handoff_context>`；注入失败时回滚清理新建 Thread、角色快照与交接记录。
- **目标为外部 Harness**：创建新外部 Thread（继承源 Thread 的 `roleSnapshot`；优先采用目标群明确提供的 `projectlessWorkspace`；目标未提供时，若目标工作目录与源 Thread 解析为同一实际目录则保留源元数据，否则清除源元数据），将角色启动指令（如有）与 `<handoff_context>` 写入 `pendingInjectedText`，首轮发送时由 `withInjectedText`（1:1 会话）或 `withRoleOnlyInjectedText`（群聊唤醒，仅校验放行未释放的角色指令与持久化匹配的 `<handoff_context>`，继续严格隔离后续 1:1 私有 `thread/inject_items`）自动置前、回放时由 `withoutInjectedText` 按 SHA-256 剥离前缀以保持气泡干净。对于延迟生成 `nativeRef` 的外部 Harness（如 Claude Code、Antigravity、Pi），带有待注入上下文的 `creating` 记录会立即进入 `thread/list` 并在重启后保留，冷态打开或首轮发送时懒创建底层会话、注入上下文并绑定 `nativeRef`。已注册的原生 Harness 斜杠命令在 `#beginExternalInputTurn` 中走 `#beginExternalCommand` 而不经过普通 Turn 注入路径，因此自然延后至下一条普通用户消息再注入，而 `/tmp ...` 等普通路径文本则正常注入上下文。

## Web 与 Desktop 入口

Web 的 Harness 选择器与消息尾操作栏接受任意已结束终态的 `turn/end`（`completed`、`unknown`、`max-tokens`、`aborted`、`interrupted`、`error`）作为交接点，仍阻止尚未结束的 `inProgress` 轮次。宿主在 Turn 映射中保存外部 Harness 实时报告的成功或取消结果，执行失败仍由 `failedTurns` 记录。如果轮次先成功、原生身份稍后才确定，宿主在匹配到该轮次时保存成功结果。只有原生历史结果为 `unknown` 时，回放才使用映射中的结果。仅有历史时间戳的轮次仍显示「已结束」。如果最近一轮仍在运行，选择器回溯到前一个已结束的轮次。

- **Web 网关与前端**（`packages/web-server/src/ch-thread-handoff.ts`、`apps/web-ui`）：
  - `session/handoff` 解析消息边界 `atSeq`（缺省时取最新已结束轮次）并透传 `rebindGroupMembers`、`rebindWatches` 与可选 `expectedGroupMember`，对省略 `rebindWatches` 且非角色交接的请求自动协商 `watchRebindV1` 后调用 `codexhost/thread/handoff`，完成后通过 `refreshAfterCurrent()` 等待并避开交接前在途的旧目录刷新，主动发布新会话及其继承父边投影。若源会话为群成员（或群列表状态尚未确认），交接弹窗默认展示「同步切换群成员会话」开关，本地群聊页成员操作菜单亦提供「交接至其他 Agent」直接入口；席位重绑成功后无需移出重加即可继续在群聊中正常对话，若目标会话已创建但席位重绑部分或全部失败，前端保留目标会话并提示用户打开新会话或进入单独重试重绑恢复流程。
  - 侧栏活跃本地会话右键菜单（排除空白草稿、已归档会话、原生只读 subagent 与远端会话）在 `fork` 后提供「上下文交接…」（`codexhost.handoff-session`），可通过全局浮层直接打开交接弹窗（默认预选源会话当前 Harness）而无需先点开长会话。
  - 已绑定本地会话的 Composer Harness 选择器（`HarnessSelect`）列出可接手的 Harness，打开弹窗后自动预选其默认模型。消息尾操作栏也可从任意已结束轮次交接（包括中断、失败或限流且无完整正文收尾的轮次，最新已结束轮次常显操作栏；分叉仍仅对可分叉终态开放）。交接确认后，Web 在原标签页位置接续，按时间显示交接前的消息、交接分割线和接手后的消息。交接前后的两个 Thread 仍保持为独立会话：会话侧栏分别独立展示源 Thread 与目标 Thread，点击或页面恢复各自打开对应会话本身。多次交接沿各段的交接点向前分页。输入框和交互直接使用当前 Harness 的原生 Thread。分割线提供交接上下文预览和源 Thread 的入口。交接弹窗在存在已配置 Role 时顶部显示「Agent / 角色」分段切换：角色页列出 Role 头像、名称与 Harness，Harness 未安装、已停用或探测失败的 Role 置灰并提示原因；选中后仅提交 `targetRoleSlug` 与其 Harness，模型与思考档位由 Host 按 Role 补齐，不迁移活跃 watch，若源会话属于群聊则提示席位保留在当前会话。
- **Codex Desktop 扩展**（`packages/renderer-extension/src/renderer-agent-picker.ts`、`renderer-handoff-control.ts`、`renderer-handoff-view.ts`）：
  - 与 Web 端保持一致：已绑定会话的 Composer Agent 选择器不再锁死，展开后顶部显示当前 Agent（`✓`），下方列出可交接目标（含折叠的「更多 Agent」与未安装引导），点击目标后按当前 Host 路由（`clientForHost`）打开目标选择弹窗并自动预选该 Harness（模型选项保留 `harnessModelRefKey`），确认前探测当前 Host 的 `watchRebindV1`（支持时自动附带 `rebindWatches: true`，旧 Host 安全降级），确认后通过 `openRendererThread` 切入新会话。
  - 打开带 `handoff` 元数据的会话时，在首轮消息前（空会话回退至 Composer 上方）渲染居中可折叠的交接分割条，支持跳回源会话与只读预览，切换会话或卸载时完整清理。
