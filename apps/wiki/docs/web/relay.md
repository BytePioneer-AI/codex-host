---
title: 自建 Relay
description: 下载 8 MB 预编译 Go 静态单二进制（零 Docker、零 Go、零克隆仓库），在自有服务器（支持域名或纯 IP）部署端到端加密的 Relay v2 中转服务。
---

# 自建 Relay

日常手机远程访问直接使用 **「远程访问」** 里的 **官方加密中转** 或 **Tailscale** 即可，不需要自建。

如果你希望把流量转发掌控在自己的服务器上，推荐使用新一代 **Relay v2（预编译 Go 静态单二进制）**：

- **零依赖开箱即用**：只需下载一个约 8 MB 的静态单文件——**不需要 Docker、不需要 Go 环境、不需要 `git clone`**，也不需要 Node.js。
- **部署门槛极低**：不需要通配域名 `*.example.com`，不需要独占 443 端口；既可以挂在现有 Nginx / Caddy / Cloudflare 后，也可以在没有域名的服务器上直接用 **纯 IP + 自签证书** 运行。
- **轻量省资源**：内存占用仅约 **20–30 MB RSS**，256–512 MB 内存的小型服务器也能流畅运行。
- **全程端到端加密（E2EE）**：中转服务器只转发密文，拿不到密钥，无法查看聊天内容或代码明文。
- **默认自带准入保护**：首次启动自动生成并持久化 `chrv2_` 访问密钥，不会向陌生人开放注册（除非显式传入 `--open`）。

## 一键脚本安装（最快，推荐）

SSH 登录你的 Linux 服务器（仅需系统自带 `curl` 与 `bash`，零其他依赖），运行一条命令即可自动竞速选择最快镜像（CNB / GitHub）下载约 8 MB 的静态二进制、创建非 root `systemd` 常驻服务、执行健康自检并直接打印配对链接（再次运行可平滑升级，保留已有密钥与证书）：

```bash
# 1. 纯 IP 无域名（默认自签 TLS，监听 TCP 18443；运行后放行防火墙与云安全组 TCP 18443）
curl -fsSL https://app.chost.dev/install.sh | sudo bash

#    如需自定义端口（如已放行的 8443），追加 --port 即可：
curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --port 8443

# 2. 有域名直连（内置 Let's Encrypt 自动 HTTPS，监听 TCP 443 + HTTP-01 TCP 80）
curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --domain relay.example.com

# 3. 挂在已有 Nginx / Caddy / Cloudflare 反向代理后（仅监听本机 127.0.0.1:8080）
curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --proxy relay.example.com
```

> 备选直连 GitHub Raw 地址：`curl -fsSL https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/services/relay-v2/install.sh | sudo bash`（追加 `-s -- [选项]` 使用同样参数）。

运行完毕后直接复制终端输出的配对链接，跳到下方 [在电脑上连接自建中转](#在电脑上连接自建中转) 粘贴启用即可。脚本支持 `--port`、`--public-url`、`--acme-email`、`--version`、`--data-dir` 参数，源码见 [`services/relay-v2/install.sh`](https://github.com/BytePioneer-AI/codex-host/blob/main/services/relay-v2/install.sh)。

如果你想手动下载并完全自行配置，请继续查看下方手动步骤。

## 手动部署：第一步：下载单二进制

SSH 登录你的 Linux 服务器，直接下载最新预编译静态二进制（非 root 用户在命令前加 `sudo`）：

```bash
# x86_64 (amd64)；ARM64 服务器将 amd64 替换为 arm64
curl -fsSL https://github.com/BytePioneer-AI/codex-host/releases/latest/download/codexhost-relay-v2-linux-amd64 -o /usr/local/bin/codexhost-relay-v2
chmod +x /usr/local/bin/codexhost-relay-v2
```

接下来根据是否有域名，任选 **方式 A** 或 **方式 B** 启动服务。

## 方式 A：有域名（挂在 Nginx / Caddy / Cloudflare 后）

适合已有域名和反向代理的服务器，无需为中转单独空出 443 端口。

### 1. 配置 systemd 后台常驻

将 `relay.example.com` 替换为你的域名，创建并启动服务（开机自启、崩溃自动拉起）：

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

仅作临时测试时，也可以直接前台运行：

```bash
codexhost-relay-v2 \
  --listen 127.0.0.1:8080 \
  --data-dir /var/lib/codexhost-relay-v2 \
  --public-url https://relay.example.com
```

### 2. 配置反向代理

把 `/` 与 WebSocket 路径（`/v2/host`、`/v2/connect/*`、`/v2/accept/*`、`/v2/standby/*`）转发到 `127.0.0.1:8080`：

**Nginx 示例：**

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

**Caddy 示例：**

```text
relay.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

### 3. 打印配对链接

```bash
codexhost-relay-v2 link \
  --data-dir /var/lib/codexhost-relay-v2 \
  --public-url https://relay.example.com
```

命令会输出类似 `https://relay.example.com#accessKey=chrv2_...` 的配对链接，复制备用。

## 方式 B：纯 IP 无域名（自签证书 + SPKI Pin）

没有域名时，直接通过公网 IP 和非 443 端口（默认 TCP `18443`）提供服务：

1. 在服务器防火墙与云安全组放行 **TCP 18443** 端口。
2. 创建并启动 `systemd` 服务（首次启动自动生成并持久化自签证书和访问密钥）：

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

3. 打印带证书指纹（`pin`）的配对链接（将 `<your-server-ip>` 替换为你的公网 IP）：

```bash
codexhost-relay-v2 link \
  --data-dir /var/lib/codexhost-relay-v2 \
  --tls-self-signed \
  --public-url https://<your-server-ip>:18443
```

::: tip 手机首次访问说明
纯 IP 模式无需单独配置静态 CDN：首次在手机浏览器打开链接时，按提示确认信任一次自签证书即可；当浏览器在自签来源下无法启用 Service Worker 时，内置引导壳会自动通过端到端加密隧道拉取界面资源。
:::

## 在电脑上连接自建中转

1. 打开电脑上的 Web 端（`codexhost web`），点击侧栏 **「远程访问」**（或 **「设置 → 远程访问」**）。
2. 选择 **「自建加密中转」**，中转模式选择 **「远程访问 v2（推荐）」**。
3. 把上一步输出的 `https://...#accessKey=...` 链接直接粘贴到 **「中转地址或配对链接」**（会自动拆分地址、访问密钥和证书指纹）。
4. 点击 **「启用中转」**。连接会立即就绪，用手机扫码或打开链接即可跨网访问。

## 访问保护、升级与进阶配置

- **访问密钥**：默认自动生成 `chrv2_` 密钥并保存在 `/var/lib/codexhost-relay-v2/access-key`（`0600` 权限），持有链接中 `#accessKey=...` 的电脑才能注册；仅在完全受控的内网环境才使用 `--open` 关闭校验。
- **升级版本**：重新执行第一步的 `curl` 下载命令覆盖 `/usr/local/bin/codexhost-relay-v2`，再运行 `systemctl restart codexhost-relay-v2` 即可，已有密钥与证书保持不变。
- **更多选项**：关于 `--cdn-base-url` 按版本 CDN 加速、连接数限制（`--max-conns` / `--max-clients-per-host`）与优雅重启，详见仓库中的 [自建中转文档](https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md)。

<details>
<summary>备选方式：使用 Docker Compose 部署</summary>

如果你习惯用容器管理服务，仓库内置了多阶段最小镜像与两份 Compose 模板（默认仅绑定 `127.0.0.1:8080`，密钥持久化在命名卷 `relay-v2-data` 中）：

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2

# 方式 A：有域名（挂在 Nginx / Caddy 后）
docker compose up -d --build
docker compose run --rm relay link \
  --data-dir /data \
  --public-url https://relay.example.com

# 方式 B：纯 IP 无域名（先放行 TCP 18443）
docker compose -f compose.self-signed.yaml up -d --build
docker compose -f compose.self-signed.yaml run --rm relay link \
  --data-dir /data \
  --tls-self-signed \
  --public-url https://<your-server-ip>:18443
```

</details>

<details>
<summary>备选方式：从源码自行编译（go build）</summary>

需要自行审计源码或交叉编译其他平台时（需要 Go 1.24+）：

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
  go build -trimpath -ldflags="-s -w" \
  -o /usr/local/bin/codexhost-relay-v2 ./cmd/codexhost-relay-v2
```

</details>

<details>
<summary>兼容旧版：Relay v1（Node.js TLS 透传）</summary>

仅在需要兼容尚未升级到 v2 的旧客户端时使用。Relay v1 需要独立域名与 `*` 通配 A 记录，并独占公网 TCP 443 端口：

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/packages/remote-relay/deploy
echo "RELAY_DOMAIN=example.com" > .env
docker compose up -d --build
```

随后在电脑端「自建加密中转」中将中转模式切换为 **「兼容旧版 v1」**，填写中转域名和设备名称后启用。完整说明见 [自建中转文档（Relay v1）](https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md#relay-v1-部署兼容旧版nodejs-tls-透传)。

</details>
