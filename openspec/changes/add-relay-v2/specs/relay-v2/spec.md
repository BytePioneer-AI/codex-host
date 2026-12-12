# relay-v2 Specification

## ADDED Requirements

### Requirement: Single-Binary Lightweight Go Relay Server
The repository SHALL provide a standalone Go relay server in `services/relay-v2/` that compiles into a static single binary without requiring Node.js, wildcard DNS, or exclusive port 443.

#### Scenario: Arbitrary port and reverse-proxy startup
- **WHEN** an operator starts `codexhost-relay-v2 --listen 127.0.0.1:8080 --open`
- **THEN** the server listens on port `8080`, answers `GET /healthz` with `200`, and answers `GET /v2/info` with `protocol: 2` and `regions: []`

#### Scenario: Access-key protection and link generation
- **WHEN** an operator starts `codexhost-relay-v2` in default protected mode and runs `codexhost-relay-v2 link`
- **THEN** the relay requires a valid `chrv2_` access key on `/v2/host` registration, rejects invalid keys with close code `4401`, and prints a pairing URL containing the key in the `#` fragment

#### Scenario: Graceful drain on shutdown
- **WHEN** the relay receives `SIGTERM` while hosts and paired clients are connected
- **THEN** the relay sends `{"type":"drain"}` to active sockets, rejects new requests with `503`, and exits cleanly after the drain grace window

### Requirement: Stateless End-to-End Encrypted Pairing and Binary Forwarding
The Relay v2 server SHALL pair a client WebSocket (`/v2/connect/{hostId}`) with a host accept WebSocket (`/v2/accept/{hostId}/{pairToken}`) and forward binary E2EE frames without decrypting or inspecting payloads.

#### Scenario: Host registration and client pairing
- **WHEN** a computer signs the challenge nonce with its Ed25519 identity key on `/v2/host` and a client connects to `/v2/connect/{hostId}`
- **THEN** the relay notifies the host with `incoming` and `pairToken`, pairs the host's `/v2/accept/{hostId}/{pairToken}` socket, sends `{"type":"paired"}` to the client, and forwards binary frames bidirectionally

#### Scenario: Offline host deterministic close
- **WHEN** a client connects to `/v2/connect/{hostId}` for a host that is not online
- **THEN** the relay completes the upgrade and closes the WebSocket with code `4404`

#### Scenario: Duplicate host replacement and slot cap
- **WHEN** a second authenticated host registers with the same `hostId`
- **THEN** the relay closes the previous host control socket with code `4409` and routes subsequent pairings to the new connection

### Requirement: Computer E2EE Tunnel Bridge and v1/v2 Dual-Stack Coexistence
`packages/web-server` SHALL support Relay v2 E2EE sessions (ECDH P-256 + PSK HKDF-SHA256 + AES-256-GCM) bridging decrypted HTTP and WebSocket mux streams to the local web server while preserving Relay v1 untouched.

#### Scenario: Authenticated E2EE handshake and HTTP/WS bridge
- **WHEN** a browser or peer completes the 1-RTT E2EE handshake with a valid access secret over Relay v2
- **THEN** the computer verifies the proof in constant time, returns its `appVersion`, and proxies decrypted `/api/*`, static, and WebSocket mux frames to the local server without requiring per-computer public TLS certificates

#### Scenario: Invalid secret rejection
- **WHEN** a client sends a `ClientHello` with an invalid PSK proof
- **THEN** the computer closes the paired tunnel with code `4401` and does not forward any request to the local web server

#### Scenario: Dual-stack v1 preservation
- **WHEN** a computer is configured for Relay v1
- **THEN** existing Relay v1 registration, certificate issuance, and TLS passthrough continue functioning without regression

### Requirement: Fixed-Origin Remote Web Entry with Versioned CDN Loading and Tunnel Fallback
The Relay v2 remote web entry shell SHALL load without exposing secrets to the relay, fetch version-matched frontend assets from CDN when available, and transparently fall back to the E2EE tunnel when the target version is unavailable on CDN.

#### Scenario: Fragment secret isolation and versioned CDN fetch
- **WHEN** a user opens `https://<entry>/#v=2&relay=<url>&host=<id>&key=<secret>` and the relay advertises a `cdnBaseUrl` hosting the host's `appVersion`
- **THEN** the shell completes the E2EE handshake, scrubs the secret from the URL bar, loads frontend assets from `<cdnBaseUrl>/<appVersion>/`, and routes API/WebSocket calls through the E2EE tunnel

#### Scenario: Missing CDN version fallback to E2EE tunnel
- **WHEN** the target computer runs an unpublished or dev `appVersion` (or no `cdnBaseUrl` is configured)
- **THEN** the shell and Service Worker fetch frontend assets through the E2EE HTTP mux from the computer and cache them locally for subsequent loads

### Requirement: Cross-Computer Peer Tunnel Over Relay v2
`packages/web-server` SHALL support connecting to a remote Peer over Relay v2 by exposing an authenticated local loopback bridge to `peer-host-client`.

#### Scenario: Peer communication over Relay v2
- **WHEN** a remote Peer is configured with `transportKind: "relay-v2"`
- **THEN** the local web server maintains an E2EE Relay v2 loopback bridge and routes `/api/peer/v1/*` and `/api/ch/v1/*` traffic through it without requiring a public subdomain certificate on the remote peer

### Requirement: Phase 2 Multi-Region and Community Relay Extensibility
Relay v2 discovery and host registration messages SHALL reserve `regions` and `region` fields so multi-region scheduling and community-contributed stateless relay nodes can be added in Phase 2 without breaking Phase 1 clients.

#### Scenario: Phase 1 discovery reserves regions field
- **WHEN** a Phase 1 client queries `GET /v2/info`
- **THEN** the response includes `"regions": []` and clients ignore unknown future fields in `/v2/info`
