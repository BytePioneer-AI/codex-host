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
import { MARKDOWN_BODY_ID } from "../src/client/markdown/index.ts";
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

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  let found: T | null = null;
  await vi.waitFor(async () => {
    await flushMicrotasks();
    found = root.querySelector<T>(selector);
    expect(found).not.toBeNull();
  });
  return found!;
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
    const textarea = await waitForSelector<HTMLTextAreaElement>(
      host,
      "[data-inline-editor-textarea]",
    );
    // Must fetch exact bytes via readAllBytes rather than reusing cutPage preview text.
    expect(readAllBytes).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe("\uFEFFalpha\nbeta\n");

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
    const textarea = await waitForSelector<HTMLTextAreaElement>(
      host,
      "[data-inline-editor-textarea]",
    );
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

  it("disables conflict overwrite while reloading disk text and drops stale async disk snapshots after save or doc switch", async () => {
    const sessionId = "session-local-3" as SessionId;
    const tabId = "tab-3" as TabId;
    const fileA = "docs/race-a.txt";
    const fileB = "docs/race-b.txt";
    const v1Bytes = Uint8Array.from(Buffer.from("v1 text\n", "utf8"));
    const storeHandle = createTextStore();
    const storeInstance = storeHandle.create(sessionId);
    const controller = new AbortController();

    let deferredReloadResolve:
      | ((res: {
          ok: true;
          value: {
            absolutePath: string;
            version: string;
            offset: number;
            eof: boolean;
            bytes: number;
            data: Uint8Array;
          };
        }) => void)
      | undefined;
    let readCount = 0;
    const readAllBytes = vi.fn(() => {
      readCount += 1;
      if (readCount === 1) {
        return Promise.resolve({
          ok: true as const,
          value: {
            absolutePath: `/workspace/${fileA}`,
            version: "v1",
            offset: 0,
            eof: true,
            bytes: v1Bytes.byteLength,
            data: v1Bytes,
          },
        });
      }
      return new Promise((resolve) => {
        deferredReloadResolve = resolve as typeof deferredReloadResolve;
      });
    });

    const writeFile = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        conflict: true as const,
        currentVersion: "v2",
        currentSha256: "sha-v2",
        bytes: 12,
        mtimeMs: 1_700_000_000_000,
      })
      .mockResolvedValueOnce({
        ok: true as const,
        version: "v3",
        sha256: "sha-v3",
        bytes: 10,
        mtimeMs: 1_700_000_000_100,
      });

    const syncSavedVersion = vi.fn();

    function seed(path: string, version: string): void {
      storeInstance.actions.loading(tabId, "text-pages", version);
      storeInstance.actions.page(tabId, {
        absolutePath: `/workspace/${path}`,
        version,
        offset: 1,
        lines: 1,
        text: "v1 text",
        eof: true,
      });
    }
    seed(fileA, "v1");

    function Harness({
      filePath,
      resourceVersion,
    }: {
      readonly filePath: string;
      readonly resourceVersion: string;
    }) {
      const useStore = <Selected>(
        selector: (state: ReturnType<typeof storeInstance.getSnapshot>) => Selected,
      ): Selected =>
        useSyncExternalStore(
          storeInstance.subscribe,
          () => selector(storeInstance.getSnapshot()),
          () => selector(storeInstance.getSnapshot()),
        );

      return createElement(TextPreview, {
        useTabInfo: (() => ({
          tab: {
            id: tabId,
            kind: "text",
            contentId: `dsh-resource://file/session/${sessionId}/${filePath}`,
            title: filePath,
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
            version: resourceVersion,
            bytes: v1Bytes.byteLength,
          },
          failure: undefined,
        }),
        useStore: useStore as never,
        actions: storeInstance.actions as never,
        loadPage: vi.fn(),
        reloadPages: vi.fn(),
        loadAll: vi.fn(),
        reloadAll: vi.fn(),
        prepareRenderer: vi.fn(),
        syncSavedVersion,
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
      root?.render(createElement(Harness, { filePath: fileA, resourceVersion: "v1" }));
    });

    // Enter edit mode, dirty draft, and trigger save-conflict without inline currentContent.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(2)')?.click();
    });
    const textarea = await waitForSelector<HTMLTextAreaElement>(
      host,
      "[data-inline-editor-textarea]",
    );
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "my local edit\n");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-textpreview-save]")?.click();
    });
    const reloadBtn = await waitForSelector<HTMLButtonElement>(
      host,
      "[data-textpreview-conflict-reload]",
    );
    const overwriteBtn = await waitForSelector<HTMLButtonElement>(
      host,
      "[data-textpreview-conflict-overwrite]",
    );
    expect(reloadBtn.disabled).toBe(false);
    expect(overwriteBtn.disabled).toBe(false);

    // Start async disk reload: both buttons must become disabled immediately and block overwrite.
    await act(async () => {
      reloadBtn.click();
    });
    expect(
      host.querySelector<HTMLButtonElement>("[data-textpreview-conflict-reload]")?.disabled,
    ).toBe(true);
    expect(
      host.querySelector<HTMLButtonElement>("[data-textpreview-conflict-overwrite]")?.disabled,
    ).toBe(true);
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-textpreview-conflict-overwrite]")?.click();
    });
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Switch document before the in-flight reload resolves; stale response must be discarded.
    seed(fileB, "v1");
    await act(async () => {
      root?.render(createElement(Harness, { filePath: fileB, resourceVersion: "v1" }));
    });
    await act(async () => {
      deferredReloadResolve?.({
        ok: true,
        value: {
          absolutePath: `/workspace/${fileA}`,
          version: "v2",
          offset: 0,
          eof: true,
          bytes: 12,
          data: Uint8Array.from(Buffer.from("stale v2\n", "utf8")),
        },
      });
    });
    await flushMicrotasks();
    expect(syncSavedVersion).not.toHaveBeenCalled();

    // Also verify auto-reload in-flight fetch cannot overwrite a newer successful save.
    storeInstance.actions.toggledAutoRefresh(tabId);
    await act(async () => {
      root?.render(createElement(Harness, { filePath: fileB, resourceVersion: "v1" }));
    });
    await flushMicrotasks();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(2)')?.click();
    });
    await flushMicrotasks();
    await act(async () => {
      deferredReloadResolve?.({
        ok: true,
        value: {
          absolutePath: `/workspace/${fileB}`,
          version: "v1",
          offset: 0,
          eof: true,
          bytes: v1Bytes.byteLength,
          data: v1Bytes,
        },
      });
    });
    await flushMicrotasks();

    // External version bump while clean & autoRefresh=true starts background loadDiskText.
    await act(async () => {
      root?.render(createElement(Harness, { filePath: fileB, resourceVersion: "v2" }));
    });
    await flushMicrotasks();

    // User types and saves v3 before the background v2 load resolves.
    const editorB = await waitForSelector<HTMLTextAreaElement>(
      host,
      "[data-inline-editor-textarea]",
    );
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(editorB, "saved v3\n");
      editorB.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-textpreview-save]")?.click();
    });
    await flushMicrotasks();
    expect(writeFile).toHaveBeenCalledTimes(2);

    // Late v2 disk snapshot arrives; editor must keep "saved v3\n".
    await act(async () => {
      deferredReloadResolve?.({
        ok: true,
        value: {
          absolutePath: `/workspace/${fileB}`,
          version: "v2",
          offset: 0,
          eof: true,
          bytes: 12,
          data: Uint8Array.from(Buffer.from("stale v2\n", "utf8")),
        },
      });
    });
    await flushMicrotasks();
    expect(host.querySelector<HTMLTextAreaElement>("[data-inline-editor-textarea]")?.value).toBe(
      "saved v3\n",
    );
  });

  it("keeps InlineTextEditor mounted and preserves scrollTop and selection across split-preview toggles", async () => {
    const clientWidthDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientWidth",
    );
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 1000,
    });
    try {
      const sessionId = "session-local-split" as SessionId;
      const tabId = "tab-split" as TabId;
      const filePath = "docs/guide.md";
      const mdBytes = Uint8Array.from(Buffer.from("# Title\n\nBody paragraph\n", "utf8"));
      const storeHandle = createTextStore();
      const storeInstance = storeHandle.create(sessionId);
      const controller = new AbortController();

      storeInstance.actions.loading(tabId, "text-pages", "v1");
      storeInstance.actions.page(tabId, {
        absolutePath: `/workspace/${filePath}`,
        version: "v1",
        offset: 1,
        lines: 3,
        text: "# Title\n\nBody paragraph",
        eof: true,
      });

      function Harness() {
        const useStore = <Selected>(
          selector: (state: ReturnType<typeof storeInstance.getSnapshot>) => Selected,
        ): Selected =>
          useSyncExternalStore(
            storeInstance.subscribe,
            () => selector(storeInstance.getSnapshot()),
            () => selector(storeInstance.getSnapshot()),
          );

        return createElement(TextPreview, {
          useTabInfo: (() => ({
            tab: {
              id: tabId,
              kind: "text",
              contentId: `dsh-resource://file/session/${sessionId}/${filePath}`,
              title: "guide.md",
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
              bytes: mdBytes.byteLength,
            },
            failure: undefined,
          }),
          useStore: useStore as never,
          actions: storeInstance.actions as never,
          loadPage: vi.fn(),
          reloadPages: vi.fn(),
          loadAll: vi.fn(),
          reloadAll: vi.fn(),
          prepareRenderer: vi.fn(),
          syncSavedVersion: vi.fn(),
          useDocumentPreviews: (selector: (defs: readonly unknown[]) => unknown) =>
            selector([
              {
                id: MARKDOWN_BODY_ID,
                extensions: ["md"],
                loading: "text-pages",
                title: () => "Markdown",
                sourceLines: true,
                wrap: true,
              },
            ]) as never,
          renderSlot: () => createElement("div", { "data-mock-md-preview": "true" }, "Preview"),
          t: translate as never,
          addResource: vi.fn(),
          setResources: vi.fn(),
          openExternal: vi.fn(async () => {}),
          writeFile: vi.fn() as never,
          readAllBytes: vi.fn(async () => ({
            ok: true as const,
            value: {
              absolutePath: `/workspace/${filePath}`,
              version: "v1",
              offset: 0,
              eof: true,
              bytes: mdBytes.byteLength,
              data: mdBytes,
            },
          })) as never,
        });
      }

      root = createRoot(host);
      await act(async () => {
        root?.render(createElement(Harness));
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(2)')?.click();
      });
      const textareaBefore = await waitForSelector<HTMLTextAreaElement>(
        host,
        "[data-inline-editor-textarea]",
      );
      textareaBefore.scrollTop = 120;
      textareaBefore.setSelectionRange(2, 7);

      const splitToggle = host.querySelector<HTMLButtonElement>(
        '[data-textpreview-tool="split-preview"]',
      )!;
      expect(splitToggle).not.toBeNull();

      // Enable split preview: textarea DOM node, scrollTop, and selection must be preserved.
      await act(async () => {
        splitToggle.click();
      });
      expect(host.querySelector("[data-textpreview-split]")).not.toBeNull();
      expect(host.querySelector("[data-textpreview-split-preview]")).not.toBeNull();
      const textareaDuringSplit = host.querySelector<HTMLTextAreaElement>(
        "[data-inline-editor-textarea]",
      );
      expect(textareaDuringSplit).toBe(textareaBefore);
      expect(textareaDuringSplit?.scrollTop).toBe(120);
      expect(textareaDuringSplit?.selectionStart).toBe(2);
      expect(textareaDuringSplit?.selectionEnd).toBe(7);

      // Disable split preview: still the same mounted instance and state.
      await act(async () => {
        splitToggle.click();
      });
      expect(host.querySelector("[data-textpreview-split-preview]")).toBeNull();
      const textareaAfter = host.querySelector<HTMLTextAreaElement>(
        "[data-inline-editor-textarea]",
      );
      expect(textareaAfter).toBe(textareaBefore);
      expect(textareaAfter?.scrollTop).toBe(120);
      expect(textareaAfter?.selectionStart).toBe(2);
      expect(textareaAfter?.selectionEnd).toBe(7);
    } finally {
      if (clientWidthDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidthDescriptor);
      } else {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    }
  });
});
