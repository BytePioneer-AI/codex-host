## ADDED Requirements

### Requirement: Web extension native right-sidebar tabs (`api.rightSidebar`)

Web 宿主注入契约 `WebExtensionApi` SHALL 以可选属性形式提供 `rightSidebar`，允许 Web 扩展在独立 Web 右侧工作区面板注册原生一等标签页并编程式打开或切换，同时保持对既有扩展与老宿主的向后兼容。宿主 MUST 强制使用带扩展身份前缀的命名空间隔离底层标签页 `id` 与 `kind`，防止覆盖内置标签页或产生跨扩展碰撞；图标 URL MUST 仅允许当前扩展通过 `api.assets.url(...)` 生成的受鉴权同源路径或受限 `data:image/(png|jpeg|webp|svg+xml)` 数据 URL。

#### Scenario: 注册原生标签页并从开始页或顶栏打开

- **WHEN** 已启用的 Web 扩展调用 `api.rightSidebar.registerTab(...)` 声明标签页（含双语标题、可选副标题、合法图标及 `pinInStrip: true`）
- **THEN** 右侧工作区「开始」页 SHALL 展示对应原生样式入口卡片，右侧栏顶栏标签条 SHALL 展示原生快捷按钮
- **AND** 点击卡片、顶栏快捷按钮或调用 `api.rightSidebar.openTab(id)` SHALL 自动展开右侧栏并打开或聚焦对应原生标签页，支持切换、关闭、分屏及通过 `context.setTitle` / `context.close` 更新标题与关闭自身

#### Scenario: 命名空间隔离与非法图标拦截

- **WHEN** Web 扩展尝试以与内置标签页重名的 `id`（如 `files`、`browser`）注册标签页
- **THEN** 宿主 SHALL 将其隔离在 `cx-ext-right-tab:<extensionId>:<tabId>` 命名空间下，不得覆盖或影响对应内置标签页
- **AND** 当扩展传入 `javascript:`、任意外链、非图像 `data:` 或其他扩展资产路径作为 `icon` 时，宿主 MUST 拒绝该注册并抛出校验错误

#### Scenario: 编程式切换与无活跃会话安全返回

- **WHEN** 扩展调用 `api.rightSidebar.toggleTab(id)` 且目标标签页当前处于已展开的激活状态
- **THEN** 宿主 SHALL 关闭该标签页（若为唯一停靠标签页则同步收起右侧栏）并返回 `false`
- **AND** 当无活跃会话、右侧栏服务不可用或 `id` 未注册时，`openTab` 与 `toggleTab` MUST 返回 `false` 而不抛出未捕获异常

#### Scenario: 停用、卸载回收与历史持久化布局兜底

- **WHEN** 扩展调用注册返回的清理函数，或用户禁用、热更新、卸载该扩展
- **THEN** 宿主 SHALL 中止相关挂载 `AbortSignal`、执行扩展返回的清理回调，并移除其开始页卡片、顶栏快捷按钮及当前已打开的对应标签页，不留控制台报错
- **AND** 若持久化布局中残留已卸载扩展的标签页记录，右侧栏 MUST 以原生不可用占位态平滑展示且允许关闭，不得崩溃或影响其他内置标签页
