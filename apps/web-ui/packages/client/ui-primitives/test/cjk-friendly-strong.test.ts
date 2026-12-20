import { describe, expect, it } from "vitest";

import { parseGfm } from "../src/markdown/parse.ts";

function extractStrongTexts(markdown: string): string[] {
  const tree = parseGfm(markdown);
  const results: string[] = [];

  function walk(node: unknown): void {
    if (!node || typeof node !== "object") return;
    const record = node as { type?: string; value?: string; children?: unknown[] };
    if (record.type === "strong") {
      const parts: string[] = [];
      const collect = (n: unknown): void => {
        if (!n || typeof n !== "object") return;
        const r = n as { value?: string; children?: unknown[] };
        if (typeof r.value === "string") parts.push(r.value);
        if (Array.isArray(r.children)) r.children.forEach(collect);
      };
      collect(record);
      results.push(parts.join(""));
      return;
    }
    if (Array.isArray(record.children)) {
      record.children.forEach(walk);
    }
  }

  walk(tree);
  return results;
}

describe("cjkFriendlyStrong", () => {
  it.each([
    ["围绕**「绝对纯净底板」**，先产出", ["「绝对纯净底板」"]],
    ["围绕**「绝对纯净底板」**。", ["「绝对纯净底板」"]],
    ["围绕**「绝对纯净底板」**先产出", ["「绝对纯净底板」"]],
    ["围绕**（重点说明）**，继续", ["（重点说明）"]],
    ["参考**《设计规范》**与**【核心要点】**执行", ["《设计规范》", "【核心要点】"]],
    ["他说**“真的很好”**，大家都同意", ["“真的很好”"]],
    ["文字**「内部（嵌套）」**文字", ["「内部（嵌套）」"]],
    ["**「开头加粗」**，然后继续", ["「开头加粗」"]],
    ["围绕**「甲」**和**「乙」**展开", ["「甲」", "「乙」"]],
    ["これは**「テスト」**です", ["「テスト」"]],
  ])("parses CJK strong emphasis for %s", (input, expected) => {
    expect(extractStrongTexts(input)).toEqual(expected);
  });

  it.each([
    ["字**，**字"],
    ["字**。**字"],
    ["字**」**字"],
    ["字**）**字"],
    ["围绕*「单个星号」*，先产出"],
  ])("does not falsely open strong emphasis for %s", (input) => {
    expect(extractStrongTexts(input)).toEqual([]);
  });
});
