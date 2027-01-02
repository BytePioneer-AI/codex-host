# codexhost iOS

<p>
  <a href="https://testflight.apple.com/join/9MjUuuSy"><img src="https://img.shields.io/badge/TestFlight-public%20beta-0d9488?style=flat-square&labelColor=262a30" alt="TestFlight public beta" /></a>
  <img src="https://img.shields.io/badge/platform-iOS%2017%2B%20%7C%20iPadOS-444c56?style=flat-square&labelColor=262a30" alt="iOS 17+ and iPadOS" />
</p>

A lightweight SwiftUI + `WKWebView` iOS shell (iOS 17.0+, with native iOS 26 Liquid Glass header controls) for switching between paired codexhost computers via TestFlight. It loads each computer's live Web UI rather than bundling static frontend assets, uses zero third-party Swift dependencies, and isolates each paired computer in its own persistent `WKWebsiteDataStore`.

## Install

- **Join Public Beta**: [**Install via TestFlight**](https://testflight.apple.com/join/9MjUuuSy) (install Apple's TestFlight app from the App Store first)
- **Requirements**: iOS 17.0+ (iOS 26+ enables native Liquid Glass header controls) and [CodexHost](https://github.com/BytePioneer-AI/codex-host/releases/latest) running on your computer (macOS, Windows, or Linux)
- **Pair in seconds**: Open **Settings → Remote Access** on your computer and scan the QR code from CodexHost iOS (supports LAN, Tailscale, and end-to-end encrypted Relay v2)

## Architecture

- **`Core/` (`CodexHostCore` SwiftPM package)**: Pure Foundation + CryptoKit library testable on macOS (`swift test`) and iOS. Owns origin parsing/normalization, transport security classification, all 4 pairing link formats (direct `#token=`, Relay v2 full `#v=2&...`, Tier 1C compact `#2.<payload>`, and legacy compact `#<base32>.<key>`), `POST /api/auth/login` cookie validation, pure-Swift X.509 DER SPKI pin verification, Relay v2 pinned-IP transport policy & HTTP/1.1 response parsing, 401/network/renderer recovery state machines, Web theme parsing, notification preferences / APNs registration payload / deep-link / Live Activity snapshot models, and document-start bridge & content-rule generation.
- **`Shared/`**: Shared `CodexHostLiveActivityAttributes` (`ActivityAttributes`) model compiled into both the main app and the Widget Extension for ActivityKit and APNs push-to-start decoding.
- **`LiveActivityExtension/` (`CodexHostLiveActivity` Widget Extension, bundle ID `ai.bytepioneer.codexhost.ios.LiveActivity`)**: Renders Lock Screen live cards and Dynamic Island compact/minimal/expanded views with `.widgetURL` deep links (`codexhost://open?hostId=...&sessionId=...&roomId=...`) back into the target computer session.
- **`App/` (iOS 17.0+ application target)**:
  - **Per-host isolation**: Each paired computer receives a fixed `UUID` mapped to `WKWebsiteDataStore(forIdentifier:)`. Metadata (`HostProfile`) is persisted as backup-excluded JSON under Application Support without plaintext secrets; access tokens live in Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`). Deleting a computer removes its Keychain entry and clears its `WKWebsiteDataStore`.
  - **Three-layer origin boundary**:
    1. `WKNavigationDelegate` allows only the paired origin (plus same-origin `blob:` and `about:srcdoc` in subframes); external HTTP(S) links and `window.open` hand off to Safari.
    2. `WKContentRuleList` blocks third-party subresources while permitting only the paired origin and configured Relay v2 origin.
    3. `WKWebsiteDataStore.proxyConfigurations` routes unapproved hosts into a local `127.0.0.1` reject `NWListener` (`allowFailover = false`, `excludedDomains` limited to approved hosts), complemented by a document-start WebSocket origin/port guard.
  - **Relay v2 TLS SPKI pinning & native relay transport**: `didReceive challenge` verifies the leaf certificate's DER `SubjectPublicKeyInfo` SHA-256 base64url digest strictly when both host and port match the configured HTTPS relay origin. For Relay v2 sessions and the official entry (`https://app.chost.dev`), the shell also exposes `window.__codexhostNativeRelayTransport` (v1), backed exclusively by `Network.framework` (`NWConnection` + `NWProtocolTLS` + `NWProtocolWebSocket`) with `sec_protocol_options_set_verify_block` leaf SPKI verification, pre-subscription WebSocket event buffering, anti-SSRF allowlisting (`RelayTransportPolicy`), and foreground resume cancellation of stale sockets.
  - **Haptics bridge**: Exposes `window.__codexhostMobileHaptics` (v1) mapped to `UIImpactFeedbackGenerator`, `UISelectionFeedbackGenerator`, and `UINotificationFeedbackGenerator`, and triggers native haptic feedback on QR scan success and computer switches.
  - **Selection edit menu**: Exposes `window.__codexhostNativeSelectionMenu` (v1). The page publishes the selection actions that fit the current text selection ("Add to chat", "Comment", "Ask in side chat"), and `SelectionMenuWebView` adds them ahead of Copy in the system edit menu via `buildMenu(with:)`; picking one dispatches the action id back to the page. While the bridge is present the Web UI draws no selection popover of its own, so only one menu is ever on screen. Without it (browsers, PWA, Android, older apps) the Web popover is unchanged.
  - **APNs notifications & Live Activities**: Exposes `window.__codexhostMobileNotifications` (v1) to sync stable device ID, APNs alert token, iOS 17.2+ Live Activity push-to-start token, active activity push token, and notification preferences with the paired host, suppress foreground alerts for the currently viewed session, keep the app icon badge and single global Live Activity synchronized with foreground state, and route notification taps and `codexhost://open?...` deep links to the target host and session. Native notification settings are accessible from the `HostListView` bell button and from Web UI settings.
  - **Software keyboard alignment**: `contentInsetAdjustmentBehavior = .never`, `bounces = false` and a `contentOffset` locked to `.zero` stop WebKit from pushing the document out of view when the composer takes focus. By default `WKWebView` pins its bottom edge to `view.keyboardLayoutGuide.topAnchor`.
  - **Following the keyboard (iPhone only)**: Exposes `window.__codexhostNativeKeyboard` (v1). When a field takes focus, the page calls `configure({ follow, dismissible })`. With `follow`, the web view keeps the taller of the two layouts while the keyboard moves, the page replays the keyboard's own path on the composer and transcript, and the web view is resized once at the end, behind the keyboard. With `dismissible`, dragging down in the transcript takes the keyboard along once the finger reaches it, using UIKit's interactive dismissal. Fields the page cannot place (terminal, embedded pages, tall dialogs), pages without this support, Prefer Cross-Fade Transitions and iPad keep the default above. Browsers, the PWA, Android and older apps have no such bridge, and the Web UI does nothing there.
  - **Host switcher bridge**: Injects `window.__CODEXHOST_NATIVE_SHELL__ = true`, `window.__codexhostMobileHostSwitcher`, and a compatibility alias `window.__codexhostAndroidHostSwitcher` for older desktop servers, including `hardReload()` which clears per-host HTTP disk/memory/fetch caches (preserving cookies and storage) and reloads from origin. If `registerMounted()` is not called within 1800ms of commit, a native top switch-computer pill appears as fallback.
  - **Native settings sheet (iPhone only)**: Exposes `window.__codexhostMobileSettings` (v1). The Web settings shell sends its section list, and the app shows it as a grouped SwiftUI list with search, laid out like the computer switcher. Opening a section pushes a native page that borrows the live session `WKWebView` while a snapshot keeps the chat in place behind the sheet. The page shows only that section under the native navigation bar. Going back or closing the sheet returns the web view. Sections added by extensions show up without app changes. iPad, browsers, the PWA, Android and older app builds keep the Web settings panel.
  - **Auth & resilience**: Native `POST /api/auth/login` runs without redirects or an `Origin` header (15s timeout), accepts HTTP `codexhost_token` / `codexhost_token_<12-hex>` and HTTPS `__Host-codexhost_token` + `Secure` (host-only, `HttpOnly`, `Path=/`, unexpired), and enforces a 5-second post-commit circuit breaker on `401` refresh loops. `NWPathMonitor` retries cold-start offline launches automatically while keeping already-opened WebViews mounted across transient network switches; WebContent process evictions recover automatically with a 10-second foreground stability window.

### Calls and notification taps in the background

An ongoing WebRTC conversation uses WebKit's audio session and the app's background audio mode. Start the call in the foreground. Switching apps or locking the screen does not start a new recording. When the app goes into the background, a one-shot dictation stops capturing. The timer freezes at the recorded duration and the clip stays available to transcribe or discard. System interruptions, network loss and WebContent termination can still end a call.

Text tasks continue on the paired computer. Enable notifications and task completion alerts to receive APNs updates. When the app resumes, the shell delivers Relay disconnect events before forwarding a tap. It keeps the latest destination for the selected computer across reconnects and page reloads until the Web UI confirms the conversation is visible, the related thread is open, or navigation was cancelled. A superseded page cannot acknowledge a newer tap. Older pages without click receipts can only confirm a session or room through foreground state. No background audio is needed for text delivery.

## Local unit tests

Run the pure SwiftPM core test suite on macOS (works with Command Line Tools without full Xcode):

```sh
swift test --package-path apps/ios-shell/Core
```

## Generating the Xcode project & TestFlight builds

Install [XcodeGen](https://github.com/yonaskolb/XcodeGen) and generate `CodexHost.xcodeproj` from `project.yml`:

```sh
xcodegen generate --spec apps/ios-shell/project.yml
```

Build for the iOS Simulator (unsigned):

```sh
xcodebuild build \
  -project apps/ios-shell/CodexHost.xcodeproj \
  -scheme CodexHost \
  -configuration Debug \
  -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO
```

## First-launch previews

Debug builds accept `--preview-onboarding-step 1` for the welcome screen, `--preview-onboarding-step 2` for connection instructions, or `--preview-empty-host-list` for the empty computer list. These launches ignore stored computers, skip Keychain access for the push device ID, and leave the onboarding completion flag unchanged. Saving a pairing is disabled in preview mode. Notification permissions still reflect the simulator's system settings.

This command opens the second step in Simplified Chinese on a booted simulator with a Debug build installed.

```sh
xcrun simctl launch --terminate-running-process booted ai.bytepioneer.codexhost.ios -AppleLanguages '(zh-Hans)' --preview-onboarding-step 2
```

## TestFlight automation

TestFlight building, signing, distribution, and 90-day build renewal are automated by `.github/workflows/ios-testflight.yml` and `scripts/release/ios-testflight.mjs` using the App Store Connect API (dynamically resolved by bundle ID `ai.bytepioneer.codexhost.ios`):

- **Pull requests**: Runs SwiftPM tests and an unsigned iOS Simulator build only; never uploads to TestFlight. Merging to `main` does not trigger a TestFlight upload.
- **Release tag push (`v*`, excluding `-test` tags)**: Automatically archives, cloud-signs, and uploads when `apps/ios-shell/App/`, `apps/ios-shell/Core/`, `apps/ios-shell/LiveActivityExtension/`, `apps/ios-shell/Shared/`, or `apps/ios-shell/project.yml` changed since the previous successful release push (using `max(package.json version, latest live TestFlight version)` and a monotonically increasing build number). Releases with no iOS source changes skip macOS entirely.
- **Weekly scheduled renewal (`0 3 * * 1` UTC)**: Checks the active external TestFlight build on `ubuntu-latest`. Skips macOS entirely when more than 25 days remain before expiration; when 25 days or fewer remain, builds and uploads a renewal reusing the approved `MARKETING_VERSION` with an incremented `CURRENT_PROJECT_VERSION` (Apple may still require Beta App Review).
- **Manual `workflow_dispatch`**: Defaults to `upload_testflight=true`, with selectable `version_mode` (`auto`, `package`, `reuse_live`) and `runner` (`macos-26`, `macos-15-intel`, `macos-15`).
- **Post-upload distribution**: Runs on `ubuntu-latest` to poll App Store Connect until the build is `VALID`, ensure export-compliance (`usesNonExemptEncryption=false`), update `zh-Hans` and `en-US` TestFlight release notes, attach the build to the public external beta group, and submit for external Beta App Review when required (`READY_FOR_BETA_SUBMISSION`).

## Required GitHub Secrets for TestFlight upload

- `APPLE_API_KEY_P8_BASE64`: Base64-encoded App Store Connect API `.p8` private key
- `APPLE_API_KEY_ID`: App Store Connect API Key ID
- `APPLE_API_ISSUER_ID`: App Store Connect API Issuer ID
- `APPLE_TEAM_ID`: Apple Developer Team ID

An App Store Connect app record with bundle ID `ai.bytepioneer.codexhost.ios` must exist before the first TestFlight upload. For APNs push and Live Activities, enable the **Push Notifications** capability on `ai.bytepioneer.codexhost.ios` and register the Widget Extension App ID `ai.bytepioneer.codexhost.ios.LiveActivity` in the Apple Developer Portal.

## Device verification checklist

- Start a live call, switch apps, then lock the screen. Check both microphone input and remote audio in each state, including after unlocking. End the call and check that the microphone indicator turns off. Repeat with a short dictation. Confirm the elapsed time stops, there is no silence warning, and speech after backgrounding is absent from the clip. Try both finishing and cancelling.
- On a push-enabled signed build, leave a text task running, switch apps and tap its completion alert. Verify the correct host and conversation open once, including on a cold launch and during reconnection.

- QR scan pairing (`AVCaptureSession`) and manual address/token entry across direct HTTP/HTTPS and Relay v2 links; verify the privacy shield covers credentials when switching apps.
- Direct login cookie persistence, token rotation / `401` re-authentication, and revocation prompt.
- Switching between two paired computers and verifying isolated cookies/storage; deleting a computer clears its Keychain item and WebView data store.
- Software keyboard: open and close it at the bottom of a chat and while reading further up; the composer should stay on the keyboard's edge and the text you were reading should not move. Drag down through the transcript and let go halfway, fast and slowly. Repeat with a third-party keyboard, a changing candidate bar, a hardware keyboard, rotation, and an app switch with the keyboard open.
- Composer bottom alignment, microphone permission prompt on same-origin voice input, attachment upload, and file download share sheet.
- Settings: open the native settings sheet, search, open a section, and change a setting. Swipe back (including a cancelled swipe), close from a section page, and check that the chat behind it comes back at full size with its glass header. Try `#updates` and `#about` links while settings is closed and while it is open.
- External link Safari handoff, third-party subresource blocking, offline cold-start auto-retry, transient network handoff while connected, and background WebContent process recovery.
