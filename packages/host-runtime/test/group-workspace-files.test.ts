import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GROUP_WORKSPACE_FILES_MAX_ENTRIES,
  GROUP_WORKSPACE_IMAGE_MAX_BYTES,
  GROUP_WORKSPACE_TEXT_MAX_BYTES,
  GROUPS_LIST_WORKSPACE_FILES_METHOD,
  GROUPS_READ_WORKSPACE_FILE_METHOD,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { GroupRoomHost, type GroupRoomStore } from "../src/group-room-host.js";
import { handleGroupRoomRequest, isGroupMethod } from "../src/group-room-requests.js";
import { groupMember, groupRoom } from "./group-chat-fixture.js";

// Valid 1x1 PNG
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const PNG_1X1_BYTES = Buffer.from(PNG_1X1_BASE64, "base64");

function createMemoryRoomStore(initialRooms: readonly GroupRoom[]): GroupRoomStore {
  const rooms = new Map(initialRooms.map((room) => [room.roomId, structuredClone(room)]));
  return {
    listGroupRooms: async () => [...rooms.values()].map((r) => structuredClone(r)),
    listGroupRoomsStrict: async () => [...rooms.values()].map((r) => structuredClone(r)),
    listGroupRoomIds: async () => [...rooms.keys()],
    getGroupRoom: async (roomId) => structuredClone(rooms.get(roomId) ?? null),
    getGroupRoomStrict: async (roomId) => structuredClone(rooms.get(roomId) ?? null),
    saveGroupRoom: async (room) => void rooms.set(room.roomId, structuredClone(room)),
    deleteGroupRoom: async (roomId) => void rooms.delete(roomId),
    appendGroupMessage: async () => undefined,
    readGroupMessages: async () => ({ messages: [], totalSeq: 0 }),
    readFormerGroupSeatThreads: async () => [],
    readGroupMemory: async () => ({ content: "", updatedAt: "2026-01-01T00:00:00.000Z" }),
    writeGroupMemory: async () => undefined,
  };
}

type Reply = { result?: Record<string, unknown>; error?: { code: number; message: string } };

describe("group workspace file listing and preview", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createFixture() {
    // Canonical root so expected paths match the Host's realpath() output on every platform.
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codexhost-group-ws-")));
    tempDirs.push(root);
    const dataDir = path.join(root, "data");
    const workspaceDir = path.join(root, "workspace");
    const memberDir = path.join(root, "member-cwd");
    const outsideDir = path.join(root, "outside");
    for (const dir of [dataDir, workspaceDir, memberDir, outsideDir]) {
      mkdirSync(dir, { recursive: true });
    }
    mkdirSync(path.join(workspaceDir, "docs"));
    writeFileSync(path.join(workspaceDir, "b.txt"), "b");
    writeFileSync(path.join(workspaceDir, "a.md"), "# Title\n");
    writeFileSync(path.join(workspaceDir, "diagram.png"), Buffer.from(PNG_1X1_BASE64, "base64"));
    writeFileSync(path.join(memberDir, "notes.txt"), "from member cwd");
    symlinkSync(outsideDir, path.join(workspaceDir, "escape"));

    const room = groupRoom([groupMember("alice", { cwd: memberDir })], {
      defaultCwd: workspaceDir,
    });
    const host = new GroupRoomHost({
      store: createMemoryRoomStore([room]),
      dataDir,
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
      handleGroupRoomRequest(
        { jsonrpc: "2.0", id: "req-1", method, params },
        host,
      ) as Promise<Reply>;
    return { workspaceDir, memberDir, outsideDir, room, rpc };
  }

  it("registers both workspace methods as Group Room methods", () => {
    expect(isGroupMethod(GROUPS_LIST_WORKSPACE_FILES_METHOD)).toBe(true);
    expect(isGroupMethod(GROUPS_READ_WORKSPACE_FILE_METHOD)).toBe(true);
  });

  it("lists workspace entries sorted by name with type and file size", async () => {
    const { room, rpc } = createFixture();

    const root = await rpc(GROUPS_LIST_WORKSPACE_FILES_METHOD, { roomId: room.roomId });
    expect(root.result).toEqual({
      roomId: room.roomId,
      path: "",
      entries: [
        { name: "a.md", type: "file", size: 8 },
        { name: "b.txt", type: "file", size: 1 },
        { name: "diagram.png", type: "file", size: PNG_1X1_BYTES.byteLength },
        { name: "docs", type: "directory" },
        { name: "escape", type: "directory" },
      ],
    });

    const empty = await rpc(GROUPS_LIST_WORKSPACE_FILES_METHOD, {
      roomId: room.roomId,
      path: "docs",
    });
    expect(empty.result).toMatchObject({ path: "docs", entries: [] });
  });

  it("caps listed entries at the contract limit", async () => {
    const { workspaceDir, room, rpc } = createFixture();
    for (let index = 0; index < GROUP_WORKSPACE_FILES_MAX_ENTRIES + 25; index += 1) {
      writeFileSync(path.join(workspaceDir, "docs", `f${String(index).padStart(4, "0")}.txt`), "x");
    }
    const reply = await rpc(GROUPS_LIST_WORKSPACE_FILES_METHOD, {
      roomId: room.roomId,
      path: "docs",
    });
    expect(reply.result?.entries).toHaveLength(GROUP_WORKSPACE_FILES_MAX_ENTRIES);
  });

  it("rejects traversal, absolute, malformed and missing paths when listing", async () => {
    const { room, rpc } = createFixture();
    for (const badPath of ["../outside", "docs/../../outside", "/etc", "C:\\Windows", "a\u0000b"]) {
      const reply = await rpc(GROUPS_LIST_WORKSPACE_FILES_METHOD, {
        roomId: room.roomId,
        path: badPath,
      });
      expect(reply.error?.code).toBe(-32602);
    }
    for (const missingPath of ["nope", "a.md"]) {
      const reply = await rpc(GROUPS_LIST_WORKSPACE_FILES_METHOD, {
        roomId: room.roomId,
        path: missingPath,
      });
      expect(reply.error?.code).toBe(-32602);
      expect(reply.error?.message).toMatch(/directory/iu);
    }
    const extra = await rpc(GROUPS_LIST_WORKSPACE_FILES_METHOD, {
      roomId: room.roomId,
      unexpected: true,
    });
    expect(extra.error?.code).toBe(-32602);
  });

  it("refuses to list a symlinked directory that escapes the workspace root", async () => {
    const { room, rpc } = createFixture();
    const reply = await rpc(GROUPS_LIST_WORKSPACE_FILES_METHOD, {
      roomId: room.roomId,
      path: "escape",
    });
    expect(reply.error).toMatchObject({
      code: -32000,
      message: "Path is outside the Group Chat workspace.",
    });
  });

  it("reads text files by workspace-relative and absolute path and marks Markdown", async () => {
    const { workspaceDir, room, rpc } = createFixture();

    const markdown = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
      roomId: room.roomId,
      path: "a.md",
    });
    expect(markdown.result).toMatchObject({
      roomId: room.roomId,
      absolutePath: path.join(workspaceDir, "a.md"),
      kind: "text",
      size: 8,
      mimeType: "text/markdown",
      text: "# Title\n",
    });

    const plain = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
      roomId: room.roomId,
      path: path.join(workspaceDir, "b.txt"),
    });
    expect(plain.result).toMatchObject({ kind: "text", mimeType: "text/plain", text: "b" });
    expect("dataBase64" in (plain.result ?? {})).toBe(false);

    // Files below a local member's own cwd stay readable, like the existing open/reveal RPC.
    const memberFile = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
      roomId: room.roomId,
      path: path.join(path.join(workspaceDir, ".."), "member-cwd", "notes.txt"),
    });
    expect(memberFile.result).toMatchObject({ kind: "text", text: "from member cwd" });
  });

  it("returns PNG bytes as base64 with the sniffed MIME type", async () => {
    const { workspaceDir, room, rpc } = createFixture();
    const reply = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
      roomId: room.roomId,
      path: "diagram.png",
    });
    expect(reply.result).toMatchObject({
      absolutePath: path.join(workspaceDir, "diagram.png"),
      kind: "image",
      size: PNG_1X1_BYTES.byteLength,
      mimeType: "image/png",
      dataBase64: PNG_1X1_BASE64,
    });
    expect("text" in (reply.result ?? {})).toBe(false);
  });

  it("reports NUL bytes, invalid UTF-8 and corrupt images as binary without content", async () => {
    const { workspaceDir, room, rpc } = createFixture();
    writeFileSync(path.join(workspaceDir, "nul.txt"), "a\u0000b");
    writeFileSync(path.join(workspaceDir, "latin.txt"), Buffer.from([0x66, 0xfc, 0x72]));
    writeFileSync(
      path.join(workspaceDir, "corrupt.png"),
      Buffer.concat([Buffer.from(PNG_1X1_BASE64, "base64").subarray(0, 20), Buffer.alloc(48)]),
    );
    for (const name of ["nul.txt", "latin.txt", "corrupt.png"]) {
      const reply = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
        roomId: room.roomId,
        path: name,
      });
      expect(reply.result).toMatchObject({ kind: "binary" });
      expect("text" in (reply.result ?? {})).toBe(false);
      expect("dataBase64" in (reply.result ?? {})).toBe(false);
    }
  });

  it("reports oversized text and image files as too-large without content", async () => {
    const { workspaceDir, room, rpc } = createFixture();
    writeFileSync(path.join(workspaceDir, "big.txt"), "");
    truncateSync(path.join(workspaceDir, "big.txt"), GROUP_WORKSPACE_TEXT_MAX_BYTES + 1);
    writeFileSync(path.join(workspaceDir, "big.png"), "");
    truncateSync(path.join(workspaceDir, "big.png"), GROUP_WORKSPACE_IMAGE_MAX_BYTES + 1);
    for (const name of ["big.txt", "big.png"]) {
      const reply = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
        roomId: room.roomId,
        path: name,
      });
      expect(reply.result).toMatchObject({
        kind: "too-large",
        size:
          name === "big.txt"
            ? GROUP_WORKSPACE_TEXT_MAX_BYTES + 1
            : GROUP_WORKSPACE_IMAGE_MAX_BYTES + 1,
      });
      expect("text" in (reply.result ?? {})).toBe(false);
      expect("dataBase64" in (reply.result ?? {})).toBe(false);
    }
  });

  it("rejects directories, missing files and paths outside the allowed room directories", async () => {
    const { outsideDir, room, rpc } = createFixture();
    writeFileSync(path.join(outsideDir, "secret.txt"), "secret");
    const directory = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
      roomId: room.roomId,
      path: "docs",
    });
    expect(directory.error?.code).toBe(-32602);

    const missing = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
      roomId: room.roomId,
      path: "missing.txt",
    });
    expect(missing.error?.code).toBe(-32602);

    for (const escapePath of ["escape/secret.txt"]) {
      const reply = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
        roomId: room.roomId,
        path: escapePath,
      });
      expect(reply.error).toMatchObject({
        code: -32000,
        message: "Path is outside the allowed Group Room directories.",
      });
    }
    // Lexical traversal is refused before any filesystem access.
    const traversal = await rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, {
      roomId: room.roomId,
      path: "../outside/secret.txt",
    });
    expect(traversal.result).toBeUndefined();
    expect(traversal.error?.code).toBe(-32602);
  });
});
