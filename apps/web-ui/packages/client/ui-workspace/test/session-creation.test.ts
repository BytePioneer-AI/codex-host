import { describe, expect, it } from "vitest";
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
import type { SessionCreationState } from "../src/client/navigation.ts";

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
  onReuse?: (opts: {
    workspaceId?: WorkspaceId;
    sessionId: SessionId;
    matchProjectDefault?: boolean;
    roleSlug?: string;
  }) => Promise<SessionId>;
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
    canStartProjectless: true,
    pinnedSessionIds: [],
    archivedSessionIds: [],
  });

  let navController = new AbortController();
  const panelSelections: Array<string | null> = [];
  const retainedMain: SessionId[] = [];
  const releasedMain: SessionId[] = [];
  const adopted: Array<{ sessionId: SessionId; options?: unknown }> = [];
  const toasts: unknown[] = [];
  const createQueue: Array<ReturnType<typeof deferred<SessionId>>> = [];
  const createdOpts: Array<{ workspaceId?: WorkspaceId; roleSlug?: string }> = [];
  const selectModelCalls: Array<Record<string, unknown>> = [];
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
          if (isMain) releasedMain.push(id);
        },
      } as unknown as SessionReference;
    },
    binding: (id) => ensureBinding(id),
    subagentAddress: () => undefined,
  };

  const workspaces: Partial<IWorkspaces> = {
    list: workspacesStore,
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
      beginNavigation: () => {
        navController.abort();
        navController = new AbortController();
        return navController.signal;
      },
      selectPanel: (panel: string | null) => {
        navController.abort();
        panelSelections.push(panel);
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
    projectionValues,
    reused,
    panelSelections,
    retainedMain,
    releasedMain,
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

/** Narrow the creation snapshot to one branch so reading its fields is type-safe. */
function creatingOf<T extends SessionCreationState["state"]>(
  state: SessionCreationState,
  branch: T,
): Extract<SessionCreationState, { state: T }> {
  expect(state.state).toBe(branch);
  return state as Extract<SessionCreationState, { state: T }>;
}

it("switches immediately to creating state, hands off pending draft on success, and supports retry on failure", async () => {
  const h = createHarness();
  h.service.openSession(h.sessionA);
  expect(h.retainedMain).toEqual([h.sessionA]);

  // First attempt fails with host/no-harness.
  const first = deferred<SessionId>();
  h.createQueue.push(first);
  h.service.startSession();

  expect(h.releasedMain.includes(h.sessionA)).toBe(true);
  const creatingState = creatingOf(h.service.creating.getSnapshot(), "creating");
  expect(creatingState.workspaceId).toBe(null);
  const token = creatingState.token;

  const noHarnessError = Object.assign(new Error("no harness"), {
    name: "SessionCreateError",
    rpcError: { code: "host/no-harness", message: "no ready harness" },
  });
  first.reject(noHarnessError);
  await new Promise((r) => setTimeout(r, 0));

  const errorState = creatingOf(h.service.creating.getSnapshot(), "error");
  expect(errorState.reason).toBe("no-harness");
  expect(errorState.message).toBe(undefined);
  expect(errorState.token).toBe(token);
  expect(h.toasts.length).toBe(0);

  // Retry keeps the same token without flashing `idle` (which would clear the pending draft).
  const statesDuringRetry: string[] = [];
  const stopWatching = h.service.creating.subscribe(() => {
    statesDuringRetry.push(h.service.creating.getSnapshot().state);
  });
  const second = deferred<SessionId>();
  h.createQueue.push(second);
  h.service.retryCreating();
  stopWatching();
  expect(statesDuringRetry).toEqual(["creating"]);
  const retryingState = creatingOf(h.service.creating.getSnapshot(), "creating");
  expect(retryingState.token).toBe(token);

  const created = SessionId("new-1");
  second.resolve(created);
  await new Promise((r) => setTimeout(r, 0));

  expect(h.service.creating.getSnapshot().state).toBe("idle");
  expect(h.retainedMain.at(-1)).toBe(created);
  expect(h.adopted).toEqual([{ sessionId: created }]);
});

it("cancels in-flight creation when navigating to another session or starting again", async () => {
  const h = createHarness();
  const req1 = deferred<SessionId>();
  h.createQueue.push(req1);
  h.service.startSession();
  expect(h.service.creating.getSnapshot().state).toBe("creating");

  // User clicks an existing session before req1 resolves.
  h.service.openSession(h.sessionB);
  expect(h.service.creating.getSnapshot().state).toBe("idle");
  expect(h.retainedMain.at(-1)).toBe(h.sessionB);

  // Late response from req1 must not hijack the page.
  req1.resolve(SessionId("stale-new"));
  await new Promise((r) => setTimeout(r, 0));
  expect(h.retainedMain.at(-1)).toBe(h.sessionB);
  expect(h.service.creating.getSnapshot().state).toBe("idle");

  // Starting twice without a project cancels the first create and honors only the second.
  // A fresh harness: the abandoned blank above would otherwise be reused as the projectless draft.
  const h2 = createHarness();
  const req2 = deferred<SessionId>();
  const req3 = deferred<SessionId>();
  h2.createQueue.push(req2, req3);
  h2.service.startSession(undefined, { prompt: "first prompt" });
  const firstState = creatingOf(h2.service.creating.getSnapshot(), "creating");
  expect(firstState.workspaceId).toBe(null);
  expect(firstState.initialPrompt).toBe("first prompt");

  h2.service.startSession(undefined, { prompt: "second prompt" });
  req2.resolve(SessionId("stale-projectless"));
  await new Promise((r) => setTimeout(r, 0));
  expect(h2.service.creating.getSnapshot().state).toBe("creating");

  const finalId = SessionId("final-projectless");
  req3.resolve(finalId);
  await new Promise((r) => setTimeout(r, 0));
  expect(h2.service.creating.getSnapshot().state).toBe("idle");
  expect(h2.retainedMain.at(-1)).toBe(finalId);
  expect(h2.adopted).toEqual([{ sessionId: finalId, options: { prompt: "second prompt" } }]);

  // Project-scoped startSession shares connectWorkspace inflight and surfaces workspaceId immediately.
  const reqWs = deferred<SessionId>();
  h.createQueue.push(reqWs);
  h.service.startSession(h.ws1, { prompt: "ws prompt" });
  const wsState = creatingOf(h.service.creating.getSnapshot(), "creating");
  expect(wsState.workspaceId).toBe(h.ws1);
  const wsSession = SessionId("ws-session-1");
  reqWs.resolve(wsSession);
  await new Promise((r) => setTimeout(r, 0));
  expect(h.service.creating.getSnapshot().state).toBe("idle");
  expect(h.retainedMain.at(-1)).toBe(wsSession);
  expect(h.adopted.at(-1)).toEqual({ sessionId: wsSession, options: { prompt: "ws prompt" } });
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
  const refusedState = creatingOf(h.service.creating.getSnapshot(), "error");
  expect(refusedState.reason).toBe("unknown");
  expect(refusedState.message).toBe("Too many open sessions");

  // Generic Error: keep error.message.
  const genericErr = deferred<SessionId>();
  h.createQueue.push(genericErr);
  h.service.retryCreating();
  genericErr.reject(new Error("Network connection lost"));
  await new Promise((r) => setTimeout(r, 0));
  const genericState = creatingOf(h.service.creating.getSnapshot(), "error");
  expect(genericState.reason).toBe("unknown");
  expect(genericState.message).toBe("Network connection lost");

  // Blank message: leave message undefined so UI falls back to generic copy.
  const blankErr = deferred<SessionId>();
  h.createQueue.push(blankErr);
  h.service.retryCreating();
  blankErr.reject(new Error("   "));
  await new Promise((r) => setTimeout(r, 0));
  const blankState = creatingOf(h.service.creating.getSnapshot(), "error");
  expect(blankState.reason).toBe("unknown");
  expect(blankState.message).toBe(undefined);
});

it("reuses the projectless blank Session so its unsent draft survives switching away", async () => {
  const h = createHarness();
  const first = deferred<SessionId>();
  h.createQueue.push(first);
  h.service.startSession();
  const blank = SessionId("draft-projectless");
  first.resolve(blank);
  await new Promise((r) => setTimeout(r, 0));
  expect(h.retainedMain.at(-1)).toBe(blank);

  // Switch to another Session, then start a New Session again without a project.
  h.service.openSession(h.sessionA);
  h.service.startSession();
  await new Promise((r) => setTimeout(r, 0));

  expect(h.createQueue.length).toBe(0);
  expect(h.reused).toEqual([blank]);
  expect(h.retainedMain.at(-1)).toBe(blank);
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
  expect(h.retainedMain.at(-1)).toBe(draft);

  h.service.openSession(h.sessionA);
  h.service.startSession();
  await new Promise((r) => setTimeout(r, 0));

  expect(h.reused).toEqual([draft]);
  expect(h.retainedMain.at(-1)).toBe(draft);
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
  expect(h.retainedMain.at(-1)).toBe(remoteSession1);
  h.listStore.update((draft) => {
    draft.ids = draft.ids.filter((id) => id !== remoteSession1);
    delete draft.byId[remoteSession1];
  });
  expect(h.releasedMain.includes(remoteSession1)).toBe(false);

  // 2. Explicit api-session/removed closes the open remote session and clears main view.
  const panelCountBefore = h.panelSelections.length;
  h.emitRemoved(remoteSession1);
  expect(h.releasedMain.includes(remoteSession1)).toBe(true);
  expect(h.panelSelections.length).toBe(panelCountBefore + 1);
  expect(h.panelSelections.at(-1)).toBe(null);

  // 3. Resident Session snapshot `removed: true` also clears main view for remote sessions.
  h.service.openSession(remoteSession2);
  h.markSessionRemoved(remoteSession2);
  expect(h.releasedMain.includes(remoteSession2)).toBe(true);

  // 4. Local sessions are not auto-closed by api-session/removed.
  h.service.openSession(h.sessionA);
  h.emitRemoved(h.sessionA);
  expect(h.releasedMain.includes(h.sessionA)).toBe(false);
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
  expect(resolved).toBe(fresh);
  expect(h.reused).toEqual([blank1, blank2]);
  expect(matchFlags).toEqual([true, true]);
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

  expect(reuseCalls).toEqual([{ sessionId: existingPlainWsBlank, roleSlug: "frontend-designer" }]);
  expect(h.createdOpts).toEqual([{ workspaceId: h.ws1, roleSlug: "frontend-designer" }]);
  expect(h.selectModelCalls).toEqual([
    {
      sessionId: wsDraft,
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      reasoningEffort: "xhigh",
      roleSlug: "frontend-designer",
    },
  ]);
  expect(h.retainedMain.at(-1)).toBe(wsDraft);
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
  expect(h.createdOpts.at(-1)).toEqual({ workspaceId: h.ws1 });
  expect(h.selectModelCalls).toEqual([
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
  expect(h.createdOpts.at(-1)).toEqual({ workspaceId: h.ws1 });
  expect(h.selectModelCalls.length).toBe(1);

  // 3. Starting a New Session directly on a workspace still uses workspace default.
  const createdSidebar = deferred<SessionId>();
  h.createQueue.push(createdSidebar);
  h.service.startSession(h.ws1);
  createdSidebar.resolve(wsSidebarDraft);
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  expect(h.createdOpts.at(-1)).toEqual({ workspaceId: h.ws1 });
  expect(h.selectModelCalls.length).toBe(1);
});

it("carries group draft binding across workspace switches without explicit model selection, scopes onPlainSessionStart, and keeps startSession(null) strictly projectless", async () => {
  const initialDraft = SessionId("draft-group-initial");
  const switchedDraft = SessionId("draft-group-switched");
  const plainDraft = SessionId("draft-plain-other");
  const h = createHarness();
  const switches: Array<{ from: SessionId; to: SessionId; ws: WorkspaceId | null | undefined }> =
    [];
  const plainStarts: SessionId[] = [];

  h.service.setGroupSidebarSource(
    createSnapshotStore([]),
    createSnapshotStore({ loading: false, listError: false, failedHostIds: [] }),
    () => {},
    {
      onDraftSwitched: (from, to, ws) => {
        switches.push({ from, to, ws });
      },
      onPlainSessionStart: (sessionId) => {
        plainStarts.push(sessionId);
      },
    },
  );

  h.listStore.update((draft) => {
    draft.ids = [initialDraft, ...draft.ids];
    draft.byId[initialDraft] = {
      id: initialDraft,
      displayTitle: "Group Draft",
      running: false,
      blank: true,
      updatedAt: 10,
      retainedBy: {},
    };
  });
  // No explicit model/role selection on initialDraft (`draftSelectionExplicit: false`).
  h.projectionValues.set(initialDraft, {
    draftRoleSlug: null,
    draftSelectionExplicit: false,
  });

  h.service.openSession(initialDraft);
  const createdSwitch = deferred<SessionId>();
  h.createQueue.push(createdSwitch);
  const switchOp = h.service.openWorkspace(h.ws1);
  createdSwitch.resolve(switchedDraft);
  await switchOp;
  expect(switches).toEqual([{ from: initialDraft, to: switchedDraft, ws: h.ws1 }]);

  // Plain startSession reports only the created/reused draft sessionId.
  const createdPlain = deferred<SessionId>();
  h.createQueue.push(createdPlain);
  h.service.startSession(h.ws1);
  createdPlain.resolve(plainDraft);
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  expect(plainStarts).toEqual([plainDraft]);

  // Explicit `null` never silently falls back to an existing workspace when projectless is disabled.
  h.workspacesStore.update((draft) => {
    // The snapshot type is readonly; the store owns this flag and the test flips it on purpose.
    (draft as { canStartProjectless: boolean }).canStartProjectless = false;
  });
  const countBefore = h.createdOpts.length;
  h.service.startSession(null);
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  expect(h.createdOpts.length).toBe(countBefore);
});
