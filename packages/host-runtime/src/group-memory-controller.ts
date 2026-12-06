import { createHash } from "node:crypto";
import {
  GROUP_MEMORY_MAX_ITEMS,
  groupMemoryStoreStateSchema,
  groupUtf8ByteLength,
  resolveGroupMemoryMaxBytes,
  type AgentRole,
  type GroupMember,
  type GroupMemoryHistoryAction,
  type GroupMemoryHistoryEntry,
  type GroupMemoryItem,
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
  applyGroupMemoryPromotionPlan,
  computeGroupMemoryPromotionPlan,
  type GroupMemoryPromotionDeps,
} from "./group-memory-promotion.js";

export interface GroupMemoryActor {
  readonly actorType: "user" | "agent" | "system";
  readonly actorMemberId?: string | undefined;
  readonly actorName?: string | undefined;
}

export interface GroupMemoryPersistence {
  readGroupMemory(roomId: string): Promise<string>;
  writeGroupMemory(roomId: string, content: string): Promise<string>;
  readGroupMemoryItems?(roomId: string): Promise<GroupMemoryStoreState | null>;
  writeGroupMemoryItems?(
    roomId: string,
    state: GroupMemoryStoreState | null,
  ): Promise<GroupMemoryStoreState | null>;
  readGroupMemoryHistory?(roomId: string, limit?: number): Promise<GroupMemoryHistoryEntry[]>;
  appendGroupMemoryHistory?(
    roomId: string,
    entry: GroupMemoryHistoryEntry,
  ): Promise<GroupMemoryHistoryEntry>;
}

export interface GroupMemoryControllerDeps {
  readonly store: GroupMemoryPersistence;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly getRole?: ((slug: string) => Promise<AgentRole | null>) | undefined;
  readonly saveRole?: ((input: SaveAgentRoleInput) => Promise<AgentRole>) | undefined;
  readonly saveRoom: (room: GroupRoom) => Promise<GroupRoom>;
  readonly diagnose: (error: unknown) => void;
  readonly now?: (() => string) | undefined;
}

export interface ReconciledGroupMemory {
  readonly room: GroupRoom;
  readonly content: string;
  readonly itemsState: GroupMemoryStoreState | null;
}

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);
const itemsStateHash = (state: GroupMemoryStoreState | null): string =>
  state === null
    ? sha256Hex("")
    : sha256Hex(JSON.stringify(groupMemoryStoreStateSchema.parse(state)));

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

export function memberActor(member: GroupMember | undefined): GroupMemoryActor {
  if (!member) return { actorType: "user" };
  return {
    actorType: "agent",
    actorMemberId: member.memberId,
    actorName: member.displayName,
  };
}

/**
 * Owns reinforced room memory items, versioned rollback history, consolidation state,
 * and two-step human-confirmed promotion into project docs, skills, or roles.
 * All methods assume the caller holds the per-room lock in GroupRoomHost.
 */
export class GroupMemoryController {
  constructor(private readonly deps: GroupMemoryControllerDeps) {}

  #now(): string {
    return this.deps.now ? this.deps.now() : new Date().toISOString();
  }

  #promotionDeps(): GroupMemoryPromotionDeps {
    return {
      environment: this.deps.environment,
      getRole: this.deps.getRole,
      saveRole: this.deps.saveRole,
    };
  }

  async reconcileLocked(room: GroupRoom): Promise<ReconciledGroupMemory> {
    const [content, itemsState] = await Promise.all([
      this.deps.store.readGroupMemory(room.roomId),
      this.deps.store.readGroupMemoryItems
        ? this.deps.store.readGroupMemoryItems(room.roomId)
        : Promise.resolve(null),
    ]);
    const actualNotesSha256 = sha256Hex(content);
    const notesDiverged =
      (room.memorySha256 !== undefined && room.memorySha256 !== actualNotesSha256) ||
      (room.memorySha256 === undefined && room.memoryVersion === 0 && content.length > 0);
    const actualItemsSha256 = itemsStateHash(itemsState);
    const itemsDiverged =
      (room.memoryItemsSha256 !== undefined && room.memoryItemsSha256 !== actualItemsSha256) ||
      (room.memoryItemsSha256 === undefined && itemsState !== null);
    if (!notesDiverged && !itemsDiverged) {
      return { room, content, itemsState };
    }
    const previousVersion = room.memoryVersion;
    const previousSha256 = room.memorySha256;
    const previousItemsSha256 = room.memoryItemsSha256;
    const previousConsolidated = room.lastConsolidatedSeq;
    room.memoryVersion = previousVersion + 1;
    if (notesDiverged || room.memorySha256 !== undefined) {
      room.memorySha256 = actualNotesSha256;
    }
    if (itemsDiverged || itemsState !== null) {
      room.memoryItemsSha256 = actualItemsSha256;
      if (itemsState !== null && itemsState.lastConsolidatedSeq > (room.lastConsolidatedSeq ?? 0)) {
        room.lastConsolidatedSeq = itemsState.lastConsolidatedSeq;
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
      if (previousConsolidated === undefined) delete room.lastConsolidatedSeq;
      else room.lastConsolidatedSeq = previousConsolidated;
      throw error;
    }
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
    if (!this.deps.store.appendGroupMemoryHistory || !this.deps.store.readGroupMemoryHistory) {
      return;
    }
    const nowIso = this.#now();
    try {
      const existing = await this.deps.store.readGroupMemoryHistory(input.roomId, 1);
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
      await this.deps.store.appendGroupMemoryHistory(input.roomId, {
        version: input.nextVersion,
        action: input.action,
        summary: input.summary.slice(0, 400),
        actorType: input.actor.actorType,
        ...(input.actor.actorMemberId !== undefined
          ? { actorMemberId: input.actor.actorMemberId }
          : {}),
        ...(input.actor.actorName !== undefined ? { actorName: input.actor.actorName } : {}),
        ...(input.itemIds && input.itemIds.length > 0 ? { itemIds: input.itemIds } : {}),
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
    const previousItemsSha256 = room.memoryItemsSha256;
    const previousConsolidated = room.lastConsolidatedSeq;
    const nextVersion = previousVersion + 1;
    const timestamp = this.#now();
    const stampedState: GroupMemoryStoreState = {
      ...nextItemsState,
      version: nextVersion,
      updatedAt: timestamp,
    };

    await this.deps.store.writeGroupMemoryItems(room.roomId, stampedState);
    room.memoryVersion = nextVersion;
    room.memoryItemsSha256 = itemsStateHash(stampedState);
    if (stampedState.lastConsolidatedSeq > 0 || room.lastConsolidatedSeq !== undefined) {
      room.lastConsolidatedSeq = stampedState.lastConsolidatedSeq;
    }

    let saved: GroupRoom;
    try {
      saved = await this.deps.saveRoom(room);
    } catch (error) {
      room.memoryVersion = previousVersion;
      if (previousItemsSha256 === undefined) delete room.memoryItemsSha256;
      else room.memoryItemsSha256 = previousItemsSha256;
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

  async readNotesLocked(room: GroupRoom): Promise<GroupsReadMemoryResult> {
    const { room: reconciled, content } = await this.reconcileLocked(room);
    return {
      roomId: reconciled.roomId,
      memoryVersion: reconciled.memoryVersion,
      content,
      updatedAt: reconciled.updatedAt,
    };
  }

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
      itemsState: previousItemsState,
    } = await this.reconcileLocked(room);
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

    await this.#recordHistoryBestEffort({
      roomId: saved.roomId,
      previousVersion,
      previousNotes: previousContent,
      previousItemsState,
      nextVersion: saved.memoryVersion,
      nextNotes: normalized,
      nextItemsState: previousItemsState ?? createEmptyGroupMemoryStoreState(this.#now()),
      action: "update_notes",
      summary: normalized.length === 0 ? "Cleared shared room notes" : "Updated shared room notes",
      actor,
    });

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
      if (!byId.has(oldId)) throw invalid(`Superseded memory item not found: ${oldId}`);
    }

    const id = formatGroupMemoryItemId(params.kind, baseState.nextSequence);
    baseState.nextSequence += 1;
    const status = params.pin ? "pinned" : actor.actorType === "user" ? "verified" : "candidate";
    const detail = params.detail?.trim() ? params.detail.trim() : undefined;
    const sourceSeqs = dedupeNumbers(params.sourceSeqs);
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
      ...(actor.actorName !== undefined ? { authorName: actor.actorName } : {}),
      ...(sourceSeqs !== undefined ? { sourceSeqs } : {}),
      ...(relatedIds !== undefined ? { relatedIds } : {}),
      ...(supersedes !== undefined ? { supersedes } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Maintain bidirectional links for related recurring issues and supersession chains.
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
    const item = nextState.items.find((entry) => entry.id === params.itemId);
    if (!item) throw invalid(`Memory item not found: ${params.itemId}`);

    const nowIso = this.#now();
    const touchedIds = [item.id];
    let historyAction: GroupMemoryHistoryAction;
    let historySummary: string;

    switch (params.action) {
      case "supersede": {
        const replacement = nextState.items.find((entry) => entry.id === params.supersededById);
        if (!replacement) {
          throw invalid(`Replacement memory item not found: ${params.supersededById}`);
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
    const { room: reconciled } = await this.reconcileLocked(room);
    const raw = this.deps.store.readGroupMemoryHistory
      ? await this.deps.store.readGroupMemoryHistory(reconciled.roomId, params.limit)
      : [];
    const entries = raw.map(({ snapshot: _snapshot, ...summary }) => summary);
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
    if (!this.deps.store.readGroupMemoryHistory || !this.deps.store.writeGroupMemoryItems) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Group memory history rollback is unavailable on this Host",
      );
    }
    const {
      room: reconciled,
      content: previousNotes,
      itemsState: previousItemsState,
    } = await this.reconcileLocked(room);
    const history = await this.deps.store.readGroupMemoryHistory(reconciled.roomId);
    if (history.length === 0) {
      throw invalid("No memory history snapshots available for rollback");
    }

    let targetEntry: GroupMemoryHistoryEntry | undefined;
    if (params.targetVersion !== undefined) {
      for (let index = history.length - 1; index >= 0; index--) {
        if (history[index]!.version === params.targetVersion) {
          targetEntry = history[index]!;
          break;
        }
      }
      if (!targetEntry) {
        throw invalid(`Memory snapshot for version ${params.targetVersion} was not found`);
      }
    } else {
      const steps = params.steps ?? 1;
      const targetIndex = history.length - 1 - steps;
      if (targetIndex < 0) {
        throw invalid(
          `Cannot roll back ${steps} step(s); only ${Math.max(0, history.length - 1)} prior snapshot(s) exist`,
        );
      }
      targetEntry = history[targetIndex]!;
    }

    const restoredNotes = targetEntry.snapshot.notes;
    const maxBytes = resolveGroupMemoryMaxBytes(reconciled);
    if (groupUtf8ByteLength(restoredNotes) > maxBytes) {
      throw invalid(
        `Snapshot v${targetEntry.version} notes exceed the current room memory limit (${maxBytes} bytes)`,
      );
    }
    const nowIso = this.#now();
    const previousVersion = reconciled.memoryVersion;
    const previousSha256 = reconciled.memorySha256;
    const previousItemsSha256 = reconciled.memoryItemsSha256;
    const previousConsolidated = reconciled.lastConsolidatedSeq;
    const nextVersion = previousVersion + 1;
    const restoredItems: GroupMemoryStoreState = {
      ...structuredClone(targetEntry.snapshot.itemsState),
      version: nextVersion,
      updatedAt: nowIso,
    };

    await this.deps.store.writeGroupMemory(reconciled.roomId, restoredNotes);
    try {
      await this.deps.store.writeGroupMemoryItems(reconciled.roomId, restoredItems);
    } catch (error) {
      await this.deps.store.writeGroupMemory(reconciled.roomId, previousNotes).catch((err) => {
        this.deps.diagnose(err);
      });
      throw error;
    }

    reconciled.memoryVersion = nextVersion;
    reconciled.memorySha256 = sha256Hex(restoredNotes);
    reconciled.memoryItemsSha256 = itemsStateHash(restoredItems);
    if (restoredItems.lastConsolidatedSeq > 0) {
      reconciled.lastConsolidatedSeq = restoredItems.lastConsolidatedSeq;
    } else {
      delete reconciled.lastConsolidatedSeq;
    }

    let saved: GroupRoom;
    try {
      saved = await this.deps.saveRoom(reconciled);
    } catch (error) {
      reconciled.memoryVersion = previousVersion;
      if (previousSha256 === undefined) delete reconciled.memorySha256;
      else reconciled.memorySha256 = previousSha256;
      if (previousItemsSha256 === undefined) delete reconciled.memoryItemsSha256;
      else reconciled.memoryItemsSha256 = previousItemsSha256;
      if (previousConsolidated === undefined) delete reconciled.lastConsolidatedSeq;
      else reconciled.lastConsolidatedSeq = previousConsolidated;
      await this.deps.store.writeGroupMemory(reconciled.roomId, previousNotes).catch((err) => {
        this.deps.diagnose(err);
      });
      await this.deps.store
        .writeGroupMemoryItems(reconciled.roomId, previousItemsState)
        .catch((err) => {
          this.deps.diagnose(err);
        });
      throw error;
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
      summary: `Rolled back memory to snapshot v${targetEntry.version}`,
      actor,
    });

    const activeItemCount = rankGroupMemoryItems(restoredItems.items, {
      roomLastSeq: saved.lastSeq,
    }).filter((entry) => entry.effectiveActive).length;

    return {
      room: saved,
      memoryVersion: saved.memoryVersion,
      restoredFromVersion: targetEntry.version,
      activeItemCount,
    };
  }

  async planPromotionLocked(
    room: GroupRoom,
    params: GroupsMemoryPromotePlanParams,
  ): Promise<GroupsMemoryPromotePlanResult> {
    const { room: reconciled, itemsState } = await this.reconcileLocked(room);
    const item = itemsState?.items.find((entry) => entry.id === params.itemId);
    if (!item) throw invalid(`Memory item not found: ${params.itemId}`);
    const plan = await computeGroupMemoryPromotionPlan(
      reconciled,
      item,
      params,
      this.#promotionDeps(),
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

    const plan = await computeGroupMemoryPromotionPlan(
      reconciled,
      item,
      params,
      this.#promotionDeps(),
    );
    await applyGroupMemoryPromotionPlan(plan, params.confirmHash, this.#promotionDeps());

    const nowIso = this.#now();
    const record = {
      target: plan.target,
      ref: plan.targetRef,
      at: nowIso,
      planHash: plan.planHash,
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
      summary: `Promoted ${item.id} to ${plan.target} (${plan.targetRef})`,
      actor,
      itemIds: [item.id],
    });

    return {
      room: committed.room,
      memoryVersion: committed.room.memoryVersion,
      itemId: item.id,
      target: plan.target,
      targetRef: plan.targetRef,
      targetPath: plan.targetPath,
      planHash: plan.planHash,
      applied: true,
      item,
    };
  }
}
