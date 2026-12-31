# 自建中转

给自己的 codexhost Web 搭一个中转，手机不用装 App。中转只转发加密字节，不解密业务数据。

codexhost 当前支持两代自建中转：
- **Relay v2（推荐，Go 静态单二进制）**：无需 Node.js、无需通配域名 `*.example.com`、无需独占 443 端口；可直接挂在现有 Nginx/Caddy、Cloudflare 或 NAT 非 443 端口后，内置固定入口端到端加密（E2EE）网页壳，256–512 MB 内存的小型服务器即可流畅运行。
- **Relay v1（兼容旧版，Node.js TLS 透传）**：需要独立域名与通配解析并独占公网 443，由电脑自行申请公网 TLS 证书；适合兼容尚未升级的旧客户端。

## Relay v2 部署（预编译 Go 单二进制，推荐）

源码位于 `services/relay-v2/`（独立 `go.mod`，内嵌 `web-shell/`），每次 GitHub Release 自动附带 Linux `amd64` / `arm64` 约 8 MB 的静态单二进制——**零 Docker、零 Go、零 `git clone`**，内存占用约 20–30 MB RSS。

### 最快开始：一键脚本安装（Linux）

SSH 登录 Linux 服务器（仅需系统自带 `curl` 与 `bash`，零其他依赖），运行一条命令即可自动竞速选择最快镜像（`dl.chost.dev` R2 / CNB / GitHub）下载并校验二进制、配置非 root `systemd` 后台常驻、执行本地健康自检并打印配对链接（重复运行可平滑升级，保留已有密钥与证书）：

```bash
# 1. 纯 IP 无域名（默认自签 TLS，监听 TCP 18443；放行云安全组 TCP 18443）
curl -fsSL https://app.chost.dev/install.sh | sudo bash

#    如需自定义端口（如已放行的 8443），追加 --port 即可：
curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --port 8443

# 2. 有域名直连（内置 Let's Encrypt 自动签发与续期 HTTPS，监听 TCP 443 + HTTP-01 TCP 80）
curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --domain relay.example.com

# 3. 挂在已有 Nginx / Caddy / Cloudflare 反向代理后（仅监听本机 127.0.0.1:8080）
curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --proxy relay.example.com
```

> 备选直连 GitHub Raw 地址：`curl -fsSL https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/services/relay-v2/install.sh | sudo bash`（追加 `-s -- [选项]` 可使用同样参数）。

脚本同时支持 `--port <端口>`、`--public-url <地址>`、`--acme-email <邮箱>`、`--version <版本>`、`--data-dir <目录>`、`--no-remote-update` 与 `--upgrade` 等参数（完整源码见 [`services/relay-v2/install.sh`](../../services/relay-v2/install.sh)）。在 `systemd` 宿主机上不会创建后台自动定时更新，而是通过最小权限 `sudoers` 规则开启「设置 → 远程访问」一键更新能力（传入 `--no-remote-update` 可关闭；容器环境或无 `sudo` / `systemd-run` 时自动跳过）。后续手动原地升级只需执行 `curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --upgrade`，不会改写已有 `systemd` 配置与证书。如果希望手动逐步控制每一步，可按下方手动部署步骤操作。

### 手动部署：第一步：下载预编译单二进制

SSH 登录 Linux 服务器，直接下载最新预编译静态二进制（非 root 用户在命令前加 `sudo`）：

```bash
# x86_64 (amd64)；ARM64 服务器将 amd64 替换为 arm64
curl -fsSL https://github.com/BytePioneer-AI/codex-host/releases/latest/download/codexhost-relay-v2-linux-amd64 -o /usr/local/bin/codexhost-relay-v2
chmod +x /usr/local/bin/codexhost-relay-v2
```

### 场景 A：有域名，直接内置自动 HTTPS（Let's Encrypt，无需 Nginx / Caddy）

将域名 A/AAAA 记录指向服务器并放行防火墙与云安全组的 **TCP 80 与 443** 端口，直接用 `--tls-domain` 启动即可自动签发和续期受信任的 HTTPS 证书（证书缓存在 `<data-dir>/autocert`，默认监听 `:443` 并在 `:80` 提供 HTTP-01 验证与 HTTP→HTTPS 跳转，可通过 `--acme-http-listen` 与 `--acme-email` 调整）：

```bash
codexhost-relay-v2 \
  --tls-domain relay.example.com \
  --data-dir /var/lib/codexhost-relay-v2

# 打印配对链接（受信任证书无需 pin，默认地址为 https://relay.example.com）
codexhost-relay-v2 link \
  --tls-domain relay.example.com \
  --data-dir /var/lib/codexhost-relay-v2
```

> 使用非 root `systemd` 服务绑定 `80`/`443` 时，需在 `[Service]` 中配置 `AmbientCapabilities=CAP_NET_BIND_SERVICE`（一键脚本 `--domain` 模式会自动写入）。

### 场景 B：有域名，挂在现有 Nginx / Caddy / Cloudflare 后（无需独占 443）

**1. 创建并启动 `systemd` 服务**（将 `relay.example.com` 替换为你的域名；仅监听本机 `127.0.0.1:8080`，状态持久化在 `/var/lib/codexhost-relay-v2`）：

```bash
cat <<'EOF' > /etc/systemd/system/codexhost-relay-v2.service
[Unit]
Description=CodexHost Relay v2
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
StateDirectory=codexhost-relay-v2
ExecStart=/usr/local/bin/codexhost-relay-v2 --listen 127.0.0.1:8080 --data-dir /var/lib/codexhost-relay-v2 --public-url https://relay.example.com
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now codexhost-relay-v2
```

如需临时前台运行验证，可直接执行：

```bash
codexhost-relay-v2 \
  --listen 127.0.0.1:8080 \
  --data-dir /var/lib/codexhost-relay-v2 \
  --public-url https://relay.example.com
```

**2. 配置反向代理**，将 `/` 与 WebSocket 路径（`/v2/host`、`/v2/connect/*`、`/v2/accept/*`、`/v2/standby/*`）转发到 `127.0.0.1:8080`；`/healthz` 可用于健康检查，`/v2/info` 返回协议信息。

最小 Nginx 示例：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}

server {
    listen 443 ssl;
    server_name relay.example.com;
    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

最小 Caddy 示例（自动签发 HTTPS 证书并原生支持 WebSocket）：

```text
relay.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

**3. 打印配对链接：**

```bash
codexhost-relay-v2 link \
  --data-dir /var/lib/codexhost-relay-v2 \
  --public-url https://relay.example.com
```

### 场景 C：纯 IP 无域名（自签证书 + SPKI Pin）

无需域名，直接监听公网非 443 端口（默认 TCP `18443`）：

1. 在服务器防火墙和云安全组放行 **TCP 18443** 端口。
2. 创建并启动 `systemd` 服务（或直接前台运行 `codexhost-relay-v2 --listen :18443 --data-dir /var/lib/codexhost-relay-v2 --tls-self-signed`）：

```bash
cat <<'EOF' > /etc/systemd/system/codexhost-relay-v2.service
[Unit]
Description=CodexHost Relay v2 (Self-Signed TLS)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
StateDirectory=codexhost-relay-v2
ExecStart=/usr/local/bin/codexhost-relay-v2 --listen :18443 --data-dir /var/lib/codexhost-relay-v2 --tls-self-signed
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now codexhost-relay-v2
```

3. 打印带证书指纹（`pin`）的配对链接（将 `<your-server-ip>` 替换为公网 IP）：

```bash
codexhost-relay-v2 link \
  --data-dir /var/lib/codexhost-relay-v2 \
  --tls-self-signed \
  --public-url https://<your-server-ip>:18443
```

> 纯 IP 自签模式无需额外静态 CDN 即可开箱即用：当手机浏览器在自签证书来源下无法启用 Service Worker 时，内置引导壳会自动切换为纯加密隧道（No-SW）模式，通过端到端加密隧道直接拉取前端资源；首次访问在浏览器确认信任自签证书即可。

### 在电脑端填入配对链接

`link` 命令会打印 `https://relay.example.com#accessKey=chrv2_...`（自签模式附带 `&pin=...`）。在电脑端打开 **「远程访问」**（或 **「设置 → 远程访问」**），选择 **「自建加密中转」**，中转模式保持 **「远程访问 v2（推荐）」**，把该链接直接粘贴到 **「中转地址或配对链接」**（系统会自动拆分地址、访问密钥与证书指纹），点击 **「启用中转」** 即可立即连接；电脑不再需要申请公网 TLS 证书。

### 多台电脑接入与手机跨网排查

多台电脑可以共用一个 Relay v2。把 `link` 命令生成的注册链接分别填到各台电脑上，让每台电脑保留自己的设备身份。然后用手机扫描**每台电脑各自生成的访问二维码**，给连接取容易区分的名称。手机无需使用中转的主机注册密钥。

**按访问方划分入口。** 只允许电脑公网 IP 的规则会挡住蜂窝网络上的手机。若需要限制主机注册来源，可以在反向代理上分开电脑和手机入口。手机侧只转发所需的网页资源、协议查询和连接请求，保留电脑侧的注册和管理限制。手机配对链接中的地址、端口和路径必须能从外网访问。

例如，手机使用的中转地址带有 `/mobile` 前缀时，网关应把 `/mobile/v2/info` 转到 `/v2/info`，把 `/mobile/v2/connect/<hostId>` 转到 `/v2/connect/<hostId>` 并保留 WebSocket 升级。路径前缀本身不能验证身份，仍需保留设备认证和端到端加密。避免在日志中记录含凭据的完整路径。

1. **先确认电脑端。** 逐台检查中转连接状态。在中转主机上检查服务状态及 `/healthz`，用 `/v2/info` 核对协议、版本和 `accessKeyRequired`。后者表示电脑注册时是否需要密钥。两个接口都正常，也还需要验证手机到目标电脑的完整连接。
2. **再换网络。** 手机关闭 Wi-Fi，用蜂窝网络逐台连接，核对工作区和已有会话，在测试会话中收发一条消息。把 App 切到后台再返回，然后切换到另一处 Wi-Fi，确认能回到同一台电脑、同一条会话。
3. **最后验证拒绝访问。** 若在反向代理上设置了额外的准入条件，用没有授权的客户端确认受保护的入口拒绝访问。向他人求助时只提供时间、版本、失败阶段和脱敏后的状态码。配对链接、二维码、访问令牌及含授权信息的路径都应保密。

| 现象 | 优先检查 |
| --- | --- |
| 同一 Wi-Fi 能用，蜂窝网络超时 | 同一网络下手机与电脑可能共用公网出口。切网后，按失败时间核对云安全组、主机防火墙和网关日志，确认请求到达了哪一层。 |
| 浏览器可以打开，App 连接失败 | 核对 App 保存的入口和证书信任方式。使用 mTLS 时，分别检查网页和 WebSocket 连接能否提供客户端证书。更换入口后用对应的新链接配对。 |
| 首页能打开，会话却加载不出来 | 检查手机侧 `/v2/connect/*` 的 WebSocket 升级是否成功，再检查电脑侧的 `/v2/host`、`/v2/standby/*` 和 `/v2/accept/*`。升级成功后仍需完成加密握手和设备认证。 |
| 「同账号设备」显示已互联，但状态为离线 | 「已互联」表示已配对。使用自建中转时，账号目录的在线记录可能已过期。刷新列表时，本机会参考已启用的配对连接是否可用。打开目标电脑的已有会话，可进一步确认访问是否正常。 |

### 访问保护、升级与运维说明

- **访问保护**：默认自动生成并持久化 `chrv2_` 访问密钥（`/var/lib/codexhost-relay-v2/access-key`，`0600` 权限；Docker 部署位于 `/data/access-key`），未经授权的电脑无法注册；仅在完全内网或由外部网关控制准入时才使用 `--open`。
- **远程一键更新与手动升级**：
  - **界面一键更新（推荐，按需触发、无后台定时重启）**：通过 `install.sh` 安装在带 `sudo` 与 `systemd-run` 的 `systemd` 宿主机时，默认写入最小权限规则 `/etc/sudoers.d/codexhost-relay-v2-self-update`（仅允许 `codexhost-relay-v2` 用户无密码执行固定参数的 `self-update --apply-detached`，二进制仍保持 `root:root` `0755`）并在服务启动参数中附加 `--remote-self-update`（仅在启用访问密钥时生效，`--open` 模式与官方节点绝不开启）。当客户端在连接或打开「设置 → 远程访问」时检测到 `dl.chost.dev/relay-v2/latest.json` 有新版，点击 **「更新中转」** 即可通过受访问密钥保护的 `POST /v2/admin/self-update` 在独立瞬态 `systemd` 单元中校验白名单 HTTPS 域名、SHA-256 与 `--version` 自检后原子替换并重启（异常自动从 `.bak` 回滚）。如需关闭此能力，安装时传入 `--no-remote-update` 或删除 `/etc/sudoers.d/codexhost-relay-v2-self-update` 并去掉服务中的 `--remote-self-update`。
  - **CLI 原地升级（适用于旧版服务器、未启用远程更新或手动维护）**：运行 `curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --upgrade`，仅替换 `/usr/local/bin/codexhost-relay-v2` 并重启已有 `systemd` 服务，完整保留 `--domain`、`--port`、`--proxy`、`--acme-email`、访问密钥与证书（重启异常自动回滚 `.bak`）；也可运行 `codexhost-relay-v2 self-update --check-only` 仅检查版本。
  - **Docker 升级**：拉取最新代码后在 `services/relay-v2` 目录执行 `docker compose up -d --build`（自签模式加 `-f compose.self-signed.yaml`），数据卷中的访问密钥和证书不受影响。
- **静态前端与按版本 CDN**：二进制默认内置 E2EE 引导壳；可通过 `--cdn-base-url` 指定按电脑版本号托管的前端静态资源基址（找不到对应版本、未配置 CDN 或浏览器处于自签 No-SW 模式时，自动回退经加密隧道从电脑拉取），也可通过 `--web-dir` 覆盖内置目录。
- **同机部署跳过公网回环（`relayV2DialUrl`）**：当 `codexhost-relay-v2` 与 codexhost Web 运行在同一台主机上、前面挂了反向代理或隧道（如 Cloudflare Tunnel）时，可在 `~/.codexhost/web/service.json` 中额外配置可选的 `"relayV2DialUrl"`（例如 `"http://127.0.0.1:8080"`）。该字段仅覆盖主机自身建立 `/v2/host`、`/v2/standby/*`、`/v2/accept/*` 与 `/v2/info` 连接的拨号目标，不会修改对外公布的 `relayV2Url`、配对链接或官方中转行为；当 `relayV2DialUrl` 为 `http://` / `ws://` 时会忽略 `relayV2Pin`（对外配对链接仍保留原 `pin`）。若后续切换至不同的 `relayV2Url`，旧的 `relayV2DialUrl` 会被自动清除。
- **多节点目录与自动选路（仅官方集群）**：官方入口可通过 `--nodes-file <path>` 挂载 HTTPS 官方节点目录（支持热加载、ETag 缓存与 CORS），由 `GET /v2/nodes.json` 下发并在 `/v2/info` 的 `regions` 中反映当前健康区域；未配置时返回空列表并保持单机行为。**自动优选与故障寻回仅适用于官方节点信任域**：电脑端基于 30 ms 速度梯队与连接占容量比自动分流，并在 90% 月配额软排空时先注册新节点再平滑停止旧节点接新会话（存量隧道保持不断开）；手机端与跨机 Peer 仅对官方信任域配对执行官方同级节点自动寻回，自建与自签固定证书配对严格不查询官方目录、不提供自建多节点自动发现。
  - 官方目录可另设 `pinnedNodes[]`，每项包含唯一 `id`、使用公网 IPv4 或方括号 IPv6 字面量及 1024–65535 端口的 HTTPS 地址 `url`，以及叶证书 SPKI 的 SHA-256 摘要 `pin`（43 位无填充 base64url）。电脑端独立直连探测和注册，原生壳优先尝试固定节点，失败后回退到公网节点。浏览器和配对链接仍使用公网通道。
  - `PUT /api/nodes` 省略 `pinnedNodes` 时保留磁盘上的配置，显式传入 `[]` 清空。撤回或轮换 pin 后，电脑端刷新目录时停止旧通道接收新会话，已有隧道继续排空。回滚到不支持该字段的版本前请备份目录，旧版管理接口写入会丢弃该字段。重新升级后请核对并恢复当前有效的 pin。
- **连接限额与流量/速率保护**：
  - `--max-conns`、`--max-clients-per-host`：限制总 WebSocket 连接数与单台电脑并发客户端数。
  - `--soft-max-conns <N>`（默认 `0`，即按 `--max-conns` 的 **85%** 自动计算有效软容量）与 `--soft-bandwidth <rate>`（如 `3Mbps`、`500KB/s`，默认 `0` 不限）：多节点零调参负载均衡软水位阈值。`GET /healthz` 在请求 JSON（`Accept: application/json` 或 `?format=json`）时返回 `accepting`、`load`、`activeConns`、`capacity` 及拒绝原因 `reason`（`soft_full` / `quota_draining` / `quota_exceeded` / `draining`），到达软水位时仅引导新注册溢出到其他节点，**绝不断开已有会话**；普通纯文本健康检查仍返回 `200 ok`。
  - `--monthly-quota <size>`（如 `850GB`，默认 `0` 不限）与 `--billing-day <1..28>`（默认 `1`，按 UTC 计费周期起算日统计）：节点级计费周期转发流量保护，适合自建或社区捐赠节点匹配 VPS 账单日并防止超额计费。用量达到 **90%** 时进入软排空（`/v2/info` 返回 `"quotaDraining": true`，向在线主机控制通道发送 `quota_warning` 软排空通知并拒绝新 `/v2/connect/*` 隧道，存量隧道不受影响可平稳完成），达到 **100%** 硬上限后 `/v2/info` 返回 `"quotaExceeded": true` 并以 `4429`（`monthly_quota_exceeded`）关闭全部活动数据隧道；已用流量持久化在 `<data-dir>/stats.json`，重启不丢账，进入下个计费周期或调高配额后自动恢复。
  - `--daily-quota <size>`（如 `10GB`，默认 `0` 不限）：单台电脑 UTC 日转发流量上限；超限仅关闭该电脑数据隧道（`4429` `daily_quota_exceeded`），保持控制连接在线避免重连风暴。
  - `--rate <size>`（如 `10MB`，默认 `0` 不限）：单台电脑双向令牌桶限速（字节/秒），支持 `KB`/`MB`/`GB`/`TB` 与 `KiB`/`MiB`/`GiB`/`TiB`。
- **持久化统计、纯聚合状态页与管理接口**：
  - 节点级聚合流量与运行时长每 30 秒及优雅退出时原子落盘至 `<data-dir>/stats.json`（`0600` 权限，保留最近 90 个 UTC 日分桶与稳定 `nodeId`）。
  - `--status-path <path>`（如 `/status-secret`，不可与 `/`、`/v2/*`、`/cdn/*`、`/healthz` 冲突）可在主监听端口挂载零 JS 的 HTML + 内联 SVG 状态页；配合 `--status-token <token>` 可通过 HTTP Basic Auth 或 `?token=`（换取 `HttpOnly; SameSite=Strict` Cookie）鉴权。
  - `--admin-listen <addr>` **强制仅允许绑定回环地址**（如 `127.0.0.1:8444`、`[::1]:8444` 或 `localhost:8444`，非回环地址会在启动时拒绝）。管理监听器的 `/api/*`（`GET /api/stats`、`POST /api/policy`、`GET/PUT /api/nodes` 等）由可选的 `--admin-token <token>`（Bearer Token）保护（未设置 `--admin-token` 时仅依赖本机回环隔离，不要求 Bearer 头）；当配置了 `--nodes-file` 时，`GET /api/nodes` 读取当前节点目录，`PUT /api/nodes` 在校验后原子落盘并立即刷新 `/v2/nodes.json` 内存缓存（无需重启，且默认拦截空列表或全部 `healthy: false` 的误操作）；管理监听器上的 `/status` 不使用 `--admin-token`，而是与主端口状态页一样由可选的 `--status-token <token>` 单独保护。例如同时启用回环隔离与两类令牌：
    `codexhost-relay-v2 --listen :8080 --data-dir /var/lib/codexhost-relay-v2 --admin-listen 127.0.0.1:8444 --admin-token <admin-secret> --status-token <status-secret>`。通过 API 修改的限额/禁用策略保存在 `<data-dir>/admin-policy.json`（`0600`）并在重启后优先于 CLI 默认值生效。
  - **社区/捐赠节点隐私保障**：默认模式绝不持久化或暴露任何单个 `hostId` 列表、按主机明细或客户端来源 IP；仅在显式开启 `--admin-host-stats` 时才于回环管理接口启用分主机指标（独立存储于 `<data-dir>/host-stats.json`）及 `/api/hosts/{hostId}/disable|enable`。**公开状态页在任何配置下始终严格只展示节点级聚合数据。**
- **优雅重启（Drain）**：发送 `SIGTERM` / `SIGINT` 时，中转会先向在线电脑与客户端广播 `drain` 通知并拒收新连接（`503`），等待客户端平滑重连并落盘最新统计后再退出。

<details>
<summary>备选方式：Docker Compose 部署</summary>

仓库提供多阶段最小镜像 [`services/relay-v2/Dockerfile`](../../services/relay-v2/Dockerfile)（`FROM scratch`，非 root 用户 `65532:65532` 运行，数据持久化在 `/data`）及两份 Compose 模板：

```sh
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2

# 场景 A：有域名，使用 compose.yaml（默认监听 127.0.0.1:8080，可通过 RELAY_BIND / RELAY_PORT 调整）
docker compose up -d --build
docker compose run --rm relay link \
  --data-dir /data \
  --public-url https://relay.example.com

# 场景 B：纯 IP 无域名，使用 compose.self-signed.yaml（默认映射 TCP 18443，可通过 RELAY_PORT 调整）
docker compose -f compose.self-signed.yaml up -d --build
docker compose -f compose.self-signed.yaml run --rm relay link \
  --data-dir /data \
  --tls-self-signed \
  --public-url https://<your-server-ip>:18443
```

如将 Docker 命名卷 `relay-v2-data` 改为宿主机目录挂载，需确保该目录对 UID/GID `65532` 可写。

</details>

<details>
<summary>备选方式：从源码编译（go build）</summary>

需要 Go 1.24+，可本地编译或交叉编译为静态单二进制：

```sh
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
  go build -trimpath -ldflags="-s -w" \
  -o /usr/local/bin/codexhost-relay-v2 ./cmd/codexhost-relay-v2
```

</details>

---

## Relay v1 部署（兼容旧版，Node.js TLS 透传）

完整参数见 [Relay README](../../packages/remote-relay/README.md)。

Relay v1 需要自己的域名，不支持只用 IP。没有域名时，推荐用 Relay v2、[Tailscale](web-remote-access.md#tailscale-https推荐) 或官方中转；能接受 Cloudflare 看到内容时，也可以用 [Cloudflare Tunnel](web-remote-access.md#cloudflare-tunnel)。

## 部署

1. 准备一个域名，以及一台装有 Git、Docker（含 Compose）的 Linux 服务器。
2. 在域名的 DNS 设置里添加一条记录：类型选 A，名称填 *，值填服务器的公网 IPv4 地址。使用 Cloudflare 时选择“仅 DNS”。它同时覆盖控制地址 `relay.example.com` 和电脑地址 `<id>.example.com`；已有的 `www`、根域等记录不受影响，通配只覆盖没有独立记录的子域。只在 IPv6 同样可达时添加 AAAA 记录。
3. 服务器防火墙和云安全组放行 TCP 443，并确保没有其他服务占用。证书验证需要从公网直达 443，无需开放 80，也无需安装额外证书工具。
4. 在服务器上运行以下命令，把 `example.com` 换成你的域名。域名写在部署目录的 `.env` 中，[`compose.yaml`](../../packages/remote-relay/deploy/compose.yaml) 会读取它，以后更新时无需重填。示例目录需要写权限，也可换成自己的目录：

   ```sh
   git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
   cd /opt/codexhost/packages/remote-relay/deploy
   # 将 example.com 替换为你的实际域名
   echo "RELAY_DOMAIN=example.com" > .env
   docker compose up -d --build
   ```

   Compose 从仓库源码构建镜像，无需安装 Node.js，也无需提前构建或从镜像仓库下载 codexhost 镜像。仅映射 TCP 443，容器以非 root 用户运行；控制地址默认 `relay.example.com`。
5. 新建自建中转配置默认使用 Relay v2（页面不再提供 v2/v1 协议切换器）。如需首次启用兼容旧版的 Relay v1，请先用 `codexhost web --relay relay.example.com` 预填控制地址，再打开“设置 → 连接设备”选择“自建中转”；页面会识别已保存或已预填的 v1 地址并显示“中转域名”（如 `example.com`，不带 `https://` 和 `relay.`）与“设备名称”（如 `mycomputer`），确认预览中的手机访问地址后点击“启用中转”。中转服务器地址随中转域名显示为 `relay.example.com`；服务器应使用默认的 `relay.<基础域名>` 控制地址。名称留空时使用电脑 ID。

**知道控制地址的人都能注册使用，证书透明日志会公开域名；本示例不提供准入功能。** 手机登录仍需要电脑的访问令牌，不要分享登录链接或二维码。

自建中转不需要邀请码；地址为 `https://mycomputer.example.com/`，名称留空则由电脑公钥派生为 `https://<id>.example.com/`。CLI 将地址名与电脑身份绑定，保存在 `/data/names.json`，重连和重启不释放；名称被其他身份占用时拒绝注册。控制地址与其他电脑的公钥派生 ID 不可抢占。官方与自建同一时间只能开启一个。

开发时可用 `codexhost web --relay relay.example.com` 预填或覆盖自建地址，不改变官方固定地址或页面显式保存的当前类型。普通用户无需此命令。更多连接说明见 [Web 远程访问](web-remote-access.md#relay-中转)。

## 证书与数据

中转通过 TLS-ALPN-01 在 443 自动申请 Let's Encrypt 控制地址证书，不申请通配符证书；每台电脑仍自行申请自己的证书。自建中转给电脑下发的证书机构是 Let's Encrypt，不需要额外配置；电脑的证书请求经中转控制地址转发到 Let's Encrypt，中转只转发加密字节，因此中转服务器需要能出站访问 `acme-v02.api.letsencrypt.org:443`。中转和用户连接不能经过会终止 TLS 的 HTTP 反向代理或 CDN。

容器的 `/data` 由 Compose 的 `relay-data` 数据卷持久化，存放 `acme-account.pem`、`certificate-key.pem`、`certificate.pem` 和地址名绑定文件 `names.json`。私钥权限为 0600，重启复用密钥与有效证书；不要删除数据卷或分享私钥。首次签发完成前控制连接不可用。

中转与电脑的证书申请请求保留 IPv4/IPv6 自动选择，地址族切换等待为 2 秒，请求总超时为 30 秒。网络错误保留原始错误码，不会被没有 HTTP 响应的错误处理覆盖。

中转每 15 分钟检查，在证书实际有效期的 2/3 处自动续期并立即替换，无需重启。失败后约 15 分钟自动重试，重启容器会立即重试；仍有效的旧证书继续使用，到期后拒绝新的普通控制连接。错误可用 `docker compose logs --tail 50 relay` 查看。Let's Encrypt 有频率限制，反复删除数据或更换域名可能触发限制。

已有证书时，可成对提供 `--cert`、`--key` 并挂载可读的 PEM 证书链及私钥，此时不自动申请；需要续期后重新加载时，向 Relay 进程发送 `SIGHUP`，已有连接不受影响。显式 `--control-host` 可覆盖默认控制地址；不在通配 DNS 范围内时需另加解析记录。

## 限额与更新

可在 Compose 的 `command` 中追加 `--rate`、`--daily-quota`、`--max-connections`，分别限制每地址每方向的字节/秒、每地址 UTC 日双向总字节数及全部 TCP 连接数，默认均不限制。日用量只在内存中，重启会清零；这不是准入或防滥用机制。

来源 IP 的连接频率限制默认开启：同一 IP 在 10 秒滑动窗口内超过 500 次新 TCP 连接时，拒绝该 IP 的新连接 10 秒，已有连接不受影响，重启清零。可用 `--ip-connection-limit`、`--ip-connection-window`、`--ip-ban-duration` 调整，后两项单位为毫秒；共享 NAT/代理/办公网络出口共用额度，超大规模出口可按需调高连接数阈值。

更新源码到需要的版本后，在部署目录运行：

```sh
docker compose up -d --build
```

替换容器会短暂断线，电脑自动重连；证书数据卷保持不变。容器异常退出或服务器重启后自动恢复。控制地址 HTTPS 返回 **404 是正常的**。

## 常见问题

- **中国大陆服务器的域名备案：** 服务器在中国大陆时，域名须先在该云厂商完成备案，否则访问 443 的 HTTPS 连接会在握手时被重置，表现为页面提示无法连接中转。也可以改用中国大陆以外的服务器。
- **页面提示无法连接中转：** 客户端会自动重试，并在后续尝试中保留提示。检查控制地址 DNS、公网 TCP 443，以及 `docker compose logs --tail 50 relay` 中的控制地址证书签发错误；控制地址证书尚未签发时无法建立控制连接。
- **证书请求报 `ETIMEDOUT` / `ENETUNREACH`：** 检查服务器到证书机构的出站 HTTPS 和 IPv6 路由。连接地址切换等待与请求总超时不同；无需为解决出站连接问题修改中转公网端口，也不要删除证书数据卷。
- **443 被占用或验证失败：** 迁走占用服务，检查 DNS、CAA、云安全组和防火墙。不能改用其他公网端口绕过证书验证；Cloudflare 必须为“仅 DNS”。
- **数据写入报 `EACCES`：** 使用示例命名卷；改用宿主机目录时，需让容器用户（UID/GID 1000）可写。不要把私钥改为所有人可读。
- **控制地址可达但电脑地址不可用：** 检查通配 DNS、443 和电脑证书状态，确认目标没有指向其他服务器的独立记录。中转需要原始 TLS 连接，不支持终止 TLS 的代理、QUIC/HTTP/3 或 ECH。
- **很多新电脑申请证书失败：** 同一注册域名共享证书机构的新证书限额，详情看连接设备页提示；反复启停不会绕过限额。
