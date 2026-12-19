import { Context } from "@deepseek-ai/cordis";
import type {
  ISessions,
  SessionListState,
  SessionRetainInfo,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { expect, it } from "vitest";
import { UiSession } from "../../ui-session/src/client/index.ts";
import { registerDelegatedCompletionAutoAck } from "../src/client/delegated-completion-ack.ts";

function makeSession(
  key: string,
  options: { parent?: string | null; running?: boolean } = {},
): SessionSummary {
  return {
    id: SessionId(key),
    title: key,
    displayTitle: key,
    running: options.running ?? false,
    blank: false,
    retainedBy: {},
    updatedAt: 1,
    projectionValues: {
      threadTreeParent: options.parent ?? null,
      threadReference: { hostId: "local" },
    },
  };
}

function makeList(
  rows: readonly SessionSummary[],
  mainId?: SessionId,
  phase: "pending" | "ready" = "ready",
): SessionListState {
  return {
    ids: rows.map((row) => row.id),
    phase,
    projectionsBySession: {},
    byId: Object.fromEntries(
      rows.map((row) => [
        row.id,
        row.id === mainId ? { ...row, retainedBy: { mainView: 1 } } : row,
      ]),
    ),
  };
}

function createHarness(rows: readonly SessionSummary[], phase: "pending" | "ready" = "ready") {
  let emitRemoteStatus: ((sessionId: SessionId, running: boolean) => void) | undefined;
  const list = createSnapshotStore(makeList(rows, undefined, phase));
  const ctx = new Context();
  ctx.provide("remote", {
    $on: (event: string, listener: (sessionId: SessionId, running: boolean) => void) => {
      if (event === "api-session/status") emitRemoteStatus = listener;
      return () => {};
    },
  } as Context["remote"]);
  const ui = new UiSession(ctx, {
    list,
    retainInfo: (id: SessionId) => {
      const current = list.getSnapshot().byId[id];
      return createSnapshotStore<SessionRetainInfo>({
        referenceCount: 0,
        retainedBy: current?.retainedBy ?? {},
      });
    },
    binding: () => undefined,
  } as unknown as ISessions);
  const register = (archivedSessionIds: () => readonly SessionId[]): (() => void) =>
    registerDelegatedCompletionAutoAck(
      {
        sessions: { list },
        archivedSessionIds,
        markAutomaticCompletionsRead: (sessionIds) => ui.markAutomaticCompletionsRead(sessionIds),
      },
      (listener) => ui.onMainSessionVisible(listener),
    );
  return {
    list,
    ui,
    register,
    complete(sessionId: SessionId): void {
      emitRemoteStatus?.(sessionId, true);
      emitRemoteStatus?.(sessionId, false);
    },
    setMain(mainId: SessionId | undefined, nextPhase: "pending" | "ready" = "ready"): void {
      list.set(makeList(rows, mainId, nextPhase));
    },
  };
}

it("acknowledges automatic reminders on delegated children and grandchildren when the parent opens", () => {
  const parent = SessionId("parent");
  const child = SessionId("child");
  const grandchild = SessionId("grandchild");
  const archivedChild = SessionId("archived-child");
  const manual = SessionId("manual-child");
  const pending = SessionId("pending-child");
  const late = SessionId("late-child");
  const rows = [
    makeSession("parent"),
    makeSession("child", { parent: "parent" }),
    makeSession("grandchild", { parent: "child" }),
    makeSession("archived-child", { parent: "parent" }),
    makeSession("manual-child", { parent: "parent" }),
    makeSession("pending-child", { parent: "parent" }),
    makeSession("late-child", { parent: "parent" }),
  ];
  const harness = createHarness(rows);
  let archivedIds: SessionId[] = [];
  const dispose = harness.register(() => archivedIds);
  const acked: SessionId[][] = [];
  harness.ui.onCompletionsRead((ids) => acked.push([...ids]));

  harness.complete(child);
  harness.complete(grandchild);
  harness.complete(pending);
  harness.complete(archivedChild);
  // Upgrading an already automatic-unread child to manual must preserve it when opening parent.
  harness.complete(manual);
  archivedIds = [archivedChild];
  harness.ui.markCompletionUnread(manual);
  const publish = harness.ui.registerPendingInteraction(() => 1);
  publish({ key: "pending", kind: "question", sessionId: pending }, async () => {});

  harness.setMain(parent);
  expect(harness.ui.sessionStatus.getSnapshot().get(child)?.completionUnread).toBe(false);
  expect(harness.ui.sessionStatus.getSnapshot().get(grandchild)?.completionUnread).toBe(false);
  expect(harness.ui.sessionStatus.getSnapshot().get(manual)?.completionUnread).toBe(true);
  expect(harness.ui.sessionStatus.getSnapshot().get(pending)?.completionUnread).toBe(true);
  expect(harness.ui.sessionStatus.getSnapshot().get(archivedChild)?.completionUnread).toBe(true);
  expect(acked).toHaveLength(1);
  expect(new Set(acked[0])).toEqual(new Set([child, grandchild]));

  // A child completing while the parent is already visible stays unread.
  harness.complete(late);
  expect(harness.ui.sessionStatus.getSnapshot().get(late)?.completionUnread).toBe(true);
  expect(acked).toHaveLength(1);

  // Closing a covering panel re-enters the parent and acknowledges it once.
  let covered = true;
  let notifyCoverage: (() => void) | undefined;
  const disposeCoverage = harness.ui.registerMainViewCoverage(
    () => covered,
    (listener) => {
      notifyCoverage = listener;
      return () => {
        notifyCoverage = undefined;
      };
    },
  );
  covered = false;
  notifyCoverage?.();
  expect(harness.ui.sessionStatus.getSnapshot().get(late)?.completionUnread).toBe(false);
  expect(acked).toHaveLength(2);
  disposeCoverage();
  dispose();
});

it("opens a manually unread Session directly without auto-clearing its manual mark from the parent", () => {
  const parent = SessionId("manual-parent");
  const manual = SessionId("manual-open");
  const harness = createHarness([
    makeSession("manual-parent"),
    makeSession("manual-open", { parent: "manual-parent" }),
  ]);
  const dispose = harness.register(() => []);
  const acked: SessionId[][] = [];
  harness.ui.onCompletionsRead((ids) => acked.push([...ids]));

  harness.ui.markCompletionUnread(manual);
  harness.setMain(parent);
  expect(harness.ui.sessionStatus.getSnapshot().get(manual)?.completionUnread).toBe(true);
  expect(acked).toEqual([]);

  harness.setMain(manual);
  expect(harness.ui.sessionStatus.getSnapshot().get(manual)?.completionUnread).toBe(false);
  dispose();
});

it("defers the one-shot acknowledgement until the pending initial list becomes ready", () => {
  const parent = SessionId("pending-parent");
  const child = SessionId("pending-child");
  const late = SessionId("pending-late");
  const harness = createHarness(
    [
      makeSession("pending-parent"),
      makeSession("pending-child", { parent: "pending-parent" }),
      makeSession("pending-late", { parent: "pending-parent" }),
    ],
    "pending",
  );
  const dispose = harness.register(() => []);
  const acked: SessionId[][] = [];
  harness.ui.onCompletionsRead((ids) => acked.push([...ids]));

  harness.setMain(parent, "pending");
  harness.complete(child);
  expect(harness.ui.sessionStatus.getSnapshot().get(child)?.completionUnread).toBe(true);
  expect(acked).toEqual([]);

  harness.setMain(parent, "ready");
  expect(harness.ui.sessionStatus.getSnapshot().get(child)?.completionUnread).toBe(false);
  expect(acked).toHaveLength(1);

  harness.complete(late);
  expect(harness.ui.sessionStatus.getSnapshot().get(late)?.completionUnread).toBe(true);
  expect(acked).toHaveLength(1);
  dispose();
});

it("cancels deferred pending acknowledgement if the parent is covered before the list becomes ready", () => {
  const parent = SessionId("covered-pending-parent");
  const child = SessionId("covered-pending-child");
  const harness = createHarness(
    [
      makeSession("covered-pending-parent"),
      makeSession("covered-pending-child", { parent: "covered-pending-parent" }),
    ],
    "pending",
  );
  const dispose = harness.register(() => []);
  const acked: SessionId[][] = [];
  harness.ui.onCompletionsRead((ids) => acked.push([...ids]));

  harness.setMain(parent, "pending");
  harness.complete(child);

  let covered = true;
  let notifyCoverage: (() => void) | undefined;
  const disposeCoverage = harness.ui.registerMainViewCoverage(
    () => covered,
    (listener) => {
      notifyCoverage = listener;
      return () => {
        notifyCoverage = undefined;
      };
    },
  );

  // Ready arrives while still covered: must NOT clear child unread.
  harness.setMain(parent, "ready");
  expect(harness.ui.sessionStatus.getSnapshot().get(child)?.completionUnread).toBe(true);
  expect(acked).toEqual([]);

  // Once uncovered, the parent becomes visible and acknowledges child once.
  covered = false;
  notifyCoverage?.();
  expect(harness.ui.sessionStatus.getSnapshot().get(child)?.completionUnread).toBe(false);
  expect(acked).toHaveLength(1);

  disposeCoverage();
  dispose();
});

it("walks delegated descendants reachable through a parent cycle without revisiting the parent", () => {
  const parent = SessionId("cycle-parent");
  const child = SessionId("cycle-child");
  const harness = createHarness([
    makeSession("cycle-parent", { parent: "cycle-child" }),
    makeSession("cycle-child", { parent: "cycle-parent" }),
  ]);
  const dispose = harness.register(() => []);

  harness.complete(child);
  harness.setMain(parent);
  expect(harness.ui.sessionStatus.getSnapshot().get(child)?.completionUnread).toBe(false);
  dispose();
});
