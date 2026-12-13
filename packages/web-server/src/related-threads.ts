/**
 * Parent-scoped Web Facade for hidden related Threads (direct native/external subagents
 * and persistent attached Side Chats) in the right sidebar, without mutating
 * `ChSessions.rows`. Viewing never triggers `thread/resume` /
 * `adapter.open({ kind: "resume" })`; Side Chats additionally support creating a new
 * attached/ephemeral fork and sending text turns to it.
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import {
  RELATED_THREADS_CHANGED_EVENT,
  RELATED_THREADS_CREATE_METHOD,
  RELATED_THREADS_FOLLOW_METHOD,
  RELATED_THREADS_HOST_READ_METHOD,
  RELATED_THREADS_LIST_METHOD,
  RELATED_THREADS_PROMPT_METHOD,
  RELATED_THREADS_READ_METHOD,
  RELATED_THREAD_IMAGE_PATH,
  THREAD_CATALOG_READ_METHOD,
  relatedThreadCreateRequestSchema,
  relatedThreadCreateResponseSchema,
  relatedThreadFollowRequestSchema,
  relatedThreadHostReadResultSchema,
  relatedThreadListRequestSchema,
  relatedThreadPromptRequestSchema,
  relatedThreadPromptResponseSchema,
  relatedThreadReadRequestSchema,
  threadCatalogReadResultSchema,
  threadOwnershipListResultSchema,
  type RelatedThreadCreateResponse,
  type RelatedThreadFollowFrame,
  type RelatedThreadImage,
  type RelatedThreadKind,
  type RelatedThreadListResponse,
  type RelatedThreadProbeResponse,
  type RelatedThreadPromptResponse,
  type RelatedThreadReadResponse,
  type RelatedThreadStatus,
  type RelatedThreadSummary,
  type RelatedThreadsChangedEvent,
  type ThreadOwnership,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { threadRecencyMs } from "./ch-thread-time.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import type { ChThread } from "./ch-thread-view.ts";
import { isRecord, nonEmptyString } from "./collab-tool-normalize.ts";
import { imagePath, type NativeImageSource } from "./native-user-input.ts";
import { PEER_IMAGE_SECURITY_HEADERS } from "./peer-image-http.ts";
import {
  decodeBoundCursor,
  encodeBoundCursor,
  isAllowedInlineImageDataUrl,
  isRelatedHostReadMethodUnavailable,
  readSafeRelatedHistoryPage,
  type RelatedImageResolveContext,
} from "./related-threads-history.ts";
import {
  LOCAL_HOST_ID,
  directSpawnSource,
  classifyThreadVisibility,
  isVisibleMainParentThread,
  sourceKindLabel,
} from "./related-threads-relation.ts";
import { relatedThreadRequestOf } from "./related-threads-request.ts";
import {
  RpcError,
  type EventHub,
  type RpcRegistry,
  type StreamRegistry,
  type StreamSink,
} from "./transport.ts";
import {
  inspectImage,
  isSafeLocalImagePath,
  normalizeLocalImagePath,
  readImageFileAsync,
  type ReadImageFileOptions,
  type WebImages,
} from "./web-images.ts";

const REMOTE_SESSION_PREFIX = "web-remote:";
const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_READ_LIMIT = 10;
/** Bounds for enumerating an ephemeral Side Chat's inherited Turns at creation time. */
const INHERITED_ENUMERATION_PAGE_LIMIT = 50;
const MAX_INHERITED_ENUMERATION_PAGES = 100;
const MAX_VERIFY_PAGES = 3;
const DEFAULT_DEBOUNCE_MS = 100;
const FOLLOW_RETRY_MS = 1_000;

function harnessIdOf(owner: ThreadOwnership): string {
  return owner.owner === "codex" ? "codex" : owner.harnessId;
}

interface ThreadListPageResponse {
  data?: ChThread[];
  nextCursor?: string | null;
}

/** Only explicit transport failures are retryable. Never infer one from a denial or its message. */
function rethrowRelatedTransportFailure(error: unknown): void {
  if (!(error instanceof RpcError)) return;
  if (
    error.code === "host/offline" ||
    error.code === "host/disconnected" ||
    error.code === "host/timeout" ||
    error.code === "host/resync"
  )
    throw error;
  if (error.code !== "host/rejected" || !isRecord(error.details)) return;
  if (error.details.hostCode === -32093) throw new RpcError("host/timeout", error.message);
  if (error.details.hostCode === -32094) throw new RpcError("host/resync", error.message);
}

function mapThreadStatus(status: { type?: string } | undefined): RelatedThreadStatus {
  const type = status?.type;
  if (type === "active" || type === "running" || type === "inProgress") return "running";
  if (type === "completed") return "completed";
  if (type === "failed" || type === "error" || type === "errored") return "failed";
  if (type === "interrupted" || type === "cancelled") return "interrupted";
  if (type === "idle") return "idle";
  if (type === "notLoaded") return "notLoaded";
  return "unknown";
}

function isUrgentChangeMethod(method: string | undefined): boolean {
  return (
    method === "turn/started" ||
    method === "turn/completed" ||
    method === "thread/status/changed" ||
    method === "thread/deleted"
  );
}

function agentPathLeaf(rawPath: unknown): string | undefined {
  const text = nonEmptyString(rawPath);
  if (!text) return undefined;
  const segments = text.split(/[\\/]+/u).filter(Boolean);
  const leaf = segments.at(-1)?.trim();
  if (!leaf || leaf.toLowerCase() === "root") return undefined;
  return leaf;
}

function resolveSubagentIdentityTitle(
  nickname: string | undefined,
  pathLabel: string | undefined,
  role: string | undefined,
): string | undefined {
  if (nickname && pathLabel && nickname.toLowerCase() !== pathLabel.toLowerCase()) {
    return `${nickname} · ${pathLabel}`;
  }
  if (
    nickname &&
    role &&
    role.toLowerCase() !== "default" &&
    nickname.toLowerCase() !== role.toLowerCase()
  ) {
    return `${nickname} · ${role}`;
  }
  return nickname ?? pathLabel ?? role;
}

const GENERIC_SUBAGENT_TOOL_NAMES = new Set(["invoke_subagent", "send_message"]);

function isGenericSubagentToolName(value: string | undefined): boolean {
  return value !== undefined && GENERIC_SUBAGENT_TOOL_NAMES.has(value.trim().toLowerCase());
}

function resolveRelatedThreadTitle(
  kind: RelatedThreadKind,
  thread: ChThread,
  identity: {
    nickname?: string | undefined;
    role?: string | undefined;
    pathLabel?: string | undefined;
  },
): string {
  const explicitName = nonEmptyString(thread.name);
  if (explicitName && !(kind === "subagent" && isGenericSubagentToolName(explicitName))) {
    return explicitName;
  }
  if (kind === "subagent") {
    const nickname = isGenericSubagentToolName(identity.nickname) ? undefined : identity.nickname;
    const subagentTitle = resolveSubagentIdentityTitle(nickname, identity.pathLabel, identity.role);
    if (subagentTitle) return subagentTitle;
    const preview = nonEmptyString(thread.preview);
    if (preview) return threadListTitle({ id: thread.id, preview });
  }
  if (explicitName) return explicitName;
  return threadListTitle(thread);
}
interface ChildFollower {
  readonly sink: StreamSink;
  readonly parentId: string;
  readonly childId: string;
  readonly kind: RelatedThreadKind;
  readonly limit: number;
  /** Changes only when an in-flight read loses its connection or parent context. */
  revision: number;
}

interface WatchedChild {
  readonly childId: string;
  readonly followers: Set<ChildFollower>;
  readonly controller: AbortController;
  ready?: Promise<void>;
  liveActive: boolean;
  retryAttempt: number;
  connectedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
  readonly pending: Set<ChildFollower>;
  refreshing?: Promise<void>;
}

export interface RelatedThreadsServiceOptions {
  readonly host: ChHostClient;
  readonly events?: Pick<EventHub, "emit">;
  readonly resolveAlias?: (id: string) => string;
  readonly harnessName?: (harnessId: string) => Promise<string>;
  readonly isHostOnline?: () => boolean;
  readonly webImages?: Pick<WebImages, "idForPath">;
  readonly readLocalImage?: (filePath: string, options?: ReadImageFileOptions) => Promise<Buffer>;
  readonly maxInflightImageBytes?: number;
  readonly debounceMs?: number;
  readonly followRetryMs?: number;
}

const MAX_IMAGE_TOKENS = 256;
const MAX_IMAGE_VIEW_OBSERVATIONS = 4096;
const MAX_INFLIGHT_IMAGE_READS = 4;
const MAX_INFLIGHT_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_FOLLOW_RETRY_MS = 30_000;
const ARCHIVED_PHASE_START_CURSOR = "__archived_start__";

interface RelatedImageTokenEntry {
  readonly parentId: string;
  readonly childId: string;
  readonly kind: RelatedThreadKind;
  readonly epoch: string | null;
  readonly path: string;
  readonly fingerprint: string;
  readonly mediaType: string;
  readonly byteLength: number;
}

interface ImageViewObservationEntry {
  readonly parentId: string;
  readonly childId: string;
  readonly epoch: string | null;
  readonly fingerprint: string | null;
}

export class RelatedThreadsService {
  private readonly host: ChHostClient;
  private readonly events?: Pick<EventHub, "emit">;
  private readonly resolveAlias: (id: string) => string;
  private readonly harnessName: (harnessId: string) => Promise<string>;
  private readonly isHostOnline: () => boolean;
  private readonly webImages?: Pick<WebImages, "idForPath">;
  private readonly readLocalImage: (
    filePath: string,
    options?: ReadImageFileOptions,
  ) => Promise<Buffer>;
  private readonly maxInflightImageBytes: number;
  private readonly debounceMs: number;
  private readonly followRetryMs: number;
  private readonly watched = new Map<string, WatchedChild>();
  private readonly knownChildren = new Map<
    string,
    { readonly parentId: string; readonly kind: RelatedThreadKind }
  >();
  /**
   * Ephemeral Side Chats created by this Web session: usable until the Host epoch changes,
   * never listed from the persistent catalog. Inherited Turn IDs are filtered out of reads.
   */
  private readonly sessionSideChats = new Map<
    string,
    {
      readonly parentId: string;
      readonly epoch: string | null;
      readonly inheritedTurnIds: ReadonlySet<string>;
    }
  >();
  private readonly catalogChangeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly imageTokensById = new Map<string, RelatedImageTokenEntry>();
  private readonly imageViewFingerprints = new Map<string, ImageViewObservationEntry>();
  private readonly imageSalt = randomBytes(16).toString("hex");
  private inflightImageReads = 0;
  private inflightImageBytes = 0;
  private stopRealtime?: () => void;
  private epoch: string | null = null;
  private realtimeOnline = true;
  private closed = false;

  constructor(options: RelatedThreadsServiceOptions) {
    this.host = options.host;
    if (options.events) this.events = options.events;
    this.resolveAlias = options.resolveAlias ?? ((id) => id);
    this.harnessName =
      options.harnessName ?? (async (harnessId) => (harnessId === "codex" ? "Codex" : harnessId));
    this.isHostOnline = options.isHostOnline ?? (() => this.realtimeOnline);
    if (options.webImages) this.webImages = options.webImages;
    this.readLocalImage = options.readLocalImage ?? readImageFileAsync;
    this.maxInflightImageBytes = options.maxInflightImageBytes ?? MAX_INFLIGHT_IMAGE_BYTES;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.followRetryMs = options.followRetryMs ?? FOLLOW_RETRY_MS;
    if (this.host.realtime) {
      this.stopRealtime = this.host.realtime.subscribe((event) => {
        this.onRealtimeEvent(event);
      });
    }
  }

  register(rpc: RpcRegistry, streams: StreamRegistry): void {
    rpc.register(RELATED_THREADS_LIST_METHOD, (args) =>
      this.handleList(relatedThreadRequestOf(args)),
    );
    rpc.register(RELATED_THREADS_READ_METHOD, (args) =>
      this.handleRead(relatedThreadRequestOf(args)),
    );
    rpc.register(RELATED_THREADS_CREATE_METHOD, (args) =>
      this.handleCreate(relatedThreadRequestOf(args)),
    );
    rpc.register(RELATED_THREADS_PROMPT_METHOD, (args) =>
      this.handlePrompt(relatedThreadRequestOf(args)),
    );
    streams.register(RELATED_THREADS_FOLLOW_METHOD, (args, sink) =>
      this.handleFollow(relatedThreadRequestOf(args), sink),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopRealtime?.();
    delete this.stopRealtime;
    for (const watched of this.watched.values()) {
      this.clearFollowTimers(watched);
      watched.controller.abort();
      for (const follower of watched.followers) {
        if (!follower.sink.closed) follower.sink.end();
      }
      watched.followers.clear();
    }
    this.watched.clear();
    this.knownChildren.clear();
    this.sessionSideChats.clear();
    for (const timer of this.catalogChangeTimers.values()) clearTimeout(timer);
    this.catalogChangeTimers.clear();
    this.imageTokensById.clear();
    this.imageViewFingerprints.clear();
  }

  private scheduleCatalogChanged(
    parentId: string,
    kind: RelatedThreadKind,
    childId?: string,
  ): void {
    if (this.closed || !this.events) return;
    const key = `${parentId}\0${kind}`;
    const existing = this.catalogChangeTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.catalogChangeTimers.delete(key);
      if (this.closed) return;
      const payload: RelatedThreadsChangedEvent = {
        parentId,
        kind,
        ...(childId ? { childId } : {}),
      };
      this.events?.emit(RELATED_THREADS_CHANGED_EVENT, payload);
    }, this.debounceMs);
    this.catalogChangeTimers.set(key, timer);
  }

  private purgeImageTokensForThread(threadId: string, deleted: boolean): void {
    for (const [id, entry] of this.imageTokensById) {
      if (entry.parentId === threadId || entry.childId === threadId) {
        this.imageTokensById.delete(id);
      }
    }
    // Archive is reversible: retain immutable observations across archive/unarchive.
    if (!deleted) return;
    for (const [obsKey, entry] of this.imageViewFingerprints) {
      if (entry.parentId === threadId || entry.childId === threadId) {
        this.imageViewFingerprints.delete(obsKey);
      }
    }
  }

  private purgeImageTokensForOldEpochs(): void {
    for (const [id, entry] of this.imageTokensById) {
      if (entry.epoch !== this.epoch) {
        this.imageTokensById.delete(id);
      }
    }
    for (const [obsKey, entry] of this.imageViewFingerprints) {
      if (entry.epoch !== this.epoch) {
        this.imageViewFingerprints.delete(obsKey);
      }
    }
  }

  private bindImageViewObservation(
    key: string,
    scope: { parentId: string; childId: string; epoch: string | null },
    fingerprint: string | null,
  ): boolean {
    const existing = this.imageViewFingerprints.get(key);
    if (existing && existing.epoch === scope.epoch) return existing.fingerprint === fingerprint;
    // Never evict a first observation to make room for a new one in the same Host epoch.
    if (this.imageViewFingerprints.size >= MAX_IMAGE_VIEW_OBSERVATIONS) return false;
    this.imageViewFingerprints.set(key, {
      parentId: scope.parentId,
      childId: scope.childId,
      epoch: scope.epoch,
      fingerprint,
    });
    return true;
  }

  private async readBoundedLocalImage(
    filePath: string,
    options?: { readonly holdBytes?: boolean },
  ): Promise<
    | {
        readonly status: "ok";
        readonly image: ReturnType<typeof inspectImage>;
        readonly release: () => void;
      }
    | { readonly status: "busy" | "unavailable" }
  > {
    if (
      this.inflightImageReads >= MAX_INFLIGHT_IMAGE_READS ||
      this.inflightImageBytes >= this.maxInflightImageBytes
    ) {
      return { status: "busy" };
    }
    this.inflightImageReads += 1;
    let reservedBytes = 0;
    let budgetRejected = false;
    const release = () => {
      if (reservedBytes > 0) {
        this.inflightImageBytes -= reservedBytes;
        reservedBytes = 0;
      }
    };
    try {
      const bytes = await this.readLocalImage(filePath, {
        maxBytes: this.maxInflightImageBytes,
        beforeAlloc: (size) => {
          if (this.inflightImageBytes + size > this.maxInflightImageBytes) {
            budgetRejected = true;
            return false;
          }
          reservedBytes = size;
          this.inflightImageBytes += size;
          return true;
        },
      });
      const image = inspectImage(bytes);
      if (!options?.holdBytes) {
        release();
      }
      return { status: "ok", image, release };
    } catch {
      release();
      return { status: budgetRejected ? "busy" : "unavailable" };
    } finally {
      this.inflightImageReads -= 1;
    }
  }

  /** Register a verified related Thread's local raster image under an epoch-, relation-, and fingerprint-bound token. */
  private async resolveRelatedImage(
    scope: { parentId: string; childId: string; kind: RelatedThreadKind; epoch: string | null },
    source: NativeImageSource,
    name?: string,
    context?: RelatedImageResolveContext,
  ): Promise<RelatedThreadImage> {
    if ("url" in source && isAllowedInlineImageDataUrl(source.url)) {
      const label = name ?? "image";
      return { url: source.url, name: label, available: true };
    }
    const rawPath = imagePath(source);
    if (!rawPath) {
      return { name: name ?? "image", available: false };
    }
    const normalized = normalizeLocalImagePath(rawPath);
    const label = name ?? (basename(normalized.replaceAll("\\", "/")) || "image");
    // Reject UNC (including mixed separators), device paths, relative, traversal, and control chars BEFORE any syscall.
    if (!isSafeLocalImagePath(normalized)) {
      return { name: label, available: false };
    }
    // Plain-text envelopes without structured localImage/image parts may ONLY resolve verifiable Web-owned images.
    let expectedWebLeaf: string | undefined;
    if (context?.kind === "userEnvelope") {
      const ownedId = this.webImages?.idForPath(normalized);
      if (!ownedId) {
        return { name: label, available: false };
      }
      expectedWebLeaf = ownedId.slice("web-image:".length);
    }
    // An imageView is an immutable observation of one displayed image keyed by child + turn + item.
    const imageViewKey =
      context?.kind === "imageView"
        ? `${scope.parentId}\0${scope.childId}\0${context.turnId}\0${context.itemId}`
        : undefined;
    if (this.closed || scope.epoch !== this.epoch) {
      return { name: label, available: false };
    }
    if (imageViewKey !== undefined) {
      const existing = this.imageViewFingerprints.get(imageViewKey);
      if (
        existing
          ? existing.fingerprint === null
          : this.imageViewFingerprints.size >= MAX_IMAGE_VIEW_OBSERVATIONS
      ) {
        return { name: label, available: false };
      }
    }
    const read = await this.readBoundedLocalImage(normalized);
    if (this.closed || scope.epoch !== this.epoch) {
      return { name: label, available: false };
    }
    if (read.status !== "ok") {
      if (imageViewKey !== undefined && read.status === "unavailable") {
        this.bindImageViewObservation(imageViewKey, scope, null);
      }
      return { name: label, available: false };
    }
    const image = read.image;
    if (expectedWebLeaf !== undefined && image.leaf !== expectedWebLeaf) {
      return { name: label, available: false };
    }
    if (
      imageViewKey !== undefined &&
      !this.bindImageViewObservation(imageViewKey, scope, image.leaf)
    ) {
      return { name: label, available: false };
    }
    const id = createHash("sha256")
      .update(this.imageSalt)
      .update("\0")
      .update(scope.parentId)
      .update("\0")
      .update(scope.childId)
      .update("\0")
      .update(scope.kind)
      .update("\0")
      .update(scope.epoch ?? "")
      .update("\0")
      .update(process.platform === "win32" ? normalized.toLowerCase() : normalized)
      .update("\0")
      .update(image.leaf)
      .digest("hex")
      .slice(0, 32);
    const existing = this.imageTokensById.get(id);
    const entry =
      existing &&
      existing.parentId === scope.parentId &&
      existing.childId === scope.childId &&
      existing.kind === scope.kind &&
      existing.epoch === scope.epoch &&
      existing.path === normalized &&
      existing.fingerprint === image.leaf
        ? existing
        : {
            parentId: scope.parentId,
            childId: scope.childId,
            kind: scope.kind,
            epoch: scope.epoch,
            path: normalized,
            fingerprint: image.leaf,
            mediaType: image.ref.mediaType,
            byteLength: image.bytes.length,
          };
    this.imageTokensById.delete(id);
    this.imageTokensById.set(id, entry);
    if (this.imageTokensById.size > MAX_IMAGE_TOKENS) {
      const oldest = this.imageTokensById.keys().next().value;
      if (oldest !== undefined) this.imageTokensById.delete(oldest);
    }
    return {
      url: `${RELATED_THREAD_IMAGE_PATH}?id=${id}`,
      name: label,
      available: true,
    };
  }

  /** Serve a previously projected related-thread raster image after live relation, epoch, revocation, and fingerprint verification. */
  async serveImage(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let responseClosed = false;
    let releaseBytes: (() => void) | undefined;
    let waitingForFinish = false;
    const isResponseClosed = () => responseClosed || response.destroyed || response.writableEnded;
    const release = () => {
      releaseBytes?.();
      releaseBytes = undefined;
    };
    const cleanup = () => {
      response.removeListener?.("close", onClose);
      if (waitingForFinish) {
        response.removeListener?.("finish", done);
        response.removeListener?.("error", done);
        waitingForFinish = false;
      }
    };
    const done = () => {
      cleanup();
      release();
    };
    const onClose = () => {
      responseClosed = true;
      // Before writing, the async frame still owns any retained image bytes.
      // The finally block releases them once that work unwinds.
      if (waitingForFinish) done();
    };
    const notFound = () => {
      if (isResponseClosed()) return;
      response.writeHead(404, {
        ...PEER_IMAGE_SECURITY_HEADERS,
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "private, no-store",
      });
      response.end("not found");
    };
    const serviceUnavailable = () => {
      if (isResponseClosed()) return;
      response.writeHead(503, {
        ...PEER_IMAGE_SECURITY_HEADERS,
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "private, no-store",
        "retry-after": "1",
      });
      response.end("service unavailable");
    };

    if (isResponseClosed()) return;
    response.once?.("close", onClose);
    try {
      if (this.closed || !this.isHostOnline() || !this.realtimeOnline) {
        notFound();
        return;
      }
      const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      const id = parsedUrl.searchParams.get("id") ?? "";
      if (!/^[a-f0-9]{32}$/u.test(id)) {
        notFound();
        return;
      }
      const entry = this.imageTokensById.get(id);
      if (!entry || entry.epoch !== this.epoch || !isSafeLocalImagePath(entry.path)) {
        if (entry && entry.epoch !== this.epoch) this.imageTokensById.delete(id);
        notFound();
        return;
      }
      const isStillAuthorized = () =>
        !this.closed &&
        this.isHostOnline() &&
        this.realtimeOnline &&
        entry.epoch === this.epoch &&
        this.imageTokensById.get(id) === entry;
      const verifyImageRelation = async () => {
        try {
          await this.verifyDirectRelation(entry.parentId, entry.childId, entry.kind);
          return true;
        } catch {
          if (this.imageTokensById.get(id) === entry) this.imageTokensById.delete(id);
          return false;
        }
      };
      if (!(await verifyImageRelation())) {
        notFound();
        return;
      }
      if (isResponseClosed()) return;
      if (!isStillAuthorized()) {
        if (this.imageTokensById.get(id) === entry) this.imageTokensById.delete(id);
        notFound();
        return;
      }
      const read = await this.readBoundedLocalImage(entry.path, { holdBytes: true });
      if (read.status === "busy") {
        serviceUnavailable();
        return;
      }
      if (read.status !== "ok") {
        notFound();
        return;
      }
      releaseBytes = read.release;
      if (isResponseClosed()) return;
      if (!isStillAuthorized() || read.image.leaf !== entry.fingerprint) {
        if (read.image.leaf !== entry.fingerprint && this.imageTokensById.get(id) === entry) {
          this.imageTokensById.delete(id);
        }
        notFound();
        return;
      }
      // Relation changes without an archive/delete event still invalidate the response.
      if (!(await verifyImageRelation()) || !isStillAuthorized()) {
        notFound();
        return;
      }
      if (isResponseClosed()) return;
      const headers = {
        ...PEER_IMAGE_SECURITY_HEADERS,
        "content-type": read.image.ref.mediaType,
        "content-length": String(read.image.bytes.length),
        "cache-control": "private, no-store",
      };
      if (request.method === "HEAD") {
        response.writeHead(200, headers);
        response.end();
        return;
      }
      if (typeof response.once === "function") {
        waitingForFinish = true;
        response.once("finish", done);
        response.once("error", done);
      }
      response.writeHead(200, headers);
      if (isResponseClosed()) {
        done();
        return;
      }
      response.end(read.image.bytes);
      if (response.destroyed) done();
    } catch {
      done();
      response.destroy?.();
    } finally {
      if (!waitingForFinish) done();
    }
  }

  private assertOnline(): void {
    if (!this.isHostOnline() || !this.realtimeOnline) {
      throw new RpcError(
        "host/offline",
        "The local execution Host is currently offline or reconnecting.",
      );
    }
  }

  private assertEpochUnchanged(expectedEpoch: string | null, context: string): void {
    if (expectedEpoch !== this.epoch) {
      throw new RpcError("related-thread/stale-epoch", `Host epoch changed while ${context}.`);
    }
  }

  private assertLocalHost(hostId: string, ...ids: readonly string[]): void {
    if (hostId !== LOCAL_HOST_ID) {
      throw new RpcError(
        "related-thread/unsupported-host",
        "Read-only subagent and Side Chat viewing is currently supported only on the local execution Host.",
        { hostId },
      );
    }
    for (const id of ids) {
      if (id.startsWith(REMOTE_SESSION_PREFIX)) {
        throw new RpcError(
          "related-thread/unsupported-host",
          "Remote Peer Threads are not supported in the read-only related-thread viewer.",
          { sessionId: id },
        );
      }
    }
  }

  private async readOwnerships(
    threadIds: readonly string[],
  ): Promise<Map<string, ThreadOwnership>> {
    const unique = [...new Set(threadIds.filter((id) => id.length > 0))];
    const map = new Map<string, ThreadOwnership>();
    if (unique.length === 0) return map;
    let raw: unknown;
    try {
      raw = await this.host.request("codexhost/thread/ownership/list", { threadIds: unique });
    } catch (error) {
      rethrowRelatedTransportFailure(error);
      // No authoritative owner was returned.
    }
    const response = threadOwnershipListResultSchema.safeParse(raw);
    if (!response.success) {
      throw new RpcError(
        "related-thread/ownership-unconfirmed",
        "Host did not confirm Thread ownership.",
      );
    }
    for (const entry of response.data.threads) map.set(entry.threadId, entry);
    return map;
  }

  private async readOwner(threadId: string): Promise<ThreadOwnership> {
    const owner = (await this.readOwnerships([threadId])).get(threadId);
    if (!owner) {
      throw new RpcError(
        "related-thread/ownership-unconfirmed",
        "Host did not confirm Thread ownership.",
      );
    }
    return owner;
  }

  private async readThreadMetadata(
    threadId: string,
    expectedOwner: ThreadOwnership,
  ): Promise<ChThread> {
    let response: { thread?: ChThread };
    try {
      response = await this.host.request<{ thread?: ChThread }>("thread/read", {
        threadId,
        includeTurns: false,
      });
    } catch (error) {
      rethrowRelatedTransportFailure(error);
      throw new RpcError(
        "related-thread/not-found",
        error instanceof Error ? error.message : "Thread could not be read.",
      );
    }
    const thread = response.thread;
    if (!thread || thread.id !== threadId) {
      throw new RpcError(
        "related-thread/not-found",
        "Host returned an empty or mismatched Thread.",
      );
    }
    if ((expectedOwner.owner === "external") !== (thread.modelProvider === "codexhost")) {
      throw new RpcError(
        "related-thread/ownership-mismatch",
        "Thread ownership did not match Thread provider metadata.",
      );
    }
    return thread;
  }

  async resolveVisibleLocalParent(hostId: string, id: string): Promise<string> {
    this.assertOnline();
    this.assertLocalHost(hostId, id);
    const parentId = this.resolveAlias(id);
    this.assertLocalHost(hostId, parentId);
    if (
      [id, parentId].some(
        (value) =>
          !value ||
          value.trim() !== value ||
          value.startsWith("client:") ||
          value.startsWith("peer:"),
      )
    ) {
      throw new RpcError("related-thread/invalid-request", "Expected a local parent Thread.");
    }
    const epoch = this.epoch;
    await this.verifyVisibleParent(parentId);
    this.assertOnline();
    this.assertEpochUnchanged(epoch, "verifying parent visibility");
    return parentId;
  }

  /**
   * Verify that `parentId` actually exists on this Host and qualifies as a visible main-view
   * conversation (not archived, not ephemeral, not a subagent, not an attached Side Chat).
   * Uses metadata-only `thread/read(includeTurns: false)` so visible parents not yet loaded into
   * the left sidebar's pagination window remain supported.
   */
  private async verifyVisibleParent(parentId: string): Promise<void> {
    const parentOwner = await this.readOwner(parentId);
    let parentThread: ChThread;
    try {
      parentThread = await this.readThreadMetadata(parentId, parentOwner);
    } catch (error) {
      rethrowRelatedTransportFailure(error);
      throw new RpcError(
        "related-thread/parent-unavailable",
        "Parent conversation does not exist or cannot be opened in the main view.",
      );
    }
    if (
      !isVisibleMainParentThread(parentThread) ||
      (parentOwner.owner === "external" &&
        typeof parentThread.archived !== "boolean" &&
        !(await this.isListedLiveExternalParent(parentId, parentOwner.harnessId)))
    ) {
      throw new RpcError(
        "related-thread/parent-unavailable",
        "Parent conversation is archived or hidden and cannot serve as a visible main view.",
      );
    }
  }

  /** Older Hosts omit archive state on external metadata. Their first catalog page contains all
   * visible external roots, independently of the native cursor or the browser's sidebar window. */
  private async isListedLiveExternalParent(parentId: string, harnessId: string): Promise<boolean> {
    try {
      const page = threadCatalogReadResultSchema.safeParse(
        await this.host.request(THREAD_CATALOG_READ_METHOD, { includeArchived: false }),
      );
      return (
        page.success &&
        !page.data.archivedThreadIds.some((id) => id === parentId) &&
        page.data.ownership.some(
          (entry) =>
            entry.threadId === parentId &&
            entry.owner === "external" &&
            entry.harnessId === harnessId,
        ) &&
        page.data.threads.some((row) => row.id === parentId && row.modelProvider === "codexhost")
      );
    } catch (error) {
      rethrowRelatedTransportFailure(error);
      return false;
    }
  }

  /**
   * Verify external child membership via Host's O(1) direct Native Session check (handles >150
   * children and rejects rolled-back children). Falls back to bounded parent `thread/list` only
   * when talking to a legacy Host/mock that does not implement `hostRead`.
   */
  private async verifyExternalRelationWithHost(
    parentId: string,
    childId: string,
    kind: RelatedThreadKind,
    archived: boolean | undefined,
  ): Promise<boolean> {
    try {
      const raw = await this.host.request<unknown>(RELATED_THREADS_HOST_READ_METHOD, {
        mode: "verifyExternalRelation",
        parentId,
        childId,
        kind,
      });
      const parsed = relatedThreadHostReadResultSchema.safeParse(raw);
      return (
        parsed.success &&
        parsed.data.mode === "verifyExternalRelation" &&
        parsed.data.owner === "external" &&
        parsed.data.verified
      );
    } catch (error) {
      if (!isRelatedHostReadMethodUnavailable(error)) throw error;
    }
    return (
      (await this.verifyListedUnderParent(parentId, childId, kind, Boolean(archived))) ||
      (archived === undefined &&
        (await this.verifyListedUnderParent(parentId, childId, kind, true)))
    );
  }

  /** Directory and legacy membership checks must request the same parent/kind scope. */
  private listRelatedPage(
    parentId: string,
    kind: RelatedThreadKind,
    archived: boolean,
    limit: number,
    cursor?: string | null,
  ): Promise<ThreadListPageResponse> {
    return this.host.request("thread/list", {
      ...(kind === "subagent"
        ? { parentThreadId: parentId, sourceKinds: ["subAgentThreadSpawn"] }
        : { attachedToThreadId: parentId }),
      archived,
      limit,
      sortKey: "recency_at",
      sortDirection: "desc",
      modelProviders: [],
      ...(cursor ? { cursor } : {}),
    });
  }

  private async verifyListedUnderParent(
    parentId: string,
    childId: string,
    kind: RelatedThreadKind,
    archived: boolean,
  ): Promise<boolean> {
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    for (let pageIndex = 0; pageIndex < MAX_VERIFY_PAGES; pageIndex += 1) {
      const page = await this.listRelatedPage(parentId, kind, archived, 50, cursor);
      const match = (page.data ?? []).find((row) => row.id === childId);
      if (match) {
        const relation = classifyThreadVisibility(match);
        return (
          match.modelProvider === "codexhost" &&
          relation.visibility === "viewable" &&
          relation.kind === kind &&
          relation.parentId === parentId
        );
      }
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return false;
  }

  private async buildSummary(
    parentId: string,
    kind: RelatedThreadKind,
    thread: ChThread,
    harnessId: string,
  ): Promise<RelatedThreadSummary> {
    const harnessName = await this.harnessName(harnessId);
    const createdAt =
      typeof thread.createdAt === "number" && Number.isFinite(thread.createdAt)
        ? thread.createdAt * 1_000
        : undefined;
    const spawn = directSpawnSource(thread.source);
    const nickname = nonEmptyString(thread.agentNickname) ?? nonEmptyString(spawn?.agent_nickname);
    const role = nonEmptyString(thread.agentRole) ?? nonEmptyString(spawn?.agent_role);
    const pathLabel = agentPathLeaf(thread.agentPath) ?? agentPathLeaf(spawn?.agent_path);
    const title = resolveRelatedThreadTitle(kind, thread, { nickname, role, pathLabel });
    const agentNickname = nickname ?? thread.agentNickname;
    const agentRole = role ?? thread.agentRole;
    return {
      hostId: LOCAL_HOST_ID,
      parentId,
      childId: thread.id,
      kind,
      title,
      harnessId,
      harnessName,
      status: mapThreadStatus(thread.status),
      updatedAt: threadRecencyMs(thread),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(typeof thread.archived === "boolean" ? { archived: thread.archived } : {}),
      ...(thread.ephemeral === true ? { ephemeral: true } : {}),
      ...(thread.model !== undefined ? { model: thread.model ?? null } : {}),
      ...(thread.reasoningEffort !== undefined
        ? { reasoningEffort: thread.reasoningEffort ?? null }
        : {}),
      ...(agentNickname !== undefined ? { agentNickname } : {}),
      ...(agentRole !== undefined ? { agentRole } : {}),
      sourceKind: sourceKindLabel(thread),
    };
  }

  private async verifyDirectRelation(
    parentId: string,
    childId: string,
    kind: RelatedThreadKind,
  ): Promise<{ thread: ChThread; owner: ThreadOwnership; harnessId: string }> {
    if (parentId === childId) {
      throw new RpcError(
        "related-thread/relation-conflict",
        "A Thread cannot be its own related child.",
      );
    }
    // 1. Verify visible parent exists and is openable in the main view.
    await this.verifyVisibleParent(parentId);

    // 2. Confirm child ownership & read child metadata.
    const childOwner = await this.readOwner(childId);
    const thread = await this.readThreadMetadata(childId, childOwner);

    // 3. Classify with the single unified visibility/relation rule.
    const classification = classifyThreadVisibility(thread);
    if (classification.visibility === "ordinary") {
      throw new RpcError(
        "related-thread/relation-mismatch",
        "Target Thread is an ordinary conversation, not a hidden related Thread.",
      );
    }
    if (classification.visibility === "hidden-unviewable") {
      // An ephemeral Side Chat created earlier in this Web session stays usable until the
      // Host epoch changes; it is never reachable from the persistent catalog.
      const sessionSideChat =
        classification.reason === "ephemeral" && kind === "sidechat"
          ? this.sessionSideChats.get(childId)
          : undefined;
      const metadataParent =
        nonEmptyString(thread.attachedToThreadId) ?? nonEmptyString(thread.forkedFromId);
      if (
        !sessionSideChat ||
        sessionSideChat.parentId !== parentId ||
        sessionSideChat.epoch !== this.epoch ||
        (metadataParent !== undefined && metadataParent !== parentId)
      ) {
        if (classification.reason === "relation-conflict") {
          throw new RpcError(
            "related-thread/relation-conflict",
            "Related Thread reports conflicting parent metadata.",
          );
        }
        throw new RpcError(
          "related-thread/unavailable",
          `Target Thread is not viewable in the related-thread viewer (${classification.reason}).`,
        );
      }
    }
    if (classification.visibility === "viewable") {
      if (classification.kind !== kind) {
        throw new RpcError(
          "related-thread/kind-mismatch",
          kind === "sidechat"
            ? "Target Thread is a subagent, not a persistent Side Chat."
            : "Target Thread is an attached Side Chat, not a subagent.",
        );
      }
      if (classification.parentId !== parentId) {
        throw new RpcError(
          "related-thread/relation-mismatch",
          "Target Thread does not belong directly to the requested parent.",
        );
      }
    }

    // 4. External Threads must additionally match the parent's current Native Session (rollback guard & >150 support).
    if (childOwner.owner === "external") {
      const confirmed = await this.verifyExternalRelationWithHost(
        parentId,
        childId,
        kind,
        thread.archived,
      ).catch((error: unknown) => {
        rethrowRelatedTransportFailure(error);
        return false;
      });
      if (!confirmed) {
        throw new RpcError(
          "related-thread/not-found",
          "External related Thread is no longer attached to the parent's active Native Session.",
        );
      }
    }

    return { thread, owner: childOwner, harnessId: harnessIdOf(childOwner) };
  }

  private async listRelatedPartitionPage(input: {
    parentId: string;
    kind: RelatedThreadKind;
    archived: boolean;
    limit: number;
    rawCursor: string | undefined;
    requestEpoch: string | null;
    seenIds: Set<string>;
  }): Promise<{ items: RelatedThreadSummary[]; nextRawCursor: string | null }> {
    const page = await this.listRelatedPage(
      input.parentId,
      input.kind,
      input.archived,
      input.limit,
      input.rawCursor,
    );
    this.assertEpochUnchanged(input.requestEpoch, "listing related Threads");

    const candidates: ChThread[] = [];
    for (const row of page.data ?? []) {
      if (!row || typeof row.id !== "string" || !row.id || row.id === input.parentId) continue;
      if (input.seenIds.has(row.id)) continue;
      const classification = classifyThreadVisibility(row);
      if (
        classification.visibility !== "viewable" ||
        classification.kind !== input.kind ||
        classification.parentId !== input.parentId
      ) {
        continue;
      }
      input.seenIds.add(row.id);
      candidates.push(row);
    }

    const ownerships = await this.readOwnerships(candidates.map((row) => row.id));
    this.assertEpochUnchanged(input.requestEpoch, "verifying related Thread ownership");

    const items: RelatedThreadSummary[] = [];
    for (const row of candidates) {
      const entry = ownerships.get(row.id);
      if (!entry) continue;
      if ((entry.owner === "external") !== (row.modelProvider === "codexhost")) continue;
      const harnessId = harnessIdOf(entry);
      if (!harnessId) continue;
      this.knownChildren.set(row.id, { parentId: input.parentId, kind: input.kind });
      items.push(await this.buildSummary(input.parentId, input.kind, row, harnessId));
    }

    this.assertEpochUnchanged(input.requestEpoch, "finalizing related Thread list");

    if (page.nextCursor && page.nextCursor === input.rawCursor) {
      throw new RpcError(
        "related-thread/invalid-cursor",
        "Host thread/list cursor did not advance.",
      );
    }

    return {
      items,
      nextRawCursor:
        typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : null,
    };
  }

  /** Summaries for ephemeral Side Chats created in this Web session and still in this Host epoch. */
  private async listSessionSideChats(
    parentId: string,
    requestEpoch: string | null,
    seenIds: ReadonlySet<string>,
  ): Promise<RelatedThreadSummary[]> {
    const items: RelatedThreadSummary[] = [];
    for (const [childId, sessionSideChat] of this.sessionSideChats) {
      if (
        sessionSideChat.parentId !== parentId ||
        sessionSideChat.epoch !== requestEpoch ||
        seenIds.has(childId)
      ) {
        continue;
      }
      try {
        const owner = await this.readOwner(childId);
        const thread = await this.readThreadMetadata(childId, owner);
        if (thread.ephemeral !== true) continue;
        this.knownChildren.set(childId, { parentId, kind: "sidechat" });
        items.push(await this.buildSummary(parentId, "sidechat", thread, harnessIdOf(owner)));
      } catch (error) {
        rethrowRelatedTransportFailure(error);
        this.sessionSideChats.delete(childId);
      }
    }
    this.assertEpochUnchanged(requestEpoch, "listing session Side Chats");
    return items;
  }

  /**
   * Collect every Turn ID the new ephemeral Side Chat inherited at fork time.
   *
   * The fork response is only one source: paginated official Threads no longer
   * backfill the full history into `thread.turns`, so trusting the response alone
   * leaks older parent Turns into the Side Chat view. Enumerate the child's own
   * history instead (it contains exactly the inherited Turns before any prompt is
   * sent) and union it with whatever the response carried. Fails closed when the
   * inherited boundary cannot be enumerated completely.
   */
  private async collectInheritedTurnIds(input: {
    parentId: string;
    childId: string;
    childThread: ChThread;
    childOwner: ThreadOwnership;
    responseTurnIds: ReadonlySet<string>;
    requestEpoch: string | null;
  }): Promise<Set<string>> {
    const { parentId, childId, childThread, childOwner, requestEpoch } = input;
    const inheritedTurnIds = new Set(input.responseTurnIds);
    const unboundable = (): RpcError =>
      new RpcError(
        "related-thread/create-unavailable",
        "Inherited Side Chat history could not be bounded. Do not retry automatically.",
        { parentId, childId },
      );
    const collect = (turns: readonly unknown[]): void => {
      for (const turn of turns) {
        if (isRecord(turn) && typeof turn.id === "string" && turn.id) inheritedTurnIds.add(turn.id);
      }
    };

    if (childOwner.owner === "external") {
      let cursor: string | null = null;
      for (let page = 0; page < MAX_INHERITED_ENUMERATION_PAGES; page += 1) {
        const raw: unknown = await this.host.request(RELATED_THREADS_HOST_READ_METHOD, {
          mode: "readHistory",
          parentId,
          childId,
          kind: "sidechat",
          limit: INHERITED_ENUMERATION_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        });
        this.assertEpochUnchanged(requestEpoch, "bounding inherited Side Chat history");
        const parsed = relatedThreadHostReadResultSchema.safeParse(raw);
        if (!parsed.success || parsed.data.mode !== "readHistory") throw unboundable();
        const scoped = parsed.data;
        if (!scoped.bodyAvailable) {
          // Cold/no-history ephemeral forks carry no Turns to bound; the fork
          // response above already holds whatever history the Host returned.
          return inheritedTurnIds;
        }
        collect(scoped.data);
        const { nextCursor } = scoped;
        if (nextCursor === null) return inheritedTurnIds;
        if (typeof nextCursor !== "string" || !nextCursor.length) throw unboundable();
        if (nextCursor === cursor) throw unboundable();
        cursor = nextCursor;
      }
      throw unboundable();
    }

    if (childThread.historyMode === "legacy") {
      const full = await this.host.request<{ thread?: ChThread }>("thread/read", {
        threadId: childId,
        includeTurns: true,
      });
      this.assertEpochUnchanged(requestEpoch, "bounding inherited Side Chat history");
      if (!full.thread || full.thread.id !== childId) throw unboundable();
      collect(full.thread.turns ?? []);
      return inheritedTurnIds;
    }

    let cursor: string | null = null;
    for (let page = 0; page < MAX_INHERITED_ENUMERATION_PAGES; page += 1) {
      const pageResult: { data?: unknown[]; nextCursor?: string | null } = await this.host.request(
        "thread/turns/list",
        {
          threadId: childId,
          cursor,
          limit: INHERITED_ENUMERATION_PAGE_LIMIT,
          sortDirection: "desc",
          itemsView: "full",
        },
      );
      this.assertEpochUnchanged(requestEpoch, "bounding inherited Side Chat history");
      collect(pageResult.data ?? []);
      const nextCursor = typeof pageResult.nextCursor === "string" ? pageResult.nextCursor : null;
      if (nextCursor === null) return inheritedTurnIds;
      if (nextCursor === cursor) throw unboundable();
      cursor = nextCursor;
    }
    throw unboundable();
  }

  /**
   * Create a Side Chat by forking the visible parent: persistent chats attach to the
   * source (`attachToSource`), temporary ones are ephemeral. Both go through the same
   * Host `thread/fork` protocol Desktop uses (official passthrough or external owner),
   * then receive the boundary message marking inherited history as context only.
   */
  async handleCreate(raw: Record<string, unknown>): Promise<RelatedThreadCreateResponse> {
    this.assertOnline();
    const parsed = relatedThreadCreateRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new RpcError(
        "related-thread/invalid-request",
        "Invalid relatedThreads/create request.",
      );
    }
    const { hostId } = parsed.data;
    const ephemeral = parsed.data.ephemeral === true;
    this.assertLocalHost(hostId, parsed.data.parentId);
    const parentId = this.resolveAlias(parsed.data.parentId);
    const requestEpoch = this.epoch;

    await this.verifyVisibleParent(parentId);
    this.assertEpochUnchanged(requestEpoch, "verifying Side Chat parent");

    let forkResult: { thread?: { id?: unknown; turns?: unknown } };
    try {
      forkResult = await this.host.request("thread/fork", {
        threadId: parentId,
        excludeTurns: false,
        ...(ephemeral ? { ephemeral: true } : { attachToSource: true }),
      });
    } catch (error) {
      rethrowRelatedTransportFailure(error);
      throw new RpcError(
        "related-thread/create-unavailable",
        error instanceof Error ? error.message : "Side Chat could not be created.",
        { parentId },
      );
    }
    this.assertEpochUnchanged(requestEpoch, "creating Side Chat");
    const childId = forkResult.thread?.id;
    if (typeof childId !== "string" || !childId || childId === parentId) {
      throw new RpcError(
        "related-thread/create-unavailable",
        "Host did not confirm a distinct Side Chat Thread. Do not retry automatically.",
        { parentId },
      );
    }
    const inheritedTurnIds = new Set<string>();
    for (const turn of Array.isArray(forkResult.thread?.turns) ? forkResult.thread.turns : []) {
      if (isRecord(turn) && typeof turn.id === "string" && turn.id) inheritedTurnIds.add(turn.id);
    }

    const childOwner = await this.readOwner(childId);
    const childThread = await this.readThreadMetadata(childId, childOwner);
    const classification = classifyThreadVisibility(childThread);
    const metadataParent =
      nonEmptyString(childThread.attachedToThreadId) ?? nonEmptyString(childThread.forkedFromId);
    const relationOk = ephemeral
      ? childThread.ephemeral === true &&
        (metadataParent === undefined || metadataParent === parentId)
      : classification.visibility === "viewable" &&
        classification.kind === "sidechat" &&
        classification.parentId === parentId;
    if (!relationOk) {
      throw new RpcError(
        "related-thread/create-unavailable",
        "Host created a Thread that is not a Side Chat of this parent. Do not retry automatically.",
        { parentId },
      );
    }

    if (ephemeral) {
      // Bound the inherited boundary from the child's own enumerated history, not
      // only the fork response (which may not carry the full parent history).
      const boundedInheritedTurnIds = await this.collectInheritedTurnIds({
        parentId,
        childId,
        childThread,
        childOwner,
        responseTurnIds: inheritedTurnIds,
        requestEpoch,
      });
      this.sessionSideChats.set(childId, {
        parentId,
        epoch: requestEpoch,
        inheritedTurnIds: boundedInheritedTurnIds,
      });
    }
    this.knownChildren.set(childId, { parentId, kind: "sidechat" });

    // Mirror Desktop: mark everything before this boundary as reference-only context.
    // Best effort: the fork already carries the history natively if this is rejected.
    await this.host
      .request("thread/inject_items", {
        threadId: childId,
        items: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: [
                  "Side conversation boundary.",
                  "Everything before this boundary is inherited history from the parent thread. It is reference context only. It is not your current task.",
                  `Parent chat: ${JSON.stringify({ threadId: parentId, hostId: LOCAL_HOST_ID })}`,
                ].join("  "),
              },
            ],
          },
        ],
      })
      .catch(() => undefined);

    const summary = await this.buildSummary(
      parentId,
      "sidechat",
      childThread,
      harnessIdOf(childOwner),
    );
    this.assertEpochUnchanged(requestEpoch, "finalizing Side Chat creation");
    this.scheduleCatalogChanged(parentId, "sidechat", childId);
    return relatedThreadCreateResponseSchema.parse({
      target: { hostId: LOCAL_HOST_ID, parentId, childId, kind: "sidechat" },
      summary,
      ephemeral,
    });
  }

  /** Send one text turn to a verified Side Chat; replies stay out of the parent conversation. */
  async handlePrompt(raw: Record<string, unknown>): Promise<RelatedThreadPromptResponse> {
    this.assertOnline();
    const parsed = relatedThreadPromptRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new RpcError(
        "related-thread/invalid-request",
        "Invalid relatedThreads/prompt request.",
      );
    }
    const { hostId } = parsed.data;
    this.assertLocalHost(hostId, parsed.data.parentId, parsed.data.childId);
    const parentId = this.resolveAlias(parsed.data.parentId);
    const childId = this.resolveAlias(parsed.data.childId);
    const requestEpoch = this.epoch;

    const { thread } = await this.verifyDirectRelation(parentId, childId, "sidechat");
    if (thread.archived === true || thread.canAcceptDirectInput === false) {
      throw new RpcError(
        "related-thread/unavailable",
        "This Side Chat cannot accept new messages.",
        { parentId, childId },
      );
    }
    let started: unknown;
    try {
      started = await this.host.request("turn/start", {
        threadId: childId,
        input: [{ type: "text", text_elements: [], text: parsed.data.text }],
        ...(parsed.data.clientUserMessageId
          ? { clientUserMessageId: parsed.data.clientUserMessageId }
          : {}),
      });
    } catch (error) {
      rethrowRelatedTransportFailure(error);
      throw new RpcError(
        "related-thread/prompt-unavailable",
        error instanceof Error ? error.message : "Message could not be sent to this Side Chat.",
        { parentId, childId },
      );
    }
    this.assertEpochUnchanged(requestEpoch, "sending Side Chat message");
    let turnId: string | undefined;
    if (isRecord(started)) {
      const turn = isRecord(started.turn) ? started.turn : undefined;
      if (typeof turn?.id === "string" && turn.id) turnId = turn.id;
      else if (typeof started.turnId === "string" && started.turnId) turnId = started.turnId;
    }
    this.scheduleCatalogChanged(parentId, "sidechat", childId);
    if (this.watched.has(childId)) this.scheduleRefresh(childId, 0);
    return relatedThreadPromptResponseSchema.parse({
      accepted: true,
      ...(turnId ? { turnId } : {}),
    });
  }

  async handleList(raw: Record<string, unknown>): Promise<RelatedThreadListResponse> {
    this.assertOnline();
    const parsed = relatedThreadListRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new RpcError("related-thread/invalid-request", "Invalid relatedThreads/list request.");
    }
    const { hostId, kind } = parsed.data;
    const includeArchived = parsed.data.includeArchived === true;
    const limit = parsed.data.limit ?? DEFAULT_LIST_LIMIT;
    this.assertLocalHost(hostId, parsed.data.parentId);
    const parentId = this.resolveAlias(parsed.data.parentId);

    const requestEpoch = this.epoch;
    const scope = {
      scope: "list" as const,
      hostId,
      epoch: requestEpoch,
      parentId,
      kind,
      includeArchived,
    };
    const decodedCursor = decodeBoundCursor(parsed.data.cursor, scope);

    await this.verifyVisibleParent(parentId);
    this.assertEpochUnchanged(requestEpoch, "verifying parent visibility");

    const seenIds = new Set<string>();
    const encodeListCursor = (rawCursor: string, phase?: "active" | "archived"): string =>
      encodeBoundCursor({
        v: 1,
        ...scope,
        ...(phase !== undefined ? { phase } : {}),
        mode: "native",
        rawCursor,
      });

    if (!includeArchived) {
      const active = await this.listRelatedPartitionPage({
        parentId,
        kind,
        archived: false,
        limit,
        rawCursor: decodedCursor?.rawCursor,
        requestEpoch,
        seenIds,
      });
      // Session-local ephemeral Side Chats join only the first page; the persistent
      // catalog never lists them.
      const sessionItems =
        kind === "sidechat" && decodedCursor === null
          ? await this.listSessionSideChats(parentId, requestEpoch, seenIds)
          : [];
      return {
        hostId,
        parentId,
        kind,
        epoch: requestEpoch,
        items: [...active.items, ...sessionItems],
        nextCursor: active.nextRawCursor ? encodeListCursor(active.nextRawCursor) : null,
      };
    }

    // A cursor from the original includeArchived API continues its archived-only partition.
    const phase = decodedCursor ? (decodedCursor.phase ?? "archived") : "active";
    if (phase === "archived") {
      const rawCursor =
        decodedCursor?.rawCursor === ARCHIVED_PHASE_START_CURSOR
          ? undefined
          : decodedCursor?.rawCursor;
      const archived = await this.listRelatedPartitionPage({
        parentId,
        kind,
        archived: true,
        limit,
        rawCursor,
        requestEpoch,
        seenIds,
      });
      return {
        hostId,
        parentId,
        kind,
        epoch: requestEpoch,
        items: archived.items,
        nextCursor: archived.nextRawCursor
          ? encodeListCursor(archived.nextRawCursor, "archived")
          : null,
      };
    }

    const active = await this.listRelatedPartitionPage({
      parentId,
      kind,
      archived: false,
      limit,
      rawCursor: decodedCursor?.rawCursor,
      requestEpoch,
      seenIds,
    });
    if (active.nextRawCursor) {
      return {
        hostId,
        parentId,
        kind,
        epoch: requestEpoch,
        items: active.items,
        nextCursor: encodeListCursor(active.nextRawCursor, "active"),
      };
    }

    const remaining = limit - active.items.length;
    if (remaining > 0) {
      const archived = await this.listRelatedPartitionPage({
        parentId,
        kind,
        archived: true,
        limit: remaining,
        rawCursor: undefined,
        requestEpoch,
        seenIds,
      });
      return {
        hostId,
        parentId,
        kind,
        epoch: requestEpoch,
        items: [...active.items, ...archived.items],
        nextCursor: archived.nextRawCursor
          ? encodeListCursor(archived.nextRawCursor, "archived")
          : null,
      };
    }

    // Active partition filled this page exactly; probe archived partition with limit=1 so we only
    // advertise a follow-up cursor when archived children actually exist.
    const archivedProbe = await this.listRelatedPartitionPage({
      parentId,
      kind,
      archived: true,
      limit: 1,
      rawCursor: undefined,
      requestEpoch,
      seenIds: new Set(seenIds),
    });
    return {
      hostId,
      parentId,
      kind,
      epoch: requestEpoch,
      items: active.items,
      nextCursor:
        archivedProbe.items.length > 0 || archivedProbe.nextRawCursor !== null
          ? encodeListCursor(ARCHIVED_PHASE_START_CURSOR, "archived")
          : null,
    };
  }

  private async handleProbe(
    hostId: string,
    rawChildId: string,
  ): Promise<RelatedThreadProbeResponse> {
    this.assertLocalHost(hostId, rawChildId);
    const requestEpoch = this.epoch;
    const childId = this.resolveAlias(rawChildId);
    const thread = await this.readThreadMetadata(childId, await this.readOwner(childId));
    const classification = classifyThreadVisibility(thread);
    if (classification.visibility === "ordinary") {
      this.assertEpochUnchanged(requestEpoch, "probing Thread visibility");
      return { hidden: false };
    }
    if (classification.visibility === "hidden-unviewable") {
      this.assertEpochUnchanged(requestEpoch, "probing hidden Thread");
      return { hidden: true, viewable: false, reason: classification.reason };
    }
    try {
      const verified = await this.verifyDirectRelation(
        classification.parentId,
        childId,
        classification.kind,
      );
      this.assertEpochUnchanged(requestEpoch, "probing related Thread relation");
      const summary = await this.buildSummary(
        classification.parentId,
        classification.kind,
        verified.thread,
        verified.harnessId,
      );
      this.assertEpochUnchanged(requestEpoch, "finalizing related Thread probe");
      return {
        hidden: true,
        viewable: true,
        target: {
          hostId: LOCAL_HOST_ID,
          parentId: classification.parentId,
          childId,
          kind: classification.kind,
        },
        summary,
      };
    } catch (error) {
      rethrowRelatedTransportFailure(error);
      if (error instanceof RpcError && error.code === "related-thread/stale-epoch") {
        throw error;
      }
      return {
        hidden: true,
        viewable: false,
        reason: error instanceof RpcError ? error.code : "related-thread/unavailable",
      };
    }
  }

  async handleRead(
    raw: Record<string, unknown>,
  ): Promise<RelatedThreadReadResponse | RelatedThreadProbeResponse> {
    this.assertOnline();
    const parsed = relatedThreadReadRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new RpcError("related-thread/invalid-request", "Invalid relatedThreads/read request.");
    }
    if (parsed.data.probe === true) {
      return this.handleProbe(parsed.data.hostId, parsed.data.childId);
    }

    const { hostId, kind } = parsed.data;
    const limit = parsed.data.limit ?? DEFAULT_READ_LIMIT;
    this.assertLocalHost(hostId, parsed.data.parentId, parsed.data.childId);
    const parentId = this.resolveAlias(parsed.data.parentId);
    const childId = this.resolveAlias(parsed.data.childId);

    const requestEpoch = this.epoch;
    const scope = { scope: "read" as const, hostId, epoch: requestEpoch, parentId, kind, childId };
    const decodedCursor = decodeBoundCursor(parsed.data.cursor, scope);

    const { thread, owner, harnessId } = await this.verifyDirectRelation(parentId, childId, kind);
    const history = await readSafeRelatedHistoryPage({
      host: this.host,
      thread,
      parentId,
      kind,
      owner: owner.owner,
      harnessId,
      cursor: decodedCursor,
      limit,
      resolveImage: (source, name, context) =>
        this.resolveRelatedImage(scope, source, name, context),
    }).catch((error: unknown) => {
      rethrowRelatedTransportFailure(error);
      throw error;
    });
    this.assertEpochUnchanged(requestEpoch, "reading related Thread history");

    const summary = await this.buildSummary(parentId, kind, thread, harnessId);
    this.assertEpochUnchanged(requestEpoch, "finalizing related Thread read");

    const nextCursor = history.nextRawCursor
      ? encodeBoundCursor({
          v: 1,
          ...scope,
          mode: history.cursorMode,
          rawCursor: history.nextRawCursor,
        })
      : null;

    const watched = this.watched.get(childId);
    const liveSupported = watched
      ? watched.liveActive
      : Boolean(this.host.realtime?.followThread && this.realtimeOnline);

    const sessionSideChat = kind === "sidechat" ? this.sessionSideChats.get(childId) : undefined;
    const rawTurns = history.turns;
    let filteredTurns = rawTurns;
    let reachesInheritedBoundary = false;
    if (sessionSideChat && sessionSideChat.parentId === parentId) {
      filteredTurns = rawTurns.filter((turn) => !sessionSideChat.inheritedTurnIds.has(turn.id));
      // Inherited Turns are a chronological prefix of the forked history, so once a
      // page contains any of them every older Turn is inherited too: paging further
      // would only surface empty pages behind a ghost "load older" button.
      reachesInheritedBoundary = rawTurns.some((turn) =>
        sessionSideChat.inheritedTurnIds.has(turn.id),
      );
    }
    const boundedNextCursor = reachesInheritedBoundary ? null : nextCursor;
    return {
      hostId,
      parentId,
      childId,
      kind,
      epoch: requestEpoch,
      summary,
      turns: filteredTurns,
      nextCursor: boundedNextCursor,
      hasOlder: boundedNextCursor !== null,
      liveSupported,
      ...(history.bodyUnavailableReason
        ? { bodyUnavailableReason: history.bodyUnavailableReason }
        : {}),
    };
  }

  private async handleFollow(raw: Record<string, unknown>, sink: StreamSink): Promise<void> {
    const parsed = relatedThreadFollowRequestSchema.safeParse(raw);
    if (!parsed.success) {
      sink.fail("related-thread/invalid-request", "Invalid relatedThreads/follow request.");
      return;
    }
    const { hostId, kind } = parsed.data;
    const limit = parsed.data.limit ?? DEFAULT_READ_LIMIT;
    let parentId: string;
    let childId: string;
    try {
      this.assertOnline();
      this.assertLocalHost(hostId, parsed.data.parentId, parsed.data.childId);
      parentId = this.resolveAlias(parsed.data.parentId);
      childId = this.resolveAlias(parsed.data.childId);
    } catch (error) {
      const rpc =
        error instanceof RpcError
          ? error
          : new RpcError("related-thread/invalid-request", String(error));
      sink.fail(rpc.code, rpc.message, rpc.details);
      return;
    }

    try {
      await this.verifyDirectRelation(parentId, childId, kind);
    } catch (error) {
      const rpc =
        error instanceof RpcError
          ? error
          : new RpcError("related-thread/unavailable", String(error));
      sink.fail(rpc.code, rpc.message, rpc.details);
      return;
    }

    if (sink.closed || this.closed) return;

    const follower: ChildFollower = { sink, parentId, childId, kind, limit, revision: 0 };
    let watched = this.watched.get(childId);
    if (!watched) {
      watched = {
        childId,
        followers: new Set(),
        controller: new AbortController(),
        liveActive: false,
        retryAttempt: 0,
        pending: new Set(),
      };
      this.watched.set(childId, watched);
    }
    watched.followers.add(follower);

    sink.onClose(() => {
      this.detachFollower(childId, follower);
    });

    await this.queueSnapshots(watched, [follower]);
  }

  private detachFollower(childId: string, follower: ChildFollower): void {
    const watched = this.watched.get(childId);
    if (!watched) return;
    watched.followers.delete(follower);
    watched.pending.delete(follower);
    if (watched.followers.size === 0) {
      this.clearFollowTimers(watched);
      watched.controller.abort();
      this.watched.delete(childId);
    }
  }

  private clearFollowTimers(watched: WatchedChild): void {
    clearTimeout(watched.timer);
    clearTimeout(watched.retryTimer);
    delete watched.timer;
    delete watched.retryTimer;
  }

  private async ensureFollowThread(watched: WatchedChild): Promise<void> {
    if (!this.host.realtime?.followThread || !this.realtimeOnline) {
      watched.liveActive = false;
      return;
    }
    if (watched.retryTimer !== undefined) return;
    if (watched.ready) return watched.ready;
    const retry = () => {
      if (this.watched.get(watched.childId) !== watched || watched.ready !== ready) return;
      delete watched.ready;
      watched.liveActive = false;
      if (
        watched.connectedAt !== undefined &&
        Date.now() - watched.connectedAt >= this.followRetryMs
      ) {
        watched.retryAttempt = 0;
      }
      delete watched.connectedAt;
      const maxDelayMs = Math.max(this.followRetryMs, MAX_FOLLOW_RETRY_MS);
      const delayMs = Math.min(this.followRetryMs * 2 ** watched.retryAttempt, maxDelayMs);
      watched.retryAttempt += 1;
      // History invalidations still run at their normal cadence during attach backoff.
      watched.retryTimer = setTimeout(() => {
        delete watched.retryTimer;
        void this.queueSnapshots(watched, watched.followers);
      }, delayMs);
    };
    const ready: Promise<void> = this.host.realtime
      .followThread(watched.childId, watched.controller.signal, retry)
      .then(() => {
        if (this.watched.get(watched.childId) === watched && watched.ready === ready) {
          watched.liveActive = true;
          watched.connectedAt = Date.now();
        }
      })
      .catch(retry);
    watched.ready = ready;
    return ready;
  }

  private async pushSnapshotToFollower(
    follower: ChildFollower,
    watched: WatchedChild,
  ): Promise<void> {
    const revision = follower.revision;
    const isStale = () => follower.sink.closed || this.closed || follower.revision !== revision;
    if (isStale()) return;
    try {
      const result = (await this.handleRead({
        hostId: LOCAL_HOST_ID,
        parentId: follower.parentId,
        childId: follower.childId,
        kind: follower.kind,
        limit: follower.limit,
      })) as RelatedThreadReadResponse;
      if (isStale()) return;
      const frame: RelatedThreadFollowFrame = {
        type: "snapshot",
        epoch: result.epoch,
        summary: result.summary,
        turns: result.turns,
        nextCursor: result.nextCursor,
        hasOlder: result.hasOlder,
        liveSupported: watched.liveActive,
        ...(result.bodyUnavailableReason
          ? { bodyUnavailableReason: result.bodyUnavailableReason }
          : {}),
      };
      follower.sink.push(frame);
    } catch (error) {
      if (isStale()) return;
      const code = error instanceof RpcError ? error.code : "related-thread/unavailable";
      const message = error instanceof Error ? error.message : String(error);
      if (code === "host/offline" || code === "related-thread/stale-epoch") {
        follower.sink.push({
          type: "status",
          state: "reconnecting",
          reason: message,
        } satisfies RelatedThreadFollowFrame);
        return;
      }
      follower.sink.push({
        type: "unavailable",
        code,
        message,
      } satisfies RelatedThreadFollowFrame);
    }
  }

  private scheduleRefresh(childId: string, delayMs: number): void {
    const watched = this.watched.get(childId);
    if (!watched || this.closed) return;
    clearTimeout(watched.timer);
    watched.timer = setTimeout(() => {
      delete watched.timer;
      void this.queueSnapshots(watched, watched.followers);
    }, delayMs);
  }

  private queueSnapshots(watched: WatchedChild, followers: Iterable<ChildFollower>): Promise<void> {
    for (const follower of followers) watched.pending.add(follower);
    // Install the shared drain before an attach or read can trigger another invalidation.
    return (watched.refreshing ??= Promise.resolve().then(() => this.flushRefresh(watched)));
  }

  private async flushRefresh(watched: WatchedChild): Promise<void> {
    try {
      // A join targets only its viewer. Changes during a read stage one more pass.
      while (
        watched.pending.size &&
        !this.closed &&
        this.watched.get(watched.childId) === watched
      ) {
        const batch = [...watched.pending];
        watched.pending.clear();
        await this.ensureFollowThread(watched);
        for (const follower of batch) await this.pushSnapshotToFollower(follower, watched);
      }
    } finally {
      delete watched.refreshing;
    }
  }

  private onRealtimeEvent(event: HostClientUpdate): void {
    if (this.closed) return;
    if (event.type === "connection") {
      this.realtimeOnline = event.online;
      for (const watched of this.watched.values()) {
        if (!event.online) {
          this.clearFollowTimers(watched);
          delete watched.ready;
          watched.liveActive = false;
          for (const follower of watched.followers) {
            follower.revision++;
            if (!follower.sink.closed) {
              follower.sink.push({
                type: "status",
                state: "reconnecting",
              } satisfies RelatedThreadFollowFrame);
            }
          }
        }
      }
      return;
    }
    if (event.type === "hello") {
      const oldEpoch = this.epoch;
      this.epoch = event.cursor.epoch;
      this.realtimeOnline = true;
      if (this.epoch !== oldEpoch) {
        this.knownChildren.clear();
        this.sessionSideChats.clear();
      }
      this.purgeImageTokensForOldEpochs();
      for (const [childId, watched] of this.watched) {
        watched.retryAttempt = 0;
        this.scheduleRefresh(childId, this.debounceMs);
      }
      this.events?.emit(RELATED_THREADS_CHANGED_EVENT, {} satisfies RelatedThreadsChangedEvent);
      return;
    }
    if (event.type === "related-threads-changed") {
      if (event.childId) {
        this.knownChildren.set(event.childId, { parentId: event.parentId, kind: event.kind });
      }
      this.scheduleCatalogChanged(event.parentId, event.kind, event.childId);
      return;
    }
    if (event.type === "changed") {
      const knownChild = this.knownChildren.get(event.threadId);
      if (
        knownChild &&
        (event.method === "thread/started" ||
          event.method === "thread/status/changed" ||
          event.method === "thread/name/updated" ||
          event.method === "thread/archived" ||
          event.method === "thread/unarchived" ||
          event.method === "thread/deleted" ||
          event.method === "turn/started" ||
          event.method === "turn/completed")
      ) {
        if (event.method === "thread/deleted") this.knownChildren.delete(event.threadId);
        this.scheduleCatalogChanged(knownChild.parentId, knownChild.kind, event.threadId);
      }
      if (event.method === "thread/deleted" || event.method === "thread/archived") {
        this.purgeImageTokensForThread(event.threadId, event.method === "thread/deleted");
      }
      if (event.method === "thread/deleted") this.sessionSideChats.delete(event.threadId);
      if (
        event.method === "thread/archived" ||
        event.method === "thread/deleted" ||
        event.method === "thread/unarchived"
      ) {
        for (const entry of this.watched.values()) {
          const affected = [...entry.followers].filter(
            (follower) => follower.parentId === event.threadId,
          );
          if (!affected.length) continue;
          for (const follower of affected) follower.revision++;
          void this.queueSnapshots(entry, affected);
        }
      }
      const watched = this.watched.get(event.threadId);
      if (!watched) return;
      if (event.method === "thread/closed") return;
      if (event.method === "thread/deleted") {
        this.clearFollowTimers(watched);
        watched.controller.abort();
        for (const follower of watched.followers) {
          if (!follower.sink.closed) {
            follower.sink.push({
              type: "unavailable",
              code: "related-thread/deleted",
              message: "This related Thread was deleted.",
            } satisfies RelatedThreadFollowFrame);
            follower.sink.end();
          }
        }
        watched.followers.clear();
        this.watched.delete(event.threadId);
        return;
      }
      this.scheduleRefresh(
        event.threadId,
        isUrgentChangeMethod(event.method) ? 0 : this.debounceMs,
      );
    }
  }
}
