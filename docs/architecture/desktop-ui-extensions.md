# Host 扩展架构（Desktop / Web 跨端统一）

codexhost 扩展是可选的受信任代码，由共享 `codexhost Host`（`host-runtime`）唯一托管。插件在整机只安装一份、配置与数据只存一份、可选的 Node 后端只在共享 Host 内运行唯一一个子进程实例；Desktop 与 Web 是两个平等的前端渲染壳，都通过 Host RPC 读取列表、变更配置、获取资产与调用后端。

- **后端独立于前端存活**：只要共享 Host 运行且扩展处于启用状态，含 `backend` 入口的扩展就在 Host 维持唯一的子进程实例，不依赖 Desktop 或 Web 是否打开；双端同时打开时连接同一个后端实例并读写同一份数据。
- **纯前端零后端**：未声明 `backend` 的扩展不会启动任何 Node 后端子进程。
- **按需组合五种入口**：`page`（跨端独立管理页）、`widget`（跨端主窗口挂件）、`desktop`（Desktop 宿主 DOM 注入）、`web`（Web/PWA 宿主 DOM 注入）和 `backend`（共享 Host 单实例 Node 后端）。五种入口均可选，至少声明其一。

## 安装目录与数据存储

```text
$CODEXHOST_DATA_DIR/                       # 默认 ~/.codexhost/
  host-extensions/                         # 唯一插件安装根
    enabled.json                           # 启用顺序与配置修订号（原子替换）
    .default-extensions.json               # 默认 Desktop 目录扩展一次性种子安装标记（原子替换）
    <id>/
      current.json                         # 当前激活代次 { activationId, digest, installedAt, source? }
      generations/<activationId>/          # 不可变代次内容目录（原子切换）
        manifest.json
        page/index.mjs                     # 可选：跨端独立管理页
        page/style.css                     # 可选
        widget/index.mjs / widget/style.css # 可选：跨端主窗口挂件
        desktop.js / desktop.css           # 可选：Desktop 宿主注入
        web/index.mjs / web/style.css      # 可选：Web 宿主注入
        backend/index.mjs                  # 可选：Host 单实例 Node 后端
        assets/...                         # 可选：包内静态资源
  host-extension-data/
    <id>/
      settings.json                        # 独立持久化设置与设置修订号（原子替换）
      ...                                  # 后端自由写入的扩展数据目录（ctx.dataDir）
```

- `host-extensions/` 独立于 Harness 插件目录，发现阶段不执行任何扩展代码。通过 `codexhost/extensions/install` 首次安装扩展后，共享 Host 会在无 Desktop 槽位冲突且可选 `backend` 正常启动的前提下自动写入 `enabled.json` 并激活；若存在 Desktop 槽位冲突或 `backend` 启动失败，则保留为已安装未启用状态并记录诊断。
- 安装、更新与卸载都在代次目录上原子完成；覆盖重装与更新生成新的 `activationId` 与 `digest`，保留已有启停状态与 `host-extension-data/<id>/` 中的独立设置和数据。
- 路径穿越、`..`、符号链接越界和 POSIX 组/他用户可写权限均会被发现和安装校验拒绝。
- **Codex Desktop 默认目录扩展一次性种子安装**：本机 Codex Desktop 首次连接或启动 Host 时，Host 在后台非阻塞地下载并校验经审核锁定的发布包（固定版本号与 SHA-256，当前为官方纯 Codex Desktop 轻量版 `sidebar-thread-tree-lite` `0.1.3`；安装来源仍记录为 `source: { type: "catalog", id }` 以便用户后续主动在市场中管理、升级或切换为社区版），安装并启用后发布变更通知供运行中的 Desktop 窗口即时热注入，并把已处理 ID 记录在 `$CODEXHOST_DATA_DIR/host-extensions/.default-extensions.json`。该流程遵循以下约束：
  - 仅在已记录标记前执行一次；用户手动禁用、卸载、恢复（`disableAll`）或磁盘已存在同名安装时，记录为已处理且不覆写、不强启。
  - 若目标扩展声明的 `manifest.slots` 与当前已启用的 Desktop 扩展冲突，保留为已安装未启用状态并记录已处理，不抢占已有槽位。
  - 下载或网络失败仅记诊断日志，不写已处理标记，等待下次启动重试；Host 关闭时会中止在途下载。
  - 纯 Web 模式与远端 SSH 托管 Host 不触发该流程；设置环境变量 `CODEXHOST_DISABLE_DEFAULT_EXTENSIONS=1` 可显式关闭自动种子安装。

## 清单格式（`manifestVersion: 2`）

TypeScript 类型与 Zod 校验以 [`packages/shared-contracts/src/host-extensions.ts`](../../packages/shared-contracts/src/host-extensions.ts) 为准。

```json
{
  "manifestVersion": 2,
  "id": "prompt-vault",
  "name": { "en": "Prompt Vault", "zh-CN": "本地提示词库" },
  "version": "1.0.0",
  "description": {
    "en": "Local Markdown prompt library backed by shared Host",
    "zh-CN": "基于共享 Host 的本机 Markdown 提示词库"
  },
  "details": {
    "en": "Store and search reusable Markdown prompts directly on disk.",
    "zh-CN": "直接在本机磁盘读写与检索 Markdown 提示词。"
  },
  "categories": ["tools", "workflow"],
  "icon": "assets/icon.png",
  "screenshots": ["assets/preview.png"],
  "settingsSchema": [
    {
      "key": "vaultDir",
      "type": "string",
      "label": { "en": "Vault Directory", "zh-CN": "提示词目录" }
    }
  ],
  "page": {
    "apiVersion": 1,
    "entry": "page/index.mjs",
    "style": "page/style.css",
    "title": { "en": "Prompt Vault", "zh-CN": "本地提示词库" }
  },
  "backend": {
    "apiVersion": 1,
    "entry": "backend/index.mjs"
  },
  "permissions": ["notifications:subscribe"]
}
```

- **`id`**：匹配 `^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$`（最长 128 字符）。
- **双语文案**：`name` 与 `description` 为 `{ en, "zh-CN" }`；`details`、`page.title` 可选双语对象。UI 通过 `resolveLocalizedExtensionText(value, locale)` 按语言回退显示。
- **五种可选入口**（至少声明其一；`backend.entry` 不得与 `page.entry`、`widget.entry` 或 `web.entry` 重合）：
  - `page`：`{ apiVersion: 1, entry: "*.mjs", style?: "*.css", title?: LocalizedText }`
  - `widget`：`{ apiVersion: 1, entry: "*.mjs", style?: "*.css" }`
  - `desktop`：`{ apiVersion: 1, script: "*.js", style?: "*.css" }`；可配合可选 `slots`（`sidebar.thread-badge`、`sidebar.thread-layout`、`appearance.theme`）声明 Desktop 独占槽位。
  - `web`：`{ apiVersion: 1, entry?: "*.mjs", style?: "*.css" }`（至少声明 `entry` 或 `style` 之一）。
  - `backend`：`{ apiVersion: 1, entry: "*.mjs" }`。
- **`permissions`**：可选权限列表（默认空；未声明的权限一律拒绝）。当前仅定义 `notifications:subscribe`，用于允许后端调用 `ctx.notifications.subscribe()`。兼容性分两个方向：① 不含 `permissions` 的 v2 清单无需改动，在识别该字段的宿主上正常加载，并默认拒绝 `notifications:subscribe`；② 声明了 `permissions` 的清单要求宿主支持该字段——旧宿主按严格对象校验 v2 清单，会把未知字段 `permissions` 判为无效清单，扩展无法安装，而不是降级为「不可订阅」。同一扩展包若还要在旧宿主上安装，不要在清单中声明 `permissions`，或按宿主版本分别分发。
- **能力与目标推导**：`hostExtensionCapabilities(manifest)` 推导 `{ hasPage, hasWidget, hasDesktop, hasWeb, hasBackend }`；`hostExtensionTargets(manifest)` 推导适用端（含 `page`、`widget` 或仅 `backend` 时为 `["desktop", "web"]`，否则按声明的 `desktop` / `web` 推导）。
- **展示元数据**：`author`、`repository`（HTTP(S)）、`categories`（`appearance` / `interface` / `workflow` / `analytics` / `integrations` / `tools`）、`icon`（≤ 128 KiB PNG/JPEG/WebP）、`screenshots`（最多 4 张，单张 ≤ 512 KiB，合计 ≤ 2 MiB）。
- **兼容解析**：`parseHostExtensionManifest` 同时支持将 `manifestVersion: 1` 清单规范化解析为 v2 形态；高于 v2 的清单标记为 `incompatible`。

## 跨端独立管理页（`page`）

声明 `page` 的插件只需编写一份标准 ESM 前端代码。Desktop 在设置中以 Shadow DOM 打开；Web 左侧一级导航只有一行「插件」入口，进入主工作区后可在顶部切页栏切换「插件中心」与已启用的独立页。没有可打开的独立页时，主工作区直接展示插件中心。

- 入口模块导出 `mount(root: HTMLElement, api: HostExtensionPageApi)`，可返回同步或异步清理函数。
- Web 切换页面时保留当前画面，直到新页面的样式表和 `mount()` 都完成再换上，最多等 500 毫秒；等待期间新页面已在后面挂载，但还看不见。超时后直接显示它已画出的内容，页眉的加载提示保留到 `mount()` 完成。首屏需要的数据在 `mount()` 里等到再返回，切换时就不会先闪出占位内容。
- 宿主在容器上暴露统一的主题 CSS 变量（`HOST_EXTENSION_PAGE_CSS_VARIABLES`）：
  `--cx-page-bg`、`--cx-page-surface`、`--cx-page-text`、`--cx-page-text-muted`、`--cx-page-border`、`--cx-page-accent`、`--cx-page-danger`、`--cx-page-radius`。
- `HostExtensionPageApi` 契约：

| 属性 / 方法 | 说明 |
| --- | --- |
| `api.id` / `api.apiVersion` / `api.hostTarget` | 扩展 ID、Page API 版本（`1`）与当前渲染壳标识（`"desktop"` \| `"web"`）。 |
| `api.locale` / `api.onLocaleChange(cb)` | 当前界面语言与切换订阅。 |
| `api.colorScheme` / `api.onColorSchemeChange(cb)` | 当前浅/深色主题（`"light"` \| `"dark"`）与切换订阅。 |
| `api.signal` | 页面关闭、扩展禁用、卸载或代次更新时立即触发的 `AbortSignal`。 |
| `api.assets.url(relativePath)` | 解析包内公开静态资源 URL（Desktop 返回 `data:` URL，Web 返回基于 `document.baseURI` 解析的受鉴权资产 URL）。 |
| `api.storage.get()` / `set(values)` / `onChange(cb)` | 读写共享 Host 维护的独立 `settings.json` 并监听修订变更（自动处理修订号冲突重试）。 |
| `api.backend.invoke(method, params?)` | 调用共享 Host 单实例 Node 后端通过 `ctx.handle` 注册的方法；未声明 `backend` 时直接拒绝。 |

### Desktop 与 Web 的模块加载

- **Desktop**：Controller 仅为已启用代次链接 `manifest.page.entry` / `manifest.widget.entry`。入口及递归依赖均通过 `readHostExtensionAsset` 校验路径、当前代次和内容完整性；禁止越界、访问 `backend.entry`、裸包名、外部 URL 和动态 `import()`。静态导入和重导出可引用包内 `.mjs`（例如 `../shared/timer.mjs`）。`import.meta.url` 提供带代次的 `codexhost-extension:` 标识，不是可请求的资产 URL；读取图片、字体等资源请用 `api.assets.url()`。
- Controller 使用纯 JS 链接器生成自包含工厂，并用 `vm.Script` 逐个预检；Node 不执行插件代码。工厂随 CDP 快照注入 `app://-/index.html` 主框架，当前文档用 `Runtime.evaluate` 更新。加载不依赖 `app://` 虚拟资产或网络拦截，不改变 CSP，也不在 Renderer 编译字符串。每个入口模块图内的共享模块只求值一次，同一入口代次的重复挂载复用已求值的模块。扩展代次不变时，Controller 复用已构建的注入脚本。
- Desktop 主窗口可见时每 5 秒核对挂件快照。已订阅本地变更且快照与模块表均无挂件时，间隔延长到 30 秒。首个挂件模块到达时立即补查，模块与快照尚未对齐或读取失败时仍按 5 秒重试。窗口隐藏时暂停定时检查，恢复可见时立即刷新。
- Renderer 按扩展 ID、入口、`activationId` 与 `digest` 匹配工厂。先打开的页面等待就绪；挂件在快照与工厂都到齐后自动挂载。代次替换、禁用或卸载时回收旧工厂和挂载，且不重载 Desktop。链接、求值和挂载错误会显示在页面错误提示，或写入 Desktop 扩展诊断的 `surfaces`（键为 `<id>:page` / `<id>:widget`）。失败的挂件不会在同一份快照上反复尝试。
- **CH Web**：浏览器原生 `import()` 使用原有经鉴权的 `/api/extensions/assets/...` HTTP 路径，不使用 Desktop 工厂表。

## 跨端主窗口挂件（`widget`）

`widget.entry` 同样导出 `mount(root, api)`，一份代码在 Desktop 和 Web 主页面自动运行，不需要打开设置或独立页。双端在 `body` 下各用一个 Shadow DOM 容器挂载，提供可选样式、`--cx-page-*` 和语言/主题订阅；只在交互区域设置 `pointer-events: auto`。`page` 与 `widget` 可以从入口相对导入同一个包内 `.mjs`，例如 `../shared/timer.mjs`。

Web 与 `web` 入口共用 `extensions-changed` 订阅和快照对账；Desktop 监听本地扩展变更，并在窗口可见时每 5 秒补读快照。同一代次的设置变更通知 `storage.onChange`，保留挂件 DOM；禁用、卸载、更换代次或宿主销毁时，中止 `api.signal`、调用清理函数并移除容器。挂载和清理错误按实例隔离。

## 宿主页面注入（`desktop` 与 `web`）

### Desktop 注入（`desktop`）

- 经典脚本（非 ESM），加载时同步调用一次 `define({ activate(api) { … } })`，运行在 Codex Desktop 主窗口；激活超时 5 秒。
- `packages/desktop-control` 的 `RendererDesktopExtensions` 扫描 `$CODEXHOST_DATA_DIR/host-extensions/`，仅注入已启用、声明了 `manifest.desktop` 且未发生槽位冲突的扩展；按 `(activationId, digest)` 做无重载热更新与回收，并将状态写入诊断文件。
- 槽位：`sidebar.thread-badge`、`sidebar.thread-layout`、`appearance.theme` 同一时间只分配给一个扩展；冲突按 `enabled` 顺序判定，不影响该扩展的 `page`、`widget`、`web` 或 `backend` 能力。
- 原语包括 `api.sidebar.observeRows`、`api.threads.watchTree`、`api.threads.watchGroups`、`api.threads.watchUnread`、`api.navigate.openThread`、`api.harnesses.describe`、`api.dom.mount`、`api.dom.mark` / `unmark`、`api.assets.readDataUrl`、`api.storage`、`api.backend.invoke`、`api.settings.registerPage`、`api.signal` 与 `api.track`。
- `api.threads.watchTree(callback)` 订阅只读 `ThreadTreeSnapshot`。可选的 `delegations` 以 `parents` 中的子会话 ID 为键，提供委派记录中固定的毫秒时间戳 `createdAtMs`。时间戳不可用时，父子关系仍保留在 `parents`。超过 5,000 个节点的委派边按创建时间降序优先保留，同时间戳按子会话 ID 字典序排列，缺少时间戳的委派排在最后。共享 Host 只向显式请求该字段的订阅发送 `delegations`，以兼容严格校验快照的旧版前端 Host。
- `api.threads.watchGroups?.(callback)` 按需只读订阅本地群聊与会话归属快照 `ThreadGroupsSnapshot`（向后兼容旧宿主，扩展应检查可用性）。快照包含 `groups`（按 `roomId` 索引的 `{ roomId, title, updatedAtMs? }`）、`memberships`（按本地 `threadId` 索引所属群列表，支持单会话属于 0 个、1 个或多个群聊，每项含 `roomId`、`memberId`、`displayName`、`status`、可选 `showInSidebar` 与 `isLeader`）以及可选 `formerMemberships`（记录因席位重置/重绑而写入 `formerThreadIds` 的历史归属引用）。Desktop 端复用现有 `codexhost/groups/list` 与 `codexhost/groups/changed` 并在页面内按订阅者引用计数共享、无订阅或停用时自动退订；远端群聊与远端成员不混入本地 `threadId` 索引，避免跨 Host 碰撞。
  - 可选的 `threads` 按本地 `threadId` 索引 `memberships` 和 `formerMemberships` 中的会话，包括没有委派或交接关系的会话。只读摘要与 `watchTree` 的节点字段一致：`title?`、`harnessId`、`status`、`archived`、`updatedAtMs?`。旧宿主可能不返回 `threads`，原生会话信息尚未就绪时状态可能为 `unknown`。
  - 只要群聊仍保留席位归属，已删除或找不到的会话也可能以 `status: "unknown"` 且无 `title` 的形式出现。仅凭此快照无法区分会话已删除还是信息尚未就绪；扩展可显示占位行，不应一直等待标题。
  - 对于 Claude Code、Gemini 等非 Codex 会话，`threads` 中的 `title` 和 `status` 是读取群聊列表时的快照。单独的标题或状态变化不保证触发 `watchGroups` 回调；需要实时状态时，请以会话行或 `watchTree` 中可用的节点为准。
- `api.threads.watchUnread?.(threadIds, callback)` 只读订阅当前 Desktop 身份下本地会话的原生未读标记，返回以会话 id 为键、值为 `true` / `false` / `null` 的完整快照。订阅后先推送 `null`，原生状态就绪后推送布尔值；`null` 不等于已读。无侧栏行的会话同样可订阅；原生内部子 Agent 返回 `false`。接口不写已读、不打开会话、不另存计数，不将状态加入共享 Host 会话树。返回函数或停用扩展会释放订阅；身份或 Host 变化后重新读取。旧宿主可能没有此方法，扩展应检查可用性。

### Web 注入（`web`）

- ESM 模块（导出 `activate(api)`）与可选样式表，运行在 Web/PWA 宿主（`apps/web-ui/packages/client/ui-codexhost/src/client/native-extensions/`）。
- 宿主提供区域挂载 `api.dom.mount`（稳定区域 `app`、`topbar`、`sidebar`、`conversation`、`composer-dock`，或任意 `HTMLElement`）、属性标记 `api.dom.mark` / `unmark`、只读主会话上下文 `api.session.getActive()` / `api.session.onChange(cb)`、只读消息渲染后处理钩子 `api.conversation?.observeMessages(cb, options?)`、只读本地会话树与上下文交接关系订阅 `api.threads?.watchTree(cb)`（返回与 Desktop 端一致的 `ThreadTreeSnapshot`，包含 `parents`、`delegations`、`handoffs` 及带 `updatedAtMs` 的 `nodes`）、只读本地群聊归属订阅 `api.threads?.watchGroups?.(cb)`（与 Desktop 端共享同一 `ThreadGroupsSnapshot` 契约，向后兼容旧宿主；仅在至少存在一个活跃订阅时按需拉取 `codexhost/groups/list` 并复用共享事件流的 `groups-changed` 推送实时刷新，每次投递前深度克隆并在退订或停用时自动清理）、会话跳转 `api.navigate?.openThread(threadId)`、Harness 展示元数据 `api.harnesses?.describe(id)`、静态资源 `api.assets.url`、共享设置 `api.storage`、后端调用 `api.backend.invoke`、自定义设置页/面板贡献 `api.settings.registerPage` / `api.panels.register` 与生命周期回收 `api.signal` / `api.track`。
- `api.conversation?.observeMessages(callback, options?)` 为 Web 扩展提供消息渲染后处理钩子（旧宿主可能省略 `api.conversation`，扩展应使用可选链检查）：
  - **无人订阅零开销**：仅在至少存在一个活跃订阅时按文档共享挂载单个受限 `MutationObserver`（不修改 Markdown 解析器、数据库结构或宿主通信协议，不引入额外 React 渲染），最后一个订阅释放后立即断开。
  - **默认非流式门禁**：`options.includeStreaming` 默认为 `false`，仅在消息完成渲染且处于非流式状态（`isStreaming === false`）时触发回调，避免流式输出期间干扰 React 文本节点 diff；消息在流式结束后会自动补发一次。传入 `{ includeStreaming: true }` 时可在流式阶段接收 `isStreaming: true` 回调，并在流式结束后中止原消息 `signal` 后重新投递 `isStreaming: false` 快照。
  - **只读元数据与安全托管挂载**：`callback(message)` 接收只读冻结对象，包含 `sessionId`、`messageId`（`string | null`）、`nodeKey`、`turn`（`number | null`）、`role`（`"user" | "assistant"`）、`kind`（`"user" | "steering" | "assistant-step"`）、`isStreaming`、`cwd`、只读内容容器引用 `element`、消息级 `signal` 与 `mount(options?)`。`message.mount({ position?: "append" | "prepend" })` 在 React 消息槽位之外的独立宿主托盘内创建按扩展 ID 隔离的容器（暴露 `--cx-page-*` 主题变量），严禁直接改写 `element` 内 React 托管的文本节点。跳过折叠推理片段、隐藏过程步骤、空节点与行内编辑态。
  - **故障隔离与生命周期回收**：每次回调（含异步返回值）与清理函数均运行在独立 `try/catch` 中，失败时自动回收本次半成品挂载且不重复重试，不拖垮聊天视图或其他扩展；消息卸载、内容重建、切换会话、退订或扩展禁用/卸载/代次替换时，自动中止 `message.signal`、执行清理函数并移除该扩展挂载的全部 DOM 节点与空托盘。
- Web 扩展可在自己的站内回复通知点击回调中调用 `api.panels.openMain?.("inbox")`，传入本次激活通过 `api.panels.register` 注册的 `placement: "main"` 面板的本地 ID。宿主沿用主面板导航，不解析 URL 或其他扩展的路由。选中返回 `true`，仅有侧栏贡献、面板已注销、扩展已停用或布局不可用时返回 `false`，旧宿主缺少此方法。建议仅在成功时关闭通知，停用时通过 `api.signal` 清理监听。此调用要求页面和回调仍存活，不提供系统通知投递、后台唤醒或冷启动跳转。
- 浏览器宿主通过 `codexhost/extensions/snapshot` 获取当前已启用快照，并订阅 `GET /api/ch/v1/events` 的 `extensions-changed` 事件驱动对账（单标签页引用计数复用，且在支持 Web Locks + `BroadcastChannel` 的同源多标签页间共享 1 条事件流，避免耗尽 HTTP/1.1 连接池），仅激活含 `manifest.web` 的条目；同代次仅设置修订变化时原地通知 `storage.onChange` 而不重建 DOM。
- 传统 DSH Web 插件的独立管理/恢复入口（`WebUiExtensions` / `/extensions`）与之隔离并保持独立可用。
- `api.tabIcon?.set(pngDataUrl | null)` 提交属于当前扩展的标签页图标贡献。仅接受小于 128 KiB 的 PNG data URL；传 `null` 清除本扩展贡献。宿主在文档隐藏（`visibilityState === "hidden"`）、显式清除或扩展卸载时按原 DOM 顺序恢复原有 `link[rel~="icon"]` 节点，多个 Web 扩展之间保持独立所有权并在全部释放后自动清理监听器。该接口仅作用于当前 CodexHost 文档。
- `api.rightSidebar?.registerTab(spec)` / `openTab(id, options?)` / `toggleTab(id, options?)` 向 CH Web 与独立 Desktop Shell 的右侧工作区面板注册原生一等标签页（旧宿主可能无此属性，扩展应先检查可用性）：
  - **强命名空间隔离**：底层注册到 `sidebarRightTabs` 的类型标识固定为宿主托管的 `cx-ext-right-tab:<extensionId>:<id>`，不可覆盖或抢占 `files`、`terminal`、`browser`、`plan`、`guide` 等内置标签类型；传入 `spec.id` 为扩展内稳定注册 ID，渲染回调 `context.tabId` 为运行期具体标签实例 ID。
  - **入口与顶栏按钮**：`showInGuide`（默认 `true`）在右侧栏「开始」页渲染原生入口卡片（排在内置入口之后）；`pinInStrip: true` 在右侧栏顶栏快捷区渲染常驻切换按钮，快捷区带最大宽度与横向滚动约束，窄分栏与移动端下始终保证内置分栏/全屏/收起按钮可达；支持通过 `openTab` / `toggleTab` 传入 `params` 并自动展开折叠中的右侧栏。
  - **上下文、样式与图标白名单**：`render(container, context)` 接收独立子容器（提供 `--cx-page-*` 语义主题变量）与 `context`（挂载级 `signal`、`tabId`、`sessionId`、`session`、`onSessionChange`、`params`、`onParamsChange`、`setTitle`、`close`）；`spec.icon` 仅接受当前页面真实 `origin` 下本扩展激活代次的 `api.assets.url(...)` 资产路径或 ≤ 256 KiB 的 `data:image/(png|jpeg|webp|svg+xml)`，并通过 `<img>` 渲染（拒绝外链、`javascript:` 与路径穿越）。
  - **生命周期与兜底**：调用返回 disposer 或扩展禁用、卸载、热更新时，宿主中止所有挂载 `signal`、执行清理、释放动态标题覆盖、关闭所有已采纳会话中打开的对应标签并移除快捷按钮；若跨刷新持久化布局中残留未启用或已卸载扩展的标签记录，宿主优雅回退至原生不可用占位并允许关闭，不影响其余内置标签。
- `api.git` 为 Web 扩展提供类型化的只读 Git 查询接口（旧宿主可能省略，扩展应使用可选链检查）：
  - **只读与能力声明**：`api.git.capabilities` 为冻结对象，声明 `readOnly: true`、允许的 6 个只读方法（`repos`、`status`、`branches`、`log`、`commitFiles`、`diff`），以及 `transports.ssh` 与 `transports.remotePeer` 的独立支持状态；不暴露写操作、凭据或任意命令入口，且返回结果统一强制 `canWrite: false`、`removable: false`。
  - **会话路由与校验**：所有方法按 `sessionId` 路由到对应本机或远端主机（本机与远端存在同名路径时互不回落），并在扩展客户端与远端服务端执行参数和响应的 Schema 校验、分页边界（`limit <= 200`、`skip <= 100000`；本机直接 RPC 沿用 `webGitLogParamsSchema` 的既有分页参数）与扩展卸载时的 `AbortSignal` 自动中止；失败时错误上的 `code`、`reason` 与 `transport` 字段均为可选（参数校验失败可能仅带 `code`，底层传输也可能抛出普通错误），常见结构化码可区分远端离线（`git/remote-offline`）、权限不足（`git/permission-denied`）、连接不支持（`git/remote-unsupported`）及非仓库目录（`branches`/`log`/`commitFiles`/`diff` 返回 `git/not-repo`，`repos`/`status` 返回成功结果并带 `reason: "not-repo"`）。
- **读取宿主菜单 / 列表 DOM 时须跳过 `aria-hidden="true"` 的装饰节点**：`SlidingListHighlight`（`apps/web-ui/packages/client/ui-primitives`）会在菜单/列表容器首位渲染一个 `<span aria-hidden="true">` 滑动高亮指示条，它不是可交互条目。需要解析宿主菜单结构的 Web 扩展（例如接管输入框的模型与推理等级菜单）应跳过 `aria-hidden="true"` 的子节点，再按语义选择器读取条目：模型列表中的 `[role="none"]` 只是行包装节点，既没有 `aria-checked` 也不绑定选择操作，选中状态与点击都必须落在它内部的 `[role="menuitemradio"]` 按钮上；把包装节点当条目读取或调用 `click()` 选不到模型。按 `children[i]` 固定下标取值、或要求容器内每个子节点都是条目的写法，在装饰节点出现后会直接失效。无法识别结构时应回退宿主原生界面，而不是阻断宿主菜单；宿主私有 DOM 不承诺跨版本兼容。

## 单实例 Node 后端（`backend`）

- 入口为包内 `.mjs` 文件（≤ 2 MiB），导出 `activate(ctx)` 或 `default.activate(ctx)`，运行在共享 Host 托管的独立子进程（`ExtensionBackendProcess`）中。
- `ctx` 提供 `extensionId`、`extensionDir`、`dataDir`（`$CODEXHOST_DATA_DIR/host-extension-data/<id>`）、`handle(method, handler)`、`readSettings()` 与 `writeSettings(values)`；可返回同步或异步清理函数 / `{ dispose() }`。
- `HostExtensionManager` 在共享 Host 启动时自动拉起已启用后端，在启停、更新、卸载、恢复与 Host 关闭时串行对账并优雅回收旧进程。更新失败或异常退出记录在诊断日志与 `backendState: "failed"`，不会拖垮 Host。
- **进程隔离不是权限沙箱**：后端以当前本机用户权限运行，只启用你信任的扩展。

### 通用宿主后端能力：任务活动摘要、Harness 展示元数据与托管原生浮窗

支持这些能力的宿主会在 `HostExtensionBackendContext`（定义于 [`packages/shared-contracts/src/extension-services.ts`](../../packages/shared-contracts/src/extension-services.ts)）上提供可选的 `ctx.activity`、`ctx.notifications`、`ctx.harnesses` 与 `ctx.windows`。扩展应对这些属性做存在性检查，并在旧宿主、SSH 远程托管或未安装独立 Desktop Shell 时优雅降级。`ctx.notifications` 可选只表示运行时宿主是否提供通知服务，与清单权限、宿主是否识别 `permissions` 字段无关（后者见上文清单兼容性）。

| 接口 | 契约与行为 |
| --- | --- |
| `ctx.activity.read()` | 返回 `ExtensionActivitySnapshot`（`{ epoch, revision, running, waiting, sessions, notifications }`）。`sessions` 最多 32 条，按 `waiting > running > failed > completed/idle` 与更新时间排序，仅包含 `threadId`、`title`、`project`、可选 `harness: { id, name }`、`state` 与 `updatedAt`，以及原生子智能体在可靠来源存在时的可选 `parentThreadId`、`agentNickname` 与 `agentRole`（显式名称为空或为通用工具名时，`title` 按 `agentNickname` / `agentRole` / `agentPath` 解析显示名，来源未知时保持原默认值）；`notifications` 最多 256 条，包含 `threadId`、`key`、`kind`（`completed` / `failed` / `approval` / `question`）与递增 `revision`。**不暴露**提示词、工具输出或对话 Transcript。 |
| `ctx.notifications.subscribe(listener)` | 订阅宿主通知事件流；须在 `manifest.permissions` 声明 `notifications:subscribe`，否则 `subscribe()` 抛出权限错误，宿主也不会为未获准的后端建立通知订阅（后端绕过 SDK 直接发送订阅 IPC 请求同样被拒绝，取消订阅不受影响）。事件仅含 `epoch`、`threadId`、`kind`（`completed` / `failed` / `approval` / `question`）、稳定去重 `key`、`revision`、`timestamp`，以及可选的 `roomId`、`turnId`、`requestId`；**不包含**会话标题、提示词、回复、命令/工具参数、本地路径或凭据。会话标题可能由首条提示词派生，因此不随事件下发；需要展示文案的扩展按 `kind` 生成固定状态文案。直接复用宿主活动管线的通知产生、按轮次/请求的去重与过滤：同一轮次或交互请求只派发一次；首次补种读取只建立活动快照与去重基线，订阅前已有的通知不重放，补种期间到达的实时事件照常派发；手动停止/取消/插话中断不通知；委派、子会话与群聊抑制规则及静默群聊沿用宿主判定，被抑制的完成不会在子会话结束后补发；同一轮次先被群聊挂起、随后收到可见的最终裁决时，最终裁决生效；订阅不改变 `ctx.activity.read()` 的快照语义。返回函数或停用后端会释放订阅；单个 `listener` 同步抛错或其返回的 Promise 被拒绝，都会被隔离并回收该订阅，不影响其他订阅者、宿主通知和后端进程。事件只由 Host 侧校验后经 IPC 推送。 |
| `ctx.activity.watchUnread?.(threadIds, callback)` | 只读订阅 0–256 个本地原生 Thread 的权威已读状态，覆盖父 Thread 与派发子 Thread。订阅时先推送全 `null` 的暂定快照；官方读取完成后推送以 Thread id 为键、值为 `true`（未读）/ `false`（已读）/ `null`（权威状态不可用）的完整快照，`null` 不等于已读。官方 `thread/readState/changed` 会触发跨入口刷新；读取前不打开 Thread、不写已读，也不占用或推进 activity 的 `epoch` / `revision` 及通知确认语义。外部 Harness Thread 或旧协议未返回 `readState` 时为 `null`。返回函数或停用后端会释放订阅；旧宿主可能没有此方法，扩展应检查可用性。 |
| `ctx.harnesses.describe(id)` | 按需读取已安装 Harness 的 `ExtensionHarnessPresentation`（`id`、`name`、可选 `icon` 与受限 `iconStyle`），未找到时返回 `null`。官方会话使用保留标识 `codex`。与通用设置（上限 4）、活动摘要（上限 4）、窗口导航（上限 4）使用**独立 IPC 并发配额**（Harness 元数据上限 16），避免并发拉取图标时挤占设置或误报缺失。 |
| `ctx.windows.available` | 宿主是否在当前安装布局中找到独立 CodexHost Desktop Shell 可执行文件（`CODEXHOST_DESKTOP_SHELL_PATH`）。 |
| `ctx.windows.clickThroughSupported` | 当前宿主显示服务是否支持基于全局光标坐标的透明区域点击穿透。macOS、Windows 与 Linux X11 为 `true`（当 `available` 为 `true`）；**Linux Wayland 为 `false`**。 |
| `ctx.windows.open({ url, width, height })` | 为当前扩展后端幂等地打开单个无边框、透明、置顶、跳过任务栏的受管原生浮窗。仅接受显式端口且无 userinfo 的 `http://127.0.0.1:<port>/...`，逻辑宽高限定在 `96..=640`；更换 URL 需先 `close()` 再 `open()`。 |
| `ctx.windows.close()` | 关闭当前扩展后端持有的原生浮窗。扩展禁用、更新、卸载、异常退出及共享 Host 退出时都会自动销毁窗口并回收进程树。 |
| `ctx.windows.showHost(route?)` | 唤起并导航**独立 CodexHost Desktop Shell** 主窗口（不会控制独立的官方 Codex Desktop 进程）。仅允许根相对路径 `/`、`/?...` 或 `/#...`（≤ 2048 字符，禁止控制字符、空白、反斜杠及 `token` 查询参数），自动保留主壳已有 Web 登录态。主窗口显示主 Web 应用时，带非空 `session` 或 `room` 且 fragment 为空或仅含 `sidechat=...` 的路由（如 `/?session=...`、`/?room=...`、`/?session=...#sidechat=...`）在页内免刷新切换。应用启动或 Host 连接未就绪时只保留最后一次目标。其他 fragment（如 `#settings`）以及从登录页或 `/extensions` 恢复页发起的切换会触发完整导航。 |

#### 订阅已配对设备的通知

默认只接收本机通知。在本机 Web 管理界面编辑已验证身份的远程设备，打开「通知本机插件」并保存。设备暂停时停止投递，取消授权或移除设备后不再转发，换绑到其他设备须重新授权。

有 `notifications:subscribe` 权限的后端调用 `ctx.notifications.subscribe(listener, { includeRemote: true })` 可同时接收本机及所选设备的实时通知。旧订阅保持不变。远端事件包含 `sourceHostId`、`threadId`、`kind`、`key`、`epoch`、`revision`、`timestamp` 和可选的 `roomId`。用 `key` 去重，不要跨设备比较进度序号。宿主已在目标标识中区分设备，打开会话时使用 `/?session=` 加上经 `encodeURIComponent` 转义的 `threadId`，群聊使用 `/?room=` 和转义后的 `roomId`。

投递复用 Web 服务的 Peer 通知通道，无需打开该设备的会话页面。远端事件不带会话标题、正文、路径或凭据，不写入本机活动快照、运行数或未读状态。

#### 活动摘要生命周期与状态语义

- **按需订阅与释放**：SSH 远程托管禁用扩展时不创建活动跟踪器；常规模式下仅在启用后端首次调用 `ctx.activity.read()`、`ctx.activity.watchUnread()` 或 `ctx.notifications.subscribe()` 时订阅 `ClientChannelEvents`，并在最后一个消费活动摘要的扩展后端停止/失败或 Host 退出时自动退订并清空状态。首次读取会从宿主内存补种当前宿主可读取的运行中或等待交互会话（原生 Codex 会话仅在启用 `NativeClientChannel` 的共享宿主路径下参与补种），不扫描冷历史；最多等待首轮快照 250ms，后续读取可获取迟到或重试成功的状态，补种本身不产生完成/失败通知。
- **Web 本地提醒不是原生已读状态**：Web 侧栏当前的完成提醒和手动标未读保存在浏览器运行时，打开会话只清除该本地提醒；`watchUnread` 不把这些本地 Set 当作官方 `readState`，本改动也不新增 Web 写原生已读状态的权限或调用。只有 Host 实际产生 `thread/readState/changed` 或 `thread/read.readState` 变化时，订阅才会更新；否则保持原权威值或返回 `null`。
- **部分派发子会话没有权威值**：官方只对 eligible 的持久化用户 Thread 提供 read state；部分原生 SubAgent、Internal、ephemeral 等来源会被官方排除。对这些 Thread 返回 `null`，扩展必须保留“未知”展示，不能按已读隐藏，也不能据此推断父/子整组已读。
- **不唤醒冷会话**：改名或元数据变更事件（`thread/name/*`、`thread/metadata/*`）仅刷新已跟踪会话的轻量元数据，不触发会读取冷历史或恢复外部 Session 的 `clientSnapshot()` 路径；冷外部会话活动读取同样直接消费已持久化元数据与子 Agent 运行态。
- **子 Agent 活跃态与重试**：结合 `activeTurnId` 与投影后的 `thread.status.type === "active"` 判断运行态，父 Thread Turn 结束但子 Agent 仍在运行时保持 `running` 并延后发出完成通知，直至全部子 Agent 结束转入 `idle`。快照读取瞬时失败时在同一生命周期内执行有界重试而不丢弃完成标记；重试耗尽后再移除不可读条目。重启 Host 会更换 `epoch`，扩展可用 `(epoch, revision)` 维护已读位置；历史快照不会自行产生完成通知。

#### 托管原生浮窗安全边界与平台支持矩阵

原生浮窗由独立 Rust Desktop Shell 以 `--extension-window` 辅助模式启动，不占用主壳单实例锁。窗口仅允许导航到初始 loopback URL（严格校验 origin + path + query）并拒绝所有新窗口弹窗；capability（`extension-window`）仅向 `extension` webview 开放 `extension_window_drag` 与 `extension_window_hit_regions` 两个最小命令。页面可通过注入的冻结桥接 `window.codexhostWindow` 调用：

- `window.codexhostWindow.clickThroughSupported`：只读布尔值，标明当前环境是否启用点击穿透；
- `window.codexhostWindow.startDragging()`：触发原生窗口拖动；
- `window.codexhostWindow.setHitRegions([{ x, y, width, height }])`：以窗口逻辑坐标声明最多 16 个交互矩形（范围 `0..=640`）；返回 `Promise<boolean>`（支持点击穿透时生效并返回 `true`，降级环境校验后返回 `false`）。

窗口初始位置基于配置的逻辑宽高与显示器缩放系数计算（不依赖隐藏窗口的 `outer_size()`），位置持久化在扩展私有数据目录并在显示器布局变化后自动恢复到可见区域。

| 平台 / 环境 | `ctx.windows.available` | 透明置顶与拖动 | 点击穿透（`setHitRegions`） | `showHost(route?)` 目标 |
| --- | --- | --- | --- | --- |
| macOS（独立 Desktop Shell） | 支持（Host 本机） | 支持 | 支持（`clickThroughSupported: true`） | 独立 CodexHost Desktop Shell |
| Windows（独立 Desktop Shell） | 支持（Host 本机） | 支持 | 支持（`clickThroughSupported: true`） | 独立 CodexHost Desktop Shell |
| Linux X11（独立 Desktop Shell） | 支持（Host 本机） | 支持 | 支持（`clickThroughSupported: true`） | 独立 CodexHost Desktop Shell |
| Linux Wayland（独立 Desktop Shell） | 支持（Host 本机） | 支持 | **显式降级不支持**（`clickThroughSupported: false`，不启用全局光标轮询与点击穿透，避免交互锁死） | 独立 CodexHost Desktop Shell |
| 无独立 Desktop Shell / 仅官方 Codex Desktop / 远程浏览器 | `false`（远程访问只在 Host 本机可用） | 不可用 | `false` | 不可用（不会控制独立 Codex Desktop 进程） |

## 统一 Host RPC、Web 薄代理与市场

所有管理与运行时操作统一走 `codexhost/extensions/*`（由共享 Host 的 `HostExtensionManager` 处理；SSH 远程托管 Host 拒绝这些方法返回 `-32601`）：

| RPC 方法 | 用途 |
| --- | --- |
| `list` / `snapshot` | 返回含修订号与诊断的管理列表（默认省略大图截图以减小轮询载荷；详情弹窗按需经 `asset` 懒加载）/ 仅供已启用扩展使用的运行态快照 |
| `catalog` | 并发竞速拉取市场索引 `catalog.v2.json`（GitHub Raw 与 jsDelivr 镜像，支持磁盘持久化 SWR 缓存与后台 `/stats.json` 实时总量/`downloads7d` 7 天滚动下载量合并；可选 `featured` / `featuredOrder` 精选字段与 `changelog` 最近版本变更记录） |
| `catalogIcon` | 按目录扩展 ID 拉取并磁盘缓存远程光栅图标（仅允许 HTTPS 与 PNG/JPEG/WEBP 魔数校验，防止 SSRF 与外链直连超时） |
| `catalogScreenshot` | 按目录扩展 `(id, index)` 拉取并磁盘缓存远程预览图（仅允许 HTTPS、图片 Content-Type 白名单、512 KiB 上限与 PNG/JPEG/WEBP 魔数校验，防止 SSRF 与客户端直连外链破图） |
| `install` / `update` / `uninstall` | 支持 `catalog`、`github`、`zip`（base64；拒绝 `localZipPath`）与 `localDir`；代次原子替换 |
| `enable` / `disable` / `recover` | 带 `expectedRevision` 乐观锁更新 `enabled.json`；`recover` 一键清空启用列表 |
| `asset` | 安全读取公开静态资源、声明的前端入口及包内 `.mjs` 模块，严格禁止读取 `backend.entry` 或路径穿越 |
| `settings/get` / `settings/set` | 带 `expectedSettingsRevision` 读写独立 `settings.json`（≤ 1 MiB） |
| `backend/invoke` | 按 `(id, activationId?, method, params?)` 调用已启用且激活成功的单实例后端 |
| `threadTree` | 读取只读本地会话树与上下文交接快照（`ThreadTreeSnapshot`，供 Web 扩展 `api.threads.watchTree` 按需获取） |

- **安装插件时点 Star**（`codexhost/githubStar/extensions/get` / `set`，`host-runtime` 的 `extension-github-stars.ts`）：在从插件市场（`catalog`）或 GitHub（`github`）首次安装插件时，Host 可通过本机已登录的 `gh` 单向为插件的 GitHub 仓库点 Star；卸载插件不会取消 Star，也不追踪历史点过的仓库。
  - 仓库来源：`github` 安装取 `source.repository`；`catalog` 安装取 `manifest.repository`，没有时取市场条目的 `repository`。`localDir`、`zip` 安装、默认种子安装、`update` 以及 `BytePioneer-AI/codex-host` 自身仓库均不触发。
  - 安装时确认：仅在本机 `gh` 已登录、用户尚未勾选「不再提醒」（偏好为 `enabled: null`）且目标仓库尚未被 Star 时弹出轻量确认框，提供「安装并点 Star」「仅安装」与「不再提醒」复选框。勾选「不再提醒」后将偏好（`enabled: true` 或 `false`）写入 Host 数据目录的 `extension-github-stars-v1.json`（Desktop 与 Web 共用），后续安装不再弹窗。
  - 已安装插件补 Star（`codexhost/githubStar/extensions/backfill/get` / `set`）：打开「插件」页时，若本机 `gh` 已登录、用户没有选过「不再点 Star」（`enabled: false`）、提示从未出现过，且已安装的 `catalog` / `github` 插件里有尚未 Star 的仓库，页面右下角弹出一次非阻断浮窗，写明会点 Star 的仓库数 N，提供「一键点 Star」和「暂不需要」。浮窗真正渲染出来时（打开的是插件独立页面就不算），前端以 `action: "shown"` 把 `backfillPrompted: true` 写进 `extension-github-stars-v1.json`，写入失败会有限次重试；写入成功后，不论用户点 Star、关闭还是直接离开，都不会再出现（重试全部失败时，下次打开插件页仍可能再弹一次）。浮窗出现过之后切到插件独立页面再回来，本次也不会再显示。`action: "star"` 只给仍未 Star 的仓库点 Star，每次 PUT 前都会重新读偏好，中途选了「不再点 Star」就停；结果里的 `status` 区分 `done`（全部点上、本来就没有要点的，或因中途选了「不再点 Star」而停下，此时剩余仓库不会被点）、`partial`（部分失败）和 `failed`（`gh` 列不出或一个都没点上），界面分别给出提示。本地目录、ZIP 和 `BytePioneer-AI/codex-host` 自身照旧不处理。
  - 和 About 页的 Star 按钮一样，SSH 托管 Host 与远程 Web 客户端不能使用本机 `gh`，返回 `ghAvailable: false`（补 Star 返回 `show: false`），不弹出安装确认，也不弹补 Star 浮窗。
- **变更广播**：任意安装、更新、启停、恢复、卸载或设置写入都会递增 Host 修订号并发布 `extensions-changed` Client Channel 事件。
- **Web 薄代理（`packages/web-server`）**：不持有任何扩展磁盘目录或子进程，全部在现有 `auth.gate` 鉴权与同源门禁（`--no-auth` / `--safe-mode` 返回 `403`）之后代理至共享 Host：
  - `POST /api/ch/v1/rpc` 与 `GET /api/ch/v1/events`：透传 `codexhost/extensions/*` RPC 与 `extensions-changed` 事件；
  - `POST /api/extensions/upload`（`Content-Type: application/zip`，≤ 64 MiB）：流式读取 ZIP 后转为 `install` / `update` RPC；
  - `GET` / `HEAD /api/extensions/catalog-icon?id=<id>`：向 Host 请求已校验并缓存的市场图标字节，返回私有缓存头、`X-Content-Type-Options: nosniff` 与 `Cross-Origin-Resource-Policy: same-origin`；
  - `GET` / `HEAD /api/extensions/catalog-screenshot?id=<id>&index=<index>`：向 Host 请求已校验并缓存的市场预览图字节，返回相同安全与缓存响应头；
  - `GET` / `HEAD /api/extensions/assets/:id/:activationId/:digest/*`：向 Host 请求资产并返回 `Cache-Control: private, max-age=31536000, immutable`、`X-Content-Type-Options: nosniff`、`Cross-Origin-Resource-Policy: same-origin`；对缺失、代次不匹配及 `backend.entry` 统一返回 `404`。
- **Console 转发（`packages/console-server`）**：`/api/extensions/*` 写操作转发至共享 Host RPC，共享 Host 未运行时返回 `503`；只读列表与市场查询在离线时支持直接读取磁盘/拉取目录。
- **双端统一 UI**：Desktop「设置 → 插件」和 Web「插件」工作区内的插件中心提供一致的导航与布局。顶部标题右侧保留「制作插件」与「导入插件」，下方单行吸顶导航按「全部 / 已安装 (N) / 分类」排列，右侧收纳搜索、排序切换器（「推荐 / 最多安装 / 最新上架 / 最近更新」）、能力与内容语言「筛选」浮层及「更多（刷新/复制目录/紧急恢复）」菜单。市场列表与「精选推荐」复用 `packages/shared-contracts` 共享排序与相关性引擎：始终将当前宿主机兼容的扩展排在不兼容扩展之前（含对称过滤仅注入单端的外观主题）；默认「推荐」综合 `downloads7d`（缺失时平滑降级为按上架天数衰减的安装速度）、低惯性历史下载、带周装机门槛防刷的社区点赞 `likes`、Star、带图标与截图的指数半衰新品加权、有上限的近期更新加权、超 45 天无更新的温和陈旧衰减及元数据完整度，并在默认全部视图启用两级多样性配额（前 6 位同作者/互斥槽位 ≤ 1、同主分类 ≤ 2；前 12 位同作者/互斥槽位 ≤ 2、同主分类 ≤ 3）与前 10 位 1 席合格新品保底展示位；搜索时按名称/ID、作者/分类、简介、详情分层相关性加权排序。默认市场首页展示 3 列「精选推荐」卡片（保留全部显式 `featured: true` 扩展并按 `featuredOrder` 与推荐分排序，不因当前宿主机过滤；无显式标记时按当前宿主机优先、官方优先与推荐分兜底前 3）与 2 列无框「社区扩展」列表，卡片区分未安装、已安装（已启用）、已安装未启用与可更新状态；「已安装」页采用 2 列无框列表并保留启停开关、未启用标签、更新按钮、打开页面入口与异常提示。市场图标与未安装扩展的界面预览图在 Web 分别走 `/api/extensions/catalog-icon` 与 `/api/extensions/catalog-screenshot` 代理，在 Desktop 分别走 `codexhost/extensions/catalogIcon` 与 `codexhost/extensions/catalogScreenshot` RPC 内存缓存，已安装扩展优先复用本地 `iconDataUrl` 与包内 `asset` 截图。卡片仅在跨端不适用（目标平台不包含当前宿主机）时提示「仅桌面端 / 仅 Web 端」，完整平台与能力徽章、截图画廊及 `settingsSchema` 设置表单在插件详情弹窗中展示。Desktop 侧栏也支持旧版 `api.settings.registerPage` 自定义页；同一扩展声明了 `page` 时优先展示独立页面。

## 作者与打包指南

开发、打包、隔离实测与市场投稿步骤见 [扩展开发 Skill](../../.agents/skills/codexhost-add-desktop-extension/SKILL.md)。对于含 `desktop` 入口的包，仍可用仓库工具打包静态入口：

```bash
: "${EXTENSION_SOURCE_DIR:?请先设置扩展源码目录}"
npx tsc -b packages/harness-plugin-files
node tools/build-desktop-extension.mjs "$EXTENSION_SOURCE_DIR" "<输出目录>"
```

含 `page`、`widget`、`web` 或 `backend` 的统一扩展直接将 `manifest.json` 与构建后的 `.mjs`/`.css`/静态资源打入 `.zip`（或在开发期通过本机目录 `localDir` 安装），在 Desktop 或 Web 的「插件」中心导入安装后即自动跨端启用（存在槽位冲突或后台启动失败时保留为未启用状态）。
