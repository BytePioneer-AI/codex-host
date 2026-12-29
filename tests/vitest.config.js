import { globSync } from "node:fs";
import path from "node:path";

import { configDefaults, defineConfig } from "vitest/config";

import { isPlatformTest, resolvePlatformTestTarget } from "./platform-tests.mjs";

const root = path.resolve(import.meta.dirname, "..");

export const vitestInclude = [
  "packages/**/test/**/*.test.ts",
  "apps/desktop-shell/test/**/*.test.ts",
  "tests/integration/**/*.test.ts",
  "apps/web-ui/apps/web/test/*.test.ts",
  "apps/web-ui/packages/api/session-controller/test/archived-query.test.ts",
  "apps/web-ui/packages/api/session-controller/test/prompt-delivery.test.ts",
  "apps/web-ui/packages/api/session-controller/test/session-open-error.test.ts",
  "apps/web-ui/packages/api/workspace-controller/test/thread-sections.test.ts",
  "apps/web-ui/packages/client/connection/test/*.test.ts",
  "apps/web-ui/packages/client/resources/test/*.test.ts",
  "apps/web-ui/packages/client/shortcuts/test/*.test.ts",
  "apps/web-ui/packages/client/ui-attachment/test/*.test.ts",
  "apps/web-ui/packages/client/ui-chat/test/*.test.ts",
  "apps/web-ui/packages/client/ui-codexhost/test/*.test.ts",
  "apps/web-ui/packages/client/ui-conversation/test/*.test.ts",
  "apps/web-ui/packages/client/ui-input-trigger/test/*.test.ts",
  "apps/web-ui/packages/client/ui-layout/test/*.test.ts",
  "apps/web-ui/packages/client/ui-model-selection/test/*.test.ts",
  "apps/web-ui/packages/client/ui-primitives/test/*.test.ts",
  "apps/web-ui/packages/client/ui-renderer/test/*.test.ts",
  "apps/web-ui/packages/client/ui-session/test/*.test.ts",
  "apps/web-ui/packages/client/ui-settings-general/test/*.test.ts",
  "apps/web-ui/packages/client/ui-sidebar/test/*.test.ts",
  "apps/web-ui/packages/client/ui-sidebar-browser/test/*.test.ts",
  "apps/web-ui/packages/client/ui-sidebar-documentpreview/test/*.test.ts",
  "apps/web-ui/packages/client/ui-sidebar-files/test/*.test.ts",
  "apps/web-ui/packages/client/ui-sidebar-right/test/*.test.ts",
  "apps/web-ui/packages/client/ui-theme/test/*.test.ts",
  "apps/web-ui/packages/client/ui-tool/test/*.test.ts",
  "apps/web-ui/packages/client/ui-user-questions/test/*.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/activity-view.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/delegated-completion-ack.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/navigation-history.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/project-link-copy.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/project-move.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/recent-visits.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/relative-time-clock.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/session-menu-groups.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/sidebar-hover.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/thread-tree-reveal.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/workspace-open-folder.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/workspace-picker-search.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/workspace-rename.test.ts",
  "apps/web-ui/packages/client/web/test/*.test.ts",
  "apps/web-ui/packages/client/hmr/tests/*.spec.ts",
  "packages/repository-automation/test/**/*.test.mjs",
  "tests/release/**/*.test.mjs",
  "tools/**/*.test.mjs",
];

export const vitestBaseExclude = [
  "packages/web-server/test/**",
  // Native service tests use Node's runner after building the Rust Launcher.
  "packages/host-runtime/test/native/**",
];

// CODEXHOST_TEST_SCOPE=platform runs only platform-sensitive files. Secondary
// OS lanes (macOS and Windows) use it; Linux x64 covers pure-logic files.
// Linux ARM64 CI runs native checks and package smoke instead of TS tests.
function platformIndependentFiles(targetPlatform = resolvePlatformTestTarget()) {
  return globSync(vitestInclude, { cwd: root, exclude: (name) => name === "node_modules" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !isPlatformTest(path.join(root, file), targetPlatform));
}

const platformOnly = process.env.CODEXHOST_TEST_SCOPE === "platform";

export default defineConfig({
  root,
  test: {
    environment: "node",
    // Unit tests are hermetic: extension downloads now honor the developer's proxy environment,
    // so the shared vitest run neutralizes the proxy names (blank reads as unset) instead of
    // letting a proxied machine redirect stubbed-network tests through a live proxy.
    env: Object.fromEntries(
      [
        "http_proxy",
        "HTTP_PROXY",
        "https_proxy",
        "HTTPS_PROXY",
        "all_proxy",
        "ALL_PROXY",
        "no_proxy",
        "NO_PROXY",
        "node_use_env_proxy",
        "NODE_USE_ENV_PROXY",
      ].map((name) => [name, ""]),
    ),
    // Allow explicit `?raw` CSS text imports (e.g. renderer-extension stylesheet regression tests)
    // without enabling full CSS/PostCSS processing for regular `.css` imports.
    css: { include: [/[?&]raw(?:&|$)/u] },
    include: vitestInclude,
    // Imported DSH packages expose their TypeScript sources; Vite must transform
    // them instead of handing them to Node's native loader.
    server: { deps: { inline: [/@deepseek-ai\//] } },
    // The Web Host owns Node test-runner suites, invoked by npm run test:web.
    exclude: [
      ...configDefaults.exclude,
      ...vitestBaseExclude,
      ...(platformOnly ? platformIndependentFiles() : []),
    ],
    // Hosted Windows runners (4 vCPUs + real-time scanning) contend heavily on
    // disk fsync and child process spawns at 4 workers, pushing unrelated
    // suites past 20s. Cap Windows at 2 workers with higher timeouts while
    // keeping Linux/macOS defaults tight so real hangs still fail fast.
    maxWorkers: process.platform === "win32" ? 2 : 4,
    passWithNoTests: false,
    ...(process.platform === "win32" ? { testTimeout: 45_000, hookTimeout: 45_000 } : {}),
  },
});
