/**
 * Session-scoped off-screen UI state preserved across virtual row unmount/remount:
 * - User-expanded process groups (`ChatGroupSeat` open state & chunked visible count keyed by `groupKey`)
 * - User-expanded long user bubbles (`useUserBubbleCollapse` keyed by `bubbleKey`)
 * - Loaded `HandoffHistory` pages keyed by `targetId`
 */
import { createContext, useContext } from "react";
import type { ThreadHandoffHistoryPage } from "@codexhost/shared-contracts";

export interface HandoffHistoryCacheEntry {
  readonly pages: readonly ThreadHandoffHistoryPage[];
  readonly state: "loading" | "ready" | "error";
  readonly beforeTurn?: number | undefined;
}

export class ChatVirtualUiState {
  private readonly groupOpen = new Map<string, boolean>();
  private readonly groupVisibleCount = new Map<string, number>();
  private readonly bubbleExpanded = new Map<string, boolean>();
  private readonly handoffPages = new Map<string, HandoffHistoryCacheEntry>();
  private readonly groupListeners = new Map<string, Set<() => void>>();
  private readonly groupVisibleCountListeners = new Map<string, Set<() => void>>();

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

  getGroupVisibleCount(groupKey: string): number | undefined {
    return this.groupVisibleCount.get(groupKey);
  }

  setGroupVisibleCount(groupKey: string, count: number): void {
    const normalized = Number.isFinite(count) && count > 0 ? Math.floor(count) : undefined;
    const prev = this.groupVisibleCount.get(groupKey);
    if (prev === normalized) return;
    if (normalized === undefined) this.groupVisibleCount.delete(groupKey);
    else this.groupVisibleCount.set(groupKey, normalized);
    const listeners = this.groupVisibleCountListeners.get(groupKey);
    if (listeners !== undefined) {
      for (const listener of listeners) listener();
    }
  }

  subscribeGroupVisibleCount(groupKey: string, listener: () => void): () => void {
    let listeners = this.groupVisibleCountListeners.get(groupKey);
    if (listeners === undefined) {
      listeners = new Set();
      this.groupVisibleCountListeners.set(groupKey, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.groupVisibleCountListeners.get(groupKey);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.groupVisibleCountListeners.delete(groupKey);
    };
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
