// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRole,
  GroupCreateParams,
  GroupRoom,
  RemotePeerHostId,
} from "@codexhost/shared-contracts";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  SessionStatusEntry,
  SessionStatusSnapshot,
} from "@deepseek-ai/dsh-client-ui-session/client";
import type { RolesPageCatalogState, RolesPageStoreState } from "../src/client/roles/RolesPage.tsx";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import {
  deriveRoomNeedsYou,
  isMixedHostRoom,
  resolveMemberHost,
  type RemotePeerSummaryLike,
} from "../src/client/groups/derive.ts";
import { GroupChatHeader } from "../src/client/groups/GroupChatHeader.tsx";
import { GroupEditorModal } from "../src/client/groups/GroupEditorModal.tsx";
import { GroupInteractionTray } from "../src/client/groups/GroupInteractionTray.tsx";
import { GroupMemberManagement } from "../src/client/groups/GroupMemberManagement.tsx";
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import { GroupStore } from "../src/client/groups/store.ts";
import { remotePeersApi } from "../src/client/api.ts";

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

const PEER_A_HOST_ID = "remote-peer:studio-a" as RemotePeerHostId;
const PEER_B_HOST_ID = "remote-peer:linux-b" as RemotePeerHostId;
const SHARED_RAW_THREAD_ID = "shared-thr-42";

function makeWorkspaces(): WorkspaceSnapshot {
  return {
    items: [
      {
        workspaceId: "ws-local" as WorkspaceId,
        title: "Local Repo",
        path: "/local/repo",
        sessionIds: [],
        createdAt: "",
        updatedAt: "",
      },
      {
        workspaceId: "remote-workspace:studio-a" as WorkspaceId,
        title: "Studio Repo",
        path: "/srv/studio-a/repo",
        sessionIds: [],
        createdAt: "",
        updatedAt: "",
        remote: {
          hostId: PEER_A_HOST_ID,
          displayName: "Mac Studio A",
          state: "connected",
          color: "cobalt",
        },
      },
      {
        workspaceId: "remote-workspace:linux-b" as WorkspaceId,
        title: "Linux Repo",
        path: "/srv/linux-b/repo",
        sessionIds: [],
        createdAt: "",
        updatedAt: "",
        remote: {
          hostId: PEER_B_HOST_ID,
          displayName: "Linux Worker B",
          state: "offline",
          color: "coral",
        },
      },
    ],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    pinnedWorkspaceIds: [],
    sections: [],
    collapsedWorkspaceIds: [],
  };
}

function makePeersByHostId(): Map<string, RemotePeerSummaryLike> {
  return new Map<string, RemotePeerSummaryLike>([
    [
      PEER_A_HOST_ID,
      {
        peerId: "studio-a",
        hostId: PEER_A_HOST_ID,
        displayName: "Mac Studio A",
        state: "connected",
        online: true,
        color: "cobalt",
      },
    ],
    [
      PEER_B_HOST_ID,
      {
        peerId: "linux-b",
        hostId: PEER_B_HOST_ID,
        displayName: "Linux Worker B",
        state: "offline",
        online: false,
        color: "coral",
      },
    ],
  ]);
}

function makeMixedRoom(): GroupRoom {
  return {
    roomId: "local-mixed-room-1",
    title: "Cross-Host War Room",
    defaultCwd: "/local/repo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:05:00.000Z",
    lastSeq: 3,
    memoryVersion: 0,
    members: [
      {
        memberId: "11111111-1111-4111-8111-111111111111",
        threadId: SHARED_RAW_THREAD_ID,
        handle: "coder",
        displayName: "Coder",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 3,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      {
        memberId: "22222222-2222-4222-8222-222222222222",
        threadId: makeRemoteSessionId(PEER_A_HOST_ID, SHARED_RAW_THREAD_ID),
        hostId: PEER_A_HOST_ID,
        cwd: "/srv/studio-a/repo",
        handle: "coder-2",
        displayName: "Coder",
        harnessId: "antigravity",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 3,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        remote: {
          hostId: PEER_A_HOST_ID,
          displayName: "Mac Studio A",
          online: true,
          state: "connected",
          color: "cobalt",
        },
      },
      {
        memberId: "33333333-3333-4333-8333-333333333333",
        threadId: makeRemoteSessionId(PEER_B_HOST_ID, SHARED_RAW_THREAD_ID),
        hostId: PEER_B_HOST_ID,
        cwd: "/srv/linux-b/repo",
        handle: "ops",
        displayName: "Ops Bot",
        harnessId: "opencode",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 2,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        remote: {
          hostId: PEER_B_HOST_ID,
          displayName: "Linux Worker B",
          online: false,
          state: "offline",
          color: "coral",
        },
      },
    ],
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

const emptySessionList: SessionListState = { ids: [], byId: {}, loading: false, hasMore: false };

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("cross-host mixed group chat UI", () => {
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

  it("identifies mixed-host rooms and resolves per-member host metadata without collisions", () => {
    const room = makeMixedRoom();
    const workspaces = makeWorkspaces();
    const peersByHostId = makePeersByHostId();

    expect(isMixedHostRoom(room)).toBe(true);
    const localHost = resolveMemberHost(room.members[0]!, room, workspaces, peersByHostId);
    const peerAHost = resolveMemberHost(room.members[1]!, room, workspaces, peersByHostId);
    const peerBHost = resolveMemberHost(room.members[2]!, room, workspaces, peersByHostId);

    expect(localHost.isRemote).toBe(false);
    expect(peerAHost).toMatchObject({
      isRemote: true,
      hostId: PEER_A_HOST_ID,
      displayName: "Mac Studio A",
      online: true,
    });
    expect(peerBHost).toMatchObject({
      isRemote: true,
      hostId: PEER_B_HOST_ID,
      displayName: "Linux Worker B",
      online: false,
    });
  });

  it("supports multi-host Host Switcher, per-host catalog isolation, offline banner & mixed create payload in GroupEditorModal", async () => {
    const rpcCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const createdPayloads: GroupCreateParams[] = [];

    const remoteRoleA: AgentRole = {
      slug: "gpu-auditor",
      name: "GPU Auditor",
      description: "Runs on Mac Studio A",
      instructions: "Audit GPU kernels",
      harnessId: "antigravity",
      model: "gemini-3-pro",
      avatar: "builtin:architect-otter",
      accentColor: "cobalt",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    const remoteCatalogA: ModelCatalog = {
      groups: [
        {
          id: "antigravity",
          name: "Antigravity (Studio A)",
          models: [{ id: "gemini-3-pro", name: "Gemini 3 Pro" }],
        },
      ],
      routableProviders: ["antigravity"],
      failures: [],
      notInstalled: [],
    };

    const localCatalog: ModelCatalog = {
      groups: [
        {
          id: "codex",
          name: "Codex Local",
          models: [{ id: "gpt-5.4", name: "GPT-5.4" }],
        },
      ],
      routableProviders: ["codex"],
      failures: [],
      notInstalled: [],
    };

    setGroupRpcTransport(async <TResult>(method: string, args: Record<string, unknown> = {}) => {
      rpcCalls.push({ method, args });
      if (method === "codexhost/groups/cwd/inspect") {
        return {
          cwd: String(args.cwd ?? ""),
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        } as TResult;
      }
      if (method === "session/modelCatalog") {
        return (args.hostId === PEER_A_HOST_ID ? remoteCatalogA : localCatalog) as TResult;
      }
      if (method === "codexhost/roles/list") {
        return { roles: args.hostId === PEER_A_HOST_ID ? [remoteRoleA] : [] } as TResult;
      }
      if (method === "codexhost/harness/inspect") {
        return {
          status: "ready",
          catalog: {
            defaultModel: { id: "gemini-3-pro" },
            models: [{ ref: { id: "gemini-3-pro" }, label: "Gemini 3 Pro" }],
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

    const peerAExistingId = makeRemoteSessionId(PEER_A_HOST_ID, "studio-existing-1");
    const localExistingId = "local-existing-1" as SessionId;

    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      status: "ready",
      roles: [],
      error: null,
    });
    const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
      status: "ready",
      value: localCatalog,
      error: null,
    });
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>(makeWorkspaces());
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [localExistingId, peerAExistingId],
      byId: {
        [localExistingId]: {
          id: localExistingId,
          displayTitle: "Local Thread",
          cwd: "/local/repo",
          updatedAt: 200,
          running: false,
          blank: false,
          retainedBy: {},
        } as never,
        [peerAExistingId]: {
          id: peerAExistingId,
          displayTitle: "Studio Existing Thread",
          cwd: "/srv/studio-a/repo",
          updatedAt: 300,
          running: false,
          blank: false,
          retainedBy: {},
          projectionValues: {
            remoteHost: {
              hostId: PEER_A_HOST_ID,
              threadId: "studio-existing-1",
              displayName: "Mac Studio A",
              state: "connected",
            },
            harnessIdentity: { id: "antigravity", name: "Antigravity" },
          },
        } as never,
      },
      loading: false,
      hasMore: false,
    });

    const reconnectSpy = vi
      .spyOn(remotePeersApi, "reconnect")
      .mockResolvedValue({ peer: {} as never });
    const onCreateRoom = vi.fn(async (params: GroupCreateParams) => {
      createdPayloads.push(params);
    });

    await act(async () => {
      root.render(
        createElement(GroupEditorModal, {
          open: true,
          mode: "create",
          rolesStore,
          loadRoles: async () => [],
          harnessCatalog,
          workspacesList,
          sessionsList,
          onCreateRoom,
          onClose: () => {},
          t,
        }),
      );
    });
    await flushMicrotasks();

    // 1. Host switcher bar renders This computer + Mac Studio A + Linux Worker B.
    const hostBar = document.querySelector("[data-group-editor-host-bar]");
    expect(hostBar).not.toBeNull();
    const localHostBtn = document.querySelector<HTMLButtonElement>(
      '[data-group-editor-host="local"]',
    );
    const peerABtn = document.querySelector<HTMLButtonElement>(
      `[data-group-editor-host="${PEER_A_HOST_ID}"]`,
    );
    const peerBBtn = document.querySelector<HTMLButtonElement>(
      `[data-group-editor-host="${PEER_B_HOST_ID}"]`,
    );
    expect(localHostBtn).not.toBeNull();
    expect(peerABtn).not.toBeNull();
    expect(peerBBtn).not.toBeNull();

    // 2. Switch to offline Peer B -> shows offline banner and Reconnect triggers onReconnectPeer("linux-b").
    await act(async () => {
      peerBBtn!.click();
    });
    await flushMicrotasks();
    const offlineBanner = document.querySelector("[data-group-editor-host-offline]");
    expect(offlineBanner).not.toBeNull();
    const reconnectBtn = offlineBanner?.querySelector<HTMLButtonElement>("button");
    expect(reconnectBtn).not.toBeNull();
    await act(async () => {
      reconnectBtn!.click();
    });
    expect(reconnectSpy).toHaveBeenCalledWith("linux-b");
    reconnectSpy.mockRestore();

    // 3. Switch to Local -> add a Local Codex harness member.
    await act(async () => {
      localHostBtn!.click();
    });
    await flushMicrotasks();
    const harnessesTab = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((el) => el.textContent?.includes(groupsEn["editor.tab.harnesses"]));
    expect(harnessesTab).toBeDefined();
    await act(async () => {
      harnessesTab!.click();
    });
    await flushMicrotasks();
    const localCodexRow = Array.from(
      document.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((el) => el.textContent?.includes("Codex Local"));
    expect(localCodexRow).toBeDefined();
    await act(async () => {
      localCodexRow!.click();
    });

    // 4. Switch to Peer A -> verify remote catalog/roles fetched with hostId === PEER_A_HOST_ID!
    await act(async () => {
      peerABtn!.click();
    });
    await flushMicrotasks();
    expect(
      rpcCalls.some((c) => c.method === "session/modelCatalog" && c.args.hostId === PEER_A_HOST_ID),
    ).toBe(true);
    expect(
      rpcCalls.some((c) => c.method === "codexhost/roles/list" && c.args.hostId === PEER_A_HOST_ID),
    ).toBe(true);

    // Add Peer A Antigravity harness member (keeping the earlier Local Codex draft intact!).
    const remoteHarnessRow = Array.from(
      document.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((el) => el.textContent?.includes("Antigravity (Studio A)"));
    expect(remoteHarnessRow).toBeDefined();
    await act(async () => {
      remoteHarnessRow!.click();
    });
    await flushMicrotasks();

    // Regression (B3): Toggle remote member's Isolated Worktree ON and verify it stays checked
    // without snapping back to false or spamming duplicate inspectCwd calls!
    const cwdCallsBeforeToggle = rpcCalls.filter(
      (c) => c.method === "codexhost/groups/cwd/inspect" && c.args.hostId === PEER_A_HOST_ID,
    ).length;
    const worktreeSwitches = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
    );
    const remoteWorktreeSwitch = worktreeSwitches[worktreeSwitches.length - 1];
    expect(remoteWorktreeSwitch).toBeDefined();
    await act(async () => {
      remoteWorktreeSwitch!.click();
    });
    await flushMicrotasks();
    expect(remoteWorktreeSwitch!.getAttribute("aria-checked")).toBe("true");
    const cwdCallsAfterToggle = rpcCalls.filter(
      (c) => c.method === "codexhost/groups/cwd/inspect" && c.args.hostId === PEER_A_HOST_ID,
    ).length;
    expect(cwdCallsAfterToggle).toBe(cwdCallsBeforeToggle);

    // 5. Switch to Existing Threads tab -> verify "All hosts" option shows Peer A existing thread and pick it!
    const existingTab = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((el) => el.textContent?.includes(groupsEn["editor.tab.existing"]));
    expect(existingTab).toBeDefined();
    await act(async () => {
      existingTab!.click();
    });
    await flushMicrotasks();
    const allHostsBtn = document.querySelector<HTMLButtonElement>('[data-group-editor-host="all"]');
    expect(allHostsBtn).not.toBeNull();
    await act(async () => {
      allHostsBtn!.click();
    });
    await flushMicrotasks();
    const studioExistingRow = Array.from(
      document.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((el) => el.textContent?.includes("Studio Existing Thread"));
    expect(studioExistingRow).toBeDefined();
    await act(async () => {
      studioExistingRow!.click();
    });

    // 6. Submit -> verify onCreate payload contains Local member (no hostId),
    //    Remote Harness member (hostId + cwd), and Remote Existing Thread member!
    const expectedCreateLabel = groupsEn["editor.createButtonWithCount"].replace("{count}", "3");
    const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (el) => el.textContent?.includes(expectedCreateLabel),
    );
    expect(submitBtn).toBeDefined();
    await act(async () => {
      submitBtn!.click();
    });
    await flushMicrotasks();

    expect(createdPayloads).toHaveLength(1);
    const members = createdPayloads[0]!.members;
    expect(members).toHaveLength(3);
    expect(members[0]).toMatchObject({ kind: "harness", harnessId: "codex" });
    expect("hostId" in members[0]!).toBe(false);
    expect(members[1]).toMatchObject({
      kind: "harness",
      harnessId: "antigravity",
      hostId: PEER_A_HOST_ID,
      cwd: "/srv/studio-a/repo",
      worktree: true,
    });
    expect(members[2]).toMatchObject({
      kind: "existing",
      threadId: peerAExistingId,
      hostId: PEER_A_HOST_ID,
    });
  });

  it("renders inline remote tool approvals and user questions in GroupInteractionTray and routes native answers", async () => {
    const room = makeMixedRoom();
    const peerAThreadId = room.members[1]!.threadId as SessionId;
    const peerBThreadId = room.members[2]!.threadId as SessionId;
    const localThreadId = room.members[0]!.threadId as SessionId;

    const approvalAnswer = vi.fn(async () => {});
    const questionAnswer = vi.fn(async () => {});
    const legacyApprovalAnswer = vi.fn(async () => {});
    const onJumpThread = vi.fn();

    const sessionStatuses: SessionStatusSnapshot = new Map<SessionId, SessionStatusEntry>([
      [
        peerAThreadId,
        {
          running: true,
          pendingInteraction: {
            kind: "approval",
            key: "peer-a-appr-1",
            questions: [
              {
                id: "q-cmd",
                question: "Run remote deployment build on Mac Studio A?",
                intent: {
                  kind: "approval",
                  toolLabel: "Bash",
                  command: "cargo test --release",
                  actions: [
                    { label: "Allow once", effect: "allow-once" },
                    { label: "Deny", effect: "deny" },
                  ],
                },
                options: [
                  { label: "Allow once", description: "Run this command once" },
                  { label: "Deny", description: "Block execution" },
                ],
              },
            ],
            answer: approvalAnswer,
          },
        } as unknown as SessionStatusEntry,
      ],
      [
        peerBThreadId,
        {
          running: true,
          pendingInteraction: {
            kind: "question",
            key: "peer-b-q-1",
            questions: [
              {
                id: "q-env",
                header: "Target Env",
                question: "Which cluster should Ops Bot inspect?",
                options: [
                  { label: "Staging", description: "eu-west staging" },
                  { label: "Production", description: "read-only prod" },
                ],
              },
            ],
            answer: questionAnswer,
          },
        } as unknown as SessionStatusEntry,
      ],
      [
        localThreadId,
        {
          running: true,
          pendingInteraction: {
            kind: "approval",
            key: "local-legacy-appr",
            toolName: "Shell",
            reason: "Run git status locally",
            answer: legacyApprovalAnswer,
          },
        } as unknown as SessionStatusEntry,
      ],
    ]);

    const items = deriveRoomNeedsYou(room, emptySessionList, sessionStatuses);
    expect(items).toHaveLength(3);

    await act(async () => {
      root.render(
        createElement(GroupInteractionTray, {
          room,
          items,
          sessionStatuses,
          workspacesSnapshot: makeWorkspaces(),
          peersByHostId: makePeersByHostId(),
          harnessLabelOf: (id) => id,
          onJumpThread,
          t,
        }),
      );
    });
    await flushMicrotasks();

    // Verify all 3 member interaction cards render with host identity labels.
    const tray = container.querySelector("[data-group-interaction-tray]");
    expect(tray).not.toBeNull();
    expect(tray!.textContent).toContain("Mac Studio A");
    expect(tray!.textContent).toContain("Linux Worker B");
    expect(tray!.textContent).toContain("cargo test --release");
    expect(tray!.textContent).toContain("Which cluster should Ops Bot inspect?");

    // 1. Click native "Allow once" inside Peer A's ApprovalCard -> routes exact native answer payload!
    const peerACard = container.querySelector(
      `[data-group-interaction-card="${room.members[1]!.memberId}"]`,
    )!;
    const allowBtn = Array.from(peerACard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Allow once"),
    );
    expect(allowBtn).toBeDefined();
    await act(async () => {
      allowBtn!.click();
    });
    expect(approvalAnswer).toHaveBeenCalledWith({
      answers: [{ id: "q-cmd", selected: ["Allow once"] }],
    });

    // 2. Select option "Staging" and submit inside Peer B's Question card -> routes exact native answer payload!
    const peerBCard = container.querySelector(
      `[data-group-interaction-card="${room.members[2]!.memberId}"]`,
    )!;
    const stagingOpt = Array.from(peerBCard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Staging"),
    );
    expect(stagingOpt).toBeDefined();
    await act(async () => {
      stagingOpt!.click();
    });
    const sendBtn = Array.from(peerBCard.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === groupsEn["interaction.submitAnswer"],
    );
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn!.click();
    });
    expect(questionAnswer).toHaveBeenCalledWith({
      answers: [{ id: "q-env", selected: ["Staging"] }],
    });

    // 3. Click Allow once on Local PendingApproval card -> routes "allowed-once"!
    const localCard = container.querySelector(
      `[data-group-interaction-card="${room.members[0]!.memberId}"]`,
    )!;
    const legacyAllow = Array.from(localCard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes(groupsEn["interaction.allowOnce"]),
    );
    expect(legacyAllow).toBeDefined();
    await act(async () => {
      legacyAllow!.click();
    });
    expect(legacyApprovalAnswer).toHaveBeenCalledWith("allowed-once");

    // 4. Click Open Thread on Peer A card -> jumps to projected remote sessionId!
    const openBtn = Array.from(peerACard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes(groupsEn["interaction.openThread"]),
    );
    expect(openBtn).toBeDefined();
    await act(async () => {
      openBtn!.click();
    });
    expect(onJumpThread).toHaveBeenCalledWith(peerAThreadId);
  });

  it("keeps Header Add Member enabled for local mixed rooms with an offline remote peer and exposes per-member offline/reconnect in GroupMemberManagement", async () => {
    const room = makeMixedRoom();
    const store = makeGroupStore(room);
    const onReconnectPeer = vi.fn(async () => {});
    const onOpenAddMember = vi.fn();

    setGroupRpcTransport(async <TResult>(method: string) => {
      if (method === "codexhost/groups/member/config/inspect") {
        return {
          roomId: room.roomId,
          members: room.members.map((m) => ({
            memberId: m.memberId,
            threadId: m.threadId,
            harnessId: m.harnessId,
            ...(m.hostId ? { hostId: m.hostId } : {}),
            ...(m.remote ? { remote: m.remote } : {}),
          })),
        } as TResult;
      }
      return {} as TResult;
    });

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(GroupChatHeader, {
            room,
            sessionList: emptySessionList,
            sessionStatuses: new Map(),
            groupStore: store,
            workspacesSnapshot: makeWorkspaces(),
            peersByHostId: makePeersByHostId(),
            harnessLabelOf: (id) => id,
            onOpenAddMember,
            t,
          }),
          createElement(GroupMemberManagement, {
            room,
            members: room.members,
            sessionList: emptySessionList,
            sessionStatuses: new Map(),
            workspacesSnapshot: makeWorkspaces(),
            peersByHostId: makePeersByHostId(),
            onReconnectPeer,
            groupStore: store,
            harnessLabelOf: (id) => id,
            active: true,
            memberSidebarVisibilitySupported: false,
            canAddMembers: true,
            onOpenAddMember,
            onJumpMemberThread: () => {},
            onRequestRemoveMember: () => {},
            t,
          }),
        ),
      );
    });
    await flushMicrotasks();

    // Header renders remote host chips AND keeps Add Member enabled (local room is NOT locked by one offline peer).
    expect(container.textContent).toContain("Mac Studio A");
    expect(container.textContent).toContain("Linux Worker B");
    const addBtn = container.querySelector<HTMLButtonElement>("[data-group-header-add-member]");
    expect(addBtn).not.toBeNull();
    expect(addBtn!.disabled).toBe(false);

    // Offline remote member (Ops Bot on Linux Worker B) renders an offline state and Reconnect action.
    const reconnectButtons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent?.trim() === groupsEn["host.reconnect"],
    );
    expect(reconnectButtons.length).toBeGreaterThanOrEqual(1);
    await act(async () => {
      reconnectButtons[0]!.click();
    });
    expect(onReconnectPeer).toHaveBeenCalledWith("linux-b");
  });

  it("merges remote peer states order-independently and preserves authoritative server online state", async () => {
    const { mergeRemotePeerOptions } = await import("../src/client/groups/use-remote-peers.ts");
    const wsConnected = {
      workspaceId: "ws-1" as WorkspaceId,
      title: "Repo A",
      path: "/srv/a",
      sessionIds: [],
      createdAt: "",
      updatedAt: "",
      remote: { hostId: PEER_A_HOST_ID, displayName: "Studio A", state: "connected" },
    };
    const wsOffline = {
      workspaceId: "ws-2" as WorkspaceId,
      title: "Repo B",
      path: "/srv/b",
      sessionIds: [],
      createdAt: "",
      updatedAt: "",
      remote: { hostId: PEER_A_HOST_ID, displayName: "Studio A", state: "offline" },
    };

    const order1 = mergeRemotePeerOptions([], { items: [wsConnected, wsOffline] });
    const order2 = mergeRemotePeerOptions([], { items: [wsOffline, wsConnected] });
    expect(order1[0]?.online).toBe(true);
    expect(order2[0]?.online).toBe(true);

    // Authoritative server peer stays online even if a stale workspace entry reports offline
    const mergedWithServer = mergeRemotePeerOptions(
      [
        {
          hostId: PEER_A_HOST_ID,
          peerId: "studio-a",
          displayName: "Mac Studio A",
          state: "connected",
          online: true,
        },
      ],
      { items: [wsOffline] },
    );
    expect(mergedWithServer[0]?.online).toBe(true);
    expect(mergedWithServer[0]?.state).toBe("connected");
  });

  it("allows explicitly skipping individual questions in multi-question batches inside GroupInteractionTray", async () => {
    const submittedAnswers: Array<unknown> = [];
    const multiQuestionPending = {
      key: "multi-q-1",
      questions: [
        {
          id: "q1",
          question: "Target environment?",
          options: [{ label: "Staging" }, { label: "Prod" }],
        },
        {
          id: "q2",
          question: "Optional rollout note?",
          options: [{ label: "Canary" }],
        },
      ],
      answer: async (payload: unknown) => {
        submittedAnswers.push(payload);
      },
    };
    const room = makeMixedRoom();
    const member = room.members[1]!;

    await act(async () => {
      root.render(
        createElement(GroupInteractionTray, {
          room,
          items: [{ member, kind: "question", threadId: member.threadId as SessionId }],
          sessionStatuses: new Map([
            [member.threadId as SessionId, { pendingInteraction: multiQuestionPending } as never],
          ]),
          workspacesSnapshot: makeWorkspaces(),
          peersByHostId: makePeersByHostId(),
          harnessLabelOf: (id) => id,
          onJumpThread: () => {},
          t,
        }),
      );
    });
    await flushMicrotasks();

    // Select Staging for q1, explicitly skip q2
    const stagingBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Staging"),
    );
    expect(stagingBtn).toBeDefined();
    await act(async () => {
      stagingBtn!.click();
    });
    const skipQ2 = container.querySelector<HTMLButtonElement>('[data-group-question-skip="q2"]');
    expect(skipQ2).not.toBeNull();
    await act(async () => {
      skipQ2!.click();
    });
    const sendBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes(groupsEn["interaction.submitAnswer"]),
    );
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn!.click();
    });
    await flushMicrotasks();

    expect(submittedAnswers).toEqual([
      {
        answers: [
          { id: "q1", selected: ["Staging"] },
          { id: "q2", selected: [] },
        ],
      },
    ]);
  });
});
