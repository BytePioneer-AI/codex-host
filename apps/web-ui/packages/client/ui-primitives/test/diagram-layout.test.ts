import { describe, expect, it } from "vitest";

import {
  isSpatialDiagramCode,
  MAX_DIAGRAM_ALIGN_CHARS,
  splitDiagramRuns,
} from "../src/markdown/diagram-layout.ts";

describe("spatial diagram detection and wide-run splitting", () => {
  it.each([
    [
      "UI wireframe with box drawing",
      undefined,
      "┌────────────────────┐\n│  DemoApp 手机端    │\n└────────────────────┘",
    ],
    ["streaming first border line", undefined, "┌──────────────────────────────────────┐"],
    [
      "architecture tree with vertical bars and branches",
      "text",
      "    客户端\n      │\n      ▼\n   ┌──┴──┐\n   ├── A\n   └── B",
    ],
    [
      "ASCII table with border and pipe rows",
      "ascii",
      "+--------+--------+\n| Module | Status |\n+--------+--------+",
    ],
    ["arrow flow", "text", "   begin\n     ↓\n   adjust\n     ↓\n   stop"],
    ["spot comparison", "text", "  A        B\n  ●        ⬮"],
    ["block plot", "text", "   ▄\n   █\n   ▀"],
    ["wave plot", "text", "A   ∿∿∿∿\nB   ∿∿∿∿"],
    ["ASCII directory tree", "txt", "src/\n|-- index.ts\n`-- utils.ts"],
  ])("detects %s as column-aligned diagram", (_label, lang, code) => {
    expect(isSpatialDiagramCode(code, lang)).toBe(true);
  });

  it.each([
    ["empty block", undefined, ""],
    ["arrow in prose", "text", "Go → next\nMore details → end"],
    ["plain command line", undefined, "npm run build:web:ui -- --output /tmp/out"],
    ["plain prose note", "text", "First line of explanation\nSecond line with | single pipe"],
    [
      "highlighted TypeScript containing box-drawing string literals",
      "ts",
      'const box = "┌────────┐\\n│ sample │\\n└────────┘";',
    ],
    ["highlighted shell script with pipes", "bash", "cat file.txt | grep pattern | sort -u"],
  ])("keeps %s on default wrapping", (_label, lang, code) => {
    expect(isSpatialDiagramCode(code, lang)).toBe(false);
  });

  it("keeps strokes, fallback symbols and whole emoji in terminal cells", () => {
    const source = "───●◎◇🔴👩‍🔬──";
    const runs = splitDiagramRuns(source);
    expect(runs?.map((run) => run.columns)).toEqual([3, 1, 1, 1, 2, 2, 2]);
    expect(runs?.map((run) => run.text).join("")).toBe(source);
  });

  it("splits East Asian wide runs while skipping ASCII-only, halfwidth katakana, and oversized inputs", () => {
    expect(splitDiagramRuns("+---+\n|OK |\n+---+")).toBeUndefined();
    expect(splitDiagramRuns("ｶﾀｶﾅ 123")).toBeUndefined();
    expect(splitDiagramRuns("汉".repeat(MAX_DIAGRAM_ALIGN_CHARS + 1))).toBeUndefined();

    expect(splitDiagramRuns("│ 手机端，OK │")).toEqual([
      { text: "│", wide: false, columns: 1 },
      { text: " ", wide: false },
      { text: "手机端，", wide: true },
      { text: "OK ", wide: false },
      { text: "│", wide: false, columns: 1 },
    ]);
  });
});
