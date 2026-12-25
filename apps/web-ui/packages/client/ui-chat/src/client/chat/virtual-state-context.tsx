/**
 * Session-scoped off-screen UI state preserved across virtual row unmount/remount:
 * - User-expanded process groups (`ChatGroupSeat` open state keyed by `groupKey`)
 * - User-expanded long user bubbles (`useUserBubbleCollapse` keyed by `bubbleKey`)
 * - Loaded `HandoffHistory` pages keyed by `targetId`
 * - Transient in-thread search reveal overrides (`setSearchReveal`), kept separate
 *   from manual user expansion so closing search cleanly restores the original fold state.
 */
import { createContext, useContext } from "react";
import type { ThreadHandoffHistoryPage } from "@codexhost/shared-contracts";

export interface HandoffHistoryCacheEntry {
  readonly pages: readonly ThreadHandoffHistoryPage[];
  readonly state: "loading" | "ready" | "error";
  readonly beforeTurn?: number | undefined;
}

export interface ChatSearchRevealTarget {
  readonly turn?: number | undefined;
  readonly groupKey?: string | undefined;
  readonly nodeKey?: string | undefined;
  readonly reasoningBlockIndex?: number | undefined;
  readonly bubbleKey?: string | undefined;
}

function sameSearchReveal(
  a: ChatSearchRevealTarget | null,
  b: ChatSearchRevealTarget | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.turn === b.turn &&
    a.groupKey === b.groupKey &&
    a.nodeKey === b.nodeKey &&
    a.reasoningBlockIndex === b.reasoningBlockIndex &&
    a.bubbleKey === b.bubbleKey
  );
}

export class ChatVirtualUiState {
  private readonly groupOpen = new Map<string, boolean>();
  private readonly bubbleExpanded = new Map<string, boolean>();
  private readonly handoffPages = new Map<string, HandoffHistoryCacheEntry>();
  private readonly groupListeners = new Map<string, Set<() => void>>();
  private readonly turnSearchListeners = new Map<number, Set<() => void>>();
  private readonly nodeSearchListeners = new Map<string, Set<() => void>>();
  private readonly searchRevealListeners = new Set<() => void>();
  private searchReveal: ChatSearchRevealTarget | null = null;

  isGroupOpen(groupKey: string): boolean {
    return this.groupOpen.get(groupKey) === true;
  }

  isGroupSearchRevealed(groupKey: string): boolean {
    return this.searchReveal?.groupKey === groupKey;
  }

  isGroupEffectivelyOpen(groupKey: string): boolean {
    return this.isGroupOpen(groupKey) || this.isGroupSearchRevealed(groupKey);
  }

  setGroupOpen(groupKey: string, open: boolean): void {
    const prev = this.isGroupOpen(groupKey);
    const clearedSearch = !open && this.searchReveal?.groupKey === groupKey;
    if (prev === open && !clearedSearch) return;
    if (open) this.groupOpen.set(groupKey, true);
    else this.groupOpen.delete(groupKey);
    if (clearedSearch && this.searchReveal !== null) {
      this.searchReveal = { ...this.searchReveal, groupKey: undefined };
      this.notifySearchReveal();
    }
    this.notifyGroup(groupKey);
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

  getSearchReveal(): ChatSearchRevealTarget | null {
    return this.searchReveal;
  }

  setSearchReveal(next: ChatSearchRevealTarget | null): void {
    const prev = this.searchReveal;
    if (sameSearchReveal(prev, next)) return;
    this.searchReveal = next;

    if (prev?.turn !== next?.turn) {
      if (prev?.turn !== undefined) this.notifyTurnSearch(prev.turn);
      if (next?.turn !== undefined) this.notifyTurnSearch(next.turn);
    }
    if (prev?.groupKey !== next?.groupKey) {
      if (prev?.groupKey !== undefined) this.notifyGroup(prev.groupKey);
      if (next?.groupKey !== undefined) this.notifyGroup(next.groupKey);
    }
    const affectedNodes = new Set<string>();
    if (prev?.nodeKey !== undefined) affectedNodes.add(prev.nodeKey);
    if (prev?.bubbleKey !== undefined) affectedNodes.add(prev.bubbleKey);
    if (next?.nodeKey !== undefined) affectedNodes.add(next.nodeKey);
    if (next?.bubbleKey !== undefined) affectedNodes.add(next.bubbleKey);
    for (const key of affectedNodes) {
      this.notifyNodeSearch(key);
    }
    this.notifySearchReveal();
  }

  clearSearchRevealTurn(turn: number): void {
    if (this.searchReveal?.turn !== turn) return;
    this.setSearchReveal(null);
  }

  clearSearchRevealReasoning(nodeKey: string, blockIndex: number): void {
    const current = this.searchReveal;
    if (
      current === null ||
      current.nodeKey !== nodeKey ||
      current.reasoningBlockIndex !== blockIndex
    ) {
      return;
    }
    const next: ChatSearchRevealTarget = {
      ...(current.turn !== undefined ? { turn: current.turn } : {}),
      ...(current.groupKey !== undefined ? { groupKey: current.groupKey } : {}),
      ...(current.bubbleKey !== undefined ? { bubbleKey: current.bubbleKey } : {}),
    };
    const isEmpty =
      next.turn === undefined && next.groupKey === undefined && next.bubbleKey === undefined;
    this.setSearchReveal(isEmpty ? null : next);
  }

  clearSearchRevealBubble(bubbleKey: string): void {
    const current = this.searchReveal;
    if (current === null || current.bubbleKey !== bubbleKey) return;
    const next: ChatSearchRevealTarget = {
      ...(current.turn !== undefined ? { turn: current.turn } : {}),
      ...(current.groupKey !== undefined ? { groupKey: current.groupKey } : {}),
      ...(current.nodeKey !== undefined ? { nodeKey: current.nodeKey } : {}),
      ...(current.reasoningBlockIndex !== undefined
        ? { reasoningBlockIndex: current.reasoningBlockIndex }
        : {}),
    };
    const isEmpty =
      next.turn === undefined &&
      next.groupKey === undefined &&
      next.nodeKey === undefined &&
      next.reasoningBlockIndex === undefined;
    this.setSearchReveal(isEmpty ? null : next);
  }

  isTurnSearchRevealed(turn: number | undefined): boolean {
    return turn !== undefined && this.searchReveal?.turn === turn;
  }

  subscribeTurnSearchReveal(turn: number, listener: () => void): () => void {
    let listeners = this.turnSearchListeners.get(turn);
    if (listeners === undefined) {
      listeners = new Set();
      this.turnSearchListeners.set(turn, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.turnSearchListeners.get(turn);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.turnSearchListeners.delete(turn);
    };
  }

  isReasoningSearchRevealed(nodeKey: string, blockIndex: number): boolean {
    return (
      this.searchReveal?.nodeKey === nodeKey && this.searchReveal.reasoningBlockIndex === blockIndex
    );
  }

  isBubbleSearchRevealed(bubbleKey: string): boolean {
    return this.searchReveal?.bubbleKey === bubbleKey;
  }

  subscribeNodeSearchReveal(nodeKey: string, listener: () => void): () => void {
    let listeners = this.nodeSearchListeners.get(nodeKey);
    if (listeners === undefined) {
      listeners = new Set();
      this.nodeSearchListeners.set(nodeKey, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.nodeSearchListeners.get(nodeKey);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.nodeSearchListeners.delete(nodeKey);
    };
  }

  subscribeSearchReveal(listener: () => void): () => void {
    this.searchRevealListeners.add(listener);
    return () => {
      this.searchRevealListeners.delete(listener);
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

  private notifyGroup(groupKey: string): void {
    const listeners = this.groupListeners.get(groupKey);
    if (listeners !== undefined) {
      for (const listener of [...listeners]) listener();
    }
  }

  private notifyTurnSearch(turn: number): void {
    const listeners = this.turnSearchListeners.get(turn);
    if (listeners !== undefined) {
      for (const listener of [...listeners]) listener();
    }
  }

  private notifyNodeSearch(nodeKey: string): void {
    const listeners = this.nodeSearchListeners.get(nodeKey);
    if (listeners !== undefined) {
      for (const listener of [...listeners]) listener();
    }
  }

  private notifySearchReveal(): void {
    for (const listener of [...this.searchRevealListeners]) listener();
  }
}

export const ChatVirtualStateContext = createContext<ChatVirtualUiState | null>(null);

export function useChatVirtualState(): ChatVirtualUiState | null {
  return useContext(ChatVirtualStateContext);
}
