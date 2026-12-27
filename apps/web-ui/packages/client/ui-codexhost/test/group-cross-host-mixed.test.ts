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
import { formatGroupSystemNotice } from "../src/client/groups/group-system-notice.ts";
import groupsEn from "../src/client/groups/locales/en.json";
import groupsZh from "../src/client/groups/locales/zh.json";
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

  it("localizes offline and disconnected remote-member timeline notices and never exposes raw remote-peer IDs", () => {
    const room = makeMixedRoom();
    const workspaces = makeWorkspaces();
    const peersByHostId = makePeersByHostId();
    const makeT =
      (dict: Record<string, string>) =>
      (key: string, params?: Record<string, unknown>): string => {
        const template = dict[key] ?? key;
        if (!params) return template;
        return template.replace(/\{(\w+)\}/gu, (_m, k: string) => String(params[k] ?? ""));
      };
    const tZh = makeT(groupsZh as unknown as Record<string, string>) as never;
    const tEn = makeT(groupsEn as unknown as Record<string, string>) as never;

    const rawOffline = `Ops Bot failed to reply: Remote peer '${PEER_B_HOST_ID}' is offline; reconnect it to resume replies.`;
    const unknownSteer =
      "Could not confirm delivery of #12 to Reviewer. Check the member's Turn before resending.";
    expect(formatGroupSystemNotice(unknownSteer, room, tZh)).toMatchObject({
      text: "无法确认第 12 条消息是否已送达 Reviewer，重发前请先查看成员会话。",
      isError: true,
    });
    expect(formatGroupSystemNotice(unknownSteer, room, tEn).text).toContain("#12");

    const zhOffline = formatGroupSystemNotice(rawOffline, room, tZh, workspaces, peersByHostId);
    const enOffline = formatGroupSystemNotice(rawOffline, room, tEn, workspaces, peersByHostId);
    expect(zhOffline.isError).toBe(true);
    expect(zhOffline.text).toContain("Ops Bot");
    expect(zhOffline.text).toContain("Linux Worker B");
    expect(zhOffline.text).not.toContain("remote-peer:");
    expect(enOffline.isError).toBe(true);
    expect(enOffline.text).toContain("Ops Bot");
    expect(enOffline.text).toContain("Linux Worker B");
    expect(enOffline.text).not.toContain("remote-peer:");

    const rawDisconnected =
      "Ops Bot failed to reply: Remote peer disconnected while waiting for reply.";
    const zhDisc = formatGroupSystemNotice(rawDisconnected, room, tZh, workspaces, peersByHostId);
    expect(zhDisc).toEqual({
      text: groupsZh["timeline.memberRemoteDisconnectedGeneric"].replace("{name}", "Ops Bot"),
      isError: true,
      kind: "error",
    });
    expect(zhDisc.text).not.toContain("remote-peer:");

    const rawUnavailable = `Ops Bot failed to reply: Remote peer '${PEER_B_HOST_ID}' is disabled; enable it in Settings -> Remote Hosts.`;
    const zhUnavail = formatGroupSystemNotice(rawUnavailable, room, tZh, workspaces, peersByHostId);
    expect(zhUnavail.isError).toBe(true);
    expect(zhUnavail.text).toContain("Linux Worker B");
    expect(zhUnavail.text).not.toContain("remote-peer:");

    const rawHop = "Automatic relay reached the 5-hop limit. Waiting for human input.";
    const zhHop = formatGroupSystemNotice(rawHop, room, tZh, workspaces, peersByHostId);
    expect(zhHop.isError).toBe(false);
    expect(zhHop.text).toContain("5");

    const rawGeneric = `Ops Bot failed to reply: Host ${PEER_B_HOST_ID} timed out`;
    const zhGeneric = formatGroupSystemNotice(rawGeneric, room, tZh, workspaces, peersByHostId);
    expect(zhGeneric.isError).toBe(true);
    expect(zhGeneric.text).toContain("Linux Worker B");
    expect(zhGeneric.text).not.toContain("remote-peer:");
  });

  it("keeps explicit hostId strictly scoped and renders generic localized notice when hostId is absent", () => {
    const makeT =
      (dict: Record<string, string>) =>
      (key: string, params?: Record<string, unknown>): string => {
        const template = dict[key] ?? key;
        if (!params) return template;
        return template.replace(/\{(\w+)\}/gu, (_m, k: string) => String(params[k] ?? ""));
      };
    const tZh = makeT(groupsZh as unknown as Record<string, string>) as never;
    const tEn = makeT(groupsEn as unknown as Record<string, string>) as never;
    const baseRoom = makeMixedRoom();
    const expectedGenericEn = groupsEn["timeline.memberRemoteDisconnectedGeneric"].replace(
      "{name}",
      "Bot",
    );
    const expectedGenericZh = groupsZh["timeline.memberRemoteDisconnectedGeneric"].replace(
      "{name}",
      "Bot",
    );

    // 1. Even after a member is rebound across hosts (Host A -> Host B) or replaced with the same
    //    name, a hostless disconnect notice never guesses a host name and stays localized & safe.
    const reboundRoom: GroupRoom = {
      ...baseRoom,
      members: [
        {
          ...baseRoom.members[1]!,
          memberId: "aaaa1111-1111-4111-8111-111111111111",
          hostId: PEER_A_HOST_ID,
          displayName: "Bot",
          handle: "bot-old",
          status: "removed",
          remote: {
            hostId: PEER_A_HOST_ID,
            displayName: "Mac Studio A",
            online: true,
            state: "connected",
          },
        },
        {
          ...baseRoom.members[2]!,
          memberId: "bbbb2222-2222-4222-8222-222222222222",
          hostId: PEER_B_HOST_ID,
          displayName: "Bot",
          handle: "bot-new",
          status: "active",
          remote: {
            hostId: PEER_B_HOST_ID,
            displayName: "Linux Worker B",
            online: false,
            state: "offline",
          },
        },
      ],
    };
    const hostlessZh = formatGroupSystemNotice(
      "Bot failed to reply: Remote peer disconnected while waiting for reply.",
      reboundRoom,
      tZh,
      undefined,
      makePeersByHostId(),
    );
    expect(hostlessZh).toEqual({ text: expectedGenericZh, isError: true, kind: "error" });
    expect(hostlessZh.text).not.toContain("Mac Studio A");
    expect(hostlessZh.text).not.toContain("Linux Worker B");

    const singleReboundMemberRoom: GroupRoom = {
      ...baseRoom,
      members: [reboundRoom.members[1]!],
    };
    const hostlessEn = formatGroupSystemNotice(
      "Bot failed to reply: Remote peer disconnected while waiting for reply.",
      singleReboundMemberRoom,
      tEn,
      undefined,
      makePeersByHostId(),
    );
    expect(hostlessEn).toEqual({ text: expectedGenericEn, isError: true, kind: "error" });
    expect(hostlessEn.text).not.toContain("Linux Worker B");

    // 2. Explicit hostId takes strict precedence over earlier removed same-name member on another host
    //    even when peersByHostId does not contain the target hostId.
    const explicitHostNotice = formatGroupSystemNotice(
      `Bot failed to reply: Remote peer '${PEER_B_HOST_ID}' is offline; reconnect it to resume replies.`,
      reboundRoom,
      tZh,
      undefined,
      new Map(),
    );
    expect(explicitHostNotice.isError).toBe(true);
    expect(explicitHostNotice.text).toContain("Linux Worker B");
    expect(explicitHostNotice.text).not.toContain("Mac Studio A");
    expect(explicitHostNotice.text).not.toContain("remote-peer:");

    // 2b. Unknown explicit hostId never borrows a same-name member's host label
    const unknownHostId = "remote-peer:unknown-c" as RemotePeerHostId;
    const unknownExplicitNotice = formatGroupSystemNotice(
      `Bot failed to reply: Remote peer '${unknownHostId}' is offline; reconnect it to resume replies.`,
      reboundRoom,
      tEn,
      undefined,
      new Map(),
    );
    expect(unknownExplicitNotice.isError).toBe(true);
    expect(unknownExplicitNotice.text).toContain("unknown-c");
    expect(unknownExplicitNotice.text).not.toContain("Mac Studio A");
    expect(unknownExplicitNotice.text).not.toContain("Linux Worker B");
    expect(unknownExplicitNotice.text).not.toContain("remote-peer:");
  });
});
