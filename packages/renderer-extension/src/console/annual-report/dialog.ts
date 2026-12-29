import {
  ANNUAL_REPORT_METHOD,
  annualReportResultSchema,
  classifyAnnualReport,
  mergeAnnualReports,
  type AnnualReportClassification,
  type AnnualReportResult,
  type HostAnnualReportEntry,
} from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import type { ConsoleMessages } from "../messages.js";
import { downloadBlob } from "../receipt-image.js";
import { createUsageModelLabelLookup } from "../usage/model-labels.js";
import { baseName, fill, projectNames } from "../usage/format.js";
import { createRendererSettingsIcon } from "../../settings/icons.js";
import {
  annualReportFileName,
  renderAnnualReportPngBlob,
  type AnnualReportExportFormat,
} from "./export-image.js";
import {
  buildAnnualPagePlan,
  type AnnualReportFormatContext,
  type AnnualReportPageId,
  type AnnualReportPrivacy,
  type AnnualReportTheme,
  type AnnualReportViewMode,
} from "./model.js";
import { renderAnnualReportStoryPage } from "./pages.js";
import { renderAnnualReportSpread } from "./spread.js";

export type AnnualReportRequestFn = (
  method: string,
  params: unknown,
  hostId: string,
  signal?: AbortSignal,
) => Promise<unknown>;

export interface AnnualReportHostTarget {
  readonly hostId: string;
  readonly label: string;
}

export interface AnnualReportDialogOptions {
  readonly document: Document;
  readonly messages: ConsoleMessages["usageStatistics"];
  readonly locale: string;
  readonly timeZone: string;
  readonly signal: AbortSignal;
  readonly request: AnnualReportRequestFn;
  readonly getTargets: () => readonly AnnualReportHostTarget[];
  readonly harnessName: (id: string) => string;
  readonly fallbackModelName?: (model: string, harness?: string) => string;
}

export interface AnnualReportDialogHandle {
  readonly element: HTMLDialogElement;
  open(initialYear?: number): void;
  close(): void;
}

const POLL_INTERVAL_MS = 1_500;
const MAX_POLL_ATTEMPTS = 40;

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
 * Interactive CodexHost Annual Journal modal dialog with Peer Hub multi-machine merging,
 * progressive polling, Day/Night skins, Story/16:9 Spread views, Privacy Shield, and 2x PNG export.
 */
export function createAnnualReportDialog(
  options: AnnualReportDialogOptions,
): AnnualReportDialogHandle {
  const { document, locale, timeZone, signal, request, getTargets, harnessName } = options;
  const messages = options.messages.annualReport;

  const dialog = h(document, "dialog", {
    className: "console-annual-dialog",
    "aria-label": messages.eyebrow,
  });

  let year = currentYearInTimeZone(timeZone);
  let theme: AnnualReportTheme = "day";
  let viewMode: AnnualReportViewMode = "story";
  let privacy: AnnualReportPrivacy = { hideCost: false, maskNames: false };
  let pageIndex = 0;

  let report: AnnualReportResult | null = null;
  let classification: AnnualReportClassification | null = null;
  let pages: readonly AnnualReportPageId[] = [];
  let loading = false;
  let loadError: string | null = null;
  let fetchController: AbortController | null = null;
  let pollTimer: number | undefined;
  let feedbackTimer: number | undefined;
  let pollAttempts = 0;

  const clearTimers = (): void => {
    if (pollTimer !== undefined) {
      window.clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    if (feedbackTimer !== undefined) {
      window.clearTimeout(feedbackTimer);
      feedbackTimer = undefined;
    }
  };

  const abortFetch = (): void => {
    clearTimers();
    fetchController?.abort();
    fetchController = null;
  };

  const isOpen = (): boolean => dialog.open || dialog.hasAttribute("open");

  const close = (): void => {
    abortFetch();
    if (typeof dialog.close === "function") {
      try {
        if (dialog.open) dialog.close();
      } catch {
        // Fallback for non-standard dialog implementations in headless environments.
      }
    }
    dialog.removeAttribute("open");
    dialog.replaceChildren();
  };

  const show = (): void => {
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
  };

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!isOpen() || event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      close();
      return;
    }
    if (viewMode !== "story" || pages.length <= 1) return;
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

  async function fetchYear(targetYear: number, isPoll = false): Promise<void> {
    if (!isPoll) {
      abortFetch();
      pollAttempts = 0;
      loading = true;
      loadError = null;
      report = null;
      classification = null;
      pages = [];
      pageIndex = 0;
      render();
    }

    const controller = new AbortController();
    fetchController = controller;
    const onParentAbort = (): void => controller.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });

    try {
      const targets = getTargets();
      const effectiveTargets: readonly AnnualReportHostTarget[] =
        targets.length > 0 ? targets : [{ hostId: "local", label: "Local" }];

      const settled = await Promise.allSettled(
        effectiveTargets.map(async (target): Promise<HostAnnualReportEntry> => {
          const raw = await request(
            ANNUAL_REPORT_METHOD,
            { year: targetYear, timeZone },
            target.hostId,
            controller.signal,
          );
          const parsed = annualReportResultSchema.parse(raw);
          return { hostId: target.hostId, label: target.label, result: parsed };
        }),
      );

      if (controller.signal.aborted || signal.aborted || !isOpen()) return;

      const entries: HostAnnualReportEntry[] = [];
      let firstError: string | null = null;
      for (const outcome of settled) {
        if (outcome.status === "fulfilled") {
          entries.push(outcome.value);
        } else if (!firstError) {
          firstError =
            outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        }
      }

      if (entries.length === 0) {
        loading = false;
        loadError = firstError ?? fill(messages.loadError, { year: targetYear });
        render();
        return;
      }

      const merged = mergeAnnualReports(entries);
      report = merged;
      classification = classifyAnnualReport(merged);
      pages = buildAnnualPagePlan(merged, classification);
      if (pageIndex >= pages.length) pageIndex = Math.max(0, pages.length - 1);
      loading = false;
      loadError = null;
      render();

      if (!merged.reading.complete && pollAttempts < MAX_POLL_ATTEMPTS) {
        pollAttempts += 1;
        pollTimer = window.setTimeout(() => {
          pollTimer = undefined;
          if (!controller.signal.aborted && isOpen()) {
            void fetchYear(targetYear, true);
          }
        }, POLL_INTERVAL_MS);
      }
    } catch (error) {
      if (controller.signal.aborted || signal.aborted || !isOpen()) return;
      loading = false;
      loadError = error instanceof Error ? error.message : String(error);
      render();
    } finally {
      signal.removeEventListener("abort", onParentAbort);
    }
  }

  function exportPng(
    format: AnnualReportExportFormat,
    triggerBtn: HTMLButtonElement,
    originalLabel: string,
  ): void {
    if (!report || !classification) return;
    const ctx = buildFormatContext(report);
    void renderAnnualReportPngBlob({
      report,
      classification,
      ctx,
      theme,
      privacy,
      format,
      scale: 2,
      document,
    })
      .then((blob) => {
        downloadBlob(document, annualReportFileName(report!.year, format, theme), blob);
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
      .catch(() => undefined);
  }

  function copyPng(triggerBtn: HTMLButtonElement): void {
    if (!report || !classification) return;
    const clipboard = document.defaultView?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
    if (!clipboard?.write || typeof globalThis.ClipboardItem !== "function") return;

    const format: AnnualReportExportFormat = viewMode === "spread" ? "spread" : "poster";
    const ctx = buildFormatContext(report);
    const blobPromise = renderAnnualReportPngBlob({
      report,
      classification,
      ctx,
      theme,
      privacy,
      format,
      scale: 2,
      document,
    });
    void blobPromise.catch(() => undefined);
    void clipboard
      .write([new globalThis.ClipboardItem({ "image/png": blobPromise })])
      .then(() => {
        if (feedbackTimer !== undefined) window.clearTimeout(feedbackTimer);
        triggerBtn.replaceChildren(
          createRendererSettingsIcon("check-mark", 14),
          h(document, "span", {}, messages.copiedImage),
        );
        triggerBtn.dataset.copied = "true";
        feedbackTimer = window.setTimeout(() => {
          triggerBtn.replaceChildren(
            createRendererSettingsIcon("copy", 14),
            h(document, "span", {}, messages.copyImage),
          );
          delete triggerBtn.dataset.copied;
          feedbackTimer = undefined;
        }, 2_000);
      })
      .catch(() => {
        triggerBtn.replaceChildren(
          createRendererSettingsIcon("alert", 14),
          h(document, "span", {}, messages.copyFailed),
        );
        feedbackTimer = window.setTimeout(() => {
          triggerBtn.replaceChildren(
            createRendererSettingsIcon("copy", 14),
            h(document, "span", {}, messages.copyImage),
          );
          feedbackTimer = undefined;
        }, 2_000);
      });
  }

  function renderTopBar(): HTMLElement {
    const years = Array.from(new Set([year, ...(report?.availableYears ?? [])])).sort(
      (a, b) => b - a,
    );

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
          year = candidate;
          void fetchYear(year);
        });
        return btn;
      }),
    );

    const viewGroup = h(
      document,
      "div",
      { className: "ar-toolbar__group", role: "group" },
      ...(
        [
          { value: "story", label: messages.viewStory },
          { value: "spread", label: messages.viewSpread },
        ] as const
      ).map((item) => {
        const btn = h(
          document,
          "button",
          {
            type: "button",
            className: "ar-pill-btn",
            "aria-pressed": viewMode === item.value ? "true" : "false",
            "data-annual-view-btn": item.value,
          },
          item.label,
        );
        btn.addEventListener("click", () => {
          if (viewMode === item.value) return;
          viewMode = item.value;
          render();
        });
        return btn;
      }),
    );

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

    const hideCostBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-pill-btn ar-pill-btn--privacy",
        "aria-pressed": privacy.hideCost ? "true" : "false",
        "data-annual-privacy": "hideCost",
      },
      createRendererSettingsIcon(privacy.hideCost ? "eye-off" : "eye", 13),
      h(document, "span", {}, messages.hideCost),
    );
    hideCostBtn.addEventListener("click", () => {
      privacy = { ...privacy, hideCost: !privacy.hideCost };
      render();
    });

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
        viewGroup,
        themeGroup,
        h(document, "div", { className: "ar-toolbar__group" }, hideCostBtn, maskNamesBtn),
      ),
      closeBtn,
    );
  }

  function renderStage(): HTMLElement {
    if (loading && !report) {
      return h(
        document,
        "div",
        { className: "ar-stage ar-stage--state", "data-annual-state": "loading" },
        h(document, "span", { className: "ar-pulse-dot", "aria-hidden": "true" }),
        h(document, "p", {}, fill(messages.loading, { year })),
      );
    }

    if (loadError && !report) {
      const retryBtn = h(
        document,
        "button",
        { type: "button", className: "ar-action-btn is-primary", "data-annual-retry": "true" },
        createRendererSettingsIcon("refresh", 14),
        h(document, "span", {}, messages.retry),
      );
      retryBtn.addEventListener("click", () => {
        void fetchYear(year);
      });
      return h(
        document,
        "div",
        { className: "ar-stage ar-stage--state", "data-annual-state": "error" },
        h(document, "p", { className: "ar-error-text" }, fill(messages.loadError, { year })),
        h(document, "p", { className: "ar-error-detail" }, loadError),
        retryBtn,
      );
    }

    if (!report || !classification) {
      return h(document, "div", { className: "ar-stage ar-stage--state" });
    }

    const ctx = buildFormatContext(report);
    const scanningBanner = !report.reading.complete
      ? h(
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
        )
      : null;

    if (viewMode === "spread") {
      return h(
        document,
        "div",
        { className: "ar-stage ar-stage--spread" },
        scanningBanner,
        h(
          document,
          "div",
          { className: "ar-paper-frame ar-paper-frame--spread" },
          renderAnnualReportSpread(document, {
            report,
            classification,
            ctx,
            theme,
            privacy,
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

  function renderFooterActions(): HTMLElement | null {
    if (!report || !classification || classification.profile === "U0_empty") return null;

    const savePosterBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-action-btn is-primary",
        "data-annual-export": "poster",
      },
      createRendererSettingsIcon("download", 14),
      h(document, "span", {}, messages.exportPoster),
    );
    savePosterBtn.addEventListener("click", () => {
      exportPng("poster", savePosterBtn, messages.exportPoster);
    });

    const saveSpreadBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-action-btn",
        "data-annual-export": "spread",
      },
      createRendererSettingsIcon("download", 14),
      h(document, "span", {}, messages.exportSpread),
    );
    saveSpreadBtn.addEventListener("click", () => {
      exportPng("spread", saveSpreadBtn, messages.exportSpread);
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
        h(document, "span", {}, messages.copyImage),
      );
      copyBtn.addEventListener("click", () => {
        if (copyBtn) copyPng(copyBtn);
      });
    }

    return h(
      document,
      "div",
      { className: "ar-footer-actions" },
      savePosterBtn,
      saveSpreadBtn,
      copyBtn,
    );
  }

  function render(): void {
    dialog.dataset.arTheme = theme;
    dialog.dataset.arView = viewMode;
    const shell = h(
      document,
      "div",
      {
        className: viewMode === "spread" ? "ar-shell is-spread" : "ar-shell is-story",
        "data-ar-theme": theme,
        "data-ar-profile": classification?.profile ?? "",
      },
      renderTopBar(),
      renderStage(),
      renderFooterActions(),
    );
    dialog.replaceChildren(shell);
  }

  return {
    element: dialog,
    open(initialYear) {
      if (signal.aborted) return;
      theme = resolveInitialTheme(dialog);
      if (initialYear && initialYear >= 2020 && initialYear <= 2100) {
        year = initialYear;
      }
      show();
      void fetchYear(year);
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
