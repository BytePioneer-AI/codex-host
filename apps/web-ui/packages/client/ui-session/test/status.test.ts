import { Context } from "@deepseek-ai/cordis";
import type {
  ISessions,
  SessionListState,
  SessionRetainInfo,
} from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { expect, it } from "vitest";
import { UiSession } from "../src/client/index.ts";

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
  ctx.provide("remote", { $on: () => () => {} } as Context["remote"]);
  const ui = new UiSession(ctx, { list } as ISessions);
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
  } as Context["remote"]);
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
  ctx.provide("remote", { $on: () => () => {} } as Context["remote"]);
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
  } as Context["remote"]);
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
  } as Context["remote"]);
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
