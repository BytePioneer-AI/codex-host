# Spec Delta: Host Storage Performance and Relay v2 Session Continuity

## ADDED Requirements

### Requirement: Non-Blocking Host Metadata Reads and Batched Turn Persistence
Host metadata readers MUST avoid blocking the main event loop with uncached synchronous SQLite scans or multi-megabyte JSON reads, and turn completion persistence MUST batch writes to minimize serial `fsync` stalls.

#### Scenario: Unchanged SQLite global state hits memory cache
- **WHEN** `.codex-global-state.sqlite` and its `-wal` file have unchanged `(mtimeMs, size)` since the last read
- **THEN** `desktop-global-state` MUST return the cached snapshot in memory without opening `DatabaseSync` or acquiring a SQLite lock.

#### Scenario: Turn completion persists metadata in one batched write per thread
- **WHEN** an external turn completes in `MappingStore`
- **THEN** turn mappings, timing, usage, and thread metadata MUST be committed in a single batched write serialized per `threadId` rather than 3–6 global serial `fsync` operations.

### Requirement: Relay v2 Standby Accept Pool
The Go Relay v2 server and computer bridge MUST support pre-warmed standby accept WebSockets so incoming browser connections pair in 0 ms without waiting for a fresh host dial-back round-trip.

#### Scenario: Incoming client pairs immediately with a pre-warmed standby host socket
- **WHEN** a browser connects to `/v2/connect/{hostId}` and the host has an available idle socket on `/v2/standby/{hostId}`
- **THEN** the Go Relay MUST pair the sockets immediately in memory, send `paired` without waiting for `/v2/accept`, and notify the host control channel to replenish its standby pool.

#### Scenario: Fallback when standby pool is empty
- **WHEN** no standby socket is available for `{hostId}`
- **THEN** the Go Relay MUST fall back transparently to the existing `incoming` + `/v2/accept/{hostId}/{pairToken}` pairing flow.

### Requirement: Relay v2 E2EE 60-Second Session Continuity
Relay v2 tunnels MUST support 1-RTT authenticated session resumption (`0x04 ResumeHello`) within a 60-second disconnect grace window so mobile/desktop background switches resume without rebinding the Service Worker or tearing down inner streams.

#### Scenario: Background disconnect within 60 seconds resumes seamlessly
- **WHEN** a browser's Relay v2 WebSocket drops and reconnects within 60 seconds sending `0x04 ResumeHello` with a valid HMAC over `sessionKey`, `tunnelSessionId`, and `lastRecvSeq`
- **THEN** the computer bridge MUST verify the HMAC, reply `0x05 ResumeOk`, replay any unacknowledged frames from its bounded 256 KiB ring buffer, and keep existing inner `/api/remote.mux` streams and the Service Worker binding intact without triggering a full SPA reload.

#### Scenario: Expired or invalid resume falls back cleanly to full handshake
- **WHEN** the 60-second grace window has elapsed, the replay buffer overflowed, or the `ResumeHello` HMAC is invalid
- **THEN** the computer bridge MUST reply `0x06 ResumeReject` and the browser MUST fall back cleanly to a fresh P-256 ECDH `ClientHello` handshake without leaking plaintext to the relay.
