import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import * as c from "@codexhost/shared-contracts";
import { ChFileInputs } from "../src/ch-file-inputs.ts";
import { serveFileUpload } from "../src/ch-file-upload-http.ts";
import type { ChThread } from "../src/ch-thread-view.ts";
import { servePeerAttachments } from "../src/peer-attachments-http.ts";
import { PeerHostManager, createCompositeRemoteCall } from "../src/peer-host-manager.ts";
import { PeerHostStore } from "../src/peer-host-store.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import { RemotePeerAttachments } from "../src/remote-peer-attachments.ts";
import { RemotePeerWorkspaceFiles } from "../src/remote-peer-workspace-files.ts";
import { RemoteSessions, remoteSessionId } from "../src/remote-sessions.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { WebFiles } from "../src/web-files.ts";
import { WebImages, WEB_IMAGE_LIMITS } from "../src/web-images.ts";
import { Workspaces } from "../src/workspaces.ts";
import { defined } from "./support/defined.ts";
import { PNG } from "./support/image.ts";

const readyHarness = {
  status: "ready",
  capabilities: {
    configuration: {
      selectModel: true,
      selectThinkingOption: true,
      selectPermissionMode: false,
      permissionModeScope: "live",
    },
    history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
  },
  catalog: {
    defaultModel: { id: "gpt-5" },
    models: [{ ref: { id: "gpt-5" }, label: "GPT-5", supportedThinkingOptionIds: ["medium"] }],
    thinkingOptions: [{ id: "medium", label: "Medium" }],
    defaultThinkingOptionId: "medium",
  },
};

const PNG_BYTES = Buffer.from(PNG, "base64");

interface MockPeerHarnessOptions {
  token: string;
  attachmentsEnabled: boolean;
  workspaceDir: string;
  dataDir: string;
  initialThreads: ChThread[];
  failNextPrompt?: () => boolean;
}

async function startRealPeerServer(options: MockPeerHarnessOptions) {
  const data = new DataDir(options.dataDir);
  const images = new WebImages(data);
  const files = new WebFiles(data, images);
  const workspaces = new Workspaces(data, options.workspaceDir, true);
  workspaces.create(options.workspaceDir);
  const peerRpc = new RpcRegistry();
  workspaces.register(peerRpc, new StreamRegistry());
  const threads = new Map<string, ChThread>(
    options.initialThreads.map((thread) => [thread.id, thread]),
  );
  let nextThreadSeq = 1;
  let nextTurnSeq = 10;
  const epoch = randomUUID();
  const promptHistory: Array<{
    sessionId: string;
    mode?: string;
    content: unknown[];
    preparedInput: unknown[];
    scopeBound: boolean;
  }> = [];

  const fileInputs = new ChFileInputs(files, images, async (id) => {
    if (!threads.has(id)) throw new RpcError("session/not-found", "Thread not found.");
    return id;
  });

  peerRpc.register("session/prompt", async (args) => {
    const req = (
      args as {
        request: {
          sessionId: string;
          mode?: string;
          requestId?: string;
          expectedTurnId?: string | null;
          content: unknown[];
        };
      }
    ).request;
    if (options.failNextPrompt?.()) {
      throw new RpcError("remote/transient-error", "Temporary peer prompt failure");
    }
    const thread = threads.get(req.sessionId);
    if (!thread) throw new RpcError("session/not-found", "Thread not found.");
    const prepared = await fileInputs.prepare(req.sessionId, req.content);
    fileInputs.accepted(req.sessionId, req.content);
    const turnId = `turn-${++nextTurnSeq}`;
    thread.turns.push({
      id: turnId,
      status: "completed",
      items: [
        {
          id: `user-${turnId}`,
          type: "userMessage",
          content: prepared.input,
        },
        {
          id: `assistant-${turnId}`,
          type: "agentMessage",
          text: "Received your attachment.",
        },
      ],
    });
    thread.updatedAt += 10;
    promptHistory.push({
      sessionId: req.sessionId,
      ...(req.mode !== undefined ? { mode: req.mode } : {}),
      content: req.content,
      preparedInput: prepared.input,
      scopeBound: true,
    });
    return { accepted: true };
  });

  const peerSessions = {
    uploadFile: (
      id: string,
      chunks: AsyncIterable<Uint8Array>,
      name?: string,
      imageMediaType?: string,
    ) => fileInputs.upload(id, chunks, name, imageMediaType),
    localWorkspaceRoot: (id: string) => (threads.has(id) ? options.workspaceDir : undefined),
  };

  const eventResponses = new Set<ServerResponse>();
  const uploadLengths: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${options.token}`) {
        res.writeHead(401).end();
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      if (pathname.startsWith("/api/peer/v1/")) {
        const route = pathname.slice("/api/peer/v1/".length);
        if (route === "uploads" || route === "prompt" || route === "file") {
          if (!options.attachmentsEnabled) {
            res
              .writeHead(404, { "content-type": "application/json" })
              .end(JSON.stringify({ error: "Peer attachments unavailable" }));
            return;
          }
          if (route === "uploads") uploadLengths.push(req.headers["content-length"]);
          await servePeerAttachments(req, res, route, {
            sessions: peerSessions,
            files,
            images,
            rpc: peerRpc,
          });
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        const result = await peerEndpoint(
          req.method ?? "GET",
          url,
          body,
          workspaces,
          peerRpc,
          epoch,
          "1.2.3",
          { attachments: options.attachmentsEnabled, workspaceFiles: options.attachmentsEnabled },
        );
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      if (pathname === "/api/ch/v1/events") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(
          `${JSON.stringify({
            type: "hello",
            version: 1,
            cursor: { epoch, sequence: 1 },
            reset: false,
          })}\n`,
        );
        eventResponses.add(res);
        req.on("close", () => eventResponses.delete(res));
        return;
      }
      if (pathname === "/api/ch/v1/snapshot") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { threadId: string };
        const thread = threads.get(body.threadId);
        if (!thread) {
          res
            .writeHead(404, { "content-type": "application/json" })
            .end(JSON.stringify({ error: { code: -32004, message: "Thread not found" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            result: {
              thread: { ...thread, turns: [] },
              turnsPage: {
                data: thread.turns,
                nextCursor: null,
              },
              cursor: { epoch, sequence: 1 },
              activeTurnId: null,
              configuration: { owner: "codex", locked: true, native: {} },
              queue: { available: true, pausedReason: null, items: [] },
              interactions: [],
            },
          }),
        );
        return;
      }
      if (pathname === "/api/ch/v1/rpc") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          method: string;
          params: Record<string, unknown>;
        };
        const sendResult = (result: unknown) => {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ result }));
        };
        switch (body.method) {
          case "codexhost/thread/catalog/read": {
            const list = [...threads.values()];
            sendResult({
              threads: list.map((t) => ({ ...t, turns: [] })),
              ownership: list.map((t) => ({
                threadId: t.id,
                owner: "codex",
              })),
              archivedThreadIds: [],
              nextCursor: null,
              hasMore: false,
            });
            return;
          }
          case "codexhost/thread/tree/read":
            sendResult({ edges: [] });
            return;
          case "codexhost/harness/plugins/list":
            sendResult({ plugins: [] });
            return;
          case "codexhost/harness/list":
            sendResult({ harnesses: [] });
            return;
          case "codexhost/harness/inspect":
            sendResult(readyHarness);
            return;
          case "codexhost/thread/inspect":
            sendResult({
              owner: "codex",
              locked: true,
              effectiveModel: { id: "gpt-5" },
            });
            return;
          case "codexhost/thread/usage/inspect":
            sendResult({
              threadId: String(body.params.threadId ?? ""),
              usage: {},
            });
            return;
          case "thread/turns/list": {
            const thread = threads.get(String(body.params.threadId ?? ""));
            sendResult({
              data: thread ? thread.turns : [],
              nextCursor: null,
            });
            return;
          }
          case "thread/start": {
            const newId = `peer-thread-${++nextThreadSeq}`;
            const created: ChThread = {
              id: newId,
              cwd: String(body.params.cwd ?? options.workspaceDir),
              name: `Created ${newId}`,
              modelProvider: "openai",
              createdAt: 2000,
              updatedAt: 2000,
              status: { type: "idle" },
              turns: [],
            };
            threads.set(newId, created);
            sendResult({ thread: created });
            return;
          }
          case "turn/start": {
            const tid = String(body.params.threadId ?? "");
            const thread = threads.get(tid);
            if (!thread) {
              res.writeHead(404).end();
              return;
            }
            const turnId = `turn-${++nextTurnSeq}`;
            thread.turns.push({
              id: turnId,
              status: "completed",
              items: [
                {
                  id: `u-${turnId}`,
                  type: "userMessage",
                  content: Array.isArray(body.params.input) ? body.params.input : [],
                },
              ],
            });
            sendResult({ turn: { id: turnId } });
            return;
          }
          default:
            res.writeHead(400, { "content-type": "application/json" }).end(
              JSON.stringify({
                error: { code: -32601, message: `Unknown method ${body.method}` },
              }),
            );
            return;
        }
      }
      res.writeHead(404).end();
    })().catch((error) => {
      if (!res.headersSent) res.writeHead(500).end(String(error));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    token: options.token,
    threads,
    promptHistory,
    uploadLengths,
    close: async () => {
      for (const res of eventResponses) res.destroy();
      eventResponses.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startHubHttpServer(remoteSessions: RemoteSessions) {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname === "/api/session/uploadFileBinary" && req.method === "POST") {
      void serveFileUpload(undefined, req, res, false, remoteSessions);
      return;
    }
    if (
      pathname === c.REMOTE_PEER_FILE_PROXY_PATH &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      void remoteSessions.servePeerFile(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function waitForConnected(
  manager: PeerHostManager,
  hostIds: readonly string[],
): Promise<void> {
  for (let i = 0; i < 80; i++) {
    if (hostIds.every((hostId) => manager.client(hostId)?.state === "connected")) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for peers to connect");
}

it("executes end-to-end Peer attachment upload, prompt, draft retry, preview, legacy gating, desktop rejection, and encoded-image rejection", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "remote-peer-attach-flow-"));
  const outside = mkdtempSync(join(tmpdir(), "remote-peer-attach-outside-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const peerWorkspace = join(root, "peer-workspace");
  mkdirSync(join(peerWorkspace, "sub"), { recursive: true });
  writeFileSync(join(peerWorkspace, "sub", "screenshot.png"), PNG_BYTES);
  writeFileSync(join(outside, "secret.png"), PNG_BYTES);
  writeFileSync(join(outside, "notes.txt"), "not an image");

  const legacyWorkspace = join(root, "legacy-workspace");
  mkdirSync(legacyWorkspace, { recursive: true });

  let failNextPromptCount = 0;
  const modernPeer = await startRealPeerServer({
    token: "modern-token",
    attachmentsEnabled: true,
    workspaceDir: peerWorkspace,
    dataDir: join(root, "modern-data"),
    failNextPrompt: () => {
      if (failNextPromptCount > 0) {
        failNextPromptCount--;
        return true;
      }
      return false;
    },
    initialThreads: [
      {
        id: "existing-1",
        cwd: peerWorkspace,
        name: "Existing Peer Thread",
        modelProvider: "openai",
        createdAt: 1000,
        updatedAt: 1000,
        status: { type: "idle" },
        turns: [],
      },
    ],
  });
  t.after(() => modernPeer.close());

  const legacyPeer = await startRealPeerServer({
    token: "legacy-token",
    attachmentsEnabled: false,
    workspaceDir: legacyWorkspace,
    dataDir: join(root, "legacy-data"),
    initialThreads: [
      {
        id: "legacy-1",
        cwd: legacyWorkspace,
        name: "Legacy Peer Thread",
        modelProvider: "openai",
        createdAt: 1000,
        updatedAt: 1000,
        status: { type: "idle" },
        turns: [],
      },
    ],
  });
  t.after(() => legacyPeer.close());

  const hubData = new DataDir(join(root, "hub-data"));
  const hubEvents = new EventHub(root);
  const peerStore = new PeerHostStore(hubData);
  const now = new Date().toISOString();
  peerStore.save([
    {
      peerId: "modern",
      name: "Modern Peer",
      origin: modernPeer.origin,
      token: modernPeer.token,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      peerId: "legacy",
      name: "Legacy Peer",
      origin: legacyPeer.origin,
      token: legacyPeer.token,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const peerAttachments = new RemotePeerAttachments({ requestTimeoutMs: 5_000 });
  const peerManager = new PeerHostManager(peerStore, async () => [], hubEvents, {
    allowLoopback: true,
    projector: (threadId) => peerAttachments.projector(threadId),
  });
  t.after(() => peerManager.close());

  const modernHostId = c.remotePeerHostId("modern");
  const legacyHostId = c.remotePeerHostId("legacy");
  const desktopHostId = "remote-control:desktop-1";
  const sshHostId = "remote-ssh-discovered:build";
  await waitForConnected(peerManager, [modernHostId, legacyHostId]);

  const desktopRow: ChThread = {
    id: "desk-1",
    cwd: "/desktop/repo",
    name: "Desktop Thread",
    modelProvider: "openai",
    createdAt: 1000,
    updatedAt: 1000,
    status: { type: "idle" },
    turns: [],
  };
  const sshPrompts: string[] = [];
  let sshReplyEpoch = "ssh-epoch";
  let supportsDelivery = false;
  const desktopCall = async (op: c.RemoteSessionOperation): Promise<unknown> => {
    if (op.kind === "hosts") {
      return [
        { hostId: desktopHostId, online: true, epoch: "desk-epoch", displayName: "Desktop" },
        {
          hostId: sshHostId,
          online: true,
          epoch: "ssh-epoch",
          displayName: "Build",
          projects: [{ id: "build", name: "Build Project", path: desktopRow.cwd, threadIds: [] }],
        },
      ];
    }
    if (op.kind === "list") {
      if (op.hostId === sshHostId)
        return { data: [{ ...desktopRow, id: "existing-1" }], nextCursor: null };
      return { data: [desktopRow], nextCursor: null };
    }
    if (op.hostId === sshHostId && op.kind === "projectHarnesses") return [];
    if (op.hostId === sshHostId && op.kind === "inspectHarness") return readyHarness;
    if (op.hostId === sshHostId && op.kind === "startSelected")
      return { thread: { ...desktopRow, id: "new-ssh" } };
    if (op.hostId === sshHostId && op.kind === "status")
      return {
        threadId: op.threadId,
        status: "idle",
        turnId: null,
        epoch: sshReplyEpoch,
        ...(supportsDelivery ? { supportsDelivery: true } : {}),
      };
    if (op.hostId === sshHostId && op.kind === "delivery") {
      if ("text" in op.action) sshPrompts.push(op.action.text);
      return { accepted: true };
    }
    if (op.hostId === sshHostId && op.kind === "prompt") {
      sshPrompts.push(op.text);
      return { turn: { id: "ssh-turn" } };
    }
    if (op.kind === "read") {
      if (op.hostId === sshHostId)
        return {
          result: { thread: { ...desktopRow, id: op.threadId } },
          epoch: sshReplyEpoch,
          requests: [],
        };
      return { result: { thread: desktopRow }, epoch: "desk-epoch", requests: [] };
    }
    if (op.kind === "queue") return { available: false };
    return {};
  };

  const hubWorkspaces = new Workspaces(hubData, join(root, "hub-ws"), true);
  const remoteSessions = new RemoteSessions(
    hubEvents,
    createCompositeRemoteCall(peerManager, desktopCall),
    hubWorkspaces,
    peerManager,
    peerAttachments,
    {
      async connect(hostId, epoch) {
        assert.equal(hostId, sshHostId);
        assert.equal(epoch, "ssh-epoch");
        return Object.assign(defined(peerManager.client(modernHostId)), {
          dataDir: "/home/example/web",
        });
      },
      retain() {},
      close() {},
    },
  );
  t.after(() => remoteSessions.close());

  const hubRpc = new RpcRegistry();
  const hubStreams = new StreamRegistry();
  for (const method of [
    "session/list",
    "session/create",
    "session/prompt",
    "session/attachment",
    "session/projections",
  ]) {
    hubRpc.register(method, () => (method === "session/list" ? { items: [] } : {}));
  }
  remoteSessions.install(hubRpc, hubStreams);

  const hubHttp = await startHubHttpServer(remoteSessions);
  t.after(() => hubHttp.close());

  await remoteSessions.refresh();

  const modernSessionId = remoteSessionId(modernHostId, "existing-1");
  const legacySessionId = remoteSessionId(legacyHostId, "legacy-1");
  const desktopSessionId = remoteSessionId(desktopHostId, "desk-1");

  // Verify capability-gated projections across modern Peer, legacy Peer, and Desktop remote
  const listed = await hubRpc.dispatch("session/list", {});
  assert.ok(listed.ok);
  const listItems = (
    listed.value as {
      items: Array<{ sessionId: string; projections: { values: Record<string, unknown> } }>;
    }
  ).items;
  const modernItem = defined(listItems.find((item) => item.sessionId === modernSessionId));
  const legacyItem = defined(listItems.find((item) => item.sessionId === legacySessionId));
  const desktopItem = defined(listItems.find((item) => item.sessionId === desktopSessionId));
  const sshId = remoteSessionId(sshHostId, "existing-1");
  const sshItem = defined(listItems.find((item) => item.sessionId === sshId));
  assert.deepEqual(sshItem.projections.values.attachmentInput, { enabled: true });
  assert.equal(
    (sshItem.projections.values.remoteHost as { workspaceFiles: boolean }).workspaceFiles,
    true,
  );

  assert.deepEqual(modernItem.projections.values.attachmentInput, { enabled: true });
  assert.deepEqual(modernItem.projections.values.imageLimits, WEB_IMAGE_LIMITS);
  assert.equal(
    (modernItem.projections.values.remoteHost as { filePreview?: boolean }).filePreview,
    true,
  );

  assert.deepEqual(legacyItem.projections.values.attachmentInput, { enabled: false });
  assert.equal(
    (legacyItem.projections.values.remoteHost as { filePreview?: boolean }).filePreview,
    false,
  );

  assert.deepEqual(desktopItem.projections.values.attachmentInput, { enabled: false });
  assert.equal(
    (desktopItem.projections.values.remoteHost as { filePreview?: boolean }).filePreview,
    false,
  );

  const initialView = await remoteSessions.read(modernSessionId, true);
  const realFetch = globalThis.fetch;
  const warnings: unknown[][] = [];
  const warnMock = t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args);
  });
  try {
    for (const [failure, code] of [
      [new DOMException("snapshot timed out", "TimeoutError"), "remote/timeout"],
      [
        new TypeError("fetch failed", {
          cause: Object.assign(new Error(), { code: "ECONNREFUSED" }),
        }),
        "remote/offline",
      ],
    ] as const) {
      const fetchMock = t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
        if (url === `${modernPeer.origin}/api/ch/v1/snapshot`) return Promise.reject(failure);
        return realFetch(url, init);
      });
      try {
        await assert.rejects(remoteSessions.read(modernSessionId, true), { code });
        assert.deepEqual(initialView.log.projections.nativeConnection, { state: "connected" });
        assert.equal(
          (initialView.log.projections.remoteHistoryError as { code: string }).code,
          code,
        );
      } finally {
        fetchMock.mock.restore();
      }
    }
  } finally {
    warnMock.mock.restore();
  }
  assert.ok(
    warnings.some(
      (entry) =>
        entry[0] === "[remote-sessions] peer history read failed:" &&
        entry[1] === modernHostId &&
        entry[2] === "remote/offline" &&
        (entry[3] as { causeCode?: string } | undefined)?.causeCode === "ECONNREFUSED",
    ),
    "readPeer failure should emit a sanitized server warning with hostId, code, and details",
  );
  assert.equal(
    JSON.stringify(warnings).includes(modernPeer.token),
    false,
    "readPeer warning logs must never include peer tokens",
  );
  const retried = await remoteSessions.read(modernSessionId, true);
  assert.equal(retried.log.projections.remoteHistoryError, null);

  // -------------------------------------------------------------------------
  // 1. Existing Peer thread: upload PNG -> submit -> session/attachment -> /api/remote-peer/file
  // -------------------------------------------------------------------------
  const existingUploadRes = await fetch(
    `${hubHttp.origin}/api/session/uploadFileBinary?${new URLSearchParams({
      sessionId: modernSessionId,
      name: "shot.png",
      imageMediaType: "image/png",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: PNG_BYTES,
    },
  );
  assert.equal(existingUploadRes.status, 200);
  const existingUpload = c.remotePeerUploadResultSchema.parse(await existingUploadRes.json());
  assert.equal(existingUpload.ok, true);
  assert.equal(modernPeer.uploadLengths.at(-1), String(PNG_BYTES.length));

  const emptyUpload = await fetch(
    `${hubHttp.origin}/api/session/uploadFileBinary?${new URLSearchParams({ sessionId: modernSessionId })}`,
    { method: "POST", headers: { "content-type": "application/octet-stream" }, body: "" },
  );
  const emptyResult = c.remotePeerUploadResultSchema.parse(await emptyUpload.json());
  assert.ok(emptyResult.ok);
  assert.equal(emptyResult.value.file.bytes, 0);
  assert.equal(modernPeer.uploadLengths.at(-1), "0");

  const existingPromptRes = await hubRpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: modernSessionId,
        requestId: "req-existing-1",
        mode: "queue",
        sendWhenIdle: true,
        content: [
          { type: "file", receiptId: existingUpload.value.receiptId },
          { type: "text", text: "Please inspect this screenshot" },
        ],
      },
    },
  });
  assert.deepEqual(existingPromptRes, { ok: true, value: { accepted: true } });
  assert.equal(modernPeer.promptHistory.length, 1);

  // Refresh view so placeholder projector runs on the newly recorded user image message
  const view = await remoteSessions.read(modernSessionId, true);
  const userEvent = view.log.events.find((event) => event.type === "user/message");
  const projectedImagePart = (
    userEvent?.data as {
      content?: Array<{ type?: string; attachment?: { attachmentId: string; width: number } }>;
    }
  )?.content?.find((part) => part.type === "image");
  const projectedAttachmentId = defined(projectedImagePart?.attachment?.attachmentId);
  assert.ok(projectedAttachmentId.startsWith("peer-image:"));
  // Placeholder width before readAttachment is 64
  assert.equal(projectedImagePart?.attachment?.width, 64);

  // Read full image via session/attachment RPC (fetches real bytes from Peer)
  const attachmentRes = await hubRpc.dispatch("session/attachment", {
    args: {
      request: {
        sessionId: modernSessionId,
        attachmentId: projectedAttachmentId,
      },
    },
  });
  assert.ok(attachmentRes.ok, JSON.stringify(attachmentRes));
  const attachmentValue = attachmentRes.value as {
    attachment: { attachmentId: string; width: number; height: number; mediaType: string };
    data: string;
  };
  assert.equal(attachmentValue.attachment.attachmentId, projectedAttachmentId);
  assert.equal(attachmentValue.attachment.width, 32);
  assert.equal(attachmentValue.attachment.height, 24);
  assert.equal(attachmentValue.attachment.mediaType, "image/png");
  assert.equal(attachmentValue.data, PNG);

  // Preview workspace image via GET & HEAD /api/remote-peer/file
  const previewUrl = `${hubHttp.origin}${c.REMOTE_PEER_FILE_PROXY_PATH}?${new URLSearchParams({
    sessionId: modernSessionId,
    path: "sub/screenshot.png",
  })}`;
  const previewGet = await fetch(previewUrl);
  assert.equal(previewGet.status, 200);
  assert.equal(previewGet.headers.get("content-type"), "image/png");
  assert.equal(previewGet.headers.get("cache-control"), "private, max-age=300, must-revalidate");
  assert.equal(previewGet.headers.get("x-content-type-options"), "nosniff");
  assert.equal(previewGet.headers.get("content-security-policy"), "sandbox; default-src 'none'");
  assert.deepEqual(Buffer.from(await previewGet.arrayBuffer()), PNG_BYTES);
  const etag = defined(previewGet.headers.get("etag") ?? undefined);
  const revalidated = await fetch(previewUrl, { headers: { "if-none-match": etag } });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers.get("etag"), etag);
  assert.equal(revalidated.headers.get("cache-control"), previewGet.headers.get("cache-control"));
  assert.equal(revalidated.headers.get("x-content-type-options"), "nosniff");
  assert.equal(revalidated.headers.get("content-security-policy"), "sandbox; default-src 'none'");
  assert.equal((await revalidated.arrayBuffer()).byteLength, 0);

  const previewHead = await fetch(previewUrl, { method: "HEAD" });
  assert.equal(previewHead.status, 200);
  assert.equal(previewHead.headers.get("content-type"), "image/png");
  assert.equal((await previewHead.arrayBuffer()).byteLength, 0);

  // Outside workspace raster image previews via /api/remote-peer/file; non-images and invalid sessionIds are rejected with 404
  const outsidePreview = await fetch(
    `${hubHttp.origin}${c.REMOTE_PEER_FILE_PROXY_PATH}?${new URLSearchParams({
      sessionId: modernSessionId,
      path: join(outside, "secret.png"),
    })}`,
  );
  assert.equal(outsidePreview.status, 200);
  assert.equal(outsidePreview.headers.get("content-type"), "image/png");
  assert.equal(
    outsidePreview.headers.get("content-security-policy"),
    "sandbox; default-src 'none'",
  );
  assert.deepEqual(Buffer.from(await outsidePreview.arrayBuffer()), PNG_BYTES);

  const outsideTextPreview = await fetch(
    `${hubHttp.origin}${c.REMOTE_PEER_FILE_PROXY_PATH}?${new URLSearchParams({
      sessionId: modernSessionId,
      path: join(outside, "notes.txt"),
    })}`,
  );
  assert.equal(outsideTextPreview.status, 404);

  for (const badSessionId of [
    "local-thread-1",
    "web-remote:invalid",
    remoteSessionId("remote-peer:unknown", "t1"),
  ]) {
    const res = await fetch(
      `${hubHttp.origin}${c.REMOTE_PEER_FILE_PROXY_PATH}?${new URLSearchParams({
        sessionId: badSessionId,
        path: "sub/screenshot.png",
      })}`,
    );
    assert.equal(res.status, 404, `expected 404 for ${badSessionId}`);
  }

  // -------------------------------------------------------------------------
  // 2. Peer draft: upload file -> attachment-only first message succeeds (create + scope bind + prompt)
  // -------------------------------------------------------------------------
  const modernWorkspace = defined(
    hubWorkspaces.list().find((ws) => ws.remote?.hostId === modernHostId),
  );
  const createdDraft1 = await hubRpc.dispatch("session/create", {
    args: { request: { workspaceId: modernWorkspace.workspaceId } },
  });
  assert.ok(createdDraft1.ok);
  const draft1Id = (createdDraft1.value as { sessionId: string }).sessionId;

  const draft1Proj = await hubRpc.dispatch("session/projections", {
    args: { request: { sessionId: draft1Id } },
  });
  assert.ok(draft1Proj.ok);
  const draft1Values = (draft1Proj.value as { values: Record<string, unknown> }).values;
  assert.deepEqual(draft1Values.attachmentInput, { enabled: true });
  assert.deepEqual(draft1Values.imageLimits, WEB_IMAGE_LIMITS);
  assert.equal((draft1Values.remoteHost as { filePreview?: boolean }).filePreview, true);

  const draft1UploadRes = await fetch(
    `${hubHttp.origin}/api/session/uploadFileBinary?${new URLSearchParams({
      sessionId: draft1Id,
      name: "notes.txt",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from("draft attachment contents"));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit & { duplex: "half" },
  );
  assert.equal(draft1UploadRes.status, 200);
  const draft1Upload = c.remotePeerUploadResultSchema.parse(await draft1UploadRes.json());
  assert.equal(draft1Upload.ok, true);
  assert.equal(modernPeer.uploadLengths.at(-1), undefined);

  const boundEvents: Array<[string, string]> = [];
  const originalEmit = hubEvents.emit.bind(hubEvents);
  hubEvents.emit = (event: string, ...args: unknown[]) => {
    if (event === "codexhost/session-bound") {
      boundEvents.push([String(args[0]), String(args[1])]);
    }
    originalEmit(event, ...args);
  };

  // Attachment-only first turn (no text part) is permitted
  const draft1Prompt = await hubRpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: draft1Id,
        requestId: "req-draft-1",
        content: [{ type: "file", receiptId: draft1Upload.value.receiptId }],
      },
    },
  });
  assert.deepEqual(draft1Prompt, { ok: true, value: { accepted: true } });
  const draft1Bound = defined(boundEvents.find(([from]) => from === draft1Id));
  assert.ok(draft1Bound[1].startsWith("web-remote:"));
  assert.equal(modernPeer.promptHistory.length, 2);

  // -------------------------------------------------------------------------
  // 3. Draft creation succeeds, first prompt fails -> retry on canonical session reuses scope
  // -------------------------------------------------------------------------
  const createdDraft2 = await hubRpc.dispatch("session/create", {
    args: { request: { workspaceId: modernWorkspace.workspaceId } },
  });
  assert.ok(createdDraft2.ok);
  const draft2Id = (createdDraft2.value as { sessionId: string }).sessionId;

  const draft2UploadRes = await fetch(
    `${hubHttp.origin}/api/session/uploadFileBinary?${new URLSearchParams({
      sessionId: draft2Id,
      name: "retry.txt",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.from("retry me after first prompt failure"),
    },
  );
  assert.equal(draft2UploadRes.status, 200);
  const draft2Upload = c.remotePeerUploadResultSchema.parse(await draft2UploadRes.json());
  assert.equal(draft2Upload.ok, true);
  assert.equal(
    modernPeer.uploadLengths.at(-1),
    String(Buffer.byteLength("retry me after first prompt failure")),
  );

  failNextPromptCount = 1;
  const failedFirstPrompt = await hubRpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: draft2Id,
        requestId: "req-draft-2-attempt-1",
        content: [
          { type: "file", receiptId: draft2Upload.value.receiptId },
          { type: "text", text: "first try" },
        ],
      },
    },
  });
  assert.equal(failedFirstPrompt.ok, false);
  assert.equal(failedFirstPrompt.error.code, "remote/transient-error");

  // Draft already bound to canonical session ID
  const draft2Bound = defined(boundEvents.find(([from]) => from === draft2Id));
  const canonicalDraft2Id = draft2Bound[1];

  // Retrying on the canonical session carries the retained scope so the receipt still resolves!
  const retryPrompt = await hubRpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: canonicalDraft2Id,
        requestId: "req-draft-2-attempt-2",
        mode: "queue",
        content: [
          { type: "file", receiptId: draft2Upload.value.receiptId },
          { type: "text", text: "second try" },
        ],
      },
    },
  });
  assert.deepEqual(retryPrompt, { ok: true, value: { accepted: true } });
  assert.equal(modernPeer.promptHistory.length, 3);

  // -------------------------------------------------------------------------
  // 4. Legacy Peer without capabilities.attachments: upload, file prompt, attachment read, preview rejected
  // -------------------------------------------------------------------------
  const legacyUploadRes = await fetch(
    `${hubHttp.origin}/api/session/uploadFileBinary?${new URLSearchParams({
      sessionId: legacySessionId,
      name: "nope.png",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: PNG_BYTES,
    },
  );
  assert.equal(legacyUploadRes.status, 200);
  const legacyUploadBody = c.remotePeerUploadResultSchema.parse(await legacyUploadRes.json());
  assert.equal(legacyUploadBody.ok, false);
  assert.equal(legacyUploadBody.error.code, "remote/attachments-unsupported");

  const legacyFilePrompt = await hubRpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: legacySessionId,
        content: [{ type: "file", receiptId: "rcpt-x" }],
      },
    },
  });
  assert.equal(legacyFilePrompt.ok, false);
  assert.equal(legacyFilePrompt.error.code, "remote/attachments-unsupported");

  const legacyAttachmentRead = await hubRpc.dispatch("session/attachment", {
    args: {
      request: {
        sessionId: legacySessionId,
        attachmentId: "peer-image:abc",
      },
    },
  });
  assert.equal(legacyAttachmentRead.ok, false);
  assert.equal(legacyAttachmentRead.error.code, "remote/attachments-unsupported");

  const legacyPreview = await fetch(
    `${hubHttp.origin}${c.REMOTE_PEER_FILE_PROXY_PATH}?${new URLSearchParams({
      sessionId: legacySessionId,
      path: "sub/screenshot.png",
    })}`,
  );
  assert.equal(legacyPreview.status, 404);

  // Legacy Peer draft also reports attachmentInput disabled and rejects upload
  const legacyWorkspaceEntry = defined(
    hubWorkspaces.list().find((ws) => ws.remote?.hostId === legacyHostId),
  );
  const createdLegacyDraft = await hubRpc.dispatch("session/create", {
    args: { request: { workspaceId: legacyWorkspaceEntry.workspaceId } },
  });
  assert.ok(createdLegacyDraft.ok);
  const legacyDraftId = (createdLegacyDraft.value as { sessionId: string }).sessionId;
  const legacyDraftProj = await hubRpc.dispatch("session/projections", {
    args: { request: { sessionId: legacyDraftId } },
  });
  assert.ok(legacyDraftProj.ok);
  const legacyDraftValues = (legacyDraftProj.value as { values: Record<string, unknown> }).values;
  assert.deepEqual(legacyDraftValues.attachmentInput, { enabled: false });
  assert.equal((legacyDraftValues.remoteHost as { filePreview?: boolean }).filePreview, false);

  // -------------------------------------------------------------------------
  // 5. Desktop remote session: upload, file prompt, preview rejected
  // -------------------------------------------------------------------------
  const desktopUploadRes = await fetch(
    `${hubHttp.origin}/api/session/uploadFileBinary?${new URLSearchParams({
      sessionId: desktopSessionId,
      name: "desk.png",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: PNG_BYTES,
    },
  );
  assert.equal(desktopUploadRes.status, 200);
  const desktopUploadBody = c.remotePeerUploadResultSchema.parse(await desktopUploadRes.json());
  assert.equal(desktopUploadBody.ok, false);
  assert.equal(desktopUploadBody.error.code, "remote/attachments-unsupported");

  const desktopFilePrompt = await hubRpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: desktopSessionId,
        content: [{ type: "file", receiptId: "rcpt-desktop" }],
      },
    },
  });
  assert.equal(desktopFilePrompt.ok, false);
  assert.equal(desktopFilePrompt.error.code, "remote/attachments-unsupported");

  const desktopPreview = await fetch(
    `${hubHttp.origin}${c.REMOTE_PEER_FILE_PROXY_PATH}?${new URLSearchParams({
      sessionId: desktopSessionId,
      path: "screenshot.png",
    })}`,
  );
  assert.equal(desktopPreview.status, 404);

  // Desktop SSH uses the file transport only for a Thread in its own catalog.
  const files = new RemotePeerWorkspaceFiles(remoteSessions);
  const target = await files.resolveTarget(sshId);
  assert.equal(target.kind, "peer");
  assert.equal(target.threadId, "existing-1");
  assert.equal(target.canonicalId, sshId);
  for (const unknown of [
    remoteSessionId(sshHostId, "missing"),
    remoteSessionId("remote-ssh-discovered:other", "existing-1"),
  ]) {
    assert.equal((await files.resolveTarget(unknown)).kind, "error");
    await assert.rejects(
      remoteSessions.uploadFile(
        unknown,
        (async function* () {
          yield PNG_BYTES;
        })(),
        "bad.png",
      ),
    );
  }
  const uploaded = await remoteSessions.uploadFile(
    sshId,
    (async function* () {
      yield PNG_BYTES;
    })(),
    "截图.png",
    "image/png",
    PNG_BYTES.length,
  );
  const document = await remoteSessions.uploadFile(
    sshId,
    (async function* () {
      yield Buffer.from("document");
    })(),
    "双向 测试.txt",
  );
  const sendSsh = (queued = true) =>
    hubRpc.dispatch("session/prompt", {
      args: {
        request: {
          sessionId: sshId,
          ...(queued ? { mode: "queue", sendWhenIdle: true } : {}),
          content: [
            { type: "file", receiptId: uploaded.receiptId },
            { type: "file", receiptId: document.receiptId },
            { type: "text", text: "SSH upload" },
          ],
        },
      },
    });
  // The catalog still reports the upload connection, but Desktop has already reconnected.
  sshReplyEpoch = "reconnected";
  const idle = await sendSsh();
  supportsDelivery = true;
  const queued = await sendSsh();
  const direct = await sendSsh(false);
  assert.equal(sshPrompts.length, 0, "No attachment may reach the reconnected Desktop");
  for (const result of [idle, queued, direct]) {
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "session/attachment-invalid");
    assert.deepEqual(result.error.details, { reason: "FILE_NOT_STAGED" });
  }
  sshReplyEpoch = "ssh-epoch";
  supportsDelivery = false;
  const [submitted, duplicate] = await Promise.all([sendSsh(), sendSsh()]);
  assert.deepEqual(submitted, { ok: true, value: { accepted: true } });
  assert.equal(sshPrompts.length, 1);
  assert.equal(duplicate.ok, false);
  assert.equal((await sendSsh()).ok, false);
  assert.match(
    sshPrompts[0]!,
    /双向 测试\.txt: \/home\/example\/web\/attachments\/files\/[a-f0-9]{64}\/双向 测试\.txt/,
  );
  assert.match(
    sshPrompts[0]!,
    /\/home\/example\/web\/attachments\/images\/[a-f0-9]{64}\.png\nImage attachment: true/,
  );
  assert.ok(sshPrompts[0]!.endsWith("SSH upload"));

  // The new Thread has no rollout on the file service. Desktop alone must receive the first turn.
  const sshWorkspace = defined(
    hubWorkspaces.list().find((w) => w.remote?.hostId === sshHostId && w.title === "Build Project"),
  );
  const created = await hubRpc.dispatch("session/create", {
    args: { request: { workspaceId: sshWorkspace.workspaceId } },
  });
  assert.ok(created.ok);
  const draftId = (created.value as { sessionId: string }).sessionId;
  const staged = await remoteSessions.uploadFile(
    draftId,
    (async function* () {
      yield Buffer.from("first");
    })(),
    "first.txt",
  );
  const sendDraft = (sessionId: string) =>
    hubRpc.dispatch("session/prompt", {
      args: { request: { sessionId, content: [{ type: "file", receiptId: staged.receiptId }] } },
    });
  assert.equal((await sendDraft(sshId)).ok, false);
  assert.deepEqual(await sendDraft(draftId), { ok: true, value: { accepted: true } });
  assert.equal(
    remoteSessions.resolveDraftCanonicalId(draftId).canonicalId,
    remoteSessionId(sshHostId, "new-ssh"),
  );
  assert.equal(sshPrompts.length, 2);
  assert.match(sshPrompts[1]!, /first\.txt: \/home\/example\/web\/attachments\/files\//);

  // -------------------------------------------------------------------------
  // 6. Encoded image part (type: "image") rejected as REMOTE_ENCODED_IMAGE_UNSUPPORTED
  // -------------------------------------------------------------------------
  const encodedOnExisting = await hubRpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: modernSessionId,
        content: [{ type: "image", mediaType: "image/png", data: PNG }],
      },
    },
  });
  assert.equal(encodedOnExisting.ok, false);
  assert.equal(encodedOnExisting.error.code, "session/attachment-invalid");
  assert.equal(
    (encodedOnExisting.error.details as { reason?: string }).reason,
    "REMOTE_ENCODED_IMAGE_UNSUPPORTED",
  );

  const createdDraft3 = await hubRpc.dispatch("session/create", {
    args: { request: { workspaceId: modernWorkspace.workspaceId } },
  });
  assert.ok(createdDraft3.ok);
  const draft3Id = (createdDraft3.value as { sessionId: string }).sessionId;
  const encodedOnDraft = await hubRpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: draft3Id,
        content: [{ type: "image", mediaType: "image/png", data: PNG }],
      },
    },
  });
  assert.equal(encodedOnDraft.ok, false);
  assert.equal(encodedOnDraft.error.code, "session/attachment-invalid");
  assert.equal(
    (encodedOnDraft.error.details as { reason?: string }).reason,
    "REMOTE_ENCODED_IMAGE_UNSUPPORTED",
  );
});
