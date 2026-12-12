# Design

## Architecture Overview

本变更为远程 Peer 会话的回环地址增加一条按需开启的本地 TCP 隧道与原生 `<iframe>` 渲染路径：

1. **客户端判定（前端）**：`ui-sidebar-browser` 仅在当前页面运行于本机回环源（`127.0.0.1`、`localhost`、`[::1]`）且导航目标为 `http:`/`https:` 回环地址时，向本机 `web-server` 发送 `POST /api/sidebar-browser/forward`（携带 `{ sessionId, url }`）。
2. **本机转发调度（Hub `web-server`）**：
   - `POST /api/sidebar-browser/forward` 经过现有 Web 认证与同源校验，并额外校验 `!trust.relaySockets.has(request.socket) && isLocalConnection(request)`；Relay 与非本机请求直接返回 `{ mode: "stream", reason: "not-local" }`，绝不开设本地端口。
   - 依据 `sessionId`（含已绑定会话与远端草稿）解析所属 `hostId`，仅当归属 `remote-peer:<id>`、目标 Peer 在线且其 manifest 声明 `capabilities.portForward === 1` 时，按 `(hostId, remoteHost, remotePort)` 复用或创建本地 `127.0.0.1` 监听器。
   - 绑定本地端口前对非特权且非保留的同名端口执行 `127.0.0.1` 与 `::1` 双栈空闲探测，防止遮蔽本机已有服务；探测占用或绑定冲突时自动回退至 `127.0.0.1:0`。
3. **跨 Peer 字节隧道（Hub -> Remote Peer）**：
   - 本地监听器每收到一条浏览器 TCP 连接，即按目标 Peer 的连接形态（直连 HTTP/HTTPS、Relay、SSH 托管回环端口 `managedLoopbackPort`）并复用现有 Bearer Token、DNS pinning 与出站代理策略，拨号远端 `WS /api/peer/v1/port-forward?host=<127.0.0.1|::1>&port=<remotePort>`。
   - WebSocket 二进制帧承载原始 TCP 字节；JSON 文本帧 `{"type":"eof"}` 传递 TCP 半关闭（`FIN`），任一侧异常时销毁两端连接。
4. **流式 HTTP/1.x 改写（Hub 本地侧）**：
   - 在本地 TCP 与远端 WS 之间嵌入协议安全的双向 HTTP/1.x Header 状态机，处理 Keep-Alive、Chunked、`HEAD`、`1xx`、`204`/`304` 与超长 Header 保护。
   - 发生端口重映射时改写上行 `Host`/`Origin`/`Referer` 与下行 `Access-Control-Allow-Origin`/`Location`。
   - 对所有转发的 HTTP 响应剥离 `X-Frame-Options` 与 `Content-Security-Policy` 中的 `frame-ancestors` 指令（保留其余 CSP 指令），保证本地开发服务可在侧边栏 `<iframe>` 稳定嵌入。
   - 识别 `Upgrade` / `Connection: upgrade` / `101` / `CONNECT` 或非 HTTP 首字节（如 TLS）时，在完成握手头改写后立刻切换 `passthrough` 纯字节透传。
5. **远端安全边界（Remote Peer `web-server`）**：
   - `WS /api/peer/v1/port-forward` 严格要求同源校验与有效认证凭据（与 `/api/peer/v1/*` HTTP 路由一致，凭据撤销时自动断开在途隧道）。
   - `host` 仅接受 `127.0.0.1`、`::1` 或 `localhost`（不走任意 DNS，`localhost` 固定按 `127.0.0.1` → `::1` 顺序尝试回环连接）；`port` 必须为 `1..65535` 整数且显式拒绝远端 CodexHost 监听端口及本机内部运行时/桥接端口。
   - 限制单 Peer 最大并发连接数（默认 32）、TCP 连接握手超时、空闲超时及双向背压（按 `ws.bufferedAmount` 高低水位暂停/恢复 TCP 读取）。

## Key Decisions

- **保持现有 Screencast 完整无损**：手机端、跨机 Web、普通外网 URL、本机会话、旧版 Peer 或转发失败时，均直接返回 `stream` 并走原有 Playwright + WebRTC/WS 推流。
- **不暴露远端原始端口为跨机入口**：本地监听器仅绑定 `127.0.0.1`（`exclusive: true`），且仅允许 `isLocalConnection(request)` 触发创建，避免跨机访问者借机在 Hub 上开启回环端口。
- **零外部依赖的前端契约**：`packages/shared-contracts/src/sidebar-browser.ts` 保持零运行时依赖，避免浏览器包体积膨胀。
- **生命周期绑定 Peer 与服务退出**：Peer 断开或移除、监听器长期空闲或 `web-server` 退出时，统一关闭本地监听与在途连接。
