// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GROUP_ATTACHMENT_CHUNK_BYTES,
  GROUPS_ATTACHMENT_ABORT_METHOD,
  GROUPS_ATTACHMENT_BEGIN_METHOD,
  GROUPS_ATTACHMENT_CLOSE_METHOD,
  GROUPS_ATTACHMENT_FINISH_METHOD,
  GROUPS_ATTACHMENT_OPEN_METHOD,
  GROUPS_ATTACHMENT_READ_METHOD,
  GROUPS_ATTACHMENT_WRITE_METHOD,
  type GroupPostAttachment,
} from "@codexhost/shared-contracts";
import { setGroupRpcTransport, type GroupRpcTransport } from "../src/client/groups/api.ts";
import {
  readGroupAttachmentImageBlob,
  releaseQueuedAttachment,
  uploadGroupAttachment,
} from "../src/client/groups/group-attachment-transfer.ts";

afterEach(() => {
  setGroupRpcTransport(undefined);
});

/** A `GroupRpcTransport` mock that records every call for plain-data assertions. */
type RecordingGroupRpcTransport = GroupRpcTransport & {
  readonly calls: readonly [method: string, args: Record<string, unknown>][];
};

/**
 * The single typed mock boundary for Host RPC tests: adapts a method-dispatching handler to
 * the generic `GroupRpcTransport` signature and records each call, so assertions read
 * recorded RPC traffic instead of `vi.fn` mock internals.
 */
function recordingTransport(
  handler: (method: string, args: Record<string, unknown>) => Promise<unknown>,
): RecordingGroupRpcTransport {
  const calls: [method: string, args: Record<string, unknown>][] = [];
  const transport = <TResult>(method: string, args: Record<string, unknown>): Promise<TResult> => {
    calls.push([method, args]);
    return handler(method, args) as Promise<TResult>;
  };
  return Object.assign(transport, { calls });
}

/**
 * Records any HTTP fetch so tests can prove a Desktop transfer never falls back to the Web
 * `api/codexhost/groups/attachments/*` routes when its Host transport disappears mid-flight.
 */
function probeHttpFallback(): { readonly calls: unknown[][]; restore(): void } {
  const calls: unknown[][] = [];
  const target = globalThis as { fetch?: (...args: unknown[]) => Promise<unknown> };
  const originalFetch = target.fetch;
  target.fetch = (...args: unknown[]) => {
    calls.push(args);
    return Promise.reject(new Error("HTTP fallback must not be used"));
  };
  return {
    calls,
    restore: () => {
      target.fetch = originalFetch;
    },
  };
}

/**
 * Stubs `createImageBitmap` with manually resolved deferreds so tests can hold HEIC image
 * preparation open while swapping the Host transport or cancelling concurrent uploads.
 */
function stubSlowImageDecode(): {
  readonly pending: Array<ReturnType<typeof Promise.withResolvers<ImageBitmap>>>;
  readonly decodeCalls: () => number;
  resolveAll(): void;
  restore(): void;
} {
  const pending: Array<ReturnType<typeof Promise.withResolvers<ImageBitmap>>> = [];
  let calls = 0;
  const target = globalThis as { createImageBitmap?: unknown };
  const original = target.createImageBitmap;
  target.createImageBitmap = () => {
    calls += 1;
    const deferred = Promise.withResolvers<ImageBitmap>();
    pending.push(deferred);
    return deferred.promise;
  };
  const bitmap = { width: 4, height: 4, close: () => {} } as unknown as ImageBitmap;
  return {
    pending,
    decodeCalls: () => calls,
    resolveAll: () => {
      for (const deferred of pending) deferred.resolve(bitmap);
    },
    restore: () => {
      target.createImageBitmap = original;
    },
  };
}

describe("uploadGroupAttachment over Host RPC", () => {
  it("sends raw 256 KiB chunks as canonical base64 in offset order", async () => {
    const payload = Buffer.alloc(GROUP_ATTACHMENT_CHUNK_BYTES + 123, 9);
    const writes: Array<{ readonly offset: number; readonly bytes: Buffer }> = [];
    const finishResult: GroupPostAttachment = {
      kind: "file",
      attachmentId: "web-file:" + "b".repeat(64) + "/big.txt",
      name: "big.txt",
      path: "/managed/big.txt",
      bytes: payload.length,
      uploadId: "claim-1",
    };
    const transport = recordingTransport(async (method: string, args: Record<string, unknown>) => {
      if (method === GROUPS_ATTACHMENT_BEGIN_METHOD)
        return { uploadId: "upload-1", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES };
      if (method === GROUPS_ATTACHMENT_WRITE_METHOD) {
        const offset = args.offset as number;
        expect(args.data).toBe(
          payload.subarray(offset, offset + GROUP_ATTACHMENT_CHUNK_BYTES).toString("base64"),
        );
        const bytes = Buffer.from(args.data as string, "base64");
        writes.push({ offset: args.offset as number, bytes });
        return { offset: (args.offset as number) + bytes.length };
      }
      if (method === GROUPS_ATTACHMENT_FINISH_METHOD) return { attachment: finishResult };
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(transport);

    const result = await uploadGroupAttachment(
      "room",
      new File([payload], "   ", { type: "text/plain" }),
    );

    expect(result).toEqual(finishResult);
    expect(writes).toHaveLength(2);
    expect(writes[0]?.offset).toBe(0);
    expect(writes[0]?.bytes.length).toBe(GROUP_ATTACHMENT_CHUNK_BYTES);
    expect(writes[1]?.offset).toBe(GROUP_ATTACHMENT_CHUNK_BYTES);
    expect(writes[1]?.bytes.length).toBe(123);
    expect(Buffer.concat(writes.map((item) => item.bytes)).equals(payload)).toBe(true);
    setGroupRpcTransport(undefined);
    releaseQueuedAttachment(result);
    expect(transport.calls).toContainEqual([
      GROUPS_ATTACHMENT_ABORT_METHOD,
      { uploadId: "claim-1" },
    ]);
    expect(transport.calls).toContainEqual([
      GROUPS_ATTACHMENT_BEGIN_METHOD,
      {
        roomId: "room",
        name: "attachment",
        bytes: payload.length,
      },
    ]);
  });

  it("aborts the Host task when the upload signal is cancelled", async () => {
    let rejectWrite!: (reason?: unknown) => void;
    let startedWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      startedWrite = resolve;
    });
    const write = new Promise<never>((_resolve, reject) => {
      rejectWrite = reject;
    });
    const transport = recordingTransport(async (method: string) => {
      if (method === GROUPS_ATTACHMENT_BEGIN_METHOD)
        return { uploadId: "upload-2", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES };
      if (method === GROUPS_ATTACHMENT_WRITE_METHOD) {
        startedWrite();
        return await write;
      }
      if (method === GROUPS_ATTACHMENT_ABORT_METHOD) return {};
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(transport);
    const controller = new AbortController();
    const pending = uploadGroupAttachment(
      "room",
      new File(["cancel me"], "cancel.txt", { type: "text/plain" }),
      { signal: controller.signal },
    );

    await writeStarted;
    controller.abort();
    await vi.waitFor(() => {
      expect(transport.calls).toContainEqual([
        GROUPS_ATTACHMENT_ABORT_METHOD,
        { uploadId: "upload-2" },
      ]);
    });
    rejectWrite(new DOMException("Aborted", "AbortError"));
    await expect(pending).rejects.toThrow();
    // The abort listener and the catch path share one release: exactly one abort per upload id.
    expect(
      transport.calls.filter(([method]) => method === GROUPS_ATTACHMENT_ABORT_METHOD),
    ).toHaveLength(1);
  });

  it("keeps a late abort on the original Host transport after the transport is removed", async () => {
    const begin = Promise.withResolvers<{ uploadId: string; chunkBytes: number }>();
    const transport = recordingTransport(async (method: string) => {
      if (method === GROUPS_ATTACHMENT_BEGIN_METHOD) return await begin.promise;
      if (method === GROUPS_ATTACHMENT_ABORT_METHOD) return {};
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(transport);
    const http = probeHttpFallback();
    try {
      const controller = new AbortController();
      const pending = uploadGroupAttachment(
        "room",
        new File(["late"], "late.txt", { type: "text/plain" }),
        { signal: controller.signal },
      );
      await vi.waitFor(() => {
        expect(transport.calls).toContainEqual([GROUPS_ATTACHMENT_BEGIN_METHOD, expect.anything()]);
      });

      // Desktop surface disposal aborts and removes the transport while begin is still pending.
      controller.abort();
      setGroupRpcTransport(undefined);
      begin.resolve({ uploadId: "upload-late", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES });

      await expect(pending).rejects.toThrow(/aborted/iu);
      await vi.waitFor(() => {
        expect(transport.calls).toContainEqual([
          GROUPS_ATTACHMENT_ABORT_METHOD,
          { uploadId: "upload-late" },
        ]);
      });
      expect(http.calls).toHaveLength(0);
    } finally {
      http.restore();
    }
  });

  it("keeps a late abort on the original Host transport after a new transport is installed", async () => {
    const begin = Promise.withResolvers<{ uploadId: string; chunkBytes: number }>();
    const first = recordingTransport(async (method: string) => {
      if (method === GROUPS_ATTACHMENT_BEGIN_METHOD) return await begin.promise;
      if (method === GROUPS_ATTACHMENT_ABORT_METHOD) return {};
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(first);
    const controller = new AbortController();
    const pending = uploadGroupAttachment(
      "room",
      new File(["swap"], "swap.txt", { type: "text/plain" }),
      { signal: controller.signal },
    );
    await vi.waitFor(() => {
      expect(first.calls).toContainEqual([GROUPS_ATTACHMENT_BEGIN_METHOD, expect.anything()]);
    });

    controller.abort();
    const second = recordingTransport(async () => ({}));
    setGroupRpcTransport(second);
    begin.resolve({ uploadId: "upload-swap", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES });

    await expect(pending).rejects.toThrow(/aborted/iu);
    await vi.waitFor(() => {
      expect(first.calls).toContainEqual([
        GROUPS_ATTACHMENT_ABORT_METHOD,
        { uploadId: "upload-swap" },
      ]);
    });
    expect(second.calls).toHaveLength(0);
  });

  it("releases the Host slot when the upload is cancelled while begin is still pending", async () => {
    let resolveBegin!: (value: { uploadId: string; chunkBytes: number }) => void;
    const begin = new Promise<{ uploadId: string; chunkBytes: number }>((resolve) => {
      resolveBegin = resolve;
    });
    const transport = recordingTransport(async (method: string) => {
      if (method === GROUPS_ATTACHMENT_BEGIN_METHOD) return await begin;
      if (method === GROUPS_ATTACHMENT_ABORT_METHOD) return {};
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(transport);
    const controller = new AbortController();
    const pending = uploadGroupAttachment(
      "room",
      new File(["leak"], "leak.txt", { type: "text/plain" }),
      { signal: controller.signal },
    );
    await vi.waitFor(() => {
      expect(transport.calls).toContainEqual([GROUPS_ATTACHMENT_BEGIN_METHOD, expect.anything()]);
    });

    controller.abort();
    resolveBegin({ uploadId: "upload-leak", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES });
    await expect(pending).rejects.toThrow(/aborted/iu);
    // The uploadId only became known after begin resolved; it must still be aborted.
    await vi.waitFor(() => {
      expect(transport.calls).toContainEqual([
        GROUPS_ATTACHMENT_ABORT_METHOD,
        { uploadId: "upload-leak" },
      ]);
    });
  });

  it("releases a finished claim when its signal is aborted after the upload completes", async () => {
    const attachment: GroupPostAttachment = {
      kind: "file",
      attachmentId: "web-file:" + "e".repeat(64) + "/claim.txt",
      name: "claim.txt",
      path: "/managed/claim.txt",
      bytes: 5,
      uploadId: "claim-9",
    };
    const transport = recordingTransport(async (method: string) => {
      if (method === GROUPS_ATTACHMENT_BEGIN_METHOD)
        return { uploadId: "upload-claim", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES };
      if (method === GROUPS_ATTACHMENT_FINISH_METHOD) return { attachment };
      if (method === GROUPS_ATTACHMENT_ABORT_METHOD) return {};
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(transport);
    const controller = new AbortController();
    const result = await uploadGroupAttachment("room", new File([], "claim.txt"), {
      signal: controller.signal,
    });
    expect(result).toEqual(attachment);

    controller.abort();
    await vi.waitFor(() => {
      expect(transport.calls).toContainEqual([
        GROUPS_ATTACHMENT_ABORT_METHOD,
        { uploadId: "claim-9" },
      ]);
    });
  });

  it("queues Host uploads at two concurrent transfers and cancels queued work immediately", async () => {
    const deferreds = Array.from({ length: 4 }, () =>
      Promise.withResolvers<{ uploadId: string; chunkBytes: number }>(),
    );
    const finished: GroupPostAttachment = {
      kind: "file",
      attachmentId: "web-file:" + "f".repeat(64) + "/done.txt",
      name: "done.txt",
      path: "/managed/done.txt",
      bytes: 0,
      uploadId: "claim-done",
    };
    let begins = 0;
    const transport = recordingTransport(async (method: string) => {
      if (method === GROUPS_ATTACHMENT_BEGIN_METHOD) {
        const deferred = deferreds[begins]!;
        begins += 1;
        return await deferred.promise;
      }
      if (method === GROUPS_ATTACHMENT_FINISH_METHOD) return { attachment: finished };
      if (method === GROUPS_ATTACHMENT_ABORT_METHOD) return {};
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(transport);
    const controllers = Array.from({ length: 4 }, () => new AbortController());
    // Empty files skip the write loop, so finishing each begin completes its transfer.
    const uploads = controllers.map((controller, index) =>
      uploadGroupAttachment("room", new File([], `f${String(index)}.txt`), {
        signal: controller.signal,
      }),
    );

    await vi.waitFor(() => {
      expect(begins).toBe(2);
    });
    // The fourth upload is still queued; cancelling it never reaches the Host.
    controllers[3]!.abort();
    await expect(uploads[3]).rejects.toThrow(/aborted/iu);
    expect(begins).toBe(2);

    deferreds[0]!.resolve({ uploadId: "u-0", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES });
    await vi.waitFor(() => {
      expect(begins).toBe(3);
    });
    await expect(uploads[0]).resolves.toEqual(finished);
    // Aborting the finished signal releases the posted claim instead of leaking it.
    controllers[0]!.abort();
    await vi.waitFor(() => {
      expect(transport.calls).toContainEqual([
        GROUPS_ATTACHMENT_ABORT_METHOD,
        { uploadId: "claim-done" },
      ]);
    });

    deferreds[1]!.resolve({ uploadId: "u-1", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES });
    deferreds[2]!.resolve({ uploadId: "u-2", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES });
    await expect(uploads[1]).resolves.toEqual(finished);
    await expect(uploads[2]).resolves.toEqual(finished);
    expect(begins).toBe(3);
  });

  it("keeps a slow-decoding upload on the Host pinned before the decode when the transport swaps", async () => {
    const decode = stubSlowImageDecode();
    try {
      const finishResult: GroupPostAttachment = {
        kind: "file",
        attachmentId: "web-file:" + "c".repeat(64) + "/decode.txt",
        name: "decode.txt",
        path: "/managed/decode.txt",
        bytes: 0,
        uploadId: "claim-decode",
      };
      const first = recordingTransport(async (method: string) => {
        if (method === GROUPS_ATTACHMENT_BEGIN_METHOD)
          return { uploadId: "upload-decode", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES };
        if (method === GROUPS_ATTACHMENT_FINISH_METHOD) return { attachment: finishResult };
        if (method === GROUPS_ATTACHMENT_ABORT_METHOD) return {};
        throw new Error(`Unexpected method ${method}`);
      });
      setGroupRpcTransport(first);
      const controller = new AbortController();
      const pending = uploadGroupAttachment(
        "room",
        new File([], "mobile.heic", { type: "image/heic" }),
        { signal: controller.signal },
      );
      await vi.waitFor(() => {
        expect(decode.decodeCalls()).toBe(1);
      });

      // The Host is replaced while the HEIC decode is still running.
      const second = recordingTransport(async () => ({}));
      setGroupRpcTransport(second);
      decode.resolveAll();

      await expect(pending).resolves.toEqual(finishResult);
      expect(second.calls).toHaveLength(0);
      expect(first.calls.map(([method]) => method)).toEqual([
        GROUPS_ATTACHMENT_BEGIN_METHOD,
        GROUPS_ATTACHMENT_FINISH_METHOD,
      ]);
    } finally {
      decode.restore();
    }
  });

  it("caps concurrent image preparation at two uploads and cancels the backlog immediately", async () => {
    const decode = stubSlowImageDecode();
    try {
      const transport = recordingTransport(async (method: string) => {
        if (method === GROUPS_ATTACHMENT_BEGIN_METHOD)
          return { uploadId: "u", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES };
        if (method === GROUPS_ATTACHMENT_ABORT_METHOD) return {};
        throw new Error(`Unexpected method ${method}`);
      });
      setGroupRpcTransport(transport);
      const controllers = Array.from({ length: 12 }, () => new AbortController());
      const uploads = controllers.map((controller, index) =>
        uploadGroupAttachment(
          "room",
          new File([], `mobile-${String(index)}.heic`, { type: "image/heic" }),
          { signal: controller.signal },
        ),
      );

      // Only two of the twelve uploads decode at once: the queue caps the whole upload.
      await vi.waitFor(() => {
        expect(decode.decodeCalls()).toBe(2);
      });

      for (const controller of controllers) controller.abort();
      decode.resolveAll();
      for (const upload of uploads) await expect(upload).rejects.toThrow(/aborted/iu);
      expect(decode.decodeCalls()).toBe(2);
      expect(transport.calls).toHaveLength(0);
    } finally {
      decode.restore();
    }
  });
});

describe("readGroupAttachmentImageBlob", () => {
  it("bounds concurrent history image reads and closes handles when callers cancel", async () => {
    let openCount = 0;
    const reads: Array<{
      readonly handleId: string;
      readonly deferred: ReturnType<
        typeof Promise.withResolvers<{
          offset: number;
          data: string;
          eof: boolean;
        }>
      >;
    }> = [];
    const closes: string[] = [];
    const transport = recordingTransport(async (method: string, args: Record<string, unknown>) => {
      if (method === GROUPS_ATTACHMENT_OPEN_METHOD) {
        openCount += 1;
        return {
          handleId: `handle-${String(openCount)}`,
          kind: "image",
          name: "history.png",
          bytes: 4,
          mediaType: "image/png",
        };
      }
      if (method === GROUPS_ATTACHMENT_READ_METHOD) {
        const deferred = Promise.withResolvers<{
          offset: number;
          data: string;
          eof: boolean;
        }>();
        reads.push({ handleId: args.handleId as string, deferred });
        return await deferred.promise;
      }
      if (method === GROUPS_ATTACHMENT_CLOSE_METHOD) {
        closes.push(args.handleId as string);
        return {};
      }
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(transport);
    const params = {
      roomId: "room",
      messageId: "message",
      seq: 1,
      attachmentId: "web-image:history.png",
    };
    const first = new AbortController();
    const second = new AbortController();
    const third = new AbortController();
    const firstRead = readGroupAttachmentImageBlob(params, { signal: first.signal });
    const secondRead = readGroupAttachmentImageBlob(params, { signal: second.signal });
    const thirdRead = readGroupAttachmentImageBlob(params, { signal: third.signal });

    await vi.waitFor(() => {
      expect(openCount).toBe(2);
      expect(reads).toHaveLength(2);
    });
    third.abort();
    await expect(thirdRead).rejects.toThrow(/aborted/iu);
    expect(openCount).toBe(2);

    first.abort();
    await vi.waitFor(() => {
      expect(closes).toContain("handle-1");
    });
    const firstPending = reads.find((item) => item.handleId === "handle-1");
    firstPending?.deferred.resolve({
      offset: 0,
      data: Buffer.from("test").toString("base64"),
      eof: true,
    });
    await expect(firstRead).rejects.toThrow(/aborted/iu);
    // The abort listener and the finally cleanup share one close: exactly one per handle.
    expect(closes.filter((handleId) => handleId === "handle-1")).toHaveLength(1);

    const secondPending = reads.find((item) => item.handleId === "handle-2");
    secondPending?.deferred.resolve({
      offset: 0,
      data: Buffer.from("test").toString("base64"),
      eof: true,
    });
    await expect(secondRead).resolves.toBeInstanceOf(Blob);
    expect(closes).toContain("handle-2");
  });

  it("closes a late-opened handle on the original Host transport after the transport is removed", async () => {
    const open = Promise.withResolvers<{
      handleId: string;
      kind: "image";
      name: string;
      bytes: number;
      mediaType: string;
    }>();
    const transport = recordingTransport(async (method: string) => {
      if (method === GROUPS_ATTACHMENT_OPEN_METHOD) return await open.promise;
      if (method === GROUPS_ATTACHMENT_CLOSE_METHOD) return {};
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(transport);
    const http = probeHttpFallback();
    try {
      const controller = new AbortController();
      const pending = readGroupAttachmentImageBlob(
        {
          roomId: "room",
          messageId: "message",
          seq: 1,
          attachmentId: "web-image:late.png",
        },
        { signal: controller.signal },
      );
      await vi.waitFor(() => {
        expect(transport.calls).toContainEqual([GROUPS_ATTACHMENT_OPEN_METHOD, expect.anything()]);
      });

      // Desktop surface disposal aborts and removes the transport while open is still pending.
      controller.abort();
      setGroupRpcTransport(undefined);
      open.resolve({
        handleId: "handle-late",
        kind: "image",
        name: "late.png",
        bytes: 4,
        mediaType: "image/png",
      });

      await expect(pending).rejects.toThrow(/aborted/iu);
      await vi.waitFor(() => {
        expect(transport.calls).toContainEqual([
          GROUPS_ATTACHMENT_CLOSE_METHOD,
          { handleId: "handle-late" },
        ]);
      });
      expect(http.calls).toHaveLength(0);
    } finally {
      http.restore();
    }
  });

  it("closes a late-opened handle on the original Host transport after a new transport is installed", async () => {
    const open = Promise.withResolvers<{
      handleId: string;
      kind: "image";
      name: string;
      bytes: number;
      mediaType: string;
    }>();
    const first = recordingTransport(async (method: string) => {
      if (method === GROUPS_ATTACHMENT_OPEN_METHOD) return await open.promise;
      if (method === GROUPS_ATTACHMENT_CLOSE_METHOD) return {};
      throw new Error(`Unexpected method ${method}`);
    });
    setGroupRpcTransport(first);
    const controller = new AbortController();
    const pending = readGroupAttachmentImageBlob(
      {
        roomId: "room",
        messageId: "message",
        seq: 1,
        attachmentId: "web-image:swap.png",
      },
      { signal: controller.signal },
    );
    await vi.waitFor(() => {
      expect(first.calls).toContainEqual([GROUPS_ATTACHMENT_OPEN_METHOD, expect.anything()]);
    });

    controller.abort();
    const second = recordingTransport(async () => ({}));
    setGroupRpcTransport(second);
    open.resolve({
      handleId: "handle-swap",
      kind: "image",
      name: "swap.png",
      bytes: 4,
      mediaType: "image/png",
    });

    await expect(pending).rejects.toThrow(/aborted/iu);
    await vi.waitFor(() => {
      expect(first.calls).toContainEqual([
        GROUPS_ATTACHMENT_CLOSE_METHOD,
        { handleId: "handle-swap" },
      ]);
    });
    expect(second.calls).toHaveLength(0);
  });
});
