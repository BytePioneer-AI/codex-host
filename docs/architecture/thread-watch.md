# Thread watch 与信箱：等 Thread 空闲后送达的通知和消息

`codexhost thread watch` 让一个 Thread 在另一个 Thread **停下（不再运行）或等待回答问题**时收到一次通知。调用方注册后立即返回，可以继续工作或结束自己的 Turn，不需要等待或轮询。

`codexhost thread send --mailbox true` 复用同一套送达：收件 Thread 忙时消息留在它的信箱，空闲后与其他待送内容合成一轮送达，见[信箱](#信箱thread-send---mailbox)。

在受管会话内通过 CLI 执行 `delegate start` 时，默认自动开启单路监听（可显式传 `--watch false` 关闭，例如并发派发多路后配合 `thread watch-all` 统一等待）；非受管外部终端/脚本、外部 HTTP/MCP 客户端以及 `thread send` 和单独的 `thread watch` 仍为显式选择，未开启时 Host 不会主动向任何 Thread 提交输入。同一变更中的忙碌判断修正（见“实现与边界”）不依赖 watch，也作用于普通的 `thread read`、`wait`、`send`。

## 模型

- 只有两个 Thread：被观察的 Thread 和被通知的 Thread。与委派的父子关系无关，任意两个不同的 Thread 都可以。
- 一次性。被观察 Thread 停下、出现未跳过的待答题，或 watch 到期，哪个先到就通知一次，随后 watch 消失。换了一个仍在运行的 Turn 不会通知。`thread unwatch` 在不停下被观察 Thread 的情况下删除 watch（见[摘除](#摘除thread-unwatch)）；主动 `thread cancel` 成功接受取消请求时，会删除被取消 Thread 上的全部 watch（含内存和存盘记录），不再投递其通知。取消失败或返回 `cancelled=false` 时保留 watch；想继续等就再注册一次。
- 每次注册各自兑现。同一对 Thread 重复注册时，若复用仍在观察中的 watch，则沿用原期限，将新传入的跳过列表与已有列表合并去重。该 watch 已停下、通知仍在待送达时再次注册（例如 Thread 又开始了新一轮），会新建一个 watch 观察下一次停下，旧通知照常送达。
- 通知只报告执行状态：Thread 链接和结果，不注明 Turn；同一 Thread 不同轮次的结果以 `thread read` 读到的为准。通知不包含会话正文或摘要，也不代表工作被验收。接收方应自行 `thread read`。

## 通知格式

格式由 `packages/shared-contracts/src/thread-watch-notice.ts` 定义，Host 生成、Web 解析都使用它。首行是固定的英文提示 `[codexhost thread watch] Read each Thread's result, then continue your task:`，随后每个 Thread 一行 Markdown 链接：

通知的作用是唤醒被通知 Thread 的 Agent 继续完成原来的任务。结果已写在每行，首行不再复述状态，只要求先读取实际结果、再继续，以免 Agent 仅凭状态汇报完成，或收到通知后停在原地。

```text
- [<会话标题>](thread://<id>): <结果>. <可选说明>
- [<会话标题>](thread://<id>?hostId=<encoded-host-id>): <结果>. <可选说明>
```

- 链接标签使用观察期间读到的 Thread 标题；从未读到标题时使用 Thread ID。跨机监听配对 Peer（`remote-peer:<id>`）时链接自动带上 `?hostId=<encoded-host-id>`，Web 通知卡片按该 `hostId` 解析远端会话标题/图标并直达对应远端会话；本机监听保持无 query 的 `thread://<id>`。生成通知时，首个 `·` 后的整个后缀超过 20 个 Unicode 字符则保留前 20 个并加 `…`，短后缀及无分隔符的标题不变。该规则也适用于恢复后待投递的历史 watch，只改变通知字符串，不回写 Thread 标题或 watch 中持久化的完整标题。新委派的标题只有子任务名，见 [委派命名](delegation-titles.md)。Web 通知卡片仍优先显示目录中的当前标题，未载入目录时显示通知标签。
- `needsInput` 说明给出 `thread read`、`thread answer` 和重新注册单路 watch 的命令。跨机命令使用 `thread://<id>?hostId=...` 引用或 `--host`。`timedOut` 提示重新注册，`unreadable` 附读取错误（本机 60 秒、远端 Peer 90 秒），`notFound` 说明 Thread 已不存在，重启导致的 `interrupted` 附重启说明。
- 链接使用 Desktop 原生的会话引用形式 `[标题](thread://<id>)`，Desktop 将其显示为会话引用标签。链接不能带 title 属性（`[标题](thread://<id> "…")`），也不能用普通的 `codex://threads/<id>`，否则 Desktop 用户消息按原文显示。`codexhost thread read` 同样接受该形式。
- 同一份原文给模型阅读，Web 解析后显示为通知卡片（见 [独立 Web](../product/standalone-web.md)）。不符合格式的文字（包括旧格式的历史通知）按普通用户消息显示。

入口：

| 命令 | 用途 |
| --- | --- |
| `thread watch <thread> [--host <hostId>] [--notify <thread>] [--timeout-ms <n>] [--skip-question <interactionId>]...` | 观察一个本机或配对 `remote-peer:<id>` 上的已有 Thread，可重复指定要跳过的待答题 |
| `delegate start ... [--host <hostId>] [--watch true\|false]` | 创建委派（本机或配对 Peer）；受管会话内默认自动观察并通知本机解析出的发起方（可传 `--watch false` 关闭），非受管外部 CLI/脚本默认不观察，传 `--watch true` 后观察 |
| `thread send <thread> ... [--host <hostId>] --watch true` | 成功发送新消息（本机或配对 Peer）后观察，通知本机解析出的调用方或外部客户端 |
| `thread watches` | 列出尚未送达的 watch（远端条目带 `hostId` 与 `thread://<id>?hostId=...` 链接） |
| `thread unwatch --notify <thread> [<thread>]` | 删除通知某个 Thread 的 watch，被观察 Thread 继续运行 |

`thread watches`、HTTP `/v1/thread/watches` 和 MCP `thread_watches` 共用 Host 查询方法，不做字段裁剪。JSON / compact 条目在原有字段外提供 `taskName`（当前标题；无法读取时使用登记或观察时保存的标题）、`threadStatus`（查询时读取的 Thread 当前状态，读取失败时省略）、`watchedForMs`（自登记以来的毫秒数，包含 Host 停机时间，不因重复登记重置）。Thread 当前状态与 watch 的 `state` / 已观察到的 `outcome` 不同：通知待送达时 Thread 可能已启动新 Turn。查询只读取信息，不推进观察或投递；同一被观察 Thread 在一次查询中只读一次。无法读取某个 Thread 不会让其 watch 从列表消失。`--format text` 每个 watch 一行，保留 compact 信息。

外部 HTTP `/v1/thread/watch` 和 MCP `thread_watch` 使用字符串数组 `skipQuestions` 指定要跳过的 `interactionId`。

watch 首次持久化失败时不保留内存注册，`thread watch` 返回错误，调用方可稍后重试。`delegate start`（开启监听时）与 `thread send --watch true` 都先提交消息；watch 注册失败不会让已经成功的提交变成失败，而是在返回的 `watch` 字段里报告 `notRegistered` 和原因（此外当 Runtime 未启用 watch 能力时，`delegate start` 也会正常完成委派并报告 `notRegistered`，而显式 `thread send --watch true` 仍直接返回错误）。两者沿用相同的 JSON / compact watch 字段形态；未开启 watch 时不增加字段。`--watch-timeout-ms` 需要 watch 处于开启状态（`delegate start` 在受管会话默认开启或显式 `--watch true`；`thread send` 需显式 `--watch true`），默认 29 分钟。

外部 HTTP `/v1/delegate/start`、`/v1/thread/send` 与 MCP `delegate_start`、`thread_send` 默认不开启 watch，保持显式选择：接受 `watch: true` 和可选正整数 `watchTimeoutMs`，默认同为 29 分钟，返回相同 `watch` 字段。为兼容 CLI 控制协议，仅提供 `watchTimeoutMs` 也会注册 watch；显式 `watch: false` 不能同时提供超时。外部客户端未指定通知 Thread 时以自身事件日志为通知目标。`thread_send` / `/v1/thread/send` 还接受布尔值 `interrupt` 与 `steer`：`interrupt` 先停再发、保留现有 watch，语义与 CLI 一致；`steer` 与 CLI 的 `--steer true` 相同，`steer: true` 与 `interrupt: true` 互斥，同时请求在发送前以 `INVALID_ARGUMENT` 拒绝。

### CLI 长文本输入

`delegate start` 可用 `--task-file <path>` 代替 `--task`；`thread send` 可用 `--message-file <path>` 代替 `--message`。每组参数互斥，即使显式的文本参数为空也不能同时使用。文件路径相对调用方工作目录解析，`-` 表示标准输入。读取 UTF-8 原文，不转义、不展开变量或模板；仅移除一个结尾 LF 或 CRLF，保留其他换行及空白。每份输入在去除结尾换行前最多 262144 字节（256 KiB），空白内容、读取失败或超限均返回 `INVALID_ARGUMENT`，不提交消息。直接连接终端的 stdin 立即拒绝，不等待键盘输入；使用带引号的 heredoc 可避免 shell 展开：

```sh
codexhost delegate start --harness pi --task-file - --watch true <<'EOF'
保留 "引号"、'单引号'、`反引号`、$变量 和换行。
EOF

codexhost thread send <thread> --message-file - --interrupt --watch true <<'EOF'
请调整方向：保留 ${literal}，不要执行 $(shell)。
EOF
```

原有 `--task` / `--message` 的文本处理及默认行为不变。

## 结果

| 结果                                   | 含义                                                         |
| -------------------------------------- | ------------------------------------------------------------ |
| `completed` / `failed` / `interrupted` | Thread 停下时的终态                                          |
| `needsInput`                           | Thread 尚非终态且有未跳过的待答题，通知给出问题请求 ID 与 Turn |
| `timedOut`                             | 到期时 Thread 仍未停下；也覆盖 Harness 停止但没有报告的情况  |
| `unreadable`                           | 连续 60 秒（远端 Peer 为 90 秒）读取失败，状态未知           |
| `notFound`                             | Thread 已不存在                                              |

默认观察 29 分钟，`--timeout-ms` 可调整；到期报告 `timedOut`，需要继续等待时再注册一次。

注册和轮询都优先判断终态。已是终态时返回 `alreadyTerminal` 或报告终态结果。非终态 Thread 若有任何未跳过的待答题，注册时返回 `alreadyNeedsInput` 和 `pendingQuestions`，观察时报告 `needsInput`。这两种即时返回都不新建 watch。返回 `alreadyNeedsInput` 时，Host 只移除同一对 Thread 中会重复报告当前待答题的 watch，已跳过全部当前待答题的 watch 继续观察。

单路 `thread watch` 可重复传入 `--skip-question <interactionId>`。当前待答题都在列表中时，可在用户回答前注册，等待终态、列表外的问题或到期。注册成功时，若实际生效的跳过列表非空，响应会带上 `skipQuestions`，新建和复用的 watch 都适用。跳过列表随 watch 保存在本机，重启恢复或改绑接收方时继续使用。配对 Peer 的题目由本机按同一规则判断。`thread watch-all` 结算为待答时，也可以对该成员重新注册单路 watch。

问题请求本身来自结构化原生请求，读取与回答方式见[委派问题交互](delegation-questions.md)；题目不改变 Thread 的实际执行状态。异步题可以在 Thread 空闲时仍待答；此时终态优先，调用方应在收到终态通知或 `alreadyTerminal` 后 read，查看并处理仍未答的题目。

## 送达

- 通知通过普通的 `send` 在被通知 Thread 中启动一个新 Turn，外部 Harness 与原生 Codex 使用同一路径；不做同轮注入。
- 原生 Codex 的读取与恢复都返回同一 Thread 的 `systemError` 时，若最新 Turn 明确因 `serverOverloaded` 失败，且没有正在执行或等待启动的 Turn，允许显式 `thread send` 开启新一轮。此例外不适用于 `--steer`、watch 和信箱的自动投递，也不根据 HTTP 529 或报错文案推断过载。
- 被通知 Thread 正忙时通知保持待送达并重试，最长 6 小时。`THREAD_BUSY` 从不被当作已送达；不带 `--mailbox true` 的 `thread send` 仍不保留消息。外部 Thread 的 Desktop/Web 跟进队列不为空时也算忙，通知等队列清空后再送（见[外部 Thread 跟进消息队列](external-thread-queue.md)）。
- 投递失败只有在调用链能证明没有启动 Turn 时才重试：
  - `THREAD_BUSY`（启动前判定），或错误带 `notStarted`（例如原生 Codex 的 resume 校验失败，或 `turn/start` 明确返回错误）：保持待送达并重试；
  - 被通知 Thread 不存在或只读：立即标记 `undeliverable`；
  - 其他失败都视为结果未知，包括 Harness 启动确认超时后包装成的 `DELEGATION_FAILED`：原生可能已经启动了 Turn，为避免重复唤醒不再重试，标记 `undeliverable` 并在原因中说明。
- 每次投递将同一个被通知 Thread 当前所有待送达通知合并为一条消息，包括此前轮询积累的通知和信箱消息，只启动一个 Turn。
- 被通知 Thread 不存在、只读，或超过 6 小时仍无法送达时，watch 标记为 `undeliverable` 并保留原因，可由 `thread watches` 查看；最多保留最近 50 条无法送达记录。

## 用户何时收到轮次通知

Host 发出 `turn/completed` 时先应用群聊规则。普通对话按当时的 watch 和信箱状态决定是否通知。事件携带本轮的 ID 和状态，即使读取快照时已有后续回复，通知仍对应原来那一轮。

- 一条有效的 watch 把结果交给本机另一个 Thread 时，被观察 Thread 的这轮成功或失败都不弹通知。以本机 Thread 为接收者的 watch-all 对每个被观察成员应用同一规则，绑定了 Turn 的成员只匹配指定轮次。watch 先于完成事件送达时，Host 按 Thread、Turn 和终态匹配这次结果，后续未被观察的轮次照常通知。通知对象是外部客户端（`client:<name>`）或远程 Peer 来源（`peer:…`）的订阅，不屏蔽被观察 Thread 的通知。
- 接收 Thread 成功结束一轮时，如果仍在等被观察的 Thread 停下或提出问题，或信箱里还有消息、还有订阅通知待投递，就跳过这条“已回复”。待答问题的通知送达后，这条一次性 watch 就结束。所有等待和投递都结束后，接收 Thread 的最后一次回复照常通知。等待下游不会屏蔽接收 Thread 自己的“运行失败”。如果它的失败也会唤醒上游 Thread，则适用上一条。
- 待授权和待回答仍按原规则通知。原生桌面壳、Web 在线通知、Web Push 和使用该管线的安卓客户端共用 Host 的判定。配对 Peer 由产生事件的 Host 标记，客户端无需查询 watch。

Host 保存投递状态后，复核每条订阅的接收方和可投递状态。保存期间仍可重绑订阅，实际调用发送接口时才算在途。接收方可能仍在运行，`send` 可以返回 `THREAD_BUSY`。保存或发送期间，接收方的“已回复”暂缓。发送成功后，Host 用 `send` 返回的 Turn ID 核对本次发送期间暂缓的提醒。ID 相符且接收方此时没有其他等待项时，Host 补发这轮提醒。接收方原来那一轮保持静默。投递清理之后才结束的轮次照常判定。

发送被拒、还会重试时，Host 丢弃本次尝试暂缓的接收方提醒，继续保留被观察方的补发记录。若确定永久送不到，接收方没有其他等待项时可补发其暂缓的提醒。发送结果未知时，本次投递不补发接收方提醒。如果另一个 Thread 也在观察接收方的这一轮，上游 watch 仍按自己的投递结果决定是否补发。

接收方已删除、只读，或六小时投递窗口届满且确定没有启动接收方轮次时，Host 补发被这次订阅实际屏蔽的被观察方轮次提醒。多个订阅观察同一轮时，只要其中一个已送达或投递结果未知，就不补发该轮提醒。结果未知的发送也不重试。补发沿用原轮次的通知去重键，不会再次触发轮次结束事件。

Host 在当前进程内最多保留 512 条订阅与轮次通知的对应记录。容量已满时，新轮次的通知直接发出。

## 与 Stop 的关系

- Desktop / Web 的 Stop 被观察的 Thread，Thread 停下，watch 以 `interrupted` 通知一次。“调整方向”的停止后重发不算停下，不会通知。主动 `thread cancel` 则移除被观察 Thread 的 watch；自然完成、失败或 Host 重启等外部中断仍照常通知。
- `thread send --interrupt` 始终采用先停再发，不做原生同轮插入：目标忙时取消当前 Turn，确认 Thread 已停下后只发送一次；目标空闲时直接发送。读取、取消和等待停下合计最多 30 秒，取消拒绝、失败或超时都不发送新消息。它直接使用所属会话的取消接口，不经过会删除 watch 的主动 cancel 入口；从取消到新消息提交结束，暂停该 Thread 的 watch 观察和通知投递，丢弃跨越这段操作的在途观察结果，保留原有注册及期限。成功重发不产生临时 `interrupted` 通知；失败后恢复观察，实际终态仍可通知。已发起的投递不能撤回。与其他提交竞争时仍可能返回 `THREAD_BUSY`，不自动重试或排队。
- 用户 Stop 被通知 Thread 的当前 Turn，不会取消观察其他 Thread 的 watch：该 Thread 空闲后，到期的通知仍会启动一个新 Turn。
- 与 [调整方向](external-thread-steering.md) 的“失败不自动重试或偷偷排队”并不冲突：待送达的内容只来自显式注册的 watch 和显式 `--mailbox true` 的发送，普通消息的语义不变。

## 信箱（thread send --mailbox）

`thread send --mailbox true`（HTTP/MCP `mailbox: true`）给忙碌的 Thread 发消息时不返回 `THREAD_BUSY`，也不打断它：

- 收件 Thread 空闲、信箱里没有等它的内容、也没有待投递的 watch 通知、也不在 `--interrupt` 停止再发的过程中时，直接发送，与普通 `thread send` 相同，返回 `delivery: "started"`。
- 否则消息进入信箱，返回 `delivery: "mailbox"` 和收件 Thread 当时的状态。信箱里已有内容时新消息排在后面，即使收件 Thread 此刻空闲，保证先后顺序。
- 收件 Thread 空闲（外部 Thread 还要求 Desktop/Web 跟进队列为空）后，信箱里的消息按发出先后，连同同时到期的 watch 通知合成一轮送达，只启动一个 Turn。被 `--interrupt` 停止再发期间不投递。
- 送达的文字以 `[codexhost mailbox] Messages sent to you while you were busy, oldest first:` 开头，每条前写明发件方和发出多久：发件方是 Thread 时为它的会话引用（标题读不到时用 ID），外部客户端为 `client <名称>`，无法识别时为 `an unidentified sender`。发件方取 Host 验证过的调用身份，其次是 CLI 的 `CODEXHOST_THREAD_ID` / `CODEX_THREAD_ID`，只用于显示，不参与授权。watch 通知部分保持原格式，接在最后；含信箱消息的一轮在 Web 中按普通用户消息显示，不折叠成通知卡片。
- `--watch true` 搭配信箱时，观察的是处理这条消息的那一轮，而不是收件 Thread 当时正在跑的那一轮。直接发送时返回 `watch: { state: "watching" }`；消息进入信箱时返回 `watch: { state: "afterDelivery" }`，观察请求随消息存盘。两种情况都在发送成功后立即登记，不先读取状态，所以那一轮即使在第一次观察前就已结束，也会按它的结果通知；若那时收件 Thread 已开始另一轮，则在那一轮停下时通知。通知目标在发送前按 `thread watch` 的规则检查，不合格时消息照常发送，`watch` 为 `notRegistered` 并给出原因。
- 在发送失败的情况中，只有 `THREAD_BUSY` 会把消息留进信箱；其他发送失败（Thread 不存在、只读等）照常返回给发件方。
- 投递规则与 watch 通知相同：最长等 6 小时（发送前若已超过 6 小时投递窗口，直接标记 `undeliverable` 而不继续发送），送达结果未知时不重发并标记 `undeliverable`，Host 重启后继续投递（可能重复一次）。等待中和无法送达的消息出现在 `thread watches` 中，带 `message` 和 `from`；此时 `threadId` 与 `notifyThreadId` 都是收件 Thread。
- 单个收件 Thread 的待送达信箱最多保留 50 条消息、正文 UTF-8 总大小不超过 256 KiB；超限时返回 `MAILBOX_FULL` 且不写入新消息。
- 主动 `thread cancel` 收件 Thread 不会删除别人发给它的信箱消息。用户在跟进队列为空时 Stop 收件 Thread，它空闲后信箱照常送达。
- `--mailbox true` 不能与 `--steer`、`--interrupt` 同时给出。信箱仅用于本机 Host：带 `--host` 时 CLI 拒绝，控制接口拒绝远端目标；观察请求只能由本机控制接口给出，通知目标按 `thread send --watch true` 的规则确定，配对 Peer 无法替接收 Host 上的 Thread 指定通知目标。

## 摘除（thread unwatch）

换主控或主控退役时，前任派出的子会话常常要继续运行、改由接任者跟进；只要通知前任的 watch 还在，子会话一停就会给前任启动一轮。`thread unwatch --notify <前任>` 删除所有通知前任的 watch，不影响被观察 Thread 本身：

- 状态为 `watching`、`pendingDelivery`（已观察到结果、等前任空闲）和 `undeliverable` 的都删除。再给出被观察 Thread 时只删这一对。
- 别人发给前任的信箱消息保留，与 `thread cancel` 的规则相同。前任自己用 `--mailbox --watch true` 发出、尚未送达的消息（包括正在发送的）照常送达，只去掉送达后通知前任的那项登记，结果中记为 `afterDelivery`。
- 已开始发送的通知撤不回，列在 `inFlight` 中，按原规则送达后清理。
- 普通 watch 摘除后立即停止投递，落盘失败时恢复原状并报错。信箱消息在清除后续登记成功落盘后才更新内存，已送达的收据随后清理。
- `--notify` 必须写明，CLI 不用调用方补全，防止接任者误删自己的 watch。外部客户端通过 HTTP 省略 `notifyThreadId` 时删除通知自己的 watch，MCP `thread_unwatch` 只删除通知调用客户端的 watch。

手动更换通知对象时可先 `thread unwatch --notify <前任>`，再按需取消前任，最后对接手的每个子会话 `thread watch <子会话> --notify <接任者>` 并检查每次返回值：`alreadyTerminal` 先读取并处理结果，`alreadyNeedsInput` 先处理待回答问题（这两种情况都不会注册 watch，也不会再发通知）。

## 交接承接

[跨 Harness 上下文交接](cross-harness-handoff.md#活跃-watch-承接) 显式开启 `rebindWatches` 后，按订阅原 ID 和通知对象做条件更新：

| 交接时的记录                                               | 去向                                                                        |
| ---------------------------------------------------------- | --------------------------------------------------------------------------- |
| 通知源 Thread 的 `watching` 或仍可投递的 `pendingDelivery` | 改为通知目标 Thread，保留观察对象、绝对期限、待送达的结果、问题和 Turn ID。 |
| 已对源 Thread 开始投递的普通通知                           | 单列为 `inFlight`，由原投递路径处理。                                       |
| 邮件的 `watchAfterDelivery.notifyThreadId` 为源 Thread     | 更新嵌套的通知对象，发件人、收件人、正文和观察期限随邮件保留。              |
| 普通信箱邮件、`undeliverable` 历史记录                     | 保留原去向。                                                                |

活跃的 `watch-all` 按集合 ID 整体承接。建目标期间刚结算的集合会等待守卫释放，再向新接收者投递一次汇总。已进入投递的集合保留原接收者，已过投递期限和终态缓存的集合维持原归属。保存成功后，目标 Thread 可以列出集合、读取快照和撤销集合，源 Thread 失去对该集合的操作权限。重启后使用集合记录中保存的接收者。

同一 Runtime 内，源 Thread 的内存守卫从快照持续到交接结束。目标创建成功后，Host 串行保存此时仍活跃的订阅，包括建目标期间新登记的 watch。单条写入失败保留原通知对象。进程退出后，按每条 watch 已保存的通知对象恢复。

信箱在正文确认送达时固定后续 watch 的绝对期限，等待交接与重启均计入观察时间。旧版收据缺少绝对期限时，从首次恢复该收据的时间计算。

## 被通知 Thread 的确定

身份只确定一次，watch 不做自己的推断：

1. `delegate start`（受管会话内默认开启监听，或显式 `--watch true`）：使用委派已经解析出的父 Thread；没有父 Thread 时报告 `notRegistered`。非受管外部终端/脚本（无调用方 Thread）省略 `--watch` 时保持默认不监听。
2. `thread send --watch true`：使用 CLI 解析出的调用方，优先 `CODEXHOST_THREAD_ID`，其次原生 Codex 的 `CODEX_THREAD_ID`。没有调用方且未经过外部客户端监听时，消息照常发送，watch 报告 `notRegistered`，不推测目标 Thread 的委派父级。
3. `thread watch`：显式 `--notify`，否则使用 `CODEXHOST_THREAD_ID`，其次 `CODEX_THREAD_ID`；都没有则返回 `INVALID_ARGUMENT`，要求显式 `--notify`。
4. 经外部客户端监听调用时，`thread watch` 未给 `--notify`，或 `thread send --watch true` 没有解析出的调用方，均通知调用客户端自身（`client:<name>`）。此时“投递”是向该客户端的事件日志追加一条事件，不启动 Turn；追加失败在投递期限内重试。见 [外部客户端](external-clients.md)。

## 实现与边界

- `packages/host-runtime/src/delegation-watch.ts` 只依赖公开的 `read` 与 `send`（以及远端 Peer 的已授权只读观察路径），按 `(hostId, threadId)` 复合目标键去重与管理。本机 watch 每轮间隔 2 秒轮询；跨机 watch 仅支持配对 `remote-peer:<id>`（不含 Codex Desktop `remote-ssh*` / `remote-control:*`），通知目标严格限定为发起方 Host 的本机 Thread 或本机外部客户端，注册时强制执行 1-hop 鉴权。
- 跨机 watch 采用 **Peer 实时事件 `nudge` 唤醒 + 低频轮询兜底**：发起方 `web-server` 订阅每个配对 Peer 的实时事件流，收到相关状态/完成/提问/删除事件或重连 `hello` 时，经本机私有回环通道向 `host-runtime` 发送内部 `codexhost/peer/watch-nudge`（该内部方法在 `/api/ch/v1/rpc` 网关返回 `403` 禁止外部调用），立即清除对应远端 watch 的兜底等待门限触发观察；若事件丢失或网络抖动，由 12 秒兜底轮询可靠补读。远端观察带独立 8 秒单次读取超时且与本机观察、通知投递异步解耦，慢/离线 Peer 不会阻塞本机 watch 与通知送达；远端 `unreadable` 宽限为 90 秒。
- 服务由 `DelegationControlRegistry` 持有，位于各 Host 会话之上，因此两端可以属于不同的 Host 会话。本机与远端 Peer 的 `thread cancel` 与 `thread send --interrupt` 都经此入口按 `(hostId, threadId)` 联动：取消结果未定时暂停该目标的通知投递，接受后删除其 watch，否则恢复投递；`--interrupt` 期间保留 watch 并抑制瞬态中断。
- watch 持久保存在 `<数据目录>/delegation-watches/`（默认 `~/.codexhost`），每个 watch 一个仅当前用户可读写的记录，只含 Thread 标识（远端含可选 `hostId`）、状态、期限与原因；信箱消息同样一条一个记录，另含消息原文和发件方，送达后删除。Runtime 重启后恢复观察与投递，调用方无需重新注册；期限按绝对时间计算，停机时间计入。
- 多个 Runtime 进程可共用数据目录（例如 Desktop 与远程监听同时运行）。每个进程只写自己的记录；启动时接管已退出进程（或上次开机遗留）的记录，在每条记录的文件锁内检查所有者并原子写入新所有者。文件读取失败时保留原件，后续接管可重试。已读取但无法解析的记录移至 `.invalid`，更高格式版本留给支持该版本的 Runtime。
- 恢复后的本机 watch 最多等待 5 分钟让持有 Thread 的会话重新注册：这期间读取失败不计入 60 秒 `unreadable` 宽限，也不报告 `notFound` 或 `timedOut`；待投递通知要等本机被通知 Thread 可读后再发送。
- Host Runtime 重启会结束它持有的本机 Harness 进程，正在运行的本机 Turn 随之中断。之后读取时它可能显示为已完成（有的 Harness 恢复后还会换一个 Turn 标识），也可能根本无法重新打开。因此，重启前处于观察中的**本机** watch，恢复后第一次成功读取若已是终态，或宽限结束后仍报告 Thread 不存在，都按 `interrupted` 通知并说明原因；原因随记录保存，再次重启也不丢失。**远端 Peer watch** 不受发起方重启影响，重启恢复后直接观察并如实报告远端 Thread 的真实状态（如 `completed`），不会误标为 `interrupted`。
- 发送前先把通知记为“投递中”。Runtime 在发送途中退出时，恢复后再投一次，因此重启可能重复通知，但不会丢失。运行期间“投递结果未知”仍标记为 `undeliverable`，不重试。
- 原生 Codex 的 `thread/read` 只有返回“Thread 不存在”类错误时才报告 `notFound`；其他读取错误按读取失败处理，持续 60 秒才报告 `unreadable`。
- 忙碌判断统一为 `running || 存在待处理的调整方向`。它同时作用于普通 `thread read`/`wait`/`send` 和委派状态，避免停止后重发的空档被读成 `interrupted`。
- 异常退出依赖 Adapter 契约：进程或协议故障时 Adapter 先以失败终结活跃 Turn。`thread read` 在 Harness 已死、无法刷新原生历史时，返回 Host 已投影的终态 Turn，因此这类失败会以 `failed` 被及时通知，而不是等到超时。

## 固定名单集合监听

`codexhost thread watch-all A B --notify LEAD --request-id review` 登记 1 至 64 个成员。受管会话并发派发多路子任务并希望全员完成后只汇总唤醒一次时，可在每次 `delegate start` 传 `--watch false` 关闭单路自动监听，随后执行一次 `thread watch-all <T1> <T2>...`。成员可以是本机 Thread 或配对 Peer 的会话链接，`--host` 可指定共同 Host。同 Host 同 ID 只计一票。重复的 `--turn <thread>=<turnId>` 可为不同成员绑定指定 Turn；未绑定时观察 Thread 当前状态。绑定 Turn 尚不可见时状态为 `pending`。默认期限 29 分钟，可用 `--timeout-ms` 调整。

Host 先检查接收者，再预读成员。接收者读取失败、名单无效、成员鉴权失败或其他预检错误都会拒绝登记。成员预读返回 `THREAD_NOT_FOUND` 或 `RUNTIME_UNREACHABLE` 时仍保存名单。预检与首次原子写入共用登记期限。保存后再读取成员，只有这次读取在期限内返回的状态才计入首次结算。

全员完成、首个异常（失败、中断、待答、找不到或持续不可读）、匹配的主动取消或总期限届满都会结算。若登记时已结算，命令同步返回 `settled`，接收者无需再接收通知。登记后结算时，接收者只收到一次汇总，其余成员继续运行。只有 `completed` 计入完成数。

集合与普通 watch 共享本机 2 秒轮询、Peer 12 秒轮询与事件唤醒。远端最多同时读取 8 个目标。本机连续不可读满 60 秒、Peer 满 90 秒后，下一次读取失败以 `memberUnreadable` 结算。取消或中断重发时暂停对应成员，舍弃跨越暂停的读取结果。暂停期间其余成员继续观察，总期限暂缓结算。接受的匹配取消以 `memberCancelled` 结算。解除暂停后，已超期的集合以 `watchTimedOut` 结算。

集合记录独立存于 `delegation-watch-sets/`。同一接收 Thread 的待送摘要、普通 watch 通知与信箱消息可合并为一个 Turn。接收者忙时在六小时窗口内重试。外部客户端收到一条结构化事件。重启时接管已退出进程的记录；恢复发现 `inFlight` 或发送结果不确定时保留 `deliveryUnknown` 供查询。送达、同步结算和撤销后删除文件，并保留五分钟内存快照。同一接收者在记录保留期间以相同 `--request-id` 和名单重试，可取回同一集合；更换名单返回 `CONFLICT`。

`thread watches` 的 `watchSets` 列出当前接收者的活跃集合及尚待处理的投递结果。原生 Codex 使用共享凭据时按调用 Thread 筛选，缺少调用方身份时列表省略集合。具名客户端只能查看自己接收的集合；本机终端的 `local-cli` 凭据还可查看真实本机 Thread 接收的集合。`thread unwatch-all <watchSetId> [--notify <lead>]` 撤销指定集合，返回 `inFlight: true` 表示摘要已进入投递。普通 `thread unwatch` 只处理单路监听。接收者可通过 `POST /v1/thread/watch-set` 按 ID 读取快照。

Web 聊天区可在输入框上方（`conversation.input.dock`）以只读、零模型输入的方式展示当前本机可见父会话的集合进度条，不适用于远端会话、已归档会话、子会话或 Side Chat。Web 网关通过 `codexhost/watchSets/list` 校验可见本机父会话后向内部 Host 通道读取内存快照，并以 `watchSetsChangedV1` 能力协商接收 `watch-sets-changed` 推送（旧客户端与公开事件流改收非重置的 `projects-changed` 游标帧；Handoff 迁移集合时同步通知新旧接收者）；前端零轮询，仅在挂载、推送事件、断线重连和切回前台时刷新，无可见集合或连旧版 Host 首次加载失败时静默隐藏。进度条展示完成进度、状态配色（`failed` / `unreadable` / `notFound` 为错误态，`needsInput` / `timedOut` / `interrupted` / `cancelled` 为警告态）及可展开的成员跳转列表；已结算（`settled`）、已送达（`delivered`）或已撤销（`revoked`）的终态集合在五分钟内存保留期内继续展示对应终态徽标，投递失败（`undeliverable`）或状态未知（`deliveryUnknown`）的集合会持久化保存、不受五分钟定时器约束并同样展示对应终态徽标；终态集合均允许用户按修订号手动关闭，活跃波次不可关闭，出现更高修订号或新波次时自动重新显示。

成员耗时从 Host 首次观察到其运行时算起，开始时间随集合记录持久化；已知耗时不足一秒时显示 0 秒。如果首次观察时成员已经结束，或旧记录没有开始时间，显示 `—`，不使用集合开始时间或最后观察时间推算。
