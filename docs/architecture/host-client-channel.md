# CH 客户端通道 v1

## 所有权与入口

GUI、Web 和其他 App 的共享外部 Threads 由一个独立后台中的 `AppServerHost` 执行。Adapter、原生引用、Mapping Store 和 Thread/Turn 执行只属于该所有者；Desktop 的协议前端与 Web 网关不另开会话或第二份可写存储，也不保存共享 transcript。官方 Codex 路径仍使用原生协议与原生历史，不变成 Web 的外部 Harness。

向已卸载的外部 Thread 发送消息时，新建原生会话可以直接发送。恢复已有原生会话时，只有已保存 Turn 映射且 Adapter 支持独立读取，Host 才会在后台加载历史。其余会话会在启动新 Turn 前读取历史并建立映射，刚导入的会话也走这条路径。读取失败时，本次发送返回错误。

客户端通道也支持本机原生 Codex Thread。共享服务通过已有 `OfficialRuntimeClient` 连接与 Desktop 相同的 `OfficialRuntimeScope`，按 Mapping Store 归属区分 external 与 native，保留官方 Thread ID。`thread/list` 沿用原生／外部合并分页。Web 使用 `codexhost/thread/catalog/read { includeArchived?: boolean, officialCursor?: {live: string|null, archived?: string|null} }`：本地外部元数据完整读取，官方每个请求分支仅查询一页 `limit:20 / sortKey:recency_at / sortDirection:desc`，不经过混合分页聚合器。统一去重排序后返回 `{ threads, ownership, archivedThreadIds, officialCursor }`；续页 cursor 直接来自原生页，不从合并结果或置顶推算。请求不带 cursor 表示首批；分支值为 `null` 表示已结束，不再查询；仅显式续页才读取下一页。默认不查询官方归档；`includeArchived:true` 分别对 live／archived 读取独立一页。本地 Mapping Store 已知的归档 ID 可随元数据一起返回，官方归档 ID 仅描述已返回页，不表示全部成员。Web 并行读取原生 `pins/list` 及完整项目定义，置顶缺失摘要按 ID 有界补读，首批完成后才响应，不为置顶或项目枚举全局历史。Web `session/list` 返回绑定归档 scope 的 `nextCursor`，浏览器独立持有加载状态；续页合并去重，普通刷新只更新首批，局部遗漏不作删除或归档证据，也不触发逐行补读。直接链接可用 `session/list {sessionId}` 按 ID 查询。搜索仅查询已加载会话。原生不可用不影响外部目录，协议错误仍报错。官方 Codex 不经 Adapter，也不提供专用会话导入。Web 使用聚合响应中的归属，不再为整份目录分批查询所有权；委派树祖先补读、直链摘要读取、置顶、冷态重命名、归档与命令／Skill 读取同样走只读的 `codexhost/thread/ownership/list` 与 `thread/read`，不触发 `codexhost/thread/inspect` 或 `thread/resume`；已打开会话的 Diff 与 Tool Output 复用当前视图缓存。

本地 Web 打开达到 256 MiB 的原生分页会话时，在快照中设置 `nativeDeferImages`，旧页读取也启用 `deferImages`。为容纳首次索引重建，Host 对此类快照的轻量恢复请求预留 90 秒，仍受快照整体超时约束。Host 先用 `thread/turns/list` 的 `notLoaded` 视图取得轮次及游标，再按轮次用 `thread/items/list` 分页读取条目，保留原生图片引用。Web 仅按已展示且仍属于当前会话的引用调用 `thread/images/read`。语音时间线不支持图片延迟读取，因此在后台按每页 16 条补读，仅向 Web 传递语音投影需要的条目位置与文本。普通会话和远端会话维持原读取方式。

原生快照用 `thread/resume {threadId, excludeTurns: true}` 建立订阅，再调用官方 `thread/read`、`thread/turns/list` 和 `thread/queue/list`。历史与队列读取属于同一次在途操作；没有模型、权限或沙箱默认值覆盖。新 Thread 在首条用户消息前可以尚未生成历史；官方 `thread/turns/list` 对初始页明确返回这一状态时，客户端通道投影为空历史，不标记连接故障、不缓存为空，也不触发写操作。`thread/read` 明确报告 session metadata 所在 rollout 为空时，只重试该只读请求，依次等待 50、100、200、400ms；恢复前不发布失败快照，不把错误投影为空历史。持续失败仍返回原生错误，后台换代立即终止重试；发送等写请求不重试。其他历史错误及旧页游标错误保持原样。客户端通道保存 start／resume／fork 响应及 `thread/settings/updated` 确认的配置，快照直接携带 `configuration.effectiveModel`、`effectiveThinkingOptionId`、`effectivePermissionModeId`，Model Ref 与官方目录一致。客户端 inspect 仅在配置缺失时尝试恢复；恢复失败仍返回 `{owner: "codex", locked: false, history: …}`，不带配置字段，不阻止历史查看；已确认配置不随快照反复恢复；Desktop inspect 保持只读的 `{owner: "codex", locked: true}`，不恢复 Thread。游标在异步读取前捕获；读取中后台换代会拒绝快照，不能确认尚未包含的事件。后台退出清空原生订阅、配置与交互状态，并使已观察的会话失效。遇到官方 writer 冲突时退回只读历史，快照标记不可发送并跳过队列读取；再次发送保留官方错误并提示先在另一端关闭会话，不绕过锁或自动 Fork。

原生 `turn/start` 和 `thread/queue/start` 的回执可能早于 `turn/started`。在通知或活动历史确认该 Turn 前，只要仍有在线观察者，`idle` 快照就不会结束它。自动消费队列时可能没有启动回执，启动前读到的 `interrupted` 历史若缺少结束时间，也不能阻止后续启动通知登记父 Thread。明确的终态和 `turn/completed` 仍立即生效。

共享服务（`externalOnly`）上的原生 Codex 订阅跟随外部会话同一份 `idleRelease` 配置。空闲达到阈值后，Host 仅在没有活动 Turn、待处理交互、在途操作、暂停队列或 Web 关注时发送 `thread/unsubscribe`。最新 Turn 页发现的进行中 Turn 由官方 Runtime Owner 纳入运行态，原生审批按连接跟踪，包含仅由 Desktop 渲染的请求。达到阈值时原生队列用有界只读 RPC 确认，退订前再次判断是否满足条件。只读元数据与历史请求不刷新空闲计时。退订清理共享服务连接的订阅与配置缓存，下次发送或打开会话时重新 `thread/resume`。该连接上已加载的原生 Codex 会话通过 `codexhost/sessions/loaded/list`（`harnessId: "codex"`）呈现。仅表示内存卸载的 `thread/status/changed`（`notLoaded`）与 `thread/closed` 不触发 Web 拉取快照。Desktop 直连会话的订阅仍由 Desktop 自身管理。

最后一个 Web 关注关闭后，Host 重新计算闲置时长。例如设为 30 分钟，达到阈值后的下一次扫描会检查是否可退订，扫描间隔为 60 秒。官方 app-server 收到最后一个订阅的退订后，按自己的空闲宽限期卸载线程并回收 MCP，持久化历史和归档状态保持原值。

Codex 临时会话（`ephemeral`）不支持历史分页与排队。达到闲置阈值时，Host 通过 `thread/read {includeTurns: false}` 只读核对会话 ID、临时标记与运行状态，仅在确认为 `idle` 或 `systemError` 且其他保护条件仍满足时退订；核对失败或仍处于其他状态时保留订阅，并在下一次扫描重新检查。

首条消息前的原生草稿可能只有预分配的文件路径。官方历史接口报告尚未持久化时，Host 保留订阅。退订在途时，加载清单显示 `closing`。30 秒仍未收到回执，Host 释放请求队列，向等待该 Thread 的前台请求返回“尚未发送，可重试”。后续请求在同一退订结算前也会得到这个错误。已接受的群聊唤醒等到官方回复或连接结束，在发送 Turn 前重新核实订阅和唤醒是否仍有效。其他 Thread 可以继续执行。

`codexhost/thread/archive/confirm {threadId}` 只读确认原生 Codex Thread 的归档成员关系，客户端通道与 Desktop/CDP 使用同一入口。Host 先确认归属，再直接查询官方 `thread/list {archived:true}`，不聚合外部目录或读取正文，不执行归档或恢复。每页最多 100 条，最多 10 页，整个确认查询限时 10 秒；命中立即停止，游标循环、读取失败、预算耗尽或原生后端换代均不能确认。返回 `{confirmed:true}` 仅表示查询确认归档；`false` 表示无法确认，不代表线程存在或未归档。此接口不改变原生 `thread/archive` 的透传语义。

原生 Browser Use 对 HTTP(S) 站点的访问请求声明可长期授权时，审批菜单区分当前站点和所有网站。Host 读取 `configRequirements/read` 确认允许跨站授权后才提供所有网站选项。仅当用户选中此项时，客户端才在 `_meta.persist: "always"` 之外发送 `browser_use_persistent_approval_scope: "all-sites"`。Codex 负责保存及应用授权。上传、下载、开发者工具和桌面应用操作各自审批。

原生命令／文件审批和提问可由 Web 回答。MCP 的空字段表单以确认审批呈现，保留 `message`、风险提示与工具参数，不投影为空问题列表；带 `codex_approval_kind: "mcp_tool_call"` 的请求只提供原生 `_meta.persist` 声明的会话／永久授权范围，普通空表单只提供单次允许与拒绝。审批响应在认领请求前校验 action、空 content 与授权范围，不自动批准，也不接受未声明的持久化权限。审批严格保留原生可选 decision；Web 使用代次限定的不透明请求 ID，服务端再映射到官方 ID，旧页面不能回答重启后复用编号的新请求。首次有效回应后删除待处理项，不自动重放结果未知的响应。未支持的原生权限授予请求不转换成通用允许／拒绝；Web 提问卡片没有密码输入契约，因此含 `isSecret` 的提问也不降级成明文字段。对 Web 不能回答的官方请求，有 Desktop 连接时交由 Desktop；没有 Desktop 连接时立即返回错误并投影原因，不让 Turn 悬挂。

`request_user_input_async` 通过原生 `agentMessage {delivery: "async", questions: [{title, options?}]}` 发布，不是等待工具结果的 server request。客户端通道从实时 Item 与最近 5 轮快照恢复问题，每个问题保留原生 `questionItemId` 和索引，复用 Web 提问卡，支持选项及自由文本。Web 的“跳过”只撤下当前 Host 代次的问题投影，不发送原生输入或取消请求；Host 换代后，原生历史中的未答问题仍可恢复。答案按 Desktop 的 `<send_user_message_question_reply>` 用户消息格式提交：活动 Turn 用带 `expectedTurnId` 的 `turn/steer`，空闲时用 `turn/start`；不伪造工具响应。原生用户消息中已确认的答案会撤下问题卡，发送前再读取当前历史，多个 Web 响应在发送前认领同一问题。结果未知时不重发；明确的原生参数／状态拒绝保留问题供重试。该投影只保存在内存中，Host 换代后从当前快照窗口恢复，不扫描整份历史；原生协议没有跨 Desktop 与 Web 的原子异步答题接口，因此同时提交仍受原生用户输入语义约束。

回退最后一轮时，`thread/reverted` 通知不含 Turn 边界；客户端通道以成功的 `thread/revert` 请求中的 `beforeTurnId` 更新问题投影。该轮创建的问题随之消失；若该轮仅回答了更早的问题，保留的来源可直接恢复为待答，无须重新读到来源 Turn。Web 已跳过的问题仍不显示，结果未知的回答仍禁止重发。回退前发出的历史读取即使晚到，也不能再写入问题投影；答题遇到回退而明确未派发时，可以刷新后重试。

- `shared-contracts/client-channel` 定义浏览器安全的版本、游标、快照和交互契约。
- `host-runtime` 提供本地认证 HTTP 通道，复用原请求分派、投影器、配置观察器和交互响应路径。
- `desktop-control` 的公共 `HostClientChannel` 负责 Node 端发现、通知恢复和只读快照访问；命令不自动重试。
- `web-server` 一方面投影到现有 DSH UI，另一方面提供 `/api/ch/v1/*` 通用客户端网关。原生 App 可以消费此协议，不必实现 DSH 渲染日志、Adapter 或新的同步所有者。

## 独立后台生命周期

```text
Desktop Shim → 认证 WebSocket → Desktop 协议前端 ─┐
                                                ├→ 唯一后台所有者 → Harness
Web / App → Web 网关 → 客户端通道 ──────────────┘
```

任一入口可按需通过原生 Launcher 的 `host ensure` 启动后台，或连接同一数据目录中已运行的所有者。用户无须先打开另一界面。Desktop-only、Web-only、任一启动顺序和晚到客户端共用相同 canonical Threads；当前页面、草稿和滚动位置仍各端独立。

- Rust 管理脱离前台进程树的服务监督进程、就绪通知与正常退出时的子进程清理。后台及监管者使用 Host 数据目录作为工作目录。就绪文件记录进程身份与运行入口，不是会话索引或认证凭据。
- 同一 Host 数据目录中的 `host ensure`、`host stop`、`host restart` 共用 `shared-host-lifecycle.lock` 操作锁。`ensure` 持锁后重新检查后台是否可用；正常并发启动时，后续调用等待并复用已就绪的后台。`restart` 持锁完成停止、清理、启动和就绪确认。等待操作锁超过约 40 秒会报忙且不执行操作；启动就绪超时则表示启动结果未知，不会因此终止可能已在执行任务的后台。
- 客户端在 `host ensure` 返回后通过 `/v1/events` 的 `hello` 确认后台就绪，单次探测 5 秒。连接被拒、认证失败或 epoch 不符立即报错；连接被接受但超时未返回 `hello` 视为后台繁忙，继续探测至多 60 秒，不让 Desktop 协议前端因后台短暂饱和而退出。
- 锁由生命周期操作进程持有，操作结束或进程退出后释放，锁文件保留；监管进程不持有该锁。它不是后台整个存活期的所有权锁，也不锁原生 Harness home 或阻止其他进程写入同一原生会话。串行化仅覆盖使用该锁、针对同一数据目录的生命周期入口，不覆盖绕过入口或不支持该锁的旧客户端。Mapping Store 保留自身的存储锁。
- Node 后台拥有唯一生产 Mapping Store、插件注册表和 `SharedThreadOwner`。Desktop 协议前端复用同一存储对象和原生 Codex scope/account control，不通过另一份数据库或存储 RPC 合并状态。
- 连接 Web 本身不会启动 Desktop 或官方 Codex。查询包含原生 Threads 的主列表、执行原生置顶操作或查询完整置顶列表时，Host 按需启动官方 Codex，不打开 Desktop 窗口。Host 优先使用 Desktop 自带版本，其次使用本机不低于 0.161.0 的 `codex`，拒绝 shim 或代理。后台不会安装 CLI、切换账号或自动登录。
- Windows 应用商店升级移除旧版本目录后，Host 在状态检查或启动遇到 `ENOENT` 时，通过原生 Launcher 的 `inspect --json` 查找当前 Desktop 自带的可执行文件，找不到时再查本机 CLI。换包期间若两者都不可用，状态可以显示未安装。曾有可执行文件的 Host 在启动失败后按退避间隔重试。较早的状态检查不能覆盖后来接入的 Desktop 配置，即使安装路径相同。
- Remote Control 固定启动配置后，Desktop 仍可接入并更新本次连接的上下文。原程序缺失时，只有 Host 从自身环境重新发现的可执行文件才能替换它，保留原启动参数和环境。暂时找不到替代程序时保留原配置。切换仅退役目标空闲进程，保留正在执行的 Turn。
- 普通共享 Host 将 Desktop 的可执行文件路径和参数保存到 `<data>/official-startup-v1.json`。Web 先启动时使用记录，没有记录时使用基线 `-c features.code_mode_host=true`。Desktop 连接只向独立 Host 传递 `CODEXHOST_*`、Desktop 的 app tools 管道 `CODEX_APP_TOOLS_PIPE_PATH`（`codex_app` MCP，如 `automation_update`）、Browser 访问变量和临时 Browser MCP 覆盖。Host 保留自己的 Launcher 和安装探测配置，连接上下文只在内存中随本次接入生效。Desktop 接入参数、Browser 上下文或 app tools 管道不同时，空闲后台替换一次，有活动 Turn 则保留并记录诊断，不排队等待。
- 关闭 Web 或 Desktop 只断开对应传输，不停止后台，也不把断线解释成取消。Desktop 连接若仍拥有原生执行，会在后台排空真实结束事件；其他客户端不受其退出影响。待处理交互不会自动作答。
- 后台保持运行，最后一个界面退出不触发自动停机。显式 `codexhost host stop` 是管理操作，会停止后台及其任务，并等待所连接后台的监管进程完成正常清理后退出。优雅清理停滞时，原生层在短暂等待后终止关闭请求前记录的后台进程，由仍在运行的监管者清理子进程树。单独 `stop` 后，仍打开的客户端可能按需启动后台；保持界面打开并切换后台构建时使用 `restart`；源码入口 `npm start` 和 `npm start web` 的后台重启选择见[独立 Web 的启动说明](../product/standalone-web.md#代码与构建)。不支持生命周期锁的旧客户端需先更新或退出。不提供监管者被强杀后的安全交接保证；后台重启只恢复已有事实，不保证中断中的 Harness 任务继续执行，也不重发结果未知的命令。
- 认证描述文件标记 `owner: service`。发现不仅校验 PID，还用认证 hello/epoch 探测端点。Web 的服务模式断线后重新发现或按需启动同一数据目录的所有者；不切换到独立插件模式。
- 已运行的旧 Desktop-owned Host 不会被接管、停止或绕过存储锁。旧客户端通道与显式 CDP 仍可连接；切换独立后台需要用户另行更新并重启 Desktop。构建源码不等于正在运行的进程已经升级。

后台以只读方式从 `CODEX_HOME/.codex-global-state.sqlite` 读取 GUI 项目归属，仅在 SQLite 文件不存在或尚未迁移（`user_version` 为 0）时读取同目录的 `.codex-global-state.json`。若此时 JSON 文件也不存在，GUI 归属为空。文件损坏或数据库版本不受支持（如高于 1）时，查询报错。`codexhost/workspace/read` 投影 canonical external IDs 及请求中指定的原生 Thread IDs，并合并唯一 Mapping Store 中明确记录的项目/无项目事实；生成的执行目录不凭 cwd 匹配变成项目。置顶统一通过 `codexhost/thread/pins/list` / `codexhost/thread/pins/set` 访问原生分区协议与同一 Mapping Store 的外部 Thread 分区记录，支持无 Desktop 窗口读写；查询与 Desktop 分区移动共用串行边界。官方 Thread 的置顶通过官方 `thread/section/move` 持久化，不要求外部 Mapping Store 记录；`pins/list` 始终查询官方 Pinned 分区，再合并未归档外部成员，返回与 Desktop 一致的混合顺序（包含没有外部置顶的情况）。`workspace/read` 的置顶字段仅从 Mapping Store 投影外部成员，不读取 GUI 全局文件中的置顶副本，也不是 Web 置顶列表的事实源；完整成员与顺序通过 `pins/list` 查询。不建立预置顶、补写队列或 Renderer 回退；原生能力不可用时明确失败，未知写入结果不自动重发。远程 SSH 的原有执行所有权保持原样，公开客户端通道支持本机原生与 external Threads，但不聚合远程连接；移动后台推送不是此改造的能力。

## 官方 Codex 的统一入口

Web 在插件列表之外调用 `codexhost/harness/inspect {harnessId: "codex"}`，就绪时显示一个“Codex”；不可用时不影响其他 Harness。`codex` 是保留 ID，不是插件描述符。新建传官方 Model Ref，由 Host 转为官方 `thread/start` 参数，直接返回官方 Thread ID，不创建 Mapping Store 记录。无项目时由 Host 分配默认生成目录再传 `cwd`，Web 不分配目录。

客户端统一使用现有方法，Host 的方法表按所有者分发。官方 `thread/queue/*` 同名转发；排队发送进入官方队列，Web 与 Desktop 可操作同一队列。

Web 的排队提交通过 `thread/read {includeTurns: false}` 读取运行态，不依赖历史是否已经生成。仅提交前原生状态明确为 `idle`，且入队后读取的队首仍为本条时，才尝试原生 `thread/queue/start`；其他运行态只入队。该原生操作拒绝活动或待启动 Turn，因此并发 Desktop 提交不会把排队变为 Steer。读取到已有队首时不启动本条，不因追加输入主动恢复暂停积压。读取与启动不是跨客户端原子事务，不承诺锁定队列顺序或停止边界；最终接受与否以原生操作结果为准，不回退到 `turn/start` 或 Steer。入队已确认而启动结果未知时明确提示不要重发；中断或失败后的非空队列投影对应暂停原因。插队请求保留本次提交策略，空闲时启动本条，不转为排队。浏览器以实际 `next-turn` 队列投影结束本地发送回显，即使发送时本地看起来空闲，也不会隐藏队列项并持续显示正在处理。

`codexhost/thread/queue/send-now` 先恢复未订阅的 Thread，再读取 Turn 状态。空闲时调用 `thread/queue/start`，活动 Turn 内则读取原队列项，以其完整输入和 `clientUserMessageId` 调用带 `expectedTurnId` 的 `turn/steer`，确认接受后才删除队列项。拒绝或结果未知不回退启动新 Turn；已接受但删除未确认时返回 `-32095`，保留“输入已接受，不要重发”的明确错误信息，不把它归为发送结果完全未知。相同 Thread／队列项的该操作复用当前 Host 的有界进程内回执，不承诺跨重启去重，也不能将两次原生写入变成原子操作。模型、Thinking 与权限选择转为 `thread/settings/update`，仅在匹配的 `thread/settings/updated` 通知确认后发布结果，空响应不表示已生效。权限菜单保留 `permissionProfile/list` 中允许选择的档案 ID。符合原生配置要求时，Host 在 Web 提供「帮我授权」，并将选择转换为 Codex 的工作区档案、按需审批和自动审批人。新建响应和设置更新通知须确认这三个字段。

远程 Web 通过 Desktop Controller 路由到拥有 Thread 的 Host。新 Controller 在轻量状态读回执中声明 `supportsDelivery: true`。旧 Controller 或明确拒绝队列能力的旧远端，仍可通过既有 `thread/resume` 和 `turn/start` 处理普通空闲发送。连接代次与请求身份保持一致。显式排队和结果未知的写入不切换入口。远程原生 Codex 的 `thread/queue/add` 和自动 `thread/queue/start` 分别确认，接受后的启动超时保留入队回执。外部 Host 的严格插话与队列认领见 [外部 Thread 插话](external-thread-steering.md)和[跟进消息队列](external-thread-queue.md)。

本机 Web 发出的插话带上提交时观察到的 Host Turn ID。目标结束或被替换时，拒绝本次投递，浏览器保留草稿。

官方 Thread 的客户端命令目录提供 `/compact`、`/review` 和 `skills/list` 返回的启用 Skill，Desktop 的 Host 命令目录仍为空，使用其官方菜单。菜单中的压缩和默认审查分别调用 `thread/compact/start`、`review/start`（`uncommittedChanges`）；显式发送 `/review 指令` 使用 `custom` target。压缩不接受文本参数，这两类操作不能排队或 Steer，不降级成普通 Prompt。Skill 同名时保留官方列表中首个有效启用项，目录通过 `warnings` 报告忽略的条目、解析错误或 Skills 加载失败，不影响有效入口；Skills 不可用时仍保留压缩和审查。尚无 Thread 的 Web 草稿通过 `codexhost/harness/commands/inspect {harnessId, cwd?}` 只读查询草稿目录，不启动或恢复 Thread：官方 `codex` 草稿按工作区调用官方 `skills/list` 并仅返回 Skill（压缩和审查需要 Thread，没有工作区时以 Host 用户主目录查询，仅保留 user、system、admin 作用域的已启用 Skill，不为草稿设置工作目录）；外部 Harness 草稿按同工作区已加载/缓存动态目录或静态 `commandCatalog` 返回原生命令目录，草稿态下直接命令保持禁用直至会话创建。`$name` carrier 保留原生前缀并原地恢复，发送时按当前工作区官方目录一次解析所有提及的 Skill 为 `type: "skill"` 的 `name/path` 输入（重复提及去重），原有文本、附件及队列／Steer 语义保留；任一 Skill 已失效或目录读取失败则拒绝发送，不退化为普通提示词。命令回执只在官方返回 Turn ID 时携带 `turnId`，压缩的空响应不生成虚构 Turn；执行进度仍以官方通知与历史为准。置顶和用量复用 Host 已有官方实现。官方 Thread 支持同目录 Web Fork、最后一个已结束 Turn 的 Web 编辑回退（`thread/revert`，编辑后重跑不构成原子事务）以及按目标 Turn 截断的多轮原地回退（`codexhost/thread/rewind`，仅修改会话历史，不回滚工作区文件）。

官方 Fork 使用既有 `thread/fork {threadId, lastTurnId, excludeTurns: true}`，保留指定轮次及之前的原生上下文；不传模型、权限或 cwd 默认值覆盖。新 Thread 的订阅与实际配置按响应中的 `thread.id` 登记，不覆盖来源 Thread 的配置。新身份仍由官方持久化并与 Desktop 共用，不创建 Mapping Store 记录；通知使客户端目录失效重读。GUI 的原生 Fork 转发路径保持不变，结果未知不自动重试。

官方命令的开始和输出通知可能早于原生历史分页中的 Item。Host 在当前原生后端代次内保留 `commandExecution` 通知，补入原生 full Turn 页，已持久化的完成记录优先；不填充 summary/notLoaded 页，也不凭工具事件虚构 Turn。原生 `contextCompaction` Item 没有 `status`，客户端快照根据 `item/started` 和 `item/completed` 补齐压缩状态；原生历史仅持久化已完成的压缩，回放时标为完成，不重新打开压缩展示。未确认完成的压缩在所属 Turn 结束时按失败或中止收尾，不冒充成功。这些状态只补入客户端投影，不修改 Desktop 原生通知或历史。仅当全页 Item 都有原生 `startedAtMs` 时稳定排序，使完成时才追加的命令仍位于后来输入之前；缺失时间戳时保留原生顺序。Thread 关闭或后端换代清空临时状态，不持久化第二份历史。

原生运行中的 Thread 会在客户端快照中附带瞬时 `threadProgress`，由 Host 仅根据明确的原生事件记录当前 Turn 的最后可确认进展阶段与时间，以及 `clock.sleep` 的定时等待状态。连接心跳、增量与仅有输出项不会刷新进展；旧轮迟到事件（包括迟到的审批／提问请求）不会污染新 Turn。工具结束、整轮终态（完成／失败／中断）或非 active 状态时清除等待与进展；成功回答等待请求后清除该请求的等待标记并通知客户端刷新（失败或结果未知时保留），但快照读取不会用已过期的状态清掉读取期间已开始的实时进展；重连或后端换代无法确认等待时回退到上次可确认进展，并按恢复快照中的活跃 Turn 校准进展归属，不猜测仍在等待，也不据此自动中断或续发。定时等待只采信原生开始时间与时长，缺少可靠的开始时间或预计唤醒时间超出可表示日期范围时，只显示定时等待而不给出唤醒时间。Web 仅在运行状态旁展示这一提示：无明确阶段时不显示第二行；`clock.sleep` 与等待输入即时显示且等待输入优先，其它常规阶段仅在距上次可确认进展超过 60 秒或连接待确认时显示；唤醒时间只显示本地时钟，不带时区名；每秒变化的距今耗时不进入读屏实时区域；连接待确认时缓存进展只作为历史信息展示（缓存的定时等待仅显示历史文案），不宣称仍在定时等待。既有输入、提问、刷新与停止入口保持不变。

官方停止使用 `turn/interrupt`，不等价于终止该 Thread 的后台终端。原生后台命令可以在 Turn 中断后继续运行，与显式启动的下一 Turn 重叠；终端清理属于独立的原生操作，Host 不在停止 Turn 时追加全量清理或进程强杀。

## 应用更新

共享 Host 持有同一更新协调器，Desktop 协议前端和 Web 客户端通道使用现有 `codexhost/update/check`、`start`、`status` 接口；Console 对同一安装复用这些接口。更新不要求 Desktop 在线。安装上下文来自原生服务监管进程，下载、校验、状态和互斥由 update-manager 管理。原生监管进程接管已准备请求并将锁交给独立 Updater，由它停止 GUI、Web、Host，安装并按请求恢复界面。安装期间其他客户端不能自动重拉服务。跨安装入口拒绝操作，不通过 PATH 猜测更新对象；源码构建不支持安装更新。具体恢复和失败语义见[控制台更新](../operations/codexhost-console.md#更新)。

## 认证与传输

Host 只监听 `127.0.0.1`，使用随机 Bearer token，拒绝带 Origin 的直接浏览器请求。私有描述文件位于 `$CODEXHOST_DATA_DIR/client-hosts`，默认 `~/.codexhost/client-hosts`，文件权限为 `0600`；PID 和 epoch 区分不同实例。发现时验证存活 PID、文件类型、大小和 Unix 所有者/权限，并通过打开的文件句柄校验，拒绝符号链接。描述文件不是会话索引。

浏览器/App 使用 Web 原有 Cookie/Bearer 认证及同源防护；Host 私有 token 不下发给客户端。公网使用仍需 TLS/可信网络部署，移动端仍要实现凭据保管、挂起恢复和通知生命周期。开发用 `--no-auth` 不应暴露到不可信网络。

| 操作        | Host 本地路径                    | Web/App 路径                            |
| ----------- | -------------------------------- | --------------------------------------- |
| 通知        | `GET /v1/events?epoch=…&after=…` | `GET /api/ch/v1/events?epoch=…&after=…` |
| 受限 RPC    | `POST /v1/rpc`                   | `POST /api/ch/v1/rpc`                   |
| Thread 快照 | `POST /v1/snapshot`              | `POST /api/ch/v1/snapshot`              |
| 回答交互    | `POST /v1/respond`               | `POST /api/ch/v1/respond`               |

服务还提供认证的 Host-private `/v1/desktop` WebSocket 和 `/v1/shutdown` 管理入口，不通过 Web 网关公开。Desktop 连接携带有界、版本化的运行时上下文，不能改写后台的存储目录、Codex home 或委派认证。Web 发行包携带原生 Launcher 和同一 Host bundle；它不是纯浏览器即可启动的后台，也不包含 Node 或 Harness CLI。

Desktop、共享 external 与 SSH WebSocket 的输出流按发送完成回调推进，顺序和排队由同一 Writable 维护。Host 对未触发背压的写入立即推进状态，触发背压时等待本次写入完成；输出流提前关闭则结束等待并报告写入失败。共享查看端的通知也按单次写入释放回调，不为每条通知等待整个队列排空。每个查看端允许一个大于 8 MiB 的响应处于排队或发送中，另有最多 8 MiB 的普通消息等待队列；正在发送的普通消息不计入等待队列，因此小通知后跟随一个大响应也可正常发送。第二个大响应或普通队列超限时只断开该查看端，不关闭共享执行所有者或取消原生 Turn。查看端离开后剩余输出继续排空；正常结束等待输出流完成，监听器关闭则解除发送等待并释放所属连接。

POST 使用 JSON，正文上限 128 MiB（`CLIENT_REQUEST_LIMIT_BYTES`，与桌面 WebSocket 一致，可容纳内联图片）；返回 `{result: …}` 或 `{error: {code, message}}`。RPC 参数为 `{method, params}`，快照参数为 `{threadId, knownTurns?, truncateToolOutput?}`（可选项见下文“快照的可选精简”），回答参数为 `{epoch, threadId, requestId, result}`。可用 RPC 在 `CLIENT_CHANNEL_METHODS` 中；支持官方 Codex 创建、恢复、Fork、最后已结束 Turn 回退（`thread/revert`）、多轮原地历史回退（`codexhost/thread/rewind`）及本地 external Thread 操作。具体 Harness 能力仍须通过已有 inspect 契约查询，不能因 RPC 在名单内便假定该 Harness 支持它。

client channel 透传既有的 `thread/revert {threadId, beforeTurnId}`（单轮边界回退）以及 `codexhost/thread/rewind {threadId, beforeTurnId}`（多轮原地历史回退）。两者与 GUI 共用分页历史回退路由；请求携带 canonical Turn ID，过期边界、非空队列或活动 Turn 由 Host 拒绝。对于官方 Codex，Host 通过 `codexhost/thread/rewind` 定位目标 Turn 后优先调用原生 `thread/revert`，在空闲状态下若原生后端返回 `-32601` 则在安全范围内降级到 legacy `thread/rollback`；回退仅修改会话历史，不回滚工作区文件。Web 编辑仍只对当前 Thread 声明 `history.rollbackLastTurn` 的最后一轮开放，回退确认后再通过 `turn/start` 重跑；这两个操作不构成新的原子编辑契约，结果未知不重试。详见[独立 Web 的已发送消息编辑](../product/standalone-web.md#编辑已发送消息)。

Web 对官方 Codex 发起 `codexhost/thread/rewind` 时额外传入 `expectedLastTurnId`，Host 核对末轮 ID 后才允许删除选定范围。即使会话仍显示 `systemError`，可写、非临时的主对话也能主动撤回已落盘的失败轮次。Host 必须从原生分页历史确认末轮为 `failed`、待删除的各轮均已结束，并在写入前确认队列为空且没有新活动。旧客户端缺少末轮 ID 时，这种状态下只能撤回最后一轮。该路径仅使用按 ID 定位的原生 `thread/revert`，不按轮数降级。编辑重发仍要求会话空闲。

本地 `thread/start` 可传 `{model, projectlessWorkspace: {prompt?}}` 明确不选项目，由执行 Host 在创建时独占分配目录；不能同时传 cwd 或 ephemeral，创建请求本身不能指定生成根目录。未保存自定义设置时，根目录仍为 `~/Documents/Codex`，其下使用 `<日期>/<名称>/`；Web 可通过 `codexhost/projectless-workspace/get|set` 读取或修改 Host 设置，恢复默认时提交 `root: null`，偏好文件位于 Host 数据目录。设置只影响之后的无项目会话，不迁移既有 Thread、历史或产物。cwd 是会话目录，`outputs/`、`work/` 只是其子目录。外部 Harness 将路径/无项目事实写入现有 Mapping Store metadata sidecar 后发布 Thread，官方 Thread 由官方协议保存；普通选中目录仍传 cwd，真实 Harness 的执行与权限能力不改变。Web 在首次发送前仅持有无 cwd 草稿，不自行分配目录、不注册生成目录为项目；不读取或修改 Electron 私有根目录设置。创建结果未知不重发，也不自动删除可能已被 Native Session 引用的路径。详细目录/侧栏行为见[独立 Web](../product/standalone-web.md#新会话与无工作区目录)。

通知是 `application/x-ndjson`，空行是心跳，不是事件。慢消费者超过有界写缓冲时断开，不能阻塞 GUI。Node 通道断线重新发现描述文件；网关在底层 Host 离线时结束 App 的通知流，App 可携带游标重新连接。Node 的在途请求随所属事件连接中止，写入结果可能已经生效，因此重连时不会自动重发。

共享 Host 在私有描述文件中声明 `capabilities.nativeThreadFollow=1`。Web 网关为 `session/follow` 的每个被关注原生 Codex Thread 共享一条认证的 `GET /v1/follow?threadId=…` 连接，Host 登记关注后返回响应头，并每 15 秒发送一个空行作为心跳。网关收到响应头后读取快照，实时通知通过既有事件流传输。最后一个 Web 关注结束、网关关闭或 Host 事件连接断开时，网关关闭关注连接。Host 在最后一条关注连接关闭时重新计时。网关持续读取并丢弃心跳。关注连接单独中断后，网关约 1 秒后自动协调快照并重新登记，不等其他变更触发；登记失败后，下次快照协调时重新登记。事件连接重连后，存活的 Web 关注随快照同步重新登记。

## 通知、快照与恢复

外部 Harness 的 `turn/plan/updated` 会触发 Web 刷新。快照中的可选 `turnPlan` 包含来源 `turnId` 和有序的 `plan` 数组，Web 将它映射到输入区的 `todos`。实时计划优先，显式空数组表示清空。同一 Turn 内按调用发起顺序选取最后一份有效计划。较早调用的结果晚到时，不会覆盖更新的计划或撤销清空操作。Host 只在当前会话可见的 Turn 中选取计划，默认限最后一轮。声明 `persistentPlan` 的 Harness 可以沿用之前的计划。Codex Desktop 在运行中重新打开会话时通过同一通知恢复当前进度。

通知有两种形状：

- `hello {version: 1, cursor: {epoch, sequence}, reset}`。
- `changed {cursor: {epoch, sequence}, threadId, method}`。

**changed 是失效通知，不是可追加的 token。** 首次先建立订阅，再取快照；读取期间收到新通知必须再校验。快照给出同一 Host 的元数据、最近 5 轮 full/desc、下一页 cursor、生效配置、当前待处理交互，以及 Shared Host 持有的绝对队列与暂停原因。热会话在不让出执行权的同步步骤中复制已接受状态及通知水位；状态可以包含尚待发出的后续通知所描述的变化，因此禁止把通知当增量再次拼接到快照上。

显式 Harness 命令的临时 Turn 不进入 `turnsPage` 或原生历史。快照的可选 `command: {name, turn, subsequentTurnId?}` 单独提供当前 Host 进程最近一次显式命令；执行期间取实时 Item 快照，结束后保留确认的 Turn 结果，直到下一次命令覆盖或 Host/Session 重建。`subsequentTurnId` 标记命令之后启动的第一个普通 Turn（包含 Harness 自主发起的 Turn，不含其他临时命令 Turn）。Web 重建视图时不将带此标记的已结束命令追加为新事件；当前视图已显示的命令仍正常收尾，正在执行的命令及尚无后续普通 Turn 的结果仍可恢复。它不落盘，也不改变对话历史、分页或回退边界。Web 将其映射到已有命令卡，显示手动压缩进度及成功、失败、取消结果；接受回执不等于执行成功。普通 Turn 中的自动压缩仍以 `contextCompaction` Item 展示，客户端快照附带 Item 自身的 `status` 和失败原因，因此压缩结束后无需等待整轮回复结束。底部状态在明确的压缩活动期间显示“正在压缩”，其余活动显示通用处理状态；不依据缺失的手动标记猜测来源。

Host 和 Node 网关分别保留最近 512 条轻量通知。游标仍在窗口中时，`hello.reset=false`，随后重放大于旧游标的通知；hello 的 cursor 是本轮重放终点，不应在处理重放前覆盖旧消费游标。窗口不足、游标超前或 epoch 不同时，`reset=true`，重新读取所需 Thread 的快照。每次重连都重新校验已关注的 Thread，包括仍待处理的交互；不需要持久事件队列。

Web 将同一 Thread 的变化按 100ms 合并，读取中再次变化会安排后续读取，只对仍有 follow 的 Thread 读取正文。事件模式不运行原来的 1.5 秒历史轮询。Host 换代时退役旧 Web 展示流，以高于旧游标的新内存序号重新打开；客户端保留旧正文直到新的权威 baseline 到达，即使恢复后的原生 Turn/Item ID 改变，也不将其追加成重复消息。较早历史继续走原生分页，不为了同步一次读取全部历史。

### 快照的可选精简

`/v1/snapshot` 的两个可选参数让快照更小，而不改变“快照是绝对状态”的含义。不带参数（旧客户端）时返回与之前完全相同的快照；旧 Host 会忽略未知参数并返回完整 Turn，客户端据此自然回退。

- **`knownTurns: [{id, fingerprint}]`（最多 64 项，可为空数组）**：只要出现该字段，Host 就给已结束的 Turn 附 `fingerprint`。指纹是对“将要返回的形态”的哈希，并绑定 Host epoch，所以 Host 换代、内容或截断选项变化后都不会匹配。已结束且指纹与客户端所报一致的 Turn 以占位 `{id, status, items: [], fingerprint, unchanged: true}` 保持原顺序返回。活跃 Turn、`inProgress` Turn 永远完整返回，指纹只对内容的权威副本有效，不是游标或增量。
- **`truncateToolOutput: true`**：已结束 Turn 中、非 `inProgress` 的 `commandExecution.aggregatedOutput`、`fileChange.changes`（diff）、`mcpToolCall.result/error`、`dynamicToolCall.contentItems` 内超过 64 KiB（按 JS 字符计，常量见 `client-snapshot-compaction.ts`）的字符串只保留前 8 KiB（不拆代理对），并在该 Item 上加 `codexhostTruncated: {fields: [{path, originalLength}]}`（`path` 相对该 Item）。消息、Reasoning 与活跃 Turn 不截断。完整 Item 通过白名单内的 `thread/items/list`（`{threadId, turnId}`，按 `limit` ≤ 100 分页）获取，已结束 Turn 的 Item 与快照来源一致；找不到该 Item 时应重新取不带该选项的快照。

Web 网关同时启用 `knownTurns` 与 `truncateToolOutput: true`：`ChThreadHistory` 把窗口里已持有的已结束 Turn（最近 16 个，指纹随 Turn 保存）连同 `truncateToolOutput: true` 发给 Host，把占位还原成本地副本再投影；对快照中带 `codexhostTruncated` 的已结束工具项保留 8 KiB 预览并记录确定性版本摘要，浏览器展开或复制全文时经 `session/toolOutput`（超长文件变更经 `codexhost/turnDiffs`）按需回读完整回合校验后返回。必须回退到完整快照（仍带 `truncateToolOutput: true`）的情况：Host 换代（视图随之退役，本地副本与指纹一并丢弃）、hello `reset=true`（清除已持有指纹，下一次读取发送空 `knownTurns`）、占位的指纹与本地副本不符或本地没有该 Turn（立即以空 `knownTurns` 重读一次，若仍返回占位则报错）、旧 Host（不返回指纹也不截断，从不发送占位）。`/api/ch/v1/snapshot` 原样向原生 App 开放这两个可选项。

### 官方新会话的首轮历史提示

`nativeFirstHistory: "new" | "turnSeen"` 只在本机 Web 网关与 Host 之间使用，用于刚由 Web 普通新建的官方 Codex Thread：`new` 表示尚未发送，`turnSeen` 表示已知出现过 Turn（启动回执，或原生 `turn/started`、`turn/completed`）。Host 仅对官方、非只读且带 `acknowledgeHistory: true` 的快照生效，不透传给官方 RPC；`/api/ch/v1/snapshot` 解析后丢弃该字段。旧 Host 忽略它，旧网关不发送它。

- **Host 补读**：只作用于快照内的 `thread/read {includeTurns:false}` 与无游标的最新页 `thread/turns/list`。除空 rollout 错误外，还补读精确的 `-32601 … not supported yet`、`turnSeen` 下的精确 `-32600 … not materialized yet`、`-32600 ephemeral threads do not support thread/turns/list` 与合法空页、以及仅含一个 `inProgress` 且无 Item 的 Turn。退避按单次请求从 50/100/200/400 ms 渐进并封顶于 500 ms，同一快照共用 10 秒单调截止（普通非首轮的空 rollout 重试仍固定为 50/100/200/400 ms 共 4 次退避）；剩余预算不足以覆盖下一次退避或截止到期即停止，超时后丢弃迟到结果，不并行重发。耗尽时保留最后一个原生错误，只有空页/空 Turn 才返回“首轮历史尚未就绪”（`-32603`）。`new` 下的空页、not-materialized 错误与 ephemeral-unsupported 错误仍是合法的发送前空历史；其中 ephemeral-unsupported 的空页归一化仅限 `new` 作用域，其他快照仍按 `thread.ephemeral` 标记判断，普通或只读快照遇到该错误仍按失败读取处理。缺失或畸形的 `data`、空页带下一页游标是协议错误，不以 `[]` 兜底。
- **网关发布前校验**：`ChThreadHistory` 在写入 `ownerSnapshot`、日志与队列投影之前，拒绝 `turnSeen` 下的空页/空 Turn，以及任何情况下的运行中空 Turn；`new` 读取期间升级为 `turnSeen` 且仍为空页时，丢弃候选并只重读一次。首份非空快照安装后清除提示（`WebThreadState.nativeFirstHistory`）；视图退役、删除、归档、Host 换代或 `host/resync` 同样清除。
- **失败即结束本次读取**：Host 对带提示读取的拒绝（连接不可用 `-32090`、超时 `-32093` 除外）、截止或空页校验失败，统一为 `host/initial-history-unavailable`（`details.hostCode` 保留原生码，不转发本地路径）。首次打开通过 `session/follow` 失败结束；已发布合法空页的关注者经 `SessionLog.invalidate` 结束并清除 `followedOnce`。`ChRealtime` 不为该错误挂 1 秒重试、不投影 `nativeConnection: reconnecting`。用户用现有“重新读取历史”入口重读，不重放发送，也不改变发送结果。

Web HTTP 与浏览器 WebSocket 的压缩规则集中于 `packages/web-server/src/compression.ts`，共用 1 KiB 阈值。HTTP 的内置资产与 RPC JSON 回复仅压缩 `text/*`、`application/json`、`application/javascript`、`image/svg+xml`、`application/manifest+json`（忽略 Content-Type 参数）；按 Accept-Encoding 优先选择 br（quality 5），其次 gzip（level 6），`q=0` 拒绝该编码，不按其他 q 值排序。可压缩类型均带 `Vary: Accept-Encoding`，达到阈值且协商成功时使用异步 zlib 压缩。带 rev 的插件资源与 `/assets/` 的压缩结果按编码和完整 URL 缓存在同一个 Map 中，并发请求共享待完成结果，超过 64 条整体清空；其他回复逐次压缩。SSE、`/api/file` 图片、上传、`/api/ch/v1/` 网关及外部插件自管响应不经过这条压缩路径。

浏览器 WebSocket（`/api/remote.mux`）对不小于 1 KiB 的帧启用 `permessage-deflate`（`server/clientNoContextTakeover`，level 3，zlib 并发上限 4），仅作用于浏览器一侧；Host 与网关之间的本机 HTTP 不压缩。禁用上下文复用后每帧独立压缩，1 KiB 以下的投影更新不压缩，连接不保留 deflate 窗口。

Web 的 `session/control` 状态流必须先发送 baseline，再发送 projection 更新。异步草稿元数据准备完成后，服务端在同一个同步步骤中读取当前会话投影、注册广播并发送 baseline；准备期间的队列删除直接反映在 baseline 中。提前关闭的连接不再注册广播，避免异步准备结束后留下失效订阅。

浏览器的控制流承载队列和用量等投影，与正文历史订阅分别恢复。网络承载失败即使早于连接 generation 失效，也保持可取消的退避重试，不因连续两次失败永久结束消费者；业务或协议错误仍明确失败。连接 generation 恢复时创建新的控制流消费者，退役旧实例并忽略迟到回调，不能对已退出的消费者仅调用 `restart/start`。升级前端后，已打开的旧页面需要刷新一次加载新代码；此后普通断线与 Web 重启不要求手动刷新，也不重发输入。

同一 Host 内检测到原尾部消失或非追加正文改写时，旧展示缓冲失效并报告错误，重新打开页面取得当前历史；不把历史重写伪装成连续追加。v1 尚不是逐 Item patch/token 的低带宽协议；已结束的 Turn 可以按指纹跳过、长工具输出可由客户端显式截断，但活跃 Turn 的快照仍完整且可能较大。目录仍保留全量查询及差量发布；每 10 秒校验原生保存的项目元数据，项目变化不保证消息级即时性。

## 输入、工具与交互

Desktop 专用 `CodexTurnProjector.pendingTurn()` 不包含所有进行中的 Item，不能用作通用客户端完整快照。`snapshotTurn()` 复用同一投影器的 Item 状态，提供 Reasoning、命令输出及工具状态；原 Desktop 通知形状保留。Host 接受的普通用户输入保留给快照；来自客户端通道的输入还沿既有 shared-Thread 投影方式广播给 GUI。`clientUserMessageId`/`clientId` 关联用于撤下 Web 乐观回显，不能靠相同文本猜测确认。

原生历史缺少 Turn 结束依据时，Turn 附带 `codexhostTurnOutcome: {status: "unknown", reason}`。Desktop 兼容的 `status` 仍使用其已有终态词汇，客户端不能据此覆盖显式的 unknown。Web 将该事实保留为 `turn/end` 的 `unknown` 原因，以中性的“已结束”展示，不将缺少历史结束依据当作异常提示或成功结论；正常完成、取消、失败维持原有区别。正文独立于结束原因保留，不能以空正文猜测失败，也不能将已有正文当作成功证据。

Turn 可附 `codexhostFileOperations: [{beforeItemId, item}]`，保留被 Desktop 累计 `fileChange` 卡合并的原始编辑调用。`item` 沿用原生 Item ID、参数、输出及成功/失败/取消状态；`beforeItemId` 指向后续的非文件 Item，`null` 表示放在轮末，同一锚点按数组顺序排列。客户端展示逐次调用时替换正文里的累计文件卡，而不是叠加两种表示；累计文件卡的 `changes` 仍供本轮变更汇总使用。字段缺失表示 Host 只提供旧的累计表示，不能从累计 diff 猜测真实的工具调用次数或边界。实时快照、已完成 Turn 和分页历史均携带该信息；它参与已完成 Turn 指纹，原始调用不受 `truncateToolOutput` 对 `items` 的截断影响。

审批与提问使用 Host 中现有 request ID，并绑定 epoch、Thread。Web 显示原生 action/选项标签，结果仍由 Host 的原有投影解析器校验。第一份有效响应在异步执行前认领，后续响应不重复调用 Harness；`serverRequest/resolved` 使其他 GUI/Web 卡片撤下。`{resolved:true}` 只表示请求已不再待处理，不证明当前客户端的答案获胜，更不代表工具执行成功。

断线会撤下 Web 的交互卡片，不自动回答或拒绝 Harness；重新连接只恢复快照中仍 pending 的请求。配置通知只报告观察器已接受的实际状态，多个配置命令不被包装成一个虚假的原子事务。外部 Harness 的状态事件沿输出流逐条等待配置落盘，成功后才更新内存中的已保存选择；落盘失败保留原选择，后续相同状态仍可重试。模型切换后，快照与 inspect 不从旧模型的已保存选择回填 Thinking，即使新选择尚未落盘。草稿、阅读位置、输入框内容与当前选中 Thread 留在各端。跟进队列不属于这些本地 UI 状态：Desktop 的原生 `thread/queue/*` 与 Web 的 DSH inbox 操作都落到 Shared Host；正常成功后推进，停止、失败或 unknown outcome 后暂停。

## 写操作边界

- 一个客户端 RPC 只提交一次；超时、响应断开或结果不明时不得自动重发。
- `turn/start` 以 Thread + `clientUserMessageId` 在当前进程内去重，相同 ID 不同输入拒绝；最多保留 256 条回执，不驱逐仍进行中的请求。确定未提交的参数错误/忙碌拒绝可释放回执；未知结果保留在窗口内。
- 这是有界、进程内的回执，不是跨 Host 重启、窗口驱逐或历史恢复的持久 exactly-once 保证。
- 原生历史刷新后，可在回执窗口内补回已接受输入的 `clientId`，不建立持久消息映射。
- 写入已确认后，随后的快照读取失败不会改报成“发送被拒绝”。
- 同时发送服从 Host 的 canonical queue 或 Steering 语义；队列通知只触发绝对快照重读，unknown outcome 不自动重发，也不会另开 Adapter 伪造并发。

## 验证范围

使用真实 Host 类、公共 Node 客户端、临时 HTTP 服务、Fake Harness 和双浏览器验证；另以 `npm run test:shared-host` 在隔离 HOME、Codex home 和数据目录中运行真实 Launcher/Node 进程，覆盖顺序启动复用、两个启动顺序、前台退出、原生启动参数、存储复用、后台崩溃后的旧子进程退出和不重发。发行测试验证仓库外的认证 Web 自动启动同一后台、晚到客户端收敛及无重复 Adapter。原生 Codex 进程测试是模拟协议，不调用真实 Codex CLI；不发送真实模型消息或真实审批。覆盖认证/同源隔离、GUI 与 Web 消息广播、完整热状态、并发输入、审批竞争、提问恢复、配置/停止、请求去重、通知窗口、读取竞态以及 epoch 切换后的新 baseline。测试并不代表所有 Harness、操作系统、后台任务投影或移动真机能力已验收。更新运行中的 Desktop 必须另行安排，源码通过验证不等于旧进程已启用新通道。
