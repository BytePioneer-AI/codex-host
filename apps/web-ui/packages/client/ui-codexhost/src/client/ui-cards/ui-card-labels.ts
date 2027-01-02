/** Locale translator bridge and structured label builders for UI Cards (backed by `codexhostImport`). */
import { useSyncExternalStore } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { importImageLightboxActionLabels, type ImportLocaleKey } from "../locales.ts";
import type { DecisionCardLabels } from "./DecisionCardBody.tsx";
import type { HtmlCardLabels } from "./HtmlCardBody.tsx";
import type { SpecCardLabels } from "./SpecCardBody.tsx";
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

export function useUiCardsLocaleVersion(): string {
  return useSyncExternalStore(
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
}

export function useUiCardsTranslate(providedT?: UiCardsTranslate): UiCardsTranslate {
  useUiCardsLocaleVersion();
  return providedT ?? activeBinding?.translate ?? FALLBACK_TRANSLATE;
}

export function buildShellLabels(t: UiCardsTranslate): UiCardShellLabels {
  return {
    loading: t("uiCards.loading"),
    submitting: t("uiCards.submitting"),
    waitingForConfirm: t("uiCards.status.waitingForConfirm"),
    submittedReadonly: t("uiCards.status.submittedReadonly"),
    dismissed: t("uiCards.status.dismissed"),
    expired: t("uiCards.status.expired"),
    expandReview: t("uiCards.action.expandReview"),
    expandView: t("uiCards.action.expandView"),
    collapse: t("uiCards.action.collapse"),
    retry: t("uiCards.action.retry"),
    cancel: t("uiCards.action.cancel"),
  };
}

export function buildDecisionLabels(t: UiCardsTranslate): DecisionCardLabels {
  return {
    modeSwipe: t("uiCards.compare.swipe"),
    modeSide: t("uiCards.compare.side"),
    modeFlip: t("uiCards.compare.flip"),
    modeAriaLabel: t("uiCards.compare.modeLabel"),
    comparePairShort: (left: string, right: string) =>
      t("uiCards.compare.pairShort", { left, right }),
    adoptedTag: t("uiCards.decide.adopted"),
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
    lightbox: importImageLightboxActionLabels(t, "uiCards.action.retry"),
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
    openInStageNotice: t("uiCards.html.openInStageNotice"),
  };
}

export function buildSpecCardLabels(t: UiCardsTranslate): SpecCardLabels {
  const weekdays = t("uiCards.spec.dateWeekdays")
    .split(",")
    .map((day) => day.trim())
    .filter((day) => day.length > 0);

  return {
    submit: t("uiCards.spec.submit"),
    submitting: t("uiCards.submitting"),
    dismiss: t("uiCards.spec.dismiss"),
    reset: t("uiCards.spec.reset"),
    requiredField: t("uiCards.spec.requiredField"),
    missingRequired: (count: number) => t("uiCards.spec.missingRequired", { count: String(count) }),
    selectPlaceholder: t("uiCards.spec.selectPlaceholder"),
    datePlaceholder: t("uiCards.spec.datePlaceholder"),
    dateToday: t("uiCards.spec.dateToday"),
    dateClear: t("uiCards.spec.dateClear"),
    dateWeekdays: weekdays.length === 7 ? weekdays : ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"],
    chartFallbackLabel: t("uiCards.spec.chartFallback"),
    booleanTrue: t("uiCards.spec.booleanTrue"),
    booleanFalse: t("uiCards.spec.booleanFalse"),
    table: {
      searchPlaceholder: t("uiCards.spec.tableSearchPlaceholder"),
      clearSearch: t("uiCards.spec.tableClearSearch"),
      empty: t("uiCards.spec.tableEmpty"),
      noMatches: t("uiCards.spec.tableNoMatches"),
      matchCount: (shown: number, total: number) =>
        t("uiCards.spec.tableMatchCount", {
          shown: String(shown),
          total: String(total),
        }),
      selectedLabel: t("uiCards.spec.tableSelected"),
      sortAsc: t("uiCards.spec.tableSortAsc"),
      sortDesc: t("uiCards.spec.tableSortDesc"),
      sortNone: t("uiCards.spec.tableSortNone"),
    },
  };
}
