/** Presentational panels for the sidebar browser cookie import & management modal. */
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Info,
  Loader2,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import {
  Button,
  Checkbox,
  SearchField,
  SelectField,
  Skeleton,
  Tag,
  relativeTime,
  type SelectFieldOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SidebarBrowserKey } from "../locales.ts";
import type {
  SidebarBrowserImportRunResult,
  SidebarBrowserImportSitesResult,
  SidebarBrowserImportSourcesResult,
  SidebarBrowserImportedSiteRecord,
  SidebarCookieBrowserId,
  SidebarCookieBrowserSource,
  SidebarCookieSiteSummary,
  SidebarCookieSourceUnavailableReason,
} from "../tauri/bridge.ts";
import type { OrderedCookieSiteGroups } from "./cookie-import-helpers.ts";
import css from "./CookieImportModal.module.css";

export type CookieImportTranslator = PropsLocale<"sidebarBrowser">["t"];

const ICON_STROKE = 1.7;

export function formatCookieImportRelative(
  epochMs: number,
  now: number,
  t: CookieImportTranslator,
): string {
  const bucket = relativeTime(epochMs, now);
  if (bucket.unit === "now") return t("cookieImport.time.now");
  const keyMap: Record<Exclude<typeof bucket.unit, "now">, SidebarBrowserKey> = {
    minutes: "cookieImport.time.minutes",
    hours: "cookieImport.time.hours",
    days: "cookieImport.time.days",
    months: "cookieImport.time.months",
    years: "cookieImport.time.years",
  };
  return t(keyMap[bucket.unit], { n: String(bucket.n) });
}

export function unavailableTagKey(
  reason: SidebarCookieSourceUnavailableReason | undefined,
): SidebarBrowserKey {
  switch (reason) {
    case "windows_locked":
      return "cookieImport.source.tag.windowsLocked";
    case "safari_fda":
      return "cookieImport.source.tag.safariFda";
    case "linux_keyring":
      return "cookieImport.source.tag.linuxKeyring";
    case "not_installed":
      return "cookieImport.source.tag.notInstalled";
    default:
      return "cookieImport.source.tag.unavailable";
  }
}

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

interface SiteRowProps {
  readonly item: SidebarCookieSiteSummary;
  readonly checked: boolean;
  readonly isCurrent: boolean;
  readonly disabled: boolean;
  readonly now: number;
  readonly onToggle: (site: string, next: boolean) => void;
  readonly t: CookieImportTranslator;
}

function SiteRow({
  item,
  checked,
  isCurrent,
  disabled,
  now,
  onToggle,
  t,
}: SiteRowProps): ReactNode {
  return (
    <div className={css.siteRow}>
      <Checkbox
        size="sm"
        truncate
        className={css.siteCheck}
        checked={checked}
        disabled={disabled}
        onChange={(next) => {
          onToggle(item.site, next);
        }}
        label={
          <span className={css.siteLabel}>
            <span className={css.siteDomain} title={item.site}>
              {item.site}
            </span>
            {isCurrent && <Tag tone="info">{t("cookieImport.badge.current")}</Tag>}
            {item.alreadyImported && <Tag tone="neutral">{t("cookieImport.badge.imported")}</Tag>}
          </span>
        }
      />
      <span className={css.siteMeta}>
        <span>{t("cookieImport.site.cookies", { count: String(item.cookieCount) })}</span>
        {item.lastUsedAt > 0 && (
          <span>· {formatCookieImportRelative(item.lastUsedAt, now, t)}</span>
        )}
      </span>
    </div>
  );
}

function SkeletonRows({ count }: { readonly count: number }): ReactNode {
  return (
    <div className={css.skeletonList} aria-busy="true">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className={css.skeletonRow}>
          <Skeleton width="52%" height={16} radius="var(--dsw-radius-xs)" />
          <Skeleton width={88} height={14} radius="var(--dsw-radius-xs)" />
        </div>
      ))}
    </div>
  );
}

interface ImportStatusBannerProps {
  readonly importing: boolean;
  readonly requiresKeychain: boolean;
  readonly importResult: SidebarBrowserImportRunResult | null;
  readonly t: CookieImportTranslator;
}

function ImportStatusBanner({
  importing,
  requiresKeychain,
  importResult,
  t,
}: ImportStatusBannerProps): ReactNode {
  if (importing) {
    return (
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

export interface CookieImportPickerPanelProps {
  readonly panelId: string;
  readonly tabId: string;
  readonly sourcesResult: SidebarBrowserImportSourcesResult | null;
  readonly sourcesLoading: boolean;
  readonly sourcesError: boolean;
  readonly onRetrySources: () => void;
  readonly selectedBrowserId: SidebarCookieBrowserId | "";
  readonly selectedSource: SidebarCookieBrowserSource | undefined;
  readonly browserOptions: readonly SelectFieldOption<SidebarCookieBrowserId>[];
  readonly onBrowserChange: (next: SidebarCookieBrowserId) => void;
  readonly selectedProfileId: string;
  readonly profileOptions: readonly SelectFieldOption<string>[];
  readonly onProfileChange: (next: string) => void;
  readonly sitesResult: SidebarBrowserImportSitesResult | null;
  readonly sitesLoading: boolean;
  readonly sitesError: boolean;
  readonly onRetrySites: () => void;
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly onSearchKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly selectedSites: ReadonlySet<string>;
  readonly onToggleSite: (site: string, checked: boolean) => void;
  readonly onSelectCommon: () => void;
  readonly onClearSelection: () => void;
  readonly orderedGroups: OrderedCookieSiteGroups;
  readonly showSensitiveBody: boolean;
  readonly onToggleSensitive: () => void;
  readonly showOlderBody: boolean;
  readonly onToggleOlder: () => void;
  readonly importing: boolean;
  readonly importResult: SidebarBrowserImportRunResult | null;
  readonly now: number;
  readonly t: CookieImportTranslator;
}

export function CookieImportPickerPanel({
  panelId,
  tabId,
  sourcesResult,
  sourcesLoading,
  sourcesError,
  onRetrySources,
  selectedBrowserId,
  selectedSource,
  browserOptions,
  onBrowserChange,
  selectedProfileId,
  profileOptions,
  onProfileChange,
  sitesResult,
  sitesLoading,
  sitesError,
  onRetrySites,
  query,
  onQueryChange,
  onSearchKeyDown,
  selectedSites,
  onToggleSite,
  onSelectCommon,
  onClearSelection,
  orderedGroups,
  showSensitiveBody,
  onToggleSensitive,
  showOlderBody,
  onToggleOlder,
  importing,
  importResult,
  now,
  t,
}: CookieImportPickerPanelProps): ReactNode {
  return (
    <div id={panelId} role="tabpanel" aria-labelledby={tabId} className={css.tabPanel}>
      {sourcesLoading && sourcesResult === null ? (
        <SkeletonRows count={4} />
      ) : sourcesError ? (
        <div className={`${css.banner} ${css.bannerError}`} role="alert">
          <div className={css.bannerBody}>
            <AlertCircle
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
      ) : (sourcesResult?.sources.length ?? 0) === 0 ? (
        <div className={css.emptyState}>{t("cookieImport.empty.sources")}</div>
      ) : (
        <>
          <div className={css.selectors}>
            <div className={css.field}>
              <span className={css.fieldLabel}>{t("cookieImport.browser.label")}</span>
              <SelectField
                size="sm"
                value={selectedBrowserId as SidebarCookieBrowserId}
                options={browserOptions}
                onChange={onBrowserChange}
                placeholder={t("cookieImport.browser.placeholder")}
                ariaLabel={t("cookieImport.browser.label")}
                disabled={importing}
              />
            </div>
            <div className={css.field}>
              <span className={css.fieldLabel}>{t("cookieImport.profile.label")}</span>
              <SelectField
                size="sm"
                value={selectedProfileId}
                options={profileOptions}
                onChange={onProfileChange}
                placeholder={t("cookieImport.profile.placeholder")}
                ariaLabel={t("cookieImport.profile.label")}
                disabled={
                  importing || selectedSource?.available !== true || profileOptions.length === 0
                }
              />
            </div>
          </div>

          {selectedSource !== undefined && !selectedSource.available ? (
            <div className={`${css.banner} ${css.bannerWarning}`} role="status">
              <div className={css.bannerBody}>
                <ShieldAlert
                  size={14}
                  strokeWidth={ICON_STROKE}
                  className={css.bannerIcon}
                  aria-hidden="true"
                />
                <p className={css.bannerText}>
                  {t(unavailableMessageKey(selectedSource.unavailableReason))}
                </p>
              </div>
            </div>
          ) : profileOptions.length === 0 ? (
            <div className={css.emptyState}>{t("cookieImport.empty.profiles")}</div>
          ) : sitesLoading ? (
            <SkeletonRows count={5} />
          ) : sitesError ? (
            <div className={`${css.banner} ${css.bannerError}`} role="alert">
              <div className={css.bannerBody}>
                <AlertCircle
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
          ) : (sitesResult?.sites.length ?? 0) === 0 ? (
            <div className={css.emptyState}>{t("cookieImport.empty.sites")}</div>
          ) : (
            <>
              <div className={css.searchWrap} onKeyDown={onSearchKeyDown}>
                <SearchField
                  placeholder={t("cookieImport.search.placeholder")}
                  aria-label={t("cookieImport.search.placeholder")}
                  value={query}
                  onChange={onQueryChange}
                  clearLabel={t("cookieImport.search.clear")}
                  onClear={() => {
                    onQueryChange("");
                  }}
                />
              </div>

              <div className={css.selectionBar}>
                <span className={css.selectionCount}>
                  {t("cookieImport.selection.count", {
                    count: String(selectedSites.size),
                  })}
                </span>
                <div className={css.selectionActions}>
                  <Button variant="ghost" size="sm" disabled={importing} onClick={onSelectCommon}>
                    {t("cookieImport.selection.common")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={importing || selectedSites.size === 0}
                    onClick={onClearSelection}
                  >
                    {t("cookieImport.selection.clear")}
                  </Button>
                </div>
              </div>

              {orderedGroups.totalMatching === 0 ? (
                <div className={css.emptyState}>{t("cookieImport.empty.search")}</div>
              ) : (
                <div className={css.listViewport}>
                  {orderedGroups.pinnedCurrent !== undefined && (
                    <div className={css.group}>
                      <div className={css.groupHeader}>
                        <span className={css.groupTitleText}>
                          {t("cookieImport.group.current")}
                        </span>
                      </div>
                      <SiteRow
                        item={orderedGroups.pinnedCurrent}
                        checked={selectedSites.has(orderedGroups.pinnedCurrent.site)}
                        isCurrent
                        disabled={importing}
                        now={now}
                        onToggle={onToggleSite}
                        t={t}
                      />
                    </div>
                  )}

                  {orderedGroups.recent.length > 0 && (
                    <div className={css.group}>
                      <div className={css.groupHeader}>
                        <span className={css.groupTitleText}>{t("cookieImport.group.recent")}</span>
                        <span className={css.groupCount}>{orderedGroups.recent.length}</span>
                      </div>
                      {orderedGroups.recent.map((item) => (
                        <SiteRow
                          key={item.site}
                          item={item}
                          checked={selectedSites.has(item.site)}
                          isCurrent={false}
                          disabled={importing}
                          now={now}
                          onToggle={onToggleSite}
                          t={t}
                        />
                      ))}
                    </div>
                  )}

                  {orderedGroups.sensitive.length > 0 && (
                    <div className={css.group}>
                      <button
                        type="button"
                        className={`${css.groupHeader} ${css.groupToggle}`}
                        aria-expanded={showSensitiveBody}
                        onClick={onToggleSensitive}
                      >
                        <span className={css.groupTitleWrap}>
                          <ChevronDown
                            size={13}
                            strokeWidth={ICON_STROKE}
                            className={`${css.chevron} ${showSensitiveBody ? css.chevronOpen : ""}`}
                            aria-hidden="true"
                          />
                          <span className={css.groupTitleText}>
                            {t("cookieImport.group.sensitive")}
                          </span>
                        </span>
                        <span className={css.groupCount}>{orderedGroups.sensitive.length}</span>
                      </button>
                      {showSensitiveBody &&
                        orderedGroups.sensitive.map((item) => (
                          <SiteRow
                            key={item.site}
                            item={item}
                            checked={selectedSites.has(item.site)}
                            isCurrent={false}
                            disabled={importing}
                            now={now}
                            onToggle={onToggleSite}
                            t={t}
                          />
                        ))}
                    </div>
                  )}

                  {orderedGroups.older.length > 0 && (
                    <div className={css.group}>
                      <button
                        type="button"
                        className={`${css.groupHeader} ${css.groupToggle}`}
                        aria-expanded={showOlderBody}
                        onClick={onToggleOlder}
                      >
                        <span className={css.groupTitleWrap}>
                          <ChevronDown
                            size={13}
                            strokeWidth={ICON_STROKE}
                            className={`${css.chevron} ${showOlderBody ? css.chevronOpen : ""}`}
                            aria-hidden="true"
                          />
                          <span className={css.groupTitleText}>
                            {t("cookieImport.group.older")}
                          </span>
                        </span>
                        <span className={css.groupCount}>{orderedGroups.older.length}</span>
                      </button>
                      {showOlderBody &&
                        orderedGroups.older.map((item) => (
                          <SiteRow
                            key={item.site}
                            item={item}
                            checked={selectedSites.has(item.site)}
                            isCurrent={false}
                            disabled={importing}
                            now={now}
                            onToggle={onToggleSite}
                            t={t}
                          />
                        ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {((selectedSource?.available === true && selectedSource.requiresKeychain) ||
            (sitesResult?.skippedGoogleCount ?? 0) > 0) && (
            <div className={css.notices}>
              {selectedSource?.available === true && selectedSource.requiresKeychain && (
                <div className={css.noticeRow}>
                  <Info
                    size={13}
                    strokeWidth={ICON_STROKE}
                    className={css.noticeIcon}
                    aria-hidden="true"
                  />
                  <p className={css.noticeText}>{t("cookieImport.notice.keychain")}</p>
                </div>
              )}
              {(sitesResult?.skippedGoogleCount ?? 0) > 0 && (
                <div className={css.noticeRow}>
                  <Info
                    size={13}
                    strokeWidth={ICON_STROKE}
                    className={css.noticeIcon}
                    aria-hidden="true"
                  />
                  <p className={css.noticeText}>{t("cookieImport.notice.googleSkipped")}</p>
                </div>
              )}
            </div>
          )}

          <ImportStatusBanner
            importing={importing}
            requiresKeychain={selectedSource?.requiresKeychain === true}
            importResult={importResult}
            t={t}
          />
        </>
      )}
    </div>
  );
}

export interface CookieImportedListPanelProps {
  readonly panelId: string;
  readonly tabId: string;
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

export function CookieImportedListPanel({
  panelId,
  tabId,
  records,
  loading,
  error,
  removeError,
  removingSite,
  onRetry,
  onRemove,
  now,
  t,
}: CookieImportedListPanelProps): ReactNode {
  return (
    <div id={panelId} role="tabpanel" aria-labelledby={tabId} className={css.tabPanel}>
      {removeError && (
        <div className={`${css.banner} ${css.bannerError}`} role="alert">
          <div className={css.bannerBody}>
            <AlertCircle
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
            <AlertCircle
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
        <div className={css.importedList}>
          {records.map((record) => {
            const meta = [
              record.browserLabel,
              record.profileName,
              t("cookieImport.site.cookies", { count: String(record.cookieCount) }),
              formatCookieImportRelative(record.importedAt, now, t),
            ]
              .filter((part) => part !== "")
              .join(" · ");
            return (
              <div key={record.site} className={css.importedRow}>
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
                  icon={<Trash2 size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />}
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
