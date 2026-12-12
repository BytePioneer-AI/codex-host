## 1. Shared Contracts & Peer Capability

- [x] 1.1 在 `packages/shared-contracts/src/remote-peers.ts` 的 `remotePeerCapabilitiesSchema` 新增 `portForward: z.literal(1).optional()`
- [x] 1.2 在 `packages/shared-contracts/src/sidebar-browser.ts` 新增 `SIDEBAR_BROWSER_FORWARD_PATH` 与转发请求/响应类型及纯 TS 解析辅助
- [x] 1.3 更新 `packages/web-server/src/peer-manifest.ts` 与 `packages/web-server/src/main.ts` 对外宣告 `portForward: 1`

## 2. Remote Peer Port-Forward Endpoint

- [x] 2.1 新建 `packages/web-server/src/peer-port-forward-server.ts`，实现 `WS /api/peer/v1/port-forward` 鉴权、字面量回环主机校验、保留端口拒绝、单 Peer 并发限制、超时、半关闭与背压控制
- [x] 2.2 在 `packages/web-server/src/main.ts` 的 `server.on("upgrade", ...)` 挂载转发端点并在停服时清理

## 3. Hub Local Forwarder & HTTP/1.x Rewriter

- [x] 3.1 新建 `packages/web-server/src/peer-port-forward-http.ts`，实现流式 HTTP/1.x 端口重映射 Header 改写、`X-Frame-Options` 与 CSP `frame-ancestors` 剥离及 `Upgrade`/非 HTTP 透传
- [x] 3.2 扩展 `packages/web-server/src/peer-outbound-proxy.ts` 导出复用的 Peer WebSocket 出站路由与代理/DNS Pinning 拨号选项
- [x] 3.3 新建 `packages/web-server/src/peer-port-forward-client.ts`，实现双栈防遮蔽探测、同名优先与冲突回退、兼容直连/Relay/SSH 的 WS 拨号及 Peer 断开/空闲/关闭清理
- [x] 3.4 在 `packages/web-server/src/main.ts` 挂载 `POST /api/sidebar-browser/forward`，落实 `isLocalConnection` 门控与会话归属解析

## 4. Right Sidebar Browser Native Rendering

- [x] 4.1 扩展 `apps/web-ui/packages/client/ui-sidebar-browser` 的帧状态、原生 `<iframe>` 转发视图、外部打开地址映射、端口重映射轻提示与一键切回画面流交互及中英双语文案

## 5. Verification & Documentation

- [x] 5.1 编写并运行 `peer-port-forward-http`、`peer-port-forward` 与 `ui-sidebar-browser` 聚焦测试，构建 `shared-contracts` 与 `web:ui`
- [x] 5.2 运行 `openspec validate add-remote-peer-port-forward` 与全量 diff 禁词自检
