import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type {
  ISessions,
  SessionBinding,
  SessionListState,
  SessionReference,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  IWorkspaces,
  WorkspaceArchiveError,
  WorkspaceSnapshot,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import {
  LayoutController,
  type PanelActions,
  type PanelInfo,
} from "@deepseek-ai/dsh-client-ui-layout/src/client/service.ts";
import {
  navigateRelatedLink,
  waitForRelatedParent,
} from "@deepseek-ai/dsh-client-ui-codexhost/src/client/related-threads/related-threads-deeplink.ts";
import type {
  SessionStatus,
  SessionStatusSnapshot,
} from "@deepseek-ai/dsh-client-ui-session/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
import { UiWorkspaceService } from "../src/client/navigation.ts";
import {
  archiveCompletionNotice,
  archiveParentOutcome,
  archivePartialFailureCount,
} from "../src/client/thread-tree-catalog.ts";
import {
  MAX_BACKGROUND_RUNNING_SESSIONS,
  MAX_STOPPED_WARM_BYTES,
  MAX_STOPPED_WARM_SESSIONS,
  MAX_TOTAL_WARM_BYTES,
  SPECULATIVE_WARM_TTL_MS,
  SessionKeepalive,
  WARM_SESSION_ASSEMBLY_OVERHEAD_FACTOR,
} from "../src/client/session-keepalive.ts";

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function installLocalStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  const storage = {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
  return data;
}

afterEach(() => {
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  } else {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

function remoteError(code: string, message: string): Error {
  return Object.assign(new Error(message), {
    name: "RemoteError",
    isDSHRemoteError: true as const,
    code,
    details: {},
  });
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function createHarness(options: {
  savedSessionId?: SessionId;
  loadSummary: (
    sessionId: SessionId,
    listStore: ReturnType<typeof createSnapshotStore<SessionListState>>,
  ) => Promise<void>;
  createdIds?: SessionId[];
  canStartProjectless?: boolean;
  workspaceItems?: WorkspaceSnapshot["items"];
  initialSessions?: SessionListState["byId"];
  initialStatuses?: ReadonlyMap<SessionId, SessionStatus>;
  initialWorkspacesPhase?: WorkspaceSnapshot["phase"];
  initializeDefault?: (
    workspacesStore: ReturnType<typeof createSnapshotStore<WorkspaceSnapshot>>,
  ) => Promise<WorkspaceView>;
  archiveSession?: IWorkspaces["archiveSession"];
  unarchiveSession?: IWorkspaces["unarchiveSession"];
}) {
  const storage = installLocalStorage(
    options.savedSessionId === undefined
      ? {}
      : { "dsh.sessions.current": JSON.stringify({ sessionId: options.savedSessionId }) },
  );
  const ws1 = "ws-1" as WorkspaceId;
  const initialById = options.initialSessions ?? {};
  const listStore = createSnapshotStore<SessionListState>({
    ids: Object.keys(initialById) as SessionId[],
    byId: initialById,
    phase: "ready",
    projectionsBySession: {},
  });
  const workspacesStore = createSnapshotStore<WorkspaceSnapshot>({
    items: options.workspaceItems ?? [
      {
        workspaceId: ws1,
        path: "/tmp/ws-1",
        title: "WS 1",
        sessionIds: [],
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
      },
    ],
    phase: options.initialWorkspacesPhase ?? "ready",
    canStartProjectless: options.canStartProjectless ?? true,
    pinnedSessionIds: [],
    archivedSessionIds: [],
  });

  const retainedMain: SessionId[] = [];
  const releasedMain: SessionId[] = [];
  const createdIds = [...(options.createdIds ?? [])];
  const createdCalls: Array<unknown> = [];
  const loadSummaryCalls: SessionId[] = [];
  const bindings = new Map<SessionId, SessionBinding>();

  const ensureBinding = (id: SessionId): SessionBinding => {
    let existing = bindings.get(id);
    if (existing !== undefined) return existing;
    const sessionSnapshot = createSnapshotStore({
      sessionId: id,
      openState: "open",
      running: false,
      blank: listStore.getSnapshot().byId[id]?.blank ?? false,
      removed: false,
      subagent: null,
      promptError: null,
    });
    existing = { sessionId: id, session: sessionSnapshot } as unknown as SessionBinding;
    bindings.set(id, existing);
    return existing;
  };

  const sessions: Partial<ISessions> = {
    list: listStore,
    loadSummary: async (sessionId: SessionId) => {
      loadSummaryCalls.push(sessionId);
      await options.loadSummary(sessionId, listStore);
    },
    create: async (opts) => {
      createdCalls.push(opts);
      const id = createdIds.shift();
      if (id === undefined) throw new Error("unexpected create");
      listStore.update((draft) => {
        if (!draft.ids.includes(id)) draft.ids.push(id);
        draft.byId[id] = {
          id,
          displayTitle: id,
          running: false,
          blank: true,
          updatedAt: Date.now(),
          retainedBy: {},
        };
      });
      return id;
    },
    retain: (target, opts) => {
      const id = typeof target === "string" ? target : target.childSessionId;
      if (opts?.source === "mainView") retainedMain.push(id);
      return {
        sessionId: id,
        binding: ensureBinding(id),
        release: () => {
          if (opts?.source === "mainView") releasedMain.push(id);
        },
      } as unknown as SessionReference;
    },
    binding: (id) => ensureBinding(id),
    subagentAddress: () => undefined,
  };

  const ctx = new Context();
  ctx.provide("remote" as never, { $on: () => () => {} } as never);
  const statusStore = createSnapshotStore<SessionStatusSnapshot>(
    new Map(options.initialStatuses ?? []),
  );
  ctx.provide("uiSession", { sessionStatus: statusStore } as never);
  const panel = createSnapshotStore<PanelInfo>({ activePanelId: null });
  const actions = { selectPanel: (activePanelId) => panel.set({ activePanelId }) } as PanelActions;
  ctx.provide("layout", new LayoutController(actions, () => true, panel));
  ctx.provide("locale" as never, { bind: () => (key: string) => key } as never);

  let initializeDefaultCalls = 0;
  const workspaces: Partial<IWorkspaces> = {
    list: workspacesStore,
    ...(options.archiveSession === undefined ? {} : { archiveSession: options.archiveSession }),
    ...(options.unarchiveSession === undefined
      ? {}
      : { unarchiveSession: options.unarchiveSession }),
    initializeDefault: async () => {
      initializeDefaultCalls += 1;
      if (options.initializeDefault !== undefined) {
        return options.initializeDefault(workspacesStore);
      }
      throw new Error("unexpected initializeDefault");
    },
  };

  const service = new UiWorkspaceService(
    ctx,
    {} as never,
    workspaces as IWorkspaces,
    sessions as ISessions,
    { pinSessionOrder: () => {} },
    () => {},
  );

  return {
    service,
    storage,
    listStore,
    workspacesStore,
    statusStore,
    retainedMain,
    releasedMain,
    createdCalls,
    loadSummaryCalls,
    get initializeDefaultCalls() {
      return initializeDefaultCalls;
    },
  };
}

it("keeps an open parent view when a tree archive partial failure reports it was restored", async () => {
  const root = SessionId("root");
  const child = SessionId("child");
  const partialRestored = Object.assign(new Error("partial"), {
    name: "WorkspaceArchiveError",
    rpcError: { code: "session/archive-partial", details: { failedSessionIds: [child] } },
  });
  const partialArchived = Object.assign(new Error("partial"), {
    name: "WorkspaceArchiveError",
    rpcError: {
      code: "session/archive-partial",
      details: { failedSessionIds: [child], parentArchived: true },
    },
  });
  let failure: unknown;
  const h = createHarness({
    initialSessions: {
      [root]: {
        id: root,
        displayTitle: root,
        running: false,
        blank: false,
        updatedAt: 1,
        retainedBy: {},
      },
    },
    loadSummary: async () => {},
    archiveSession: async () => {
      throw failure;
    },
  });
  try {
    await flushMicrotasks();
    h.service.openSession(root);
    assert.deepEqual(h.retainedMain, [root]);

    failure = partialRestored;
    await assert.rejects(h.service.archiveSession(root, { scope: "tree" }), (error) => {
      return error === partialRestored;
    });
    assert.deepEqual(h.releasedMain, []);

    failure = partialArchived;
    await assert.rejects(h.service.archiveSession(root, { scope: "tree" }), (error) => {
      return error === partialArchived;
    });
    assert.deepEqual(h.releasedMain, [root]);
  } finally {
    await flushMicrotasks();
  }
});

it("keeps a restored root view when a stale tree archive partial failure reports it archived", async () => {
  const root = SessionId("root");
  const child = SessionId("child");
  const partialArchived = Object.assign(new Error("partial"), {
    name: "WorkspaceArchiveError",
    rpcError: {
      code: "session/archive-partial",
      details: { failedSessionIds: [child], parentArchived: true },
    },
  });
  let rejectArchive!: (reason: unknown) => void;
  let h!: ReturnType<typeof createHarness>;
  h = createHarness({
    initialSessions: {
      [root]: {
        id: root,
        displayTitle: root,
        running: false,
        blank: false,
        updatedAt: 1,
        retainedBy: {},
      },
    },
    loadSummary: async () => {},
    archiveSession: () => {
      h.workspacesStore.update((draft) => {
        draft.archivedSessionIds = [root];
      });
      return new Promise((_resolve, reject) => {
        rejectArchive = reject;
      });
    },
    unarchiveSession: async () => {
      h.workspacesStore.update((draft) => {
        draft.archivedSessionIds = [];
      });
    },
  });
  try {
    await flushMicrotasks();
    h.service.openSession(root);
    assert.deepEqual(h.retainedMain, [root]);

    const tree = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    assert.deepEqual(h.releasedMain, []);

    // The root is restored before the partial failure reply arrives.
    await h.service.unarchiveSession(root);
    rejectArchive(partialArchived);
    await assert.rejects(tree, (error) => {
      assert.equal(error instanceof Error, true);
      assert.equal((error as Error).name, "WorkspaceArchiveError");
      const rpcError = (error as WorkspaceArchiveError).rpcError;
      assert.equal(rpcError.code, "session/archive-partial");
      assert.deepEqual(rpcError.details, { failedSessionIds: [child] });
      const outcome = archiveParentOutcome(
        error,
        root,
        h.listStore.getSnapshot(),
        h.workspacesStore.getSnapshot().archivedSessionIds.includes(root),
      );
      assert.equal(outcome, "restored");
      assert.deepEqual(
        archiveCompletionNotice(root, outcome, {
          stopActivity: false,
          failedChildren: archivePartialFailureCount(error) ?? 0,
        }),
        { kind: "restored", failedChildren: 1 },
      );
      return true;
    });
    assert.deepEqual(h.releasedMain, []);

    // Without a later restore, the same reply still closes the view before the push lands.
    const stale = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    h.workspacesStore.update((draft) => {
      draft.archivedSessionIds = [];
    });
    rejectArchive(partialArchived);
    await assert.rejects(stale, (error) => error === partialArchived);
    assert.deepEqual(h.releasedMain, [root]);
  } finally {
    await flushMicrotasks();
  }
});

it("keeps the open root view while a newer tree archive still protects it", async () => {
  const root = SessionId("root");
  const replies: Array<{ resolve: () => void; reject: (reason: unknown) => void }> = [];
  let h!: ReturnType<typeof createHarness>;
  h = createHarness({
    initialSessions: {
      [root]: {
        id: root,
        displayTitle: root,
        running: false,
        blank: false,
        updatedAt: 1,
        retainedBy: {},
      },
    },
    loadSummary: async () => {},
    archiveSession: () => {
      h.workspacesStore.update((draft) => {
        draft.archivedSessionIds = [root];
      });
      return new Promise<void>((resolve, reject) => {
        replies.push({ resolve, reject });
      });
    },
    unarchiveSession: async () => {
      h.workspacesStore.update((draft) => {
        draft.archivedSessionIds = [];
      });
    },
  });
  try {
    await flushMicrotasks();
    h.service.openSession(root);
    assert.deepEqual(h.retainedMain, [root]);

    // A restore between two tree archives leaves both in flight.
    const older = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    await h.service.unarchiveSession(root);
    const newer = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    assert.deepEqual(h.releasedMain, []);

    // The older failure must not mistake the newer optimistic archive for a confirmed one.
    replies[0]?.reject(new Error("tree archive transport failed"));
    await assert.rejects(older);
    assert.deepEqual(h.releasedMain, []);

    // The newer failure rolls the archive set back.
    h.workspacesStore.update((draft) => {
      draft.archivedSessionIds = [];
    });
    replies[1]?.reject(new Error("tree archive transport failed"));
    await assert.rejects(newer);
    assert.deepEqual(h.releasedMain, []);

    // An older success also leaves the view to the newer request.
    const settled = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    await h.service.unarchiveSession(root);
    const pending = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    replies[2]?.resolve();
    await settled;
    assert.deepEqual(h.releasedMain, []);

    // The last request to settle reconciles the view with the archive set.
    replies[3]?.resolve();
    await pending;
    assert.deepEqual(h.releasedMain, [root]);
  } finally {
    await flushMicrotasks();
  }
});

it("keeps the open root view when an older partial failure settles during a newer tree archive", async () => {
  const root = SessionId("root");
  const child = SessionId("child");
  const partialArchived = Object.assign(new Error("partial"), {
    name: "WorkspaceArchiveError",
    rpcError: {
      code: "session/archive-partial",
      details: { failedSessionIds: [child], parentArchived: true },
    },
  });
  const replies: Array<(reason: unknown) => void> = [];
  let h!: ReturnType<typeof createHarness>;
  h = createHarness({
    initialSessions: {
      [root]: {
        id: root,
        displayTitle: root,
        running: false,
        blank: false,
        updatedAt: 1,
        retainedBy: {},
      },
    },
    loadSummary: async () => {},
    archiveSession: () => {
      h.workspacesStore.update((draft) => {
        draft.archivedSessionIds = [root];
      });
      return new Promise((_resolve, reject) => {
        replies.push(reject);
      });
    },
  });
  try {
    await flushMicrotasks();
    h.service.openSession(root);
    assert.deepEqual(h.retainedMain, [root]);

    const older = h.service.archiveSession(root, { scope: "tree" });
    const newer = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();

    replies[0]?.(partialArchived);
    await assert.rejects(older, (error) => error === partialArchived);
    assert.deepEqual(h.releasedMain, []);

    // The last request to settle still closes the view before the archive push lands.
    h.workspacesStore.update((draft) => {
      draft.archivedSessionIds = [];
    });
    replies[1]?.(partialArchived);
    await assert.rejects(newer, (error) => error === partialArchived);
    assert.deepEqual(h.releasedMain, [root]);
  } finally {
    await flushMicrotasks();
  }
});

it("keeps the open root view while a tree archive optimistic overlay is pending", async () => {
  const root = SessionId("root");
  const child = SessionId("child");
  const partialRestored = Object.assign(new Error("partial"), {
    name: "WorkspaceArchiveError",
    rpcError: { code: "session/archive-partial", details: { failedSessionIds: [child] } },
  });
  let rejectArchive!: (reason: unknown) => void;
  let archiveScope: string | undefined;
  let h!: ReturnType<typeof createHarness>;
  h = createHarness({
    initialSessions: {
      [root]: {
        id: root,
        displayTitle: root,
        running: false,
        blank: false,
        updatedAt: 1,
        retainedBy: {},
      },
    },
    loadSummary: async () => {},
    archiveSession: (_sessionId, options) => {
      archiveScope = options?.scope;
      h.workspacesStore.update((draft) => {
        draft.archivedSessionIds = [root];
      });
      return new Promise((_resolve, reject) => {
        rejectArchive = reject;
      });
    },
  });
  try {
    await flushMicrotasks();
    h.service.openSession(root);
    assert.deepEqual(h.retainedMain, [root]);

    const tree = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    assert.equal(archiveScope, "tree");
    assert.deepEqual(h.releasedMain, []);

    // The tree request fails after restoring the root; the view stays open.
    h.workspacesStore.update((draft) => {
      draft.archivedSessionIds = [];
    });
    rejectArchive(partialRestored);
    await assert.rejects(tree, (error) => error === partialRestored);
    assert.deepEqual(h.releasedMain, []);

    // A single-session archive still clears the open view during its optimistic overlay.
    const single = h.service.archiveSession(root);
    await flushMicrotasks();
    assert.equal(archiveScope, undefined);
    assert.deepEqual(h.releasedMain, [root]);
    rejectArchive(new Error("single archive failed"));
    await assert.rejects(single);
  } finally {
    await flushMicrotasks();
  }
});

it("closes an archived root view after a failed tree archive releases its pending overlay", async () => {
  const root = SessionId("root");
  let rejectArchive!: (reason: unknown) => void;
  let h!: ReturnType<typeof createHarness>;
  h = createHarness({
    initialSessions: {
      [root]: {
        id: root,
        displayTitle: root,
        running: false,
        blank: false,
        updatedAt: 1,
        retainedBy: {},
      },
    },
    loadSummary: async () => {},
    archiveSession: () => {
      h.workspacesStore.update((draft) => {
        draft.archivedSessionIds = [root];
      });
      return new Promise((_resolve, reject) => {
        rejectArchive = reject;
      });
    },
  });
  try {
    await flushMicrotasks();
    h.service.openSession(root);
    assert.deepEqual(h.retainedMain, [root]);

    const tree = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    // The archive push is visible, but the pending tree overlay keeps the view open.
    assert.deepEqual(h.releasedMain, []);

    rejectArchive(new Error("tree archive transport failed"));
    await assert.rejects(tree);
    assert.deepEqual(h.releasedMain, [root]);
  } finally {
    await flushMicrotasks();
  }
});

it("keeps the open root view after a failed tree archive rolls the archive set back", async () => {
  const root = SessionId("root");
  let rejectArchive!: (reason: unknown) => void;
  let h!: ReturnType<typeof createHarness>;
  h = createHarness({
    initialSessions: {
      [root]: {
        id: root,
        displayTitle: root,
        running: false,
        blank: false,
        updatedAt: 1,
        retainedBy: {},
      },
    },
    loadSummary: async () => {},
    archiveSession: () => {
      h.workspacesStore.update((draft) => {
        draft.archivedSessionIds = [root];
      });
      return new Promise((_resolve, reject) => {
        rejectArchive = reject;
      });
    },
  });
  try {
    await flushMicrotasks();
    h.service.openSession(root);
    assert.deepEqual(h.retainedMain, [root]);

    const tree = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    assert.deepEqual(h.releasedMain, []);

    h.workspacesStore.update((draft) => {
      draft.archivedSessionIds = [];
    });
    rejectArchive(new Error("tree archive transport failed"));
    await assert.rejects(tree);
    assert.deepEqual(h.releasedMain, []);
  } finally {
    await flushMicrotasks();
  }
});

it("keeps an open root view when a successful tree archive follows a restore", async () => {
  const root = SessionId("root");
  let resolveTree!: () => void;
  let h!: ReturnType<typeof createHarness>;
  h = createHarness({
    initialSessions: {
      [root]: {
        id: root,
        displayTitle: root,
        running: false,
        blank: false,
        updatedAt: 1,
        retainedBy: {},
      },
    },
    loadSummary: async () => {},
    archiveSession: (_sessionId, options) => {
      if (options?.scope === "tree") {
        h.workspacesStore.update((draft) => {
          draft.archivedSessionIds = [root];
        });
        return new Promise<void>((resolve) => {
          resolveTree = () => {
            // The root was restored while the tree archive was in flight.
            h.workspacesStore.update((draft) => {
              draft.archivedSessionIds = [];
            });
            resolve();
          };
        });
      }
      return Promise.resolve();
    },
  });
  try {
    await flushMicrotasks();
    h.service.openSession(root);
    assert.deepEqual(h.retainedMain, [root]);

    const tree = h.service.archiveSession(root, { scope: "tree" });
    await flushMicrotasks();
    assert.deepEqual(h.releasedMain, []);

    resolveTree();
    await tree;
    assert.deepEqual(h.releasedMain, []);

    // A single-session archive success still clears the open view.
    await h.service.archiveSession(root);
    assert.deepEqual(h.releasedMain, [root]);
  } finally {
    await flushMicrotasks();
  }
});

it("keeps a newer main session when a cached related child verifies late, and opens an uninterrupted child only in its parent sidebar", async (t) => {
  const home = SessionId("home"),
    child = SessionId("child"),
    parent = SessionId("parent"),
    other = SessionId("other");
  const summary = (id: SessionId) => ({
    id,
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt: 1,
    retainedBy: {},
  });
  const h = createHarness({
    savedSessionId: home,
    initialSessions: {
      [home]: summary(home),
      [other]: summary(other),
      [parent]: summary(parent),
      [child]: { ...summary(child), origin: "subagent", parentId: parent },
    },
    loadSummary: async () => {},
  });
  await flushMicrotasks();
  const gate = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async () => {
    await gate.promise;
    const target = { hostId: "local", parentId: parent, childId: child, kind: "subagent" };
    return Response.json({
      result: {
        ok: true,
        value: {
          ...target,
          epoch: "1",
          summary: {
            ...target,
            title: "Child",
            harnessId: "codex",
            harnessName: "Codex",
            status: "idle",
            updatedAt: 1,
          },
          turns: [],
          nextCursor: null,
          hasOlder: false,
          liveSupported: false,
        },
      },
    });
  });
  const ready = createSnapshotStore<SessionId | undefined>(undefined);
  const aside: string[] = [];
  let settled: ReturnType<typeof navigateRelatedLink> | undefined;
  const parentOpening = Promise.withResolvers<void>();
  h.service.setRelatedThreadRedirect((target, signal) => {
    assert.notEqual(target.kind, "unavailable");
    if (target.kind === "unavailable") return;
    settled = navigateRelatedLink(target, signal, {
      openSession: () => assert.fail("a related child was opened in main"),
      showUnavailable: () => assert.fail("unexpected related navigation notice"),
      openRelated: (verified, navigation) => {
        h.service.openSession(SessionId(verified.parentId), navigation);
        parentOpening.resolve();
        return waitForRelatedParent(
          verified.parentId,
          ready,
          navigation,
          () => {
            aside.push(verified.childId);
          },
          () => assert.fail("parent sidebar timed out"),
        );
      },
    });
  });
  h.service.openSession(child);
  h.service.openSession(other);
  gate.resolve();
  assert.equal(await settled, "cancelled");
  ready.set(parent);
  assert.deepEqual(h.retainedMain, [home, other]);
  assert.deepEqual(aside, []);
  assert.ok(
    !h.service.recentVisits.entries
      .getSnapshot()
      .some((x) => x.sessionId === child || x.sessionId === parent),
  );

  ready.set(undefined);
  h.service.openSession(child);
  await parentOpening.promise;
  assert.deepEqual(h.retainedMain, [home, other, parent]);
  assert.deepEqual(aside, []);
  ready.set(parent);
  assert.equal(await settled, "related");
  assert.deepEqual(aside, [child]);
  assert.ok(!h.service.recentVisits.entries.getSnapshot().some((x) => x.sessionId === child));
});

const recoveryCases = [
  ["session/not-found", "draft-expired", "Draft Session is no longer available."],
  ["session/related-thread-hidden", "hidden-subagent", "Related thread is hidden"],
  ["remote/not-found", "web-remote:missing", "Remote Thread not found"],
  ["remote/identity-invalid", "web-remote:invalid", "Invalid remote Thread identity"],
  ["remote/offline", "web-remote:offline", "Remote peer is not connected"],
] as const;

it("clears stale saved selection and notifies when startup hits an unavailable hidden related thread", async () => {
  const hidden = SessionId("hidden-unavailable-subagent");
  const freshDraft = SessionId("draft-after-hidden");
  const redirects: Array<unknown> = [];
  const h = createHarness({
    savedSessionId: hidden,
    createdIds: [freshDraft],
    loadSummary: async () => {
      throw remoteError("session/related-thread-hidden", "Related thread is hidden");
    },
  });
  h.service.setRelatedThreadRedirect((target) => {
    redirects.push(target);
  });

  await flushMicrotasks();

  assert.deepEqual(h.retainedMain, [freshDraft]);
  assert.equal(h.storage.get("dsh.sessions.current"), JSON.stringify({ sessionId: freshDraft }));
  assert.deepEqual(redirects, [{ kind: "unavailable", childId: hidden }]);
});

for (const unavailable of [undefined, { message: "Host reconnecting" }]) {
  it(`restores the fallback view when hidden relation verification is ${unavailable ? "temporarily offline" : "definitively unavailable"}`, async () => {
    const hidden = SessionId("hidden-archived-parent-child");
    const parent = SessionId("archived-parent");
    const freshDraft = SessionId("draft-after-archived-parent");
    const h = createHarness({
      savedSessionId: hidden,
      createdIds: [freshDraft],
      loadSummary: async () => {
        throw Object.assign(
          remoteError("session/related-thread-hidden", "Related thread is hidden"),
          {
            details: {
              relatedThread: {
                hostId: "local",
                parentId: parent,
                childId: hidden,
                kind: "subagent",
              },
            },
          },
        );
      },
    });
    h.service.setRelatedThreadRedirect((_target, _signal, onUnavailable) => {
      onUnavailable?.(unavailable);
    });

    await flushMicrotasks();

    assert.deepEqual(h.retainedMain, [freshDraft]);
    assert.equal(
      h.storage.get("dsh.sessions.current"),
      JSON.stringify({ sessionId: unavailable ? hidden : freshDraft }),
    );
  });
}

for (const [code, sessionId, message] of recoveryCases) {
  it(`falls back to a local draft when startup receives ${code}`, async () => {
    const savedSession = SessionId(sessionId);
    const freshDraft = SessionId("draft-fresh-1");
    const h = createHarness({
      savedSessionId: savedSession,
      createdIds: [freshDraft],
      loadSummary: async () => {
        throw remoteError(code, message);
      },
    });

    await flushMicrotasks();

    assert.deepEqual(h.loadSummaryCalls, [savedSession]);
    assert.deepEqual(h.service.opening.getSnapshot(), { state: "idle" });
    assert.deepEqual(h.retainedMain, [freshDraft]);
    assert.equal(
      h.storage.get("dsh.sessions.current"),
      JSON.stringify({ sessionId: code === "remote/offline" ? savedSession : freshDraft }),
    );
  });
}

it("replaces the saved offline selection when the temporary draft binds or the user navigates", async () => {
  const offline = SessionId("web-remote:offline");
  const draft = SessionId("draft-temporary");
  const canonical = SessionId("canonical-thread");
  const other = SessionId("another-thread");
  const h = createHarness({
    savedSessionId: offline,
    createdIds: [draft],
    loadSummary: async (id, listStore) => {
      if (id === offline) throw remoteError("remote/offline", "Remote peer is not connected");
      listStore.update((state) => {
        state.ids.push(id);
        state.byId[id] = {
          id,
          displayTitle: id,
          running: false,
          blank: false,
          updatedAt: 1,
          retainedBy: {},
        };
      });
    },
  });

  await flushMicrotasks();
  assert.deepEqual(h.retainedMain, [draft]);
  assert.equal(h.storage.get("dsh.sessions.current"), JSON.stringify({ sessionId: offline }));

  // The session-bound notification opens the canonical Thread through this entry point.
  h.service.openSession(canonical);
  await flushMicrotasks();
  assert.equal(h.storage.get("dsh.sessions.current"), JSON.stringify({ sessionId: canonical }));

  h.service.openSession(other);
  await flushMicrotasks();
  assert.equal(h.storage.get("dsh.sessions.current"), JSON.stringify({ sessionId: other }));
  assert.deepEqual(h.retainedMain, [draft, canonical, other]);
});

it("still restores a live persisted draft across page reload without creating a duplicate", async () => {
  const liveDraft = SessionId("draft-live-1");
  const h = createHarness({
    savedSessionId: liveDraft,
    loadSummary: async (id, listStore) => {
      listStore.update((draft) => {
        draft.ids.push(id);
        draft.byId[id] = {
          id,
          displayTitle: "New chat",
          running: false,
          blank: true,
          updatedAt: Date.now(),
          retainedBy: {},
        };
      });
    },
  });

  await flushMicrotasks();

  assert.deepEqual(h.service.opening.getSnapshot(), { state: "idle" });
  assert.deepEqual(h.retainedMain, [liveDraft]);
  assert.equal(h.createdCalls.length, 0);
});

it("restores a saved workspace blank draft without requesting project-default rejection", async () => {
  const savedDraft = SessionId("draft-ws-1");
  const ws1 = "ws-1" as WorkspaceId;
  const h = createHarness({
    savedSessionId: savedDraft,
    createdIds: [savedDraft],
    workspaceItems: [
      {
        workspaceId: ws1,
        path: "/tmp/ws-1",
        title: "WS 1",
        sessionIds: [savedDraft],
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
      },
    ],
    initialSessions: {
      [savedDraft]: {
        id: savedDraft,
        displayTitle: "New chat",
        cwd: "/tmp/ws-1",
        running: false,
        blank: true,
        updatedAt: Date.now(),
        retainedBy: {},
      },
    },
    loadSummary: async () => {},
  });

  await flushMicrotasks();

  assert.deepEqual(h.retainedMain, [savedDraft]);
  assert.deepEqual(h.createdCalls, [{ workspaceId: ws1, sessionId: savedDraft }]);
});

it("keeps saved selection and retryable error state on transient startup failures", async () => {
  const realSession = SessionId("real-session-1");
  let online = false;
  const h = createHarness({
    savedSessionId: realSession,
    loadSummary: async (id, listStore) => {
      if (!online) throw remoteError("host/offline", "The Host is disconnected.");
      listStore.update((draft) => {
        draft.ids.push(id);
        draft.byId[id] = {
          id,
          displayTitle: "Real",
          running: false,
          blank: false,
          updatedAt: Date.now(),
          retainedBy: {},
        };
      });
    },
  });

  await flushMicrotasks();

  assert.deepEqual(h.service.opening.getSnapshot(), {
    state: "error",
    sessionId: realSession,
    message: "The Host is disconnected.",
  });
  assert.deepEqual(h.retainedMain, []);
  assert.equal(h.storage.get("dsh.sessions.current"), JSON.stringify({ sessionId: realSession }));

  online = true;
  h.service.retryOpening();
  await flushMicrotasks();

  assert.deepEqual(h.service.opening.getSnapshot(), { state: "idle" });
  assert.deepEqual(h.retainedMain, [realSession]);
});

for (const [code, sessionId, message] of recoveryCases) {
  it(`keeps ${code} visible and retryable when explicitly opening a session`, async () => {
    const target = SessionId(sessionId);
    const initialBlank = SessionId("draft-initial");
    const h = createHarness({
      createdIds: [initialBlank],
      loadSummary: async () => {
        throw remoteError(code, message);
      },
    });

    await flushMicrotasks();
    h.service.openSession(target);
    await flushMicrotasks();

    const errorState = { state: "error", sessionId: target, message };
    assert.deepEqual(h.service.opening.getSnapshot(), errorState);
    h.service.retryOpening();
    await flushMicrotasks();

    assert.deepEqual(h.loadSummaryCalls, [target, target]);
    assert.deepEqual(h.service.opening.getSnapshot(), errorState);
    assert.deepEqual(h.retainedMain, [initialBlank]);
    assert.equal(
      h.storage.get("dsh.sessions.current"),
      JSON.stringify({ sessionId: initialBlank }),
    );
  });
}

it("initializes the default workspace or keeps retryable recovery when offline fallback has only remote sessions", async () => {
  const offline = SessionId("web-remote:offline");
  const otherRemote = SessionId("web-remote:online-peer-thread");
  const remoteWsId = "remote-workspace:peer:proj" as WorkspaceId;
  const defaultWsId = "ws-default" as WorkspaceId;
  const fallbackDraft = SessionId("draft-default-ws");

  const remoteWorkspace: WorkspaceView = {
    workspaceId: remoteWsId,
    path: "/remote/proj",
    title: "Remote Proj",
    sessionIds: [otherRemote],
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    remote: { hostId: "remote-peer:other", online: true },
  };
  const remoteSessions: SessionListState["byId"] = {
    [otherRemote]: {
      id: otherRemote,
      displayTitle: "Other remote",
      running: false,
      blank: false,
      updatedAt: 1,
      retainedBy: {},
    },
  };

  const initialized = createHarness({
    savedSessionId: offline,
    canStartProjectless: false,
    workspaceItems: [remoteWorkspace],
    initialSessions: remoteSessions,
    createdIds: [fallbackDraft],
    loadSummary: async () => {
      throw remoteError("remote/offline", "Remote peer is not connected");
    },
    initializeDefault: async (workspacesStore) => {
      const created: WorkspaceView = {
        workspaceId: defaultWsId,
        path: "/tmp/default",
        title: "Default",
        sessionIds: [],
        createdAt: "2026-01-02",
        updatedAt: "2026-01-02",
      };
      workspacesStore.update((draft) => {
        draft.items.push(created);
      });
      return created;
    },
  });

  await flushMicrotasks();

  assert.equal(initialized.initializeDefaultCalls, 1);
  assert.deepEqual(initialized.service.opening.getSnapshot(), { state: "idle" });
  assert.deepEqual(initialized.retainedMain, [fallbackDraft]);
  assert.equal(
    initialized.storage.get("dsh.sessions.current"),
    JSON.stringify({ sessionId: offline }),
  );

  let peerOnline = false;
  const unrecoverable = createHarness({
    savedSessionId: offline,
    canStartProjectless: false,
    workspaceItems: [remoteWorkspace],
    initialSessions: remoteSessions,
    loadSummary: async (id, listStore) => {
      if (!peerOnline) throw remoteError("remote/offline", "Remote peer is not connected");
      listStore.update((draft) => {
        if (!draft.ids.includes(id)) draft.ids.push(id);
        draft.byId[id] = {
          id,
          displayTitle: "Recovered remote",
          running: false,
          blank: false,
          updatedAt: 2,
          retainedBy: {},
        };
      });
    },
    initializeDefault: async () => {
      throw new Error("cannot create default workspace");
    },
  });

  await flushMicrotasks();

  assert.equal(unrecoverable.initializeDefaultCalls, 1);
  assert.deepEqual(unrecoverable.retainedMain, []);
  assert.deepEqual(unrecoverable.service.opening.getSnapshot(), {
    state: "error",
    sessionId: offline,
    message: "Remote peer is not connected",
  });
  assert.equal(
    unrecoverable.storage.get("dsh.sessions.current"),
    JSON.stringify({ sessionId: offline }),
  );

  peerOnline = true;
  unrecoverable.service.retryOpening();
  await flushMicrotasks();

  assert.deepEqual(unrecoverable.service.opening.getSnapshot(), { state: "idle" });
  assert.deepEqual(unrecoverable.retainedMain, [offline]);
});

function createKeepaliveHarness(options: {
  sessionIds: readonly SessionId[];
  runningIds?: readonly SessionId[];
  bytesById?: Readonly<Record<string, number>>;
  maxStoppedSessions?: number;
  maxStoppedBytes?: number;
  maxBackgroundRunningSessions?: number;
  maxTotalBytes?: number;
  assemblyOverheadFactor?: number;
}) {
  const runningSet = new Set(options.runningIds ?? []);
  const bytesById = new Map<SessionId, number>(
    Object.entries(options.bytesById ?? {}).map(([id, bytes]) => [id as SessionId, bytes]),
  );
  const byId: SessionListState["byId"] = {};
  for (const id of options.sessionIds) {
    byId[id] = {
      id,
      displayTitle: id,
      running: runningSet.has(id),
      blank: false,
      updatedAt: 1,
      retainedBy: {},
    };
  }
  const listStore = createSnapshotStore<SessionListState>({
    ids: [...options.sessionIds],
    byId,
    phase: "ready",
    projectionsBySession: {},
  });
  const workspacesStore = createSnapshotStore<WorkspaceSnapshot>({
    items: [],
    phase: "ready",
    canStartProjectless: true,
    pinnedSessionIds: [],
    archivedSessionIds: [],
  });
  const sourceCounts = new Map<SessionId, Record<string, number>>();
  const bindings = new Map<SessionId, SessionBinding>();

  const publishRetainedBy = (id: SessionId): void => {
    const counts = { ...(sourceCounts.get(id) ?? {}) };
    listStore.update((draft) => {
      const row = draft.byId[id];
      if (row !== undefined) draft.byId[id] = { ...row, retainedBy: counts };
    });
  };

  const ensureBinding = (id: SessionId): SessionBinding => {
    let existing = bindings.get(id);
    if (existing !== undefined) return existing;
    const sessionSnapshot = createSnapshotStore({
      sessionId: id,
      openState: "open",
      running: runningSet.has(id),
      blank: false,
      removed: false,
      subagent: null,
      promptError: null,
    });
    existing = { sessionId: id, session: sessionSnapshot } as unknown as SessionBinding;
    bindings.set(id, existing);
    return existing;
  };

  const retain = (target: SessionId | { childSessionId: SessionId }, opts: { source: string }) => {
    const id = typeof target === "string" ? target : target.childSessionId;
    const binding = ensureBinding(id);
    const counts = sourceCounts.get(id) ?? {};
    counts[opts.source] = (counts[opts.source] ?? 0) + 1;
    sourceCounts.set(id, counts);
    publishRetainedBy(id);
    let released = false;
    const reference: SessionReference = {
      sessionId: id,
      binding,
      ready: Promise.resolve(binding),
      release() {
        if (released) return;
        released = true;
        const current = sourceCounts.get(id);
        if (current !== undefined) {
          const next = (current[opts.source] ?? 1) - 1;
          if (next <= 0) delete current[opts.source];
          else current[opts.source] = next;
          if (Object.keys(current).length === 0) bindings.delete(id);
          publishRetainedBy(id);
        }
      },
      [Symbol.dispose]() {
        this.release();
      },
    };
    return reference;
  };

  const sessions: Partial<ISessions> = {
    list: listStore,
    retain: retain as ISessions["retain"],
    binding: (id) => bindings.get(id),
    subagentAddress: () => undefined,
    estimatedBytes: (id) => bytesById.get(id) ?? 0,
  };
  const workspaces: Partial<IWorkspaces> = { list: workspacesStore };
  const keepalive = new SessionKeepalive(sessions as ISessions, workspaces as IWorkspaces, {
    ...(options.maxStoppedSessions === undefined
      ? {}
      : { maxStoppedSessions: options.maxStoppedSessions }),
    ...(options.maxStoppedBytes === undefined ? {} : { maxStoppedBytes: options.maxStoppedBytes }),
    ...(options.maxBackgroundRunningSessions === undefined
      ? {}
      : { maxBackgroundRunningSessions: options.maxBackgroundRunningSessions }),
    ...(options.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes }),
    ...(options.assemblyOverheadFactor === undefined
      ? {}
      : { assemblyOverheadFactor: options.assemblyOverheadFactor }),
  });
  const stop = keepalive.start();

  const warmIds = (): SessionId[] =>
    options.sessionIds.filter((id) => (sourceCounts.get(id)?.backgroundWarm ?? 0) > 0);

  let currentMain: SessionReference | undefined;
  const openInMain = (id: SessionId): void => {
    const previous = currentMain;
    const next = retain(id, { source: "mainView" });
    currentMain = next;
    keepalive.visit(next, id);
    previous?.release();
  };

  return {
    keepalive,
    stop,
    warmIds,
    openInMain,
    retainExtra: (id: SessionId, source: string) => retain(id, { source }),
    setBytes: (id: SessionId, bytes: number) => bytesById.set(id, bytes),
    releaseMain: () => {
      const previous = currentMain;
      currentMain = undefined;
      previous?.release();
    },
  };
}

it("caps stopped warm sessions at 4 slots and applies the calibrated 1.8x assembly overhead factor to byte budgets", () => {
  assert.equal(MAX_STOPPED_WARM_SESSIONS, 4);
  assert.equal(MAX_STOPPED_WARM_BYTES, 32 * 1024 * 1024);
  assert.equal(MAX_BACKGROUND_RUNNING_SESSIONS, 2);
  assert.equal(MAX_TOTAL_WARM_BYTES, 48 * 1024 * 1024);
  assert.equal(WARM_SESSION_ASSEMBLY_OVERHEAD_FACTOR, 1.8);

  const ids = ["s1", "s2", "s3", "s4", "s5"].map((id) => SessionId(id));
  const slotHarness = createKeepaliveHarness({
    sessionIds: ids,
    bytesById: Object.fromEntries(ids.map((id) => [id, 100])),
  });
  try {
    for (const id of ids) slotHarness.openInMain(id);
    assert.deepEqual(slotHarness.warmIds(), ids.slice(1));
  } finally {
    slotHarness.releaseMain();
    slotHarness.stop();
  }

  // Heavy ~15 MiB raw session (15 * 1.8 = 27 MiB <= 32 MiB) stays warm on switch-away.
  const heavyId = SessionId("heavy-15mb");
  const lightId = SessionId("light-1mb");
  const heavyHarness = createKeepaliveHarness({
    sessionIds: [heavyId, lightId],
    bytesById: {
      [heavyId]: 15 * 1024 * 1024,
      [lightId]: 1 * 1024 * 1024,
    },
  });
  try {
    heavyHarness.openInMain(heavyId);
    heavyHarness.openInMain(lightId);
    assert.deepEqual(heavyHarness.warmIds(), [heavyId, lightId]);
  } finally {
    heavyHarness.releaseMain();
    heavyHarness.stop();
  }

  const [b1, b2, b3, b4] = ["b1", "b2", "b3", "b4"].map((id) => SessionId(id)) as [
    SessionId,
    SessionId,
    SessionId,
    SessionId,
  ];
  // With default 1.8x assembly overhead: raw 12 -> 21.6 effective bytes, raw 4 -> 7.2 effective bytes.
  const byteHarness = createKeepaliveHarness({
    sessionIds: [b1, b2, b3, b4],
    bytesById: { [b1]: 12, [b2]: 12, [b3]: 12, [b4]: 4 },
    maxStoppedBytes: 54,
  });
  try {
    byteHarness.openInMain(b1);
    byteHarness.openInMain(b2);
    assert.deepEqual(byteHarness.warmIds(), [b1, b2]);

    // Adding b3 (effective 64.8 > 54) evicts oldest stopped session b1 while retaining b2 + b3.
    byteHarness.openInMain(b3);
    assert.deepEqual(byteHarness.warmIds(), [b2, b3]);

    // Switching to small b4 fits within 54 (21.6 + 21.6 + 7.2 = 50.4) without further eviction.
    byteHarness.openInMain(b4);
    assert.deepEqual(byteHarness.warmIds(), [b2, b3, b4]);
  } finally {
    byteHarness.releaseMain();
    byteHarness.stop();
  }
});

it("enforces single-slot speculativeWarm, 2s TTL expiration, Tier-1 skip, and immediate drag cancellation", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const [active, coldA, coldB] = ["spec-active", "spec-a", "spec-b"].map((id) => SessionId(id)) as [
    SessionId,
    SessionId,
    SessionId,
  ];
  const harness = createKeepaliveHarness({
    sessionIds: [active, coldA, coldB],
    bytesById: { [active]: 100, [coldA]: 100, [coldB]: 100 },
  });
  try {
    assert.equal(SPECULATIVE_WARM_TTL_MS, 2_000);
    harness.openInMain(active);
    assert.deepEqual(harness.warmIds(), [active]);

    // Speculative warm on already-warm active session does not retain a duplicate lease.
    harness.keepalive.speculativeWarm(active);
    assert.deepEqual(harness.warmIds(), [active]);

    // Speculative warm on coldA retains it; hovering coldB immediately replaces coldA (single-slot).
    harness.keepalive.speculativeWarm(coldA);
    assert.deepEqual(harness.warmIds(), [active, coldA]);
    harness.keepalive.speculativeWarm(coldB);
    assert.deepEqual(harness.warmIds(), [active, coldB]);

    // Drag start immediately cancels speculative warm without touching active mainView.
    harness.keepalive.cancelSpeculativeWarm();
    assert.deepEqual(harness.warmIds(), [active]);

    // Unclicked speculative warm automatically releases after SPECULATIVE_WARM_TTL_MS (2s),
    // including when refreshed on hover -> pointerdown for the same session.
    harness.keepalive.speculativeWarm(coldA);
    assert.deepEqual(harness.warmIds(), [active, coldA]);
    t.mock.timers.tick(SPECULATIVE_WARM_TTL_MS - 1);
    assert.deepEqual(harness.warmIds(), [active, coldA]);
    harness.keepalive.speculativeWarm(coldA);
    t.mock.timers.tick(SPECULATIVE_WARM_TTL_MS - 1);
    assert.deepEqual(harness.warmIds(), [active, coldA]);
    t.mock.timers.tick(2);
    assert.deepEqual(harness.warmIds(), [active]);
  } finally {
    harness.releaseMain();
    harness.stop();
  }
});

it("does not eagerly retain never-visited running sessions and bounds visited background running sessions by count and total bytes", () => {
  const unvisitedRunning = SessionId("running-unvisited");
  const run1 = SessionId("running-1");
  const run2 = SessionId("running-2");
  const run3 = SessionId("running-3");
  const currentStopped = SessionId("stopped-current");
  const oldStopped = SessionId("stopped-old");

  const countHarness = createKeepaliveHarness({
    sessionIds: [unvisitedRunning, run1, run2, run3, currentStopped],
    runningIds: [unvisitedRunning, run1, run2, run3],
    bytesById: {
      [unvisitedRunning]: 5,
      [run1]: 5,
      [run2]: 5,
      [run3]: 5,
      [currentStopped]: 5,
    },
    maxBackgroundRunningSessions: 2,
    maxTotalBytes: 1_000,
  });
  try {
    // Never-visited running catalog sessions are not eagerly retained.
    assert.deepEqual(countHarness.warmIds(), []);

    countHarness.openInMain(run1);
    countHarness.openInMain(run2);
    // run3 is currently viewed in mainView, so only run1 and run2 are background running (2 <= 2).
    countHarness.openInMain(run3);
    assert.deepEqual(countHarness.warmIds(), [run1, run2, run3]);

    // Switching to currentStopped puts run1, run2, run3 in background (3 > 2), evicting oldest run1.
    countHarness.openInMain(currentStopped);
    assert.deepEqual(countHarness.warmIds(), [run2, run3, currentStopped]);
  } finally {
    countHarness.releaseMain();
    countHarness.stop();
  }

  // Total byte budget evicts non-protected stopped sessions first, then oldest background running
  // sessions, while never evicting sessions held by an active view (mainView or sidebarView).
  const sidebarPinned = SessionId("sidebar-running");
  const extraStopped = SessionId("stopped-extra");
  const byteHarness = createKeepaliveHarness({
    sessionIds: [sidebarPinned, run1, oldStopped, extraStopped, currentStopped],
    runningIds: [sidebarPinned, run1],
    bytesById: {
      [sidebarPinned]: 10, // 18 effective (1.8x)
      [run1]: 15, // 27 effective (1.8x)
      [oldStopped]: 10, // 18 effective (1.8x)
      [extraStopped]: 5, // 9 effective (1.8x)
      [currentStopped]: 20, // 36 effective (1.8x)
    },
    maxStoppedBytes: 60,
    maxTotalBytes: 54,
  });
  let sidebarRef: SessionReference | undefined;
  try {
    // Phase 1: when total exceeds maxTotalBytes, non-protected stopped (oldStopped) is evicted
    // BEFORE background running (run1), keeping run1 warm alongside the active view.
    byteHarness.openInMain(oldStopped);
    byteHarness.openInMain(run1);
    byteHarness.openInMain(extraStopped);
    // oldStopped(18) + run1(27) + extraStopped(9) = 54 <= 54 -> all fit.
    assert.deepEqual(byteHarness.warmIds(), [run1, oldStopped, extraStopped]);

    // Adding sidebarPinned(18) -> 72 > 54: non-protected stopped oldStopped(18) yields first,
    // keeping background running run1(27) + extraStopped(9) + sidebarPinned(18) = 54 <= 54.
    byteHarness.openInMain(sidebarPinned);
    sidebarRef = byteHarness.retainExtra(sidebarPinned, "sidebarView");
    assert.deepEqual(byteHarness.warmIds(), [sidebarPinned, run1, extraStopped]);

    // Phase 2: viewing currentStopped(36) -> 18 + 27 + 9 + 36 = 90 > 54:
    // extraStopped(9) is evicted first (total 81 > 54), then oldest background running run1(27)
    // is evicted (total 54 <= 54); sidebarPinned and active mainView currentStopped remain.
    byteHarness.openInMain(currentStopped);
    assert.deepEqual(byteHarness.warmIds(), [sidebarPinned, currentStopped]);

    // Phase 3: sidebarView alone does NOT grant permanent immunity when budget tightens;
    // increasing currentStopped to 25 (45 effective -> 18 + 45 = 63 > 54) evicts sidebarPinned
    // while active mainView currentStopped stays protected.
    byteHarness.setBytes(currentStopped, 25);
    byteHarness.openInMain(currentStopped);
    assert.deepEqual(byteHarness.warmIds(), [currentStopped]);
  } finally {
    sidebarRef?.release();
    byteHarness.releaseMain();
    byteHarness.stop();
  }
});

it("opens a handed-off source session itself and restores it on startup without redirecting", async () => {
  const source = SessionId("agy-source");
  const successor = SessionId("codex-successor");
  const summary = (id: SessionId, handoffTarget?: SessionId) => ({
    id,
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt: 1,
    retainedBy: {},
    ...(handoffTarget !== undefined
      ? { projectionValues: { codexhostHandoffTarget: handoffTarget } }
      : {}),
  });

  // 1. Direct startup restoration of a saved handed-off source session restores source itself.
  const h = createHarness({
    savedSessionId: source,
    initialSessions: {
      [source]: summary(source, successor),
      [successor]: summary(successor),
    },
    loadSummary: async () => {},
  });
  await flushMicrotasks();
  assert.equal(h.retainedMain.at(-1), source);

  // 2. Switching to successor and clicking/opening source opens source itself without redirecting.
  h.service.openSession(successor);
  await flushMicrotasks();
  assert.equal(h.retainedMain.at(-1), successor);

  h.service.openSession(source);
  await flushMicrotasks();
  assert.equal(h.retainedMain.at(-1), source);
  assert.deepEqual(
    h.service.recentVisits.entries.getSnapshot().map((entry) => entry.sessionId),
    [source, successor],
  );

  // 3. restoreSelection startup path also restores a handed-off source session itself.
  const deferredRestore = createHarness({
    savedSessionId: source,
    initialWorkspacesPhase: "pending",
    initialSessions: {
      [source]: { ...summary(source, successor), blank: true },
      [successor]: summary(successor),
    },
    loadSummary: async () => {},
  });
  await flushMicrotasks(2);
  deferredRestore.listStore.update((draft) => {
    draft.byId[source] = summary(source, successor);
  });
  deferredRestore.workspacesStore.set({
    ...deferredRestore.workspacesStore.getSnapshot(),
    phase: "ready",
  });
  await flushMicrotasks();
  assert.equal(deferredRestore.retainedMain.at(-1), source);
});

it("continues a confirmed handoff in-place in the current tab via continueSession", async () => {
  const before = SessionId("tab-before");
  const source = SessionId("handoff-src");
  const after = SessionId("tab-after");
  const warmTarget = SessionId("handoff-warm");
  const coldTarget = SessionId("handoff-cold");
  const ignoredTarget = SessionId("handoff-ignored");
  const summary = (id: SessionId) => ({
    id,
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt: 1,
    retainedBy: {},
  });

  const h = createHarness({
    savedSessionId: before,
    initialSessions: {
      [before]: summary(before),
      [source]: summary(source),
      [after]: summary(after),
      [warmTarget]: summary(warmTarget),
      [ignoredTarget]: summary(ignoredTarget),
    },
    loadSummary: async (id, listStore) => {
      if (id === coldTarget) {
        listStore.update((draft) => {
          draft.byId[coldTarget] = summary(coldTarget);
          if (!draft.ids.includes(coldTarget)) draft.ids.push(coldTarget);
        });
      }
    },
  });
  await flushMicrotasks();

  h.service.openSession(source);
  h.service.openSession(after);
  h.service.openSession(source);
  await flushMicrotasks();
  assert.equal(h.retainedMain.at(-1), source);
  assert.deepEqual(
    h.service.recentVisits.entries.getSnapshot().map((entry) => entry.sessionId),
    [before, source, after],
  );

  // 1. Warm continuation replaces source in-place without disturbing adjacent tabs.
  await h.service.continueSession(source, warmTarget);
  await flushMicrotasks();
  assert.equal(h.retainedMain.at(-1), warmTarget);
  assert.deepEqual(
    h.service.recentVisits.entries.getSnapshot().map((entry) => entry.sessionId),
    [before, warmTarget, after],
  );

  // 2. Cold continuation loads target summary and replaces the active tab in-place.
  await h.service.continueSession(warmTarget, coldTarget);
  await flushMicrotasks();
  assert.equal(h.retainedMain.at(-1), coldTarget);
  assert.deepEqual(
    h.service.recentVisits.entries.getSnapshot().map((entry) => entry.sessionId),
    [before, coldTarget, after],
  );

  // 3. Continuation is a no-op if the user is no longer viewing sourceId.
  h.service.openSession(before);
  await flushMicrotasks();
  await h.service.continueSession(coldTarget, ignoredTarget);
  await flushMicrotasks();
  assert.equal(h.retainedMain.at(-1), before);
  assert.deepEqual(
    h.service.recentVisits.entries.getSnapshot().map((entry) => entry.sessionId),
    [before, coldTarget, after],
  );
});
