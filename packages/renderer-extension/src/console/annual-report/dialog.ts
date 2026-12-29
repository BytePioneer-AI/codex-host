import type { AnnualReportResult, ArtifactShareStatusResult } from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import type { ConsoleMessages } from "../messages.js";
import { downloadBlob } from "../receipt-image.js";
import { createUsageModelLabelLookup } from "../usage/model-labels.js";
import { baseName, fill, projectNames } from "../usage/format.js";
import { createRendererSettingsIcon } from "../../settings/icons.js";
import { annualReportFileName, renderAnnualReportPngBlob } from "./export-image.js";
import { annualReportPageFileName, captureAnnualPagePngBlob } from "./export-page-image.js";
import { openAnnualReportShareOverlay, type AnnualReportShareTransport } from "./share-dialog.js";
import {
  ALL_ANNUAL_HOSTS_SCOPE,
  LOCAL_ANNUAL_HOST_ID,
  createAnnualReportMultiHostController,
  type AnnualHostSlotSnapshot,
  type AnnualReportHostTarget,
  type AnnualReportMultiHostController,
  type AnnualReportRequestFn,
  type AnnualScopeView,
} from "./multi-host.js";
import {
  maskMiddleName,
  type AnnualReportFormatContext,
  type AnnualReportPrivacy,
  type AnnualReportTheme,
} from "./model.js";
import { renderAnnualReportStoryPage } from "./pages.js";

export type { AnnualReportHostTarget, AnnualReportRequestFn } from "./multi-host.js";
export type { AnnualReportShareTransport } from "./share-dialog.js";

export interface AnnualReportDialogOptions {
  readonly document: Document;
  readonly messages: ConsoleMessages["usageStatistics"];
  readonly locale: string;
  readonly timeZone: string;
  readonly signal: AbortSignal;
  readonly request: AnnualReportRequestFn;
  readonly getTargets: () => readonly AnnualReportHostTarget[];
  /** Optional async discovery for remote peers (SSH / Official Relay / Tailscale / LAN). */
  readonly discoverTargets?: (signal: AbortSignal) => Promise<readonly AnnualReportHostTarget[]>;
  /** Optional Artifacts share transport for publishing an interactive `web` Artifact link. */
  readonly shareTransport?: AnnualReportShareTransport;
  readonly harnessName: (id: string) => string;
  readonly fallbackModelName?: (model: string, harness?: string) => string;
}

export interface AnnualReportDialogHandle {
  readonly element: HTMLDialogElement;
  open(initialYear?: number): void;
  close(): void;
}

function resolveInitialTheme(element: HTMLElement): AnnualReportTheme {
  const root = element.getRootNode();
  const hostScheme =
    root instanceof ShadowRoot && root.host instanceof HTMLElement
      ? root.host.style.colorScheme
      : "";
  if (hostScheme === "dark") return "night";
  if (hostScheme === "light") return "day";
  const view = element.ownerDocument.defaultView ?? globalThis.window;
  if (
    typeof view?.matchMedia === "function" &&
    view.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "night";
  }
  return "day";
}

function canCopyImage(document: Document): boolean {
  const view = document.defaultView ?? globalThis.window;
  const clipboard = view?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
  return typeof clipboard?.write === "function" && typeof globalThis.ClipboardItem === "function";
}

function currentYearInTimeZone(timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone }).formatToParts(
      new Date(),
    );
    const val = Number(parts.find((p) => p.type === "year")?.value);
    if (Number.isInteger(val) && val >= 2020 && val <= 2100) return val;
  } catch {
    // Fall back to system year.
  }
  return new Date().getFullYear();
}

/**
 * Interactive CodexHost Annual Journal modal dialog — unified vertical scrapbook experience
 * across Desktop & Mobile with Peer Hub merging, Day/Night skins, Privacy Shield & 2x PNG export.
 */
export function createAnnualReportDialog(
  options: AnnualReportDialogOptions,
): AnnualReportDialogHandle {
  const {
    document,
    locale,
    timeZone,
    signal,
    request,
    getTargets,
    discoverTargets,
    shareTransport,
    harnessName,
  } = options;
  const messages = options.messages.annualReport;

  const dialog = h(document, "dialog", {
    className: "console-annual-dialog",
    "aria-label": messages.eyebrow,
    tabindex: "-1",
  });

  let year = currentYearInTimeZone(timeZone);
  let theme: AnnualReportTheme = "day";
  let privacy: AnnualReportPrivacy = { hideCost: false, maskNames: false };
  let pageIndex = 0;

  let sessionAbort: AbortController | null = null;
  let coordinator: AnnualReportMultiHostController | null = null;
  let activeShareOverlay: { dispose(): void } | null = null;
  let prefetchedShareStatus: ArtifactShareStatusResult | null = null;
  let hostMenuOpen = false;
  let activeShellEl: HTMLElement | null = null;
  let feedbackTimer: number | undefined;
  let toastTimer: number | undefined;
  let activeToastEl: HTMLElement | null = null;

  const clearFeedbackTimer = (): void => {
    if (feedbackTimer !== undefined) {
      window.clearTimeout(feedbackTimer);
      feedbackTimer = undefined;
    }
  };

  const clearToast = (): void => {
    if (toastTimer !== undefined) {
      window.clearTimeout(toastTimer);
      toastTimer = undefined;
    }
    activeToastEl?.remove();
    activeToastEl = null;
  };

  const showToast = (
    title: string,
    detail: string,
    variant: "success" | "error" = "success",
  ): void => {
    clearToast();
    if (!isOpen()) return;
    const dismissBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-toast__close",
        "aria-label": messages.close,
      },
      createRendererSettingsIcon("close", 12),
    );
    dismissBtn.addEventListener("click", clearToast);
    const toast = h(
      document,
      "div",
      {
        className: `ar-toast is-${variant}`,
        role: "status",
        "aria-live": "polite",
        "data-ar-theme": theme,
        "data-annual-toast": variant,
      },
      h(
        document,
        "span",
        { className: "ar-toast__icon", "aria-hidden": "true" },
        createRendererSettingsIcon(variant === "error" ? "alert" : "check-mark", 14),
      ),
      h(
        document,
        "div",
        { className: "ar-toast__body" },
        h(document, "div", { className: "ar-toast__title" }, title),
        h(document, "div", { className: "ar-toast__detail" }, detail),
      ),
      dismissBtn,
    );
    dialog.append(toast);
    activeToastEl = toast;
    toastTimer = window.setTimeout(clearToast, 4_200);
  };

  const stopSession = (): void => {
    clearFeedbackTimer();
    clearToast();
    activeShareOverlay?.dispose();
    activeShareOverlay = null;
    prefetchedShareStatus = null;
    hostMenuOpen = false;
    coordinator?.dispose();
    coordinator = null;
    sessionAbort?.abort();
    sessionAbort = null;
  };

  const isOpen = (): boolean => dialog.open || dialog.hasAttribute("open");

  const close = (): void => {
    const wasOpen = isOpen();
    const wasNativeOpen = Boolean(dialog.open);
    stopSession();
    if (typeof dialog.close === "function") {
      try {
        if (dialog.open) dialog.close();
      } catch {
        // Fallback for non-standard dialog implementations in headless environments.
      }
    }
    dialog.removeAttribute("open");
    activeShellEl = null;
    dialog.replaceChildren();
    if (wasOpen && !wasNativeOpen) {
      dialog.dispatchEvent(new Event("close"));
    }
  };

  const currentView = (): AnnualScopeView | null => coordinator?.getView() ?? null;

  const show = (): void => {
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    // Keep keyboard focus on the dialog container (outline suppressed in CSS) rather than
    // triggering a visible focus ring on the first toolbar pill button upon opening.
    if (typeof dialog.focus === "function") {
      try {
        dialog.focus({ preventScroll: true });
      } catch {
        dialog.focus();
      }
    }
  };

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });

  const isOutsideJournalTarget = (target: EventTarget | null): boolean => {
    if (target === dialog || target === activeShellEl) return true;
    if (!(target instanceof Element)) return false;
    return (
      target.classList.contains("ar-stage") ||
      target.classList.contains("ar-stage__row") ||
      target.classList.contains("ar-toolbar") ||
      target.classList.contains("ar-toolbar-stack")
    );
  };

  let pointerDownInsideJournal = false;
  dialog.addEventListener("pointerdown", (event) => {
    pointerDownInsideJournal = !isOutsideJournalTarget(event.target);
  });
  dialog.addEventListener("click", (event) => {
    const startedInside = pointerDownInsideJournal;
    pointerDownInsideJournal = false;
    if (hostMenuOpen) {
      const targetEl = event.target instanceof Element ? event.target : null;
      if (!targetEl?.closest(".ar-host-picker")) {
        hostMenuOpen = false;
        render();
        return;
      }
    }
    if (startedInside || activeShareOverlay) return;
    if (isOutsideJournalTarget(event.target)) {
      close();
    }
  });

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!isOpen() || activeShareOverlay || event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (hostMenuOpen) {
        hostMenuOpen = false;
        render();
        return;
      }
      close();
      return;
    }
    const view = currentView();
    const pages = view?.pages ?? [];
    if (pages.length <= 1) return;
    const target = event.target as HTMLElement | null;
    if (target && /^(INPUT|TEXTAREA|SELECT)$/u.test(target.tagName)) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      if (pageIndex < pages.length - 1) {
        pageIndex += 1;
        render();
      }
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (pageIndex > 0) {
        pageIndex -= 1;
        render();
      }
    }
  };
  dialog.addEventListener("keydown", onKeyDown, { signal });
  document.addEventListener("keydown", onKeyDown, { capture: true, signal });
  signal.addEventListener("abort", close, { once: true });

  function buildFormatContext(data: AnnualReportResult): AnnualReportFormatContext {
    const labelLookup = createUsageModelLabelLookup(data.modelLabels);
    const projectMap = projectNames(data.byProject.map((p) => p.project));
    return {
      locale,
      timeZone: data.timeZone || timeZone,
      messages,
      harnessName,
      modelName: (modelId, harness) => {
        const direct = labelLookup(modelId, harness);
        if (direct !== modelId) return direct;
        return options.fallbackModelName ? options.fallbackModelName(modelId, harness) : modelId;
      },
      projectName: (projectPath) => projectMap.get(projectPath) ?? baseName(projectPath),
    };
  }

  function startYear(targetYear: number): void {
    year = targetYear;
    pageIndex = 0;
    coordinator?.openYear(targetYear);
  }

  function buildCurrentPngBlob(view: AnnualScopeView): {
    readonly blobPromise: Promise<Blob>;
    readonly fileName: string;
  } {
    const currentReport = view.report!;
    const currentClassification = view.classification!;
    const currentPageId = view.pages[pageIndex] ?? "poster";
    const ctx = buildFormatContext(currentReport);
    const fallbackPoster = () =>
      renderAnnualReportPngBlob({
        report: currentReport,
        classification: currentClassification,
        ctx,
        theme,
        privacy,
        scale: 2,
        document,
      });

    if (currentPageId === "poster") {
      return {
        blobPromise: fallbackPoster(),
        fileName: annualReportFileName(currentReport.year, theme),
      };
    }

    const pageEl = dialog.querySelector<HTMLElement>(".ar-page");
    if (!pageEl) {
      return {
        blobPromise: fallbackPoster(),
        fileName: annualReportFileName(currentReport.year, theme),
      };
    }

    return {
      blobPromise: captureAnnualPagePngBlob({
        document,
        pageElement: pageEl,
        theme,
        scale: 2,
        fallback: fallbackPoster,
      }),
      fileName: annualReportPageFileName(currentReport.year, pageIndex + 1, currentPageId, theme),
    };
  }

  function exportPng(triggerBtn: HTMLButtonElement, originalLabel: string): void {
    const view = currentView();
    if (!view?.report || !view.classification) return;
    const { blobPromise, fileName } = buildCurrentPngBlob(view);
    void blobPromise
      .then((blob) => {
        downloadBlob(document, fileName, blob);
        showToast(messages.savedToastTitle, fileName, "success");
        if (feedbackTimer !== undefined) window.clearTimeout(feedbackTimer);
        triggerBtn.replaceChildren(
          createRendererSettingsIcon("check-mark", 14),
          h(document, "span", {}, messages.savedImage),
        );
        triggerBtn.dataset.saved = "true";
        feedbackTimer = window.setTimeout(() => {
          triggerBtn.replaceChildren(
            createRendererSettingsIcon("download", 14),
            h(document, "span", {}, originalLabel),
          );
          delete triggerBtn.dataset.saved;
          feedbackTimer = undefined;
        }, 2_000);
      })
      .catch(() => {
        showToast(messages.saveFailed, fileName, "error");
      });
  }

  function copyPng(triggerBtn: HTMLButtonElement, originalLabel: string): void {
    const view = currentView();
    if (!view?.report || !view.classification) return;
    const clipboard = document.defaultView?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
    if (!clipboard?.write || typeof globalThis.ClipboardItem !== "function") return;

    const { blobPromise } = buildCurrentPngBlob(view);
    void blobPromise.catch(() => undefined);
    void clipboard
      .write([new globalThis.ClipboardItem({ "image/png": blobPromise })])
      .then(() => {
        showToast(messages.copiedToastTitle, messages.copiedToastDetail, "success");
        if (feedbackTimer !== undefined) window.clearTimeout(feedbackTimer);
        triggerBtn.replaceChildren(
          createRendererSettingsIcon("check-mark", 14),
          h(document, "span", {}, messages.copiedImage),
        );
        triggerBtn.dataset.copied = "true";
        feedbackTimer = window.setTimeout(() => {
          triggerBtn.replaceChildren(
            createRendererSettingsIcon("copy", 14),
            h(document, "span", {}, originalLabel),
          );
          delete triggerBtn.dataset.copied;
          feedbackTimer = undefined;
        }, 2_000);
      })
      .catch(() => {
        showToast(messages.copyFailed, messages.copiedToastDetail, "error");
        triggerBtn.replaceChildren(
          createRendererSettingsIcon("alert", 14),
          h(document, "span", {}, messages.copyFailed),
        );
        feedbackTimer = window.setTimeout(() => {
          triggerBtn.replaceChildren(
            createRendererSettingsIcon("copy", 14),
            h(document, "span", {}, originalLabel),
          );
          feedbackTimer = undefined;
        }, 2_000);
      });
  }

  function renderHostStatusDot(slot: AnnualHostSlotSnapshot): HTMLElement {
    const stateClass =
      slot.status === "ready" ? "is-ready" : slot.status === "error" ? "is-error" : "is-scanning";
    return h(document, "span", {
      className: `ar-host-dot ${stateClass}`,
      "data-annual-host-status": slot.status,
      "aria-hidden": "true",
    });
  }

  function displayHostLabel(hostId: string, rawLabel: string, remoteIndex: number): string {
    if (!privacy.maskNames) {
      return hostId === LOCAL_ANNUAL_HOST_ID ? rawLabel || messages.hostLocal : rawLabel;
    }
    if (hostId === LOCAL_ANNUAL_HOST_ID) return messages.hostLocal;
    const masked = maskMiddleName(rawLabel);
    if (masked) return masked;
    const letter = String.fromCharCode(65 + (remoteIndex % 26));
    return locale.toLowerCase().startsWith("zh") ? `远端主机 ${letter}` : `Remote Host ${letter}`;
  }

  function createChevronDownSvg(): SVGSVGElement {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 12 12");
    svg.setAttribute("width", "11");
    svg.setAttribute("height", "11");
    svg.setAttribute("fill", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "ar-host-trigger__chevron");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M3 4.5L6 7.5L9 4.5");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.5");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
    return svg;
  }

  function renderHostPicker(view: AnnualScopeView): HTMLElement | null {
    if (view.remoteCount <= 0) return null;

    const totalMachines = view.hosts.length;
    const readyMachines = view.hosts.filter((item) => item.status === "ready").length;
    const anyScanning = view.hosts.some(
      (item) => item.status === "scanning" || item.status === "idle",
    );

    const localSlot = view.hosts.find((item) => item.hostId === LOCAL_ANNUAL_HOST_ID);
    const remoteSlots = view.hosts.filter((item) => item.hostId !== LOCAL_ANNUAL_HOST_ID);

    const localLabel = displayHostLabel(
      LOCAL_ANNUAL_HOST_ID,
      localSlot?.label || messages.hostLocal,
      0,
    );
    const allLabel = anyScanning
      ? fill(messages.hostAllProgress, { ready: readyMachines, total: totalMachines })
      : fill(messages.hostAllCount, { count: readyMachines || totalMachines });
    const allCompactLabel = anyScanning
      ? `${messages.hostAll} ${readyMachines}/${totalMachines}`
      : messages.hostAll;

    let currentTriggerLabel = localLabel;
    let currentTriggerDot: HTMLElement | null = localSlot ? renderHostStatusDot(localSlot) : null;
    if (view.selectedScope === ALL_ANNUAL_HOSTS_SCOPE) {
      currentTriggerLabel = allCompactLabel;
      currentTriggerDot = h(document, "span", {
        className: `ar-host-dot ${anyScanning ? "is-scanning" : "is-ready"}`,
        "data-annual-host-status": anyScanning ? "scanning" : "ready",
        "aria-hidden": "true",
      });
    } else if (view.selectedScope !== LOCAL_ANNUAL_HOST_ID) {
      const activeIdx = remoteSlots.findIndex((s) => s.hostId === view.selectedScope);
      if (activeIdx >= 0) {
        const activeSlot = remoteSlots[activeIdx]!;
        currentTriggerLabel = displayHostLabel(activeSlot.hostId, activeSlot.label, activeIdx);
        currentTriggerDot = renderHostStatusDot(activeSlot);
      }
    }

    const triggerBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-pill-btn ar-host-trigger",
        "aria-haspopup": "menu",
        "aria-expanded": hostMenuOpen ? "true" : "false",
        "data-annual-host-trigger": "true",
      },
      currentTriggerDot,
      h(document, "span", { className: "ar-host-trigger__label" }, currentTriggerLabel),
      createChevronDownSvg(),
    );
    triggerBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      hostMenuOpen = !hostMenuOpen;
      render();
    });

    const makeMenuItem = (
      scope: string,
      label: string,
      dot: HTMLElement | null,
      testHostAttr: string,
    ): HTMLButtonElement => {
      const selected = view.selectedScope === scope;
      const btn = h(
        document,
        "button",
        {
          type: "button",
          role: "menuitemradio",
          className: selected ? "ar-host-menu__item is-active" : "ar-host-menu__item",
          "aria-checked": selected ? "true" : "false",
          "aria-pressed": selected ? "true" : "false",
          "data-annual-host": testHostAttr,
        },
        dot,
        h(document, "span", { className: "ar-host-menu__label" }, label),
        selected
          ? h(document, "span", { className: "ar-host-menu__check", "aria-hidden": "true" }, "✓")
          : null,
      );
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        hostMenuOpen = false;
        if (view.selectedScope !== scope) {
          coordinator?.selectScope(scope);
        } else {
          render();
        }
      });
      return btn;
    };

    const allDot = h(document, "span", {
      className: `ar-host-dot ${anyScanning ? "is-scanning" : "is-ready"}`,
      "data-annual-host-status": anyScanning ? "scanning" : "ready",
      "aria-hidden": "true",
    });

    const menu = h(
      document,
      "div",
      {
        className: hostMenuOpen ? "ar-host-menu is-open" : "ar-host-menu",
        role: "menu",
        "aria-label": messages.hostAll,
        "data-annual-machine-bar": "true",
      },
      makeMenuItem(
        LOCAL_ANNUAL_HOST_ID,
        localLabel,
        localSlot ? renderHostStatusDot(localSlot) : null,
        LOCAL_ANNUAL_HOST_ID,
      ),
      makeMenuItem(ALL_ANNUAL_HOSTS_SCOPE, allLabel, allDot, "all"),
      remoteSlots.length > 0
        ? h(document, "div", { className: "ar-host-menu__sep", role: "separator" })
        : null,
      ...remoteSlots.map((slot, idx) =>
        makeMenuItem(
          slot.hostId,
          displayHostLabel(slot.hostId, slot.label, idx),
          renderHostStatusDot(slot),
          slot.hostId,
        ),
      ),
    );

    return h(
      document,
      "div",
      {
        className: hostMenuOpen ? "ar-host-picker is-open" : "ar-host-picker",
      },
      h(document, "div", { className: "ar-toolbar__group" }, triggerBtn),
      menu,
    );
  }

  function renderTopBar(view: AnnualScopeView): HTMLElement {
    const years = view.availableYears.length > 0 ? view.availableYears : [year];

    const yearGroup = h(
      document,
      "div",
      { className: "ar-toolbar__group", role: "group", "aria-label": messages.eyebrow },
      ...years.slice(0, 4).map((candidate) => {
        const btn = h(
          document,
          "button",
          {
            type: "button",
            className: "ar-pill-btn",
            "aria-pressed": candidate === year ? "true" : "false",
            "data-annual-year": String(candidate),
          },
          fill(messages.yearOption, { year: candidate }),
        );
        btn.addEventListener("click", () => {
          if (candidate === year) return;
          startYear(candidate);
        });
        return btn;
      }),
    );

    const hostPicker = renderHostPicker(view);

    const themeGroup = h(
      document,
      "div",
      { className: "ar-toolbar__group", role: "group" },
      ...(
        [
          { value: "day", label: messages.themeDay },
          { value: "night", label: messages.themeNight },
        ] as const
      ).map((item) => {
        const btn = h(
          document,
          "button",
          {
            type: "button",
            className: "ar-pill-btn",
            "aria-pressed": theme === item.value ? "true" : "false",
            "data-annual-theme-btn": item.value,
          },
          item.label,
        );
        btn.addEventListener("click", () => {
          if (theme === item.value) return;
          theme = item.value;
          render();
        });
        return btn;
      }),
    );

    const maskNamesBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-pill-btn ar-pill-btn--privacy",
        "aria-pressed": privacy.maskNames ? "true" : "false",
        "data-annual-privacy": "maskNames",
      },
      createRendererSettingsIcon("shield-check", 13),
      h(document, "span", {}, messages.maskNames),
    );
    maskNamesBtn.addEventListener("click", () => {
      privacy = { ...privacy, maskNames: !privacy.maskNames };
      render();
    });

    const closeBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-dismiss-btn",
        "aria-label": messages.close,
        title: messages.close,
        "data-annual-close": "true",
      },
      createRendererSettingsIcon("close", 16),
    );
    closeBtn.addEventListener("click", close);

    return h(
      document,
      "div",
      { className: "ar-toolbar" },
      h(
        document,
        "div",
        { className: "ar-toolbar__controls" },
        yearGroup,
        hostPicker,
        themeGroup,
        h(document, "div", { className: "ar-toolbar__group" }, maskNamesBtn),
      ),
      closeBtn,
    );
  }

  function renderStage(view: AnnualScopeView): HTMLElement {
    if (view.mode === "loading") {
      const backBtn =
        view.selectedScope !== LOCAL_ANNUAL_HOST_ID
          ? (() => {
              const btn = h(
                document,
                "button",
                {
                  type: "button",
                  className: "ar-action-btn",
                  "data-annual-back-local": "true",
                },
                h(document, "span", {}, messages.hostBackToLocal),
              );
              btn.addEventListener("click", () => coordinator?.selectScope(LOCAL_ANNUAL_HOST_ID));
              return btn;
            })()
          : null;

      const remoteSlots = view.hosts.filter((item) => item.hostId !== LOCAL_ANNUAL_HOST_ID);
      const activeRemoteIdx = Math.max(
        0,
        remoteSlots.findIndex((item) => item.hostId === view.selectedScope),
      );
      const activeHostDisplay = displayHostLabel(
        view.selectedScope,
        view.activeHostLabel,
        activeRemoteIdx,
      );

      return h(
        document,
        "div",
        {
          className: "ar-stage ar-stage--state",
          "data-annual-state": view.isRemoteScanning ? "remote-scanning" : "loading",
        },
        h(document, "span", { className: "ar-pulse-dot", "aria-hidden": "true" }),
        h(
          document,
          "p",
          { className: "ar-state-title" },
          view.isRemoteScanning
            ? fill(messages.hostRemoteScanningTitle, {
                host: activeHostDisplay,
                year,
              })
            : fill(messages.loading, { year }),
        ),
        view.isRemoteScanning
          ? h(document, "p", { className: "ar-error-detail" }, messages.hostRemoteScanningHint)
          : null,
        backBtn ? h(document, "div", { className: "ar-state-actions" }, backBtn) : null,
      );
    }

    if (view.mode === "error" || !view.report || !view.classification) {
      const retryBtn = h(
        document,
        "button",
        { type: "button", className: "ar-action-btn is-primary", "data-annual-retry": "true" },
        createRendererSettingsIcon("refresh", 14),
        h(document, "span", {}, messages.retry),
      );
      retryBtn.addEventListener("click", () => {
        coordinator?.retryActiveScope();
      });
      const backBtn =
        view.selectedScope !== LOCAL_ANNUAL_HOST_ID
          ? (() => {
              const btn = h(
                document,
                "button",
                {
                  type: "button",
                  className: "ar-action-btn",
                  "data-annual-back-local": "true",
                },
                h(document, "span", {}, messages.hostBackToLocal),
              );
              btn.addEventListener("click", () => coordinator?.selectScope(LOCAL_ANNUAL_HOST_ID));
              return btn;
            })()
          : null;

      return h(
        document,
        "div",
        { className: "ar-stage ar-stage--state", "data-annual-state": "error" },
        h(document, "p", { className: "ar-error-text" }, fill(messages.loadError, { year })),
        h(
          document,
          "p",
          { className: "ar-error-detail" },
          view.errorUnsupported
            ? messages.hostRemoteUnsupported
            : (view.errorDetail ?? fill(messages.loadError, { year })),
        ),
        h(document, "div", { className: "ar-state-actions" }, retryBtn, backBtn),
      );
    }

    const { report, classification, pages } = view;
    if (pageIndex >= pages.length) pageIndex = Math.max(0, pages.length - 1);

    const ctx = buildFormatContext(report);

    let scanningBanner: HTMLElement | null = null;
    if (view.selectedScope === ALL_ANNUAL_HOSTS_SCOPE && view.isAllScanning) {
      scanningBanner = h(
        document,
        "div",
        { className: "ar-scanning", role: "status", "data-annual-banner": "all-scanning" },
        h(document, "span", { className: "ar-pulse-dot", "aria-hidden": "true" }),
        h(
          document,
          "span",
          {},
          fill(messages.hostAllScanningBanner, {
            ready: view.mergedReadyCount,
            total: view.mergedTotalCount,
          }),
        ),
      );
    } else if (
      view.selectedScope === ALL_ANNUAL_HOSTS_SCOPE &&
      view.failedRemoteLabels.length > 0
    ) {
      const retryOfflineBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "ar-scanning__retry",
          "data-annual-retry-failed": "true",
        },
        messages.hostRetryFailed,
      );
      retryOfflineBtn.addEventListener("click", () => coordinator?.retryFailedRemotes());
      const remoteSlots = view.hosts.filter((item) => item.hostId !== LOCAL_ANNUAL_HOST_ID);
      const failedDisplay = remoteSlots
        .map((slot, idx) =>
          slot.status === "error" ? displayHostLabel(slot.hostId, slot.label, idx) : null,
        )
        .filter((label): label is string => label !== null);
      scanningBanner = h(
        document,
        "div",
        {
          className: "ar-scanning ar-scanning--partial",
          role: "status",
          "data-annual-banner": "all-partial",
        },
        h(
          document,
          "span",
          {},
          fill(messages.hostAllPartialBanner, {
            ready: view.mergedReadyCount,
            total: view.mergedTotalCount,
            failed: failedDisplay.join("、"),
          }),
        ),
        retryOfflineBtn,
      );
    } else if (view.selectedScope !== ALL_ANNUAL_HOSTS_SCOPE && view.errorDetail) {
      const retryBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "ar-scanning__retry",
          "data-annual-retry-partial": "true",
        },
        messages.retry,
      );
      retryBtn.addEventListener("click", () => coordinator?.retryActiveScope());
      scanningBanner = h(
        document,
        "div",
        {
          className: "ar-scanning ar-scanning--partial",
          role: "status",
          "data-annual-banner": "partial-error",
        },
        h(
          document,
          "span",
          {},
          view.errorUnsupported ? messages.hostRemoteUnsupported : view.errorDetail,
        ),
        retryBtn,
      );
    } else if (!report.reading.complete) {
      scanningBanner = h(
        document,
        "div",
        { className: "ar-scanning", role: "status" },
        h(document, "span", { className: "ar-pulse-dot", "aria-hidden": "true" }),
        h(
          document,
          "span",
          {},
          fill(messages.scanningNotice, {
            year: report.year,
            read: report.reading.read,
            sources: Math.max(report.reading.read, report.reading.sources),
          }),
        ),
      );
    }

    const currentPageId = pages[pageIndex] ?? "empty";
    const pageEl = renderAnnualReportStoryPage(document, currentPageId, {
      report,
      classification,
      ctx,
      theme,
      privacy,
      pageNumber: pageIndex + 1,
      totalPages: Math.max(1, pages.length),
    });

    const prevBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-nav-btn",
        "aria-label": messages.prevPage,
        disabled: pageIndex <= 0,
        "data-annual-nav": "prev",
      },
      createRendererSettingsIcon("chevron-left", 18),
    );
    prevBtn.addEventListener("click", () => {
      if (pageIndex > 0) {
        pageIndex -= 1;
        render();
      }
    });

    const nextBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-nav-btn",
        "aria-label": messages.nextPage,
        disabled: pageIndex >= pages.length - 1,
        "data-annual-nav": "next",
      },
      createRendererSettingsIcon("chevron-right", 18),
    );
    nextBtn.addEventListener("click", () => {
      if (pageIndex < pages.length - 1) {
        pageIndex += 1;
        render();
      }
    });

    const dots =
      pages.length > 1
        ? h(
            document,
            "div",
            { className: "ar-pager", role: "tablist" },
            ...pages.map((pid, idx) => {
              const dot = h(document, "button", {
                type: "button",
                className: idx === pageIndex ? "ar-pager__dot is-active" : "ar-pager__dot",
                "aria-label": fill(messages.pageCounter, {
                  current: idx + 1,
                  total: pages.length,
                }),
                "aria-selected": idx === pageIndex ? "true" : "false",
                "data-annual-dot": pid,
              });
              dot.addEventListener("click", () => {
                pageIndex = idx;
                render();
              });
              return dot;
            }),
            h(
              document,
              "span",
              { className: "ar-pager__count" },
              fill(messages.pageCounter, {
                current: pageIndex + 1,
                total: pages.length,
              }),
            ),
          )
        : null;

    return h(
      document,
      "div",
      { className: "ar-stage ar-stage--story" },
      scanningBanner,
      h(
        document,
        "div",
        { className: "ar-story-deck" },
        pages.length > 1 ? prevBtn : null,
        h(document, "div", { className: "ar-paper-frame ar-paper-frame--story" }, pageEl),
        pages.length > 1 ? nextBtn : null,
      ),
      dots,
    );
  }

  function renderFooterActions(view: AnnualScopeView): HTMLElement | null {
    if (!view.report || !view.classification || view.classification.profile === "U0_empty") {
      return null;
    }
    const isPoster = (view.pages[pageIndex] ?? "poster") === "poster";
    const saveLabel = isPoster ? messages.exportPoster : messages.exportPage;
    const copyLabel = isPoster ? messages.copyImage : messages.copyPage;

    const savePosterBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-action-btn is-primary",
        "data-annual-export": isPoster ? "poster" : "page",
      },
      createRendererSettingsIcon("download", 14),
      h(document, "span", {}, saveLabel),
    );
    savePosterBtn.addEventListener("click", () => {
      exportPng(savePosterBtn, saveLabel);
    });

    let copyBtn: HTMLButtonElement | null = null;
    if (canCopyImage(document)) {
      copyBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "ar-action-btn",
          "data-annual-copy": "true",
        },
        createRendererSettingsIcon("copy", 14),
        h(document, "span", {}, copyLabel),
      );
      copyBtn.addEventListener("click", () => {
        if (copyBtn) copyPng(copyBtn, copyLabel);
      });
    }

    let shareBtn: HTMLButtonElement | null = null;
    if (shareTransport && sessionAbort) {
      const currentSessionSignal = sessionAbort.signal;
      shareBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "ar-action-btn ar-action-btn--share",
          "data-annual-share-trigger": "true",
        },
        createRendererSettingsIcon("sparkles", 14),
        h(document, "span", {}, messages.shareLink),
      );
      shareBtn.addEventListener("click", () => {
        const latest = currentView();
        if (!latest?.report || !latest.classification) return;
        activeShareOverlay?.dispose();
        activeShareOverlay = openAnnualReportShareOverlay({
          document,
          container: dialog,
          report: latest.report,
          classification: latest.classification,
          ctx: buildFormatContext(latest.report),
          theme,
          initialPrivacy: privacy,
          transport: shareTransport,
          initialStatus: prefetchedShareStatus,
          signal: currentSessionSignal,
          onClose: () => {
            activeShareOverlay = null;
            prefetchedShareStatus = null;
          },
        });
      });
    }

    return h(document, "div", { className: "ar-footer-actions" }, savePosterBtn, copyBtn, shareBtn);
  }

  function render(): void {
    if (!isOpen()) return;
    const view = currentView();
    if (!view) return;
    dialog.dataset.arTheme = theme;
    const shell = h(
      document,
      "div",
      {
        className: "ar-shell is-story",
        "data-ar-theme": theme,
        "data-ar-profile": view.classification?.profile ?? "",
      },
      renderTopBar(view),
      renderStage(view),
      renderFooterActions(view),
    );
    if (activeShellEl && activeShellEl.parentNode === dialog) {
      activeShellEl.replaceWith(shell);
    } else {
      dialog.prepend(shell);
    }
    activeShellEl = shell;
    if (activeToastEl) {
      activeToastEl.dataset.arTheme = theme;
      if (activeToastEl.parentNode !== dialog) dialog.append(activeToastEl);
    }
  }

  return {
    element: dialog,
    open(initialYear) {
      if (signal.aborted) return;
      stopSession();
      theme = resolveInitialTheme(dialog);
      if (initialYear && initialYear >= 2020 && initialYear <= 2100) {
        year = initialYear;
      }
      pageIndex = 0;

      const session = new AbortController();
      sessionAbort = session;
      const onParentAbort = (): void => session.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });
      session.signal.addEventListener(
        "abort",
        () => signal.removeEventListener("abort", onParentAbort),
        { once: true },
      );

      coordinator = createAnnualReportMultiHostController({
        timeZone,
        localLabel: messages.hostLocal,
        signal: session.signal,
        request,
        getTargets,
        ...(discoverTargets ? { discoverTargets } : {}),
        onChange: () => {
          if (isOpen()) render();
        },
      });

      show();
      startYear(year);
      if (shareTransport) {
        void shareTransport
          .getShareStatus(undefined, session.signal)
          .then((res) => {
            if (!session.signal.aborted) prefetchedShareStatus = res;
          })
          .catch(() => {
            // Share modal handles its own fetch + timeout + retry on demand.
          });
      }
    },
    close,
  };
}

/** Creates the header entry button + wired Annual Journal dialog for the Usage Statistics page. */
export function createAnnualReportEntry(options: AnnualReportDialogOptions): {
  readonly button: HTMLButtonElement;
  readonly dialog: AnnualReportDialogHandle;
} {
  const dialog = createAnnualReportDialog(options);
  const button = h(
    options.document,
    "button",
    {
      type: "button",
      className: "console-usage-annual-trigger",
      "data-usage-annual-trigger": "true",
    },
    createRendererSettingsIcon("sparkles", 14),
    h(options.document, "span", {}, options.messages.annualReport.trigger),
  );
  button.addEventListener("click", () => dialog.open());
  return { button, dialog };
}
