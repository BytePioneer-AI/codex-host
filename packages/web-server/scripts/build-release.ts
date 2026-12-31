/** Build release Web resources without touching the standalone packed distribution. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  packReleaseWeb,
  packReleaseWebShared,
  packReleaseWebTargetDependencies,
} from "../src/pack-release.ts";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    platform: { type: "string" },
    architecture: { type: "string" },
    "platform-deps-output": { type: "string" },
    targets: { type: "string" },
  },
});

const sharedMode = Boolean(values["platform-deps-output"] || values.targets);
if (sharedMode) {
  if (!values.output || !values["platform-deps-output"] || !values.targets) {
    throw new Error(
      "Expected --output <app-directory> --platform-deps-output <dir> --targets <platform-arch,...>",
    );
  }
} else if (!values.output || !values.platform || !values.architecture) {
  throw new Error("Expected --output <app-directory> --platform <platform> --architecture <arch>");
}

const root = resolve(import.meta.dirname, "../../..");
const browserBuild = mkdtempSync(join(tmpdir(), "codexhost-release-browser-"));
try {
  execFileSync(
    process.execPath,
    [
      "--max-old-space-size=4096",
      "--import",
      "tsx",
      "apps/web-ui/scripts/build.ts",
      "--output",
      browserBuild,
    ],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
  if (sharedMode) {
    await packReleaseWebShared({
      root,
      app: resolve(values.output!),
      browserBuild,
    });
    const platformDepsRoot = resolve(values["platform-deps-output"]!);
    const targets = values
      .targets!.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const dash = entry.indexOf("-");
        if (dash <= 0 || dash === entry.length - 1) {
          throw new Error(`Invalid shared Web target: ${entry}`);
        }
        return {
          key: entry,
          platform: entry.slice(0, dash),
          architecture: entry.slice(dash + 1),
        };
      });
    if (targets.length === 0) throw new Error("--targets must specify at least one platform-arch");
    await Promise.all(
      targets.map(({ key, platform, architecture }) =>
        packReleaseWebTargetDependencies({
          root,
          dependencies: join(platformDepsRoot, key, "node_modules"),
          platform,
          architecture,
        }),
      ),
    );
  } else {
    await packReleaseWeb({
      root,
      app: resolve(values.output!),
      browserBuild,
      platform: values.platform!,
      architecture: values.architecture!,
    });
  }
} finally {
  rmSync(browserBuild, { recursive: true, force: true });
}
