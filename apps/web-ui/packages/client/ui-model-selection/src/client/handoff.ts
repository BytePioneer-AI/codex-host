/** Session readiness and Turn boundary helpers for Composer-initiated context handoff. */
import type { HarnessHandoffStatus } from "./slots.ts";

export interface TurnEndLikeEvent {
  readonly type: string;
  readonly seq?: number;
  readonly data?: { readonly reason?: { readonly kind?: string } };
}

export interface HandoffEventWindowLike {
  readonly hasMore: boolean;
  readonly entries: readonly { readonly event: TurnEndLikeEvent }[];
}

export interface HandoffSessionSnapshotLike {
  readonly openState: string;
  readonly running: boolean;
}

export interface ResolvedHandoffPoint {
  readonly status: Exclude<HarnessHandoffStatus, "unsupported">;
  /** Cut at an earlier eligible Turn when the latest end cannot be handed off. */
  readonly atSeq?: number;
}

const SETTLED_HANDOFF_END_KINDS = new Set([
  "completed",
  "unknown",
  "max-tokens",
  "aborted",
  "interrupted",
  "error",
]);

function isEligibleHandoffTurnEndKind(kind: string | undefined): boolean {
  return kind !== undefined && SETTLED_HANDOFF_END_KINDS.has(kind);
}

/** Any settled terminal turn end can bound a handoff; ineligible trailing ends fall back. */
export function resolveHandoffPoint(
  session: HandoffSessionSnapshotLike | undefined,
  window: HandoffEventWindowLike | undefined,
): ResolvedHandoffPoint {
  if (session === undefined || window === undefined || session.openState !== "open") {
    return { status: session?.running === true ? "pending" : "unavailable" };
  }
  let sawLaterEnd = false;
  for (let i = window.entries.length - 1; i >= 0; i -= 1) {
    const event = window.entries[i]?.event;
    if (event?.type !== "turn/end") continue;
    if (isEligibleHandoffTurnEndKind(event.data?.reason?.kind)) {
      if (!sawLaterEnd) return { status: "ready" };
      if (typeof event.seq === "number") return { status: "ready", atSeq: event.seq };
    }
    sawLaterEnd = true;
  }
  return window.hasMore
    ? { status: "ready" }
    : { status: session.running ? "pending" : "unavailable" };
}
