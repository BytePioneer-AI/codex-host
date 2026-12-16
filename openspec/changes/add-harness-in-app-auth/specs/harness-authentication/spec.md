# Spec Delta

## Purpose

Provide unified in-app native authentication and non-proxy Account slot switching for external Agent Harnesses across Codex Desktop and Standalone Web without requiring a separate terminal or reverse proxy.

## ADDED Requirements

### Requirement: Unified Harness Authentication Inspection

The Host SHALL expose a generic authentication inspection operation keyed by Harness ID that reports authentication status, supported login methods, Account management mode (`coexistence` or `single-slot`), known Accounts or slots, and any active in-progress login attempt without returning raw secrets.

#### Scenario: Inspecting a logged-out Harness
- **WHEN** a client requests authentication status for a Harness whose native CLI has no valid credentials
- **THEN** the Host returns an unauthenticated state with the Harness's declared login methods and zero secret material

#### Scenario: Inspecting a Harness with an active login
- **WHEN** a client switches settings tabs or reloads the page while a login attempt is pending on the Host
- **THEN** the Host returns the active login metadata (such as verification URI, user code, QR image payload, or manual callback eligibility) so the UI restores the waiting state

### Requirement: Five Native Login Interaction Primitives

The Host and shared Settings UI MUST support five standard authentication interaction primitives (`device-code`, `browser-oauth`, `qr-image`, `secret-form`, and `external-app-handoff`) so Harnesses can authenticate natively without per-Harness custom pages.

#### Scenario: Device code login works on local and remote Web
- **WHEN** a user starts a `device-code` login for a supporting Harness
- **THEN** the UI presents the verification URI and user code while the Host monitors native CLI completion and transitions to authenticated automatically upon exit

#### Scenario: Browser OAuth supports remote callback delivery
- **WHEN** a user starts a `browser-oauth` login from a remote browser where loopback redirect cannot reach the Host
- **THEN** the UI allows pasting the redirected loopback URL or authorization code and the Host forwards it only after validating the exact expected loopback host, port, and pathname

#### Scenario: QR image login delivers validated image bytes
- **WHEN** a Harness produces a temporary login QR PNG file
- **THEN** the Host validates the file path boundary, PNG header, and size limit before streaming the image to the UI, and terminates the login process on cancel or timeout

#### Scenario: Secret form never leaks credentials
- **WHEN** a user submits an API Key or personal access token via a `secret-form`
- **THEN** the Adapter delivers the secret via standard input, process environment, or `0600` atomic native file write without placing secrets in CLI arguments, logs, diagnostics, or persistent browser state

#### Scenario: Desktop-bound Harnesses use honest handoff
- **WHEN** a Harness requires authentication inside its own encrypted desktop application
- **THEN** the UI offers an `external-app-handoff` flow to open the native application and re-check status rather than bypassing native encryption

### Requirement: Coexistence vs Single-Slot Account Switching

Harnesses that natively support concurrent Accounts (`coexistence`) MUST expose add and remove Account actions without artificial global switching; single-account Harnesses (`single-slot`) MUST support adding Accounts, logging out, and switching the active Account slot without disturbing user MCP servers, Skills, or session history.

#### Scenario: Adding a second Account to a single-slot Harness
- **WHEN** a user adds a second Account to an authenticated single-slot Harness
- **THEN** the Host saves the currently active native credential into its slot first, clears the active native slot, runs native login for the new Account, and stores the new credential as the active slot

#### Scenario: Switching between saved single-slot Accounts preserves refreshed tokens
- **WHEN** a user switches a single-slot Harness from Account A to Account B
- **THEN** the Host writes the latest active native credential back to slot A before atomically installing slot B's credential into the native location, clears Adapter inspection caches, and refreshes active Account identity and quota

#### Scenario: Switching does not interrupt active turns
- **WHEN** a user switches a Harness Account while an existing external Thread turn is running
- **THEN** the running turn is not forcefully terminated and subsequent new Threads or turns use the newly active Account

### Requirement: Local Secret Isolation and Active-Only Quota Queries

Saved inactive Account slot credentials MUST remain strictly host-local with owner-only protection (OS Keychain or `0700`/`0600` host-local storage) and MUST NOT be synchronized across SSH hosts, returned to clients, or refreshed in the background for inactive quota polling.

#### Scenario: Viewing inactive Account slots
- **WHEN** the Accounts or Connections settings page displays saved slots for a Harness
- **THEN** only the currently active Account triggers live quota queries while inactive slots display non-sensitive identity metadata and their last cached quota snapshot

#### Scenario: Removing a saved Account slot
- **WHEN** a user removes a saved Account slot
- **THEN** the Host deletes the slot metadata and destroys its stored credential snapshot immediately

### Requirement: Shared Desktop and Standalone Web Settings Surface

Settings → Connections and Settings → Accounts MUST render the unified authentication and Account slot controls through the shared renderer extension so both Codex Desktop and Standalone Web provide consistent terminal-free login and Account switching.

#### Scenario: Logging in directly from an authentication-required Harness
- **WHEN** a Harness reports `authenticationRequired` in Settings → Connections
- **THEN** the Inspector displays inline login controls for that Harness and automatically refreshes readiness once login completes
