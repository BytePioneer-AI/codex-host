# 文档目录

本页按长期功能领域列出 `docs/` 的当前文档与历史归档。标记为“方案”“调研”或“历史归档”的内容不代表当前实现。

## 项目入口

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`PRIVACY.md`](PRIVACY.md) | 公开隐私政策：项目独立性、本地存储、Harness 集成、凭据处理与数据删除。 |
| [`project/README.zh-CN.md`](project/README.zh-CN.md) | 中文项目介绍、安装方式和功能概览；维护中文用户入口时阅读。根目录 `README.md` 为英文默认入口。 |
| [`project/领域术语表.md`](project/领域术语表.md) | Harness、Model、Provider、Account、Thread 等领域术语；命名产品和代码概念前阅读。 |
| [`../DESIGN.md`](../DESIGN.md) | 跨端 UI 设计底线、两层表面策略（冷静工作面 / 克制光晕舞台）、共享组件目录与参考实现；修改 Web / Renderer / Console 界面前阅读。 |
| [`development/performance-and-responsiveness.md`](development/performance-and-responsiveness.md) | 本地页面秒开、HTTP/1.1 并发预算、前后端 SWR、60–120fps 交互流畅度规范与可复用原语目录；新增设置页、列表、拖拽/滚动或并发 RPC 前阅读。 |

## Harness 架构与公共能力

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`architecture/harness-plugin-runtime.md`](architecture/harness-plugin-runtime.md) | 当前 Cordis 生命周期、动态目录、插件本地化与额度契约、预装发行及安全边界；修改插件系统时首先阅读。 |
| [`architecture/harness-in-app-auth.md`](architecture/harness-in-app-auth.md) | 外部 Harness 统一站内登录与非反代账号槽位切换：`codexhost/harness/auth`、5 种交互原语、3 种账号模式、Keychain/文件槽位安全约束与 22 个 Harness 覆盖矩阵；修改认证或换号能力时阅读。 |
| [`architecture/harness-plugin-architecture.md`](architecture/harness-plugin-architecture.md) | 插件化目标架构与未完成迁移方案；规划后续解耦时阅读，接口示例不代表当前 API。 |
| [`architecture/harness-command-integration.md`](architecture/harness-command-integration.md) | Harness 原生命令的 Adapter、Host、Renderer 边界；新增命令能力时阅读。 |
| [`architecture/skill-library.md`](architecture/skill-library.md) | Host 统一发现全局与项目 Skill 的目录清单、扫描与刷新、`codexhost/skills/list` 接口，以及 Web/Desktop 以带路径文本引用选用 Skill；修改 Skill 发现或选用时阅读。 |
| [`architecture/custom-agent-roles.md`](architecture/custom-agent-roles.md) | 自定义角色（`角色 / Roles`）的 YAML+Markdown 存储、内置播种、Host RPC、首轮指令注入、不可变 `roleSnapshot`、`--role`/`@role` 委派改写及头像上传与 Web UI 边界；修改角色能力时阅读。 |
| [`architecture/multi-harness-group-chat.md`](architecture/multi-harness-group-chat.md) | 多 Harness 对等群聊（`群聊 / Group Chat`）的房间持久化、`@handle` 代码块免疫路由、16 KiB 游标增量注入、可配置的接力上限、忙时合并与按成员插话、`group read/post` CLI 及 CH Web 侧栏与直跳交互边界；修改群聊能力时阅读。 |
| [`architecture/schedules.md`](architecture/schedules.md) | 共享 Host 定时任务（`Schedules`）的纯函数时区/Cron 契约、本地文件存储、单聊排队合并、首次新建复用与每次新建收纳、群聊解除暂停投递、`codexhost schedule` CLI 与 Agent 防呆护栏、Peer Hub 聚合及 CH Web UI 边界；修改定时能力时阅读。 |
| [`architecture/interactive-ui-cards.md`](architecture/interactive-ui-cards.md) | 会话内交互卡片（`codexhost ui decide` 视觉对比决策卡与 `ui render --mode html` 离线沙箱微应用卡）的契约与独立存储、私有 Skill 与三路首轮轻提示、1:1 节点桥接与群聊内嵌、断网沙箱与受控资产代理及唯一回传边界；修改交互卡片能力时阅读。 |
| [`architecture/artifacts.md`](architecture/artifacts.md) | 持久化产物系统（`Artifacts`）的独立 SQLite/CAS 存储、乐观锁与追加回滚、`codexhost artifact` CLI 与私有 Skill 零污染注入、双容器单 Viewer/视觉并排与卷帘对比/攒批批注/工作区同步及官方 `*.chost.page` 与自带 Cloudflare 双通道分享边界；修改产物能力时阅读。 |
| [`architecture/harness-executable-discovery.md`](architecture/harness-executable-discovery.md) | Harness CLI 的跨平台发现、连接页安装指引和 DSH 特殊连接范围；修改安装指引、发现或启动逻辑时阅读。 |
| [`architecture/harness-session-import.md`](architecture/harness-session-import.md) | 原生会话的本地/远程 Host 导入契约、Broker 转发和恢复边界；扩展导入能力时阅读。 |
| [`architecture/harness-questions.md`](architecture/harness-questions.md) | 外部 Harness 多选提问卡片、原生单选分流、回答归属与生命周期；修改提问交互时阅读。 |
| [`architecture/external-thread-steering.md`](architecture/external-thread-steering.md) | 外部 Thread 按 Session 能力选择原生同轮插入或停止后重发；修改 steering 时阅读。 |
| [`architecture/external-thread-queue.md`](architecture/external-thread-queue.md) | 外部 Thread 跟进消息的 Host 原生 `thread/queue/*`、自动推进与中断暂停；修改排队或 Turn 启动时阅读。 |
| [`architecture/external-thread-side-chats.md`](architecture/external-thread-side-chats.md) | 外部 Thread 的侧边聊天：挂靠 Fork、来源运行中的 Fork、边界消息暂存并随下一个 Turn 交付，以及列表、历史与删除规则；修改侧边聊天或 Fork 时阅读。 |
| [`architecture/cross-harness-handoff.md`](architecture/cross-harness-handoff.md) | 跨 Harness 上下文交接：16 KB 规则打包、`codexhost/thread/handoff` 四向双通道注入、跨官方/外部元数据持久化，以及 Web 与 Desktop 的入口和交接分割线；修改跨 Agent 交接时阅读。 |
| [`architecture/host-client-channel.md`](architecture/host-client-channel.md) | GUI、Web 与 App 共享原生 Codex／外部 Harness 的生命周期、认证通道、事件驱动快照、交互仲裁及恢复边界。 |
| [OpenSpec：状态刷新与轮询优化](../openspec/changes/archive/2026-11-12-reduce-redundant-state-polling/proposal.md) | Web 目录与组织状态分别校验，远程设置页和 Console 按可见性降频；查看方案、实现进度与验收边界时阅读。 |
| [`architecture/gui-web-shared-state-design.md`](architecture/gui-web-shared-state-design.md) | 共享 Host 的官方 Codex 与外部 Thread 所有权、存储边界、启动发现及生命周期；不提供旧 standalone 迁移。 |
| [`architecture/external-thread-media.md`](architecture/external-thread-media.md) | 外部 Thread 中本地图片的 Desktop 加载条件、Agent 消息媒体路径改写和用户消息图片附件还原；修改媒体显示或排查图片不显示时阅读。 |
| [`architecture/delegation-titles.md`](architecture/delegation-titles.md) | 委派子会话标题、子任务显示名、创建快照与重试边界。 |
| [`architecture/delegation-defaults.md`](architecture/delegation-defaults.md) | 双端共用委派设置页的按需目录读取、共享偏好存储与委派默认模型解析优先级边界。 |
| [`architecture/delegation-worktrees.md`](architecture/delegation-worktrees.md) | CLI 与 HTTP/MCP 委派创建独立 Git worktree 的目录、HEAD 基线、返回字段、状态校验与失败保留边界。 |
| [`architecture/delegation-thread-list.md`](architecture/delegation-thread-list.md) | 委派 CLI 列表的跨工作树查询、每行的模型档位与在跑轮次、共享 catalog、独立来源分页、查询绑定与活列表一致性边界。 |
| [`architecture/desktop-ui-extensions.md`](architecture/desktop-ui-extensions.md) | 统一 Host 扩展架构：共享 Host 单实例后端、跨端 `page`、`desktop`/`web` 宿主注入、`manifestVersion: 2`、`codexhost/extensions/*` RPC 与安全边界。 |
| [`architecture/web-thread-tree.md`](architecture/web-thread-tree.md) | Web 侧栏会话树：委派关系决定的显示父 Thread、Host 树接口、祖先补齐、归档级联、排序与置顶规则；修改侧栏层级或委派显示时阅读。 |
| [`architecture/thread-watch.md`](architecture/thread-watch.md) | 一次性 Thread 停下或等待回答通知（`thread watch`）与 `thread send --mailbox` 信箱的模型、结果、送达与边界；修改委派跟进、通知或信箱时阅读。 |
| [`architecture/external-clients.md`](architecture/external-clients.md) | 同用户 CLI 自动认证、命名客户端登记、本机监听、Thread 引用、调试导出、事件日志与 MCP；修改外部接入时阅读。 |
| [`architecture/delegation-questions.md`](architecture/delegation-questions.md) | 委派问题（`pendingQuestions`/`thread answer`）的来源、唯一状态、回答与失效语义；修改子 Agent 提问交互时阅读。 |
| [`architecture/official-traffic-ownership.md`](architecture/official-traffic-ownership.md) | Host 只截获自身流量、其余原样转发官方的归属判别与例外；修改请求路由或参数校验时阅读。 |
| [`architecture/app-server-transport.md`](architecture/app-server-transport.md) | 原生大历史响应的 WebSocket 与 JSONL 传输边界；排查任务加载、消息大小和转发性能时阅读。 |
| [`architecture/turn-activity-folding.md`](architecture/turn-activity-folding.md) | 回合过程折叠、同轮多条正式回复、Antigravity 原生回复边界与 `final_answer` 推断规则；修改消息阶段或排查回复折叠时阅读。 |
| [`architecture/acp-layer-follow-up.md`](architecture/acp-layer-follow-up.md) | 共享 ACP 层的抽取条件与边界；出现第二个适合共享实现的生产 ACP Harness 时阅读。 |
| [`architecture/acp-implementation-research.md`](architecture/acp-implementation-research.md) | ACP 实现事实记录：本地插件分布、重复职责、会话与进程关系及证据边界；不包含改造方案。 |

## Harness 专项

[能力表边界](harnesses/capability-boundaries.md)记录各 Harness 的接入条件、Kimi 动态 Thinking 与后台通知回复、Cursor 的单向委派，以及 Pi 权限模式、Antigravity ACP 审批/派生/压缩等边界。

### Antigravity

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/antigravity/antigravity-tool-approval.md`](harnesses/antigravity/antigravity-tool-approval.md) | `agy acp` 权限模式、原生 `session/request_permission` 工具审批与 `elicitation/create` 提问边界；修改权限或交互时阅读。 |
| [`harnesses/antigravity/antigravity-subagents.md`](harnesses/antigravity/antigravity-subagents.md) | `agy acp` 原生 Subagent 生命周期、`conversation_summaries.db` 状态观测、Transcript 和公共投影；修改 Subagent 支持时阅读。 |
| [`harnesses/antigravity/antigravity-question-interaction-postmortem.md`](harnesses/antigravity/antigravity-question-interaction-postmortem.md) | 历史归档：早期 PrintMode 下 Ask Question 失败复盘与旧 Hook 桥记录（现行实现已改用原生 ACP `elicitation/create`）。 |

### Claude Code

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/claude-code/claude-code-plan-mode.md`](harnesses/claude-code/claude-code-plan-mode.md) | Claude Code 规划模式、计划退出确认与权限状态边界；修改 Plan Mode 时阅读。 |
| [`harnesses/claude-code/claude-code-thinking.md`](harnesses/claude-code/claude-code-thinking.md) | 思考摘要的实时流式显示、外层进度说明和历史投影；修改 Thinking 或 Narration 显示时阅读。 |
| [`harnesses/claude-code/claude-code-edit-recovery.md`](harnesses/claude-code/claude-code-edit-recovery.md) | 最后一条消息编辑后的独立 Session、空历史保留和关闭语义；修改编辑恢复时阅读。 |
| [`harnesses/claude-code/claude-code-background-terminals.md`](harnesses/claude-code/claude-code-background-terminals.md) | Claude 后台命令作为 Desktop 后台终端：原生通知结算、实时输出、历史叠加与所有权；修改后台命令时阅读。 |
| [`harnesses/claude-code/claude-code-steer.md`](harnesses/claude-code/claude-code-steer.md) | Claude Code `priority: "next"` 同轮插入、接受条件和历史分轮；修改运行中插入时阅读。 |
| [`harnesses/claude-code/claude-code-native-title.md`](harnesses/claude-code/claude-code-native-title.md) | Claude Code 原生标题读取、`nativeAutoTitle` 与 `session.title.changed` 发布时机；修改会话标题时阅读。 |

### CodeBuddy、WorkBuddy 与 Cursor

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/codebuddy/codebuddy-harness-integration.md`](harnesses/codebuddy/codebuddy-harness-integration.md) | CodeBuddy 原生 ACP 插件、生命周期和能力边界；维护 CodeBuddy Adapter 时阅读。 |
| [`harnesses/workbuddy/workbuddy-harness-integration.md`](harnesses/workbuddy/workbuddy-harness-integration.md) | WorkBuddy 国际版与国内版两个 Harness 的内置 CLI 公开 ACP 集成、发行与认证隔离和 Desktop 私有运行时边界；维护 WorkBuddy Adapter 时阅读。 |
| [`harnesses/cursor/cursor-cli-experimental.md`](harnesses/cursor/cursor-cli-experimental.md) | 实验性 Cursor CLI ACP 插件及能力限制；维护 Cursor Adapter 或发行接入时阅读。 |

### Command Code

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/command-code/command-code-harness-integration.md`](harnesses/command-code/command-code-harness-integration.md) | Command Code 预装 ACP 插件：模型、Effort、权限模式、Taste 原生沿用、只读 V3 历史、Turn 身份与能力边界；维护 Command Code Adapter 时阅读。 |

### Devin

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/devin/devin-cli-acp-integration.md`](harnesses/devin/devin-cli-acp-integration.md) | Devin CLI 原生 ACP 插件、动态 Thinking 配置、Turn 身份与能力边界；维护 Devin Adapter 时阅读。 |

### Doubao

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/doubao/doubao-harness-integration.md`](harnesses/doubao/doubao-harness-integration.md) | 豆包 CLI（`doubao acp serve`）预装 ACP 插件：登录检测、模型与推理强度、权限模式与无人值守、Turn 身份、导入与能力边界；维护 Doubao Adapter 时阅读。 |

### DeepSeek Harness

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/deepseek/dsh-edit-recovery.md`](harnesses/deepseek/dsh-edit-recovery.md) | DSH 原生停止确认、消息修订、V4 Fork、版本化 checkpoint 和补写工具结果的显示；修改恢复流程时阅读。 |
| [`harnesses/deepseek/dsh-version-validation.md`](harnesses/deepseek/dsh-version-validation.md) | DSH 支持范围与最低版本、各版本源码审计、真实 CLI Gate 与探测证据、限时提问的迟到回答边界；变更版本范围或 Gate 时阅读。 |

### Hermes

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/hermes/hermes-capabilities.md`](harnesses/hermes/hermes-capabilities.md) | Hermes Gateway-only 会话、提问、Thinking、精确派生、协作发现及原生只读导入边界；维护 Hermes Adapter 时阅读。 |

### Kiro CLI

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/kiro/kiro-harness-integration.md`](harnesses/kiro/kiro-harness-integration.md) | Kiro CLI ACP v3 预装插件：轻量可用性探测、站内社交/Pro 登录与 `auth_kv` 隔离、流式思考、原生 Fork/回滚、无状态历史快照、账号额度、`update` 更新管理与无人值守边界；维护 Kiro Adapter 时阅读。 |

### MiniMax Code

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/minimax-code/minimax-code-harness-integration.md`](harnesses/minimax-code/minimax-code-harness-integration.md) | MiniMax Code 独立 ACP 用户插件、原生 Turn 身份与只读历史；构建插件或维护 Adapter 时阅读。 |

### Meta Muse (`muse-app`)

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/muse-app/muse-app-harness-integration.md`](harnesses/muse-app/muse-app-harness-integration.md) | Meta Muse（`muse.ai`）纯 Node 预装云端插件：HTTPS 控制面、`Noise_XX` 加密网关、多账号 Cookie/临时浏览器登录、Sentinel 出网审批、会话导入与无本地 `cwd` 边界；维护 `muse-app` Adapter 时阅读。 |

### OpenAI Dots (`openai-dots`)

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/openai-dots/openai-dots-harness-integration.md`](harnesses/openai-dots/openai-dots-harness-integration.md) | OpenAI Dots（`chatgpt.com/dots`）纯 Node 预装云端插件：只读复用本机 `$CODEX_HOME/auth.json`、固定云端模型、Calpico 房间与 Celsius 实时推送/自适应轮询、主 Dot 置顶导入及 WHAM 只读额度查询；维护 `openai-dots` Adapter 时阅读。 |

### OpenCode 与 Pi

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/opencode/opencode-harness-integration-analysis.md`](harnesses/opencode/opencode-harness-integration-analysis.md) | OpenCode v1/v2 兼容范围、版本选择、原生接口与验证边界；维护 OpenCode Adapter 时阅读。 |
| [`harnesses/opencode/opencode-edit-recovery.md`](harnesses/opencode/opencode-edit-recovery.md) | OpenCode 原生 Fork 编辑恢复和取消终态语义；修改编辑或取消时阅读。 |
| [`opencode-streaming.md`](opencode-streaming.md) | OpenCode 空 Part 身份与文本、推理增量投影；维护流式输出时阅读。 |
| [`harnesses/pi/pi-edit-recovery.md`](harnesses/pi/pi-edit-recovery.md) | Pi 空历史编辑、原生文件发布和生命周期 Gate；修改 Pi 恢复时阅读。 |
| [`harnesses/pi/pi-subagents.md`](harnesses/pi/pi-subagents.md) | Pi 的 gotgenes / nicobailon 子代理身份、实时状态、只读子会话与适配边界。 |
| [`harnesses/pi/pi-fast.md`](harnesses/pi/pi-fast.md) | Pi Codex Fast 闪电开关、别名 Provider 能力判定、自动加载和 priority 请求边界。 |
| [`harnesses/pi/pi-progress.md`](harnesses/pi/pi-progress.md) | Pi 可见通知、重试状态、流式完成态核对及历史恢复边界。 |
| [`harnesses/pi/pi-steer.md`](harnesses/pi/pi-steer.md) | Pi 原生插话窗口、拒绝与未知回执、历史和实机 Gate。 |
| [`harnesses/pi/pi-native-title.md`](harnesses/pi/pi-native-title.md) | Pi 原生会话名（`get_state.sessionName` / `session_info_changed`）透传为侧栏标题、不声明 `nativeAutoTitle` 的原因与发布时机；修改会话标题时阅读。 |

### OMP

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/omp/omp-interactions.md`](harnesses/omp/omp-interactions.md) | OMP 原生提问、审批、选项说明和超时语义；维护 OMP 交互时阅读。 |
| [`harnesses/omp/omp-steer.md`](harnesses/omp/omp-steer.md) | OMP 原生插话窗口、拒绝与未知回执、历史和实机 Gate。 |

### Grok

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/grok/subagent-status-and-model.md`](harnesses/grok/subagent-status-and-model.md) | Grok Subagent 状态、Model、Transcript 与 Desktop 投影；修改 Grok Subagent 时阅读。 |
| [`harnesses/grok/questions.md`](harnesses/grok/questions.md) | Grok 原生单选、多选和自由输入的 ACP 接线、答案回传、撤回与验证边界。 |
| [`harnesses/grok/permission-modes.md`](harnesses/grok/permission-modes.md) | Grok 会话内权限切换、原生生效确认、失败处理与验证范围。 |

### Grok Bot

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/grok-bot/grok-bot-harness-integration.md`](harnesses/grok-bot/grok-bot-harness-integration.md) | Grok Bot（`grok.com/bot`）纯 Node ConnectRPC 预装插件：PKCE/双租户刷新、账号级共享 Watch 流与降级轮询、4 类审批与提问、多 Bot 导入及云端边界；维护 Grok Bot Adapter 时阅读。 |

### Copilot

| 文档 | 内容 |
| --- | --- |
| [`harnesses/copilot/copilot-harness-integration.md`](harnesses/copilot/copilot-harness-integration.md) | 官方 SDK/headless stdio、原生登录、稳定历史与派生、接收委派和当前验证限制。 |

### ZCode

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/zcode/zcode-harness-integration.md`](harnesses/zcode/zcode-harness-integration.md) | 直连已装 ZCode Desktop 的 Agent CLI、Start Plan／个人 Coding Plan 账号接入、自定义 Provider、常驻验证页与验证边界；安装或维护 ZCode Adapter 时阅读。 |

### Qwen Code

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`harnesses/qwen/qwen-code-harness-integration.md`](harnesses/qwen/qwen-code-harness-integration.md) | 官方 `@qwen-code/sdk` 的 Query 生命周期、模型与权限模式、交互投影、Transcript 恢复及当前能力边界；维护 Qwen Code Adapter 时阅读。 |

## 独立 Web 应用

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`product/network-proxy.md`](product/network-proxy.md) | 设置页中的应用级 HTTP(S) 代理：优先级、绕过名单、生效时机与覆盖范围。 |
| [`product/web-remote-access.md`](product/web-remote-access.md) | 局域网、Tailscale、Relay 与自备隧道连接（2×2 主方式网格）、移动端引导（Android APK / iOS Safari）、自动证书、可信代理与信任边界。 |
| [`product/multi-remote-peers.md`](product/multi-remote-peers.md) | 多远端 `codexhost web` 主机聚合（Peer Hub）：`/api/peer/v1/*` 契约、`remote-peers-v1.json` 存储、本机管理权限与 SSRF 防护、事件流过滤与统一多主机 UI。 |
| [`product/self-hosted-relay.md`](product/self-hosted-relay.md) | 自建 Relay：Compose 从源码构建、通配 DNS、443 自动证书与电脑端连接。 |
| [`product/web-ui-extensions.md`](product/web-ui-extensions.md) | DSH Web 插件安装、原生前后端运行、资源路由、启停、依赖检查、恢复与原包验证边界；使用或维护界面扩展时阅读。 |
| [`proposals/ui-extension-plugins.md`](proposals/ui-extension-plugins.md) | 界面扩展目标方案与分步状态：Harness 与界面插件分类、统一管理、DSH 纯 Web 首期范围，以及原生插件和 Codex GUI 分端接入背景。 |
| [`proposals/web-native-extensions.md`](proposals/web-native-extensions.md) | Web 原生扩展 Phase 1 契约：v2 清单、双轨管理、浏览器宿主、Node 后端和市场索引；包含三路并行实现的分工与接口。 |
| [`product/standalone-web.md`](product/standalone-web.md) | 同仓库 Web/PWA、Electron 独立原生桌面壳、桌面壳缩放、全局后退/前进历史、默认桌面路由、Desktop 已有 SSH / Remote Control / WSL 会话、GUI/Web 共享偏好、源码构建、启动隔离及验收限制；开发 Web 或桌面入口时阅读。 |
| [`../apps/android-shell/README.md`](../apps/android-shell/README.md) | Android 轻量原生 APK 壳：免 GMS、多电脑管理、扫码配对、同源 WebView 隔离、构建与安全说明。 |
| [`product/web-ios-keyboard-composer-alignment.md`](product/web-ios-keyboard-composer-alignment.md) | 待解决问题：iOS Safari 软键盘下输入框与屏幕底部不贴合的实测数据、根因（页面被 iOS 多滚、`visualViewport` 不可用）、无效做法与备选方向；处理手机键盘布局前阅读。 |
| [`../packages/remote-relay/README.md`](../packages/remote-relay/README.md) | 独立 Relay 的启动参数、部署要求、控制证书重载、协议与流量限制、元数据日志和本机验证；自建 Docker 部署见产品文档。 |
| [`proposals/herdr-core-terminal-backend.md`](proposals/herdr-core-terminal-backend.md) | 暂缓实施的终端后台调研：现有 DSH/xterm 路径、Herdr Core 原生契约、输入确认缺口、独立进程生命周期及候选迁移与验收边界。 |

## 账号与 Desktop 产品接入

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`product/multi-agent-delegation.md`](product/multi-agent-delegation.md) | 输入框 `#` 委派、跨会话引用与完成通知的使用介绍和截图；介绍多 Agent 协作用法时阅读。 |
| [`product/harness-schedules.md`](product/harness-schedules.md) | 设置侧栏直达官方任务页，原生弹窗选择 Harness 与可选本地工作区，会话侧栏显示归属图标；复用 Desktop 本地固定聊天调度。 |
| [`product/codex-accounts.md`](product/codex-accounts.md) | 设置页中的原生账号与额度布局、外部 Harness 不受 Codex 额度门限制、手动导入 Pi 及导入记录管理；修改账号 UI、发送额度门、查询或凭证导入链路时阅读。 |
| [`product/usage-metering.md`](product/usage-metering.md) | 外部 Harness 与官方 Codex 的会话用量、插件可选能力、实时刷新、费用、缓存命中、首字延迟及速度限制；修改计量、价格表或 `pricing.json` 时阅读。 |
| [`product/release-announcement.md`](product/release-announcement.md) | 升级后弹出的更新公告：内容来自当前版本 GitHub Release 正文的主题、两端共用的已读记录、离线与手动查看；修改公告或 Release Notes 模板时阅读。 |
| [`product/usage-statistics.md`](product/usage-statistics.md) | 控制台与 Desktop 内置设置的全局用量统计：独立 Codex 统计插件、各 Harness 原生会话去重、按模型 ID 读时计价与缓存；新增读取器或修改统计口径时阅读。 |
| [`product/product-telemetry.md`](product/product-telemetry.md) | 匿名产品统计与远程访问渠道上报：采集字段白名单、绝不采集红线、本地随机匿名 ID、日切与增量去重及关闭方式。 |
| [`product/codex-native-account-switching-design.md`](product/codex-native-account-switching-design.md) | 移除 Codex 多账号切换后的只读边界；修改 Codex 认证或账号路由时阅读。 |
| [`architecture/renderer-settings-styling.md`](architecture/renderer-settings-styling.md) | 设置页 Tailwind CSS 使用边界、构建方式与编写规则；新增或改版设置页界面时阅读。 |
| [`operations/codex-desktop-upgrade-diagnosis-playbook.md`](operations/codex-desktop-upgrade-diagnosis-playbook.md) | Desktop 更新后 Renderer、Bridge、Agent、Model、语言设置异常及输入性能的诊断流程，含 26.1027 主进程 Manager 路由；兼容性与交互性能回归时阅读。 |

## 平台、进程与远程运行

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`platforms/linux/linux.zh-CN.md`](platforms/linux/linux.zh-CN.md) | Linux 安装、兼容性、进程所有权和诊断的中文说明；维护 Linux 支持时阅读。 |
| [`platforms/linux/linux.md`](platforms/linux/linux.md) | Linux 安装与诊断的英文说明；修改对应中文说明时同步核对。 |
| [`platforms/remote/remote-ssh-host.zh-CN.md`](platforms/remote/remote-ssh-host.zh-CN.md) | SSH 远程使用教程：安装、添加连接、选择工具、更新和常见问题。 |
| [`platforms/remote/remote-ssh-host.md`](platforms/remote/remote-ssh-host.md) | SSH 远程使用教程的英文版；修改对应中文教程时同步核对。 |
| [`platforms/remote/remote-control-host.zh-CN.md`](platforms/remote/remote-control-host.zh-CN.md) | 在被控 Windows 主机运行 Harness 的 Remote Control 说明；修改该链路时阅读。 |
| [`platforms/remote/remote-control-host.md`](platforms/remote/remote-control-host.md) | Remote Control Harness Host 的英文说明；修改对应中文说明时同步核对。 |
| [`platforms/macos/macos-native-tools.md`](platforms/macos/macos-native-tools.md) | macOS Browser 与 Computer Use 辅助 app-server 路由；修改原生工具兼容性时阅读。 |
| [`platforms/macos/native-aqua-broker.md`](platforms/macos/native-aqua-broker.md) | 在 macOS Aqua 会话运行远程原生 Harness 插件的 Broker；修改 Broker 时阅读。 |
| [`platforms/macos/macos-process-observation.md`](platforms/macos/macos-process-observation.md) | macOS shim 与 Host / Web 监管的进程树观察、扫描时机、路径读取优化与安全不变量；修改进程监管时阅读。 |
| [`platforms/windows/windows-tool-compatibility.md`](platforms/windows/windows-tool-compatibility.md) | Windows Browser Use、Computer Use 和辅助进程路由；修改 Windows 原生工具支持时阅读。 |
| [`platforms/windows/desktop-proxy.md`](platforms/windows/desktop-proxy.md) | 通过 CodexHost 为 Windows 官方 Codex Desktop 单独配置 Chromium 代理。 |

## 维护

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`operations/remote-thread-read.md`](operations/remote-thread-read.md) | 通过现有 Desktop 远程连接跨 Harness 读取会话；包含部署要求、分页、响应大小与超时限制。 |
| [`operations/host-runtime-log.md`](operations/host-runtime-log.md) | Host Runtime 日志的位置、内容与边界，以及 Web／Host 会话目录性能日志的按需开关和 Server-Timing；排查崩溃或慢查询时阅读。 |
| [`operations/codexhost-console.md`](operations/codexhost-console.md) | 本地控制台的静默随启、故障救援弹出、页面功能、停止服务、`app` / `launch-prefs` 命令、诊断、安全与更新边界；排查启动失败或维护控制台时阅读。 |
| [`operations/environment-variables.md`](operations/environment-variables.md) | 面向用户与运维/自托管部署的 `CODEXHOST_*` 环境变量参考、默认值及 UI/持久化替代项；查阅或新增环境变量前阅读。 |
| [`NOTICE.md`](NOTICE.md) | Web 控制台打开或刷新时读取的项目公告，含显示开关、标题、类型与正文；默认关闭，发布规则见控制台文档。 |
| [`operations/repository-maintenance.md`](operations/repository-maintenance.md) | PR 标签、CI 评论和发布前检查自动化；修改仓库自动化时阅读。 |

## 待评估方案与问题调查

这些文档记录尚未实施或未批准的方案，不应作为当前能力说明。

| 文档 | 内容与阅读时机 |
| --- | --- |
| [`proposals/documentation-system-research.md`](proposals/documentation-system-research.md) | 官方开发者工具文档体系调研、六种文档载体比较，以及 codexhost 信息架构、能力/CLI 生成、文档 CI 和中英文维护建议；不代表已实施。 |
| [`proposals/external-harness-idle-unload-proposal.md`](proposals/external-harness-idle-unload-proposal.md) | 外部 Harness 空闲释放与恢复方案、实现进展及验证边界；评估闲置资源回收时阅读。 |
| [`proposals/Reasoning 实时预览与持久 Transcript 的后续方案.md`](proposals/Reasoning%20实时预览与持久%20Transcript%20的后续方案.md) | Reasoning 实时预览与持久留痕方案；规划 Reasoning 展示时阅读。 |
| [`proposals/外部 Harness 回合文件变更汇总问题与后续方案.md`](proposals/外部%20Harness%20回合文件变更汇总问题与后续方案.md) | Turn 文件变更重复汇总问题、语义分层和候选方案；设计净 diff 时阅读。 |
| [`proposals/独立 Web 控制台方案.md`](proposals/独立%20Web%20控制台方案.md) | 不依赖 Codex 启动的本地控制台：方案、第一阶段实现与后续阶段；扩展控制台时阅读。 |
| [`proposals/relay-v2-pinned-ip-mobile-nodes.md`](proposals/relay-v2-pinned-ip-mobile-nodes.md) | Relay v2 移动端免备案裸 IP 高位端口 SPKI 节点方案：双轨分流、`pinnedNodes[]` 目录安全边界、`window.__codexhostNativeRelayTransport` v1 跨端契约、iOS `Network.framework` / Android OkHttp 实现与四阶段路线。 |
| [`proposals/account-and-cloud-sync.md`](proposals/account-and-cloud-sync.md) | 轻量账号体系（CF Workers + D1 + R2，纯 OAuth + Device Code）与基础配置云同步方案：Ed25519 离线验签 `relayToken`、Relay v2 `u:<userId>` / `h:<hostId>` 双轨配额、可插拔 `SyncStorageBackend` 与 Web UI 账号同步设置。 |
| [`proposals/unified-client-entrypoints-roadmap.md`](proposals/unified-client-entrypoints-roadmap.md) | 统一用户入口收口、单安装包双桌面模式（自有薄壳 + 托盘 + 官方 Codex Desktop 共存）、Console 退居幕后及 Android 轻量 APK / iOS PWA 移动端路线图；路线图与分阶段边界参考。 |

## 历史归档

历史归档只用于追溯决策，不代表当前实现。

### Codex Desktop 兼容性事故

| 文档 | 内容 |
| --- | --- |
| [`archive/codex-desktop-incidents/26.814-compatibility-debt.md`](archive/codex-desktop-incidents/26.814-compatibility-debt.md) | Desktop 26.814 导致 Renderer Request Bridge 和 Agent/Model 路由异常的事故记录。 |
| [`archive/codex-desktop-incidents/26.908-request-manager-wrapper.md`](archive/codex-desktop-incidents/26.908-request-manager-wrapper.md) | Desktop 26.908 Request Manager Fiber 包装导致连接检查失败的事故记录。 |
| [`archive/codex-desktop-incidents/26.930-dots-cloud-composer-submission.md`](archive/codex-desktop-incidents/26.930-dots-cloud-composer-submission.md) | Desktop 26.930 上 Dots（Orbit 云房间）composer 被 codexhost 0.12.1 误挂载后拦截消息提交的事故记录。 |

### Harness 接入与发现

| 文档 | 内容 |
| --- | --- |
| [`archive/deepseek-integration/deepseek-harness-integration-analysis.md`](archive/deepseek-integration/deepseek-harness-integration-analysis.md) | DeepSeek Harness 接入前后的接口调研和分阶段实施分析。 |
| [`archive/grok-integration/grok-cli-adapter-integration.md`](archive/grok-integration/grok-cli-adapter-integration.md) | Grok CLI 通过 ACP 接入 HarnessAdapter 的早期架构与能力分析。 |
| [`archive/grok-integration/grok-build-fork-integration.md`](archive/grok-integration/grok-build-fork-integration.md) | Grok 原生 Session Fork 协议、边界和实施前验证结论。 |
| [`archive/harness-discovery-pre-2df7058/README.md`](archive/harness-discovery-pre-2df7058/README.md) | 统一 Harness discovery 实施前材料的归档说明和使用规则。 |
| [`archive/harness-discovery-pre-2df7058/01-desktop-install-discovery-notes.md`](archive/harness-discovery-pre-2df7058/01-desktop-install-discovery-notes.md) | 早期 Desktop 与 codexhost 原生安装发现分析。 |
| [`archive/harness-discovery-pre-2df7058/02-per-adapter-harness-discovery-notes.md`](archive/harness-discovery-pre-2df7058/02-per-adapter-harness-discovery-notes.md) | 公共发现包实施前各 Adapter 独立发现 CLI 的代码形态。 |
| [`archive/harness-discovery-pre-2df7058/03-invalidated-conclusions.md`](archive/harness-discovery-pre-2df7058/03-invalidated-conclusions.md) | 已失效或需要限定条件的早期结论与当前事实。 |
