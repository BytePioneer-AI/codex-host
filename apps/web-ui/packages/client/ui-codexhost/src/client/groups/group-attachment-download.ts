/** Desktop Group Chat attachment download via standard File System Access APIs. */
import {
  GROUP_ATTACHMENT_BLOB_DOWNLOAD_LIMIT_BYTES,
  type GroupAttachment,
} from "@codexhost/shared-contracts";
import type {
  FileSystemFileHandleLike,
  FileSystemWritableFileStreamLike,
} from "../workspace-downloads.ts";
import { hasCustomGroupRpcTransport } from "./api.ts";
import {
  decodeGroupAttachmentChunk,
  GroupAttachmentTooLargeError,
  closeGroupAttachmentHandle,
  openGroupAttachmentHandle,
  readGroupAttachmentHandle,
  readGroupAttachmentBlob,
} from "./group-attachment-transfer.ts";

const OBJECT_URL_REVOKE_DELAY_MS = 60_000;
const PICKER_CHUNK_BYTES = 256 * 1024;

export interface GroupAttachmentDownloadTarget {
  readonly roomId: string;
  readonly messageId: string;
  readonly seq?: number | undefined;
  readonly attachment: GroupAttachment;
}

export interface GroupAttachmentDownloadOptions {
  readonly signal?: AbortSignal | undefined;
  /** Tests or a host surface may provide the picker; `null` forces the Blob fallback. */
  readonly showSaveFilePicker?:
    | ((options?: { readonly suggestedName?: string }) => Promise<FileSystemFileHandleLike>)
    | null
    | undefined;
  readonly saveBlob?: ((blob: Blob, fileName: string) => void) | undefined;
}

export class GroupAttachmentDownloadError extends Error {
  constructor(
    readonly code: "too_large" | "unsupported",
    message: string,
  ) {
    super(message);
    this.name = "GroupAttachmentDownloadError";
  }
}

function resolveSaveFilePicker(
  explicit: GroupAttachmentDownloadOptions["showSaveFilePicker"],
):
  | ((options?: { readonly suggestedName?: string }) => Promise<FileSystemFileHandleLike>)
  | undefined {
  if (explicit === null) return undefined;
  if (explicit !== undefined) return explicit;
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as Window & {
      showSaveFilePicker?: (options?: {
        readonly suggestedName?: string;
      }) => Promise<FileSystemFileHandleLike>;
    }
  ).showSaveFilePicker;
  return typeof candidate === "function" ? candidate.bind(window) : undefined;
}

function saveBlobAsDownload(blob: Blob, fileName: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), OBJECT_URL_REVOKE_DELAY_MS);
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

function writeChunk(writable: FileSystemWritableFileStreamLike, bytes: Uint8Array): Promise<void> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return writable.write(copy);
}

async function streamToWritable(
  target: GroupAttachmentDownloadTarget,
  writable: FileSystemWritableFileStreamLike,
  signal: AbortSignal | undefined,
): Promise<void> {
  const opened = await openGroupAttachmentHandle({
    roomId: target.roomId,
    messageId: target.messageId,
    ...(target.seq === undefined ? {} : { seq: target.seq }),
    attachmentId: target.attachment.attachmentId,
  });
  let offset = 0;
  try {
    while (offset < opened.bytes) {
      checkAborted(signal);
      const result = await readGroupAttachmentHandle(
        opened.handleId,
        offset,
        Math.min(PICKER_CHUNK_BYTES, opened.bytes - offset),
      );
      const chunk = decodeGroupAttachmentChunk(result.data);
      if (chunk.byteLength === 0) throw new Error("Host returned an empty attachment chunk.");
      await writeChunk(writable, chunk);
      offset += chunk.byteLength;
      if (result.eof && offset < opened.bytes)
        throw new Error("Host ended the attachment before its declared size.");
    }
  } finally {
    await closeGroupAttachmentHandle(opened.handleId).catch(() => undefined);
  }
}

/**
 * Save a Desktop Group Chat attachment. The picker path streams from Host handles; without a
 * picker, only a bounded in-memory Blob download is allowed and oversized files fail explicitly.
 */
export async function downloadGroupAttachment(
  target: GroupAttachmentDownloadTarget,
  options: GroupAttachmentDownloadOptions = {},
): Promise<"saved" | "downloaded" | "cancelled"> {
  if (!hasCustomGroupRpcTransport())
    throw new GroupAttachmentDownloadError(
      "unsupported",
      "Host attachment downloads are unavailable on this surface.",
    );
  checkAborted(options.signal);
  const fileName = target.attachment.name || "attachment";
  const picker = resolveSaveFilePicker(options.showSaveFilePicker);
  if (picker !== undefined) {
    let handle: FileSystemFileHandleLike;
    try {
      handle = await picker({ suggestedName: fileName });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
      throw error;
    }
    const writable = await handle.createWritable();
    try {
      await streamToWritable(target, writable, options.signal);
      await writable.close();
    } catch (error) {
      await writable.abort?.().catch(() => undefined);
      throw error;
    }
    return "saved";
  }
  if (target.attachment.bytes > GROUP_ATTACHMENT_BLOB_DOWNLOAD_LIMIT_BYTES)
    throw new GroupAttachmentDownloadError(
      "too_large",
      "This file is too large to download without a save-file picker.",
    );
  let blob: Blob;
  try {
    blob = await readGroupAttachmentBlob(
      {
        roomId: target.roomId,
        messageId: target.messageId,
        ...(target.seq === undefined ? {} : { seq: target.seq }),
        attachmentId: target.attachment.attachmentId,
      },
      {
        maxBytes: GROUP_ATTACHMENT_BLOB_DOWNLOAD_LIMIT_BYTES,
        signal: options.signal,
      },
    );
  } catch (error) {
    if (error instanceof GroupAttachmentTooLargeError)
      throw new GroupAttachmentDownloadError(
        "too_large",
        "This file is too large to download without a save-file picker.",
      );
    throw error;
  }
  (options.saveBlob ?? saveBlobAsDownload)(blob, fileName);
  return "downloaded";
}
