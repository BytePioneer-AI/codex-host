import { describe, expect, it } from "vitest";
import type { ArtifactVersionSummary } from "@codexhost/shared-contracts/artifacts";
import { extractMarkdownHeadings } from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import {
  DEFAULT_VERSION_BURST_WINDOW_MS,
  groupVersionHistory,
  isVersionInBurstGroup,
} from "../src/client/artifacts/history/version-grouping.ts";
import { filterOutlineHeadings } from "../src/client/artifacts/viewer/viewer-reading-helpers.ts";
import {
  buildWordDiffParagraphs,
  collectChangedHeadingIds,
  parseInlineMarkdown,
} from "../src/client/artifacts/viewer/word-diff-helpers.ts";

function makeVersion(
  version: number,
  minutesFromStart: number,
  overrides?: Partial<ArtifactVersionSummary>,
): ArtifactVersionSummary {
  const baseMs = Date.parse("2026-12-28T10:00:00.000Z");
  return {
    version,
    authorKind: "agent",
    authorId: "agent-1",
    note: null,
    restoredFromVersion: null,
    fileCount: 1,
    totalBytes: 512,
    createdAt: new Date(baseMs + minutesFromStart * 60_000).toISOString(),
    ...overrides,
  };
}

describe("word-diff-helpers", () => {
  it("highlights only changed CJK characters instead of marking the entire sentence", () => {
    const oldText = "我们在这一轮重点优化了渲染性能与首屏加载速度。";
    const newText = "我们在这一轮重点优化了滚动性能与首屏加载速度。";

    const doc = buildWordDiffParagraphs(oldText, newText);
    expect(doc.totalChanges).toBe(1);
    expect(doc.paragraphs).toHaveLength(1);
    expect(doc.paragraphs[0]!.status).toBe("modified");
    expect(doc.paragraphs[0]!.segments).toEqual([
      { kind: "equal", text: "我们在这一轮重点优化了" },
      { kind: "removed", text: "渲染", changeIndex: 0 },
      { kind: "added", text: "滚动", changeIndex: 0 },
      { kind: "equal", text: "性能与首屏加载速度。" },
    ]);
  });

  it("handles mixed English and CJK edits with sequential change indices", () => {
    const oldText = [
      "# Design Spec",
      "",
      "The cache uses LRU eviction and supports fast lookups.",
      "",
      "第三段保持不变。",
    ].join("\n");
    const newText = [
      "# Design Spec",
      "",
      "The cache uses LFU eviction and supports instant lookups.",
      "",
      "新增的一段说明。",
      "",
      "第三段保持不变。",
    ].join("\n");

    const doc = buildWordDiffParagraphs(oldText, newText);
    expect(doc.totalChanges).toBe(3);

    expect(doc.paragraphs.map((p) => p.status)).toEqual([
      "unchanged",
      "modified",
      "added",
      "unchanged",
    ]);

    const modified = doc.paragraphs[1]!;
    expect(
      modified.segments
        .filter((s) => s.kind !== "equal")
        .map((s) => ({ kind: s.kind, text: s.text, changeIndex: s.changeIndex })),
    ).toEqual([
      { kind: "removed", text: "LRU", changeIndex: 0 },
      { kind: "added", text: "LFU", changeIndex: 0 },
      { kind: "removed", text: "fast", changeIndex: 1 },
      { kind: "added", text: "instant", changeIndex: 1 },
    ]);

    const addedParagraph = doc.paragraphs[2]!;
    expect(addedParagraph.firstChangeIndex).toBe(2);
    expect(addedParagraph.segments).toEqual([
      { kind: "added", text: "新增的一段说明。", changeIndex: 2 },
    ]);
  });

  it("returns zero changes for identical documents", () => {
    const text = "# Title\n\nBody paragraph.";
    const doc = buildWordDiffParagraphs(text, text);
    expect(doc.totalChanges).toBe(0);
    expect(doc.paragraphs.every((p) => p.status === "unchanged")).toBe(true);
  });

  it("detects changed and newly added sections per heading without false positives", () => {
    const oldMd = [
      "## Overview",
      "Static intro.",
      "",
      "## Architecture",
      "### Storage",
      "Uses SQLite.",
      "### Transport",
      "Uses HTTP.",
      "",
      "## Deployment",
      "Docker compose.",
    ].join("\n");

    const newMd = [
      "## Overview",
      "Static intro.",
      "",
      "## Architecture",
      "### Storage",
      "Uses SQLite with WAL mode.",
      "### Transport",
      "Uses HTTP.",
      "",
      "## Deployment",
      "Docker compose.",
      "",
      "## Appendix",
      "Extra notes.",
    ].join("\n");

    const headings = extractMarkdownHeadings(newMd);
    const changed = collectChangedHeadingIds(oldMd, newMd, headings);

    expect(Array.from(changed).sort()).toEqual(["appendix", "architecture", "storage"]);
    expect(changed.has("overview")).toBe(false);
    expect(changed.has("transport")).toBe(false);
    expect(changed.has("deployment")).toBe(false);

    expect(collectChangedHeadingIds(newMd, newMd, headings).size).toBe(0);
  });

  it("parses GFM tables without counting separator dashes and diffs added/removed columns accurately", () => {
    const oldMd = [
      "| 模块 | 状态 |",
      "| --- | :---: |",
      "| 词级 Diff | 进行中 |",
      "| 目录导航 | 已完成 |",
    ].join("\n");

    // Adding a third column + tweaking separator dashes must NOT count `---` as a change.
    const newMd = [
      "| 模块 | 状态 | 负责人 |",
      "| ----- | :----: | ---: |",
      "| 词级 Diff | 已完成 | Alice |",
      "| 目录导航 | 已完成 | Bob |",
    ].join("\n");

    const doc = buildWordDiffParagraphs(oldMd, newMd);
    expect(doc.paragraphs).toHaveLength(1);
    const tableBlock = doc.paragraphs[0]!;
    expect(tableBlock.blockKind).toBe("table");
    expect(tableBlock.status).toBe("modified");
    expect(tableBlock.table).toBeDefined();

    const { headerRow, bodyRows } = tableBlock.table!;
    expect(headerRow.cells).toHaveLength(3);
    expect(headerRow.cells.map((c) => c.status)).toEqual(["unchanged", "unchanged", "added"]);
    expect(headerRow.cells[2]!.align).toBe("right");
    expect(headerRow.cells[2]!.segments.map((s) => s.text).join("")).toBe("负责人");

    // Row 0: status modified ("进行中" -> "已完成") + added owner ("Alice")
    expect(bodyRows).toHaveLength(2);
    expect(bodyRows[0]!.cells.map((c) => c.status)).toEqual(["unchanged", "modified", "added"]);
    expect(bodyRows[1]!.cells.map((c) => c.status)).toEqual(["unchanged", "unchanged", "added"]);

    // 4 logical changes: added header "负责人" (0), row 0 "进行中"->"已完成" (1), row 0 "Alice" (2), row 1 "Bob" (3).
    expect(doc.totalChanges).toBe(4);
    expect(headerRow.cells[2]!.firstChangeIndex).toBe(0);
    expect(bodyRows[0]!.cells[1]!.firstChangeIndex).toBe(1);
    expect(bodyRows[0]!.cells[2]!.firstChangeIndex).toBe(2);
    expect(bodyRows[1]!.cells[2]!.firstChangeIndex).toBe(3);

    // Pure separator formatting change produces 0 changes.
    const reformattedSeparator = [
      "| 模块 | 状态 |",
      "| ------ | :------: |",
      "| 词级 Diff | 进行中 |",
      "| 目录导航 | 已完成 |",
    ].join("\n");
    const sameTableDoc = buildWordDiffParagraphs(oldMd, reformattedSeparator);
    expect(sameTableDoc.totalChanges).toBe(0);
    expect(sameTableDoc.paragraphs[0]!.status).toBe("unchanged");
  });

  it("handles removed GFM table columns and added/removed rows cleanly", () => {
    const oldMd = [
      "| Item | Cost | Notes |",
      "| --- | --- | --- |",
      "| API | 10ms | stable |",
      "| Legacy | 80ms | old |",
    ].join("\n");
    const newMd = ["| Item | Cost |", "| --- | --- |", "| API | 10ms |", "| Edge | 5ms |"].join(
      "\n",
    );

    const doc = buildWordDiffParagraphs(oldMd, newMd);
    const table = doc.paragraphs[0]!.table!;
    expect(table.headerRow.cells.map((c) => c.status)).toEqual([
      "unchanged",
      "unchanged",
      "removed",
    ]);
    expect(table.bodyRows[0]!.cells.map((c) => c.status)).toEqual([
      "unchanged",
      "unchanged",
      "removed",
    ]);
    // Legacy removed + Edge added
    expect(table.bodyRows.some((r) => r.status === "removed")).toBe(true);
    expect(table.bodyRows.some((r) => r.status === "added")).toBe(true);
    expect(doc.totalChanges).toBeGreaterThan(0);
  });

  it("splits bullet and ordered lists into individual items and strips list markers", () => {
    const oldMd = [
      "- 第一项支持 **富文本**",
      "- 第二项保持不变",
      "",
      "1. 安装依赖",
      "2. 运行测试",
    ].join("\n");

    const newMd = [
      "- 第一项支持 **富文本渲染**",
      "- 第二项保持不变",
      "- 第三项为新增条目",
      "",
      "1. 安装依赖",
      "2. 运行全量测试",
    ].join("\n");

    const doc = buildWordDiffParagraphs(oldMd, newMd);
    expect(doc.paragraphs).toHaveLength(2);

    const bullet = doc.paragraphs[0]!;
    expect(bullet.blockKind).toBe("bullet_list");
    expect(bullet.status).toBe("modified");
    expect(bullet.items).toHaveLength(3);
    expect(bullet.items!.map((it) => it.status)).toEqual(["modified", "unchanged", "added"]);
    // No raw `- ` marker or raw `**` leaks into rendered text
    const firstBulletText = bullet.items![0]!.segments.map((s) => s.text).join("");
    expect(firstBulletText).not.toContain("- ");
    expect(firstBulletText).not.toContain("**");
    expect(
      bullet.items![0]!.segments.some((s) => s.bold && s.kind === "added" && s.text === "渲染"),
    ).toBe(true);

    const ordered = doc.paragraphs[1]!;
    expect(ordered.blockKind).toBe("ordered_list");
    expect(ordered.items).toHaveLength(2);
    expect(ordered.items!.map((it) => it.status)).toEqual(["unchanged", "modified"]);
    expect(ordered.items![1]!.segments.map((s) => s.text).join("")).not.toMatch(/^\d+\./u);

    expect(doc.totalChanges).toBe(3);
  });

  it("strips inline bold, italic, code, and links while preserving rich formatting across word diffs", () => {
    const spans = parseInlineMarkdown(
      "使用 **加粗**、*斜体*、`runCheck()` 与 [文档](https://example.com) 及 [忽略](javascript:alert(1))",
    );
    expect(spans.some((s) => s.bold && s.text === "加粗")).toBe(true);
    expect(spans.some((s) => s.italic && s.text === "斜体")).toBe(true);
    expect(spans.some((s) => s.code && s.text === "runCheck()")).toBe(true);
    expect(spans.some((s) => s.href === "https://example.com" && s.text === "文档")).toBe(true);
    expect(spans.some((s) => s.href !== undefined && s.text === "忽略")).toBe(false);

    const oldText = "调用 `foo()` 并检查 **缓存策略**。";
    const newText = "调用 `bar()` 并检查 **淘汰策略**。";
    const doc = buildWordDiffParagraphs(oldText, newText);
    expect(doc.totalChanges).toBe(2);
    const segs = doc.paragraphs[0]!.segments;
    const joined = segs.map((s) => s.text).join("");
    expect(joined).not.toContain("`");
    expect(joined).not.toContain("**");
    expect(segs.some((s) => s.code && s.kind === "removed" && s.text === "foo")).toBe(true);
    expect(segs.some((s) => s.code && s.kind === "added" && s.text === "bar")).toBe(true);
    expect(segs.some((s) => s.bold && s.kind === "removed" && s.text === "缓存")).toBe(true);
    expect(segs.some((s) => s.bold && s.kind === "added" && s.text === "淘汰")).toBe(true);
  });

  it("strips code block fences and records stable headingId slugs matching TOC extraction", () => {
    const oldMd = ["## 概述", "", "```ts", "const retries = 1;", "```", "", "## 概述"].join("\n");
    const newMd = ["## 概述", "", "```ts", "const retries = 3;", "```", "", "## 概述"].join("\n");

    const doc = buildWordDiffParagraphs(oldMd, newMd);
    const headings = extractMarkdownHeadings(newMd);
    expect(doc.paragraphs[0]!.blockKind).toBe("heading");
    expect(doc.paragraphs[0]!.headingId).toBe(headings[0]!.id);
    expect(doc.paragraphs[2]!.headingId).toBe(headings[1]!.id);

    const codeBlock = doc.paragraphs[1]!;
    expect(codeBlock.blockKind).toBe("code");
    expect(codeBlock.codeLanguage).toBe("ts");
    const codeText = codeBlock.segments.map((s) => s.text).join("");
    expect(codeText).not.toContain("```");
    expect(doc.totalChanges).toBe(1);
  });
});

describe("filterOutlineHeadings changed mode", () => {
  it("filters headings by changedHeadingIds and combines with search query", () => {
    const headings = [
      { id: "overview", text: "Overview", depth: 2 as const, line: 1, index: 0 },
      { id: "architecture", text: "Architecture", depth: 2 as const, line: 5, index: 1 },
      { id: "appendix", text: "Appendix", depth: 2 as const, line: 10, index: 2 },
    ];
    const annotatedIds = new Set(["overview"]);
    const changedIds = new Set(["architecture", "appendix"]);

    expect(
      filterOutlineHeadings(headings, "", "changed", annotatedIds, changedIds).map((h) => h.id),
    ).toEqual(["architecture", "appendix"]);
    expect(
      filterOutlineHeadings(headings, "app", "changed", annotatedIds, changedIds).map((h) => h.id),
    ).toEqual(["appendix"]);
    expect(
      filterOutlineHeadings(headings, "", "annotated", annotatedIds, changedIds).map((h) => h.id),
    ).toEqual(["overview"]);
    expect(
      filterOutlineHeadings(headings, "", "all", annotatedIds, changedIds).map((h) => h.id),
    ).toEqual(["overview", "architecture", "appendix"]);
  });
});

describe("groupVersionHistory", () => {
  it("collapses 3+ consecutive agent revisions within the time window into a burst group", () => {
    const versions = [makeVersion(1, 0), makeVersion(2, 2), makeVersion(3, 4), makeVersion(4, 6)];

    const grouped = groupVersionHistory(versions, DEFAULT_VERSION_BURST_WINDOW_MS);
    expect(grouped).toHaveLength(1);
    const burst = grouped[0]!;
    expect(burst.kind).toBe("burst");
    if (burst.kind === "burst") {
      expect(burst.head.version).toBe(4);
      expect(burst.collapsedVersions.map((v) => v.version)).toEqual([3, 2, 1]);
      expect(burst.totalCount).toBe(4);
      expect(isVersionInBurstGroup(burst, 2)).toBe(true);
      expect(isVersionInBurstGroup(burst, 4)).toBe(false);
    }
  });

  it("does not collapse fewer than 3 consecutive agent revisions", () => {
    const versions = [makeVersion(2, 1), makeVersion(1, 0)];
    const grouped = groupVersionHistory(versions);
    expect(grouped.map((g) => g.kind)).toEqual(["single", "single"]);
  });

  it("splits bursts on author change, restore marker, or gap exceeding window", () => {
    const versions = [
      // Burst of 3 agent saves: v9 (t=32), v8 (t=30), v7 (t=28)
      makeVersion(9, 32),
      makeVersion(8, 30),
      makeVersion(7, 28),
      // User edit interrupts burst at v6 (t=27)
      makeVersion(6, 27, { authorKind: "user" }),
      // Restored version interrupts burst at v5 (t=26)
      makeVersion(5, 26, { restoredFromVersion: 2 }),
      // Only 2 agent saves after a >5min gap: v4 (t=25), v3 (t=23)
      makeVersion(4, 25),
      makeVersion(3, 23),
      // Gap > 5 min between t=23 and t=10 -> v2 (t=10), v1 (t=9)
      makeVersion(2, 10),
      makeVersion(1, 9),
    ];

    const grouped = groupVersionHistory(versions, DEFAULT_VERSION_BURST_WINDOW_MS);
    expect(grouped.map((g) => g.kind)).toEqual([
      "burst",
      "single",
      "single",
      "single",
      "single",
      "single",
      "single",
    ]);

    const first = grouped[0]!;
    expect(first.kind).toBe("burst");
    if (first.kind === "burst") {
      expect(first.head.version).toBe(9);
      expect(first.collapsedVersions.map((v) => v.version)).toEqual([8, 7]);
      expect(first.totalCount).toBe(3);
    }
  });
});
