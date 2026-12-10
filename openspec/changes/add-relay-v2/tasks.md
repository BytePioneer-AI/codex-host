# Tasks: Add Relay v2

## 0. Foundation (Integration Branch)
- [x] Author OpenSpec proposal, design, delta spec, and Phase 2 community multi-node roadmap (`openspec validate add-relay-v2`).
- [ ] Extend `packages/shared-contracts` with backward-compatible Relay v2 schemas (`webRelayProtocolSchema`, `webRelayUrlSchema`, optional `certificate` on v2 connected state, `relay-v2` peer transport kind) and verify with `npx tsc -b packages/shared-contracts/tsconfig.json` and `node --import tsx --test packages/shared-contracts/test/web-relay-state.test.ts`.

## 1. Go Relay v2 Server (`services/relay-v2/`)
- [ ] Implement standalone Go module (`go.mod`, `cmd/codexhost-relay-v2/`, `internal/`): `/v2/info`, `/healthz`, `/v2/host`, `/v2/connect/{hostId}`, `/v2/accept/{hostId}/{pairToken}`, Ed25519 challenge-response, `chrv2_` access key + `link` CLI, optional TLS & self-signed IP pin, per-host slot/rate limits, 2-missed-pong heartbeat, `drain` graceful shutdown, and static web-shell serving.
- [ ] Add Go unit + integration + memory/concurrency tests (`cd services/relay-v2 && go test -race ./...`) and verify static cross-compilation (`CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build`).

## 2. Computer v2 E2EE Bridge & Peer v2 Tunnel (`packages/web-server`)
- [ ] Implement `packages/web-server/src/remote-relay-v2/` (WebCrypto/Node P-256 ECDH + PSK HKDF + AES-256-GCM handshake, strict monotonic sequence numbers, HTTP/WS Mux bridge to local HTTP server, dual-stack v1/v2 state integration in `RemoteRelay` & `rpc.ts`).
- [ ] Implement `packages/web-server/src/peer-relay-v2-tunnel.ts` and integrate `relay-v2` Peer transport into `peer-host-store.ts` / `peer-host-manager.ts` reusing `managedLoopbackPort`.
- [ ] Add focused unit and integration tests covering handshake auth failure (`4401`), replay rejection, HTTP/WS mux streaming, v1 coexistence, and Peer v2 loopback forwarding.

## 3. Fixed-Origin Web Entry Shell & Connect Devices UI (`services/relay-v2/web/`, `apps/web-ui`)
- [ ] Build the fixed-origin E2EE web entry shell (`index.html`, `sw.js`, E2EE P-256 WebCrypto client, versioned CDN asset loader with E2EE tunnel + CacheStorage fallback, WS mux bridge, multi-host switcher, URL `#` secret scrubbing).
- [ ] Update Connect Devices UI (`apps/web-ui/packages/client/ui-codexhost/src/client/RelayControl.tsx`, `ConnectionCard.tsx`, `connect-devices-host-adapter.ts`, `api.ts`) to support Relay v2 pairing QR/link, arbitrary self-hosted relay URLs (port/path/IP+pin), and v1/v2 dual-stack switching.
- [ ] Verify via isolated Web testing (`codexhost-isolated-testing`) with real Go relay + isolated web-server + independent Chrome CDP desktop & mobile screenshots.

## 4. Integration, Security Audit & Docs
- [ ] Merge all three branches into `feat/relay-v2`, run focused tests + end-to-end isolated verification (Go relay + computer + browser + Peer v2).
- [ ] Run forbidden-keyword / sensitive-string scan across the full diff.
- [ ] Update `docs/product/self-hosted-relay.md` and `docs/product/web-remote-access.md` (including Phase 2 multi-region / community node roadmap note).
