# Design

## Architecture

- **复用现有监听与改写引擎**：`PeerPortForwardClient` 维护统一监听器表，以内部主机键 `"local"` 隔离本机会话监听器与 `remote-peer:<id>` 监听器，共享空闲回收、背压、生命周期关闭与 `boundLocalPorts()` 统计。
- **始终使用临时端口避免端口争抢**：本机会话代理监听固定绑定 `127.0.0.1:0`（`exclusive: true`），绝不抢占目标 `remotePort`，并校验分配端口不等于目标端口以杜绝自环。
- **固定顺序回环拨号**：上游拨号仅接受 `127.0.0.1`、`::1` 或 `localhost`（固定按 `127.0.0.1` → `::1` 顺序回退，不触发任意 DNS 解析），经 `PeerHttpForwardRewriter` 完成 `Host`/`Origin`/`Referer`/`Access-Control-Allow-Origin`/`Location` 端口改写与 `X-Frame-Options` / CSP `frame-ancestors` 剥离，遇到 `Upgrade`/`101`/`CONNECT` 或非 HTTP 字节流自动切换纯字节透传。
- **会话作用域隔离**：
  - `remote-peer:*` 会话及草稿继续走远端 Peer 隧道并返回 `scope: "remote"`。
  - 非 Peer 远程会话（如 `remote-ssh*`、`remote-control:*` 或无效 `web-remote:` 标识）保持返回 `{ mode: "stream", reason: "not-remote-peer" }`，绝不静默回落本机。
  - 普通本机会话走本机回环透明代理并返回 `scope: "local"`。
- **安全边界**：
  - HTTP 入口维持 `!isRelaySocket && isLocalConnection(request)` 门控，Relay 与跨机请求零监听直接返回 `not-local`。
  - 建监听前与每次上游拨号前双重检查目标端口：命中 `isPortReserved`（`listeningPort`、Host Runtime、delegation bridge、SSH 托管隧道端口）或转发器自身已绑定端口时直接拒绝并返回 `{ mode: "stream", reason: "forward-failed" }`。
- **前端行为**：
  - `RemoteFrame` 在 `canAttemptForward()` 为真时对所有本机打开的会话延迟建立 Screencast WebSocket，仅在访问非回环 URL、转发回退或点击切回画面流时按需建流。
  - `scope === "local"` 时 `iframe` 加载 `localUrl`，外部打开按钮使用原始 `displayUrl`，提示栏显示简明的本机直连文案并保留切回画面流按钮。
