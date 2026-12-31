import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  GROUPS_GET_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  type GroupAttachment,
  type GroupMessage,
  type GroupRoom,
  type RemotePeerHostId,
} from "@codexhost/shared-contracts";
import {
  GROUP_ATTACHMENT_DOWNLOAD_PATH,
  GROUP_ATTACHMENT_IMAGE_PATH,
  GROUP_ATTACHMENT_UPLOAD_PATH,
  serveGroupAttachmentDownload,
  serveGroupAttachmentImage,
  serveGroupAttachmentUpload,
  type RemoteGroupAttachmentsProxy,
} from "../src/group-attachments-http.ts";
import { WebGroups, remoteGroupRoomId } from "../src/groups.ts";
import {
  servePeerAttachments,
  type PeerAttachmentsDeps,
  type PeerAttachmentsRoute,
} from "../src/peer-attachments-http.ts";
import { handlePeerGroupMemberBridgeRequest } from "../src/peer-group-member-bridge.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import {
  RemotePeerAttachments,
  type PeerAttachmentEndpoint,
} from "../src/remote-peer-attachments.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";
import { WebFiles } from "../src/web-files.ts";
import { WebImages } from "../src/web-images.ts";
import { Workspaces } from "../src/workspaces.ts";
import { PNG } from "./support/image.ts";

const PNG_BYTES = Buffer.from(PNG, "base64");
const LOCAL_ROOM_ID = "11111111-1111-4111-8111-111111111111";
const REMOTE_ROOM_ID = "22222222-2222-4222-8222-222222222222";
const REMOTE_HOST_ID = "remote-peer:peer-b";
const PROJECTED_ROOM_ID = remoteGroupRoomId(REMOTE_HOST_ID, REMOTE_ROOM_ID);
const MEMBER_ID = "33333333-3333-4333-8333-333333333333";
const TIMESTAMP = "2026-12-07T00:00:00.000Z";

function makePeerEndpoint(
  origin: string,
  overrides: Partial<PeerAttachmentEndpoint> = {},
): PeerAttachmentEndpoint {
  return {
    record: {
      peerId: "peer-b",
      name: "Peer B",
      origin,
      token: "peer-secret",
      enabled: true,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    },
    state: "connected",
    manifest: {
      version: "1.0.0",
      platform: "darwin",
      hostname: "peer-b",
      epoch: "epoch-b",
      projects: [],
      capabilities: { attachments: 1, groupAttachments: 1 },
    },
    outboundFetchOptions: () => ({ allowLoopback: true }),
    ...overrides,
  };
}

async function startPeerServer(deps: PeerAttachmentsDeps) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (!pathname.startsWith("/api/peer/v1/")) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== "Bearer peer-secret") {
      res.writeHead(401).end();
      return;
    }
    const route = pathname.slice("/api/peer/v1/".length) as PeerAttachmentsRoute;
    void servePeerAttachments(req, res, route, deps);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startHubGroupServer(
  files: WebFiles,
  images: WebImages,
  remote?: RemoteGroupAttachmentsProxy,
) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname === GROUP_ATTACHMENT_UPLOAD_PATH) {
      void serveGroupAttachmentUpload(files, req, res, remote);
      return;
    }
    if (pathname === GROUP_ATTACHMENT_IMAGE_PATH) {
      void serveGroupAttachmentImage(images, req, res, remote);
      return;
    }
    if (pathname === GROUP_ATTACHMENT_DOWNLOAD_PATH) {
      void serveGroupAttachmentDownload(files, images, req, res, remote);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

it("advertises groupAttachments capability in peer manifest and projects it onto remote group rooms", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-group-cap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const ws = new Workspaces(data, root, true);
  const rpc = new RpcRegistry();

  const modernManifest = (await peerEndpoint(
    "GET",
    new URL("http://localhost/api/peer/v1/manifest"),
    {},
    ws,
    rpc,
    "epoch-1",
    "1.0.0",
    { attachments: true, groupAttachments: true },
  )) as { capabilities?: { attachments?: number; groupAttachments?: number } };
  assert.equal(modernManifest.capabilities?.attachments, 1);
  assert.equal(modernManifest.capabilities?.groupAttachments, 1);

  const legacyManifest = (await peerEndpoint(
    "GET",
    new URL("http://localhost/api/peer/v1/manifest"),
    {},
    ws,
    rpc,
    "epoch-1",
    "1.0.0",
    { attachments: true },
  )) as { capabilities?: { attachments?: number; groupAttachments?: number } };
  assert.equal(legacyManifest.capabilities?.attachments, 1);
  assert.equal(legacyManifest.capabilities?.groupAttachments, undefined);

  const baseRoom: GroupRoom = {
    roomId: REMOTE_ROOM_ID,
    title: "Remote Squad",
    defaultCwd: "/remote/workspace",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    lastSeq: 0,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    members: [
      {
        memberId: MEMBER_ID,
        threadId: "remote-thread-1",
        handle: "coder",
        displayName: "Coder",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: TIMESTAMP,
      },
    ],
  };

  const groupsRpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string) => {
        if (method === GROUPS_LIST_METHOD) return { rooms: [] } as T;
        throw new Error(`unexpected local method ${method}`);
      },
    },
    { emit: () => {} },
    {
      peers: () => [
        {
          hostId: REMOTE_HOST_ID,
          displayName: "Peer B",
          state: "connected",
          online: true,
          attachments: true,
          filePreview: true,
          host: {
            request: async <T>(method: string) => {
              if (method === GROUPS_LIST_METHOD) return { rooms: [baseRoom] } as T;
              throw new Error(`unexpected remote method ${method}`);
            },
          },
        },
      ],
      peer: () => undefined,
    },
  );
  groups.register(groupsRpc);
  const listed = await groupsRpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(listed.ok);
  const rooms = (listed.value as { rooms: GroupRoom[] }).rooms;
  assert.equal(rooms[0]?.remote?.attachments, true);
  assert.equal(rooms[0]?.remote?.filePreview, true);
});

it("streams remote group files and images to the peer, forwards attachments in messages, and proxies preview & download", async (t) => {
  const hubRoot = mkdtempSync(join(tmpdir(), "hub-group-att-"));
  const peerRoot = mkdtempSync(join(tmpdir(), "peer-group-att-"));
  t.after(() => {
    rmSync(hubRoot, { recursive: true, force: true });
    rmSync(peerRoot, { recursive: true, force: true });
  });

  const hubData = new DataDir(hubRoot);
  const hubImages = new WebImages(hubData);
  const hubFiles = new WebFiles(hubData, hubImages);

  const peerData = new DataDir(peerRoot);
  const peerImages = new WebImages(peerData);
  const peerFiles = new WebFiles(peerData, peerImages);

  const peerServer = await startPeerServer({
    sessions: {
      uploadFile: async () => {
        throw new Error("thread upload should not be called for group uploads");
      },
      localWorkspaceRoot: () => undefined,
    },
    files: peerFiles,
    images: peerImages,
    rpc: new RpcRegistry(),
  });
  t.after(() => peerServer.close());

  let activePeer: PeerAttachmentEndpoint | undefined = makePeerEndpoint(peerServer.origin);
  const peerAttachments = new RemotePeerAttachments();
  const remoteProxy: RemoteGroupAttachmentsProxy = {
    peerClient: (hostId) => (hostId === REMOTE_HOST_ID ? activePeer : undefined),
    uploadGroupAttachment: (peer, roomId, chunks, name, imageMediaType, contentLength) =>
      peerAttachments.uploadGroupAttachment(
        peer,
        roomId,
        chunks,
        name,
        imageMediaType,
        contentLength,
      ),
    serveGroupImage: (peer, attachmentId, req, res) =>
      peerAttachments.serveGroupImage(peer, attachmentId, req, res),
    serveGroupDownload: (peer, attachmentId, name, req, res) =>
      peerAttachments.serveGroupDownload(peer, attachmentId, name, req, res),
  };

  const hubServer = await startHubGroupServer(hubFiles, hubImages, remoteProxy);
  t.after(() => hubServer.close());

  // 1. Upload an ordinary file to the remote group room.
  const filePayload = Buffer.from("quarterly architecture report\nline 2\n", "utf8");
  const fileUploadRes = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_UPLOAD_PATH}?${new URLSearchParams({
      roomId: PROJECTED_ROOM_ID,
      name: "report.txt",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: filePayload,
    },
  );
  assert.equal(fileUploadRes.status, 200);
  const fileUploadBody = (await fileUploadRes.json()) as { ok: true; value: GroupAttachment };
  assert.equal(fileUploadBody.ok, true);
  assert.equal(fileUploadBody.value.kind, "file");
  assert.equal(fileUploadBody.value.name, "report.txt");
  assert.equal(fileUploadBody.value.bytes, filePayload.byteLength);
  assert.ok(fileUploadBody.value.attachmentId.startsWith("web-file:"));
  assert.ok(
    fileUploadBody.value.path.startsWith(peerFiles.directory),
    "uploaded file must live on the remote peer filesystem, not the hub",
  );
  assert.deepEqual(readdirSync(hubFiles.directory), []);

  // 2. Upload an image to the remote group room.
  const imageUploadRes = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_UPLOAD_PATH}?${new URLSearchParams({
      roomId: PROJECTED_ROOM_ID,
      name: "diagram.png",
      imageMediaType: "image/png",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: PNG_BYTES,
    },
  );
  assert.equal(imageUploadRes.status, 200);
  const imageUploadBody = (await imageUploadRes.json()) as { ok: true; value: GroupAttachment };
  assert.equal(imageUploadBody.ok, true);
  assert.equal(imageUploadBody.value.kind, "image");
  assert.equal(imageUploadBody.value.name, "diagram.png");
  assert.equal(imageUploadBody.value.mediaType, "image/png");
  assert.ok(imageUploadBody.value.attachmentId.startsWith("web-image:"));
  assert.ok(imageUploadBody.value.path.startsWith(peerImages.directory));
  assert.deepEqual(readdirSync(hubImages.directory), []);

  // 3. Post message carrying the remote-stored attachments through WebGroups and verify forwarding.
  const postedToPeer: Array<Record<string, unknown>> = [];
  const remoteRoom: GroupRoom = {
    roomId: REMOTE_ROOM_ID,
    title: "Remote Squad",
    defaultCwd: "/remote/workspace",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    lastSeq: 1,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    members: [],
  };
  const groupsRpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async () => {
        throw new Error("local host should not receive remote room post");
      },
    },
    { emit: () => {} },
    {
      peers: () => [],
      peer: (hostId) =>
        hostId === REMOTE_HOST_ID
          ? {
              hostId: REMOTE_HOST_ID,
              displayName: "Peer B",
              state: "connected",
              online: true,
              attachments: true,
              filePreview: true,
              host: {
                request: async <T>(method: string, params: Record<string, unknown>) => {
                  if (method === GROUPS_POST_MESSAGE_METHOD) {
                    postedToPeer.push(params);
                    const msg: GroupMessage = {
                      roomId: REMOTE_ROOM_ID,
                      seq: 1,
                      messageId: "msg-remote-1",
                      senderType: "user",
                      content: String(params.content ?? ""),
                      attachments: params.attachments as GroupAttachment[],
                      mentionedMemberIds: [],
                      hopCount: 0,
                      createdAt: TIMESTAMP,
                    };
                    return { room: remoteRoom, message: msg, awakenedMemberIds: [] } as T;
                  }
                  if (method === GROUPS_GET_METHOD) {
                    return { room: remoteRoom, messages: [], hasMore: false } as T;
                  }
                  throw new Error(`unexpected method ${method}`);
                },
              },
            }
          : undefined,
    },
  );
  groups.register(groupsRpc);
  const sentAttachments = [fileUploadBody.value, imageUploadBody.value];
  const postRes = await groupsRpc.dispatch(GROUPS_POST_MESSAGE_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      content: "Review these files",
      attachments: sentAttachments,
    },
  });
  assert.ok(postRes.ok);
  assert.equal(postedToPeer.length, 1);
  assert.equal(postedToPeer[0]?.roomId, REMOTE_ROOM_ID);
  assert.deepEqual(postedToPeer[0]?.attachments, sentAttachments);
  const returnedMessage = (postRes.value as { message: GroupMessage }).message;
  assert.equal(returnedMessage.roomId, PROJECTED_ROOM_ID);
  assert.deepEqual(returnedMessage.attachments, sentAttachments);

  // 4. Proxy remote group image preview (GET + ETag 304 + HEAD).
  const imageUrl = `${hubServer.origin}${GROUP_ATTACHMENT_IMAGE_PATH}?${new URLSearchParams({
    id: imageUploadBody.value.attachmentId,
    roomId: PROJECTED_ROOM_ID,
  })}`;
  const imgGet = await fetch(imageUrl);
  assert.equal(imgGet.status, 200);
  assert.equal(imgGet.headers.get("content-type"), "image/png");
  assert.equal(imgGet.headers.get("x-content-type-options"), "nosniff");
  const etag = imgGet.headers.get("etag");
  assert.ok(etag);
  assert.deepEqual(Buffer.from(await imgGet.arrayBuffer()), PNG_BYTES);

  const imgNotModified = await fetch(imageUrl, { headers: { "if-none-match": etag } });
  assert.equal(imgNotModified.status, 304);

  const imgHead = await fetch(imageUrl, { method: "HEAD" });
  assert.equal(imgHead.status, 200);
  assert.equal(imgHead.headers.get("content-length"), String(PNG_BYTES.byteLength));

  // 5. Proxy remote group file & image downloads (GET + HEAD).
  const fileDownloadUrl = `${hubServer.origin}${GROUP_ATTACHMENT_DOWNLOAD_PATH}?${new URLSearchParams(
    {
      id: fileUploadBody.value.attachmentId,
      roomId: PROJECTED_ROOM_ID,
      name: "季度架构报告.txt",
    },
  )}`;
  const fileDl = await fetch(fileDownloadUrl);
  assert.equal(fileDl.status, 200);
  assert.equal(fileDl.headers.get("content-type"), "application/octet-stream");
  assert.match(fileDl.headers.get("content-disposition") ?? "", /^attachment;/u);
  assert.match(fileDl.headers.get("content-disposition") ?? "", /filename\*=UTF-8''/u);
  assert.deepEqual(Buffer.from(await fileDl.arrayBuffer()), filePayload);

  const fileDlHead = await fetch(fileDownloadUrl, { method: "HEAD" });
  assert.equal(fileDlHead.status, 200);
  assert.equal(fileDlHead.headers.get("content-length"), String(filePayload.byteLength));

  const imgDl = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_DOWNLOAD_PATH}?${new URLSearchParams({
      id: imageUploadBody.value.attachmentId,
      roomId: PROJECTED_ROOM_ID,
      name: "diagram.png",
    })}`,
  );
  assert.equal(imgDl.status, 200);
  assert.deepEqual(Buffer.from(await imgDl.arrayBuffer()), PNG_BYTES);

  // 6. Reject path traversal & invalid IDs on both Hub and Peer.
  const badDownload = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_DOWNLOAD_PATH}?${new URLSearchParams({
      id: "web-file:../../etc/passwd",
      roomId: PROJECTED_ROOM_ID,
    })}`,
  );
  assert.equal(badDownload.status, 404);

  const nestedPeerUpload = await fetch(
    `${peerServer.origin}/api/peer/v1/group-attachments/upload?${new URLSearchParams({
      roomId: PROJECTED_ROOM_ID,
      name: "nested.txt",
    })}`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer peer-secret",
        "content-type": "application/octet-stream",
      },
      body: filePayload,
    },
  );
  assert.equal(nestedPeerUpload.status, 400);

  // 7. Report structured errors for legacy peers (missing groupAttachments capability) and offline peers.
  activePeer = makePeerEndpoint(peerServer.origin, {
    manifest: {
      version: "0.9.0",
      platform: "darwin",
      hostname: "peer-b",
      epoch: "epoch-b",
      projects: [],
      capabilities: { attachments: 1 },
    },
  });
  const legacyUploadRes = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_UPLOAD_PATH}?${new URLSearchParams({
      roomId: PROJECTED_ROOM_ID,
      name: "legacy.txt",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: filePayload,
    },
  );
  const legacyBody = (await legacyUploadRes.json()) as {
    ok: false;
    error: { code: string; message: string };
  };
  assert.equal(legacyBody.ok, false);
  assert.equal(legacyBody.error.code, "remote/group-attachments-unsupported");

  const legacyDlRes = await fetch(fileDownloadUrl);
  assert.equal(legacyDlRes.status, 501);

  activePeer = makePeerEndpoint(peerServer.origin, { state: "offline" });
  const offlineUploadRes = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_UPLOAD_PATH}?${new URLSearchParams({
      roomId: PROJECTED_ROOM_ID,
      name: "offline.txt",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: filePayload,
    },
  );
  const offlineBody = (await offlineUploadRes.json()) as {
    ok: false;
    error: { code: string; message: string };
  };
  assert.equal(offlineBody.ok, false);
  assert.equal(offlineBody.error.code, "remote/offline");
});

it("preserves local group upload, image preview, and direct download behavior", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "local-group-att-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const images = new WebImages(data);
  const files = new WebFiles(data, images);
  const hubServer = await startHubGroupServer(files, images);
  t.after(() => hubServer.close());

  const payload = Buffer.from("local attachment bytes", "utf8");
  const uploadRes = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_UPLOAD_PATH}?${new URLSearchParams({
      roomId: LOCAL_ROOM_ID,
      name: "local.txt",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: payload,
    },
  );
  const uploaded = (await uploadRes.json()) as { ok: true; value: GroupAttachment };
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.value.kind, "file");

  const dlRes = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_DOWNLOAD_PATH}?${new URLSearchParams({
      id: uploaded.value.attachmentId,
      name: "local.txt",
    })}`,
  );
  assert.equal(dlRes.status, 200);
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), payload);

  const imgUploadRes = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_UPLOAD_PATH}?${new URLSearchParams({
      roomId: LOCAL_ROOM_ID,
      name: "pic.png",
      imageMediaType: "image/png",
    })}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: PNG_BYTES,
    },
  );
  const imgUploaded = (await imgUploadRes.json()) as { ok: true; value: GroupAttachment };
  assert.equal(imgUploaded.ok, true);
  assert.equal(imgUploaded.value.kind, "image");

  const imgRes = await fetch(
    `${hubServer.origin}${GROUP_ATTACHMENT_IMAGE_PATH}?${new URLSearchParams({
      id: imgUploaded.value.attachmentId,
    })}`,
  );
  assert.equal(imgRes.status, 200);
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), PNG_BYTES);
});

it("stores a remote wake's unread file on the peer and refuses peers without groupAttachments", async (t) => {
  const peerRoot = mkdtempSync(join(tmpdir(), "peer-unread-file-"));
  t.after(() => rmSync(peerRoot, { recursive: true, force: true }));
  const peerData = new DataDir(peerRoot);
  const peerImages = new WebImages(peerData);
  const peerFiles = new WebFiles(peerData, peerImages);
  const peerServer = await startPeerServer({
    sessions: {
      uploadFile: async () => {
        throw new Error("unexpected thread upload");
      },
      localWorkspaceRoot: () => undefined,
    },
    files: peerFiles,
    images: peerImages,
    rpc: new RpcRegistry(),
  });
  t.after(() => peerServer.close());

  const store = (capabilities: { attachments: 1; groupAttachments?: 1 }) => {
    const endpoint = makePeerEndpoint(peerServer.origin);
    const client = { ...endpoint, isHttpReady: true };
    client.manifest = { ...endpoint.manifest!, capabilities };
    return handlePeerGroupMemberBridgeRequest(
      {
        operation: "storeUnreadFile",
        hostId: REMOTE_HOST_ID as RemotePeerHostId,
        input: {
          roomId: randomUUID(),
          name: "group-unread-seq-1-2.txt",
          text: `see thread://thr-1?hostId=${REMOTE_HOST_ID} 你好`,
        },
      },
      {
        peerManager: { client: () => client as never, peerHost: () => ({}) as never },
        peerAttachments: new RemotePeerAttachments(),
      },
    );
  };

  const legacy = await store({ attachments: 1 });
  assert.equal(legacy.ok, false);
  assert.deepEqual(readdirSync(peerFiles.directory), []);

  const first = await store({ attachments: 1, groupAttachments: 1 });
  assert.ok(first.ok);
  const { path } = first.value as { path: string };
  assert.ok(path.startsWith(peerFiles.directory));
  assert.equal(readFileSync(path, "utf8"), "see thread://thr-1?hostId=local 你好");
  // A retried wake stores the same content at the same path.
  const second = await store({ attachments: 1, groupAttachments: 1 });
  assert.ok(second.ok);
  assert.deepEqual(second.value, { path });

  await peerServer.close();
  assert.equal((await store({ attachments: 1, groupAttachments: 1 })).ok, false);
});
