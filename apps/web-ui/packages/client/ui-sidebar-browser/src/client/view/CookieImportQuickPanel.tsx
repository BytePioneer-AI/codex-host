/** Step-3 import execution/result view, single-site quick import view, and modal footer. */
import type { ReactNode } from "react";
import { Loading03Icon, SquareLock02Icon } from "@hugeicons/core-free-icons";
import { Button, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  SidebarBrowserCookieOffer,
  SidebarBrowserImportRunResult,
  SidebarCookieBrowserId,
} from "../tauri/bridge.ts";
import { shortBrowserLabel } from "./cookie-import-helpers.ts";
import {
  ImportResultView,
  KeychainUnlockView,
  SiteTile,
  type CookieImportTranslator,
  type WizardStep,
} from "./CookieImportParts.tsx";
import css from "./CookieImportModal.module.css";

const ICON_STROKE = 1.7;

function describeNonSuccessResult(
  result: SidebarBrowserImportRunResult,
  t: CookieImportTranslator,
): { readonly status: "warning" | "error"; readonly title: string; readonly subtitle: string } {
  switch (result.status) {
    case "keychain_denied":
      return {
        status: "warning",
        title: t("cookieImport.result.deniedTitle"),
        subtitle: t("cookieImport.result.deniedSub"),
      };
    case "keychain_not_found":
      return {
        status: "warning",
        title: t("cookieImport.result.notFoundTitle"),
        subtitle: t("cookieImport.result.notFoundSub"),
      };
    case "cancelled":
      return {
        status: "warning",
        title: t("cookieImport.result.cancelledTitle"),
        subtitle: t("cookieImport.result.cancelledSub"),
      };
    case "empty":
      return {
        status: "warning",
        title: t("cookieImport.result.emptyTitle"),
        subtitle: t("cookieImport.result.emptySub"),
      };
    default: {
      const detail = result.message?.trim();
      return {
        status: "error",
        title: t("cookieImport.result.failedTitle"),
        subtitle:
          detail !== undefined && detail !== ""
            ? t("cookieImport.result.failedDetail", { message: detail })
            : t("cookieImport.result.failedSub"),
      };
    }
  }
}

export interface ImportProgressStepProps {
  readonly browserId: SidebarCookieBrowserId;
  readonly keychainItem?: string | undefined;
  readonly requiresKeychain: boolean;
  readonly importing: boolean;
  readonly importResult: SidebarBrowserImportRunResult | null;
  readonly t: CookieImportTranslator;
}

/** Step 3 of the batch wizard: Keychain unlock split guide, loader, or result summary. */
export function ImportProgressStep({
  browserId,
  keychainItem,
  requiresKeychain,
  importing,
  importResult,
  t,
}: ImportProgressStepProps): ReactNode {
  if (importing || importResult === null) {
    if (requiresKeychain) {
      return (
        <div className={css.stepCentered}>
          <KeychainUnlockView browserId={browserId} keychainItem={keychainItem} t={t} />
        </div>
      );
    }
    return (
      <div className={css.loadingStage} role="status">
        <UiIcon
          icon={Loading03Icon}
          size={24}
          strokeWidth={ICON_STROKE}
          className={css.spinner}
          aria-hidden="true"
        />
        <p className={css.loadingStageText}>{t("cookieImport.progress.importing")}</p>
      </div>
    );
  }

  if (importResult.status === "imported" && importResult.importedSites.length > 0) {
    const subtitle =
      importResult.failedSites.length > 0
        ? t("cookieImport.result.successBatchPartial", {
            failed: String(importResult.failedSites.length),
          })
        : t("cookieImport.result.successBatchSub");
    return (
      <div className={css.stepCentered}>
        <ImportResultView
          status="success"
          title={t("cookieImport.result.successBatchTitle", {
            count: String(importResult.importedSites.length),
          })}
          subtitle={subtitle}
          sites={importResult.importedSites}
        />
      </div>
    );
  }

  const failure = describeNonSuccessResult(importResult, t);
  return (
    <div className={css.stepCentered}>
      <ImportResultView status={failure.status} title={failure.title} subtitle={failure.subtitle} />
    </div>
  );
}

export interface SingleOfferStepProps {
  readonly offer: SidebarBrowserCookieOffer;
  readonly importing: boolean;
  readonly importResult: SidebarBrowserImportRunResult | null;
  readonly t: CookieImportTranslator;
}

/** Single-site quick import view launched from the address-bar sign-in chip. */
export function SingleOfferStep({
  offer,
  importing,
  importResult,
  t,
}: SingleOfferStepProps): ReactNode {
  const browser = shortBrowserLabel(offer.browserLabel);
  const profile = offer.profileName.trim();
  const fromMeta =
    profile !== ""
      ? t("cookieImport.single.fromMeta", { browser, profile })
      : t("cookieImport.single.fromMetaNoProfile", { browser });

  const sitePill = (
    <div className={css.singleSitePill}>
      <SiteTile site={offer.site} size="md" />
      <span className={css.singleSitePillDomain} title={offer.site}>
        {offer.site}
      </span>
      <span className={css.singleSitePillMeta} title={fromMeta}>
        {fromMeta}
      </span>
    </div>
  );

  if (importing || importResult === null) {
    if (offer.requiresKeychain) {
      return (
        <div className={css.stepCentered}>
          <KeychainUnlockView
            browserId={offer.browserId}
            keychainItem={offer.keychainItem}
            sitePill={sitePill}
            t={t}
          />
        </div>
      );
    }
    return (
      <div className={css.loadingStage} role="status">
        {sitePill}
        <UiIcon
          icon={Loading03Icon}
          size={22}
          strokeWidth={ICON_STROKE}
          className={css.spinner}
          aria-hidden="true"
        />
        <p className={css.loadingStageText}>
          {t("cookieImport.progress.importingSite", { site: offer.site })}
        </p>
      </div>
    );
  }

  if (importResult.status === "imported" && importResult.importedSites.length > 0) {
    return (
      <div className={css.stepCentered}>
        <ImportResultView
          status="success"
          title={t("cookieImport.result.successSingleTitle", { site: offer.site })}
          subtitle={t("cookieImport.result.successSingleSub")}
          sites={importResult.importedSites}
        />
      </div>
    );
  }

  const failure = describeNonSuccessResult(importResult, t);
  return (
    <div className={css.stepCentered}>
      <ImportResultView status={failure.status} title={failure.title} subtitle={failure.subtitle} />
    </div>
  );
}

export interface CookieImportFooterProps {
  readonly view: "single" | "wizard" | "imported";
  readonly step: WizardStep;
  readonly singleOffer: SidebarBrowserCookieOffer | null;
  readonly importing: boolean;
  readonly importResult: SidebarBrowserImportRunResult | null;
  readonly requiresKeychain: boolean;
  readonly canProceedStep1: boolean;
  readonly canStartImport: boolean;
  readonly selectedSiteCount: number;
  readonly totalSiteCount: number;
  readonly onClose: () => void;
  readonly onGoToStep2: () => void;
  readonly onBackToStep1: () => void;
  readonly onBackToStep2: () => void;
  readonly onRunBatchImport: () => void;
  readonly onCancelBatchImport: () => void;
  readonly onRetrySingleImport: () => void;
  readonly onCancelSingleImport: () => void;
  readonly onSwitchToWizard: () => void;
  readonly t: CookieImportTranslator;
}

/** Fixed modal footer bar shared across single-site, 3-step wizard, and imported management views. */
export function CookieImportFooter({
  view,
  step,
  singleOffer,
  importing,
  importResult,
  requiresKeychain,
  canProceedStep1,
  canStartImport,
  selectedSiteCount,
  totalSiteCount,
  onClose,
  onGoToStep2,
  onBackToStep1,
  onBackToStep2,
  onRunBatchImport,
  onCancelBatchImport,
  onRetrySingleImport,
  onCancelSingleImport,
  onSwitchToWizard,
  t,
}: CookieImportFooterProps): ReactNode {
  const succeeded =
    !importing && importResult?.status === "imported" && importResult.importedSites.length > 0;

  if (singleOffer !== null) {
    if (importing || importResult === null) {
      return (
        <div className={css.footer}>
          <span className={css.footNote}>
            <UiIcon
              icon={Loading03Icon}
              size={13}
              strokeWidth={ICON_STROKE}
              className={`${css.footIcon} ${css.spinner}`}
              aria-hidden="true"
            />
            <span className={css.footNoteText}>
              {singleOffer.requiresKeychain
                ? t("cookieImport.progress.waitingKeychain")
                : t("cookieImport.progress.importing")}
            </span>
          </span>
          <div className={css.footButtons}>
            <Button variant="outline" size="sm" onClick={onCancelSingleImport}>
              {t("cookieImport.progress.cancel")}
            </Button>
          </div>
        </div>
      );
    }
    if (succeeded) {
      return (
        <div className={css.footer}>
          <span className={css.footNote} />
          <div className={css.footButtons}>
            <Button variant="primary" size="sm" onClick={onClose}>
              {t("cookieImport.result.done")}
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className={css.footer}>
        <div className={css.footLeftAction}>
          <Button variant="outline" size="sm" onClick={onSwitchToWizard}>
            {t("cookieImport.single.chooseMore")}
          </Button>
        </div>
        <div className={css.footButtons}>
          <Button variant="outline" size="sm" onClick={onClose}>
            {t("cookieImport.close")}
          </Button>
          <Button variant="primary" size="sm" onClick={onRetrySingleImport}>
            {t("cookieImport.result.retry")}
          </Button>
        </div>
      </div>
    );
  }

  if (view === "imported") {
    return (
      <div className={`${css.footer} ${css.footerDivider}`}>
        <div className={css.footLeftAction}>
          <Button variant="outline" size="sm" onClick={onSwitchToWizard}>
            {t("cookieImport.imported.importMore")}
          </Button>
        </div>
        <div className={css.footButtons}>
          <Button variant="primary" size="sm" onClick={onClose}>
            {t("cookieImport.result.done")}
          </Button>
        </div>
      </div>
    );
  }

  if (step === 1) {
    return (
      <div className={css.footer}>
        <span className={css.footNote}>
          <UiIcon
            icon={SquareLock02Icon}
            size={13}
            strokeWidth={ICON_STROKE}
            className={css.footIcon}
            aria-hidden="true"
          />
          <span className={css.footNoteText}>{t("cookieImport.step1.privacyNote")}</span>
        </span>
        <div className={css.footButtons}>
          <Button variant="outline" size="sm" onClick={onClose}>
            {t("cookieImport.progress.cancel")}
          </Button>
          <Button variant="primary" size="sm" disabled={!canProceedStep1} onClick={onGoToStep2}>
            {t("cookieImport.step1.next")}
          </Button>
        </div>
      </div>
    );
  }

  if (step === 2) {
    const pickedStr = String(selectedSiteCount);
    const totalStr = String(totalSiteCount);
    const summaryText =
      totalSiteCount > 0
        ? t("cookieImport.step2.footSummary", {
            picked: pickedStr,
            total: totalStr,
          }) +
          (requiresKeychain && selectedSiteCount > 0 ? t("cookieImport.step2.footKeychain") : "")
        : "";
    const summaryParts =
      totalSiteCount > 0
        ? t("cookieImport.step2.footSummary", {
            picked: "__PICKED__",
            total: totalStr,
          }).split("__PICKED__")
        : [];
    return (
      <div className={`${css.footer} ${css.footerDivider}`}>
        <span className={css.footNote}>
          {totalSiteCount > 0 && (
            <span className={css.footNoteText} title={summaryText}>
              {summaryParts[0]}
              <strong className={css.footNoteStrong}>{pickedStr}</strong>
              {summaryParts[1]}
              {requiresKeychain && selectedSiteCount > 0
                ? t("cookieImport.step2.footKeychain")
                : ""}
            </span>
          )}
        </span>
        <div className={css.footButtons}>
          <Button variant="outline" size="sm" onClick={onBackToStep1}>
            {t("cookieImport.step2.back")}
          </Button>
          <Button variant="primary" size="sm" disabled={!canStartImport} onClick={onRunBatchImport}>
            {t("cookieImport.step2.importAction", { count: String(selectedSiteCount) })}
          </Button>
        </div>
      </div>
    );
  }

  if (importing || importResult === null) {
    return (
      <div className={css.footer}>
        <span className={css.footNote}>
          <UiIcon
            icon={Loading03Icon}
            size={13}
            strokeWidth={ICON_STROKE}
            className={`${css.footIcon} ${css.spinner}`}
            aria-hidden="true"
          />
          <span className={css.footNoteText}>
            {requiresKeychain
              ? t("cookieImport.progress.waitingKeychain")
              : t("cookieImport.progress.importing")}
          </span>
        </span>
        <div className={css.footButtons}>
          <Button variant="outline" size="sm" onClick={onCancelBatchImport}>
            {t("cookieImport.progress.cancel")}
          </Button>
        </div>
      </div>
    );
  }

  if (succeeded) {
    return (
      <div className={css.footer}>
        <span className={css.footNote} />
        <div className={css.footButtons}>
          <Button variant="primary" size="sm" onClick={onClose}>
            {t("cookieImport.result.done")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={css.footer}>
      <span className={css.footNote} />
      <div className={css.footButtons}>
        <Button variant="outline" size="sm" onClick={onBackToStep2}>
          {t("cookieImport.step2.back")}
        </Button>
        <Button variant="primary" size="sm" onClick={onRunBatchImport}>
          {t("cookieImport.result.retry")}
        </Button>
      </div>
    </div>
  );
}
