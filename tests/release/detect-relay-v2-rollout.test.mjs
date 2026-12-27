import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  classifyRelayV2Changes,
  detectRelayV2Rollout,
  extractPublishedStableReleaseTags,
  parseDetectArguments,
  selectPreviousStableTag,
  writeGithubOutput,
} from "../../scripts/release/detect-relay-v2-rollout.mjs";

const tempDirs = [];

async function makeTempDir(prefix = "codexhost-detect-relay-") {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

describe("scripts/release/detect-relay-v2-rollout.mjs", () => {
  describe("selectPreviousStableTag", () => {
    it("picks the highest stable semver tag strictly older than currentTag and ignores prereleases or malformed tags", () => {
      const tags = [
        "v0.9.0",
        "v0.10.0",
        "v0.11.0-rc.1",
        "v0.11.0-beta.2",
        "v0.11.0",
        "v0.12.0",
        "vNext",
        "v0.10.0+build1",
        "release-1.0.0",
      ];

      expect(selectPreviousStableTag(tags, "v0.11.0")).toBe("v0.10.0");
      expect(selectPreviousStableTag(tags, "v0.12.0")).toBe("v0.11.0");
      expect(selectPreviousStableTag(tags, "v0.11.0-rc.2")).toBe("v0.10.0");
      expect(selectPreviousStableTag(tags, "")).toBe("v0.12.0");
    });

    it("returns null when no previous stable tag exists", () => {
      expect(selectPreviousStableTag([], "v0.1.0")).toBeNull();
      expect(selectPreviousStableTag(["v0.1.0", "v0.1.0-rc.1"], "v0.1.0")).toBeNull();
      expect(selectPreviousStableTag(["v0.2.0-rc.1", "invalid"], "v0.2.0")).toBeNull();
    });

    it("excludes stable-format GitHub prereleases, drafts, and unpublished tags when publishedReleases is provided", () => {
      const tags = ["v0.58.0", "v0.59.0", "v0.59.1", "v0.59.2", "v0.60.0"];
      const publishedReleases = [
        {
          tag_name: "v0.58.0",
          draft: false,
          prerelease: false,
          published_at: "2026-12-01T00:00:00Z",
        },
        {
          tag_name: "v0.59.0",
          draft: false,
          prerelease: true,
          published_at: "2026-12-05T00:00:00Z",
        },
        { tag_name: "v0.59.1", draft: true, prerelease: false, published_at: null },
        // v0.59.2 has a git tag only (no GitHub Release, e.g. failed release).
      ];

      expect([...extractPublishedStableReleaseTags(publishedReleases)]).toEqual(["v0.58.0"]);
      expect(selectPreviousStableTag(tags, "v0.60.0", { publishedReleases })).toBe("v0.58.0");
      expect(selectPreviousStableTag(tags, "v0.60.0", { publishedReleases: [] })).toBeNull();
    });
  });

  describe("classifyRelayV2Changes", () => {
    it("returns none when there are no relay-v2 changes", () => {
      expect(
        classifyRelayV2Changes(["apps/web-ui/src/App.tsx", "packages/host-runtime/src/index.ts"], {
          prevTag: "v0.58.0",
        }),
      ).toEqual({
        mode: "none",
        prevTag: "v0.58.0",
        changedFiles: [],
        relevantFiles: [],
        syncInstallSh: false,
        reason: "no changes under services/relay-v2/",
      });
    });

    it("returns none when only docs, Go unit tests, or web-shell JS tests changed", () => {
      const result = classifyRelayV2Changes(
        [
          "services/relay-v2/README.md",
          "services/relay-v2/internal/relay/README.md",
          "services/relay-v2/internal/relay/server_test.go",
          "services/relay-v2/webshell_embed_test.go",
          "services/relay-v2/web-shell/crypto.test.mjs",
          "services/relay-v2/web-shell/native-transport.test.mjs",
          "services/relay-v2/web-shell/test/fixtures.mjs",
        ],
        { prevTag: "v0.58.0" },
      );

      expect(result.mode).toBe("none");
      expect(result.syncInstallSh).toBe(false);
      expect(result.relevantFiles).toEqual([]);
      expect(result.changedFiles).toHaveLength(7);
    });

    it("returns web-shell-only when only web-shell assets changed", () => {
      const result = classifyRelayV2Changes(
        [
          "services/relay-v2/web-shell/boot.js",
          "services/relay-v2/web-shell/embedded/index.html",
          "services/relay-v2/web-shell/crypto.test.mjs",
        ],
        { prevTag: "v0.58.0" },
      );

      expect(result.mode).toBe("web-shell-only");
      expect(result.syncInstallSh).toBe(false);
      expect(result.relevantFiles).toEqual([
        "services/relay-v2/web-shell/boot.js",
        "services/relay-v2/web-shell/embedded/index.html",
      ]);
    });

    it("returns web-shell-only with syncInstallSh=true when only install.sh changed", () => {
      const result = classifyRelayV2Changes(["services/relay-v2/install.sh"], {
        prevTag: "v0.58.0",
      });

      expect(result.mode).toBe("web-shell-only");
      expect(result.syncInstallSh).toBe(true);
      expect(result.relevantFiles).toEqual(["services/relay-v2/install.sh"]);
    });

    it("returns binary when Go source or go.mod/go.sum changed", () => {
      const goChange = classifyRelayV2Changes(
        [
          "services/relay-v2/internal/relay/server.go",
          "services/relay-v2/web-shell/embedded/index.html",
        ],
        { prevTag: "v0.58.0" },
      );
      expect(goChange.mode).toBe("binary");
      expect(goChange.syncInstallSh).toBe(false);

      const modChange = classifyRelayV2Changes(
        ["services/relay-v2/go.mod", "services/relay-v2/install.sh"],
        { prevTag: "v0.58.0" },
      );
      expect(modChange.mode).toBe("binary");
      expect(modChange.syncInstallSh).toBe(true);
    });

    it("falls back to none when no previous stable tag exists in auto mode", () => {
      const result = classifyRelayV2Changes(["services/relay-v2/internal/relay/server.go"], {
        prevTag: null,
        override: "auto",
      });
      expect(result.mode).toBe("none");
      expect(result.prevTag).toBeNull();
      expect(result.reason).toContain("no previous stable tag");
    });

    it("honors manual overrides binary, web-shell, and skip", () => {
      expect(classifyRelayV2Changes([], { override: "binary", prevTag: null }).mode).toBe("binary");
      expect(
        classifyRelayV2Changes(["services/relay-v2/internal/relay/server.go"], {
          override: "web-shell",
          prevTag: "v0.58.0",
        }).mode,
      ).toBe("web-shell-only");
      expect(
        classifyRelayV2Changes(
          ["services/relay-v2/internal/relay/server.go", "services/relay-v2/install.sh"],
          { override: "skip", prevTag: "v0.58.0" },
        ),
      ).toMatchObject({
        mode: "none",
        syncInstallSh: false,
        reason: "override:skip",
      });
      expect(() => classifyRelayV2Changes([], { override: "invalid" })).toThrow(
        /invalid --override/,
      );
    });
  });

  describe("git integration and GITHUB_OUTPUT", () => {
    it("detects previous stable tag and changed files from a real git repository", async () => {
      const repoDir = await makeTempDir("codexhost-relay-git-");
      git(repoDir, ["init", "-b", "main"]);

      await mkdir(path.join(repoDir, "services/relay-v2/web-shell/embedded"), { recursive: true });
      await mkdir(path.join(repoDir, "services/relay-v2/internal/relay"), { recursive: true });
      await writeFile(
        path.join(repoDir, "services/relay-v2/internal/relay/server.go"),
        "package relay\n",
      );
      await writeFile(
        path.join(repoDir, "services/relay-v2/web-shell/boot.js"),
        "console.log(1);\n",
      );
      await writeFile(
        path.join(repoDir, "services/relay-v2/web-shell/embedded/index.html"),
        "<!doctype html><html>1</html>\n",
      );
      git(repoDir, ["add", "."]);
      git(repoDir, ["commit", "-m", "initial"]);
      git(repoDir, ["tag", "v0.58.0"]);

      // Prerelease tag with web-shell change should not shadow v0.58.0 when releasing v0.59.0.
      await writeFile(
        path.join(repoDir, "services/relay-v2/web-shell/boot.js"),
        "console.log(2);\n",
      );
      await writeFile(
        path.join(repoDir, "services/relay-v2/web-shell/embedded/index.html"),
        "<!doctype html><html>2</html>\n",
      );
      git(repoDir, ["add", "."]);
      git(repoDir, ["commit", "-m", "update web-shell"]);
      git(repoDir, ["tag", "v0.59.0-rc.1"]);

      const commitSha = git(repoDir, ["rev-parse", "HEAD"]).trim();
      git(repoDir, ["tag", "v0.59.0"]);

      const webShellResult = await detectRelayV2Rollout({
        commit: commitSha,
        tag: "v0.59.0",
        override: "auto",
        cwd: repoDir,
      });
      expect(webShellResult.prevTag).toBe("v0.58.0");
      expect(webShellResult.mode).toBe("web-shell-only");
      expect(webShellResult.syncInstallSh).toBe(false);

      // Verify GITHUB_OUTPUT writer.
      const outputFile = path.join(repoDir, "github-output.txt");
      await writeGithubOutput(outputFile, webShellResult);
      const outputContent = await readFile(outputFile, "utf8");
      expect(outputContent).toContain("mode=web-shell-only\n");
      expect(outputContent).toContain("prev_tag=v0.58.0\n");
      expect(outputContent).toContain("sync_install_sh=false\n");

      // Next commit touches Go server code -> binary.
      await writeFile(
        path.join(repoDir, "services/relay-v2/internal/relay/server.go"),
        "package relay\n// updated\n",
      );
      git(repoDir, ["add", "."]);
      git(repoDir, ["commit", "-m", "update server.go"]);
      const nextSha = git(repoDir, ["rev-parse", "HEAD"]).trim();

      const binaryResult = await detectRelayV2Rollout({
        commit: nextSha,
        tag: "v0.60.0",
        override: "auto",
        cwd: repoDir,
      });
      expect(binaryResult.prevTag).toBe("v0.59.0");
      expect(binaryResult.mode).toBe("binary");

      // When v0.59.0 was published as a GitHub Prerelease and v0.60.0 only changes unrelated files,
      // comparing against published stable release v0.58.0 still catches v0.59.0's changes.
      await writeFile(path.join(repoDir, "README.md"), "docs update\n");
      git(repoDir, ["add", "README.md"]);
      git(repoDir, ["commit", "-m", "docs only"]);
      git(repoDir, ["tag", "v0.60.0"]);
      const docsOnlySha = git(repoDir, ["rev-parse", "HEAD"]).trim();
      const caughtUpResult = await detectRelayV2Rollout({
        commit: docsOnlySha,
        tag: "v0.61.0",
        override: "auto",
        publishedReleases: [
          {
            tag_name: "v0.58.0",
            draft: false,
            prerelease: false,
            published_at: "2026-12-01T00:00:00Z",
          },
          {
            tag_name: "v0.59.0",
            draft: false,
            prerelease: true,
            published_at: "2026-12-05T00:00:00Z",
          },
          {
            tag_name: "v0.60.0",
            draft: false,
            prerelease: true,
            published_at: "2026-12-06T00:00:00Z",
          },
        ],
        cwd: repoDir,
      });
      expect(caughtUpResult.prevTag).toBe("v0.58.0");
      expect(caughtUpResult.mode).toBe("binary");

      const skipResult = await detectRelayV2Rollout({
        commit: docsOnlySha,
        tag: "v0.61.0",
        override: "skip",
        cwd: repoDir,
      });
      expect(skipResult).toMatchObject({ mode: "none", reason: "override:skip" });
    });

    it("parses CLI arguments and rejects unknown flags", () => {
      const parsed = parseDetectArguments([
        "--commit",
        "abc123",
        "--tag",
        "v0.59.0",
        "--override",
        "web-shell",
        "--published-releases-json",
        "/tmp/releases.json",
        "--github-output",
        "/tmp/out",
      ]);
      expect(parsed).toMatchObject({
        commit: "abc123",
        tag: "v0.59.0",
        override: "web-shell",
        publishedReleasesJson: path.resolve("/tmp/releases.json"),
        githubOutput: "/tmp/out",
      });

      expect(() => parseDetectArguments(["--bogus"])).toThrow(/unknown argument/);
    });
  });
});
