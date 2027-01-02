/** Disposable native attachment presentation. CH history owns references; local files own bytes. */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { stat as statAsync } from "node:fs/promises";
import { basename, resolve, isAbsolute } from "node:path";
import {
  imagePath,
  localImagePath,
  nativeUserInput,
  type NativeImage,
  type NativeImageSource,
} from "./native-user-input.ts";
import {
  type WebImages,
  inspectImage,
  isReadableLocalImagePath,
  normalizeLocalImagePath,
  readImageFile,
  readImageFileAsync,
  WEB_IMAGE_LIMITS,
  type WebImageRef,
} from "./web-images.ts";
import { imageViewProjectionKey, type ChThreadView, type ChTurn } from "./ch-thread-view.ts";
import { readCodexRolloutImages, type RolloutImageMatch } from "./codex-rollout-images.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import { deferredAttachment, DEFERRED_IMAGE_PREFIX, readDeferredImage } from "./deferred-images.ts";
import type { WebFiles } from "./web-files.ts";
import type { WireEvent } from "./session-log.ts";
import {
  GENERATED_IMAGE_PREFIX,
  readGeneratedImage,
  readGeneratedImageBytes,
} from "./generated-images.ts";
import { RpcError } from "./transport.ts";

export interface AuthorizedImageRef extends WebImageRef {
  name: string;
  /** Captured at projection time, never supplied by the browser during a read. */
  fingerprint?: string;
  /** Original intrinsic dimensions when serving a resized thumbnail representation. */
  originalDimensions?: { readonly width: number; readonly height: number };
}

export interface AuthorizedBinaryAttachment<Ref extends WebImageRef = AuthorizedImageRef> {
  readonly attachment: Ref;
  readonly bytes: Buffer;
  readonly etag?: string;
  readonly previewKind?: "thumbnail";
  readonly fromRemotePeer?: boolean;
  readonly notModified?: boolean;
}

type ImageRef = AuthorizedImageRef;
function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function unavailable(): never {
  throw new RpcError("session/attachment-not-found", "The referenced image is unavailable.");
}

interface CachedPathInspection {
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ref: WebImageRef;
  fingerprint: string;
}

const MAX_INSPECTED_PATHS = 256;
const MAX_ROLLOUT_IMAGE_REFS = 2048;
const PREWARM_CONCURRENCY = 4;

function statMatchesInspection(
  info: { isFile(): boolean; ino: number; mtimeMs: number; ctimeMs: number; size: number },
  cached: CachedPathInspection,
): boolean {
  return (
    info.isFile() &&
    info.ino === cached.ino &&
    info.mtimeMs === cached.mtimeMs &&
    info.ctimeMs === cached.ctimeMs &&
    info.size === cached.size
  );
}

export class ChAttachments {
  private readonly viewedImages = new Map<string, { ref: ImageRef; bytes: Buffer }>();
  private viewedImageBytes = 0;
  private readonly rolloutImageRefs = new Map<string, ImageRef>();
  private readonly inspectedPaths = new Map<string, CachedPathInspection>();
  private readonly freshPrewarmedPaths = new Map<string, CachedPathInspection>();

  constructor(
    private readonly images: WebImages,
    private readonly files?: WebFiles,
    private readonly nativeViewCwd?: (threadId: string) => string | undefined,
    private readonly nativeRolloutPath?: (threadId: string) => string | undefined,
    private readonly host?: ChHostClient,
  ) {}

  private rememberRolloutImageRef(ref: ImageRef): void {
    this.rolloutImageRefs.delete(ref.attachmentId);
    this.rolloutImageRefs.set(ref.attachmentId, ref);
    if (this.rolloutImageRefs.size > MAX_ROLLOUT_IMAGE_REFS) {
      const oldest = this.rolloutImageRefs.keys().next().value;
      if (oldest !== undefined) this.rolloutImageRefs.delete(oldest);
    }
  }

  private rememberInspectedPath(path: string, entry: CachedPathInspection): void {
    this.inspectedPaths.delete(path);
    this.inspectedPaths.set(path, entry);
    if (this.inspectedPaths.size > MAX_INSPECTED_PATHS) {
      const oldest = this.inspectedPaths.keys().next().value;
      if (oldest !== undefined) this.inspectedPaths.delete(oldest);
    }
  }

  private rememberFreshPrewarmedPath(path: string, entry: CachedPathInspection): void {
    this.freshPrewarmedPaths.delete(path);
    this.freshPrewarmedPaths.set(path, entry);
    if (this.freshPrewarmedPaths.size > MAX_INSPECTED_PATHS) {
      const oldest = this.freshPrewarmedPaths.keys().next().value;
      if (oldest !== undefined) this.freshPrewarmedPaths.delete(oldest);
    }
  }

  private invalidatePathCache(path: string): void {
    this.freshPrewarmedPaths.delete(path);
    this.inspectedPaths.delete(path);
  }

  private async bytesAsync(
    source: NativeImageSource,
    nativeViewCwd?: string,
  ): Promise<ReturnType<typeof inspectImage>> {
    const path = imagePath(source);
    if (path !== undefined) {
      const owned = this.images.idForPath(path);
      if (owned) return this.images.readBytes(owned);
      return inspectImage(await readImageFileAsync(path, { nativeViewCwd }));
    }
    return this.bytes(source);
  }

  /** Create a per-thread prewarmer that tracks already-seen image references across refreshes. */
  createPrewarmer(
    threadId: string,
    useRollout: boolean,
  ): (turns: readonly ChTurn[], rolloutPath?: string) => Promise<void> {
    const prewarmedCompletedTurns = new Set<string>();
    const prewarmedKeys = new Set<string>();
    return (turns, rolloutPath) => {
      const deltaTurns: ChTurn[] = [];
      for (const turn of turns) {
        const isFinished = turn.status !== "inProgress" && turn.status !== "running";
        if (isFinished && prewarmedCompletedTurns.has(turn.id)) continue;
        const newItems: ChTurn["items"] = [];
        for (const item of turn.items) {
          if (item.type === "userMessage" && Array.isArray(item.content)) {
            let hasUnseen = false;
            for (const part of nativeUserInput(item.content)) {
              if (part.type !== "nativeImage") continue;
              const path = imagePath(part.source);
              if (!path) continue;
              const key = `user:${path}`;
              if (!prewarmedKeys.has(key)) {
                prewarmedKeys.add(key);
                hasUnseen = true;
              }
            }
            if (hasUnseen) newItems.push(item);
          } else if (item.type === "imageView" && typeof item.path === "string") {
            const path = localImagePath(item.path);
            if (!path) continue;
            const key = `view:${turn.id}:${item.id}:${path}`;
            if (!prewarmedKeys.has(key)) {
              prewarmedKeys.add(key);
              newItems.push(item);
            }
          }
        }
        if (isFinished) prewarmedCompletedTurns.add(turn.id);
        if (newItems.length > 0) deltaTurns.push({ ...turn, items: newItems });
      }
      if (deltaTurns.length === 0) return Promise.resolve();
      return this.prewarm(threadId, deltaTurns, useRollout ? rolloutPath : undefined);
    };
  }

  /**
   * Asynchronously inspect local image references across incoming Turns before synchronous
   * projection so `ChThreadView.update` never blocks the Node.js event loop with `readSync`.
   */
  async prewarm(threadId: string, turns: readonly ChTurn[], rolloutPath?: string): Promise<void> {
    const tasks: Array<
      | { kind: "user"; path: string }
      | { kind: "imageView"; path: string; attachmentId: string; itemId: string }
    > = [];
    const seenUserPaths = new Set<string>();
    const seenViewIds = new Set<string>();
    for (const turn of turns) {
      for (const item of turn.items) {
        if (item.type === "userMessage" && Array.isArray(item.content)) {
          for (const part of nativeUserInput(item.content)) {
            if (part.type !== "nativeImage") continue;
            const path = imagePath(part.source);
            if (!path || this.images.idForPath(path) || seenUserPaths.has(path)) continue;
            seenUserPaths.add(path);
            tasks.push({ kind: "user", path });
          }
        } else if (item.type === "imageView" && typeof item.path === "string") {
          const path = localImagePath(item.path);
          if (!path) continue;
          const observationId = imageViewProjectionKey(turn.id, item.id);
          const attachmentId = this.id(threadId, { path }, observationId);
          if (this.viewedImages.has(attachmentId) || seenViewIds.has(attachmentId)) continue;
          seenViewIds.add(attachmentId);
          tasks.push({ kind: "imageView", path, attachmentId, itemId: item.id });
        }
      }
    }
    if (tasks.length === 0) return;
    // Prefer exact call_id-matched rollout images before touching live disk paths,
    // which may already have been overwritten by a later tool call using the same path.
    const resolvedRolloutPath = rolloutPath ?? this.nativeRolloutPath?.(threadId);
    const viewItemIds = new Set(
      tasks.flatMap((task) => (task.kind === "imageView" ? [task.itemId] : [])),
    );
    const rolloutImages =
      resolvedRolloutPath && viewItemIds.size > 0
        ? await readCodexRolloutImages({
            threadId,
            rolloutPath: resolvedRolloutPath,
            callIds: viewItemIds,
          })
        : new Map<string, RolloutImageMatch>();
    let index = 0;
    const worker = async () => {
      while (index < tasks.length) {
        const task = tasks[index++];
        if (!task) break;
        const normalizedPath = normalizeLocalImagePath(task.path);
        if (!isReadableLocalImagePath(normalizedPath)) {
          if (task.kind === "user") this.invalidatePathCache(task.path);
          continue;
        }
        try {
          if (task.kind === "imageView") {
            const fromRollout = rolloutImages.get(task.itemId);
            if (fromRollout) {
              const ref: ImageRef = {
                ...fromRollout.ref,
                attachmentId: task.attachmentId,
                name: basename(task.path.replaceAll("\\", "/")),
                fingerprint: fromRollout.leaf,
              };
              this.rememberRolloutImageRef(ref);
              if (fromRollout.bytes && !this.viewedImages.has(task.attachmentId)) {
                this.rememberImageView(ref, fromRollout.bytes);
              }
              continue;
            }
            // A viewed image is scoped to one observation. Never warm user paths with it.
            const owned = this.images.idForPath(task.path);
            const bytes = await readImageFileAsync(task.path, {
              nativeViewCwd: owned ? undefined : this.nativeViewCwd?.(threadId),
            });
            const inspected = inspectImage(bytes);
            if (owned && inspected.ref.attachmentId !== owned) continue;
            if (!this.viewedImages.has(task.attachmentId)) {
              this.rememberImageView(
                {
                  ...inspected.ref,
                  attachmentId: task.attachmentId,
                  name: basename(task.path.replaceAll("\\", "/")),
                  fingerprint: inspected.leaf,
                },
                inspected.bytes,
              );
            }
            continue;
          }
          const info = await statAsync(normalizedPath);
          if (!info.isFile()) {
            this.invalidatePathCache(task.path);
            continue;
          }
          const cached = this.inspectedPaths.get(task.path);
          if (cached && statMatchesInspection(info, cached)) {
            this.rememberInspectedPath(task.path, cached);
            this.rememberFreshPrewarmedPath(task.path, cached);
            continue;
          }
          const bytes = await readImageFileAsync(task.path);
          const after = await statAsync(normalizedPath);
          const inspected = inspectImage(bytes);
          const entry: CachedPathInspection = {
            ino: after.ino,
            mtimeMs: after.mtimeMs,
            ctimeMs: after.ctimeMs,
            size: after.size,
            ref: inspected.ref,
            fingerprint: inspected.leaf,
          };
          this.rememberInspectedPath(task.path, entry);
          this.rememberFreshPrewarmedPath(task.path, entry);
        } catch {
          if (task.kind === "user") this.invalidatePathCache(task.path);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PREWARM_CONCURRENCY, tasks.length) }, () => worker()),
    );
  }

  private id(threadId: string, source: NativeImageSource, observationId?: string): string {
    const path = imagePath(source);
    const owned = !observationId && path ? this.images.idForPath(path) : undefined;
    if (owned) return owned;
    // Native IDs are opaque, stable across Web restarts and scoped to a Thread.
    // They cannot be decoded into a user-supplied path by the download endpoint.
    const key = path
      ? {
          path: isAbsolute(path) ? resolve(path) : path,
          ...(observationId === undefined ? {} : { observationId }),
        }
      : source;
    return `ch-image:${hash(JSON.stringify([threadId, key]))}`;
  }

  private bytes(
    source: NativeImageSource,
    nativeViewCwd?: string,
  ): ReturnType<typeof inspectImage> {
    const path = imagePath(source);
    if (path !== undefined) {
      const owned = this.images.idForPath(path);
      if (owned) return this.images.readBytes(owned);
      return inspectImage(readImageFile(path, nativeViewCwd));
    }
    if (!("url" in source)) return unavailable();
    // Never fetch HTTP/HTTPS, app: or blob: URLs from the server (including SSRF targets).
    if (source.url.length > Math.ceil(WEB_IMAGE_LIMITS.maxImageBytes / 3) * 4 + 64)
      throw new RpcError("session/attachment-invalid", "Image exceeds 50 MiB.", {
        reason: "IMAGE_TOO_LARGE",
      });
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/u.exec(
      source.url,
    );
    if (!match?.[1] || !match[2]) return unavailable();
    const bytes = Buffer.from(match[2], "base64");
    if (bytes.toString("base64") !== match[2]) return unavailable();
    return inspectImage(bytes, match[1]);
  }

  private image(
    threadId: string,
    source: NativeImageSource,
    name?: string,
    observationId?: string,
  ): ImageRef {
    const attachmentId = this.id(threadId, source, observationId);
    if (observationId !== undefined) {
      const captured = this.viewedImages.get(attachmentId);
      if (captured) return captured.ref;
      const rolloutRef = this.rolloutImageRefs.get(attachmentId);
      if (rolloutRef) {
        this.rememberRolloutImageRef(rolloutRef);
        return rolloutRef;
      }
    }
    const path = imagePath(source);
    const label = name ?? (path ? basename(path.replaceAll("\\", "/")) : "image");
    if (path !== undefined && observationId === undefined) {
      const prewarmed = this.freshPrewarmedPaths.get(path);
      if (prewarmed) {
        let fresh = false;
        try {
          const info = statSync(normalizeLocalImagePath(path));
          fresh = statMatchesInspection(info, prewarmed);
        } catch {
          fresh = false;
        }
        if (fresh) {
          this.rememberFreshPrewarmedPath(path, prewarmed);
          return {
            ...prewarmed.ref,
            attachmentId,
            name: label,
            fingerprint: prewarmed.fingerprint,
          };
        }
        this.invalidatePathCache(path);
      }
    }
    const fallback: ImageRef = {
      attachmentId,
      name: label,
      mediaType: "image/png",
      bytes: 0,
      width: 64,
      height: 64,
    };
    try {
      const image = this.bytes(
        source,
        observationId === undefined ? undefined : this.nativeViewCwd?.(threadId),
      );
      const ref = { ...image.ref, attachmentId, name: label, fingerprint: image.leaf };
      if (observationId !== undefined) this.rememberImageView(ref, image.bytes);
      return ref;
    } catch {
      // Keep a placeholder so a transiently unavailable native file can be retried.
      return fallback;
    }
  }

  /** A tool can overwrite its output before the user expands the image. Keep recent observations in memory. */
  private rememberImageView(ref: ImageRef, bytes: Buffer): void {
    const existing = this.viewedImages.get(ref.attachmentId);
    if (existing) {
      this.viewedImages.delete(ref.attachmentId);
      this.viewedImageBytes -= existing.bytes.length;
    }
    this.viewedImages.set(ref.attachmentId, { ref, bytes });
    this.viewedImageBytes += bytes.length;
    for (const [id, oldest] of this.viewedImages) {
      if (this.viewedImages.size <= 64 && this.viewedImageBytes <= WEB_IMAGE_LIMITS.maxImageBytes)
        break;
      this.viewedImages.delete(id);
      this.viewedImageBytes -= oldest.bytes.length;
    }
  }

  /** Project one native ImageView display item into the assistant image wire shape. */
  projectImageView(threadId: string, path: string, observationId?: string): ImageRef {
    return this.image(threadId, { path }, undefined, observationId);
  }

  project(threadId: string, content: readonly unknown[]): unknown[] {
    return nativeUserInput(content).map((part) => {
      if (part.type === "other") {
        const attachment = deferredAttachment(threadId, part.value);
        return attachment ? { type: "image", attachment } : part.value;
      }
      if (part.type === "text") return part;
      if (part.type === "nativeFile") {
        const owned = this.files?.reference(part.path);
        // Keep the path already written into native history. The card opens it
        // through the existing session preview; this does not accept a new path.
        if (owned) return { type: "file", attachment: { ...owned, nativePath: part.path } };
        return {
          type: "file",
          attachment: {
            attachmentId: `ch-file:${hash(JSON.stringify([threadId, part]))}`,
            name: part.name,
            nativePath: part.path,
            bytes: 0,
            mediaType: "application/octet-stream",
            ...(part.startLine !== undefined
              ? { startLine: part.startLine, endLine: part.endLine }
              : {}),
          },
        };
      }
      return { type: "image", attachment: this.image(threadId, part.source, part.name) };
    });
  }

  /** Match both the projected reference and canonical input in the loaded history or active queue.
   * No browser path, label, metadata or guessed ID can extend that authority.
   */
  read(
    view: ChThreadView,
    attachmentId: string,
    queuedInputs?: readonly (readonly unknown[])[],
  ): { attachment: ImageRef; data: string } {
    if (attachmentId.startsWith(GENERATED_IMAGE_PREFIX))
      return readGeneratedImage(view, this.assistantAttachment(view.log.events, attachmentId));
    const imageView = this.imageView(view, attachmentId);
    if (imageView !== undefined) {
      const expected = this.assistantAttachment(view.log.events, attachmentId);
      // An imageView is an immutable snapshot of one displayed image. If its first
      // projection could not read a fingerprint, later bytes must not become readable.
      if (!expected?.fingerprint) return unavailable();
      const captured = this.viewedImages.get(attachmentId);
      if (captured?.ref.fingerprint === expected.fingerprint)
        return { attachment: expected, data: captured.bytes.toString("base64") };
      return this.readSource(
        imageView.source,
        expected,
        attachmentId,
        this.nativeViewCwd?.(view.thread.id),
      );
    }
    const history = this.tryReadInputs(
      view.thread.id,
      view.thread.turns.map((turn) =>
        turn.items
          .filter((item) => item.type === "userMessage")
          .flatMap((item) => (Array.isArray(item.content) ? item.content : [])),
      ),
      this.message(view.log.events, attachmentId),
      attachmentId,
    );
    if (history) return history;
    if (queuedInputs?.length) {
      const inbox = view.log.projections.inbox as
        { "next-turn"?: ReadonlyArray<{ content?: unknown[] }> } | undefined;
      const queued = this.tryReadInputs(
        view.thread.id,
        queuedInputs,
        this.messageFromContents(
          (inbox?.["next-turn"] ?? []).map((row) => row.content),
          attachmentId,
        ),
        attachmentId,
      );
      if (queued) return queued;
    }
    return unavailable();
  }

  /** Async binary attachment read shared by HTTP and RPC handlers without base64 round-trips. */
  async readBytesAsync(
    view: ChThreadView,
    attachmentId: string,
    queuedInputs?: readonly (readonly unknown[])[],
  ): Promise<AuthorizedBinaryAttachment<ImageRef>> {
    if (attachmentId.startsWith(DEFERRED_IMAGE_PREFIX)) {
      const expected =
        this.assistantAttachment(view.log.events, attachmentId) ??
        this.message(view.log.events, attachmentId)?.find(
          (ref) => ref.attachmentId === attachmentId,
        );
      if (!expected || !this.host) return unavailable();
      return readDeferredImage(this.host, view, expected);
    }
    if (attachmentId.startsWith(GENERATED_IMAGE_PREFIX))
      return readGeneratedImageBytes(view, this.assistantAttachment(view.log.events, attachmentId));
    const imageView = this.imageView(view, attachmentId);
    if (imageView !== undefined) {
      const expected = this.assistantAttachment(view.log.events, attachmentId);
      if (!expected?.fingerprint) return unavailable();
      const captured = this.viewedImages.get(attachmentId);
      if (captured?.ref.fingerprint === expected.fingerprint)
        return {
          attachment: expected,
          bytes: captured.bytes,
          etag: `"${expected.fingerprint}"`,
        };
      try {
        return await this.readSourceBytesAsync(
          imageView.source,
          expected,
          attachmentId,
          this.nativeViewCwd?.(view.thread.id),
        );
      } catch (error) {
        if (error instanceof RpcError && error.code === "session/attachment-not-found") {
          const rolloutPath = this.nativeRolloutPath?.(view.thread.id);
          if (rolloutPath) {
            const recovered = (
              await readCodexRolloutImages({
                threadId: view.thread.id,
                rolloutPath,
                callIds: new Set([imageView.itemId]),
                expectedFingerprints: new Map([[imageView.itemId, expected.fingerprint]]),
              })
            ).get(imageView.itemId);
            if (recovered?.bytes) {
              this.rememberImageView(expected, recovered.bytes);
              return {
                attachment: expected,
                bytes: recovered.bytes,
                etag: `"${expected.fingerprint}"`,
              };
            }
          }
        }
        throw error;
      }
    }
    const history = await this.tryReadInputsBytesAsync(
      view.thread.id,
      view.thread.turns.map((turn) =>
        turn.items
          .filter((item) => item.type === "userMessage")
          .flatMap((item) => (Array.isArray(item.content) ? item.content : [])),
      ),
      this.message(view.log.events, attachmentId),
      attachmentId,
    );
    if (history) return history;
    if (queuedInputs?.length) {
      const inbox = view.log.projections.inbox as
        { "next-turn"?: ReadonlyArray<{ content?: unknown[] }> } | undefined;
      const queued = await this.tryReadInputsBytesAsync(
        view.thread.id,
        queuedInputs,
        this.messageFromContents(
          (inbox?.["next-turn"] ?? []).map((row) => row.content),
          attachmentId,
        ),
        attachmentId,
      );
      if (queued) return queued;
    }
    return unavailable();
  }

  /** Async attachment read used by legacy JSON-RPC handlers. */
  async readAsync(
    view: ChThreadView,
    attachmentId: string,
    queuedInputs?: readonly (readonly unknown[])[],
  ): Promise<{ attachment: ImageRef; data: string }> {
    const result = await this.readBytesAsync(view, attachmentId, queuedInputs);
    return { attachment: result.attachment, data: result.bytes.toString("base64") };
  }

  private async readSourceBytesAsync(
    source: NativeImageSource,
    expected: ImageRef,
    attachmentId: string,
    nativeViewCwd?: string,
  ): Promise<AuthorizedBinaryAttachment<ImageRef>> {
    try {
      const image = await this.bytesAsync(source, nativeViewCwd);
      if (expected.fingerprint && expected.fingerprint !== image.leaf) {
        const path = imagePath(source);
        if (path !== undefined) this.invalidatePathCache(path);
        return unavailable();
      }
      return {
        attachment: { ...expected, ...image.ref, attachmentId, fingerprint: image.leaf },
        bytes: image.bytes,
        etag: `"${image.leaf}"`,
      };
    } catch (error) {
      if (
        error instanceof RpcError &&
        "reason" in error.details &&
        (error.details.reason === "IMAGE_TOO_LARGE" ||
          error.details.reason === "IMAGE_TOO_MANY_PIXELS")
      )
        throw error;
      return unavailable();
    }
  }

  private async tryReadInputsBytesAsync(
    threadId: string,
    inputs: readonly (readonly unknown[])[],
    message: ImageRef[] | undefined,
    attachmentId: string,
  ): Promise<AuthorizedBinaryAttachment<ImageRef> | undefined> {
    const expected = message?.find((ref) => ref.attachmentId === attachmentId);
    if (!expected) return undefined;
    let source: NativeImage | undefined;
    for (const input of inputs) {
      source = nativeUserInput(input).find(
        (part): part is NativeImage =>
          part.type === "nativeImage" && this.id(threadId, part.source) === attachmentId,
      );
      if (source) break;
    }
    if (!source) return undefined;
    return this.readSourceBytesAsync(source.source, expected, attachmentId);
  }

  private imageView(
    view: ChThreadView,
    attachmentId: string,
  ): { source: NativeImageSource; itemId: string } | undefined {
    for (const turn of view.thread.turns) {
      for (const item of turn.items) {
        if (item.type !== "imageView" || typeof item.path !== "string") continue;
        const path = localImagePath(item.path);
        if (path === undefined) continue;
        const source: NativeImageSource = { path };
        const observationId = imageViewProjectionKey(turn.id, item.id);
        if (this.id(view.thread.id, source, observationId) === attachmentId)
          return { source, itemId: item.id };
      }
    }
    return undefined;
  }

  private assistantAttachment(
    events: readonly Pick<WireEvent, "type" | "data">[],
    attachmentId: string,
  ): ImageRef | undefined {
    for (const event of events) {
      if (event.type !== "assistant/message") continue;
      const data = event.data as {
        message?: { content?: Array<{ type?: string; attachment?: ImageRef }> };
      };
      const expected = data.message?.content?.find(
        (part) => part.type === "image" && part.attachment?.attachmentId === attachmentId,
      )?.attachment;
      if (expected) return expected;
    }
    return undefined;
  }

  private readSource(
    source: NativeImageSource,
    expected: ImageRef,
    attachmentId: string,
    nativeViewCwd?: string,
  ): { attachment: ImageRef; data: string } {
    try {
      const image = this.bytes(source, nativeViewCwd);
      if (expected.fingerprint && expected.fingerprint !== image.leaf) {
        const path = imagePath(source);
        if (path !== undefined) this.invalidatePathCache(path);
        return unavailable();
      }
      return {
        attachment: { ...expected, ...image.ref, attachmentId, fingerprint: image.leaf },
        data: image.bytes.toString("base64"),
      };
    } catch (error) {
      if (
        error instanceof RpcError &&
        "reason" in error.details &&
        (error.details.reason === "IMAGE_TOO_LARGE" ||
          error.details.reason === "IMAGE_TOO_MANY_PIXELS")
      )
        throw error;
      return unavailable();
    }
  }

  readEvents(threadId: string, events: readonly WireEvent[], attachmentId: string) {
    const inputs = events
      .filter((event) => event.type === "user/message")
      .map((event) => (event.data as { content: unknown[] }).content);
    const projected = inputs.map((content) => ({
      type: "user/message",
      data: { content: this.project(threadId, content) },
    }));
    const message = this.message(projected, attachmentId);
    return message ? this.readInputs(threadId, inputs, message, attachmentId) : undefined;
  }

  private tryReadInputs(
    threadId: string,
    inputs: readonly (readonly unknown[])[],
    message: ImageRef[] | undefined,
    attachmentId: string,
  ): { attachment: ImageRef; data: string } | undefined {
    const expected = message?.find((ref) => ref.attachmentId === attachmentId);
    if (!expected) return undefined;
    let source: NativeImage | undefined;
    for (const input of inputs) {
      source = nativeUserInput(input).find(
        (part): part is NativeImage =>
          part.type === "nativeImage" && this.id(threadId, part.source) === attachmentId,
      );
      if (source) break;
    }
    if (!source) return undefined;
    return this.readSource(source.source, expected, attachmentId);
  }

  private readInputs(
    threadId: string,
    inputs: readonly unknown[][],
    message: ImageRef[] | undefined,
    attachmentId: string,
  ): { attachment: ImageRef; data: string } {
    return this.tryReadInputs(threadId, inputs, message, attachmentId) ?? unavailable();
  }

  private messageFromContents(
    contents: ReadonlyArray<unknown[] | undefined>,
    id: string,
  ): ImageRef[] | undefined {
    for (const content of contents) {
      if (!Array.isArray(content)) continue;
      const refs = content.flatMap((part) => {
        if (!part || typeof part !== "object") return [];
        const image = part as { type?: string; attachment?: ImageRef };
        return image.type === "image" && image.attachment ? [image.attachment] : [];
      });
      if (refs.some((ref) => ref.attachmentId === id)) return refs;
    }
    return undefined;
  }

  private message(
    events: readonly Pick<WireEvent, "type" | "data">[],
    id: string,
  ): ImageRef[] | undefined {
    return this.messageFromContents(
      events
        .filter((event) => event.type === "user/message")
        .map((event) => (event.data as { content?: unknown[] }).content),
      id,
    );
  }
}
