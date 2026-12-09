# Design

## Context

This change introduces unified in-app native authentication and non-proxy Account slot switching across external Agent Harnesses (Desktop + Standalone Web + macOS remote Aqua Broker). Motivation and high-level decisions are recorded in [proposal.md](proposal.md).

Key codebase constraints verified before coding:
- `shared-contracts` must remain browser-safe and zero-dependency on other workspace packages.
- `host-runtime` loads Adapters dynamically through `HarnessAdapter` public contracts; it must not import concrete `@codexhost/adapter-*` packages.
- `harness-broker` enforces `HARNESS_BROKER_REQUEST_TIMEOUT_MS = 15_000` and serializes requests on `state.queue`, so interactive login must use short non-blocking state-machine RPCs (`loginStart` → `loginStatus` / `loginSubmit` / `loginCancel`) rather than a single long-blocking RPC.
- `HarnessAvailabilityCache` (12h TTL) and `HarnessAccountInspectionCache` (15s TTL) currently lack public `invalidate(harnessId)`, which causes stale UI after auth mutations unless wired through a unified `notifyHarnessAuthChanged(harnessId)` path.

## Decisions

### 1. Public RPC & Contract Surface (`codexhost/harness/auth/*`)

Add a single discriminated RPC method `codexhost/harness/auth` (plus optional `codexhost/harness/auth/list` or per-harness `status`) routed by `harnessId` to `adapter.auth`:
- Actions:
  - `status` (`{ harnessId, refresh?: boolean }`): returns `{ harnessId, mode: "coexistence" | "single-slot" | "external-app", authenticated, activeAccountId?, accounts: HarnessAuthAccount[], methods: HarnessAuthMethod[], activeLogin?, error? }`.
  - `loginStart` (`{ harnessId, methodId, options?: Record<string, string>, secrets?: Record<string, string>, addAsNewSlot?: boolean }`): starts an interactive login or executes an immediate `secret-form` / `external-app-handoff` action. Returns updated status with `activeLogin` (`loginId`, `primitive`, `state`, `verificationUri?`, `userCode?`, `qrDataUrl?`, `canSubmitCallback?`, `canSubmitCode?`, `instructions?`, `expiresAt?`).
  - `loginStatus` (`{ harnessId, loginId }`): short poll for active login progress; when transition to `succeeded` occurs, Host triggers `notifyHarnessAuthChanged(harnessId)`.
  - `loginSubmit` (`{ harnessId, loginId, input }`): delivers a validated loopback callback URL (strictly matching `http://127.0.0.1:<expectedPort><expectedPath>`), manual OOB code, or prompt answer.
  - `loginCancel` (`{ harnessId, loginId }`): terminates the active login subprocess tree and restores any pre-login snapshot if needed.
  - `switchAccount` (`{ harnessId, accountId }`): single-slot Harnesses save current live credential back to its slot first, atomically install target slot credential, clear Adapter caches, and refresh status.
  - `logout` (`{ harnessId, accountId? }`): signs out current native session (or removes a specific Account/slot in `coexistence` or `single-slot` mode).

### 2. Local Account Slot Store (`AuthSlotStore`)

Provide a reusable host-local slot helper in `packages/harness-adapter` (used by Adapters, never exposed to `renderer-extension` or `shared-contracts`):
- Metadata index stored at `<dataDir>/auth-slots/<harnessId>/index.json` (`0o700` dir, `0o600` atomic write): `{ activeSlotId, slots: [{ id, label, email?, plan?, provider?, authKind, updatedAt, cachedQuota? }] }`.
- Credential payloads stored per slot either in:
  - OS Keychain (macOS `security -i` stdin `-X <hex>` / `-U` for `claude-code` & `antigravity`, keeping zero plaintext token files on disk on macOS), or
  - Owner-only local slot files `<dataDir>/auth-slots/<harnessId>/slots/<slotId>/` (`0o700`/`0o600` atomic temp + `fsync` + `rename`) for file-based CLIs (`kimi-code`, `grok`, `cursor-cli`, `devin`, `kiro-cli`, `deepseek-harness`, etc.) and env-injected API Key/PAT slots (`qwen-code`, `qoder`, `qoder-cn`, `minimax-code`, `codebuddy`).
- **Save-before-switch invariant**: before overwriting native live credentials, read live credentials under lock and atomically persist them back to the currently active slot (preserving rotated OAuth refresh tokens). Abort immediately without overwriting if live credentials are unreadable (e.g., locked Keychain or half-written file).

### 3. Zero-PTY Native Login Drivers

Deep-dive verification confirmed that all Phase 1 CLIs work with pure `child_process.spawn` pipes (`stdio: ["pipe", "pipe", "pipe"]`) without `node-pty`:
- `claude-code`: isolated temp `CLAUDE_CONFIG_DIR` + `BROWSER=<url-capture-script>` to capture localhost callback URL; remote Web submits redirected callback URL via Host local loopback fetch; after success, move credential into slot store and clean temp Keychain item & dir.
- `antigravity`: close idle `agy acp` sessions + back up live Keyring `(gemini, antigravity)` first, run `agy acp --login` with `SSH_CLIENT=1` to capture Google OAuth URL on stdout and deliver pasted code/callback URL on stdin; restore live Keyring on cancel.
- `kimi-code`: `kimi login --region <mainland-cn|global>` (parse `stderr` for URL + device code); logout via ACP `"logout"`; snapshot all region-scoped credential files + `region` + `config.toml` managed provider block.
- `grok`: `grok login --device-auth` (parse URL + code); enforce explicit mutual exclusion between `~/.grok/auth.json` and `XAI_API_KEY`; clear `#credits` on logout/switch.
- `doubao`: `doubao logout` (for switch) → `doubao login --qr=png`, validate `QR_IMAGE=<path>` (canonical temp/doubao path, PNG magic header, <= 512 KiB), read immediately into memory as `data:image/png;base64,...`.
- `opencode`: keep a single `V2Connection` alive across `integration.oauth.connect -> status -> complete`; map `credential.activate` / `credential.remove` directly.
- `hermes`: generalize `solstice.ts` to cover Hermes multi-provider `hermes auth add` + `google-ai-ultra` (retaining plugin auto-install + loopback callback paste + legacy `HERMES_SOLSTICE_METHOD` forwarding).
- `pi`: dynamically load installed `@earendil-works/pi-coding-agent` `ModelRuntime.login()` / `logout()` via `AuthInteraction` bridge; clear `#inspectionInFlight` + `#inspectionCache`.

### 4. `harness-broker` Forwarding & Host Cache Invalidation

- Extend `packages/harness-broker` (`protocol.ts`, `validation.ts`, `server.ts`, `client.ts`) with `adapter.auth.*` short methods, add `activeAuthLogins` tracking to `busy()` and disconnect cleanup, add optional per-request `timeoutMs` (30–60s for Keychain prompts), add `configurationRequired` and `credentialAccessRequired` to `harnessErrorSchema`, and enable `auth: true` on `claude-code` (including `sshSharedHost`) and `antigravity` brokered plugins.
- Add public `invalidate(harnessId)` to `HarnessAvailabilityCache` and `HarnessAccountInspectionCache`, plus `AppServerHost.notifyHarnessAuthChanged(harnessId)` to clear all caches and broadcast `codexhost/harness/inspection/changed`.

## Risks / Trade-offs

- [Antigravity / Claude running processes overwrite newly switched Keyring] → Refuse switch if an active Turn is running; close idle Adapter-owned sessions before writing Keyring; verify read-back after Keyring write and roll back on mismatch.
- [Secret leakage in logs, errors, CLI argv, or frontend state] → Pass secrets strictly via stdin/env/Keychain; sanitize all RPC errors to static or redacted messages; never echo secret values in `status` responses.
- [Remote Web SSRF via callback URL forwarding] → Validate `protocol === "http:"`, `hostname ∈ {"127.0.0.1", "localhost"}`, exact `port`, and exact `pathname` matching the active login's `redirect_uri`.
- [Dual-version compatibility with existing Hermes Solstice UI] → Keep `codexhost/harness/hermes/solstice` forwarding cleanly during migration so existing tests and clients do not break.
