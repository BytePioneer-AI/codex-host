import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import {
  UI_CARD_MAX_ASSET_BYTES,
  UI_CARD_MAX_NOTE_LENGTH,
  uiCardAssetIdSchema,
  uiCardAssetMediaTypeSchema,
  uiCardAssetMetaSchema,
  uiCardExpiredReasonSchema,
  uiCardIdSchema,
  uiCardRecordSchema,
  uiCardScopeSchema,
  uiCardSubmissionSchema,
  type GroupRoomId,
  type HostThreadId,
  type UiCardAssetId,
  type UiCardAssetMeta,
  type UiCardExpiredReason,
  type UiCardId,
  type UiCardRecord,
  type UiCardScope,
  type UiCardStatus,
  type UiCardSubmission,
} from "@codexhost/shared-contracts";

import { MappingStoreError } from "./errors.js";

export interface UiCardListFilter {
  readonly threadId?: HostThreadId | undefined;
  readonly roomId?: GroupRoomId | undefined;
  readonly status?: UiCardStatus | undefined;
}

export interface SaveUiCardAssetInput {
  readonly assetId?: UiCardAssetId | undefined;
  readonly cardId: UiCardId;
  readonly mediaType: string;
  readonly fileName?: string | undefined;
  readonly data: Buffer;
}

export interface ReadUiCardAssetResult {
  readonly meta: UiCardAssetMeta;
  readonly data: Buffer;
}

export interface MarkUiCardReceiptResult {
  readonly marked: boolean;
  readonly card: UiCardRecord;
}

export interface UiCardsStoreOptions {
  readonly now?: (() => Date) | undefined;
  readonly diagnose?: ((message: string) => void) | undefined;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === "ENOENT"
  );
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

async function atomicWrite(file: string, content: string | Buffer): Promise<void> {
  const temp = `${file}.tmp-${randomUUID()}`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      if (typeof content === "string") {
        await handle.writeFile(content, "utf8");
      } else {
        await handle.writeFile(content);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function cleanTempFiles(directory: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (isEnoent(error)) return;
    throw error;
  }
  await Promise.all(
    entries
      .filter((name) => /\.tmp-[0-9a-f-]{36}$/.test(name))
      .map((name) => rm(path.join(directory, name), { force: true })),
  );
}

function resolveScopedFile(directory: string, filename: string, label: string): string {
  const resolved = path.resolve(directory, filename);
  if (path.dirname(resolved) !== directory) {
    throw new MappingStoreError("UI_CARD_INVALID_ASSET", `Invalid ${label} path`);
  }
  return resolved;
}

/**
 * File-backed persistence for UI Cards and their binary assets under `<mapping-store>/ui-cards/`.
 *
 * Lifecycle invariant: `initialize()` never transitions persisted `pending` cards to `expired`
 * across Host restarts. Pending cards remain interactive until explicitly submitted, dismissed,
 * withdrawn, or expired by Thread/Room lifecycle hooks.
 */
export class UiCardsStore {
  readonly #directory: string;
  readonly #cardsDirectory: string;
  readonly #assetsDirectory: string;
  readonly #now: () => Date;
  readonly #diagnose: ((message: string) => void) | undefined;

  constructor(directory: string, options?: UiCardsStoreOptions) {
    this.#directory = path.resolve(directory);
    this.#cardsDirectory = path.join(this.#directory, "cards");
    this.#assetsDirectory = path.join(this.#directory, "assets");
    this.#now = options?.now ?? (() => new Date());
    this.#diagnose = options?.diagnose;
  }

  /** Clean leftover temporary files if directories exist; preserves all persisted pending cards. */
  async initialize(): Promise<void> {
    await Promise.all([
      cleanTempFiles(this.#cardsDirectory),
      cleanTempFiles(this.#assetsDirectory),
    ]);
  }

  async createCard(card: UiCardRecord): Promise<UiCardRecord> {
    const parsed = uiCardRecordSchema.safeParse(card);
    if (!parsed.success) {
      throw new MappingStoreError(
        "INVALID_RECORD",
        `Invalid UI card record: ${parsed.error.message}`,
      );
    }
    const file = this.#cardFile(parsed.data.cardId);
    if (await fileExists(file)) {
      throw new MappingStoreError(
        "UI_CARD_DUPLICATE_ID",
        `UI card already exists: ${parsed.data.cardId}`,
      );
    }
    return this.#writeCard(parsed.data);
  }

  async updateCardScope(
    cardId: UiCardId,
    scope: UiCardScope,
    nowIso?: string,
  ): Promise<UiCardRecord> {
    const existing = await this.#requireCard(cardId);
    const parsedScope = uiCardScopeSchema.safeParse(scope);
    if (!parsedScope.success) {
      throw new MappingStoreError(
        "INVALID_RECORD",
        `Invalid UI card scope: ${parsedScope.error.message}`,
      );
    }
    const timestamp = nowIso ?? this.#now().toISOString();
    const next = uiCardRecordSchema.parse({
      ...existing,
      scope: parsedScope.data,
      updatedAt: timestamp,
    });
    return this.#writeCard(next);
  }

  async getCard(cardId: UiCardId): Promise<UiCardRecord | null> {
    const parsedId = uiCardIdSchema.safeParse(cardId);
    if (!parsedId.success) return null;
    const file = this.#cardFile(parsedId.data);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
    try {
      return structuredClone(uiCardRecordSchema.parse(JSON.parse(text)));
    } catch (error) {
      this.#diagnose?.(
        `Ignored malformed UI card record ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async listCards(filter?: UiCardListFilter): Promise<UiCardRecord[]> {
    let entries: string[];
    try {
      entries = await readdir(this.#cardsDirectory);
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
    const ids = entries
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((id) => uiCardIdSchema.safeParse(id).success);
    if (ids.length === 0) return [];
    const loaded = await Promise.all(ids.map((id) => this.getCard(id)));
    return loaded
      .filter((card): card is UiCardRecord => {
        if (card === null) return false;
        if (filter?.status !== undefined && card.status !== filter.status) return false;
        if (filter?.threadId !== undefined) {
          if (card.scope.kind !== "thread" || card.scope.threadId !== filter.threadId) return false;
        }
        if (filter?.roomId !== undefined) {
          if (card.scope.kind !== "group" || card.scope.roomId !== filter.roomId) return false;
        }
        return true;
      })
      .sort(
        (left, right) =>
          Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
          left.cardId.localeCompare(right.cardId),
      );
  }

  async submitCard(
    cardId: UiCardId,
    submission: UiCardSubmission,
    nowIso?: string,
  ): Promise<UiCardRecord> {
    const parsedSubmission = uiCardSubmissionSchema.safeParse(submission);
    if (!parsedSubmission.success) {
      throw new MappingStoreError(
        "UI_CARD_INVALID_SUBMISSION",
        `Invalid UI card submission: ${parsedSubmission.error.message}`,
      );
    }
    const existing = await this.#requireCard(cardId);
    if (existing.status !== "pending") {
      throw new MappingStoreError(
        "UI_CARD_NOT_PENDING",
        `UI card ${existing.cardId} cannot be submitted in status "${existing.status}"`,
      );
    }

    const submissionData = parsedSubmission.data;
    if (existing.kind === "decide") {
      if (existing.payload.kind !== "decide" || submissionData.kind !== "decide") {
        throw new MappingStoreError(
          "UI_CARD_INVALID_SUBMISSION",
          `Decide UI card ${existing.cardId} requires a decide submission`,
        );
      }
      const matched = existing.payload.options.some(
        (option) => option.id === submissionData.selectedOptionId,
      );
      if (!matched) {
        throw new MappingStoreError(
          "UI_CARD_INVALID_SUBMISSION",
          `Option "${submissionData.selectedOptionId}" does not exist on UI card ${existing.cardId}`,
        );
      }
    } else if (existing.kind === "html") {
      if (
        existing.interactionMode !== "blocking" ||
        existing.payload.kind !== "html" ||
        existing.payload.interactionMode !== "blocking"
      ) {
        throw new MappingStoreError(
          "UI_CARD_INVALID_SUBMISSION",
          `Passive HTML UI card ${existing.cardId} does not accept submissions`,
        );
      }
      if (submissionData.kind !== "html") {
        throw new MappingStoreError(
          "UI_CARD_INVALID_SUBMISSION",
          `HTML UI card ${existing.cardId} requires an html submission`,
        );
      }
    } else if (existing.kind === "spec") {
      if (
        existing.interactionMode !== "blocking" ||
        existing.payload.kind !== "spec" ||
        existing.payload.interactionMode !== "blocking"
      ) {
        throw new MappingStoreError(
          "UI_CARD_INVALID_SUBMISSION",
          `Passive spec UI card ${existing.cardId} does not accept submissions`,
        );
      }
      if (submissionData.kind !== "spec") {
        throw new MappingStoreError(
          "UI_CARD_INVALID_SUBMISSION",
          `Spec UI card ${existing.cardId} requires a spec submission`,
        );
      }
    }

    const timestamp = nowIso ?? this.#now().toISOString();
    const next = uiCardRecordSchema.parse({
      ...existing,
      status: "submitted",
      submission: submissionData,
      submittedAt: timestamp,
      updatedAt: timestamp,
    });
    return this.#writeCard(next);
  }

  async dismissCard(cardId: UiCardId, reason?: string, nowIso?: string): Promise<UiCardRecord> {
    const existing = await this.#requireCard(cardId);
    if (existing.status !== "pending") {
      throw new MappingStoreError(
        "UI_CARD_NOT_PENDING",
        `UI card ${existing.cardId} cannot be dismissed in status "${existing.status}"`,
      );
    }
    if (reason !== undefined && reason.length > UI_CARD_MAX_NOTE_LENGTH) {
      throw new MappingStoreError(
        "UI_CARD_INVALID_SUBMISSION",
        `Dismiss reason exceeds ${UI_CARD_MAX_NOTE_LENGTH} characters`,
      );
    }
    const timestamp = nowIso ?? this.#now().toISOString();
    const next = uiCardRecordSchema.parse({
      ...existing,
      status: "dismissed",
      ...(reason !== undefined ? { dismissedReason: reason } : {}),
      dismissedAt: timestamp,
      updatedAt: timestamp,
    });
    return this.#writeCard(next);
  }

  async expireCard(
    cardId: UiCardId,
    reason: UiCardExpiredReason,
    nowIso?: string,
  ): Promise<UiCardRecord> {
    const parsedReason = uiCardExpiredReasonSchema.safeParse(reason);
    if (!parsedReason.success) {
      throw new MappingStoreError(
        "INVALID_RECORD",
        `Invalid UI card expired reason: ${parsedReason.error.message}`,
      );
    }
    const existing = await this.#requireCard(cardId);
    if (existing.status !== "pending") {
      return structuredClone(existing);
    }
    const timestamp = nowIso ?? this.#now().toISOString();
    const next = uiCardRecordSchema.parse({
      ...existing,
      status: "expired",
      expiredReason: parsedReason.data,
      expiredAt: timestamp,
      updatedAt: timestamp,
    });
    return this.#writeCard(next);
  }

  async expireCardsByThread(
    threadId: HostThreadId,
    reason: UiCardExpiredReason,
    nowIso?: string,
  ): Promise<UiCardRecord[]> {
    const parsedReason = uiCardExpiredReasonSchema.safeParse(reason);
    if (!parsedReason.success) {
      throw new MappingStoreError(
        "INVALID_RECORD",
        `Invalid UI card expired reason: ${parsedReason.error.message}`,
      );
    }
    const pending = await this.listCards({ threadId, status: "pending" });
    const timestamp = nowIso ?? this.#now().toISOString();
    const expired: UiCardRecord[] = [];
    for (const card of pending) {
      expired.push(await this.expireCard(card.cardId, parsedReason.data, timestamp));
    }
    return expired;
  }

  async expireCardsByRoom(
    roomId: GroupRoomId,
    reason: UiCardExpiredReason,
    nowIso?: string,
  ): Promise<UiCardRecord[]> {
    const parsedReason = uiCardExpiredReasonSchema.safeParse(reason);
    if (!parsedReason.success) {
      throw new MappingStoreError(
        "INVALID_RECORD",
        `Invalid UI card expired reason: ${parsedReason.error.message}`,
      );
    }
    const pending = await this.listCards({ roomId, status: "pending" });
    const timestamp = nowIso ?? this.#now().toISOString();
    const expired: UiCardRecord[] = [];
    for (const card of pending) {
      expired.push(await this.expireCard(card.cardId, parsedReason.data, timestamp));
    }
    return expired;
  }

  async markReceiptDelivered(
    cardId: UiCardId,
    deliveredAt?: string,
  ): Promise<MarkUiCardReceiptResult> {
    const existing = await this.#requireCard(cardId);
    if (existing.receiptDeliveredAt !== undefined) {
      return { marked: false, card: structuredClone(existing) };
    }
    const timestamp = deliveredAt ?? this.#now().toISOString();
    const next = uiCardRecordSchema.parse({
      ...existing,
      receiptDeliveredAt: timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.#writeCard(next);
    return { marked: true, card: saved };
  }

  async saveAsset(input: SaveUiCardAssetInput): Promise<UiCardAssetMeta> {
    const parsedCardId = uiCardIdSchema.safeParse(input.cardId);
    if (!parsedCardId.success) {
      throw new MappingStoreError(
        "UI_CARD_INVALID_ASSET",
        `Invalid cardId for asset: ${parsedCardId.error.message}`,
      );
    }
    const rawAssetId = input.assetId ?? `asset-${randomUUID()}`;
    const parsedAssetId = uiCardAssetIdSchema.safeParse(rawAssetId);
    if (!parsedAssetId.success) {
      throw new MappingStoreError(
        "UI_CARD_INVALID_ASSET",
        `Invalid assetId: ${parsedAssetId.error.message}`,
      );
    }
    const parsedMediaType = uiCardAssetMediaTypeSchema.safeParse(input.mediaType);
    if (!parsedMediaType.success) {
      throw new MappingStoreError(
        "UI_CARD_INVALID_ASSET",
        `Unsupported asset mediaType "${input.mediaType}"`,
      );
    }
    if (!Buffer.isBuffer(input.data)) {
      throw new MappingStoreError("UI_CARD_INVALID_ASSET", "Asset data must be a Buffer");
    }
    if (input.data.byteLength > UI_CARD_MAX_ASSET_BYTES) {
      throw new MappingStoreError(
        "UI_CARD_INVALID_ASSET",
        `Asset size ${input.data.byteLength} exceeds maximum ${UI_CARD_MAX_ASSET_BYTES} bytes`,
      );
    }
    if (input.fileName !== undefined) {
      if (input.fileName.length === 0 || input.fileName.length > 256) {
        throw new MappingStoreError("UI_CARD_INVALID_ASSET", "Invalid asset fileName");
      }
    }

    const sha256 = createHash("sha256").update(input.data).digest("hex");
    const meta = uiCardAssetMetaSchema.parse({
      assetId: parsedAssetId.data,
      cardId: parsedCardId.data,
      mediaType: parsedMediaType.data,
      ...(input.fileName !== undefined ? { fileName: input.fileName } : {}),
      byteLength: input.data.byteLength,
      sha256,
      createdAt: this.#now().toISOString(),
    });

    const binPath = this.#assetBinFile(meta.assetId);
    const metaPath = this.#assetMetaFile(meta.assetId);
    await mkdir(this.#assetsDirectory, { recursive: true });
    await atomicWrite(binPath, input.data);
    await atomicWrite(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    return structuredClone(meta);
  }

  async readAsset(assetId: UiCardAssetId): Promise<ReadUiCardAssetResult | null> {
    const parsedAssetId = uiCardAssetIdSchema.safeParse(assetId);
    if (!parsedAssetId.success) {
      throw new MappingStoreError(
        "UI_CARD_INVALID_ASSET",
        `Invalid assetId: ${parsedAssetId.error.message}`,
      );
    }
    const metaPath = this.#assetMetaFile(parsedAssetId.data);
    const binPath = this.#assetBinFile(parsedAssetId.data);
    let metaText: string;
    let data: Buffer;
    try {
      [metaText, data] = await Promise.all([readFile(metaPath, "utf8"), readFile(binPath)]);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
    try {
      const meta = uiCardAssetMetaSchema.parse(JSON.parse(metaText));
      return { meta: structuredClone(meta), data };
    } catch (error) {
      this.#diagnose?.(
        `Ignored malformed UI card asset metadata ${metaPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async deleteCardsByThread(threadId: HostThreadId): Promise<number> {
    const cards = await this.listCards({ threadId });
    return this.#deleteCardsAndAssets(cards);
  }

  async deleteCardsByRoom(roomId: GroupRoomId): Promise<number> {
    const cards = await this.listCards({ roomId });
    return this.#deleteCardsAndAssets(cards);
  }

  async #deleteCardsAndAssets(cards: readonly UiCardRecord[]): Promise<number> {
    if (cards.length === 0) return 0;
    const cardIds = new Set<string>(cards.map((card) => card.cardId));
    const assetIds = new Set<string>();
    for (const card of cards) {
      if (card.payload.kind === "decide") {
        for (const option of card.payload.options) {
          if (option.preview.kind === "image") {
            assetIds.add(option.preview.assetId);
          }
        }
      }
    }

    let assetEntries: string[] = [];
    try {
      assetEntries = await readdir(this.#assetsDirectory);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    for (const entry of assetEntries) {
      if (!entry.endsWith(".meta.json")) continue;
      const metaPath = path.join(this.#assetsDirectory, entry);
      try {
        const parsed = uiCardAssetMetaSchema.safeParse(
          JSON.parse(await readFile(metaPath, "utf8")),
        );
        if (parsed.success && cardIds.has(parsed.data.cardId)) {
          assetIds.add(parsed.data.assetId);
        }
      } catch {
        // Ignore unreadable asset metadata during cascading cleanup.
      }
    }

    await Promise.all([
      ...[...cardIds].map((cardId) => rm(this.#cardFile(cardId), { force: true })),
      ...[...assetIds].flatMap((assetId) => [
        rm(this.#assetBinFile(assetId), { force: true }),
        rm(this.#assetMetaFile(assetId), { force: true }),
      ]),
    ]);
    return cards.length;
  }

  async #requireCard(cardId: UiCardId): Promise<UiCardRecord> {
    const card = await this.getCard(cardId);
    if (!card) {
      throw new MappingStoreError("UI_CARD_NOT_FOUND", `UI card not found: ${cardId}`);
    }
    return card;
  }

  async #writeCard(record: UiCardRecord): Promise<UiCardRecord> {
    await mkdir(this.#cardsDirectory, { recursive: true });
    const serialized = `${JSON.stringify(record, null, 2)}\n`;
    const canonical = JSON.parse(serialized) as UiCardRecord;
    await atomicWrite(this.#cardFile(canonical.cardId), serialized);
    return structuredClone(canonical);
  }

  #cardFile(cardId: string): string {
    return resolveScopedFile(this.#cardsDirectory, `${cardId}.json`, "cardId");
  }

  #assetBinFile(assetId: string): string {
    return resolveScopedFile(this.#assetsDirectory, `${assetId}.bin`, "assetId");
  }

  #assetMetaFile(assetId: string): string {
    return resolveScopedFile(this.#assetsDirectory, `${assetId}.meta.json`, "assetId");
  }
}
