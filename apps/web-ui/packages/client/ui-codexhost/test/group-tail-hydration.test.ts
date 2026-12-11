// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  GROUP_OWN_MESSAGE_FOLLOW_THRESHOLD_PX,
  GroupTimeline,
} from "../src/client/groups/GroupTimeline.tsx";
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

      // Cmd+F flushes the remaining messages synchronously inside the event listener.
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true }));
        expect(host.querySelectorAll("[data-seq]").length).toBe(80);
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

      // Prepending older paged messages while hydrating keeps the visible slice anchored to the same seqs.
      const pagedWindow = makeMessages(160);
      const laterHalf = pagedWindow.slice(80); // seq 81..160
      await act(async () => {
        root.render(
          createElement(Probe, {
            roomId: "room-paged",
            items: laterHalf,
            nonTail: true,
            anchorSeq: 130,
          }),
        );
      });
      const beforePrependSeqs = [...host.querySelectorAll("[data-seq]")].map((n) =>
        n.getAttribute("data-seq"),
      );
      expect(beforePrependSeqs).toContain("130");
      await act(async () => {
        root.render(
          createElement(Probe, {
            roomId: "room-paged",
            items: pagedWindow,
            nonTail: true,
            anchorSeq: 130,
          }),
        );
      });
      const afterPrependSeqs = [...host.querySelectorAll("[data-seq]")].map((n) =>
        n.getAttribute("data-seq"),
      );
      expect(afterPrependSeqs).toEqual(beforePrependSeqs);

      // Replacing a large window with a disjoint newer window recomputes the hydration slice and keeps advancing.
      const largeWindow = makeMessages(320);
      await act(async () => {
        root.render(
          createElement(Probe, {
            roomId: "room-disjoint",
            items: largeWindow,
            nonTail: false,
          }),
        );
      });
      expect(host.querySelectorAll("[data-seq]").length).toBe(GROUP_TAIL_HYDRATION_INITIAL_COUNT);
      const disjointWindow = makeMessages(80).map((m, i) => ({
        ...m,
        seq: 401 + i,
        messageId: `msg-${String(401 + i)}`,
      }));
      await act(async () => {
        root.render(
          createElement(Probe, {
            roomId: "room-disjoint",
            items: disjointWindow,
            nonTail: false,
          }),
        );
      });
      expect(host.querySelectorAll("[data-seq]").length).toBe(GROUP_TAIL_HYDRATION_INITIAL_COUNT);
      expect(host.querySelector("[data-seq]")?.getAttribute("data-seq")).toBe(
        String(480 - GROUP_TAIL_HYDRATION_INITIAL_COUNT + 1),
      );
      let disjointGuard = 0;
      while (rafQueue.size > 0 && disjointGuard < 20) {
        disjointGuard += 1;
        const [id, cb] = [...rafQueue.entries()][0]!;
        rafQueue.delete(id);
        await act(async () => {
          cb(disjointGuard * 16);
        });
      }
      expect(host.querySelectorAll("[data-seq]").length).toBe(80);
      expect(host.querySelector("[data-seq]")?.getAttribute("data-seq")).toBe("401");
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

      // Appending a new user message while reading far above (>300px from bottom) must stay put
      // and keep the scroll-to-bottom button visible.
      const withFarUser: GroupMessage[] = [
        ...cachedMessages,
        {
          roomId: "room-1",
          seq: 101,
          messageId: "msg-101",
          senderType: "user",
          content: "Fresh user message while reading history",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T10:06:00.000Z",
        },
      ];
      await act(async () => {
        root.render(renderTimeline(withFarUser));
      });
      expect(scroller.scrollTop).toBe(500);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
      expect(onFollowingTailChange).not.toHaveBeenCalledWith(true);
      expect(host.querySelector("[data-group-scroll-to-bottom]")).not.toBeNull();

      // Scrolling near bottom (<=300px, e.g. 60px from bottom -> scrollTop = 3440 with scrollHeight = 4000)
      // and posting a tall (>300px) user message must still auto-scroll to bottom using the pre-submit baseline.
      let dynamicScrollHeight = 4000;
      Object.defineProperty(scroller, "scrollHeight", {
        get: () => dynamicScrollHeight,
        configurable: true,
      });
      scroller.scrollTop = 3440; // distanceToBottom = 3500 - 3440 = 60 <= 300
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);

      // Post-mount scrollHeight grows by +400px (post-mount distance = 460 > 300), yet pre-submit was 60 <= 300.
      dynamicScrollHeight = 4400;
      const withTallNearUser: GroupMessage[] = [
        ...withFarUser,
        {
          roomId: "room-1",
          seq: 102,
          messageId: "msg-102",
          senderType: "user",
          content: "Tall user message sent near bottom",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T10:06:10.000Z",
        },
      ];
      await act(async () => {
        root.render(renderTimeline(withTallNearUser));
      });
      expect(scroller.scrollTop).toBe(4400);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);
      expect(onFollowingTailChange).toHaveBeenCalledWith(true);

      // Also verify exact 300px threshold follows on a normal user message, while 301px stays put.
      onFollowingTailChange.mockClear();
      // floor = 4400 - 500 = 3900; scroll to 3900 - 301 = 3599 (301px from bottom).
      scroller.scrollTop = 3900 - (GROUP_OWN_MESSAGE_FOLLOW_THRESHOLD_PX + 1);
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
      dynamicScrollHeight = 4480;
      const with301User: GroupMessage[] = [
        ...withTallNearUser,
        {
          roomId: "room-1",
          seq: 103,
          messageId: "msg-103",
          senderType: "user",
          content: "User message at 301px",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T10:06:20.000Z",
        },
      ];
      await act(async () => {
        root.render(renderTimeline(with301User));
      });
      expect(scroller.scrollTop).toBe(3900 - (GROUP_OWN_MESSAGE_FOLLOW_THRESHOLD_PX + 1));
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
      expect(host.querySelector("[data-group-scroll-to-bottom]")).not.toBeNull();

      // Now move to exact 300px (floor = 4480 - 500 = 3980 -> top = 3680) and send a normal message.
      scroller.scrollTop = 3980 - GROUP_OWN_MESSAGE_FOLLOW_THRESHOLD_PX;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      dynamicScrollHeight = 4560;
      const with300User: GroupMessage[] = [
        ...with301User,
        {
          roomId: "room-1",
          seq: 104,
          messageId: "msg-104",
          senderType: "user",
          content: "User message at 300px",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T10:06:30.000Z",
        },
      ];
      await act(async () => {
        root.render(renderTimeline(with300User));
      });
      expect(scroller.scrollTop).toBe(4560);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);

      // Switching to a second mid-history room (tailEndIndex !== null): posting a new user message
      // while the tail slice is still unmounted must stay put even after tail hydration finishes.
      dynamicScrollHeight = 4000;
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

      // While tail is still hydrating (tailEndIndex !== null), user posts seq=101 and agent replies seq=102.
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
      expect(scroller.scrollTop).toBe(500);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
      expect(onFollowingTailChange).not.toHaveBeenCalledWith(true);
      expect(host.querySelector("[data-group-scroll-to-bottom]")).not.toBeNull();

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

  it("preserves room-scoped anchor on cached room switch, retries clamped anchor restore, preserves pre-commit user scroll, and keeps pending user scroll on downward tail flush", async () => {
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

    const makeRoom = (roomId: string): GroupRoom => ({
      roomId,
      title: roomId,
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
    });

    const roomA = makeRoom("room-a");
    const roomB = makeRoom("room-b");
    const roomClamped = makeRoom("room-clamped");
    const roomDownward = makeRoom("room-downward");
    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    store.store.update((draft) => {
      draft.rooms = [roomA, roomB, roomClamped, roomDownward];
      draft.activeRoomId = roomA.roomId;
      draft.listStatus = "ready";
    });
    const t = ((key: GroupsLocaleKey) =>
      groupsEn[key] ?? String(key)) as TranslateNS<"codexhostGroups">;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const rectOf = (top: number, height = 60): DOMRect =>
      ({
        x: 0,
        y: top,
        top,
        bottom: top + height,
        left: 0,
        right: 500,
        width: 500,
        height,
        toJSON: () => ({}),
      }) as DOMRect;

    const renderRoom = (room: GroupRoom, msgs: readonly GroupMessage[]) =>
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
        t,
      });

    try {
      // 1. Cached room switch must save room A's own anchor, never room B's newly committed DOM.
      const msgsA = makeMessages(20).map((m) => ({ ...m, roomId: roomA.roomId }));
      const msgsB = makeMessages(20).map((m, i) => ({
        ...m,
        roomId: roomB.roomId,
        seq: 201 + i,
        messageId: `b-${String(201 + i)}`,
      }));
      await act(async () => {
        root.render(renderRoom(roomA, msgsA));
      });
      const scroller = host.querySelector<HTMLDivElement>("[data-group-timeline-scroll]")!;
      let currentScrollHeight = 2000;
      Object.defineProperty(scroller, "scrollHeight", {
        get: () => currentScrollHeight,
        configurable: true,
      });
      Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true });
      scroller.getBoundingClientRect = () => rectOf(0, 500);
      // Stub row geometry for room A: row seq=12 sits at viewport top=18.
      for (const row of host.querySelectorAll<HTMLElement>("[data-group-msg-seq]")) {
        const seq = Number(row.getAttribute("data-group-msg-seq"));
        const top = (seq - 12) * 80 + 18;
        row.getBoundingClientRect = () => rectOf(top, 60);
      }
      // Land at bottom first (1500 = 2000 - 500) so tail high-water mark is established, then scroll up.
      scroller.scrollTop = 1500;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      scroller.scrollTop = 900;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      // Immediately switch to cached room B before the 150ms debounce fires.
      await act(async () => {
        root.render(renderRoom(roomB, msgsB));
      });
      const savedA = store.getScrollState(roomA.roomId);
      expect(savedA?.followingTail).toBe(false);
      expect(savedA?.anchorSeq).toBe(12);
      expect(savedA?.anchorOffsetTop).toBe(18);

      // 2. Clamped anchor restore on short Frame-1 slice retries once later batches grow scrollHeight.
      store.saveScrollState(roomClamped.roomId, {
        scrollTop: 240,
        followingTail: false,
        anchorSeq: 59,
        anchorOffsetTop: 20,
      });
      const msgsClamped = makeMessages(100).map((m) => ({
        ...m,
        roomId: roomClamped.roomId,
        seq: m.seq + 9,
        messageId: `clamped-${String(m.seq + 9)}`,
      }));
      // Initial Frame-1 slice only has 20px of scrollable height (520 - 500).
      currentScrollHeight = 520;
      const origGetBoundingClientRect = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function mockRect(this: Element): DOMRect {
        if (this === scroller) return rectOf(0, 500);
        const seqAttr = this.getAttribute("data-group-msg-seq");
        if (seqAttr === "59") {
          // Row 59's content position is 260, so viewport top = 260 - scrollTop.
          return rectOf(260 - scroller.scrollTop, 60);
        }
        return rectOf(0, 60);
      };
      try {
        await act(async () => {
          root.render(renderRoom(roomClamped, msgsClamped));
        });
        expect(scroller.scrollTop).toBe(20);
        // Next rAF hydration batch increases scrollHeight to 1200; pending anchor restore completes.
        currentScrollHeight = 1200;
        const nextTick = [...rafQueue.entries()][0]!;
        rafQueue.delete(nextTick[0]);
        await act(async () => {
          nextTick[1](16);
        });
        expect(scroller.scrollTop).toBe(240);

        // Drain remaining hydration batches so seq=10 is the first visible row.
        while (rafQueue.size > 0) {
          const [id, cb] = [...rafQueue.entries()][0]!;
          rafQueue.delete(id);
          await act(async () => {
            cb(32);
          });
        }

        // 3. User scrolling downward between head-anchor capture and prepend commit must be preserved.
        let prependedHeightShift = 0;
        Element.prototype.getBoundingClientRect = function mockOlderRect(this: Element): DOMRect {
          if (this === scroller) return rectOf(0, 500);
          const seqAttr = this.getAttribute("data-group-msg-seq");
          if (seqAttr === "10") {
            return rectOf(300 + prependedHeightShift - scroller.scrollTop, 60);
          }
          return rectOf(0, 60);
        };
        scroller.scrollTop = 240;
        let loadBtnClicked = false;
        await act(async () => {
          root.render(
            createElement(GroupTimeline, {
              room: roomClamped,
              messages: msgsClamped,
              hasMore: true,
              loadingOlder: false,
              harnessLabelOf: (id) => id,
              groupStore: store,
              onLoadEarlier: () => {
                loadBtnClicked = true;
              },
              onJumpThread: () => {},
              onReply: () => {},
              t,
            }),
          );
        });
        const loadBtn = host.querySelector<HTMLButtonElement>(
          "[data-group-timeline-scroll] button",
        )!;
        act(() => {
          loadBtn.click();
        });
        expect(loadBtnClicked).toBe(true);
        // User scrolls downward +100px (240 -> 340) before the older page commits.
        scroller.scrollTop = 340;
        act(() => {
          scroller.dispatchEvent(new Event("scroll"));
        });
        // Older message seq=9 arrives and shifts content down by +300px without native overflow-anchor.
        prependedHeightShift = 300;
        currentScrollHeight = 1500;
        const olderMsg: GroupMessage = {
          roomId: roomClamped.roomId,
          seq: 9,
          messageId: "clamped-9",
          senderType: "agent",
          senderMemberId: "m-1",
          senderName: "Agent",
          content: "Older history message",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T09:59:00.000Z",
        };
        await act(async () => {
          root.render(
            createElement(GroupTimeline, {
              room: roomClamped,
              messages: [olderMsg, ...msgsClamped],
              hasMore: false,
              loadingOlder: false,
              harnessLabelOf: (id) => id,
              groupStore: store,
              onLoadEarlier: () => {},
              onJumpThread: () => {},
              onReply: () => {},
              t,
            }),
          );
        });
        // Expected scrollTop = 240 (capture) + 100 (user scroll) + 300 (prepended content) = 640.
        expect(scroller.scrollTop).toBe(640);
      } finally {
        Element.prototype.getBoundingClientRect = origGetBoundingClientRect;
      }

      // 4. Downward scroll approaching unmounted tail flushes hydration while keeping reader in place
      // when an earlier user message arrived during bounded mid-history hydration.
      store.saveScrollState(roomDownward.roomId, {
        scrollTop: 500,
        followingTail: false,
        anchorSeq: 50,
        anchorOffsetTop: 20,
      });
      const msgsDownward = makeMessages(100).map((m) => ({ ...m, roomId: roomDownward.roomId }));
      currentScrollHeight = 1600;
      await act(async () => {
        root.render(renderRoom(roomDownward, msgsDownward));
      });
      expect(host.querySelectorAll("[data-group-msg-seq]").length).toBeLessThan(100);
      // New user message arrives while tail is unmounted -> must NOT latch pendingUserScrollRef.
      const msgsDownwardWithUser: GroupMessage[] = [
        ...msgsDownward,
        {
          roomId: roomDownward.roomId,
          seq: 101,
          messageId: "downward-user-101",
          senderType: "user",
          content: "Fresh user message while mid-history",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-06-01T10:09:00.000Z",
        },
      ];
      await act(async () => {
        root.render(renderRoom(roomDownward, msgsDownwardWithUser));
      });
      // Reader scrolls downward into the <600px bottom zone (scrollTop 500 -> 800; distanceToBottom = 300).
      // Tail flushes cleanly without jumping to bottom.
      scroller.scrollTop = 800;
      await act(async () => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(host.querySelectorAll("[data-group-msg-seq]").length).toBe(101);
      expect(scroller.scrollTop).toBe(800);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
    } finally {
      store.dispose();
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("keeps upward reading state in an empty filtered view across filtered-out messages, initializes on first match, and holds store tail trimming while filtered", async () => {
    const aliceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const bobId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const carolId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const room: GroupRoom = {
      roomId: "room-filter-empty",
      title: "Filter Empty Room",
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
      lastSeq: 2,
      members: [
        {
          memberId: aliceId,
          threadId: "thread-alice",
          handle: "alice",
          displayName: "Alice",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 2,
          lastRosterVersion: 1,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
        {
          memberId: bobId,
          threadId: "thread-bob",
          handle: "bob",
          displayName: "Bob",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 2,
          lastRosterVersion: 1,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
        {
          memberId: carolId,
          threadId: "thread-carol",
          handle: "carol",
          displayName: "Carol",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 2,
          lastRosterVersion: 1,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    };

    const makeSenderMsg = (seq: number, memberId: string, name: string): GroupMessage => ({
      roomId: room.roomId,
      seq,
      messageId: `msg-${String(seq)}`,
      senderType: "agent",
      senderMemberId: memberId,
      senderName: name,
      content: `Message ${String(seq)}`,
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-06-01T10:00:00.000Z",
    });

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
    store.saveScrollState(room.roomId, { scrollTop: 3000, followingTail: true });

    const t = ((key: GroupsLocaleKey) =>
      groupsEn[key] ?? String(key)) as TranslateNS<"codexhostGroups">;
    const onFollowingTailChange = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const renderFiltered = (
      msgs: readonly GroupMessage[],
      selectedSenderIds: ReadonlySet<string>,
      hasLiveEntries = true,
    ) =>
      createElement(GroupTimeline, {
        room,
        messages: msgs,
        hasMore: false,
        loadingOlder: false,
        hasLiveEntries,
        harnessLabelOf: (id) => id,
        groupStore: store,
        onLoadEarlier: () => {},
        onJumpThread: () => {},
        onReply: () => {},
        onFollowingTailChange,
        selectedSenderIds,
        t,
      });

    try {
      const initialMsgs = [makeSenderMsg(1, bobId, "Bob"), makeSenderMsg(2, bobId, "Bob")];
      const filterAlice = new Set([aliceId]);
      await act(async () => {
        root.render(renderFiltered(initialMsgs, filterAlice));
      });

      const scroller = host.querySelector<HTMLDivElement>("[data-group-timeline-scroll]")!;
      let currentScrollHeight = 2000;
      Object.defineProperty(scroller, "scrollHeight", {
        get: () => currentScrollHeight,
        configurable: true,
      });
      Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true });

      // Simulate scrolling up through Alice's live streaming reply while no historical message matches Alice.
      scroller.scrollTop = 1500;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      scroller.scrollTop = 400;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);

      // Filtered-out message from Bob arrives: must NOT re-initialize the view or re-enable tail follow.
      onFollowingTailChange.mockClear();
      const withBob3 = [...initialMsgs, makeSenderMsg(3, bobId, "Bob")];
      await act(async () => {
        root.render(renderFiltered(withBob3, filterAlice));
      });
      expect(scroller.scrollTop).toBe(400);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);
      expect(onFollowingTailChange).not.toHaveBeenCalledWith(true);

      // Alice's first matching historical message commits: upward reading state stays preserved.
      const withAlice4 = [...withBob3, makeSenderMsg(4, aliceId, "Alice")];
      await act(async () => {
        root.render(renderFiltered(withAlice4, filterAlice, false));
      });
      expect(scroller.scrollTop).toBe(400);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(false);

      // Switching to filter Carol (also empty initially, user stays at tail) initializes to tail on first match.
      const filterCarol = new Set([carolId]);
      await act(async () => {
        root.render(renderFiltered(withAlice4, filterCarol, false));
      });
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);
      currentScrollHeight = 1400;
      const withCarol5 = [...withAlice4, makeSenderMsg(5, carolId, "Carol")];
      await act(async () => {
        root.render(renderFiltered(withCarol5, filterCarol, false));
      });
      expect(scroller.scrollTop).toBe(1400);
      expect(scroller.hasAttribute("data-group-following-tail")).toBe(true);

      // Active filter holds inactive tail shrinking even when unfiltered scrollState has followingTail=true.
      const manyMsgs = Array.from({ length: 120 }, (_, i) => makeSenderMsg(i + 1, bobId, "Bob"));
      store.store.update((draft) => {
        draft.messagesByRoom = { ...draft.messagesByRoom, [room.roomId]: manyMsgs };
        draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [room.roomId]: false };
      });
      await act(async () => {
        root.render(renderFiltered(manyMsgs, filterCarol, false));
      });
      store.handleGroupPanelActive(false);
      expect(store.store.getSnapshot().messagesByRoom[room.roomId]?.length).toBe(120);
      expect(store.getScrollState(room.roomId)).toEqual({ scrollTop: 3000, followingTail: true });

      // Clearing the filter restores original tail-trimming policy.
      await act(async () => {
        root.render(renderFiltered(manyMsgs, new Set(), false));
      });
      store.handleGroupPanelActive(false);
      expect(store.store.getSnapshot().messagesByRoom[room.roomId]?.length).toBe(80);
      expect(store.store.getSnapshot().hasMoreByRoom[room.roomId]).toBe(true);
    } finally {
      store.dispose();
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
