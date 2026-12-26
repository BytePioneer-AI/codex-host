# 外部 Thread 的侧边聊天

Desktop 打开侧边聊天时，先用 `thread/fork` 从主对话 Fork 出子 Thread，再用 `thread/inject_items` 写入一条边界消息：边界之前是继承的主对话历史，只作参考；之后的消息才是有效的用户指令。Desktop 26.1111 起，来源 Thread 为分页历史且账号开启持久侧边聊天时，`thread/fork` 带 `attachToSource`，侧边聊天挂在来源下长期保存；否则带 `ephemeral`，是临时侧边聊天。官方 Codex Thread 由官方 app-server 处理，外部 Thread 由 Host 实现同一协议（`packages/host-runtime/src/external-thread-side-chat.ts`、`external-thread-fork.ts`）。

## 协议

| 请求 | Host 行为 |
| --- | --- |
| `thread/fork` + `attachToSource` | 按原有方式 Fork 来源的 Native Session，并记录 `attachedToThreadId` 和继承的 Turn 数。与官方一致：来源须为分页历史，不能与 `ephemeral` 同时使用。来源本身是临时 Thread 时同样拒绝。与官方一致，挂靠 Fork 不发 `thread/started`，否则 Desktop 会把侧边聊天当普通对话列在侧边栏。 |
| `thread/inject_items` | 只接受纯文本的 user message，文本暂存在 Thread 记录中，由下一个 Turn 带入，最多暂存 64 条，超过时报错并保留原有暂存。其他条目返回 `-32602`，Subagent Thread 返回 `-32076`。独立 Host 客户端通道同样放行并按原生/外部归属校验与路由。 |
| `thread/start` + `attachedToThreadId` | 创建挂靠在可见主会话下的外部持久侧边聊天（须 `historyMode: "paginated"`、`ephemeral: false`，并在分配任何无项目工作区目录前拒绝与 `projectlessWorkspace` 的冲突组合）。 |
| `thread/list` | 带 `attachedToThreadId` 时只返回挂在该 Thread 下的侧边聊天。其他列表不含挂靠的侧边聊天，带 `includeAttachedThreads` 的搜索除外。`attachedToThreadId` 不能与 `parentThreadId`、`ancestorThreadId` 同时使用。 |
| `codexhost/thread/catalog/read` | Web 目录与 Desktop 侧边栏一样，不列出临时侧边聊天（`ephemeral: true`），归档 ID 列表也不包含这些 Thread。Native Session 可用时，仍可通过 `thread/read` 按 ID 直接读取。 |
| `thread/read`、`thread/turns/list`、`thread/items/list` | 侧边聊天带 `attachedToThreadId`，只列出自己的 Turn，预览也取自己的第一条用户消息；继承的 Turn 留在 Native Session 中作为上下文。 |
| `thread/rollback` | 侧边聊天只能回退自己的 Turn，会越过继承历史时返回 `-32602`。 |
| `thread/delete` | 与官方一致，来源还有侧边聊天时拒绝删除，Desktop 会先删除侧边聊天。未完成的 Fork 不在列表中，不阻止删除。 |

## 上下文交付

- 外部 Harness 没有写入会话历史的接口。暂存文本放在下一个 Turn 原生输入的开头，与用户消息之间空一行；Harness 接受该 Turn 后才释放，开始失败时保留到下次。释放前核对这些文本仍在暂存开头，否则保留暂存。Harness 命令不是模型 Turn，不带暂存文本。
- Turn 带附件上下文（`# Files mentioned by the user:` 开头）时，附件上下文仍位于输入最前（Harness 只从位于开头的附件上下文读取图片），暂存文本放在其 `## My request:` 标题之后、用户消息之前；回放去掉暂存文本时附件上下文保留。
- 除侧边聊天边界外，Desktop 发送消息前的应用上下文、被动上下文和语音上下文也走 `thread/inject_items`，普通外部 Thread 同样按上述方式交付。
- 暂存写在 Thread 记录中，Host 重启后仍会交付。例外：创建时没有原生 ID 的 Harness，侧边聊天在第一条消息前和新建的对话一样只是未完成的记录，Host 重启时连同暂存一起清理。
- Desktop 只显示用户自己的消息。记录保存已交付前缀的长度和 SHA-256，回放历史时去掉该前缀；对不上时按原文显示。

## 来源运行中

Desktop 打开侧边聊天时不指定边界 Turn：持久侧边聊天带 `attachToSource`，临时侧边聊天带 `ephemeral`。与官方一致，侧边聊天只带已完成的历史，运行中的 Turn 不在其中。

- 来源已有完成的 Turn 时，从最后一个完成的 Turn Fork。
- 来源还没有完成任何 Turn 时，用来源 Harness 新开 Native Session，沿用来源当前的 Model、Thinking 和权限模式，不继承历史。

## 边界

- Desktop 扩展打开已保存的侧边聊天时，读取 `attachedToThreadId` 并导航到来源的 `#sidechat=<id>` 标签页；普通委派 Thread 和没有挂靠关系的 Fork 仍打开自己的页面。
- 持久侧边聊天发起委派后，Desktop 的树订阅快照将委派子 Thread 的显示父节点投影到已确认的可见来源，避免扩展为隐藏侧聊生成重复的虚拟根节点。投影只改变显示关系，存储中的挂靠关系和真实委派父节点、按需读取的树保持不变，子 Thread 沿用自己的 ID 和原生未读状态。
- 投影不为无法确认的来源、循环挂靠或超过 16 层的挂靠链生成父子边，也不生成重映射后成环的父子边。普通委派链不受此挂靠深度限制。
- 官方 Codex 来源以匹配的线程读取或已观察到的官方事件为准。Desktop 订阅期间，暂时失败的官方读取会在退避到期后重试，明确返回未找到的读取在当前运行时世代内结束。

- 其他 Fork 行为不变：边界 Turn 没有 Native Checkpoint 时返回 `-32080`。最后一个完成的 Turn 没有 Native Checkpoint 时，侧边聊天同样返回 `-32080`。
- 新增的记录字段读取失败时按缺省处理，不隔离整个 Thread。旧版 Host 会保留这些字段，但会把侧边聊天显示在普通列表中。
- 独立 Web 与 CodexHost 桌面壳在本机 Host 上通过父会话作用域的 `codexhost/relatedThreads/*`（`kind: "sidechat"`）按需调用 `thread/list({ attachedToThreadId })` 并在右栏独立的「侧边聊天」标签页（`codexhost-side-chat`）查看与交互持久侧边聊天（仅展示侧聊自身 Turns，不进入 `ChSessions.rows`、左侧栏或全局 `subagentCatalog`）；`ephemeral: true` 临时侧边聊天继续被排除。
- 独立 Web 与桌面壳可在本机右栏侧边聊天列表的「…」中单独删除一条持久侧聊。确认后，`codexhost/relatedThreads/sideChat/delete` 重新核对来源、直接挂靠关系及运行状态，运行中或状态未知时拒绝。只删除目标，不连带删除来源和其他侧聊。外部侧聊通过 `codexhost/thread/sideChat/delete` 交由所属 Host 核对直接挂靠关系和归档状态。首次发送前尚无原生 ID 的持久侧聊也可删除。删除与上下文注入按同一 Thread 排队，释放会话前再次检查活动状态、原生后台任务和待发队列（包括已暂停的队列）。旧 Host 不支持时拒绝删除。外部 Harness 保留原生历史，官方 Codex 仍由原生服务执行 `thread/delete`。
- 独立 Web 创建侧边聊天时优先走同引擎 `thread/fork`（`attachToSource: true, excludeTurns: true`）；若同引擎外部会话不支持 Fork、主会话有活动操作导致 Fork 返回 `-32072`（`sessionBusy`，例如原生 Fork 期间来源历史仍在写入）或跨引擎（仅限非 Codex 主会话或从主会话切往外部 Harness）则降级为 `thread/start({ attachedToThreadId, historyMode: "paginated" })` 并通过 `thread/inject_items` 注入主会话最近已完成的回合摘要（`<side_chat_context>` 附带 `Main thread: thread://<id>`，最多 10 个已完成轮次、单角色 2,400 字符、总预算 16,000 字符；助手回复优先取 `final` / `final_answer` 并保留尾部，存在被省略的更早已完成轮次、未读取的更早分页或进行中轮次时仅写状态说明（无文本摘录时同样保留该说明），不注入进行中正文）。若 `thread/inject_items` 失败则如实降级为 `contextMode: "empty"`；若 `thread/fork` 后置模型设置失败则清理新分叉而不误建第二条会话。支持发送文本、引用片段与图片、中断当前回合及在面板内直接响应审批、方案确认与提问交互。每条已完成的助手回复在复制按钮旁提供「带回主会话」，将该回复作为独立引用胶囊附加在主会话输入框上方并附带侧聊标题与会话 ID（`from` / `sourceId`，不混入可编辑草稿正文、保留已有草稿与附件，点击胶囊可查看全文并补充说明或移除，不自动发送、不关闭侧聊、不改变主会话运行态）。选中已完成助手回复中的文字时，浮条支持直接添加引用或附带可选备注（`annotation`，上限 4,000 字符）附加到当前侧边聊天输入框；点击引用胶囊可查看全文、编辑备注或移除，发送时随引用块拼入 `Comment: ...`（归档或不可用侧聊与子代理只读视图不提供该操作）。主会话选中已完成助手回复文字时，浮条提供「在侧聊提问」（仅本机非草稿主会话），打开新建侧边聊天并将选中片段以 `source: 主会话` 附加到输入框（仅在真正发送首条消息时才创建侧聊）。图片通过粘贴、拖拽或选择文件添加（PNG、JPEG、WebP、GIF），随 `codexhost/relatedThreads/sideChat/send` 的 `images` 以 base64 提交，由 Web 服务端经与主对话相同的图片校验与存储（`WebImages.prepare`，格式、单张与合计大小、数量上限一致）落到 Turn 文本的附件引用；校验失败返回 `session/attachment-invalid` 并带 `details.reason`，草稿保留在输入框。
