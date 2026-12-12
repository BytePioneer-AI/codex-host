# Renderer Agent Binding Probe

This controlled probe validates the version-locked `Codex / Pi` Agent binding in a real Codex Desktop Renderer. It can also expose `Claude Code` as an internal development-only third Agent when both the Host and Renderer gates are explicitly enabled.

The durable routing result and contract are recorded in
`openspec/specs/versioned-renderer-agent-routing/spec.md`, with the originating design and
completed tasks under
`openspec/changes/archive/2026-07-28-implement-versioned-renderer-agent-routing/`.

## Scope

The runner:

- starts or attaches to Codex Desktop through loopback CDP and the Electron main-process Inspector;
- locates the populated primary Renderer through Electron `webContents`, excluding the avatar overlay;
- installs the version-locked main-process title policy;
- reloads the Renderer so its AppHost metadata service is associated with the owning `webContents`;
- confirms that ownership and writes a non-sensitive title-policy readiness marker into the Renderer;
- installs a narrow Renderer bridge that routes current Thread starts and clears owned prewarms through the Desktop lifecycle manager;
- injects the browser-safe Renderer Agent selector and Model-state Adapter;
- installs a tooling-only observer for sanitized submission, switch, and structural diagnostics;
- records the minimal production binding status separately from tooling observations and title-policy counters.

The optional observed Host additionally records schema v2 route evidence:

```text
thread/start → carrier + selected Harness + anonymous create ordinal + purpose
turn/start   → matched ordinal + selected Harness + purpose
```

The probe does not persist Prompt text, input values, Transcript, full DOM, Model values, request IDs, Thread IDs, RPC payloads, URL query/hash values, or screenshots. Reports and logs are written under ignored `.codexhost/` directories.

## Current Result

The public DOM/preload surface still has no stable Agent-to-create binding. The supported build instead uses three version-locked structural policies:

1. The Renderer Adapter uniquely locates a new-Thread draft Composer's optimistic Model atom and writes the internal `codexhost/pi-native` transport token only for external Thread creation. Existing conversation targets never write that atom.
2. The draft prewarm policy recovers the owned current request bridge through CDP, routes `thread/start` and `prewarmThreadStart`, and exposes `prewarmedThreadManager.discardAllPrewarmedThreads()` as a no-argument Renderer clear operation.
3. The main-process title policy locates `ThreadMetadataGenerationService.generateTitle`; Pi uses the Desktop's local fallback instead of creating an official Codex ephemeral title Thread.

A draft remains switchable while the user edits it. Each Agent change applies the target optimistic Model state and then clears the stale prewarm; Send is disabled until clearing settles. Click, non-composing Enter, or form submission synchronously reapplies and locks the final Agent. Composer replacement uses an opaque React Model target identity: the same target or a locked `default → conversation` creation transition transfers state, while an unsubmitted `default → conversation` transition resolves immutable ownership through the Host before submission. A `conversation A → conversation B` transition invalidates A, resolves B through Host ownership, and never transfers or writes native Model state. Existing external Turns route by immutable Thread ownership and use fixed Host controls for configuration. A new task starts with the most recently submitted Agent, and revisiting a known conversation in the same Renderer process restores its final Agent and locked phase.

The final controlled Gates proved:

```text
Codex → Pi      → stale official create unconsumed; final Pi create matched
Pi → Codex      → stale Pi create deleted locally; final official create matched
Pi → Codex → Pi → repeated stale Pi deletion; final Pi create matched
Pi lazy start   → no Pi process for any unconsumed prewarm
Pi title        → official generation skipped; fallback name updated locally
Codex title     → official ephemeral create and Turn preserved
New task        → codex / draft
Submission      → final Agent locked across default → conversation replacement
Persistence     → codexhost/pi-native absent from Codex configuration
```

Structure mismatch, ambiguous Composer association, missing title ownership, or unsupported assets fail closed. Renderer inspection has a bounded timeout across reloads, and Probe injection waits for metadata-service ownership before marking the primary Renderer ready.

## Run

Build the workspace, then attach to existing loopback endpoints:

```text
npm run probe:renderer-binding -- --endpoint http://127.0.0.1:9222 --inspector-endpoint http://127.0.0.1:9223
```

To start a controlled Desktop instance, also pass an absolute `--desktop` executable path. Use `--until-submissions <count>` for a run that completes after a fixed number of sanitized observations.

Claude Code is part of the default three-Agent list and the Host composition registers its Adapter without a development switch. The Adapter still requires a user-installed and authenticated Claude Code executable; missing installation or authentication fails closed without routing to another Harness.

```text
npm run probe:renderer-binding -- \
  --desktop <absolute-desktop-executable>
```

The runner installs the title policy, reloads the Renderer, verifies metadata-service ownership, installs the narrow draft prewarm policy, marks the Renderer ready, and only then injects the Renderer binding and its tooling-only observer. The schema v2 local report stores production state under `status` and Gate-only observations, switch counters, and structural diagnostics under `observer`.

## Local media path contract

For a read-only check of an **already running** Desktop, build `desktop-control` and run the separate tooling entry:

```text
npx tsc -b packages/desktop-control
node tools/renderer-binding/media-path-probe.mjs --endpoint http://127.0.0.1:9222
```

Unlike the controlled binding runner above, this entry does not reload, install policies, mount UI, read media files, or submit a Turn. CDP supplies the loaded module sources; semantic structure and import/export edges must identify a unique native image token renderer, local path normalizer, and media-loading consumer. Minified function names and hashed asset names are not contracts. Only functions from an already loaded, same-origin module are invoked.

The check passes synthetic absolute paths through the real token renderer and then the same native normalizer used by media loading. Cases include literal `%`, `%41`, `%25`, `%2F`, `%5C`, encoded Chinese, spaces, `#` / `?`, and a Windows drive path. It checks both the intermediate source and the final path, rather than assuming two calls to a locally implemented decoder. Adapter tests separately cover resolving relative paths and converting `file:` URLs before escaping the filesystem path.

Output is bounded JSON: `pass` with case counts, `mismatch` when native semantics differ, or `unverified` when source structure, exports, or the Renderer cannot be verified. `mismatch` exits nonzero. No native source, user paths, prompts, or transcript is persisted. Record the Desktop version/build with the result using the normal Desktop audit; a successful normalization check is not proof of pixel rendering, Windows filesystem behavior, or SSH media transport.

## Native Thread unread extension API

After building `shared-contracts` and `desktop-control`, verify an already running Desktop with:

```text
node tools/renderer-binding/thread-unread-probe.mjs --endpoint http://127.0.0.1:9222
```

This read-only probe runs the current `threads.watchUnread` implementation against the native app scope and checks its snapshot against Desktop's sidebar unread reader. It also verifies discovery of the read-only Desktop app badge bindings (`messageBus`, `sidebarKeys`, `automationUnread`, `productMode`, `workVisibility`, and the committed mounted badge count). It covers mounted local rows and saved native unread markers, including markers whose Threads have no mounted row, and stops its subscriptions before returning. It neither changes read markers nor opens Threads, mounts UI, installs policies, reloads Desktop, or submits Turns. Only aggregate requested, unmounted, unread, mismatch, and badge-binding readiness fields leave the Renderer. `unverified` and `mismatch` exit nonzero. A pass verifies discovery and current native values; read/unread transitions, identity changes and disposal races are covered separately by focused tests.
