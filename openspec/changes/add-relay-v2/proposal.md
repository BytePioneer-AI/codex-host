# Change: Add Relay v2 (Lightweight Go E2EE WebSocket Relay)

## Why

Current Relay v1 terminates TLS on each user's computer using TLS-SNI passthrough, which forces wildcard DNS (`*.r.chost.dev`), per-computer public ACME/GTS certificates, dedicated port 443 without CDN/reverse-proxy compatibility, high Node.js memory usage, and slow first-load web delivery over home uplinks (often causing white screens when static chunks drop).

We need Relay v2 so that any low-spec Linux VPS (256–512 MB RAM, NAT/non-443 ports, behind Nginx/Cloudflare, or IP-only) can run a stateless single-binary Go relay with zero per-computer public certificates, fast version-matched CDN web loading, end-to-end encryption, and smooth dual-stack compatibility with Relay v1.

## What Changes

- **Phase 1 (this change)**:
  - Add a standalone, zero-external-runtime Go relay server in `services/relay-v2/` (single static binary, arbitrary port/reverse-proxy/Cloudflare/IP-with-pin support, `drain` graceful shutdown, rate/slot limits, optional web-shell hosting, and `link` pairing command).
  - Define Relay Protocol v2: single-origin HTTPS/WSS transport + 1-RTT end-to-end encryption (`ECDH P-256 + HKDF-SHA256 + AES-256-GCM`) + multiplexed HTTP/WS framing so existing `web-server` routes and `peer-host-client` work without rewriting business APIs.
  - Add `remote-relay-v2` to `packages/web-server` alongside existing Relay v1 (dual-stack coexistence; v1 continues serving legacy clients untouched) and add Peer v2 loopback tunnel support reusing `managedLoopbackPort`.
  - Add a fixed-origin remote web entry shell (`services/relay-v2/web/` + browser E2EE/Service Worker bridge) that loads version-matched web UI assets from CDN (`/v/<appVersion>/`) and falls back over the E2EE tunnel when the version is absent (e.g., local dev builds).
  - Extend `packages/shared-contracts` and Connect Devices UI to support Relay v2 URLs (arbitrary port, path, optional IP+pin) and one-click v2 pairing while keeping v1 selectable during transition.
- **Phase 2 (documented roadmap, protocol fields reserved now)**:
  - Multi-region relay directory (`GET /v2/regions` / `regions` field in `/v2/info`), community-contributed stateless relay nodes with automated health probing, client latency selection/failover, and an explicit user setting for official-only vs. community-contributed nodes.

## Decisions

1. **Go static binary in `services/relay-v2/`**: Keeps its own `go.mod` with zero coupling to the TypeScript workspace; easily cross-compiled to static Linux amd64/arm64 binaries and extractable later if desired.
2. **Versioned CDN web assets with tunnel fallback**: Eliminates white screens and static-asset relay traffic while guaranteeing 100% frontend/backend version parity with the target computer; dev or unlisted versions seamlessly fall back to the E2EE tunnel.
3. **WebCrypto-native P-256 ECDH + PSK HKDF + AES-256-GCM**: Native in Node 22+ and all modern browsers including iOS Safari with zero crypto polyfill weight, providing mutual authentication and forward secrecy without exposing keys in URL paths (keys travel only in `#` fragments).
4. **Dual-stack v1/v2 transition**: Relay v1 remains intact in `packages/remote-relay` and `packages/web-server/src/remote-relay/` until v2 adoption completes.
5. **Phase 2 reserved in protocol & docs**: `/v2/info` returns `regions: []` and host registration accepts an optional `region` field so community multi-node scheduling can be layered on cleanly without breaking v2 clients.
