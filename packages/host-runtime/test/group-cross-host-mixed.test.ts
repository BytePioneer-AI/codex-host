import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MappingStore } from "@codexhost/mapping-store";
import {
  GROUP_CONTEXT_MAX_BYTES,
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  groupMemberThreadKey,
  harnessIdSchema,
  hostThreadIdSchema,
  type AgentRole,
  type GroupMessage,
  type GroupRoom,
  type HarnessId,
  type HostThreadId,
  type JsonObject,
  type PeerGroupMemberOperation,
  type RemotePeerHostId,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DelegationControlError } from "../src/delegation-types.js";
import { storeGroupGeneratedImages } from "../src/group-attachments.js";
import {
  RemoteGroupMemberCoordinator,
  type RemoteGroupMemberBridge,
} from "../src/group-remote-members.js";
import { GroupRoomHost } from "../src/group-room-host.js";
import { NativeClientChannel } from "../src/native-client-channel.js";

const PEER_A = "remote-peer:peer-a" as RemotePeerHostId;
const PEER_B = "remote-peer:peer-b" as RemotePeerHostId;

interface SimulatedRemoteThread {
  readonly threadId: HostThreadId;
  readonly harnessId: HarnessId;
  readonly cwd?: string;
  readonly title: string;
  readonly model?: unknown;
  readonly thinkingOptionId?: unknown;
  readonly permissionModeId?: unknown;
  readonly roleSlug?: string;
  deleted: boolean;
  busy: boolean;
  blocked: boolean;
  activeTurnId: string | null;
  turns: Array<{
    readonly id: string;
    readonly clientUserMessageId?: string;
    readonly prompt: string;
    status: "inProgress" | "completed" | "failed" | "interrupted";
    finalText?: string;
    errorMessage?: string;
  }>;
}

interface SimulatedPeerState {
  readonly hostId: RemotePeerHostId;
  readonly displayName: string;
  online: boolean;
  threads: Map<string, SimulatedRemoteThread>;
  roles: Map<string, AgentRole>;
  createdCount: number;
  startTurnCalls: Array<{ threadId: string; clientUserMessageId: string; prompt: string }>;
  /** Files stored on the peer machine by path; undefined simulates a peer without the capability. */
  unreadFiles: Map<string, string> | undefined;
  failStartTurnOnceWithUnknownOutcome?: boolean;
  onStartTurn?: (
    peer: SimulatedPeerState,
    thread: SimulatedRemoteThread,
    turnId: string,
    prompt: string,
  ) => void;
}

function createFakePeer(hostId: RemotePeerHostId, displayName: string): SimulatedPeerState {
  return {
    hostId,
    displayName,
    online: true,
    threads: new Map(),
    roles: new Map(),
    createdCount: 0,
    startTurnCalls: [],
    unreadFiles: new Map(),
  };
}

function createMultiPeerBridge(
  peers: Map<RemotePeerHostId, SimulatedPeerState>,
): RemoteGroupMemberBridge {
  let turnSeq = 0;
  return {
    async call({ hostId, operation, input }) {
      const peer = peers.get(hostId);
      if (!peer) {
        throw new DelegationControlError("RUNTIME_UNREACHABLE", `Unknown peer ${hostId}`);
      }
      if (operation === "hostStatus") {
        return {
          hostId,
          online: peer.online,
          state: peer.online ? "connected" : "offline",
          displayName: peer.displayName,
        };
      }
      if (!peer.online) {
        if (operation === "readTurnState") {
          return { online: false, busy: false, activeTurnId: null, blocked: false };
        }
        throw new DelegationControlError(
          "RUNTIME_UNREACHABLE",
          `Remote host ${peer.displayName} is offline`,
          { peerOffline: true },
        );
      }
      switch (operation as PeerGroupMemberOperation) {
        case "getRole": {
          const role = peer.roles.get(String(input.roleSlug ?? input.slug ?? ""));
          return { role: role ?? null };
        }
        case "getThread": {
          const thread = peer.threads.get(String(input.threadId ?? ""));
          if (!thread || thread.deleted) return { thread: null };
          return {
            thread: {
              threadId: thread.threadId,
              harnessId: thread.harnessId,
              ...(thread.cwd !== undefined ? { cwd: thread.cwd } : {}),
            },
          };
        }
        case "createThread": {
          peer.createdCount += 1;
          const roleSlug = typeof input.roleSlug === "string" ? input.roleSlug : undefined;
          const role = roleSlug ? peer.roles.get(roleSlug) : undefined;
          // Mirror real peer-group-member-bridge precedence: Role's Harness wins over explicit harnessId.
          const harnessId = harnessIdSchema.parse(
            role?.harnessId ??
              (typeof input.harnessId === "string" ? input.harnessId : "antigravity"),
          );
          const threadId = hostThreadIdSchema.parse(
            typeof input.title === "string" && input.title.includes("__SAME_ID__")
              ? "shared-thr-42"
              : `${hostId.replace("remote-peer:", "")}-thr-${String(peer.createdCount)}`,
          );
          const cwd =
            typeof input.cwd === "string" && input.cwd.trim().length > 0
              ? input.cwd.trim()
              : `/remote/${hostId.replace("remote-peer:", "")}/auto`;
          const thread: SimulatedRemoteThread = {
            threadId,
            harnessId,
            cwd,
            title: String(input.title ?? "Remote Member"),
            model: input.model,
            thinkingOptionId: input.thinkingOptionId,
            permissionModeId: input.permissionModeId,
            ...(roleSlug ? { roleSlug } : {}),
            deleted: false,
            busy: false,
            blocked: false,
            activeTurnId: null,
            turns: [],
          };
          peer.threads.set(threadId, thread);
          return { threadId, harnessId, cwd };
        }
        case "inspectCwd":
          return {
            cwd: String(input.cwd ?? ""),
            isGitRepo: true,
            hasCommits: true,
            hasHeadCommit: true,
            autoInitGitSupported: true,
          };
        case "storeUnreadFile": {
          if (!peer.unreadFiles) {
            throw new DelegationControlError(
              "DELEGATION_FAILED",
              "Remote peer does not support group attachments; update the remote host.",
            );
          }
          const filePath = `/peer/files/${String(input.name)}`;
          peer.unreadFiles.set(filePath, String(input.text));
          return { path: filePath };
        }
        case "startTurn": {
          const threadId = String(input.threadId ?? "");
          const prompt = String(input.context ?? input.prompt ?? "");
          const clientUserMessageId = String(input.clientUserMessageId ?? "");
          const thread = peer.threads.get(threadId);
          if (!thread || thread.deleted) {
            throw new DelegationControlError(
              "THREAD_NOT_FOUND",
              `Remote thread ${threadId} missing`,
            );
          }
          peer.startTurnCalls.push({ threadId, clientUserMessageId, prompt });
          const existing = thread.turns.find(
            (turn) => turn.clientUserMessageId === clientUserMessageId,
          );
          if (existing) {
            return { turnId: existing.id, alreadyRunning: true };
          }
          if (thread.busy || thread.blocked) {
            throw new DelegationControlError("THREAD_BUSY", `Thread ${threadId} is busy`);
          }
          const turnId = `rturn-${String(++turnSeq)}`;
          thread.busy = true;
          thread.activeTurnId = turnId;
          thread.turns.push({
            id: turnId,
            clientUserMessageId,
            prompt,
            status: "inProgress",
          });
          peer.onStartTurn?.(peer, thread, turnId, prompt);
          if (peer.failStartTurnOnceWithUnknownOutcome) {
            peer.failStartTurnOnceWithUnknownOutcome = false;
            throw new DelegationControlError(
              "RUNTIME_UNREACHABLE",
              "Bridge socket closed after remote peer accepted request",
            );
          }
          return { turnId };
        }
        case "readTurnState": {
          const threadId = String(input.threadId ?? "");
          const turnId = typeof input.turnId === "string" ? input.turnId : undefined;
          const clientUserMessageId =
            typeof input.clientUserMessageId === "string" ? input.clientUserMessageId : undefined;
          const thread = peer.threads.get(threadId);
          if (!thread || thread.deleted) {
            return {
              online: true,
              threadMissing: true,
              busy: false,
              activeTurnId: null,
              blocked: false,
            };
          }
          const matched =
            (turnId ? thread.turns.find((t) => t.id === turnId) : undefined) ??
            (clientUserMessageId
              ? thread.turns.find((t) => t.clientUserMessageId === clientUserMessageId)
              : undefined);
          return {
            online: true,
            busy: thread.busy,
            activeTurnId: thread.activeTurnId,
            blocked: thread.blocked,
            ...(matched
              ? {
                  turn: {
                    id: matched.id,
                    status: matched.status,
                    ...(matched.errorMessage ? { errorMessage: matched.errorMessage } : {}),
                    ...(matched.finalText !== undefined
                      ? { finalResult: { text: matched.finalText } }
                      : {}),
                  },
                }
              : {}),
          };
        }
        default:
          throw new DelegationControlError("UNSUPPORTED", `Unhandled op ${operation}`);
      }
    },
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for condition`);
}

interface TestHarness {
  readonly dir: string;
  readonly store: MappingStore;
  readonly host: GroupRoomHost;
  readonly coordinator: RemoteGroupMemberCoordinator;
  readonly peerA: SimulatedPeerState;
  readonly peerB: SimulatedPeerState;
  readonly localThreads: Map<
    string,
    { harnessId: HarnessId; cwd: string; activeTurnId: string | null }
  >;
  readonly localTurns: Array<{ threadId: string; turnId: string; context: string }>;
  readonly localCreateCalls: Array<JsonObject>;
  completeLocalTurn: (threadId: string, turnId: string, reply: string) => void;
  completeRemoteTurn: (
    peer: SimulatedPeerState,
    threadId: string,
    turnId: string,
    reply: string,
  ) => void;
  messagesOf: (roomId: string) => Promise<GroupMessage[]>;
  dispose: () => Promise<void>;
}

async function createMixedTestHarness(options?: {
  disconnectTimeoutMs?: number;
}): Promise<TestHarness> {
  const dir = mkdtempSync(path.join(tmpdir(), "codexhost-mixed-group-"));
  const store = new MappingStore({ directory: dir });
  await store.initialize();
  const peerA = createFakePeer(PEER_A, "Mac Studio A");
  const peerB = createFakePeer(PEER_B, "Linux Box B");
  const peers = new Map<RemotePeerHostId, SimulatedPeerState>([
    [PEER_A, peerA],
    [PEER_B, peerB],
  ]);

  const localThreads = new Map<
    string,
    { harnessId: HarnessId; cwd: string; activeTurnId: string | null }
  >();
  const localTurns: Array<{ threadId: string; turnId: string; context: string }> = [];
  const localCreateCalls: Array<JsonObject> = [];
  let localThreadSeq = 0;
  let localTurnSeq = 0;

  let host!: GroupRoomHost;
  const coordinator = new RemoteGroupMemberCoordinator({
    bridge: createMultiPeerBridge(peers),
    callbacks: {
      onTurnCompleted: (threadKey, turnId, finalResult, details) => {
        host.turnCompleted(threadKey, turnId, () => finalResult, details);
      },
      onThreadIdle: (threadKey) => {
        host.threadIdle(threadKey);
      },
      onThreadCompacted: (threadKey) => {
        host.threadCompacted(threadKey);
      },
      onThreadDeleted: (threadKey) => {
        host.forgetThread(threadKey);
      },
      diagnose: () => {},
    },
    pollDelaysMs: [15, 20, 25],
    disconnectTimeoutMs: options?.disconnectTimeoutMs ?? 5_000,
  });

  host = new GroupRoomHost({
    store,
    getRole: async () => null,
    getThread: async (threadId) => {
      const entry = localThreads.get(threadId);
      if (!entry) return null;
      return {
        threadId: hostThreadIdSchema.parse(threadId),
        harnessId: entry.harnessId,
      };
    },
    createThread: async (input) => {
      localCreateCalls.push(input as unknown as JsonObject);
      const threadId = hostThreadIdSchema.parse(
        input.title?.includes("__SAME_ID__") === true
          ? "shared-thr-42"
          : `local-thr-${String(++localThreadSeq)}`,
      );
      localThreads.set(threadId, {
        harnessId: input.harnessId,
        cwd: input.cwd,
        activeTurnId: null,
      });
      return { threadId };
    },
    getRemoteRole: (hostId, slug) => coordinator.getRole(hostId, slug),
    getRemoteThread: (hostId, threadId) => coordinator.getThread(hostId, threadId),
    createRemoteThread: (input) => coordinator.createThread(input),
    startTurn: async (threadId, context, claimWake) => {
      const entry = localThreads.get(threadId);
      if (!entry)
        throw new DelegationControlError("THREAD_NOT_FOUND", `Local thread ${threadId} missing`);
      if (entry.activeTurnId !== null) return null;
      if (!claimWake()) return null;
      const turnId = `lturn-${String(++localTurnSeq)}`;
      entry.activeTurnId = turnId;
      localTurns.push({ threadId, turnId, context });
      return turnId;
    },
    startRemoteTurn: (input) => coordinator.startTurn(input),
    inspectRemoteCwd: (hostId, cwd) => coordinator.inspectCwd(hostId, cwd),
    trackRemoteMember: (hostId, threadId) => coordinator.trackMember(hostId, threadId),
    untrackRemoteMember: (threadKey) => coordinator.untrackMember(threadKey),
    cancelRemoteMonitor: (threadKey) => coordinator.cancelMonitor(threadKey),
    cancelRemoteRoomMonitors: (roomId) => coordinator.cancelRoomMonitors(roomId),
    activeTurn: (threadKey) =>
      localThreads.get(threadKey)?.activeTurnId ?? coordinator.activeTurn(threadKey),
    isBlocked: (threadKey) => coordinator.isBlocked(threadKey),
    isPeerKnownOffline: (id) => coordinator.isPeerKnownOffline(id),
    busyRetryDelaysMs: [15, 25, 40],
    transientRetryDelaysMs: [15, 25],
    changed: () => {},
    diagnose: () => {},
  });

  const completeLocalTurn = (threadId: string, turnId: string, reply: string): void => {
    const entry = localThreads.get(threadId);
    if (entry && entry.activeTurnId === turnId) entry.activeTurnId = null;
    host.turnCompleted(threadId, turnId, () => reply);
  };

  const completeRemoteTurn = (
    peer: SimulatedPeerState,
    threadId: string,
    turnId: string,
    reply: string,
  ): void => {
    const thread = peer.threads.get(threadId);
    if (!thread) throw new Error(`Missing remote thread ${threadId} on ${peer.hostId}`);
    const turn = thread.turns.find((t) => t.id === turnId);
    if (!turn) throw new Error(`Missing remote turn ${turnId}`);
    turn.status = "completed";
    turn.finalText = reply;
    thread.busy = false;
    thread.blocked = false;
    thread.activeTurnId = null;
    coordinator.observeRemotePeerEvent({
      hostId: peer.hostId,
      threadId,
      event: "changed",
    });
  };

  const messagesOf = async (roomId: string): Promise<GroupMessage[]> =>
    (await host.read({ roomId })).messages;

  return {
    dir,
    store,
    host,
    coordinator,
    peerA,
    peerB,
    localThreads,
    localTurns,
    localCreateCalls,
    completeLocalTurn,
    completeRemoteTurn,
    messagesOf,
    dispose: async () => {
      coordinator.close();
      host.close();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const activeHarnesses: TestHarness[] = [];
afterEach(async () => {
  for (const h of activeHarnesses.splice(0)) await h.dispose();
});

async function createHarness(options?: { disconnectTimeoutMs?: number }): Promise<TestHarness> {
  const h = await createMixedTestHarness(options);
  activeHarnesses.push(h);
  return h;
}

describe("Cross-Host Mixed Group Chat (GroupRoomHost + RemoteGroupMemberCoordinator)", () => {
  it("runs a 3-host mixed group (Local + Peer A new Harness/Role + Peer B existing Thread) with parallel replies and cross-host @mention relays", async () => {
    const h = await createHarness();
    h.peerA.roles.set("remote-architect", {
      slug: "remote-architect",
      name: "Remote Architect",
      description: "Designs distributed systems on Mac Studio A",
      harnessId: harnessIdSchema.parse("antigravity"),
      instructions: "Design carefully",
      avatar: "builtin:architect-otter",
      accentColor: "mist",
      source: "custom",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    h.peerB.threads.set("existing-b-thread", {
      threadId: hostThreadIdSchema.parse("existing-b-thread"),
      harnessId: harnessIdSchema.parse("opencode"),
      cwd: "/srv/linux-repo",
      title: "Linux Ops",
      deleted: false,
      busy: false,
      blocked: false,
      activeTurnId: null,
      turns: [],
    });

    const created = await h.host.create({
      title: "Tri-Host War Room",
      defaultCwd: "/Users/local/project",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 5,
      members: [
        { kind: "harness", harnessId: harnessIdSchema.parse("codex"), displayName: "Local Codex" },
        {
          kind: "role",
          hostId: PEER_A,
          roleSlug: "remote-architect",
          cwd: "/Volumes/Work/studio-app",
          displayName: "Studio Antigravity",
        },
        {
          kind: "existing",
          hostId: PEER_B,
          threadId: "existing-b-thread",
          displayName: "Linux OpenCode",
        },
      ],
    });

    const room = created.room;
    expect(room.members).toHaveLength(3);
    const localMember = room.members[0]!;
    const peerAMember = room.members[1]!;
    const peerBMember = room.members[2]!;

    expect(localMember.hostId).toBeUndefined();
    expect(peerAMember.hostId).toBe(PEER_A);
    expect(peerAMember.harnessId).toBe("antigravity");
    expect(peerAMember.cwd).toBe("/Volumes/Work/studio-app");
    // Remote member must NEVER receive local room.defaultCwd.
    expect(h.peerA.threads.get(peerAMember.threadId)?.cwd).toBe("/Volumes/Work/studio-app");
    expect(peerBMember.hostId).toBe(PEER_B);
    expect(peerBMember.threadId).toBe("existing-b-thread");
    expect(peerBMember.harnessId).toBe("opencode");
    expect(peerBMember.cwd).toBe("/srv/linux-repo");

    // 1. Post @all message -> all 3 hosts wake in parallel!
    await h.host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("all", GROUP_MEMBER_MENTION_ALL_TARGET)} give status`,
    });

    await waitFor(
      () =>
        h.localTurns.length === 1 &&
        h.peerA.startTurnCalls.length === 1 &&
        h.peerB.startTurnCalls.length === 1,
    );

    // Remote members receive tailored remote group rules (no local codexhost CLI commands)
    expect(h.peerA.startTurnCalls[0]!.prompt).not.toContain("codexhost group-send");
    expect(h.peerB.startTurnCalls[0]!.prompt).not.toContain("codexhost group-send");

    // Complete all 3 in parallel; Peer A @mentions Peer B to test cross-host relay!
    const peerATurnId = h.peerA.threads.get(peerAMember.threadId)!.activeTurnId!;
    const peerBTurnId = h.peerB.threads.get(peerBMember.threadId)!.activeTurnId!;
    h.completeLocalTurn(localMember.threadId, h.localTurns[0]!.turnId, "Local ready.");
    h.completeRemoteTurn(h.peerB, peerBMember.threadId, peerBTurnId, "Linux OpenCode ready.");
    h.completeRemoteTurn(
      h.peerA,
      peerAMember.threadId,
      peerATurnId,
      `Studio ready. ${formatGroupMemberMentionLink(peerBMember.displayName, peerBMember.memberId)} please verify Linux kernel.`,
    );

    // Wait for Peer A -> Peer B cross-host relay!
    await waitFor(() => h.peerB.startTurnCalls.length === 2);
    const relayPrompt = h.peerB.startTurnCalls[1]!.prompt;
    expect(relayPrompt).toContain("Studio ready.");
    // Self-sender exclusion: Peer B must NOT get its own prior message re-packed as unread,
    // while seeing Local and Studio replies.
    const peerBRelayTurnId = h.peerB.threads.get(peerBMember.threadId)!.activeTurnId!;
    h.completeRemoteTurn(
      h.peerB,
      peerBMember.threadId,
      peerBRelayTurnId,
      `Kernel verified! ${formatGroupMemberMentionLink(localMember.displayName, localMember.memberId)} all clear.`,
    );

    // Wait for Peer B -> Local cross-host relay!
    await waitFor(() => h.localTurns.length === 2);
    h.completeLocalTurn(localMember.threadId, h.localTurns[1]!.turnId, "Confirmed on local host.");

    await waitFor(async () => (await h.messagesOf(room.roomId)).length === 6);
    const msgs = await h.messagesOf(room.roomId);
    expect(msgs.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    const studioMsg = msgs.find((m) => m.senderMemberId === peerAMember.memberId);
    const linuxMsgs = msgs.filter((m) => m.senderMemberId === peerBMember.memberId);
    const localMsgs = msgs.filter((m) => m.senderMemberId === localMember.memberId);
    expect(studioMsg?.senderHostId).toBe(PEER_A);
    expect(linuxMsgs).toHaveLength(2);
    expect(linuxMsgs.every((m) => m.senderHostId === PEER_B)).toBe(true);
    expect(localMsgs).toHaveLength(2);
    expect(localMsgs.every((m) => m.senderHostId === undefined)).toBe(true);
  });

  it("isolates identical raw threadIds across Local, Peer A, and Peer B in the same room with zero identity collision", async () => {
    const h = await createHarness();
    const SHARED_ID = hostThreadIdSchema.parse("shared-thr-42");

    // Pre-create identical raw threadId on Local, Peer A, and Peer B.
    h.localThreads.set(SHARED_ID, {
      harnessId: harnessIdSchema.parse("codex"),
      cwd: "/local",
      activeTurnId: null,
    });
    h.peerA.threads.set(SHARED_ID, {
      threadId: SHARED_ID,
      harnessId: harnessIdSchema.parse("claude"),
      cwd: "/peer-a",
      title: "Peer A Shared",
      deleted: false,
      busy: false,
      blocked: false,
      activeTurnId: null,
      turns: [],
    });
    h.peerB.threads.set(SHARED_ID, {
      threadId: SHARED_ID,
      harnessId: harnessIdSchema.parse("opencode"),
      cwd: "/peer-b",
      title: "Peer B Shared",
      deleted: false,
      busy: false,
      blocked: false,
      activeTurnId: null,
      turns: [],
    });

    const { room } = await h.host.create({
      title: "Same Thread ID Collision Test",
      defaultCwd: "/local",
      members: [
        { kind: "existing", threadId: SHARED_ID, displayName: "Local Clone" },
        { kind: "existing", hostId: PEER_A, threadId: SHARED_ID, displayName: "Peer A Clone" },
        { kind: "existing", hostId: PEER_B, threadId: SHARED_ID, displayName: "Peer B Clone" },
      ],
    });

    expect(room.members).toHaveLength(3);
    const [mLocal, mA, mB] = room.members;
    expect(mLocal!.threadId).toBe(SHARED_ID);
    expect(mA!.threadId).toBe(SHARED_ID);
    expect(mB!.threadId).toBe(SHARED_ID);

    // Duplicate check still prevents adding the SAME (hostId, threadId) twice.
    await expect(
      h.host.addMember({
        roomId: room.roomId,
        member: { kind: "existing", hostId: PEER_A, threadId: SHARED_ID, displayName: "Dup A" },
      }),
    ).rejects.toThrow(/already a member/i);

    // Wake all three simultaneously; each completes independently.
    const postRes = await h.host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("all", GROUP_MEMBER_MENTION_ALL_TARGET)} report host`,
    });
    expect(postRes.awakenedMemberIds).toHaveLength(3);
    await waitFor(
      () =>
        h.localTurns.length === 1 &&
        h.peerA.startTurnCalls.length === 1 &&
        h.peerB.startTurnCalls.length === 1,
      1_500,
    );

    h.completeLocalTurn(SHARED_ID, h.localTurns[0]!.turnId, "I am Local");
    h.completeRemoteTurn(
      h.peerA,
      SHARED_ID,
      h.peerA.threads.get(SHARED_ID)!.activeTurnId!,
      "I am Peer A",
    );
    h.completeRemoteTurn(
      h.peerB,
      SHARED_ID,
      h.peerB.threads.get(SHARED_ID)!.activeTurnId!,
      "I am Peer B",
    );

    await waitFor(async () => (await h.messagesOf(room.roomId)).length === 4);
    const msgs = await h.messagesOf(room.roomId);
    expect(msgs.find((m) => m.content === "I am Local")?.senderMemberId).toBe(mLocal!.memberId);
    expect(msgs.find((m) => m.content === "I am Peer A")?.senderMemberId).toBe(mA!.memberId);
    expect(msgs.find((m) => m.content === "I am Peer B")?.senderMemberId).toBe(mB!.memberId);

    // Next message mentioning ONLY Peer B: Peer B must see "I am Local" and "I am Peer A"
    // but NOT its own "I am Peer B" (proving composite sender self-exclusion!).
    await h.host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Peer B Clone", mB!.memberId)} next step`,
    });
    await waitFor(() => h.peerB.startTurnCalls.length === 2);
    const promptB2 = h.peerB.startTurnCalls[1]!.prompt;
    expect(promptB2).toContain("I am Local");
    expect(promptB2).toContain("I am Peer A");
    expect(promptB2).not.toContain("I am Peer B");

    // Compacting Peer A's shared thread does NOT mark Local or Peer B compacted.
    h.coordinator.observeRemotePeerEvent({
      hostId: PEER_A,
      threadId: SHARED_ID,
      event: "compacted",
    });

    // Removing Peer A's member does NOT affect Local or Peer B members OR delete Peer A's native thread.
    await h.host.removeMember({ roomId: room.roomId, memberId: mA!.memberId });
    expect(h.peerA.threads.get(SHARED_ID)?.deleted).toBe(false);
    const updatedRoom = (await h.host.get({ roomId: room.roomId })).room;
    expect(updatedRoom.members.find((m) => m.memberId === mLocal!.memberId)?.status).toBe("active");
    expect(updatedRoom.members.find((m) => m.memberId === mB!.memberId)?.status).toBe("active");
    expect(updatedRoom.members.find((m) => m.memberId === mA!.memberId)?.status).toBe("removed");
  });

  it("handles sudden Peer disconnect mid-flight without local fallback and recovers reply on reconnect without duplicate turn execution", async () => {
    const h = await createHarness({ disconnectTimeoutMs: 5_000 });
    const { room } = await h.host.create({
      title: "Reconnect Resilience Room",
      defaultCwd: "/local",
      members: [
        { kind: "harness", harnessId: harnessIdSchema.parse("codex"), displayName: "Local" },
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("claude"),
          displayName: "Remote Claude",
        },
      ],
    });
    const remoteMember = room.members[1]!;

    await h.host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Remote Claude", remoteMember.memberId)} run long task`,
    });
    await waitFor(() => h.peerA.startTurnCalls.length === 1);
    const turnId = h.peerA.threads.get(remoteMember.threadId)!.activeTurnId!;

    // Peer A abruptly disconnects mid-flight!
    h.peerA.online = false;
    h.coordinator.observeRemotePeerEvent({ hostId: PEER_A, event: "offline" });
    await new Promise((r) => setTimeout(r, 80));

    // Must NOT fall back to local turns or create any extra local threads.
    expect(h.localTurns).toHaveLength(0);
    expect(h.localCreateCalls).toHaveLength(1); // Only the initial Local member at room creation
    expect(h.peerA.startTurnCalls).toHaveLength(1);

    // While disconnected, Remote Claude finishes its work on Peer A.
    const rThread = h.peerA.threads.get(remoteMember.threadId)!;
    const rTurn = rThread.turns.find((t) => t.id === turnId)!;
    rTurn.status = "completed";
    rTurn.finalText = "Completed cleanly while link was briefly down.";
    rThread.busy = false;
    rThread.activeTurnId = null;

    // Peer A reconnects!
    h.peerA.online = true;
    h.coordinator.observeRemotePeerEvent({ hostId: PEER_A, event: "online" });

    // Reply MUST arrive in local group timeline AND startTurn must still only have been called ONCE!
    await waitFor(async () =>
      (await h.messagesOf(room.roomId)).some(
        (m) => m.content === "Completed cleanly while link was briefly down.",
      ),
    );
    expect(h.peerA.startTurnCalls).toHaveLength(1);
    expect(h.localTurns).toHaveLength(0);
  });

  it("skips a known offline leader and delivers the next failure alert after reconnect", async () => {
    const h = await createHarness();
    const { room } = await h.host.create({
      defaultCwd: "/local",
      leaderMemberIndex: 1,
      unmentionedMemberIndex: 0,
      members: [
        { kind: "harness", harnessId: harnessIdSchema.parse("codex"), displayName: "Local" },
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("claude"),
          displayName: "Leader",
        },
      ],
    });
    const fail = async (count: number) => {
      await h.host.post({ roomId: room.roomId, content: "work" });
      await waitFor(() => h.localTurns.length === count);
      const { threadId, turnId } = h.localTurns.at(-1)!;
      h.localThreads.get(threadId)!.activeTurnId = null;
      h.host.turnCompleted(threadId, turnId, () => undefined, {
        status: "failed",
        errorMessage: "failed",
      });
      await waitFor(
        async () =>
          (await h.store.getGroupRoom(room.roomId))?.members[0]?.replyFailure?.count === count,
      );
    };
    h.peerA.online = false;
    h.coordinator.observeRemotePeerEvent({ hostId: PEER_A, event: "offline" });
    await fail(1);
    expect(h.coordinator.isPeerKnownOffline(PEER_A)).toBe(true);
    h.peerA.online = true;
    h.coordinator.observeRemotePeerEvent({ hostId: PEER_A, event: "online" });
    await fail(2);
    await waitFor(() => h.peerA.startTurnCalls.length === 1);
    expect((await h.store.getGroupRoom(room.roomId))?.members[1]?.replyFailure).toBeUndefined();
    expect((await h.messagesOf(room.roomId)).map((m) => m.senderType)).toEqual([
      "user",
      "system",
      "user",
      "system",
    ]);
  });

  it("fast-fails when remote Peer is offline before wake without falling back locally or to another host", async () => {
    const h = await createHarness();
    const { room } = await h.host.create({
      title: "Offline Failure Room",
      defaultCwd: "/local",
      members: [
        { kind: "harness", harnessId: harnessIdSchema.parse("codex"), displayName: "Local" },
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("claude"),
          displayName: "Remote A",
        },
        {
          kind: "harness",
          hostId: PEER_B,
          harnessId: harnessIdSchema.parse("opencode"),
          displayName: "Remote B",
        },
      ],
    });
    const remoteA = room.members[1]!;

    // Peer A goes offline BEFORE user sends message.
    h.peerA.online = false;

    await h.host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Remote A", remoteA.memberId)} please review`,
    });

    await waitFor(async () =>
      (await h.messagesOf(room.roomId)).some(
        (m) => m.senderType === "system" && /offline|deliver/i.test(m.content),
      ),
    );

    // Neither Local nor Peer B was touched!
    expect(h.localTurns).toHaveLength(0);
    expect(h.peerB.startTurnCalls).toHaveLength(0);
    expect(h.peerA.startTurnCalls).toHaveLength(0);
    // Attempting to add a new member on offline Peer A must fail loudly without falling back locally.
    const localCreateCountBefore = h.localCreateCalls.length;
    await expect(
      h.host.addMember({
        roomId: room.roomId,
        member: {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("claude"),
          displayName: "Offline New",
        },
      }),
    ).rejects.toThrow(/offline/i);
    expect(h.localCreateCalls).toHaveLength(localCreateCountBefore);
  });

  it("recovers from unknown-outcome startTurn error by clientUserMessageId without duplicate execution", async () => {
    const h = await createHarness();
    const { room } = await h.host.create({
      title: "Idempotent Recovery Room",
      defaultCwd: "/local",
      members: [
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("antigravity"),
          displayName: "Antigravity A",
        },
      ],
    });
    const remoteMember = room.members[0]!;
    h.peerA.failStartTurnOnceWithUnknownOutcome = true;

    await h.host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Antigravity A", remoteMember.memberId)} deploy`,
    });

    await waitFor(() => h.peerA.startTurnCalls.length === 1);
    const turnId = h.peerA.threads.get(remoteMember.threadId)!.activeTurnId!;
    h.completeRemoteTurn(h.peerA, remoteMember.threadId, turnId, "Deployed once cleanly.");

    await waitFor(async () =>
      (await h.messagesOf(room.roomId)).some((m) => m.content === "Deployed once cleanly."),
    );
    // Exactly one remote startTurn execution — zero duplicate run!
    expect(h.peerA.startTurnCalls).toHaveLength(1);
  });

  it("delivers unread messages omitted from a remote wake as a file on the member's machine", async () => {
    const h = await createHarness();
    const { room } = await h.host.create({
      title: "Long Backlog Room",
      defaultCwd: "/local",
      members: [
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("claude"),
          displayName: "Remote A",
        },
        { kind: "harness", harnessId: harnessIdSchema.parse("codex"), displayName: "Local" },
      ],
    });
    const [remote, local] = room.members;
    const wake = `${formatGroupMemberMentionLink("Remote A", remote!.memberId)} go`;
    const filler = "f".repeat(1_500);
    const backlog = async (label: string) => {
      const seqs: number[] = [];
      for (let index = 0; index < 20; index++) {
        const { message } = await h.host.post({
          roomId: room.roomId,
          content: `${label}-${String(index)}. ${filler}`,
        });
        seqs.push(message.seq);
      }
      await h.host.post({ roomId: room.roomId, content: wake });
      return seqs;
    };
    const finishTurn = async (reply: string) => {
      const { activeTurnId } = h.peerA.threads.get(remote!.threadId)!;
      h.completeRemoteTurn(h.peerA, remote!.threadId, activeTurnId!, reply);
      await waitFor(async () =>
        (await h.messagesOf(room.roomId)).some((message) => message.content === reply),
      );
    };

    await h.host.post({
      roomId: room.roomId,
      content: "whisper for the local member",
      targetMemberIds: [local!.memberId],
      private: true,
    });
    const seqs = await backlog("first");
    await waitFor(() => h.peerA.startTurnCalls.length === 1);
    const first = h.peerA.startTurnCalls[0]!.prompt;
    const [firstPath, firstFile] = [...h.peerA.unreadFiles!][0] ?? ["", ""];
    for (let index = 0; index < 20; index++) {
      expect(first.includes(`first-${String(index)}.`)).not.toBe(
        firstFile.includes(`first-${String(index)}.`),
      );
    }
    expect(`${first}${firstFile}`).not.toContain("whisper for the local member");
    expect(first).toContain(firstPath);
    expect(first).toContain(`Earlier messages (seq ${String(seqs[0])}..`);
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
    await finishTurn("first done");

    // The next range starts after the delivered cursor, and a peer without the capability still wakes.
    h.peerA.unreadFiles = undefined;
    const nextSeqs = await backlog("second");
    await waitFor(() => h.peerA.startTurnCalls.length === 2);
    const second = h.peerA.startTurnCalls[1]!.prompt;
    expect(second).toContain(`Earlier messages (seq ${String(nextSeqs[0])}..`);
    expect(second).toContain("could not be delivered");
    expect(second).not.toContain("/peer/files/");
  });

  it("sends a lightweight-mode remote member only the omitted messages routed to it", async () => {
    const h = await createHarness();
    const { room } = await h.host.create({
      title: "Lightweight Backlog Room",
      defaultCwd: "/local",
      members: [
        { kind: "harness", harnessId: harnessIdSchema.parse("codex"), displayName: "Lead" },
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("claude"),
          displayName: "Remote A",
        },
      ],
      leaderMemberIndex: 0,
      lightweightMode: true,
    });
    const [lead, remote] = room.members;
    const post = (content: string, targetMemberId: string) =>
      h.host.post({ roomId: room.roomId, content, targetMemberIds: [targetMemberId] });

    await post("start", remote!.memberId);
    await waitFor(() => h.peerA.startTurnCalls.length === 1);
    // These queue behind the running Turn and arrive as one batch.
    for (let index = 0; index < 12; index++) {
      await post(`routed-${String(index)}. ${"f".repeat(2_000)}`, remote!.memberId);
      await post(`leader-only-${String(index)}. ${"f".repeat(2_000)}`, lead!.memberId);
    }
    const { activeTurnId } = h.peerA.threads.get(remote!.threadId)!;
    h.completeRemoteTurn(h.peerA, remote!.threadId, activeTurnId!, "started");
    await waitFor(() => h.peerA.startTurnCalls.length === 2);

    const { prompt } = h.peerA.startTurnCalls[1]!;
    expect(h.peerA.unreadFiles!.size).toBe(1);
    const [file] = [...h.peerA.unreadFiles!.values()];
    expect(file).toContain("routed-0.");
    expect(prompt).toContain("routed-11.");
    expect(`${prompt}${file!}`).not.toContain("leader-only-");
  });

  it("keeps remote member flight alive while waiting for approval/user question and completes once unblocked", async () => {
    const h = await createHarness();
    const { room } = await h.host.create({
      title: "Approval Room",
      defaultCwd: "/local",
      members: [
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("claude"),
          displayName: "Remote Claude",
        },
      ],
    });
    const remoteMember = room.members[0]!;
    const remoteThreadKey = groupMemberThreadKey(PEER_A, remoteMember.threadId);

    h.peerA.onStartTurn = (_peer, thread) => {
      thread.blocked = true;
    };

    await h.host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Remote Claude", remoteMember.memberId)} run migrations`,
    });

    await waitFor(() => h.peerA.startTurnCalls.length === 1);
    const turnId = h.peerA.threads.get(remoteMember.threadId)!.activeTurnId!;
    await waitFor(() => h.coordinator.isBlocked(remoteThreadKey));
    expect(h.coordinator.isBlocked(remoteThreadKey)).toBe(true);

    // User approves directly -> remote peer unblocks and completes turn.
    h.completeRemoteTurn(
      h.peerA,
      remoteMember.threadId,
      turnId,
      "Migrations applied after approval.",
    );
    await waitFor(async () =>
      (await h.messagesOf(room.roomId)).some(
        (m) => m.content === "Migrations applied after approval.",
      ),
    );
    expect(h.coordinator.isBlocked(remoteThreadKey)).toBe(false);
  });

  it("preserves remote native Threads on member removal and room deletion, and loads legacy rooms without hostId/cwd", async () => {
    const h = await createHarness();
    const { room } = await h.host.create({
      title: "Lifecycle Safety Room",
      defaultCwd: "/local",
      members: [
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("claude"),
          displayName: "Remote Claude",
        },
        {
          kind: "harness",
          hostId: PEER_B,
          harnessId: harnessIdSchema.parse("opencode"),
          displayName: "Remote OpenCode",
        },
      ],
    });
    const threadA = room.members[0]!.threadId;
    const threadB = room.members[1]!.threadId;

    // Delete entire room -> remote native threads remain completely intact.
    await h.host.delete({ roomId: room.roomId });
    expect(h.peerA.threads.get(threadA)?.deleted).toBe(false);
    expect(h.peerB.threads.get(threadB)?.deleted).toBe(false);
    expect((await h.host.list()).rooms.find((r) => r.roomId === room.roomId)).toBeUndefined();

    // Persist a legacy room JSON without `hostId` / `cwd` fields and verify read/wake compatibility.
    const legacyThreadId = hostThreadIdSchema.parse("legacy-local-thread");
    h.localThreads.set(legacyThreadId, {
      harnessId: harnessIdSchema.parse("codex"),
      cwd: "/legacy",
      activeTurnId: null,
    });
    const legacyRoom: GroupRoom = {
      roomId: "11111111-1111-4111-8111-111111111119",
      title: "Legacy Local Room",
      defaultCwd: "/legacy",
      unmentionedPolicy: "all",
      allowAgentMentions: true,
      maxAgentHops: 5,
      lastSeq: 0,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      members: [
        {
          memberId: "22222222-2222-4222-8222-222222222229",
          threadId: legacyThreadId,
          handle: "legacy",
          displayName: "Legacy Codex",
          harnessId: harnessIdSchema.parse("codex"),
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    await h.store.saveGroupRoom(legacyRoom);

    const loaded = (await h.host.get({ roomId: legacyRoom.roomId })).room;
    expect(loaded.title).toBe("Legacy Local Room");
    expect(loaded.members[0]?.hostId).toBeUndefined();
    await h.host.post({ roomId: legacyRoom.roomId, content: "hello legacy" });
    await waitFor(() => h.localTurns.some((t) => t.threadId === legacyThreadId));
    const lt = h.localTurns.find((t) => t.threadId === legacyThreadId)!;
    h.completeLocalTurn(legacyThreadId, lt.turnId, "Legacy still works!");
    await waitFor(async () =>
      (await h.messagesOf(legacyRoom.roomId)).some((m) => m.content === "Legacy still works!"),
    );
  });

  it("releases remote flights cleanly on room stop and preserves remote flights when local backend recycles", async () => {
    const h = await createHarness();
    const { room } = await h.host.create({
      title: "Stop & Local Recycle Guard",
      defaultCwd: "/local",
      members: [
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("antigravity"),
          cwd: "/srv/studio/repo",
          displayName: "Studio Agent",
        },
      ],
    });
    const studioMember = room.members[0]!;

    // 1. Start a remote turn, then stop the room mid-flight -> remote flight must be released, not wedged!
    await h.host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Studio Agent", studioMember.memberId)} first run`,
    });
    await waitFor(() => h.peerA.startTurnCalls.length === 1);
    const firstTurnId = h.peerA.threads.get(studioMember.threadId)!.activeTurnId!;

    await h.host.stop({ roomId: room.roomId });
    // Simulate remote side finishing the cancelled turn so remote thread becomes idle.
    h.completeRemoteTurn(h.peerA, studioMember.threadId, firstTurnId, "Stopped turn");

    // Next human @mention MUST wake Studio Agent cleanly (proving #flights was NOT left wedged).
    await h.host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Studio Agent", studioMember.memberId)} second run`,
    });
    await waitFor(() => h.peerA.startTurnCalls.length === 2);
    const secondTurnId = h.peerA.threads.get(studioMember.threadId)!.activeTurnId!;

    // 2. Simulate local Codex backend stop predicate (`!id.includes("\0")`):
    //    must NOT wipe the active remote flight, so its completion still posts!
    h.host.releaseFlights((threadId) => !threadId.includes("\0"));
    h.completeRemoteTurn(h.peerA, studioMember.threadId, secondTurnId, "Survived local recycle!");

    await waitFor(async () =>
      (await h.messagesOf(room.roomId)).some((m) => m.content === "Survived local recycle!"),
    );
  });

  it("isolates #releaseRemoteFlight by roomId so muting/removing a shared remote thread in Room B never cancels Room A's active monitor", async () => {
    const h = await createHarness();
    const sharedRemoteThread = hostThreadIdSchema.parse("shared-multi-room-thread");
    h.peerA.threads.set(sharedRemoteThread, {
      threadId: sharedRemoteThread,
      harnessId: "antigravity",
      cwd: "/srv/studio/shared",
      busy: false,
      blocked: false,
      activeTurnId: null,
      turns: [],
    });

    const { room: roomA } = await h.host.create({
      title: "Room A",
      defaultCwd: "/local",
      members: [
        {
          kind: "existing",
          hostId: PEER_A,
          threadId: sharedRemoteThread,
          displayName: "Shared A",
        },
      ],
    });
    const { room: roomB } = await h.host.create({
      title: "Room B",
      defaultCwd: "/local",
      members: [
        {
          kind: "existing",
          hostId: PEER_A,
          threadId: sharedRemoteThread,
          displayName: "Shared B",
        },
      ],
    });
    const memberA = roomA.members[0]!;
    const memberB = roomB.members[0]!;

    // Start an active turn on the shared remote thread from Room A
    await h.host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Shared A", memberA.memberId)} finish Room A task`,
    });
    await waitFor(() => h.peerA.startTurnCalls.length === 1);
    const turnIdA = h.peerA.threads.get(sharedRemoteThread)!.activeTurnId!;

    // Mute AND remove the same remote thread in Room B while Room A's flight is active!
    await h.host.updateMember({
      roomId: roomB.roomId,
      memberId: memberB.memberId,
      status: "muted",
    });
    await h.host.removeMember({ roomId: roomB.roomId, memberId: memberB.memberId });

    // Complete Room A's turn -> Room A's monitor MUST still be alive and deliver the reply!
    h.completeRemoteTurn(h.peerA, sharedRemoteThread, turnIdA, "Room A completed safely!");
    await waitFor(async () =>
      (await h.messagesOf(roomA.roomId)).some((m) => m.content === "Room A completed safely!"),
    );

    // Next message in Room A MUST also wake cleanly (no stuck zombie flight!)
    await h.host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Shared A", memberA.memberId)} follow-up in Room A`,
    });
    await waitFor(() => h.peerA.startTurnCalls.length === 2);
  });

  it("rechecks a group steer after discovering and probing the remote bridges", async () => {
    const { createRemoteGroupMemberBridge } = await import("../src/group-remote-members.js");
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const root = mkdtempSync(path.join(tmpdir(), "cx-steer-probe-"));
    const dir = path.join(root, "peer-delegation-bridges");
    try {
      mkdirSync(dir);
      for (const port of [4400, 4401])
        writeFileSync(
          path.join(dir, "bridge-" + port + ".json"),
          JSON.stringify({
            version: 1,
            instanceId: "probe-" + port,
            pid: process.pid,
            endpoint: "http://127.0.0.1:" + port,
            token: "a".repeat(64),
            startedAt: Date.now(),
          }),
          { mode: 0o600 },
        );
      let paused = false;
      const sent: string[] = [];
      const bridge = createRemoteGroupMemberBridge(
        { CODEXHOST_DATA_DIR: root },
        {
          fetchImpl: async (_url, options) => {
            const { operation } = JSON.parse(String(options?.body));
            if (operation === "hostStatus") paused = true;
            else sent.push(operation);
            return Response.json({ ok: true, value: { hostId: PEER_A, online: true } });
          },
        },
      );
      await expect(
        bridge.call(
          { operation: "steerTurn", hostId: PEER_A, input: { context: "correction" } },
          {
            beforeSend: () => {
              if (paused) throw new Error("paused while probing");
            },
          },
        ),
      ).rejects.toThrow("paused while probing");
      expect(sent).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("classifies ECONNREFUSED as notStarted while routing post-send ECONNRESET into bounded clientUserMessageId recovery without duplicate execution", async () => {
    const { createRemoteGroupMemberBridge } = await import("../src/group-remote-members.ts");
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const pathMod = await import("node:path");
    const tmpDir = mkdtempSync(pathMod.join(tmpdir(), "codexhost-bridge-err-"));
    try {
      const bridgeDir = pathMod.join(tmpDir, "peer-delegation-bridges");
      mkdirSync(bridgeDir, { recursive: true });
      writeFileSync(
        pathMod.join(bridgeDir, "bridge-test.json"),
        JSON.stringify({
          version: 1,
          instanceId: "test-bridge-instance",
          pid: process.pid,
          endpoint: "http://127.0.0.1:4400",
          token: "a".repeat(64),
          startedAt: Date.now(),
        }),
        { mode: 0o600 },
      );
      const env: NodeJS.ProcessEnv = { CODEXHOST_DATA_DIR: tmpDir };

      // 1. Pre-connect ECONNREFUSED -> must set notStarted: true
      const refusedBridge = createRemoteGroupMemberBridge(env, {
        fetchImpl: async () => {
          const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4400"), {
            code: "ECONNREFUSED",
          });
          throw Object.assign(new TypeError("fetch failed"), { cause });
        },
      });
      await expect(
        refusedBridge.call({ hostId: PEER_A, operation: "startTurn", input: {} }),
      ).rejects.toMatchObject({
        code: "RUNTIME_UNREACHABLE",
        details: { notStarted: true },
      });

      // 2. Post-send ECONNRESET -> must NOT set notStarted, allowing bounded idempotent recovery!
      const resetBridge = createRemoteGroupMemberBridge(env, {
        fetchImpl: async () => {
          const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
          throw Object.assign(new TypeError("fetch failed"), { cause });
        },
      });
      try {
        await resetBridge.call({ hostId: PEER_A, operation: "startTurn", input: {} });
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(DelegationControlError);
        const dErr = err as DelegationControlError;
        expect(dErr.code).toBe("RUNTIME_UNREACHABLE");
        expect(dErr.details?.notStarted).toBeUndefined();
      }

      // 3. Coordinator bounded recovery window: startTurn throws outcome-unknown ECONNRESET,
      //    first readTurnState hasn't materialized yet, second readTurnState finds the Turn!
      let readAttempts = 0;
      let startCalls = 0;
      const completed: Array<{ threadKey: string; turnId: string; text?: string }> = [];
      const coordinator = new RemoteGroupMemberCoordinator({
        bridge: {
          async call({ operation, input }) {
            if (operation === "startTurn") {
              startCalls++;
              throw new DelegationControlError(
                "RUNTIME_UNREACHABLE",
                "Remote peer bridge connection dropped before confirming the response.",
              );
            }
            if (operation === "readTurnState") {
              if (!input.clientUserMessageId && !input.turnId) {
                return { online: true, busy: false, activeTurnId: null, blocked: false };
              }
              readAttempts++;
              if (readAttempts === 1) {
                // First immediate probe: Peer is still committing the turn!
                return { online: true, busy: false, activeTurnId: null, blocked: false };
              }
              return {
                online: true,
                busy: false,
                activeTurnId: null,
                blocked: false,
                turn: {
                  id: "turn-recovered-delayed",
                  status: "completed",
                  finalResult: { text: "Recovered after post-send drop!" },
                },
              };
            }
            return {};
          },
        },
        callbacks: {
          onTurnCompleted: (threadKey, turnId, finalResult) => {
            completed.push({ threadKey, turnId, text: finalResult?.text });
          },
          onThreadIdle: () => {},
          onThreadCompacted: () => {},
          onThreadDeleted: () => {},
          diagnose: () => {},
        },
        pollDelaysMs: [10, 20],
        recoveryDelaysMs: [0, 15, 30],
      });
      try {
        const turnId = await coordinator.startTurn({
          hostId: PEER_A,
          threadId: hostThreadIdSchema.parse("remote-t-drop"),
          roomId: "room-drop",
          memberId: "m-drop",
          context: "hello",
          claimWake: () => true,
        });
        expect(turnId).toBe("turn-recovered-delayed");
        expect(startCalls).toBe(1);
        expect(readAttempts).toBeGreaterThanOrEqual(2);
        await waitFor(() => completed.length === 1);
        expect(completed[0]!.text).toBe("Recovered after post-send drop!");
      } finally {
        coordinator.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("preserves original Harness during remote resetMember when the Role is deleted or drifted to another Harness", async () => {
    const h = await createHarness();
    h.peerA.roles.set("drift-role", {
      slug: "drift-role",
      name: "Drift Role",
      description: "Starts on antigravity",
      avatar: "builtin:pm-otter",
      accentColor: "aqua",
      harnessId: harnessIdSchema.parse("antigravity"),
      instructions: "Be helpful",
      createdAt: "2026-04-01T00:00:00.000Z",
      updatedAt: "2026-04-01T00:00:00.000Z",
    });

    const { room } = await h.host.create({
      title: "Remote Reset Role Guard",
      defaultCwd: "/local",
      members: [
        {
          kind: "role",
          hostId: PEER_A,
          roleSlug: "drift-role",
          cwd: "/srv/studio/repo",
          displayName: "Drifter",
        },
      ],
    });
    const member = room.members[0]!;
    expect(member.harnessId).toBe("antigravity");

    // 1. Drift the remote Role to a different Harness -> reset must keep original `antigravity`!
    h.peerA.roles.set("drift-role", {
      ...h.peerA.roles.get("drift-role")!,
      harnessId: harnessIdSchema.parse("opencode"),
    });
    const reset1 = await h.host.resetMember({ roomId: room.roomId, memberId: member.memberId });
    expect(reset1.member.harnessId).toBe("antigravity");
    expect(reset1.member.threadId).not.toBe(member.threadId);
    expect(h.peerA.threads.get(reset1.member.threadId)?.harnessId).toBe("antigravity");
    // Remote seats keep their remote workspace instead of adopting the coordinator-local defaultCwd.
    expect(h.peerA.threads.get(reset1.member.threadId)?.cwd).toBe("/srv/studio/repo");

    // 2. Delete the remote Role completely -> reset must still succeed on original `antigravity`!
    h.peerA.roles.delete("drift-role");
    const reset2 = await h.host.resetMember({ roomId: room.roomId, memberId: member.memberId });
    expect(reset2.member.harnessId).toBe("antigravity");
    expect(reset2.member.threadId).not.toBe(reset1.member.threadId);
    expect(h.peerA.threads.get(reset2.member.threadId)?.harnessId).toBe("antigravity");
    expect(h.peerA.threads.get(reset2.member.threadId)?.cwd).toBe("/srv/studio/repo");
  });

  it("discards stale in-flight poll results after a flight is cancelled and member is re-bound (#06)", async () => {
    let resolveStalePoll: ((value: unknown) => void) | undefined;
    let pollCount = 0;
    const threadId = hostThreadIdSchema.parse("thr-rebind-race");
    const threadKey = groupMemberThreadKey(PEER_A, threadId);

    const coordinator = new RemoteGroupMemberCoordinator({
      bridge: {
        call: async ({ operation }) => {
          if (operation === "readTurnState") {
            pollCount += 1;
            if (pollCount === 1) {
              // Preflight idle
              return { online: true, busy: false, activeTurnId: null, blocked: false };
            }
            // In-flight flight poll held open until after untrack + re-track
            return new Promise((resolve) => {
              resolveStalePoll = resolve;
            });
          }
          if (operation === "startTurn") {
            return { turnId: "turn-old-1" };
          }
          throw new Error(`unexpected ${operation}`);
        },
      },
      callbacks: {
        onTurnCompleted: () => {},
        onThreadIdle: () => {},
        onThreadCompacted: () => {},
        onThreadDeleted: () => {},
        diagnose: () => {},
      },
      pollDelaysMs: [5],
    });
    try {
      await coordinator.startTurn({
        hostId: PEER_A,
        threadId,
        roomId: "room-race",
        memberId: "m-race",
        context: "hello",
        claimWake: () => true,
      });
      await waitFor(() => resolveStalePoll !== undefined);

      // Simulate removing the member (untracking) and re-adding the same remote Thread
      coordinator.untrackMember(threadKey);
      coordinator.trackMember(PEER_A, threadId);

      // Late poll response arrives reporting busy=true and online=false from the cancelled flight
      resolveStalePoll!({ online: false, busy: true, activeTurnId: "turn-old-1", blocked: true });
      await new Promise((r) => setTimeout(r, 20));

      // Must NOT poison the newly registered member's busy/blocked/online state!
      expect(coordinator.activeTurn(threadKey)).toBeUndefined();
      expect(coordinator.isBlocked(threadKey)).toBe(false);
      expect(coordinator.isPeerKnownOffline(PEER_A)).toBe(false);
    } finally {
      coordinator.close();
    }
  });

  it("resyncs blocked members without flights on both online and host-wide reconnect nudges (#07)", async () => {
    const threadA = hostThreadIdSchema.parse("thr-blocked-cleared");
    const threadB = hostThreadIdSchema.parse("thr-still-blocked");
    const keyA = groupMemberThreadKey(PEER_A, threadA);
    const keyB = groupMemberThreadKey(PEER_A, threadB);
    const idleKeys: string[] = [];
    let threadABlocked = true;
    let threadBBlocked = true;

    const coordinator = new RemoteGroupMemberCoordinator({
      bridge: {
        call: async ({ operation, input }) => {
          if (operation === "readTurnState") {
            const isA = input.threadId === threadA;
            return {
              online: true,
              busy: false,
              activeTurnId: null,
              blocked: isA ? threadABlocked : threadBBlocked,
            };
          }
          throw new Error(`unexpected ${operation}`);
        },
      },
      callbacks: {
        onTurnCompleted: () => {},
        onThreadIdle: (k) => idleKeys.push(k),
        onThreadCompacted: () => {},
        onThreadDeleted: () => {},
        diagnose: () => {},
      },
    });
    try {
      coordinator.trackMember(PEER_A, threadA);
      coordinator.trackMember(PEER_A, threadB);
      await coordinator.readTurnState({ hostId: PEER_A, threadId: threadA });
      await coordinator.readTurnState({ hostId: PEER_A, threadId: threadB });
      expect(coordinator.isBlocked(keyA)).toBe(true);
      expect(coordinator.isBlocked(keyB)).toBe(true);

      // Disconnect, resolve A's approval while offline, keep B pending approval
      coordinator.observeRemotePeerEvent({ hostId: PEER_A, event: "offline" });
      threadABlocked = false;

      // Host-wide nudge without explicit event (same code path as reconnect)
      coordinator.observeRemotePeerEvent({ hostId: PEER_A });
      await waitFor(() => idleKeys.includes(keyA));
      await new Promise((r) => setTimeout(r, 20));

      expect(coordinator.isBlocked(keyA)).toBe(false);
      expect(coordinator.isBlocked(keyB)).toBe(true);
      expect(idleKeys).toEqual([keyA]);

      // Now resolve B offline and send explicit online event
      threadBBlocked = false;
      coordinator.observeRemotePeerEvent({ hostId: PEER_A, event: "online" });
      await waitFor(() => idleKeys.includes(keyB));
      expect(coordinator.isBlocked(keyB)).toBe(false);
    } finally {
      coordinator.close();
    }
  });

  it("rejects mismatched Role/Harness in createMemberThread and rejects drifted Harness in create/addMember (#08)", async () => {
    const h = await createHarness();
    // 1. createMemberThread on target Host rejects mismatched (roleSlug, harnessId) before creating a Thread
    const localRole: AgentRole = {
      slug: "architect",
      name: "Architect",
      description: "Uses opencode",
      avatar: "builtin:pm-otter",
      accentColor: "aqua",
      harnessId: harnessIdSchema.parse("opencode"),
      instructions: "Design systems",
      createdAt: "2026-04-01T00:00:00.000Z",
      updatedAt: "2026-04-01T00:00:00.000Z",
    };
    const tmpDir = mkdtempSync(path.join(tmpdir(), "codexhost-role-guard-"));
    const store = new MappingStore({ directory: tmpDir });
    await store.initialize();
    let createCalls = 0;
    const hostWithRole = new GroupRoomHost({
      store,
      getRole: async (slug) => (slug === "architect" ? localRole : null),
      getThread: async () => null,
      createThread: async () => {
        createCalls += 1;
        return { threadId: hostThreadIdSchema.parse("local-created") };
      },
      startTurn: async () => "t-1",
      activeTurn: () => undefined,
      changed: () => {},
      diagnose: () => {},
    });
    try {
      await expect(
        hostWithRole.createMemberThread({
          roleSlug: "architect",
          harnessId: harnessIdSchema.parse("antigravity"),
          cwd: "/local",
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(createCalls).toBe(0);
    } finally {
      hostWithRole.close();
      await store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // 2. create() and addMember() reject when remote creation returns a mismatched Harness
    h.peerA.roles.set("drifting", {
      slug: "drifting",
      name: "Drifting Role",
      description: "Starts on antigravity",
      avatar: "builtin:pm-otter",
      accentColor: "aqua",
      harnessId: harnessIdSchema.parse("antigravity"),
      instructions: "Help",
      createdAt: "2026-04-01T00:00:00.000Z",
      updatedAt: "2026-04-01T00:00:00.000Z",
    });
    const originalCreate = h.coordinator.createThread.bind(h.coordinator);
    let forceDrift = true;
    h.coordinator.createThread = async (req) => {
      const res = await originalCreate(req);
      if (forceDrift) {
        return { ...res, harnessId: harnessIdSchema.parse("opencode") };
      }
      return res;
    };

    await expect(
      h.host.create({
        title: "Create Drift Rejection",
        defaultCwd: "/local",
        members: [{ kind: "role", hostId: PEER_A, roleSlug: "drifting", cwd: "/srv/a" }],
      }),
    ).rejects.toMatchObject({ code: "DELEGATION_FAILED" });

    forceDrift = false;
    const { room } = await h.host.create({
      title: "AddMember Drift Rejection",
      defaultCwd: "/local",
      members: [{ kind: "harness", harnessId: harnessIdSchema.parse("codex") }],
    });
    forceDrift = true;
    await expect(
      h.host.addMember({
        roomId: room.roomId,
        member: { kind: "role", hostId: PEER_A, roleSlug: "drifting", cwd: "/srv/a" },
      }),
    ).rejects.toMatchObject({ code: "DELEGATION_FAILED" });
  });

  it("clears previous Host cwd on cross-host rebind when target Thread omits cwd (#09)", async () => {
    const h = await createHarness();
    const peerBThreadId = hostThreadIdSchema.parse("peer-b-no-cwd");
    h.peerB.threads.set(peerBThreadId, {
      threadId: peerBThreadId,
      harnessId: harnessIdSchema.parse("opencode"),
      title: "Peer B Thread Without CWD",
      deleted: false,
      busy: false,
      blocked: false,
      activeTurnId: null,
      turns: [],
    });

    const { room } = await h.host.create({
      title: "Cross-Host Rebind CWD Clear",
      defaultCwd: "/local",
      members: [
        {
          kind: "harness",
          hostId: PEER_A,
          harnessId: harnessIdSchema.parse("antigravity"),
          cwd: "/srv/peer-a/repo",
          displayName: "Worker",
        },
      ],
    });
    const member = room.members[0]!;
    expect(member.cwd).toBe("/srv/peer-a/repo");

    const rebound = await h.host.rebindMember({
      roomId: room.roomId,
      memberId: member.memberId,
      hostId: PEER_B,
      threadId: peerBThreadId,
    });
    expect(rebound.member.hostId).toBe(PEER_B);
    expect(rebound.member.cwd).toBeUndefined();
  });

  const imageBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const generatedImages = Array.from({ length: 12 }, (_, n) =>
    Buffer.concat([imageBytes, Buffer.from([n])]).toString("base64"),
  );
  const candidates = [Buffer.from("not an image").toString("base64"), ...generatedImages];

  it("counts only stored raster images towards the group attachment limit", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "group-images-"));
    try {
      const attachments = await storeGroupGeneratedImages(dir, candidates);
      expect(attachments).toHaveLength(12);
      expect(new Set(attachments.map((a) => a.attachmentId)).size).toBe(12);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps monitoring an accepted attachment Turn without turnId across a brief disconnect (#16)", async () => {
    const threadId = hostThreadIdSchema.parse("thr-att-accepted");
    let readCalls = 0;
    let capturedClientId: string | undefined;
    const completed: Array<{ turnId: string; text?: string; generatedImages?: readonly string[] }> =
      [];

    const coordinator = new RemoteGroupMemberCoordinator({
      bridge: {
        call: async ({ operation, input }) => {
          if (operation === "startTurn") {
            capturedClientId = String(input.clientUserMessageId);
            // Legacy Peer confirmed acceptance without returning a Turn ID
            return { accepted: true };
          }
          if (operation === "readTurnState") {
            readCalls += 1;
            if (readCalls === 1) {
              return { online: true, busy: false, activeTurnId: null, blocked: false };
            }
            if (readCalls <= 3) {
              // Peer briefly offline during initial recovery probe
              return { online: false, busy: false, activeTurnId: null, blocked: false };
            }
            expect(input.clientUserMessageId).toBe(capturedClientId);
            return {
              online: true,
              busy: false,
              activeTurnId: null,
              blocked: false,
              turn: {
                id: "real-remote-turn-99",
                status: "completed",
                finalResult: {
                  text: "Analyzed the attached screenshot.",
                  generatedImages: candidates,
                },
              },
            };
          }
          throw new Error(`unexpected ${operation}`);
        },
      },
      callbacks: {
        onTurnCompleted: (_key, turnId, finalResult) => {
          completed.push({ turnId, ...finalResult });
        },
        onThreadIdle: () => {},
        onThreadCompacted: () => {},
        onThreadDeleted: () => {},
        diagnose: () => {},
      },
      recoveryDelaysMs: [0],
      pollDelaysMs: [5],
    });
    try {
      const returnedTurnId = await coordinator.startTurn({
        hostId: PEER_A,
        threadId,
        roomId: "room-att",
        memberId: "m-att",
        context: "Look at image",
        claimWake: () => true,
        imagePaths: ["/tmp/fake.png"],
      });
      expect(returnedTurnId).toBe(`pending:${capturedClientId}`);
      await waitFor(() => completed.length === 1);
      expect(completed[0]).toEqual({
        turnId: returnedTurnId,
        text: "Analyzed the attached screenshot.",
        generatedImages,
      });
    } finally {
      coordinator.close();
    }
  });

  it("publishes thread/compacted from NativeClientChannel when Codex emits item/completed contextCompaction (#17)", () => {
    const published: Array<{ threadId: string; method: string }> = [];
    const channel = new NativeClientChannel({
      events: {
        changed: (threadId, method) => {
          published.push({ threadId, method });
        },
        relatedThreadsChanged: () => {},
        itemDelta: () => {},
        interaction: () => {},
        clearInteraction: () => {},
        interactionError: () => {},
        epoch: () => "epoch-1",
      } as never,
      requestOfficial: async () => ({}),
      respondOfficial: () => {},
      diagnose: () => {},
    } as never);

    channel.observeMessage({
      method: "item/completed",
      params: {
        threadId: "codex-thr-1",
        item: { id: "cmp-1", type: "contextCompaction" },
      },
    });

    expect(published).toContainEqual({
      threadId: "codex-thr-1",
      method: "thread/compacted",
    });
  });

  it("clears stale Role metadata on cross-host rebind when target Thread has no Role", async () => {
    const h = await createHarness();
    h.peerA.roles.set("reviewer", {
      slug: "reviewer",
      name: "Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "amber",
      harnessId: harnessIdSchema.parse("claude"),
      description: "Code reviewer",
      instructions: "Review carefully",
      builtin: false,
      createdAt: "2026-04-01T00:00:00.000Z",
      updatedAt: "2026-04-01T00:00:00.000Z",
    });
    const { room } = await h.host.create({
      title: "Cross-Host Rebind Role Room",
      defaultCwd: "/local",
      members: [{ kind: "role", hostId: PEER_A, roleSlug: "reviewer", displayName: "Reviewer" }],
    });
    const member = room.members[0]!;
    expect(member.hostId).toBe(PEER_A);
    expect(member.roleSlug).toBe("reviewer");
    expect(member.roleSnapshot?.slug).toBe("reviewer");

    const plainLocalThreadId = hostThreadIdSchema.parse("local-plain-thr");
    h.localThreads.set(plainLocalThreadId, {
      harnessId: harnessIdSchema.parse("codex"),
      cwd: "/local/repo",
      activeTurnId: null,
    });

    const rebound = await h.host.rebindMember({
      roomId: room.roomId,
      memberId: member.memberId,
      threadId: plainLocalThreadId,
    });
    const updated = rebound.room.members.find((m) => m.memberId === member.memberId)!;
    expect(updated.hostId).toBeUndefined();
    expect(updated.threadId).toBe(plainLocalThreadId);
    expect(updated.roleSlug).toBeUndefined();
    expect(updated.roleSnapshot).toBeUndefined();
  });

  it("prevents inspectThread from poisoning busy state and ignores stale out-of-order resync reads", async () => {
    const threadId = hostThreadIdSchema.parse("thr-order");
    const threadKey = groupMemberThreadKey(PEER_A, threadId);
    let resolveFirstResync: ((v: unknown) => void) | undefined;
    let resyncCount = 0;
    let idleCount = 0;

    const coordinator = new RemoteGroupMemberCoordinator({
      bridge: {
        call: async ({ operation }) => {
          if (operation === "inspectMemberConfig") {
            return {
              harnessId: "codex",
              running: true,
              editable: true,
              permissionModes: [],
            };
          }
          if (operation === "readTurnState") {
            resyncCount += 1;
            if (resyncCount === 1) {
              return new Promise((resolve) => {
                resolveFirstResync = resolve;
              });
            }
            return { online: true, busy: false, activeTurnId: null, blocked: false };
          }
          throw new Error(`unexpected ${operation}`);
        },
      },
      callbacks: {
        onTurnCompleted: () => {},
        onThreadIdle: () => {
          idleCount += 1;
        },
        onThreadCompacted: () => {},
        onThreadDeleted: () => {},
      },
      diagnose: () => {},
    });
    try {
      // 1. inspectThread returning running: true must NOT poison local activeTurn without recovery
      await coordinator.inspectThread({
        memberId: "11111111-1111-4111-8111-111111111111",
        threadId,
        hostId: PEER_A,
        handle: "remote",
        displayName: "Remote",
        harnessId: harnessIdSchema.parse("codex"),
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-04-01T00:00:00.000Z",
      });
      expect(coordinator.activeTurn(threadKey) ?? null).toBeNull();

      // 2. Two overlapping watch nudges: 1st read hangs (stale busy), 2nd finishes idle first.
      coordinator.trackMember(PEER_A, threadId);
      coordinator.observeRemotePeerEvent({ hostId: PEER_A, kind: "changed", threadId });
      await waitFor(() => resolveFirstResync !== undefined);
      coordinator.observeRemotePeerEvent({ hostId: PEER_A, kind: "changed", threadId });
      await waitFor(() => resyncCount === 2);

      // Now let the older 1st read resolve with stale busy=true -> must be ignored!
      resolveFirstResync!({
        online: true,
        busy: true,
        activeTurnId: "stale-turn-1",
        blocked: false,
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(coordinator.activeTurn(threadKey) ?? null).toBeNull();
      expect(idleCount).toBe(1);
    } finally {
      coordinator.close();
    }
  });
});
