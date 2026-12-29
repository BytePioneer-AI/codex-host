/** Pure burst-revision grouping for Artifact version history drawers. */
import type { ArtifactVersionSummary } from "@codexhost/shared-contracts/artifacts";

export const DEFAULT_VERSION_BURST_WINDOW_MS = 5 * 60 * 1000;
const MIN_BURST_SIZE = 3;

export interface VersionHistorySingleItem {
  readonly kind: "single";
  readonly key: string;
  readonly entry: ArtifactVersionSummary;
}

export interface VersionHistoryBurstGroup {
  readonly kind: "burst";
  readonly key: string;
  /** Most recent revision in the burst, kept visible as the group head. */
  readonly head: ArtifactVersionSummary;
  /** Earlier intermediate revisions in the burst, ordered descending by version. */
  readonly collapsedVersions: readonly ArtifactVersionSummary[];
  readonly totalCount: number;
}

export type VersionHistoryListItem = VersionHistorySingleItem | VersionHistoryBurstGroup;

function isBurstCandidate(entry: ArtifactVersionSummary): boolean {
  return entry.authorKind === "agent" && entry.restoredFromVersion === null;
}

function isWithinBurstWindow(
  newer: ArtifactVersionSummary,
  older: ArtifactVersionSummary,
  windowMs: number,
): boolean {
  if (windowMs < 0) return false;
  const newerMs = Date.parse(newer.createdAt);
  const olderMs = Date.parse(older.createdAt);
  if (!Number.isFinite(newerMs) || !Number.isFinite(olderMs)) return false;
  return Math.abs(newerMs - olderMs) <= windowMs;
}

/**
 * Collapse runs of 3+ consecutive agent revisions saved within `windowMs` of each other
 * (excluding restores) so only the final revision of the burst stands out by default.
 */
export function groupVersionHistory(
  versions: readonly ArtifactVersionSummary[],
  windowMs = DEFAULT_VERSION_BURST_WINDOW_MS,
): readonly VersionHistoryListItem[] {
  if (versions.length === 0) return [];
  const ordered = [...versions].sort((a, b) => b.version - a.version);
  const items: VersionHistoryListItem[] = [];

  let i = 0;
  while (i < ordered.length) {
    const start = ordered[i]!;
    if (!isBurstCandidate(start)) {
      items.push({ kind: "single", key: `v-${start.version}`, entry: start });
      i += 1;
      continue;
    }

    const run: ArtifactVersionSummary[] = [start];
    let j = i + 1;
    while (j < ordered.length) {
      const prev = run[run.length - 1]!;
      const candidate = ordered[j]!;
      if (!isBurstCandidate(candidate) || !isWithinBurstWindow(prev, candidate, windowMs)) {
        break;
      }
      run.push(candidate);
      j += 1;
    }

    if (run.length >= MIN_BURST_SIZE) {
      const head = run[0]!;
      const collapsedVersions = run.slice(1);
      const oldest = run[run.length - 1]!;
      items.push({
        kind: "burst",
        key: `burst-${head.version}-${oldest.version}`,
        head,
        collapsedVersions,
        totalCount: run.length,
      });
    } else {
      for (const entry of run) {
        items.push({ kind: "single", key: `v-${entry.version}`, entry });
      }
    }

    i = j;
  }

  return items;
}

export function isVersionInBurstGroup(group: VersionHistoryBurstGroup, version: number): boolean {
  return group.collapsedVersions.some((entry) => entry.version === version);
}
