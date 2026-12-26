import type { HostObservable } from "./renderer.ts";

/**
 * A list-entry display label: a plain string, or a thunk re-evaluated per
 * read so registration-time text (nav rows, tabs) follows the active locale
 * without re-registration. Owners resolve through {@link resolveSlotLabel}.
 */
export type SlotLabel = string | (() => string);

/**
 * A list-entry badge indicator: either a static boolean or a reactive
 * HostObservable<boolean> so badges (such as update availability) stay live
 * without re-registering or remounting the slot entry.
 */
export type SlotBadge = boolean | HostObservable<boolean>;

/**
 * Optional list-entry search keywords: either a static string list or a thunk
 * re-evaluated per read so locale-aware keywords follow the active locale.
 * Owners resolve through {@link resolveSlotKeywords}.
 */
export type SlotKeywords = readonly string[] | (() => readonly string[]);

/**
 * Resolve a possibly-thunked list label at read time (thunks follow the
 * active locale; owners projecting ledger rows call this instead of reading
 * `options.label` raw).
 * @param label - the stored label.
 * @returns the display string, or undefined when the entry declared none.
 */
export function resolveSlotLabel(label: SlotLabel | undefined): string | undefined {
  return typeof label === "function" ? label() : label;
}

/**
 * Resolve possibly-thunked list search keywords at read time.
 * @param keywords - the stored keyword list or thunk.
 * @returns the keyword list, or undefined when the entry declared none.
 */
export function resolveSlotKeywords(
  keywords: SlotKeywords | undefined,
): readonly string[] | undefined {
  return typeof keywords === "function" ? keywords() : keywords;
}
