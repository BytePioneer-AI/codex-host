# Antigravity Desktop 能力清单

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | antigravity-desktop |
| 原生接口与传输方式 | 本地 Sidecar、Desktop Hub、agentapi、Stop Hook |
| 已验证的原生版本 | Windows App 2.41.1 的 agentapi 收发，2.42.0 的 Desktop Hub 目录 |
| 交付范围 | 独立用户插件，受限后端 |
| 参考插件 | Pi 的工厂和输出流、DSH 的终态上报、Antigravity CLI 的身份隔离 |
| 最后验证 | 2026-12-23，Windows，插件 0.1.20 离线回归与隔离 Host 验收。Desktop Hub 2.42.0 只读核对技能目录和待答问题 |

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | manifest.json | 公共插件格式 v1 | |
| A2 | 工厂 | 必做 | P0 | 支持 | src/plugin.ts | 按 Host 独立构造 | |
| A3 | 检查 | 必做 | P0 | 受限 | src/plugin.ts | 检查本机 Sidecar 和 Hook，登录由 App 校验 | |
| A4 | 创建 Session | 必做 | P0 | 受限 | src/plugin.ts | 新建使用 App 为 Sidecar 分配的专属项目 | |
| A5 | 执行 Turn | 必做 | P0 | 受限 | src/session.ts | agentapi 文本、Hub 技能引用和 Stop 终态 | |
| A6 | 取消 | 必做 | P0 | 受限 | src/session.ts | Desktop Hub 的 `CancelCascadeInvocation` 按对话 ID 执行，插件核对绑定请求，由 Stop 或后台任务终态和主会话空闲状态确认中断 | |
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
| B10 | 提问 | 原生有则必做 | P0 | 受限 | src/native-questions.ts | 活动轮次的原生提问支持选项与自由输入，重启前已在等待的问题需回 App 作答 | |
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
- A6　Host 通过 Sidecar 请求中断当前轮次，Hub 按原生对话 ID 执行。插件根据日志和现有原生数据库核对本轮绑定和最新输入。核对后到中断执行前，原生代理若启动新一轮，可能受到该次取消影响。主代理仍在执行时，后台任务可继续运行。主代理已正常结束时，可按步骤停止本轮普通后台命令，按对话 ID 停止本轮创建的活跃直属子代理及其后台任务。等待对应的执行记录和主会话空闲状态确认中断，重试只中断首次核对的目标中仍在执行的任务。若原命令追加完成或取消事件，保留主代理结束位置，再核对原生执行记录。归属不明或有嵌套代理活动时，保留请求。Hook 按 `USER_CANCELED` 报告。续聊事件缺少标记时，需有本轮可见终态或该对话的原生执行记录佐证。来自 App 的取消和错误只用隔离事件验证。
- A7–A8　导入和普通会话均从原生日志恢复可见文本，两种会话均优先采用已配对的回执，工具执行前的进度文本不并入最终回答。插件以原生对话 ID 和保存在本机的请求 ID 恢复对应关系。导入日志只剩部分历史且无法核实首轮时，插件暂停对齐并保留已有映射。首轮和续聊均先登记再提交，确认记录可用于恢复过期的会话索引。启动时回收已退出进程的未派发登记。进程创建失败或 Hub 明确拒绝时允许重试，接收状态不明时保留原请求。关闭时等候提交确认，App 继续运行。连续 30 分钟没有新进展时结束本地等待。Hook 丢失时保留未决状态，阻止对同一会话重复下发。迟到回执可恢复，原生截断的成功回复经双日志核对后显示完整正文。同轮后台任务完成引出的补充答复和此前的答复按顺序显示在同一条消息中。
- B4、B15–B16　接受普通 `thread send`，复用 Host 的一次性 watch。App 不提供受管子进程身份和无人值守全权限确认。现有 `delegate start` 因执行策略受限，插件直接拒绝。Gemini 主动委派和实际 GPT 父线程唤醒不在已验收范围内。
- C3　只读 Windows 应用版本。最新版本由用户在 App 核对，插件提供手动下载入口。

## 插件外改动

根 `tsconfig.json` 加入项目引用，`package-lock.json` 登记源码工作区。更新 `docs/index.md` 和 `docs/harnesses/capability-boundaries.md` 中的入口与限制。用户插件不加入预装清单。共享 Skill 库增加 Antigravity 来源。Host 通过可选目录字段 `partial` 和 Adapter 方法 `canRestoreUnlistedModel` 恢复暂缺或仅供续聊的选择。Renderer 和原有 Antigravity CLI 沿用现有实现。

## 验证记录

0.1.20 增加命令与子代理部分取消后重试、命令终态追加、同一步更新保留报告的回归用例。隔离 Host 使用模拟的原生接口，覆盖题组作答、多选、外部作答、待答时停止、后台重试、补充答复、同线程续聊及冷启动重读。0.1.19 覆盖导入日志丢失前缀、只读预览和含标记文本的任务通知。0.1.18 覆盖活动轮次原生提问、答复校验、外部作答和取消。0.1.17 在隔离环境验证了主代理结束后的直属子代理和后台命令取消、失败重试和回执恢复。0.1.16 验证了同轮后台任务完成前后的正文合并、实时接收和重启重读。0.1.15 验证了子代理回报、后台服务、日志裁剪、系统通知、回执发布重试和本地等待异常恢复。0.1.14 在 Windows 上验证了会话、原生边界、导入历史、并发恢复和原生提交确认，共 134 项。表内其他单元测试及普通收发、群聊实发沿用早期版本的验证记录。原生新会话使用 Sidecar 的专用项目，Host 目录用于线程归档和准入。0.1.6 按原版菜单验收了模型和档位。Orchestrator 的规划与执行参数仅作离线验证。App 内工具调用名称在日志写入后按本轮标记读取，同一调用在流式日志和历史中分别去重。正常、取消和失败 Stop 均支持核对迟到日志。新轮受理后暂时标记用量不完整，结束时按步骤汇总并重新核对完整性。历史或新回合缺少用量、计数变化、等待失败或关闭活动轮次时，插件报告 `usage.history.complete=false`，后续单个回合的完整数据不会补齐先前缺口。

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| 公开会话契约 | `test/session.test.ts` | 12 项通过，覆盖型号与档位、首次提交、续聊互斥、用量失效与恢复、取消、关闭、超时后的迟到回执和权限拒绝 |
| 子代理中断与回报 | `test/child-reply.test.ts` | 验证活跃子代理归属、按步骤取消、重试和并发回执，区分常驻服务与阻塞任务 |
| 正文恢复 | `test/full-reply.test.ts` | 17 项通过，核对同轮多条答复、截断标志、请求身份、公开正文与 UTF-8 字节数。元数据或工具状态不匹配时保留原文 |
| 目录缓存 | `test/inspect.test.ts` | 按工作目录复用完整目录，刷新后重新检查，部分目录和失败结果不缓存 |
| 原生边界 | `test/stop.test.ts` 和 `test/bridge.test.ts` | 112 项通过，覆盖任务与工具同号、日志裁剪时的受理和结算、空正文续聊、发布后清理异常、并发回执、代理消息、执行器终点、取消归属、工具进度、日志延迟、首轮与续聊恢复、缺失摘要、工作区授权及旧版 Sidecar 诊断 |
| 导入历史 | `test/native-import.test.ts` | 6 项通过，覆盖活动尾轮、导入目录、回执前后轮次 ID、用量和工具去重，以及编号重置后整轮和半轮裁剪 |
| 并发恢复 | `test/submission.test.ts` | 2 项通过，传输失败在恢复确认之前和之后写入，已确认的原生身份均保持可用 |
| 原生提交确认 | `test/native-acceptance.test.ts` | 2 项通过，覆盖系统通知与正文引用、同名冲突、项目隔离、日志位置及路径校验 |
| 模型目录 | `test/model-catalog.test.ts` | 6 项通过，覆盖角色配置缺失或不可用时的普通型号、多个协调器、High 的两种后缀和默认档位回退 |
| 入口兼容性 | `test/entrypoint.test.ts`、Node 24.0.0 独立进程 | 直接执行与模块导入、隔离 Host 的中断和重连通过 |
| 构建 | 当前工作区 `tsc -b` 和 `node build.mjs` | 通过，产出独立 ESM 插件、Sidecar 和 Stop Hook |
| 插件加载 | 临时根、真实 Shared Host Loader 和 CLI | 无 Sidecar 时 unavailable，启用后 ready。安装接口读取 App 2.41.1.0 |
| Skill | `test/skills.test.ts` 和 `test/bridge.test.ts` | 8 项技能与空目录测试及普通模型首轮和 Orchestrator 续聊。隔离 Shared Host 的技能列表与模拟 Hub 验证结构化提交，未调用真实模型 |
| 离线恢复 | `test/recover-unsent.test.ts` | 14 项通过，覆盖数字与 ISO 时间、首轮和续聊、归档中断、回执硬链接、并发变动和新活动保护 |
| 隔离取消与续聊 | 0.1.14 打包插件、Node 24.0.0、真实 Shared Host、CLI、Sidecar 和 Stop Hook，模拟 agentapi 与本机 HTTP Hub | `turn/interrupt` 和 `thread cancel` 各中断一轮，拒绝过期取消。重连后第三轮按原生 Skill 请求完成 |
| 隔离群聊 | 0.1.14 打包插件和真实 Shared Host，模拟 agentapi 与 Hub | 新建成员与已有线程入群、定向发言、无提及时静默、接力、静音、恢复和移除。7 轮均有回执，4 条群回复可追溯 |
| 隔离收发 | 0.1.9 打包插件、真实 Shared Host 和 Sidecar，模拟 agentapi 与 Hub | 新建对话并续聊两次，第三轮前重连。三轮均完成，原生对话与历史轮次 ID 稳定，待处理记录清空 |
| Host 集成 | 仅含测试插件的隔离 Host，通过原生客户端通道创建普通线程，CLI 两轮 send、watch、wait、read | 两轮状态 completed，回复与通知分别匹配，每轮一个客户端完成事件，工作目录保持为空 |
| 原版 App | 2026-12-16，Windows 本机，已登录 App 2.41.1，默认模型，保留原生权限 | 同一原生对话完成两轮，新插件实例恢复并完成第三轮，三轮历史一致 |
| Desktop 成员目录 | 真实客户端通道，按选择器参数列出插件并检查 | 显示名称为 Antigravity Desktop。Sidecar 离线时不可用，在线时 ready |
| 普通线程和群聊 | `desktop-live`，Host 客户端通道、CLI 和真实 App | 三轮对话含重连，每轮一次完成通知。新建 Nova、添加已有 Echo、定向回复、接力、静音与恢复、移出后旧链接零唤醒。四条群回复与原线程轮次对应 |
| 混合群聊 | `desktop-mixed`，官方 Codex 与 Antigravity Desktop 各一个新成员 | 两个方向各完成一次 @ 接力。两边各两轮，四条群回复均能追溯来源。App 的两次回执对应同一原生会话 |
| 验收范围 | Windows 本地 Host 和登录中的原版应用 | 桌面与 Web 的界面点选、原生手动中止、审批和无人值守父线程续轮另验 |
