# Design

## Context

See `proposal.md` for motivation and measured baseline (`~3.35 MB gz` cold transfer, `~26s` trans-Pacific self-hosted Relay v2 cold load). This design pins down the cross-package contracts, build architecture, and conflict-free parallel execution boundaries across `packages/shared-contracts`, `apps/web-ui`, `packages/web-server`, and `services/relay-v2`.

## Decisions

### 1. Unified Static Compilation of Built-in Plugins (`apps/web-ui`)
- **Contract**: All 43 built-in client plugins listed in `BUILTIN_CLIENT_PLUGIN_IDS` (`apps/web-ui/packages/client/web/src/boot-client.ts`) are imported directly into the `apps/web` Vite/Rolldown ESM graph instead of being individually built into standalone CJS `lib/client.js` files and concatenated via `/plugins/??...`.
- **Cordis preservation**: Each built-in plugin keeps its `apply(ctx)` entry and package directory untouched; only the registration/boot glue switches from runtime CJS evaluation to static/dynamic ESM imports.
- **Tiered loading split**:
  - **Tier 0 (Eager critical path, target `<= 220 KB` br11 / `<= 260 KB` gz)**: App shell, layout, theme CSS, active locale only, lightweight RPC/connection, session/workspace list, left sidebar, active conversation view (including deduplicated Lexical), core icons.
  - **Tier 2 (On-demand `import()` / `React.lazy`)**:
    - Heavy `ui-codexhost` pages: `GroupChat`, `RemotePeers` / `ConnectDevices` / `SyncMesh`, `Extensions`, `Roles & Avatars`, `Voice & Screenshot`, `HostSettings` / `ImportPage` / `UsageDock` (following the existing `LazyGitBody` pattern).
    - 12 initially closed right-sidebar / settings / utility plugins: `sidebar-right`, `sidebar-files`, `workspace-files`, `sidebar-documentpreview`, `sidebar-terminal`, `terminal-controller`, `sidebar-browser`, `settings`, `settings-general`, `ui-shortcuts`, `directory-picker-browse`, plus production removal of `client-hmr`.
    - Heavy renderers & workers: `katex` (deduplicated via `overrides` + `.woff2`-only fonts), `shiki` + `oniguruma-to-es` + all grammars via existing `onGrammarLoaded` hook, `mermaid`, externalized `pdf.worker.mjs`, `lodash-es`/native replacement in `client.excel.js`.
    - Non-active language packs (`zh` / `en` split into separate dynamic chunks).
- **External third-party extension compatibility**:
  - `window.__ModuleLoader__` and `getStaticModules()` remain intact in `apps/web-ui/packages/client/web/`, lazy-initialized only when `external` plugins are present (or when `extensions=on` discovers installed third-party plugins).
  - Shared singletons (`react`, `react-dom`, `cordis`, etc.) are bridged from the unified Vite runtime so external CJS plugins share identical module instances.
  - `packages/web-server/src/plugins.ts` retains `/plugins/events` and `/plugins/<external-id>/...` serving for external extensions; built-in plugins no longer need `/plugins/??...` in production (dev mode uses Vite ESM HMR cleanly).

### 2. Tree-Shakeable `packages/shared-contracts`
- Add `"sideEffects": false` to `packages/shared-contracts/package.json`.
- Expose clean subpath exports (e.g., `@codexhost/shared-contracts/constants`, `@codexhost/shared-contracts/annotations`, `@codexhost/shared-contracts/mentions`, `@codexhost/shared-contracts/roles`, `@codexhost/shared-contracts/schemas`) alongside the existing root export (`"."`) so all existing callers remain 100% compatible while consumers importing pure constants/helpers drop Zod from their chunk graph.
- Remove unused legacy DSH business domains from `apps/web-ui/packages/api/remotes/src/client/index.ts` after verifying zero references across `apps/` and `packages/`.

### 3. Build-Time Pre-Compression & SRI Manifest (`apps/web-ui` + `packages/web-server`)
- During `apps/web-ui` production build:
  - Emit SHA-256 SRI `integrity="sha256-..."` attributes on `<script>` and `<link rel="stylesheet"|"modulepreload">` tags in `dist/index.html`, plus a compact `dist/asset-integrity.json` map (`{ "/assets/<file>": "sha256-<base64>" }`) embedded/served for dynamic chunk SRI lookup.
  - Pre-compress compressible `dist/` assets (`.js`, `.css`, `.html`, `.svg`, `.json`, `.webmanifest`, `.mjs`) into sibling `.br` (quality 11) and `.gz` (level 9) files on disk.
- In `packages/web-server/src/static-response.ts` and `compression.ts`:
  - Check for pre-compressed `.br` / `.gz` sibling assets first (zero runtime CPU, 0ms compression TTFB).
  - Raise `MAX_CACHED_UNCOMPRESSED_BYTES` in `compression.ts` from `512 KiB` to `4 MiB` (with total cache cap `16 MiB`) so dynamic fallback compression never repeatedly re-compresses large bundles.

### 4. Relay v2 Single-Document Shell, Streaming Tunnel, CAS & SRI (`services/relay-v2`)
- **Single-document inline shell**: Add a small zero-dependency build script (`services/relay-v2/web-shell/build-inline.mjs` or Go embed target) that compiles `index.html` + `styles.css` + `crypto.js` + `mux.js` + `boot.js` into a single minified/inlined `index.html` (keeping readable source files for tests and editing) while keeping `sw.js` as a standalone Service Worker script. Target inlined `index.html` size: `<= 25 KB` gzipped (1 RTT instead of 4).
- **Zero-wait `cdnBaseUrl` discovery**: Include optional `cdnBaseUrl?: string` on the Go Relay's `PairedMessage` (`{"type":"paired","cdnBaseUrl":"..."}`) in `services/relay-v2/internal/relay/protocol.go` & `pair.go` (backward-compatible additive JSON field). `boot.js` reads `cdnBaseUrl` directly from `paired` without blocking on a serial `/v2/info` fetch (keeping `/v2/info` endpoint intact for external discovery).
- **Transport throughput**:
  - Increase Go `websocket.Upgrader` `ReadBufferSize` and `WriteBufferSize` from `4096` to `65536` in `services/relay-v2/internal/relay/server.go`.
  - In `services/relay-v2/web-shell/mux.js`, assign/validate monotonic `seq` immediately in `ws.onmessage`, dispatch `crypto.subtle.decrypt` concurrently, and preserve frame delivery order by awaiting decryption promises in order on `_recvChain`.
  - In `boot.js` & `sw.js`, stream responses larger than `32 KiB` (or streaming content types) incrementally over `RES_STREAM_HEAD/CHUNK/END` → `ReadableStream` → `DecompressionStream("gzip")` when gzipped, eliminating duplicate full-buffer copies.
- **Content-Addressed Storage (CAS) + SRI Verification**:
  - Replace version-named caches (`codexhost-v2-assets-<appVersion>`) in `sw.js` with a single `codexhost-v2-cas-v1` cache keyed by full hashed asset path with bounded LRU eviction (`<= 200` entries).
  - `boot.js` passes the tunnel-authenticated `assetIntegrity` map (parsed from `<index.html>` or `/__codexhost_asset_integrity__` fetched over E2EE) to `sw.js` in `BIND_TUNNEL`.
  - For hashed `/assets/*` requests:
    1. Check `codexhost-v2-cas-v1` cache first.
    2. If `cdnBaseUrl` (or same-origin static mirror on the Go relay) is available AND an expected `sha256-...` SRI digest exists for that path, fetch directly over HTTPS/HTTP2, compute `crypto.subtle.digest("SHA-256", bytes)`, and accept **only** on exact match (otherwise discard immediately and log a warning).
    3. On miss, 404, network error, or SRI mismatch, fall back transparently to the E2EE tunnel and cache the authentic response in `codexhost-v2-cas-v1`.

## Risks / Trade-offs

- **[CSS cascade changes when 183 runtime `<style>` tags merge into static CSS]** → Verify light/dark desktop and 390px mobile screenshots via `codexhost-isolated-testing` across main conversation, right sidebar, settings, group chat, and remote peers panels; fix any selector-order regressions explicitly.
- **[External third-party Web UI extensions failing to resolve shared modules after static unification]** → Keep an automated integration test installing a fixture external plugin and asserting clean load, shared React/Cordis singleton identity, and failure isolation.
- **[Dev-mode hot reload (`--dev-web-ui`) workflow disruption]** → Keep `apps/web` Vite dev server / HMR clean for development while production builds strip `client-hmr` and emit pre-compressed `.br`/`.gz` + SRI.
- **[SRI map stale or absent in dev builds]** → When `asset-integrity.json` is absent or lacks an entry (e.g., dev builds), `sw.js` skips direct static fetch and goes straight to the E2EE tunnel—fail-safe by default.

## Parallel Execution Ownership Matrix (3 Conflict-Free AGY Workers)

To execute the entire change in one phase without merge conflicts or context exhaustion, work is partitioned into 3 strictly disjoint tracks coordinated by the Lead agent:

- **Track A (Reuse existing AGY research session)** — *Unified Vite Compilation, Core Slimming & Lazy Splitting*:
  - Owns: `apps/web-ui/apps/web/`, `apps/web-ui/scripts/`, `apps/web-ui/package.json`, `apps/web-ui/packages/client/web/`, `apps/web-ui/packages/client/ui-primitives/`, `apps/web-ui/packages/api/remotes/`, secondary sidebar/settings/locale entry splits, `client-hmr` exclusion, PDF/Excel worker cleanup, build-time `.br`/`.gz` + SRI generation.
- **Track B (New AGY session)** — *Shared Contracts Subpaths & `ui-codexhost` Lazy Pages*:
  - Owns: `packages/shared-contracts/` (`sideEffects: false`, pure constant/helper subpath exports) and `apps/web-ui/packages/client/ui-codexhost/` (`GroupChat`, `RemotePeers`/`ConnectDevices`, `Extensions`, `Roles`, `Voice`/`Screenshot`, `HostSettings`/`ImportPage` converted to `React.lazy` following `LazyGitBody`).
- **Track C (New AGY session)** — *Web Server Pre-Compression & Relay v2 High-Throughput Transport / CAS / SRI*:
  - Owns: `packages/web-server/src/compression.ts`, `static-response.ts`, `web-assets.ts`, `plugins.ts` (pre-compressed `.br`/`.gz` serving + 4 MiB cache cap + external-only plugin compatibility) and `services/relay-v2/` (Go 64 KB WS buffers, `paired.cdnBaseUrl`, inlined `web-shell`, `mux.js` parallel decryption, `boot.js`/`sw.js` streaming + CAS + SRI verification with E2EE fallback).
