## Tasks

- [x] 1. 在 `packages/shared-contracts/src/sidebar-browser.ts` 为 `SidebarBrowserForwardResponse` 增加向后兼容的可选 `scope?: "local" | "remote"` 字段与解析校验
- [x] 2. 在 `packages/web-server/src/peer-port-forward-client.ts` 实现本机会话回环透明代理、安全边界（本机门控、内部端口拦截、非 Peer 远程会话隔离）与单元测试
- [x] 3. 在 `apps/web-ui/packages/client/ui-sidebar-browser` 接入本机会话延迟建流、原 URL 外部打开、本机直连提示文案与单元测试
- [x] 4. 同步文档并完成类型构建、单测、Web UI 构建、OpenSpec 校验与禁词自检
