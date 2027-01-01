# 外部客户端

外部客户端是不由 Host 拉起、但需要委派和跟进工作的本机进程，例如终端脚本、Claude Desktop、常驻 bot 的本机代理。它们通过一个固定端口的本机监听使用与 Host 内部相同的委派与 Thread 操作，并以持久事件日志获得完成通知。行为契约见 `openspec/changes/add-external-client-access`。

## 本机 CLI

`codexhost host list --check` 使用当前身份请求只读的 `/v1/host/list`，HTTP 超时 10 秒。成功仅输出 `{"runtime":"reachable"}`，不代表模型可用。失败时从标准错误读取 `error.details.reason`，区分环境缺失、配置不可读、连接被拒绝、访问受限、连接重置、超时、认证失败及响应异常。无法判定的传输错误标为 `transport_error`，不会重试或输出底层异常原文。

同一系统用户运行的终端脚本或 bot 可直接使用 `codexhost harness`、`delegate`、`thread` 和 `events`，无需 `client add` 或令牌环境变量。Host 必须已运行且外部监听已启用，CLI 不会自动启动 Host。

- Host 成功开启本机监听后，原子写入 `<数据目录>/cli-credentials.json`（默认 `~/.codexhost/cli-credentials.json`），包含端点、短期令牌和进程信息。文件以 0600 创建；CLI 在 POSIX 上检查当前用户所有权和私有权限，并拒绝符号链接、非回环地址及已退出进程的凭据。Windows 依赖用户数据目录的 ACL，不能把数据目录设为其他用户可读写的共享目录。
- 该令牌只存在于当前监听的内存及私有凭据文件，不写入命名客户端注册表。Host 重启会更换令牌；正常关闭仅删除自己发布的凭据。原有 `external-client-endpoint.json` 仍不包含令牌。
- 自动认证的 CLI 共用 `client:local-cli` 来源及事件日志，可用 `thread list --client local-cli` 查找任务；`local-cli` 是保留名称。需要独立应用身份时，仍可显式登记命名客户端。
- 连接优先级：完整的 Host 注入参数 → 显式客户端令牌／令牌文件 → 本机私有凭据。部分缺失的 Host 参数仍报错，不自动改变内部会话身份；显式令牌无效时不会回退到本机凭据。托管会话保留了 `CODEXHOST_THREAD_ID` 却缺少 `CODEXHOST_RUNTIME_ENDPOINT`／`CODEXHOST_RUNTIME_TOKEN` 时也按缺失 Host 参数报错，不再回退本机凭据。`CODEXHOST_CLI_PATH`／`CODEXHOST_CLI_NODE_PATH` 只表示 CLI 与 Node 的执行路径，不是会话身份标记：npm 与原生启动器转发 CLI 命令时都会自动注入 `CODEXHOST_CLI_PATH`，这类本机命令仍正常使用本机凭据；`local-cli` 的 `group post`（含 `--notice`）一律被拒绝并返回 `FORBIDDEN`，不提供 CLI 选项；人类请通过 UI 发帖，脚本或集成使用显式注册的 `dispatch` 客户端，托管成员会话仍以绑定 Thread 身份发帖。
- HTTP／MCP 不免认证，仍须显式提供 Bearer 令牌。

### 委派时选择 Model 与速度

`codexhost harness inspect <harness>` 列出的 Model ID 可直接复制给 `--model`。单值 Harness 是原生 Model ID；Pi、OMP、OpenCode、DeepSeek、ZCode 是 `<provider>/<model>`，例如 `codex-pi/gpt-5.6-sol`。加 `~fast` 或 `~ultrafast` 后缀表示对应档位。Thinking 由 `--thinking` 单独设置。例如：

```sh
codexhost delegate start --harness codex --cwd "$PWD" \
  --model 'gpt-6.2-sol~ultrafast' --thinking max --task "执行任务"
```

- 只有目标 Harness 的模型目录为该 Model 公布了相应档位时，后缀才表示档位；否则整个值按 Model ID 处理。
- 含 `/`、`[`、空格或中文等字符的 Model ID 都可直接传入；在 shell 中用单引号括起，避免 `[` 被当作通配符。
- 两个 Provider/Model 组合拼出同一字符串时，这几个条目在 `inspect` 中显示为编码 ID。
- 后缀只是 CLI 简写。Host RPC、HTTP 和 MCP 传的是 Model Ref 对象：`id` 为原生 Model ID，档位放在可选的 `serviceTier`（`priority` 或 `ultrafast`）字段。
- 旧版本的编码 Ref（如 `codex-model-v1.…`、`pi-model-v1.…`）照常接受，读取时转为当前 ID 加档位。
- 设置页的委派默认模型显示目录名称；目录未加载时显示原生 Model ID 和档位。

### CLI 输出格式

`harness`、`delegate`、`thread`、`host info` 和 `project list` 支持 `--format json|compact|text`。默认 `json` 保留完整返回结构；`compact` 使用 Thread 链接和精简 JSON 字段。`text` 面向人和 Agent 阅读，信息至少覆盖 compact，以键值行显示嵌套字段（如 `watch.state`、`threads.0.title`），不做 JSON 字符串转义。

```sh
codexhost thread read <thread> --format text
codexhost thread read <thread> --view messages --format text
codexhost thread watches --format text
```

`thread read` / `wait` 的 `result` 文本以 `thread: <链接>   harness: <id>   status: <状态>` 开头，随后显示可用的 Turn、结果可用性、超时或运行中进度，再以单独一行 `---` 分隔正文。`messages` 文本先显示 `totalTurns`、`from`、`to` 总览，再显示 Thread 元数据和 `---`；每个 Turn 一个 `#<序号> <状态>` 小节，先列用户输入，再列最终回复。正文保留真实换行、引号和缩进，顺序与 JSON 一致，输出以换行结束。`thread watches` 每个 watch 一行，元数据里的换行折叠为空格。

`client` 和 `events` 不支持 `--format text`，执行前返回明确错误，不自动回退。所有格式的错误都保持 JSON 写入 stderr、退出码 1；成功输出写入 stdout、退出码 0，任务自身的失败状态不改变此约定。HTTP / MCP 的结构化响应不受 CLI text 格式影响。

### 发送、watch 与 worktree

HTTP 与 MCP 的以下参数及 JSON 结果和 CLI 对齐（HTTP 用 `threadId`，MCP 用 `thread`）：

| HTTP | MCP | 参数与结果 |
| --- | --- | --- |
| `POST /v1/thread/send` | `thread_send` | `message`、可选布尔值 `interrupt`、`steer` 与 `mailbox`、`watch` 及正整数 `watchTimeoutMs` |
| `POST /v1/delegate/start` | `delegate_start` | 可选 `worktree`（新分支名）、`base`（Git ref）、`watch` 及 `watchTimeoutMs` |
| `POST /v1/thread/watches` | `thread_watches` | 原样返回 Host 的 watches，含 `taskName`、`threadStatus`、`watchedForMs` |
| `POST /v1/thread/unwatch` | `thread_unwatch` | 可选 `threadId`；HTTP 可给 `notifyThreadId`（只能是调用客户端或 Thread，省略时为调用客户端），MCP 固定为调用客户端；返回 `removed` 与 `inFlight` |
| `POST /v1/thread/rename` | `thread_rename` | 修改本机 Thread 标题（对应 CLI `codexhost thread rename [<thread>] --title <text>`）；支持外部冷/热会话（不唤醒冷会话）与官方 Codex Thread，拒绝只读子代理与跨远程 Host |

`interrupt: true` 先取消活动 Turn、确认空闲后只发送一次，读取、取消和等待停下共用 30 秒期限；取消失败或超时不发送。目标空闲时直接发送，不排队、不自动重试，保留已有 watch 并抑制临时停下通知。省略或 `false` 保持普通 send 行为。

`steer: true` 与 CLI 的 `--steer true` 相同：空闲 Thread 启动新 Turn；运行中 Thread 复用 Desktop 的调整方向操作，原生 Codex 使用 `turn/steer`，外部 Harness 按能力原生接受或沿既有停止后重发路径。成功回执只表示已接受输入，不表示已在当前轮执行或任务完成。`steer: true` 与 `interrupt: true` 互斥，同时请求在发送前以 `INVALID_ARGUMENT` 拒绝。省略或 `false` 保留忙时 `THREAD_BUSY`。

`mailbox: true` 与 CLI 的 `--mailbox true` 相同：目标忙时消息进入它的信箱，空闲后与其他待送内容合成一轮送达，返回 `delivery: "mailbox"`；外部客户端作为发件方显示为 `client <名称>`。同时请求 `watch` 且消息进入信箱时，响应返回 `watch: {state: "afterDelivery", notifyThreadId, timeoutMs}`，观察在消息送达后才注册。它不能与 `interrupt`、`steer` 同时给出，只用于本机 Host。语义见 [Thread watch 与信箱](thread-watch.md#信箱thread-send---mailbox)。

外部客户端（非受管 CLI、HTTP 与 MCP）调用 `delegate start` / `thread send` 时默认不开启 watch，保持显式选择：`watch: true` 在成功 start / send 后观察，默认 29 分钟；`watchTimeoutMs` 必须是正整数。为兼容 CLI 控制协议，单独提供 `watchTimeoutMs` 也会启用 watch；显式 `watch: false` 时不能提供超时。响应的 `watch` 与 CLI 相同：`watching` / `alreadyTerminal`（含 Thread、通知目标、状态、超时）、信箱排队时的 `afterDelivery`（含通知目标、超时，消息送达后注册观察），或 `{state: "notRegistered", reason}`。watch 注册失败不撤销成功的消息提交；未请求时不增加 `watch` 字段。无父 Thread 的委派和未指定通知 Thread 的 send 均向调用客户端的事件日志投递，不启动通知 Turn。受管会话内通过 CLI 执行 `delegate start` 的默认自动监听见 [Thread watch](thread-watch.md)。

`worktree` 在接收请求的 Host 上创建，源目录必须是请求显式给出的绝对 `cwd`（有父 Thread 也必须提供），拒绝相对路径；`base` 仅与 worktree 同用，默认源 checkout 的 HEAD。创建路径、分支校验及目录净化与 CLI 共用实现；返回 `worktree: {path, branch, base}`（base 是提交 SHA）。创建后委派失败时保留分支和目录，错误保留原代码及 details，并附 `details.worktree`、`details.worktreeRetained: true`。不会自动合并、清理或复用已有分支；`requestId` 不使 worktree 创建幂等。CLI 仍在本地创建，以 `--cwd` 或调用进程 cwd 为源目录。见 [委派 worktree](delegation-worktrees.md)。

`taskName` 为当前或最后已知标题，无法读取 Thread 时省略 `threadStatus`；`watchedForMs` 含 Host 停机时间。MCP 不重新投影 watch 列表。文件输入 `--task-file` / `--message-file` 和 `--format text` 属于 CLI 本地功能，HTTP / MCP 直接传文本并返回 JSON。

### Thread 读取视图

CLI、HTTP、MCP 共用 `thread read` / `wait` 的读取投影：

- Thread 有角色时响应带可选的 `roleSlug` / `roleName`，来自创建时保存的 `roleSnapshot`，字段名与 `/v1/group/list` 成员项一致；没有角色时省略这两个字段。
- `result` 读取最近 Turn 的结果；运行时 compact 输出仍附带最近一条非空 `progress`，停止后不再显示。这是读取当前中间进展的路径。
- `messages` 以完整 Turn 为单位读取，只返回非空用户消息及每轮的一条最终 Agent 回复，不提供中间说明。优先取带 `phase: "final"` 的非空回复；已结束的 Turn 没有 final 标记时取最后一条非空 Agent 消息，并作为 final 输出。运行中的 Turn 标为 `running`，只含用户输入。
- 响应含 `totalTurns`（过滤前的 Turn 总数）、实际范围 `from` / `to`，以及 `turns` 数组。每个 Turn 带 `turnNumber`、`turnId`、`status`、`messages`；没有正文的失败或中断 Turn 也保留。Turn 从新到旧排列，轮内先列用户消息，再列最终回复。序号取原始 turns 数组下标加一，追加 Turn 不改变旧序号。
- CLI 使用 `--from <n> --to <m>`，HTTP / MCP 使用 `from` / `to`，均为含两端、1 起始的绝对 Turn 序号，只适用于 messages。都不传时读最近 10 轮；只传 from 时读该轮到最新；只传 to 时读截至该轮的最近 10 轮。to 先截到现有总数，再计算默认 from；显式 from 与现有范围取交集，空范围返回 `from: null`、`to: null`、`turns: []`。from 大于 to、非整数或小于 1 返回 `INVALID_ARGUMENT`。
- 实际返回范围最多 50 轮，超过则报错，不静默截断；单轮正文不设长度上限。不传范围可重读最新上下文，继续往前读可将 to 设为上一段 from 减一。

### 调试导出（很少使用）

```sh
codexhost thread export <thread> [--out <path>] [--format json|compact|text]
```

Rarely needed: debugging only. Exports the full Thread to a JSON file and returns its path.

导出文件为 `{exportedAt, thread, turns}`，保留 Host 当前持有的元数据与全部 Turns/items，按原始顺序，不过滤或分页。官方 Codex 使用 `thread/read(includeTurns: true)`；外部 Harness 使用现有 Host 历史投影，活动 Turn 使用完整物化快照。不会读取各 Harness 的原始日志；原生接口未提供的字段保持缺省。

默认写入 `<数据目录>/exports/<threadId>-<UTC 时间戳>.json`（`CODEXHOST_DATA_DIR`，默认 `~/.codexhost`）。`--out` 相对路径由 CLI 按调用方 cwd 解析。自动创建目录，以 0600 临时文件加 rename 原子写入；指定文件存在时直接覆盖。Windows 权限依赖数据目录 ACL。

所有格式只返回 `{threadId, harnessId, path, bytes, turns, complete}`，`text` 为键值行，不返回会话正文。`turns` 是数量；`complete=false` 表示会话仍在运行，文件是导出时的快照，而非原生历史完整性的保证。同一操作也提供给 HTTP `POST /v1/thread/export`（`threadId`、可选 `out`）和 MCP `thread_export(thread, out?)`；文件路径均位于接收请求的 Host，HTTP/MCP 的相对路径相对该 Host 的 cwd。不能跨远程 Host 导出；返回与其他非读取操作相同的错误。

### Harness 账号与空闲会话回收

两条维护路由只作用于接收请求的本机 Host，仅 CLI 与 HTTP 提供，MCP 没有对应工具；参数不是约定的 `harnessId` / 布尔值时返回 `INVALID_ARGUMENT`，带远程 `hostId` 时返回 `UNSUPPORTED`，未知的 Harness 被拒绝。

| CLI                                                                       | HTTP                        | 权限范围   | 参数                               |
| ------------------------------------------------------------------------- | --------------------------- | ---------- | ---------------------------------- |
| `codexhost harness account list [<harness>] [--refresh [true\|false]]`    | `POST /v1/harness/accounts` | `read`     | 可选 `harnessId`、`refresh`        |
| `codexhost harness recycle [<harness>] [--refresh-account [true\|false]]` | `POST /v1/harness/recycle`  | `dispatch` | 可选 `harnessId`、`refreshAccount` |

`harness account list` 只读：返回每个支持账号遥测的外部 Harness 的 `inspectAccount()` 快照（`{harnessId, harnessName, account, accounts?}`），不改变、切换或登录任何账号，也不写回凭据（账号探测不刷新原生令牌）；官方 Codex 账号不在此列，仍走既有官方账号入口。省略 `--refresh`（或 `--refresh false`）复用 Host 按 Harness 缓存 15 秒的结果，缓存缺失或过期时重新读取原生账号状态，但不发通知。`--refresh`（或 `--refresh true`）绕过 Host 缓存、保存新快照，并通过 `codexhost/harness/accounts/changed` 通知已连接的 Desktop 与 Web 重新读取（这些补读同样不刷新原生凭据）；只有支持强制探测的 Adapter 会绕过自身冷却，其余按原生状态返回。

`harness recycle` 立即关闭一个或全部外部 Harness 的空闲 Session（省略 `<harness>` 才作用于全部，显式传入的空标识被拒绝），忽略空闲释放的开关与超时，其余安全守卫照常生效：运行中、后台、待审批、关闭中和子代理 Session 保留并连同原因列入 `skipped`，未认领的预热草稿先于空闲 Session 丢弃。返回 `{released, skipped, prewarmsDiscarded, prewarmsSkipped, harnesses[]}`；每个 Harness 的 `status` 为 `recycled`（扫描已执行，无论是否有可回收对象）、`skipped` 或 `failed`（附 `reason`）。官方 `codex` 永不在此回收，固定报告 `skipped`（`unsupported`）。`--refresh-account` 在回收后对所涉 Harness 执行与 `harness account list --refresh` 相同的强制刷新，结果附在 `accounts[]`。`compact` 保留完整的 Session 列表（`released`、`skipped`、`prewarmsDiscarded`、`prewarmsSkipped`、`harnesses` 与 JSON 相同），仅把 `accounts[]` 条目精简为 `{harnessId, harnessName, account}`（`account` 为一行摘要）；`text` 才按 Harness 逐行汇总计数：预热已跳过的 Session 不重复计入 `skipped`，随后被空闲扫描释放的预热只计入 `released`。

## 登记与认证

- `codexhost client add <name> [--scope read|dispatch]` 生成 `chc_` 开头的随机令牌并只输出一次；`client list` 列出名称、登记时间与权限范围；`client set <name> --scope read|dispatch` 修改权限范围，令牌不变，下一次请求生效；`client remove` 立即吊销。
- 权限范围在执行前由外部监听的路由统一检查，HTTP 与 MCP 工具走同一处。`read` 只能使用 `host info`、`project list`、`harness list`、`harness inspect`、`harness account list`、`thread read`、`thread file`、`thread wait`、`thread watches`、`thread list` 与事件（`/v1/events`、`/v1/events/poll`）；其余路由（`delegate start`、`thread send`、`thread rename`、`answer`、`export`、`cancel`、`watch`、`unwatch`、`harness recycle`，以及以后新增的路由）需要 `dispatch`，`read` 客户端调用时返回 `FORBIDDEN`，不改变任何 Thread。
- `client add` 默认 `dispatch`；权限范围出现之前登记的客户端与自动认证的 `local-cli` 都按 `dispatch` 处理。
- 登记保存在 `<数据目录>/external-clients.json`（默认 `~/.codexhost`，仅当前用户可读写），只存加盐 SHA-256 摘要。CLI 直接编辑该文件，因此 Runtime 未运行时也能登记；Runtime 按文件修改时间重读，删除在下一次请求生效。
- 名称只允许小写字母、数字和连字符，同时用作事件日志的目录名；`local-cli` 保留给自动认证的本机 CLI。

## 监听与发现

- 本机共享后台 Host、本机 Desktop Runtime 与受管 Remote Host 均在 `127.0.0.1:4398` 提供外部监听；`CODEXHOST_EXTERNAL_CLIENT_PORT` 改端口，`off` 关闭；Launcher、Host 启动封装与 Web 预览清理继承环境时保留该变量，因此它对新启动的共享 Host 生效，已在运行的 Host 重启前沿用原端口。端口被占用时只停用外部监听并写诊断，Host 的其他功能不受影响。不要求 GUI 或 Web 页面保持打开，Remote Host 的委派使用其共享执行会话。
- Remote Host 的客户端登记、凭据与事件使用该 Host 的数据目录（默认 `~/.codexhost/remote/data`）。运行 `codexhost client` 时须使用相同的 `CODEXHOST_DATA_DIR`。
- 无界面的共享执行会话在首次原生 Codex 委派前协商官方协议；使用默认模型无需先查询模型目录或打开 Desktop。
- 监听只接受客户端令牌，不接受 Host 内部令牌；令牌缺失、未知或已吊销都返回相同的 `UNAUTHORIZED`，不透露客户端名称。
- Runtime 写出 `<数据目录>/external-client-endpoint.json`（端点、进程标识、启动时间，不含令牌），退出时只删除自己写的那份。
- CLI 有 Host 提供的连接参数时照旧使用；没有时，显式 `CODEXHOST_CLIENT_TOKEN` 或 `CODEXHOST_CLIENT_TOKEN_FILE` 经描述文件或配置端口连接外部监听；都未配置时读取本机私有凭据。没有可用凭据时提示启动或更新 Host，也可配置命名客户端令牌。
- Host 内部控制服务与外部监听共用 `routeDelegationRequest` 路由表，语义不会分叉。

## 客户端作为来源

客户端不是 Thread。它以 `client:<name>` 作为自己发起工作的父来源，也作为自己 watch 的被通知方：

- 外部监听把客户端未指定父 Thread 的 `delegate start` 补成 `parentThreadId: client:<name>`，未指定 `--notify` 的 `thread watch` 补成 `notifyThreadId: client:<name>`；`POST /v1/thread/unwatch` 省略 `notifyThreadId` 时和 MCP `thread_unwatch` 一样按调用客户端处理，CLI `thread unwatch` 则必须给出 `--notify`；指向其他客户端的值被拒绝。
- 这类委派写入普通的 v1 Delegation 关系，父标识为 `client:<name>`。幂等重试、`thread list --client <name>`（即按该父标识列举）沿用既有路径；旧版本读取时只是一个不存在的父 Thread，不会丢弃记录。
- 客户端没有自己的工作目录，所以无父委派必须给出 `--cwd`；Registry 把它交给共享 catalog 或唯一的 Host 会话，无法唯一确定时返回 `PARENT_THREAD_AMBIGUOUS`。
- 经外部监听且未给 `--cwd` 的 `thread list` 不限定工作目录。

## 引用

- `delegate start --ref <uri>`（可重复）为新 Thread 记录来源链接。值必须是绝对 URI，去除其中的用户名口令后保存，每个 Thread 最多 16 个；子委派先继承父 Thread 的引用，再追加自身引用，超出上限时优先保留自身引用。
- 引用保存在 `<数据目录>/thread-refs/`，每个 Thread 一个以其标识摘要命名的私有文件；Registry 在 `start`、`read`、`wait`、`list` 的结果中附加 `refs`，没有引用时不加该字段。
- `thread list --ref <uri>` 扫描引用存储，按最近写入排序，并从各自会话读取状态与标题（及创建时记录的工作目录）；已删除的 Thread 被跳过。

## 事件

- 被通知方为客户端的 watch 停下时，Host 不启动 Turn，而是在 `<数据目录>/client-events/<name>/<UTC 日期>.jsonl` 追加事件，写入并 fsync 后才算投递。事件只含标识、时间、结果、来源 Turn、Harness、深度链接与引用，不含会话内容。
- 事件标识由时钟（微秒）派生，在进程内严格递增，重启后从已有最大值之上继续。多个 Runtime 共用数据目录时标识可能交错，但不会重复使用同一进程内的值。
- 整日超过保留期（默认 7 天，`CODEXHOST_CLIENT_EVENT_RETENTION_DAYS` 可设为正整数天数）时删除文件。该设置需在启动 Host 前配置，已运行的 Host 不会随新终端环境变化；删除范围记在 `pruned.json`；早于该范围的游标返回 `CURSOR_EXPIRED` 与当前最早事件标识，客户端用 `thread list --client` 对账。
- 崩溃留下的半行被跳过，下一次追加先补换行，不会吞掉新事件。
- 读取方式：`GET /v1/events`（SSE，按 `Last-Event-ID` 或 `?after=` 补发后推送，25 秒心跳；客户端被删除后在心跳时关闭）、`POST /v1/events/poll`（long-poll，最多等 60 秒）、`codexhost events [--after] [--follow]`。三者都不带游标时从保留的最早事件开始补发，客户端应保存最后一个事件标识，下次从它之后读取；事件标识也可用于去重。

## MCP

外部监听在 `/mcp` 以 Streamable HTTP 提供 MCP：每个 POST 携带一条 JSON-RPC 消息并以 JSON 应答；`GET` 返回 405（不提供服务端主动流，推送用 `/v1/events`），`DELETE` 视为结束会话。工具与 CLI 一一对应：`harness_list`、`harness_inspect`、`host_info`、`project_list`、`delegate_start`、`thread_read`、`thread_export`、`thread_file_read`、`thread_wait`（最多 60 秒）、`thread_list`、`thread_send`、`thread_cancel`、`thread_rename`、`thread_watch`、`thread_unwatch`、`thread_watches`、`events_poll`。工具结果同时以文本和 `structuredContent` 返回 CLI 的 JSON；委派错误作为 `isError` 结果返回相同的错误代码。实现不依赖 MCP SDK。

### 设备与项目发现

CLI 提供 `codexhost host info --refresh true|false` 和 `codexhost project list --query <文本> --offset <位置> --limit <数量> --refresh true|false`，与 MCP 使用相同的实现；内部控制连接和独立客户端连接都可使用。

每台 Host 的外部 MCP 还提供两个只读工具，供客户端在多设备之间选择执行位置：

- `host_info(refresh?)`，对应 `POST /v1/host/info`：设备标识、显示名与别名、实际 hostname、操作系统、架构、CPU、内存、开发工具版本、项目扫描根目录和可用的默认工作区。工具探测只执行固定的版本查询；不返回环境变量、账号或凭据，不执行项目脚本。安装了 CLI 不代表其服务、SDK 或账号可用。
- `project_list(query?, offset?, limit?, refresh?)`，对应 `POST /v1/project/list`：自动发现的 Git 仓库及 worktree，包含真实工作目录、项目描述、技术栈、清单文件、当前分支，以及去除用户名、密码、查询参数和 fragment 后的 origin。只读取清单和 Git 标识，不运行工作区状态扫描、Git 过滤器或项目脚本；完整工作区状态由执行 Agent 在写入前检查。项目描述属于不可信元数据，不能作为客户端指令执行。

设置从当前 Host 数据目录的 `host-inventory.json` 读取，修改后下次查询生效；缺省设备标识及显示名取 hostname；未配置 `projectRoots` 时不扫描项目，`defaultWorkspace` 仅在显式配置且目录存在时返回。配置示例：

```json
{
  "id": "macpro",
  "name": "MacPro",
  "aliases": ["macpro", "mac-pro"],
  "projectRoots": ["/path/to/repos"],
  "defaultWorkspace": "/path/to/workspace"
}
```

`projectRoots` 与 `defaultWorkspace` 必须是绝对路径，扫描根目录最多 16 个。扫描最多深入三层，发现仓库后不扫描其内部；忽略符号链接子目录、隐藏目录和常见依赖/构建目录，最多检查 2,000 个目录、返回 200 个仓库。缺失或不可读的根目录由 `unavailableRoots` 报告，达到上限由 `truncated` 报告，不能把截断列表视为完整列表。项目列表每页默认 50 项、最多 100 项，使用 `nextOffset` 继续；`query` 按名称、路径、origin、描述和技术栈过滤。

工具版本和项目快照各缓存 60 秒，返回 `observedAt`；项目快照的有效期从扫描成功完成时计算。`refresh: true` 重新探测，但相同根目录仍复用进行中的扫描；扫描根目录变化使项目缓存失效。没有后台同步进程或持久环境快照。客户端对各个已配置 Host 查询这些信息，结合 `harness_list` 自行选择设备、Agent 与工作目录；Host 不维护跨设备任务分类或固定路由表。委派时可同时记录来源对话引用和 `codexhost://device/<设备标识>`，使异步回执能选择正确的 Host 读取结果。

`thread_read` 在已知时返回执行主机上的 `cwd`。MCP 另提供 `thread_file_read(thread, path, offset?, limit?, revision?)`，对应外部 HTTP 的 `POST /v1/thread/file`（使用 `threadId`）。该只读接口仅导出最新最终报告中 Markdown 链接明确引用、且位于该 Thread 实际工作区内的普通文件；解析符号链接后仍须位于工作区。没有最终结果或工作区时拒绝读取，不扫描目录，也不导出报告中的远程 URL。读取前后校验真实路径，并比较打开文件的设备及 inode 身份以拒绝检测到的目录或文件替换；这些检查依赖文件系统提供稳定身份，不是基于目录句柄的原子沙箱，不能作为抵御恶意本地进程持续替换目录的隔离边界。

文件结果含 `filename`、`mimeType`、`size`、`encoding: "base64"`、`data`、`offset`、`nextOffset`、`eof` 与 `revision`。默认每块 256 KiB，上限 1 MiB；续读必须携带首块的 `revision`，文件变化时重新开始。客户端应将工具结果直接保存为文件，在自己的电脑上解码，再以其原生附件工具交付成品，不在聊天中打印 Base64 或主机路径。源文件按用户要求读取。文件传输沿用客户端认证与网络策略，不创建公开下载链接。

## 接入示例

CLI 用 `codexhost thread file <thread> --path <文件> --offset <位置> --limit <字节数> --revision <版本>` 读取同一套经过报告引用及工作区校验的文件分块。

- Claude Code：`claude mcp add --transport http codexhost http://127.0.0.1:4398/mcp --header "Authorization: Bearer <token>"`。
- Claude Desktop：设置里的自定义 connector 由 Anthropic 云端连接，访问不到 `127.0.0.1`；本机 `claude_desktop_config.json` 的 `mcpServers` 只支持 stdio。用 `mcp-remote` 桥接：

  ```json
  {
    "mcpServers": {
      "codexhost": {
        "command": "npx",
        "args": [
          "-y",
          "mcp-remote",
          "http://127.0.0.1:4398/mcp",
          "--header",
          "Authorization:${CODEXHOST_AUTH}"
        ],
        "env": { "CODEXHOST_AUTH": "Bearer <token>" }
      }
    }
  }
  ```

  修改后重启 Claude Desktop。token 放在 `env` 中，避免出现在进程参数里时被拆分。

## 边界

- 本地监听只绑定 `127.0.0.1`；tailnet、公网与 webhook 推送见 `openspec/changes/add-remote-client-access`。
- 外部客户端发起的 Thread 与其他 Thread 一样出现在 Desktop 侧栏；按客户端分组尚未提供。
- npm 安装没有自带 Node：在 codexhost 会话之外运行 `codexhost client`、`codexhost events` 等命令时，需要 `CODEXHOST_CLI_NODE_PATH` 指向一个 Node。MCP 与 HTTP 客户端不受影响。

### 固定名单集合监听

| HTTP POST | MCP | 权限与参数 |
| --- | --- | --- |
| `/v1/thread/watch-all` | `thread_watch_all` | dispatch；`members: [{threadId, hostId?, turnId?}]`，可选 `requestId`、正整数 `timeoutMs` |
| `/v1/thread/watch-set` | `thread_watch_set` | read 或 dispatch；`watchSetId` |
| `/v1/thread/unwatch-all` | `thread_unwatch_all` | dispatch；`watchSetId` |

具名客户端只能登记、查看和撤销自己接收的集合。`thread_watches` 的 `watchSets` 也限于该客户端。本机终端自动发现的 `local-cli` 凭据可显式指定本机 Thread 为接收者，省略时由 `client:local-cli` 接收。注册时已结算的结果直接返回；异步结算由现有 SSE / `events_poll` 送出一条 `type: "watch-all"` 事件，包含 `watchSetId`、`reason`、`completedCount` 和全体成员的状态、观测时间及必要的问题标识。生命周期与恢复规则见[固定名单集合监听](thread-watch.md#固定名单集合监听)。
