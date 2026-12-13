// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseAnnotatedMessage,
  type GroupAttachment,
  type GroupMessage,
  type GroupRoom,
  type VoiceTranscribeResult,
} from "@codexhost/shared-contracts";
import { voiceApi } from "../src/client/api.ts";
import { groupVoiceKey, VoiceInput } from "../src/client/voice-input.ts";
import {
  refreshCachedVoiceStatus,
  resetCachedVoiceStatusForTest,
} from "../src/client/VoiceInput.tsx";
import {
  GROUP_COMPOSER_DRAFTS_STORAGE_KEY,
  GROUP_DRAFT_PERSIST_DEBOUNCE_MS,
  GroupComposerDraftStore,
  parseStoredMentionDraft,
} from "../src/client/groups/composer-drafts.ts";
import {
  GroupComposer,
  type GroupComposerSendPayload,
} from "../src/client/groups/GroupComposer.tsx";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import { GroupStore } from "../src/client/groups/store.ts";
import { en as groupsEn } from "../src/client/groups/locales.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function createTranslator() {
  const dict = groupsEn as unknown as Record<string, string>;
  return ((key: string, params?: Record<string, string>) => {
    let text = dict[key] ?? key;
    if (params) {
      for (const [paramKey, paramValue] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, paramValue);
      }
    }
    return text;
  }) as unknown as Parameters<typeof GroupComposer>[0]["t"];
}

function setInputValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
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

describe("GroupComposer draft retention across switches, unmount/remount, and send outcomes", () => {
  let blobCounter = 0;
  let container: HTMLDivElement;
  let root: Root;
  let revokeObjectURLSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    blobCounter = 0;
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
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
    vi.spyOn(URL, "createObjectURL").mockImplementation(
      () => `blob:composer-preview-${String(++blobCounter)}`,
    );
    revokeObjectURLSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.replaceChildren();
  });

  it("preserves text, image/file attachments, and reply bar across A -> B -> A and full unmount -> remount", async () => {
    const roomA = makeRoom("room-a", "Alpha");
    const roomB = makeRoom("room-b", "Beta");
    const replyMsg = makeMessage("room-a", 4);
    const t = createTranslator();
    const uploadAttachment = vi.fn(async (_roomId: string, file: File) =>
      makeUploadedAttachment(
        file.name,
        file.type.startsWith("image/") ? "image" : "file",
        file.name,
      ),
    );
    const draftStore = new GroupComposerDraftStore({ persist: true, uploadAttachment });
    const sentPayloads: GroupComposerSendPayload[] = [];
    const onSend = vi.fn(async (payload: GroupComposerSendPayload) => {
      sentPayloads.push(payload);
    });

    const renderComposer = async (
      room: GroupRoom | null,
      replyFocusRequest: Parameters<typeof GroupComposer>[0]["replyFocusRequest"] = null,
    ) => {
      await act(async () => {
        root.render(
          room === null
            ? null
            : createElement(GroupComposer, {
                key: room.roomId,
                room,
                draftStore,
                replyFocusRequest,
                onClearReply: () => draftStore.setReplyTarget(room.roomId, null),
                onSend,
                onChangePolicy: async () => {},
                t,
              }),
        );
      });
    };

    // 1. Enter text, attach image + file, and set reply target in Group A.
    draftStore.setReplyTarget("room-a", replyMsg);
    await renderComposer(roomA, { roomId: "room-a", message: replyMsg, seq: 1 });

    const textareaA = container.querySelector("textarea")!;
    expect(textareaA.value).toBe("@Alice ");
    await act(async () => {
      setInputValue(textareaA, "@Alice please review files");
    });

    const imageFile = new File(["png"], "shot.png", { type: "image/png" });
    const textFile = new File(["txt"], "spec.md", { type: "text/markdown" });
    await act(async () => {
      draftStore.enqueueFiles("room-a", [imageFile, textFile]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('img[alt="shot.png"]')?.getAttribute("src")).toBe(
      "blob:composer-preview-1",
    );
    expect(container.textContent).toContain("spec.md");
    expect(container.textContent).toContain("#4");

    // 2. Switch Group A -> Group B and type a separate draft in Group B.
    await renderComposer(roomB);
    expect(revokeObjectURLSpy).not.toHaveBeenCalled();
    const textareaB = container.querySelector("textarea")!;
    expect(textareaB.value).toBe("");
    expect(container.querySelector('img[alt="shot.png"]')).toBeNull();
    await act(async () => {
      setInputValue(textareaB, "Different draft in B");
    });

    // 3. Switch Group B -> Group A: A's text, attachments, and reply bar are restored without duplicating @Alice.
    await renderComposer(roomA);
    expect(revokeObjectURLSpy).not.toHaveBeenCalled();
    expect(container.querySelector("textarea")!.value).toBe("@Alice please review files");
    expect(container.querySelector('img[alt="shot.png"]')?.getAttribute("src")).toBe(
      "blob:composer-preview-1",
    );
    expect(container.textContent).toContain("spec.md");
    expect(container.textContent).toContain("#4");

    // 4. Switch Group A -> Ordinary session (complete unmount) -> Group A (remount).
    await renderComposer(null);
    expect(revokeObjectURLSpy).not.toHaveBeenCalled();
    await renderComposer(roomA);
    expect(container.querySelector("textarea")!.value).toBe("@Alice please review files");
    expect(container.querySelector('img[alt="shot.png"]')?.getAttribute("src")).toBe(
      "blob:composer-preview-1",
    );
    expect(container.textContent).toContain("spec.md");
    expect(container.textContent).toContain("#4");

    // 5. Send succeeds: clears draft, revokes preview URL, and never resurrects on switch back.
    const sendBtn = container.querySelector<HTMLButtonElement>(
      '[data-group-composer-action="send"]',
    )!;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
    });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toMatchObject({
      roomId: "room-a",
      content: "[@Alice](group-member://m-alice) please review files",
      replyToSeq: 4,
    });
    expect(sentPayloads[0]!.attachments).toHaveLength(2);
    expect(revokeObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:composer-preview-1");
    expect(container.querySelector("textarea")!.value).toBe("");
    expect(draftStore.hasRoomEntry("room-a")).toBe(false);

    // Switching away and back to Group A stays empty while Group B keeps its draft.
    await renderComposer(roomB);
    expect(container.querySelector("textarea")!.value).toBe("Different draft in B");
    await renderComposer(roomA);
    expect(container.querySelector("textarea")!.value).toBe("");
    expect(container.querySelector('img[alt="shot.png"]')).toBeNull();

    draftStore.dispose();
  });

  it("retains draft and attachments on send failure and clears after in-flight send succeeds while switched away", async () => {
    const roomA = makeRoom("room-a");
    const roomB = makeRoom("room-b");
    const t = createTranslator();
    const draftStore = new GroupComposerDraftStore({
      persist: true,
      uploadAttachment: async (_roomId, file) =>
        makeUploadedAttachment("img-fail", "image", file.name),
    });

    let sendDeferred: Deferred<void> | null = null;
    let shouldFail = true;
    const onSend = vi.fn(async () => {
      if (shouldFail) throw new Error("network down");
      sendDeferred = deferred<void>();
      return sendDeferred.promise;
    });

    const renderComposer = async (room: GroupRoom) => {
      await act(async () => {
        root.render(
          createElement(GroupComposer, {
            key: room.roomId,
            room,
            draftStore,
            onClearReply: () => draftStore.setReplyTarget(room.roomId, null),
            onSend,
            onChangePolicy: async () => {},
            t,
          }),
        );
      });
    };

    await renderComposer(roomA);
    await act(async () => {
      setInputValue(container.querySelector("textarea")!, "Must not lose this");
      draftStore.enqueueFiles("room-a", [new File(["png"], "keep.png", { type: "image/png" })]);
      await Promise.resolve();
      await Promise.resolve();
    });

    // First send fails -> draft, attachment, and preview URL stay intact.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-group-composer-action="send"]')!.click();
      await Promise.resolve();
    });

    expect(container.querySelector("textarea")!.value).toBe("Must not lose this");
    expect(container.querySelector('img[alt="keep.png"]')?.getAttribute("src")).toBe(
      "blob:composer-preview-1",
    );
    expect(container.textContent).toContain("network down");
    expect(revokeObjectURLSpy).not.toHaveBeenCalled();

    // Retry send and switch to Group B before it resolves.
    shouldFail = false;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-group-composer-action="send"]')!.click();
    });
    await renderComposer(roomB);
    await act(async () => {
      setInputValue(container.querySelector("textarea")!, "Safe in B");
    });

    // In-flight send for Room A settles while user is on Room B.
    await act(async () => {
      sendDeferred!.resolve();
      await Promise.resolve();
    });

    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:composer-preview-1");
    expect(draftStore.hasRoomEntry("room-a")).toBe(false);
    expect(container.querySelector("textarea")!.value).toBe("Safe in B");

    await renderComposer(roomA);
    expect(container.querySelector("textarea")!.value).toBe("");
    expect(container.querySelector('img[alt="keep.png"]')).toBeNull();

    draftStore.dispose();
  });

  it("retains per-room annotations across room switches, restores them on send failure, and composes/clears on send success", async () => {
    const roomA = makeRoom("room-a", "Alpha");
    const roomB = makeRoom("room-b", "Beta");
    const t = createTranslator();
    const draftStore = new GroupComposerDraftStore({ persist: false });
    let shouldFail = true;
    const sentPayloads: GroupComposerSendPayload[] = [];
    const onSend = vi.fn(async (payload: GroupComposerSendPayload) => {
      if (shouldFail) throw new Error("send rejected");
      sentPayloads.push(payload);
    });

    const renderComposer = async (room: GroupRoom) => {
      await act(async () => {
        root.render(
          createElement(GroupComposer, {
            key: room.roomId,
            room,
            draftStore,
            onClearReply: () => draftStore.setReplyTarget(room.roomId, null),
            onSend,
            onChangePolicy: async () => {},
            t,
          }),
        );
      });
    };

    await renderComposer(roomA);
    await act(async () => {
      draftStore.addAnnotation("room-a", {
        text: "Selected agent sentence",
        annotation: "Clarify edge case",
        from: "Alice",
        seq: 5,
        anchor: { answerKey: "group-msg:5", start: 0, end: 23 },
      });
      setInputValue(container.querySelector("textarea")!, "@Alice check this");
    });

    expect(container.querySelector("[data-composer-annotations]")).not.toBeNull();
    expect(container.textContent).toContain("Alice · #5");
    expect(container.textContent).toContain("Clarify edge case");

    // Switching to Group B hides Group A's tray and switching back restores it.
    await renderComposer(roomB);
    expect(container.querySelector("[data-composer-annotations]")).toBeNull();
    await renderComposer(roomA);
    expect(container.querySelector("[data-composer-annotations]")).not.toBeNull();
    expect(container.textContent).toContain("Alice · #5");

    // Failed send preserves annotations and text.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-group-composer-action="send"]')!.click();
      await Promise.resolve();
    });
    expect(draftStore.getSnapshot("room-a").annotations).toHaveLength(1);
    expect(container.querySelector("[data-composer-annotations]")).not.toBeNull();

    // Successful send serializes with <response-annotations> and clears the room draft.
    shouldFail = false;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-group-composer-action="send"]')!.click();
      await Promise.resolve();
    });
    expect(sentPayloads).toHaveLength(1);
    const parsed = parseAnnotatedMessage(sentPayloads[0]!.content);
    expect(parsed.annotations).toEqual([
      {
        text: "Selected agent sentence",
        annotation: "Clarify edge case",
        from: "Alice",
        seq: 5,
      },
    ]);
    expect(parsed.body).toBe("[@Alice](group-member://m-alice) check this");
    expect(draftStore.getSnapshot("room-a").annotations).toEqual([]);
    expect(container.querySelector("[data-composer-annotations]")).toBeNull();

    draftStore.dispose();
  });
});

class FakeVoiceStreamTrack {
  stop = vi.fn();
}

class FakeVoiceStream {
  readonly tracks = [new FakeVoiceStreamTrack()];
  getTracks() {
    return this.tracks;
  }
}

class FakeVoiceMediaRecorder {
  static isTypeSupported = vi.fn(() => true);
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onerror: ((event?: { error?: unknown; message?: string }) => void) | null = null;
  onstop: (() => void) | null = null;

  start(): void {
    this.state = "recording";
  }

  stop(): void {
    if (this.state !== "recording") return;
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["voice-audio"], { type: this.mimeType }) });
    this.onstop?.();
  }
}

function dispatchKeyDown(
  target: HTMLElement,
  init: KeyboardEventInit & { readonly key: string },
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe("GroupComposer voice input Enter and send button alignment", () => {
  const originalNavigator = globalThis.navigator;
  const originalMediaRecorder = globalThis.MediaRecorder;
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    resetCachedVoiceStatusForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    HTMLElement.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(globalThis, "MediaRecorder", {
      configurable: true,
      value: FakeVoiceMediaRecorder,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    resetCachedVoiceStatusForTest();
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator,
    });
    Object.defineProperty(globalThis, "MediaRecorder", {
      configurable: true,
      value: originalMediaRecorder,
    });
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.replaceChildren();
  });

  it.each([
    { label: "local room via Enter", remote: false, trigger: "enter" as const },
    { label: "local room via right send button", remote: false, trigger: "button" as const },
    { label: "remote room via Enter", remote: true, trigger: "enter" as const },
    { label: "remote room via right send button", remote: true, trigger: "button" as const },
  ])(
    "waits for voice transcription and sends combined draft in $label",
    async ({ remote, trigger }) => {
      const permission = deferred<FakeVoiceStream>();
      const getUserMedia = vi.fn(() => permission.promise);
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          platform: "MacIntel",
          mediaDevices: { getUserMedia },
        },
      });
      vi.spyOn(voiceApi, "status").mockResolvedValue({ available: true, audioFormat: "native" });
      await refreshCachedVoiceStatus({ force: true });

      const flight = deferred<VoiceTranscribeResult>();
      const voice = new VoiceInput(() => flight.promise);
      const draftStore = new GroupComposerDraftStore({ persist: false });
      const sentPayloads: GroupComposerSendPayload[] = [];
      const onSend = vi.fn(async (payload: GroupComposerSendPayload) => {
        sentPayloads.push(payload);
      });
      const t = createTranslator();
      const baseRoom: GroupRoom = {
        ...makeRoom(remote ? "room-remote-voice" : "room-local-voice"),
        ...(remote
          ? {
              remote: {
                hostId: "peer-1",
                displayName: "Remote Peer",
                remoteRoomId: "r-voice",
                state: "connected",
              },
            }
          : {}),
      };
      const voiceKey = groupVoiceKey(baseRoom.roomId);

      const renderRoom = async (room: GroupRoom) => {
        await act(async () => {
          root.render(
            createElement(GroupComposer, {
              key: room.roomId,
              room,
              draftStore,
              onClearReply: () => draftStore.setReplyTarget(room.roomId, null),
              onSend,
              onChangePolicy: async () => {},
              voice,
              t,
            }),
          );
        });
      };

      await renderRoom(baseRoom);
      const textarea = container.querySelector("textarea")!;
      await act(async () => {
        setInputValue(textarea, "Prefix: ");
      });

      // Start voice recording -> enters permission phase first.
      const micBtn = container.querySelector<HTMLButtonElement>("[data-group-voice-trigger]")!;
      await act(async () => {
        micBtn.click();
      });
      expect(voice.getSnapshot(voiceKey).phase).toBe("permission");

      // Pressing Enter or clicking the right send button during permission must not send early.
      const sendBtnDuringPermission = container.querySelector<HTMLButtonElement>(
        '[data-group-composer-action="voice-send"]',
      )!;
      expect(sendBtnDuringPermission.disabled).toBe(true);
      let permissionEnterEvent!: KeyboardEvent;
      await act(async () => {
        permissionEnterEvent = dispatchKeyDown(textarea, { key: "Enter" });
        sendBtnDuringPermission.click();
        await Promise.resolve();
      });
      expect(permissionEnterEvent.defaultPrevented).toBe(true);
      expect(sentPayloads).toEqual([]);
      expect(textarea.value).toBe("Prefix: ");

      // Resolve mic permission -> enters recording phase.
      await act(async () => {
        permission.resolve(new FakeVoiceStream());
        await Promise.resolve();
      });
      expect(voice.getSnapshot(voiceKey).phase).toBe("recording");

      // Refresh room with a new members array (simulating group updates while speaking):
      // active recording must stay live instead of unbinding/stopping prematurely.
      await renderRoom({
        ...baseRoom,
        lastSeq: baseRoom.lastSeq + 1,
        members: baseRoom.members.map((member) => ({ ...member, lastDeliveredSeq: 2 })),
      });
      expect(voice.getSnapshot(voiceKey).phase).toBe("recording");

      // Trigger send while recording -> stops recording and waits for transcription without sending early.
      const sendBtnDuringRecording = container.querySelector<HTMLButtonElement>(
        '[data-group-composer-action="voice-send"]',
      )!;
      expect(sendBtnDuringRecording.disabled).toBe(false);
      await act(async () => {
        if (trigger === "enter") {
          const ev = dispatchKeyDown(textarea, { key: "Enter" });
          expect(ev.defaultPrevented).toBe(true);
        } else {
          sendBtnDuringRecording.click();
        }
        await Promise.resolve();
      });
      expect(voice.getSnapshot(voiceKey).phase).toBe("transcribing");
      expect(sentPayloads).toEqual([]);
      expect(textarea.value).toBe("Prefix: ");

      // During transcribing, neither Enter nor Ctrl+Enter nor right send button may send early.
      const sendBtnDuringTranscribing = container.querySelector<HTMLButtonElement>(
        '[data-group-composer-action="voice-send"]',
      )!;
      expect(sendBtnDuringTranscribing.disabled).toBe(true);
      await act(async () => {
        const plainEnter = dispatchKeyDown(textarea, { key: "Enter" });
        const modEnter = dispatchKeyDown(textarea, { key: "Enter", ctrlKey: true });
        expect(plainEnter.defaultPrevented).toBe(true);
        expect(modEnter.defaultPrevented).toBe(true);
        sendBtnDuringTranscribing.click();
        await Promise.resolve();
      });
      expect(sentPayloads).toEqual([]);
      expect(textarea.value).toBe("Prefix: ");

      // Once transcription finishes, existing draft and spoken text are sent together once.
      await act(async () => {
        flight.resolve({ ok: true, text: "spoken tail" });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(sentPayloads).toEqual([
        {
          roomId: baseRoom.roomId,
          content: "Prefix: spoken tail",
          bodyContent: "Prefix: spoken tail",
          draft: { text: "Prefix: spoken tail", spans: [] },
        },
      ]);
      expect(textarea.value).toBe("");
      expect(voice.getSnapshot(voiceKey).phase).toBe("idle");

      voice.dispose();
      draftStore.dispose();
    },
  );

  it("blocks premature Enter during stop-to-transcribing, preserves draft on cancel/failure, and bypasses open @mention popover during voice recording", async () => {
    const getUserMedia = vi.fn(async () => new FakeVoiceStream());
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        platform: "MacIntel",
        mediaDevices: { getUserMedia },
      },
    });
    vi.spyOn(voiceApi, "status").mockResolvedValue({ available: true, audioFormat: "native" });
    await refreshCachedVoiceStatus({ force: true });

    const flights: Array<Deferred<VoiceTranscribeResult>> = [];
    const voice = new VoiceInput(() => {
      const next = deferred<VoiceTranscribeResult>();
      flights.push(next);
      return next.promise;
    });
    const draftStore = new GroupComposerDraftStore({ persist: false });
    const sentPayloads: GroupComposerSendPayload[] = [];
    const onSend = vi.fn(async (payload: GroupComposerSendPayload) => {
      sentPayloads.push(payload);
    });
    const t = createTranslator();
    const room = makeRoom("room-edge");
    const voiceKey = groupVoiceKey(room.roomId);

    await act(async () => {
      root.render(
        createElement(GroupComposer, {
          key: room.roomId,
          room,
          draftStore,
          onClearReply: () => draftStore.setReplyTarget(room.roomId, null),
          onSend,
          onChangePolicy: async () => {},
          voice,
          t,
        }),
      );
    });

    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      setInputValue(textarea, "Keep ");
    });

    // 1. Manual stop -> transcribing: Enter must not send early; resolved text stays in draft.
    await act(async () => {
      await voice.start(voiceKey);
    });
    await act(async () => {
      voice.stop(voiceKey);
    });
    expect(voice.getSnapshot(voiceKey).phase).toBe("transcribing");
    await act(async () => {
      const ev = dispatchKeyDown(textarea, { key: "Enter" });
      expect(ev.defaultPrevented).toBe(true);
      await Promise.resolve();
    });
    expect(sentPayloads).toEqual([]);
    await act(async () => {
      flights[0]!.resolve({ ok: true, text: "draft " });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sentPayloads).toEqual([]);
    expect(textarea.value).toBe("Keep draft ");

    // 2. Enter while recording -> transcription failure preserves draft and never sends.
    await act(async () => {
      await voice.start(voiceKey);
    });
    await act(async () => {
      dispatchKeyDown(textarea, { key: "Enter" });
      await Promise.resolve();
    });
    expect(voice.getSnapshot(voiceKey).phase).toBe("transcribing");
    await act(async () => {
      flights[1]!.resolve({ ok: false, error: { code: "network" } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(voice.getSnapshot(voiceKey).phase).toBe("failed");
    expect(sentPayloads).toEqual([]);
    expect(textarea.value).toBe("Keep draft ");
    await act(async () => {
      voice.discard(voiceKey);
    });

    // 3. Enter while recording -> cancel during transcription preserves draft and never sends.
    await act(async () => {
      await voice.start(voiceKey);
    });
    await act(async () => {
      dispatchKeyDown(textarea, { key: "Enter" });
      await Promise.resolve();
    });
    expect(voice.getSnapshot(voiceKey).phase).toBe("transcribing");
    await act(async () => {
      voice.cancel(voiceKey);
      await Promise.resolve();
    });
    expect(voice.getSnapshot(voiceKey).phase).toBe("idle");
    expect(sentPayloads).toEqual([]);
    expect(textarea.value).toBe("Keep draft ");

    // 4. Open @mention popover while recording: Enter triggers voice send (same as normal composer primaryAction).
    await act(async () => {
      setInputValue(textarea, "@Al");
      textarea.setSelectionRange(3, 3);
    });
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    await act(async () => {
      await voice.start(voiceKey);
    });
    await act(async () => {
      const ev = dispatchKeyDown(textarea, { key: "Enter" });
      expect(ev.defaultPrevented).toBe(true);
      await Promise.resolve();
    });
    expect(voice.getSnapshot(voiceKey).phase).toBe("transcribing");
    expect(sentPayloads).toEqual([]);
    expect(textarea.value).toBe("@Al");
    await act(async () => {
      flights[3]!.resolve({ ok: true, text: " check this" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sentPayloads).toEqual([
      {
        roomId: room.roomId,
        content: "@Al check this",
        bodyContent: "@Al check this",
        draft: { text: "@Al check this", spans: [] },
      },
    ]);
    expect(textarea.value).toBe("");

    voice.dispose();
    draftStore.dispose();
  });
});
