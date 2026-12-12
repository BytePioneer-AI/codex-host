import {
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_HANDOFF_RETURN_PREVIEW_METHOD,
} from "./web-constants.js";
import type {
  ThreadHandoffReturnPreviewResult,
  ThreadHandoffReturnResult,
} from "./thread-handoff.js";

/** Only these handback diagnostics have client-facing recovery instructions. */
export function handoffReturnErrorCode(data: unknown) {
  if (typeof data !== "object" || data === null || !("code" in data)) return undefined;
  switch (data.code) {
    case "CONFLICT":
    case "THREAD_BUSY":
    case "THREAD_NOT_FOUND":
    case "INVALID_ARGUMENT":
    case "UNSUPPORTED":
      return data.code;
    case "RUNTIME_UNREACHABLE":
      return "retryable" in data && data.retryable === true ? data.code : undefined;
    default:
      return undefined;
  }
}

export type ThreadHandoffReturnErrorCode = NonNullable<ReturnType<typeof handoffReturnErrorCode>>;

/** A delivery failure alone says nothing about whether the handback was published. */
export function publishedHandoffReturn(data: unknown) {
  if (
    typeof data !== "object" ||
    data === null ||
    !("code" in data) ||
    data.code !== "DELEGATION_FAILED" ||
    !("published" in data) ||
    data.published !== true ||
    !("retryable" in data) ||
    data.retryable !== true
  )
    return undefined;
  return { code: "DELEGATION_FAILED", published: true, retryable: true } as const;
}

export function handoffReturnErrorData(method: unknown, data: unknown) {
  if (method !== THREAD_HANDOFF_RETURN_METHOD && method !== THREAD_HANDOFF_RETURN_PREVIEW_METHOD)
    return undefined;
  const code = handoffReturnErrorCode(data);
  if (code === "RUNTIME_UNREACHABLE") return { code, retryable: true } as const;
  return code === undefined ? publishedHandoffReturn(data) : { code };
}

/** Older recovery previews encode the frozen seat choice in canRebindGroupMembers. */
export function pendingHandoffReturnSeats(preview: ThreadHandoffReturnPreviewResult) {
  return (
    preview.pendingRebindGroupMembers ??
    (preview.pendingRebindWatches === undefined ? undefined : preview.canRebindGroupMembers)
  );
}

export function handoffReturnConfirmation(
  preview: ThreadHandoffReturnPreviewResult,
  rebindSeats: boolean,
) {
  return {
    ...(preview.lastTurnId !== undefined && { lastTurnId: preview.lastTurnId }),
    ...(preview.previewRevision !== undefined && { previewRevision: preview.previewRevision }),
    rebindGroupMembers:
      pendingHandoffReturnSeats(preview) ?? (preview.canRebindGroupMembers && rebindSeats),
  };
}

export type HandoffReturnIssue =
  | "inFlight"
  | "watchConflict"
  | "watchUnknown"
  | "watchFailed"
  | "seatFailed"
  | "seatRemote"
  | "seatChanged"
  | "roomMissing"
  | "alreadyMember";

function seatIssue(code: string | undefined): HandoffReturnIssue {
  switch (code) {
    case "REMOTE_MEMBER":
      return "seatRemote";
    case "SEAT_CHANGED":
      return "seatChanged";
    case "ROOM_NOT_FOUND":
      return "roomMissing";
    case "TARGET_ALREADY_MEMBER":
      return "alreadyMember";
    default:
      return "seatFailed";
  }
}

/** Preserve the affected identity, leaving adapter and filesystem diagnostics in the Host receipt. */
export function describeHandoffReturnIssues(
  result: Pick<
    ThreadHandoffReturnResult,
    "inFlightWatches" | "watchRebindFailures" | "groupRebindFailures"
  >,
  message: (issue: HandoffReturnIssue) => string,
) {
  const row = (label: string | undefined, issue: HandoffReturnIssue) =>
    label ? `${label} · ${message(issue)}` : message(issue);
  const watchLabel = (watch: { id?: string | undefined; threadId?: string | undefined }) =>
    [watch.threadId, watch.id !== watch.threadId && watch.id].filter(Boolean).join(" · ");
  return {
    inFlight: (result.inFlightWatches ?? []).map((watch) => row(watchLabel(watch), "inFlight")),
    watches: (result.watchRebindFailures ?? []).map((watch) =>
      row(
        watchLabel(watch),
        watch.code === "CONFLICT"
          ? "watchConflict"
          : watch.code === "OUTCOME_UNKNOWN"
            ? "watchUnknown"
            : "watchFailed",
      ),
    ),
    groups: (result.groupRebindFailures ?? []).map((seat) =>
      row(
        [seat.roomTitle ?? seat.roomId, seat.displayName ?? seat.memberId]
          .filter(Boolean)
          .join(" · "),
        seatIssue(seat.code),
      ),
    ),
  };
}
