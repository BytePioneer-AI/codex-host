// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLayoutTask, layoutMotionFor } from "@deepseek-ai/dsh-client-ui-primitives";
import { ConversationWidthControls } from "../src/client/skeleton/ConversationWidthControls.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WIDTH_PREF_KEY = "dsh.conversation.contentWidth";

function createPointerEvent(
  type: string,
  init: {
    pointerId?: number;
    button?: number;
    buttons?: number;
    clientX?: number;
    clientY?: number;
  } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    buttons: init.buttons ?? (type === "pointermove" || type === "pointerdown" ? 1 : 0),
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
  return event;
}

function installPointerCapture(element: HTMLElement): {
  readonly captured: Set<number>;
} {
  const captured = new Set<number>();
  element.setPointerCapture = (id: number) => {
    captured.add(id);
  };
  element.releasePointerCapture = (id: number) => {
    captured.delete(id);
  };
  element.hasPointerCapture = (id: number) => captured.has(id);
  return { captured };
}

describe("ConversationWidthControls", () => {
  let appEl: HTMLDivElement;
  let bodyEl: HTMLDivElement;
  let scrollEl: HTMLDivElement;
  let mountEl: HTMLDivElement;
  let root: Root;
  let originalRO: typeof ResizeObserver | undefined;
  let bodyOffsetWidthReads: number;
  let bodyWidthValue: number;

  beforeEach(() => {
    localStorage.clear();
    bodyOffsetWidthReads = 0;
    bodyWidthValue = 1200;

    originalRO = globalThis.ResizeObserver;
    class FakeResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

    appEl = document.createElement("div");
    appEl.setAttribute("data-cx-region", "app");
    bodyEl = document.createElement("div");
    bodyEl.setAttribute("data-conversation-content", "");
    Object.defineProperty(bodyEl, "offsetWidth", {
      get: () => {
        bodyOffsetWidthReads += 1;
        return bodyWidthValue;
      },
      configurable: true,
    });
    scrollEl = document.createElement("div");
    scrollEl.setAttribute("data-conversation-scroll", "");
    bodyEl.appendChild(scrollEl);
    mountEl = document.createElement("div");
    bodyEl.appendChild(mountEl);
    appEl.appendChild(bodyEl);
    document.body.appendChild(appEl);

    root = createRoot(mountEl);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    appEl.remove();
    localStorage.clear();
    if (originalRO !== undefined) {
      globalThis.ResizeObserver = originalRO;
    }
    vi.restoreAllMocks();
  });

  async function renderControls(phase: "active" | "hero" = "active"): Promise<HTMLDivElement> {
    await act(async () => {
      root.render(
        createElement(ConversationWidthControls, {
          container: bodyEl,
          phase,
        }),
      );
    });
    return bodyEl.querySelector<HTMLDivElement>('[data-width-handle="right"]')!;
  }

  it("updates width and pointer glow synchronously in pointermove without layout reads, toggles data-width-dragging, and commits rounded px", async () => {
    const handle = await renderControls();
    installPointerCapture(handle);

    const rectSpy = vi.spyOn(handle, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 500,
      left: 0,
      right: 10,
      width: 10,
      height: 400,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });
    Object.defineProperty(handle, "offsetHeight", { value: 400, configurable: true });

    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    let settledWidthAtFlush: string | null = null;
    const layoutTask = createLayoutTask(bodyEl, () => {
      settledWidthAtFlush = bodyEl.style.getPropertyValue("--dsh-chat-user-width");
    });

    // mousedown prevents default so grabbing the handle never blurs the editor.
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    handle.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    // pointerdown caches geometry once and signals active width dragging on the app root.
    handle.dispatchEvent(createPointerEvent("pointerdown", { clientX: 500, clientY: 220 }));
    await Promise.resolve();
    expect(appEl.hasAttribute("data-width-dragging")).toBe(true);
    expect(appEl.hasAttribute("data-dragging")).toBe(false);
    expect(layoutMotionFor(bodyEl).active).toBe(true);
    expect(layoutTask.deferIfMoving()).toBe(true);
    expect(rectSpy).toHaveBeenCalledTimes(1);

    // Zero layout reads and zero rAF scheduling during pointermove.
    bodyOffsetWidthReads = 0;
    const setPropertySpy = vi.spyOn(bodyEl.style, "setProperty");

    // Default width at 1200px column is 768px; +15.2px outward => +30.4px => rounds to 798px.
    handle.dispatchEvent(createPointerEvent("pointermove", { clientX: 515.2, clientY: 260.4 }));
    expect(rafSpy).not.toHaveBeenCalled();
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(bodyOffsetWidthReads).toBe(0);
    expect(bodyEl.style.getPropertyValue("--dsh-chat-user-width")).toBe("798px");
    expect(handle.style.getPropertyValue("--dsh-width-handle-pointer-y")).toBe("160px");

    // Sub-pixel move that resolves to the same integer px skips redundant style writes.
    setPropertySpy.mockClear();
    handle.dispatchEvent(createPointerEvent("pointermove", { clientX: 515.1, clientY: 260.2 }));
    expect(setPropertySpy).not.toHaveBeenCalled();

    // Deferred measurements must see the committed width.
    handle.dispatchEvent(createPointerEvent("pointerup", { clientX: 515.2, clientY: 260.4 }));
    await Promise.resolve();
    expect(appEl.hasAttribute("data-width-dragging")).toBe(false);
    expect(layoutMotionFor(bodyEl).active).toBe(false);
    expect(localStorage.getItem(WIDTH_PREF_KEY)).toBe("798");
    expect(settledWidthAtFlush).toBe("798px");

    layoutTask.dispose();
  });

  it("preserves a wider localStorage preference on press-without-move and restores saved width on cancel", async () => {
    // Saved preference (1100) is wider than the current column clamp (1200 - 176 = 1024).
    localStorage.setItem(WIDTH_PREF_KEY, "1100");
    const handle = await renderControls();
    installPointerCapture(handle);

    // Press and release without moving: must NOT overwrite the wider stored preference.
    handle.dispatchEvent(createPointerEvent("pointerdown", { clientX: 400, clientY: 200 }));
    handle.dispatchEvent(createPointerEvent("pointerup", { clientX: 400, clientY: 200 }));
    expect(localStorage.getItem(WIDTH_PREF_KEY)).toBe("1100");
    expect(appEl.hasAttribute("data-width-dragging")).toBe(false);

    // Drag and cancel: must restore saved width before clearing data-width-dragging.
    let widthWhenDeferrerFlushed: string | null = null;
    const layoutTask = createLayoutTask(bodyEl, () => {
      widthWhenDeferrerFlushed = bodyEl.style.getPropertyValue("--dsh-chat-user-width");
    });

    handle.dispatchEvent(createPointerEvent("pointerdown", { clientX: 400, clientY: 200 }));
    await Promise.resolve();
    expect(layoutTask.deferIfMoving()).toBe(true);
    handle.dispatchEvent(createPointerEvent("pointermove", { clientX: 300, clientY: 250 }));
    expect(bodyEl.style.getPropertyValue("--dsh-chat-user-width")).toBe("824px");

    handle.dispatchEvent(createPointerEvent("pointercancel", { clientX: 300, clientY: 250 }));
    await Promise.resolve();
    expect(localStorage.getItem(WIDTH_PREF_KEY)).toBe("1100");
    expect(bodyEl.style.getPropertyValue("--dsh-chat-user-width")).toBe("1024px");
    expect(widthWhenDeferrerFlushed).toBe("1024px");
    expect(appEl.hasAttribute("data-width-dragging")).toBe(false);

    layoutTask.dispose();
  });

  it("keeps forwarding wheel events while dragging and cleans up data-width-dragging on unmount", async () => {
    const handle = await renderControls();
    installPointerCapture(handle);

    let scrollTop = 200;
    Object.defineProperty(scrollEl, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
      configurable: true,
    });

    handle.dispatchEvent(createPointerEvent("pointerdown", { clientX: 400, clientY: 200 }));
    expect(appEl.hasAttribute("data-width-dragging")).toBe(true);

    // Wheel over the handle during drag still scrolls the transcript scrollport.
    handle.dispatchEvent(new WheelEvent("wheel", { deltaY: 60, bubbles: true, cancelable: true }));
    expect(scrollTop).toBe(260);

    // Unmounting mid-drag releases data-width-dragging cleanly.
    await act(async () => {
      root.unmount();
    });
    expect(appEl.hasAttribute("data-width-dragging")).toBe(false);
    expect(layoutMotionFor(appEl).active).toBe(false);
  });

  it.each(["lostpointercapture", "pointermove"])(
    "cancels on %s without a pressed button",
    async (type) => {
      const handle = await renderControls();
      installPointerCapture(handle);
      handle.dispatchEvent(createPointerEvent("pointerdown"));
      expect(layoutMotionFor(appEl).active).toBe(true);
      handle.dispatchEvent(createPointerEvent(type, { buttons: 0, clientX: 40 }));
      expect(appEl.hasAttribute("data-width-dragging")).toBe(false);
      expect(layoutMotionFor(appEl).active).toBe(false);
      expect(localStorage.getItem(WIDTH_PREF_KEY)).toBeNull();
    },
  );

  it("restores --dsh-chat-user-width on a pure vertical move after external overwrite", async () => {
    const handle = await renderControls();
    installPointerCapture(handle);

    handle.dispatchEvent(createPointerEvent("pointerdown", { clientX: 500, clientY: 220 }));
    handle.dispatchEvent(createPointerEvent("pointermove", { clientX: 515, clientY: 240 }));
    expect(bodyEl.style.getPropertyValue("--dsh-chat-user-width")).toBe("798px");

    // Simulate a sidebar animation rewriting the inline variable mid-drag.
    bodyEl.style.setProperty("--dsh-chat-user-width", "720px");
    handle.dispatchEvent(createPointerEvent("pointermove", { clientX: 515, clientY: 280 }));
    expect(bodyEl.style.getPropertyValue("--dsh-chat-user-width")).toBe("798px");

    handle.dispatchEvent(createPointerEvent("pointercancel", { clientX: 515, clientY: 280 }));
    expect(appEl.hasAttribute("data-width-dragging")).toBe(false);
  });

  it("clamps committed preference against current body.offsetWidth on pointerup", async () => {
    const handle = await renderControls();
    installPointerCapture(handle);

    handle.dispatchEvent(createPointerEvent("pointerdown", { clientX: 500, clientY: 220 }));
    // Drag outward +100px => +200px from 768px => 968px (fits within 1200 - 176 = 1024).
    handle.dispatchEvent(createPointerEvent("pointermove", { clientX: 600, clientY: 220 }));
    expect(bodyEl.style.getPropertyValue("--dsh-chat-user-width")).toBe("968px");

    // Container shrinks before release: max becomes 1000 - 176 = 824.
    bodyWidthValue = 1000;
    handle.dispatchEvent(createPointerEvent("pointerup", { clientX: 600, clientY: 220 }));
    expect(localStorage.getItem(WIDTH_PREF_KEY)).toBe("824");
    expect(bodyEl.style.getPropertyValue("--dsh-chat-user-width")).toBe("824px");
    expect(appEl.hasAttribute("data-width-dragging")).toBe(false);
  });

  it("does not strand data-width-dragging when localStorage throws during start, commit, or end", async () => {
    const handle = await renderControls();
    installPointerCapture(handle);

    const storageProto = Object.getPrototypeOf(localStorage) as Storage;
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => {
      event.preventDefault();
      errors.push(event.error);
    };
    window.addEventListener("error", onError);
    try {
      // Throw when reading preference on start: data-width-dragging must not be set.
      vi.spyOn(storageProto, "getItem").mockImplementationOnce(() => {
        throw new Error("read failed");
      });
      handle.dispatchEvent(createPointerEvent("pointerdown", { clientX: 500, clientY: 220 }));
      expect(errors).toHaveLength(1);
      expect(layoutMotionFor(appEl).active).toBe(false);
      expect(appEl.hasAttribute("data-width-dragging")).toBe(false);

      // Start cleanly, then throw when committing preference on pointerup.
      handle.dispatchEvent(createPointerEvent("pointerdown", { clientX: 500, clientY: 220 }));
      expect(appEl.hasAttribute("data-width-dragging")).toBe(true);
      handle.dispatchEvent(createPointerEvent("pointermove", { clientX: 520, clientY: 220 }));
      vi.spyOn(storageProto, "setItem").mockImplementationOnce(() => {
        throw new Error("quota exceeded");
      });
      handle.dispatchEvent(createPointerEvent("pointerup", { clientX: 520, clientY: 220 }));
      expect(errors).toHaveLength(2);
      expect(layoutMotionFor(appEl).active).toBe(false);
      expect(appEl.hasAttribute("data-width-dragging")).toBe(false);

      // Start cleanly, then throw when reading preference inside publishWidths during onEnd.
      handle.dispatchEvent(createPointerEvent("pointerdown", { clientX: 500, clientY: 220 }));
      expect(appEl.hasAttribute("data-width-dragging")).toBe(true);
      vi.spyOn(storageProto, "getItem").mockImplementationOnce(() => {
        throw new Error("read failed on end");
      });
      handle.dispatchEvent(createPointerEvent("pointercancel", { clientX: 500, clientY: 220 }));
      expect(errors).toHaveLength(3);
      expect(layoutMotionFor(appEl).active).toBe(false);
      expect(appEl.hasAttribute("data-width-dragging")).toBe(false);
    } finally {
      window.removeEventListener("error", onError);
    }
  });
});
