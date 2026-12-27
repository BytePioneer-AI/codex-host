// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getNativeHeaderChromeBridge,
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
  };
  return {
    bridge,
    states,
    emitAction: (id: NativeHeaderChromeActionId) => {
      for (const listener of listeners) listener({ id });
    },
    listenerCount: () => listeners.size,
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
});
