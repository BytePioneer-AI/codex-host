import { readFile } from "node:fs/promises";
import path from "node:path";
import { format } from "prettier";
import { describe, expect, it } from "vitest";
import { CI_JOBS } from "../src/policy.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const read = (file) => readFile(path.join(root, file), "utf8");

describe("workflow and form contracts", () => {
  it.each([
    ".github/workflows/android-apk.yml",
    ".github/workflows/build-electron-runtime.yml",
    ".github/workflows/ci.yml",
    ".github/workflows/ios-testflight.yml",
    ".github/workflows/repository-maintenance.yml",
    ".github/workflows/release-packages.yml",
    ".github/workflows/sync-cnb-release.yml",
    ".github/ISSUE_TEMPLATE/bug_report.yml",
    ".github/ISSUE_TEMPLATE/feature_request.yml",
    ".github/ISSUE_TEMPLATE/question.yml",
    ".github/ISSUE_TEMPLATE/config.yml",
  ])("parses %s as YAML", async (file) => {
    await expect(format(await read(file), { parser: "yaml" })).resolves.toBeTypeOf("string");
  });

  it("retains human-readable Issue forms with unique field IDs", async () => {
    for (const name of ["bug_report", "feature_request", "question"]) {
      const source = await read(`.github/ISSUE_TEMPLATE/${name}.yml`);
      const ids = [...source.matchAll(/^\s+id: (\S+)$/gmu)].map((match) => match[1]);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("keeps CI job names synchronized with the actual matrix", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toContain("name: Check ${{ matrix.os }}");
    for (const name of CI_JOBS.filter((value) => value !== "Check Linux ARM64")) {
      expect(workflow).toContain(`- ${name.slice("Check ".length)}\n`);
    }
    expect(workflow).toContain("name: Check Linux ARM64");
  });

  it("builds both macOS targets on a single Apple Silicon runner", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toMatch(
      /- target: macos\s+targets: "macos-arm64 macos-x64"\s+runner: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.macos_runner \|\| 'macos-26' \}\}\s+rustTarget: aarch64-apple-darwin,x86_64-apple-darwin/u,
    );
  });

  it("prebuilds shared JS once on Ubuntu and keeps package runners free of npm ci and npm cache", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    const sharedJs = workflow.slice(
      workflow.indexOf("  build-js-shared:"),
      workflow.indexOf("  package:"),
    );
    const packageJob = workflow.slice(
      workflow.indexOf("  package:"),
      workflow.indexOf("  publish-npm:"),
    );

    expect(sharedJs).toContain("needs: prepare");
    expect(sharedJs).toContain("runs-on: ubuntu-latest");
    expect(sharedJs).toContain("cache: npm");
    expect(sharedJs).toContain("npm ci");
    expect(sharedJs).toContain(
      "node scripts/release/build-shared-js.mjs --output build/shared-js --skip-prereqs",
    );
    expect(sharedJs).toContain("name: release-shared-js");
    expect(sharedJs).not.toContain("npm install --global npm@");

    expect(packageJob).toContain("needs: [prepare, build-js-shared]");
    expect(packageJob).not.toContain("cache: npm");
    expect(packageJob).not.toContain("npm ci");
    expect(packageJob).not.toContain("npm install --global npm@");
    expect(packageJob).not.toContain("npm run build:typescript");
    expect(packageJob).toContain("if: runner.os != 'Linux'");
    expect(packageJob).toContain(
      "uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3",
    );
    expect(packageJob).not.toContain("apps/desktop-shell/src-tauri");
    expect(packageJob).toContain('--electron-runtime-dir "build/electron-runtime/${TARGET}"');
    expect(packageJob).toContain("shared-key: release-${{ matrix.target }}");
    expect(packageJob).toContain(
      "save-if: ${{ github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v') }}",
    );
    expect(packageJob).toContain("cache-on-failure: false");
    expect(packageJob).toContain('HOMEBREW_NO_AUTO_UPDATE: "1"');
    expect(packageJob).toContain("name: release-shared-js");
    expect(packageJob.match(/--reuse-shared-js build\/shared-js/gu)).toHaveLength(4);
  });

  it("cancels superseded PR and push runs while isolating manual and scheduled runs", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toContain(
      "group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.event_name == 'push' && format('push-{0}', github.ref) || github.run_id }}",
    );
    expect(workflow).toContain(
      "cancel-in-progress: ${{ github.event_name == 'pull_request' || github.event_name == 'push' }}",
    );
  });

  it("skips docs-only main pushes and gates cross-platform matrices to native changes, schedule, or manual dispatch", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toMatch(
      /push:\s+branches:\s+- main\s+paths-ignore:\s+- "docs\/\*\*"\s+- "\*\*\/\*\.md"/u,
    );
    expect(workflow).toMatch(/schedule:\s+- cron: "0 18 \* \* \*"/u);
    expect(workflow).toContain(
      "if: steps.draft.outputs.is_draft != 'true' && github.event_name != 'workflow_dispatch' && github.event_name != 'schedule'",
    );
    expect(workflow).toContain(
      '[ "${{ github.event_name }}" = "workflow_dispatch" ] || [ "${{ github.event_name }}" = "schedule" ]',
    );
    expect(workflow).toContain("apps/desktop-shell/");
    expect(workflow).toContain(String.raw`\.github/workflows/(ci|release-packages)\.yml`);

    const checkJob = workflow.slice(
      workflow.indexOf("  check:"),
      workflow.indexOf("  check-linux-arm64:"),
    );
    const arm64Job = workflow.slice(workflow.indexOf("  check-linux-arm64:"));
    expect(checkJob).toContain(
      "(needs.changes.outputs.rust == 'true' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')",
    );
    expect(arm64Job).toContain(
      "(needs.changes.outputs.rust == 'true' || github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.platform == 'all'))",
    );
  });

  it("restricts Android APK pushes to main and configures concurrency on mobile workflows", async () => {
    const android = await read(".github/workflows/android-apk.yml");
    expect(android).toMatch(/push:\s+branches:\s+- main\s+paths:/u);
    expect(android).toContain(
      "group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.event_name == 'push' && format('push-{0}', github.ref) || github.run_id }}",
    );
    expect(android).toContain(
      "cancel-in-progress: ${{ github.event_name == 'pull_request' || github.event_name == 'push' }}",
    );

    const ios = await read(".github/workflows/ios-testflight.yml");
    expect(ios).toContain(
      "group: ${{ github.event_name == 'pull_request' && format('ios-testflight-pr-{0}', github.event.pull_request.number) || 'ios-testflight-release' }}",
    );
    expect(ios).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  });

  it("runs write-capable maintenance only with trusted code and no dependency installation", async () => {
    const workflow = await read(".github/workflows/repository-maintenance.yml");
    expect(workflow).toContain("pull_request_target:");
    expect(workflow).toContain("types: [completed]");
    expect(workflow).not.toMatch(/^ {2}(?:issues|issue_comment|status|schedule):/mu);
    expect(workflow).not.toContain("CodeRabbit");
    expect(workflow).not.toContain("  pull_request:");
    expect(workflow).not.toContain("  pull_request_review:");
    expect(workflow).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).not.toContain("contents: write");
    expect(workflow).not.toMatch(
      /npm (?:ci|install)|OPENAI_API_KEY|gh pr merge|convertPullRequestToDraft/u,
    );
    expect(workflow).not.toMatch(/github\.event\.(?:issue|pull_request)\.(?:body|title)/u);
  });

  it("publishes GitHub installers in parallel with npm while preserving release prerequisites", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toContain("skip_npm:");
    expect(workflow).toContain("if: github.event_name != 'workflow_dispatch' || !inputs.skip_npm");
    const publishRelease = workflow.slice(workflow.indexOf("  publish-release:"));
    expect(publishRelease).toContain("needs.prepare.result == 'success'");
    expect(publishRelease).toContain("needs.package.result == 'success'");
    expect(publishRelease).toContain("needs: [prepare, package, android-apk, relay-v2-binaries]");
    expect(publishRelease).not.toContain("needs.publish-npm.result");
    expect(publishRelease).toContain("await verifyRelease(");
  });

  it("defaults CI skipping to true while still supporting explicit manual CI validation", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toMatch(
      /skip_ci:\s+description: [^\n]+\s+required: false\s+default: true\s+type: boolean/u,
    );
    expect(workflow).toContain(
      "SKIP_CI: ${{ github.event_name != 'workflow_dispatch' || inputs.skip_ci }}",
    );
    expect(workflow).toContain("skipCi: process.env.SKIP_CI === 'true'");
    expect(workflow).toContain("ci_skipped: result.ciSkipped");
    expect(workflow).toContain("ci_skipped: ${{ steps.release.outputs.ci_skipped }}");
    expect(
      workflow.match(/CI_SKIPPED: \$\{\{ needs\.prepare\.outputs\.ci_skipped \}\}/gu),
    ).toHaveLength(2);
    expect(workflow.match(/skipCi: process\.env\.CI_SKIPPED === 'true'/gu)).toHaveLength(2);
    expect(workflow).toContain(
      "core.warning('CI validation was skipped for this release (skip_ci=true).')",
    );
  });

  it("pins external Actions and release build/publish checkouts to immutable SHAs", async () => {
    for (const file of [
      ".github/workflows/build-electron-runtime.yml",
      ".github/workflows/repository-maintenance.yml",
      ".github/workflows/release-packages.yml",
      ".github/workflows/sync-cnb-release.yml",
    ]) {
      const workflow = await read(file);
      for (const [, reference] of workflow.matchAll(/uses: (\S+)/gu))
        expect(reference).toMatch(/@[a-f0-9]{40}$/u);
    }
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).not.toContain("ref: ${{ needs.prepare.outputs.tag }}");
    expect(workflow.match(/ref: \$\{\{ needs\.prepare\.outputs\.commit_sha \}\}/gu)).toHaveLength(
      8,
    );
    expect(
      workflow.match(/ref: \$\{\{ needs\.prepare\.outputs\.automation_sha \}\}/gu),
    ).toHaveLength(5);
    expect(workflow.match(/await verifyRelease\(/gu)).toHaveLength(2);
    expect(workflow).toContain("release-evidence.json");
    expect(workflow).toContain("timeout-minutes: 35");
    expect(workflow).toContain("waitForCi: true");
  });

  it("enforces immutable Electron skeleton releases, strict macOS signing/notarization gates, and digest-keyed runtime caching", async () => {
    const [runtimeWorkflow, releaseWorkflow] = await Promise.all([
      read(".github/workflows/build-electron-runtime.yml"),
      read(".github/workflows/release-packages.yml"),
    ]);

    // P1-7: Never overwrite published Electron runtime skeletons with --clobber.
    expect(runtimeWorkflow).not.toContain("--clobber");
    expect(runtimeWorkflow).not.toContain("gh release upload");
    expect(runtimeWorkflow).toContain('if gh release view "$RELEASE_TAG"');
    expect(runtimeWorkflow).toContain("Published Electron runtime skeletons are immutable");
    expect(runtimeWorkflow).toContain("verifyBuiltElectronRuntimeArchive");
    expect(runtimeWorkflow).toContain("expectedRuntimeVersion: process.env.RUNTIME_VERSION");
    expect(runtimeWorkflow).not.toContain("verifyElectronRuntimeArchive");
    expect(runtimeWorkflow).not.toContain("allowUnpinned: true");
    expect(runtimeWorkflow).toContain("formatElectronRuntimeConfigPinSnippet");

    // P1-8: Formal macOS skeleton release forbids ad-hoc fallback and skip_notarize, requires default branch and valid runtime_version, and runs full verification.
    expect(runtimeWorkflow).toContain('if [[ "$WORKFLOW_REF" != "refs/heads/${DEFAULT_BRANCH}" ]]');
    expect(runtimeWorkflow).toContain(
      'if [[ "$DRY_RUN" != "true" && "$WORKFLOW_REF" != "refs/heads/${DEFAULT_BRANCH}" ]]',
    );
    expect(runtimeWorkflow).toContain(
      "if (!/^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z._-]+)?$/.test(runtimeVersion))",
    );
    expect(
      runtimeWorkflow.match(
        /if \[\[ ! "\$RUNTIME_VERSION" =~ \^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\(-\[0-9A-Za-z\._-\]\+\)\?\$ \]\]; then/gu,
      ),
    ).toHaveLength(2);
    expect(runtimeWorkflow).toContain(
      'if [[ "$DRY_RUN" != "true" && "$SKIP_NOTARIZE" == "true" ]]',
    );
    expect(runtimeWorkflow).toContain(
      'if [[ "$DRY_RUN" == "true" && "${#missing[@]}" -eq "${#required[@]}" ]]',
    );
    expect(runtimeWorkflow).toContain(
      "CODEXHOST_REQUIRE_MACOS_DEVELOPER_ID: ${{ !inputs.dry_run && runner.os == 'macOS' && '1' || '0' }}",
    );
    expect(runtimeWorkflow).toContain(
      "if: ${{ !inputs.dry_run && !inputs.skip_notarize && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) }}",
    );
    expect(runtimeWorkflow).toContain("xcrun notarytool submit");
    expect(runtimeWorkflow).toContain('"$NOTARY_STATUS" != "Accepted"');
    expect(runtimeWorkflow).toContain('xcrun stapler staple "$APP_BUNDLE"');
    expect(runtimeWorkflow).toContain('xcrun stapler validate "$APP_BUNDLE"');
    expect(runtimeWorkflow).toContain(
      '/usr/bin/codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE"',
    );
    expect(runtimeWorkflow).toContain('/usr/sbin/spctl --assess --type exec -vv "$APP_BUNDLE"');
    expect(runtimeWorkflow).toContain("Authenticode signing not yet configured");

    // P1-7: Release workflow verifies pinned sha256/size and keys Actions cache on digest + config hash.
    expect(releaseWorkflow).toContain("getPinnedElectronRuntimeIntegrity");
    expect(releaseWorkflow).toContain("verifyElectronRuntimeArchive");
    expect(releaseWorkflow).toContain("requirePinned: true");
    expect(releaseWorkflow).toContain(
      'cacheKeyParts.push(`${entry.key}-${pinned.pinned ? pinned.sha256 : "unpinned"}`);',
    );
    expect(releaseWorkflow).toContain(
      "key: electron-runtime-${{ steps.electron-runtime.outputs.runtime_version }}-${{ steps.electron-runtime.outputs.cache_key }}-${{ hashFiles('scripts/release/electron-runtime-config.json') }}",
    );
    expect(
      releaseWorkflow.match(/CODEXHOST_REQUIRE_ELECTRON_RUNTIME_INTEGRITY: "1"/gu),
    ).toHaveLength(2);
  });
});
