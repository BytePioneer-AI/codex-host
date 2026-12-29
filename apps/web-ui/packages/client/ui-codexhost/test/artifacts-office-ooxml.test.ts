import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  classifyDocumentEntry,
  formatArtifactByteSize,
  readArtifactFileBytes,
} from "../src/client/artifacts/viewer/artifact-binary-reader.ts";
import {
  OoxmlParseError,
  parseDocxBytes,
  parsePptxBytes,
} from "../src/client/artifacts/viewer/office-ooxml-parser.ts";

const SAMPLE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02,
]);
const SAMPLE_JPG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

function buildSampleDocx(): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>架构评审报告</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="标题 2"/></w:pPr>
      <w:r><w:t>核心指标</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:b/></w:rPr><w:t>加粗重点</w:t></w:r>
      <w:r><w:rPr><w:b w:val="0"/><w:i/></w:rPr><w:t xml:space="preserve"> 与斜体 </w:t></w:r>
      <w:r><w:rPr><w:u w:val="single"/><w:strike/></w:rPr><w:t>下划线删除</w:t></w:r>
      <w:r><w:rPr><w:rFonts w:ascii="JetBrains Mono"/></w:rPr><w:t>parseDocx()</w:t></w:r>
      <w:hyperlink r:id="rIdLinkOk">
        <w:r><w:t>参考链接</w:t></w:r>
      </w:hyperlink>
      <w:hyperlink r:id="rIdLinkEvil">
        <w:r><w:t>危险链接</w:t></w:r>
      </w:hyperlink>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>无序条目</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr>
      <w:r><w:t>有序条目</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:trPr><w:tblHeader/></w:trPr>
        <w:tc>
          <w:tcPr><w:gridSpan w:val="2"/></w:tcPr>
          <w:p><w:r><w:t>合并表头</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>吞吐量</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>1200 req/s</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:docPr id="1" name="Chart 1" descr="季度架构图"/>
            <a:graphic>
              <a:graphicData>
                <a:blip r:embed="rIdImg1"/>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
    <w:p>
      <w:r><w:br w:type="page"/></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLinkOk" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/spec?v=1&amp;lang=zh" TargetMode="External"/>
  <Relationship Id="rIdLinkEvil" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/chart.png"/>
</Relationships>`;

  const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="10">
    <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="20">
    <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="10"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="20"/></w:num>
</w:numbering>`;

  return zipSync({
    "word/document.xml": strToU8(documentXml),
    "word/_rels/document.xml.rels": strToU8(relsXml),
    "word/numbering.xml": strToU8(numberingXml),
    "word/media/chart.png": SAMPLE_PNG_BYTES,
  });
}

function buildSamplePptx(): Uint8Array {
  // Deliberately list slide2 before slide1 in presentation.xml to verify slide order follows sldIdLst.
  const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rIdSlideA"/>
    <p:sldId id="257" r:id="rIdSlideB"/>
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`;

  const presRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdSlideA" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
  <Relationship Id="rIdSlideB" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`;

  const slide2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="609600" y="685800"/><a:ext cx="10972800" cy="1371600"/></a:xfrm></p:spPr>
        <p:txBody>
          <a:p><a:r><a:rPr b="1"/><a:t>开场封面：年度复盘</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
        <p:txBody>
          <a:p>
            <a:pPr lvl="0"><a:buChar char="•"/></a:pPr>
            <a:r><a:t>离线原生渲染</a:t></a:r>
          </a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;

  const slide2RelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdNotes1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`;

  const notesSlide1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
         xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>先介绍背景，再展示指标对比。</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="PageNum"/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:notes>`;

  const slide1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>数据与架构图</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:graphicFrame>
        <a:graphic>
          <a:graphicData>
            <a:tbl>
              <a:tr>
                <a:tc gridSpan="2"><a:txBody><a:p><a:r><a:t>阶段总览</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc hMerge="1"><a:txBody><a:p/></a:txBody></a:tc>
              </a:tr>
              <a:tr>
                <a:tc><a:txBody><a:p><a:r><a:t>Q1</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>98.5%</a:t></a:r></a:p></a:txBody></a:tc>
              </a:tr>
            </a:tbl>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="5" name="Picture 1" descr="系统拓扑图"/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdPic1"/></p:blipFill>
        <p:spPr><a:xfrm><a:off x="6096000" y="1371600"/><a:ext cx="5486400" cy="4114800"/></a:xfrm></p:spPr>
      </p:pic>
    </p:spTree>
  </p:cSld>
</p:sld>`;

  const slide1RelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdPic1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/topology.jpg"/>
</Relationships>`;

  return zipSync({
    "ppt/presentation.xml": strToU8(presentationXml),
    "ppt/_rels/presentation.xml.rels": strToU8(presRelsXml),
    "ppt/slides/slide2.xml": strToU8(slide2Xml),
    "ppt/slides/_rels/slide2.xml.rels": strToU8(slide2RelsXml),
    "ppt/notesSlides/notesSlide1.xml": strToU8(notesSlide1Xml),
    "ppt/slides/slide1.xml": strToU8(slide1Xml),
    "ppt/slides/_rels/slide1.xml.rels": strToU8(slide1RelsXml),
    "ppt/media/topology.jpg": SAMPLE_JPG_BYTES,
  });
}

describe("office-ooxml-parser (.docx & .pptx)", () => {
  it("parses .docx headings, inline styles, safe hyperlinks, lists, merged-column tables, page breaks, and embedded images", () => {
    const parsed = parseDocxBytes(buildSampleDocx());

    expect(parsed.format).toBe("docx");
    expect(parsed.title).toBe("架构评审报告");
    expect(parsed.headings).toEqual([
      { id: "架构评审报告", level: 1, text: "架构评审报告" },
      { id: "核心指标", level: 2, text: "核心指标" },
    ]);

    const paragraph = parsed.blocks.find((b) => b.kind === "paragraph");
    expect(paragraph?.kind).toBe("paragraph");
    if (paragraph?.kind === "paragraph") {
      const textRuns = paragraph.runs.filter((r) => r.kind === "text");
      expect(textRuns[0]).toMatchObject({ text: "加粗重点", bold: true });
      expect(textRuns[1]).toMatchObject({ text: " 与斜体 ", italic: true });
      expect(textRuns[1]?.bold).toBeUndefined();
      expect(textRuns[2]).toMatchObject({ text: "下划线删除", underline: true, strike: true });
      expect(textRuns[3]).toMatchObject({ text: "parseDocx()", code: true });
      expect(textRuns[4]).toMatchObject({
        text: "参考链接",
        href: "https://example.com/spec?v=1&lang=zh",
      });
      // Unsafe javascript: URL is stripped while preserving visible text.
      expect(textRuns[5]).toMatchObject({ text: "危险链接" });
      expect(textRuns[5]?.href).toBeUndefined();
    }

    const listItems = parsed.blocks.filter((b) => b.kind === "list_item");
    expect(listItems).toHaveLength(2);
    expect(listItems[0]).toMatchObject({ ordered: false, level: 0, text: "无序条目" });
    expect(listItems[1]).toMatchObject({ ordered: true, level: 1, text: "有序条目" });

    const table = parsed.blocks.find((b) => b.kind === "table");
    expect(table?.kind).toBe("table");
    if (table?.kind === "table") {
      expect(table.rows).toHaveLength(2);
      expect(table.rows[0]?.isHeader).toBe(true);
      expect(table.rows[0]?.cells[0]).toMatchObject({ colSpan: 2 });
      expect(table.rows[0]?.cells[0]?.paragraphs[0]?.text).toBe("合并表头");
      expect(table.rows[1]?.cells[1]?.paragraphs[0]?.text).toBe("1200 req/s");
    }

    const imageBlock = parsed.blocks.find((b) => b.kind === "image");
    expect(imageBlock?.kind).toBe("image");
    if (imageBlock?.kind === "image") {
      expect(imageBlock.alt).toBe("季度架构图");
      const asset = parsed.media[imageBlock.mediaId];
      expect(asset).toBeDefined();
      expect(asset?.mediaType).toBe("image/png");
      expect(asset?.path).toBe("word/media/chart.png");
      expect(Array.from(asset!.bytes)).toEqual(Array.from(SAMPLE_PNG_BYTES));
    }

    expect(parsed.blocks.some((b) => b.kind === "page_break")).toBe(true);
    expect(parsed.plainText).toContain("架构评审报告");
    expect(parsed.plainText).toContain("1200 req/s");
  });

  it("parses .pptx in presentation.xml slide order with titles, bullets, tables, speaker notes, and embedded images", () => {
    const deck = parsePptxBytes(buildSamplePptx());

    expect(deck.format).toBe("pptx");
    expect(deck.title).toBe("开场封面：年度复盘");
    expect(deck.aspectRatio).toBeCloseTo(16 / 9, 4);
    expect(deck.slides).toHaveLength(2);

    const first = deck.slides[0]!;
    expect(first.index).toBe(1);
    expect(first.title).toBe("开场封面：年度复盘");
    expect(first.notes).toBe("先介绍背景，再展示指标对比。");
    expect(first.elements[0]).toMatchObject({
      kind: "text",
      role: "title",
      box: { x: 5, y: 10, w: 90, h: 20 },
    });
    expect(first.elements[1]).toMatchObject({
      kind: "text",
      role: "body",
      paragraphs: [{ text: "离线原生渲染", bullet: "unordered", level: 0 }],
    });

    const second = deck.slides[1]!;
    expect(second.index).toBe(2);
    expect(second.title).toBe("数据与架构图");
    expect(second.notes).toBe("");

    const tableEl = second.elements.find((e) => e.kind === "table");
    expect(tableEl?.kind).toBe("table");
    if (tableEl?.kind === "table") {
      expect(tableEl.rows[0]?.cells).toHaveLength(1);
      expect(tableEl.rows[0]?.cells[0]?.colSpan).toBe(2);
      expect(tableEl.rows[1]?.cells[1]?.paragraphs[0]?.text).toBe("98.5%");
    }

    const imageEl = second.elements.find((e) => e.kind === "image");
    expect(imageEl?.kind).toBe("image");
    if (imageEl?.kind === "image") {
      expect(imageEl.alt).toBe("系统拓扑图");
      const asset = deck.media[imageEl.mediaId];
      expect(asset?.mediaType).toBe("image/jpeg");
      expect(asset?.path).toBe("ppt/media/topology.jpg");
      expect(Array.from(asset!.bytes)).toEqual(Array.from(SAMPLE_JPG_BYTES));
    }
  });

  it("rejects corrupted ZIP buffers, missing parts, and zip-bomb payloads", () => {
    expect(() => parseDocxBytes(new Uint8Array([1, 2, 3, 4, 5]))).toThrow(OoxmlParseError);
    expect(() => parsePptxBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff]))).toThrow(
      OoxmlParseError,
    );

    const emptyZip = zipSync({ "hello.txt": strToU8("not office") });
    expect(() => parseDocxBytes(emptyZip)).toThrow(/missing word\/document\.xml/iu);
    expect(() => parsePptxBytes(emptyZip)).toThrow(/no slides found/iu);

    // Highly compressible payload exceeding maxUnzipBytes triggers zip-bomb rejection.
    const hugeZeros = new Uint8Array(128 * 1024);
    const bombZip = zipSync({ "word/document.xml": hugeZeros }, { level: 9 });
    expect(bombZip.byteLength).toBeLessThan(2048);
    expect(() => parseDocxBytes(bombZip, { maxUnzipBytes: 16 * 1024 })).toThrow(OoxmlParseError);
    try {
      parseDocxBytes(bombZip, { maxUnzipBytes: 16 * 1024 });
    } catch (error) {
      expect(error).toBeInstanceOf(OoxmlParseError);
      expect((error as OoxmlParseError).code).toBe("size_limit");
    }
  });
});

describe("artifact-binary-reader helpers", () => {
  it("classifies document entries by path extension and MIME fallback", () => {
    expect(classifyDocumentEntry("report/final.pdf")).toBe("pdf");
    expect(classifyDocumentEntry("Q4-SPEC.DOCX?v=2")).toBe("docx");
    expect(classifyDocumentEntry("slides/deck.PPTX#slide=1")).toBe("pptx");
    expect(classifyDocumentEntry("notes/summary.md")).toBe("markdown");
    expect(classifyDocumentEntry("blob-without-ext", "application/pdf")).toBe("pdf");
    expect(
      classifyDocumentEntry(
        "blob-without-ext",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document; charset=binary",
      ),
    ).toBe("docx");
    expect(
      classifyDocumentEntry(
        "blob-without-ext",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ),
    ).toBe("pptx");
    expect(classifyDocumentEntry("README", "text/markdown")).toBe("markdown");
  });

  it("formats byte sizes cleanly across boundaries", () => {
    expect(formatArtifactByteSize(0)).toBe("0 B");
    expect(formatArtifactByteSize(-10)).toBe("0 B");
    expect(formatArtifactByteSize(Number.NaN)).toBe("0 B");
    expect(formatArtifactByteSize(512)).toBe("512 B");
    expect(formatArtifactByteSize(1024)).toBe("1 KB");
    expect(formatArtifactByteSize(1536)).toBe("1.5 KB");
    expect(formatArtifactByteSize(248 * 1024)).toBe("248 KB");
    expect(formatArtifactByteSize(Math.round(1.4 * 1024 * 1024))).toBe("1.4 MB");
    expect(formatArtifactByteSize(Math.round(2.5 * 1024 * 1024 * 1024))).toBe("2.5 GB");
  });

  it("reassembles chunked base64 reads when truncated and enforces maxBytes ceiling", async () => {
    const payload = new Uint8Array([10, 20, 30, 40, 50, 60, 70]);
    const offsets: number[] = [];
    const result = await readArtifactFileBytes("art_test123", {
      path: "report.pdf",
      chunkBytes: 3,
      maxBytes: 1024,
      readChunk: async ({ offset, limit }) => {
        offsets.push(offset);
        const slice = payload.subarray(offset, offset + limit);
        const b64 = btoa(String.fromCharCode(...slice));
        return {
          artifactId: "art_test123",
          version: 2,
          path: "report.pdf",
          sha256: "a".repeat(64),
          mediaType: "application/pdf",
          byteLength: payload.byteLength,
          encoding: "base64",
          content: b64,
          truncated: offset + slice.byteLength < payload.byteLength,
        };
      },
    });

    expect(offsets).toEqual([0, 3, 6]);
    expect(result.mediaType).toBe("application/pdf");
    expect(result.byteLength).toBe(7);
    expect(Array.from(result.bytes)).toEqual([10, 20, 30, 40, 50, 60, 70]);

    await expect(
      readArtifactFileBytes("art_big", {
        maxBytes: 4,
        readChunk: async () => ({
          artifactId: "art_big",
          version: 1,
          path: "huge.pdf",
          sha256: "b".repeat(64),
          mediaType: "application/pdf",
          byteLength: 100,
          encoding: "base64",
          content: "",
          truncated: true,
        }),
      }),
    ).rejects.toThrow(/exceeds/iu);
  });
});
