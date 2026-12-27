/** Main-column global Artifacts library with virtualized list, trash retention, and inline viewer. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Alert02Icon, Delete02Icon } from "@hugeicons/core-free-icons";
import {
  ARTIFACT_DEFAULT_LIST_LIMIT,
  ARTIFACT_TRASH_RETENTION_DAYS,
  type ArtifactKind,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  BottomSheet,
  Button,
  RiskConfirmation,
  SearchField,
  SegmentedTabs,
  Skeleton,
  Toast,
  UiIcon,
  type SegmentedTab,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { PanelCloseButton } from "../../PanelCloseButton.tsx";
import { listArtifacts, purgeDeletedArtifact, restoreDeletedArtifact } from "../artifacts-api.ts";
import { artifactsStore } from "../artifacts-store.ts";
import { ArtifactViewer } from "../viewer/ArtifactViewer.tsx";
import { ArtifactLibraryRow } from "./ArtifactLibraryRow.tsx";
import css from "./ArtifactsLibraryPage.module.css";

export interface ArtifactsLibraryPageFace {
  readonly onClose?: (() => void) | undefined;
}

export type ArtifactsLibraryPageProps = ArtifactsLibraryPageFace &
  PropsLocale<"codexhostArtifacts">;

type LibraryKindTab = "all" | ArtifactKind;
type LibraryTab = LibraryKindTab | "trash";

interface ToastState {
  readonly id: number;
  readonly text: string;
  readonly tone?: "success" | undefined;
}

export function ArtifactsLibraryPage({ onClose, t }: ArtifactsLibraryPageProps): ReactNode {
  const pageRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const toastSeqRef = useRef(1);
  const [pageWidth, setPageWidth] = useState(1024);
  const [tab, setTab] = useState<LibraryTab>("all");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<readonly ArtifactSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [purgeTarget, setPurgeTarget] = useState<ArtifactSummary | null>(null);
  const [purgeAck, setPurgeAck] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [narrowViewerId, setNarrowViewerId] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const storeSnap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );

  const isSplitStage = pageWidth >= 880;
  const isTrash = tab === "trash";
  const selectedId = storeSnap.librarySelectedId;

  const notify = useCallback((text: string, tone?: "success") => {
    toastSeqRef.current += 1;
    setToast({ id: toastSeqRef.current, text, ...(tone !== undefined ? { tone } : {}) });
  }, []);

  useEffect(() => {
    const el = pageRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (el.clientWidth > 0) setPageWidth(el.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(
      () => {
        void listArtifacts(
          {
            kind: tab === "all" || tab === "trash" ? undefined : tab,
            deletedOnly: tab === "trash",
            query,
            limit: ARTIFACT_DEFAULT_LIST_LIMIT,
          },
          controller.signal,
        )
          .then((result) => {
            if (controller.signal.aborted) return;
            setItems(result.items);
            setNextCursor(result.nextCursor);
            for (const item of result.items) artifactsStore.recordSummary(item);
            if (
              tab !== "trash" &&
              isSplitStage &&
              result.items.length > 0 &&
              (selectedId === null || !result.items.some((item) => item.id === selectedId))
            ) {
              artifactsStore.selectLibraryArtifact(result.items[0]!.id);
            }
          })
          .catch(() => {
            if (!controller.signal.aborted) {
              setItems([]);
              setNextCursor(null);
            }
          })
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false);
          });
      },
      query.length > 0 ? 150 : 0,
    );

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, query, storeSnap.revision]);

  const handleLoadMore = useCallback(async () => {
    if (nextCursor === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const result = await listArtifacts({
        kind: tab === "all" || tab === "trash" ? undefined : tab,
        deletedOnly: tab === "trash",
        query,
        cursor: nextCursor,
        limit: ARTIFACT_DEFAULT_LIST_LIMIT,
      });
      setItems((prev) => [...prev, ...result.items]);
      setNextCursor(result.nextCursor);
    } catch {
      // Keep current page on transient load-more failure.
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, nextCursor, query, tab]);

  const handleRestore = useCallback(
    async (item: ArtifactSummary) => {
      setBusyId(item.id);
      try {
        const restored = await restoreDeletedArtifact(item.id);
        artifactsStore.recordSummary(restored);
        artifactsStore.notifyMutation(item.id);
        setItems((prev) => prev.filter((candidate) => candidate.id !== item.id));
        notify(t("toast.restoredDeleted"), "success");
      } catch {
        notify(t("error.restoreFailed"));
      } finally {
        setBusyId(null);
      }
    },
    [notify, t],
  );

  const handleConfirmPurge = useCallback(async () => {
    if (purgeTarget === null) return;
    const target = purgeTarget;
    setBusyId(target.id);
    try {
      await purgeDeletedArtifact(target.id);
      setPurgeTarget(null);
      setPurgeAck(false);
      artifactsStore.markPurged(target.id);
      setItems((prev) => prev.filter((candidate) => candidate.id !== target.id));
      notify(t("toast.purged"), "success");
    } catch {
      notify(t("error.saveFailed"));
    } finally {
      setBusyId(null);
    }
  }, [notify, purgeTarget, t]);

  const tabs = useMemo<readonly [SegmentedTab<LibraryKindTab>, ...SegmentedTab<LibraryKindTab>[]]>(
    () => [
      {
        value: "all",
        label: t("kind.all"),
        id: "artifacts-tab-all",
        panelId: "artifacts-list-panel",
      },
      {
        value: "document",
        label: t("kind.document"),
        id: "artifacts-tab-document",
        panelId: "artifacts-list-panel",
      },
      {
        value: "diagram",
        label: t("kind.diagram"),
        id: "artifacts-tab-diagram",
        panelId: "artifacts-list-panel",
      },
      {
        value: "web",
        label: t("kind.web"),
        id: "artifacts-tab-web",
        panelId: "artifacts-list-panel",
      },
    ],
    [t],
  );

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 74,
    overscan: 6,
  });

  const handleSelectItem = useCallback(
    (item: ArtifactSummary) => {
      if (isTrash) return;
      artifactsStore.selectLibraryArtifact(item.id);
      if (!isSplitStage) setNarrowViewerId(item.id);
    },
    [isSplitStage, isTrash],
  );

  const activeStageId =
    !isTrash && selectedId !== null && items.some((item) => item.id === selectedId)
      ? selectedId
      : null;

  return (
    <div ref={pageRef} className={css.page} data-artifacts-library="">
      <header className={css.header}>
        <div className={css.headerTitle}>
          <h1 className={css.title}>{t("library.title")}</h1>
          {!loading && (
            <span className={css.count}>{t("library.count", { count: items.length })}</span>
          )}
        </div>
        <div className={css.headerActions}>
          <Button
            size="sm"
            variant={isTrash ? "tinted" : "ghost"}
            onClick={() => {
              setTab((current) => (current === "trash" ? "all" : "trash"));
              setNarrowViewerId(null);
            }}
            aria-pressed={isTrash}
          >
            <UiIcon icon={Delete02Icon} size={14} />
            {t("kind.trash")}
          </Button>
          {onClose !== undefined && (
            <PanelCloseButton label={t("action.close")} onClose={onClose} />
          )}
        </div>
      </header>

      <div className={css.workspace}>
        <section
          className={clsx(css.rail, !isSplitStage && css.railFull)}
          id="artifacts-list-panel"
          aria-label={t("library.title")}
        >
          <div className={css.controls}>
            <SearchField
              value={query}
              onChange={setQuery}
              onClear={() => setQuery("")}
              placeholder={t("library.searchPlaceholder")}
              clearLabel={t("library.searchClear")}
              aria-label={t("library.searchPlaceholder")}
            />
            <SegmentedTabs
              items={tabs}
              value={isTrash ? "all" : tab}
              onChange={(next) => {
                setTab(next);
                setNarrowViewerId(null);
              }}
              label={t("library.filterAria")}
            />
          </div>

          {isTrash && (
            <div className={css.trashBanner} role="status">
              <UiIcon icon={Alert02Icon} size={14} />
              <span>{t("library.trashNotice", { days: ARTIFACT_TRASH_RETENTION_DAYS })}</span>
            </div>
          )}

          {loading ? (
            <div className={css.skeletonList}>
              <Skeleton height={56} />
              <Skeleton height={56} />
              <Skeleton height={56} />
              <Skeleton height={56} />
            </div>
          ) : items.length === 0 ? (
            <div className={css.emptyPane}>
              <p className={css.emptyTitle}>
                {query.trim().length > 0
                  ? t("library.noMatch")
                  : isTrash
                    ? t("library.emptyTrash")
                    : t("library.empty")}
              </p>
              <p className={css.emptyHint}>
                {query.trim().length > 0
                  ? t("library.noMatchHint")
                  : isTrash
                    ? t("library.emptyTrashHint", { days: ARTIFACT_TRASH_RETENTION_DAYS })
                    : t("library.emptyHint")}
              </p>
            </div>
          ) : (
            <div ref={listRef} className={css.listScroller} data-artifacts-virtual-list="">
              <div
                className={css.virtualInner}
                style={{ height: `${virtualizer.getTotalSize()}px` }}
              >
                {virtualizer.getVirtualItems().map((virtualRow) => {
                  const item = items[virtualRow.index];
                  if (item === undefined) return null;
                  return (
                    <div
                      key={item.id}
                      ref={virtualizer.measureElement}
                      data-index={virtualRow.index}
                      className={css.virtualRow}
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                    >
                      <ArtifactLibraryRow
                        item={item}
                        isTrash={isTrash}
                        isSelected={!isTrash && item.id === activeStageId}
                        isBusy={busyId === item.id}
                        onSelect={handleSelectItem}
                        onRestore={(candidate) => void handleRestore(candidate)}
                        onRequestPurge={(candidate) => {
                          setPurgeAck(false);
                          setPurgeTarget(candidate);
                        }}
                        t={t}
                      />
                    </div>
                  );
                })}
              </div>

              {nextCursor !== null && (
                <div className={css.loadMoreRow}>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                  >
                    {t("action.loadMore")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </section>

        {isSplitStage && (
          <main className={css.stage}>
            {activeStageId !== null ? (
              <ArtifactViewer
                artifactId={activeStageId}
                surface="main"
                onDeleted={() => {
                  artifactsStore.selectLibraryArtifact(null);
                  artifactsStore.notifyMutation();
                }}
                t={t}
              />
            ) : (
              <div className={css.emptyPane}>
                <p className={css.emptyHint}>{t("library.selectHint")}</p>
              </div>
            )}
          </main>
        )}
      </div>

      {!isSplitStage && (
        <BottomSheet
          open={narrowViewerId !== null}
          title={t("tab.title")}
          onClose={() => setNarrowViewerId(null)}
          className={css.sheetRoot}
          bodyClassName={css.sheetBody}
          dataSheet="artifact-library-viewer"
        >
          {narrowViewerId !== null && (
            <ArtifactViewer
              artifactId={narrowViewerId}
              surface="sheet"
              onBack={() => setNarrowViewerId(null)}
              onDeleted={() => {
                setNarrowViewerId(null);
                artifactsStore.notifyMutation();
              }}
              t={t}
            />
          )}
        </BottomSheet>
      )}

      <RiskConfirmation
        open={purgeTarget !== null}
        title={t("library.purgeTitle")}
        description={
          purgeTarget !== null ? t("library.purgeDescription", { title: purgeTarget.title }) : ""
        }
        acknowledgeLabel={t("library.purgeAcknowledge")}
        cancelLabel={t("action.cancel")}
        closeLabel={t("action.close")}
        confirmLabel={t("library.purgeConfirm")}
        acknowledged={purgeAck}
        disabled={busyId !== null}
        onAcknowledgedChange={setPurgeAck}
        onCancel={() => {
          setPurgeTarget(null);
          setPurgeAck(false);
        }}
        onConfirm={() => void handleConfirmPurge()}
      />

      {toast !== null && (
        <Toast key={toast.id} text={toast.text} tone={toast.tone} onDone={() => setToast(null)} />
      )}
    </div>
  );
}
