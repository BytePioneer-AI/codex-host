# Spec Delta: Foreground Resume and Streaming Performance

## ADDED Requirements

### Requirement: Adaptive Foreground Connection Recovery
The browser WebSocket gateway MUST detect half-open connections after background sleep or network switches using RTT-adaptive timeouts and parallel standby connection racing rather than waiting for fixed 6-second or 35-second heartbeat timeouts.

#### Scenario: Half-open TCP after background sleep recovers via standby race
- **WHEN** the page returns to the foreground after being hidden for more than 10 seconds and the existing WebSocket does not answer a `ping` within `clamp(1.5 * ewmaRtt, 250ms, 600ms)`
- **THEN** the gateway MUST initiate a parallel standby WebSocket connection while awaiting the existing socket's adaptive timeout (`clamp(3 * ewmaRtt, 600ms, 1500ms)`)
- **AND** whichever socket becomes healthy first MUST win atomically while the losing socket is closed cleanly.

#### Scenario: Repeated online events and lock-screen wakeups trigger probing
- **WHEN** the browser emits an `online` event, `pageshow`, `resume`, or a wall-clock jump exceeding 20 seconds while the connection state is `open`
- **THEN** the gateway MUST trigger an immediate liveness probe instead of ignoring the event.

### Requirement: State-Vector Reconnect Deduplication and 1-RTT Pipeline
The `/api/remote.mux` transport MUST pipeline initial `$events` and active `session/follow` subscriptions and advertise a monotonic `StateVector` so unchanged client subsystems issue zero redundant HTTP reloads on reconnect.

#### Scenario: Unchanged subsystems perform zero HTTP reloads on reconnect
- **WHEN** a client reconnects to `/api/remote.mux` and receives a `$events` `ready` frame whose `stateVector` revisions match the client's previously observed revisions for `catalogRev`, `settingsRev`, `modelsRev`, `extensionsRev`, `groupsRev`, and `permissionsRev`
- **THEN** those unchanged subsystems MUST issue zero redundant HTTP reload RPCs and preserve their mounted UI state without flicker.

#### Scenario: Older server without stateVector degrades cleanly
- **WHEN** a client receives a `$events` `ready` frame without a `stateVector` field
- **THEN** the client MUST fall back to refreshing subscribed collections using the legacy reconnect path.

### Requirement: Offset-Checked Streaming Delta Fast-Path
When a client subscribes with `liveDeltaV1=1`, `web-server` MUST project Host `item-delta` events directly into active session views in `O(1)` time without triggering per-tick `/v1/snapshot` round-trips or `loadUsage(force=true)` storms, while self-healing via `/v1/snapshot` on any offset mismatch.

#### Scenario: Matching offset appends directly with bounded micro-batching
- **WHEN** `ChThreadView` receives an `item-delta` event whose `offset` equals the local item text length
- **THEN** it MUST append the delta directly without issuing `/v1/snapshot`, flush the first token immediately (0 ms), and coalesce rapid subsequent text deltas within a 16 ms window.

#### Scenario: Mismatched offset triggers authoritative snapshot reconciliation
- **WHEN** `ChThreadView` receives an `item-delta` whose `offset` does not match the local item text length or whose item/turn is missing
- **THEN** it MUST discard the mismatched delta and schedule an authoritative `/v1/snapshot` reconciliation so rendered text remains exact.

### Requirement: Micro-Action Render Isolation and Local-First Tail Cache
Browser UI interactions (typing, sidebar hover/selection, streaming reasoning rows, scrolling, and session switching) MUST avoid full-tree re-renders and forced synchronous layout reflows, and MUST render recently visited sessions from a bounded local cache on Frame 0.

#### Scenario: Typing and sidebar hover do not re-render unrelated trees
- **WHEN** the user types into the composer or hovers across sidebar rows
- **THEN** `InputBar` MUST subscribe only to narrow atomic slices rather than the full `InputState`, and hovering/retaining a session MUST NOT replace the `sessions.list` array reference or re-render unaffected sidebar rows.

#### Scenario: Collapsed reasoning rows avoid quadratic scanning
- **WHEN** a reasoning block is collapsed during active streaming
- **THEN** its preview MUST update incrementally in `O(1)` per chunk rather than re-scanning the entire accumulated reasoning string with regular expressions on every frame.
