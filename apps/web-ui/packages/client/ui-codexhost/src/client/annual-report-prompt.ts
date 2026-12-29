import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import { acknowledgeAnnualReportPrompt, getAnnualReportPrompt } from "./api.ts";
import {
  loadHostSettings,
  type HostSettingsSource,
  type WebReleaseAnnouncementControl,
} from "./host-settings-loader.ts";
import { watchReleaseAnnouncement } from "./release-announcement.ts";

const PROMPT_REQUEST_TIMEOUT_MS = 20_000;
const PROMPT_PENDING_RETRY_MS = 3_500;
const RELEASE_ANNOUNCEMENT_SELECTOR = "[data-codexhost-release-announcement-dialog]";

export interface WatchAnnualReportPromptOptions {
  readonly connection: Pick<ConnectionHandle, "state">;
  readonly locale: HostSettingsSource<string>;
  readonly colorScheme: HostSettingsSource<"light" | "dark">;
  readonly getRevisitHint: () => string;
}

let activeAnnualJournal: WebReleaseAnnouncementControl | null = null;
let unsubscribeJournalTheme: (() => void) | null = null;

function stopJournalThemeSync(): void {
  unsubscribeJournalTheme?.();
  unsubscribeJournalTheme = null;
}

function currentLocalYear(): number {
  return new Date().getFullYear();
}

/**
 * Opens the full 8-page Annual Journal directly over the current Web page
 * (used by the permanent avatar-side button and the first-entry invitation CTA).
 */
export function openWebAnnualReport(options: {
  readonly year?: number;
  readonly locale: HostSettingsSource<string>;
  readonly colorScheme: HostSettingsSource<"light" | "dark">;
}): void {
  const targetYear = options.year ?? currentLocalYear();
  void acknowledgeAnnualReportPrompt(targetYear).catch(() => undefined);

  void loadHostSettings()
    .then((pages) => {
      if (!pages.openAnnualReport) return;
      activeAnnualJournal?.dispose();
      stopJournalThemeSync();
      activeAnnualJournal = pages.openAnnualReport({
        ...(options.year !== undefined ? { year: options.year } : {}),
        locale: options.locale.get(),
        colorScheme: options.colorScheme.get(),
        onClose() {
          activeAnnualJournal = null;
          stopJournalThemeSync();
        },
      });
      if (activeAnnualJournal) {
        unsubscribeJournalTheme = options.colorScheme.subscribe(() => {
          activeAnnualJournal?.setColorScheme(options.colorScheme.get());
        });
      }
    })
    .catch(() => {
      // Missing settings bundle or offline state stays silent.
    });
}

/**
 * Checks once per Web page lifecycle after connecting to the Host and opens the
 * one-time vintage boarding-ticket Annual Journal invitation when the current year
 * has local data and has not yet been acknowledged.
 */
export function watchAnnualReportPrompt({
  connection,
  locale,
  colorScheme,
  getRevisitHint,
}: WatchAnnualReportPromptOptions): () => void {
  let stopped = false;
  let checked = false;
  let shown = false;
  let request: AbortController | null = null;
  let retryTimer: number | null = null;
  let deferObserver: MutationObserver | null = null;
  let activePrompt: WebReleaseAnnouncementControl | null = null;
  let unsubscribeTheme: (() => void) | null = null;

  const stopThemeSync = (): void => {
    unsubscribeTheme?.();
    unsubscribeTheme = null;
  };

  const stopDeferObserver = (): void => {
    deferObserver?.disconnect();
    deferObserver = null;
  };

  const openPromptNow = (year: number): void => {
    if (stopped || shown || activeAnnualJournal) return;
    if (document.querySelector(RELEASE_ANNOUNCEMENT_SELECTOR)) {
      stopDeferObserver();
      deferObserver = new MutationObserver(() => {
        if (!document.querySelector(RELEASE_ANNOUNCEMENT_SELECTOR)) {
          stopDeferObserver();
          openPromptNow(year);
        }
      });
      deferObserver.observe(document.body, { childList: true });
      return;
    }

    shown = true;
    void loadHostSettings()
      .then((pages) => {
        if (stopped || activeAnnualJournal || !pages.openAnnualReportPrompt) return;
        activePrompt = pages.openAnnualReportPrompt({
          year,
          locale: locale.get(),
          colorScheme: colorScheme.get(),
          revisitHint: getRevisitHint(),
          onOpen() {
            activePrompt = null;
            stopThemeSync();
            openWebAnnualReport({ year, locale, colorScheme });
          },
          onDismiss() {
            activePrompt = null;
            stopThemeSync();
            void acknowledgeAnnualReportPrompt(year).catch(() => undefined);
          },
        });
        if (activePrompt) {
          unsubscribeTheme = colorScheme.subscribe(() => {
            activePrompt?.setColorScheme(colorScheme.get());
          });
        }
      })
      .catch(() => {
        shown = false;
      });
  };

  const checkOnce = (allowPendingRetry = true): void => {
    if (stopped || checked || shown || connection.state.getSnapshot() !== "connected") return;
    checked = true;
    const controller = new AbortController();
    request = controller;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    void getAnnualReportPrompt(
      AbortSignal.any([controller.signal, AbortSignal.timeout(PROMPT_REQUEST_TIMEOUT_MS)]),
      timeZone ? { timeZone } : {},
    )
      .then((result) => {
        if (stopped || controller.signal.aborted || shown) return;
        if (result.shouldPrompt) {
          openPromptNow(result.year);
          return;
        }
        if (result.pending && !result.acknowledged && allowPendingRetry) {
          retryTimer = window.setTimeout(() => {
            retryTimer = null;
            checked = false;
            checkOnce(false);
          }, PROMPT_PENDING_RETRY_MS);
        }
      })
      .catch(() => {
        // Older Host without annual report prompt RPC stays silent.
      })
      .finally(() => {
        if (request === controller) request = null;
      });
  };

  const unsubscribeConnection = connection.state.subscribe(() => checkOnce());
  checkOnce();

  return () => {
    stopped = true;
    unsubscribeConnection();
    stopThemeSync();
    stopDeferObserver();
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    request?.abort();
    request = null;
    activePrompt?.dispose();
    activePrompt = null;
  };
}

/**
 * Runs startup prompts strictly in sequence: release announcement first, and only after
 * it finishes with no unread notice or is dismissed by the user does the annual journal
 * invitation run — eliminating any race or modal stacking.
 */
export function watchStartupPrompts(
  connection: Pick<ConnectionHandle, "state">,
  locale: HostSettingsSource<string>,
  colorScheme: HostSettingsSource<"light" | "dark">,
  getRevisitHint: () => string,
): () => void {
  let stopped = false;
  let stopAnnual: (() => void) | null = null;
  const stopRelease = watchReleaseAnnouncement({
    connection,
    locale,
    colorScheme,
    onSettled() {
      if (stopped || stopAnnual) return;
      stopAnnual = watchAnnualReportPrompt({ connection, locale, colorScheme, getRevisitHint });
    },
  });
  return () => {
    stopped = true;
    stopRelease();
    stopAnnual?.();
    stopAnnual = null;
  };
}
