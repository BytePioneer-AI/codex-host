# Design: Relay v2 Architecture & Protocol Specification

## 1. End-to-End Topology

```text
Browser / Phone                    Go Relay (services/relay-v2)              User Computer (web-server)
---------------                    ----------------------------              --------------------------
1. Load fixed entry shell
   https://app.chost.dev/#v=2&relay=...&host=<id>&key=<psk>
   (# fragment never sent to server)
2. Open WSS /v2/connect/<id>  ---> Match online host control WS        ---> {"type":"incoming","pairToken"}
                              <--- {"type":"paired"}                   <--- Open WSS /v2/accept/<id>/<token>
3. 1-RTT E2EE Handshake (binary frames, relay forwards blindly):
   [0x01 ClientHello]         ===========================================>  Verify PSK proof, derive keys
   [0x02 ServerHello + meta]  <===========================================  Return {appVersion, protocol:2}
4. Version-matched Web UI load:
   - If cdnBaseUrl configured and appVersion is published -> fetch /v/<appVersion>/* from CDN
   - Else (dev build / self-hosted offline) -> fetch assets over E2EE HTTP Mux and cache in CacheStorage
5. Runtime traffic:
   Service Worker + WS adapter <-- [0x03 Encrypted Mux Frames] ---------->  Decrypt -> local 127.0.0.1:<port>
```

## 2. Go Relay HTTP / WebSocket Contract (`services/relay-v2`)

### 2.1 Discovery: `GET /v2/info`
Returns `200 OK` JSON:
```json
{
  "protocol": 2,
  "version": "0.1.0",
  "features": ["e2ee", "drain", "web-shell"],
  "accessKeyRequired": true,
  "cdnBaseUrl": "",
  "regions": []
}
```
- `regions` is reserved for Phase 2 multi-region and community node directories (empty array in Phase 1).
- `GET /healthz` returns `200 OK` with body `ok`.

### 2.2 Host Control Socket: `GET /v2/host` (WebSocket)
1. Relay sends text JSON immediately: `{"type":"challenge","nonce":"<32B base64url>"}`.
2. Within 10s, computer sends text JSON:
   ```json
   {
     "type": "register",
     "hostId": "<26-char lowercase base32 derived from SHA-256(publicKey)>",
     "publicKey": "<32B raw Ed25519 public key base64url>",
     "signature": "<64B Ed25519 signature base64url>",
     "accessKey": "<optional chrv2_...>",
     "appVersion": "<semver string>",
     "region": "<optional, Phase 2 reserved>"
   }
   ```
   Signed message bytes: `"codexhost-relay-v2\nregister\n" + hostId + "\n" + nonce`.
3. Relay validates:
   - `hostId` matches `base32Lower(sha256(publicKey))[0:26]` (same derivation as v1 `deriveId`).
   - Ed25519 signature is valid.
   - If `accessKeyRequired`, constant-time match on `accessKey` (else close `4401`).
   - If another control socket is active for `hostId`, close the previous socket with `4409` (`replaced`).
4. Relay replies `{"type":"registered","hostId":"...","heartbeatIntervalMs":25000}`.
5. Heartbeat: Relay sends WebSocket Ping every 25s; tolerates up to 2 missed pongs before closing on the 3rd miss.
6. Graceful Drain: On `SIGTERM`/`SIGINT`, relay sends `{"type":"drain","retryAfterMs":1000}` to all control sockets and paired sockets, stops accepting new registrations/connections (`503`), waits up to 5s, then exits cleanly.

### 2.3 Client Pair & Accept Sockets
- Client connects `GET /v2/connect/{hostId}` (WebSocket):
  - If `hostId` offline -> accept upgrade and close with `4404` (`offline`) so browsers see a deterministic close code.
  - If per-host active pairs >= `maxClientsPerHost` (default `32`) -> close with `4429` (`too_many`).
  - Relay generates 32B base64url `pairToken`, holds client up to 10s, and sends `{"type":"incoming","pairToken":"<token>"}` on the host control socket.
- Computer opens `GET /v2/accept/{hostId}/{pairToken}` (WebSocket):
  - Relay matches pending `pairToken` (invalid/expired -> close `4404`).
  - Relay sends `{"type":"paired"}` text frame to client.
  - Both sockets enter binary-only bidirectional pass-through (max frame 256 KiB; non-binary text other than control close -> close both `4400`; 15s timeout before first host binary frame -> close both `4408`).
  - Relay NEVER decrypts or inspects binary payloads.

### 2.4 Pairing Link Format
- Self-hosted relay CLI `codexhost-relay-v2 link` prints:
  - Domain/reverse-proxy mode: `https://relay.example.com[:port][/prefix]#accessKey=chrv2_...`
  - IP + self-signed cert mode: `https://<ip>:<port>#accessKey=chrv2_...&pin=<base64url-spki-sha256>`
- Computer-to-Browser remote access link (placed in QR code):
  - `https://<web-entry-origin>/#v=2&relay=<uri-encoded-relay-base-url>&host=<hostId>&key=<access-token-secret>[&pin=<spki-sha256>]`

## 3. E2EE Wire Protocol (Zero-Dependency WebCrypto & Node Crypto)

All binary WebSocket frames begin with a 1-byte packet type:

1. **ClientHello (`0x01`)** (client -> host):
   - `[0x01][clientPub (65B uncompressed P-256)][clientNonce (16B)][clientProof (32B)]`
   - `clientProof = HMAC-SHA256(pskBytes, "ch-v2-c2h|" || hostId || "|" || clientPub || "|" || clientNonce)`
   - Host verifies `clientProof` against active computer access token(s) in constant time. Invalid proof -> host closes socket immediately (`4401`).
2. **ServerHello (`0x02`)** (host -> client):
   - Host generates ephemeral P-256 keypair + `serverNonce (16B)`.
   - `shared = ECDH-P256(serverPriv, clientPub)`.
   - `prk / keys = HKDF-SHA256(ikm = shared || pskBytes, salt = clientNonce || serverNonce, info = "ch-v2-session|" || hostId)` -> 64 bytes: `keyC2H (32B)` + `keyH2C (32B)`.
   - `serverProof = HMAC-SHA256(pskBytes, "ch-v2-h2c|" || hostId || "|" || clientPub || "|" || serverPub || "|" || clientNonce || "|" || serverNonce)`.
   - `[0x02][serverPub (65B)][serverNonce (16B)][serverProof (32B)][metaLen uint16 BE][encryptedMeta]`
   - `encryptedMeta` is encrypted with `keyH2C`, `seq = 0`, AAD = `seq` (8B BE), plaintext JSON: `{"protocol":2,"appVersion":"<version>","hostId":"<id>","peerId":"<optional>"}`.
   - Client verifies `serverProof` before trusting any data.
3. **EncryptedMux (`0x03`)** (bidirectional):
   - `[0x03][seq uint64 BE (8B)][AES-256-GCM ciphertext + 16B auth tag]`
   - Nonce (12B): `[4 zero bytes][seq uint64 BE]`. Both sides enforce strictly monotonic `seq` (starting at `1` for both directions after `meta` uses `0` on H2C) to block replay/reordering.
   - Plaintext Mux frame: `[muxType (1B)][streamId uint32 BE (4B)][payload]`:
     - `0x10 HTTP_REQ_HEAD` (UTF-8 JSON: `{method, path, headers, hasBody}`)
     - `0x11 HTTP_REQ_BODY` (raw bytes, chunked <= 64 KiB)
     - `0x12 HTTP_REQ_END` (empty)
     - `0x13 HTTP_RES_HEAD` (UTF-8 JSON: `{status, headers}`)
     - `0x14 HTTP_RES_BODY` (raw bytes, chunked <= 64 KiB)
     - `0x15 HTTP_RES_END` (empty)
     - `0x16 STREAM_RST` (UTF-8 JSON: `{message}`)
     - `0x20 WS_OPEN` (UTF-8 JSON: `{path, protocols}`)
     - `0x21 WS_OPEN_OK` (UTF-8 JSON: `{protocol}`)
     - `0x22 WS_TEXT` (UTF-8 text)
     - `0x23 WS_BINARY` (raw bytes)
     - `0x24 WS_CLOSE` (UTF-8 JSON: `{code, reason}`)
     - `0x30 PING` / `0x31 PONG` (optional 8B timestamp)

## 4. Computer Local Bridge & Peer v2 Integration

- **Computer side (`packages/web-server/src/remote-relay-v2/`)**:
  - Connects to configured v2 relay URL (`wss://...` or `ws://` for local test).
  - For each paired E2EE session:
    - Decrypted `HTTP_REQ_*` forwards to local `web-server` HTTP listener (`http://127.0.0.1:<port>`) injecting an internal verified auth header/token bound to the authenticated `psk` (never accepting unauthenticated requests).
    - Decrypted `WS_OPEN` opens a local WebSocket to `ws://127.0.0.1:<port><path>` with the same authenticated session credential and bridges frames bidirectionally.
    - Enforces path safety (relative `/` paths only, strips hop-by-hop headers, caps concurrent streams per session).
- **Peer v2 side (`packages/web-server/src/peer-relay-v2-tunnel.ts`)**:
  - When a Peer record uses `transportKind: "relay-v2"` (or relay-v2 link), starts a loopback HTTP/WS proxy on `127.0.0.1:0` forwarding through a Relay v2 E2EE client session to the remote peer.
  - Feeds the ephemeral loopback port into existing `managedLoopbackPort` in `peer-host-client.ts` so all `/api/peer/v1/*` and `/api/ch/v1/*` calls work unchanged.

## 5. Fixed-Origin Web Entry & Versioned CDN Loading

- **Entry shell (`services/relay-v2/web/` and publishable static bundle)**:
  - Parses `#v=2&relay=...&host=...&key=...` in browser memory only, stores connection profile in `localStorage` (optional multi-host switcher), and scrubs the secret from `window.location.hash` via `history.replaceState`.
  - Establishes E2EE WSS session to target host and reads `appVersion` from `ServerHello`.
  - Queries `GET <relayBase>/v2/info` for `cdnBaseUrl`.
  - Registers Service Worker (`sw.js`) which bridges HTTP fetches to the active page's E2EE Mux over `MessageChannel`:
    - For static versioned assets (`/assets/*` or index HTML): if `cdnBaseUrl` is set, tries `fetch(<cdnBaseUrl>/<appVersion>/...)` first and caches immutably; on 404 or unset `cdnBaseUrl`, transparently fetches via the E2EE Mux tunnel from the computer and caches by `appVersion` + URL in `CacheStorage`.
    - For `/api/*` and `/plugins/*`: always routes through the E2EE Mux tunnel to the computer.
    - Patches/provides WebSocket bridge for `/api/remote.mux` (and other same-origin WS paths) over E2EE `WS_*` mux frames.

## 6. Dual-Stack Compatibility & Shared Contracts

- `packages/shared-contracts/src/web-access-tokens.ts`:
  - Add `webRelayProtocolSchema = z.enum(["v1", "v2"])`.
  - Add `webRelayUrlSchema` allowing `https://` / `http://` (loopback or self-hosted) with arbitrary port, optional base path, and optional IP literal (for v2 self-hosted).
  - Keep existing `webRelayStateSchema` backward compatible: `connected` state in v2 may omit `certificate` (`certificate: webRelayCertificateSchema.optional()`) and include `protocol: webRelayProtocolSchema.optional()` and `hostId: z.string().optional()`.
  - Extend `webAccessStateSchema.relay` with optional v2 fields (`protocol`, `v2OfficialUrl`, `v2CustomUrl`, `v2AccessKeyConfigured`, `v2WebEntryUrl`).
- `packages/shared-contracts/src/remote-peers.ts`:
  - Add `"relay-v2"` to `remotePeerTransportKindSchema` and optional `relayV2` peer config (`relayUrl`, `hostId`, `pin`).

## 7. Phase 2 Roadmap (Recorded Now, Implemented Next)

The following capabilities are intentionally deferred to Phase 2 while keeping Phase 1 wire-compatible:
1. **Multi-Region & Community Node Directory (`GET /v2/regions`)**:
   - Signed JSON catalog listing official nodes and verified community-contributed nodes (`id`, `url`, `region`, `tier: "official" | "community"`, `weight`, `healthy`).
   - Official stateless probe service monitoring latency, uptime, packet loss, and reachability from multiple regions; automatically removes degraded/blocked nodes.
2. **Community Node Admission & Zero-Trust Guarantees**:
   - Community relays never host web UI static files (users always open official `app.chost.dev`), never hold user secrets or databases, and optionally verify short-lived Ed25519 tokens offline using only the official public key.
   - Browser-facing community nodes use per-node subdomains (`<node>.nodes.chost.dev` with independent per-node ACME certificates) so Web/PWA users never encounter self-signed certificates and never perceive node switching, while `app.chost.dev` remains the sole trusted Web UI origin.
3. **Client Auto-Selection, Failover & Privacy Control**:
   - Computers and browsers benchmark candidate nodes, auto-failover within seconds on disconnect or `drain`, and expose a clear setting: **"Official relays only"** vs **"Include community-contributed relays (E2EE ciphertext only; IP/traffic metadata visible to node operator)"**.
