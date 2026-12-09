import type { RelatedThreadImage, RelatedThreadTarget } from "@codexhost/shared-contracts";
import type { readRelatedThread } from "./related-threads-api.ts";

export type ImageLocation = {
  readonly turnId: string;
  readonly itemId: string;
  readonly index?: number;
};

/**
 * Refresh only the thumbnail's read-only projection. Prefer its already loaded page cursor.
 * Unanchored turns can drift out of the live head: look back at most four pages, stopping
 * at the oldest visible turn, rather than replaying an arbitrarily long conversation.
 */
export async function rereadRelatedImage(
  read: typeof readRelatedThread,
  target: RelatedThreadTarget,
  epoch: string | null,
  location: ImageLocation,
  pageCursor: string | undefined,
  oldestVisibleTurn: string | undefined,
  signal: AbortSignal,
): Promise<RelatedThreadImage | undefined> {
  let cursor = pageCursor;
  const seen = new Set<string>();
  const maxReads = pageCursor === undefined ? 4 : 1;
  for (let i = 0; i < maxReads && !signal.aborted; i++) {
    const page = await read({ ...target, ...(cursor ? { cursor } : {}) }, signal);
    if (
      signal.aborted ||
      page.epoch !== epoch ||
      page.bodyUnavailableReason ||
      page.hostId !== target.hostId ||
      page.parentId !== target.parentId ||
      page.childId !== target.childId ||
      page.kind !== target.kind
    )
      return undefined;
    const turn = page.turns.find((candidate) => candidate.id === location.turnId);
    if (turn) {
      const item = turn.items.find((candidate) => candidate.itemId === location.itemId);
      return location.index === undefined
        ? item?.type === "imageView"
          ? item.image
          : undefined
        : item?.type === "userMessage"
          ? item.images?.[location.index]
          : undefined;
    }
    if (
      !page.nextCursor ||
      seen.has(page.nextCursor) ||
      page.turns.some((candidate) => candidate.id === oldestVisibleTurn)
    )
      return undefined;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return undefined;
}
