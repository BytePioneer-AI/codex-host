/** Room-owned attachment uploads and bounded read handles for Desktop Group Chats. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  GROUP_ATTACHMENT_CHUNK_BYTES,
  GROUP_ATTACHMENT_CLAIM_TTL_MS,
  GROUP_ATTACHMENT_HANDLE_IDLE_TTL_MS,
  GROUP_ATTACHMENT_MAX_CONCURRENT_UPLOADS,
  GROUP_ATTACHMENT_UPLOAD_IDLE_TTL_MS,
  type GroupAttachment,
  type GroupsAttachmentAbortParams,
  type GroupsAttachmentAbortResult,
  type GroupsAttachmentBeginParams,
  type GroupsAttachmentBeginResult,
  type GroupsAttachmentCloseParams,
  type GroupsAttachmentCloseResult,
  type GroupsAttachmentFinishParams,
  type GroupsAttachmentFinishResult,
  type GroupsAttachmentOpenParams,
  type GroupsAttachmentOpenResult,
  type GroupsAttachmentReadParams,
  type GroupsAttachmentReadResult,
  type GroupsAttachmentWriteParams,
  type GroupsAttachmentWriteResult,
  type GroupMessage,
} from "@codexhost/shared-contracts";
import {
  AttachmentStoreError,
  WEB_FILE_ATTACHMENT_PREFIX,
  WEB_IMAGE_ATTACHMENT_PREFIX,
  WEB_IMAGE_LIMITS,
  WebFileStore,
  WebImageStore,
  attachmentUploadsDirectory,
  attachmentsDirectory,
  inspectImage,
  type PreparedImage,
  type WebFileRef,
} from "@codexhost/attachments";
import type { MappingStore } from "@codexhost/mapping-store";
import { DelegationControlError } from "./delegation-types.js";

type AttachmentHostStore = Pick<MappingStore, "getGroupRoom" | "readGroupMessages">;

export interface GroupAttachmentsHostOptions {
  readonly store: AttachmentHostStore;
  /** `<host-data>/web`; the shared layout expected by Web and Host. */
  readonly webDataDirectory: string;
  readonly now?: () => number;
  readonly uploadIdleTtlMs?: number;
  readonly claimTtlMs?: number;
  readonly handleIdleTtlMs?: number;
  readonly sweepIntervalMs?: number;
}

interface UploadTask {
  readonly uploadId: string;
  readonly roomId: string;
  readonly name: string;
  readonly expectedBytes?: number;
  readonly mediaType?: string;
  readonly directory: string;
  readonly path: string;
  fd: FileHandle | undefined;
  offset: number;
  readonly hash: ReturnType<typeof createHash>;
  updatedAt: number;
  queue: Promise<void>;
}

interface Claim {
  readonly roomId: string;
  readonly attachment: GroupAttachment;
  readonly expiresAt: number;
}

interface ReadHandle {
  readonly kind: "image" | "file";
  readonly name: string;
  readonly bytes: number;
  readonly mediaType?: string;
  readonly width?: number;
  readonly height?: number;
  readonly image?: Buffer;
  readonly file?: FileHandle;
  updatedAt: number;
}

const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);
const notFound = (message: string) => new DelegationControlError("THREAD_NOT_FOUND", message);
const busy = (message: string) => new DelegationControlError("THREAD_BUSY", message);
const unsupported = (message: string) => new DelegationControlError("UNSUPPORTED", message);

function translateStorageError(error: unknown): never {
  if (error instanceof AttachmentStoreError) {
    throw new DelegationControlError(
      error.code === "session/attachment-not-found" ? "THREAD_NOT_FOUND" : "INVALID_ARGUMENT",
      error.message,
    );
  }
  throw error;
}

function parseFileHash(attachmentId: string): string | undefined {
  if (!attachmentId.startsWith(WEB_FILE_ATTACHMENT_PREFIX)) return undefined;
  const rest = attachmentId.slice(WEB_FILE_ATTACHMENT_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || rest.indexOf("/", slash + 1) !== -1) return undefined;
  const hash = rest.slice(0, slash);
  return /^[a-f0-9]{64}$/u.test(hash) ? hash : undefined;
}

export class GroupAttachmentsHost {
  readonly #store: AttachmentHostStore;
  readonly #webDataDirectory: string;
  readonly #files: WebFileStore;
  readonly #images: WebImageStore;
  readonly #uploadsDirectory: string;
  readonly #now: () => number;
  readonly #uploadIdleTtlMs: number;
  readonly #claimTtlMs: number;
  readonly #handleIdleTtlMs: number;
  readonly #uploads = new Map<string, UploadTask>();
  readonly #claims = new Map<string, Claim>();
  readonly #handles = new Map<string, ReadHandle>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: GroupAttachmentsHostOptions) {
    this.#store = options.store;
    this.#webDataDirectory = options.webDataDirectory;
    this.#files = new WebFileStore(options.webDataDirectory);
    this.#images = new WebImageStore(options.webDataDirectory);
    this.#uploadsDirectory = attachmentUploadsDirectory(options.webDataDirectory);
    this.#now = options.now ?? Date.now;
    this.#uploadIdleTtlMs = options.uploadIdleTtlMs ?? GROUP_ATTACHMENT_UPLOAD_IDLE_TTL_MS;
    this.#claimTtlMs = options.claimTtlMs ?? GROUP_ATTACHMENT_CLAIM_TTL_MS;
    this.#handleIdleTtlMs = options.handleIdleTtlMs ?? GROUP_ATTACHMENT_HANDLE_IDLE_TTL_MS;
    const interval = options.sweepIntervalMs ?? 30_000;
    if (interval > 0) {
      this.#timer = setInterval(() => void this.sweep(), interval);
      this.#timer.unref?.();
    }
    void this.#removeStaleUploadDirectories();
  }

  /** `<host-data>/web/attachments` is the default shared Web/Host storage layout. */
  get attachmentsDirectory(): string {
    return attachmentsDirectory(this.#webDataDirectory);
  }

  /** Start a room-scoped upload task. At most two uploads may be active per room. */
  async begin(params: GroupsAttachmentBeginParams): Promise<GroupsAttachmentBeginResult> {
    await this.sweep();
    if (this.#closed) throw notFound("The Group Chat attachment owner is closed.");
    if (params.roomId.startsWith("remote:"))
      throw unsupported("Remote Group Chat attachments are not supported.");
    const room = await this.#store.getGroupRoom(params.roomId);
    if (!room) throw notFound("Group room not found.");
    const active = [...this.#uploads.values()].filter(
      (task) => task.roomId === params.roomId,
    ).length;
    if (active >= GROUP_ATTACHMENT_MAX_CONCURRENT_UPLOADS)
      throw busy("At most two Group Chat attachments can upload at once.");
    const uploadId = randomUUID();
    const directory = join(this.#uploadsDirectory, uploadId);
    const path = join(directory, "upload");
    const task: UploadTask = {
      uploadId,
      roomId: params.roomId,
      name: params.name,
      ...(params.bytes === undefined ? {} : { expectedBytes: params.bytes }),
      ...(params.mediaType === undefined ? {} : { mediaType: params.mediaType }),
      directory,
      path,
      fd: undefined,
      offset: 0,
      hash: createHash("sha256"),
      updatedAt: this.#now(),
      queue: Promise.resolve(),
    };
    // Reserve the slot before filesystem awaits so concurrent begins honor the limit.
    this.#uploads.set(uploadId, task);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      task.fd = await open(path, "wx", 0o600);
    } catch (error) {
      this.#uploads.delete(uploadId);
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    return { uploadId, chunkBytes: GROUP_ATTACHMENT_CHUNK_BYTES };
  }

  /** Append one raw 256 KiB chunk encoded as canonical base64, strictly in order. */
  async write(params: GroupsAttachmentWriteParams): Promise<GroupsAttachmentWriteResult> {
    await this.sweep();
    const task = this.#uploads.get(params.uploadId);
    if (!task) throw notFound("The Group Chat attachment upload is no longer available.");
    const run = this.#enqueueUpload(task, async () => {
      if (this.#uploads.get(task.uploadId) !== task)
        throw notFound("The Group Chat attachment upload is no longer available.");
      if (task.offset !== params.offset)
        throw invalid("Attachment chunks must be uploaded in order.");
      if (params.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(params.data))
        throw invalid("Attachment chunks must use canonical base64.");
      const bytes = Buffer.from(params.data, "base64");
      if (bytes.toString("base64") !== params.data)
        throw invalid("Attachment chunks must use canonical base64.");
      if (bytes.length === 0) throw invalid("Attachment chunks cannot be empty.");
      if (bytes.length > GROUP_ATTACHMENT_CHUNK_BYTES)
        throw invalid("Attachment chunks exceed 256 KiB.");
      if (task.expectedBytes !== undefined && task.offset + bytes.length > task.expectedBytes)
        throw invalid("Attachment upload exceeds its declared size.");
      const fd = task.fd;
      if (!fd) throw invalid("Attachment upload is not ready.");
      try {
        let written = 0;
        while (written < bytes.length) {
          const result = await fd.write(
            bytes,
            written,
            bytes.length - written,
            task.offset + written,
          );
          if (!result.bytesWritten) throw new Error("Attachment write made no progress");
          written += result.bytesWritten;
        }
      } catch (error) {
        await this.#discardUpload(task);
        throw error;
      }
      task.hash.update(bytes);
      task.offset += bytes.length;
      task.updatedAt = this.#now();
      return { offset: task.offset };
    });
    return await run;
  }

  /** Finalize an upload into the shared immutable store and mint a room-bound claim. */
  async finish(params: GroupsAttachmentFinishParams): Promise<GroupsAttachmentFinishResult> {
    await this.sweep();
    const task = this.#uploads.get(params.uploadId);
    if (!task) throw notFound("The Group Chat attachment upload is no longer available.");
    try {
      return await this.#enqueueUpload(task, async () => await this.#finishTask(task));
    } catch (error) {
      await this.#discardUpload(task);
      throw error;
    }
  }

  /** Release a temporary upload or an unused finished claim. */
  async abort(params: GroupsAttachmentAbortParams): Promise<GroupsAttachmentAbortResult> {
    await this.sweep();
    const task = this.#uploads.get(params.uploadId);
    if (task) {
      await this.#enqueueUpload(task, async () => {
        await this.#discardUpload(task);
      });
      return {};
    }
    this.#claims.delete(params.uploadId);
    return {};
  }

  async open(params: GroupsAttachmentOpenParams): Promise<GroupsAttachmentOpenResult> {
    await this.sweep();
    if (params.roomId.startsWith("remote:"))
      throw unsupported("Remote Group Chat attachments are not supported.");
    const message = await this.#findMessage(params);
    const attachment = message.attachments?.find(
      (item) => item.attachmentId === params.attachmentId,
    );
    if (!attachment) throw notFound("The Group Chat attachment is no longer part of this message.");
    const isImage = params.attachmentId.startsWith(WEB_IMAGE_ATTACHMENT_PREFIX);
    const isFile = params.attachmentId.startsWith(WEB_FILE_ATTACHMENT_PREFIX);
    if (!isImage && !isFile) throw invalid("Group Chat attachments must use managed IDs.");
    if ((isImage && attachment.kind !== "image") || (isFile && attachment.kind !== "file"))
      throw invalid("The Group Chat attachment kind does not match its managed ID.");

    if (isImage) {
      let image: PreparedImage;
      try {
        image = this.#images.read(params.attachmentId);
      } catch (error) {
        translateStorageError(error);
      }
      const handleId = randomUUID();
      this.#handles.set(handleId, {
        kind: "image",
        name: attachment.name,
        bytes: image.bytes.byteLength,
        mediaType: image.ref.mediaType,
        width: image.ref.width,
        height: image.ref.height,
        image: image.bytes,
        updatedAt: this.#now(),
      });
      return {
        handleId,
        kind: "image",
        name: attachment.name,
        bytes: image.bytes.byteLength,
        mediaType: image.ref.mediaType,
        width: image.ref.width,
        height: image.ref.height,
      };
    }

    const hash = parseFileHash(params.attachmentId);
    if (!hash) throw invalid("Invalid managed file attachment.");
    const opened = await this.#files.openByAttachmentId(params.attachmentId);
    if (!opened) throw notFound("The Group Chat attachment is unavailable.");
    try {
      await this.#files.verifyOpened(opened.handle, hash, opened.bytes);
    } catch (error) {
      await opened.handle.close().catch(() => undefined);
      translateStorageError(error);
    }
    const handleId = randomUUID();
    this.#handles.set(handleId, {
      kind: "file",
      name: attachment.name,
      bytes: opened.bytes,
      ...(attachment.mediaType === undefined ? {} : { mediaType: attachment.mediaType }),
      file: opened.handle,
      updatedAt: this.#now(),
    });
    return {
      handleId,
      kind: "file",
      name: attachment.name,
      bytes: opened.bytes,
      ...(attachment.mediaType === undefined ? {} : { mediaType: attachment.mediaType }),
    };
  }

  async read(params: GroupsAttachmentReadParams): Promise<GroupsAttachmentReadResult> {
    await this.sweep();
    const handle = this.#handles.get(params.handleId);
    if (!handle) throw notFound("The Group Chat attachment read handle is no longer available.");
    if (params.offset > handle.bytes) throw invalid("Attachment read offset is out of range.");
    let data: Buffer;
    if (handle.kind === "image") {
      data = handle.image!.subarray(params.offset, params.offset + params.length);
    } else {
      const buffer = Buffer.allocUnsafe(params.length);
      const { bytesRead } = await handle.file!.read(buffer, 0, params.length, params.offset);
      data = buffer.subarray(0, bytesRead);
    }
    handle.updatedAt = this.#now();
    return {
      offset: params.offset,
      data: data.toString("base64"),
      eof: params.offset + data.byteLength >= handle.bytes,
    };
  }

  async close(params: GroupsAttachmentCloseParams): Promise<GroupsAttachmentCloseResult> {
    await this.sweep();
    const handle = this.#handles.get(params.handleId);
    if (handle) {
      this.#handles.delete(params.handleId);
      await handle.file?.close().catch(() => undefined);
    }
    return {};
  }

  /** Resolve Host-issued claims into the actual stored attachment, never the client path. */
  resolvePostAttachments(
    roomId: string,
    attachments: readonly GroupAttachment[] | undefined,
  ): { readonly attachments: readonly GroupAttachment[] | undefined; readonly claimIds: string[] } {
    if (!attachments) return { attachments: undefined, claimIds: [] };
    const resolved: GroupAttachment[] = [];
    const claimIds: string[] = [];
    for (const attachment of attachments) {
      if (attachment.uploadId === undefined) {
        resolved.push(attachment);
        continue;
      }
      const claim = this.#claims.get(attachment.uploadId);
      if (!claim || claim.roomId !== roomId || claim.expiresAt <= this.#now())
        throw invalid(
          "One or more uploaded Group Chat attachments expired or are no longer available. Remove them and select the files again to resend.",
        );
      resolved.push(claim.attachment);
      claimIds.push(attachment.uploadId);
    }
    return { attachments: resolved, claimIds };
  }

  commitPostedAttachments(claimIds: readonly string[]): void {
    for (const id of claimIds) this.#claims.delete(id);
  }

  /** Drop expired temporary uploads, finished claims, and open read handles. */
  async sweep(): Promise<void> {
    const now = this.#now();
    for (const [id, claim] of this.#claims) {
      if (claim.expiresAt <= now) this.#claims.delete(id);
    }
    for (const [id, handle] of this.#handles) {
      if (handle.updatedAt + this.#handleIdleTtlMs > now) continue;
      this.#handles.delete(id);
      await handle.file?.close().catch(() => undefined);
    }
    for (const task of [...this.#uploads.values()]) {
      if (task.updatedAt + this.#uploadIdleTtlMs > now) continue;
      await this.#enqueueUpload(task, async () => {
        await this.#discardUpload(task);
      });
    }
  }

  async dispose(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    for (const handle of this.#handles.values()) {
      await handle.file?.close().catch(() => undefined);
    }
    this.#handles.clear();
    this.#claims.clear();
    for (const task of [...this.#uploads.values()]) {
      await this.#discardUpload(task);
    }
    await this.#removeStaleUploadDirectories();
  }

  #enqueueUpload<T>(task: UploadTask, work: () => Promise<T>): Promise<T> {
    const run = task.queue.then(work);
    task.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #finishTask(task: UploadTask): Promise<GroupsAttachmentFinishResult> {
    if (this.#uploads.get(task.uploadId) !== task)
      throw notFound("The Group Chat attachment upload is no longer available.");
    if (task.expectedBytes !== undefined && task.offset !== task.expectedBytes)
      throw invalid("Attachment upload did not match its declared size.");
    await task.fd?.close();
    task.fd = undefined;
    const hash = task.hash.digest("hex");
    const isImage =
      task.mediaType !== undefined && WEB_IMAGE_LIMITS.mediaTypes.includes(task.mediaType);
    let attachment: GroupAttachment;
    if (isImage) {
      if (task.offset > WEB_IMAGE_LIMITS.maxImageBytes) throw invalid("Image exceeds 50 MiB.");
      let bytes: Buffer;
      try {
        bytes = await readFile(task.path);
      } catch {
        throw notFound("The uploaded image is unavailable.");
      }
      let image: PreparedImage;
      try {
        image = inspectImage(bytes, task.mediaType);
      } catch (error) {
        translateStorageError(error);
      }
      let path: string;
      try {
        path = this.#images.store(image);
      } catch (error) {
        translateStorageError(error);
      }
      attachment = {
        kind: "image",
        attachmentId: image.ref.attachmentId,
        name: task.name || `image.${image.leaf.split(".").at(-1)}`,
        path,
        bytes: image.ref.bytes,
        mediaType: image.ref.mediaType,
        width: image.ref.width,
        height: image.ref.height,
      };
    } else {
      let stored: { readonly path: string; readonly file: WebFileRef };
      try {
        stored = await this.#files.commitFile(task.path, hash, task.offset, task.name);
      } catch (error) {
        translateStorageError(error);
      }
      attachment = {
        kind: "file",
        attachmentId: stored.file.attachmentId,
        name: stored.file.name,
        path: stored.path,
        bytes: stored.file.bytes,
      };
    }
    const claimId = randomUUID();
    this.#claims.set(claimId, {
      roomId: task.roomId,
      attachment,
      expiresAt: this.#now() + this.#claimTtlMs,
    });
    this.#uploads.delete(task.uploadId);
    await rm(task.directory, { recursive: true, force: true }).catch(() => undefined);
    return { attachment: { ...attachment, uploadId: claimId } };
  }

  async #discardUpload(task: UploadTask): Promise<void> {
    if (this.#uploads.get(task.uploadId) === task) this.#uploads.delete(task.uploadId);
    await task.fd?.close().catch(() => undefined);
    task.fd = undefined;
    await rm(task.directory, { recursive: true, force: true }).catch(() => undefined);
  }

  async #findMessage(params: GroupsAttachmentOpenParams): Promise<GroupMessage> {
    const room = await this.#store.getGroupRoom(params.roomId);
    if (!room) throw notFound("Group room not found.");
    if (params.seq !== undefined) {
      const result = await this.#store.readGroupMessages(params.roomId, {
        fromSeq: params.seq,
        toSeq: params.seq,
        limit: 1,
      });
      const message = result.messages.find((item) => item.messageId === params.messageId);
      if (message) return message;
      throw notFound("The Group Chat message is no longer available.");
    }
    let beforeSeq = room.lastSeq + 1;
    while (beforeSeq > 1) {
      const page = await this.#store.readGroupMessages(params.roomId, {
        beforeSeq,
        limit: 200,
      });
      const message = page.messages.find((item) => item.messageId === params.messageId);
      if (message) return message;
      if (!page.hasMore || page.messages.length === 0) break;
      beforeSeq = page.messages[0]!.seq;
    }
    throw notFound("The Group Chat message is no longer available.");
  }

  async #removeStaleUploadDirectories(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.#uploadsDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      return;
    }
    const now = this.#now();
    for (const entry of entries) {
      if (this.#uploads.has(entry)) continue;
      const path = join(this.#uploadsDirectory, entry);
      try {
        const info = await stat(path);
        if (now - info.mtimeMs > this.#uploadIdleTtlMs)
          await rm(path, { recursive: true, force: true });
      } catch {
        // Another upload or cleanup may have removed this directory first.
      }
    }
  }
}
