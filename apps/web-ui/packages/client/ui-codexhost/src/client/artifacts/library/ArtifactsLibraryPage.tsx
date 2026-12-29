/** CodexHost Artifacts workbench: single-row top bar, monochrome composer deck, kind/search toolbar, and gallery/project/session/book views. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
  BookOpen01Icon,
  BrowserIcon,
  CheckmarkSquare02Icon,
  Delete02Icon,
  File02Icon,
  Folder01Icon,
  Image01Icon,
  Layers01Icon,
  MessageMultiple02Icon,
  Table01Icon,
  WorkflowSquare01Icon,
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
import { createUserArtifact, DEFAULT_BLANK_EXCALIDRAW_CONTENT } from "../artifacts-api-extra.ts";
import { artifactsStore, type ArtifactViewerMode } from "../artifacts-store.ts";
import {
  groupArtifactsForLibrary,
  resolveOriginSession,
  type ArtifactLibraryGroup,
  type LibraryGroupBy,
} from "../session-binding.ts";
import { ArtifactViewer } from "../viewer/ArtifactViewer.tsx";
import { ActiveSharesPanel } from "./ActiveSharesPanel.tsx";
import { ArtifactCreateDeck } from "./ArtifactCreateDeck.tsx";
import { ArtifactLibraryCard } from "./ArtifactLibraryCard.tsx";
import { ArtifactLibraryFilterPopover } from "./ArtifactLibraryFilterPopover.tsx";
import { ArtifactProjectBookView } from "./ArtifactProjectBookView.tsx";
import { ArtifactRollingNumber } from "./ArtifactRollingNumber.tsx";
import {
  PROJECT_BOOK_ALL_KEY,
  PROJECT_BOOK_UNLINKED_KEY,
  normalizeBookProjectKey,
} from "./project-book-tree.ts";
import {
  countActiveLibraryFilters,
  EMPTY_LIBRARY_FILTERS,
  extractLibraryProjects,
  filterLibraryItems,
  hasArtifactActiveShares,
  isArtifactUpdatedSince,
  readLastVisitAt,
  writeLastVisitAt,
  type ArtifactLibraryFilters,
} from "./library-filters.ts";
import {
  useArtifactsLibrary,
  type LibraryKindTab,
  type LibraryTab,
} from "./use-artifacts-library.ts";
import {
  computeOriginMorph,
  MOTION_EASE_IN,
  MOTION_EASE_OUT,
  prefersReducedMotion,
  useFlipGrid,
  type MotionRectLike,
} from "./use-flip-grid.ts";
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

interface PendingSharedDelete {
  readonly items: readonly ArtifactSummary[];
  readonly batch: boolean;
}

const EMPTY_SESSIONS_STATE: SessionListState = {
  ids: [],
  byId: {},
  phase: "ready",
  projectionsBySession: {},
};

const noopSubscribe = (): (() => void) => () => {};
const getEmptySessions = (): SessionListState => EMPTY_SESSIONS_STATE;
const STAGE_EXIT_MS = 190;
const STAGE_ENTER_DURATION_MS = 260;
const STAGE_EXIT_DURATION_MS = 185;
const MAX_BLANK_TITLE_CHARS = 60;

export function buildBlankArtifactDraft(params: {
  readonly kind: "document" | "diagram";
  readonly customTitle?: string | undefined;
  readonly untitledDocument: string;
  readonly untitledWhiteboard: string;
}): {
  readonly kind: "document" | "diagram";
  readonly title: string;
  readonly entryPath: string;
  readonly content: string;
} {
  const trimmedTitle = params.customTitle?.trim() ?? "";
  const hasCustomTitle = trimmedTitle.length > 0;
  const title = hasCustomTitle
    ? trimmedTitle.slice(0, MAX_BLANK_TITLE_CHARS)
    : params.kind === "document"
      ? params.untitledDocument
      : params.untitledWhiteboard;
  const entryPath = params.kind === "document" ? "document.md" : "whiteboard.excalidraw";
  const content =
    params.kind === "document"
      ? `# ${hasCustomTitle ? trimmedTitle : title}\n\n`
      : DEFAULT_BLANK_EXCALIDRAW_CONTENT;
  return {
    kind: params.kind,
    title,
    entryPath,
    content,
  };
}

type LibraryViewMode = LibraryGroupBy | "book";

interface ArtifactGroupSectionProps {
  readonly group: ArtifactLibraryGroup;
  readonly collapsed: boolean;
  readonly onToggleCollapse: (groupKey: string) => void;
  readonly onOpenSession?: ((sessionId: string) => void) | undefined;
  readonly onOpenProjectBook?:
    ((projectKey: string, firstArtifactId: string | null) => void) | undefined;
  readonly renderCard: (item: ArtifactSummary) => ReactNode;
  readonly t: ArtifactsLibraryPageProps["t"];
}

function ArtifactGroupSection({
  group,
  collapsed,
  onToggleCollapse,
  onOpenSession,
  onOpenProjectBook,
  renderCard,
  t,
}: ArtifactGroupSectionProps): ReactNode {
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
            <>
              <span className={css.groupSep} aria-hidden="true">
                ·
              </span>
              <span className={css.groupSubtitle} title={group.subtitle}>
                {group.subtitle}
              </span>
            </>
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

        {group.kind === "project" && onOpenProjectBook !== undefined && (
          <Button
            variant="ghost"
            size="sm"
            className={css.groupOpenBookBtn}
            icon={<UiIcon icon={BookOpen01Icon} size={13} />}
            onClick={() => {
              const targetProjectKey = group.isUnlinked
                ? PROJECT_BOOK_UNLINKED_KEY
                : normalizeBookProjectKey(group.subtitle ?? group.items[0]?.projectPath);
              onOpenProjectBook(targetProjectKey, group.items[0]?.id ?? null);
            }}
          >
            {t("library.openProjectBook")}
          </Button>
        )}
      </div>

      <div
        className={clsx(css.groupGridWrap, collapsed && css.groupGridWrapCollapsed)}
        aria-hidden={collapsed || undefined}
      >
        <div className={css.groupGridInner}>
          <div className={css.grid} data-artifacts-gallery-grid="">
            {group.items.map(renderCard)}
          </div>
        </div>
      </div>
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
  const stageRef = useRef<HTMLElement | null>(null);
  const stageOriginRef = useRef<MotionRectLike | null>(null);
  const stageAnimRef = useRef<Animation | null>(null);
  const lastStageIdRef = useRef<string | null>(null);
  const flatGridRef = useRef<HTMLDivElement | null>(null);
  const toastSeqRef = useRef(1);
  const [pageWidth, setPageWidth] = useState(1120);
  const [tab, setTab] = useState<LibraryTab>("all");
  const [viewMode, setViewMode] = useState<LibraryViewMode>("flat");
  const [lastGridMode, setLastGridMode] = useState<LibraryGroupBy>("flat");
  const [bookProjectKey, setBookProjectKey] = useState<string>(PROJECT_BOOK_ALL_KEY);
  const [bookActiveId, setBookActiveId] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<ArtifactLibraryFilters>(EMPTY_LIBRARY_FILTERS);
  const [lastVisitAtMs] = useState<number | null>(() => readLastVisitAt());
  const [seenIds, setSeenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [showChangedOnly, setShowChangedOnly] = useState(false);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [purgeTarget, setPurgeTarget] = useState<ArtifactSummary | null>(null);
  const [purgeAck, setPurgeAck] = useState(false);
  const [pendingSharedDelete, setPendingSharedDelete] = useState<PendingSharedDelete | null>(null);
  const [deleteSharedAck, setDeleteSharedAck] = useState(false);
  const [narrowViewerId, setNarrowViewerId] = useState<string | null>(null);
  const [stageInitialMode, setStageInitialMode] = useState<ArtifactViewerMode | undefined>(
    undefined,
  );
  const [creatingManual, setCreatingManual] = useState(false);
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

  const isTrash = tab === "trash";
  const isBookView = !isTrash && viewMode === "book";

  const lib = useArtifactsLibrary({
    tab: isBookView ? "all" : tab,
    query: isBookView ? "" : query,
    onNotify: notify,
    t,
  });

  useEffect(() => {
    const recordVisit = (): void => {
      writeLastVisitAt(Date.now());
    };
    window.addEventListener("pagehide", recordVisit);
    return () => {
      window.removeEventListener("pagehide", recordVisit);
      recordVisit();
    };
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

  const isCompactViewport = pageWidth < 640;

  const exitMultiSelect = useCallback(() => {
    setMultiSelectMode(false);
    setSelectedIds(new Set());
  }, []);

  useEffect(() => {
    if (!isTrash) return;
    setMultiSelectMode(false);
    setSelectedIds(new Set());
    setShowChangedOnly(false);
  }, [isTrash]);

  useEffect(() => {
    if (!multiSelectMode || pendingSharedDelete !== null || purgeTarget !== null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      exitMultiSelect();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [exitMultiSelect, multiSelectMode, pendingSharedDelete, purgeTarget]);

  const kindTabs = useMemo<readonly SlidingTabOption<LibraryKindTab>[]>(
    () => [
      { value: "all", label: t("kind.all"), controls: "artifacts-gallery-panel" },
      { value: "document", label: t("kind.document"), controls: "artifacts-gallery-panel" },
      { value: "diagram", label: t("kind.diagram"), controls: "artifacts-gallery-panel" },
      { value: "web", label: t("kind.web"), controls: "artifacts-gallery-panel" },
      { value: "data", label: t("kind.data"), controls: "artifacts-gallery-panel" },
      { value: "image", label: t("kind.image"), controls: "artifacts-gallery-panel" },
    ],
    [t],
  );

  const groupTabs = useMemo<readonly SlidingTabOption<LibraryViewMode>[]>(
    () => [
      { value: "flat", label: t("library.groupByFlat") },
      { value: "project", label: t("library.groupByProject") },
      { value: "session", label: t("library.groupBySession") },
      { value: "book", label: t("library.groupByBook") },
    ],
    [t],
  );

  const activeShareArtifactIds = useMemo(
    () => new Set(lib.activeShares.map((share) => share.artifactId)),
    [lib.activeShares],
  );

  const availableProjects = useMemo(() => extractLibraryProjects(lib.items), [lib.items]);

  const changedIds = useMemo(() => {
    if (isTrash || lastVisitAtMs === null) return new Set<string>();
    const ids = new Set<string>();
    for (const item of lib.items) {
      if (!seenIds.has(item.id) && isArtifactUpdatedSince(item.updatedAt, lastVisitAtMs)) {
        ids.add(item.id);
      }
    }
    return ids;
  }, [isTrash, lastVisitAtMs, lib.items, seenIds]);

  const filteredItems = useMemo(
    () =>
      isTrash
        ? lib.items
        : filterLibraryItems(lib.items, {
            filters,
            activeShareArtifactIds,
            showChangedOnly,
            changedIds,
          }),
    [activeShareArtifactIds, changedIds, filters, isTrash, lib.items, showChangedOnly],
  );

  const groups = useMemo(
    () =>
      isTrash || viewMode === "flat" || viewMode === "book"
        ? []
        : groupArtifactsForLibrary(filteredItems, viewMode, {
            sessionsById: sessionsState.byId,
            labels: {
              deletedSession: t("library.deletedSession"),
              unlinkedSession: t("library.unlinkedSession"),
              unlinkedProject: t("library.unlinkedProject"),
              untitledSession: t("library.untitledSession"),
            },
          }),
    [filteredItems, isTrash, sessionsState.byId, t, viewMode],
  );

  const handleViewModeChange = useCallback(
    (nextMode: LibraryViewMode) => {
      if (nextMode === "book") {
        if (viewMode !== "book") setLastGridMode(viewMode);
        exitMultiSelect();
        setBookProjectKey(
          filters.projects.length === 1
            ? normalizeBookProjectKey(filters.projects[0])
            : PROJECT_BOOK_ALL_KEY,
        );
        setBookActiveId(null);
        setViewMode("book");
        return;
      }
      setLastGridMode(nextMode);
      setViewMode(nextMode);
    },
    [exitMultiSelect, filters.projects, viewMode],
  );

  const handleOpenProjectBook = useCallback(
    (projectKey: string, firstArtifactId: string | null) => {
      if (viewMode !== "book") setLastGridMode(viewMode);
      exitMultiSelect();
      setBookProjectKey(projectKey);
      setBookActiveId(firstArtifactId);
      setViewMode("book");
    },
    [exitMultiSelect, viewMode],
  );

  const handleOpenCardInBook = useCallback(
    (item: ArtifactSummary) => {
      const targetProjectKey =
        item.projectPath !== null && item.projectPath.trim().length > 0
          ? normalizeBookProjectKey(item.projectPath)
          : PROJECT_BOOK_UNLINKED_KEY;
      handleOpenProjectBook(targetProjectKey, item.id);
    },
    [handleOpenProjectBook],
  );

  const handleBookProjectKeyChange = useCallback((nextProjectKey: string) => {
    setBookProjectKey(nextProjectKey);
    setBookActiveId(null);
  }, []);

  const handleSelectBookArtifact = useCallback(
    (artifactId: string | null) => {
      setBookActiveId(artifactId);
      if (artifactId !== null && changedIds.has(artifactId)) {
        setSeenIds((prev) => {
          if (prev.has(artifactId)) return prev;
          const next = new Set(prev);
          next.add(artifactId);
          return next;
        });
      }
    },
    [changedIds],
  );

  const toggleGroupCollapsed = useCallback((groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

  const visibleSelectedItems = useMemo(
    () => filteredItems.filter((item) => selectedIds.has(item.id)),
    [filteredItems, selectedIds],
  );

  const allVisibleSelected =
    filteredItems.length > 0 && visibleSelectedItems.length === filteredItems.length;

  const handleQuickCreate = useCallback(
    (prompt: string) => {
      const trimmed = prompt.trim();
      if (trimmed.length === 0) return;
      void artifactsStore.dispatchAskAgent({ target: "new", prompt: trimmed }).then((outcome) => {
        if (outcome === "unavailable") {
          onClose?.();
          artifactsStore.insertTextIntoActiveComposer(trimmed);
        }
      });
    },
    [onClose],
  );

  const readCardRect = useCallback((artifactId: string | null): MotionRectLike | null => {
    if (artifactId === null) return null;
    const pageEl = pageRef.current;
    if (pageEl === null || typeof CSS === "undefined" || typeof CSS.escape !== "function") {
      return null;
    }
    const cardEl = pageEl.querySelector<HTMLElement>(
      `[data-artifact-card-id="${CSS.escape(artifactId)}"]`,
    );
    if (cardEl === null) return null;
    const rect = cardEl.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
  }, []);

  const handleCreateBlank = useCallback(
    async (kind: "document" | "diagram", customTitle?: string) => {
      if (creatingManual) return;
      setCreatingManual(true);
      try {
        const draftPayload = buildBlankArtifactDraft({
          kind,
          customTitle,
          untitledDocument: t("library.untitledDocument"),
          untitledWhiteboard: t("library.untitledWhiteboard"),
        });
        const selectedProjectPath = filters.projects.length === 1 ? filters.projects[0] : undefined;
        const created = await createUserArtifact({
          ...draftPayload,
          ...(selectedProjectPath !== undefined ? { projectPath: selectedProjectPath } : {}),
        });
        artifactsStore.recordSummary(created.artifact);
        artifactsStore.notifyMutation(created.artifact.id);
        stageOriginRef.current = null;
        const targetMode: ArtifactViewerMode = kind === "document" ? "edit" : "read";
        setStageInitialMode(targetMode);
        if (tab === "trash") setTab("all");
        if (isCompactViewport) setNarrowViewerId(created.artifact.id);
        else artifactsStore.selectLibraryArtifact(created.artifact.id);
      } catch {
        notify(t("library.createFailed"));
      } finally {
        setCreatingManual(false);
      }
    },
    [creatingManual, filters.projects, isCompactViewport, notify, t, tab],
  );

  const handleOpenCard = useCallback(
    (item: ArtifactSummary) => {
      if (isTrash) return;
      if (changedIds.has(item.id)) {
        setSeenIds((prev) => {
          if (prev.has(item.id)) return prev;
          const next = new Set(prev);
          next.add(item.id);
          return next;
        });
      }
      stageOriginRef.current = readCardRect(item.id);
      setStageInitialMode(undefined);
      if (isCompactViewport) setNarrowViewerId(item.id);
      else artifactsStore.selectLibraryArtifact(item.id);
    },
    [changedIds, isCompactViewport, isTrash, readCardRect],
  );

  const handleOpenOriginSession = useCallback((item: ArtifactSummary) => {
    if (!item.originThreadId) return;
    artifactsStore.openOriginThread(item.originThreadId);
  }, []);

  const handleToggleSelectCard = useCallback(
    (item: ArtifactSummary) => {
      if (!multiSelectMode) setMultiSelectMode(true);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
        return next;
      });
    },
    [multiSelectMode],
  );

  const handleToggleSelectAllVisible = useCallback(() => {
    if (allVisibleSelected) {
      setSelectedIds(new Set());
      return;
    }
    setSelectedIds(new Set(filteredItems.map((item) => item.id)));
  }, [allVisibleSelected, filteredItems]);

  const handleRequestDeleteCard = useCallback(
    async (item: ArtifactSummary) => {
      if (hasArtifactActiveShares(item, activeShareArtifactIds)) {
        setDeleteSharedAck(false);
        setPendingSharedDelete({ items: [item], batch: false });
        return;
      }
      await lib.handleDeleteCard(item);
    },
    [activeShareArtifactIds, lib],
  );

  const handleRequestBatchDelete = useCallback(async () => {
    if (visibleSelectedItems.length === 0 || lib.batchDeleting) return;
    const hasShared = visibleSelectedItems.some((item) =>
      hasArtifactActiveShares(item, activeShareArtifactIds),
    );
    if (hasShared) {
      setDeleteSharedAck(false);
      setPendingSharedDelete({ items: visibleSelectedItems, batch: true });
      return;
    }
    const deletedIds = await lib.handleBatchDelete(visibleSelectedItems);
    if (deletedIds.length > 0) exitMultiSelect();
  }, [activeShareArtifactIds, exitMultiSelect, lib, visibleSelectedItems]);

  const handleConfirmDeleteShared = useCallback(async () => {
    if (pendingSharedDelete === null) return;
    const pending = pendingSharedDelete;
    setPendingSharedDelete(null);
    setDeleteSharedAck(false);
    if (pending.batch) {
      const deletedIds = await lib.handleBatchDelete(pending.items);
      if (deletedIds.length > 0) exitMultiSelect();
      return;
    }
    const target = pending.items[0];
    if (target !== undefined) await lib.handleDeleteCard(target);
  }, [exitMultiSelect, lib, pendingSharedDelete]);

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

      const cardOpenOrigin =
        resolvedOrigin !== null && resolvedOrigin.status === "alive" && onOpenSession !== undefined
          ? () => onOpenSession(resolvedOrigin.sessionId)
          : item.originThreadId !== null && item.originThreadId.trim().length > 0
            ? () => handleOpenOriginSession(item)
            : undefined;

      return (
        <ArtifactLibraryCard
          key={item.id}
          item={item}
          isTrash={isTrash}
          isBusy={lib.busyId === item.id || lib.batchDeleting}
          isUpdated={changedIds.has(item.id)}
          multiSelectMode={multiSelectMode}
          selected={selectedIds.has(item.id)}
          onToggleSelect={handleToggleSelectCard}
          onOpenInBook={!isTrash ? handleOpenCardInBook : undefined}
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
      changedIds,
      handleOpenCard,
      handleOpenCardInBook,
      handleOpenOriginSession,
      handleRequestDeleteCard,
      handleToggleSelectCard,
      isTrash,
      lib,
      multiSelectMode,
      onOpenSession,
      selectedIds,
      sessionsState.byId,
      t,
    ],
  );

  const activeStageId = !isTrash && !isCompactViewport ? lib.selectedId : null;
  if (activeStageId !== null) lastStageIdRef.current = activeStageId;
  const { mounted: stageMounted, leaving: stageLeaving } = usePresenceExit(
    activeStageId !== null,
    STAGE_EXIT_MS,
  );
  const renderedStageId = activeStageId ?? lastStageIdRef.current;
  const isStageOpen = activeStageId !== null;

  useLayoutEffect(() => {
    const stageEl = stageRef.current;
    stageAnimRef.current?.cancel();
    stageAnimRef.current = null;

    if (!stageMounted || stageEl === null) return;
    if (prefersReducedMotion() || typeof stageEl.animate !== "function") return;

    const containerRect = stageEl.getBoundingClientRect();

    if (stageLeaving) {
      const exitRect = readCardRect(lastStageIdRef.current) ?? stageOriginRef.current;
      const morph = computeOriginMorph(exitRect, containerRect);
      stageEl.style.transformOrigin = morph.transformOrigin;
      const exitDx = Math.round(morph.dx * 0.8 * 10) / 10;
      const exitDy = Math.round(morph.dy * 0.8 * 10) / 10;
      stageAnimRef.current = stageEl.animate(
        [
          {
            transform: "translate3d(0, 0, 0) scale(1)",
            opacity: 1,
            borderRadius: "0px",
          },
          {
            transform: `translate3d(${exitDx}px, ${exitDy}px, 0) scale(0.955)`,
            opacity: 0,
            borderRadius: "14px",
          },
        ],
        {
          duration: STAGE_EXIT_DURATION_MS,
          easing: MOTION_EASE_IN,
          fill: "forwards",
        },
      );
      return;
    }

    const enterRect = stageOriginRef.current ?? readCardRect(lastStageIdRef.current);
    const morph = computeOriginMorph(enterRect, containerRect);
    stageEl.style.transformOrigin = morph.transformOrigin;
    const startScale = morph.hasSourceCard ? 0.945 : 0.97;
    stageAnimRef.current = stageEl.animate(
      [
        {
          transform: `translate3d(${morph.dx}px, ${morph.dy}px, 0) scale(${startScale})`,
          opacity: 0,
          borderRadius: "14px",
        },
        {
          transform: "translate3d(0, 0, 0) scale(1)",
          opacity: 1,
          borderRadius: "0px",
        },
      ],
      {
        duration: STAGE_ENTER_DURATION_MS,
        easing: MOTION_EASE_OUT,
      },
    );
  }, [readCardRect, stageLeaving, stageMounted]);

  useEffect(
    () => () => {
      stageAnimRef.current?.cancel();
      stageAnimRef.current = null;
    },
    [],
  );

  const showFlatGrid =
    !isBookView && !lib.loading && filteredItems.length > 0 && (isTrash || viewMode === "flat");
  const flatGridItemKeys = useMemo(
    () => (showFlatGrid ? filteredItems.map((item) => item.id) : []),
    [filteredItems, showFlatGrid],
  );
  useFlipGrid(flatGridRef, flatGridItemKeys);

  const panelViewKey = isTrash ? "trash" : viewMode;
  const switcherItems = useMemo(() => (isTrash ? [] : filteredItems), [filteredItems, isTrash]);
  const hasSearchQuery = query.trim().length > 0;
  const activeFilterCount = countActiveLibraryFilters(filters);
  const hasExtraFilters = activeFilterCount > 0 || showChangedOnly;
  const isEmptyShowcase =
    tab === "all" && !hasSearchQuery && !hasExtraFilters && !lib.loading && lib.items.length === 0;

  const emptyIcon = useMemo(() => {
    if (isTrash) return Delete02Icon;
    if (tab === "document") return File02Icon;
    if (tab === "diagram") return WorkflowSquare01Icon;
    if (tab === "web") return BrowserIcon;
    if (tab === "data") return Table01Icon;
    if (tab === "image") return Image01Icon;
    return Layers01Icon;
  }, [isTrash, tab]);

  const hasAnyActiveFilter = hasSearchQuery || hasExtraFilters;
  const emptyTitle = hasAnyActiveFilter
    ? t("library.noMatch")
    : isTrash
      ? t("library.emptyTrash")
      : t("library.empty");
  const emptyHint = hasAnyActiveFilter
    ? t("library.noMatchHint")
    : isTrash
      ? t("library.emptyTrashHint", { days: ARTIFACT_TRASH_RETENTION_DAYS })
      : t("library.emptyHint");

  const sharedDeleteDescription = useMemo(() => {
    if (pendingSharedDelete === null) return "";
    const sharedItems = pendingSharedDelete.items.filter((item) =>
      hasArtifactActiveShares(item, activeShareArtifactIds),
    );
    const first = sharedItems[0] ?? pendingSharedDelete.items[0];
    if (first === undefined) return "";
    const label =
      sharedItems.length > 1 ? `${first.title} (+${sharedItems.length - 1})` : first.title;
    return t("share.deleteWithShareDescription", { title: label });
  }, [activeShareArtifactIds, pendingSharedDelete, t]);

  const showChangedBanner =
    !isTrash && !isEmptyShowcase && (changedIds.size > 0 || showChangedOnly);

  return (
    <div ref={pageRef} className={css.page} data-artifacts-library="">
      {isBookView ? (
        <ArtifactProjectBookView
          items={lib.items}
          projectKey={bookProjectKey}
          activeArtifactId={bookActiveId}
          changedIds={changedIds}
          sessionsById={sessionsState.byId}
          onProjectKeyChange={handleBookProjectKeyChange}
          onSelectArtifact={handleSelectBookArtifact}
          onOpenOriginSession={onOpenSession}
          onBackToGrid={() => setViewMode(lastGridMode)}
          onDeleted={() => {
            artifactsStore.notifyMutation();
          }}
          t={t}
        />
      ) : (
        <div
          className={clsx(css.scroller, isStageOpen && css.scrollerReceded)}
          aria-hidden={isStageOpen || undefined}
        >
          <div className={css.container}>
            <header className={css.header} data-window-drag>
              <div className={css.headerLead}>
                <div className={css.headerTitle}>
                  <span className={css.headerIcon} aria-hidden="true">
                    <UiIcon icon={isTrash ? Delete02Icon : Layers01Icon} size={18} />
                  </span>
                  <h1 className={css.title}>{isTrash ? t("kind.trash") : t("library.title")}</h1>
                  {!lib.loading && !isEmptyShowcase && (
                    <span className={css.countBadge} data-artifacts-total-count="">
                      <ArtifactRollingNumber value={filteredItems.length} />
                    </span>
                  )}
                </div>

                {!isTrash && !isEmptyShowcase && (
                  <>
                    <span className={css.headerDivider} aria-hidden="true" />
                    <SlidingTabs
                      kind="tabs"
                      variant="tray"
                      size="md"
                      options={groupTabs}
                      value={viewMode}
                      aria-label={t("library.groupByAria")}
                      onChange={handleViewModeChange}
                      className={css.groupTabs}
                    />
                  </>
                )}
              </div>

              <div className={css.headerActions}>
                <Button
                  size="sm"
                  variant={isTrash ? "outline" : "ghost"}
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

            {isEmptyShowcase && !isTrash ? (
              <ArtifactCreateDeck
                variant="empty"
                creatingManual={creatingManual}
                onCreateBlank={(kind, customTitle) => void handleCreateBlank(kind, customTitle)}
                onCreateDraft={handleQuickCreate}
                t={t}
              />
            ) : (
              <>
                {!isTrash && (
                  <ArtifactCreateDeck
                    variant="compact"
                    creatingManual={creatingManual}
                    onCreateBlank={(kind, customTitle) => void handleCreateBlank(kind, customTitle)}
                    onCreateDraft={handleQuickCreate}
                    t={t}
                  />
                )}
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
                        variant="ghost"
                        size="lg"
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
                    <SearchField
                      className={css.searchField}
                      value={query}
                      onChange={setQuery}
                      onClear={() => setQuery("")}
                      placeholder={t("library.searchPlaceholder")}
                      clearLabel={t("library.searchClear")}
                      aria-label={t("library.searchPlaceholder")}
                    />

                    {!isTrash && (
                      <ArtifactLibraryFilterPopover
                        filters={filters}
                        projects={availableProjects}
                        onChange={setFilters}
                        t={t}
                      />
                    )}

                    {!isTrash && (
                      <button
                        type="button"
                        className={clsx(
                          css.toolbarButton,
                          multiSelectMode && css.toolbarButtonActive,
                        )}
                        aria-pressed={multiSelectMode}
                        data-artifacts-multiselect-toggle=""
                        onClick={() => {
                          if (multiSelectMode) exitMultiSelect();
                          else setMultiSelectMode(true);
                        }}
                      >
                        <UiIcon icon={CheckmarkSquare02Icon} size={13} />
                        <span>{t("library.multiSelect")}</span>
                      </button>
                    )}
                  </div>
                </div>

                {multiSelectMode && !isTrash && (
                  <div
                    className={css.multiSelectBar}
                    role="region"
                    data-artifacts-multiselect-bar=""
                  >
                    <span className={css.multiSelectHint}>{t("library.multiSelectHint")}</span>
                    <button
                      type="button"
                      className={css.inlineBrandAction}
                      disabled={filteredItems.length === 0 || lib.batchDeleting}
                      onClick={handleToggleSelectAllVisible}
                    >
                      {t("library.multiSelectAll", { count: filteredItems.length })}
                    </button>
                    {visibleSelectedItems.length > 0 && (
                      <button
                        type="button"
                        className={css.batchDeleteButton}
                        disabled={lib.batchDeleting}
                        onClick={() => void handleRequestBatchDelete()}
                      >
                        <UiIcon icon={Delete02Icon} size={13} />
                        <span>
                          {t("library.batchDelete", { count: visibleSelectedItems.length })}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={css.inlineMutedAction}
                      disabled={lib.batchDeleting}
                      onClick={exitMultiSelect}
                    >
                      {t("action.cancel")}
                    </button>
                  </div>
                )}

                {showChangedBanner && (
                  <div className={css.changedBanner} role="status" data-artifacts-changed-banner="">
                    <span className={css.changedDot} aria-hidden="true" />
                    <span className={css.changedText}>
                      {t("library.changedBanner", { count: changedIds.size })}
                    </span>
                    <button
                      type="button"
                      className={css.inlineBrandAction}
                      onClick={() => setShowChangedOnly((prev) => !prev)}
                    >
                      {showChangedOnly ? t("library.changedShowAll") : t("library.changedShowOnly")}
                    </button>
                  </div>
                )}

                {isTrash && (
                  <>
                    <div className={css.trashBanner} role="status">
                      <UiIcon icon={Alert02Icon} size={14} />
                      <span>
                        {t("library.trashNotice", { days: ARTIFACT_TRASH_RETENTION_DAYS })}
                      </span>
                    </div>
                    <ActiveSharesPanel
                      shares={lib.activeShares}
                      onRevoke={lib.handleRevokeShare}
                      t={t}
                    />
                  </>
                )}

                <section
                  id="artifacts-gallery-panel"
                  aria-label={t("library.title")}
                  aria-busy={lib.loading || lib.refreshing || undefined}
                >
                  <div key={panelViewKey} className={css.viewPanel}>
                    {lib.loading ? (
                      lib.showSkeleton ? (
                        <div className={css.grid}>
                          <Skeleton height={236} className={css.skeletonCard} />
                          <Skeleton height={236} className={css.skeletonCard} />
                          <Skeleton height={236} className={css.skeletonCard} />
                          <Skeleton height={236} className={css.skeletonCard} />
                        </div>
                      ) : null
                    ) : filteredItems.length === 0 ? (
                      <div className={css.emptyPane}>
                        <span className={css.emptyIconTile} aria-hidden="true">
                          <UiIcon icon={emptyIcon} size={20} />
                        </span>
                        <p className={css.emptyTitle}>{emptyTitle}</p>
                        <p className={css.emptyHint}>{emptyHint}</p>
                        {(hasAnyActiveFilter || (tab !== "all" && !isTrash)) && (
                          <div className={css.emptyActions}>
                            {hasSearchQuery && (
                              <Button size="sm" variant="outline" onClick={() => setQuery("")}>
                                {t("library.searchClear")}
                              </Button>
                            )}
                            {activeFilterCount > 0 && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => setFilters(EMPTY_LIBRARY_FILTERS)}
                              >
                                {t("library.filterClearAll")}
                              </Button>
                            )}
                            {showChangedOnly && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => setShowChangedOnly(false)}
                              >
                                {t("library.changedShowAll")}
                              </Button>
                            )}
                            {tab !== "all" && !isTrash && (
                              <Button size="sm" variant="ghost" onClick={() => setTab("all")}>
                                {t("kind.all")}
                              </Button>
                            )}
                          </div>
                        )}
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
                      </div>
                    ) : !isTrash && viewMode !== "flat" && viewMode !== "book" ? (
                      <>
                        <div className={css.groupList} data-artifacts-group-list={viewMode}>
                          {groups.map((group) => (
                            <ArtifactGroupSection
                              key={group.key}
                              group={group}
                              collapsed={collapsedGroups.has(group.key)}
                              onToggleCollapse={toggleGroupCollapsed}
                              onOpenSession={onOpenSession}
                              onOpenProjectBook={handleOpenProjectBook}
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
                        <div ref={flatGridRef} className={css.grid} data-artifacts-gallery-grid="">
                          {filteredItems.map(renderCard)}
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
                  </div>
                </section>
              </>
            )}
          </div>
        </div>
      )}

      {stageMounted && renderedStageId !== null && (
        <main
          ref={stageRef}
          className={css.fullStage}
          data-leaving={stageLeaving ? "true" : undefined}
        >
          <ArtifactViewer
            artifactId={renderedStageId}
            initialMode={stageInitialMode}
            surface="main"
            sessionsById={sessionsState.byId}
            onOpenOriginSession={onOpenSession}
            switcherItems={switcherItems}
            onSwitchArtifact={(nextId) => {
              setStageInitialMode(undefined);
              artifactsStore.selectLibraryArtifact(nextId);
            }}
            onBack={() => {
              setStageInitialMode(undefined);
              artifactsStore.selectLibraryArtifact(null);
            }}
            onDeleted={() => {
              setStageInitialMode(undefined);
              artifactsStore.selectLibraryArtifact(null);
              artifactsStore.notifyMutation();
            }}
            t={t}
          />
        </main>
      )}

      {isCompactViewport && (
        <BottomSheet
          open={narrowViewerId !== null}
          title={t("tab.title")}
          onClose={() => {
            setStageInitialMode(undefined);
            setNarrowViewerId(null);
          }}
          className={css.sheetRoot}
          bodyClassName={css.sheetBody}
          dataSheet="artifact-library-viewer"
        >
          {narrowViewerId !== null && (
            <ArtifactViewer
              artifactId={narrowViewerId}
              initialMode={stageInitialMode}
              surface="sheet"
              sessionsById={sessionsState.byId}
              onOpenOriginSession={
                onOpenSession !== undefined
                  ? (sessionId) => {
                      setStageInitialMode(undefined);
                      setNarrowViewerId(null);
                      onOpenSession(sessionId);
                    }
                  : undefined
              }
              onBack={() => {
                setStageInitialMode(undefined);
                setNarrowViewerId(null);
              }}
              onDeleted={() => {
                setStageInitialMode(undefined);
                setNarrowViewerId(null);
                artifactsStore.notifyMutation();
              }}
              t={t}
            />
          )}
        </BottomSheet>
      )}

      <RiskConfirmation
        open={pendingSharedDelete !== null}
        title={t("share.deleteWithShareTitle")}
        description={sharedDeleteDescription}
        acknowledgeLabel={t("share.deleteWithShareAcknowledge")}
        cancelLabel={t("action.cancel")}
        closeLabel={t("action.close")}
        confirmLabel={t("action.delete")}
        acknowledged={deleteSharedAck}
        disabled={lib.busyId !== null || lib.batchDeleting}
        onAcknowledgedChange={setDeleteSharedAck}
        onCancel={() => {
          setPendingSharedDelete(null);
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
