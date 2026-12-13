// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupAttachment, GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import {
  GROUP_COMPOSER_DRAFTS_STORAGE_KEY,
  GROUP_DRAFT_PERSIST_DEBOUNCE_MS,
  GroupComposerDraftStore,
  parseStoredMentionDraft,
} from "../src/client/groups/composer-drafts.ts";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import { GroupStore } from "../src/client/groups/store.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRoom(roomId: string, title = `Room ${roomId}`): GroupRoom {
  return {
    roomId,
    title,
    unmentionedPolicy: "none",
    rosterVersion: 1,
    lastSeq: 2,
    humanEpoch: 1,
    memoryVersion: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    members: [
      {
        memberId: "m-alice",
        threadId: `thread-alice-${roomId}`,
        handle: "alice",
        displayName: "Alice",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
}

function makeMessage(roomId: string, seq: number): GroupMessage {
  return {
    roomId,
    seq,
    messageId: `msg-${roomId}-${String(seq)}`,
    senderType: "agent",
    senderMemberId: "m-alice",
    senderName: "Alice",
    content: "Please check this",
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeUploadedAttachment(id: string, kind: "image" | "file", name: string): GroupAttachment {
  return {
    kind,
    attachmentId: kind === "image" ? `web-image:${id}` : `web-file:${id}`,
    name,
    path: `/tmp/${name}`,
    bytes: 128,
    ...(kind === "image" ? { mediaType: "image/png" } : {}),
  };
}

describe("GroupComposerDraftStore", () => {
  let blobCounter = 0;
  let createObjectURLSpy: ReturnType<typeof vi.spyOn>;
  let revokeObjectURLSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    blobCounter = 0;
    localStorage.clear();
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", {
        value: () => "",
        writable: true,
        configurable: true,
      });
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", {
        value: () => {},
        writable: true,
        configurable: true,
      });
    }
    createObjectURLSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:test-preview-${String(++blobCounter)}`);
    revokeObjectURLSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setGroupRpcTransport(undefined);
    localStorage.clear();
    document.body.replaceChildren();
  });

  it("isolates drafts per roomId, finishes background uploads, and prunes empty entries", async () => {
    const uploadA = deferred<GroupAttachment>();
    const uploadB = deferred<GroupAttachment>();
    const uploadAttachment = vi.fn((roomId: string) =>
      roomId === "room-a" ? uploadA.promise : uploadB.promise,
    );
    const store = new GroupComposerDraftStore({ persist: false, uploadAttachment });

    store.updateDraft("room-a", {
      text: "@Alice check diagram",
      spans: [{ start: 0, end: 6, token: "@Alice", label: "Alice", target: "m-alice" }],
    });
    store.setReplyTarget("room-a", makeMessage("room-a", 3));
    const imageFile = new File(["img-bytes"], "diagram.png", { type: "image/png" });
    const docFile = new File(["doc-bytes"], "notes.txt", { type: "text/plain" });

    store.enqueueFiles("room-a", [imageFile]);
    store.updateDraft("room-b", { text: "Draft in B", spans: [] });
    store.enqueueFiles("room-b", [docFile]);

    expect(store.getSnapshot("room-a").draft.text).toBe("@Alice check diagram");
    expect(store.getSnapshot("room-a").attachments[0]).toMatchObject({
      name: "diagram.png",
      isImage: true,
      previewUrl: "blob:test-preview-1",
      status: "uploading",
    });
    expect(store.getSnapshot("room-b").draft.text).toBe("Draft in B");
    expect(store.getSnapshot("room-b").attachments[0]).toMatchObject({
      name: "notes.txt",
      isImage: false,
      status: "uploading",
    });

    // Uploads finish independently even while viewing another room.
    uploadA.resolve(makeUploadedAttachment("img-1", "image", "diagram.png"));
    uploadB.resolve(makeUploadedAttachment("file-1", "file", "notes.txt"));
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getSnapshot("room-a").attachments[0]).toMatchObject({
      status: "ready",
      previewUrl: "blob:test-preview-1",
      uploaded: makeUploadedAttachment("img-1", "image", "diagram.png"),
    });
    expect(store.getSnapshot("room-b").attachments[0]).toMatchObject({
      status: "ready",
      uploaded: makeUploadedAttachment("file-1", "file", "notes.txt"),
    });
    expect(revokeObjectURLSpy).not.toHaveBeenCalled();

    // Removing the attachment revokes only its own preview URL.
    const attId = store.getSnapshot("room-a").attachments[0]!.id;
    store.removeAttachment("room-a", attId);
    expect(revokeObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:test-preview-1");
    expect(store.hasRoomEntry("room-a")).toBe(true); // text + replyTarget still non-empty

    // Clearing text and replyTarget prunes room-a completely while keeping room-b intact.
    store.updateDraft("room-a", { text: "", spans: [] });
    expect(store.hasRoomEntry("room-a")).toBe(true); // replyTarget still present
    store.setReplyTarget("room-a", null);
    expect(store.hasRoomEntry("room-a")).toBe(false);
    expect(store.hasRoomEntry("room-b")).toBe(true);

    store.dispose();
  });

  it("persists non-empty text + mention spans with debounce, flushes on unload/send, and removes empty records", async () => {
    vi.useFakeTimers();
    const store = new GroupComposerDraftStore({ persist: true });

    store.updateDraft("room-a", { text: "h", spans: [] });
    store.updateDraft("room-a", {
      text: "@Alice hello",
      spans: [{ start: 0, end: 6, token: "@Alice", label: "Alice", target: "m-alice" }],
    });
    expect(localStorage.getItem(GROUP_COMPOSER_DRAFTS_STORAGE_KEY)).toBeNull();

    await vi.advanceTimersByTimeAsync(GROUP_DRAFT_PERSIST_DEBOUNCE_MS);
    const saved = JSON.parse(
      localStorage.getItem(GROUP_COMPOSER_DRAFTS_STORAGE_KEY) ?? "{}",
    ) as Record<string, unknown>;
    expect(saved["room-a"]).toEqual({
      text: "@Alice hello",
      spans: [{ start: 0, end: 6, token: "@Alice", label: "Alice", target: "m-alice" }],
    });

    // Unload flushes pending edits immediately.
    store.updateDraft("room-b", { text: "before reload", spans: [] });
    window.dispatchEvent(new Event("pagehide"));
    const afterUnload = JSON.parse(
      localStorage.getItem(GROUP_COMPOSER_DRAFTS_STORAGE_KEY) ?? "{}",
    ) as Record<string, unknown>;
    expect(afterUnload["room-b"]).toEqual({ text: "before reload", spans: [] });

    // A freshly created store hydrates both rooms from localStorage.
    const hydrated = new GroupComposerDraftStore({ persist: true });
    expect(hydrated.getSnapshot("room-a").draft).toEqual({
      text: "@Alice hello",
      spans: [{ start: 0, end: 6, token: "@Alice", label: "Alice", target: "m-alice" }],
    });
    expect(hydrated.getSnapshot("room-b").draft).toEqual({ text: "before reload", spans: [] });

    // Clearing room-a via send success removes only room-a immediately.
    hydrated.finishSendSuccess("room-a");
    const afterSendA = JSON.parse(
      localStorage.getItem(GROUP_COMPOSER_DRAFTS_STORAGE_KEY) ?? "{}",
    ) as Record<string, unknown>;
    expect("room-a" in afterSendA).toBe(false);
    expect(afterSendA["room-b"]).toEqual({ text: "before reload", spans: [] });

    // Emptying room-b removes the localStorage key entirely.
    hydrated.updateDraft("room-b", { text: "", spans: [] });
    hydrated.flushPersistence();
    expect(localStorage.getItem(GROUP_COMPOSER_DRAFTS_STORAGE_KEY)).toBeNull();
    expect(hydrated.hasRoomEntry("room-b")).toBe(false);

    store.dispose();
    hydrated.dispose();
  });

  it("validates stored mention drafts and drops malformed or mismatched spans", () => {
    expect(parseStoredMentionDraft("")).toBeUndefined();
    expect(parseStoredMentionDraft({ text: "", spans: [] })).toBeUndefined();
    expect(
      parseStoredMentionDraft({
        text: "@Alice hi",
        spans: [
          { start: 0, end: 6, token: "@Alice", label: "Alice", target: "m-alice" },
          { start: 2, end: 5, token: "lic", label: "Bad", target: "m-bad" },
          { start: 7, end: 99, token: "oob", label: "OOB", target: "m-oob" },
        ],
      }),
    ).toEqual({
      text: "@Alice hi",
      spans: [{ start: 0, end: 6, token: "@Alice", label: "Alice", target: "m-alice" }],
    });
  });

  it("clears room drafts and revokes preview URLs when GroupStore deletes a room or disposes", async () => {
    const roomA = makeRoom("room-a");
    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/delete") return { deleted: true } as never;
      throw new Error(`Unexpected RPC ${method}`);
    });
    const groupStore = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    groupStore.composerDrafts.updateDraft("room-a", { text: "keep me", spans: [] });
    groupStore.composerDrafts.flushPersistence();
    groupStore.composerDrafts.enqueueFiles("room-a", [
      new File(["bytes"], "snap.png", { type: "image/png" }),
    ]);
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);

    await groupStore.deleteRoom(roomA.roomId);
    expect(groupStore.composerDrafts.hasRoomEntry("room-a")).toBe(false);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:test-preview-1");
    expect(localStorage.getItem(GROUP_COMPOSER_DRAFTS_STORAGE_KEY)).toBeNull();

    groupStore.composerDrafts.enqueueFiles("room-b", [
      new File(["bytes"], "snap2.png", { type: "image/png" }),
    ]);
    groupStore.dispose();
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:test-preview-2");
  });
});
