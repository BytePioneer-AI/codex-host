// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRole, GroupMemberConfigSnapshot, GroupRoom } from "@codexhost/shared-contracts";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { RolesPageCatalogState, RolesPageStoreState } from "../src/client/roles/RolesPage.tsx";
import { groupsApi, setGroupRpcTransport } from "../src/client/groups/api.ts";
import { isRemoteGroupPeerOffline, remoteSessionHostIdOf } from "../src/client/groups/derive.ts";
import { GroupChatHeader } from "../src/client/groups/GroupChatHeader.tsx";
import { GroupEditorModal } from "../src/client/groups/GroupEditorModal.tsx";
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import { createRoomMemberConfigCache } from "../src/client/groups/member-config-cache.ts";
import { GroupStore } from "../src/client/groups/store.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeRemoteSessionId(hostId: string, threadId: string): SessionId {
  const bytes = new TextEncoder().encode(JSON.stringify([hostId, threadId]));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64url = btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  return `web-remote:${b64url}` as SessionId;
}

const t: TranslateNS<"codexhostGroups"> = ((
  key: GroupsLocaleKey,
  params?: Record<string, string>,
) => {
  let value: string = groupsEn[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replaceAll(`{${k}}`, v);
    }
  }
  return value;
}) as TranslateNS<"codexhostGroups">;

const REMOTE_HOST_ID = "remote-peer:dev-box";
const OTHER_HOST_ID = "remote-peer:other-box";
const REMOTE_ROOM_ID = "remote:cmVtb3RlLXBlZXI6ZGV2LWJveCxyb29tLTE";

function makeRemoteRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: REMOTE_ROOM_ID,
    title: "Remote Design Room",
    defaultCwd: "/remote/app",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:05:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: [
      {
        memberId: "11111111-1111-4111-8111-111111111111",
        threadId: makeRemoteSessionId(REMOTE_HOST_ID, "existing-in-room"),
        handle: "alice",
        displayName: "Alice",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    remote: {
      hostId: REMOTE_HOST_ID,
      displayName: "Dev Box",
      state: "connected",
    },
    ...overrides,
  };
}

function makeGroupStore(room: GroupRoom): GroupStore {
  const store = new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: () => {},
    isGroupPanelActive: () => true,
    markMemberSessionsRead: () => {},
  });
  store.store.update((draft) => {
    draft.rooms = [room];
    draft.activeRoomId = room.roomId;
    draft.listStatus = "ready";
  });
  return store;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("remote group chat add-member flow", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    setGroupRpcTransport(undefined);
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("derives remote peer offline state and decodes remote session host IDs", () => {
    const onlineRoom = makeRemoteRoom();
    const offlineRoom = makeRemoteRoom({
      remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "offline" },
    });
    const connectedWs: WorkspaceSnapshot = {
      items: [
        {
          workspaceId: "remote-workspace:dev" as WorkspaceId,
          title: "App",
          path: "/remote/app",
          sessionIds: [],
          createdAt: "",
          updatedAt: "",
          remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "connected" },
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [],
      sections: [],
      collapsedWorkspaceIds: [],
    };
    const disconnectedWs: WorkspaceSnapshot = {
      ...connectedWs,
      items: [
        {
          ...connectedWs.items[0]!,
          remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "disconnected" },
        },
      ],
    };

    expect(isRemoteGroupPeerOffline(onlineRoom, connectedWs)).toBe(false);
    expect(isRemoteGroupPeerOffline(offlineRoom, connectedWs)).toBe(true);
    expect(isRemoteGroupPeerOffline(onlineRoom, disconnectedWs)).toBe(true);

    const encoded = makeRemoteSessionId(REMOTE_HOST_ID, "thread-42");
    expect(remoteSessionHostIdOf(encoded)).toBe(REMOTE_HOST_ID);
    expect(remoteSessionHostIdOf("web-remote:draft-123")).toBeUndefined();
    expect(remoteSessionHostIdOf("local-thread-1")).toBeUndefined();
  });

  it("shows enabled Add member entry in GroupChatHeader and Settings Members tab for online remote rooms, and disables both when offline", async () => {
    setGroupRpcTransport(async <TResult>() => ({ roomId: REMOTE_ROOM_ID, members: [] }) as TResult);
    const onlineRoom = makeRemoteRoom();
    const onOpenAddMember = vi.fn();
    const emptySessions: SessionListState = { ids: [], byId: {}, loading: false, hasMore: false };
    const emptyStatuses: SessionStatusSnapshot = new Map();

    act(() => {
      root.render(
        createElement(GroupChatHeader, {
          room: onlineRoom,
          sessionList: emptySessions,
          sessionStatuses: emptyStatuses,
          groupStore: makeGroupStore(onlineRoom),
          onOpenAddMember,
          t,
        }),
      );
    });

    const headerBtn = container.querySelector<HTMLButtonElement>("[data-group-header-add-member]");
    expect(headerBtn).not.toBeNull();
    expect(headerBtn?.disabled).toBe(false);
    act(() => {
      headerBtn!.click();
    });
    expect(onOpenAddMember).toHaveBeenCalledTimes(1);

    // Open GroupSettingsPopover and switch to Members tab
    const settingsBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${groupsEn["header.settings"]}"]`,
    );
    expect(settingsBtn).not.toBeNull();
    act(() => {
      settingsBtn!.click();
    });
    await flushMicrotasks();
    const membersTab = document.querySelector<HTMLButtonElement>('[role="tab"][id$="-members"]');
    expect(membersTab).not.toBeNull();
    act(() => {
      membersTab!.click();
    });
    await flushMicrotasks();
    const popoverAddBtn = document.querySelector<HTMLButtonElement>("[data-group-members-add]");
    expect(popoverAddBtn).not.toBeNull();
    expect(popoverAddBtn?.disabled).toBe(false);

    // Re-render with offline remote peer: header and members-tab add buttons must be disabled
    const offlineRoom = makeRemoteRoom({
      remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "offline" },
    });
    act(() => {
      root.render(
        createElement(GroupChatHeader, {
          room: offlineRoom,
          sessionList: emptySessions,
          sessionStatuses: emptyStatuses,
          groupStore: makeGroupStore(offlineRoom),
          remotePeerOffline: true,
          onOpenAddMember,
          t,
        }),
      );
    });
    await flushMicrotasks();

    const offlineHeaderBtn = container.querySelector<HTMLButtonElement>(
      "[data-group-header-add-member]",
    );
    expect(offlineHeaderBtn).not.toBeNull();
    expect(offlineHeaderBtn?.disabled).toBe(true);
    const offlinePopoverAddBtn = document.querySelector<HTMLButtonElement>(
      "[data-group-members-add]",
    );
    expect(offlinePopoverAddBtn?.disabled).toBe(true);
  });

  it("switches GroupEditorModal data sources strictly to target remote peer without leaking local roles, harnesses, or sessions", async () => {
    const rpcCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const remoteRole: AgentRole = {
      slug: "remote-reviewer",
      name: "Remote Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      description: "Reviews on Dev Box",
      harnessId: "claude-code",
      model: "claude-sonnet-4-6",
      instructions: "Review carefully",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const localRole: AgentRole = {
      ...remoteRole,
      slug: "local-only-role",
      name: "Local Only Role",
      harnessId: "local-harness",
    };
    const remoteCatalog: ModelCatalog = {
      groups: [
        {
          id: "claude-code",
          name: "Remote Claude",
          models: [
            {
              id: "claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
              reasoning: { efforts: [{ id: "high", name: "High" }] },
            },
          ],
        },
      ],
      routableProviders: ["claude-code"],
      failures: [],
      notInstalled: [],
    };
    const localCatalog: ModelCatalog = {
      groups: [
        {
          id: "local-harness",
          name: "Local Only Harness",
          models: [{ id: "local-model", name: "Local Model" }],
        },
      ],
      routableProviders: ["local-harness"],
      failures: [],
      notInstalled: [],
    };

    setGroupRpcTransport(async <TResult>(method: string, args: Record<string, unknown>) => {
      rpcCalls.push({ method, args });
      if (method === "session/modelCatalog") return remoteCatalog as TResult;
      if (method === "codexhost/roles/list") return { roles: [remoteRole] } as TResult;
      if (method === "codexhost/groups/cwd/inspect") {
        return {
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        } as TResult;
      }
      if (method === "codexhost/harness/inspect") {
        return {
          status: "ready",
          catalog: {
            defaultModel: { id: "claude-sonnet-4-6" },
            models: [{ ref: { id: "claude-sonnet-4-6" }, label: "Claude Sonnet 4.6" }],
            thinkingOptions: [],
          },
          permissionModes: {
            modes: [
              { id: "default", label: "Default" },
              { id: "acceptEdits", label: "Accept edits" },
            ],
            defaultModeId: "default",
          },
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: false,
              selectPermissionMode: true,
              permissionModeScope: "live",
            },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
          },
        } as TResult;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const remoteThreadId = makeRemoteSessionId(REMOTE_HOST_ID, "peer-thread-1");
    const otherPeerThreadId = makeRemoteSessionId(OTHER_HOST_ID, "other-thread-1");
    const localThreadId = "local-thread-1" as SessionId;

    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      roles: [localRole],
      status: "ready",
      error: null,
    });
    const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
      status: "ready",
      value: localCatalog,
      error: null,
    });
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
      items: [
        {
          workspaceId: "remote-workspace:dev-app" as WorkspaceId,
          title: "Remote App",
          path: "/remote/app",
          sessionIds: [remoteThreadId],
          createdAt: "",
          updatedAt: "",
          remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "connected" },
        },
        {
          workspaceId: "local-ws" as WorkspaceId,
          title: "Local App",
          path: "/local/app",
          sessionIds: [localThreadId],
          createdAt: "",
          updatedAt: "",
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [],
      sections: [],
      collapsedWorkspaceIds: [],
    });
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [localThreadId, remoteThreadId, otherPeerThreadId],
      byId: {
        [localThreadId]: {
          id: localThreadId,
          displayTitle: "Local Thread Should Hide",
          cwd: "/local/app",
          updatedAt: 300,
          running: false,
          blank: false,
          retainedBy: {},
        } as never,
        [remoteThreadId]: {
          id: remoteThreadId,
          displayTitle: "Dev Box Existing Thread",
          cwd: "",
          updatedAt: 200,
          running: false,
          blank: false,
          retainedBy: {},
          projectionValues: {
            remoteHost: {
              hostId: REMOTE_HOST_ID,
              threadId: "peer-thread-1",
              displayName: "Dev Box",
              state: "connected",
            },
            harnessIdentity: { id: "claude-code", name: "Remote Claude" },
          },
        } as never,
        [otherPeerThreadId]: {
          id: otherPeerThreadId,
          displayTitle: "Other Peer Thread Should Hide",
          cwd: "",
          updatedAt: 250,
          running: false,
          blank: false,
          retainedBy: {},
          projectionValues: {
            remoteHost: {
              hostId: OTHER_HOST_ID,
              threadId: "other-thread-1",
              displayName: "Other Box",
              state: "connected",
            },
          },
        } as never,
      },
      loading: false,
      hasMore: false,
    });

    const loadLocalRoles = vi.fn(async () => [localRole]);
    const onAddMembers = vi.fn(async (entries, onMemberAdded) => {
      for (const entry of entries) onMemberAdded(entry.key);
    });

    act(() => {
      root.render(
        createElement(GroupEditorModal, {
          open: true,
          mode: "add-member",
          existingRoom: makeRemoteRoom(),
          rolesStore,
          loadRoles: loadLocalRoles,
          harnessCatalog,
          workspacesList,
          sessionsList,
          onAddMembers,
          onClose: () => {},
          t,
        }),
      );
    });
    await flushMicrotasks();

    // Must never trigger local roles loader
    expect(loadLocalRoles).not.toHaveBeenCalled();
    expect(
      rpcCalls.some((c) => c.method === "session/modelCatalog" && c.args.hostId === REMOTE_HOST_ID),
    ).toBe(true);
    expect(
      rpcCalls.some((c) => c.method === "codexhost/roles/list" && c.args.hostId === REMOTE_HOST_ID),
    ).toBe(true);

    // Roles tab shows ONLY remote role, never local role
    expect(document.body.textContent).toContain("Remote Reviewer");
    expect(document.body.textContent).not.toContain("Local Only Role");

    // Click remote role -> triggers remote harness permission inspect with hostId
    const remoteRoleRow = Array.from(
      document.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((el) => el.textContent?.includes("Remote Reviewer"));
    expect(remoteRoleRow).toBeDefined();
    act(() => {
      remoteRoleRow!.click();
    });
    await flushMicrotasks();
    expect(
      rpcCalls.some(
        (c) =>
          c.method === "codexhost/harness/inspect" &&
          c.args.hostId === REMOTE_HOST_ID &&
          c.args.harnessId === "claude-code" &&
          c.args.cwd === "/remote/app",
      ),
    ).toBe(true);

    // Harnesses tab shows ONLY remote harness, never local harness
    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    act(() => {
      tabs[1]!.click();
    });
    expect(document.body.textContent).toContain("Remote Claude");
    expect(document.body.textContent).not.toContain("Local Only Harness");

    // Existing Threads tab shows ONLY target remote peer's thread
    act(() => {
      tabs[2]!.click();
    });
    expect(document.body.textContent).toContain("Dev Box Existing Thread");
    expect(document.body.textContent).not.toContain("Local Thread Should Hide");
    expect(document.body.textContent).not.toContain("Other Peer Thread Should Hide");

    // Pick the remote existing thread too and submit
    const existingRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.textContent?.includes("Dev Box Existing Thread"),
    );
    expect(existingRow).toBeDefined();
    act(() => {
      existingRow!.click();
    });

    const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Add members (2)"),
    );
    expect(submitBtn).toBeDefined();
    await act(async () => {
      submitBtn!.click();
      await Promise.resolve();
    });

    expect(onAddMembers).toHaveBeenCalledTimes(1);
    const submittedEntries = onAddMembers.mock.calls[0]![0] as Array<{
      input: Record<string, unknown>;
    }>;
    expect(submittedEntries.map((e) => e.input)).toEqual([
      {
        kind: "role",
        roleSlug: "remote-reviewer",
        displayName: "Remote Reviewer",
      },
      {
        kind: "existing",
        threadId: remoteThreadId,
        displayName: "Dev Box Existing Thread",
      },
    ]);
  });

  it("degrades gracefully without error when remote peer roles list fails and switches to Harnesses tab", async () => {
    setGroupRpcTransport(async <TResult>(method: string) => {
      if (method === "session/modelCatalog") {
        return {
          groups: [{ id: "codex", name: "Codex", models: [{ id: "gpt-5.4", name: "GPT-5.4" }] }],
          routableProviders: ["codex"],
          failures: [],
          notInstalled: [],
        } as TResult;
      }
      if (method === "codexhost/roles/list") {
        throw new Error("Unsupported method");
      }
      if (method === "codexhost/groups/cwd/inspect") {
        return { isGitRepo: false, hasCommits: false, hasHeadCommit: false } as TResult;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      roles: [],
      status: "ready",
      error: null,
    });
    const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
      status: "ready",
      value: null,
      error: null,
    });
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [],
      sections: [],
      collapsedWorkspaceIds: [],
    });
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [],
      byId: {},
      loading: false,
      hasMore: false,
    });

    act(() => {
      root.render(
        createElement(GroupEditorModal, {
          open: true,
          mode: "add-member",
          existingRoom: makeRemoteRoom(),
          rolesStore,
          loadRoles: async () => [],
          harnessCatalog,
          workspacesList,
          sessionsList,
          onClose: () => {},
          t,
        }),
      );
    });
    await flushMicrotasks();

    // Auto-switched to Harnesses tab with no alert/error banner
    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain("Codex");
  });

  it("invalidates stale in-flight member-config-cache reads so newly added members appear immediately", async () => {
    let resolveFirst!: (val: { members: readonly GroupMemberConfigSnapshot[] }) => void;
    let calls = 0;
    const cache = createRoomMemberConfigCache(async () => {
      calls += 1;
      if (calls === 1) {
        return await new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return {
        members: [
          {
            memberId: "m-1",
            threadId: makeRemoteSessionId(REMOTE_HOST_ID, "t-1"),
            harnessId: "codex",
          },
          {
            memberId: "m-2",
            threadId: makeRemoteSessionId(REMOTE_HOST_ID, "t-2"),
            harnessId: "claude-code",
          },
        ],
      };
    });

    const firstInspect = cache.inspect(REMOTE_ROOM_ID);
    cache.invalidate(REMOTE_ROOM_ID);
    const secondInspect = cache.inspect(REMOTE_ROOM_ID);
    await secondInspect;

    // Resolve stale first inspect AFTER invalidation + fresh inspect: must not clobber m-2.
    resolveFirst({
      members: [
        {
          memberId: "m-1",
          threadId: makeRemoteSessionId(REMOTE_HOST_ID, "t-1"),
          harnessId: "codex",
        },
      ],
    });
    await firstInspect;

    const snap = cache.getSnapshot(REMOTE_ROOM_ID);
    expect(snap.status).toBe("ready");
    expect(Object.keys(snap.snapshots).sort()).toEqual(["m-1", "m-2"]);
    expect(groupsApi.loadModelCatalog).toBeTypeOf("function");
  });
});
