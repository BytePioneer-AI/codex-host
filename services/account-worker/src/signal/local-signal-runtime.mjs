/**
 * Local Cloudflare Durable Object + WebSocket Hibernation + SQLite + Metrics simulator.
 *
 * Faithfully enforces Cloudflare WebSocket Hibernation invariants in Node.js tests:
 *  - Traps forbidden ws.accept() and ws.addEventListener() calls.
 *  - Enforces CF's 2,048-byte ws.serializeAttachment() structured-clone cap.
 *  - Handles WebSocketRequestResponsePair ("ping" -> "pong") WITHOUT waking the DO,
 *    updating ctx.getWebSocketAutoResponseTimestamp(ws).
 *  - Supports full DO instance eviction (hibernation cold restart) retaining only
 *    accepted WebSockets, serialized attachments, auto-response timestamps, and SQLite.
 *  - Supports deterministic clock, out-of-order delayed close delivery, DO RPC fault
 *    injection, and exact Worker / D1 / DO wakeup / auto-ping counters.
 */

import { DatabaseSync } from "node:sqlite";
import { createLocalEnvironment } from "../local-dev-server.mjs";
import { createSignalPrototypeHandler, UserSignalDO } from "../signal-prototype-entry.mjs";

const MAX_ATTACHMENT_BYTES = 2048;
const textEncoder = new TextEncoder();

export class LocalWebSocketRequestResponsePair {
  constructor(request, response) {
    this.request = String(request);
    this.response = String(response);
  }
}

function createDoSqlAdapter(sqliteDb, metrics) {
  return {
    exec(sql, ...bindings) {
      const trimmed = String(sql).trim();
      const isMulti =
        trimmed.includes(";") && trimmed.split(";").filter((s) => s.trim()).length > 1;
      if (isMulti && bindings.length === 0) {
        sqliteDb.exec(trimmed);
        return {
          toArray: () => [],
          one: () => {
            throw new Error("Expected one row");
          },
          [Symbol.iterator]: function* () {},
          rowsRead: 0,
          rowsWritten: 0,
        };
      }

      const stmt = sqliteDb.prepare(trimmed);
      if (/^\s*(select|pragma|with)\b/i.test(trimmed)) {
        metrics.doSqlReads += 1;
        const rows = stmt.all(...bindings).map((r) => ({ ...r }));
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`);
            return rows[0];
          },
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          rowsRead: rows.length,
          rowsWritten: 0,
        };
      }

      metrics.doSqlWrites += 1;
      const info = stmt.run(...bindings);
      const written = Number(info.changes ?? 0);
      return {
        toArray: () => [],
        one: () => {
          throw new Error("Statement returned no rows");
        },
        [Symbol.iterator]: function* () {},
        rowsRead: 0,
        rowsWritten: written,
      };
    },
  };
}

function createInstrumentedD1(baseD1, metrics) {
  function countSql(sql) {
    const text = String(sql);
    if (/^\s*(create|alter|drop)\b/i.test(text)) {
      metrics.d1DdlCalls += 1;
    }
    if (/^\s*(select|pragma|with)\b/i.test(text)) {
      metrics.d1Reads += 1;
    } else {
      metrics.d1Writes += 1;
    }
  }

  function wrapStatement(stmt) {
    return {
      bind(...params) {
        return wrapStatement(stmt.bind(...params));
      },
      async first(col) {
        countSql(stmt._sql);
        return stmt.first(col);
      },
      async all() {
        countSql(stmt._sql);
        return stmt.all();
      },
      async run() {
        countSql(stmt._sql);
        return stmt.run();
      },
      _raw: stmt,
      _sql: stmt._sql,
      _params: stmt._params,
    };
  }

  return {
    prepare(sql) {
      return wrapStatement(baseD1.prepare(sql));
    },
    async exec(sql) {
      // Faithfully emulate Cloudflare D1 `exec()` semantics: D1 splits SQL by newline and
      // executes each line independently, rejecting multi-line DDL with `incomplete input`.
      const lines = String(sql)
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("--"));
      for (const line of lines) {
        countSql(line);
        await baseD1.exec(line);
      }
    },
    async batch(statements) {
      metrics.d1BatchCalls += 1;
      for (const s of statements) countSql(s._sql);
      return baseD1.batch(statements.map((s) => s._raw ?? s));
    },
  };
}

function createSimulatedWebSocketPair({ getNowMs, onClientSend, onClientClose, onServerClose }) {
  const clientReceived = [];
  const clientMessageListeners = new Set();
  const clientCloseListeners = new Set();

  let serverAttachment = null;
  let serverClosed = false;
  let clientClosed = false;
  let closeInfo = null;
  let autoResponseTimestampMs = null;
  let failNextServerSend = false;

  const client = {
    get readyState() {
      return clientClosed ? 3 : 1;
    },
    get closeInfo() {
      return closeInfo;
    },
    get messages() {
      return clientReceived;
    },
    drainMessages() {
      return clientReceived.splice(0, clientReceived.length);
    },
    drainJsonMessages() {
      return this.drainMessages()
        .filter((m) => m !== "pong")
        .map((m) => JSON.parse(m));
    },
    onMessage(fn) {
      clientMessageListeners.add(fn);
      return () => clientMessageListeners.delete(fn);
    },
    onClose(fn) {
      clientCloseListeners.add(fn);
      return () => clientCloseListeners.delete(fn);
    },
    async send(data) {
      if (clientClosed || serverClosed) {
        throw new Error("WebSocket is closed");
      }
      return onClientSend(server, data);
    },
    async sendJson(obj) {
      return this.send(JSON.stringify(obj));
    },
    async close(code = 1000, reason = "") {
      if (clientClosed) return;
      clientClosed = true;
      closeInfo = { code, reason, initiator: "client" };
      for (const fn of clientCloseListeners) fn(closeInfo);
      await onClientClose(server, code, reason);
    },
    /**
     * Mark client closed locally WITHOUT delivering webSocketClose to DO yet.
     * Call deliverDeferredClose() later to simulate out-of-order stale close delivery.
     */
    closeWithoutDelivering(code = 1006, reason = "network_drop") {
      clientClosed = true;
      closeInfo = { code, reason, initiator: "client_deferred" };
      return async () => {
        await onClientClose(server, code, reason);
      };
    },
    failNextServerSend() {
      failNextServerSend = true;
    },
    _receiveFromServer(data) {
      if (clientClosed) return;
      clientReceived.push(data);
      for (const fn of clientMessageListeners) fn(data);
    },
    _closedByServer(code, reason) {
      if (clientClosed) return;
      clientClosed = true;
      closeInfo = { code, reason, initiator: "server" };
      for (const fn of clientCloseListeners) fn(closeInfo);
    },
  };

  const server = {
    get readyState() {
      return serverClosed ? 3 : 1;
    },
    accept() {
      throw new Error(
        "HIBERNATION_VIOLATION: ws.accept() is forbidden; use ctx.acceptWebSocket(ws)",
      );
    },
    addEventListener() {
      throw new Error(
        "HIBERNATION_VIOLATION: ws.addEventListener() is forbidden; use DO webSocketMessage/webSocketClose/webSocketError",
      );
    },
    serializeAttachment(value) {
      const encoded = JSON.stringify(value);
      const byteLen = textEncoder.encode(encoded).byteLength;
      if (byteLen > MAX_ATTACHMENT_BYTES) {
        throw new Error(
          `HIBERNATION_ATTACHMENT_TOO_LARGE: ${byteLen} bytes exceeds ${MAX_ATTACHMENT_BYTES}-byte CF limit`,
        );
      }
      serverAttachment = structuredClone(value);
    },
    deserializeAttachment() {
      return serverAttachment === null ? null : structuredClone(serverAttachment);
    },
    send(data) {
      if (serverClosed) throw new Error("Server WebSocket is closed");
      if (failNextServerSend) {
        failNextServerSend = false;
        throw new Error("Simulated server WebSocket send failure");
      }
      client._receiveFromServer(data);
    },
    close(code = 1000, reason = "") {
      if (serverClosed) return;
      serverClosed = true;
      onServerClose(server);
      client._closedByServer(code, reason);
    },
    _markAutoResponded() {
      autoResponseTimestampMs = getNowMs();
    },
    _getAutoResponseTimestamp() {
      return autoResponseTimestampMs === null ? null : new Date(autoResponseTimestampMs);
    },
    _deliverAutoResponse(text) {
      client._receiveFromServer(text);
    },
    _isClosed() {
      return serverClosed;
    },
    _markServerClosedFromClient() {
      serverClosed = true;
    },
  };

  return [client, server];
}

export async function createLocalSignalTestHarness({
  nowStart = 1_766_600_000_000,
  envOverrides = {},
  allowDevAuth = true,
} = {}) {
  let nowMs = nowStart;
  const signingKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]);
  const localEnv = createLocalEnvironment();

  const metrics = {
    workerRequests: 0,
    d1Reads: 0,
    d1Writes: 0,
    d1BatchCalls: 0,
    d1DdlCalls: 0,
    doWakeups: 0,
    autoRespondedPings: 0,
    hibernationEvictions: 0,
    doSqlReads: 0,
    doSqlWrites: 0,
    injectedRevokeFailures: 0,
  };

  const instrumentedDb = createInstrumentedD1(localEnv.DB, metrics);
  const doSlots = new Map();
  let remainingRevokeRpcFailures = 0;

  function getOrCreateSlot(doName) {
    let slot = doSlots.get(doName);
    if (slot) return slot;

    const doSqlite = new DatabaseSync(":memory:");
    const sqlAdapter = createDoSqlAdapter(doSqlite, metrics);
    const acceptedSockets = new Map(); // serverWs -> Set<tag>
    let autoResponsePair = null;

    const ctx = {
      id: { name: doName, toString: () => doName },
      storage: { sql: sqlAdapter },
      acceptWebSocket(serverWs, tags = []) {
        acceptedSockets.set(serverWs, new Set(Array.isArray(tags) ? tags : []));
      },
      getWebSockets(tag) {
        const list = [];
        for (const [ws, tagSet] of acceptedSockets.entries()) {
          if (ws._isClosed()) {
            acceptedSockets.delete(ws);
            continue;
          }
          if (tag === undefined || tagSet.has(tag)) {
            list.push(ws);
          }
        }
        return list;
      },
      setWebSocketAutoResponse(pair) {
        autoResponsePair = pair;
      },
      getWebSocketAutoResponse() {
        return autoResponsePair;
      },
      getWebSocketAutoResponseTimestamp(ws) {
        return ws._getAutoResponseTimestamp();
      },
    };

    const ensureInstance = () => {
      if (!slot.instance) {
        slot.env = {
          ...env,
          __SIGNAL_TEST_RUNTIME__: slot.runtimeOverrides,
        };
        slot.instance = new UserSignalDO(ctx, slot.env);
      }
      return slot.instance;
    };

    const runtimeOverrides = {
      now: () => nowMs,
      signingKeyPair,
      WebSocketRequestResponsePair: LocalWebSocketRequestResponsePair,
      createWebSocketPair() {
        return createSimulatedWebSocketPair({
          getNowMs: () => nowMs,
          async onClientSend(serverWs, data) {
            if (!acceptedSockets.has(serverWs) || serverWs._isClosed()) return;
            // Real CF Hibernation: auto-response does NOT wake DO!
            if (autoResponsePair && typeof data === "string" && data === autoResponsePair.request) {
              metrics.autoRespondedPings += 1;
              serverWs._markAutoResponded();
              serverWs._deliverAutoResponse(autoResponsePair.response);
              return;
            }
            metrics.doWakeups += 1;
            const inst = ensureInstance();
            await inst.webSocketMessage(serverWs, data);
          },
          async onClientClose(serverWs, code, reason) {
            if (!acceptedSockets.has(serverWs)) return;
            serverWs._markServerClosedFromClient();
            acceptedSockets.delete(serverWs);
            metrics.doWakeups += 1;
            const inst = ensureInstance();
            await inst.webSocketClose(serverWs, code, reason, true);
          },
          onServerClose(serverWs) {
            acceptedSockets.delete(serverWs);
          },
        });
      },
      createUpgradeResponse(clientSocket, headers) {
        return {
          status: 101,
          ok: false,
          headers: new Headers(headers),
          webSocket: clientSocket,
        };
      },
    };

    slot = {
      name: doName,
      sqlite: doSqlite,
      ctx,
      env: null,
      instance: null,
      acceptedSockets,
      ensureInstance,
      runtimeOverrides,
    };
    doSlots.set(doName, slot);
    return slot;
  }

  const signalNamespace = {
    idFromName(name) {
      return { name: String(name), toString: () => String(name) };
    },
    get(id) {
      const doName = typeof id === "string" ? id : String(id?.name ?? id);
      const slot = getOrCreateSlot(doName);
      slot.env = {
        ...env,
        __SIGNAL_TEST_RUNTIME__: slot.runtimeOverrides,
      };
      let broken = false;
      return {
        async fetch(request) {
          if (broken) {
            throw new Error(
              "STUB_BROKEN: cannot reuse a DurableObjectStub after exception; call namespace.get(id) again",
            );
          }
          const parsedUrl = new URL(request.url);
          if (parsedUrl.pathname === "/internal/revoke" && remainingRevokeRpcFailures > 0) {
            remainingRevokeRpcFailures -= 1;
            metrics.injectedRevokeFailures += 1;
            broken = true;
            throw new Error("Simulated DO revoke RPC failure");
          }
          metrics.doWakeups += 1;
          const inst = slot.ensureInstance();
          return inst.fetch(request);
        },
      };
    },
  };

  const env = {
    DB: instrumentedDb,
    SYNC_BUCKET: localEnv.SYNC_BUCKET,
    SIGNAL_HUB: signalNamespace,
    ACCOUNT_ISSUER: "https://account.chost.dev",
    RELAY_AUDIENCE: "codexhost-relay-v2",
    SIGNAL_AUDIENCE: "codexhost-signal",
    SIGNAL_PUBLIC_URL: "https://signal.chost.dev",
    SIGNAL_TOKEN_TTL_SEC: "3600",
    SYNC_QUOTA_BYTES: String(20 * 1024 * 1024),
    ALLOW_DEV_AUTH: allowDevAuth ? "true" : "false",
    ...envOverrides,
  };

  const handler = createSignalPrototypeHandler({
    signingKeyPair,
    now: () => nowMs,
  });

  async function req(path, { method = "GET", body, headers = {} } = {}) {
    metrics.workerRequests += 1;
    const reqHeaders = new Headers({
      "cf-connecting-ip": "203.0.113.10",
      ...headers,
    });
    let encodedBody;
    if (body !== undefined) {
      if (body instanceof Uint8Array || typeof body === "string") {
        encodedBody = body;
      } else {
        reqHeaders.set("content-type", "application/json");
        encodedBody = JSON.stringify(body);
      }
    }
    return handler(
      new Request(`https://account.chost.dev${path}`, {
        method,
        headers: reqHeaders,
        body: encodedBody,
      }),
      env,
    );
  }

  async function connectSignalWs({
    signalToken,
    useSubprotocol = false,
    extraHeaders = {},
    query = "",
  } = {}) {
    const headers = {
      upgrade: "websocket",
      ...extraHeaders,
    };
    if (signalToken) {
      if (useSubprotocol) {
        headers["sec-websocket-protocol"] = `codexhost-signal-v1, codexhost-sig.${signalToken}`;
      } else {
        headers.authorization = `Bearer ${signalToken}`;
      }
    }
    return req(`/v1/signal/ws${query}`, { method: "GET", headers });
  }

  return {
    env,
    localEnv,
    signingKeyPair,
    metrics,
    req,
    connectSignalWs,
    advanceTime(ms) {
      nowMs += ms;
    },
    getNow() {
      return nowMs;
    },
    /**
     * Simulate Cloudflare Durable Object Hibernation eviction: destroys all in-memory
     * UserSignalDO instances while keeping accepted sockets, attachments, auto-response
     * timestamps, and DO SQLite storage.
     */
    evictAllDoInstances() {
      for (const slot of doSlots.values()) {
        if (slot.instance) {
          slot.instance = null;
          metrics.hibernationEvictions += 1;
        }
      }
    },
    setNextRevokeRpcFailures(count) {
      remainingRevokeRpcFailures = count;
    },
    inspectDoSql(userId, sql, ...params) {
      const slot = doSlots.get(`user:${userId}`);
      if (!slot) return [];
      return slot.sqlite.prepare(sql).all(...params);
    },
    getDoActiveSocketCount(userId) {
      const slot = doSlots.get(`user:${userId}`);
      if (!slot) return 0;
      return slot.ctx.getWebSockets().length;
    },
    resetMetrics() {
      for (const key of Object.keys(metrics)) {
        metrics[key] = 0;
      }
    },
    close() {
      for (const slot of doSlots.values()) {
        slot.sqlite.close();
      }
      localEnv.sqlite.close();
    },
  };
}
