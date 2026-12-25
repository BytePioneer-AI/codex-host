/** Shared visual primitives for sidebar browser cookie import surfaces. */
import { useEffect, useState, type ReactNode } from "react";
import {
  Alert02Icon,
  Globe02Icon,
  Key01Icon,
  SquareLock02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SidebarBrowserKey } from "../locales.ts";
import type { SidebarCookieBrowserId } from "../tauri/bridge.ts";
import {
  defaultKeychainItem,
  formatRelativeUsageLabel,
  isValidIconDataUrl,
  siteTileLetter,
  siteTileToneIndex,
} from "./cookie-import-helpers.ts";
import css from "./CookieImportParts.module.css";

const ICON_STROKE = 1.7;

export type CookieImportTranslator = PropsLocale<"sidebarBrowser">["t"];

const SITE_TILE_TONE_CLASSES = [
  css.tileTone0,
  css.tileTone1,
  css.tileTone2,
  css.tileTone3,
  css.tileTone4,
  css.tileTone5,
  css.tileTone6,
  css.tileTone7,
] as const;

/** Format a site's last-used timestamp into concise, user-facing relative copy. */
export function formatUsageTime(epochMs: number, now: number, t: CookieImportTranslator): string {
  const bucket = formatRelativeUsageLabel(epochMs, now);
  if (bucket === null) return "";
  switch (bucket.kind) {
    case "today":
      return t("cookieImport.usage.today");
    case "yesterday":
      return t("cookieImport.usage.yesterday");
    case "days":
      return t("cookieImport.usage.days", { n: String(bucket.n) });
    case "lastWeek":
      return t("cookieImport.usage.lastWeek");
    case "weeks":
      return t("cookieImport.usage.weeks", { n: String(bucket.n) });
    case "months":
      return t("cookieImport.usage.months", { n: String(bucket.n) });
    case "years":
      return t("cookieImport.usage.years", { n: String(bucket.n) });
  }
}

export interface BrowserIconProps {
  readonly iconDataUrl?: string | undefined;
  readonly size: number;
  readonly dimmed?: boolean | undefined;
  readonly fallback?: "globe" | "key" | undefined;
  readonly className?: string | undefined;
}

/**
 * Real desktop browser application icon when available, gracefully degrading to a restrained
 * Lucide glyph if missing or broken.
 */
export function BrowserIcon({
  iconDataUrl,
  size,
  dimmed = false,
  fallback = "globe",
  className,
}: BrowserIconProps): ReactNode {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [iconDataUrl]);

  const classes = [css.browserIcon, dimmed ? css.browserIconDimmed : "", className ?? ""]
    .filter(Boolean)
    .join(" ");

  if (!failed && isValidIconDataUrl(iconDataUrl)) {
    return (
      <img
        src={iconDataUrl}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={classes}
        onError={() => {
          setFailed(true);
        }}
      />
    );
  }

  const fallbackIcon = fallback === "key" ? Key01Icon : Globe02Icon;
  return (
    <UiIcon
      icon={fallbackIcon}
      size={size}
      strokeWidth={ICON_STROKE}
      aria-hidden="true"
      className={[css.browserIconFallback, dimmed ? css.browserIconDimmed : "", className ?? ""]
        .filter(Boolean)
        .join(" ")}
    />
  );
}

export interface SiteTileProps {
  readonly site: string;
  readonly size?: "sm" | "md" | "lg" | undefined;
  readonly muted?: boolean | undefined;
  readonly className?: string | undefined;
}

/** Deterministic colored monogram tile for a site domain. */
export function SiteTile({
  site,
  size = "md",
  muted = false,
  className,
}: SiteTileProps): ReactNode {
  const sizeClass =
    size === "sm" ? css.siteTileSm : size === "lg" ? css.siteTileLg : css.siteTileMd;
  const toneClass = muted
    ? css.tileToneMuted
    : (SITE_TILE_TONE_CLASSES[siteTileToneIndex(site)] ?? css.tileTone0);
  return (
    <span
      className={[css.siteTile, sizeClass, toneClass, className ?? ""].filter(Boolean).join(" ")}
      aria-hidden="true"
    >
      {siteTileLetter(site)}
    </span>
  );
}

export type WizardStep = 1 | 2 | 3;

export interface WizardStepIndicatorProps {
  readonly currentStep: WizardStep;
  readonly canJumpToStep1: boolean;
  readonly onJumpToStep1: () => void;
  readonly t: CookieImportTranslator;
}

const WIZARD_STEPS: readonly { readonly step: WizardStep; readonly labelKey: SidebarBrowserKey }[] =
  [
    { step: 1, labelKey: "cookieImport.steps.browser" },
    { step: 2, labelKey: "cookieImport.steps.sites" },
    { step: 3, labelKey: "cookieImport.steps.import" },
  ];

/** Horizontal 3-step progress indicator for the batch cookie import wizard. */
export function WizardStepIndicator({
  currentStep,
  canJumpToStep1,
  onJumpToStep1,
  t,
}: WizardStepIndicatorProps): ReactNode {
  return (
    <ol className={css.stepList} aria-label={t("cookieImport.steps.label")}>
      {WIZARD_STEPS.map(({ step, labelKey }) => {
        const state = step < currentStep ? "done" : step === currentStep ? "current" : "upcoming";
        const clickable = step === 1 && currentStep === 2 && canJumpToStep1;
        const inner = (
          <>
            {state === "done" ? (
              <span className={css.stepDoneCheck} aria-hidden="true">
                <UiIcon icon={Tick02Icon} size={13} strokeWidth={2.2} />
              </span>
            ) : (
              <span
                className={[
                  css.stepBadge,
                  state === "current" ? css.stepBadgeCurrent : css.stepBadgeUpcoming,
                ].join(" ")}
                aria-hidden="true"
              >
                {step}
              </span>
            )}
            <span
              className={[
                css.stepLabel,
                state === "current"
                  ? css.stepLabelCurrent
                  : state === "done"
                    ? css.stepLabelDone
                    : css.stepLabelUpcoming,
              ].join(" ")}
            >
              {t(labelKey)}
            </span>
          </>
        );
        return (
          <li
            key={step}
            className={css.stepItem}
            aria-current={state === "current" ? "step" : undefined}
          >
            {clickable ? (
              <button type="button" className={css.stepButton} onClick={onJumpToStep1}>
                {inner}
              </button>
            ) : (
              <span className={css.stepStatic}>{inner}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export interface KeychainUnlockViewProps {
  readonly browserId: SidebarCookieBrowserId;
  readonly keychainItem?: string | undefined;
  readonly sitePill?: ReactNode;
  readonly t: CookieImportTranslator;
}

const PASSWORD_DOT_COUNT = 10;

/**
 * Split-pane macOS Keychain prompt guide: tilted miniature system dialog on the left with a
 * softly pulsing "Allow" button, paired with concise two-paragraph instructions on the right.
 */
export function KeychainUnlockView({
  browserId,
  keychainItem,
  sitePill,
  t,
}: KeychainUnlockViewProps): ReactNode {
  const item = defaultKeychainItem(browserId, keychainItem);
  return (
    <div className={css.keychainSplit}>
      <div className={css.keychainMockStage} aria-hidden="true">
        <div className={css.keychainCard}>
          <div className={css.keychainCardTop}>
            <span className={css.keychainLockBadge}>
              <UiIcon icon={SquareLock02Icon} size={16} strokeWidth={ICON_STROKE} />
            </span>
            <div className={css.keychainCardHeading}>
              <p className={css.keychainCardTitle}>
                {t("cookieImport.keychain.sheetTitle", { item })}
              </p>
              <p className={css.keychainCardSubtitle}>{t("cookieImport.keychain.sheetSubtitle")}</p>
            </div>
          </div>
          <div className={css.keychainPasswordRow}>
            <span className={css.keychainPasswordLabel}>
              {t("cookieImport.keychain.passwordLabel")}
            </span>
            <span className={css.keychainPasswordBox}>
              {Array.from({ length: PASSWORD_DOT_COUNT }, (_, idx) => (
                <span key={idx} className={css.keychainDot} />
              ))}
            </span>
          </div>
          <div className={css.keychainButtonRow}>
            <span className={css.keychainBtnAlways}>{t("cookieImport.keychain.alwaysAllow")}</span>
            <span className={css.keychainBtnSpacer} />
            <span className={css.keychainBtnDeny}>{t("cookieImport.keychain.deny")}</span>
            <span className={css.keychainBtnAllow}>{t("cookieImport.keychain.allow")}</span>
          </div>
        </div>
      </div>

      <div className={css.keychainGuide}>
        {sitePill !== undefined && <div className={css.keychainSitePillSlot}>{sitePill}</div>}
        <h3 className={css.keychainGuideTitle}>{t("cookieImport.keychain.title")}</h3>
        <p className={css.keychainGuidePrimary}>{t("cookieImport.keychain.body1")}</p>
        <p className={css.keychainGuideSecondary}>{t("cookieImport.keychain.body2")}</p>
      </div>
    </div>
  );
}

export interface ImportResultViewProps {
  readonly status: "success" | "warning" | "error";
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly sites?: readonly string[] | undefined;
}

/** Centered completion or alert view shared by the wizard final step and single-site quick mode. */
export function ImportResultView({
  status,
  title,
  subtitle,
  sites,
}: ImportResultViewProps): ReactNode {
  const isSuccess = status === "success";
  return (
    <div className={css.resultView} role={isSuccess ? "status" : "alert"}>
      <span
        className={[
          css.resultBadge,
          isSuccess
            ? css.resultBadgeSuccess
            : status === "error"
              ? css.resultBadgeError
              : css.resultBadgeWarning,
        ].join(" ")}
        aria-hidden="true"
      >
        {isSuccess ? (
          <UiIcon icon={Tick02Icon} size={22} strokeWidth={2.2} />
        ) : (
          <UiIcon icon={Alert02Icon} size={22} strokeWidth={ICON_STROKE} />
        )}
      </span>
      <h3 className={css.resultTitle}>{title}</h3>
      {subtitle !== undefined && subtitle !== "" && (
        <p className={css.resultSubtitle}>{subtitle}</p>
      )}
      {isSuccess && sites !== undefined && sites.length > 0 && (
        <div className={css.resultSiteList}>
          {sites.map((site) => (
            <span key={site} className={css.resultSiteChip} title={site}>
              <SiteTile site={site} size="sm" />
              <span className={css.resultSiteChipText}>{site}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
