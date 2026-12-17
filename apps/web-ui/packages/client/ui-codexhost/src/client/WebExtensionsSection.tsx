/**
 * Unified Plugins workspace backed by the shared Host (`codexhost/extensions/*`).
 *
 * Designed with Kettu-inspired clarity: centered reading column, title row with direct Create and
 * Import actions, single sticky navigation bar (All / Installed | business categories + compact
 * search + Filter popover + More menu), Featured 3-column showcase cards, borderless 2-column
 * community rows, cross-mount snapshot caching, SWR catalog hydration, and non-blank fading icons.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconEllipsisOutlineRegular,
  IconInfoOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  Modal,
  Switch,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  EXTENSION_LIKES_MAX_PER_EXTENSION,
  resolveLocalizedExtensionText,
  type DesktopExtensionCategory,
  type ExtensionStarBackfillResult,
  type HostExtensionCatalogEntry,
  type HostExtensionInstallSource,
  type HostExtensionInstallation,
  type HostExtensionListItem,
  type HostExtensionsCatalogResult,
  type HostExtensionsListResult,
} from "@codexhost/shared-contracts";
import type { HostSettingsSource } from "./HostSettingsSection.tsx";
import type {
  ExtensionsFeedback,
  ExtensionsHostAdapter,
  ExtensionsHostKind,
} from "./extensions-host-adapter.ts";
import {
  CAPABILITY_FILTER_ORDER,
  CATEGORY_ORDER,
  SORT_MODE_ORDER,
  capabilityFilterLabel,
  catalogCapabilities,
  categoryLabelForLocale,
  findDesktopSlotConflictForExtension,
  formatHostExtensionOperationError,
  formatManagementError,
  hasHostCatalogUpdate,
  hostDescription,
  hostDisplayName,
  isHostExtensionDeprecated,
  isHostToggleBlocked,
  itemCapabilities,
  itemTargets,
  matchesCapabilityFilter,
  matchesCatalogSearch,
  matchesInstalledSearch,
  needsAttention,
  rankHostExtensionCatalogEntries,
  resolveEligibleGitHubRepository,
  resolveExtensionDeprecation,
  resolveOptionalLocalizedText,
  selectFeaturedCatalogEntries,
  sortModeLabel,
  type ExtensionCapabilityFilter,
  type ExtensionLocale,
  type HostExtensionMarketplaceSortMode,
  type HostExtensionValidItem,
} from "./web-extensions-helpers.ts";
import { InstalledCheckIcon, WebExtensionCard } from "./WebExtensionCard.tsx";
import {
  WebExtensionDetailModal,
  type DetailModalTarget,
  type ExtensionPendingAction,
} from "./WebExtensionDetailModal.tsx";
import {
  InstallWebExtensionDialog,
  type InstallWebExtensionRequest,
} from "./InstallWebExtensionDialog.tsx";
import { ExtensionInstallStarModal } from "./ExtensionInstallStarModal.tsx";
import { ExtensionStarBackfillCard } from "./ExtensionStarBackfillCard.tsx";
import { CreateWebExtensionDialog } from "./CreateWebExtensionDialog.tsx";
import { PanelCloseButton } from "./PanelCloseButton.tsx";
import css from "./WebExtensionsSection.module.css";

type NavView = "all" | "installed" | DesktopExtensionCategory;
export type ContentLocalePreference = "system" | ExtensionLocale;

type ListView =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly data: HostExtensionsListResult }
  | { readonly kind: "disabled" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "failed"; readonly message: string };

interface MarketState {
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly entries: readonly HostExtensionCatalogEntry[];
  readonly likes: Readonly<Record<string, number>>;
  readonly rankingLikes: Readonly<Record<string, number>>;
  readonly myLikes: Readonly<Record<string, number>>;
  readonly error: { readonly cause: unknown } | null;
}

type SelectedRef =
  | { readonly kind: "installed"; readonly id: string }
  | { readonly kind: "market"; readonly id: string };

type Feedback = ExtensionsFeedback;

const INSTALL_STAR_PRECHECK_TIMEOUT_MS = 3_500;
/** Waits after each failed attempt to record the installed-plugins Star prompt as shown. */
const STAR_BACKFILL_SHOWN_RETRY_MS = [1_000, 3_000, 0] as const;

type PendingStarInstall =
  | {
      readonly kind: "catalog";
      readonly entry: HostExtensionCatalogEntry;
      readonly displayName: string;
      readonly repository: string;
    }
  | {
      readonly kind: "github";
      readonly source: Extract<HostExtensionInstallSource, { type: "github" }>;
      readonly displayName: string;
      readonly repository: string;
      readonly resolve: (installed: boolean) => void;
    };

interface WorkspaceCacheSnapshot {
  listData: HostExtensionsListResult | null;
  marketEntries: readonly HostExtensionCatalogEntry[] | null;
  marketLikes: Readonly<Record<string, number>> | null;
  marketMyLikes: Readonly<Record<string, number>> | null;
}

const workspaceSnapshots = new Map<string, WorkspaceCacheSnapshot>();

function workspaceCacheKey(host: ExtensionsHostKind): string {
  try {
    const base = typeof document !== "undefined" ? document.baseURI : "default";
    return `${host}:${base}`;
  } catch {
    return `${host}:default`;
  }
}

function readWorkspaceSnapshot(host: ExtensionsHostKind): WorkspaceCacheSnapshot | undefined {
  return workspaceSnapshots.get(workspaceCacheKey(host));
}

function writeWorkspaceSnapshot(
  host: ExtensionsHostKind,
  patch: Partial<WorkspaceCacheSnapshot>,
): void {
  const key = workspaceCacheKey(host);
  const prev = workspaceSnapshots.get(key) ?? {
    listData: null,
    marketEntries: null,
    marketLikes: null,
    marketMyLikes: null,
  };
  workspaceSnapshots.set(key, { ...prev, ...patch });
}

function extractCatalogLikes(result: HostExtensionsCatalogResult): Record<string, number> {
  const likes: Record<string, number> = { ...(result.likes ?? {}) };
  for (const entry of result.extensions) {
    if (typeof entry.likes === "number" && Number.isSafeInteger(entry.likes) && entry.likes >= 0) {
      likes[entry.id] = Math.max(likes[entry.id] ?? 0, entry.likes);
    }
  }
  return likes;
}

function isEventInside(event: Event, container: HTMLElement | null): boolean {
  if (!container) return false;
  if (typeof event.composedPath === "function" && event.composedPath().includes(container)) {
    return true;
  }
  return event.target instanceof Node && container.contains(event.target);
}

export interface WebExtensionsFace {
  adapter: ExtensionsHostAdapter;
  locale: HostSettingsSource<string>;
  colorScheme: HostSettingsSource<"light" | "dark">;
  contentLocale: ExtensionLocale;
  contentLocalePref: ContentLocalePreference;
  selectContentLocale: (next: ContentLocalePreference) => void;
  selectedPage?: HostExtensionInstallation | null | undefined;
  selectPage?: ((page: HostExtensionInstallation) => void) | undefined;
  renderStandalonePage?:
    ((page: HostExtensionInstallation, catalogIcon?: string) => ReactNode) | undefined;
  hasPageTabs?: boolean | undefined;
  onClose?: (() => void) | undefined;
  onUpdatesChange?: (hasUpdates: boolean) => void;
}

function SlidersIcon(): ReactNode {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="4" y1="6" x2="20" y2="6" />
      <line x1="7" y1="12" x2="17" y2="12" />
      <line x1="10" y1="18" x2="14" y2="18" />
    </svg>
  );
}

function SortArrowsIcon(): ReactNode {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m7 15 3 3 3-3" />
      <path d="M10 18V6" />
      <path d="m17 9-3-3-3 3" />
      <path d="M14 6v12" />
    </svg>
  );
}

function UploadArrowIcon(): ReactNode {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  );
}

function UpdateArrowIcon(): ReactNode {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="17 11 12 6 7 11" />
      <line x1="12" y1="6" x2="12" y2="18" />
    </svg>
  );
}

function ArchiveBoxIcon(): ReactNode {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="4" rx="1.2" />
      <path d="M5 8v10.2A1.8 1.8 0 0 0 6.8 20h10.4a1.8 1.8 0 0 0 1.8-1.8V8" />
      <line x1="10" y1="12" x2="14" y2="12" />
    </svg>
  );
}

function MarketSkeleton(): ReactNode {
  return (
    <div className={css.skeletonWrap} aria-hidden="true">
      <div className={css.section}>
        <div className={`${css.skeletonBar} ${css.skeletonHeading}`} />
        <div className={css.featuredGrid}>
          {[0, 1, 2].map((i) => (
            <div key={i} className={css.skeletonFeaturedCard}>
              <div className={css.featuredTop}>
                <div className={css.skeletonIcon} />
                <div className={css.skeletonBtn} />
              </div>
              <div className={css.skeletonFeaturedBody}>
                <div className={`${css.skeletonBar} ${css.skeletonTitle}`} />
                <div className={`${css.skeletonBar} ${css.skeletonMeta}`} />
                <div className={`${css.skeletonBar} ${css.skeletonDesc}`} />
                <div className={`${css.skeletonBar} ${css.skeletonDescShort}`} />
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className={css.section}>
        <div className={`${css.skeletonBar} ${css.skeletonHeading}`} />
        <div className={css.rowGrid}>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className={css.skeletonRow}>
              <div className={css.skeletonIcon} />
              <div className={css.skeletonRowLines}>
                <div className={`${css.skeletonBar} ${css.skeletonTitle}`} />
                <div className={`${css.skeletonBar} ${css.skeletonMeta}`} />
                <div className={`${css.skeletonBar} ${css.skeletonDesc}`} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function InstalledSkeleton(): ReactNode {
  return (
    <div className={css.rowGrid} aria-hidden="true">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className={css.skeletonRow}>
          <div className={css.skeletonIcon} />
          <div className={css.skeletonRowLines}>
            <div className={`${css.skeletonBar} ${css.skeletonTitle}`} />
            <div className={`${css.skeletonBar} ${css.skeletonMeta}`} />
            <div className={`${css.skeletonBar} ${css.skeletonDesc}`} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function WebExtensionsSection({
  t,
  adapter,
  contentLocale,
  contentLocalePref,
  selectContentLocale,
  selectedPage = null,
  selectPage,
  renderStandalonePage,
  hasPageTabs = false,
  onClose,
  onUpdatesChange,
}: PropsLocale<"codexhostImport"> & WebExtensionsFace): ReactNode {
  const hostKind = adapter.host;
  const transport = adapter.transport;
  const media = adapter.media;
  const transportCaps = transport.getCapabilities?.();
  const canInstall = transportCaps?.canInstall ?? true;
  const canUninstall = transportCaps?.canUninstall ?? true;
  const canCatalog = transportCaps?.canCatalog ?? true;
  const canLike = Boolean(transport.like) && (transportCaps?.canLike ?? true);

  const initialSnapshot = useMemo(() => readWorkspaceSnapshot(hostKind), [hostKind]);
  const [listView, setListView] = useState<ListView>(() =>
    initialSnapshot?.listData
      ? { kind: "ready", data: initialSnapshot.listData }
      : { kind: "loading" },
  );
  const [market, setMarket] = useState<MarketState>(() =>
    initialSnapshot?.marketEntries
      ? {
          loading: false,
          loaded: true,
          entries: initialSnapshot.marketEntries,
          likes: initialSnapshot.marketLikes ?? {},
          rankingLikes: initialSnapshot.marketLikes ?? {},
          myLikes: initialSnapshot.marketMyLikes ?? {},
          error: null,
        }
      : {
          loading: canCatalog,
          loaded: !canCatalog,
          entries: [],
          likes: {},
          rankingLikes: {},
          myLikes: {},
          error: null,
        },
  );
  const [, setCustomSettingsRev] = useState(0);
  const [activeView, setActiveView] = useState<NavView>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [capabilityFilter, setCapabilityFilter] = useState<ExtensionCapabilityFilter>("all");
  const [sortMode, setSortMode] = useState<HostExtensionMarketplaceSortMode>("recommended");

  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [selectedRef, setSelectedRef] = useState<SelectedRef | null>(null);
  const [pendingStarInstall, setPendingStarInstall] = useState<PendingStarInstall | null>(null);
  const [starBackfillCount, setStarBackfillCount] = useState(0);
  const starBackfillShownRef = useRef(false);

  const [pendingById, setPendingById] = useState<ReadonlyMap<string, ExtensionPendingAction>>(
    () => new Map(),
  );
  const [manualInstalling, setManualInstalling] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [modalFeedback, setModalFeedback] = useState<
    (Feedback & { readonly extensionId: string }) | null
  >(null);

  const sortWrapRef = useRef<HTMLDivElement | null>(null);
  const filterWrapRef = useRef<HTMLDivElement | null>(null);
  const moreWrapRef = useRef<HTMLDivElement | null>(null);
  const pendingByIdRef = useRef<Map<string, ExtensionPendingAction>>(new Map());
  const manualInstallingRef = useRef(false);
  const recoveringRef = useRef(false);
  const selectedRefCurrent = useRef<SelectedRef | null>(null);
  selectedRefCurrent.current = selectedRef;
  const pendingStarInstallRef = useRef<PendingStarInstall | null>(null);
  pendingStarInstallRef.current = pendingStarInstall;
  const configRevisionRef = useRef(initialSnapshot?.listData?.configuration.revision ?? 0);
  const toggleQueueRef = useRef<Promise<void>>(Promise.resolve());
  const listRequestTokenRef = useRef(0);
  const inFlightListRef = useRef<Promise<HostExtensionsListResult | null> | null>(null);
  const myLikesRef = useRef<Record<string, number>>({ ...(initialSnapshot?.marketMyLikes ?? {}) });
  const inflightLikesRef = useRef<Record<string, number>>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pendingStarInstallRef.current?.kind === "github") {
        pendingStarInstallRef.current.resolve(false);
      }
    };
  }, []);

  // One-time offer to star plugins installed before the install-time prompt. The card records
  // itself as shown once it renders, so it never appears again whether the user stars,
  // dismisses, or leaves; a standalone plugin page does not use up that one showing.
  useEffect(() => {
    const { getStarBackfill, setStarBackfill } = transport;
    if (!getStarBackfill || !setStarBackfill) return;
    const controller = new AbortController();
    getStarBackfill(controller.signal).then(
      (state) => {
        if (!controller.signal.aborted && state.show) setStarBackfillCount(state.count);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [transport]);

  // A standalone plugin page unmounts the card but keeps this section; once the card was seen,
  // leaving the list consumes it so coming back does not show it again.
  useEffect(() => {
    if (selectedPage !== null && starBackfillShownRef.current) setStarBackfillCount(0);
  }, [selectedPage]);

  const handleStarBackfillShown = useCallback(() => {
    starBackfillShownRef.current = true;
    const record = async () => {
      // The write is idempotent; retry a dropped connection a few times so the card stays one-time.
      for (const delay of STAR_BACKFILL_SHOWN_RETRY_MS) {
        try {
          await transport.setStarBackfill?.({ action: "shown" });
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    };
    void record();
  }, [transport]);

  const handleStarBackfill = async (): Promise<void> => {
    let result: ExtensionStarBackfillResult = { status: "failed", starred: 0 };
    try {
      result = (await transport.setStarBackfill?.({ action: "star" })) ?? result;
    } catch {
      // Reported as failed below.
    }
    if (!mountedRef.current) return;
    setStarBackfillCount(0);
    const { status, starred } = result;
    setFeedback(
      status === "failed"
        ? { tone: "warning", text: t("extensions.starBackfill.failed") }
        : status === "partial"
          ? { tone: "warning", text: t("extensions.starBackfill.partial", { count: starred }) }
          : starred === 0
            ? { tone: "success", text: t("extensions.starBackfill.alreadyDone") }
            : {
                tone: "success",
                text: t(
                  starred === 1
                    ? "extensions.starBackfill.doneOne"
                    : "extensions.starBackfill.done",
                  { count: starred },
                ),
              },
    );
  };

  useEffect(() => {
    return adapter.subscribeCustomSettingsPages?.(() => {
      if (mountedRef.current) setCustomSettingsRev((rev) => rev + 1);
    });
  }, [adapter]);

  // Dismiss dropdown menus on outside pointerdown or Escape (Shadow DOM safe via composedPath).
  useEffect(() => {
    if (!sortMenuOpen && !filterMenuOpen && !moreMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (sortMenuOpen && !isEventInside(event, sortWrapRef.current)) {
        setSortMenuOpen(false);
      }
      if (filterMenuOpen && !isEventInside(event, filterWrapRef.current)) {
        setFilterMenuOpen(false);
      }
      if (moreMenuOpen && !isEventInside(event, moreWrapRef.current)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSortMenuOpen(false);
        setFilterMenuOpen(false);
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [sortMenuOpen, filterMenuOpen, moreMenuOpen]);

  const refreshList = useCallback(
    async (
      signal?: AbortSignal,
      options?: { readonly force?: boolean },
    ): Promise<HostExtensionsListResult | null> => {
      if (!options?.force && inFlightListRef.current && !signal) {
        return inFlightListRef.current;
      }
      const token = ++listRequestTokenRef.current;
      const task = (async (): Promise<HostExtensionsListResult | null> => {
        try {
          const data = await transport.list(signal);
          if (signal?.aborted || !mountedRef.current || token !== listRequestTokenRef.current)
            return null;
          configRevisionRef.current = data.configuration.revision;
          writeWorkspaceSnapshot(hostKind, { listData: data });
          setListView({ kind: "ready", data });
          adapter.onExtensionsSynced?.(data);
          return data;
        } catch (cause: unknown) {
          if (signal?.aborted || !mountedRef.current || token !== listRequestTokenRef.current)
            return null;
          const errorKind = transport.classifyError(cause);
          if (errorKind === "auth-disabled") {
            setListView({ kind: "disabled" });
          } else if (errorKind === "unavailable") {
            setListView({ kind: "unavailable" });
          } else {
            setListView((prev) =>
              prev.kind === "ready"
                ? prev
                : {
                    kind: "failed",
                    message: formatManagementError(cause, t, transport.classifyError),
                  },
            );
          }
          return null;
        } finally {
          if (inFlightListRef.current === task) {
            inFlightListRef.current = null;
          }
        }
      })();
      if (!signal) {
        inFlightListRef.current = task;
      }
      return task;
    },
    [adapter, hostKind, t, transport],
  );

  const applyCatalogResult = useCallback(
    (result: HostExtensionsCatalogResult, loading: boolean) => {
      const serverLikes = extractCatalogLikes(result);
      const serverMyLikes = result.myLikes;
      if (serverMyLikes !== undefined) {
        const synced: Record<string, number> = { ...serverMyLikes };
        for (const [id, pending] of Object.entries(inflightLikesRef.current)) {
          if (pending > 0) {
            synced[id] = Math.max(synced[id] ?? 0, myLikesRef.current[id] ?? 0);
          }
        }
        myLikesRef.current = synced;
      }
      setMarket((prev) => {
        const nextMyLikes: Record<string, number> = { ...(serverMyLikes ?? prev.myLikes) };
        for (const [id, pending] of Object.entries(inflightLikesRef.current)) {
          if (pending > 0) {
            nextMyLikes[id] = Math.max(nextMyLikes[id] ?? 0, myLikesRef.current[id] ?? 0);
          }
        }
        const nextLikes: Record<string, number> = { ...serverLikes };
        for (const [id, pending] of Object.entries(inflightLikesRef.current)) {
          if (pending > 0) {
            nextLikes[id] = Math.max(nextLikes[id] ?? 0, prev.likes[id] ?? 0, nextMyLikes[id] ?? 0);
          }
        }
        writeWorkspaceSnapshot(hostKind, {
          marketEntries: result.extensions,
          marketLikes: nextLikes,
          marketMyLikes: nextMyLikes,
        });
        return {
          loading,
          loaded: true,
          entries: result.extensions,
          likes: nextLikes,
          rankingLikes: nextLikes,
          myLikes: nextMyLikes,
          error: null,
        };
      });
    },
    [hostKind],
  );

  const refreshMarket = useCallback(
    async (forceRefresh = false, signal?: AbortSignal): Promise<void> => {
      if (!canCatalog) {
        setMarket({
          loading: false,
          loaded: true,
          entries: [],
          likes: {},
          rankingLikes: {},
          myLikes: {},
          error: null,
        });
        return;
      }
      setMarket((prev) => ({ ...prev, loading: true }));
      try {
        const result = await transport.catalog(
          { forceRefresh, ...(forceRefresh ? {} : { staleWhileRevalidate: true }) },
          signal,
        );
        if (signal?.aborted || !mountedRef.current) return;
        applyCatalogResult(result, Boolean(result.stale));
        if (result.stale && !forceRefresh) {
          // Background refresh to pick up newly hydrated catalog once SWR finishes.
          void transport
            .catalog({ forceRefresh: false, staleWhileRevalidate: false }, signal)
            .then((fresh) => {
              if (signal?.aborted || !mountedRef.current) return;
              applyCatalogResult(fresh, false);
            })
            .catch(() => {
              if (signal?.aborted || !mountedRef.current) return;
              setMarket((prev) => ({ ...prev, loading: false }));
            });
        }
      } catch (cause: unknown) {
        if (signal?.aborted || !mountedRef.current) return;
        setMarket((prev) => ({ ...prev, loading: false, error: { cause } }));
      }
    },
    [applyCatalogResult, canCatalog, transport],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refreshMarket(false, controller.signal);
    return () => controller.abort();
  }, [refreshMarket]);

  // Initial load + live synchronization via host adapter event subscription.
  useEffect(() => {
    const controller = new AbortController();
    void refreshList(controller.signal);
    const unsubscribe = adapter.subscribeChanged?.(() => {
      if (!mountedRef.current) return;
      void refreshList(undefined, { force: true });
    });
    return () => {
      controller.abort();
      unsubscribe?.();
    };
  }, [adapter, refreshList]);

  const runExtensionMutation = useCallback(
    async <T = void,>(
      extensionId: string,
      action: ExtensionPendingAction,
      operation: () => Promise<T>,
      options?: {
        readonly successText?: string;
        readonly resolveFeedback?: (
          refreshed: HostExtensionsListResult | null,
          outcome: T,
        ) => Feedback | null;
        readonly onSuccess?: () => void;
        readonly onFailure?: () => void;
      },
    ): Promise<boolean> => {
      if (recoveringRef.current || pendingByIdRef.current.has(extensionId)) return false;
      pendingByIdRef.current.set(extensionId, action);
      setPendingById(new Map(pendingByIdRef.current));
      if (selectedRefCurrent.current?.id === extensionId) {
        setModalFeedback((prev) => (prev?.extensionId === extensionId ? null : prev));
      } else {
        setFeedback(null);
      }

      const publishFeedback = (msg: Feedback) => {
        if (selectedRefCurrent.current?.id === extensionId) {
          setModalFeedback({ ...msg, extensionId });
        } else {
          setFeedback(msg);
        }
      };

      try {
        const outcome = await operation();
        if (!mountedRef.current) return true;
        const refreshed = await refreshList(undefined, { force: true });
        if (!mountedRef.current) return true;
        if (
          typeof outcome === "object" &&
          outcome !== null &&
          "conflict" in outcome &&
          outcome.conflict
        ) {
          publishFeedback({ tone: "warning", text: t("extensions.error.stale") });
          return false;
        }
        options?.onSuccess?.();
        const resolvedFeedback = options?.resolveFeedback
          ? options.resolveFeedback(refreshed, outcome)
          : options?.successText
            ? { tone: "success" as const, text: options.successText }
            : null;
        if (resolvedFeedback) {
          publishFeedback(resolvedFeedback);
        }
        return true;
      } catch (cause: unknown) {
        if (!mountedRef.current) return false;
        const errorKind = transport.classifyError(cause);
        if (errorKind === "auth-disabled") {
          setListView({ kind: "disabled" });
          setInstallOpen(false);
          selectedRefCurrent.current = null;
          setSelectedRef(null);
          return false;
        }
        const message = formatManagementError(cause, t, transport.classifyError);
        if (errorKind === "revision-conflict") {
          void refreshList(undefined, { force: true });
        } else {
          options?.onFailure?.();
          if (action === "update") {
            void refreshList(undefined, { force: true });
          }
        }
        publishFeedback({ tone: "danger", text: t("extensions.actionFailed", { message }) });
        return false;
      } finally {
        pendingByIdRef.current.delete(extensionId);
        if (mountedRef.current) setPendingById(new Map(pendingByIdRef.current));
      }
    },
    [refreshList, t, transport],
  );

  const runManualInstall = useCallback(
    async (
      operation: () => Promise<HostExtensionInstallation & { readonly replaced: boolean }>,
      options: {
        readonly resolveFeedback: (
          installed: HostExtensionInstallation & { readonly replaced: boolean },
          refreshed: HostExtensionsListResult | null,
        ) => Feedback;
        readonly onSuccess?: () => void;
      },
    ): Promise<boolean> => {
      if (recoveringRef.current || manualInstallingRef.current) return false;
      manualInstallingRef.current = true;
      setManualInstalling(true);
      setInstallError(null);
      try {
        const installed = await operation();
        if (!mountedRef.current) return true;
        const refreshed = await refreshList(undefined, { force: true });
        if (!mountedRef.current) return true;
        setFeedback(options.resolveFeedback(installed, refreshed));
        options.onSuccess?.();
        return true;
      } catch (cause: unknown) {
        if (!mountedRef.current) return false;
        if (transport.classifyError(cause) === "auth-disabled") {
          setListView({ kind: "disabled" });
          setInstallOpen(false);
          setSelectedRef(null);
          return false;
        }
        const message = formatManagementError(cause, t, transport.classifyError);
        setInstallError(t("extensions.actionFailed", { message }));
        return false;
      } finally {
        manualInstallingRef.current = false;
        if (mountedRef.current) setManualInstalling(false);
      }
    },
    [refreshList, t, transport],
  );

  const listData = listView.kind === "ready" ? listView.data : null;
  const extensions = useMemo(() => listData?.extensions ?? [], [listData]);
  const diagnostics = useMemo(() => listData?.diagnostics ?? [], [listData]);

  const installedById = useMemo(() => {
    const map = new Map<string, HostExtensionListItem>();
    for (const item of extensions) {
      map.set(item.id, item);
    }
    return map;
  }, [extensions]);

  useEffect(() => {
    setMarket((prev) =>
      prev.rankingLikes === prev.likes ? prev : { ...prev, rankingLikes: prev.likes },
    );
  }, [sortMode, activeView, capabilityFilter]);

  const marketEntriesWithLikes = useMemo(
    () =>
      market.entries.map((entry) => {
        const liveLikes = market.likes[entry.id];
        return liveLikes !== undefined && liveLikes !== entry.likes
          ? { ...entry, likes: liveLikes }
          : entry;
      }),
    [market.entries, market.likes],
  );

  // Use a stable likes baseline for ranking so clicking Like while sorted by Most Liked
  // does not jump cards out from under the cursor mid-click burst.
  const marketEntriesForRanking = useMemo(
    () =>
      market.entries.map((entry) => {
        const baselineLikes = market.rankingLikes[entry.id];
        return baselineLikes !== undefined && baselineLikes !== entry.likes
          ? { ...entry, likes: baselineLikes }
          : entry;
      }),
    [market.entries, market.rankingLikes],
  );

  const catalogById = useMemo(() => {
    const map = new Map<string, HostExtensionCatalogEntry>();
    for (const entry of marketEntriesWithLikes) {
      map.set(entry.id, entry);
    }
    return map;
  }, [marketEntriesWithLikes]);

  const hasInstalledUpdates = useMemo(
    () => extensions.some((item) => hasHostCatalogUpdate(item, catalogById.get(item.id))),
    [extensions, catalogById],
  );

  useEffect(() => {
    if (listView.kind === "ready" && market.loaded) {
      onUpdatesChange?.(hasInstalledUpdates);
    } else if (listView.kind === "disabled") {
      onUpdatesChange?.(false);
    }
  }, [listView.kind, market.loaded, hasInstalledUpdates, onUpdatesChange]);

  const availableCategories = useMemo(() => {
    const present = new Set<DesktopExtensionCategory>();
    for (const entry of market.entries) {
      if (isHostExtensionDeprecated(entry)) continue;
      for (const cat of entry.categories ?? []) present.add(cat);
    }
    return CATEGORY_ORDER.filter((cat) => present.has(cat));
  }, [market.entries]);

  useEffect(() => {
    if (
      activeView !== "all" &&
      activeView !== "installed" &&
      availableCategories.length > 0 &&
      !availableCategories.includes(activeView)
    ) {
      setActiveView("all");
    }
  }, [availableCategories, activeView]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isInstalledView = activeView === "installed";
  const selectedCategory: DesktopExtensionCategory | null =
    activeView !== "all" && activeView !== "installed" ? activeView : null;

  const filteredInstalled = useMemo(() => {
    return extensions.filter((item) => {
      if (!matchesCapabilityFilter(capabilityFilter, itemCapabilities(item), itemTargets(item))) {
        return false;
      }
      return matchesInstalledSearch(item, normalizedQuery, t);
    });
  }, [extensions, capabilityFilter, normalizedQuery, t]);

  const groupedInstalled = useMemo(() => {
    const attention: HostExtensionListItem[] = [];
    const normal: HostExtensionListItem[] = [];
    for (const item of filteredInstalled) {
      (needsAttention(item) ? attention : normal).push(item);
    }
    normal.sort((left, right) => {
      const leftName = hostDisplayName(left, contentLocale, catalogById.get(left.id));
      const rightName = hostDisplayName(right, contentLocale, catalogById.get(right.id));
      return (
        leftName.localeCompare(rightName, contentLocale) || left.id.localeCompare(right.id, "en")
      );
    });
    return [
      { id: "attention", items: attention },
      { id: "normal", items: normal },
    ].filter((group) => group.items.length > 0);
  }, [filteredInstalled, contentLocale, catalogById]);

  const filteredMarket = useMemo(() => {
    return marketEntriesForRanking.filter((entry) => {
      if (!matchesCapabilityFilter(capabilityFilter, catalogCapabilities(entry), entry.targets)) {
        return false;
      }
      if (selectedCategory !== null && !entry.categories?.includes(selectedCategory)) {
        return false;
      }
      return matchesCatalogSearch(entry, normalizedQuery, t);
    });
  }, [marketEntriesForRanking, capabilityFilter, selectedCategory, normalizedQuery, t]);

  const { activeFilteredMarket, archivedFilteredMarket } = useMemo(() => {
    const active: HostExtensionCatalogEntry[] = [];
    const archived: HostExtensionCatalogEntry[] = [];
    for (const entry of filteredMarket) {
      (isHostExtensionDeprecated(entry) ? archived : active).push(entry);
    }
    return { activeFilteredMarket: active, archivedFilteredMarket: archived };
  }, [filteredMarket]);

  const isDefaultMarketplaceHome =
    activeView === "all" &&
    normalizedQuery === "" &&
    capabilityFilter === "all" &&
    sortMode === "recommended";

  const { featuredEntries, communityEntries } = useMemo(() => {
    if (!isDefaultMarketplaceHome) {
      return {
        featuredEntries: [] as readonly HostExtensionCatalogEntry[],
        communityEntries: rankHostExtensionCatalogEntries(activeFilteredMarket, {
          host: hostKind,
          sortMode,
          query: normalizedQuery,
          applyDiversity: false,
        }),
      };
    }
    const hasExplicitFeatured = activeFilteredMarket.some((entry) => entry.featured === true);
    if (!hasExplicitFeatured && activeFilteredMarket.length <= 3) {
      return {
        featuredEntries: [] as readonly HostExtensionCatalogEntry[],
        communityEntries: rankHostExtensionCatalogEntries(activeFilteredMarket, {
          host: hostKind,
          sortMode: "recommended",
          applyDiversity: true,
        }),
      };
    }
    const featured = selectFeaturedCatalogEntries(activeFilteredMarket, 3, hostKind);
    const featuredIds = new Set(featured.map((entry) => entry.id));
    const remaining = activeFilteredMarket.filter((entry) => !featuredIds.has(entry.id));
    const community = rankHostExtensionCatalogEntries(remaining, {
      host: hostKind,
      sortMode: "recommended",
      applyDiversity: true,
    });
    return { featuredEntries: featured, communityEntries: community };
  }, [isDefaultMarketplaceHome, activeFilteredMarket, hostKind, sortMode, normalizedQuery]);

  const archivedEntries = useMemo(
    () =>
      rankHostExtensionCatalogEntries(archivedFilteredMarket, {
        host: hostKind,
        sortMode,
        query: normalizedQuery,
        applyDiversity: false,
      }),
    [archivedFilteredMarket, hostKind, sortMode, normalizedQuery],
  );
  const isArchivedOpen = (normalizedQuery !== "" && archivedEntries.length > 0) || archivedExpanded;

  const detailTarget: DetailModalTarget | null = useMemo(() => {
    if (selectedRef === null) return null;
    const item = installedById.get(selectedRef.id);
    const catalog = catalogById.get(selectedRef.id);
    if (!item && !catalog) return null;
    return { item, catalog };
  }, [selectedRef, installedById, catalogById]);

  const hasPendingTasks = pendingById.size > 0 || manualInstalling || recovering;

  const handleLikeExtension = useCallback(
    (extensionId: string) => {
      if (!canLike || !transport.like) return;
      const currentMy = myLikesRef.current[extensionId] ?? 0;
      if (currentMy >= EXTENSION_LIKES_MAX_PER_EXTENSION) return;
      const nextMy = currentMy + 1;
      myLikesRef.current = { ...myLikesRef.current, [extensionId]: nextMy };
      inflightLikesRef.current = {
        ...inflightLikesRef.current,
        [extensionId]: (inflightLikesRef.current[extensionId] ?? 0) + 1,
      };

      setMarket((prev) => {
        const updatedMy = Math.min(
          EXTENSION_LIKES_MAX_PER_EXTENSION,
          Math.max((prev.myLikes[extensionId] ?? 0) + 1, nextMy),
        );
        const nextLikes = {
          ...prev.likes,
          [extensionId]: Math.max((prev.likes[extensionId] ?? 0) + 1, updatedMy),
        };
        const nextMyLikes = {
          ...prev.myLikes,
          [extensionId]: updatedMy,
        };
        writeWorkspaceSnapshot(hostKind, {
          marketLikes: nextLikes,
          marketMyLikes: nextMyLikes,
        });
        return {
          ...prev,
          likes: nextLikes,
          myLikes: nextMyLikes,
        };
      });

      const publishLikeFeedback = (msg: Feedback) => {
        if (selectedRefCurrent.current?.id === extensionId) {
          setModalFeedback({ ...msg, extensionId });
        } else {
          setFeedback(msg);
        }
      };

      void transport
        .like({ id: extensionId })
        .then((res) => {
          const remaining = Math.max(0, (inflightLikesRef.current[extensionId] ?? 1) - 1);
          inflightLikesRef.current = { ...inflightLikesRef.current, [extensionId]: remaining };
          myLikesRef.current = {
            ...myLikesRef.current,
            [extensionId]:
              remaining === 0
                ? res.myLikes
                : Math.max(myLikesRef.current[extensionId] ?? 0, res.myLikes),
          };
          const resolveNextCounts = (
            prevLikes: Readonly<Record<string, number>>,
            prevMyLikes: Readonly<Record<string, number>>,
          ) => {
            const resolvedLikes = res.limitReached
              ? Math.max(Math.max(0, (prevLikes[extensionId] ?? 1) - 1), res.likes)
              : remaining === 0
                ? res.likes
                : Math.max(prevLikes[extensionId] ?? 0, res.likes);
            const resolvedMyLikes =
              remaining === 0 ? res.myLikes : Math.max(prevMyLikes[extensionId] ?? 0, res.myLikes);
            return {
              nextLikes: { ...prevLikes, [extensionId]: resolvedLikes },
              nextMyLikes: { ...prevMyLikes, [extensionId]: resolvedMyLikes },
            };
          };
          if (!mountedRef.current) {
            const snap = readWorkspaceSnapshot(hostKind);
            if (snap) {
              const { nextLikes, nextMyLikes } = resolveNextCounts(
                snap.marketLikes ?? {},
                snap.marketMyLikes ?? {},
              );
              writeWorkspaceSnapshot(hostKind, {
                marketLikes: nextLikes,
                marketMyLikes: nextMyLikes,
              });
            }
            return;
          }
          setMarket((prev) => {
            const { nextLikes, nextMyLikes } = resolveNextCounts(prev.likes, prev.myLikes);
            writeWorkspaceSnapshot(hostKind, {
              marketLikes: nextLikes,
              marketMyLikes: nextMyLikes,
            });
            return {
              ...prev,
              likes: nextLikes,
              myLikes: nextMyLikes,
            };
          });
          if (res.limitReached) {
            publishLikeFeedback({
              tone: "warning",
              text: t("extensions.likeLimitNotice", {
                maxLikes: String(EXTENSION_LIKES_MAX_PER_EXTENSION),
              }),
            });
          }
        })
        .catch(() => {
          const remaining = Math.max(0, (inflightLikesRef.current[extensionId] ?? 1) - 1);
          inflightLikesRef.current = { ...inflightLikesRef.current, [extensionId]: remaining };
          myLikesRef.current = {
            ...myLikesRef.current,
            [extensionId]: Math.max(0, (myLikesRef.current[extensionId] ?? 1) - 1),
          };
          const rollbackCounts = (
            prevLikes: Readonly<Record<string, number>>,
            prevMyLikes: Readonly<Record<string, number>>,
          ) => ({
            nextLikes: {
              ...prevLikes,
              [extensionId]: Math.max(0, (prevLikes[extensionId] ?? 1) - 1),
            },
            nextMyLikes: {
              ...prevMyLikes,
              [extensionId]: Math.max(0, (prevMyLikes[extensionId] ?? 1) - 1),
            },
          });
          if (!mountedRef.current) {
            const snap = readWorkspaceSnapshot(hostKind);
            if (snap) {
              const { nextLikes, nextMyLikes } = rollbackCounts(
                snap.marketLikes ?? {},
                snap.marketMyLikes ?? {},
              );
              writeWorkspaceSnapshot(hostKind, {
                marketLikes: nextLikes,
                marketMyLikes: nextMyLikes,
              });
            }
            return;
          }
          setMarket((prev) => {
            const { nextLikes, nextMyLikes } = rollbackCounts(prev.likes, prev.myLikes);
            writeWorkspaceSnapshot(hostKind, {
              marketLikes: nextLikes,
              marketMyLikes: nextMyLikes,
            });
            return {
              ...prev,
              likes: nextLikes,
              myLikes: nextMyLikes,
            };
          });
          publishLikeFeedback({
            tone: "warning",
            text: t("extensions.likeFailed"),
          });
        });
    },
    [canLike, hostKind, t, transport],
  );

  const handleToggle = (item: HostExtensionListItem, enabled: boolean) => {
    if (recoveringRef.current || pendingByIdRef.current.has(item.id)) return;
    const previousEnabled = item.enabled;
    const name = hostDisplayName(item, contentLocale, catalogById.get(item.id));
    // Optimistically flip toggle state in UI for crisp responsiveness.
    setListView((prev) => {
      if (prev.kind !== "ready") return prev;
      return {
        kind: "ready",
        data: {
          ...prev.data,
          extensions: prev.data.extensions.map((entry) =>
            entry.id === item.id ? { ...entry, enabled } : entry,
          ),
        },
      };
    });
    void runExtensionMutation(
      item.id,
      "toggle",
      () => {
        const task = toggleQueueRef.current.then(async () => {
          const expectedRevision = configRevisionRef.current;
          const res = enabled
            ? await transport.enable({ id: item.id, expectedRevision })
            : await transport.disable({ id: item.id, expectedRevision });
          listRequestTokenRef.current += 1;
          if (res.state === "saved") {
            configRevisionRef.current = res.configuration.revision;
            return undefined;
          }
          configRevisionRef.current = res.revision;
          return { conflict: true };
        });
        toggleQueueRef.current = task.then(
          () => undefined,
          () => undefined,
        );
        return task;
      },
      {
        successText: t(enabled ? "extensions.savedEnabled" : "extensions.savedDisabled", { name }),
        onFailure: () => {
          setListView((prev) => {
            if (prev.kind !== "ready") return prev;
            return {
              kind: "ready",
              data: {
                ...prev.data,
                extensions: prev.data.extensions.map((entry) =>
                  entry.id === item.id ? { ...entry, enabled: previousEnabled } : entry,
                ),
              },
            };
          });
        },
      },
    );
  };

  const buildInstallFeedback = (
    installed: HostExtensionInstallation & { readonly replaced: boolean },
    refreshed: HostExtensionsListResult | null,
    fallbackName: string,
  ): Feedback => {
    const item = refreshed?.extensions.find((entry) => entry.id === installed.id);
    const name = item
      ? hostDisplayName(item, contentLocale, catalogById.get(item.id))
      : resolveLocalizedExtensionText(installed.manifest.name, contentLocale) || fallbackName;
    if (item && !item.enabled) {
      const conflictId = refreshed
        ? findDesktopSlotConflictForExtension(item, refreshed)
        : undefined;
      if (conflictId) {
        const otherItem = refreshed?.extensions.find((entry) => entry.id === conflictId);
        const other = otherItem
          ? hostDisplayName(otherItem, contentLocale, catalogById.get(conflictId))
          : conflictId;
        return { tone: "warning", text: t("extensions.installedSlotConflict", { name, other }) };
      }
      return { tone: "warning", text: t("extensions.installedDisabled", { name }) };
    }
    if (installed.replaced) {
      return {
        tone: "success",
        text: t("extensions.updatedSuccess", {
          name,
          version: installed.manifest.version.replace(/^v/u, ""),
        }),
      };
    }
    return { tone: "success", text: t("extensions.installedSuccess", { name }) };
  };

  const shouldPromptInstallStar = useCallback(
    async (repository: string | undefined): Promise<boolean> => {
      if (!repository || !transport.getAutoStar || !transport.setAutoStar) return false;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(null);
          }, INSTALL_STAR_PRECHECK_TIMEOUT_MS);
        });
        const state = await Promise.race([
          transport.getAutoStar({ repository }, controller.signal).catch(() => null),
          timeout,
        ]);
        return (
          state !== null &&
          state.ghAvailable &&
          state.enabled === null &&
          state.alreadyStarred === false
        );
      } finally {
        clearTimeout(timer);
      }
    },
    [transport],
  );

  const executeCatalogInstall = (entry: HostExtensionCatalogEntry, starRepository?: boolean) => {
    const name = resolveLocalizedExtensionText(entry.name, contentLocale);
    void runExtensionMutation(
      entry.id,
      "install",
      async () => {
        const installed = await transport.install({
          source: {
            type: "catalog",
            id: entry.id,
          },
          ...(starRepository !== undefined ? { starRepository } : {}),
        });
        return { installed };
      },
      {
        resolveFeedback: (refreshed, outcome) =>
          buildInstallFeedback(outcome.installed, refreshed, name),
      },
    );
  };

  const handleInstallMarket = (entry: HostExtensionCatalogEntry) => {
    if (recoveringRef.current || pendingByIdRef.current.has(entry.id)) return;
    const name = resolveLocalizedExtensionText(entry.name, contentLocale);
    const repository = resolveEligibleGitHubRepository(entry.repository);
    if (!repository || !transport.getAutoStar || !transport.setAutoStar) {
      executeCatalogInstall(entry);
      return;
    }
    pendingByIdRef.current.set(entry.id, "install");
    setPendingById(new Map(pendingByIdRef.current));
    void shouldPromptInstallStar(repository).then((prompt) => {
      pendingByIdRef.current.delete(entry.id);
      if (!mountedRef.current) return;
      setPendingById(new Map(pendingByIdRef.current));
      if (prompt) {
        setPendingStarInstall({ kind: "catalog", entry, displayName: name, repository });
        return;
      }
      executeCatalogInstall(entry);
    });
  };

  const handleUpdate = (item: HostExtensionValidItem, entry: HostExtensionCatalogEntry) => {
    const name = hostDisplayName(item, contentLocale, entry);
    void runExtensionMutation(
      item.id,
      "update",
      async () => {
        return transport.update({
          id: item.id,
          expectedDigest: item.digest,
          expectedActivationId: item.activationId,
          expectedVersion: entry.version,
          source: {
            type: "catalog",
            id: entry.id,
          },
        });
      },
      {
        resolveFeedback: (_refreshed, installed) => ({
          tone: "success",
          text: t("extensions.updatedSuccess", {
            name,
            version: installed.manifest.version.replace(/^v/u, ""),
          }),
        }),
      },
    );
  };

  const handleUninstall = (item: HostExtensionListItem) => {
    const name = hostDisplayName(item, contentLocale, catalogById.get(item.id));
    const hasCatalog = catalogById.has(item.id);
    void runExtensionMutation(
      item.id,
      "uninstall",
      async () => {
        await transport.uninstall({ id: item.id });
      },
      {
        successText: t("extensions.uninstalledSuccess", { name }),
        onSuccess: () => {
          if (!hasCatalog && selectedRefCurrent.current?.id === item.id) {
            selectedRefCurrent.current = null;
            setSelectedRef(null);
          }
          setModalFeedback((prev) => (prev?.extensionId === item.id ? null : prev));
        },
      },
    );
  };

  const handleRecover = () => {
    if (recoveringRef.current || pendingByIdRef.current.size > 0 || manualInstallingRef.current)
      return;
    recoveringRef.current = true;
    setRecovering(true);
    setFeedback(null);
    void (async () => {
      try {
        const res = await transport.recover({
          expectedRevision: configRevisionRef.current,
        });
        if (!mountedRef.current) return;
        listRequestTokenRef.current += 1;
        configRevisionRef.current =
          res.state === "saved" ? res.configuration.revision : res.revision;
        await refreshList(undefined, { force: true });
        if (!mountedRef.current) return;
        if (res.state === "revision-conflict") {
          setFeedback({ tone: "warning", text: t("extensions.error.stale") });
          return;
        }
        setFeedback({ tone: "success", text: t("extensions.recover.success") });
        setRecoverOpen(false);
      } catch (cause: unknown) {
        if (!mountedRef.current) return;
        const errorKind = transport.classifyError(cause);
        if (errorKind === "auth-disabled") {
          setListView({ kind: "disabled" });
          setInstallOpen(false);
          selectedRefCurrent.current = null;
          setSelectedRef(null);
          return;
        }
        const message = formatManagementError(cause, t, transport.classifyError);
        if (errorKind === "revision-conflict") {
          void refreshList(undefined, { force: true });
        }
        setFeedback({ tone: "danger", text: t("extensions.actionFailed", { message }) });
      } finally {
        recoveringRef.current = false;
        if (mountedRef.current) setRecovering(false);
      }
    })();
  };

  const executeGitHubInstall = (
    source: Extract<HostExtensionInstallSource, { type: "github" }>,
    starRepository?: boolean,
  ): Promise<boolean> =>
    runManualInstall(
      () =>
        transport.install({
          source,
          ...(starRepository !== undefined ? { starRepository } : {}),
        }),
      {
        resolveFeedback: (installed, refreshed) =>
          buildInstallFeedback(installed, refreshed, source.repository),
        onSuccess: () => {
          setInstallOpen(false);
          setActiveView("installed");
        },
      },
    );

  const handleManualInstall = (request: InstallWebExtensionRequest): Promise<boolean> => {
    if (request.kind === "zip") {
      return runManualInstall(() => transport.uploadZip(request.file), {
        resolveFeedback: (installed, refreshed) =>
          buildInstallFeedback(installed, refreshed, request.file.name),
        onSuccess: () => {
          setInstallOpen(false);
          setActiveView("installed");
        },
      });
    }
    if (request.kind === "github") {
      if (recoveringRef.current || manualInstallingRef.current) return Promise.resolve(false);
      const repository = resolveEligibleGitHubRepository(request.source.repository);
      if (!repository || !transport.getAutoStar || !transport.setAutoStar) {
        return executeGitHubInstall(request.source);
      }
      manualInstallingRef.current = true;
      setManualInstalling(true);
      setInstallError(null);
      return shouldPromptInstallStar(repository).then((prompt) => {
        manualInstallingRef.current = false;
        if (mountedRef.current) setManualInstalling(false);
        if (!mountedRef.current) return false;
        if (!prompt) return executeGitHubInstall(request.source);
        return new Promise<boolean>((resolve) => {
          setPendingStarInstall({
            kind: "github",
            source: request.source,
            displayName: request.source.repository,
            repository,
            resolve,
          });
        });
      });
    }
    return runManualInstall(
      () =>
        transport.install({
          source: { type: "localDir", localDir: request.localDir },
        }),
      {
        resolveFeedback: (installed, refreshed) =>
          buildInstallFeedback(installed, refreshed, request.localDir),
        onSuccess: () => {
          setInstallOpen(false);
          setActiveView("installed");
        },
      },
    );
  };

  const handleDismissStarPrompt = () => {
    const target = pendingStarInstallRef.current;
    setPendingStarInstall(null);
    if (target?.kind === "github") target.resolve(false);
  };

  const handleConfirmStarPrompt = async ({
    star,
    remember,
  }: {
    readonly star: boolean;
    readonly remember: boolean;
  }): Promise<void> => {
    const target = pendingStarInstallRef.current;
    if (!target) return;
    if (remember && transport.setAutoStar) {
      await transport.setAutoStar({ enabled: star });
    }
    if (!mountedRef.current) return;
    setPendingStarInstall(null);
    if (target.kind === "catalog") {
      executeCatalogInstall(target.entry, star);
    } else {
      void executeGitHubInstall(target.source, star).then(target.resolve);
    }
  };

  const handleRefreshAll = () => {
    if (recovering) return;
    setFeedback(null);
    void refreshList(undefined, { force: true });
    if (canCatalog && !market.loading) void refreshMarket(true);
  };

  const handleOpenPage = (item: HostExtensionValidItem) => {
    if (adapter.openPage) {
      adapter.openPage(item, catalogById.get(item.id));
    } else {
      selectPage?.(item);
    }
  };
  const supportsOpenPage = Boolean(adapter.openPage || selectPage);

  if (selectedPage !== null && renderStandalonePage) {
    return (
      <div className={css.standalone} data-web-extensions data-page-open={selectedPage.id}>
        {renderStandalonePage(selectedPage, catalogById.get(selectedPage.id)?.icon)}
      </div>
    );
  }

  const canMutate = listView.kind === "ready";
  const filterActive = capabilityFilter !== "all";
  const sortActive = sortMode !== "recommended";

  const renderMarketCard = (entry: HostExtensionCatalogEntry, layout: "featured" | "row") => {
    const displayName = resolveLocalizedExtensionText(entry.name, contentLocale);
    const description = resolveOptionalLocalizedText(entry.description, contentLocale);
    const installed = installedById.get(entry.id);
    const validInstalled = installed?.state === "valid" ? installed : undefined;
    const updateAvailable = hasHostCatalogUpdate(installed, entry);
    const hostOperation = validInstalled?.operation;
    const isHostUpdating = hostOperation?.state === "updating";
    const isHostUpdateFailed = hostOperation?.state === "failed";
    const entryAction = pendingById.get(entry.id) ?? (isHostUpdating ? "update" : null);
    const isEntryBusy = entryAction !== null;
    const isInstalling = entryAction === "install";
    const isUpdating = entryAction === "update";
    const controlsDisabled = isEntryBusy || recovering || !canMutate || !canInstall;
    const desktopOnly = entry.targets.includes("desktop") && !entry.targets.includes("web");
    const webOnly = entry.targets.includes("web") && !entry.targets.includes("desktop");
    const incompatiblePlatformLabel =
      hostKind === "web"
        ? desktopOnly
          ? t("extensions.platform.desktopOnlyShort")
          : undefined
        : webOnly
          ? t("extensions.platform.webOnlyShort")
          : undefined;
    const incompatiblePlatformTarget = hostKind === "web" ? "desktop" : "web";
    const marketIconUrl = media.resolveIconSync(installed, entry);
    const loadMarketIcon =
      !marketIconUrl && media.loadCatalogIcon ? () => media.loadCatalogIcon!(entry) : undefined;
    const loadMarketIconKey = loadMarketIcon ? `${entry.id}@${entry.version}` : undefined;
    const installState = !installed
      ? "available"
      : updateAvailable && validInstalled
        ? "update"
        : installed.enabled
          ? "installed"
          : "installed-disabled";

    const actionButton =
      installState === "available" ? (
        <button
          type="button"
          className={css.quietInstallButton}
          data-action="install"
          disabled={controlsDisabled}
          aria-busy={isInstalling}
          onClick={() => handleInstallMarket(entry)}
        >
          {t(isInstalling ? "extensions.installing" : "extensions.install")}
        </button>
      ) : installState === "update" && validInstalled ? (
        <button
          type="button"
          className={css.updateButton}
          data-action="update"
          disabled={controlsDisabled}
          aria-busy={isUpdating}
          title={t("extensions.updateToVersion", { version: entry.version.replace(/^v/u, "") })}
          onClick={() => handleUpdate(validInstalled, entry)}
        >
          {!isUpdating && <UpdateArrowIcon />}
          <span>
            {t(
              isUpdating
                ? "extensions.updating"
                : isHostUpdateFailed
                  ? "extensions.retryUpdate"
                  : "extensions.update",
            )}
          </span>
        </button>
      ) : installState === "installed-disabled" ? (
        <button
          type="button"
          className={css.installedDisabledButton}
          data-action="installed-disabled"
          disabled={isEntryBusy || recovering}
          title={t("extensions.installedDisabledBadge")}
          aria-label={t("extensions.installedDisabledBadge")}
          onClick={() => {
            setModalFeedback(null);
            setSelectedRef({ kind: "market", id: entry.id });
          }}
        >
          <span className={css.installedOffDot} aria-hidden="true" />
          <span>{t("extensions.installedDisabledBadge")}</span>
        </button>
      ) : (
        <button
          type="button"
          className={layout === "featured" ? css.featuredInstalledButton : css.installedButton}
          data-action="installed"
          disabled={isEntryBusy || recovering}
          title={t("extensions.installedBadge")}
          aria-label={t("extensions.installedBadge")}
          onClick={() => {
            setModalFeedback(null);
            setSelectedRef({ kind: "market", id: entry.id });
          }}
        >
          <InstalledCheckIcon />
          {layout !== "featured" && <span>{t("extensions.installedBadge")}</span>}
        </button>
      );

    const marketStatusDot = isHostUpdateFailed
      ? { tone: "danger" as const, label: t("extensions.state.error") }
      : installState === "update" && installed && !installed.enabled
        ? { tone: "neutral" as const, label: t("extensions.installedDisabledBadge") }
        : undefined;
    const marketAttention =
      isHostUpdateFailed && hostOperation?.state === "failed"
        ? {
            tone: "danger" as const,
            text: formatHostExtensionOperationError(hostOperation, t),
          }
        : undefined;
    const deprecation = resolveExtensionDeprecation(entry, catalogById, contentLocale, t);

    return (
      <WebExtensionCard
        key={entry.id}
        cardKey={`market:${entry.id}`}
        extensionId={entry.id}
        cardKind="market"
        layout={layout}
        installState={installState}
        displayName={displayName}
        description={description}
        iconUrl={marketIconUrl}
        loadIcon={loadMarketIcon}
        loadIconKey={loadMarketIconKey}
        author={entry.author}
        version={
          updateAvailable && validInstalled ? validInstalled.manifest.version : entry.version
        }
        downloads={entry.downloads}
        likes={market.likes[entry.id] ?? entry.likes ?? 0}
        myLikes={market.myLikes[entry.id] ?? 0}
        onLike={canLike ? () => handleLikeExtension(entry.id) : undefined}
        trustTier={entry.trustTier}
        categories={entry.categories}
        statusDot={marketStatusDot}
        update={
          updateAvailable && validInstalled
            ? {
                version: entry.version,
                label: t("extensions.updateVersionCue", {
                  version: entry.version.replace(/^v/u, ""),
                }),
              }
            : undefined
        }
        incompatiblePlatformLabel={incompatiblePlatformLabel}
        incompatiblePlatformTarget={incompatiblePlatformTarget}
        attention={marketAttention}
        deprecated={deprecation !== null}
        deprecationBadge={
          deprecation ? { kind: deprecation.kind, label: deprecation.badgeLabel } : undefined
        }
        deprecationReason={
          deprecation ? (deprecation.reasonText ?? deprecation.installedNoticeText) : undefined
        }
        deprecationAction={
          deprecation?.replacementEntry
            ? {
                label: t("extensions.deprecation.viewReplacement", {
                  name: deprecation.replacementName ?? deprecation.replacementEntry.id,
                }),
                onSelect: () => {
                  setModalFeedback(null);
                  setSelectedRef({ kind: "market", id: deprecation.replacementEntry!.id });
                },
              }
            : undefined
        }
        busy={isEntryBusy}
        contentLocale={contentLocale}
        t={t}
        actionControl={actionButton}
        onOpenDetails={() => {
          setModalFeedback(null);
          setSelectedRef({ kind: "market", id: entry.id });
        }}
      />
    );
  };

  const renderInstalledCard = (item: HostExtensionListItem) => {
    const catalogEntry = catalogById.get(item.id);
    const validItem = item.state === "valid" ? item : undefined;
    const displayName = hostDisplayName(item, contentLocale, catalogEntry);
    const description = hostDescription(item, contentLocale, catalogEntry);
    const hostOperation = validItem?.operation;
    const isHostUpdating = hostOperation?.state === "updating";
    const isHostUpdateFailed = hostOperation?.state === "failed";
    const itemAction = pendingById.get(item.id) ?? (isHostUpdating ? "update" : null);
    const isItemBusy = itemAction !== null;
    const isUpdating = itemAction === "update";
    const controlsDisabled = isItemBusy || recovering;
    const blocked = isHostToggleBlocked(item);
    const targets = itemTargets(item);
    const desktopOnly = targets.includes("desktop") && !targets.includes("web");
    const webOnly = targets.includes("web") && !targets.includes("desktop");
    const incompatiblePlatformLabel =
      hostKind === "web"
        ? desktopOnly
          ? t("extensions.platform.desktopOnlyShort")
          : undefined
        : webOnly
          ? t("extensions.platform.webOnlyShort")
          : undefined;
    const incompatiblePlatformTarget = hostKind === "web" ? "desktop" : "web";
    const installedIconUrl = media.resolveIconSync(item, catalogEntry);
    const loadInstalledIcon =
      !installedIconUrl && catalogEntry && media.loadCatalogIcon
        ? () => media.loadCatalogIcon!(catalogEntry)
        : undefined;
    const loadInstalledIconKey =
      loadInstalledIcon && catalogEntry ? `${catalogEntry.id}@${catalogEntry.version}` : undefined;

    const statusDot =
      item.state !== "valid"
        ? { tone: "danger" as const, label: t("extensions.state.error") }
        : item.backendState === "failed"
          ? { tone: "danger" as const, label: t("extensions.backend.failed") }
          : isHostUpdateFailed
            ? { tone: "danger" as const, label: t("extensions.state.error") }
            : item.desktopConflictWith
              ? { tone: "warning" as const, label: t("extensions.state.conflict") }
              : undefined;

    const attention =
      item.state !== "valid"
        ? {
            tone: item.state === "incompatible" ? ("warning" as const) : ("danger" as const),
            text: item.error || t("extensions.manifestMissing"),
          }
        : item.backendState === "failed"
          ? {
              tone: "danger" as const,
              text: item.backendError || t("extensions.backendFailedNotice"),
            }
          : hostOperation?.state === "failed"
            ? {
                tone: "danger" as const,
                text: formatHostExtensionOperationError(hostOperation, t),
              }
            : item.desktopConflictWith
              ? {
                  tone: "warning" as const,
                  text: t("extensions.desktopConflictNotice", {
                    other: item.desktopConflictWith,
                  }),
                }
              : undefined;

    const canOpenPage = Boolean(
      supportsOpenPage && validItem && validItem.enabled && validItem.manifest.page,
    );
    const stateBadge =
      item.state === "valid" && !item.enabled && !statusDot
        ? { tone: "neutral" as const, label: t("extensions.disabled") }
        : undefined;
    const deprecation = resolveExtensionDeprecation(catalogEntry, catalogById, contentLocale, t);

    return (
      <WebExtensionCard
        key={item.id}
        cardKey={`host:${item.id}`}
        extensionId={item.id}
        cardKind="installed"
        layout="row"
        displayName={displayName}
        description={description}
        iconUrl={installedIconUrl}
        loadIcon={loadInstalledIcon}
        loadIconKey={loadInstalledIconKey}
        author={validItem?.manifest.author ?? catalogEntry?.author}
        version={validItem?.manifest.version}
        downloads={catalogEntry?.downloads}
        likes={catalogEntry ? (market.likes[item.id] ?? catalogEntry.likes ?? 0) : undefined}
        myLikes={catalogEntry ? (market.myLikes[item.id] ?? 0) : undefined}
        onLike={catalogEntry && canLike ? () => handleLikeExtension(item.id) : undefined}
        trustTier={catalogEntry?.trustTier}
        categories={validItem?.manifest.categories ?? catalogEntry?.categories}
        incompatiblePlatformLabel={incompatiblePlatformLabel}
        incompatiblePlatformTarget={incompatiblePlatformTarget}
        statusDot={statusDot}
        stateBadge={stateBadge}
        deprecationBadge={
          deprecation ? { kind: deprecation.kind, label: deprecation.badgeLabel } : undefined
        }
        deprecationNotice={
          deprecation
            ? {
                text: deprecation.installedNoticeText,
                ...(deprecation.replacementEntry
                  ? {
                      actionLabel: t("extensions.deprecation.viewReplacement", {
                        name: deprecation.replacementName ?? deprecation.replacementEntry.id,
                      }),
                      onAction: () => {
                        setModalFeedback(null);
                        setSelectedRef({ kind: "market", id: deprecation.replacementEntry!.id });
                      },
                    }
                  : {}),
              }
            : undefined
        }
        update={
          validItem && catalogEntry && hasHostCatalogUpdate(validItem, catalogEntry)
            ? {
                version: catalogEntry.version,
                label: t("extensions.updateVersionCue", {
                  version: catalogEntry.version.replace(/^v/u, ""),
                }),
                action: (
                  <button
                    type="button"
                    className={css.inlineUpdateButton}
                    data-action="update-extension"
                    disabled={controlsDisabled || !canInstall}
                    aria-busy={isUpdating}
                    title={t("extensions.updateToVersion", {
                      version: catalogEntry.version.replace(/^v/u, ""),
                    })}
                    onClick={() => handleUpdate(validItem, catalogEntry)}
                  >
                    {!isUpdating && <UpdateArrowIcon />}
                    <span>
                      {t(
                        isUpdating
                          ? "extensions.updating"
                          : isHostUpdateFailed
                            ? "extensions.retryUpdate"
                            : "extensions.update",
                      )}
                    </span>
                  </button>
                ),
              }
            : undefined
        }
        attention={attention}
        busy={isItemBusy}
        contentLocale={contentLocale}
        t={t}
        secondaryAction={
          canOpenPage && validItem ? (
            <button
              type="button"
              className={css.openPageButton}
              data-action="open-page"
              data-extension-id={validItem.id}
              disabled={controlsDisabled}
              onClick={() => handleOpenPage(validItem)}
            >
              {t("extensions.page.open")}
            </button>
          ) : undefined
        }
        actionControl={
          <Switch
            label={displayName}
            checked={item.enabled}
            disabled={controlsDisabled || blocked}
            title={blocked ? t("extensions.toggleBlockedInvalid") : undefined}
            onChange={(next) => handleToggle(item, next)}
          />
        }
        onOpenDetails={() => {
          setModalFeedback(null);
          setSelectedRef({ kind: "installed", id: item.id });
        }}
      />
    );
  };

  return (
    <div
      className={css.page}
      data-web-extensions
      data-has-page-tabs={hasPageTabs ? "true" : undefined}
    >
      {/* Clean editorial header: title + 1-line subtitle on left; direct Create & Import actions on right */}
      <header className={css.heroHeader}>
        {!hasPageTabs && <h1 className={css.title}>{t("extensions.center")}</h1>}
        <p className={css.subtitle}>{t("extensions.subtitle")}</p>
        {listView.kind !== "disabled" && (
          <div className={css.heroActions}>
            <button
              type="button"
              className={css.createHeaderButton}
              data-action="open-create"
              disabled={recovering}
              onClick={() => setCreateOpen(true)}
            >
              <IconSparkleRegular size={13} />
              <span>{t("extensions.create.button")}</span>
            </button>
            <button
              type="button"
              className={css.importHeaderButton}
              data-action="open-import"
              disabled={!canMutate || !canInstall || recovering || manualInstalling}
              onClick={() => {
                setInstallError(null);
                setInstallOpen(true);
              }}
            >
              <UploadArrowIcon />
              <span>{t("extensions.add")}</span>
            </button>
          </div>
        )}
        {onClose !== undefined && (
          <div className={css.closeSlot}>
            <PanelCloseButton label={t("close")} onClose={onClose} />
          </div>
        )}
      </header>

      {/* Single sticky bar: All + Installed | categories on left; Search + Filter + More on right */}
      {listView.kind !== "disabled" && (
        <div className={css.stickyBar}>
          <nav className={css.navTabs} role="tablist" aria-label={t("extensions.tabListLabel")}>
            <button
              type="button"
              role="tab"
              className={css.navTab}
              aria-selected={activeView === "all"}
              onClick={() => setActiveView("all")}
            >
              {t("extensions.tabAll")}
            </button>
            <button
              type="button"
              role="tab"
              className={`${css.navTab} ${css.navTabInstalled}`}
              aria-selected={activeView === "installed"}
              aria-description={
                hasInstalledUpdates ? t("extensions.installedUpdatesAvailable") : undefined
              }
              onClick={() => setActiveView("installed")}
            >
              <span>
                {listView.kind === "ready"
                  ? t("extensions.tabInstalled", { count: String(extensions.length) })
                  : t("extensions.installed")}
              </span>
              {hasInstalledUpdates && <span className={css.tabUpdateDot} aria-hidden="true" />}
            </button>
            {availableCategories.length > 0 && (
              <span className={css.navDivider} aria-hidden="true" />
            )}
            {availableCategories.map((cat) => (
              <button
                key={cat}
                type="button"
                role="tab"
                className={css.navTab}
                aria-selected={activeView === cat}
                onClick={() => setActiveView(cat)}
              >
                {categoryLabelForLocale(cat, contentLocale)}
              </button>
            ))}
          </nav>

          <div className={css.barActions}>
            <div className={css.searchBox}>
              <span className={css.searchIcon} aria-hidden="true">
                <IconSearchOutlineRegular size={13} />
              </span>
              <input
                type="search"
                className={css.searchInput}
                value={searchQuery}
                placeholder={t("extensions.searchPlaceholder")}
                aria-label={t("extensions.searchLabel")}
                onChange={(event) => setSearchQuery(event.currentTarget.value)}
              />
              {searchQuery !== "" && (
                <button
                  type="button"
                  className={css.searchClear}
                  aria-label={t("extensions.clearSearch")}
                  title={t("extensions.clearSearch")}
                  onClick={() => setSearchQuery("")}
                >
                  <IconCloseOutlineRegular size={12} />
                </button>
              )}
            </div>

            {/* Marketplace sort selector */}
            {!isInstalledView && (
              <div ref={sortWrapRef} className={css.menuAnchor}>
                <button
                  type="button"
                  className={css.filterButton}
                  data-action="sort-menu"
                  data-sort-mode={sortMode}
                  data-active={sortActive ? "true" : undefined}
                  aria-haspopup="menu"
                  aria-expanded={sortMenuOpen}
                  aria-label={t("extensions.sort.label")}
                  title={t("extensions.sort.label")}
                  onClick={() => {
                    setFilterMenuOpen(false);
                    setMoreMenuOpen(false);
                    setSortMenuOpen((open) => !open);
                  }}
                >
                  <SortArrowsIcon />
                  <span>{sortModeLabel(sortMode, t)}</span>
                  {sortActive && <span className={css.filterActiveDot} aria-hidden="true" />}
                  <IconChevronDownOutlineRegular size={11} />
                </button>

                {sortMenuOpen && (
                  <div
                    className={`${css.menu} ${css.menuCompact}`}
                    role="menu"
                    aria-label={t("extensions.sort.label")}
                    data-sort-options
                  >
                    {SORT_MODE_ORDER.map((mode) => {
                      const selected = sortMode === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          data-sort-option={mode}
                          className={`${css.menuItem} ${css.menuItemRadio}`}
                          onClick={() => {
                            setSortMode(mode);
                            setMarket((prev) =>
                              prev.rankingLikes === prev.likes
                                ? prev
                                : { ...prev, rankingLikes: prev.likes },
                            );
                            setSortMenuOpen(false);
                          }}
                        >
                          <span>{sortModeLabel(mode, t)}</span>
                          {selected && (
                            <span className={css.menuCheck} aria-hidden="true">
                              <IconCheckOutlineRegular size={13} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Technical capability & platform filter popover */}
            <div ref={filterWrapRef} className={css.menuAnchor}>
              <button
                type="button"
                className={css.filterButton}
                data-active={filterActive ? "true" : undefined}
                aria-haspopup="menu"
                aria-expanded={filterMenuOpen}
                aria-label={t("extensions.filter.label")}
                title={t("extensions.filter.label")}
                onClick={() => {
                  setSortMenuOpen(false);
                  setMoreMenuOpen(false);
                  setFilterMenuOpen((open) => !open);
                }}
              >
                <SlidersIcon />
                <span>
                  {filterActive
                    ? capabilityFilterLabel(capabilityFilter, t)
                    : t("extensions.filterButton")}
                </span>
                {filterActive && <span className={css.filterActiveDot} aria-hidden="true" />}
                <IconChevronDownOutlineRegular size={11} />
              </button>

              {filterMenuOpen && (
                <div
                  className={`${css.menu} ${css.menuCompact}`}
                  role="menu"
                  aria-label={t("extensions.filter.label")}
                  data-capability-filters
                >
                  {CAPABILITY_FILTER_ORDER.map((filter) => {
                    const selected = capabilityFilter === filter;
                    return (
                      <button
                        key={filter}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        data-capability-filter={filter}
                        className={`${css.menuItem} ${css.menuItemRadio}`}
                        onClick={() => {
                          setCapabilityFilter(filter);
                          setFilterMenuOpen(false);
                        }}
                      >
                        <span>{capabilityFilterLabel(filter, t)}</span>
                        {selected && (
                          <span className={css.menuCheck} aria-hidden="true">
                            <IconCheckOutlineRegular size={13} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Quiet More ("...") menu: language, refresh, recover, legacy recovery */}
            <div ref={moreWrapRef} className={`${css.menuAnchor} ${css.moreMenuAnchor}`}>
              <button
                type="button"
                className={css.iconButton}
                data-action="more-menu"
                aria-label={t("extensions.moreActions")}
                title={t("extensions.moreActions")}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                disabled={recovering}
                onClick={() => {
                  setSortMenuOpen(false);
                  setFilterMenuOpen(false);
                  setMoreMenuOpen((open) => !open);
                }}
              >
                <IconEllipsisOutlineRegular size={16} />
              </button>

              {moreMenuOpen && (
                <div className={css.menu} role="menu" aria-label={t("extensions.moreActions")}>
                  <div className={css.menuHeading}>{t("extensions.languageMenuLabel")}</div>
                  {(
                    [
                      ["system", t("extensions.contentLocaleFollowSystem")],
                      ["zh-CN", t("extensions.contentLocaleZh")],
                      ["en", t("extensions.contentLocaleEn")],
                    ] as const
                  ).map(([value, label]) => {
                    const selected = contentLocalePref === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className={`${css.menuItem} ${css.menuItemRadio}`}
                        onClick={() => {
                          selectContentLocale(value);
                          setMoreMenuOpen(false);
                        }}
                      >
                        <span>{label}</span>
                        {selected && (
                          <span className={css.menuCheck} aria-hidden="true">
                            <IconCheckOutlineRegular size={13} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                  <div className={css.menuDivider} role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    disabled={recovering || market.loading}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      handleRefreshAll();
                    }}
                  >
                    <IconRefreshOutlineRegular size={13} />
                    <span>{t("extensions.refreshMarket")}</span>
                  </button>
                  {canMutate && (
                    <>
                      <div className={css.menuDivider} role="separator" />
                      <button
                        type="button"
                        role="menuitem"
                        className={`${css.menuItem} ${css.menuItemDanger}`}
                        disabled={hasPendingTasks}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          setRecoverOpen(true);
                        }}
                      >
                        {t("extensions.recover.action")}
                      </button>
                    </>
                  )}
                  {(adapter.extraMenuActions ?? []).map((extra) => (
                    <div key={extra.id}>
                      {extra.dividerBefore && <div className={css.menuDivider} role="separator" />}
                      {extra.kind === "link" ? (
                        <a
                          className={css.menuItem}
                          role="menuitem"
                          href={extra.href}
                          onClick={() => setMoreMenuOpen(false)}
                        >
                          {extra.sublabel ? (
                            <span className={css.menuItemCopy}>
                              <span>{extra.label}</span>
                              <code className={css.menuItemSub}>{extra.sublabel}</code>
                            </span>
                          ) : (
                            extra.label
                          )}
                        </a>
                      ) : (
                        <button
                          type="button"
                          role="menuitem"
                          className={css.menuItem}
                          data-extra-menu-action={extra.id}
                          onClick={() => {
                            setMoreMenuOpen(false);
                            void Promise.resolve(extra.onSelect()).then(
                              (result) => {
                                if (result && mountedRef.current) setFeedback(result);
                              },
                              () => {
                                // Action callback handles its own failure feedback.
                              },
                            );
                          }}
                        >
                          {extra.sublabel ? (
                            <span className={css.menuItemCopy}>
                              <span>{extra.label}</span>
                              <code className={css.menuItemSub}>{extra.sublabel}</code>
                            </span>
                          ) : (
                            extra.label
                          )}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Auth / Host unavailable states */}
      {listView.kind === "disabled" ? (
        <div className={css.emptyCard} data-web-extensions-notice="disabled">
          <div className={css.emptyCopy}>
            <p className={css.emptyDesc}>{t("extensions.authDisabled")}</p>
          </div>
        </div>
      ) : listView.kind === "unavailable" && (isInstalledView || !canCatalog) ? (
        <div className={css.emptyCard} data-web-extensions-notice="unavailable">
          <div className={css.emptyCopy}>
            <p className={css.emptyDesc}>{t("extensions.unavailable")}</p>
          </div>
          <Button variant="outline" size="sm" onClick={handleRefreshAll}>
            {t("extensions.retry")}
          </Button>
        </div>
      ) : listView.kind === "failed" && isInstalledView ? (
        <div className={css.banner} data-tone="danger" role="alert">
          <span>{t("extensions.loadFailed", { message: listView.message })}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refreshList(undefined, { force: true })}
          >
            {t("extensions.retry")}
          </Button>
        </div>
      ) : (
        <>
          {/* Host diagnostics banner */}
          {diagnostics.length > 0 && (
            <div className={css.banner} data-tone="warning" role="status">
              <span>{diagnostics.join(" · ")}</span>
            </div>
          )}

          {/* Action feedback banner */}
          {feedback !== null && (
            <div
              className={css.banner}
              data-tone={feedback.tone}
              role={feedback.tone === "success" ? "status" : "alert"}
            >
              <span>{feedback.text}</span>
              <button
                type="button"
                className={css.bannerClose}
                aria-label={t("extensions.close")}
                onClick={() => setFeedback(null)}
              >
                <IconCloseOutlineRegular size={12} />
              </button>
            </div>
          )}

          {isInstalledView ? (
            listView.kind === "loading" ? (
              <InstalledSkeleton />
            ) : extensions.length === 0 ? (
              <div className={css.emptyCard}>
                <div className={css.emptyCopy}>
                  <h3 className={css.emptyTitle}>{t("extensions.empty")}</h3>
                  <p className={css.emptyDesc}>{t("extensions.emptyHint")}</p>
                </div>
                <div className={css.emptyActions}>
                  <Button variant="primary" size="sm" onClick={() => setActiveView("all")}>
                    {t("extensions.goToMarket")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!canMutate || !canInstall || recovering || manualInstalling}
                    onClick={() => {
                      setInstallError(null);
                      setInstallOpen(true);
                    }}
                  >
                    {t("extensions.add")}
                  </Button>
                </div>
              </div>
            ) : groupedInstalled.length === 0 ? (
              <div className={css.emptyCard}>
                <div className={css.emptyCopy}>
                  <h3 className={css.emptyTitle}>{t("extensions.noMatchesTitle")}</h3>
                  <p className={css.emptyDesc}>{t("extensions.noMatchesDescription")}</p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setSearchQuery("");
                    setCapabilityFilter("all");
                  }}
                >
                  {t("extensions.clearFilters")}
                </Button>
              </div>
            ) : (
              <div className={css.sections}>
                {groupedInstalled.map((group) => (
                  <section key={group.id} className={css.section} data-extension-group={group.id}>
                    <h2 className={css.sectionTitle}>
                      <span>
                        {group.id === "attention"
                          ? t("extensions.group.attention")
                          : t("extensions.section.installed")}
                      </span>
                      <span className={css.sectionCount}>{group.items.length}</span>
                    </h2>
                    <div className={css.rowGrid}>
                      {group.items.map((item) => renderInstalledCard(item))}
                    </div>
                  </section>
                ))}
              </div>
            )
          ) : (
            <div className={css.marketBody}>
              {market.error !== null && market.entries.length > 0 && (
                <div className={css.marketNotice} role="status" data-market-stale="true">
                  <div className={css.marketNoticeCopy}>
                    <IconInfoOutlineRegular size={14} className={css.marketNoticeIcon} />
                    <span>{t("extensions.marketStaleNotice")}</span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={market.loading}
                    onClick={() => void refreshMarket(true)}
                  >
                    {t("extensions.retry")}
                  </Button>
                </div>
              )}

              {!market.loaded && (market.loading || market.error === null) ? (
                <MarketSkeleton />
              ) : market.error !== null && market.entries.length === 0 ? (
                <div className={css.emptyCard} role="alert">
                  <div className={css.emptyCopy}>
                    <h3 className={css.emptyTitle}>
                      {t("extensions.marketLoadFailed", {
                        message: formatManagementError(
                          market.error.cause,
                          t,
                          transport.classifyError,
                        ),
                      })}
                    </h3>
                    <p className={css.emptyDesc}>{t("extensions.marketEmptyDescription")}</p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={market.loading}
                    onClick={() => void refreshMarket(true)}
                  >
                    {t("extensions.retry")}
                  </Button>
                </div>
              ) : market.entries.length === 0 ? (
                <div className={css.emptyCard}>
                  <div className={css.emptyCopy}>
                    <h3 className={css.emptyTitle}>{t("extensions.marketEmptyTitle")}</h3>
                    <p className={css.emptyDesc}>{t("extensions.marketEmptyDescription")}</p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={market.loading}
                    onClick={() => void refreshMarket(true)}
                  >
                    {t("extensions.refresh")}
                  </Button>
                </div>
              ) : filteredMarket.length === 0 ? (
                <div className={css.emptyCard}>
                  <div className={css.emptyCopy}>
                    <h3 className={css.emptyTitle}>{t("extensions.noMatchesTitle")}</h3>
                    <p className={css.emptyDesc}>{t("extensions.noMatchesDescription")}</p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSearchQuery("");
                      setCapabilityFilter("all");
                      setActiveView("all");
                    }}
                  >
                    {t("extensions.clearFilters")}
                  </Button>
                </div>
              ) : (
                <div className={css.sections}>
                  {featuredEntries.length > 0 && (
                    <section className={css.section} data-market-section="featured">
                      <h2 className={css.sectionTitle}>
                        <span>{t("extensions.section.featured")}</span>
                        <span className={css.sectionCount}>{featuredEntries.length}</span>
                      </h2>
                      <div className={css.featuredGrid}>
                        {featuredEntries.map((entry) => renderMarketCard(entry, "featured"))}
                      </div>
                    </section>
                  )}

                  {communityEntries.length > 0 && (
                    <section className={css.section} data-market-section="community">
                      <h2 className={css.sectionTitle}>
                        <span>
                          {selectedCategory !== null
                            ? categoryLabelForLocale(selectedCategory, contentLocale)
                            : t("extensions.section.community")}
                        </span>
                        <span className={css.sectionCount}>{communityEntries.length}</span>
                      </h2>
                      <div className={css.rowGrid}>
                        {communityEntries.map((entry) => renderMarketCard(entry, "row"))}
                      </div>
                    </section>
                  )}

                  {archivedEntries.length > 0 && (
                    <section
                      className={css.archivedSection}
                      data-market-section="archived"
                      data-archived-expanded={isArchivedOpen ? "true" : undefined}
                    >
                      <button
                        type="button"
                        className={css.archivedToggle}
                        aria-expanded={isArchivedOpen}
                        data-action="toggle-archived"
                        onClick={() => setArchivedExpanded((open) => !open)}
                      >
                        <div className={css.archivedHeaderLeft}>
                          <span className={css.archivedIcon} aria-hidden="true">
                            <ArchiveBoxIcon />
                          </span>
                          <div className={css.archivedHeaderCopy}>
                            <div className={css.archivedTitleRow}>
                              <span className={css.archivedTitle}>
                                {t("extensions.archived.title")}
                              </span>
                              <span className={css.archivedCount}>{archivedEntries.length}</span>
                            </div>
                            <p className={css.archivedSubtitle}>
                              {normalizedQuery !== ""
                                ? t("extensions.archived.searchHint", {
                                    count: String(archivedEntries.length),
                                  })
                                : t("extensions.archived.subtitle")}
                            </p>
                          </div>
                        </div>
                        <span
                          className={css.archivedChevron}
                          data-expanded={isArchivedOpen ? "true" : undefined}
                          aria-hidden="true"
                        >
                          <IconChevronDownOutlineRegular size={14} />
                        </span>
                      </button>

                      {isArchivedOpen && (
                        <div className={css.archivedBody} data-archived-body>
                          <div className={css.rowGrid}>
                            {archivedEntries.map((entry) => renderMarketCard(entry, "row"))}
                          </div>
                        </div>
                      )}
                    </section>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}

      <InstallWebExtensionDialog
        t={t}
        open={installOpen}
        busy={manualInstalling}
        error={installError}
        defaultMode={adapter.defaultImportTab ?? "zip"}
        onClose={() => setInstallOpen(false)}
        onInstall={handleManualInstall}
      />

      <CreateWebExtensionDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        contentLocale={contentLocale}
      />

      <WebExtensionDetailModal
        open={detailTarget !== null}
        target={detailTarget}
        pendingAction={
          selectedRef
            ? (pendingById.get(selectedRef.id) ??
              (detailTarget?.item?.state === "valid" &&
              detailTarget.item.operation?.state === "updating"
                ? "update"
                : null))
            : null
        }
        globalBusy={recovering}
        feedback={
          modalFeedback && selectedRef && modalFeedback.extensionId === selectedRef.id
            ? modalFeedback
            : detailTarget?.item?.state === "valid" &&
                detailTarget.item.operation?.state === "failed"
              ? {
                  tone: "danger",
                  text: formatHostExtensionOperationError(detailTarget.item.operation, t),
                }
              : null
        }
        locale={contentLocale}
        host={hostKind}
        transport={transport}
        media={media}
        canInstall={canInstall}
        canUninstall={canUninstall}
        hasCustomSettingsPage={adapter.hasCustomSettingsPage}
        onOpenCustomSettingsPage={adapter.openCustomSettingsPage}
        onSettingsSaved={adapter.onSettingsSaved}
        t={t}
        onClose={() => {
          setSelectedRef(null);
          setModalFeedback(null);
        }}
        onToggle={(item, enabled) => handleToggle(item, enabled)}
        onInstallMarket={(entry) => handleInstallMarket(entry)}
        onUpdate={(item, entry) => handleUpdate(item, entry)}
        onUninstall={handleUninstall}
        onOpenPage={supportsOpenPage ? handleOpenPage : undefined}
        likes={
          detailTarget?.catalog
            ? (market.likes[detailTarget.catalog.id] ?? detailTarget.catalog.likes ?? 0)
            : undefined
        }
        myLikes={detailTarget?.catalog ? (market.myLikes[detailTarget.catalog.id] ?? 0) : undefined}
        onLike={detailTarget?.catalog && canLike ? handleLikeExtension : undefined}
        catalogById={catalogById}
        onSelectExtension={(id) => {
          setModalFeedback(null);
          setSelectedRef({ kind: "market", id });
        }}
      />

      <ExtensionInstallStarModal
        t={t}
        target={
          pendingStarInstall
            ? {
                displayName: pendingStarInstall.displayName,
                repository: pendingStarInstall.repository,
              }
            : null
        }
        onClose={handleDismissStarPrompt}
        onChoose={handleConfirmStarPrompt}
      />

      <ExtensionStarBackfillCard
        t={t}
        count={starBackfillCount}
        onShown={handleStarBackfillShown}
        onClose={() => setStarBackfillCount(0)}
        onStar={handleStarBackfill}
      />

      <Modal
        open={recoverOpen}
        onClose={() => {
          if (!recovering) setRecoverOpen(false);
        }}
        title={t("extensions.recover.title")}
        closeLabel={t("extensions.close")}
        className={css.recoverDialog}
        footer={
          <div className={css.recoverFooter}>
            <Button variant="outline" disabled={recovering} onClick={() => setRecoverOpen(false)}>
              {t("extensions.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={hasPendingTasks}
              aria-busy={recovering}
              onClick={handleRecover}
            >
              {t(recovering ? "extensions.recover.running" : "extensions.recover.confirm")}
            </Button>
          </div>
        }
      >
        <p className={css.recoverBody}>{t("extensions.recover.description")}</p>
      </Modal>
    </div>
  );
}
