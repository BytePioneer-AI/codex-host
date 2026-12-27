/**
 * Pure draft state helpers for picked sidebar-browser elements, prompt composition,
 * and failed-send restoration synchronization.
 */
import {
  composeAnnotatedMessage,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts/annotations";
import type { Occurrence } from "../contract/draft-editor.ts";
import type { DraftResponseAnnotation, DraftResponseAnnotationInput } from "../contract/input.ts";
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
  const normalized = withNormalizedNote(incoming, incoming.note);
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
 * Prepend failed-send browser elements ahead of newly picked ones, deduplicating by
 * `(canonicalUrl, selector)` while respecting `MAX_BROWSER_ANNOTATIONS`.
 */
export function mergeRestoredBrowserAnnotations(
  restored: readonly BrowserElementAnnotation[],
  current: readonly BrowserElementAnnotation[],
): readonly BrowserElementAnnotation[] {
  if (restored.length === 0) return current;
  const out: BrowserElementAnnotation[] = [];
  const seen = new Set<string>();
  for (const item of [...restored, ...current]) {
    if (!isBrowserElementAnnotation(item)) continue;
    const key = browserAnnotationKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length === MAX_BROWSER_ANNOTATIONS) break;
  }
  return out;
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

/** Shallow-copy a draft response annotation input with trimmed text. */
export function copyResponseAnnotationInput(
  annotation: DraftResponseAnnotationInput,
): DraftResponseAnnotationInput {
  return {
    text: annotation.text.trim(),
    ...(annotation.annotation === undefined ? {} : { annotation: annotation.annotation }),
    ...(annotation.from === undefined ? {} : { from: annotation.from }),
    ...(annotation.sourceId === undefined ? {} : { sourceId: annotation.sourceId }),
    ...(annotation.seq === undefined ? {} : { seq: annotation.seq }),
    ...(annotation.anchor === undefined ? {} : { anchor: annotation.anchor }),
  };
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
  return {
    draft,
    occurrences,
    responseAnnotations: [
      ...restoredResponse,
      ...currentResponseAnnotations.filter((annotation) => !seenResponse.has(annotation.id)),
    ],
    browserAnnotations: mergeRestoredBrowserAnnotations(restoredBrowser, currentBrowserAnnotations),
  };
}
