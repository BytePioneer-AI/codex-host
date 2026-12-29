/**
 * Reactive store for Wave 3 Artifact annotations (draft / sent / resolved) bound to active 1:1 or group scope.
 * Provides clean batch formatting via `formatArtifactAnnotationsBlock` and marks drafts sent only on send success.
 */
import { useEffect, useSyncExternalStore } from "react";
import {
  formatArtifactAnnotationsBlock,
  type ArtifactAnnotationEnvelopeItem,
  type ArtifactCommentAnchor,
  type ArtifactCommentRecord,
  type ArtifactCommentTargetScope,
} from "@codexhost/shared-contracts/artifacts";
import {
  createArtifactCommentDraft,
  deleteArtifactCommentDraft,
  listArtifactComments,
  markArtifactCommentsSent,
  replyArtifactComment,
  resolveArtifactComment,
  updateArtifactCommentDraft,
} from "../artifacts-api-extra.ts";
import { artifactsStore } from "../artifacts-store.ts";

export interface ScopedDraftAnnotationItem {
  readonly comment: ArtifactCommentRecord;
  readonly artifactTitle: string;
}

export interface PreparedArtifactDraftSubmission {
  readonly blockText: string;
  readonly commentIds: readonly string[];
  readonly onSent: () => void;
  readonly onCancel: () => void;
}

export function normalizeTargetScopeHostId(hostId?: string): string {
  const trimmed = hostId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "local";
}

export function scopeStorageKey(scope: ArtifactCommentTargetScope): string {
  const host = normalizeTargetScopeHostId(scope.hostId);
  return scope.scopeKind === "group"
    ? `${host}:group:${scope.roomId ?? ""}`
    : `${host}:thread:${scope.threadId ?? ""}`;
}

export function scopeMatches(
  a: ArtifactCommentTargetScope | null,
  b: ArtifactCommentTargetScope | null,
): boolean {
  if (a === null || b === null) return false;
  if (a.scopeKind !== b.scopeKind) return false;
  if (normalizeTargetScopeHostId(a.hostId) !== normalizeTargetScopeHostId(b.hostId)) return false;
  return a.scopeKind === "group" ? a.roomId === b.roomId : a.threadId === b.threadId;
}

export function summarizeCommentAnchor(anchor: ArtifactCommentAnchor): string {
  switch (anchor.kind) {
    case "document_text":
      return anchor.quote.trim().slice(0, 120);
    case "web_element":
      return anchor.textExcerpt
        ? `<${anchor.tagName}> "${anchor.textExcerpt}"`
        : anchor.selector || `<${anchor.tagName}>`;
    case "diagram_region":
      if (anchor.label) return anchor.label;
      if (anchor.pointRatio) {
        return `${Math.round(anchor.pointRatio.x * 100)}%, ${Math.round(anchor.pointRatio.y * 100)}%`;
      }
      return anchor.filePath;
    case "general":
      return anchor.filePath ?? "";
  }
}

export class ArtifactCommentsStore {
  private activeScope: ArtifactCommentTargetScope | null = null;
  private byArtifact = new Map<string, readonly ArtifactCommentRecord[]>();
  private draftsByScope = new Map<string, readonly ArtifactCommentRecord[]>();
  private loadingArtifacts = new Set<string>();
  private loadArtifactSeq = new Map<string, number>();
  private reservedCommentIds = new Set<string>();
  private boundDraftThreads = new Map<string, string>();
  private pendingDraftSentRebinds = new Map<
    string,
    Array<{
      readonly commentIds: readonly string[];
      readonly scope: ArtifactCommentTargetScope;
      readonly hostId?: string | undefined;
    }>
  >();
  private listeners = new Set<() => void>();
  private version = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  private notify(): void {
    this.version += 1;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  setActiveScope(scope: ArtifactCommentTargetScope | null): void {
    if ((this.activeScope === null && scope === null) || scopeMatches(this.activeScope, scope)) {
      return;
    }
    this.activeScope = scope;
    this.notify();
    if (scope !== null) {
      void this.loadScopeDrafts(scope);
    }
  }

  getActiveScope(): ArtifactCommentTargetScope | null {
    return this.activeScope;
  }

  private artifactKey(artifactId: string, hostId?: string): string {
    return `${normalizeTargetScopeHostId(hostId)}:${artifactId}`;
  }

  getArtifactComments(artifactId: string, hostId?: string): readonly ArtifactCommentRecord[] {
    return this.byArtifact.get(this.artifactKey(artifactId, hostId)) ?? [];
  }

  isArtifactLoading(artifactId: string, hostId?: string): boolean {
    return this.loadingArtifacts.has(this.artifactKey(artifactId, hostId));
  }

  getDraftsForScope(
    scope: ArtifactCommentTargetScope,
    options?: { readonly excludeReserved?: boolean | undefined },
  ): readonly ScopedDraftAnnotationItem[] {
    const key = scopeStorageKey(scope);
    const list = this.draftsByScope.get(key) ?? [];
    const hostId = normalizeTargetScopeHostId(scope.hostId);
    const excludeReserved = options?.excludeReserved === true;
    return list
      .filter(
        (c) => c.status === "draft" && (!excludeReserved || !this.reservedCommentIds.has(c.id)),
      )
      .map((comment) => ({
        comment,
        artifactTitle:
          artifactsStore.getCachedSummary(
            comment.artifactId,
            hostId === "local" ? undefined : hostId,
          )?.summary?.title ?? comment.artifactId,
      }));
  }

  async loadArtifactComments(artifactId: string, hostId?: string): Promise<void> {
    const key = this.artifactKey(artifactId, hostId);
    const seq = (this.loadArtifactSeq.get(key) ?? 0) + 1;
    this.loadArtifactSeq.set(key, seq);
    const hasCached = this.byArtifact.has(key);
    if (!hasCached) {
      this.loadingArtifacts.add(key);
      this.notify();
    }
    try {
      const res = await listArtifactComments({ artifactId, hostId });
      if (this.loadArtifactSeq.get(key) !== seq) return;
      this.byArtifact.set(key, res.comments);
      this.syncScopeDraftsFromRecords(res.comments, artifactId);
    } catch {
      // Keep existing cache on transient errors.
    } finally {
      if (this.loadArtifactSeq.get(key) === seq) {
        this.loadingArtifacts.delete(key);
        this.notify();
      }
    }
  }

  async loadScopeDrafts(scope: ArtifactCommentTargetScope): Promise<void> {
    const key = scopeStorageKey(scope);
    const hostId = normalizeTargetScopeHostId(scope.hostId) === "local" ? undefined : scope.hostId;
    try {
      const res = await listArtifactComments({
        status: "draft",
        targetScope: scope,
        hostId,
      });
      this.draftsByScope.set(
        key,
        res.comments.filter((c) => c.status === "draft"),
      );
      for (const comment of res.comments) {
        artifactsStore.ensureSummary(comment.artifactId, hostId);
      }
      this.notify();
    } catch {
      // Keep cached drafts on transient failure.
    }
  }

  private syncScopeDraftsFromRecords(
    records: readonly ArtifactCommentRecord[],
    artifactId: string,
  ): void {
    const seenScopes = new Set<string>();
    for (const [scopeKey, existing] of this.draftsByScope.entries()) {
      const filtered = existing.filter((item) => item.artifactId !== artifactId);
      if (filtered.length !== existing.length) {
        this.draftsByScope.set(scopeKey, filtered);
        seenScopes.add(scopeKey);
      }
    }
    for (const rec of records) {
      if (rec.status !== "draft" || rec.targetScope === null) continue;
      const scopeKey = scopeStorageKey(rec.targetScope);
      const current = this.draftsByScope.get(scopeKey) ?? [];
      if (!current.some((item) => item.id === rec.id)) {
        this.draftsByScope.set(scopeKey, [...current, rec]);
      }
      seenScopes.add(scopeKey);
    }
  }

  private upsertRecord(record: ArtifactCommentRecord, hostId?: string): void {
    const key = this.artifactKey(record.artifactId, hostId);
    const existing = this.byArtifact.get(key) ?? [];
    const idx = existing.findIndex((item) => item.id === record.id);
    const next =
      idx === -1 ? [...existing, record] : existing.map((item, i) => (i === idx ? record : item));
    this.byArtifact.set(key, next);

    if (record.targetScope !== null) {
      const sKey = scopeStorageKey(record.targetScope);
      const prevDrafts = this.draftsByScope.get(sKey) ?? [];
      const without = prevDrafts.filter((item) => item.id !== record.id);
      const nextDrafts = record.status === "draft" ? [...without, record] : without;
      this.draftsByScope.set(sKey, nextDrafts);
    }
    this.notify();
  }

  async createDraft(params: {
    readonly artifactId: string;
    readonly anchorVersion: number;
    readonly anchor: ArtifactCommentAnchor;
    readonly body: string;
    readonly targetScope?: ArtifactCommentTargetScope | null | undefined;
    readonly hostId?: string | undefined;
  }): Promise<ArtifactCommentRecord> {
    const resolvedScope = params.targetScope !== undefined ? params.targetScope : this.activeScope;
    const created = await createArtifactCommentDraft({
      artifactId: params.artifactId,
      anchorVersion: params.anchorVersion,
      anchor: params.anchor,
      body: params.body,
      targetScope: resolvedScope,
      hostId: params.hostId,
    });
    this.upsertRecord(created, params.hostId);
    return created;
  }

  async updateDraft(
    commentId: string,
    body: string,
    hostId?: string,
  ): Promise<ArtifactCommentRecord> {
    const updated = await updateArtifactCommentDraft({ commentId, body, hostId });
    this.upsertRecord(updated, hostId);
    return updated;
  }

  async deleteDraft(commentId: string, artifactId: string, hostId?: string): Promise<void> {
    await deleteArtifactCommentDraft(commentId, { hostId });
    this.reservedCommentIds.delete(commentId);
    const key = this.artifactKey(artifactId, hostId);
    const existing = this.byArtifact.get(key);
    if (existing !== undefined) {
      this.byArtifact.set(
        key,
        existing.filter((item) => item.id !== commentId),
      );
    }
    for (const [scopeKey, list] of this.draftsByScope.entries()) {
      const filtered = list.filter((item) => item.id !== commentId);
      if (filtered.length !== list.length) this.draftsByScope.set(scopeKey, filtered);
    }
    this.notify();
  }

  async reply(commentId: string, body: string, hostId?: string): Promise<ArtifactCommentRecord> {
    const updated = await replyArtifactComment({ commentId, body, hostId });
    this.upsertRecord(updated, hostId);
    return updated;
  }

  async resolve(
    commentId: string,
    resolved: boolean,
    hostId?: string,
  ): Promise<ArtifactCommentRecord> {
    const updated = await resolveArtifactComment({ commentId, resolved, hostId });
    this.upsertRecord(updated, hostId);
    return updated;
  }

  /**
   * Prepare the `<artifact-annotations>` payload for an outgoing message in `scope`.
   * When `reserve` is true, prepared comment IDs are reserved synchronously while the send is in
   * flight so rapid double-sends do not attach duplicates; callers must invoke `onSent()` on
   * delivery or `onCancel()` on failure/abort to release the reservation.
   */
  prepareScopeSubmission(
    scope: ArtifactCommentTargetScope,
    options?: { readonly reserve?: boolean | undefined },
  ): PreparedArtifactDraftSubmission | null {
    const items = this.getDraftsForScope(scope, { excludeReserved: true });
    if (items.length === 0) return null;
    const envelopeItems: ArtifactAnnotationEnvelopeItem[] = items.map(
      ({ comment, artifactTitle }) => ({
        commentId: comment.id,
        artifactId: comment.artifactId,
        artifactTitle,
        version: comment.anchorVersion,
        anchor: comment.anchor,
        body: comment.body,
      }),
    );
    const blockText = formatArtifactAnnotationsBlock(envelopeItems);
    const commentIds = items.map((entry) => entry.comment.id);
    const hostId = normalizeTargetScopeHostId(scope.hostId) === "local" ? undefined : scope.hostId;
    const shouldReserve = options?.reserve === true;
    if (shouldReserve) {
      for (const id of commentIds) this.reservedCommentIds.add(id);
      this.notify();
    }
    let settled = false;
    const releaseReserved = (notifyOnRelease: boolean): void => {
      if (!shouldReserve) return;
      let removed = false;
      for (const id of commentIds) {
        if (this.reservedCommentIds.delete(id)) removed = true;
      }
      if (removed && notifyOnRelease) this.notify();
    };
    return {
      blockText,
      commentIds,
      onSent: () => {
        if (settled) return;
        settled = true;
        releaseReserved(false);
        void this.commitSentIds(commentIds, scope, hostId);
      },
      onCancel: () => {
        if (settled) return;
        settled = true;
        releaseReserved(true);
      },
    };
  }

  /**
   * Prepare the `<artifact-annotations>` payload for all `draft` comments belonging to a single
   * artifact (e.g., direct send from the annotation drawer). Drafts are marked sent only when
   * `onSent()` is invoked after dispatch succeeds.
   */
  prepareArtifactDraftSubmission(
    artifactId: string,
    hostId?: string,
  ): PreparedArtifactDraftSubmission | null {
    const normalizedHost = normalizeTargetScopeHostId(hostId);
    const rpcHostId = normalizedHost === "local" ? undefined : normalizedHost;
    const draftsById = new Map<string, ArtifactCommentRecord>();

    for (const comment of this.getArtifactComments(artifactId, hostId)) {
      if (comment.status === "draft" && !this.reservedCommentIds.has(comment.id)) {
        draftsById.set(comment.id, comment);
      }
    }
    for (const list of this.draftsByScope.values()) {
      for (const comment of list) {
        if (
          comment.status !== "draft" ||
          comment.artifactId !== artifactId ||
          this.reservedCommentIds.has(comment.id)
        ) {
          continue;
        }
        const scopeHost = normalizeTargetScopeHostId(comment.targetScope?.hostId);
        if (scopeHost !== normalizedHost) continue;
        if (!draftsById.has(comment.id)) {
          draftsById.set(comment.id, comment);
        }
      }
    }

    const drafts = [...draftsById.values()];
    if (drafts.length === 0) return null;

    const artifactTitle =
      artifactsStore.getCachedSummary(artifactId, rpcHostId)?.summary?.title ??
      artifactsStore.findCachedSummary(artifactId)?.summary?.title ??
      artifactId;

    const envelopeItems: ArtifactAnnotationEnvelopeItem[] = drafts.map((comment) => ({
      commentId: comment.id,
      artifactId: comment.artifactId,
      artifactTitle,
      version: comment.anchorVersion,
      anchor: comment.anchor,
      body: comment.body,
    }));

    const blockText = formatArtifactAnnotationsBlock(envelopeItems);
    const commentIds = drafts.map((comment) => comment.id);
    const targetScope =
      drafts.find((comment) => comment.targetScope !== null)?.targetScope ??
      this.activeScope ??
      undefined;
    let settled = false;

    return {
      blockText,
      commentIds,
      onSent: () => {
        if (settled) return;
        settled = true;
        void this.commitArtifactSentIds(artifactId, commentIds, targetScope, rpcHostId);
      },
      onCancel: () => {
        settled = true;
      },
    };
  }

  private resolveCanonicalScope(scope: ArtifactCommentTargetScope): ArtifactCommentTargetScope {
    if (scope.scopeKind !== "thread" || !scope.threadId) return scope;
    const bound = this.boundDraftThreads.get(scope.threadId);
    if (!bound) return scope;
    return { ...scope, threadId: bound };
  }

  /** Rebind cached drafts and recently sent draft-scoped comments once a draft session binds. */
  rebindDraftThread(draftThreadId: string, canonicalThreadId: string): void {
    const rawDraft = draftThreadId.trim();
    const rawCanonical = canonicalThreadId.trim();
    if (!rawDraft || !rawCanonical || rawDraft === rawCanonical) return;

    this.boundDraftThreads.set(rawDraft, rawCanonical);
    if (this.boundDraftThreads.size > 128) {
      const oldest = this.boundDraftThreads.keys().next().value;
      if (oldest !== undefined) this.boundDraftThreads.delete(oldest);
    }

    let changed = false;
    if (this.activeScope?.scopeKind === "thread" && this.activeScope.threadId === rawDraft) {
      this.activeScope = { ...this.activeScope, threadId: rawCanonical };
      changed = true;
    }

    for (const [key, list] of [...this.draftsByScope.entries()]) {
      const matching = list.filter(
        (item) =>
          item.targetScope?.scopeKind === "thread" && item.targetScope.threadId === rawDraft,
      );
      if (matching.length === 0) continue;
      const firstScope = matching[0]!.targetScope!;
      const nextScope: ArtifactCommentTargetScope = { ...firstScope, threadId: rawCanonical };
      const nextKey = scopeStorageKey(nextScope);
      const existingNext = this.draftsByScope.get(nextKey) ?? [];
      const merged = [...existingNext];
      for (const item of matching) {
        const rebound: ArtifactCommentRecord = { ...item, targetScope: nextScope };
        const idx = merged.findIndex((entry) => entry.id === rebound.id);
        if (idx >= 0) merged[idx] = rebound;
        else merged.push(rebound);
      }
      this.draftsByScope.set(nextKey, merged);
      const remaining = list.filter(
        (item) =>
          !(item.targetScope?.scopeKind === "thread" && item.targetScope.threadId === rawDraft),
      );
      if (remaining.length === 0) this.draftsByScope.delete(key);
      else this.draftsByScope.set(key, remaining);
      changed = true;
    }

    if (changed) this.notify();

    const pending = this.pendingDraftSentRebinds.get(rawDraft);
    if (pending && pending.length > 0) {
      this.pendingDraftSentRebinds.delete(rawDraft);
      for (const entry of pending) {
        const reboundScope: ArtifactCommentTargetScope = {
          ...entry.scope,
          threadId: rawCanonical,
        };
        void markArtifactCommentsSent({
          commentIds: entry.commentIds,
          targetScope: reboundScope,
          hostId: entry.hostId,
        })
          .then((res) => {
            for (const updated of res.comments) {
              this.upsertRecord(updated, entry.hostId);
            }
          })
          .catch(() => {});
      }
    }
  }

  private async commitArtifactSentIds(
    artifactId: string,
    commentIds: readonly string[],
    targetScope: ArtifactCommentTargetScope | undefined,
    hostId?: string,
  ): Promise<void> {
    if (commentIds.length === 0) return;
    const effectiveScope =
      targetScope !== undefined ? this.resolveCanonicalScope(targetScope) : undefined;
    if (effectiveScope?.scopeKind === "thread" && effectiveScope.threadId?.startsWith("draft-")) {
      const queue = this.pendingDraftSentRebinds.get(effectiveScope.threadId) ?? [];
      queue.push({ commentIds, scope: effectiveScope, hostId });
      this.pendingDraftSentRebinds.set(effectiveScope.threadId, queue);
    }
    const idSet = new Set(commentIds);
    for (const id of commentIds) this.reservedCommentIds.delete(id);
    const optimisticSentAt = new Date().toISOString();
    const key = this.artifactKey(artifactId, hostId);
    const existing = this.byArtifact.get(key);
    if (existing !== undefined) {
      this.byArtifact.set(
        key,
        existing.map((item) =>
          idSet.has(item.id)
            ? {
                ...item,
                status: "sent",
                sentAt: item.sentAt ?? optimisticSentAt,
                ...(effectiveScope !== undefined ? { targetScope: effectiveScope } : {}),
              }
            : item,
        ),
      );
    }
    for (const [scopeKey, list] of this.draftsByScope.entries()) {
      const filtered = list.filter((item) => !idSet.has(item.id));
      if (filtered.length !== list.length) {
        this.draftsByScope.set(scopeKey, filtered);
      }
    }
    this.notify();

    try {
      const res = await markArtifactCommentsSent({
        commentIds,
        ...(effectiveScope !== undefined ? { targetScope: effectiveScope } : {}),
        hostId,
      });
      for (const updated of res.comments) {
        this.upsertRecord(updated, hostId);
      }
    } catch {
      void this.loadArtifactComments(artifactId, hostId);
      if (effectiveScope !== undefined) {
        void this.loadScopeDrafts(effectiveScope);
      }
    }
  }

  private async commitSentIds(
    commentIds: readonly string[],
    scope: ArtifactCommentTargetScope,
    hostId?: string,
  ): Promise<void> {
    if (commentIds.length === 0) return;
    const effectiveScope = this.resolveCanonicalScope(scope);
    if (effectiveScope.scopeKind === "thread" && effectiveScope.threadId?.startsWith("draft-")) {
      const queue = this.pendingDraftSentRebinds.get(effectiveScope.threadId) ?? [];
      queue.push({ commentIds, scope: effectiveScope, hostId });
      this.pendingDraftSentRebinds.set(effectiveScope.threadId, queue);
    }
    const idSet = new Set(commentIds);
    for (const id of commentIds) this.reservedCommentIds.delete(id);
    const sKey = scopeStorageKey(scope);
    const prevDrafts = this.draftsByScope.get(sKey) ?? [];
    this.draftsByScope.set(
      sKey,
      prevDrafts.filter((item) => !idSet.has(item.id)),
    );
    const effectiveKey = scopeStorageKey(effectiveScope);
    if (effectiveKey !== sKey) {
      const effectivePrev = this.draftsByScope.get(effectiveKey) ?? [];
      this.draftsByScope.set(
        effectiveKey,
        effectivePrev.filter((item) => !idSet.has(item.id)),
      );
    }
    this.notify();
    try {
      const res = await markArtifactCommentsSent({
        commentIds,
        targetScope: effectiveScope,
        hostId,
      });
      for (const updated of res.comments) {
        this.upsertRecord(updated, hostId);
      }
    } catch {
      // Reload scope drafts on markSent error so state stays truthful.
      void this.loadScopeDrafts(effectiveScope);
    }
  }

  reset(): void {
    this.activeScope = null;
    this.byArtifact.clear();
    this.draftsByScope.clear();
    this.loadingArtifacts.clear();
    this.loadArtifactSeq.clear();
    this.reservedCommentIds.clear();
    this.boundDraftThreads.clear();
    this.pendingDraftSentRebinds.clear();
    this.notify();
  }
}

export const artifactCommentsStore = new ArtifactCommentsStore();

export function useArtifactComments(
  artifactId: string,
  hostId?: string,
): {
  readonly comments: readonly ArtifactCommentRecord[];
  readonly loading: boolean;
} {
  useSyncExternalStore(
    artifactCommentsStore.subscribe,
    artifactCommentsStore.getVersion,
    artifactCommentsStore.getVersion,
  );
  const artifactsSnap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );
  const artifactRevision = artifactsSnap.artifactRevisions[artifactId] ?? 0;
  const reconnectRevision = artifactsSnap.reconnectRevision;
  useEffect(() => {
    void artifactCommentsStore.loadArtifactComments(artifactId, hostId);
  }, [artifactId, hostId, artifactRevision, reconnectRevision]);
  return {
    comments: artifactCommentsStore.getArtifactComments(artifactId, hostId),
    loading: artifactCommentsStore.isArtifactLoading(artifactId, hostId),
  };
}

export function useScopeArtifactDrafts(
  scope: ArtifactCommentTargetScope | null,
): readonly ScopedDraftAnnotationItem[] {
  useSyncExternalStore(
    artifactCommentsStore.subscribe,
    artifactCommentsStore.getVersion,
    artifactCommentsStore.getVersion,
  );
  const scopeKey = scope === null ? null : scopeStorageKey(scope);
  useEffect(() => {
    if (scope !== null) {
      void artifactCommentsStore.loadScopeDrafts(scope);
    }
  }, [scopeKey]);
  return scope === null ? [] : artifactCommentsStore.getDraftsForScope(scope);
}
