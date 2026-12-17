// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GROUP_ATTACHMENT_BLOB_DOWNLOAD_LIMIT_BYTES,
  GROUPS_ATTACHMENT_CLOSE_METHOD,
  GROUPS_ATTACHMENT_OPEN_METHOD,
  GROUPS_ATTACHMENT_READ_METHOD,
  type GroupAttachment,
} from "@codexhost/shared-contracts";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import {
  downloadGroupAttachment,
  GroupAttachmentDownloadError,
} from "../src/client/groups/group-attachment-download.ts";

function attachment(bytes: number): GroupAttachment {
  return {
    kind: "file",
    attachmentId: "web-file:" + "a".repeat(64) + "/big.bin",
    name: "big.bin",
    path: "/managed/big.bin",
    bytes,
  };
}

function fileTransport(payload: Buffer, calls: string[] = []) {
  return async (method: string, args: Record<string, unknown>): Promise<unknown> => {
    calls.push(method);
    if (method === GROUPS_ATTACHMENT_OPEN_METHOD)
      return {
        handleId: "handle-1",
        kind: "file",
        name: "big.bin",
        bytes: payload.length,
      };
    if (method === GROUPS_ATTACHMENT_READ_METHOD) {
      const offset = args.offset as number;
      const length = args.length as number;
      const chunk = payload.subarray(offset, offset + length);
      return {
        offset,
        data: chunk.toString("base64"),
        eof: offset + chunk.length >= payload.length,
      };
    }
    if (method === GROUPS_ATTACHMENT_CLOSE_METHOD) return {};
    throw new Error(`Unexpected method ${method}`);
  };
}

afterEach(() => {
  setGroupRpcTransport(undefined);
});

describe("downloadGroupAttachment", () => {
  it("streams through showSaveFilePicker without buffering the whole file", async () => {
    const payload = Buffer.alloc(300 * 1024, 7);
    const calls: string[] = [];
    setGroupRpcTransport(fileTransport(payload, calls));
    const writes: Buffer[] = [];
    let closed = false;
    let aborted = false;
    const picker = vi.fn(async () => ({
      async createWritable() {
        return {
          async write(data: Uint8Array | Blob) {
            if (data instanceof Blob) {
              writes.push(Buffer.from(await data.arrayBuffer()));
              return;
            }
            const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
            copy.set(data);
            writes.push(Buffer.from(copy));
          },
          async close() {
            closed = true;
          },
          async abort() {
            aborted = true;
          },
        };
      },
    }));
    const saveBlob = vi.fn();

    const result = await downloadGroupAttachment(
      { roomId: "room", messageId: "message", seq: 1, attachment: attachment(payload.length) },
      { showSaveFilePicker: picker, saveBlob },
    );

    expect(result).toBe("saved");
    expect(Buffer.concat(writes).equals(payload)).toBe(true);
    expect(closed).toBe(true);
    expect(aborted).toBe(false);
    expect(saveBlob).not.toHaveBeenCalled();
    expect(picker).toHaveBeenCalledWith({ suggestedName: "big.bin" });
    expect(calls).toEqual([
      GROUPS_ATTACHMENT_OPEN_METHOD,
      GROUPS_ATTACHMENT_READ_METHOD,
      GROUPS_ATTACHMENT_READ_METHOD,
      GROUPS_ATTACHMENT_CLOSE_METHOD,
    ]);
  });

  it("uses a bounded Blob fallback when the save picker is unavailable", async () => {
    const payload = Buffer.from("fallback bytes");
    setGroupRpcTransport(fileTransport(payload));
    const saveBlob = vi.fn();

    const result = await downloadGroupAttachment(
      { roomId: "room", messageId: "message", attachment: attachment(payload.length) },
      { showSaveFilePicker: null, saveBlob },
    );

    expect(result).toBe("downloaded");
    expect(saveBlob).toHaveBeenCalledTimes(1);
    const [blob, name] = saveBlob.mock.calls[0] as [Blob, string];
    expect(name).toBe("big.bin");
    expect(Buffer.from(await blob.arrayBuffer()).equals(payload)).toBe(true);
  });

  it("rejects oversized Blob fallback downloads with an explicit limit", async () => {
    const transport = vi.fn();
    setGroupRpcTransport(transport);
    await expect(
      downloadGroupAttachment(
        {
          roomId: "room",
          messageId: "message",
          attachment: attachment(GROUP_ATTACHMENT_BLOB_DOWNLOAD_LIMIT_BYTES + 1),
        },
        { showSaveFilePicker: null },
      ),
    ).rejects.toMatchObject({
      code: "too_large",
    } satisfies Partial<GroupAttachmentDownloadError>);
    expect(transport).not.toHaveBeenCalled();
  });
});
