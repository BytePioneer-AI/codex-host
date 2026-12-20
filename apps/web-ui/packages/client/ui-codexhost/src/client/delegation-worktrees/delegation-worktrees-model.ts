/**
 * Pure draft / preview / launch model for explicit Separate worktrees.
 * Paths and destinations come only from server preview; the UI never synthesizes them.
 */
import {
  formatDelegationMentionLink,
  stripDelegationMentions,
  type DelegationMention,
} from "@codexhost/shared-contracts/mentions";
import {
  overlappingWorktreeOwners,
  WORKTREE_BATCH_LIMIT,
} from "@codexhost/shared-contracts/delegation-worktrees";
import type {
  WorktreeLaunchParams,
  WorktreeLaunchResult,
  WorktreePreviewParams,
  WorktreePreviewResult,
} from "@codexhost/shared-contracts";

/** One editable owner assignment before preview. */
export interface WorktreeDraftTarget {
  readonly id: string;
  readonly harnessId: string;
  readonly label: string;
  readonly branch: string;
  readonly task: string;
  readonly files: readonly string[];
}

/** Local catalog row used when the dialog adds owners without a # draft. */
export interface WorktreeCatalogHarness {
  readonly id: string;
  readonly name: string;
}

/** Classified Host / transport failure that must not fall back to launch. */
export type WorktreeBlockKind =
  "offline" | "safe-mode" | "unsupported" | "stale" | "unknown" | "error";

export interface WorktreeBlock {
  readonly kind: WorktreeBlockKind;
  readonly message: string;
  readonly rejectedBeforeDispatch?: boolean;
  readonly canRetire?: boolean;
}

export type WorktreeFlowPhase =
  "edit" | "previewing" | "preview" | "launching" | "result" | "blocked";

export interface WorktreeLaunchRowView {
  readonly id: string;
  readonly branch: string;
  readonly path: string;
  readonly status: "started" | "failed" | "unknown";
  readonly threadId?: string;
  readonly retained: boolean;
  readonly message?: string;
}

export interface WorktreeFlowState {
  readonly parentThreadId: string;
  readonly targets: readonly WorktreeDraftTarget[];
  readonly phase: WorktreeFlowPhase;
  readonly preview: WorktreePreviewResult | undefined;
  readonly launchRows: readonly WorktreeLaunchRowView[];
  readonly block: WorktreeBlock | undefined;
  /** Target ids that already started; never included in a later launch. */
  readonly completedIds: ReadonlySet<string>;
  /** Keep the exact confirmed batch until its outcome is known or the dialog closes. */
  readonly pendingLaunch: WorktreeLaunchParams | undefined;
}

const TARGET_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

/** Mentions that Separate worktrees can own: local Harness only (no Role / remote Host). */
export function isLocalHarnessMention(mention: DelegationMention): boolean {
  return (
    mention.harnessId !== undefined &&
    mention.hostId === undefined &&
    mention.roleSlug === undefined
  );
}

/**
 * Collect unique local Harness mentions from composer text (and optional chip refs).
 * `#` insert remains text-only; this only reads carriers already in the draft.
 */
export function extractLocalHarnessMentionsFromDraft(
  text: string,
  references?: readonly { readonly ref: string; readonly label?: string }[],
): DelegationMention[] {
  const mentions: DelegationMention[] = [];
  const seen = new Set<string>();
  const push = (mention: DelegationMention): void => {
    if (!isLocalHarnessMention(mention) || mention.harnessId === undefined) return;
    const key = mention.harnessId;
    if (seen.has(key)) return;
    seen.add(key);
    mentions.push(mention);
  };
  for (const reference of references ?? []) {
    const fromRef = stripDelegationMentions(reference.ref).mentions;
    for (const mention of fromRef) push(mention);
  }
  for (const mention of stripDelegationMentions(text).mentions) push(mention);
  return mentions;
}

/** Count distinct local Harness ids in a mention list. */
export function countLocalHarnessMentions(mentions: readonly DelegationMention[]): number {
  const seen = new Set<string>();
  for (const mention of mentions) {
    if (!isLocalHarnessMention(mention) || mention.harnessId === undefined) continue;
    seen.add(mention.harnessId);
  }
  return seen.size;
}

/** True when the draft has enough distinct local Harnesses for the Separate worktrees action. */
export function shouldOfferSeparateWorktrees(mentions: readonly DelegationMention[]): boolean {
  return countLocalHarnessMentions(mentions) >= 2;
}

/** Shared request body after stripping mention carriers (editable per target later). */
export function sharedTaskFromDraftText(text: string): string {
  // Remove leading chooser chips only. Preserve inline references, code and line breaks.
  let task = text.trim();
  for (const mention of stripDelegationMentions(text).mentions) {
    const link = formatDelegationMentionLink(mention);
    if (task.startsWith(link)) task = task.slice(link.length).trimStart();
  }
  return stripDelegationMentions(task).text;
}

/** Suggest an editable branch from Harness id + label; Host still validates. */
export function suggestWorktreeBranch(harnessId: string, label: string, index: number): string {
  const slug = (label || harnessId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  const base = slug.length > 0 ? slug : harnessId;
  const suffix = index > 0 ? `-${String(index + 1)}` : "";
  return `codexhost/${base}${suffix}`.slice(0, 160);
}

function allocateTargetId(harnessId: string, used: Set<string>): string {
  const base = harnessId.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 56) || "target";
  let candidate = base.slice(0, 64);
  let n = 2;
  while (used.has(candidate) || !TARGET_ID_PATTERN.test(candidate)) {
    const suffix = `-${String(n)}`;
    candidate = `${base.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
    n += 1;
  }
  used.add(candidate);
  return candidate;
}

/** Build editable draft rows from # mentions (or catalog picks) and optional shared task. */
export function buildWorktreeDraftTargets(
  mentions: readonly DelegationMention[],
  sharedTask = "",
  options?: { readonly limit?: number },
): WorktreeDraftTarget[] {
  const limit = options?.limit ?? WORKTREE_BATCH_LIMIT;
  const used = new Set<string>();
  const rows: WorktreeDraftTarget[] = [];
  let index = 0;
  for (const mention of mentions) {
    if (!isLocalHarnessMention(mention) || mention.harnessId === undefined) continue;
    if (rows.length >= limit) break;
    const id = allocateTargetId(mention.harnessId, used);
    rows.push({
      id,
      harnessId: mention.harnessId,
      label: mention.label.trim() || mention.harnessId,
      branch: suggestWorktreeBranch(mention.harnessId, mention.label, index),
      task: sharedTask,
      files: [],
    });
    index += 1;
  }
  return rows;
}

/** Parse one literal file or directory claim per line. */
export function parseWorktreeFileClaims(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split("\n")) {
    const name = part.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** Format claims back into an editable multiline string. */
export function formatWorktreeFileClaims(files: readonly string[]): string {
  return files.join("\n");
}

export function createWorktreeFlowState(
  parentThreadId: string,
  targets: readonly WorktreeDraftTarget[] = [],
): WorktreeFlowState {
  return {
    parentThreadId,
    targets,
    phase: "edit",
    preview: undefined,
    launchRows: [],
    block: undefined,
    completedIds: new Set(),
    pendingLaunch: undefined,
  };
}

export function replaceWorktreeTargets(
  state: WorktreeFlowState,
  targets: readonly WorktreeDraftTarget[],
): WorktreeFlowState {
  return {
    ...state,
    targets,
    phase: "edit",
    preview: undefined,
    block: undefined,
    pendingLaunch: undefined,
  };
}

export function updateWorktreeTarget(
  state: WorktreeFlowState,
  id: string,
  patch: Partial<Omit<WorktreeDraftTarget, "id" | "harnessId">>,
): WorktreeFlowState {
  const targets = state.targets.map((row) =>
    row.id === id
      ? {
          ...row,
          ...patch,
          files: patch.files !== undefined ? [...patch.files] : row.files,
        }
      : row,
  );
  return replaceWorktreeTargets(state, targets);
}

export function addWorktreeTargetFromCatalog(
  state: WorktreeFlowState,
  harness: WorktreeCatalogHarness,
): WorktreeFlowState {
  if (state.targets.length >= WORKTREE_BATCH_LIMIT) return state;
  const used = new Set(state.targets.map((row) => row.id));
  const id = allocateTargetId(harness.id, used);
  const next: WorktreeDraftTarget = {
    id,
    harnessId: harness.id,
    label: harness.name.trim() || harness.id,
    branch: suggestWorktreeBranch(harness.id, harness.name, state.targets.length),
    task: state.targets[0]?.task ?? "",
    files: [],
  };
  return replaceWorktreeTargets(state, [...state.targets, next]);
}

export function removeWorktreeTarget(state: WorktreeFlowState, id: string): WorktreeFlowState {
  return replaceWorktreeTargets(
    state,
    state.targets.filter((row) => row.id !== id),
  );
}

/** Client-side overlap owners for the same literal claims (server still authoritative). */
export function clientOverlapOwnerIds(
  targets: readonly WorktreeDraftTarget[],
): ReadonlySet<string> {
  return new Set(overlappingWorktreeOwners(targets));
}

export interface WorktreeDraftValidation {
  readonly ok: boolean;
  readonly reasons: readonly ("empty" | "task" | "branch" | "overlap" | "completed-only")[];
  readonly overlapIds: ReadonlySet<string>;
}

/** Targets still eligible for preview/launch (never replay completed starts). */
export function pendingWorktreeTargets(
  state: Pick<WorktreeFlowState, "targets" | "completedIds">,
): WorktreeDraftTarget[] {
  return state.targets.filter((row) => !state.completedIds.has(row.id));
}

export function validateWorktreeDraft(
  state: Pick<WorktreeFlowState, "targets" | "completedIds">,
): WorktreeDraftValidation {
  const pending = pendingWorktreeTargets(state);
  const reasons: WorktreeDraftValidation["reasons"][number][] = [];
  if (pending.length === 0) {
    reasons.push(state.targets.length > 0 ? "completed-only" : "empty");
  }
  if (pending.some((row) => row.task.trim().length === 0)) reasons.push("task");
  if (pending.some((row) => row.branch.trim().length === 0)) reasons.push("branch");
  // A completed sibling still owns its files when a failed assignment is edited.
  const overlapIds = clientOverlapOwnerIds(state.targets);
  if (overlapIds.size > 0) reasons.push("overlap");
  return { ok: reasons.length === 0, reasons, overlapIds };
}

export function buildWorktreePreviewParams(
  state: Pick<WorktreeFlowState, "parentThreadId" | "targets" | "completedIds">,
): WorktreePreviewParams | undefined {
  const validation = validateWorktreeDraft(state);
  if (!validation.ok) return undefined;
  const targets = pendingWorktreeTargets(state).map((row) => ({
    id: row.id,
    harnessId: row.harnessId as WorktreePreviewParams["targets"][number]["harnessId"],
    branch: row.branch.trim(),
    task: row.task.trim(),
    files: [...row.files],
  }));
  return {
    parentThreadId: state.parentThreadId as WorktreePreviewParams["parentThreadId"],
    targets,
  };
}

/** Preview blocks launch when any remaining target has issues. */
export function previewHasBlockingIssues(
  preview: WorktreePreviewResult,
  completedIds: ReadonlySet<string>,
): boolean {
  return preview.targets.some((row) => !completedIds.has(row.id) && row.issues.length > 0);
}

export function canRequestPreview(state: WorktreeFlowState): boolean {
  if (
    state.block?.kind === "unknown" ||
    state.phase === "previewing" ||
    state.phase === "launching"
  )
    return false;
  return validateWorktreeDraft(state).ok;
}

export function canConfirmLaunch(state: WorktreeFlowState): boolean {
  if (state.phase !== "preview" || state.preview === undefined) return false;
  const requested = pendingWorktreeTargets(state);
  if (
    requested.length !== state.preview.targets.length ||
    state.preview.targets.some(
      (row, i) => row.id !== requested[i]?.id || row.branch !== requested[i]?.branch.trim(),
    )
  )
    return false;
  if (state.pendingLaunch !== undefined) return false;
  if (!validateWorktreeDraft(state).ok) return false;
  if (previewHasBlockingIssues(state.preview, state.completedIds)) return false;
  return true;
}

export function beginWorktreePreview(state: WorktreeFlowState): WorktreeFlowState {
  if (!canRequestPreview(state)) return state;
  return {
    ...state,
    phase: "previewing",
    preview: undefined,
    block: undefined,
    pendingLaunch: undefined,
  };
}

export function applyWorktreePreviewSuccess(
  state: WorktreeFlowState,
  preview: WorktreePreviewResult,
): WorktreeFlowState {
  if (state.phase !== "previewing") return state;
  return {
    ...state,
    phase: "preview",
    preview,
    block: undefined,
  };
}

export function applyWorktreeBlock(
  state: WorktreeFlowState,
  block: WorktreeBlock,
): WorktreeFlowState {
  const rejected = block.kind === "stale" || block.rejectedBeforeDispatch === true;
  if (!rejected && state.phase === "launching" && state.preview !== undefined) {
    return applyWorktreeLaunchResult(state, {
      status: "result",
      targets: state.preview.targets.map(({ id, path, branch }) => ({
        id,
        path,
        branch,
        status: "unknown" as const,
        retained: false,
        message: "",
      })),
    });
  }
  return {
    ...state,
    phase: "blocked",
    preview: rejected ? undefined : state.preview,
    block,
    pendingLaunch: undefined,
  };
}

export function beginWorktreeLaunch(
  state: WorktreeFlowState,
  requestId: string,
): { readonly state: WorktreeFlowState; readonly params: WorktreeLaunchParams } | undefined {
  if (!canConfirmLaunch(state) || state.preview === undefined) return undefined;
  const draft = buildWorktreePreviewParams(state);
  if (draft === undefined) return undefined;
  const params: WorktreeLaunchParams = {
    ...draft,
    revision: state.preview.revision,
    requestId,
    // Acknowledge exactly the policy the Host disclosed in the preview the user confirmed.
    acknowledgedExecution: state.preview.execution,
  };
  return {
    state: {
      ...state,
      phase: "launching",
      block: undefined,
      pendingLaunch: params,
    },
    params,
  };
}

export function worktreeStatusRequest(
  state: WorktreeFlowState,
  retire = false,
): WorktreeLaunchParams | undefined {
  if (state.phase !== "blocked" || state.block?.kind !== "unknown" || !state.pendingLaunch) {
    return undefined;
  }
  if (retire) {
    if (!state.block.canRetire) return undefined;
    return { ...state.pendingLaunch, retireIfMissing: true };
  }
  return { ...state.pendingLaunch, lookupOnly: true };
}

export function applyWorktreeLaunchResult(
  state: WorktreeFlowState,
  result: WorktreeLaunchResult,
): WorktreeFlowState {
  if (state.phase !== "launching") return state;
  if (result.status === "retired") return returnToWorktreeEdit({ ...state, block: undefined });
  if (result.status === "stale") {
    if (state.block?.kind === "unknown" && state.pendingLaunch) {
      // A missing record alone cannot rule out a delayed launch.
      const canRetire = state.pendingLaunch.targets.every((row) => !state.completedIds.has(row.id));
      return { ...state, phase: "blocked", block: { ...state.block, canRetire } };
    }
    return applyWorktreeBlock(state, {
      kind: "stale",
      message: "stale",
    });
  }
  const completedIds = new Set(state.completedIds);
  const launchRows: WorktreeLaunchRowView[] = state.launchRows.filter((row) =>
    state.completedIds.has(row.id),
  );
  let sawUnknown = false;
  for (const row of result.targets) {
    // A status check returns the entire original batch, including known successes.
    if (state.completedIds.has(row.id)) continue;
    if (row.status === "started") {
      completedIds.add(row.id);
      launchRows.push({
        id: row.id,
        branch: row.branch,
        path: row.path,
        status: "started",
        threadId: row.threadId,
        retained: true,
      });
      continue;
    }
    if (row.status === "unknown") sawUnknown = true;
    launchRows.push({
      id: row.id,
      branch: row.branch,
      path: row.path,
      status: row.status,
      retained: row.retained,
      message: row.message,
    });
  }
  if (sawUnknown) {
    return {
      ...state,
      phase: "blocked",
      launchRows,
      completedIds,
      block: { kind: "unknown", message: "unknown" },
      preview: undefined,
    };
  }
  return {
    ...state,
    phase: "result",
    launchRows,
    completedIds,
    block: undefined,
    pendingLaunch: undefined,
    // Keep preview paths visible after partial failure; hide on full success edit return.
    preview: state.preview,
  };
}

/** Return to edit after result / block without clearing completed starts. */
export function returnToWorktreeEdit(state: WorktreeFlowState): WorktreeFlowState {
  if (state.block?.kind === "unknown") return state;
  return {
    ...state,
    phase: "edit",
    preview: undefined,
    block: undefined,
    pendingLaunch: undefined,
    launchRows: state.launchRows.filter((row) => state.completedIds.has(row.id)),
  };
}

/** Map RPC / transport failures to a hard block (no silent launch fallback). */
export function classifyWorktreeRequestError(error: unknown): WorktreeBlock {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code: unknown }).code)
      : "";
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "Request failed.";
  const lowered = `${code} ${message}`.toLowerCase();
  if (error instanceof Error && "status" in error && error.status === 403 && code === "-32000") {
    return {
      kind: lowered.includes("safe mode") ? "safe-mode" : "error",
      message,
      rejectedBeforeDispatch: true,
    };
  }
  if (
    code === "offline" ||
    code === "timeout" ||
    code === "host/offline" ||
    /offline|network|failed to fetch|timeout/u.test(lowered)
  ) {
    return { kind: "offline", message };
  }
  if (code === "safe-mode" || code === "safeMode" || /safe[-\s]?mode/u.test(lowered)) {
    return { kind: "safe-mode", message };
  }
  if (code === "-32601" || code === "unsupported" || /unsupported/u.test(lowered)) {
    return { kind: "unsupported", message };
  }
  if (code === "stale" || /stale|changed preview|revision/u.test(lowered)) {
    return { kind: "stale", message };
  }
  if (code === "unknown" || /unknown outcome/u.test(lowered)) {
    return { kind: "unknown", message };
  }
  return { kind: "error", message };
}

/** Short SHA display for preview chrome. */
export function shortenWorktreeSha(sha: string, length = 12): string {
  return sha.length <= length ? sha : sha.slice(0, length);
}
