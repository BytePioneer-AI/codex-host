import type { JsonObject, JsonValue } from "@codexhost/protocol-core";

const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const time = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Native command history can be appended at completion, after later user inputs.
 * Reorder only fully timestamped Items; do not infer missing native chronology. */
function chronological(items: JsonValue[]): JsonValue[] {
  if (!items.every((item) => object(item) && time(item.startedAtMs))) return items;
  return items.toSorted((left, right) =>
    object(left) && object(right) && time(left.startedAtMs) && time(right.startedAtMs)
      ? left.startedAtMs - right.startedAtMs
      : 0,
  );
}

interface TrackedNativeItem {
  readonly threadId: string;
  readonly turnId: string;
  item: JsonObject;
  outputChunks?: string[];
  outputLength?: number;
}

/** Native commands and compaction lifecycles missing from paginated history.
 * This is a volatile projection, not another persisted transcript or execution owner. */
export class NativeClientItems {
  readonly #items = new Map<string, TrackedNativeItem>();

  hasRunning(threadId: string): boolean {
    return [...this.#items.values()].some(
      (entry) => entry.threadId === threadId && entry.item.status === "inProgress",
    );
  }

  #materializeItem(entry: TrackedNativeItem): JsonObject {
    const chunks = entry.outputChunks;
    if (chunks !== undefined) {
      const joined = chunks.length === 1 ? chunks[0]! : chunks.join("");
      entry.outputChunks = [joined];
      entry.item.aggregatedOutput = joined;
    }
    return entry.item;
  }

  observe(method: string, params: JsonObject): void {
    if (typeof params.threadId !== "string") return;
    if (method === "thread/closed") {
      for (const [key, entry] of this.#items)
        if (entry.threadId === params.threadId) this.#items.delete(key);
      return;
    }
    if (typeof params.turnId !== "string") return;
    const item = object(params.item) ? params.item : undefined;
    const id = item?.id ?? params.itemId;
    if (typeof id !== "string") return;
    const key = `${params.threadId}\u0000${params.turnId}\u0000${id}`;
    if (
      (method === "item/started" || method === "item/completed") &&
      (item?.type === "commandExecution" || item?.type === "contextCompaction")
    ) {
      const previous = this.#items.get(key)?.item;
      // A duplicate start must not reopen an already completed Item.
      if (method === "item/started" && previous && previous.status !== "inProgress") return;
      const cloned: JsonObject = structuredClone({
        ...item,
        ...(item.type === "contextCompaction"
          ? { status: method === "item/started" ? "inProgress" : "completed" }
          : {}),
        startedAtMs: item.startedAtMs ?? previous?.startedAtMs ?? params.startedAtMs ?? null,
      });
      const initialOutput =
        method === "item/started" && typeof cloned.aggregatedOutput === "string"
          ? cloned.aggregatedOutput
          : undefined;
      this.#items.set(key, {
        threadId: params.threadId,
        turnId: params.turnId,
        item: cloned,
        ...(initialOutput !== undefined
          ? { outputChunks: [initialOutput], outputLength: initialOutput.length }
          : {}),
      });
      // Bound completed notifications whose Thread is no longer being read.
      if (this.#items.size > 256) {
        let completedCount = 0;
        for (const entry of this.#items.values()) {
          if (entry.item.status !== "inProgress") completedCount += 1;
        }
        let toDelete = completedCount - 256;
        if (toDelete > 0) {
          for (const [old, entry] of this.#items) {
            if (entry.item.status !== "inProgress") {
              this.#items.delete(old);
              toDelete -= 1;
              if (toDelete === 0) break;
            }
          }
        }
      }
    } else if (method === "item/commandExecution/outputDelta" && typeof params.delta === "string") {
      const entry = this.#items.get(key);
      if (entry?.item.status === "inProgress") {
        if (entry.outputChunks === undefined) {
          const existing =
            typeof entry.item.aggregatedOutput === "string" ? entry.item.aggregatedOutput : "";
          entry.outputChunks = existing.length > 0 ? [existing, params.delta] : [params.delta];
          entry.outputLength = existing.length + params.delta.length;
        } else {
          entry.outputChunks.push(params.delta);
          entry.outputLength = (entry.outputLength ?? 0) + params.delta.length;
        }
      }
    }
  }

  project(threadId: string, result: JsonObject): JsonObject {
    if (!Array.isArray(result.data)) return result;
    return {
      ...result,
      data: result.data.map((turn) => {
        if (
          !object(turn) ||
          !Array.isArray(turn.items) ||
          turn.itemsView === "notLoaded" ||
          turn.itemsView === "summary"
        )
          return turn;
        // Native history persists compactions on completion, without a status field.
        const items = turn.items.map((item) =>
          object(item) && item.type === "contextCompaction"
            ? { ...item, status: item.status ?? "completed" }
            : item,
        );
        for (const [key, entry] of this.#items) {
          if (entry.threadId !== threadId || entry.turnId !== turn.id) continue;
          const index = items.findIndex((item) => object(item) && item.id === entry.item.id);
          const persisted = index === -1 ? undefined : items[index];
          if (object(persisted) && persisted.status !== "inProgress") {
            // Native history owns the result; retain compaction completion to reject late starts.
            if (entry.item.type === "contextCompaction") {
              entry.item = { ...entry.item, ...persisted };
              delete entry.outputChunks;
              delete entry.outputLength;
            } else this.#items.delete(key);
          } else {
            if (
              entry.item.type === "contextCompaction" &&
              entry.item.status === "inProgress" &&
              turn.status !== "inProgress"
            )
              entry.item = {
                ...entry.item,
                status: turn.status === "failed" ? "failed" : "interrupted",
                error: {
                  message:
                    (object(turn.error) && turn.error.message) ||
                    "Turn ended before context compaction completed",
                },
              };
            const materialized = this.#materializeItem(entry);
            if (index === -1) items.push(structuredClone(materialized));
            else
              items[index] = structuredClone({
                ...(object(persisted) ? persisted : {}),
                ...materialized,
              });
          }
        }
        return { ...turn, items: chronological(items) };
      }),
    };
  }

  clear(): void {
    this.#items.clear();
  }
}
