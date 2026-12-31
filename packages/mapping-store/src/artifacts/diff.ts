import type { ArtifactDiffFile } from "@codexhost/shared-contracts";

const MAX_DIFF_TEXT_CHARS = 256 * 1024;
const MAX_LCS_CELLS = 2_000_000;

const TEXT_MEDIA_TYPE_EXACT = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/xhtml+xml",
  "application/javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "image/svg+xml",
]);

export function isTextMediaType(mediaType: string): boolean {
  const normalized = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized.startsWith("text/")) return true;
  if (TEXT_MEDIA_TYPE_EXACT.has(normalized)) return true;
  return normalized.endsWith("+json") || normalized.endsWith("+xml");
}

export function looksBinaryBuffer(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.byteLength, 8_192);
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/gu, "\n");
  return (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n");
}

/**
 * Compute line-level addition and deletion counts between two UTF-8 text snapshots.
 * Uses exact prefix/suffix-trimmed LCS when bounded, falling back to multiset line accounting
 * for very large files so diffs remain fast and bounded in memory.
 */
export function computeLineDiffStats(
  oldText: string,
  newText: string,
): { readonly additions: number; readonly deletions: number } {
  if (oldText === newText) return { additions: 0, deletions: 0 };
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  let start = 0;
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start += 1;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const aLen = oldEnd - start + 1;
  const bLen = newEnd - start + 1;
  if (aLen <= 0) return { additions: Math.max(0, bLen), deletions: 0 };
  if (bLen <= 0) return { additions: 0, deletions: Math.max(0, aLen) };

  if (aLen * bLen <= MAX_LCS_CELLS) {
    const width = bLen + 1;
    let prev = new Uint32Array(width);
    let curr = new Uint32Array(width);
    for (let i = 1; i <= aLen; i += 1) {
      const lineA = oldLines[start + i - 1];
      curr.fill(0);
      for (let j = 1; j <= bLen; j += 1) {
        if (lineA === newLines[start + j - 1]) {
          curr[j] = prev[j - 1]! + 1;
        } else {
          const up = prev[j]!;
          const left = curr[j - 1]!;
          curr[j] = up >= left ? up : left;
        }
      }
      const swap = prev;
      prev = curr;
      curr = swap;
    }
    const lcs = prev[bLen]!;
    return { additions: bLen - lcs, deletions: aLen - lcs };
  }

  // Bounded O(N) fallback for huge files.
  const remaining = new Map<string, number>();
  for (let i = start; i <= oldEnd; i += 1) {
    const line = oldLines[i]!;
    remaining.set(line, (remaining.get(line) ?? 0) + 1);
  }
  let matched = 0;
  for (let j = start; j <= newEnd; j += 1) {
    const line = newLines[j]!;
    const count = remaining.get(line) ?? 0;
    if (count > 0) {
      matched += 1;
      remaining.set(line, count - 1);
    }
  }
  return { additions: bLen - matched, deletions: aLen - matched };
}

function truncateText(text: string): { readonly value: string; readonly truncated: boolean } {
  if (text.length <= MAX_DIFF_TEXT_CHARS) {
    return { value: text, truncated: false };
  }
  return { value: text.slice(0, MAX_DIFF_TEXT_CHARS), truncated: true };
}

export function buildArtifactDiffFile(input: {
  readonly path: string;
  readonly status: "added" | "removed" | "modified";
  readonly mediaType: string;
  readonly oldBuffer?: Buffer | undefined;
  readonly newBuffer?: Buffer | undefined;
}): ArtifactDiffFile {
  const oldBytes = input.oldBuffer?.byteLength ?? 0;
  const newBytes = input.newBuffer?.byteLength ?? 0;
  const binary =
    !isTextMediaType(input.mediaType) ||
    (input.oldBuffer !== undefined && looksBinaryBuffer(input.oldBuffer)) ||
    (input.newBuffer !== undefined && looksBinaryBuffer(input.newBuffer));

  if (binary) {
    return {
      path: input.path,
      status: input.status,
      mediaType: input.mediaType,
      binary: true,
      oldBytes,
      newBytes,
      additions: 0,
      deletions: 0,
    };
  }

  const oldFull = input.oldBuffer ? input.oldBuffer.toString("utf8") : "";
  const newFull = input.newBuffer ? input.newBuffer.toString("utf8") : "";
  const { additions, deletions } = computeLineDiffStats(oldFull, newFull);
  const oldTrimmed = truncateText(oldFull);
  const newTrimmed = truncateText(newFull);
  const truncated = oldTrimmed.truncated || newTrimmed.truncated;

  return {
    path: input.path,
    status: input.status,
    mediaType: input.mediaType,
    binary: false,
    oldBytes,
    newBytes,
    additions,
    deletions,
    ...(input.oldBuffer !== undefined ? { oldText: oldTrimmed.value } : {}),
    ...(input.newBuffer !== undefined ? { newText: newTrimmed.value } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}
