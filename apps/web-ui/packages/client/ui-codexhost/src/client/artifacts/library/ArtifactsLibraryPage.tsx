/** CodexHost Artifacts library: minimalist top bar, lightweight perspective/kind filter strip, dismissible templates, and gallery/list/project/session/book views. */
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
  DangerTriangleIcon,
  FileIcon,
  GalleryIcon,
  LayersIcon,
  TableIcon,
  TrashBinTrashIcon,
  WorkflowIcon,
} from "@solar-icons/react/linear";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  ARTIFACT_TRASH_RETENTION_DAYS,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  BrowserWindowIcon,
  BottomSheet,
  Button,
  RiskConfirmation,
  Skeleton,
  Toast,
  UiIcon,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { createUserArtifact, DEFAULT_BLANK_EXCALIDRAW_CONTENT } from "../artifacts-api-extra.ts";
import { artifactsStore, type ArtifactViewerMode } from "../artifacts-store.ts";
import {
  groupArtifactsForLibrary,
  resolveLibraryProjects,
  resolveOriginSession,
  type LibraryGroupBy,
} from "../session-binding.ts";
import { ArtifactViewer } from "../viewer/ArtifactViewer.tsx";
import { ActiveSharesPanel } from "./ActiveSharesPanel.tsx";
import { ArtifactGroupSection } from "./ArtifactGroupSection.tsx";
import { ArtifactLibraryCard } from "./ArtifactLibraryCard.tsx";
import {
  ArtifactLibraryHeader,
  type LibraryViewMode,
  type SpecificArtifactKind,
} from "./ArtifactLibraryHeader.tsx";
import { ArtifactListRow } from "./ArtifactListRow.tsx";
import { ArtifactProjectBookView } from "./ArtifactProjectBookView.tsx";
import { ArtifactTemplateStrip } from "./ArtifactTemplateStrip.tsx";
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
  readLibraryLayout,
  readTemplatesDismissed,
  writeLastVisitAt,
  writeLibraryLayout,
  writeTemplatesDismissed,
  type ArtifactLibraryFilters,
  type LibraryLayoutMode,
} from "./library-filters.ts";
import {
  useArtifactsLibrary,
  useLibraryOriginSummaries,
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
  readonly loadSessionSummary?: ((id: SessionId) => Promise<void>) | undefined;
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

type SessionEntry = SessionListState["byId"][SessionId];

function areSessionOriginFieldsEqual(
  a: SessionEntry | undefined,
  b: SessionEntry | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const metaA = a.projectionValues?.sessionListMetadata;
  const metaB = b.projectionValues?.sessionListMetadata;
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.displayTitle === b.displayTitle &&
    a.cwd === b.cwd &&
    metaA?.projectPath === metaB?.projectPath &&
    metaA?.projectless === metaB?.projectless
  );
}

function extractRelevantOriginSessions(
  items: readonly ArtifactSummary[],
  sessionsById: SessionListState["byId"],
): SessionListState["byId"] {
  const next: Record<SessionId, SessionEntry> = {};
  const checkedOriginIds = new Set<string>();
  for (const item of items) {
    const originId = item.originThreadId?.trim();
    if (!originId || checkedOriginIds.has(originId)) continue;
    checkedOriginIds.add(originId);
    const resolved = resolveOriginSession(originId, sessionsById);
    if (resolved.status !== "alive") continue;
    const session = sessionsById[resolved.sessionId as SessionId];
    if (session !== undefined) {
      next[session.id] = session;
    }
  }
  return next;
}

function areRelevantSessionMapsEqual(
  prev: SessionListState["byId"],
  next: SessionListState["byId"],
): boolean {
  const prevKeys = Object.keys(prev) as SessionId[];
  const nextKeys = Object.keys(next) as SessionId[];
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of nextKeys) {
    if (!areSessionOriginFieldsEqual(prev[key], next[key])) return false;
  }
  return true;
}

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

export function ArtifactsLibraryPage({
  sessionsList,
  loadSessionSummary,
  onOpenSession,
  onClose,
  t,
}: ArtifactsLibraryPageProps): ReactNode {
  const pageRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);
  const stageOriginRef = useRef<MotionRectLike | null>(null);
  const stageAnimRef = useRef<Animation | null>(null);
  const lastStageIdRef = useRef<string | null>(null);
  const lastNarrowViewerIdRef = useRef<string | null>(null);
  const flatGridRef = useRef<HTMLDivElement | null>(null);
  const toastSeqRef = useRef(1);
  const [pageWidth, setPageWidth] = useState(() =>
    typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1120,
  );
  const [tab, setTab] = useState<LibraryTab>("all");
  const [viewMode, setViewMode] = useState<LibraryViewMode>("flat");
  const [lastGridMode, setLastGridMode] = useState<LibraryGroupBy>("flat");
  const [layout, setLayout] = useState<LibraryLayoutMode>(() => readLibraryLayout());
  const [templatesDismissed, setTemplatesDismissed] = useState<boolean>(() =>
    readTemplatesDismissed(),
  );
  const [createPopoverOpen, setCreatePopoverOpen] = useState(false);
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

  const handleLayoutChange = useCallback((nextLayout: LibraryLayoutMode) => {
    setLayout(nextLayout);
    writeLibraryLayout(nextLayout);
  }, []);

  const handleDismissTemplates = useCallback(() => {
    setTemplatesDismissed(true);
    writeTemplatesDismissed(true);
  }, []);

  const handleShowTemplates = useCallback(() => {
    setTemplatesDismissed(false);
    writeTemplatesDismissed(false);
  }, []);

  const handleToggleTrash = useCallback(() => {
    setTab((current) => (current === "trash" ? "all" : "trash"));
    setNarrowViewerId(null);
  }, []);

  const handleBackFromTrash = useCallback(() => {
    setTab("all");
    setNarrowViewerId(null);
  }, []);

  const handleToggleMultiSelect = useCallback(() => {
    if (multiSelectMode) exitMultiSelect();
    else setMultiSelectMode(true);
  }, [exitMultiSelect, multiSelectMode]);

  const activeShareArtifactIds = useMemo(
    () => new Set(lib.activeShares.map((share) => share.artifactId)),
    [lib.activeShares],
  );

  const relevantSessionsRef = useRef<SessionListState["byId"]>(EMPTY_SESSIONS_STATE.byId);
  const relevantSessionsById = useMemo(() => {
    const next = extractRelevantOriginSessions(lib.items, sessionsState.byId);
    if (areRelevantSessionMapsEqual(relevantSessionsRef.current, next)) {
      return relevantSessionsRef.current;
    }
    relevantSessionsRef.current = next;
    return next;
  }, [lib.items, sessionsState.byId]);

  const { items: libraryItems, missingOriginIds } = useMemo(
    () => resolveLibraryProjects(lib.items, relevantSessionsById),
    [lib.items, relevantSessionsById],
  );
  useLibraryOriginSummaries(
    missingOriginIds,
    !isTrash && sessionsState.phase === "ready" ? loadSessionSummary : undefined,
  );
  const availableProjects = useMemo(() => extractLibraryProjects(libraryItems), [libraryItems]);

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
        : filterLibraryItems(libraryItems, {
            filters,
            activeShareArtifactIds,
            showChangedOnly,
            changedIds,
          }),
    [
      activeShareArtifactIds,
      changedIds,
      filters,
      isTrash,
      lib.items,
      libraryItems,
      showChangedOnly,
    ],
  );

  const groups = useMemo(
    () =>
      isTrash || viewMode === "flat" || viewMode === "book"
        ? []
        : groupArtifactsForLibrary(filteredItems, viewMode, {
            sessionsById: relevantSessionsById,
            labels: {
              deletedSession: t("library.deletedSession"),
              unlinkedSession: t("library.unlinkedSession"),
              unlinkedProject: t("library.unlinkedProject"),
              untitledSession: t("library.untitledSession"),
            },
          }),
    [filteredItems, isTrash, relevantSessionsById, t, viewMode],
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
      if (nextMode === "flat") {
        setTab("all");
        setNarrowViewerId(null);
      }
      setLastGridMode(nextMode);
      setViewMode(nextMode);
    },
    [exitMultiSelect, filters.projects, viewMode],
  );

  const handleKindToggle = useCallback((kind: SpecificArtifactKind) => {
    setTab((current) => (current === kind ? "all" : kind));
    setNarrowViewerId(null);
  }, []);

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

  const handleOpenCardOrigin = useCallback(
    (item: ArtifactSummary) => {
      const resolved = resolveOriginSession(item.originThreadId, relevantSessionsRef.current);
      if (resolved.status === "alive" && onOpenSession !== undefined) {
        onOpenSession(resolved.sessionId);
        return;
      }
      if (item.originThreadId !== null && item.originThreadId.trim().length > 0) {
        handleOpenOriginSession(item);
      }
    },
    [handleOpenOriginSession, onOpenSession],
  );

  const { handleRenameCard, handleRestore } = lib;

  const handleRestoreCard = useCallback(
    (candidate: ArtifactSummary) => {
      void handleRestore(candidate);
    },
    [handleRestore],
  );

  const handleRequestPurge = useCallback((candidate: ArtifactSummary) => {
    setPurgeAck(false);
    setPurgeTarget(candidate);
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

  const renderItem = useCallback(
    (item: ArtifactSummary): ReactNode => {
      const hasOrigin =
        !isTrash && item.originThreadId !== null && item.originThreadId.trim().length > 0;

      const commonProps = {
        item,
        isTrash,
        isBusy: lib.busyId === item.id || lib.batchDeleting,
        isUpdated: changedIds.has(item.id),
        multiSelectMode,
        selected: selectedIds.has(item.id),
        onToggleSelect: handleToggleSelectCard,
        onOpenInBook: !isTrash ? handleOpenCardInBook : undefined,
        onOpenOriginSession: hasOrigin ? handleOpenCardOrigin : undefined,
        onOpen: handleOpenCard,
        onRename: handleRenameCard,
        onDelete: handleRequestDeleteCard,
        onRestore: handleRestoreCard,
        onRequestPurge: handleRequestPurge,
        t,
      };

      return layout === "list" ? (
        <ArtifactListRow key={item.id} {...commonProps} />
      ) : (
        <ArtifactLibraryCard
          key={item.id}
          {...commonProps}
          lightweightWebPreview={isCompactViewport || undefined}
        />
      );
    },
    [
      changedIds,
      handleOpenCard,
      handleOpenCardInBook,
      handleOpenCardOrigin,
      handleRenameCard,
      handleRequestDeleteCard,
      handleRequestPurge,
      handleRestoreCard,
      handleToggleSelectCard,
      isCompactViewport,
      isTrash,
      layout,
      lib.batchDeleting,
      lib.busyId,
      multiSelectMode,
      selectedIds,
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
  if (narrowViewerId !== null) lastNarrowViewerIdRef.current = narrowViewerId;
  const renderedNarrowViewerId = narrowViewerId ?? lastNarrowViewerIdRef.current;
  const isNarrowSheetOpen = isCompactViewport && narrowViewerId !== null;
  const isScrollerBlocked = isStageOpen || isNarrowSheetOpen;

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
          { transform: "translate3d(0, 0, 0) scale(1)", opacity: 1, borderRadius: "0px" },
          {
            transform: `translate3d(${exitDx}px, ${exitDy}px, 0) scale(0.955)`,
            opacity: 0,
            borderRadius: "14px",
          },
        ],
        { duration: STAGE_EXIT_DURATION_MS, easing: MOTION_EASE_IN, fill: "forwards" },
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
        { transform: "translate3d(0, 0, 0) scale(1)", opacity: 1, borderRadius: "0px" },
      ],
      { duration: STAGE_ENTER_DURATION_MS, easing: MOTION_EASE_OUT },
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
    !isBookView &&
    layout === "grid" &&
    !lib.loading &&
    filteredItems.length > 0 &&
    (isTrash || viewMode === "flat");
  const flatGridItemKeys = useMemo(
    () => (showFlatGrid ? filteredItems.map((item) => item.id) : []),
    [filteredItems, showFlatGrid],
  );
  useFlipGrid(flatGridRef, flatGridItemKeys);

  const panelViewKey = `${isTrash ? "trash" : viewMode}:${layout}`;
  const switcherItems = useMemo(() => (isTrash ? [] : filteredItems), [filteredItems, isTrash]);
  const hasSearchQuery = query.trim().length > 0;
  const activeFilterCount = countActiveLibraryFilters(filters);
  const hasExtraFilters = activeFilterCount > 0 || showChangedOnly;
  const isEmptyShowcase =
    tab === "all" && !hasSearchQuery && !hasExtraFilters && !lib.loading && lib.items.length === 0;

  const showTemplates =
    !isTrash && !hasSearchQuery && !hasExtraFilters && tab === "all" && !templatesDismissed;

  const emptyIcon = useMemo(() => {
    if (isTrash) return TrashBinTrashIcon;
    if (tab === "document") return FileIcon;
    if (tab === "diagram") return WorkflowIcon;
    if (tab === "web") return BrowserWindowIcon;
    if (tab === "data") return TableIcon;
    if (tab === "image") return GalleryIcon;
    return LayersIcon;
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
          items={libraryItems}
          projectKey={bookProjectKey}
          activeArtifactId={bookActiveId}
          changedIds={changedIds}
          sessionsById={relevantSessionsById}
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
          className={clsx(
            css.scroller,
            isStageOpen && css.scrollerReceded,
            !isStageOpen && isNarrowSheetOpen && css.scrollerSheetBacked,
          )}
          aria-hidden={isScrollerBlocked || undefined}
          inert={isScrollerBlocked || undefined}
        >
          <div className={css.container}>
            <ArtifactLibraryHeader
              isTrash={isTrash}
              loading={lib.loading}
              totalCount={filteredItems.length}
              tab={tab}
              viewMode={viewMode}
              layout={layout}
              query={query}
              filters={filters}
              availableProjects={availableProjects}
              multiSelectMode={multiSelectMode}
              createPopoverOpen={createPopoverOpen}
              creatingManual={creatingManual}
              templatesDismissed={templatesDismissed}
              onQueryChange={setQuery}
              onToggleTrash={handleToggleTrash}
              onBackFromTrash={handleBackFromTrash}
              onViewModeChange={handleViewModeChange}
              onKindToggle={handleKindToggle}
              onFiltersChange={setFilters}
              onToggleMultiSelect={handleToggleMultiSelect}
              onLayoutChange={handleLayoutChange}
              onCreatePopoverOpenChange={setCreatePopoverOpen}
              onShowTemplates={handleShowTemplates}
              onCreateBlank={(kind, customTitle) => void handleCreateBlank(kind, customTitle)}
              onCreateDraft={handleQuickCreate}
              onClose={onClose}
              t={t}
            />

            {showTemplates && (
              <ArtifactTemplateStrip
                creatingManual={creatingManual}
                onDismiss={handleDismissTemplates}
                onCreateBlank={(kind) => void handleCreateBlank(kind)}
                onCreateDraft={handleQuickCreate}
                onOpenCreatePopover={() => setCreatePopoverOpen(true)}
                t={t}
              />
            )}

            {multiSelectMode && !isTrash && (
              <div className={css.multiSelectBar} role="region" data-artifacts-multiselect-bar="">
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
                    <UiIcon icon={TrashBinTrashIcon} size={13} />
                    <span>{t("library.batchDelete", { count: visibleSelectedItems.length })}</span>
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
                  <UiIcon icon={DangerTriangleIcon} size={14} />
                  <span>{t("library.trashNotice", { days: ARTIFACT_TRASH_RETENTION_DAYS })}</span>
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
                    layout === "list" ? (
                      <div className={css.list}>
                        <Skeleton height={46} className={css.skeletonRow} />
                        <Skeleton height={46} className={css.skeletonRow} />
                        <Skeleton height={46} className={css.skeletonRow} />
                        <Skeleton height={46} className={css.skeletonRow} />
                      </div>
                    ) : (
                      <div className={css.grid}>
                        <Skeleton height={220} className={css.skeletonCard} />
                        <Skeleton height={220} className={css.skeletonCard} />
                        <Skeleton height={220} className={css.skeletonCard} />
                        <Skeleton height={220} className={css.skeletonCard} />
                      </div>
                    )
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
                          layout={layout}
                          collapsed={collapsedGroups.has(group.key)}
                          onToggleCollapse={toggleGroupCollapsed}
                          onOpenSession={onOpenSession}
                          onOpenProjectBook={handleOpenProjectBook}
                          renderItem={renderItem}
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
                    {layout === "list" ? (
                      <div className={css.list} data-artifacts-gallery-list="">
                        {filteredItems.map(renderItem)}
                      </div>
                    ) : (
                      <div ref={flatGridRef} className={css.grid} data-artifacts-gallery-grid="">
                        {filteredItems.map(renderItem)}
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
                  </>
                )}
              </div>
            </section>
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
            sessionsById={relevantSessionsById}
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
          {renderedNarrowViewerId !== null && (
            <ArtifactViewer
              artifactId={renderedNarrowViewerId}
              initialMode={stageInitialMode}
              surface="sheet"
              sessionsById={relevantSessionsById}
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
