import { AsyncLocalStorage } from "node:async_hooks";
import type { JsonObject } from "@codexhost/protocol-core";
import type { ClientThreadPinReorder } from "@codexhost/shared-contracts";
import type { StoredSectionPlacementV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import {
  bumpSectionMutationEpoch,
  findOfficialSection,
  getSectionMutationEpoch,
  mergeSectionOrder,
  moveThreadSection,
  officialSectionRows,
  type SectionMoveOutcome,
  ThreadSectionError,
} from "./external-thread-sections.js";

/** Reserved built-in section in the native app-server protocol, verified by threadSection/list. */
export const PINNED_THREAD_SECTION_ID = "01984de2-8f74-7c91-a3b2-5c5e937cf318";
const DEFAULT_OFFICIAL_PINS_CACHE_TTL_MS = 10_000;
const cachedPinReadContext = new AsyncLocalStorage<boolean>();

/**
 * Allow high-frequency internal callers (such as ThreadTree snapshots) to reuse cached
 * official pin order within the TTL while explicit canonical `pins/list` reads stay fresh.
 */
export function runInCachedPinRead<T>(operation: () => Promise<T>): Promise<T> {
  return cachedPinReadContext.run(true, operation);
}

type OfficialRequest = (method: string, params: JsonObject) => Promise<JsonObject>;

function pinError(response: JsonObject): string {
  return String((response.error as JsonObject).message ?? "Native pin change failed");
}

/** Workspace metadata projects membership from the same canonical placements without starting Codex. */
export function externalPinIds(
  records: readonly StoredThreadSummaryV1[],
  placements: readonly StoredSectionPlacementV1[],
): string[] {
  const visible = new Set(
    records.filter((record) => !record.archived).map((record) => String(record.hostThreadId)),
  );
  return mergeSectionOrder(
    [],
    placements.filter((entry) => entry.section.id === PINNED_THREAD_SECTION_ID),
  ).filter((id) => visible.has(id));
}

interface OfficialPins {
  readonly ids: readonly string[];
  readonly children: ReadonlySet<string>;
  readonly epoch: number;
}

/** Official pins belong to app-server; External placements share Desktop's merged section order. */
export class ThreadPins {
  private observedIds = new Set<string>();
  private observedOrder: readonly string[] | undefined;
  private observedEpoch = 0;
  private cacheEpoch = 0;
  private officialCache:
    | {
        readonly pins: OfficialPins;
        readonly expiresAt: number;
        readonly sectionEpoch: number;
        readonly cacheEpoch: number;
      }
    | undefined;
  private officialInFlight:
    | {
        readonly promise: Promise<OfficialPins>;
        readonly sectionEpoch: number;
        readonly cacheEpoch: number;
      }
    | undefined;
  private readonly cacheTtlMs: number;
  private readonly onPinsChanged: (() => void) | undefined;

  constructor(
    private readonly repository: ExternalThreadRepository,
    private readonly requestOfficial: OfficialRequest,
    private readonly membershipChanged: (threadId: string) => void,
    options?: { cacheTtlMs?: number; onPinsChanged?: () => void },
  ) {
    this.cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_OFFICIAL_PINS_CACHE_TTL_MS;
    this.onPinsChanged = options?.onPinsChanged;
  }

  /** Drop cached official pin order (e.g. after a pin write or official reconnect). */
  invalidate(): void {
    this.cacheEpoch += 1;
    this.officialCache = undefined;
    this.officialInFlight = undefined;
  }

  private async readOfficialPins(forceRefresh = false): Promise<OfficialPins> {
    const sectionEpoch = getSectionMutationEpoch();
    if (!forceRefresh) {
      if (
        this.officialCache !== undefined &&
        this.officialCache.sectionEpoch === sectionEpoch &&
        this.officialCache.cacheEpoch === this.cacheEpoch &&
        Date.now() < this.officialCache.expiresAt
      ) {
        return this.officialCache.pins;
      }
      if (
        this.officialInFlight !== undefined &&
        this.officialInFlight.sectionEpoch === sectionEpoch &&
        this.officialInFlight.cacheEpoch === this.cacheEpoch
      ) {
        return this.officialInFlight.promise;
      }
    }
    const readEpoch = ++this.cacheEpoch;
    const task = (async () => {
      await findOfficialSection(this.requestOfficial, PINNED_THREAD_SECTION_ID);
      const rows = await officialSectionRows({
        sectionId: PINNED_THREAD_SECTION_ID,
        requestOfficial: this.requestOfficial,
      });
      const children = new Set<string>();
      const ids = rows.map((row) => {
        const id = String(row.id);
        if (typeof row.parentThreadId === "string" || typeof row.attachedToThreadId === "string")
          children.add(id);
        return id;
      });
      const pins = { ids, children, epoch: readEpoch };
      if (
        this.cacheTtlMs > 0 &&
        getSectionMutationEpoch() === sectionEpoch &&
        this.cacheEpoch === readEpoch
      ) {
        this.officialCache = {
          pins,
          expiresAt: Date.now() + this.cacheTtlMs,
          sectionEpoch,
          cacheEpoch: readEpoch,
        };
      }
      return pins;
    })().catch((error) => {
      if (this.cacheEpoch === readEpoch) {
        this.officialCache = undefined;
      }
      throw error;
    });
    const entry = { promise: task, sectionEpoch, cacheEpoch: readEpoch };
    this.officialInFlight = entry;
    try {
      return await task;
    } finally {
      if (this.officialInFlight === entry) this.officialInFlight = undefined;
    }
  }

  async list(options?: { forceRefresh?: boolean; allowCache?: boolean }): Promise<string[]> {
    return (await this.snapshot(options)).ids;
  }

  private async snapshot(options?: { forceRefresh?: boolean; allowCache?: boolean }) {
    const allowCache =
      options?.forceRefresh !== true &&
      (options?.allowCache === true || cachedPinReadContext.getStore() === true);
    const [records, placements, official] = await Promise.all([
      this.repository.listSummaries(),
      this.repository.listSectionPlacements(),
      this.readOfficialPins(!allowCache),
    ]);
    const externalIds = new Set(placements.map((entry) => String(entry.hostThreadId)));
    const visible = new Set(externalPinIds(records, placements));
    const fullOrder = mergeSectionOrder(
      official.ids,
      placements.filter((entry) => entry.section.id === PINNED_THREAD_SECTION_ID),
    );
    const ids = fullOrder.filter((id) => !externalIds.has(id) || visible.has(id));
    if (official.epoch >= this.observedEpoch) {
      const next = new Set(ids);
      const previous = this.observedIds;
      const previousOrder = this.observedOrder;
      this.observedEpoch = official.epoch;
      this.observedIds = next;
      this.observedOrder = ids;
      let membershipDiff = false;
      // Canonical reads also observe moves made by another Desktop/Host process.
      for (const id of new Set([...previous, ...next])) {
        if (previous.has(id) !== next.has(id)) {
          membershipDiff = true;
          this.membershipChanged(id);
        }
      }
      const orderChanged =
        previousOrder !== undefined &&
        (previousOrder.length !== ids.length ||
          previousOrder.some((id, index) => ids[index] !== id));
      if (membershipDiff || orderChanged) {
        this.onPinsChanged?.();
      }
    }
    return { ids, fullOrder, records, placements, official };
  }

  /** Runs inside the same section queue as native Desktop moves and pin membership writes. */
  async reorder(
    input: ClientThreadPinReorder,
    onCommitted: (nativeMoved: boolean) => Promise<void>,
  ) {
    const { threadId, targetThreadId, expectedThreadIds, position } = input;
    const {
      ids: order,
      fullOrder,
      records,
      placements,
      official,
    } = await this.snapshot({ forceRefresh: true });
    const endpoints = [threadId, targetThreadId];
    if (
      endpoints.some((id) => official.children.has(id)) ||
      records.some(
        (record) =>
          endpoints.includes(record.hostThreadId) &&
          (record.subagent !== undefined || record.attachedToThreadId !== undefined),
      )
    )
      throw new ThreadSectionError("Only top-level pinned Threads can be reordered");
    const visible = new Set(expectedThreadIds);
    const current = order.filter((id) => visible.has(id));
    if (
      current.length !== expectedThreadIds.length ||
      current.some((id, i) => id !== expectedThreadIds[i])
    ) {
      throw new ThreadSectionError("Pinned Threads changed. Refresh before moving again.");
    }
    // Filtering and pagination must not turn a visible target into the end of the section.
    const next = order.filter((id) => id !== threadId);
    const index = next.indexOf(targetThreadId) + (position === "after" ? 1 : 0);
    const beforeThreadId = next[index] ?? null;
    next.splice(index, 0, threadId);
    if (order.indexOf(threadId) === index) return order;

    const external = new Set<string>(records.map((entry) => entry.hostThreadId));
    const nextNative = next.filter((id) => !external.has(id));
    const nativeMoved = official.ids.some((id, i) => id !== nextNative[i]);
    const sectionId = PINNED_THREAD_SECTION_ID;
    const outcome = await moveThreadSection({
      move: { threadId, sectionId, beforeThreadId },
      custom: { currentSectionId: sectionId, expectedOrder: fullOrder },
      movingExternal: external.has(threadId),
      externalThreadIds: external,
      placements,
      requestOfficial: this.requestOfficial,
      savePlacements: (updated) => this.repository.replaceSectionPlacements(updated),
      now: new Date(),
    });
    if (outcome.kind === "error") throw new ThreadSectionError(String(outcome.error.message));
    if (outcome.kind === "forward") throw new ThreadSectionError("Expected an exact section move");
    if (outcome.kind === "needs-readback") await this.confirmMove(outcome);
    bumpSectionMutationEpoch();
    this.invalidate();
    // The move is durable even if the confirmation read below fails.
    await onCommitted(nativeMoved);
    const threadIds = await this.list({ forceRefresh: true });
    if (threadIds.length !== next.length || threadIds.some((id, i) => id !== next[i]))
      throw new ThreadSectionError("Pinned order was not confirmed. Refresh before moving again.");
    return threadIds;
  }

  private async confirmMove(outcome: Extract<SectionMoveOutcome, { kind: "needs-readback" }>) {
    const recovered = await outcome
      .recover(() => this.repository.listSectionPlacements())
      .catch(() => false);
    if (!recovered) {
      throw new Error("Native pin change outcome is unknown; refresh before retrying", {
        cause: outcome.cause,
      });
    }
  }

  async set(threadId: string, pinned: boolean): Promise<string[]> {
    this.invalidate();
    const [records, placements] = await Promise.all([
      this.repository.listSummaries(),
      this.repository.listSectionPlacements(),
    ]);
    const record = records.find((entry) => entry.hostThreadId === threadId);
    let sectionId: string | null;
    let archived: boolean;
    if (record) {
      sectionId = placements.find((entry) => entry.hostThreadId === threadId)?.section.id ?? null;
      archived = record.archived;
    } else {
      const response = await this.requestOfficial("thread/read", { threadId, includeTurns: false });
      if (response.error) throw new ThreadSectionError(pinError(response));
      const thread = (response.result as JsonObject | undefined)?.thread as JsonObject | undefined;
      if (!thread) throw new ThreadSectionError("Native Thread read was not confirmed");
      const section = thread.section as JsonObject | null;
      sectionId = typeof section?.id === "string" ? section.id : null;
      archived = thread.archived === true;
    }
    if (pinned && archived) throw new ThreadSectionError("Archived Threads cannot be pinned");
    const isPinned = sectionId === PINNED_THREAD_SECTION_ID;
    if (isPinned === pinned) return this.list({ forceRefresh: true });

    // Resolve the actual native order so a new pin precedes official and External pins alike.
    const { ids: officialOrder } = await this.readOfficialPins(true);
    const order = mergeSectionOrder(
      officialOrder,
      placements.filter((entry) => entry.section.id === PINNED_THREAD_SECTION_ID),
    );
    const move = {
      threadId,
      sectionId: pinned ? PINNED_THREAD_SECTION_ID : null,
      beforeThreadId: pinned ? (order[0] ?? null) : null,
    };
    const outcome = await moveThreadSection({
      move,
      movingExternal: record !== undefined,
      externalThreadIds: new Set(records.map((entry) => String(entry.hostThreadId))),
      placements,
      requestOfficial: this.requestOfficial,
      savePlacements: (next) => this.repository.replaceSectionPlacements(next),
      now: new Date(),
    });
    if (outcome.kind === "forward") {
      const response = await this.requestOfficial("thread/section/move", move).catch(
        async (error: unknown) => {
          if (await outcome.confirm().catch(() => false)) return undefined;
          throw new Error("Native pin change outcome is unknown; refresh before retrying", {
            cause: error,
          });
        },
      );
      if (response?.error) throw new ThreadSectionError(pinError(response));
    } else if (outcome.kind === "error") {
      throw new ThreadSectionError(String(outcome.error.message ?? "Native pin change failed"));
    } else if (outcome.kind === "needs-readback") {
      await this.confirmMove(outcome);
    }
    bumpSectionMutationEpoch();
    this.invalidate();
    if (pinned) this.observedIds.add(threadId);
    else this.observedIds.delete(threadId);
    this.membershipChanged(threadId);
    // Confirmation failure does not undo the durable write or cause it to be replayed.
    return this.list({ forceRefresh: true });
  }
}
