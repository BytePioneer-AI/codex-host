import { describe, expect, it } from "vitest";
import { AllSelection, TextSelection, type EditorState } from "prosemirror-state";
import { redoDepth, undoDepth } from "prosemirror-history";
import {
  applyRichEditorTransaction,
  createRichEditorState,
  executeRichFormatCommand,
} from "../src/client/artifacts/viewer/editor/ArtifactRichEditor.tsx";
import {
  parseMarkdownToRichDoc,
  richMarkdownSchema,
  sanitizeRichLinkHref,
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

  it("blocks dangerous URL protocols in sanitizeRichLinkHref, Markdown parsing, and link toDOM", () => {
    expect(sanitizeRichLinkHref("https://example.com/docs?a=1#top")).toBe(
      "https://example.com/docs?a=1#top",
    );
    expect(sanitizeRichLinkHref("http://localhost:3000/test")).toBe("http://localhost:3000/test");
    expect(sanitizeRichLinkHref("mailto:team@example.com")).toBe("mailto:team@example.com");
    expect(sanitizeRichLinkHref("#section-1")).toBe("#section-1");
    expect(sanitizeRichLinkHref("docs/spec.md#v2")).toBe("docs/spec.md#v2");
    expect(sanitizeRichLinkHref("./dir/file:v2.md")).toBe("./dir/file:v2.md");
    expect(sanitizeRichLinkHref("/guide/intro")).toBe("/guide/intro");

    expect(sanitizeRichLinkHref("javascript:alert(1)")).toBeNull();
    expect(sanitizeRichLinkHref("  JaVaScRiPt:alert(1)  ")).toBeNull();
    expect(sanitizeRichLinkHref("java\tscript:alert(1)")).toBeNull();
    expect(sanitizeRichLinkHref("\u0000javascript:alert(1)")).toBeNull();
    expect(sanitizeRichLinkHref("vbscript:msgbox(1)")).toBeNull();
    expect(sanitizeRichLinkHref("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeRichLinkHref("//evil.example/phish")).toBeNull();
    expect(sanitizeRichLinkHref("file:///etc/passwd")).toBeNull();
    expect(sanitizeRichLinkHref("custom:payload")).toBeNull();

    const doc = parseMarkdownToRichDoc(
      "[Safe](https://example.com) and [Evil](javascript:alert(1)) and [Data](data:text/html,hi) and [Local](docs/a.md)",
    );
    const linkHrefs: string[] = [];
    doc.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type === richMarkdownSchema.marks.link) {
          linkHrefs.push(String(mark.attrs.href));
        }
      }
    });
    expect(linkHrefs).toEqual(["https://example.com", "docs/a.md"]);
    expect(doc.textContent).toBe("Safe and Evil and Data and Local");

    // Defense-in-depth: toDOM must never emit an unsafe href even if constructed programmatically.
    const unsafeMark = richMarkdownSchema.marks.link!.create({
      href: "javascript:alert(1)",
      title: "Trap",
    });
    const domSpec = richMarkdownSchema.marks.link!.spec.toDOM!(unsafeMark, true);
    expect(JSON.stringify(domSpec)).not.toContain("javascript:");
    expect(JSON.stringify(domSpec)).not.toContain('"href"');
  });
});

function findNodeRange(
  state: EditorState,
  typeName: string,
): { readonly from: number; readonly to: number } {
  let found: { from: number; to: number } | null = null;
  state.doc.descendants((node, pos) => {
    if (found === null && node.type.name === typeName) {
      found = { from: pos, to: pos + node.nodeSize };
      return false;
    }
    return undefined;
  });
  if (found === null) throw new Error(`Expected node of type ${typeName}`);
  return found;
}

describe("Artifact rich editor undo/redo selection boundary", () => {
  const MIXED_DOC = [
    "# 架构评审",
    "",
    "这是正文第一段，准备在末尾追加内容。",
    "",
    "| 模块 | 负责人 | 状态 | 备注 |",
    "| --- | --- | --- | --- |",
    "| 解析器 | Alice | 通过 | 零丢字 |",
    "| 编辑器 | Bob | 验证中 | 撤销回归 |",
    "",
    "## 后续计划",
    "",
    "- 完成宽表排版验收",
    "- 清理历史选区残留",
  ].join("\n");

  it("keeps selection inside the edited paragraph after typing, bold, undo, and redo", () => {
    let state = createRichEditorState(MIXED_DOC);
    const dispatch = (tr: Parameters<typeof applyRichEditorTransaction>[1]) => {
      state = applyRichEditorTransaction(state, tr);
    };

    const paraRange = findNodeRange(state, "paragraph");
    const insertPos = paraRange.to - 1;
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, insertPos)));
    dispatch(state.tr.insertText("重点结论"));

    const boldFrom = insertPos;
    const boldTo = insertPos + "重点结论".length;
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, boldFrom, boldTo)));
    expect(executeRichFormatCommand(state, dispatch, "bold")).toBe(true);
    expect(serializeRichDocToMarkdown(state.doc)).toContain("**重点结论**");

    expect(executeRichFormatCommand(state, dispatch, "undo")).toBe(true);
    const tableRangeAfterUndo = findNodeRange(state, "table");
    const listRangeAfterUndo = findNodeRange(state, "bullet_list");
    expect(state.selection.$from.sameParent(state.selection.$to)).toBe(true);
    expect(state.selection.to).toBeLessThan(tableRangeAfterUndo.from);
    expect(state.selection.to).toBeLessThan(listRangeAfterUndo.from);

    expect(executeRichFormatCommand(state, dispatch, "redo")).toBe(true);
    const tableRangeAfterRedo = findNodeRange(state, "table");
    const listRangeAfterRedo = findNodeRange(state, "bullet_list");
    expect(serializeRichDocToMarkdown(state.doc)).toContain("**重点结论**");
    expect(state.selection.$from.sameParent(state.selection.$to)).toBe(true);
    expect(state.selection.to).toBeLessThan(tableRangeAfterRedo.from);
    expect(state.selection.to).toBeLessThan(listRangeAfterRedo.from);
  });

  it("clamps an inflated cross-block selection spanning paragraph, table, and list on undo/redo", () => {
    let state = createRichEditorState(MIXED_DOC);
    const dispatch = (tr: Parameters<typeof applyRichEditorTransaction>[1]) => {
      state = applyRichEditorTransaction(state, tr);
    };

    const paraRange = findNodeRange(state, "paragraph");
    const insertPos = paraRange.to - 1;
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, insertPos)));
    dispatch(state.tr.insertText("关键"));

    // Simulate a stale/inflated selection spanning paragraph -> table -> following bullet list
    // before bold + undo + redo (or an AllSelection captured in history).
    const listRange = findNodeRange(state, "bullet_list");
    const listTextPos = listRange.from + 3;
    const boldFrom = insertPos;
    const boldTo = insertPos + "关键".length;

    // Step 1: bold inside paragraph, then simulate browser selection inflation across table & list
    // right before undo (and also verify an AllSelection bookmark cannot survive undo/redo).
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, boldFrom, boldTo)));
    expect(executeRichFormatCommand(state, dispatch, "bold")).toBe(true);
    expect(undoDepth(state)).toBeGreaterThan(0);

    // Inflate selection across paragraph, entire table, and next section list.
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, boldFrom, listTextPos)));
    expect(state.selection.$from.sameParent(state.selection.$to)).toBe(false);

    // Undo should never leave a cross-block selection spanning table/list.
    expect(executeRichFormatCommand(state, dispatch, "undo")).toBe(true);
    expect(redoDepth(state)).toBeGreaterThan(0);
    const tableAfterUndo = findNodeRange(state, "table");
    expect(state.selection.$from.sameParent(state.selection.$to)).toBe(true);
    expect(state.selection.to).toBeLessThan(tableAfterUndo.from);

    // Redo should restore the bold mark cleanly with selection strictly inside the paragraph.
    expect(executeRichFormatCommand(state, dispatch, "redo")).toBe(true);
    const tableAfterRedo = findNodeRange(state, "table");
    expect(serializeRichDocToMarkdown(state.doc)).toContain("**关键**");
    expect(state.selection.$from.sameParent(state.selection.$to)).toBe(true);
    expect(state.selection.to).toBeLessThan(tableAfterRedo.from);

    // Also guard when an edit was recorded while AllSelection was active before a narrow mark edit.
    dispatch(state.tr.setSelection(new AllSelection(state.doc)));
    dispatch(state.tr.addMark(boldFrom, boldTo, richMarkdownSchema.marks.em!.create()));
    expect(executeRichFormatCommand(state, dispatch, "undo")).toBe(true);
    const tableAfterAllUndo = findNodeRange(state, "table");
    expect(state.selection.empty).toBe(true);
    expect(state.selection.to).toBeLessThan(tableAfterAllUndo.from);
    expect(executeRichFormatCommand(state, dispatch, "redo")).toBe(true);
    const tableAfterAllRedo = findNodeRange(state, "table");
    expect(state.selection.empty).toBe(true);
    expect(state.selection.to).toBeLessThan(tableAfterAllRedo.from);
  });

  it("resolves reference-style images to standalone inline syntax and preserves escaped Markdown literals", () => {
    const refImgMd = '![Logo][logo]\n\n[logo]: https://example.com/logo.png "Brand"';
    const refImgOut = roundTrip(refImgMd);
    expect(refImgOut).toBe('![Logo](https://example.com/logo.png "Brand")');

    const escapedMd = "\\*literal\\* and \\[label\\](url)";
    const escapedDoc = parseMarkdownToRichDoc(escapedMd);
    const serializedEscaped = serializeRichDocToMarkdown(escapedDoc);
    const reparsed = parseMarkdownToRichDoc(serializedEscaped);
    expect(reparsed.textContent).toBe("*literal* and [label](url)");
    expect(reparsed.firstChild?.firstChild?.marks ?? []).toHaveLength(0);

    // Literal "# heading" typed in a paragraph must not become an H1 after round-trip
    const literalPara = richMarkdownSchema.nodes.doc!.create(null, [
      richMarkdownSchema.nodes.paragraph!.create(null, [richMarkdownSchema.text("# literal")]),
    ]);
    const serializedPara = serializeRichDocToMarkdown(literalPara);
    const reparsedPara = parseMarkdownToRichDoc(serializedPara);
    expect(reparsedPara.firstChild?.type).toBe(richMarkdownSchema.nodes.paragraph);
    expect(reparsedPara.firstChild?.textContent).toBe("# literal");
  });
});
