import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import type {
  AttachmentId,
  FileAttachmentRef,
  ImageAttachmentRef,
} from "@deepseek-ai/dsh-attachment";
import type {
  ISessions,
  SessionBinding,
  SessionFace,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { FileUploadReceiptId } from "@deepseek-ai/dsh-client-file-upload/client";
import { MessageId } from "@deepseek-ai/dsh-llm/brand";
import { SessionId, SessionSeq } from "@deepseek-ai/dsh-session/types";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { Session } from "../../../api/session-controller/src/client/sessions/session.ts";
import type { SessionRemotes } from "../../../api/session-controller/src/client/sessions/remotes.ts";
import type { ComposerBlocks } from "../src/client/contract/composer-blocks.ts";
import type { SessionInputResolver } from "../src/client/contract/input.ts";
import { HistoricalImageCache } from "../src/client/conversation/historical-images.ts";
import { attachmentErrorText } from "../src/client/image-labels.ts";
import en from "../src/client/locales/en.json";
import zh from "../src/client/locales/zh.json";
import { ConversationController, STAGED_UPLOAD_REFRESH_MS } from "../src/client/service.ts";

// The browser export is a loader bundle. Load the same Gateway source in Node.
vi.mock(
  "@deepseek-ai/dsh-api-gateway/client",
  () => import("../../../api/gateway/src/client/index.ts"),
);

function installCanvasEnvironment(options?: {
  readonly bitmapWidth?: number;
  readonly bitmapHeight?: number;
}) {
  const createImageBitmapMock = vi.fn(
    async (_source: ImageBitmapSource, _options?: ImageBitmapOptions) => ({
      width: options?.bitmapWidth ?? 3024,
      height: options?.bitmapHeight ?? 1964,
      close: vi.fn(),
    }),
  );

  class FakeOffscreenCanvas {
    constructor(
      public width: number,
      public height: number,
    ) {}

    getContext(kind: string) {
      return kind === "2d" ? { drawImage: vi.fn() } : null;
    }

    async convertToBlob(opts?: { type?: string }): Promise<Blob> {
      return new Blob([new Uint8Array(1024)], { type: opts?.type ?? "image/webp" });
    }
  }

  vi.stubGlobal("createImageBitmap", createImageBitmapMock);
  vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
  return { createImageBitmapMock };
}

function makeLiveSession(sessionId: SessionId, promptHandler: SessionRemotes["session"]["prompt"]) {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let seq = 0;

  const pushEvent = (event: unknown) => {
    queue.push({ type: "event", event });
    wake?.();
    wake = undefined;
  };

  const makeStream = <Frame>(open: (signal: AbortSignal) => AsyncIterable<Frame>) => {
    const controller = new AbortController();
    return {
      async *[Symbol.asyncIterator]() {
        for await (const value of open(controller.signal)) {
          yield { value, generation: 1, accept: () => {} };
        }
      },
      dispose: vi.fn(async () => {
        closed = true;
        wake?.();
        controller.abort();
      }),
    };
  };

  const session = new Session(sessionId, {
    $stream: ({ open }: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) =>
      makeStream(open),
    session: {
      prompt: promptHandler,
      follow: async function* (_req: unknown, signal: AbortSignal) {
        yield {
          type: "snapshot",
          epoch: "ep-1",
          cursor: -1,
          records: [],
          hasMore: false,
          assistantStream: { revision: 0, blocks: [] },
        };
        while (!closed && !signal.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            continue;
          }
          yield queue.shift();
        }
      },
    },
  } as unknown as SessionRemotes);

  return {
    session,
    deliverUserMessage: (
      rpcId: string,
      content: ReadonlyArray<
        | { readonly type: "text"; readonly text: string }
        | { readonly type: "image"; readonly attachment: ImageAttachmentRef }
      >,
    ) => {
      pushEvent({
        type: "user/message",
        seq: SessionSeq(seq++),
        time: Date.now(),
        surfaceOp: "append",
        data: {
          id: MessageId(`msg-${seq}`),
          role: "user",
          content,
          source: { kind: "user", rpcId },
        },
      });
    },
  };
}

function createControllerHarness(options: {
  sessionId: SessionId;
  promptHandler: SessionRemotes["session"]["prompt"];
  uploadHandler: (
    sessionId: SessionId,
    file: File,
    name?: string,
    signal?: AbortSignal,
    onProgress?: (p: { loaded: number; total?: number }) => void,
    imageMediaType?: string,
  ) => Promise<unknown>;
  now?: () => number;
}) {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  let nextBlobId = 0;
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  URL.createObjectURL = vi.fn(() => {
    const url = `blob:expiry-test-${++nextBlobId}`;
    createdUrls.push(url);
    return url;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    revokedUrls.push(url);
  });

  const ctx = new Context();
  const bindings = new Map<SessionId, SessionBinding>();
  const sessions = {
    binding: (id: SessionId) => bindings.get(id),
    retain: () => ({ release: vi.fn() }),
  } as unknown as ISessions;
  const cache = new HistoricalImageCache(ctx, sessions);
  const uiConversation = {
    cacheUploadedImage: (
      id: SessionId,
      uploaded: Parameters<HistoricalImageCache["cacheUploaded"]>[1],
    ) => cache.cacheUploaded(id, uploaded),
    aliasUploadedImage: (id: SessionId, uploadedId: string, target: ImageAttachmentRef) =>
      cache.aliasUploaded(id, uploadedId, target),
    clearPendingUploadedImage: (id: SessionId, uploadedId: string) => {
      cache.clearPendingUploaded(id, uploadedId);
    },
    seedImageUrl: (id: SessionId, attachment: ImageAttachmentRef, url: string, bytes?: number) =>
      cache.seed(id, attachment, url, bytes),
  };

  const upload = vi.fn(options.uploadHandler);
  ctx.provide("sessions", sessions);
  ctx.provide("uiConversation", uiConversation as never);
  ctx.provide("fileUpload", { upload } as never);
  ctx.provide("locale", {
    bind: () => (key: string) => en[key as keyof typeof en] ?? key,
  } as never);

  const controller = new ConversationController(ctx, {
    input: {} as SessionInputResolver,
    blocks: {} as ComposerBlocks,
    maxConcurrentFileUploads: 2,
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  const live = makeLiveSession(options.sessionId, options.promptHandler);
  bindings.set(options.sessionId, {
    sessionId: options.sessionId,
    session: live.session as unknown as SessionFace,
  } as unknown as SessionBinding);

  const dispose = async () => {
    await live.session.dispose();
    await ctx.fiber.dispose();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  };

  return {
    controller,
    session: live.session,
    deliverUserMessage: live.deliverUserMessage,
    cache,
    upload,
    createdUrls,
    revokedUrls,
    dispose,
  };
}

describe("attachment staging expiry pre-refresh and recovery", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    vi.unstubAllGlobals();
  });

  it("refreshes stale staged uploads before sending when stagedAt exceeds STAGED_UPLOAD_REFRESH_MS and reuses preparedPhotos cache", async () => {
    const { createImageBitmapMock } = installCanvasEnvironment();
    let clock = 1_000_000;
    const uploadCounts = new Map<string, number>();
    const sessionId = SessionId("sess-pre-refresh");
    const promptSpy = vi.fn<SessionRemotes["session"]["prompt"]>();
    const harness = createControllerHarness({
      sessionId,
      now: () => clock,
      uploadHandler: async (_sid, file) => {
        const isImage = file.type.startsWith("image/");
        const kind = isImage ? "img" : "file";
        const count = (uploadCounts.get(kind) ?? 0) + 1;
        uploadCounts.set(kind, count);
        return {
          ok: true as const,
          value: {
            receiptId: `receipt-${kind}-${count}` as FileUploadReceiptId,
            file: {
              attachmentId: (isImage
                ? `web-image:${"a".repeat(64)}.webp`
                : `web-file:${"b".repeat(64)}/${encodeURIComponent(file.name)}`) as AttachmentId,
              name: file.name,
              bytes: file.size,
            },
          },
        };
      },
      promptHandler: promptSpy,
    });
    cleanups.push(harness.dispose);
    await harness.session.open();

    const imageFile = new File([new Uint8Array(2 * 1024 * 1024)], "photo.png", {
      type: "image/png",
    });
    const textFile = new File([new Uint8Array(128)], "notes.txt", { type: "text/plain" });
    const [imageDraft, fileDraft] = harness.controller.createDrafts(sessionId, [
      imageFile,
      textFile,
    ]);
    expect(imageDraft).toBeDefined();
    expect(fileDraft).toBeDefined();

    await vi.waitFor(() => {
      const uploads = harness.controller.fileUploads.getSnapshot();
      expect(uploads[imageDraft!.id]?.status).toBe("ready");
      expect(uploads[fileDraft!.id]?.status).toBe("ready");
    });
    const prepareCalls = () =>
      createImageBitmapMock.mock.calls.filter(
        ([source, opts]) => source === imageFile && opts?.imageOrientation === "from-image",
      );
    expect(harness.upload).toHaveBeenCalledTimes(2);
    expect(prepareCalls()).toHaveLength(1);

    promptSpy.mockImplementation(async (req) => {
      harness.deliverUserMessage(req.requestId, [{ type: "text", text: "after idle" }]);
      return { ok: true, value: { accepted: true } };
    });

    // Advance past the 45-minute pre-refresh threshold before submitting.
    clock += STAGED_UPLOAD_REFRESH_MS;
    const outcome = await harness.controller.sendSession(
      harness.session as unknown as SessionFace,
      "after idle",
      [imageDraft!.id, fileDraft!.id],
      "queue",
    );

    expect(outcome).toEqual({ kind: "success" });
    // Both attachments were re-uploaded before prompt; preparePhoto ran only once via WeakMap cache.
    expect(harness.upload).toHaveBeenCalledTimes(4);
    expect(prepareCalls()).toHaveLength(1);
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(promptSpy.mock.calls[0]?.[0].content).toEqual([
      { type: "file", receiptId: "receipt-img-2" },
      { type: "file", receiptId: "receipt-file-2" },
      { type: "text", text: "after idle" },
    ]);
  });

  it("silently auto-reuploads local files once on FILE_NOT_STAGED without flashing promptError and completes echo/cache cleanup", async () => {
    const { createImageBitmapMock } = installCanvasEnvironment();
    let clock = 500_000;
    const uploadCounts = new Map<string, number>();
    const sessionId = SessionId("sess-auto-heal");
    const uploadedImageId = `web-image:${"c".repeat(64)}.webp` as AttachmentId;
    const peerImageRef: ImageAttachmentRef = {
      attachmentId: `peer-image:${"d".repeat(64)}` as AttachmentId,
      name: "image-1.webp",
      mediaType: "image/webp",
      bytes: 1024,
      width: 2048,
      height: 1330,
    };

    const promptSpy = vi.fn<SessionRemotes["session"]["prompt"]>();
    const harness = createControllerHarness({
      sessionId,
      now: () => clock,
      uploadHandler: async (_sid, file) => {
        const isImage = file.type.startsWith("image/");
        const kind = isImage ? "img" : "file";
        const count = (uploadCounts.get(kind) ?? 0) + 1;
        uploadCounts.set(kind, count);
        return {
          ok: true as const,
          value: {
            receiptId: `heal-${kind}-${count}` as FileUploadReceiptId,
            file: {
              attachmentId: (isImage
                ? uploadedImageId
                : `web-file:${"e".repeat(64)}/${encodeURIComponent(file.name)}`) as AttachmentId,
              name: file.name,
              bytes: file.size,
            },
          },
        };
      },
      promptHandler: promptSpy,
    });
    cleanups.push(harness.dispose);
    await harness.session.open();

    const observedPromptErrors: Array<unknown> = [];
    const stopSnapshot = harness.session.subscribe(() => {
      observedPromptErrors.push(harness.session.getSnapshot().promptError);
    });
    cleanups.push(() => stopSnapshot());

    const imageFile = new File([new Uint8Array(2 * 1024 * 1024)], "screen.png", {
      type: "image/png",
    });
    const docFile = new File([new Uint8Array(64)], "spec.md", { type: "text/markdown" });
    const [imageDraft, docDraft] = harness.controller.createDrafts(sessionId, [imageFile, docFile]);

    await vi.waitFor(() => {
      const uploads = harness.controller.fileUploads.getSnapshot();
      expect(uploads[imageDraft!.id]?.status).toBe("ready");
      expect(uploads[docDraft!.id]?.status).toBe("ready");
    });

    const requestIds: string[] = [];
    promptSpy
      .mockResolvedValueOnce({
        ok: false,
        error: new RemoteError(
          "session/attachment-invalid",
          "File was not uploaded for this session.",
          { reason: "FILE_NOT_STAGED" },
        ),
      })
      .mockImplementationOnce(async (req) => {
        // While retry RPC is in flight, the retry echo is active in pendingSubmissions.
        expect(harness.session.getSnapshot().pendingSubmissions).toHaveLength(1);
        expect(harness.session.getSnapshot().pendingSubmissions[0]?.requestId).toBe(req.requestId);
        harness.deliverUserMessage(req.requestId, [
          { type: "image", attachment: peerImageRef },
          { type: "text", text: "send files" },
        ]);
        return { ok: true, value: { accepted: true } };
      });

    clock += 10_000;
    const outcome = await harness.controller.sendSession(
      harness.session as unknown as SessionFace,
      "send files",
      [imageDraft!.id, docDraft!.id],
      "queue",
      undefined,
      (requestId) => requestIds.push(requestId),
    );

    expect(outcome).toEqual({ kind: "success" });
    expect(promptSpy).toHaveBeenCalledTimes(2);
    expect(requestIds).toHaveLength(2);
    expect(requestIds[1]).not.toBe(requestIds[0]);
    expect(promptSpy.mock.calls[0]?.[0].content).toEqual([
      { type: "file", receiptId: "heal-img-1" },
      { type: "file", receiptId: "heal-file-1" },
      { type: "text", text: "send files" },
    ]);
    expect(promptSpy.mock.calls[1]?.[0].content).toEqual([
      { type: "file", receiptId: "heal-img-2" },
      { type: "file", receiptId: "heal-file-2" },
      { type: "text", text: "send files" },
    ]);
    // Image preparation cached in WeakMap (background thumbnail downsampling may decode the uploaded blob separately); promptError never flashed non-null.
    expect(
      createImageBitmapMock.mock.calls.filter(
        ([source, opts]) => source === imageFile && opts?.imageOrientation === "from-image",
      ),
    ).toHaveLength(1);
    expect(observedPromptErrors.every((err) => err === null)).toBe(true);
    expect(harness.session.getSnapshot().promptError).toBeNull();
    // Draft cleaned up, image preview URL revoked, and durable peer ref aliased into the single cached record
    // (which may have already swapped from blob:expiry-test-2 to its background thumbnail blob:expiry-test-3).
    expect(harness.controller.resolveDraftAttachments([imageDraft!.id, docDraft!.id])).toEqual([]);
    expect(harness.controller.fileUploads.getSnapshot()).toEqual({});
    const aliasedUrl = harness.cache.peek(sessionId, peerImageRef);
    expect(aliasedUrl).toBeDefined();
    expect(harness.createdUrls.length).toBeGreaterThanOrEqual(2);
    expect(harness.createdUrls.length).toBeLessThanOrEqual(3);
    expect(harness.createdUrls.slice(1)).toContain(aliasedUrl);
    expect(harness.revokedUrls).toContain("blob:expiry-test-1");
    expect(harness.revokedUrls).not.toContain(aliasedUrl);
  });

  it("caps FILE_NOT_STAGED recovery to 1 retry and surfaces promptError on the second failure", async () => {
    let receiptSeq = 0;
    const sessionId = SessionId("sess-retry-cap");
    const fileNotStaged = new RemoteError(
      "session/attachment-invalid",
      "File was not uploaded for this session.",
      { reason: "FILE_NOT_STAGED" },
    );
    const promptSpy = vi
      .fn<SessionRemotes["session"]["prompt"]>()
      .mockResolvedValue({ ok: false, error: fileNotStaged });

    const harness = createControllerHarness({
      sessionId,
      uploadHandler: async (_sid, file) => {
        receiptSeq += 1;
        return {
          ok: true as const,
          value: {
            receiptId: `cap-receipt-${receiptSeq}` as FileUploadReceiptId,
            file: {
              attachmentId: `web-file:${"f".repeat(64)}/${file.name}` as AttachmentId,
              name: file.name,
              bytes: file.size,
            },
          },
        };
      },
      promptHandler: promptSpy,
    });
    cleanups.push(harness.dispose);
    await harness.session.open();

    const docFile = new File([new Uint8Array(64)], "report.pdf", { type: "application/pdf" });
    const [docDraft] = harness.controller.createDrafts(sessionId, [docFile]);
    await vi.waitFor(() => {
      expect(harness.controller.fileUploads.getSnapshot()[docDraft!.id]?.status).toBe("ready");
    });

    const outcome = await harness.controller.sendSession(
      harness.session as unknown as SessionFace,
      "retry cap",
      [docDraft!.id],
      "queue",
    );

    expect(outcome).toEqual({ kind: "error" });
    expect(promptSpy).toHaveBeenCalledTimes(2);
    expect(harness.upload).toHaveBeenCalledTimes(2);
    expect(harness.session.getSnapshot().promptError).toMatchObject({
      op: "send",
      error: { code: "session/attachment-invalid", details: { reason: "FILE_NOT_STAGED" } },
    });
    // Draft attachment remains registered so the composer can restore it.
    expect(harness.controller.resolveDraftAttachments([docDraft!.id])).toHaveLength(1);
    expect(harness.session.getSnapshot().pendingSubmissions).toEqual([]);
  });

  it("propagates re-upload failure instead of swallowing it when retry upload errors", async () => {
    let uploadAttempt = 0;
    const sessionId = SessionId("sess-reupload-fail");
    const promptSpy = vi.fn<SessionRemotes["session"]["prompt"]>().mockResolvedValueOnce({
      ok: false,
      error: new RemoteError(
        "session/attachment-invalid",
        "File was not uploaded for this session.",
        { reason: "FILE_NOT_STAGED" },
      ),
    });

    const harness = createControllerHarness({
      sessionId,
      uploadHandler: async (_sid, file) => {
        uploadAttempt += 1;
        if (uploadAttempt > 1) {
          throw new Error("Network offline during re-upload");
        }
        return {
          ok: true as const,
          value: {
            receiptId: "initial-receipt" as FileUploadReceiptId,
            file: {
              attachmentId: `web-file:${"a".repeat(64)}/${file.name}` as AttachmentId,
              name: file.name,
              bytes: file.size,
            },
          },
        };
      },
      promptHandler: promptSpy,
    });
    cleanups.push(harness.dispose);
    await harness.session.open();

    const file = new File([new Uint8Array(64)], "data.csv", { type: "text/csv" });
    const [draft] = harness.controller.createDrafts(sessionId, [file]);
    await vi.waitFor(() => {
      expect(harness.controller.fileUploads.getSnapshot()[draft!.id]?.status).toBe("ready");
    });

    await expect(
      harness.controller.sendSession(
        harness.session as unknown as SessionFace,
        "send csv",
        [draft!.id],
        "queue",
      ),
    ).rejects.toThrow(en["file.retryOrRemove"]);

    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(harness.controller.fileUploads.getSnapshot()[draft!.id]).toEqual({
      status: "error",
      message: "Network offline during re-upload",
      transport: true,
    });
    expect(harness.session.getSnapshot().pendingSubmissions).toEqual([]);
  });

  it("does not retry stored-only queue-restored attachments on FILE_NOT_STAGED and marks them as error", async () => {
    const sessionId = SessionId("sess-stored-only");
    const promptSpy = vi.fn<SessionRemotes["session"]["prompt"]>().mockResolvedValue({
      ok: false,
      error: new RemoteError(
        "session/attachment-invalid",
        "File was not uploaded for this session.",
        { reason: "FILE_NOT_STAGED" },
      ),
    });

    const harness = createControllerHarness({
      sessionId,
      uploadHandler: async () => {
        throw new Error("should not upload stored-only attachment");
      },
      promptHandler: promptSpy,
    });
    cleanups.push(harness.dispose);
    await harness.session.open();

    const [restored] = harness.controller.restoreStagedDrafts(sessionId, [
      {
        kind: "file",
        receiptId: "restored-receipt-1" as FileUploadReceiptId,
        file: {
          attachmentId: `web-file:${"f".repeat(64)}/manual.pdf` as AttachmentId,
          name: "manual.pdf",
          bytes: 2048,
        },
      },
    ]);
    expect(restored).toBeDefined();
    expect(harness.controller.fileUploads.getSnapshot()[restored!.id]?.status).toBe("ready");

    const outcome = await harness.controller.sendSession(
      harness.session as unknown as SessionFace,
      "send restored",
      [restored!.id],
      "queue",
    );

    expect(outcome).toEqual({ kind: "error" });
    expect(harness.upload).not.toHaveBeenCalled();
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(harness.session.getSnapshot().promptError).toMatchObject({
      op: "send",
      error: { code: "session/attachment-invalid", details: { reason: "FILE_NOT_STAGED" } },
    });
    expect(harness.controller.fileUploads.getSnapshot()[restored!.id]).toEqual({
      status: "error",
      message: en["file.notStaged"],
      transport: false,
    });
  });

  it("uses updated expiry recovery copy for FILE_NOT_STAGED in zh and en locales", () => {
    expect(attachmentErrorText((key) => zh[key], "FILE_NOT_STAGED")).toBe(
      "附件暂存已过期，请重新添加后再试",
    );
    expect(attachmentErrorText((key) => en[key], "FILE_NOT_STAGED")).toBe(
      "Attachment upload expired; re-add it and try again",
    );
  });
});
