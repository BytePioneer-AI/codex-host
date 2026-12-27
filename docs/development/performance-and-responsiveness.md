# 性能与交互流畅度开发指南

本指南沉淀 `codexhost` 在 Web / Desktop / Renderer / Host Runtime 中的运行时响应与交互流畅度规范及可复用原语。新增设置页、侧栏功能页、数据列表、拖拽/滚动交互或并发 RPC 时遵循本指南；做专项巡检或排查卡顿时配合 [`codexhost-perf-audit`](../../.agents/skills/codexhost-perf-audit/SKILL.md) 执行静态扫描与 Chrome CDP 实测。

核心原则：**将「用户点击/拖动这一刻的视觉响应」与「外部 CLI 探测、磁盘全量扫描、公网 I/O」彻底解耦。**

---

## 1. 本地页面秒开与异步加载

### 1.1 严守 HTTP/1.1 6 连接预算，杜绝队头阻塞

浏览器对同源 `127.0.0.1:<port>` 最多同时建立 **6 条 HTTP/1.1 连接**。若后台低优先级任务瞬间占满 6 条连接，连 2ms 的纯本地配置读取、切页懒加载 JS 都会被迫排队数百毫秒甚至数秒。

- **后台探测限流 `<= 2`**：按 Harness / 账号 / 节点扇出的 CLI 探测或健康检查，禁止使用无界 `Promise.all(items.map(...))`，必须走有界并发池（如 `runWithConcurrencyLimit` / 并发门控 `<= 2`），永远留出至少 4 条快车道给用户当前交互。
- **远程媒体/图标限流 `<= 3~4`**：列表图标与头像通过视口懒加载 + 有界并发加载，避免挤占 RPC 连接。
- **启动期错峰让路**：全局后台轮询（如额度浮球）延迟启动并在设置弹窗等前台面板打开时暂停让路，关闭后再恢复。
- **同源读请求单飞去重**：只读高频 RPC 在网关层做 in-flight 去重（`READ_ONLY_DEDUPE_METHODS`），显式 `refresh: true` / `force: true` 或写操作自动绕过并清理旧飞行请求。

### 1.2 跨 Tab 瞬显（Stale-While-Revalidate）

切换设置子页或侧栏视图会卸载并重建页面组件，**不要把远程或慢计算结果只存在组件局部状态里**：

- **文档级内存快照**：以 `WeakMap<Document, ...>` 或模块级缓存保留最近一次成功渲染的数据，切回时 **0ms 先画旧快照**，不白屏、不闪整页「正在加载…」，后台静默刷新并局部更新。
- **新鲜窗口跳过**：刚成功拉取不久（如 30–60s）的只读快照，重进页面直接复用，避免每次切 Tab 都重跑全量探测。
- **显式刷新与变更直通**：用户点击「刷新」、修改筛选条件、或发生登录/切换/启停/安装等写操作时，必须绕过缓存并立即失效相关条目，绝不返回过时结果。
- **凭据安全边界**：只对无敏感信息的默认只读视图（如默认用量快照、发版历史）使用带大小与 TTL 上限的 `localStorage`；包含访问令牌、凭据或会话密钥的状态（如 `WebAccessState`）**严格只存内存，禁止写入 `localStorage`**。

### 1.3 后端非阻塞 SWR、短期 TTL 与闲时预热

- **先返回缓存，再让出事件循环刷新**：服务端 SWR 路径必须先完成内存聚合与结果返回，再通过 `yieldToEventLoop()` 在下一个事件循环启动同步磁盘/SQLite/CLI 扫描，避免「假异步」卡住当次响应。
- **轻量元数据快路径**：高频校验本地持久化文件时，优先 `stat()` 比对 `ino`/`size`/`mtimeMs`/`ctimeMs`，仅在文件变动或缺失时才 `open + read` 深校，且跨源并行执行。
- **短期 TTL + 代际防覆盖**：慢 CLI 探针与公网探测在 Host/Server 侧维护带 TTL 的内存缓存与 in-flight 去重，并以按对象递增的代际号防止旧飞行请求在变更失效后回写脏值；不缓存失败、拒绝、未就绪或登录进行中的瞬态结果。
- **启动闲时预热**：高开销本地索引可在 Host 启动后延迟数秒异步预热；定时器必须调用 `.unref()` 并在 `close()` 中清除与 `AbortController` 取消，避免阻塞退出或拖慢测试。

### 1.4 公网 I/O 非阻塞与代理资源落盘

- **公网绝不阻塞本地首屏**：中继测速、GitHub Releases、远程贡献者/赞助者 JSON 必须异步加载或先展示本地/缓存状态，单个调用方 `AbortSignal` 取消不得误杀共享飞行请求。
- **代理远程资产落盘缓存**：通过 Host 代理拉取的远程商店图标与截图按校验后的 `id + version + URL 哈希` 落盘，并配置条目数/字节上限淘汰旧文件，后续请求本地直出。
- **视口懒加载**：远程图片/头像统一加 `loading="lazy"` + `decoding="async"`；由脚本或 Canvas 驱动的列表图片通过 `IntersectionObserver` 按可视区与首屏预算分批拉取，悬停/聚焦项可按需提权。

---

## 2. 60–120fps 交互流畅度

### 2.1 拖拽与壳层动画协调

- **指针拖拽直驱，不加多余 rAF 包装**：分隔线与内容宽度句柄的 `pointermove` 直接同步更新 CSS 变量/整数像素宽，避免引入额外 1 帧滞后；在 `pointerdown` 时缓存容器缩放比、基准宽高等不变几何，拖拽期间仅做纯数值计算，不反复调用 `getBoundingClientRect()`。
- **统一运动态降噪**：拖拽与侧栏开关期间在应用根节点挂起 `[data-dragging]`、`[data-width-dragging]`、`[data-animating]`，非关键观察者通过 `ui-primitives` 的 `isShellResizing` / `observeShellResize` / `createShellResizeDeferrer` 暂停并在结束后一次补齐；同步关闭对应过渡动画，防止指标药丸或句柄在拖动中拉伸滞后。
- **保留实时阅读锚点**：宽度变化会引起文本重排，长对话滚动容器通过增量阅读锚点补偿（`readingAnchorDelta`）在拖拽过程中保持顶部可见行稳定，不得为了省算力破坏锚定体验。

### 2.2 滚动与悬停热路径零回流

- **禁止逐帧强制同步布局**：`scroll`、`pointermove`、`ResizeObserver` 回调中严禁混写 DOM 后立刻读 `getBoundingClientRect()`、`getComputedStyle()`、`offsetWidth` 或调用 `document.elementFromPoint()`；坚持先读后写、按 `ResizeObserver` / `resize` 失效缓存盒模型、按 `tagName|className` 缓存静态样式值。
- **高频事件合并与停滚回显**：高频 `pointermove` 合并到每帧一次 rAF；滚轮滚动时一次性隐藏悬浮高亮并在停滚短窗口（如 120ms）后回显到新光标行（若用户主动移动鼠标则立即取消等待），同时保留键盘 `:focus-visible` 焦点高亮与 FLIP 滚动补偿。
- **幂等属性写入与 O(1) 空态短路**：滚动状态标记仅在值变化时写 `dataset`（避免每帧触发样式重算）；划词浮条等全局滚动监听用 Ref 维护当前是否存在非折叠选区，无选区时 `onScroll` 直接 O(1) 返回，不走 DOM 遍历与 `window.getSelection()`。
- **原生 CSS 优先于 JS 测量**：文本截断使用原生 `text-overflow: ellipsis` + `overflow: hidden`；指示器（如 `SlidingTabs` 药丸）在布局完成后的 `ResizeObserver` 回调中无过渡同步对齐，避免每帧手动计算尺寸。

---

## 3. 仓库可复用原语目录

新增同类能力时优先复用已有模块，避免平行实现：

| 场景 | 已有模块 | 说明 |
| --- | --- | --- |
| 拖拽/动画态观察者降噪 | [`apps/web-ui/packages/client/ui-primitives/src/shell-resize.ts`](../../apps/web-ui/packages/client/ui-primitives/src/shell-resize.ts) | `isShellResizing`、`observeShellResize`、`createShellResizeDeferrer`、`observeVerticalScrollRect` |
| 滚动状态幂等标记 | [`apps/web-ui/packages/client/ui-workspace/src/client/rows/sidebar-hover.ts`](../../apps/web-ui/packages/client/ui-workspace/src/client/rows/sidebar-hover.ts) | `markScrollContainerScrolling`（仅状态变化时写 `data-scrolling` 并管理静止清理） |
| 划词浮条 O(1) 滚动短路 | [`apps/web-ui/packages/client/ui-primitives/src/SelectionActions.tsx`](../../apps/web-ui/packages/client/ui-primitives/src/SelectionActions.tsx) | `hasNonCollapsedSelectionRef` 空态短路与全生命周期同步参考 |
| 网关只读 RPC 去重 | [`packages/web-server/src/ch-client-gateway.ts`](../../packages/web-server/src/ch-client-gateway.ts) | `READ_ONLY_DEDUPE_METHODS` 与写操作/强制刷新失效前缀 |
| Host 慢探针 TTL 缓存 | [`packages/host-runtime/src/harness-probe-cache.ts`](../../packages/host-runtime/src/harness-probe-cache.ts) | `HarnessProbeCache`（TTL + in-flight 去重 + 代际防覆盖 + 变更失效） |
| 中继节点 TTL 缓存 | [`packages/web-server/src/remote-relay/v2-catalog-cache.ts`](../../packages/web-server/src/remote-relay/v2-catalog-cache.ts) | `OfficialV2ProbeCache`（60s TTL + `force: true` 绕过） |
| 本地统计预热与真 SWR | [`packages/host-runtime/src/usage-statistics.ts`](../../packages/host-runtime/src/usage-statistics.ts) | `scheduleWarmup()`、先聚合再 `yieldToEventLoop()` 后台刷新 |
| 扩展图标有界落盘缓存 | [`packages/harness-plugin-files/src/host-extension-sources.ts`](../../packages/harness-plugin-files/src/host-extension-sources.ts) | `createCatalogImageCache`（版本化键 + 内存/磁盘上限淘汰） |
| 设置页并发限流与快照 | [`packages/renderer-extension/src/settings/accounts-cache.ts`](../../packages/renderer-extension/src/settings/accounts-cache.ts)、[`connections-cache.ts`](../../packages/renderer-extension/src/settings/connections-cache.ts) | `runWithConcurrencyLimit`、`boundConnectionsProbeDiagnostics`、文档级快照 |
| 用量统计前端 SWR | [`packages/renderer-extension/src/console/usage/swr-cache.ts`](../../packages/renderer-extension/src/console/usage/swr-cache.ts) | 文档级 LRU + 有界默认视图 `localStorage` 持久化 |
| 远程访问纯内存 SWR | [`apps/web-ui/packages/client/ui-codexhost/src/client/connect-devices-cache.ts`](../../apps/web-ui/packages/client/ui-codexhost/src/client/connect-devices-cache.ts) | 含令牌状态的纯内存缓存（禁止落盘） |
| 语音配置单飞 SWR | [`apps/web-ui/packages/client/ui-codexhost/src/client/voice-config-cache.ts`](../../apps/web-ui/packages/client/ui-codexhost/src/client/voice-config-cache.ts) | `fetchVoiceConfigSwr` 单飞去重与写入同步 |
| 图标/头像视口懒加载 | [`apps/web-ui/packages/client/ui-codexhost/src/client/extension-icon-loader.ts`](../../apps/web-ui/packages/client/ui-codexhost/src/client/extension-icon-loader.ts)、[`packages/renderer-extension/src/settings/contributors-avatar-loader.ts`](../../packages/renderer-extension/src/settings/contributors-avatar-loader.ts) | `IntersectionObserver` + 有界并发门控与悬停提权 |
