import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { matchesDocumentTextQuote } from "../src/artifacts/comments.js";
import { ArtifactsStore } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "codexhost-artifacts-anchor-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("matchesDocumentTextQuote", () => {
  const sampleMarkdown = [
    "# 徒步准备清单",
    "",
    "> **安全提醒**：出发前请确认天气与补给。",
    "",
    "- **饮水与电解质**：准备 1.5L–2L 饮用水",
    "- 运行 `npm run check:i18n` 并查看 [配置文档](https://example.com/docs/config) 确认无误",
    "- 支持 *斜体*、~~删除线~~ 与 `foo_bar_baz` 标识符",
    "",
    "| 项目 | 建议容量 | 备注 |",
    "| --- | --- | --- |",
    "| 饮用水 | **1.5L–2L** | 含电解质 |",
    "| 应急电源 | `10000mAh` | 防寒保温 |",
  ].join("\n");

  it("matches selections crossing bold, inline code, links, block prefixes, and table cells", () => {
    // Crossing bold markers inside a list item
    expect(matchesDocumentTextQuote(sampleMarkdown, "水与电解质：准备 1.5L–2L 饮")).toBe(true);
    // Crossing inline code and link syntax
    expect(
      matchesDocumentTextQuote(sampleMarkdown, "运行 npm run check:i18n 并查看 配置文档 确认无误"),
    ).toBe(true);
    // Crossing italic, strikethrough, and underscored inline code
    expect(
      matchesDocumentTextQuote(sampleMarkdown, "支持 斜体、删除线 与 foo_bar_baz 标识符"),
    ).toBe(true);
    // Crossing heading and blockquote prefixes
    expect(
      matchesDocumentTextQuote(sampleMarkdown, "徒步准备清单 安全提醒：出发前请确认天气与补给。"),
    ).toBe(true);
    // Crossing table cells with tab or space separators
    expect(matchesDocumentTextQuote(sampleMarkdown, "饮用水\t1.5L–2L\t含电解质")).toBe(true);
    expect(matchesDocumentTextQuote(sampleMarkdown, "应急电源 10000mAh 防寒保温")).toBe(true);
  });

  it("returns false for edited, removed, or empty quotes", () => {
    expect(matchesDocumentTextQuote(sampleMarkdown, "水与电解质：准备 3L 饮用水")).toBe(false);
    expect(matchesDocumentTextQuote(sampleMarkdown, "已删除的旧段落")).toBe(false);
    expect(matchesDocumentTextQuote(sampleMarkdown, "   ")).toBe(false);
  });
});

describe("ArtifactsStore document_text anchor status", () => {
  it("keeps formatted-Markdown selections active and marks them stale only after text changes", async () => {
    const root = await makeTempDir();
    let nowMs = Date.parse("2026-12-28T10:00:00.000Z");
    const store = new ArtifactsStore(path.join(root, "artifacts"), {
      now: () => new Date(nowMs),
    });

    try {
      const created = await store.create({
        kind: "document",
        title: "Hiking Checklist",
        files: [
          {
            path: "document.md",
            data: [
              "# 准备清单",
              "",
              "- **饮水与电解质**：准备 1.5L–2L 饮用水",
              "- 执行 `codexhost doctor` 检查 [排障指南](https://example.com/guide)",
              "",
              "| 装备 | 规格 |",
              "| --- | --- |",
              "| 冲锋衣 | **三层压胶** |",
            ].join("\n"),
          },
        ],
      });

      const boldComment = await store.createCommentDraft({
        artifactId: created.artifact.id,
        anchorVersion: 1,
        anchor: {
          kind: "document_text",
          filePath: "document.md",
          quote: "水与电解质：准备 1.5L–2L 饮",
        },
        body: "夏季建议加到 2.5L",
      });

      const codeLinkComment = await store.createCommentDraft({
        artifactId: created.artifact.id,
        anchorVersion: 1,
        anchor: {
          kind: "document_text",
          filePath: "document.md",
          quote: "执行 codexhost doctor 检查 排障指南",
        },
        body: "补充排查步骤",
      });

      const tableComment = await store.createCommentDraft({
        artifactId: created.artifact.id,
        anchorVersion: 1,
        anchor: {
          kind: "document_text",
          filePath: "document.md",
          quote: "冲锋衣\t三层压胶",
        },
        body: "注明防水指数",
      });

      expect(boldComment.anchorStatus).toBe("active");
      expect(codeLinkComment.anchorStatus).toBe("active");
      expect(tableComment.anchorStatus).toBe("active");

      // Update v2: modify the water line so only boldComment becomes stale while others remain active.
      nowMs += 60_000;
      await store.update({
        artifactId: created.artifact.id,
        baseVersion: 1,
        patches: [
          {
            old: "- **饮水与电解质**：准备 1.5L–2L 饮用水",
            new: "- **饮水与电解质**：准备 2.5L 运动饮料",
          },
        ],
      });

      const listed = await store.listComments({ artifactId: created.artifact.id });
      const statusById = new Map(listed.comments.map((c) => [c.id, c.anchorStatus]));
      expect(statusById.get(boldComment.id)).toBe("stale");
      expect(statusById.get(codeLinkComment.id)).toBe("active");
      expect(statusById.get(tableComment.id)).toBe("active");
    } finally {
      store.close();
    }
  });
});
