/**
 * Pure draft state helpers for picked sidebar-browser elements, prompt composition,
 * and failed-send restoration synchronization.
 */
import {
  composeAnnotatedMessage,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts/annotations";
import type { Occurrence } from "../contract/draft-editor.ts";
import type { DraftResponseAnnotation } from "../contract/input.ts";
import {
  BROWSER_ANNOTATION_LIMITS,
  MAX_BROWSER_ANNOTATIONS,
  browserAnnotationKey,
  formatBrowserAnnotationsPrompt,
  isBrowserElementAnnotation,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";

/** Outcome of attaching one picked browser element to a composer draft. */
export type AddBrowserAnnotationResult =
  | { readonly status: "added" | "updated"; readonly id: string }
  | { readonly status: "limit" | "invalid" };

/** Outcome of merging failed-send browser elements into the live composer draft. */
export interface MergeRestoredBrowserAnnotationsResult {
  readonly annotations: readonly BrowserElementAnnotation[];
  readonly droppedCount: number;
}

let uniqueAnnotationIdSeq = 0;

/** Mint a unique client-local chip ID for restored or colliding browser annotations. */
export function createUniqueBrowserAnnotationId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) return `browser-element-${randomUuid}`;
  uniqueAnnotationIdSeq += 1;
  return `browser-element-local-${String(uniqueAnnotationIdSeq)}`;
}

function ensureUniqueId(
  item: BrowserElementAnnotation,
  usedIds: ReadonlySet<string>,
): BrowserElementAnnotation {
  if (!usedIds.has(item.id)) return item;
  let nextId = createUniqueBrowserAnnotationId();
  while (usedIds.has(nextId)) nextId = createUniqueBrowserAnnotationId();
  return { ...item, id: nextId };
}

/** Trim and cap a browser element's optional user note to the contract limit. */
export function normalizeBrowserAnnotationNote(note: string | undefined): string | undefined {
  if (note === undefined) return undefined;
  const trimmed = note.trim();
  if (trimmed === "") return undefined;
  return trimmed.length <= BROWSER_ANNOTATION_LIMITS.note
    ? trimmed
    : trimmed.slice(0, BROWSER_ANNOTATION_LIMITS.note);
}

function withNormalizedNote(
  item: BrowserElementAnnotation,
  note: string | undefined,
): BrowserElementAnnotation {
  const normalized = normalizeBrowserAnnotationNote(note);
  const { note: _omitted, ...rest } = item;
  return normalized === undefined ? rest : { ...rest, note: normalized };
}

/**
 * Add or update one browser element annotation in draft order.
 * Matching `(canonicalUrl, selector)` entries update in place while keeping their
 * original `id` and any existing user `note`.
 */
export function addBrowserAnnotationItem(
  list: readonly BrowserElementAnnotation[],
  incoming: BrowserElementAnnotation,
): {
  readonly next: readonly BrowserElementAnnotation[];
  readonly result: AddBrowserAnnotationResult;
} {
  if (!isBrowserElementAnnotation(incoming)) return { next: list, result: { status: "invalid" } };
  const key = browserAnnotationKey(incoming);
  const index = list.findIndex((item) => browserAnnotationKey(item) === key);
  const previous = list[index];
  if (!previous && list.length >= MAX_BROWSER_ANNOTATIONS)
    return { next: list, result: { status: "limit" } };

  const chip = previous
    ? { ...incoming, id: previous.id }
    : ensureUniqueId(incoming, new Set(list.map((item) => item.id)));
  const next = list.slice();
  next[previous ? index : next.length] = withNormalizedNote(chip, previous?.note ?? chip.note);
  return { next, result: { status: previous ? "updated" : "added", id: chip.id } };
}

/** Append a batch of browser element annotations (e.g. queue edit or cancel restore). */
export function addBrowserAnnotationItems(
  list: readonly BrowserElementAnnotation[],
  incoming: readonly BrowserElementAnnotation[],
): readonly BrowserElementAnnotation[] {
  return incoming.reduce<readonly BrowserElementAnnotation[]>(
    (draft, item) => addBrowserAnnotationItem(draft, item).next,
    list,
  );
}

/**
 * Atomically append a batch of browser annotations, returning `null` if any item
 * would exceed `MAX_BROWSER_ANNOTATIONS` so callers can avoid consuming pending restores.
 */
export function tryAddBrowserAnnotationItems(
  list: readonly BrowserElementAnnotation[],
  incoming: readonly BrowserElementAnnotation[],
): readonly BrowserElementAnnotation[] | null {
  let next = list;
  for (const item of incoming) {
    const step = addBrowserAnnotationItem(next, item);
    if (step.result.status === "limit") return null;
    next = step.next;
  }
  return next;
}

/** Update the optional note on one attached browser element by `id`. */
export function updateBrowserAnnotationNoteItem(
  list: readonly BrowserElementAnnotation[],
  id: string,
  note: string | undefined,
): {
  readonly next: readonly BrowserElementAnnotation[];
  readonly updated: BrowserElementAnnotation | undefined;
} {
  const normalized = normalizeBrowserAnnotationNote(note);
  let updated: BrowserElementAnnotation | undefined;
  const next = list.map((item) => {
    if (item.id !== id) return item;
    if (item.note === normalized) return item;
    updated = withNormalizedNote(item, normalized);
    return updated;
  });
  return { next: updated === undefined ? list : next, updated };
}

/** Remove one attached browser element by `id`. */
export function removeBrowserAnnotationItem(
  list: readonly BrowserElementAnnotation[],
  id: string,
): readonly BrowserElementAnnotation[] {
  const next = list.filter((item) => item.id !== id);
  return next.length === list.length ? list : next;
}

/**
 * Merge failed-send browser elements into the live composer draft without ever
 * dropping or overwriting annotations the user has currently staged.
 * Current draft items reserve capacity first; non-conflicting restored items fill
 * remaining slots up to `MAX_BROWSER_ANNOTATIONS`, and any excess is reported.
 */
export function mergeRestoredBrowserAnnotations(
  restored: readonly BrowserElementAnnotation[],
  current: readonly BrowserElementAnnotation[],
): MergeRestoredBrowserAnnotationsResult {
  if (restored.length === 0) return { annotations: current, droppedCount: 0 };
  const live = new Map<string, BrowserElementAnnotation>();
  const ids = new Set<string>();
  function reserve(item: BrowserElementAnnotation) {
    const chip = ensureUniqueId(item, ids);
    ids.add(chip.id);
    return chip;
  }
  for (const item of current) {
    if (!isBrowserElementAnnotation(item)) continue;
    const key = browserAnnotationKey(item);
    if (!live.has(key)) live.set(key, reserve(item));
    if (live.size === MAX_BROWSER_ANNOTATIONS) break;
  }

  const prefix: BrowserElementAnnotation[] = [];
  const seen = new Set<string>();
  let droppedCount = 0;
  for (const item of restored) {
    if (!isBrowserElementAnnotation(item)) continue;
    const key = browserAnnotationKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    const staged = live.get(key);
    if (staged) {
      if (staged.note === undefined && item.note !== undefined)
        live.set(key, withNormalizedNote(staged, item.note));
    } else if (ids.size < MAX_BROWSER_ANNOTATIONS) prefix.push(reserve(item));
    else droppedCount++;
  }
  return { annotations: prefix.concat([...live.values()]), droppedCount };
}

/** Compose the final prompt text with optional leading response annotations and trailing browser elements. */
export function composeSubmissionPromptText(
  responseAnnotations: readonly ResponseAnnotation[],
  browserAnnotations: readonly BrowserElementAnnotation[],
  trimmedDraft: string,
): string {
  return formatBrowserAnnotationsPrompt(
    composeAnnotatedMessage(responseAnnotations, trimmedDraft),
    browserAnnotations,
  );
}

/** Replace one annotation entry by `id` across prefix and failed detached records. */
export function syncFailedRecordItem<
  T extends { readonly id: string },
  K extends string,
  R extends Record<K, readonly T[]>,
>(prefix: R | undefined, detached: Map<number, R>, field: K, updated: T): R | undefined {
  const replace = (list: readonly T[]): readonly T[] | null => {
    let changed = false;
    const mapped = list.map((entry) => {
      if (entry.id !== updated.id) return entry;
      changed = true;
      return updated;
    });
    return changed ? mapped : null;
  };
  let nextPrefix = prefix;
  if (prefix !== undefined) {
    const next = replace(prefix[field]);
    if (next !== null) nextPrefix = { ...prefix, [field]: next };
  }
  for (const [seq, record] of detached) {
    const next = replace(record[field]);
    if (next !== null) detached.set(seq, { ...record, [field]: next });
  }
  return nextPrefix;
}

/** Drop one annotation entry by `id` from prefix and failed detached records. */
export function forgetFailedRecordItem<
  T extends { readonly id: string },
  K extends string,
  R extends Record<K, readonly T[]>,
>(prefix: R | undefined, detached: Map<number, R>, field: K, id: string): R | undefined {
  let nextPrefix = prefix;
  if (prefix !== undefined) {
    const kept = prefix[field].filter((entry) => entry.id !== id);
    if (kept.length !== prefix[field].length) nextPrefix = { ...prefix, [field]: kept };
  }
  for (const [seq, record] of detached) {
    const kept = record[field].filter((entry) => entry.id !== id);
    if (kept.length !== record[field].length) detached.set(seq, { ...record, [field]: kept });
  }
  return nextPrefix;
}

/** Rebuild failed detached sends + live prefix in submission order into one composer snapshot. */
export function mergeFailedDraftRecords(
  records: readonly {
    readonly draft: string;
    readonly occurrences: readonly Occurrence[];
    readonly responseAnnotations: readonly DraftResponseAnnotation[];
    readonly browserAnnotations: readonly BrowserElementAnnotation[];
  }[],
  currentResponseAnnotations: readonly DraftResponseAnnotation[],
  currentBrowserAnnotations: readonly BrowserElementAnnotation[],
): {
  readonly draft: string;
  readonly occurrences: Occurrence[];
  readonly responseAnnotations: readonly DraftResponseAnnotation[];
  readonly browserAnnotations: readonly BrowserElementAnnotation[];
  readonly browserAnnotationsDropped: number;
} {
  const separator = "\n\n";
  let draft = "";
  const occurrences: Occurrence[] = [];
  const restoredResponse: DraftResponseAnnotation[] = [];
  const restoredBrowser: BrowserElementAnnotation[] = [];
  for (const record of records) {
    restoredResponse.push(...record.responseAnnotations);
    restoredBrowser.push(...record.browserAnnotations);
    if (record.draft === "") continue;
    const base = draft.length + (draft === "" ? 0 : separator.length);
    if (draft !== "") draft += separator;
    draft += record.draft;
    for (const occurrence of record.occurrences) {
      occurrences.push({ ...occurrence, offset: base + occurrence.offset });
    }
  }
  const seenResponse = new Set(restoredResponse.map((annotation) => annotation.id));
  const mergedBrowser = mergeRestoredBrowserAnnotations(restoredBrowser, currentBrowserAnnotations);
  return {
    draft,
    occurrences,
    responseAnnotations: [
      ...restoredResponse,
      ...currentResponseAnnotations.filter((annotation) => !seenResponse.has(annotation.id)),
    ],
    browserAnnotations: mergedBrowser.annotations,
    browserAnnotationsDropped: mergedBrowser.droppedCount,
  };
}
