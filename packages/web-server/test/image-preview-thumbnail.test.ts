/** Focused behavior tests for owning-host image thumbnails, Peer proxy passthrough, and legacy fallback. */
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { it } from "node:test";
import { build } from "esbuild";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections } from "../src/auth.ts";
import { ChThreadView, type ChThread } from "../src/ch-thread-view.ts";
import {
  GROUP_ATTACHMENT_DOWNLOAD_PATH,
  GROUP_ATTACHMENT_IMAGE_PATH,
  GROUP_ATTACHMENT_UPLOAD_PATH,
  serveGroupAttachmentImage,
  serveGroupAttachmentUpload,
  type RemoteGroupAttachmentsProxy,
} from "../src/group-attachments-http.ts";
import { remoteGroupRoomId } from "../src/groups.ts";
import {
  decodeJpegToRgba,
  decodePngToRgba,
  encodeRgbaToJpeg,
  encodeRgbaToPng,
  isAnimatedOrVectorImage,
} from "../src/image-preview-codec.ts";
import {
  computeThumbnailTargetSize,
  IMAGE_PREVIEW_HEADER,
  IMAGE_PREVIEW_THUMBNAIL_VALUE,
  ImagePreviewThumbnailService,
  isThumbnailAbortError,
  type ImagePreviewRequest,
  normalizePreviewWidth,
  resolveHttpImagePreview,
  thumbnailVariantETag,
} from "../src/image-preview-thumbnail.ts";
import { serveLocalImage } from "../src/local-image-http.ts";
import { packReleaseWebShared } from "../src/pack-release.ts";
import {
  servePeerAttachments,
  type PeerAttachmentsDeps,
  type PeerAttachmentsRoute,
} from "../src/peer-attachments-http.ts";
import {
  RemotePeerAttachments,
  type PeerAttachmentEndpoint,
} from "../src/remote-peer-attachments.ts";
import { PEER_IMAGE_ORIGINAL_DIMENSIONS_HEADER } from "../src/peer-image-http.ts";
import { RequestTrust } from "../src/request-trust.ts";
import {
  decodeSessionAttachmentMeta,
  serveSessionAttachment,
  SESSION_ATTACHMENT_ENDPOINT_HEADER,
  SESSION_ATTACHMENT_ENDPOINT_VALUE,
  SESSION_ATTACHMENT_HTTP_PATH,
  SESSION_ATTACHMENT_META_HEADER,
} from "../src/session-attachment-http.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";
import { WebFiles } from "../src/web-files.ts";
import { inspectImage, WebImages } from "../src/web-images.ts";
import { FakeChChannel, startFakeChChannel } from "./support/ch-channel.ts";
import { nativeImageInput, PNG } from "./support/image.ts";
import { startServer as startGatewayProcess } from "./support/server.ts";

const TINY_PNG_BYTES = Buffer.from(PNG, "base64");
const REMOTE_HOST_ID = "remote-peer:peer-thumb";
const REMOTE_ROOM_ID = "22222222-2222-4222-8222-222222222222";
const PROJECTED_ROOM_ID = remoteGroupRoomId(REMOTE_HOST_ID, REMOTE_ROOM_ID);
const TIMESTAMP = "2027-01-02T00:00:00.000Z";

/** Deterministic synthetic tall text-heavy UI screenshot PNG (no user data). */
async function buildSyntheticTallScreenshotPng(width = 1179, height = 2556): Promise<Buffer> {
  const rgba = new Uint8Array(width * height * 4);
  let seed = 0x13579bdf;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  };
  for (let y = 0; y < height; y += 1) {
    const inCard = y % 300 > 24 && y % 300 < 276;
    const inTextBand = inCard && y % 26 >= 6 && y % 26 <= 19;
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      let r = 18;
      let g = 20;
      let b = 26;
      if (inCard && x > 48 && x < width - 48) {
        const dither = (nextRand() % 11) - 5;
        r = Math.max(0, Math.min(255, 32 + ((x * 5 + y * 3) % 9) + dither));
        g = Math.max(0, Math.min(255, 36 + ((x * 3 + y * 7) % 9) + dither));
        b = Math.max(0, Math.min(255, 44 + ((x * 7 + y * 5) % 9) + dither));
        if (inTextBand && x > 80 && x < width - 90) {
          const cx = x % 16;
          const cy = y % 26;
          const hash =
            Math.imul(Math.floor(x / 16) + 1, 73856093) ^
            Math.imul(Math.floor(y / 26) + 1, 19349663);
          const stroke =
            ((hash & 1) !== 0 && cx >= 2 && cx <= 4) ||
            ((hash & 2) !== 0 && cx >= 9 && cx <= 11) ||
            ((hash & 4) !== 0 && cy >= 8 && cy <= 10 && cx >= 2 && cx <= 12) ||
            ((hash & 8) !== 0 && cy >= 14 && cy <= 16 && cx >= 2 && cx <= 12);
          if (stroke && (hash & 0x10) !== 0) {
            const palette = (hash >>> 5) & 3;
            if (palette === 0) {
              r = 238;
              g = 242;
              b = 248;
            } else if (palette === 1) {
              r = 105;
              g = 185;
              b = 255;
            } else if (palette === 2) {
              r = 130;
              g = 232;
              b = 152;
            } else {
              r = 250;
              g = 180;
              b = 110;
            }
          }
        }
      }
      rgba[p] = r;
      rgba[p + 1] = g;
      rgba[p + 2] = b;
      rgba[p + 3] = 255;
    }
  }
  return encodeRgbaToPng({ width, height, data: rgba, hasAlpha: false });
}

/** Build a synthetic textured PNG with real transparency (like a rounded window screenshot with shadow). */
async function buildTransparentPng(width = 960, height = 720): Promise<Buffer> {
  const rgba = new Uint8Array(width * height * 4);
  let seed = 0x9e3779b9;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const inMargin = x < 48 || x >= width - 48 || y < 48 || y >= height - 48;
      if (inMargin) {
        rgba[p] = 0;
        rgba[p + 1] = 0;
        rgba[p + 2] = 0;
        rgba[p + 3] = x < 24 || y < 24 ? 0 : 96;
      } else {
        rgba[p] = ((x * 255) / width + (nextRand() % 32)) & 0xff;
        rgba[p + 1] = ((y * 255) / height + (nextRand() % 32)) & 0xff;
        rgba[p + 2] = (128 + (nextRand() % 64)) & 0xff;
        rgba[p + 3] = 255;
      }
    }
  }
  return encodeRgbaToPng({ width, height, data: rgba, hasAlpha: true });
}

/** Build a minimal valid GIF89a image (1x1). */
const MINIMAL_GIF_BYTES = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

/** Build a minimal APNG by inserting an `acTL` chunk before `IDAT` in a valid PNG. */
function injectApngActl(pngBytes: Buffer): Buffer {
  const idatOffset = pngBytes.indexOf(Buffer.from("IDAT", "ascii")) - 4;
  assert.ok(idatOffset > 8);
  const actl = Buffer.alloc(20);
  actl.writeUInt32BE(8, 0);
  actl.write("acTL", 4, "ascii");
  actl.writeUInt32BE(2, 8); // num_frames
  actl.writeUInt32BE(0, 12); // num_plays
  actl.writeUInt32BE(0, 16); // CRC placeholder (not validated by header probe)
  return Buffer.concat([pngBytes.subarray(0, idatOffset), actl, pngBytes.subarray(idatOffset)]);
}

/** Inject a little-endian EXIF APP1 Orientation tag right after SOI in a JPEG. */
function injectExifOrientation(jpegBytes: Buffer, orientation: number): Buffer {
  assert.equal(jpegBytes[0], 0xff);
  assert.equal(jpegBytes[1], 0xd8);
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4); // IFD0 offset
  tiff.writeUInt16LE(1, 8); // 1 entry
  tiff.writeUInt16LE(0x0112, 10); // Orientation tag
  tiff.writeUInt16LE(3, 12); // SHORT
  tiff.writeUInt32LE(1, 14); // count 1
  tiff.writeUInt16LE(orientation, 18);
  tiff.writeUInt32LE(0, 22); // next IFD
  const exifHeader = Buffer.from("Exif\0\0", "ascii");
  const segPayload = Buffer.concat([exifHeader, tiff]);
  const app1 = Buffer.alloc(4 + segPayload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(segPayload.length + 2, 2);
  segPayload.copy(app1, 4);
  return Buffer.concat([jpegBytes.subarray(0, 2), app1, jpegBytes.subarray(2)]);
}

function thumbnailSource(bytes: Buffer) {
  const {
    leaf,
    ref: { mediaType, width, height },
  } = inspectImage(bytes);
  return { bytes, leaf, mediaType, width, height };
}

function preview(previewWidth = 768): ImagePreviewRequest {
  return { kind: "thumbnail", previewWidth };
}

function rotatedJpeg(): Buffer {
  const width = 1200;
  const height = 600;
  const data = new Uint8Array(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) {
    data[offset] = (((offset / 4) % width) * 255) / width;
    data[offset + 1] = (Math.floor(offset / (width * 4)) * 255) / height;
    data[offset + 2] = 90;
    data[offset + 3] = 255;
  }
  return injectExifOrientation(encodeRgbaToJpeg({ width, height, data, hasAlpha: false }, 92), 6);
}

function makePeerEndpoint(
  origin: string,
  overrides: Partial<PeerAttachmentEndpoint> = {},
): PeerAttachmentEndpoint {
  return {
    record: {
      peerId: "peer-thumb",
      name: "Owning Peer",
      origin,
      token: "peer-secret",
      enabled: true,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    },
    state: "connected",
    manifest: {
      version: "1.0.0",
      platform: "linux",
      hostname: "owning-peer",
      epoch: "epoch-thumb",
      projects: [],
      capabilities: { attachments: 1, groupAttachments: 1 },
    },
    outboundFetchOptions: () => ({ allowLoopback: true }),
    ...overrides,
  };
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) res.writeHead(500).end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

it("retains screenshot text resolution, transparency and JPEG orientation in the bounded memory cache", async (t) => {
  for (const [input, expected] of [
    [50, 128],
    [660, 704],
    [768, 768],
    [4000, 1600],
  ]) {
    assert.equal(normalizePreviewWidth(input), expected);
  }
  assert.deepEqual(computeThumbnailTargetSize(1179, 2556, 768), {
    width: 768,
    height: 1665,
    resized: true,
  });
  const ultraTall = computeThumbnailTargetSize(1179, 12000, 768);
  assert.ok(ultraTall.height <= 4096);
  assert.ok(ultraTall.width * ultraTall.height <= 2_400_000);

  const service = new ImagePreviewThumbnailService({ maxMemoryEntries: 1 });
  t.after(() => service.dispose());
  const tall = thumbnailSource(await buildSyntheticTallScreenshotPng());
  const thumb = await service.prepare(tall, preview());
  assert.equal(thumb.isThumbnail, true);
  assert.equal(thumb.mediaType, "image/jpeg");
  assert.deepEqual(
    [thumb.width, thumb.height, thumb.originalWidth, thumb.originalHeight],
    [768, 1665, 1179, 2556],
  );
  assert.equal(thumb.etag, thumbnailVariantETag(tall.leaf, 768));
  assert.notEqual(thumb.etag, '"' + tall.leaf + '"');
  assert.ok(thumb.bytes.length < tall.bytes.length * 0.25);
  const decodedThumb = decodeJpegToRgba(thumb.bytes, 16_000_000);
  assert.deepEqual([decodedThumb?.width, decodedThumb?.height], [768, 1665]);
  assert.equal((await service.prepare(tall, preview())).bytes, thumb.bytes);

  const alpha = await service.prepare(thumbnailSource(await buildTransparentPng()), preview(256));
  assert.equal(alpha.isThumbnail, true);
  assert.equal(alpha.mediaType, "image/png");
  assert.deepEqual([alpha.width, alpha.height], [256, 192]);
  assert.equal((await decodePngToRgba(alpha.bytes, 16_000_000))?.hasAlpha, true);
  assert.equal(service.stats().memoryEntries, 1);
  assert.notEqual((await service.prepare(tall, preview())).bytes, thumb.bytes);
  service.clear();
  const afterColdStart = await resolveHttpImagePreview(tall, preview(), thumb.etag, { service });
  assert.equal(afterColdStart.notModified, true);
  assert.equal(afterColdStart.etag, thumb.etag);
  assert.equal(afterColdStart.bytes.length, 0);
  assert.equal(service.stats().memoryEntries, 0);

  const jpeg = await service.prepare(thumbnailSource(rotatedJpeg()), preview(320));
  assert.equal(jpeg.isThumbnail, true);
  assert.equal(jpeg.mediaType, "image/jpeg");
  assert.deepEqual(
    [jpeg.width, jpeg.height, jpeg.originalWidth, jpeg.originalHeight],
    [320, 640, 600, 1200],
  );

  const apngBytes = injectApngActl(tall.bytes);
  assert.equal(isAnimatedOrVectorImage(apngBytes, "image/png"), true);
  const animatedWebpHeader = Buffer.concat([
    Buffer.from("RIFF", "ascii"),
    Buffer.from([20, 0, 0, 0]),
    Buffer.from("WEBPVP8X", "ascii"),
    Buffer.from([10, 0, 0, 0, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  ]);
  assert.equal(isAnimatedOrVectorImage(animatedWebpHeader, "image/webp"), true);
  for (const bytes of [MINIMAL_GIF_BYTES, apngBytes, TINY_PNG_BYTES]) {
    const source = thumbnailSource(bytes);
    const result = await service.prepare(source, preview());
    assert.equal(result.isThumbnail, false);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(result.etag, '"' + source.leaf + '"');
  }
});

it("serves authorized variants and originals through Hub and Peer with compatible session metadata", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-thumb-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tall = await buildSyntheticTallScreenshotPng();
  const peerWorkspace = join(root, "workspace");
  mkdirSync(peerWorkspace);
  const images = {
    "tall.png": tall,
    "rotated.jpg": rotatedJpeg(),
    "strip.png": await buildSyntheticTallScreenshotPng(8192, 128),
  };
  for (const [name, bytes] of Object.entries(images))
    writeFileSync(join(peerWorkspace, name), bytes);
  writeFileSync(join(peerWorkspace, "anim.gif"), MINIMAL_GIF_BYTES);

  const threadId = "thread-peer-1";
  const sessionId = "web-remote:peer-thumb:" + threadId;
  const trust = new RequestTrust(undefined);
  const peerData = new DataDir(join(root, "peer-data"));
  const hubData = new DataDir(join(root, "hub-data"));
  const peerImages = new WebImages(peerData);
  const hubImages = new WebImages(hubData);
  const hubFiles = new WebFiles(hubData, hubImages);
  const peerTokens = new AccessTokenStore(peerData);
  const hubTokens = new AccessTokenStore(hubData);
  const peerAuth = new AccessAuth(peerTokens, trust, new CredentialConnections());
  const hubAuth = new AccessAuth(hubTokens, trust, new CredentialConnections());
  const peerDeps: PeerAttachmentsDeps = {
    sessions: {
      uploadFile: async () => {
        throw new Error("unexpected session upload");
      },
      localWorkspaceRoot: (id) => (id === threadId ? peerWorkspace : undefined),
    },
    images: peerImages,
    files: new WebFiles(peerData, peerImages),
    rpc: new RpcRegistry(),
  };
  const peerReplies: { status: number; bytes: number }[] = [];
  const realPeer = await startServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if ((await peerAuth.gate(req, res, pathname)).handled) return;
    const end = res.end.bind(res);
    res.end = ((body?: unknown, ...args: unknown[]) => {
      const bytes = Buffer.isBuffer(body)
        ? body.length
        : typeof body === "string"
          ? Buffer.byteLength(body)
          : 0;
      peerReplies.push({ status: res.statusCode, bytes });
      return (end as (...arguments_: unknown[]) => ServerResponse)(body, ...args);
    }) as typeof res.end;
    await servePeerAttachments(
      req,
      res,
      pathname.slice("/api/peer/v1/".length) as PeerAttachmentsRoute,
      peerDeps,
    );
  });
  t.after(() => realPeer.close());

  const remote = new RemotePeerAttachments();
  const validPeer = makePeerEndpoint(realPeer.origin);
  validPeer.record.token = peerTokens.current().secret;
  let activePeer = validPeer;
  const projector = remote.projector(threadId);
  const initialThread: ChThread = {
    id: sessionId,
    cwd: peerWorkspace,
    modelProvider: "codexhost",
    createdAt: 1000,
    updatedAt: 1000,
    status: { type: "idle" },
    turns: [],
  };
  const view = new ChThreadView(
    initialThread,
    "codex",
    () => {},
    0,
    0,
    () => false,
    projector.projectInput,
    projector.projectImage,
  );
  view.update({
    ...initialThread,
    updatedAt: 1001,
    turns: [
      {
        id: "turn-1",
        status: "completed",
        items: Object.keys(images).map((name, i) => ({
          id: "user-" + i,
          type: "userMessage",
          content: nativeImageInput(join(peerWorkspace, name), "inspect", name),
        })),
      },
    ],
  });
  const attachments = new Map(
    view.log.events
      .filter((event) => event.type === "user/message")
      .map((event) => {
        const payload = event.data as {
          content: { type: string; attachment?: { name: string; attachmentId: string } }[];
        };
        const attachment = payload.content.find((part) => part.type === "image")?.attachment;
        assert.ok(attachment);
        return [attachment.name, attachment.attachmentId];
      }),
  );

  const remoteGroup: RemoteGroupAttachmentsProxy = {
    peerClient: (hostId) => (hostId === REMOTE_HOST_ID ? activePeer : undefined),
    uploadGroupAttachment: (...args) => remote.uploadGroupAttachment(...args),
    serveGroupImage: (...args) => remote.serveGroupImage(...args),
    serveGroupDownload: (...args) => remote.serveGroupDownload(...args),
  };
  const image = inspectImage(tall);
  const hub = await startServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if ((await hubAuth.gate(req, res, url.pathname)).handled) return;
    switch (url.pathname) {
      case "/api/remote-peer/file":
        return remote.serveFile(activePeer, threadId, url.searchParams.get("path") ?? "", req, res);
      case "/api/file":
        return serveLocalImage(req, res, { markdownImageCwd: () => peerWorkspace });
      case GROUP_ATTACHMENT_UPLOAD_PATH:
        return serveGroupAttachmentUpload(hubFiles, req, res, remoteGroup);
      case GROUP_ATTACHMENT_IMAGE_PATH:
        return serveGroupAttachmentImage(hubImages, req, res, remoteGroup);
      case SESSION_ATTACHMENT_HTTP_PATH:
        return serveSessionAttachment(
          {
            sessions: {
              readAttachmentBytes: async () => ({
                attachment: { ...image.ref, name: "tall.png" },
                bytes: image.bytes,
                etag: '"' + image.leaf + '"',
              }),
            },
            remoteSessions: {
              readAttachmentBytes: (_sid, aid, opts) =>
                remote.readAttachmentBytes(activePeer, view, threadId, aid, opts),
            },
          },
          trust,
          req,
          res,
        );
      default:
        res.writeHead(404).end();
    }
  });
  t.after(() => hub.close());

  const auth = { authorization: "Bearer " + hubTokens.current().secret, origin: hub.origin };
  const get = (url: string, headers?: Record<string, string>) =>
    fetch(url, { headers: { ...auth, ...headers } });
  const buildUrl = (route: string, params: Record<string, string>) =>
    hub.origin + route + "?" + new URLSearchParams(params);
  const thumb = (url: string, width = 768) => url + "&imagePreview=thumbnail&previewWidth=" + width;
  const conditional = (url: string, etag: string) => get(url, { "if-none-match": etag });
  const body = async (response: Response) => Buffer.from(await response.arrayBuffer());
  const meta = (response: Response) =>
    decodeSessionAttachmentMeta(response.headers.get(SESSION_ATTACHMENT_META_HEADER) ?? "");
  const sessionUrl = (name: string) =>
    buildUrl(SESSION_ATTACHMENT_HTTP_PATH, {
      sessionId,
      attachmentId: attachments.get(name)!,
    });

  const upload = await fetch(
    buildUrl(GROUP_ATTACHMENT_UPLOAD_PATH, {
      roomId: PROJECTED_ROOM_ID,
      name: "tall.png",
      imageMediaType: "image/png",
    }),
    {
      method: "POST",
      headers: { ...auth, "content-type": "application/octet-stream" },
      body: tall,
    },
  );
  assert.equal(upload.status, 200);
  const uploaded = (await upload.json()) as { ok: boolean; value: { attachmentId: string } };
  assert.equal(uploaded.ok, true);

  const peerFile = buildUrl("/api/remote-peer/file", { path: "tall.png" });
  const groupImage = buildUrl(GROUP_ATTACHMENT_IMAGE_PATH, {
    id: uploaded.value.attachmentId,
    roomId: PROJECTED_ROOM_ID,
  });
  const remoteSession = sessionUrl("tall.png");
  const localFile = buildUrl("/api/file", { path: join(peerWorkspace, "tall.png") });
  const localImageId = hubImages.store(image);
  assert.ok(localImageId);
  const localGroup = buildUrl(GROUP_ATTACHMENT_IMAGE_PATH, { id: "web-image:" + image.leaf });
  const localSession = buildUrl(SESSION_ATTACHMENT_HTTP_PATH, {
    sessionId: "local-thread",
    attachmentId: image.ref.attachmentId,
  });

  let savedPeerThumbnail: Buffer | undefined;
  for (const [url, throughPeer, isSession] of [
    [peerFile, true, false],
    [groupImage, true, false],
    [remoteSession, true, true],
    [localFile, false, false],
    [localGroup, false, false],
    [localSession, false, true],
  ] as const) {
    const original = await get(url);
    assert.equal(original.status, 200);
    assert.equal(original.headers.get("content-type"), "image/png");
    assert.equal(original.headers.get(IMAGE_PREVIEW_HEADER), null);
    const originalTag = original.headers.get("etag");
    assert.ok(originalTag);
    assert.deepEqual(await body(original), tall);
    if (throughPeer) assert.deepEqual(peerReplies.at(-1), { status: 200, bytes: tall.length });

    const thumbnail = await get(thumb(url));
    const tag = thumbnail.headers.get("etag");
    assert.equal(thumbnail.status, 200);
    assert.equal(thumbnail.headers.get("content-type"), "image/jpeg");
    assert.equal(thumbnail.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
    assert.ok(tag);
    assert.notEqual(tag, originalTag);
    const bytes = await body(thumbnail);
    assert.ok(bytes.length < tall.length * 0.25);
    if (throughPeer) assert.deepEqual(peerReplies.at(-1), { status: 200, bytes: bytes.length });
    if (isSession) {
      assert.equal(
        thumbnail.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
        SESSION_ATTACHMENT_ENDPOINT_VALUE,
      );
      const size = meta(thumbnail);
      assert.deepEqual([size?.width, size?.height, size?.bytes], [768, 1665, bytes.length]);
      assert.deepEqual(size?.originalDimensions, { width: 1179, height: 2556 });
    }
    if (url === peerFile) savedPeerThumbnail = bytes;

    const cached = await conditional(thumb(url), tag);
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get("etag"), tag);
    assert.equal(cached.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
    assert.equal((await body(cached)).length, 0);
    if (throughPeer) assert.deepEqual(peerReplies.at(-1), { status: 304, bytes: 0 });

    for (const [target, mismatchedTag, expectedTag, expectedBytes] of [
      [thumb(url), originalTag, tag, bytes],
      [url, tag, originalTag, tall],
    ] as const) {
      const mismatch = await conditional(target, mismatchedTag);
      assert.equal(mismatch.status, 200);
      assert.equal(mismatch.headers.get("etag"), expectedTag);
      assert.deepEqual(await body(mismatch), expectedBytes);
    }
  }
  assert.ok(savedPeerThumbnail);
  const head = await fetch(thumb(peerFile), { method: "HEAD", headers: auth });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.equal(head.headers.get("content-length"), String(savedPeerThumbnail.length));
  assert.equal((await body(head)).length, 0);

  for (const [name, width, expectedOriginal, expectedPreview] of [
    ["rotated.jpg", 320, { width: 600, height: 1200 }, [320, 640]],
    ["strip.png", 768, { width: 8192, height: 128 }, [768, 12]],
  ] as const) {
    const response = await get(thumb(sessionUrl(name), width));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
    const metadata = meta(response);
    assert.deepEqual(metadata?.originalDimensions, expectedOriginal);
    assert.deepEqual([metadata?.width, metadata?.height], expectedPreview);
  }

  const previous = await get(thumb(peerFile));
  const mutated = await buildSyntheticTallScreenshotPng(1179, 2400);
  writeFileSync(join(peerWorkspace, "tall.png"), mutated);
  const updated = await conditional(thumb(peerFile), previous.headers.get("etag")!);
  assert.equal(updated.status, 200);
  assert.equal(updated.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.notEqual(updated.headers.get("etag"), previous.headers.get("etag"));
  assert.ok((await body(updated)).length < mutated.length * 0.25);
  writeFileSync(join(peerWorkspace, "tall.png"), tall);

  const gif = await get(thumb(buildUrl("/api/remote-peer/file", { path: "anim.gif" })));
  assert.equal(gif.status, 200);
  assert.equal(gif.headers.get(IMAGE_PREVIEW_HEADER), null);
  assert.deepEqual(await body(gif), MINIMAL_GIF_BYTES);
  for (const suffix of [
    "&imagePreview=bogus",
    "&previewWidth=768",
    "&imagePreview=thumbnail&previewWidth=abc",
  ]) {
    assert.equal((await get(localSession + suffix)).status, 400);
  }

  const cachedSession = await get(thumb(remoteSession));
  const condition = { "if-none-match": cachedSession.headers.get("etag")! };
  const replyCount = peerReplies.length;
  assert.equal((await fetch(thumb(remoteSession), { headers: condition })).status, 401);
  assert.equal(peerReplies.length, replyCount);
  const crossOrigin = await get(thumb(remoteSession), {
    ...condition,
    origin: "https://unrelated.example",
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(peerReplies.length, replyCount);
  activePeer = { ...validPeer, record: { ...validPeer.record, token: "expired-test-credential" } };
  const revoked = await get(thumb(remoteSession), condition);
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers.get("etag"), null);
  assert.equal(revoked.headers.get(IMAGE_PREVIEW_HEADER), null);
  assert.equal(revoked.headers.get("cache-control"), "private, no-store");
  const { error } = await revoked.json();
  assert.equal(error.code, "remote/auth-error");
  assert.equal(error.details.httpStatus, 401);
  assert.equal(peerReplies.length, replyCount);

  // Older peers may ignore preview parameters entirely or omit the optional dimensions header.
  let simulatedPreview = false;
  let dimensions: string | undefined;
  const compatibilityPeer = await startServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer peer-secret");
    const bytes = simulatedPreview ? savedPeerThumbnail! : tall;
    res
      .writeHead(200, {
        "content-type": simulatedPreview ? "image/jpeg" : "image/png",
        "content-length": String(bytes.length),
        ...(simulatedPreview ? { [IMAGE_PREVIEW_HEADER]: IMAGE_PREVIEW_THUMBNAIL_VALUE } : {}),
        ...(dimensions ? { [PEER_IMAGE_ORIGINAL_DIMENSIONS_HEADER]: dimensions } : {}),
      })
      .end(bytes);
  });
  t.after(() => compatibilityPeer.close());
  activePeer = makePeerEndpoint(compatibilityPeer.origin);
  for (const url of [peerFile, groupImage, remoteSession]) {
    const legacy = await get(thumb(url));
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers.get(IMAGE_PREVIEW_HEADER), null);
    assert.deepEqual(await body(legacy), tall);
  }
  simulatedPreview = true;
  for (dimensions of [undefined, "invalid", "3x4", "8192x8192"]) {
    const older = await get(thumb(remoteSession));
    assert.equal(older.status, 200);
    assert.deepEqual(await body(older), savedPeerThumbnail);
    assert.deepEqual([meta(older)?.width, meta(older)?.height], [768, 1665]);
    assert.equal(meta(older)?.originalDimensions, undefined);
  }
  dimensions = "1179x2556";
  const unsolicited = await get(peerFile);
  assert.equal(unsolicited.status, 200);
  assert.equal(unsolicited.headers.get(IMAGE_PREVIEW_HEADER), null);
  assert.equal(unsolicited.headers.get(PEER_IMAGE_ORIGINAL_DIMENSIONS_HEADER), null);
});

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  stepMs = 5,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, stepMs));
  }
  return predicate();
}

it("bounds worker cancellation and recovers from transient worker startup and runtime errors", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "thumb-worker-cancel-"));
  const normal = join(root, "worker.mjs");
  const reported = join(root, "reports-error.mjs");
  const startup = join(root, "missing-worker.mjs");
  const slow = join(root, "slow-worker.mjs");
  const source = thumbnailSource(await buildSyntheticTallScreenshotPng());
  const services: ImagePreviewThumbnailService[] = [];
  const pool = (workerScript: string) => {
    const service = new ImagePreviewThumbnailService({ maxConcurrent: 2, workerScript });
    services.push(service);
    return service;
  };
  t.after(async () => {
    await Promise.all(services.map((service) => service.dispose()));
    rmSync(root, { recursive: true, force: true });
  });

  await build({
    entryPoints: [resolve(import.meta.dirname, "../src/image-thumbnail-worker.ts")],
    outfile: normal,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    logLevel: "warning",
  });
  writeFileSync(
    reported,
    [
      'import { parentPort } from "node:worker_threads";',
      'parentPort.on("message", ({ id }) => {',
      '  parentPort.postMessage({ id, ok: false, message: "temporary worker error" });',
      "  parentPort.close();",
      "});",
    ].join("\n"),
  );
  writeFileSync(
    slow,
    [
      'import { parentPort } from "node:worker_threads";',
      "const deliver = parentPort.postMessage.bind(parentPort);",
      "parentPort.postMessage = (...args) => setTimeout(() => deliver(...args), 260);",
      'await import("./worker.mjs");',
    ].join("\n"),
  );

  for (const path of [startup, reported]) {
    const service = pool(path);
    const first = await service.prepare(source, preview());
    assert.equal(first.isThumbnail, false);
    assert.deepEqual(first.bytes, source.bytes);
    assert.equal(service.stats().passthroughEntries, 0);
    assert.equal(await waitForCondition(() => service.stats().liveWorkers === 0), true);
    cpSync(normal, path);
    const recovered = await service.prepare(source, preview());
    assert.equal(recovered.isThumbnail, true);
    assert.deepEqual([recovered.width, recovered.height], [768, 1665]);
    assert.equal(service.stats().memoryEntries, 1);
  }

  for (const scenario of ["single", "both", "survivor"] as const) {
    const service = pool(slow);
    const first = new AbortController();
    const second = new AbortController();
    const primary = service.prepare(source, preview(), { signal: first.signal });
    const shared =
      scenario === "single"
        ? undefined
        : service.prepare(source, preview(), { signal: second.signal });
    assert.equal(await waitForCondition(() => service.stats().activeWorkers === 1), true);
    const started = performance.now();
    first.abort();
    await assert.rejects(primary, isThumbnailAbortError);
    assert.ok(performance.now() - started < 100);
    if (shared) {
      assert.equal(service.stats().terminatedOnAbortCount, 0);
      assert.equal(service.stats().activeWorkers, 1);
      if (scenario === "both") {
        second.abort();
        await assert.rejects(shared, isThumbnailAbortError);
      } else {
        const completed = await shared;
        assert.equal(completed.isThumbnail, true);
        assert.deepEqual([completed.width, completed.height], [768, 1665]);
        assert.equal(service.stats().terminatedOnAbortCount, 0);
        assert.equal(service.stats().memoryEntries, 1);
        continue;
      }
    }
    assert.equal(
      await waitForCondition(
        () => service.stats().activeWorkers === 0 && service.stats().liveWorkers === 0,
      ),
      true,
    );
    assert.equal(service.stats().terminatedOnAbortCount, 1);
    assert.equal(service.stats().memoryEntries, 0);
    assert.equal(service.stats().passthroughEntries, 0);
    const retry = await service.prepare(source, preview());
    assert.equal(retry.isThumbnail, true);
    assert.deepEqual([retry.width, retry.height], [768, 1665]);
    assert.equal(service.stats().memoryEntries, 1);
  }

  const service = pool(slow);
  const gateway = await startServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") {
      res.writeHead(200).end("ok");
      return;
    }
    const leaf = url.searchParams.get("leaf") ?? source.leaf;
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once("close", onClose);
    try {
      const result = await resolveHttpImagePreview({ ...source, leaf }, preview(), undefined, {
        signal: abort.signal,
        service,
      });
      if (res.destroyed || res.writableEnded) return;
      res
        .writeHead(
          200,
          result.isThumbnail ? { [IMAGE_PREVIEW_HEADER]: IMAGE_PREVIEW_THUMBNAIL_VALUE } : {},
        )
        .end(result.bytes);
    } catch (error) {
      if (!isThumbnailAbortError(error)) throw error;
    } finally {
      res.off("close", onClose);
    }
  });
  t.after(() => gateway.close());

  const heavy = [1, 2].map((n) => fetch(gateway.origin + "/thumb?leaf=heavy-" + n));
  assert.equal(await waitForCondition(() => service.stats().activeWorkers === 2), true);
  assert.ok(service.stats().liveWorkers <= 2);
  const started = performance.now();
  const health = await Promise.all(
    Array.from({ length: 5 }, () => fetch(gateway.origin + "/healthz")),
  );
  assert.ok(performance.now() - started < 150);
  for (const response of health) {
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ok");
  }
  for (const response of await Promise.all(heavy)) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
    await response.arrayBuffer();
  }

  const controller = new AbortController();
  const cancelled = fetch(gateway.origin + "/thumb?leaf=aborted-http", {
    signal: controller.signal,
  });
  assert.equal(await waitForCondition(() => service.stats().activeWorkers === 1), true);
  controller.abort();
  await assert.rejects(cancelled);
  assert.equal(
    await waitForCondition(
      () => service.stats().terminatedOnAbortCount === 1 && service.stats().activeWorkers === 0,
    ),
    true,
  );
  assert.equal(service.stats().memoryEntries, 2);
});

it(
  "packages and runs release web-server.mjs with image-thumbnail-worker.mjs end-to-end in plain Node",
  { timeout: 60_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "thumb-release-pack-"));
    let fakeChannel: Awaited<ReturnType<typeof startFakeChChannel>> | undefined;
    try {
      const repoRoot = resolve(import.meta.dirname, "../../..");
      const browserBuild = join(root, "browser-build");
      const browserDist = join(browserBuild, "apps/web/dist");
      mkdirSync(browserDist, { recursive: true });
      cpSync(join(repoRoot, "apps/web-ui/apps/web/public"), browserDist, { recursive: true });
      writeFileSync(
        join(browserDist, "index.html"),
        readFileSync(join(repoRoot, "apps/web-ui/apps/web/index.html"), "utf8"),
      );
      writeFileSync(join(browserDist, "asset-integrity.json"), "{}\n");

      const packedApp = join(root, "app");
      await packReleaseWebShared({
        root: repoRoot,
        app: packedApp,
        browserBuild,
      });

      assert.equal(existsSync(join(packedApp, "web-server.mjs")), true);
      assert.equal(existsSync(join(packedApp, "web-modules/server.mjs")), true);
      assert.equal(existsSync(join(packedApp, "web-modules/image-thumbnail-worker.mjs")), true);
      assert.equal(existsSync(join(packedApp, "web-modules/licenses/pngjs-MIT.txt")), true);
      assert.equal(
        existsSync(join(packedApp, "web-modules/licenses/jpeg-js-BSD-3-Clause.txt")),
        true,
      );

      const packedData = join(root, "packed-data");
      const packedChData = join(root, "packed-ch-data");
      const packedCodexHome = join(root, "packed-codex-home");
      const emptyAdapters = join(root, "empty-adapters");
      const dummyHostRuntime = join(root, "host-runtime.mjs");
      mkdirSync(packedData, { recursive: true });
      mkdirSync(packedChData, { recursive: true });
      mkdirSync(packedCodexHome, { recursive: true });
      mkdirSync(emptyAdapters, { recursive: true });
      writeFileSync(dummyHostRuntime, "// unused in HTTP image preview smoke\n");

      fakeChannel = await startFakeChChannel(
        new FakeChChannel(),
        join(packedChData, "client-hosts"),
        "service",
      );

      const url = await startGatewayProcess(
        t,
        packedApp,
        [join(packedApp, "web-server.mjs")],
        [
          "--data",
          packedData,
          "--ch-data",
          packedChData,
          "--ch-codex-home",
          packedCodexHome,
          "--ch-host-runtime",
          dummyHostRuntime,
          "--ch-launcher",
          join(root, "no-launcher"),
          "--adapters",
          emptyAdapters,
          "--safe-mode",
        ],
        { authenticated: true, useDefaultData: true },
      );
      const parsedUrl = new URL(url);
      const token = parsedUrl.searchParams.get("token");
      assert.ok(token, "expected access token in release server startup URL");
      const origin = parsedUrl.origin;
      const authHeaders = {
        authorization: `Bearer ${token}`,
        origin,
      };

      const tallPng = await buildSyntheticTallScreenshotPng(1179, 2556);
      const uploadRes = await fetch(
        `${origin}${GROUP_ATTACHMENT_UPLOAD_PATH}?roomId=${encodeURIComponent(REMOTE_ROOM_ID)}&name=packed-tall.png&imageMediaType=image/png`,
        {
          method: "POST",
          headers: {
            ...authHeaders,
            "content-type": "application/octet-stream",
          },
          body: tallPng,
        },
      );
      assert.equal(uploadRes.status, 200);
      const uploaded = (await uploadRes.json()) as {
        ok: boolean;
        value?: { attachmentId: string };
      };
      assert.equal(uploaded.ok, true);
      const attachmentId = uploaded.value?.attachmentId;
      assert.ok(attachmentId);

      const thumbUrl = `${origin}${GROUP_ATTACHMENT_IMAGE_PATH}?id=${encodeURIComponent(attachmentId)}&imagePreview=thumbnail&previewWidth=768`;
      const origUrl = `${origin}${GROUP_ATTACHMENT_IMAGE_PATH}?id=${encodeURIComponent(attachmentId)}`;
      const downloadUrl = `${origin}${GROUP_ATTACHMENT_DOWNLOAD_PATH}?id=${encodeURIComponent(attachmentId)}&name=packed-tall.png`;

      const thumbRes = await fetch(thumbUrl, { headers: authHeaders });
      assert.equal(thumbRes.status, 200);
      assert.equal(thumbRes.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
      assert.equal(thumbRes.headers.get("content-type"), "image/jpeg");
      const thumbEtag = thumbRes.headers.get("etag")!;
      assert.ok(thumbEtag.startsWith('"thumb-v1-w768-'));
      const thumbBytes = Buffer.from(await thumbRes.arrayBuffer());
      assert.ok(thumbBytes.length < tallPng.length * 0.25);
      const decodedThumb = decodeJpegToRgba(thumbBytes, 16_000_000);
      assert.equal(decodedThumb?.width, 768);
      assert.equal(decodedThumb?.height, 1665);

      const thumb304 = await fetch(thumbUrl, {
        headers: { ...authHeaders, "if-none-match": thumbEtag },
      });
      assert.equal(thumb304.status, 304);
      assert.equal(thumb304.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
      assert.equal((await thumb304.arrayBuffer()).byteLength, 0);

      const origRes = await fetch(origUrl, { headers: authHeaders });
      assert.equal(origRes.status, 200);
      assert.equal(origRes.headers.get(IMAGE_PREVIEW_HEADER), null);
      assert.deepEqual(Buffer.from(await origRes.arrayBuffer()), tallPng);

      const downloadRes = await fetch(downloadUrl, { headers: authHeaders });
      assert.equal(downloadRes.status, 200);
      assert.equal(downloadRes.headers.get(IMAGE_PREVIEW_HEADER), null);
      assert.deepEqual(Buffer.from(await downloadRes.arrayBuffer()), tallPng);
    } finally {
      // Register cleanup after startGatewayProcess's child-termination hook so the
      // packed web-server.mjs process releases directory locks before rmSync runs.
      t.after(async () => {
        await fakeChannel?.close();
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      });
    }
  },
);
