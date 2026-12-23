// @vitest-environment jsdom

import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";
import {
  ConversationPanel,
  type ConversationPanelProps,
  type SplitPanelActions,
} from "../src/client/skeleton/ConversationPanel.tsx";
import { ThreadReferenceDropTarget } from "../src/client/skeleton/ThreadReferenceDropTarget.tsx";
import type { SplitPaneWorkspaceSnapshot } from "../src/client/split/controller.ts";
import {
  THREAD_REFERENCE_MIME,
  beginThreadReferenceDrag,
  clearThreadReferenceDrag,
  hasThreadReferenceDrag,
  readThreadReferenceDrag,
  threadReferenceInsert,
  type ThreadReference,
} from "../src/client/thread-reference.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const S1 = "session-1" as SessionId;
const S2 = "session-2" as SessionId;
const S2_REF: ThreadReference = {
  threadId: S2,
  hostId: "local",
  title: "Review PR #42",
};

/** What WebKit/WKWebView reports for draggable rows after an earlier image drag in the same view. */
const WEBKIT_STALE_IMAGE_TYPES = ["Files", "text/uri-list", "text/html"] as const;

const SESSION_CATALOG = {
  [S1]: {
    id: S1,
    blank: false,
    title: "Current Thread",
    projectionValues: { threadReference: { hostId: "local", threadId: S1 } },
  },
  [S2]: {
    id: S2,
    blank: false,
    title: S2_REF.title,
    projectionValues: { threadReference: { hostId: "local", threadId: S2 } },
  },
};

function makeDragEvent(
  type: string,
  options: {
    types?: readonly string[];
    data?: Record<string, string>;
    clientX?: number;
    clientY?: number;
    relatedTarget?: EventTarget | null;
  } = {},
): DragEvent {
  const types = options.types ?? [];
  const data = options.data ?? {};
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
  const transfer = {
    types,
    dropEffect: "none",
    effectAllowed: "all",
    getData: (mime: string) => data[mime] ?? "",
    setData: (mime: string, value: string) => {
      data[mime] = value;
    },
  };
  Object.defineProperty(event, "dataTransfer", { value: transfer });
  Object.defineProperties(event, {
    clientX: { value: options.clientX ?? 600 },
    clientY: { value: options.clientY ?? 300 },
    relatedTarget: { value: options.relatedTarget ?? null },
  });
  return event;
}

function makeEditorRuntime() {
  const emptyLexicon = new Map<"/" | "@" | "#", readonly string[]>();
  const runtime = new DraftEditorRuntime({
    onUpdate: () => {
      runtime.refreshProjection();
    },
    openReference: () => false,
    activeClaimToken: () => null,
    lexicon: () => emptyLexicon,
    resolveLexicon: () => undefined,
  });
  const dispose = runtime.register();
  const editableRoot = document.createElement("div");
  editableRoot.contentEditable = "true";
  document.body.appendChild(editableRoot);
  runtime.editor.setRootElement(editableRoot);
  return {
    runtime,
    editableRoot,
    dispose: () => {
      dispose();
      editableRoot.remove();
    },
  };
}

function setRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  });
}

describe("WebKit thread drag split and composer reference recovery", () => {
  let host: HTMLDivElement;
  let root: Root;
  let cleanups: Array<() => void>;

  beforeEach(() => {
    cleanups = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    clearThreadReferenceDrag();
    act(() => {
      root.unmount();
    });
    for (const cleanup of cleanups) cleanup();
    host.remove();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountWorkspace(options?: {
    panes?: SplitPaneWorkspaceSnapshot["panes"];
    withDropTarget?: boolean;
  }) {
    const panes: SplitPaneWorkspaceSnapshot["panes"] = options?.panes ?? [
      { id: "pane-1", sessionId: S1, reference: undefined, weight: 1, focused: true },
    ];
    const snapshot: SplitPaneWorkspaceSnapshot = {
      panes,
      focusedPaneId: panes[0]!.id,
    };
    const splitActions: SplitPanelActions = {
      focusPane: vi.fn(),
      openInSplit: vi.fn(),
      closePane: vi.fn(),
      resizeAdjacent: vi.fn(),
      equalizeWeights: vi.fn(),
      setMaxPanes: vi.fn(),
      mountReference: vi.fn(() => () => {}),
      isReferenceAlive: vi.fn(() => true),
    };
    const runtimes = new Map<string, ReturnType<typeof makeEditorRuntime>>();
    const useSessions = ((selector: (list: { byId: typeof SESSION_CATALOG }) => unknown) =>
      selector({ byId: SESSION_CATALOG })) as unknown as ConversationPanelProps["useSessions"];
    const useWorkspaces = ((selector: (list: { archivedSessionIds: SessionId[] }) => unknown) =>
      selector({ archivedSessionIds: [] })) as unknown as ConversationPanelProps["useWorkspaces"];
    const useSplitWorkspace = ((selector: (s: SplitPaneWorkspaceSnapshot) => unknown) =>
      selector(snapshot)) as unknown as ConversationPanelProps["useSplitWorkspace"];
    const t = ((key: string) => key) as unknown as ConversationPanelProps["t"];

    function PaneContent({ paneKey }: { paneKey: string }) {
      const containerRef = useRef<HTMLDivElement | null>(null);
      let entry = runtimes.get(paneKey);
      if (entry === undefined) {
        entry = makeEditorRuntime();
        runtimes.set(paneKey, entry);
        cleanups.push(entry.dispose);
      }
      return createElement(
        "div",
        { ref: containerRef, "data-conversation-content": "", "data-pane-key": paneKey },
        createElement("div", { "data-pane-body": paneKey }, "messages"),
        options?.withDropTarget === false
          ? null
          : createElement(ThreadReferenceDropTarget, {
              container: null,
              containerRef,
              editor: entry.runtime.editor,
              useSessions,
              t,
            }),
      );
    }

    let paneRenderIndex = 0;
    const renderSlot = (() => {
      const paneKey = panes[paneRenderIndex % panes.length]!.id;
      paneRenderIndex += 1;
      return createElement(PaneContent, { paneKey });
    }) as unknown as ConversationPanelProps["renderSlot"];

    const SessionProvider = (({ children }: { children?: React.ReactNode }) =>
      children ?? null) as unknown as ConversationPanelProps["SessionProvider"];

    act(() => {
      root.render(
        createElement(ConversationPanel, {
          SessionProvider,
          renderSlot,
          useSessions,
          useWorkspaces,
          useSplitWorkspace,
          splitActions,
          t,
        } as unknown as ConversationPanelProps),
      );
    });

    const workspaceEl = host.querySelector<HTMLElement>("[data-split-workspace]")!;
    Object.defineProperty(workspaceEl, "clientWidth", { configurable: true, value: 1280 });
    const paneEls = Array.from(host.querySelectorAll<HTMLElement>("[data-split-pane-id]"));
    const paneWidth = Math.floor(1280 / paneEls.length);
    paneEls.forEach((paneEl, idx) => {
      setRect(paneEl, { left: idx * paneWidth, top: 0, width: paneWidth, height: 800 });
      const contentEl = paneEl.querySelector<HTMLElement>("[data-conversation-content]");
      if (contentEl !== null) {
        setRect(contentEl, { left: idx * paneWidth, top: 0, width: paneWidth, height: 800 });
      }
    });

    return { splitActions, runtimes, paneEls };
  }

  function makeSidebarRow(): HTMLDivElement {
    const row = document.createElement("div");
    row.setAttribute("draggable", "true");
    row.textContent = S2_REF.title;
    document.body.appendChild(row);
    cleanups.push(() => row.remove());
    return row;
  }

  it("recovers split-pane preview and drop when WebKit contaminates dataTransfer with stale Files", () => {
    const { splitActions, paneEls } = mountWorkspace();
    const row = makeSidebarRow();
    const pane = paneEls[0]!;

    beginThreadReferenceDrag(S2_REF, row);

    const over = makeDragEvent("dragover", {
      types: WEBKIT_STALE_IMAGE_TYPES,
      clientX: 1220,
      clientY: 300,
    });
    act(() => {
      pane.dispatchEvent(
        makeDragEvent("dragenter", {
          types: WEBKIT_STALE_IMAGE_TYPES,
          clientX: 1220,
          clientY: 300,
        }),
      );
      pane.dispatchEvent(over);
    });

    expect(over.defaultPrevented).toBe(true);
    expect(over.dataTransfer!.dropEffect).toBe("copy");
    const preview = host.querySelector('[data-split-drop-preview="split-right"]');
    expect(preview).not.toBeNull();
    expect(preview?.textContent).toContain(S2_REF.title);

    const drop = makeDragEvent("drop", {
      types: WEBKIT_STALE_IMAGE_TYPES,
      clientX: 1220,
      clientY: 300,
    });
    act(() => {
      pane.dispatchEvent(drop);
    });

    expect(drop.defaultPrevented).toBe(true);
    expect(splitActions.openInSplit).toHaveBeenCalledWith({
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 3,
    });
    expect(host.querySelector("[data-split-drop-preview]")).toBeNull();

    // Active drag was cleared on split drop, so a subsequent genuine file drop is not hijacked.
    const fileDrop = makeDragEvent("drop", { types: ["Files"], clientX: 1220, clientY: 300 });
    act(() => {
      pane.dispatchEvent(fileDrop);
    });
    expect(fileDrop.defaultPrevented).toBe(false);
    expect(splitActions.openInSplit).toHaveBeenCalledTimes(1);
  });

  it("recovers composer thread-reference invitation and Lexical drop insertion under WebKit contamination", async () => {
    const { splitActions, runtimes } = mountWorkspace();
    const row = makeSidebarRow();
    const body = host.querySelector<HTMLElement>('[data-pane-body="pane-1"]')!;
    const editorRuntime = runtimes.get("pane-1")!.runtime;

    beginThreadReferenceDrag(S2_REF, row);

    const over = makeDragEvent("dragover", {
      types: WEBKIT_STALE_IMAGE_TYPES,
      clientX: 600,
      clientY: 300,
    });
    act(() => {
      body.dispatchEvent(
        makeDragEvent("dragenter", { types: WEBKIT_STALE_IMAGE_TYPES, clientX: 600, clientY: 300 }),
      );
      body.dispatchEvent(over);
    });

    expect(over.defaultPrevented).toBe(true);
    expect(over.dataTransfer!.dropEffect).toBe("copy");
    const refOverlay = host.querySelector("[data-thread-reference-drop]");
    expect(refOverlay).not.toBeNull();
    expect(refOverlay?.textContent).toContain(S2_REF.title);
    expect(host.querySelector("[data-split-drop-preview]")).toBeNull();

    const drop = makeDragEvent("drop", {
      types: WEBKIT_STALE_IMAGE_TYPES,
      clientX: 600,
      clientY: 300,
    });
    await act(async () => {
      body.dispatchEvent(drop);
      await Promise.resolve();
    });

    expect(drop.defaultPrevented).toBe(true);
    expect(splitActions.openInSplit).not.toHaveBeenCalled();
    expect(editorRuntime.projection.clipboardText).toContain(
      threadReferenceInsert(S2_REF).clipboardText,
    );
    expect(editorRuntime.projection.occurrences).toHaveLength(1);
    expect(host.querySelector("[data-thread-reference-drop]")).toBeNull();

    // Active drag was cleared after reference drop, so a follow-up external file drop passes through.
    const fileDrop = makeDragEvent("drop", { types: ["Files"], clientX: 600, clientY: 300 });
    await act(async () => {
      body.dispatchEvent(fileDrop);
      await Promise.resolve();
    });
    expect(fileDrop.defaultPrevented).toBe(false);
    expect(editorRuntime.projection.occurrences).toHaveLength(1);
  });

  it("keeps in-document drag intact across sibling split-pane drop targets until the landing pane consumes it", async () => {
    const { runtimes } = mountWorkspace({
      panes: [
        { id: "pane-1", sessionId: S1, reference: undefined, weight: 0.5, focused: true },
        { id: "pane-2", sessionId: S1, reference: undefined, weight: 0.5, focused: false },
      ],
    });
    const row = makeSidebarRow();
    const pane2Body = host.querySelector<HTMLElement>('[data-pane-body="pane-2"]')!;
    const pane1Runtime = runtimes.get("pane-1")!.runtime;
    const pane2Runtime = runtimes.get("pane-2")!.runtime;

    beginThreadReferenceDrag(S2_REF, row);

    const drop = makeDragEvent("drop", {
      types: WEBKIT_STALE_IMAGE_TYPES,
      clientX: 960,
      clientY: 300,
    });
    await act(async () => {
      pane2Body.dispatchEvent(drop);
      await Promise.resolve();
    });

    expect(drop.defaultPrevented).toBe(true);
    expect(pane1Runtime.projection.occurrences).toHaveLength(0);
    expect(pane2Runtime.projection.occurrences).toHaveLength(1);
    expect(pane2Runtime.projection.clipboardText).toContain(
      threadReferenceInsert(S2_REF).clipboardText,
    );
  });

  it.each([
    [
      "dragend",
      (row: HTMLElement) => {
        row.dispatchEvent(makeDragEvent("dragend"));
      },
    ],
    [
      "document drop",
      () => {
        const neutral = document.createElement("div");
        document.body.appendChild(neutral);
        neutral.dispatchEvent(makeDragEvent("drop"));
        neutral.remove();
      },
    ],
    [
      "window blur",
      () => {
        window.dispatchEvent(new Event("blur"));
      },
    ],
    [
      "Escape keydown",
      () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      },
    ],
    [
      "non-session element dragstart",
      () => {
        const other = document.createElement("div");
        other.setAttribute("draggable", "true");
        document.body.appendChild(other);
        other.dispatchEvent(makeDragEvent("dragstart", { types: ["text/plain"] }));
        other.remove();
      },
    ],
    [
      "detached source element",
      (row: HTMLElement) => {
        row.remove();
      },
    ],
  ] as const)(
    "invalidates in-document drag after %s so genuine external file drops are never hijacked",
    (_label, invalidate) => {
      const { splitActions, runtimes, paneEls } = mountWorkspace();
      const row = makeSidebarRow();
      const pane = paneEls[0]!;
      const body = host.querySelector<HTMLElement>('[data-pane-body="pane-1"]')!;
      const editorRuntime = runtimes.get("pane-1")!.runtime;

      beginThreadReferenceDrag(S2_REF, row);
      act(() => {
        invalidate(row);
      });

      const splitOver = makeDragEvent("dragover", {
        types: ["Files"],
        clientX: 1220,
        clientY: 300,
      });
      const splitDrop = makeDragEvent("drop", {
        types: ["Files"],
        clientX: 1220,
        clientY: 300,
      });
      const refOver = makeDragEvent("dragover", {
        types: ["Files"],
        clientX: 600,
        clientY: 300,
      });
      const refDrop = makeDragEvent("drop", {
        types: ["Files"],
        clientX: 600,
        clientY: 300,
      });

      act(() => {
        pane.dispatchEvent(splitOver);
        pane.dispatchEvent(splitDrop);
        body.dispatchEvent(refOver);
        body.dispatchEvent(refDrop);
      });

      expect(hasThreadReferenceDrag(refDrop)).toBe(false);
      expect(readThreadReferenceDrag(refDrop)).toBeUndefined();
      expect(splitOver.defaultPrevented).toBe(false);
      expect(splitDrop.defaultPrevented).toBe(false);
      expect(refOver.defaultPrevented).toBe(false);
      expect(refDrop.defaultPrevented).toBe(false);
      expect(splitActions.openInSplit).not.toHaveBeenCalled();
      expect(editorRuntime.projection.occurrences).toHaveLength(0);
    },
  );

  it("keeps in-document drag active when a late pointerdown arrives after dragstart", async () => {
    const { splitActions, runtimes, paneEls } = mountWorkspace();
    const row = makeSidebarRow();
    const pane = paneEls[0]!;
    const body = host.querySelector<HTMLElement>('[data-pane-body="pane-1"]')!;
    const editorRuntime = runtimes.get("pane-1")!.runtime;

    // 1. Split preview and drop survive a reordered pointerdown after dragstart.
    beginThreadReferenceDrag(S2_REF, row);
    act(() => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });

    const splitOver = makeDragEvent("dragover", {
      types: WEBKIT_STALE_IMAGE_TYPES,
      clientX: 1220,
      clientY: 300,
    });
    act(() => {
      pane.dispatchEvent(splitOver);
    });
    expect(splitOver.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-split-drop-preview="split-right"]')).not.toBeNull();

    const splitDrop = makeDragEvent("drop", {
      types: WEBKIT_STALE_IMAGE_TYPES,
      clientX: 1220,
      clientY: 300,
    });
    act(() => {
      pane.dispatchEvent(splitDrop);
    });
    expect(splitDrop.defaultPrevented).toBe(true);
    expect(splitActions.openInSplit).toHaveBeenCalledTimes(1);

    // 2. Composer thread-reference overlay and insertion also survive a late pointerdown.
    beginThreadReferenceDrag(S2_REF, row);
    act(() => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });

    const refOver = makeDragEvent("dragover", {
      types: WEBKIT_STALE_IMAGE_TYPES,
      clientX: 600,
      clientY: 300,
    });
    act(() => {
      body.dispatchEvent(refOver);
    });
    expect(refOver.defaultPrevented).toBe(true);
    expect(host.querySelector("[data-thread-reference-drop]")).not.toBeNull();

    const refDrop = makeDragEvent("drop", {
      types: WEBKIT_STALE_IMAGE_TYPES,
      clientX: 600,
      clientY: 300,
    });
    await act(async () => {
      body.dispatchEvent(refDrop);
      await Promise.resolve();
    });
    expect(refDrop.defaultPrevented).toBe(true);
    expect(editorRuntime.projection.occurrences).toHaveLength(1);
    expect(editorRuntime.projection.clipboardText).toContain(
      threadReferenceInsert(S2_REF).clipboardText,
    );
  });

  it("isolates in-document drag to the originating document and refreshes cleanly on capture-then-bubble dragstart", () => {
    const row = makeSidebarRow();
    beginThreadReferenceDrag(S2_REF, row);

    // Event from an unrelated document must not read this document's active drag.
    const otherDoc = document.implementation.createHTMLDocument("other");
    const otherTarget = otherDoc.createElement("div");
    otherDoc.body.appendChild(otherTarget);
    const foreignEvent = makeDragEvent("dragover", { types: ["Files"] });
    Object.defineProperty(foreignEvent, "target", { value: otherTarget });
    expect(hasThreadReferenceDrag(foreignEvent)).toBe(false);
    expect(readThreadReferenceDrag(foreignEvent)).toBeUndefined();

    // Capture dragstart clears previous state before bubble onDragStart writes the new thread ref.
    const nextRef: ThreadReference = { threadId: S1, hostId: "local", title: "Current Thread" };
    const nextRow = makeSidebarRow();
    nextRow.addEventListener("dragstart", () => {
      beginThreadReferenceDrag(nextRef, nextRow);
    });
    nextRow.dispatchEvent(makeDragEvent("dragstart", { types: ["Files"] }));

    const followUp = makeDragEvent("dragover", { types: WEBKIT_STALE_IMAGE_TYPES });
    Object.defineProperty(followUp, "target", { value: document.body });
    expect(readThreadReferenceDrag(followUp)).toEqual(nextRef);
  });

  it("preserves DataTransfer fallback without in-document state and still rejects external Files + thread MIME", async () => {
    const { splitActions, runtimes, paneEls } = mountWorkspace();
    const pane = paneEls[0]!;
    const body = host.querySelector<HTMLElement>('[data-pane-body="pane-1"]')!;
    const editorRuntime = runtimes.get("pane-1")!.runtime;
    const payload = JSON.stringify(S2_REF);

    // Pure DataTransfer (cross-window / synthetic) still works for both split and reference.
    const splitDrop = makeDragEvent("drop", {
      types: [THREAD_REFERENCE_MIME],
      data: { [THREAD_REFERENCE_MIME]: payload },
      clientX: 1220,
      clientY: 300,
    });
    act(() => {
      pane.dispatchEvent(splitDrop);
    });
    expect(splitDrop.defaultPrevented).toBe(true);
    expect(splitActions.openInSplit).toHaveBeenCalledTimes(1);

    const refDrop = makeDragEvent("drop", {
      types: [THREAD_REFERENCE_MIME],
      data: { [THREAD_REFERENCE_MIME]: payload },
      clientX: 600,
      clientY: 300,
    });
    await act(async () => {
      body.dispatchEvent(refDrop);
      await Promise.resolve();
    });
    expect(refDrop.defaultPrevented).toBe(true);
    expect(editorRuntime.projection.occurrences).toHaveLength(1);

    // External drag carrying both THREAD_REFERENCE_MIME and Files without in-document drag is rejected.
    const spoofedSplit = makeDragEvent("drop", {
      types: [THREAD_REFERENCE_MIME, "Files"],
      data: { [THREAD_REFERENCE_MIME]: payload },
      clientX: 1220,
      clientY: 300,
    });
    const spoofedRef = makeDragEvent("drop", {
      types: [THREAD_REFERENCE_MIME, "Files"],
      data: { [THREAD_REFERENCE_MIME]: payload },
      clientX: 600,
      clientY: 300,
    });
    await act(async () => {
      pane.dispatchEvent(spoofedSplit);
      body.dispatchEvent(spoofedRef);
      await Promise.resolve();
    });
    expect(spoofedSplit.defaultPrevented).toBe(false);
    expect(spoofedRef.defaultPrevented).toBe(false);
    expect(splitActions.openInSplit).toHaveBeenCalledTimes(1);
    expect(editorRuntime.projection.occurrences).toHaveLength(1);
  });
});
