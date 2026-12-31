/**
 * Choose reply Items for one terminal Turn. A user steer starts a fresh segment.
 * Callers read the selected indexes in source order, including independent image results.
 */
export function finalReplyIndexes<T extends Record<string, unknown>>(
  items: readonly (T | null)[],
  options: {
    completed: boolean;
    text: (item: T) => string | null;
    isReasoningTwin?: (item: T) => boolean;
    isImageResult?: (item: T) => boolean;
  },
): ReadonlySet<number> {
  const selected = new Set<number>();
  let candidate: number | undefined;
  let explicit = false;
  const flush = () => {
    if (candidate !== undefined) selected.add(candidate);
    candidate = undefined;
    explicit = false;
  };

  for (const [index, item] of items.entries()) {
    if (item?.type === "userMessage") {
      flush();
    } else if (item?.type === "agentMessage") {
      if (item.phase === "final" || item.phase === "final_answer") {
        // Even a blank marker rules out unmarked text, but cannot erase a real answer.
        if (!explicit) candidate = undefined;
        explicit = true;
        if (typeof item.id !== "string" || !item.id || !options.text(item)) continue;
        if (options.completed) candidate = index;
        else selected.add(index); // Preserve partial replies on failed or interrupted Turns.
      } else if (!explicit) {
        if (item.phase != null) candidate = undefined;
        else if (options.text(item)) candidate = index;
      }
    } else if (item?.type === "imageGeneration" && options.isImageResult?.(item)) {
      selected.add(index);
    } else if (
      !explicit &&
      item?.type !== "reasoning" &&
      !(item && options.isReasoningTwin?.(item))
    ) {
      // Synchronous tool work after an unmarked reply rules out the legacy fallback.
      candidate = undefined;
    }
  }
  flush();
  return selected;
}
