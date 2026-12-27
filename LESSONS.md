# Lessons

Repository-specific invariants learned from real regressions and code reviews. Keep entries concrete, testable, and phrased as current rules. Remove an entry once enforced automatically by lint, schema, or CI.

## Compatibility & Contracts

- **Forward-compatible schemas for published clients**: When adding fields to persisted data or remote catalog entries read by older releases, check the last published tag (`git show <last-tag>:<path>`) and prefer `z.object(...)` over `z.strictObject(...)` unless strict rejection is explicitly required.
- **Guard non-semver version strings**: Version comparisons for extensions, catalogs, or releases must handle non-semver / malformed version strings safely instead of throwing or misclassifying upgrade state.
- **Verify hardcoded external artifact URLs and checksums live**: Before pinning release archive URLs or SHA-256 digests, fetch the live URL and verify the exact SHA-256 matches the published artifact.
- **Do not treat official `state_5.sqlite` `threads.project_id = NULL` as "no project"**: Legacy and CLI-created official Codex threads store `project_id = NULL` in `state_5.sqlite` (which has no separate `no_project` column) and resolve their workspace via `.codex-global-state.json` `thread-project-assignments` or `cwd` matching `project_roots`. Never drop `thread-project-assignments` or mark a thread as `projectless` solely because `thread/read` returns `projectId: null`.
- **Verify official Codex RPC response fields against the live schema**: Before relying on a field from `thread/start`, `thread/resume`, `thread/fork`, or other official Codex RPC replies, check its existence and nullability with `codex app-server generate-json-schema` (for example, `ThreadStartResponse` and `ThreadForkResponse` omit `collaborationMode`, and `ThreadResumeResponse.collaborationMode` is optional and nullable). Do not fabricate omitted fields in unit test mocks.
- **Register new Harness Adapter output events and fields in the Broker validator**: Whenever adding a new event type or field to `packages/harness-adapter`, update `eventKeys` and `harnessOutputSchema` in `packages/harness-broker/src/validation.ts` as well—in-process adapters such as Antigravity also run through `BrokeredHarnessAdapter` on managed/remote shared hosts and will throw `ZodError` otherwise.
- **Never spread raw broker replies into `rpcEnvelope(request, ...)`**: `rpcEnvelope` spreads the payload after `id: request.id`, so passing a raw `OfficialRequestBroker` response overwrites the client's JSON-RPC `id` with the internal broker ID and stalls Desktop requests. Extract explicit `{ result }` or `{ error }` fields instead.

## State & Lifecycle

- **Prune persisted references on entity deletion**: Deleting a session or Thread must remove its ID from persisted stores (such as workspace metadata), not only from in-memory caches or active registries.
- **Notify clients after slow on-demand snapshots**: When an on-demand snapshot/read path exceeds its synchronous wait window and falls back to cached or partial state, emit an asynchronous refresh notification once the read completes so Web clients do not stay stale.
- **Preserve `thread/start` metadata across `SharedThreadBridge({ delegateCreates: true })`**: Production Desktop delegates external Harness `thread/start` calls to the shared external Host; when rewriting `params` (such as stripping fields from a model carrier), preserve required fields like `roleSlug` on the forwarded request before `shared.route(request)` runs.

## Platform & Workflows

- **Keep macOS-only test helpers compilable on Linux/Windows**: Guard cross-platform test utilities with `#[cfg(any(target_os = "macos", test))]` (or platform-neutral fakes) so `cargo test` and `clippy` pass on all CI runners.
- **Preserve `push` triggers on release-gating CI jobs**: When tightening PR CI workflows, never drop `github.event_name == 'push'` guards on core `check` jobs that validate `main` and release tags.
- **Close SQLite handles before deleting test directories on Windows**: In test `finally` blocks, call `db.close()` before `stopFixture()` or `rmSync()` on any directory holding an open SQLite database, because Windows rejects deleting open SQLite files with `EBUSY`/`EPERM` even under `{ force: true }`.

## Performance & Memory

- **Never attach looping CSS animations directly to `<svg>` elements**: Chromium Blink keeps direct `<svg>` CSS animations on the main thread instead of promoting them to the GPU compositor. Wrap rotating or animated icons in an HTML `<span>` that drives `transform` or `opacity`, and reuse `StateDot` for generic circular loading indicators.
- **Keep looping animations pausable and smooth**: Gate every `infinite` CSS animation with `animation-play-state: var(--dsh-anim-play-state, running)` so unfocused and hidden windows drop to zero animation cost. Do not trade smoothness for low-FPS `steps(...)` cadence, and restrict non-compositor sweeps (such as `background-position` text shimmer) strictly to active running rows with inactive rows turned off.
- **Virtualize or chunk long conversations and large groups**: Never synchronously mount unbounded DOM trees for long read-only transcripts or large multi-member groups; use virtualization or chunked mounting while preserving `Cmd/Ctrl+F`, text selection, and scroll anchors.
- **Keep images and binary attachments out of resident JS/JSON memory**: Downsample list images under an explicit original-image lease and serve attachment binaries on demand over HTTP instead of keeping base64 or full buffers in long-lived frontend or JSON state.
- **Cap caches by byte budget, not only entry count**: Host Runtime, `mapping-store`, Web Server, and frontend derived caches must avoid unbounded `Map`/`Set` growth and enforce byte budgets (a single large thread can consume hundreds of megabytes), paired with cold eviction when windows hide or go idle.
- **Avoid busy-spin backpressure and unsafe hibernation handoffs**: Handle SSE/stream backpressure with drain listeners or bounded backoff timers rather than `setImmediate` loops; guard hibernation handoff and wake recovery with deduplication and disconnect retention, and block hibernation during active voice or recording states.
- **Profile on a real build before optimizing**: Capture real `RecalcStyle`, CPU, and macOS `footprint`/RSS measurements to verify the bottleneck before changing code, rather than guessing and regressing user-visible smoothness.
