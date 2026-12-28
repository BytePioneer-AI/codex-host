/** Centered wide-canvas Artifacts gallery with session/project/flat grouping and full-bleed ArtifactViewer stage. */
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
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  Delete02Icon,
  Folder01Icon,
  MessageMultiple02Icon,
} from "@hugeicons/core-free-icons";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import {
  ARTIFACT_TRASH_RETENTION_DAYS,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  BottomSheet,
  Button,
  RiskConfirmation,
  SearchField,
  Skeleton,
  SlidingTabs,
  Toast,
  UiIcon,
  usePresenceExit,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { PanelCloseButton } from "../../PanelCloseButton.tsx";
import { artifactsStore } from "../artifacts-store.ts";
import {
  groupArtifactsForLibrary,
  resolveOriginSession,
  type ArtifactLibraryGroup,
  type LibraryGroupBy,
} from "../session-binding.ts";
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
  readonly sessionsList?: HostObservable<SessionListState> | undefined;
  readonly onOpenSession?: ((sessionId: string) => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}

export type ArtifactsLibraryPageProps = ArtifactsLibraryPageFace &
  PropsLocale<"codexhostArtifacts">;

interface ToastState {
  readonly id: number;
  readonly text: string;
  readonly tone?: "success" | undefined;
}

const EMPTY_SESSIONS_STATE: SessionListState = {
  byId: {},
  order: [],
};

const noopSubscribe = (): (() => void) => () => {};
const getEmptySessions = (): SessionListState => EMPTY_SESSIONS_STATE;
const GROUP_COLLAPSE_EXIT_MS = 140;

interface ArtifactGroupSectionProps {
  readonly group: ArtifactLibraryGroup;
  readonly collapsed: boolean;
  readonly onToggleCollapse: (groupKey: string) => void;
  readonly onOpenSession?: ((sessionId: string) => void) | undefined;
  readonly renderCard: (item: ArtifactSummary) => ReactNode;
  readonly t: ArtifactsLibraryPageProps["t"];
}

function ArtifactGroupSection({
  group,
  collapsed,
  onToggleCollapse,
  onOpenSession,
  renderCard,
  t,
}: ArtifactGroupSectionProps): ReactNode {
  const { mounted, leaving } = usePresenceExit(!collapsed, GROUP_COLLAPSE_EXIT_MS);
  const toggleLabel = collapsed ? t("library.groupExpand") : t("library.groupCollapse");

  return (
    <section
      className={css.groupSection}
      data-artifact-group={group.key}
      data-artifact-group-kind={group.kind}
      data-collapsed={collapsed ? "true" : undefined}
    >
      <div className={css.groupHeader}>
        <button
          type="button"
          className={css.groupToggle}
          aria-expanded={!collapsed}
          aria-label={`${toggleLabel}: ${group.title}`}
          onClick={() => onToggleCollapse(group.key)}
        >
          <span className={clsx(css.groupChevron, collapsed && css.groupChevronCollapsed)}>
            <UiIcon icon={ArrowDown01Icon} size={13} />
          </span>
          <span className={css.groupIcon} aria-hidden="true">
            <UiIcon
              icon={group.kind === "session" ? MessageMultiple02Icon : Folder01Icon}
              size={14}
            />
          </span>
          <span
            className={clsx(
              css.groupTitle,
              (group.isDeletedSession || group.isUnlinked) && css.groupTitleMuted,
            )}
            title={group.subtitle && group.kind === "project" ? group.subtitle : group.title}
          >
            {group.title}
          </span>
          <span className={css.groupCount}>{String(group.count)}</span>
          {group.kind === "session" && group.subtitle !== undefined && (
            <span className={css.groupSubtitle} title={group.subtitle}>
              {group.subtitle}
            </span>
          )}
        </button>

        {group.kind === "session" &&
          group.sessionId !== undefined &&
          onOpenSession !== undefined && (
            <Button
              variant="ghost"
              size="sm"
              className={css.groupOpenSessionBtn}
              icon={<UiIcon icon={ArrowUpRight01Icon} size={13} />}
              onClick={() => onOpenSession(group.sessionId!)}
            >
              {t("library.openSession")}
            </Button>
          )}
      </div>

      {mounted && (
        <div className={css.groupGridWrap} data-leaving={leaving ? "true" : undefined}>
          <div className={css.grid} data-artifacts-gallery-grid="">
            {group.items.map(renderCard)}
          </div>
        </div>
      )}
    </section>
  );
}

export function ArtifactsLibraryPage({
  sessionsList,
  onOpenSession,
  onClose,
  t,
}: ArtifactsLibraryPageProps): ReactNode {
  const pageRef = useRef<HTMLDivElement | null>(null);
  const toastSeqRef = useRef(1);
  const [pageWidth, setPageWidth] = useState(1120);
  const [tab, setTab] = useState<LibraryTab>("all");
  const [groupBy, setGroupBy] = useState<LibraryGroupBy>("session");
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const [purgeTarget, setPurgeTarget] = useState<ArtifactSummary | null>(null);
  const [purgeAck, setPurgeAck] = useState(false);
  const [deleteSharedTarget, setDeleteSharedTarget] = useState<ArtifactSummary | null>(null);
  const [deleteSharedAck, setDeleteSharedAck] = useState(false);
  const [narrowViewerId, setNarrowViewerId] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const sessionsState = useSyncExternalStore(
    sessionsList ? sessionsList.subscribe : noopSubscribe,
    sessionsList ? sessionsList.getSnapshot : getEmptySessions,
    sessionsList ? sessionsList.getSnapshot : getEmptySessions,
  );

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

  const groupTabs = useMemo<readonly SlidingTabOption<LibraryGroupBy>[]>(
    () => [
      { value: "session", label: t("library.groupBySession") },
      { value: "project", label: t("library.groupByProject") },
      { value: "flat", label: t("library.groupByFlat") },
    ],
    [t],
  );

  const groups = useMemo(
    () =>
      isTrash || groupBy === "flat"
        ? []
        : groupArtifactsForLibrary(lib.items, groupBy, {
            sessionsById: sessionsState.byId,
            labels: {
              deletedSession: t("library.deletedSession"),
              unlinkedSession: t("library.unlinkedSession"),
              unlinkedProject: t("library.unlinkedProject"),
              untitledSession: t("library.untitledSession"),
            },
          }),
    [groupBy, isTrash, lib.items, sessionsState.byId, t],
  );

  const toggleGroupCollapsed = useCallback((groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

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

  const renderCard = useCallback(
    (item: ArtifactSummary): ReactNode => {
      const resolvedOrigin = !isTrash
        ? resolveOriginSession(item.originThreadId, sessionsState.byId)
        : null;
      const showFooterOrigin = !isTrash && (groupBy === "flat" || groupBy === "project");
      let originSessionLabel: string | undefined;
      let originSessionMuted = false;

      if (showFooterOrigin && resolvedOrigin !== null) {
        if (resolvedOrigin.status === "alive") {
          originSessionLabel = resolvedOrigin.title || t("library.untitledSession");
        } else if (resolvedOrigin.status === "deleted") {
          originSessionLabel = t("library.deletedSession");
          originSessionMuted = true;
        }
      }

      const cardOpenOrigin =
        resolvedOrigin !== null && resolvedOrigin.status === "alive" && onOpenSession !== undefined
          ? () => onOpenSession(resolvedOrigin.sessionId)
          : undefined;

      return (
        <ArtifactLibraryCard
          key={item.id}
          item={item}
          isTrash={isTrash}
          isBusy={lib.busyId === item.id}
          originSessionLabel={originSessionLabel}
          originSessionMuted={originSessionMuted}
          onOpenOriginSession={cardOpenOrigin}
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
      );
    },
    [
      groupBy,
      handleOpenCard,
      handleRequestDeleteCard,
      isTrash,
      lib,
      onOpenSession,
      sessionsState.byId,
      t,
    ],
  );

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
            sessionsById={sessionsState.byId}
            onOpenOriginSession={onOpenSession}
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
              <div className={css.toolbarLeft}>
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
              </div>

              <div className={css.toolbarRight}>
                {!isTrash && (
                  <SlidingTabs
                    kind="tabs"
                    variant="tray"
                    size="sm"
                    options={groupTabs}
                    value={groupBy}
                    aria-label={t("library.groupByAria")}
                    onChange={setGroupBy}
                    className={css.groupTabs}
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
              ) : !isTrash && groupBy !== "flat" ? (
                <>
                  <div className={css.groupList} data-artifacts-group-list={groupBy}>
                    {groups.map((group) => (
                      <ArtifactGroupSection
                        key={group.key}
                        group={group}
                        collapsed={collapsedGroups.has(group.key)}
                        onToggleCollapse={toggleGroupCollapsed}
                        onOpenSession={onOpenSession}
                        renderCard={renderCard}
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
              ) : (
                <>
                  <div className={css.grid} data-artifacts-gallery-grid="">
                    {lib.items.map(renderCard)}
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
              sessionsById={sessionsState.byId}
              onOpenOriginSession={
                onOpenSession !== undefined
                  ? (sessionId) => {
                      setNarrowViewerId(null);
                      onOpenSession(sessionId);
                    }
                  : undefined
              }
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
