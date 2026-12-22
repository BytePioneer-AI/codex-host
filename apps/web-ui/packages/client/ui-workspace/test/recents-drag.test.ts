// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  SessionStatus,
  SessionStatusSnapshot,
} from "@deepseek-ai/dsh-client-ui-session/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  SidebarGroupListStatus,
  SidebarGroupRoomItem,
  WorkspaceBrowserProps,
} from "../src/client/contract/slots.ts";
import { WorkspaceBrowser } from "../src/client/rows/WorkspaceBrowser.tsx";
import { createWorkspaceViewStore } from "../src/client/stores.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSummary(
  id: string,
  options: {
    parent?: string | null;
    updatedAt?: number;
    running?: boolean;
    blank?: boolean;
    title?: string;
    cwd?: string;
  } = {},
): SessionSummary {
  return {
    id: SessionId(id),
    title: options.blank ? "" : (options.title ?? id),
    displayTitle: options.blank ? "" : (options.title ?? id),
    running: options.running ?? false,
    blank: options.blank ?? false,
    retainedBy: {},
    updatedAt: options.updatedAt ?? 100,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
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

function makeDataTransfer() {
  const store = new Map<string, string>();
  const dt = {
    dropEffect: "none",
    effectAllowed: "all",
    types: [] as string[],
    setData(type: string, value: string) {
      store.set(type, value);
      if (!dt.types.includes(type)) dt.types.push(type);
    },
    getData(type: string) {
      return store.get(type) ?? "";
    },
    clearData() {
      store.clear();
      dt.types = [];
    },
  };
  return dt;
}

function dispatchDrag(
  target: Element,
  type: "dragstart" | "dragover" | "drop" | "dragend",
  dt: ReturnType<typeof makeDataTransfer>,
  coords: { clientX?: number; clientY?: number } = {},
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: coords.clientX ?? 50,
    clientY: coords.clientY ?? 10,
  });
  Object.defineProperty(event, "dataTransfer", { value: dt, configurable: true });
  target.dispatchEvent(event);
  return event;
}

function createHarness(options: {
  sessions: SessionSummary[];
  rooms?: SidebarGroupRoomItem[];
  workspaces?: WorkspaceView[];
  pinnedSessionIds?: SessionId[];
  threadExpansion?: Record<string, boolean>;
  hasMore?: boolean;
  onLoadMore?: (
    listStore: ReturnType<typeof createSnapshotStore<SessionListState>>,
    workspaceId?: WorkspaceId,
  ) => void;
}) {
  const listStore = createSnapshotStore<SessionListState>({
    ids: options.sessions.map((s) => s.id),
    byId: Object.fromEntries(options.sessions.map((s) => [s.id, s])),
    phase: "ready",
    loading: false,
    hasMore: options.hasMore ?? false,
    projectionsBySession: {},
  });
  const statusStore = createSnapshotStore<SessionStatusSnapshot>(
    new Map<SessionId, SessionStatus>(),
  );
  const workspacesStore = createSnapshotStore({
    items: options.workspaces ?? [],
    archivedSessionIds: [] as SessionId[],
    pinnedSessionIds: options.pinnedSessionIds ?? ([] as SessionId[]),
    pinnedWorkspaceIds: [] as string[],
    sections: [],
    threadSections: [],
    collapsedWorkspaceIds: [] as string[],
    phase: "ready" as const,
    state: "idle" as const,
    canStartProjectless: true,
    threadSectionsV1: false,
  });
  const viewStore = createWorkspaceViewStore().create();
  viewStore.actions.setGroupExpanded("", true);
  for (const ws of options.workspaces ?? []) {
    viewStore.actions.setGroupExpanded(ws.workspaceId, true);
  }
  if (options.threadExpansion !== undefined) {
    const ids = Object.entries(options.threadExpansion)
      .filter(([, expanded]) => expanded)
      .map(([id]) => id);
    if (ids.length > 0) viewStore.actions.setThreadsExpanded(ids, true);
  }
  const groupRoomsStore = createSnapshotStore<readonly SidebarGroupRoomItem[]>(options.rooms ?? []);
  const groupStatusStore = createSnapshotStore<SidebarGroupListStatus>({
    loading: false,
    listError: false,
    failedHostIds: [],
  });
  const panelInfoStore = createSnapshotStore({
    activePanelId: null as string | null,
    openPanelIds: [] as string[],
  });

  const noop = () => {};
  const t = (key: string, params?: Record<string, string | number>): string =>
    params ? `${key}:${JSON.stringify(params)}` : key;

  const renderSlot: WorkspaceBrowserProps["renderSlot"] = (name, props) => {
    if (name === "sidebar.workspaces.groups.row") {
      const rowProps = props as { roomId: string; rowKey: string };
      return createElement(
        "div",
        {
          role: "treeitem",
          "data-row-key": rowProps.rowKey,
          "data-group-room-id": rowProps.roomId,
        },
        rowProps.roomId,
      );
    }
    return null;
  };

  const props: WorkspaceBrowserProps = {
    wide: true,
    expandSidebar: noop,
    usePanelInfo: makeHook(panelInfoStore),
    useSessions: makeHook(listStore),
    useSessionStatus: makeHook(statusStore),
    useWorkspaces: makeHook(workspacesStore),
    useStore: makeHook(viewStore.store),
    actions: viewStore.actions,
    renderSlot,
    setThreadTreeCollapseStyle: async () => true,
    useWorkspacePreferences: makeHook(
      createSnapshotStore({
        value: { threadTreeCollapseStyle: "summary" },
        user: { threadTreeCollapseStyle: "summary" },
      } as never),
    ),
    useDirectoryFlow: makeHook(createSnapshotStore(false)),
    useHostInfo: makeHook(createSnapshotStore({ home: "/home/test" } as never)),
    useWorkspaceShortcuts: makeHook(
      createSnapshotStore({
        searchRequest: 0,
        activityViewRequest: 0,
        addRequested: false,
        directoryBusy: false,
        renameTarget: null,
        forkError: null,
      }),
    ),
    useShortcuts: makeHook(createSnapshotStore([] as never)),
    useNativeThreads: makeHook(createSnapshotStore(new Set<SessionId>())),
    useMovingSectionSessions: makeHook(createSnapshotStore(new Set<SessionId>())),
    useGroupRooms: makeHook(groupRoomsStore),
    useGroupListStatus: makeHook(groupStatusStore),
    useHostScopeFilter: makeHook(
      createSnapshotStore({ selectedHost: "all", perHost: {} } as never),
    ),
    setHostScopeFilter: noop,
    requestSearch: noop,
    requestAddWorkspace: noop,
    closeAddWorkspace: noop,
    setDirectoryBusy: noop,
    dismissForkError: noop,
    startSession: noop,
    copyWorkingDirectory: noop,
    open: vi.fn(),
    openGroupMemberThread: noop,
    searchSessions: async () => ({ items: [], hasMore: false }),
    searchResultLimit: 20,
    refreshSessions: noop,
    loadMoreSessions: (workspaceId) => options.onLoadMore?.(listStore, workspaceId),
    requestSessionRename: noop,
    notifyArchivedNotOpenable: noop,
    renameWorkspace: async () => {},
    deleteWorkspace: async () => {},
    insertWorkspaceBefore: async () => {},
    unarchiveSession: async () => {},
    createWorkspace: async () => ({}) as WorkspaceView,
    t: t as never,
  };

  return { props, listStore, workspacesStore, viewStore };
}

function groupRowKeys(container: HTMLElement, groupKey: string): string[] {
  const group = container.querySelector(`[data-sidebar-group="${groupKey}"]`);
  if (!group) return [];
  return [...group.querySelectorAll<HTMLElement>('[role="treeitem"][data-row-key]')]
    .map((el) => el.dataset.rowKey ?? "")
    .filter((key) => !key.startsWith("workspace:"));
}

function mockGroupRects(container: HTMLElement, groupKey = "") {
  const group = container.querySelector(`[data-sidebar-group="${groupKey}"]`);
  if (!group) return;
  const rows = [...group.querySelectorAll<HTMLElement>('[role="treeitem"][data-row-key]')];
  rows.forEach((row, i) => {
    const top = i * 40;
    row.getBoundingClientRect = () =>
      ({ top, bottom: top + 36, left: 0, right: 260, width: 260, height: 36 }) as DOMRect;
  });
  const wrappers = [...group.querySelectorAll<HTMLElement>("[data-recent-entry-key]")];
  wrappers.forEach((el) => {
    const firstRow = el.querySelector<HTMLElement>('[role="treeitem"][data-row-key]');
    if (!firstRow) return;
    const rect = firstRow.getBoundingClientRect();
    el.getBoundingClientRect = () => rect;
  });
}

describe("Recents drag-and-drop with expanded rows", () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];

  afterEach(() => {
    for (const root of roots) act(() => root.unmount());
    roots.length = 0;
    for (const el of containers) el.remove();
    containers.length = 0;
    try {
      window.localStorage?.clear?.();
    } catch {
      // ignore in node/jsdom without storage file
    }
  });

  function mount(node: ReactNode): HTMLElement {
    const container = document.createElement("div");
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(node));
    return container;
  }

  function buildSessions(count: number, extraActive = 1): SessionSummary[] {
    return [
      ...Array.from({ length: extraActive }, (_, idx) =>
        makeSummary(`active-${idx + 1}`, { updatedAt: 5500 - idx * 100, running: true }),
      ),
      ...Array.from({ length: count }, (_, idx) =>
        makeSummary(`s-${idx + 1}`, { updatedAt: 4000 - idx * 100 }),
      ),
    ];
  }

  it("reorders initial, expanded, and load-more Recents rows (including fast same-tick drags and archiving)", () => {
    const page2 = Array.from({ length: 10 }, (_, idx) =>
      makeSummary(`s-${idx + 16}`, { updatedAt: 2000 - idx * 100 }),
    );
    const harness = createHarness({
      sessions: buildSessions(15),
      hasMore: true,
      onLoadMore: (listStore) => {
        listStore.update((draft) => {
          for (const item of page2) {
            draft.ids.push(item.id);
            draft.byId[item.id] = item;
          }
          draft.hasMore = false;
        });
      },
    });
    const container = mount(createElement(WorkspaceBrowser, harness.props));

    expect(groupRowKeys(container, "")).toEqual([
      "recent:active-1",
      "recent:s-1",
      "recent:s-2",
      "recent:s-3",
      "recent:s-4",
      "recent:s-5",
    ]);

    // 1. Reorder within initial 5 first (s-5 before s-1)
    mockGroupRects(container);
    const dt0 = makeDataTransfer();
    const s5 = container.querySelector('[data-row-key="recent:s-5"]')!;
    const s1 = container.querySelector('[data-row-key="recent:s-1"]')!;
    act(() => {
      dispatchDrag(s5, "dragstart", dt0);
      dispatchDrag(s1, "dragover", dt0, { clientY: s1.getBoundingClientRect().top + 4 });
      dispatchDrag(s1, "drop", dt0, { clientY: s1.getBoundingClientRect().top + 4 });
      dispatchDrag(s5, "dragend", dt0);
    });
    expect(groupRowKeys(container, "").slice(0, 3)).toEqual([
      "recent:active-1",
      "recent:s-5",
      "recent:s-1",
    ]);

    // 2. Click "Show more" to reveal s-6..s-15
    const expandBtn = container.querySelector<HTMLButtonElement>('[data-row-key="overflow:"]');
    expect(expandBtn).not.toBeNull();
    act(() => expandBtn!.click());
    expect(groupRowKeys(container, "")).toHaveLength(16);

    // 3. Drag expanded row s-10 before s-8
    mockGroupRects(container);
    const s10 = container.querySelector('[data-row-key="recent:s-10"]')!;
    const s8 = container.querySelector('[data-row-key="recent:s-8"]')!;
    const dt1 = makeDataTransfer();
    act(() => {
      dispatchDrag(s10, "dragstart", dt1);
    });
    act(() => {
      dispatchDrag(s8, "dragover", dt1, { clientY: s8.getBoundingClientRect().top + 4 });
    });
    act(() => {
      dispatchDrag(s8, "drop", dt1, { clientY: s8.getBoundingClientRect().top + 4 });
      dispatchDrag(s10, "dragend", dt1);
    });
    const afterExpandedDrag = groupRowKeys(container, "");
    expect(afterExpandedDrag.indexOf("recent:s-10")).toBe(
      afterExpandedDrag.indexOf("recent:s-8") - 1,
    );

    // 4. Fast same-tick drag of expanded row s-12 before initial row s-2
    mockGroupRects(container);
    const s12 = container.querySelector('[data-row-key="recent:s-12"]')!;
    const s2 = container.querySelector('[data-row-key="recent:s-2"]')!;
    const dt2 = makeDataTransfer();
    act(() => {
      dispatchDrag(s12, "dragstart", dt2);
      dispatchDrag(s2, "dragover", dt2, { clientY: s2.getBoundingClientRect().top + 4 });
      dispatchDrag(s2, "drop", dt2, { clientY: s2.getBoundingClientRect().top + 4 });
      dispatchDrag(s12, "dragend", dt2);
    });
    const afterCrossBoundary = groupRowKeys(container, "");
    expect(afterCrossBoundary.indexOf("recent:s-12")).toBe(
      afterCrossBoundary.indexOf("recent:s-2") - 1,
    );

    // 5. Click "Show more" again to fetch page 2 (s-16..s-25) and drag s-20 before s-18
    const expandMoreBtn = container.querySelector<HTMLButtonElement>('[data-row-key="overflow:"]');
    expect(expandMoreBtn).not.toBeNull();
    act(() => expandMoreBtn!.click());
    expect(groupRowKeys(container, "")).toHaveLength(26);

    mockGroupRects(container);
    const s20 = container.querySelector('[data-row-key="recent:s-20"]')!;
    const s18 = container.querySelector('[data-row-key="recent:s-18"]')!;
    const dt3 = makeDataTransfer();
    act(() => {
      dispatchDrag(s20, "dragstart", dt3);
      dispatchDrag(s18, "dragover", dt3, { clientY: s18.getBoundingClientRect().top + 4 });
      dispatchDrag(s18, "drop", dt3, { clientY: s18.getBoundingClientRect().top + 4 });
      dispatchDrag(s20, "dragend", dt3);
    });
    const afterPage2 = groupRowKeys(container, "");
    expect(afterPage2.indexOf("recent:s-20")).toBe(afterPage2.indexOf("recent:s-18") - 1);

    // 6. Archive consecutive dragged rows (s-10, s-8) and confirm remaining order stays intact
    act(() => {
      harness.workspacesStore.update((draft) => {
        draft.archivedSessionIds = [SessionId("s-10")];
      });
    });
    const afterArchive1 = groupRowKeys(container, "");
    expect(afterArchive1).not.toContain("recent:s-10");
    expect(afterArchive1.indexOf("recent:s-12")).toBe(afterArchive1.indexOf("recent:s-2") - 1);
    expect(afterArchive1.indexOf("recent:s-20")).toBe(afterArchive1.indexOf("recent:s-18") - 1);

    // 7. Cross-priority drag (ordinary s-20 onto active-1) is rejected; active-1 stays #0
    mockGroupRects(container);
    const active1 = container.querySelector('[data-row-key="recent:active-1"]')!;
    const s20Again = container.querySelector('[data-row-key="recent:s-20"]')!;
    const dt4 = makeDataTransfer();
    act(() => {
      dispatchDrag(s20Again, "dragstart", dt4);
      dispatchDrag(active1, "dragover", dt4, { clientY: active1.getBoundingClientRect().top + 4 });
      dispatchDrag(active1, "drop", dt4, { clientY: active1.getBoundingClientRect().top + 4 });
      dispatchDrag(s20Again, "dragend", dt4);
    });
    expect(groupRowKeys(container, "")[0]).toBe("recent:active-1");
  });

  it("commits on dragend fallback, cancels cleanly on Escape, and ignores dropEffect='copy'", () => {
    const harness = createHarness({ sessions: buildSessions(8) });
    const container = mount(createElement(WorkspaceBrowser, harness.props));
    act(() => container.querySelector<HTMLButtonElement>('[data-row-key="overflow:"]')!.click());

    // Dragend fallback without drop event
    mockGroupRects(container);
    const s7 = container.querySelector('[data-row-key="recent:s-7"]')!;
    const s6 = container.querySelector('[data-row-key="recent:s-6"]')!;
    const dt1 = makeDataTransfer();
    act(() => {
      dispatchDrag(s7, "dragstart", dt1);
      dispatchDrag(s6, "dragover", dt1, { clientY: s6.getBoundingClientRect().top + 4 });
      dispatchDrag(s7, "dragend", dt1);
    });
    const afterEndFallback = groupRowKeys(container, "");
    expect(afterEndFallback.indexOf("recent:s-7")).toBe(afterEndFallback.indexOf("recent:s-6") - 1);

    // Escape cancels an in-flight drag even when no custom sections exist
    mockGroupRects(container);
    const s8 = container.querySelector('[data-row-key="recent:s-8"]')!;
    const s1 = container.querySelector('[data-row-key="recent:s-1"]')!;
    const dt2 = makeDataTransfer();
    act(() => {
      dispatchDrag(s8, "dragstart", dt2);
    });
    act(() => {
      dispatchDrag(s1, "dragover", dt2, { clientY: s1.getBoundingClientRect().top + 4 });
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    act(() => {
      dispatchDrag(s8, "dragend", dt2);
    });
    expect(groupRowKeys(container, "").indexOf("recent:s-8")).toBeGreaterThan(
      groupRowKeys(container, "").indexOf("recent:s-1"),
    );

    // dropEffect === "copy" (tear-off / composer @reference) must not commit stale reorder
    mockGroupRects(container);
    const dt3 = makeDataTransfer();
    act(() => {
      dispatchDrag(s8, "dragstart", dt3);
      dispatchDrag(s1, "dragover", dt3, { clientY: s1.getBoundingClientRect().top + 4 });
      dt3.dropEffect = "copy";
      dispatchDrag(s8, "dragend", dt3);
    });
    expect(groupRowKeys(container, "").indexOf("recent:s-8")).toBeGreaterThan(
      groupRowKeys(container, "").indexOf("recent:s-1"),
    );
  });

  it("keeps [data-thread-branch] as direct children of groupSessions and accepts drops over expanded child rows", () => {
    const sessions = [
      ...buildSessions(6, 0),
      makeSummary("s-6-child", { parent: "s-6", updatedAt: 3450 }),
    ];
    const harness = createHarness({
      sessions,
      threadExpansion: { "s-6": true },
    });
    const container = mount(createElement(WorkspaceBrowser, harness.props));
    act(() => container.querySelector<HTMLButtonElement>('[data-row-key="overflow:"]')!.click());

    const recentGroup = container.querySelector('[data-sidebar-group=""]')!;
    const groupSessions = recentGroup.querySelector('[role="group"]')!;
    const directBranches = [...groupSessions.children].filter((el) =>
      el.hasAttribute("data-thread-branch"),
    );
    expect(directBranches.length).toBe(6);

    // Drag s-1 onto expanded child row s-6-child -> should insert s-1 AFTER s-6
    mockGroupRects(container);
    const s1 = container.querySelector('[data-row-key="recent:s-1"]')!;
    const childRow = container.querySelector('[data-row-key="recent:s-6-child"]')!;
    expect(childRow).not.toBeNull();
    const dt = makeDataTransfer();
    act(() => {
      dispatchDrag(s1, "dragstart", dt);
      dispatchDrag(childRow, "dragover", dt, {
        clientY: childRow.getBoundingClientRect().top + 10,
      });
      dispatchDrag(childRow, "drop", dt, { clientY: childRow.getBoundingClientRect().top + 10 });
      dispatchDrag(s1, "dragend", dt);
    });
    const keys = groupRowKeys(container, "");
    expect(keys.indexOf("recent:s-1")).toBeGreaterThan(keys.indexOf("recent:s-6-child"));
  });

  it("reorders Group Chat entries in Recents and accepts drops onto collapsed group extraMembers", () => {
    const sessions = [
      ...buildSessions(7, 0),
      makeSummary("grp-visible-member", { updatedAt: 3450 }),
    ];
    const rooms: SidebarGroupRoomItem[] = [
      {
        roomId: "room-1",
        title: "Group Chat",
        updatedAt: 3460,
        pinned: false,
        memberThreadIds: ["grp-visible-member"],
        hiddenMemberThreadIds: [],
      },
    ];
    const harness = createHarness({
      sessions,
      rooms,
    });
    const container = mount(createElement(WorkspaceBrowser, harness.props));
    act(() => container.querySelector<HTMLButtonElement>('[data-row-key="overflow:"]')!.click());

    // 1. Drag Group Chat room-1 before s-1
    mockGroupRects(container);
    const roomWrapper = container.querySelector('[data-recent-entry-key="g:room-1"]')!;
    const s1 = container.querySelector('[data-row-key="recent:s-1"]')!;
    const dt1 = makeDataTransfer();
    act(() => {
      dispatchDrag(roomWrapper, "dragstart", dt1);
      dispatchDrag(s1, "dragover", dt1, { clientY: s1.getBoundingClientRect().top + 4 });
      dispatchDrag(s1, "drop", dt1, { clientY: s1.getBoundingClientRect().top + 4 });
      dispatchDrag(roomWrapper, "dragend", dt1);
    });
    expect(groupRowKeys(container, "")[0]).toBe("recent-group:room-1");

    // 2. Drag s-7 onto extraMember row below room-1 -> cleanly drops after room-1
    mockGroupRects(container);
    const s7 = container.querySelector('[data-row-key="recent:s-7"]')!;
    const extraRow = container.querySelector(
      '[data-sidebar-group=""] [data-row-key="recent:grp-visible-member"]',
    )!;
    expect(extraRow).not.toBeNull();
    const dt2 = makeDataTransfer();
    act(() => {
      dispatchDrag(s7, "dragstart", dt2);
      dispatchDrag(extraRow, "dragover", dt2, {
        clientY: roomWrapper.getBoundingClientRect().bottom - 2,
      });
      dispatchDrag(extraRow, "drop", dt2, {
        clientY: roomWrapper.getBoundingClientRect().bottom - 2,
      });
      dispatchDrag(s7, "dragend", dt2);
    });
    const keysAfter = groupRowKeys(container, "");
    expect(keysAfter.indexOf("recent:s-7")).toBe(
      keysAfter.indexOf("recent:grp-visible-member") + 1,
    );
  });

  it("reorders expanded rows inside a Workspace after clicking Show more", () => {
    const sessions = buildSessions(12, 0);
    const wsId = "ws-1" as WorkspaceId;
    const workspaces: WorkspaceView[] = [
      {
        workspaceId: wsId,
        path: "/workspace/demo",
        title: "demo",
        createdAt: "2026-06-01T10:00:00.000Z",
        sessionIds: sessions.map((s) => s.id),
      },
    ];
    const harness = createHarness({ sessions, workspaces });
    const container = mount(createElement(WorkspaceBrowser, harness.props));

    const wsExpand = container.querySelector<HTMLButtonElement>('[data-row-key="overflow:ws-1"]');
    expect(wsExpand).not.toBeNull();
    act(() => wsExpand!.click());
    expect(groupRowKeys(container, "ws-1")).toHaveLength(12);

    mockGroupRects(container, "ws-1");
    const s10 = container.querySelector('[data-row-key="session:s-10"]')!;
    const s7 = container.querySelector('[data-row-key="session:s-7"]')!;
    const dt = makeDataTransfer();
    act(() => {
      dispatchDrag(s10, "dragstart", dt);
    });
    act(() => {
      dispatchDrag(s7, "dragover", dt, { clientY: s7.getBoundingClientRect().top + 4 });
    });
    act(() => {
      dispatchDrag(s7, "drop", dt, { clientY: s7.getBoundingClientRect().top + 4 });
      dispatchDrag(s10, "dragend", dt);
    });
    const wsKeys = groupRowKeys(container, "ws-1");
    expect(wsKeys.indexOf("session:s-10")).toBe(wsKeys.indexOf("session:s-7") - 1);
  });
});
