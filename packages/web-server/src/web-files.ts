/** Web-owned opaque file bytes and disposable, Session-scoped upload receipts. */
import { randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  AttachmentStoreError,
  WEB_FILE_ATTACHMENT_PREFIX,
  WebFileStore,
  type WebFileRef,
} from "@codexhost/attachments";
import type { DataDir } from "./store.ts";
import { RpcError } from "./transport.ts";
import { WebImages, inspectImage, WEB_IMAGE_LIMITS, type WebImageRef } from "./web-images.ts";

export { WEB_FILE_ATTACHMENT_PREFIX };
export type { WebFileRef };
export const WEB_FILE_INPUT = { enabled: true };
/** Upload response. `file` is the receipt; `nativePath` is not part of it. */
export interface WebUploadResult {
  readonly receiptId: string;
  readonly file: WebFileRef;
  /** Absolute stored path for an ordinary file. Omitted for images. */
  readonly nativePath?: string;
}
export interface SavedFile {
  path: string;
  file: WebFileRef;
  image?: WebImageRef;
}
export interface StagedWebAttachment {
  readonly kind: "image" | "file";
  readonly receiptId: string;
  readonly file: WebFileRef;
  readonly image?: WebImageRef;
}
interface Receipt extends SavedFile {
  sessionId: string;
  hash: string;
  expiresAt: number;
}
function invalid(reason: string, message: string): never {
  throw new RpcError("session/attachment-invalid", message, { reason });
}

export const WEB_FILE_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_WEB_FILE_RECEIPTS = 4_096;

export interface WebFilesOptions {
  readonly now?: () => number;
  readonly maxReceipts?: number;
}

export class WebFiles {
  readonly store: WebFileStore;
  private readonly receipts = new Map<string, Receipt>();
  private readonly now: () => number;
  private readonly maxReceipts: number;
  constructor(
    data: DataDir,
    private readonly images = new WebImages(data),
    options?: WebFilesOptions,
  ) {
    this.store = new WebFileStore(data.root);
    this.now = options?.now ?? Date.now;
    const maxReceipts = options?.maxReceipts ?? DEFAULT_MAX_WEB_FILE_RECEIPTS;
    if (!Number.isSafeInteger(maxReceipts) || maxReceipts < 1) {
      throw new RangeError("maxReceipts must be a positive safe integer");
    }
    this.maxReceipts = maxReceipts;
  }

  get directory(): string {
    return this.store.directory;
  }

  private prune(): void {
    const current = this.now();
    for (const [id, receipt] of this.receipts)
      if (receipt.expiresAt <= current) this.receipts.delete(id);
  }
  private issueReceipt(receipt: Omit<Receipt, "expiresAt">): string {
    this.prune();
    while (this.receipts.size >= this.maxReceipts) {
      const oldest = this.receipts.keys().next().value;
      if (oldest === undefined) break;
      this.receipts.delete(oldest);
    }
    const receiptId = randomUUID();
    this.receipts.set(receiptId, {
      ...receipt,
      expiresAt: this.now() + WEB_FILE_RECEIPT_TTL_MS,
    });
    return receiptId;
  }

  private translate(error: unknown): never {
    if (error instanceof AttachmentStoreError) {
      throw new RpcError(
        error.code,
        error.message,
        error.reason === undefined ? {} : { reason: error.reason },
      );
    }
    throw error;
  }

  async upload(
    sessionId: string,
    chunks: AsyncIterable<Uint8Array>,
    name?: string,
    imageMediaType?: string,
  ): Promise<WebUploadResult> {
    this.prune();
    if (imageMediaType !== undefined) {
      try {
        const parts: Buffer[] = [];
        let length = 0;
        for await (const chunk of chunks) {
          length += chunk.byteLength;
          if (length > WEB_IMAGE_LIMITS.maxImageBytes)
            invalid("IMAGE_TOO_LARGE", "Image exceeds 50 MiB.");
          parts.push(Buffer.from(chunk));
        }
        const image = inspectImage(Buffer.concat(parts), imageMediaType);
        const path = this.images.store(image);
        const file = {
          attachmentId: image.ref.attachmentId,
          name: name || `image.${image.leaf.split(".").at(-1)}`,
          bytes: length,
        };
        const receiptId = this.issueReceipt({
          sessionId,
          path,
          file,
          image: image.ref,
          hash: image.leaf.slice(0, 64),
        });
        return { receiptId, file };
      } catch (error) {
        this.translate(error);
      }
    }
    try {
      const stored = await this.store.storeStream(chunks, name);
      const receiptId = this.issueReceipt({
        sessionId,
        hash: stored.hash,
        path: stored.path,
        file: stored.file,
      });
      // `file` stays the receipt `reference()` returns. The path is only named
      // on this response so the uploader can open the existing preview.
      return { receiptId, file: stored.file, nativePath: stored.path };
    } catch (error) {
      this.translate(error);
    }
  }

  bind(from: string, to: string): void {
    for (const receipt of this.receipts.values())
      if (receipt.sessionId === from) receipt.sessionId = to;
  }
  async resolve(sessionId: string, ids: readonly string[]): Promise<SavedFile[]> {
    this.prune();
    const files: SavedFile[] = [];
    for (const id of ids) {
      const receipt = this.receipts.get(id);
      if (!receipt || receipt.sessionId !== sessionId)
        invalid("FILE_NOT_STAGED", "File was not uploaded for this session; select it again.");
      if (receipt.image) this.images.readBytes(receipt.image.attachmentId);
      else {
        try {
          await this.store.verify(receipt.path, receipt.hash, receipt.file.bytes);
        } catch (error) {
          this.translate(error);
        }
      }
      files.push(receipt);
    }
    return files;
  }
  consume(sessionId: string, ids: readonly string[]): void {
    for (const id of ids)
      if (this.receipts.get(id)?.sessionId === sessionId) this.receipts.delete(id);
  }
  /**
   * Re-issue a session-scoped upload receipt for an already-stored Web image or file path.
   * Canonicalizes the stored path and verifies content integrity before issuing a receipt so
   * corrupted/tampered files fail closed before destructive queue removal.
   */
  async stage(sessionId: string, path: string, name?: string): Promise<StagedWebAttachment> {
    this.prune();
    const imageId = this.images.idForPath(path);
    if (imageId) {
      const image = this.images.readBytes(imageId);
      const canonical = join(this.images.directory, image.leaf);
      const file: WebFileRef = {
        attachmentId: image.ref.attachmentId,
        name: name || `image.${image.leaf.split(".").at(-1)}`,
        bytes: image.ref.bytes,
      };
      const receiptId = this.issueReceipt({
        sessionId,
        path: canonical,
        file,
        image: image.ref,
        hash: image.leaf.slice(0, 64),
      });
      return { kind: "image", receiptId, file, image: image.ref };
    }
    const file = this.store.reference(path);
    if (!file) invalid("FILE_UNAVAILABLE", "The referenced file is unavailable or not Web-owned.");
    const hash = basename(dirname(resolve(path)));
    const canonical = join(this.store.directory, hash, file.name);
    try {
      await this.store.verify(canonical, hash, file.bytes);
    } catch (error) {
      this.translate(error);
    }
    const receiptId = this.issueReceipt({
      sessionId,
      hash,
      path: canonical,
      file,
    });
    return { kind: "file", receiptId, file };
  }
  /** Open an owned `web-file:<sha256>/<encodedName>` object read-only without following symlinks. */
  async openByAttachmentId(attachmentId: string): Promise<
    | {
        readonly handle: FileHandle;
        readonly name: string;
        readonly bytes: number;
      }
    | undefined
  > {
    return this.store.openByAttachmentId(attachmentId);
  }
  /** Only Web-owned paths receive byte metadata; ordinary native files remain references. */
  reference(path: string): WebFileRef | undefined {
    return this.store.reference(path);
  }
}
