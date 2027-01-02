/** Focused behavior tests for owning-host image thumbnails, Peer proxy passthrough, and legacy fallback. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { it } from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";
import { ChThreadView } from "../src/ch-thread-view.ts";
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
  normalizePreviewWidth,
  resolveHttpImagePreview,
  sharedImagePreviewThumbnails,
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

it("preserves full text width on tall screenshots, respects EXIF/alpha, skips animated formats, and caches on memory & disk", async (t) => {
  const cacheRoot = mkdtempSync(join(tmpdir(), "thumb-service-"));
  t.after(() => rmSync(cacheRoot, { recursive: true, force: true }));

  // Width clamping & upward 64px bucketing never drops below requested width
  assert.equal(normalizePreviewWidth(660), 704);
  assert.equal(normalizePreviewWidth(768), 768);
  assert.equal(normalizePreviewWidth(50), 128);
  assert.equal(normalizePreviewWidth(4000), 1600);
  assert.deepEqual(computeThumbnailTargetSize(1179, 2556, 768), {
    width: 768,
    height: 1665,
    resized: true,
  });
  const ultraTall = computeThumbnailTargetSize(1179, 12000, 768);
  assert.ok(ultraTall.height <= 4096);
  assert.ok(ultraTall.width * ultraTall.height <= 2_400_000);

  const tallPng = await buildSyntheticTallScreenshotPng(1179, 2556);
  const tallInfo = inspectImage(tallPng);
  const cacheDir = join(cacheRoot, "disk-cache");
  const service = new ImagePreviewThumbnailService({ cacheDir, maxConcurrent: 2 });
  t.after(() => service.dispose());

  const thumb = await service.prepare(
    {
      bytes: tallPng,
      leaf: tallInfo.leaf,
      mediaType: tallInfo.ref.mediaType,
      width: tallInfo.ref.width,
      height: tallInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 768 },
  );
  assert.equal(thumb.isThumbnail, true);
  assert.equal(thumb.mediaType, "image/jpeg");
  assert.equal(thumb.width, 768);
  assert.equal(thumb.height, 1665);
  assert.equal(thumb.originalWidth, 1179);
  assert.equal(thumb.originalHeight, 2556);
  assert.equal(thumb.etag, thumbnailVariantETag(tallInfo.leaf, 768));
  assert.notEqual(thumb.etag, `"${tallInfo.leaf}"`);
  assert.ok(
    thumb.bytes.length < tallPng.length * 0.25,
    `expected >75% reduction on tall screenshot PNG: orig=${tallPng.length}, thumb=${thumb.bytes.length}`,
  );
  const decodedThumb = await decodeJpegToRgba(thumb.bytes, 16_000_000);
  assert.ok(decodedThumb);
  assert.equal(decodedThumb.width, 768);
  assert.equal(decodedThumb.height, 1665);

  // Disk cache hit survives a fresh service instance (simulating Host restart)
  await new Promise((resolve) => setTimeout(resolve, 40));
  const restarted = new ImagePreviewThumbnailService({ cacheDir });
  t.after(() => restarted.dispose());
  const fromDisk = await restarted.prepare(
    {
      bytes: tallPng,
      leaf: tallInfo.leaf,
      mediaType: tallInfo.ref.mediaType,
      width: tallInfo.ref.width,
      height: tallInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 768 },
  );
  assert.equal(fromDisk.isThumbnail, true);
  assert.deepEqual(fromDisk.bytes, thumb.bytes);

  // Transparent PNG retains alpha and outputs image/png
  const alphaPng = await buildTransparentPng(960, 720);
  const alphaInfo = inspectImage(alphaPng);
  const alphaThumb = await service.prepare(
    {
      bytes: alphaPng,
      leaf: alphaInfo.leaf,
      mediaType: alphaInfo.ref.mediaType,
      width: alphaInfo.ref.width,
      height: alphaInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 256 },
  );
  assert.equal(alphaThumb.isThumbnail, true);
  assert.equal(alphaThumb.mediaType, "image/png");
  assert.equal(alphaThumb.width, 256);
  assert.equal(alphaThumb.height, 192);
  const decodedAlpha = await decodePngToRgba(alphaThumb.bytes, 16_000_000);
  assert.equal(decodedAlpha?.hasAlpha, true);

  // JPEG with EXIF Orientation 6 (90 deg CW): raw 1200x600 becomes upright 600x1200 -> width 320 -> 320x640
  const rawW = 1200;
  const rawH = 600;
  const rawRgba = new Uint8Array(rawW * rawH * 4);
  for (let y = 0; y < rawH; y += 1) {
    for (let x = 0; x < rawW; x += 1) {
      const p = (y * rawW + x) * 4;
      rawRgba[p] = (x * 255) / rawW;
      rawRgba[p + 1] = (y * 255) / rawH;
      rawRgba[p + 2] = 90;
      rawRgba[p + 3] = 255;
    }
  }
  const rotatedJpeg = injectExifOrientation(
    encodeRgbaToJpeg({ width: rawW, height: rawH, data: rawRgba, hasAlpha: false }, 92),
    6,
  );
  const jpegInfo = inspectImage(rotatedJpeg);
  const jpegThumb = await service.prepare(
    {
      bytes: rotatedJpeg,
      leaf: jpegInfo.leaf,
      mediaType: jpegInfo.ref.mediaType,
      width: jpegInfo.ref.width,
      height: jpegInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 320 },
  );
  assert.equal(jpegThumb.isThumbnail, true);
  assert.equal(jpegThumb.mediaType, "image/jpeg");
  assert.equal(jpegThumb.width, 320);
  assert.equal(jpegThumb.height, 640);

  // Animated GIF, APNG, animated WebP, and tiny PNG pass through untouched without thumbnail marker
  const gifInfo = inspectImage(MINIMAL_GIF_BYTES);
  const gifOut = await service.prepare(
    {
      bytes: MINIMAL_GIF_BYTES,
      leaf: gifInfo.leaf,
      mediaType: gifInfo.ref.mediaType,
      width: gifInfo.ref.width,
      height: gifInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 768 },
  );
  assert.equal(gifOut.isThumbnail, false);
  assert.deepEqual(gifOut.bytes, MINIMAL_GIF_BYTES);
  assert.equal(gifOut.etag, `"${gifInfo.leaf}"`);

  const apngBytes = injectApngActl(tallPng);
  assert.equal(isAnimatedOrVectorImage(apngBytes, "image/png"), true);
  const apngInfo = inspectImage(apngBytes);
  const apngOut = await service.prepare(
    {
      bytes: apngBytes,
      leaf: apngInfo.leaf,
      mediaType: apngInfo.ref.mediaType,
      width: apngInfo.ref.width,
      height: apngInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 768 },
  );
  assert.equal(apngOut.isThumbnail, false);
  assert.deepEqual(apngOut.bytes, apngBytes);

  const animatedWebpHeader = Buffer.concat([
    Buffer.from("RIFF", "ascii"),
    Buffer.from([20, 0, 0, 0]),
    Buffer.from("WEBPVP8X", "ascii"),
    Buffer.from([10, 0, 0, 0, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  ]);
  assert.equal(isAnimatedOrVectorImage(animatedWebpHeader, "image/webp"), true);

  const tinyInfo = inspectImage(TINY_PNG_BYTES);
  const tinyOut = await service.prepare(
    {
      bytes: TINY_PNG_BYTES,
      leaf: tinyInfo.leaf,
      mediaType: tinyInfo.ref.mediaType,
      width: tinyInfo.ref.width,
      height: tinyInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 768 },
  );
  assert.equal(tinyOut.isThumbnail, false);
  assert.deepEqual(tinyOut.bytes, TINY_PNG_BYTES);

  // Multi-subscriber single-flight cancellation: aborting one caller does not break another
  const freshService = new ImagePreviewThumbnailService({ maxConcurrent: 1 });
  t.after(() => freshService.dispose());
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = freshService.prepare(
    {
      bytes: tallPng,
      leaf: tallInfo.leaf,
      mediaType: tallInfo.ref.mediaType,
      width: tallInfo.ref.width,
      height: tallInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 512 },
    { signal: c1.signal },
  );
  const p2 = freshService.prepare(
    {
      bytes: tallPng,
      leaf: tallInfo.leaf,
      mediaType: tallInfo.ref.mediaType,
      width: tallInfo.ref.width,
      height: tallInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 512 },
    { signal: c2.signal },
  );
  c1.abort();
  await assert.rejects(p1, (err) => isThumbnailAbortError(err));
  const survivor = await p2;
  assert.equal(survivor.isThumbnail, true);
  assert.equal(survivor.width, 512);
});

it("generates thumbnails on the owning Peer across /api/remote-peer/file, /api/codexhost/groups/image, and /api/session-attachment with Hub ETag passthrough and legacy fallback", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-thumb-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const peerWorkspace = join(root, "peer-workspace");
  mkdirSync(peerWorkspace, { recursive: true });
  const tallPng = await buildSyntheticTallScreenshotPng(1179, 2556);
  const screenshotPath = join(peerWorkspace, "tall-chat.png");
  const gifPath = join(peerWorkspace, "anim.gif");
  writeFileSync(screenshotPath, tallPng);
  writeFileSync(gifPath, MINIMAL_GIF_BYTES);

  const peerData = new DataDir(join(root, "peer-data"));
  const peerImages = new WebImages(peerData);
  const peerFiles = new WebFiles(peerData, peerImages);

  const hubData = new DataDir(join(root, "hub-data"));
  const hubImages = new WebImages(hubData);
  const hubFiles = new WebFiles(hubData, hubImages);

  // Track exact wire bytes sent by the owning Peer per HTTP response.
  const peerWireRecords: Array<{
    url: string;
    method: string;
    status: number;
    wireBytes: number;
    previewHeader: string | undefined;
  }> = [];

  const peerDeps: PeerAttachmentsDeps = {
    sessions: {
      uploadFile: async () => {
        throw new Error("unexpected thread upload");
      },
      localWorkspaceRoot: (id) => (id === "thread-peer-1" ? peerWorkspace : undefined),
    },
    files: peerFiles,
    images: peerImages,
    rpc: new RpcRegistry(),
  };

  const owningPeer = await startServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (!pathname.startsWith("/api/peer/v1/")) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== "Bearer peer-secret") {
      res.writeHead(401).end();
      return;
    }
    let wireBytes = 0;
    let previewHeader: string | undefined;
    const origWriteHead = res.writeHead.bind(res);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
      const headersArg = rest.find((arg) => typeof arg === "object" && arg !== null) as
        Record<string, unknown> | undefined;
      if (headersArg) {
        for (const [k, v] of Object.entries(headersArg)) {
          if (k.toLowerCase() === IMAGE_PREVIEW_HEADER.toLowerCase() && typeof v === "string") {
            previewHeader = v;
          }
        }
      }
      return (origWriteHead as (...args: unknown[]) => ServerResponse)(statusCode, ...rest);
    }) as typeof res.writeHead;
    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (chunk)
        wireBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof res.write;
    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk && typeof chunk !== "function") {
        wireBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      }
      const headerVal = previewHeader ?? res.getHeader(IMAGE_PREVIEW_HEADER);
      peerWireRecords.push({
        url: req.url ?? "",
        method: req.method ?? "GET",
        status: res.statusCode,
        wireBytes,
        previewHeader: typeof headerVal === "string" ? headerVal : undefined,
      });
      return (origEnd as (...args: unknown[]) => ServerResponse)(chunk, ...rest);
    }) as typeof res.end;

    const route = pathname.slice("/api/peer/v1/".length) as PeerAttachmentsRoute;
    await servePeerAttachments(req, res, route, peerDeps);
  });
  t.after(() => owningPeer.close());

  // Legacy Peer simulation: ignores imagePreview/previewWidth and always serves original bytes without preview header.
  const legacyPeer = await startServer((req, res) => {
    if (req.headers.authorization !== "Bearer peer-secret") {
      res.writeHead(401).end();
      return;
    }
    const parsed = new URL(req.url ?? "/", "http://localhost");
    if (
      parsed.pathname === "/api/peer/v1/file" ||
      parsed.pathname === "/api/peer/v1/group-attachments/image"
    ) {
      const etag = `"${inspectImage(tallPng).leaf}"`;
      res.writeHead(200, {
        "content-type": "image/png",
        "content-length": String(tallPng.length),
        etag,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'",
      });
      res.end(req.method === "HEAD" ? undefined : tallPng);
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => legacyPeer.close());

  const peerAttachments = new RemotePeerAttachments();
  let activePeer: PeerAttachmentEndpoint = makePeerEndpoint(owningPeer.origin);

  // Set up a projected remote view for /api/session-attachment tests.
  const projector = peerAttachments.projector("thread-peer-1");
  const remoteView = new ChThreadView(
    {
      id: "web-remote:peer-thumb:thread-peer-1",
      cwd: peerWorkspace,
      modelProvider: "codexhost",
      createdAt: 1000,
      updatedAt: 1000,
      status: { type: "idle" },
      turns: [],
    },
    "codex",
    () => {},
    0,
    0,
    () => false,
    projector.projectInput,
    projector.projectImage,
  );
  remoteView.update({
    id: "web-remote:peer-thumb:thread-peer-1",
    cwd: peerWorkspace,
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
            content: nativeImageInput(screenshotPath, "check tall shot", "tall-chat.png"),
          },
        ],
      },
    ],
  });
  const remoteAttachmentId = (
    remoteView.log.events.find((e) => e.type === "user/message")!.data as {
      content: Array<{ type: string; attachment?: { attachmentId: string } }>;
    }
  ).content.find((part) => part.type === "image")!.attachment!.attachmentId;

  const localWorkspace = join(root, "local-workspace");
  mkdirSync(localWorkspace, { recursive: true });
  const localShotPath = join(localWorkspace, "local-tall.png");
  writeFileSync(localShotPath, tallPng);

  const remoteGroupProxy: RemoteGroupAttachmentsProxy = {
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

  const trust = new RequestTrust(undefined);
  const localTallInfo = inspectImage(tallPng);
  const hub = await startServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://localhost");
    if (parsed.pathname === "/api/remote-peer/file") {
      await peerAttachments.serveFile(
        activePeer,
        "thread-peer-1",
        parsed.searchParams.get("path") ?? "",
        req,
        res,
      );
      return;
    }
    if (parsed.pathname === "/api/file") {
      await serveLocalImage(req, res, { markdownImageCwd: () => localWorkspace });
      return;
    }
    if (parsed.pathname === GROUP_ATTACHMENT_UPLOAD_PATH) {
      await serveGroupAttachmentUpload(hubFiles, req, res, remoteGroupProxy);
      return;
    }
    if (parsed.pathname === GROUP_ATTACHMENT_IMAGE_PATH) {
      await serveGroupAttachmentImage(hubImages, req, res, remoteGroupProxy);
      return;
    }
    if (parsed.pathname === SESSION_ATTACHMENT_HTTP_PATH) {
      await serveSessionAttachment(
        {
          sessions: {
            readAttachmentBytes: async () => ({
              attachment: { ...localTallInfo.ref, name: "local-tall.png" },
              bytes: localTallInfo.bytes,
              etag: `"${localTallInfo.leaf}"`,
            }),
          },
          remoteSessions: {
            readAttachmentBytes: (_sid, aid, opts) =>
              peerAttachments.readAttachmentBytes(
                activePeer,
                remoteView,
                "thread-peer-1",
                aid,
                opts,
              ),
          },
        },
        trust,
        req,
        res,
      );
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => hub.close());

  // 1. /api/remote-peer/file: original vs thumbnail across Peer wire + distinct ETags + 304 + HEAD + GIF passthrough
  const peerFileOrigUrl = `${hub.origin}/api/remote-peer/file?path=${encodeURIComponent("tall-chat.png")}`;
  const peerFileThumbUrl = `${peerFileOrigUrl}&imagePreview=thumbnail&previewWidth=768`;

  const origRes = await fetch(peerFileOrigUrl);
  assert.equal(origRes.status, 200);
  assert.equal(origRes.headers.get(IMAGE_PREVIEW_HEADER), null);
  assert.equal(origRes.headers.get("content-type"), "image/png");
  const origEtag = origRes.headers.get("etag")!;
  const origBody = Buffer.from(await origRes.arrayBuffer());
  assert.deepEqual(origBody, tallPng);
  const origWire = peerWireRecords.at(-1)!;
  assert.equal(origWire.wireBytes, tallPng.length);

  const thumbRes = await fetch(peerFileThumbUrl);
  assert.equal(thumbRes.status, 200);
  assert.equal(thumbRes.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.equal(thumbRes.headers.get("content-type"), "image/jpeg");
  const thumbEtag = thumbRes.headers.get("etag")!;
  assert.ok(thumbEtag);
  assert.notEqual(thumbEtag, origEtag);
  const thumbBody = Buffer.from(await thumbRes.arrayBuffer());
  const thumbWire = peerWireRecords.at(-1)!;
  assert.equal(thumbWire.wireBytes, thumbBody.length);
  assert.equal(thumbWire.previewHeader, IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.ok(
    thumbWire.wireBytes < origWire.wireBytes * 0.25,
    `Peer wire bytes must shrink sharply: orig=${origWire.wireBytes}, thumb=${thumbWire.wireBytes}`,
  );

  // Variant ETag revalidation returns 304 with preview header & 0 wire bytes; original ETag never falsely 304s thumbnail
  const thumb304 = await fetch(peerFileThumbUrl, { headers: { "if-none-match": thumbEtag } });
  assert.equal(thumb304.status, 304);
  assert.equal(thumb304.headers.get("etag"), thumbEtag);
  assert.equal(thumb304.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.equal(peerWireRecords.at(-1)!.wireBytes, 0);

  const crossMismatch = await fetch(peerFileThumbUrl, { headers: { "if-none-match": origEtag } });
  assert.equal(crossMismatch.status, 200);
  assert.equal(crossMismatch.headers.get("etag"), thumbEtag);

  const origWithThumbEtag = await fetch(peerFileOrigUrl, {
    headers: { "if-none-match": thumbEtag },
  });
  assert.equal(origWithThumbEtag.status, 200);
  assert.equal(origWithThumbEtag.headers.get(IMAGE_PREVIEW_HEADER), null);
  assert.equal(origWithThumbEtag.headers.get("etag"), origEtag);

  const thumbHead = await fetch(peerFileThumbUrl, { method: "HEAD" });
  assert.equal(thumbHead.status, 200);
  assert.equal(thumbHead.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.equal(thumbHead.headers.get("content-length"), String(thumbBody.length));
  assert.equal((await thumbHead.arrayBuffer()).byteLength, 0);

  // Animated GIF over Peer passes through untouched without preview header
  const gifRes = await fetch(
    `${hub.origin}/api/remote-peer/file?path=${encodeURIComponent("anim.gif")}&imagePreview=thumbnail&previewWidth=768`,
  );
  assert.equal(gifRes.status, 200);
  assert.equal(gifRes.headers.get(IMAGE_PREVIEW_HEADER), null);
  assert.deepEqual(Buffer.from(await gifRes.arrayBuffer()), MINIMAL_GIF_BYTES);

  // Underlying file mutation on owning Peer invalidates variant ETag (no stale 304)
  const mutatedPng = await buildSyntheticTallScreenshotPng(1179, 2400);
  writeFileSync(screenshotPath, mutatedPng);
  const afterEdit = await fetch(peerFileThumbUrl, { headers: { "if-none-match": thumbEtag } });
  assert.equal(afterEdit.status, 200);
  assert.equal(afterEdit.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.notEqual(afterEdit.headers.get("etag"), thumbEtag);
  const afterEditBytes = Buffer.from(await afterEdit.arrayBuffer());
  assert.ok(afterEditBytes.length < mutatedPng.length * 0.25);
  // Restore original screenshot for subsequent sections
  writeFileSync(screenshotPath, tallPng);

  // 2. Group attachments (/api/codexhost/groups/image): upload to owning Peer, fetch thumbnail & original across Peer
  const groupUpload = await fetch(
    `${hub.origin}${GROUP_ATTACHMENT_UPLOAD_PATH}?${new URLSearchParams({
      roomId: PROJECTED_ROOM_ID,
      name: "tall-chat.png",
      imageMediaType: "image/png",
    })}`,
    { method: "POST", headers: { "content-type": "application/octet-stream" }, body: tallPng },
  );
  const uploadedGroup = (await groupUpload.json()) as {
    ok: true;
    value: { attachmentId: string };
  };
  assert.equal(uploadedGroup.ok, true);

  const groupOrigUrl = `${hub.origin}${GROUP_ATTACHMENT_IMAGE_PATH}?${new URLSearchParams({
    id: uploadedGroup.value.attachmentId,
    roomId: PROJECTED_ROOM_ID,
  })}`;
  const groupThumbUrl = `${groupOrigUrl}&imagePreview=thumbnail&previewWidth=768`;

  const grpThumb = await fetch(groupThumbUrl);
  assert.equal(grpThumb.status, 200);
  assert.equal(grpThumb.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.equal(grpThumb.headers.get("content-type"), "image/jpeg");
  const grpThumbEtag = grpThumb.headers.get("etag")!;
  const grpThumbBytes = Buffer.from(await grpThumb.arrayBuffer());
  assert.equal(peerWireRecords.at(-1)!.wireBytes, grpThumbBytes.length);
  assert.ok(grpThumbBytes.length < tallPng.length * 0.25);

  const grpThumb304 = await fetch(groupThumbUrl, { headers: { "if-none-match": grpThumbEtag } });
  assert.equal(grpThumb304.status, 304);
  assert.equal(grpThumb304.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);

  const grpOrig = await fetch(groupOrigUrl);
  assert.equal(grpOrig.status, 200);
  assert.equal(grpOrig.headers.get(IMAGE_PREVIEW_HEADER), null);
  assert.notEqual(grpOrig.headers.get("etag"), grpThumbEtag);
  assert.deepEqual(Buffer.from(await grpOrig.arrayBuffer()), tallPng);

  // Local group image thumbnail also works
  const localGroupId = hubImages.store(inspectImage(tallPng));
  assert.ok(localGroupId);
  const localGrpThumb = await fetch(
    `${hub.origin}${GROUP_ATTACHMENT_IMAGE_PATH}?${new URLSearchParams({
      id: `web-image:${inspectImage(tallPng).leaf}`,
      imagePreview: "thumbnail",
      previewWidth: "768",
    })}`,
  );
  assert.equal(localGrpThumb.status, 200);
  assert.equal(localGrpThumb.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.ok((await localGrpThumb.arrayBuffer()).byteLength < tallPng.length * 0.25);

  // 3. /api/session-attachment: remote Peer & local thumbnails + strict param validation + 304 with 0 Peer wire bytes
  const remoteSessUrl = new URL(SESSION_ATTACHMENT_HTTP_PATH, hub.origin);
  remoteSessUrl.searchParams.set("sessionId", "web-remote:peer-thumb:thread-peer-1");
  remoteSessUrl.searchParams.set("attachmentId", remoteAttachmentId);
  remoteSessUrl.searchParams.set("imagePreview", "thumbnail");
  remoteSessUrl.searchParams.set("previewWidth", "768");

  const sessPeerThumb = await fetch(remoteSessUrl, { headers: { origin: hub.origin } });
  assert.equal(sessPeerThumb.status, 200);
  assert.equal(sessPeerThumb.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.equal(
    sessPeerThumb.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER),
    SESSION_ATTACHMENT_ENDPOINT_VALUE,
  );
  const sessPeerBytes = Buffer.from(await sessPeerThumb.arrayBuffer());
  assert.equal(peerWireRecords.at(-1)!.wireBytes, sessPeerBytes.length);
  assert.ok(sessPeerBytes.length < tallPng.length * 0.25);
  const sessPeerMeta = decodeSessionAttachmentMeta(
    sessPeerThumb.headers.get(SESSION_ATTACHMENT_META_HEADER) ?? "",
  );
  assert.ok(sessPeerMeta);
  assert.equal(sessPeerMeta.bytes, sessPeerBytes.length);
  assert.equal(sessPeerMeta.width, 768);
  assert.equal(sessPeerMeta.height, 1665);
  const sessPeerEtag = sessPeerThumb.headers.get("etag")!;

  const sessPeer304 = await fetch(remoteSessUrl, {
    headers: { origin: hub.origin, "if-none-match": sessPeerEtag },
  });
  assert.equal(sessPeer304.status, 304);
  assert.equal(sessPeer304.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.equal(peerWireRecords.at(-1)!.wireBytes, 0);

  // Local /api/session-attachment thumbnail carries originalDimensions
  const localSessUrl = new URL(SESSION_ATTACHMENT_HTTP_PATH, hub.origin);
  localSessUrl.searchParams.set("sessionId", "local-thread");
  localSessUrl.searchParams.set("attachmentId", localTallInfo.ref.attachmentId);
  localSessUrl.searchParams.set("imagePreview", "thumbnail");
  localSessUrl.searchParams.set("previewWidth", "768");
  const localSessThumb = await fetch(localSessUrl, { headers: { origin: hub.origin } });
  assert.equal(localSessThumb.status, 200);
  assert.equal(localSessThumb.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  const localSessBytes = Buffer.from(await localSessThumb.arrayBuffer());
  const localSessMeta = decodeSessionAttachmentMeta(
    localSessThumb.headers.get(SESSION_ATTACHMENT_META_HEADER) ?? "",
  );
  assert.equal(localSessMeta?.bytes, localSessBytes.length);
  assert.deepEqual(localSessMeta?.originalDimensions, { width: 1179, height: 2556 });

  // Strict /api/session-attachment param validation still rejects bad preview values
  for (const badParams of [
    { sessionId: "local-thread", attachmentId: "a", imagePreview: "bogus" },
    { sessionId: "local-thread", attachmentId: "a", previewWidth: "768" },
    {
      sessionId: "local-thread",
      attachmentId: "a",
      imagePreview: "thumbnail",
      previewWidth: "abc",
    },
  ]) {
    const badUrl = new URL(SESSION_ATTACHMENT_HTTP_PATH, hub.origin);
    for (const [k, v] of Object.entries(badParams)) badUrl.searchParams.set(k, v);
    const badRes = await fetch(badUrl, { headers: { origin: hub.origin } });
    assert.equal(badRes.status, 400);
  }

  // 4. Local /api/file thumbnail + ETag + 304 + original compatibility
  const localFileUrl = `${hub.origin}/api/file?path=${encodeURIComponent(localShotPath)}`;
  const localThumbRes = await fetch(`${localFileUrl}&imagePreview=thumbnail&previewWidth=768`);
  assert.equal(localThumbRes.status, 200);
  assert.equal(localThumbRes.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  const localThumbEtag = localThumbRes.headers.get("etag")!;
  assert.ok((await localThumbRes.arrayBuffer()).byteLength < tallPng.length * 0.25);

  const localThumb304 = await fetch(`${localFileUrl}&imagePreview=thumbnail&previewWidth=768`, {
    headers: { "if-none-match": localThumbEtag },
  });
  assert.equal(localThumb304.status, 304);
  assert.equal(localThumb304.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);

  const localOrigRes = await fetch(localFileUrl);
  assert.equal(localOrigRes.status, 200);
  assert.equal(localOrigRes.headers.get(IMAGE_PREVIEW_HEADER), null);
  assert.deepEqual(Buffer.from(await localOrigRes.arrayBuffer()), tallPng);

  // 5. Legacy Peer fallback: Peer without thumbnail support returns original bytes cleanly without preview header
  activePeer = makePeerEndpoint(legacyPeer.origin);
  for (const url of [peerFileThumbUrl, groupThumbUrl, remoteSessUrl.href]) {
    const res = await fetch(url, { headers: { origin: hub.origin } });
    assert.equal(res.status, 200, `legacy fallback failed for ${url}`);
    assert.equal(
      res.headers.get(IMAGE_PREVIEW_HEADER),
      null,
      `legacy fallback must not claim thumbnail header for ${url}`,
    );
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), tallPng);
  }

  // 6. Hub never propagates an unsolicited X-CodexHost-Image-Preview header on an original-image request
  const spoofPeer = await startServer((req, res) => {
    if (req.headers.authorization !== "Bearer peer-secret") {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(tallPng.length),
      etag: `"${inspectImage(tallPng).leaf}"`,
      [IMAGE_PREVIEW_HEADER]: IMAGE_PREVIEW_THUMBNAIL_VALUE,
    });
    res.end(req.method === "HEAD" ? undefined : tallPng);
  });
  t.after(() => spoofPeer.close());
  activePeer = makePeerEndpoint(spoofPeer.origin);
  const origFromSpoof = await fetch(peerFileOrigUrl);
  assert.equal(origFromSpoof.status, 200);
  assert.equal(origFromSpoof.headers.get(IMAGE_PREVIEW_HEADER), null);
});

const execFileAsync = promisify(execFile);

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

it("terminates active thumbnail worker on last-subscriber abort, preserves surviving subscribers, and keeps parallel lightweight HTTP responsive", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "thumb-worker-cancel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const tallPng = await buildSyntheticTallScreenshotPng(1179, 2556);
  const tallInfo = inspectImage(tallPng);

  // Create a deterministic slow worker wrapper around the real worker logic so abort timing is never racy.
  const slowWorkerPath = join(root, "slow-worker.mjs");
  const realWorkerPath = resolve(import.meta.dirname, "../src/image-thumbnail-worker.ts");
  const codecPath = resolve(import.meta.dirname, "../src/image-preview-codec.ts");
  await build({
    entryPoints: [codecPath],
    outfile: join(root, "codec.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
    },
    logLevel: "warning",
  });
  writeFileSync(
    slowWorkerPath,
    `import { parentPort } from "node:worker_threads";
import { transformImageThumbnail } from "./codec.mjs";
parentPort.on("message", (msg) => {
  // Simulate heavy CPU work in the worker before transforming.
  const end = Date.now() + 260;
  while (Date.now() < end) {
    /* busy spin inside worker thread */
  }
  const result = transformImageThumbnail(msg);
  if (result.kind === "thumbnail") {
    const copy = new Uint8Array(result.bytes.byteLength);
    copy.set(result.bytes);
    parentPort.postMessage({ id: msg.id, ok: true, result: { ...result, bytes: copy } }, [copy.buffer]);
  } else {
    parentPort.postMessage({ id: msg.id, ok: true, result });
  }
});
`,
  );

  // 1. Single subscriber cancels while worker is actively crunching -> worker terminates, slot releases, 0 cache written, not poisoned
  const cacheDir1 = join(root, "cache-single-abort");
  const svc1 = new ImagePreviewThumbnailService({
    cacheDir: cacheDir1,
    maxConcurrent: 2,
    workerScript: slowWorkerPath,
  });
  t.after(() => svc1.dispose());

  const acSingle = new AbortController();
  const singlePromise = svc1.prepare(
    {
      bytes: tallPng,
      leaf: `${tallInfo.leaf}-single`,
      mediaType: tallInfo.ref.mediaType,
      width: tallInfo.ref.width,
      height: tallInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 768 },
    { signal: acSingle.signal },
  );
  assert.equal(await waitForCondition(() => svc1.stats().activeWorkers === 1), true);
  const abortStart = performance.now();
  acSingle.abort();
  await assert.rejects(singlePromise, (error) => isThumbnailAbortError(error));
  const callerRejectMs = performance.now() - abortStart;
  assert.ok(callerRejectMs < 100, `expected immediate abort rejection, got ${callerRejectMs}ms`);
  assert.equal(
    await waitForCondition(
      () => svc1.stats().activeWorkers === 0 && svc1.stats().liveWorkers === 0,
    ),
    true,
    "worker must terminate and release concurrency slot promptly after abort",
  );
  const afterSingleAbort = svc1.stats();
  assert.equal(afterSingleAbort.terminatedOnAbortCount, 1);
  assert.equal(afterSingleAbort.memoryEntries, 0);
  assert.equal(afterSingleAbort.passthroughEntries, 0);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
  assert.deepEqual(readdirSync(cacheDir1), []);

  // Follow-up normal request on the exact same leaf succeeds and saves to memory + disk cache
  const recovered = await svc1.prepare(
    {
      bytes: tallPng,
      leaf: `${tallInfo.leaf}-single`,
      mediaType: tallInfo.ref.mediaType,
      width: tallInfo.ref.width,
      height: tallInfo.ref.height,
    },
    { kind: "thumbnail", previewWidth: 768 },
  );
  assert.equal(recovered.isThumbnail, true);
  assert.equal(recovered.width, 768);
  assert.equal(recovered.height, 1665);
  assert.equal(svc1.stats().memoryEntries, 1);
  assert.equal(
    await waitForCondition(() => readdirSync(cacheDir1).some((name) => name.endsWith(".chthumb"))),
    true,
  );

  // 2. Dual subscribers: cancelling both stops worker & skips cache; cancelling only one delivers to survivor
  const cacheDirDual = join(root, "cache-dual-abort");
  const svcDual = new ImagePreviewThumbnailService({
    cacheDir: cacheDirDual,
    maxConcurrent: 2,
    workerScript: slowWorkerPath,
  });
  t.after(() => svcDual.dispose());

  // 2a. Both subscribers abort -> worker terminates, slot frees, 0 cache writes
  const subA = new AbortController();
  const subB = new AbortController();
  const dualSrc = {
    bytes: tallPng,
    leaf: `${tallInfo.leaf}-dual-both`,
    mediaType: tallInfo.ref.mediaType,
    width: tallInfo.ref.width,
    height: tallInfo.ref.height,
  };
  const pA = svcDual.prepare(
    dualSrc,
    { kind: "thumbnail", previewWidth: 768 },
    { signal: subA.signal },
  );
  const pB = svcDual.prepare(
    dualSrc,
    { kind: "thumbnail", previewWidth: 768 },
    { signal: subB.signal },
  );
  assert.equal(await waitForCondition(() => svcDual.stats().activeWorkers === 1), true);
  subA.abort();
  await assert.rejects(pA, (error) => isThumbnailAbortError(error));
  // Still 1 surviving subscriber -> must NOT terminate worker yet
  assert.equal(svcDual.stats().terminatedOnAbortCount, 0);
  assert.equal(svcDual.stats().activeWorkers, 1);
  // Now second (last) subscriber aborts -> must terminate worker and free slot
  subB.abort();
  await assert.rejects(pB, (error) => isThumbnailAbortError(error));
  assert.equal(
    await waitForCondition(
      () => svcDual.stats().activeWorkers === 0 && svcDual.stats().liveWorkers === 0,
    ),
    true,
  );
  assert.equal(svcDual.stats().terminatedOnAbortCount, 1);
  assert.equal(svcDual.stats().memoryEntries, 0);
  assert.equal(svcDual.stats().passthroughEntries, 0);
  assert.deepEqual(readdirSync(cacheDirDual), []);

  // 2b. First subscriber aborts, second survives -> normal thumbnail returned & cached without termination
  const subC = new AbortController();
  const subD = new AbortController();
  const pC = svcDual.prepare(
    dualSrc,
    { kind: "thumbnail", previewWidth: 768 },
    { signal: subC.signal },
  );
  const pD = svcDual.prepare(
    dualSrc,
    { kind: "thumbnail", previewWidth: 768 },
    { signal: subD.signal },
  );
  assert.equal(await waitForCondition(() => svcDual.stats().activeWorkers === 1), true);
  subC.abort();
  await assert.rejects(pC, (error) => isThumbnailAbortError(error));
  const survivorResult = await pD;
  assert.equal(survivorResult.isThumbnail, true);
  assert.equal(survivorResult.width, 768);
  assert.equal(svcDual.stats().terminatedOnAbortCount, 1);
  assert.equal(svcDual.stats().memoryEntries, 1);

  // 3. Parallel lightweight HTTP responses stay fast while 2 heavy worker thumbnails run,
  // and aborting an in-flight HTTP thumbnail request cancels the worker cleanly.
  const cacheDirHttp = join(root, "cache-http");
  const svcHttp = new ImagePreviewThumbnailService({
    cacheDir: cacheDirHttp,
    maxConcurrent: 2,
    workerScript: slowWorkerPath,
  });
  t.after(() => svcHttp.dispose());

  const httpServer = await startServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }
    if (url.pathname === "/thumb") {
      const leaf = url.searchParams.get("leaf") ?? "leaf-a";
      const abort = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) abort.abort();
      };
      res.once("close", onClose);
      try {
        const resolved = await resolveHttpImagePreview(
          {
            bytes: tallPng,
            leaf,
            mediaType: tallInfo.ref.mediaType,
            width: tallInfo.ref.width,
            height: tallInfo.ref.height,
          },
          { kind: "thumbnail", previewWidth: 768 },
          req.headers["if-none-match"],
          { signal: abort.signal, service: svcHttp },
        );
        if (res.destroyed || res.writableEnded) return;
        res
          .writeHead(200, {
            "content-type": resolved.mediaType,
            etag: resolved.etag,
            ...(resolved.isThumbnail
              ? { [IMAGE_PREVIEW_HEADER]: IMAGE_PREVIEW_THUMBNAIL_VALUE }
              : {}),
          })
          .end(resolved.bytes);
      } catch (error) {
        if (!isThumbnailAbortError(error) && !res.headersSent) {
          res.writeHead(500).end("err");
        }
      } finally {
        res.off("close", onClose);
      }
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => httpServer.close());

  // 3a. Kick off 2 concurrent heavy thumbnails and verify lightweight /healthz completes immediately
  const heavy1 = fetch(`${httpServer.origin}/thumb?leaf=heavy-1`);
  const heavy2 = fetch(`${httpServer.origin}/thumb?leaf=heavy-2`);
  assert.equal(await waitForCondition(() => svcHttp.stats().activeWorkers === 2), true);
  assert.ok(svcHttp.stats().liveWorkers <= 2, "live workers must remain bounded by maxConcurrent");
  const lightStart = performance.now();
  const lightResponses = await Promise.all(
    Array.from({ length: 5 }, () => fetch(`${httpServer.origin}/healthz`)),
  );
  const lightElapsedMs = performance.now() - lightStart;
  for (const r of lightResponses) {
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "ok");
  }
  assert.ok(
    lightElapsedMs < 150,
    `expected lightweight HTTP responses to stay unblocked during heavy worker thumbnails, got ${lightElapsedMs.toFixed(1)}ms`,
  );
  const [res1, res2] = await Promise.all([heavy1, heavy2]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.equal(res1.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  assert.equal(res2.headers.get(IMAGE_PREVIEW_HEADER), IMAGE_PREVIEW_THUMBNAIL_VALUE);
  await Promise.all([res1.arrayBuffer(), res2.arrayBuffer()]);

  // 3b. Client aborts HTTP request mid-thumbnail -> owning-host worker terminates & skips cache
  const beforeHttpAbort = svcHttp.stats();
  const httpAbort = new AbortController();
  const abortedFetch = fetch(`${httpServer.origin}/thumb?leaf=aborted-http`, {
    signal: httpAbort.signal,
  });
  assert.equal(await waitForCondition(() => svcHttp.stats().activeWorkers === 1), true);
  httpAbort.abort();
  await assert.rejects(abortedFetch);
  assert.equal(
    await waitForCondition(
      () =>
        svcHttp.stats().terminatedOnAbortCount > beforeHttpAbort.terminatedOnAbortCount &&
        svcHttp.stats().activeWorkers === 0,
    ),
    true,
  );
  // Memory cache count stayed at 2 (heavy-1 & heavy-2); aborted-http was not cached
  assert.equal(svcHttp.stats().memoryEntries, 2);

  // Confirm real worker path still resolves cleanly
  assert.ok(realWorkerPath.endsWith("image-thumbnail-worker.ts"));
  await sharedImagePreviewThumbnails.dispose();
});

it("executes bundled image-thumbnail-worker.mjs in plain Node without tsx or workspace node_modules", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "thumb-packed-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const serverRoot = resolve(import.meta.dirname, "..");
  const banner =
    'import { createRequire as __codexhostCreateRequire } from "node:module"; const require = __codexhostCreateRequire(import.meta.url);';
  await build({
    entryPoints: [join(serverRoot, "src/image-thumbnail-worker.ts")],
    outfile: join(root, "image-thumbnail-worker.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    banner: { js: banner },
    logLevel: "warning",
  });
  await build({
    entryPoints: [join(serverRoot, "src/image-preview-thumbnail.ts")],
    outfile: join(root, "image-preview-thumbnail.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    banner: { js: banner },
    logLevel: "warning",
  });

  const tallPng = await buildSyntheticTallScreenshotPng(1179, 2556);
  const samplePath = join(root, "tall.png");
  writeFileSync(samplePath, tallPng);

  const runnerPath = join(root, "verify-packed.mjs");
  writeFileSync(
    runnerPath,
    `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImagePreviewThumbnailService } from "./image-preview-thumbnail.mjs";

const png = readFileSync(process.argv[2]);
const cacheDir = join(process.argv[3], "disk");
const svc = new ImagePreviewThumbnailService({ cacheDir, maxConcurrent: 2 });
try {
  const out = await svc.prepare(
    { bytes: png, leaf: "packed-tall-leaf", mediaType: "image/png", width: 1179, height: 2556 },
    { kind: "thumbnail", previewWidth: 768 },
  );
  assert.equal(out.isThumbnail, true);
  assert.equal(out.mediaType, "image/jpeg");
  assert.equal(out.width, 768);
  assert.equal(out.height, 1665);
  assert.ok(out.bytes.length < png.length * 0.25);
  console.log(JSON.stringify({ ok: true, inBytes: png.length, outBytes: out.bytes.length, stats: svc.stats() }));
} finally {
  await svc.dispose();
}
`,
  );

  // Run with plain Node (no --import tsx, empty NODE_PATH/NODE_OPTIONS) from relocated temp dir.
  const { stdout } = await execFileAsync(process.execPath, [runnerPath, samplePath, root], {
    cwd: root,
    env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" },
    timeout: 30_000,
  });
  const parsed = JSON.parse(stdout.trim()) as {
    ok: boolean;
    inBytes: number;
    outBytes: number;
    stats: { memoryEntries: number; liveWorkers: number };
  };
  assert.equal(parsed.ok, true);
  assert.ok(parsed.outBytes < parsed.inBytes * 0.25);
  assert.equal(parsed.stats.memoryEntries, 1);
  assert.ok(parsed.stats.liveWorkers <= 2);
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

      const origRes = await fetch(origUrl, { headers: authHeaders });
      assert.equal(origRes.status, 200);
      assert.equal(origRes.headers.get(IMAGE_PREVIEW_HEADER), null);
      assert.deepEqual(Buffer.from(await origRes.arrayBuffer()), tallPng);

      const downloadRes = await fetch(downloadUrl, { headers: authHeaders });
      assert.equal(downloadRes.status, 200);
      assert.equal(downloadRes.headers.get(IMAGE_PREVIEW_HEADER), null);
      assert.deepEqual(Buffer.from(await downloadRes.arrayBuffer()), tallPng);

      // Confirm thumbnail disk cache was written inside the isolated packed data dir
      const diskCacheDir = join(packedData, "cache", "image-thumbnails");
      assert.equal(
        await waitForCondition(
          () =>
            existsSync(diskCacheDir) &&
            readdirSync(diskCacheDir).some((name) => name.endsWith(".chthumb")),
        ),
        true,
      );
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
