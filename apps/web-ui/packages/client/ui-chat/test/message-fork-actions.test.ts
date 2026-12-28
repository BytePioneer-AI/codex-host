// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageIconActions } from "../src/client/chat/MessageIconActions.tsx";
import { useMessageFork } from "../src/client/chat/use-message-fork.ts";
import en from "../src/client/locales/en.json";
import type { ChatViewSlotProps } from "../src/client/contract/slots.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = ((key: string, params?: Record<string, unknown>) => {
  const raw = (en as Record<string, string>)[key] ?? key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/gu, (_, name: string) => String(params[name] ?? ""));
}) as ChatViewSlotProps["t"];

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("MessageIconActions fork pending & session concurrency", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders in-place spinner, aria-busy, data-pending, branching tooltip, busy keep-alive, and blocks re-clicks", async () => {
    const onBranch = vi.fn();
    const renderBar = (branchPending: boolean) =>
      createElement(
        "div",
        { "data-actions-reveal": "hover" },
        createElement(MessageIconActions, {
          text: "Reply body",
          clock: "end",
          onBranch,
          branchPending,
          t,
        }),
      );

    await act(async () => {
      root.render(renderBar(false));
    });

    const actionsRow = host.querySelector("[data-clock='end']") as HTMLElement;
    const branchBtn = host.querySelector("[data-action-branch]") as HTMLButtonElement;
    expect(actionsRow.hasAttribute("data-actions-busy")).toBe(false);
    expect(branchBtn.getAttribute("aria-busy")).toBeNull();
    expect(branchBtn.hasAttribute("data-pending")).toBe(false);
    expect(branchBtn.querySelector("[data-state='ongoing']")).toBeNull();

    await act(async () => {
      branchBtn.click();
    });
    expect(onBranch).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(renderBar(true));
    });

    expect(actionsRow.hasAttribute("data-actions-busy")).toBe(true);
    expect(branchBtn.getAttribute("aria-busy")).toBe("true");
    expect(branchBtn.getAttribute("aria-disabled")).toBe("true");
    expect(branchBtn.hasAttribute("data-pending")).toBe(true);
    expect(branchBtn.hasAttribute("data-unavailable")).toBe(false);
    expect(branchBtn.getAttribute("aria-label")).toBe(en["message.branching"]);
    const spinner = branchBtn.querySelector("[data-state='ongoing']");
    expect(spinner).not.toBeNull();
    expect(spinner?.hasAttribute("data-inherit-color")).toBe(true);

    // Hovering triggers the Tooltip portal with the in-progress label.
    await act(async () => {
      const event = new MouseEvent("pointerover", { bubbles: true });
      Object.defineProperty(event, "pointerType", { value: "mouse" });
      branchBtn.dispatchEvent(event);
    });
    const tooltip = document.body.querySelector("[role='tooltip']");
    expect(tooltip?.textContent).toBe(en["message.branching"]);

    // Repeated clicks while pending do not re-invoke onBranch.
    await act(async () => {
      branchBtn.click();
    });
    expect(onBranch).toHaveBeenCalledTimes(1);
  });

  it("enforces session-wide fork exclusion, survives row remount, recovers with error on rejection, and resets on session switch", async () => {
    const firstDeferred = createDeferred<void>();
    const forkAt = vi.fn((_seq: number) => firstDeferred.promise);

    function Harness({
      sessionId,
      mountFirst = true,
    }: {
      sessionId: string;
      mountFirst?: boolean;
    }) {
      const controller = useMessageFork({ sessionId, forkAt });
      const turns = [10, 20];
      return createElement(
        "div",
        null,
        ...turns.map((seq) => {
          if (seq === 10 && !mountFirst) return null;
          const isPending = controller?.pendingSeq === seq;
          const isOtherPending =
            controller !== undefined && controller.pendingSeq !== null && !isPending;
          const errorMessage =
            controller?.error?.seq === seq ? controller.error.message : undefined;
          return createElement(
            "div",
            { key: seq, "data-turn-seq": String(seq), "data-actions-reveal": "hover" },
            createElement(MessageIconActions, {
              text: `Turn ${seq}`,
              clock: "end",
              onBranch: () => controller?.fork(seq),
              branchPending: isPending,
              branchDisabled: isOtherPending,
              t,
            }),
            errorMessage !== undefined
              ? createElement(
                  "p",
                  { role: "alert", "data-fork-error": String(seq) },
                  t("message.branchFailed", { message: errorMessage }),
                )
              : null,
          );
        }),
      );
    }

    await act(async () => {
      root.render(createElement(Harness, { sessionId: "s-1" }));
    });

    const turn10Btn = () =>
      host.querySelector("[data-turn-seq='10'] [data-action-branch]") as HTMLButtonElement | null;
    const turn20Btn = () =>
      host.querySelector("[data-turn-seq='20'] [data-action-branch]") as HTMLButtonElement;

    // Start fork on Turn 10.
    await act(async () => {
      turn10Btn()!.click();
    });

    expect(forkAt).toHaveBeenCalledTimes(1);
    expect(forkAt).toHaveBeenCalledWith(10);
    expect(turn10Btn()?.getAttribute("aria-busy")).toBe("true");
    expect(turn10Btn()?.hasAttribute("data-pending")).toBe(true);
    expect(host.querySelector("[data-turn-seq='10'] [data-actions-busy]")).not.toBeNull();

    // Turn 20 in the same session is disabled and cannot trigger a concurrent fork.
    expect(turn20Btn().getAttribute("aria-disabled")).toBe("true");
    expect(turn20Btn().hasAttribute("data-unavailable")).toBe(true);
    expect(turn20Btn().hasAttribute("data-pending")).toBe(false);
    await act(async () => {
      turn20Btn().click();
    });
    expect(forkAt).toHaveBeenCalledTimes(1);

    // Virtual-list unmount and remount preserves the in-flight state on Turn 10.
    await act(async () => {
      root.render(createElement(Harness, { sessionId: "s-1", mountFirst: false }));
    });
    expect(turn10Btn()).toBeNull();
    await act(async () => {
      root.render(createElement(Harness, { sessionId: "s-1", mountFirst: true }));
    });
    expect(turn10Btn()?.getAttribute("aria-busy")).toBe("true");
    expect(turn10Btn()?.hasAttribute("data-pending")).toBe(true);

    // Rejecting clears pending across the session and surfaces the error on Turn 10.
    await act(async () => {
      firstDeferred.reject(new Error("timeout"));
      await Promise.resolve();
    });

    expect(turn10Btn()?.getAttribute("aria-busy")).toBeNull();
    expect(turn10Btn()?.hasAttribute("data-pending")).toBe(false);
    expect(turn20Btn().getAttribute("aria-disabled")).toBeNull();
    expect(host.querySelector("[data-fork-error='10']")?.textContent).toContain("timeout");

    // Switching sessions invalidates an in-flight fork from the previous session.
    const secondDeferred = createDeferred<void>();
    forkAt.mockImplementationOnce(() => secondDeferred.promise);
    await act(async () => {
      turn20Btn().click();
    });
    expect(turn20Btn().getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      root.render(createElement(Harness, { sessionId: "s-2" }));
    });
    expect(turn20Btn().getAttribute("aria-busy")).toBeNull();

    await act(async () => {
      secondDeferred.reject(new Error("stale session error"));
      await Promise.resolve();
    });
    expect(host.querySelector("[role='alert']")).toBeNull();
  });
});
