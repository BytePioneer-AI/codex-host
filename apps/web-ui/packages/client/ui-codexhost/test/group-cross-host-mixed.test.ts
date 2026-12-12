import { describe, expect, it } from "vitest";
import type { GroupRoom, RemotePeerHostId } from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type {
  SessionStatusEntry,
  SessionStatusSnapshot,
} from "@deepseek-ai/dsh-client-ui-session/client";
import {
  deriveRoomNeedsYou,
  isMixedHostRoom,
  resolveMemberHost,
  type RemotePeerSummaryLike,
} from "../src/client/groups/derive.ts";
import {
  buildQuestionAnswerPayload,
  emptyQuestionDraftMap,
  getQuestionDraft,
  questionAllowsCustomText,
  setQuestionCustomDraft,
  toggleQuestionOptionDraft,
  toggleQuestionSkipDraft,
} from "../src/client/groups/group-interaction-drafts.ts";
import { mergeRemotePeerOptions } from "../src/client/groups/use-remote-peers.ts";

function makeRemoteSessionId(hostId: string, threadId: string): SessionId {
  const bytes = new TextEncoder().encode(JSON.stringify([hostId, threadId]));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64url = btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  return `web-remote:${b64url}` as SessionId;
}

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

describe("cross-host mixed group chat pure logic", () => {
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

  it("derives needs-you items across local and remote members independently", () => {
    const room = makeMixedRoom();
    const peerAMember = room.members[1]!;
    const statuses: SessionStatusSnapshot = new Map<SessionId, SessionStatusEntry>([
      [
        peerAMember.threadId as SessionId,
        {
          status: "needs-you",
          pendingInteraction: { kind: "approval" },
          running: false,
          hasUnread: false,
        } as unknown as SessionStatusEntry,
      ],
    ]);

    const items = deriveRoomNeedsYou(
      room,
      { ids: [], byId: {}, loading: false, hasMore: false },
      statuses,
    );
    expect(items).toEqual([
      {
        member: peerAMember,
        threadId: peerAMember.threadId,
        kind: "approval",
      },
    ]);
  });

  it("merges remote peer states order-independently and preserves authoritative server online state", () => {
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

  it("handles prototype-named question IDs safely in draft Map without reading inherited properties", () => {
    const questions = [
      {
        id: "constructor",
        question: "Pick a build target",
        options: [{ label: "Debug" }, { label: "Release" }],
      },
      {
        id: "toString",
        question: "Enter tag",
      },
    ];
    let drafts = emptyQuestionDraftMap();
    expect(getQuestionDraft(drafts, "constructor")).toEqual({ selected: [], custom: "" });
    expect(getQuestionDraft(drafts, "toString")).toEqual({ selected: [], custom: "" });
    expect(buildQuestionAnswerPayload(questions, drafts).hasMissing).toBe(true);

    drafts = toggleQuestionOptionDraft(drafts, questions[0]!, "Release");
    drafts = setQuestionCustomDraft(drafts, questions[1]!, "v1.2.3");
    expect(buildQuestionAnswerPayload(questions, drafts)).toEqual({
      hasMissing: false,
      answers: [
        { id: "constructor", selected: ["Release"] },
        { id: "toString", selected: [], custom: "v1.2.3" },
      ],
    });
  });

  it("enforces native allowOther rules and supports explicit per-question skip", () => {
    const strictChoice = {
      id: "strict",
      question: "Deploy environment?",
      options: [{ label: "Staging" }, { label: "Prod" }],
      allowOther: false,
    };
    const openChoice = {
      id: "open",
      question: "Region?",
      options: [{ label: "US" }],
      allowOther: true,
    };
    const freeText = {
      id: "note",
      question: "Optional rollout note?",
      allowOther: false,
    };

    expect(questionAllowsCustomText(strictChoice)).toBe(false);
    expect(questionAllowsCustomText(openChoice)).toBe(true);
    expect(questionAllowsCustomText(freeText)).toBe(true);

    let drafts = emptyQuestionDraftMap();
    // Custom text is ignored for allowOther: false choice questions
    drafts = setQuestionCustomDraft(drafts, strictChoice, "Custom Env");
    expect(buildQuestionAnswerPayload([strictChoice], drafts).hasMissing).toBe(true);

    // Even if an entry somehow had custom text, buildQuestionAnswerPayload strips it
    const poisoned = new Map([["strict", { selected: ["Staging"], custom: "ShouldStrip" }]]);
    expect(buildQuestionAnswerPayload([strictChoice], poisoned)).toEqual({
      hasMissing: false,
      answers: [{ id: "strict", selected: ["Staging"] }],
    });

    // Multi-question batch: select strictChoice, write custom for openChoice, skip freeText
    let batch = emptyQuestionDraftMap();
    batch = toggleQuestionOptionDraft(batch, strictChoice, "Prod");
    batch = setQuestionCustomDraft(batch, openChoice, "EU-West");
    batch = toggleQuestionSkipDraft(batch, freeText);
    expect(buildQuestionAnswerPayload([strictChoice, openChoice, freeText], batch)).toEqual({
      hasMissing: false,
      answers: [
        { id: "strict", selected: ["Prod"] },
        { id: "open", selected: [], custom: "EU-West" },
        { id: "note", selected: [] },
      ],
    });
  });
});
