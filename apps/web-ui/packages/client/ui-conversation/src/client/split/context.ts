/** React context communicating per-pane split chrome state to Conversation children. */
import { createContext, useContext } from "react";
import type { SplitPaneId } from "./state.ts";

export interface SplitPaneContextValue {
  /** True when >= 2 panes are simultaneously rendered side-by-side. */
  readonly isSplit: boolean;
  /** True when the viewport is wide enough to support drag-to-split from main conversation. */
  readonly splitCapable: boolean;
  /** True for the currently focused pane (always true in single-pane mode). */
  readonly isFocused: boolean;
  /** True for the leftmost rendered pane (always true in single-pane mode). */
  readonly isFirst: boolean;
  /** True for the rightmost rendered pane (always true in single-pane mode). */
  readonly isLast: boolean;
  /** Pane identity when mounted inside the split workspace. */
  readonly paneId: SplitPaneId | undefined;
  /** Close this split pane; undefined in single-pane mode. */
  readonly onClosePane: (() => void) | undefined;
  /** True while this pane owns an active split drop preview (suppresses reference drop overlay). */
  readonly splitDropActive: boolean;
}

const DEFAULT_SPLIT_PANE_CONTEXT: SplitPaneContextValue = {
  isSplit: false,
  splitCapable: false,
  isFocused: true,
  isFirst: true,
  isLast: true,
  paneId: undefined,
  onClosePane: undefined,
  splitDropActive: false,
};

export const SplitPaneContext = createContext<SplitPaneContextValue>(DEFAULT_SPLIT_PANE_CONTEXT);

export function useSplitPaneContext(): SplitPaneContextValue {
  return useContext(SplitPaneContext);
}

/** Auto-focus the composer in single-pane mode or only inside the focused pane when split. */
export function shouldAutoFocusSplitPane(
  split: Pick<SplitPaneContextValue, "isSplit" | "isFocused">,
): boolean {
  return !split.isSplit || split.isFocused;
}
