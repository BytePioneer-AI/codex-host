// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { RolesPageCatalogState, RolesPageStoreState } from "../src/client/roles/RolesPage.tsx";
import { ScheduleEditorDrawer } from "../src/client/schedules/ScheduleEditorDrawer.tsx";
import type { SchedulesStore } from "../src/client/schedules/store.ts";
import { buildScheduleThreadOptions } from "../src/client/schedules/thread-options.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: id as SessionId,
    title: `Title ${id}`,
    displayTitle: `Display ${id}`,
    cwd: `/repo/${id}`,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    blank: false,
    origin: "user",
    ...overrides,
  } as SessionSummary;
}

function makeRoom(
  roomId: string,
  members: Array<{
    memberId: string;
    threadId: string;
    showInSidebar?: boolean;
    status?: "active" | "muted" | "removed";
  }>,
): GroupRoom {
  return {
    formatVersion: 1,
    roomId,
    title: `Room ${roomId}`,
    pinned: false,
    lastSeq: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    members: members.map((member) => ({
      memberId: member.memberId,
      threadId: member.threadId,
      displayName: member.memberId,
      status: member.status ?? "active",
      ...(member.showInSidebar !== undefined ? { showInSidebar: member.showInSidebar } : {}),
    })),
  } as unknown as GroupRoom;
}

describe("buildScheduleThreadOptions", () => {
  it("filters out blank, subagent, archived, sidebar-hidden, delegated child, and hidden group member sessions", () => {
    const sessionsById: SessionListState["byId"] = {
      ["keep-older" as SessionId]: makeSession("keep-older", {
        updatedAt: 100,
        displayTitle: "Older Direct Chat",
        cwd: "/work/alpha",
      }),
      ["keep-newer" as SessionId]: makeSession("keep-newer", {
        updatedAt: 200,
        displayTitle: "Newer Direct Chat",
        cwd: "/work/beta",
        projectionValues: {
          remoteHost: { hostId: "peer-1", displayName: "Mac Studio" },
        } as SessionSummary["projectionValues"],
      }),
      ["blank-1" as SessionId]: makeSession("blank-1", { blank: true, updatedAt: 999 }),
      ["subagent-1" as SessionId]: makeSession("subagent-1", {
        origin: "subagent",
        updatedAt: 998,
      }),
      ["archived-1" as SessionId]: makeSession("archived-1", { updatedAt: 997 }),
      ["hidden-meta" as SessionId]: makeSession("hidden-meta", {
        updatedAt: 996,
        projectionValues: {
          sessionListMetadata: { showInSidebar: false },
        } as SessionSummary["projectionValues"],
      }),
      ["delegated-child" as SessionId]: makeSession("delegated-child", {
        updatedAt: 995,
        projectionValues: {
          threadTreeParent: "keep-newer",
        } as SessionSummary["projectionValues"],
      }),
      ["group-hidden" as SessionId]: makeSession("group-hidden", { updatedAt: 994 }),
      ["group-visible" as SessionId]: makeSession("group-visible", {
        updatedAt: 150,
        displayTitle: "Visible Group Member",
      }),
      ["group-shared-visible" as SessionId]: makeSession("group-shared-visible", {
        updatedAt: 120,
        displayTitle: "Shared Visible Member",
      }),
    };

    const rooms: readonly GroupRoom[] = [
      makeRoom("room-1", [
        { memberId: "m1", threadId: "group-hidden", showInSidebar: false },
        { memberId: "m2", threadId: "group-visible", showInSidebar: true },
        { memberId: "m3", threadId: "group-shared-visible", showInSidebar: false },
      ]),
      makeRoom("room-2", [
        // Visible in room-2 overrides hidden in room-1, matching sidebar semantics.
        { memberId: "m4", threadId: "group-shared-visible", showInSidebar: true },
      ]),
    ];

    const options = buildScheduleThreadOptions({
      sessionsById,
      archivedSessionIds: ["archived-1"],
      rooms,
      selectedThreadId: "",
      untitledLabel: "Untitled thread",
    });

    expect(options).toEqual([
      { value: "keep-newer", label: "Newer Direct Chat", description: "Mac Studio · beta" },
      { value: "group-visible", label: "Visible Group Member", description: "group-visible" },
      {
        value: "group-shared-visible",
        label: "Shared Visible Member",
        description: "group-shared-visible",
      },
      { value: "keep-older", label: "Older Direct Chat", description: "alpha" },
    ]);
  });

  it("retains the currently bound thread while editing even if it is archived, hidden, delegated, or unloaded", () => {
    const sessionsById: SessionListState["byId"] = {
      ["normal-1" as SessionId]: makeSession("normal-1", {
        updatedAt: 200,
        displayTitle: "Normal",
      }),
      ["archived-bound" as SessionId]: makeSession("archived-bound", {
        updatedAt: 100,
        displayTitle: "Archived Bound Thread",
        cwd: "/work/legacy",
      }),
      ["delegated-bound" as SessionId]: makeSession("delegated-bound", {
        updatedAt: 150,
        displayTitle: "Delegated Bound Thread",
        projectionValues: {
          threadTreeParent: "normal-1",
        } as SessionSummary["projectionValues"],
      }),
    };

    const archivedResult = buildScheduleThreadOptions({
      sessionsById,
      archivedSessionIds: ["archived-bound"],
      rooms: [],
      selectedThreadId: "archived-bound",
      selectedThreadTitleSnapshot: "Stale Snapshot",
      untitledLabel: "Untitled thread",
    });
    expect(archivedResult.map((item) => item.value)).toEqual(["normal-1", "archived-bound"]);
    expect(archivedResult[1]).toEqual({
      value: "archived-bound",
      label: "Archived Bound Thread",
      description: "legacy",
    });

    const delegatedResult = buildScheduleThreadOptions({
      sessionsById,
      archivedSessionIds: ["archived-bound"],
      rooms: [],
      selectedThreadId: "delegated-bound",
      untitledLabel: "Untitled thread",
    });
    expect(delegatedResult.map((item) => item.value)).toEqual(["normal-1", "delegated-bound"]);

    const unloadedResult = buildScheduleThreadOptions({
      sessionsById,
      archivedSessionIds: ["archived-bound"],
      rooms: [],
      selectedThreadId: "missing-thread",
      selectedThreadTitleSnapshot: "Saved Thread Name",
      untitledLabel: "Untitled thread",
    });
    expect(unloadedResult[0]).toEqual({
      value: "missing-thread",
      label: "Saved Thread Name",
    });
  });
});

function makeObservable<T>(initial: T): HostObservable<T> & {
  readonly subscribeSpy: ReturnType<typeof vi.fn>;
  readonly activeListeners: () => number;
} {
  const current = initial;
  const listeners = new Set<() => void>();
  const subscribeSpy = vi.fn((listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  return {
    subscribe: subscribeSpy,
    getSnapshot: () => current,
    subscribeSpy,
    activeListeners: () => listeners.size,
  };
}

describe("ScheduleEditorDrawer lazy subscription", () => {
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
    vi.restoreAllMocks();
  });

  it("does not subscribe to sessionsList while closed or when targeting new_thread, and subscribes only when targeting an existing thread", async () => {
    const sessionsList = makeObservable<SessionListState>({
      byId: { ["t-1" as SessionId]: makeSession("t-1") },
      order: ["t-1" as SessionId],
      phase: "ready",
    } as unknown as SessionListState);
    const workspacesList = makeObservable<WorkspaceSnapshot>({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    } as unknown as WorkspaceSnapshot);
    const rolesStore = makeObservable<RolesPageStoreState>({
      roles: [],
      loading: false,
      error: null,
    } as unknown as RolesPageStoreState);
    const harnessCatalog = makeObservable<RolesPageCatalogState>({
      value: { groups: [], default: { provider: "codex" } },
    } as unknown as RolesPageCatalogState);
    const schedulesStore = {
      create: vi.fn(),
      update: vi.fn(),
    } as unknown as SchedulesStore;
    const t = ((key: string) => key) as unknown as Parameters<typeof ScheduleEditorDrawer>[0]["t"];

    await act(async () => {
      root.render(
        createElement(ScheduleEditorDrawer, {
          request: null,
          schedulesStore,
          sessionsList,
          workspacesList,
          rolesStore,
          harnessCatalog,
          onClose: vi.fn(),
          t,
        }),
      );
    });

    expect(sessionsList.subscribeSpy).not.toHaveBeenCalled();
    expect(workspacesList.subscribeSpy).not.toHaveBeenCalled();

    // Open in default new_thread mode: still no sessionsList subscription.
    await act(async () => {
      root.render(
        createElement(ScheduleEditorDrawer, {
          request: { mode: "create" },
          schedulesStore,
          sessionsList,
          workspacesList,
          rolesStore,
          harnessCatalog,
          onClose: vi.fn(),
          t,
        }),
      );
    });

    expect(workspacesList.activeListeners()).toBe(1);
    expect(sessionsList.activeListeners()).toBe(0);

    // Open with preset existing-thread target: subscribes to sessionsList.
    await act(async () => {
      root.render(
        createElement(ScheduleEditorDrawer, {
          request: {
            mode: "create",
            presetTarget: { kind: "thread", threadId: "t-1" },
          },
          schedulesStore,
          sessionsList,
          workspacesList,
          rolesStore,
          harnessCatalog,
          onClose: vi.fn(),
          t,
        }),
      );
    });

    expect(sessionsList.activeListeners()).toBe(1);

    // Closing tears down all subscriptions cleanly.
    await act(async () => {
      root.render(
        createElement(ScheduleEditorDrawer, {
          request: null,
          schedulesStore,
          sessionsList,
          workspacesList,
          rolesStore,
          harnessCatalog,
          onClose: vi.fn(),
          t,
        }),
      );
    });

    expect(sessionsList.activeListeners()).toBe(0);
    expect(workspacesList.activeListeners()).toBe(0);
  });
});
