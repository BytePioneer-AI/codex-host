# 自定义角色（Custom Agent Roles）

自定义角色（`角色 / Roles`）将可复用的身份（名称、简介、头像、莫兰迪主题色）、底层执行配置（Harness、可选 Model 与 Thinking 档位）与任意长度的 Markdown 指令正文打包为一份全局配置，既可直接作为新建 Thread 的平级选项使用，也可通过 `@角色` 与 `codexhost delegate start --role <slug>` 参与跨 Harness 委派。

## 存储与默认角色

- **全局目录**：`<codexhost-data-dir>/roles/<slug>.md`（默认 `~/.codexhost/roles/`，遵循 `CODEXHOST_DATA_DIR`），采用与 `SKILL.md` 一致的 YAML frontmatter + Markdown 正文格式：
  ```markdown
  ---
  name: 审查官
  avatar: builtin:reviewer-otter
  accentColor: sage
  description: 对抗性代码审查，区分阻塞问题和可选建议。
  harnessId: codex
  model: gpt-5.4
  thinkingOptionId: high
  updatedAt: 2026-12-02T00:00:00.000Z
  ---

  # 审查官准则
  ...
  ```
- **模型速度**：`model` 可带速度后缀，`gpt-5.4~fast` 对应 Codex 原生 `/fast`（`serviceTier: "priority"`），`~ultrafast` 对应 Ultrafast；Harness 通过 `fastModel` 声明非分级的 Fast 变体时，直接保存该变体的模型 ID。角色编辑器在「思考强度」旁提供「速度」选择：只有所选模型在目录中声明了 Fast 或 Ultrafast 变体时才可选，否则置灰并说明原因（Harness 没有任何支持快速模式的模型、尚未选择具体模型、所选模型不支持）；切换到不支持当前速度的模型时回到「标准」；已保存的速度若不在当前目录能力内（例如手写 `~fast` 或模型下线），保留该值并标记「不可用」、显示原因，用户可手动改回「标准」，编辑器不会静默改写。Web 目录与 Desktop 目录（Codex `model/list` 的 `serviceTiers` 与插件目录的 `fastModel` / Ultrafast 引用）提供相同的 `fastModel` / `ultrafastModel` 字段。速度与思考强度相互独立，随 `model` 一起在 `thread/start`、群聊成员与委派创建时生效。
- **原子写入与容错**：`packages/host-runtime/src/role-store.ts` 以临时文件加 `rename` 原子写入，跳过格式损坏的单个文件并在诊断日志记录原因，不阻塞其余角色读取。
- **目录监听与热刷新**：Host 启动时通过 `RoleStore.watch` 监听 `<codexhost-data-dir>/roles/` 目录中的非隐藏 `.md` 文件变更（防抖 120ms，忽略 `.write.lock`、`.initialized.json`、`.catalog-cache.json`、`.likes.json` 与 `.tmp` 临时文件），在磁盘增删改或 Host RPC 保存/删除角色后广播 `codexhost/roles/changed`（Client Channel `roles-changed` 事件与 JSON-RPC 通知），Web Server 透传至 `EventHub`，Desktop `renderer-extension` 同步刷新角色画廊与选择器。
- **一次性内置播种**：目录首次初始化时写入 `.initialized.json` 并按当前语言环境（`zh*` 中文，其余英文）播种 5 个可自由编辑和删除的内置角色（`lead` 总控工程师 / Lead Engineer、`group-lead` 群聊总控 / Group Lead、`group-moderator` 群聊主持 / Group Moderator、`reviewer` 代码审查员 / Code Reviewer、`frontend-designer` 前端设计师 / Frontend Designer）；后续删除或修改不会重新复活。其中前三个角色按场景互斥划分：`lead` 面向 1:1 单聊并行委派，`group-lead` 面向领队模式工程/项目群聊交付，`group-moderator` 面向多模型方案评审与选型讨论。

## 角色只读与校验 CLI

- `codexhost role --help`（及 `role list --help`、`role check --help`）：输出角色 `.md` frontmatter 与正文示例、必填与可选字段、全部内置头像 ID（从 `BUILTIN_ROLE_AVATAR_IDS` 动态派生）、主题色枚举及通过 `codexhost harness list` / `codexhost harness inspect <id>` 查询可用引擎、模型与思考档位的指引。
- `codexhost role list [--format text|json|compact]`：直接读取本地 `<codexhost-data-dir>/roles/`（遵循 `CODEXHOST_DATA_DIR`，无需运行中的 Host），返回目录路径、有效角色列表（含各自 `filePath`）及损坏或非法 slug 文件的错误原因，且不会触发内置角色播种。
- `codexhost role check [<slug-or-file>] [--format text|json|compact]`：校验全部 `.md` 文件或指定 `<slug>` / `.md` 路径；目标缺失或存在校验失败时输出错误详情并返回退出码 `1`，全部通过返回 `0`。

## 共享契约与 Host RPC

- **契约**（`packages/shared-contracts/src/agent-role.ts`）：定义 `agentRoleSchema`、`threadRoleSnapshotSchema`、`roleAvatarSchema`（`builtin:<16 种水獭 ID>` 或 `custom:<安全文件名>`）、`roleAccentColorSchema`（`stone`、`rose`、`mist`、`sage`、`amber`、`aqua`）及 `@role` 提及链接前缀 `subagent://codexhost-role/<slug>`。
- **Host RPC**（`packages/host-runtime/src/roles-host.ts`，透传至 Client Channel 与 Web BFF）：
  - `codexhost/roles/list`
  - `codexhost/roles/get`
  - `codexhost/roles/save`
  - `codexhost/roles/delete`
  - `codexhost/roles/setThread`（为已有活动会话设置、切换或显式传入 `roleSlug: null` 清除角色绑定；变更从后续回合生效，不修改会话当前的 Harness 或 Model）
  - `codexhost/roles/catalog`（拉取精选角色库，支持 `refresh` 强制刷新）
  - `codexhost/roles/like`（记录单角色点赞，每角色本地上限 5 次）
- Host 与 Web Server 通过 `ROLES_CHANGED_EVENT = "codexhost/roles/changed"` 保持侧栏画廊、`HarnessSelect`、`@` 提及菜单及 Desktop 选择器同步；编辑抽屉打开期间若磁盘文件被外部更新且表单未修改则自动同步，若有未保存修改则提示重新加载，若被外部删除则提示关闭或另存为新角色。

## 精选角色库（Curated Role Catalog）

- **数据源与镜像**：复用 `BytePioneer-AI/codexhost-extensions-registry` 仓库中的 `roles-catalog.json` 与 `roles/assets/`，Host 端 `RoleCatalogService`（`packages/host-runtime/src/role-catalog.ts`）与 Web 端 `serveCatalogRoleAvatar`（`packages/web-server/src/role-avatars-http.ts`）并行竞速拉取 GitHub Raw 与多个 jsDelivr 节点（`cdn`、`fastly`、`gcore`），首个通过校验的响应胜出后立即中止其余请求，并用 `roleCatalogDocumentSchema` / 图片魔数严格校验（每条角色的 `name` 与 `description` 须同时提供 `en` 与 `zh-CN`，支持可选 `recommendedHarnessId`，`instructions` 正文不限语种）。
- **点赞计数与额度保护**：复用现有插件统计服务 `https://ext-stats.chost.dev`（`GET /roles/likes.json` 走 D1 + 5 分钟 Cloudflare Edge Cache，`POST /roles/like` 仅存匿名聚合计数、无设备 ID/IP）；Host 端以 `<codexhost-data-dir>/roles/.likes.json` 记录当前用户对每个角色的已点次数（上限 5 次），并在拉取角色库时非阻塞并发附带点赞数。
- **缓存与降级**：内存与磁盘缓存（`<codexhost-data-dir>/roles/.catalog-cache.json`）5 分钟内直接命中；网络不可用时回退至 7 天内的磁盘缓存并标记 `stale: true`。
- **不静默覆盖与更新对比**：本地默认五角色仍仅在首次初始化时播种一次；精选角色库中的官方或社区角色由用户按需预览并手动添加（若作者指定了 `recommendedHarnessId` 且本机已安装则自动预选，未安装时回退至本机默认 Harness）。遇到本地已有同 `slug` 角色且线上存在较新改动时，卡片显示「有更新」提示，预览弹窗默认展示基础信息与指令正文的行级 Diff，由用户明确选择「更新覆盖」（保留当前绑定的 Harness/Model/Thinking）或「另存为副本」。

## 只读角色摘要缓存（面向 Agent 推荐）

- **路径与内容**：`packages/host-runtime/src/roles-summary.ts` 将精选角色目录与本机角色状态合并为精简只读 Markdown，原子写入 `<codexhost-data-dir>/cache/roles-summary.md`（`ROLES_SUMMARY_RELATIVE_PATH`）。每条角色仅保留名称、`slug`、推荐/本机 Harness、本机状态（`未安装` / `已安装` / `可更新`）与压缩后的一句话简介；剔除角色指令正文、头像数据与 URL，避免污染 Agent 上下文。仅通过 `agentRoleSchema` 校验的本机角色文件才会计入「已安装」，更新状态按目录 `updatedAt` 与角色 frontmatter `updatedAt`（缺失时回退文件 mtime）比较。
- **刷新时机**：Host 启动、精选角色目录刷新成功提交（含后台主源胜出）、`codexhost/roles/save` 与 `codexhost/roles/delete` 成功、以及 `RoleStore.watch` 监听到的本机 `.md` 文件变更。同一路径的读取、构建与原子写入按队列串行执行，避免旧快照覆盖新状态。
- **失败处理**：缓存读取与写盘均为尽力而为；写失败时仅通过 Host 诊断日志记录，不阻塞角色读写、目录刷新或主流程，也不发起额外网络请求。

## Thread 创建、首轮注入与不可变快照

- **创建入口**：`thread/start` 接受可选 `roleSlug`；Host 解析角色配置并按 `调用显式覆盖 > 角色配置 > Harness 默认值` 解析最终 `harnessId` / `model` / `thinkingOptionId`。远程 Peer 新建会话同样支持从目标 Peer 按 `hostId` 拉取该远程主机自身的角色（与本机及其他远程 Host 独立隔离，互不串台；离线或旧版不支持 `codexhost/roles/list` 的远程 Peer 优雅降级为空列表），选中后在远程草稿上绑定 `draftRoleSlug` 并在首轮 `startSelected` -> `thread/start` 透传 `roleSlug`（不覆盖远程 Peer 的全局默认模型偏好），同时订阅远程 Peer 的 `roles-changed` 事件按 `hostId` 定向热刷新。
- **Codex Desktop 草稿**：从角色页或本地输入框选择角色时，角色绑定到当前原生新会话草稿。角色为草稿初始化模型和 Thinking，输入框中的后续选择用于首轮。首发用草稿的 Harness、模型和权限创建带角色配置的 Thread 并启动首轮。外部角色的 Harness 会话从首发开始创建，草稿设置不写入全局默认配置。
- **首轮指令送达**：
  - **外部 Harness Thread**：通过 `MappingStore` 的 `pendingInjectedText` 在首轮以 `<codexhost_role>` 隐藏前缀送达底层 Session，不在可见用户消息气泡中重复展开长指令。
  - **官方 Codex Thread**：在 `thread/start` 阶段通过官方原生 `developerInstructions` 注入角色指令。
- **不可变 `roleSnapshot` 与活动会话重新绑定**：创建 Thread 时将 `{ slug, name, avatar, accentColor }` 持久化到外部 Thread 记录（`StoredThreadRecordV1.roleSnapshot`）或官方快照文件（`official-role-snapshots/<threadId>.json`），并在 `thread/list`、`thread/start`、`codexhost/thread/inspect` 与 `clientSnapshot` 中透传（确认无角色时显式返回 `roleSnapshot: null`）；委派 `/v1/thread/read` 与 `/v1/thread/list` 在有角色时同样以 `roleSlug` / `roleName` 透出（与 `/v1/group/list` 成员项同名，无角色省略）。快照本身不会随角色 `.md` 配置后续被编辑或删除而被动漂移，但用户可通过 `codexhost/roles/setThread` 在活动会话中原地重新绑定或显式传入 `null` 清除当前 Thread 的角色：
  - 变更仅作用于角色快照与后续回合的角色指令（外部 Harness Thread 通过 `pendingInjectedText` 原地替换待注入角色块；官方 Codex Thread 持久化待发送的角色切换/清除覆盖指令，并在下一回合 `turn/start` 发送确认后清理），**不会**新建会话，也**不会**修改当前 Thread 已绑定的 Harness、Model 或 Thinking。
  - 在线远程 Peer 会话支持经 Web BFF 将 `codexhost/roles/setThread` 转发至目标 Host 执行并同步投影；离线或旧版不支持该 RPC 的远程 Peer 返回错误提示。

## 跨 Harness 委派与 `@role` 改写

- **CLI 委派**：`codexhost delegate start --role <slug> --task ...` 在 Host 端解析角色对应的 Harness、Model、Thinking 与完整 Markdown 指令并创建子 Thread；未知 slug 返回 `ROLE_NOT_FOUND`。优先级为 `CLI 显式参数 > 角色配置 > delegation.byHarness > Harness 原生默认`。
- **`@role` / `#role` 提及**：Web UI 输入框 `@` / `#` 菜单与 Codex Desktop 输入框 `#` 菜单均将 **角色 / Roles** 置顶于 **委派 Agent** 之上（仅本地 Host 展示，无角色时不展示空分组），选中后插入 `[@Name](subagent://codexhost-role/<slug>)`（Desktop 优先写入原生 `agentMention` chip）。Host 在 `delegation-mention-rewrite.ts` 中将其改写为轻量委派提示（包含角色简介与 `delegate start --role <slug>` 指令），避免把角色长提示词塞入父会话上下文；子会话被拉起时再由 Host 注入完整 Markdown 指令。

## 头像资源与 Web UI

- **内置头像**：16 张 `256×256` 羊毛毡水獭 WebP 头像随 `apps/web-ui/apps/web/public/role-avatars/builtin/` 构建打包，通过 `/role-avatars/builtin/<id>.webp` 不可变缓存提供。
- **自定义头像上传**：`POST /api/codexhost/roles/avatar` 在 Web 鉴权与同源检查后接收原始图像字节，校验体积上限（2 MiB）与文件魔数（PNG / JPEG / WebP），以随机 UUID 原子落盘到 `<codexhost-data-dir>/role-avatars/`；`GET /role-avatars/custom/<filename>` 校验严格文件名白名单并附带 `Content-Security-Policy: sandbox; default-src 'none'` 与 `X-Content-Type-Options: nosniff`。
- **Web 交互面**：
  - 侧栏 `角色 / Roles` 面板与工牌卡片画廊（顶部莫兰迪挂绳槽、水獭头像、名称、双行简介、底部引擎信息，支持新建、编辑、复制、删除、一键开始对话，以及顶栏快捷复制「AI 创建提示词」）。
  - 双栏实时预览编辑抽屉（左侧实时工牌预览、头像格、自定义上传与 6 莫兰迪主题色；右侧身份、引擎与可展开 Markdown 指令区；编辑模式底栏提供快捷复制「AI 优化提示词」并自动带入当前角色名称与 `slug`）。
  - `HarnessSelect` 顶部平级展示 **角色** 分组（总项超过 8 个时提供模糊搜索）、输入框 `@` 菜单顶部 **角色** 分组，以及侧栏会话行与会话头部的角色头像展示。
