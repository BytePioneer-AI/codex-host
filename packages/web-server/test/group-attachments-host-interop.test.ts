import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { GroupRoomHost } from "@codexhost/host-runtime";
import {
  GROUP_ATTACHMENT_ID_MAX_LENGTH,
  groupAttachmentSchema,
  groupRoomSchema,
  groupsPostMessageParamsSchema,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { defaultWebDataDirectory } from "../src/data-paths.ts";
import { storeLocalGroupAttachment } from "../src/group-attachments-http.ts";
import { DataDir } from "../src/store.ts";
import { WebFiles } from "../src/web-files.ts";
import { WebImages } from "../src/web-images.ts";
import { PNG } from "./support/image.ts";

const PNG_BYTES = Buffer.from(PNG, "base64");
const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const TIMESTAMP = "2026-12-18T00:00:00.000Z";

function createRoomHost(dataDir: string, workspaceDir: string) {
  const room: GroupRoom = groupRoomSchema.parse({
    roomId: ROOM_ID,
    title: "Interop Room",
    defaultCwd: workspaceDir,
    lastSeq: 0,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    members: [],
  });
  return new GroupRoomHost({
    dataDir,
    store: {
      listGroupRooms: async () => [room],
      listGroupRoomsStrict: async () => [room],
      listGroupRoomIds: async () => [room.roomId],
      getGroupRoom: async (id) => (id === room.roomId ? room : null),
      getGroupRoomStrict: async (id) => (id === room.roomId ? room : null),
      saveGroupRoom: async () => undefined,
      deleteGroupRoom: async () => false,
      appendGroupMessage: async () => undefined,
      readGroupMessages: async () => ({ messages: [], totalSeq: 0 }),
      readFormerGroupSeatThreads: async () => [],
      readGroupMemory: async () => ({ content: "", updatedAt: TIMESTAMP }),
      writeGroupMemory: async () => undefined,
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
}

it("interoperates bidirectionally between host-runtime RPCs and web-server WebImages/WebFiles", async () => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-group-interop-"));
  try {
    const hostDataDir = join(root, "codexhost-data");
    const workspaceDir = join(root, "workspace");
    mkdirSync(hostDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    const webData = new DataDir(defaultWebDataDirectory(hostDataDir));
    const webImages = new WebImages(webData);
    const webFiles = new WebFiles(webData, webImages);
    const host = createRoomHost(hostDataDir, workspaceDir);

    // 1. Host uploads PNG -> WebImages reads the exact same attachmentId & bytes.
    const hostUploadedImage = await host.uploadAttachment({
      roomId: ROOM_ID,
      name: "from-desktop.png",
      mediaType: "image/png",
      dataBase64: PNG,
    });
    assert.equal(hostUploadedImage.attachment.kind, "image");
    const webReadImage = webImages.readBytes(hostUploadedImage.attachment.attachmentId);
    assert.deepEqual(webReadImage.bytes, PNG_BYTES);
    assert.equal(webReadImage.ref.mediaType, "image/png");
    assert.equal(webReadImage.ref.width, hostUploadedImage.attachment.width);
    assert.equal(webReadImage.ref.height, hostUploadedImage.attachment.height);

    // 2. Host uploads ordinary file -> WebFiles.openByAttachmentId reads the exact same bytes.
    const docBytes = Buffer.from("shared specification content\n", "utf8");
    const hostUploadedFile = await host.uploadAttachment({
      roomId: ROOM_ID,
      name: "spec v1.txt",
      mediaType: "text/plain",
      dataBase64: docBytes.toString("base64"),
    });
    assert.equal(hostUploadedFile.attachment.kind, "file");
    const opened = await webFiles.openByAttachmentId(hostUploadedFile.attachment.attachmentId);
    assert.ok(opened, "WebFiles.openByAttachmentId must resolve Host-uploaded files");
    try {
      assert.equal(opened.name, "spec v1.txt");
      assert.equal(opened.bytes, docBytes.byteLength);
      const chunks: Buffer[] = [];
      for await (const chunk of opened.handle.createReadStream({ autoClose: false })) {
        chunks.push(chunk as Buffer);
      }
      assert.deepEqual(Buffer.concat(chunks), docBytes);
    } finally {
      await opened.handle.close();
    }

    // 3. Web uploads PNG via storeLocalGroupAttachment -> Host readAttachmentImage reads it back.
    const webUploaded = await storeLocalGroupAttachment(
      webFiles,
      ROOM_ID,
      (async function* () {
        yield PNG_BYTES;
      })(),
      "from-web.png",
      "image/png",
    );
    assert.equal(webUploaded.kind, "image");
    assert.equal(webUploaded.attachmentId, hostUploadedImage.attachment.attachmentId);

    const hostReadBack = await host.readAttachmentImage({
      roomId: ROOM_ID,
      attachmentId: webUploaded.attachmentId,
    });
    assert.equal(hostReadBack.mediaType, "image/png");
    assert.equal(hostReadBack.dataBase64, PNG);
    assert.equal(hostReadBack.bytes, PNG_BYTES.byteLength);
    assert.equal(hostReadBack.width, webUploaded.width);
    assert.equal(hostReadBack.height, webUploaded.height);

    // 4. Host can also read a Web-uploaded PNG by its stored path (within <dataDir>/web/attachments).
    const hostReadByPath = await host.readAttachmentImage({
      roomId: ROOM_ID,
      path: webUploaded.path,
    });
    assert.equal(hostReadByPath.dataBase64, PNG);

    // 5. Long CJK filenames produce identical <= 256 char attachmentIds on Host and Web and pass message schema.
    const cjkName = `${"中".repeat(21)}.txt`;
    const cjkBytes = Buffer.from("long cjk filename interop\n", "utf8");
    const hostUploadedCjk = await host.uploadAttachment({
      roomId: ROOM_ID,
      name: cjkName,
      mediaType: "text/plain",
      dataBase64: cjkBytes.toString("base64"),
    });
    const webUploadedCjk = await storeLocalGroupAttachment(
      webFiles,
      ROOM_ID,
      (async function* () {
        yield cjkBytes;
      })(),
      cjkName,
    );
    assert.equal(hostUploadedCjk.attachment.attachmentId, webUploadedCjk.attachmentId);
    assert.equal(hostUploadedCjk.attachment.name, webUploadedCjk.name);
    assert.ok(hostUploadedCjk.attachment.attachmentId.length <= GROUP_ATTACHMENT_ID_MAX_LENGTH);
    groupAttachmentSchema.parse(hostUploadedCjk.attachment);
    groupAttachmentSchema.parse(webUploadedCjk);
    groupsPostMessageParamsSchema.parse({
      roomId: ROOM_ID,
      content: "",
      attachments: [hostUploadedCjk.attachment, webUploadedCjk],
    });
    const openedCjk = await webFiles.openByAttachmentId(hostUploadedCjk.attachment.attachmentId);
    assert.ok(openedCjk, "WebFiles.openByAttachmentId must resolve Host-uploaded CJK file");
    await openedCjk.handle.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
