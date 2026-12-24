/** Three-step wizard modal for importing browser sign-ins and managing imported sites. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  IconCloseOutlineRegular,
  Modal,
  observeComposition,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  SidebarBrowserCookieImportBridge,
  SidebarBrowserCookieOffer,
  SidebarBrowserImportRunResult,
  SidebarBrowserImportSitesResult,
  SidebarBrowserImportSourcesResult,
  SidebarBrowserImportedSiteRecord,
  SidebarCookieBrowserId,
} from "../tauri/bridge.ts";
import {
  buildInitialSelection,
  extractSiteFromUrl,
  orderSitesForDisplay,
  pickDefaultProfile,
  pickPreferredBrowserSource,
  shortBrowserLabel,
} from "./cookie-import-helpers.ts";
import { BrowserSelectStep, ImportedSitesView, SiteSelectStep } from "./CookieImportPanels.tsx";
import {
  WizardStepIndicator,
  type CookieImportTranslator,
  type WizardStep,
} from "./CookieImportParts.tsx";
import {
  CookieImportFooter,
  ImportProgressStep,
  SingleOfferStep,
} from "./CookieImportQuickPanel.tsx";
import css from "./CookieImportModal.module.css";

type ModalView = "single" | "wizard" | "imported";

export interface CookieImportModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly bridge: SidebarBrowserCookieImportBridge;
  readonly currentUrl?: string | undefined;
  readonly initialOffer?: SidebarBrowserCookieOffer | null | undefined;
  readonly initialView?: "wizard" | "imported" | undefined;
  readonly onImported?: ((importedSites: readonly string[]) => void) | undefined;
  readonly onChanged?: (() => void) | undefined;
  readonly t: CookieImportTranslator;
}

export function CookieImportModal({
  open,
  onClose,
  bridge,
  currentUrl,
  initialOffer = null,
  initialView = "wizard",
  onImported,
  onChanged,
  t,
}: CookieImportModalProps): ReactNode {
  const [view, setView] = useState<ModalView>(() =>
    initialOffer !== null ? "single" : initialView,
  );
  const [step, setStep] = useState<WizardStep>(1);

  const [sourcesResult, setSourcesResult] = useState<SidebarBrowserImportSourcesResult | null>(
    null,
  );
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [sourcesError, setSourcesError] = useState(false);

  const [selectedBrowserId, setSelectedBrowserId] = useState<SidebarCookieBrowserId | "">("");
  const [profileByBrowser, setProfileByBrowser] = useState<
    Partial<Record<SidebarCookieBrowserId, string>>
  >({});

  const [sitesResult, setSitesResult] = useState<SidebarBrowserImportSitesResult | null>(null);
  const [sitesLoading, setSitesLoading] = useState(false);
  const [sitesError, setSitesError] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedSites, setSelectedSites] = useState<ReadonlySet<string>>(() => new Set());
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
  const cancelToStep2Ref = useRef(false);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const onImportedRef = useRef(onImported);
  const onChangedRef = useRef(onChanged);
  onImportedRef.current = onImported;
  onChangedRef.current = onChanged;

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
    async (
      token: number,
      preferred?: { readonly browserId: SidebarCookieBrowserId; readonly profileId: string },
    ) => {
      setSourcesLoading(true);
      setSourcesError(false);
      try {
        const result = await bridge.listSources();
        if (sessionTokenRef.current !== token) return;
        setSourcesResult(result);
        const initialProfiles: Partial<Record<SidebarCookieBrowserId, string>> = {};
        for (const source of result.sources) {
          const prefProfile =
            preferred?.browserId === source.browserId ? preferred.profileId : undefined;
          const chosen = pickDefaultProfile(source, prefProfile);
          if (chosen !== undefined) initialProfiles[source.browserId] = chosen.id;
        }
        setProfileByBrowser(initialProfiles);

        const preferredSource =
          preferred === undefined
            ? undefined
            : result.sources.find(
                (source) =>
                  source.browserId === preferred.browserId &&
                  source.available &&
                  source.profiles.length > 0,
              );
        const bestSource = preferredSource ?? pickPreferredBrowserSource(result.sources);
        if (bestSource !== undefined && bestSource.available && bestSource.profiles.length > 0) {
          setSelectedBrowserId(bestSource.browserId);
        } else {
          setSelectedBrowserId("");
        }
      } catch {
        if (sessionTokenRef.current !== token) return;
        setSourcesError(true);
      } finally {
        if (sessionTokenRef.current === token) setSourcesLoading(false);
      }
    },
    [bridge],
  );

  const runSingleOfferImport = useCallback(
    async (offer: SidebarBrowserCookieOffer, token: number) => {
      if (importingRef.current) return;
      importingRef.current = true;
      setImporting(true);
      setImportResult(null);
      try {
        const result = await bridge.importSites(offer.browserId, offer.profileId, [offer.site]);
        if (sessionTokenRef.current !== token) return;
        setImportResult(result);
        if (result.status === "imported" && result.importedSites.length > 0) {
          onImportedRef.current?.(result.importedSites);
          onChangedRef.current?.();
        }
      } catch (error) {
        if (sessionTokenRef.current !== token) return;
        const detail = error instanceof Error ? error.message.trim() : "";
        setImportResult({
          status: "failed",
          importedSites: [],
          importedCookieCount: 0,
          skippedCookieCount: 0,
          failedSites: [offer.site],
          ...(detail === "" ? {} : { message: detail }),
        });
      } finally {
        if (sessionTokenRef.current === token) {
          importingRef.current = false;
          setImporting(false);
        }
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (!open) {
      sessionTokenRef.current += 1;
      cancelToStep2Ref.current = false;
      if (importingRef.current) {
        importingRef.current = false;
        setImporting(false);
        void bridge.cancel().catch(() => {});
      }
      return;
    }
    const token = sessionTokenRef.current + 1;
    sessionTokenRef.current = token;
    cancelToStep2Ref.current = false;
    setNow(Date.now());
    setStep(1);
    setQuery("");
    setImportResult(null);
    setRemoveError(false);
    setOlderOpen(false);
    setSitesResult(null);
    setSitesError(false);
    setSelectedSites(new Set());

    if (initialOffer !== null) {
      setView("single");
      void runSingleOfferImport(initialOffer, token);
    } else if (initialView === "imported") {
      setView("imported");
      void loadImported(token);
      void loadSources(token);
    } else {
      setView("wizard");
      void loadSources(token);
      void loadImported(token);
    }
  }, [open, initialOffer, initialView, bridge, loadSources, loadImported, runSingleOfferImport]);

  const selectedSource = useMemo(
    () => sourcesResult?.sources.find((source) => source.browserId === selectedBrowserId),
    [sourcesResult, selectedBrowserId],
  );

  const selectedProfileId = useMemo(() => {
    if (selectedSource === undefined || !selectedSource.available) return "";
    return pickDefaultProfile(selectedSource, profileByBrowser[selectedSource.browserId])?.id ?? "";
  }, [selectedSource, profileByBrowser]);

  const loadSites = useCallback(
    async (browserId: SidebarCookieBrowserId, profileId: string) => {
      const reqId = sitesRequestRef.current + 1;
      sitesRequestRef.current = reqId;
      const sessionToken = sessionTokenRef.current;
      setSitesLoading(true);
      setSitesError(false);
      setSitesResult(null);
      try {
        const result = await bridge.listSites(browserId, profileId);
        if (sitesRequestRef.current !== reqId || sessionTokenRef.current !== sessionToken) return;
        setSitesResult(result);
        setNow(Date.now());
        const matchedCurrent = extractSiteFromUrl(
          currentUrl,
          result.sites.map((item) => item.site),
        );
        setSelectedSites(buildInitialSelection(result.sites, matchedCurrent));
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

  const defaultRecentSelection = useMemo(
    () =>
      sitesResult === null
        ? new Set<string>()
        : buildInitialSelection(sitesResult.sites, currentSite),
    [sitesResult, currentSite],
  );

  const allRecentSelected = useMemo(() => {
    if (defaultRecentSelection.size === 0) return true;
    for (const site of defaultRecentSelection) {
      if (!selectedSites.has(site)) return false;
    }
    return true;
  }, [defaultRecentSelection, selectedSites]);

  const handleClose = useCallback(() => {
    if (importingRef.current) {
      importingRef.current = false;
      setImporting(false);
      void bridge.cancel().catch(() => {});
    }
    onClose();
  }, [bridge, onClose]);

  const handleSelectBrowser = useCallback((browserId: SidebarCookieBrowserId) => {
    setSelectedBrowserId(browserId);
  }, []);

  const handleSelectProfile = useCallback(
    (browserId: SidebarCookieBrowserId, profileId: string) => {
      setSelectedBrowserId(browserId);
      setProfileByBrowser((prev) => ({ ...prev, [browserId]: profileId }));
    },
    [],
  );

  const handleGoToStep2 = useCallback(() => {
    if (selectedSource === undefined || !selectedSource.available || selectedProfileId === "") {
      return;
    }
    setQuery("");
    setOlderOpen(false);
    setImportResult(null);
    setStep(2);
    void loadSites(selectedSource.browserId, selectedProfileId);
  }, [loadSites, selectedProfileId, selectedSource]);

  const handleBackToStep1 = useCallback(() => {
    if (importingRef.current) return;
    setStep(1);
    setImportResult(null);
  }, []);

  const handleBackToStep2 = useCallback(() => {
    if (importingRef.current) return;
    setStep(2);
    setImportResult(null);
  }, []);

  const handleRunBatchImport = useCallback(async () => {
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
    cancelToStep2Ref.current = false;
    importingRef.current = true;
    setStep(3);
    setImporting(true);
    setImportResult(null);
    try {
      const result = await bridge.importSites(selectedSource.browserId, selectedProfileId, [
        ...selectedSites,
      ]);
      if (sessionTokenRef.current !== token) return;
      if (cancelToStep2Ref.current && result.status === "cancelled") {
        cancelToStep2Ref.current = false;
        setStep(2);
        setImportResult(null);
        return;
      }
      setImportResult(result);
      if (result.status === "imported" && result.importedSites.length > 0) {
        onImportedRef.current?.(result.importedSites);
        onChangedRef.current?.();
        void loadImported(token);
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
  }, [bridge, loadImported, selectedProfileId, selectedSites, selectedSource]);

  const handleCancelBatchImport = useCallback(() => {
    if (!importingRef.current) {
      setStep(2);
      setImportResult(null);
      return;
    }
    cancelToStep2Ref.current = true;
    void bridge.cancel().catch(() => {});
  }, [bridge]);

  const handleCancelSingleImport = useCallback(() => {
    if (!importingRef.current) {
      handleClose();
      return;
    }
    void bridge.cancel().catch(() => {});
  }, [bridge, handleClose]);

  const handleSwitchToWizard = useCallback(() => {
    if (importingRef.current) return;
    const token = sessionTokenRef.current;
    setView("wizard");
    setStep(1);
    setImportResult(null);
    setQuery("");
    if (sourcesResult === null) {
      void loadSources(
        token,
        initialOffer === null
          ? undefined
          : { browserId: initialOffer.browserId, profileId: initialOffer.profileId },
      );
    }
    void loadImported(token);
  }, [initialOffer, loadImported, loadSources, sourcesResult]);

  const handleToggleSite = useCallback((site: string, checked: boolean) => {
    setSelectedSites((prev) => {
      const next = new Set(prev);
      if (checked) next.add(site);
      else next.delete(site);
      return next;
    });
  }, []);

  const handleSelectAllRecent = useCallback(() => {
    setSelectedSites((prev) => {
      const next = new Set(prev);
      for (const site of defaultRecentSelection) next.add(site);
      return next;
    });
  }, [defaultRecentSelection]);

  const handleClearSelection = useCallback(() => {
    setSelectedSites(new Set());
  }, []);

  const handleRemoveImported = useCallback(
    async (site: string) => {
      const token = sessionTokenRef.current;
      setRemovingSite(site);
      setRemoveError(false);
      try {
        const nextList = await bridge.removeImportedSite(site);
        if (sessionTokenRef.current !== token) return;
        setImportedRecords(nextList);
        onChangedRef.current?.();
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

  const singleOffer = view === "single" ? initialOffer : null;
  const modalTitle =
    singleOffer !== null
      ? t("cookieImport.title.single", { browser: shortBrowserLabel(singleOffer.browserLabel) })
      : view === "imported"
        ? t("cookieImport.title.imported")
        : t("cookieImport.title");

  const hasQuery = query.trim() !== "";
  const canProceedStep1 =
    !sourcesLoading &&
    selectedSource !== undefined &&
    selectedSource.available &&
    selectedProfileId !== "";
  const totalSiteCount = sitesResult?.sites.length ?? 0;
  const canStartImport =
    !sitesLoading &&
    !sitesError &&
    selectedSource?.available === true &&
    selectedProfileId !== "" &&
    selectedSites.size > 0;
  const stepStageKey =
    view === "wizard" ? `wizard-${step}` : view === "single" ? "single" : "imported";

  return (
    <Modal open={open} onClose={handleClose} title={modalTitle} headless className={css.modal}>
      <div className={css.shell}>
        <header className={css.header}>
          <div className={css.headerTop}>
            <h2 className={css.title}>{modalTitle}</h2>
            <button
              type="button"
              className={css.closeBtn}
              aria-label={t("cookieImport.close")}
              onClick={handleClose}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>
          {view === "wizard" && (
            <div className={css.headerSub}>
              <WizardStepIndicator
                currentStep={step}
                canJumpToStep1={!importing}
                onJumpToStep1={handleBackToStep1}
                t={t}
              />
              {importedRecords.length > 0 && !importing && (
                <button
                  type="button"
                  className={css.importedLinkBtn}
                  onClick={() => {
                    setView("imported");
                    void loadImported(sessionTokenRef.current);
                  }}
                >
                  {t("cookieImport.header.importedLink", {
                    count: String(importedRecords.length),
                  })}
                </button>
              )}
            </div>
          )}
        </header>

        <div key={stepStageKey} className={css.body}>
          {singleOffer !== null ? (
            <SingleOfferStep
              offer={singleOffer}
              importing={importing}
              importResult={importResult}
              t={t}
            />
          ) : view === "imported" ? (
            <ImportedSitesView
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
          ) : step === 1 ? (
            <BrowserSelectStep
              sourcesResult={sourcesResult}
              sourcesLoading={sourcesLoading}
              sourcesError={sourcesError}
              onRetrySources={() => {
                void loadSources(sessionTokenRef.current);
              }}
              selectedBrowserId={selectedBrowserId}
              profileByBrowser={profileByBrowser}
              onSelectBrowser={handleSelectBrowser}
              onSelectProfile={handleSelectProfile}
              t={t}
            />
          ) : step === 2 ? (
            <SiteSelectStep
              selectedSource={selectedSource}
              sitesResult={sitesResult}
              sitesLoading={sitesLoading}
              sitesError={sitesError}
              onRetrySites={() => {
                if (selectedSource !== undefined && selectedProfileId !== "") {
                  void loadSites(selectedSource.browserId, selectedProfileId);
                }
              }}
              query={query}
              onQueryChange={setQuery}
              onSearchKeyDown={handleSearchKeyDown}
              selectedSites={selectedSites}
              onToggleSite={handleToggleSite}
              onSelectAllRecent={handleSelectAllRecent}
              onClearSelection={handleClearSelection}
              allRecentSelected={allRecentSelected}
              orderedGroups={orderedGroups}
              showOlderBody={hasQuery || olderOpen}
              onToggleOlder={() => {
                setOlderOpen((value) => !value);
              }}
              now={now}
              t={t}
            />
          ) : (
            <ImportProgressStep
              browserId={selectedSource?.browserId ?? "chrome"}
              keychainItem={selectedSource?.keychainItem}
              requiresKeychain={selectedSource?.requiresKeychain === true}
              importing={importing}
              importResult={importResult}
              t={t}
            />
          )}
        </div>

        <CookieImportFooter
          view={view}
          step={step}
          singleOffer={singleOffer}
          importing={importing}
          importResult={importResult}
          requiresKeychain={selectedSource?.requiresKeychain === true}
          canProceedStep1={canProceedStep1}
          canStartImport={canStartImport}
          selectedSiteCount={selectedSites.size}
          totalSiteCount={totalSiteCount}
          onClose={handleClose}
          onGoToStep2={handleGoToStep2}
          onBackToStep1={handleBackToStep1}
          onBackToStep2={handleBackToStep2}
          onRunBatchImport={() => {
            void handleRunBatchImport();
          }}
          onCancelBatchImport={handleCancelBatchImport}
          onRetrySingleImport={() => {
            if (singleOffer !== null) {
              void runSingleOfferImport(singleOffer, sessionTokenRef.current);
            }
          }}
          onCancelSingleImport={handleCancelSingleImport}
          onSwitchToWizard={handleSwitchToWizard}
          t={t}
        />
      </div>
    </Modal>
  );
}
