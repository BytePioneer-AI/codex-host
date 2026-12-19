# MiniMax Code 能力清单

## 基本信息

| 项 | 内容 |
| --- | --- |
| Harness ID | `minimax-code` |
| 原生接口与传输方式 | 官方 `mcode acp`，ACP v1 经标准输入输出 |
| 已验证的原生版本 | Windows `0.7.1`，macOS arm64 `0.8.3`、`0.8.4`，均使用隔离数据根和 loopback Provider |
| 交付范围 | Codexhost 主发行包预装插件；原生 CLI 单独安装 |
| 参考插件 | Cursor CLI 的插件构建与 ACP 交互，Kimi Code 的账本落盘等待，Kiro CLI 的进程管理 |
| CLI 兼容范围 | `0.7.1` 及以上版本（不设上限）；握手及数据结构单独验证 |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json`、构建脚本 | 真实 Loader 从临时用户插件根读取 | |
| A2 | 工厂 | 必做 | P0 | 支持 | `src/plugin.ts`、`src/adapter.ts` | 真实 Loader 启用后实例化，关闭后可重新加载 | |
| A3 | 检查 | 必做 | P0 | 支持 | `src/installation.ts`、`src/adapter.ts` | 无 CLI 返回 `notInstalled`，配置隔离 Provider 和官方 CLI 后返回 `ready` | |
| A4 | 创建 Session | 必做 | P0 | 支持 | `src/session.ts`、`src/acp-transport.ts` | 原生 `session/new`，Fixture 覆盖预热后首次 Prompt | 一个 Session 一个子进程 |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `src/session.ts`、`src/history.ts` | 真实 loopback 文本、edit、审批和提问成功。无可关联输出或关联冲突时 Fixture 返回 `protocolError` | 原生提问继续通过快照提供，见 B10 |
| A6 | 取消 | 必做 | P0 | 支持 | `src/session.ts` | 原生流式输出中取消，收到一次 `cancelled`。同一 ACP Session 的下一 Prompt 成功，具有独立 Ref，事件只含下一 Turn 的输出 | Fixture 覆盖取消时缺少关联证据并省略 Ref |
| A7 | 只读快照 | 必做 | P0 | 支持 | `src/history.ts` | 真实即时及重新加载后的快照一致。WAL Fixture 验证冷读前后目录清单一致 | 冷数据库无 sidecar 时使用 immutable 读。有已验证的活动 WAL/SHM 时使用 SQLite 只读连接。只有 `-wal` 时也按普通只读方式打开 |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | `src/history.ts`、`src/session.ts` | 原生实时、冷读和恢复 Ref 一致。Fixture 覆盖竞争写入、压缩后历史和抑制回放 | |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `src/native.ts`、`src/session.ts`、`src/history.ts` | 原生 loopback HTTP 错误保留 `nativeFailure`。ACP 错误消息经凭据脱敏后保留具体原因。Fixture 覆盖首个输出前连续失败、当前进程唯一 ingress 归属、其他进程归属、缺少归属和歧义时省略 Ref。实机流式输出期间重叠开始返回 `sessionBusy`，关闭后开始返回 `invalidState` | 未穷举原生迟到更新与取消的所有交错 |
| A10 | 关闭 | 必做 | P0 | 支持 | `src/session.ts`、`src/acp-transport.ts` | 真实 Loader 关闭并重新打开插件，随后原生恢复 | |
| B1 | 切换 Model | 原生有则必做 | P1 | 支持 | `src/configuration.ts` | 隔离的 Anthropic 格式 `magpie` Provider 通过真实 Loader 枚举 `custom_provider:magpie/auto~MiniMax-M4`，原生确认从 `custom_provider:magpie/auto~MiniMax-M3.1-Flash` 切换到该 Model | 连接页和 Session 都使用 ACP 广告。兼容旧版 `m:…` 和 `0.8.3+` 的 `provider/model[#variant]`（含嵌套 Model ID）。强制思考 Model 使用原生单项，可切换 Model 优先空变体，原生拒绝时尝试唯一的已广告非空变体。隔离 ACP 检查中，M4 和 M3.1-Flash 拒绝空变体并确认 Thinking，M3 确认两种变体。`magpie` 验证未发起 Prompt，未验证认证网关推理 |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 支持 | `src/configuration.ts` | 真实 Loader 启动官方 CLI 后，隔离 `magpie` Provider 的 Model 广告 `low` 和 `high`。插件发出切换请求并收到 `high` 生效回执 | 仅在原生广告该选项时启用 |
| B3 | 权限模式 | 原生有则必做 | P1 | 支持 | `src/configuration.ts` | 真实 `default`→`auto`→`default` 往返及原生确认 | 当前 ACP 子进程作用域 |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 支持 | `src/adapter.ts`、`src/session.ts` | `test/adapter.test.ts` 覆盖全放行创建、显式非全放行模式拒绝、原生未广告时拒绝；Windows `0.7.1` 真实 ACP 探针验证全放行下 shell 执行无审批 | `unattended-full-access` 在新建 Session 后强制选择并核对原生 `bypassPermissions`，确认不了才拒绝 |
| B5 | Fork | 原生有则必做 | P1 | 不支持 | `src/adapter.ts` | `0.7.1` 的 `session/fork` 校验当前 Session 的工作目录，并复制当前 Session | 原生请求和实现都不接受历史检查点，无法按指定 Turn 分叉 |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 不适用 | | | |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 不支持 | | | |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 支持 | `src/projection.ts`、`src/history.ts` | 真实 edit 产生实时 `toolExecution` 和 `fileChange`，冷读与恢复保留 journal 中相同的原生统一 diff。真实 shell 的输出和退出码在实时与快照中一致 | 历史文件变更限于有可验证原生 `edit` patch 的记录 |
| B8a | 命令与 Skill 目录 | 原生有则必做 | P0 | 支持 | `src/acp-transport.ts`、`src/session.ts` | `0.7.1` 的原生 `available_commands_update` 实测含 132 条。真实插件 Session 返回过滤后的 129 条（7 个命令、122 个 Skill，含 `codexhost-delegation`），逐项吻合。`/help` 返回原生临时结果。Fixture 覆盖整表替换、未知命令拒绝与 Skill 参数传递 | Session 独立目录。公共过滤规则在这次对照中排除了 `new`、`model`、`mcp` |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | `src/session.ts` | 在隔离数据根中用原生 `permission.json` 的 v2 `ask` 规则触发真实 shell 审批。原生提供 Allow once、Allow always 和 Deny，选择 Allow once 后命令输出预期内容并以 `0` 退出 | Deny 响应由 ACP Fixture 覆盖 |
| B10 | 提问 | 原生有则必做 | P0 | 支持 | `src/session.ts`、`src/questionnaire.ts`、`src/history.ts` | 实机收到 Question 即作答，原生继续成功。提问 Turn 的实时 Ref 与冷读相同，继续 Turn 具有独立 Ref，恢复后两者一致。原进程和恢复后的新 Prompt 均成功。Fixture 覆盖表单与工具元数据逆序、ingress 未完成、重复响应和身份冲突 | 继续 Turn 通过快照提供。确认原生入口就绪最多等待 5 秒，超时返回 `unavailable` |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 支持 | `src/subagents.ts`、`src/subagent-history.ts` | `0.7.1` 隔离原生 ACP 探针验证前台与后台 `task`、委派通知和子 Session 记录；`test/adapter.test.ts` 覆盖分组、状态、只读快照和 WAL 期间的刷新 | 在父 Turn 中让 Model 使用原生 `task`，再从委派卡片打开子会话的只读 transcript；不支持发送、恢复或停止子会话 |
| B12 | 自主 Turn | 原生有则必做 | P1 | 不支持 | `src/configuration.ts` | | |
| B13 | 会话用量 | 原生有则必做 | P1 | 支持 | `src/acp-transport.ts`、`src/session.ts` | Fixture 覆盖打开时的 `initialUsage` 和后续 `session.usage.changed`，验证上下文 Token 和可选的原生 USD 成本 | 仅使用 ACP `usage_update` 已提供的有效字段，缺失字段省略 |
| B14 | 请求级计量 | 原生有则必做 | P2 | 不支持 | | | |
| B15 | 接收委派 | 必做（验证项） | P1 | 支持 | 复用 `src/session.ts` 的 Prompt、审批和提问 | 已有真实 loopback 与 Fixture 验证普通 Prompt、审批和提问回落。`0.7.1` 的原生目录包含注入的 `codexhost-delegation` Skill | 已验证接收委派所需的回落能力，多成员端到端委派尚未验证 |
| B16 | 向下委派 | 原生有则必做 | P2 | 不支持 | | | |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json` | 真实 Loader 读取 Manifest | 未实测 Desktop 显示 |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `src/installation.ts`、集成文档 | 官方 Windows 安装路径启动已验证 | |
| C3 | 版本检查与更新 | 必做 | P1 | 受限 | `src/installation.ts` | 真实检查得到 `0.7.1` | 安装和更新由用户通过官方工具执行，插件不查询可用更新 |
| C4 | 首次安装 | 可选 | P2 | 不适用 | | | |
| C5 | 自定义启动路径 | 条件必做 | P1 | 支持 | `src/installation.ts` | Loader 使用配置的官方 Windows `mcode.cmd` 路径并直接启动 Node | |
| C6 | 会话导入 | 可选 | P2 | 支持 | `src/session-import.ts`、`src/adapter.ts` | `test/session-import.test.ts` | 只读扫描 `local_runtime_sessions` 与 `messages.jsonl`；跳过失效工作区、重复 ID 和 Subagent 行；resume 走 ACP `session/load`，`running` 始终为 `null` |
| C7 | 全局用量统计 | 可选 | P2 | 不适用 | | | |
| C8 | 账号额度 | 可选 | P2 | 不适用 | | | |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | `scripts/build-user-plugin.mjs` | 构建独立 `manifest.json`、`plugin.mjs` 并通过真实 Loader 加载 | |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | `scripts/release/harness-plugins.json` | TypeScript 构建打包预装插件 | |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | `packages/host-runtime/test/installed-harness-plugins.test.ts` | Host 从预装目录加载插件 | |
| D4 | 文档 | 预装时必做 | P1 | 支持 | `docs/harnesses/minimax-code/minimax-code-harness-integration.md` | 操作方式及限制 | |
| D5 | 其他 | 可选 | P2 | 不适用 | | | |

## 会话导入

会话导入只读本地数据根并复用恢复使用的 `readHistory` 校验；失效或单条不可用的工作区只跳过该行，不拖垮整页。`running` 始终为 `null`（原生没有跨进程运行标记），导入前应先关闭原生客户端；没有做过“导入后真实原生 resume 并续写”的验收。

## 受限与已知缺口

MiniMax Code `0.7.1` 可能在提问 Turn 完成前把答复留在原生队列，导致下一 Prompt 被原生拒绝（`An earlier queued message has priority`）。提交答复前，插件通过本 ACP 进程观察到的请求 ID 关联原生 ingress 并等待其完成，期间继续接收 ACP 更新。原生继续 Turn 通过快照提供。冷数据库检查无法观察到完全发生于两次检查之间的 WAL 生命周期。数据根或 Session 目录验证失败时拒绝读取。

两个 ACP 客户端可以向同一 Session 写入。实时 Ref 使用当前 ACP 进程观察到的 `agent_message_chunk.messageId`、`agent_thought_chunk.messageId` 或 `ask_user` 完成更新中的原生 `request_id`。消息按 `(session_id, msg_id)` 关联。提问按 Session 和 `request_id` 验证原生请求记录，再通过 journal 中一致的 `ask_user` 工具结果确认归属。原生响应未声明续跑时，所有证据须指向同一 Turn。`0.8.x` 声明 `continuationTurnIds` 时，逐条验证消息和提问都属于声明链，并核对各段 ingress 终态。实时 Ref 指向有原始用户输入的初始 Turn，快照保留续跑 Turn 的独立 Ref。模型替换的无 ID 提示仅实时展示。原生失败和取消缺少关联证据时保留结果并省略 Ref。 首个输出前失败时，也可用发送前的 Turn ID 集合与当前 ACP 子进程的原生 ingress ownership 关联，要求新增归属唯一、已激活且已失败，并核对原始用户输入；其他进程、无归属和歧义时不认领。`help`、`status`、`doctor`、`context`、`skills`、`usage`、`compact` 的直接 ACP 文本响应没有消息 ID 和 journal Turn。成功的直接响应仅作为临时结果发布。经 Model 执行的 Skill 仍须关联 journal。

## 插件外改动

`package-lock.json` 增加 Workspace 插件依赖记录。`tsconfig.json` 增加项目引用。`docs/index.md` 增加入口，`docs/harnesses/minimax-code/minimax-code-harness-integration.md` 描述使用方法和边界。

## 验证记录

| 层次 | 命令或方式 | 结果 |
| --- | --- | --- |
| Adapter 公共行为 | `npx vitest run --config tests/vitest.config.js packages/adapters/minimax-code` | 覆盖 ACP 版本与配置、可用性缓存、进程关闭、SQLite WAL、历史身份、命令与 Skill、用量及子会话只读历史、Turn 空闲超时与进展续时 |
| 首个输出前失败 | macOS arm64，官方 `0.8.4`，隔离数据根、打包插件、本地 HTTP 429 服务 | 两次连续失败均保留原生用量限制消息并返回不同的原生 Turn ref；历史恰为两个失败 Turn，关闭后恢复的 Ref 与实时一致。Host 回归测试验证历史刷新保留实时错误，优先于原生历史中的通用错误 |
| 类型及边界 | `npx tsc -b packages/adapters/minimax-code`、`node tools/check-boundaries.mjs` | 均通过 |
| 预装构建与加载 | `npm run build:typescript`、`npx vitest run --config tests/vitest.config.js packages/host-runtime/test/installed-harness-plugins.test.ts` | 构建预装插件并验证 Host 加载 |
| 真实原生验收 | `0.7.1`、Windows、隔离数据根、本地 HTTP loopback | 验证文本、精确身份、恢复、权限模式与 Model 切换、edit、原生失败和取消。早期组合探测的取消请求未到 loopback，独立流式探测随后验证取消、重叠开始和关闭后开始。分次探测验证真实 shell 审批、冷读与恢复的 edit patch，以及立即作答后的独立 Turn。提问 `44b61cee-78b8-4645-b5db-0297bcc48f43` 与继续 `turn_d4e72991-21a6-425d-8b38-8d632dc76ec2` 的 Ref 跨冷读和恢复一致。Model 和 Thinking 切换通过隔离配置接口验证。认证网关推理、Desktop 和多成员端到端委派尚未验收 |
| 真实原生验收 | macOS arm64，`0.8.3`（Node 22）及 `0.8.4`（Node 24），隔离数据根、本地 HTTP loopback、预装插件 Loader | 两版均通过连接检查、M4/M3 与嵌套 Model 切换、Thinking 和权限模式切换、普通文本、单次 Prompt 内一次提问及独立续跑、冷读与恢复、流式取消、并发拒绝及下一 Prompt。连续两次提问、替换提示和原生忙碌错误的重试标记由 Fixture 验证。此轮未验证 Windows、认证网关推理或 Desktop UI。 |
