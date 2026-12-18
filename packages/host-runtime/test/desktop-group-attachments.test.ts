import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@codexhost/protocol-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  GROUPS_ATTACHMENT_ABORT_METHOD,
  GROUPS_ATTACHMENT_BEGIN_METHOD,
  GROUPS_ATTACHMENT_CLOSE_METHOD,
  GROUPS_ATTACHMENT_FINISH_METHOD,
  GROUPS_ATTACHMENT_OPEN_METHOD,
  GROUPS_ATTACHMENT_READ_METHOD,
  GROUPS_ATTACHMENT_WRITE_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  groupMessageSchema,
  groupRoomSchema,
  groupsCreateResultSchema,
  groupsPostMessageResultSchema,
  type GroupAttachment,
  type GroupAttachmentUpload,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { GROUP_ATTACHMENT_CHUNK_BYTES } from "@codexhost/shared-contracts";
import { WebFileStore } from "@codexhost/attachments";
import { GroupAttachmentsHost } from "../src/desktop-group-attachments.js";
import {
  isPathWithinAllowedRoots,
  resolveGroupRoomAllowedRoots,
} from "../src/group-attachments.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import type { SharedThreadPeer } from "../src/shared-thread-peer.js";
import {
  DESKTOP_GROUP_ATTACHMENT_CLAIM_REQUIRED_MESSAGE,
  GROUP_ATTACHMENT_CLAIM_DESKTOP_ONLY_MESSAGE,
  groupPostBoundaryViolation,
  handleGroupRoomRequest,
  isGroupMethod,
  type GroupRoomRpc,
  type GroupRoomRequestBoundary,
} from "../src/group-room-requests.js";
import { createFixture, requestId, stopFixture, writeRequest } from "./app-server-host-fixture.js";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAYAAACbU/80AAAAK0lEQVR4nO3OIQEAAAgDMOIQkcTUgBg3E/Ornr2kEhAQEBAQEBAQEBBIBx4BFY9qImKs7gAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_BASE64, "base64");
const ROOM_ID = "8f0f2f0a-2b78-4c40-b13d-6c3d3a0f3a11";
const OTHER_ROOM_ID = "c2f5d7f0-5a5c-4717-b5a4-3c8c9a1b2d4e";
const MESSAGE_ID = "message-1";

function makeRoom(roomId: string, lastSeq: number): GroupRoom {
  return groupRoomSchema.parse({
    roomId,
    title: "Attachments",
    defaultCwd: "/workspace",
    lastSeq,
    rosterVersion: 0,
    memoryVersion: 0,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    members: [],
  });
}

function makeMessage(roomId: string, attachment: GroupAttachment): GroupMessage {
  return groupMessageSchema.parse({
    roomId,
    seq: 1,
    messageId: MESSAGE_ID,
    senderType: "user",
    content: "",
    attachments: [attachment],
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
}

function fakeStore(rooms: GroupRoom[], messages: GroupMessage[]) {
  return {
    async getGroupRoom(roomId: string): Promise<GroupRoom | null> {
      return rooms.find((room) => room.roomId === roomId) ?? null;
    },
    async readGroupMessages(
      roomId: string,
      options: { fromSeq?: number; toSeq?: number; beforeSeq?: number } = {},
    ): Promise<{ messages: GroupMessage[]; hasMore: boolean }> {
      const selected = messages.filter(
        (message) =>
          message.roomId === roomId &&
          message.seq < (options.beforeSeq ?? Infinity) &&
          message.seq >= (options.fromSeq ?? 1) &&
          message.seq <= (options.toSeq ?? Number.POSITIVE_INFINITY),
      );
      return { messages: selected, hasMore: false };
    },
  };
}

async function upload(
  service: GroupAttachmentsHost,
  roomId: string,
  bytes: Buffer,
  name: string,
  mediaType?: string,
): Promise<GroupAttachmentUpload> {
  const { uploadId, chunkBytes } = await service.begin({
    roomId,
    name,
    bytes: bytes.length,
    ...(mediaType === undefined ? {} : { mediaType }),
  });
  let offset = 0;
  while (offset < bytes.length) {
    const chunk = bytes.subarray(offset, offset + chunkBytes);
    const result = await service.write({
      uploadId,
      offset,
      data: chunk.toString("base64"),
    });
    offset = result.offset;
  }
  return (await service.finish({ uploadId })).attachment;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function desktopBoundary(service: GroupAttachmentsHost): GroupRoomRequestBoundary {
  return { origin: "desktop", attachments: () => service };
}

describe("GroupAttachmentsHost", () => {
  it("routes every attachment transfer method through the Group room dispatcher", () => {
    for (const method of [
      GROUPS_ATTACHMENT_BEGIN_METHOD,
      GROUPS_ATTACHMENT_WRITE_METHOD,
      GROUPS_ATTACHMENT_FINISH_METHOD,
      GROUPS_ATTACHMENT_ABORT_METHOD,
      GROUPS_ATTACHMENT_OPEN_METHOD,
      GROUPS_ATTACHMENT_READ_METHOD,
      GROUPS_ATTACHMENT_CLOSE_METHOD,
    ]) {
      expect(isGroupMethod(method)).toBe(true);
    }
  });

  it("stores chunks under the shared <host>/web/attachments layout and resolves post paths server-side", async () => {
    const hostData = realpathSync.native(
      mkdtempSync(path.join(tmpdir(), "codexhost-host-attachments-")),
    );
    const service = new GroupAttachmentsHost({
      store: fakeStore([makeRoom(ROOM_ID, 0)], []),
      webDataDirectory: path.join(hostData, "web"),
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });

    const bytes = Buffer.from("hello from desktop");
    const file = await upload(service, ROOM_ID, bytes, "../notes.txt");
    expect(file.kind).toBe("file");
    // The display name keeps the safe character cleaning; the stored filename is the same
    // sanitized fixed point Web and Host both open.
    expect(file.name).toBe(".._notes.txt");
    expect(file.attachmentId).toMatch(/^web-file:[a-f0-9]{64}\/\.\._notes\.txt$/u);
    expect(file.path.startsWith(path.join(hostData, "web", "attachments", "files"))).toBe(true);
    expect(file.uploadId).toBeTypeOf("string");
    const webFiles = new WebFileStore(path.join(hostData, "web"));
    expect(existsSync(file.path)).toBe(false);
    const forged = { ...file, path: path.join(hostData, "outside.txt") };
    const resolve = async (attachments: GroupAttachment[]) => attachments;
    await expect(service.postWithAttachments(OTHER_ROOM_ID, [forged], resolve)).rejects.toThrow(
      /no longer available/u,
    );
    const resolved = await service.postWithAttachments(ROOM_ID, [forged], resolve);
    expect(resolved[0]?.path).toBe(file.path);
    expect(resolved[0]).not.toHaveProperty("uploadId");
    expect(webFiles.reference(file.path)).toEqual({
      attachmentId: file.attachmentId,
      name: ".._notes.txt",
      bytes: bytes.length,
    });
    // Web surfaces open the Host-written object through the same managed layout.
    const webOpened = await webFiles.openByAttachmentId(file.attachmentId);
    expect(webOpened).toBeDefined();
    try {
      expect(webOpened?.name).toBe(".._notes.txt");
      expect((await webOpened?.handle.readFile())?.equals(bytes)).toBe(true);
    } finally {
      await webOpened?.handle.close();
    }

    await expect(service.postWithAttachments(ROOM_ID, [forged], resolve)).rejects.toThrow(
      /no longer available/u,
    );

    const image = await upload(service, ROOM_ID, PNG, "shot.png", "image/png");
    expect(image.kind).toBe("image");
    expect(image.attachmentId).toMatch(/^web-image:[a-f0-9]{64}\.png$/u);
    expect(image.width).toBe(32);
    expect(image.height).toBe(24);
    expect(existsSync(image.path)).toBe(false);
    await service.abort({ uploadId: image.uploadId });
    expect(readdirSync(path.join(hostData, "web", "desktop-group-uploads"))).toEqual([]);
    expect(image.path.startsWith(path.join(hostData, "web", "attachments", "images"))).toBe(true);
  });

  it("enforces chunk size, in-order offsets, per-room concurrency and abort cleanup", async () => {
    const hostData = mkdtempSync(path.join(tmpdir(), "codexhost-host-attachment-limits-"));
    const service = new GroupAttachmentsHost({
      store: fakeStore([makeRoom(ROOM_ID, 0)], []),
      webDataDirectory: path.join(hostData, "web"),
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });

    const first = await service.begin({ roomId: ROOM_ID, name: "a.txt", bytes: 5 });
    const uploadsDir = path.join(hostData, "web", "desktop-group-uploads");
    const staged = realpathSync.native(path.join(uploadsDir, first.uploadId, "upload"));
    const roots = await resolveGroupRoomAllowedRoots(makeRoom(ROOM_ID, 0), hostData);
    expect(isPathWithinAllowedRoots(staged, roots)).toBe(false);
    const second = await service.begin({ roomId: ROOM_ID, name: "b.txt", bytes: 4 });
    await expect(service.begin({ roomId: ROOM_ID, name: "c.txt" })).rejects.toThrow(/At most two/u);
    await expect(
      service.write({ uploadId: first.uploadId, offset: 1, data: "YWJj" }),
    ).rejects.toThrow(/in order/u);
    await expect(
      service.write({
        uploadId: first.uploadId,
        offset: 0,
        data: Buffer.alloc(GROUP_ATTACHMENT_CHUNK_BYTES + 1).toString("base64"),
      }),
    ).rejects.toThrow(/256 KiB/u);
    await expect(
      service.write({ uploadId: first.uploadId, offset: 0, data: "====" }),
    ).rejects.toThrow(/base64/u);
    await service.write({ uploadId: first.uploadId, offset: 0, data: "YWJjZA==" });
    await expect(service.finish({ uploadId: first.uploadId })).rejects.toThrow(/declared size/u);
    expect(readdirSync(uploadsDir)).not.toContain(first.uploadId);
    await service.abort({ uploadId: second.uploadId });
    expect(readdirSync(uploadsDir)).not.toContain(second.uploadId);
  });

  it("opens only from room message managed IDs, reads chunks, and drops handles on close/TTL", async () => {
    const hostData = mkdtempSync(path.join(tmpdir(), "codexhost-host-attachment-read-"));
    const room = makeRoom(ROOM_ID, 1);
    const messages: GroupMessage[] = [];
    const store = fakeStore([room], messages);
    let now = 1_000;
    const service = new GroupAttachmentsHost({
      store,
      webDataDirectory: path.join(hostData, "web"),
      now: () => now,
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });

    const attachment = await upload(service, ROOM_ID, PNG, "shot.png", "image/png");
    await service.postWithAttachments(ROOM_ID, [attachment], async () => {});
    messages.push(
      makeMessage(ROOM_ID, { ...attachment, path: path.join(hostData, "arbitrary", "path.png") }),
    );
    const openParams = {
      roomId: ROOM_ID,
      messageId: MESSAGE_ID,
      seq: 1,
      attachmentId: attachment.attachmentId,
    };
    const opened = await service.open(openParams);
    expect(opened.kind).toBe("image");
    expect(opened.bytes).toBe(PNG.length);
    // Removing the source after open must not affect chunk reads: verification ran once.
    rmSync(attachment.path);
    const first = await service.read({
      handleId: opened.handleId,
      offset: 0,
      length: 8,
    });
    expect(first.eof).toBe(false);
    const rest = await service.read({
      handleId: opened.handleId,
      offset: 8,
      length: 256 * 1024,
    });
    const assembled = Buffer.concat([
      Buffer.from(first.data, "base64"),
      Buffer.from(rest.data, "base64"),
    ]);
    expect(assembled.equals(PNG)).toBe(true);
    expect(rest.eof).toBe(true);

    now += 3 * 60 * 60 * 1000;
    await service.sweep();
    await expect(service.read({ handleId: opened.handleId, offset: 0, length: 1 })).rejects.toThrow(
      /no longer available/u,
    );

    writeFileSync(attachment.path, PNG);
    const reopened = await service.open(openParams);
    await service.close({ handleId: reopened.handleId });
    await expect(
      service.read({ handleId: reopened.handleId, offset: 0, length: 1 }),
    ).rejects.toThrow(/no longer available/u);
    await expect(
      service.open({ ...openParams, attachmentId: "web-file:" + "0".repeat(64) + "/x.txt" }),
    ).rejects.toThrow(/part of this message/u);
  });

  it("opens managed files by message ID and releases their handles on TTL", async () => {
    const hostData = mkdtempSync(path.join(tmpdir(), "codexhost-host-attachment-file-open-"));
    const messages: GroupMessage[] = [];
    let now = 3_000;
    const service = new GroupAttachmentsHost({
      store: fakeStore([makeRoom(ROOM_ID, 0)], messages),
      webDataDirectory: path.join(hostData, "web"),
      now: () => now,
      handleIdleTtlMs: 100,
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });

    const bytes = Buffer.from("managed file bytes");
    const attachment = await upload(service, ROOM_ID, bytes, "managed.txt");
    await service.postWithAttachments(ROOM_ID, [attachment], async ([file]) =>
      messages.push(makeMessage(ROOM_ID, file!)),
    );
    const opened = await service.open({
      roomId: ROOM_ID,
      messageId: MESSAGE_ID,
      attachmentId: attachment.attachmentId,
    });
    expect(opened).toMatchObject({ kind: "file", name: "managed.txt", bytes: bytes.length });
    const read = await service.read({ handleId: opened.handleId, offset: 0, length: 1024 });
    expect(Buffer.from(read.data, "base64").equals(bytes)).toBe(true);
    expect(read.eof).toBe(true);

    now += 101;
    await service.sweep();
    await expect(service.read({ handleId: opened.handleId, offset: 0, length: 1 })).rejects.toThrow(
      /no longer available/u,
    );
  });

  it("drops expired upload tasks and unresolved claims", async () => {
    const hostData = mkdtempSync(path.join(tmpdir(), "codexhost-host-attachment-ttl-"));
    let now = 2_000;
    const service = new GroupAttachmentsHost({
      store: fakeStore([makeRoom(ROOM_ID, 0)], []),
      webDataDirectory: path.join(hostData, "web"),
      now: () => now,
      uploadIdleTtlMs: 100,
      claimTtlMs: 200,
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });

    const pending = await service.begin({ roomId: ROOM_ID, name: "expired.txt" });
    now += 101;
    await service.sweep();
    await expect(
      service.write({ uploadId: pending.uploadId, offset: 0, data: "YQ==" }),
    ).rejects.toThrow(/no longer available/u);
    expect(readdirSync(path.join(hostData, "web", "desktop-group-uploads"))).not.toContain(
      pending.uploadId,
    );

    const attachment = await upload(service, ROOM_ID, Buffer.from("claim"), "claim.txt");
    now += 201;
    await expect(
      service.postWithAttachments(ROOM_ID, [attachment], async () => {}),
    ).rejects.toThrow(/no longer available[\s\S]*select the files again/u);
    await service.sweep();
    expect(readdirSync(path.join(hostData, "web", "desktop-group-uploads"))).toEqual([]);
  });

  it("post routing replaces client paths with room-issued references", async () => {
    const hostData = mkdtempSync(path.join(tmpdir(), "codexhost-host-attachment-post-"));
    const service = new GroupAttachmentsHost({
      store: fakeStore([makeRoom(ROOM_ID, 0)], []),
      webDataDirectory: path.join(hostData, "web"),
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });
    const uploaded = await upload(service, ROOM_ID, Buffer.from("post"), "post.txt");
    let posted: GroupAttachment[] | undefined;
    const groups = {
      post: async (params: { attachments?: GroupAttachment[] }) => {
        posted = params.attachments;
        return {
          room: makeRoom(ROOM_ID, 1),
          message: makeMessage(ROOM_ID, params.attachments![0]!),
          awakenedMemberIds: [],
        };
      },
    } as unknown as GroupRoomRpc;
    const request = {
      jsonrpc: "2.0",
      id: "post-1",
      method: GROUPS_POST_MESSAGE_METHOD,
      params: {
        roomId: ROOM_ID,
        content: "with file",
        attachments: [{ ...uploaded, path: path.join(hostData, "forged.txt") }],
      },
    };
    const post = () =>
      handleGroupRoomRequest(request as never, groups, {
        origin: "desktop",
        attachments: () => service,
      });
    const [response, duplicate] = await Promise.all([post(), post()]);
    expect(duplicate).toMatchObject({ error: { code: -32602 } });
    expect("result" in response).toBe(true);
    expect(posted?.[0]?.path).toBe(uploaded.path);
    // The claim resolves to the stored attachment and never persists into the posted message.
    expect(posted?.[0]).not.toHaveProperty("uploadId");
    await expect(service.postWithAttachments(ROOM_ID, [uploaded], async () => {})).rejects.toThrow(
      /no longer available/u,
    );
    const retry = await upload(service, ROOM_ID, Buffer.from("retry"), "retry.txt");
    await expect(
      service.postWithAttachments(ROOM_ID, [retry], async () => {
        throw new Error("before append");
      }),
    ).rejects.toThrow("before append");
    await expect(
      service.postWithAttachments(ROOM_ID, [retry], async (_, onAppended) => {
        onAppended();
        throw new Error("save failed");
      }),
    ).rejects.toThrow("save failed");
    await expect(service.postWithAttachments(ROOM_ID, [retry], async () => {})).rejects.toThrow(
      /no longer available/u,
    );
  });

  it("keeps a real Chinese PDF filename postable and openable while its managed ID stays within 256 characters", async () => {
    const hostData = mkdtempSync(path.join(tmpdir(), "codexhost-host-attachment-cjk-"));
    const messages: GroupMessage[] = [];
    const service = new GroupAttachmentsHost({
      store: fakeStore([makeRoom(ROOM_ID, 0)], messages),
      webDataDirectory: path.join(hostData, "web"),
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });
    const fileName = "项目需求规格说明书最终修改版本设计文档评审稿.pdf";
    const bytes = Buffer.from("%PDF-1.4\nreal filename regression\n");
    const attachment = await upload(service, ROOM_ID, bytes, fileName);
    // The display name survives unchanged; only the stored filename shortens.
    expect(attachment.name).toBe(fileName);
    expect(attachment.attachmentId.length).toBeLessThanOrEqual(256);
    expect(attachment.attachmentId).toMatch(/^web-file:[a-f0-9]{64}\/[^\s]*\.pdf$/u);
    // v0.47.1-era readers reject longer IDs, so the full message must satisfy the public schema;
    // zod strips the claim when the upload result is parsed as history.
    expect(groupMessageSchema.parse(makeMessage(ROOM_ID, attachment))).toBeDefined();
    // Same bytes under different over-long names: the shortened storage names must stay
    // distinct, or the IDs (message React keys and Host opens) collapse into one attachment.
    const stem = fileName.slice(0, -4);
    const twinA = await upload(service, ROOM_ID, bytes, `${stem}A.pdf`);
    const twinB = await upload(service, ROOM_ID, bytes, `${stem}B.pdf`);
    expect(twinA.name).toBe(`${stem}A.pdf`);
    expect(twinB.name).toBe(`${stem}B.pdf`);
    expect(twinA.attachmentId).not.toBe(twinB.attachmentId);
    expect(twinA.path).not.toBe(twinB.path);
    expect(twinA.attachmentId.length).toBeLessThanOrEqual(256);
    expect(twinB.attachmentId.length).toBeLessThanOrEqual(256);
    // ASCII names over the 160-byte storage cap (not just the encoded ID budget) shorten the
    // same way: the digest keeps same-content uploads distinct.
    const asciiStem = "a".repeat(159);
    const asciiA = await upload(service, ROOM_ID, bytes, `${asciiStem}A.pdf`);
    const asciiB = await upload(service, ROOM_ID, bytes, `${asciiStem}B.pdf`);
    expect(asciiA.name).toBe(`${asciiStem}A.pdf`);
    expect(asciiB.name).toBe(`${asciiStem}B.pdf`);
    expect(asciiA.attachmentId).not.toBe(asciiB.attachmentId);
    expect(asciiA.path).not.toBe(asciiB.path);
    expect(asciiA.attachmentId.length).toBeLessThanOrEqual(256);
    expect(asciiB.attachmentId.length).toBeLessThanOrEqual(256);
    // A 160-byte device name needs one more byte for the Windows-safe prefix.
    const deviceStem = "CON." + "a".repeat(151);
    const deviceA = await upload(service, ROOM_ID, bytes, `${deviceStem}A.txt`);
    const deviceB = await upload(service, ROOM_ID, bytes, `${deviceStem}B.txt`);
    expect(deviceA.attachmentId).not.toBe(deviceB.attachmentId);
    expect(deviceA.path).not.toBe(deviceB.path);
    // Both twins must coexist on one message: zod strips their claims when parsing as history.
    expect(
      groupMessageSchema.parse({
        ...makeMessage(ROOM_ID, twinA),
        attachments: [twinA, twinB],
      }),
    ).toBeDefined();

    let posted: GroupAttachment | undefined;
    const groups = {
      post: async (params: { attachments?: GroupAttachment[] }) => {
        posted = params.attachments?.[0];
        const message = makeMessage(ROOM_ID, posted!);
        messages.push(message);
        return {
          room: makeRoom(ROOM_ID, 1),
          message,
          awakenedMemberIds: [],
        };
      },
    } as unknown as GroupRoomRpc;
    const postResponse = await handleGroupRoomRequest(
      {
        jsonrpc: "2.0",
        id: "post-cjk",
        method: GROUPS_POST_MESSAGE_METHOD,
        params: { roomId: ROOM_ID, content: "", attachments: [attachment] },
      } as never,
      groups,
      { origin: "desktop", attachments: () => service },
    );
    expect("result" in postResponse).toBe(true);
    expect(posted?.attachmentId).toBe(attachment.attachmentId);
    expect(posted?.name).toBe(fileName);
    // The resolved claim never persists into the posted history entry.
    expect(posted).not.toHaveProperty("uploadId");

    const opened = await handleGroupRoomRequest(
      {
        jsonrpc: "2.0",
        id: "open-cjk",
        method: GROUPS_ATTACHMENT_OPEN_METHOD,
        params: {
          roomId: ROOM_ID,
          messageId: MESSAGE_ID,
          seq: 1,
          attachmentId: posted!.attachmentId,
        },
      } as never,
      groups,
      { origin: "desktop", attachments: () => service },
    );
    expect("result" in opened).toBe(true);
    const openedValue = (opened as { result: { handleId: string; bytes: number } }).result;
    expect(openedValue.bytes).toBe(bytes.length);
    const read = await service.read({ handleId: openedValue.handleId, offset: 0, length: 1024 });
    expect(Buffer.from(read.data, "base64").equals(bytes)).toBe(true);

    // Web surfaces open the same stored object through the shared managed layout.
    const webOpened = await new WebFileStore(path.join(hostData, "web")).openByAttachmentId(
      posted!.attachmentId,
    );
    expect(webOpened).toBeDefined();
    try {
      expect((await webOpened?.handle.readFile())?.equals(bytes)).toBe(true);
    } finally {
      await webOpened?.handle.close();
    }
  });

  it("requires a Host claim for Desktop posts while preserving Web path attachments", async () => {
    const hostData = mkdtempSync(path.join(tmpdir(), "codexhost-host-attachment-web-legacy-"));
    const service = new GroupAttachmentsHost({
      store: fakeStore([makeRoom(ROOM_ID, 0)], []),
      webDataDirectory: path.join(hostData, "web"),
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });
    const legacy: GroupAttachment = {
      kind: "file",
      attachmentId: "web-file:" + "c".repeat(64) + "/legacy.txt",
      name: "legacy.txt",
      path: "/legacy/legacy.txt",
      bytes: 1,
    };
    const request = {
      jsonrpc: "2.0",
      id: "legacy-post",
      method: GROUPS_POST_MESSAGE_METHOD,
      params: { roomId: ROOM_ID, content: "", attachments: [legacy] },
    };
    expect(groupPostBoundaryViolation("desktop", request as never)).toMatchObject({
      code: -32602,
      message: DESKTOP_GROUP_ATTACHMENT_CLAIM_REQUIRED_MESSAGE,
    });
    expect(groupPostBoundaryViolation("client", request as never)).toBeUndefined();
    expect(groupPostBoundaryViolation("console", request as never)).toBeUndefined();
    expect(
      groupPostBoundaryViolation("desktop", {
        ...request,
        params: { ...request.params, attachments: [{ ...legacy, uploadId: "claim-1" }] },
      } as never),
    ).toBeUndefined();
    expect(
      groupPostBoundaryViolation("desktop", {
        ...request,
        params: { roomId: ROOM_ID, content: "no attachments" },
      } as never),
    ).toBeUndefined();
    expect(DESKTOP_GROUP_ATTACHMENT_CLAIM_REQUIRED_MESSAGE).toContain("select the file again");
    const claimedRequest = {
      ...request,
      params: { ...request.params, attachments: [{ ...legacy, uploadId: "claim-1" }] },
    };
    expect(groupPostBoundaryViolation("desktop", claimedRequest as never)).toBeUndefined();
    expect(groupPostBoundaryViolation("client", claimedRequest as never)).toMatchObject({
      code: -32602,
      message: GROUP_ATTACHMENT_CLAIM_DESKTOP_ONLY_MESSAGE,
    });
    expect(GROUP_ATTACHMENT_CLAIM_DESKTOP_ONLY_MESSAGE).toContain("Codex Desktop");

    let posted: GroupAttachment | undefined;
    const groups = {
      post: async (params: { attachments?: GroupAttachment[] }) => {
        posted = params.attachments?.[0];
        return {
          room: makeRoom(ROOM_ID, 1),
          message: makeMessage(ROOM_ID, posted!),
          awakenedMemberIds: [],
        };
      },
    } as unknown as GroupRoomRpc;
    // The dispatcher enforces the same boundary on its single local parse: a Desktop legacy
    // post without claims and a non-Desktop post carrying claims both fail before posting.
    expect(
      await handleGroupRoomRequest(request as never, groups, { origin: "desktop" }),
    ).toMatchObject({
      error: { code: -32602, message: DESKTOP_GROUP_ATTACHMENT_CLAIM_REQUIRED_MESSAGE },
    });
    expect(
      await handleGroupRoomRequest(claimedRequest as never, groups, { origin: "client" }),
    ).toMatchObject({
      error: { code: -32602, message: GROUP_ATTACHMENT_CLAIM_DESKTOP_ONLY_MESSAGE },
    });
    // A non-Desktop origin with no attachments factory: the plain Web post path.
    const response = await handleGroupRoomRequest(request as never, groups, {
      origin: "client",
    });
    expect("result" in response).toBe(true);
    expect(posted?.attachmentId).toBe(legacy.attachmentId);
    expect(posted?.path).toBe(legacy.path);
  });

  it("serves attachment RPCs through the group request dispatcher", async () => {
    const hostData = mkdtempSync(path.join(tmpdir(), "codexhost-host-attachment-rpc-"));
    const messages: GroupMessage[] = [];
    const service = new GroupAttachmentsHost({
      store: fakeStore([makeRoom(ROOM_ID, 1)], messages),
      webDataDirectory: path.join(hostData, "web"),
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });
    const stored = await upload(service, ROOM_ID, PNG, "pixel.png", "image/png");
    await service.postWithAttachments(ROOM_ID, [stored], async ([image]) =>
      messages.push(makeMessage(ROOM_ID, image!)),
    );
    const groups = {} as GroupRoomRpc;
    const opened = await handleGroupRoomRequest(
      {
        jsonrpc: "2.0",
        id: "open-1",
        method: GROUPS_ATTACHMENT_OPEN_METHOD,
        params: {
          roomId: ROOM_ID,
          messageId: MESSAGE_ID,
          seq: 1,
          attachmentId: stored.attachmentId,
        },
      } as never,
      groups,
      desktopBoundary(service),
    );
    expect("result" in opened).toBe(true);
    const openedValue = (opened as { result: { handleId: string } }).result;
    const read = await handleGroupRoomRequest(
      {
        jsonrpc: "2.0",
        id: "read-1",
        method: GROUPS_ATTACHMENT_READ_METHOD,
        params: { handleId: openedValue.handleId, offset: 0, length: 8 },
      } as never,
      groups,
      desktopBoundary(service),
    );
    expect("result" in read).toBe(true);
    const closed = await handleGroupRoomRequest(
      {
        jsonrpc: "2.0",
        id: "close-1",
        method: GROUPS_ATTACHMENT_CLOSE_METHOD,
        params: { handleId: openedValue.handleId },
      } as never,
      groups,
      desktopBoundary(service),
    );
    expect(closed).toMatchObject({ result: {} });
  });

  it("rejects remote group rooms before creating an upload task", async () => {
    const hostData = mkdtempSync(path.join(tmpdir(), "codexhost-host-attachment-remote-"));
    const service = new GroupAttachmentsHost({
      store: fakeStore([], []),
      webDataDirectory: path.join(hostData, "web"),
      sweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await service.dispose();
      rmSync(hostData, { recursive: true, force: true });
    });
    const remoteRoomId = "remote:" + "a".repeat(16);
    await expect(service.begin({ roomId: remoteRoomId, name: "remote.txt" })).rejects.toThrow(
      /Remote Group Chat attachments are not supported/u,
    );
    expect(existsSync(path.join(hostData, "web", "desktop-group-uploads"))).toBe(false);
    await expect(
      service.open({
        roomId: remoteRoomId,
        messageId: MESSAGE_ID,
        attachmentId: "web-file:" + "b".repeat(64) + "/remote.txt",
      }),
    ).rejects.toThrow(/Remote Group Chat attachments are not supported/u);
  });

  it("creates Desktop attachment storage only for Desktop transfers and keeps Web legacy posts working", async () => {
    const fixture = createFixture();
    cleanups.push(() => stopFixture(fixture));
    await fixture.ready;
    const webData = path.join(fixture.mappingStoreDirectory, "web");
    expect(existsSync(webData)).toBe(false);

    const denied = await fixture.host.handleClientRequest(GROUPS_ATTACHMENT_BEGIN_METHOD, {
      roomId: ROOM_ID,
      name: "blocked.txt",
    });
    expect(denied).toMatchObject({ error: { code: -32601 } });
    expect(existsSync(webData)).toBe(false);

    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      title: "Web legacy room",
      defaultCwd: "/synthetic",
      members: [],
    });
    if ("error" in created) throw new Error(created.error.message);
    const { room } = groupsCreateResultSchema.parse(created.result);
    // `satisfies` keeps the precise literal type (no optional-undefined members) so the
    // fixture stays assignable to the JSON-RPC `writeRequest` payload.
    const legacy = {
      kind: "file",
      attachmentId: "web-file:" + "c".repeat(64) + "/legacy.txt",
      name: "legacy.txt",
      path: "/legacy/legacy.txt",
      bytes: 1,
    } satisfies GroupAttachment;
    const posted = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: "legacy attachment",
      attachments: [legacy],
    });
    if ("error" in posted) throw new Error(posted.error.message);
    expect(groupsPostMessageResultSchema.parse(posted.result).message.attachments?.[0]).toEqual(
      legacy,
    );
    expect(existsSync(webData)).toBe(false);

    const claimed = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: "claimed attachment",
      attachments: [{ ...legacy, uploadId: "claim-1" }],
    });
    expect(claimed).toMatchObject({
      error: { code: -32602, message: GROUP_ATTACHMENT_CLAIM_DESKTOP_ONLY_MESSAGE },
    });
    expect(existsSync(webData)).toBe(false);

    writeRequest(fixture.desktopInput, {
      id: 71,
      method: GROUPS_POST_MESSAGE_METHOD,
      params: {
        roomId: room.roomId,
        content: "claimless Desktop post",
        attachments: [legacy],
      },
    });
    const rejected = await fixture.collector.waitFor((message) => requestId(message, 71));
    expect(rejected).toMatchObject({
      error: { code: -32602, message: DESKTOP_GROUP_ATTACHMENT_CLAIM_REQUIRED_MESSAGE },
    });
    expect(existsSync(webData)).toBe(false);

    writeRequest(fixture.desktopInput, {
      id: 72,
      method: GROUPS_POST_MESSAGE_METHOD,
      params: { roomId: room.roomId, content: "ordinary Desktop post" },
    });
    const ordinary = await fixture.collector.waitFor((message) => requestId(message, 72));
    expect(ordinary).not.toHaveProperty("error");
    expect(existsSync(webData)).toBe(false);

    writeRequest(fixture.desktopInput, {
      id: 73,
      method: GROUPS_ATTACHMENT_BEGIN_METHOD,
      params: { roomId: room.roomId, name: "owner.txt" },
    });
    const begun = await fixture.collector.waitFor((message) => requestId(message, 73));
    expect(begun).toMatchObject({ result: { chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES } });
    expect(existsSync(path.join(webData, "desktop-group-uploads"))).toBe(true);
  });

  it("forwards Desktop attachment transfers and claimed posts to the shared owner", async () => {
    const forwarded: Array<{ readonly method: string; readonly params: JsonObject }> = [];
    const peer: SharedThreadPeer = {
      request: async (method, params) => {
        forwarded.push({ method, params });
        if (method === GROUPS_ATTACHMENT_BEGIN_METHOD)
          return { result: { uploadId: "upload-1", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES } };
        if (method === GROUPS_POST_MESSAGE_METHOD) return { result: { forwardedToOwner: true } };
        return { error: { code: -32601, message: "Method not found" } };
      },
      respond: async () => {},
      subscribe: () => () => {},
      closed: new Promise<void>(() => {}),
      close: () => {},
    };
    const fixture = createFixture({
      sharedThreads: new SharedThreadBridge({
        connect: async () => peer,
        delegateCreates: true,
        diagnose: () => {},
      }),
    });
    cleanups.push(() => stopFixture(fixture));
    await fixture.ready;
    const legacy = {
      kind: "file",
      attachmentId: "web-file:" + "d".repeat(64) + "/legacy.txt",
      name: "legacy.txt",
      path: "/legacy/legacy.txt",
      bytes: 1,
    } satisfies GroupAttachment;

    writeRequest(fixture.desktopInput, {
      id: 80,
      method: GROUPS_ATTACHMENT_BEGIN_METHOD,
      params: { roomId: ROOM_ID, name: "forwarded.txt" },
    });
    const begun = await fixture.collector.waitFor((message) => requestId(message, 80));
    expect(begun).toMatchObject({
      result: { uploadId: "upload-1", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES },
    });
    expect(
      forwarded.filter((entry) => entry.method === GROUPS_ATTACHMENT_BEGIN_METHOD),
    ).toHaveLength(1);

    writeRequest(fixture.desktopInput, {
      id: 81,
      method: GROUPS_POST_MESSAGE_METHOD,
      params: {
        roomId: ROOM_ID,
        content: "claimed",
        attachments: [{ ...legacy, uploadId: "claim-1" }],
      },
    });
    const posted = await fixture.collector.waitFor((message) => requestId(message, 81));
    expect(posted).not.toHaveProperty("error");
    expect(
      forwarded.find((entry) => entry.method === GROUPS_POST_MESSAGE_METHOD)?.params,
    ).toMatchObject({ attachments: [{ uploadId: "claim-1" }] });

    const forwardedBeforeReject = forwarded.length;
    writeRequest(fixture.desktopInput, {
      id: 82,
      method: GROUPS_POST_MESSAGE_METHOD,
      params: { roomId: ROOM_ID, content: "claimless", attachments: [legacy] },
    });
    const rejected = await fixture.collector.waitFor((message) => requestId(message, 82));
    expect(rejected).toMatchObject({
      error: { code: -32602, message: DESKTOP_GROUP_ATTACHMENT_CLAIM_REQUIRED_MESSAGE },
    });
    expect(forwarded).toHaveLength(forwardedBeforeReject);

    const clientDenied = await fixture.host.handleClientRequest(GROUPS_ATTACHMENT_BEGIN_METHOD, {
      roomId: ROOM_ID,
      name: "web.txt",
    });
    expect(clientDenied).toMatchObject({ error: { code: -32601 } });
    expect(forwarded).toHaveLength(forwardedBeforeReject);
    expect(existsSync(path.join(fixture.mappingStoreDirectory, "web"))).toBe(false);
  });
});
