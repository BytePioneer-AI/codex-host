# Tasks

## 0. Shared Contract Foundation (Integration Branch)
- [x] 0.1 Add zero-Zod `StateVector` types/constants (`packages/shared-contracts/src/state-vector.ts`, re-exported from `constants.ts` and `index.ts`) and opt-in `LIVE_DELTA_CAPABILITY` + `item-delta` event schema to `packages/shared-contracts/src/client-channel.ts` & `web-constants.ts`; build `packages/shared-contracts` and verify with `node tools/check-boundaries.mjs` and `vitest`.

## 1. Track 1 — Foreground Recovery & 1-RTT State-Vector Sync (`perf-1-resume-transport`)
- [x] 1.1 Implement EWMA RTT tracking + Happy-Eyeballs parallel standby connect race in `StreamHeartbeat` / `StreamClient` / `Connection`, fix duplicate `online` and lock-screen clock-jump wakeups, cap single connect timeout at 4 s, and fix `local-web-access.ts` remote `/api/auth/status` leak.
- [x] 1.2 Add `packages/web-server/src/state-vector.ts`, attach `stateVector` to `$events` `ready` and native WS ping/pong + backpressure guard in `transport.ts`, pipeline `$events` + active `session/follow` resume in `remote-stream.ts` / `connection.ts`, skip HTTP reloads for unchanged revisions in `manager.ts` & `host-extensions-events.ts`, and queue unsent prompts locally during reconnect (preserving write idempotency).

## 2. Track 2 — Host Zero-Blocking Storage, Single-RPC Send & Direct Delta Emission (`perf-2-host-storage-delta`)
- [x] 2.1 Cache `.codex-global-state.sqlite` by `(mtimeMs, size)` + WAL with non-blocking refresh; cache `official-role-snapshots` in memory and `external_agent_session_imports.json` by `(mtimeMs, size)`; batch `MappingStore` `turn.completed` persistence into a single per-thread `fsync` queue.
- [x] 2.2 Eliminate `O(N²)` reasoning summary rescans in `codex-ui-projector.ts` / `reasoning-summary-parts.ts`, async-stat media probes, use chunk arrays in `native-client-items.ts`, remove redundant `isValidJsonValue` in `protocol-core/src/jsonl.ts`, fast-path in-process `SharedThreadOwner` / `SharedThreadBridge`, collapse idle official `native-queued-input` to 1 RPC, and emit opt-in `liveDeltaV1` offset-checked `item-delta` events without overflowing the 512-item invalidation ring.

## 3. Track 3 — Web-Server O(1) Delta Fast-Path, Storm Elimination & Peer SWR (`perf-3-web-server-streaming`)
- [x] 3.1 Consume `liveDeltaV1` `item-delta` events in `ch-realtime.ts` / `ch-thread-view.ts` with strict `offset` check + `/v1/snapshot` self-heal and 0 ms first-token / 16 ms micro-batch flush.
- [x] 3.2 Eliminate `ch-sessions.ts` streaming `loadUsage(force=true)` storm, per-100ms `api-session/status` broadcasts, double-pass `compactLogToolOutputs`, and redundant `prewarmImages` scans; remove redundant pre/post send RPCs (`thread/inspect`, blocking `view()`, remote pre/post `read()`); serve `session/list` from synced memory catalog and add Peer `followPeer` SWR fast-path in `remote-sessions.ts`.

## 4. Track 4 — Relay v2 Standby Accept Pool & 60s E2EE Session Continuity (`perf-4-relay-v2-continuity`)
- [x] 4.1 Implement Go Relay `/v2/standby/{hostId}` pre-warmed standby pool (`pair.go`, `server.go`, `host.go`) and computer standby pool maintenance + `http.Agent({ keepAlive: true })` in `packages/web-server/src/remote-relay-v2/`.
- [x] 4.2 Implement 60 s E2EE session continuity (`0x04 ResumeHello` / `0x05 ResumeOk` / `0x06 ResumeReject` + HMAC verification + bounded 256 KiB replay ring) across `packages/web-server/src/remote-relay-v2/` and `services/relay-v2/web-shell/{crypto.js,mux.js,boot.js,sw.js}`, add foreground `MUX_PING` probe + `0 ms` first reconnect delay, rebuild `embedded/index.html`, and verify with `go test -race ./...` and `crypto.test.mjs`.

## 5. Track 5 — Frontend 60/120fps Micro-Actions & Local-First Tail Cache (`perf-5-frontend-60fps`)
- [x] 5.1 Split `InputBar` subscriptions to narrow atomic selectors, remove non-attachment `await nextPaint()`, and coalesce sync `localStorage` writes on send; decouple `retainedIds` from `sessions.list`, memoize `deriveThreadForest`, and narrow `SessionSummaryIsland` subscriptions.
- [x] 5.2 Replace `LIVE_STREAM_COALESCE_MS = 40ms` with single `rAF`, make collapsed `ReasoningRow` `O(1)` incremental, coalesce active stream chunks in-place in `assembler.ts`, fix `use-scroll-follow.ts` read-after-write reflow & cache scrollable ancestors in `use-chat-viewport.ts`, and add bounded (~16 MiB LRU) IndexedDB tail cache (`tail-cache.ts`) for Frame-0 session paint.

## 6. Integration, Real-Process & Real-Browser Benchmark Verification
- [x] 6.1 Merge all 5 tracks cleanly into `perf/chat-and-resume`, run full real-browser + real-host verification measuring foreground resume latency (half-open TCP & Relay v2 continuity), streaming latency & `web-server` CPU reduction, typing/hover/scroll fps, and capture/inspect sanitized desktop & mobile screenshots.
