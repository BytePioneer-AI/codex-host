import { describe, expect, it } from "vitest";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  SessionPendingInteraction,
  SessionStatus,
  SessionStatusSnapshot,
} from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { selectPendingNeedsYouSessions } from "../src/client/MobileNeedsYouBar.tsx";

function makeSummary(
  id: string,
  options: {
    readonly title?: string;
    readonly displayTitle?: string;
    readonly blank?: boolean;
    readonly mainView?: boolean;
    readonly updatedAt?: number;
  } = {},
): SessionSummary {
  return {
    id: id as SessionId,
    title: options.title,
    displayTitle: options.displayTitle ?? options.title ?? id,
    blank: options.blank ?? false,
    running: false,
    updatedAt: options.updatedAt ?? 1000,
    retainedBy: options.mainView ? { mainView: 1 } : {},
  };
}

function makeStatus(id: string, pending: boolean): SessionStatus {
  const pendingInteraction: SessionPendingInteraction | undefined = pending
    ? ({
        key: `pending:${id}`,
        kind: "approval",
        sessionId: id as SessionId,
      } as SessionPendingInteraction)
    : undefined;
  return {
    running: false,
    pendingInteraction,
    completionUnread: false,
  };
}

describe("selectPendingNeedsYouSessions", () => {
  it("returns undefined when no background session has a pending interaction", () => {
    const s1 = makeSummary("s1", { title: "Current", mainView: true });
    const s2 = makeSummary("s2", { title: "Idle" });
    const sessions: SessionListState = {
      ids: [s1.id, s2.id],
      byId: { [s1.id]: s1, [s2.id]: s2 },
      phase: "ready",
      projectionsBySession: {},
    };
    const statuses: SessionStatusSnapshot = new Map([
      [s1.id, makeStatus("s1", true)],
      [s2.id, makeStatus("s2", false)],
    ]);

    expect(
      selectPendingNeedsYouSessions(sessions, statuses, [], s1.id, "Untitled"),
    ).toBeUndefined();
  });

  it("ignores blank and archived sessions and falls back to untitled label", () => {
    const current = makeSummary("cur", { title: "Current", mainView: true });
    const blank = makeSummary("blank", { title: "Draft", blank: true });
    const archived = makeSummary("arch", { title: "Archived" });
    const pending = makeSummary("p1", { title: "   ", displayTitle: "   " });
    const sessions: SessionListState = {
      ids: [current.id, blank.id, archived.id, pending.id],
      byId: {
        [current.id]: current,
        [blank.id]: blank,
        [archived.id]: archived,
        [pending.id]: pending,
      },
      phase: "ready",
      projectionsBySession: {},
    };
    const statuses: SessionStatusSnapshot = new Map([
      [blank.id, makeStatus("blank", true)],
      [archived.id, makeStatus("arch", true)],
      [pending.id, makeStatus("p1", true)],
    ]);

    const result = selectPendingNeedsYouSessions(
      sessions,
      statuses,
      [archived.id],
      current.id,
      "Untitled session",
    );

    expect(result).toEqual({
      next: { sessionId: pending.id, title: "Untitled session" },
      count: 1,
      targets: [{ sessionId: pending.id, title: "Untitled session" }],
    });
  });

  it("cycles across multiple pending sessions in ring order without self-reference", () => {
    const a = makeSummary("a", { title: "Fix auth" });
    const b = makeSummary("b", { title: "Run migrations" });
    const c = makeSummary("c", { title: "Deploy staging" });
    const idle = makeSummary("idle", { title: "Notes" });
    const sessions: SessionListState = {
      ids: [a.id, b.id, c.id, idle.id],
      byId: { [a.id]: a, [b.id]: b, [c.id]: c, [idle.id]: idle },
      phase: "ready",
      projectionsBySession: {},
    };
    const statuses: SessionStatusSnapshot = new Map([
      [a.id, makeStatus("a", true)],
      [b.id, makeStatus("b", true)],
      [c.id, makeStatus("c", true)],
      [idle.id, makeStatus("idle", false)],
    ]);

    const fromIdle = selectPendingNeedsYouSessions(sessions, statuses, [], idle.id, "Untitled");
    expect(fromIdle?.count).toBe(3);
    expect(fromIdle?.next.sessionId).toBe(a.id);

    const fromA = selectPendingNeedsYouSessions(sessions, statuses, [], a.id, "Untitled");
    expect(fromA?.count).toBe(2);
    expect(fromA?.targets.map((item) => item.sessionId)).toEqual([b.id, c.id]);

    const fromB = selectPendingNeedsYouSessions(sessions, statuses, [], b.id, "Untitled");
    expect(fromB?.count).toBe(2);
    expect(fromB?.targets.map((item) => item.sessionId)).toEqual([c.id, a.id]);

    const fromC = selectPendingNeedsYouSessions(sessions, statuses, [], c.id, "Untitled");
    expect(fromC?.count).toBe(2);
    expect(fromC?.targets.map((item) => item.sessionId)).toEqual([a.id, b.id]);
  });
});
