import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  isPlatformTest,
  normalizePlatformTestPath,
  PLATFORM_TEST_MANIFEST,
  resolvePlatformTestTarget,
  summarizePlatformTestSelection,
} from "../tests/platform-tests.mjs";
import { collectWebTestFiles } from "../tests/run-web-tests.mjs";
import { vitestBaseExclude, vitestInclude } from "../tests/vitest.config.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function matchGlobPattern(filePath, pattern) {
  const normalized = filePath.replaceAll("\\", "/");
  if (pattern.endsWith("/**")) {
    return normalized.startsWith(pattern.slice(0, -2));
  }
  return normalized === pattern;
}

function discoverVitestFiles() {
  return [
    ...new Set(
      globSync(vitestInclude, { cwd: REPO_ROOT, exclude: (name) => name === "node_modules" }).map(
        (file) => file.replaceAll("\\", "/"),
      ),
    ),
  ]
    .filter((file) => !vitestBaseExclude.some((pattern) => matchGlobPattern(file, pattern)))
    .sort();
}

function discoverWebFiles() {
  return collectWebTestFiles({ platformOnly: false })
    .map((file) => normalizePlatformTestPath(file, REPO_ROOT))
    .sort();
}

function extractCrossPlatformCiExcludes() {
  const workflow = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
  const stepMatch = workflow.match(
    /- name:\s*Test TypeScript \(cross-platform\)[\s\S]*?(?=\n\s*- name:|\n  [a-z0-9-]+:|$)/,
  );
  expect(
    stepMatch,
    "Expected cross-platform TS test step in .github/workflows/ci.yml",
  ).toBeTruthy();
  const excludes = [...stepMatch[0].matchAll(/--exclude\s+['"]([^'"]+)['"]/g)].map(
    (match) => match[1],
  );
  expect(excludes.length).toBeGreaterThan(0);
  return excludes;
}

describe("platform-tests manifest guards", () => {
  const originalTargetEnv = process.env.CODEXHOST_PLATFORM_TESTS_TARGET;

  afterEach(() => {
    if (originalTargetEnv === undefined) {
      delete process.env.CODEXHOST_PLATFORM_TESTS_TARGET;
    } else {
      process.env.CODEXHOST_PLATFORM_TESTS_TARGET = originalTargetEnv;
    }
  });

  it("keeps all explicit entries and directory rules valid, unique, non-overlapping, and runner-owned", () => {
    const { sharedDirectories, shared, windowsOnly, macosOnly, linuxOnly } = PLATFORM_TEST_MANIFEST;
    const vitestFiles = discoverVitestFiles();
    const webFiles = discoverWebFiles();
    const allDiscovered = new Set([...vitestFiles, ...webFiles]);

    // Directory rules exist and own at least one discovered test file.
    expect(new Set(sharedDirectories).size).toBe(sharedDirectories.length);
    for (const directory of sharedDirectories) {
      expect(existsSync(path.join(REPO_ROOT, directory)), `Missing directory: ${directory}`).toBe(
        true,
      );
      const owned = [...allDiscovered].filter((file) => file.startsWith(`${directory}/`));
      expect(owned.length, `Directory matches no discovered test: ${directory}`).toBeGreaterThan(0);
    }

    const buckets = [
      ["shared", shared],
      ["windowsOnly", windowsOnly],
      ["macosOnly", macosOnly],
      ["linuxOnly", linuxOnly],
    ];

    const seen = new Map();
    for (const [bucketName, entries] of buckets) {
      const unique = new Set(entries);
      expect(unique.size, `Duplicate path found in ${bucketName}`).toBe(entries.length);

      for (const entry of entries) {
        expect(entry, `Path must use POSIX separators: ${entry}`).not.toContain("\\");
        expect(existsSync(path.join(REPO_ROOT, entry)), `Missing test file: ${entry}`).toBe(true);
        expect(
          allDiscovered.has(entry),
          `Manifest entry is not discovered by Vitest or Web runner: ${entry}`,
        ).toBe(true);
        expect(
          seen.has(entry),
          `Conflicting manifest entry in ${bucketName} and ${seen.get(entry)}: ${entry}`,
        ).toBe(false);
        seen.set(entry, bucketName);
      }
    }

    // No redundant `shared` entry already covered by `sharedDirectories`.
    const redundantShared = shared.filter((entry) =>
      sharedDirectories.some((directory) => entry.startsWith(`${directory}/`)),
    );
    expect(redundantShared).toEqual([]);

    // `linuxOnly` exists solely to carve Linux-only tests out of `sharedDirectories`.
    const orphanLinuxOnly = linuxOnly.filter(
      (entry) => !sharedDirectories.some((directory) => entry.startsWith(`${directory}/`)),
    );
    expect(orphanLinuxOnly).toEqual([]);
  });

  it("never conflicts with secondary-platform Vitest --exclude patterns in CI", () => {
    const ciExcludes = extractCrossPlatformCiExcludes();
    const vitestFiles = discoverVitestFiles();
    const { shared, windowsOnly, macosOnly } = PLATFORM_TEST_MANIFEST;
    const explicitSecondary = [...shared, ...windowsOnly, ...macosOnly];

    const explicitConflicts = explicitSecondary.filter((entry) =>
      ciExcludes.some((pattern) => matchGlobPattern(entry, pattern)),
    );
    expect(explicitConflicts).toEqual([]);

    for (const platform of ["darwin", "win32"]) {
      const selectedVitest = vitestFiles.filter((file) => isPlatformTest(file, platform));
      const selectedConflicts = selectedVitest.filter((file) =>
        ciExcludes.some((pattern) => matchGlobPattern(file, pattern)),
      );
      expect(selectedConflicts, `CI --exclude conflicts on ${platform}`).toEqual([]);
    }
  });

  it("selects all historical OS regression anchors, rescued files, and added real network tests", () => {
    const sharedAnchors = [
      // Four rescued real OS regression files
      "packages/adapters/pi/test/pi-fast-mode.test.ts",
      "packages/adapters/pi/test/pi-empty-session.test.ts",
      "packages/host-runtime/test/harness-display-settings.test.ts",
      "packages/host-runtime/test/role-store.test.ts",
      // Five newly added real network/OS tests
      "packages/desktop-control/test/controller-attachment-server.test.ts",
      "packages/web-server/test/http-server.test.ts",
      "packages/web-server/test/relay-client.test.ts",
      "packages/web-server/test/relay-authenticated-access.test.ts",
      "packages/web-server/test/relay-tls.test.ts",
      // Historical cross-platform OS regression anchors
      "packages/adapters/deepseek-harness/test/modern/deepseek-harness-adapter.test.ts",
      "packages/adapters/antigravity/test/native-clone.test.ts",
      "packages/adapters/minimax-code/test/acp-transport.test.ts",
      "packages/adapters/minimax-code/test/adapter.test.ts",
      "packages/adapters/minimax-code/test/storage.test.ts",
      "packages/adapters/acp/test/process-lifecycle.test.ts",
      "packages/mapping-store/test/index.test.ts",
      "packages/web-server/test/peer-host-manager.test.ts",
      "packages/web-server/test/web-git.test.ts",
      "tools/dev-desktop/build-process.test.mjs",
    ];

    for (const file of sharedAnchors) {
      expect(isPlatformTest(file, "win32"), `${file} should run on win32`).toBe(true);
      expect(isPlatformTest(file, "darwin"), `${file} should run on darwin`).toBe(true);
    }

    const windowsOnlyAnchors = [
      "packages/harness-discovery/test/resolve.test.ts",
      "packages/mapping-store/test/windows-lock.test.ts",
      "packages/host-runtime/test/remote-control-app-server.test.ts",
      "packages/host-runtime/test/harness-display-settings.windows.test.ts",
    ];
    for (const file of windowsOnlyAnchors) {
      expect(isPlatformTest(file, "win32"), `${file} should run on win32`).toBe(true);
      expect(isPlatformTest(file, "darwin"), `${file} should skip on darwin`).toBe(false);
    }

    const macosOnlyAnchors = [
      "packages/host-runtime/test/remote-official-socket-link.test.ts",
      "packages/adapters/claude-code/test/user-shell-environment.test.ts",
      "tests/release/macos-shell-bundle.test.mjs",
    ];
    for (const file of macosOnlyAnchors) {
      expect(isPlatformTest(file, "darwin"), `${file} should run on darwin`).toBe(true);
      expect(isPlatformTest(file, "win32"), `${file} should skip on win32`).toBe(false);
    }

    // Linux-only file carved out of `packages/mapping-store/test` directory rule.
    expect(isPlatformTest("packages/mapping-store/test/linux-lock.test.ts", "win32")).toBe(false);
    expect(isPlatformTest("packages/mapping-store/test/linux-lock.test.ts", "darwin")).toBe(false);
    expect(isPlatformTest("packages/mapping-store/test/linux-lock.test.ts", "linux")).toBe(true);

    // Non-OS loopback fixture tests deliberately kept on Linux full suite only.
    const excludedLoopbackFixtures = [
      "packages/host-runtime/test/delegation-cli-environment.test.ts",
      "packages/web-server/test/browser-websocket.test.ts",
    ];
    for (const file of excludedLoopbackFixtures) {
      expect(isPlatformTest(file, "win32"), `${file} should not run on win32`).toBe(false);
      expect(isPlatformTest(file, "darwin"), `${file} should not run on darwin`).toBe(false);
    }
  });

  it("supports absolute, backslash, and CODEXHOST_PLATFORM_TESTS_TARGET overrides", () => {
    const winOnlyPath = "packages/harness-discovery/test/resolve.test.ts";
    const absolutePath = path.join(REPO_ROOT, winOnlyPath);
    const backslashPath = winOnlyPath.replaceAll("/", "\\");

    process.env.CODEXHOST_PLATFORM_TESTS_TARGET = "win32";
    expect(resolvePlatformTestTarget()).toBe("win32");
    expect(isPlatformTest(absolutePath)).toBe(true);
    expect(isPlatformTest(backslashPath)).toBe(true);

    process.env.CODEXHOST_PLATFORM_TESTS_TARGET = "darwin";
    expect(resolvePlatformTestTarget()).toBe("darwin");
    expect(isPlatformTest(absolutePath)).toBe(false);
    expect(isPlatformTest(absolutePath, "win32")).toBe(true);
  });

  it("computes consistent Linux / macOS / Windows file counts via pure summary helper", () => {
    const ciExcludes = extractCrossPlatformCiExcludes();
    const vitestFiles = discoverVitestFiles();
    const webFiles = discoverWebFiles();
    const summary = summarizePlatformTestSelection({
      vitestFiles,
      webFiles,
      ciExcludedVitest: (file) => ciExcludes.some((pattern) => matchGlobPattern(file, pattern)),
    });

    expect(summary.linux.vitest).toBe(vitestFiles.length);
    expect(summary.linux.web).toBe(webFiles.length);
    expect(summary.linux.total).toBe(vitestFiles.length + webFiles.length);

    // Secondary platforms are strict subsets of the full suite and differ by windowsOnly vs macosOnly.
    expect(summary.darwin.vitest).toBeGreaterThan(0);
    expect(summary.win32.vitest).toBeGreaterThan(0);
    expect(summary.darwin.vitest).toBeLessThan(summary.linux.vitest);
    expect(summary.win32.vitest).toBeLessThan(summary.linux.vitest);
    expect(summary.darwin.web).toBeGreaterThan(0);
    expect(summary.win32.web).toBe(summary.darwin.web);
    expect(summary.darwin.vitest - summary.win32.vitest).toBe(
      PLATFORM_TEST_MANIFEST.macosOnly.length - PLATFORM_TEST_MANIFEST.windowsOnly.length,
    );
  });
});
