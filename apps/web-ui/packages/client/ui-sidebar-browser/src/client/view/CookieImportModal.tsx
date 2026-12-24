/** Desktop-native modal for importing browser cookies by site and managing imported sites. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  Button,
  Modal,
  SegmentedTabs,
  observeComposition,
  type SelectFieldOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  SidebarBrowserCookieImportBridge,
  SidebarBrowserImportRunResult,
  SidebarBrowserImportSitesResult,
  SidebarBrowserImportSourcesResult,
  SidebarBrowserImportedSiteRecord,
  SidebarCookieBrowserId,
  SidebarCookieBrowserSource,
} from "../tauri/bridge.ts";
import {
  buildInitialSelection,
  extractSiteFromUrl,
  orderSitesForDisplay,
} from "./cookie-import-helpers.ts";
import {
  CookieImportPickerPanel,
  CookieImportedListPanel,
  unavailableTagKey,
  type CookieImportTranslator,
} from "./CookieImportPanels.tsx";
import css from "./CookieImportModal.module.css";

type ModalTab = "import" | "imported";

export interface CookieImportModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly bridge: SidebarBrowserCookieImportBridge;
  readonly currentUrl?: string | undefined;
  readonly onImported?: ((importedSites: readonly string[]) => void) | undefined;
  readonly t: CookieImportTranslator;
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
      if (importingRef.current) {
        importingRef.current = false;
        setImporting(false);
        void bridge.cancel().catch(() => {});
      }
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
  }, [open, bridge, loadSources, loadImported]);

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
          <CookieImportPickerPanel
            panelId={importPanelId}
            tabId={importTabId}
            sourcesResult={sourcesResult}
            sourcesLoading={sourcesLoading}
            sourcesError={sourcesError}
            onRetrySources={() => {
              void loadSources(sessionTokenRef.current);
            }}
            selectedBrowserId={selectedBrowserId}
            selectedSource={selectedSource}
            browserOptions={browserOptions}
            onBrowserChange={handleBrowserChange}
            selectedProfileId={selectedProfileId}
            profileOptions={profileOptions}
            onProfileChange={handleProfileChange}
            sitesResult={sitesResult}
            sitesLoading={sitesLoading}
            sitesError={sitesError}
            onRetrySites={() => {
              if (selectedSource !== undefined && selectedProfileId !== "") {
                void loadSites(selectedSource.browserId, selectedProfileId, false);
              }
            }}
            query={query}
            onQueryChange={setQuery}
            onSearchKeyDown={handleSearchKeyDown}
            selectedSites={selectedSites}
            onToggleSite={handleToggleSite}
            onSelectCommon={handleSelectCommon}
            onClearSelection={handleClearSelection}
            orderedGroups={orderedGroups}
            showSensitiveBody={hasQuery || sensitiveOpen}
            onToggleSensitive={() => {
              setSensitiveOpen((value) => !value);
            }}
            showOlderBody={hasQuery || olderOpen}
            onToggleOlder={() => {
              setOlderOpen((value) => !value);
            }}
            importing={importing}
            importResult={importResult}
            now={now}
            t={t}
          />
        ) : (
          <CookieImportedListPanel
            panelId={importedPanelId}
            tabId={importedTabId}
            records={importedRecords}
            loading={importedLoading}
            error={importedError}
            removeError={removeError}
            removingSite={removingSite}
            onRetry={() => {
              void loadImported(sessionTokenRef.current);
            }}
            onRemove={(site) => {
              void handleRemoveImported(site);
            }}
            now={now}
            t={t}
          />
        )}
      </div>
    </Modal>
  );
}
