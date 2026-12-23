import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { releaseAnnouncementSchema } from "@codexhost/shared-contracts";
import {
  parseReleaseAnnouncementMarkdown,
  stripGitHubReleaseSections,
} from "@codexhost/update-manager";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { buildReleaseManifest } from "../../scripts/release/release-manifest.mjs";
import {
  GITHUB_RELEASE_DOWNLOAD_ANCHOR,
  GITHUB_RELEASE_DOWNLOAD_END_MARKER,
  GITHUB_RELEASE_DOWNLOAD_START_MARKER,
  GITHUB_RELEASE_NAV_END_MARKER,
  GITHUB_RELEASE_NAV_START_MARKER,
  GITHUB_RELEASE_TOP_LINK,
  normalizeReleaseVersion,
  parseRenderGitHubReleaseNotesArguments,
  renderDownloadSection,
  renderGitHubReleaseNotes,
  runRenderGitHubReleaseNotesCli,
} from "../../scripts/release/render-github-release-notes.mjs";

const sampleReleaseNotes = `本次更新带来 Composer 命令按钮和 Grok 上下文压缩，并改进了 Windows 体验。

### ⌨️ Composer 命令按钮与模型搜索
输入框旁新增 Harness 命令按钮，模型列表支持搜索。
— @maintainer · @contributor-a

### 🗜 Grok 上下文压缩
支持自动或手动压缩长对话上下文，压缩后可在同一个 Thread 内继续对话。
— @contributor-b

---

This release brings a Composer commands button and Grok context compaction, with Windows improvements.

### ⌨️ Composer commands & searchable model picker
A Harness commands button now sits next to the input, and the model list supports search.
— @maintainer · @contributor-a

### 🗜 Grok context compaction
Long conversations can now be compacted automatically or on demand without leaving the Thread.
— @contributor-b

## 📋 完整更新清单与致谢 / Full Changelog & Thanks

<details>
<summary>展开查看完整更新清单与致谢 / Show full changelog & thanks</summary>

### 🚀 新功能
- Composer：新增 Harness 命令按钮 (#123)

### 🐛 修复
- Usage：对话过程中不再停止更新 (#126)

### 🚀 Features
- Composer: add Harness commands button (#123)

### 🐛 Fixes
- Usage: no longer stops updating mid-conversation (#126)

### 🙏 致谢 / Thanks
@maintainer · @contributor-a (#123) · @contributor-b (#126)

</details>
`;

describe("github release notes template rendering", () => {
  it.each([
    {
      label: "formal version",
      inputVersion: "0.49.0",
      expectedVersion: "0.49.0",
    },
    {
      label: "prerelease version with v prefix",
      inputVersion: "v0.49.0-rc.1",
      expectedVersion: "0.49.0-rc.1",
    },
  ])(
    "renders top anchor link and minimal bottom download section for $label",
    ({ inputVersion, expectedVersion }) => {
      expect(normalizeReleaseVersion(inputVersion)).toBe(expectedVersion);

      const rendered = renderGitHubReleaseNotes({
        version: inputVersion,
        body: sampleReleaseNotes,
      });

      const lines = rendered.split("\n");
      expect(lines[0]).toBe(GITHUB_RELEASE_NAV_START_MARKER);
      expect(lines[1]).toBe(GITHUB_RELEASE_TOP_LINK);
      expect(lines[2]).toBe(GITHUB_RELEASE_NAV_END_MARKER);
      expect(lines[1]).toBe(`[⬇️ 前往下载 / Download](#${GITHUB_RELEASE_DOWNLOAD_ANCHOR})`);
      expect(rendered.match(/前往下载 \/ Download/gu)).toHaveLength(1);

      expect(rendered).toContain(
        [
          GITHUB_RELEASE_DOWNLOAD_START_MARKER,
          "---",
          "",
          `## <a id="${GITHUB_RELEASE_DOWNLOAD_ANCHOR}"></a>⬇️ 下载 / Download`,
          "",
          "- **常用版本**（在下方 Assets 直接点击下载）：",
          `  - Windows 64位：\`codexhost-${expectedVersion}-windows-x64.exe\``,
          `  - macOS M芯片：\`codexhost-${expectedVersion}-macos-arm64.dmg\``,
          `- **国内高速下载**：[前往官网下载 →](https://chost.dev/download?src=gh_release&v=${expectedVersion})`,
          GITHUB_RELEASE_DOWNLOAD_END_MARKER,
        ].join("\n"),
      );

      expect(stripGitHubReleaseSections(rendered)).toBe(sampleReleaseNotes.trim());

      for (const forbidden of [
        "Install & Upgrade",
        "npm install",
        "codexhost update",
        "codexhost stop",
        "xattr",
        "更新命令",
        "升级",
      ]) {
        expect(rendered).not.toContain(forbidden);
      }

      expect(renderDownloadSection(inputVersion)).not.toContain(`v${expectedVersion}-windows`);
      expect(renderDownloadSection(inputVersion)).not.toContain(`v${expectedVersion}-macos`);
    },
  );

  it("rejects empty bodies and invalid versions", () => {
    expect(() => normalizeReleaseVersion("latest")).toThrow("valid semver");
    expect(() => normalizeReleaseVersion("0.0.0")).toThrow("valid semver");
    expect(() => renderGitHubReleaseNotes({ version: "0.49.0", body: "   \n " })).toThrow(
      "must not be empty",
    );
    expect(() =>
      parseRenderGitHubReleaseNotesArguments([
        "--version",
        "0.49.0",
        "--body",
        "a",
        "--notes-file",
        "b",
      ]),
    ).toThrow("cannot be combined");
  });

  it("writes rendered output via CLI without mutating original release-notes.md", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-gh-notes-"));
    try {
      const notesPath = path.join(dir, "release-notes.md");
      const outputPath = path.join(dir, "github-release-notes.md");
      const installerPath = path.join(dir, "codexhost-0.49.0-windows-x64.exe");
      await writeFile(notesPath, sampleReleaseNotes, "utf8");
      await writeFile(installerPath, "binary-placeholder", "utf8");

      await runRenderGitHubReleaseNotesCli([
        "--version",
        "0.49.0",
        "--notes-file",
        notesPath,
        "--output",
        outputPath,
      ]);

      const rawNotes = await readFile(notesPath, "utf8");
      const githubNotes = await readFile(outputPath, "utf8");
      expect(rawNotes).toBe(sampleReleaseNotes);
      expect(
        githubNotes.startsWith(
          `${GITHUB_RELEASE_NAV_START_MARKER}\n${GITHUB_RELEASE_TOP_LINK}\n${GITHUB_RELEASE_NAV_END_MARKER}\n\n`,
        ),
      ).toBe(true);
      expect(githubNotes).toContain("`codexhost-0.49.0-windows-x64.exe`");

      const manifest = await buildReleaseManifest({
        tagName: "v0.49.0",
        version: "0.49.0",
        name: "codexhost 0.49.0",
        notesFile: notesPath,
        files: [installerPath],
      });
      expect(manifest.body).toBe(sampleReleaseNotes);
      expect(manifest.body).not.toContain(GITHUB_RELEASE_TOP_LINK);
      expect(manifest.body).not.toContain('## <a id="download"></a>⬇️ 下载 / Download');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps raw release-notes.md 100% compatible with parseReleaseAnnouncementMarkdown", () => {
    const parsed = parseReleaseAnnouncementMarkdown(sampleReleaseNotes);
    expect(parsed.zh).not.toBeNull();
    expect(parsed.en).not.toBeNull();
    expect(parsed.zh?.summary).toBe(
      "本次更新带来 Composer 命令按钮和 Grok 上下文压缩，并改进了 Windows 体验。",
    );
    expect(parsed.zh?.themes).toEqual([
      {
        icon: "⌨️",
        title: "Composer 命令按钮与模型搜索",
        body: "输入框旁新增 Harness 命令按钮，模型列表支持搜索。",
        contributors: ["maintainer", "contributor-a"],
      },
      {
        icon: "🗜",
        title: "Grok 上下文压缩",
        body: "支持自动或手动压缩长对话上下文，压缩后可在同一个 Thread 内继续对话。",
        contributors: ["contributor-b"],
      },
    ]);
    expect(parsed.en?.themes.map((theme) => theme.title)).toEqual([
      "Composer commands & searchable model picker",
      "Grok context compaction",
    ]);

    const validation = releaseAnnouncementSchema.safeParse({
      version: "0.49.0",
      publishedAt: "2026-12-17T00:00:00Z",
      url: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v0.49.0",
      ...parsed,
    });
    expect(validation.success).toBe(true);
  });

  it("wires release-packages.yml so release-manifest uses raw notes while GitHub & CNB use rendered notes", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const workflowText = await readFile(
      path.join(repoRoot, ".github/workflows/release-packages.yml"),
      "utf8",
    );
    const parsed = parseYaml(workflowText);
    const publishStep = parsed.jobs["publish-release"].steps.find(
      (step) => step.name === "Validate artifacts and publish the release",
    );
    expect(publishStep.run).toContain("--notes-file release-metadata/release-notes.md");
    expect(publishStep.run).toContain(
      "node .release-automation/scripts/release/render-github-release-notes.mjs",
    );
    expect(publishStep.run).toContain("--output release-metadata/github-release-notes.md");
    expect(publishStep.run).toContain("--notes-file release-metadata/github-release-notes.md");

    const cnbRenderStep = parsed.jobs["sync-cnb-release"].steps.find(
      (step) => step.name === "Render release notes for CNB",
    );
    expect(cnbRenderStep.run).toContain("scripts/release/render-github-release-notes.mjs");
    expect(cnbRenderStep.run).toContain("--output release-metadata/github-release-notes.md");

    const cnbSyncStep = parsed.jobs["sync-cnb-release"].steps.find(
      (step) => step.name === "Sync release assets to CNB",
    );
    expect(cnbSyncStep.run).toContain("scripts/release/sync-cnb.mjs");
    expect(cnbSyncStep.run).toContain("--notes-file release-metadata/github-release-notes.md");
  });
});
