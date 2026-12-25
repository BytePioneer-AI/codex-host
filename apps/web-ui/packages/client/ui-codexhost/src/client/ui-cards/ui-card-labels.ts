/** Locale translator bridge and structured label builders for UI Cards (backed by `codexhostImport`). */
import { useSyncExternalStore } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { ImportLocaleKey } from "../locales.ts";
import type { DecisionCardLabels } from "./DecisionCardBody.tsx";
import type { HtmlCardLabels } from "./HtmlCardBody.tsx";
import type { UiCardShellLabels } from "./UiCardShell.tsx";

export type UiCardsTranslate = TranslateNS<"codexhostImport">;

interface UiCardsLocaleBinding {
  readonly translate: UiCardsTranslate;
  readonly getVersion: () => number;
  readonly subscribe: (listener: () => void) => () => void;
}

const FALLBACK_TRANSLATE: UiCardsTranslate = (key: ImportLocaleKey): string => String(key);

let activeBinding: UiCardsLocaleBinding | null = null;
const bindingListeners = new Set<() => void>();
let bindingGeneration = 0;

export function bindUiCardsLocale(binding: UiCardsLocaleBinding): () => void {
  activeBinding = binding;
  bindingGeneration += 1;
  for (const listener of [...bindingListeners]) listener();
  return () => {
    if (activeBinding === binding) {
      activeBinding = null;
      bindingGeneration += 1;
      for (const listener of [...bindingListeners]) listener();
    }
  };
}

export function useUiCardsTranslate(providedT?: UiCardsTranslate): UiCardsTranslate {
  useSyncExternalStore(
    (listener) => {
      bindingListeners.add(listener);
      const offInner = activeBinding?.subscribe(listener);
      return () => {
        bindingListeners.delete(listener);
        offInner?.();
      };
    },
    () => `${String(bindingGeneration)}:${String(activeBinding?.getVersion() ?? 0)}`,
    () => "0:0",
  );
  return providedT ?? activeBinding?.translate ?? FALLBACK_TRANSLATE;
}

export function buildShellLabels(t: UiCardsTranslate): UiCardShellLabels {
  return {
    loading: t("uiCards.loading"),
    submitting: t("uiCards.submitting"),
    pendingBadge: t("uiCards.status.pending"),
    submittedReadonly: t("uiCards.status.submittedReadonly"),
    dismissed: t("uiCards.status.dismissed"),
    expired: t("uiCards.status.expired"),
    expandReview: t("uiCards.action.expandReview"),
    expandView: t("uiCards.action.expandView"),
    collapse: t("uiCards.action.collapse"),
    retry: t("uiCards.action.retry"),
  };
}

export function buildDecisionLabels(t: UiCardsTranslate): DecisionCardLabels {
  return {
    modeSwipe: t("uiCards.compare.swipe"),
    modeSide: t("uiCards.compare.side"),
    modeFlip: t("uiCards.compare.flip"),
    modeAriaLabel: t("uiCards.compare.modeLabel"),
    recommendedTag: t("uiCards.decide.recommended"),
    currentTag: t("uiCards.decide.current"),
    notePlaceholder: t("uiCards.decide.notePlaceholder"),
    noteLabel: t("uiCards.decide.noteLabel"),
    adoptAction: (label: string) => t("uiCards.decide.adopt", { label }),
    adoptDefault: t("uiCards.decide.adoptDefault"),
    submitting: t("uiCards.submitting"),
    dismissAction: t("uiCards.decide.dismiss"),
    selectHint: t("uiCards.decide.selectHint"),
    thenPrefix: t("uiCards.decide.thenPrefix"),
    imageLoadFailed: t("uiCards.decide.imageFailed"),
    zoomDialogTitle: t("uiCards.compare.zoomTitle"),
    close: t("close"),
    previousOption: t("uiCards.compare.previousOption"),
    nextOption: t("uiCards.compare.nextOption"),
    stage: {
      sliderAriaLabel: t("uiCards.compare.sliderAria"),
      blinkHold: t("uiCards.compare.blinkHold"),
      blinkActive: t("uiCards.compare.blinkActive"),
      baselineTag: t("uiCards.decide.current"),
      zoomAriaLabel: t("uiCards.compare.zoom"),
      resetPositionHint: t("uiCards.compare.resetHint"),
      comparePairLabel: t("uiCards.compare.pairLabel"),
      previousItemAriaLabel: t("uiCards.compare.previousOption"),
      nextItemAriaLabel: t("uiCards.compare.nextOption"),
    },
  };
}

export function buildHtmlCardLabels(t: UiCardsTranslate): HtmlCardLabels {
  return {
    reset: t("uiCards.html.reset"),
    fullscreen: t("uiCards.html.fullscreen"),
    close: t("close"),
  };
}
