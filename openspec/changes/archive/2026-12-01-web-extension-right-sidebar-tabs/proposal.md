# Proposal

## Why

独立 Web 的右侧工作区面板（`ui-sidebar-right`）支持开始页（Guide）入口卡片、原生多标签栏、分屏与持久化布局，但当前 `WebExtensionApi` 仅提供左侧栏与主区面板注册（`api.panels.register`），未开放右侧工作区标签页能力。外部 Web 扩展（如 `git-chopsticks`）为了进入右侧工作区，只能通过 `MutationObserver` 与定位 overlay 进行 DOM 注入，既容易与原生标签切换、分屏和主题冲突，也难以在禁用或热更新时干净回收。

## What Changes

- 在 `@codexhost/shared-contracts` 的 `WebExtensionApi` 上以纯增量、向后兼容的方式新增可选属性 `rightSidebar`，提供：
  - `registerTab(tab)`：注册原生右侧工作区标签页，支持双语标题与副标题、受限图标 URL、单例/多开（`multiple`）、切换保活（`keepMounted`）、开始页卡片展示（`showInGuide`）、顶栏常驻快捷按钮（`pinInStrip`）以及带生命周期与会话上下文的 DOM `render` 回调。
  - `openTab(id, options?)`：自动展开右侧栏并打开或聚焦对应扩展标签页，无活跃会话或未注册时返回 `false` 而不抛未捕获异常。
  - `toggleTab(id, options?)`：在目标标签页已激活且可见时关闭/切离，否则展开右侧栏并打开。
- 在 `ui-sidebar-right` 中以最小增量开放顶栏快捷按钮列表插槽 `sidebar.right.strip.action`（位于顶栏右侧全屏/收起按钮前，无注册项时零 DOM 开销），并在 `SidebarRightController` 提供按 `kind` 关闭已打开标签页的清理方法 `closeTabsOfKind(kind)`。
- 在 `ui-codexhost` 的原生 Web 扩展宿主中实现 `rightSidebar` 桥接：强制命名空间前缀隔离、图标 URL 安全校验、容器语言与明暗色及 `--cx-page-*` 语义变量同步、渲染错误温和降级隔离，以及停用/热更新/卸载全链路回收。

## Decisions

- **纯增量可选契约**：`WebExtensionApi.rightSidebar` 设为可选属性，不改动 `manifestVersion: 2` 校验格式，老宿主与现有扩展（`page`、`widget`、`panels`、`dom.mount`、`desktop`、`backend`）零破坏。
- **强制宿主命名空间前缀**：底层 `sidebarRightTabs` 注册的 `id` 与 `kind` 强制使用 `cx-ext-right-tab:${extensionId}:${tabId}`，确保扩展绝对无法覆盖或遮蔽内置 `kind`（`files`、`terminal`、`browser`、`plan`、`guide`、`subagent` 等），也避免跨扩展冲突。
- **图标 URL 白名单**：仅允许当前扩展通过 `api.assets.url(...)` 生成的受鉴权同源资产路径，或受限 `data:image/(png|jpeg|webp|svg+xml)` 数据 URL，并以 `<img>` 渲染，拒绝 `javascript:`、任意外链与其他扩展路径。
- **顶栏常驻入口采用原生插槽**：通过 `ui-sidebar-right` 的 `sidebar.right.strip.action` 列表插槽挂入顶栏 `chrome` 区，与全屏/收起按钮共享一致的图标按钮几何尺寸、提示气泡、明暗主题与窗口拖拽排除区域，卸载即移除。
- **卸载回收与历史布局兜底**：扩展停用或调用注册 disposer 时，先中止挂载 `AbortSignal`、执行清理回调并关闭各已加载会话中打开的对应扩展标签页；若跨刷新持久化布局中残留已卸载扩展的标签页记录，复用 `ui-sidebar-right` 原生未知类型兜底视图（温和提示且可正常关闭），不崩溃也不破坏其它内置标签页。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `host-extensions`: 为统一宿主插件的 Web 注入 API 新增可选的原生右侧工作区标签页注册与控制契约（`api.rightSidebar`）、命名空间隔离、图标安全边界与生命周期回收。

## Impact

- `packages/shared-contracts`: 扩展 `web-native-extensions.ts` 公共类型定义。
- `apps/web-ui/packages/client/ui-sidebar-right`: 新增 `sidebar.right.strip.action` 列表插槽声明与渲染，以及 `SidebarRightController.closeTabsOfKind`。
- `apps/web-ui/packages/client/ui-codexhost`: 新增 `native-extensions/right-sidebar.tsx` 与对应样式，接入 `api.ts` 与 `contributions.ts` 的生命周期回收，补充聚焦单元测试。
- 不修改 `manifestVersion: 2` 校验格式、不修改 Desktop 注入与服务端/Host 协议。
