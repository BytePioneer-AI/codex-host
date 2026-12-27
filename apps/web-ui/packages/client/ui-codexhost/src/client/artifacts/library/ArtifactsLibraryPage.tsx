/** Centered wide-canvas Artifacts gallery that transitions seamlessly into a 100% full-bleed ArtifactViewer stage. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert02Icon, ArrowLeft01Icon, Delete02Icon } from "@hugeicons/core-free-icons";
import {
  ARTIFACT_TRASH_RETENTION_DAYS,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  BottomSheet,
  Button,
  RiskConfirmation,
  SearchField,
  Skeleton,
  SlidingTabs,
  Toast,
  UiIcon,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { PanelCloseButton } from "../../PanelCloseButton.tsx";
import { artifactsStore } from "../artifacts-store.ts";
import { ArtifactViewer } from "../viewer/ArtifactViewer.tsx";
import { ActiveSharesPanel } from "./ActiveSharesPanel.tsx";
import { ArtifactLibraryCard } from "./ArtifactLibraryCard.tsx";
import {
  useArtifactsLibrary,
  type LibraryKindTab,
  type LibraryTab,
} from "./use-artifacts-library.ts";
import css from "./ArtifactsLibraryPage.module.css";

export interface ArtifactsLibraryPageFace {
  readonly onClose?: (() => void) | undefined;
}

export type ArtifactsLibraryPageProps = ArtifactsLibraryPageFace &
  PropsLocale<"codexhostArtifacts">;

interface ToastState {
  readonly id: number;
  readonly text: string;
  readonly tone?: "success" | undefined;
}

export function ArtifactsLibraryPage({ onClose, t }: ArtifactsLibraryPageProps): ReactNode {
  const pageRef = useRef<HTMLDivElement | null>(null);
  const toastSeqRef = useRef(1);
  const [pageWidth, setPageWidth] = useState(1120);
  const [tab, setTab] = useState<LibraryTab>("all");
  const [query, setQuery] = useState("");
  const [purgeTarget, setPurgeTarget] = useState<ArtifactSummary | null>(null);
  const [purgeAck, setPurgeAck] = useState(false);
  const [deleteSharedTarget, setDeleteSharedTarget] = useState<ArtifactSummary | null>(null);
  const [deleteSharedAck, setDeleteSharedAck] = useState(false);
  const [narrowViewerId, setNarrowViewerId] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const notify = useCallback((text: string, tone?: "success") => {
    toastSeqRef.current += 1;
    setToast({ id: toastSeqRef.current, text, ...(tone !== undefined ? { tone } : {}) });
  }, []);

  const lib = useArtifactsLibrary({ tab, query, onNotify: notify, t });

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

  const isCompactViewport = pageWidth < 640;
  const isTrash = tab === "trash";

  const kindTabs = useMemo<readonly SlidingTabOption<LibraryKindTab>[]>(
    () => [
      { value: "all", label: t("kind.all"), controls: "artifacts-gallery-panel" },
      { value: "document", label: t("kind.document"), controls: "artifacts-gallery-panel" },
      { value: "diagram", label: t("kind.diagram"), controls: "artifacts-gallery-panel" },
      { value: "web", label: t("kind.web"), controls: "artifacts-gallery-panel" },
    ],
    [t],
  );

  const handleOpenCard = useCallback(
    (item: ArtifactSummary) => {
      if (isTrash) return;
      if (isCompactViewport) setNarrowViewerId(item.id);
      else artifactsStore.selectLibraryArtifact(item.id);
    },
    [isCompactViewport, isTrash],
  );

  const handleRequestDeleteCard = useCallback(
    async (item: ArtifactSummary) => {
      const hasShares =
        (item.shares?.length ?? 0) > 0 ||
        lib.activeShares.some((share) => share.artifactId === item.id);
      if (hasShares) {
        setDeleteSharedAck(false);
        setDeleteSharedTarget(item);
        return;
      }
      await lib.handleDeleteCard(item);
    },
    [lib],
  );

  const handleConfirmDeleteShared = useCallback(async () => {
    if (deleteSharedTarget === null) return;
    const target = deleteSharedTarget;
    setDeleteSharedTarget(null);
    setDeleteSharedAck(false);
    await lib.handleDeleteCard(target);
  }, [deleteSharedTarget, lib]);

  const handleConfirmPurge = useCallback(async () => {
    if (purgeTarget === null) return;
    const ok = await lib.handlePurge(purgeTarget);
    if (ok) {
      setPurgeTarget(null);
      setPurgeAck(false);
    }
  }, [lib, purgeTarget]);

  const activeStageId = !isTrash && !isCompactViewport ? lib.selectedId : null;
  const switcherItems = useMemo(() => (isTrash ? [] : lib.items), [isTrash, lib.items]);
  const emptyTitle =
    query.trim().length > 0
      ? t("library.noMatch")
      : isTrash
        ? t("library.emptyTrash")
        : t("library.empty");
  const emptyHint =
    query.trim().length > 0
      ? t("library.noMatchHint")
      : isTrash
        ? t("library.emptyTrashHint", { days: ARTIFACT_TRASH_RETENTION_DAYS })
        : t("library.emptyHint");

  return (
    <div ref={pageRef} className={css.page} data-artifacts-library="">
      {activeStageId !== null ? (
        <main className={css.fullStage}>
          <ArtifactViewer
            artifactId={activeStageId}
            surface="main"
            switcherItems={switcherItems}
            onSwitchArtifact={(nextId) => artifactsStore.selectLibraryArtifact(nextId)}
            onBack={() => artifactsStore.selectLibraryArtifact(null)}
            onDeleted={() => {
              artifactsStore.selectLibraryArtifact(null);
              artifactsStore.notifyMutation();
            }}
            t={t}
          />
        </main>
      ) : (
        <div className={css.scroller}>
          <div className={css.container}>
            <header className={css.header}>
              <div className={css.headerTitle}>
                <h1 className={css.title}>{isTrash ? t("kind.trash") : t("library.title")}</h1>
                {!lib.loading && lib.items.length > 0 && (
                  <span className={css.count}>
                    {t("library.count", { count: lib.items.length })}
                  </span>
                )}
              </div>
              <div className={css.headerActions}>
                <Button
                  size="sm"
                  variant={isTrash ? "tinted" : "ghost"}
                  className={css.trashButton}
                  aria-pressed={isTrash}
                  icon={<UiIcon icon={Delete02Icon} size={14} />}
                  onClick={() => {
                    setTab((current) => (current === "trash" ? "all" : "trash"));
                    setNarrowViewerId(null);
                  }}
                >
                  {t("kind.trash")}
                </Button>
                {onClose !== undefined && (
                  <PanelCloseButton label={t("action.close")} onClose={onClose} />
                )}
              </div>
            </header>

            <div className={css.toolbar}>
              {isTrash ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className={css.backFromTrash}
                  icon={<UiIcon icon={ArrowLeft01Icon} size={14} />}
                  onClick={() => {
                    setTab("all");
                    setNarrowViewerId(null);
                  }}
                >
                  {t("library.backToGallery")}
                </Button>
              ) : (
                <SlidingTabs
                  kind="tabs"
                  variant="tray"
                  size="sm"
                  options={kindTabs}
                  value={tab}
                  aria-label={t("library.filterAria")}
                  onChange={(next) => {
                    setTab(next);
                    setNarrowViewerId(null);
                  }}
                  className={css.kindTabs}
                />
              )}

              <SearchField
                className={css.searchField}
                value={query}
                onChange={setQuery}
                onClear={() => setQuery("")}
                placeholder={t("library.searchPlaceholder")}
                clearLabel={t("library.searchClear")}
                aria-label={t("library.searchPlaceholder")}
              />
            </div>

            {isTrash && (
              <>
                <div className={css.trashBanner} role="status">
                  <UiIcon icon={Alert02Icon} size={14} />
                  <span>{t("library.trashNotice", { days: ARTIFACT_TRASH_RETENTION_DAYS })}</span>
                </div>
                <ActiveSharesPanel
                  shares={lib.activeShares}
                  onRevoke={lib.handleRevokeShare}
                  t={t}
                />
              </>
            )}

            <section id="artifacts-gallery-panel" aria-label={t("library.title")}>
              {lib.loading ? (
                <div className={css.grid}>
                  <Skeleton height={228} className={css.skeletonCard} />
                  <Skeleton height={228} className={css.skeletonCard} />
                  <Skeleton height={228} className={css.skeletonCard} />
                </div>
              ) : lib.items.length === 0 ? (
                <div className={css.emptyPane}>
                  <p className={css.emptyTitle}>{emptyTitle}</p>
                  <p className={css.emptyHint}>{emptyHint}</p>
                </div>
              ) : (
                <>
                  <div className={css.grid} data-artifacts-gallery-grid="">
                    {lib.items.map((item) => (
                      <ArtifactLibraryCard
                        key={item.id}
                        item={item}
                        isTrash={isTrash}
                        isBusy={lib.busyId === item.id}
                        onOpen={handleOpenCard}
                        onRename={lib.handleRenameCard}
                        onDelete={handleRequestDeleteCard}
                        onRestore={(candidate) => void lib.handleRestore(candidate)}
                        onRequestPurge={(candidate) => {
                          setPurgeAck(false);
                          setPurgeTarget(candidate);
                        }}
                        t={t}
                      />
                    ))}
                  </div>

                  {lib.nextCursor !== null && (
                    <div className={css.loadMoreRow}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={lib.loadingMore}
                        onClick={() => void lib.handleLoadMore()}
                      >
                        {t("action.loadMore")}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </section>
          </div>
        </div>
      )}

      {isCompactViewport && (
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
        open={deleteSharedTarget !== null}
        title={t("share.deleteWithShareTitle")}
        description={
          deleteSharedTarget !== null
            ? t("share.deleteWithShareDescription", { title: deleteSharedTarget.title })
            : ""
        }
        acknowledgeLabel={t("share.deleteWithShareAcknowledge")}
        cancelLabel={t("action.cancel")}
        closeLabel={t("action.close")}
        confirmLabel={t("action.delete")}
        acknowledged={deleteSharedAck}
        disabled={lib.busyId !== null}
        onAcknowledgedChange={setDeleteSharedAck}
        onCancel={() => {
          setDeleteSharedTarget(null);
          setDeleteSharedAck(false);
        }}
        onConfirm={() => void handleConfirmDeleteShared()}
      />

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
        disabled={lib.busyId !== null}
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
