import { h } from "../dom.js";
import { consoleMessages } from "../messages.js";
import { createRendererSettingsIcon } from "../../settings/icons.js";
import {
  resolveRendererSettingsLocale,
  type RendererSettingsLocale,
} from "../../settings/localization.js";
import { OTTO_TRAIN_DAY_URI, OTTO_TRAIN_NIGHT_URI, createOttoImage } from "./otto-assets.js";
import {
  createAnnualReportDialog,
  type AnnualReportHostTarget,
  type AnnualReportRequestFn,
  type AnnualReportShareTransport,
} from "./dialog.js";
import annualReportCss from "./annual-report.css";
import promptDialogCss from "./prompt-dialog.css";
import shareDialogCss from "./share-dialog.css";

export const ANNUAL_REPORT_PROMPT_DIALOG_ATTRIBUTE = "data-codexhost-annual-report-prompt-dialog";
export const ANNUAL_REPORT_STANDALONE_ATTRIBUTE = "data-codexhost-annual-report-standalone";

export interface AnnualReportPromptDialogOptions {
  readonly year: number;
  readonly locale: string;
  readonly ownerDocument?: Document;
  readonly colorScheme?: "light" | "dark" | "inherit";
  /** Optional custom revisit hint (e.g. mentioning the avatar-side shortcut on Web). */
  readonly revisitHint?: string;
  /** Fires once when the user chooses to open the Annual Journal now. */
  readonly onOpen?: () => void;
  /** Fires once when the user dismisses via "Later", close button, or Escape. */
  readonly onDismiss?: () => void;
}

export interface AnnualReportOverlayControl {
  setColorScheme(colorScheme: "light" | "dark" | "inherit"): void;
  dispose(): void;
}

export interface StandaloneAnnualReportOptions {
  readonly year?: number;
  readonly locale: string;
  readonly timeZone?: string;
  readonly ownerDocument?: Document;
  readonly colorScheme?: "light" | "dark" | "inherit";
  readonly request: AnnualReportRequestFn;
  readonly getTargets: () => readonly AnnualReportHostTarget[];
  readonly discoverTargets?: (signal: AbortSignal) => Promise<readonly AnnualReportHostTarget[]>;
  readonly shareTransport?: AnnualReportShareTransport;
  readonly harnessName?: (id: string) => string;
  readonly fallbackModelName?: (model: string, harness?: string) => string;
  readonly onClose?: () => void;
}

function isZhLocale(locale: string): boolean {
  const resolved: RendererSettingsLocale = resolveRendererSettingsLocale([locale]);
  return resolved === "zh-CN";
}

function resolveTheme(
  ownerDocument: Document,
  colorScheme: "light" | "dark" | "inherit" | undefined,
): "day" | "night" {
  if (colorScheme === "dark") return "night";
  if (colorScheme === "light") return "day";
  const view = ownerDocument.defaultView ?? globalThis.window;
  if (
    typeof view?.matchMedia === "function" &&
    view.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "night";
  }
  return "day";
}

function mountShadowHost(
  ownerDocument: Document,
  attribute: string,
  cssText: string,
  colorScheme: "light" | "dark" | "inherit" | undefined,
): { host: HTMLDivElement; shadow: ShadowRoot } | null {
  const body = ownerDocument.body;
  if (!body) return null;
  // Remove any stale instance of the same overlay first.
  const stale = ownerDocument.querySelector(`[${attribute}]`);
  stale?.remove();

  const host = ownerDocument.createElement("div");
  host.setAttribute(attribute, "true");
  host.style.setProperty("-webkit-app-region", "no-drag");
  if (colorScheme && colorScheme !== "inherit") {
    host.style.colorScheme = colorScheme;
  }
  const shadow = host.attachShadow({ mode: "open" });
  const style = ownerDocument.createElement("style");
  style.textContent = cssText;
  shadow.append(style);
  body.append(host);
  return { host, shadow };
}

/**
 * Opens the one-time per-year vintage boarding-ticket invitation dialog.
 * Mirrors `openReleaseAnnouncementDialog` so Desktop and Web share one Shadow DOM modal.
 */
export function openAnnualReportPromptDialog(
  options: AnnualReportPromptDialogOptions,
): AnnualReportOverlayControl | null {
  const ownerDocument = options.ownerDocument ?? globalThis.document;
  if (!ownerDocument?.body) return null;

  const mounted = mountShadowHost(
    ownerDocument,
    ANNUAL_REPORT_PROMPT_DIALOG_ATTRIBUTE,
    promptDialogCss,
    options.colorScheme,
  );
  if (!mounted) return null;

  const { host, shadow } = mounted;
  const zh = isZhLocale(options.locale);
  let theme = resolveTheme(ownerDocument, options.colorScheme);
  let settled = false;

  const dialog = ownerDocument.createElement("dialog");
  dialog.className = "ar-invite-dialog";
  dialog.tabIndex = -1;
  dialog.dataset.arTheme = theme;
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute(
    "aria-label",
    zh ? `${options.year} 年度手账已就绪` : `Your ${options.year} Annual Journal is ready`,
  );

  const settle = (outcome: "open" | "dismiss" | "dispose"): void => {
    if (settled) return;
    settled = true;
    try {
      if (dialog.open) dialog.close();
    } catch {
      // Ignore detach close errors.
    }
    host.remove();
    if (outcome === "open") options.onOpen?.();
    else if (outcome === "dismiss") options.onDismiss?.();
  };

  const render = (): void => {
    dialog.dataset.arTheme = theme;

    const closeBtn = h(
      ownerDocument,
      "button",
      {
        type: "button",
        className: "ar-invite-close",
        "aria-label": zh ? "关闭" : "Close",
      },
      createRendererSettingsIcon("close", 15),
    );
    closeBtn.addEventListener("click", () => settle("dismiss"));

    const openBtn = h(
      ownerDocument,
      "button",
      {
        type: "button",
        className: "ar-invite-btn ar-invite-btn--primary",
        "data-annual-invite-open": "true",
      },
      createRendererSettingsIcon("sparkles", 14),
      h(ownerDocument, "span", {}, zh ? "立即开启年度手账" : "Open Annual Journal"),
    );
    openBtn.addEventListener("click", () => settle("open"));

    const laterBtn = h(
      ownerDocument,
      "button",
      {
        type: "button",
        className: "ar-invite-btn ar-invite-btn--secondary",
        "data-annual-invite-later": "true",
      },
      zh ? "稍后再看" : "Later",
    );
    laterBtn.addEventListener("click", () => settle("dismiss"));

    const hintText =
      options.revisitHint ??
      (zh
        ? "之后可随时在「设置 → 用量统计」重看"
        : "Revisit anytime in Settings → Usage Statistics");

    const card = h(
      ownerDocument,
      "div",
      { className: "ar-invite-card" },
      h(
        ownerDocument,
        "div",
        { className: "ar-invite-top" },
        h(
          ownerDocument,
          "span",
          { className: "ar-invite-brand" },
          createRendererSettingsIcon("ticket", 15),
          h(ownerDocument, "span", {}, zh ? "CodexHost 年度手账" : "CodexHost Annual Journal"),
        ),
        h(
          ownerDocument,
          "div",
          { className: "ar-invite-top-right" },
          h(
            ownerDocument,
            "span",
            { className: "ar-invite-tab" },
            h(ownerDocument, "span", { className: "ar-invite-tab-seam", "aria-hidden": "true" }),
            h(ownerDocument, "span", {}, String(options.year)),
          ),
          closeBtn,
        ),
      ),
      h(
        ownerDocument,
        "div",
        { className: "ar-invite-ticket-wrap" },
        h(ownerDocument, "span", { className: "ar-invite-tape ar-invite-tape--tl" }),
        h(ownerDocument, "span", { className: "ar-invite-tape ar-invite-tape--br" }),
        h(
          ownerDocument,
          "div",
          { className: "ar-invite-ticket" },
          h(
            ownerDocument,
            "div",
            { className: "ar-invite-ticket__inner" },
            h(
              ownerDocument,
              "span",
              { className: "ar-invite-ticket__kicker" },
              zh ? `${options.year} 算力号专列 · 登车邀请` : `${options.year} COMPUTE EXPRESS`,
            ),
            h(
              ownerDocument,
              "h2",
              { className: "ar-invite-ticket__title" },
              zh ? `你的 ${options.year} 年度手账已生成` : `Your ${options.year} Annual Journal`,
            ),
            h(
              ownerDocument,
              "div",
              { className: "ar-invite-ticket__art" },
              createOttoImage(
                ownerDocument,
                theme === "night" ? OTTO_TRAIN_NIGHT_URI : OTTO_TRAIN_DAY_URI,
                "ar-invite-ticket__img",
                639,
                213,
              ),
            ),
          ),
        ),
      ),
      h(
        ownerDocument,
        "p",
        { className: "ar-invite-desc" },
        zh
          ? "回顾全年 AI 搭档、365 天编码热力墙与专属年度称号，全程本地生成，隐私零上传。"
          : "Explore your AI partners, 365-day activity wall, and yearly archetype — generated 100% locally.",
      ),
      h(ownerDocument, "div", { className: "ar-invite-actions" }, openBtn, laterBtn),
      h(
        ownerDocument,
        "p",
        { className: "ar-invite-hint" },
        createRendererSettingsIcon("ticket", 13),
        h(ownerDocument, "span", {}, hintText),
      ),
    );

    dialog.replaceChildren(card);
  };

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    settle("dismiss");
  });

  let pointerDownInsideInvite = false;
  dialog.addEventListener("pointerdown", (event) => {
    pointerDownInsideInvite = event.target !== dialog;
  });
  dialog.addEventListener("click", (event) => {
    const startedInside = pointerDownInsideInvite;
    pointerDownInsideInvite = false;
    if (!startedInside && event.target === dialog) {
      settle("dismiss");
    }
  });

  render();
  shadow.append(dialog);
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
    dialog.focus({ preventScroll: true });
  } else {
    dialog.setAttribute("open", "");
  }

  return {
    setColorScheme(next) {
      if (settled) return;
      if (next && next !== "inherit") host.style.colorScheme = next;
      else host.style.removeProperty("color-scheme");
      const nextTheme = resolveTheme(ownerDocument, next);
      if (nextTheme !== theme) {
        theme = nextTheme;
        render();
      }
    },
    dispose() {
      settle("dispose");
    },
  };
}

/**
 * Opens the full 8-page Annual Journal dialog directly inside a standalone Shadow DOM host,
 * callable from Web's avatar bar, Desktop shortcuts, or the first-entry invitation modal.
 */
export function openStandaloneAnnualReportDialog(
  options: StandaloneAnnualReportOptions,
): AnnualReportOverlayControl | null {
  const ownerDocument = options.ownerDocument ?? globalThis.document;
  if (!ownerDocument?.body) return null;

  const mounted = mountShadowHost(
    ownerDocument,
    ANNUAL_REPORT_STANDALONE_ATTRIBUTE,
    `${annualReportCss}\n${shareDialogCss}`,
    options.colorScheme,
  );
  if (!mounted) return null;

  const { host, shadow } = mounted;
  const controller = new AbortController();
  let disposed = false;

  const resolvedLocale = resolveRendererSettingsLocale([options.locale]);
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  const messages = consoleMessages(resolvedLocale).usageStatistics;

  const handle = createAnnualReportDialog({
    document: ownerDocument,
    messages,
    locale: resolvedLocale,
    timeZone,
    signal: controller.signal,
    request: options.request,
    getTargets: options.getTargets,
    ...(options.discoverTargets ? { discoverTargets: options.discoverTargets } : {}),
    ...(options.shareTransport ? { shareTransport: options.shareTransport } : {}),
    harnessName: options.harnessName ?? ((id) => id),
    ...(options.fallbackModelName ? { fallbackModelName: options.fallbackModelName } : {}),
  });

  const cleanup = (notifyClose: boolean): void => {
    if (disposed) return;
    disposed = true;
    controller.abort();
    handle.close();
    host.remove();
    if (notifyClose) options.onClose?.();
  };

  handle.element.addEventListener("close", () => cleanup(true), { once: true });
  shadow.append(handle.element);
  handle.open(options.year);

  return {
    setColorScheme(next) {
      if (disposed) return;
      if (next && next !== "inherit") host.style.colorScheme = next;
      else host.style.removeProperty("color-scheme");
    },
    dispose() {
      cleanup(false);
    },
  };
}
