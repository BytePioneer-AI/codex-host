/** Dual-pane Project Knowledge Book view with collapsible folder tree and full ArtifactViewer stage. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  BookOpen01Icon,
  Folder01Icon,
  SidebarLeft01Icon,
  UnfoldMoreIcon,
} from "@hugeicons/core-free-icons";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ArtifactKind, ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Menu,
  SearchField,
  SlidingListHighlight,
  Tooltip,
  UiIcon,
  usePresenceExit,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactKindIconData } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactViewer } from "../viewer/ArtifactViewer.tsx";
import {
  PROJECT_BOOK_ALL_KEY,
  buildProjectBookTree,
  findBookAncestorFolderIds,
  normalizeBookProjectKey,
  resolveAdjacentBookArtifact,
  type ProjectBookTreeNode,
} from "./project-book-tree.ts";
import { MOTION_EASE_OUT, prefersReducedMotion } from "./use-flip-grid.ts";
import css from "./ArtifactProjectBookView.module.css";

const NARROW_BREAKPOINT_PX = 768;
const DRAWER_EXIT_MS = 200;
const DOC_SWITCH_DURATION_MS = 160;

export interface ArtifactProjectBookViewProps {
  readonly items: readonly ArtifactSummary[];
  readonly projectKey: string;
  readonly activeArtifactId: string | null;
  readonly changedIds: ReadonlySet<string>;
  readonly sessionsById?: SessionListState["byId"] | undefined;
  readonly onProjectKeyChange: (projectKey: string) => void;
  readonly onSelectArtifact: (artifactId: string | null) => void;
  readonly onOpenOriginSession?: ((sessionId: string) => void) | undefined;
  readonly onBackToGrid: () => void;
  readonly onDeleted?: ((artifactId: string) => void) | undefined;
  readonly t: ArtifactsTranslate;
}

export function ArtifactProjectBookView({
  items,
  projectKey,
  activeArtifactId,
  changedIds,
  sessionsById,
  onProjectKeyChange,
  onSelectArtifact,
  onOpenOriginSession,
  onBackToGrid,
  onDeleted,
  t,
}: ArtifactProjectBookViewProps): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const treeScrollRef = useRef<HTMLDivElement | null>(null);
  const readerCanvasRef = useRef<HTMLDivElement | null>(null);
  const prevActiveDocIdRef = useRef<string | null>(null);
  const readerAnimRef = useRef<Animation | null>(null);
  const [narrowLayout, setNarrowLayout] = useState(
    () => typeof window !== "undefined" && window.innerWidth < NARROW_BREAKPOINT_PX,
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [bookQuery, setBookQuery] = useState("");
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(() => new Set());

  const { mounted: drawerMounted, leaving: drawerLeaving } = usePresenceExit(
    narrowLayout && drawerOpen,
    DRAWER_EXIT_MS,
  );

  useEffect(() => {
    const el = rootRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (el.clientWidth > 0) setNarrowLayout(el.clientWidth < NARROW_BREAKPOINT_PX);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!narrowLayout || !drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen, narrowLayout]);

  const kindLabels = useMemo<Record<ArtifactKind, string>>(
    () => ({
      document: t("kind.document"),
      diagram: t("kind.diagram"),
      web: t("kind.web"),
      data: t("kind.data"),
      image: t("kind.image"),
    }),
    [t],
  );

  const tree = useMemo(
    () =>
      buildProjectBookTree(items, {
        projectKey,
        query: bookQuery,
        kindLabels,
        unlinkedProjectLabel: t("library.unlinkedProject"),
      }),
    [bookQuery, items, kindLabels, projectKey, t],
  );

  const projectItemsSet = useMemo(() => {
    const ids = new Set<string>();
    for (const item of items) {
      if (
        tree.projectKey === PROJECT_BOOK_ALL_KEY ||
        normalizeBookProjectKey(item.projectPath) === tree.projectKey
      ) {
        ids.add(item.id);
      }
    }
    return ids;
  }, [items, tree.projectKey]);

  const resolvedActiveId = useMemo(() => {
    if (activeArtifactId !== null && projectItemsSet.has(activeArtifactId)) {
      return activeArtifactId;
    }
    return tree.flatOrder[0]?.id ?? null;
  }, [activeArtifactId, projectItemsSet, tree.flatOrder]);

  useEffect(() => {
    if (resolvedActiveId !== activeArtifactId) {
      onSelectArtifact(resolvedActiveId);
    }
  }, [activeArtifactId, onSelectArtifact, resolvedActiveId]);

  useEffect(() => {
    if (resolvedActiveId === null) return;
    const ancestors = findBookAncestorFolderIds(tree.nodes, resolvedActiveId);
    if (ancestors.length === 0) return;
    setCollapsedFolders((prev) => {
      let changed = false;
      for (const id of ancestors) {
        if (prev.has(id)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set(prev);
      for (const id of ancestors) next.delete(id);
      return next;
    });
  }, [resolvedActiveId, tree.nodes]);

  useEffect(() => {
    if (resolvedActiveId === null) return;
    const container = treeScrollRef.current;
    if (container === null) return;
    const row = container.querySelector<HTMLElement>(
      `[data-book-artifact-id="${CSS.escape(resolvedActiveId)}"]`,
    );
    row?.scrollIntoView({ block: "nearest" });
  }, [resolvedActiveId]);

  useLayoutEffect(() => {
    const prevId = prevActiveDocIdRef.current;
    prevActiveDocIdRef.current = resolvedActiveId;
    if (prevId === null || resolvedActiveId === null || prevId === resolvedActiveId) return;

    const canvasEl = readerCanvasRef.current;
    readerAnimRef.current?.cancel();
    readerAnimRef.current = null;
    if (canvasEl === null || prefersReducedMotion() || typeof canvasEl.animate !== "function") {
      return;
    }

    readerAnimRef.current = canvasEl.animate(
      [
        { opacity: 0.72, transform: "translate3d(0, 4px, 0)" },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration: DOC_SWITCH_DURATION_MS,
        easing: MOTION_EASE_OUT,
      },
    );
  }, [resolvedActiveId]);

  useEffect(
    () => () => {
      readerAnimRef.current?.cancel();
      readerAnimRef.current = null;
    },
    [],
  );

  const activeIndex = useMemo(
    () =>
      resolvedActiveId === null
        ? -1
        : tree.flatOrder.findIndex((item) => item.id === resolvedActiveId),
    [resolvedActiveId, tree.flatOrder],
  );

  const prevArtifact = useMemo(
    () => resolveAdjacentBookArtifact(tree.flatOrder, resolvedActiveId, -1),
    [resolvedActiveId, tree.flatOrder],
  );

  const nextArtifact = useMemo(
    () => resolveAdjacentBookArtifact(tree.flatOrder, resolvedActiveId, 1),
    [resolvedActiveId, tree.flatOrder],
  );

  const currentProjectLabel = useMemo(() => {
    if (tree.projectKey === PROJECT_BOOK_ALL_KEY) return t("library.bookAllProjects");
    const found = tree.projects.find((proj) => proj.key === tree.projectKey);
    return found?.label ?? t("library.bookAllProjects");
  }, [t, tree.projectKey, tree.projects]);

  const currentProjectCount = useMemo(() => {
    if (tree.projectKey === PROJECT_BOOK_ALL_KEY) return items.length;
    const found = tree.projects.find((proj) => proj.key === tree.projectKey);
    return found?.count ?? 0;
  }, [items.length, tree.projectKey, tree.projects]);

  const projectMenuItems = useMemo<readonly MenuEntry[]>(() => {
    const entries: MenuEntry[] = [
      {
        id: PROJECT_BOOK_ALL_KEY,
        label: t("library.bookAllProjects"),
        icon: <UiIcon icon={BookOpen01Icon} size={14} />,
        value: String(items.length),
      },
    ];
    if (tree.projects.length > 0) {
      entries.push({ type: "separator", id: "book-project-sep" });
      for (const proj of tree.projects) {
        entries.push({
          id: proj.key,
          label: proj.label,
          icon: <UiIcon icon={Folder01Icon} size={14} />,
          value: String(proj.count),
        });
      }
    }
    return entries;
  }, [items.length, t, tree.projects]);

  const guardViewerNavRef = useRef<((action: () => void) => void) | null>(null);

  const runGuardedNav = useCallback((action: () => void) => {
    const guard = guardViewerNavRef.current;
    if (guard !== null) {
      guard(action);
      return;
    }
    action();
  }, []);

  const handleSelectArtifact = useCallback(
    (artifactId: string) => {
      if (artifactId === resolvedActiveId) {
        if (narrowLayout) setDrawerOpen(false);
        return;
      }
      runGuardedNav(() => {
        onSelectArtifact(artifactId);
        if (narrowLayout) setDrawerOpen(false);
      });
    },
    [narrowLayout, onSelectArtifact, resolvedActiveId, runGuardedNav],
  );

  const handleToggleFolder = useCallback((folderId: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);

  const handleTreeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
        return;
      }
      const adjacent = resolveAdjacentBookArtifact(
        tree.flatOrder,
        resolvedActiveId,
        event.key === "ArrowDown" ? 1 : -1,
      );
      if (adjacent === null) return;
      event.preventDefault();
      handleSelectArtifact(adjacent.id);
    },
    [handleSelectArtifact, resolvedActiveId, tree.flatOrder],
  );

  const handleArtifactDeleted = useCallback(
    (deletedId: string) => {
      const fallback =
        resolveAdjacentBookArtifact(tree.flatOrder, deletedId, 1) ??
        resolveAdjacentBookArtifact(tree.flatOrder, deletedId, -1);
      onSelectArtifact(fallback?.id ?? null);
      onDeleted?.(deletedId);
    },
    [onDeleted, onSelectArtifact, tree.flatOrder],
  );

  const handleToggleSidebar = useCallback(() => {
    if (narrowLayout) setDrawerOpen((open) => !open);
    else setSidebarCollapsed((collapsed) => !collapsed);
  }, [narrowLayout]);

  const sidebarVisible = narrowLayout ? drawerOpen : !sidebarCollapsed;
  const hasSearch = bookQuery.trim().length > 0;

  const renderTreeNodes = (nodes: readonly ProjectBookTreeNode[], depth: number): ReactNode =>
    nodes.map((node) => {
      if (node.type === "folder") {
        const isCollapsed = !hasSearch && collapsedFolders.has(node.id);
        return (
          <div key={node.id} className={css.treeBranch}>
            <button
              type="button"
              data-book-tree-row=""
              className={clsx(css.folderRow, node.folderKind === "project" && css.folderRowProject)}
              aria-expanded={!isCollapsed}
              style={{ paddingLeft: `${depth * 14 + 8}px` }}
              title={node.subtitle ?? node.name}
              onClick={() => handleToggleFolder(node.id)}
            >
              <span
                className={clsx(css.folderChevron, isCollapsed && css.folderChevronCollapsed)}
                aria-hidden="true"
              >
                <UiIcon icon={ArrowDown01Icon} size={12} />
              </span>
              <span className={css.folderIcon} aria-hidden="true">
                <UiIcon icon={Folder01Icon} size={14} />
              </span>
              <span className={css.folderName}>{node.name}</span>
              <span className={css.folderCount}>{String(node.count)}</span>
            </button>
            {!isCollapsed && (
              <div className={css.treeChildren}>{renderTreeNodes(node.children, depth + 1)}</div>
            )}
          </div>
        );
      }

      const item = node.artifact;
      const isActive = item.id === resolvedActiveId;
      const isUnread = changedIds.has(item.id);
      return (
        <button
          key={node.id}
          type="button"
          data-book-tree-row=""
          data-book-artifact-id={item.id}
          data-active={isActive ? "true" : undefined}
          aria-current={isActive ? "page" : undefined}
          className={clsx(css.artifactRow, isActive && css.artifactRowActive)}
          style={{ paddingLeft: `${depth * 14 + 12}px` }}
          title={node.displayPath ? `${item.title} (${node.displayPath})` : item.title}
          onClick={() => handleSelectArtifact(item.id)}
        >
          <span className={css.artifactKindIcon} data-artifact-kind={item.kind} aria-hidden="true">
            <UiIcon icon={artifactKindIconData(item.kind)} size={14} />
          </span>
          <span className={css.artifactTitle}>{item.title}</span>
          <span className={css.artifactVersion}>v{String(item.headVersion)}</span>
          {isUnread && <span className={css.unreadDot} aria-hidden="true" />}
        </button>
      );
    });

  const sidebarContent = (
    <>
      <div className={css.sidebarTop} data-window-drag>
        <div className={css.sidebarHeaderRow}>
          <button
            type="button"
            className={css.backButton}
            data-book-back-to-grid=""
            onClick={() => runGuardedNav(onBackToGrid)}
          >
            <UiIcon icon={ArrowLeft01Icon} size={14} />
            <span>{t("library.bookBackToGrid")}</span>
          </button>
          <Tooltip label={t("library.bookToggleSidebar")} side="bottom">
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("library.bookToggleSidebar")}
              onClick={handleToggleSidebar}
            >
              <UiIcon icon={SidebarLeft01Icon} size={15} />
            </button>
          </Tooltip>
        </div>

        <Menu
          open={projectMenuOpen}
          onClose={() => setProjectMenuOpen(false)}
          items={projectMenuItems}
          selectedId={tree.projectKey}
          onSelect={(nextKey) => {
            setProjectMenuOpen(false);
            if (nextKey === tree.projectKey) return;
            runGuardedNav(() => onProjectKeyChange(nextKey));
          }}
          align="start"
          portal
          anchor={
            <button
              type="button"
              className={css.projectPicker}
              aria-label={t("library.bookProjectAria")}
              aria-expanded={projectMenuOpen}
              onClick={() => setProjectMenuOpen((open) => !open)}
            >
              <span className={css.projectPickerIcon} aria-hidden="true">
                <UiIcon
                  icon={tree.projectKey === PROJECT_BOOK_ALL_KEY ? BookOpen01Icon : Folder01Icon}
                  size={14}
                />
              </span>
              <span className={css.projectPickerLabel}>{currentProjectLabel}</span>
              <span className={css.projectPickerCount}>{String(currentProjectCount)}</span>
              <span className={css.projectPickerCaret} aria-hidden="true">
                <UiIcon icon={UnfoldMoreIcon} size={13} />
              </span>
            </button>
          }
        />

        <SearchField
          className={css.searchField}
          value={bookQuery}
          onChange={setBookQuery}
          onClear={() => setBookQuery("")}
          placeholder={t("library.bookSearchPlaceholder")}
          clearLabel={t("library.searchClear")}
          aria-label={t("library.bookSearchPlaceholder")}
        />
      </div>

      <div
        ref={treeScrollRef}
        className={css.treeViewport}
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
      >
        {tree.nodes.length === 0 ? (
          <div className={css.treeEmpty}>
            <p className={css.treeEmptyText}>{t("library.bookEmpty")}</p>
            {hasSearch && (
              <Button size="sm" variant="ghost" onClick={() => setBookQuery("")}>
                {t("library.searchClear")}
              </Button>
            )}
          </div>
        ) : (
          <SlidingListHighlight
            className={css.treeList}
            itemSelector="[data-book-tree-row]"
            indicatorClassName={css.slideIndicator}
          >
            {renderTreeNodes(tree.nodes, 0)}
          </SlidingListHighlight>
        )}
      </div>

      {tree.flatOrder.length >= 2 && (
        <footer className={css.sidebarFooter}>
          <span className={css.pagerStatus}>
            {activeIndex >= 0 ? activeIndex + 1 : 1} / {tree.flatOrder.length}
          </span>
          <div className={css.pagerButtons}>
            <button
              type="button"
              className={css.pagerBtn}
              disabled={prevArtifact === null}
              onClick={() => {
                if (prevArtifact !== null) handleSelectArtifact(prevArtifact.id);
              }}
            >
              <UiIcon icon={ArrowLeft01Icon} size={13} />
              <span>{t("library.bookPrev")}</span>
            </button>
            <button
              type="button"
              className={css.pagerBtn}
              disabled={nextArtifact === null}
              onClick={() => {
                if (nextArtifact !== null) handleSelectArtifact(nextArtifact.id);
              }}
            >
              <span>{t("library.bookNext")}</span>
              <UiIcon icon={ArrowRight01Icon} size={13} />
            </button>
          </div>
        </footer>
      )}
    </>
  );

  return (
    <div ref={rootRef} className={css.root} data-artifacts-project-book="">
      {narrowLayout ? (
        drawerMounted && (
          <>
            <div
              className={css.drawerBackdrop}
              data-leaving={drawerLeaving ? "true" : undefined}
              aria-hidden="true"
              onClick={() => setDrawerOpen(false)}
            />
            <aside
              className={clsx(css.sidebar, css.sidebarDrawer)}
              data-leaving={drawerLeaving ? "true" : undefined}
              aria-label={t("library.bookSidebarAria")}
              aria-hidden={drawerLeaving || undefined}
            >
              <div className={css.sidebarInner}>{sidebarContent}</div>
            </aside>
          </>
        )
      ) : (
        <aside
          className={clsx(css.sidebar, sidebarCollapsed && css.sidebarCollapsed)}
          aria-label={t("library.bookSidebarAria")}
          aria-hidden={sidebarCollapsed || undefined}
        >
          <div className={css.sidebarInner}>{sidebarContent}</div>
        </aside>
      )}

      <main className={css.readerStage}>
        {!sidebarVisible && resolvedActiveId === null && (
          <Tooltip label={t("library.bookToggleSidebar")} side="right">
            <button
              type="button"
              className={css.expandSidebarBtn}
              aria-label={t("library.bookToggleSidebar")}
              onClick={handleToggleSidebar}
            >
              <UiIcon icon={SidebarLeft01Icon} size={15} />
            </button>
          </Tooltip>
        )}

        {resolvedActiveId !== null ? (
          <div ref={readerCanvasRef} className={css.readerCanvas}>
            <ArtifactViewer
              artifactId={resolvedActiveId}
              surface="main"
              disableWindowDrag={narrowLayout && drawerMounted}
              sessionsById={sessionsById}
              onOpenOriginSession={onOpenOriginSession}
              switcherItems={tree.flatOrder}
              onSwitchArtifact={handleSelectArtifact}
              guardNavigationRef={guardViewerNavRef}
              onDeleted={handleArtifactDeleted}
              leadingSlot={
                !sidebarVisible ? (
                  <Tooltip label={t("library.bookToggleSidebar")} side="bottom">
                    <button
                      type="button"
                      className={css.iconButton}
                      aria-label={t("library.bookToggleSidebar")}
                      onClick={handleToggleSidebar}
                    >
                      <UiIcon icon={SidebarLeft01Icon} size={15} />
                    </button>
                  </Tooltip>
                ) : undefined
              }
              t={t}
            />
          </div>
        ) : (
          <div className={css.emptyCanvas}>
            <div className={css.emptyCard}>
              <span className={css.emptyIconTile} aria-hidden="true">
                <UiIcon icon={BookOpen01Icon} size={22} />
              </span>
              <h2 className={css.emptyTitle}>{t("library.bookEmpty")}</h2>
              <p className={css.emptyHint}>{t("library.bookEmptyHint")}</p>
              <div className={css.emptyActions}>
                {hasSearch && (
                  <Button size="sm" variant="outline" onClick={() => setBookQuery("")}>
                    {t("library.searchClear")}
                  </Button>
                )}
                {tree.projectKey !== PROJECT_BOOK_ALL_KEY && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onProjectKeyChange(PROJECT_BOOK_ALL_KEY)}
                  >
                    {t("library.bookAllProjects")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={onBackToGrid}>
                  {t("library.bookBackToGrid")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
