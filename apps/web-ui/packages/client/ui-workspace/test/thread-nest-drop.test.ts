import { describe, expect, it } from "vitest";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import {
  canAttachSessionToParent,
  canDragSessionForNest,
  rowDropZone,
} from "../src/client/rows/thread-nest-drop.ts";

function makeList(
  entries: Array<{
    id: string;
    parentId?: string | null;
    blank?: boolean;
    origin?: string;
    remoteHostId?: string;
  }>,
): SessionListState {
  const byId = Object.fromEntries(
    entries.map((entry) => [
      SessionId(entry.id),
      {
        id: SessionId(entry.id),
        title: entry.id,
        blank: entry.blank ?? false,
        running: false,
        updatedAt: 100,
        origin: entry.origin,
        retainedBy: {},
        projectionValues: {
          threadTreeParent: entry.parentId ?? null,
          ...(entry.remoteHostId
            ? {
                remoteHost: {
                  hostId: entry.remoteHostId,
                  displayName: "Remote",
                  state: "connected",
                },
              }
            : {}),
        },
      },
    ]),
  ) as unknown as SessionListState["byId"];
  return {
    phase: "ready",
    ids: entries.map((entry) => SessionId(entry.id)),
    byId,
    projectionsBySession: {},
    hasMore: false,
  } as unknown as SessionListState;
}

describe("rowDropZone", () => {
  const rect = { top: 100, height: 40 };

  it("splits reorder+nest rows into 25% before, 50% under, and 25% after", () => {
    expect(rowDropZone(104, rect, true, true)).toBe("before");
    expect(rowDropZone(112, rect, true, true)).toBe("under");
    expect(rowDropZone(120, rect, true, true)).toBe("under");
    expect(rowDropZone(129, rect, true, true)).toBe("under");
    expect(rowDropZone(135, rect, true, true)).toBe("after");
  });

  it("uses 100% of the row for nesting when reorder is inactive, and 50/50 for reorder-only", () => {
    expect(rowDropZone(101, rect, false, true)).toBe("under");
    expect(rowDropZone(139, rect, false, true)).toBe("under");
    expect(rowDropZone(118, rect, true, false)).toBe("before");
    expect(rowDropZone(122, rect, true, false)).toBe("after");
    expect(rowDropZone(120, rect, false, false)).toBeNull();
  });
});

describe("canAttachSessionToParent", () => {
  const list = makeList([
    { id: "root-a" },
    { id: "root-b" },
    { id: "child-a", parentId: "root-a" },
    { id: "grandchild-a", parentId: "child-a" },
    { id: "archived" },
    { id: "draft", blank: true },
    { id: "subagent", origin: "subagent" },
    { id: "remote-1", remoteHostId: "remote-peer:peer-1" },
  ]);
  const archivedSet = new Set([SessionId("archived")]);

  it("allows valid local nesting and reparenting across depths", () => {
    expect(canDragSessionForNest({ sessionId: SessionId("root-b"), list, archivedSet })).toBe(true);
    expect(canDragSessionForNest({ sessionId: SessionId("child-a"), list, archivedSet })).toBe(
      true,
    );
    expect(
      canAttachSessionToParent({
        sourceId: SessionId("root-b"),
        targetId: SessionId("root-a"),
        list,
        archivedSet,
      }),
    ).toBe(true);
    expect(
      canAttachSessionToParent({
        sourceId: SessionId("child-a"),
        targetId: SessionId("root-b"),
        list,
        archivedSet,
      }),
    ).toBe(true);
    expect(
      canAttachSessionToParent({
        sourceId: SessionId("root-b"),
        targetId: SessionId("child-a"),
        list,
        archivedSet,
      }),
    ).toBe(true);
  });

  it("rejects self, direct-parent no-op (unless lifted in a custom section), cycles, and ineligible rows", () => {
    // Self
    expect(
      canAttachSessionToParent({
        sourceId: SessionId("root-a"),
        targetId: SessionId("root-a"),
        list,
        archivedSet,
      }),
    ).toBe(false);
    // Already a direct child of root-a -> no-op unless lifted in a custom section
    expect(
      canAttachSessionToParent({
        sourceId: SessionId("child-a"),
        targetId: SessionId("root-a"),
        list,
        archivedSet,
      }),
    ).toBe(false);
    expect(
      canAttachSessionToParent({
        sourceId: SessionId("child-a"),
        targetId: SessionId("root-a"),
        list,
        archivedSet,
        sectionedSet: new Set([SessionId("child-a")]),
      }),
    ).toBe(true);
    // Ancestor under own descendant -> cycle
    expect(
      canAttachSessionToParent({
        sourceId: SessionId("root-a"),
        targetId: SessionId("child-a"),
        list,
        archivedSet,
      }),
    ).toBe(false);
    expect(
      canAttachSessionToParent({
        sourceId: SessionId("root-a"),
        targetId: SessionId("grandchild-a"),
        list,
        archivedSet,
      }),
    ).toBe(false);
    // Archived, blank, native subagent, remote
    for (const invalid of ["archived", "draft", "subagent", "remote-1"]) {
      expect(canDragSessionForNest({ sessionId: SessionId(invalid), list, archivedSet })).toBe(
        false,
      );
      expect(
        canAttachSessionToParent({
          sourceId: SessionId(invalid),
          targetId: SessionId("root-a"),
          list,
          archivedSet,
        }),
      ).toBe(false);
      expect(
        canAttachSessionToParent({
          sourceId: SessionId("root-a"),
          targetId: SessionId(invalid),
          list,
          archivedSet,
        }),
      ).toBe(false);
    }
  });
});
