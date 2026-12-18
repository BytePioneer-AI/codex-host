/** Group Chat attachment transfer: Web HTTP uploads and Desktop Host RPC transfer. */
import {
  GROUP_ATTACHMENT_CHUNK_BYTES,
  GROUP_ATTACHMENT_MAX_CONCURRENT_UPLOADS,
  GROUPS_ATTACHMENT_ABORT_METHOD,
  GROUPS_ATTACHMENT_BEGIN_METHOD,
  GROUPS_ATTACHMENT_CLOSE_METHOD,
  GROUPS_ATTACHMENT_FINISH_METHOD,
  GROUPS_ATTACHMENT_OPEN_METHOD,
  GROUPS_ATTACHMENT_READ_METHOD,
  GROUPS_ATTACHMENT_WRITE_METHOD,
  type GroupAttachment,
  type GroupAttachmentUpload,
  type GroupPostAttachment,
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
import { getGroupRpcTransport, GroupRequestError, type GroupRpcTransport } from "./api.ts";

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

/** Bound for whole-object in-memory reads and picker-less fallback downloads; streams are uncapped. */
export const GROUP_ATTACHMENT_BLOB_LIMIT_BYTES = 64 * 1024 * 1024;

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
const GROUP_ATTACHMENT_IMAGE_READ_CONCURRENCY = 2;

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

// Queue entries outlive the composer. Keep cancellation pinned to the issuing Host.
const claimReleases = new WeakMap<GroupPostAttachment, () => void>();

export function releaseQueuedAttachment(attachment: GroupPostAttachment): void {
  claimReleases.get(attachment)?.();
}

async function abortHostAttachmentUpload(
  transport: GroupRpcTransport,
  uploadId: string,
): Promise<void> {
  await transport(GROUPS_ATTACHMENT_ABORT_METHOD, { uploadId });
}

/**
 * Transfer one file over the Host RPC transport pinned before any await. Every write, finish,
 * abort, and claim release stays on that transport: a mid-flight transport swap or removal
 * (e.g. Desktop surface dispose) must not reroute cleanup to HTTP or another Host. Image
 * preparation runs inside the caller's bounded queue so concurrent decoding is also capped.
 */
async function transferViaHost(
  transport: GroupRpcTransport,
  roomId: string,
  rawFile: File,
  signal: AbortSignal | undefined,
): Promise<GroupAttachmentUpload> {
  let uploadId: string | undefined;
  let finished: GroupAttachmentUpload | undefined;
  // One abort per resource id: the abort task before finish, the claim id after it.
  let releasedId: string | undefined;
  const abortCurrent = (): void => {
    const id = finished?.uploadId ?? uploadId;
    if (id === undefined || releasedId === id) return;
    releasedId = id;
    void abortHostAttachmentUpload(transport, id).catch(() => undefined);
  };
  // Stays registered after success: a later cancel releases the finished claim instead of
  // leaking one of the room's two upload slots.
  signal?.addEventListener("abort", abortCurrent, { once: true });
  try {
    throwIfAborted(signal);
    const { file, mime } = await prepareImageForUpload(rawFile);
    throwIfAborted(signal);
    const beginParams: GroupsAttachmentBeginParams = {
      roomId,
      name: file.name.trim() ? file.name : "attachment",
      bytes: file.size,
      ...(mime === undefined ? {} : { mediaType: mime }),
    };
    const begun = await transport<GroupsAttachmentBeginResult>(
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
      const written = await transport<GroupsAttachmentWriteResult>(
        GROUPS_ATTACHMENT_WRITE_METHOD,
        writeParams,
      );
      if (written.offset !== offset + chunk.byteLength)
        throw new Error("Host acknowledged an unexpected attachment offset.");
      offset = written.offset;
    }
    throwIfAborted(signal);
    const finishParams: GroupsAttachmentFinishParams = { uploadId };
    const result = await transport<GroupsAttachmentFinishResult>(
      GROUPS_ATTACHMENT_FINISH_METHOD,
      finishParams,
    );
    finished = result.attachment;
    throwIfAborted(signal);
    claimReleases.set(finished, abortCurrent);
    return finished;
  } catch (error) {
    // Release the current task or claim, even when the signal already fired: the abort
    // listener may have run before `begin` or `finish` returned and could not see the id yet.
    const id = finished?.uploadId ?? uploadId;
    if (id !== undefined && releasedId !== id) {
      releasedId = id;
      await abortHostAttachmentUpload(transport, id).catch(() => undefined);
    }
    throw error;
  }
}

interface QueuedBoundedTask {
  readonly signal: AbortSignal | undefined;
  /** Start the active work; settles the caller's promise and frees one slot when it ends. */
  readonly start: () => void;
  /** Reject the caller's promise because the task never started. */
  readonly cancel: () => void;
  removeAbort: (() => void) | undefined;
  started: boolean;
}

/**
 * One bounded-concurrency queue: queued entries cancel immediately on their signal while
 * started entries answer it themselves. Each queue keeps its own limit and backlog.
 */
function createBoundedTaskQueue(
  limit: number,
): <T>(start: () => Promise<T>, signal: AbortSignal | undefined) => Promise<T> {
  const queue: QueuedBoundedTask[] = [];
  let active = 0;
  const pump = (): void => {
    while (active < limit && queue.length > 0) {
      const task = queue.shift()!;
      if (task.signal?.aborted) {
        task.removeAbort?.();
        task.cancel();
        continue;
      }
      task.started = true;
      task.removeAbort?.();
      task.start();
    }
  };
  return <T>(start: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const task: QueuedBoundedTask = {
        signal,
        started: false,
        removeAbort: undefined,
        start: () => {
          active += 1;
          void start()
            .then(resolve, reject)
            .finally(() => {
              active -= 1;
              pump();
            });
        },
        cancel: () => reject(abortError()),
      };
      const onAbort = (): void => {
        if (task.started) return; // an active task responds to the signal itself
        const index = queue.indexOf(task);
        if (index >= 0) queue.splice(index, 1);
        task.removeAbort?.();
        reject(abortError());
      };
      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
        task.removeAbort = () => signal.removeEventListener("abort", onAbort);
      }
      queue.push(task);
      pump();
    });
}

/** Host uploads and their image preparation share one bounded queue: at most two at a time. */
const runHostUpload = createBoundedTaskQueue(GROUP_ATTACHMENT_MAX_CONCURRENT_UPLOADS);

export async function uploadGroupAttachment(
  roomId: string,
  rawFile: File,
  options?: UploadGroupAttachmentOptions,
): Promise<GroupPostAttachment> {
  throwIfAborted(options?.signal);
  // Pin the transport before the first await: a slow image decode (e.g. HEIC) can outlast a
  // Host swap or removal, and every later write, finish, abort, and claim release must stay
  // on the Host that owns the transfer.
  const transport = getGroupRpcTransport();
  if (transport !== undefined)
    return await runHostUpload(
      () => transferViaHost(transport, roomId, rawFile, options?.signal),
      options?.signal,
    );
  // Web uploads keep local photo preparation and uncancellable HTTP; removal keeps an
  // in-flight request running, as before.
  const { file, mime } = await prepareImageForUpload(rawFile);
  throwIfAborted(options?.signal);
  const params = new URLSearchParams({
    roomId,
    ...(file.name ? { name: file.name } : {}),
    ...(mime ? { imageMediaType: mime } : {}),
  });
  const response = await fetch(`api/codexhost/groups/upload?${params.toString()}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/octet-stream" },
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

async function openGroupAttachmentHandle(
  transport: GroupRpcTransport,
  params: GroupsAttachmentOpenParams,
): Promise<GroupsAttachmentOpenResult> {
  return await transport<GroupsAttachmentOpenResult>(GROUPS_ATTACHMENT_OPEN_METHOD, params);
}

async function readGroupAttachmentHandle(
  transport: GroupRpcTransport,
  handleId: string,
  offset: number,
  length: number,
): Promise<GroupsAttachmentReadResult> {
  const params: GroupsAttachmentReadParams = { handleId, offset, length };
  return await transport<GroupsAttachmentReadResult>(GROUPS_ATTACHMENT_READ_METHOD, params);
}

async function closeGroupAttachmentHandle(
  transport: GroupRpcTransport,
  handleId: string,
): Promise<void> {
  const params: GroupsAttachmentCloseParams = { handleId };
  await transport(GROUPS_ATTACHMENT_CLOSE_METHOD, params);
}

function decodeGroupAttachmentChunk(data: string): Uint8Array {
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data))
    throw new Error("Host returned an invalid attachment chunk.");
  return base64ToBytes(data);
}

export interface GroupAttachmentStreamOptions {
  readonly signal?: AbortSignal | undefined;
  /** Whole-object byte cap; unset means the stream is unbounded (save-file streaming). */
  readonly maxBytes?: number | undefined;
  /** Receives each decoded chunk in order; may be awaited before the next read. */
  readonly onChunk: (chunk: Uint8Array) => Promise<void> | void;
}

/**
 * Stream one managed message attachment through a Host handle in bounded chunks, closing the
 * handle exactly once on completion, error, or cancellation. Blob reads and save-file streaming
 * share it; every call stays on the transport pinned by the caller that opened the handle.
 */
export async function streamGroupAttachment(
  transport: GroupRpcTransport,
  params: GroupsAttachmentOpenParams,
  options: GroupAttachmentStreamOptions,
): Promise<GroupsAttachmentOpenResult> {
  const signal = options.signal;
  throwIfAborted(signal);
  let opened: GroupsAttachmentOpenResult;
  try {
    opened = await openGroupAttachmentHandle(transport, params);
  } catch (error) {
    if (signal?.aborted) throw abortError();
    throw error;
  }
  // One close per handle, shared by the abort listener and the final cleanup.
  let closePromise: Promise<void> | undefined;
  const closeOnce = (): Promise<void> => {
    closePromise ??= closeGroupAttachmentHandle(transport, opened.handleId).catch(() => undefined);
    return closePromise;
  };
  if (signal?.aborted) {
    await closeOnce();
    throw abortError();
  }
  const closeOnAbort = (): void => {
    void closeOnce();
  };
  signal?.addEventListener("abort", closeOnAbort, { once: true });
  if (options.maxBytes !== undefined && opened.bytes > options.maxBytes) {
    signal?.removeEventListener("abort", closeOnAbort);
    await closeOnce();
    throw new GroupAttachmentTooLargeError();
  }
  try {
    let offset = 0;
    while (offset < opened.bytes) {
      throwIfAborted(signal);
      const remaining = opened.bytes - offset;
      let result: GroupsAttachmentReadResult;
      try {
        result = await readGroupAttachmentHandle(
          transport,
          opened.handleId,
          offset,
          Math.min(GROUP_ATTACHMENT_CHUNK_BYTES, remaining),
        );
      } catch (error) {
        if (signal?.aborted) throw abortError();
        throw error;
      }
      throwIfAborted(signal);
      const chunk = decodeGroupAttachmentChunk(result.data);
      if (chunk.byteLength === 0) throw new Error("Host returned an empty attachment chunk.");
      await options.onChunk(chunk);
      offset += chunk.byteLength;
      if (result.eof && offset < opened.bytes)
        throw new Error("Host ended the attachment before its declared size.");
    }
  } finally {
    signal?.removeEventListener("abort", closeOnAbort);
    await closeOnce();
  }
  return opened;
}

/** Load one managed message attachment through its handle; bytes stay out of message JSON. */
export async function readGroupAttachmentBlob(
  transport: GroupRpcTransport,
  params: GroupsAttachmentOpenParams,
  options?: GroupAttachmentBlobOptions,
): Promise<Blob> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const opened = await streamGroupAttachment(transport, params, {
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
    ...(options?.maxBytes === undefined
      ? { maxBytes: GROUP_ATTACHMENT_BLOB_LIMIT_BYTES }
      : { maxBytes: options.maxBytes }),
    onChunk: (chunk) => {
      chunks.push(chunk as Uint8Array<ArrayBuffer>);
    },
  });
  return new Blob(chunks, {
    type: opened.mediaType ?? "application/octet-stream",
  });
}

const runImageRead = createBoundedTaskQueue(GROUP_ATTACHMENT_IMAGE_READ_CONCURRENCY);

/** Read a history image through the bounded, cancellable image queue. */
export function readGroupAttachmentImageBlob(
  params: GroupsAttachmentOpenParams,
  options?: GroupAttachmentBlobOptions,
): Promise<Blob> {
  const transport = getGroupRpcTransport();
  if (transport === undefined) {
    return Promise.reject(new Error("Host attachment reads are unavailable on this surface."));
  }
  return runImageRead(() => readGroupAttachmentBlob(transport, params, options), options?.signal);
}
