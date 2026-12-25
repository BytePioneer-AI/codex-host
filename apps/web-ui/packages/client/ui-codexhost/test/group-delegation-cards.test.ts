import type {
  GroupMember,
  GroupMessage,
  GroupRoom,
  WatchSetProgress,
} from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { describe, expect, it } from "vitest";
import {
  buildGroupDelegationCards,
  formatDelegationDuration,
  GroupDelegationUiState,
  pruneStandaloneDelegationAnchors,
  resolveWatchSetMemberSessionId,
  syncStandaloneDelegationAnchors,
  type StandaloneDelegationAnchorState,
} from "../src/client/groups/group-delegation-cards.ts";
import { isMemberHostOffline, remoteSessionHostIdOf } from "../src/client/groups/derive.ts";
import type { GroupDelegatedThreadItem } from "../src/client/groups/subsessions.ts";

const LEAD: GroupMember = {
  memberId: "lead",
  handle: "lead",
  displayName: "Lead",
  harnessId: "codex",
  threadId: "thread-lead",
  status: "active",
  showInSidebar: false,
  lastDeliveredSeq: 1,
  lastRosterVersion: 1,
  lastMemoryVersion: 0,
  joinedAtSeq: 0,
  createdAt: "2026-12-24T06:00:00.000Z",
};

const ROOM: Pick<GroupRoom, "lightweightMode" | "leaderMemberId" | "members" | "remote"> = {
  lightweightMode: true,
  leaderMemberId: "lead",
  members: [LEAD],
  remote: undefined,
};

const msg = (seq: number, iso: string): GroupMessage =>
  ({
    roomId: "room",
    messageId: `m${seq}`,
    seq,
    senderType: seq % 2 === 1 ? "user" : "agent",
    senderMemberId: seq % 2 === 0 ? "lead" : undefined,
    content: `msg ${seq}`,
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: iso,
  }) as GroupMessage;

const subItem = (
  threadId: string,
  overrides: Partial<GroupDelegatedThreadItem> = {},
): GroupDelegatedThreadItem => ({
  threadId: threadId as SessionId,
  title: `Task ${threadId}`,
  status: "completed",
  updatedAt: Date.parse("2026-12-24T06:02:00.000Z"),
  member: LEAD,
  memberId: "lead",
  displayName: "Lead",
  harnessId: "claude-code",
  depth: 1,
  ...overrides,
});

describe("group delegation cards", () => {
  it("returns empty when lightweight mode or leader mode is off", () => {
    const ws: WatchSetProgress = {
      watchSetId: "ws-1",
      revision: 1,
      completedCount: 1,
      startedAt: Date.parse("2026-12-24T06:01:30.000Z"),
      updatedAt: Date.parse("2026-12-24T06:02:00.000Z"),
      deliveryState: "delivered",
      members: [
        {
          threadId: "t1",
          label: "Build API",
          state: "completed",
          lastObservedAt: "2026-12-24T06:02:00.000Z",
        },
      ],
    };
    expect(
      buildGroupDelegationCards({
        room: { ...ROOM, lightweightMode: undefined },
        watchSets: [ws],
        delegatedItems: [],
        timelineRows: [msg(1, "2026-12-24T06:01:00.000Z")],
      }).cards,
    ).toHaveLength(0);
    expect(
      buildGroupDelegationCards({
        room: { ...ROOM, leaderMemberId: undefined },
        watchSets: [ws],
        delegatedItems: [],
        timelineRows: [msg(1, "2026-12-24T06:01:00.000Z")],
      }).cards,
    ).toHaveLength(0);
  });

  it("orders items by attention priority, deduplicates across sources, and sets defaultExpanded", () => {
    const startedAt = Date.parse("2026-12-24T06:01:30.000Z");
    const ws: WatchSetProgress = {
      watchSetId: "ws-attn",
      revision: 3,
      completedCount: 1,
      startedAt,
      updatedAt: startedAt + 30_000,
      deliveryState: "watching",
      members: [
        {
          threadId: "t-done",
          label: "Audit done",
          state: "completed",
          lastObservedAt: "2026-12-24T06:01:45.000Z",
          startedAt,
        },
        {
          threadId: "t-run",
          label: "Run tests",
          state: "running",
          lastObservedAt: null,
          startedAt,
        },
        {
          threadId: "t-fail",
          label: "Migrate schema",
          state: "failed",
          lastObservedAt: "2026-12-24T06:01:55.000Z",
          startedAt,
        },
        {
          threadId: "t-ask",
          label: "Confirm API shape",
          state: "needsInput",
          lastObservedAt: "2026-12-24T06:01:50.000Z",
          startedAt,
        },
      ],
    };

    const result = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [ws],
      delegatedItems: [
        subItem("t-ask", {
          title: "Confirm public API shape",
          status: "needsYou",
          pendingKind: "question",
        }),
        subItem("t-done", { title: "Audit finished" }),
      ],
      timelineRows: [msg(1, "2026-12-24T06:01:00.000Z")],
      nowMs: startedAt + 42_000,
    });

    expect(result.cards).toHaveLength(1);
    const card = result.cards[0]!;
    expect(card.items.map((item) => item.threadId)).toEqual(["t-ask", "t-fail", "t-run", "t-done"]);
    expect(card.items[0]?.title).toBe("Confirm public API shape");
    expect(card.items[0]?.pendingKind).toBe("question");
    expect(card.tone).toBe("warning");
    expect(card.defaultExpanded).toBe(true);
    expect(card.firstNeedsInputThreadId).toBe("t-ask");
    expect(card.durationMs).toBe(42_000);
    expect(result.trailingCards).toHaveLength(1);
    expect(result.byAfterMessageId.size).toBe(0);
  });

  it("anchors settled historical batches inline between user request and leader synthesis", () => {
    const tUser1 = "2026-12-24T06:01:00.000Z";
    const tLead1 = "2026-12-24T06:03:00.000Z";
    const tUser2 = "2026-12-24T06:05:00.000Z";

    const settled: WatchSetProgress = {
      watchSetId: "ws-settled",
      revision: 2,
      completedCount: 2,
      startedAt: Date.parse("2026-12-24T06:01:20.000Z"),
      updatedAt: Date.parse("2026-12-24T06:02:40.000Z"),
      deliveryState: "delivered",
      members: [
        {
          threadId: "t1",
          label: "Frontend",
          state: "completed",
          lastObservedAt: "2026-12-24T06:02:20.000Z",
        },
        {
          threadId: "t2",
          label: "Tests",
          state: "completed",
          lastObservedAt: "2026-12-24T06:02:40.000Z",
        },
      ],
    };

    const standaloneRunning = subItem("t-live", {
      title: "Benchmark latency",
      status: "running",
      updatedAt: Date.parse("2026-12-24T06:05:30.000Z"),
    });

    const result = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [settled],
      delegatedItems: [standaloneRunning],
      timelineRows: [msg(1, tUser1), msg(2, tLead1), msg(3, tUser2)],
      nowMs: Date.parse("2026-12-24T06:06:00.000Z"),
    });

    expect(result.cards).toHaveLength(2);
    const anchored = result.byAfterMessageId.get("m1");
    expect(anchored?.map((c) => c.id)).toEqual(["watch-set:ws-settled"]);
    expect(anchored?.[0]?.reportedToLeader).toBe(true);
    expect(anchored?.[0]?.defaultExpanded).toBe(false);
    expect(anchored?.[0]?.tone).toBe("done");
    expect(result.trailingCards.map((c) => c.id)).toEqual(["delegated:t-live"]);
    expect(result.trailingCards[0]?.defaultExpanded).toBe(false);
    // Standalone delegated threads have only mutable updatedAt, so duration and item startedAt stay omitted.
    expect(result.trailingCards[0]?.durationMs).toBeUndefined();
    expect(result.trailingCards[0]?.items[0]?.startedAt).toBeUndefined();
    expect(result.trailingCards[0]?.items[0]?.durationMs).toBeUndefined();

    // Adopted WatchSets reconstruct start times from lastObservedAt (delta = 0ms); omit "0s".
    const adopted = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [
        {
          ...settled,
          watchSetId: "ws-adopted",
          members: [
            {
              threadId: "t-adopted",
              label: "Adopted item",
              state: "completed",
              startedAt: Date.parse("2026-12-24T06:02:20.000Z"),
              lastObservedAt: "2026-12-24T06:02:20.000Z",
            },
          ],
        },
      ],
      delegatedItems: [],
      timelineRows: [msg(1, tUser1)],
    });
    expect(adopted.cards[0]?.items[0]?.durationMs).toBeUndefined();
  });

  it("formats compact durations cleanly", () => {
    expect(formatDelegationDuration(undefined)).toBeUndefined();
    expect(formatDelegationDuration(9_400)).toBe("9s");
    expect(formatDelegationDuration(85_000)).toBe("1m 25s");
    expect(formatDelegationDuration(120_000)).toBe("2m");
    expect(formatDelegationDuration(3_720_000)).toBe("1h 2m");
  });

  it("projects remote WatchSet identities, preserves settled snapshots, and surfaces reused-thread needsYou", () => {
    const remoteClientId = resolveWatchSetMemberSessionId({
      threadId: "child-remote",
      hostId: "remote-peer:lab",
    });
    expect(remoteClientId).not.toBe("child-remote");
    expect(remoteClientId.startsWith("web-remote:")).toBe(true);
    expect(remoteSessionHostIdOf(remoteClientId)).toBe("remote-peer:lab");

    const settled: WatchSetProgress = {
      watchSetId: "ws-remote-settled",
      revision: 2,
      completedCount: 1,
      startedAt: Date.parse("2026-12-24T06:01:20.000Z"),
      updatedAt: Date.parse("2026-12-24T06:02:00.000Z"),
      deliveryState: "delivered",
      members: [
        {
          threadId: "child-remote",
          hostId: "remote-peer:lab",
          label: "Remote build",
          state: "completed",
          lastObservedAt: "2026-12-24T06:02:00.000Z",
        },
      ],
    };

    // A later `thread send` turn on the same remote child triggers `needsYou`: keep the settled
    // historical wave's completed snapshot intact while surfacing the new follow-up question at tail.
    const reusedChild = subItem(remoteClientId, {
      hostId: "remote-peer:lab",
      title: "Remote build (revised)",
      status: "needsYou",
      pendingKind: "question",
      updatedAt: Date.parse("2026-12-24T06:04:00.000Z"),
    });

    const result = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [settled],
      delegatedItems: [reusedChild],
      timelineRows: [msg(1, "2026-12-24T06:01:00.000Z"), msg(2, "2026-12-24T06:03:00.000Z")],
      nowMs: Date.parse("2026-12-24T06:05:00.000Z"),
    });

    expect(result.cards).toHaveLength(2);
    const historical = result.byAfterMessageId.get("m1")?.[0];
    expect(historical?.id).toBe("watch-set:ws-remote-settled");
    expect(historical?.reportedToLeader).toBe(true);
    expect(historical?.tone).toBe("done");
    expect(historical?.defaultExpanded).toBe(false);
    expect(historical?.items[0]?.threadId).toBe(remoteClientId);
    expect(historical?.items[0]?.hostId).toBe("remote-peer:lab");
    expect(historical?.items[0]?.state).toBe("completed");
    expect(historical?.items[0]?.pendingKind).toBeUndefined();

    expect(result.trailingCards.map((c) => c.id)).toEqual([`delegated:${remoteClientId}`]);
    const followUp = result.trailingCards[0]!;
    expect(followUp.tone).toBe("warning");
    expect(followUp.defaultExpanded).toBe(true);
    expect(followUp.firstNeedsInputThreadId).toBe(remoteClientId);
    expect(followUp.durationMs).toBeUndefined();
    expect(followUp.items[0]?.state).toBe("needsInput");
    expect(followUp.items[0]?.pendingKind).toBe("question");

    // When the child stays completed (no new turn), deduplication avoids a second completed card.
    const settledOnly = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [settled],
      delegatedItems: [
        subItem(remoteClientId, {
          hostId: "remote-peer:lab",
          status: "completed",
          updatedAt: Date.parse("2026-12-24T06:02:00.000Z"),
        }),
      ],
      timelineRows: [msg(1, "2026-12-24T06:01:00.000Z"), msg(2, "2026-12-24T06:03:00.000Z")],
    });
    expect(settledOnly.cards).toHaveLength(1);
    expect(settledOnly.trailingCards).toHaveLength(0);

    // When a settled wave itself already carries the `needsInput` prompt, do not duplicate it.
    const settledNeedsInput = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [
        {
          ...settled,
          watchSetId: "ws-needs-input",
          members: [{ ...settled.members[0]!, state: "needsInput" }],
        },
      ],
      delegatedItems: [reusedChild],
      timelineRows: [msg(1, "2026-12-24T06:01:00.000Z"), msg(2, "2026-12-24T06:03:00.000Z")],
    });
    expect(settledNeedsInput.cards).toHaveLength(1);
    expect(settledNeedsInput.cards[0]?.firstNeedsInputThreadId).toBe(remoteClientId);

    // Offline detection also covers member-less delegated preview targets on remote peers.
    const offlinePeers = new Map([
      [
        "remote-peer:lab",
        { hostId: "remote-peer:lab", displayName: "Lab", state: "offline", online: false },
      ],
    ]);
    expect(
      isMemberHostOffline(
        { threadId: remoteClientId, hostId: "remote-peer:lab" },
        ROOM,
        undefined,
        offlinePeers,
      ),
    ).toBe(true);
    expect(
      isMemberHostOffline(
        { threadId: "local-child", hostId: undefined },
        ROOM,
        undefined,
        offlinePeers,
      ),
    ).toBe(false);
  });

  it("keeps pendingDelivery and inFlight WatchSet waves at the timeline tail until delivered", () => {
    const base: WatchSetProgress = {
      watchSetId: "ws-pending-report",
      revision: 2,
      completedCount: 1,
      startedAt: Date.parse("2026-12-24T06:01:20.000Z"),
      updatedAt: Date.parse("2026-12-24T06:02:00.000Z"),
      deliveryState: "pendingDelivery",
      members: [
        {
          threadId: "t1",
          label: "Audit",
          state: "completed",
          lastObservedAt: "2026-12-24T06:02:00.000Z",
        },
      ],
    };
    const rows = [msg(1, "2026-12-24T06:01:00.000Z"), msg(2, "2026-12-24T06:03:00.000Z")];

    for (const deliveryState of ["pendingDelivery", "inFlight"] as const) {
      const placed = buildGroupDelegationCards({
        room: ROOM,
        watchSets: [{ ...base, deliveryState }],
        delegatedItems: [],
        timelineRows: rows,
      });
      expect(placed.trailingCards.map((c) => c.id)).toEqual(["watch-set:ws-pending-report"]);
      expect(placed.byAfterMessageId.size).toBe(0);
      expect(placed.trailingCards[0]?.reportedToLeader).toBe(false);
    }

    const delivered = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [{ ...base, deliveryState: "delivered" }],
      delegatedItems: [],
      timelineRows: rows,
    });
    expect(delivered.trailingCards).toHaveLength(0);
    expect(delivered.byAfterMessageId.get("m1")?.map((c) => c.id)).toEqual([
      "watch-set:ws-pending-report",
    ]);
    expect(delivered.byAfterMessageId.get("m1")?.[0]?.reportedToLeader).toBe(true);
  });

  it("clears stale needsInput on delivered waves once answered, retains newer reused-turn outcomes, and freezes standalone anchors", () => {
    const rows = [
      msg(1, "2026-12-24T06:01:00.000Z"),
      msg(2, "2026-12-24T06:03:00.000Z"),
      msg(3, "2026-12-24T06:05:00.000Z"),
    ];

    // 1. Delivered WatchSet ended on needsInput, then user answered and child resumed running:
    // historical wave loses active warning/CTA and anchors inline, while live running card sits at tail.
    const answeredWave: WatchSetProgress = {
      watchSetId: "ws-answered",
      revision: 2,
      completedCount: 0,
      startedAt: Date.parse("2026-12-24T06:01:20.000Z"),
      updatedAt: Date.parse("2026-12-24T06:02:00.000Z"),
      deliveryState: "delivered",
      members: [
        {
          threadId: "t-reused",
          label: "Build step",
          state: "needsInput",
          lastObservedAt: "2026-12-24T06:02:00.000Z",
        },
      ],
    };
    const answeredKeys = new Set<string>();
    const afterAnswer = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [answeredWave],
      delegatedItems: [
        subItem("t-reused", {
          status: "running",
          updatedAt: Date.parse("2026-12-24T06:04:00.000Z"),
        }),
      ],
      timelineRows: rows,
      answeredNeedsInputKeys: answeredKeys,
    });
    expect(afterAnswer.cards).toHaveLength(2);
    const histAnswered = afterAnswer.byAfterMessageId.get("m1")?.[0];
    expect(histAnswered?.id).toBe("watch-set:ws-answered");
    expect(histAnswered?.counts.needsInput).toBe(0);
    expect(histAnswered?.firstNeedsInputThreadId).toBeUndefined();
    expect(histAnswered?.defaultExpanded).toBe(false);
    expect(histAnswered?.items[0]?.staleNeedsInput).toBe(true);
    expect(afterAnswer.trailingCards.map((c) => c.id)).toEqual(["delegated:t-reused"]);
    expect(afterAnswer.trailingCards[0]?.counts.running).toBe(1);

    // A subsequent `needsYou` on the same reused thread must NOT reactivate the answered historical
    // wave; instead the historical wave stays answered while the new prompt surfaces at the tail.
    const laterQuestion = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [answeredWave],
      delegatedItems: [
        subItem("t-reused", {
          status: "needsYou",
          pendingKind: "approval",
          updatedAt: Date.parse("2026-12-24T06:04:30.000Z"),
        }),
      ],
      timelineRows: rows,
      answeredNeedsInputKeys: answeredKeys,
    });
    expect(laterQuestion.byAfterMessageId.get("m1")?.[0]?.items[0]?.staleNeedsInput).toBe(true);
    expect(laterQuestion.byAfterMessageId.get("m1")?.[0]?.counts.needsInput).toBe(0);
    expect(laterQuestion.trailingCards.map((c) => c.id)).toEqual(["delegated:t-reused"]);
    expect(laterQuestion.trailingCards[0]?.firstNeedsInputThreadId).toBe("t-reused");
    expect(laterQuestion.trailingCards[0]?.counts.needsInput).toBe(1);

    // Bounded per-room LRU state retains standalone anchors across room switches and evicts oldest.
    const uiState = new GroupDelegationUiState(2);
    syncStandaloneDelegationAnchors(uiState.getStandaloneAnchors("room-a"), [
      subItem("t-room-a", { status: "running", updatedAt: Date.parse("2026-12-24T06:01:30.000Z") }),
    ]);
    uiState.getStandaloneAnchors("room-b");
    expect(uiState.getStandaloneAnchors("room-a").get("t-room-a")?.anchorAt).toBe(
      Date.parse("2026-12-24T06:01:30.000Z"),
    );
    uiState.getStandaloneAnchors("room-c");
    expect(uiState.hasRoom("room-b")).toBe(false);
    expect(uiState.hasRoom("room-a")).toBe(true);

    // 2. Reused thread after a settled completed WatchSet finishes with `failed` or a newer `completed`:
    // both new-turn terminal outcomes stay surfaced without overwriting the historical wave.
    const completedWave: WatchSetProgress = {
      watchSetId: "ws-done-earlier",
      revision: 2,
      completedCount: 1,
      startedAt: Date.parse("2026-12-24T06:01:20.000Z"),
      updatedAt: Date.parse("2026-12-24T06:02:00.000Z"),
      deliveryState: "delivered",
      members: [
        {
          threadId: "t-follow",
          label: "Initial run",
          state: "completed",
          lastObservedAt: "2026-12-24T06:02:00.000Z",
        },
      ],
    };
    const reusedFailed = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [completedWave],
      delegatedItems: [
        subItem("t-follow", {
          status: "failed",
          updatedAt: Date.parse("2026-12-24T06:02:02.000Z"),
        }),
      ],
      timelineRows: rows,
    });
    expect(reusedFailed.cards).toHaveLength(2);
    expect(reusedFailed.cards.find((c) => c.id === "delegated:t-follow")?.tone).toBe("error");
    expect(reusedFailed.cards.find((c) => c.id === "watch-set:ws-done-earlier")?.tone).toBe("done");

    const reusedCompleted = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [completedWave],
      delegatedItems: [
        subItem("t-follow", {
          status: "completed",
          updatedAt: Date.parse("2026-12-24T06:04:00.000Z"),
        }),
      ],
      timelineRows: rows,
    });
    expect(reusedCompleted.cards).toHaveLength(2);
    expect(reusedCompleted.byAfterMessageId.get("m1")?.map((c) => c.id)).toEqual([
      "watch-set:ws-done-earlier",
    ]);
    expect(reusedCompleted.byAfterMessageId.get("m2")?.map((c) => c.id)).toEqual([
      "delegated:t-follow",
    ]);

    // 3. Turn-aware standalone anchors freeze across non-active `updatedAt` bumps within the same
    // turn, yet refresh when a previously completed standalone thread starts a new active turn.
    const anchorState = new Map<string, StandaloneDelegationAnchorState>();
    const firstTurnDone = [
      subItem("t-standalone", {
        status: "completed",
        updatedAt: Date.parse("2026-12-24T06:02:00.000Z"),
      }),
    ];
    let anchors = syncStandaloneDelegationAnchors(anchorState, firstTurnDone);
    const firstPlaced = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [],
      delegatedItems: firstTurnDone,
      timelineRows: rows,
      standaloneAnchorAtByThreadId: anchors,
    });
    pruneStandaloneDelegationAnchors(anchorState, firstPlaced.cards);
    expect(firstPlaced.byAfterMessageId.get("m1")?.map((c) => c.id)).toEqual([
      "delegated:t-standalone",
    ]);
    // Standalone completed threads have no WatchSet delivery receipt, so they show completed rather than reported.
    expect(firstPlaced.byAfterMessageId.get("m1")?.[0]?.tone).toBe("done");
    expect(firstPlaced.byAfterMessageId.get("m1")?.[0]?.reportedToLeader).toBe(false);

    // Non-active `updatedAt` bump while still completed keeps the card anchored after m1.
    const bumpedSameTurn = [
      subItem("t-standalone", {
        status: "completed",
        updatedAt: Date.parse("2026-12-24T06:08:00.000Z"),
      }),
    ];
    anchors = syncStandaloneDelegationAnchors(anchorState, bumpedSameTurn);
    const bumpedPlaced = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [],
      delegatedItems: bumpedSameTurn,
      timelineRows: rows,
      standaloneAnchorAtByThreadId: anchors,
    });
    expect(bumpedPlaced.trailingCards).toHaveLength(0);
    expect(bumpedPlaced.byAfterMessageId.get("m1")?.map((c) => c.id)).toEqual([
      "delegated:t-standalone",
    ]);

    // Reusing the completed thread for a new turn (`running` at 06:06 -> `completed` at 06:07)
    // refreshes its anchor so the settled follow-up anchors after m3 (06:05) rather than m1.
    const secondTurnRunning = [
      subItem("t-standalone", {
        status: "running",
        updatedAt: Date.parse("2026-12-24T06:06:00.000Z"),
      }),
    ];
    anchors = syncStandaloneDelegationAnchors(anchorState, secondTurnRunning);
    const runningPlaced = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [],
      delegatedItems: secondTurnRunning,
      timelineRows: rows,
      standaloneAnchorAtByThreadId: anchors,
    });
    expect(runningPlaced.trailingCards.map((c) => c.id)).toEqual(["delegated:t-standalone"]);

    const rowsWithFollowUp = [...rows, msg(4, "2026-12-24T06:08:00.000Z")];
    const secondTurnDone = [
      subItem("t-standalone", {
        status: "completed",
        updatedAt: Date.parse("2026-12-24T06:07:00.000Z"),
      }),
    ];
    anchors = syncStandaloneDelegationAnchors(anchorState, secondTurnDone);
    const secondPlaced = buildGroupDelegationCards({
      room: ROOM,
      watchSets: [],
      delegatedItems: secondTurnDone,
      timelineRows: rowsWithFollowUp,
      standaloneAnchorAtByThreadId: anchors,
    });
    expect(secondPlaced.trailingCards).toHaveLength(0);
    expect(secondPlaced.byAfterMessageId.get("m3")?.map((c) => c.id)).toEqual([
      "delegated:t-standalone",
    ]);
    expect(secondPlaced.byAfterMessageId.get("m3")?.[0]?.tone).toBe("done");
    expect(secondPlaced.byAfterMessageId.get("m3")?.[0]?.reportedToLeader).toBe(false);
  });
});
