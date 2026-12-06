// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { GroupTimeline } from "../src/client/groups/GroupTimeline.tsx";
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import { GroupStore } from "../src/client/groups/store.ts";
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

  it("reports non-tail restore to parent on mount and does not jump to bottom when hydrating an existing trailing user message", async () => {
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

    const room: GroupRoom = {
      roomId: "room-1",
      title: "Perf Room",
      defaultCwd: "/workspace/default",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 5,
      rosterVersion: 1,
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-06-01T10:00:00.000Z",
      updatedAt: "2026-06-01T10:05:00.000Z",
      lastSeq: 100,
      members: [
        {
          memberId: "m-1",
          threadId: "thread-m-1",
          handle: "agent",
          displayName: "Agent",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 100,
          lastRosterVersion: 1,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    };
    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    store.store.update((draft) => {
      draft.rooms = [room];
      draft.activeRoomId = room.roomId;
      draft.listStatus = "ready";
    });
    store.saveScrollState(room.roomId, {
      scrollTop: 500,
      followingTail: false,
      anchorSeq: 50,
      anchorOffsetTop: 20,
    });

    const t = ((key: GroupsLocaleKey) =>
      groupsEn[key] ?? String(key)) as TranslateNS<"codexhostGroups">;

    // Build seq 1..100 where the existing trailing message (seq 100) is a user message.
    const cachedMessages = makeMessages(100);
    cachedMessages[99] = {
      ...cachedMessages[99]!,
      senderType: "user",
      senderMemberId: undefined,
      senderName: undefined,
      content: "Earlier user message at seq 100",
    };

    const onFollowingTailChange = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const renderTimeline = (msgs: readonly GroupMessage[]) =>
      createElement(GroupTimeline, {
        room,
        messages: msgs,
        hasMore: false,
        loadingOlder: false,
        harnessLabelOf: (id) => id,
        groupStore: store,
        onLoadEarlier: () => {},
        onJumpThread: () => {},
        onReply: () => {},
        onFollowingTailChange,
        t,
      });

    try {
      await act(async () => {
        root.render(renderTimeline(cachedMessages));
      });
      // Initial non-tail restore must report `false` to parent immediately.
      expect(onFollowingTailChange).toHaveBeenCalledWith(false);
      onFollowingTailChange.mockClear();

      const scroller = host.querySelector<HTMLDivElement>("[data-group-timeline-scroll]")!;
      Object.defineProperty(scroller, "scrollHeight", { value: 4000, configurable: true });
      Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true });
      scroller.scrollTop = 500;

      // Drain every rAF hydration batch so existing user message seq=100 mounts at the tail.
      let guard = 0;
      while (rafQueue.size > 0 && guard < 30) {
        guard += 1;
        const [id, cb] = [...rafQueue.entries()][0]!;
        rafQueue.delete(id);
        await act(async () => {
          cb(guard * 16);
        });
      }
      expect(host.querySelectorAll("[data-group-msg-seq]").length).toBe(100);
      expect(scroller.scrollTop).toBe(500);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
      expect(onFollowingTailChange).not.toHaveBeenCalledWith(true);

      // Appending a genuinely new user message (seq=101) should scroll to bottom and resume tail follow.
      const withNewUser: GroupMessage[] = [
        ...cachedMessages,
        {
          roomId: "room-1",
          seq: 101,
          messageId: "msg-101",
          senderType: "user",
          content: "Fresh user message",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T10:06:00.000Z",
        },
      ];
      await act(async () => {
        root.render(renderTimeline(withNewUser));
      });
      expect(scroller.scrollTop).toBe(4000);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);
      expect(onFollowingTailChange).toHaveBeenCalledWith(true);

      // Switching to a second mid-history room: a new user message followed by an agent message
      // arriving while the tail slice is still unmounted must still scroll to bottom once tail hydrates.
      const room2: GroupRoom = { ...room, roomId: "room-2" };
      store.store.update((draft) => {
        draft.rooms = [room, room2];
      });
      store.saveScrollState("room-2", {
        scrollTop: 500,
        followingTail: false,
        anchorSeq: 50,
        anchorOffsetTop: 20,
      });
      const room2Messages = makeMessages(100).map((m) => ({ ...m, roomId: "room-2" }));
      onFollowingTailChange.mockClear();
      await act(async () => {
        root.render(
          createElement(GroupTimeline, {
            room: room2,
            messages: room2Messages,
            hasMore: false,
            loadingOlder: false,
            harnessLabelOf: (id) => id,
            groupStore: store,
            onLoadEarlier: () => {},
            onJumpThread: () => {},
            onReply: () => {},
            onFollowingTailChange,
            t,
          }),
        );
      });
      expect(onFollowingTailChange).toHaveBeenCalledWith(false);
      onFollowingTailChange.mockClear();
      scroller.scrollTop = 500;

      // While tail is still hydrating, user posts seq=101 and then agent replies seq=102.
      const room2WithUser: GroupMessage[] = [
        ...room2Messages,
        {
          roomId: "room-2",
          seq: 101,
          messageId: "room-2-msg-101",
          senderType: "user",
          content: "User message during mid-history hydration",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T10:06:00.000Z",
        },
      ];
      await act(async () => {
        root.render(
          createElement(GroupTimeline, {
            room: room2,
            messages: room2WithUser,
            hasMore: false,
            loadingOlder: false,
            harnessLabelOf: (id) => id,
            groupStore: store,
            onLoadEarlier: () => {},
            onJumpThread: () => {},
            onReply: () => {},
            onFollowingTailChange,
            t,
          }),
        );
      });
      const room2WithAgent: GroupMessage[] = [
        ...room2WithUser,
        {
          roomId: "room-2",
          seq: 102,
          messageId: "room-2-msg-102",
          senderType: "agent",
          senderMemberId: "m-1",
          senderName: "Agent",
          content: "Agent reply arriving before tail hydrates",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T10:06:05.000Z",
        },
      ];
      await act(async () => {
        root.render(
          createElement(GroupTimeline, {
            room: room2,
            messages: room2WithAgent,
            hasMore: false,
            loadingOlder: false,
            harnessLabelOf: (id) => id,
            groupStore: store,
            onLoadEarlier: () => {},
            onJumpThread: () => {},
            onReply: () => {},
            onFollowingTailChange,
            t,
          }),
        );
      });

      guard = 0;
      while (rafQueue.size > 0 && guard < 30) {
        guard += 1;
        const [id, cb] = [...rafQueue.entries()][0]!;
        rafQueue.delete(id);
        await act(async () => {
          cb(guard * 16);
        });
      }
      expect(host.querySelectorAll("[data-group-msg-seq]").length).toBe(102);
      expect(scroller.scrollTop).toBe(4000);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);
      expect(onFollowingTailChange).toHaveBeenCalledWith(true);

      // Switching to a third mid-history room: if the reader explicitly loads earlier / scrolls upward
      // after a new user message arrives during hydration, upward reading cancels the pending auto-scroll.
      const room3: GroupRoom = { ...room, roomId: "room-3" };
      store.store.update((draft) => {
        draft.rooms = [room, room2, room3];
      });
      store.saveScrollState("room-3", {
        scrollTop: 500,
        followingTail: false,
        anchorSeq: 50,
        anchorOffsetTop: 20,
      });
      const room3Messages = makeMessages(100).map((m) => ({ ...m, roomId: "room-3" }));
      const onLoadEarlier = vi.fn();
      onFollowingTailChange.mockClear();
      await act(async () => {
        root.render(
          createElement(GroupTimeline, {
            room: room3,
            messages: room3Messages,
            hasMore: true,
            loadingOlder: false,
            harnessLabelOf: (id) => id,
            groupStore: store,
            onLoadEarlier,
            onJumpThread: () => {},
            onReply: () => {},
            onFollowingTailChange,
            t,
          }),
        );
      });
      onFollowingTailChange.mockClear();
      scroller.scrollTop = 500;

      const room3WithUser: GroupMessage[] = [
        ...room3Messages,
        {
          roomId: "room-3",
          seq: 101,
          messageId: "room-3-msg-101",
          senderType: "user",
          content: "User message canceled by upward read",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T10:07:00.000Z",
        },
      ];
      await act(async () => {
        root.render(
          createElement(GroupTimeline, {
            room: room3,
            messages: room3WithUser,
            hasMore: true,
            loadingOlder: false,
            harnessLabelOf: (id) => id,
            groupStore: store,
            onLoadEarlier,
            onJumpThread: () => {},
            onReply: () => {},
            onFollowingTailChange,
            t,
          }),
        );
      });

      // Clicking "Load earlier" while hydrating flushes synchronously without jumping to bottom.
      const loadEarlierBtn = host.querySelector<HTMLButtonElement>(
        "[data-group-timeline-scroll] button",
      );
      expect(loadEarlierBtn).not.toBeNull();
      act(() => {
        loadEarlierBtn!.click();
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
      expect(host.querySelectorAll("[data-group-msg-seq]").length).toBe(101);
      expect(scroller.scrollTop).toBe(500);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
      expect(onFollowingTailChange).not.toHaveBeenCalledWith(true);
    } finally {
      store.dispose();
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("exits tail-follow when scrolling upward by 2px per frame past the 48px threshold while still ignoring async scrollHeight growth", async () => {
    const room: GroupRoom = {
      roomId: "room-trackpad",
      title: "Trackpad Room",
      defaultCwd: "/workspace/default",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 5,
      rosterVersion: 1,
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-06-01T10:00:00.000Z",
      updatedAt: "2026-06-01T10:05:00.000Z",
      lastSeq: 10,
      members: [
        {
          memberId: "m-1",
          threadId: "thread-m-1",
          handle: "agent",
          displayName: "Agent",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 10,
          lastRosterVersion: 1,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    };
    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    store.store.update((draft) => {
      draft.rooms = [room];
      draft.activeRoomId = room.roomId;
      draft.listStatus = "ready";
    });
    const t = ((key: GroupsLocaleKey) =>
      groupsEn[key] ?? String(key)) as TranslateNS<"codexhostGroups">;
    const messages = makeMessages(10).map((m) => ({ ...m, roomId: room.roomId }));
    const onFollowingTailChange = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          createElement(GroupTimeline, {
            room,
            messages,
            hasMore: false,
            loadingOlder: false,
            harnessLabelOf: (id) => id,
            groupStore: store,
            onLoadEarlier: () => {},
            onJumpThread: () => {},
            onReply: () => {},
            onFollowingTailChange,
            t,
          }),
        );
      });
      expect(onFollowingTailChange).toHaveBeenCalledWith(true);
      onFollowingTailChange.mockClear();

      const scroller = host.querySelector<HTMLDivElement>("[data-group-timeline-scroll]")!;
      let currentScrollHeight = 4000;
      Object.defineProperty(scroller, "scrollHeight", {
        get: () => currentScrollHeight,
        configurable: true,
      });
      Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true });

      // Simulate landing at the bottom (3500 = 4000 - 500).
      scroller.scrollTop = 3500;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);

      // Async Mermaid/image height growth increases scrollHeight without moving scrollTop upward:
      // must keep following tail.
      currentScrollHeight = 4200;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);
      expect(onFollowingTailChange).not.toHaveBeenCalledWith(false);

      // Re-pin to the new bottom (3700 = 4200 - 500), then slowly scroll upward 2px per frame
      // (simulating a 120Hz trackpad) across the 48px threshold.
      scroller.scrollTop = 3700;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      for (let step = 1; step <= 30; step += 1) {
        scroller.scrollTop = 3700 - step * 2;
        act(() => {
          scroller.dispatchEvent(new Event("scroll"));
        });
      }
      expect(scroller.scrollTop).toBe(3640);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
      expect(onFollowingTailChange).toHaveBeenCalledWith(false);
      const toBottomBtn = host.querySelector<HTMLButtonElement>("[data-group-scroll-to-bottom]");
      expect(toBottomBtn).not.toBeNull();

      // Re-entering tail follow just inside the 48px threshold (47px from bottom = 3653) and then
      // edging upward 1px per frame past the threshold must also exit tail follow reliably.
      onFollowingTailChange.mockClear();
      scroller.scrollTop = 3653;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);
      expect(host.querySelector("[data-group-scroll-to-bottom]")).toBeNull();
      for (let step = 1; step <= 4; step += 1) {
        scroller.scrollTop = 3653 - step;
        act(() => {
          scroller.dispatchEvent(new Event("scroll"));
        });
      }
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
      expect(onFollowingTailChange).toHaveBeenCalledWith(false);

      // Clicking the scroll-to-bottom button restores tail follow and hides the button.
      const toBottomAfterEdge = host.querySelector<HTMLButtonElement>(
        "[data-group-scroll-to-bottom]",
      );
      expect(toBottomAfterEdge).not.toBeNull();
      act(() => {
        toBottomAfterEdge!.click();
      });
      expect(scroller.scrollTop).toBe(4200);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);
      expect(host.querySelector("[data-group-scroll-to-bottom]")).toBeNull();

      // Switching to a mid-history room while its tail slice is still unmounted must show the
      // scroll-to-bottom button, and clicking it must flush tail hydration and scroll to the true tail.
      const midRoom: GroupRoom = { ...room, roomId: "room-mid-to-bottom", lastSeq: 100 };
      store.store.update((draft) => {
        draft.rooms = [room, midRoom];
      });
      store.saveScrollState(midRoom.roomId, {
        scrollTop: 500,
        followingTail: false,
        anchorSeq: 50,
        anchorOffsetTop: 20,
      });
      const midMessages = makeMessages(100).map((m) => ({ ...m, roomId: midRoom.roomId }));
      await act(async () => {
        root.render(
          createElement(GroupTimeline, {
            room: midRoom,
            messages: midMessages,
            hasMore: false,
            loadingOlder: false,
            harnessLabelOf: (id) => id,
            groupStore: store,
            onLoadEarlier: () => {},
            onJumpThread: () => {},
            onReply: () => {},
            onFollowingTailChange,
            t,
          }),
        );
      });
      expect(host.querySelectorAll("[data-group-msg-seq]").length).toBeLessThan(100);
      const midToBottomBtn = host.querySelector<HTMLButtonElement>("[data-group-scroll-to-bottom]");
      expect(midToBottomBtn).not.toBeNull();
      await act(async () => {
        midToBottomBtn!.click();
      });
      expect(host.querySelectorAll("[data-group-msg-seq]").length).toBe(100);
      expect(scroller.scrollTop).toBe(4200);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);
      expect(host.querySelector("[data-group-scroll-to-bottom]")).toBeNull();
    } finally {
      store.dispose();
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
