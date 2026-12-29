import { afterEach, describe, expect, it } from "vitest";
import {
  buildMarkdownTocTree,
  extractMarkdownHeadings,
  filterMarkdownHeadings,
} from "../src/client/markdown/markdown-toc.ts";
import {
  MAX_INLINE_EDIT_BYTES,
  SPLIT_PREVIEW_MIN_WIDTH,
  acceptDiskVersion,
  applySaveConflict,
  applySaveError,
  applySaveSuccess,
  beginSave,
  canEnableSplitPreview,
  createEditSession,
  detectLineEnding,
  discardDraft,
  enterEditMode,
  exitEditMode,
  isEditDirty,
  isFileInlineEditable,
  normalizeTextForEditor,
  observeExternalVersion,
  restoreLineEnding,
  toggleSplitPreview,
  updateDraft,
} from "../src/client/edit-state.ts";
import { applyTabIndentation } from "../src/client/InlineTextEditor.tsx";
import { createTextStore, editDocumentKey } from "../src/client/store.ts";
import en from "../src/client/locales/en.json";
import zh from "../src/client/locales/zh.json";

describe("Markdown TOC extraction and tree building", () => {
  it("extracts ATX and Setext headings while skipping frontmatter, code fences, and blockquotes", () => {
    const markdown = [
      "---",
      "title: Ignored",
      "# Not a heading in frontmatter",
      "---",
      "",
      "# 概述 `Overview`",
      "",
      "> ## Quoted heading ignored",
      "",
      "```md",
      "# Heading inside backtick fence",
      "```",
      "",
      "~~~",
      "## Heading inside tilde fence",
      "~~~",
      "",
      "## **快速开始** [Link](https://example.com) ##",
      "",
      "### 安装步骤",
      "",
      "### 安装步骤",
      "",
      "Setext Section",
      "--------------",
    ].join("\n");

    const headings = extractMarkdownHeadings(markdown);
    expect(headings).toEqual([
      { id: "概述-overview", depth: 1, text: "概述 Overview", line: 6, index: 0 },
      { id: "快速开始-link", depth: 2, text: "快速开始 Link", line: 18, index: 1 },
      { id: "安装步骤", depth: 3, text: "安装步骤", line: 20, index: 2 },
      { id: "安装步骤-2", depth: 3, text: "安装步骤", line: 22, index: 3 },
      { id: "setext-section", depth: 2, text: "Setext Section", line: 24, index: 4 },
    ]);

    const tree = buildMarkdownTocTree(headings);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.text).toBe("概述 Overview");
    expect(tree[0]?.indent).toBe(0);
    expect(tree[0]?.children.map((child) => child.text)).toEqual([
      "快速开始 Link",
      "Setext Section",
    ]);
    expect(tree[0]?.children[0]?.children.map((child) => child.id)).toEqual([
      "安装步骤",
      "安装步骤-2",
    ]);
  });

  it("keeps underscores in titles and does not read a list item above a rule as a heading", () => {
    const markdown = [
      "# 1. Set foo_bar_baz and `__init__`",
      "",
      "- last item",
      "---",
      "",
      "1. last step",
      "---",
      "",
      "## _Next_ **steps**",
    ].join("\n");
    expect(extractMarkdownHeadings(markdown).map((h) => [h.text, h.line, h.index])).toEqual([
      ["1. Set foo_bar_baz and __init__", 1, 0],
      ["Next steps", 9, 1],
    ]);
  });

  it("strips emphasis with adjacent or repeated markers", () => {
    const texts = (markdown: string) => extractMarkdownHeadings(markdown).map((h) => h.text);
    expect(texts("## **aa****bb**")).toEqual(["aabb"]);
    expect(texts("## *aa**bb*")).toEqual(["aabb"]);
    expect(texts("## **aa** **bb**")).toEqual(["aa bb"]);
    expect(texts("## \\**not bold**")).toEqual(["*not bold*"]);
    expect(texts("## \\*italic\\*")).toEqual(["*italic*"]);
    expect(texts("## 𠮷_name_ and 𠮷**bold**")).toEqual(["𠮷_name_ and 𠮷bold"]);
  });

  it.each([
    [
      ["Setup", "Setup", "Setup-2", "Setup"],
      ["setup", "setup-2", "setup-2-2", "setup-3"],
    ],
    [
      ["Setup", "Setup-2", "Setup", "Setup"],
      ["setup", "setup-2", "setup-3", "setup-4"],
    ],
  ])("keeps generated heading IDs unique alongside literal suffixes", (titles, ids) => {
    const headings = extractMarkdownHeadings(titles.map((title) => `## ${title}`).join("\n"));
    expect(headings.map((heading) => heading.id)).toEqual(ids);
  });

  it("normalizes indent relative to shallowest heading and filters case-insensitively", () => {
    const headings = extractMarkdownHeadings("## Alpha\n#### Beta\n## Gamma");
    const tree = buildMarkdownTocTree(headings);
    expect(tree.map((node) => [node.text, node.indent])).toEqual([
      ["Alpha", 0],
      ["Gamma", 0],
    ]);
    expect(tree[0]?.children[0]?.indent).toBe(2);

    expect(filterMarkdownHeadings(headings, "beta").map((h) => h.text)).toEqual(["Beta"]);
    expect(filterMarkdownHeadings(headings, "  ").length).toBe(3);
  });
});

describe("Inline edit eligibility rules", () => {
  const base = {
    sessionId: "local-thread-1",
    path: "docs/README.md",
    unviewable: false,
    isBinaryDocument: false,
    loadMode: "text-pages" as const,
    sizeBytes: 1024,
    textBytes: 1024,
    remoteBlocked: false,
    metaAvailable: true,
  };

  it("allows local editable text, markdown, code, and non-binary complete files up to 2 MiB", () => {
    expect(isFileInlineEditable(base)).toBe(true);
    expect(isFileInlineEditable({ ...base, sizeBytes: MAX_INLINE_EDIT_BYTES })).toBe(true);
    expect(isFileInlineEditable({ ...base, path: "index.html", loadMode: "bytes-complete" })).toBe(
      true,
    );
  });

  it("rejects remote sessions, binary/unviewable files, renderer-owned previews, and files > 2 MiB", () => {
    expect(isFileInlineEditable({ ...base, sessionId: "web-remote:peer:t1" })).toBe(false);
    expect(isFileInlineEditable({ ...base, sessionId: "remote-control:t1" })).toBe(false);
    expect(isFileInlineEditable({ ...base, unviewable: true })).toBe(false);
    expect(isFileInlineEditable({ ...base, isBinaryDocument: true })).toBe(false);
    expect(isFileInlineEditable({ ...base, loadMode: "renderer" })).toBe(false);
    expect(isFileInlineEditable({ ...base, sizeBytes: MAX_INLINE_EDIT_BYTES + 1 })).toBe(false);
    expect(isFileInlineEditable({ ...base, textBytes: MAX_INLINE_EDIT_BYTES + 1 })).toBe(false);
    expect(isFileInlineEditable({ ...base, remoteBlocked: true })).toBe(false);
    expect(isFileInlineEditable({ ...base, metaAvailable: false })).toBe(false);
  });

  it("gates split live preview on Markdown and wide containers", () => {
    expect(canEnableSplitPreview(true, SPLIT_PREVIEW_MIN_WIDTH)).toBe(true);
    expect(canEnableSplitPreview(true, SPLIT_PREVIEW_MIN_WIDTH - 1)).toBe(false);
    expect(canEnableSplitPreview(false, 1200)).toBe(false);
  });
});

describe("Inline edit session state machine (save, conflict, external changes, discard)", () => {
  it("tracks dirty state, saves cleanly, and clears conflict after force overwrite or disk reload", () => {
    let session = createEditSession();
    expect(session.mode).toBe("preview");
    expect(isEditDirty(session)).toBe(false);

    session = enterEditMode(session, { content: "# V1\n", version: "v1" });
    expect(session.mode).toBe("edit");
    expect(isEditDirty(session)).toBe(false);

    // Clean external change triggers auto-reload without conflict.
    const cleanWatch = observeExternalVersion(session, "v2");
    expect(cleanWatch.shouldAutoReload).toBe(true);
    expect(cleanWatch.state.conflict).toBeUndefined();

    session = acceptDiskVersion(session, { content: "# V2\n", version: "v2" });
    expect(session.draftContent).toBe("# V2\n");
    expect(session.baseVersion).toBe("v2");

    // Local edit marks draft dirty; external change surfaces conflict instead of auto-reloading.
    session = updateDraft(session, "# V2 edited\n");
    expect(isEditDirty(session)).toBe(true);
    const dirtyWatch = observeExternalVersion(session, "v3");
    expect(dirtyWatch.shouldAutoReload).toBe(false);
    expect(dirtyWatch.state.conflict).toEqual({ kind: "external-change", observedVersion: "v3" });
    session = dirtyWatch.state;

    // Optimistic-lock save conflict preserves user draft and attaches server's latest snapshot.
    session = beginSave(session);
    expect(session.saveStatus).toBe("saving");
    session = applySaveConflict(session, {
      currentVersion: "v3",
      currentSha256: "sha-v3",
      currentContent: "# V3 from disk\n",
      bytes: 15,
      mtimeMs: 1_700_000_000_000,
    });
    expect(session.saveStatus).toBe("idle");
    expect(session.draftContent).toBe("# V2 edited\n");
    expect(session.conflict?.kind).toBe("save-conflict");

    // Accepting disk version resets draft cleanly.
    const reloaded = acceptDiskVersion(session, {
      content: "# V3 from disk\n",
      version: "v3",
      sha256: "sha-v3",
    });
    expect(isEditDirty(reloaded)).toBe(false);
    expect(reloaded.conflict).toBeUndefined();

    // Force-overwrite save success updates base version/sha256 and clears conflict.
    const forced = applySaveSuccess(beginSave(session), {
      savedContent: "# V2 edited\n",
      version: "v4",
      sha256: "sha-v4",
    });
    expect(isEditDirty(forced)).toBe(false);
    expect(forced.saveStatus).toBe("saved");
    expect(forced.baseVersion).toBe("v4");
    expect(forced.baseSha256).toBe("sha-v4");
    expect(forced.conflict).toBeUndefined();

    // Error state and discard/exit transitions behave deterministically.
    const errored = applySaveError(updateDraft(forced, "changed"), "Network error");
    expect(errored.saveStatus).toBe("error");
    expect(errored.saveError).toBe("Network error");
    const discarded = discardDraft(errored);
    expect(isEditDirty(discarded)).toBe(false);
    expect(discarded.saveError).toBeUndefined();

    const split = toggleSplitPreview(discarded, true);
    expect(split.splitPreview).toBe(true);
    const exited = exitEditMode(split);
    expect(exited.mode).toBe("preview");
    expect(exited.splitPreview).toBe(false);
  });

  it("handles 2-space Tab indentation and Shift+Tab unindentation", () => {
    const single = applyTabIndentation("hello", 0, 0, false);
    expect(single).toEqual({ value: "  hello", selectionStart: 2, selectionEnd: 2 });

    const multi = applyTabIndentation("a\nb\nc", 0, 3, false);
    expect(multi.value).toBe("  a\n  b\nc");

    const unindented = applyTabIndentation("  a\n  b\nc", 0, 7, true);
    expect(unindented.value).toBe("a\nb\nc");
  });

  it("keeps zh and en locale key sets strictly aligned", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });

  it("detects CRLF, normalizes editor text to LF, and restores CRLF and BOM on save", () => {
    expect(detectLineEnding("plain")).toBe("lf");
    expect(detectLineEnding("a\nb\n")).toBe("lf");
    expect(detectLineEnding("a\r\nb\r\n")).toBe("crlf");

    const raw = "\uFEFFline 1\r\nline 2\r\n";
    let session = enterEditMode(createEditSession(), {
      content: raw,
      version: "v1",
      sha256: "sha-1",
    });
    expect(session.lineEnding).toBe("crlf");
    expect(session.baseContent).toBe("\uFEFFline 1\nline 2\n");
    expect(session.draftContent).toBe("\uFEFFline 1\nline 2\n");
    expect(isEditDirty(session)).toBe(false);

    session = updateDraft(session, "\uFEFFline 1\nline 2 edited\n");
    expect(restoreLineEnding(session.draftContent, session.lineEnding)).toBe(
      "\uFEFFline 1\r\nline 2 edited\r\n",
    );
    expect(restoreLineEnding("a\nb\n", "lf")).toBe("a\nb\n");
  });
});

describe("TextStore edit persistence across remount and session switches", () => {
  const originalStorage = globalThis.localStorage;

  afterEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: originalStorage,
      configurable: true,
    });
  });

  function installMemoryStorage(): Map<string, string> {
    const map = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => {
          map.set(key, value);
        },
        removeItem: (key: string) => {
          map.delete(key);
        },
      },
      configurable: true,
    });
    return map;
  }

  it("persists edit drafts & conflicts keyed by host + session + path and cleans up on save/discard", () => {
    const storage = installMemoryStorage();
    const handle = createTextStore();

    const docA = editDocumentKey("session-1", "docs/README.md", "local");
    const docB = editDocumentKey("session-1", "docs/README.md", "remote-host-2");
    const docC = editDocumentKey("session-2", "docs/README.md", "local");
    expect(new Set([docA, docB, docC]).size).toBe(3);

    const store1 = handle.create("session-1");
    let draft = enterEditMode(createEditSession(), {
      content: "# Draft\r\n",
      version: "v1",
      sha256: "sha-v1",
    });
    draft = updateDraft(draft, "# Draft modified\n");
    draft = applySaveConflict(beginSave(draft), {
      currentVersion: "v2",
      currentSha256: "sha-v2",
      currentContent: "# Disk\r\n",
      bytes: 8,
      mtimeMs: 123,
    });
    // Simulate in-flight saving interrupted during unmount/switch.
    draft = beginSave(draft);
    store1.actions.setEditSession(docA, draft);

    // Re-create store instance for the same session scope (simulates session switch away and back).
    const restored = handle.create("session-1");
    const recovered = restored.getSnapshot().edits[docA];
    expect(recovered).toBeDefined();
    expect(recovered?.mode).toBe("edit");
    expect(recovered?.draftContent).toBe("# Draft modified\n");
    expect(recovered?.lineEnding).toBe("crlf");
    expect(recovered?.conflict?.kind).toBe("save-conflict");
    expect(recovered?.saveStatus).toBe("idle");

    // Different session scope remains isolated.
    const otherSessionStore = handle.create("session-2");
    expect(otherSessionStore.getSnapshot().edits[docA]).toBeUndefined();

    // Clearing the entry removes both in-memory entry and localStorage key.
    restored.actions.clearEditSession(docA);
    expect(restored.getSnapshot().edits[docA]).toBeUndefined();
    expect(storage.size).toBe(0);
  });

  it("caps retained edit drafts to prevent unbounded growth", () => {
    installMemoryStorage();
    const store = createTextStore().create("session-cap");
    for (let i = 0; i < 25; i += 1) {
      const key = editDocumentKey("session-cap", `file-${String(i)}.md`, "local");
      const edit = enterEditMode(createEditSession(), {
        content: `content-${String(i)}`,
        version: `v${String(i)}`,
      });
      store.actions.setEditSession(key, edit);
    }
    const keys = Object.keys(store.getSnapshot().edits);
    expect(keys.length).toBe(20);
    expect(
      store.getSnapshot().edits[editDocumentKey("session-cap", "file-0.md", "local")],
    ).toBeUndefined();
    expect(
      store.getSnapshot().edits[editDocumentKey("session-cap", "file-24.md", "local")],
    ).toBeDefined();
  });
});
