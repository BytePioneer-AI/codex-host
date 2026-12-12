# Proposal

## Why

Real-world remote Web visits over self-hosted Relay v2 take ~26 seconds on cold load because the browser must fetch ~3.35 MB gzipped (~14.7 MB raw) of JavaScript and CSS before first paint: 43 built-in client plugins are bundled independently into a single 2.76 MB gzipped combo script with massive duplication (12 copies of schema validation, 10 copies of shared contracts, 2 copies of KaTeX, synchronous Shiki, and 183 runtime `<style>` injections), while Relay v2's web shell and server compression lack pre-compression, content-addressed caching, streaming asset delivery, and integrity-verified direct static loading.

This change delivers a single-phase, end-to-end overhaul of Web UI bundling, progressive loading, HTTP compression, and Relay v2 transport efficiency to shrink first-paint wire transfer by ~15–20× (~180–220 KB) and cut remote cold load from ~26s to ~1.5–2s over pure E2EE tunnels (and ~0.5s with integrity-verified static direct loading), with zero feature loss and full compatibility for third-party Web UI extensions.

## What Changes

- **Unified static compilation & progressive loading for built-in Web UI (`apps/web-ui`)**:
  - Compile the 43 built-in client plugins into the unified Web application module graph while preserving Cordis plugin boundaries and retaining the dynamic runtime module loader exclusively for external third-party extensions.
  - Eliminate duplicate and non-critical first-paint payloads: deduplicate and lazy-load math rendering (KaTeX) and syntax highlighting (Shiki), remove legacy `.ttf`/`.woff` math fonts, remove unused legacy remote API domains, drop `bowser`, split heavy secondary pages (`GroupChat`, `RemotePeers`, `Extensions`, `Roles`, `Voice`, right-sidebar panels, settings) into on-demand chunks, split locales by active language, exclude HMR from production builds, and externalize heavy document workers (`pdf.worker`, Excel chunk cleanup).
- **Tree-shakeable shared contracts (`packages/shared-contracts`)**:
  - Mark `packages/shared-contracts` side-effect-free and expose pure constant/utility subpaths alongside full schema exports (100% backward compatible with the root barrel export).
- **Pre-compressed static delivery & cache lift (`packages/web-server`)**:
  - Pre-compress production static assets (`.br` and `.gz`) at build time, remove the 512 KB in-memory compression cache ceiling that forced re-compression of large bundles, and emit SHA-256 Subresource Integrity (SRI) hashes for static assets in the Web shell HTML.
- **High-throughput Relay v2 shell & transport (`services/relay-v2`)**:
  - Inline the Relay v2 entry shell into a single compressed document, carry `cdnBaseUrl` in the `paired` handshake frame to eliminate the serial `/v2/info` wait, enlarge Go WebSocket read/write buffers from 4 KB to 64 KB, enable parallel frame decryption in the browser mux, stream large asset responses through the Service Worker, replace version-wide cache purges with content-addressed storage (CAS), and support SRI-verified static direct loading with automatic E2EE tunnel fallback.

## Decisions

1. **Unify built-in plugins at build time; keep dynamic loader for external extensions**: Built-in plugins ship atomically with CodexHost and are never hot-swapped in production; keeping `window.__ModuleLoader__` lazy-initialized for third-party extensions preserves 100% extension compatibility while unlocking whole-program deduplication and static CSS extraction.
2. **Keep React and Lexical intact**: React (~44 KB) and deduplicated Lexical (~70 KB) are not the bottleneck; swapping React for Preact or swapping a native `<textarea>` into Lexical mid-IME risks subtle compatibility and input-loss bugs.
3. **Keep schema validation; eliminate duplication**: Merging 12 duplicate schema validator copies into 1 shared chunk (~25 KB) solves the size problem without weakening runtime boundary checks.
4. **No WASM Brotli decoder in the web shell & no intrusive 0-RTT business-data push**: Direct/CDN static loads use native HTTP/2 Brotli, while post-optimization E2EE tunnel payloads (~180–220 KB) use zero-dependency native `DecompressionStream("gzip")`. Business RPC hydration stays cleanly decoupled from the transport handshake.
5. **Single-phase delivery via 3 conflict-free parallel tracks**: Execute all 12 approved optimizations in one unified change partitioned by strict file-ownership boundaries so modules integrate cleanly without merge churn.

## Capabilities

### New Capabilities
- `web-ui-progressive-delivery`: Defines first-paint payload budgets, on-demand chunk loading for secondary features and locales, external extension compatibility, pre-compressed static serving, and content-addressed integrity-verified asset caching.

### Modified Capabilities
- `web-remote-access`: Extends remote Web asset delivery with build-time pre-compressed `.br`/`.gz` serving, SRI-verified direct static loading with transparent E2EE fallback, streaming large-asset responses, and CAS caching across version updates.

## Impact

- `packages/shared-contracts/`: `package.json` (`sideEffects: false`, subpath exports) and barrel split.
- `apps/web-ui/`: `apps/web/vite.config.ts`, `scripts/build.ts`, `packages/client/web/` (`boot.ts`, `boot-client.ts`, `seed.ts`, `platform.ts`), `packages/client/ui-primitives/`, `packages/client/ui-codexhost/`, `packages/api/remotes/`, locale & secondary plugin entry points, document preview worker splits.
- `packages/web-server/`: `src/compression.ts`, `src/static-response.ts`, `src/plugins.ts`, `src/web-assets.ts`.
- `services/relay-v2/`: `internal/relay/server.go`, `internal/relay/protocol.go`, `internal/relay/pair.go`, `web-shell/` (`index.html`, `boot.js`, `mux.js`, `sw.js`, build/inline script).
