/** Group Chat attachment transfer: Web HTTP uploads and Desktop Host RPC transfer. */
import {
  GROUP_ATTACHMENT_BLOB_DOWNLOAD_LIMIT_BYTES,
  GROUPS_ATTACHMENT_ABORT_METHOD,
  GROUPS_ATTACHMENT_BEGIN_METHOD,
  GROUPS_ATTACHMENT_CLOSE_METHOD,
  GROUPS_ATTACHMENT_FINISH_METHOD,
  GROUPS_ATTACHMENT_OPEN_METHOD,
  GROUPS_ATTACHMENT_READ_METHOD,
  GROUPS_ATTACHMENT_WRITE_METHOD,
  type GroupAttachment,
  type GroupsAttachmentBeginParams,
  type GroupsAttachmentBeginResult,
  type GroupsAttachmentCloseParams,
  type GroupsAttachmentFinishParams,
  type GroupsAttachmentFinishResult,
  type GroupsAttachmentOpenParams,
  type GroupsAttachmentOpenResult,
  type GroupsAttachmentReadParams,
  type GroupsAttachmentReadResult,
  type GroupsAttachmentWriteParams,
  type GroupsAttachmentWriteResult,
} from "@codexhost/shared-contracts";
import { groupCall, GroupRequestError, hasCustomGroupRpcTransport } from "./api.ts";

const UPLOAD_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const IMAGE_EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const MOBILE_PHOTO_MAX_EDGE = 2048;
const MOBILE_PHOTO_COMPRESS_BYTES = 1.5 * 1024 * 1024;

export class GroupAttachmentTooLargeError extends Error {
  constructor() {
    super("This attachment is too large to load in memory.");
    this.name = "GroupAttachmentTooLargeError";
  }
}

export interface UploadGroupAttachmentOptions {
  readonly signal?: AbortSignal | undefined;
}

export interface GroupAttachmentBlobOptions {
  readonly maxBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Bound concurrent historical-image reads so one long timeline cannot swamp the Host. */
export const GROUP_ATTACHMENT_IMAGE_READ_CONCURRENCY = 2;

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

function resolveImageMime(file: File): string | undefined {
  const raw = file.type.trim().toLowerCase();
  if (raw === "image/jpg") return "image/jpeg";
  if (UPLOAD_IMAGE_MIMES.has(raw)) return raw;
  const extMatch = /\.[^.\s]+$/u.exec(file.name.toLowerCase());
  if (extMatch) return IMAGE_EXT_TO_MIME[extMatch[0]];
  return undefined;
}

async function prepareImageForUpload(
  file: File,
): Promise<{ readonly file: File; readonly mime?: string }> {
  const rawType = file.type.trim().toLowerCase();
  const knownMime = resolveImageMime(file);
  const isConvertible =
    rawType === "image/heic" ||
    rawType === "image/heif" ||
    /\.(?:heic|heif)$/iu.test(file.name) ||
    ((knownMime === "image/jpeg" || knownMime === "image/png" || knownMime === "image/webp") &&
      file.size > MOBILE_PHOTO_COMPRESS_BYTES);

  if (!isConvertible || typeof createImageBitmap !== "function") {
    return knownMime ? { file, mime: knownMime } : { file };
  }
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MOBILE_PHOTO_MAX_EDGE / Math.max(bitmap.width, bitmap.height, 1));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return knownMime ? { file, mime: knownMime } : { file };
    ctx.drawImage(bitmap, 0, 0, width, height);
    const targetMime = knownMime === "image/png" ? "image/png" : "image/jpeg";
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, targetMime, targetMime === "image/jpeg" ? 0.85 : undefined),
    );
    canvas.width = 0;
    canvas.height = 0;
    if (!blob || blob.size === 0 || (knownMime !== undefined && blob.size >= file.size)) {
      return knownMime ? { file, mime: knownMime } : { file };
    }
    const nextExt = targetMime === "image/png" ? ".png" : ".jpg";
    const nextName = file.name
      ? `${file.name.replace(/\.[^.]*$/u, "")}${nextExt}`
      : `photo${nextExt}`;
    return {
      file: new File([blob], nextName, { type: targetMime, lastModified: file.lastModified }),
      mime: targetMime,
    };
  } catch {
    return knownMime ? { file, mime: knownMime } : { file };
  } finally {
    bitmap?.close();
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary);
}

function base64ToBytes(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function uploadViaHost(
  roomId: string,
  file: File,
  mime: string | undefined,
  signal: AbortSignal | undefined,
): Promise<GroupAttachment> {
  let uploadId: string | undefined;
  let finished: GroupAttachment | undefined;
  const abortCurrent = (): void => {
    const id = finished?.uploadId ?? uploadId;
    if (id !== undefined) void abortGroupAttachmentUpload(id).catch(() => undefined);
  };
  signal?.addEventListener("abort", abortCurrent, { once: true });
  try {
    throwIfAborted(signal);
    const beginParams: GroupsAttachmentBeginParams = {
      roomId,
      name: file.name || "attachment",
      bytes: file.size,
      ...(mime === undefined ? {} : { mediaType: mime }),
    };
    const begun = await groupCall<GroupsAttachmentBeginResult>(
      GROUPS_ATTACHMENT_BEGIN_METHOD,
      beginParams,
    );
    uploadId = begun.uploadId;
    if (!Number.isSafeInteger(begun.chunkBytes) || begun.chunkBytes < 1)
      throw new Error("Host returned an invalid attachment chunk size.");
    throwIfAborted(signal);
    let offset = 0;
    while (offset < file.size) {
      const chunk = new Uint8Array(
        await file.slice(offset, offset + begun.chunkBytes).arrayBuffer(),
      );
      if (chunk.byteLength < 1) break;
      throwIfAborted(signal);
      const writeParams: GroupsAttachmentWriteParams = {
        uploadId,
        offset,
        data: bytesToBase64(chunk),
      };
      const written = await groupCall<GroupsAttachmentWriteResult>(
        GROUPS_ATTACHMENT_WRITE_METHOD,
        writeParams,
      );
      if (written.offset !== offset + chunk.byteLength)
        throw new Error("Host acknowledged an unexpected attachment offset.");
      offset = written.offset;
    }
    throwIfAborted(signal);
    const finishParams: GroupsAttachmentFinishParams = { uploadId };
    const result = await groupCall<GroupsAttachmentFinishResult>(
      GROUPS_ATTACHMENT_FINISH_METHOD,
      finishParams,
    );
    finished = result.attachment;
    if (signal?.aborted) {
      await abortGroupAttachmentUpload(finished.uploadId ?? uploadId).catch(() => undefined);
      throwIfAborted(signal);
    }
    return finished;
  } catch (error) {
    if (!signal?.aborted) {
      const id = finished?.uploadId ?? uploadId;
      if (id !== undefined) await abortGroupAttachmentUpload(id).catch(() => undefined);
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abortCurrent);
  }
}

export async function uploadGroupAttachment(
  roomId: string,
  rawFile: File,
  options?: UploadGroupAttachmentOptions,
): Promise<GroupAttachment> {
  throwIfAborted(options?.signal);
  const { file, mime } = await prepareImageForUpload(rawFile);
  throwIfAborted(options?.signal);
  if (hasCustomGroupRpcTransport()) return await uploadViaHost(roomId, file, mime, options?.signal);
  const params = new URLSearchParams({
    roomId,
    ...(file.name ? { name: file.name } : {}),
    ...(mime ? { imageMediaType: mime } : {}),
  });
  const response = await fetch(`api/codexhost/groups/upload?${params.toString()}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/octet-stream" },
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
    body: file,
  });
  const body = (await response.json().catch(() => null)) as
    | { ok: true; value: GroupAttachment }
    | { ok: false; error?: { message?: string; code?: string } }
    | null;
  if (!response.ok || !body || !body.ok) {
    throw new GroupRequestError(
      body && !body.ok && body.error?.message
        ? body.error.message
        : `HTTP ${String(response.status)}`,
      body && !body.ok && body.error?.code ? body.error.code : "upload",
    );
  }
  return body.value;
}

export async function abortGroupAttachmentUpload(uploadId: string): Promise<void> {
  if (!hasCustomGroupRpcTransport()) return;
  await groupCall(GROUPS_ATTACHMENT_ABORT_METHOD, { uploadId });
}

export async function openGroupAttachmentHandle(
  params: GroupsAttachmentOpenParams,
): Promise<GroupsAttachmentOpenResult> {
  return await groupCall<GroupsAttachmentOpenResult>(GROUPS_ATTACHMENT_OPEN_METHOD, params);
}

export async function readGroupAttachmentHandle(
  handleId: string,
  offset: number,
  length: number,
): Promise<GroupsAttachmentReadResult> {
  const params: GroupsAttachmentReadParams = { handleId, offset, length };
  return await groupCall<GroupsAttachmentReadResult>(GROUPS_ATTACHMENT_READ_METHOD, params);
}

export async function closeGroupAttachmentHandle(handleId: string): Promise<void> {
  const params: GroupsAttachmentCloseParams = { handleId };
  await groupCall(GROUPS_ATTACHMENT_CLOSE_METHOD, params);
}

export function decodeGroupAttachmentChunk(data: string): Uint8Array {
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data))
    throw new Error("Host returned an invalid attachment chunk.");
  return base64ToBytes(data);
}

/** Load one managed message attachment through its handle; bytes stay out of message JSON. */
export async function readGroupAttachmentBlob(
  params: GroupsAttachmentOpenParams,
  options?: GroupAttachmentBlobOptions,
): Promise<Blob> {
  const signal = options?.signal;
  const maxBytes = options?.maxBytes ?? GROUP_ATTACHMENT_BLOB_DOWNLOAD_LIMIT_BYTES;
  throwIfAborted(signal);
  let opened: GroupsAttachmentOpenResult;
  try {
    opened = await openGroupAttachmentHandle(params);
  } catch (error) {
    if (signal?.aborted) throw abortError();
    throw error;
  }
  if (signal?.aborted) {
    await closeGroupAttachmentHandle(opened.handleId).catch(() => undefined);
    throw abortError();
  }
  const closeOnAbort = (): void => {
    void closeGroupAttachmentHandle(opened.handleId).catch(() => undefined);
  };
  signal?.addEventListener("abort", closeOnAbort, { once: true });
  if (opened.bytes > maxBytes) {
    signal?.removeEventListener("abort", closeOnAbort);
    await closeGroupAttachmentHandle(opened.handleId).catch(() => undefined);
    throw new GroupAttachmentTooLargeError();
  }
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  try {
    while (offset < opened.bytes) {
      throwIfAborted(signal);
      const remaining = opened.bytes - offset;
      let result: GroupsAttachmentReadResult;
      try {
        result = await readGroupAttachmentHandle(
          opened.handleId,
          offset,
          Math.min(256 * 1024, remaining),
        );
      } catch (error) {
        if (signal?.aborted) throw abortError();
        throw error;
      }
      throwIfAborted(signal);
      const chunk = decodeGroupAttachmentChunk(result.data);
      if (chunk.byteLength === 0) throw new Error("Host returned an empty attachment chunk.");
      chunks.push(chunk as Uint8Array<ArrayBuffer>);
      offset += chunk.byteLength;
      if (result.eof && offset < opened.bytes)
        throw new Error("Host ended the attachment before its declared size.");
    }
  } finally {
    signal?.removeEventListener("abort", closeOnAbort);
    await closeGroupAttachmentHandle(opened.handleId).catch(() => undefined);
  }
  return new Blob(chunks, {
    type: opened.mediaType ?? "application/octet-stream",
  });
}

interface QueuedImageRead {
  readonly params: GroupsAttachmentOpenParams;
  readonly options: GroupAttachmentBlobOptions | undefined;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (blob: Blob) => void;
  readonly reject: (error: unknown) => void;
  removeAbort: (() => void) | undefined;
  started: boolean;
}

const queuedImageReads: QueuedImageRead[] = [];
let activeImageReads = 0;

function pumpImageReads(): void {
  while (
    activeImageReads < GROUP_ATTACHMENT_IMAGE_READ_CONCURRENCY &&
    queuedImageReads.length > 0
  ) {
    const task = queuedImageReads.shift()!;
    if (task.signal?.aborted) {
      task.removeAbort?.();
      task.reject(abortError());
      continue;
    }
    task.started = true;
    activeImageReads += 1;
    task.removeAbort?.();
    void readGroupAttachmentBlob(task.params, task.options)
      .then(task.resolve, task.reject)
      .finally(() => {
        activeImageReads -= 1;
        pumpImageReads();
      });
  }
}

/** Read a history image through the bounded, cancellable image queue. */
export function readGroupAttachmentImageBlob(
  params: GroupsAttachmentOpenParams,
  options?: GroupAttachmentBlobOptions,
): Promise<Blob> {
  const signal = options?.signal;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const task: QueuedImageRead = {
      params,
      options,
      signal,
      resolve,
      reject,
      started: false,
      removeAbort: undefined,
    };
    const onAbort = (): void => {
      if (task.started) return;
      const index = queuedImageReads.indexOf(task);
      if (index >= 0) queuedImageReads.splice(index, 1);
      task.removeAbort?.();
      reject(abortError());
    };
    if (signal !== undefined) {
      signal.addEventListener("abort", onAbort, { once: true });
      task.removeAbort = () => signal.removeEventListener("abort", onAbort);
    }
    queuedImageReads.push(task);
    pumpImageReads();
  });
}
