import { describe, expect, it } from "vitest";
import {
  parseMarkdownToRichDoc,
  richMarkdownSchema,
  serializeRichDocToMarkdown,
} from "../src/client/artifacts/viewer/editor/markdown-rich-codec.ts";

function roundTrip(markdown: string): string {
  return serializeRichDocToMarkdown(parseMarkdownToRichDoc(markdown));
}

describe("Artifact rich document Markdown codec", () => {
  it("handles empty and whitespace-only documents cleanly", () => {
    const emptyDoc = parseMarkdownToRichDoc("");
    expect(emptyDoc.childCount).toBe(1);
    expect(emptyDoc.firstChild?.type).toBe(richMarkdownSchema.nodes.paragraph);
    expect(serializeRichDocToMarkdown(emptyDoc)).toBe("");
    expect(roundTrip("   \n\n  ")).toBe("");
  });

  it("round-trips headings H1-H3, paragraphs, and CJK prose", () => {
    const md = [
      "# Porcelain Noir 可用性审查",
      "",
      "审查对象：主题简报 v1 的全部 token 与状态，确保中英文混排清晰稳定。",
      "",
      "## 一、怎么查的",
      "",
      "### 1.1 对比度复核",
      "",
      "所有正文与控件边框都满足 WCAG 2.x 基准。",
    ].join("\n");

    expect(roundTrip(md)).toBe(md);
  });

  it("round-trips inline styles, nested marks, inline code, and links", () => {
    const md =
      'Mix **bold**, *italic*, **bold *and italic***, ~~removed~~, `const a = x < 1 && y > 0`, [Docs](https://example.com/docs), and [Titled](https://example.com "Spec").';

    expect(roundTrip(md)).toBe(md);
  });

  it("escapes backticks inside inline code spans safely", () => {
    const doc = richMarkdownSchema.nodes.doc!.create(null, [
      richMarkdownSchema.nodes.paragraph!.create(null, [
        richMarkdownSchema.text("Use "),
        richMarkdownSchema.text("a ` b", [richMarkdownSchema.marks.code!.create()]),
        richMarkdownSchema.text(" here."),
      ]),
    ]);
    const serialized = serializeRichDocToMarkdown(doc);
    expect(serialized).toBe("Use ``a ` b`` here.");
    expect(roundTrip(serialized)).toBe(serialized);
  });

  it("round-trips bullet lists, ordered lists, nested lists, and task lists", () => {
    const md = [
      "- Alpha item",
      "- Beta item",
      "  - Nested child",
      "",
      "1. First step",
      "2. Second step",
      "",
      "- [x] Completed task",
      "- [ ] Pending task",
    ].join("\n");

    expect(roundTrip(md)).toBe(md);
  });

  it("round-trips blockquotes and horizontal rules", () => {
    const md = [
      "> Keep the editing surface calm and focused.",
      ">",
      "> Preserve every line of user Markdown.",
      "",
      "---",
      "",
      "After divider.",
    ].join("\n");

    expect(roundTrip(md)).toBe(md);
  });

  it("preserves fenced code blocks with language tags including mermaid diagrams losslessly", () => {
    const md = [
      "```ts",
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "```",
      "",
      "```mermaid",
      "graph TD",
      "  A[Draft] --> B{Saved?}",
      "  B -->|Yes| C[v2]",
      "  B -->|No| D[Keep editing]",
      "```",
    ].join("\n");

    const doc = parseMarkdownToRichDoc(md);
    expect(doc.child(0).type).toBe(richMarkdownSchema.nodes.code_block);
    expect(doc.child(0).attrs.params).toBe("ts");
    expect(doc.child(1).type).toBe(richMarkdownSchema.nodes.code_block);
    expect(doc.child(1).attrs.params).toBe("mermaid");
    expect(serializeRichDocToMarkdown(doc)).toBe(md);
  });

  it("round-trips GFM tables with column alignments, inline code, and escaped pipes", () => {
    const md = [
      "| Field | Type | Notes |",
      "| :--- | :---: | ---: |",
      "| `id` | **string** | a \\| b |",
      "| `count` | number | 42 |",
    ].join("\n");

    const doc = parseMarkdownToRichDoc(md);
    expect(doc.child(0).type).toBe(richMarkdownSchema.nodes.table);
    expect(serializeRichDocToMarkdown(doc)).toBe(md);
  });

  it("never silently drops raw HTML blocks or inline image syntax", () => {
    const md = [
      "<details>",
      "<summary>Raw HTML block</summary>",
      "</details>",
      "",
      "Inline figure: ![Architecture](diagram.png)",
    ].join("\n");

    const out = roundTrip(md);
    expect(out).toContain("<details>");
    expect(out).toContain("<summary>Raw HTML block</summary>");
    expect(out).toContain("</details>");
    expect(out).toContain("![Architecture](diagram.png)");
  });
});
