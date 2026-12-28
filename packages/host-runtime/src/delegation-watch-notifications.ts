import type { UpdateRecoveryThreadStatus } from "@codexhost/shared-contracts";
import type { DelegationTurnNotifier, ThreadWatchOutcome } from "./delegation-types.js";
import type { PersistedWatchSet } from "./delegation-watch-set-store.js";
import type { PersistedWatch } from "./delegation-watch-store.js";

export type UpdateRecoveryStatusProbe = (threadId: string) => UpdateRecoveryThreadStatus | null;

export function isUpdateRecoveryDeferring(
  status: UpdateRecoveryThreadStatus | null | undefined,
): boolean {
  return status === "pending" || status === "resuming";
}

export function resolveCrossedRestartTerminalOutcome(
  watch: { threadId: string; hostId?: string; crossedRestart?: boolean },
  status: ThreadWatchOutcome,
  turnId: string | undefined,
  probe: UpdateRecoveryStatusProbe | undefined,
):
  | { defer: true }
  | { defer: false; outcome: ThreadWatchOutcome; turnId?: string; restartNote?: string } {
  const crossedRestart = watch.crossedRestart === true && !watch.hostId;
  const recoveryStatus = crossedRestart ? probe?.(watch.threadId) : null;
  if (isUpdateRecoveryDeferring(recoveryStatus)) return { defer: true };
  delete watch.crossedRestart;
  if (crossedRestart && recoveryStatus !== "resumed") {
    return {
      defer: false,
      outcome: "interrupted",
      ...(turnId ? { turnId } : {}),
      restartNote: `The Host Runtime restarted while this Thread was running; afterwards it read as ${status}, so the work most likely did not finish. Read it, then continue it or start it again.`,
    };
  }
  return { defer: false, outcome: status, ...(turnId ? { turnId } : {}) };
}

export function evaluateWatchReadFailure(
  watch: {
    threadId: string;
    hostId?: string;
    crossedRestart?: boolean;
    observeGraceUntil?: number;
    unreadableSince?: number;
    lastReadError?: string;
    deadline: number;
  },
  error: unknown,
  errorCodeValue: string | undefined,
  allowTimeout: boolean,
  graceMs: number,
  probe: UpdateRecoveryStatusProbe | undefined,
):
  | { outcome: ThreadWatchOutcome; turnId?: string; restartNote?: string; interactionId?: string }
  | undefined {
  if (watch.observeGraceUntil !== undefined) {
    if (Date.now() < watch.observeGraceUntil) return undefined;
    delete watch.observeGraceUntil;
  }
  if (watch.crossedRestart && !watch.hostId && isUpdateRecoveryDeferring(probe?.(watch.threadId))) {
    return undefined;
  }
  if (errorCodeValue === "THREAD_NOT_FOUND") {
    if (watch.crossedRestart && !watch.hostId) {
      return {
        outcome: "interrupted",
        restartNote: `The Host Runtime restarted while this Thread was running, and the Thread could not be opened again (${error instanceof Error ? error.message : String(error)}).`,
      };
    }
    return { outcome: "notFound" };
  }
  watch.unreadableSince ??= Date.now();
  watch.lastReadError = error instanceof Error ? error.message : String(error);
  if (Date.now() - watch.unreadableSince >= graceMs) return { outcome: "unreadable" };
  return allowTimeout && Date.now() >= watch.deadline ? { outcome: "timedOut" } : undefined;
}

export interface ReceiverDelivery {
  threadId: string;
  stillWaiting: () => boolean;
}

export type SuppressionOwner = PersistedWatch | PersistedWatchSet | ReceiverDelivery;
// A handoff can change an owner's notifyThreadId after this turn was suppressed.
export type SuppressionOwners = Map<SuppressionOwner, "receiver" | "watched">;
interface SuppressedTurn {
  threadId: string;
  turnId: string;
  status: "completed" | "failed";
  notify: DelegationTurnNotifier;
  owners: SuppressionOwners;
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
    if (existing) for (const owner of existing.owners.keys()) turn.owners.delete(owner);
    // Let the original notification through if a fallback cannot be retained.
    if (this.#associations + turn.owners.size > MAX_ASSOCIATIONS) return false;
    this.#associations += turn.owners.size;
    if (existing) {
      for (const [owner, role] of turn.owners) existing.owners.set(owner, role);
    } else this.#turns.add(turn);
    return true;
  }

  finish(
    owner: SuppressionOwner,
    outcome: "delivered" | "unknown" | "permanent" | "removed" | "rejected",
    startedTurnId?: string,
  ): void {
    for (const turn of this.#turns) {
      const role = turn.owners.get(owner);
      if (role === undefined) continue;
      turn.owners.delete(owner);
      this.#associations--;
      const discardOtherOwners =
        role === "watched" && (outcome === "delivered" || outcome === "unknown");
      if (turn.owners.size > 0 && !discardOtherOwners) continue;
      this.#associations -= turn.owners.size;
      this.#turns.delete(turn);
      const receiver = "stillWaiting" in owner ? owner : undefined;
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
