import { Context } from "@deepseek-ai/cordis";
import type {
  ISessions,
  SessionListState,
  SessionRetainInfo,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { expect, it, vi } from "vitest";
import { UiSession } from "../src/client/index.ts";

function summary(
  id: SessionId,
  options: { running?: boolean; updatedAt?: number } = {},
): SessionSummary {
  return {
    id,
    running: options.running ?? false,
    agentAvailable: true,
    displayTitle: String(id),
    retainedBy: {},
    blank: false,
    updatedAt: options.updatedAt ?? 1,
  };
}

function listState(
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

it("clears the running indicator on disconnect without treating it as completion", () => {
  const id = SessionId("web-remote:fixture");
  const state = (running: boolean, agentAvailable: boolean): SessionListState => ({
    ids: [id],
    phase: "ready",
    projectionsBySession: {},
    byId: {
      [id]: {
        id,
        running,
        agentAvailable,
        displayTitle: "Fixture Peer",
        retainedBy: {},
        blank: false,
        updatedAt: 1,
      },
    },
  });
  const list = createSnapshotStore(state(true, true));
  const ctx = new Context();
  ctx.provide("remote", { $on: () => () => {} } as unknown as Context["remote"]);
  const ui = new UiSession(ctx, { list } as unknown as ISessions);
  const status = () => ui.sessionStatus.getSnapshot().get(id);
  expect(status()).toMatchObject({ running: true, completionUnread: false });
  list.set(state(false, false));
  expect(status()).toMatchObject({ running: false, completionUnread: false });
  list.set(state(true, true));
  list.set(state(false, true));
  expect(status()).toMatchObject({ running: false, completionUnread: true });
});

it("does not leave completionUnread set when api-session/status(id, false) races with selecting mainView", () => {
  const id = SessionId("race-session");
  let emitRemoteStatus: ((sessionId: SessionId, running: boolean) => void) | undefined;
  const makeList = (running: boolean, mainView = false): SessionListState => ({
    ids: [id],
    phase: "ready",
    projectionsBySession: {},
    byId: {
      [id]: {
        id,
        running,
        agentAvailable: true,
        displayTitle: "Race Session",
        retainedBy: mainView ? { mainView: 1 } : {},
        blank: false,
        updatedAt: 1,
      },
    },
  });
  const list = createSnapshotStore(makeList(true, false));
  const retain = createSnapshotStore<SessionRetainInfo>({ referenceCount: 0, retainedBy: {} });
  const ctx = new Context();
  ctx.provide("remote", {
    $on: (event: string, listener: (sessionId: SessionId, running: boolean) => void) => {
      if (event === "api-session/status") emitRemoteStatus = listener;
      return () => {};
    },
  } as unknown as Context["remote"]);
  const ui = new UiSession(ctx, {
    list,
    retainInfo: () => retain,
    binding: () => undefined,
  } as unknown as ISessions);
  const status = () => ui.sessionStatus.getSnapshot().get(id);

  // Case 1: mainView retention lands on retainInfo before sessions.list catches up,
  // and api-session/status(id, false) arrives in that window.
  retain.set({ referenceCount: 1, retainedBy: { mainView: 1 } });
  emitRemoteStatus?.(id, false);
  expect(status()).toMatchObject({ running: false, completionUnread: false });

  // Case 2: api-session/status(id, false) arrives just before mainView lands on list,
  // then selecting the session as mainView clears completionUnread immediately.
  retain.set({ referenceCount: 0, retainedBy: {} });
  list.set(makeList(true, false));
  emitRemoteStatus?.(id, false);
  expect(status()).toMatchObject({ running: false, completionUnread: true });
  list.set(makeList(false, true));
  expect(status()).toMatchObject({ running: false, completionUnread: false });
});

it("does not allocate retainInfo observers across idle catalog sessions during status publication", () => {
  const ids = Array.from({ length: 200 }, (_, i) => SessionId(`catalog-${i}`));
  const byId = Object.fromEntries(
    ids.map((id) => [
      id,
      {
        id,
        running: false,
        agentAvailable: true,
        displayTitle: `Session ${id}`,
        retainedBy: {},
        blank: false,
        updatedAt: 1,
      },
    ]),
  );
  const list = createSnapshotStore<SessionListState>({
    ids,
    phase: "ready",
    projectionsBySession: {},
    byId,
  });
  const retainInfoCalls: SessionId[] = [];
  const ctx = new Context();
  ctx.provide("remote", { $on: () => () => {} } as unknown as Context["remote"]);
  new UiSession(ctx, {
    list,
    retainInfo: (id: SessionId) => {
      retainInfoCalls.push(id);
      return createSnapshotStore<SessionRetainInfo>({ referenceCount: 0, retainedBy: {} });
    },
    binding: () => undefined,
  } as unknown as ISessions);
  expect(retainInfoCalls).toEqual([]);
});

it("uses retainSnapshot in isMain without allocating retainInfo observers during background status transitions", () => {
  const ids = Array.from({ length: 50 }, (_, i) => SessionId(`bg-${i}`));
  const mainId = ids[0]!;
  let emitRemoteStatus: ((sessionId: SessionId, running: boolean) => void) | undefined;
  const byId = Object.fromEntries(
    ids.map((id) => [
      id,
      {
        id,
        running: true,
        agentAvailable: true,
        displayTitle: `Session ${id}`,
        retainedBy: {},
        blank: false,
        updatedAt: 1,
      },
    ]),
  );
  const list = createSnapshotStore<SessionListState>({
    ids,
    phase: "ready",
    projectionsBySession: {},
    byId,
  });
  const retainInfoCalls: SessionId[] = [];
  const retainSnapshotCalls: SessionId[] = [];
  const ctx = new Context();
  ctx.provide("remote", {
    $on: (event: string, listener: (sessionId: SessionId, running: boolean) => void) => {
      if (event === "api-session/status") emitRemoteStatus = listener;
      return () => {};
    },
  } as unknown as Context["remote"]);
  const ui = new UiSession(ctx, {
    list,
    retainInfo: (id: SessionId) => {
      retainInfoCalls.push(id);
      return createSnapshotStore<SessionRetainInfo>({ referenceCount: 0, retainedBy: {} });
    },
    retainSnapshot: (id: SessionId): SessionRetainInfo => {
      retainSnapshotCalls.push(id);
      return id === mainId
        ? { referenceCount: 1, retainedBy: { mainView: 1 } }
        : { referenceCount: 0, retainedBy: {} };
    },
    binding: () => undefined,
  } as unknown as ISessions);

  for (const id of ids) {
    emitRemoteStatus?.(id, false);
  }

  // mainId raced with list update but retainSnapshot detected mainView -> not marked unread.
  expect(ui.sessionStatus.getSnapshot().get(mainId)).toMatchObject({
    running: false,
    completionUnread: false,
  });
  // Other background sessions transition to unread normally.
  expect(ui.sessionStatus.getSnapshot().get(ids[1]!)).toMatchObject({
    running: false,
    completionUnread: true,
  });
  // Zero persistent retainInfo observers were created across all 50 status transitions.
  expect(retainInfoCalls).toEqual([]);
  expect(retainSnapshotCalls.length).toBeGreaterThanOrEqual(ids.length);
});

it("retains completionUnread for a main-view session while covered by a panel until uncovered, switched, or marked read", () => {
  const idA = SessionId("covered-main-a");
  const idB = SessionId("main-b");
  let emitRemoteStatus: ((sessionId: SessionId, running: boolean) => void) | undefined;
  const makeList = (mainId: SessionId, runningA: boolean): SessionListState => ({
    ids: [idA, idB],
    phase: "ready",
    projectionsBySession: {},
    byId: {
      [idA]: {
        id: idA,
        running: runningA,
        agentAvailable: true,
        displayTitle: "Main A",
        retainedBy: mainId === idA ? { mainView: 1 } : {},
        blank: false,
        updatedAt: 1,
      },
      [idB]: {
        id: idB,
        running: false,
        agentAvailable: true,
        displayTitle: "Main B",
        retainedBy: mainId === idB ? { mainView: 1 } : {},
        blank: false,
        updatedAt: 2,
      },
    },
  });
  const list = createSnapshotStore(makeList(idA, true));
  const retainA = createSnapshotStore<SessionRetainInfo>({
    referenceCount: 1,
    retainedBy: { mainView: 1 },
  });
  const retainB = createSnapshotStore<SessionRetainInfo>({ referenceCount: 0, retainedBy: {} });
  const ctx = new Context();
  ctx.provide("remote", {
    $on: (event: string, listener: (sessionId: SessionId, running: boolean) => void) => {
      if (event === "api-session/status") emitRemoteStatus = listener;
      return () => {};
    },
  } as unknown as Context["remote"]);
  const ui = new UiSession(ctx, {
    list,
    retainInfo: (id: SessionId) => (id === idA ? retainA : retainB),
    binding: () => undefined,
  } as unknown as ISessions);
  let covered = true;
  let notifyCoverage: (() => void) | undefined;
  const disposeCoverage = ui.registerMainViewCoverage(
    () => covered,
    (listener) => {
      notifyCoverage = listener;
      return () => {
        notifyCoverage = undefined;
      };
    },
  );
  const acked: SessionId[][] = [];
  ui.onCompletionsRead((ids) => acked.push([...ids]));

  // Completing while covered keeps completionUnread on A.
  emitRemoteStatus?.(idA, false);
  list.set(makeList(idA, false));
  expect(ui.sessionStatus.getSnapshot().get(idA)?.completionUnread).toBe(true);

  // Opening B while A was never uncovered keeps A unread in the background:
  // B acquires mainView and A releases it before the panel closes.
  retainB.set({ referenceCount: 1, retainedBy: { mainView: 1 } });
  retainA.set({ referenceCount: 0, retainedBy: {} });
  list.set(makeList(idB, false));
  covered = false;
  notifyCoverage?.();
  expect(ui.sessionStatus.getSnapshot().get(idA)?.completionUnread).toBe(true);
  expect(ui.sessionStatus.getSnapshot().get(idB)?.completionUnread).toBe(false);

  // Mark-all-read clears A and notifies listeners.
  ui.markCompletionsRead([idA]);
  expect(ui.sessionStatus.getSnapshot().get(idA)?.completionUnread).toBe(false);
  expect(acked).toEqual([[idA]]);

  // Completing while covered again, then uncovering A directly, clears A's completionUnread.
  covered = true;
  retainA.set({ referenceCount: 1, retainedBy: { mainView: 1 } });
  retainB.set({ referenceCount: 0, retainedBy: {} });
  list.set(makeList(idA, true));
  notifyCoverage?.();
  emitRemoteStatus?.(idA, false);
  list.set(makeList(idA, false));
  expect(ui.sessionStatus.getSnapshot().get(idA)?.completionUnread).toBe(true);

  covered = false;
  notifyCoverage?.();
  expect(ui.sessionStatus.getSnapshot().get(idA)?.completionUnread).toBe(false);
  disposeCoverage();
});

it("acknowledges only automatic idle completion reminders without clearing manual or pending ones", () => {
  const automatic = SessionId("automatic");
  const manual = SessionId("manual");
  const pending = SessionId("pending");
  const runningRow = SessionId("running-row");
  const raceRunning = SessionId("race-running");
  const rows = [
    summary(automatic),
    summary(manual),
    summary(pending),
    summary(runningRow, { running: true }),
    summary(raceRunning, { running: true }),
  ];
  let emitRemoteStatus: ((sessionId: SessionId, running: boolean) => void) | undefined;
  const list = createSnapshotStore(listState(rows));
  const ctx = new Context();
  ctx.provide("remote", {
    $on: (event: string, listener: (sessionId: SessionId, running: boolean) => void) => {
      if (event === "api-session/status") emitRemoteStatus = listener;
      return () => {};
    },
  } as Context["remote"]);
  const ui = new UiSession(ctx, {
    list,
    retainInfo: () => createSnapshotStore<SessionRetainInfo>({ referenceCount: 0, retainedBy: {} }),
    binding: () => undefined,
  } as unknown as ISessions);
  const status = (id: SessionId) => ui.sessionStatus.getSnapshot().get(id);
  const acked: SessionId[][] = [];
  ui.onCompletionsRead((ids) => acked.push([...ids]));

  emitRemoteStatus?.(automatic, true);
  emitRemoteStatus?.(automatic, false);
  emitRemoteStatus?.(pending, true);
  emitRemoteStatus?.(pending, false);
  // A completion that raced ahead of the list's running=false projection still
  // counts as running according to the list snapshot.
  emitRemoteStatus?.(raceRunning, false);
  ui.markCompletionUnread(manual);
  const publish = ui.registerPendingInteraction(() => 1);
  publish({ key: "pending", kind: "question", sessionId: pending }, async () => {});

  expect(status(automatic)).toMatchObject({ completionUnread: true });
  expect(status(manual)).toMatchObject({ completionUnread: true });
  expect(status(pending)).toMatchObject({ completionUnread: true });
  expect(status(raceRunning)).toMatchObject({ completionUnread: true });

  ui.markAutomaticCompletionsRead([automatic, manual, pending, runningRow, raceRunning]);
  expect(acked).toEqual([[automatic]]);
  expect(status(automatic)?.completionUnread).toBe(false);
  expect(status(manual)?.completionUnread).toBe(true);
  expect(status(pending)?.completionUnread).toBe(true);
  expect(status(raceRunning)?.completionUnread).toBe(true);
  expect(status(runningRow)?.completionUnread).toBe(false);

  // Opening the manually marked Session itself still clears its own reminder.
  list.set(listState(rows, manual));
  expect(status(manual)?.completionUnread).toBe(false);
});

it("notifies uncovered main-view entries on session switches and after covering panels close", () => {
  const idA = SessionId("visible-a");
  const idB = SessionId("visible-b");
  const rows = [summary(idA), summary(idB)];
  const list = createSnapshotStore(listState(rows));
  const ctx = new Context();
  ctx.provide("remote", { $on: () => () => {} } as unknown as Context["remote"]);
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
  const visible: Array<SessionId | undefined> = [];
  ui.onMainSessionVisible((id) => visible.push(id));
  let covered = false;
  let notifyCoverage: (() => void) | undefined;
  const disposeCoverage = ui.registerMainViewCoverage(
    () => covered,
    (listener) => {
      notifyCoverage = listener;
      return () => {
        notifyCoverage = undefined;
      };
    },
  );

  list.set(listState(rows, idA));
  expect(visible).toEqual([idA]);
  // Unrelated list refreshes for the same visible Session do not notify again.
  list.set(listState([summary(idA, { updatedAt: 2 }), summary(idB)], idA));
  expect(visible).toEqual([idA]);

  covered = true;
  notifyCoverage?.();
  expect(visible).toEqual([idA, undefined]);
  covered = false;
  notifyCoverage?.();
  expect(visible).toEqual([idA, undefined, idA]);

  list.set(listState(rows, idB));
  expect(visible).toEqual([idA, undefined, idA, idB]);

  // Switching Sessions while covered defers notification until the main view is uncovered.
  covered = true;
  notifyCoverage?.();
  list.set(listState(rows, idA));
  expect(visible).toEqual([idA, undefined, idA, idB, undefined]);
  covered = false;
  notifyCoverage?.();
  expect(visible).toEqual([idA, undefined, idA, idB, undefined, idA]);

  // Late subscribers registering after a Session is already visible receive the current visible Session once.
  const lateVisible: Array<SessionId | undefined> = [];
  const disposeLate = ui.onMainSessionVisible((id) => lateVisible.push(id));
  expect(lateVisible).toEqual([idA]);
  disposeLate();
  disposeCoverage();
});

it("dates a pending interaction once and clears it when another client answers", () => {
  const sessionId = SessionId("question-session");
  const list = createSnapshotStore<SessionListState>({
    ids: [],
    byId: {},
    projectionsBySession: {},
    phase: "ready",
  });
  const ctx = new Context();
  ctx.provide("remote", { $on: () => () => {} } as unknown as Context["remote"]);
  const ui = new UiSession(ctx, { list } as unknown as ISessions);
  const publish = ui.registerPendingInteraction(() => 1);
  const firstSeen = () => ui.sessionStatus.getSnapshot().get(sessionId)?.pendingSince;
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  try {
    const question = { key: "a", kind: "question", sessionId };
    const retire = publish(question, async () => {});
    expect(firstSeen()).toBe(100);
    clock.mockReturnValue(500);
    const other = publish(
      { key: "b", kind: "approval", sessionId: SessionId("other") },
      async () => {},
    );
    expect(firstSeen()).toBe(100);
    retire();
    expect(firstSeen()).toBeUndefined();
    const hide = publish(question, async () => {});
    expect(firstSeen()).toBe(100);
    hide();
    const remove = publish({ key: "c", kind: "question", sessionId }, async () => {});
    expect(firstSeen()).toBe(500);
    remove();
    other();
  } finally {
    clock.mockRestore();
  }
});
