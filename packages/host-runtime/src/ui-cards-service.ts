import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  MappingStoreError,
  type MarkUiCardReceiptResult,
  type ReadUiCardAssetResult,
  type SaveUiCardAssetInput,
  type UiCardListFilter,
} from "@codexhost/mapping-store";
import {
  UI_CARD_MAX_ASSET_BYTES,
  UI_CARD_MAX_HTML_BYTES,
  UI_CARD_WAIT_DEFAULT_SECONDS,
  UI_CARD_WAIT_MAX_SECONDS,
  groupRoomIdSchema,
  hostThreadIdSchema,
  summarizeUiCardSubmission,
  uiCardAssetIdSchema,
  uiCardCompareModeSchema,
  uiCardDecidePayloadSchema,
  uiCardHtmlPayloadSchema,
  uiCardHtmlPreviewSchema,
  uiCardIdSchema,
  uiCardInteractionModeSchema,
  uiCardRecordSchema,
  uiCardSpecPayloadSchema,
  uiCardSubmissionSchema,
  type GroupMemberId,
  type GroupRoomId,
  type HostThreadId,
  type UiCardAssetId,
  type UiCardAssetMediaType,
  type UiCardAssetMeta,
  type UiCardCompareMode,
  type UiCardDecideOption,
  type UiCardExpiredReason,
  type UiCardId,
  type UiCardInteractionMode,
  type UiCardRecord,
  type UiCardScope,
  type UiCardSpecNode,
  type UiCardSpecState,
  type UiCardSubmission,
  type UiCardsListParams,
  type UiCardsListResult,
  type UiCardsReadAssetResult,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "./delegation-types.js";

export interface UiCardsStoreLike {
  createUiCard(card: UiCardRecord): Promise<UiCardRecord>;
  updateUiCardScope(cardId: UiCardId, scope: UiCardScope, nowIso?: string): Promise<UiCardRecord>;
  getUiCard(cardId: UiCardId): Promise<UiCardRecord | null>;
  listUiCards(filter?: UiCardListFilter): Promise<UiCardRecord[]>;
  submitUiCard(
    cardId: UiCardId,
    submission: UiCardSubmission,
    nowIso?: string,
  ): Promise<UiCardRecord>;
  dismissUiCard(cardId: UiCardId, reason?: string, nowIso?: string): Promise<UiCardRecord>;
  expireUiCard(
    cardId: UiCardId,
    reason: UiCardExpiredReason,
    nowIso?: string,
  ): Promise<UiCardRecord>;
  expireUiCardsByThread(
    threadId: HostThreadId,
    reason: UiCardExpiredReason,
    nowIso?: string,
  ): Promise<UiCardRecord[]>;
  expireUiCardsByRoom(
    roomId: GroupRoomId,
    reason: UiCardExpiredReason,
    nowIso?: string,
  ): Promise<UiCardRecord[]>;
  markUiCardReceiptDelivered(
    cardId: UiCardId,
    deliveredAt?: string,
  ): Promise<MarkUiCardReceiptResult>;
  saveUiCardAsset(input: SaveUiCardAssetInput): Promise<UiCardAssetMeta>;
  readUiCardAsset(assetId: UiCardAssetId): Promise<ReadUiCardAssetResult | null>;
}

export interface UiCardsChangedPayload {
  readonly cardId?: UiCardId | undefined;
  readonly threadId?: HostThreadId | undefined;
  readonly roomId?: GroupRoomId | undefined;
}

export interface ResolvedGroupCardContext {
  readonly roomId: GroupRoomId;
  readonly senderMemberId?: GroupMemberId | undefined;
  readonly senderThreadId?: HostThreadId | undefined;
  readonly senderName?: string | undefined;
  readonly senderHandle?: string | undefined;
}

export interface PostGroupCardMessageInput {
  readonly roomId: GroupRoomId;
  readonly cardId: UiCardId;
  readonly senderMemberId?: GroupMemberId | undefined;
  readonly senderThreadId?: HostThreadId | undefined;
  readonly senderName?: string | undefined;
  readonly senderHandle?: string | undefined;
  readonly content: string;
}

export interface PostGroupDecisionMessageInput {
  readonly roomId: GroupRoomId;
  readonly replyToSeq?: number | undefined;
  readonly targetMemberId?: GroupMemberId | undefined;
  readonly content: string;
}

export interface DeliverThreadCardMailboxInput {
  readonly threadId: HostThreadId;
  readonly message: string;
  readonly dedupeKey: string;
}

export type UiCardActiveTurnResolver = (
  threadId: HostThreadId,
) => Promise<string | null | undefined> | string | null | undefined;

export interface UiCardsServiceOptions {
  readonly store: UiCardsStoreLike;
  readonly changed?: ((event: UiCardsChangedPayload) => void) | undefined;
  readonly resolveActiveTurnId?: UiCardActiveTurnResolver | undefined;
  readonly resolveFallbackTurnId?: UiCardActiveTurnResolver | undefined;
  readonly resolveGroupContextForThread?:
    | ((threadId: HostThreadId, roomId?: GroupRoomId) => Promise<ResolvedGroupCardContext | null>)
    | undefined;
  readonly postGroupCardMessage?:
    ((input: PostGroupCardMessageInput) => Promise<{ seq: number }>) | undefined;
  readonly postGroupDecisionMessage?:
    ((input: PostGroupDecisionMessageInput) => Promise<void>) | undefined;
  readonly deliverThreadMailbox?:
    ((input: DeliverThreadCardMailboxInput) => Promise<void>) | undefined;
  readonly now?: (() => Date) | undefined;
  readonly diagnose?: ((error: unknown) => void) | undefined;
}

export type CreateDecideOptionPreviewInput =
  | { readonly image: string; readonly alt?: string | undefined }
  | { readonly html: string }
  | { readonly kind: "html"; readonly html: string };

export interface CreateDecideOptionInput {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly then?: string | undefined;
  readonly recommended?: boolean | undefined;
  readonly role?: "current" | undefined;
  readonly preview: CreateDecideOptionPreviewInput;
}

export interface CreateDecideCardInput {
  readonly threadId: string;
  readonly roomId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly anchorAfterItemId?: string | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  readonly options: readonly CreateDecideOptionInput[];
  readonly defaultMode?: UiCardCompareMode | undefined;
  readonly allowNote?: boolean | undefined;
  readonly notePlaceholder?: string | undefined;
}

export interface CreateHtmlCardInput {
  readonly threadId: string;
  readonly roomId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly anchorAfterItemId?: string | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  readonly interactionMode: UiCardInteractionMode;
  readonly html: string;
  readonly initialHeight?: number | undefined;
}

export interface CreateSpecCardInput {
  readonly threadId: string;
  readonly roomId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly anchorAfterItemId?: string | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  readonly interactionMode: UiCardInteractionMode;
  readonly initialState?: UiCardSpecState | undefined;
  readonly nodes: readonly UiCardSpecNode[];
  readonly submitLabel?: string | undefined;
  readonly dismissLabel?: string | undefined;
  readonly allowDismiss?: boolean | undefined;
}

export interface WaitForUiCardResult {
  readonly status: "submitted" | "dismissed" | "expired" | "pending_async";
  readonly card: UiCardRecord;
}

interface ActiveWaiter {
  readonly resolve: (result: WaitForUiCardResult) => void;
  timer?: NodeJS.Timeout | undefined;
  signal?: AbortSignal | undefined;
  onAbort?: (() => void) | undefined;
  settled: boolean;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXT_TO_MEDIA_TYPE: Readonly<Record<string, UiCardAssetMediaType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function detectImageMediaType(data: Buffer, filePath: string): UiCardAssetMediaType | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (data.length >= 6) {
    const header = data.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  // Reject non-image payloads even if the extension claims to be an image.
  const ext = path.extname(filePath).toLowerCase();
  if (!EXT_TO_MEDIA_TYPE[ext]) return null;
  return null;
}

function invalid(message: string, details?: Record<string, unknown>): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message, details);
}

interface ZodIssueLike {
  readonly code?: string | undefined;
  readonly message: string;
  readonly path?: readonly PropertyKey[] | undefined;
  readonly errors?: readonly (readonly ZodIssueLike[])[] | undefined;
}

/** Extract the most specific human-readable message from a Zod validation error (unwrapping union branches). */
export function formatUiCardValidationError(
  issues: readonly ZodIssueLike[],
  fallback: string,
): string {
  for (const issue of issues) {
    if (issue.code === "invalid_union" && Array.isArray(issue.errors)) {
      const branches = issue.errors as readonly (readonly ZodIssueLike[])[];
      for (const branch of branches) {
        const mismatchedType = branch.some(
          (sub) => sub.path?.length === 1 && sub.path[0] === "type",
        );
        if (!mismatchedType && branch.length > 0) {
          return formatUiCardValidationError(branch, issue.message || fallback);
        }
      }
    }
    if (issue.message) return issue.message;
  }
  return fallback;
}

function cardScopeEvent(card: UiCardRecord): UiCardsChangedPayload {
  return card.scope.kind === "group"
    ? { cardId: card.cardId, roomId: card.scope.roomId }
    : { cardId: card.cardId, threadId: card.scope.threadId };
}

function singleLineText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function formatThreadReceiptMessage(card: UiCardRecord): string {
  const lines: string[] = [
    `[codexhost ui-card receipt]`,
    `cardId: ${card.cardId}`,
    `title: ${singleLineText(card.payload.title)}`,
    `status: ${card.status}`,
  ];
  if (card.status === "submitted" && card.submission) {
    const submission = card.submission;
    if (submission.kind === "decide") {
      const matched =
        card.payload.kind === "decide"
          ? card.payload.options.find((option) => option.id === submission.selectedOptionId)
          : undefined;
      lines.push(`selectedOptionId: ${submission.selectedOptionId}`);
      if (matched) {
        lines.push(`selectedLabel: ${singleLineText(matched.label)}`);
        if (matched.then) lines.push(`then: ${singleLineText(matched.then)}`);
      }
      if (submission.note && submission.note.trim().length > 0) {
        lines.push(`note: ${singleLineText(submission.note)}`);
      }
    } else if (submission.kind === "spec") {
      if (submission.action && submission.action.trim().length > 0) {
        lines.push(`action: ${singleLineText(submission.action)}`);
      }
      if (submission.summary && submission.summary.trim().length > 0) {
        lines.push(`summary: ${singleLineText(submission.summary)}`);
      }
      let serializedState: string;
      try {
        serializedState = JSON.stringify(submission.state);
      } catch {
        serializedState = String(submission.state);
      }
      lines.push(`state: ${serializedState}`);
    } else {
      if (submission.summary && submission.summary.trim().length > 0) {
        lines.push(`summary: ${singleLineText(submission.summary)}`);
      }
      if (submission.value !== undefined) {
        let serialized: string;
        try {
          serialized = JSON.stringify(submission.value);
        } catch {
          serialized = String(submission.value);
        }
        lines.push(`value: ${serialized}`);
      }
    }
  } else if (card.status === "dismissed") {
    lines.push(
      `dismissedReason: ${card.dismissedReason?.trim() ? singleLineText(card.dismissedReason) : "User dismissed/skipped the card"}`,
    );
  }
  lines.push(`summaryLine: ${summarizeUiCardSubmission(card)}`);
  return lines.join("\n");
}

function formatGroupDecisionMessage(card: UiCardRecord): string {
  const summary = summarizeUiCardSubmission(card);
  if (card.status === "dismissed") {
    const reason = card.dismissedReason?.trim();
    return reason ? `${card.payload.title} · ${reason}` : `${card.payload.title} · —`;
  }
  return `${card.payload.title} · ${summary}`;
}

function clampWaitSeconds(timeoutSeconds?: number): number {
  if (timeoutSeconds === undefined) return UI_CARD_WAIT_DEFAULT_SECONDS;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw invalid("timeoutSeconds must be a positive number");
  }
  return Math.min(Math.ceil(timeoutSeconds), UI_CARD_WAIT_MAX_SECONDS);
}

/**
 * Unified Host service for UI Cards: creation (`decide`, `spec`, `html`), managed local image
 * ingestion, state transitions, `--wait` coordination, single-delivery async receipts, and
 * Thread/Room expiration hooks.
 */
export class UiCardsService {
  readonly #store: UiCardsStoreLike;
  readonly #options: UiCardsServiceOptions;
  readonly #now: () => Date;
  readonly #waiters = new Map<UiCardId, Set<ActiveWaiter>>();
  readonly #cardChains = new Map<UiCardId, Promise<void>>();
  readonly #changeListeners = new Set<(event: UiCardsChangedPayload) => void>();
  readonly #activeTurnResolvers = new Set<UiCardActiveTurnResolver>();

  constructor(options: UiCardsServiceOptions) {
    this.#store = options.store;
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    if (options.resolveActiveTurnId) {
      this.#activeTurnResolvers.add(options.resolveActiveTurnId);
    }
  }

  subscribeChanged(listener: (event: UiCardsChangedPayload) => void): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  registerActiveTurnResolver(resolver: UiCardActiveTurnResolver): () => void {
    this.#activeTurnResolvers.add(resolver);
    return () => {
      this.#activeTurnResolvers.delete(resolver);
    };
  }

  async #resolveActiveTurnId(threadId: HostThreadId): Promise<string | undefined> {
    for (const resolver of this.#activeTurnResolvers) {
      try {
        const candidate = await resolver(threadId);
        if (typeof candidate === "string") {
          const trimmed = candidate.trim();
          if (trimmed.length > 0) return trimmed;
        }
      } catch (error) {
        this.#options.diagnose?.(error);
      }
    }
    if (this.#options.resolveFallbackTurnId) {
      try {
        const fallback = await this.#options.resolveFallbackTurnId(threadId);
        if (typeof fallback === "string") {
          const trimmed = fallback.trim();
          if (trimmed.length > 0) return trimmed;
        }
      } catch (error) {
        this.#options.diagnose?.(error);
      }
    }
    return undefined;
  }

  #emitChanged(event: UiCardsChangedPayload): void {
    this.#options.changed?.(event);
    for (const listener of this.#changeListeners) {
      try {
        listener(event);
      } catch (error) {
        this.#options.diagnose?.(error);
      }
    }
  }

  #serializeCard<T>(cardId: UiCardId, work: () => Promise<T>): Promise<T> {
    const previous = this.#cardChains.get(cardId) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#cardChains.set(cardId, tail);
    void tail.finally(() => {
      if (this.#cardChains.get(cardId) === tail) {
        this.#cardChains.delete(cardId);
      }
    });
    return run;
  }

  async #resolveScope(input: {
    readonly threadId: string;
    readonly roomId?: string | undefined;
    readonly turnId?: string | undefined;
    readonly anchorAfterItemId?: string | undefined;
  }): Promise<UiCardScope> {
    const parsedThreadId = hostThreadIdSchema.safeParse(input.threadId);
    if (!parsedThreadId.success) {
      throw invalid("threadId is invalid");
    }
    let parsedRoomId: GroupRoomId | undefined;
    if (input.roomId !== undefined) {
      const checked = groupRoomIdSchema.safeParse(input.roomId);
      if (!checked.success) throw invalid("roomId is invalid");
      parsedRoomId = checked.data;
    }
    if (this.#options.resolveGroupContextForThread) {
      const groupContext = await this.#options.resolveGroupContextForThread(
        parsedThreadId.data,
        parsedRoomId,
      );
      if (groupContext) {
        return {
          kind: "group",
          roomId: groupContext.roomId,
          ...(groupContext.senderMemberId !== undefined
            ? { senderMemberId: groupContext.senderMemberId }
            : {}),
          senderThreadId: groupContext.senderThreadId ?? parsedThreadId.data,
          ...(groupContext.senderName !== undefined ? { senderName: groupContext.senderName } : {}),
          ...(groupContext.senderHandle !== undefined
            ? { senderHandle: groupContext.senderHandle }
            : {}),
        };
      }
      if (parsedRoomId !== undefined) {
        throw new DelegationControlError(
          "FORBIDDEN",
          `Thread ${parsedThreadId.data} is not an active member of Group Room ${parsedRoomId}`,
        );
      }
    } else if (parsedRoomId !== undefined) {
      return {
        kind: "group",
        roomId: parsedRoomId,
        senderThreadId: parsedThreadId.data,
      };
    }

    const explicitTurnId = input.turnId?.trim();
    const resolvedTurnId = explicitTurnId || (await this.#resolveActiveTurnId(parsedThreadId.data));

    return {
      kind: "thread",
      threadId: parsedThreadId.data,
      ...(resolvedTurnId ? { turnId: resolvedTurnId } : {}),
      ...(input.anchorAfterItemId?.trim()
        ? { anchorAfterItemId: input.anchorAfterItemId.trim() }
        : {}),
    };
  }

  async #ingestLocalImage(cardId: UiCardId, rawPath: string, alt?: string) {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      throw invalid("Image preview path must be a non-empty string");
    }
    const resolvedPath = path.resolve(rawPath);
    let info;
    try {
      info = await stat(resolvedPath);
    } catch {
      throw invalid(`Image preview file does not exist or is unreadable: ${rawPath}`);
    }
    if (!info.isFile()) {
      throw invalid(`Image preview path is not a regular file: ${rawPath}`);
    }
    if (info.size <= 0) {
      throw invalid(`Image preview file is empty: ${rawPath}`);
    }
    if (info.size > UI_CARD_MAX_ASSET_BYTES) {
      throw invalid(
        `Image preview exceeds maximum size of ${UI_CARD_MAX_ASSET_BYTES} bytes (${info.size} bytes)`,
      );
    }
    const data = await readFile(resolvedPath);
    if (data.byteLength > UI_CARD_MAX_ASSET_BYTES) {
      throw invalid(`Image preview exceeds maximum size of ${UI_CARD_MAX_ASSET_BYTES} bytes`);
    }
    const mediaType = detectImageMediaType(data, resolvedPath);
    if (!mediaType) {
      throw invalid(
        `Unsupported or unrecognized image format for "${path.basename(resolvedPath)}"; expected PNG, JPEG, WebP, or GIF`,
      );
    }
    const meta = await this.#store.saveUiCardAsset({
      cardId,
      mediaType,
      fileName: path.basename(resolvedPath),
      data,
    });
    return {
      kind: "image" as const,
      assetId: meta.assetId,
      mediaType: meta.mediaType,
      ...(alt !== undefined ? { alt } : {}),
    };
  }

  async createDecideCard(input: CreateDecideCardInput): Promise<UiCardRecord> {
    if (!Array.isArray(input.options)) {
      throw invalid("Decide card options must be an array");
    }
    if (
      input.defaultMode !== undefined &&
      !uiCardCompareModeSchema.safeParse(input.defaultMode).success
    ) {
      throw invalid("Invalid decide defaultMode");
    }
    const scope = await this.#resolveScope(input);
    const cardId = uiCardIdSchema.parse(`card-${randomUUID()}`);
    const options: UiCardDecideOption[] = [];

    for (const option of input.options) {
      if (
        !option ||
        typeof option !== "object" ||
        !option.preview ||
        typeof option.preview !== "object"
      ) {
        throw invalid("Each decide option must include a valid preview");
      }
      const preview = option.preview as Record<string, unknown>;
      let normalizedPreview: UiCardDecideOption["preview"];
      if ("image" in preview && typeof preview.image === "string") {
        const alt = typeof preview.alt === "string" ? preview.alt : undefined;
        normalizedPreview = await this.#ingestLocalImage(cardId, preview.image, alt);
      } else if ("html" in preview && typeof preview.html === "string") {
        const parsedHtml = uiCardHtmlPreviewSchema.safeParse({ kind: "html", html: preview.html });
        if (!parsedHtml.success) {
          throw invalid(parsedHtml.error.issues[0]?.message ?? "Invalid HTML preview");
        }
        normalizedPreview = parsedHtml.data;
      } else {
        throw invalid(
          `Option "${String(option.id ?? "")}" preview must provide either { image } or { html }`,
        );
      }
      options.push({
        id: option.id,
        label: option.label,
        summary: option.summary,
        ...(option.then !== undefined ? { then: option.then } : {}),
        ...(option.recommended !== undefined ? { recommended: option.recommended } : {}),
        ...(option.role !== undefined ? { role: option.role } : {}),
        preview: normalizedPreview,
      });
    }

    const parsedPayload = uiCardDecidePayloadSchema.safeParse({
      kind: "decide",
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      options,
      ...(input.defaultMode !== undefined ? { defaultMode: input.defaultMode } : {}),
      ...(input.allowNote !== undefined ? { allowNote: input.allowNote } : {}),
      ...(input.notePlaceholder !== undefined ? { notePlaceholder: input.notePlaceholder } : {}),
    });
    if (!parsedPayload.success) {
      throw invalid(parsedPayload.error.issues[0]?.message ?? "Invalid decide card payload");
    }

    const timestamp = this.#now().toISOString();
    const record = uiCardRecordSchema.parse({
      cardId,
      scope,
      kind: "decide",
      interactionMode: "blocking",
      status: "pending",
      payload: parsedPayload.data,
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    return this.#persistAndAttachCard(record);
  }

  async createHtmlCard(input: CreateHtmlCardInput): Promise<UiCardRecord> {
    if (typeof input.html !== "string") {
      throw invalid("HTML card html content must be a string");
    }
    if (Buffer.byteLength(input.html, "utf8") > UI_CARD_MAX_HTML_BYTES) {
      throw invalid(`HTML payload exceeds ${UI_CARD_MAX_HTML_BYTES} UTF-8 bytes`);
    }
    if (!uiCardInteractionModeSchema.safeParse(input.interactionMode).success) {
      throw invalid("interactionMode must be 'passive' or 'blocking'");
    }
    const parsedPayload = uiCardHtmlPayloadSchema.safeParse({
      kind: "html",
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      interactionMode: input.interactionMode,
      html: input.html,
      ...(input.initialHeight !== undefined ? { initialHeight: input.initialHeight } : {}),
    });
    if (!parsedPayload.success) {
      throw invalid(parsedPayload.error.issues[0]?.message ?? "Invalid HTML card payload");
    }

    const scope = await this.#resolveScope(input);
    const cardId = uiCardIdSchema.parse(`card-${randomUUID()}`);
    const timestamp = this.#now().toISOString();
    const record = uiCardRecordSchema.parse({
      cardId,
      scope,
      kind: "html",
      interactionMode: parsedPayload.data.interactionMode,
      status: "pending",
      payload: parsedPayload.data,
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    return this.#persistAndAttachCard(record);
  }

  async createSpecCard(input: CreateSpecCardInput): Promise<UiCardRecord> {
    if (!uiCardInteractionModeSchema.safeParse(input.interactionMode).success) {
      throw invalid("interactionMode must be 'passive' or 'blocking'");
    }
    if (!Array.isArray(input.nodes)) {
      throw invalid("Spec card nodes must be an array");
    }
    const parsedPayload = uiCardSpecPayloadSchema.safeParse({
      kind: "spec",
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      interactionMode: input.interactionMode,
      ...(input.initialState !== undefined ? { initialState: input.initialState } : {}),
      nodes: input.nodes,
      ...(input.submitLabel !== undefined ? { submitLabel: input.submitLabel } : {}),
      ...(input.dismissLabel !== undefined ? { dismissLabel: input.dismissLabel } : {}),
      ...(input.allowDismiss !== undefined ? { allowDismiss: input.allowDismiss } : {}),
    });
    if (!parsedPayload.success) {
      throw invalid(
        formatUiCardValidationError(parsedPayload.error.issues, "Invalid spec card payload"),
      );
    }

    const scope = await this.#resolveScope(input);
    const cardId = uiCardIdSchema.parse(`card-${randomUUID()}`);
    const timestamp = this.#now().toISOString();
    const record = uiCardRecordSchema.parse({
      cardId,
      scope,
      kind: "spec",
      interactionMode: parsedPayload.data.interactionMode,
      status: "pending",
      payload: parsedPayload.data,
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    return this.#persistAndAttachCard(record);
  }

  async #persistAndAttachCard(record: UiCardRecord): Promise<UiCardRecord> {
    let saved = await this.#store.createUiCard(record);
    if (saved.scope.kind === "group" && this.#options.postGroupCardMessage) {
      const posted = await this.#options.postGroupCardMessage({
        roomId: saved.scope.roomId,
        cardId: saved.cardId,
        ...(saved.scope.senderMemberId !== undefined
          ? { senderMemberId: saved.scope.senderMemberId }
          : {}),
        ...(saved.scope.senderThreadId !== undefined
          ? { senderThreadId: saved.scope.senderThreadId }
          : {}),
        ...(saved.scope.senderName !== undefined ? { senderName: saved.scope.senderName } : {}),
        ...(saved.scope.senderHandle !== undefined
          ? { senderHandle: saved.scope.senderHandle }
          : {}),
        content: saved.payload.title,
      });
      saved = await this.#store.updateUiCardScope(
        saved.cardId,
        { ...saved.scope, seq: posted.seq },
        this.#now().toISOString(),
      );
    }
    this.#emitChanged(cardScopeEvent(saved));
    return saved;
  }

  async listCards(params: UiCardsListParams = {}): Promise<UiCardsListResult> {
    const cards = await this.#store.listUiCards({
      ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
      ...(params.roomId !== undefined ? { roomId: params.roomId } : {}),
      ...(params.status !== undefined ? { status: params.status } : {}),
    });
    return { cards };
  }

  getCard(cardId: UiCardId): Promise<UiCardRecord | null> {
    return this.#store.getUiCard(cardId);
  }

  async readAsset(assetId: UiCardAssetId): Promise<UiCardsReadAssetResult> {
    const parsedId = uiCardAssetIdSchema.safeParse(assetId);
    if (!parsedId.success) {
      throw new MappingStoreError("UI_CARD_INVALID_ASSET", `Invalid assetId: ${assetId}`);
    }
    const result = await this.#store.readUiCardAsset(parsedId.data);
    if (!result) {
      throw new MappingStoreError("UI_CARD_NOT_FOUND", `UI card asset not found: ${assetId}`);
    }
    return {
      assetId: result.meta.assetId,
      mediaType: result.meta.mediaType,
      byteLength: result.meta.byteLength,
      base64: result.data.toString("base64"),
    };
  }

  submitCard(cardId: UiCardId, submission: UiCardSubmission): Promise<UiCardRecord> {
    const parsedId = uiCardIdSchema.safeParse(cardId);
    if (!parsedId.success) {
      return Promise.reject(invalid(`Invalid cardId: ${cardId}`));
    }
    const parsedSub = uiCardSubmissionSchema.safeParse(submission);
    if (!parsedSub.success) {
      return Promise.reject(
        new MappingStoreError(
          "UI_CARD_INVALID_SUBMISSION",
          parsedSub.error.issues[0]?.message ?? "Invalid UI card submission",
        ),
      );
    }
    return this.#serializeCard(parsedId.data, async () => {
      const updated = await this.#store.submitUiCard(
        parsedId.data,
        parsedSub.data,
        this.#now().toISOString(),
      );
      this.#emitChanged(cardScopeEvent(updated));
      return this.#deliverBlockingReceipt(updated);
    });
  }

  dismissCard(cardId: UiCardId, reason?: string): Promise<UiCardRecord> {
    const parsedId = uiCardIdSchema.safeParse(cardId);
    if (!parsedId.success) {
      return Promise.reject(invalid(`Invalid cardId: ${cardId}`));
    }
    return this.#serializeCard(parsedId.data, async () => {
      const updated = await this.#store.dismissUiCard(
        parsedId.data,
        reason,
        this.#now().toISOString(),
      );
      this.#emitChanged(cardScopeEvent(updated));
      if (updated.interactionMode === "blocking") {
        return this.#deliverBlockingReceipt(updated);
      }
      this.#resolveWaiters(updated.cardId, { status: "dismissed", card: updated });
      return updated;
    });
  }

  withdrawCard(cardId: UiCardId, _reason?: string): Promise<UiCardRecord> {
    const parsedId = uiCardIdSchema.safeParse(cardId);
    if (!parsedId.success) {
      return Promise.reject(invalid(`Invalid cardId: ${cardId}`));
    }
    return this.#serializeCard(parsedId.data, async () => {
      const updated = await this.#store.expireUiCard(
        parsedId.data,
        "withdrawn",
        this.#now().toISOString(),
      );
      this.#emitChanged(cardScopeEvent(updated));
      this.#resolveWaiters(updated.cardId, { status: "expired", card: updated });
      return updated;
    });
  }

  async waitForCard(
    cardId: UiCardId,
    timeoutSeconds?: number,
    signal?: AbortSignal,
  ): Promise<WaitForUiCardResult> {
    const parsedId = uiCardIdSchema.safeParse(cardId);
    if (!parsedId.success) {
      throw invalid(`Invalid cardId: ${cardId}`);
    }
    const seconds = clampWaitSeconds(timeoutSeconds);

    type WaitRegistration =
      | { readonly kind: "immediate"; readonly result: WaitForUiCardResult }
      | { readonly kind: "pending"; readonly promise: Promise<WaitForUiCardResult> };

    const registration = await this.#serializeCard(
      parsedId.data,
      async (): Promise<WaitRegistration> => {
        const card = await this.#store.getUiCard(parsedId.data);
        if (!card) {
          throw new DelegationControlError(
            "THREAD_NOT_FOUND",
            `UI card not found: ${parsedId.data}`,
          );
        }
        if (signal?.aborted) {
          return { kind: "immediate", result: { status: "pending_async", card } };
        }
        if (card.status === "submitted" || card.status === "dismissed") {
          if (card.interactionMode === "blocking") {
            const receipt = await this.#store.markUiCardReceiptDelivered(
              card.cardId,
              this.#now().toISOString(),
            );
            return { kind: "immediate", result: { status: card.status, card: receipt.card } };
          }
          return { kind: "immediate", result: { status: card.status, card } };
        }
        if (card.status === "expired") {
          return { kind: "immediate", result: { status: "expired", card } };
        }
        if (card.interactionMode === "passive") {
          return { kind: "immediate", result: { status: "pending_async", card } };
        }
        const promise = new Promise<WaitForUiCardResult>((resolve) => {
          const waiter: ActiveWaiter = { resolve, settled: false, signal };
          let set = this.#waiters.get(card.cardId);
          if (!set) {
            set = new Set();
            this.#waiters.set(card.cardId, set);
          }
          set.add(waiter);
          if (signal) {
            const onAbort = () => {
              if (waiter.settled) return;
              waiter.settled = true;
              this.#removeWaiter(card.cardId, waiter);
              waiter.resolve({ status: "pending_async", card });
            };
            waiter.onAbort = onAbort;
            signal.addEventListener("abort", onAbort, { once: true });
          }
          const timer = setTimeout(() => {
            void this.#serializeCard(card.cardId, async () => {
              if (waiter.settled || waiter.signal?.aborted) return;
              waiter.settled = true;
              this.#removeWaiter(card.cardId, waiter);
              const latest = (await this.#store.getUiCard(card.cardId)) ?? card;
              if (latest.status === "submitted" || latest.status === "dismissed") {
                const receipt = await this.#store.markUiCardReceiptDelivered(
                  card.cardId,
                  this.#now().toISOString(),
                );
                waiter.resolve({ status: latest.status, card: receipt.card });
              } else if (latest.status === "expired") {
                waiter.resolve({ status: "expired", card: latest });
              } else {
                waiter.resolve({ status: "pending_async", card: latest });
              }
            });
          }, seconds * 1_000);
          timer.unref();
          waiter.timer = timer;
        });
        return { kind: "pending", promise };
      },
    );

    return registration.kind === "immediate" ? registration.result : registration.promise;
  }

  async #deliverBlockingReceipt(card: UiCardRecord): Promise<UiCardRecord> {
    if (card.status !== "submitted" && card.status !== "dismissed") {
      return card;
    }
    if (card.receiptDeliveredAt !== undefined) {
      this.#resolveWaiters(card.cardId, { status: card.status, card });
      return card;
    }
    const deliveredAt = this.#now().toISOString();
    const candidateCard: UiCardRecord = {
      ...card,
      receiptDeliveredAt: deliveredAt,
      updatedAt: deliveredAt,
    };
    // Deliver synchronously to live waiters before yielding so an abort cannot leave a
    // receipt persisted as delivered after the last waiter disappears.
    const resolvedCount = this.#resolveWaiters(card.cardId, {
      status: card.status,
      card: candidateCard,
    });
    if (resolvedCount > 0) {
      try {
        const receipt = await this.#store.markUiCardReceiptDelivered(card.cardId, deliveredAt);
        return receipt.card;
      } catch (error) {
        this.#options.diagnose?.(error);
        return candidateCard;
      }
    }
    // Dismissing/ignoring a card without a live `--wait` caller stays completely silent:
    // never enqueue async Mailbox deliveries, never post group replies, never wake the Agent.
    if (card.status === "dismissed") {
      return card;
    }
    const delivered = await this.#deliverAsyncReceipt(card);
    if (!delivered) {
      return card;
    }
    const receipt = await this.#store.markUiCardReceiptDelivered(
      card.cardId,
      this.#now().toISOString(),
    );
    return receipt.card;
  }

  async #deliverAsyncReceipt(card: UiCardRecord): Promise<boolean> {
    try {
      if (card.scope.kind === "thread") {
        if (!this.#options.deliverThreadMailbox) return false;
        await this.#options.deliverThreadMailbox({
          threadId: card.scope.threadId,
          message: formatThreadReceiptMessage(card),
          dedupeKey: `ui-card:${card.cardId}`,
        });
        return true;
      }
      if (!this.#options.postGroupDecisionMessage) return false;
      await this.#options.postGroupDecisionMessage({
        roomId: card.scope.roomId,
        ...(card.scope.seq !== undefined ? { replyToSeq: card.scope.seq } : {}),
        ...(card.scope.senderMemberId !== undefined
          ? { targetMemberId: card.scope.senderMemberId }
          : {}),
        content: formatGroupDecisionMessage(card),
      });
      return true;
    } catch (error) {
      this.#options.diagnose?.(error);
      return false;
    }
  }

  #removeWaiter(cardId: UiCardId, waiter: ActiveWaiter): void {
    if (waiter.timer) clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    const set = this.#waiters.get(cardId);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) this.#waiters.delete(cardId);
  }

  #resolveWaiters(cardId: UiCardId, result: WaitForUiCardResult): number {
    const set = this.#waiters.get(cardId);
    if (!set) return 0;
    this.#waiters.delete(cardId);
    let resolved = 0;
    for (const waiter of set) {
      if (waiter.timer) clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (waiter.settled || waiter.signal?.aborted) continue;
      waiter.settled = true;
      waiter.resolve(result);
      resolved += 1;
    }
    return resolved;
  }

  #notifyExpired(card: UiCardRecord): Promise<void> {
    // Bulk expiry can commit while waitForCard is still reading a pending snapshot.
    // Queue the notification behind that read and its waiter registration.
    return this.#serializeCard(card.cardId, async () => {
      this.#resolveWaiters(card.cardId, { status: "expired", card });
      this.#emitChanged(cardScopeEvent(card));
    });
  }

  async expireForThread(
    threadId: string,
    reason: Extract<UiCardExpiredReason, "thread_archived" | "thread_deleted">,
  ): Promise<UiCardRecord[]> {
    const parsedId = hostThreadIdSchema.safeParse(threadId);
    if (!parsedId.success) return [];
    const expired = await this.#store.expireUiCardsByThread(
      parsedId.data,
      reason,
      this.#now().toISOString(),
    );
    await Promise.all(expired.map((card) => this.#notifyExpired(card)));
    return expired;
  }

  async listPendingForRoom(roomId: string): Promise<UiCardRecord[]> {
    const parsedId = groupRoomIdSchema.safeParse(roomId);
    if (!parsedId.success) return [];
    return this.#store.listUiCards({ roomId: parsedId.data, status: "pending" });
  }

  async expireForRoom(
    roomId: string,
    pendingSnapshot?: readonly UiCardRecord[],
  ): Promise<UiCardRecord[]> {
    const parsedId = groupRoomIdSchema.safeParse(roomId);
    if (!parsedId.success) return [];
    const timestamp = this.#now().toISOString();
    const expired = await this.#store.expireUiCardsByRoom(parsedId.data, "room_deleted", timestamp);
    const seen = new Set(expired.map((card) => card.cardId));
    const settled: UiCardRecord[] = [...expired];
    if (pendingSnapshot) {
      for (const card of pendingSnapshot) {
        if (seen.has(card.cardId) || card.status !== "pending") continue;
        seen.add(card.cardId);
        settled.push({
          ...card,
          status: "expired",
          expiredReason: "room_deleted",
          expiredAt: timestamp,
          updatedAt: timestamp,
        });
      }
    }
    await Promise.all(settled.map((card) => this.#notifyExpired(card)));
    return settled;
  }

  /** Clear in-memory wait timers on Host shutdown; never marks persisted pending cards expired. */
  close(): void {
    for (const [cardId, set] of this.#waiters) {
      for (const waiter of set) {
        if (waiter.timer) clearTimeout(waiter.timer);
      }
      this.#waiters.delete(cardId);
    }
    this.#changeListeners.clear();
    this.#activeTurnResolvers.clear();
  }
}
