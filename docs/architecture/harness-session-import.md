# Harness 原生会话导入

## 当前范围

设置 → 会话导入可登记 **Claude Code、Pi、Hermes、Cursor CLI ACP、Kiro CLI、Grok、CodeBuddy、WorkBuddy、OMP、Kimi Code、MiniMax Code、OpenCode（v2）、Qoder、Qoder CN** 和 **DSH** 的原生 Session（已验证 `0.1.7-rc.1` / `0.1.7-rc.2` / `0.2.0-rc.1` / `0.2.0-rc.2` / `0.2.1-rc.1` / `0.2.1-rc.2` / `0.2.1-rc.3` / `0.2.1-rc.4` / `0.2.1-rc.5` / `0.2.2-rc.1` / `0.2.2-rc.2` / `0.2.2-rc.3` / `0.2.2-rc.4` / `0.2.2-rc.5` / `0.3.0-rc.1` / `0.3.0-rc.2` / `0.3.0-rc.3` / `0.3.0-rc.4` / `0.3.0-rc.5` / `0.4.0-rc.1` / `0.4.0-rc.2`；命令和限制见 [DSH 验证记录](../harnesses/deepseek/dsh-version-validation.md)）。普通导入建立 Host Thread 与原生 Session 的映射，打开后通过对应 Adapter 恢复历史；支持导入准备的 Adapter 可先恢复或原生派生会话，再提交实际身份。Host 不复制 Transcript、不转换 Harness、不发送用户 Turn。

- Desktop 设置页提供明确的 Host 选择器。未手动选择时使用可唯一确定的 Composer Host；多个本地/远程标签页导致归属不明确时，要求先选择 Host，不显示为协议不支持。手动选择后，刷新仍使用该 Host，不随 Composer 改变。每次加载列表时捕获目标客户端，导入、打开及导航重试始终使用该列表所属 Host；切换 Host 清空旧列表并使在途结果失效，导入和导航重试期间禁止切换。目标 Host 不可用时不回退本地。独立控制台仍使用其连接的本地 Host。
- Web 侧栏导入页使用同一共享 Host 的公共契约；官方 Codex Thread 无需导入。来源、候选列表、提交结果分别使用 `{ harnesses }`、`{ candidates, total }`、`{ threadId }`；Harness 身份来自当前列表所属来源，不从候选行推断。分页、迟到响应和导入后重试约束见[独立 Web 应用](../product/standalone-web.md#原生会话导入)。
- 可选 Harness 来自该 Host 已加载、同时提供发现和解析能力的 Adapter，不使用 Renderer 内置 Harness 名单。
- Desktop 内置的 `durable` Host 不作为外部 Harness 导入来源；默认客户端属于该 Host 时，导入页选择本地。此规则按完整 Host ID 匹配，不影响名称为 durable 的远程连接。
- Host 的目录表示“实现了导入接口”，不保证当前原生运行时可用。导入页优先复用目标 Host 的连接检测缓存，隐藏确认“未安装”的 Harness。缓存缺失、目录读取失败或相关 Harness 仍在检测时，复用连接页的目标 Host 检测，等待完成后重新读取缓存再展示选项；检测结果仍不完整时显示加载失败，不直接展示全部插件。手动刷新重新检测当前 Host，搜索、翻页和切换 Harness 复用完整缓存。认证失败、协议不兼容等已返回的检测错误不等于未安装，保留其导入入口，由原生导入接口判断历史是否可读。没有连接诊断接口的客户端沿用 Host 返回的导入来源。
- DSH 仅允许本机、codexhost 托管的 Web；`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`、`0.2.1-rc.1`、`0.2.1-rc.2`、`0.2.1-rc.3`、`0.2.1-rc.4`、`0.2.1-rc.5`、`0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3`、`0.2.2-rc.4`、`0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5`、`0.4.0-rc.1` 和 `0.4.0-rc.2` 已验证，低于 `0.1.7-rc.1` 的版本在启动 Web 前拒绝。其他 SemVer 版本可尝试连接及导入，须通过原生 Web 与历史协议校验；Legacy 协议与 V0/V3 已移除。不把版本号当作兼容保证。
- 远程导入复用目标 Host 的公共导入 RPC，由其 Adapter 读取原生存储，不把 Transcript 复制到本机。远端需支持相应 RPC 和原生导入能力；既有 Harness 运行时限制保持不变。macOS 托管远程的 Claude Code、Cursor CLI、CodeBuddy 和 WorkBuddy 通过 Aqua Broker 转发导入能力，需同时更新远程 Host 与 Broker。
- **Antigravity 未接入**：其 CLI 不向 headless 客户端提供已持久化的 Assistant 历史，codexhost 展示的历史来自按 Host Thread 保存的插件侧记录。导入的原生 Conversation 打开后没有可展示的历史，不满足“打开后恢复历史”的前提。

## Adapter 契约与职责

定义位于 `packages/harness-adapter/src/text-session.ts`：

```ts
interface HarnessSessionImportCapability {
  listCandidates(): Promise<HarnessResult<readonly HarnessSessionImportCandidate[]>>;
  resolveCandidate?(nativeSessionId: string): Promise<HarnessResult<HarnessSessionImportSource>>;
  prepareImport?(input: {
    source: HarnessSessionImportSource;
    environment?: Record<string, string | undefined>;
  }): Promise<HarnessResult<{ nativeRef: NativeSessionRef; session?: HarnessSession }>>;
}

interface HarnessSessionImportSource {
  candidate: HarnessSessionImportCandidate;
  nativeRef: NativeSessionRef;
}
```

`resolveCandidate` 可选是为了兼容旧 discovery-only 插件；未实现它的 Adapter **不可导入**。这不是允许 Host 从 ID 拼接默认原生引用。

- `listCandidates`：只返回有界的 ID、标题、更新时间、cwd 和运行状态。不能夹带 locator、凭据、Transcript 或原生 RPC payload。
- `resolveCandidate`：只读地重新发现/验证选中的 ID，确认可恢复的项目和完整原生引用。会话消失返回 `sessionNotFound`，当前协议不支持返回 `unsupported`；不能信任上次列表的缓存元数据。
- `candidate.nativeSessionId`、`nativeRef.nativeSessionId` 和所属 Harness 必须相符。
- `prepareImport` 可选，由 Adapter 使用原生协议取得可用身份，可以返回已打开的 Session。失败返回值保证未创建派生会话；结果不明确时抛异常，Host 保留待确认记录。已经取得新 ID 时必须返回成功身份，即使后续配置初始化失败、无法返回 Session。
- `running: true` 表示已知忙碌，未提供 `prepareImport` 时 Host 拒绝；提供者自行处理原生占用语义。`false` 表示可可靠确认空闲；`null` 表示无法可靠确认。未知不能降为 false。
- Adapter 关闭后不能启动新的发现；正在进行的本地扫描要取消并收尾。插件不得直接操作 Host 映射库。

对于已经接入 Desktop 的 Harness，以后增加这两个方法、验证原生 resume 并补齐 Adapter 测试即可复用目标 Host/RPC/导入页面；无需再创建专属导入器或 Renderer 开关。新的插件整体产品接入仍受 [Renderer 边界](harness-plugin-runtime.md) 约束。

### Adapter 侧公共机制

`@codexhost/harness-adapter/session-import`（`packages/harness-adapter/src/session-import.ts`）提供与具体 Harness 无关的导入机制，Claude Code、Pi、Cursor 以及下文“其他 Harness”一节的各插件已使用；Hermes 走自己的 SessionDB 读取器，逐行用公共 Schema 校验。新接入的 Harness 应直接复用，不再各写一份：

- `SessionImportScope`：一个 Adapter 的发现读取生命周期。关闭后不再启动读取，进行中的读取被取消并等待结束；读取失败返回固定文案的 `unavailable`，不外泄原生错误；`resolve` 把“选中的会话已不存在”统一为 `sessionNotFound`。
- `sessionImportCandidate`：构造单条候选并用公共 Schema 校验，不合格返回 `null`。Host 对整页列表做整体校验，未经此步的坏行会让该 Harness 的全部会话不可见。时间接受毫秒数或日期字符串，小数取整；`running` 只有明确的布尔值才保留，其余为 `null`。
- `sessionImportTitle`：去除 NUL、折叠空白为单行，按字符截断并以 `…` 结尾。默认上限为公共契约上限，Claude Code 传入 120。
- `sameFileFingerprint`、`isMissingFileError`、`SessionImportChangedError`：读取前后的文件指纹比对，以及“读取中变化”的统一错误类型。

原生目录规则、可恢复性判断、原生引用与 locator 仍由各插件拥有；带缓存的索引目前只有 Pi 和 Claude Code 各自实现，未抽取。

## Host 与浏览器边界

公共严格 Schema 位于 `packages/shared-contracts/src/harness-session-import.ts`：

| 固定 RPC | 请求 | 响应 |
|---|---|---|
| `codexhost/harness/session-import/sources` | `{}` | `{ harnesses: [{ harnessId, name }] }` |
| `codexhost/harness/session-import/list` | `{ harnessId, query?, offset?, limit? }` | `{ candidates, total }` |
| `codexhost/harness/session-import/import` | `{ harnessId, nativeSessionId }` | `{ threadId }` |

列表默认每页 20 条；页面可选 20 / 50 / 100 条，显示总数和上一页/下一页。搜索按标题、会话 ID、项目路径进行不区分大小写的子串匹配，覆盖所有候选而非仅当前页；提交搜索或切换 Harness/每页数量后回到第一页。Host 先过滤已映射会话、搜索、按活动时间与稳定 ID 排序，再分页；`total` 是过滤后的总数。单次响应最多 1,000 条只是 wire page 保护，不限制存储总量或总候选数。

旧 `codexhost/deepseek/modern-session/list` / `import` 作为兼容别名保留在 Host，复用同一个 DSH importer 和通知去重集合；旧 list 仍返回 `{ candidates }`，沿用同一 SemVer 探测与原生协议校验策略，不另设版本白名单。这些 Host RPC 别名不属于已移除的 DSH Legacy 协议。新 Renderer 只使用公共 RPC。旧 Host 未实现公共入口时显示不可用，不改走未经验证的原生桥接。存储读取失败显示“无法读取本地会话”，不再误报“不支持导入”。

`HarnessSessionImporter` 负责：

1. 列表过滤同 Harness 已 ready 的普通 Thread 映射；Subagent 映射不冒充普通会话所有者。同时过滤“被替换的旧会话”：编辑或回滚消息会让 Harness 派生新的原生 Session，Thread 改指向新会话，旧会话留在原生存储里且不再有映射。Mapping Store 在替换成功后把旧会话 ID 记入 `superseded-sessions/sessions.json`（独立于 Thread 记录，旧版本会忽略它；写入失败不影响替换），导入列表和导入请求都据此拒绝，避免同一段对话出现两条 Thread。Thread 被删除后这些旧版本仍保持隐藏。该记录只覆盖此功能上线之后发生的替换，此前留下的旧会话无法识别，仍会作为候选出现。
2. 按 `(harnessId, nativeSessionId)` 合并重复请求，并优先复用已存在映射。
3. 调用 Adapter resolver，检查新鲜元数据和身份，再检查并发提交者是否已胜出。
4. 普通导入创建 provisional，提交完整 `nativeRef`，保留 `notLoaded` 状态；持久化失败清理 provisional，唯一性冲突复用胜出映射。提供 `prepareImport` 时，先以稳定创建请求 ID 和 `importSourceRef` 保存 provisional，再调用 Adapter；提交返回身份之后才读取历史和接管已打开的 Session，避免关闭重开造成占用竞争。
5. 返回 Host Thread ID。Renderer 导航失败不能回滚已提交的映射；保留项目路径、重试打开，重挂载和过期请求不能重复导航。

准备导入的来源和实际身份都参与去重及候选过滤。携带 `importSourceRef` 的 creating 记录在重启后保留：请求结果未知或创建后的持久化失败均停止，不自动再次派生；明确未创建派生会话的失败才清理 provisional。已保存身份后的历史加载失败保留 ready 映射，再次打开只恢复该身份。已有 ready 映射不会因后来遇到占用而更换身份。Host 不提供跨进程 Session 所有权转移协议。

## 官方 Codex Thread

同一 Codex home 中的官方 Thread 直接出现在 Web 与 Desktop，无需导入。它们保留官方 Thread ID，由共享 Host 使用官方协议读取和操作，不创建外部 Harness 映射。被其他后台占用时仍可读取历史，发送返回占用错误，不自动 Fork。

## Pi 原生规则

实现位于 `packages/adapters/pi/src/pi-session-import.ts`，规则核对自 Pi 官方 `sessions.md`、`session-format.md`、`environment-variables.md` 及 SessionManager 实现（本机验证版本 **0.85.0**）：

- 默认扫描 `~/.pi/agent/sessions/<encoded-cwd>/*.jsonl`，只展开一层项目目录。
- `PI_CODING_AGENT_DIR` 替换 agent 根目录；`PI_CODING_AGENT_SESSION_DIR` 优先指定平铺会话目录。原生客户端曾使用其他 `--session-dir` 时，需要让 Host 的 Session 目录环境与之匹配；页面不接收任意文件路径。
- 仅读取 v3 Session header 和 Entry 树；流式维护 Entry 的用户消息祖先标记，最后 Entry 所在分支必须具有用户消息。旧格式、损坏内容、断裂/重复 Entry、无用户分支或已消失项目跳过，不在导入时迁移原生文件。
- 标题优先使用最新 `session_info.name`，未命名时回退首条有文本的用户消息（兼容字符串和文本块，截取至标题契约上限），无文本才保留 null；更新时间使用消息活动时间，缺失时回退文件修改时间。项目和会话文件路径解析为真实路径。
- 原生引用必须包含 `locator: { sessionFile }`。Host 原样持久化，resume 使用该文件，并由已有 Pi 恢复路径核对原生 Session ID、cwd 和活动分支。
- Pi 没有可靠的跨进程运行标记，因此候选始终为 `running: null`。**导入前先在原生客户端关闭该会话**，避免两个客户端同时写入同一 JSONL。界面展示未知状态和提示，不声称安全独占。
- 扫描不启动 Pi 进程、不写文件、不跟随枚举到的文件/目录符号链接。读取前后检查设备、inode、大小、mtime 和 ctime；列表暂时跳过读取过程中仍在变化的会话，不阻塞其余候选，选中会话在解析时变化则拒绝本次导入。
- **没有固定的总大小、单文件大小、文件数、目录项数、Entry 数或总候选数上限。**首次发现仍需流式遍历原生 JSONL，以获得准确标题和活动分支；不是分页读取 Transcript，也不会把全部 Transcript 常驻内存。
- 每个 Adapter 实例缓存文件指纹和有效候选元数据，翻页、搜索、刷新时只重新解析新建或变化的文件，并移除已删除文件。缓存不包含消息正文，不跨实例持久化。
- 导入时重新验证选中的文件；其余新建/变化的文件只读 header 做 ID 歧义检查，不重读全部历史。权限或身份歧义仍明确失败；重复原生 Session ID 不会被静默选中其中一个。

这些检查服务于正确性、流式读取和可取消性，不是对恶意本机文件替换的安全沙箱。

## Claude Code 原生规则

- 默认扫描 `~/.claude/projects/<encoded-cwd>/*.jsonl`；`CLAUDE_CONFIG_DIR` 可替换 `.claude` 根目录。只展开一层项目目录，不进入 Session 子目录或 Subagent Transcript，也不跟随枚举到的符号链接。
- CLI 创建的会话与 Agent SDK 创建的会话使用同一原生 JSONL 结构，因此都会成为候选；`entrypoint` 仅影响 Claude CLI 自己的 picker 展示，不改变 codexhost 的导入或 resume 身份。
- Session ID 必须是与文件名一致的 UUID；主会话至少包含一条非 sidechain 的用户或 Assistant 记录，并提供绝对 cwd。项目路径解析为真实且仍存在的目录，失效或身份不一致的文件跳过。
- 标题依次使用最新的 `custom-title`、AI/summary 标题和首条用户文本，忽略 Tool Result、`<local-command-…>` / `<command-…>` 等内部记录，折叠为空白分隔的单行并截取至 120 个字符；更新时间使用文件修改时间。
- 原生引用只保存 Harness 和 Session ID，不增加 locator；Claude Adapter 已用该 ID 和 cwd 执行 `resume`，而 locator 在现有实现中专属于尚未启动的 codexhost Pending Session。
- Claude Code 没有可靠的跨进程运行标记，因此候选为 `running: null`。导入前应在 CLI 或其他客户端关闭该会话，避免同时追加同一 Transcript。
- 扫描只读、流式解析，不启动 Claude、不发送 Turn、不改写 JSONL。读取前后检查设备、inode、大小、mtime 和 ctime；活动写入的文件暂时跳过，导入提交前重新读取所选会话。
- 每个 Adapter 实例按文件指纹缓存候选元数据；翻页、搜索和刷新不会重复解析未变化的完整 Transcript。同一 Session ID 出现在多个项目目录时，列表隐藏该 ID 的全部副本，其余会话仍可导入；即使其中一个副本无效，也不展示解析时会被拒绝的 ID。直接导入重复 ID 仍明确失败，不静默选择其中一个。移除冲突副本后，刷新可重新发现剩余会话。

导入能力与 Claude CLI 的原生会话列表是两条边界：本页可以导入旧 `sdk-ts` 会话；codexhost 新建 SDK 会话另以 `codexhost-sdk` entrypoint 持久化，使当前 Claude CLI 版本的原生 picker 也能列出它们。

需要使用 Claude Code 原生非交互入口连接兼容网关时，可在运行 Claude Code Adapter 的 CodexHost 环境中设置 `CODEXHOST_CLAUDE_CODE_ENTRYPOINT=cli`。这会用于创建和恢复 Session，保留 CodexHost 的 SDK 客户端标识。Claude Code 可能将这种 Session 从原生 picker 隐藏。变量未设置或取其他值时，继续使用默认的 `codexhost-sdk`。

启动器会将此显式开关保留到共享 Host 的进程环境中。它必须在启动实际运行 Adapter 的 Host 前设置；仅给新终端设置变量不会改变已经运行的共享 Host。应在现有任务结束后再用该环境启动新 Host，避免中断运行中的任务。

## Hermes 原生规则

- 使用所选 Hermes 运行环境中的 `SessionDB(read_only=True).list_sessions_rich`；与 Gateway 历史读取共用原生 launcher/bootstrap，不调用 ACP，不恢复会话，不发送 Turn。Gateway `session.list` 本身缺少导入要求的 cwd 和最近活动时间。
- 范围是当前原生 home 的数据库，遵守原生归档、隐藏、内部来源及 `sessions.show_subagents` 过滤；不限制为旧 `source=acp` 记录，也没有固定 200／1,000 条总候选截断。超时或响应超出资源保护界限明确失败，不返回截断列表。
- 压缩 lineage 使用原生 `_lineage_root_id` 保持稳定身份，标题、cwd 和最近活动时间取原生投影；避免与已映射根会话重复导入。cwd 列为空时仅回读原生 `model_config.cwd`，不以进程 cwd 或 `.` 填补；时间使用原生活动／开始时间，缺失或无效记录跳过。
- `resolveCandidate` 在提交前只读地重新查询选中 ID，返回最新元数据；删除、归档、隐藏或身份已不可发现时返回 `sessionNotFound`。不缓存列表作为导入依据。查询无法可靠确认外部进程运行状态，`running` 为 null；导入前应关闭其他原生客户端。
- 引用保存 Hermes 原生根 ID，不预先增加 Gateway locator。真正打开时由 `session.resume` 验证持久化身份和 cwd 后确认 Gateway 引用；不复制、迁移或改写 Transcript。
- 关闭 Adapter 会取消读进程并拒绝迟到结果；存储损坏、协议错误和运行环境不可用明确失败。真实隔离环境验证超过 1,000 条候选、压缩根去重、历史恢复和查询前后数据库／配置不变；不代表 Desktop GUI 验收。

## Cursor CLI ACP 原生规则

- 仅枚举 Cursor 配置根目录下的 `acp-sessions/<UUID>/`。默认是 `~/.cursor/acp-sessions`；与恢复会话共用 `cursorConfigDirectory()`，优先使用 `CURSOR_CONFIG_DIR`，其次是 `XDG_CONFIG_HOME/cursor`。不扫描 Cursor IDE 聊天或普通 CLI `chats`，不转换它们的存储格式。
- 读取 `meta.json` 的工作目录和只读 `store.db`，复用原有恢复校验：数据库 `agentId` 必须等于 Session ID，原生根节点、Turn ID、顺序和消息引用必须可解析，且至少有一条用户 Turn。工作目录必须存在，按真实路径返回。损坏、空历史、身份不符或不支持的存储不成为候选。
- 标题来自首条用户文本，清理 NUL、折叠空白并按公共契约截断；更新时间取数据库和现存 WAL 的较新修改时间。浏览器只收到候选元数据，不收到数据库路径、完整历史或凭据。
- 不跟随枚举的 Session 目录及 `meta.json`、`store.db`、WAL 符号链接。元数据文件上限为 1 MiB，历史解码沿用原生读取器的记录限制；不另设候选总数上限。扫描会检查目录、元数据、数据库与 WAL 的读取前后指纹，列表跳过变化项；提交导入时只重新读取指定 Session，变化则拒绝本次操作。不缓存已解析的历史。
- `running` 始终为 `null`，稳定读取不等于会话空闲。**导入前关闭原生客户端中的会话**，Host 不提供跨进程独占或锁接管。
- 解析结果通过公共契约返回原生引用，明确保存 `executionPolicy: default`。原生历史不能证明以前是否用了 `--force`，所以导入不会猜测或提升权限。Host 继续负责去重、映射持久化与 `notLoaded` 状态；打开后才走正常 ACP `session/load`。
- 发现和解析不启动 Cursor、不发送 Model Turn、不改写会话内容。Adapter 关闭会取消并等待扫描结束；存储访问错误与空目录分别报告。托管远程 macOS 的发现与解析经 Aqua Broker 转发，仍由 Cursor Adapter 执行相同校验。
- 此能力仍依赖 Cursor 未公开的 ACP 存储格式；目录及指纹校验不是针对恶意本机文件替换的安全沙箱。

## 其他 Harness 的原生规则

以下实现都放在各插件的 `session-import.ts`（Qoder 为 `qoder-session-import.ts`，OpenCode 为 `v2/session-import.ts`），使用上文的公共机制。共同约定：

- 只读发现，不启动原生 Agent、不发送 Turn、不改写原生文件；不跟随枚举到的符号链接。
- 文件型存储在读取前后比对指纹，列表跳过正在变化的会话，提交导入时变化则拒绝。
- 同一 Session ID 出现在多个位置时该会话不可导入，也不出现在列表中；不让整页失败，也不静默选其一。
- 尽量复用 resume 自己使用的读取函数作为准入检查，使“能列出”与“能恢复”一致。
- 项目目录必须仍然存在。除 OMP 和 MiniMax Code 外保留原生记录的路径而不解析为真实路径，因为这些 Harness 在 resume 时按该路径定位会话；OMP 与 MiniMax Code 的恢复读取器会按真实路径核对工作区，同时枚举到的符号链接仍不跟随。

| Harness | 发现来源 | 候选条件 | 标题与时间 | `running` | 原生引用 |
|---|---|---|---|---|---|
| Kiro CLI | `~/.kiro/sessions/<workspace>/<id>/`（`KIRO_HOME` 可替换，跳过 `cli` 目录） | `session.json` 的 ID 与目录名一致；`messages.jsonl` 可被恢复读取器读取且含用户消息；Fork 的父会话仍在 | `title`，否则首条用户文本；`lastModifiedAt`，否则文件时间 | 始终 `null` | 仅 ID |
| Grok | `~/.grok/sessions/<编码后的cwd>/<id>/`（`GROK_HOME` 可替换） | `summary.json` 身份一致；不是 Subagent；`updates.jsonl` 含用户消息；cwd 编码后等于所在目录名 | `generated_title` / `session_summary`，否则首条用户文本；`last_active_at` / `updated_at` | `active_sessions.json` 中进程存活为 `true`，否则 `null` | 仅 ID |
| CodeBuddy / WorkBuddy | `<配置根>/projects/<项目>/<id>.jsonl` | 含用户消息；通过恢复使用的 `codeBuddyNativeHistory` 校验（唯一文件、单一身份、单一目录；WorkBuddy 还要求位于项目主目录） | `custom-title` > `ai-title` > 首条用户文本；最后一条记录时间 | `<配置根>/sessions/<pid>.json` 中进程存活为 `true`，否则 `null` | 仅 ID，Harness 为各自产品 |
| OMP | `~/.omp/agent/sessions/<项目>/*.jsonl`；沿用 `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` | 有 `session` 头；最后 Entry 所在分支含用户消息；只展开一层，不进入 Subagent 子目录 | `title` 记录，否则首条用户文本；最后一条消息时间 | 始终 `null` | ID + `locator.sessionFile` |
| Kimi Code | `<KIMI_CODE_HOME>/session_index.jsonl`（同一 ID 以最后一条为准，`deleted` 排除） | 通过恢复使用的 `locateKimiSession` 与 `readKimiSessionSnapshot`；活动分支含用户输入 | 状态文件的 `title`（若有），否则首条用户文本；Turn 时间，否则文件时间 | 始终 `null` | ID + `locator.cwd` |
| MiniMax Code | 数据根（`MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR`，默认 `~/.minimax`）下 `v2/sqlite/runtime-state.sqlite` 的 `local_runtime_sessions` 与 `v2/sessions/.../messages.jsonl` | 工作区真实路径仍是目录；通过恢复使用的 `readHistory` 校验；ID 唯一；排除 Subagent 行（`parent_session_id` 或 `session_kind`） | 首条用户文本；Turn 时间，否则 `messages.jsonl` 修改时间 | 始终 `null` | ID + `locator { kind: "mcode-data-root-v1", dataRoot }` |
| OpenCode v2 | 私有启动的 v2 服务的 `session.list`（分页读完） | 顶层会话（无 `parentID`）、未归档 | 原生 `title`；`time.updated` | 本服务报告运行中为 `true`，否则 `null` | ID + `locator { protocol: 2, directory, executionPolicy: default }` |
| Qoder / Qoder CN | 各自发行版 SDK 的 `listSessions()` / `getSessionInfo()` | 记录了绝对路径的工作目录 | `customTitle` > `summary` > `firstPrompt`；`lastModified` | 始终 `null` | 仅 ID，Harness 为各自发行版 |

补充说明：

- **OpenCode v1 不支持导入**：v1 服务只按项目返回会话，没有跨项目的原生列表。选中 v1 CLI 时返回 `unsupported`，不改走未验证的存储读取。v2 每次发现都会启动并关闭一个私有服务，不连接用户的共享服务。
- **OpenCode v2 与 Qoder 不检查是否含用户消息**：原生列表不提供该信息，逐个读取历史代价过高。
- **Kimi Code 不排除 `archived` 会话**；其状态文件的时间单位未见文档，因此不使用。
- **MiniMax Code 按需解析数据根**：构造函数不访问文件系统，读取阶段才从环境解析数据根，出错表现为可重试的 `unavailable`；发现时要求按候选工作区解析出的数据根与读取使用的根一致，工作区 `cwd` 使用真实路径。
- 权限：OpenCode 与 Cursor 导入固定为 `executionPolicy: default`，与 Cursor 相同，原生历史不能证明此前使用过无人值守权限。MiniMax Code 同样不保存权限声明，打开后由正常 ACP `session/load` 与连接设置决定。

## DSH 原生规则

- 通过托管 Web 的公开 Session API 发现候选并重新检查所选 Session，不直接扫描或改写 DSH 的原生日志文件。
- 导入只登记映射；打开 Thread 后才读取原生历史，并继续相同 Native Session ID。已验证版本都使用 V4 日志，Adapter 校验 `developer/message`、surface 引用、Assistant 流块、DSH 补写的工具结果和 Fork 标记。系统消息和开发者指令参与原生历史引用但不展示为用户回合。
- 旧版 DSH 写的 V0/V3 Session 由 DSH 在打开时迁移到 V4。迁移可能重编号序号，codexhost 不把迁移前的 checkpoint 当作迁移后的序号，也不提供降级迁移。详见[消息修订与恢复](../harnesses/deepseek/dsh-edit-recovery.md)。
- 若配置的回环端点已有无法认证的 DSH Web，先关闭该实例，再重新运行连接诊断，让 codexhost 启动自己的 Web；不会接管或停止外部进程。

## 验证

Cursor 定向测试使用隔离 SQLite 原生格式夹具，覆盖目录覆盖、只读发现、身份校验、空/坏存储、目录及文件软链、删除与变化复查、关闭取消，以及使用返回引用走 Adapter 恢复并继续同一历史。恢复过程的 ACP Transport 为模拟实现，不代表真实 Cursor CLI 或 Desktop 真机验收。

定向测试覆盖 Claude Code 的 CLI/SDK entrypoint、目录与标题规则、坏文件、Subagent 排除、消失/歧义、只读发现、缓存和提交前复查；Pi 目录规则、活动分支、坏文件、消失/歧义、取消、只读发现，以及超过旧 64 MiB/256 MiB 和 100,000 Entry 限制的有效数据、缓存失效和按选中项复查；Host locator 持久化与重启、跨 Harness 相同 ID、旧 DSH RPC、幂等/竞争/忙碌/失败清理、过滤后分页与跨页搜索；Renderer 动态来源、分页大小/边界、搜索旧响应失效、导入期间控件锁定、未知状态、导入去重和导航失败恢复。

还使用 Pi **0.85.0** 的真实 `SessionManager` 创建隔离临时会话，经公共 Host importer 登记，再用真实 `pi --mode rpc --session ...` 恢复历史并继续一轮，验证同一 Session ID 与同一 JSONL 文件。该检查使用回环地址上的模拟 Provider，不调用付费 Model 服务，也不读取/修改用户原有会话。

新增 Harness 的定向测试各自覆盖：元数据与标题/时间回退、不可恢复会话的跳过、重复身份、运行状态、提交前复查、关闭后拒绝，以及候选通过公共 Schema。另在一台 macOS 开发机上对已打包插件做过只读发现检查（Kiro CLI、Grok、CodeBuddy、WorkBuddy、OMP 使用真实原生存储，OpenCode 使用真实 v2.0.16 服务）；Kimi Code 与 Qoder 当时没有本机会话，只有夹具与模拟 SDK 覆盖。**这些 Harness 都没有做过“导入后真实 resume 并续写一轮”的验证。**

这不是 Codex Desktop 端到端验收，也不代表 Windows、远程或 DSH 真机已在本次验证。
