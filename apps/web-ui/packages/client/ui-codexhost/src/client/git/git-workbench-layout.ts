/**
 * Pure presentation and state-transition rules for Git workbench layout:
 * - Wide rightbar (`>= 780px`): built-in side-by-side list + Diff pane
 * - Narrow desktop rightbar (`< 780px`, non-phone, visible, center column `>= 420px`):
 *   rightbar keeps the file list/commit box while Diff opens as a wide
 *   Center-Stage review overlay portaled into `[data-layout-center-col]`
 * - Phone / ultra-narrow fallback: single-pane list <-> diff swap with Back button
 */

export const WIDE_LAYOUT_BREAKPOINT = 780;
export const CENTER_OVERLAY_MIN_WIDTH = 420;

export type GitDiffPresentationMode = "inline-wide" | "center-overlay" | "mobile-swap";

export interface DiffPresentationInput {
  readonly containerWidth: number;
  readonly isVisible: boolean;
  readonly isPhone: boolean;
  readonly hasCenterAnchor: boolean;
  readonly centerWidth: number;
}

export function resolveDiffPresentationMode(input: DiffPresentationInput): GitDiffPresentationMode {
  if (input.containerWidth >= WIDE_LAYOUT_BREAKPOINT) {
    return "inline-wide";
  }
  if (
    input.isVisible &&
    !input.isPhone &&
    input.hasCenterAnchor &&
    input.centerWidth >= CENTER_OVERLAY_MIN_WIDTH
  ) {
    return "center-overlay";
  }
  return "mobile-swap";
}

export function shouldShowCenterOverlay(input: {
  readonly presentation: GitDiffPresentationMode;
  readonly overlayOpen: boolean;
  readonly hasSelectedTarget: boolean;
}): boolean {
  return input.presentation === "center-overlay" && input.overlayOpen && input.hasSelectedTarget;
}

export function computeOverlayStateAfterFileClick(
  prevOpen: boolean,
  presentation: GitDiffPresentationMode,
): boolean {
  return presentation === "center-overlay" ? true : prevOpen;
}

export function computeOverlayStateAfterTabClose(remainingTabCount: number): boolean {
  return remainingTabCount > 0;
}

export function computeOverlayStateAfterCommentSent(
  sentOk: boolean,
  presentation: GitDiffPresentationMode,
  prevOpen: boolean,
): boolean {
  if (sentOk && presentation === "center-overlay") {
    return false;
  }
  return prevOpen;
}

export interface EscapeCloseInput {
  readonly defaultPrevented: boolean;
  readonly activeTagName?: string;
  readonly isContentEditable?: boolean;
  readonly hasBlockingPopup?: boolean;
  readonly insideInlineComment?: boolean;
}

export function shouldCloseOverlayOnEscape(input: EscapeCloseInput): boolean {
  if (input.defaultPrevented) return false;
  if (input.hasBlockingPopup) return false;
  if (input.insideInlineComment) return false;
  if (input.isContentEditable) return false;
  const tag = input.activeTagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return false;
  }
  return true;
}
