# Tasks

## 1. Shared Auth Contract, Slot Store, Host Routing & Broker Forwarding

- [x] 1.1 Add `packages/shared-contracts/src/harness-auth.ts` (5 interaction primitives, coexistence vs single-slot status/account/slot schemas, `codexhost/harness/auth` RPC schemas, client-channel & console allowlists, mutation timeouts) and unit tests (`npx vitest run --config tests/vitest.config.js packages/shared-contracts/test/harness-auth.test.ts`).
- [x] 1.2 Add `HarnessAuthCapability` and reusable host-local `AuthSlotStore` (atomic `0600` file slot backup/restore + save-before-switch + strict callback URL validator + validated QR PNG reader) in `packages/harness-adapter`, plus unit tests (`npx vitest run --config tests/vitest.config.js packages/harness-adapter/test/auth-slot-store.test.ts`).
- [x] 1.3 Wire `codexhost/harness/auth` in `packages/host-runtime` (generic adapter dispatch, `HarnessAvailabilityCache.invalidate`, `HarnessAccountInspectionCache.invalidate`, `AppServerHost.notifyHarnessAuthChanged`), and extend `packages/harness-broker` (`protocol.ts`, `validation.ts`, `server.ts`, `client.ts` with `auth` forwarding, `activeAuthLogins` in `busy()`, and missing error codes), verified by focused unit tests and `node tools/check-boundaries.mjs`.

## 2. Shared Settings UI (Desktop + Standalone Web)

- [x] 2.1 Implement unified in-app auth and Account slot UI in `packages/renderer-extension` (5 primitives: `device-code`, `browser-oauth` with collapsible remote callback/code paste, `qr-image`, `secret-form`, `external-app-handoff`; coexistence add/remove vs single-slot login/switch/logout; document-scoped pending state across tab switches) and mount in `connections-page.ts` and `accounts-page.ts` (converging Hermes card cleanly with `hideEmails` privacy toggle), verified by Vitest jsdom tests (`packages/renderer-extension/test/harness-auth.test.ts`).

## 3. Phase 1 Core Harness Adapters (Parallel Implementation)

- [x] 3.1 Implement `auth` capability for `kimi-code` (region Device Code + multi-file slot store + ACP `"logout"` + full cache invalidation), `grok` (Device Code + file slot + OAuth/API-Key mutual exclusion + `#credits` clear), and `doubao` (`--qr=png` validated QR streaming + `logout`-then-login switch + `#inspections.clear()`), verified by focused adapter tests.
- [x] 3.2 Implement `auth` capability for `opencode` (v2 SDK `integration.*`/`credential.*` with live `V2Connection` retention), `hermes` (converge `solstice.ts` + multi-provider `hermes auth add`/remove/priority + full cache clear while preserving `HERMES_SOLSTICE_METHOD`), and `pi` (dynamic `ModelRuntime.login`/`logout` bridge + `#inspectionInFlight` clear), verified by focused adapter tests.
- [x] 3.3 Implement `auth` capability for `claude-code` (isolated temp `CLAUDE_CONFIG_DIR` + `BROWSER` URL capture + macOS Keychain hex-safe `-X`/`-U` & lock-ordered slot switching + broker `auth: true`) and `antigravity` (`agy acp --login` with `SSH_CLIENT=1` + idle ACP shutdown + macOS/Linux/Win Keyring `go-keyring-base64:` read-back verified slot switching + broker `auth: true`), verified by focused adapter tests.

## 4. Phase 2 Remaining Harness Adapters (Parallel Implementation)

- [x] 4.1 Implement `auth` capability for `qwen-code`, `qoder`, `qoder-cn`, `minimax-code`, `codebuddy`, `devin`, and `deepseek-harness` (`secret-form` env/config slots + optional OAuth/callback flows + Windows path fixes), verified by focused adapter tests.
- [x] 4.2 Implement `auth` capability for `copilot` (`--device-code` + `gh auth switch`/PAT), `cursor-cli` (`NO_OPEN_BROWSER=1` polling + file slot / API key), `kiro-cli` (parameterized `--use-device-flow` + SQLite/Key slot), `omp` (`omp auth import -` stdin), and desktop handoff for `workbuddy`, `workbuddy-cn`, and `zcode`, verified by focused adapter tests.

## 5. Verification, Security Review, Screenshots & Documentation

- [x] 5.1 Run independent security & boundary review (zero secret leaks in argv/logs/UI, SSRF guard, QR path guard, Keychain/file lock safety, `node tools/check-boundaries.mjs`).
- [x] 5.2 Run isolated Web verification & capture sanitized screenshots (Desktop Light/Dark + 390px Mobile Dark across Connections & Accounts auth states: Device Code, Browser OAuth, QR Code, Secret Form, Account Slot Switch) and update `docs/` feature documentation + `docs/index.md`.
