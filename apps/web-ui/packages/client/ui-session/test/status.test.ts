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
