import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_BLUR_DEBOUNCE_MS,
  BUILTIN_STYLE_ATTRIBUTE,
  SHELL_WINDOW_FOCUS_EVENT,
  SHELL_WINDOW_HIDDEN_EVENT,
  SUSTAINED_WINDOW_HIDDEN_DELAY_MS,
  SUSTAINED_WINDOW_HIDDEN_EVENT,
  WINDOW_HIDDEN_ATTRIBUTE,
  WINDOW_HIDDEN_GATE_STYLE_ID,
  WINDOW_UNFOCUSED_ATTRIBUTE,
  collectDynamicEffectGateCss,
  installWindowVisibilityGate,
  isBuiltinAppStyleSheet,
  onSustainedWindowHidden,
  type WindowVisibilityDocument,
  type WindowVisibilityStyleElement,
  type WindowVisibilityTarget,
} from "../src/window-visibility.ts";
import { installWindowDragRecall } from "../src/window-drag/recall.ts";

function createHarness(
  initial: {
    documentHidden?: boolean;
    documentHasFocus?: boolean;
    shellHidden?: boolean;
    shellFocused?: boolean;
    shellFocusAuthority?: boolean;
    top?: unknown;
    locationOrigin?: string;
  } = {},
) {
  const attributes = new Map<string, string>();
  const docListeners = new Set<() => void>();
  const winListeners = new Map<string, Set<(event: Event) => void>>();

  let documentHidden = initial.documentHidden ?? false;
  let documentHasFocus = initial.documentHasFocus ?? true;
  const doc: WindowVisibilityDocument = {
    get hidden() {
      return documentHidden;
    },
    ...(initial.documentHasFocus === undefined
      ? {}
      : {
          hasFocus: () => documentHasFocus,
        }),
    documentElement: {
      setAttribute: (name, value) => {
        attributes.set(name, value);
      },
      removeAttribute: (name) => {
        attributes.delete(name);
      },
    },
    addEventListener: (_type, listener) => {
      docListeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      docListeners.delete(listener);
    },
  };

  const dispatchedEvents: string[] = [];
  const win: WindowVisibilityTarget = {
    ...(initial.shellHidden === undefined ? {} : { __codexhostWindowHidden: initial.shellHidden }),
    ...(initial.shellFocused === undefined
      ? {}
      : { __codexhostWindowFocused: initial.shellFocused }),
    ...(initial.shellFocusAuthority === undefined
      ? {}
      : { __codexhostShellFocusAuthority: initial.shellFocusAuthority }),
    ...(initial.top === undefined ? {} : { top: initial.top }),
    ...(initial.locationOrigin === undefined
      ? {}
      : { location: { origin: initial.locationOrigin, href: `${initial.locationOrigin}/` } }),
    addEventListener: (type, listener) => {
      let set = winListeners.get(type);
      if (set === undefined) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type, listener) => {
      winListeners.get(type)?.delete(listener);
    },
    dispatchEvent: (event) => {
      dispatchedEvents.push(event.type);
      for (const listener of [...(winListeners.get(event.type) ?? [])]) {
        listener(event);
      }
      return true;
    },
  };

  return {
    doc,
    win,
    dispatchedEvents,
    isMarkedHidden: () => attributes.has(WINDOW_HIDDEN_ATTRIBUTE),
    isMarkedUnfocused: () => attributes.has(WINDOW_UNFOCUSED_ATTRIBUTE),
    setDocumentHidden: (next: boolean) => {
      documentHidden = next;
      for (const listener of [...docListeners]) listener();
    },
    setDocumentHasFocus: (next: boolean) => {
      documentHasFocus = next;
    },
    emitWindowEvent: (type: "focus" | "blur") => {
      const event = { type } as Event;
      for (const listener of [...(winListeners.get(type) ?? [])]) {
        listener(event);
      }
    },
    emitShellHidden: (next: boolean, options?: { omitDetail?: boolean; focused?: boolean }) => {
      win.__codexhostWindowHidden = next;
      if (options?.focused !== undefined) {
        win.__codexhostWindowFocused = options.focused;
      }
      const event = options?.omitDetail
        ? ({ type: SHELL_WINDOW_HIDDEN_EVENT } as Event)
        : ({
            type: SHELL_WINDOW_HIDDEN_EVENT,
            detail: {
              hidden: next,
              ...(options?.focused === undefined ? {} : { focused: options.focused }),
            },
          } as unknown as Event);
      for (const listener of [...(winListeners.get(SHELL_WINDOW_HIDDEN_EVENT) ?? [])]) {
        listener(event);
      }
    },
    emitShellFocus: (next: boolean, options?: { omitDetail?: boolean }) => {
      win.__codexhostWindowFocused = next;
      const event = options?.omitDetail
        ? ({ type: SHELL_WINDOW_FOCUS_EVENT } as Event)
        : ({
            type: SHELL_WINDOW_FOCUS_EVENT,
            detail: { focused: next },
          } as unknown as Event);
      for (const listener of [...(winListeners.get(SHELL_WINDOW_FOCUS_EVENT) ?? [])]) {
        listener(event);
      }
    },
    listenerCounts: () => ({
      document: docListeners.size,
      window: winListeners.get(SHELL_WINDOW_HIDDEN_EVENT)?.size ?? 0,
      focus: winListeners.get("focus")?.size ?? 0,
      blur: winListeners.get("blur")?.size ?? 0,
      shellFocus: winListeners.get(SHELL_WINDOW_FOCUS_EVENT)?.size ?? 0,
    }),
  };
}

describe("installWindowVisibilityGate", () => {
  it("toggles the root attribute on document visibilitychange in a standalone browser", () => {
    const harness = createHarness({ documentHidden: false });
    const dispose = installWindowVisibilityGate({ document: harness.doc, window: undefined });

    expect(harness.isMarkedHidden()).toBe(false);

    harness.setDocumentHidden(true);
    expect(harness.isMarkedHidden()).toBe(true);

    harness.setDocumentHidden(false);
    expect(harness.isMarkedHidden()).toBe(false);

    dispose();
  });

  it("synchronizes initial hidden state from either document.hidden or the desktop shell", () => {
    const docHidden = createHarness({ documentHidden: true });
    const disposeDoc = installWindowVisibilityGate({
      document: docHidden.doc,
      window: docHidden.win,
    });
    expect(docHidden.isMarkedHidden()).toBe(true);
    disposeDoc();

    const shellHidden = createHarness({ documentHidden: false, shellHidden: true });
    const disposeShell = installWindowVisibilityGate({
      document: shellHidden.doc,
      window: shellHidden.win,
    });
    expect(shellHidden.isMarkedHidden()).toBe(true);
    disposeShell();
    expect(shellHidden.isMarkedHidden()).toBe(true);
  });

  it("combines document.hidden and desktop shell hidden state with logical OR", () => {
    const harness = createHarness();
    const dispose = installWindowVisibilityGate({ document: harness.doc, window: harness.win });
    expect(harness.isMarkedHidden()).toBe(false);

    // Desktop shell hides first, then browser visibilitychange also reports hidden.
    harness.emitShellHidden(true);
    expect(harness.isMarkedHidden()).toBe(true);
    harness.setDocumentHidden(true);
    expect(harness.isMarkedHidden()).toBe(true);

    // Showing the desktop shell while document.hidden is still true keeps animations paused.
    harness.emitShellHidden(false);
    expect(harness.isMarkedHidden()).toBe(true);

    // Once document.hidden clears as well, animations resume.
    harness.setDocumentHidden(false);
    expect(harness.isMarkedHidden()).toBe(false);

    // Reverse order: document.hidden clears before shell reports visible.
    harness.setDocumentHidden(true);
    harness.emitShellHidden(true);
    harness.setDocumentHidden(false);
    expect(harness.isMarkedHidden()).toBe(true);

    harness.emitShellHidden(false, { omitDetail: true });
    expect(harness.isMarkedHidden()).toBe(false);

    dispose();
  });

  it("detaches listeners and clears the attribute on dispose when shell is visible", () => {
    const harness = createHarness({ documentHidden: true });
    const dispose = installWindowVisibilityGate({ document: harness.doc, window: harness.win });
    expect(harness.isMarkedHidden()).toBe(true);
    expect(harness.listenerCounts()).toEqual({
      document: 1,
      window: 1,
      focus: 1,
      blur: 1,
      shellFocus: 1,
    });

    dispose();
    expect(harness.listenerCounts()).toEqual({
      document: 0,
      window: 0,
      focus: 0,
      blur: 0,
      shellFocus: 0,
    });
    expect(harness.isMarkedHidden()).toBe(false);

    harness.setDocumentHidden(true);
    harness.emitShellHidden(true);
    expect(harness.isMarkedHidden()).toBe(false);
  });

  it("tolerates a missing documentElement without throwing", () => {
    const listeners = new Set<() => void>();
    const doc: WindowVisibilityDocument = {
      hidden: true,
      documentElement: null,
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    };
    const dispose = installWindowVisibilityGate({ document: doc, window: undefined });
    for (const listener of listeners) listener();
    dispose();
    expect(listeners.size).toBe(0);
  });

  it("collects targeted animation and backdrop-filter rules while safely skipping cross-origin sheets and universal selectors", () => {
    const makeRule = (selectorText: string, props: Record<string, string>): CSSRule =>
      ({
        selectorText,
        style: {
          animation: props.animation ?? "",
          getPropertyValue: (name: string) => props[name] ?? "",
        },
      }) as unknown as CSSRule;

    const restrictedSheet = {
      get cssRules() {
        throw new DOMException("Blocked cross-origin stylesheet", "SecurityError");
      },
    } as unknown as CSSStyleSheet;

    const appSheet = {
      cssRules: [
        makeRule(".spinner, .pulse::before", { "animation-name": "spin" }),
        makeRule(".backdrop-glass", { "backdrop-filter": "blur(12px)" }),
        makeRule(".webkit-glass", { "-webkit-backdrop-filter": "blur(8px)" }),
        makeRule(".inert-none", { "animation-name": "none", "backdrop-filter": "none" }),
        makeRule(".wildcard *", { "animation-name": "spin" }),
        makeRule(":root.dark", { "animation-name": "bg-shift" }),
        {
          type: 7,
          cssRules: [makeRule("from", { "animation-name": "ignored" })],
        },
        {
          cssRules: [makeRule(".nested-media", { "animation-name": "fade" })],
        },
      ],
    } as unknown as CSSStyleSheet;

    const { cssText } = collectDynamicEffectGateCss({
      hidden: true,
      documentElement: null,
      styleSheets: [restrictedSheet, appSheet],
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    expect(cssText).toContain(`html[${WINDOW_HIDDEN_ATTRIBUTE}] .spinner`);
    expect(cssText).toContain(`html[${WINDOW_HIDDEN_ATTRIBUTE}] .pulse::before`);
    expect(cssText).toContain(`html[${WINDOW_HIDDEN_ATTRIBUTE}] .nested-media`);
    expect(cssText).toContain(`html[${WINDOW_HIDDEN_ATTRIBUTE}].dark`);
    expect(cssText).toContain(`html[${WINDOW_HIDDEN_ATTRIBUTE}] .backdrop-glass`);
    expect(cssText).toContain(`html[${WINDOW_HIDDEN_ATTRIBUTE}] .webkit-glass`);
    expect(cssText).toContain(`html[${WINDOW_HIDDEN_ATTRIBUTE}] [style*="animation" i]`);
    expect(cssText).toContain(`html[${WINDOW_HIDDEN_ATTRIBUTE}] [style*="backdrop-filter" i]`);
    expect(cssText).not.toContain(".inert-none");
    expect(cssText).not.toContain(".wildcard");
    expect(cssText).not.toContain("ignored");
  });

  it("refreshes the dynamic gate when extensions lazily inject or swap stylesheets and pauses/resumes only running Web Animations", () => {
    const makeRule = (selectorText: string, props: Record<string, string>): CSSRule =>
      ({
        selectorText,
        style: {
          animation: props.animation ?? "",
          getPropertyValue: (name: string) => props[name] ?? "",
        },
      }) as unknown as CSSRule;

    const sheets: CSSStyleSheet[] = [
      {
        cssRules: [makeRule(".initial-anim", { "animation-name": "pulse" })],
      } as unknown as CSSStyleSheet,
    ];
    let appendedStyle: (WindowVisibilityStyleElement & { isConnected: boolean }) | null = null;
    let documentHidden = false;
    const docListeners = new Set<() => void>();

    const runningAnim = {
      playState: "running" as AnimationPlayState,
      pauseCalls: 0,
      playCalls: 0,
      pause() {
        this.pauseCalls += 1;
        this.playState = "paused";
      },
      play() {
        this.playCalls += 1;
        this.playState = "running";
      },
    };
    const alreadyPausedAnim = {
      playState: "paused" as AnimationPlayState,
      pauseCalls: 0,
      playCalls: 0,
      pause() {
        this.pauseCalls += 1;
      },
      play() {
        this.playCalls += 1;
      },
    };

    const doc: WindowVisibilityDocument = {
      get hidden() {
        return documentHidden;
      },
      documentElement: {
        setAttribute: () => {},
        removeAttribute: () => {},
      },
      head: {
        appendChild: (node) => {
          appendedStyle = node as WindowVisibilityStyleElement & { isConnected: boolean };
          appendedStyle.isConnected = true;
          return node;
        },
      },
      get styleSheets() {
        return sheets;
      },
      createElement: () => {
        const el = {
          id: "",
          textContent: "",
          isConnected: false,
          remove() {
            el.isConnected = false;
          },
        };
        return el;
      },
      getElementById: (id) =>
        appendedStyle?.isConnected && appendedStyle.id === id ? appendedStyle : null,
      getAnimations: () => [runningAnim, alreadyPausedAnim] as unknown as Animation[],
      addEventListener: (_type, listener) => docListeners.add(listener),
      removeEventListener: (_type, listener) => docListeners.delete(listener),
    };

    const setHidden = (next: boolean) => {
      documentHidden = next;
      for (const listener of [...docListeners]) listener();
    };

    const dispose = installWindowVisibilityGate({ document: doc, window: undefined });

    // First hide generates targeted gate style and pauses only the running animation.
    setHidden(true);
    expect(appendedStyle?.id).toBe(WINDOW_HIDDEN_GATE_STYLE_ID);
    expect(appendedStyle?.textContent).toContain(".initial-anim");
    expect(runningAnim.pauseCalls).toBe(1);
    expect(runningAnim.playState).toBe("paused");
    expect(alreadyPausedAnim.pauseCalls).toBe(0);

    // Restoring resumes only the animation we paused.
    setHidden(false);
    expect(runningAnim.playCalls).toBe(1);
    expect(runningAnim.playState).toBe("running");
    expect(alreadyPausedAnim.playCalls).toBe(0);

    // Lazy extension swaps/replaces a stylesheet (same sheet count) before the next hide.
    sheets[0] = {
      cssRules: [makeRule(".lazy-ext-spinner", { "animation-name": "spin" })],
    } as unknown as CSSStyleSheet;
    setHidden(true);
    expect(appendedStyle?.textContent).toContain(".lazy-ext-spinner");
    expect(appendedStyle?.textContent).not.toContain(".initial-anim");

    // Dispose cleans up the injected gate style and resumes paused animations.
    dispose();
    expect(appendedStyle?.isConnected).toBe(false);
    expect(runningAnim.playState).toBe("running");
    expect(alreadyPausedAnim.playCalls).toBe(0);
  });

  it("refreshes the dynamic gate when a stylesheet is injected into head while already hidden", async () => {
    const originalMO = globalThis.MutationObserver;
    const originalNode = globalThis.Node;
    const originalElement = globalThis.Element;
    class FakeNode {}
    class FakeElement extends FakeNode {
      id = "";
      tagName: string;
      constructor(tagName: string) {
        super();
        this.tagName = tagName;
      }
      getAttribute() {
        return "";
      }
    }
    let observerCallback: MutationCallback | null = null;
    let disconnected = false;
    class FakeMutationObserver {
      constructor(cb: MutationCallback) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {
        disconnected = true;
      }
    }
    globalThis.Node = FakeNode as unknown as typeof Node;
    globalThis.Element = FakeElement as unknown as typeof Element;
    globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver;

    try {
      const makeRule = (selectorText: string, props: Record<string, string>): CSSRule =>
        ({
          selectorText,
          style: {
            animation: props.animation ?? "",
            getPropertyValue: (name: string) => props[name] ?? "",
          },
        }) as unknown as CSSRule;

      const sheets: CSSStyleSheet[] = [
        {
          cssRules: [makeRule(".base-anim", { "animation-name": "fade" })],
        } as unknown as CSSStyleSheet,
      ];
      let appendedStyle: (WindowVisibilityStyleElement & { isConnected: boolean }) | null = null;
      const head = Object.assign(new FakeNode(), {
        appendChild(node: unknown) {
          appendedStyle = node as WindowVisibilityStyleElement & { isConnected: boolean };
          appendedStyle.isConnected = true;
          return node;
        },
      });
      const doc: WindowVisibilityDocument = {
        hidden: true,
        documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
        head,
        get styleSheets() {
          return sheets;
        },
        createElement: () => {
          const el = {
            id: "",
            textContent: "",
            isConnected: false,
            remove() {
              el.isConnected = false;
            },
          };
          return el;
        },
        getElementById: (id) =>
          appendedStyle?.isConnected && appendedStyle.id === id ? appendedStyle : null,
        addEventListener: () => {},
        removeEventListener: () => {},
      };

      const dispose = installWindowVisibilityGate({ document: doc, window: undefined });
      expect(appendedStyle?.textContent).toContain(".base-anim");
      expect(observerCallback).not.toBeNull();

      // Extension injects a new <style> while the window is already hidden.
      sheets.push({
        cssRules: [makeRule(".late-injected-blur", { "backdrop-filter": "blur(10px)" })],
      } as unknown as CSSStyleSheet);
      observerCallback?.(
        [
          {
            type: "childList",
            target: head,
            addedNodes: [new FakeElement("STYLE")],
            removedNodes: [],
          } as unknown as MutationRecord,
        ],
        {} as MutationObserver,
      );

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(appendedStyle?.textContent).toContain(".late-injected-blur");

      dispose();
      expect(disconnected).toBe(true);
    } finally {
      globalThis.MutationObserver = originalMO;
      globalThis.Node = originalNode;
      globalThis.Element = originalElement;
    }
  });

  it("triggers sustained hidden callbacks and event once after 60s, cancels on early visibility, and re-arms on next cycle", () => {
    vi.useFakeTimers();
    try {
      expect(SUSTAINED_WINDOW_HIDDEN_DELAY_MS).toBe(60_000);
      const harness = createHarness({ documentHidden: false });
      const disposeGate = installWindowVisibilityGate({
        document: harness.doc,
        window: harness.win,
      });

      const onHidden = vi.fn();
      const unsub = onSustainedWindowHidden(onHidden);

      // Hide for 59.9s then restore -> timer must cancel without firing.
      harness.setDocumentHidden(true);
      vi.advanceTimersByTime(59_900);
      expect(onHidden).not.toHaveBeenCalled();
      expect(harness.dispatchedEvents).toEqual([]);

      harness.setDocumentHidden(false);
      vi.advanceTimersByTime(10_000);
      expect(onHidden).not.toHaveBeenCalled();
      expect(harness.dispatchedEvents).toEqual([]);

      // Hide again and remain hidden for 60s -> fires exactly once even when shell hidden also toggles on.
      harness.setDocumentHidden(true);
      vi.advanceTimersByTime(30_000);
      harness.emitShellHidden(true);
      vi.advanceTimersByTime(29_999);
      expect(onHidden).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(onHidden).toHaveBeenCalledTimes(1);
      expect(harness.dispatchedEvents).toEqual([SUSTAINED_WINDOW_HIDDEN_EVENT]);

      // Staying hidden much longer never fires a second time in the same hidden cycle.
      vi.advanceTimersByTime(180_000);
      expect(onHidden).toHaveBeenCalledTimes(1);
      expect(harness.dispatchedEvents).toEqual([SUSTAINED_WINDOW_HIDDEN_EVENT]);

      // Partial visibility (doc visible while shell still hidden) keeps the hidden cycle intact.
      harness.setDocumentHidden(false);
      vi.advanceTimersByTime(60_000);
      expect(onHidden).toHaveBeenCalledTimes(1);

      // Full visibility resets the cycle; next hide -> 60s fires a second time.
      harness.emitShellHidden(false);
      harness.setDocumentHidden(true);
      vi.advanceTimersByTime(60_000);
      expect(onHidden).toHaveBeenCalledTimes(2);
      expect(harness.dispatchedEvents).toEqual([
        SUSTAINED_WINDOW_HIDDEN_EVENT,
        SUSTAINED_WINDOW_HIDDEN_EVENT,
      ]);

      // Dispose cancels pending timers cleanly.
      harness.setDocumentHidden(false);
      harness.setDocumentHidden(true);
      unsub();
      disposeGate();
      vi.advanceTimersByTime(120_000);
      expect(onHidden).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps sustained-hidden timers unified across multiple gate instances without cross-dispose cancellation or duplicate events", () => {
    vi.useFakeTimers();
    try {
      const shared = createHarness({ documentHidden: false });
      const other = createHarness({ documentHidden: false });
      const onHidden = vi.fn();
      const unsub = onSustainedWindowHidden(onHidden);

      // Gate A hides first.
      const disposeA = installWindowVisibilityGate({
        document: shared.doc,
        window: shared.win,
      });
      shared.setDocumentHidden(true);
      vi.advanceTimersByTime(20_000);

      // Installing and disposing a second visible gate (different doc/window) must NOT cancel Gate A's timer.
      const disposeOther = installWindowVisibilityGate({
        document: other.doc,
        window: other.win,
      });
      vi.advanceTimersByTime(10_000);
      disposeOther();
      expect(other.dispatchedEvents).toEqual([]);

      // Installing a second hidden gate sharing the same window must NOT dispatch duplicate sustained events.
      const sharedDoc2 = createHarness({ documentHidden: true });
      const disposeShared2 = installWindowVisibilityGate({
        document: sharedDoc2.doc,
        window: shared.win,
      });
      vi.advanceTimersByTime(30_000);

      expect(onHidden).toHaveBeenCalledTimes(1);
      expect(shared.dispatchedEvents).toEqual([SUSTAINED_WINDOW_HIDDEN_EVENT]);
      expect(other.dispatchedEvents).toEqual([]);

      // Disposing one gate while the sibling on the same window stays hidden preserves the hidden cycle;
      // only after all hidden gates turn visible/dispose does the cycle reset.
      disposeShared2();
      vi.advanceTimersByTime(120_000);
      expect(onHidden).toHaveBeenCalledTimes(1);
      expect(shared.dispatchedEvents).toEqual([SUSTAINED_WINDOW_HIDDEN_EVENT]);

      // Reset via visibility, hide again with both gates, dispose one mid-flight -> still fires once at 60s.
      shared.setDocumentHidden(false);
      const disposeShared3 = installWindowVisibilityGate({
        document: sharedDoc2.doc,
        window: shared.win,
      });
      shared.setDocumentHidden(true);
      vi.advanceTimersByTime(25_000);
      disposeShared3();
      vi.advanceTimersByTime(35_000);

      expect(onHidden).toHaveBeenCalledTimes(2);
      expect(shared.dispatchedEvents).toEqual([
        SUSTAINED_WINDOW_HIDDEN_EVENT,
        SUSTAINED_WINDOW_HIDDEN_EVENT,
      ]);

      unsub();
      disposeA();
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats Desktop Shell focus as authoritative: ignores main-document blur (sidebar WebContentsView/iframe) and never triggers sustained hidden or WAAPI pauses on unfocused", () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness({
        documentHidden: false,
        documentHasFocus: false,
        shellHidden: false,
        shellFocused: true,
        shellFocusAuthority: true,
      });
      const onSustained = vi.fn();
      const unsub = onSustainedWindowHidden(onSustained);

      const runningAnim = {
        playState: "running" as AnimationPlayState,
        pause: vi.fn(function (this: { playState: AnimationPlayState }) {
          this.playState = "paused";
        }),
        play: vi.fn(function (this: { playState: AnimationPlayState }) {
          this.playState = "running";
        }),
      };
      const createElement = vi.fn(() => ({
        id: "",
        textContent: "",
        isConnected: false,
        remove() {},
      }));
      const doc: WindowVisibilityDocument = {
        ...harness.doc,
        head: { appendChild: vi.fn((node) => node) },
        createElement,
        getAnimations: () => [runningAnim] as unknown as Animation[],
      };

      const dispose = installWindowVisibilityGate({ document: doc, window: harness.win });

      // Even though document.hasFocus() is false and window.blur fires (clicking into
      // embedded sidebar WebContentsView or preview iframe), Shell says focused -> stay focused.
      expect(harness.isMarkedHidden()).toBe(false);
      expect(harness.isMarkedUnfocused()).toBe(false);
      harness.emitWindowEvent("blur");
      vi.advanceTimersByTime(BROWSER_BLUR_DEBOUNCE_MS + 100);
      expect(harness.isMarkedUnfocused()).toBe(false);
      expect(harness.isMarkedHidden()).toBe(false);

      // Shell reports unfocused -> sets data-codexhost-window-unfocused ONLY.
      // Does NOT pause WAAPI animations, does NOT inject hidden gate style, and does NOT arm 60s cleanup.
      harness.emitShellFocus(false);
      expect(harness.isMarkedUnfocused()).toBe(true);
      expect(harness.isMarkedHidden()).toBe(false);
      expect(runningAnim.pause).not.toHaveBeenCalled();
      expect(createElement).not.toHaveBeenCalled();

      vi.advanceTimersByTime(SUSTAINED_WINDOW_HIDDEN_DELAY_MS * 2);
      expect(onSustained).not.toHaveBeenCalled();
      expect(harness.dispatchedEvents).toEqual([]);

      // Transition unfocused -> hidden swaps attributes, pauses WAAPI, and injects hidden gate style.
      harness.emitShellHidden(true, { focused: false });
      expect(harness.isMarkedHidden()).toBe(true);
      expect(harness.isMarkedUnfocused()).toBe(false);
      expect(runningAnim.pause).toHaveBeenCalledTimes(1);
      expect(createElement).toHaveBeenCalledTimes(1);

      // Transition hidden -> unfocused restores unfocused attribute and resumes gate-paused WAAPI.
      harness.emitShellHidden(false, { focused: false });
      expect(harness.isMarkedHidden()).toBe(false);
      expect(harness.isMarkedUnfocused()).toBe(true);
      expect(runningAnim.play).toHaveBeenCalledTimes(1);

      // Shell regains focus -> clears unfocused attribute.
      harness.emitShellFocus(true);
      expect(harness.isMarkedHidden()).toBe(false);
      expect(harness.isMarkedUnfocused()).toBe(false);

      unsub();
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("debounces standalone browser blur by 250ms, recovers at 0ms on focus, re-evaluates on visibilitychange, and stays focused in cross-origin iframes", () => {
    vi.useFakeTimers();
    try {
      expect(BROWSER_BLUR_DEBOUNCE_MS).toBe(250);
      const harness = createHarness({
        documentHidden: false,
        documentHasFocus: true,
        locationOrigin: "https://app.example.com",
      });
      const dispose = installWindowVisibilityGate({
        document: harness.doc,
        window: harness.win,
      });

      expect(harness.isMarkedUnfocused()).toBe(false);

      // Brief blur followed by focus before 250ms cancels timer and never marks unfocused.
      harness.setDocumentHasFocus(false);
      harness.emitWindowEvent("blur");
      vi.advanceTimersByTime(249);
      expect(harness.isMarkedUnfocused()).toBe(false);

      harness.setDocumentHasFocus(true);
      harness.emitWindowEvent("focus");
      vi.advanceTimersByTime(500);
      expect(harness.isMarkedUnfocused()).toBe(false);

      // Blur while document.hasFocus() stays true (e.g., clicking into same-origin child iframe) stays focused.
      harness.emitWindowEvent("blur");
      vi.advanceTimersByTime(250);
      expect(harness.isMarkedUnfocused()).toBe(false);

      // True blur where document.hasFocus() is false marks unfocused at 250ms.
      harness.setDocumentHasFocus(false);
      harness.emitWindowEvent("blur");
      vi.advanceTimersByTime(249);
      expect(harness.isMarkedUnfocused()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(harness.isMarkedUnfocused()).toBe(true);
      expect(harness.isMarkedHidden()).toBe(false);

      // Focus recovers at 0ms synchronously.
      harness.setDocumentHasFocus(true);
      harness.emitWindowEvent("focus");
      expect(harness.isMarkedUnfocused()).toBe(false);

      // Returning from hidden tab re-evaluates document.hasFocus() via visibilitychange.
      harness.setDocumentHasFocus(false);
      harness.setDocumentHidden(true);
      expect(harness.isMarkedHidden()).toBe(true);
      expect(harness.isMarkedUnfocused()).toBe(false);

      harness.setDocumentHidden(false);
      expect(harness.isMarkedHidden()).toBe(false);
      expect(harness.isMarkedUnfocused()).toBe(true);

      dispose();

      // Cross-origin embedded frame: window.top.location throws SecurityError -> stay conservatively focused.
      const crossOriginTop = {
        get location() {
          throw new DOMException("Blocked cross-origin frame access", "SecurityError");
        },
      };
      const embedded = createHarness({
        documentHidden: false,
        documentHasFocus: false,
        top: crossOriginTop,
        locationOrigin: "https://embed.example.com",
      });
      const disposeEmbedded = installWindowVisibilityGate({
        document: embedded.doc,
        window: embedded.win,
      });
      expect(embedded.isMarkedUnfocused()).toBe(false);
      embedded.emitWindowEvent("blur");
      vi.advanceTimersByTime(500);
      expect(embedded.isMarkedUnfocused()).toBe(false);

      // Still responds reliably to document.hidden.
      embedded.setDocumentHidden(true);
      expect(embedded.isMarkedHidden()).toBe(true);
      embedded.setDocumentHidden(false);
      expect(embedded.isMarkedHidden()).toBe(false);
      expect(embedded.isMarkedUnfocused()).toBe(false);

      disposeEmbedded();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips built-in bundled and tagged stylesheets without touching cssRules while scanning external/extension sheets and detecting same-rule-count content mutations", () => {
    const builtinRulesGetter = vi.fn(() => []);
    const taggedBuiltinRulesGetter = vi.fn(() => []);

    const makeRule = (selectorText: string, props: Record<string, string>): CSSRule =>
      ({
        selectorText,
        style: {
          animation: props.animation ?? "",
          getPropertyValue: (name: string) => props[name] ?? "",
        },
      }) as unknown as CSSRule;

    const builtinViteSheet = {
      href: "http://127.0.0.1:4400/assets/index-AbC123.css",
      get cssRules() {
        return builtinRulesGetter();
      },
    } as unknown as CSSStyleSheet;

    const taggedBuiltinSheet = {
      ownerNode: {
        hasAttribute: (name: string) => name === BUILTIN_STYLE_ATTRIBUTE,
      },
      get cssRules() {
        return taggedBuiltinRulesGetter();
      },
    } as unknown as CSSStyleSheet;

    const extensionPluginSheet = {
      href: "http://127.0.0.1:4400/plugins/ext-demo/assets/widget.css",
      cssRules: [makeRule(".plugin-spin", { "animation-name": "spin" })],
    } as unknown as CSSStyleSheet;

    const hostWebExtSheet = {
      href: "http://127.0.0.1:4400/api/ch/v1/extensions/demo/assets/ext.css",
      ownerNode: {
        hasAttribute: (name: string) => name === "data-cx-web-ext",
      },
      cssRules: [makeRule(".host-ext-blur", { "backdrop-filter": "blur(10px)" })],
    } as unknown as CSSStyleSheet;

    const mutableInlineSheet = {
      ownerNode: { textContent: ".inline-v1 { animation: pulse 1s infinite; }" },
      cssRules: [makeRule(".inline-v1", { "animation-name": "pulse" })],
    };

    const appended = {
      style: null as (WindowVisibilityStyleElement & { isConnected: boolean }) | null,
    };
    let documentHidden = false;
    const docListeners = new Set<() => void>();
    const doc: WindowVisibilityDocument = {
      get hidden() {
        return documentHidden;
      },
      // Simulate SPA history.pushState route to ensure root /assets/*.css is still recognized as built-in.
      location: { origin: "http://127.0.0.1:4400", href: "http://127.0.0.1:4400/sessions/abc" },
      documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
      head: {
        appendChild(node: unknown) {
          appended.style = node as WindowVisibilityStyleElement & { isConnected: boolean };
          appended.style.isConnected = true;
          return node;
        },
      },
      styleSheets: [
        builtinViteSheet,
        taggedBuiltinSheet,
        extensionPluginSheet,
        hostWebExtSheet,
        mutableInlineSheet as unknown as CSSStyleSheet,
      ],
      createElement: () => {
        const el = {
          id: "",
          textContent: "",
          isConnected: false,
          remove() {
            el.isConnected = false;
          },
        };
        return el;
      },
      getElementById: (id) =>
        appended.style?.isConnected && appended.style.id === id ? appended.style : null,
      addEventListener: (_type, listener) => docListeners.add(listener),
      removeEventListener: (_type, listener) => docListeners.delete(listener),
    };

    expect(isBuiltinAppStyleSheet(builtinViteSheet, doc)).toBe(true);
    expect(isBuiltinAppStyleSheet(taggedBuiltinSheet, doc)).toBe(true);
    expect(isBuiltinAppStyleSheet(extensionPluginSheet, doc)).toBe(false);
    expect(isBuiltinAppStyleSheet(hostWebExtSheet, doc)).toBe(false);

    const setHidden = (next: boolean) => {
      documentHidden = next;
      for (const listener of [...docListeners]) listener();
    };

    const dispose = installWindowVisibilityGate({ document: doc, window: undefined });

    setHidden(true);
    // Built-in sheets must NEVER have cssRules accessed (zero Oilpan CSSStyleRule materialization).
    expect(builtinRulesGetter).not.toHaveBeenCalled();
    expect(taggedBuiltinRulesGetter).not.toHaveBeenCalled();
    expect(appended.style?.textContent).toContain(".plugin-spin");
    expect(appended.style?.textContent).toContain(".host-ext-blur");
    expect(appended.style?.textContent).toContain(".inline-v1");

    // Mutate inline sheet content in-place while keeping the exact same sheet instance and rule count (1 -> 1).
    setHidden(false);
    mutableInlineSheet.ownerNode.textContent = ".inline-v2 { animation: spin 1s infinite; }";
    mutableInlineSheet.cssRules = [makeRule(".inline-v2", { "animation-name": "spin" })];

    setHidden(true);
    expect(builtinRulesGetter).not.toHaveBeenCalled();
    expect(taggedBuiltinRulesGetter).not.toHaveBeenCalled();
    expect(appended.style?.textContent).toContain(".inline-v2");
    expect(appended.style?.textContent).not.toContain(".inline-v1");

    dispose();
  });

  it("never resumes animations that were cancelled, finished, or detached while hidden", () => {
    const createMockAnim = (options: { connected?: boolean } = {}) => {
      const listeners = new Map<string, Set<() => void>>();
      const anim = {
        playState: "running" as AnimationPlayState,
        effect:
          options.connected === undefined
            ? undefined
            : { target: { isConnected: options.connected } },
        pauseCalls: 0,
        playCalls: 0,
        pause() {
          this.pauseCalls += 1;
          this.playState = "paused";
        },
        play() {
          this.playCalls += 1;
          this.playState = "running";
        },
        addEventListener(type: string, cb: () => void) {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(cb);
        },
        removeEventListener(type: string, cb: () => void) {
          listeners.get(type)?.delete(cb);
        },
        emit(type: "cancel" | "finish") {
          for (const cb of [...(listeners.get(type) ?? [])]) {
            cb();
          }
        },
      };
      return anim;
    };

    const cancelledThenRepaused = createMockAnim();
    const finishedAnim = createMockAnim();
    const detachedAnim = createMockAnim({ connected: true });
    const liveAnim = createMockAnim({ connected: true });

    let documentHidden = false;
    const docListeners = new Set<() => void>();
    const doc: WindowVisibilityDocument = {
      get hidden() {
        return documentHidden;
      },
      documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
      getAnimations: () =>
        [cancelledThenRepaused, finishedAnim, detachedAnim, liveAnim] as unknown as Animation[],
      addEventListener: (_type, listener) => docListeners.add(listener),
      removeEventListener: (_type, listener) => docListeners.delete(listener),
    };
    const setHidden = (next: boolean) => {
      documentHidden = next;
      for (const listener of [...docListeners]) listener();
    };

    const dispose = installWindowVisibilityGate({ document: doc, window: undefined });
    setHidden(true);

    // While hidden:
    // 1. Business cancels an animation, then re-pauses the same Animation instance -> gate lost ownership.
    cancelledThenRepaused.playState = "idle";
    cancelledThenRepaused.emit("cancel");
    cancelledThenRepaused.playState = "paused";

    // 2. Business finishes an animation -> playState is finished.
    finishedAnim.playState = "finished";
    finishedAnim.emit("finish");

    // 3. Target element is removed from DOM while hidden.
    detachedAnim.effect!.target.isConnected = false;

    setHidden(false);

    expect(cancelledThenRepaused.playCalls).toBe(0);
    expect(finishedAnim.playCalls).toBe(0);
    expect(detachedAnim.playCalls).toBe(0);
    expect(liveAnim.playCalls).toBe(1);
    expect(liveAnim.playState).toBe("running");

    dispose();
  });

  it("prunes disconnected tracked animations during hidden style refreshes without waiting for restore", async () => {
    const originalMO = globalThis.MutationObserver;
    const originalNode = globalThis.Node;
    const originalElement = globalThis.Element;
    class FakeNode {}
    class FakeElement extends FakeNode {
      id = "";
      tagName: string;
      constructor(tagName: string) {
        super();
        this.tagName = tagName;
      }
      getAttribute() {
        return "";
      }
    }
    let observerCallback: MutationCallback | null = null;
    class FakeMutationObserver {
      constructor(cb: MutationCallback) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {}
    }
    globalThis.Node = FakeNode as unknown as typeof Node;
    globalThis.Element = FakeElement as unknown as typeof Element;
    globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver;

    try {
      const listeners = new Map<string, Set<() => void>>();
      let removeCount = 0;
      const detachedAnim = {
        playState: "running" as AnimationPlayState,
        effect: { target: { isConnected: true } },
        pauseCalls: 0,
        playCalls: 0,
        pause() {
          this.pauseCalls += 1;
          this.playState = "paused";
        },
        play() {
          this.playCalls += 1;
          this.playState = "running";
        },
        addEventListener(type: string, cb: () => void) {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(cb);
        },
        removeEventListener(type: string, cb: () => void) {
          if (listeners.get(type)?.delete(cb)) {
            removeCount += 1;
          }
        },
      };

      const head = Object.assign(new FakeNode(), {
        appendChild(node: unknown) {
          (node as { isConnected: boolean }).isConnected = true;
          return node;
        },
      });
      let documentHidden = false;
      const docListeners = new Set<() => void>();
      const doc: WindowVisibilityDocument = {
        get hidden() {
          return documentHidden;
        },
        documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
        head,
        styleSheets: [],
        createElement: () => {
          const el = {
            id: "",
            textContent: "",
            isConnected: false,
            remove() {
              el.isConnected = false;
            },
          };
          return el;
        },
        getAnimations: () => [detachedAnim] as unknown as Animation[],
        addEventListener: (_type, listener) => docListeners.add(listener),
        removeEventListener: (_type, listener) => docListeners.delete(listener),
      };
      const setHidden = (next: boolean) => {
        documentHidden = next;
        for (const listener of [...docListeners]) listener();
      };

      const dispose = installWindowVisibilityGate({ document: doc, window: undefined });

      setHidden(true);
      expect(detachedAnim.pauseCalls).toBe(1);
      expect(listeners.get("cancel")?.size).toBe(1);
      expect(listeners.get("finish")?.size).toBe(1);

      // Target unmounts while hidden without emitting cancel/finish; a hidden style refresh
      // must eagerly detach listeners and drop the entry before visibility is restored.
      detachedAnim.effect.target.isConnected = false;
      observerCallback?.(
        [
          {
            type: "childList",
            target: head,
            addedNodes: [new FakeElement("STYLE")],
            removedNodes: [],
          } as unknown as MutationRecord,
        ],
        {} as MutationObserver,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(removeCount).toBe(2);
      expect(listeners.get("cancel")?.size).toBe(0);
      expect(listeners.get("finish")?.size).toBe(0);

      // Even if the target were later reconnected before showing, the dropped animation is not resumed.
      detachedAnim.effect.target.isConnected = true;
      setHidden(false);
      expect(detachedAnim.playCalls).toBe(0);
      expect(detachedAnim.playState).toBe("paused");

      dispose();
    } finally {
      globalThis.MutationObserver = originalMO;
      globalThis.Node = originalNode;
      globalThis.Element = originalElement;
    }
  });

  it("never resumes business-paused WAAPI animations across visible -> hidden -> visible cycles", () => {
    const businessPausedAnim = {
      playState: "paused" as AnimationPlayState,
      effect: { target: { isConnected: true } },
      pause: vi.fn(),
      play: vi.fn(),
    };
    const runningAnim = {
      playState: "running" as AnimationPlayState,
      effect: { target: { isConnected: true } },
      pause: vi.fn(function (this: { playState: AnimationPlayState }) {
        this.playState = "paused";
      }),
      play: vi.fn(function (this: { playState: AnimationPlayState }) {
        this.playState = "running";
      }),
    };

    let documentHidden = false;
    const docListeners = new Set<() => void>();
    const doc: WindowVisibilityDocument = {
      get hidden() {
        return documentHidden;
      },
      documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
      getAnimations: () => [businessPausedAnim, runningAnim] as unknown as Animation[],
      addEventListener: (_type, listener) => docListeners.add(listener),
      removeEventListener: (_type, listener) => docListeners.delete(listener),
    };
    const setHidden = (next: boolean) => {
      documentHidden = next;
      for (const listener of [...docListeners]) listener();
    };

    const dispose = installWindowVisibilityGate({ document: doc, window: undefined });

    setHidden(true);
    expect(businessPausedAnim.pause).not.toHaveBeenCalled();
    expect(runningAnim.pause).toHaveBeenCalledTimes(1);

    setHidden(false);
    expect(businessPausedAnim.play).not.toHaveBeenCalled();
    expect(businessPausedAnim.playState).toBe("paused");
    expect(runningAnim.play).toHaveBeenCalledTimes(1);
    expect(runningAnim.playState).toBe("running");

    dispose();
  });
});

describe("installWindowDragRecall", () => {
  it("skips installing the Electron drag recall observer inside the legacy Tauri shell", () => {
    let scheduled = 0;
    const doc = {
      documentElement: {
        dataset: { platform: "darwin" },
        hasAttribute: (name: string) => name === "data-tauri-shell",
      },
    } as unknown as Document;
    const dispose = installWindowDragRecall({
      document: doc,
      scheduleFrame: () => {
        scheduled += 1;
        return () => {};
      },
    });
    expect(scheduled).toBe(0);
    dispose();
  });

  it.each([
    ["__CODEXHOST_ELECTRON_SHELL__", { __CODEXHOST_ELECTRON_SHELL__: true }],
    ["legacy __CODEXHOST_NATIVE_SHELL__", { __CODEXHOST_NATIVE_SHELL__: true }],
  ])(
    "installs the drag recall observer inside the Electron CodexHost shell on macOS (%s)",
    (_label, defaultView) => {
      const originalMO = globalThis.MutationObserver;
      let scheduled = 0;
      let disconnected = false;
      globalThis.MutationObserver = class {
        observe() {}
        disconnect() {
          disconnected = true;
        }
      } as unknown as typeof MutationObserver;
      try {
        const doc = {
          defaultView,
          documentElement: {
            dataset: { platform: "darwin" },
            hasAttribute: (name: string) =>
              name === "data-codexhost-shell" || name === "data-tauri-shell",
          },
          body: {
            removeAttribute: () => {},
          },
          addEventListener: () => {},
          removeEventListener: () => {},
        } as unknown as Document;
        const dispose = installWindowDragRecall({
          document: doc,
          scheduleFrame: () => {
            scheduled += 1;
            return () => {};
          },
        });
        expect(scheduled).toBe(1);
        dispose();
        expect(disconnected).toBe(true);
      } finally {
        globalThis.MutationObserver = originalMO;
      }
    },
  );

  it("defers body recall pulses while pane resize drag is active and pulses once on settle", () => {
    const originalMO = globalThis.MutationObserver;
    const originalElement = globalThis.Element;
    let observerCallback: MutationCallback | null = null;
    class FakeElement {}
    globalThis.Element = FakeElement as unknown as typeof Element;
    globalThis.MutationObserver = class {
      constructor(cb: MutationCallback) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof MutationObserver;
    try {
      let dragging = true;
      let width = 260;
      const row = Object.assign(new FakeElement(), {
        getBoundingClientRect: () => ({ x: 0, y: 0, width, height: 42 }),
      }) as unknown as Element;
      const frame = Object.assign(new FakeElement(), {
        contains: (node: unknown) => node === row,
        closest: () => null,
      }) as unknown as Element;
      const ops: string[] = [];
      const queue: Array<() => void> = [];
      const doc = {
        hidden: false,
        defaultView: { __CODEXHOST_ELECTRON_SHELL__: true },
        documentElement: {
          dataset: { platform: "darwin" },
          hasAttribute: (name: string) => name === "data-codexhost-shell",
        },
        body: {
          setAttribute: (name: string) => ops.push(`set:${name}`),
          removeAttribute: (name: string) => ops.push(`remove:${name}`),
        },
        querySelector: (selector: string) =>
          selector.includes("data-dragging") ? (dragging ? frame : null) : null,
        querySelectorAll: () => [row],
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as Document;

      const dispose = installWindowDragRecall({
        document: doc,
        scheduleFrame: (fn) => {
          queue.push(fn);
          return () => {};
        },
        watchBox: () => () => {},
      });

      const flush = () => {
        const next = queue.shift();
        if (next) next();
      };

      // During active drag, no recall mark writes happen on body.
      flush();
      width = 340;
      observerCallback?.(
        [
          {
            type: "attributes",
            attributeName: "style",
            target: frame,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
          } as MutationRecord,
        ],
        {} as MutationObserver,
      );
      flush();
      expect(ops).toEqual([]);

      // When drag finishes, observer re-arms and pulses once after quiet settle frames.
      dragging = false;
      observerCallback?.(
        [
          {
            type: "attributes",
            attributeName: "data-dragging",
            target: frame,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
          } as MutationRecord,
        ],
        {} as MutationObserver,
      );
      for (let i = 0; i < 6 && queue.length > 0; i++) flush();
      expect(ops).toEqual(["set:data-window-drag-recall", "remove:data-window-drag-recall"]);
      dispose();
    } finally {
      globalThis.MutationObserver = originalMO;
      globalThis.Element = originalElement;
    }
  });
});
