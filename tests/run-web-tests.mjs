import { spawnSync } from "node:child_process";
import { globSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isPlatformTest, resolvePlatformTestTarget } from "./platform-tests.mjs";

const root = path.resolve(import.meta.dirname, "..");

export const WEB_TEST_INCLUDE = [
  "packages/web-server/test/*.test.ts",
  "apps/web-ui/packages/subprocess/subprocess-local/test/*.test.ts",
  "apps/web-ui/packages/client/file-upload/test/runtime.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/section-dnd.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/workspace-reorder.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/sidebar-window.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/thread-tree.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/inverted-click.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/sidebar-keyboard.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/startup-restoration.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/session-action-capabilities.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/touch-workspace-drag.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/section-order.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/hero-recent-sessions.test.ts",
];

export function collectWebTestFiles({
  platformOnly = process.env.CODEXHOST_TEST_SCOPE === "platform",
  targetPlatform = resolvePlatformTestTarget(),
} = {}) {
  return globSync(WEB_TEST_INCLUDE, { cwd: root })
    .map((file) => path.join(root, file))
    .filter((file) => !platformOnly || isPlatformTest(file, targetPlatform));
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun()) {
  const files = collectWebTestFiles();

  // Node's test runner with no file arguments would discover unrelated suites.
  if (!files.length) throw new Error("No Web Host tests selected");

  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--test", ...process.argv.slice(2), ...files],
    {
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
