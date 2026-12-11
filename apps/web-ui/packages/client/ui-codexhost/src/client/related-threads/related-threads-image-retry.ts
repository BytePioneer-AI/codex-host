import type {
  RelatedThreadImage,
  RelatedThreadTarget,
  RelatedThreadTurn,
} from "@codexhost/shared-contracts";
import type { readRelatedThread } from "./related-threads-api.ts";

export type ImageLocation = {
  readonly turnId: string;
  readonly itemId: string;
  readonly index?: number;
};

/** A server-issued cursor offered to the user; never consumed by an automatic retry. */
export type NextImagePage = { readonly nextCursor: string };
export type ImageRetryResult = RelatedThreadImage | NextImagePage | undefined;

export function relatedImageAt(
  turn: RelatedThreadTurn,
  location: Pick<ImageLocation, "itemId" | "index">,
): RelatedThreadImage | undefined {
  const item = turn.items.find((candidate) => candidate.itemId === location.itemId);
  return item?.type === "imageView" && location.index === undefined
    ? item.image
    : item?.type === "userMessage" && location.index !== undefined
      ? item.images?.[location.index]
      : undefined;
}

/**
 * Refresh only the thumbnail's read-only projection. Prefer its already loaded page cursor.
 * Unanchored turns can drift out of the live head: look back at most four pages, stopping
 * at the oldest visible turn. A further explicit click checks just one older page.
 */
export async function rereadRelatedImage(
  read: typeof readRelatedThread,
  target: RelatedThreadTarget,
  epoch: string | null,
  location: ImageLocation,
  start: string | NextImagePage | undefined,
  oldestVisibleTurn: string | undefined,
  signal: AbortSignal,
): Promise<ImageRetryResult> {
  const anchored = typeof start === "string";
  let cursor = typeof start === "string" ? start : start?.nextCursor;
  const seen = new Set<string>(cursor ? [cursor] : []);
  const maxReads = start === undefined ? 4 : 1;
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
    if (turn) return relatedImageAt(turn, location);
    if (
      !page.nextCursor ||
      seen.has(page.nextCursor) ||
      page.turns.some((candidate) => candidate.id === oldestVisibleTurn)
    )
      return undefined;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return !signal.aborted && !anchored && cursor ? { nextCursor: cursor } : undefined;
}
