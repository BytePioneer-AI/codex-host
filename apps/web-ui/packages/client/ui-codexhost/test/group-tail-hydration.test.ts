// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { GroupMessage } from "@codexhost/shared-contracts";
import {
  computeGroupInitialWindow,
  computeGroupTailStartIndex,
  GROUP_ANCHOR_HYDRATION_AFTER,
  GROUP_ANCHOR_HYDRATION_BEFORE,
  GROUP_TAIL_HYDRATION_BATCH_SIZE,
  GROUP_TAIL_HYDRATION_INITIAL_COUNT,
  useGroupTailHydration,
} from "../src/client/groups/tail-hydration.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeMessages(count: number): GroupMessage[] {
  return Array.from({ length: count }, (_, idx) => ({
    roomId: "room-1",
    seq: idx + 1,
    messageId: `msg-${String(idx + 1)}`,
    senderType: "agent",
    senderMemberId: "m-1",
    senderName: "Agent",
    content: `Message ${String(idx + 1)}`,
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: "2026-06-01T10:00:00.000Z",
  }));
}

describe("useGroupTailHydration", () => {
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  afterEach(() => {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
  });

  it("mounts short rooms immediately and computes anchor-centered windows for saved mid-history positions", () => {
    expect(computeGroupTailStartIndex(10, { hasSavedNonTailScroll: false })).toBe(0);
    expect(
      computeGroupTailStartIndex(GROUP_TAIL_HYDRATION_INITIAL_COUNT, {
        hasSavedNonTailScroll: false,
      }),
    ).toBe(0);
    expect(computeGroupTailStartIndex(80, { hasSavedNonTailScroll: true })).toBe(0);
    expect(computeGroupTailStartIndex(80, { hasSavedNonTailScroll: false })).toBe(
      80 - GROUP_TAIL_HYDRATION_INITIAL_COUNT,
    );

    const msgs = makeMessages(100);
    expect(
      computeGroupInitialWindow(msgs, { hasSavedNonTailScroll: true, savedAnchorSeq: 50 }),
    ).toEqual({
      startIndex: 49 - GROUP_ANCHOR_HYDRATION_BEFORE,
      endIndex: 49 + GROUP_ANCHOR_HYDRATION_AFTER,
    });
    expect(
      computeGroupInitialWindow(msgs, { hasSavedNonTailScroll: true, savedAnchorSeq: 999 }),
    ).toEqual({ startIndex: 0, endIndex: null });
  });

  it("hydrates the tail on Frame 1, prepends in rAF batches, and flushes synchronously on Cmd/Ctrl+F or explicit flush", async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      rafQueue.delete(id);
    };

    const messages = makeMessages(80);
    let latestFlush: (() => void) | null = null;
    let latestHydrating = false;

    function Probe({
      roomId,
      items,
      nonTail,
      anchorSeq,
      onBeforePrepend,
    }: {
      readonly roomId: string;
      readonly items: readonly GroupMessage[];
      readonly nonTail: boolean;
      readonly anchorSeq?: number | undefined;
      readonly onBeforePrepend?: (() => void) | undefined;
    }) {
      const res = useGroupTailHydration({
        roomId,
        messages: items,
        hasSavedNonTailScroll: nonTail,
        savedAnchorSeq: anchorSeq,
        onBeforePrepend,
      });
      latestFlush = res.flushTailHydration;
      latestHydrating = res.tailHydrating;
      return createElement(
        "div",
        { "data-count": String(res.visibleMessages.length) },
        res.visibleMessages.map((m) =>
          createElement("span", { key: m.messageId, "data-seq": String(m.seq) }, m.seq),
        ),
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      // Frame 1: only trailing 16 messages mount.
      await act(async () => {
        root.render(createElement(Probe, { roomId: "room-1", items: messages, nonTail: false }));
      });
      expect(host.querySelectorAll("[data-seq]").length).toBe(GROUP_TAIL_HYDRATION_INITIAL_COUNT);
      expect(host.querySelector("[data-seq]")?.getAttribute("data-seq")).toBe(
        String(80 - GROUP_TAIL_HYDRATION_INITIAL_COUNT + 1),
      );
      expect(latestHydrating).toBe(true);

      // One rAF tick prepends one batch.
      const firstTick = [...rafQueue.entries()][0];
      expect(firstTick).toBeDefined();
      await act(async () => {
        rafQueue.delete(firstTick![0]);
        firstTick![1](16);
      });
      expect(host.querySelectorAll("[data-seq]").length).toBe(
        GROUP_TAIL_HYDRATION_INITIAL_COUNT + GROUP_TAIL_HYDRATION_BATCH_SIZE,
      );

      // Cmd+F flushes the remaining messages synchronously.
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true }));
      });
      expect(host.querySelectorAll("[data-seq]").length).toBe(80);
      expect(host.querySelector("[data-seq]")?.getAttribute("data-seq")).toBe("1");
      expect(latestHydrating).toBe(false);

      // Switching to another room with a saved mid-history anchor mounts around the anchor first and notifies before prepending.
      let beforePrependCount = 0;
      await act(async () => {
        root.render(
          createElement(Probe, {
            roomId: "room-2",
            items: messages,
            nonTail: true,
            anchorSeq: 40,
            onBeforePrepend: () => {
              beforePrependCount += 1;
            },
          }),
        );
      });
      expect(host.querySelectorAll("[data-seq]").length).toBe(
        GROUP_ANCHOR_HYDRATION_BEFORE + GROUP_ANCHOR_HYDRATION_AFTER,
      );
      expect(host.querySelector('[data-seq="40"]')).not.toBeNull();
      act(() => {
        latestFlush?.();
      });
      expect(beforePrependCount).toBe(1);
      expect(host.querySelectorAll("[data-seq]").length).toBe(80);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
