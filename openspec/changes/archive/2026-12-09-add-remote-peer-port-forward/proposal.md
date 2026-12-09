# Proposal

## Why

用户在电脑本机使用 CodexHost（原生桌面壳或本机浏览器访问本机 `web-server`）操作远程 Peer（`remote-peer:<id>`）会话时，经常需要在右侧栏浏览器直接打开远端机器上的本地开发服务（如 `http://localhost:5173`、`http://127.0.0.1:3000`）。现有侧边栏浏览器通过本机 Playwright 截图推流，无法直接访问远端回环端口，也无法提供本机 60/120Hz 原生渲染与 DevTools 调试体验。

同时，手机端与跨机 Web 端无法直连用户电脑的回环地址，普通公网 URL 和未升级的旧版 Peer 也需要保持无感可用，因此必须保持现有 Playwright + WebRTC/WS Screencast 推流作为完整回退路径。

## What Changes

- **Peer 能力宣告**：在 `remotePeerCapabilitiesSchema` 新增可选字段 `portForward: 1`，由 Peer manifest 显式宣告支持受控回环端口转发。
- **远端 Peer 受控回环转发端点**：在 `packages/web-server` 新增 `WS /api/peer/v1/port-forward`，复用现有 Peer Bearer Token 认证与同源校验，仅允许 `127.0.0.1`、`::1` 与 `localhost`（不走任意 DNS，固定按 `127.0.0.1` → `::1` 顺序尝试回环连接）及合法非保留端口，拒绝远端 CodexHost 自身服务及内部运行时端口，并实施单 Peer 并发上限、握手/空闲超时、半关闭与背压控制。
- **本机转发管理与 HTTP/1.x 流式改写**：在 `packages/web-server` 新增本地回环 TCP 监听器管理（双栈防遮蔽探测、同名端口优先、冲突回退随机端口），支持通过直连 HTTP/HTTPS、Relay 与 SSH 托管回环隧道拨号远端 Peer；新增流式 HTTP/1.x Header 改写器，在端口重映射时改写 `Host`/`Origin`/`Referer`/`Access-Control-Allow-Origin`/`Location`，剥离阻挡侧边栏嵌入的 `X-Frame-Options` 与 CSP `frame-ancestors` 指令，并在 `Upgrade`/`101`/`CONNECT` 或非 HTTP 流量时切换纯字节透传。
- **侧边栏解析端点与前端原生渲染**：新增 `POST /api/sidebar-browser/forward`，仅对本机直连请求且归属支持 `portForward: 1` 的已连接 `remote-peer:<id>` 会话的回环 URL 建立或复用转发；非本机请求直接返回 `stream` 回退且不开启任何本地监听。右侧栏浏览器在命中转发时以原生 `<iframe>` 渲染本地地址（零图片帧、不建立 Screencast 连接），地址栏保持展示远端地址，外部打开按钮打开真实本地转发地址，并提供克制的端口转发提示与一键切回画面流入口。

## Capabilities

### New Capabilities

（无，能力归入既有 `web-remote-peers` 与 `web-right-sidebar` 规格增量。）

### Modified Capabilities

- `web-remote-peers`：新增 Peer 端口转发能力声明、受控回环 TCP 转发端点安全边界，以及本机端口转发监听管理与协议改写约束。
- `web-right-sidebar`：允许本机访问的远程 Peer 会话对回环 URL 采用本地转发原生 `<iframe>` 渲染与一键切回画面流，同时保留非本机/公网/旧版 Peer 的既有 Screencast 行为。

## Impact

- `packages/shared-contracts`：`remote-peers.ts` 新增 `portForward` 能力字段；`sidebar-browser.ts`（保持零运行时依赖）新增本地转发端点常量与请求/响应类型。
- `packages/web-server`：新增 `peer-port-forward-server.ts`、`peer-port-forward-http.ts`、`peer-port-forward-client.ts`，并在 `peer-outbound-proxy.ts`、`peer-manifest.ts`、`main.ts` 接入能力宣告、WS 端点、HTTP 解析端点及生命周期清理。
- `apps/web-ui/packages/client/ui-sidebar-browser`：接入本地转发解析、原生 `<iframe>` 展示、外部打开地址映射、转发轻提示与一键切回画面流交互及中英双语文案。
