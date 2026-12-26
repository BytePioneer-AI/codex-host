// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "@deepseek-ai/cordis";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import {
  parseSidebarBrowserClientMessage,
  parseSidebarBrowserPickerServerMessage,
  type SidebarBrowserClientMessage,
  type SidebarBrowserForwardResponse,
  type SidebarBrowserPickedElement,
} from "@codexhost/shared-contracts/sidebar-browser";
import { ElectronWebViewImpl } from "../src/client/electron/ElectronWebViewImpl.ts";
import type { ElectronWebviewPresentation } from "../src/client/electron/ElectronWebviewPresentation.ts";
import { TauriWebViewFrame } from "../src/client/tauri/TauriWebViewFrame.ts";
import type { TauriWebViewPresentation } from "../src/client/tauri/TauriWebViewPresentation.ts";
import { RemoteFrame } from "../src/client/remote/RemoteFrame.ts";
import type { DirectSession } from "../src/client/remote/DirectSession.ts";
import type { RemotePresentation } from "../src/client/remote/RemotePresentation.ts";
import { ElementPickerController } from "../src/client/picker/ElementPickerController.ts";
import { ElementPickerOverlay } from "../src/client/picker/ElementPickerOverlay.tsx";
import { BrowserBody } from "../src/client/view/BrowserBody.tsx";
import { emptyBrowserFrame } from "../src/client/browser/BrowserFrame.ts";
import { appendElementPickToComposer } from "../src/client/picker/composer-draft.ts";
import {
  formatPickedElementDraft,
  sanitizePageUrlForDraft,
} from "../src/client/picker/element-picker-format.ts";
import type { ElementPickerStreamGeometry } from "../src/client/picker/types.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_BUTTON: SidebarBrowserPickedElement = {
  tag: "button",
  id: "submit-order",
  classes: ["btn", "primary"],
  role: "button",
  testId: "submit-order-btn",
  textSnippet: "Place order",
  selector: "button#submit-order",
  box: { x: 40, y: 60, width: 160, height: 36 },
  viewportWidth: 800,
  viewportHeight: 600,
};

const PASSWORD_INPUT: SidebarBrowserPickedElement = {
  tag: "input",
  id: "user-pw",
  classes: ["field"],
  inputType: "password",
  selector: 'input#user-pw[type="password"]',
  box: { x: 40, y: 120, width: 220, height: 34 },
  viewportWidth: 800,
  viewportHeight: 600,
};

describe("shared picker wire contract validation", () => {
  it("parses valid picker client and server messages and rejects invalid payloads", () => {
    expect(
      parseSidebarBrowserClientMessage({
        type: "picker-inspect",
        action: "hover",
        requestId: 3,
        x: 120.5,
        y: 88,
      }),
    ).toEqual({ type: "picker-inspect", action: "hover", requestId: 3, x: 120.5, y: 88 });
    expect(parseSidebarBrowserClientMessage({ type: "picker-cancel" })).toEqual({
      type: "picker-cancel",
    });

    expect(
      parseSidebarBrowserClientMessage({
        type: "picker-inspect",
        action: "hover",
        requestId: 0,
        x: 10,
        y: 10,
      }),
    ).toBeUndefined();
    expect(
      parseSidebarBrowserClientMessage({
        type: "picker-inspect",
        action: "eval",
        requestId: 1,
        x: 10,
        y: 10,
      }),
    ).toBeUndefined();
    expect(
      parseSidebarBrowserClientMessage({
        type: "picker-inspect",
        action: "select",
        requestId: 1,
        x: -5,
        y: 10,
      }),
    ).toBeUndefined();

    expect(
      parseSidebarBrowserPickerServerMessage({
        type: "picker-result",
        action: "select",
        requestId: 2,
        element: SAMPLE_BUTTON,
      }),
    ).toEqual({
      type: "picker-result",
      action: "select",
      requestId: 2,
      element: SAMPLE_BUTTON,
    });
    expect(
      parseSidebarBrowserPickerServerMessage({ type: "picker-reset", reason: "navigation" }),
    ).toEqual({ type: "picker-reset", reason: "navigation" });
    expect(
      parseSidebarBrowserPickerServerMessage({ type: "picker-reset", reason: "unknown" }),
    ).toBeUndefined();
    expect(
      parseSidebarBrowserClientMessage({
        type: "picker-inspect",
        action: "hover",
        requestId: 1,
        x: Number.NaN,
        y: Number.POSITIVE_INFINITY,
      }),
    ).toBeUndefined();
    expect(
      parseSidebarBrowserClientMessage({
        type: "picker-inspect",
        action: "hover",
        requestId: 1,
        x: "12",
        y: 10,
      }),
    ).toBeUndefined();
  });
});

describe("element draft formatting and URL sanitization", () => {
  it("strips query params and hashes from page URLs and formats optional notes cleanly", () => {
    expect(
      sanitizePageUrlForDraft("https://app.example.test/checkout?token=secret&code=123#step-2"),
    ).toBe("https://app.example.test/checkout");
    expect(sanitizePageUrlForDraft("javascript:alert(1)")).toBeUndefined();

    const withNote = formatPickedElementDraft(SAMPLE_BUTTON, {
      note: "Make this button full-width on mobile.",
      pageUrl: "http://localhost:5173/checkout?session=xyz#top",
    });
    expect(withNote).toBe(
      '[Page element] `button#submit-order` ("Place order", testid=submit-order-btn) on http://localhost:5173/checkout\nNote: Make this button full-width on mobile.',
    );
    expect(withNote).not.toContain("session=xyz");

    const withoutNote = formatPickedElementDraft(PASSWORD_INPUT, {
      pageUrl: "http://localhost:5173/login",
    });
    expect(withoutNote).toBe(
      '[Page element] `input#user-pw[type="password"]` on http://localhost:5173/login',
    );
  });
});

describe("composer draft append without auto-send", () => {
  function createMockComposerContext(options?: {
    initialDraft?: string;
    phase?: "plain" | "claimed" | "adjudicating" | "submitting";
    removed?: boolean;
    blocked?: boolean;
  }) {
    let draft = options?.initialDraft ?? "";
    const submit = vi.fn();
    const persistDraft = vi.fn();
    const setDraft = vi.fn((next: string) => {
      draft = next;
    });
    const insertText = vi.fn((text: string, span: { start: number; end: number }) => {
      draft = `${draft.slice(0, span.start)}${text}${draft.slice(span.end)}`;
      return true;
    });
    const sessionInput = {
      state: {
        getSnapshot: () => ({
          draft,
          phase: options?.phase ?? "plain",
        }),
      },
      actions: {
        captureInsertion: (placement?: "caret" | "end") => {
          const pos = placement === "end" ? draft.length : 0;
          return { start: pos, end: pos, draftRev: 1 };
        },
        insertText,
        persistDraft,
      },
      setDraft,
      submit,
      focus: vi.fn(),
    };
    const binding = {
      ctx: {},
      session: {
        getSnapshot: () => ({ removed: options?.removed ?? false }),
      },
    };
    const ctx = {
      get: (name: string) => {
        if (name === "sessions") {
          return { binding: (id: string) => (id === "session-1" ? binding : undefined) };
        }
        if (name === "conversation") {
          return {
            blocks: {
              storeFor: () => ({
                getSnapshot: () => (options?.blocked ? { reason: "x" } : undefined),
              }),
            },
            input: { for: () => sessionInput },
          };
        }
        return undefined;
      },
    } as unknown as Context;
    return { ctx, getDraft: () => draft, submit, persistDraft, insertText };
  }

  it("preserves existing unsent draft, supports multiple picks, and never auto-sends", () => {
    const mock = createMockComposerContext({ initialDraft: "Please adjust these two controls:" });

    const ok1 = appendElementPickToComposer(
      mock.ctx,
      "session-1",
      formatPickedElementDraft(SAMPLE_BUTTON, { note: "Increase contrast" }),
    );
    const ok2 = appendElementPickToComposer(
      mock.ctx,
      "session-1",
      formatPickedElementDraft(PASSWORD_INPUT, { note: "Add helper label" }),
    );

    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(mock.submit).not.toHaveBeenCalled();
    expect(mock.persistDraft).toHaveBeenCalledTimes(2);
    expect(mock.getDraft()).toBe(
      [
        "Please adjust these two controls:",
        '[Page element] `button#submit-order` ("Place order", testid=submit-order-btn)\nNote: Increase contrast',
        '[Page element] `input#user-pw[type="password"]`\nNote: Add helper label',
      ].join("\n\n"),
    );

    // Preserves Windows CRLF trailing newline cleanly without duplicating blank lines.
    const crlf = createMockComposerContext({ initialDraft: "Line 1\r\n" });
    expect(appendElementPickToComposer(crlf.ctx, "session-1", "[Page element] `button#ok`")).toBe(
      true,
    );
    expect(crlf.getDraft()).toBe("Line 1\r\n\n[Page element] `button#ok`");
  });

  it("refuses cleanly while submitting or when session is removed/blocked", () => {
    const busy = createMockComposerContext({ initialDraft: "keep me", phase: "submitting" });
    expect(appendElementPickToComposer(busy.ctx, "session-1", "[Page element] `button`")).toBe(
      false,
    );
    expect(busy.getDraft()).toBe("keep me");
    expect(busy.submit).not.toHaveBeenCalled();

    const removed = createMockComposerContext({ removed: true });
    expect(appendElementPickToComposer(removed.ctx, "session-1", "[Page element] `button`")).toBe(
      false,
    );

    const blocked = createMockComposerContext({ blocked: true });
    expect(appendElementPickToComposer(blocked.ctx, "session-1", "[Page element] `button`")).toBe(
      false,
    );
  });
});

describe("carrier gating for Stage 1 server-CDP stream mode", () => {
  const originalWs = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = originalWs;
  });

  it("hides elementPicker on Electron and Tauri carriers", () => {
    const electron = new ElectronWebViewImpl(
      { tabId: "e1", initial: undefined, persist: vi.fn(), openRequested: vi.fn() },
      {
        acquire: vi.fn(),
        release: vi.fn(),
        onOpenRequested: vi.fn(() => () => {}),
      } as never,
      async () => "ws-1",
      { createElement: vi.fn(), dispose: vi.fn() } as unknown as ElectronWebviewPresentation,
    );
    expect("elementPicker" in electron ? electron.elementPicker : undefined).toBeUndefined();

    const tauri = new TauriWebViewFrame(
      { tabId: "t1", initial: undefined, persist: vi.fn(), openRequested: vi.fn() },
      "session-1:t1",
      "session-1",
      {
        ensure: vi.fn(),
        navigate: vi.fn(),
        goBack: vi.fn(),
        goForward: vi.fn(),
        reload: vi.fn(),
        setBounds: vi.fn(),
        close: vi.fn(),
        subscribe: vi.fn(() => () => {}),
      } as never,
      { dispose: vi.fn() } as unknown as TauriWebViewPresentation,
    );
    expect("elementPicker" in tauri ? tauri.elementPicker : undefined).toBeUndefined();
  });

  it("disables elementPicker in port-forwarded iframe mode and enables it on stream mode", async () => {
    class MockSocket {
      static readonly OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      readonly sent: string[] = [];
      readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
      addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(data: string): void {
        this.sent.push(data);
      }
      close(): void {
        this.readyState = 3;
      }
    }
    let lastSocket: MockSocket | undefined;
    globalThis.WebSocket = class extends MockSocket {
      constructor() {
        super();
        lastSocket = this;
      }
    } as unknown as typeof WebSocket;

    let hiddenCallback: (() => void) | undefined;
    const presentation = {
      current: [],
      setNativeIframe: vi.fn(),
      setEditables: vi.fn(),
      getStreamGeometry: vi.fn(() => undefined),
      setHiddenListener: vi.fn((fn: (() => void) | undefined) => {
        hiddenCallback = fn;
      }),
      dispose: vi.fn(),
    } as unknown as RemotePresentation;
    const direct = { subscribe: vi.fn(() => () => {}) } as unknown as DirectSession;

    const frame = new RemoteFrame(
      { tabId: "r1", initial: undefined, persist: vi.fn(), openRequested: vi.fn() },
      "session-1:r1",
      presentation,
      direct,
      {
        sessionId: "session-1",
        isLocalOrigin: () => true,
        resolveForward: async (): Promise<SidebarBrowserForwardResponse> => ({
          mode: "forwarded",
          localUrl: "http://127.0.0.1:54321/app",
          displayUrl: "http://localhost:5173/app",
          localPort: 54321,
          remotePort: 5173,
          remapped: true,
        }),
      },
    );

    frame.loadUrl({ url: "http://localhost:5173/app", title: "localhost" });
    await Promise.resolve();
    await Promise.resolve();

    // Forwarded iframe mode refuses picker activation.
    expect(frame.getSnapshot().portForward).toBeDefined();
    frame.elementPicker.setActive(true);
    expect(frame.elementPicker.getSnapshot().active).toBe(false);

    // Switching back to stream mode opens the WS; picking stays blocked until the page finishes loading.
    frame.switchToStream();
    expect(frame.getSnapshot().portForward).toBeUndefined();
    expect(lastSocket).toBeDefined();
    frame.elementPicker.setActive(true);
    expect(frame.elementPicker.getSnapshot().active).toBe(false);

    // Once the streamed page reports observed & idle, picking activates cleanly.
    const messageListeners = lastSocket?.listeners.get("message") ?? [];
    for (const listener of messageListeners) {
      listener({
        data: JSON.stringify({
          type: "state",
          url: "http://localhost:5173/app",
          title: "App",
          loading: false,
          canGoBack: false,
          canGoForward: false,
        }),
      });
    }
    frame.elementPicker.setActive(true);
    expect(frame.elementPicker.getSnapshot().active).toBe(true);

    // Hiding the pane / switching sidebar tab cleanly deactivates picker and notifies server.
    hiddenCallback?.();
    expect(frame.elementPicker.getSnapshot().active).toBe(false);
    expect(lastSocket?.sent.some((raw) => raw.includes('"picker-cancel"'))).toBe(true);

    // Agent control owns the canvas until explicit takeover, even on an observed, idle page.
    const driving = {
      type: "control-state",
      mode: "agent_driving",
      revision: 1,
      collabTab: true,
      threadId: "thread-1",
      agentLabel: "Assistant",
      actionText: "Clicking",
      actionKind: "click",
      actionSeq: 1,
      startedAt: 1000,
    };
    const emit = (message: unknown) => {
      for (const listener of messageListeners) listener({ data: JSON.stringify(message) });
    };
    emit(driving);
    frame.elementPicker.setActive(true);
    expect(frame.elementPicker.getSnapshot().active).toBe(false);
    frame.takeover();

    // The stream's native select popup owns input until it closes.
    emit({
      type: "select-popup",
      popup: {
        id: 1,
        rect: { x: 10, y: 20, width: 160, height: 32 },
        selectedIndex: 0,
        options: [{ index: 0, label: "Option", disabled: false }],
      },
    });
    frame.elementPicker.setActive(true);
    expect(frame.elementPicker.getSnapshot().active).toBe(false);
    emit({ type: "select-popup", popup: null });
    frame.elementPicker.setActive(true);
    expect(frame.elementPicker.getSnapshot().active).toBe(true);
    frame.elementPicker.select(60, 70);
    const inspect = JSON.parse(lastSocket?.sent.at(-1) ?? "{}") as { requestId: number };
    emit({
      type: "picker-result",
      action: "select",
      requestId: inspect.requestId,
      element: SAMPLE_BUTTON,
    });
    const selected = frame.elementPicker.getSnapshot().selected;
    expect(selected).not.toBeNull();
    emit({ ...driving, revision: 2 });
    expect(frame.elementPicker.getSnapshot().selected).toBe(selected);
    expect(frame.elementPicker.getSnapshot().selectionBoxStale).toBe(true);

    await frame.dispose();
  });
});

describe("ElementPickerOverlay keyboard, Esc/Tab hygiene, popover, and cleanup", () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    if (root !== undefined) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    host?.remove();
    host = undefined;
  });

  function setupOverlay() {
    const sent: SidebarBrowserClientMessage[] = [];
    const geometry: ElementPickerStreamGeometry = {
      canvasRect: {
        left: 0,
        top: 0,
        width: 800,
        height: 600,
        right: 800,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect,
      frameWidth: 800,
      frameHeight: 600,
    };
    const picker = new ElementPickerController({
      send: (msg) => sent.push(msg),
      getGeometry: () => geometry,
      canActivate: () => true,
    });
    const appended: string[] = [];
    const focused = vi.fn();
    const t = ((key: string, params?: Record<string, string>) =>
      params?.count ? `${key}:${params.count}` : key) as unknown as TranslateNS<"sidebarBrowser">;

    host = document.createElement("div");
    host.style.width = "800px";
    host.style.height = "600px";
    document.body.append(host);
    root = createRoot(host);

    let mounted = true;
    const render = () => {
      if (!mounted || root === undefined) return;
      act(() => {
        root?.render(
          createElement(ElementPickerOverlay, {
            picker,
            state: picker.getSnapshot(),
            pageUrl: "https://example.test/page?secret=1",
            disabled: false,
            onAppendDraft: (text: string) => {
              appended.push(text);
              return true;
            },
            onFocusComposer: focused,
            t,
          }),
        );
      });
    };
    const unsubscribe = picker.subscribe(render);
    render();
    return {
      picker,
      sent,
      appended,
      focused,
      host,
      render,
      unmount: () => {
        mounted = false;
        unsubscribe();
        act(() => {
          root?.unmount();
          root = undefined;
        });
      },
    };
  }

  it("does not swallow Tab or Esc outside picker mode, and closes popover then picker on Esc", () => {
    const { picker, sent, appended, host } = setupOverlay();

    // Outside picker mode: neither Esc nor Tab is prevented.
    const escOutside = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(escOutside);
    expect(escOutside.defaultPrevented).toBe(false);

    const tabOutside = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(tabOutside);
    expect(tabOutside.defaultPrevented).toBe(false);

    // Enter picker mode and select an element.
    act(() => {
      picker.setActive(true);
      picker.select(100, 75);
    });
    const selectMsg = sent.find(
      (msg): msg is Extract<SidebarBrowserClientMessage, { type: "picker-inspect" }> =>
        msg.type === "picker-inspect" && msg.action === "select",
    );
    expect(selectMsg).toBeDefined();
    if (!selectMsg) throw new Error("Expected select message");

    act(() => {
      picker.handleServerMessage({
        type: "picker-result",
        action: "select",
        requestId: selectMsg.requestId,
        element: SAMPLE_BUTTON,
      });
    });

    // Popover renders with selector and textarea.
    const popover = host.querySelector('[data-element-picker-popover="true"]');
    expect(popover).not.toBeNull();
    if (!popover) throw new Error("Expected popover element");

    // Tab is still NEVER swallowed inside picker mode.
    const tabInside = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(tabInside);
    expect(tabInside.defaultPrevented).toBe(false);

    // Typing note and clicking Add to draft appends sanitized snippet without exiting multi-pick.
    const textarea = popover.querySelector("textarea") as HTMLTextAreaElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Make corner radius larger");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const addBtn = Array.from(popover.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("picker.addToDraft"),
    );
    expect(addBtn).toBeDefined();
    if (!addBtn) throw new Error("Expected Add to draft button");
    act(() => {
      addBtn.click();
    });

    expect(appended).toHaveLength(1);
    expect(appended[0]).toContain("[Page element] `button#submit-order`");
    expect(appended[0]).toContain("Make corner radius larger");
    expect(appended[0]).not.toContain("secret=1");
    expect(picker.getSnapshot().pickedCount).toBe(1);
    expect(picker.getSnapshot().selected).toBeNull();
    expect(picker.getSnapshot().active).toBe(true);

    // Select again, press Esc -> closes popover first; press Esc again -> exits picker cleanly.
    act(() => {
      picker.select(100, 75);
    });
    const selectMsg2 = sent.findLast(
      (msg): msg is Extract<SidebarBrowserClientMessage, { type: "picker-inspect" }> =>
        msg.type === "picker-inspect" && msg.action === "select",
    );
    expect(selectMsg2).toBeDefined();
    if (!selectMsg2) throw new Error("Expected second select message");
    act(() => {
      picker.handleServerMessage({
        type: "picker-result",
        action: "select",
        requestId: selectMsg2.requestId,
        element: PASSWORD_INPUT,
      });
    });
    expect(picker.getSnapshot().selected).not.toBeNull();

    const escPopover = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(escPopover);
    });
    expect(escPopover.defaultPrevented).toBe(true);
    expect(picker.getSnapshot().selected).toBeNull();
    expect(picker.getSnapshot().active).toBe(true);

    const escExit = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(escExit);
    });
    expect(escExit.defaultPrevented).toBe(true);
    expect(picker.getSnapshot().active).toBe(false);
    expect(sent.at(-1)).toEqual({ type: "picker-cancel" });
  });

  it("defers Escape to foreground modals and scopes Escape to the focused/top split pane", () => {
    const first = setupOverlay();
    act(() => {
      first.picker.setActive(true);
    });

    // Foreground modal owns Escape: overlay must not preventDefault or exit picker mode.
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.getClientRects = () =>
      [
        { width: 300, height: 200, top: 0, left: 0, right: 300, bottom: 200 },
      ] as unknown as DOMRectList;
    document.body.append(modal);
    try {
      const escWithModal = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(escWithModal);
      });
      expect(escWithModal.defaultPrevented).toBe(false);
      expect(first.picker.getSnapshot().active).toBe(true);
    } finally {
      modal.remove();
    }

    // External editable input (composer / address bar) keeps Escape while no element popover is locked.
    const externalInput = document.createElement("textarea");
    document.body.append(externalInput);
    externalInput.focus();
    try {
      const escInComposer = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(escInComposer);
      });
      expect(escInComposer.defaultPrevented).toBe(false);
      expect(first.picker.getSnapshot().active).toBe(true);
    } finally {
      externalInput.remove();
    }

    // Two split-pane overlays active simultaneously: Escape only closes the topmost/focused pane.
    const sent2: SidebarBrowserClientMessage[] = [];
    const picker2 = new ElementPickerController({
      send: (msg) => sent2.push(msg),
      getGeometry: () => first.picker.getGeometry(),
      canActivate: () => true,
    });
    const host2 = document.createElement("div");
    document.body.append(host2);
    const root2 = createRoot(host2);
    const t = ((key: string) => key) as unknown as TranslateNS<"sidebarBrowser">;
    let mounted2 = true;
    const render2 = () => {
      if (!mounted2) return;
      act(() => {
        root2.render(
          createElement(ElementPickerOverlay, {
            picker: picker2,
            state: picker2.getSnapshot(),
            pageUrl: "https://example.test/pane-2",
            disabled: false,
            onAppendDraft: () => true,
            onFocusComposer: vi.fn(),
            t,
          }),
        );
      });
    };
    const unsub2 = picker2.subscribe(render2);
    render2();
    try {
      act(() => {
        picker2.setActive(true);
      });
      const escSplit = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(escSplit);
      });
      expect(escSplit.defaultPrevented).toBe(true);
      expect(picker2.getSnapshot().active).toBe(false);
      expect(first.picker.getSnapshot().active).toBe(true);
    } finally {
      mounted2 = false;
      unsub2();
      act(() => {
        root2.unmount();
      });
      host2.remove();
      first.unmount();
    }
  });

  it("ignores stale responses after navigation reset and blocks wheel scroll during in-flight select", () => {
    const sent: SidebarBrowserClientMessage[] = [];
    const picker = new ElementPickerController({
      send: (msg) => sent.push(msg),
      getGeometry: () => undefined,
      canActivate: () => true,
    });
    picker.setActive(true);
    picker.select(50, 50);
    // Wheel during in-flight select must not be forwarded.
    picker.scroll(50, 50, 0, 120);
    expect(sent.some((msg) => msg.type === "wheel")).toBe(false);

    const selectId = (
      sent.find((msg) => msg.type === "picker-inspect") as Extract<
        SidebarBrowserClientMessage,
        { type: "picker-inspect" }
      >
    ).requestId;
    picker.handleServerMessage({ type: "picker-reset", reason: "navigation" });
    picker.handleServerMessage({
      type: "picker-result",
      action: "select",
      requestId: selectId,
      element: SAMPLE_BUTTON,
    });
    expect(picker.getSnapshot().selected).toBeNull();
    expect(picker.getSnapshot().hovered).toBeNull();
    expect(picker.getSnapshot().inspecting).toBe(false);

    // Viewport resize (e.g. mobile soft keyboard) preserves a locked selection & note while marking box stale.
    picker.select(60, 60);
    const selectId2 = (
      sent.findLast((msg) => msg.type === "picker-inspect") as Extract<
        SidebarBrowserClientMessage,
        { type: "picker-inspect" }
      >
    ).requestId;
    picker.handleServerMessage({
      type: "picker-result",
      action: "select",
      requestId: selectId2,
      element: SAMPLE_BUTTON,
    });
    expect(picker.getSnapshot().selected).toEqual(SAMPLE_BUTTON);
    expect(picker.getSnapshot().selectionBoxStale).toBe(false);

    picker.handleServerMessage({ type: "picker-reset", reason: "resize" });
    expect(picker.getSnapshot().selected).toEqual(SAMPLE_BUTTON);
    expect(picker.getSnapshot().selectionBoxStale).toBe(true);
    expect(picker.getSnapshot().hovered).toBeNull();
  });

  it("cleans up active picker mode when unmounted (pane switch / tab close)", () => {
    const { picker, sent, unmount } = setupOverlay();
    act(() => {
      picker.setActive(true);
    });
    expect(picker.getSnapshot().active).toBe(true);

    unmount();
    expect(picker.getSnapshot().active).toBe(false);
    expect(sent.at(-1)).toEqual({ type: "picker-cancel" });
  });

  it("hides the Pick element button on unsupported carriers and forwarded iframes, and shows it on Web stream mode", () => {
    const t = ((key: string) => key) as unknown as TranslateNS<"sidebarBrowser">;
    const picker = new ElementPickerController({
      send: vi.fn(),
      getGeometry: () => undefined,
      canActivate: () => true,
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const stableMount = () => () => {};
    const stableActions = {} as never;
    const stableTabInfo = {
      sidebar: { fullscreen: false },
      panel: { host: "dock" },
      tab: {
        id: "tab-1",
        title: "Browser",
        signal: new AbortController().signal,
        navigation: {},
        actions: { bindCommands: () => () => {}, openTab: vi.fn() },
      },
    };
    const stableUseTabInfo = () => stableTabInfo;
    const stableNoop = vi.fn();
    const stableDispose = async () => {};
    const stableUseStore = () => undefined;

    const renderBody = (opts: { hasPicker: boolean; forwarded: boolean }) => {
      const frame = {
        ...emptyBrowserFrame(),
        target: { url: "https://example.test/demo", title: "Demo" },
        address: "observed" as const,
        ...(opts.forwarded
          ? {
              portForward: {
                localUrl: "http://127.0.0.1:54321/",
                localPort: 54321,
                remotePort: 5173,
                remapped: true,
              },
            }
          : {}),
      };
      act(() => {
        root?.render(
          createElement(BrowserBody, {
            sessionId: "session-1" as never,
            actions: stableActions,
            mount: stableMount,
            dispose: stableDispose,
            rebind: stableNoop,
            setAddressDraft: stableNoop,
            submitAddress: stableNoop,
            restore: stableNoop,
            goBack: stableNoop,
            goForward: stableNoop,
            reload: stableNoop,
            setSandbox: stableNoop,
            switchToStream: stableNoop,
            getElementPicker: () => (opts.hasPicker ? picker : undefined),
            appendElementPick: () => true,
            focusComposer: stableNoop,
            useBrowserState: () => ({
              frame,
              restoreTarget: undefined,
              addressDraft: undefined,
              addressFailure: undefined,
              addressRevision: 0,
            }),
            useElementPickerState: () => (opts.hasPicker ? picker.getSnapshot() : undefined),
            useStore: stableUseStore,
            useTabInfo: stableUseTabInfo,
            t,
          } as never),
        );
      });
    };

    // Electron / Tauri carrier (no elementPicker): hidden.
    renderBody({ hasPicker: false, forwarded: false });
    expect(host.querySelector('[data-testid="sidebar-browser-pick-element"]')).toBeNull();

    // Web port-forwarded iframe carrier: hidden.
    renderBody({ hasPicker: true, forwarded: true });
    expect(host.querySelector('[data-testid="sidebar-browser-pick-element"]')).toBeNull();

    // Web server-CDP stream mode: shown and enabled.
    renderBody({ hasPicker: true, forwarded: false });
    const btn = host.querySelector(
      '[data-testid="sidebar-browser-pick-element"]',
    ) as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    expect(btn?.disabled).toBe(false);
    expect(btn?.getAttribute("aria-pressed")).toBe("false");
  });
});
