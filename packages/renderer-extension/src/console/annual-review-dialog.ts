/*
 * Immersive 6-chapter Annual Review modal dialog, multi-host merger, year switcher,
 * story progress bar, keyboard/swipe navigation, and offline 2x PNG poster export.
 */

import {
  ANNUAL_REVIEW_METHOD,
  annualReviewResultSchema,
  type AnnualReviewParams,
  type AnnualReviewResult,
} from "@codexhost/shared-contracts";

import { h } from "./dom.js";
import type { AnnualReviewMessages } from "./annual-review-messages.js";
import {
  annualReviewPosterFileName,
  buildAnnualReviewPosterModel,
  buildCoveredNameLookup,
  hasAnnualReviewData,
  type AnnualReviewPosterTheme,
  type AnnualReviewPrivacyOptions,
} from "./annual-review-format.js";
import { renderAnnualReviewPosterPngBlob } from "./annual-review-poster.js";
import {
  renderArsenalSlide,
  renderCollabSlide,
  renderComputeSlide,
  renderCoverSlide,
  renderPosterSlide,
  renderRhythmSlide,
  type AnnualReviewSlideContext,
} from "./annual-review-slides.js";
import { downloadBlob } from "./receipt-image.js";
import { mergeAnnualReviews } from "./usage/annual-review-merge.js";
import {
  ALL_USAGE_HOSTS,
  usageHostIds,
  type RendererUsageStatisticsHost,
} from "./usage/usage-hosts.js";
import { fill } from "./usage/format.js";
import { createRendererSettingsIcon, createRendererSettingsSpinner } from "../settings/icons.js";

export type AnnualReviewRequest = (
  method: string,
  params: unknown,
  hostId: string,
  signal?: AbortSignal,
) => Promise<unknown>;

export interface AnnualReviewScope {
  readonly hostIds: readonly string[];
  readonly scopeLabel: string | null;
  readonly isAllHosts: boolean;
  readonly hostLabel: (hostId: string) => string;
  readonly harnessNames: ReadonlyMap<string, string>;
}

export interface AnnualReviewDialog {
  readonly element: HTMLDialogElement;
  open(scope: AnnualReviewScope, year?: number): void;
  close(): void;
}

const TOTAL_CHAPTERS = 6;
const CHAPTER_KEYS = ["cover", "arsenal", "compute", "rhythm", "collab", "poster"] as const;

function resolveInitialTheme(element: HTMLElement): AnnualReviewPosterTheme {
  const root = element.getRootNode();
  const hostScheme =
    root instanceof ShadowRoot && root.host instanceof HTMLElement
      ? root.host.style.colorScheme
      : "";
  if (hostScheme === "dark") return "dark";
  if (hostScheme === "light") return "light";
  const view = element.ownerDocument.defaultView ?? globalThis.window;
  if (
    typeof view?.matchMedia === "function" &&
    view.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function canCopyImageToClipboard(document: Document): boolean {
  const view = document.defaultView ?? globalThis.window;
  const clipboard = view?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
  return typeof clipboard?.write === "function" && typeof globalThis.ClipboardItem === "function";
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button, a, input, textarea, [role='switch'], [role='menuitem']"));
}

/** Creates the restrained, high-craft Annual Review entry button for the Usage Statistics header. */
export function createAnnualReviewTriggerButton(
  document: Document,
  messages: AnnualReviewMessages,
  onClick: () => void,
): HTMLButtonElement {
  const btn = h(
    document,
    "button",
    {
      type: "button",
      className: "console-usage-annual-trigger",
      "data-annual-review-trigger": "true",
    },
    createRendererSettingsIcon("sparkles", 14),
    h(document, "span", {}, messages.trigger),
  );
  btn.addEventListener("click", onClick);
  return btn;
}

/** Modal shell hosting the 6-chapter machine-wide Agent Annual Review experience. */
export function createAnnualReviewDialog(
  document: Document,
  messages: AnnualReviewMessages,
  request: AnnualReviewRequest,
  locale: string,
  signal: AbortSignal,
): AnnualReviewDialog {
  const dialog = h(document, "dialog", {
    className: "console-annual-dialog",
    "aria-label": messages.dialogLabel,
  });

  let activeScope: AnnualReviewScope | null = null;
  let selectedYear = new Date().getFullYear();
  let chapterIndex = 0;
  let status: "idle" | "loading" | "ready" | "error" = "idle";
  let result: AnnualReviewResult | null = null;
  let errorMessage = "";
  let hostWarnings: string[] = [];
  let posterTheme: AnnualReviewPosterTheme = "dark";
  let privacy: AnnualReviewPrivacyOptions = {
    hideProjectNames: false,
    hideCost: false,
    hideSessionTitles: false,
  };
  let yearMenuOpen = false;
  let loadGeneration = 0;
  let loadController: AbortController | null = null;
  let savedTimer: number | undefined;
  let copiedTimer: number | undefined;
  let touchStartX: number | null = null;
  let touchStartY: number | null = null;

  const clearFeedbackTimers = (): void => {
    if (savedTimer !== undefined) {
      window.clearTimeout(savedTimer);
      savedTimer = undefined;
    }
    if (copiedTimer !== undefined) {
      window.clearTimeout(copiedTimer);
      copiedTimer = undefined;
    }
  };

  const abortLoad = (): void => {
    loadController?.abort();
    loadController = null;
  };

  const isDialogOpen = (): boolean => dialog.open || dialog.hasAttribute("open");

  const close = (): void => {
    abortLoad();
    clearFeedbackTimers();
    yearMenuOpen = false;
    status = "idle";
    if (typeof dialog.close === "function") {
      try {
        if (dialog.open) dialog.close();
      } catch {
        // Fallback for headless test environments.
      }
    }
    dialog.removeAttribute("open");
    dialog.replaceChildren();
  };

  const showModal = (): void => {
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
  };

  const goToChapter = (nextIndex: number): void => {
    const clamped = Math.max(0, Math.min(TOTAL_CHAPTERS - 1, nextIndex));
    if (clamped === chapterIndex) return;
    chapterIndex = clamped;
    yearMenuOpen = false;
    render();
    const stage = dialog.querySelector<HTMLElement>(".console-annual-stage");
    if (stage) stage.scrollTop = 0;
  };

  const fetchYear = (year: number): void => {
    if (!activeScope || signal.aborted) return;
    abortLoad();
    const generation = ++loadGeneration;
    const controller = new AbortController();
    loadController = controller;
    selectedYear = year;
    status = "loading";
    errorMessage = "";
    hostWarnings = [];
    yearMenuOpen = false;
    render();

    const params: AnnualReviewParams = {
      year,
      timezoneOffsetMinutes: new Date().getTimezoneOffset(),
    };
    const scope = activeScope;
    const targets = scope.hostIds.length > 0 ? scope.hostIds : ["local"];

    void Promise.allSettled(
      targets.map(async (hostId) => {
        const raw = await request(ANNUAL_REVIEW_METHOD, params, hostId, controller.signal);
        return { hostId, parsed: annualReviewResultSchema.parse(raw) };
      }),
    ).then((settled) => {
      if (signal.aborted || controller.signal.aborted || generation !== loadGeneration) return;
      const successes: AnnualReviewResult[] = [];
      const warnings: string[] = [];
      let firstError = "";

      settled.forEach((outcome, idx) => {
        const hostId = targets[idx] ?? "local";
        if (outcome.status === "fulfilled") {
          successes.push(outcome.value.parsed);
        } else {
          const msg =
            outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
          if (!firstError) firstError = msg;
          warnings.push(fill(messages.partialHostWarning, { host: scope.hostLabel(hostId) }));
        }
      });

      if (successes.length === 0) {
        status = "error";
        result = null;
        errorMessage = firstError || fill(messages.errorTitle, { year });
        hostWarnings = [];
        render();
        return;
      }

      const merged = successes.length === 1 ? successes[0]! : mergeAnnualReviews(successes);
      result = merged;
      selectedYear = merged.year;
      hostWarnings = warnings;
      status = "ready";
      if (!hasAnnualReviewData(merged)) chapterIndex = 0;
      render();
    });
  };

  const buildYearOptions = (): number[] => {
    const years = new Set<number>([selectedYear]);
    if (result) {
      years.add(result.year);
      for (const y of result.availableYears) years.add(y);
    }
    return [...years].sort((a, b) => b - a);
  };

  const renderYearSelector = (): HTMLElement => {
    const years = buildYearOptions();
    if (years.length <= 1) {
      return h(
        document,
        "span",
        { className: "console-annual-year-static", "data-annual-year": String(selectedYear) },
        fill(messages.yearOption, { year: selectedYear }),
      );
    }
    if (years.length <= 4) {
      return h(
        document,
        "div",
        {
          className: "console-annual-year-pills",
          role: "group",
          "aria-label": messages.yearLabel,
        },
        ...years.map((y) => {
          const btn = h(
            document,
            "button",
            {
              type: "button",
              className: "console-annual-year-pill",
              "aria-pressed": y === selectedYear ? "true" : "false",
              "data-annual-year-option": String(y),
            },
            String(y),
          );
          btn.addEventListener("click", () => {
            if (y !== selectedYear) fetchYear(y);
          });
          return btn;
        }),
      );
    }

    const trigger = h(
      document,
      "button",
      {
        type: "button",
        className: "console-annual-year-menu-btn",
        "aria-haspopup": "menu",
        "aria-expanded": yearMenuOpen ? "true" : "false",
        "data-annual-year-trigger": "true",
      },
      h(document, "span", {}, fill(messages.yearOption, { year: selectedYear })),
      createRendererSettingsIcon("chevron-down", 13),
    );
    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      yearMenuOpen = !yearMenuOpen;
      render();
    });

    const menu = yearMenuOpen
      ? h(
          document,
          "div",
          { className: "console-annual-year-popup", role: "menu" },
          ...years.map((y) => {
            const item = h(
              document,
              "button",
              {
                type: "button",
                role: "menuitem",
                className:
                  y === selectedYear
                    ? "console-annual-year-popup__item is-active"
                    : "console-annual-year-popup__item",
                "data-annual-year-option": String(y),
              },
              fill(messages.yearOption, { year: y }),
            );
            item.addEventListener("click", () => {
              yearMenuOpen = false;
              if (y !== selectedYear) fetchYear(y);
              else render();
            });
            return item;
          }),
        )
      : null;

    return h(document, "div", { className: "console-annual-year-dropdown" }, trigger, menu);
  };

  const renderSlide = (data: AnnualReviewResult): HTMLElement => {
    const scope = activeScope;
    const harnessName = buildCoveredNameLookup(data, scope?.harnessNames);
    const slideCtx: AnnualReviewSlideContext = {
      document,
      data,
      messages,
      locale,
      scopeLabel: scope?.scopeLabel ?? null,
      isAllHosts: scope?.isAllHosts ?? false,
      harnessName,
      onStartReview: () => goToChapter(1),
      posterState: {
        theme: posterTheme,
        privacy,
        canCopyImage: canCopyImageToClipboard(document),
        onThemeChange: (next) => {
          if (next === posterTheme) return;
          posterTheme = next;
          render();
        },
        onPrivacyChange: (key, value) => {
          privacy = { ...privacy, [key]: value };
          render();
        },
        onSavePng: (btn) => {
          const model = buildAnnualReviewPosterModel({
            data,
            messages,
            locale,
            privacy,
            scopeLabel: scope?.scopeLabel ?? null,
            harnessName,
          });
          void renderAnnualReviewPosterPngBlob({
            model,
            theme: posterTheme,
            scale: 2,
            document,
          })
            .then((blob) => {
              downloadBlob(document, annualReviewPosterFileName(data.year), blob);
              if (savedTimer !== undefined) window.clearTimeout(savedTimer);
              btn.replaceChildren(
                createRendererSettingsIcon("check-mark", 15),
                h(document, "span", {}, messages.poster.savedPng),
              );
              btn.dataset.saved = "true";
              savedTimer = window.setTimeout(() => {
                btn.replaceChildren(
                  createRendererSettingsIcon("download", 15),
                  h(document, "span", {}, messages.poster.savePng),
                );
                delete btn.dataset.saved;
                savedTimer = undefined;
              }, 2_000);
            })
            .catch(() => undefined);
        },
        onCopyPng: (btn) => {
          const clipboard =
            document.defaultView?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
          if (!clipboard?.write || typeof globalThis.ClipboardItem !== "function") return;
          const model = buildAnnualReviewPosterModel({
            data,
            messages,
            locale,
            privacy,
            scopeLabel: scope?.scopeLabel ?? null,
            harnessName,
          });
          // Create the Promise synchronously inside the click gesture for WebKit clipboard support.
          const blobPromise = renderAnnualReviewPosterPngBlob({
            model,
            theme: posterTheme,
            scale: 2,
            document,
          });
          void blobPromise.catch(() => undefined);
          void clipboard
            .write([new globalThis.ClipboardItem({ "image/png": blobPromise })])
            .then(() => {
              if (copiedTimer !== undefined) window.clearTimeout(copiedTimer);
              btn.replaceChildren(
                createRendererSettingsIcon("check-mark", 15),
                h(document, "span", {}, messages.poster.copiedImage),
              );
              btn.dataset.copied = "true";
              copiedTimer = window.setTimeout(() => {
                btn.replaceChildren(
                  createRendererSettingsIcon("copy", 15),
                  h(document, "span", {}, messages.poster.copyImage),
                );
                delete btn.dataset.copied;
                copiedTimer = undefined;
              }, 2_000);
            })
            .catch(() => undefined);
        },
      },
    };

    switch (chapterIndex) {
      case 0:
        return renderCoverSlide(slideCtx);
      case 1:
        return renderArsenalSlide(slideCtx);
      case 2:
        return renderComputeSlide(slideCtx);
      case 3:
        return renderRhythmSlide(slideCtx);
      case 4:
        return renderCollabSlide(slideCtx);
      default:
        return renderPosterSlide(slideCtx);
    }
  };

  const render = (): void => {
    const closeBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "console-annual-close",
        "aria-label": messages.close,
        title: messages.close,
        "data-annual-close": "true",
      },
      createRendererSettingsIcon("close", 16),
    );
    closeBtn.addEventListener("click", close);

    const hasData = status === "ready" && result !== null && hasAnnualReviewData(result);

    const progressRail = h(
      document,
      "nav",
      {
        className: "console-annual-progress",
        "aria-label": messages.dialogLabel,
      },
      ...CHAPTER_KEYS.map((key, idx) => {
        const isCurrent = hasData && idx === chapterIndex;
        const isPassed = hasData && idx < chapterIndex;
        const segBtn = h(
          document,
          "button",
          {
            type: "button",
            className: `console-annual-progress__step${isCurrent ? " is-current" : ""}${isPassed ? " is-passed" : ""}`,
            disabled: !hasData,
            "aria-current": isCurrent ? "step" : undefined,
            "data-annual-step": String(idx),
          },
          h(document, "span", { className: "console-annual-progress__bar", "aria-hidden": "true" }),
          h(
            document,
            "span",
            { className: "console-annual-progress__label" },
            messages.chapters[key],
          ),
        );
        segBtn.addEventListener("click", () => goToChapter(idx));
        return segBtn;
      }),
    );

    const topBar = h(
      document,
      "header",
      { className: "console-annual-topbar" },
      h(
        document,
        "div",
        { className: "console-annual-topbar__left" },
        h(document, "span", { className: "console-annual-topbar__brand" }, messages.eyebrow),
        activeScope?.scopeLabel
          ? h(
              document,
              "span",
              { className: "console-annual-topbar__scope" },
              activeScope.scopeLabel,
            )
          : null,
      ),
      h(
        document,
        "div",
        { className: "console-annual-topbar__right" },
        renderYearSelector(),
        closeBtn,
      ),
    );

    const warningBanner =
      hostWarnings.length > 0
        ? h(
            document,
            "div",
            { className: "console-annual-warning", role: "status" },
            createRendererSettingsIcon("alert", 14),
            h(document, "span", {}, hostWarnings.join(" ")),
          )
        : null;

    let stageContent: HTMLElement;
    if (status === "loading") {
      stageContent = h(
        document,
        "div",
        { className: "console-annual-state", "data-annual-state": "loading" },
        createRendererSettingsSpinner(24, document),
        h(
          document,
          "h3",
          { className: "console-annual-state__title" },
          fill(messages.loadingTitle, { year: selectedYear }),
        ),
        h(document, "p", { className: "console-annual-state__desc" }, messages.loadingDetail),
      );
    } else if (status === "error") {
      const retryBtn = h(
        document,
        "button",
        { type: "button", className: "console-annual-cta", "data-annual-retry": "true" },
        createRendererSettingsIcon("refresh", 14),
        h(document, "span", {}, messages.retry),
      );
      retryBtn.addEventListener("click", () => fetchYear(selectedYear));
      stageContent = h(
        document,
        "div",
        { className: "console-annual-state", "data-annual-state": "error" },
        createRendererSettingsIcon("alert", 24),
        h(
          document,
          "h3",
          { className: "console-annual-state__title" },
          fill(messages.errorTitle, { year: selectedYear }),
        ),
        h(document, "p", { className: "console-annual-state__desc" }, errorMessage),
        retryBtn,
      );
    } else if (status === "ready" && result && !hasData) {
      stageContent = h(
        document,
        "div",
        { className: "console-annual-state", "data-annual-state": "empty" },
        createRendererSettingsIcon("sparkles", 24),
        h(
          document,
          "h3",
          { className: "console-annual-state__title" },
          fill(messages.emptyTitle, { year: result.year }),
        ),
        h(document, "p", { className: "console-annual-state__desc" }, messages.emptyDetail),
      );
    } else if (status === "ready" && result) {
      stageContent = renderSlide(result);
    } else {
      stageContent = h(document, "div", { className: "console-annual-state" });
    }

    const stage = h(
      document,
      "div",
      { className: "console-annual-stage" },
      warningBanner,
      stageContent,
    );

    let footerNav: HTMLElement | null = null;
    if (hasData) {
      const prevBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "console-annual-nav-btn",
          disabled: chapterIndex <= 0,
          "data-annual-prev": "true",
        },
        createRendererSettingsIcon("chevron-left", 15),
        h(document, "span", {}, messages.prev),
      );
      prevBtn.addEventListener("click", () => goToChapter(chapterIndex - 1));

      const nextBtn = h(
        document,
        "button",
        {
          type: "button",
          className:
            chapterIndex < TOTAL_CHAPTERS - 1
              ? "console-annual-nav-btn is-primary"
              : "console-annual-nav-btn",
          disabled: chapterIndex >= TOTAL_CHAPTERS - 1,
          "data-annual-next": "true",
        },
        h(document, "span", {}, messages.next),
        createRendererSettingsIcon("chevron-right", 15),
      );
      nextBtn.addEventListener("click", () => goToChapter(chapterIndex + 1));

      footerNav = h(
        document,
        "footer",
        { className: "console-annual-footer" },
        prevBtn,
        h(
          document,
          "span",
          { className: "console-annual-counter" },
          `${String(chapterIndex + 1).padStart(2, "0")} / ${String(TOTAL_CHAPTERS).padStart(2, "0")}`,
        ),
        nextBtn,
      );
    }

    const shell = h(
      document,
      "div",
      { className: "console-annual-shell" },
      topBar,
      progressRail,
      stage,
      footerNav,
    );

    dialog.replaceChildren(shell);
  };

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) {
      close();
      return;
    }
    if (
      yearMenuOpen &&
      event.target instanceof Element &&
      !event.target.closest(".console-annual-year-dropdown")
    ) {
      yearMenuOpen = false;
      render();
    }
  });

  dialog.addEventListener(
    "touchstart",
    (event) => {
      const touch = event.touches[0];
      if (!touch) return;
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
    },
    { passive: true },
  );

  dialog.addEventListener(
    "touchend",
    (event) => {
      const touch = event.changedTouches[0];
      if (!touch || touchStartX === null || touchStartY === null) return;
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;
      touchStartX = null;
      touchStartY = null;
      if (status !== "ready" || !result || !hasAnnualReviewData(result)) return;
      if (Math.abs(dx) >= 52 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        goToChapter(dx < 0 ? chapterIndex + 1 : chapterIndex - 1);
      }
    },
    { passive: true },
  );

  let lastHandledKeyEvent: KeyboardEvent | null = null;
  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      !isDialogOpen() ||
      event === lastHandledKeyEvent ||
      event.defaultPrevented ||
      event.isComposing
    ) {
      return;
    }
    if (event.key === "Escape") {
      lastHandledKeyEvent = event;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (yearMenuOpen) {
        yearMenuOpen = false;
        render();
      } else {
        close();
      }
      return;
    }
    if (status !== "ready" || !result || !hasAnnualReviewData(result)) return;
    if (event.key === "ArrowRight") {
      lastHandledKeyEvent = event;
      event.preventDefault();
      goToChapter(chapterIndex + 1);
    } else if (event.key === "ArrowLeft") {
      lastHandledKeyEvent = event;
      event.preventDefault();
      goToChapter(chapterIndex - 1);
    } else if (event.key === "Home") {
      lastHandledKeyEvent = event;
      event.preventDefault();
      goToChapter(0);
    } else if (event.key === "End") {
      lastHandledKeyEvent = event;
      event.preventDefault();
      goToChapter(TOTAL_CHAPTERS - 1);
    } else if (event.key === " " && !isInteractiveTarget(event.target)) {
      lastHandledKeyEvent = event;
      event.preventDefault();
      goToChapter(chapterIndex + 1);
    }
  };
  dialog.addEventListener("keydown", onKeyDown, { signal });
  document.addEventListener("keydown", onKeyDown, { capture: true, signal });
  signal.addEventListener("abort", close, { once: true });

  return {
    element: dialog,
    open(scope, year = new Date().getFullYear()) {
      if (signal.aborted) return;
      activeScope = scope;
      chapterIndex = 0;
      posterTheme = resolveInitialTheme(dialog);
      privacy = { hideProjectNames: false, hideCost: false, hideSessionTitles: false };
      showModal();
      fetchYear(year);
    },
    close,
  };
}

export function createAnnualReviewEntry(
  document: Document,
  messages: AnnualReviewMessages,
  request: AnnualReviewRequest,
  locale: string,
  signal: AbortSignal,
  resolveScope: () => {
    readonly offeredHosts: readonly RendererUsageStatisticsHost[] | undefined;
    readonly hostId: string;
    readonly hostLabel: (hostId: string) => string;
    readonly harnessNames: ReadonlyMap<string, string>;
  },
): { readonly button: HTMLButtonElement; readonly element: HTMLDialogElement } {
  const dialog = createAnnualReviewDialog(document, messages, request, locale, signal);
  const button = createAnnualReviewTriggerButton(document, messages, () => {
    const s = resolveScope();
    dialog.open({
      hostIds: usageHostIds(s.offeredHosts, s.hostId),
      scopeLabel: (s.offeredHosts?.length ?? 0) <= 1 ? null : s.hostLabel(s.hostId),
      isAllHosts: s.hostId === ALL_USAGE_HOSTS,
      hostLabel: s.hostLabel,
      harnessNames: s.harnessNames,
    });
  });
  return { button, element: dialog.element };
}
