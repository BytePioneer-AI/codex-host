/**
 * Per-room Group Chat composer draft store aligned with ordinary session draft semantics:
 * - In-memory per `roomId` state survives switching between groups and ordinary sessions:
 *   `MentionDraft` (text + structured `@` spans), pending/uploaded attachments (with store-owned
 *   `blob:` preview URLs and background uploads), quoted `replyTarget`, and in-flight send status.
 * - `localStorage` persists non-empty `MentionDraft` entries with 180 ms debouncing and immediate
 *   flush on switch/unmount, voice insertion, send/clear, page unload, and store disposal.
 * - Empty room entries are pruned from both memory and `localStorage`.
 */
import {
  GROUP_ATTACHMENT_MAX_CONCURRENT_UPLOADS,
  type GroupAttachment,
  type GroupMessage,
} from "@codexhost/shared-contracts";
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import type { ResponseAnnotationAnchor } from "@deepseek-ai/dsh-client-ui-primitives";
import { abortGroupAttachmentUpload, uploadGroupAttachment } from "./group-attachment-transfer.ts";
import type { ComposerMentionSpan, MentionDraft } from "./reply-target.ts";

export const GROUP_COMPOSER_DRAFTS_STORAGE_KEY = "codexhost.groups.composerDrafts.v1";
export const GROUP_DRAFT_PERSIST_DEBOUNCE_MS = 180;
export const MAX_GROUP_COMPOSER_ATTACHMENTS = 12;

export interface GroupDraftAnnotationInput {
  readonly text: string;
  readonly annotation?: string | undefined;
  readonly from?: string | undefined;
  readonly seq?: number | undefined;
  readonly anchor?: ResponseAnnotationAnchor | undefined;
}

export interface GroupDraftAnnotation {
  readonly id: string;
  readonly text: string;
  readonly annotation?: string;
  readonly from?: string;
  readonly seq?: number;
  readonly anchor?: ResponseAnnotationAnchor;
}

export interface GroupPendingAttachment {
  readonly id: string;
  readonly name: string;
  readonly bytes: number;
  readonly isImage: boolean;
  readonly previewUrl?: string;
  readonly status: "uploading" | "ready" | "error";
  readonly uploaded?: GroupAttachment;
  readonly error?: string;
}

export interface GroupComposerDraftSnapshot {
  readonly draft: MentionDraft;
  readonly draftRev: number;
  readonly attachments: readonly GroupPendingAttachment[];
  readonly annotations: readonly GroupDraftAnnotation[];
  readonly hoveredAnnotationId: string | null;
  readonly replyTarget: GroupMessage | null;
  readonly sending: boolean;
  readonly sendError: string | null;
}

export interface GroupComposerDraftStoreOptions {
  readonly persist?: boolean;
  readonly uploadAttachment?: (
    roomId: string,
    file: File,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<GroupAttachment>;
  /**
   * Desktop Host uploads are room-bound claims: enable the bounded upload queue,
   * cancellation, and claim release used only by surfaces with Host transfers.
   */
  readonly hostAttachmentTransfers?: boolean;
}

interface PendingUpload {
  readonly roomId: string;
  readonly file: File;
  state: "queued" | "active";
  controller?: AbortController | undefined;
}

const EMPTY_MENTION_DRAFT: MentionDraft = Object.freeze({
  text: "",
  spans: Object.freeze([]),
});

export const EMPTY_GROUP_COMPOSER_DRAFT: GroupComposerDraftSnapshot = Object.freeze({
  draft: EMPTY_MENTION_DRAFT,
  draftRev: 0,
  attachments: Object.freeze([]),
  annotations: Object.freeze([]),
  hoveredAnnotationId: null,
  replyTarget: null,
  sending: false,
  sendError: null,
});

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || /\.(?:png|jpe?g|webp|gif|heic|heif)$/iu.test(file.name);
}

function isSnapshotEmpty(snapshot: GroupComposerDraftSnapshot): boolean {
  return (
    snapshot.draft.text === "" &&
    snapshot.draft.spans.length === 0 &&
    snapshot.attachments.length === 0 &&
    snapshot.annotations.length === 0 &&
    snapshot.replyTarget === null &&
    !snapshot.sending
  );
}

function sameMentionDraft(a: MentionDraft, b: MentionDraft): boolean {
  if (a === b) return true;
  if (a.text !== b.text || a.spans.length !== b.spans.length) return false;
  for (let i = 0; i < a.spans.length; i += 1) {
    const left = a.spans[i]!;
    const right = b.spans[i]!;
    if (
      left.start !== right.start ||
      left.end !== right.end ||
      left.token !== right.token ||
      left.label !== right.label ||
      left.target !== right.target
    ) {
      return false;
    }
  }
  return true;
}

/** Validate and normalize one persisted `MentionDraft` from browser storage. */
export function parseStoredMentionDraft(value: unknown): MentionDraft | undefined {
  if (typeof value === "string") {
    return value.length > 0 ? { text: value, spans: [] } : undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.text !== "string" || record.text.length === 0) return undefined;
  const text = record.text;
  const spans: ComposerMentionSpan[] = [];
  if (Array.isArray(record.spans)) {
    let lastEnd = 0;
    for (const raw of record.spans) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      if (
        typeof item.start !== "number" ||
        typeof item.end !== "number" ||
        !Number.isInteger(item.start) ||
        !Number.isInteger(item.end) ||
        typeof item.token !== "string" ||
        typeof item.label !== "string" ||
        typeof item.target !== "string"
      ) {
        continue;
      }
      if (
        item.start < lastEnd ||
        item.end <= item.start ||
        item.end > text.length ||
        text.slice(item.start, item.end) !== item.token
      ) {
        continue;
      }
      spans.push({
        start: item.start,
        end: item.end,
        token: item.token,
        label: item.label,
        target: item.target,
      });
      lastEnd = item.end;
    }
  }
  return { text, spans };
}

function readPersistedGroupDrafts(): Record<string, MentionDraft> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(scopeRelayV2StorageKey(GROUP_COMPOSER_DRAFTS_STORAGE_KEY));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, MentionDraft> = {};
    for (const [roomId, value] of Object.entries(parsed)) {
      if (!roomId) continue;
      const draft = parseStoredMentionDraft(value);
      if (draft !== undefined) result[roomId] = draft;
    }
    return result;
  } catch {
    return {};
  }
}

function writePersistedGroupDrafts(map: Readonly<Record<string, MentionDraft>>): void {
  try {
    if (typeof localStorage === "undefined") return;
    const key = scopeRelayV2StorageKey(GROUP_COMPOSER_DRAFTS_STORAGE_KEY);
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    /* ignore storage quota or private mode errors */
  }
}

export class GroupComposerDraftStore {
  private readonly entries = new Map<string, GroupComposerDraftSnapshot>();
  private readonly listenersByRoom = new Map<string, Set<() => void>>();
  private readonly ownedPreviewUrls = new Set<string>();
  private readonly persistEnabled: boolean;
  private readonly uploadAttachment: (
    roomId: string,
    file: File,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<GroupAttachment>;
  private readonly hostAttachmentTransfers: boolean;
  private readonly pendingUploads = new Map<string, PendingUpload>();
  private readonly uploadQueue: string[] = [];
  private activeUploads = 0;
  private attachmentSeq = 0;
  private annotationSeq = 0;
  private revSeq = 0;
  private persistDirty = false;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private removeUnloadFlush: (() => void) | undefined;
  private disposed = false;

  constructor(options: GroupComposerDraftStoreOptions = {}) {
    this.persistEnabled = options.persist ?? true;
    this.uploadAttachment = options.uploadAttachment ?? uploadGroupAttachment;
    this.hostAttachmentTransfers = options.hostAttachmentTransfers === true;
    if (this.persistEnabled) {
      const persisted = readPersistedGroupDrafts();
      for (const [roomId, draft] of Object.entries(persisted)) {
        this.revSeq += 1;
        this.entries.set(roomId, {
          draft,
          draftRev: this.revSeq,
          attachments: [],
          annotations: [],
          hoveredAnnotationId: null,
          replyTarget: null,
          sending: false,
          sendError: null,
        });
      }
    }
  }

  subscribe(roomId: string, listener: () => void): () => void {
    let set = this.listenersByRoom.get(roomId);
    if (set === undefined) {
      set = new Set();
      this.listenersByRoom.set(roomId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listenersByRoom.get(roomId);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.listenersByRoom.delete(roomId);
    };
  }

  getSnapshot(roomId: string): GroupComposerDraftSnapshot {
    return this.entries.get(roomId) ?? EMPTY_GROUP_COMPOSER_DRAFT;
  }

  hasRoomEntry(roomId: string): boolean {
    return this.entries.has(roomId);
  }

  updateDraft(
    roomId: string,
    next: MentionDraft | ((prev: MentionDraft) => MentionDraft),
    options?: { readonly clearError?: boolean },
  ): boolean {
    if (this.disposed) return false;
    const current = this.getSnapshot(roomId);
    const resolved = typeof next === "function" ? next(current.draft) : next;
    const draftChanged = !sameMentionDraft(current.draft, resolved);
    const errorChanged = options?.clearError === true && current.sendError !== null;
    if (!draftChanged && !errorChanged) return false;
    const normalizedDraft =
      resolved.text === "" && resolved.spans.length === 0 ? EMPTY_MENTION_DRAFT : resolved;
    this.revSeq += 1;
    this.commitRoom(roomId, {
      ...current,
      draft: normalizedDraft,
      draftRev: draftChanged ? this.revSeq : current.draftRev,
      ...(draftChanged || options?.clearError === true ? { sendError: null } : {}),
    });
    if (draftChanged) this.schedulePersistence();
    return true;
  }

  /** Compare-and-swap draft mutation used by asynchronous voice transcription insertion. */
  updateDraftIfRev(
    roomId: string,
    expectedRev: number,
    updater: (prev: MentionDraft) => MentionDraft,
    options?: { readonly clearError?: boolean },
  ): boolean {
    if (this.disposed) return false;
    const current = this.getSnapshot(roomId);
    if (current.sending || current.draftRev !== expectedRev) return false;
    const resolved = updater(current.draft);
    const normalizedDraft =
      resolved.text === "" && resolved.spans.length === 0 ? EMPTY_MENTION_DRAFT : resolved;
    this.revSeq += 1;
    this.commitRoom(roomId, {
      ...current,
      draft: normalizedDraft,
      draftRev: this.revSeq,
      ...(options?.clearError === true ? { sendError: null } : {}),
    });
    this.schedulePersistence();
    return true;
  }

  setReplyTarget(roomId: string, replyTarget: GroupMessage | null): void {
    if (this.disposed) return;
    const current = this.getSnapshot(roomId);
    if (current.replyTarget === replyTarget) return;
    this.commitRoom(roomId, { ...current, replyTarget });
  }

  addAnnotation(roomId: string, input: GroupDraftAnnotationInput): boolean {
    if (this.disposed) return false;
    const current = this.getSnapshot(roomId);
    if (current.sending) return false;
    const text = input.text.trim();
    if (text === "") return false;
    const trimmedComment = input.annotation?.trim();
    const comment = trimmedComment && trimmedComment.length > 0 ? trimmedComment : undefined;
    const trimmedFrom = input.from?.trim();
    const from = trimmedFrom && trimmedFrom.length > 0 ? trimmedFrom : undefined;
    const seq =
      input.seq !== undefined && Number.isSafeInteger(input.seq) && input.seq > 0
        ? input.seq
        : undefined;
    this.annotationSeq += 1;
    const entry: GroupDraftAnnotation = {
      id: `ann-${String(this.annotationSeq)}`,
      text,
      ...(comment === undefined ? {} : { annotation: comment }),
      ...(from === undefined ? {} : { from }),
      ...(seq === undefined ? {} : { seq }),
      ...(input.anchor === undefined ? {} : { anchor: input.anchor }),
    };
    this.commitRoom(roomId, {
      ...current,
      sendError: null,
      annotations: [...current.annotations, entry],
    });
    return true;
  }

  updateAnnotation(roomId: string, annotationId: string, comment: string | undefined): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current === undefined || current.sending) return;
    const trimmed = comment?.trim();
    const normalized = trimmed && trimmed.length > 0 ? trimmed : undefined;
    let changed = false;
    const nextAnnotations = current.annotations.map((entry) => {
      if (entry.id !== annotationId) return entry;
      if (entry.annotation === normalized) return entry;
      changed = true;
      const { annotation: _dropped, ...rest } = entry;
      return normalized === undefined ? rest : { ...rest, annotation: normalized };
    });
    if (!changed) return;
    this.commitRoom(roomId, { ...current, annotations: nextAnnotations });
  }

  removeAnnotation(roomId: string, annotationId: string): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current === undefined || current.sending) return;
    const nextAnnotations = current.annotations.filter((entry) => entry.id !== annotationId);
    if (nextAnnotations.length === current.annotations.length) return;
    const hoveredAnnotationId =
      current.hoveredAnnotationId === annotationId ? null : current.hoveredAnnotationId;
    this.commitRoom(roomId, {
      ...current,
      annotations: nextAnnotations,
      hoveredAnnotationId,
    });
  }

  clearAnnotations(roomId: string): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current === undefined || current.sending || current.annotations.length === 0) return;
    this.commitRoom(roomId, {
      ...current,
      annotations: [],
      hoveredAnnotationId: null,
    });
  }

  setHoveredAnnotation(roomId: string, annotationId: string | null): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current === undefined) return;
    const resolved =
      annotationId !== null && current.annotations.some((entry) => entry.id === annotationId)
        ? annotationId
        : null;
    if (current.hoveredAnnotationId === resolved) return;
    this.commitRoom(roomId, { ...current, hoveredAnnotationId: resolved });
  }

  clearSendError(roomId: string): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current === undefined || current.sendError === null) return;
    this.commitRoom(roomId, { ...current, sendError: null });
  }

  enqueueFiles(
    roomId: string,
    files: readonly File[],
  ): { readonly added: number; readonly limitExceeded: boolean } {
    if (this.disposed || files.length === 0) return { added: 0, limitExceeded: false };
    const current = this.getSnapshot(roomId);
    if (current.sending) return { added: 0, limitExceeded: false };
    const remainingSlots = Math.max(0, MAX_GROUP_COMPOSER_ATTACHMENTS - current.attachments.length);
    const chosen = files.slice(0, remainingSlots);
    const limitExceeded = chosen.length < files.length;
    if (chosen.length === 0) return { added: 0, limitExceeded };

    const staged: Array<{
      readonly id: string;
      readonly file: File;
      readonly item: GroupPendingAttachment;
    }> = chosen.map((file) => {
      this.attachmentSeq += 1;
      const id = `att-${String(this.attachmentSeq)}`;
      const isImage = isImageFile(file);
      const previewUrl =
        isImage && typeof URL.createObjectURL === "function"
          ? URL.createObjectURL(file)
          : undefined;
      if (previewUrl !== undefined) this.ownedPreviewUrls.add(previewUrl);
      return {
        id,
        file,
        item: {
          id,
          name: file.name || (isImage ? "image.png" : "attachment"),
          bytes: file.size,
          isImage,
          ...(previewUrl !== undefined ? { previewUrl } : {}),
          status: "uploading",
        },
      };
    });

    this.commitRoom(roomId, {
      ...current,
      sendError: null,
      attachments: [...current.attachments, ...staged.map((entry) => entry.item)],
    });

    if (this.hostAttachmentTransfers) {
      for (const entry of staged) {
        this.pendingUploads.set(entry.id, {
          roomId,
          file: entry.file,
          state: "queued",
        });
        this.uploadQueue.push(entry.id);
      }
      this.pumpUploads();
    } else {
      for (const entry of staged) {
        void this.uploadAttachment(roomId, entry.file).then(
          (uploaded) => {
            this.applyUploadedAttachment(roomId, entry.id, uploaded);
          },
          (err: unknown) => {
            this.applyUploadError(roomId, entry.id, err);
          },
        );
      }
    }

    return { added: staged.length, limitExceeded };
  }

  removeAttachment(roomId: string, attachmentId: string): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current === undefined || current.sending) return;
    const target = current.attachments.find((item) => item.id === attachmentId);
    if (target === undefined) return;
    if (this.hostAttachmentTransfers) {
      this.cancelPendingUpload(attachmentId);
      this.releaseUploadedAttachment(target.uploaded);
    }
    if (target.previewUrl !== undefined) this.revokePreviewUrl(target.previewUrl);
    const nextAttachments = current.attachments.filter((item) => item.id !== attachmentId);
    this.commitRoom(roomId, { ...current, attachments: nextAttachments });
    if (this.hostAttachmentTransfers) this.pumpUploads();
  }

  beginSend(roomId: string): boolean {
    if (this.disposed) return false;
    const current = this.getSnapshot(roomId);
    if (current.sending) return false;
    this.commitRoom(roomId, { ...current, sending: true, sendError: null });
    return true;
  }

  finishSendSuccess(roomId: string): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current !== undefined) {
      this.revokeRoomPreviews(current.attachments);
      this.entries.delete(roomId);
      this.notify(roomId);
    }
    this.persistNow();
  }

  finishSendFailure(roomId: string, errorMessage: string): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current === undefined) return;
    this.commitRoom(roomId, {
      ...current,
      sending: false,
      sendError: errorMessage,
    });
  }

  /** Clear all draft state for one room (e.g. room deleted) and revoke its preview URLs. */
  clearRoom(roomId: string): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current !== undefined) {
      if (this.hostAttachmentTransfers) {
        for (const item of current.attachments) {
          this.cancelPendingUpload(item.id);
          this.releaseUploadedAttachment(item.uploaded);
        }
      }
      this.revokeRoomPreviews(current.attachments);
      this.entries.delete(roomId);
      this.notify(roomId);
    }
    this.persistNow();
  }

  /** Flush any pending debounced text draft write synchronously to browser storage. */
  flushPersistence(): void {
    this.clearPersistTimer();
    if (!this.persistEnabled || !this.persistDirty) return;
    this.persistDirty = false;
    this.writeCurrentDrafts();
  }

  dispose(): void {
    if (this.disposed) return;
    this.flushPersistence();
    this.disposed = true;
    this.clearPersistTimer();
    if (this.hostAttachmentTransfers) {
      for (const pending of this.pendingUploads.values()) pending.controller?.abort();
      this.pendingUploads.clear();
      this.uploadQueue.length = 0;
      this.activeUploads = 0;
      for (const entry of this.entries.values()) {
        for (const item of entry.attachments) this.releaseUploadedAttachment(item.uploaded);
      }
    }
    for (const url of this.ownedPreviewUrls) {
      if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
    }
    this.ownedPreviewUrls.clear();
    this.entries.clear();
    this.listenersByRoom.clear();
  }

  private cancelPendingUpload(attachmentId: string): void {
    const pending = this.pendingUploads.get(attachmentId);
    if (pending === undefined) return;
    this.pendingUploads.delete(attachmentId);
    const index = this.uploadQueue.indexOf(attachmentId);
    if (index >= 0) this.uploadQueue.splice(index, 1);
    pending.controller?.abort();
  }

  private releaseUploadedAttachment(uploaded: GroupAttachment | undefined): void {
    if (uploaded?.uploadId === undefined) return;
    void abortGroupAttachmentUpload(uploaded.uploadId).catch(() => undefined);
  }

  private pumpUploads(): void {
    if (this.disposed) return;
    while (
      this.activeUploads < GROUP_ATTACHMENT_MAX_CONCURRENT_UPLOADS &&
      this.uploadQueue.length > 0
    ) {
      const attachmentId = this.uploadQueue.shift()!;
      const task = this.pendingUploads.get(attachmentId);
      if (task === undefined || task.state !== "queued") continue;
      task.state = "active";
      const controller = new AbortController();
      task.controller = controller;
      this.activeUploads += 1;
      let upload: Promise<GroupAttachment>;
      try {
        upload = this.uploadAttachment(task.roomId, task.file, { signal: controller.signal });
      } catch (error) {
        upload = Promise.reject(error);
      }
      void upload
        .then(
          (uploaded) => {
            if (!this.applyUploadedAttachment(task.roomId, attachmentId, uploaded)) {
              this.releaseUploadedAttachment(uploaded);
            }
          },
          (err: unknown) => {
            this.applyUploadError(task.roomId, attachmentId, err);
          },
        )
        .finally(() => {
          this.activeUploads = Math.max(0, this.activeUploads - 1);
          if (this.pendingUploads.get(attachmentId) === task)
            this.pendingUploads.delete(attachmentId);
          this.pumpUploads();
        });
    }
  }

  private applyUploadedAttachment(
    roomId: string,
    attachmentId: string,
    uploaded: GroupAttachment,
  ): boolean {
    if (this.disposed) return false;
    const latest = this.entries.get(roomId);
    if (latest === undefined) return false;
    const existing = latest.attachments.find((item) => item.id === attachmentId);
    if (existing === undefined) return false;
    const keepPreview = uploaded.kind === "image" ? existing.previewUrl : undefined;
    if (uploaded.kind !== "image" && existing.previewUrl !== undefined) {
      this.revokePreviewUrl(existing.previewUrl);
    }
    const nextAttachments = latest.attachments.map((item) => {
      if (item.id !== attachmentId) return item;
      const { previewUrl: _dropped, error: _clearedErr, ...rest } = item;
      return {
        ...rest,
        name: uploaded.name,
        bytes: uploaded.bytes,
        isImage: uploaded.kind === "image",
        ...(keepPreview !== undefined ? { previewUrl: keepPreview } : {}),
        status: "ready" as const,
        uploaded,
      };
    });
    this.commitRoom(roomId, { ...latest, attachments: nextAttachments });
    return true;
  }

  private applyUploadError(roomId: string, attachmentId: string, err: unknown): void {
    if (this.disposed) return;
    const latest = this.entries.get(roomId);
    if (latest === undefined) return;
    if (!latest.attachments.some((item) => item.id === attachmentId)) return;
    const message = err instanceof Error ? err.message : String(err);
    const nextAttachments = latest.attachments.map((item) =>
      item.id === attachmentId ? { ...item, status: "error" as const, error: message } : item,
    );
    this.commitRoom(roomId, { ...latest, attachments: nextAttachments });
  }

  private commitRoom(roomId: string, next: GroupComposerDraftSnapshot): void {
    if (isSnapshotEmpty(next)) {
      if (!this.entries.delete(roomId)) return;
    } else {
      this.entries.set(roomId, next);
    }
    this.notify(roomId);
  }

  private notify(roomId: string): void {
    const listeners = this.listenersByRoom.get(roomId);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) listener();
  }

  private revokePreviewUrl(url: string): void {
    if (!this.ownedPreviewUrls.delete(url)) return;
    if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
  }

  private revokeRoomPreviews(attachments: readonly GroupPendingAttachment[]): void {
    for (const item of attachments) {
      if (item.previewUrl !== undefined) this.revokePreviewUrl(item.previewUrl);
    }
  }

  private persistNow(): void {
    if (!this.persistEnabled) return;
    this.clearPersistTimer();
    this.persistDirty = false;
    this.writeCurrentDrafts();
  }

  private schedulePersistence(): void {
    if (!this.persistEnabled) return;
    this.persistDirty = true;
    if (this.persistTimer !== undefined) clearTimeout(this.persistTimer);
    this.armUnloadFlush();
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.flushPersistence();
    }, GROUP_DRAFT_PERSIST_DEBOUNCE_MS);
  }

  private clearPersistTimer(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.disarmUnloadFlush();
  }

  private armUnloadFlush(): void {
    if (this.removeUnloadFlush !== undefined || typeof window === "undefined") return;
    const flush = (): void => {
      this.flushPersistence();
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    this.removeUnloadFlush = () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
    };
  }

  private disarmUnloadFlush(): void {
    this.removeUnloadFlush?.();
    this.removeUnloadFlush = undefined;
  }

  private writeCurrentDrafts(): void {
    const map: Record<string, MentionDraft> = {};
    for (const [roomId, entry] of this.entries) {
      if (entry.draft.text.length > 0) {
        map[roomId] = entry.draft;
      }
    }
    writePersistedGroupDrafts(map);
  }
}
