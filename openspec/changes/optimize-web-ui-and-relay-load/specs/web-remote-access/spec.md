# Spec Delta

## ADDED Requirements

### Requirement: Pre-Compressed Static Asset Delivery
The Web server SHALL serve build-time pre-compressed Brotli and gzip static assets when accepted by the client without re-compressing immutable large bundles per request, and MUST cache dynamic compression results for large responses without artificially skipping main application bundles.

#### Scenario: Client requests a static asset accepting Brotli
- **WHEN** a browser or proxy requests a built static asset with `Accept-Encoding: br, gzip`
- **THEN** the Web server serves the pre-compressed `.br` payload directly with `Content-Encoding: br` and `Vary: Accept-Encoding`

#### Scenario: Client requests a static asset accepting gzip only
- **WHEN** a tunnel client requests a built static asset with `Accept-Encoding: gzip`
- **THEN** the Web server serves the pre-compressed `.gz` payload directly with `Content-Encoding: gzip`

### Requirement: Content-Addressed Caching Across Updates
The Relay v2 browser entry shell SHALL cache content-hashed static Web UI assets in a content-addressed store with bounded eviction rather than purging all cached assets on every application version change.

#### Scenario: Minor application update with unchanged vendor chunks
- **WHEN** the host upgrades to a new version where only a subset of hashed asset chunks changed
- **THEN** unchanged hashed chunks are served directly from browser cache and only newly hashed chunks are fetched over the network

#### Scenario: Switching between multiple hosts running compatible builds
- **WHEN** the user switches between two computers sharing identical hashed asset chunks
- **THEN** shared chunks hit the local content-addressed cache with zero redundant transfer

### Requirement: Integrity-Verified Static Direct Loading with Tunnel Fallback
When the Web shell HTML served over the end-to-end encrypted tunnel includes SHA-256 Subresource Integrity metadata for static assets, the Relay v2 entry shell SHALL attempt direct HTTP loading from a configured static origin or CDN and MUST reject tampered assets and transparently fall back to the end-to-end encrypted tunnel on mismatch, unavailability, or 404.

#### Scenario: Direct static asset matches integrity hash
- **WHEN** a hashed asset is available from the configured CDN or same-origin relay static directory and matches the expected SHA-256 integrity hash
- **THEN** the browser loads and caches the asset directly without consuming the host computer's uplink bandwidth

#### Scenario: Direct static asset is missing or tampered
- **WHEN** the direct static source returns 404, times out, or returns bytes whose SHA-256 digest does not match the hash delivered over the encrypted tunnel
- **THEN** the entry shell discards the direct response and fetches the authentic asset over the end-to-end encrypted tunnel without exposing a broken UI

### Requirement: Single-Round-Trip Relay Entry Shell and Streaming Asset Tunnel
The Relay v2 entry shell SHALL inline its bootstrap script and styles into a single compressed entry document, obtain static CDN discovery metadata during relay pairing without blocking on an extra serial info round-trip, and stream large tunneled responses incrementally into the browser without buffering entire bundles into duplicate copies.

#### Scenario: Cold open of the Relay v2 entry URL
- **WHEN** a remote browser opens a Relay v2 pairing link
- **THEN** the entry HTML delivers the bootstrap logic and styles in a single compressed response, starts connecting immediately, and receives optional CDN metadata on the pairing control message without waiting on a separate blocking info request

#### Scenario: Large static bundle served over the encrypted tunnel fallback
- **WHEN** a large static script or stylesheet falls back to the encrypted tunnel
- **THEN** encrypted frames are decrypted concurrently in arrival order and streamed incrementally through the Service Worker so parsing begins without waiting for full double-buffered assembly
