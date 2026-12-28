import type { GroupMessage } from "@codexhost/shared-contracts";
import type { GroupScrollState } from "./store.ts";

export function resolveSavedRestoreTarget(
  messages: readonly GroupMessage[],
  saved: GroupScrollState | undefined,
): { readonly index: number; readonly offsetInRow: number } | null {
  if (saved === undefined || saved.followingTail) return null;
  if (saved.anchorKey !== undefined) {
    const idx = messages.findIndex((msg) => msg.messageId === saved.anchorKey);
    if (idx >= 0) {
      return { index: idx, offsetInRow: Math.max(0, saved.offsetInRow ?? 0) };
    }
  }
  if (saved.anchorSeq !== undefined && saved.anchorSeq > 0) {
    const idx = messages.findIndex((msg) => msg.seq === saved.anchorSeq);
    if (idx >= 0) {
      const fallbackOffset =
        saved.offsetInRow !== undefined
          ? Math.max(0, saved.offsetInRow)
          : Math.max(0, -(saved.anchorOffsetTop ?? 0));
      return { index: idx, offsetInRow: fallbackOffset };
    }
  }
  return null;
}
