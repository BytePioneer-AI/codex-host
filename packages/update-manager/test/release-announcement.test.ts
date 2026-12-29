import { releaseAnnouncementSchema } from "@codexhost/shared-contracts";
import {
  fetchGitHubReleaseAnnouncement,
  parseReleaseAnnouncementMarkdown,
  parseReleaseManifestAnnouncement,
  stripGitHubReleaseSections,
} from "@codexhost/update-manager";
import { expect, test, vi } from "vitest";

// Excerpts from the published v0.24.0 notes, retaining the section boundaries.
const zh = `本次更新带来 Desktop 与 Web 通用的插件平台和多 Agent 协作设置，适配 Codex Desktop 26.1117，并改进了 Antigravity、Windows、Thread 和手机端体验。

### 🧩 插件两端通用
Desktop 和 Web 共用一套插件，挂件和独立页面两端都能用；已装的 Desktop 插件升级后自动迁移，Windows 上保存插件设置不再冲突。
— @BytePioneer-AI · @mouzhi · @MGHus4473

### 🖥 适配 Codex Desktop 26.1117
修好了配置 MCP 时启动超时、新对话里点 Harness 没反应、Codex 额度用完后外部 Harness 发不了消息等问题；Harness 切换改为自动识别，以后 Desktop 更新也不容易再失效。
— @BytePioneer-AI · @YanYunCY · @lpmasser

## 🚀 新功能
- 模型选择器：可以只刷新当前 Harness 的模型列表 (#940)`;
const en = `This release brings plugins shared by Desktop and Web, Multi-Agent settings and support for Codex Desktop 26.1117, with improvements to Antigravity, Windows, Threads and mobile.

### 🧩 Plugins on both Desktop and Web
Desktop and Web share one set of plugins, and Widgets and Pages work on both; installed Desktop plugins migrate automatically, and saving plugin settings on Windows no longer conflicts.
— @BytePioneer-AI · @mouzhi · @MGHus4473

## 🚀 Features
- Model picker: refresh only the current Harness's models (#940)`;
const markdown = `${zh}\n\n---\n\n${en}`;
const version = "0.24.0";
const publishedAt = "2026-11-22T00:00:00Z";
const url = `https://github.com/BytePioneer-AI/codex-host/releases/tag/v${version}`;

test.each([
  {
    name: "published bilingual notes with CRLF",
    body: markdown.replaceAll("\n", "\r\n"),
    languages: [true, true],
    themeCount: 2,
  },
  {
    name: "old v0.23.0 format",
    body: "## What's New\n\n### Features\n- **Native Codex Usage metering on the shared channel**",
    languages: [false, false],
    themeCount: 0,
  },
  { name: "Chinese only", body: zh, languages: [true, false], themeCount: 2 },
  {
    name: "no contributor lines",
    body: markdown.replace(/^— .*\n/gmu, ""),
    languages: [true, true],
    themeCount: 2,
  },
  {
    name: "joined icon and optional icon",
    body: "### 👩🏽‍💻 编程\n说明\n### 没有图标\n说明",
    languages: [true, false],
    themeCount: 2,
  },
  {
    name: "oversized fields",
    body: `${"字".repeat(601)}\n\n${`### 👩🏻‍❤️‍💋‍👩🏿${"\u0301".repeat(6)} ${"题".repeat(121)}\n${"文".repeat(1201)}\n— @${"x".repeat(40)}${" · @author".repeat(31)}\n\n`.repeat(13)}`,
    languages: [true, false],
    themeCount: 12,
  },
])("parses $name", ({ name, body, languages, themeCount }) => {
  const content = parseReleaseAnnouncementMarkdown(body);
  expect([Boolean(content.zh), Boolean(content.en)]).toEqual(languages);
  expect(content.zh?.themes.length ?? 0).toBe(themeCount);
  if (!themeCount) return;
  expect(
    releaseAnnouncementSchema.safeParse({ version, publishedAt, url, ...content }).success,
  ).toBe(true);
  switch (name) {
    case "published bilingual notes with CRLF":
      expect(content.zh?.summary).toBe(zh.split("\n")[0]);
      expect(content.zh?.themes[0]).toEqual({
        icon: "🧩",
        title: "插件两端通用",
        body: zh.split("\n")[3],
        contributors: ["BytePioneer-AI", "mouzhi", "MGHus4473"],
      });
      expect(content.zh?.themes[1]).toMatchObject({
        icon: "🖥",
        title: "适配 Codex Desktop 26.1117",
      });
      expect(content.en?.themes.map((theme) => theme.title)).toEqual([
        "Plugins on both Desktop and Web",
      ]);
      break;
    case "no contributor lines":
      expect(content.zh?.themes[0]?.contributors).toEqual([]);
      expect(content.en?.themes[0]?.contributors).toEqual([]);
      break;
    case "joined icon and optional icon":
      expect(content.zh?.themes[0]).toMatchObject({ icon: "👩🏽‍💻", title: "编程" });
      expect(content.zh?.themes[1]).not.toHaveProperty("icon");
      break;
    case "oversized fields":
      expect(content.zh?.summary).toHaveLength(600);
      expect(content.zh?.themes[0]).toEqual({
        title: "题".repeat(120),
        body: "文".repeat(1200),
        contributors: Array(30).fill("author"),
      });
      break;
  }
});

test.each([
  { name: "formal", overrides: {}, status: 200, available: true },
  { name: "bad schema", overrides: { schemaVersion: 2 }, status: 200, available: false },
  { name: "prerelease", overrides: { prerelease: true }, status: 200, available: false },
  { name: "wrong tag", overrides: { tagName: "v0.25.0" }, status: 200, available: false },
  { name: "wrong version", overrides: { version: "0.25.0" }, status: 200, available: false },
  { name: "missing", overrides: {}, status: 404, available: false },
])(
  "reads the exact tag's $name manifest without calling api.github.com",
  async ({ overrides, status, available }) => {
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const requestUrl = String(input);
      expect(requestUrl).not.toContain("api.github.com");
      if (requestUrl.includes("cnb.cool")) {
        return new Response(null, { status: 404 });
      }
      return Response.json(
        {
          schemaVersion: 1,
          tagName: `v${version}`,
          version,
          publishedAt,
          prerelease: false,
          body: markdown,
          assets: [],
          ...overrides,
        },
        { status },
      );
    });
    const announcement = await fetchGitHubReleaseAnnouncement(version, { fetch });
    expect(fetch).toHaveBeenCalledWith(
      `https://github.com/BytePioneer-AI/codex-host/releases/download/v${version}/release-manifest.json`,
      expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }),
    );
    if (available) expect(announcement).toMatchObject({ version, publishedAt, url });
    else expect(announcement).toBeNull();
  },
);

test("falls back to CNB tag manifest and preserves untruncated body beyond 20,000 chars", async () => {
  const paddedBody = `${zh}\n\n${"x".repeat(21_000)}\n\n---\n\n${en}`;
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const requestUrl = String(input);
    expect(requestUrl).not.toContain("api.github.com");
    if (requestUrl.startsWith("https://github.com/")) {
      return new Response(null, { status: 503 });
    }
    if (
      requestUrl ===
      `https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v${version}/release-manifest.json`
    ) {
      return Response.json(
        {
          schemaVersion: 1,
          tagName: `v${version}`,
          version,
          publishedAt,
          prerelease: false,
          body: paddedBody,
          assets: [],
        },
        { status: 200 },
      );
    }
    throw new Error(`unexpected URL: ${requestUrl}`);
  });
  const announcement = await fetchGitHubReleaseAnnouncement(version, { fetch });
  expect(announcement).toMatchObject({ version, publishedAt, url });
  expect(announcement?.en?.themes[0]?.title).toBe("Plugins on both Desktop and Web");
});

test.each([
  {
    name: "marked GitHub Release sections",
    body: [
      "<!-- codexhost:github-release-nav:start -->",
      "[⬇️ 前往下载 / Download](#download)",
      "<!-- codexhost:github-release-nav:end -->",
      "",
      markdown,
      "",
      "<!-- codexhost:github-release-download:start -->",
      "---",
      "",
      '## <a id="download"></a>⬇️ 下载 / Download',
      "",
      "- **常用版本**（在下方 Assets 直接点击下载）：",
      "  - Windows 64位：`codexhost-0.49.0-windows-x64.exe`",
      "  - macOS M芯片：`codexhost-0.49.0-macos-arm64.dmg`",
      "- **国内高速下载**：[前往官网下载 →](https://chost.dev/download?src=gh_release&v=0.49.0)",
      "<!-- codexhost:github-release-download:end -->",
    ].join("\n"),
  },
  {
    name: "unmarked GitHub Release sections",
    body: [
      "[⬇️ 前往下载 / Download](#-下载--download)",
      "",
      markdown,
      "",
      "---",
      "",
      "## ⬇️ 下载 / Download",
      "",
      "- **常用版本**（在下方 Assets 直接点击下载）：",
      "  - Windows 64位：`codexhost-0.49.0-windows-x64.exe`",
      "  - macOS M芯片：`codexhost-0.49.0-macos-arm64.dmg`",
      "- **国内高速下载**：[前往官网下载 →](https://chost.dev/download?src=gh_release&v=0.49.0)",
    ].join("\n"),
  },
])("strips $name before parsing announcement markdown", ({ body }) => {
  expect(stripGitHubReleaseSections(body)).toBe(markdown);
  const parsed = parseReleaseAnnouncementMarkdown(body);
  expect(parsed).toEqual(parseReleaseAnnouncementMarkdown(markdown));
  const serialized = JSON.stringify(parsed);
  expect(serialized).not.toContain("前往下载");
  expect(serialized).not.toContain("国内高速下载");
  expect(serialized).not.toContain("chost.dev/download");
});

test("attaches valid per-language announcementVisuals and degrades gracefully on malformed entries", () => {
  const validZhSvg = '<svg viewBox="0 0 160 88"><rect width="160" height="88"/></svg>';
  const validEnSvg = '<svg viewBox="0 0 160 88"><circle cx="80" cy="44" r="24"/></svg>';

  const parsed = parseReleaseManifestAnnouncement(
    {
      schemaVersion: 1,
      tagName: `v${version}`,
      version,
      publishedAt,
      prerelease: false,
      body: markdown,
      announcementVisuals: {
        zh: [validZhSvg, "x".repeat(8_193)],
        en: [validEnSvg, "<svg><rect/></svg>"],
      },
      assets: [],
    },
    version,
  );

  expect(parsed?.zh?.themes[0]?.visualSvg).toBe(validZhSvg);
  expect(parsed?.zh?.themes[1]).not.toHaveProperty("visualSvg");
  expect(parsed?.en?.themes[0]?.visualSvg).toBe(validEnSvg);

  for (const malformedVisuals of [
    "not-an-object",
    null,
    [validZhSvg],
    { zh: "not-an-array", en: [null] },
    { zh: ["", "   "], en: [123] },
  ]) {
    const degraded = parseReleaseManifestAnnouncement(
      {
        schemaVersion: 1,
        tagName: `v${version}`,
        version,
        publishedAt,
        prerelease: false,
        body: markdown,
        announcementVisuals: malformedVisuals,
        assets: [],
      },
      version,
    );
    expect(degraded).not.toBeNull();
    expect(degraded?.zh?.themes[0]).not.toHaveProperty("visualSvg");
    expect(degraded?.en?.themes[0]).not.toHaveProperty("visualSvg");
  }
});

test("aligns announcementVisuals by original markdown heading index when an earlier theme block is skipped", () => {
  const skippedVisual = '<svg viewBox="0 0 160 88"><rect width="10" height="10"/></svg>';
  const secondVisual = '<svg viewBox="0 0 160 88"><circle cx="20" cy="20" r="10"/></svg>';
  const bodyWithBodylessHeading = [
    "本次更新摘要。",
    "",
    "### ⚠️ 缺少正文的标题",
    "",
    "### 🖥 第二个有效主题",
    "有效正文说明。",
    "— @BytePioneer-AI",
  ].join("\n");

  const parsed = parseReleaseManifestAnnouncement(
    {
      schemaVersion: 1,
      tagName: `v${version}`,
      version,
      publishedAt,
      prerelease: false,
      body: bodyWithBodylessHeading,
      announcementVisuals: {
        zh: [skippedVisual, secondVisual],
      },
      assets: [],
    },
    version,
  );

  expect(parsed?.zh?.themes).toHaveLength(1);
  expect(parsed?.zh?.themes[0]?.title).toBe("第二个有效主题");
  expect(parsed?.zh?.themes[0]?.visualSvg).toBe(secondVisual);
});
