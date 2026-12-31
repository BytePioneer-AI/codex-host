import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { MappingStore } from "@codexhost/mapping-store";
import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CREATE_MEMBER_THREAD_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUP_MEMBER_MENTION_ALL_TARGET,
  PEER_GROUP_ROLE_CHECK_FAILED,
  PEER_GROUP_ROLE_CONFLICT,
  REMOTE_PEERS_METHODS,
  decodeHarnessPluginRoute,
  formatGroupMemberMentionLink,
  harnessIdSchema,
  hostThreadIdSchema,
  type GroupMessage,
  type GroupRoom,
  type RemotePeerHostId,
} from "@codexhost/shared-contracts";
import {
  GroupRoomHost,
  RemoteGroupMemberCoordinator,
  createRemoteGroupMemberBridge,
} from "@codexhost/host-runtime";
import { WebGroups, remoteGroupRoomId } from "../src/groups.ts";
import { PEER_PROMPT_INCLUDE_TURN_ID } from "../src/ch-sessions.ts";
import { servePeerAttachments } from "../src/peer-attachments-http.ts";
import { startPeerDelegationBridge } from "../src/peer-delegation-bridge.ts";
import { handlePeerGroupMemberBridgeRequest } from "../src/peer-group-member-bridge.ts";
import { attachPeerWatchNudge } from "../src/peer-watch-nudge.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore } from "../src/peer-host-store.ts";
import { RemoteSessions, remoteSessionId } from "../src/remote-sessions.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { PNG } from "./support/image.ts";

interface MockPeerThread {
  readonly id: string;
  readonly harnessId: string;
  cwd: string;
  title: string;
  deleted: boolean;
  running: boolean;
  activeTurnId: string | null;
  pendingApproval: boolean;
  turns: Array<{
    readonly id: string;
    readonly clientUserMessageId?: string;
    readonly prompt: string;
    steer?: unknown;
    status: "inProgress" | "completed" | "failed" | "interrupted";
    finalText?: string;
  }>;
}

interface MockPeerNode {
  readonly peerId: string;
  readonly hostId: RemotePeerHostId;
  readonly displayName: string;
  readonly url: string;
  readonly token: string;
  readonly threads: Map<string, MockPeerThread>;
  readonly rpcLog: Array<{ method: string; params: Record<string, unknown> }>;
  online: boolean;
  remoteRooms: GroupRoom[];
  noConfirmedSteer?: boolean;
  loseNextSteerReceipt?: boolean;
  steerOutcomeUnknown?: boolean;
  completeNextTurnWith?: (thread: MockPeerThread, turnId: string, prompt: string) => string | null;
  close: () => Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

async function startMockPeerNode(options: {
  peerId: string;
  displayName: string;
  nodeId?: string;
  peerNodes?: Record<string, string>;
  legacyPeer?: boolean;
  initialThreads?: Array<{ id: string; harnessId: string; cwd: string; title: string }>;
}): Promise<MockPeerNode> {
  const token = `tok-${options.peerId}-${randomUUID().slice(0, 8)}`;
  const epoch = randomUUID();
  const threads = new Map<string, MockPeerThread>();
  for (const init of options.initialThreads ?? []) {
    threads.set(init.id, {
      ...init,
      deleted: false,
      running: false,
      activeTurnId: null,
      pendingApproval: false,
      turns: [],
    });
  }
  const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
  const openEventStreams = new Set<ServerResponse>();
  let createdSeq = 0;
  let turnSeq = 0;

  const node: MockPeerNode = {
    peerId: options.peerId,
    hostId: `remote-peer:${options.peerId}` as RemotePeerHostId,
    displayName: options.displayName,
    url: "",
    token,
    threads,
    rpcLog,
    online: true,
    remoteRooms: [],
    close: async () => {},
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (!node.online) {
      res
        .writeHead(503, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "peer offline" } }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: options.legacyPeer ? "0.40.0" : "0.42.0",
          nodeId: options.nodeId,
          peerNodes: options.peerNodes,
          epoch,
          platform: process.platform,
          hostname: options.displayName,
          homeDir: `/srv/${options.peerId}`,
          projects: [
            {
              id: `ws-${options.peerId}`,
              name: "Repo",
              path: `/srv/${options.peerId}/repo`,
              threadIds: [],
            },
          ],
          capabilities: {
            attachments: 1,
            filePreview: 1,
            groups: 1,
            ...(options.legacyPeer ? {} : { crossHostGroupMembers: 1 }),
          },
        }),
      );
      return;
    }

    if (url.pathname === "/api/ch/v1/events") {
      res.writeHead(200);
      openEventStreams.add(res);
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true })}\n`,
      );
      req.on("close", () => {
        openEventStreams.delete(res);
        res.end();
      });
      return;
    }

    if (url.pathname === "/api/ch/v1/snapshot") {
      const body = req.method === "POST" ? await readJsonBody(req) : {};
      const threadId =
        typeof body.threadId === "string"
          ? body.threadId
          : (url.searchParams.get("threadId") ?? "");
      const thread = threads.get(threadId);
      if (!thread || thread.deleted) {
        res.writeHead(404, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              code: "remote/not-found",
              message: `Thread not found: ${threadId}`,
              details: { hostCode: -32004 },
            },
          }),
        );
        return;
      }
      const turns = thread.turns.map((t) => ({
        id: t.id,
        status: t.status,
        items: [
          {
            type: "userMessage",
            id: `u-${t.id}`,
            ...(t.clientUserMessageId ? { clientId: t.clientUserMessageId } : {}),
            content: [{ type: "text", text: t.prompt }],
          },
          ...(t.steer ? [{ type: "userMessage", id: "steer", content: t.steer }] : []),
          ...(t.finalText !== undefined
            ? [
                {
                  type: "agentMessage",
                  id: `a-${t.id}`,
                  phase: "final_answer",
                  text: t.finalText,
                },
              ]
            : []),
        ],
      }));
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          result: {
            cursor: { epoch, sequence: 1 },
            thread: {
              id: thread.id,
              cwd: thread.cwd,
              modelProvider: thread.harnessId === "codex" ? "openai" : "codexhost",
              cliVersion: "codexhost",
              codexhostSupportsStrictSteer: true,
              codexhostSupportsConfirmedSteer: !node.noConfirmedSteer,
              createdAt: 1700000000,
              updatedAt: 1700000000,
              name: thread.title,
              status: { type: thread.running ? "active" : "idle" },
              turns: [],
            },
            turnsPage: {
              data: turns.slice(-5),
              nextCursor: null,
            },
            configuration: {},
            ...(thread.activeTurnId ? { activeTurnId: thread.activeTurnId } : {}),
            interactions: thread.pendingApproval
              ? [
                  {
                    requestId: "appr-1",
                    method: "item/commandExecution/requestApproval",
                    params: { command: "echo ok" },
                  },
                ]
              : [],
          },
        }),
      );
      return;
    }

    if (url.pathname === "/api/ch/v1/rpc") {
      const body = await readJsonBody(req);
      const method = String(body.method ?? "");
      const params = (body.params ?? {}) as Record<string, unknown>;
      rpcLog.push({ method, params });

      const replyOk = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result }));
      };
      const replyErr = (code: number, message: string) => {
        const status = code === -32601 ? 404 : 400;
        res.writeHead(status, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              code: code === -32601 ? "rpc/method-not-found" : "remote/request-failed",
              message,
              details: { hostCode: code },
            },
          }),
        );
      };

      if (method === GROUPS_CREATE_MEMBER_THREAD_METHOD) {
        if (options.legacyPeer) {
          replyErr(-32601, `Method not found: ${method}`);
          return;
        }
        createdSeq += 1;
        const id = `${options.peerId}-new-${String(createdSeq)}`;
        const harnessId = String(params.harnessId ?? "antigravity");
        const cwd =
          typeof params.cwd === "string" && params.cwd.trim()
            ? params.cwd.trim()
            : `/srv/${options.peerId}/auto`;
        const title = String(params.title ?? "Member");
        threads.set(id, {
          id,
          harnessId,
          cwd,
          title,
          deleted: false,
          running: false,
          activeTurnId: null,
          pendingApproval: false,
          turns: [],
        });
        replyOk({ threadId: id, harnessId, cwd });
        return;
      }

      if (method === GROUPS_INSPECT_CWD_METHOD) {
        if (options.legacyPeer) {
          replyErr(-32601, `Method not found: ${method}`);
          return;
        }
        replyOk({
          cwd: String(params.cwd ?? ""),
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        });
        return;
      }

      if (method === "thread/start") {
        createdSeq += 1;
        const id = `${options.peerId}-legacy-${String(createdSeq)}`;
        const modelStr = typeof params.model === "string" ? params.model : "";
        const pluginRoute = modelStr ? decodeHarnessPluginRoute(modelStr) : null;
        const harnessId = pluginRoute?.harnessId ?? "codex";
        const cwd = typeof params.cwd === "string" ? params.cwd : `/srv/${options.peerId}/repo`;
        threads.set(id, {
          id,
          harnessId,
          cwd,
          title: "Legacy Thread",
          deleted: false,
          running: false,
          activeTurnId: null,
          pendingApproval: false,
          turns: [],
        });
        replyOk({ thread: { id, cwd } });
        return;
      }

      if (method === "thread/name/set") {
        const thread = threads.get(String(params.threadId ?? ""));
        if (thread && typeof params.name === "string") thread.title = params.name;
        replyOk({});
        return;
      }

      if (method === "codexhost/thread/inspect") {
        const thread = threads.get(String(params.threadId ?? ""));
        if (!thread || thread.deleted) {
          replyErr(-32004, "Thread not found");
          return;
        }
        replyOk({
          owner: thread.harnessId === "codex" ? "codex" : "external",
          threadId: thread.id,
          harnessId: thread.harnessId,
          cwd: thread.cwd,
        });
        return;
      }

      if (method === "thread/read") {
        const thread = threads.get(String(params.threadId ?? ""));
        if (!thread || thread.deleted) {
          replyErr(-32004, "Thread not found");
          return;
        }
        replyOk({
          thread: {
            id: thread.id,
            cwd: thread.cwd,
            name: thread.title,
            status: { type: thread.running ? "active" : "idle" },
            turns: thread.turns.map((t) => ({
              id: t.id,
              status: t.status,
              items: [
                {
                  type: "userMessage",
                  id: `u-${t.id}`,
                  ...(t.clientUserMessageId ? { clientId: t.clientUserMessageId } : {}),
                  content: [{ type: "text", text: t.prompt }],
                },
                ...(t.finalText !== undefined
                  ? [
                      {
                        type: "agentMessage",
                        id: `a-${t.id}`,
                        phase: "final_answer",
                        text: t.finalText,
                      },
                    ]
                  : []),
              ],
            })),
          },
        });
        return;
      }

      if (method === "turn/interrupt") {
        const thread = threads.get(String(params.threadId));
        const turn = thread?.turns.at(-1);
        if (!thread || !turn || turn.id !== params.turnId) return replyErr(-32074, "Turn changed");
        turn.status = "interrupted";
        thread.running = false;
        thread.activeTurnId = null;
        replyOk({});
        return;
      }
      if (method === "turn/steer") {
        const thread = threads.get(String(params.threadId));
        const turn = thread?.turns.at(-1);
        if (!thread || !turn || thread.activeTurnId !== params.expectedTurnId) {
          replyErr(-32074, "Turn changed");
          return;
        }
        turn.steer = params.input;
        turn.status = "completed";
        turn.finalText = "Steered peer reply";
        thread.running = false;
        thread.activeTurnId = null;
        if (node.steerOutcomeUnknown) {
          // The CH gateway puts the numeric Host code directly on error.code.
          res.writeHead(400, { "content-type": "application/json" }).end(
            JSON.stringify({
              error: {
                code: -32074,
                message: "Pi steer was handled without confirming same-Turn queue admission",
              },
            }),
          );
          return;
        }
        replyOk(node.loseNextSteerReceipt ? {} : { turnId: turn.id });
        node.loseNextSteerReceipt = false;
        return;
      }
      if (method === "turn/start") {
        const threadId = String(params.threadId ?? "");
        const thread = threads.get(threadId);
        if (!thread || thread.deleted) {
          replyErr(-32004, "Thread not found");
          return;
        }
        const clientUserMessageId =
          typeof params.clientUserMessageId === "string" ? params.clientUserMessageId : undefined;
        const existing = clientUserMessageId
          ? thread.turns.find((t) => t.clientUserMessageId === clientUserMessageId)
          : undefined;
        if (existing) {
          replyOk({ turn: { id: existing.id } });
          return;
        }
        const inputList = Array.isArray(params.input) ? params.input : [];
        const prompt = inputList
          .map((item) =>
            typeof item === "object" && item && "text" in item ? String(item.text) : "",
          )
          .join("\n");
        const turnId = `pturn-${options.peerId}-${String(++turnSeq)}`;
        const turnEntry: MockPeerThread["turns"][number] = {
          id: turnId,
          ...(clientUserMessageId ? { clientUserMessageId } : {}),
          prompt,
          status: "inProgress",
        };
        thread.running = true;
        thread.activeTurnId = turnId;
        thread.turns.push(turnEntry);

        const immediateReply = node.completeNextTurnWith?.(thread, turnId, prompt);
        if (typeof immediateReply === "string") {
          setTimeout(() => {
            turnEntry.status = "completed";
            turnEntry.finalText = immediateReply;
            thread.running = false;
            thread.activeTurnId = null;
          }, 20);
        }
        replyOk({ turn: { id: turnId } });
        return;
      }

      if (method === "codexhost/groups/list") {
        replyOk({ rooms: node.remoteRooms });
        return;
      }

      replyErr(-32601, `Unhandled mock peer method: ${method}`);
      return;
    }

    res.writeHead(404).end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  (node as { url: string }).url = `http://127.0.0.1:${String(port)}`;
  (node as { close: () => Promise<void> }).close = () => {
    for (const stream of openEventStreams) {
      stream.end();
    }
    openEventStreams.clear();
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  };
  return node;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${String(timeoutMs)}ms`);
}

it("runs real multi-host loopback HTTP mixed group chat across Hub A + modern Peer A + legacy Peer B", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-cross-host-http-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const SHARED_RAW_ID = "shared-thread-99";
  const peerA = await startMockPeerNode({
    peerId: "peer-a",
    peerNodes: {
      "remote-peer:b-on-a": "node-b",
      "remote-peer:hub-on-a": "node-hub",
      "remote-peer:unpaired": "node-unknown",
    },
    displayName: "Mac Studio A",
    legacyPeer: false,
    initialThreads: [
      {
        id: SHARED_RAW_ID,
        harnessId: "antigravity",
        cwd: "/srv/peer-a/repo",
        title: "Studio Existing",
      },
    ],
  });
  const peerB = await startMockPeerNode({
    peerId: "peer-b",
    nodeId: "node-b",
    displayName: "Legacy Linux B",
    legacyPeer: true,
    initialThreads: [
      {
        id: SHARED_RAW_ID,
        harnessId: "opencode",
        cwd: "/srv/peer-b/repo",
        title: "Legacy Existing",
      },
    ],
  });
  t.after(async () => {
    await peerA.close();
    await peerB.close();
  });

  // 1. Set up real PeerHostManager and pair with real loopback HTTP Peer A and Peer B!
  const hubDataPath = join(root, "hub-data");
  const dataDir = new DataDir(hubDataPath);
  const events = new EventHub(hubDataPath);
  const peers = new PeerHostManager(new PeerHostStore(dataDir), async () => [], events, {
    allowLoopback: true,
    localNodeId: "node-hub",
  });
  t.after(() => peers.close());
  const rpc = new RpcRegistry();
  peers.register(rpc);
  const rpcCtx = { local: true, credential: "local", release() {} };
  const callWebRpc = async <T>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
    const res = await rpc.dispatch(method, { args }, rpcCtx);
    if (!res.ok) {
      throw new Error(`${res.error.code}: ${res.error.message}`);
    }
    return res.value as T;
  };

  const addedA = await callWebRpc<{ peer: { hostId: RemotePeerHostId } }>(
    REMOTE_PEERS_METHODS.add,
    { connectionUrl: `${peerA.url}/#token=${peerA.token}`, name: peerA.displayName },
  );
  const addedB = await callWebRpc<{ peer: { hostId: RemotePeerHostId } }>(
    REMOTE_PEERS_METHODS.add,
    { connectionUrl: `${peerB.url}/#token=${peerB.token}`, name: peerB.displayName },
  );
  const peerAHostId = addedA.peer.hostId;
  const peerBHostId = addedB.peer.hostId;

  await waitFor(
    () =>
      peers.groupPeer(peerAHostId)?.online === true &&
      peers.groupPeer(peerBHostId)?.online === true,
  );

  // 2. Start real loopback PeerDelegationBridge hosting `/v1/peer/group-member`.
  const workspaceDir = join(root, "local-workspace");
  const bridgeEnv: NodeJS.ProcessEnv = { ...process.env, CODEXHOST_DATA_DIR: hubDataPath };
  const delegationBridge = await startPeerDelegationBridge({
    peerManager: peers,
    dataDirectory: hubDataPath,
  });
  t.after(() => delegationBridge.close());

  // 3. Wire real GroupRoomHost + real RemoteGroupMemberCoordinator using real HTTP loopback bridge!
  const mappingStore = new MappingStore({ directory: join(root, "mappings") });
  await mappingStore.initialize();
  const localThreads = new Map<
    string,
    { harnessId: string; cwd: string; activeTurnId: string | null }
  >([[SHARED_RAW_ID, { harnessId: "codex", cwd: workspaceDir, activeTurnId: null }]]);
  const localTurns: Array<{ threadId: string; turnId: string; context: string }> = [];
  let localTurnSeq = 0;

  let groupHost!: GroupRoomHost;
  const coordinator = new RemoteGroupMemberCoordinator({
    bridge: createRemoteGroupMemberBridge(bridgeEnv),
    callbacks: {
      onTurnCompleted: (threadKey, turnId, finalResult, details) => {
        groupHost.turnCompleted(threadKey, turnId, () => finalResult, details);
      },
      onThreadIdle: (threadKey) => groupHost.threadIdle(threadKey),
      onThreadCompacted: (threadKey) => groupHost.threadCompacted(threadKey),
      onThreadDeleted: (threadKey) => groupHost.forgetThread(threadKey),
    },
    pollDelaysMs: [20, 30, 40],
    disconnectTimeoutMs: 5_000,
    diagnose: () => {},
  });
  t.after(() => coordinator.close());

  groupHost = new GroupRoomHost({
    store: mappingStore,
    getRole: async () => null,
    getThread: async (threadId) => {
      const entry = localThreads.get(threadId);
      if (!entry) return null;
      return {
        threadId: hostThreadIdSchema.parse(threadId),
        harnessId: harnessIdSchema.parse(entry.harnessId),
      };
    },
    createThread: async (input) => {
      const id = hostThreadIdSchema.parse(`local-new-${randomUUID().slice(0, 6)}`);
      localThreads.set(id, { harnessId: input.harnessId, cwd: input.cwd, activeTurnId: null });
      return { threadId: id };
    },
    getRemoteRole: (hostId, slug) => coordinator.getRole(hostId, slug),
    getRemoteThread: (hostId, threadId) => coordinator.getThread(hostId, threadId),
    createRemoteThread: (input) => coordinator.createThread(input),
    startTurn: async (threadId, context, claimWake) => {
      const entry = localThreads.get(threadId);
      if (!entry || entry.activeTurnId !== null || !claimWake()) return null;
      const turnId = `lturn-${String(++localTurnSeq)}`;
      entry.activeTurnId = turnId;
      localTurns.push({ threadId, turnId, context });
      return turnId;
    },
    steerTurn: (...args) => coordinator.steerTurn(...args),
    interruptTurn: (...args) => coordinator.interruptTurn(...args),
    startRemoteTurn: (input) => coordinator.startTurn(input),
    inspectRemoteCwd: (hostId, cwd) => coordinator.inspectCwd(hostId, cwd),
    trackRemoteMember: (hostId, threadId) => coordinator.trackMember(hostId, threadId),
    untrackRemoteMember: (threadKey) => coordinator.untrackMember(threadKey),
    cancelRemoteMonitor: (threadKey) => coordinator.cancelMonitor(threadKey),
    cancelRemoteRoomMonitors: (roomId) => coordinator.cancelRoomMonitors(roomId),
    activeTurn: (threadKey) =>
      localThreads.get(threadKey)?.activeTurnId ?? coordinator.activeTurn(threadKey),
    isBlocked: (threadKey) => coordinator.isBlocked(threadKey),
    changed: () => {},
    diagnose: () => {},
  });
  t.after(() => groupHost.close());

  // 4. Mount real WebGroups over GroupRoomHost + PeerHostManager!
  const localChHost = {
    request: async (method: string, params: Record<string, unknown> = {}) => {
      switch (method) {
        case GROUPS_LIST_METHOD:
          return groupHost.list();
        case GROUPS_GET_METHOD:
          return groupHost.get(params as never);
        case GROUPS_CREATE_METHOD:
          return groupHost.create(params as never);
        case GROUPS_ADD_MEMBER_METHOD:
          return groupHost.addMember(params as never);
        case GROUPS_REMOVE_MEMBER_METHOD:
          return groupHost.removeMember(params as never);
        case GROUPS_DELETE_METHOD:
          return groupHost.delete(params as never);
        case GROUPS_STEER_WAKE_METHOD:
          return groupHost.steerWake(params as never);
        case GROUPS_POST_MESSAGE_METHOD:
          return groupHost.post(params as never);
        case GROUPS_READ_MESSAGES_METHOD:
          return groupHost.read(params as never);
        case GROUPS_INSPECT_CWD_METHOD:
          return groupHost.inspectCwd(params as never);
        default:
          throw new Error(`Unexpected local RPC ${method}`);
      }
    },
  };
  const webGroups = new WebGroups(localChHost, events, {
    peers: () => peers.groupPeers(),
    peer: (hostId) => peers.groupPeer(hostId),
    memberHost: (hostId) => peers.memberHostMeta(hostId),
    subscribe: (listener) => peers.onGroupChange(listener),
  });
  webGroups.register(rpc);
  t.after(() => webGroups.close());

  // 5. Inspect CWD on modern Peer A vs legacy Peer B (-32601 graceful fallback!).
  const cwdA = await callWebRpc<{ isGitRepo: boolean; autoInitGitSupported?: boolean }>(
    GROUPS_INSPECT_CWD_METHOD,
    { cwd: "/srv/peer-a/repo", hostId: peerAHostId },
  );
  assert.equal(cwdA.isGitRepo, true);
  assert.equal(cwdA.autoInitGitSupported, true);

  const cwdB = await callWebRpc<{ isGitRepo: boolean; autoInitGitSupported?: boolean }>(
    GROUPS_INSPECT_CWD_METHOD,
    { cwd: "/srv/peer-b/repo", hostId: peerBHostId },
  );
  assert.equal(cwdB.isGitRepo, false);
  assert.equal(cwdB.autoInitGitSupported, false);

  // 6. Create a local mixed room with:
  //    - Local existing thread (`shared-thread-99`)
  //    - Modern Peer A NEW Harness member (`antigravity`)
  //    - Legacy Peer B NEW Harness member (`opencode`, falls back from -32601 to `thread/start`!)
  //    - Modern Peer A existing thread (`shared-thread-99` passed as `web-remote:...`!)
  //    - Legacy Peer B existing thread (`shared-thread-99` passed as `thread://...?hostId=...`!)
  const projectedPeerAShared = remoteSessionId(peerAHostId, SHARED_RAW_ID);
  const created = await callWebRpc<{ room: GroupRoom }>(GROUPS_CREATE_METHOD, {
    title: "Real Loopback 3-Host Room",
    defaultCwd: workspaceDir,
    members: [
      { kind: "existing", threadId: SHARED_RAW_ID, displayName: "Local Shared" },
      {
        kind: "harness",
        hostId: peerAHostId,
        harnessId: "antigravity",
        cwd: "/srv/peer-a/repo",
        displayName: "Studio Antigravity",
      },
      {
        kind: "harness",
        hostId: peerBHostId,
        harnessId: "opencode",
        cwd: "/srv/peer-b/repo",
        displayName: "Legacy OpenCode",
      },
      {
        kind: "existing",
        threadId: projectedPeerAShared,
        displayName: "Studio Shared",
      },
      {
        kind: "existing",
        threadId: `thread://${SHARED_RAW_ID}?hostId=${peerBHostId}`,
        displayName: "Legacy Shared",
      },
    ],
  });

  const room = created.room;
  assert.equal(room.remote, undefined);
  assert.equal(room.members.length, 5);

  // Verify projected threadIds are ALL DISTINCT despite 3 members sharing raw `shared-thread-99`!
  const projectedIds = new Set(room.members.map((m) => m.threadId));
  assert.equal(projectedIds.size, 5);
  assert.equal(room.members[0]!.threadId, SHARED_RAW_ID);
  assert.equal(room.members[3]!.threadId, projectedPeerAShared);
  assert.equal(room.members[4]!.threadId, remoteSessionId(peerBHostId, SHARED_RAW_ID));

  // Verify live `member.remote` overlays are attached on remote members only.
  assert.equal(room.members[0]!.remote, undefined);
  assert.equal(room.members[1]!.remote?.displayName, "Mac Studio A");
  assert.equal(room.members[1]!.remote?.online, true);
  assert.equal(room.members[2]!.remote?.displayName, "Legacy Linux B");
  assert.equal(room.members[2]!.remote?.online, true);

  // Verify legacy Peer B fell back cleanly to `thread/start` after `-32601`!
  assert.ok(peerA.rpcLog.some((r) => r.method === GROUPS_CREATE_MEMBER_THREAD_METHOD));
  assert.ok(peerB.rpcLog.some((r) => r.method === GROUPS_CREATE_MEMBER_THREAD_METHOD));
  assert.ok(peerB.rpcLog.some((r) => r.method === "thread/start"));

  // Legacy Peer B must cleanly reject `worktree: true` rather than silently ignoring it.
  await assert.rejects(
    () =>
      callWebRpc(GROUPS_ADD_MEMBER_METHOD, {
        roomId: room.roomId,
        member: {
          kind: "harness",
          hostId: peerBHostId,
          harnessId: "opencode",
          cwd: "/srv/peer-b/repo",
          worktree: true,
          displayName: "Legacy Worktree",
        },
      }),
    /worktree|update|unsupported/i,
  );

  // 7. Send `@` message across all 3 real HTTP hosts -> verify replies return to unified timeline
  //    AND projected `senderThreadId` on Web API uses `web-remote:` for remote members!
  const studioNewMember = room.members[1]!;
  const legacyNewMember = room.members[2]!;
  peerA.completeNextTurnWith = () => "Reply from Mac Studio A over HTTP!";
  peerB.completeNextTurnWith = () => "Reply from Legacy Linux B over HTTP!";

  await callWebRpc(GROUPS_POST_MESSAGE_METHOD, {
    roomId: room.roomId,
    content: `${formatGroupMemberMentionLink("Studio Antigravity", studioNewMember.memberId)} ${formatGroupMemberMentionLink("Legacy OpenCode", legacyNewMember.memberId)} ${formatGroupMemberMentionLink("Local Shared", room.members[0]!.memberId)} sync check`,
  });

  await waitFor(() => localTurns.length === 1);
  const lt = localTurns[0]!;
  localThreads.get(lt.threadId)!.activeTurnId = null;
  groupHost.turnCompleted(lt.threadId, lt.turnId, () => "Reply from Local Host!");

  await waitFor(async () => {
    const { messages } = await callWebRpc<{ messages: GroupMessage[] }>(
      GROUPS_READ_MESSAGES_METHOD,
      {
        roomId: room.roomId,
      },
    );
    return messages.length === 4;
  });

  const { messages } = await callWebRpc<{ messages: GroupMessage[] }>(GROUPS_READ_MESSAGES_METHOD, {
    roomId: room.roomId,
  });
  const studioReply = messages.find((m) => m.senderMemberId === studioNewMember.memberId);
  const legacyReply = messages.find((m) => m.senderMemberId === legacyNewMember.memberId);
  const localReply = messages.find((m) => m.senderMemberId === room.members[0]!.memberId);
  assert.equal(studioReply?.content, "Reply from Mac Studio A over HTTP!");
  assert.equal(studioReply?.senderThreadId, studioNewMember.threadId);
  assert.equal(studioReply?.senderHostId, peerAHostId);
  assert.equal(legacyReply?.content, "Reply from Legacy Linux B over HTTP!");
  assert.equal(legacyReply?.senderThreadId, legacyNewMember.threadId);
  assert.equal(legacyReply?.senderHostId, peerBHostId);
  assert.equal(localReply?.content, "Reply from Local Host!");
  assert.equal(localReply?.senderThreadId, SHARED_RAW_ID);

  // Select an already-posted message for a running member across the HTTP bridge.
  peerA.completeNextTurnWith = () => null;
  const memberId = studioNewMember.memberId;
  await callWebRpc(GROUPS_POST_MESSAGE_METHOD, {
    roomId: room.roomId,
    content: "peer task",
    targetMemberIds: [memberId],
  });
  await waitFor(async () => {
    const state = await callWebRpc<{ room: GroupRoom }>(GROUPS_GET_METHOD, { roomId: room.roomId });
    return !!state.room.steerTargets?.some((target) => target.memberId === memberId);
  });
  const waiting = await callWebRpc<{ room: GroupRoom; message: GroupMessage }>(
    GROUPS_POST_MESSAGE_METHOD,
    {
      roomId: room.roomId,
      content: "urgent peer correction",
      targetMemberIds: [memberId],
    },
  );
  const target = waiting.room.steerTargets!.find((t) => t.memberId === memberId)!;
  const result = await callWebRpc<{ steered: boolean }>(GROUPS_STEER_WAKE_METHOD, {
    roomId: room.roomId,
    memberId,
    expectedTurnId: target.expectedTurnId,
    triggerSeq: waiting.message.seq,
  });
  assert.equal(result.steered, true);
  const steer = peerA.rpcLog.find((r) => r.method === "turn/steer");
  assert.equal(steer?.params.codexhostSteerDelivery, "activeTurn");
  assert.equal(steer?.params.codexhostSteerStrictTarget, true);
  assert.equal(steer?.params.codexhostRequireConfirmedSteer, true);
  await waitFor(
    async () =>
      (
        await callWebRpc<{ messages: GroupMessage[] }>(GROUPS_READ_MESSAGES_METHOD, {
          roomId: room.roomId,
        })
      ).messages.at(-1)?.content === "Steered peer reply",
  );

  // A lost receipt cannot be treated as a refusal: the peer already executed the steer.
  for (const unknown of [false, true]) {
    peerA.loseNextSteerReceipt = !unknown;
    peerA.steerOutcomeUnknown = unknown;
    await callWebRpc(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: "another task",
      targetMemberIds: [memberId],
    });
    await waitFor(
      async () =>
        (
          await callWebRpc<{ room: GroupRoom }>(GROUPS_GET_METHOD, { roomId: room.roomId })
        ).room.steerTargets?.some((t) => t.memberId === memberId) === true,
    );
    const uncertain = await callWebRpc<{ room: GroupRoom }>(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: formatGroupMemberMentionLink("!Studio Antigravity", memberId) + " check first",
    });
    assert.equal(uncertain.room.pendingWakes, undefined);
    const notice = (
      await callWebRpc<{ messages: GroupMessage[] }>(GROUPS_READ_MESSAGES_METHOD, {
        roomId: room.roomId,
      })
    ).messages.at(-1);
    assert.match(notice?.content ?? "", /could not confirm delivery/i);
    assert.deepEqual(notice?.visibleToMemberIds, [memberId]);
    assert.equal(notice?.seq, uncertain.room.lastSeq);
    await waitFor(
      async () =>
        !(await callWebRpc<{ room: GroupRoom }>(GROUPS_GET_METHOD, { roomId: room.roomId })).room
          .steerTargets?.length,
    );
  }

  assert.equal(
    peerA.rpcLog.some((r) => r.method === "turn/interrupt"),
    false,
  );
  peerA.noConfirmedSteer = true;
  await callWebRpc(GROUPS_POST_MESSAGE_METHOD, {
    roomId: room.roomId,
    content: "busy peer",
    targetMemberIds: [memberId],
  });
  await waitFor(
    async () =>
      (
        await callWebRpc<{ room: GroupRoom }>(GROUPS_GET_METHOD, { roomId: room.roomId })
      ).room.steerTargets?.some((t) => t.memberId === memberId) === true,
  );
  const current = (
    await callWebRpc<{ room: GroupRoom }>(GROUPS_GET_METHOD, { roomId: room.roomId })
  ).room.steerTargets!.find((t) => t.memberId === memberId)!;
  peerA.completeNextTurnWith = () => "Replacement reply";
  await callWebRpc(GROUPS_POST_MESSAGE_METHOD, {
    roomId: room.roomId,
    content: formatGroupMemberMentionLink("!Studio Antigravity", memberId) + " replace peer work",
  });
  await waitFor(
    async () =>
      (
        await callWebRpc<{ messages: GroupMessage[] }>(GROUPS_READ_MESSAGES_METHOD, {
          roomId: room.roomId,
        })
      ).messages.at(-1)?.content === "Replacement reply",
  );
  assert.deepEqual(peerA.rpcLog.find((r) => r.method === "turn/interrupt")?.params, {
    threadId: steer?.params.threadId,
    turnId: current.expectedTurnId,
  });

  // 8. Verify existing remote-owned room on Peer A coexists cleanly with local mixed room in `groups/list`.
  const remoteNativeRoomId = "99999999-9999-4999-8999-999999999999";
  peerA.remoteRooms.push({
    roomId: remoteNativeRoomId,
    title: "Peer A Own Room",
    defaultCwd: "/srv/peer-a/repo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: [
      {
        memberId: "11111111-1111-4111-8111-111111111111",
        threadId: hostThreadIdSchema.parse(SHARED_RAW_ID),
        handle: "remote-only",
        harnessId: harnessIdSchema.parse("antigravity"),
        displayName: "Remote Only Agent",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-04-01T00:00:00.000Z",
      },
    ],
  });
  // A's peer IDs are not the viewer's. All seats intentionally share a native ID.
  const remoteRoom = peerA.remoteRooms[0]!;
  for (const name of ["b-on-a", "hub-on-a", "unpaired"]) {
    remoteRoom.members.push({
      ...remoteRoom.members[0]!,
      memberId: randomUUID(),
      hostId: `remote-peer:${name}`,
      handle: name,
      displayName: name,
    });
  }
  const listedBeforeDelete = await callWebRpc<{ rooms: GroupRoom[] }>(GROUPS_LIST_METHOD);
  assert.ok(
    listedBeforeDelete.rooms.some((r) => r.roomId === room.roomId && r.remote === undefined),
  );
  const expectedRemoteRoomId = remoteGroupRoomId(peerAHostId, remoteNativeRoomId);
  const projected = listedBeforeDelete.rooms.find((r) => r.roomId === expectedRemoteRoomId)!;
  assert.deepEqual(projected.remote?.memberHostIds, {
    "remote-peer:b-on-a": peerBHostId,
    "remote-peer:hub-on-a": "local",
  });
  assert.equal(projected.members[1]?.hostId, "remote-peer:b-on-a");
  assert.equal(projected.members[1]?.remote?.hostId, peerBHostId);
  assert.equal(projected.members[1]?.remote?.online, true);
  assert.equal(projected.members[2]?.remote, undefined);
  assert.equal(projected.members[3]?.remote, undefined);
  assert.equal(new Set(projected.members.map((m) => m.threadId)).size, 4);
  assert.ok(
    listedBeforeDelete.rooms.some(
      (r) =>
        r.roomId === expectedRemoteRoomId &&
        r.remote?.hostId === peerAHostId &&
        r.title === "Peer A Own Room",
    ),
  );

  // 9. When Peer A goes offline, adding a Peer A member MUST fail fast without falling back locally.
  const localThreadCountBeforeOffline = localThreads.size;
  peerA.online = false;
  await assert.rejects(
    () =>
      callWebRpc(GROUPS_ADD_MEMBER_METHOD, {
        roomId: room.roomId,
        member: {
          kind: "harness",
          hostId: peerAHostId,
          harnessId: "antigravity",
          cwd: "/srv/peer-a/repo",
          displayName: "Offline Must Fail",
        },
      }),
    /offline|unavailable|503|peer/i,
  );
  assert.equal(localThreads.size, localThreadCountBeforeOffline);
  peerA.online = true;

  // 10. Delete the mixed room -> verify remote native Threads on Peer A and Peer B stay untouched!
  await callWebRpc(GROUPS_DELETE_METHOD, { roomId: room.roomId });
  assert.equal(peerA.threads.get(SHARED_RAW_ID)?.deleted, false);
  assert.equal(peerB.threads.get(SHARED_RAW_ID)?.deleted, false);
  const listed = await callWebRpc<{ rooms: GroupRoom[] }>(GROUPS_LIST_METHOD);
  assert.equal(
    listed.rooms.find((r) => r.roomId === room.roomId),
    undefined,
  );
});

it("inspectMemberConfig treats omitted activeTurnId (undefined) as idle and surfaces snapshot errors", async () => {
  const hostId = "remote-peer:peer-idle" as RemotePeerHostId;
  const makeDeps = (snapshotImpl: () => Promise<unknown>) => ({
    peerManager: {
      client: () =>
        ({
          record: { enabled: true, name: "Peer Idle" },
          isHttpReady: true,
          manifest: { capabilities: {} },
        }) as never,
      peerHost: () =>
        ({
          realtime: { snapshot: snapshotImpl },
          request: async (method: string) => {
            if (method === "codexhost/thread/inspect") {
              return {
                owner: "external",
                harnessId: "antigravity",
                cwd: "/srv/idle",
                configuration: { resolvedModelLabel: "Gemini 2.5 Pro" },
              };
            }
            return {};
          },
        }) as never,
    },
  });

  // 1. NativeClientChannel omits activeTurnId (`undefined`) when thread is idle -> running MUST be false!
  const idleRes = await handlePeerGroupMemberBridgeRequest(
    {
      operation: "inspectMemberConfig",
      hostId,
      input: { kind: "thread", threadId: "t-idle" },
    },
    makeDeps(async () => ({
      thread: { id: "t-idle", cwd: "/srv/idle", status: { type: "idle" } },
      // activeTurnId intentionally omitted (undefined)
      turnsPage: { data: [], nextCursor: null },
      interactions: [],
    })),
  );
  assert.equal(idleRes.ok, true);
  assert.equal((idleRes.value as Record<string, unknown>).running, false);
  assert.equal((idleRes.value as Record<string, unknown>).error, undefined);

  // 2. When snapshot fails while thread/inspect succeeds, do NOT falsely report running: false.
  const partialRes = await handlePeerGroupMemberBridgeRequest(
    {
      operation: "inspectMemberConfig",
      hostId,
      input: { kind: "thread", threadId: "t-partial" },
    },
    makeDeps(async () => {
      throw new Error("snapshot unavailable");
    }),
  );
  assert.equal(partialRes.ok, true);
  assert.equal((partialRes.value as Record<string, unknown>).running, undefined);
  assert.match(String((partialRes.value as Record<string, unknown>).error), /snapshot unavailable/);
});

it("readTurnState recovers turns scrolled off snapshot via bounded thread/turns/list pages (turnId & clientUserMessageId) and falls back to thread/read on legacy peers", async () => {
  const hostId = "remote-peer:peer-paged" as RemotePeerHostId;
  const targetTurn = {
    id: "turn-old-42",
    status: "completed",
    items: [
      { id: "u-42", type: "userMessage", clientId: "group-wake:msg-42", content: [] },
      { id: "a-42", type: "agentMessage", phase: "final_answer", text: "Recovered from page 2!" },
    ],
  };

  // 1. Paginated external thread: thread/read rejects with -32602, target turn is on page 2 of thread/turns/list.
  const pagedCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const pagedDeps = {
    peerManager: {
      client: () =>
        ({
          record: { enabled: true, name: "Peer Paged" },
          isHttpReady: true,
        }) as never,
      peerHost: () =>
        ({
          realtime: {
            snapshot: async () => ({
              thread: { id: "t-paged", status: { type: "idle" } },
              activeTurnId: null,
              turnsPage: {
                data: [{ id: "turn-newest", status: "completed", items: [] }],
                nextCursor: "cur-2",
              },
              interactions: [],
            }),
          },
          request: async (method: string, params: Record<string, unknown>) => {
            pagedCalls.push({ method, params });
            if (method === "thread/read") {
              throw new RpcError("rpc/invalid-params", "paginated thread rejects includeTurns", {
                hostCode: -32602,
              });
            }
            if (method === "thread/turns/list") {
              if (!params.cursor) {
                return {
                  data: [{ id: "turn-page-1", status: "completed", items: [] }],
                  nextCursor: "cursor-page-2",
                };
              }
              if (params.cursor === "cursor-page-2") {
                return { data: [targetTurn], nextCursor: null };
              }
            }
            return {};
          },
        }) as never,
    },
  };

  // Recover by turnId
  const byTurnId = await handlePeerGroupMemberBridgeRequest(
    {
      operation: "readTurnState",
      hostId,
      input: { threadId: "t-paged", turnId: "turn-old-42" },
    },
    pagedDeps,
  );
  assert.equal(byTurnId.ok, true);
  assert.equal(
    (
      byTurnId.value as Record<string, unknown> & {
        turn?: { id: string; finalResult?: { text?: string } };
      }
    ).turn?.id,
    "turn-old-42",
  );
  assert.equal(
    (byTurnId.value as Record<string, unknown> & { turn?: { finalResult?: { text?: string } } })
      .turn?.finalResult?.text,
    "Recovered from page 2!",
  );
  assert.equal(
    pagedCalls.some((c) => c.method === "thread/read"),
    false,
  );

  // Recover by clientUserMessageId alone (when startTurn outcome was unknown)
  const byClientId = await handlePeerGroupMemberBridgeRequest(
    {
      operation: "readTurnState",
      hostId,
      input: { threadId: "t-paged", clientUserMessageId: "group-wake:msg-42" },
    },
    pagedDeps,
  );
  assert.equal(byClientId.ok, true);
  assert.equal(
    (byClientId.value as Record<string, unknown> & { turn?: { id: string } }).turn?.id,
    "turn-old-42",
  );

  // 2. Legacy Peer where thread/turns/list is unsupported (-32601) -> falls back to thread/read!
  const legacyRes = await handlePeerGroupMemberBridgeRequest(
    {
      operation: "readTurnState",
      hostId,
      input: { threadId: "t-legacy", turnId: "turn-old-42" },
    },
    {
      peerManager: {
        client: () => ({ record: { enabled: true, name: "Legacy" }, isHttpReady: true }) as never,
        peerHost: () =>
          ({
            realtime: {
              snapshot: async () => ({
                thread: { id: "t-legacy", status: { type: "idle" } },
                activeTurnId: null,
                turnsPage: { data: [], nextCursor: null },
                interactions: [],
              }),
            },
            request: async (method: string) => {
              if (method === "thread/turns/list") {
                throw new RpcError("rpc/method-not-found", "Method not found", {
                  hostCode: -32601,
                });
              }
              if (method === "thread/read") {
                return { thread: { id: "t-legacy", turns: [targetTurn] } };
              }
              return {};
            },
          }) as never,
      },
    },
  );
  assert.equal(legacyRes.ok, true);
  assert.equal(
    (legacyRes.value as Record<string, unknown> & { turn?: { id: string } }).turn?.id,
    "turn-old-42",
  );
});

it("startTurn fails with notStarted when image attachment upload fails instead of silently starting text-only turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-att-fail-"));
  try {
    const imgPath = join(dir, "shot.png");
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    let turnStartCalled = false;
    const res = await handlePeerGroupMemberBridgeRequest(
      {
        operation: "startTurn",
        hostId: "remote-peer:peer-att" as RemotePeerHostId,
        input: {
          threadId: "t-att",
          context: "Inspect this screenshot",
          clientUserMessageId: "group-wake:att-1",
          imagePaths: [imgPath],
        },
      },
      {
        peerManager: {
          client: () =>
            ({
              record: { enabled: true, name: "Peer Att" },
              isHttpReady: true,
              manifest: { capabilities: { attachments: 1 } },
            }) as never,
          peerHost: () =>
            ({
              realtime: {
                snapshot: async () => ({
                  thread: { id: "t-att", status: { type: "idle" } },
                  activeTurnId: null,
                  turnsPage: { data: [], nextCursor: null },
                  interactions: [],
                }),
              },
              request: async (method: string) => {
                if (method === "turn/start") turnStartCalled = true;
                return {};
              },
            }) as never,
        },
        peerAttachments: {
          upload: async () => {
            throw new Error("upload quota exceeded");
          },
          prompt: async () => ({}),
        },
      },
    );
    assert.equal(res.ok, false);
    assert.equal(res.error.details?.notStarted, true);
    assert.equal(turnStartCalled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("attachPeerWatchNudge preserves queued compacted and deleted lifecycle events across hello/online nudges", async () => {
  const listeners = new Set<(event: unknown) => void>();
  const sent: Array<Record<string, unknown>> = [];
  const handle = attachPeerWatchNudge({
    hostId: "remote-peer:peer-nudge" as RemotePeerHostId,
    peerRealtime: {
      subscribe: (fn) => {
        listeners.add(fn as (event: unknown) => void);
        return () => listeners.delete(fn as (event: unknown) => void);
      },
    },
    sendNudge: (params) => {
      sent.push(params as unknown as Record<string, unknown>);
    },
    coalesceMs: 15,
    includeGroupEvents: true,
  });
  try {
    const emit = (ev: unknown) => {
      for (const fn of listeners) fn(ev);
    };
    emit({ type: "changed", threadId: "t-compacted", method: "thread/compacted" });
    emit({ type: "changed", threadId: "t-deleted", method: "thread/deleted" });
    emit({ type: "changed", threadId: "t-normal", method: "turn/completed" });
    // Hello arrives in the same coalesce window -> must NOT wipe compacted/deleted lifecycle events!
    emit({ type: "hello" });

    await waitFor(() => sent.length >= 3);
    assert.ok(sent.some((n) => n.threadId === undefined && n.event === undefined));
    assert.ok(sent.some((n) => n.threadId === "t-compacted" && n.event === "compacted"));
    assert.ok(sent.some((n) => n.threadId === "t-deleted" && n.event === "deleted"));
    assert.equal(
      sent.some((n) => n.threadId === "t-normal"),
      false,
    );
  } finally {
    handle.close();
  }
});

it("readTurnState recovers text and generated images only from full public turns (#13)", async () => {
  const seenParams: Array<Record<string, unknown>> = [];
  const output = { id: "img", type: "imageGeneration", status: "completed", result: PNG };
  const prompt = { id: "u1", type: "userMessage", content: [{ type: "text", text: "Group ask" }] };
  let pageTurn: Record<string, unknown> = {
    id: "turn-priv-1",
    status: "completed",
    itemsView: "full",
    items: [
      { ...prompt, clientId: "group-wake:priv-1" },
      { id: "a1", type: "agentMessage", text: "Group answer" },
      { id: "u2", type: "userMessage", content: [{ type: "text", text: "Private 1:1 follow-up" }] },
      output,
      { id: "a2", type: "agentMessage", text: "Secret 1:1 answer" },
    ],
  };

  const runRead = async (modelProvider = "openai", groupSteerDigests: string[] = []) => {
    const res = await handlePeerGroupMemberBridgeRequest(
      {
        operation: "readTurnState",
        hostId: "remote-peer:peer-priv" as RemotePeerHostId,
        input: { threadId: "t-priv", turnId: "turn-priv-1", groupSteerDigests },
      },
      {
        peerManager: {
          client: () =>
            ({ record: { enabled: true, name: "Peer Priv" }, isHttpReady: true }) as never,
          peerHost: () =>
            ({
              realtime: {
                snapshot: async () => ({
                  thread: { id: "t-priv", modelProvider, status: { type: "idle" } },
                  activeTurnId: null,
                  turnsPage: { data: [], nextCursor: null },
                  interactions: [],
                }),
              },
              request: async (method: string, params: Record<string, unknown>) => {
                if (method === "thread/turns/list") {
                  seenParams.push(params);
                  return { data: [pageTurn], nextCursor: null };
                }
                throw new Error(`unexpected ${method}`);
              },
            }) as never,
        },
      },
    );
    assert.equal(res.ok, true);
    return (res.value as { turn?: { finalResult?: unknown } }).turn?.finalResult;
  };

  // Full turns with a private follow-up and incomplete views cannot be published.
  assert.deepEqual(await runRead(), {});
  assert.equal(seenParams[0]?.itemsView, "full");
  pageTurn = {
    ...pageTurn,
    itemsView: "summary",
    items: [prompt, output, { id: "a2", type: "agentMessage", text: "Could be 1:1 answer" }],
  };
  assert.equal(await runRead(), undefined);

  const text = "Clean recovered group reply";
  pageTurn = {
    ...pageTurn,
    itemsView: "full",
    items: [prompt, output, { id: "a1", type: "agentMessage", text }],
  };
  assert.deepEqual(await runRead(), { text, generatedImages: [PNG] });
  assert.deepEqual(await runRead("codexhost"), { text });
  pageTurn.items = [prompt, output];
  assert.deepEqual(await runRead(), { generatedImages: [PNG] });
  const silence = { id: "a2", type: "agentMessage", text: "[[NO_REPLY]]" };
  pageTurn.items = [prompt, output, { ...silence, phase: "commentary" }];
  assert.deepEqual(await runRead(), { commentaryFallback: "[[NO_REPLY]]" });
  const digest = createHash("sha256").update("draw").digest("hex");
  const steer = { ...prompt, id: "u2", content: [{ type: "text", text: "draw" }] };
  const quiet = { ...silence, phase: "commentary" };
  const bad = { ...output, result: Buffer.from("not an image").toString("base64") };
  pageTurn.items = [prompt, { id: "a1", type: "agentMessage", text }, steer, bad];
  assert.deepEqual(await runRead("openai", [digest]), { text });
  const outputs = Array.from({ length: 13 }, (_, index) => ({
    ...output,
    id: String(index),
    result: Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from([index])]).toString("base64"),
  }));
  pageTurn.items = [prompt, bad, ...outputs];
  assert.deepEqual(await runRead(), {
    generatedImages: outputs.slice(0, 12).map((image) => image.result),
  });
  pageTurn.items = [prompt, quiet, steer, output];
  assert.deepEqual(await runRead(), {});
  assert.deepEqual(await runRead("openai", [digest]), { generatedImages: [PNG] });
  pageTurn.items = [prompt, steer, output, quiet];
  assert.deepEqual(await runRead("openai", [digest]), { commentaryFallback: "[[NO_REPLY]]" });
  pageTurn.items = [prompt, output, silence];
  assert.deepEqual(await runRead(), { text: "[[NO_REPLY]]", trailingNoReply: true });
  pageTurn.items = [prompt, output, { id: "a1", type: "agentMessage", text }, silence];
  assert.deepEqual(await runRead(), { text, trailingNoReply: true });
  pageTurn.status = "failed";
  assert.equal(await runRead(), undefined);
});

it("legacy createThread enforces Harness owner confirmation and distinguishes archive failure (#14/#15)", async () => {
  const callLegacyCreate = (options: {
    inspectImpl: () => Promise<unknown>;
    archiveImpl?: () => Promise<unknown>;
  }) =>
    handlePeerGroupMemberBridgeRequest(
      {
        operation: "createThread",
        hostId: "remote-peer:peer-legacy" as RemotePeerHostId,
        input: { harnessId: "opencode", cwd: "/srv/repo", title: "Legacy Member" },
      },
      {
        peerManager: {
          client: () =>
            ({
              record: { enabled: true, name: "Legacy Peer" },
              isHttpReady: true,
              manifest: {},
            }) as never,
          peerHost: () =>
            ({
              request: async (method: string) => {
                if (method === GROUPS_CREATE_MEMBER_THREAD_METHOD) {
                  throw Object.assign(new Error("Method not found"), { code: -32601 });
                }
                if (method === "thread/start") {
                  return { thread: { id: "legacy-thr-1", cwd: "/srv/repo" } };
                }
                if (method === "codexhost/thread/inspect") {
                  return options.inspectImpl();
                }
                if (method === "thread/archive") {
                  return options.archiveImpl ? options.archiveImpl() : {};
                }
                return {};
              },
            }) as never,
        },
      },
    );

  // 1. Harness mismatch + archive succeeds -> HARNESS_NOT_FOUND with notStarted: true
  const archivedMismatch = await callLegacyCreate({
    inspectImpl: async () => ({ owner: "codex" }),
    archiveImpl: async () => ({}),
  });
  assert.equal(archivedMismatch.ok, false);
  assert.equal(archivedMismatch.error.code, "HARNESS_NOT_FOUND");
  assert.equal(archivedMismatch.error.details?.notStarted, true);

  // 2. Harness mismatch + archive fails -> must NOT report notStarted: true
  const unconfirmedCleanup = await callLegacyCreate({
    inspectImpl: async () => ({ owner: "codex" }),
    archiveImpl: async () => {
      throw new Error("archive RPC failed");
    },
  });
  assert.equal(unconfirmedCleanup.ok, false);
  assert.equal(unconfirmedCleanup.error.code, "HARNESS_NOT_FOUND");
  assert.notEqual(unconfirmedCleanup.error.details?.notStarted, true);
  assert.equal(unconfirmedCleanup.error.details?.cleanupUnconfirmed, true);
  assert.equal(unconfirmedCleanup.error.details?.createdThreadId, "legacy-thr-1");

  // 3. Inspect times out/errors -> must NOT report creation succeeded
  const inspectTimedOut = await callLegacyCreate({
    inspectImpl: async () => {
      throw new Error("inspect timed out");
    },
    archiveImpl: async () => {
      throw new Error("archive also timed out");
    },
  });
  assert.equal(inspectTimedOut.ok, false);
  assert.equal(inspectTimedOut.error.code, "DELEGATION_FAILED");
  assert.equal(inspectTimedOut.error.details?.cleanupUnconfirmed, true);

  // 4. Inspect returns unrecognized owner -> must NOT report creation succeeded
  const unknownOwner = await callLegacyCreate({
    inspectImpl: async () => ({ owner: "external" }),
    archiveImpl: async () => ({}),
  });
  assert.equal(unknownOwner.ok, false);
  assert.equal(unknownOwner.error.code, "DELEGATION_FAILED");
  assert.equal(unknownOwner.error.details?.archived, true);
});

it("legacy createThread persists and verifies Codex thinkingOptionId via thinking/select and thread/resume", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const callLegacyCodex = (resumeEffort: string | null) =>
    handlePeerGroupMemberBridgeRequest(
      {
        operation: "createThread",
        hostId: "remote-peer:peer-legacy-codex" as RemotePeerHostId,
        input: {
          harnessId: "codex",
          cwd: "/srv/repo",
          title: "Codex Member",
          model: "gpt-5.4",
          thinkingOptionId: "high",
        },
      },
      {
        peerManager: {
          client: () =>
            ({
              record: { enabled: true, name: "Legacy Codex Peer" },
              isHttpReady: true,
              manifest: {},
            }) as never,
          peerHost: () =>
            ({
              request: async (method: string, params: Record<string, unknown>) => {
                calls.push({ method, params });
                if (method === GROUPS_CREATE_MEMBER_THREAD_METHOD) {
                  throw Object.assign(new Error("Method not found"), { code: -32601 });
                }
                if (method === "thread/start") {
                  return {
                    thread: { id: "legacy-codex-1", cwd: "/srv/repo" },
                    model: "gpt-5.4",
                    reasoningEffort: resumeEffort,
                  };
                }
                if (method === "codexhost/thread/inspect") {
                  return { owner: "codex" };
                }
                if (method === "thread/name/set") {
                  return {};
                }
                if (method === "codexhost/thread/thinking/select") {
                  return {
                    effectiveModel: { id: "gpt-5.4" },
                    effectiveThinkingOptionId: resumeEffort,
                  };
                }
                if (method === "thread/resume") {
                  return {
                    thread: { id: "legacy-codex-1", cwd: "/srv/repo" },
                    model: "gpt-5.4",
                    reasoningEffort: resumeEffort,
                  };
                }
                if (method === "thread/archive") {
                  return {};
                }
                return {};
              },
            }) as never,
        },
      },
    );

  // 1. Persisted effort confirmed via thinking/select + thread/resume succeeds.
  const ok = await callLegacyCodex("high");
  assert.equal(ok.ok, true);
  assert.ok(
    calls.some(
      (entry) =>
        entry.method === "codexhost/thread/thinking/select" &&
        entry.params.thinkingOptionId === "high",
    ),
  );
  assert.ok(calls.some((entry) => entry.method === "thread/resume"));

  // 2. Unconfirmed / null reasoningEffort on resume archives the Thread and fails instead of silently passing.
  calls.length = 0;
  const rejected = await callLegacyCodex(null);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "DELEGATION_FAILED");
  assert.equal(rejected.error.details?.archived, true);
  assert.ok(calls.some((entry) => entry.method === "thread/archive"));
});

it("legacy createThread rejects older Peers without automatic directory support instead of falling back to a manifest workspace", async () => {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const res = await handlePeerGroupMemberBridgeRequest(
    {
      operation: "createThread",
      hostId: "remote-peer:peer-old-auto" as RemotePeerHostId,
      input: { harnessId: "opencode", title: "Legacy Auto" },
    },
    {
      peerManager: {
        client: () =>
          ({
            record: { enabled: true, name: "Old Auto Peer" },
            isHttpReady: true,
            manifest: {
              homeDir: "/home/old-auto-peer",
              projects: [{ path: "/srv/old-auto-peer/project" }],
            },
          }) as never,
        peerHost: () =>
          ({
            request: async (method: string, params: Record<string, unknown>) => {
              requests.push({ method, params });
              if (method === GROUPS_CREATE_MEMBER_THREAD_METHOD) {
                throw Object.assign(new Error("Method not found"), { code: -32601 });
              }
              if (method === "thread/start") {
                throw new RpcError(
                  "remote/request-failed",
                  "Invalid params: projectless start is not supported",
                  { hostCode: -32602 },
                );
              }
              return {};
            },
          }) as never,
      },
    } as never,
  );

  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, "UNSUPPORTED");
    assert.equal(res.error.details?.notStarted, true);
    assert.match(res.error.message, /update the remote peer|explicit workspace/i);
  }
  const threadStarts = requests.filter((entry) => entry.method === "thread/start");
  assert.equal(threadStarts.length, 1);
  assert.equal("cwd" in threadStarts[0]!.params, false);
  assert.ok(threadStarts[0]!.params.projectlessWorkspace);
  assert.equal(
    requests.some((entry) => entry.method === "codexhost/thread/inspect"),
    false,
  );
});

it("legacy createThread keeps the original error when a legacy Peer rejects an unrelated -32602 parameter", async () => {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const res = await handlePeerGroupMemberBridgeRequest(
    {
      operation: "createThread",
      hostId: "remote-peer:peer-old-params" as RemotePeerHostId,
      input: { harnessId: "opencode", title: "Legacy Params" },
    },
    {
      peerManager: {
        client: () =>
          ({
            record: { enabled: true, name: "Old Params Peer" },
            isHttpReady: true,
            manifest: {
              homeDir: "/home/old-params-peer",
              projects: [{ path: "/srv/old-params-peer/project" }],
            },
          }) as never,
        peerHost: () =>
          ({
            request: async (method: string, params: Record<string, unknown>) => {
              requests.push({ method, params });
              if (method === GROUPS_CREATE_MEMBER_THREAD_METHOD) {
                throw Object.assign(new Error("Method not found"), { code: -32601 });
              }
              if (method === "thread/start") {
                throw new RpcError(
                  "remote/request-failed",
                  "Invalid params: unknown field permissions",
                  { hostCode: -32602 },
                );
              }
              return {};
            },
          }) as never,
      },
    } as never,
  );

  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, "DELEGATION_FAILED");
    assert.match(res.error.message, /Invalid params: unknown field permissions/);
    assert.doesNotMatch(res.error.message, /isolated directories|explicit workspace/i);
  }
  const threadStarts = requests.filter((entry) => entry.method === "thread/start");
  assert.equal(threadStarts.length, 1);
  assert.equal("cwd" in threadStarts[0]!.params, false);
  assert.ok(threadStarts[0]!.params.projectlessWorkspace);
  assert.equal(
    requests.some((entry) => entry.method === "codexhost/thread/inspect"),
    false,
  );
});

it("startTurn with attachments returns confirmed turnId or accepted:true instead of forcing unknown error (#16)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-att-ok-"));
  try {
    const imgPath = join(dir, "shot.png");
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const runWithPromptResult = (promptResult: { accepted: true; turnId?: string }) =>
      handlePeerGroupMemberBridgeRequest(
        {
          operation: "startTurn",
          hostId: "remote-peer:peer-att-ok" as RemotePeerHostId,
          input: {
            threadId: "t-att",
            context: "Inspect image",
            clientUserMessageId: "group-wake:att-ok-1",
            imagePaths: [imgPath],
          },
        },
        {
          peerManager: {
            client: () =>
              ({
                record: { enabled: true, name: "Peer Att" },
                isHttpReady: true,
                manifest: { capabilities: { attachments: 1 } },
              }) as never,
            peerHost: () =>
              ({
                realtime: {
                  snapshot: async () => ({
                    thread: { id: "t-att", status: { type: "idle" } },
                    activeTurnId: null,
                    turnsPage: { data: [], nextCursor: null },
                    interactions: [],
                  }),
                },
                request: async () => ({}),
              }) as never,
          },
          peerAttachments: {
            upload: async () => ({ receiptId: "rcpt-1" }),
            prompt: async () => promptResult,
          },
        },
      );

    // 1. New Peer returns turnId directly
    const withTurnId = await runWithPromptResult({ accepted: true, turnId: "turn-att-77" });
    assert.equal(withTurnId.ok, true);
    assert.deepEqual(withTurnId.value, { turnId: "turn-att-77" });

    // 2. Older Peer confirms { accepted: true } without turnId -> returns accepted:true (not error)
    const legacyAccepted = await runWithPromptResult({ accepted: true });
    assert.equal(legacyAccepted.ok, true);
    assert.deepEqual(legacyAccepted.value, { accepted: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("GROUPS_INSPECT_CWD_METHOD with explicit hostId:'local' succeeds even when roomId's remote Peer is offline (#11)", async () => {
  const rpc = new RpcRegistry();
  const events = new EventHub(mkdtempSync(join(tmpdir(), "codexhost-cwd-local-")));
  const localCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const groups = new WebGroups(
    {
      request: async <T>(method: string, params?: Record<string, unknown>) => {
        localCalls.push({ method, params: params ?? {} });
        return {
          cwd: String(params?.cwd ?? ""),
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        } as T;
      },
    },
    events,
    {
      list: () => [
        {
          hostId: "remote-peer:offline-box",
          displayName: "Offline Box",
          state: "offline",
          online: false,
          host: {
            request: async () => {
              throw new Error("should not call offline peer");
            },
          },
        },
      ],
      peer: () => ({
        hostId: "remote-peer:offline-box",
        displayName: "Offline Box",
        state: "offline",
        online: false,
        host: {
          request: async () => {
            throw new Error("should not call offline peer");
          },
        },
      }),
    } as never,
  );
  groups.register(rpc);
  try {
    const offlineRemoteRoomId = remoteGroupRoomId("remote-peer:offline-box", randomUUID());
    const reply = await rpc.dispatch(GROUPS_INSPECT_CWD_METHOD, {
      args: { cwd: "/local/project", hostId: "local", roomId: offlineRemoteRoomId },
    });
    assert.equal(reply.ok, true);
    assert.equal(localCalls.length, 1);
    assert.deepEqual(localCalls[0], {
      method: GROUPS_INSPECT_CWD_METHOD,
      params: { cwd: "/local/project" },
    });
  } finally {
    groups.close();
  }
});

it("WebGroups projects nested Peer C Thread IDs consistently for remote rebind, reset, and config update (Outside-diff #1-#3)", async () => {
  const rpc = new RpcRegistry();
  const events = new EventHub(mkdtempSync(join(tmpdir(), "codexhost-nested-proj-")));
  const peerB = "remote-peer:peer-b" as RemotePeerHostId;
  const peerC = "remote-peer:peer-c" as RemotePeerHostId;
  // B calls another peer by the same ID the viewer uses for B.
  const peerDOnB = peerB;
  const peerDOnViewer = "remote-peer:peer-d" as RemotePeerHostId;
  const rawRoomId = randomUUID();
  const memberId = randomUUID();
  const baseMember = {
    memberId,
    threadId: hostThreadIdSchema.parse("thr-shared"),
    hostId: peerC,
    handle: "worker-c",
    displayName: "Worker C",
    harnessId: harnessIdSchema.parse("opencode"),
    status: "active" as const,
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    lastMemoryVersion: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  const baseRoom: GroupRoom = {
    roomId: rawRoomId,
    title: "Peer B Mixed Room",
    defaultCwd: "/srv/b",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 0,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    members: [
      baseMember,
      {
        ...baseMember,
        memberId: randomUUID(),
        hostId: peerDOnB,
        handle: "worker-d",
        displayName: "Worker D",
      },
    ],
  };
  const peerRecord = {
    hostId: peerB,
    resolveMemberHostId: (id: string) => (id === peerDOnB ? peerDOnViewer : undefined),
    displayName: "Peer B",
    state: "connected",
    online: true,
    host: {
      request: async (method: string) => {
        if (method === GROUPS_REBIND_MEMBER_METHOD) {
          return {
            room: baseRoom,
            member: baseMember,
            previousThreadId: "thr-old-c",
            previousHostId: peerC,
            awakened: false,
          };
        }
        if (method === GROUPS_RESET_MEMBER_METHOD) {
          return {
            room: baseRoom,
            member: baseMember,
            previousThreadId: "thr-old-c",
          };
        }
        if (method === GROUPS_UPDATE_MEMBER_CONFIG_METHOD) {
          return {
            roomId: rawRoomId,
            memberId,
            threadId: "thr-shared",
            hostId: peerC,
            configuration: {},
          };
        }
        throw new Error(`unexpected ${method}`);
      },
    },
  };
  const groups = new WebGroups({ request: async () => ({}) }, events, {
    list: () => [peerRecord],
    peer: (id: string) => (id === peerB ? peerRecord : undefined),
  } as never);
  groups.register(rpc);
  try {
    const projectedRoomId = remoteGroupRoomId(peerB, rawRoomId);
    const expectedOldC = remoteSessionId(peerB, `${peerC}\0thr-old-c`);
    const expectedSharedC = remoteSessionId(peerB, `${peerC}\0thr-shared`);

    const rebindReply = await rpc.dispatch(GROUPS_REBIND_MEMBER_METHOD, {
      args: { roomId: projectedRoomId, memberId, threadId: remoteSessionId(peerB, "thr-new-b") },
    });
    assert.equal(rebindReply.ok, true);
    assert.equal(
      (rebindReply.value as { previousThreadId: string }).previousThreadId,
      expectedOldC,
    );

    const resetReply = await rpc.dispatch(GROUPS_RESET_MEMBER_METHOD, {
      args: { roomId: projectedRoomId, memberId },
    });
    assert.equal(resetReply.ok, true);
    assert.equal((resetReply.value as { previousThreadId: string }).previousThreadId, expectedOldC);
    const { room } = resetReply.value as { room: GroupRoom };
    assert.equal(room.members[1]?.threadId, remoteSessionId(peerB, `${peerDOnB}\0thr-shared`));
    assert.equal(room.remote?.memberHostIds?.[peerDOnB], peerDOnViewer);

    const configReply = await rpc.dispatch(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, {
      args: { roomId: projectedRoomId, memberId, thinkingOptionId: "high" },
    });
    assert.equal(configReply.ok, true);
    assert.equal((configReply.value as { threadId: string }).threadId, expectedSharedC);
  } finally {
    groups.close();
  }
});

it("attachPeerWatchNudge retries legacy format on -32602 for changed nudges without downgrading offline/deleted (#12)", async () => {
  const listeners = new Set<(event: unknown) => void>();
  const attempts: Array<Record<string, unknown>> = [];
  const handle = attachPeerWatchNudge({
    hostId: "remote-peer:peer-legacy-host" as RemotePeerHostId,
    peerRealtime: {
      subscribe: (fn) => {
        listeners.add(fn as (event: unknown) => void);
        return () => listeners.delete(fn as (event: unknown) => void);
      },
    },
    sendNudge: async (params) => {
      attempts.push(params as unknown as Record<string, unknown>);
      if ("event" in params || "method" in params) {
        throw Object.assign(new Error("Invalid peer watch nudge parameters"), { code: -32602 });
      }
      return { ok: true };
    },
    coalesceMs: 0,
    includeGroupEvents: true,
  });
  try {
    const emit = (ev: unknown) => {
      for (const fn of listeners) fn(ev);
    };
    emit({ type: "changed", threadId: "t-1", method: "turn/completed" });
    emit({ type: "changed", threadId: "t-del", method: "thread/deleted" });
    emit({ type: "connection", online: false });

    await waitFor(() => attempts.length >= 4);
    await new Promise((r) => setTimeout(r, 20));

    // Normal changed retried in legacy format `{ hostId, threadId }`
    assert.ok(
      attempts.some((a) => a.threadId === "t-1" && a.event === undefined && a.method === undefined),
    );
    // Deleted & offline were NEVER downgraded into plain changed nudges
    assert.equal(
      attempts.some((a) => a.threadId === "t-del" && a.event === undefined),
      false,
    );
    assert.equal(
      attempts.some((a) => a.threadId === undefined && a.event === undefined),
      false,
    );
  } finally {
    handle.close();
  }
});

it("RemoteSessions filters session/search by hostId before applying the 20-item cap (#01)", async () => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-search-scope-"));
  const data = new DataDir(root);
  const events = new EventHub(root);
  const workspaces = new Workspaces(data, root);
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();

  rpc.register("session/search", async () => ({
    items: [{ sessionId: "local-build-1", snippet: "Build local app" }],
    hasMore: false,
  }));

  const hostA = "remote-peer:peer-a";
  const hostB = "remote-peer:peer-b";
  const peerARows = Array.from({ length: 25 }, (_, i) => ({
    id: `a-${i}`,
    name: `Build Peer A #${i}`,
    cwd: "/srv/a",
    modelProvider: "openai",
    createdAt: 1000 + i,
    updatedAt: 2000 + i,
    status: { type: "idle" },
    turns: [],
  }));
  const peerBRows = [
    {
      id: "b-1",
      name: "Build Peer B Target",
      cwd: "/srv/b",
      modelProvider: "openai",
      createdAt: 500,
      updatedAt: 500,
      status: { type: "idle" },
      turns: [],
    },
  ];

  const remote = new RemoteSessions(
    events,
    async (op) => {
      if (op.kind === "hosts") {
        return [
          { hostId: hostA, online: true },
          { hostId: hostB, online: true },
        ];
      }
      if (op.kind === "list") {
        return { data: op.hostId === hostA ? peerARows : peerBRows, nextCursor: null };
      }
      return {};
    },
    workspaces,
  );
  remote.install(rpc, streams);
  try {
    await remote.refresh();

    // Global search is filled by newer Peer A matches (25 > 20 cap) and hides older Peer B match
    const globalRes = await rpc.dispatch("session/search", {
      args: { request: { query: "Build" } },
    });
    assert.equal(globalRes.ok, true);
    const globalIds = (globalRes.value as { items: Array<{ sessionId: string }> }).items.map(
      (i) => i.sessionId,
    );
    assert.equal(globalIds.includes(remoteSessionId(hostB, "b-1")), false);

    // Scoped search for Peer B returns Peer B's match without being crowded out by Peer A
    const peerBRes = await rpc.dispatch("session/search", {
      args: { request: { query: "Build", hostId: hostB } },
    });
    assert.equal(peerBRes.ok, true);
    assert.deepEqual(
      (peerBRes.value as { items: Array<{ sessionId: string }> }).items.map((i) => i.sessionId),
      [remoteSessionId(hostB, "b-1")],
    );

    // Scoped search for local returns only local matches
    const localRes = await rpc.dispatch("session/search", {
      args: { request: { query: "Build", hostId: "local" } },
    });
    assert.equal(localRes.ok, true);
    assert.deepEqual(
      (localRes.value as { items: Array<{ sessionId: string }> }).items.map((i) => i.sessionId),
      ["local-build-1"],
    );
  } finally {
    remote.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("RemoteSessions rejects stale direct group-member snapshot when a same-epoch full reset occurs in flight (#18)", async () => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-reset-rev-"));
  const data = new DataDir(root);
  const events = new EventHub(root);
  const workspaces = new Workspaces(data, root);
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  const hostId = "remote-peer:peer-reset";
  const rawThreadId = "unlisted-group-thr";
  const sid = remoteSessionId(hostId, rawThreadId);
  const epoch = "11111111-1111-4111-8111-111111111111";

  let releaseSnapshot: ((val: unknown) => void) | undefined;
  let listener: ((ev: unknown) => void) | undefined;

  const source = {
    hostId,
    generation: 1,
    catalog: {
      list: async () => [],
      cachedList: () => [],
    },
    listThreads: async () => ({
      rows: [],
      archivedIds: new Set<string>(),
      harnessIds: new Map<string, string>(),
      ownershipAvailable: false,
    }),
    host: {
      manifestEpoch: () => epoch,
      realtime: {
        subscribe: (fn: (ev: unknown) => void) => {
          listener = fn;
          return () => {
            listener = undefined;
          };
        },
        snapshot: async () =>
          new Promise((resolve) => {
            releaseSnapshot = resolve;
          }),
      },
      request: async () => ({ data: [], nextCursor: null }),
    },
  };
  const peers: {
    list: () => Array<unknown>;
    client: (id: string) => unknown;
    source: (id: string) => unknown;
    onReset?: (hostId: string, epoch: string, full: boolean) => void;
  } = {
    list: () => [{ hostId, state: "connected", manifest: { epoch } }],
    client: (id: string) =>
      id === hostId ? { hostId, state: "connected", manifest: { epoch } } : undefined,
    source: (id: string) => (id === hostId ? source : undefined),
  };

  const remote = new RemoteSessions(
    events,
    async (op) => {
      if (op.kind === "hosts") return [{ hostId, online: true, epoch }];
      if (op.kind === "list") return { data: [], nextCursor: null };
      return {};
    },
    workspaces,
    peers as never,
  );
  remote.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set<string>(),
    visibleIds: new Set<string>([sid]),
  }));
  rpc.register("session/list", async () => ({ items: [], hasMore: false }));
  remote.install(rpc, streams);
  try {
    await remote.refresh();
    // Trigger targeted lookup for unlisted registered group member -> starts direct snapshot
    const readPromise = rpc.dispatch("session/list", { args: { request: { sessionId: sid } } });
    await waitFor(() => releaseSnapshot !== undefined);

    // Trigger a same-epoch full reset while the snapshot is in flight (increments peerResetRevisions)
    peers.onReset?.(hostId, epoch, true);
    void listener;

    releaseSnapshot!({
      cursor: { epoch, seq: 1 },
      thread: {
        id: rawThreadId,
        name: "Pre-Reset Stale Title",
        cwd: "/srv/repo",
        modelProvider: "openai",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        turns: [],
      },
      activeTurnId: null,
      turnsPage: { data: [], nextCursor: null },
      interactions: [],
    });

    const result = await readPromise;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "remote/connection-changed");
    // Ensure the stale pre-reset snapshot was NOT committed into RemoteSessions cache
    const cached = (remote as unknown as { entries: Map<string, unknown> }).entries.get(sid);
    assert.equal(cached, undefined);
  } finally {
    remote.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("servePeerAttachments opts into turnId via non-enumerable symbol without altering public session/prompt args", async () => {
  const seenKeys: string[][] = [];
  const seenSymbolFlags: boolean[] = [];
  const rpc = new RpcRegistry();
  rpc.register("session/prompt", (args) => {
    const record = args as Record<PropertyKey, unknown>;
    seenKeys.push(Object.keys(record));
    const includeTurnId = record[PEER_PROMPT_INCLUDE_TURN_ID] === true;
    seenSymbolFlags.push(includeTurnId);
    return includeTurnId ? { accepted: true, turnId: "turn-peer-42" } : { accepted: true };
  });

  // 1. Public Web call receives strictly `{ accepted: true }`
  const publicRes = await rpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: "thr-1",
        requestId: "req-public",
        content: [{ type: "text", text: "hi" }],
      },
    },
  });
  assert.deepEqual(publicRes, { ok: true, value: { accepted: true } });

  // 2. Peer attachment HTTP `/api/peer/v1/prompt` sets non-enumerable symbol and receives `turnId`
  const server = createServer((req, res) => {
    void servePeerAttachments(req, res, "prompt", {
      sessions: {
        uploadFile: async () => {
          throw new Error("unused");
        },
        localWorkspaceRoot: () => null,
      },
      files: {
        upload: async () => {
          throw new Error("unused");
        },
        bind: async () => {
          throw new Error("unused");
        },
        reference: async () => {
          throw new Error("unused");
        },
      },
      images: {
        idForPath: () => null,
      },
      rpc,
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/peer/v1/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        threadId: "thr-1",
        requestId: "req-peer",
        content: [{ type: "text", text: "from peer" }],
      }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      value: { accepted: boolean; turnId?: string };
    };
    assert.deepEqual(body, { ok: true, value: { accepted: true, turnId: "turn-peer-42" } });
    assert.deepEqual(seenSymbolFlags, [false, true]);
    assert.deepEqual(seenKeys[1], ["request"]);
  } finally {
    server.close();
  }
});

it("peer-group-member-bridge treats remote/read-failed as transient recovery and rejects invalid createThread params", async () => {
  const hostId = "remote-peer:peer-bridge-checks" as RemotePeerHostId;
  let startError = new RpcError("remote/read-failed", "socket closed waiting for reply");
  let threadStartCalls = 0;
  const deps = {
    peerManager: {
      client: () =>
        ({
          record: { enabled: true, name: "Peer Checks" },
          isHttpReady: true,
          manifest: { capabilities: { groupMemberThreadCreate: true } },
        }) as never,
      peerHost: () =>
        ({
          request: async (method: string) => {
            if (method === "turn/start") {
              throw startError;
            }
            if (method === GROUPS_CREATE_MEMBER_THREAD_METHOD) {
              throw new RpcError("gateway/arguments-invalid", "worktree must be a boolean");
            }
            if (method === "thread/start") {
              threadStartCalls += 1;
              return { thread: { id: "should-not-run" } };
            }
            return {};
          },
          realtime: {
            snapshot: async () => ({
              thread: { id: "t1", status: { type: "idle" }, turns: [] },
              turnsPage: { data: [], nextCursor: null },
              interactions: [],
              activeTurnId: null,
            }),
          },
        }) as never,
    },
    groups: {
      readRoomForBridge: async () => undefined,
    },
  } as never;

  const start = () =>
    handlePeerGroupMemberBridgeRequest(
      {
        operation: "startTurn",
        hostId,
        input: {
          threadId: "t1",
          context: "hello",
          clientUserMessageId: "cid-1",
        },
      },
      deps,
    );
  const startRes = await start();
  assert.equal(startRes.ok, false);
  if (!startRes.ok) {
    assert.equal(startRes.error.code, "RUNTIME_UNREACHABLE");
    assert.notEqual(startRes.error.details?.notStarted, true);
  }

  for (const [hostCode, code] of [
    [PEER_GROUP_ROLE_CONFLICT, "CONFLICT"],
    [PEER_GROUP_ROLE_CHECK_FAILED, "DELEGATION_FAILED"],
    [-32004, "THREAD_NOT_FOUND"],
  ] as const) {
    startError = new RpcError("remote/request-failed", "Thread history unavailable", { hostCode });
    const rejected = await start();
    assert.equal(rejected.ok, false);
    if (!rejected.ok) {
      assert.equal(rejected.error.code, code);
      assert.equal(rejected.error.details?.notStarted, true);
    }
  }

  const createRes = await handlePeerGroupMemberBridgeRequest(
    {
      operation: "createThread",
      hostId,
      input: {
        harnessId: "codex",
        cwd: "/srv/repo",
        title: "Bad Params",
        worktree: "true",
      },
    },
    deps,
  );
  assert.equal(createRes.ok, false);
  if (!createRes.ok) {
    assert.equal(createRes.error.code, "INVALID_ARGUMENT");
    assert.equal(createRes.error.details?.notStarted, true);
  }
  assert.equal(threadStartCalls, 0);
});

it("attachPeerWatchNudge preserves both compacted and changed nudges in the same debounce batch", async () => {
  const delivered: Array<{ hostId: string; event?: string; threadId?: string }> = [];
  let onEvent: ((ev: { type: "changed"; method: string; threadId: string }) => void) | undefined;
  const handle = attachPeerWatchNudge({
    hostId: "remote-peer:peer-nudge",
    peerRealtime: {
      subscribe: (fn) => {
        onEvent = fn as typeof onEvent;
        return () => {
          onEvent = undefined;
        };
      },
    } as never,
    sendNudge: (nudge) => {
      delivered.push(nudge);
    },
    coalesceMs: 5,
    includeGroupEvents: true,
  });
  try {
    onEvent?.({ type: "changed", method: "thread/compacted", threadId: "thr-9" });
    onEvent?.({ type: "changed", method: "turn/completed", threadId: "thr-9" });
    await waitFor(() => delivered.length === 2);
    assert.deepEqual(delivered.map((d) => `${d.event}:${d.threadId}`).sort(), [
      "changed:thr-9",
      "compacted:thr-9",
    ]);
  } finally {
    handle.close();
  }
});

it("RemoteSessions re-checks group membership before committing an unlisted direct snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-vis-race-"));
  const data = new DataDir(root);
  const events = new EventHub(root);
  const workspaces = new Workspaces(data, root);
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  const hostId = "remote-peer:peer-vis";
  const rawThreadId = "unlisted-vis-thr";
  const sid = remoteSessionId(hostId, rawThreadId);
  const epoch = "22222222-2222-4222-8222-222222222222";

  let releaseSnapshot: ((val: unknown) => void) | undefined;
  let registered = true;

  const source = {
    hostId,
    generation: 1,
    catalog: { list: async () => [], cachedList: () => [] },
    listThreads: async () => ({
      rows: [],
      archivedIds: new Set<string>(),
      harnessIds: new Map<string, string>(),
      ownershipAvailable: false,
    }),
    host: {
      manifestEpoch: () => epoch,
      realtime: {
        subscribe: () => () => {},
        snapshot: async () =>
          new Promise((resolve) => {
            releaseSnapshot = resolve;
          }),
      },
      request: async () => ({ data: [], nextCursor: null }),
    },
  };
  const peers = {
    list: () => [{ hostId, state: "connected", manifest: { epoch } }],
    client: (id: string) =>
      id === hostId ? { hostId, state: "connected", manifest: { epoch } } : undefined,
    source: (id: string) => (id === hostId ? source : undefined),
  };

  const remote = new RemoteSessions(
    events,
    async (op) => {
      if (op.kind === "hosts") return [{ hostId, online: true, epoch }];
      if (op.kind === "list") return { data: [], nextCursor: null };
      return {};
    },
    workspaces,
    peers as never,
  );
  remote.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set<string>(),
    visibleIds: registered ? new Set<string>([sid]) : new Set<string>(),
  }));
  rpc.register("session/list", async () => ({ items: [], hasMore: false }));
  remote.install(rpc, streams);
  try {
    await remote.refresh();
    const readPromise = rpc.dispatch("session/list", { args: { request: { sessionId: sid } } });
    await waitFor(() => releaseSnapshot !== undefined);

    // Member is removed from the group while the direct snapshot is in flight.
    registered = false;
    releaseSnapshot!({
      cursor: { epoch, seq: 1 },
      thread: {
        id: rawThreadId,
        name: "Now Removed Member",
        cwd: "/srv/repo",
        modelProvider: "openai",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        turns: [],
      },
      activeTurnId: null,
      turnsPage: { data: [], nextCursor: null },
      interactions: [],
    });

    const result = await readPromise;
    assert.equal(result.ok, false);
    const cached = (remote as unknown as { entries: Map<string, unknown> }).entries.get(sid);
    assert.equal(cached, undefined);
  } finally {
    remote.close();
    rmSync(root, { recursive: true, force: true });
  }
});
