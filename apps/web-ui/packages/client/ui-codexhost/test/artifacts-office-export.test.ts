import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  DOCX_MIME_TYPE,
  buildMarkdownDocxBlob,
  buildPrintableDocumentHtml,
} from "../src/client/artifacts/share/document-office-export.ts";
import { buildExportMenuItems } from "../src/client/artifacts/viewer/viewer-bar-menus.ts";

describe("document office export (.docx & printable PDF HTML)", () => {
  it("packages a standards-compliant OOXML .docx archive with Chinese, inline styles, lists, tables, code blocks, and XML escaping", async () => {
    const markdown = [
      "# 接口设计规范 & 架构说明",
      "",
      "## 核心约定",
      "",
      '支持 **粗体**、*斜体*、~~删除线~~、`a < b && c > "d"` 与 [官方文档](https://example.com/docs?x=1&y=2)。',
      "",
      "### 列表与嵌套",
      "",
      "- 无序项一",
      "  - 嵌套子项 <alpha>",
      "- 无序项二",
      "",
      "1. 第一步",
      "2. 第二步",
      "",
      "#### 引用与代码块",
      "",
      "> 关键原则：保持 A & B < C，绝不泄漏非法控制字符\u0000\u0007\u000B\u001F。",
      "",
      "```ts",
      'const ok = left < right && tag !== "<script>";',
      "  return ok;",
      "```",
      "",
      "| 字段 | 类型 | 说明 |",
      "| --- | :---: | ---: |",
      "| `id` | string | 主键 & 唯一标识 |",
      "| `expr` | boolean | 判断 `x < y && z > 0` |",
      "",
      "---",
    ].join("\n");

    const blob = buildMarkdownDocxBlob({ title: "接口设计规范", markdown });
    expect(blob.type).toBe(DOCX_MIME_TYPE);

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const files = unzipSync(bytes);

    expect(Object.keys(files).sort()).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "word/_rels/document.xml.rels",
      "word/document.xml",
      "word/numbering.xml",
      "word/styles.xml",
    ]);

    const contentTypes = strFromU8(files["[Content_Types].xml"]!);
    expect(contentTypes).toContain("/word/document.xml");
    expect(contentTypes).toContain("/word/styles.xml");
    expect(contentTypes).toContain("/word/numbering.xml");

    const rootRels = strFromU8(files["_rels/.rels"]!);
    expect(rootRels).toContain('Target="word/document.xml"');

    const docRels = strFromU8(files["word/_rels/document.xml.rels"]!);
    expect(docRels).toContain('Target="styles.xml"');
    expect(docRels).toContain('Target="numbering.xml"');
    expect(docRels).toContain('Target="https://example.com/docs?x=1&amp;y=2"');
    expect(docRels).toContain('TargetMode="External"');

    const stylesXml = strFromU8(files["word/styles.xml"]!);
    expect(stylesXml).toContain('w:styleId="Heading1"');
    expect(stylesXml).toContain('w:styleId="Heading4"');
    expect(stylesXml).toContain("PingFang SC");
    expect(stylesXml).toContain("Microsoft YaHei");

    const documentXml = strFromU8(files["word/document.xml"]!);
    // Headings & Chinese text
    expect(documentXml).toContain('w:pStyle w:val="Heading1"');
    expect(documentXml).toContain("接口设计规范 &amp; 架构说明");
    expect(documentXml).toContain('w:pStyle w:val="Heading2"');
    expect(documentXml).toContain("核心约定");
    expect(documentXml).toContain('w:pStyle w:val="Heading3"');
    expect(documentXml).toContain('w:pStyle w:val="Heading4"');

    // Inline formatting & hyperlink
    expect(documentXml).toContain("<w:b/>");
    expect(documentXml).toContain("<w:i/>");
    expect(documentXml).toContain("<w:strike/>");
    expect(documentXml).toContain('w:rStyle w:val="InlineCode"');
    expect(documentXml).toContain("<w:hyperlink ");
    expect(documentXml).toContain("官方文档");

    // Nested list & ordered list numbering
    expect(documentXml).toContain('<w:ilvl w:val="0"/>');
    expect(documentXml).toContain('<w:ilvl w:val="1"/>');
    expect(documentXml).toContain('<w:numId w:val="1"/>');
    expect(documentXml).toContain('<w:numId w:val="2"/>');

    // Table structure & header shading
    expect(documentXml).toContain("<w:tbl>");
    expect(documentXml).toContain("<w:tblHeader/>");
    expect(documentXml).toContain('w:fill="F3F4F6"');
    expect(documentXml).toContain("主键 &amp; 唯一标识");

    // Code block preserves indentation and escapes XML special chars
    expect(documentXml).toContain('w:pStyle w:val="CodeBlock"');
    expect(documentXml).toContain(
      "const ok = left &lt; right &amp;&amp; tag !== &quot;&lt;script&gt;&quot;;",
    );
    expect(documentXml).toContain('xml:space="preserve">  return ok;</w:t>');

    // Illegal XML 1.0 control characters stripped and raw unescaped <tag> absent
    expect(documentXml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u);
    expect(documentXml).toContain("&lt;alpha&gt;");
    expect(documentXml).toContain("a &lt; b &amp;&amp; c &gt; &quot;d&quot;");
  });

  it("prepends title as Heading1 when markdown lacks a leading H1 and handles empty content safely", async () => {
    const withoutH1 = buildMarkdownDocxBlob({
      title: "季度复盘",
      markdown: "正文内容",
    });
    const xml = strFromU8(
      unzipSync(new Uint8Array(await withoutH1.arrayBuffer()))["word/document.xml"]!,
    );
    expect(xml).toContain('w:pStyle w:val="Heading1"');
    expect(xml).toContain("季度复盘");

    const emptyDoc = buildMarkdownDocxBlob({ title: "", markdown: "" });
    const emptyXml = strFromU8(
      unzipSync(new Uint8Array(await emptyDoc.arrayBuffer()))["word/document.xml"]!,
    );
    expect(emptyXml).toContain("<w:p/>");
  });

  it("builds printable PDF HTML with @page styles, rendered Markdown, and XSS sanitization", () => {
    const markdown = [
      "# 发布清单",
      "",
      "普通段落 **加粗** 与 `code`。",
      "",
      '<script>alert("xss")</script>',
      '<img src="https://example.com/a.png" onerror="alert(1)" alt="diagram">',
      '<a href="javascript:alert(2)" onclick="evil()">bad link</a>',
      '<iframe src="https://evil.example"></iframe>',
      "",
      "| 项目 | 状态 |",
      "| --- | --- |",
      "| 构建 | 通过 |",
    ].join("\n");

    const html = buildPrintableDocumentHtml({ title: "发布清单 <v1>", markdown });
    expect(html).toContain("@page");
    expect(html).toContain("size: A4;");
    expect(html).toContain("@media print");
    expect(html).toContain("break-inside: avoid");
    expect(html).toContain("break-after: avoid");
    expect(html).toContain("<title>发布清单 &lt;v1&gt;</title>");
    expect(html).toContain("<h1>发布清单</h1>");
    expect(html).toContain("<strong>加粗</strong>");
    expect(html).toContain("<table>");

    // XSS vectors stripped (including slash-delimited event attributes & CSP script-src 'none')
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html.toLowerCase()).not.toContain("<iframe");
    expect(html.toLowerCase()).not.toContain("onerror=");
    expect(html.toLowerCase()).not.toContain("onclick=");
    expect(html.toLowerCase()).not.toContain("javascript:");
    expect(html).toContain("script-src 'none'");

    const slashBypassHtml = buildPrintableDocumentHtml({
      title: "Bypass Probe",
      markdown: '<div><img src=x /onerror="parent.document.body.dataset.probe=1"></div>',
    });
    expect(slashBypassHtml.toLowerCase()).not.toContain("onerror");
    expect(slashBypassHtml).not.toContain("dataset.probe");
  });

  it("lists .docx and .pdf ahead of .md and .html in document export menu", () => {
    const t = ((key: string) => key) as unknown as Parameters<typeof buildExportMenuItems>[3];
    const items = buildExportMenuItems("document", "document.md", false, t, {
      showBindWorkspace: true,
      projectName: "codex-host",
    });

    expect(items.map((item) => item.id)).toEqual([
      "export-heading",
      "export-docx",
      "export-pdf",
      "export-md",
      "export-html",
      "sep-export-actions",
      "bind-workspace",
      "copy-md",
    ]);
    expect(items.map((item) => ("value" in item ? item.value : undefined))).toEqual([
      undefined,
      ".docx",
      ".pdf",
      ".md",
      ".html",
      undefined,
      "codex-host",
      undefined,
    ]);
  });
});
