# Pi 原生会话名

Pi 把会话显示名保存在自己的 Session 文件里（`session_info` 记录）。codexhost 不为它另起标题模型，也不推导标题，只把这份原生名字原样透传成侧栏标题。Pi 没有自动生成标题的能力，名字来自用户或扩展显式命名（`/name`、`--name`、RPC `set_session_name`、`pi.setSessionName()`）。

## 行为

- `PiHarnessSession` **不声明** `capabilities.nativeAutoTitle`。该能力位会让 Web 不再为 Pi 新会话请求 Codex 生成标题；Pi 没有自动标题，声明后绝大多数未命名的新会话会失去 Codex 自动命名、侧栏退回首句截断。上游正在把标题来源细分为 `user > native > generated > prompt-fallback`，届时显式原生名（`session.title.changed`）可以自然覆盖自动生成的标题、同时不覆盖用户手动重命名。
- 因此在当前主干上，新 Pi 会话仍由 Web 的 Codex 生成标题兜底；Session 只把读到的名字规范化为 `session.title.changed`（与 Session 导入同一 `sessionImportTitle` 规则：合并空白、上限 120 字，超出以 `…` 截断）。Host 只在 Thread 未命名或仍是首句预览（`titleIsPromptFallback`）时接受原生名，例如打开已命名的既有会话、或生成标题失败回落时；用户手动改名始终优先；标题写入后，后续原生改名不再覆盖。
- 名字为空或已被清除时不发事件，也不猜测标题。

## 原生来源

标题只来自 Pi RPC 的会话名，不读取 Session 文件：

- `get_state` 响应的 `sessionName` 字段（未命名时缺省）；适配器把它放进 `PiSessionState.sessionName`，随打开会话时的 `get_state` 一起取得。
- `session_info_changed` 事件（`name` 字段在清除时缺省）：Pi 在 `/name`、RPC `set_session_name` 或扩展 `pi.setSessionName()` 写入 `session_info` 记录后发出，RPC 模式把 Session 事件原样写到 stdout。`PiRpcSession` 通过可选的 `setSessionTitleHandler` 把它交给适配器，并同步更新自己缓存的 `state.sessionName`。

## 发布时机

每个 Session 最多发布一次 `session.title.changed`：

- 已知 Session（`resume` / 携带 `nativeRef` 打开，含 Fork 派生）在 `PiHarnessSession` 构造时读取 `startedTransport.state.sessionName`，因此升级前已命名但没显示的会话在下次打开时补上。
- 新建 Session 在传输层启动、首次 `get_state` 返回并发出 `session.state.changed` 之后检查同一字段；此前（Host Thread 仍可能是 `creating`、会丢弃标题事件）到达的 `session_info_changed` 只暂存最新名字，与 `get_state` 的值一起在状态事件之后发布。
- 只有已接管的传输（`#transport === transport`）可以发布：模型目录重载的候选传输在通过身份核验并被接管前收到的名字同样只暂存，接管成功后才发布，重载失败则丢弃。
- 接管并发布后，运行期间收到 `session_info_changed` 时若此前尚未发布过非空名字，立即发布。清空（`null`）或空白的名字被忽略。
- 首次发布后不再发布：Host 只保留第一个原生标题，后续原生改名没有可更新的目标。

`setSessionTitleHandler` 在 `PiTurnTransport` 上是可选方法，只有 RPC 传输实现；测试替身与其他传输不受影响。

## 验证

定向回归：

- `packages/adapters/pi/test/pi-rpc-session.test.ts`：`get_state.sessionName` 解析为 `PiSessionState.sessionName`（未设置为 `null`）；`session_info_changed` 帧按顺序交给标题处理器（改名、再次改名、清除为 `null`）并同步缓存状态。
- `packages/adapters/pi/test/pi-adapter.test.ts`：打开已命名的已知 Session 即发布规范化后的名字；运行中收到名字（含空白过滤、一次性发布、后续改名不再发布）按序发出 `session.title.changed`；启动阶段上报的名字延后到 `session.state.changed` 之后发布；模型目录重载候选传输上报的名字在重载失败时不发布。

本机核对（2026-12-27）：`~/.pi/agent/sessions` 下全部 185 个 Pi Session 文件都没有 `session_info` 记录，历史会话均为首句预览兜底；未在真实 Host/UI 上做端到端验收，需部署后另行执行。
