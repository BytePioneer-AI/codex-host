/** Step-1 browser selector, step-2 site picker, and imported-sites management views. */
import { useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { AltArrowDownIcon, DangerCircleIcon } from "@solar-icons/react/linear";
import {
  Button,
  Checkbox,
  Menu,
  SearchField,
  Skeleton,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarBrowserKey } from "../locales.ts";
import type {
  SidebarBrowserImportSitesResult,
  SidebarBrowserImportSourcesResult,
  SidebarBrowserImportedSiteRecord,
  SidebarCookieBrowserId,
  SidebarCookieBrowserProfile,
  SidebarCookieBrowserSource,
  SidebarCookieSensitiveKind,
  SidebarCookieSiteSummary,
  SidebarCookieSourceUnavailableReason,
} from "../tauri/bridge.ts";
import {
  isPlatformLockedUnavailableSource,
  isUsableBrowserSource,
  pickDefaultProfile,
  shortBrowserLabel,
  sortBrowserSourcesForDisplay,
  type OrderedCookieSiteGroups,
} from "./cookie-import-helpers.ts";
import {
  BrowserIcon,
  SiteTile,
  formatUsageTime,
  type CookieImportTranslator,
} from "./CookieImportParts.tsx";
import css from "./CookieImportModal.module.css";

const ICON_STROKE = 1.7;

function unavailableMessageKey(
  reason: SidebarCookieSourceUnavailableReason | undefined,
): SidebarBrowserKey {
  switch (reason) {
    case "windows_locked":
      return "cookieImport.unavailable.windowsLocked";
    case "safari_fda":
      return "cookieImport.unavailable.safariFda";
    case "linux_keyring":
      return "cookieImport.unavailable.linuxKeyring";
    case "not_installed":
      return "cookieImport.unavailable.notInstalled";
    default:
      return "cookieImport.unavailable.generic";
  }
}

function sensitiveKindKey(kind: SidebarCookieSensitiveKind | undefined): SidebarBrowserKey | null {
  switch (kind) {
    case "email":
      return "cookieImport.step2.sensitive.email";
    case "banking":
      return "cookieImport.step2.sensitive.banking";
    case "sso":
      return "cookieImport.step2.sensitive.sso";
    default:
      return null;
  }
}

function SkeletonRows({ count }: { readonly count: number }): ReactNode {
  return (
    <div className={css.skeletonList} aria-busy="true">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className={css.skeletonRow}>
          <Skeleton width="52%" height={16} radius="var(--dsw-radius-xs)" />
          <Skeleton width={76} height={14} radius="var(--dsw-radius-xs)" />
        </div>
      ))}
    </div>
  );
}

export interface BrowserSelectStepProps {
  readonly sourcesResult: SidebarBrowserImportSourcesResult | null;
  readonly sourcesLoading: boolean;
  readonly sourcesError: boolean;
  readonly onRetrySources: () => void;
  readonly selectedBrowserId: SidebarCookieBrowserId | "";
  readonly profileByBrowser: Readonly<Partial<Record<SidebarCookieBrowserId, string>>>;
  readonly onSelectBrowser: (browserId: SidebarCookieBrowserId) => void;
  readonly onSelectProfile: (browserId: SidebarCookieBrowserId, profileId: string) => void;
  readonly t: CookieImportTranslator;
}

/** Step 1: Select a local browser (and profile when multiple exist) from an elevated card list. */
export function BrowserSelectStep({
  sourcesResult,
  sourcesLoading,
  sourcesError,
  onRetrySources,
  selectedBrowserId,
  profileByBrowser,
  onSelectBrowser,
  onSelectProfile,
  t,
}: BrowserSelectStepProps): ReactNode {
  const [openMenuBrowserId, setOpenMenuBrowserId] = useState<SidebarCookieBrowserId | null>(null);

  if (sourcesLoading && sourcesResult === null) {
    return (
      <div className={css.stepScroll}>
        <p className={css.stepIntro}>{t("cookieImport.step1.intro")}</p>
        <div className={css.browserCard}>
          <SkeletonRows count={3} />
        </div>
      </div>
    );
  }

  if (sourcesError) {
    return (
      <div className={css.stepScroll}>
        <div className={`${css.banner} ${css.bannerError}`} role="alert">
          <div className={css.bannerBody}>
            <UiIcon
              icon={DangerCircleIcon}
              size={14}
              strokeWidth={ICON_STROKE}
              className={css.bannerIcon}
              aria-hidden="true"
            />
            <p className={css.bannerText}>{t("cookieImport.error.loadSources")}</p>
          </div>
          <Button variant="ghost" size="sm" onClick={onRetrySources}>
            {t("cookieImport.retry")}
          </Button>
        </div>
      </div>
    );
  }

  const orderedSources = sortBrowserSourcesForDisplay(sourcesResult?.sources ?? []);
  const selectableSources = orderedSources.filter(isUsableBrowserSource);
  const platformLockedSources = orderedSources.filter(isPlatformLockedUnavailableSource);
  const listedSources = orderedSources.filter(
    (source) => !isPlatformLockedUnavailableSource(source),
  );
  const lockedBrowserNames = [
    ...new Set(
      platformLockedSources
        .map((source) => shortBrowserLabel(source.label))
        .filter((label) => label !== ""),
    ),
  ];
  const lockedBrowsersNote =
    lockedBrowserNames.length > 0
      ? t("cookieImport.step1.lockedBrowsersNote", {
          browsers: lockedBrowserNames.join(t("cookieImport.step1.listSeparator")),
        })
      : undefined;

  if (listedSources.length === 0) {
    return (
      <div className={css.stepScroll}>
        <div className={css.emptyState}>
          {lockedBrowsersNote ?? t("cookieImport.empty.sources")}
        </div>
      </div>
    );
  }

  const handleRowKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    browserId: SidebarCookieBrowserId,
  ) => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      onSelectBrowser(browserId);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (selectableSources.length <= 1) return;
    event.preventDefault();
    const currentIndex = selectableSources.findIndex((source) => source.browserId === browserId);
    const step = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = (currentIndex + step + selectableSources.length) % selectableSources.length;
    const nextSource = selectableSources[nextIndex];
    if (nextSource === undefined) return;
    onSelectBrowser(nextSource.browserId);
    const parent = event.currentTarget.parentElement;
    const targetRow = parent?.querySelector<HTMLElement>(
      `[data-browser-id="${nextSource.browserId}"]`,
    );
    targetRow?.focus();
  };

  return (
    <div className={css.stepScroll}>
      {selectableSources.length > 0 && (
        <p className={css.stepIntro}>{t("cookieImport.step1.intro")}</p>
      )}
      <div
        className={css.browserCard}
        role="radiogroup"
        aria-label={t("cookieImport.step1.listLabel")}
      >
        {listedSources.map((source) => {
          const usable = isUsableBrowserSource(source);
          const selected = usable && source.browserId === selectedBrowserId;
          const activeProfile: SidebarCookieBrowserProfile | undefined = usable
            ? pickDefaultProfile(source, profileByBrowser[source.browserId])
            : undefined;
          const email = activeProfile?.email?.trim();
          const showEmail =
            email !== undefined &&
            email !== "" &&
            email.toLowerCase() !== (activeProfile?.name ?? "").trim().toLowerCase();
          const showSiteCount = activeProfile?.siteCount !== undefined;
          const hasMultipleProfiles = usable && source.profiles.length > 1;
          const menuOpen = openMenuBrowserId === source.browserId;

          const metaParts: string[] = [];
          if (
            !hasMultipleProfiles &&
            activeProfile !== undefined &&
            activeProfile.name.trim() !== ""
          ) {
            if (showEmail) metaParts.push(email);
          } else if (showEmail) {
            metaParts.push(email);
          }
          if (showSiteCount && activeProfile?.siteCount !== undefined) {
            metaParts.push(
              t("cookieImport.step1.siteCount", { count: String(activeProfile.siteCount) }),
            );
          }

          if (!usable) {
            return (
              <div key={source.browserId} className={`${css.browserRow} ${css.browserRowDisabled}`}>
                <span className={css.browserIconSlot}>
                  <BrowserIcon iconDataUrl={source.iconDataUrl} size={22} dimmed />
                </span>
                <div className={css.browserInfo}>
                  <span className={css.browserNameMuted}>{source.label}</span>
                  <span className={css.browserReason}>
                    {t(unavailableMessageKey(source.unavailableReason))}
                  </span>
                </div>
                <span className={`${css.radioRing} ${css.radioRingDisabled}`} aria-hidden="true" />
              </div>
            );
          }

          return (
            <div
              key={source.browserId}
              data-browser-id={source.browserId}
              role="radio"
              aria-checked={selected}
              tabIndex={selected || selectedBrowserId === "" ? 0 : -1}
              className={[css.browserRow, selected ? css.browserRowSelected : ""].join(" ")}
              onClick={() => {
                onSelectBrowser(source.browserId);
              }}
              onKeyDown={(event) => {
                handleRowKeyDown(event, source.browserId);
              }}
            >
              <span className={css.browserIconSlot}>
                <BrowserIcon iconDataUrl={source.iconDataUrl} size={22} />
              </span>
              <div className={css.browserInfo}>
                <span className={css.browserName}>{source.label}</span>
                {(hasMultipleProfiles || metaParts.length > 0) && (
                  <div className={css.browserMetaRow}>
                    {hasMultipleProfiles && activeProfile !== undefined && (
                      <Menu
                        open={menuOpen}
                        portal
                        compact
                        selectedId={activeProfile.id}
                        items={source.profiles.map((profile) => ({
                          id: profile.id,
                          label: profile.name,
                          value:
                            profile.siteCount !== undefined ? String(profile.siteCount) : undefined,
                        }))}
                        onSelect={(profileId) => {
                          onSelectProfile(source.browserId, profileId);
                          setOpenMenuBrowserId(null);
                        }}
                        onClose={() => {
                          setOpenMenuBrowserId(null);
                        }}
                        anchor={
                          <button
                            type="button"
                            className={css.profileTrigger}
                            aria-label={t("cookieImport.step1.profileSwitch")}
                            aria-expanded={menuOpen}
                            onClick={(event) => {
                              event.stopPropagation();
                              setOpenMenuBrowserId((current) =>
                                current === source.browserId ? null : source.browserId,
                              );
                            }}
                            onKeyDown={(event) => {
                              event.stopPropagation();
                            }}
                          >
                            <span className={css.profileTriggerText}>{activeProfile.name}</span>
                            <UiIcon
                              icon={AltArrowDownIcon}
                              size={12}
                              strokeWidth={ICON_STROKE}
                              className={css.profileTriggerChevron}
                              aria-hidden="true"
                            />
                          </button>
                        }
                      />
                    )}
                    {metaParts.length > 0 && (
                      <span className={css.browserMetaText} title={metaParts.join(" · ")}>
                        {metaParts.join(" · ")}
                      </span>
                    )}
                  </div>
                )}
              </div>
              <span
                className={[css.radioRing, selected ? css.radioRingSelected : ""].join(" ")}
                aria-hidden="true"
              >
                {selected && <span className={css.radioDot} />}
              </span>
            </div>
          );
        })}
      </div>
      {lockedBrowsersNote !== undefined && (
        <p className={css.lockedBrowsersNote}>{lockedBrowsersNote}</p>
      )}
    </div>
  );
}

interface SiteRowProps {
  readonly item: SidebarCookieSiteSummary;
  readonly checked: boolean;
  readonly isCurrent: boolean;
  readonly sensitiveMode: boolean;
  readonly disabled: boolean;
  readonly now: number;
  readonly onToggle: (site: string, next: boolean) => void;
  readonly t: CookieImportTranslator;
}

function SiteRow({
  item,
  checked,
  isCurrent,
  sensitiveMode,
  disabled,
  now,
  onToggle,
  t,
}: SiteRowProps): ReactNode {
  const sensitiveKey = sensitiveMode ? sensitiveKindKey(item.sensitiveKind) : null;
  const trailingText = sensitiveMode
    ? sensitiveKey !== null
      ? t(sensitiveKey)
      : ""
    : formatUsageTime(item.lastUsedAt, now, t);

  return (
    <div
      className={css.siteRow}
      onClick={() => {
        if (!disabled) onToggle(item.site, !checked);
      }}
    >
      <span
        className={css.siteCheckWrap}
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        <Checkbox
          size="sm"
          checked={checked}
          disabled={disabled}
          onChange={(next) => {
            onToggle(item.site, next);
          }}
          inputProps={{ "aria-label": item.site }}
        />
      </span>
      <SiteTile site={item.site} size="md" />
      <span className={css.siteMain}>
        <span className={css.siteDomain} title={item.site}>
          {item.site}
        </span>
        {isCurrent && (
          <span className={css.siteChipCurrent}>{t("cookieImport.step2.badgeCurrent")}</span>
        )}
        {item.alreadyImported && (
          <span className={css.siteChipImported}>{t("cookieImport.step2.badgeImported")}</span>
        )}
      </span>
      {trailingText !== "" && (
        <span
          className={sensitiveMode ? css.siteTrailingTag : css.siteTrailingTime}
          title={trailingText}
        >
          {trailingText}
        </span>
      )}
    </div>
  );
}

export interface SiteSelectStepProps {
  readonly selectedSource: SidebarCookieBrowserSource | undefined;
  readonly sitesResult: SidebarBrowserImportSitesResult | null;
  readonly sitesLoading: boolean;
  readonly sitesError: boolean;
  readonly onRetrySites: () => void;
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly onSearchKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly selectedSites: ReadonlySet<string>;
  readonly onToggleSite: (site: string, checked: boolean) => void;
  readonly orderedGroups: OrderedCookieSiteGroups;
  readonly showOlderBody: boolean;
  readonly onToggleOlder: () => void;
  readonly now: number;
  readonly t: CookieImportTranslator;
}

/** Step 2: Search and pick sites from a frameless, airy scrolling list. */
export function SiteSelectStep({
  selectedSource,
  sitesResult,
  sitesLoading,
  sitesError,
  onRetrySites,
  query,
  onQueryChange,
  onSearchKeyDown,
  selectedSites,
  onToggleSite,
  orderedGroups,
  showOlderBody,
  onToggleOlder,
  now,
  t,
}: SiteSelectStepProps): ReactNode {
  if (sitesLoading) {
    return (
      <div className={css.stepFill}>
        <SkeletonRows count={6} />
      </div>
    );
  }

  if (sitesError) {
    return (
      <div className={css.stepFill}>
        <div className={`${css.banner} ${css.bannerError}`} role="alert">
          <div className={css.bannerBody}>
            <UiIcon
              icon={DangerCircleIcon}
              size={14}
              strokeWidth={ICON_STROKE}
              className={css.bannerIcon}
              aria-hidden="true"
            />
            <p className={css.bannerText}>{t("cookieImport.error.loadSites")}</p>
          </div>
          <Button variant="ghost" size="sm" onClick={onRetrySites}>
            {t("cookieImport.retry")}
          </Button>
        </div>
      </div>
    );
  }

  const totalSites = sitesResult?.sites.length ?? 0;
  if (totalSites === 0) {
    return (
      <div className={css.stepFill}>
        <div className={css.emptyState}>{t("cookieImport.empty.sites")}</div>
      </div>
    );
  }

  const normalizedQuery = query.trim().toLowerCase();
  const hasQuery = normalizedQuery !== "";
  const showGoogleRow =
    (sitesResult?.skippedGoogleCount ?? 0) > 0 &&
    (!hasQuery || "accounts.google.com".includes(normalizedQuery));
  const recentRows = [
    ...(orderedGroups.pinnedCurrent !== undefined ? [orderedGroups.pinnedCurrent] : []),
    ...orderedGroups.recent,
  ];
  const shortBrowser = shortBrowserLabel(selectedSource?.label ?? "");

  return (
    <div className={css.stepFill}>
      <div className={css.searchWrap} onKeyDown={onSearchKeyDown}>
        <SearchField
          className={css.searchField}
          placeholder={t("cookieImport.step2.searchPlaceholder", {
            total: String(totalSites),
          })}
          aria-label={t("cookieImport.step2.searchPlaceholder", {
            total: String(totalSites),
          })}
          value={query}
          onChange={onQueryChange}
          clearLabel={t("cookieImport.step2.searchClear")}
          onClear={() => {
            onQueryChange("");
          }}
        />
      </div>

      {orderedGroups.totalMatching === 0 && !showGoogleRow ? (
        <div className={css.emptyState}>{t("cookieImport.empty.search")}</div>
      ) : (
        <div className={css.siteScroll}>
          {recentRows.length > 0 && (
            <section className={css.siteSection}>
              <div className={css.sectionHeader}>
                <div className={css.sectionTitleGroup}>
                  <span className={css.sectionTitle}>{t("cookieImport.step2.recentTitle")}</span>
                  <span className={css.sectionHint}>{t("cookieImport.step2.recentHint")}</span>
                </div>
              </div>
              {recentRows.map((item) => (
                <SiteRow
                  key={item.site}
                  item={item}
                  checked={selectedSites.has(item.site)}
                  isCurrent={orderedGroups.pinnedCurrent?.site === item.site}
                  sensitiveMode={item.group === "sensitive"}
                  disabled={false}
                  now={now}
                  onToggle={onToggleSite}
                  t={t}
                />
              ))}
            </section>
          )}

          {orderedGroups.older.length > 0 && (
            <section className={css.siteSection}>
              <button
                type="button"
                className={css.olderToggle}
                aria-expanded={showOlderBody}
                onClick={onToggleOlder}
              >
                <span>
                  {t("cookieImport.step2.olderToggle", {
                    count: String(orderedGroups.older.length),
                  })}
                </span>
                <UiIcon
                  icon={AltArrowDownIcon}
                  size={13}
                  strokeWidth={ICON_STROKE}
                  className={[css.chevron, showOlderBody ? css.chevronOpen : ""].join(" ")}
                  aria-hidden="true"
                />
              </button>
              {showOlderBody &&
                orderedGroups.older.map((item) => (
                  <SiteRow
                    key={item.site}
                    item={item}
                    checked={selectedSites.has(item.site)}
                    isCurrent={false}
                    sensitiveMode={false}
                    disabled={false}
                    now={now}
                    onToggle={onToggleSite}
                    t={t}
                  />
                ))}
            </section>
          )}

          {orderedGroups.sensitive.length > 0 && (
            <section className={css.siteSection}>
              <div className={css.sectionHeader}>
                <div className={css.sectionTitleGroup}>
                  <span className={css.sectionTitle}>{t("cookieImport.step2.sensitiveTitle")}</span>
                  <span className={css.sectionHint}>{t("cookieImport.step2.sensitiveHint")}</span>
                </div>
              </div>
              {orderedGroups.sensitive.map((item) => (
                <SiteRow
                  key={item.site}
                  item={item}
                  checked={selectedSites.has(item.site)}
                  isCurrent={false}
                  sensitiveMode
                  disabled={false}
                  now={now}
                  onToggle={onToggleSite}
                  t={t}
                />
              ))}
            </section>
          )}

          {showGoogleRow && (
            <section className={css.siteSection}>
              <div className={css.sectionHeader}>
                <span className={css.sectionTitle}>{t("cookieImport.step2.cantBringTitle")}</span>
              </div>
              <div className={css.googleRow}>
                <SiteTile site="accounts.google.com" size="md" muted />
                <div className={css.googleRowBody}>
                  <span className={css.googleDomain}>accounts.google.com</span>
                  <p className={css.googleNote}>
                    {t("cookieImport.step2.googleNote", {
                      browser: shortBrowser === "" ? "Chrome" : shortBrowser,
                    })}
                  </p>
                </div>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

export interface ImportedSitesViewProps {
  readonly records: readonly SidebarBrowserImportedSiteRecord[];
  readonly loading: boolean;
  readonly error: boolean;
  readonly removeError: boolean;
  readonly removingSite: string | null;
  readonly onRetry: () => void;
  readonly onRemove: (site: string) => void;
  readonly now: number;
  readonly t: CookieImportTranslator;
}

/** Subview listing already-imported sites with one-click removal. */
export function ImportedSitesView({
  records,
  loading,
  error,
  removeError,
  removingSite,
  onRetry,
  onRemove,
  now,
  t,
}: ImportedSitesViewProps): ReactNode {
  return (
    <div className={css.stepFill}>
      {removeError && (
        <div className={`${css.banner} ${css.bannerError}`} role="alert">
          <div className={css.bannerBody}>
            <UiIcon
              icon={DangerCircleIcon}
              size={14}
              strokeWidth={ICON_STROKE}
              className={css.bannerIcon}
              aria-hidden="true"
            />
            <p className={css.bannerText}>{t("cookieImport.error.removeSite")}</p>
          </div>
        </div>
      )}

      {loading && records.length === 0 ? (
        <SkeletonRows count={3} />
      ) : error ? (
        <div className={`${css.banner} ${css.bannerError}`} role="alert">
          <div className={css.bannerBody}>
            <UiIcon
              icon={DangerCircleIcon}
              size={14}
              strokeWidth={ICON_STROKE}
              className={css.bannerIcon}
              aria-hidden="true"
            />
            <p className={css.bannerText}>{t("cookieImport.error.loadImported")}</p>
          </div>
          <Button variant="ghost" size="sm" onClick={onRetry}>
            {t("cookieImport.retry")}
          </Button>
        </div>
      ) : records.length === 0 ? (
        <div className={css.emptyState}>{t("cookieImport.empty.imported")}</div>
      ) : (
        <div className={css.importedScroll}>
          {records.map((record) => {
            const time = formatUsageTime(record.importedAt, now, t);
            const browser = shortBrowserLabel(record.browserLabel);
            const profile = record.profileName.trim();
            const meta =
              profile !== ""
                ? t("cookieImport.imported.fromMeta", { browser, profile, time })
                : t("cookieImport.imported.fromMetaNoProfile", { browser, time });
            return (
              <div key={record.site} className={css.importedRow}>
                <SiteTile site={record.site} size="lg" />
                <div className={css.importedInfo}>
                  <span className={css.importedDomain} title={record.site}>
                    {record.site}
                  </span>
                  <span className={css.importedMeta} title={meta}>
                    {meta}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className={css.removeBtn}
                  disabled={removingSite !== null}
                  onClick={() => {
                    onRemove(record.site);
                  }}
                >
                  {t("cookieImport.imported.remove")}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
