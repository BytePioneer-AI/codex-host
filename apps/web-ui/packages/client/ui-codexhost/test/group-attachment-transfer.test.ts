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
  type GroupAttachment,
} from "@codexhost/shared-contracts";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import {
  readGroupAttachmentImageBlob,
  uploadGroupAttachment,
} from "../src/client/groups/group-attachment-transfer.ts";

afterEach(() => {
  setGroupRpcTransport(undefined);
});

describe("uploadGroupAttachment over Host RPC", () => {
  it("sends raw 256 KiB chunks as canonical base64 in offset order", async () => {
    const payload = Buffer.alloc(GROUP_ATTACHMENT_CHUNK_BYTES + 123, 9);
    const writes: Array<{ readonly offset: number; readonly bytes: Buffer }> = [];
    const finishResult: GroupAttachment = {
      kind: "file",
      attachmentId: "web-file:" + "b".repeat(64) + "/big.txt",
      name: "big.txt",
      path: "/managed/big.txt",
      bytes: payload.length,
      uploadId: "claim-1",
    };
    const transport = vi.fn(async (method: string, args: Record<string, unknown>) => {
      if (method === GROUPS_ATTACHMENT_BEGIN_METHOD)
        return { uploadId: "upload-1", chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES };
      if (method === GROUPS_ATTACHMENT_WRITE_METHOD) {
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
      new File([payload], "big.txt", { type: "text/plain" }),
    );

    expect(result).toEqual(finishResult);
    expect(writes).toHaveLength(2);
    expect(writes[0]?.offset).toBe(0);
    expect(writes[0]?.bytes.length).toBe(GROUP_ATTACHMENT_CHUNK_BYTES);
    expect(writes[1]?.offset).toBe(GROUP_ATTACHMENT_CHUNK_BYTES);
    expect(writes[1]?.bytes.length).toBe(123);
    expect(Buffer.concat(writes.map((item) => item.bytes)).equals(payload)).toBe(true);
    expect(transport).toHaveBeenCalledWith(GROUPS_ATTACHMENT_BEGIN_METHOD, {
      roomId: "room",
      name: "big.txt",
      bytes: payload.length,
    });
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
    const transport = vi.fn(async (method: string) => {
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
      expect(transport).toHaveBeenCalledWith(GROUPS_ATTACHMENT_ABORT_METHOD, {
        uploadId: "upload-2",
      });
    });
    rejectWrite(new DOMException("Aborted", "AbortError"));
    await expect(pending).rejects.toThrow();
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
    const transport = vi.fn(async (method: string, args: Record<string, unknown>) => {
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

    const secondPending = reads.find((item) => item.handleId === "handle-2");
    secondPending?.deferred.resolve({
      offset: 0,
      data: Buffer.from("test").toString("base64"),
      eof: true,
    });
    await expect(secondRead).resolves.toBeInstanceOf(Blob);
    expect(closes).toContain("handle-2");
  });
});
