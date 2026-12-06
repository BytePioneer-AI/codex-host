import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { describe, it } from "node:test";
import { EventEmitter } from "node:events";
import { WebSocketServer } from "ws";
import { createDshStreamUplink } from "@codexhost/dsh-web-backend/stream-input";
import {
  attachPeerTerminalsMux,
  formatPeerWorkspaceTerminalScope,
  parsePeerWorkspaceTerminalScope,
  PEER_TERMINALS_HEADER,
  servePeerTerminalsRpc,
  type PeerTerminalsDsh,
} from "../src/peer-terminals-http.ts";
import {
  RemotePeerTerminals,
  type PeerTerminalEndpoint,
  type RemoteTerminalSessionResolver,
} from "../src/remote-peer-terminals.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import type { StreamSink } from "../src/transport.ts";

interface MockResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
}

function createMockRequest(method = "POST"): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage;
  req.method = method;
  req.headers = { "content-type": "application/json" };
  req.complete = true;
  return req;
}

function createMockResponse(): { res: ServerResponse; done: Promise<MockResponse> } {
  let resolveDone!: (value: MockResponse) => void;
  const done = new Promise<MockResponse>((resolve) => {
    resolveDone = resolve;
  });
  const headers: Record<string, string | string[]> = {};
  const chunks: Buffer[] = [];
  let status = 200;
  let headersSent = false;
  let ended = false;
  const res = new EventEmitter() as ServerResponse;
  Object.defineProperties(res, {
    destroyed: { get: () => false },
    writableEnded: { get: () => ended },
    headersSent: { get: () => headersSent },
  });
  res.setHeader = ((name: string, value: string | number | readonly string[]) => {
    headers[name.toLowerCase()] = Array.isArray(value) ? [...value] : String(value);
    return res;
  }) as ServerResponse["setHeader"];
  res.writeHead = ((code: number, hdrs?: Record<string, string>) => {
    status = code;
    headersSent = true;
    if (hdrs) {
      for (const [k, v] of Object.entries(hdrs)) {
        headers[k.toLowerCase()] = v;
      }
    }
    return res;
  }) as ServerResponse["writeHead"];
  res.end = ((chunk?: string | Buffer) => {
    if (chunk !== undefined) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    ended = true;
    resolveDone({ status, headers, body: Buffer.concat(chunks).toString("utf8") });
    return res;
  }) as ServerResponse["end"];
  return { res, done };
}

function createMockSink(withInput = true) {
  const pushed: unknown[] = [];
  let ended = false;
  let failed: { code: string; message: string; details?: object } | undefined;
  let closed = false;
  const closeListeners: Array<() => void> = [];
  const uplink = withInput
    ? createDshStreamUplink(64 * 1024, "terminal/attach", (failure) => {
        failed = failure;
      })
    : undefined;

  const triggerClose = () => {
    if (closed) return;
    closed = true;
    void uplink?.return();
    for (const listener of closeListeners.splice(0)) listener();
  };

  const sink: StreamSink = {
    id: "browser-stream-1",
    ...(uplink
      ? {
          input: {
            items: uplink,
            window: { maxBytes: 64 * 1024, frameOverheadBytes: 40 },
          },
        }
      : {}),
    get closed() {
      return closed;
    },
    push(value) {
      if (!closed) pushed.push(value);
    },
    end() {
      if (closed) return;
      ended = true;
      triggerClose();
    },
    fail(code, message, details) {
      if (closed) return;
      failed = { code, message, ...(details ? { details } : {}) };
      triggerClose();
    },
    onClose(listener) {
      if (closed) listener();
      else closeListeners.push(listener);
    },
  };

  return {
    sink,
    pushed,
    uplink,
    get ended() {
      return ended;
    },
    get failed() {
      return failed;
    },
    close: triggerClose,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function startPeerTerminalServer(options: {
  token: string;
  enabled?: boolean;
  knownScopes: Record<string, string>;
  dsh: PeerTerminalsDsh;
}): Promise<{ server: Server; origin: string; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ noServer: true });
  const deps = {
    enabled: options.enabled ?? true,
    dsh: options.dsh,
    resolveTerminalWorkspaceRoot: (scopeId: string) => options.knownScopes[scopeId],
  };

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${options.token}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/api/peer/v1/terminals/rpc") {
      void servePeerTerminalsRpc(req, res, deps);
      return;
    }
    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket, head) => {
    if (req.headers.authorization !== `Bearer ${options.token}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (req.url === "/api/peer/v1/terminals/mux") {
      wss.handleUpgrade(req, socket, head, (ws) => attachPeerTerminalsMux(ws, deps));
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const origin = `http://127.0.0.1:${String(address.port)}`;
  return {
    server,
    origin,
    close: async () => {
      for (const client of wss.clients) client.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("remote peer terminals", () => {
  it("formats and parses peer workspace terminal scopes safely", () => {
    const scope = formatPeerWorkspaceTerminalScope("ws_demo-1", "abc-123");
    assert.equal(scope, "peer-workspace:ws_demo-1:abc-123");
    assert.deepEqual(parsePeerWorkspaceTerminalScope(scope!), {
      workspaceId: "ws_demo-1",
      draftKey: "abc-123",
    });
    assert.equal(parsePeerWorkspaceTerminalScope("peer-workspace:../escape:key"), undefined);
    assert.equal(parsePeerWorkspaceTerminalScope("local-thread-1"), undefined);
  });

  it("resolves local, unsupported, offline, upgrade-required, session, and draft targets", () => {
    const connectedPeer: PeerTerminalEndpoint = {
      record: {
        peerId: "ubuntu",
        name: "Ubuntu",
        origin: "http://127.0.0.1:4123",
        token: "secret",
        transportKind: "lan",
        enabled: true,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      state: "connected",
      manifest: {
        version: "0.36.0",
        platform: "linux",
        hostname: "ubuntu-box",
        epoch: "ep-1",
        projects: [],
        capabilities: { terminals: 1 },
      },
    };
    const oldPeer: PeerTerminalEndpoint = {
      ...connectedPeer,
      record: { ...connectedPeer.record, peerId: "old" },
      manifest: { ...connectedPeer.manifest!, capabilities: { workspaceFiles: 1 } },
    };
    const offlinePeer: PeerTerminalEndpoint = {
      ...connectedPeer,
      record: { ...connectedPeer.record, peerId: "offline" },
      state: "offline",
    };

    const resolver: RemoteTerminalSessionResolver = {
      resolveDraftCanonicalId: (sessionId) => {
        if (sessionId === "web-remote:draft-1111") {
          return { isDraft: true, hostId: "remote-peer:ubuntu", projectId: "proj-1" };
        }
        if (sessionId === "web-remote:draft-committed") {
          return {
            isDraft: true,
            hostId: "remote-peer:ubuntu",
            projectId: "proj-1",
            canonicalId: remoteSessionId("remote-peer:ubuntu", "thread-99"),
          };
        }
        return { isDraft: false };
      },
      peerClient: (hostId) => {
        if (hostId === "remote-peer:ubuntu") return connectedPeer;
        if (hostId === "remote-peer:old") return oldPeer;
        if (hostId === "remote-peer:offline") return offlinePeer;
        return undefined;
      },
    };

    const terminals = new RemotePeerTerminals(resolver);

    assert.deepEqual(terminals.resolveTarget("local-session-1"), { kind: "local" });

    const desktopRemote = terminals.resolveTarget("remote-control:abc");
    assert.equal(desktopRemote.kind, "error");
    assert.equal(desktopRemote.code, "terminal/unavailable");

    const upgradeReq = terminals.resolveTarget(remoteSessionId("remote-peer:old", "t1"));
    assert.equal(upgradeReq.kind, "error");
    assert.equal(upgradeReq.details.reason, "upgrade-required");

    const offline = terminals.resolveTarget(remoteSessionId("remote-peer:offline", "t1"));
    assert.equal(offline.kind, "error");
    assert.equal(offline.code, "remote/offline");

    const sessionTarget = terminals.resolveTarget(
      remoteSessionId("remote-peer:ubuntu", "thread-42"),
    );
    assert.equal(sessionTarget.kind, "peer");
    assert.equal(sessionTarget.peerScopeId, "thread-42");

    const draftTarget = terminals.resolveTarget("web-remote:draft-1111");
    assert.equal(draftTarget.kind, "peer");
    assert.equal(draftTarget.peerScopeId, "peer-workspace:proj-1:1111");

    const committedDraftTarget = terminals.resolveTarget("web-remote:draft-committed");
    assert.equal(committedDraftTarget.kind, "peer");
    assert.equal(committedDraftTarget.peerScopeId, "thread-99");
  });

  it("forwards unary terminal RPCs (agentId and sessionId) and enforces Peer whitelists end-to-end", async () => {
    const receivedRpcCalls: Array<{
      url: string | undefined;
      method: string;
      args: Record<string, unknown>;
    }> = [];
    const peerDsh: PeerTerminalsDsh = {
      async handleApiRequest(req, body, response) {
        const parsed = JSON.parse(body) as {
          rpcId: string;
          method: string;
          payload?: { args?: Record<string, unknown> };
        };
        const args = parsed.payload?.args ?? {};
        receivedRpcCalls.push({ url: req.url, method: parsed.method, args });
        const value =
          parsed.method === "terminal/environment"
            ? {
                cwd: "/home/dev/project",
                maxInputBytes: 65536,
                maxBufferedBytes: 2097152,
                maxCols: 500,
                maxRows: 200,
                scrollback: 1000,
              }
            : parsed.method === "terminal/list"
              ? []
              : { ok: true };
        const payload = Buffer.from(
          JSON.stringify({
            type: "server-response",
            rpcId: parsed.rpcId,
            result: { ok: true, value },
          }),
        );
        response
          .writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": String(payload.byteLength),
          })
          .end(payload);
        return true;
      },
      stream: () => false,
    };

    const peerServer = await startPeerTerminalServer({
      token: "peer-secret",
      knownScopes: {
        "thread-42": "/home/dev/project",
        "peer-workspace:proj-1:draft1": "/home/dev/project",
      },
      dsh: peerDsh,
    });

    try {
      const peerEndpoint: PeerTerminalEndpoint = {
        record: {
          peerId: "ubuntu",
          name: "Ubuntu",
          origin: peerServer.origin,
          token: "peer-secret",
          transportKind: "lan",
          enabled: true,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        state: "connected",
        manifest: {
          version: "0.36.0",
          platform: "linux",
          hostname: "ubuntu-box",
          epoch: "ep-1",
          projects: [],
          capabilities: { terminals: 1 },
        },
        outboundFetchOptions: () => ({ allowLoopback: true }),
      };

      const terminals = new RemotePeerTerminals({
        resolveDraftCanonicalId: (sessionId) =>
          sessionId === "web-remote:draft-draft1"
            ? { isDraft: true, hostId: "remote-peer:ubuntu", projectId: "proj-1" }
            : { isDraft: false },
        peerClient: (hostId) => (hostId === "remote-peer:ubuntu" ? peerEndpoint : undefined),
      });

      // 1) terminal/environment rewrites agentId
      const envResp = createMockResponse();
      const envHandled = await terminals.handleApiRequest(
        createMockRequest(),
        JSON.stringify({
          type: "client-request",
          rpcId: "rpc-env-1",
          method: "terminal/environment",
          payload: { args: { agentId: remoteSessionId("remote-peer:ubuntu", "thread-42") } },
        }),
        envResp.res,
      );
      assert.equal(envHandled, true);
      const envDone = await envResp.done;
      assert.equal(envDone.status, 200);
      const envJson = JSON.parse(envDone.body) as {
        rpcId: string;
        result: { ok: boolean; value: { cwd: string } };
      };
      assert.equal(envJson.rpcId, "rpc-env-1");
      assert.equal(envJson.result.ok, true);
      assert.equal(envJson.result.value.cwd, "/home/dev/project");
      assert.equal(receivedRpcCalls[0]?.url, "/api/terminal/environment");
      assert.equal(receivedRpcCalls[0]?.args.agentId, "thread-42");

      // 2) terminal/list rewrites sessionId (draft workspace scope)
      const listResp = createMockResponse();
      const listHandled = await terminals.handleApiRequest(
        createMockRequest(),
        JSON.stringify({
          type: "client-request",
          rpcId: "rpc-list-1",
          method: "terminal/list",
          payload: { args: { sessionId: "web-remote:draft-draft1" } },
        }),
        listResp.res,
      );
      assert.equal(listHandled, true);
      const listDone = await listResp.done;
      const listJson = JSON.parse(listDone.body) as { result: { ok: boolean; value: unknown[] } };
      assert.equal(listJson.result.ok, true);
      assert.deepEqual(listJson.result.value, []);
      assert.equal(receivedRpcCalls[1]?.url, "/api/terminal/list");
      assert.equal(receivedRpcCalls[1]?.args.sessionId, "peer-workspace:proj-1:draft1");

      // 3) Local session is not intercepted
      const localResp = createMockResponse();
      const localHandled = await terminals.handleApiRequest(
        createMockRequest(),
        JSON.stringify({
          type: "client-request",
          rpcId: "rpc-local-1",
          method: "terminal/environment",
          payload: { args: { agentId: "local-thread-1" } },
        }),
        localResp.res,
      );
      assert.equal(localHandled, false);

      // 4) Direct Peer endpoint rejects non-whitelisted method and nested remote scope
      const forbiddenRes = await fetch(`${peerServer.origin}/api/peer/v1/terminals/rpc`, {
        method: "POST",
        headers: {
          authorization: "Bearer peer-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "client-request",
          rpcId: "rpc-bad-1",
          method: "workspaceFiles/read",
          payload: { args: { agentId: "thread-42" } },
        }),
      });
      assert.equal(forbiddenRes.status, 403);
      assert.equal(forbiddenRes.headers.get(PEER_TERMINALS_HEADER), "1");
    } finally {
      await peerServer.close();
    }
  });

  it("relays bidirectional terminal/attach and terminal/retain streams over WebSocket end-to-end", async () => {
    const receivedInputs: unknown[] = [];
    let peerStreamClosed = false;

    const peerDsh: PeerTerminalsDsh = {
      handleApiRequest: async () => false,
      stream(endpoint, args, sink) {
        if (endpoint === "terminal/retain") {
          assert.equal(args.sessionId, "thread-42");
          sink.push({ type: "retained" });
          return true;
        }
        if (endpoint === "terminal/attach") {
          assert.equal(args.agentId, "thread-42");
          sink.onClose(() => {
            peerStreamClosed = true;
          });
          sink.push({
            type: "snapshot",
            sequence: 1,
            screen: "$ ",
            writable: true,
            info: {
              id: "term-1",
              title: "bash",
              shell: { path: "/bin/bash", args: [], name: "bash" },
              cwd: "/home/dev/project",
              cols: 80,
              rows: 24,
              state: "running",
              exitCode: null,
            },
          });
          void (async () => {
            if (!sink.input) return;
            for await (const item of sink.input.items) {
              receivedInputs.push(item);
              const cmd = item as { type: string; sequence: number; data?: string };
              sink.push({ type: "ack", sequence: cmd.sequence });
              if (cmd.type === "write" && cmd.data) {
                sink.push({ type: "output", sequence: 2, data: `echo:${cmd.data}` });
              }
            }
          })();
          return true;
        }
        return false;
      },
    };

    const peerServer = await startPeerTerminalServer({
      token: "peer-ws-secret",
      knownScopes: { "thread-42": "/home/dev/project" },
      dsh: peerDsh,
    });

    try {
      const peerEndpoint: PeerTerminalEndpoint = {
        record: {
          peerId: "ubuntu",
          name: "Ubuntu",
          origin: peerServer.origin,
          token: "peer-ws-secret",
          transportKind: "lan",
          enabled: true,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        state: "connected",
        manifest: {
          version: "0.36.0",
          platform: "linux",
          hostname: "ubuntu-box",
          epoch: "ep-1",
          projects: [],
          capabilities: { terminals: 1 },
        },
        outboundFetchOptions: () => ({ allowLoopback: true }),
      };

      const terminals = new RemotePeerTerminals({
        resolveDraftCanonicalId: () => ({ isDraft: false }),
        peerClient: (hostId) => (hostId === "remote-peer:ubuntu" ? peerEndpoint : undefined),
      });

      // Test terminal/retain
      const retainSink = createMockSink(false);
      assert.equal(
        terminals.handleStream(
          "terminal/retain",
          { sessionId: remoteSessionId("remote-peer:ubuntu", "thread-42"), id: "term-1" },
          retainSink.sink,
        ),
        true,
      );
      await waitFor(() => retainSink.pushed.length >= 1);
      assert.deepEqual(retainSink.pushed[0], { type: "retained" });

      // Test terminal/attach bidirectional flow
      const attachSink = createMockSink(true);
      assert.equal(
        terminals.handleStream(
          "terminal/attach",
          { agentId: remoteSessionId("remote-peer:ubuntu", "thread-42"), id: "term-1" },
          attachSink.sink,
        ),
        true,
      );
      await waitFor(() => attachSink.pushed.length >= 1);
      assert.equal((attachSink.pushed[0] as { type: string }).type, "snapshot");

      // Send uplink input from browser to Peer
      attachSink.uplink!.push({ type: "write", sequence: 1, data: "ls\n" }, 64);
      await waitFor(() => attachSink.pushed.length >= 3);
      assert.deepEqual(receivedInputs[0], { type: "write", sequence: 1, data: "ls\n" });
      assert.deepEqual(attachSink.pushed[1], { type: "ack", sequence: 1 });
      assert.deepEqual(attachSink.pushed[2], { type: "output", sequence: 2, data: "echo:ls\n" });

      // Closing browser stream propagates cancel to Peer
      attachSink.close();
      await waitFor(() => peerStreamClosed);
      assert.equal(peerStreamClosed, true);

      // dropPeer terminates remaining active retain stream
      terminals.dropPeer("remote-peer:ubuntu");
      assert.equal(retainSink.failed?.code, "remote/offline");
      terminals.close();
    } finally {
      await peerServer.close();
    }
  });
});
