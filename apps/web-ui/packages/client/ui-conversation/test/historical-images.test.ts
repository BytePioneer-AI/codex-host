import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import type { AttachmentId, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type {
  BeginSubmissionInput,
  ISessions,
  SessionBinding,
  SessionFace,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionRequestId } from "@deepseek-ai/dsh-api-session-controller/types";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ComposerBlocks } from "../src/client/contract/composer-blocks.ts";
import type { SessionInputResolver } from "../src/client/contract/input.ts";
import {
  PERSISTENT_THUMBNAIL_STORE_NAME,
  PersistentThumbnailStore,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { HistoricalImageCache } from "../src/client/conversation/historical-images.ts";
import { ConversationController } from "../src/client/service.ts";

function makeRef(
  attachmentId: string,
  overrides: Partial<Omit<ImageAttachmentRef, "attachmentId">> = {},
): ImageAttachmentRef {
  return {
    attachmentId: attachmentId as AttachmentId,
    mediaType: "image/webp",
    bytes: 1024,
    width: 800,
    height: 600,
    ...overrides,
  };
}

function createHarness(options?: {
  maxEntries?: number;
  maxBytes?: number;
  maxDecodedBytes?: number;
}) {
  const disposers: Array<() => void> = [];
  const ctx = {
    effect(fn: () => (() => void) | void) {
      const cleanup = fn();
      if (typeof cleanup === "function") disposers.push(cleanup);
      return () => cleanup?.();
    },
  } as unknown as Context;

  const bindings = new Map<string, SessionBinding>();
  const sessions = {
    binding: (sessionId: SessionId) => bindings.get(sessionId),
  } as unknown as ISessions;

  let nextBlobId = 0;
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;

  URL.createObjectURL = vi.fn(() => {
    const url = `blob:test-${++nextBlobId}`;
    createdUrls.push(url);
    return url;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    revokedUrls.push(url);
  });

  const cache = new HistoricalImageCache(ctx, sessions, options);

  function mountSession(
    sessionId: string,
    readAttachment = vi.fn(async (attachmentId: AttachmentId) => ({
      ok: true as const,
      value: {
        attachment: makeRef(attachmentId, { bytes: 1024 }),
        data: new Uint8Array(1024),
      },
    })),
  ) {
    const binding = {
      sessionId: sessionId as SessionId,
      session: { readAttachment },
    } as unknown as SessionBinding;
    bindings.set(sessionId, binding);
    return { binding, readAttachment };
  }

  function evictSession(sessionId: string) {
    bindings.delete(sessionId);
  }

  function dispose() {
    while (disposers.length > 0) disposers.pop()?.();
  }

  function restoreUrls() {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }

  return {
    cache,
    mountSession,
    evictSession,
    dispose,
    restoreUrls,
    createdUrls,
    revokedUrls,
  };
}

describe("HistoricalImageCache", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("retains loaded images across background session eviction and re-open without re-fetching", async () => {
    const harness = createHarness();
    cleanups.push(() => {
      harness.dispose();
      harness.restoreUrls();
    });

    const first = harness.mountSession("sess-a");
    const ref = makeRef("web-image:aaaa.webp");

    const url1 = await harness.cache.resolve("sess-a" as SessionId, ref);
    expect(url1).toBe("blob:test-1");
    expect(first.readAttachment).toHaveBeenCalledTimes(1);

    // Simulate #1247 background session eviction and later re-open with a new SessionBinding.
    harness.evictSession("sess-a");
    expect(harness.revokedUrls).toEqual([]);

    const reopened = harness.mountSession("sess-a");
    expect(harness.cache.peek("sess-a" as SessionId, ref)).toBe(url1);
    const url2 = await harness.cache.resolve("sess-a" as SessionId, ref);
    expect(url2).toBe(url1);
    expect(reopened.readAttachment).not.toHaveBeenCalled();

    harness.dispose();
    expect(harness.revokedUrls).toEqual([url1]);
  });

  it("keeps an evicted image alive for every lease waiting on the same load", async () => {
    const harness = createHarness({ maxEntries: 1 });
    cleanups.push(() => {
      harness.dispose();
      harness.restoreUrls();
    });
    const session = "sess-preview" as SessionId;
    const { readAttachment } = harness.mountSession(session);
    const a = makeRef("web-image:a.webp");
    const b = makeRef("web-image:b.webp");

    const [first, shared, next] = await Promise.all([
      harness.cache.acquireLease(session, a),
      harness.cache.acquireLease(session, a),
      harness.cache.acquireLease(session, b),
    ]);
    expect(readAttachment).toHaveBeenCalledTimes(2);
    expect(shared.url).toBe(first.url);
    expect(harness.cache.peek(session, a)).toBeUndefined();
    expect(harness.cache.peek(session, b)).toBe(next.url);
    expect(harness.revokedUrls).toEqual([]);
    first.release();
    expect(harness.revokedUrls).toEqual([]);
    shared.release();
    expect(harness.revokedUrls).toEqual([first.url]);
    next.release();
    harness.dispose();
    expect(harness.revokedUrls).toEqual([first.url, next.url]);
  });

  it("enforces maxEntries and maxBytes LRU budgets and revokes evicted blob URLs", async () => {
    const harness = createHarness({ maxEntries: 2, maxBytes: 2500 });
    cleanups.push(() => {
      harness.dispose();
      harness.restoreUrls();
    });

    const session = harness.mountSession(
      "sess-lru",
      vi.fn(async (attachmentId: AttachmentId) => ({
        ok: true as const,
        value: {
          attachment: makeRef(attachmentId, { bytes: 1000 }),
          data: new Uint8Array(1000),
        },
      })),
    );

    const ref1 = makeRef("img-1", { bytes: 1000 });
    const ref2 = makeRef("img-2", { bytes: 1000 });
    const ref3 = makeRef("img-3", { bytes: 1000 });

    const u1 = await harness.cache.resolve("sess-lru" as SessionId, ref1);
    const u2 = await harness.cache.resolve("sess-lru" as SessionId, ref2);
    // Touch img-1 so img-2 becomes the LRU victim.
    expect(harness.cache.peek("sess-lru" as SessionId, ref1)).toBe(u1);

    const u3 = await harness.cache.resolve("sess-lru" as SessionId, ref3);
    expect(harness.revokedUrls).toEqual([u2]);
    expect(harness.cache.peek("sess-lru" as SessionId, ref1)).toBe(u1);
    expect(harness.cache.peek("sess-lru" as SessionId, ref2)).toBeUndefined();
    expect(harness.cache.peek("sess-lru" as SessionId, ref3)).toBe(u3);

    // Inserting a 2000-byte entry exceeds maxBytes (2500) with existing 1000+1000, evicting both older entries.
    const bigSession = harness.mountSession(
      "sess-big",
      vi.fn(async (attachmentId: AttachmentId) => ({
        ok: true as const,
        value: {
          attachment: makeRef(attachmentId, { bytes: 2000 }),
          data: new Uint8Array(2000),
        },
      })),
    );
    const bigRef = makeRef("img-big", { bytes: 2000 });
    const uBig = await harness.cache.resolve("sess-big" as SessionId, bigRef);

    expect(bigSession.readAttachment).toHaveBeenCalledTimes(1);
    expect(harness.revokedUrls).toEqual([u2, u1, u3]);
    expect(harness.cache.peek("sess-big" as SessionId, bigRef)).toBe(uBig);
    expect(session.readAttachment).toHaveBeenCalledTimes(3);
  });

  it("reuses locally uploaded blobs for exact attachmentId and remote peer placeholders without RPC", async () => {
    const harness = createHarness();
    cleanups.push(() => {
      harness.dispose();
      harness.restoreUrls();
    });

    const localSession = harness.mountSession("sess-local");
    const peerSession = harness.mountSession("sess-peer");
    const otherSession = harness.mountSession("sess-other");

    const leaf = `${"a".repeat(64)}.webp`;
    const uploadedId = `web-image:${leaf}`;
    const blob = new Blob([new Uint8Array(2048)], { type: "image/webp" });

    // 1. Local session exact attachmentId hit.
    expect(
      harness.cache.cacheUploaded("sess-local" as SessionId, {
        attachmentId: uploadedId,
        blob,
        name: "screen.webp",
        bytes: 2048,
      }),
    ).toBe(true);

    const localRef = makeRef(uploadedId, { name: "screen.webp", bytes: 2048 });
    const localUrl = harness.cache.peek("sess-local" as SessionId, localRef);
    expect(localUrl).toBe("blob:test-1");
    expect(await harness.cache.resolve("sess-local" as SessionId, localRef)).toBe(localUrl);
    expect(localSession.readAttachment).not.toHaveBeenCalled();

    // Session isolation: another session must not hit sess-local's uploaded entry.
    expect(harness.cache.peek("sess-other" as SessionId, localRef)).toBeUndefined();
    expect(otherSession.readAttachment).not.toHaveBeenCalled();

    // 2. Remote peer placeholder with leaf filename (bytes: 0, peer-image id).
    expect(
      harness.cache.cacheUploaded("sess-peer" as SessionId, {
        attachmentId: uploadedId,
        blob,
        name: "screen.webp",
        bytes: 2048,
      }),
    ).toBe(true);

    const peerLeafRef = makeRef("peer-image:hash-1", {
      name: leaf,
      mediaType: "image/png",
      bytes: 0,
      width: 64,
      height: 64,
    });
    const peerUrl1 = harness.cache.peek("sess-peer" as SessionId, peerLeafRef);
    expect(peerUrl1).toBe("blob:test-2");
    expect(await harness.cache.resolve("sess-peer" as SessionId, peerLeafRef)).toBe(peerUrl1);
    expect(peerSession.readAttachment).not.toHaveBeenCalled();

    // 3. Remote peer placeholder with user filename (bytes: 0) consumes pending-name fallback
    //    so a second upload with the same filename matches the second blob, not the first.
    const blob2 = new Blob([new Uint8Array(1500)], { type: "image/webp" });
    harness.cache.cacheUploaded("sess-peer" as SessionId, {
      attachmentId: `web-image:${"b".repeat(64)}.webp`,
      blob: blob2,
      name: "screen.webp",
      bytes: 1500,
    });
    const peerNameRef = makeRef("peer-image:hash-2", {
      name: "screen.webp",
      mediaType: "image/png",
      bytes: 0,
      width: 64,
      height: 64,
    });
    const peerUrl2 = await harness.cache.resolve("sess-peer" as SessionId, peerNameRef);
    expect(peerUrl2).toBe("blob:test-3");
    // Earlier aliased peer-image:hash-1 still resolves to the first blob.
    expect(harness.cache.peek("sess-peer" as SessionId, peerLeafRef)).toBe(peerUrl1);
    expect(peerSession.readAttachment).not.toHaveBeenCalled();
  });

  it("avoids guessing on ambiguous same-name peer uploads and binds cleanly via aliasUploaded or seed", async () => {
    const harness = createHarness();
    cleanups.push(() => {
      harness.dispose();
      harness.restoreUrls();
    });

    const session = harness.mountSession("sess-ambig");
    const uploadA = `web-image:${"c".repeat(64)}.webp`;
    const uploadB = `web-image:${"d".repeat(64)}.webp`;

    harness.cache.cacheUploaded("sess-ambig" as SessionId, {
      attachmentId: uploadA,
      blob: new Blob([new Uint8Array(500)], { type: "image/webp" }),
      name: "image.webp",
      bytes: 500,
    });
    harness.cache.cacheUploaded("sess-ambig" as SessionId, {
      attachmentId: uploadB,
      blob: new Blob([new Uint8Array(600)], { type: "image/webp" }),
      name: "image.webp",
      bytes: 600,
    });

    const peerRefA = makeRef("peer-image:a", { name: "image.webp", bytes: 0 });
    const peerRefB = makeRef("peer-image:b", { name: "image.webp", bytes: 0 });

    // Two unconsumed uploads share "image.webp": name-only fallback stays silent instead of guessing.
    expect(harness.cache.peek("sess-ambig" as SessionId, peerRefA)).toBeUndefined();

    // Positional aliasUploaded binds each peer ref to its exact uploaded Blob URL.
    expect(harness.cache.aliasUploaded("sess-ambig" as SessionId, uploadA, peerRefA)).toBe(true);
    expect(harness.cache.aliasUploaded("sess-ambig" as SessionId, uploadB, peerRefB)).toBe(true);
    expect(await harness.cache.resolve("sess-ambig" as SessionId, peerRefA)).toBe("blob:test-1");
    expect(await harness.cache.resolve("sess-ambig" as SessionId, peerRefB)).toBe("blob:test-2");

    // seed() adopts a local preview URL directly without calling readAttachment.
    const seededRef = makeRef("peer-image:seeded", { bytes: 400 });
    expect(harness.cache.seed("sess-ambig" as SessionId, seededRef, "blob:preview-99", 400)).toBe(
      true,
    );
    expect(await harness.cache.resolve("sess-ambig" as SessionId, seededRef)).toBe(
      "blob:preview-99",
    );
    expect(session.readAttachment).not.toHaveBeenCalled();

    // Discarding a pending draft clears its pending-name entry so a later upload is unambiguous.
    const uploadDiscarded = `web-image:${"e".repeat(64)}.webp`;
    const uploadKept = `web-image:${"f".repeat(64)}.webp`;
    harness.cache.cacheUploaded("sess-ambig" as SessionId, {
      attachmentId: uploadDiscarded,
      blob: new Blob([new Uint8Array(500)], { type: "image/webp" }),
      name: "retry.webp",
      bytes: 500,
    });
    harness.cache.clearPendingUploaded("sess-ambig" as SessionId, uploadDiscarded);
    harness.cache.cacheUploaded("sess-ambig" as SessionId, {
      attachmentId: uploadKept,
      blob: new Blob([new Uint8Array(700)], { type: "image/webp" }),
      name: "retry.webp",
      bytes: 700,
    });
    const retryRef = makeRef("peer-image:retry", { name: "retry.webp", bytes: 0 });
    expect(harness.cache.peek("sess-ambig" as SessionId, retryRef)).toBe("blob:test-4");
  });

  it("aliases remote peer uploaded image on observation before retirement frame so first durable render never re-downloads", async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let nextBlobId = 0;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:peer-test-${++nextBlobId}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    const ctx = new Context();
    const sessionId = "sess-remote-peer" as SessionId;
    const uploadedAttachmentId = `web-image:${"a".repeat(64)}.webp` as AttachmentId;
    const peerRef: ImageAttachmentRef = {
      attachmentId: `peer-image:${"b".repeat(64)}` as AttachmentId,
      name: "image-1.webp",
      mediaType: "image/png",
      bytes: 0,
      width: 64,
      height: 64,
    };

    const readAttachment = vi.fn(async () => ({
      ok: true as const,
      value: { attachment: peerRef, data: new Uint8Array(1024) },
    }));
    const bindings = new Map<SessionId, SessionBinding>();
    const sessions = {
      binding: (id: SessionId) => bindings.get(id),
      retain: () => ({ release: vi.fn() }),
    } as unknown as ISessions;
    const cache = new HistoricalImageCache(ctx, sessions);
    const seedImageUrl = vi.fn(
      (id: SessionId, attachment: ImageAttachmentRef, url: string, bytes?: number) =>
        cache.seed(id, attachment, url, bytes),
    );
    const aliasUploadedImage = vi.fn(
      (id: SessionId, uploadedId: string, target: ImageAttachmentRef) =>
        cache.aliasUploaded(id, uploadedId, target),
    );
    const uiConversation = {
      cacheUploadedImage: (
        id: SessionId,
        uploaded: Parameters<HistoricalImageCache["cacheUploaded"]>[1],
      ) => cache.cacheUploaded(id, uploaded),
      aliasUploadedImage,
      clearPendingUploadedImage: (id: SessionId, uploadedId: string) => {
        cache.clearPendingUploaded(id, uploadedId);
      },
      seedImageUrl,
    };
    const upload = vi.fn(async () => ({
      ok: true as const,
      value: {
        receiptId: "receipt-peer-1",
        file: {
          attachmentId: uploadedAttachmentId,
          name: "large-2600x1600.webp",
          bytes: 1_500_000,
        },
      },
    }));

    ctx.provide("sessions", sessions);
    ctx.provide("uiConversation", uiConversation as never);
    ctx.provide("fileUpload", { upload } as never);
    ctx.provide("locale", { bind: () => (key: string) => key } as never);

    const controller = new ConversationController(ctx, {
      input: {} as SessionInputResolver,
      blocks: {} as ComposerBlocks,
      maxConcurrentFileUploads: 2,
    });

    let capturedObserved: BeginSubmissionInput["onObserved"];
    let capturedRetire: BeginSubmissionInput["onRetire"];
    const scheduledFrames: Array<() => void> = [];

    const session = {
      sessionId,
      getSnapshot: () => ({ subagent: null }),
      beginSubmission: (input: BeginSubmissionInput) => {
        capturedObserved = input.onObserved;
        capturedRetire = input.onRetire;
        return {
          requestId: "req-peer-1" as SessionRequestId,
          abandon: vi.fn(),
        };
      },
      prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true } })),
      readAttachment,
    } as unknown as SessionFace;

    bindings.set(sessionId, { sessionId, session } as unknown as SessionBinding);

    cleanups.push(() => {
      void ctx.fiber.dispose();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    });

    const imageFile = new File([new Uint8Array(2048)], "large-2600x1600.webp", {
      type: "image/webp",
    });
    const [draft] = controller.createDrafts(sessionId, [imageFile]);
    expect(draft?.kind).toBe("image");
    if (draft === undefined || draft.kind !== "image") throw new Error("expected image draft");

    await vi.waitFor(() => {
      expect(controller.fileUploads.getSnapshot()[draft.id]?.status).toBe("ready");
    });
    // blob:peer-test-1 is the draft previewUrl; blob:peer-test-2 is HistoricalImageCache's uploaded blob URL.
    expect(createdUrls).toEqual(["blob:peer-test-1", "blob:peer-test-2"]);

    const sendPromise = controller.sendSession(session, "inspect image", [draft.id], "queue");
    await vi.waitFor(() => {
      expect(session.prompt).toHaveBeenCalledTimes(1);
    });

    // Durable user/message arrives with renamed remote peer placeholder:
    // onObserved runs synchronously, while onRetire is deferred to the next animation frame.
    capturedObserved?.([peerRef]);
    scheduledFrames.push(() => {
      capturedRetire?.({ reason: "observed", attachments: [peerRef] });
    });

    // BEFORE the retirement frame runs, the durable node's first render must hit the cached
    // blob URL directly with 0 readAttachment RPCs, and the echo's previewUrl must stay live.
    expect(cache.peek(sessionId, peerRef)).toBe("blob:peer-test-2");
    expect(await cache.resolve(sessionId, peerRef)).toBe("blob:peer-test-2");
    expect(readAttachment).not.toHaveBeenCalled();
    expect(revokedUrls).toEqual([]);
    expect(controller.resolveDraftAttachments([draft.id])).toHaveLength(1);

    // Triggering the retirement frame cleans up draft state and revokes only the echo previewUrl,
    // without creating a new ObjectURL or calling seedImageUrl.
    for (const frame of scheduledFrames) frame();
    await expect(sendPromise).resolves.toEqual({ kind: "success" });

    expect(controller.resolveDraftAttachments([draft.id])).toEqual([]);
    expect(controller.fileUploads.getSnapshot()).toEqual({});
    expect(revokedUrls).toEqual(["blob:peer-test-1"]);
    expect(createdUrls).toEqual(["blob:peer-test-1", "blob:peer-test-2"]);
    expect(seedImageUrl).not.toHaveBeenCalled();
    expect(cache.peek(sessionId, peerRef)).toBe("blob:peer-test-2");
    expect(readAttachment).not.toHaveBeenCalled();
  });

  it("keeps previewUrl intact until onRetire when pre-cached uploaded entry is absent", async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let nextBlobId = 0;
    const revokedUrls: string[] = [];
    URL.createObjectURL = vi.fn(() => `blob:fallback-test-${++nextBlobId}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    const ctx = new Context();
    const sessionId = "sess-remote-fallback" as SessionId;
    const uploadedAttachmentId = `web-image:${"c".repeat(64)}.webp` as AttachmentId;
    const peerRef: ImageAttachmentRef = {
      attachmentId: `peer-image:${"d".repeat(64)}` as AttachmentId,
      name: "image-1.webp",
      mediaType: "image/png",
      bytes: 0,
      width: 64,
      height: 64,
    };

    const bindings = new Map<SessionId, SessionBinding>();
    const sessions = {
      binding: (id: SessionId) => bindings.get(id),
      retain: () => ({ release: vi.fn() }),
    } as unknown as ISessions;
    const cache = new HistoricalImageCache(ctx, sessions);
    const seedImageUrl = vi.fn(
      (id: SessionId, attachment: ImageAttachmentRef, url: string, bytes?: number) =>
        cache.seed(id, attachment, url, bytes),
    );
    const uiConversation = {
      // Simulate pre-caching unavailable / evicted before observation.
      cacheUploadedImage: vi.fn(() => false),
      aliasUploadedImage: (id: SessionId, uploadedId: string, target: ImageAttachmentRef) =>
        cache.aliasUploaded(id, uploadedId, target),
      clearPendingUploadedImage: (id: SessionId, uploadedId: string) => {
        cache.clearPendingUploaded(id, uploadedId);
      },
      seedImageUrl,
    };
    const upload = vi.fn(async () => ({
      ok: true as const,
      value: {
        receiptId: "receipt-peer-2",
        file: {
          attachmentId: uploadedAttachmentId,
          name: "large-2600x1600.webp",
          bytes: 1_500_000,
        },
      },
    }));

    ctx.provide("sessions", sessions);
    ctx.provide("uiConversation", uiConversation as never);
    ctx.provide("fileUpload", { upload } as never);
    ctx.provide("locale", { bind: () => (key: string) => key } as never);

    const controller = new ConversationController(ctx, {
      input: {} as SessionInputResolver,
      blocks: {} as ComposerBlocks,
      maxConcurrentFileUploads: 2,
    });

    let capturedObserved: BeginSubmissionInput["onObserved"];
    let capturedRetire: BeginSubmissionInput["onRetire"];

    const session = {
      sessionId,
      getSnapshot: () => ({ subagent: null }),
      beginSubmission: (input: BeginSubmissionInput) => {
        capturedObserved = input.onObserved;
        capturedRetire = input.onRetire;
        return {
          requestId: "req-peer-2" as SessionRequestId,
          abandon: vi.fn(),
        };
      },
      prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true } })),
      readAttachment: vi.fn(),
    } as unknown as SessionFace;

    bindings.set(sessionId, { sessionId, session } as unknown as SessionBinding);

    cleanups.push(() => {
      void ctx.fiber.dispose();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    });

    const imageFile = new File([new Uint8Array(2048)], "large-2600x1600.webp", {
      type: "image/webp",
    });
    const [draft] = controller.createDrafts(sessionId, [imageFile]);
    if (draft === undefined || draft.kind !== "image") throw new Error("expected image draft");

    await vi.waitFor(() => {
      expect(controller.fileUploads.getSnapshot()[draft.id]?.status).toBe("ready");
    });

    const sendPromise = controller.sendSession(session, "fallback image", [draft.id], "queue");
    await vi.waitFor(() => {
      expect(session.prompt).toHaveBeenCalledTimes(1);
    });

    // During observation without a pre-cached entry, previewUrl is neither seeded nor revoked.
    capturedObserved?.([peerRef]);
    expect(seedImageUrl).not.toHaveBeenCalled();
    expect(revokedUrls).toEqual([]);

    // On retirement frame, seedImageUrl safely adopts previewUrl without revoking it.
    capturedRetire?.({ reason: "observed", attachments: [peerRef] });
    await expect(sendPromise).resolves.toEqual({ kind: "success" });
    expect(seedImageUrl).toHaveBeenCalledTimes(1);
    expect(revokedUrls).toEqual([]);
    expect(cache.peek(sessionId, peerRef)).toBe("blob:fallback-test-1");
  });

  it("evicts LRU entries by decoded RGBA pixel budget even when compressed bytes are small", async () => {
    // 3024 x 1964 x 4 = 23,756,544 bytes (~22.7 MiB) decoded RGBA per Retina screenshot,
    // while compressed size is only 200 KiB each.
    const harness = createHarness({
      maxEntries: 20,
      maxBytes: 24 * 1024 * 1024,
      maxDecodedBytes: 50 * 1024 * 1024,
    });
    cleanups.push(() => {
      harness.dispose();
      harness.restoreUrls();
    });

    harness.mountSession(
      "sess-rgba",
      vi.fn(async (attachmentId: AttachmentId) => ({
        ok: true as const,
        value: {
          attachment: makeRef(attachmentId, { bytes: 200_000, width: 3024, height: 1964 }),
          data: new Uint8Array(200_000),
        },
      })),
    );

    const r1 = makeRef("retina-1", { bytes: 200_000, width: 3024, height: 1964 });
    const r2 = makeRef("retina-2", { bytes: 200_000, width: 3024, height: 1964 });
    const r3 = makeRef("retina-3", { bytes: 200_000, width: 3024, height: 1964 });

    const u1 = await harness.cache.resolve("sess-rgba" as SessionId, r1);
    const u2 = await harness.cache.resolve("sess-rgba" as SessionId, r2);
    expect(harness.revokedUrls).toEqual([]);

    // Adding the 3rd screenshot (~71.3 MiB RGBA > 50 MiB budget) evicts retina-1.
    const u3 = await harness.cache.resolve("sess-rgba" as SessionId, r3);
    expect(harness.revokedUrls).toEqual([u1]);
    expect(harness.cache.peek("sess-rgba" as SessionId, r1)).toBeUndefined();
    expect(harness.cache.peek("sess-rgba" as SessionId, r2)).toBe(u2);
    expect(harness.cache.peek("sess-rgba" as SessionId, r3)).toBe(u3);
  });

  it("accounts for unknown-dimension uploads via fallback decoded estimate and uses exact RGBA when dimensions are supplied", () => {
    const harness = createHarness({
      maxEntries: 20,
      maxBytes: 24 * 1024 * 1024,
      maxDecodedBytes: 10_000,
    });
    cleanups.push(() => {
      harness.dispose();
      harness.restoreUrls();
    });
    harness.mountSession("sess-upload-rgba");

    // Unknown dimensions: 1,000 compressed bytes * 8 = 8,000 estimated decoded bytes.
    harness.cache.cacheUploaded("sess-upload-rgba" as SessionId, {
      attachmentId: "web-image:unknown-dim.webp",
      blob: new Blob([new Uint8Array(1000)], { type: "image/webp" }),
      bytes: 1000,
    });
    // Exact dimensions: 50 x 50 x 4 = 10,000 decoded bytes -> pushes total to 18,000 > 10,000, evicting first.
    harness.cache.cacheUploaded("sess-upload-rgba" as SessionId, {
      attachmentId: "web-image:known-dim.webp",
      blob: new Blob([new Uint8Array(100)], { type: "image/webp" }),
      bytes: 100,
      width: 50,
      height: 50,
    });

    expect(harness.revokedUrls).toEqual(["blob:test-1"]);
    expect(
      harness.cache.peek("sess-upload-rgba" as SessionId, makeRef("web-image:unknown-dim.webp")),
    ).toBeUndefined();
    expect(
      harness.cache.peek("sess-upload-rgba" as SessionId, makeRef("web-image:known-dim.webp")),
    ).toBe("blob:test-2");
  });

  it("avoids redundant Uint8Array.from copies when creating Blob URLs from ArrayBuffer-backed data", async () => {
    const harness = createHarness();
    const capturedBlobs: Blob[] = [];
    const originalCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      capturedBlobs.push(blob);
      return originalCreate(blob);
    });
    const fromSpy = vi.spyOn(Uint8Array, "from");
    cleanups.push(() => {
      fromSpy.mockRestore();
      harness.dispose();
      harness.restoreUrls();
    });

    const backing = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const sliced = backing.subarray(2, 5);
    const whole = new Uint8Array([1, 2, 3, 4]);

    harness.mountSession(
      "sess-nocopy",
      vi.fn(async (attachmentId: AttachmentId) => ({
        ok: true as const,
        value: {
          attachment: makeRef(attachmentId, { bytes: attachmentId === "slice" ? 3 : 4 }),
          data: attachmentId === "slice" ? sliced : whole,
        },
      })),
    );

    await harness.cache.resolve("sess-nocopy" as SessionId, makeRef("whole", { bytes: 4 }));
    await harness.cache.resolve("sess-nocopy" as SessionId, makeRef("slice", { bytes: 3 }));

    expect(fromSpy).not.toHaveBeenCalled();
    expect(capturedBlobs).toHaveLength(2);
    expect(new Uint8Array(await capturedBlobs[0]!.arrayBuffer())).toEqual(whole);
    expect(new Uint8Array(await capturedBlobs[1]!.arrayBuffer())).toEqual(
      new Uint8Array([30, 40, 50]),
    );
  });

  it("clears probe Image src and handlers on settle and forwards probed dimensions to cacheUploadedImage", async () => {
    const probes: Array<{
      src: string;
      naturalWidth: number;
      naturalHeight: number;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];
    class FakeImage {
      src = "";
      naturalWidth = 2560;
      naturalHeight = 1440;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        probes.push(this);
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let nextBlobId = 0;
    URL.createObjectURL = vi.fn(() => `blob:probe-${++nextBlobId}`);
    URL.revokeObjectURL = vi.fn();

    const ctx = new Context();
    const sessionId = "sess-probe" as SessionId;
    const cacheUploadedImage = vi.fn(() => true);
    const resolveUploads: Array<() => void> = [];
    const upload = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveUploads.push(() =>
            resolve({
              ok: true as const,
              value: {
                receiptId: "receipt-probe-1",
                file: {
                  attachmentId: `web-image:${"a".repeat(64)}.webp`,
                  name: "shot.webp",
                  bytes: 4096,
                },
              },
            }),
          );
        }),
    );

    ctx.provide("sessions", {
      binding: () => undefined,
      retain: () => ({ release: vi.fn() }),
    } as never);
    ctx.provide("uiConversation", { cacheUploadedImage } as never);
    ctx.provide("fileUpload", { upload } as never);
    ctx.provide("locale", { bind: () => (key: string) => key } as never);

    const controller = new ConversationController(ctx, {
      input: {} as SessionInputResolver,
      blocks: {} as ComposerBlocks,
      maxConcurrentFileUploads: 2,
    });

    cleanups.push(() => {
      void ctx.fiber.dispose();
      vi.unstubAllGlobals();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    });

    const f1 = new File([new Uint8Array(2048)], "shot.webp", { type: "image/webp" });
    const f2 = new File([new Uint8Array(2048)], "broken.webp", { type: "image/webp" });
    const [d1, d2] = controller.createDrafts(sessionId, [f1, f2]);
    expect(probes).toHaveLength(2);
    expect(probes[0]!.src).toBe("blob:probe-1");
    expect(probes[1]!.src).toBe("blob:probe-2");

    // Successful probe sets dimensions, then clears src and handlers.
    probes[0]!.onload?.();
    expect(d1?.kind === "image" ? d1.width : undefined).toBe(2560);
    expect(d1?.kind === "image" ? d1.height : undefined).toBe(1440);
    expect(probes[0]!.src).toBe("");
    expect(probes[0]!.onload).toBeNull();
    expect(probes[0]!.onerror).toBeNull();

    // Failed probe also clears src and handlers.
    probes[1]!.onerror?.();
    expect(d2?.kind === "image" ? d2.width : undefined).toBeUndefined();
    expect(probes[1]!.src).toBe("");
    expect(probes[1]!.onload).toBeNull();
    expect(probes[1]!.onerror).toBeNull();

    // Upload completion forwards probed width & height to cacheUploadedImage.
    await vi.waitFor(() => {
      expect(resolveUploads.length).toBeGreaterThanOrEqual(1);
    });
    resolveUploads[0]!();
    await vi.waitFor(() => {
      expect(cacheUploadedImage).toHaveBeenCalled();
    });
    expect(cacheUploadedImage).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({
        width: 2560,
        height: 1440,
      }),
    );
  });

  it("downsamples large gallery images to resizeWidth, closes ImageBitmap immediately, falls back WebP -> JPEG, charges thumbnail decoded budget, and leases originals on demand", async () => {
    // 2x Retina DPR -> targetWidth = 240 * 2 = 480.
    // Thumbnail for 1920x1080 is 480x270 -> 480 * 270 * 4 = 518,400 decoded bytes (~0.5 MiB),
    // whereas full 1920x1080 would be 8,294,400 bytes (~8.3 MiB).
    const harness = createHarness({
      maxEntries: 10,
      maxBytes: 24 * 1024 * 1024,
      maxDecodedBytes: 1_800_000,
    });
    const createdBlobs: Blob[] = [];
    const baseCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return baseCreate(blob);
    });

    const bitmapCloses: number[] = [];
    const bitmapOptionsLog: Array<ImageBitmapOptions | undefined> = [];
    let webpMode: "ok" | "silent-png" | "throw" = "ok";

    const createImageBitmapMock = vi.fn(
      async (_source: ImageBitmapSource, opts?: ImageBitmapOptions) => {
        bitmapOptionsLog.push(opts);
        const w = opts?.resizeWidth ?? 1920;
        const h = Math.round((1080 * w) / 1920);
        let closed = 0;
        return {
          width: w,
          height: h,
          close: () => {
            closed += 1;
            bitmapCloses.push(closed);
          },
        } as ImageBitmap;
      },
    );

    class MockOffscreenCanvas {
      readonly drawn: Array<{ w: number; h: number }> = [];
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext(kind: string) {
        if (kind !== "2d") return null;
        return {
          drawImage: (_img: unknown, _x: number, _y: number, w: number, h: number) => {
            this.drawn.push({ w, h });
          },
        };
      }
      async convertToBlob(options?: ImageEncodeOptions): Promise<Blob> {
        if (options?.type === "image/webp") {
          if (webpMode === "throw") throw new Error("webp unsupported");
          if (webpMode === "silent-png") {
            return new Blob([new Uint8Array(64)], { type: "image/png" });
          }
          return new Blob([new Uint8Array(120)], { type: "image/webp" });
        }
        if (options?.type === "image/jpeg") {
          return new Blob([new Uint8Array(140)], { type: "image/jpeg" });
        }
        return new Blob([new Uint8Array(200)], { type: "image/png" });
      }
    }

    vi.stubGlobal("devicePixelRatio", 2);
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    vi.stubGlobal("OffscreenCanvas", MockOffscreenCanvas);

    cleanups.push(() => {
      vi.unstubAllGlobals();
      harness.dispose();
      harness.restoreUrls();
    });

    const originalBytes = new Uint8Array(300_000);
    originalBytes[0] = 0x89;
    const session = harness.mountSession(
      "sess-thumb",
      vi.fn(async (attachmentId: AttachmentId) => ({
        ok: true as const,
        value: {
          attachment: makeRef(attachmentId, {
            mediaType: attachmentId === "hd-3" ? "image/jpeg" : "image/png",
            bytes: originalBytes.byteLength,
            width: 1920,
            height: 1080,
          }),
          data: originalBytes,
        },
      })),
    );

    // 1. WebP thumbnail path (1920x1080 -> 480x270)
    const ref1 = makeRef("hd-1", {
      mediaType: "image/png",
      bytes: originalBytes.byteLength,
      width: 1920,
      height: 1080,
    });
    const thumbUrl1 = await harness.cache.resolve("sess-thumb" as SessionId, ref1);
    expect(thumbUrl1).toBe("blob:test-1");
    expect(bitmapOptionsLog[0]).toEqual({ resizeWidth: 480, resizeQuality: "high" });
    expect(bitmapCloses).toEqual([1]);
    expect(createdBlobs[0]?.type).toBe("image/webp");
    expect(createdBlobs[0]?.size).toBe(120);
    expect(harness.cache.peekDimensions("sess-thumb" as SessionId, ref1)).toEqual({
      width: 1920,
      height: 1080,
    });

    // 2. WebKit silent-PNG fallback keeps alpha-capable PNG sources as downsampled PNG (never black JPEG),
    //    while opaque JPEG sources fall back to JPEG when WebP is unavailable.
    //    All 3 thumbnails fit comfortably inside 1.8 MB decoded budget (3 * 518,400 = 1,555,200 <= 1,800,000)!
    webpMode = "silent-png";
    const ref2 = makeRef("hd-2", { mediaType: "image/png", width: 1920, height: 1080 });
    const thumbUrl2 = await harness.cache.resolve("sess-thumb" as SessionId, ref2);
    expect(createdBlobs[1]?.type).toBe("image/png");
    expect(createdBlobs[1]?.size).toBe(64);

    webpMode = "throw";
    const ref3 = makeRef("hd-3", { mediaType: "image/jpeg", width: 1920, height: 1080 });
    const thumbUrl3 = await harness.cache.resolve("sess-thumb" as SessionId, ref3);
    expect(createdBlobs[2]?.type).toBe("image/jpeg");
    expect(harness.revokedUrls).toEqual([]);
    expect(harness.cache.peek("sess-thumb" as SessionId, ref1)).toBe(thumbUrl1);
    expect(harness.cache.peek("sess-thumb" as SessionId, ref2)).toBe(thumbUrl2);
    expect(harness.cache.peek("sess-thumb" as SessionId, ref3)).toBe(thumbUrl3);

    // 3. On-demand original lease for lightbox loads full PNG bytes and revokes ONLY on release().
    expect(session.readAttachment).toHaveBeenCalledTimes(3);
    const lease = await harness.cache.resolveOriginal("sess-thumb" as SessionId, ref1);
    expect(session.readAttachment).toHaveBeenCalledTimes(4);
    expect(lease.url).toBe("blob:test-4");
    expect(createdBlobs[3]?.type).toBe("image/png");
    expect(createdBlobs[3]?.size).toBe(originalBytes.byteLength);
    expect(harness.revokedUrls).toEqual([]);

    lease.release();
    lease.release(); // idempotent
    expect(harness.revokedUrls).toEqual(["blob:test-4"]);
    // Gallery thumbnail stays alive in LRU cache.
    expect(harness.cache.peek("sess-thumb" as SessionId, ref1)).toBe(thumbUrl1);
  });

  it("never upscales small images and gracefully falls back to original bytes when thumbnail conversion fails", async () => {
    const harness = createHarness();
    const createdBlobs: Blob[] = [];
    const baseCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return baseCreate(blob);
    });

    let shouldThrowDecode = false;
    const createImageBitmapMock = vi.fn(
      async (_source: ImageBitmapSource, opts?: ImageBitmapOptions) => {
        if (shouldThrowDecode) throw new Error("corrupt or unsupported bitmap");
        return {
          width: opts?.resizeWidth ?? 320,
          height: 200,
          close: vi.fn(),
        } as unknown as ImageBitmap;
      },
    );
    class BrokenCanvas {
      getContext() {
        return null;
      }
    }

    vi.stubGlobal("devicePixelRatio", 2); // targetWidth = 480
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    vi.stubGlobal("OffscreenCanvas", BrokenCanvas);

    cleanups.push(() => {
      vi.unstubAllGlobals();
      harness.dispose();
      harness.restoreUrls();
    });

    const smallBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const largeBytes = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
    const session = harness.mountSession(
      "sess-fallback",
      vi.fn(async (attachmentId: AttachmentId) => ({
        ok: true as const,
        value: {
          attachment:
            attachmentId === "small-known"
              ? makeRef(attachmentId, {
                  mediaType: "image/png",
                  bytes: smallBytes.byteLength,
                  width: 320,
                  height: 200,
                })
              : attachmentId === "small-unknown"
                ? makeRef(attachmentId, {
                    mediaType: "image/png",
                    bytes: smallBytes.byteLength,
                    width: 0,
                    height: 0,
                  })
                : makeRef(attachmentId, {
                    mediaType: "image/png",
                    bytes: largeBytes.byteLength,
                    width: 1920,
                    height: 1080,
                  }),
          data: attachmentId.startsWith("small") ? smallBytes : largeBytes,
        },
      })),
    );

    // 1. Small image with known 320x200 (<= 480): skips resize completely, keeps original PNG,
    //    and resolveOriginal reuses cached URL without a second RPC or premature revocation.
    const smallKnown = makeRef("small-known", {
      mediaType: "image/png",
      bytes: smallBytes.byteLength,
      width: 320,
      height: 200,
    });
    const smallUrl = await harness.cache.resolve("sess-fallback" as SessionId, smallKnown);
    expect(createImageBitmapMock).not.toHaveBeenCalled();
    expect(createdBlobs[0]?.size).toBe(smallBytes.byteLength);
    expect(session.readAttachment).toHaveBeenCalledTimes(1);

    const smallLease = await harness.cache.resolveOriginal(
      "sess-fallback" as SessionId,
      smallKnown,
    );
    expect(smallLease.url).toBe(smallUrl);
    expect(session.readAttachment).toHaveBeenCalledTimes(1);
    smallLease.release();
    expect(harness.revokedUrls).toEqual([]); // Still held by LRU cache!

    // 2. Small image with unknown metadata dimensions: probes 320x200 without resizeWidth, records dimensions, does NOT upscale.
    const smallUnknown = makeRef("small-unknown", {
      mediaType: "image/png",
      bytes: smallBytes.byteLength,
      width: 0,
      height: 0,
    });
    await harness.cache.resolve("sess-fallback" as SessionId, smallUnknown);
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);
    expect(createImageBitmapMock.mock.calls[0]?.[1]).toBeUndefined();
    expect(harness.cache.peekDimensions("sess-fallback" as SessionId, smallUnknown)).toEqual({
      width: 320,
      height: 200,
    });

    // 3. Large image when OffscreenCanvas / createImageBitmap fails: gracefully falls back to original bytes.
    shouldThrowDecode = true;
    const largeFallback = makeRef("large-broken", {
      mediaType: "image/png",
      bytes: largeBytes.byteLength,
      width: 1920,
      height: 1080,
    });
    const fallbackUrl = await harness.cache.resolve("sess-fallback" as SessionId, largeFallback);
    expect(fallbackUrl).toBe("blob:test-3");
    expect(createdBlobs[2]?.size).toBe(largeBytes.byteLength);
    expect(createdBlobs[2]?.type).toBe("image/png");
  });

  it("applies symmetric minimum cropped height protection for ultra-wide panoramas (> 4:1)", async () => {
    const harness = createHarness();
    const bitmapOptionsLog: Array<ImageBitmapOptions | undefined> = [];
    const drawnSizes: Array<{ width: number; height: number }> = [];

    const createImageBitmapMock = vi.fn(
      async (_source: ImageBitmapSource, opts?: ImageBitmapOptions) => {
        bitmapOptionsLog.push(opts);
        const w = opts?.resizeWidth ?? 4000;
        const h = Math.round((400 * w) / 4000);
        return {
          width: w,
          height: h,
          close: vi.fn(),
        } as unknown as ImageBitmap;
      },
    );
    class CaptureOffscreenCanvas {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext(kind: string) {
        if (kind !== "2d") return null;
        return {
          drawImage: (_img: unknown, _x: number, _y: number, width: number, height: number) => {
            drawnSizes.push({ width, height });
          },
        };
      }
      async convertToBlob(): Promise<Blob> {
        return new Blob([new Uint8Array(96)], { type: "image/webp" });
      }
    }

    vi.stubGlobal("devicePixelRatio", 2); // targetMax = 480 -> minCroppedHeight = 120
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    vi.stubGlobal("OffscreenCanvas", CaptureOffscreenCanvas);

    cleanups.push(() => {
      vi.unstubAllGlobals();
      harness.dispose();
      harness.restoreUrls();
    });

    const panoBytes = new Uint8Array(128_000);
    harness.mountSession(
      "sess-pano",
      vi.fn(async (attachmentId: AttachmentId) => ({
        ok: true as const,
        value: {
          attachment: makeRef(attachmentId, {
            mediaType: "image/png",
            bytes: panoBytes.byteLength,
            width: 4000,
            height: 400,
          }),
          data: panoBytes,
        },
      })),
    );

    const panoRef = makeRef("pano-wide", {
      mediaType: "image/png",
      bytes: panoBytes.byteLength,
      width: 4000,
      height: 400,
    });
    await harness.cache.resolve("sess-pano" as SessionId, panoRef);

    // 4000x400 (10:1) keeps height >= targetMax / 4 (120px) -> 1200x120 instead of blurry 480x48.
    expect(bitmapOptionsLog[0]).toEqual({ resizeWidth: 1200, resizeQuality: "high" });
    expect(drawnSizes).toEqual([{ width: 1200, height: 120 }]);
    expect(harness.cache.peekDimensions("sess-pano" as SessionId, panoRef)).toEqual({
      width: 4000,
      height: 400,
    });
  });

  it("keeps cacheUploaded flicker-free, replaces slot with downsampled thumbnail via bounded queue, preserves aliases/dimensions, and leases originals on demand", async () => {
    const harness = createHarness();
    const createdBlobs: Blob[] = [];
    const baseCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return baseCreate(blob);
    });

    const decodeGate = Promise.withResolvers<void>();
    let bitmapClosed = 0;
    const createImageBitmapMock = vi.fn(
      async (_source: ImageBitmapSource, opts?: ImageBitmapOptions) => {
        await decodeGate.promise;
        const w = opts?.resizeWidth ?? 2400;
        const h = Math.round((1600 * w) / 2400);
        return {
          width: w,
          height: h,
          close: () => {
            bitmapClosed += 1;
          },
        } as ImageBitmap;
      },
    );
    class CaptureCanvas {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext(kind: string) {
        if (kind !== "2d") return null;
        return { drawImage: vi.fn() };
      }
      async convertToBlob(): Promise<Blob> {
        return new Blob([new Uint8Array(88)], { type: "image/webp" });
      }
    }

    vi.stubGlobal("devicePixelRatio", 2); // targetMax = 480
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    vi.stubGlobal("OffscreenCanvas", CaptureCanvas);

    cleanups.push(() => {
      vi.unstubAllGlobals();
      harness.dispose();
      harness.restoreUrls();
    });

    const rawUploadBytes = new Uint8Array(500_000);
    const session = harness.mountSession(
      "sess-upload-ds",
      vi.fn(async (attachmentId: AttachmentId) => ({
        ok: true as const,
        value: {
          attachment: makeRef(attachmentId, {
            mediaType: "image/png",
            bytes: rawUploadBytes.byteLength,
            width: 2400,
            height: 1600,
          }),
          data: rawUploadBytes,
        },
      })),
    );

    const uploadedId = `web-image:${"9".repeat(64)}.png`;
    const uploadedBlob = new Blob([rawUploadBytes], { type: "image/png" });
    expect(
      harness.cache.cacheUploaded("sess-upload-ds" as SessionId, {
        attachmentId: uploadedId,
        blob: uploadedBlob,
        name: "retina.png",
        bytes: rawUploadBytes.byteLength,
        width: 2400,
        height: 1600,
      }),
    ).toBe(true);

    // Alias remote peer placeholder while background downsampling is still in flight.
    const peerRef = makeRef("peer-image:alias-1", {
      name: "retina.png",
      mediaType: "image/png",
      bytes: 0,
    });
    expect(harness.cache.aliasUploaded("sess-upload-ds" as SessionId, uploadedId, peerRef)).toBe(
      true,
    );

    // Immediate 0-flicker URL available before background downsampling finishes.
    const uploadedRef = makeRef(uploadedId, { name: "retina.png" });
    expect(harness.cache.peek("sess-upload-ds" as SessionId, uploadedRef)).toBe("blob:test-1");
    expect(harness.cache.peek("sess-upload-ds" as SessionId, peerRef)).toBe("blob:test-1");

    // Let background downsampling finish: slot swaps in place to downsampled thumbnail while keeping all aliases & original dimensions.
    decodeGate.resolve();
    await vi.waitFor(() => {
      expect(harness.cache.peek("sess-upload-ds" as SessionId, uploadedRef)).toBe("blob:test-2");
    });
    expect(harness.cache.peek("sess-upload-ds" as SessionId, peerRef)).toBe("blob:test-2");
    expect(harness.cache.peekDimensions("sess-upload-ds" as SessionId, peerRef)).toEqual({
      width: 2400,
      height: 1600,
    });
    expect(createdBlobs[1]?.type).toBe("image/webp");
    expect(createdBlobs[1]?.size).toBe(88);
    expect(bitmapClosed).toBe(1);
    expect(session.readAttachment).not.toHaveBeenCalled();

    // After swapping to thumbnail, resolveOriginal fetches the full-resolution original on demand and releases cleanly.
    const lease = await harness.cache.resolveOriginal("sess-upload-ds" as SessionId, uploadedRef);
    expect(session.readAttachment).toHaveBeenCalledTimes(1);
    expect(lease.url).toBe("blob:test-3");
    expect(createdBlobs[2]?.size).toBe(rawUploadBytes.byteLength);
    lease.release();
    expect(harness.revokedUrls).toContain("blob:test-3");
  });

  it("hands off uploaded thumbnail swaps to active leases without blind timers and revokes only after consumer confirmation or release", async () => {
    const harness = createHarness({ maxEntries: 1 });
    const decodeGate = Promise.withResolvers<void>();
    const createImageBitmapMock = vi.fn(
      async (_source: ImageBitmapSource, opts?: ImageBitmapOptions) => {
        await decodeGate.promise;
        const w = opts?.resizeWidth ?? 2400;
        const h = Math.round((1600 * w) / 2400);
        return { width: w, height: h, close: vi.fn() } as unknown as ImageBitmap;
      },
    );
    class MockCanvas {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext(kind: string) {
        return kind === "2d" ? { drawImage: vi.fn() } : null;
      }
      async convertToBlob(): Promise<Blob> {
        return new Blob([new Uint8Array(64)], { type: "image/webp" });
      }
    }

    vi.stubGlobal("devicePixelRatio", 2);
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    vi.stubGlobal("OffscreenCanvas", MockCanvas);
    vi.useFakeTimers();

    cleanups.push(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      harness.dispose();
      harness.restoreUrls();
    });

    const session = harness.mountSession(
      "sess-handoff",
      vi.fn(async (attachmentId: AttachmentId) => ({
        ok: true as const,
        value: {
          attachment: makeRef(attachmentId, { mediaType: "image/png", bytes: 4 }),
          data: new Uint8Array([1, 2, 3, 4]),
        },
      })),
    );
    void session;

    const uploadedId = `web-image:${"a".repeat(64)}.png`;
    const uploadedRef = makeRef(uploadedId, { name: "handoff.png" });
    harness.cache.cacheUploaded("sess-handoff" as SessionId, {
      attachmentId: uploadedId,
      blob: new Blob([new Uint8Array(200_000)], { type: "image/png" }),
      name: "handoff.png",
      bytes: 200_000,
      width: 2400,
      height: 1600,
    });

    // Active consumer leases the uploaded original URL before background downsampling completes.
    const lease = harness.cache.peekLease("sess-handoff" as SessionId, uploadedRef)!;
    expect(lease.url).toBe("blob:test-1");
    const observedSwaps: string[] = [];
    const unsub = lease.subscribeUrlChange((nextUrl) => {
      observedSwaps.push(nextUrl);
    });

    // Complete background downsampling: consumer receives nextUrl, but old URL MUST NOT be revoked yet even after 10s!
    decodeGate.resolve();
    await vi.waitFor(() => {
      expect(observedSwaps).toEqual(["blob:test-2"]);
    });
    expect(lease.url).toBe("blob:test-2");
    vi.advanceTimersByTime(10_000);
    expect(harness.revokedUrls).toEqual([]);

    // Once consumer confirms switch to the new thumbnail URL, old original URL is safely revoked.
    lease.confirmUrlChange();
    expect(harness.revokedUrls).toEqual(["blob:test-1"]);

    // Active lease also protects blob:test-2 from premature LRU revocation when maxEntries=1 overflows.
    const otherRef = makeRef("other-img", { bytes: 4, width: 100, height: 100 });
    await harness.cache.resolve("sess-handoff" as SessionId, otherRef);
    expect(harness.revokedUrls).toEqual(["blob:test-1"]);

    unsub();
    lease.release();
    expect(harness.revokedUrls).toEqual(["blob:test-1", "blob:test-2"]);

    // Unexposed uploaded original is revoked immediately as soon as background downsampling swaps to thumbnail.
    const decodeGate2 = Promise.withResolvers<void>();
    createImageBitmapMock.mockImplementationOnce(async (_source, opts) => {
      await decodeGate2.promise;
      const w = opts?.resizeWidth ?? 2400;
      const h = Math.round((1600 * w) / 2400);
      return { width: w, height: h, close: vi.fn() } as unknown as ImageBitmap;
    });
    const unexposedId = `web-image:${"b".repeat(64)}.png`;
    harness.cache.cacheUploaded("sess-handoff" as SessionId, {
      attachmentId: unexposedId,
      blob: new Blob([new Uint8Array(200_000)], { type: "image/png" }),
      name: "unexposed.png",
      bytes: 200_000,
      width: 2400,
      height: 1600,
    });
    // Note: blob:test-4 is the original upload URL (never peeked or leased).
    decodeGate2.resolve();
    await vi.waitFor(() => {
      expect(harness.revokedUrls).toContain("blob:test-4");
    });
  });

  it("gates historical attachment reads behind the decodeQueue raw byte budget before invoking readAttachment", async () => {
    const { BoundedImageDecodeQueue } = await import("@deepseek-ai/dsh-client-ui-primitives");
    const queue = new BoundedImageDecodeQueue({
      maxConcurrency: 2,
      maxConcurrentDownloads: 2,
      maxQueuedRawBytes: 1_000,
    });
    const harness = createHarness({ decodeQueue: queue });
    cleanups.push(() => {
      harness.dispose();
      harness.restoreUrls();
    });

    const readAttachment = vi.fn(async (attachmentId: AttachmentId) => ({
      ok: true as const,
      value: {
        attachment: makeRef(attachmentId, { mediaType: "image/png", bytes: 400 }),
        data: new Uint8Array(400),
      },
    }));
    harness.mountSession("sess-budget", readAttachment);

    // Exhaust raw byte budget first.
    const blocker = await queue.acquireRawByteBudget(800);
    const pending = harness.cache.resolve(
      "sess-budget" as SessionId,
      makeRef("gated-1", { bytes: 500 }),
    );
    await Promise.resolve();
    expect(readAttachment).not.toHaveBeenCalled();

    // Releasing blocker allows readAttachment to proceed and releases budget once complete.
    blocker.release();
    const url = await pending;
    expect(url).toBe("blob:test-1");
    expect(readAttachment).toHaveBeenCalledTimes(1);
    expect(queue.stats().reservedRawBytes).toBe(0);
    expect(queue.stats().activeDownloads).toBe(0);
  });

  it("keeps exposed-without-lease originals counted against maxBytes until eviction releases them", async () => {
    const harness = createHarness({
      maxEntries: 10,
      maxBytes: 1_200,
      maxDecodedBytes: 10_000_000,
    });
    const decodeGate = Promise.withResolvers<void>();
    const createImageBitmapMock = vi.fn(
      async (_source: ImageBitmapSource, opts?: ImageBitmapOptions) => {
        await decodeGate.promise;
        const w = opts?.resizeWidth ?? 2400;
        const h = Math.round((1600 * w) / 2400);
        return { width: w, height: h, close: vi.fn() } as unknown as ImageBitmap;
      },
    );
    class SmallThumbCanvas {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext(kind: string) {
        return kind === "2d" ? { drawImage: vi.fn() } : null;
      }
      async convertToBlob(): Promise<Blob> {
        return new Blob([new Uint8Array(100)], { type: "image/webp" });
      }
    }
    vi.stubGlobal("devicePixelRatio", 2);
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    vi.stubGlobal("OffscreenCanvas", SmallThumbCanvas);

    cleanups.push(() => {
      vi.unstubAllGlobals();
      harness.dispose();
      harness.restoreUrls();
    });

    harness.mountSession("sess-retired-budget");
    const firstId = `web-image:${"1".repeat(64)}.png`;
    const firstRef = makeRef(firstId, { bytes: 1_000 });
    harness.cache.cacheUploaded("sess-retired-budget" as SessionId, {
      attachmentId: firstId,
      blob: new Blob([new Uint8Array(1_000)], { type: "image/png" }),
      name: "first.png",
      bytes: 1_000,
      width: 2400,
      height: 1600,
    });
    // Non-lease peek marks the original URL (blob:test-1) as exposedWithoutLease.
    expect(harness.cache.peek("sess-retired-budget" as SessionId, firstRef)).toBe("blob:test-1");

    // Background downsampling swaps record.url to thumbnail blob:test-2 (100B),
    // while retaining blob:test-1 (1000B) in retiredExposedUrls -> totalBytes is 1100B.
    decodeGate.resolve();
    await vi.waitFor(() => {
      expect(harness.cache.peek("sess-retired-budget" as SessionId, firstRef)).toBe("blob:test-2");
    });
    expect(harness.revokedUrls).toEqual([]);

    // Adding a 500B image pushes totalBytes to 1600B > 1200B, evicting the first record
    // and releasing both its thumbnail and retired exposed original URL.
    const secondRef = makeRef("second-img", { bytes: 500, width: 100, height: 100 });
    harness.cache.seed("sess-retired-budget" as SessionId, secondRef, "blob:seed-second", 500);
    expect(harness.cache.peek("sess-retired-budget" as SessionId, firstRef)).toBeUndefined();
    expect(harness.revokedUrls).toEqual(["blob:test-2", "blob:test-1"]);
  });

  it("evicts unleased cached images on sustained window hidden while preserving active leases", async () => {
    const fakeWindow = new EventTarget();
    vi.stubGlobal("window", fakeWindow);
    const harness = createHarness();
    cleanups.push(() => {
      vi.unstubAllGlobals();
      harness.dispose();
      harness.restoreUrls();
    });
    harness.mountSession("sess-hidden");
    const leasedRef = makeRef("img-leased", { bytes: 512, width: 100, height: 100 });
    const exposedUnleasedRef = makeRef("img-exposed", { bytes: 512, width: 100, height: 100 });
    const unleasedRef = makeRef("img-unleased", { bytes: 512, width: 100, height: 100 });
    harness.cache.seed("sess-hidden" as SessionId, leasedRef, "blob:leased-1", 512);
    harness.cache.seed("sess-hidden" as SessionId, exposedUnleasedRef, "blob:exposed-1", 512);
    harness.cache.seed("sess-hidden" as SessionId, unleasedRef, "blob:unleased-1", 512);

    const lease = harness.cache.peekLease("sess-hidden" as SessionId, leasedRef);
    expect(lease?.url).toBe("blob:leased-1");
    // Regular unleased consumer (e.g. QueueThumb) reads via peek() without acquiring a lease.
    expect(harness.cache.peek("sess-hidden" as SessionId, exposedUnleasedRef)).toBe(
      "blob:exposed-1",
    );

    fakeWindow.dispatchEvent(new Event("codexhost:window-hidden-sustained"));
    expect(harness.revokedUrls).toEqual(["blob:unleased-1"]);
    expect(harness.cache.peek("sess-hidden" as SessionId, leasedRef)).toBe("blob:leased-1");
    expect(harness.cache.peek("sess-hidden" as SessionId, exposedUnleasedRef)).toBe(
      "blob:exposed-1",
    );
    expect(harness.cache.peek("sess-hidden" as SessionId, unleasedRef)).toBeUndefined();

    lease?.release();
  });

  function createPersistentHarness() {
    const createFakeIdb = () => {
      const databases = new Map<string, Map<string, Map<string, unknown>>>();
      const makeRequest = <T>(exec: () => T): IDBRequest<T> => {
        const req = {
          result: undefined as unknown as T,
          error: null as DOMException | null,
          onsuccess: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
          onerror: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
        } as unknown as IDBRequest<T>;
        queueMicrotask(() => {
          (req as { result: T }).result = exec();
          req.onsuccess?.call(req, new Event("success"));
        });
        return req;
      };
      return {
        open(name: string): IDBOpenDBRequest {
          let stores = databases.get(name);
          const isNew = stores === undefined;
          if (stores === undefined) {
            stores = new Map();
            databases.set(name, stores);
          }
          const dbStores = stores;
          const db = {
            name,
            version: 1,
            objectStoreNames: { contains: (s: string) => dbStores.has(s) } as DOMStringList,
            createObjectStore: (s: string) => {
              if (!dbStores.has(s)) dbStores.set(s, new Map());
              return {} as IDBObjectStore;
            },
            close: () => {},
            onversionchange: null,
            transaction(storeName: string): IDBTransaction {
              const map = dbStores.get(storeName)!;
              const tx = {
                error: null,
                oncomplete: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
                onerror: null,
                onabort: null,
                objectStore: () =>
                  ({
                    get: (key: string) => makeRequest(() => map.get(key)),
                    getAll: () => makeRequest(() => [...map.values()]),
                    put: (value: { key: string }) => {
                      map.set(value.key, value);
                      return makeRequest(() => value.key);
                    },
                    delete: (key: string) => {
                      map.delete(key);
                      return makeRequest(() => undefined);
                    },
                    clear: () => {
                      map.clear();
                      return makeRequest(() => undefined);
                    },
                  }) as unknown as IDBObjectStore,
              } as unknown as IDBTransaction;
              queueMicrotask(() => {
                tx.oncomplete?.call(tx, new Event("complete"));
              });
              return tx;
            },
          } as unknown as IDBDatabase;
          const openReq = {
            result: db,
            error: null,
            onupgradeneeded: null as
              ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null,
            onsuccess: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
            onerror: null,
            onblocked: null,
          } as unknown as IDBOpenDBRequest;
          queueMicrotask(() => {
            if (isNew) {
              openReq.onupgradeneeded?.call(
                openReq,
                new Event("upgradeneeded") as IDBVersionChangeEvent,
              );
            }
            openReq.onsuccess?.call(openReq, new Event("success"));
          });
          return openReq;
        },
      } as unknown as IDBFactory;
    };
    const fakeIdb = createFakeIdb();
    const makeCache = () => {
      const store = new PersistentThumbnailStore({
        indexedDB: fakeIdb,
        maxEntries: 16,
        maxBytes: 1_000_000,
      });
      const disposers: Array<() => void> = [];
      const ctx = {
        effect(fn: () => (() => void) | void) {
          const cleanup = fn();
          if (typeof cleanup === "function") disposers.push(cleanup);
          return () => cleanup?.();
        },
      } as unknown as Context;
      const bindings = new Map<string, SessionBinding>();
      const sessions = { binding: (id: SessionId) => bindings.get(id) } as unknown as ISessions;
      const cache = new HistoricalImageCache(ctx, sessions, {
        persistentStore: store,
        detachGraceMs: 0,
      });
      return {
        cache,
        store,
        mount(sessionId: string, readAttachment: ReturnType<typeof vi.fn>) {
          bindings.set(sessionId, {
            sessionId: sessionId as SessionId,
            session: { readAttachment },
          } as unknown as SessionBinding);
        },
        dispose() {
          while (disposers.length > 0) disposers.pop()?.();
          store.close();
        },
      };
    };
    return { ...makeCache(), refresh: makeCache };
  }

  async function persistPreview(ref: ImageAttachmentRef) {
    const h = createPersistentHarness();
    cleanups.push(h.dispose);
    const sid = "sess-revalidate" as SessionId;
    const preview = {
      attachment: ref,
      data: new Uint8Array([1]),
      etag: '"v1"',
      isPreviewThumbnail: true,
    };
    const read = vi.fn().mockResolvedValueOnce({ ok: true, value: preview });
    h.mount(sid, read);
    (await h.cache.acquireLease(sid, ref)).release();
    await h.cache.flushPersistence();
    expect(h.store.stats().entries).toBe(1);
    h.cache.evictUnleased();
    return { ...h, read, preview, sid };
  }

  it.each([
    ["web-image:immutable.png", "auth/unauthorized", 401],
    ["peer-image:remote", "remote/auth-error", 500],
    ["peer-image:remote", "auth/forbidden", 403],
    ["peer-image:remote", "session/attachment-not-found", 404],
    ["peer-image:remote", "gateway/internal", 410],
    ["peer-image:remote", "gateway/internal", 503],
  ] as const)("never displays persisted %s after %s (HTTP %i)", async (id, code, status) => {
    const ref = makeRef(id);
    const h = await persistPreview(ref);
    const { read, sid } = h;
    read.mockResolvedValueOnce({
      ok: false,
      error: { code, message: "unavailable", details: { status } },
    });

    await expect(h.cache.acquireLease(sid, ref)).rejects.toMatchObject({ code });
    expect(read.mock.calls[1]?.[1]).toMatchObject({ ifNoneMatch: '"v1"' });
    expect(h.cache.peek(sid, ref)).toBeUndefined();
    await h.cache.flushPersistence();
    expect(h.store.stats().entries).toBe(status === 503 ? 1 : 0);
  });

  it.each([200, 304])(
    "limits a no-store %i to consumers already waiting for that response",
    async (status) => {
      const ref = { ...makeRef("peer-image:private"), fingerprint: "stable" };
      const h = await persistPreview(ref);
      const { read, sid, preview } = h;
      read
        .mockResolvedValueOnce({
          ok: true,
          value: {
            ...preview,
            noStore: true,
            notModified: status === 304,
            data: status === 304 ? new Uint8Array(0) : new Uint8Array([2]),
          },
        })
        .mockResolvedValueOnce({
          ok: false,
          error: { code: "remote/auth-error", message: "revoked" },
        });

      const [a, b] = await Promise.all([
        h.cache.acquireLease(sid, ref),
        h.cache.acquireLease(sid, ref),
      ]);
      expect(read.mock.calls[1]?.[1]).toMatchObject({ ifNoneMatch: '"v1"' });
      await h.cache.flushPersistence();
      expect(h.store.stats().entries).toBe(0);
      expect(h.cache.peek(sid, ref)).toBeUndefined();
      expect(a.url).toBe(b.url);
      a.release();
      expect(new Uint8Array(await (await fetch(b.url)).arrayBuffer())).toEqual(
        new Uint8Array([status === 304 ? 1 : 2]),
      );
      b.release();
      await expect(fetch(b.url)).rejects.toThrow();
      await expect(h.cache.acquireLease(sid, ref)).rejects.toMatchObject({
        code: "remote/auth-error",
      });
      expect(read.mock.calls[2]?.[1]?.ifNoneMatch).toBeUndefined();
    },
  );

  it("requests DPR-3 server thumbnails, skips client re-encoding on server thumbnail responses, persists across refresh, and cancels resolveOriginal safely", async () => {
    vi.stubGlobal("devicePixelRatio", 3);
    const createImageBitmapMock = vi.fn();
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);

    let seq = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:hist-idb-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn();

    const h1 = createPersistentHarness();
    const h2 = h1.refresh();
    cleanups.push(() => {
      h1.dispose();
      h2.dispose();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      vi.unstubAllGlobals();
    });

    const receivedOptions: unknown[] = [];
    const deferredOriginal = Promise.withResolvers<{
      ok: true;
      value: { attachment: ImageAttachmentRef; data: Uint8Array };
    }>();
    let originalSignal: AbortSignal | undefined;
    const readAttachment = vi.fn(
      async (
        attachmentId: AttachmentId,
        options?: { signal?: AbortSignal; imagePreview?: string; previewWidth?: number },
      ) => {
        receivedOptions.push(options);
        if (options?.imagePreview === "thumbnail") {
          return {
            ok: true as const,
            value: {
              attachment: {
                ...makeRef(attachmentId, { bytes: 256, width: 333, height: 720 }),
                originalDimensions: { width: 1170, height: 2532 },
              } as ImageAttachmentRef,
              data: new Uint8Array(256),
              etag: '"thumb-att-1"',
              isPreviewThumbnail: true,
            },
          };
        }
        originalSignal = options?.signal;
        return deferredOriginal.promise;
      },
    );

    const sid = "sess-single-dpr3" as SessionId;
    const ref = makeRef("web-image:tall-single.png", {
      bytes: 2_000_000,
      width: 1170,
      height: 2532,
    });
    h1.mount(sid, readAttachment);

    // 1. Inline preview requests imagePreview=thumbnail & previewWidth=768 (240*3=720 -> 768) and skips canvas re-encode.
    const previewLease = await h1.cache.acquireLease(sid, ref);
    await h1.cache.flushPersistence();
    expect(h1.store.stats()).toEqual({ entries: 1, totalBytes: 256, available: true });
    expect(receivedOptions[0]).toMatchObject({
      imagePreview: "thumbnail",
      previewWidth: 768,
    });
    expect(createImageBitmapMock).not.toHaveBeenCalled();
    expect(h1.cache.peekDimensions(sid, ref)).toEqual({ width: 1170, height: 2532 });
    previewLease.release();

    // The immutable identifier still needs a new authorization before reusing bytes.
    const readAfterRefresh = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        value: {
          attachment: ref,
          data: new Uint8Array(0),
          etag: '"thumb-att-1"',
          notModified: true,
        },
      })
      .mockImplementation(readAttachment);
    h2.mount(sid, readAfterRefresh);
    const hydratedLease = await h2.cache.acquireLease(sid, ref);
    expect(readAfterRefresh.mock.calls[0]?.[1]).toMatchObject({
      imagePreview: "thumbnail",
      previewWidth: 768,
      ifNoneMatch: '"thumb-att-1"',
    });
    expect(h2.cache.peekDimensions(sid, ref)).toEqual({ width: 1170, height: 2532 });
    expect(hydratedLease.url).toBe("blob:hist-idb-2");
    hydratedLease.release();

    // 2b. Invalidating a broken cached thumbnail purges both memory and IndexedDB so retries recover cleanly.
    h2.cache.invalidate(sid, ref);
    const recoveredLease = await h2.cache.acquireLease(sid, ref);
    expect(readAfterRefresh.mock.calls[1]?.[1]).toMatchObject({ imagePreview: "thumbnail" });
    expect(readAfterRefresh.mock.calls[1]?.[1]?.ifNoneMatch).toBeUndefined();
    recoveredLease.release();

    // 3. Opening Lightbox (resolveOriginal) fetches full original (WITHOUT imagePreview) because server thumbnail is NOT original!
    //    Aborting browsing Lightbox does NOT abort shared explicit consumer.
    const browsingCtrl = new AbortController();
    const browsingOrig = h1.cache.resolveOriginal(sid, ref, { signal: browsingCtrl.signal });
    const explicitOrig = h1.cache.resolveOriginal(sid, ref);
    const concurrentOrig = h1.cache.resolveOriginal(sid, ref);
    await vi.waitFor(() => expect(readAttachment).toHaveBeenCalledTimes(3));
    expect(
      (receivedOptions[2] as { imagePreview?: unknown } | undefined)?.imagePreview,
    ).toBeUndefined();

    browsingCtrl.abort();
    await expect(browsingOrig).rejects.toMatchObject({ name: "AbortError" });
    expect(originalSignal?.aborted).toBe(false);

    deferredOriginal.resolve({
      ok: true,
      value: { attachment: ref, data: new Uint8Array(2048) },
    });
    const [explicitLease, concurrentLease] = await Promise.all([explicitOrig, concurrentOrig]);
    expect(explicitLease.url).toBe("blob:hist-idb-4");
    expect(concurrentLease.url).toBe(explicitLease.url);
    explicitLease.release();
    explicitLease.release();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(concurrentLease.url);
    concurrentLease.release();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(concurrentLease.url);
    expect(PERSISTENT_THUMBNAIL_STORE_NAME).toBe("thumbnails");
  });

  it("retains in-flight inline attachment preview during the 2s grace window and aborts on timeout or abortIdleInFlight", async () => {
    vi.useFakeTimers();
    const disposers: Array<() => void> = [];
    const ctx = {
      effect(fn: () => (() => void) | void) {
        const cleanup = fn();
        if (typeof cleanup === "function") disposers.push(cleanup);
        return () => cleanup?.();
      },
    } as unknown as Context;
    const bindings = new Map<string, SessionBinding>();
    const sessions = { binding: (id: SessionId) => bindings.get(id) } as unknown as ISessions;
    const cache = new HistoricalImageCache(ctx, sessions, {
      persistentStore: null,
      detachGraceMs: 2_000,
    });
    cleanups.push(() => {
      while (disposers.length > 0) disposers.pop()?.();
      vi.useRealTimers();
    });

    const signals: AbortSignal[] = [];
    const readAttachment = vi.fn(
      (_id: AttachmentId, options?: { signal?: AbortSignal }) =>
        new Promise<{ ok: true; value: { attachment: ImageAttachmentRef; data: Uint8Array } }>(
          (_resolve, reject) => {
            if (options?.signal) {
              signals.push(options.signal);
              options.signal.addEventListener(
                "abort",
                () => {
                  const err = new Error("Aborted");
                  err.name = "AbortError";
                  reject(err);
                },
                { once: true },
              );
            }
          },
        ),
    );
    const sid = "sess-grace" as SessionId;
    const ref = makeRef("web-image:grace.png", { bytes: 500_000 });
    bindings.set(sid, {
      sessionId: sid,
      session: { readAttachment },
    } as unknown as SessionBinding);

    // Detach briefly (< 2s) and reattach -> reuses same read without aborting.
    const c1 = new AbortController();
    const p1 = cache.acquireLease(sid, ref, { signal: c1.signal });
    expect(readAttachment).toHaveBeenCalledTimes(1);
    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signals[0]?.aborted).toBe(false);

    const c2 = new AbortController();
    const p2 = cache.acquireLease(sid, ref, { signal: c2.signal });
    expect(readAttachment).toHaveBeenCalledTimes(1);

    // Detach for full 2s -> underlying read aborts.
    c2.abort();
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signals[0]?.aborted).toBe(true);

    // Backgrounding (`abortIdleInFlight`) aborts immediately without waiting 2s.
    const c3 = new AbortController();
    const p3 = cache.acquireLease(sid, ref, { signal: c3.signal });
    expect(readAttachment).toHaveBeenCalledTimes(2);
    c3.abort();
    await expect(p3).rejects.toMatchObject({ name: "AbortError" });
    expect(signals[1]?.aborted).toBe(false);
    expect(cache.abortIdleInFlight()).toBe(1);
    expect(signals[1]?.aborted).toBe(true);
  });
});
