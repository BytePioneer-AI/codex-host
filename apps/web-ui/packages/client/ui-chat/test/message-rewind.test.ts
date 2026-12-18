import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChatViewSlotProps,
  MessageRewindReceipt,
  MessageRewindTarget,
} from "../src/client/contract/slots.ts";
import {
  computeAnchoredPosition,
  MessageRewindControl,
  MessageRewindErrorBanner,
  useMessageRewind,
} from "../src/client/chat/MessageRewindControl.tsx";
import { en } from "../src/client/locale.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = ((key: keyof typeof en, params?: Record<string, string | number>) => {
  let template: string = en[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      template = template.replaceAll(`{${k}}`, String(v));
    }
  }
  return template;
}) as ChatViewSlotProps["t"];

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
  });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    PointerEvent: globalThis.PointerEvent,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    PointerEvent: dom.window.PointerEvent ?? dom.window.MouseEvent,
  });
  return {
    dom,
    restore() {
      Object.assign(globalThis, previous);
      dom.window.close();
    },
  };
}

let activeCleanup: (() => void) | undefined;
afterEach(() => {
  activeCleanup?.();
  activeCleanup = undefined;
});

function RewindTestHarness({
  sessionId,
  rewindMessage,
  restoreRewoundPrompt,
  targets,
  seq,
  queued = false,
}: {
  sessionId: string;
  rewindMessage: (seq: number) => Promise<MessageRewindReceipt>;
  restoreRewoundPrompt: (input: { readonly text: string; readonly rpcId?: string }) => void;
  targets: readonly MessageRewindTarget[];
  seq: number;
  queued?: boolean;
}) {
  const controller = useMessageRewind({
    sessionId,
    rewindMessage,
    restoreRewoundPrompt,
    targets,
    unavailable: false,
    hasQueuedMessages: queued,
    hasActiveEdit: false,
  });
  return createElement(
    "div",
    null,
    createElement(MessageRewindControl, {
      seq,
      fallbackText: "Fallback",
      rewind: controller,
      t,
    }),
    createElement(MessageRewindErrorBanner, { rewind: controller, t }),
  );
}

describe("computeAnchoredPosition", () => {
  it("anchors directly above and right-aligned to the rewind icon so Confirm sits near the cursor", () => {
    const trigger = {
      top: 420,
      bottom: 448,
      left: 760,
      right: 788,
      width: 28,
      height: 28,
    } as DOMRect;
    const pos = computeAnchoredPosition(
      trigger,
      { width: 292, height: 130 },
      { width: 1280, height: 800 },
    );
    expect(pos.top).toBe(420 - 6 - 130);
    expect(pos.left).toBe(788 - 292);
  });

  it("flips below the button when near the top edge and clamps inside a 390px narrow viewport", () => {
    const trigger = { top: 30, bottom: 58, left: 20, right: 48, width: 28, height: 28 } as DOMRect;
    const pos = computeAnchoredPosition(
      trigger,
      { width: 292, height: 130 },
      { width: 390, height: 844 },
    );
    expect(pos.top).toBe(58 + 6);
    expect(pos.left).toBe(10);
  });
});

describe("MessageRewindControl & useMessageRewind", () => {
  it("opens anchored confirmation popover on any turn (including active), auto-focuses confirm, and restores text on success", async () => {
    const env = installDom();
    const rootEl = document.getElementById("root")!;
    const root = createRoot(rootEl);
    activeCleanup = () => {
      act(() => root.unmount());
      env.restore();
    };

    const rewindMessage = vi.fn(async (): Promise<MessageRewindReceipt> => ({
      status: "rewound",
      text: "Original prompt to edit",
      rpcId: "req-42",
      interrupted: true,
      turnsRemoved: 2,
    }));
    const restoreRewoundPrompt = vi.fn();
    const targets: readonly MessageRewindTarget[] = [{ seq: 10, turnsToDrop: 2, active: true }];

    await act(async () => {
      root.render(
        createElement(RewindTestHarness, {
          sessionId: "sess-1",
          rewindMessage,
          restoreRewoundPrompt,
          targets,
          seq: 10,
        }),
      );
    });

    const button = document.querySelector<HTMLButtonElement>("[data-action-rewind]");
    expect(button).not.toBeNull();
    expect(button?.getAttribute("aria-disabled")).toBeNull();

    await act(async () => {
      button!.click();
    });

    const popover = document.querySelector<HTMLElement>("[data-message-rewind-popover]");
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("Stop reply and rewind here?");
    expect(popover?.textContent).toContain("2 turns");
    expect(popover?.textContent).toContain("files are not reverted");

    const confirmBtn = document.querySelector<HTMLButtonElement>("[data-message-rewind-confirm]");
    expect(confirmBtn).not.toBeNull();
    expect(document.activeElement).toBe(confirmBtn);

    await act(async () => {
      confirmBtn!.click();
    });

    expect(rewindMessage).toHaveBeenCalledWith(10);
    expect(restoreRewoundPrompt).toHaveBeenCalledWith({
      text: "Original prompt to edit",
      rpcId: "req-42",
    });
    expect(document.querySelector("[data-message-rewind-popover]")).toBeNull();
  });

  it("closes on Escape, shows inline error alert on rejection, disables when queued, and ignores stale cross-session replies", async () => {
    const env = installDom();
    const rootEl = document.getElementById("root")!;
    const root = createRoot(rootEl);
    activeCleanup = () => {
      act(() => root.unmount());
      env.restore();
    };

    let resolveInFlight: ((r: MessageRewindReceipt) => void) | undefined;
    let mode: "reject" | "hang" = "reject";
    const rewindMessage = vi.fn(async (): Promise<MessageRewindReceipt> => {
      if (mode === "reject") {
        return { status: "rejected", message: "Clear pending queued messages before rewinding." };
      }
      return new Promise<MessageRewindReceipt>((resolve) => {
        resolveInFlight = resolve;
      });
    });
    const restoreRewoundPrompt = vi.fn();
    const targets: readonly MessageRewindTarget[] = [{ seq: 5, turnsToDrop: 1, active: false }];

    await act(async () => {
      root.render(
        createElement(RewindTestHarness, {
          sessionId: "sess-a",
          rewindMessage,
          restoreRewoundPrompt,
          targets,
          seq: 5,
          queued: true,
        }),
      );
    });
    const disabledBtn = document.querySelector<HTMLButtonElement>("[data-action-rewind]");
    expect(disabledBtn?.getAttribute("aria-disabled")).toBe("true");

    await act(async () => {
      root.render(
        createElement(RewindTestHarness, {
          sessionId: "sess-a",
          rewindMessage,
          restoreRewoundPrompt,
          targets,
          seq: 5,
          queued: false,
        }),
      );
    });
    const btn = document.querySelector<HTMLButtonElement>("[data-action-rewind]")!;
    await act(async () => {
      btn.click();
    });
    expect(document.querySelector("[data-message-rewind-popover]")).not.toBeNull();

    // Escape closes popover cleanly.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector("[data-message-rewind-popover]")).toBeNull();

    // Rejection stays open and renders alert without calling restoreRewoundPrompt.
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-message-rewind-confirm]")!.click();
    });
    const alert = document.querySelector("[role='alert']");
    expect(alert?.textContent).toContain("Clear pending queued messages");
    expect(restoreRewoundPrompt).not.toHaveBeenCalled();

    // Switch session mid-flight: late reply must NEVER pollute the newly active session's composer.
    mode = "hang";
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-message-rewind-confirm]")!.click();
    });
    await act(async () => {
      root.render(
        createElement(RewindTestHarness, {
          sessionId: "sess-b",
          rewindMessage,
          restoreRewoundPrompt,
          targets,
          seq: 5,
          queued: false,
        }),
      );
    });
    await act(async () => {
      resolveInFlight?.({ status: "rewound", text: "Stale session text" });
      await Promise.resolve();
    });
    expect(restoreRewoundPrompt).not.toHaveBeenCalled();
  });

  it("keeps confirmation popover open while auto-scrolling keeps trigger visible, and preserves session error after reconcile replaces target seq", async () => {
    const env = installDom();
    const rootEl = document.getElementById("root")!;
    const root = createRoot(rootEl);
    activeCleanup = () => {
      act(() => root.unmount());
      env.restore();
    };

    const rewindMessage = vi.fn(async (): Promise<MessageRewindReceipt> => ({
      status: "unconfirmed",
      message: "Host did not confirm the rewind. Check current history.",
    }));
    const restoreRewoundPrompt = vi.fn();

    await act(async () => {
      root.render(
        createElement(RewindTestHarness, {
          sessionId: "sess-scroll",
          rewindMessage,
          restoreRewoundPrompt,
          targets: [{ seq: 10, turnsToDrop: 1, active: true }],
          seq: 10,
        }),
      );
    });

    const btn = document.querySelector<HTMLButtonElement>("[data-action-rewind]")!;
    // Simulate visible button inside viewport during streaming auto-scroll.
    btn.getBoundingClientRect = () =>
      ({ top: 300, bottom: 328, left: 700, right: 728, width: 28, height: 28 }) as DOMRect;
    await act(async () => {
      btn.click();
    });
    expect(document.querySelector("[data-message-rewind-popover]")).not.toBeNull();

    // Auto-scroll keeps button in viewport -> popover must stay open!
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(document.querySelector("[data-message-rewind-popover]")).not.toBeNull();

    // Trigger rewind that fails unconfirmed, then Host reconciliation bumps seq (10 -> 42).
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-message-rewind-confirm]")!.click();
    });
    await act(async () => {
      root.render(
        createElement(RewindTestHarness, {
          sessionId: "sess-scroll",
          rewindMessage,
          restoreRewoundPrompt,
          targets: [{ seq: 42, turnsToDrop: 1, active: false }],
          seq: 10,
        }),
      );
    });

    // Originating button/popover unmounted, but session-level error banner remains visible until dismissed!
    expect(document.querySelector("[data-message-rewind-popover]")).toBeNull();
    const banner = document.querySelector("[data-message-rewind-error-banner]");
    expect(banner?.textContent).toContain("Host did not confirm the rewind");
    expect(banner?.querySelector("button")?.textContent).toBe("Dismiss");

    // Dismissing the banner clears it cleanly.
    await act(async () => {
      banner?.querySelector("button")?.click();
    });
    expect(document.querySelector("[data-message-rewind-error-banner]")).toBeNull();
  });

  it("focuses the confirm button only after the popover becomes positioned and visible", async () => {
    const env = installDom();
    const rootEl = document.getElementById("root")!;
    const root = createRoot(rootEl);
    activeCleanup = () => {
      act(() => root.unmount());
      env.restore();
    };

    const rewindMessage = vi.fn(async (): Promise<MessageRewindReceipt> => ({
      status: "rewound",
      text: "hello",
    }));
    const restoreRewoundPrompt = vi.fn();

    await act(async () => {
      root.render(
        createElement(RewindTestHarness, {
          sessionId: "sess-focus",
          rewindMessage,
          restoreRewoundPrompt,
          targets: [{ seq: 10, turnsToDrop: 1, active: false }],
          seq: 10,
        }),
      );
    });

    const btn = document.querySelector<HTMLButtonElement>("[data-action-rewind]")!;
    btn.getBoundingClientRect = () =>
      ({ top: 300, bottom: 328, left: 700, right: 728, width: 28, height: 28 }) as DOMRect;
    await act(async () => {
      btn.click();
    });

    const popover = document.querySelector<HTMLDivElement>("[data-message-rewind-popover]")!;
    const confirm = document.querySelector<HTMLButtonElement>("[data-message-rewind-confirm]")!;
    expect(popover.style.visibility).not.toBe("hidden");
    expect(document.activeElement).toBe(confirm);
  });
});
