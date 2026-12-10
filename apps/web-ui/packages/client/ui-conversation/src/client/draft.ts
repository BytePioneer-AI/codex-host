/** Semantic draft snapshots shared by storage, programmatic input, and editor restoration. */
import type {
  DraftInput,
  DraftReference,
  DraftSnapshot,
  Occurrence,
} from "./contract/draft-editor.ts";

type ReferenceAppearance = NonNullable<DraftReference["appearance"]>;

const VALID_APPEARANCES: ReadonlySet<unknown> = new Set<ReferenceAppearance>([
  "session",
  "file",
  "folder",
  "skill",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseReference(value: unknown): DraftReference | undefined {
  if (!isPlainRecord(value)) return undefined;
  const { source, ref, offset, length, label, appearance, clipboardText, invalid } = value;
  if (
    typeof source !== "string" ||
    typeof ref !== "string" ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    typeof length !== "number" ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    typeof label !== "string" ||
    typeof clipboardText !== "string" ||
    (appearance !== undefined && !VALID_APPEARANCES.has(appearance)) ||
    (invalid !== undefined && typeof invalid !== "boolean")
  ) {
    return undefined;
  }
  return {
    source,
    ref,
    offset,
    length,
    label,
    clipboardText,
    ...(appearance === undefined ? {} : { appearance: appearance as ReferenceAppearance }),
    ...(invalid === undefined ? {} : { invalid }),
  };
}

/**
 * Copy input into the semantic draft representation without editor runtime identities.
 * @param input - plain text or caller-owned structured content.
 * @returns an owned snapshot ready for editor import.
 */
export function resolveDraftInput(input: DraftInput): DraftSnapshot {
  if (typeof input === "string") return { text: input, references: [] };
  return { text: input.text, references: input.references.map(copyReference) };
}

/**
 * Decode persisted drafts, accepting the earlier plain-string representation.
 * @param value - JSON value read from browser storage.
 * @returns the decoded draft, or undefined for invalid data.
 */
export function parseStoredDraft(value: unknown): DraftSnapshot | undefined {
  if (typeof value === "string") return resolveDraftInput(value);
  if (!isPlainRecord(value)) return undefined;
  const { text, references: rawReferences } = value;
  if (typeof text !== "string" || !Array.isArray(rawReferences)) return undefined;

  const references: DraftReference[] = [];
  let end = 0;
  for (const item of rawReferences) {
    const reference = parseReference(item);
    if (reference === undefined) return undefined;
    if (reference.offset < end || reference.length !== reference.clipboardText.length) {
      return undefined;
    }
    end = reference.offset + reference.length;
    if (end > text.length || text.slice(reference.offset, end) !== reference.clipboardText) {
      return undefined;
    }
    references.push(reference);
  }

  return { text, references };
}

/**
 * Export reference identities without their editor-local occurrence ids.
 * @param text - current clipboard projection.
 * @param occurrences - matching reference projections from the same document revision.
 * @returns an editor-independent snapshot.
 */
export function snapshotDraft(text: string, occurrences: readonly Occurrence[]): DraftSnapshot {
  return {
    text,
    references: occurrences.map(copyReference),
  };
}

function copyReference(reference: DraftReference): DraftReference {
  return {
    source: reference.source,
    ref: reference.ref,
    offset: reference.offset,
    length: reference.length,
    label: reference.label,
    clipboardText: reference.clipboardText,
    ...(reference.appearance === undefined ? {} : { appearance: reference.appearance }),
    ...(reference.invalid === undefined ? {} : { invalid: reference.invalid }),
  };
}
