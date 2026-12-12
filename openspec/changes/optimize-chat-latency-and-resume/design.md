# Design: Optimize Chat Latency, Streaming Efficiency, and Remote Foreground Resume

## Architecture & Shared Wire Contracts

### 1. Opt-In Offset-Checked Delta Stream (`liveDeltaV1`)
- **Capability query flag**: `GET /v1/events?liveDeltaV1=1` (`LIVE_DELTA_CAPABILITY = "liveDeltaV1"` in `@codexhost/shared-contracts/constants`).
- **Event payload**:
  ```ts
  {
    type: "item-delta",
    cursor: { epoch: string, sequence: number },
    threadId: string,
    turnId: string,
    itemId: string,
    kind: "text" | "reasoning" | "command",
    offset: number, // pre-append character length on Host
    delta: string,
  }
  ```
- **Correctness Invariant (Offset-Checked Append + Snapshot Self-Heal)**:
  - Host emits `item-delta` only for actively followed threads when `liveDeltaV1=1` subscribers exist, without evicting durable invalidation events from the 512-entry history ring (high-frequency deltas bypass or coalesce separately from the invalidation ring).
  - `ChThreadView` checks `localItemText.length === event.offset`. On exact match, it appends in `O(1)` directly into `TurnProjector` and emits via 0 ms first-token flush + 16 ms micro-batching. On **any** mismatch, missing item/turn, or `epoch` reset, `ChThreadView` immediately schedules an authoritative `/v1/snapshot` reconciliation.
  - Authoritative `/v1/snapshot` reconciliation remains mandatory on initial open, `turn/completed`, and reconnect recovery.

### 2. Monotonic State Vector (`StateVector`)
- **Contract** (`packages/shared-contracts/src/state-vector.ts`, zero-Zod, re-exported from `@codexhost/shared-contracts/constants`):
  ```ts
  export interface StateVector {
    readonly catalogRev: number;
    readonly workspaceRev: number;
    readonly settingsRev: number;
    readonly modelsRev: number;
    readonly extensionsRev: number;
    readonly groupsRev: number;
    readonly permissionsRev: number;
  }
  ```
- **Protocol Integration**:
  - `web-server` maintains a single monotonic `StateVector` incremented whenever the matching subsystem changes.
  - `$events` `ready` frame on `/api/remote.mux` includes optional `stateVector?: StateVector`.
  - Clients opening `/api/remote.mux` pipeline `$events` and active `session/follow` (with optional `resume: { epoch, cursor, projRev?, chunkCursor? }`) in the first open burst.
  - On `$events` `ready`, clients compare each revision against their last seen `StateVector` and skip HTTP reloads for every unchanged subsystem (0 requests, 0 cache clears, 0 UI flicker). When talking to an older server without `stateVector`, clients fall back to the existing reload behavior.

### 3. Happy-Eyeballs Foreground Recovery & Optimistic Unsent Queue
- **RTT Tracking**: `StreamHeartbeat` tracks EWMA RTT (`ewmaRtt`, initial `150 ms`).
- **Foreground Race**:
  - Hooks `visibilitychange`, `pageshow`, `resume`, wall-clock jump (`> 20 s`), and `online` (without ignoring repeat `online` events when already `open`).
  - Sends immediate `ping` with adaptive timeout `clamp(3 * ewmaRtt, 600, 1500) ms`.
  - If hidden duration `> 10 s`, or `pong` has not arrived after `clamp(1.5 * ewmaRtt, 250, 600) ms`, opens a standby `/api/remote.mux` connection in parallel. Whichever succeeds first wins; the loser is closed cleanly.
  - Single WebSocket connect timeout capped at `4,000 ms`.
- **Write Idempotency Invariant**: Local-first optimistic send queue only auto-flushes messages that were **never transmitted over the network** while reconnecting. Once a request leaves the browser with an unknown outcome, it is never blindly re-sent (`clientUserMessageId` dedup contract preserved).

### 4. Relay v2 Standby Accept Pool & 60s E2EE Session Continuity
- **Standby Accept Pool** (`services/relay-v2/internal/relay/` + `packages/web-server/src/remote-relay-v2/`):
  - Computer maintains 1–2 pre-authenticated idle WebSockets on `/v2/standby/{hostId}` (authenticated with the same Ed25519 host handshake or a relay-issued per-session standby ticket).
  - On `/v2/connect/{hostId}`, Go Relay pops a ready standby socket in 0 ms memory time, sends `paired` immediately, and asynchronously sends `replenish_standby` to the host control socket. Falls back cleanly to legacy `incoming` + `/v2/accept` when no standby socket is available or against older hosts.
- **E2EE Session Continuity (`0x04 ResumeHello`)**:
  - Each E2EE session assigns a random 16-byte `tunnelSessionId` during initial `ServerHello`.
  - Both sides maintain a bounded 256 KiB unacknowledged outbound encrypted/mux frame ring and piggyback `lastRecvSeq` in `MUX_ACK` / `MUX_PING` / `MUX_PONG`.
  - On transport drop, the host bridge retains the session state for a 60 s grace window (without killing active local streams).
  - On reconnect, the browser sends `0x04 ResumeHello` containing `{ tunnelSessionId, lastRecvSeq, clientNonce, hmac(sessionKey, ...) }` with `RECONNECT_DELAYS_MS[0] = 0`.
  - Go Relay remains 100% zero-trust ciphertext-only; if the host verifies the HMAC and still holds the session within 60 s, it replies with `0x05 ResumeOk { hostLastRecvSeq, hmac }`, replays missed frames, and resumes seamlessly with **zero Service Worker rebind** and **zero inner `/api/remote.mux` teardown**. On grace expiration or unknown `tunnelSessionId`, the host replies `0x06 ResumeReject` and the client falls back cleanly to full `ClientHello` handshake.

### 5. Five Zero-Overlap Parallel Implementation Tracks

| Track | Branch | Strict File Ownership |
| --- | --- | --- |
| **Track 1** | `perf-1-resume-transport` | `apps/web-ui/packages/api/gateway/src/client/{stream-heartbeat.ts,stream-client.ts,remote-stream.ts}`, `apps/web-ui/packages/client/connection/src/client/{connection.ts,index.ts}`, `apps/web-ui/packages/api/session-controller/src/client/sessions/manager.ts`, `apps/web-ui/packages/client/ui-codexhost/src/client/{local-web-access.ts,host-extensions-events.ts}`, `packages/web-server/src/{transport.ts,state-vector.ts,main.ts}` (minimal state-vector wiring only) |
| **Track 2** | `perf-2-host-storage-delta` | `packages/desktop-control/src/desktop-global-state.ts`, `packages/mapping-store/src/mapping-store.ts`, `packages/protocol-core/src/jsonl.ts`, `packages/host-runtime/src/{official-import-duplicates.ts,codex-ui-projector.ts,reasoning-summary-parts.ts,native-client-items.ts,native-queued-input.ts,shared-thread-bridge.ts,shared-thread-owner.ts,client-channel-events.ts,native-client-channel.ts,client-channel-host.ts,app-server-host.ts}` |
| **Track 3** | `perf-3-web-server-streaming` | `packages/web-server/src/{ch-realtime.ts,ch-thread-view.ts,ch-sessions.ts,remote-sessions.ts}` |
| **Track 4** | `perf-4-relay-v2-continuity` | `services/relay-v2/internal/relay/**`, `services/relay-v2/web-shell/{crypto.js,mux.js,boot.js,sw.js,embedded/index.html,crypto.test.mjs}`, `packages/web-server/src/remote-relay-v2/**` |
| **Track 5** | `perf-5-frontend-60fps` | `apps/web-ui/packages/client/ui-conversation/src/client/{service.ts,input/facade.ts,input/InputBar.tsx,conversation/assembler.ts,conversation/assembly.ts}`, `apps/web-ui/packages/client/ui-workspace/src/client/{WorkspaceBrowser.tsx,tree.ts}`, `apps/web-ui/packages/client/ui-chat/src/client/chat/{ReasoningRow.tsx,use-scroll-follow.ts,use-chat-viewport.ts}`, `apps/web-ui/packages/client/ui-codexhost/src/client/summary-island/SessionSummaryIsland.tsx`, `apps/web-ui/packages/api/session-controller/src/client/sessions/{service.ts,tail-cache.ts}` |

## Hard Invariants
1. **Delta Equivalence**: Any offset mismatch or epoch change atomically falls back to `/v1/snapshot`.
2. **Write Safety**: Never auto-retry already-transmitted prompts with unknown server outcomes.
3. **E2EE Zero-Trust**: Relay v2 Go server never possesses keys, plaintext, or session secrets.
4. **Backward Compatibility**: All new protocol extensions degrade cleanly against older Hosts/Relays.
5. **Zero UI Regression**: Preserve `Cmd+F`, text selection, annotations, Turn navigation, scroll pinning, and mobile swipe behavior.
