import { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import { describe, expect, it } from "vitest";
import { deriveThreadForest, type SessionNode, type SessionRowState } from "../src/client/tree.ts";

function makeSummary(
  key: string,
  options?: {
    readonly title?: string;
    readonly parent?: string | null;
    readonly running?: boolean;
    readonly updatedAt?: number;
    readonly retainedBy?: SessionSummary["retainedBy"];
  },
): SessionSummary {
  const sid = SessionId(key);
  return {
    id: sid,
    title: options?.title ?? key,
    displayTitle: options?.title ?? key,
    running: options?.running ?? false,
    blank: false,
    retainedBy: options?.retainedBy ?? {},
    updatedAt: options?.updatedAt ?? 1_000,
    projectionValues: {
      threadTreeParent: options?.parent ?? null,
      threadReference: { hostId: "local" },
    },
  };
}

function makeList(rows: readonly SessionSummary[]): SessionListState {
  return {
    ids: rows.map((row) => row.id),
    byId: Object.fromEntries(rows.map((row) => [row.id, row])),
    phase: "ready",
    projectionsBySession: {},
  };
}

const DEFAULT_ROW_STATE: SessionRowState = {
  pinnedSessionIds: [],
  archivedSessionIds: [],
  archivedFilter: "default",
};

describe("deriveThreadForest per-session memoization", () => {
  it("preserves exact SessionNode references for unchanged roots and children across list and status updates", () => {
    const cache = new Map<SessionId, SessionNode>();
    const r1 = makeSummary("root-1", { updatedAt: 100 });
    const r2 = makeSummary("root-2", { updatedAt: 200 });
    const child2 = makeSummary("child-2", { parent: "root-2", updatedAt: 250 });
    const r3 = makeSummary("root-3", { updatedAt: 300 });

    const list1 = makeList([r1, r2, child2, r3]);
    const statuses1: SessionStatusSnapshot = new Map();
    const forest1 = deriveThreadForest(list1, DEFAULT_ROW_STATE, statuses1, undefined, cache);
    const byId1 = new Map(forest1.map((node) => [node.id, node]));

    // 1. Switching mainView updates retainedBy on r1 and r3, leaving all SessionNode fields identical.
    const list2 = makeList([
      makeSummary("root-1", { updatedAt: 100, retainedBy: { mainView: 1 } }),
      r2,
      child2,
      makeSummary("root-3", { updatedAt: 300, retainedBy: {} }),
    ]);
    const forest2 = deriveThreadForest(list2, DEFAULT_ROW_STATE, statuses1, undefined, cache);
    const byId2 = new Map(forest2.map((node) => [node.id, node]));

    expect(byId2.get(SessionId("root-1"))).toBe(byId1.get(SessionId("root-1")));
    expect(byId2.get(SessionId("root-2"))).toBe(byId1.get(SessionId("root-2")));
    expect(byId2.get(SessionId("root-2"))?.tree?.children[0]).toBe(
      byId1.get(SessionId("root-2"))?.tree?.children[0],
    );
    expect(byId2.get(SessionId("root-3"))).toBe(byId1.get(SessionId("root-3")));

    // 2. Changing only root-1's running status replaces ONLY root-1; root-2 (with child) & root-3 stay ===.
    const statuses2: SessionStatusSnapshot = new Map([
      [
        SessionId("root-1"),
        { running: true, completionUnread: false } as unknown as SessionStatusSnapshot extends Map<
          unknown,
          infer V
        >
          ? V
          : never,
      ],
    ]);
    const forest3 = deriveThreadForest(list2, DEFAULT_ROW_STATE, statuses2, undefined, cache);
    const byId3 = new Map(forest3.map((node) => [node.id, node]));

    expect(byId3.get(SessionId("root-1"))).not.toBe(byId2.get(SessionId("root-1")));
    expect(byId3.get(SessionId("root-1"))?.running).toBe(true);
    expect(byId3.get(SessionId("root-2"))).toBe(byId2.get(SessionId("root-2")));
    expect(byId3.get(SessionId("root-2"))?.tree?.children[0]).toBe(
      byId2.get(SessionId("root-2"))?.tree?.children[0],
    );
    expect(byId3.get(SessionId("root-3"))).toBe(byId2.get(SessionId("root-3")));
  });

  it("also preserves unchanged SessionNode references via default cache when called without explicit cache", () => {
    const list1 = makeList([
      makeSummary("default-a", { updatedAt: 10 }),
      makeSummary("default-b", { updatedAt: 20 }),
    ]);
    const first = deriveThreadForest(list1, DEFAULT_ROW_STATE, new Map());

    const list2 = makeList([
      makeSummary("default-a", { updatedAt: 10, title: "Renamed A" }),
      makeSummary("default-b", { updatedAt: 20 }),
    ]);
    const second = deriveThreadForest(list2, DEFAULT_ROW_STATE, new Map());

    expect(second[0]).not.toBe(first[0]);
    expect(second[0]?.title).toBe("Renamed A");
    expect(second[1]).toBe(first[1]);
  });
});
