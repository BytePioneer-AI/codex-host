import { describe, expect, it } from "vitest";
import type { Root as MdastRoot } from "mdast";
import { parseGfm, parseGfmWithMath } from "../src/markdown/parse.ts";
import { extractMarkdownPlainText } from "../src/markdown/plain-text.ts";

function firstChildOf(markdown: string): MdastRoot["children"][number] | undefined {
  const root: MdastRoot = parseGfmWithMath(markdown);
  const paragraph = root.children[0];
  if (paragraph?.type !== "paragraph") return undefined;
  return paragraph.children[0];
}

describe("file-citation directive grammar", () => {
  it("parses a quoted path with an optional purpose", () => {
    expect(
      firstChildOf(':codex-file-citation{path="C:/example/source.pdf" purpose="source"}'),
    ).toMatchObject({
      type: "codexFileCitation",
      path: "C:/example/source.pdf",
      purpose: "source",
    });
    expect(firstChildOf(':codex-file-citation{path="/tmp/notes.md"}')).toMatchObject({
      type: "codexFileCitation",
      path: "/tmp/notes.md",
    });
  });

  it("keeps annotation directives on the annotation node", () => {
    expect(firstChildOf(':codex-annotation{index="2"}')).toMatchObject({
      type: "codexAnnotation",
      index: "2",
    });
  });

  it("leaves a name-only colon fragment as plain text", () => {
    expect(firstChildOf(":codex-file-citation-not-a-directive")?.type).toBe("text");
  });

  it("leaves bare, empty-path, missing-path, and incomplete streaming directives as plain text", () => {
    for (const input of [
      ":codex-file-citation",
      ':codex-file-citation{path=""}',
      ':codex-file-citation{path="   "}',
      ':codex-file-citation{purpose="source"}',
      ':codex-file-citation{path="src/de',
    ]) {
      expect(firstChildOf(input)).toMatchObject({ type: "text", value: input });
      expect(extractMarkdownPlainText(input)).toBe(input.replace(/\s+/g, " "));
    }
  });

  it("projects an unresolvable citation as the path, not the marker", () => {
    expect(extractMarkdownPlainText('see :codex-file-citation{path="notes.md"} here')).toContain(
      "notes.md",
    );
    expect(
      extractMarkdownPlainText('see :codex-file-citation{path="notes.md"} here'),
    ).not.toContain(":codex-file-citation");
  });
});

describe("assistant output markers", () => {
  const path = "D:\\Demo #1\\50%\\图.html";
  const marker = "\ue200visualize\ue202" + JSON.stringify({ path, mode: "wide" }) + "\ue201";
  const template =
    '::artifact-template{skill_name="artifact-template-report" skill_directory="/tmp/My Template" display_name="Report" artifact_kind="document"}';

  it.each([
    ["GFM", parseGfm],
    ["GFM with math", parseGfmWithMath],
  ] as const)("resolves only supported outputs in %s", (_, parse) => {
    const unknown =
      '\ue200new-output\ue202{"title":"[x](https://example.org)","path":"/tmp/new.html"}\ue201';
    const paragraph = parse(marker + " " + template + " " + unknown).children[0];
    expect(paragraph).toMatchObject({
      children: [
        { type: "codexOutput", path, value: "图.html" },
        { type: "text", value: " " },
        { type: "codexOutput", path: "/tmp/My Template/SKILL.md", value: "Report" },
        { type: "text", value: " " },
        { type: "codexOutput", value: "new-output · [x](https://example.org)" },
      ],
    });
    expect(paragraph).not.toHaveProperty("children.4.path");
  });

  it("defers only unfinished output tails during streaming", () => {
    for (const input of [
      marker.slice(0, -4),
      template.slice(0, -1),
      ':codex-file-citation{path="a}b',
    ]) {
      expect(parseGfm(input, true).children[0]).toMatchObject({
        children: [{ type: "codexOutput", value: "" }],
      });
      expect(firstChildOf(input)).toMatchObject({ value: input });
    }
  });

  it("keeps examples literal and unsupported targets inactive", () => {
    for (const input of [
      marker.replace("{", "{!"),
      '\ue200visualize\ue202{"path":"https://example.org/page.html"}\ue201',
      '\ue200visualize\ue202{"path":"//share/a.html"}\ue201',
      '\ue200visualize\ue202{"path":"/tmp/a.txt"}\ue201',
      marker.replace("visualize", "other"),
      template.replace("/tmp/My Template", "javascript:bad"),
    ]) {
      expect(firstChildOf(input)).not.toHaveProperty("path");
    }
    expect(extractMarkdownPlainText(marker + " " + template)).toBe("图.html Report");
    expect(extractMarkdownPlainText("\ue200cite\ue202ref1\ue202ref2\ue201")).toBe(
      "cite · ref1 · ref2",
    );
    expect(firstChildOf("`" + marker + "`")).toMatchObject({ type: "inlineCode", value: marker });
    expect(parseGfm("~~~\n" + template + "\n~~~").children[0]).toMatchObject({
      type: "code",
      value: template,
    });
  });
});
