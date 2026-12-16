# Proposal: Optimize Chat Latency, Streaming Efficiency, and Remote Foreground Resume

## Why

Live process diagnostics and end-to-end tracing reveal severe, avoidable overhead across both everyday conversation interactions and remote background-to-foreground recovery:

1. **6s–35s Remote Foreground Resume Stall**: Switching a phone/laptop back to the foreground over a half-open TCP connection triggers a fixed `6,000 ms` `restoreTimeoutMs` blind wait in `StreamHeartbeat` (degrading to `35 s` when lock-screen / duplicate `online` events are ignored), followed by a 5-RTT serial `$events` handshake waterfall and 10+ unconditional HTTP RPC reloads. On Relay v2, `mux.js` adds a `1,500 ms` initial reconnect sleep, `pair.go` forces the computer to dial a fresh `/v2/accept` connection per client (+2–3 cross-ocean RTTs), and `boot.js` tears down the Service Worker & inner `/api/remote.mux` streams on every reconnect.
2. **Gateway CPU Inversion & O(L²) Streaming**: `web-server.mjs` consumes **2.3× more CPU** than `host-runtime.mjs` because every 100 ms during streaming it re-fetches full `/v1/snapshot` payloads, triggers `loadUsage(force=true)` bypassing the 30 s cooldown, double-scans entire logs in `compactLogToolOutputs`, broadcasts `api-session/status` to all browsers, and adds an artificial `40 ms` browser coalesce delay.
3. **3-Second Host Event-Loop Freezes & Send Overhead**: `desktop-global-state.ts` runs synchronous `DatabaseSync` full-table scans with `PRAGMA busy_timeout = 3000` on the Host main loop every 10 s; `MappingStore` performs 3–6 serial `fsync` writes per turn and uncached directory scans; sending a single message executes 3–7 serial pre/post checks and triple in-process JSONL serialization.
4. **Frontend Main-Thread & Long-Chat Bottlenecks**: Hovering sidebar rows replaces `sessions.list` and re-renders 100% of sidebar rows; every keystroke re-renders the 1,039-line `InputBar`; collapsed `ReasoningRow` rescans full reasoning text every 40 ms (`O(L²)`); `use-scroll-follow` triggers forced synchronous reflows; `use-chat-viewport` runs ancestor `getComputedStyle` on every wheel/touch event; and remote Peer thread switches lack SWR instant first paint.

## What Changes

Implement a unified, backward-compatible performance overhaul across five non-overlapping tracks without adding server hardware, removing features, or weakening correctness/security guarantees:

1. **Foreground Recovery & 1-RTT State-Vector Sync**: Adaptive Happy-Eyeballs foreground probing (`ewmaRtt`-scaled timeout + parallel standby connect race), lock-screen/`online`/`local-web-access` fixes, pipelined `$events` + `session/follow` resume with monotonic state-vector revision comparison (0 RPCs for unchanged subsystems), server-side `/api/remote.mux` heartbeat/backpressure, and local-first optimistic queuing for unsent messages.
2. **Host Zero-Blocking Storage, Single-RPC Send & Direct Delta Stream**: `(mtimeMs, size)` + WAL caching for `.codex-global-state.sqlite` and import/role stores, batched single-`fsync` per-thread turn persistence, `O(N)` incremental reasoning summary + async media stat + chunk-array command buffers, removal of redundant `isValidJsonValue` / triple in-process JSONL passes, single-RPC official idle `turn/start`, and opt-in `liveDeltaV1` offset-checked `item-delta` emission.
3. **Web-Server O(1) Delta Fast-Path, Storm Elimination & Peer SWR**: Consume offset-checked `item-delta` directly in `ChThreadView` with 0 ms first-token flush + 16 ms micro-batching and automatic `/v1/snapshot` self-healing on any offset mismatch; eliminate streaming `loadUsage(force=true)`, status broadcast storms, and double-pass log scans; non-blocking fast message send; memory-backed `session/list`; and Peer `followPeer` SWR first paint.
4. **Relay v2 Standby Accept Pool & 60s E2EE Session Continuity**: Go Relay standby accept pool (`/v2/standby/{hostId}`) for 0 ms in-memory pairing; 60 s E2EE session continuity (`0x04 ResumeHello` + HMAC verification + bounded 256 KiB replay ring) preserving Service Worker and inner streams without reconnect teardown; foreground `MUX_PING` probe + 0 ms first reconnect delay; and `http.Agent({ keepAlive: true })` in `bridge.ts`.
5. **Frontend 60/120fps Micro-Action & Local-First Tail Cache**: Atomic `InputBar` selectors and non-blocking send; decoupled `retainedIds` + memoized `deriveThreadForest` + narrow `SessionSummaryIsland` subscriptions; `rAF`-aligned streaming without the 40 ms timer; `O(1)` collapsed `ReasoningRow`; reflow-free scroll follow + cached scrollable containers; and bounded (~16 MiB LRU) IndexedDB tail cache for Frame-0 session paint.

## Impact

- **Foreground Resume**: Half-open TCP recovery `6,500–8,500 ms → 0–300 ms` (interactive `< 16 ms`); Relay v2 reconnect drops 2–3 cross-ocean RTTs and eliminates inner stream teardown.
- **Streaming & CPU**: Internal streaming latency `150–650 ms → ≤ 16 ms`; `web-server` streaming CPU `-70%` to `-95%`; Host 3 s SQLite freezes eliminated.
- **UI Responsiveness**: Keystroke/hover/scroll jank eliminated; cold/Peer session switch paints on Frame 0 from bounded local cache.
- **Compatibility**: Strictly backward-compatible with older Hosts, older Relays, and Relay v1 (`liveDeltaV1`, state vector, `standby`, and `ResumeHello` all degrade cleanly).
