import { describe, expect, it } from "vitest";
import {
  formatMentionInsertionText,
  formatWorkspaceFileDropMention,
  parseWorkspaceFileDrag,
} from "../src/client/workspace-file-drag.ts";

describe("workspace file drag-drop payload parsing and @file mention formatting", () => {
  it("parses valid file and directory drag payloads and rejects malformed input", () => {
    expect(
      parseWorkspaceFileDrag(
        JSON.stringify({
          path: "/ws/src/index.ts",
          relativePath: "src/index.ts",
          kind: "file",
        }),
      ),
    ).toEqual({
      path: "/ws/src/index.ts",
      relativePath: "src/index.ts",
      kind: "file",
    });

    expect(
      parseWorkspaceFileDrag(
        JSON.stringify({
          path: "/ws/src/components",
          relativePath: "src/components",
          kind: "directory",
        }),
      ),
    ).toEqual({
      path: "/ws/src/components",
      relativePath: "src/components",
      kind: "directory",
    });

    expect(parseWorkspaceFileDrag("invalid")).toBeUndefined();
    expect(
      parseWorkspaceFileDrag(JSON.stringify({ path: "", relativePath: "a", kind: "file" })),
    ).toBeUndefined();
    expect(
      parseWorkspaceFileDrag(JSON.stringify({ path: "/a", relativePath: "a\x00b", kind: "file" })),
    ).toBeUndefined();
  });

  it("formats @relativePath mentions via formatFileMention including quoted directories", () => {
    expect(
      formatWorkspaceFileDropMention({
        path: "/ws/src/app.ts",
        relativePath: "src/app.ts",
        kind: "file",
      }),
    ).toBe("@src/app.ts");

    expect(
      formatWorkspaceFileDropMention({
        path: "/ws/src/components",
        relativePath: "src/components",
        kind: "directory",
      }),
    ).toBe("@src/components/");

    expect(
      formatWorkspaceFileDropMention({
        path: "/ws/docs/my folder",
        relativePath: "docs/my folder",
        kind: "directory",
      }),
    ).toBe('@"docs/my folder/"');

    expect(
      formatWorkspaceFileDropMention({
        path: "/ws/docs/my notes.md",
        relativePath: "docs/my notes.md",
        kind: "file",
      }),
    ).toBe('@"docs/my notes.md"');
  });

  it("adds leading space only when inserting directly after non-whitespace", () => {
    expect(formatMentionInsertionText("", 0, "@src/a.ts")).toBe("@src/a.ts ");
    expect(formatMentionInsertionText("check ", 6, "@src/a.ts")).toBe("@src/a.ts ");
    expect(formatMentionInsertionText("check", 5, "@src/a.ts")).toBe(" @src/a.ts ");
  });
});
