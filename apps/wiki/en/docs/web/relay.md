---
title: Self-Hosted Relay
description: Deploy an end-to-end encrypted Relay v2 server on your own domain or bare IP with Docker Compose or a single Go binary.
---

# Self-Hosted Relay

For everyday mobile access, the built-in **Official encrypted relay** or **Tailscale** under **Remote access** works out of the box without any server setup.

When you want to run the relay on your own server, use **Relay v2 (Go, recommended)**:

- **Zero wildcard DNS or port 443 lock-in**: No `*.example.com` wildcard record, no exclusive port 443, and no Node.js required.
- **Flexible deployment**: Run behind an existing Nginx, Caddy, or Cloudflare setup—or directly on a **bare IP** with a self-signed certificate and SPKI pin.
- **Tiny footprint**: Runs at ~**20–30 MB RSS**, easily fitting on small 256–512 MB VPS instances.
- **End-to-end encrypted (E2EE)**: The relay only forwards ciphertext and never has access to your keys, messages, or code.
- **Protected by default**: Automatically generates and persists a `chrv2_` access key so strangers cannot register on your server (unless you explicitly pass `--open`).

## Path A: With a Domain (Behind Nginx / Caddy / Cloudflare)

Ideal if you already have a domain and a reverse proxy sharing port 443.

### 1. Start the Relay v2 container

SSH into your Linux server (with Git and Docker Compose installed):

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2
docker compose up -d --build
```

By default, it binds to `127.0.0.1:8080` (configurable via `RELAY_BIND` and `RELAY_PORT`) and persists the generated access key in the `relay-v2-data` volume.

### 2. Configure your reverse proxy

Forward `/` and the WebSocket paths (`/v2/host`, `/v2/connect/*`, `/v2/accept/*`, `/v2/standby/*`) to `127.0.0.1:8080` (replace `relay.example.com` with your domain):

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
docker compose run --rm relay link \
  --data-dir /data \
  --public-url https://relay.example.com
```

Copy the printed `https://relay.example.com#accessKey=chrv2_...` link.

## Path B: Bare IP (No Domain)

If you do not have a domain, use the standalone `compose.self-signed.yaml` template to run directly on your server's IP and a non-443 port (TCP `18443` by default):

1. Open **TCP port 18443** in your server firewall and cloud security group.
2. Start the relay and print the pairing link (replace `<your-server-ip>` with your public IP):

```bash
git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
cd /opt/codexhost/services/relay-v2
docker compose -f compose.self-signed.yaml up -d --build
docker compose -f compose.self-signed.yaml run --rm relay link \
  --data-dir /data \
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

## Access protection & advanced options

- **Access key**: A `chrv2_` key is generated automatically and saved under `/data/access-key` (`0600`), preventing unauthorized hosts from registering. Only pass `--open` on an isolated private network or behind external auth.
- **More options**: For building the standalone Go binary, setting `--cdn-base-url`, tuning connection limits (`--max-conns` / `--max-clients-per-host`), and graceful drain restarts, see [self-hosted-relay.md](https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md).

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
