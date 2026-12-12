# Proposal

## Why

用户在本机电脑使用 CodexHost（本机浏览器或桌面壳）操作本机会话时，在右侧栏浏览器打开本机开发服务（`http(s)://localhost:<port>`、`127.0.0.1:<port>`、`[::1]:<port>`）目前仍走无头浏览器 Screencast 截图推流，既存在明显延迟与画质损耗，也会在刚展开右侧栏时就拉起无头浏览器进程。

远程 Peer 侧边栏端口转发已具备本地 `127.0.0.1:0`（`exclusive: true`）TCP 监听管理与流式 HTTP/1.x Header 改写器（支持剥离 `X-Frame-Options` 与 CSP `frame-ancestors` 及 WebSocket/HMR 透传）。将该链路复用于本机会话的回环地址，可在本机 Web 与 Desktop 壳通用实现原生 `<iframe>` 零帧直连渲染，同时保持手机/跨机访问与公网 URL 自动回退既有 Screencast 推流。

## What Changes

- **转发响应作用域字段**：在 `packages/shared-contracts/src/sidebar-browser.ts`（保持零运行时依赖）为 `SidebarBrowserForwardResponse` 的 `forwarded` 分支新增可选字段 `scope?: "local" | "remote"`，向后兼容既有响应解析。
- **本机回环透明代理**：在 `packages/web-server` 复用 `PeerPortForwardClient` 与 `PeerHttpForwardRewriter`，为本机会话的回环 URL 按 `(remoteHost, remotePort)` 建立并复用 `127.0.0.1:0`（`exclusive: true`）本地透明代理（`localhost` 按 `127.0.0.1` → `::1` 固定顺序回退，不走任意 DNS），支持背压、半关闭与空闲回收。
- **严格安全边界**：仅放行 `!isRelaySocket && isLocalConnection` 的本机直连请求及 `http:` / `https:` 字面回环地址；显式拒绝代理到 CodexHost 自身内部端口（`listeningPort`、Host Runtime、delegation bridge、SSH 托管隧道端口与转发器自身监听端口）并回退 `stream`；Codex Desktop 远程会话等非 Peer 远程会话保持返回 `not-remote-peer` 而不回落本机。
- **前端本机会话平滑接入**：本机回环源打开 CodexHost 时，本机会话同样延迟建立 Screencast WebSocket；命中 `scope: "local"` 时，侧边栏 `<iframe>` 加载去禁嵌头的代理 `localUrl`，右上角外部打开直接使用原始 `displayUrl`，工具栏轻提示展示简洁的本机直连文案并保留一键切回画面流。

## Capabilities

### New Capabilities

（无，能力归入既有 `web-right-sidebar` 规格增量。）

### Modified Capabilities

- `web-right-sidebar`：扩展回环地址本地转发与原生渲染，覆盖本机会话回环开发服务的本地去禁嵌头直连代理、延迟建流、直连原地址外部打开与内部端口安全拦截。

## Impact

- `packages/shared-contracts/src/sidebar-browser.ts`：新增可选 `scope` 类型与解析支持。
- `packages/web-server/src/peer-port-forward-client.ts`：新增本机回环透明代理与安全边界。
- `apps/web-ui/packages/client/ui-sidebar-browser`：更新 `RemoteFrame.ts`、`BrowserFrame.ts`、`BrowserBody.tsx`、`locales.ts` 及单元测试。
- `docs/product/multi-remote-peers.md`：补充本机会话侧边栏回环代理的现行行为说明。
