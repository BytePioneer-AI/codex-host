/** Desktop-native modal for importing browser cookies by site and managing imported sites. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
  Modal,
  SearchField,
  SegmentedTabs,
  SelectField,
  Skeleton,
  Tag,
  observeComposition,
  relativeTime,
  type SelectFieldOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SidebarBrowserKey } from "../locales.ts";
import type {
  SidebarBrowserCookieImportBridge,
  SidebarBrowserImportRunResult,
  SidebarBrowserImportSitesResult,
  SidebarBrowserImportSourcesResult,
  SidebarBrowserImportedSiteRecord,
  SidebarCookieBrowserId,
  SidebarCookieBrowserSource,
  SidebarCookieSiteSummary,
  SidebarCookieSourceUnavailableReason,
} from "../tauri/bridge.ts";
import {
  buildInitialSelection,
  extractSiteFromUrl,
  orderSitesForDisplay,
} from "./cookie-import-helpers.ts";
import css from "./CookieImportModal.module.css";

type ModalTab = "import" | "imported";
type Translator = PropsLocale<"sidebarBrowser">["t"];

export interface CookieImportModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly bridge: SidebarBrowserCookieImportBridge;
  readonly currentUrl?: string | undefined;
  readonly onImported?: ((importedSites: readonly string[]) => void) | undefined;
  readonly t: Translator;
}

const ICON_STROKE = 1.7;

function formatRelative(epochMs: number, now: number, t: Translator): string {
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

function unavailableTagKey(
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

function defaultProfileFor(source: SidebarCookieBrowserSource | undefined): string {
  if (source === undefined || source.profiles.length === 0) return "";
  return (source.profiles.find((profile) => profile.isDefault) ?? source.profiles[0])?.id ?? "";
}

function defaultSourceFor(
  sources: readonly SidebarCookieBrowserSource[],
): SidebarCookieBrowserSource | undefined {
  return (
    sources.find((source) => source.available && source.profiles.length > 0) ??
    sources.find((source) => source.available) ??
    sources[0]
  );
}

interface SiteRowProps {
  readonly item: SidebarCookieSiteSummary;
  readonly checked: boolean;
  readonly isCurrent: boolean;
  readonly disabled: boolean;
  readonly now: number;
  readonly onToggle: (site: string, next: boolean) => void;
  readonly t: Translator;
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
        {item.lastUsedAt > 0 && <span>· {formatRelative(item.lastUsedAt, now, t)}</span>}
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

export function CookieImportModal({
  open,
  onClose,
  bridge,
  currentUrl,
  onImported,
  t,
}: CookieImportModalProps): ReactNode {
  const baseId = useId();
  const [activeTab, setActiveTab] = useState<ModalTab>("import");
  const [sourcesResult, setSourcesResult] = useState<SidebarBrowserImportSourcesResult | null>(
    null,
  );
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [sourcesError, setSourcesError] = useState(false);

  const [selectedBrowserId, setSelectedBrowserId] = useState<SidebarCookieBrowserId | "">("");
  const [selectedProfileId, setSelectedProfileId] = useState("");

  const [sitesResult, setSitesResult] = useState<SidebarBrowserImportSitesResult | null>(null);
  const [sitesLoading, setSitesLoading] = useState(false);
  const [sitesError, setSitesError] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedSites, setSelectedSites] = useState<ReadonlySet<string>>(() => new Set());
  const [sensitiveOpen, setSensitiveOpen] = useState(false);
  const [olderOpen, setOlderOpen] = useState(false);

  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<SidebarBrowserImportRunResult | null>(null);

  const [importedRecords, setImportedRecords] = useState<
    readonly SidebarBrowserImportedSiteRecord[]
  >([]);
  const [importedLoading, setImportedLoading] = useState(false);
  const [importedError, setImportedError] = useState(false);
  const [removingSite, setRemovingSite] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState(false);

  const [now, setNow] = useState(() => Date.now());

  const sessionTokenRef = useRef(0);
  const sitesRequestRef = useRef(0);
  const importingRef = useRef(false);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useEffect(() => {
    importingRef.current = importing;
  }, [importing]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const observer = observeComposition(document);
    compositionRef.current = observer;
    return () => {
      observer.dispose();
      compositionRef.current = null;
    };
  }, [open]);

  // Cancel any in-flight native import if the modal unmounts unexpectedly.
  useEffect(() => {
    return () => {
      if (importingRef.current) {
        importingRef.current = false;
        void bridge.cancel().catch(() => {});
      }
    };
  }, [bridge]);

  const loadImported = useCallback(
    async (token: number) => {
      setImportedLoading(true);
      setImportedError(false);
      try {
        const list = await bridge.listImported();
        if (sessionTokenRef.current !== token) return;
        setImportedRecords(list);
      } catch {
        if (sessionTokenRef.current !== token) return;
        setImportedError(true);
      } finally {
        if (sessionTokenRef.current === token) setImportedLoading(false);
      }
    },
    [bridge],
  );

  const loadSources = useCallback(
    async (token: number) => {
      setSourcesLoading(true);
      setSourcesError(false);
      try {
        const result = await bridge.listSources();
        if (sessionTokenRef.current !== token) return;
        setSourcesResult(result);
        const initial = defaultSourceFor(result.sources);
        setSelectedBrowserId(initial?.browserId ?? "");
        setSelectedProfileId(defaultProfileFor(initial));
      } catch {
        if (sessionTokenRef.current !== token) return;
        setSourcesError(true);
      } finally {
        if (sessionTokenRef.current === token) setSourcesLoading(false);
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (!open) {
      sessionTokenRef.current += 1;
      return;
    }
    const token = sessionTokenRef.current + 1;
    sessionTokenRef.current = token;
    setNow(Date.now());
    setActiveTab("import");
    setQuery("");
    setImportResult(null);
    setRemoveError(false);
    setSensitiveOpen(false);
    setOlderOpen(false);
    void loadSources(token);
    void loadImported(token);
  }, [open, loadSources, loadImported]);

  const selectedSource = useMemo(
    () => sourcesResult?.sources.find((source) => source.browserId === selectedBrowserId),
    [sourcesResult, selectedBrowserId],
  );

  const loadSites = useCallback(
    async (browserId: SidebarCookieBrowserId, profileId: string, preserveSelection: boolean) => {
      const reqId = sitesRequestRef.current + 1;
      sitesRequestRef.current = reqId;
      const sessionToken = sessionTokenRef.current;
      setSitesLoading(true);
      setSitesError(false);
      try {
        const result = await bridge.listSites(browserId, profileId);
        if (sitesRequestRef.current !== reqId || sessionTokenRef.current !== sessionToken) return;
        setSitesResult(result);
        setNow(Date.now());
        if (preserveSelection) {
          const availableNames = new Set(result.sites.map((item) => item.site));
          setSelectedSites((prev) => {
            const next = new Set<string>();
            for (const site of prev) {
              if (availableNames.has(site)) next.add(site);
            }
            return next;
          });
        } else {
          const matchedCurrent = extractSiteFromUrl(
            currentUrl,
            result.sites.map((item) => item.site),
          );
          setSelectedSites(buildInitialSelection(result.sites, matchedCurrent));
        }
      } catch {
        if (sitesRequestRef.current !== reqId || sessionTokenRef.current !== sessionToken) return;
        setSitesResult(null);
        setSitesError(true);
      } finally {
        if (sitesRequestRef.current === reqId && sessionTokenRef.current === sessionToken) {
          setSitesLoading(false);
        }
      }
    },
    [bridge, currentUrl],
  );

  useEffect(() => {
    if (!open) return;
    if (selectedSource === undefined || !selectedSource.available || selectedProfileId === "") {
      sitesRequestRef.current += 1;
      setSitesResult(null);
      setSitesLoading(false);
      setSitesError(false);
      setSelectedSites(new Set());
      return;
    }
    void loadSites(selectedSource.browserId, selectedProfileId, false);
  }, [open, selectedSource, selectedProfileId, loadSites]);

  const currentSite = useMemo(
    () =>
      sitesResult === null
        ? undefined
        : extractSiteFromUrl(
            currentUrl,
            sitesResult.sites.map((item) => item.site),
          ),
    [currentUrl, sitesResult],
  );

  const orderedGroups = useMemo(
    () => orderSitesForDisplay(sitesResult?.sites ?? [], currentSite, query),
    [sitesResult, currentSite, query],
  );

  const handleClose = useCallback(() => {
    if (importingRef.current) {
      importingRef.current = false;
      setImporting(false);
      void bridge.cancel().catch(() => {});
    }
    onClose();
  }, [bridge, onClose]);

  const handleCancelImport = useCallback(() => {
    if (!importingRef.current) {
      handleClose();
      return;
    }
    void bridge.cancel().catch(() => {});
  }, [bridge, handleClose]);

  const handleBrowserChange = useCallback(
    (nextBrowserId: SidebarCookieBrowserId) => {
      setSelectedBrowserId(nextBrowserId);
      const nextSource = sourcesResult?.sources.find((item) => item.browserId === nextBrowserId);
      setSelectedProfileId(defaultProfileFor(nextSource));
      setQuery("");
      setImportResult(null);
    },
    [sourcesResult],
  );

  const handleProfileChange = useCallback((nextProfileId: string) => {
    setSelectedProfileId(nextProfileId);
    setQuery("");
    setImportResult(null);
  }, []);

  const handleToggleSite = useCallback((site: string, checked: boolean) => {
    setSelectedSites((prev) => {
      const next = new Set(prev);
      if (checked) next.add(site);
      else next.delete(site);
      return next;
    });
  }, []);

  const handleSelectCommon = useCallback(() => {
    if (sitesResult === null) return;
    setSelectedSites(buildInitialSelection(sitesResult.sites, currentSite));
  }, [sitesResult, currentSite]);

  const handleClearSelection = useCallback(() => {
    setSelectedSites(new Set());
  }, []);

  const handleRunImport = useCallback(async () => {
    if (
      selectedSource === undefined ||
      !selectedSource.available ||
      selectedProfileId === "" ||
      selectedSites.size === 0 ||
      importingRef.current
    ) {
      return;
    }
    const token = sessionTokenRef.current;
    importingRef.current = true;
    setImporting(true);
    setImportResult(null);
    try {
      const result = await bridge.importSites(selectedSource.browserId, selectedProfileId, [
        ...selectedSites,
      ]);
      if (sessionTokenRef.current !== token) return;
      setImportResult(result);
      if (result.status === "imported" && result.importedSites.length > 0) {
        onImported?.(result.importedSites);
        void loadImported(token);
        void loadSites(selectedSource.browserId, selectedProfileId, true);
      }
    } catch (error) {
      if (sessionTokenRef.current !== token) return;
      const detail = error instanceof Error ? error.message.trim() : "";
      setImportResult({
        status: "failed",
        importedSites: [],
        importedCookieCount: 0,
        skippedCookieCount: 0,
        failedSites: [...selectedSites],
        ...(detail === "" ? {} : { message: detail }),
      });
    } finally {
      if (sessionTokenRef.current === token) {
        importingRef.current = false;
        setImporting(false);
      }
    }
  }, [
    bridge,
    loadImported,
    loadSites,
    onImported,
    selectedProfileId,
    selectedSites,
    selectedSource,
  ]);

  const handleRemoveImported = useCallback(
    async (site: string) => {
      const token = sessionTokenRef.current;
      setRemovingSite(site);
      setRemoveError(false);
      try {
        const nextList = await bridge.removeImportedSite(site);
        if (sessionTokenRef.current !== token) return;
        setImportedRecords(nextList);
        setSitesResult((prev) =>
          prev === null
            ? null
            : {
                ...prev,
                sites: prev.sites.map((item) =>
                  item.site === site ? { ...item, alreadyImported: false } : item,
                ),
              },
        );
      } catch {
        if (sessionTokenRef.current !== token) return;
        setRemoveError(true);
      } finally {
        if (sessionTokenRef.current === token) {
          setRemovingSite((current) => (current === site ? null : current));
        }
      }
    },
    [bridge],
  );

  const handleSearchKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (compositionRef.current?.guards(event.nativeEvent) === true) {
      event.stopPropagation();
    }
  }, []);

  const browserOptions = useMemo<readonly SelectFieldOption<SidebarCookieBrowserId>[]>(
    () =>
      (sourcesResult?.sources ?? []).map((source) => ({
        value: source.browserId,
        label: source.label,
        ...(source.available
          ? {}
          : { description: t(unavailableTagKey(source.unavailableReason)) }),
      })),
    [sourcesResult, t],
  );

  const profileOptions = useMemo<readonly SelectFieldOption<string>[]>(
    () =>
      (selectedSource?.profiles ?? []).map((profile) => ({
        value: profile.id,
        label: profile.name,
      })),
    [selectedSource],
  );

  const hasQuery = query.trim() !== "";
  const showSensitiveBody = hasQuery || sensitiveOpen;
  const showOlderBody = hasQuery || olderOpen;
  const canImport =
    !importing &&
    !sourcesLoading &&
    !sitesLoading &&
    selectedSource?.available === true &&
    selectedProfileId !== "" &&
    selectedSites.size > 0;

  const importTabId = `${baseId}-tab-import`;
  const importPanelId = `${baseId}-panel-import`;
  const importedTabId = `${baseId}-tab-imported`;
  const importedPanelId = `${baseId}-panel-imported`;

  const renderStatusBanner = (): ReactNode => {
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
              {selectedSource?.requiresKeychain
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
            <Info
              size={14}
              strokeWidth={ICON_STROKE}
              className={css.bannerIcon}
              aria-hidden="true"
            />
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
  };

  const footer =
    activeTab === "import" ? (
      <div className={css.footerActions}>
        <Button variant="outline" size="sm" onClick={handleCancelImport}>
          {importing ? t("cookieImport.footer.cancelImport") : t("cookieImport.close")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={!canImport}
          onClick={() => {
            void handleRunImport();
          }}
        >
          {t("cookieImport.footer.import", { count: String(selectedSites.size) })}
        </Button>
      </div>
    ) : (
      <div className={css.footerActions}>
        <Button variant="outline" size="sm" onClick={handleClose}>
          {t("cookieImport.close")}
        </Button>
      </div>
    );

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={t("cookieImport.title")}
      closeLabel={t("cookieImport.close")}
      className={css.modal}
      footer={footer}
    >
      <div className={css.stack}>
        <SegmentedTabs
          className={css.tabs}
          label={t("cookieImport.tabs.label")}
          value={activeTab}
          onChange={setActiveTab}
          items={[
            {
              value: "import",
              label: t("cookieImport.tabs.import"),
              id: importTabId,
              panelId: importPanelId,
            },
            {
              value: "imported",
              label:
                importedRecords.length > 0
                  ? t("cookieImport.tabs.importedCount", {
                      count: String(importedRecords.length),
                    })
                  : t("cookieImport.tabs.imported"),
              id: importedTabId,
              panelId: importedPanelId,
            },
          ]}
        />

        {activeTab === "import" ? (
          <div
            id={importPanelId}
            role="tabpanel"
            aria-labelledby={importTabId}
            className={css.tabPanel}
          >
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
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    void loadSources(sessionTokenRef.current);
                  }}
                >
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
                      onChange={handleBrowserChange}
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
                      onChange={handleProfileChange}
                      placeholder={t("cookieImport.profile.placeholder")}
                      ariaLabel={t("cookieImport.profile.label")}
                      disabled={
                        importing ||
                        selectedSource?.available !== true ||
                        profileOptions.length === 0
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
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        if (selectedSource !== undefined && selectedProfileId !== "") {
                          void loadSites(selectedSource.browserId, selectedProfileId, false);
                        }
                      }}
                    >
                      {t("cookieImport.retry")}
                    </Button>
                  </div>
                ) : (sitesResult?.sites.length ?? 0) === 0 ? (
                  <div className={css.emptyState}>{t("cookieImport.empty.sites")}</div>
                ) : (
                  <>
                    <div className={css.searchWrap} onKeyDown={handleSearchKeyDown}>
                      <SearchField
                        placeholder={t("cookieImport.search.placeholder")}
                        aria-label={t("cookieImport.search.placeholder")}
                        value={query}
                        onChange={setQuery}
                        clearLabel={t("cookieImport.search.clear")}
                        onClear={() => {
                          setQuery("");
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
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={importing}
                          onClick={handleSelectCommon}
                        >
                          {t("cookieImport.selection.common")}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={importing || selectedSites.size === 0}
                          onClick={handleClearSelection}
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
                              onToggle={handleToggleSite}
                              t={t}
                            />
                          </div>
                        )}

                        {orderedGroups.recent.length > 0 && (
                          <div className={css.group}>
                            <div className={css.groupHeader}>
                              <span className={css.groupTitleText}>
                                {t("cookieImport.group.recent")}
                              </span>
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
                                onToggle={handleToggleSite}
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
                              onClick={() => {
                                setSensitiveOpen((value) => !value);
                              }}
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
                              <span className={css.groupCount}>
                                {orderedGroups.sensitive.length}
                              </span>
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
                                  onToggle={handleToggleSite}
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
                              onClick={() => {
                                setOlderOpen((value) => !value);
                              }}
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
                                  onToggle={handleToggleSite}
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

                {renderStatusBanner()}
              </>
            )}
          </div>
        ) : (
          <div
            id={importedPanelId}
            role="tabpanel"
            aria-labelledby={importedTabId}
            className={css.tabPanel}
          >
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

            {importedLoading && importedRecords.length === 0 ? (
              <SkeletonRows count={3} />
            ) : importedError ? (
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
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    void loadImported(sessionTokenRef.current);
                  }}
                >
                  {t("cookieImport.retry")}
                </Button>
              </div>
            ) : importedRecords.length === 0 ? (
              <div className={css.emptyState}>{t("cookieImport.empty.imported")}</div>
            ) : (
              <div className={css.importedList}>
                {importedRecords.map((record) => {
                  const meta = [
                    record.browserLabel,
                    record.profileName,
                    t("cookieImport.site.cookies", { count: String(record.cookieCount) }),
                    formatRelative(record.importedAt, now, t),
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
                          void handleRemoveImported(record.site);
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
        )}
      </div>
    </Modal>
  );
}
