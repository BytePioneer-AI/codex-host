import { createHash } from "node:crypto";
import {
  GroupMemoryItemsCorruptError,
  type GroupMemoryRollbackIntent,
} from "@codexhost/mapping-store";
import {
  GROUP_MEMORY_MAX_ITEMS,
  groupMemoryStoreStateSchema,
  groupUtf8ByteLength,
  resolveGroupMemoryMaxBytes,
  type AgentRole,
  type GroupMember,
  type GroupMemoryHistoryAction,
  type GroupMemoryHistoryEntry,
  type GroupMemoryHistorySummary,
  type GroupMemoryItem,
  type GroupMemoryPromotionTarget,
  type GroupMemorySnapshot,
  type GroupMemoryStoreState,
  type GroupRoom,
  type GroupsMemoryConsolidateParams,
  type GroupsMemoryConsolidateResult,
  type GroupsMemoryHistoryParams,
  type GroupsMemoryHistoryResult,
  type GroupsMemoryItemAddParams,
  type GroupsMemoryItemAddResult,
  type GroupsMemoryItemGetParams,
  type GroupsMemoryItemGetResult,
  type GroupsMemoryItemReinforceParams,
  type GroupsMemoryItemReinforceResult,
  type GroupsMemoryItemTransitionParams,
  type GroupsMemoryItemTransitionResult,
  type GroupsMemoryItemsListParams,
  type GroupsMemoryItemsListResult,
  type GroupsMemoryPromoteApplyParams,
  type GroupsMemoryPromoteApplyResult,
  type GroupsMemoryPromotePlanParams,
  type GroupsMemoryPromotePlanResult,
  type GroupsMemoryRollbackParams,
  type GroupsMemoryRollbackResult,
  type GroupsReadMemoryResult,
  type GroupsUpdateMemoryParams,
  type GroupsUpdateMemoryResult,
  type SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import {
  createEmptyGroupMemoryStoreState,
  formatGroupMemoryItemId,
  isItemFlaggedHarmful,
  rankGroupMemoryItems,
  scoreGroupMemoryItem,
} from "./group-memory-engine.js";
import {
  applyGroupMemoryPromotion,
  computeGroupMemoryPromotionPlan,
  readPromotionTargetContentSha256,
  type ComputePromotionPlanOptions,
  type GroupMemoryPromotionDeps,
  type UpdateRoleInstructionsIfUnchanged,
} from "./group-memory-promotion.js";

export interface GroupMemoryActor {
  readonly actorType: "user" | "agent" | "system";
  readonly actorMemberId?: string | undefined;
  readonly actorName?: string | undefined;
}

export interface GroupMemoryPersistence {
  readGroupMemory(roomId: string): Promise<string>;
  writeGroupMemory(roomId: string, content: string): Promise<string>;
  readGroupMemoryItems?: ((roomId: string) => Promise<GroupMemoryStoreState | null>) | undefined;
  quarantineCorruptGroupMemoryItems?: ((roomId: string) => Promise<string | null>) | undefined;
  writeGroupMemoryItems?:
    | ((
        roomId: string,
        state: GroupMemoryStoreState | null,
      ) => Promise<GroupMemoryStoreState | null>)
    | undefined;
  readGroupMemoryHistory?:
    ((roomId: string, limit?: number) => Promise<GroupMemoryHistoryEntry[]>) | undefined;
  readGroupMemoryHistorySummaries?:
    ((roomId: string, limit?: number) => Promise<GroupMemoryHistorySummary[]>) | undefined;
  readGroupMemoryHistorySnapshot?:
    ((roomId: string, version: number) => Promise<GroupMemorySnapshot | null>) | undefined;
  appendGroupMemoryHistory?:
    | ((roomId: string, entry: GroupMemoryHistoryEntry) => Promise<GroupMemoryHistoryEntry>)
    | undefined;
  readGroupMemoryRollbackIntent?:
    ((roomId: string) => Promise<GroupMemoryRollbackIntent | null>) | undefined;
  writeGroupMemoryRollbackIntent?:
    | ((
        roomId: string,
        intent: GroupMemoryRollbackIntent | null,
      ) => Promise<GroupMemoryRollbackIntent | null>)
    | undefined;
}

export interface GroupMemoryControllerDeps {
  readonly store: GroupMemoryPersistence;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly getRole?: ((slug: string) => Promise<AgentRole | null>) | undefined;
  readonly saveRole?: ((input: SaveAgentRoleInput) => Promise<AgentRole>) | undefined;
  readonly updateRoleInstructionsIfUnchanged?: UpdateRoleInstructionsIfUnchanged | undefined;
  readonly saveRoom: (room: GroupRoom) => Promise<GroupRoom>;
  readonly diagnose: (error: unknown) => void;
  readonly now?: (() => string) | undefined;
}

export interface ReconciledGroupMemory {
  readonly room: GroupRoom;
  readonly content: string;
  readonly itemsState: GroupMemoryStoreState | null;
  /** True when `.memory-items.json` failed to load and wake/notes path degraded to notes-only. */
  readonly itemsDegraded?: boolean | undefined;
}

interface PendingAppliedPromotion {
  readonly target: GroupMemoryPromotionTarget;
  readonly paramsSignature: string;
  readonly itemContentSha256: string;
  readonly targetRef: string;
  readonly targetPath: string;
  readonly roleSlug?: string | undefined;
  readonly planHash: string;
  readonly nextContentSha256: string;
}

const MAX_PENDING_APPLIED_PROMOTIONS = 128;
const MAX_STORED_ACTOR_NAME_BYTES = 128;

function truncateActorNameForStorage(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  if (groupUtf8ByteLength(trimmed) <= MAX_STORED_ACTOR_NAME_BYTES) return trimmed;
  const ellipsis = "…";
  const ellipsisBytes = groupUtf8ByteLength(ellipsis);
  let remaining = MAX_STORED_ACTOR_NAME_BYTES - ellipsisBytes;
  let out = "";
  for (const point of trimmed) {
    const pointBytes = groupUtf8ByteLength(point);
    if (pointBytes > remaining) break;
    out += point;
    remaining -= pointBytes;
  }
  return out.length > 0 ? `${out}${ellipsis}` : ellipsis;
}

function promotionItemFingerprint(item: GroupMemoryItem): string {
  return sha256Hex(
    JSON.stringify({
      id: item.id,
      kind: item.kind,
      summary: item.summary,
      detail: item.detail ?? null,
      tags: item.tags,
      sourceSeqs: item.sourceSeqs ?? null,
    }),
  );
}

function promotionParamsSignature(params: GroupsMemoryPromotePlanParams): string {
  return JSON.stringify({
    target: params.target,
    doc: params.doc ?? null,
    skillSlug: params.skillSlug ?? null,
    scope: params.scope ?? null,
    roleSlug: params.roleSlug ?? null,
    section: params.section ?? null,
  });
}

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);
const itemsStateHash = (state: GroupMemoryStoreState | null): string =>
  state === null
    ? sha256Hex("")
    : sha256Hex(JSON.stringify(groupMemoryStoreStateSchema.parse(state)));

function maxSequenceInItems(items: readonly GroupMemoryItem[]): number {
  let maxSeq = 0;
  for (const item of items) {
    const match = /-([0-9]+)$/u.exec(item.id);
    if (!match?.[1]) continue;
    const num = Number(match[1]);
    if (Number.isSafeInteger(num) && num > maxSeq) maxSeq = num;
  }
  return maxSeq;
}

function normalizeTags(tags: readonly string[] | undefined): string[] {
  if (!tags?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function dedupeNumbers(values: readonly number[] | undefined): number[] | undefined {
  if (!values?.length) return undefined;
  return [...new Set(values)].sort((a, b) => a - b);
}

function dedupeIds(values: readonly string[] | undefined, max: number): string[] | undefined {
  if (!values?.length) return undefined;
  const out = [...new Set(values)].slice(0, max);
  return out.length > 0 ? out : undefined;
}

function wouldCreateSupersedeCycle(
  byId: ReadonlyMap<string, GroupMemoryItem>,
  sourceId: string,
  replacementId: string,
): boolean {
  const visited = new Set<string>([sourceId]);
  let cursor: string | undefined = replacementId;
  while (cursor !== undefined) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = byId.get(cursor)?.supersededBy;
  }
  return false;
}

export function memberActor(member: GroupMember | undefined): GroupMemoryActor {
  if (!member) return { actorType: "user" };
  const actorName = truncateActorNameForStorage(member.displayName);
  return {
    actorType: "agent",
    actorMemberId: member.memberId,
    ...(actorName !== undefined ? { actorName } : {}),
  };
}

/**
 * Owns reinforced room memory items, versioned rollback history, consolidation state,
 * and two-step human-confirmed promotion into project docs, skills, or roles.
 * All methods assume the caller holds the per-room lock in GroupRoomHost.
 */
export class GroupMemoryController {
  readonly #pendingAppliedPromotions = new Map<string, PendingAppliedPromotion>();

  constructor(private readonly deps: GroupMemoryControllerDeps) {}

  #now(): string {
    return this.deps.now ? this.deps.now() : new Date().toISOString();
  }

  #promotionDeps(): GroupMemoryPromotionDeps {
    return {
      environment: this.deps.environment,
      getRole: this.deps.getRole,
      saveRole: this.deps.saveRole,
      updateRoleInstructionsIfUnchanged: this.deps.updateRoleInstructionsIfUnchanged,
    };
  }

  #pendingPromotionKey(roomId: string, itemId: string, confirmHash: string): string {
    return `${roomId}:${itemId}:${confirmHash}`;
  }

  #rememberPendingPromotion(key: string, entry: PendingAppliedPromotion): void {
    this.#pendingAppliedPromotions.delete(key);
    this.#pendingAppliedPromotions.set(key, entry);
    while (this.#pendingAppliedPromotions.size > MAX_PENDING_APPLIED_PROMOTIONS) {
      const oldest = this.#pendingAppliedPromotions.keys().next().value;
      if (oldest === undefined) break;
      this.#pendingAppliedPromotions.delete(oldest);
    }
  }

  clearRoomPendingPromotions(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const key of this.#pendingAppliedPromotions.keys()) {
      if (key.startsWith(prefix)) this.#pendingAppliedPromotions.delete(key);
    }
  }

  async #appendReplayRollbackHistoryBestEffort(
    roomId: string,
    version: number,
    intent: GroupMemoryRollbackIntent,
  ): Promise<void> {
    if (!this.deps.store.appendGroupMemoryHistory) return;
    try {
      const summaries = await this.#readHistorySummaries(roomId);
      if (summaries.some((entry) => entry.version === version)) return;
      await this.deps.store.appendGroupMemoryHistory(roomId, {
        version,
        action: "rollback",
        summary: `Rolled back memory to snapshot v${intent.restoredFromVersion}`,
        actorType: "system",
        createdAt: this.#now(),
        snapshot: {
          notes: intent.notes,
          itemsState: structuredClone(intent.itemsState),
        },
      });
    } catch (error) {
      this.deps.diagnose(error);
    }
  }

  async #completePendingRollbackIntentLocked(room: GroupRoom): Promise<GroupRoom> {
    if (
      !this.deps.store.readGroupMemoryRollbackIntent ||
      !this.deps.store.writeGroupMemoryRollbackIntent ||
      !this.deps.store.writeGroupMemoryItems
    ) {
      return room;
    }
    const intent = await this.deps.store.readGroupMemoryRollbackIntent(room.roomId);
    if (!intent) return room;

    // If this intent was already committed (room reached or passed targetVersion), NEVER replay
    // its older payload over newer committed state—only backfill missing history if still at
    // targetVersion, then clean up the stale intent file.
    if (room.memoryVersion >= intent.targetVersion) {
      if (room.memoryVersion === intent.targetVersion) {
        await this.#appendReplayRollbackHistoryBestEffort(
          room.roomId,
          intent.targetVersion,
          intent,
        );
      }
      try {
        await this.deps.store.writeGroupMemoryRollbackIntent(room.roomId, null);
      } catch (error) {
        this.deps.diagnose(error);
      }
      return room;
    }

    // If this rollback was triggered from a corrupt items file, quarantine the corrupt copy
    // before overwriting `.memory-items.json` so crash recovery never loses the original file.
    if (
      intent.quarantineCorruptItems &&
      this.deps.store.readGroupMemoryItems &&
      this.deps.store.quarantineCorruptGroupMemoryItems
    ) {
      try {
        await this.deps.store.readGroupMemoryItems(room.roomId);
      } catch (error) {
        if (
          error instanceof GroupMemoryItemsCorruptError ||
          (typeof error === "object" &&
            error !== null &&
            (error as { code?: unknown }).code === "GROUP_MEMORY_ITEMS_CORRUPT")
        ) {
          await this.deps.store.quarantineCorruptGroupMemoryItems(room.roomId);
        } else {
          throw error;
        }
      }
    }

    await this.deps.store.writeGroupMemory(room.roomId, intent.notes);
    await this.deps.store.writeGroupMemoryItems(room.roomId, intent.itemsState);
    room.memoryVersion = Math.max(room.memoryVersion, intent.targetVersion);
    room.memorySha256 = intent.notesSha256;
    room.memoryItemsSha256 = intent.itemsSha256;
    room.memoryNextSequence = Math.max(
      room.memoryNextSequence ?? 1,
      intent.itemsState.nextSequence,
      maxSequenceInItems(intent.itemsState.items) + 1,
    );
    if (intent.itemsState.lastConsolidatedSeq > 0) {
      room.lastConsolidatedSeq = intent.itemsState.lastConsolidatedSeq;
    } else {
      delete room.lastConsolidatedSeq;
    }
    const saved = await this.deps.saveRoom(room);
    await this.#appendReplayRollbackHistoryBestEffort(saved.roomId, saved.memoryVersion, intent);
    try {
      await this.deps.store.writeGroupMemoryRollbackIntent(saved.roomId, null);
    } catch (error) {
      this.deps.diagnose(error);
    }
    return saved;
  }

  async #reconcileNotesOnlyLocked(room: GroupRoom): Promise<{ room: GroupRoom; content: string }> {
    const recoveredRoom = await this.#completePendingRollbackIntentLocked(room);
    const content = await this.deps.store.readGroupMemory(recoveredRoom.roomId);
    const actualNotesSha256 = sha256Hex(content);
    const notesDiverged =
      (recoveredRoom.memorySha256 !== undefined &&
        recoveredRoom.memorySha256 !== actualNotesSha256) ||
      (recoveredRoom.memorySha256 === undefined && content.length > 0);
    const needsBaselineSha =
      recoveredRoom.memorySha256 === undefined && recoveredRoom.memoryVersion > 0;
    if (!notesDiverged && !needsBaselineSha) return { room: recoveredRoom, content };
    const previousVersion = recoveredRoom.memoryVersion;
    const previousSha256 = recoveredRoom.memorySha256;
    if (notesDiverged) {
      recoveredRoom.memoryVersion = previousVersion + 1;
    }
    recoveredRoom.memorySha256 = actualNotesSha256;
    try {
      const saved = await this.deps.saveRoom(recoveredRoom);
      return { room: saved, content };
    } catch (error) {
      recoveredRoom.memoryVersion = previousVersion;
      if (previousSha256 === undefined) delete recoveredRoom.memorySha256;
      else recoveredRoom.memorySha256 = previousSha256;
      throw error;
    }
  }

  async #readItemsStrict(roomId: string): Promise<GroupMemoryStoreState | null> {
    if (!this.deps.store.readGroupMemoryItems) return null;
    try {
      return await this.deps.store.readGroupMemoryItems(roomId);
    } catch (error) {
      if (
        error instanceof GroupMemoryItemsCorruptError ||
        (typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === "GROUP_MEMORY_ITEMS_CORRUPT")
      ) {
        throw new DelegationControlError(
          "CONFLICT",
          `Structured room memory file is corrupt and will not be overwritten automatically. Repair it on disk, or run "codexhost group memory history ${roomId}" and "codexhost group memory rollback ${roomId} --version <version>" to restore a prior snapshot.`,
        );
      }
      throw error;
    }
  }

  /**
   * Reconciles both notes and structured items strictly; rejects corrupt/unreadable items files
   * instead of treating them as empty and overwriting valid entries on disk.
   */
  async reconcileLocked(room: GroupRoom): Promise<ReconciledGroupMemory> {
    const recoveredRoom = await this.#completePendingRollbackIntentLocked(room);
    const [content, itemsState] = await Promise.all([
      this.deps.store.readGroupMemory(recoveredRoom.roomId),
      this.#readItemsStrict(recoveredRoom.roomId),
    ]);
    return this.#reconcileLoadedPairLocked(recoveredRoom, content, itemsState);
  }

  /**
   * Wake-path reconciliation: if `.memory-items.json` is corrupt or unreadable, logs a diagnostic
   * and degrades to delivering `.memory.md` notes so normal group turns stay unblocked.
   */
  async reconcileForWakeLocked(room: GroupRoom): Promise<ReconciledGroupMemory> {
    const recoveredRoom = await this.#completePendingRollbackIntentLocked(room);
    const content = await this.deps.store.readGroupMemory(recoveredRoom.roomId);
    let itemsState: GroupMemoryStoreState | null = null;
    let itemsReadable = true;
    if (this.deps.store.readGroupMemoryItems) {
      try {
        itemsState = await this.deps.store.readGroupMemoryItems(recoveredRoom.roomId);
      } catch (error) {
        itemsReadable = false;
        this.deps.diagnose(error);
      }
    }
    if (!itemsReadable) {
      const notesOnly = await this.#reconcileLoadedPairLocked(
        recoveredRoom,
        content,
        null,
        /* skipItemsReconcile */ true,
      );
      return {
        room: notesOnly.room,
        content: notesOnly.content,
        itemsState: null,
        itemsDegraded: true,
      };
    }
    return this.#reconcileLoadedPairLocked(recoveredRoom, content, itemsState);
  }

  async #reconcileLoadedPairLocked(
    room: GroupRoom,
    content: string,
    itemsState: GroupMemoryStoreState | null,
    skipItemsReconcile = false,
  ): Promise<ReconciledGroupMemory> {
    const actualNotesSha256 = sha256Hex(content);
    const notesDiverged =
      (room.memorySha256 !== undefined && room.memorySha256 !== actualNotesSha256) ||
      (room.memorySha256 === undefined && content.length > 0);
    const needsNotesBaselineSha = room.memorySha256 === undefined && room.memoryVersion > 0;
    const actualItemsSha256 = skipItemsReconcile ? undefined : itemsStateHash(itemsState);
    const itemsDiverged =
      !skipItemsReconcile &&
      ((room.memoryItemsSha256 !== undefined && room.memoryItemsSha256 !== actualItemsSha256) ||
        (room.memoryItemsSha256 === undefined && itemsState !== null));
    if (!notesDiverged && !itemsDiverged && !needsNotesBaselineSha) {
      return { room, content, itemsState };
    }
    const previousVersion = room.memoryVersion;
    const previousSha256 = room.memorySha256;
    const previousItemsSha256 = room.memoryItemsSha256;
    const previousNextSequence = room.memoryNextSequence;
    const previousConsolidated = room.lastConsolidatedSeq;
    if (notesDiverged || itemsDiverged) {
      room.memoryVersion = previousVersion + 1;
    }
    if (
      notesDiverged ||
      needsNotesBaselineSha ||
      room.memorySha256 !== undefined ||
      itemsDiverged
    ) {
      room.memorySha256 = actualNotesSha256;
    }
    if (!skipItemsReconcile && (itemsDiverged || itemsState !== null)) {
      room.memoryItemsSha256 = actualItemsSha256!;
      if (itemsState !== null) {
        room.memoryNextSequence = Math.max(
          room.memoryNextSequence ?? 1,
          itemsState.nextSequence,
          maxSequenceInItems(itemsState.items) + 1,
        );
        if (itemsState.lastConsolidatedSeq > (room.lastConsolidatedSeq ?? 0)) {
          room.lastConsolidatedSeq = itemsState.lastConsolidatedSeq;
        }
      }
    }
    try {
      const saved = await this.deps.saveRoom(room);
      return { room: saved, content, itemsState };
    } catch (error) {
      room.memoryVersion = previousVersion;
      if (previousSha256 === undefined) delete room.memorySha256;
      else room.memorySha256 = previousSha256;
      if (previousItemsSha256 === undefined) delete room.memoryItemsSha256;
      else room.memoryItemsSha256 = previousItemsSha256;
      if (previousNextSequence === undefined) delete room.memoryNextSequence;
      else room.memoryNextSequence = previousNextSequence;
      if (previousConsolidated === undefined) delete room.lastConsolidatedSeq;
      else room.lastConsolidatedSeq = previousConsolidated;
      throw error;
    }
  }

  async #readHistorySummaries(
    roomId: string,
    limit?: number,
  ): Promise<GroupMemoryHistorySummary[]> {
    if (this.deps.store.readGroupMemoryHistorySummaries) {
      return this.deps.store.readGroupMemoryHistorySummaries(roomId, limit);
    }
    if (this.deps.store.readGroupMemoryHistory) {
      const entries = await this.deps.store.readGroupMemoryHistory(roomId, limit);
      return entries.map(({ snapshot: _snapshot, ...summary }) => summary);
    }
    return [];
  }

  async #readHistorySnapshot(roomId: string, version: number): Promise<GroupMemorySnapshot | null> {
    if (this.deps.store.readGroupMemoryHistorySnapshot) {
      return this.deps.store.readGroupMemoryHistorySnapshot(roomId, version);
    }
    if (this.deps.store.readGroupMemoryHistory) {
      const entries = await this.deps.store.readGroupMemoryHistory(roomId);
      for (let index = entries.length - 1; index >= 0; index--) {
        if (entries[index]!.version === version) return entries[index]!.snapshot;
      }
    }
    return null;
  }

  async #recordHistoryBestEffort(input: {
    roomId: string;
    previousVersion: number;
    previousNotes: string;
    previousItemsState: GroupMemoryStoreState | null;
    nextVersion: number;
    nextNotes: string;
    nextItemsState: GroupMemoryStoreState;
    action: GroupMemoryHistoryAction;
    summary: string;
    actor: GroupMemoryActor;
    itemIds?: string[] | undefined;
  }): Promise<void> {
    if (!this.deps.store.appendGroupMemoryHistory) {
      return;
    }
    const nowIso = this.#now();
    try {
      const existing = await this.#readHistorySummaries(input.roomId, 1);
      if (existing.length === 0) {
        const baselineItems = input.previousItemsState ?? createEmptyGroupMemoryStoreState(nowIso);
        await this.deps.store.appendGroupMemoryHistory(input.roomId, {
          version: input.previousVersion,
          action: "update_notes",
          summary: "Initial memory baseline snapshot",
          actorType: "system",
          createdAt: nowIso,
          snapshot: {
            notes: input.previousNotes,
            itemsState: structuredClone(baselineItems),
          },
        });
      }
      const storedActorName = truncateActorNameForStorage(input.actor.actorName);
      const boundedItemIds =
        input.itemIds && input.itemIds.length > 0 ? input.itemIds.slice(0, 128) : undefined;
      await this.deps.store.appendGroupMemoryHistory(input.roomId, {
        version: input.nextVersion,
        action: input.action,
        summary: input.summary.slice(0, 400),
        actorType: input.actor.actorType,
        ...(input.actor.actorMemberId !== undefined
          ? { actorMemberId: input.actor.actorMemberId }
          : {}),
        ...(storedActorName !== undefined ? { actorName: storedActorName } : {}),
        ...(boundedItemIds ? { itemIds: boundedItemIds } : {}),
        createdAt: nowIso,
        snapshot: {
          notes: input.nextNotes,
          itemsState: structuredClone(input.nextItemsState),
        },
      });
    } catch (error) {
      this.deps.diagnose(error);
    }
  }

  async #commitItemsMutationLocked(input: {
    room: GroupRoom;
    previousNotes: string;
    previousItemsState: GroupMemoryStoreState | null;
    nextItemsState: GroupMemoryStoreState;
    action: GroupMemoryHistoryAction;
    summary: string;
    actor: GroupMemoryActor;
    itemIds?: string[] | undefined;
  }): Promise<{ room: GroupRoom; itemsState: GroupMemoryStoreState }> {
    if (!this.deps.store.writeGroupMemoryItems) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Structured group memory persistence is unavailable on this Host",
      );
    }
    const { room, previousNotes, previousItemsState, nextItemsState } = input;
    const previousVersion = room.memoryVersion;
    const previousNotesSha256 = room.memorySha256;
    const previousItemsSha256 = room.memoryItemsSha256;
    const previousNextSequence = room.memoryNextSequence;
    const previousConsolidated = room.lastConsolidatedSeq;
    const nextVersion = previousVersion + 1;
    const timestamp = this.#now();
    const nextHighWater = Math.max(
      room.memoryNextSequence ?? 1,
      nextItemsState.nextSequence,
      maxSequenceInItems(nextItemsState.items) + 1,
    );
    const stampedState: GroupMemoryStoreState = {
      ...nextItemsState,
      version: nextVersion,
      nextSequence: nextHighWater,
      updatedAt: timestamp,
    };

    await this.deps.store.writeGroupMemoryItems(room.roomId, stampedState);
    room.memoryVersion = nextVersion;
    // Establish the notes SHA-256 baseline (including empty notes) on the first structured item
    // commit so later out-of-band edits to `.memory.md` are always detected during reconciliation.
    if (room.memorySha256 === undefined) {
      room.memorySha256 = sha256Hex(previousNotes);
    }
    room.memoryItemsSha256 = itemsStateHash(stampedState);
    room.memoryNextSequence = nextHighWater;
    if (stampedState.lastConsolidatedSeq > 0 || room.lastConsolidatedSeq !== undefined) {
      room.lastConsolidatedSeq = stampedState.lastConsolidatedSeq;
    }

    let saved: GroupRoom;
    try {
      saved = await this.deps.saveRoom(room);
    } catch (error) {
      room.memoryVersion = previousVersion;
      if (previousNotesSha256 === undefined) delete room.memorySha256;
      else room.memorySha256 = previousNotesSha256;
      if (previousItemsSha256 === undefined) delete room.memoryItemsSha256;
      else room.memoryItemsSha256 = previousItemsSha256;
      if (previousNextSequence === undefined) delete room.memoryNextSequence;
      else room.memoryNextSequence = previousNextSequence;
      if (previousConsolidated === undefined) delete room.lastConsolidatedSeq;
      else room.lastConsolidatedSeq = previousConsolidated;
      try {
        await this.deps.store.writeGroupMemoryItems(room.roomId, previousItemsState);
      } catch (rollbackError) {
        this.deps.diagnose(rollbackError);
      }
      throw error;
    }

    await this.#recordHistoryBestEffort({
      roomId: saved.roomId,
      previousVersion,
      previousNotes,
      previousItemsState,
      nextVersion: saved.memoryVersion,
      nextNotes: previousNotes,
      nextItemsState: stampedState,
      action: input.action,
      summary: input.summary,
      actor: input.actor,
      itemIds: input.itemIds,
    });

    return { room: saved, itemsState: stampedState };
  }

  /** Notes read stays independent of `.memory-items.json` health/I/O errors. */
  async readNotesLocked(room: GroupRoom): Promise<GroupsReadMemoryResult> {
    const { room: reconciled, content } = await this.#reconcileNotesOnlyLocked(room);
    return {
      roomId: reconciled.roomId,
      memoryVersion: reconciled.memoryVersion,
      content,
      updatedAt: reconciled.updatedAt,
    };
  }

  /**
   * Reconciles both notes and readable items before enforcing `expectedVersion`,
   * while degrading cleanly to notes-only when `.memory-items.json` is corrupt or unreadable.
   */
  async updateNotesLocked(
    room: GroupRoom,
    input: Pick<GroupsUpdateMemoryParams, "content" | "expectedVersion">,
    actor: GroupMemoryActor = { actorType: "user" },
  ): Promise<GroupsUpdateMemoryResult> {
    const maxBytes = resolveGroupMemoryMaxBytes(room);
    if (groupUtf8ByteLength(input.content) > maxBytes) {
      throw invalid(`Shared room memory must be at most ${maxBytes} UTF-8 bytes`);
    }
    const {
      room: reconciled,
      content: previousContent,
      itemsState: reconciledItemsState,
      itemsDegraded,
    } = await this.reconcileForWakeLocked(room);
    if (input.expectedVersion !== undefined && reconciled.memoryVersion !== input.expectedVersion) {
      throw new DelegationControlError(
        "CONFLICT",
        `Shared room memory version mismatch: expected ${input.expectedVersion}, actual ${reconciled.memoryVersion}`,
        { expectedVersion: input.expectedVersion, actualVersion: reconciled.memoryVersion },
      );
    }
    const previousVersion = reconciled.memoryVersion;
    const previousSha256 = reconciled.memorySha256;
    const normalized = input.content.trim().length === 0 ? "" : input.content;
    await this.deps.store.writeGroupMemory(reconciled.roomId, normalized);
    reconciled.memoryVersion = previousVersion + 1;
    reconciled.memorySha256 = sha256Hex(normalized);
    let saved: GroupRoom;
    try {
      saved = await this.deps.saveRoom(reconciled);
    } catch (error) {
      reconciled.memoryVersion = previousVersion;
      if (previousSha256 === undefined) delete reconciled.memorySha256;
      else reconciled.memorySha256 = previousSha256;
      try {
        await this.deps.store.writeGroupMemory(reconciled.roomId, previousContent);
      } catch (rollbackError) {
        this.deps.diagnose(rollbackError);
      }
      throw error;
    }

    // Best-effort history recording: skip recording if items state cannot be read safely so a
    // corrupt items file never gets snapshot as empty.
    if (!itemsDegraded) {
      await this.#recordHistoryBestEffort({
        roomId: saved.roomId,
        previousVersion,
        previousNotes: previousContent,
        previousItemsState: reconciledItemsState,
        nextVersion: saved.memoryVersion,
        nextNotes: normalized,
        nextItemsState: reconciledItemsState ?? createEmptyGroupMemoryStoreState(this.#now()),
        action: "update_notes",
        summary:
          normalized.length === 0 ? "Cleared shared room notes" : "Updated shared room notes",
        actor,
      });
    }

    return {
      room: saved,
      memoryVersion: saved.memoryVersion,
      content: normalized,
      updatedAt: saved.updatedAt,
    };
  }

  async listItemsLocked(
    room: GroupRoom,
    params: GroupsMemoryItemsListParams,
  ): Promise<GroupsMemoryItemsListResult> {
    const { room: reconciled, itemsState } = await this.reconcileLocked(room);
    const items = itemsState?.items ?? [];
    const ranked = rankGroupMemoryItems(items, { roomLastSeq: reconciled.lastSeq });
    const filtered = ranked.filter((entry) => {
      if (params.kind !== undefined && entry.item.kind !== params.kind) return false;
      if (params.status !== undefined && entry.item.status !== params.status) return false;
      if (params.promotionCandidatesOnly === true && !entry.promotionCandidate) return false;
      if (
        params.status === undefined &&
        params.includeInactive !== true &&
        (entry.item.status === "superseded" || entry.item.status === "archived")
      ) {
        return false;
      }
      return true;
    });
    const lastConsolidatedSeq = Math.max(
      reconciled.lastConsolidatedSeq ?? 0,
      itemsState?.lastConsolidatedSeq ?? 0,
    );
    return {
      roomId: reconciled.roomId,
      memoryVersion: reconciled.memoryVersion,
      lastConsolidatedSeq,
      unconsolidatedMessages: Math.max(0, reconciled.lastSeq - lastConsolidatedSeq),
      totalCount: items.length,
      items: filtered,
    };
  }

  async getItemLocked(
    room: GroupRoom,
    params: GroupsMemoryItemGetParams,
  ): Promise<GroupsMemoryItemGetResult> {
    const { room: reconciled, itemsState } = await this.reconcileLocked(room);
    const items = itemsState?.items ?? [];
    const item = items.find((entry) => entry.id === params.itemId);
    if (!item) {
      throw invalid(`Memory item not found: ${params.itemId}`);
    }
    const relatedSet = new Set([
      ...(item.relatedIds ?? []),
      ...(item.supersedes ?? []),
      ...(item.supersededBy ? [item.supersededBy] : []),
    ]);
    const relatedItems = items.filter((entry) => relatedSet.has(entry.id));
    return {
      roomId: reconciled.roomId,
      memoryVersion: reconciled.memoryVersion,
      scored: scoreGroupMemoryItem(item, { roomLastSeq: reconciled.lastSeq }),
      relatedItems,
    };
  }

  async addItemLocked(
    room: GroupRoom,
    params: GroupsMemoryItemAddParams,
    actor: GroupMemoryActor,
  ): Promise<GroupsMemoryItemAddResult> {
    const {
      room: reconciled,
      content: previousNotes,
      itemsState: previousItemsState,
    } = await this.reconcileLocked(room);
    const nowIso = this.#now();
    const baseState = previousItemsState
      ? structuredClone(previousItemsState)
      : createEmptyGroupMemoryStoreState(nowIso);
    if (baseState.items.length >= GROUP_MEMORY_MAX_ITEMS) {
      throw invalid(`Room memory reached the ${GROUP_MEMORY_MAX_ITEMS}-item limit`);
    }

    const byId = new Map(baseState.items.map((item) => [item.id, item]));
    const relatedIds = dedupeIds(params.relatedIds, 32);
    for (const relId of relatedIds ?? []) {
      if (!byId.has(relId)) throw invalid(`Related memory item not found: ${relId}`);
    }
    const supersedes = dedupeIds(params.supersedes, 16);
    for (const oldId of supersedes ?? []) {
      const oldItem = byId.get(oldId);
      if (!oldItem) throw invalid(`Superseded memory item not found: ${oldId}`);
      if (oldItem.status === "superseded") {
        throw invalid(
          `Memory item ${oldId} is already superseded by ${oldItem.supersededBy ?? "another item"}`,
        );
      }
    }

    const nextSeq = Math.max(
      baseState.nextSequence,
      reconciled.memoryNextSequence ?? 1,
      maxSequenceInItems(baseState.items) + 1,
    );
    const id = formatGroupMemoryItemId(params.kind, nextSeq);
    baseState.nextSequence = nextSeq + 1;
    const status = params.pin ? "pinned" : actor.actorType === "user" ? "verified" : "candidate";
    const detail = params.detail?.trim() ? params.detail.trim() : undefined;
    const sourceSeqs = dedupeNumbers(params.sourceSeqs);
    const storedAuthorName = truncateActorNameForStorage(actor.actorName);
    const newItem: GroupMemoryItem = {
      id,
      kind: params.kind,
      status,
      summary: params.summary.trim(),
      ...(detail !== undefined ? { detail } : {}),
      tags: normalizeTags(params.tags),
      helpfulCount: 0,
      harmfulCount: 0,
      authorType: actor.actorType === "agent" ? "agent" : "user",
      ...(actor.actorMemberId !== undefined ? { authorMemberId: actor.actorMemberId } : {}),
      ...(storedAuthorName !== undefined ? { authorName: storedAuthorName } : {}),
      ...(sourceSeqs !== undefined ? { sourceSeqs } : {}),
      ...(relatedIds !== undefined ? { relatedIds } : {}),
      ...(supersedes !== undefined ? { supersedes } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    for (const relId of relatedIds ?? []) {
      const target = byId.get(relId)!;
      const merged = dedupeIds([...(target.relatedIds ?? []), id], 32);
      if (merged) target.relatedIds = merged;
      target.updatedAt = nowIso;
    }
    const supersededIds: string[] = [];
    for (const oldId of supersedes ?? []) {
      const target = byId.get(oldId)!;
      target.status = "superseded";
      target.supersededBy = id;
      delete target.flaggedHarmful;
      target.updatedAt = nowIso;
      supersededIds.push(oldId);
    }

    baseState.items.push(newItem);
    const committed = await this.#commitItemsMutationLocked({
      room: reconciled,
      previousNotes,
      previousItemsState,
      nextItemsState: baseState,
      action: "add_item",
      summary: `Added ${id} (${newItem.kind}): ${newItem.summary}`,
      actor,
      itemIds: [id, ...supersededIds],
    });

    return {
      room: committed.room,
      memoryVersion: committed.room.memoryVersion,
      scored: scoreGroupMemoryItem(newItem, { roomLastSeq: committed.room.lastSeq }),
      supersededIds,
    };
  }

  async reinforceItemLocked(
    room: GroupRoom,
    params: GroupsMemoryItemReinforceParams,
    actor: GroupMemoryActor,
  ): Promise<GroupsMemoryItemReinforceResult> {
    const {
      room: reconciled,
      content: previousNotes,
      itemsState: previousItemsState,
    } = await this.reconcileLocked(room);
    if (!previousItemsState) throw invalid(`Memory item not found: ${params.itemId}`);
    const nextState = structuredClone(previousItemsState);
    const item = nextState.items.find((entry) => entry.id === params.itemId);
    if (!item) throw invalid(`Memory item not found: ${params.itemId}`);
    if (item.status === "superseded" || item.status === "archived") {
      throw invalid(`Cannot reinforce ${item.status} memory item ${item.id}`);
    }

    const nowIso = this.#now();
    if (params.signal === "helpful") {
      item.helpfulCount += 1;
      if (item.status === "candidate" && item.helpfulCount >= 2 && item.harmfulCount === 0) {
        item.status = "verified";
      }
      if (item.flaggedHarmful === true && item.helpfulCount >= item.harmfulCount) {
        delete item.flaggedHarmful;
      }
    } else {
      item.harmfulCount += 1;
      if (item.status !== "pinned" && isItemFlaggedHarmful(item)) {
        item.flaggedHarmful = true;
        if (item.status === "verified") {
          item.status = "candidate";
        }
      }
    }
    item.lastReinforcedAt = nowIso;
    if (params.note?.trim()) item.lastReinforceNote = params.note.trim();
    item.updatedAt = nowIso;

    const committed = await this.#commitItemsMutationLocked({
      room: reconciled,
      previousNotes,
      previousItemsState,
      nextItemsState: nextState,
      action: "reinforce_item",
      summary: `Reinforced ${item.id} (${params.signal})${params.note?.trim() ? `: ${params.note.trim()}` : ""}`,
      actor,
      itemIds: [item.id],
    });

    return {
      room: committed.room,
      memoryVersion: committed.room.memoryVersion,
      scored: scoreGroupMemoryItem(item, { roomLastSeq: committed.room.lastSeq }),
    };
  }

  async transitionItemLocked(
    room: GroupRoom,
    params: GroupsMemoryItemTransitionParams,
    actor: GroupMemoryActor,
  ): Promise<GroupsMemoryItemTransitionResult> {
    const {
      room: reconciled,
      content: previousNotes,
      itemsState: previousItemsState,
    } = await this.reconcileLocked(room);
    if (!previousItemsState) throw invalid(`Memory item not found: ${params.itemId}`);
    const nextState = structuredClone(previousItemsState);
    const byId = new Map(nextState.items.map((entry) => [entry.id, entry]));
    const item = byId.get(params.itemId);
    if (!item) throw invalid(`Memory item not found: ${params.itemId}`);

    const nowIso = this.#now();
    const touchedIds = [item.id];
    let historyAction: GroupMemoryHistoryAction;
    let historySummary: string;

    switch (params.action) {
      case "supersede": {
        const replacement = params.supersededById ? byId.get(params.supersededById) : undefined;
        if (!replacement) {
          throw invalid(`Replacement memory item not found: ${params.supersededById}`);
        }
        if (replacement.status === "superseded" || replacement.status === "archived") {
          throw invalid(
            `Replacement memory item ${replacement.id} is ${replacement.status} and cannot supersede ${item.id}`,
          );
        }
        if (wouldCreateSupersedeCycle(byId, item.id, replacement.id)) {
          throw invalid(
            `Cannot supersede ${item.id} with ${replacement.id} because it would create a supersession cycle`,
          );
        }
        item.status = "superseded";
        item.supersededBy = replacement.id;
        delete item.flaggedHarmful;
        const mergedSupersedes = dedupeIds([...(replacement.supersedes ?? []), item.id], 16);
        if (mergedSupersedes) replacement.supersedes = mergedSupersedes;
        replacement.updatedAt = nowIso;
        touchedIds.push(replacement.id);
        historyAction = "supersede_item";
        historySummary = `Superseded ${item.id} by ${replacement.id}`;
        break;
      }
      case "archive": {
        item.status = "archived";
        delete item.flaggedHarmful;
        historyAction = "archive_item";
        historySummary = `Archived ${item.id}`;
        break;
      }
      case "restore": {
        item.status = actor.actorType === "user" ? "verified" : "candidate";
        delete item.supersededBy;
        delete item.flaggedHarmful;
        historyAction = "restore_item";
        historySummary = `Restored ${item.id}`;
        break;
      }
      case "pin": {
        item.status = "pinned";
        delete item.flaggedHarmful;
        historyAction = "pin_item";
        historySummary = `Pinned ${item.id}`;
        break;
      }
      case "unpin": {
        if (item.status === "pinned") {
          item.status = "verified";
        }
        historyAction = "unpin_item";
        historySummary = `Unpinned ${item.id}`;
        break;
      }
      case "update": {
        if (params.summary !== undefined) item.summary = params.summary.trim();
        if (params.detail === null) delete item.detail;
        else if (params.detail !== undefined) {
          const trimmed = params.detail.trim();
          if (trimmed) item.detail = trimmed;
          else delete item.detail;
        }
        if (params.tags !== undefined) item.tags = normalizeTags(params.tags);
        historyAction = "update_item";
        historySummary = `Updated ${item.id}: ${item.summary}`;
        break;
      }
    }
    if (params.note?.trim()) {
      item.lastReinforceNote = params.note.trim();
    }
    item.updatedAt = nowIso;

    const committed = await this.#commitItemsMutationLocked({
      room: reconciled,
      previousNotes,
      previousItemsState,
      nextItemsState: nextState,
      action: historyAction,
      summary: params.note?.trim() ? `${historySummary} (${params.note.trim()})` : historySummary,
      actor,
      itemIds: touchedIds,
    });

    return {
      room: committed.room,
      memoryVersion: committed.room.memoryVersion,
      scored: scoreGroupMemoryItem(item, { roomLastSeq: committed.room.lastSeq }),
    };
  }

  async consolidateLocked(
    room: GroupRoom,
    params: GroupsMemoryConsolidateParams,
    actor: GroupMemoryActor,
  ): Promise<GroupsMemoryConsolidateResult> {
    const {
      room: reconciled,
      content: previousNotes,
      itemsState: previousItemsState,
    } = await this.reconcileLocked(room);
    const nowIso = this.#now();
    const nextState = previousItemsState
      ? structuredClone(previousItemsState)
      : createEmptyGroupMemoryStoreState(nowIso);
    const targetSeq =
      params.throughSeq !== undefined
        ? Math.min(params.throughSeq, reconciled.lastSeq)
        : reconciled.lastSeq;
    const nextConsolidatedSeq = Math.max(
      reconciled.lastConsolidatedSeq ?? 0,
      nextState.lastConsolidatedSeq,
      targetSeq,
    );

    const archivedIds: string[] = [];
    for (const id of dedupeIds(params.archiveIds, 100) ?? []) {
      const target = nextState.items.find((entry) => entry.id === id);
      if (!target) throw invalid(`Memory item not found: ${id}`);
      if (target.status !== "archived") {
        target.status = "archived";
        delete target.flaggedHarmful;
        target.updatedAt = nowIso;
        archivedIds.push(id);
      }
    }
    nextState.lastConsolidatedSeq = nextConsolidatedSeq;
    nextState.lastConsolidatedAt = nowIso;

    const committed = await this.#commitItemsMutationLocked({
      room: reconciled,
      previousNotes,
      previousItemsState,
      nextItemsState: nextState,
      action: "consolidate",
      summary:
        `Consolidated memory through seq ${nextConsolidatedSeq}` +
        `${archivedIds.length > 0 ? ` (archived ${archivedIds.length})` : ""}` +
        `${params.note?.trim() ? `: ${params.note.trim()}` : ""}`,
      actor,
      itemIds: archivedIds.length > 0 ? archivedIds : undefined,
    });

    const ranked = rankGroupMemoryItems(committed.itemsState.items, {
      roomLastSeq: committed.room.lastSeq,
    });
    const promotionCandidateIds = ranked
      .filter((entry) => entry.effectiveActive && entry.promotionCandidate)
      .map((entry) => entry.item.id);

    return {
      room: committed.room,
      memoryVersion: committed.room.memoryVersion,
      lastConsolidatedSeq: nextConsolidatedSeq,
      archivedIds,
      promotionCandidateIds,
    };
  }

  async readHistoryLocked(
    room: GroupRoom,
    params: GroupsMemoryHistoryParams,
  ): Promise<GroupsMemoryHistoryResult> {
    const { room: reconciled } = await this.#reconcileNotesOnlyLocked(room);
    const entries = await this.#readHistorySummaries(reconciled.roomId, params.limit);
    return {
      roomId: reconciled.roomId,
      memoryVersion: reconciled.memoryVersion,
      entries,
    };
  }

  async rollbackLocked(
    room: GroupRoom,
    params: GroupsMemoryRollbackParams,
    actor: GroupMemoryActor,
  ): Promise<GroupsMemoryRollbackResult> {
    if (
      (!this.deps.store.readGroupMemoryHistorySummaries &&
        !this.deps.store.readGroupMemoryHistory) ||
      !this.deps.store.writeGroupMemoryItems
    ) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Group memory history rollback is unavailable on this Host",
      );
    }

    // Reconcile notes first; tolerate a corrupt items file during rollback so rollback can
    // quarantine the corrupt file and restore a clean snapshot.
    const { room: notesReconciled, content: previousNotes } =
      await this.#reconcileNotesOnlyLocked(room);
    let previousItemsState: GroupMemoryStoreState | null = null;
    let itemsCorrupt = false;
    if (this.deps.store.readGroupMemoryItems) {
      try {
        previousItemsState = await this.deps.store.readGroupMemoryItems(notesReconciled.roomId);
      } catch (error) {
        if (
          error instanceof GroupMemoryItemsCorruptError ||
          (typeof error === "object" &&
            error !== null &&
            (error as { code?: unknown }).code === "GROUP_MEMORY_ITEMS_CORRUPT")
        ) {
          itemsCorrupt = true;
        } else {
          throw error;
        }
      }
    }
    const reconciled = itemsCorrupt
      ? notesReconciled
      : (await this.#reconcileLoadedPairLocked(notesReconciled, previousNotes, previousItemsState))
          .room;

    const summaries = await this.#readHistorySummaries(reconciled.roomId);
    if (summaries.length === 0) {
      throw invalid("No memory history snapshots available for rollback");
    }

    let targetSummary: GroupMemoryHistorySummary | undefined;
    if (params.targetVersion !== undefined) {
      for (let index = summaries.length - 1; index >= 0; index--) {
        if (summaries[index]!.version === params.targetVersion) {
          targetSummary = summaries[index]!;
          break;
        }
      }
      if (!targetSummary) {
        throw invalid(`Memory snapshot for version ${params.targetVersion} was not found`);
      }
    } else {
      const steps = params.steps ?? 1;
      const prior = summaries.filter((entry) => entry.version < reconciled.memoryVersion);
      const targetIndex = prior.length - steps;
      if (targetIndex < 0) {
        throw invalid(
          `Cannot roll back ${steps} step(s); only ${prior.length} prior snapshot(s) exist before v${reconciled.memoryVersion}`,
        );
      }
      targetSummary = prior[targetIndex]!;
    }

    const targetSnapshot = await this.#readHistorySnapshot(
      reconciled.roomId,
      targetSummary.version,
    );
    if (!targetSnapshot) {
      throw invalid(`Snapshot payload for version ${targetSummary.version} is unavailable`);
    }

    const restoredNotes = targetSnapshot.notes;
    const maxBytes = resolveGroupMemoryMaxBytes(reconciled);
    if (groupUtf8ByteLength(restoredNotes) > maxBytes) {
      throw invalid(
        `Snapshot v${targetSummary.version} notes exceed the current room memory limit (${maxBytes} bytes)`,
      );
    }

    // Preserve the high-water mark for item ID sequences independently of corrupt files or
    // best-effort history summaries by consulting persisted room metadata, summary itemIds,
    // and readable snapshot nextSequence values.
    let highWaterNextSequence = Math.max(
      reconciled.memoryNextSequence ?? 1,
      targetSnapshot.itemsState.nextSequence,
      previousItemsState?.nextSequence ?? 1,
      maxSequenceInItems(targetSnapshot.itemsState.items) + 1,
      ...(previousItemsState ? [maxSequenceInItems(previousItemsState.items) + 1] : []),
    );
    for (const summary of summaries) {
      for (const id of summary.itemIds ?? []) {
        const match = /-([0-9]+)$/u.exec(id);
        if (!match?.[1]) continue;
        const num = Number(match[1]);
        if (Number.isSafeInteger(num) && num + 1 > highWaterNextSequence) {
          highWaterNextSequence = num + 1;
        }
      }
      const snap =
        summary.version === targetSummary.version
          ? targetSnapshot
          : await this.#readHistorySnapshot(reconciled.roomId, summary.version).catch(() => null);
      if (snap) {
        const snapHigh = Math.max(
          snap.itemsState.nextSequence,
          maxSequenceInItems(snap.itemsState.items) + 1,
        );
        if (snapHigh > highWaterNextSequence) {
          highWaterNextSequence = snapHigh;
        }
      }
    }

    const nowIso = this.#now();
    const previousVersion = reconciled.memoryVersion;
    const previousSha256 = reconciled.memorySha256;
    const previousItemsSha256 = reconciled.memoryItemsSha256;
    const previousNextSequence = reconciled.memoryNextSequence;
    const previousConsolidated = reconciled.lastConsolidatedSeq;
    const nextVersion = previousVersion + 1;
    const restoredItems: GroupMemoryStoreState = {
      ...structuredClone(targetSnapshot.itemsState),
      version: nextVersion,
      nextSequence: highWaterNextSequence,
      updatedAt: nowIso,
    };
    const nextNotesSha256 = sha256Hex(restoredNotes);
    const nextItemsSha256 = itemsStateHash(restoredItems);

    const hasRollbackIntentSupport = Boolean(
      this.deps.store.readGroupMemoryRollbackIntent &&
      this.deps.store.writeGroupMemoryRollbackIntent,
    );

    // Persist rollback intent BEFORE quarantining or touching either file so a crash at any step
    // (including right after quarantine) replays cleanly while still preserving the corrupt file.
    const rollbackIntent: GroupMemoryRollbackIntent = {
      restoredFromVersion: targetSummary.version,
      targetVersion: nextVersion,
      notes: restoredNotes,
      itemsState: restoredItems,
      notesSha256: nextNotesSha256,
      itemsSha256: nextItemsSha256,
      ...(itemsCorrupt ? { quarantineCorruptItems: true } : {}),
      createdAt: nowIso,
    };
    if (hasRollbackIntentSupport) {
      await this.deps.store.writeGroupMemoryRollbackIntent!(reconciled.roomId, rollbackIntent);
    }

    let saved: GroupRoom;
    try {
      if (itemsCorrupt && this.deps.store.quarantineCorruptGroupMemoryItems) {
        await this.deps.store.quarantineCorruptGroupMemoryItems(reconciled.roomId);
      }
      await this.deps.store.writeGroupMemory(reconciled.roomId, restoredNotes);
      await this.deps.store.writeGroupMemoryItems(reconciled.roomId, restoredItems);
      reconciled.memoryVersion = nextVersion;
      reconciled.memorySha256 = nextNotesSha256;
      reconciled.memoryItemsSha256 = nextItemsSha256;
      reconciled.memoryNextSequence = highWaterNextSequence;
      if (restoredItems.lastConsolidatedSeq > 0) {
        reconciled.lastConsolidatedSeq = restoredItems.lastConsolidatedSeq;
      } else {
        delete reconciled.lastConsolidatedSeq;
      }
      // `saveRoom` is the commit point: failures before it may compensate, while post-commit
      // intent cleanup failures must never overwrite the newly committed snapshot with old data.
      saved = await this.deps.saveRoom(reconciled);
    } catch (error) {
      reconciled.memoryVersion = previousVersion;
      if (previousSha256 === undefined) delete reconciled.memorySha256;
      else reconciled.memorySha256 = previousSha256;
      if (previousItemsSha256 === undefined) delete reconciled.memoryItemsSha256;
      else reconciled.memoryItemsSha256 = previousItemsSha256;
      if (previousNextSequence === undefined) delete reconciled.memoryNextSequence;
      else reconciled.memoryNextSequence = previousNextSequence;
      if (previousConsolidated === undefined) delete reconciled.lastConsolidatedSeq;
      else reconciled.lastConsolidatedSeq = previousConsolidated;
      // When rollback intent persistence is enabled, the persisted intent is an authoritative
      // roll-forward WAL: never undo-write old files while leaving an unremovable intent behind
      // (which would silently flip back to the rollback on restart). Instead, report the pending
      // outcome explicitly so the caller knows the next memory access will finish v<nextVersion>.
      if (hasRollbackIntentSupport) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new DelegationControlError(
          "INTERNAL_ERROR",
          `Rollback intent for v${nextVersion} was recorded, but committing it failed (${detail}). The rollback remains pending and will finish automatically on the next memory operation.`,
          {
            rollbackPending: true,
            targetVersion: nextVersion,
            restoredFromVersion: targetSummary.version,
          },
        );
      }
      if (!itemsCorrupt) {
        await this.deps.store.writeGroupMemory(reconciled.roomId, previousNotes).catch((err) => {
          this.deps.diagnose(err);
        });
        await this.deps.store
          .writeGroupMemoryItems(reconciled.roomId, previousItemsState)
          .catch((err) => {
            this.deps.diagnose(err);
          });
      }
      throw error;
    }

    if (hasRollbackIntentSupport) {
      try {
        await this.deps.store.writeGroupMemoryRollbackIntent!(saved.roomId, null);
      } catch (error) {
        this.deps.diagnose(error);
      }
    }

    await this.#recordHistoryBestEffort({
      roomId: saved.roomId,
      previousVersion,
      previousNotes,
      previousItemsState,
      nextVersion: saved.memoryVersion,
      nextNotes: restoredNotes,
      nextItemsState: restoredItems,
      action: "rollback",
      summary: `Rolled back memory to snapshot v${targetSummary.version}`,
      actor,
    });

    const activeItemCount = rankGroupMemoryItems(restoredItems.items, {
      roomLastSeq: saved.lastSeq,
    }).filter((entry) => entry.effectiveActive).length;

    return {
      room: saved,
      memoryVersion: saved.memoryVersion,
      restoredFromVersion: targetSummary.version,
      activeItemCount,
    };
  }

  async planPromotionLocked(
    room: GroupRoom,
    params: GroupsMemoryPromotePlanParams,
    options?: ComputePromotionPlanOptions,
  ): Promise<GroupsMemoryPromotePlanResult> {
    const { room: reconciled, itemsState } = await this.reconcileLocked(room);
    const item = itemsState?.items.find((entry) => entry.id === params.itemId);
    if (!item) throw invalid(`Memory item not found: ${params.itemId}`);
    const plan = await computeGroupMemoryPromotionPlan(
      reconciled,
      item,
      params,
      this.#promotionDeps(),
      options,
    );
    return {
      roomId: reconciled.roomId,
      itemId: item.id,
      target: plan.target,
      targetRef: plan.targetRef,
      targetPath: plan.targetPath,
      exists: plan.exists,
      alreadyPromoted: plan.alreadyPromoted,
      planHash: plan.planHash,
      diff: plan.diff,
      appendedBlock: plan.appendedBlock,
    };
  }

  async applyPromotionLocked(
    room: GroupRoom,
    params: GroupsMemoryPromoteApplyParams,
    actor: GroupMemoryActor,
  ): Promise<GroupsMemoryPromoteApplyResult> {
    const {
      room: reconciled,
      content: previousNotes,
      itemsState: previousItemsState,
    } = await this.reconcileLocked(room);
    if (!previousItemsState) throw invalid(`Memory item not found: ${params.itemId}`);
    const nextState = structuredClone(previousItemsState);
    const item = nextState.items.find((entry) => entry.id === params.itemId);
    if (!item) throw invalid(`Memory item not found: ${params.itemId}`);

    const pendingKey = this.#pendingPromotionKey(reconciled.roomId, item.id, params.confirmHash);
    const paramsSig = promotionParamsSignature(params);
    const currentItemContentSha256 = promotionItemFingerprint(item);
    const pending = this.#pendingAppliedPromotions.get(pendingKey);
    const promoDeps = this.#promotionDeps();

    let appliedTarget: {
      readonly target: GroupMemoryPromotionTarget;
      readonly targetRef: string;
      readonly targetPath: string;
      readonly planHash: string;
    };

    const runFreshApply = async () =>
      applyGroupMemoryPromotion({
        room: reconciled,
        item,
        params,
        confirmHash: params.confirmHash,
        deps: promoDeps,
        beforeWrite: async (computed) => {
          this.#rememberPendingPromotion(pendingKey, {
            target: computed.target,
            paramsSignature: paramsSig,
            itemContentSha256: currentItemContentSha256,
            targetRef: computed.targetRef,
            targetPath: computed.targetPath,
            ...(params.roleSlug !== undefined ? { roleSlug: params.roleSlug } : {}),
            planHash: computed.planHash,
            nextContentSha256: computed.nextContentSha256,
          });
        },
      });

    // Recover cleanly if a previous attempt wrote the external target but failed before persisting
    // the room's promotion provenance record, ONLY while both the item content and external target
    // still match what was originally written.
    if (
      pending &&
      pending.target === params.target &&
      pending.paramsSignature === paramsSig &&
      pending.itemContentSha256 === currentItemContentSha256
    ) {
      const liveSha = await readPromotionTargetContentSha256(
        pending.target,
        pending.targetPath,
        pending.roleSlug,
        promoDeps,
      );
      if (liveSha === pending.nextContentSha256) {
        appliedTarget = {
          target: pending.target,
          targetRef: pending.targetRef,
          targetPath: pending.targetPath,
          planHash: pending.planHash,
        };
      } else {
        this.#pendingAppliedPromotions.delete(pendingKey);
        appliedTarget = await runFreshApply();
      }
    } else {
      if (pending) this.#pendingAppliedPromotions.delete(pendingKey);
      appliedTarget = await runFreshApply();
    }

    const nowIso = this.#now();
    const record = {
      target: appliedTarget.target,
      ref: appliedTarget.targetRef,
      at: nowIso,
      planHash: appliedTarget.planHash,
    };
    const existingPromotions = item.promotedTo ?? [];
    item.promotedTo = [...existingPromotions, record].slice(-32);
    if (item.status === "candidate") {
      item.status = "verified";
    }
    item.updatedAt = nowIso;

    const committed = await this.#commitItemsMutationLocked({
      room: reconciled,
      previousNotes,
      previousItemsState,
      nextItemsState: nextState,
      action: "promote_apply",
      summary: `Promoted ${item.id} to ${appliedTarget.target} (${appliedTarget.targetRef})`,
      actor,
      itemIds: [item.id],
    });
    this.#pendingAppliedPromotions.delete(pendingKey);

    return {
      room: committed.room,
      memoryVersion: committed.room.memoryVersion,
      itemId: item.id,
      target: appliedTarget.target,
      targetRef: appliedTarget.targetRef,
      targetPath: appliedTarget.targetPath,
      planHash: appliedTarget.planHash,
      applied: true,
      item,
    };
  }
}
