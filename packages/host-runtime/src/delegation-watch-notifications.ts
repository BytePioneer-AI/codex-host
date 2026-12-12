import type { DelegationTurnNotifier } from "./delegation-types.js";
import type { PersistedWatchSet } from "./delegation-watch-set-store.js";
import type { PersistedWatch } from "./delegation-watch-store.js";

type Owner = PersistedWatch | PersistedWatchSet;
interface SuppressedTurn {
  threadId: string;
  turnId: string;
  status: "completed" | "failed";
  notify: DelegationTurnNotifier;
  owners: Set<Owner>;
}

// Bound watch-to-turn associations, including overlapping watches and separate Host journals.
const MAX_ASSOCIATIONS = 512;

export class SuppressedWatchTurns {
  readonly #turns = new Set<SuppressedTurn>();
  #associations = 0;

  constructor(private readonly diagnose: (error: unknown) => void) {}

  retain(turn: SuppressedTurn): boolean {
    const existing = [...this.#turns].find(
      (entry) =>
        entry.threadId === turn.threadId &&
        entry.turnId === turn.turnId &&
        entry.status === turn.status &&
        entry.notify === turn.notify,
    );
    if (existing) for (const owner of existing.owners) turn.owners.delete(owner);
    // Let the original notification through if a fallback cannot be retained.
    if (this.#associations + turn.owners.size > MAX_ASSOCIATIONS) return false;
    this.#associations += turn.owners.size;
    if (existing) {
      for (const owner of turn.owners) existing.owners.add(owner);
    } else this.#turns.add(turn);
    return true;
  }

  share(from: PersistedWatchSet, to: PersistedWatchSet): void {
    for (const turn of this.#turns) {
      // At capacity, keep the original fallback even if that can produce a duplicate.
      if (this.#associations >= MAX_ASSOCIATIONS) break;
      // The copy covers the same members, but not the original receiver's own Turns.
      if (turn.threadId === from.notifyThreadId || !turn.owners.has(from) || turn.owners.has(to))
        continue;
      turn.owners.add(to);
      this.#associations++;
    }
  }

  finish(owner: Owner, outcome: "delivered" | "unknown" | "permanent" | "removed"): void {
    for (const turn of this.#turns) {
      if (!turn.owners.delete(owner)) continue;
      this.#associations--;
      if ((outcome === "permanent" || outcome === "removed") && turn.owners.size > 0) continue;
      this.#associations -= turn.owners.size;
      this.#turns.delete(turn);
      if (outcome === "permanent") {
        try {
          turn.notify(turn.threadId, turn.turnId, turn.status);
        } catch (error) {
          this.diagnose(error);
        }
      }
    }
  }

  clear(): void {
    this.#turns.clear();
    this.#associations = 0;
  }
}
