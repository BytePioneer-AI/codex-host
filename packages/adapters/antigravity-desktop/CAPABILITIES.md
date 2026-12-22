# Antigravity Desktop 能力清单

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | antigravity-desktop |
| 原生接口与传输方式 | 本地 Sidecar、Desktop Hub、agentapi、Stop Hook |
| 已验证的原生版本 | Windows App 2.41.1 的 agentapi 收发，2.42.0 的 Desktop Hub 目录 |
| 交付范围 | 独立用户插件，受限后端 |
| 参考插件 | Pi 的工厂和输出流、DSH 的终态上报、Antigravity CLI 的身份隔离 |
| 最后验证 | 2026-12-22，Windows，插件 0.1.11 离线回归与隔离 Host 验收。Desktop Hub 2.42.0 只读核对技能目录 |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | manifest.json | 公共插件格式 v1 | |
| A2 | 工厂 | 必做 | P0 | 支持 | src/plugin.ts | 按 Host 独立构造 | |
| A3 | 检查 | 必做 | P0 | 受限 | src/plugin.ts | 检查本机 Sidecar 和 Hook，登录由 App 校验 | |
| A4 | 创建 Session | 必做 | P0 | 受限 | src/plugin.ts | 新建使用 App 为 Sidecar 分配的专属项目 | |
| A5 | 执行 Turn | 必做 | P0 | 受限 | src/session.ts | agentapi 文本、Hub 技能引用和 Stop 终态 | |
| A6 | 取消 | 必做 | P0 | 受限 | src/session.ts | Desktop Hub 的 `CancelCascadeInvocation` 仅针对当前已绑定的请求，Stop 确认终态 | |
| A7 | 只读快照 | 必做 | P0 | 受限 | src/session.ts | 插件回执或导入会话的可见文本。末轮再次活跃时暂缓快照，保留原轮次映射 | |
| A8 | 持久身份 + resume | 必做 | P0 | 受限 | src/session.ts | 按原生对话 ID 和本地记录恢复 | |
| A9 | 错误与并发 | 必做 | P0 | 支持 | src/session.ts | 同一会话串行 | |
| A10 | 关闭 | 必做 | P0 | 支持 | src/session.ts | 结束本地等待，App 继续管理原生会话 | |
| B1 | 切换 Model | 原生有则必做 | P1 | 受限 | src/model-catalog.ts、src/sidecar.ts | 使用原版 Hub 的目录和角色分组。目录失联时提供 agentapi 默认选项。Orchestrator 的执行模型按角色默认值选择 | |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 支持 | src/model-catalog.ts、src/session.ts | 原生分组的可用档位，Orchestrator 用规划模型和档位组合 | |
| B3 | 权限模式 | 原生有则必做 | P1 | 不支持 | — | 权限由 App 管理 | |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 支持 | src/plugin.ts | 明确拒绝 unattended-full-access | |
| B5 | Fork | 原生有则必做 | P1 | 不支持 | — | agentapi 无 fork | |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 不适用 | — | 依赖 B5 | |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 不支持 | — | agentapi 无回滚 | |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 受限 | src/native-import.ts | 按请求标记增量显示工具名，原生参数和结果留在 App | |
| B9 | 审批 | 原生有则必做 | P0 | 不支持 | — | 只能在 App 审批 | |
| B10 | 提问 | 原生有则必做 | P0 | 不支持 | — | 只能在 App 回答交互 | |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 不支持 | — | 无子会话控制接口 | |
| B12 | 自主 Turn | 原生有则必做 | P1 | 不支持 | — | 可在重读时恢复 App 追加的轮次，缺少自主推送接口 | |
| B13 | 会话用量 | 原生有则必做 | P1 | 受限 | src/session.ts | 重放原生日志中的请求，缺少计数时无法显示完整统计 | |
| B14 | 请求级计量 | 原生有则必做 | P2 | 受限 | src/native-import.ts | 从 PLANNER_RESPONSE 读取输入、缓存和输出 | |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | src/session.ts | 普通线程可接收 thread send，无人值守策略拒绝 | |
| B16 | 向下委派 | 原生有则必做 | P2 | 不支持 | — | 外部 App 无受管线程环境注入 | |
| C1 | 展示元数据 | 必做 | P1 | 支持 | manifest.json | 独立名称和链接 | |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | manifest.json | 手动安装和配置说明 | |
| C3 | 版本检查与更新 | 必做 | P1 | 受限 | src/plugin.ts | 读取应用版本，更新留在 App | |
| C4 | 首次安装 | 可选 | P2 | 不支持 | — | 需手动安装 App | |
| C5 | 自定义启动路径 | 条件必做 | P1 | 不适用 | — | 复用运行中的 App | |
| C6 | 会话导入 | 可选 | P2 | 受限 | src/native-import.ts | 只读发现本机主会话、恢复可见文本及续聊 | |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | — | 无全局统计 API | |
| C8 | 账号额度 | 可选 | P2 | 不支持 | — | 无额度 API | |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | package.json | 独立 workspace 构建 | |
| D2 | 预装清单 | 预装时必做 | P1 | 不适用 | — | 用户选择安装 | |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | manifest.json 和 build.mjs | 真实插件 Loader，见验证记录 | |
| D4 | 文档 | 预装时必做 | P1 | 支持 | README.md | 插件文档 | |
| D5 | 其他 | 可选 | P2 | 不适用 | — | 无 UI 分支 | |

## 受限与已知缺口

- A3–A5、B1　目前限本机 Windows 默认安装。检查确认 Sidecar、Hook 配置和授权目录，App 校验模型登录与额度。专用项目由 App 创建，工作目录仅限定来源。支持文本和显式技能引用。按当前型号和档位传递原生 ID。模型发现不完整时，完整目录的下架判断会丢失原选择。`catalog.partial` 允许 Host 展示已列项，恢复时仍传入已存型号和档位。插件无法确认选择时返回可重试的 `unavailable`。agentapi 默认项和旧快捷档在目录恢复后仍可使用，现有型号转换只能映射到菜单中的项目。插件通过 `canRestoreUnlistedModel` 保留这些线程的原生选择。
- A6　Host 通过 Sidecar 请求中断当前轮次，Hub 按原生对话 ID 执行。插件根据日志和现有原生数据库核对本轮绑定和最新输入。核对与中断分两步执行，后台任务可继续运行。Hook 按 `USER_CANCELED` 报告。续聊事件缺少标记时，需有本轮可见终态或该对话的原生执行记录佐证。来自 App 的取消和错误只用隔离事件验证。
- A7–A8　导入和普通会话均从原生日志恢复可见文本，两种会话均优先采用已配对的回执，工具执行前的进度文本不并入最终回答。插件以原生对话 ID 和保存在本机的请求 ID 恢复对应关系。首轮和续聊均先登记再提交，确认记录可用于恢复过期的会话索引。启动时回收已退出进程的未派发登记。进程创建失败或 Hub 明确拒绝时允许重试，接收状态不明时保留原请求。关闭时等候提交确认，App 继续运行。Hook 丢失时保留未决状态，阻止对同一会话重复下发。
- B4、B15–B16　接受普通 `thread send`，复用 Host 的一次性 watch。App 不提供受管子进程身份和无人值守全权限确认。现有 `delegate start` 因执行策略受限，插件直接拒绝。Gemini 主动委派和实际 GPT 父线程唤醒不在已验收范围内。
- C3　只读 Windows 应用版本。最新版本由用户在 App 核对，插件提供手动下载入口。

## 插件外改动

根 `tsconfig.json` 加入项目引用，`package-lock.json` 登记源码工作区。更新 `docs/index.md` 和 `docs/harnesses/capability-boundaries.md` 中的入口与限制。用户插件不加入预装清单。共享 Skill 库增加 Antigravity 来源。Host 通过可选目录字段 `partial` 和 Adapter 方法 `canRestoreUnlistedModel` 恢复暂缺或仅供续聊的选择。Renderer 和原有 Antigravity CLI 沿用现有实现。

## 验证记录

下表的普通收发和群聊实发来自早期版本。原生新会话使用 Sidecar 的专用项目，Host 目录用于线程归档和准入。0.1.6 按原版菜单验收了模型和档位。Orchestrator 的规划与执行参数仅作离线验证。App 内工具调用名称在日志写入后按本轮标记读取，同一调用在流式日志和历史中分别去重。正常、取消和失败 Stop 均支持核对迟到日志。新轮受理后暂时标记用量不完整，结束时按步骤汇总并重新核对完整性。历史或新回合缺少用量、计数变化、等待失败或关闭活动轮次时，插件报告 `usage.history.complete=false`，后续单个回合的完整数据不会补齐先前缺口。

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| 公开会话契约 | `test/session.test.ts` | 11 项通过，含 App 活动导致用量失效及并发快照保护、活动轮次用量状态、会话内刷新、刷新期间的并发保护、取消幂等与拒绝重试、重读时用量去重、用量缺失、模型与档位切换、首次提交、续聊、互斥、关闭、取消与权限拒绝 |
| 原生边界 | `test/stop.test.ts` 和 `test/bridge.test.ts` | 96 项通过，含代理消息的历史归属、日志滞后时的取消保护、HTTP 401 与 403 的迟到确认、代理消息执行边界核对、旧协调器型号重定向、日志前缀缺失与回退后的历史对齐、单行标记、续聊前重新核对原生空闲和日志、Windows 文件占用时的提交去重、目录恢复后沿用原生型号、跨轮未结束的执行记录、数据库读取失败时拦截续聊、原生输入先于日志时的取消保护、目录不可用时的普通文本收发、大段日志后的工具进度、末尾 SDK 提醒、首次读日志时已跨轮、工具报错后取消、导入时还原 Skill 原文、无线程 ID 重试、重复 Stop、跨轮补发最终回复、SQLite 中跨轮取消的归属、无标记续聊的延迟回复、原生新输入后的取消与失败、Windows 命令行转义边界、首轮无标记 Stop、同型号 Orchestrator、无标记续聊的空回复、HTTP 400 后迟到的接收证据、旧型号带 Skill 提交、SDK 提醒、首轮登记超时后的 Stop、App 追加消息后的迟到回执、取消后续聊、原生插话、输入延迟、取消失败重试、延迟取消和失败、无正文终态、Orchestrator 候选记录、agentapi 启动失败、派发前退出、Hub 拒绝与接收不明、延迟回写、实时工具去重、首轮与续聊提交恢复、过期索引、无标记取消、早到与过期的 Stop、残留绑定、Orchestrator 参数、多工作区、App 追加、工具名、编号重置、非目标过滤、终态、工具内容过滤、并发回执、断线、禁用 Hook、管道鉴权与目录校验 |
| 导入历史 | `test/native-import.test.ts` | 6 项通过，含单换行输入的身份、无回执系统输入的快照保护、初次恢复的活动末轮、未知状态、仅输入时的轮次映射、后台活动状态与任务唤醒、流式步骤计数、活动尾轮过滤、导入目录核对、回执前后的轮次 ID、流式工具去重、终态计量、仅有标记的系统输入、错配过滤、取消、无回执的工具步骤、重复编号和用量恢复 |
| 并发恢复 | `test/submission.test.ts` | 2 项通过，传输失败在恢复确认之前和之后写入，已确认的原生身份均保持可用 |
| 原生提交确认 | `test/native-acceptance.test.ts` | 2 项通过，覆盖系统通知与正文引用、同名冲突、项目隔离、日志位置及路径校验 |
| 模型目录 | `test/model-catalog.test.ts` | 6 项通过，覆盖角色配置缺失或不可用时的普通型号、多个协调器、High 的两种后缀和默认档位回退 |
| 入口兼容性 | `test/entrypoint.test.ts`、Node 24.0.0 独立进程 | 直接执行与模块导入、隔离 Host 的中断和重连通过 |
| 构建 | 当前工作区 `tsc -b` 和 `node build.mjs` | 通过，产出独立 ESM 插件、Sidecar 和 Stop Hook |
| 插件加载 | 临时根、真实 Shared Host Loader 和 CLI | 无 Sidecar 时 unavailable，启用后 ready。安装接口读取 App 2.41.1.0 |
| Skill | `test/skills.test.ts` 和 `test/bridge.test.ts` | 8 项技能与空目录测试及普通模型首轮和 Orchestrator 续聊。隔离 Shared Host 的技能列表与模拟 Hub 验证结构化提交，未调用真实模型 |
| 离线恢复 | `test/recover-unsent.test.ts` | 14 项通过，拦截预览后到达的失败标志、核对回执发布中断留下的硬链接、忽略临时文件、摘要缺失时核对原生文件、归档复核、回滚中断后的双链接恢复、导入首次续聊、等价目录、缺失与滞后缓存、首轮与续聊预览、确认、中断后继续归档、并发变动与新活动保护 |
| 隔离取消 | 0.1.10 打包插件、真实 Shared Host、CLI、Sidecar 和 Stop Hook，模拟 agentapi 与本机 HTTP Hub | `turn/interrupt` 和 `thread cancel` 各中断一轮，确认受理与终态分离，拒绝过期取消，重连后第三轮完成 |
| 隔离收发 | 0.1.9 打包插件、真实 Shared Host 和 Sidecar，模拟 agentapi 与 Hub | 新建对话并续聊两次，第三轮前重连。三轮均完成，原生对话与历史轮次 ID 稳定，待处理记录清空 |
| Host 集成 | 仅含测试插件的隔离 Host，通过原生客户端通道创建普通线程，CLI 两轮 send、watch、wait、read | 两轮状态 completed，回复与通知分别匹配，每轮一个客户端完成事件，工作目录保持为空 |
| 原版 App | 2026-12-16，Windows 本机，已登录 App 2.41.1，默认模型，保留原生权限 | 同一原生对话完成两轮，新插件实例恢复并完成第三轮，三轮历史一致 |
| Desktop 成员目录 | 真实客户端通道，按选择器参数列出插件并检查 | 显示名称为 Antigravity Desktop。Sidecar 离线时不可用，在线时 ready |
| 普通线程和群聊 | `desktop-live`，Host 客户端通道、CLI 和真实 App | 三轮对话含重连，每轮一次完成通知。新建 Nova、添加已有 Echo、定向回复、接力、静音与恢复、移出后旧链接零唤醒。四条群回复与原线程轮次对应 |
| 混合群聊 | `desktop-mixed`，官方 Codex 与 Antigravity Desktop 各一个新成员 | 两个方向各完成一次 @ 接力。两边各两轮，四条群回复均能追溯来源。App 的两次回执对应同一原生会话 |
| 验收范围 | Windows 本地 Host 和登录中的原版应用 | 桌面与 Web 的界面点选、原生手动中止、审批和无人值守父线程续轮另验 |
