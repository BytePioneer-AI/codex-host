import { describe, expect, it, vi } from "vitest";
import {
  SHELL_WINDOW_HIDDEN_EVENT,
  SUSTAINED_WINDOW_HIDDEN_DELAY_MS,
  SUSTAINED_WINDOW_HIDDEN_EVENT,
  WINDOW_HIDDEN_ATTRIBUTE,
  WINDOW_HIDDEN_GATE_STYLE_ID,
  collectDynamicEffectGateCss,
  installWindowVisibilityGate,
  onSustainedWindowHidden,
  type WindowVisibilityDocument,
  type WindowVisibilityStyleElement,
  type WindowVisibilityTarget,
} from "../src/window-visibility.ts";
import { installWindowDragRecall } from "../src/window-drag/recall.ts";

function createHarness(initial: { documentHidden?: boolean; shellHidden?: boolean } = {}) {
  const attributes = new Map<string, string>();
  const docListeners = new Set<() => void>();
  const winListeners = new Map<string, Set<(event: Event) => void>>();

  let documentHidden = initial.documentHidden ?? false;
  const doc: WindowVisibilityDocument = {
    get hidden() {
      return documentHidden;
    },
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
    setDocumentHidden: (next: boolean) => {
      documentHidden = next;
      for (const listener of [...docListeners]) listener();
    },
    emitShellHidden: (next: boolean, options?: { omitDetail?: boolean }) => {
      win.__codexhostWindowHidden = next;
      const event = options?.omitDetail
        ? ({ type: SHELL_WINDOW_HIDDEN_EVENT } as Event)
        : ({
            type: SHELL_WINDOW_HIDDEN_EVENT,
            detail: { hidden: next },
          } as unknown as Event);
      for (const listener of [...(winListeners.get(SHELL_WINDOW_HIDDEN_EVENT) ?? [])]) {
        listener(event);
      }
    },
    listenerCounts: () => ({
      document: docListeners.size,
      window: winListeners.get(SHELL_WINDOW_HIDDEN_EVENT)?.size ?? 0,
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
    expect(harness.listenerCounts()).toEqual({ document: 1, window: 1 });

    dispose();
    expect(harness.listenerCounts()).toEqual({ document: 0, window: 0 });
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
});
