# Relay v2 移动端免备案裸 IP 高位端口 SPKI 节点方案

> 状态：**提案 / 分阶段实施中**（阶段 1 的 iOS / Android 双端原生桥、SPKI 校验与目录安全策略已落地；Web Shell 消费、官方目录发布与电脑端双挂靠按后续阶段推进）。

## 背景与问题

中国大陆地区部署 Relay v2 节点时，公网域名接入 80/443 端口受 ICP 备案约束；使用公网裸 IP + 高位端口（如 `https://<public-ip>:18443`）配合自签证书 + SPKI Pin 是低成本直连路径，但移动端内嵌浏览器存在两类硬限制：

1. **iOS `WKWebView` 与 `URLSession` 限制**：`WKWebView` 不会将跨源 `wss://<ip>:<port>` 子资源/WebSocket 的 TLS 证书校验回调抛给 `WKNavigationDelegate`，且 `URLSession` 对自签裸 IP 节点受 ATS 约束。
2. **Android WebView `onReceivedSslError` 局限**：依赖 `SslErrorHandler.proceed()` 绕过证书校验属于弱边界做法，难以针对每个独立 WebSocket 连接执行严格的叶证书 SPKI Pin 校验与连接级取消。

## 核心架构：双轨分流

- **普通浏览器轨道（Desktop Web / Safari / Chrome）**：继续使用公开 CA 签发的域名节点（`nodes[]`），无需安装客户端证书或绕过浏览器 TLS 策略。
- **移动端原生壳轨道（iOS / Android）**：原生壳注入只读冻结的 `window.__codexhostNativeRelayTransport`（v1），由原生网络栈直接完成 `fetchJson` 与加密 `WebSocket` 握手，在发送任何业务字节前校验叶证书 DER `SubjectPublicKeyInfo` 的 SHA-256 base64url 指纹（43 位无填充），从而安全接入 `pinnedNodes[]` 中的裸 IP 高位端口节点。

## 节点目录扩展（`/v2/nodes.json`）

官方入口 `https://app.chost.dev/v2/nodes.json` 在保留现有 `nodes[]` 的基础上，新增 `pinnedNodes[]`：

```json
{
  "nodes": [
    {
      "id": "hk-1",
      "url": "https://hk-1.n.chost.dev",
      "region": "HK",
      "tier": "official",
      "healthy": true
    }
  ],
  "pinnedNodes": [
    {
      "id": "cn-east-1",
      "url": "https://203.0.113.10:18443",
      "pin": "43-char-unpadded-base64url-sha256-spki-pin",
      "region": "CN",
      "healthy": true
    }
  ]
}
```

### 目录强校验与反 SSRF / 反任意 Pin 滥用边界

原生壳在内存中维护会话级 `RelayTransportPolicy`：

1. **`fetchJson` 约束**：仅允许 `https://` GET，路径仅允许 `/v2/nodes.json`、`/v2/info`、`/healthz`（可带查询参数，禁止路径穿越、CRLF 注入与敏感请求头）。
2. **官方目录自举**：仅当当前会话入口为官方入口 `https://app.chost.dev` 时，放行不带 `pin` 的 `https://app.chost.dev/v2/nodes.json`；收到 `200` 响应后由原生层直接解析并缓存：
   - `nodes[]`：仅接受 `https://` 公开域名（拒绝明文 HTTP、IP 字面量、回环与私网）。
   - `pinnedNodes[]`：仅接受 `https://<公网IPv4或IPv6>:<高位端口(>=1024, 非80/443)>` 且 `pin` 满足 43 位无填充 base64url 格式；严格拒绝 RFC1918 私网、回环、链路本地、CGNAT/Tailscale（`100.64.0.0/10`）、ULA/组播与域名伪装。
3. **连接级白名单校验**（覆盖其余 `fetchJson` 与仅允许 `wss://` 的 `openWebSocket`）：
   - 带 `pin` 请求：`(origin, pin)` 必须精确匹配「当前已配对 `HostProfile.relayV2` 的 `(relayOrigin, pin)`」或「已从官方 `/v2/nodes.json` 校验缓存的 `pinnedNodes[]`」之一；不匹配则 `fetchJson` reject，`openWebSocket` 立即回调 `onError` + `onClose({ code: 1008, reason: "policy_violation", wasClean: false })`。
   - 不带 `pin` 请求：`origin` 必须匹配当前已配对且未配置 `pin` 的 `HostProfile.relayV2.relayOrigin` 或官方 `nodes[]` 之一。

## 电脑端双挂靠策略

- 电脑端 `codexhost` 在官方 Relay v2 模式下维持「公网 CA 域名节点」主挂靠（保障普通浏览器直接可用），同时在探测到低延迟 `pinnedNodes[]` 节点时建立/按需维护并行挂靠。
- 移动端原生壳探测 `nodes[]` 与 `pinnedNodes[]` 的延迟与可达性，优先择优连接低延迟节点，失败时无缝回退至标准域名节点。

## 跨端公共 JS 桥接契约（v1）

仅在主帧且处于 Relay v2 会话或官方入口 `https://app.chost.dev` 时挂载为 `Object.freeze(...)` 只读对象：

```ts
interface NativeRelayTransportBridge {
  readonly version: 1;
  readonly supportsPinnedIp: true;

  fetchJson(req: {
    url: string;
    pin?: string;
    timeoutMs?: number;
    headers?: Record<string, string>;
  }): Promise<{ status: number; bodyText: string }>;

  openWebSocket(
    req: {
      url: string;
      pin?: string;
      protocols?: string[];
    },
    handlers?: {
      onOpen?: (ev: { protocol: string }) => void;
      onMessage?: (ev: { kind: "text"; data: string } | { kind: "binary"; base64Data: string }) => void;
      onClose?: (ev: { code: number; reason: string; wasClean: boolean }) => void;
      onError?: (ev: { message: string }) => void;
    },
  ): string;

  subscribeWebSocket(
    id: string,
    handlers: {
      onOpen?: (ev: { protocol: string }) => void;
      onMessage?: (ev: { kind: "text"; data: string } | { kind: "binary"; base64Data: string }) => void;
      onClose?: (ev: { code: number; reason: string; wasClean: boolean }) => void;
      onError?: (ev: { message: string }) => void;
    },
  ): () => void;

  sendWebSocketText(id: string, data: string): void;
  sendWebSocketBinary(id: string, base64Data: string): void;
  closeWebSocket(id: string, code?: number, reason?: string): void;
}
```

### 关键语义约束

- **预订阅事件缓冲**：`openWebSocket(req)` 返回连接 ID 后、在调用方调用 `subscribeWebSocket(id, handlers)` 之前到达的事件按连接 ID 保序缓冲，注册时一次性回放；关闭后清理。
- **单次关闭保证**：每条 WebSocket 连接无论正常关闭、握手失败还是网络中断，仅触发一次 `onClose`。
- **前后台恢复**：App 从后台切回前台时，原生层主动取消可能半开假死的底层连接，并向 JS 派发 `onClose({ code: 1006, reason: "app_resumed", wasClean: false })`，由上层 `mux.js` 立刻重连。

## 双端原生传输实现

### iOS 端（`Network.framework` SPKI 桥）

- 严禁使用 `URLSession` 访问带 `pin` 的裸 IP 节点，统一使用系统 `Network.framework`（`NWConnection` + `NWProtocolTLS.Options` + `NWProtocolWebSocket.Options`）。
- TLS 校验通过 `sec_protocol_options_set_verify_block` 获取叶证书 DER，经纯 Swift ASN.1 DER 解析提取 `SubjectPublicKeyInfo` 并与期望 `pin` 做常量时间比对；不匹配直接返回 `false` 中止握手。
- `fetchJson` 走极简 HTTP/1.1 GET（支持 `Content-Length` 与 `Transfer-Encoding: chunked`、2 MiB 响应体上限与超时取消），彻底规避 ATS 拦截。

### Android 端（OkHttp SPKI 桥，去除 `handler.proceed()`）

- 使用 OkHttp 独立 `OkHttpClient`（配置自定义 `X509TrustManager` + `HostnameVerifier` 严格校对叶证书 SPKI Pin，不依赖 `WebViewClient.onReceivedSslError` 的 `handler.proceed()`）。
- 通过 `WebMessageListener` / `JavascriptInterface` 暴露与 iOS 完全一致的 `window.__codexhostNativeRelayTransport`（v1）契约，并在主机切换与 Activity 销毁时立即关闭全部原生 socket。

## 分阶段路线图

1. **阶段 1（原生壳底座）**：iOS（`Network.framework`）与 Android（OkHttp）双端落地 `RelayTransportPolicy` 白名单策略及 `window.__codexhostNativeRelayTransport` v1 桥接契约与单元测试。
2. **阶段 2（目录与 Relay 服务）**：官方 `/v2/nodes.json` 与 `services/relay-v2` 节点配置支持发布 `pinnedNodes[]` 字段，并完成国内高位端口节点自签证书与 SPKI Pin 运维流程。
3. **阶段 3（Web 端接入）**：Relay v2 Web 客户端（探测、`mux.js`）优先检测 `window.__codexhostNativeRelayTransport?.supportsPinnedIp`，在原生壳内通过原生桥拉取目录、测速并建立主连接，普通浏览器路径零改动。
4. **阶段 4（电脑端双挂靠与自动优选）**：电脑端支持官方域名节点与国内 `pinnedNodes[]` 并行挂靠，移动端自动择优切换并在故障时回退至公开域名节点。
