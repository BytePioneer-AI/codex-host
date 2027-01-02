// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getNativeHeaderChromeBridge,
  NATIVE_HEADER_CHROME_RESYNC_EVENT,
  startNativeHeaderChromeBridge,
  type NativeHeaderChromeActionId,
  type NativeHeaderChromeBridge,
  type NativeHeaderChromeState,
} from "../src/client/native-header-chrome.ts";

function mockRect(el: Element, width = 36, height = 36, x = 16, y = 12): void {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      x,
      y,
      left: x,
      top: y,
      right: x + width,
      bottom: y + height,
      width,
      height,
      toJSON: () => ({}),
    }),
  });
}

function createPanelInfo(initial: string | null = null) {
  let activePanelId = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => ({ activePanelId }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: string | null) {
      activePanelId = next;
      for (const listener of listeners) listener();
    },
  };
}

function createFakeBridge() {
  const states: NativeHeaderChromeState[] = [];
  const listeners = new Set<(action: { readonly id: NativeHeaderChromeActionId }) => void>();
  const transitionListeners = new Set<(state: { readonly suspended: boolean }) => void>();
  const bridge: NativeHeaderChromeBridge = {
    version: 1,
    platform: "ios",
    hideSafe: true,
    update: (state) => {
      states.push(state);
    },
    onAction: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onTransitionState: (listener) => {
      transitionListeners.add(listener);
      return () => {
        transitionListeners.delete(listener);
      };
    },
  };
  return {
    bridge,
    states,
    emitAction: (id: NativeHeaderChromeActionId) => {
      for (const listener of listeners) listener({ id });
    },
    emitTransition: (suspended: boolean) => {
      for (const listener of transitionListeners) listener({ suspended });
    },
    listenerCount: () => listeners.size,
    transitionListenerCount: () => transitionListeners.size,
  };
}

function mountPhoneHeader() {
  document.body.innerHTML = `
    <div data-phone>
      <div data-phone-stage>
        <div data-shell-leading>
          <button type="button" aria-label="Open sidebar"></button>
        </div>
        <div data-conversation-header>
          <div data-conversation-header-corner>
            <button type="button" data-phone-new-session aria-label="New session"></button>
          </div>
        </div>
      </div>
    </div>
  `;
  const leadingBtn = document.querySelector<HTMLButtonElement>("[data-shell-leading] button")!;
  const corner = document.querySelector<HTMLElement>("[data-conversation-header-corner]")!;
  const newSessionBtn = document.querySelector<HTMLButtonElement>("[data-phone-new-session]")!;
  mockRect(leadingBtn, 36, 36, 16, 12);
  mockRect(corner, 44, 36, 330, 12);
  mockRect(newSessionBtn, 36, 36, 334, 12);
  return { leadingBtn, newSessionBtn };
}

afterEach(() => {
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("data-native-header-chrome");
  delete (window as { __codexhostNativeHeaderChrome?: unknown }).__codexhostNativeHeaderChrome;
  vi.restoreAllMocks();
});

describe("native-header-chrome", () => {
  it("stays a no-op when no valid iOS v1 bridge is injected", () => {
    mountPhoneHeader();
    const panelInfo = createPanelInfo(null);

    expect(getNativeHeaderChromeBridge(window)).toBeUndefined();
    const dispose = startNativeHeaderChromeBridge({ panelInfo, targetWindow: window });

    expect(document.documentElement.hasAttribute("data-native-header-chrome")).toBe(false);
    dispose();
  });

  it("clears the active takeover attribute while a panel covers the conversation", () => {
    let pending: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      pending = cb;
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      pending = undefined;
    });
    const flushRaf = () => {
      const cb = pending;
      pending = undefined;
      cb?.(0);
    };

    mountPhoneHeader();
    const panelInfo = createPanelInfo(null);
    const fake = createFakeBridge();

    const dispose = startNativeHeaderChromeBridge({
      panelInfo,
      targetWindow: window,
      bridge: fake.bridge,
    });

    expect(document.documentElement.getAttribute("data-native-header-chrome")).toBe("active");
    expect(fake.states.at(-1)?.visible).toBe(true);

    panelInfo.set("codexhost-roles");
    flushRaf();
    expect(document.documentElement.hasAttribute("data-native-header-chrome")).toBe(false);
    expect(fake.states.at(-1)?.visible).toBe(false);

    panelInfo.set(null);
    flushRaf();
    expect(document.documentElement.getAttribute("data-native-header-chrome")).toBe("active");
    expect(fake.states.at(-1)?.visible).toBe(true);

    dispose();
    expect(document.documentElement.hasAttribute("data-native-header-chrome")).toBe(false);
    expect(fake.states.at(-1)?.visible).toBe(false);
    expect(fake.listenerCount()).toBe(0);
  });

  it("re-measures for covering layers but not for chat churn under the phone root", async () => {
    let pending: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      pending = cb;
      return 1;
    });
    const settle = async () => {
      await Promise.resolve();
      const cb = pending;
      pending = undefined;
      cb?.(0);
    };

    const { leadingBtn } = mountPhoneHeader();
    const measure = vi.spyOn(leadingBtn, "getBoundingClientRect");
    const stage = document.querySelector("[data-phone-stage]")!;
    const chat = document.createElement("div");
    stage.appendChild(chat);
    const fake = createFakeBridge();
    const dispose = startNativeHeaderChromeBridge({
      panelInfo: createPanelInfo(null),
      targetWindow: window,
      bridge: fake.bridge,
    });
    await settle();
    measure.mockClear();

    const row = document.createElement("p");
    row.textContent = "streamed token";
    chat.appendChild(row);
    row.className = "streaming";
    row.setAttribute("aria-label", "Copy");
    await settle();
    expect(measure).not.toHaveBeenCalled();

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    mockRect(dialog, 300, 200, 40, 120);
    document.body.appendChild(dialog);
    await settle();
    expect(fake.states.at(-1)?.visible).toBe(false);

    dispose();
  });

  it("rechecks foreground blockers before dispatching native actions", () => {
    const { leadingBtn, newSessionBtn } = mountPhoneHeader();
    const onLeading = vi.fn();
    const onNewSession = vi.fn();
    leadingBtn.addEventListener("click", onLeading);
    newSessionBtn.addEventListener("click", onNewSession);

    const panelInfo = createPanelInfo(null);
    const fake = createFakeBridge();

    const dispose = startNativeHeaderChromeBridge({
      panelInfo,
      targetWindow: window,
      bridge: fake.bridge,
    });

    // Normal foreground: actions click the underlying buttons.
    fake.emitAction("toggleLeftSidebar");
    fake.emitAction("newSession");
    expect(onLeading).toHaveBeenCalledTimes(1);
    expect(onNewSession).toHaveBeenCalledTimes(1);

    // Late action arriving after a modal dialog opens is ignored.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    mockRect(dialog, 300, 200, 40, 120);
    document.body.appendChild(dialog);

    fake.emitAction("toggleLeftSidebar");
    fake.emitAction("newSession");
    expect(onLeading).toHaveBeenCalledTimes(1);
    expect(onNewSession).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("does not trigger layout reads on per-frame stage/drawer transform mutations during phone swipe", async () => {
    let pending: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      pending = cb;
      return 1;
    });
    const settle = async () => {
      await Promise.resolve();
      const cb = pending;
      pending = undefined;
      cb?.(0);
    };

    const { leadingBtn } = mountPhoneHeader();
    const corner = document.querySelector<HTMLElement>("[data-conversation-header-corner]")!;
    const stage = document.querySelector<HTMLElement>("[data-phone-stage]")!;
    const drawer = document.createElement("div");
    drawer.setAttribute("data-phone-drawer", "");
    document.querySelector("[data-phone]")!.prepend(drawer);

    const leadingMeasure = vi.spyOn(leadingBtn, "getBoundingClientRect");
    const cornerMeasure = vi.spyOn(corner, "getBoundingClientRect");
    const fake = createFakeBridge();
    const dispose = startNativeHeaderChromeBridge({
      panelInfo: createPanelInfo(null),
      targetWindow: window,
      bridge: fake.bridge,
    });
    await settle();
    expect(fake.states.at(-1)?.visible).toBe(true);

    // Entering stage-active hides native chrome once without reading header geometry.
    leadingMeasure.mockClear();
    cornerMeasure.mockClear();
    stage.setAttribute("data-phone-stage-active", "left");
    drawer.style.visibility = "visible";
    await settle();
    expect(fake.states.at(-1)?.visible).toBe(false);
    expect(leadingMeasure).not.toHaveBeenCalled();
    expect(cornerMeasure).not.toHaveBeenCalled();

    // Per-frame transform writes while dragging must not schedule sync or read layout.
    for (let px = 10; px <= 200; px += 20) {
      stage.style.transform = `translate3d(${px}px, 0, 0) scale(0.97)`;
      drawer.style.transform = `translate3d(${-40 + px * 0.2}px, 0, 0)`;
      await settle();
    }
    expect(leadingMeasure).not.toHaveBeenCalled();
    expect(cornerMeasure).not.toHaveBeenCalled();

    dispose();
  });

  it("hides immediately across 640px (phone -> non-phone), clears resize targets, and re-measures when folding back to phone", async () => {
    let pending: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      pending = cb;
      return 1;
    });
    const settle = async () => {
      await Promise.resolve();
      const cb = pending;
      pending = undefined;
      cb?.(0);
    };

    const resizeObservers: Array<{
      callback: ResizeObserverCallback;
      targets: Set<Element>;
    }> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class MockResizeObserver {
        private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
        constructor(callback: ResizeObserverCallback) {
          this.record = { callback, targets: new Set() };
          resizeObservers.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );

    try {
      const { leadingBtn } = mountPhoneHeader();
      const frame = document.querySelector<HTMLElement>("[data-phone]")!;
      const stage = document.querySelector<HTMLElement>("[data-phone-stage]")!;
      const leadingSeat = document.querySelector<HTMLElement>("[data-shell-leading]")!;
      const corner = document.querySelector<HTMLElement>("[data-conversation-header-corner]")!;
      const newSessionBtn = document.querySelector<HTMLButtonElement>("[data-phone-new-session]")!;

      // Initial phone layout (466px).
      mockRect(leadingBtn, 36, 36, 16, 12);
      mockRect(corner, 44, 36, 406, 12);
      mockRect(newSessionBtn, 36, 36, 410, 12);

      const fake = createFakeBridge();
      const dispose = startNativeHeaderChromeBridge({
        panelInfo: createPanelInfo(null),
        targetWindow: window,
        bridge: fake.bridge,
      });

      expect(document.documentElement.getAttribute("data-native-header-chrome")).toBe("active");
      expect(fake.states.at(-1)).toMatchObject({
        visible: true,
        leading: { rect: { x: 16, y: 12, width: 36, height: 36 } },
        trailing: { rect: { x: 406, y: 12, width: 44, height: 36 } },
      });
      expect(resizeObservers[0]?.targets.size).toBeGreaterThan(0);

      // Unfold past 640px (466 -> 890): [data-phone] removed, leading seat unmounted.
      frame.removeAttribute("data-phone");
      leadingSeat.remove();
      window.dispatchEvent(new Event("resize"));
      await settle();

      expect(document.documentElement.hasAttribute("data-native-header-chrome")).toBe(false);
      expect(fake.states.at(-1)).toEqual({
        visible: false,
        leading: null,
        trailing: null,
      });
      expect(resizeObservers[0]?.targets.size).toBe(0);

      // Fold back to 626px portrait (< 640px): start with 0x0 pre-layout rects, then settle via ResizeObserver.
      const nextLeadingSeat = document.createElement("div");
      nextLeadingSeat.setAttribute("data-shell-leading", "");
      const nextLeadingBtn = document.createElement("button");
      nextLeadingBtn.type = "button";
      nextLeadingBtn.setAttribute("aria-label", "Open sidebar");
      nextLeadingSeat.appendChild(nextLeadingBtn);
      stage.prepend(nextLeadingSeat);

      mockRect(nextLeadingBtn, 0, 0, 0, 0);
      mockRect(corner, 0, 0, 0, 0);
      mockRect(newSessionBtn, 0, 0, 0, 0);

      frame.setAttribute("data-phone", "");
      window.dispatchEvent(new Event("resize"));
      await settle();

      expect(fake.states.at(-1)?.visible).toBe(false);
      expect(resizeObservers[0]?.targets.has(nextLeadingSeat)).toBe(true);
      expect(resizeObservers[0]?.targets.has(corner)).toBe(true);

      // Layout finishes at 626px width: ResizeObserver fires and publishes fresh coordinates.
      mockRect(nextLeadingBtn, 36, 36, 16, 12);
      mockRect(corner, 44, 36, 566, 12);
      mockRect(newSessionBtn, 36, 36, 570, 12);
      resizeObservers[0]?.callback([], {} as ResizeObserver);
      await settle();

      expect(document.documentElement.getAttribute("data-native-header-chrome")).toBe("active");
      expect(fake.states.at(-1)).toMatchObject({
        visible: true,
        leading: { rect: { x: 16, y: 12, width: 36, height: 36 } },
        trailing: { rect: { x: 566, y: 12, width: 44, height: 36 } },
      });

      const onLeadingClick = vi.fn();
      nextLeadingBtn.addEventListener("click", onLeadingClick);
      fake.emitAction("toggleLeftSidebar");
      expect(onLeadingClick).toHaveBeenCalledTimes(1);

      dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("updates emitted rects across phone-to-phone width changes (360 -> 466 -> 626)", async () => {
    let pending: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      pending = cb;
      return 1;
    });
    const settle = async () => {
      await Promise.resolve();
      const cb = pending;
      pending = undefined;
      cb?.(0);
    };

    const { leadingBtn, newSessionBtn } = mountPhoneHeader();
    const corner = document.querySelector<HTMLElement>("[data-conversation-header-corner]")!;

    mockRect(leadingBtn, 36, 36, 12, 12);
    mockRect(corner, 44, 36, 304, 12);
    mockRect(newSessionBtn, 36, 36, 308, 12);

    const fake = createFakeBridge();
    const dispose = startNativeHeaderChromeBridge({
      panelInfo: createPanelInfo(null),
      targetWindow: window,
      bridge: fake.bridge,
    });

    expect(fake.states.at(-1)?.trailing?.rect.x).toBe(304);

    // 360 -> 466
    mockRect(leadingBtn, 36, 36, 16, 12);
    mockRect(corner, 44, 36, 406, 12);
    mockRect(newSessionBtn, 36, 36, 410, 12);
    window.dispatchEvent(new Event("resize"));
    await settle();
    expect(fake.states.at(-1)).toMatchObject({
      visible: true,
      leading: { rect: { x: 16 } },
      trailing: { rect: { x: 406 } },
    });

    // 466 -> 626
    mockRect(corner, 44, 36, 566, 12);
    mockRect(newSessionBtn, 36, 36, 570, 12);
    window.dispatchEvent(new Event("resize"));
    await settle();
    expect(fake.states.at(-1)).toMatchObject({
      visible: true,
      leading: { rect: { x: 16 } },
      trailing: { rect: { x: 566 } },
    });

    dispose();
  });

  it("releases html takeover during iOS transition suspension and forces re-emission on resume even with identical rects", async () => {
    let pending: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      pending = cb;
      return 1;
    });
    const settle = async () => {
      await Promise.resolve();
      const cb = pending;
      pending = undefined;
      cb?.(0);
    };

    mountPhoneHeader();
    const fake = createFakeBridge();
    const dispose = startNativeHeaderChromeBridge({
      panelInfo: createPanelInfo(null),
      targetWindow: window,
      bridge: fake.bridge,
    });

    expect(document.documentElement.getAttribute("data-native-header-chrome")).toBe("active");
    expect(fake.states).toHaveLength(1);
    expect(fake.transitionListenerCount()).toBe(1);

    // Native suspends during fold/rotation: Web control immediately becomes interactive again.
    fake.emitTransition(true);
    expect(document.documentElement.hasAttribute("data-native-header-chrome")).toBe(false);

    // Any intermediate sync while suspended must not re-hide the Web fallback control.
    window.dispatchEvent(new Event("resize"));
    await settle();
    expect(document.documentElement.hasAttribute("data-native-header-chrome")).toBe(false);

    // Transition completes with identical rects (e.g. 180-degree flip): Web forces bridge.update().
    fake.emitTransition(false);
    await settle();
    expect(document.documentElement.getAttribute("data-native-header-chrome")).toBe("active");
    expect(fake.states).toHaveLength(2);
    expect(fake.states.at(-1)?.visible).toBe(true);

    // Explicit resync event and synthetic resize also bypass lastSerialized deduplication.
    window.dispatchEvent(new Event(NATIVE_HEADER_CHROME_RESYNC_EVENT));
    await settle();
    expect(fake.states).toHaveLength(3);

    window.dispatchEvent(new Event("orientationchange"));
    await settle();
    expect(fake.states).toHaveLength(4);

    dispose();
    expect(fake.transitionListenerCount()).toBe(0);
  });

  it("disconnects MutationObserver and ResizeObserver while covered by a panel and resumes immediately when uncovered", async () => {
    let pending: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      pending = cb;
      return 1;
    });
    const settle = async () => {
      await Promise.resolve();
      const cb = pending;
      pending = undefined;
      cb?.(0);
    };

    const resizeObservers: Array<{ targets: Set<Element> }> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class MockResizeObserver {
        private readonly record = { targets: new Set<Element>() };
        constructor() {
          resizeObservers.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );

    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, "disconnect");

    try {
      const { leadingBtn } = mountPhoneHeader();
      const measureSpy = vi.spyOn(leadingBtn, "getBoundingClientRect");
      const panelInfo = createPanelInfo(null);
      const fake = createFakeBridge();

      const dispose = startNativeHeaderChromeBridge({
        panelInfo,
        targetWindow: window,
        bridge: fake.bridge,
      });

      expect(observeSpy).toHaveBeenCalledTimes(1);
      expect(resizeObservers[0]?.targets.size).toBeGreaterThan(0);
      expect(fake.states.at(-1)?.visible).toBe(true);

      // Opening artifacts panel immediately disconnects MutationObserver and clears ResizeObserver targets.
      disconnectSpy.mockClear();
      measureSpy.mockClear();
      const stateCountBeforeCover = fake.states.length;

      panelInfo.set("codexhost-artifacts");
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(resizeObservers[0]?.targets.size).toBe(0);

      await settle();
      expect(fake.states).toHaveLength(stateCountBeforeCover + 1);
      expect(fake.states.at(-1)?.visible).toBe(false);
      expect(measureSpy).not.toHaveBeenCalled();

      // DOM mutations while covered must not schedule sync or invoke bridge.update.
      const card = document.createElement("div");
      card.setAttribute("role", "dialog");
      document.body.appendChild(card);
      await Promise.resolve();
      await Promise.resolve();
      expect(pending).toBeUndefined();
      expect(fake.states).toHaveLength(stateCountBeforeCover + 1);
      expect(measureSpy).not.toHaveBeenCalled();
      card.remove();

      // Closing the panel immediately re-attaches MutationObserver and restores native chrome on next frame.
      observeSpy.mockClear();
      panelInfo.set(null);
      expect(observeSpy).toHaveBeenCalledTimes(1);
      await settle();
      expect(document.documentElement.getAttribute("data-native-header-chrome")).toBe("active");
      expect(fake.states.at(-1)?.visible).toBe(true);
      expect(resizeObservers[0]?.targets.size).toBeGreaterThan(0);

      dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
