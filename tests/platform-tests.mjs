import { realpathSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_REALPATH = safeRealpath(REPO_ROOT);

function safeRealpath(target) {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Directories whose test suites uniformly exercise OS persistence, process,
 * or executable-discovery boundaries. Platform-specific files inside these
 * directories are routed via `windowsOnly`, `macosOnly`, or `linuxOnly`.
 */
const sharedDirectories = Object.freeze([
  "packages/mapping-store/test",
  "packages/harness-discovery/test",
  "packages/extension-backend/test",
  "tools/dev-desktop",
]);

/**
 * Files inside `sharedDirectories` that only apply on Linux (already covered
 * by the Linux x64 full suite, skipped on macOS and Windows).
 */
const linuxOnly = Object.freeze(["packages/mapping-store/test/linux-lock.test.ts"]);

/** Secondary-platform tests routed only to Windows (`win32`). */
const windowsOnly = Object.freeze([
  "packages/harness-discovery/test/resolve.test.ts",
  "packages/adapters/acp/test/process-termination.test.ts",
  "packages/adapters/antigravity-desktop/test/bridge.test.ts",
  "packages/adapters/claude-code/test/windows-close.test.ts",
  "packages/adapters/codebuddy/test/windows-close.test.ts",
  "packages/adapters/pi/test/windows-install.test.ts",
  "packages/mapping-store/test/windows-lock.test.ts",
  "packages/host-runtime/test/harness-display-settings.windows.test.ts",
  "packages/host-runtime/test/remote-control-app-server.test.ts",
]);

/** Secondary-platform tests routed only to macOS (`darwin`). */
const macosOnly = Object.freeze([
  "packages/adapters/claude-code/test/user-shell-environment.test.ts",
  "packages/adapters/copilot/test/installation.test.ts",
  "packages/adapters/deepseek-harness/test/nvm-discovery.test.ts",
  "packages/adapters/grok/test/grok-acp-models.test.ts",
  "packages/adapters/grok/test/grok-acp-questions.test.ts",
  "packages/adapters/omp/test/omp-model-list.test.ts",
  "packages/adapters/workbuddy/test/nonregular-snapshot.test.ts",
  "packages/host-runtime/test/backend-files.test.ts",
  "packages/host-runtime/test/remote-host-probe.test.ts",
  "packages/host-runtime/test/remote-official-socket-link.test.ts",
  "tests/integration/renderer-harness-preferences.test.ts",
  "tests/release/install-macos.test.mjs",
  "tests/release/macos-shell-bundle.test.mjs",
]);

/**
 * Explicit cross-platform OS/filesystem/process/SQLite/network tests from
 * mixed directories that run on both macOS and Windows.
 */
const shared = Object.freeze([
  // Adapters: ACP & Antigravity
  "packages/adapters/acp/test/process-lifecycle.test.ts",
  "packages/adapters/antigravity/test/acp-transport.test.ts",
  "packages/adapters/antigravity/test/acp-usage.test.ts",
  "packages/adapters/antigravity/test/adversarial-fork-rollback.test.ts",
  "packages/adapters/antigravity/test/antigravity-adapter.test.ts",
  "packages/adapters/antigravity/test/background-lifecycle.real.test.ts",
  "packages/adapters/antigravity/test/fork.test.ts",
  "packages/adapters/antigravity/test/native-clone.test.ts",
  "packages/adapters/antigravity/test/native-db-fingerprint.test.ts",
  "packages/adapters/antigravity/test/native-history.test.ts",
  "packages/adapters/antigravity/test/native-request-timing.test.ts",
  "packages/adapters/antigravity/test/native-turn-boundaries.test.ts",
  "packages/adapters/antigravity/test/plugin.test.ts",
  "packages/adapters/antigravity/test/prompt-windows.test.ts",
  "packages/adapters/antigravity/test/rollback.test.ts",
  "packages/adapters/antigravity/test/session-import.test.ts",
  "packages/adapters/antigravity/test/skip-permissions.test.ts",
  "packages/adapters/antigravity/test/slash-commands.test.ts",
  "packages/adapters/antigravity/test/subagents.test.ts",
  "packages/adapters/antigravity/test/usage-statistics.test.ts",

  // Adapters: Claude Code, CodeBuddy, Codex Usage
  "packages/adapters/claude-code/test/account-usage.test.ts",
  "packages/adapters/claude-code/test/claude-code-adapter.autonomous.test.ts",
  "packages/adapters/claude-code/test/claude-code-adapter.test.ts",
  "packages/adapters/claude-code/test/claude-send-message.test.ts",
  "packages/adapters/claude-code/test/claude-session-import.test.ts",
  "packages/adapters/claude-code/test/claude-transcript.test.ts",
  "packages/adapters/claude-code/test/command.test.ts",
  "packages/adapters/claude-code/test/plugin-delegation.test.ts",
  "packages/adapters/claude-code/test/sdk-transport.test.ts",
  "packages/adapters/claude-code/test/turn-input.test.ts",
  "packages/adapters/codebuddy/test/acp-client.test.ts",
  "packages/adapters/codebuddy/test/delegation.test.ts",
  "packages/adapters/codebuddy/test/derivation-copy.test.ts",
  "packages/adapters/codebuddy/test/history-cwd.test.ts",
  "packages/adapters/codebuddy/test/session-import.test.ts",
  "packages/adapters/codebuddy/test/subagent-observer.test.ts",
  "packages/adapters/codebuddy/test/subagents.test.ts",
  "packages/adapters/codebuddy/test/workbuddy-root-cache.test.ts",
  "packages/adapters/codex-usage/test/native-response-timing.test.ts",
  "packages/adapters/codex-usage/test/response-timing.test.ts",
  "packages/adapters/codex-usage/test/rollout-io.test.ts",
  "packages/adapters/codex-usage/test/session-usage.test.ts",
  "packages/adapters/codex-usage/test/usage-statistics.test.ts",

  // Adapters: Copilot, Cursor CLI, DeepSeek Harness
  "packages/adapters/copilot/test/client.test.ts",
  "packages/adapters/copilot/test/derivation-errors.test.ts",
  "packages/adapters/copilot/test/resume.test.ts",
  "packages/adapters/copilot/test/session.test.ts",
  "packages/adapters/cursor-cli/test/command.test.ts",
  "packages/adapters/cursor-cli/test/fork-terminal.test.ts",
  "packages/adapters/cursor-cli/test/fork.test.ts",
  "packages/adapters/cursor-cli/test/native-history.test.ts",
  "packages/adapters/cursor-cli/test/session-import.test.ts",
  "packages/adapters/cursor-cli/test/transport.test.ts",
  "packages/adapters/deepseek-harness/test/executable.test.ts",
  "packages/adapters/deepseek-harness/test/generation-selector.test.ts",
  "packages/adapters/deepseek-harness/test/installation.test.ts",
  "packages/adapters/deepseek-harness/test/modern/deepseek-harness-adapter.test.ts",
  "packages/adapters/deepseek-harness/test/modern/delegation-bridge.test.ts",
  "packages/adapters/deepseek-harness/test/modern/event-gateway.test.ts",
  "packages/adapters/deepseek-harness/test/modern/history.test.ts",
  "packages/adapters/deepseek-harness/test/modern/journal.test.ts",
  "packages/adapters/deepseek-harness/test/modern/remote-connection.test.ts",
  "packages/adapters/deepseek-harness/test/modern/session-directory.test.ts",
  "packages/adapters/deepseek-harness/test/modern/v4-journal.test.ts",

  // Adapters: Command Code, Devin, Doubao, Grok, Hermes
  "packages/adapters/command-code/test/command-code-adapter.test.ts",
  "packages/adapters/command-code/test/command-code-auth.test.ts",
  "packages/adapters/command-code/test/command-code-history.test.ts",
  "packages/adapters/command-code/test/command-code-session.test.ts",
  "packages/adapters/devin/test/account-usage.test.ts",
  "packages/adapters/devin/test/configuration-transport.test.ts",
  "packages/adapters/devin/test/discovery.test.ts",
  "packages/adapters/devin/test/history-transport.test.ts",
  "packages/adapters/doubao/test/doubao-cli.test.ts",
  "packages/adapters/doubao/test/doubao-session.test.ts",
  "packages/adapters/grok/test/grok-acp-permissions.test.ts",
  "packages/adapters/grok/test/grok-acp-usage.test.ts",
  "packages/adapters/grok/test/grok-credential-export.test.ts",
  "packages/adapters/grok/test/grok-fork.test.ts",
  "packages/adapters/grok/test/session-import.test.ts",
  "packages/adapters/hermes/test/gateway-bridge.test.ts",
  "packages/adapters/hermes/test/gateway-history.test.ts",
  "packages/adapters/hermes/test/gateway-managed-runtime.test.ts",
  "packages/adapters/hermes/test/gateway-native.test.ts",
  "packages/adapters/hermes/test/gateway-routing.test.ts",
  "packages/adapters/hermes/test/gateway-session-list.test.ts",
  "packages/adapters/hermes/test/gateway-transport.test.ts",
  "packages/adapters/hermes/test/hermes-import.test.ts",
  "packages/adapters/hermes/test/hermes-inspection.test.ts",
  "packages/adapters/hermes/test/hermes-inventory-runtime.test.ts",
  "packages/adapters/hermes/test/hermes-inventory.test.ts",
  "packages/adapters/hermes/test/usage-statistics.test.ts",

  // Adapters: Kimi, Kiro, MiniMax, OMP, OpenCode
  "packages/adapters/kimi-code/test/account-identity.test.ts",
  "packages/adapters/kimi-code/test/kimi-account-credentials.test.ts",
  "packages/adapters/kimi-code/test/session-import.test.ts",
  "packages/adapters/kiro-cli/test/command.test.ts",
  "packages/adapters/kiro-cli/test/session-import.test.ts",
  "packages/adapters/minimax-code/test/acp-transport.test.ts",
  "packages/adapters/minimax-code/test/adapter.test.ts",
  "packages/adapters/minimax-code/test/storage.test.ts",
  "packages/adapters/omp/test/installation.test.ts",
  "packages/adapters/omp/test/omp-adapter.test.ts",
  "packages/adapters/omp/test/omp-rpc-session.test.ts",
  "packages/adapters/omp/test/omp-steer.test.ts",
  "packages/adapters/omp/test/session-import.test.ts",
  "packages/adapters/opencode/test/command.test.ts",
  "packages/adapters/opencode/test/file-change-verification.test.ts",
  "packages/adapters/opencode/test/sdk-transport.test.ts",
  "packages/adapters/opencode/test/session-import.test.ts",
  "packages/adapters/opencode/test/v2.test.ts",

  // Adapters: Pi, Qoder, Qwen Code, WorkBuddy, ZCode
  "packages/adapters/pi/test/command.test.ts",
  "packages/adapters/pi/test/pi-adapter.test.ts",
  "packages/adapters/pi/test/pi-credential-imports.test.ts",
  "packages/adapters/pi/test/pi-empty-session.test.ts",
  "packages/adapters/pi/test/pi-fast-mode.test.ts",
  "packages/adapters/pi/test/pi-file-change.test.ts",
  "packages/adapters/pi/test/pi-rpc-session.test.ts",
  "packages/adapters/pi/test/pi-session-import.test.ts",
  "packages/adapters/pi/test/pi-steer.test.ts",
  "packages/adapters/pi/test/pi-unc-launch.test.ts",
  "packages/adapters/qoder/test/qoder-session-import.test.ts",
  "packages/adapters/qoder/test/qoder-usage-statistics.test.ts",
  "packages/adapters/qwen-code/test/qwen-code-adapter.test.ts",
  "packages/adapters/qwen-code/test/qwen-history.test.ts",
  "packages/adapters/qwen-code/test/sdk-transport.test.ts",
  "packages/adapters/workbuddy-cn/test/data-consumers.test.ts",
  "packages/adapters/workbuddy/test/credential-bootstrap.test.ts",
  "packages/adapters/workbuddy/test/distributions.test.ts",
  "packages/adapters/workbuddy/test/history-derivation.test.ts",
  "packages/adapters/workbuddy/test/history-path.test.ts",
  "packages/adapters/workbuddy/test/installation.test.ts",
  "packages/adapters/workbuddy/test/plugin-delegation.test.ts",
  "packages/adapters/workbuddy/test/product-models.test.ts",
  "packages/adapters/workbuddy/test/root-isolation.test.ts",
  "packages/adapters/workbuddy/test/workbuddy-adapter.test.ts",
  "packages/adapters/zcode/test/credential-keyring.test.ts",
  "packages/adapters/zcode/test/credentials.test.ts",
  "packages/adapters/zcode/test/inspect.test.ts",
  "packages/adapters/zcode/test/installation.test.ts",
  "packages/adapters/zcode/test/transport.test.ts",
  "packages/adapters/zcode/test/usage-statistics.test.ts",
  "packages/adapters/zcode/test/verification.test.ts",
  "packages/adapters/zcode/test/workspace-directory.test.ts",

  // Console Server & Desktop Control
  "packages/console-server/test/diagnostics.test.ts",
  "packages/console-server/test/host-client.test.ts",
  "packages/console-server/test/installation.test.ts",
  "packages/console-server/test/open.test.ts",
  "packages/console-server/test/server.test.ts",
  "packages/console-server/test/services.test.ts",
  "packages/console-server/test/updates.test.ts",
  "packages/console-server/test/web-client.test.ts",
  "packages/desktop-control/test/controller-attachment-server.test.ts",
  "packages/desktop-control/test/controller-status.test.ts",
  "packages/desktop-control/test/desktop-global-state.test.ts",
  "packages/desktop-control/test/host-client-channel.test.ts",
  "packages/desktop-control/test/host-service-launch.test.ts",
  "packages/desktop-control/test/remote-project-metadata.test.ts",
  "packages/desktop-control/test/remote-session-client.test.ts",
  "packages/desktop-control/test/remote-session-history.test.ts",
  "packages/desktop-control/test/renderer-desktop-extensions.test.ts",

  // Harness shared packages
  "packages/harness-adapter/test/local-media-markdown.test.ts",
  "packages/harness-adapter/test/session-import.test.ts",
  "packages/harness-adapter/test/usage-statistics.test.ts",
  "packages/harness-broker/test/broker-capabilities.test.ts",
  "packages/harness-broker/test/broker-credits.test.ts",
  "packages/harness-broker/test/broker-fork.test.ts",
  "packages/harness-broker/test/broker-frame-size.test.ts",
  "packages/harness-broker/test/broker-lifecycle.test.ts",
  "packages/harness-broker/test/broker-recovery.test.ts",
  "packages/harness-broker/test/broker-writer-reservation.test.ts",
  "packages/harness-broker/test/harness-broker.test.ts",
  "packages/harness-plugin-files/test/desktop-extension-registry.test.ts",
  "packages/harness-plugin-files/test/desktop-extensions.test.ts",
  "packages/harness-plugin-files/test/harness-enablement.test.ts",
  "packages/harness-plugin-files/test/host-extension-legacy-migration.test.ts",
  "packages/harness-plugin-files/test/host-extensions.test.ts",
  "packages/harness-plugin-files/test/launch-settings.test.ts",
  "packages/harness-plugin-files/test/preferences.test.ts",

  // Host Runtime
  "packages/host-runtime/test/antigravity-background-lifecycle.test.ts",
  "packages/host-runtime/test/antigravity-history.test.ts",
  "packages/host-runtime/test/app-server-host-fixture.test.ts",
  "packages/host-runtime/test/app-server-host.attachments.test.ts",
  "packages/host-runtime/test/app-server-host.broker-steering.test.ts",
  "packages/host-runtime/test/app-server-host.claude.real.test.ts",
  "packages/host-runtime/test/app-server-host.projection-2.test.ts",
  "packages/host-runtime/test/app-server-host.skills.test.ts",
  "packages/host-runtime/test/app-server-host.test.ts",
  "packages/host-runtime/test/cli-credentials.test.ts",
  "packages/host-runtime/test/client-channel-official.test.ts",
  "packages/host-runtime/test/client-channel.test.ts",
  "packages/host-runtime/test/codex-engine.test.ts",
  "packages/host-runtime/test/codex-runtime-command.test.ts",
  "packages/host-runtime/test/codex-usage-plugin.test.ts",
  "packages/host-runtime/test/console-control-server.test.ts",
  "packages/host-runtime/test/credential-imports.test.ts",
  "packages/host-runtime/test/deepseek-modern-session-import.test.ts",
  "packages/host-runtime/test/delegation-cli-worktree.test.ts",
  "packages/host-runtime/test/delegation-cli.test.ts",
  "packages/host-runtime/test/delegation-project.test.ts",
  "packages/host-runtime/test/delegation-skill.test.ts",
  "packages/host-runtime/test/delegation-thread-export.test.ts",
  "packages/host-runtime/test/delegation-watch-set-store.test.ts",
  "packages/host-runtime/test/delegation-watch-store.test.ts",
  "packages/host-runtime/test/desktop-mcp-bridge.test.ts",
  "packages/host-runtime/test/desktop-shell-opener.test.ts",
  "packages/host-runtime/test/extension-github-stars.test.ts",
  "packages/host-runtime/test/external-client-parity.test.ts",
  "packages/host-runtime/test/external-clients.test.ts",
  "packages/host-runtime/test/external-thread-delete.test.ts",
  "packages/host-runtime/test/external-thread-fork.test.ts",
  "packages/host-runtime/test/external-thread-repository.test.ts",
  "packages/host-runtime/test/external-thread-rollback.test.ts",
  "packages/host-runtime/test/github-star.test.ts",
  "packages/host-runtime/test/group-cross-host-mixed.test.ts",
  "packages/host-runtime/test/group-room-host.test.ts",
  "packages/host-runtime/test/harness-display-settings.test.ts",
  "packages/host-runtime/test/harness-plugin-isolation.test.ts",
  "packages/host-runtime/test/harness-plugin-loader.test.ts",
  "packages/host-runtime/test/harness-session-import.cursor.test.ts",
  "packages/host-runtime/test/harness-session-import.test.ts",
  "packages/host-runtime/test/host-extension-manager.test.ts",
  "packages/host-runtime/test/host-inventory.test.ts",
  "packages/host-runtime/test/installed-harness-plugins.test.ts",
  "packages/host-runtime/test/launcher-url-opener.test.ts",
  "packages/host-runtime/test/local-shared-host.test.ts",
  "packages/host-runtime/test/native-account-host.test.ts",
  "packages/host-runtime/test/native-relay.test.ts",
  "packages/host-runtime/test/official-import-duplicates.test.ts",
  "packages/host-runtime/test/official-process-lifecycle.test.ts",
  "packages/host-runtime/test/official-runtime-scope.test.ts",
  "packages/host-runtime/test/prepared-session-import.test.ts",
  "packages/host-runtime/test/projectless-workspace.test.ts",
  "packages/host-runtime/test/remote-app-server-backpressure.test.ts",
  "packages/host-runtime/test/remote-app-server.test.ts",
  "packages/host-runtime/test/remote-host-cli.test.ts",
  "packages/host-runtime/test/remote-host-install.test.ts",
  "packages/host-runtime/test/remote-host-lifecycle.test.ts",
  "packages/host-runtime/test/remote-official-app-server.test.ts",
  "packages/host-runtime/test/remote-official-connection.test.ts",
  "packages/host-runtime/test/remote-peer-delegation.test.ts",
  "packages/host-runtime/test/role-store.test.ts",
  "packages/host-runtime/test/run-host-runtime.test.ts",
  "packages/host-runtime/test/runtime-log.test.ts",
  "packages/host-runtime/test/runtime-maintenance.test.ts",
  "packages/host-runtime/test/shared-thread-owner.test.ts",
  "packages/host-runtime/test/shared-threads.test.ts",
  "packages/host-runtime/test/thread-handoff.test.ts",
  "packages/host-runtime/test/thread-result-file.test.ts",
  "packages/host-runtime/test/thread-tree-watch.test.ts",
  "packages/host-runtime/test/update-coordinator.test.ts",
  "packages/host-runtime/test/usage-statistics.test.ts",
  "packages/host-runtime/test/voice-transcription.test.ts",
  "packages/host-runtime/test/web-connect-devices.test.ts",
  "packages/host-runtime/test/web-opener.test.ts",

  // Protocol, Remote Relay, Skill Library, Update Manager
  "packages/protocol-core/test/codex-local-media.test.ts",
  "packages/remote-relay/test/certificates.test.ts",
  "packages/remote-relay/test/names.test.ts",
  "packages/remote-relay/test/relay.test.ts",
  "packages/skill-library/test/library.test.ts",
  "packages/update-manager/test/distribution.test.ts",
  "packages/update-manager/test/github-cli-process.test.ts",
  "packages/update-manager/test/github-release.test.ts",
  "packages/update-manager/test/npm-registry.test.ts",
  "packages/update-manager/test/operation-state.test.ts",
  "packages/update-manager/test/runtime-metadata.test.ts",
  "packages/update-manager/test/staging.test.ts",
  "packages/update-manager/test/update-manager.test.ts",

  // Integration, Release, Tools, Web UI HMR
  "tests/integration/sidebar-browser-direct.test.ts",
  "tests/integration/web-attachment-preview.test.ts",
  "tests/integration/web-image-drive-prefix.test.ts",
  "tests/integration/web-native-media-projection.test.ts",
  "tests/integration/web-pair.test.ts",
  "tests/integration/web-remote-delivery.test.ts",
  "tests/integration/web-shared-thread-sections.test.ts",
  "tests/release/console-server-bundle.test.mjs",
  "tests/release/desktop-controller-bundle.test.mjs",
  "tests/release/host-bundle.test.mjs",
  "tests/release/node-runtime.test.mjs",
  "tests/release/npm-package.test.mjs",
  "tests/release/npm-publish.test.mjs",
  "tests/release/packagers.test.mjs",
  "tests/release/payload.test.mjs",
  "tests/release/qoder-console.test.mjs",
  "tools/gate-a/differential.test.mjs",
  "tools/gate-c/command-launch.test.mjs",
  "tools/gate-c/command.test.mjs",
  "tools/gate-c/rpc-client.test.mjs",
  "tools/gate-c/run.test.mjs",
  "tools/gate-c/synthetic-fixture.test.mjs",
  "tools/gate-claude-code/command.test.mjs",
  "tools/renderer-binding/media-path-contract.test.mjs",
  "apps/web-ui/packages/client/hmr/tests/node-half.client.spec.ts",

  // Web Node runner
  "packages/web-server/test/access-tokens-http.test.ts",
  "packages/web-server/test/access-tokens.test.ts",
  "packages/web-server/test/background-controls-http.test.ts",
  "packages/web-server/test/background-service.test.ts",
  "packages/web-server/test/ch-attachments.test.ts",
  "packages/web-server/test/ch-client-gateway.test.ts",
  "packages/web-server/test/ch-file-upload-timing.test.ts",
  "packages/web-server/test/ch-files-http.test.ts",
  "packages/web-server/test/ch-files.test.ts",
  "packages/web-server/test/ch-groups-cross-host.test.ts",
  "packages/web-server/test/ch-handoff.test.ts",
  "packages/web-server/test/ch-host-client.test.ts",
  "packages/web-server/test/ch-images-http.test.ts",
  "packages/web-server/test/ch-images.test.ts",
  "packages/web-server/test/ch-native-codex.test.ts",
  "packages/web-server/test/ch-queue-edit.test.ts",
  "packages/web-server/test/ch-thread-title.test.ts",
  "packages/web-server/test/ch-turn-diffs.test.ts",
  "packages/web-server/test/data-paths.test.ts",
  "packages/web-server/test/desktop-screenshot.test.ts",
  "packages/web-server/test/development-restart.test.ts",
  "packages/web-server/test/dropped-folders.test.ts",
  "packages/web-server/test/dsh-bundled-backend.test.ts",
  "packages/web-server/test/dsh-right-sidebar.test.ts",
  "packages/web-server/test/dsh-web-hot-loading.test.ts",
  "packages/web-server/test/dsh-web-plugin-http.test.ts",
  "packages/web-server/test/dsh-web-plugins.test.ts",
  "packages/web-server/test/file-media-http.test.ts",
  "packages/web-server/test/file-references.test.ts",
  "packages/web-server/test/host-extension-proxy.test.ts",
  "packages/web-server/test/http-server.test.ts",
  "packages/web-server/test/network-urls.test.ts",
  "packages/web-server/test/office-engine.test.ts",
  "packages/web-server/test/pack-koffi.test.ts",
  "packages/web-server/test/pack-release.test.ts",
  "packages/web-server/test/packaged-adapters.test.ts",
  "packages/web-server/test/packaged-host.test.ts",
  "packages/web-server/test/peer-attachments-http.test.ts",
  "packages/web-server/test/peer-delegation.test.ts",
  "packages/web-server/test/peer-host-manager.test.ts",
  "packages/web-server/test/peer-outbound-proxy.test.ts",
  "packages/web-server/test/peer-port-forward.test.ts",
  "packages/web-server/test/peer-request-error.test.ts",
  "packages/web-server/test/peer-ssh-askpass.test.ts",
  "packages/web-server/test/peer-ssh-config.test.ts",
  "packages/web-server/test/peer-ssh-tunnel.test.ts",
  "packages/web-server/test/peer-thread-links.test.ts",
  "packages/web-server/test/peer-update.test.ts",
  "packages/web-server/test/peer-workspace-files-http.test.ts",
  "packages/web-server/test/preview-launch.test.ts",
  "packages/web-server/test/push.test.ts",
  "packages/web-server/test/related-threads.test.ts",
  "packages/web-server/test/relay-authenticated-access.test.ts",
  "packages/web-server/test/relay-certificate-transport.test.ts",
  "packages/web-server/test/relay-certificates.test.ts",
  "packages/web-server/test/relay-client.test.ts",
  "packages/web-server/test/relay-http.test.ts",
  "packages/web-server/test/relay-operations.test.ts",
  "packages/web-server/test/relay-page-config.test.ts",
  "packages/web-server/test/relay-registration.test.ts",
  "packages/web-server/test/relay-settings-http.test.ts",
  "packages/web-server/test/relay-tls.test.ts",
  "packages/web-server/test/relay-v2-bridge.test.ts",
  "packages/web-server/test/relay-v2-migration.test.ts",
  "packages/web-server/test/remote-group-attachments.test.ts",
  "packages/web-server/test/remote-peer-attachment-flow.test.ts",
  "packages/web-server/test/remote-peer-attachments.test.ts",
  "packages/web-server/test/remote-peer-workspace-files.test.ts",
  "packages/web-server/test/remote-session-ownership.test.ts",
  "packages/web-server/test/remote-sessions.test.ts",
  "packages/web-server/test/role-avatars-http.test.ts",
  "packages/web-server/test/session-list-timing.test.ts",
  "packages/web-server/test/startup-display.test.ts",
  "packages/web-server/test/static-response.test.ts",
  "packages/web-server/test/tailscale-serve.test.ts",
  "packages/web-server/test/ui-extension-meta.test.ts",
  "packages/web-server/test/ui-extension-rpc.test.ts",
  "packages/web-server/test/ui-extensions.test.ts",
  "packages/web-server/test/voice-http.test.ts",
  "packages/web-server/test/web-assets.test.ts",
  "packages/web-server/test/web-file-paths.test.ts",
  "packages/web-server/test/web-files.test.ts",
  "packages/web-server/test/web-git.test.ts",
  "packages/web-server/test/web-hmr.test.ts",
  "packages/web-server/test/web-images.test.ts",
  "packages/web-server/test/workspace-file-actions.test.ts",
  "packages/web-server/test/workspace-video.test.ts",
  "apps/web-ui/packages/client/file-upload/test/runtime.test.ts",
]);

export const PLATFORM_TEST_MANIFEST = Object.freeze({
  sharedDirectories,
  shared,
  windowsOnly,
  macosOnly,
  linuxOnly,
});

const sharedSet = new Set(shared);
const windowsOnlySet = new Set(windowsOnly);
const macosOnlySet = new Set(macosOnly);
const linuxOnlySet = new Set(linuxOnly);
const sharedDirectoryPrefixes = sharedDirectories.map((directory) => `${directory}/`);

export function resolvePlatformTestTarget(targetPlatform) {
  if (targetPlatform) return targetPlatform;
  return process.env.CODEXHOST_PLATFORM_TESTS_TARGET || process.platform;
}

export function normalizePlatformTestPath(file, root = REPO_ROOT) {
  const normalizedInput = String(file).replaceAll("\\", "/");
  if (!path.isAbsolute(file) && !normalizedInput.startsWith("..")) {
    return normalizedInput.replace(/^\.\//, "");
  }
  const resolved = path.resolve(file);
  let relative = path.relative(root, resolved).replaceAll("\\", "/");
  if (relative.startsWith("..")) {
    const realRoot = root === REPO_ROOT ? REPO_REALPATH : safeRealpath(root);
    relative = path.relative(realRoot, safeRealpath(resolved)).replaceAll("\\", "/");
  }
  return relative.replace(/^\.\//, "");
}

/** Shared by Vitest and the Web Host's Node test runner. */
export function isPlatformTest(file, targetPlatform = resolvePlatformTestTarget()) {
  const relative = normalizePlatformTestPath(file);
  const platform = resolvePlatformTestTarget(targetPlatform);

  if (linuxOnlySet.has(relative)) return platform === "linux";
  if (windowsOnlySet.has(relative)) return platform === "win32";
  if (macosOnlySet.has(relative)) return platform === "darwin";
  if (sharedSet.has(relative)) return true;
  return sharedDirectoryPrefixes.some((prefix) => relative.startsWith(prefix));
}

/**
 * Pure summary of exact Linux / macOS / Windows test counts across Vitest and
 * Web runners. Linux represents the full-suite baseline; macOS and Windows
 * apply `isPlatformTest` (plus optional CI CLI exclusions for Vitest).
 */
export function summarizePlatformTestSelection({
  vitestFiles,
  webFiles,
  ciExcludedVitest = () => false,
}) {
  const normalizedVitest = [
    ...new Set(vitestFiles.map((file) => normalizePlatformTestPath(file))),
  ].sort();
  const normalizedWeb = [
    ...new Set(webFiles.map((file) => normalizePlatformTestPath(file))),
  ].sort();

  const selectFor = (platform) => {
    const vitest = normalizedVitest.filter(
      (file) => !ciExcludedVitest(file) && isPlatformTest(file, platform),
    );
    const web = normalizedWeb.filter((file) => isPlatformTest(file, platform));
    return {
      vitest: vitest.length,
      web: web.length,
      total: vitest.length + web.length,
      vitestFiles: vitest,
      webFiles: web,
    };
  };

  return {
    linux: {
      vitest: normalizedVitest.length,
      web: normalizedWeb.length,
      total: normalizedVitest.length + normalizedWeb.length,
      vitestFiles: normalizedVitest,
      webFiles: normalizedWeb,
    },
    darwin: selectFor("darwin"),
    win32: selectFor("win32"),
  };
}
