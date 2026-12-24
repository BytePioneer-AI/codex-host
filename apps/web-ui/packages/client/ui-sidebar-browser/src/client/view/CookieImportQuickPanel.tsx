/** Single-site quick import panel, import status banner, and macOS Keychain prompt diagram. */
import type { ReactNode } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Info,
  KeyRound,
  Loader2,
  Lock,
  ShieldAlert,
} from "lucide-react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SidebarBrowserCookieOffer, SidebarBrowserImportRunResult } from "../tauri/bridge.ts";
import { shortBrowserLabel } from "./cookie-import-helpers.ts";
import css from "./CookieImportModal.module.css";

const ICON_STROKE = 1.7;

type CookieImportTranslator = PropsLocale<"sidebarBrowser">["t"];

export interface KeychainPromptDiagramProps {
  readonly compact?: boolean | undefined;
  readonly active?: boolean | undefined;
  readonly t: CookieImportTranslator;
}

/**
 * Restrained macOS Keychain authorization schematic highlighting the "Allow" button
 * and advising against "Always Allow".
 */
export function KeychainPromptDiagram({
  compact = false,
  active = false,
  t,
}: KeychainPromptDiagramProps): ReactNode {
  return (
    <div
      className={[
        css.keychainDiagram,
        compact ? css.keychainDiagramCompact : "",
        active ? css.keychainDiagramActive : "",
      ].join(" ")}
    >
      <div className={css.keychainSheet} aria-hidden="true">
        <span className={css.keychainLockBadge}>
          <Lock size={15} strokeWidth={ICON_STROKE} />
        </span>
        <div className={css.keychainContent}>
          <p className={css.keychainTitle}>{t("cookieImport.keychainDiagram.title")}</p>
          {!compact && (
            <p className={css.keychainSubtitle}>{t("cookieImport.keychainDiagram.subtitle")}</p>
          )}
          <div className={css.keychainPasswordField}>
            <span className={css.keychainDot} />
            <span className={css.keychainDot} />
            <span className={css.keychainDot} />
            <span className={css.keychainDot} />
            <span className={css.keychainDot} />
            <span className={css.keychainDot} />
          </div>
          <div className={css.keychainButtons}>
            <span className={css.keychainBtnDimmed}>
              {t("cookieImport.keychainDiagram.alwaysAllow")}
            </span>
            <span className={css.keychainBtnMuted}>{t("cookieImport.keychainDiagram.deny")}</span>
            <span className={css.keychainBtnAllow}>{t("cookieImport.keychainDiagram.allow")}</span>
          </div>
        </div>
      </div>
      <p className={css.keychainCaption}>{t("cookieImport.keychainDiagram.caption")}</p>
    </div>
  );
}

export interface ImportStatusBannerProps {
  readonly importing: boolean;
  readonly requiresKeychain: boolean;
  readonly importResult: SidebarBrowserImportRunResult | null;
  readonly showKeychainDiagram?: boolean | undefined;
  readonly t: CookieImportTranslator;
}

/** Status banner shared between batch and single-site cookie import flows. */
export function ImportStatusBanner({
  importing,
  requiresKeychain,
  importResult,
  showKeychainDiagram = true,
  t,
}: ImportStatusBannerProps): ReactNode {
  if (importing) {
    return (
      <div className={css.statusStack}>
        <div className={`${css.banner} ${css.bannerNeutral}`} role="status">
          <div className={css.bannerBody}>
            <Loader2
              size={14}
              strokeWidth={ICON_STROKE}
              className={`${css.bannerIcon} ${css.spinner}`}
              aria-hidden="true"
            />
            <p className={css.bannerText}>
              {requiresKeychain
                ? t("cookieImport.status.importingKeychain")
                : t("cookieImport.status.importing")}
            </p>
          </div>
        </div>
        {requiresKeychain && showKeychainDiagram && <KeychainPromptDiagram compact active t={t} />}
      </div>
    );
  }
  if (importResult === null) return null;
  if (importResult.status === "imported") {
    const text =
      importResult.failedSites.length > 0
        ? t("cookieImport.status.importedPartial", {
            sites: String(importResult.importedSites.length),
            cookies: String(importResult.importedCookieCount),
            failed: String(importResult.failedSites.length),
          })
        : t("cookieImport.status.imported", {
            sites: String(importResult.importedSites.length),
            cookies: String(importResult.importedCookieCount),
          });
    return (
      <div className={`${css.banner} ${css.bannerSuccess}`} role="status">
        <div className={css.bannerBody}>
          <CheckCircle2
            size={14}
            strokeWidth={ICON_STROKE}
            className={css.bannerIcon}
            aria-hidden="true"
          />
          <p className={css.bannerText}>{text}</p>
        </div>
      </div>
    );
  }
  if (importResult.status === "keychain_denied" || importResult.status === "keychain_not_found") {
    return (
      <div className={`${css.banner} ${css.bannerWarning}`} role="alert">
        <div className={css.bannerBody}>
          <ShieldAlert
            size={14}
            strokeWidth={ICON_STROKE}
            className={css.bannerIcon}
            aria-hidden="true"
          />
          <p className={css.bannerText}>
            {t(
              importResult.status === "keychain_denied"
                ? "cookieImport.status.keychainDenied"
                : "cookieImport.status.keychainNotFound",
            )}
          </p>
        </div>
      </div>
    );
  }
  if (importResult.status === "cancelled" || importResult.status === "empty") {
    return (
      <div className={`${css.banner} ${css.bannerNeutral}`} role="status">
        <div className={css.bannerBody}>
          <Info size={14} strokeWidth={ICON_STROKE} className={css.bannerIcon} aria-hidden="true" />
          <p className={css.bannerText}>
            {t(
              importResult.status === "cancelled"
                ? "cookieImport.status.cancelled"
                : "cookieImport.status.empty",
            )}
          </p>
        </div>
      </div>
    );
  }
  const detail = importResult.message?.trim();
  return (
    <div className={`${css.banner} ${css.bannerError}`} role="alert">
      <div className={css.bannerBody}>
        <AlertCircle
          size={14}
          strokeWidth={ICON_STROKE}
          className={css.bannerIcon}
          aria-hidden="true"
        />
        <p className={css.bannerText}>
          {detail
            ? t("cookieImport.status.failedDetail", { message: detail })
            : t("cookieImport.status.failed")}
        </p>
      </div>
    </div>
  );
}

export interface CookieSingleOfferPanelProps {
  readonly offer: SidebarBrowserCookieOffer;
  readonly importing: boolean;
  readonly importResult: SidebarBrowserImportRunResult | null;
  readonly t: CookieImportTranslator;
}

/** Focused single-site sign-in import panel opened from the address-bar sign-in chip. */
export function CookieSingleOfferPanel({
  offer,
  importing,
  importResult,
  t,
}: CookieSingleOfferPanelProps): ReactNode {
  const browser = shortBrowserLabel(offer.browserLabel);
  const metaParts = [
    browser,
    offer.profileName.trim(),
    t("cookieImport.site.cookies", { count: String(offer.cookieCount) }),
  ].filter((part) => part !== "");
  const importedSuccess =
    importResult?.status === "imported" && importResult.importedSites.length > 0;

  if (importedSuccess) {
    return (
      <div className={css.singleSuccess} role="status">
        <span className={css.singleSuccessBadge} aria-hidden="true">
          <CheckCircle2 size={22} strokeWidth={ICON_STROKE} />
        </span>
        <p className={css.singleSuccessTitle}>{t("cookieImport.single.importedTitle")}</p>
        <span className={css.singleSuccessDomainPill} title={offer.site}>
          {offer.site}
        </span>
        <p className={css.singleSuccessSub}>
          {t("cookieImport.single.imported", {
            cookies: String(importResult.importedCookieCount),
          })}
        </p>
      </div>
    );
  }

  return (
    <div className={css.singlePanel}>
      <div className={css.singleSiteCard}>
        <span className={css.singleSiteBadge} aria-hidden="true">
          <KeyRound size={16} strokeWidth={ICON_STROKE} />
        </span>
        <div className={css.singleSiteInfo}>
          <span className={css.singleSiteDomain} title={offer.site}>
            {offer.site}
          </span>
          <span className={css.singleSiteMeta} title={metaParts.join(" · ")}>
            {metaParts.join(" · ")}
          </span>
        </div>
      </div>

      {offer.requiresKeychain && (
        <>
          <p className={css.singleDescription}>
            {t("cookieImport.single.description", { site: offer.site, browser })}
          </p>
          <KeychainPromptDiagram active={importing} t={t} />
        </>
      )}

      {!offer.requiresKeychain && importing && (
        <div className={`${css.banner} ${css.bannerNeutral}`} role="status">
          <div className={css.bannerBody}>
            <Loader2
              size={14}
              strokeWidth={ICON_STROKE}
              className={`${css.bannerIcon} ${css.spinner}`}
              aria-hidden="true"
            />
            <p className={css.bannerText}>
              {t("cookieImport.single.autoImporting", { site: offer.site, browser })}
            </p>
          </div>
        </div>
      )}

      {(offer.requiresKeychain || !importing) && (
        <ImportStatusBanner
          importing={importing}
          requiresKeychain={offer.requiresKeychain}
          importResult={importResult}
          showKeychainDiagram={false}
          t={t}
        />
      )}
    </div>
  );
}
