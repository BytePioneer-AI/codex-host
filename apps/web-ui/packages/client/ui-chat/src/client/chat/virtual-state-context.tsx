/**
 * Session-scoped off-screen UI state preserved across virtual row unmount/remount:
 * - User-expanded process groups (`ChatGroupSeat` open state & stable visible window keyed by `groupKey`)
 * - User-expanded long user bubbles (`useUserBubbleCollapse` keyed by `bubbleKey`)
 * - Loaded `HandoffHistory` pages keyed by `targetId`
 */
import { createContext, useContext } from "react";
import type { ThreadHandoffHistoryPage } from "@codexhost/shared-contracts";

export type GroupVisibleWindowAnchor = "head" | "tail";

export interface GroupVisibleWindowState {
  /** Anchor mode locked when the group opens: "tail" for running groups, "head" for closed groups. */
  readonly anchor: GroupVisibleWindowAnchor;
  /** Earliest mounted member key locked in tail mode so appended live steps never evict earlier read items. */
  readonly pinnedStartKey?: string | undefined;
  /** Minimum number of members kept mounted in the active slice. */
  readonly visibleCount: number;
}

export interface HandoffHistoryCacheEntry {
  readonly pages: readonly ThreadHandoffHistoryPage[];
  readonly state: "loading" | "ready" | "error";
  readonly beforeTurn?: number | undefined;
}

function sameGroupVisibleWindow(
  left: GroupVisibleWindowState | undefined,
  right: GroupVisibleWindowState | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.anchor === right.anchor &&
    left.pinnedStartKey === right.pinnedStartKey &&
    left.visibleCount === right.visibleCount
  );
}

export class ChatVirtualUiState {
  private readonly groupOpen = new Map<string, boolean>();
  private readonly groupVisibleWindow = new Map<string, GroupVisibleWindowState>();
  private readonly bubbleExpanded = new Map<string, boolean>();
  private readonly handoffPages = new Map<string, HandoffHistoryCacheEntry>();
  private readonly groupListeners = new Map<string, Set<() => void>>();
  private readonly groupVisibleWindowListeners = new Map<string, Set<() => void>>();

  isGroupOpen(groupKey: string): boolean {
    return this.groupOpen.get(groupKey) === true;
  }

  setGroupOpen(groupKey: string, open: boolean): void {
    const prev = this.isGroupOpen(groupKey);
    if (prev === open) return;
    if (open) this.groupOpen.set(groupKey, true);
    else this.groupOpen.delete(groupKey);
    const listeners = this.groupListeners.get(groupKey);
    if (listeners !== undefined) {
      for (const listener of listeners) listener();
    }
  }

  subscribeGroupOpen(groupKey: string, listener: () => void): () => void {
    let listeners = this.groupListeners.get(groupKey);
    if (listeners === undefined) {
      listeners = new Set();
      this.groupListeners.set(groupKey, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.groupListeners.get(groupKey);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.groupListeners.delete(groupKey);
    };
  }

  getGroupVisibleWindow(groupKey: string): GroupVisibleWindowState | undefined {
    return this.groupVisibleWindow.get(groupKey);
  }

  setGroupVisibleWindow(groupKey: string, next: GroupVisibleWindowState | undefined): void {
    const normalized: GroupVisibleWindowState | undefined =
      next !== undefined && Number.isFinite(next.visibleCount) && next.visibleCount > 0
        ? {
            anchor: next.anchor,
            ...(next.pinnedStartKey === undefined ? {} : { pinnedStartKey: next.pinnedStartKey }),
            visibleCount: Math.floor(next.visibleCount),
          }
        : undefined;
    const prev = this.groupVisibleWindow.get(groupKey);
    if (sameGroupVisibleWindow(prev, normalized)) return;
    if (normalized === undefined) this.groupVisibleWindow.delete(groupKey);
    else this.groupVisibleWindow.set(groupKey, normalized);
    const listeners = this.groupVisibleWindowListeners.get(groupKey);
    if (listeners !== undefined) {
      for (const listener of listeners) listener();
    }
  }

  clearGroupVisibleWindow(groupKey: string): void {
    this.setGroupVisibleWindow(groupKey, undefined);
  }

  subscribeGroupVisibleWindow(groupKey: string, listener: () => void): () => void {
    let listeners = this.groupVisibleWindowListeners.get(groupKey);
    if (listeners === undefined) {
      listeners = new Set();
      this.groupVisibleWindowListeners.set(groupKey, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.groupVisibleWindowListeners.get(groupKey);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.groupVisibleWindowListeners.delete(groupKey);
    };
  }

  getGroupVisibleCount(groupKey: string): number | undefined {
    return this.groupVisibleWindow.get(groupKey)?.visibleCount;
  }

  setGroupVisibleCount(groupKey: string, count: number): void {
    if (!Number.isFinite(count) || count <= 0) {
      this.clearGroupVisibleWindow(groupKey);
      return;
    }
    const prev = this.groupVisibleWindow.get(groupKey);
    this.setGroupVisibleWindow(groupKey, {
      anchor: prev?.anchor ?? "head",
      ...(prev?.pinnedStartKey === undefined ? {} : { pinnedStartKey: prev.pinnedStartKey }),
      visibleCount: Math.floor(count),
    });
  }

  subscribeGroupVisibleCount(groupKey: string, listener: () => void): () => void {
    return this.subscribeGroupVisibleWindow(groupKey, listener);
  }

  isBubbleExpanded(bubbleKey: string): boolean {
    return this.bubbleExpanded.get(bubbleKey) === true;
  }

  setBubbleExpanded(bubbleKey: string, expanded: boolean): void {
    if (expanded) this.bubbleExpanded.set(bubbleKey, true);
    else this.bubbleExpanded.delete(bubbleKey);
  }

  getHandoffHistory(targetId: string): HandoffHistoryCacheEntry | undefined {
    return this.handoffPages.get(targetId);
  }

  setHandoffHistory(targetId: string, entry: HandoffHistoryCacheEntry): void {
    this.handoffPages.set(targetId, entry);
  }
}

export const ChatVirtualStateContext = createContext<ChatVirtualUiState | null>(null);

export function useChatVirtualState(): ChatVirtualUiState | null {
  return useContext(ChatVirtualStateContext);
}
