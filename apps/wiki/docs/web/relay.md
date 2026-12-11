---
title: 自建 Relay
description: 使用 Go 单二进制或 Docker Compose 在自有服务器（支持域名或纯 IP）部署端到端加密的 Relay v2 中转服务。
---

# 自建 Relay

日常手机远程访问直接使用 **「远程访问」** 里的 **官方加密中转** 或 **Tailscale** 即可，不需要自建。

如果你希望把流量转发掌控在自己的服务器上，推荐使用新一代 **Relay v2（Go 静态单二进制）**：

- **部署门槛极低**：不需要通配域名 `*.example.com`，不需要独占 443 端口，宿主机不需要安装 Node.js。
- **灵活接入**：既可以挂在现有 Nginx / Caddy / Cloudflare 后，也可以在没有域名的服务器上直接用 **纯 IP + 自签证书** 运行。
- **轻量省资源**：内存占用仅约 **20–30 MB RSS**，256–512 MB 内存的小型服务器也能流畅运行。
- **全程端到端加密（E2EE）**：中转服务器只转发密文，拿不到密钥，无法查看聊天内容或代码明文。
- **默认自带准入保护**：首次启动自动生成并持久化 `chrv2_` 访问密钥，不会向陌生人开放注册（除非显式传入 `--open`）。

## 方式 A：有域名（挂在 Nginx / Caddy / Cloudflare 后）

适合已有域名和反向代理的服务器，无需为中转单独空出 443 端口。

### 1. 启动 Relay v2 容器

SSH 登录服务器（需安装 Git 与 Docker Compose）：

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2
docker compose up -d --build
```

默认仅监听宿主机 `127.0.0.1:8080`（可通过 `RELAY_BIND` / `RELAY_PORT` 调整），访问密钥持久化保存在命名卷 `relay-v2-data` 中。

### 2. 配置反向代理

把 `/` 与 WebSocket 路径（`/v2/host`、`/v2/connect/*`、`/v2/accept/*`、`/v2/standby/*`）转发到 `127.0.0.1:8080`（替换 `relay.example.com` 为你的域名）：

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
docker compose run --rm relay link \
  --data-dir /data \
  --public-url https://relay.example.com
```

命令会输出类似 `https://relay.example.com#accessKey=chrv2_...` 的配对链接，复制备用。

## 方式 B：纯 IP 无域名（自签证书 + SPKI Pin）

没有域名时，使用独立模板 `compose.self-signed.yaml` 即可直接通过公网 IP 和非 443 端口（默认 TCP `18443`）提供服务：

1. 在服务器防火墙与云安全组放行 **TCP 18443** 端口。
2. 启动服务并打印带证书指纹（`pin`）的配对链接（将 `<your-server-ip>` 替换为你的公网 IP）：

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2
docker compose -f compose.self-signed.yaml up -d --build
docker compose -f compose.self-signed.yaml run --rm relay link \
  --data-dir /data \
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

## 访问保护与进阶配置

- **访问密钥**：默认自动生成 `chrv2_` 密钥并保存在 `/data/access-key`（`0600` 权限），持有链接中 `#accessKey=...` 的电脑才能注册；仅在完全受控的内网环境才使用 `--open` 关闭校验。
- **更多选项**：关于 Go 单二进制编译、`--cdn-base-url` 按版本 CDN 加速、连接数限制（`--max-conns` / `--max-clients-per-host`）与优雅重启，详见仓库中的 [自建中转文档](https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md)。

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
