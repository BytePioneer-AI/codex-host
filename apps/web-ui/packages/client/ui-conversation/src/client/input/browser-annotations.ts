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
export interface AddBrowserAnnotationResult {
  readonly added: boolean;
  readonly updated: boolean;
  readonly limitReached: boolean;
  readonly id?: string;
}

/** Outcome of merging failed-send browser elements into the live composer draft. */
export interface MergeRestoredBrowserAnnotationsResult {
  readonly annotations: readonly BrowserElementAnnotation[];
  readonly droppedCount: number;
}

let uniqueAnnotationIdSeq = 0;

/** Mint a unique client-local chip ID for restored or colliding browser annotations. */
export function createUniqueBrowserAnnotationId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (typeof randomUuid === "string" && randomUuid !== "") {
    return `browser-element-${randomUuid}`;
  }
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
  if (!isBrowserElementAnnotation(incoming)) {
    return { next: list, result: { added: false, updated: false, limitReached: false } };
  }
  const key = browserAnnotationKey(incoming);
  const existingIndex = list.findIndex((item) => browserAnnotationKey(item) === key);
  if (existingIndex >= 0) {
    const existing = list[existingIndex]!;
    const preservedNote = existing.note ?? incoming.note;
    const updatedItem: BrowserElementAnnotation = withNormalizedNote(
      { ...incoming, id: existing.id },
      preservedNote,
    );
    const next = list.map((item, idx) => (idx === existingIndex ? updatedItem : item));
    return {
      next,
      result: { added: false, updated: true, limitReached: false, id: existing.id },
    };
  }
  if (list.length >= MAX_BROWSER_ANNOTATIONS) {
    return { next: list, result: { added: false, updated: false, limitReached: true } };
  }
  const usedIds = new Set(list.map((item) => item.id));
  const normalized = ensureUniqueId(withNormalizedNote(incoming, incoming.note), usedIds);
  return {
    next: [...list, normalized],
    result: { added: true, updated: false, limitReached: false, id: normalized.id },
  };
}

/** Append a batch of browser element annotations (e.g. queue edit or cancel restore). */
export function addBrowserAnnotationItems(
  list: readonly BrowserElementAnnotation[],
  incoming: readonly BrowserElementAnnotation[],
): readonly BrowserElementAnnotation[] {
  let next = list;
  for (const item of incoming) {
    const step = addBrowserAnnotationItem(next, item);
    next = step.next;
  }
  return next;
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
    if (step.result.limitReached) return null;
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
  const preservedCurrent: BrowserElementAnnotation[] = [];
  const currentIndexByKey = new Map<string, number>();
  const usedIds = new Set<string>();
  for (const item of current) {
    if (!isBrowserElementAnnotation(item)) continue;
    const key = browserAnnotationKey(item);
    if (currentIndexByKey.has(key)) continue;
    const unique = ensureUniqueId(item, usedIds);
    usedIds.add(unique.id);
    currentIndexByKey.set(key, preservedCurrent.length);
    preservedCurrent.push(unique);
    if (preservedCurrent.length === MAX_BROWSER_ANNOTATIONS) break;
  }

  let remaining = Math.max(0, MAX_BROWSER_ANNOTATIONS - preservedCurrent.length);
  const acceptedRestored: BrowserElementAnnotation[] = [];
  const seenRestored = new Set<string>();
  let droppedCount = 0;

  for (const item of restored) {
    if (!isBrowserElementAnnotation(item)) continue;
    const key = browserAnnotationKey(item);
    if (seenRestored.has(key)) continue;
    seenRestored.add(key);
    const existingIndex = currentIndexByKey.get(key);
    if (existingIndex !== undefined) {
      const existing = preservedCurrent[existingIndex]!;
      if (existing.note === undefined && item.note !== undefined) {
        preservedCurrent[existingIndex] = withNormalizedNote(existing, item.note);
      }
      continue;
    }
    if (remaining > 0) {
      const unique = ensureUniqueId(item, usedIds);
      usedIds.add(unique.id);
      acceptedRestored.push(unique);
      remaining -= 1;
    } else {
      droppedCount += 1;
    }
  }

  return {
    annotations: [...acceptedRestored, ...preservedCurrent],
    droppedCount,
  };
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
