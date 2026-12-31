# 外部 Thread 跟进消息队列

Desktop 在 Turn 运行中提交的跟进消息，经官方 app-server 的 `thread/queue/*` 协议排队。Desktop 26.1027 起该队列由主进程管理，对所有非 ephemeral Thread 启用，Renderer 无法再把外部 Thread 切回本地队列。外部 Thread 的队列因此由 Host 原生实现（`packages/host-runtime/src/external-thread-queue.ts`），请求不转发官方 app-server。

## 协议

| 方法 | Host 行为 |
| --- | --- |
| `thread/queue/add` | 追加 `{ id, input, clientUserMessageId }`；`input` 必须含文本 |
| `thread/queue/list` | 按顺序分页返回；`cursor` 为不透明偏移 |
| `thread/queue/update` | 替换指定提交的 `input` |
| `thread/queue/delete` | 返回 `{ deleted }`；已接受引导的延迟删除按消息 ID 确认 |
| `thread/queue/reorder` | 列出的 ID 按给定顺序移到前面，其余保持原顺序 |
| `thread/queue/start` | 取出指定提交（缺省为首项）开始新 Turn，返回 `{ turn }`；Thread 忙时返回 `-32072` |

每次变更都发出 `thread/queue/changed { threadId }` 和 Client Channel 失效通知。Desktop 收到通知后重新 list；Web 从 Client Channel 绝对快照投影 `inbox`。两者共享稳定提交 ID 和同一个 Host 队列。原生返回值为文本补齐 `text_elements`，并保留已有注解及其他输入对象；提交者的 Host 上下文只用于执行，不出现在原生队列返回值中。

Web 在输入框上方直接列出待发消息。拖动行首的队列图标即可调序；键盘可聚焦该图标，按空格拾起、用方向键移动，再按空格放下，Esc 取消。行末保留编辑、删除和发送按钮。调序只改变后续发送顺序，不会引导当前 Turn，也不会恢复已暂停的队列。仍有消息等待 Host 确认时不提供调序。

## 执行语义

- Turn 正常完成（`completed`）后，Host 自动开始队首提交，对应官方服务端队列的自动推进。若入队请求晚于完成事件到达，Host 在回复入队后补查：仅当前进程已投影的最近一次 Turn 正常完成、Thread 空闲且没有待处理命令时推进；恢复出的历史不作为自动执行依据。
- 远程 Web 可在 `thread/queue/add` 携带 `codexhostQueueStartIfEmpty: true`。所属 Host 仅在入队前空闲且队列为空、认领时新条目仍是首项的情况下自动启动。入队回执确认消息进入队列。
- 手动和自动启动共用 Host 的条目认领。等待 Harness 接纳期间，条目仍可查看，删除和编辑会返回 `-32072`。接纳后由 Host 移除条目，启动失败时保留原条目和顺序。
- Turn 被中断或失败时不自动推进；Desktop 显示“队列已暂停”，用户点击“继续”时发送 `thread/queue/start`。
- 运行中点击“引导”时，Desktop 先提交引导，再删除接受的队列消息；Host 按 `clientUserMessageId` 和规范化文本预留该条目，失败恢复原位置，成功则为稍后的 `thread/queue/delete` 保留删除回执（Host 内合计最多 128 条）。即使替换 Turn 在 Desktop 删除前快速完成，自动推进也不会重复执行这条输入。重复身份或输入变化在停止／发送前拒绝，不按文本单独删除其他消息。
- 原生引导调用抛错时，输入可能已产生副作用；恢复的条目保持可见，但不再由 Host 自动推进，即使编辑、重排或之后另一个 Turn 正常完成也不解除该限制。队首为此类条目时不自动跳过它执行后项。用户检查影响后可明确选择手动发送或删除；普通拒绝仍保留原有恢复语义。该内部限制不增加官方队列响应字段。
- 主进程 Manager 的新轮展示、请求标记和暂停结算见[外部 Thread 的「调整方向」](external-thread-steering.md#主进程-manager-的原生-rpc-路径)。存在其他中断暂停消息时，提交前要求先处理，不能用 resume-all 顺带恢复它。
- 已排队的消息自动推进、手动启动或空闲时立即发送时，Host 在执行前先把该消息的禁止自动启动标记写入当前 Thread 的持久队列。写入失败则不执行。进程在接收确认或队列清理写回前退出时，该消息仍可查看，需人工确认是否已经执行。明确拒绝后保留原有重试规则。
- 开始失败时，提交保留在原位置；引导预留失败时恢复原位置并再次发出 `thread/queue/changed`。失败、中断及结果未知时暂停队列，不自动重发。原生引导交付结果未知的条目还按稳定 ID 禁止自动启动；恢复队列、编辑、重排或明确发送另一条消息都不解除此限制。该条目仍可查看、删除或由用户明确选择发送；Harness 明确拒绝、保证未接纳的输入不受此限制。
- 队列不为空（包括已暂停）时，委派的普通 `thread send` 返回 `THREAD_BUSY`，把下一轮留给队列；因此 watch 通知和[信箱](thread-watch.md#信箱thread-send---mailbox)都等队列清空后才送达，不会越过已暂停的队列唤醒 Thread。显式 `--steer true` 和 `--interrupt` 不受此限，可以先于队列开始。原生 Codex Thread 的队列由 Desktop 主进程管理，Host 看不到，不适用此规则。
- Desktop 只为自己 `turn/start` 的输入做本地乐观展示。由队列开始的 Turn 由 Host 投影带 `clientId` 的 userMessage，否则该轮用户消息不显示。

## 边界

- 主 Host 配置文件持久化时，Web 的 `turn/start { delivery: "queue" }` 与 Desktop 的 `thread/queue/add` 写入同一队列。普通重启暂停恢复的队列。允许自动继续的更新重启仍须检查每项的自动启动限制。未配置持久化的队列只保留在进程内。
- Desktop 引导已排队的消息或 Web 在运行中点击“继续队列”（`send-now`）时，Host 在交付前先将该条目以禁止自动启动的状态保存到所属 Thread 的队列文件。保存失败时不交付。若进程在确认写回前退出，恢复的消息保留原编号，需人工核对是否已送达。确认接受后移除，明确拒绝后恢复原状态。
- 普通外部 Thread 在故障后查询非空队列时会恢复 Harness Session，队列保持暂停，不自动重发。未加载 Session 且队列为空时，`thread/queue/list` 只确认归属并返回空队列。Desktop 按同一 Thread 的请求顺序处理。
- 持久侧边聊天的 `thread/queue/list` 和 `thread/queue/delete` 在确认归属且旧 Session 释放无阻塞后直接访问内存队列。即使故障后无法恢复 Harness Session，用户仍可查看队列、按 ID 移除未被认领的消息；旧 Session 释放失败时仍按生命周期规则拒绝，直至确认释放或重启。
- 输入必须含文本，与外部 `turn/start` 一致；附带的注解及其他输入对象保留在队列中。
- 删除普通外部 Thread 时同时清除其队列。持久侧边聊天只要还有待发消息就拒绝删除，已暂停的队列也须先由用户处理。
