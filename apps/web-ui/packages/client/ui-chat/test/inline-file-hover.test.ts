import { describe, expect, it } from "vitest";
import {
  computeHoverPreviewWindow,
  parseInlineFileLocation,
} from "../src/client/chat/inline-file-hover.ts";

describe("inline file hover target parsing and preview window math", () => {
  it("parses file paths with optional line ranges from title and label text", () => {
    expect(parseInlineFileLocation("@src/client/FilesBody.tsx")).toEqual({
      path: "src/client/FilesBody.tsx",
    });
    expect(parseInlineFileLocation('@"docs/my file.md"')).toEqual({
      path: "docs/my file.md",
    });
    expect(parseInlineFileLocation("/repo/src/app.ts:42-55")).toEqual({
      path: "/repo/src/app.ts",
      startLine: 42,
      endLine: 55,
    });
    expect(parseInlineFileLocation("src/app.ts#L10-L18")).toEqual({
      path: "src/app.ts",
      startLine: 10,
      endLine: 18,
    });
    expect(parseInlineFileLocation("src/app.ts", "app.ts:24-30")).toEqual({
      path: "src/app.ts",
      startLine: 24,
      endLine: 30,
    });
  });

  it("rejects URLs, directories, and image files", () => {
    expect(parseInlineFileLocation("https://example.com/foo.ts")).toBeUndefined();
    expect(parseInlineFileLocation("@src/components/")).toBeUndefined();
    expect(parseInlineFileLocation("assets/logo.png")).toBeUndefined();
    expect(parseInlineFileLocation("")).toBeUndefined();
  });

  it("computes bounded preview windows and highlight ranges", () => {
    expect(computeHoverPreviewWindow()).toEqual({ offset: 1, limit: 22 });
    expect(computeHoverPreviewWindow(2, 5)).toEqual({
      offset: 1,
      limit: 16,
      highlightStart: 2,
      highlightEnd: 5,
    });
    expect(computeHoverPreviewWindow(50, 56)).toEqual({
      offset: 46,
      limit: 17,
      highlightStart: 50,
      highlightEnd: 56,
    });
  });
});
