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

/** Any settled terminal Turn (`turn/end`) can bound a handoff, while in-progress turns stay blocked. */
export function resolveHandoffPoint(
  session: HandoffSessionSnapshotLike | undefined,
  window: HandoffEventWindowLike | undefined,
): ResolvedHandoffPoint {
  if (session === undefined || window === undefined || session.openState !== "open") {
    return { status: session?.running === true ? "pending" : "unavailable" };
  }
  for (let i = window.entries.length - 1; i >= 0; i -= 1) {
    const event = window.entries[i]?.event;
    if (event?.type === "turn/end") {
      return { status: "ready" };
    }
  }
  return window.hasMore
    ? { status: "ready" }
    : { status: session.running ? "pending" : "unavailable" };
}
