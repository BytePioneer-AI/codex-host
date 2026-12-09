## ADDED Requirements

### Requirement: Peer 受控回环端口转发能力与安全边界
Peer manifest SHALL 声明 `capabilities.portForward: 1` 以指示支持受控回环 TCP 端口转发。`WS /api/peer/v1/port-forward` MUST 经过现有同源校验与 Bearer Token 认证（未认证或凭据已撤销的连接 MUST 被拒绝或关闭）。`host` 参数 MUST 仅允许 `127.0.0.1`、`::1` 或 `localhost`（不走任意 DNS，`localhost` 仅按 `127.0.0.1` → `::1` 顺序尝试回环连接）；`port` MUST 为 `1..65535` 整数且显式拒绝远端 CodexHost 自身服务及内部运行时端口。服务端 MUST 限制单 Peer 最大并发连接数并实施连接握手/空闲超时、半关闭传播与背压控制。

#### Scenario: 非法目标主机或保留端口被拒绝
- **WHEN** 已认证 Peer 请求将 `host` 设为任意域名、`0.0.0.0` 或内网 IP，或将 `port` 设为远端 CodexHost 监听端口或内部运行时端口
- **THEN** 远端节点在升级前拒绝请求且不建立出站 TCP 连接

#### Scenario: 合法回环端口建立双向转发并支持 localhost 双栈回退
- **WHEN** 已认证 Peer 请求转发远端 `127.0.0.1`、`::1` 或 `localhost` 上运行中的开发服务端口（含仅监听 `::1` 的服务）
- **THEN** 远端节点按回环字面量建立双向字节流转发（`localhost` 按 `127.0.0.1` → `::1` 顺序回退）、正确传播半关闭并在达到单 Peer 并发上限时拒绝超额连接

### Requirement: 本机 Peer 端口转发监听管理与门控
Hub `web-server` SHALL 仅在本机直连请求触发时为已连接且声明 `capabilities.portForward: 1` 的 `remote-peer:<id>` 会话按 `(hostId, remoteHost, remotePort)` 建立或复用 `127.0.0.1`（`exclusive: true`）监听器。对非特权且非保留目标端口，监听器 SHALL 先同时探测 `127.0.0.1` 与 `::1` 空闲后再绑定同名端口，冲突时自动回退至随机端口。拨号远端 SHALL 兼容直连 HTTP/HTTPS、Relay 与 SSH 托管回环隧道并复用现有认证、DNS pinning 与代理策略；Peer 断开/移除、空闲或停服时 MUST 关闭监听器与在途连接。

#### Scenario: 同名端口空闲与冲突回退
- **WHEN** 本机 `127.0.0.1` 与 `::1` 均未占用远端目标端口且非保留端口
- **THEN** 本地监听器优先绑定同名端口；当本机 IPv4 或 IPv6 回环已占用该端口时自动回退到随机端口

#### Scenario: 非本机请求不开启本地转发监听
- **WHEN** 非本机连接（如手机或跨机 Web）调用 `POST /api/sidebar-browser/forward`
- **THEN** 服务端返回 `mode: "stream"` 且不在本机创建任何 TCP 监听器

### Requirement: 本机转发流式 HTTP/1.x Header 改写与透传
本地端口转发器 SHALL 对 HTTP/1.x 流量实施协议安全的流式 Header 改写（覆盖 Keep-Alive、Chunked、`HEAD`、`1xx`、`204`/`304` 与超长 Header 保护）：端口重映射时改写上行 `Host`/`Origin`/`Referer` 与下行 `Access-Control-Allow-Origin`/`Location`；对下行响应剥离阻挡嵌入的 `X-Frame-Options` 与 CSP `frame-ancestors` 指令；遇到 `Upgrade`/`101`/`CONNECT` 或非 HTTP 首字节时立即切换纯字节透传。

#### Scenario: 端口重映射、嵌入头剥离与 WebSocket 透传
- **WHEN** 本地以重映射端口转发远端开发服务的 HTTP 与 WebSocket/HMR 流量
- **THEN** 请求与响应的回环端口头按映射改写、`X-Frame-Options` 与 CSP `frame-ancestors` 被剥离，且 `101` 升级后的 WebSocket 帧原样透传
