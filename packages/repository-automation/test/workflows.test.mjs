import { readFile } from "node:fs/promises";
import path from "node:path";
import { format } from "prettier";
import { describe, expect, it } from "vitest";
import { CI_JOBS } from "../src/policy.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const read = (file) => readFile(path.join(root, file), "utf8");

describe("workflow and form contracts", () => {
  it.each([
    ".github/workflows/ci.yml",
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

  it("builds both macOS targets on Apple Silicon runners", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toMatch(
      /- target: macos-arm64\s+runner: macos-15\s+rustTarget: aarch64-apple-darwin/u,
    );
    expect(workflow).toMatch(
      /- target: macos-x64\s+runner: macos-15\s+rustTarget: x86_64-apple-darwin/u,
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
    expect(packageJob).toContain("apps/desktop-shell/src-tauri -> target");
    expect(packageJob).toContain("shared-key: release-${{ matrix.target }}");
    expect(packageJob).toContain("save-if: ${{ github.ref == 'refs/heads/main' }}");
    expect(packageJob).toContain("cache-on-failure: false");
    expect(packageJob).toContain('HOMEBREW_NO_AUTO_UPDATE: "1"');
    expect(packageJob).toContain("name: release-shared-js");
    expect(packageJob.match(/--reuse-shared-js build\/shared-js/gu)).toHaveLength(4);
  });

  it("cancels superseded PR runs without cancelling main release evidence", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toContain(
      "group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}",
    );
    expect(workflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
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
      6,
    );
    expect(
      workflow.match(/ref: \$\{\{ needs\.prepare\.outputs\.automation_sha \}\}/gu),
    ).toHaveLength(4);
    expect(workflow.match(/await verifyRelease\(/gu)).toHaveLength(2);
    expect(workflow).toContain("release-evidence.json");
    expect(workflow).toContain("timeout-minutes: 35");
    expect(workflow).toContain("waitForCi: true");
  });
});
