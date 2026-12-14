// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { createElement, useRef, useState, useSyncExternalStore } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import { InlineTextEditor } from "../src/client/InlineTextEditor.tsx";
import { MarkdownToc } from "../src/client/markdown/MarkdownToc.tsx";
import { en, type SidebarDocumentPreviewKey } from "../src/client/locales.ts";
import { PLAIN_BODY_ID } from "../src/client/text/index.ts";
import { createTextStore, editDocumentKey, type TextStore } from "../src/client/store.ts";
import { TextPreview } from "../src/client/TextPreview.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function translate(key: SidebarDocumentPreviewKey, params?: Record<string, unknown>): string {
  let text = en[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v));
    }
  }
  return text;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("Inline edit & TOC DOM regressions", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
    if (typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = () => {};
    }
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    host.remove();
    localStorage.clear();
  });

  it("reads full disk bytes on text-pages edit, preserves BOM/CRLF/trailing newline, and retains unsaved drafts across unmount & store recreation", async () => {
    const sessionId = "session-local-1" as SessionId;
    const tabId = "tab-1" as TabId;
    const filePath = "docs/notes.txt";
    const diskBytes = Uint8Array.from([
      0xef,
      0xbb,
      0xbf,
      ...Buffer.from("alpha\r\nbeta\r\n", "utf8"),
    ]);
    const expectedSha = sha256Hex(diskBytes);

    const storeHandle = createTextStore();
    let storeInstance = storeHandle.create(sessionId);

    const controller = new AbortController();
    const readAllBytes = vi.fn(async () => ({
      ok: true as const,
      value: {
        absolutePath: `/workspace/${filePath}`,
        version: "v1",
        offset: 0,
        eof: true,
        bytes: diskBytes.byteLength,
        data: diskBytes,
      },
    }));
    const writeFile = vi.fn(async () => ({
      ok: true as const,
      version: "v2",
      sha256: "sha-v2",
      bytes: 1,
      mtimeMs: 1_700_000_000_000,
    }));

    function seedLoadedTextPage(instance: ReturnType<TextStore["create"]>): void {
      // Simulate cutPage stripping the trailing newline and carriage returns in preview text.
      instance.actions.loading(tabId, "text-pages", "v1");
      instance.actions.page(tabId, {
        absolutePath: `/workspace/${filePath}`,
        version: "v1",
        offset: 1,
        lines: 2,
        text: "alpha\nbeta",
        eof: true,
      });
    }
    seedLoadedTextPage(storeInstance);

    function Harness({ instance }: { readonly instance: ReturnType<TextStore["create"]> }) {
      const useStore = <Selected>(
        selector: (state: ReturnType<typeof instance.getSnapshot>) => Selected,
      ): Selected =>
        useSyncExternalStore(
          instance.subscribe,
          () => selector(instance.getSnapshot()),
          () => selector(instance.getSnapshot()),
        );

      return createElement(TextPreview, {
        useTabInfo: (() => ({
          tab: {
            id: tabId,
            kind: "text",
            contentId: `dsh-resource://file/session/${sessionId}/${filePath}`,
            title: "notes.txt",
            navigation: { revision: 1, params: undefined },
            signal: controller.signal,
            actions: { bindCommands: () => () => {} },
          },
        })) as never,
        useSessions: () => undefined as never,
        useResource: () => ({
          status: "live" as const,
          value: {
            absolutePath: `/workspace/${filePath}`,
            version: "v1",
            bytes: diskBytes.byteLength,
          },
          failure: undefined,
        }),
        useStore: useStore as never,
        actions: instance.actions as never,
        loadPage: vi.fn(),
        reloadPages: vi.fn(),
        loadAll: vi.fn(),
        reloadAll: vi.fn(),
        prepareRenderer: vi.fn(),
        syncSavedVersion: vi.fn(),
        useDocumentPreviews: (selector: (defs: readonly unknown[]) => unknown) =>
          selector([
            {
              id: PLAIN_BODY_ID,
              extensions: ["txt"],
              loading: "text-pages",
              title: () => "Text",
              sourceLines: true,
              wrap: true,
            },
          ]) as never,
        renderSlot: () => null,
        t: translate as never,
        addResource: vi.fn(),
        setResources: vi.fn(),
        openExternal: vi.fn(async () => {}),
        writeFile: writeFile as never,
        readAllBytes: readAllBytes as never,
      });
    }

    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(Harness, { instance: storeInstance }));
    });

    const editTab = host.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(2)');
    expect(editTab).not.toBeNull();
    await act(async () => {
      editTab?.click();
    });
    await flushMicrotasks();

    // Must fetch exact bytes via readAllBytes rather than reusing cutPage preview text.
    expect(readAllBytes).toHaveBeenCalledTimes(1);
    const textarea = host.querySelector<HTMLTextAreaElement>("[data-inline-editor-textarea]");
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toBe("\uFEFFalpha\nbeta\n");

    // Edit draft inside textarea.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "\uFEFFalpha\nbeta updated\n");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Unmount (tab switch) AND recreate store instance (session switch away and back).
    await act(async () => {
      root?.unmount();
    });
    storeInstance = storeHandle.create(sessionId);
    seedLoadedTextPage(storeInstance);

    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(Harness, { instance: storeInstance }));
    });

    const restoredTextarea = host.querySelector<HTMLTextAreaElement>(
      "[data-inline-editor-textarea]",
    );
    expect(restoredTextarea).not.toBeNull();
    expect(restoredTextarea?.value).toBe("\uFEFFalpha\nbeta updated\n");

    // Save restores CRLF + BOM + trailing newline and passes exact baseSha256, then cleans store entry.
    const saveButton = host.querySelector<HTMLButtonElement>("[data-textpreview-save]");
    expect(saveButton?.disabled).toBe(false);
    await act(async () => {
      saveButton?.click();
    });
    await flushMicrotasks();

    expect(writeFile).toHaveBeenCalledWith(
      {
        sessionId,
        path: filePath,
        content: "\uFEFFalpha\r\nbeta updated\r\n",
        expectedVersion: "v1",
        expectedSha256: expectedSha,
        force: false,
      },
      controller.signal,
    );
    const docKey = editDocumentKey(sessionId, filePath);
    expect(storeInstance.getSnapshot().edits[docKey]).toBeUndefined();
  });

  it("preserves save-conflict across unmount and cleans store entries on discard or clean preview exit", async () => {
    const sessionId = "session-local-2" as SessionId;
    const tabId = "tab-2" as TabId;
    const filePath = "docs/conflict.txt";
    const diskBytes = Uint8Array.from(Buffer.from("line 1\n", "utf8"));

    const storeHandle = createTextStore();
    let storeInstance = storeHandle.create(sessionId);
    const controller = new AbortController();
    const readAllBytes = vi.fn(async () => ({
      ok: true as const,
      value: {
        absolutePath: `/workspace/${filePath}`,
        version: "v1",
        offset: 0,
        eof: true,
        bytes: diskBytes.byteLength,
        data: diskBytes,
      },
    }));
    const writeFile = vi.fn(async () => ({
      ok: false as const,
      conflict: true as const,
      currentVersion: "v2",
      currentSha256: "sha-v2",
      currentContent: "line 1 from disk\r\n",
      bytes: 18,
      mtimeMs: 1_700_000_000_000,
    }));

    function seed(instance: ReturnType<TextStore["create"]>): void {
      instance.actions.loading(tabId, "text-pages", "v1");
      instance.actions.page(tabId, {
        absolutePath: `/workspace/${filePath}`,
        version: "v1",
        offset: 1,
        lines: 1,
        text: "line 1",
        eof: true,
      });
    }
    seed(storeInstance);

    function Harness({ instance }: { readonly instance: ReturnType<TextStore["create"]> }) {
      const useStore = <Selected>(
        selector: (state: ReturnType<typeof instance.getSnapshot>) => Selected,
      ): Selected =>
        useSyncExternalStore(
          instance.subscribe,
          () => selector(instance.getSnapshot()),
          () => selector(instance.getSnapshot()),
        );

      return createElement(TextPreview, {
        useTabInfo: (() => ({
          tab: {
            id: tabId,
            kind: "text",
            contentId: `dsh-resource://file/session/${sessionId}/${filePath}`,
            title: "conflict.txt",
            navigation: { revision: 1, params: undefined },
            signal: controller.signal,
            actions: { bindCommands: () => () => {} },
          },
        })) as never,
        useSessions: () => undefined as never,
        useResource: () => ({
          status: "live" as const,
          value: {
            absolutePath: `/workspace/${filePath}`,
            version: "v1",
            bytes: diskBytes.byteLength,
          },
          failure: undefined,
        }),
        useStore: useStore as never,
        actions: instance.actions as never,
        loadPage: vi.fn(),
        reloadPages: vi.fn(),
        loadAll: vi.fn(),
        reloadAll: vi.fn(),
        prepareRenderer: vi.fn(),
        syncSavedVersion: vi.fn(),
        useDocumentPreviews: (selector: (defs: readonly unknown[]) => unknown) =>
          selector([
            {
              id: PLAIN_BODY_ID,
              extensions: ["txt"],
              loading: "text-pages",
              title: () => "Text",
              sourceLines: true,
              wrap: true,
            },
          ]) as never,
        renderSlot: () => null,
        t: translate as never,
        addResource: vi.fn(),
        setResources: vi.fn(),
        openExternal: vi.fn(async () => {}),
        writeFile: writeFile as never,
        readAllBytes: readAllBytes as never,
      });
    }

    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(Harness, { instance: storeInstance }));
    });

    const editTab = host.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(2)');
    await act(async () => {
      editTab?.click();
    });
    await flushMicrotasks();

    const docKey = editDocumentKey(sessionId, filePath);
    expect(storeInstance.getSnapshot().edits[docKey]).toBeDefined();

    // Clean exit back to Preview clears persisted entry.
    const previewTab = host.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(1)');
    await act(async () => {
      previewTab?.click();
    });
    expect(storeInstance.getSnapshot().edits[docKey]).toBeUndefined();

    // Re-enter edit, create a draft, trigger conflict, unmount & remount.
    await act(async () => {
      editTab?.click();
    });
    await flushMicrotasks();

    const textarea = host.querySelector<HTMLTextAreaElement>("[data-inline-editor-textarea]")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "local edit\n");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-textpreview-save]")?.click();
    });
    await flushMicrotasks();

    expect(host.querySelector("[data-textpreview-conflict]")).not.toBeNull();

    // Unmount and recreate store to simulate switching away and back.
    await act(async () => {
      root?.unmount();
    });
    storeInstance = storeHandle.create(sessionId);
    seed(storeInstance);

    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(Harness, { instance: storeInstance }));
    });

    expect(host.querySelector("[data-textpreview-conflict]")).not.toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>("[data-inline-editor-textarea]")?.value).toBe(
      "local edit\n",
    );

    // Discard conflict reloads disk snapshot and clears persisted entry.
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-textpreview-discard]")?.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-textpreview-unsaved-discard]")?.click();
    });
    await flushMicrotasks();

    expect(host.querySelector("[data-textpreview-conflict]")).toBeNull();
    expect(storeInstance.getSnapshot().edits[docKey]).toBeUndefined();
    expect(host.querySelector<HTMLTextAreaElement>("[data-inline-editor-textarea]")?.value).toBe(
      "line 1 from disk\n",
    );
  });

  it("closes overlay TOC when clicking the header outline toggle button instead of reopening on click", async () => {
    function TocHost() {
      const [open, setOpen] = useState(true);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      return createElement(
        "div",
        null,
        createElement(
          "button",
          {
            ref: triggerRef,
            type: "button",
            "data-textpreview-tool": "toc",
            onClick: () => setOpen((prev) => !prev),
          },
          "Outline",
        ),
        createElement("div", { "data-outside-area": "true" }, "Outside"),
        open
          ? createElement(MarkdownToc, {
              headings: [
                { id: "one", depth: 1, text: "One", line: 1, index: 0 },
                { id: "two", depth: 2, text: "Two", line: 3, index: 1 },
              ],
              activeIndex: 0,
              mode: "overlay",
              triggerRef,
              onSelect: () => {},
              onClose: () => setOpen(false),
              t: translate,
            })
          : null,
      );
    }

    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(TocHost));
    });
    expect(host.querySelector('[data-markdown-toc="overlay"]')).not.toBeNull();

    const toggleButton = host.querySelector<HTMLButtonElement>('[data-textpreview-tool="toc"]')!;
    await act(async () => {
      // Simulate real browser click sequence: pointerdown followed by click on the toggle button.
      toggleButton.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      toggleButton.click();
    });
    expect(host.querySelector('[data-markdown-toc="overlay"]')).toBeNull();

    // Reopen and verify clicking outside still dismisses the overlay.
    await act(async () => {
      toggleButton.click();
    });
    expect(host.querySelector('[data-markdown-toc="overlay"]')).not.toBeNull();
    await act(async () => {
      host
        .querySelector('[data-outside-area="true"]')!
        .dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(host.querySelector('[data-markdown-toc="overlay"]')).toBeNull();
  });

  it("does not jump cursor back on subsequent input after no-op Shift+Tab", async () => {
    function EditorHost() {
      const [value, setValue] = useState("alpha\nbeta");
      return createElement(InlineTextEditor, {
        value,
        onChange: setValue,
        onSave: () => {},
        dirty: false,
        saveStatus: "idle",
        t: translate,
      });
    }

    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(EditorHost));
    });

    const textarea = host.querySelector<HTMLTextAreaElement>("[data-inline-editor-textarea]")!;
    await act(async () => {
      textarea.setSelectionRange(3, 3);
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    // Move cursor to start and type a character; selection must stay at index 1 rather than jumping to 3.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Zalpha\nbeta");
      textarea.setSelectionRange(1, 1);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(textarea.value).toBe("Zalpha\nbeta");
    expect(textarea.selectionStart).toBe(1);
    expect(textarea.selectionEnd).toBe(1);
  });
});
