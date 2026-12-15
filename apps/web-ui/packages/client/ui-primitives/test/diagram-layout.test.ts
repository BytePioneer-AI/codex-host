import { describe, expect, it } from "vitest";

import {
  isSpatialDiagramCode,
  MAX_DIAGRAM_ALIGN_CHARS,
  splitWideDiagramRuns,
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
    ["ASCII directory tree", "txt", "src/\n|-- index.ts\n`-- utils.ts"],
  ])("detects %s as column-aligned diagram", (_label, lang, code) => {
    expect(isSpatialDiagramCode(code, lang)).toBe(true);
  });

  it.each([
    ["empty block", undefined, ""],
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

  it("splits East Asian wide runs while skipping ASCII-only, halfwidth katakana, and oversized inputs", () => {
    expect(splitWideDiagramRuns("┌────┐\n│ OK │\n└────┘")).toBeUndefined();
    expect(splitWideDiagramRuns("ｶﾀｶﾅ 123")).toBeUndefined();
    expect(splitWideDiagramRuns("汉".repeat(MAX_DIAGRAM_ALIGN_CHARS + 1))).toBeUndefined();

    expect(splitWideDiagramRuns("│ 手机端，OK │")).toEqual([
      { text: "│ ", wide: false },
      { text: "手机端，", wide: true },
      { text: "OK │", wide: false },
    ]);
  });
});
