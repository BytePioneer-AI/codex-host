# Web 会话树

Web 侧栏把本机 Host 与已连接 Peer 各自的 Thread 显示成可以展开、收起的树。树关系只来自委派，只决定 Thread 在侧栏中的位置，不改变 Thread 的 Harness 归属、执行、路由、输入能力、标题或委派状态。Codex Desktop 的侧栏、置顶和归档不受影响。

## 显示父 Thread

每个 Thread 至多有一个显示父 Thread，即委派它的父 Thread，包括升级前已有的委派；没有委派父 Thread、已被置顶或已移入自定义分区时，在对应列表或分区的顶层显示。自定义分区只改变侧栏位置，不改变底层委派关系。

外部客户端发起的委派以 `client:<name>` 作为父标识，不是 Thread，因此不产生显示父 Thread。Harness 原生 Subagent 使用自己的父子关联，不进入侧栏。

## Host 接口

- `codexhost/thread/tree/read`：返回 `{ parents }`，键为子 Thread ID，值为显示父 Thread ID，只包含有委派父 Thread 且未置顶的 Thread。置顶的 Thread 不在 `parents` 中，因此是顶层，它的后代跟随它。
- 委派关系建立后，或置顶集合变化后（Web 的 `pins/set`、Desktop 的分区移动、进程外置顶同步），Host 发出 `codexhost/thread/tree/changed`，Web 据此刷新列表。

委派关系由 Mapping Store 的委派记录保存，`codexhost thread list --parent` 的结果与之一致。旧版本保存的手动放置文件 `thread-tree-placements.json` 不再读取，也不会被删除。

### Desktop 只读订阅

`codexhost/thread/tree/watch {}` 返回 `{subscriptionId, snapshot}`；后续 `codexhost/thread/tree/snapshot` 通知使用相同结构。快照包含 `revision`、同 `tree/read` 语义的 `parents`、关系端点的 `nodes`（Harness、已知标题、实时状态及归档标记）和 `truncated`。每次推送替换整份快照；Host 合并短时间内的变化，最多返回 5000 个节点且不会留下悬空关系。`codexhost/thread/tree/unwatch {subscriptionId}` 或连接断开释放订阅。Web 的读取和变化通知保持不变。

前端 Host 的订阅共享一条到执行所有者的订阅。所有者快照通知不会穿透到 Desktop，前端 Host 用自己的订阅标识和版本号推送。无法联系所有者或对方不支持订阅时，归该所有者的 Thread 状态为 `unknown`。官方 Codex Thread 初次进入树时可以用有界的只读 `thread/read` 初始化，不会 resume；未加载、错误或不能确认执行所有者时为 `unknown`。后续 Turn 和待处理交互覆盖该初始状态。

## Web Server

- 每次刷新列表都读取完整的 `parents`。本机 CH 会话与支持 `codexhost/thread/catalog/read` 的远端 Peer 会话摘要均投影 `threadTreeParent`（同节点显示父会话 ID 或 `null`）；草稿、跨 Host 关系、旧版 Peer（仅回退 `thread/list`）与 Codex Desktop 远程会话不投影树关系。
- 已加载行的祖先不在当前页时，Web Server（本机及远端 Peer 侧）按 ID 单独读取同节点祖先并一起返回，最多向上 64 层。遇到环或无法确认的祖先时停止，子 Thread 显示在顶层。远端 Peer 的 `tree/read` 瞬时失败时，在同一连接 epoch 下保留最近已确认的祖先并按退避重试；回退旧版 `thread/list` 时显式清除旧树投影并保持平铺。
- Web 侧栏归档父 Thread 时，询问是否一并归档该父 Thread 下已加载且未归档的全部委派与本机 Codex Fork 后代（含已折叠或移入自定义分区的后代，仍排除已置顶隔离的子树、远程会话及原生 Subagent）。确认框固定并列出本次候选，之后新增的 Thread 不会加入。
- Web 逐个调用原有归档路径。先等待父 Thread 写入确认，然后归档选定的后代。子 Thread 失败会显示数量并保留父 Thread 的撤销操作。撤销只恢复本次直接归档的父 Thread。
- 兼容调用可继续使用未指定 `scope` 的归档与恢复 RPC，沿用基于完整委派树的级联。该路径在父 Thread 写入失败时停止，子 Thread 失败时返回 `session/archive-partial` 与 `details.failedSessionIds`。
- 恢复时，已知归档的后代直接恢复；未出现在 Web 已加载归档集合中的后代，先通过包含归档的 Host 目录确认状态，并跟随 `officialCursor.archived` 直到归档分支结束。整个级联共用一次确认，不读取官方活动分支；确认未归档的后代才会跳过。确认读取失败或游标重复时，相应后代按恢复失败报告，不把未知状态当作已恢复。
- 原生 Codex 的归档重试仅在所有者已确认、官方明确返回该 Thread 的 `no rollout found`（`-32600`）时，调用 Host 的有界归档确认接口。确认成功才修复 Web 归档投影，不重试写操作；无法确认时保留原始错误。取消归档、外部 Harness 与其他错误不走该补偿。
- 每次归档／恢复操作在异步工作前登记身份；同一 Thread 的后续操作、归档／恢复通知及连接失效会使旧操作失效。补偿在最后一次等待后同步检查身份并更新投影，过期确认不写入正在刷新列表的归档变更集合。该保护不提供跨 Desktop 与 Web 的原子归档事务。

## Web 侧栏

- 整棵树显示在顶层 Thread 所在的工作区分组或最近分组中。子 Thread 属于另一个工作区时，那个工作区也在该子 Thread 的位置显示这棵树（从顶层 Thread 开始），不会因为只含其他工作区发起的子 Thread 而显示为空。同一棵树在一个分组中只出现一次；定位当前会话或搜索结果时，仍以顶层 Thread 自己的工作区为准。移入自定义分区的树只在该分区显示，不在原工作区或其他工作区重复显示。启用侧栏主机或工作区筛选时，沿树根归属判断可见性，保留顶层匹配筛选条件（含远端 Peer）的后代子会话。
- 显示父 Thread 不可见时，子 Thread 显示在顶层。不可见包括：已归档且当前视图不显示归档、尚未加载、属于其他 Host、关系成环。
- 顶层 Thread 沿用侧栏的排序方式：按更新时间排序时取整棵子树中最近的更新时间；手动排序只作用于顶层。子 Thread 固定按自身更新时间倒序排列，不能拖动排序，但仍可以拖入聊天区域作为会话引用。
- 某个父 Thread 的子会话分页成功读到末页后，当前浏览器按显示树中已加载的递归后代显示收起小结。「显示更多」仍可显示已加载但暂时收起的子行。后续实时更新带来的后代会计入小结。目录头页成功刷新、查询的归档范围切换或 Host 连接代际变化后，重新按服务端摘要提示尚未加载的数量，子会话也可以重新分页。
- 有子 Thread 的行点图标（或在该父 Thread 已选中时再次点击该行）展开、收起，悬停图标时显示箭头；已选中的父 Thread 通过点击整行收起时，同时将该子树内后代 Thread 的未读完成提醒标为已读。收起样式默认为“详细”（摘要行），显示子 Thread 数量，以及等待处理、运行中、未读的数量；也可选择“简洁”（图标外圈），不增加行高。外圈只显示后代中优先级最高的状态：待批准 > 运行中 > 未读 > 无活动，无活动用淡虚线表示；14px Harness 图标对应 22px 外圈。图标的悬停提示和读屏名称仍包含完整汇总。展开后摘要与外圈隐藏，各子 Thread 显示各自的状态。有后代运行中或等待处理的顶层 Thread 不会被“显示更多”截断。
- “会话树的展示方式”在“视图选项”中作为独立菜单分组，提供“详细 / 简洁”两项并在当前项右侧显示勾选；点击保存成功后关闭菜单，失败保留原设置并在菜单内提示。在“设置 → 通用”显示区域中使用带说明的设置行和“详细 / 简洁”分段控件。两处修改均应用于当前浏览器的全部侧栏会话树。`ui-workspace` 浏览器偏好统一注册，保存于 `codexhost.web.preferences.v1:ui-workspace` 的 `user.threadTreeCollapseStyle`（`summary` / `ring`，默认 `summary`），与会话标签偏好共用一份 schema/defaults，不写入 Host。
- 未显式保存样式时，用户亲手展开父 Thread 后，在刚操作的那处父行正下方显示一条临时选择条，并滚入侧栏可见区，不抢占键盘焦点；选择条提供“详细 / 简洁”左右并排对比，电脑和手机均使用同一组四种子会话状态示例，同时只显示一条。点击选项立即保存并永久隐藏引导；“稍后”不保存，下次手动展开仍可提示。保存失败保留选择条并提示错误。深链接自动展开、刷新恢复不触发。是否已选择由偏好字段是否存在判断，不单独记录首次使用标记。
- 自定义分组内的本地项目可用鼠标在同层拖拽排序。CodexHost 在本地保存分组内顺序，刷新和重启后继续应用。新移入分组的项目优先显示。官方 Codex Desktop 的项目顺序由其自身管理。
- 展开状态按 Thread ID 保存在当前浏览器的工作区视图设置中，默认收起。打开某个 Thread 时只展开它的祖先 Thread，不会自动展开它所属的工作区文件夹。每级缩进 24px，最多 3 级，更深的层级使用相同缩进。展开的子树左侧有圆滑转向右下斜线的肘形引导线（约 10×8px、1px 线宽），末端离子图标左缘 6px；竖线位于父图标中心右侧 1px，从父图标下缘留白后开始（根层 12px，其余层 10px），最后一个兄弟的竖线止于肘形，不穿过摘要文字。
- 任何 Thread 都可以置顶，置顶后整棵子树一起显示在置顶区。置顶的子 Thread 立即成为顶层，不再计入原父 Thread 的子 Thread 数量、汇总状态、排序时间和归档级联；取消置顶后回到委派父 Thread 下。在 Desktop 中置顶的子 Thread 在 Web 中同样显示在置顶区。
- 同一远端 Peer 内的委派会话按同节点建树，跨 Host 关系保持顶层平铺；Codex Desktop 远程会话及不支持目录接口的旧版 Peer 会话保持平铺显示。
- 搜索结果保持平铺，有显示父 Thread 的结果同时显示父 Thread 标题。

## 已知边界

- 本机读取 Web 所连接 Host 的 Mapping Store，已连接 Peer 各自读取其自身 Host 的 Mapping Store。Remote Control 主 Host 与附加客户端共用同一份存储；SSH 独立共享 owner 使用自己的数据目录，其中的委派关系不会被汇总，相应子 Thread 显示在顶层。
- 收起时的汇总状态只基于已加载的行。
- 在 Desktop 中归档不会级联；被归档父 Thread 下未归档的子 Thread 在 Web 中显示在顶层。
