// @vitest-environment jsdom
import {
  act,
  createElement,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  SessionStatus,
  SessionStatusSnapshot,
} from "@deepseek-ai/dsh-client-ui-session/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { createWorkspaceViewStore } from "@deepseek-ai/dsh-client-ui-workspace/src/client/stores.ts";
import type {
  SidebarGroupListStatus,
  SidebarGroupRoomItem,
  WorkspaceBrowserProps,
} from "@deepseek-ai/dsh-client-ui-workspace/src/client/contract/slots.ts";
import { WorkspaceBrowser } from "@deepseek-ai/dsh-client-ui-workspace/src/client/rows/WorkspaceBrowser.tsx";
import { GroupThreadTreeBranch } from "@deepseek-ai/dsh-client-ui-workspace/src/client/rows/ThreadTreeControls.tsx";
import { ThreadTreeViewProvider } from "@deepseek-ai/dsh-client-ui-workspace/src/client/rows/ThreadTreeView.tsx";
import { SessionNodeItem } from "@deepseek-ai/dsh-client-ui-workspace/src/client/rows/Rows.tsx";
import { navigateSidebar } from "@deepseek-ai/dsh-client-ui-workspace/src/client/rows/sidebar-keyboard.ts";
import {
  indexThreadForest,
  shiftThreadTreeDepth,
} from "@deepseek-ai/dsh-client-ui-workspace/src/client/thread-tree.ts";
import {
  deriveThreadForest,
  type SessionRowState,
} from "@deepseek-ai/dsh-client-ui-workspace/src/client/tree.ts";
import { GroupSidebarRowView } from "../src/client/groups/GroupSidebarRow.tsx";
import { GroupSidebarSection } from "../src/client/groups/GroupSidebarSection.tsx";
import { deriveSidebarGroupRooms } from "../src/client/groups/derive.ts";
import { GroupStore } from "../src/client/groups/store.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSummary(
  id: string,
  options: {
    parent?: string | null;
    updatedAt?: number;
    blank?: boolean;
    title?: string;
    cwd?: string;
    remote?: { hostId: string; displayName: string; state: string; color?: string };
  } = {},
): SessionSummary {
  return {
    id: SessionId(id),
    title: options.blank ? "" : (options.title ?? id),
    displayTitle: options.blank ? "" : (options.title ?? id),
    running: false,
    blank: options.blank ?? false,
    retainedBy: {},
    updatedAt: options.updatedAt ?? 100,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    projectionValues: {
      threadTreeParent: options.parent ?? null,
      threadReference: {
        hostId: options.remote?.hostId ?? "local",
        ...(options.remote ? { threadId: id } : {}),
      },
      ...(options.remote ? { remoteHost: options.remote } : {}),
    },
  };
}

function makeRoom(
  roomId: string,
  title: string,
  members: ReadonlyArray<{
    readonly memberId: string;
    readonly threadId: string;
    readonly hostId?: GroupRoom["members"][number]["hostId"];
    readonly displayName?: string;
    readonly showInSidebar?: boolean;
    readonly remote?: GroupRoom["members"][number]["remote"];
  }>,
  overrides: Partial<GroupRoom> = {},
): GroupRoom {
  return {
    roomId,
    title,
    defaultCwd: "/workspace/demo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: members.map((member) => ({
      memberId: member.memberId,
      threadId: member.threadId,
      ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
      handle: member.memberId,
      displayName: member.displayName ?? member.memberId,
      harnessId: "claude-code",
      status: "active",
      ...(member.showInSidebar !== undefined ? { showInSidebar: member.showInSidebar } : {}),
      ...(member.remote !== undefined ? { remote: member.remote } : {}),
      joinedAtSeq: 0,
      lastDeliveredSeq: 1,
      lastRosterVersion: 1,
      lastMemoryVersion: 0,
      createdAt: "2026-06-01T10:00:00.000Z",
    })),
    ...overrides,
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
  rooms: GroupRoom[];
  sessions: SessionSummary[];
  workspaces?: WorkspaceView[];
  sectionExpansion?: Record<string, boolean>;
  threadExpansion?: Record<string, boolean>;
  dismissedReturnKeys?: string[];
}) {
  const openSpy = vi.fn();
  const listStore = createSnapshotStore<SessionListState>({
    ids: options.sessions.map((s) => s.id),
    byId: Object.fromEntries(options.sessions.map((s) => [s.id, s])),
    phase: "ready",
    loading: false,
    hasMore: false,
    projectionsBySession: {},
  });
  const statusStore = createSnapshotStore<SessionStatusSnapshot>(
    new Map<SessionId, SessionStatus>(),
  );
  const workspacesStore = createSnapshotStore({
    items: options.workspaces ?? [],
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
  const viewStore = createWorkspaceViewStore().create();
  viewStore.actions.setGroupExpanded("", true);
  if (options.sectionExpansion !== undefined) {
    for (const [key, expanded] of Object.entries(options.sectionExpansion)) {
      viewStore.actions.setSectionExpanded(key, expanded);
    }
  }
  if (options.threadExpansion !== undefined) {
    const ids = Object.entries(options.threadExpansion)
      .filter(([, expanded]) => expanded)
      .map(([id]) => id);
    if (ids.length > 0) viewStore.actions.setThreadsExpanded(ids, true);
  }

  const groupStore = new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: (threadId) => {
      openSpy(threadId);
    },
    isGroupPanelActive: () => false,
    markMemberSessionsRead: () => {},
  });
  groupStore.store.update((draft) => {
    draft.rooms = options.rooms;
    draft.showInSidebar = true;
    draft.listStatus = "ready";
    if (options.dismissedReturnKeys !== undefined) {
      draft.dismissedReturnKeys = options.dismissedReturnKeys;
    }
  });
  groupStore.reconcileSessionList(listStore.getSnapshot());

  const groupRoomsStore = createSnapshotStore<readonly SidebarGroupRoomItem[]>(
    deriveSidebarGroupRooms(options.rooms, listStore.getSnapshot()),
  );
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
  const t = (key: string, params?: Record<string, string | number>): string => {
    if (!params) return key;
    return `${key}:${JSON.stringify(params)}`;
  };

  const renderSlot: WorkspaceBrowserProps["renderSlot"] = (name, props) => {
    if (name === "sidebar.workspaces.groups.section") {
      const sectionProps = props as ComponentProps<typeof GroupSidebarSection>;
      return createElement(GroupSidebarSection, {
        ...sectionProps,
        usePanelInfo: makeHook(panelInfoStore),
        groupStore,
        sessionsList: listStore,
        sessionStatus: statusStore,
        groupPanelId: "codexhost-group-chat",
        t: t as never,
      });
    }
    if (name === "sidebar.workspaces.groups.row") {
      const rowProps = props as {
        roomId: string;
        rowKey: string;
        placement: "pinned" | "recent";
        showHost?: boolean;
        memberExpand?: ComponentProps<typeof GroupSidebarRowView>["memberExpand"];
      };
      const room = options.rooms.find((r) => r.roomId === rowProps.roomId);
      if (!room) return null;
      return createElement(GroupSidebarRowView, {
        room,
        rowKey: rowProps.rowKey,
        placement: rowProps.placement,
        showHost: rowProps.showHost,
        selected: false,
        memberExpand: rowProps.memberExpand,
        groupStore,
        sessionsList: listStore,
        sessionStatus: statusStore,
        groupPanelId: "codexhost-group-chat",
        t: t as never,
      });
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
    useSessionOpening: makeHook(createSnapshotStore({ state: "idle" as const })),
    setHostScopeFilter: noop,
    requestSearch: noop,
    requestAddWorkspace: noop,
    closeAddWorkspace: noop,
    setDirectoryBusy: noop,
    dismissForkError: noop,
    startSession: noop,
    copyWorkingDirectory: noop,
    open: openSpy,
    openGroupMemberThread: (roomId, threadId) => {
      groupStore.jumpToMemberThread(roomId, threadId);
    },
    searchSessions: async () => ({ items: [], hasMore: false }),
    searchResultLimit: 20,
    refreshSessions: noop,
    loadMoreSessions: noop,
    requestSessionRename: noop,
    notifyArchivedNotOpenable: noop,
    renameWorkspace: async () => {},
    deleteWorkspace: async () => {},
    insertWorkspaceBefore: async () => {},
    unarchiveSession: async () => {},
    createWorkspace: async () => ({}) as WorkspaceView,
    t: t as never,
  };

  return { props, groupStore, openSpy, listStore, viewStore };
}

describe("PR #2297 sidebar group delegation tree regressions", () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];

  afterEach(() => {
    for (const root of roots) {
      act(() => root.unmount());
    }
    roots.length = 0;
    for (const el of containers) {
      el.remove();
    }
    containers.length = 0;
  });

  function mount(node: ReactNode): HTMLElement {
    const container = document.createElement("div");
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => {
      root.render(node);
    });
    return container;
  }

  it("calls jumpToMemberThread across Recent, Pinned, and Group Chats (and uses open for Split)", () => {
    const sharedRoom = makeRoom(
      "room-pinned",
      "Pinned Room",
      [{ memberId: "m-1", threadId: "t-member", displayName: "Alice" }],
      { pinned: true, updatedAt: "2026-06-01T10:06:00.000Z" },
    );
    const recentRoom = makeRoom(
      "room-recent",
      "Recent Room",
      [{ memberId: "m-2", threadId: "t-member", displayName: "Alice" }],
      { pinned: false, updatedAt: "2026-06-01T10:05:00.000Z" },
    );
    const sessions = [makeSummary("t-member", { updatedAt: 500 })];

    const workspaceHarness = createHarness({
      rooms: [sharedRoom, recentRoom],
      sessions,
      sectionExpansion: {
        pinned: true,
        groups: true,
        "workspace:": true,
        "pinned-group:room-pinned": true,
        "group:room-recent": true,
        "recent-group:room-recent": true,
      },
      dismissedReturnKeys: ["room-pinned:t-member", "room-recent:t-member"],
    });
    const wsEl = mount(createElement(WorkspaceBrowser, workspaceHarness.props));

    // 1. Pinned view click
    const pinnedMember = wsEl.querySelector<HTMLElement>(
      '[data-row-key="pinned-group:room-pinned:t-member"]',
    );
    expect(pinnedMember).not.toBeNull();
    act(() => pinnedMember!.click());
    expect(workspaceHarness.groupStore.store.getSnapshot().returnToGroupRoomId).toBe("room-pinned");
    expect(workspaceHarness.groupStore.store.getSnapshot().dismissedReturnKeys).not.toContain(
      "room-pinned:t-member",
    );

    // 2. Group Chats section view click
    const sectionMember = wsEl.querySelector<HTMLElement>(
      '[data-row-key="group:room-recent:t-member"]',
    );
    expect(sectionMember).not.toBeNull();
    act(() => sectionMember!.click());
    expect(workspaceHarness.groupStore.store.getSnapshot().returnToGroupRoomId).toBe("room-recent");
    expect(workspaceHarness.groupStore.store.getSnapshot().dismissedReturnKeys).not.toContain(
      "room-recent:t-member",
    );

    // 3. Recent view click (reset dismissal first to prove Recent also resets it)
    workspaceHarness.groupStore.dismissReturnBanner("room-recent", "t-member");
    expect(workspaceHarness.groupStore.store.getSnapshot().dismissedReturnKeys).toContain(
      "room-recent:t-member",
    );
    const recentMember = wsEl.querySelector<HTMLElement>(
      '[data-row-key="recent-group:room-recent:t-member"]',
    );
    expect(recentMember).not.toBeNull();
    act(() => recentMember!.click());
    expect(workspaceHarness.groupStore.store.getSnapshot().returnToGroupRoomId).toBe("room-recent");
    expect(workspaceHarness.groupStore.store.getSnapshot().dismissedReturnKeys).not.toContain(
      "room-recent:t-member",
    );

    // Alt+Click uses ordinary split open without mutating group return context
    workspaceHarness.groupStore.clearReturnToGroup();
    act(() => {
      recentMember!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, altKey: true }),
      );
    });
    expect(workspaceHarness.openSpy).toHaveBeenLastCalledWith("t-member", { split: true });
    expect(workspaceHarness.groupStore.store.getSnapshot().returnToGroupRoomId).toBeNull();
  });

  it("keeps fallback rows clickable for blank/unloaded local members, disabled for remote members, and excludes hidden-member descendants from Recent extraMembers", () => {
    const room = makeRoom(
      "room-mixed",
      "Mixed",
      [
        {
          memberId: "m-hidden",
          threadId: "t-hidden",
          displayName: "Hidden Parent",
          showInSidebar: false,
        },
        {
          memberId: "m-visible",
          threadId: "t-visible",
          displayName: "Visible Child",
          showInSidebar: true,
        },
        { memberId: "m-blank", threadId: "t-blank", displayName: "Blank Local" },
        { memberId: "m-unloaded", threadId: "t-unloaded", displayName: "Paged Local" },
        {
          memberId: "m-remote",
          threadId: "web-remote:p1:s1",
          displayName: "Remote Offline",
          remote: { hostId: "remote-peer:p1", displayName: "Peer 1", online: false },
        },
      ],
      { updatedAt: "2026-06-01T10:05:00.000Z" },
    );
    const sessions = [
      makeSummary("t-hidden", { updatedAt: 200 }),
      makeSummary("t-visible", { parent: "t-hidden", updatedAt: 300 }),
      makeSummary("t-blank", { blank: true, updatedAt: 100 }),
    ];
    const harness = createHarness({
      rooms: [room],
      sessions,
      sectionExpansion: {
        groups: true,
        "workspace:": true,
        "recent-group:room-mixed": true,
        "group:room-mixed": true,
      },
      threadExpansion: {
        "t-hidden": true,
      },
    });
    const el = mount(createElement(WorkspaceBrowser, harness.props));

    // Hidden parent + visible child are rendered in the group tree, NOT duplicated in extraMembers (recent:t-visible)
    expect(el.querySelectorAll('[data-row-key="recent-group:room-mixed:t-hidden"]')).toHaveLength(
      1,
    );
    expect(el.querySelectorAll('[data-row-key="recent-group:room-mixed:t-visible"]')).toHaveLength(
      1,
    );
    expect(el.querySelector('[data-row-key="recent:t-visible"]')).toBeNull();

    // Blank & unloaded local fallback rows are clickable and call jumpToMemberThread
    const blankRow = el.querySelector<HTMLElement>('[data-row-key="group:room-mixed:t-blank"]');
    const unloadedRow = el.querySelector<HTMLElement>(
      '[data-row-key="group:room-mixed:t-unloaded"]',
    );
    expect(blankRow?.textContent).toContain("Blank Local");
    expect(unloadedRow?.textContent).toContain("Paged Local");
    act(() => blankRow!.click());
    expect(harness.openSpy).toHaveBeenLastCalledWith("t-blank");
    act(() => unloadedRow!.click());
    expect(harness.openSpy).toHaveBeenLastCalledWith("t-unloaded");

    // Remote non-openable fallback row is disabled and does not navigate on click
    const remoteRow = el.querySelector<HTMLElement>(
      '[data-row-key="group:room-mixed:web-remote:p1:s1"]',
    );
    expect(remoteRow?.getAttribute("aria-disabled")).toBe("true");
    const callsBefore = harness.openSpy.mock.calls.length;
    act(() => remoteRow!.click());
    expect(harness.openSpy.mock.calls.length).toBe(callsBefore);
  });

  it("keeps group Show more projection keys unique and navigates ArrowLeft back to the group parent", () => {
    const sessions = [
      makeSummary("member-a", { updatedAt: 1 }),
      ...Array.from({ length: 7 }, (_, i) =>
        makeSummary(`child-${i}`, { parent: "member-a", updatedAt: i + 10 }),
      ),
    ];
    const harness = createHarness({
      rooms: [],
      sessions,
      threadExpansion: { "member-a": true },
    });
    const forest = deriveThreadForest(
      harness.listStore.getSnapshot(),
      {
        pinnedSessionIds: [],
        archivedSessionIds: [],
        archivedFilter: "default",
      } satisfies SessionRowState,
      new Map(),
    );
    const forestById = indexThreadForest(forest);
    const mainNode = forestById.get(SessionId("member-a"))!;
    const groupNode = shiftThreadTreeDepth(mainNode, 1, "group:room-1");

    const el = mount(
      createElement(
        ThreadTreeViewProvider,
        { browser: harness.props },
        createElement(
          "div",
          {
            role: "tree",
            onKeyDown: navigateSidebar as unknown as (e: unknown) => void,
          },
          createElement(SessionNodeItem, {
            node: mainNode,
            rowKey: "session:member-a",
            currentId: undefined,
            onOpen: () => {},
            onRenameRequest: () => {},
            renderSlot: () => null,
            t: ((k: string) => k) as never,
          }),
          createElement(GroupThreadTreeBranch, {
            groupKey: "group:room-1",
            memberNodes: [groupNode],
            expanded: true,
            rowKeyOf: (id) => `group:room-1:${id}`,
            header: createElement("div", { "data-row-key": "group:room-1" }),
            renderMemberRow: (node) =>
              createElement(SessionNodeItem, {
                node,
                rowKey: `group:room-1:${node.id}`,
                currentId: undefined,
                onOpen: () => {},
                onRenameRequest: () => {},
                renderSlot: () => null,
                t: ((k: string) => k) as never,
              }),
          }),
        ),
      ),
    );

    const groupMoreBtn = el.querySelector<HTMLElement>(
      '[data-row-key="group:room-1:overflow-children:member-a"]',
    );
    expect(groupMoreBtn).not.toBeNull();
    expect(groupMoreBtn?.getAttribute("data-thread-parent")).toBe("group:room-1:member-a");

    // ArrowLeft from group Show more button focuses the member inside group:room-1, NOT session:member-a
    const groupParentRow = el.querySelector<HTMLElement>('[data-row-key="group:room-1:member-a"]');
    expect(groupParentRow).not.toBeNull();
    // jsdom lacks layout/checkVisibility, so ensure scrollIntoView exists and checkVisibility returns true
    el.querySelectorAll<HTMLElement>("[data-row-key]").forEach((row) => {
      row.checkVisibility = () => true;
      row.scrollIntoView = () => {};
    });
    groupMoreBtn!.focus();
    act(() => {
      groupMoreBtn!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(groupParentRow);
  });

  it("renders a corner remote globe overlay instead of a trailing badge for remote and mixed group rows", () => {
    const localRoom = makeRoom("room-local", "Local Squad", [
      { memberId: "m-local", threadId: "t-local", displayName: "Local Bot" },
    ]);
    const remoteOnlineRoom = makeRoom(
      "room-remote-online",
      "Release Triage",
      [{ memberId: "m-r1", threadId: "web-remote:r1:s1", displayName: "Remote Bot" }],
      {
        remote: {
          hostId: "remote-peer:studio",
          displayName: "Mac Studio",
          state: "connected",
          color: "blue",
        },
      },
    );
    const remoteOfflineRoom = makeRoom(
      "room-remote-offline",
      "Offline Build Room",
      [{ memberId: "m-r2", threadId: "web-remote:r2:s2", displayName: "Remote Bot 2" }],
      {
        remote: {
          hostId: "remote-peer:builder",
          displayName: "Linux Builder",
          state: "disconnected",
          color: "rose",
        },
      },
    );
    const mixedSingleOfflineRoom = makeRoom("room-mixed-1", "Mixed Single", [
      { memberId: "m-l", threadId: "t-l", displayName: "Local" },
      {
        memberId: "m-rem",
        threadId: "web-remote:p1:s1",
        displayName: "Peer One",
        remote: {
          hostId: "remote-peer:p1",
          displayName: "GPU Box",
          online: false,
          color: "purple",
        },
      },
    ]);
    const mixedMultiRoom = makeRoom("room-mixed-2", "Mixed Multi", [
      {
        memberId: "m-a",
        threadId: "web-remote:pa:s1",
        displayName: "Bot A",
        remote: {
          hostId: "remote-peer:pa",
          displayName: "Mac Mini",
          online: true,
          state: "connected",
          color: "cyan",
        },
      },
      {
        memberId: "m-b",
        threadId: "web-remote:pb:s2",
        displayName: "Bot B",
        remote: {
          hostId: "remote-peer:pb",
          displayName: "Linux GPU",
          online: false,
          state: "offline",
          color: "amber",
        },
      },
    ]);
    const mixedMultiAllOfflineRoom = makeRoom("room-mixed-3", "Mixed Multi Offline", [
      {
        memberId: "m-a2",
        threadId: "web-remote:pa:s3",
        displayName: "Bot A2",
        remote: {
          hostId: "remote-peer:pa",
          displayName: "Mac Mini",
          online: false,
          state: "offline",
          color: "cyan",
        },
      },
      {
        memberId: "m-b2",
        threadId: "web-remote:pb:s4",
        displayName: "Bot B2",
        remote: {
          hostId: "remote-peer:pb",
          displayName: "Linux GPU",
          online: false,
          state: "offline",
          color: "amber",
        },
      },
    ]);

    const rooms = [
      localRoom,
      remoteOnlineRoom,
      remoteOfflineRoom,
      mixedSingleOfflineRoom,
      mixedMultiRoom,
      mixedMultiAllOfflineRoom,
    ];
    const harness = createHarness({ rooms, sessions: [] });
    const statusStore = createSnapshotStore<SessionStatusSnapshot>(
      new Map<SessionId, SessionStatus>(),
    );
    const t = (key: string): string => key;

    const renderRow = (room: GroupRoom, showHost?: boolean) =>
      createElement(GroupSidebarRowView, {
        key: `${room.roomId}:${String(showHost)}`,
        room,
        rowKey: `recent-group:${room.roomId}`,
        placement: "recent",
        showHost,
        selected: false,
        groupStore: harness.groupStore,
        sessionsList: harness.listStore,
        sessionStatus: statusStore,
        groupPanelId: "codexhost-group-chat",
        t: t as never,
      });

    const el = mount(
      createElement(
        "div",
        null,
        ...rooms.map((room) => renderRow(room, true)),
        renderRow(remoteOnlineRoom, false),
      ),
    );

    const rowEls = Array.from(el.querySelectorAll<HTMLElement>("[data-group-room-id]"));
    expect(rowEls).toHaveLength(7);

    // Local room: no globe
    expect(rowEls[0]!.querySelector("[data-group-remote-globe]")).toBeNull();

    // Remote online room: blue connected globe inside avatar slot, no trailing host name badge
    const onlineGlobe = rowEls[1]!.querySelector<HTMLElement>("[data-group-remote-globe]");
    expect(onlineGlobe).not.toBeNull();
    expect(onlineGlobe?.getAttribute("data-color")).toBe("blue");
    expect(onlineGlobe?.getAttribute("data-state")).toBe("connected");
    expect(onlineGlobe?.parentElement?.getAttribute("title")).toBe("Mac Studio");
    expect(rowEls[1]!.textContent).not.toContain("Mac Studio");
    expect(rowEls[1]!.querySelector("[data-group-sidebar-mixed-hosts]")).toBeNull();

    // Remote disconnected room: rose disconnected globe
    const offlineGlobe = rowEls[2]!.querySelector<HTMLElement>("[data-group-remote-globe]");
    expect(offlineGlobe?.getAttribute("data-color")).toBe("rose");
    expect(offlineGlobe?.getAttribute("data-state")).toBe("disconnected");
    expect(offlineGlobe?.parentElement?.getAttribute("title")).toBe("Linux Builder");
    expect(rowEls[2]!.textContent).not.toContain("Linux Builder");

    // Mixed single-host offline room: purple offline globe
    const mixed1Globe = rowEls[3]!.querySelector<HTMLElement>("[data-group-remote-globe]");
    expect(mixed1Globe?.getAttribute("data-color")).toBe("purple");
    expect(mixed1Globe?.getAttribute("data-state")).toBe("offline");
    expect(mixed1Globe?.parentElement?.getAttribute("title")).toBe("GPU Box");
    expect(rowEls[3]!.textContent).not.toContain("GPU Box");

    // Mixed multi-host room (one online, one offline): neutral slate connected globe, full host list tooltip
    const mixed2Globe = rowEls[4]!.querySelector<HTMLElement>("[data-group-remote-globe]");
    expect(mixed2Globe?.getAttribute("data-color")).toBe("slate");
    expect(mixed2Globe?.getAttribute("data-state")).toBe("connected");
    expect(mixed2Globe?.getAttribute("data-group-remote-hosts")).toBe("2");
    expect(mixed2Globe?.parentElement?.getAttribute("title")).toBe("Mac Mini, Linux GPU");
    expect(rowEls[4]!.textContent).not.toContain("+2");

    // Mixed multi-host room (all offline): neutral slate offline globe
    const mixed3Globe = rowEls[5]!.querySelector<HTMLElement>("[data-group-remote-globe]");
    expect(mixed3Globe?.getAttribute("data-color")).toBe("slate");
    expect(mixed3Globe?.getAttribute("data-state")).toBe("offline");

    // showHost={false} hides the corner globe
    expect(rowEls[6]!.querySelector("[data-group-remote-globe]")).toBeNull();
  });

  it("renders expanded online remote group members from forestById with delegated children and clickable jump, while keeping offline and transitive fallbacks disabled", () => {
    const peerHost = {
      hostId: "remote-peer:peer-c",
      displayName: "C",
      state: "connected",
      color: "blue",
    };
    const remoteRoom = makeRoom(
      "remote:room-c",
      "Remote Group Chat",
      [
        {
          memberId: "m-online",
          threadId: "web-remote:peer-c:t1",
          displayName: "Member One",
          showInSidebar: true,
        },
        {
          memberId: "m-transitive",
          threadId: "web-remote:peer-c:peer-d:t2",
          hostId: "remote-peer:peer-d",
          displayName: "Transitive Peer D",
          showInSidebar: true,
        },
      ],
      {
        remote: {
          hostId: "remote-peer:peer-c",
          displayName: "C",
          state: "connected",
          color: "blue",
        },
        updatedAt: "2026-06-01T10:10:00.000Z",
      },
    );
    const offlineRemoteRoom = makeRoom(
      "remote:room-off",
      "Offline Remote Room",
      [
        {
          memberId: "m-off",
          threadId: "web-remote:peer-off:t9",
          displayName: "Offline Seat",
          showInSidebar: true,
        },
      ],
      {
        remote: {
          hostId: "remote-peer:peer-off",
          displayName: "Offline Box",
          state: "offline",
          color: "rose",
        },
        updatedAt: "2026-06-01T10:02:00.000Z",
      },
    );
    const sessions = [
      makeSummary("web-remote:peer-c:t1", {
        title: "Real Remote Session Title",
        updatedAt: 500,
        remote: peerHost,
      }),
      makeSummary("web-remote:peer-c:child-1", {
        title: "Delegated Remote Child",
        parent: "web-remote:peer-c:t1",
        updatedAt: 550,
        remote: peerHost,
      }),
    ];
    const harness = createHarness({
      rooms: [remoteRoom, offlineRemoteRoom],
      sessions,
      sectionExpansion: {
        groups: true,
        "workspace:": true,
        "recent-group:remote:room-c": true,
        "recent-group:remote:room-off": true,
      },
      threadExpansion: {
        "web-remote:peer-c:t1": true,
      },
    });

    const el = mount(createElement(WorkspaceBrowser, harness.props));

    // Online remote member renders from forestById (real title, enabled, clickable) with its delegated child
    const memberRow = el.querySelector<HTMLElement>(
      '[data-row-key="recent-group:remote:room-c:web-remote:peer-c:t1"]',
    );
    expect(memberRow).not.toBeNull();
    expect(memberRow?.getAttribute("aria-disabled")).toBeNull();
    expect(memberRow?.textContent).toContain("Real Remote Session Title");

    const childRow = el.querySelector<HTMLElement>(
      '[data-row-key="recent-group:remote:room-c:web-remote:peer-c:child-1"]',
    );
    expect(childRow).not.toBeNull();
    expect(childRow?.textContent).toContain("Delegated Remote Child");

    // No duplicate extraMembers row below the expanded remote group
    expect(el.querySelector('[data-row-key="recent:web-remote:peer-c:t1"]')).toBeNull();

    // Clicking opens via jumpToMemberThread; Alt+Click opens in split pane
    act(() => memberRow!.click());
    expect(harness.openSpy).toHaveBeenLastCalledWith("web-remote:peer-c:t1");
    expect(harness.groupStore.store.getSnapshot().returnToGroupRoomId).toBe("remote:room-c");

    harness.groupStore.clearReturnToGroup();
    act(() => {
      memberRow!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, altKey: true }),
      );
    });
    expect(harness.openSpy).toHaveBeenLastCalledWith("web-remote:peer-c:t1", { split: true });
    expect(harness.groupStore.store.getSnapshot().returnToGroupRoomId).toBeNull();

    // Transitive foreign-peer member and offline unloaded member remain disabled fallbacks
    const transitiveRow = el.querySelector<HTMLElement>(
      '[data-row-key="recent-group:remote:room-c:web-remote:peer-c:peer-d:t2"]',
    );
    expect(transitiveRow?.getAttribute("aria-disabled")).toBe("true");
    const offlineRow = el.querySelector<HTMLElement>(
      '[data-row-key="recent-group:remote:room-off:web-remote:peer-off:t9"]',
    );
    expect(offlineRow?.getAttribute("aria-disabled")).toBe("true");
    const callsBefore = harness.openSpy.mock.calls.length;
    act(() => transitiveRow!.click());
    act(() => offlineRow!.click());
    expect(harness.openSpy.mock.calls.length).toBe(callsBefore);
  });
});
