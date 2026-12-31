import { describe, expect, it } from "vitest";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";
import { readEditorDetectText } from "../src/client/input/editor/projection.ts";
import {
  formatMentionInsertionText,
  formatWorkspaceFileDropMention,
  isSameWorkspaceDropTarget,
  parseWorkspaceFileDrag,
} from "../src/client/workspace-file-drag.ts";

describe("workspace file drag-drop payload parsing and @file mention formatting", () => {
  it("parses valid file and directory drag payloads, preserves spaces, and rejects malformed input", () => {
    expect(
      parseWorkspaceFileDrag(
        JSON.stringify({
          path: "/ws/src/index.ts",
          relativePath: "src/index.ts",
          kind: "file",
          workspaceRoot: "/ws",
          sessionId: "s1",
        }),
      ),
    ).toEqual({
      path: "/ws/src/index.ts",
      relativePath: "src/index.ts",
      kind: "file",
      workspaceRoot: "/ws",
      sessionId: "s1",
    });

    // POSIX filenames with trailing spaces must not be truncated by .trim().
    const trailingSpace = parseWorkspaceFileDrag(
      JSON.stringify({
        path: "/ws/notes/draft ",
        relativePath: "notes/draft ",
        kind: "file",
        workspaceRoot: "/ws",
      }),
    );
    expect(trailingSpace).toEqual({
      path: "/ws/notes/draft ",
      relativePath: "notes/draft ",
      kind: "file",
      workspaceRoot: "/ws",
    });
    expect(formatWorkspaceFileDropMention(trailingSpace!)).toBe('@"notes/draft "');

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
      parseWorkspaceFileDrag(JSON.stringify({ path: "   ", relativePath: "a", kind: "file" })),
    ).toBeUndefined();
    expect(
      parseWorkspaceFileDrag(JSON.stringify({ path: "/a", relativePath: "a\x00b", kind: "file" })),
    ).toBeUndefined();
  });

  it("enforces workspace isolation across local, split, remote, and unattributed drop payloads", () => {
    const localPayload = {
      path: "/repo-a/src/app.ts",
      relativePath: "src/app.ts",
      kind: "file" as const,
      workspaceRoot: "/repo-a/",
      sessionId: "sess-a",
    };
    expect(isSameWorkspaceDropTarget(localPayload, { sessionId: "sess-a", cwd: "/repo-a" })).toBe(
      true,
    );
    // Split pane in the same workspace is allowed even under another sessionId.
    expect(isSameWorkspaceDropTarget(localPayload, { sessionId: "sess-a2", cwd: "/repo-a" })).toBe(
      true,
    );
    // Different workspace is rejected.
    expect(isSameWorkspaceDropTarget(localPayload, { sessionId: "sess-b", cwd: "/repo-b" })).toBe(
      false,
    );
    // Blank / pending session without cwd rejects workspace-scoped drop.
    expect(isSameWorkspaceDropTarget(localPayload, { sessionId: undefined, cwd: undefined })).toBe(
      false,
    );

    // Remote sessions share "." / empty cwd, so they isolate strictly by sessionId.
    const remotePayload = {
      path: "src/app.ts",
      relativePath: "src/app.ts",
      kind: "file" as const,
      workspaceRoot: ".",
      sessionId: "web-remote:peer-1:t1",
    };
    expect(
      isSameWorkspaceDropTarget(remotePayload, { sessionId: "web-remote:peer-1:t1", cwd: "" }),
    ).toBe(false);
    expect(
      isSameWorkspaceDropTarget(
        {
          path: "src/app.ts",
          relativePath: "src/app.ts",
          kind: "file",
          sessionId: "web-remote:p1",
        },
        { sessionId: "web-remote:p1", cwd: undefined },
      ),
    ).toBe(true);
    expect(
      isSameWorkspaceDropTarget(
        {
          path: "src/app.ts",
          relativePath: "src/app.ts",
          kind: "file",
          sessionId: "web-remote:p1",
        },
        { sessionId: "web-remote:p2", cwd: undefined },
      ),
    ).toBe(false);
    // Missing origin metadata is rejected.
    expect(
      isSameWorkspaceDropTarget(
        { path: "/repo-a/a.ts", relativePath: "a.ts", kind: "file" },
        { sessionId: "sess-a", cwd: "/repo-a" },
      ),
    ).toBe(false);
  });

  it("formats @relativePath mentions via formatFileMention including quoted directories", () => {
    expect(
      formatWorkspaceFileDropMention({ path: "/ws/~", relativePath: "~", kind: "directory" }),
    ).toBe("@./~/");

    expect(
      formatWorkspaceFileDropMention({
        path: "/ws/~/my notes.md",
        relativePath: "~/my notes.md",
        kind: "file",
      }),
    ).toBe('@"./~/my notes.md"');

    expect(
      formatWorkspaceFileDropMention({
        path: "/ws/Makefile",
        relativePath: "Makefile",
        kind: "file",
      }),
    ).toBe('@"Makefile"');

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

  it("computes leading whitespace from detectText coordinates across newlines and chips", () => {
    expect(formatMentionInsertionText("", 0, "@src/a.ts")).toBe("@src/a.ts ");
    expect(formatMentionInsertionText("check ", 6, "@src/a.ts")).toBe("@src/a.ts ");
    expect(formatMentionInsertionText("check", 5, "@src/a.ts")).toBe(" @src/a.ts ");

    const emptyLexicon = new Map<"/" | "@" | "#", readonly string[]>();
    const runtime = new DraftEditorRuntime({
      onUpdate: () => {},
      openReference: () => false,
      activeClaimToken: () => null,
      lexicon: () => emptyLexicon,
      resolveLexicon: () => undefined,
    });
    const dispose = () => runtime.dispose();
    try {
      runtime.setDraft("line1\nline2");
      const spanAfterLine2 = runtime.caretSpan();
      const detectAfterLine2 = readEditorDetectText(runtime);
      expect(detectAfterLine2).toBe("line1\nline2");
      expect(
        runtime.insertAsyncText(
          spanAfterLine2,
          formatMentionInsertionText(detectAfterLine2, spanAfterLine2.start, "@src/a.ts"),
        ),
      ).toBe(true);
      expect(runtime.projection.clipboardText).toBe("line1\nline2 @src/a.ts ");

      // With a reference chip (1 ATOMIC_CHAR in detectText vs multi-char label in DOM).
      runtime.setDraft("");
      runtime.insertReference(
        { start: 0, end: 0 },
        {
          source: "workspace-file",
          ref: "@src/first.ts",
          label: "src/first.ts",
          appearance: "file",
          clipboardText: "@src/first.ts",
        },
        "",
      );
      const spanAfterChipSpace = runtime.caretSpan();
      const detectAfterChipSpace = readEditorDetectText(runtime);
      expect(detectAfterChipSpace).toBe("\ufffc ");
      expect(
        formatMentionInsertionText(
          detectAfterChipSpace,
          spanAfterChipSpace.start,
          "@src/second.ts",
        ),
      ).toBe("@src/second.ts ");

      // Also test directly after a chip without trailing space (deletes trailing space first).
      runtime.replaceText({ start: 1, end: 2 }, "");
      const spanRightAfterChip = runtime.caretSpan();
      const detectRightAfterChip = readEditorDetectText(runtime);
      expect(detectRightAfterChip).toBe("\ufffc");
      expect(
        formatMentionInsertionText(
          detectRightAfterChip,
          spanRightAfterChip.start,
          "@src/second.ts",
        ),
      ).toBe(" @src/second.ts ");
    } finally {
      dispose();
    }
  });
});
