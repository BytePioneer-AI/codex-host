# 跨 Harness 上下文交接（Cross-Harness Handoff）

跨 Harness 上下文交接允许用户从任意已有 Thread（官方 Codex 或外部 Harness）的已完成 Turn 出发，在相同工作目录（`cwd`）下派生一个目标 Harness 的独立新 Thread，并将按规则裁剪的上下文注入目标会话。每个 Thread 仍严格归属单一 Harness，源 Thread 保持只读不动。

## 契约与持久化

- **共享契约**（`packages/shared-contracts/src/thread-handoff.ts`）：
  - Host RPC：`codexhost/thread/handoff`（`THREAD_HANDOFF_METHOD`），参数为 `sourceThreadId`、可选 `lastTurnId`、`targetHarnessId`、可选 `targetModel`（原始模型 ID 或 `harnessModelRefKey`）、可选 `targetThinkingOptionId`、可选 `targetRoleSlug`、可选 `rebindGroupMembers`（默认 `true`）与可选 `expectedGroupMember`（`{ roomId, memberId }`，用于群内发起交接时前置校验目标座位尚未切换至其他 Thread）。
  - 返回 `{ threadId, handoff, reboundGroups?, groupRebindFailures? }`，其中 `handoff`（`ThreadHandoffMetadata`）记录来源与目标 Harness/Model、总轮数、交接点轮次号、携带轮次列表、省略轮次数、`<handoff_context>` 预览文本与创建时间；当源 Thread 属于群聊的非移出成员且未关闭 `rebindGroupMembers` 时，Host 先在构建交接包前拒绝仍有进行中 Turn 或座位已变更的请求，创建目标 Thread 后再自动将对应群成员座位重绑至目标 Thread（保留身份、角色、`showInSidebar` 与未读游标，迁移旧 Thread 上待处理唤醒至目标 Thread，并在 `reboundGroups` / `groupRebindFailures` 中显式返回成功与失败房间）。为兼容 `v0.35.1` 等以 `.strict()` 解析 `{ threadId, handoff }` 的旧版客户端，当请求同时省略 `rebindGroupMembers` 与 `expectedGroupMember` 时，Host 仍默认执行群席位重绑并广播 `GROUPS_CHANGED_EVENT`，但响应仅返回 `{ threadId, handoff }`；新版 Web 前端始终显式传递 `rebindGroupMembers` 以获取完整重绑结果。
  - `codexhost/thread/inspect` 与 `ClientThreadSnapshot` 均携带可选 `handoff` 字段；Web 端投影键为 `codexhostHandoff`（`WEB_HANDOFF_PROJECTION`）。
  - **交接给角色**：传入 `targetRoleSlug` 时，Host 读取该 Role，目标 Thread 使用其 Harness、模型（`id~fast` / `id~ultrafast` 解析为 `serviceTier`）、思考档位、提示词与身份快照（名称、头像、强调色），替代源 Thread 的角色；显式传入的 `targetModel` / `targetThinkingOptionId` 仍优先。`targetHarnessId` 必须等于 Role 当前的 Harness，否则以 `-32602` 拒绝（Role 已改绑 Harness，需重新选择）；Role 不存在同样返回 `-32602`；Role 的 Harness 未安装或已停用时返回 `-32070`，均不创建目标 Thread。群聊席位保留各自的角色身份，因此角色交接不重绑群成员座位：显式 `rebindGroupMembers: true` 或携带 `expectedGroupMember` 时以 `-32602` 拒绝。
- **元数据持久化**（`packages/mapping-store/src/thread-handoffs.ts`）：
  - 以目标 `targetThreadId` 为键写入 `<store>/handoffs/handoffs.json`，官方 Codex 与外部 Harness 目标统一保存。
  - 删除目标 Thread 时自动清理对应交接记录；读取该元数据不唤醒冷态会话。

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

- **Web 网关与前端**（`packages/web-server/src/ch-thread-handoff.ts`、`apps/web-ui`）：
  - `session/handoff` 解析消息边界 `atSeq`（缺省时取最新已完成轮次）并透传 `rebindGroupMembers` 与可选 `expectedGroupMember`，调用 `codexhost/thread/handoff`，刷新会话后通过 `codexhostHandoff` 投影持续展示；若源会话为群成员（或群列表状态尚未确认），交接弹窗默认展示「同步切换群成员会话」开关，本地群聊页成员操作菜单亦提供「交接至其他 Agent」直接入口；席位重绑成功后无需移出重加即可继续在群聊中正常对话，若目标会话已创建但席位重绑部分或全部失败，前端保留目标会话并提示用户打开新会话或进入单独重试重绑恢复流程。
  - 已绑定本地会话的 Composer Harness 选择器（`HarnessSelect`）在当前 Harness 下方列出可交接的目标 Harness，点击后打开目标选择弹窗（`HandoffModal`）并自动预选该 Harness 与其默认模型；消息尾操作栏（`TurnTailNodeView`）保留任意历史轮次切点的「上下文交接」入口。交接弹窗在存在已配置 Role 时顶部显示「Agent / 角色」分段切换：角色页列出 Role 头像、名称与 Harness，Harness 未安装或已停用的 Role 置灰并提示原因；选中后仅提交 `targetRoleSlug` 与其 Harness，模型与思考档位由 Host 按 Role 补齐，若源会话属于群聊则提示席位保留在当前会话。新会话顶部在首轮已加载时渲染居中可折叠的 `HandoffDivider`（显示来源 → 目标图标与名称、轮次摘要、跳回源会话按钮及只读预览）。
- **Codex Desktop 扩展**（`packages/renderer-extension/src/renderer-agent-picker.ts`、`renderer-handoff-control.ts`、`renderer-handoff-view.ts`）：
  - 与 Web 端保持一致：已绑定会话的 Composer Agent 选择器不再锁死，展开后顶部显示当前 Agent（`✓`），下方列出可交接目标（含折叠的「更多 Agent」与未安装引导），点击目标后按当前 Host 路由（`clientForHost`）打开目标选择弹窗并自动预选该 Harness（模型选项保留 `harnessModelRefKey`），确认后通过 `openRendererThread` 切入新会话。
  - 打开带 `handoff` 元数据的会话时，在首轮消息前（空会话回退至 Composer 上方）渲染居中可折叠的交接分割条，支持跳回源会话与只读预览，切换会话或卸载时完整清理。
