/**
 * Per-room Group Chat composer draft store aligned with ordinary session draft semantics:
 * - In-memory per `roomId` state survives switching between groups and ordinary sessions:
 *   `MentionDraft` (text + structured `@` spans), pending/uploaded attachments (with store-owned
 *   `blob:` preview URLs and background uploads), quoted `replyTarget`, and in-flight send status.
 * - `localStorage` persists non-empty `MentionDraft` entries with 180 ms debouncing and immediate
 *   flush on switch/unmount, voice insertion, send/clear, page unload, and store disposal.
 * - Empty room entries are pruned from both memory and `localStorage`.
 */
import type { GroupAttachment, GroupMessage } from "@codexhost/shared-contracts";
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import type { ResponseAnnotationAnchor } from "@deepseek-ai/dsh-client-ui-primitives";
import { uploadGroupAttachment } from "./api.ts";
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
  /** True while an annotated replacement is uploading in place; blocks sending the unredacted original. */
  readonly replacing?: boolean;
  /** Visible failure message when a replacement upload failed; keeps sending blocked until retried or removed. */
  readonly replaceError?: string;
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
  readonly uploadAttachment?: (roomId: string, file: File) => Promise<GroupAttachment>;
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

function hasMemoryDraft(snapshot: GroupComposerDraftSnapshot): boolean {
  return (
    snapshot.attachments.length > 0 ||
    snapshot.annotations.length > 0 ||
    snapshot.replyTarget !== null ||
    snapshot.sending
  );
}

function isSnapshotEmpty(snapshot: GroupComposerDraftSnapshot): boolean {
  return (
    snapshot.draft.text === "" && snapshot.draft.spans.length === 0 && !hasMemoryDraft(snapshot)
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
  private static nextSource = 0;
  private readonly draftSource = `group:${++GroupComposerDraftStore.nextSource}`;
  private readonly memoryRooms = new Set<string>();
  private readonly entries = new Map<string, GroupComposerDraftSnapshot>();
  private readonly listenersByRoom = new Map<string, Set<() => void>>();
  private readonly ownedPreviewUrls = new Set<string>();
  private readonly sendErrorSourceAttachmentId = new Map<string, string>();
  private readonly persistEnabled: boolean;
  private readonly uploadAttachment: (roomId: string, file: File) => Promise<GroupAttachment>;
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
    this.sendErrorSourceAttachmentId.delete(roomId);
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

    for (const entry of staged) {
      void this.uploadAttachment(roomId, entry.file).then(
        (uploaded) => {
          if (this.disposed) return;
          const latest = this.entries.get(roomId);
          if (latest === undefined) return;
          const existing = latest.attachments.find((item) => item.id === entry.id);
          if (existing === undefined) return;
          const keepPreview = uploaded.kind === "image" ? existing.previewUrl : undefined;
          if (uploaded.kind !== "image" && existing.previewUrl !== undefined) {
            this.revokePreviewUrl(existing.previewUrl);
          }
          const nextAttachments = latest.attachments.map((item) => {
            if (item.id !== entry.id) return item;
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
        },
        (err: unknown) => {
          if (this.disposed) return;
          const latest = this.entries.get(roomId);
          if (latest === undefined) return;
          if (!latest.attachments.some((item) => item.id === entry.id)) return;
          const message = err instanceof Error ? err.message : String(err);
          const nextAttachments = latest.attachments.map((item) =>
            item.id === entry.id ? { ...item, status: "error" as const, error: message } : item,
          );
          this.commitRoom(roomId, { ...latest, attachments: nextAttachments });
        },
      );
    }

    return { added: staged.length, limitExceeded };
  }

  removeAttachment(roomId: string, attachmentId: string): void {
    if (this.disposed) return;
    const current = this.entries.get(roomId);
    if (current === undefined || current.sending) return;
    const target = current.attachments.find((item) => item.id === attachmentId);
    if (target === undefined) return;
    if (target.previewUrl !== undefined) this.revokePreviewUrl(target.previewUrl);
    const nextAttachments = current.attachments.filter((item) => item.id !== attachmentId);
    const nextSendError = this.reconcileReplaceSendError(
      roomId,
      current.sendError,
      nextAttachments,
      attachmentId,
    );
    this.commitRoom(roomId, {
      ...current,
      attachments: nextAttachments,
      sendError: nextSendError,
    });
  }

  private reconcileReplaceSendError(
    roomId: string,
    currentSendError: string | null,
    nextAttachments: readonly GroupPendingAttachment[],
    clearedAttachmentId: string,
  ): string | null {
    const sourceId = this.sendErrorSourceAttachmentId.get(roomId);
    if (sourceId !== clearedAttachmentId) return currentSendError;
    const remainingFailed = [...nextAttachments]
      .reverse()
      .find((item) => item.replaceError !== undefined);
    if (remainingFailed !== undefined && remainingFailed.replaceError !== undefined) {
      this.sendErrorSourceAttachmentId.set(roomId, remainingFailed.id);
      return remainingFailed.replaceError;
    }
    this.sendErrorSourceAttachmentId.delete(roomId);
    return null;
  }

  /**
   * Atomically upload and replace one staged attachment in place without revoking or
   * removing the original attachment until the replacement upload is ready.
   * Marks the original attachment `replacing: true` while uploading so sending cannot
   * capture the unredacted original prematurely, rejects duplicate concurrent replacements
   * for the same attachment, and records a visible `replaceError` + `sendError` if upload
   * fails so the unredacted original can never be sent silently after the lightbox closes.
   */
  async replaceAttachment(
    roomId: string,
    attachmentId: string,
    file: File,
    failureFallbackMessage = "Image replacement failed. Retry annotation or remove the original image.",
  ): Promise<boolean> {
    if (this.disposed) return false;
    const current = this.entries.get(roomId);
    if (current === undefined || current.sending) return false;
    const initialTarget = current.attachments.find((item) => item.id === attachmentId);
    if (initialTarget === undefined || initialTarget.replacing === true) return false;

    const startingAttachments = current.attachments.map((item) => {
      if (item.id !== attachmentId) return item;
      const { replaceError: _clearedError, ...rest } = item;
      return { ...rest, replacing: true };
    });
    const startingSendError = this.reconcileReplaceSendError(
      roomId,
      current.sendError,
      startingAttachments,
      attachmentId,
    );
    this.commitRoom(roomId, {
      ...current,
      sendError: startingSendError,
      attachments: startingAttachments,
    });

    const failReplacing = (reason: string): void => {
      if (this.disposed) return;
      const latest = this.entries.get(roomId);
      if (latest === undefined) return;
      if (!latest.attachments.some((item) => item.id === attachmentId && item.replacing === true)) {
        return;
      }
      this.sendErrorSourceAttachmentId.set(roomId, attachmentId);
      this.commitRoom(roomId, {
        ...latest,
        sendError: reason,
        attachments: latest.attachments.map((item) => {
          if (item.id !== attachmentId) return item;
          const { replacing: _cleared, ...rest } = item;
          return { ...rest, replaceError: reason };
        }),
      });
    };

    let uploaded: GroupAttachment;
    try {
      uploaded = await this.uploadAttachment(roomId, file);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message.trim() : "";
      failReplacing(detail ? `${failureFallbackMessage} (${detail})` : failureFallbackMessage);
      return false;
    }

    if (this.disposed) return false;
    const latest = this.entries.get(roomId);
    if (latest === undefined || latest.sending) {
      failReplacing(failureFallbackMessage);
      return false;
    }
    const targetIndex = latest.attachments.findIndex((item) => item.id === attachmentId);
    if (targetIndex === -1) return false;
    const existingTarget = latest.attachments[targetIndex]!;
    if (existingTarget.replacing !== true) return false;

    this.attachmentSeq += 1;
    const id = `att-${String(this.attachmentSeq)}`;
    const isImage = uploaded.kind === "image";
    const previewUrl =
      isImage && typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : undefined;
    if (previewUrl !== undefined) this.ownedPreviewUrls.add(previewUrl);

    const replacement: GroupPendingAttachment = {
      id,
      name: uploaded.name,
      bytes: uploaded.bytes,
      isImage,
      ...(previewUrl !== undefined ? { previewUrl } : {}),
      status: "ready",
      uploaded,
    };

    if (existingTarget.previewUrl !== undefined) {
      this.revokePreviewUrl(existingTarget.previewUrl);
    }

    const updated = latest.attachments.map((item, idx) =>
      idx === targetIndex ? replacement : item,
    );
    this.commitRoom(roomId, {
      ...latest,
      attachments: updated,
    });
    return true;
  }

  beginSend(roomId: string): boolean {
    if (this.disposed) return false;
    const current = this.getSnapshot(roomId);
    if (
      current.sending ||
      current.attachments.some((item) => item.replacing === true || item.replaceError !== undefined)
    ) {
      return false;
    }
    this.sendErrorSourceAttachmentId.delete(roomId);
    this.commitRoom(roomId, { ...current, sending: true, sendError: null });
    return true;
  }

  finishSendSuccess(roomId: string): void {
    if (this.disposed) return;
    this.sendErrorSourceAttachmentId.delete(roomId);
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
    this.sendErrorSourceAttachmentId.delete(roomId);
    this.commitRoom(roomId, {
      ...current,
      sending: false,
      sendError: errorMessage,
    });
  }

  /** Clear all draft state for one room (e.g. room deleted) and revoke its preview URLs. */
  clearRoom(roomId: string): void {
    if (this.disposed) return;
    this.sendErrorSourceAttachmentId.delete(roomId);
    const current = this.entries.get(roomId);
    if (current !== undefined) {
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
    for (const url of this.ownedPreviewUrls) {
      if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
    }
    this.ownedPreviewUrls.clear();
    this.sendErrorSourceAttachmentId.clear();
    this.entries.clear();
    this.listenersByRoom.clear();
    this.memoryRooms.clear();
    this.reportMemoryDraft();
  }

  private commitRoom(roomId: string, next: GroupComposerDraftSnapshot): void {
    if (isSnapshotEmpty(next)) {
      if (!this.entries.delete(roomId)) return;
    } else {
      this.entries.set(roomId, next);
    }
    this.notify(roomId);
  }

  private reportMemoryDraft(): void {
    const bridge = globalThis as typeof globalThis & {
      __codexhostSetDraftInMemory?: (source: string, active: boolean) => void;
    };
    bridge.__codexhostSetDraftInMemory?.(this.draftSource, this.memoryRooms.size > 0);
  }

  private notify(roomId: string): void {
    const wasActive = this.memoryRooms.size > 0;
    if (hasMemoryDraft(this.getSnapshot(roomId))) this.memoryRooms.add(roomId);
    else this.memoryRooms.delete(roomId);
    if (wasActive !== this.memoryRooms.size > 0) this.reportMemoryDraft();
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
