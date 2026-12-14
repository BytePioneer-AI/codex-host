# Proposal

## Why

External Agent Harnesses currently require users to leave Codex Desktop or Standalone Web and run native CLI login commands in a separate terminal, and single-account Harnesses offer no way to switch between multiple Accounts without manually logging out and re-authenticating or editing native credential files. Providing unified in-app authentication and non-proxy Account switching directly inside `codexhost` removes terminal friction across both Desktop and remote Web while preserving native provider protocols and user configurations.

## What Changes

- Define a public, browser-safe Harness authentication and Account slot contract (`codexhost/harness/auth/*`) in `shared-contracts` and an optional `HarnessAdapter.auth` capability in `harness-adapter`.
- Route `codexhost/harness/auth/*` through `host-runtime` (and `harness-broker` where macOS remote Aqua sessions require Keychain access) without introducing a reverse proxy or central model gateway.
- Add a shared local Account slot store for single-account Harnesses (save active native credential before switch, atomically restore target slot credential, clear Adapter caches, keep user MCP/Skills/history intact).
- Support five native interaction primitives across Desktop and Standalone Web: `device-code`, `browser-oauth` (loopback or remote callback URL / manual code), `qr-image`, `secret-form`, and `external-app-handoff`.
- Distinguish multi-account-coexistence Harnesses (add/remove Accounts without global switching) from single-account Harnesses (login, logout, and slot switching).
- Add unified in-app login and Account switching surfaces in Settings → Connections (`connections-page`) and Settings → Accounts (`accounts-page`), converging the existing Hermes standalone login card into the shared contract.
- Keep official Codex Account management unchanged (`codex-multi-account-removal` remains intact).

## Decisions

- **Direct native auth + local Account switching (no reverse proxy)**: Rejected bundling external proxy/gateway binaries (e.g., `magpie` / `CLIProxyAPI`) to avoid ~100 MB runtime overhead, local port/config collisions, and provider ToS risks. Traffic stays direct to each Harness's official endpoint.
- **Native coexistence vs. single-account slots**: Harnesses that natively support concurrent Accounts/Providers (`opencode`, `hermes`, `pi`) expose add/remove without artificial global switching; single-account Harnesses (`claude-code`, `antigravity`, `kimi-code`, `grok`, `cursor-cli`, etc.) use atomic credential-only slot swapping (or per-process env injection) so MCP, Skills, and session history are never lost on switch.
- **Save-before-switch & active-only live quota**: Switching saves the current active native credential back into its slot first (preserving refreshed OAuth refresh tokens) and queries live quota only for the active Account (inactive slots show cached snapshots) to prevent background refresh collisions.
- **Secret isolation**: Inactive slot credentials stay strictly local to the Host (OS Keychain or `0700`/`0600` host-local slot storage); secrets never enter browser state, logs, diagnostics, CLI `argv`, or SSH cross-host sync.
- **Honest boundaries for desktop-bound Harnesses**: `workbuddy`, `workbuddy-cn`, and `zcode` use `external-app-handoff` (open native app + re-inspect) rather than bypassing native encryption.

## Capabilities

### New Capabilities

- `harness-authentication`: Unified in-app native login, logout, and non-proxy Account slot switching across external Agent Harnesses in Desktop and Standalone Web.

### Modified Capabilities

<!-- Existing capabilities remain unchanged; official Codex multi-account removal and read-only quota projection rules stay intact. -->

## Impact

- `packages/shared-contracts`: New `harness-auth` schemas, RPC constants, and allowlist entries (`client-channel`, `console`, timeouts).
- `packages/harness-adapter`: Optional `HarnessAuthCapability` contract and shared Account slot helper abstractions.
- `packages/host-runtime` & `packages/harness-broker`: Generic `codexhost/harness/auth/*` RPC routing, single-flight lifecycle guards, and macOS Aqua Broker forwarding.
- `packages/adapters/*`: Phased adoption starting with Phase 1 Harnesses (`kimi-code`, `grok`, `doubao`, `opencode`, `hermes`, `pi`, `claude-code`, `antigravity`), followed by remaining adapters.
- `packages/renderer-extension`: Shared in-app authentication and Account slot UI mounted in Connections and Accounts settings pages.
