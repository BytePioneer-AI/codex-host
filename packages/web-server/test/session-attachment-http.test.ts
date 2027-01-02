import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { ChAttachments } from "../src/ch-attachments.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import { ChThreadHistory } from "../src/ch-thread-history.ts";
import { ChThreadView } from "../src/ch-thread-view.ts";
import {
  RemotePeerAttachments,
  type PeerAttachmentEndpoint,
} from "../src/remote-peer-attachments.ts";
import { RequestTrust } from "../src/request-trust.ts";
import {
  decodeSessionAttachmentMeta,
  readAuthorizedSessionAttachment,
  serveSessionAttachment,
  SESSION_ATTACHMENT_ENDPOINT_HEADER,
  SESSION_ATTACHMENT_ENDPOINT_VALUE,
  SESSION_ATTACHMENT_HTTP_PATH,
  SESSION_ATTACHMENT_META_HEADER,
} from "../src/session-attachment-http.ts";
import { DataDir } from "../src/store.ts";
import { EventHub } from "../src/transport.ts";
import { inspectImage, WebImages } from "../src/web-images.ts";
import { VIEW_OPEN_GRACE_MS } from "../src/web-thread-state.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChHost, startFakeChDebugger } from "./support/ch-host.ts";
import { nativeImageInput, PNG } from "./support/image.ts";
import { startServer } from "./support/server.ts";

const PNG_BYTES = Buffer.from(PNG, "base64");
const NON_ASCII_FILENAME = '屏幕截图 🚀 "quote".png';
const NON_ASCII_DISK_FILENAME = NON_ASCII_FILENAME.replaceAll('"', "");

function createLocalView(attachments: ChAttachments, id: string, input: unknown[]) {
  const host = new FakeChHost();
  const row = host.add(id, "/workspace");
  row.turns[0]!.items[0]!.content = input;
  const view = new ChThreadView(
    { ...row, turns: [] },
    "fake",
    () => {},
    0,
    0,
    () => false,
    (parts) => attachments.project(id, parts),
    (path, key) => attachments.projectImageView(id, path, key),
  );
  view.update(structuredClone(row));
  return view;
}

it("shared reader returns raw local bytes matching legacy RPC base64 for history, imageView, generated, and queued images", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-attachment-local-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const attachments = new ChAttachments(new WebImages(new DataDir(join(root, "web"))));

  const userPath = join(root, NON_ASCII_DISK_FILENAME);
  const viewPath = join(root, "viewed.png");
  const queuedPath = join(root, "queued.png");
  writeFileSync(userPath, PNG_BYTES);
  writeFileSync(viewPath, PNG_BYTES);
  writeFileSync(queuedPath, PNG_BYTES);

  const host = new FakeChHost();
  const row = host.add("local-thread", root);
  row.turns[0]!.items = [
    {
      id: "u-1",
      type: "userMessage",
      content: nativeImageInput(userPath, "history image", NON_ASCII_FILENAME),
    },
    { id: "v-1", type: "imageView", path: viewPath },
    { id: "a-1", type: "agentMessage", phase: "final_answer", text: "Done" },
    {
      id: "g-1",
      type: "imageGeneration",
      status: "completed",
      result: `data:image/png;base64,${PNG}`,
    },
  ];
  const view = new ChThreadHistory(
    host,
    row,
    "codex",
    () => {},
    undefined,
    (parts) => attachments.project("local-thread", parts),
    (path, key) => attachments.projectImageView("local-thread", path, key),
  );
  await view.refresh();

  const queuedInput = nativeImageInput(queuedPath, "queued image");
  const projectedQueued = attachments.project("local-thread", queuedInput);
  view.log.setProjection("inbox", { "next-turn": [{ id: "q-1", content: projectedQueued }] });

  const userRef = (
    view.log.events.find((e) => e.type === "user/message")!.data as {
      content: Array<{ type: string; attachment?: { attachmentId: string; name?: string } }>;
    }
  ).content.find((part) => part.type === "image")!.attachment!;

  const assistantRefs = view.log.events
    .filter((e) => e.type === "assistant/message")
    .flatMap((e) =>
      (
        (
          e.data as {
            message?: { content?: Array<{ type: string; attachment?: { attachmentId: string } }> };
          }
        ).message?.content ?? []
      )
        .filter((part) => part.type === "image" && part.attachment)
        .map((part) => part.attachment!),
    );
  const imageViewRef = assistantRefs.find((ref) => ref.attachmentId.startsWith("ch-image:"))!;
  const generatedRef = assistantRefs.find((ref) =>
    ref.attachmentId.startsWith("generated-image:"),
  )!;
  const queuedRef = (
    projectedQueued.find((part) => (part as { type?: string }).type === "image") as {
      attachment: { attachmentId: string };
    }
  ).attachment;

  const localTarget = {
    readAttachmentBytes: (_sessionId: string, attachmentId: string) =>
      attachments.readBytesAsync(view, attachmentId, [queuedInput]),
  };

  for (const id of [
    userRef.attachmentId,
    imageViewRef.attachmentId,
    generatedRef.attachmentId,
    queuedRef.attachmentId,
  ]) {
    const binary = await readAuthorizedSessionAttachment(
      { sessions: localTarget },
      "local-thread",
      id,
    );
    const legacy = await attachments.readAsync(view, id, [queuedInput]);
    assert.deepEqual(binary.bytes, PNG_BYTES);
    assert.equal(binary.bytes.toString("base64"), legacy.data);
    assert.equal(binary.attachment.attachmentId, legacy.attachment.attachmentId);
    assert.ok(binary.etag);
  }
  assert.equal(userRef.name, NON_ASCII_FILENAME);
});

it("shared reader and HTTP handler stream remote peer /api/peer/v1/file bytes directly without base64 round-trip", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-attachment-remote-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  let peerFileRequests = 0;
  let peerDenial: { readonly status: number; readonly body?: string } | undefined;
  const remoteFilePath = `/remote/workspace/${NON_ASCII_FILENAME}`;
  const peerServer = createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/api/peer/v1/file") {
      peerFileRequests += 1;
      assert.equal(parsed.searchParams.get("threadId"), "remote-thread-1");
      assert.equal(parsed.searchParams.get("path"), remoteFilePath);
      if (peerDenial) {
        res
          .writeHead(peerDenial.status, { "content-type": "application/json" })
          .end(peerDenial.body);
        return;
      }
      res.writeHead(200, {
        "content-type": "image/png",
        "content-length": String(PNG_BYTES.byteLength),
      });
      res.end(PNG_BYTES);
      return;
    }
    res.writeHead(404).end();
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  t.after(() => new Promise<void>((resolveClose) => peerServer.close(() => resolveClose())));
  const peerPort = (peerServer.address() as { port: number }).port;

  const peer: PeerAttachmentEndpoint = {
    record: {
      peerId: "peer-1",
      name: "Peer 1",
      origin: `http://127.0.0.1:${peerPort}`,
      token: "peer-token",
      enabled: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    state: "connected",
    manifest: {
      version: "1.0.0",
      platform: "darwin",
      hostname: "peer-host",
      epoch: "epoch-1",
      projects: [],
      capabilities: { attachments: 1 },
    },
  };

  const remoteAttachments = new RemotePeerAttachments();
  const projector = remoteAttachments.projector("remote-thread-1");
  const view = new ChThreadView(
    {
      id: "web-remote:peer-1:remote-thread-1",
      cwd: "/remote/workspace",
      modelProvider: "codexhost",
      createdAt: 1000,
      updatedAt: 1000,
      status: { type: "idle" },
      turns: [],
    },
    "test-harness",
    () => {},
    0,
    0,
    () => false,
    projector.projectInput,
    projector.projectImage,
  );
  view.update({
    id: "web-remote:peer-1:remote-thread-1",
    cwd: "/remote/workspace",
    modelProvider: "codexhost",
    createdAt: 1000,
    updatedAt: 1001,
    status: { type: "idle" },
    turns: [
      {
        id: "turn-1",
        status: "completed",
        items: [
          {
            id: "u-1",
            type: "userMessage",
            content: nativeImageInput(remoteFilePath, "remote image", NON_ASCII_FILENAME),
          },
        ],
      },
    ],
  });

  const projectedRef = (
    view.log.events.find((e) => e.type === "user/message")!.data as {
      content: Array<{ type: string; attachment?: { attachmentId: string; name?: string } }>;
    }
  ).content.find((part) => part.type === "image")!.attachment!;

  const remoteTarget = {
    readAttachmentBytes: (sessionId: string, attachmentId: string) => {
      assert.equal(sessionId, "web-remote:peer-1:remote-thread-1");
      return remoteAttachments.readAttachmentBytes(peer, view, "remote-thread-1", attachmentId);
    },
  };

  const binary = await readAuthorizedSessionAttachment(
    { remoteSessions: remoteTarget },
    "web-remote:peer-1:remote-thread-1",
    projectedRef.attachmentId,
  );
  const legacy = await remoteAttachments.readAttachment(
    peer,
    view,
    "remote-thread-1",
    projectedRef.attachmentId,
  );
  assert.deepEqual(binary.bytes, PNG_BYTES);
  assert.equal(binary.bytes.toString("base64"), legacy.data);
  assert.equal(peerFileRequests, 2);

  // Exercise serveSessionAttachment directly over HTTP for the remote session.
  const trust = new RequestTrust(undefined);
  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    void serveSessionAttachment({ remoteSessions: remoteTarget }, trust, req, res);
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  t.after(() => new Promise<void>((resolveClose) => httpServer.close(() => resolveClose())));
  const httpPort = (httpServer.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${httpPort}`;

  const okUrl = new URL(SESSION_ATTACHMENT_HTTP_PATH, baseUrl);
  okUrl.searchParams.set("sessionId", "web-remote:peer-1:remote-thread-1");
  okUrl.searchParams.set("attachmentId", projectedRef.attachmentId);

  const okRes = await fetch(okUrl, { headers: { origin: baseUrl } });
  assert.equal(okRes.status, 200);
  assert.equal(
    okRes.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
    SESSION_ATTACHMENT_ENDPOINT_VALUE,
  );
  const metaHeader = okRes.headers.get(SESSION_ATTACHMENT_META_HEADER);
  assert.ok(metaHeader);
  const decodedMeta = decodeSessionAttachmentMeta(metaHeader);
  assert.ok(decodedMeta);
  assert.equal(decodedMeta.attachmentId, projectedRef.attachmentId);
  assert.equal(decodedMeta.name, NON_ASCII_FILENAME);
  assert.equal(decodedMeta.bytes, PNG_BYTES.byteLength);
  assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), PNG_BYTES);

  // A current user's remote credentials can be revoked even with a previously valid ETag.
  const previousEtag = okRes.headers.get("etag");
  assert.ok(previousEtag);
  for (const failure of [
    { status: 401, code: "remote/auth-error" },
    { status: 403, code: "remote/auth-error" },
    {
      status: 403,
      body: JSON.stringify({ error: { message: "Access denied" } }),
      code: "remote/request-failed",
    },
  ]) {
    peerDenial = failure;
    const response = await fetch(okUrl, {
      headers: { origin: baseUrl, "if-none-match": previousEtag },
    });
    assert.equal(response.status, failure.status);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("etag"), null);
    assert.deepEqual(await response.json(), {
      error: {
        code: failure.code,
        message: failure.body ? "Access denied" : "Remote peer rejected the access token",
        details: { httpStatus: failure.status },
      },
    });
  }
  peerDenial = undefined;

  // Unauthorized attachment ID must never return 304 even with If-None-Match: *.
  const deniedUrl = new URL(SESSION_ATTACHMENT_HTTP_PATH, baseUrl);
  deniedUrl.searchParams.set("sessionId", "web-remote:peer-1:remote-thread-1");
  deniedUrl.searchParams.set("attachmentId", "peer-image:unauthorized");
  const deniedRes = await fetch(deniedUrl, {
    headers: { origin: baseUrl, "if-none-match": "*" },
  });
  assert.equal(deniedRes.status, 404);
  assert.equal(
    deniedRes.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
    SESSION_ATTACHMENT_ENDPOINT_VALUE,
  );
});

it("/api/session-attachment enforces auth, same-origin, param whitelist, 304 ordering, and non-ASCII metadata header", async (t) => {
  const host = new FakeChHost();
  host.add("other-thread", "/project");
  const root = mkdtempSync(join(tmpdir(), "session-attachment-http-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const imageFilePath = join(root, NON_ASCII_DISK_FILENAME);
  writeFileSync(imageFilePath, PNG_BYTES);
  const content = nativeImageInput(imageFilePath, "Non-ASCII screenshot", NON_ASCII_FILENAME);
  const desktopThread = host.add("desktop", "/project");
  desktopThread.turns[0]!.items[0]!.content = content;

  const tempAttachments = new ChAttachments(new WebImages(new DataDir(join(root, "probe"))));
  const projected = createLocalView(tempAttachments, "desktop", content);
  const attachmentId = (
    projected.log.events.find((e) => e.type === "user/message")!.data as {
      content: Array<{ type: string; attachment?: { attachmentId: string } }>;
    }
  ).content.find((part) => part.type === "image")!.attachment!.attachmentId;

  const debug = await startFakeChDebugger(host);
  t.after(() => debug.close());
  const url = new URL(
    await startServer(
      t,
      resolve(import.meta.dirname, ".."),
      ["--import", "tsx", "src/main.ts"],
      [
        "--session-source",
        "codexhost",
        "--ch-cdp",
        debug.endpoint,
        "--adapters",
        "test/fake-harness",
      ],
      { authenticated: true },
    ),
  );
  const token = url.searchParams.get("token");
  assert.ok(token);

  const authHeaders = {
    authorization: `Bearer ${token}`,
    origin: url.origin,
  };
  const makeUrl = (params: Record<string, string>) => {
    const endpoint = new URL(SESSION_ATTACHMENT_HTTP_PATH, url.origin);
    for (const [k, v] of Object.entries(params)) endpoint.searchParams.set(k, v);
    return endpoint;
  };

  // 1. Unauthenticated rejected with 401 (never 304 even with If-None-Match: *).
  const unauth = await fetch(makeUrl({ sessionId: "desktop", attachmentId }), {
    headers: { "if-none-match": "*" },
  });
  assert.equal(unauth.status, 401);

  // 2. Cross-origin rejected with 403 (never 304 even with If-None-Match: *).
  const crossOrigin = await fetch(makeUrl({ sessionId: "desktop", attachmentId }), {
    headers: {
      authorization: `Bearer ${token}`,
      origin: "http://evil.invalid",
      "if-none-match": "*",
    },
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(
    crossOrigin.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
    SESSION_ATTACHMENT_ENDPOINT_VALUE,
  );

  // 3. Non-GET/HEAD method rejected with 405.
  const badMethod = await fetch(makeUrl({ sessionId: "desktop", attachmentId }), {
    method: "POST",
    headers: authHeaders,
  });
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get("allow"), "GET, HEAD");
  assert.equal(
    badMethod.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
    SESSION_ATTACHMENT_ENDPOINT_VALUE,
  );

  // 4. Illegal query parameters (path, host, cwd, url, missing params, duplicates) rejected with 400.
  const illegalUrls: URL[] = [
    makeUrl({ sessionId: "desktop", attachmentId, path: "/etc/passwd" }),
    makeUrl({ sessionId: "desktop", attachmentId, host: "127.0.0.1" }),
    makeUrl({ sessionId: "desktop", attachmentId, cwd: "/tmp" }),
    makeUrl({ sessionId: "desktop", attachmentId, url: "http://127.0.0.1/secret" }),
    makeUrl({ sessionId: "desktop" }),
    makeUrl({ attachmentId }),
  ];
  const dupUrl = makeUrl({ sessionId: "desktop", attachmentId });
  dupUrl.searchParams.append("sessionId", "other-thread");
  illegalUrls.push(dupUrl);

  for (const illegalUrl of illegalUrls) {
    const res = await fetch(illegalUrl, { headers: { ...authHeaders, "if-none-match": "*" } });
    assert.equal(res.status, 400, `expected 400 for ${illegalUrl.search}`);
    assert.equal(
      res.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
      SESSION_ATTACHMENT_ENDPOINT_VALUE,
    );
    const body = (await res.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, "session/attachment-invalid");
  }

  // 5. Cross-session or raw-path attachmentId rejected with 404 (never 304 even with If-None-Match: *).
  for (const [sid, aid] of [
    ["other-thread", attachmentId],
    ["desktop", imageFilePath],
    ["desktop", "ch-image:0000000000000000000000000000000000000000000000000000000000000000"],
  ] as const) {
    const denied = await fetch(makeUrl({ sessionId: sid, attachmentId: aid }), {
      headers: { ...authHeaders, "if-none-match": "*" },
    });
    assert.equal(denied.status, 404);
    assert.equal(
      denied.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
      SESSION_ATTACHMENT_ENDPOINT_VALUE,
    );
    const body = (await denied.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, "session/attachment-not-found");
  }

  // 6. Authorized GET succeeds with binary PNG, security headers, ETag, and UTF-8 safe metadata header.
  const ok = await fetch(makeUrl({ sessionId: "desktop", attachmentId }), {
    headers: authHeaders,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "private, no-cache");
  assert.equal(ok.headers.get("vary"), "Authorization, Cookie");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.equal(ok.headers.get("content-length"), String(PNG_BYTES.byteLength));
  assert.equal(
    ok.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
    SESSION_ATTACHMENT_ENDPOINT_VALUE,
  );
  const etag = ok.headers.get("etag");
  assert.ok(etag);
  const rawMeta = ok.headers.get(SESSION_ATTACHMENT_META_HEADER);
  assert.ok(rawMeta && /^[A-Za-z0-9_-]+$/u.test(rawMeta));
  const meta = decodeSessionAttachmentMeta(rawMeta);
  assert.ok(meta);
  assert.equal(meta.attachmentId, attachmentId);
  assert.equal(meta.mediaType, "image/png");
  assert.equal(meta.bytes, PNG_BYTES.byteLength);
  assert.equal(meta.width, 32);
  assert.equal(meta.height, 24);
  assert.equal(meta.name, NON_ASCII_FILENAME);
  assert.ok(meta.fingerprint);
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG_BYTES);

  // 7. HEAD returns matching headers and empty body.
  const head = await fetch(makeUrl({ sessionId: "desktop", attachmentId }), {
    method: "HEAD",
    headers: authHeaders,
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("etag"), etag);
  assert.equal(head.headers.get("content-length"), String(PNG_BYTES.byteLength));
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  // 8. Conditional GET returns 304 ONLY after auth + same-origin + attachment authorization pass.
  const notModified = await fetch(makeUrl({ sessionId: "desktop", attachmentId }), {
    headers: { ...authHeaders, "if-none-match": etag },
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get("etag"), etag);
  assert.equal(
    notModified.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
    SESSION_ATTACHMENT_ENDPOINT_VALUE,
  );
  assert.equal((await notModified.arrayBuffer()).byteLength, 0);

  // 9. Legacy JSON-RPC session/attachment still returns identical base64 payload.
  const rpcRes = await fetch(new URL("/api/session/attachment", url.origin), {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: "legacy-rpc-check",
      method: "session/attachment",
      payload: { args: { request: { sessionId: "desktop", attachmentId } } },
    }),
  });
  assert.equal(rpcRes.status, 200);
  const rpcBody = (await rpcRes.json()) as {
    result: { ok: boolean; value: { attachment: { name?: string }; data: string } };
  };
  assert.equal(rpcBody.result.ok, true);
  assert.equal(rpcBody.result.value.data, PNG);
  assert.equal(rpcBody.result.value.attachment.name, NON_ASCII_FILENAME);

  // 10. Tampering with the underlying file breaks fingerprint verification -> 404, NEVER 304.
  writeFileSync(imageFilePath, Buffer.from("not-the-original-image-bytes"));
  const tampered = await fetch(makeUrl({ sessionId: "desktop", attachmentId }), {
    headers: { ...authHeaders, "if-none-match": etag },
  });
  assert.equal(tampered.status, 404);
  assert.equal(
    tampered.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
    SESSION_ATTACHMENT_ENDPOINT_VALUE,
  );
});

it("protects local ChSessions views from pressure eviction while readAttachmentBytes is in flight", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-attachment-evict-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = new DataDir(join(root, "web"));
  const workspaces = new Workspaces(dataDir);
  const events = new EventHub("ch-attachment-evict-guard");
  const images = new WebImages(dataDir);
  const storedPath = images.store(inspectImage(PNG_BYTES));

  const host = new FakeChHost();
  const thread = host.add("local-attachment-guard", root);
  thread.turns[0]!.items = [
    {
      id: "u-1",
      type: "userMessage",
      content: nativeImageInput(storedPath, "protected image", "guard.png"),
    },
  ];

  const probeAttachments = new ChAttachments(images);
  const probeView = createLocalView(
    probeAttachments,
    thread.id,
    thread.turns[0]!.items[0]!.content!,
  );
  const attachmentId = (
    probeView.log.events.find((e) => e.type === "user/message")!.data as {
      content: Array<{ type: string; attachment?: { attachmentId: string } }>;
    }
  ).content.find((part) => part.type === "image")!.attachment!.attachmentId;

  const sessions = new ChSessions(
    host,
    workspaces,
    events,
    images,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { maxBytes: 1, maxViews: 0, openGraceMs: 0 },
  );
  t.after(() => sessions.close());

  const readEntered = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  t.after(() => releaseRead.resolve());
  const originalReadBytes = images.readBytes.bind(images);
  let pauseNextRead = false;
  (images as unknown as { readBytes: (id: string) => unknown }).readBytes = async (id: string) => {
    if (pauseNextRead) {
      pauseNextRead = false;
      readEntered.resolve();
      await releaseRead.promise;
    }
    return originalReadBytes(id);
  };

  // Warm the view first, then start a paused attachment read.
  const firstRead = await sessions.readAttachmentBytes(thread.id, attachmentId);
  assert.deepEqual(firstRead.bytes, PNG_BYTES);

  pauseNextRead = true;
  const inflightRead = sessions.readAttachmentBytes(thread.id, attachmentId);
  await readEntered.promise;

  // Pressure eviction must NOT evict the view while readAttachmentBytes holds it.
  const duringRead = sessions.evictUnderPressure(Date.now() + VIEW_OPEN_GRACE_MS + 1);
  assert.deepEqual(duringRead.evictedIds, []);
  assert.equal(duringRead.softOverflow, true);

  // After attachment reading completes, the idle view becomes evictable under pressure.
  releaseRead.resolve();
  const secondRead = await inflightRead;
  assert.deepEqual(secondRead.bytes, PNG_BYTES);

  const afterRead = sessions.evictUnderPressure(Date.now() + VIEW_OPEN_GRACE_MS + 1);
  assert.deepEqual(afterRead.evictedIds, [thread.id]);
});
