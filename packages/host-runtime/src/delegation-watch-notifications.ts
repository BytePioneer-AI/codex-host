import type { DelegationTurnNotifier } from "./delegation-types.js";
import type { PersistedWatchSet } from "./delegation-watch-set-store.js";
import type { PersistedWatch } from "./delegation-watch-store.js";

export interface ReceiverDelivery {
  threadId: string;
  stillWaiting: () => boolean;
}

export type SuppressionOwner = PersistedWatch | PersistedWatchSet | ReceiverDelivery;
interface SuppressedTurn {
  threadId: string;
  turnId: string;
  status: "completed" | "failed";
  notify: DelegationTurnNotifier;
  owners: Set<SuppressionOwner>;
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

  finish(
    owner: SuppressionOwner,
    outcome: "delivered" | "unknown" | "permanent" | "removed" | "rejected",
    startedTurnId?: string,
  ): void {
    for (const turn of this.#turns) {
      if (!turn.owners.delete(owner)) continue;
      this.#associations--;
      const receiver = "stillWaiting" in owner ? owner : undefined;
      const discardOtherOwners =
        receiver === undefined && (outcome === "delivered" || outcome === "unknown");
      if (turn.owners.size > 0 && !discardOtherOwners) continue;
      this.#associations -= turn.owners.size;
      this.#turns.delete(turn);
      const restore =
        outcome === "permanent" ||
        (receiver !== undefined && outcome === "delivered" && turn.turnId === startedTurnId);
      if (restore) {
        try {
          if (!receiver?.stillWaiting()) turn.notify(turn.threadId, turn.turnId, turn.status);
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
