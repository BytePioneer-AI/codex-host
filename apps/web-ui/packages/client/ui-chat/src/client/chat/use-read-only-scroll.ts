import { useLayoutEffect, useRef, type RefObject } from "react";
import type { UiConversation } from "@deepseek-ai/dsh-client-ui-conversation/client";
import {
  findReadOnlyAnchorRowIndex,
  type ReadOnlyScrollController,
} from "./use-read-only-virtualizer.ts";

export interface ReadOnlyReadingPosition {
  readonly turnId: string;
  /** Row-level anchor key for precise restore when row identities stay stable. */
  readonly anchorKey?: string | undefined;
  /** Row's top edge relative to viewport top (`rowTop - viewportTop`). */
  readonly anchorOffset?: number | undefined;
  /** First row of the turn's top edge relative to viewport top (`firstRowTop - viewportTop`). */
  readonly offset: number;
}

export type ReadOnlyScrollTarget = Pick<
  ReadOnlyScrollController,
  "rowIndex" | "getVisibleRowAtOffset" | "scrollToAnchorKey" | "scrollToTurn"
>;

const positions = new WeakMap<UiConversation, Map<string, ReadOnlyReadingPosition>>();
const MAX_POSITIONS = 64;

export function readSavedReadOnlyPosition(
  scope: UiConversation,
  key: string,
): ReadOnlyReadingPosition | undefined {
  return positions.get(scope)?.get(key);
}

export function saveReadOnlyPosition(
  scope: UiConversation,
  key: string,
  position: ReadOnlyReadingPosition | null,
): void {
  const existing = positions.get(scope);
  if (position === null) {
    existing?.delete(key);
    return;
  }
  const cache = existing ?? new Map<string, ReadOnlyReadingPosition>();
  // Refresh insertion order on updates so eviction stays LRU.
  cache.delete(key);
  cache.set(key, position);
  if (cache.size > MAX_POSITIONS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  positions.set(scope, cache);
}

/** Capture the active visible reading anchor from the virtualizer/row-index without DOM assumptions. */
export function captureReadOnlyReadingPosition(
  scroll: HTMLElement | null,
  controller: ReadOnlyScrollTarget | null,
  turnIds: readonly string[] | undefined,
): ReadOnlyReadingPosition | null {
  if (scroll === null || controller === null || !scroll.clientHeight || scroll.scrollTop <= 0) {
    return null;
  }
  if (!turnIds || turnIds.length === 0) return null;

  const visible = controller.getVisibleRowAtOffset(0);
  if (visible === null) return null;

  let turn = visible.turn;
  if (turn === null) {
    for (let i = visible.index + 1; i < controller.rowIndex.rows.length; i += 1) {
      const candidate = controller.rowIndex.rows[i]!.turn;
      if (candidate !== null) {
        turn = candidate;
        break;
      }
    }
  }
  if (turn === null) return null;
  const turnId = turnIds[turn - 1];
  if (!turnId) return null;

  const offset = visible.turnOffsetFromViewportTop ?? visible.offsetFromViewportTop;
  return {
    turnId,
    anchorKey: visible.anchorKey,
    anchorOffset: visible.offsetFromViewportTop,
    offset,
  };
}

/** Restore a saved reading position using virtual row indices and post-mount alignment. */
export function restoreReadOnlyReadingPosition(
  controller: ReadOnlyScrollTarget | null,
  turnIds: readonly string[] | undefined,
  saved: ReadOnlyReadingPosition | undefined,
): boolean {
  if (controller === null || saved === undefined || !turnIds) return false;
  const index = turnIds.indexOf(saved.turnId);
  if (index < 0) return false;
  const targetTurn = index + 1;

  if (saved.anchorKey !== undefined && saved.anchorOffset !== undefined) {
    const rowIdx = findReadOnlyAnchorRowIndex(controller.rowIndex, saved.anchorKey);
    const matchedRow = rowIdx >= 0 ? controller.rowIndex.rows[rowIdx] : undefined;
    if (matchedRow !== undefined && matchedRow.turn === targetTurn) {
      if (controller.scrollToAnchorKey(saved.anchorKey, saved.anchorOffset)) {
        return true;
      }
    }
  }

  return controller.scrollToTurn(targetTurn, {
    offsetInTurnPx: Math.max(0, -saved.offset),
  });
}

export function useReadOnlyScroll(
  scope: UiConversation,
  key: string | undefined,
  turnIds: RefObject<readonly string[] | undefined>,
  ready: boolean,
  listRef: RefObject<HTMLDivElement | null>,
  controllerRef: RefObject<ReadOnlyScrollTarget | null>,
) {
  const frame = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!key || !ready) return;
    const scroll = listRef.current;
    const controller = controllerRef.current;
    if (!scroll || !controller) return;

    // Display turn numbers can change when the loaded history window shifts.
    const saved = readSavedReadOnlyPosition(scope, key);
    if (saved) {
      restoreReadOnlyReadingPosition(controller, turnIds.current, saved);
    }

    return () => {
      const currentScroll = listRef.current ?? scroll;
      const currentController = controllerRef.current ?? controller;
      if (!currentScroll.clientHeight) return;
      saveReadOnlyPosition(scope, key, null);
      if (currentScroll.scrollTop <= 0) return;

      // Measure only when leaving, never on scroll or on streamed updates.
      const captured = captureReadOnlyReadingPosition(
        currentScroll,
        currentController,
        turnIds.current,
      );
      if (captured !== null) {
        saveReadOnlyPosition(scope, key, captured);
      }
    };
  }, [scope, key, ready, turnIds, listRef, controllerRef]);

  return frame;
}
