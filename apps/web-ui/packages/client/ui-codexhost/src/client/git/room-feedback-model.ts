/**
 * Eligibility, request, and view helpers for Draft for owner.
 * Host matching remains authoritative; the UI never infers an owner from git blame.
 */
import {
  roomFeedbackParamsSchema,
  roomFeedbackResultSchema,
  type GitDiffScope,
  type GitFileStatus,
  type RoomFeedbackParams,
  type RoomFeedbackResult,
  type RoomFeedbackSelection,
  type WebGitDiffResult,
} from "@codexhost/shared-contracts";

export const ROOM_FEEDBACK_MAX_LINE_SPAN = 100;
export const ROOM_FEEDBACK_MAX_PATCH_CHARS = 128_000;
export const ROOM_FEEDBACK_MAX_PATH_CHARS = 512;
export const ROOM_FEEDBACK_MAX_NOTE_CHARS = 2000;

const HEAD_SHA_PATTERN = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const FEEDBACK_SCOPES = new Set<GitDiffScope>(["staged", "unstaged", "head"]);

export type RoomFeedbackPhase = "idle" | "previewing" | "preview" | "sending" | "sent" | "blocked";

export type RoomFeedbackBlockKind =
  "stale" | "ambiguous" | "unavailable" | "unknown" | "unsupported" | "error";

export interface RoomFeedbackIdentity {
  readonly repoRoot: string;
  readonly branch: string;
  readonly headSha: string;
  readonly scope: "staged" | "unstaged" | "head";
  readonly path: string;
  readonly patch: string;
  readonly status: GitFileStatus;
}

export interface RoomFeedbackDraftInput {
  readonly identity: RoomFeedbackIdentity;
  readonly side: "old" | "new";
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly note: string;
}

export interface RoomFeedbackPreviewView {
  readonly previewId: string;
  readonly roomId: string;
  readonly roomTitle: string;
  readonly taskId: string;
  readonly deliverable: string;
  readonly owner: string;
  readonly threadId: string;
  readonly branch: string;
  readonly path: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly message: string;
  readonly rangeLabel: string;
}

export interface RoomFeedbackFlowState {
  readonly phase: RoomFeedbackPhase;
  readonly identityKey: string | undefined;
  readonly selectionKey: string | undefined;
  readonly preview: RoomFeedbackPreviewView | undefined;
  readonly block: RoomFeedbackBlockKind | undefined;
  readonly sentPreviewId: string | undefined;
  readonly inFlightPreviewId: string | undefined;
}

export interface RoomFeedbackReceipt {
  readonly status: "sent" | "unknown";
  readonly owner: string;
  readonly path: string;
  readonly rangeLabel: string;
}

export interface RoomFeedbackDiffSource {
  readonly diff:
    | Pick<
        WebGitDiffResult,
        | "path"
        | "scope"
        | "status"
        | "binary"
        | "tooLarge"
        | "patch"
        | "truncatedReason"
        | "oldContent"
        | "newContent"
      >
    | undefined;
  readonly repoRoot?: string | undefined;
  readonly branch?: string | undefined;
  readonly detached?: boolean | undefined;
  readonly headSha?: string | undefined;
}

export function normalizeHeadSha(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const lower = value.trim().toLowerCase();
  return HEAD_SHA_PATTERN.test(lower) ? lower : undefined;
}

export function resolveFeedbackBranch(
  branch: string | undefined,
  detached?: boolean,
): string | undefined {
  const trimmed = branch?.trim();
  if (detached || !trimmed || trimmed === "HEAD" || trimmed.length > 1024) return undefined;
  return trimmed;
}

export function resolveFeedbackRepoRoot(repoRoot: string | undefined): string | undefined {
  const trimmed = repoRoot?.trim();
  if (!trimmed || trimmed.length > 4096) return undefined;
  return trimmed;
}

export function isRoomFeedbackScope(
  scope: GitDiffScope | undefined,
): scope is "staged" | "unstaged" | "head" {
  return scope !== undefined && FEEDBACK_SCOPES.has(scope);
}

export function isRoomFeedbackEligibleDiff(source: RoomFeedbackDiffSource): boolean {
  return resolveRoomFeedbackIdentity(source) !== undefined;
}

export function resolveRoomFeedbackIdentity(
  source: RoomFeedbackDiffSource,
): RoomFeedbackIdentity | undefined {
  const diff = source.diff;
  if (!diff) return undefined;
  if (diff.binary || diff.tooLarge) return undefined;
  // Patch-only rendering joins hunks without preserving absolute file line numbers.
  if (diff.oldContent === undefined && diff.newContent === undefined) return undefined;
  if (diff.status === "untracked") return undefined;
  if (!isRoomFeedbackScope(diff.scope)) return undefined;
  if (diff.truncatedReason) return undefined;
  const patch = diff.patch;
  if (patch.length < 1 || patch.length > ROOM_FEEDBACK_MAX_PATCH_CHARS) return undefined;
  const path = diff.path.trim();
  if (path.length < 1 || path.length > ROOM_FEEDBACK_MAX_PATH_CHARS) return undefined;
  const repoRoot = resolveFeedbackRepoRoot(source.repoRoot);
  const branch = resolveFeedbackBranch(source.branch, source.detached);
  const headSha = normalizeHeadSha(source.headSha);
  if (!repoRoot || !branch || !headSha) return undefined;
  return {
    repoRoot,
    branch,
    headSha,
    scope: diff.scope,
    path,
    patch,
    status: diff.status,
  };
}

export function roomFeedbackIdentityKey(identity: RoomFeedbackIdentity): string {
  return [
    identity.repoRoot,
    identity.branch,
    identity.headSha,
    identity.scope,
    identity.path,
    identity.patch,
  ].join("\0");
}

export function roomFeedbackSelectionKey(input: {
  readonly identityKey: string;
  readonly side: "old" | "new";
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly note: string;
}): string {
  return [
    input.identityKey,
    input.side,
    String(input.lineStart),
    String(input.lineEnd),
    input.note,
  ].join("\0");
}

export function isRoomFeedbackRangeEligible(lineStart: number, lineEnd: number): boolean {
  return (
    Number.isInteger(lineStart) &&
    Number.isInteger(lineEnd) &&
    lineStart > 0 &&
    lineEnd >= lineStart &&
    lineEnd - lineStart < ROOM_FEEDBACK_MAX_LINE_SPAN
  );
}

export function buildRoomFeedbackSelection(
  input: RoomFeedbackDraftInput,
): RoomFeedbackSelection | undefined {
  const note = input.note.trim();
  if (!note || note.length > ROOM_FEEDBACK_MAX_NOTE_CHARS) return undefined;
  if (!isRoomFeedbackRangeEligible(input.lineStart, input.lineEnd)) return undefined;
  const parsed = roomFeedbackParamsSchema.safeParse({
    action: "preview",
    selection: {
      repoRoot: input.identity.repoRoot,
      branch: input.identity.branch,
      headSha: input.identity.headSha,
      scope: input.identity.scope,
      path: input.identity.path,
      patch: input.identity.patch,
      side: input.side,
      lineStart: input.lineStart,
      lineEnd: input.lineEnd,
      note,
    },
  });
  return parsed.success && parsed.data.action === "preview" ? parsed.data.selection : undefined;
}

export function buildRoomFeedbackPreviewParams(
  input: RoomFeedbackDraftInput,
): Extract<RoomFeedbackParams, { action: "preview" }> | undefined {
  const selection = buildRoomFeedbackSelection(input);
  return selection ? { action: "preview", selection } : undefined;
}

export function buildRoomFeedbackSendParams(
  previewId: string,
): Extract<RoomFeedbackParams, { action: "send" }> | undefined {
  const parsed = roomFeedbackParamsSchema.safeParse({ action: "send", previewId });
  return parsed.success && parsed.data.action === "send" ? parsed.data : undefined;
}

export function formatRoomFeedbackRange(lineStart: number, lineEnd: number): string {
  return lineStart === lineEnd ? `L${lineStart}` : `L${lineStart}–L${lineEnd}`;
}

export function deriveRoomFeedbackPreviewView(
  result: Extract<RoomFeedbackResult, { status: "preview" }>,
): RoomFeedbackPreviewView {
  return {
    previewId: result.previewId,
    roomId: result.roomId,
    roomTitle: result.roomTitle,
    taskId: result.taskId,
    deliverable: result.deliverable,
    owner: result.owner,
    threadId: result.threadId,
    branch: result.branch,
    path: result.path,
    lineStart: result.lineStart,
    lineEnd: result.lineEnd,
    message: result.message,
    rangeLabel: formatRoomFeedbackRange(result.lineStart, result.lineEnd),
  };
}

export function parseRoomFeedbackResult(value: unknown): RoomFeedbackResult {
  return roomFeedbackResultSchema.parse(value);
}

export function classifyRoomFeedbackFailure(error: unknown): RoomFeedbackBlockKind {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : "";
  if (code === -32601 || code === 404) return "unsupported";
  if (/not found|method unavailable|unknown method|HTTP 404/iu.test(message)) return "unsupported";
  return "error";
}

export function createRoomFeedbackFlowState(): RoomFeedbackFlowState {
  return {
    phase: "idle",
    identityKey: undefined,
    selectionKey: undefined,
    preview: undefined,
    block: undefined,
    sentPreviewId: undefined,
    inFlightPreviewId: undefined,
  };
}

export function shouldClearRoomFeedback(
  state: RoomFeedbackFlowState,
  next: { readonly identityKey?: string; readonly selectionKey?: string },
): boolean {
  if (state.phase === "idle" && !state.preview && !state.block) return false;
  if (next.identityKey !== state.identityKey) return true;
  if (next.selectionKey !== state.selectionKey) return true;
  return false;
}

export function clearRoomFeedbackFlow(
  _state: RoomFeedbackFlowState = createRoomFeedbackFlowState(),
): RoomFeedbackFlowState {
  return createRoomFeedbackFlowState();
}

export function canDraftRoomFeedback(input: {
  readonly identity: RoomFeedbackIdentity | undefined;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly note: string;
  readonly phase: RoomFeedbackPhase;
  readonly unsupported: boolean;
}): boolean {
  if (input.unsupported) return false;
  if (!input.identity) return false;
  if (input.phase === "previewing" || input.phase === "sending" || input.phase === "sent") {
    return false;
  }
  if (input.phase === "blocked") return false;
  return (
    buildRoomFeedbackSelection({
      identity: input.identity,
      side: "new",
      lineStart: input.lineStart,
      lineEnd: input.lineEnd,
      note: input.note,
    }) !== undefined
  );
}

export function canConfirmRoomFeedbackSend(state: RoomFeedbackFlowState): boolean {
  return (
    state.phase === "preview" &&
    state.preview !== undefined &&
    state.inFlightPreviewId === undefined &&
    state.sentPreviewId === undefined
  );
}

export function beginRoomFeedbackPreview(
  state: RoomFeedbackFlowState,
  input: { readonly identityKey: string; readonly selectionKey: string },
): RoomFeedbackFlowState {
  if (state.phase === "previewing" || state.phase === "sending") return state;
  if (state.phase === "sent" || state.phase === "blocked") return state;
  return {
    ...createRoomFeedbackFlowState(),
    phase: "previewing",
    identityKey: input.identityKey,
    selectionKey: input.selectionKey,
  };
}

export function applyRoomFeedbackPreviewResult(
  state: RoomFeedbackFlowState,
  result: RoomFeedbackResult,
): RoomFeedbackFlowState {
  if (state.phase !== "previewing") return state;
  if (result.status === "preview") {
    return {
      ...state,
      phase: "preview",
      preview: deriveRoomFeedbackPreviewView(result),
      block: undefined,
    };
  }
  if (result.status === "sent") {
    return {
      ...state,
      phase: "blocked",
      preview: undefined,
      block: "unknown",
    };
  }
  return {
    ...state,
    phase: "blocked",
    preview: undefined,
    block: result.status,
  };
}

export function beginRoomFeedbackSend(state: RoomFeedbackFlowState): RoomFeedbackFlowState {
  if (!canConfirmRoomFeedbackSend(state) || !state.preview) return state;
  return {
    ...state,
    phase: "sending",
    inFlightPreviewId: state.preview.previewId,
  };
}

export function applyRoomFeedbackSendResult(
  state: RoomFeedbackFlowState,
  result: RoomFeedbackResult,
): RoomFeedbackFlowState {
  if (state.phase !== "sending" || !state.inFlightPreviewId) return state;
  if (result.status === "sent") {
    return {
      ...state,
      phase: "sent",
      sentPreviewId: state.inFlightPreviewId,
      inFlightPreviewId: undefined,
      block: undefined,
    };
  }
  if (result.status === "preview") {
    return {
      ...state,
      phase: "blocked",
      preview: undefined,
      inFlightPreviewId: undefined,
      block: "unknown",
    };
  }
  return {
    ...state,
    phase: "blocked",
    preview: undefined,
    inFlightPreviewId: undefined,
    block: result.status,
  };
}

export function applyRoomFeedbackRequestFailure(
  state: RoomFeedbackFlowState,
  error: unknown,
  action: "preview" | "send",
): RoomFeedbackFlowState {
  const kind = classifyRoomFeedbackFailure(error);
  if (action === "preview") {
    if (state.phase !== "previewing") return state;
    return {
      ...state,
      phase: kind === "unsupported" ? "idle" : "blocked",
      preview: undefined,
      block: kind,
    };
  }
  if (state.phase !== "sending") return state;
  return {
    ...state,
    phase: "blocked",
    preview: undefined,
    inFlightPreviewId: undefined,
    block: kind === "unsupported" ? "unknown" : kind === "error" ? "unknown" : kind,
  };
}

export function shouldAutoResubmitRoomFeedback(_state: RoomFeedbackFlowState): boolean {
  return false;
}

export async function finishRoomFeedbackSend(
  sending: RoomFeedbackFlowState,
  request: Promise<RoomFeedbackResult>,
  handlers: {
    readonly onReceipt: (receipt: RoomFeedbackReceipt) => void;
    readonly isCurrent: () => boolean;
    readonly onSent: () => void;
    readonly onBlocked: (state: RoomFeedbackFlowState) => void;
  },
): Promise<void> {
  const completed = await request.then(
    (result) => applyRoomFeedbackSendResult(sending, result),
    (error: unknown) => applyRoomFeedbackRequestFailure(sending, error, "send"),
  );
  // The workbench owns the receipt even when the originating composer has gone away.
  if (sending.preview && (completed.phase === "sent" || completed.block === "unknown")) {
    const { owner, path, rangeLabel } = sending.preview;
    handlers.onReceipt({
      status: completed.phase === "sent" ? "sent" : "unknown",
      owner,
      path,
      rangeLabel,
    });
  }
  if (!handlers.isCurrent()) return;
  if (completed.phase === "sent") handlers.onSent();
  else handlers.onBlocked(completed);
}

export function roomFeedbackRequiresReselection(state: RoomFeedbackFlowState): boolean {
  return (
    state.phase === "blocked" &&
    (state.block === "stale" ||
      state.block === "ambiguous" ||
      state.block === "unknown" ||
      state.block === "error")
  );
}
