import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GROUP_ATTACHMENT_ID_MAX_LENGTH,
  GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH,
  GROUP_ATTACHMENT_RPC_MAX_BYTES,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  groupsPostMessageParamsSchema,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { GroupRoomHost, type GroupRoomStore } from "../src/group-room-host.js";
import { handleGroupRoomRequest, isGroupMethod } from "../src/group-room-requests.js";
import {
  buildGroupLocalFileOpenCommand,
  defaultGroupLocalFileOpener,
  type GroupLocalFileCommand,
} from "../src/group-local-files.js";
import { groupMember, groupRoom } from "./group-chat-fixture.js";

// Valid 1x1 PNG (67 bytes)
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const PNG_1X1_BYTES = Buffer.from(PNG_1X1_BASE64, "base64");

// Minimal valid 2x3 baseline JPEG header + EOI
const JPEG_2X3_BYTES = Buffer.from([
  0xff,
  0xd8, // SOI
  0xff,
  0xe0,
  0x00,
  0x10, // APP0 JFIF (length 16)
  0x4a,
  0x46,
  0x49,
  0x46,
  0x00,
  0x01,
  0x01,
  0x00,
  0x00,
  0x01,
  0x00,
  0x01,
  0x00,
  0x00,
  0xff,
  0xc0,
  0x00,
  0x0b, // SOF0 (length 11)
  0x08, // 8-bit precision
  0x00,
  0x03, // height = 3
  0x00,
  0x02, // width = 2
  0x01,
  0x01,
  0x11,
  0x00,
  0xff,
  0xd9, // EOI
]);

// Minimal valid 4x5 GIF89a header
const GIF_4X5_BYTES = Buffer.from([
  0x47,
  0x49,
  0x46,
  0x38,
  0x39,
  0x61, // GIF89a
  0x04,
  0x00, // width = 4
  0x05,
  0x00, // height = 5
  0x00,
  0x00,
  0x00,
  0x3b,
]);

// Minimal valid 6x7 WebP VP8X header
const WEBP_6X7_BYTES = Buffer.from([
  0x52,
  0x49,
  0x46,
  0x46, // RIFF
  0x16,
  0x00,
  0x00,
  0x00, // chunk size
  0x57,
  0x45,
  0x42,
  0x50, // WEBP
  0x56,
  0x50,
  0x38,
  0x58, // VP8X
  0x0a,
  0x00,
  0x00,
  0x00, // payload size 10
  0x00,
  0x00,
  0x00,
  0x00, // flags
  0x05,
  0x00,
  0x00, // width - 1 = 5 -> 6
  0x06,
  0x00,
  0x00, // height - 1 = 6 -> 7
]);

// Forged huge-dimension PNG header (10000 x 10000 = 100M pixels > 64M limit)
function hugePixelPngBytes(): Buffer {
  const buf = Buffer.from(PNG_1X1_BYTES);
  buf.writeUInt32BE(10_000, 16);
  buf.writeUInt32BE(10_000, 20);
  return buf;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function createMemoryRoomStore(initialRooms: readonly GroupRoom[]): GroupRoomStore {
  const rooms = new Map(initialRooms.map((room) => [room.roomId, structuredClone(room)]));
  return {
    listGroupRooms: async () => [...rooms.values()].map((r) => structuredClone(r)),
    listGroupRoomsStrict: async () => [...rooms.values()].map((r) => structuredClone(r)),
    listGroupRoomIds: async () => [...rooms.keys()],
    getGroupRoom: async (roomId) => {
      const found = rooms.get(roomId);
      return found ? structuredClone(found) : null;
    },
    getGroupRoomStrict: async (roomId) => {
      const found = rooms.get(roomId);
      return found ? structuredClone(found) : null;
    },
    saveGroupRoom: async (room) => {
      rooms.set(room.roomId, structuredClone(room));
    },
    deleteGroupRoom: async (roomId) => rooms.delete(roomId),
    appendGroupMessage: async () => undefined,
    readGroupMessages: async () => ({ messages: [], totalSeq: 0 }),
    readFormerGroupSeatThreads: async () => [],
    readGroupMemory: async () => ({ content: "", updatedAt: "2026-01-01T00:00:00.000Z" }),
    writeGroupMemory: async () => undefined,
  };
}

describe("group attachments and controlled local file open", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createFixture() {
    const root = makeTempDir("codexhost-group-att-");
    const dataDir = path.join(root, "data");
    const workspaceDir = path.join(root, "workspace");
    const memberDir = path.join(root, "member-cwd");
    const outsideDir = path.join(root, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(memberDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const alice = groupMember("alice", { cwd: memberDir });
    const room = groupRoom([alice], { defaultCwd: workspaceDir });
    const store = createMemoryRoomStore([room]);
    const openedCommands: Array<GroupLocalFileCommand & { platform: NodeJS.Platform }> = [];

    const host = new GroupRoomHost({
      store,
      dataDir,
      localFileOpener: async (spec) => {
        openedCommands.push(spec);
      },
      getRole: async () => null,
      getThread: async () => null,
      createThread: async () => {
        throw new Error("unused");
      },
      startTurn: async () => null,
      activeTurn: () => null,
      changed: () => undefined,
      diagnose: () => undefined,
    });

    const rpc = (method: string, params: Record<string, unknown>) =>
      handleGroupRoomRequest({ jsonrpc: "2.0", id: "req-1", method, params }, host);

    return {
      root,
      dataDir,
      workspaceDir,
      memberDir,
      outsideDir,
      room,
      store,
      host,
      rpc,
      openedCommands,
    };
  }

  it("registers all three new group RPC methods in isGroupMethod", () => {
    expect(isGroupMethod(GROUPS_UPLOAD_ATTACHMENT_METHOD)).toBe(true);
    expect(isGroupMethod(GROUPS_READ_ATTACHMENT_IMAGE_METHOD)).toBe(true);
    expect(isGroupMethod(GROUPS_OPEN_LOCAL_FILE_METHOD)).toBe(true);
  });

  it("uploads PNG, JPEG, GIF, WebP and plain files using WebImages/WebFiles disk layout and reads images back", async () => {
    const { dataDir, room, rpc } = createFixture();

    const pngReply = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "diagram.png",
      mediaType: "image/png",
      dataBase64: PNG_1X1_BASE64,
    });
    expect("result" in pngReply).toBe(true);
    const pngAttachment = (pngReply as { result: { attachment: Record<string, unknown> } }).result
      .attachment;
    const expectedPngHash = sha256(PNG_1X1_BYTES);
    expect(pngAttachment).toMatchObject({
      kind: "image",
      attachmentId: `web-image:${expectedPngHash}.png`,
      name: "diagram.png",
      bytes: PNG_1X1_BYTES.byteLength,
      mediaType: "image/png",
      width: 1,
      height: 1,
    });
    expect(pngAttachment.path).toBe(
      path
        .join(path.resolve(dataDir), "web", "attachments", "images", `${expectedPngHash}.png`)
        .replace(/^\/var\//u, (match) =>
          String(pngAttachment.path).startsWith("/private/var/") ? `/private${match}` : match,
        ),
    );
    expect(readFileSync(String(pngAttachment.path))).toEqual(PNG_1X1_BYTES);

    // Reading back by attachmentId returns exact image metadata and base64 payload.
    const readBack = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
      roomId: room.roomId,
      attachmentId: pngAttachment.attachmentId,
    });
    expect("result" in readBack).toBe(true);
    expect((readBack as { result: unknown }).result).toEqual({
      mediaType: "image/png",
      dataBase64: PNG_1X1_BASE64,
      bytes: PNG_1X1_BYTES.byteLength,
      width: 1,
      height: 1,
    });

    // JPEG, GIF, and WebP dimension detection and storage
    for (const [bytes, mediaType, ext, width, height] of [
      [JPEG_2X3_BYTES, "image/jpeg", "jpg", 2, 3],
      [GIF_4X5_BYTES, "image/gif", "gif", 4, 5],
      [WEBP_6X7_BYTES, "image/webp", "webp", 6, 7],
    ] as const) {
      const reply = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
        roomId: room.roomId,
        name: `sample.${ext}`,
        mediaType,
        dataBase64: bytes.toString("base64"),
      });
      expect("result" in reply).toBe(true);
      const attachment = (reply as { result: { attachment: Record<string, unknown> } }).result
        .attachment;
      expect(attachment).toMatchObject({
        kind: "image",
        attachmentId: `web-image:${sha256(bytes)}.${ext}`,
        mediaType,
        width,
        height,
        bytes: bytes.byteLength,
      });
    }

    // Plain text file with path traversal name is sanitized and stored under web/attachments/files/<sha256>/<name>
    const textBytes = Buffer.from("hello group file\n", "utf8");
    const textReply = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "../../etc/passwd",
      mediaType: "text/plain",
      dataBase64: textBytes.toString("base64"),
    });
    expect("result" in textReply).toBe(true);
    const fileAttachment = (textReply as { result: { attachment: Record<string, unknown> } }).result
      .attachment;
    const expectedTextHash = sha256(textBytes);
    expect(fileAttachment).toMatchObject({
      kind: "file",
      attachmentId: `web-file:${expectedTextHash}/${encodeURIComponent(".._.._etc_passwd")}`,
      name: ".._.._etc_passwd",
      bytes: textBytes.byteLength,
    });
    expect(fileAttachment.mediaType).toBeUndefined();
    expect(String(fileAttachment.path)).toContain(
      path.join("web", "attachments", "files", expectedTextHash, ".._.._etc_passwd"),
    );
    expect(readFileSync(String(fileAttachment.path))).toEqual(textBytes);
  });

  it("bounds CJK web-file attachmentIds to <= 256 chars for schema validation and handles lone surrogates and Windows superscript reserved names", async () => {
    const { room, rpc } = createFixture();
    const payload = Buffer.from("cjk filename test", "utf8");

    for (const rawName of [`${"中".repeat(21)}.txt`, `${"中".repeat(40)}.txt`]) {
      const uploadReply = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
        roomId: room.roomId,
        name: rawName,
        mediaType: "text/plain",
        dataBase64: payload.toString("base64"),
      });
      expect("result" in uploadReply).toBe(true);
      const attachment = (
        uploadReply as {
          result: { attachment: { kind: string; attachmentId: string; name: string } };
        }
      ).result.attachment;
      expect(attachment.kind).toBe("file");
      expect(attachment.attachmentId.length).toBeLessThanOrEqual(GROUP_ATTACHMENT_ID_MAX_LENGTH);
      expect(
        groupsPostMessageParamsSchema.safeParse({
          roomId: room.roomId,
          content: "",
          attachments: [attachment],
        }).success,
      ).toBe(true);
    }

    const surrogateReply = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "bad\ud800name.txt",
      mediaType: "text/plain",
      dataBase64: payload.toString("base64"),
    });
    expect("result" in surrogateReply).toBe(true);
    const surrogateAttachment = (
      surrogateReply as { result: { attachment: { attachmentId: string; name: string } } }
    ).result.attachment;
    expect(surrogateAttachment.name).toBe("bad\ufffdname.txt");
    expect(
      groupsPostMessageParamsSchema.safeParse({
        roomId: room.roomId,
        content: "",
        attachments: [surrogateAttachment],
      }).success,
    ).toBe(true);

    const reservedReply = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "COM¹.txt",
      mediaType: "text/plain",
      dataBase64: payload.toString("base64"),
    });
    expect("result" in reservedReply).toBe(true);
    expect(
      (reservedReply as { result: { attachment: { name: string } } }).result.attachment.name,
    ).toBe("_COM¹.txt");
  });

  it("publishes raster images atomically via temp file + link without leaving temp files or downgrading storage errors", async () => {
    const { dataDir, outsideDir, room, rpc } = createFixture();

    // First upload publishes atomically and leaves no temp files in images dir
    const first = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "atomic.png",
      mediaType: "image/png",
      dataBase64: PNG_1X1_BASE64,
    });
    expect("result" in first).toBe(true);
    const imagesDir = path.join(dataDir, "web", "attachments", "images");
    const leaf = `${sha256(PNG_1X1_BYTES)}.png`;
    expect(readdirSync(imagesDir)).toEqual([leaf]);

    // Second upload of identical bytes hits EEXIST, verifies existing file, and cleans temp file
    const second = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "atomic-dup.png",
      dataBase64: PNG_1X1_BASE64,
    });
    expect("result" in second).toBe(true);
    expect(readdirSync(imagesDir)).toEqual([leaf]);

    // Corrupt existing image at final destination -> EEXIST verification fails instead of overwriting
    writeFileSync(path.join(imagesDir, leaf), "corrupted");
    const corruptCollision = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "atomic.png",
      mediaType: "image/png",
      dataBase64: PNG_1X1_BASE64,
    });
    expect("error" in corruptCollision).toBe(true);
    expect(readdirSync(imagesDir)).toEqual([leaf]);

    // Storage failure when mediaType is omitted must propagate instead of silently downgrading to web-file
    rmSync(imagesDir, { recursive: true, force: true });
    symlinkSync(outsideDir, imagesDir);
    const storageFailure = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "valid-but-unwritable.png",
      dataBase64: PNG_1X1_BASE64,
    });
    expect("error" in storageFailure).toBe(true);
    expect((storageFailure as { error: { code: number } }).error.code).toBe(-32000);
  });

  it("rejects spoofed/oversized/corrupt raster images and safely downgrades forged extensions and SVG to opaque files", async () => {
    const { room, rpc } = createFixture();

    // Fake bytes declaring image/png -> rejected
    const spoofedPng = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "evil.png",
      mediaType: "image/png",
      dataBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
    });
    expect("error" in spoofedPng).toBe(true);
    expect((spoofedPng as { error: { code: number } }).error.code).toBe(-32602);

    // MIME mismatch: JPEG bytes declaring image/png -> rejected
    const mimeMismatch = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "wrong.png",
      mediaType: "image/png",
      dataBase64: JPEG_2X3_BYTES.toString("base64"),
    });
    expect("error" in mimeMismatch).toBe(true);
    expect((mimeMismatch as { error: { code: number } }).error.code).toBe(-32602);

    // Pixel bomb (> 64M pixels) -> rejected
    const tooManyPixels = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "huge.png",
      mediaType: "image/png",
      dataBase64: hugePixelPngBytes().toString("base64"),
    });
    expect("error" in tooManyPixels).toBe(true);
    expect((tooManyPixels as { error: { code: number } }).error.code).toBe(-32602);

    // Non-canonical base64 -> rejected
    const badBase64 = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "bad.txt",
      dataBase64: "not-valid-base64!!!",
    });
    expect("error" in badBase64).toBe(true);
    expect((badBase64 as { error: { code: number } }).error.code).toBe(-32602);

    // Oversized base64 payload (> 10 MiB RPC frame cap) -> rejected before decoding
    const oversizedBase64 = "A".repeat(GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH + 4);
    const tooLarge = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "huge.bin",
      dataBase64: oversizedBase64,
    });
    expect("error" in tooLarge).toBe(true);
    expect((tooLarge as { error: { code: number } }).error.code).toBe(-32602);

    // Oversized decoded payload at exact max base64 length (10 MiB + 1 byte) -> passes schema length check and is rejected by Host byte cap
    const overByteLimit = Buffer.alloc(GROUP_ATTACHMENT_RPC_MAX_BYTES + 1, 0x41).toString("base64");
    expect(overByteLimit.length).toBe(GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH);
    const overByteReply = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "over-limit.bin",
      dataBase64: overByteLimit,
    });
    expect("error" in overByteReply).toBe(true);
    expect((overByteReply as { error: { code: number; message: string } }).error.code).toBe(-32602);
    expect((overByteReply as { error: { message: string } }).error.message).toContain(
      "exceeds 10 MiB",
    );

    // Forged .png extension with NO mediaType and text payload -> safely downgraded to web-file
    const forgedExt = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "fake.png",
      dataBase64: Buffer.from("plain text pretending to be png").toString("base64"),
    });
    expect("result" in forgedExt).toBe(true);
    expect(
      (forgedExt as { result: { attachment: { kind: string; attachmentId: string } } }).result
        .attachment.kind,
    ).toBe("file");
    expect(
      (
        forgedExt as { result: { attachment: { attachmentId: string } } }
      ).result.attachment.attachmentId.startsWith("web-file:"),
    ).toBe(true);

    // SVG upload (even with image/svg+xml) -> stored strictly as opaque web-file, never web-image
    const svgBytes = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    const svgUpload = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "vector.svg",
      mediaType: "image/svg+xml",
      dataBase64: svgBytes.toString("base64"),
    });
    expect("result" in svgUpload).toBe(true);
    const svgAttachment = (
      svgUpload as {
        result: {
          attachment: { kind: string; attachmentId: string; path: string; mediaType?: string };
        };
      }
    ).result.attachment;
    expect(svgAttachment.kind).toBe("file");
    expect(svgAttachment.attachmentId.startsWith("web-file:")).toBe(true);
    expect(svgAttachment.mediaType).toBeUndefined();

    // readAttachmentImage refuses both web-file IDs and .svg paths
    const readSvgById = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
      roomId: room.roomId,
      attachmentId: svgAttachment.attachmentId,
    });
    expect("error" in readSvgById).toBe(true);
    const readSvgByPath = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
      roomId: room.roomId,
      path: svgAttachment.path,
    });
    expect("error" in readSvgByPath).toBe(true);
  });

  it("enforces room existence and strict attachmentId validation", async () => {
    const { room, store, rpc } = createFixture();
    const missingRoomId = "99999999-9999-4999-8999-999999999999";

    for (const [method, params] of [
      [
        GROUPS_UPLOAD_ATTACHMENT_METHOD,
        { roomId: missingRoomId, dataBase64: PNG_1X1_BASE64, mediaType: "image/png" },
      ],
      [
        GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
        { roomId: missingRoomId, attachmentId: `web-image:${"a".repeat(64)}.png` },
      ],
      [
        GROUPS_OPEN_LOCAL_FILE_METHOD,
        { roomId: missingRoomId, path: "/tmp/file.txt", mode: "open" },
      ],
    ] as const) {
      const reply = await rpc(method, params as Record<string, unknown>);
      expect("error" in reply).toBe(true);
      expect((reply as { error: { code: number } }).error.code).toBe(-32602);
    }

    // Path traversal / malformed attachmentIds are rejected
    for (const badId of [
      "web-image:../secret.png",
      "web-image:/etc/passwd",
      "web-image:../../etc/passwd.png",
      "web-image:not-a-sha256.png",
      `web-file:${"a".repeat(64)}/a.png`,
      `${"a".repeat(64)}.png`,
    ]) {
      const reply = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
        roomId: room.roomId,
        attachmentId: badId,
      });
      expect("error" in reply).toBe(true);
      expect((reply as { error: { code: number } }).error.code).toBe(-32602);
    }

    // Deleted room is rejected
    await store.deleteGroupRoom(room.roomId);
    const afterDelete = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "after.png",
      mediaType: "image/png",
      dataBase64: PNG_1X1_BASE64,
    });
    expect("error" in afterDelete).toBe(true);
  });

  it("reads local raster images across directories, symlinks, .. segments, and extensionless temp files while enforcing raster validation and limits", async () => {
    const { dataDir, workspaceDir, memberDir, outsideDir, room, rpc } = createFixture();

    const workspaceImg = path.join(workspaceDir, "chart.png");
    const memberImg = path.join(memberDir, "member.jpg");
    const outsideImg = path.join(outsideDir, "external.png");
    const extensionlessImg = path.join(outsideDir, "clipboard-temp-image");
    const outsideSecret = path.join(outsideDir, "secret.txt");
    const fakeWorkspaceImg = path.join(workspaceDir, "fake.png");
    const workspaceText = path.join(workspaceDir, "notes.txt");

    writeFileSync(workspaceImg, PNG_1X1_BYTES);
    writeFileSync(memberImg, JPEG_2X3_BYTES);
    writeFileSync(outsideImg, PNG_1X1_BYTES);
    writeFileSync(extensionlessImg, WEBP_6X7_BYTES);
    writeFileSync(outsideSecret, "top-secret");
    writeFileSync(fakeWorkspaceImg, "not a real png");
    writeFileSync(workspaceText, "hello");

    // Allowed: workspace PNG, member cwd JPEG, outside-workspace image, .. segment, and extensionless raster image
    const wsReply = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
      roomId: room.roomId,
      path: workspaceImg,
    });
    expect("result" in wsReply).toBe(true);
    expect((wsReply as { result: unknown }).result).toEqual({
      mediaType: "image/png",
      dataBase64: PNG_1X1_BASE64,
      bytes: PNG_1X1_BYTES.byteLength,
      width: 1,
      height: 1,
    });

    const memberReply = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
      roomId: room.roomId,
      path: memberImg,
    });
    expect("result" in memberReply).toBe(true);
    expect(
      (memberReply as { result: { mediaType: string; width: number; height: number } }).result,
    ).toMatchObject({
      mediaType: "image/jpeg",
      width: 2,
      height: 3,
    });

    for (const allowedOutsidePath of [
      outsideImg,
      path.join(workspaceDir, "..", "outside", "external.png"),
    ]) {
      const reply = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
        roomId: room.roomId,
        path: allowedOutsidePath,
      });
      expect("result" in reply).toBe(true);
      expect((reply as { result: unknown }).result).toEqual({
        mediaType: "image/png",
        dataBase64: PNG_1X1_BASE64,
        bytes: PNG_1X1_BYTES.byteLength,
        width: 1,
        height: 1,
      });
    }

    const extensionlessReply = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
      roomId: room.roomId,
      path: extensionlessImg,
    });
    expect("result" in extensionlessReply).toBe(true);
    expect(
      (extensionlessReply as { result: { mediaType: string; width: number; height: number } })
        .result,
    ).toMatchObject({
      mediaType: "image/webp",
      width: 6,
      height: 7,
    });

    // Allowed: symlink to a regular raster image (including across directories and extensionless targets)
    const symlinkImg = path.join(workspaceDir, "linked.png");
    const symlinkDir = path.join(workspaceDir, "linked-outside");
    symlinkSync(outsideImg, symlinkImg);
    symlinkSync(outsideDir, symlinkDir);
    for (const linkedPath of [symlinkImg, path.join(symlinkDir, "clipboard-temp-image")]) {
      const reply = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
        roomId: room.roomId,
        path: linkedPath,
      });
      expect("result" in reply).toBe(true);
    }

    // Denied: non-raster files, symlink to non-raster file, broken symlink, UNC/control chars, relative paths
    const symlinkSecret = path.join(workspaceDir, "linked-secret.png");
    const brokenSymlink = path.join(workspaceDir, "broken.png");
    symlinkSync(outsideSecret, symlinkSecret);
    symlinkSync(path.join(outsideDir, "missing.png"), brokenSymlink);
    for (const deniedPath of [
      workspaceText,
      fakeWorkspaceImg,
      symlinkSecret,
      brokenSymlink,
      "relative/chart.png",
      "//server/share/chart.png",
      "\\\\server\\share\\chart.png",
      "\\\\?\\C:\\temp\\chart.png",
      `${workspaceDir}/bad\u0000.png`,
    ]) {
      const reply = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
        roomId: room.roomId,
        path: deniedPath,
      });
      expect("error" in reply).toBe(true);
    }

    // Denied: local image exceeding 10 MiB RPC limit (both by path and by attachmentId)
    const oversizedImgPath = path.join(workspaceDir, "oversized.png");
    const oversizedPng = Buffer.concat([
      PNG_1X1_BYTES,
      Buffer.alloc(GROUP_ATTACHMENT_RPC_MAX_BYTES - PNG_1X1_BYTES.byteLength + 1),
    ]);
    writeFileSync(oversizedImgPath, oversizedPng);
    const oversizedReadReply = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
      roomId: room.roomId,
      path: oversizedImgPath,
    });
    expect("error" in oversizedReadReply).toBe(true);
    expect(
      (oversizedReadReply as { error: { code: number; message: string } }).error,
    ).toMatchObject({
      code: -32602,
      message: "Image exceeds 10 MiB.",
    });

    const oversizedLeaf = `${sha256(oversizedPng)}.png`;
    const imagesDir = path.join(dataDir, "web", "attachments", "images");
    mkdirSync(imagesDir, { recursive: true });
    writeFileSync(path.join(imagesDir, oversizedLeaf), oversizedPng);
    const oversizedIdReply = await rpc(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, {
      roomId: room.roomId,
      attachmentId: `web-image:${oversizedLeaf}`,
    });
    expect("error" in oversizedIdReply).toBe(true);
    expect((oversizedIdReply as { error: { code: number; message: string } }).error).toMatchObject({
      code: -32602,
      message: "Image exceeds 10 MiB.",
    });
  });

  it("opens and reveals local files across directories, symlinks, and .. segments while rejecting invalid paths", async () => {
    const { workspaceDir, memberDir, outsideDir, room, rpc, openedCommands } = createFixture();

    const wsFile = path.join(workspaceDir, "report; $(echo injected).md");
    const memberFile = path.join(memberDir, "app.ts");
    const outsideFile = path.join(outsideDir, "notes.md");
    writeFileSync(wsFile, "# report");
    writeFileSync(memberFile, "export const ok = true;");
    writeFileSync(outsideFile, "# outside");

    // Upload a file into the room's attachment directory so we also verify opening attachment paths
    const uploadReply = await rpc(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
      roomId: room.roomId,
      name: "attached.txt",
      mediaType: "text/plain",
      dataBase64: Buffer.from("attached").toString("base64"),
    });
    const attachedPath = (uploadReply as { result: { attachment: { path: string } } }).result
      .attachment.path;

    const fileSymlink = path.join(workspaceDir, "linked-outside.md");
    const dirSymlink = path.join(workspaceDir, "outside-link");
    const brokenSymlink = path.join(workspaceDir, "broken-link.md");
    symlinkSync(outsideFile, fileSymlink);
    symlinkSync(outsideDir, dirSymlink);
    symlinkSync(path.join(outsideDir, "missing.md"), brokenSymlink);

    // Allowed: workspace file, member cwd, uploaded attachment, outside file, .. path, and symlinks
    for (const [targetPath, mode] of [
      [wsFile, "open"],
      [memberFile, "reveal"],
      [attachedPath, "open"],
      [outsideFile, "open"],
      [path.join(workspaceDir, "..", "outside", "notes.md"), "reveal"],
      [fileSymlink, "open"],
      [path.join(dirSymlink, "notes.md"), "reveal"],
    ] as const) {
      const reply = await rpc(GROUPS_OPEN_LOCAL_FILE_METHOD, {
        roomId: room.roomId,
        path: targetPath,
        mode,
      });
      expect("result" in reply).toBe(true);
      expect((reply as { result: unknown }).result).toEqual({ opened: true });
    }
    expect(openedCommands).toHaveLength(7);

    // Denied: URL schemes, relative paths, UNC/device paths, control chars, broken symlinks, and missing files
    const countBeforeDenied = openedCommands.length;
    for (const badPath of [
      "https://example.com/payload",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "relative/path.txt",
      "//server/share/file.txt",
      "\\\\server\\share\\file.txt",
      "\\\\?\\C:\\Windows\\win.ini",
      `${workspaceDir}/bad\u0000.txt`,
      `${workspaceDir}/bad\n.txt`,
      brokenSymlink,
      path.join(workspaceDir, "does-not-exist.txt"),
    ]) {
      const reply = await rpc(GROUPS_OPEN_LOCAL_FILE_METHOD, {
        roomId: room.roomId,
        path: badPath,
        mode: "open",
      });
      expect("error" in reply).toBe(true);
    }

    // Confirm opener was NEVER called for any rejected path
    expect(openedCommands).toHaveLength(countBeforeDenied);
  });

  it("builds safe non-shell command argument arrays for macOS, Linux, and Windows", () => {
    const posixFile = "/workspace/dir/file; $(whoami) & echo.txt";
    const posixDir = "/workspace/dir";
    const winFile = "C:\\Users\\demo\\file & calc.txt";
    const winDir = "C:\\Users\\demo\\project";

    expect(
      buildGroupLocalFileOpenCommand(posixFile, "open", { isDirectory: false, platform: "darwin" }),
    ).toEqual({
      command: "/usr/bin/open",
      args: [posixFile],
    });
    expect(
      buildGroupLocalFileOpenCommand(posixFile, "reveal", {
        isDirectory: false,
        platform: "darwin",
      }),
    ).toEqual({
      command: "/usr/bin/open",
      args: ["-R", posixFile],
    });

    expect(
      buildGroupLocalFileOpenCommand(posixFile, "open", { isDirectory: false, platform: "linux" }),
    ).toEqual({
      command: "xdg-open",
      args: [posixFile],
    });
    expect(
      buildGroupLocalFileOpenCommand(posixFile, "reveal", {
        isDirectory: false,
        platform: "linux",
      }),
    ).toEqual({
      command: "xdg-open",
      args: [posixDir],
    });
    expect(
      buildGroupLocalFileOpenCommand(posixDir, "reveal", { isDirectory: true, platform: "linux" }),
    ).toEqual({
      command: "xdg-open",
      args: [posixDir],
    });

    expect(
      buildGroupLocalFileOpenCommand(winFile, "open", { isDirectory: false, platform: "win32" }),
    ).toEqual({
      command: "explorer.exe",
      args: [winFile],
      detached: true,
    });
    expect(
      buildGroupLocalFileOpenCommand(winFile, "reveal", { isDirectory: false, platform: "win32" }),
    ).toEqual({
      command: "explorer.exe",
      args: ["/select,", winFile],
      detached: true,
    });
    expect(
      buildGroupLocalFileOpenCommand(winDir, "reveal", { isDirectory: true, platform: "win32" }),
    ).toEqual({
      command: "explorer.exe",
      args: [winDir],
      detached: true,
    });
  });

  it.skipIf(process.platform === "win32")(
    "treats an xdg-open that stays with its viewer as opened and still reports a failed one",
    async () => {
      const bin = mkdtempSync(path.join(os.tmpdir(), "codexhost-xdg-open-"));
      const script = path.join(bin, "xdg-open");
      const originalPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      const open = () =>
        defaultGroupLocalFileOpener({
          command: "xdg-open",
          args: ["/workspace/a.txt"],
          platform: "linux",
        });
      try {
        writeFileSync(script, "#!/bin/sh\nsleep 4\nexit 4\n", { mode: 0o755 });
        await expect(open()).resolves.toBeUndefined();

        writeFileSync(script, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
        await expect(open()).rejects.toThrow("exited with status 3");
      } finally {
        process.env.PATH = originalPath;
        rmSync(bin, { recursive: true, force: true });
      }
    },
  );
});
