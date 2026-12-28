import type { UpdateRecoveryThreadStatus } from "@codexhost/shared-contracts";
import type { DelegationTurnNotifier, ThreadWatchOutcome } from "./delegation-types.js";
import type { PersistedWatchSet } from "./delegation-watch-set-store.js";
import type { PersistedWatch } from "./delegation-watch-store.js";

export interface UpdateRecoveryThreadProbeInfo {
  status: UpdateRecoveryThreadStatus;
  resumedTurnId?: string;
}

export type UpdateRecoveryStatusProbe = (
  threadId: string,
) => UpdateRecoveryThreadStatus | UpdateRecoveryThreadProbeInfo | null;

export function readUpdateRecoveryProbe(
  probe: UpdateRecoveryStatusProbe | undefined,
  threadId: string,
): UpdateRecoveryThreadProbeInfo | null {
  const raw = probe?.(threadId);
  if (!raw) return null;
  return typeof raw === "string" ? { status: raw } : raw;
}

export function isUpdateRecoveryDeferring(
  status: UpdateRecoveryThreadStatus | null | undefined,
): boolean {
  return status === "pending" || status === "resuming";
}

/**
 * Checks update-recovery status for a crossed-restart watch-set member with a pinned turn ID.
 * Returns `{ defer: true }` while auto-resume is pending/resuming, or redirects
 * `member.requestedTurnId` to `resumedTurnId` when a new recovery Turn was started.
 */
export async function reconcileCrossedRestartMemberTurn<
  TPage extends {
    status: string;
    turn?: { turnId: string } | null | undefined;
    matchedTurns?: { turnId: string }[] | undefined;
    pendingQuestions?: readonly unknown[] | undefined;
  },
>(
  watch: {
    threadId: string;
    hostId?: string | undefined;
    crossedRestart?: boolean | undefined;
    deadline?: number | undefined;
    cursor?: { turnNumber?: number | undefined; scannedTo?: number | undefined } | undefined;
  },
  member: { requestedTurnId?: string | undefined } | undefined,
  page: TPage,
  probe: UpdateRecoveryStatusProbe | undefined,
  reread: () => Promise<TPage>,
  readMember: (page: TPage, turnId: string) => Promise<TPage>,
  isCurrent: () => boolean,
): Promise<{ defer: true } | { defer: false; redirected: boolean; page: TPage }> {
  let redirected = false;
  if (watch.crossedRestart && !watch.hostId && !member?.requestedTurnId) {
    const recovery = readUpdateRecoveryProbe(probe, watch.threadId);
    if (isUpdateRecoveryDeferring(recovery?.status)) return { defer: true };
    if (
      recovery?.status === "resumed" &&
      recovery.resumedTurnId &&
      page.turn?.turnId !== recovery.resumedTurnId
    ) {
      page = await readMember(page, recovery.resumedTurnId);
      if (!isCurrent()) return { defer: true };
      if (!page.turn && (watch.deadline === undefined || Date.now() < watch.deadline)) {
        return { defer: true };
      }
    }
    return { defer: false, redirected, page };
  }
  if (watch.crossedRestart && !watch.hostId && member?.requestedTurnId) {
    const recovery = readUpdateRecoveryProbe(probe, watch.threadId);
    if (isUpdateRecoveryDeferring(recovery?.status)) return { defer: true };
    if (
      recovery?.status === "resumed" &&
      recovery.resumedTurnId &&
      recovery.resumedTurnId !== member.requestedTurnId
    ) {
      member.requestedTurnId = recovery.resumedTurnId;
      delete watch.cursor;
      delete watch.crossedRestart;
      redirected = true;
      if (
        page.turn?.turnId !== member.requestedTurnId &&
        !page.matchedTurns?.some((t) => t.turnId === member.requestedTurnId)
      ) {
        page = await reread();
        if (!isCurrent()) return { defer: true };
      }
    }
  }
  if (member?.requestedTurnId) {
    page = await readMember(page, member.requestedTurnId);
    if (!isCurrent()) return { defer: true };
  }
  if (
    watch.crossedRestart &&
    member?.requestedTurnId &&
    !page.turn &&
    !page.pendingQuestions?.length
  ) {
    const recovery = !watch.hostId ? readUpdateRecoveryProbe(probe, watch.threadId) : null;
    if (isUpdateRecoveryDeferring(recovery?.status)) return { defer: true };
    page = { ...page, status: "interrupted" };
  }
  return { defer: false, redirected, page };
}

export function resolveCrossedRestartTerminalOutcome(
  watch: { threadId: string; hostId?: string; crossedRestart?: boolean; deadline?: number },
  status: ThreadWatchOutcome,
  turnId: string | undefined,
  probe: UpdateRecoveryStatusProbe | undefined,
  requestedTurnId?: string,
):
  | { defer: true }
  | { defer: false; outcome: ThreadWatchOutcome; turnId?: string; restartNote?: string } {
  const crossedRestart = watch.crossedRestart === true && !watch.hostId;
  const recovery = crossedRestart ? readUpdateRecoveryProbe(probe, watch.threadId) : null;
  if (isUpdateRecoveryDeferring(recovery?.status)) return { defer: true };
  if (crossedRestart && recovery?.status === "resumed") {
    if (recovery.resumedTurnId) {
      if (turnId && turnId !== recovery.resumedTurnId) {
        if (watch.deadline !== undefined && Date.now() >= watch.deadline) {
          delete watch.crossedRestart;
          return { defer: false, outcome: "timedOut" };
        }
        return { defer: true };
      }
      delete watch.crossedRestart;
      return { defer: false, outcome: status, ...(turnId ? { turnId } : {}) };
    }
    if (requestedTurnId) {
      delete watch.crossedRestart;
      return {
        defer: false,
        outcome: "interrupted",
        ...(turnId ? { turnId } : {}),
        restartNote: `The Host Runtime restarted while this Thread was running and started a recovery Turn without returning its ID; the earlier Turn ${requestedTurnId} read as ${status}, so completion of the recovered work cannot be verified. Read it to check its progress.`,
      };
    }
  }
  delete watch.crossedRestart;
  if (crossedRestart && recovery?.status !== "resumed") {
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
  if (
    watch.crossedRestart &&
    !watch.hostId &&
    isUpdateRecoveryDeferring(readUpdateRecoveryProbe(probe, watch.threadId)?.status)
  ) {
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
