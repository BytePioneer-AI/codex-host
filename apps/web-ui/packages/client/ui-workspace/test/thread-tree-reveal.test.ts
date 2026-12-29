// @vitest-environment jsdom

import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SidebarGroupRoomItem, WorkspaceBrowserProps } from "../src/client/contract/slots.ts";
import type { SessionOpeningState } from "../src/client/navigation.ts";
import { ThreadTreeViewProvider, useThreadTreeView } from "../src/client/rows/ThreadTreeView.tsx";
import { createWorkspaceViewStore } from "../src/client/stores.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSummary(
  id: string,
  options: {
    readonly parent?: string | null;
    readonly mainView?: boolean;
    readonly updatedAt?: number;
  } = {},
): SessionSummary {
  return {
    id: SessionId(id),
    title: id,
    displayTitle: id,
    running: false,
    blank: false,
    retainedBy: options.mainView ? { mainView: 1 } : {},
    updatedAt: options.updatedAt ?? 100,
    projectionValues: {
      threadTreeParent: options.parent ?? null,
      threadReference: { hostId: "local" },
    },
  };
}

function makeHook<T>(source: { subscribe(fn: () => void): () => void; getSnapshot(): T }) {
  return <R>(selector: (snapshot: T) => R): R =>
    useSyncExternalStore(
      (fn) => source.subscribe(fn),
      () => selector(source.getSnapshot()),
    );
}

function createHarness(options: {
  readonly sessions: readonly SessionSummary[];
  readonly threadExpansion?: Readonly<Record<string, boolean>>;
}) {
  const listStore = createSnapshotStore<SessionListState>({
    ids: options.sessions.map((s) => s.id),
    byId: Object.fromEntries(options.sessions.map((s) => [s.id, s])),
    phase: "ready",
    loading: false,
    hasMore: false,
    projectionsBySession: {},
  });
  const workspacesStore = createSnapshotStore({
    items: [] as WorkspaceView[],
    archivedSessionIds: [] as SessionId[],
    pinnedSessionIds: [] as SessionId[],
    pinnedWorkspaceIds: [] as string[],
    sections: [],
    threadSections: [],
    collapsedWorkspaceIds: [] as string[],
    phase: "ready" as const,
    state: "idle" as const,
    canStartProjectless: true,
    threadSectionsV1: false,
  });
  const groupRoomsStore = createSnapshotStore<readonly SidebarGroupRoomItem[]>([]);
  const preferencesStore = createSnapshotStore({
    user: {},
    value: { threadTreeCollapseStyle: "summary" as const },
  });
  const openingStore = createSnapshotStore<SessionOpeningState>({ state: "idle" });
  const panelInfoStore = createSnapshotStore<{ readonly activePanelId: string | null }>({
    activePanelId: null,
  });
  const viewStore = createWorkspaceViewStore().create();
  if (options.threadExpansion !== undefined) {
    for (const [id, expanded] of Object.entries(options.threadExpansion)) {
      viewStore.actions.setThreadsExpanded([id], expanded);
    }
  }

  const browser = {
    t: (key: string) => key,
    useSessions: makeHook(listStore),
    useStore: makeHook(viewStore),
    useWorkspaces: makeHook(workspacesStore),
    useGroupRooms: makeHook(groupRoomsStore),
    useWorkspacePreferences: makeHook(preferencesStore),
    useSessionOpening: makeHook(openingStore),
    usePanelInfo: makeHook(panelInfoStore),
    actions: viewStore.actions,
    setThreadTreeCollapseStyle: async () => true,
  } as unknown as WorkspaceBrowserProps;

  return {
    browser,
    listStore,
    viewStore,
    setSessions(sessions: readonly SessionSummary[]): void {
      act(() => {
        listStore.set({
          ...listStore.getSnapshot(),
          ids: sessions.map((s) => s.id),
          byId: Object.fromEntries(sessions.map((s) => [s.id, s])),
        });
      });
    },
    setMain(mainId: string | undefined): void {
      const current = listStore.getSnapshot();
      act(() => {
        listStore.set({
          ...current,
          byId: Object.fromEntries(
            Object.entries(current.byId).map(([key, summary]) => [
              key,
              { ...summary, retainedBy: key === mainId ? { mainView: 1 } : {} },
            ]),
          ),
        });
      });
    },
    setOpening(state: SessionOpeningState): void {
      act(() => {
        openingStore.set(state);
      });
    },
    setActivePanel(activePanelId: string | null): void {
      act(() => {
        panelInfoStore.set({ activePanelId });
      });
    },
  };
}

describe("ThreadTreeViewProvider ancestor expansion", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  function mountProvider(browser: WorkspaceBrowserProps) {
    let latest!: ReturnType<typeof useThreadTreeView>;
    function Probe() {
      latest = useThreadTreeView();
      return null;
    }
    act(() => {
      root.render(createElement(ThreadTreeViewProvider, { browser }, createElement(Probe)));
    });
    return {
      get current() {
        return latest;
      },
    };
  }

  it("does not expand collapsed ancestors on mount, selectSidebarRow, or passive active-thread navigation", () => {
    const harness = createHarness({
      sessions: [
        makeSummary("parent", { updatedAt: 100 }),
        makeSummary("child", { parent: "parent", mainView: true, updatedAt: 200 }),
        makeSummary("grandchild", { parent: "child", updatedAt: 300 }),
      ],
      threadExpansion: { parent: false },
    });
    const tree = mountProvider(harness.browser);

    // Restoring an already-open child session on mount respects persisted folds.
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);
    expect(harness.viewStore.getSnapshot().threadExpansion?.child).toBeUndefined();

    // Selecting a visible row (e.g. lifted group member / Activity View row) keeps ancestors folded.
    act(() => {
      tree.current.selectSidebarRow(SessionId("grandchild"));
    });
    harness.setMain(undefined);
    harness.setMain("grandchild");
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);
    expect(harness.viewStore.getSnapshot().threadExpansion?.child).toBeUndefined();

    // Passive navigation (e.g. extension navigate.openThread, group jump, reload, history)
    // must not force-expand collapsed ancestors either.
    harness.setMain("child");
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);
    expect(harness.viewStore.getSnapshot().threadExpansion?.child).toBeUndefined();

    // Already-expanded ancestors stay expanded when selecting a child row.
    act(() => {
      tree.current.toggle("parent", true);
      tree.current.selectSidebarRow(SessionId("child"));
    });
    harness.setMain("child");
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(true);
  });

  it("expands ancestors only on explicit reveal() calls, including deferred target arrivals and full cancellation", () => {
    const harness = createHarness({
      sessions: [
        makeSummary("parent", { mainView: true, updatedAt: 100 }),
        makeSummary("parent-b", { updatedAt: 110 }),
        makeSummary("child", { parent: "parent", updatedAt: 200 }),
        makeSummary("grandchild", { parent: "child", updatedAt: 300 }),
      ],
      threadExpansion: { parent: false, "parent-b": false },
    });
    const tree = mountProvider(harness.browser);

    // Explicit reveal (search result) expands all ancestors synchronously for cached targets.
    act(() => {
      tree.current.reveal(SessionId("grandchild"));
    });
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(true);
    expect(harness.viewStore.getSnapshot().threadExpansion?.child).toBe(true);

    // Manual fold afterwards stays folded even when current settles and targets rebuild.
    harness.setMain("grandchild");
    act(() => {
      tree.current.toggle("parent", false);
    });
    harness.setSessions([
      makeSummary("parent", { updatedAt: 101 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", mainView: true, updatedAt: 301 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);

    // Re-revealing the currently open thread expands its manually folded ancestor again.
    act(() => {
      tree.current.reveal(SessionId("grandchild"));
    });
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(true);

    // Deferred reveal (target arrives in targets before current switches) expands once
    // while loading, survives a transient empty mainView, and respects subsequent manual folds.
    act(() => {
      tree.current.toggle("parent", false);
      tree.current.reveal(SessionId("late-child"));
    });
    harness.setOpening({ state: "loading", sessionId: SessionId("late-child") });
    harness.setMain(undefined);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);
    harness.setSessions([
      makeSummary("parent", { updatedAt: 101 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", updatedAt: 301 }),
      makeSummary("late-child", { parent: "parent", updatedAt: 400 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(true);
    harness.setMain("late-child");
    harness.setOpening({ state: "idle" });
    act(() => {
      tree.current.toggle("parent", false);
    });
    harness.setSessions([
      makeSummary("parent", { updatedAt: 102 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", updatedAt: 301 }),
      makeSummary("late-child", { parent: "parent", mainView: true, updatedAt: 401 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);

    // Deferred reveal(A) overridden by deferred reveal(B): when A arrives first, only B expands.
    act(() => {
      tree.current.reveal(SessionId("overridden-a"));
      tree.current.reveal(SessionId("winner-b"));
    });
    harness.setSessions([
      makeSummary("parent", { updatedAt: 102 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", updatedAt: 301 }),
      makeSummary("late-child", { parent: "parent", mainView: true, updatedAt: 401 }),
      makeSummary("overridden-a", { parent: "parent", updatedAt: 410 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);
    harness.setSessions([
      makeSummary("parent", { updatedAt: 102 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", updatedAt: 301 }),
      makeSummary("late-child", { parent: "parent", updatedAt: 401 }),
      makeSummary("overridden-a", { parent: "parent", updatedAt: 410 }),
      makeSummary("winner-b", { parent: "parent-b", mainView: true, updatedAt: 420 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.["parent-b"]).toBe(true);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);

    // Aborted navigation (opening transitions loading -> idle while current stays unchanged):
    // when the stale metadata later arrives, its ancestors must not expand.
    act(() => {
      tree.current.reveal(SessionId("aborted-child"));
    });
    harness.setOpening({ state: "loading", sessionId: SessionId("aborted-child") });
    harness.setOpening({ state: "idle" });
    harness.setSessions([
      makeSummary("parent", { updatedAt: 102 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", updatedAt: 301 }),
      makeSummary("late-child", { parent: "parent", updatedAt: 401 }),
      makeSummary("overridden-a", { parent: "parent", updatedAt: 410 }),
      makeSummary("winner-b", { parent: "parent-b", mainView: true, updatedAt: 420 }),
      makeSummary("aborted-child", { parent: "parent", updatedAt: 430 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);

    // Failed navigation (opening transitions to error) or opening another panel while current
    // stays unchanged also cancels pending deferred expansion.
    act(() => {
      tree.current.reveal(SessionId("failed-child"));
    });
    harness.setOpening({ state: "loading", sessionId: SessionId("failed-child") });
    harness.setOpening({
      state: "error",
      sessionId: SessionId("failed-child"),
      message: "Session not found",
    });
    harness.setOpening({ state: "idle" });
    harness.setSessions([
      makeSummary("parent", { updatedAt: 102 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", updatedAt: 301 }),
      makeSummary("late-child", { parent: "parent", updatedAt: 401 }),
      makeSummary("overridden-a", { parent: "parent", updatedAt: 410 }),
      makeSummary("winner-b", { parent: "parent-b", mainView: true, updatedAt: 420 }),
      makeSummary("aborted-child", { parent: "parent", updatedAt: 430 }),
      makeSummary("failed-child", { parent: "parent", updatedAt: 440 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);

    act(() => {
      tree.current.reveal(SessionId("panel-cancelled-child"));
    });
    harness.setActivePanel("codexhost-group-chat");
    harness.setActivePanel(null);
    harness.setSessions([
      makeSummary("parent", { updatedAt: 102 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", updatedAt: 301 }),
      makeSummary("late-child", { parent: "parent", updatedAt: 401 }),
      makeSummary("overridden-a", { parent: "parent", updatedAt: 410 }),
      makeSummary("winner-b", { parent: "parent-b", mainView: true, updatedAt: 420 }),
      makeSummary("aborted-child", { parent: "parent", updatedAt: 430 }),
      makeSummary("failed-child", { parent: "parent", updatedAt: 440 }),
      makeSummary("panel-cancelled-child", { parent: "parent", updatedAt: 450 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);

    // Cancelling via sidebar row selection or passive navigation also prevents late expansion.
    act(() => {
      tree.current.reveal(SessionId("cancelled-by-sidebar"));
      tree.current.selectSidebarRow(SessionId("parent"));
    });
    harness.setSessions([
      makeSummary("parent", { mainView: true, updatedAt: 102 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", updatedAt: 301 }),
      makeSummary("late-child", { parent: "parent", updatedAt: 401 }),
      makeSummary("overridden-a", { parent: "parent", updatedAt: 410 }),
      makeSummary("winner-b", { parent: "parent-b", updatedAt: 420 }),
      makeSummary("aborted-child", { parent: "parent", updatedAt: 430 }),
      makeSummary("failed-child", { parent: "parent", updatedAt: 440 }),
      makeSummary("panel-cancelled-child", { parent: "parent", updatedAt: 450 }),
      makeSummary("cancelled-by-sidebar", { parent: "parent", updatedAt: 500 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);

    act(() => {
      tree.current.reveal(SessionId("cancelled-by-nav"));
    });
    harness.setMain("child");
    harness.setSessions([
      makeSummary("parent", { updatedAt: 102 }),
      makeSummary("parent-b", { updatedAt: 110 }),
      makeSummary("child", { parent: "parent", mainView: true, updatedAt: 201 }),
      makeSummary("grandchild", { parent: "child", updatedAt: 301 }),
      makeSummary("late-child", { parent: "parent", updatedAt: 401 }),
      makeSummary("overridden-a", { parent: "parent", updatedAt: 410 }),
      makeSummary("winner-b", { parent: "parent-b", updatedAt: 420 }),
      makeSummary("aborted-child", { parent: "parent", updatedAt: 430 }),
      makeSummary("failed-child", { parent: "parent", updatedAt: 440 }),
      makeSummary("panel-cancelled-child", { parent: "parent", updatedAt: 450 }),
      makeSummary("cancelled-by-sidebar", { parent: "parent", updatedAt: 500 }),
      makeSummary("cancelled-by-nav", { parent: "parent", updatedAt: 600 }),
    ]);
    expect(harness.viewStore.getSnapshot().threadExpansion?.parent).toBe(false);
  });
});
