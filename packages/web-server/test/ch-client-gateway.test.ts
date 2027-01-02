import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { it } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  AGENT_ROLES_CAPABILITY,
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_UNINSTALL_METHOD,
  ARTIFACTS_OPEN_LOCAL_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
  EXTENSION_STAR_BACKFILL_GET_METHOD,
  EXTENSION_STAR_BACKFILL_SET_METHOD,
  GITHUB_STAR_ADD_METHOD,
  GITHUB_STAR_PROMPT_ACTION_METHOD,
  GITHUB_STAR_PROMPT_GET_METHOD,
  GITHUB_STAR_STATUS_METHOD,
  GROUP_ROOMS_CAPABILITY,
  GROUP_TURN_NOTIFICATIONS_CAPABILITY,
  HARNESS_ACCOUNTS_CHANGED_CAPABILITY,
  HARNESS_AUTH_METHOD,
  HARNESS_INSTALLATION_METHOD,
  HOST_EXTENSIONS_RPC,
  HOST_EXTENSION_ASSETS_PREFIX,
  HOST_EXTENSION_UPLOAD_PATH,
  PEER_DELEGATION_CHANNEL_METHOD,
  PEER_EXTENSION_NOTIFICATION_METHOD,
  PEER_WATCH_NUDGE_METHOD,
  RELATED_THREADS_CHANGED_CAPABILITY,
  RELATED_THREADS_HOST_READ_METHOD,
  STORAGE_OPEN_FOLDER_METHOD,
  WATCH_SETS_CHANGED_CAPABILITY,
  WATCH_SETS_HOST_LIST_METHOD,
  THREAD_SECTION_CAPABILITY,
  clientChannelEventSchema,
  harnessIdSchema,
} from "@codexhost/shared-contracts";
import { FakeChChannel, startFakeChChannel } from "./support/ch-channel.ts";
import { startFakeChDebugger } from "./support/ch-host.ts";
import { startServer } from "./support/server.ts";
import { defined } from "./support/defined.ts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { LOCAL_CREDENTIAL, type RequestAuth } from "../src/auth.ts";
import { createChHostClient } from "../src/ch-host-client.ts";
import {
  isLocalOwnerRequest,
  mayUseSuggestions,
  serveChClientGateway,
} from "../src/ch-client-gateway.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";

it(
  "exposes the same generic App protocol through Web authentication, without leaking Host credentials",
  { timeout: 45_000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "ch-app-gateway-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    await assert.rejects(
      createChHostClient({ directory, cdp: "http://127.0.0.1:1" }),
      /client channel not found/u,
    );
    const host = new FakeChChannel();
    host.add("shared", "/computer/shared");
    const list = {
      revision: 2,
      configuration: { revision: 2, enabled: [] },
      diagnostics: [],
      extensions: [],
    };
    const requestHost = host.request.bind(host);
    let githubStarHostCalls = 0;
    t.mock.method(host, "request", (method: string, params: Record<string, unknown>) => {
      if (method === HOST_EXTENSIONS_RPC.list) return Promise.resolve(list);
      if (
        method === GITHUB_STAR_STATUS_METHOD ||
        method === GITHUB_STAR_ADD_METHOD ||
        method === GITHUB_STAR_PROMPT_GET_METHOD ||
        method === GITHUB_STAR_PROMPT_ACTION_METHOD ||
        method === EXTENSION_STAR_BACKFILL_GET_METHOD ||
        method === EXTENSION_STAR_BACKFILL_SET_METHOD
      ) {
        githubStarHostCalls += 1;
        if (method === EXTENSION_STAR_BACKFILL_GET_METHOD)
          return Promise.resolve({ show: true, count: 2 });
        if (method === EXTENSION_STAR_BACKFILL_SET_METHOD)
          return Promise.resolve({ status: "done", starred: 2 });
        if (method === GITHUB_STAR_PROMPT_GET_METHOD || method === GITHUB_STAR_PROMPT_ACTION_METHOD)
          return Promise.resolve({ ghAvailable: true, starred: false, showCard: true });
        assert.deepEqual(params, {});
        return Promise.resolve({ ghAvailable: true, starred: method === GITHUB_STAR_ADD_METHOD });
      }
      return requestHost(method, params);
    });
    const control = await startFakeChChannel(host, directory);
    t.after(() => control.close());
    const cdp = await startFakeChDebugger(host);
    t.after(() => cdp.close());
    // A valid URL-safe token may start with a dash; use the unambiguous CLI form.
    const token = `-${randomBytes(24).toString("base64url")}`;
    const webData = join(directory, "web-data");
    const tokens = new AccessTokenStore(new DataDir(webData), { token });
    t.after(() => tokens.close());
    const remoteToken = tokens.current().secret;
    const url = await startServer(
      t,
      resolve(import.meta.dirname, ".."),
      ["--import", "tsx", "src/main.ts"],
      [
        "--session-source",
        "codexhost",
        "--data",
        webData,
        "--trusted-proxy",
        "127.0.0.1",
        "--ch-cdp",
        cdp.endpoint,
        "--ch-control-directory",
        directory,
        `--token=${token}`,
      ],
      { authenticated: true },
    );
    const origin = new URL(url).origin;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const remoteHeaders = {
      authorization: `Bearer ${remoteToken}`,
      "content-type": "application/json",
    };
    assert.equal((await fetch(`${origin}/api/ch/v1/events`)).status, 401);
    const listBody = JSON.stringify({ method: HOST_EXTENSIONS_RPC.list, params: {} });
    for (const method of [HOST_EXTENSIONS_RPC.list, HOST_EXTENSIONS_RPC.snapshot]) {
      const denied = await fetch(`${origin}/api/ch/v1/rpc`, {
        method: "POST",
        body: JSON.stringify({ method, params: {} }),
      });
      assert.equal(denied.status, 401);
      assert.equal(await denied.text(), "authentication required");
    }
    assert.equal(
      (
        await fetch(`${origin}/api/ch/v1/rpc`, {
          method: "POST",
          body: "not JSON",
        })
      ).status,
      401,
    );
    assert.equal((await fetch(`${origin}${HOST_EXTENSION_ASSETS_PREFIX}sample`)).status, 401);
    assert.equal(
      (await fetch(`${origin}${HOST_EXTENSION_UPLOAD_PATH}`, { method: "POST" })).status,
      401,
    );
    const listed = await fetch(`${origin}/api/ch/v1/rpc`, {
      method: "POST",
      headers,
      body: listBody,
    });
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), { result: list });
    const deniedRelatedRead = await fetch(origin + "/api/ch/v1/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({ method: RELATED_THREADS_HOST_READ_METHOD, params: {} }),
    });
    assert.equal(deniedRelatedRead.status, 403);
    assert.match(await deniedRelatedRead.text(), /internal to the Web server/u);
    const deniedRemoteOpenFolder = await fetch(`${origin}/api/ch/v1/rpc`, {
      method: "POST",
      headers: remoteHeaders,
      body: JSON.stringify({ method: STORAGE_OPEN_FOLDER_METHOD, params: { path: directory } }),
    });
    assert.equal(deniedRemoteOpenFolder.status, 403);
    assert.deepEqual(await deniedRemoteOpenFolder.json(), {
      error: { code: -32003, message: "Opening local folders is restricted to local clients" },
    });
    for (const method of [GITHUB_STAR_STATUS_METHOD, GITHUB_STAR_ADD_METHOD]) {
      for (const forwarded of [false, true]) {
        const reply = await fetch(`${origin}/api/ch/v1/rpc`, {
          method: "POST",
          headers: forwarded ? { ...headers, "x-forwarded-for": "192.0.2.1" } : headers,
          body: JSON.stringify({ method, params: {} }),
        });
        assert.equal(reply.status, forwarded ? 401 : 200);
        if (!forwarded) {
          assert.deepEqual(await reply.json(), {
            result: { ghAvailable: true, starred: method === GITHUB_STAR_ADD_METHOD },
          });
        }
      }
      const callsBeforeRemote = githubStarHostCalls;
      for (const forwarded of [false, true]) {
        // Remote access tokens over a loopback reverse proxy (even without x-forwarded-* headers)
        // must never be treated as the local owner or invoke Host gh credentials.
        const remoteReply = await fetch(`${origin}/api/ch/v1/rpc`, {
          method: "POST",
          headers: forwarded ? { ...remoteHeaders, "x-forwarded-for": "192.0.2.1" } : remoteHeaders,
          body: JSON.stringify({ method, params: {} }),
        });
        assert.equal(remoteReply.status, 200);
        assert.deepEqual(await remoteReply.json(), {
          result: { ghAvailable: false, starred: false },
        });
      }
      assert.equal(githubStarHostCalls, callsBeforeRemote);
    }
    // The installed-plugins Star prompt also uses Host gh credentials: hidden for remote tokens.
    const callsBeforeBackfill = githubStarHostCalls;
    for (const [method, params, hidden] of [
      [EXTENSION_STAR_BACKFILL_GET_METHOD, {}, { show: false, count: 0 }],
      [EXTENSION_STAR_BACKFILL_SET_METHOD, { action: "star" }, { status: "failed", starred: 0 }],
      [GITHUB_STAR_PROMPT_GET_METHOD, {}, { ghAvailable: false, starred: false, showCard: false }],
      [
        GITHUB_STAR_PROMPT_ACTION_METHOD,
        { action: "dismiss" },
        { ghAvailable: false, starred: false, showCard: false },
      ],
    ] as const) {
      const remoteReply = await fetch(`${origin}/api/ch/v1/rpc`, {
        method: "POST",
        headers: remoteHeaders,
        body: JSON.stringify({ method, params }),
      });
      assert.equal(remoteReply.status, 200);
      assert.deepEqual(await remoteReply.json(), { result: hidden });
    }
    assert.equal(githubStarHostCalls, callsBeforeBackfill);
    assert.equal(
      (
        await fetch(`${origin}/api/ch/v1/events`, {
          headers: { ...headers, origin: "http://untrusted.invalid" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${origin}/api/ch/v1/rpc`, {
          method: "POST",
          headers: { ...headers, origin: "http://untrusted.invalid" },
          body: JSON.stringify({ method: "turn/start", params: {} }),
        })
      ).status,
      403,
    );
    const snapshot = await fetch(`${origin}/api/ch/v1/snapshot`, {
      method: "POST",
      headers,
      body: JSON.stringify({ threadId: "shared" }),
    });
    const text = await snapshot.text();
    assert.equal(snapshot.status, 200);
    assert.match(text, /existing CH answer/u);
    assert.doesNotMatch(text, /"token"|"port"|"pid"/u);
    // Snapshot options are opt-in and pass through to the Host unchanged.
    assert.deepEqual(host.snapshotOptions.at(-1), {});
    const compact = await fetch(`${origin}/api/ch/v1/snapshot`, {
      method: "POST",
      headers,
      body: JSON.stringify({ threadId: "shared", knownTurns: [], truncateToolOutput: true }),
    });
    assert.equal(compact.status, 200);
    const compacted = (await compact.json()) as {
      result: { turnsPage: { data: Array<{ fingerprint?: string }> } };
    };
    assert.equal(typeof compacted.result.turnsPage.data[0]?.fingerprint, "string");
    assert.deepEqual(host.snapshotOptions.at(-1), { knownTurns: [], truncateToolOutput: true });
    const malformed = await fetch(`${origin}/api/ch/v1/snapshot`, {
      method: "POST",
      headers,
      body: JSON.stringify({ threadId: "shared", knownTurns: "all" }),
    });
    assert.equal(malformed.status, 400);
    const controller = new AbortController();
    t.after(() => controller.abort());
    const events = await fetch(`${origin}/api/ch/v1/events`, {
      headers,
      signal: controller.signal,
    });
    assert.equal(events.status, 200);
    const reader = defined(events.body).getReader();
    let buffer = "";
    const decoder = new TextDecoder();
    async function next() {
      while (!buffer.includes("\n")) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += decoder.decode(chunk.value);
      }
      const end = buffer.indexOf("\n"),
        line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      return clientChannelEventSchema.parse(JSON.parse(line));
    }
    const hello = await next();
    assert.equal(hello.type, "hello");
    const reply = await fetch(`${origin}/api/ch/v1/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        method: "turn/start",
        params: {
          threadId: "shared",
          clientUserMessageId: "native-app",
          input: [{ type: "text", text: "From App protocol" }],
        },
      }),
    });
    assert.equal(reply.status, 200);
    const event = await next();
    assert.equal(event.type, "changed");
    assert.equal(event.cursor.epoch, hello.cursor.epoch);
    controller.abort();
    const replayAbort = new AbortController();
    t.after(() => replayAbort.abort());
    const replay = await fetch(
      `${origin}/api/ch/v1/events?epoch=${hello.cursor.epoch}&after=${hello.cursor.sequence}`,
      { headers, signal: replayAbort.signal },
    );
    const replayReader = defined(replay.body).getReader();
    let frames = "";
    while (!frames.includes('"type":"changed"')) {
      const chunk = await replayReader.read();
      assert.equal(chunk.done, false);
      frames += new TextDecoder().decode(chunk.value);
    }
    assert.match(frames, /"reset":false/u);
    assert.match(frames, /"type":"changed"/u);
    replayAbort.abort();
    assert.equal(host.requests.filter((request) => request.method === "turn/start").length, 1);

    // /api/ch/v1/* and /api/peer/v1/manifest compress JSON payloads >= 1 KiB when gzip is accepted.
    const largeThread = host.add("large", "/computer/large");
    largeThread.turns[0]?.items.push({
      type: "agentMessage",
      id: "large-msg",
      text: "compressible-json-".repeat(120),
    });
    const rawGzipRequest = (path: string, method: "GET" | "POST", body?: unknown) =>
      new Promise<{ status: number; encoding: string | undefined; body: Buffer }>(
        (resolveRequest, rejectRequest) => {
          const payload = body === undefined ? undefined : JSON.stringify(body);
          const req = httpRequest(
            `${origin}${path}`,
            {
              method,
              headers: {
                authorization: `Bearer ${token}`,
                "accept-encoding": "gzip",
                ...(payload === undefined ? {} : { "content-type": "application/json" }),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () =>
                resolveRequest({
                  status: res.statusCode ?? 0,
                  encoding: res.headers["content-encoding"],
                  body: Buffer.concat(chunks),
                }),
              );
              res.on("error", rejectRequest);
            },
          );
          req.on("error", rejectRequest);
          if (payload !== undefined) req.write(payload);
          req.end();
        },
      );

    const gzSnap = await rawGzipRequest("/api/ch/v1/snapshot", "POST", { threadId: "large" });
    assert.equal(gzSnap.status, 200);
    assert.equal(gzSnap.encoding, "gzip");
    assert.match(gunzipSync(gzSnap.body).toString("utf8"), /compressible-json-/u);

    const gzRpc = await rawGzipRequest("/api/ch/v1/rpc", "POST", {
      method: "thread/turns/list",
      params: { threadId: "large", itemsView: "full" },
    });
    assert.equal(gzRpc.status, 200);
    assert.equal(gzRpc.encoding, "gzip");
    assert.match(gunzipSync(gzRpc.body).toString("utf8"), /compressible-json-/u);

    // Create enough workspaces so /api/peer/v1/manifest exceeds the 1 KiB compression threshold.
    for (let i = 0; i < 12; i++) {
      const wsPath = join(directory, `workspace-manifest-padding-${String(i)}-${"a".repeat(48)}`);
      mkdirSync(wsPath, { recursive: true });
      const wsRes = await fetch(`${origin}/api/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          type: "client-request",
          rpcId: `ws-${String(i)}`,
          method: "workspace/create",
          payload: { args: { path: wsPath } },
        }),
      });
      assert.equal(wsRes.status, 200);
    }
    const gzManifest = await rawGzipRequest("/api/peer/v1/manifest", "GET");
    assert.equal(gzManifest.status, 200);
    assert.equal(gzManifest.encoding, "gzip");
    const parsedManifest = JSON.parse(gunzipSync(gzManifest.body).toString("utf8")) as {
      projects: unknown[];
    };
    assert.ok(parsedManifest.projects.length >= 12);
  },
);

it("negotiates section invalidations on the Web event stream without a legacy cursor gap", async (t) => {
  const host = new FakeChChannel();
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/events`;
  const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]) };
  const [legacy, capable] = await Promise.all([
    fetch(url, options),
    fetch(`${url}?${THREAD_SECTION_CAPABILITY}=1`, options),
  ]);
  const cursor = { epoch: host.epoch, sequence: ++host.sequence };
  for (const listener of host.listeners) listener({ type: "sections-changed", cursor });
  host.changed("shared", "thread/name/updated");

  async function readThree(response: Response) {
    assert.equal(response.status, 200);
    const reader = defined(response.body).pipeThrough(new TextDecoderStream()).getReader();
    try {
      let text = "";
      while (text.split("\n").length <= 3) {
        const next = await reader.read();
        assert.equal(next.done, false);
        text += next.value;
      }
      return text
        .trim()
        .split("\n")
        .map((line) => clientChannelEventSchema.parse(JSON.parse(line)));
    } finally {
      await reader.cancel();
    }
  }
  const [legacyFrames, capableFrames] = await Promise.all([readThree(legacy), readThree(capable)]);
  assert.deepEqual(legacyFrames[1], { type: "hello", version: 1, reset: true, cursor });
  assert.deepEqual(capableFrames[1], { type: "sections-changed", cursor });
  assert.deepEqual(legacyFrames[2], {
    type: "changed",
    cursor: { epoch: host.epoch, sequence: cursor.sequence + 1 },
    threadId: "shared",
    method: "thread/name/updated",
  });
  assert.deepEqual(capableFrames[2], legacyFrames[2]);
});

it("negotiates role invalidations on the Web event stream without a legacy cursor gap", async (t) => {
  const host = new FakeChChannel();
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/events`;
  const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]) };
  const [legacy, capable] = await Promise.all([
    fetch(url, options),
    fetch(`${url}?${AGENT_ROLES_CAPABILITY}=1`, options),
  ]);
  const cursor = { epoch: host.epoch, sequence: ++host.sequence };
  for (const listener of host.listeners) listener({ type: "roles-changed", cursor });
  host.changed("shared", "thread/name/updated");

  async function readThree(response: Response) {
    assert.equal(response.status, 200);
    const reader = defined(response.body).pipeThrough(new TextDecoderStream()).getReader();
    try {
      let text = "";
      while (text.split("\n").length <= 3) {
        const next = await reader.read();
        assert.equal(next.done, false);
        text += next.value;
      }
      return text
        .trim()
        .split("\n")
        .map((line) => clientChannelEventSchema.parse(JSON.parse(line)));
    } finally {
      await reader.cancel();
    }
  }
  const [legacyFrames, capableFrames] = await Promise.all([readThree(legacy), readThree(capable)]);
  assert.deepEqual(legacyFrames[1], { type: "hello", version: 1, reset: true, cursor });
  assert.deepEqual(capableFrames[1], { type: "roles-changed", cursor });
  assert.deepEqual(legacyFrames[2], {
    type: "changed",
    cursor: { epoch: host.epoch, sequence: cursor.sequence + 1 },
    threadId: "shared",
    method: "thread/name/updated",
  });
  assert.deepEqual(capableFrames[2], legacyFrames[2]);
});

it("gates group-turn-notification behind groupTurnNotificationsV1 independently of groupRoomsV1", async (t) => {
  const host = new FakeChChannel();
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/events`;
  const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]) };
  const [legacy, v037, capable] = await Promise.all([
    fetch(url, options),
    fetch(`${url}?${GROUP_ROOMS_CAPABILITY}=1`, options),
    fetch(`${url}?${GROUP_ROOMS_CAPABILITY}=1&${GROUP_TURN_NOTIFICATIONS_CAPABILITY}=1`, options),
  ]);
  const groupsCursor = { epoch: host.epoch, sequence: ++host.sequence };
  const groupsEvent = { type: "groups-changed" as const, cursor: groupsCursor, roomId: "room-1" };
  for (const listener of host.listeners) listener(groupsEvent);

  const notificationCursor = { epoch: host.epoch, sequence: ++host.sequence };
  const notificationEvent = {
    type: "group-turn-notification" as const,
    cursor: notificationCursor,
    threadId: "shared",
    turnId: "turn-1",
    roomId: "room-1",
    silent: false,
  };
  for (const listener of host.listeners) listener(notificationEvent);
  host.changed("shared", "thread/name/updated");

  async function readFour(response: Response) {
    assert.equal(response.status, 200);
    const reader = defined(response.body).pipeThrough(new TextDecoderStream()).getReader();
    try {
      let text = "";
      while (text.split("\n").length <= 4) {
        const next = await reader.read();
        assert.equal(next.done, false);
        text += next.value;
      }
      return text
        .trim()
        .split("\n")
        .map((line) => clientChannelEventSchema.parse(JSON.parse(line)));
    } finally {
      await reader.cancel();
    }
  }

  const [legacyFrames, v037Frames, capableFrames] = await Promise.all([
    readFour(legacy),
    readFour(v037),
    readFour(capable),
  ]);
  const changed = {
    type: "changed",
    cursor: { epoch: host.epoch, sequence: notificationCursor.sequence + 1 },
    threadId: "shared",
    method: "thread/name/updated",
  };
  assert.deepEqual(legacyFrames.slice(1), [
    { type: "hello", version: 1, reset: true, cursor: groupsCursor },
    { type: "hello", version: 1, reset: true, cursor: notificationCursor },
    changed,
  ]);
  assert.deepEqual(v037Frames.slice(1), [
    groupsEvent,
    { type: "hello", version: 1, reset: true, cursor: notificationCursor },
    changed,
  ]);
  assert.deepEqual(capableFrames.slice(1), [groupsEvent, notificationEvent, changed]);
});

it("gates harness-accounts-changed behind harnessAccountsChangedV1", async (t) => {
  const host = new FakeChChannel();
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/events`;
  const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]) };
  const [legacy, capable] = await Promise.all([
    fetch(url, options),
    fetch(`${url}?${HARNESS_ACCOUNTS_CHANGED_CAPABILITY}=1`, options),
  ]);
  const cursor = { epoch: host.epoch, sequence: ++host.sequence };
  const event = {
    type: "harness-accounts-changed" as const,
    cursor,
    harnessId: harnessIdSchema.parse("pi"),
  };
  for (const listener of host.listeners) listener(event);
  host.changed("shared", "thread/name/updated");
  const changed = {
    type: "changed",
    cursor: { epoch: host.epoch, sequence: cursor.sequence + 1 },
    threadId: "shared",
    method: "thread/name/updated",
  };

  async function readThree(response: Response) {
    assert.equal(response.status, 200);
    const reader = defined(response.body).pipeThrough(new TextDecoderStream()).getReader();
    try {
      let text = "";
      while (text.split("\n").length <= 3) {
        const next = await reader.read();
        assert.equal(next.done, false);
        text += next.value;
      }
      return text
        .trim()
        .split("\n")
        .map((line) => clientChannelEventSchema.parse(JSON.parse(line)));
    } finally {
      await reader.cancel();
    }
  }

  const [legacyFrames, capableFrames] = await Promise.all([readThree(legacy), readThree(capable)]);
  assert.deepEqual(legacyFrames.slice(1), [
    { type: "hello", version: 1, reset: true, cursor },
    changed,
  ]);
  assert.deepEqual(capableFrames.slice(1), [event, changed]);
});

it("gates related thread changes and always hides watch set changes on the public stream", async (t) => {
  const host = new FakeChChannel();
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/events`;
  const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]) };
  const [legacy, capable] = await Promise.all([
    fetch(url, options),
    fetch(
      `${url}?${RELATED_THREADS_CHANGED_CAPABILITY}=1&${WATCH_SETS_CHANGED_CAPABILITY}=1`,
      options,
    ),
  ]);
  const cursor = { epoch: host.epoch, sequence: ++host.sequence };
  const event = {
    type: "related-threads-changed" as const,
    cursor,
    parentId: "parent-1",
    kind: "subagent" as const,
    childId: "child-1",
  };
  for (const listener of host.listeners) listener(event);
  const watchCursor = { epoch: host.epoch, sequence: ++host.sequence };
  for (const listener of host.listeners)
    listener({
      type: "watch-sets-changed",
      cursor: watchCursor,
      threadId: "private-parent",
    });
  const hidden = { type: "projects-changed", cursor: watchCursor };
  host.changed("shared", "thread/name/updated");
  const changed = {
    type: "changed",
    cursor: { epoch: host.epoch, sequence: watchCursor.sequence + 1 },
    threadId: "shared",
    method: "thread/name/updated",
  };

  async function readFour(response: Response) {
    assert.equal(response.status, 200);
    const reader = defined(response.body).pipeThrough(new TextDecoderStream()).getReader();
    try {
      let text = "";
      while (text.split("\n").length <= 4) {
        const next = await reader.read();
        assert.equal(next.done, false);
        text += next.value;
      }
      return text
        .trim()
        .split("\n")
        .map((line) => clientChannelEventSchema.parse(JSON.parse(line)));
    } finally {
      await reader.cancel();
    }
  }

  const [legacyFrames, capableFrames] = await Promise.all([readFour(legacy), readFour(capable)]);
  assert.deepEqual(legacyFrames.slice(1), [{ type: "projects-changed", cursor }, hidden, changed]);
  assert.deepEqual(capableFrames.slice(1), [event, hidden, changed]);
});

it("keeps Peer extension notifications off both local and remote Web RPC routes", async (t) => {
  const host = new FakeChChannel();
  const peer = new FakeChChannel();
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response, {
      authenticated: true,
      localOwner: request.headers["x-test-local"] === "1",
      resolvePeerHost: () => peer,
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;
  for (const local of ["0", "1"]) {
    for (const hostId of ["local", "remote-peer:peer-b"]) {
      const denied = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-local": local },
        body: JSON.stringify({ method: PEER_EXTENSION_NOTIFICATION_METHOD, hostId, params: {} }),
      });
      assert.equal(denied.status, 403);
      assert.match(await denied.text(), /internal to the Web server/u);
    }
  }
  assert.deepEqual(host.requests, []);
  assert.deepEqual(peer.requests, []);
});

it("preserves numeric Host errors on every native client operation", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-app-gateway-errors-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const control = await startFakeChChannel(host, directory);
  t.after(() => control.close());
  const client = await createChHostClient({ directory });
  t.after(() => client.close());
  const server = createServer((request, response) => {
    void serveChClientGateway(client, request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  let hostCode = -32072;
  const message = "Native session is busy in another client";
  const reject = async () => {
    throw Object.assign(new Error(message), { code: hostCode });
  };
  t.mock.method(host, "snapshot", reject);
  t.mock.method(host, "request", reject);
  t.mock.method(host, "respond", reject);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1`;
  const denied = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method: HOST_EXTENSIONS_RPC.recover, params: {} }),
  });
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /Authentication must be enabled/u);
  const deniedPeerDelegation = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method: PEER_DELEGATION_CHANNEL_METHOD,
      params: { operation: "listHarnesses", hopCount: 1, input: {} },
    }),
  });
  assert.equal(deniedPeerDelegation.status, 403);
  assert.match(await deniedPeerDelegation.text(), /\/api\/peer\/v1\/delegation/u);
  const deniedPeerWatchNudge = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method: PEER_WATCH_NUDGE_METHOD,
      params: { hostId: "remote-peer:peer-b", threadId: "t-1" },
    }),
  });
  assert.equal(deniedPeerWatchNudge.status, 403);
  assert.match(await deniedPeerWatchNudge.text(), /internal to the Web server/u);
  const deniedWatchSets = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method: WATCH_SETS_HOST_LIST_METHOD, params: { threadId: "parent-1" } }),
  });
  assert.equal(deniedWatchSets.status, 403);
  const deniedRelatedRead = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method: RELATED_THREADS_HOST_READ_METHOD, params: {} }),
  });
  assert.equal(deniedRelatedRead.status, 403);
  assert.match(await deniedRelatedRead.text(), /internal to the Web server/u);
  for (const method of [GITHUB_STAR_STATUS_METHOD, GITHUB_STAR_ADD_METHOD]) {
    const star = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params: {} }),
    });
    assert.equal(star.status, 200);
    assert.deepEqual(await star.json(), { result: { ghAvailable: false, starred: false } });
  }
  const operations = {
    snapshot: { threadId: "shared" },
    rpc: { method: "turn/start", params: { threadId: "shared" } },
    respond: { epoch: host.epoch, threadId: "shared", requestId: 1, result: {} },
  };
  for (const code of [-32072, -32094]) {
    hostCode = code;
    for (const [route, input] of Object.entries(operations)) {
      const reply = await fetch(`${base}/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      assert.equal(reply.status, 400);
      assert.deepEqual(await reply.json(), { error: { code, message } });
    }
  }
  for (const { request, expected } of [
    {
      request: async () => {
        throw Object.assign(new Error(message), { code: -32603 });
      },
      expected: { message, details: { hostCode: -32603 } },
    },
    {
      request: async () => {
        throw new Error(message);
      },
      expected: { details: { hostCode: -32093 } },
    },
    {
      request: async () => undefined,
      expected: { details: { hostCode: -32093 } },
    },
  ]) {
    t.mock.method(host, "request", request);
    await assert.rejects(client.request("codexhost/thread/sections/create", {}), expected);
  }
});

it("denies localOwner for remote credentials and unauthenticated loopback reverse proxies", () => {
  const makeRequest = (
    headers: Record<string, string> = { host: "127.0.0.1:4400" },
    socket: Partial<Socket> = { remoteAddress: "127.0.0.1", localPort: 4400 },
  ) => ({ headers, socket }) as unknown as IncomingMessage;

  const direct = makeRequest();
  const plainTrust = new RequestTrust(undefined);
  const loopbackProxyTrust = new RequestTrust("127.0.0.1");
  const tailscaleTrust = new RequestTrust(undefined);
  tailscaleTrust.trustLoopback = true;

  assert.equal(
    isLocalOwnerRequest(direct, plainTrust, true, { credential: LOCAL_CREDENTIAL, local: true }),
    true,
  );
  assert.equal(
    isLocalOwnerRequest(direct, loopbackProxyTrust, true, {
      credential: "remote-token-id",
      local: false,
    }),
    false,
  );
  assert.equal(
    isLocalOwnerRequest(direct, loopbackProxyTrust, true, {
      credential: "remote-token-id",
      local: true,
    }),
    false,
  );
  assert.equal(isLocalOwnerRequest(direct, plainTrust, true, undefined), false);

  assert.equal(isLocalOwnerRequest(direct, plainTrust, false, undefined), true);
  assert.equal(isLocalOwnerRequest(direct, loopbackProxyTrust, false, undefined), false);
  assert.equal(isLocalOwnerRequest(direct, tailscaleTrust, false, undefined), false);

  const relayed = makeRequest();
  plainTrust.relaySockets.set(relayed.socket, {
    address: "203.0.113.10",
    origin: "https://phone.chost.dev",
  });
  assert.equal(
    isLocalOwnerRequest(relayed, plainTrust, true, { credential: LOCAL_CREDENTIAL, local: true }),
    false,
  );

  // Suggestions use quota unasked: known users only, and never in safe mode.
  const allowed = (request: IncomingMessage, requestAuth?: RequestAuth, safeMode = false) =>
    mayUseSuggestions(request, {
      trust: plainTrust,
      hasAuth: requestAuth !== undefined,
      requestAuth,
      safeMode,
    });
  const signedIn = { credential: "token", local: false } as RequestAuth;
  assert.equal(allowed(direct), true);
  assert.equal(allowed(relayed), false);
  assert.equal(allowed(relayed, signedIn), true);
  assert.equal(allowed(direct, undefined, true), false);
  assert.equal(allowed(relayed, signedIn, true), false);
});

it("does not let a raw client message turn suggestions on where they are not allowed", async (t) => {
  const host = new FakeChChannel();
  const flags = { authenticated: true, localOwner: false, safeMode: false };
  const forwarded: unknown[] = [];
  t.mock.method(host, "request", async (_method: string, params: Record<string, unknown>) => {
    forwarded.push(params.composerSuggestions);
    return {};
  });
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response, flags);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;
  const send = async (method: string, stated: object) => {
    const params = { threadId: "thread", input: [], ...stated };
    const sent = await fetch(url, { method: "POST", body: JSON.stringify({ method, params }) });
    assert.equal(sent.status, 200);
    return forwarded.at(-1);
  };
  const on = { composerSuggestions: true };
  assert.equal(await send("turn/start", on), true);
  for (const refused of [{ safeMode: true }, { safeMode: false, authenticated: false }]) {
    Object.assign(flags, refused);
    // The Host keeps the last stated switch: leaving the field out would keep suggestions on.
    for (const method of ["turn/start", "turn/steer", "codexhost/thread/command/execute"])
      assert.equal(await send(method, on), false);
    assert.equal(await send("turn/start", {}), undefined);
  }
});

it("allows enablement reads and guards mutations at the Web gateway", async (t) => {
  const host = new FakeChChannel();
  const flags = { authenticated: false, safeMode: false };
  let hostWritable = true;
  t.mock.method(host, "request", async (method: string) => {
    return method.endsWith("/get")
      ? {
          writable: hostWritable,
          harnesses: [{ plugin: { id: "fake", name: "Fake", version: "1.0.0" }, enabled: true }],
        }
      : { enabled: false };
  });
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response, flags);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;
  const send = (action: "get" | "set") =>
    fetch(url, {
      method: "POST",
      body: JSON.stringify({
        method: `codexhost/harness/enablement/${action}`,
        params: action === "get" ? {} : { harnessId: "fake", enabled: false },
      }),
    });
  for (const [authenticated, safeMode, writable] of [
    [false, false, true],
    [true, true, true],
    [true, false, false],
    [true, false, true],
  ]) {
    Object.assign(flags, { authenticated, safeMode });
    hostWritable = writable;
    const { result } = await (await send("get")).json();
    assert.equal(result.writable, authenticated && !safeMode && writable);
    assert.equal(result.harnesses[0].plugin.id, "fake");
    if (!authenticated || safeMode) assert.equal((await send("set")).status, 403);
  }
  assert.deepEqual(await (await send("set")).json(), { result: { enabled: false } });
});

it("allows ACP registry/custom agent reads and guards mutations at the Web gateway", async (t) => {
  const host = new FakeChChannel();
  const flags = { authenticated: false, safeMode: false };
  let hostWritable = true;
  t.mock.method(host, "request", async (method: string) => {
    if (method === ACP_REGISTRY_LIST_METHOD) {
      return {
        writable: hostWritable,
        sourceUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
        agents: [],
      };
    }
    if (method === CUSTOM_ACP_AGENTS_LIST_METHOD) {
      return { writable: hostWritable, agents: [] };
    }
    return { ok: true };
  });
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response, flags);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;
  const call = (method: string, params: Record<string, unknown> = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
  for (const [authenticated, safeMode, writable] of [
    [false, false, true],
    [true, true, true],
    [true, false, false],
    [true, false, true],
  ]) {
    Object.assign(flags, { authenticated, safeMode });
    hostWritable = writable;
    for (const readMethod of [ACP_REGISTRY_LIST_METHOD, CUSTOM_ACP_AGENTS_LIST_METHOD]) {
      const { result } = await (await call(readMethod)).json();
      assert.equal(result.writable, authenticated && !safeMode && writable);
    }
    for (const writeMethod of [
      ACP_REGISTRY_INSTALL_START_METHOD,
      ACP_REGISTRY_UNINSTALL_METHOD,
      CUSTOM_ACP_AGENTS_UPSERT_METHOD,
      CUSTOM_ACP_AGENTS_REMOVE_METHOD,
    ]) {
      const reply = await call(writeMethod);
      assert.equal(reply.status, !authenticated || safeMode ? 403 : 200);
    }
  }
});

it("returns JSON-RPC errors with HTTP 200 for unavailable Harness installation checks", async (t) => {
  const host = new FakeChChannel();
  let errorCode = -32077;
  t.mock.method(host, "request", async () => {
    throw Object.assign(new Error("Could not check Harness versions"), { code: errorCode });
  });
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;
  const post = (action: string) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        method: HARNESS_INSTALLATION_METHOD,
        params: { harnessId: "pi", action },
      }),
    });

  for (const code of [-32077, -32078]) {
    errorCode = code;
    const reply = await post("check");
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), {
      error: { code, message: "Could not check Harness versions" },
    });
  }

  errorCode = -32077;
  const updateReply = await post("update");
  assert.equal(updateReply.status, 400);
  assert.deepEqual(await updateReply.json(), {
    error: { code: -32077, message: "Could not check Harness versions" },
  });

  errorCode = -32602;
  const invalidReply = await post("check");
  assert.equal(invalidReply.status, 400);
});

it("deduplicates concurrent read-only /api/ch/v1/rpc calls while bypassing cache on explicit refresh", async (t) => {
  const host = new FakeChChannel();
  let calls = 0;
  const pending = Promise.withResolvers<{
    harnessId: string;
    harnessName: string;
    account: null;
  }>();
  t.mock.method(host, "request", async (method: string, params: Record<string, unknown>) => {
    if (method === "codexhost/harness/accounts/inspect") {
      calls += 1;
      if (params.refresh === true) {
        return { harnessId: "pi", harnessName: "Pi", account: null, refreshed: true };
      }
      return pending.promise;
    }
    return {};
  });
  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;
  const post = (params: Record<string, unknown>) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "codexhost/harness/accounts/inspect", params }),
    }).then((res) => res.json());

  const first = post({ harnessId: "pi" });
  const second = post({ harnessId: "pi" });
  const forced = post({ harnessId: "pi", refresh: true });

  const forcedReply = await forced;
  assert.deepEqual(forcedReply, {
    result: { harnessId: "pi", harnessName: "Pi", account: null, refreshed: true },
  });
  assert.equal(calls, 2);

  // After forced refresh succeeds, a subsequent normal read must not piggyback on the pre-refresh flight.
  const thirdPending = Promise.withResolvers<{
    harnessId: string;
    harnessName: string;
    account: null;
    afterRefresh: boolean;
  }>();
  let normalCallsAfterRefresh = 0;
  t.mock.method(host, "request", async (method: string, params: Record<string, unknown>) => {
    if (method === "codexhost/harness/accounts/inspect" && params.refresh !== true) {
      normalCallsAfterRefresh += 1;
      return thirdPending.promise;
    }
    return {};
  });
  const third = post({ harnessId: "pi" });
  thirdPending.resolve({ harnessId: "pi", harnessName: "Pi", account: null, afterRefresh: true });
  assert.deepEqual(await third, {
    result: { harnessId: "pi", harnessName: "Pi", account: null, afterRefresh: true },
  });
  assert.equal(normalCallsAfterRefresh, 1);

  pending.resolve({ harnessId: "pi", harnessName: "Pi", account: null });
  const [firstReply, secondReply] = await Promise.all([first, second]);
  assert.deepEqual(firstReply, { result: { harnessId: "pi", harnessName: "Pi", account: null } });
  assert.deepEqual(secondReply, { result: { harnessId: "pi", harnessName: "Pi", account: null } });
  assert.equal(calls, 2);
});

it("coalesces read-only harness/inspect and harness/auth(status) while bypassing refresh, retry, and mutations", async (t) => {
  const host = new FakeChChannel();
  let inspectCalls = 0;
  let authStatusCalls = 0;
  let authMutationCalls = 0;
  const inspectGate = Promise.withResolvers<{ status: string }>();
  const authGate = Promise.withResolvers<{ authenticated: boolean }>();

  t.mock.method(host, "request", async (method: string, params: Record<string, unknown>) => {
    if (method === "codexhost/harness/inspect") {
      inspectCalls += 1;
      if (params.refresh === true || params.credentialAccess === "retry") {
        return { status: "ready", mode: params.credentialAccess ?? "refresh" };
      }
      return inspectGate.promise;
    }
    if (method === HARNESS_AUTH_METHOD) {
      if (params.action === "status") {
        authStatusCalls += 1;
        if (params.refresh === true) return { authenticated: true, refreshed: true };
        return authGate.promise;
      }
      authMutationCalls += 1;
      return { authenticated: true, mutated: params.action };
    }
    return {};
  });

  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;
  const post = (method: string, params: Record<string, unknown>) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    }).then((res) => res.json());

  // 1. Concurrent identical harness/inspect coalesce; retry and refresh bypass dedupe.
  const inspectA = post("codexhost/harness/inspect", { harnessId: "pi" });
  const inspectB = post("codexhost/harness/inspect", { harnessId: "pi" });
  const inspectRetry = post("codexhost/harness/inspect", {
    harnessId: "pi",
    credentialAccess: "retry",
  });
  const inspectRefresh = post("codexhost/harness/inspect", { harnessId: "pi", refresh: true });
  assert.deepEqual(await inspectRetry, { result: { status: "ready", mode: "retry" } });
  assert.deepEqual(await inspectRefresh, { result: { status: "ready", mode: "refresh" } });
  assert.equal(inspectCalls, 3);
  inspectGate.resolve({ status: "ready" });
  assert.deepEqual(await Promise.all([inspectA, inspectB]), [
    { result: { status: "ready" } },
    { result: { status: "ready" } },
  ]);

  // 2. Concurrent identical harness/auth(status) coalesce; refresh and non-status actions bypass dedupe.
  const authA = post(HARNESS_AUTH_METHOD, { harnessId: "pi", action: "status" });
  const authB = post(HARNESS_AUTH_METHOD, { harnessId: "pi", action: "status" });
  const authRefresh = post(HARNESS_AUTH_METHOD, {
    harnessId: "pi",
    action: "status",
    refresh: true,
  });
  const authSwitch = post(HARNESS_AUTH_METHOD, {
    harnessId: "pi",
    action: "switchAccount",
    accountId: "slot-2",
  });
  assert.deepEqual(await authRefresh, { result: { authenticated: true, refreshed: true } });
  assert.deepEqual(await authSwitch, { result: { authenticated: true, mutated: "switchAccount" } });
  assert.equal(authStatusCalls, 2);
  assert.equal(authMutationCalls, 1);
  authGate.resolve({ authenticated: true });
  assert.deepEqual(await Promise.all([authA, authB]), [
    { result: { authenticated: true } },
    { result: { authenticated: true } },
  ]);
});

it("clears in-flight probes started during a failed mutation", { timeout: 10_000 }, async (t) => {
  const host = new FakeChChannel();
  const mutationStarted = Promise.withResolvers<void>();
  const mutationGate = Promise.withResolvers<never>();
  const probeStarted = Promise.withResolvers<void>();
  const staleProbeGate = Promise.withResolvers<{ status: string }>();
  let probeCalls = 0;

  t.mock.method(host, "request", async (method: string, params: Record<string, unknown>) => {
    if (method === HARNESS_AUTH_METHOD && params.action === "switchAccount") {
      mutationStarted.resolve();
      return mutationGate.promise;
    }
    if (method === "codexhost/harness/inspect") {
      probeCalls += 1;
      if (probeCalls === 1) {
        probeStarted.resolve();
        return staleProbeGate.promise;
      }
      return { status: "ready", fresh: true };
    }
    return {};
  });

  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;
  const post = (method: string, params: Record<string, unknown>) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    }).then((res) => res.json());

  const mutation = post(HARNESS_AUTH_METHOD, {
    harnessId: "pi",
    action: "switchAccount",
    accountId: "slot-2",
  });
  await mutationStarted.promise;
  const midFlightProbe = post("codexhost/harness/inspect", { harnessId: "pi" });
  await probeStarted.promise;
  assert.equal(probeCalls, 1);

  mutationGate.reject(new Error("mutation failed"));
  const mutationReply = (await mutation) as { error?: { message?: string } };
  assert.match(mutationReply.error?.message ?? "", /mutation failed/u);

  const postMutationProbe = await post("codexhost/harness/inspect", { harnessId: "pi" });
  assert.deepEqual(postMutationProbe, { result: { status: "ready", fresh: true } });
  assert.equal(probeCalls, 2);

  staleProbeGate.resolve({ status: "stale" });
  assert.deepEqual(await midFlightProbe, { result: { status: "stale" } });
});

it("blocks non-local callers and remote peer hostId on codexhost/artifacts/openLocal with 403", async (t) => {
  const host = new FakeChChannel();
  let hostCalls = 0;
  t.mock.method(host, "request", async () => {
    hostCalls += 1;
    return { ok: true };
  });

  const server = createServer((request, response) => {
    const isRemote = request.headers["x-test-remote"] === "1";
    void serveChClientGateway(host, request, response, {
      auth: isRemote
        ? { userId: "u1", sessionId: "s1", source: "relay" }
        : { userId: "u1", sessionId: "s1", source: "local" },
      trust: { trustedProxies: new Set() },
      resolvePeerHost: () => ({ realtime: host }),
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;

  const remoteRes = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-remote": "1" },
    body: JSON.stringify({
      method: ARTIFACTS_OPEN_LOCAL_METHOD,
      params: { artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV", action: "open" },
    }),
  });
  assert.equal(remoteRes.status, 403);
  assert.equal(hostCalls, 0);

  const peerRes = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method: ARTIFACTS_OPEN_LOCAL_METHOD,
      hostId: "remote-peer:node-a",
      params: { artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV", action: "open" },
    }),
  });
  assert.equal(peerRes.status, 403);
  assert.equal(hostCalls, 0);
});

it("redacts ACP agent secrets and blocks refresh=true in unauthenticated or safeMode gateway requests", async (t) => {
  const host = new FakeChChannel();
  let hostCalls = 0;
  t.mock.method(host, "request", async (method: string) => {
    hostCalls += 1;
    if (method === CUSTOM_ACP_AGENTS_LIST_METHOD) {
      return {
        writable: true,
        agents: [
          {
            id: "acp.secret-bot",
            name: "Secret Bot",
            command: "/usr/local/bin/secret-bot",
            args: ["--acp"],
            env: { API_KEY: "super-secret" },
            mcpServers: [
              { name: "stdio-srv", command: "/bin/mcp", env: { MCP_SECRET: "hidden" } },
              {
                type: "http",
                name: "http-srv",
                url: "https://mcp.example.com",
                headers: { Authorization: "Bearer secret-token" },
              },
            ],
            enabled: true,
          },
        ],
      };
    }
    if (method === ACP_REGISTRY_INSTALL_STATUS_METHOD) {
      return {
        taskId: "11111111-1111-4111-8111-111111111111",
        status: "succeeded",
        result: {
          harnessId: "acp.secret-bot",
          record: {
            schemaVersion: 1,
            sourceUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
            agentId: "secret-bot",
            harnessId: "acp.secret-bot",
            name: "Secret Bot",
            version: "1.0.0",
            distributionKind: "npx",
            targetSpec: "secret-bot@1.0.0",
            installPath: "/tmp/secret-bot",
            command: "/tmp/secret-bot/bin",
            installedAt: "2026-12-30T00:00:00.000Z",
          },
          agent: {
            id: "acp.secret-bot",
            name: "Secret Bot",
            command: "/tmp/secret-bot/bin",
            args: [],
            env: { API_KEY: "super-secret" },
            enabled: true,
          },
          restartRequired: false,
        },
      };
    }
    return {
      writable: true,
      sourceUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
      agents: [],
    };
  });

  const server = createServer((request, response) => {
    void serveChClientGateway(host, request, response, {
      auth: LOCAL_CREDENTIAL,
      safeMode: true,
      trust: { trustedProxies: new Set() },
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ch/v1/rpc`;

  const refreshBlocked = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method: ACP_REGISTRY_LIST_METHOD, params: { refresh: true } }),
  });
  assert.equal(refreshBlocked.status, 403);
  assert.equal(hostCalls, 0);

  const listRes = (await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method: CUSTOM_ACP_AGENTS_LIST_METHOD, params: {} }),
  }).then((r) => r.json())) as {
    result: { writable: boolean; agents: Array<Record<string, unknown>> };
  };
  assert.equal(listRes.result.writable, false);
  const agent = listRes.result.agents[0]!;
  assert.equal("env" in agent, false);
  const mcpServers = agent.mcpServers as Array<Record<string, unknown>>;
  assert.equal("env" in mcpServers[0]!, false);
  assert.equal("headers" in mcpServers[1]!, false);

  const statusRes = (await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method: ACP_REGISTRY_INSTALL_STATUS_METHOD,
      params: { taskId: "11111111-1111-4111-8111-111111111111" },
    }),
  }).then((r) => r.json())) as {
    result: { status: string; result: { agent: Record<string, unknown> } };
  };
  assert.equal(statusRes.result.status, "succeeded");
  assert.equal("env" in statusRes.result.result.agent, false);
});
