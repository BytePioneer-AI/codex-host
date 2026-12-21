import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  computeHoverPreviewWindow,
  extractHoverTargetFromElement,
  hoverPreviewErrorKey,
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
    expect(parseInlineFileLocation("/repo/c#proj/Program.cs")).toEqual({
      path: "/repo/c#proj/Program.cs",
    });
    expect(parseInlineFileLocation("/repo/c#proj/Program.cs#L12-L34")).toEqual({
      path: "/repo/c#proj/Program.cs",
      startLine: 12,
      endLine: 34,
    });
  });

  it("extracts structured data-file-* attributes from MarkdownFileLink elements", () => {
    const dom = new JSDOM(
      `<!doctype html><span role="button" title="/repo/c#proj/Program.cs" data-file-path="/repo/c#proj/Program.cs" data-file-line="12" data-file-end-line="34"><span>see Program</span></span>`,
    );
    const span = dom.window.document.querySelector("span[role='button']")!;
    const inner = span.firstElementChild!;
    expect(extractHoverTargetFromElement(inner)).toEqual({
      anchor: span,
      target: {
        path: "/repo/c#proj/Program.cs",
        startLine: 12,
        endLine: 34,
      },
    });
  });

  it("extracts relative file path and line range from inline-code mention buttons", () => {
    const dom = new JSDOM(
      `<!doctype html><code><button type="button" title="src/client/app.ts:42-50"><span>src/client/app.ts:42-50</span></button></code>`,
    );
    const button = dom.window.document.querySelector("code button")!;
    const inner = button.firstElementChild!;
    expect(extractHoverTargetFromElement(inner)).toEqual({
      anchor: button,
      target: {
        path: "src/client/app.ts",
        startLine: 42,
        endLine: 50,
      },
    });
  });

  it("maps error codes to localized keys without leaking raw server strings", () => {
    expect(hoverPreviewErrorKey("workspace-file/not-found")).toBe("fileHover.notFound");
    expect(hoverPreviewErrorKey("workspace-file/outside-workspace")).toBe(
      "fileHover.outsideWorkspace",
    );
    expect(hoverPreviewErrorKey("workspace-file/not-text")).toBe("fileHover.notText");
    expect(hoverPreviewErrorKey("remote/offline")).toBe("fileHover.remoteOffline");
    expect(hoverPreviewErrorKey("unknown/code")).toBe("fileHover.unavailable");
    expect(hoverPreviewErrorKey()).toBe("fileHover.unavailable");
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
