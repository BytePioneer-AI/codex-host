---
title: Self-Hosted Relay
description: Deploy an end-to-end encrypted Relay v2 server on your own domain or bare IP using a prebuilt 8 MB static Go binary—zero Docker, zero Go, zero git clone.
---

# Self-Hosted Relay

For everyday mobile access, the built-in **Official encrypted relay** or **Tailscale** under **Remote access** works out of the box without any server setup.

When you want to run the relay on your own server, use **Relay v2 (prebuilt single Go binary, recommended)**:

- **Zero dependencies**: Download one ~8 MB static binary—**no Docker, no Go toolchain, no `git clone`**, and no Node.js required.
- **Zero wildcard DNS or port 443 lock-in**: No `*.example.com` wildcard record and no exclusive port 443. Run behind an existing Nginx, Caddy, or Cloudflare setup—or directly on a **bare IP** with a self-signed certificate and SPKI pin.
- **Tiny footprint**: Runs at ~**20–30 MB RSS**, easily fitting on small 256–512 MB VPS instances.
- **End-to-end encrypted (E2EE)**: The relay only forwards ciphertext and never has access to your keys, messages, or code.
- **Protected by default**: Automatically generates and persists a `chrv2_` access key so strangers cannot register on your server (unless you explicitly pass `--open`).

## Quick Start: One-Line Installer (Recommended)

SSH into your Linux server (only standard `curl` and `bash` required — zero extra dependencies) and run one command to race CNB & GitHub mirrors for the ~8 MB static binary, set up a non-root `systemd` service, verify local health, and print your copy-pasteable pairing link (re-running upgrades cleanly while preserving your existing access key and certificate):

```bash
# 1. Bare IP (no domain required; self-signed TLS on TCP 18443 — open TCP 18443 in your firewall/security group)
curl -fsSL https://app.chost.dev/install.sh | sudo bash

#    To use a custom port (e.g. an already-open 8443), pass --port:
curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --port 8443

# 2. Direct domain with built-in Let's Encrypt HTTPS (listens on TCP 443 + HTTP-01 on TCP 80)
curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --domain relay.example.com

# 3. Behind an existing Nginx / Caddy / Cloudflare reverse proxy (listens on 127.0.0.1:8080)
curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --proxy relay.example.com
```

> GitHub Raw fallback: `curl -fsSL https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/services/relay-v2/install.sh | sudo bash` (append `-s -- [options]` for the same flags).

Copy the pairing link printed by the script and jump straight to [Connect on your computer](#connect-on-your-computer). Optional flags include `--port`, `--public-url`, `--acme-email`, `--version`, and `--data-dir` (see [`services/relay-v2/install.sh`](https://github.com/BytePioneer-AI/codex-host/blob/main/services/relay-v2/install.sh)).

Prefer full manual control? Follow the manual steps below instead.

## Manual Setup: Step 1: Download the static binary

SSH into your Linux server and download the latest prebuilt binary (prefix with `sudo` if not running as root):

```bash
# x86_64 (amd64); ARM64 servers replace amd64 with arm64
curl -fsSL https://github.com/BytePioneer-AI/codex-host/releases/latest/download/codexhost-relay-v2-linux-amd64 -o /usr/local/bin/codexhost-relay-v2
chmod +x /usr/local/bin/codexhost-relay-v2
```

Then choose **Path A** (with a domain) or **Path B** (bare IP).

## Path A: With a Domain (Behind Nginx / Caddy / Cloudflare)

Ideal if you already have a domain and a reverse proxy sharing port 443.

### 1. Run as a systemd service

Replace `relay.example.com` with your domain to install and start the background service (auto-starts on reboot):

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

For quick foreground testing, you can also run it directly:

```bash
codexhost-relay-v2 \
  --listen 127.0.0.1:8080 \
  --data-dir /var/lib/codexhost-relay-v2 \
  --public-url https://relay.example.com
```

### 2. Configure your reverse proxy

Forward `/` and the WebSocket paths (`/v2/host`, `/v2/connect/*`, `/v2/accept/*`, `/v2/standby/*`) to `127.0.0.1:8080`:

**Nginx:**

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

**Caddy:**

```text
relay.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

### 3. Print your pairing link

```bash
codexhost-relay-v2 link \
  --data-dir /var/lib/codexhost-relay-v2 \
  --public-url https://relay.example.com
```

Copy the printed `https://relay.example.com#accessKey=chrv2_...` link.

## Path B: Bare IP (No Domain, Self-Signed TLS + SPKI Pin)

If you do not have a domain, run directly on your server's IP and a non-443 port (TCP `18443` by default):

1. Open **TCP port 18443** in your server firewall and cloud security group.
2. Create and start the `systemd` service (automatically generates and persists a self-signed TLS certificate and access key):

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

3. Print the pairing link with its certificate fingerprint (`pin`) (replace `<your-server-ip>` with your public IP):

```bash
codexhost-relay-v2 link \
  --data-dir /var/lib/codexhost-relay-v2 \
  --tls-self-signed \
  --public-url https://<your-server-ip>:18443
```

::: tip First visit on your phone
Bare-IP mode works without a separate static CDN. On your phone's first visit, accept the browser prompt to trust the self-signed certificate once. Because Service Workers are unavailable on self-signed origins, the embedded shell automatically boots in tunnel-only mode and fetches UI assets over the E2EE tunnel.
:::

## Connect on your computer

1. Open CodexHost Web on your computer (`codexhost web`) and click **Remote access** in the sidebar (or **Settings → Remote access**).
2. Select **Self-hosted encrypted relay** and make sure **Relay mode** is set to **Remote Access v2 (Recommended)**.
3. Paste the `https://...#accessKey=...` link into **Relay URL or pairing link** (the URL, access key, and optional certificate fingerprint are parsed automatically).
4. Click **Enable relay**. Your computer connects immediately—scan the QR code or open the link on your phone.

## Access protection, upgrades & advanced options

- **Access key**: A `chrv2_` key is generated automatically and saved under `/var/lib/codexhost-relay-v2/access-key` (`0600`), preventing unauthorized hosts from registering. Only pass `--open` on an isolated private network or behind external auth.
- **Upgrading**: Re-run the `curl` download from Step 1 to replace `/usr/local/bin/codexhost-relay-v2`, then run `systemctl restart codexhost-relay-v2`. Your existing access key and certificate are preserved.
- **More options**: For setting `--cdn-base-url`, tuning connection limits (`--max-conns` / `--max-clients-per-host`), and graceful drain restarts, see [self-hosted-relay.md](https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md).

<details>
<summary>Alternative: Deploy with Docker Compose</summary>

If you prefer containers, the repository includes a minimal scratch `Dockerfile` and two Compose templates (binds `127.0.0.1:8080` by default and persists state in the `relay-v2-data` volume):

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2

# Path A: With a domain (behind Nginx / Caddy)
docker compose up -d --build
docker compose run --rm relay link \
  --data-dir /data \
  --public-url https://relay.example.com

# Path B: Bare IP (open TCP 18443 first)
docker compose -f compose.self-signed.yaml up -d --build
docker compose -f compose.self-signed.yaml run --rm relay link \
  --data-dir /data \
  --tls-self-signed \
  --public-url https://<your-server-ip>:18443
```

</details>

<details>
<summary>Alternative: Build from source (go build)</summary>

Requires Go 1.24+:

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
  go build -trimpath -ldflags="-s -w" \
  -o /usr/local/bin/codexhost-relay-v2 ./cmd/codexhost-relay-v2
```

</details>

<details>
<summary>Legacy Relay v1 (Node.js TLS passthrough)</summary>

Only needed if you still run older clients that do not support Relay v2. Relay v1 requires a dedicated domain with a wildcard `*` `A` record and exclusive public TCP port `443`:

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/packages/remote-relay/deploy
echo "RELAY_DOMAIN=example.com" > .env
docker compose up -d --build
```

Then switch **Relay mode** to **Legacy v1** under **Self-hosted encrypted relay**, enter your domain and device name, and click **Enable relay**. See [self-hosted-relay.md](https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md) for full Relay v1 instructions.

</details>
