import assert from "node:assert/strict";
import { it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type {
  ISessions,
  SessionBinding,
  SessionListState,
  SessionReference,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  IWorkspaces,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
import { UiWorkspaceService } from "../src/client/navigation.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(options?: {
  canStartProjectless?: boolean;
  createWorkspace?: IWorkspaces["create"];
  onArchive?: (sessionId: SessionId) => Promise<void>;
  onDelete?: (sessionId: SessionId) => Promise<void>;
  onReuse?: (opts: {
    workspaceId?: WorkspaceId;
    sessionId: SessionId;
    matchProjectDefault?: boolean;
    roleSlug?: string;
  }) => Promise<SessionId>;
  onSetDraftSection?: (sessionId: SessionId, sectionId: string | null) => Promise<void>;
}) {
  const sessionA = SessionId("session-a");
  const sessionB = SessionId("session-b");
  const ws1 = "ws-1" as WorkspaceId;
  const listStore = createSnapshotStore<SessionListState>({
    ids: [sessionA, sessionB],
    byId: {
      [sessionA]: {
        id: sessionA,
        displayTitle: "A",
        running: false,
        blank: false,
        updatedAt: 1,
        retainedBy: {},
      },
      [sessionB]: {
        id: sessionB,
        displayTitle: "B",
        running: false,
        blank: false,
        updatedAt: 2,
        retainedBy: {},
      },
    },
    phase: "ready",
    projectionsBySession: {},
  });
  const workspacesStore = createSnapshotStore<WorkspaceSnapshot>({
    items: [
      {
        workspaceId: ws1,
        path: "/tmp/ws-1",
        title: "WS 1",
        sessionIds: [],
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
      },
    ],
    phase: "ready",
    canStartProjectless: options?.canStartProjectless ?? true,
    pinnedSessionIds: [],
    archivedSessionIds: [],
  });

  let navController = new AbortController();
  const panelSelections: Array<string | null> = [];
  const retainedMain: SessionId[] = [];
  const releasedMain: SessionId[] = [];
  const events: string[] = [];
  const adopted: Array<{ sessionId: SessionId; options?: unknown }> = [];
  const toasts: unknown[] = [];
  const createQueue: Array<ReturnType<typeof deferred<SessionId>>> = [];
  const createdOpts: Array<{ workspaceId?: WorkspaceId; roleSlug?: string }> = [];
  const selectModelCalls: Array<Record<string, unknown>> = [];
  const setDraftSectionCalls: Array<{ sessionId: SessionId; sectionId: string | null }> = [];
  const reused: SessionId[] = [];
  const projectionValues = new Map<SessionId, Record<string, unknown>>();

  const bindings = new Map<SessionId, SessionBinding>();
  const sessionStores = new Map<
    SessionId,
    ReturnType<
      typeof createSnapshotStore<{
        sessionId: SessionId;
        openState: string;
        running: boolean;
        blank: boolean;
        removed: boolean;
        subagent: null;
        promptError: null;
      }>
    >
  >();
  const removedListeners = new Set<(id: SessionId) => void>();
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
    const sessionWithProjections = Object.assign(sessionSnapshot, {
      projections: {
        faceOf: (key: string) => ({
          getSnapshot: () => projectionValues.get(id)?.[key],
          subscribe: () => () => {},
        }),
      },
    });
    sessionStores.set(id, sessionSnapshot);
    existing = { sessionId: id, session: sessionWithProjections } as unknown as SessionBinding;
    bindings.set(id, existing);
    return existing;
  };

  const sessions: Partial<ISessions> = {
    list: listStore,
    create: async (opts) => {
      if (opts?.sessionId !== undefined) {
        reused.push(opts.sessionId);
        if (options?.onReuse !== undefined) {
          return options.onReuse({
            ...(opts.workspaceId !== undefined ? { workspaceId: opts.workspaceId } : {}),
            sessionId: opts.sessionId,
            ...(opts.matchProjectDefault !== undefined
              ? { matchProjectDefault: opts.matchProjectDefault }
              : {}),
            ...(opts.roleSlug !== undefined ? { roleSlug: opts.roleSlug } : {}),
          });
        }
        return opts.sessionId;
      }
      createdOpts.push({
        ...(opts?.workspaceId !== undefined ? { workspaceId: opts.workspaceId } : {}),
        ...(opts?.roleSlug !== undefined ? { roleSlug: opts.roleSlug } : {}),
      });
      const next = createQueue.shift();
      if (next === undefined) throw new Error("unexpected create");
      const id = await next.promise;
      listStore.update((draft) => {
        if (!draft.ids.includes(id)) draft.ids.push(id);
        draft.byId[id] = {
          id,
          displayTitle: id,
          running: false,
          blank: true,
          updatedAt: Date.now(),
          retainedBy: {},
          ...(opts?.roleSlug !== undefined
            ? { projectionValues: { draftRoleSlug: opts.roleSlug } }
            : {}),
        };
      });
      return id;
    },
    retain: (target, options) => {
      const id = typeof target === "string" ? target : target.childSessionId;
      const isMain = options?.source === "mainView";
      if (isMain) retainedMain.push(id);
      return {
        sessionId: id,
        binding: ensureBinding(id),
        release: () => {
          if (isMain) {
            releasedMain.push(id);
            events.push(`released main ${id}`);
          }
        },
      } as unknown as SessionReference;
    },
    binding: (id) => ensureBinding(id),
    subagentAddress: () => undefined,
  };

  const workspaces: Partial<IWorkspaces> = {
    list: workspacesStore,
    ...(options?.createWorkspace === undefined ? {} : { create: options.createWorkspace }),
    archiveSession: async (sessionId) => {
      if (options?.onArchive !== undefined) {
        await options.onArchive(sessionId);
        return;
      }
      workspacesStore.update((draft) => {
        if (!draft.archivedSessionIds.includes(sessionId)) {
          draft.archivedSessionIds.push(sessionId);
        }
      });
    },
    deleteSession: async (sessionId) => {
      await options?.onDelete?.(sessionId);
    },
    setDraftSection: async (sessionId, sectionId) => {
      setDraftSectionCalls.push({ sessionId, sectionId });
      await options?.onSetDraftSection?.(sessionId, sectionId);
    },
  };

  const conversation = {
    input: {
      adoptPendingDraft: (binding: SessionBinding, options?: unknown) => {
        adopted.push({
          sessionId: binding.sessionId,
          ...(options === undefined ? {} : { options }),
        });
        return "applied" as const;
      },
    },
  };

  const ctx = new Context();
  ctx.provide(
    "remote" as never,
    {
      $on: (event: string, listener: (id: SessionId) => void) => {
        if (event === "api-session/removed") removedListeners.add(listener);
        return () => {
          removedListeners.delete(listener);
        };
      },
    } as never,
  );
  ctx.provide(
    "remote.session" as never,
    {
      selectModel: async (req: Record<string, unknown>) => {
        selectModelCalls.push(req);
        return { ok: true, value: { selected: req } };
      },
    } as never,
  );
  ctx.provide("conversation" as never, conversation as never);
  ctx.provide(
    "layout" as never,
    {
      panelInfo: createSnapshotStore({ activePanelId: null }),
      beginNavigation: () => {
        navController.abort();
        navController = new AbortController();
        return navController.signal;
      },
      selectPanel: (panel: string | null) => {
        navController.abort();
        panelSelections.push(panel);
        events.push(`select panel ${panel}`);
      },
    } as never,
  );
  ctx.provide(
    "locale" as never,
    {
      bind: () => (key: string) => key,
    } as never,
  );

  const service = new UiWorkspaceService(
    ctx,
    {} as never,
    workspaces as IWorkspaces,
    sessions as ISessions,
    { pinSessionOrder: () => {} },
    (toast) => {
      toasts.push(toast);
    },
  );

  return {
    ctx,
    service,
    listStore,
    workspacesStore,
    sessionA,
    sessionB,
    ws1,
    createQueue,
    createdOpts,
    selectModelCalls,
    setDraftSectionCalls,
    projectionValues,
    reused,
    panelSelections,
    retainedMain,
    releasedMain,
    events,
    adopted,
    toasts,
    emitRemoved: (id: SessionId) => {
      for (const listener of removedListeners) listener(id);
    },
    markSessionRemoved: (id: SessionId) => {
      sessionStores.get(id)?.update((draft) => {
        draft.removed = true;
      });
    },
  };
}

it("shows folder-specific guidance without starting a Session when Workspace creation fails", async () => {
  for (const [code, message] of [
    ["workspace/invalid-path", "folderLink.invalidPath"],
    ["workspace/legacy-project-conflict", "folderLink.projectNotSynced"],
    ["workspace/refresh-failed", "folderLink.refreshFailed"],
    ["remote/offline", "folderLink.unavailable"],
  ]) {
    const h = createHarness({
      createWorkspace: async () => {
        throw Object.assign(new Error("Workspace creation failed"), {
          name: "WorkspaceCreateError",
          rpcError: { code },
        });
      },
    });
    h.service.openSession(h.sessionA);
    const initialCreates = h.createdOpts.length;
    const initialPanels = h.panelSelections.length;
    await h.service.startSessionInFolder("/tmp/my-project", { prompt: "Review the README" });
    assert.deepEqual(h.toasts, [{ kind: "folderOpenFailed", folder: "my-project", message }]);
    assert.equal(h.createdOpts.length, initialCreates);
    assert.equal(h.panelSelections.length, initialPanels);
    assert.equal(h.retainedMain.at(-1), h.sessionA);
  }
});

it("switches immediately to creating state, hands off pending draft on success, and supports retry on failure", async () => {
  const h = createHarness();
  h.service.openSession(h.sessionA);
  assert.deepEqual(h.retainedMain, [h.sessionA]);

  // First attempt fails with host/no-harness.
  const first = deferred<SessionId>();
  h.createQueue.push(first);
  h.service.startSession();

  assert.equal(h.releasedMain.includes(h.sessionA), true);
  // A panel covering the main area is dismissed only after the covered session left the main view.
  assert.deepEqual(h.events, [
    "select panel null",
    `released main ${h.sessionA}`,
    "select panel null",
  ]);
  const creatingState = h.service.creating.getSnapshot();
  assert.equal(creatingState.state, "creating");
  assert.equal(creatingState.workspaceId, null);
  const token = creatingState.token;

  const noHarnessError = Object.assign(new Error("no harness"), {
    name: "SessionCreateError",
    rpcError: { code: "host/no-harness", message: "no ready harness" },
  });
  first.reject(noHarnessError);
  await new Promise((r) => setTimeout(r, 0));

  const errorState = h.service.creating.getSnapshot();
  assert.equal(errorState.state, "error");
  assert.equal(errorState.reason, "no-harness");
  assert.equal(errorState.message, undefined);
  assert.equal(errorState.token, token);
  assert.equal(h.toasts.length, 0);

  // Retry keeps the same token without flashing `idle` (which would clear the pending draft).
  const statesDuringRetry: string[] = [];
  const stopWatching = h.service.creating.subscribe(() => {
    statesDuringRetry.push(h.service.creating.getSnapshot().state);
  });
  const second = deferred<SessionId>();
  h.createQueue.push(second);
  h.service.retryCreating();
  stopWatching();
  assert.deepEqual(statesDuringRetry, ["creating"]);
  const retryingState = h.service.creating.getSnapshot();
  assert.equal(retryingState.state, "creating");
  assert.equal(retryingState.token, token);

  const created = SessionId("new-1");
  second.resolve(created);
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.service.creating.getSnapshot().state, "idle");
  assert.equal(h.retainedMain.at(-1), created);
  assert.deepEqual(h.adopted, [{ sessionId: created }]);
});

it("cancels in-flight creation when navigating to another session or starting again", async () => {
  const h = createHarness();
  const req1 = deferred<SessionId>();
  h.createQueue.push(req1);
  h.service.startSession();
  assert.equal(h.service.creating.getSnapshot().state, "creating");

  // User clicks an existing session before req1 resolves.
  h.service.openSession(h.sessionB);
  assert.equal(h.service.creating.getSnapshot().state, "idle");
  assert.equal(h.retainedMain.at(-1), h.sessionB);

  // Late response from req1 must not hijack the page.
  req1.resolve(SessionId("stale-new"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.retainedMain.at(-1), h.sessionB);
  assert.equal(h.service.creating.getSnapshot().state, "idle");

  // Starting twice without a project cancels the first create and honors only the second.
  // A fresh harness: the abandoned blank above would otherwise be reused as the projectless draft.
  const h2 = createHarness();
  const req2 = deferred<SessionId>();
  const req3 = deferred<SessionId>();
  h2.createQueue.push(req2, req3);
  h2.service.startSession(undefined, { prompt: "first prompt" });
  const firstState = h2.service.creating.getSnapshot();
  assert.equal(firstState.state, "creating");
  assert.equal(firstState.workspaceId, null);
  assert.equal(firstState.initialPrompt, "first prompt");

  h2.service.startSession(undefined, { prompt: "second prompt" });
  req2.resolve(SessionId("stale-projectless"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h2.service.creating.getSnapshot().state, "creating");

  const finalId = SessionId("final-projectless");
  req3.resolve(finalId);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h2.service.creating.getSnapshot().state, "idle");
  assert.equal(h2.retainedMain.at(-1), finalId);
  assert.deepEqual(h2.adopted, [{ sessionId: finalId, options: { prompt: "second prompt" } }]);

  // Project-scoped startSession shares connectWorkspace inflight and surfaces workspaceId immediately.
  const reqWs = deferred<SessionId>();
  h.createQueue.push(reqWs);
  h.service.startSession(h.ws1, { prompt: "ws prompt" });
  const wsState = h.service.creating.getSnapshot();
  assert.equal(wsState.state, "creating");
  assert.equal(wsState.workspaceId, h.ws1);
  const wsSession = SessionId("ws-session-1");
  reqWs.resolve(wsSession);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.service.creating.getSnapshot().state, "idle");
  assert.equal(h.retainedMain.at(-1), wsSession);
  assert.deepEqual(h.adopted.at(-1), { sessionId: wsSession, options: { prompt: "ws prompt" } });
});

it("preserves failure detail for unknown creation errors without code prefixes", async () => {
  const h = createHarness();

  // Host refusal: keep rpcError.message without the wire code prefix.
  const hostRefusal = deferred<SessionId>();
  h.createQueue.push(hostRefusal);
  h.service.startSession();
  hostRefusal.reject(
    Object.assign(new Error("session/limit: Too many open sessions"), {
      name: "SessionCreateError",
      rpcError: { code: "session/limit", message: "Too many open sessions" },
    }),
  );
  await new Promise((r) => setTimeout(r, 0));
  const refusedState = h.service.creating.getSnapshot();
  assert.equal(refusedState.state, "error");
  assert.equal(refusedState.reason, "unknown");
  assert.equal(refusedState.message, "Too many open sessions");

  // Generic Error: keep error.message.
  const genericErr = deferred<SessionId>();
  h.createQueue.push(genericErr);
  h.service.retryCreating();
  genericErr.reject(new Error("Network connection lost"));
  await new Promise((r) => setTimeout(r, 0));
  const genericState = h.service.creating.getSnapshot();
  assert.equal(genericState.state, "error");
  assert.equal(genericState.reason, "unknown");
  assert.equal(genericState.message, "Network connection lost");

  // Blank message: leave message undefined so UI falls back to generic copy.
  const blankErr = deferred<SessionId>();
  h.createQueue.push(blankErr);
  h.service.retryCreating();
  blankErr.reject(new Error("   "));
  await new Promise((r) => setTimeout(r, 0));
  const blankState = h.service.creating.getSnapshot();
  assert.equal(blankState.state, "error");
  assert.equal(blankState.reason, "unknown");
  assert.equal(blankState.message, undefined);
});

it("reuses the projectless blank Session so its unsent draft survives switching away", async () => {
  const h = createHarness();
  const first = deferred<SessionId>();
  h.createQueue.push(first);
  h.service.startSession();
  const blank = SessionId("draft-projectless");
  first.resolve(blank);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.retainedMain.at(-1), blank);

  // Switch to another Session, then start a New Session again without a project.
  h.service.openSession(h.sessionA);
  h.service.startSession();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.createQueue.length, 0);
  assert.deepEqual(h.reused, [blank]);
  assert.equal(h.retainedMain.at(-1), blank);
});

it("reuses the opened projectless blank rather than one left by an abandoned creation", async () => {
  const h = createHarness();
  const abandoned = deferred<SessionId>();
  const opened = deferred<SessionId>();
  h.createQueue.push(abandoned, opened);
  h.service.startSession();
  h.service.startSession();
  // The abandoned request completes first, so its blank is listed before the opened one.
  abandoned.resolve(SessionId("abandoned-projectless"));
  await new Promise((r) => setTimeout(r, 0));
  const draft = SessionId("opened-projectless");
  opened.resolve(draft);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.retainedMain.at(-1), draft);

  h.service.openSession(h.sessionA);
  h.service.startSession();
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(h.reused, [draft]);
  assert.equal(h.retainedMain.at(-1), draft);
});

it("clears main view when an open remote session is explicitly removed, without closing unpaged or local sessions", () => {
  const h = createHarness();
  const remoteSession1 = SessionId("remote-s1");
  const remoteSession2 = SessionId("remote-s2");
  const remoteWs = "remote-peer:vps::/srv/app" as WorkspaceId;

  const prevWorkspaces = h.workspacesStore.getSnapshot();
  h.workspacesStore.set({
    ...prevWorkspaces,
    items: [
      ...prevWorkspaces.items,
      {
        workspaceId: remoteWs,
        path: "/srv/app",
        title: "app",
        sessionIds: [remoteSession1, remoteSession2],
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
        remote: { hostId: "remote-peer:vps", displayName: "VPS", state: "connected" },
      },
    ],
  });
  h.listStore.update((draft) => {
    draft.ids = [...draft.ids, remoteSession1, remoteSession2];
    draft.byId[remoteSession1] = {
      id: remoteSession1,
      displayTitle: "Remote 1",
      running: false,
      blank: false,
      updatedAt: 3,
      retainedBy: {},
      projectionValues: {
        remoteHost: { hostId: "remote-peer:vps", displayName: "VPS", state: "connected" },
      },
    };
    draft.byId[remoteSession2] = {
      id: remoteSession2,
      displayTitle: "Remote 2",
      running: false,
      blank: false,
      updatedAt: 4,
      retainedBy: {},
      projectionValues: {
        remoteHost: { hostId: "remote-peer:vps", displayName: "VPS", state: "connected" },
      },
    };
  });

  // 1. Open remoteSession1; omitting it from paginated list ids alone must NOT close it.
  h.service.openSession(remoteSession1);
  assert.equal(h.retainedMain.at(-1), remoteSession1);
  h.listStore.update((draft) => {
    draft.ids = draft.ids.filter((id) => id !== remoteSession1);
    delete draft.byId[remoteSession1];
  });
  assert.equal(h.releasedMain.includes(remoteSession1), false);

  // 2. Explicit api-session/removed closes the open remote session and clears main view.
  const panelCountBefore = h.panelSelections.length;
  h.emitRemoved(remoteSession1);
  assert.equal(h.releasedMain.includes(remoteSession1), true);
  assert.equal(h.panelSelections.length, panelCountBefore + 1);
  assert.equal(h.panelSelections.at(-1), null);

  // 3. Resident Session snapshot `removed: true` also clears main view for remote sessions.
  h.service.openSession(remoteSession2);
  h.markSessionRemoved(remoteSession2);
  assert.equal(h.releasedMain.includes(remoteSession2), true);

  // 4. Local sessions are not auto-closed by api-session/removed.
  h.service.openSession(h.sessionA);
  h.emitRemoved(h.sessionA);
  assert.equal(h.releasedMain.includes(h.sessionA), false);
});

it("skips candidates returning session/busy during workspace blank reuse and falls back to creating a fresh draft", async () => {
  const blank1 = SessionId("blank-1");
  const blank2 = SessionId("blank-2");
  const fresh = SessionId("blank-fresh");
  const createError = (code: string): Error =>
    Object.assign(new Error(code), {
      name: "SessionCreateError",
      rpcError: { code, message: code },
    });
  const matchFlags: Array<boolean | undefined> = [];
  const h = createHarness({
    onReuse: async ({ sessionId, matchProjectDefault }) => {
      matchFlags.push(matchProjectDefault);
      if (sessionId === blank1) throw createError("session/writer-held");
      if (sessionId === blank2) throw createError("session/busy");
      return sessionId;
    },
  });
  h.service.openSession(h.sessionA);
  const prevWorkspaces = h.workspacesStore.getSnapshot();
  h.workspacesStore.set({
    ...prevWorkspaces,
    items: [
      {
        ...prevWorkspaces.items[0]!,
        sessionIds: [blank1, blank2],
      },
    ],
  });
  h.listStore.update((draft) => {
    draft.ids = [blank1, blank2, ...draft.ids];
    for (const id of [blank1, blank2]) {
      draft.byId[id] = {
        id,
        displayTitle: id,
        cwd: "/tmp/ws-1",
        running: false,
        blank: true,
        updatedAt: 5,
        retainedBy: {},
      };
    }
  });
  const created = deferred<SessionId>();
  h.createQueue.push(created);
  const connecting = h.service.connectWorkspace(h.ws1);
  created.resolve(fresh);
  const resolved = await connecting;
  assert.equal(resolved, fresh);
  assert.deepEqual(h.reused, [blank1, blank2]);
  assert.deepEqual(matchFlags, [true, true]);
});

it("preserves an explicitly selected draft Role and model when choosing a local workspace", async () => {
  const roleDraft = SessionId("draft-role-1");
  const wsDraft = SessionId("draft-ws-role-1");
  const existingPlainWsBlank = SessionId("draft-ws-plain");
  const reuseCalls: Array<{
    sessionId: SessionId;
    matchProjectDefault?: boolean;
    roleSlug?: string;
  }> = [];
  const createError = (code: string): Error =>
    Object.assign(new Error(code), {
      name: "SessionCreateError",
      rpcError: { code, message: code },
    });
  const h = createHarness({
    onReuse: async ({ sessionId, matchProjectDefault, roleSlug }) => {
      reuseCalls.push({
        sessionId,
        ...(matchProjectDefault !== undefined ? { matchProjectDefault } : {}),
        ...(roleSlug !== undefined ? { roleSlug } : {}),
      });
      if (sessionId === existingPlainWsBlank) throw createError("session/writer-held");
      return sessionId;
    },
  });

  const prevWorkspaces = h.workspacesStore.getSnapshot();
  h.workspacesStore.set({
    ...prevWorkspaces,
    items: [
      {
        ...prevWorkspaces.items[0]!,
        sessionIds: [existingPlainWsBlank],
      },
    ],
  });
  h.listStore.update((draft) => {
    draft.ids = [roleDraft, existingPlainWsBlank, ...draft.ids];
    draft.byId[roleDraft] = {
      id: roleDraft,
      displayTitle: "Role Draft",
      running: false,
      blank: true,
      updatedAt: 10,
      retainedBy: {},
      projectionValues: { draftRoleSlug: "frontend-designer" },
    };
    draft.byId[existingPlainWsBlank] = {
      id: existingPlainWsBlank,
      displayTitle: "Plain WS Draft",
      cwd: "/tmp/ws-1",
      running: false,
      blank: true,
      updatedAt: 9,
      retainedBy: {},
    };
  });
  h.projectionValues.set(roleDraft, {
    draftRoleSlug: "frontend-designer",
    draftSelectionExplicit: true,
    modelSelection: {
      lastUsed: null,
      next: {
        provider: "antigravity-cli",
        model: "gemini-4-neon",
        reasoningEffort: "xhigh",
      },
    },
  });

  h.service.openSession(roleDraft);
  h.createdOpts.length = 0;
  const created = deferred<SessionId>();
  h.createQueue.push(created);
  const opening = h.service.openWorkspace(h.ws1);
  created.resolve(wsDraft);
  await opening;

  assert.deepEqual(reuseCalls, [
    { sessionId: existingPlainWsBlank, roleSlug: "frontend-designer" },
  ]);
  assert.deepEqual(h.createdOpts, [{ workspaceId: h.ws1, roleSlug: "frontend-designer" }]);
  assert.deepEqual(h.selectModelCalls, [
    {
      sessionId: wsDraft,
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      reasoningEffort: "xhigh",
      roleSlug: "frontend-designer",
    },
  ]);
  assert.equal(h.retainedMain.at(-1), wsDraft);
});

it("preserves an explicit Harness/Model switch on a draft without a Role, while clean drafts and sidebar New Session still use workspace defaults", async () => {
  const manualDraft = SessionId("draft-manual");
  const wsManualDraft = SessionId("draft-ws-manual");
  const cleanDraft = SessionId("draft-clean");
  const wsDefaultDraft = SessionId("draft-ws-default");
  const wsSidebarDraft = SessionId("draft-ws-sidebar");
  const h = createHarness();

  h.listStore.update((draft) => {
    draft.ids = [manualDraft, cleanDraft, ...draft.ids];
    draft.byId[manualDraft] = {
      id: manualDraft,
      displayTitle: "Manual Draft",
      running: false,
      blank: true,
      updatedAt: 10,
      retainedBy: {},
    };
    draft.byId[cleanDraft] = {
      id: cleanDraft,
      displayTitle: "Clean Draft",
      running: false,
      blank: true,
      updatedAt: 9,
      retainedBy: {},
    };
  });
  h.projectionValues.set(manualDraft, {
    draftRoleSlug: null,
    draftSelectionExplicit: true,
    modelSelection: {
      lastUsed: null,
      next: { provider: "claude-code", model: "claude-sonnet-4-6" },
    },
  });
  h.projectionValues.set(cleanDraft, {
    draftRoleSlug: null,
    draftSelectionExplicit: false,
    modelSelection: {
      lastUsed: null,
      next: { provider: "codex", model: "gpt-6.2-sol" },
    },
  });

  // 1. Explicit Harness switch without a Role is carried across workspace pick.
  h.service.openSession(manualDraft);
  const createdManual = deferred<SessionId>();
  h.createQueue.push(createdManual);
  const openManual = h.service.openWorkspace(h.ws1);
  createdManual.resolve(wsManualDraft);
  await openManual;
  assert.deepEqual(h.createdOpts.at(-1), { workspaceId: h.ws1 });
  assert.deepEqual(h.selectModelCalls, [
    {
      sessionId: wsManualDraft,
      provider: "claude-code",
      model: "claude-sonnet-4-6",
      roleSlug: null,
    },
  ]);

  // 2. Clean draft picking a workspace uses workspace default without copying selection.
  h.service.openSession(cleanDraft);
  const createdClean = deferred<SessionId>();
  h.createQueue.push(createdClean);
  const openClean = h.service.openWorkspace(h.ws1);
  createdClean.resolve(wsDefaultDraft);
  await openClean;
  assert.deepEqual(h.createdOpts.at(-1), { workspaceId: h.ws1 });
  assert.equal(h.selectModelCalls.length, 1);

  // 3. Starting a New Session directly on a workspace still uses workspace default.
  const createdSidebar = deferred<SessionId>();
  h.createQueue.push(createdSidebar);
  h.service.startSession(h.ws1);
  createdSidebar.resolve(wsSidebarDraft);
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(h.createdOpts.at(-1), { workspaceId: h.ws1 });
  assert.equal(h.selectModelCalls.length, 1);
});

it("hands off sectionId when switching a section-started projectless draft to a workspace and clears the old draft", async () => {
  const ws2 = "ws-2" as WorkspaceId;
  const h = createHarness();
  const prev = h.workspacesStore.getSnapshot();
  h.workspacesStore.set({
    ...prev,
    items: [
      ...prev.items,
      {
        workspaceId: ws2,
        path: "/tmp/ws-2",
        title: "WS 2",
        sessionIds: [],
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
      },
    ],
  });

  const projectlessReq = deferred<SessionId>();
  const ws1Req = deferred<SessionId>();
  const ws2Req = deferred<SessionId>();
  h.createQueue.push(projectlessReq, ws1Req, ws2Req);

  h.service.startSession(undefined, { sectionId: "sec-1" });
  const projectlessBlank = SessionId("draft-section-projectless");
  projectlessReq.resolve(projectlessBlank);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(h.setDraftSectionCalls, [{ sessionId: projectlessBlank, sectionId: "sec-1" }]);

  const openWs1 = h.service.openWorkspace(h.ws1);
  const ws1Blank = SessionId("draft-section-ws1");
  ws1Req.resolve(ws1Blank);
  await openWs1;
  assert.equal(h.retainedMain.at(-1), ws1Blank);
  assert.deepEqual(h.setDraftSectionCalls.slice(1), [
    { sessionId: ws1Blank, sectionId: "sec-1" },
    { sessionId: projectlessBlank, sectionId: null },
  ]);

  const openWs2 = h.service.openWorkspace(ws2);
  const ws2Blank = SessionId("draft-section-ws2");
  ws2Req.resolve(ws2Blank);
  await openWs2;
  assert.deepEqual(h.setDraftSectionCalls.slice(-2), [
    { sessionId: ws2Blank, sectionId: "sec-1" },
    { sessionId: ws1Blank, sectionId: null },
  ]);

  h.service.startSession();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.retainedMain.at(-1), projectlessBlank);
  assert.equal(h.setDraftSectionCalls.length, 5);
});

it("preserves sectionId across carried role/model and in-flight creation, while ignoring aborted or unrelated opens", async () => {
  const h = createHarness();
  const projectlessReq = deferred<SessionId>();
  const wsRoleReq = deferred<SessionId>();
  const abortedReq = deferred<SessionId>();
  const unrelatedReq = deferred<SessionId>();
  h.createQueue.push(projectlessReq, wsRoleReq, abortedReq, unrelatedReq);

  h.service.startSession(undefined, { sectionId: "sec-role" });
  const roleBlank = SessionId("draft-sec-role");
  projectlessReq.resolve(roleBlank);
  await new Promise((r) => setTimeout(r, 0));
  h.projectionValues.set(roleBlank, {
    draftRoleSlug: "reviewer",
    draftSelectionExplicit: true,
    modelSelection: { lastUsed: null, next: { provider: "codex", model: "gpt-6.2-sol" } },
  });
  const openRoleWs = h.service.openWorkspace(h.ws1);
  const wsRoleBlank = SessionId("draft-ws-sec-role");
  wsRoleReq.resolve(wsRoleBlank);
  await openRoleWs;
  assert.deepEqual(h.setDraftSectionCalls.slice(-2), [
    { sessionId: wsRoleBlank, sectionId: "sec-role" },
    { sessionId: roleBlank, sectionId: null },
  ]);

  const callsBeforeAbort = h.setDraftSectionCalls.length;
  const abortedOpen = h.service.openWorkspace(h.ws1);
  h.service.openSession(h.sessionA);
  abortedReq.resolve(SessionId("draft-ws-aborted"));
  await abortedOpen;
  const openFromNonBlank = h.service.openWorkspace(h.ws1);
  unrelatedReq.resolve(SessionId("draft-ws-unrelated"));
  await openFromNonBlank;
  assert.equal(h.setDraftSectionCalls.length, callsBeforeAbort);

  const h2 = createHarness();
  const slowProjectless = deferred<SessionId>();
  const fastWs = deferred<SessionId>();
  h2.createQueue.push(slowProjectless, fastWs);
  h2.service.startSession(undefined, { sectionId: "sec-inflight" });
  const openDuringCreating = h2.service.openWorkspace(h2.ws1);
  const inflightWsBlank = SessionId("draft-ws-inflight");
  fastWs.resolve(inflightWsBlank);
  await openDuringCreating;
  slowProjectless.resolve(SessionId("stale-projectless-inflight"));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(h2.setDraftSectionCalls, [
    { sessionId: inflightWsBlank, sectionId: "sec-inflight" },
  ]);
});

it("prepares or reuses a blank draft after archiving or deleting the active session without stalling in idle", async () => {
  // 1. Archive active projectless session via archiveSession (triggers list sync + clearArchivedCurrent once).
  const h = createHarness();
  h.service.openSession(h.sessionA);
  h.createdOpts.length = 0;
  const draft1 = deferred<SessionId>();
  h.createQueue.push(draft1);
  await h.service.archiveSession(h.sessionA);
  assert.equal(h.releasedMain.includes(h.sessionA), true);
  assert.equal(h.createdOpts.length, 1);
  assert.equal(h.service.creating.getSnapshot().state, "creating");
  assert.equal(h.service.creating.getSnapshot().workspaceId, null);

  const blank1 = SessionId("draft-after-archive");
  draft1.resolve(blank1);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.service.creating.getSnapshot().state, "idle");
  assert.equal(h.retainedMain.at(-1), blank1);

  // 2. Archive active session when archiveSession resolves without updating archivedSessionIds first.
  const hNoSync = createHarness({ onArchive: async () => {} });
  hNoSync.service.openSession(hNoSync.sessionA);
  hNoSync.createdOpts.length = 0;
  const noSyncDraft = deferred<SessionId>();
  hNoSync.createQueue.push(noSyncDraft);
  await hNoSync.service.archiveSession(hNoSync.sessionA);
  assert.equal(hNoSync.service.creating.getSnapshot().state, "creating");
  noSyncDraft.resolve(SessionId("draft-after-archive-nosync"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(hNoSync.service.creating.getSnapshot().state, "idle");
  assert.equal(hNoSync.retainedMain.at(-1), SessionId("draft-after-archive-nosync"));

  // 3. External archive via list sync (clearArchivedCurrent) reuses an existing projectless blank.
  h.service.openSession(h.sessionB);
  h.workspacesStore.update((draft) => {
    draft.archivedSessionIds.push(h.sessionB);
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.createdOpts.length, 1);
  assert.deepEqual(h.reused, [blank1]);
  assert.equal(h.retainedMain.at(-1), blank1);

  // 4. Deleting the active blank session creates a fresh draft instead of reusing the deleted one.
  const afterDelete = deferred<SessionId>();
  h.createQueue.push(afterDelete);
  await h.service.deleteSession(blank1);
  assert.equal(h.service.creating.getSnapshot().state, "creating");
  const blank2 = SessionId("draft-after-delete");
  afterDelete.resolve(blank2);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.reused.filter((id) => id === blank1).length, 1);
  assert.equal(h.retainedMain.at(-1), blank2);
  assert.equal(h.service.creating.getSnapshot().state, "idle");
});

it("respects archive/delete boundaries for non-current sessions, workspace-required hosts, and concurrent navigation", async () => {
  // 1. Archiving or deleting a non-current session leaves the active session untouched.
  const h = createHarness();
  h.service.openSession(h.sessionA);
  h.createdOpts.length = 0;
  await h.service.archiveSession(h.sessionB);
  assert.equal(h.releasedMain.length, 0);
  assert.equal(h.createdOpts.length, 0);
  assert.equal(h.service.creating.getSnapshot().state, "idle");
  await h.service.deleteSession(h.sessionB);
  assert.equal(h.releasedMain.length, 0);
  assert.equal(h.createdOpts.length, 0);

  // 2. When projectless sessions are disallowed and no workspace exists, clearing does not force creation or toast.
  const hEmpty = createHarness({ canStartProjectless: false });
  hEmpty.workspacesStore.update((draft) => {
    draft.items = [];
  });
  hEmpty.service.openSession(hEmpty.sessionA);
  hEmpty.createdOpts.length = 0;
  await hEmpty.service.archiveSession(hEmpty.sessionA);
  assert.equal(hEmpty.releasedMain.includes(hEmpty.sessionA), true);
  assert.equal(hEmpty.createdOpts.length, 0);
  assert.equal(hEmpty.toasts.length, 0);
  assert.equal(hEmpty.service.creating.getSnapshot().state, "idle");

  // 3. When projectless sessions are disallowed and the archived session belongs to a workspace, prepare a draft in it.
  const hWs = createHarness({ canStartProjectless: false });
  hWs.service.openSession(hWs.sessionA);
  await new Promise((r) => setTimeout(r, 0));
  hWs.workspacesStore.update((draft) => {
    draft.items[0]!.sessionIds.push(hWs.sessionA);
  });
  hWs.createdOpts.length = 0;
  const wsDraft = deferred<SessionId>();
  hWs.createQueue.push(wsDraft);
  await hWs.service.archiveSession(hWs.sessionA);
  assert.equal(hWs.service.creating.getSnapshot().state, "creating");
  assert.equal(hWs.service.creating.getSnapshot().workspaceId, hWs.ws1);
  wsDraft.resolve(SessionId("draft-ws-after-archive"));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(hWs.createdOpts, [{ workspaceId: hWs.ws1 }]);
  assert.equal(hWs.retainedMain.at(-1), SessionId("draft-ws-after-archive"));

  // 4. Switching to another session while post-archive draft creation is in flight discards the late draft.
  const hRace = createHarness();
  const slowDraft = deferred<SessionId>();
  hRace.createQueue.push(slowDraft);
  hRace.service.openSession(hRace.sessionA);
  await hRace.service.archiveSession(hRace.sessionA);
  assert.equal(hRace.service.creating.getSnapshot().state, "creating");
  hRace.service.openSession(hRace.sessionB);
  assert.equal(hRace.service.creating.getSnapshot().state, "idle");
  slowDraft.resolve(SessionId("stale-after-archive-draft"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(hRace.retainedMain.at(-1), hRace.sessionB);
  assert.equal(hRace.service.creating.getSnapshot().state, "idle");
});
