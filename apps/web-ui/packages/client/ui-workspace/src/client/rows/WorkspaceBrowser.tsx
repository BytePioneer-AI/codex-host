import { canReorderWorkspaces, resolveWorkspaceDropAnchor } from "./workspace-reorder.ts";
import {
  computeWorkspaceParents,
  partitionRootWorkspaceGroups,
  resolveWorkspaceSectionOwners,
  sortGroupsByActivity,
  subtreeActivity,
} from "./workspace-sections.ts";
/**
 * The workspace/session browsing region filling the sidebar shell's
 * `sidebar.workspaces` hole: section header (title + view options + add
 * workspace), search, the grouped tree or flat list, and the workspace
 * dialogs. Wide state renders the full browser; rail state renders the two
 * region icons (search / add workspace) as 36px controls on the shell's shared
 * rail entry path, each requesting expansion through the owner share. Adding
 * is the header button's one action, so it raises the directory flow with no
 * menu in between; the flow and its error dialog live in WorkspacePicker
 * (same package — direct composition, no slot between them). A Session row's
 * "..." menu and hover buttons are the `sidebar.workspaces.session.menu.item`
 * and `sidebar.workspaces.session.row.action` lists rendered through this
 * entry's `renderSlot`; the actions in them, this package's own included,
 * are slot entries with their own behavior, so this component threads no
 * action callbacks and hosts no action surface.
 */
import {
  type ComponentProps,
  type CSSProperties,
  type Dispatch,
  Fragment,
  memo,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  type UIEventHandler,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import clsx from "clsx";
import { FolderPlus, Plus, Search, SlidersHorizontal, SquarePen } from "lucide-react";
import {
  Button,
  focusWithoutRing,
  IconArchiveCheckOutlineRegular,
  IconArchiveOffOutlineRegular,
  IconArchiveOutlineRegular,
  IconChevronsUpDownOutlineRegular,
  IconClockOutlineRegular,
  IconCloseFillRegular,
  IconFlatListOutlineRegular,
  IconFolderCloseRegular,
  IconQueueOutlineRegular,
  IconWorkspaceTreeOutlineRegular,
  Menu,
  Modal,
  Toast,
  Tooltip,
  usePhoneSidebar,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  SessionListState,
  SessionSearchResultItem,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { WorkspaceThreadSection } from "@deepseek-ai/dsh-api-workspace-controller/types";
import { workspaceDisplayTitle } from "@deepseek-ai/dsh-api-workspace-controller/default-workspace";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ShortcutCatalogEntry } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { PropsRenderSlots } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  SessionOpenOptions,
  SidebarGroupRoomItem,
  WorkspaceBrowserProps,
} from "../contract/slots.ts";
import {
  ThreadSectionActions,
  ThreadSectionNewSessionButton,
  type ThreadSectionManageRequest,
} from "../session-actions/ManageThreadSection.tsx";
import type {
  ArchivedFilter,
  GroupNode,
  SessionNode,
  SessionOrderBy,
  SessionRowState,
  SessionStatuses,
} from "../tree.ts";
import {
  deriveFlat,
  deriveGroups,
  deriveSearchResults,
  deriveThreadForest,
  orderByRecency,
  owningGroupKey,
  pinCurrentBlank,
  reconcileManualOrder,
  sessionDragOrder,
  sessionMemberIds,
  UNGROUPED_KEY,
} from "../tree.ts";
import { pinOrderSource } from "../pin-order.ts";
import { deriveActivityView } from "../activity-view.ts";
import { threadTreeOrderSource, workspaceTreeMembers } from "../thread-tree-order.ts";
import { ActivityFilterIcon, ActivityViewList } from "./ActivityViewList.tsx";
import { ThreadTreeViewProvider, useThreadTreeView } from "./ThreadTreeView.tsx";
import { ProjectRowItem, type RowDragProps, SearchResultItem, SessionNodeItem } from "./Rows.tsx";
import { ProjectDefaultHarnessDialog } from "./ProjectDefaultHarnessDialog.tsx";
import { indexThreadForest } from "../thread-tree.ts";
import {
  collectGroupShownMemberIds,
  resolveGroupMemberNodes,
  type GroupMemberTreeContext,
} from "./group-member-tree.ts";
import { ThreadTreeRows, GroupThreadTreeBranch } from "./ThreadTreeControls.tsx";
import { AnimatedRows } from "./AnimatedRows.tsx";
import { navigateSidebar, scheduleSidebarTabStop, syncSidebarTabStop } from "./sidebar-keyboard.ts";
import { PinnedSection, type SectionDragInteraction } from "./PinnedSection.tsx";
import { SessionListError } from "./SessionListError.tsx";
import { SessionListExpansion } from "./SessionListExpansion.tsx";
import { SectionHeading, type SectionHeadingProps } from "./SectionHeading.tsx";
import { SidebarSectionBlock } from "./SidebarSectionBlock.tsx";
import { nativeSectionOrderKey, RECENTS_SECTION_KEY } from "./section-order.ts";
import { useSidebarSectionOrder } from "./use-sidebar-section-order.ts";
import { MoveSectionForm } from "./MoveSectionForm.tsx";
import { HostScopeTabBar } from "./HostScopeFilter.tsx";
import {
  localReorderGapTarget,
  isInsideSectionDropExclusion,
  isManageableCustomSection,
  type SectionMoveOutcome,
  type SectionMovePayload,
} from "./section-dnd.ts";
import { useFinePointer, useSectionDrag } from "./use-section-drag.ts";
import { touchWorkspaceDropHalf } from "./use-touch-workspace-drag.ts";
import { projectMoveTargets } from "../session-actions/project-move.ts";
import {
  APPLY_HOST_SCOPE_WORKSPACE_SELECTION_EVENT,
  ensureWorkspaceVisibleInHostScope,
  filterSessionsByHostScope,
  filterThreadSectionsByHostScope,
  filterWorkspacesByHostScope,
  hasRemotePeerWorkspaces,
  hasRemoteWorkspaces,
  hostScopeHasMoreSessions,
  hostScopeIncludesLocalSessions,
  hostScopeIncludesUngroupedLocal,
  isHostScopeFiltered,
  isRemoteFallbackWorkspace,
  pruneUnavailableHostScopeFilter,
  reconcileHostScopeFilter,
  resetHostScopeFilter,
  setHostSelectedWorkspaceIds,
  type ApplyHostScopeWorkspaceSelectionDetail,
  type HostScopeFilterState,
} from "./host-scope-filter.ts";
import {
  collectHiddenGroupMemberIds,
  filterVisibleSidebarSessions,
  GROUP_INITIAL_ROWS,
  recentSidebarWindow,
  SIDEBAR_PAGE_ROWS,
  sidebarWindow,
  WORKSPACE_INITIAL_ROWS,
  workspaceWindow,
} from "./sidebar-window.ts";
import {
  FLAT_SESSION_ORDER_KEY,
  GROUPS_SECTION_KEY,
  PINNED_SECTION_KEY,
  sectionExpanded,
  WORKSPACES_SECTION_KEY,
  type ProjectOrderBy,
  type SessionGroupBy,
} from "../stores.ts";
import { WorkspacePickFlow } from "../WorkspacePicker.tsx";
import css from "./WorkspaceBrowser.module.css";
import { useThreadTreeStyleSave } from "../ThreadTreeStyleOptions.tsx";
import treeStyleCss from "../ThreadTreeStyle.module.css";

/**
 * Column slide length (--ds-transition-duration-slow): rail-search focus waits it out —
 * focus() forces a synchronous layout and would jank the slide.
 */
const EXPAND_SLIDE_MS = 300;
/** Pause between the latest keystroke and a Host content-search request. */
const SEARCH_DEBOUNCE_MS = 250;
/** `session.search` wire bound, measured in JavaScript UTF-16 code units. */
const SEARCH_QUERY_MAX_CODE_UNITS = 500;
/** Keep controlled input and RPC payload inside the session.search wire contract. */
function sanitizeSearchQuery(value: string): string {
  const withoutNul = value.replaceAll("\0", "");
  if (withoutNul.length <= SEARCH_QUERY_MAX_CODE_UNITS) return withoutNul;
  let end = SEARCH_QUERY_MAX_CODE_UNITS;
  const last = withoutNul.charCodeAt(end - 1);
  const next = withoutNul.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
  return withoutNul.slice(0, end);
}

/**
 * Accept the native drag at document level while a row drag is active: row
 * hover still owns the insertion marker, and releasing outside the list must
 * not be rendered as a rejected drop before dragend commits that last marker.
 */
function useNativeDragAcceptance(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const acceptDrag = (event: DragEvent): void => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "move";
    };
    const acceptDrop = (event: DragEvent): void => {
      event.preventDefault();
    };
    document.addEventListener("dragover", acceptDrag);
    document.addEventListener("drop", acceptDrop);
    return () => {
      document.removeEventListener("dragover", acceptDrag);
      document.removeEventListener("drop", acceptDrop);
    };
  }, [active]);
}

/** Sidebar view preferences; own open state so it resets with the wide chrome. */
function ViewOptionsMenu({
  groupBy,
  orderBy,
  projectOrderBy,
  archivedFilter,
  onGroupPick,
  onOrderPick,
  onProjectOrderPick,
  onArchivedFilterPick,
  t,
}: {
  groupBy: SessionGroupBy;
  orderBy: SessionOrderBy;
  projectOrderBy: ProjectOrderBy;
  archivedFilter: ArchivedFilter;
  onGroupPick: (mode: SessionGroupBy) => void;
  onOrderPick: (mode: SessionOrderBy) => void;
  onProjectOrderPick: (mode: ProjectOrderBy) => void;
  onArchivedFilterPick: (filter: ArchivedFilter) => void;
  t: WorkspaceBrowserProps["t"];
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const phoneSidebar = usePhoneSidebar();
  const { collapseStyle, setCollapseStyle } = useThreadTreeView();
  const { busy, failed, save } = useThreadTreeStyleSave(setCollapseStyle);
  return (
    <Menu
      phoneSidebarTitle={t("viewOptions.label")}
      open={open}
      onClose={() => {
        setOpen(false);
      }}
      items={[
        { type: "label" as const, id: "group-by", text: t("groupBy.label") },
        { id: "workspace", label: t("groupBy.workspace"), icon: <IconFolderCloseRegular /> },
        {
          id: "workspace-tree",
          label: t("groupBy.workspaceTree"),
          icon: <IconWorkspaceTreeOutlineRegular />,
        },
        { id: "flat", label: t("groupBy.flat"), icon: <IconFlatListOutlineRegular /> },
        // Flat lists have no project rows; the preference is kept for the next grouped view.
        ...(groupBy === "flat"
          ? []
          : [
              { type: "separator" as const, id: "project-order-by-separator" },
              { type: "label" as const, id: "project-order-by", text: t("projectOrderBy.label") },
              {
                id: "project-default",
                label: t("projectOrderBy.default"),
                icon: <IconChevronsUpDownOutlineRegular />,
              },
              {
                id: "project-activity",
                label: t("projectOrderBy.activity"),
                icon: <IconClockOutlineRegular />,
              },
            ]),
        { type: "separator" as const, id: "order-by-separator" },
        { type: "label" as const, id: "order-by", text: t("orderBy.label") },
        { id: "manual", label: t("orderBy.manual"), icon: <IconChevronsUpDownOutlineRegular /> },
        { id: "updated", label: t("orderBy.updated"), icon: <IconClockOutlineRegular /> },
        { type: "separator" as const, id: "archived-filter-separator" },
        { type: "label" as const, id: "filter-by", text: t("filterBy.label") },
        {
          id: "hide-archived",
          label: t("viewOptions.hideArchived"),
          icon: <IconArchiveOffOutlineRegular />,
        },
        {
          id: "show-archived",
          label: t("viewOptions.showArchived"),
          icon: <IconQueueOutlineRegular />,
        },
        {
          id: "only-archived",
          label: t("viewOptions.onlyArchived"),
          icon: <IconArchiveCheckOutlineRegular />,
        },
        { type: "separator" as const, id: "thread-tree-style-separator" },
        { type: "label" as const, id: "thread-tree-style", text: t("threadTree.style.title") },
        { id: "summary", label: t("threadTree.style.summary"), disabled: busy },
        { id: "ring", label: t("threadTree.style.ring"), disabled: busy },
      ]}
      selectedIds={[
        groupBy,
        orderBy,
        ...(groupBy === "flat" ? [] : [`project-${projectOrderBy}`]),
        { default: "hide-archived", show: "show-archived", only: "only-archived" }[archivedFilter],
        collapseStyle,
      ]}
      onSelect={(id) => {
        if (id === "summary" || id === "ring") {
          void save(id).then((saved) => {
            if (saved) {
              setOpen(false);
              if (triggerRef.current) focusWithoutRing(triggerRef.current);
            }
          });
          return;
        }
        if (id === "workspace" || id === "workspace-tree" || id === "flat") onGroupPick(id);
        else if (id === "manual" || id === "updated") onOrderPick(id);
        else if (id === "project-default") onProjectOrderPick("default");
        else if (id === "project-activity") onProjectOrderPick("activity");
        else if (id === "hide-archived") onArchivedFilterPick("default");
        else if (id === "show-archived") onArchivedFilterPick("show");
        else if (id === "only-archived") onArchivedFilterPick("only");
        setOpen(false);
      }}
      align="end"
      dense
      listClassName={css.viewOptionsMenu}
      // Portal: the section header clips overflow, so an in-place list would
      // be cut off at the header's bounds.
      portal
      anchor={
        <Tooltip label={t("viewOptions.label")} side="bottom" delayMs={500}>
          <button
            type="button"
            ref={triggerRef}
            className={clsx(css.iconButton, css.wide)}
            aria-label={t("viewOptions.label")}
            data-phone-sidebar-return={phoneSidebar !== null || undefined}
            onClick={() => {
              setOpen((v) => !v);
            }}
          >
            <SlidersHorizontal size={14} strokeWidth={1.7} aria-hidden="true" />
          </button>
        </Tooltip>
      }
    >
      {failed && (
        <div className={treeStyleCss.error} role="alert">
          {t("threadTree.style.error")}
        </div>
      )}
    </Menu>
  );
}

/** In-flight root-row drag: source identity plus the current insert marker. */
interface DragState {
  /** Workspace id, or {@link UNGROUPED_KEY} for the browser-local loose-session account. */
  accountKey: string;
  sessionId: SessionNode["id"];
  /** Source row was pinned at drag start; drop targets share the pinned block. */
  pinned: boolean;
  /** Row the marker sits on and which half (insert above/below it). */
  over: { id: SessionNode["id"]; half: "before" | "after" } | null;
}

/** In-flight Workspace-row drag: source identity plus the current marker. */
interface WorkspaceDragState {
  workspaceId: WorkspaceId;
  overSection?: string | null;
  over: { id: WorkspaceId; half: "before" | "after" } | null;
}

interface StableRowDragMeta {
  readonly accountKey: string;
  readonly sessionId: SessionId;
  readonly pinned: boolean;
  readonly blank: boolean;
  readonly canLocalReorder: boolean;
  readonly canSectionDragRow: boolean;
  readonly canProjectDragRow: boolean;
}

interface StableRowDragHandlers {
  readonly start: () => void;
  readonly hover: (half: "before" | "after") => void;
  readonly drop: (half: "before" | "after") => void;
  readonly end: (copied?: boolean) => void;
}

interface CachedStableRowDrag {
  readonly mode: "local" | "sectionOrProject";
  readonly canDrag: boolean | undefined;
  readonly active: boolean;
  readonly marker: "before" | "after" | null;
  readonly value: RowDragProps;
}

interface StableRowDragContext {
  readonly drag: DragState | null;
  readonly sectionDrag: ReturnType<typeof useSectionDrag>;
  readonly dropCommitted: RefObject<boolean>;
  readonly setDrag: Dispatch<SetStateAction<DragState | null>>;
  readonly setProjectDrag?: Dispatch<
    SetStateAction<{ sessionId: SessionId; over: WorkspaceId | null } | null>
  >;
  readonly commitDrag: (activeDrag: DragState, over: NonNullable<DragState["over"]>) => void;
}

/**
 * Stabilize per-row `RowDragProps` identity so `SessionNodeItem`'s `React.memo`
 * comparator (`prev.drag === next.drag`) stays valid during idle renders and
 * session selection switches. Callbacks read latest drag/row metadata through
 * refs and are allocated once per row key.
 */
function useStableRowDragRegistry(
  context: StableRowDragContext,
  liveById: SessionListState["byId"],
) {
  const ctxRef = useRef(context);
  ctxRef.current = context;
  const metaRef = useRef(new Map<string, StableRowDragMeta>());
  const handlersRef = useRef(new Map<string, StableRowDragHandlers>());
  const cacheRef = useRef(new Map<string, CachedStableRowDrag>());

  useEffect(() => {
    for (const [key, meta] of metaRef.current) {
      if (liveById[meta.sessionId] === undefined) {
        metaRef.current.delete(key);
        handlersRef.current.delete(key);
        cacheRef.current.delete(key);
      }
    }
  }, [liveById]);

  const getHandlers = (key: string): StableRowDragHandlers => {
    let handlers = handlersRef.current.get(key);
    if (handlers !== undefined) return handlers;
    handlers = {
      start: () => {
        const meta = metaRef.current.get(key);
        if (meta === undefined) return;
        const ctx = ctxRef.current;
        if (meta.canProjectDragRow) {
          ctx.setProjectDrag?.({ sessionId: meta.sessionId, over: null });
        }
        if (meta.canLocalReorder) {
          (ctx.dropCommitted as { current: boolean }).current = false;
          ctx.setDrag({
            accountKey: meta.accountKey,
            sessionId: meta.sessionId,
            pinned: meta.pinned,
            over: null,
          });
          if (meta.canSectionDragRow) ctx.sectionDrag.startFromUnsectioned(meta.sessionId);
          else ctx.sectionDrag.end();
        } else if (meta.canSectionDragRow) {
          ctx.sectionDrag.startFromUnsectioned(meta.sessionId);
        }
      },
      hover: (half) => {
        const meta = metaRef.current.get(key);
        if (meta === undefined || !meta.canLocalReorder) return;
        const ctx = ctxRef.current;
        const normalized = meta.blank ? "after" : half;
        ctx.sectionDrag.clearHover();
        ctx.setDrag((current) =>
          current === null
            ? current
            : {
                ...current,
                over: { id: meta.sessionId, half: normalized },
              },
        );
      },
      drop: (half) => {
        const meta = metaRef.current.get(key);
        if (meta === undefined || !meta.canLocalReorder) return;
        const ctx = ctxRef.current;
        const normalized = meta.blank ? "after" : half;
        ctx.sectionDrag.end();
        if (ctx.drag === null) return;
        ctx.commitDrag(ctx.drag, { id: meta.sessionId, half: normalized });
      },
      end: (copied) => {
        const meta = metaRef.current.get(key);
        if (meta === undefined) return;
        const ctx = ctxRef.current;
        if (meta.canProjectDragRow) ctx.setProjectDrag?.(null);
        if (meta.canLocalReorder) {
          const canFinish = ctx.sectionDrag.canFinishLocalDrop(copied);
          ctx.sectionDrag.end();
          if (canFinish && ctx.drag?.over) ctx.commitDrag(ctx.drag, ctx.drag.over);
          else ctx.setDrag(null);
          (ctx.dropCommitted as { current: boolean }).current = false;
        } else {
          ctx.sectionDrag.end();
        }
      },
    };
    handlersRef.current.set(key, handlers);
    return handlers;
  };

  return (
    key: string,
    meta: StableRowDragMeta,
    active: boolean,
    marker: "before" | "after" | null,
  ): RowDragProps | undefined => {
    metaRef.current.set(key, meta);
    if (!meta.canLocalReorder && !meta.canSectionDragRow && !meta.canProjectDragRow) {
      cacheRef.current.delete(key);
      return undefined;
    }
    const mode: "local" | "sectionOrProject" = meta.canLocalReorder ? "local" : "sectionOrProject";
    const canDrag = mode === "sectionOrProject" ? true : undefined;
    const effectiveActive = mode === "local" ? active : false;
    const effectiveMarker = mode === "local" ? marker : null;
    const cached = cacheRef.current.get(key);
    if (
      cached !== undefined &&
      cached.mode === mode &&
      cached.canDrag === canDrag &&
      cached.active === effectiveActive &&
      cached.marker === effectiveMarker
    ) {
      return cached.value;
    }
    const handlers = getHandlers(key);
    const value: RowDragProps = {
      ...(canDrag === undefined ? {} : { canDrag }),
      start: handlers.start,
      active: effectiveActive,
      marker: effectiveMarker,
      hover: handlers.hover,
      drop: handlers.drop,
      end: handlers.end,
    };
    cacheRef.current.set(key, {
      mode,
      canDrag,
      active: effectiveActive,
      marker: effectiveMarker,
      value,
    });
    return value;
  };
}

/** Resolve an insertion side across the Workspace header, descendants, and Sessions. */
function workspaceGroupHalf(e: {
  clientY: number;
  currentTarget: HTMLElement;
}): "before" | "after" {
  const rect = e.currentTarget.getBoundingClientRect();
  return e.clientY < rect.top + rect.height / 2 ? "before" : "after";
}

/** Resolve the Workspace row under a touch drag pointer, including its session area. */
function touchWorkspaceDropTarget(input: {
  readonly tree: HTMLElement | null;
  readonly clientX: number;
  readonly clientY: number;
}): { id: WorkspaceId; half: "before" | "after" } | null {
  const tree = input.tree;
  const hit = document.elementFromPoint(input.clientX, input.clientY);
  const group = hit instanceof Element ? hit.closest<HTMLElement>("[data-sidebar-group]") : null;
  if (tree === null || group === null || !tree.contains(group)) return null;
  const id = group.dataset.sidebarGroup as WorkspaceId | undefined;
  const row = group.querySelector<HTMLElement>("[data-workspace-drag-row]");
  if (id === undefined || row === null) return null;
  return {
    id,
    half: touchWorkspaceDropHalf(row.getBoundingClientRect(), input.clientY),
  };
}

type ScrollBinding = Required<Pick<ComponentProps<typeof AnimatedRows>, "scrollRef" | "onScroll">>;

type SessionTreeProps = Pick<
  WorkspaceBrowserProps,
  | "useSessionStatus"
  | "useMovingSectionSessions"
  | "startSession"
  | "copyWorkingDirectory"
  | "open"
  | "insertWorkspaceBefore"
  | "moveWorkspaceToSection"
  | "moveSessionToProject"
  | "setWorkspacePinned"
  | "reorderPinnedSession"
  | "loadMoreSessions"
  | "t"
  | "usePanelInfo"
> &
  PropsRenderSlots<
    | "sidebar.workspaces.session.menu.item"
    | "sidebar.workspaces.session.row.action"
    | "sidebar.workspaces.groups.section"
    | "sidebar.workspaces.groups.row"
    | "sidebar.session.row.identity"
    | "sidebar.session.row.titlePrefix"
    | "sidebar.session.row.leading"
    | "sidebar.session.row.hover"
  > &
  ScrollBinding & {
    /** Active Group Chat rooms projected into Pinned, Group Chats, and Recent. */
    groupRooms: readonly SidebarGroupRoomItem[];
    /** Open a Group Chat member Thread (preserving source-group return context). */
    onOpenMemberThread: (roomId: string, threadId: SessionId, options?: SessionOpenOptions) => void;
    /** Whether the local Group Chats section belongs in the active host scope. */
    showGroupsSection?: boolean;
    /** Remote host IDs currently visible in scope (`undefined` means all remote hosts). */
    scopedRemoteHostIds?: readonly string[] | undefined;
    shortcuts: readonly ShortcutCatalogEntry[];
    /** Always-mounted Session list snapshot. */
    list: SessionListState;
    /** Host account home for POSIX hover-path abbreviation. */
    home?: string | undefined;
    /** Workspaces in Host group order with browser-projected Session order (may be host-scoped). */
    workspaces: readonly WorkspaceView[];
    /** Complete unfiltered Workspaces in Host order for cross-host drag-reorder anchor resolution. */
    allWorkspaces?: readonly WorkspaceView[];
    /** Host project membership, without tree-linked roots, for project-move targets. */
    projectWorkspaces?: readonly WorkspaceView[];
    /** Per Workspace, the projected roots that are there only through a descendant. */
    linkedRoots: ReadonlyMap<string, ReadonlySet<SessionId>>;
    /** Browser-projected order for Sessions outside every Workspace. */
    ungroupedSessionIds: readonly SessionId[];
    /** Whether the current Workspace stream has a complete Host baseline. */
    workspaceReady: boolean;
    canStartProjectless: boolean;
    /** Grouping, ordering, and filter changes replace the view without row motion. */
    animationResetKey: string;
    sessionLimits: Readonly<Record<string, number>>;
    setSessionLimits: Dispatch<SetStateAction<Readonly<Record<string, number>>>>;
    allWorkspacesShown: boolean;
    setAllWorkspacesShown: (shown: boolean) => void;
    /** Nest Workspaces under their nearest registered ancestors. */
    nestWorkspaces: boolean;
    /** Project order inside each section; `activity` also locks manual project reordering. */
    projectOrderBy: ProjectOrderBy;
    /** Explicit persisted group expansion, including descendants in tree mode. */
    groupExpansion: Readonly<Record<string, boolean>>;
    /** Persist one Workspace group's expansion. */
    setGroupExpanded: (key: string, expanded: boolean) => void;
    /** Persisted folds of the sections above the tree (pinned / workspaces). */
    sectionExpansion: Readonly<Record<string, boolean>> | undefined;
    /** Persist one section's fold. */
    setSectionExpanded: (key: string, expanded: boolean) => void;
    /** Browser-local top-level block order. */
    sectionOrder: readonly string[] | undefined;
    /** Persist the top-level block order. */
    setSectionOrder: (order: readonly string[]) => void;
    /** Known top-level blocks in their default order. */
    sectionOrderKeys: readonly string[];
    /** Save a drag order and select Manual. */
    setSessionOrder: (accountKey: string, order: readonly string[]) => void;
    pinnedWorkspaceIds: readonly string[];
    /** Registry-global pin and archive sets plus the archived-visibility choice. */
    rowState: SessionRowState;
    nativeSections: readonly WorkspaceThreadSection[];
    nativeThreadIds: ReadonlySet<SessionId>;
    moveSessionToSection?: (payload: SectionMovePayload) => Promise<SectionMoveOutcome>;
    finePointer: boolean;
    /** Raw mouse capability for browser-local block order, independent of Host section support. */
    sectionOrderMouseEnabled: boolean;
    /** Whether the Host confirmed the custom-section catalog, allowing native-section order pruning. */
    canPruneNativeSections?: boolean;
    manageThreadSection?: (request: ThreadSectionManageRequest) => void;
    /** Direct quick action on a custom section heading to start a new projectless session in it. */
    onSectionNewSession?: (sectionId: string) => void;
    /** Section menu action to open the unified Create Workspace modal targeting that section. */
    onSectionAddProject?: (sectionId: string) => void;
    /** Switch the archived filter back to the default hide-archived view. */
    onLeaveArchivedOnly: () => void;
    /** Open the browser-owned rename dialog for a real Workspace group. */
    onRenameRequest: (workspaceId: WorkspaceId, currentTitle: string) => void;
    onDefaultHarnessRequest: (
      workspaceId: WorkspaceId,
      title: string,
      returnFocusTo: HTMLElement | null,
    ) => void;
    /** Open the browser-owned delete-confirmation dialog for a real Workspace group. */
    onDeleteRequest: (workspaceId: WorkspaceId, currentTitle: string) => void;
    /** Open the rename dialog for a Session. */
    onSessionRenameRequest: (sessionId: SessionNode["id"], currentTitle: string) => void;
    /** One Session chosen from search that must be exposed and scrolled into view. */
    revealSessionId?: SessionId | undefined;
    /** Acknowledge that the chosen Session row has been revealed. */
    onSessionRevealed: (sessionId: SessionId) => void;
    /** Optimistic Frame-0 selected session ID painted before next-rAF openSession runs. */
    pendingSelectedId?: SessionId | undefined;
    /** Whether the host/workspace scope filter is actively narrowing visible rows. */
    hostScopeFiltered?: boolean;
    /** Whether the effective host scope is narrowed to one specific remote host. */
    singleRemoteHostScoped?: boolean;
    /** Reset the host/workspace scope filter to show all hosts and workspaces. */
    onResetHostScope?: () => void;
    /** Open the unified Create Workspace dialog preselected for the active host tab. */
    onAddWorkspace?: () => void;
    /** Optional ref attached to the Workspaces heading "+" action for fallback picker anchoring. */
    addWorkspaceButtonRef?: RefObject<HTMLButtonElement | null>;
  };

/** The list-empty placeholder — a glyph over the text; the archived-only view names its filter and offers the way back. */
function EmptySessions({
  rowState,
  onLeaveArchivedOnly,
  partial,
  t,
}: Pick<SessionTreeProps, "rowState" | "onLeaveArchivedOnly" | "t"> & { partial?: boolean }) {
  const archivedOnly = rowState.archivedFilter === "only";
  return (
    <div className={css.emptyState} data-row-key="empty">
      {archivedOnly ? (
        <IconArchiveOutlineRegular size={24} />
      ) : (
        <IconQueueOutlineRegular size={24} />
      )}
      <div>
        {partial
          ? t("sessions.notLoaded")
          : archivedOnly
            ? t("empty.noneArchived")
            : t("empty.none")}
      </div>
      {archivedOnly && (
        <button type="button" className={css.emptyAction} onClick={onLeaveArchivedOnly}>
          {t("empty.viewOthers")}
        </button>
      )}
    </div>
  );
}

function statusesWithoutPendingUnread(
  statuses: SessionStatuses,
  pendingSelectedId: SessionId | undefined,
): SessionStatuses {
  if (pendingSelectedId === undefined) return statuses;
  const current = statuses.get(pendingSelectedId);
  if (current?.completionUnread !== true) return statuses;
  const next = new Map(statuses);
  next.set(pendingSelectedId, { ...current, completionUnread: false });
  return next;
}

/** The wide-only scrolling session tree. */
function SessionTree({
  list,
  groupRooms,
  showGroupsSection = true,
  scopedRemoteHostIds,
  useSessionStatus,
  startSession,
  copyWorkingDirectory,
  open,
  onOpenMemberThread,
  workspaces,
  allWorkspaces = workspaces,
  projectWorkspaces,
  linkedRoots,
  ungroupedSessionIds,
  rowState,
  nativeSections,
  nativeThreadIds,
  useMovingSectionSessions,
  moveSessionToSection,
  reorderPinnedSession,
  moveSessionToProject,
  finePointer,
  sectionOrderMouseEnabled,
  canPruneNativeSections = false,
  manageThreadSection,
  onSectionNewSession,
  onSectionAddProject,
  onLeaveArchivedOnly,
  workspaceReady,
  canStartProjectless,
  animationResetKey,
  scrollRef,
  onScroll,
  sessionLimits,
  setSessionLimits,
  allWorkspacesShown,
  setAllWorkspacesShown,
  usePanelInfo,
  onRenameRequest,
  onDefaultHarnessRequest,
  onDeleteRequest,
  onSessionRenameRequest,
  renderSlot,
  insertWorkspaceBefore,
  moveWorkspaceToSection,
  nestWorkspaces,
  projectOrderBy,
  groupExpansion,
  setGroupExpanded,
  sectionExpansion,
  setSectionExpanded,
  sectionOrder,
  setSectionOrder,
  sectionOrderKeys,
  setSessionOrder,
  pinnedWorkspaceIds,
  setWorkspacePinned,
  home,
  t,
  revealSessionId,
  onSessionRevealed,
  shortcuts,
  loadMoreSessions,
  pendingSelectedId,
  hostScopeFiltered = false,
  singleRemoteHostScoped = false,
  onResetHostScope,
  onAddWorkspace,
  addWorkspaceButtonRef,
}: SessionTreeProps) {
  const addWorkspaceShortcut = shortcuts.find((row) => row.id === "workspace.add");
  const threadView = useThreadTreeView();
  const phoneSidebar = usePhoneSidebar();
  const panelActive = usePanelInfo((info) => info.activePanelId !== null);
  const rawStatuses = useSessionStatus((s) => s);
  const statuses = useMemo(
    () => statusesWithoutPendingUnread(rawStatuses, pendingSelectedId),
    [rawStatuses, pendingSelectedId],
  );
  const current =
    pendingSelectedId ??
    (panelActive
      ? undefined
      : Object.values(list.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id);
  // A tree shown in a descendant's Workspace still belongs to its root's own group.
  const ownWorkspaces = useMemo(
    () =>
      workspaces.map((workspace) => {
        const linked = linkedRoots.get(workspace.workspaceId);
        return linked === undefined || linked.size === 0
          ? workspace
          : { ...workspace, sessionIds: workspace.sessionIds.filter((id) => !linked.has(id)) };
      }),
    [linkedRoots, workspaces],
  );
  const revealGroup =
    revealSessionId === undefined || !workspaceReady
      ? undefined
      : owningGroupKey(ownWorkspaces, threadView.rootId(revealSessionId));
  // Transient drag marker state; the selected mode owns the resulting order.
  const [drag, setDrag] = useState<DragState | null>(null);
  const sessionDropCommitted = useRef(false);
  const [workspaceDrag, setWorkspaceDrag] = useState<WorkspaceDragState | null>(null);
  const workspaceDropCommitted = useRef(false);
  // A Thread row dragged onto another local Codex project joins it, as in Codex Desktop.
  const [projectDrag, setProjectDrag] = useState<{
    sessionId: SessionId;
    over: WorkspaceId | null;
  } | null>(null);
  const treeBody = useRef<HTMLDivElement>(null);
  const workspaceToRefocus = useRef<WorkspaceId | null>(null);
  useLayoutEffect(() => {
    const id = workspaceToRefocus.current;
    workspaceToRefocus.current = null;
    if (id === null || document.activeElement !== document.body) return;
    const tree = treeBody.current?.querySelector('[role="tree"]');
    const row = tree?.querySelector<HTMLElement>(
      `[data-row-key="${CSS.escape(`workspace:${id}`)}"]`,
    );
    // The destination section or folder may be collapsed.
    const entry = row ?? tree?.querySelector<HTMLElement>('[data-row-key][tabindex="0"]');
    entry?.focus();
  }, [pinnedWorkspaceIds]);
  const hiddenGroupMemberIds = useMemo(
    () =>
      rowState.archivedFilter === "only"
        ? EMPTY_HIDDEN_MEMBER_IDS
        : collectHiddenGroupMemberIds(groupRooms),
    [groupRooms, rowState.archivedFilter],
  );
  const forestCacheRef = useRef(new Map<SessionId, SessionNode>());
  const rawForest = useMemo(
    () => deriveThreadForest(list, rowState, statuses, undefined, forestCacheRef.current),
    [list, rowState, statuses],
  );
  const forestRoots = useMemo(() => new Map(rawForest.map((node) => [node.id, node])), [rawForest]);
  const forestById = useMemo(() => indexThreadForest(rawForest), [rawForest]);
  const groupRoomById = useMemo(
    () => new Map(groupRooms.map((room) => [room.roomId, room])),
    [groupRooms],
  );
  const visibleForestRoots = useMemo(
    () =>
      hiddenGroupMemberIds.size === 0
        ? forestRoots
        : new Map(
            filterVisibleSidebarSessions(rawForest, hiddenGroupMemberIds).map((node) => [
              node.id,
              node,
            ]),
          ),
    [forestRoots, rawForest, hiddenGroupMemberIds],
  );
  const nativeLayout = useMemo(
    () =>
      nativeSectionLayout(
        nativeSections,
        list,
        rowState,
        statuses,
        sectionExpansion,
        visibleForestRoots,
      ),
    [nativeSections, list, rowState, statuses, sectionExpansion, visibleForestRoots],
  );
  const visibleSectionRows = useMemo(
    () =>
      new Map<string, readonly SessionId[]>(
        nativeLayout.map((entry) => [
          entry.id,
          entry.rows.filter((row) => !row.archived && !row.pinned).map((row) => row.id),
        ]),
      ),
    [nativeLayout],
  );
  const sectionDrag = useSectionDrag({
    enabled: finePointer && moveSessionToSection !== undefined && nativeSections.length > 0,
    nativeSections,
    visibleSectionRows,
    nativeThreadIds,
    pinnedSessionIds: rowState.pinnedSessionIds,
    archivedSessionIds: rowState.archivedSessionIds,
    moveSessionToSection,
    onCancelLocalDrag: () => {
      sessionDropCommitted.current = true;
      setDrag(null);
    },
  });
  const sectionOrderState = useSidebarSectionOrder({
    persistedOrder: sectionOrder,
    keys: sectionOrderKeys,
    setOrder: setSectionOrder,
    enabled: workspaceReady && drag === null && workspaceDrag === null && !sectionDrag.active,
    ready: workspaceReady,
    canPruneNativeSections,
  });
  // A Thread dragged out of a Codex section can also land on a project.
  const sectionInteraction = sectionDrag.interaction;
  const sectionRowDrag: SectionDragInteraction | undefined =
    moveSessionToProject === undefined || sectionInteraction === undefined
      ? sectionInteraction
      : {
          ...sectionInteraction,
          startFromSection: (sessionId, sectionId) => {
            if (nativeThreadIds.has(sessionId)) setProjectDrag({ sessionId, over: null });
            sectionInteraction.startFromSection(sessionId, sectionId);
          },
          end: () => {
            setProjectDrag(null);
            sectionInteraction.end();
          },
        };
  // Resolved once per drag from the Host membership: a tree-linked root shown
  // under another project still belongs to its own.
  const projectDragSessionId = projectDrag?.sessionId;
  const projectDropTargets = useMemo(
    () =>
      projectDragSessionId === undefined
        ? undefined
        : projectMoveTargets(
            { items: projectWorkspaces ?? allWorkspaces, threadSections: nativeSections },
            projectDragSessionId,
          ),
    [allWorkspaces, nativeSections, projectDragSessionId, projectWorkspaces],
  );
  const nativeDragActive = drag !== null || workspaceDrag !== null || sectionDrag.active;
  useNativeDragAcceptance(
    workspaceDrag !== null || drag !== null || sectionOrderState.draggingKey !== null,
  );
  const currentGroup =
    current === undefined || !workspaceReady
      ? undefined
      : owningGroupKey(ownWorkspaces, threadView.rootId(current));
  const pinnedWorkspaces = useMemo(() => new Set(pinnedWorkspaceIds), [pinnedWorkspaceIds]);
  const { nativeSectionOf, sectionOf } = useMemo(
    () => resolveWorkspaceSectionOwners(nativeSections, pinnedWorkspaces),
    [nativeSections, pinnedWorkspaces],
  );
  const [sectionMoveId, setSectionMoveId] = useState<WorkspaceId>();
  const [sectionMoveError, setSectionMoveError] = useState(false);
  const sectionProjects = useMemo(
    () =>
      new Set(
        moveWorkspaceToSection && nativeSections.length > 0
          ? allWorkspaces
              .filter(
                (workspace) => !workspace.remote && !pinnedWorkspaces.has(workspace.workspaceId),
              )
              .map((workspace) => workspace.workspaceId)
          : [],
      ),
    [allWorkspaces, moveWorkspaceToSection, nativeSections.length, pinnedWorkspaces],
  );
  useEffect(() => {
    if (sectionMoveId && !sectionProjects.has(sectionMoveId)) setSectionMoveId(undefined);
  }, [sectionMoveId, sectionProjects]);
  const projectSectionDrop = (target: string | null): SectionHeadingProps["projectDrop"] => {
    if (
      !workspaceDrag ||
      !moveWorkspaceToSection ||
      !sectionProjects.has(workspaceDrag.workspaceId) ||
      (nativeSectionOf.get(workspaceDrag.workspaceId) ?? null) === target
    )
      return undefined;
    return {
      active: workspaceDrag.overSection === target,
      hover: () => {
        if (workspaceDrag.overSection !== target)
          setWorkspaceDrag({ ...workspaceDrag, over: null, overSection: target });
      },
      leave: () =>
        setWorkspaceDrag((active) =>
          active?.overSection === target ? { workspaceId: active.workspaceId, over: null } : active,
        ),
      drop: () => {
        if (workspaceDropCommitted.current) return;
        workspaceDropCommitted.current = true;
        setWorkspaceDrag(null);
        setSectionMoveError(false);
        moveWorkspaceToSection(workspaceDrag.workspaceId, target).catch(() =>
          setSectionMoveError(true),
        );
      },
    };
  };
  const parents = useMemo(
    () => computeWorkspaceParents(workspaces, nestWorkspaces, nativeSectionOf, pinnedWorkspaces),
    [nestWorkspaces, nativeSectionOf, pinnedWorkspaces, workspaces],
  );
  const reorderParents = useMemo(
    () =>
      allWorkspaces === workspaces
        ? parents
        : computeWorkspaceParents(allWorkspaces, nestWorkspaces, nativeSectionOf, pinnedWorkspaces),
    [allWorkspaces, nestWorkspaces, nativeSectionOf, parents, pinnedWorkspaces, workspaces],
  );
  const sectionOrders = useMemo(
    () =>
      new Map(
        nativeSections.map(({ id, workspaceIds }) => [
          id,
          (workspaceIds ?? []).filter((workspaceId) => sectionProjects.has(workspaceId)),
        ]),
      ),
    [nativeSections, sectionProjects],
  );
  const workspaceReorderContext = { sectionOf, sectionOrders, parents: reorderParents };
  const activityOrdered = projectOrderBy === "activity";
  const expandedGroups = useMemo(() => {
    const ancestorKeys = new Set<string | undefined>(parents.values());
    return [...workspaces.map((workspace) => workspace.workspaceId), UNGROUPED_KEY].filter(
      (key) => groupExpansion[key] ?? (key === UNGROUPED_KEY || ancestorKeys.has(key)),
    );
  }, [groupExpansion, parents, workspaces]);
  const groups = useMemo(() => {
    const result = deriveGroups(
      list,
      workspaces,
      rowState,
      statuses,
      {
        expandedGroups,
        excludePinned: true,
        hiddenSessionIds: hiddenGroupMemberIds,
      },
      forestRoots,
    );
    if (
      (canStartProjectless ||
        (rowState.archivedFilter !== "only" && groupRooms.length > 0) ||
        (list.hasMore && result.length === 0)) &&
      !result.some((group) => group.key === UNGROUPED_KEY)
    )
      result.push({
        key: UNGROUPED_KEY,
        workspaceId: undefined,
        cwd: undefined,
        createdAt: undefined,
        label: "",
        sessionCount: 0,
        expanded: expandedGroups.includes(UNGROUPED_KEY),
        containsCurrent: false,
        activity: { running: 0, pendingInteraction: 0, completed: 0 },
        sessions: [],
      });
    return result;
  }, [
    list,
    workspaces,
    rowState,
    statuses,
    expandedGroups,
    hiddenGroupMemberIds,
    canStartProjectless,
    groupRooms.length,
    forestRoots,
  ]);
  const sessionWindow = (group: GroupNode) =>
    sidebarWindow(
      group.sessions,
      sessionLimits[group.key] ?? GROUP_INITIAL_ROWS,
      current,
      revealSessionId,
      { keepPinned: group.key !== UNGROUPED_KEY },
    );
  const commitSessionDrag = (activeDrag: DragState, over: NonNullable<DragState["over"]>): void => {
    if (sessionDropCommitted.current) return;
    sessionDropCommitted.current = true;
    setDrag(null);
    const group = groups.find((candidate) => candidate.key === activeDrag.accountKey);
    if (group === undefined) return;
    if (over.id === activeDrag.sessionId) return;
    const accountSessionIds =
      activeDrag.accountKey === UNGROUPED_KEY
        ? ungroupedSessionIds
        : workspaces.find((workspace) => workspace.workspaceId === activeDrag.accountKey)
            ?.sessionIds;
    if (accountSessionIds === undefined) return;
    const nextOrder = sessionDragOrder(
      accountSessionIds,
      sessionWindow(group).rows,
      activeDrag,
      over,
    );
    if (nextOrder !== undefined) setSessionOrder(activeDrag.accountKey, nextOrder);
  };
  const resolveSessionDragProps = useStableRowDragRegistry(
    {
      drag,
      sectionDrag,
      dropCommitted: sessionDropCommitted,
      setDrag,
      setProjectDrag,
      commitDrag: commitSessionDrag,
    },
    list.byId,
  );
  const commitWorkspaceDrag = (
    activeDrag: WorkspaceDragState,
    over: NonNullable<WorkspaceDragState["over"]>,
  ): void => {
    if (workspaceDropCommitted.current) return;
    workspaceDropCommitted.current = true;
    setWorkspaceDrag(null);
    const resolved = resolveWorkspaceDropAnchor(
      allWorkspaces,
      activeDrag.workspaceId,
      over,
      workspaceReorderContext,
    );
    if (resolved === null) return;
    if (activityOrdered && resolved.sectionId === undefined) return;
    if (resolved.sectionId !== undefined) {
      setSectionMoveError(false);
      moveWorkspaceToSection?.(
        activeDrag.workspaceId,
        resolved.sectionId,
        (resolved.beforeWorkspaceId as WorkspaceId | undefined) ?? null,
      ).catch(() => setSectionMoveError(true));
      return;
    }
    insertWorkspaceBefore(
      activeDrag.workspaceId,
      resolved.beforeWorkspaceId as WorkspaceId | undefined,
    ).catch((reason: unknown) => {
      console.warn("workspace reorder rejected:", reason);
    });
  };
  const resolveTouchWorkspaceTarget = (
    workspaceId: WorkspaceId,
    clientX: number,
    clientY: number,
  ): { id: WorkspaceId; half: "before" | "after" } | null => {
    const target = touchWorkspaceDropTarget({
      tree: treeBody.current,
      clientX,
      clientY,
    });
    return target !== null &&
      canReorderWorkspaces(allWorkspaces, workspaceId, target.id, {
        sectionOf,
        parents: reorderParents,
      })
      ? target
      : null;
  };
  const beginWorkspaceDrag = (workspaceId: WorkspaceId): void => {
    workspaceDropCommitted.current = false;
    setWorkspaceDrag({ workspaceId, over: null });
  };
  const moveTouchWorkspaceDrag = (
    workspaceId: WorkspaceId,
    clientX: number,
    clientY: number,
  ): void => {
    if (workspaceDropCommitted.current) return;
    setWorkspaceDrag({
      workspaceId,
      over: resolveTouchWorkspaceTarget(workspaceId, clientX, clientY),
    });
  };
  const finishTouchWorkspaceDrag = (
    workspaceId: WorkspaceId,
    clientX: number,
    clientY: number,
  ): void => {
    const over = resolveTouchWorkspaceTarget(workspaceId, clientX, clientY);
    if (over === null) {
      workspaceDropCommitted.current = true;
      setWorkspaceDrag(null);
      return;
    }
    commitWorkspaceDrag({ workspaceId, over: null }, over);
  };
  const cancelTouchWorkspaceDrag = (): void => {
    workspaceDropCommitted.current = true;
    setWorkspaceDrag(null);
  };
  const childrenByParent = useMemo(() => {
    const rendered = new Set(groups.map((group) => group.key));
    const children = new Map<string | undefined, GroupNode[]>();
    for (const group of groups) {
      // The archived-only view drops empty groups, so an ancestor may be
      // absent; nest under the nearest rendered one.
      let parent = parents.get(group.key);
      while (parent !== undefined && !rendered.has(parent)) parent = parents.get(parent);
      const siblings = children.get(parent);
      if (siblings === undefined) children.set(parent, [group]);
      else siblings.push(group);
    }
    const sectionRanks = new Map<string, number>();
    for (const ids of sectionOrders.values())
      ids.forEach((id, index) => sectionRanks.set(id, index));
    for (const [parent, siblings] of children) {
      if (parent === undefined || !nativeSectionOf.has(parent)) continue;
      const rank = (id: string) => sectionRanks.get(id) ?? Number.MAX_SAFE_INTEGER;
      siblings.sort((a, b) => rank(a.key) - rank(b.key));
    }
    // Nested siblings are ordered here; section roots are ordered after partitioning so each
    // section keeps its own members.
    if (activityOrdered) {
      const activity = subtreeActivity(children);
      for (const [parent, siblings] of children) {
        if (parent !== undefined) children.set(parent, sortGroupsByActivity(siblings, activity));
      }
    }
    return children;
  }, [activityOrdered, groups, nativeSectionOf, parents, sectionOrders]);
  const projectActivity = useMemo(
    () => (activityOrdered ? subtreeActivity(childrenByParent) : null),
    [activityOrdered, childrenByParent],
  );
  const rootGroups = childrenByParent.get(undefined) ?? [];
  // Root ancestor of every rendered group: in tree mode the Workspace holding
  // the current Session may sit under folders, and revealing it must not
  // uncollapse the whole list.
  const rootKeyOf = useMemo(() => {
    const roots = new Map<string, string>();
    const visit = (group: GroupNode, root: string): void => {
      roots.set(group.key, root);
      for (const child of childrenByParent.get(group.key) ?? []) visit(child, root);
    };
    for (const root of rootGroups) visit(root, root.key);
    return roots;
  }, [childrenByParent, rootGroups]);
  const currentGroupAncestors = useMemo(() => {
    const keys = new Set<string>();
    if (currentGroup === undefined || !rootKeyOf.has(currentGroup)) return keys;
    for (
      let parent = parents.get(currentGroup);
      parent !== undefined;
      parent = parents.get(parent)
    ) {
      keys.add(parent);
    }
    return keys;
  }, [currentGroup, parents, rootKeyOf]);
  const keptWorkspaceRoots = useMemo(() => {
    const keys = new Set<string>();
    for (const key of [currentGroup, revealGroup]) {
      const root = key === undefined ? undefined : rootKeyOf.get(key);
      if (root !== undefined && root !== UNGROUPED_KEY) keys.add(root);
    }
    return keys;
  }, [currentGroup, revealGroup, rootKeyOf]);
  const { pinnedGroups, sectionRoots, workspaceRoots } = useMemo(() => {
    const parts = partitionRootWorkspaceGroups(
      rootGroups,
      nativeSections,
      pinnedWorkspaceIds,
      sectionOf,
    );
    if (projectActivity === null) return parts;
    return {
      pinnedGroups: sortGroupsByActivity(parts.pinnedGroups, projectActivity),
      sectionRoots: new Map(
        [...parts.sectionRoots].map(([id, roots]) => [
          id,
          sortGroupsByActivity(roots, projectActivity),
        ]),
      ),
      workspaceRoots: sortGroupsByActivity(parts.workspaceRoots, projectActivity),
    };
  }, [nativeSections, pinnedWorkspaceIds, projectActivity, rootGroups, sectionOf]);
  const collapsedWorkspaces = workspaceWindow(
    workspaceRoots,
    WORKSPACE_INITIAL_ROWS,
    keptWorkspaceRoots,
  );
  const shownWorkspaceRoots = allWorkspacesShown ? workspaceRoots : collapsedWorkspaces.rows;
  const isGroupRowExpanded = (groupKey: string): boolean => sectionExpansion?.[groupKey] === true;
  const toggleGroupRowExpanded = (groupKey: string): void => {
    setSectionExpanded(groupKey, !isGroupRowExpanded(groupKey));
  };
  const memberTreeContext = useMemo<GroupMemberTreeContext>(
    () => ({
      list,
      pinnedSessionIds: rowState.pinnedSessionIds,
      archivedSessionIds: rowState.archivedSessionIds,
      statuses,
    }),
    [list, rowState.pinnedSessionIds, rowState.archivedSessionIds, statuses],
  );
  const renderGroupMemberSession = (
    roomId: string,
    rowKeyPrefix: string,
    node: SessionNode,
  ): ReactNode => (
    <GroupMemberSessionItem
      key={node.id}
      roomId={roomId}
      rowKeyPrefix={rowKeyPrefix}
      node={node}
      currentId={current}
      showHost={!singleRemoteHostScoped}
      onOpenMemberThread={onOpenMemberThread}
      onSessionRenameRequest={onSessionRenameRequest}
      renderSlot={renderSlot}
      useMovingSectionSessions={useMovingSectionSessions}
      t={t}
    />
  );
  const pinnedSectionExpanded = sectionExpanded(sectionExpansion, PINNED_SECTION_KEY);
  const groupsSectionExpanded = sectionExpanded(sectionExpansion, GROUPS_SECTION_KEY);
  const pinnedGroupRooms = useMemo(
    () => [...groupRooms].filter((room) => room.pinned).sort((a, b) => b.updatedAt - a.updatedAt),
    [groupRooms],
  );
  const recentGroupRooms = useMemo(
    () => [...groupRooms].sort((a, b) => b.updatedAt - a.updatedAt),
    [groupRooms],
  );
  const revealRoot = revealGroup === undefined ? undefined : rootKeyOf.get(revealGroup);
  const revealPinnedWorkspace = revealRoot !== undefined && pinnedWorkspaces.has(revealRoot);
  useEffect(() => {
    if (!revealPinnedWorkspace) return;
    if (!pinnedSectionExpanded) setSectionExpanded(PINNED_SECTION_KEY, true);
    for (let key = revealGroup; key !== undefined; key = parents.get(key)) {
      if (!expandedGroups.includes(key)) setGroupExpanded(key, true);
    }
  }, [
    expandedGroups,
    parents,
    pinnedSectionExpanded,
    revealGroup,
    revealPinnedWorkspace,
    setGroupExpanded,
    setSectionExpanded,
  ]);
  const workspacesSectionExpanded = sectionExpanded(sectionExpansion, WORKSPACES_SECTION_KEY);

  // Folding a group returns its Session window to the default, so reopening it
  // shows the same rows a first visit does.
  const toggleGroup = (group: GroupNode): void => {
    if (group.expanded) {
      setSessionLimits((limits) => ({ ...limits, [group.key]: GROUP_INITIAL_ROWS }));
    }
    setGroupExpanded(group.key, !group.expanded);
  };

  const archivedSessionSet = useMemo(
    () => new Set(rowState.archivedSessionIds),
    [rowState.archivedSessionIds],
  );
  const workspaceById = useMemo(
    () => new Map(allWorkspaces.map((item) => [item.workspaceId, item])),
    [allWorkspaces],
  );
  const pinnedRows = useMemo(
    () =>
      deriveFlat(list, rowState.pinnedSessionIds, rowState, statuses, visibleForestRoots).filter(
        (node) => node.pinned,
      ),
    [list, rowState, statuses, visibleForestRoots],
  );
  const showPinnedSection =
    pinnedRows.length > 0 || pinnedGroups.length > 0 || pinnedGroupRooms.length > 0;
  const revealHandledByPinned =
    pinnedSectionExpanded &&
    revealSessionId !== undefined &&
    pinnedRows.some(
      (root) => root.id === revealSessionId || root.tree?.descendantIds.includes(revealSessionId),
    );
  const pinnedKeys: string[] = [];
  if (showPinnedSection) {
    pinnedKeys.push(`section:${PINNED_SECTION_KEY}`);
    if (pinnedSectionExpanded) {
      for (const room of pinnedGroupRooms) {
        const groupKey = `pinned-group:${room.roomId}`;
        pinnedKeys.push(groupKey);
        if (isGroupRowExpanded(groupKey)) {
          const members = resolveGroupMemberNodes(room, groupKey, forestById, memberTreeContext);
          for (const key of threadView.rowKeys(members, (id) => `${groupKey}:${id}`))
            pinnedKeys.push(key);
        }
      }
      for (const key of threadView.rowKeys(pinnedRows, (id) => `session:${id}`))
        pinnedKeys.push(key);
    }
  }
  const groupsKeys: string[] = [];
  if (showGroupsSection) {
    groupsKeys.push(`section:${GROUPS_SECTION_KEY}`);
    if (groupsSectionExpanded) {
      for (const room of recentGroupRooms) {
        const groupKey = `group:${room.roomId}`;
        groupsKeys.push(groupKey);
        if (isGroupRowExpanded(groupKey)) {
          const members = resolveGroupMemberNodes(room, groupKey, forestById, memberTreeContext);
          for (const key of threadView.rowKeys(members, (id) => `${groupKey}:${id}`))
            groupsKeys.push(key);
        }
      }
    }
  }
  const nestedActivity = (group: GroupNode): GroupNode["activity"] => {
    const total = { ...group.activity };
    for (const child of childrenByParent.get(group.key) ?? []) {
      const nested = nestedActivity(child);
      total.running += nested.running;
      total.pendingInteraction += nested.pendingInteraction;
      total.completed += nested.completed;
    }
    return total;
  };
  const renderGroup = (group: GroupNode, depth: number, keys: string[]): ReactNode => {
    const workspaceId = group.workspaceId;
    const localWorkspace = workspaceId !== undefined && !group.remote;
    const pinned = pinnedWorkspaces.has(group.key);
    const children = childrenByParent.get(group.key) ?? [];
    const sectioned = sectionOf.has(group.key);
    const compatibleDrag =
      !activityOrdered &&
      workspaceDrag !== null &&
      canReorderWorkspaces(
        allWorkspaces,
        workspaceDrag.workspaceId,
        workspaceId,
        workspaceReorderContext,
      );
    const isRecentGroup = workspaceId === undefined;
    const recentWindow =
      isRecentGroup && group.expanded
        ? recentSidebarWindow(
            group.sessions,
            rowState.archivedFilter === "only" ? [] : recentGroupRooms,
            sessionLimits[group.key] ?? GROUP_INITIAL_ROWS,
            current,
            revealSessionId,
          )
        : null;
    const visible = recentWindow === null ? sessionWindow(group) : null;
    const hiddenCount = recentWindow?.hiddenCount ?? visible?.hiddenCount ?? 0;
    const ordinaryCount = recentWindow?.ordinaryCount ?? visible?.ordinaryCount ?? 0;
    keys.push(`workspace:${group.key}`);
    const childRows = group.expanded
      ? children.map((child) => renderGroup(child, depth + 1, keys))
      : [];
    // A folded project hides its Threads and, in the tree view, its nested Workspaces.
    const foldedActivity = group.expanded ? undefined : nestedActivity(group);
    const hasSessions = visible !== null && visible.rows.length > 0;
    // A tree shown through a descendant also renders in its root's group; keep its keys unique.
    const linked = linkedRoots.get(group.key);
    const linkedRows = new Set<string>(
      linked === undefined || visible === null
        ? []
        : visible.rows.flatMap((root) =>
            linked.has(root.id) ? [root.id, ...(root.tree?.descendantIds ?? [])] : [],
          ),
    );
    const rowKeyOf = (id: string): string =>
      workspaceId === undefined
        ? `recent:${id}`
        : linkedRows.has(id)
          ? `linked:${group.key}:${id}`
          : `session:${id}`;
    if (recentWindow !== null) {
      for (const entry of recentWindow.entries) {
        if (entry.kind === "group") {
          const groupKey = `recent-group:${entry.room.roomId}`;
          keys.push(groupKey);
          const members = resolveGroupMemberNodes(
            entry.room,
            groupKey,
            forestById,
            memberTreeContext,
          );
          if (members.length > 0 && isGroupRowExpanded(groupKey)) {
            for (const key of threadView.rowKeys(members, (id) => `${groupKey}:${id}`))
              keys.push(key);
            const shownIds = collectGroupShownMemberIds(members);
            const extraMembers = entry.members.filter((m) => !shownIds.has(m.id));
            for (const key of threadView.rowKeys(extraMembers, rowKeyOf)) keys.push(key);
          } else {
            for (const key of threadView.rowKeys(entry.members, rowKeyOf)) keys.push(key);
          }
        } else {
          for (const key of threadView.rowKeys([entry.node], rowKeyOf)) keys.push(key);
        }
      }
    } else if (visible !== null) {
      for (const key of threadView.rowKeys(visible.rows, rowKeyOf)) keys.push(key);
    }
    const matchesArchiveFilter = (id: string): boolean => {
      if (rowState.archivedFilter === "show") return true;
      if (rowState.archivedFilter === "only") return archivedSessionSet.has(id);
      return !archivedSessionSet.has(id);
    };
    const remoteWorkspaceHasUnloaded =
      group.remote &&
      workspaceId !== undefined &&
      (workspaceById
        .get(workspaceId)
        ?.sessionIds.some((id) => list.byId[id] === undefined && matchesArchiveFilter(id)) ??
        false);
    const pagedWorkspace = localWorkspace || remoteWorkspaceHasUnloaded;
    const history = pagedWorkspace
      ? (list.workspaceHistory?.[workspaceId] ??
        (list.canSearchWorkspaceHistory ? "search" : "done"))
      : undefined;
    const hasMore = history === undefined ? !group.remote && list.hasMore : history !== "done";
    const canExpand = group.expanded && (hiddenCount > 0 || hasMore);
    if (canExpand) keys.push(`overflow:${group.key}`);
    const workspaceMarker =
      workspaceId !== undefined && workspaceDrag?.over?.id === workspaceId
        ? (workspaceDrag?.over?.half ?? null)
        : null;
    const canMoveToSection = workspaceId !== undefined && sectionProjects.has(workspaceId);
    // Hovering a project group, nested or not, settles on that group: it accepts the
    // dragged Thread only when it is a different local Codex project.
    const projectDropTarget =
      workspaceId !== undefined && projectDropTargets?.has(workspaceId) ? workspaceId : null;
    const workspaceDragProps =
      workspaceId === undefined || (sectioned && !canMoveToSection)
        ? undefined
        : {
            start: () => {
              beginWorkspaceDrag(workspaceId);
            },
            end: () => {
              if (!sectioned && workspaceDrag?.over) {
                commitWorkspaceDrag(workspaceDrag, workspaceDrag.over);
              } else {
                setWorkspaceDrag(null);
              }
              workspaceDropCommitted.current = false;
            },
            // A sectioned Workspace keeps mouse dragging for moving between
            // sections; touch dragging only reorders and has no valid drop there.
            ...(sectioned || activityOrdered
              ? {}
              : {
                  touch: {
                    start: () => {
                      beginWorkspaceDrag(workspaceId);
                    },
                    move: (clientX: number, clientY: number) => {
                      moveTouchWorkspaceDrag(workspaceId, clientX, clientY);
                    },
                    finish: (clientX: number, clientY: number) => {
                      finishTouchWorkspaceDrag(workspaceId, clientX, clientY);
                    },
                    cancel: cancelTouchWorkspaceDrag,
                  },
                }),
          };
    const hoverWorkspace =
      workspaceId === undefined || !compatibleDrag
        ? undefined
        : (half: "before" | "after") => {
            setWorkspaceDrag((active) =>
              active === null
                ? active
                : { workspaceId: active.workspaceId, over: { id: workspaceId, half } },
            );
          };
    const dropWorkspace =
      workspaceId === undefined || !compatibleDrag
        ? undefined
        : (half: "before" | "after") => {
            commitWorkspaceDrag(workspaceDrag, { id: workspaceId, half });
          };
    const renderSessionNode = (node: SessionNode): ReactNode => {
      // Session drag never leaves its browser-local account, and pinned
      // rows reorder only within their leading pinned block.
      const sameGroupDrag = drag !== null && drag.accountKey === group.key;
      const compatibleTarget = sameGroupDrag && drag.pinned === node.pinned;
      const canLocalReorder =
        workspaceId !== undefined && !group.remote && (node.tree?.depth ?? 0) === 0;
      const canSectionDragRow = sectionDrag.canDragRow(node, Boolean(group.remote));
      const canProjectDragRow =
        moveSessionToProject !== undefined &&
        !group.remote &&
        !node.blank &&
        !node.archived &&
        (node.tree?.depth ?? 0) === 0 &&
        nativeThreadIds.has(node.id);
      const dragProps = resolveSessionDragProps(
        `${group.key}:${node.id}`,
        {
          accountKey: group.key,
          sessionId: node.id,
          pinned: node.pinned,
          blank: node.blank,
          canLocalReorder,
          canSectionDragRow,
          canProjectDragRow,
        },
        compatibleTarget,
        !sectionDrag.hasSectionTarget && sameGroupDrag && drag.over?.id === node.id
          ? drag.over.half
          : null,
      );
      return (
        <SessionNodeItem
          key={node.id}
          rowKey={rowKeyOf(node.id)}
          showHost={!group.remote && !(workspaceId === undefined && singleRemoteHostScoped)}
          node={node}
          currentId={current}
          onOpen={open}
          onRenameRequest={onSessionRenameRequest}
          renderSlot={renderSlot}
          onReveal={
            node.id === revealSessionId && group.key === revealGroup && !revealHandledByPinned
              ? () => {
                  onSessionRevealed(node.id);
                }
              : undefined
          }
          drag={dragProps}
          useMovingSectionSessions={useMovingSectionSessions}
          t={t}
        />
      );
    };
    return (
      // Group section: header, descendant Workspaces, and own Session rows. The
      // inter-group breathing room is the section's own margin
      // (WorkspaceBrowser.module.css).
      <div
        key={group.key}
        data-sidebar-group={group.key}
        data-workspace-drop={workspaceMarker ?? undefined}
        style={{ "--dsh-workspace-indent": `${depth * 12}px` } as CSSProperties}
        className={clsx(
          css.groupSection,
          workspaceMarker === "before" && css.workspaceDropBefore,
          workspaceMarker === "after" && css.workspaceDropAfter,
          projectDrag !== null && projectDrag.over === workspaceId && css.projectDropTarget,
        )}
        onDragLeave={
          projectDrag === null || projectDrag.over !== workspaceId
            ? undefined
            : (e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                setProjectDrag((active) => active && { ...active, over: null });
              }
        }
        onDragOver={
          workspaceDrag === null
            ? projectDrag === null || workspaceId === undefined
              ? undefined
              : (e) => {
                  e.stopPropagation();
                  if (projectDrag.over !== projectDropTarget)
                    setProjectDrag({ ...projectDrag, over: projectDropTarget });
                  if (projectDropTarget === null) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  sectionDrag.clearHover();
                  if (drag?.over) setDrag({ ...drag, over: null });
                }
            : (e) => {
                e.preventDefault();
                if (hoverWorkspace === undefined && parents.get(group.key) !== undefined) return;
                e.stopPropagation();
                if (hoverWorkspace === undefined) {
                  e.dataTransfer.dropEffect = "none";
                  if (workspaceDrag.over !== null)
                    setWorkspaceDrag({ ...workspaceDrag, over: null });
                } else {
                  e.dataTransfer.dropEffect = "move";
                  hoverWorkspace(workspaceGroupHalf(e));
                }
              }
        }
        onDrop={
          workspaceDrag === null
            ? projectDrag === null || projectDropTarget === null
              ? undefined
              : (e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  // The row's dragend must not also commit a stale local reorder.
                  sessionDropCommitted.current = true;
                  setDrag(null);
                  sectionDrag.end();
                  setProjectDrag(null);
                  moveSessionToProject?.(projectDrag.sessionId, projectDropTarget);
                }
            : (e) => {
                e.preventDefault();
                if (dropWorkspace === undefined && parents.get(group.key) !== undefined) return;
                e.stopPropagation();
                if (dropWorkspace === undefined) {
                  workspaceDropCommitted.current = true;
                  setWorkspaceDrag(null);
                } else {
                  dropWorkspace(workspaceGroupHalf(e));
                }
              }
        }
      >
        {workspaceId === undefined ? (
          <SectionHeading
            label={t("group.ungrouped")}
            expanded={group.expanded}
            onToggle={() => {
              toggleGroup(group);
            }}
            rowKey={`workspace:${group.key}`}
            orderHandle
            action={
              canStartProjectless
                ? {
                    label: t("actions.newSession"),
                    icon: <SquarePen size={14} strokeWidth={1.7} aria-hidden="true" />,
                    onActivate: () => {
                      setGroupExpanded(group.key, true);
                      phoneSidebar?.close();
                      startSession();
                    },
                  }
                : undefined
            }
          />
        ) : (
          <ProjectRowItem
            copyWorkingDirectory={copyWorkingDirectory}
            newShortcut={shortcuts.find((row) => row.id === "session.new")}
            group={group}
            currentLocation={
              group.key === currentGroup ||
              (!group.expanded && currentGroupAncestors.has(group.key))
            }
            foldedActivity={foldedActivity}
            showHost={!singleRemoteHostScoped}
            home={home}
            t={t}
            onToggle={() => {
              toggleGroup(group);
            }}
            onCreate={() => {
              if (group.workspaceId !== undefined) {
                // Preserve even the implicit default against current-session auto-expansion.
                setGroupExpanded(group.key, group.expanded);
                phoneSidebar?.close();
                startSession(group.workspaceId);
              }
            }}
            drag={workspaceDragProps}
            pin={
              setWorkspacePinned
                ? {
                    pinned,
                    toggle: () => {
                      workspaceToRefocus.current = workspaceId;
                      if (!pinned) setSectionExpanded(PINNED_SECTION_KEY, true);
                      setWorkspacePinned(workspaceId, !pinned).catch((reason: unknown) => {
                        console.warn("workspace pin rejected:", reason);
                      });
                    },
                  }
                : undefined
            }
            actions={
              localWorkspace
                ? {
                    ...(canMoveToSection
                      ? { moveToSection: () => setSectionMoveId(workspaceId) }
                      : {}),
                    rename: () => onRenameRequest(workspaceId, group.label),
                    defaultHarness: (returnFocusTo) =>
                      onDefaultHarnessRequest(workspaceId, group.label, returnFocusTo),
                    delete: () => onDeleteRequest(workspaceId, group.label),
                  }
                : undefined
            }
          />
        )}
        {childRows.length > 0 && <div role="group">{childRows}</div>}
        {(hasSessions ||
          (recentWindow !== null && recentWindow.entries.length > 0) ||
          canExpand) && (
          <div
            role="group"
            className={css.groupSessions}
            // A 16px folder slot plus its 6px gap: child glyphs start at the
            // project's title edge. Keep the same inherited indent for exit clones.
            style={
              {
                "--dsh-workspace-indent": `${workspaceId === undefined ? 0 : depth * 12 + 22}px`,
              } as CSSProperties
            }
            onDragOver={
              drag !== null && drag.accountKey === group.key
                ? (event) => {
                    const over = localReorderGapTarget(event, drag.pinned);
                    if (over === null) return;
                    sectionDrag.clearHover();
                    if (drag.over?.id !== over.id || drag.over.half !== over.half)
                      setDrag({ ...drag, over });
                    event.preventDefault();
                    event.stopPropagation();
                    event.dataTransfer.dropEffect = "move";
                  }
                : undefined
            }
            onDrop={
              drag !== null && drag.accountKey === group.key
                ? (event) => {
                    if (event.dataTransfer.dropEffect === "copy") return;
                    const over = localReorderGapTarget(event, drag.pinned);
                    if (over === null) return;
                    event.preventDefault();
                    event.stopPropagation();
                    sectionDrag.end();
                    commitSessionDrag(drag, over);
                  }
                : undefined
            }
          >
            {recentWindow !== null ? (
              recentWindow.entries.map((entry) => {
                if (entry.kind !== "group") {
                  return (
                    <ThreadTreeRows key={entry.node.id} roots={[entry.node]} rowKeyOf={rowKeyOf}>
                      {renderSessionNode}
                    </ThreadTreeRows>
                  );
                }
                const groupKey = `recent-group:${entry.room.roomId}`;
                const memberNodes = resolveGroupMemberNodes(
                  entry.room,
                  groupKey,
                  forestById,
                  memberTreeContext,
                );
                const expandedGroup = memberNodes.length > 0 && isGroupRowExpanded(groupKey);
                const shownIds = expandedGroup
                  ? collectGroupShownMemberIds(memberNodes)
                  : undefined;
                const extraMembers =
                  shownIds === undefined
                    ? entry.members
                    : entry.members.filter((m) => !shownIds.has(m.id));
                return (
                  <Fragment key={groupKey}>
                    <GroupThreadTreeBranch
                      groupKey={groupKey}
                      memberNodes={memberNodes}
                      expanded={expandedGroup}
                      rowKeyOf={(id) => `${groupKey}:${id}`}
                      header={renderSlot("sidebar.workspaces.groups.row", {
                        roomId: entry.room.roomId,
                        rowKey: groupKey,
                        placement: "recent",
                        showHost: !singleRemoteHostScoped,
                        memberExpand: {
                          expanded: expandedGroup,
                          hasMembers: memberNodes.length > 0,
                          roving: true,
                          onToggle: () => toggleGroupRowExpanded(groupKey),
                        },
                      })}
                      renderMemberRow={(node) =>
                        renderGroupMemberSession(entry.room.roomId, groupKey, node)
                      }
                    />
                    {extraMembers.length > 0 && (
                      <ThreadTreeRows roots={extraMembers} rowKeyOf={rowKeyOf}>
                        {renderSessionNode}
                      </ThreadTreeRows>
                    )}
                  </Fragment>
                );
              })
            ) : (
              <ThreadTreeRows roots={visible?.rows ?? []} rowKeyOf={rowKeyOf}>
                {renderSessionNode}
              </ThreadTreeRows>
            )}
            {canExpand && (
              <SessionListExpansion
                rowKey={`overflow:${group.key}`}
                hiddenCount={hiddenCount}
                hasMore={hasMore}
                loading={
                  history === undefined ? !group.remote && list.loading : history === "loading"
                }
                workspaceHistory={history}
                workspaceId={pagedWorkspace ? workspaceId : undefined}
                fillWorkspace={
                  localWorkspace &&
                  workspaceReady &&
                  list.phase === "ready" &&
                  list.workspaceHistory?.[workspaceId] === undefined &&
                  ordinaryCount < GROUP_INITIAL_ROWS
                }
                expand={() => {
                  setSessionLimits((limits) => ({
                    ...limits,
                    [group.key]: (limits[group.key] ?? GROUP_INITIAL_ROWS) + SIDEBAR_PAGE_ROWS,
                  }));
                }}
                loadMoreSessions={loadMoreSessions}
                t={t}
              />
            )}
          </div>
        )}
      </div>
    );
  };

  const pinnedGroupRows = pinnedSectionExpanded
    ? pinnedGroups.map((group) => renderGroup(group, 0, pinnedKeys))
    : undefined;
  const nativeSectionKeys = new Map<string, string[]>();
  const sectionGroupRows = new Map<string, ReactNode[]>();
  for (const section of nativeLayout) {
    const keys = nativeSectionRowKeys([section], threadView.rowKeys);
    nativeSectionKeys.set(section.key, keys);
    if (section.expanded)
      sectionGroupRows.set(
        section.key,
        (sectionRoots.get(section.id) ?? []).map((group) => renderGroup(group, 0, keys)),
      );
  }
  const emptyKeys: string[] = [];
  if (
    !hostScopeFiltered &&
    groups.length === 0 &&
    !showPinnedSection &&
    nativeSections.length === 0
  )
    emptyKeys.push("empty");
  const defaultSectionDrop = projectSectionDrop(null);
  const showFilterEmptyHint =
    hostScopeFiltered && workspaceRoots.length === 0 && pinnedGroups.length === 0;
  const showWorkspacesSection =
    workspaceRoots.length > 0 ||
    showFilterEmptyHint ||
    !!defaultSectionDrop ||
    (onAddWorkspace !== undefined && rowState.archivedFilter !== "only");
  const workspacesKeys: string[] = [];
  const workspaceRows: ReactNode[] = [];
  if (showWorkspacesSection) workspacesKeys.push(`section:${WORKSPACES_SECTION_KEY}`);
  if (workspacesSectionExpanded) {
    if (showFilterEmptyHint) {
      workspacesKeys.push("empty:host-scope");
      workspaceRows.push(
        <div key="empty:host-scope" className={css.filterEmptyHint} data-row-key="empty:host-scope">
          <span>{t("hostScope.emptyWorkspaces")}</span>
          {onResetHostScope !== undefined && (
            <button type="button" className={css.emptyAction} onClick={onResetHostScope}>
              {t("hostScope.showAll")}
            </button>
          )}
        </div>,
      );
    }
    for (const group of shownWorkspaceRoots)
      workspaceRows.push(renderGroup(group, 0, workspacesKeys));
    if (!allWorkspacesShown && collapsedWorkspaces.hiddenCount > 0) {
      workspacesKeys.push("overflow:workspaces");
      workspaceRows.push(
        <button
          key="overflow:workspaces"
          type="button"
          className={css.sessionOverflowButton}
          data-row-key="overflow:workspaces"
          onClick={() => setAllWorkspacesShown(true)}
        >
          {t("workspaces.expand")}
        </button>,
      );
    }
  }
  const recentRoot = rootGroups.find((group) => group.key === UNGROUPED_KEY);
  const recentsKeys: string[] = [];
  const recentsRows =
    recentRoot === undefined ? undefined : renderGroup(recentRoot, 0, recentsKeys);
  const sectionBlocks = new Map<string, ReactNode>();
  if (showGroupsSection) {
    sectionBlocks.set(
      GROUPS_SECTION_KEY,
      <SidebarSectionBlock
        key={GROUPS_SECTION_KEY}
        blockKey={GROUPS_SECTION_KEY}
        controller={sectionOrderState}
        mouseEnabled={sectionOrderMouseEnabled}
      >
        {renderSlot("sidebar.workspaces.groups.section", {
          expanded: groupsSectionExpanded,
          onToggle: () => {
            setSectionExpanded(GROUPS_SECTION_KEY, !groupsSectionExpanded);
          },
          rowKey: `section:${GROUPS_SECTION_KEY}`,
          roomIds: recentGroupRooms.map((room) => room.roomId),
          showHost: !singleRemoteHostScoped,
          allowCreate: !singleRemoteHostScoped,
          scopedRemoteHostIds,
          renderGroupBranch: (roomId, renderHeader) => {
            const groupKey = `group:${roomId}`;
            const memberNodes = resolveGroupMemberNodes(
              groupRoomById.get(roomId),
              groupKey,
              forestById,
              memberTreeContext,
            );
            const expandedGroup = memberNodes.length > 0 && isGroupRowExpanded(groupKey);
            return (
              <GroupThreadTreeBranch
                key={groupKey}
                groupKey={groupKey}
                memberNodes={memberNodes}
                expanded={expandedGroup}
                rowKeyOf={(id) => `${groupKey}:${id}`}
                header={renderHeader({
                  expanded: expandedGroup,
                  hasMembers: memberNodes.length > 0,
                  roving: true,
                  onToggle: () => toggleGroupRowExpanded(groupKey),
                })}
                renderMemberRow={(node) => renderGroupMemberSession(roomId, groupKey, node)}
              />
            );
          },
        })}
      </SidebarSectionBlock>,
    );
  }
  for (const section of nativeLayout) {
    sectionBlocks.set(
      section.key,
      <SidebarSectionBlock
        key={section.key}
        blockKey={section.key}
        controller={sectionOrderState}
        mouseEnabled={sectionOrderMouseEnabled}
      >
        <NativeSection
          entry={section}
          groupRows={sectionGroupRows.get(section.key)}
          projectSectionDrop={projectSectionDrop}
          manageThreadSection={manageThreadSection}
          onSectionNewSession={onSectionNewSession}
          onSectionAddProject={onSectionAddProject}
          sectionDrag={sectionRowDrag}
          currentId={current}
          showHost={!singleRemoteHostScoped}
          onOpen={open}
          onRenameRequest={onSessionRenameRequest}
          renderSlot={renderSlot}
          useMovingSectionSessions={useMovingSectionSessions}
          revealSessionId={revealSessionId}
          onSessionRevealed={onSessionRevealed}
          setSectionExpanded={setSectionExpanded}
          t={t}
        />
      </SidebarSectionBlock>,
    );
  }
  if (showWorkspacesSection) {
    sectionBlocks.set(
      WORKSPACES_SECTION_KEY,
      <SidebarSectionBlock
        key={WORKSPACES_SECTION_KEY}
        blockKey={WORKSPACES_SECTION_KEY}
        controller={sectionOrderState}
        mouseEnabled={sectionOrderMouseEnabled}
      >
        <SectionHeading
          label={t("section.workspaces")}
          projectDrop={defaultSectionDrop}
          expanded={workspacesSectionExpanded}
          onToggle={() => {
            if (workspacesSectionExpanded) setAllWorkspacesShown(false);
            setSectionExpanded(WORKSPACES_SECTION_KEY, !workspacesSectionExpanded);
          }}
          rowKey={`section:${WORKSPACES_SECTION_KEY}`}
          orderHandle
          action={
            onAddWorkspace !== undefined
              ? {
                  label: t("workspace.add"),
                  icon: <Plus size={14} strokeWidth={1.7} aria-hidden="true" />,
                  onActivate: onAddWorkspace,
                  shortcutKeys: addWorkspaceShortcut?.keys,
                  ariaKeyShortcuts: addWorkspaceShortcut?.aria,
                  buttonRef: addWorkspaceButtonRef,
                }
              : undefined
          }
        />
        {workspaceRows}
      </SidebarSectionBlock>,
    );
  }
  if (recentsRows !== undefined) {
    sectionBlocks.set(
      RECENTS_SECTION_KEY,
      <SidebarSectionBlock
        key={RECENTS_SECTION_KEY}
        blockKey={RECENTS_SECTION_KEY}
        controller={sectionOrderState}
        mouseEnabled={sectionOrderMouseEnabled}
      >
        {recentsRows}
      </SidebarSectionBlock>,
    );
  }
  const orderedSectionKeys = sectionOrderState.order.filter((key) => sectionBlocks.has(key));
  const rowKeys = [
    ...pinnedKeys,
    ...orderedSectionKeys.flatMap((key) => {
      if (key === GROUPS_SECTION_KEY) return groupsKeys;
      if (key === WORKSPACES_SECTION_KEY) return workspacesKeys;
      if (key === RECENTS_SECTION_KEY) return recentsKeys;
      return nativeSectionKeys.get(key) ?? [];
    }),
    ...emptyKeys,
  ];
  const workspaceDropAtListStart =
    !showPinnedSection &&
    orderedSectionKeys[0] === WORKSPACES_SECTION_KEY &&
    shownWorkspaceRoots[0]?.workspaceId !== undefined &&
    workspaceDrag?.over?.id === shownWorkspaceRoots[0].workspaceId &&
    workspaceDrag?.over?.half === "before";
  const orderedSectionBlocks = orderedSectionKeys.flatMap((key) => {
    const block = sectionBlocks.get(key);
    return block === undefined ? [] : [block];
  });
  return (
    <div
      ref={treeBody}
      className={clsx(css.treeBody, css.wide)}
      onDragOver={sectionDrag.active ? sectionDrag.clearHover : undefined}
      onDragLeave={
        sectionDrag.active
          ? (event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              )
                sectionDrag.clearHover();
            }
          : undefined
      }
    >
      {workspaceDropAtListStart && <span className={css.listTopDropIndicator} aria-hidden="true" />}
      <AnimatedRows
        className={clsx(css.list, workspaceDropAtListStart && css.listTopDropActive)}
        label={t("section.sessions")}
        rowKeys={rowKeys}
        scrollRef={scrollRef}
        onScroll={onScroll}
        ready={list.phase === "ready" && workspaceReady && !nativeDragActive}
        resetKey={JSON.stringify([
          animationResetKey,
          sessionLimits,
          allWorkspacesShown,
          pinnedSectionExpanded,
          groupsSectionExpanded,
          workspacesSectionExpanded,
        ])}
      >
        <PinnedSection
          rows={pinnedRows}
          reorderPinnedSession={workspaceReady ? reorderPinnedSession : undefined}
          hasWorkspaces={pinnedGroups.length > 0}
          hasExtraItems={pinnedGroupRooms.length > 0}
          leadingChildren={
            pinnedGroupRooms.length > 0
              ? pinnedGroupRooms.map((room) => {
                  const groupKey = `pinned-group:${room.roomId}`;
                  const memberNodes = resolveGroupMemberNodes(
                    room,
                    groupKey,
                    forestById,
                    memberTreeContext,
                  );
                  const expandedGroup = memberNodes.length > 0 && isGroupRowExpanded(groupKey);
                  return (
                    <GroupThreadTreeBranch
                      key={groupKey}
                      groupKey={groupKey}
                      memberNodes={memberNodes}
                      expanded={expandedGroup}
                      rowKeyOf={(id) => `${groupKey}:${id}`}
                      header={renderSlot("sidebar.workspaces.groups.row", {
                        roomId: room.roomId,
                        rowKey: groupKey,
                        placement: "pinned",
                        showHost: !singleRemoteHostScoped,
                        memberExpand: {
                          expanded: expandedGroup,
                          hasMembers: memberNodes.length > 0,
                          roving: true,
                          onToggle: () => toggleGroupRowExpanded(groupKey),
                        },
                      })}
                      renderMemberRow={(node) =>
                        renderGroupMemberSession(room.roomId, groupKey, node)
                      }
                    />
                  );
                })
              : undefined
          }
          sectionDrag={sectionDrag.interaction}
          currentId={current}
          showHost={!singleRemoteHostScoped}
          onOpen={open}
          onRenameRequest={onSessionRenameRequest}
          renderSlot={renderSlot}
          useMovingSectionSessions={useMovingSectionSessions}
          revealSessionId={revealSessionId}
          onSessionRevealed={onSessionRevealed}
          expanded={pinnedSectionExpanded}
          onToggle={() => {
            setSectionExpanded(PINNED_SECTION_KEY, !pinnedSectionExpanded);
          }}
          t={t}
        >
          {pinnedGroupRows}
        </PinnedSection>
        {(orderedSectionBlocks.length > 0 || sectionDrag.canDropToUnsectioned) && (
          <div
            className={clsx(
              css.unsectionedZone,
              sectionDrag.isUnsectionedTarget && css.unsectionedDropTarget,
            )}
            data-section-drop-unsectioned=""
            onDragOver={
              sectionDrag.canDropToUnsectioned
                ? (event) => {
                    if (isInsideSectionDropExclusion(event.target)) {
                      sectionDrag.clearHover();
                      return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    event.dataTransfer.dropEffect = "move";
                    sectionDrag.hoverUnsectioned();
                  }
                : undefined
            }
            onDrop={
              sectionDrag.canDropToUnsectioned
                ? (event) => {
                    if (isInsideSectionDropExclusion(event.target)) return;
                    if (event.dataTransfer.dropEffect === "copy") return;
                    event.preventDefault();
                    event.stopPropagation();
                    sectionDrag.dropUnsectioned(event.dataTransfer.dropEffect);
                  }
                : undefined
            }
          >
            {orderedSectionBlocks}
            {!showWorkspacesSection &&
              recentsRows === undefined &&
              sectionDrag.canDropToUnsectioned && (
                <div className={css.unsectionedDropHint}>{t("section.unsectioned")}</div>
              )}
          </div>
        )}
        {emptyKeys.length > 0 && (
          <EmptySessions
            rowState={rowState}
            onLeaveArchivedOnly={onLeaveArchivedOnly}
            partial={list.hasMore}
            t={t}
          />
        )}
      </AnimatedRows>
      <span className={css.fade} />
      {sectionMoveId && sectionProjects.has(sectionMoveId) && moveWorkspaceToSection && (
        <MoveSectionForm
          key={sectionMoveId}
          current={nativeSectionOf.get(sectionMoveId) ?? ""}
          sections={nativeSections}
          move={(target) => moveWorkspaceToSection(sectionMoveId, target)}
          dismiss={() => setSectionMoveId(undefined)}
          defaultLabel={t("section.workspaces")}
          failedLabel={t("section.projectMoveFailed")}
          t={t}
        />
      )}
      {sectionMoveError && (
        <Toast text={t("section.projectMoveFailed")} onDone={() => setSectionMoveError(false)} />
      )}
    </div>
  );
}

/** The flat "In one list" body: every session is one draggable top-level row. */
const NO_THREAD_SECTIONS: readonly WorkspaceThreadSection[] = [];
const NO_PINNED_WORKSPACE_IDS: readonly string[] = [];

const GroupMemberSessionItem = memo(function GroupMemberSessionItem({
  roomId,
  rowKeyPrefix,
  node,
  currentId,
  showHost,
  onOpenMemberThread,
  onSessionRenameRequest,
  renderSlot,
  useMovingSectionSessions,
  t,
}: {
  roomId: string;
  rowKeyPrefix: string;
  node: SessionNode;
  currentId: SessionId | undefined;
  showHost: boolean;
  onOpenMemberThread: SessionTreeProps["onOpenMemberThread"];
  onSessionRenameRequest: SessionTreeProps["onSessionRenameRequest"];
  renderSlot: SessionTreeProps["renderSlot"];
  useMovingSectionSessions: SessionTreeProps["useMovingSectionSessions"];
  t: SessionTreeProps["t"];
}): ReactNode {
  const handleOpen = useCallback(
    (id: SessionId, options?: SessionOpenOptions) => {
      onOpenMemberThread(roomId, id, options);
    },
    [onOpenMemberThread, roomId],
  );
  return (
    <SessionNodeItem
      rowKey={`${rowKeyPrefix}:${node.id}`}
      showHost={showHost}
      hideTitlePrefix
      node={node}
      currentId={currentId}
      onOpen={handleOpen}
      onRenameRequest={onSessionRenameRequest}
      renderSlot={renderSlot}
      useMovingSectionSessions={useMovingSectionSessions}
      t={t}
    />
  );
});

const EMPTY_HIDDEN_MEMBER_IDS: ReadonlySet<string> = new Set();

function nativeSectionLayout(
  sections: readonly WorkspaceThreadSection[],
  list: SessionListState,
  rowState: SessionRowState,
  statuses: SessionStatuses,
  expansion: SessionTreeProps["sectionExpansion"],
  precomputedRoots?: ReadonlyMap<SessionId, SessionNode>,
) {
  if (!sections.length) return [];
  const roots =
    precomputedRoots ??
    new Map(deriveThreadForest(list, rowState, statuses).map((node) => [node.id, node]));
  const placed = new Set<SessionId>();
  return sections.map((section) => {
    const { id, threadIds } = section;
    const key = nativeSectionOrderKey(id);
    const rows = threadIds.flatMap((threadId) => {
      const row = roots.get(threadId);
      if (!row || row.pinned || placed.has(threadId)) return [];
      placed.add(threadId);
      return [row];
    });
    return { id, section, key, rows, expanded: sectionExpanded(expansion, key) };
  });
}

function nativeSectionRowKeys(
  sections: ReturnType<typeof nativeSectionLayout>,
  visibleRowKeys: (roots: readonly SessionNode[], keyOf?: (id: string) => string) => string[],
): string[] {
  return sections.flatMap(({ key, rows, expanded }) => [
    `section:${key}`,
    ...(expanded ? visibleRowKeys(rows, (id) => `session:${id}`) : []),
  ]);
}

function NativeSection({
  entry,
  groupRows,
  projectSectionDrop,
  manageThreadSection,
  onSectionNewSession,
  onSectionAddProject,
  setSectionExpanded,
  ...rowProps
}: Omit<
  ComponentProps<typeof PinnedSection>,
  "rows" | "expanded" | "onToggle" | "customSection" | "headingActions" | "children"
> & {
  entry: ReturnType<typeof nativeSectionLayout>[number];
  manageThreadSection?: SessionTreeProps["manageThreadSection"];
  onSectionNewSession?: SessionTreeProps["onSectionNewSession"];
  onSectionAddProject?: SessionTreeProps["onSectionAddProject"];
  /** Rendered Workspace groups of this expanded section. */
  groupRows?: ReactNode;
  projectSectionDrop?: (sectionId: string) => SectionHeadingProps["projectDrop"];
  setSectionExpanded: SessionTreeProps["setSectionExpanded"];
}) {
  const { key, section, rows, expanded } = entry;
  return (
    <PinnedSection
      {...rowProps}
      rows={rows}
      customSection={{ key, section, projectDrop: projectSectionDrop?.(section.id) }}
      headingActions={
        (manageThreadSection || onSectionNewSession) &&
        isManageableCustomSection(section) && (
          <>
            {manageThreadSection && (
              <ThreadSectionActions
                section={section}
                request={manageThreadSection}
                onAddProject={onSectionAddProject}
                t={rowProps.t}
              />
            )}
            {onSectionNewSession && (
              <ThreadSectionNewSessionButton
                section={section}
                onStart={onSectionNewSession}
                t={rowProps.t}
              />
            )}
          </>
        )
      }
      expanded={expanded}
      onToggle={() => setSectionExpanded(key, !expanded)}
    >
      {groupRows}
    </PinnedSection>
  );
}

function FlatList({
  list,
  groupRooms,
  showGroupsSection = true,
  scopedRemoteHostIds,
  sessionIds,
  rowState,
  nativeSections,
  nativeThreadIds,
  useMovingSectionSessions,
  moveSessionToSection,
  reorderPinnedSession,
  finePointer,
  sectionOrderMouseEnabled,
  canPruneNativeSections = false,
  manageThreadSection,
  onSectionNewSession,
  onSectionAddProject,
  onLeaveArchivedOnly,
  useSessionStatus,
  open,
  onOpenMemberThread,
  onSessionRenameRequest,
  usePanelInfo,
  setSessionOrder,
  sectionExpansion,
  sectionOrder,
  setSectionOrder,
  sectionOrderKeys,
  setSectionExpanded,
  workspaceReady,
  animationResetKey,
  scrollRef,
  onScroll,
  limit,
  setLimit,
  revealSessionId,
  onSessionRevealed,
  renderSlot,
  loadMoreSessions,
  pendingSelectedId,
  hostScopeFiltered = false,
  singleRemoteHostScoped = false,
  onResetHostScope,
  t,
}: Pick<
  SessionTreeProps,
  | "useSessionStatus"
  | "open"
  | "onOpenMemberThread"
  | "onSessionRenameRequest"
  | "renderSlot"
  | "usePanelInfo"
  | "setSessionOrder"
  | "sectionExpansion"
  | "sectionOrder"
  | "setSectionOrder"
  | "sectionOrderKeys"
  | "setSectionExpanded"
  | "workspaceReady"
  | "animationResetKey"
  | "revealSessionId"
  | "onSessionRevealed"
  | "rowState"
  | "nativeSections"
  | "nativeThreadIds"
  | "useMovingSectionSessions"
  | "moveSessionToSection"
  | "reorderPinnedSession"
  | "finePointer"
  | "sectionOrderMouseEnabled"
  | "canPruneNativeSections"
  | "manageThreadSection"
  | "onSectionNewSession"
  | "onSectionAddProject"
  | "onLeaveArchivedOnly"
  | "loadMoreSessions"
  | "pendingSelectedId"
  | "hostScopeFiltered"
  | "singleRemoteHostScoped"
  | "onResetHostScope"
  | "showGroupsSection"
  | "scopedRemoteHostIds"
  | "t"
> &
  ScrollBinding & {
    list: SessionListState;
    groupRooms: readonly SidebarGroupRoomItem[];
    sessionIds: readonly SessionId[];
    limit: number;
    setLimit: (limit: number) => void;
  }) {
  const panelActive = usePanelInfo((info) => info.activePanelId !== null);
  const rawStatuses = useSessionStatus((s) => s);
  const statuses = useMemo(
    () => statusesWithoutPendingUnread(rawStatuses, pendingSelectedId),
    [rawStatuses, pendingSelectedId],
  );
  const threadView = useThreadTreeView();
  const hiddenGroupMemberIds = useMemo(
    () =>
      rowState.archivedFilter === "only"
        ? EMPTY_HIDDEN_MEMBER_IDS
        : collectHiddenGroupMemberIds(groupRooms),
    [groupRooms, rowState.archivedFilter],
  );
  const flatForestCacheRef = useRef(new Map<SessionId, SessionNode>());
  const rawFlatForest = useMemo(
    () => deriveThreadForest(list, rowState, statuses, undefined, flatForestCacheRef.current),
    [list, rowState, statuses],
  );
  const flatForestById = useMemo(() => indexThreadForest(rawFlatForest), [rawFlatForest]);
  const flatGroupRoomById = useMemo(
    () => new Map(groupRooms.map((room) => [room.roomId, room])),
    [groupRooms],
  );
  const memberTreeContext = useMemo<GroupMemberTreeContext>(
    () => ({
      list,
      pinnedSessionIds: rowState.pinnedSessionIds,
      archivedSessionIds: rowState.archivedSessionIds,
      statuses,
    }),
    [list, rowState.pinnedSessionIds, rowState.archivedSessionIds, statuses],
  );
  const visibleForestRoots = useMemo(
    () =>
      new Map(
        (hiddenGroupMemberIds.size === 0
          ? rawFlatForest
          : filterVisibleSidebarSessions(rawFlatForest, hiddenGroupMemberIds)
        ).map((node) => [node.id, node]),
      ),
    [rawFlatForest, hiddenGroupMemberIds],
  );
  const rows = useMemo(
    () =>
      deriveFlat(list, sessionIds, rowState, statuses, visibleForestRoots, {
        floatPinned: false,
      }).filter((node) => !rowState.sectionedSessionIds?.has(node.id)),
    [list, sessionIds, rowState, statuses, visibleForestRoots],
  );
  const pinnedRows = useMemo(
    () =>
      deriveFlat(list, rowState.pinnedSessionIds, rowState, statuses, visibleForestRoots).filter(
        (node) => node.pinned,
      ),
    [list, rowState, statuses, visibleForestRoots],
  );
  const [drag, setDrag] = useState<DragState | null>(null);
  const dropCommitted = useRef(false);
  const pinnedSectionExpanded = sectionExpanded(sectionExpansion, PINNED_SECTION_KEY);
  const groupsSectionExpanded = sectionExpanded(sectionExpansion, GROUPS_SECTION_KEY);
  const pinnedGroupRooms = useMemo(
    () => [...groupRooms].filter((room) => room.pinned).sort((a, b) => b.updatedAt - a.updatedAt),
    [groupRooms],
  );
  const recentGroupRooms = useMemo(
    () => [...groupRooms].sort((a, b) => b.updatedAt - a.updatedAt),
    [groupRooms],
  );
  const revealHandledByPinned =
    pinnedSectionExpanded &&
    revealSessionId !== undefined &&
    pinnedRows.some(
      (root) => root.id === revealSessionId || root.tree?.descendantIds.includes(revealSessionId),
    );
  const nativeLayout = useMemo(
    () =>
      nativeSectionLayout(
        nativeSections,
        list,
        rowState,
        statuses,
        sectionExpansion,
        visibleForestRoots,
      ),
    [nativeSections, list, rowState, statuses, sectionExpansion, visibleForestRoots],
  );
  const visibleSectionRows = useMemo(
    () =>
      new Map<string, readonly SessionId[]>(
        nativeLayout.map((entry) => [
          entry.id,
          entry.rows.filter((row) => !row.archived && !row.pinned).map((row) => row.id),
        ]),
      ),
    [nativeLayout],
  );
  const sectionDrag = useSectionDrag({
    enabled: finePointer && moveSessionToSection !== undefined && nativeSections.length > 0,
    nativeSections,
    visibleSectionRows,
    nativeThreadIds,
    pinnedSessionIds: rowState.pinnedSessionIds,
    archivedSessionIds: rowState.archivedSessionIds,
    moveSessionToSection,
    onCancelLocalDrag: () => {
      dropCommitted.current = true;
      setDrag(null);
    },
  });
  const sectionOrderState = useSidebarSectionOrder({
    persistedOrder: sectionOrder,
    keys: sectionOrderKeys,
    setOrder: setSectionOrder,
    enabled: workspaceReady && drag === null && !sectionDrag.active,
    ready: workspaceReady,
    canPruneNativeSections,
  });
  useNativeDragAcceptance(drag !== null || sectionOrderState.draggingKey !== null);
  const currentId =
    pendingSelectedId ??
    (panelActive
      ? undefined
      : Object.values(list.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id);
  const visible = sidebarWindow(rows, limit, currentId, revealSessionId, { keepPinned: false });
  const hasOverflow =
    sidebarWindow(rows, SIDEBAR_PAGE_ROWS, currentId, revealSessionId, { keepPinned: false })
      .hiddenCount > 0;
  const commitDrag = (activeDrag: DragState, over: NonNullable<DragState["over"]>): void => {
    if (dropCommitted.current) return;
    dropCommitted.current = true;
    setDrag(null);
    const nextOrder = sessionDragOrder(sessionIds, rows, activeDrag, over, false);
    if (nextOrder !== undefined) setSessionOrder(FLAT_SESSION_ORDER_KEY, nextOrder);
  };
  const resolveFlatDragProps = useStableRowDragRegistry(
    {
      drag,
      sectionDrag,
      dropCommitted,
      setDrag,
      commitDrag,
    },
    list.byId,
  );
  const pinnedKeys: string[] = [];
  if (pinnedRows.length > 0 || pinnedGroupRooms.length > 0) {
    pinnedKeys.push(`section:${PINNED_SECTION_KEY}`);
    if (pinnedSectionExpanded) {
      for (const room of pinnedGroupRooms) {
        const groupKey = `pinned-group:${room.roomId}`;
        pinnedKeys.push(groupKey);
        if (sectionExpansion?.[groupKey] === true) {
          const members = resolveGroupMemberNodes(
            room,
            groupKey,
            flatForestById,
            memberTreeContext,
          );
          for (const key of threadView.rowKeys(members, (id) => `${groupKey}:${id}`))
            pinnedKeys.push(key);
        }
      }
      pinnedKeys.push(...threadView.rowKeys(pinnedRows, (id) => `session:${id}`));
    }
  }
  const groupsKeys: string[] = [];
  if (showGroupsSection) {
    groupsKeys.push(`section:${GROUPS_SECTION_KEY}`);
    if (groupsSectionExpanded) {
      for (const room of recentGroupRooms) {
        const groupKey = `group:${room.roomId}`;
        groupsKeys.push(groupKey);
        if (sectionExpansion?.[groupKey] === true) {
          const members = resolveGroupMemberNodes(
            room,
            groupKey,
            flatForestById,
            memberTreeContext,
          );
          for (const key of threadView.rowKeys(members, (id) => `${groupKey}:${id}`))
            groupsKeys.push(key);
        }
      }
    }
  }
  const nativeSectionKeys = new Map(
    nativeLayout.map(
      (section) => [section.key, nativeSectionRowKeys([section], threadView.rowKeys)] as const,
    ),
  );
  const flatEmpty =
    rows.length === 0 &&
    pinnedRows.length === 0 &&
    pinnedGroupRooms.length === 0 &&
    recentGroupRooms.length === 0 &&
    nativeSections.length === 0;
  const showFlatSessionsHeading =
    !flatEmpty &&
    (pinnedRows.length > 0 ||
      pinnedGroupRooms.length > 0 ||
      nativeSections.length > 0 ||
      showGroupsSection);
  const flatKeys = [
    ...(flatEmpty ? [hostScopeFiltered ? "empty:host-scope" : "empty"] : []),
    ...threadView.rowKeys(visible.rows, (id) => `recent:${id}`),
    ...(hasOverflow || list.hasMore ? ["overflow:flat"] : []),
  ];
  const sectionBlocks = new Map<string, ReactNode>();
  if (showGroupsSection) {
    sectionBlocks.set(
      GROUPS_SECTION_KEY,
      <SidebarSectionBlock
        key={GROUPS_SECTION_KEY}
        blockKey={GROUPS_SECTION_KEY}
        controller={sectionOrderState}
        mouseEnabled={sectionOrderMouseEnabled}
      >
        {renderSlot("sidebar.workspaces.groups.section", {
          expanded: groupsSectionExpanded,
          onToggle: () => {
            setSectionExpanded(GROUPS_SECTION_KEY, !groupsSectionExpanded);
          },
          rowKey: `section:${GROUPS_SECTION_KEY}`,
          roomIds: recentGroupRooms.map((room) => room.roomId),
          showHost: !singleRemoteHostScoped,
          allowCreate: !singleRemoteHostScoped,
          scopedRemoteHostIds,
          renderGroupBranch: (roomId, renderHeader) => {
            const groupKey = `group:${roomId}`;
            const memberNodes = resolveGroupMemberNodes(
              flatGroupRoomById.get(roomId),
              groupKey,
              flatForestById,
              memberTreeContext,
            );
            const expandedGroup = memberNodes.length > 0 && sectionExpansion?.[groupKey] === true;
            return (
              <GroupThreadTreeBranch
                key={groupKey}
                groupKey={groupKey}
                memberNodes={memberNodes}
                expanded={expandedGroup}
                rowKeyOf={(id) => `${groupKey}:${id}`}
                header={renderHeader({
                  expanded: expandedGroup,
                  hasMembers: memberNodes.length > 0,
                  roving: true,
                  onToggle: () => setSectionExpanded(groupKey, !expandedGroup),
                })}
                renderMemberRow={(node) => (
                  <GroupMemberSessionItem
                    key={node.id}
                    roomId={roomId}
                    rowKeyPrefix={groupKey}
                    node={node}
                    currentId={currentId}
                    showHost={!singleRemoteHostScoped}
                    onOpenMemberThread={onOpenMemberThread}
                    onSessionRenameRequest={onSessionRenameRequest}
                    renderSlot={renderSlot}
                    useMovingSectionSessions={useMovingSectionSessions}
                    t={t}
                  />
                )}
              />
            );
          },
        })}
      </SidebarSectionBlock>,
    );
  }
  for (const section of nativeLayout) {
    sectionBlocks.set(
      section.key,
      <SidebarSectionBlock
        key={section.key}
        blockKey={section.key}
        controller={sectionOrderState}
        mouseEnabled={sectionOrderMouseEnabled}
      >
        <NativeSection
          entry={section}
          manageThreadSection={manageThreadSection}
          onSectionNewSession={onSectionNewSession}
          onSectionAddProject={onSectionAddProject}
          sectionDrag={sectionDrag.interaction}
          currentId={currentId}
          showHost={!singleRemoteHostScoped}
          onOpen={open}
          onRenameRequest={onSessionRenameRequest}
          renderSlot={renderSlot}
          useMovingSectionSessions={useMovingSectionSessions}
          revealSessionId={revealSessionId}
          onSessionRevealed={onSessionRevealed}
          setSectionExpanded={setSectionExpanded}
          t={t}
        />
      </SidebarSectionBlock>,
    );
  }
  const flatSessionsZone = (
    <div
      className={clsx(
        css.unsectionedZone,
        css.flatUnsectioned,
        sectionDrag.isUnsectionedTarget && css.unsectionedDropTarget,
      )}
      data-section-drop-unsectioned=""
      onDragOver={
        sectionDrag.canDropToUnsectioned
          ? (event) => {
              if (isInsideSectionDropExclusion(event.target)) {
                sectionDrag.clearHover();
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = "move";
              sectionDrag.hoverUnsectioned();
            }
          : undefined
      }
      onDrop={
        sectionDrag.canDropToUnsectioned
          ? (event) => {
              if (isInsideSectionDropExclusion(event.target)) return;
              if (event.dataTransfer.dropEffect === "copy") return;
              event.preventDefault();
              event.stopPropagation();
              sectionDrag.dropUnsectioned(event.dataTransfer.dropEffect);
            }
          : undefined
      }
    >
      {showFlatSessionsHeading && <SectionHeading label={t("section.sessions")} orderHandle />}
      {rows.length === 0 &&
        pinnedRows.length === 0 &&
        pinnedGroupRooms.length === 0 &&
        recentGroupRooms.length === 0 &&
        nativeSections.length === 0 &&
        (hostScopeFiltered ? (
          <div className={css.filterEmptyHint} data-row-key="empty:host-scope">
            <span>{t("hostScope.emptySessions")}</span>
            {onResetHostScope !== undefined && (
              <button type="button" className={css.emptyAction} onClick={onResetHostScope}>
                {t("hostScope.showAll")}
              </button>
            )}
          </div>
        ) : (
          <EmptySessions
            rowState={rowState}
            onLeaveArchivedOnly={onLeaveArchivedOnly}
            partial={list.hasMore}
            t={t}
          />
        ))}
      <div
        className={css.flatRows}
        onDragOver={
          !sectionDrag.canDropToUnsectioned && drag !== null
            ? (event) => {
                const over = localReorderGapTarget(event, null);
                if (over === null) return;
                sectionDrag.clearHover();
                if (drag.over?.id !== over.id || drag.over?.half !== over.half)
                  setDrag({ ...drag, over });
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = "move";
              }
            : undefined
        }
        onDrop={
          !sectionDrag.canDropToUnsectioned && drag !== null
            ? (event) => {
                if (event.dataTransfer.dropEffect === "copy") return;
                const over = localReorderGapTarget(event, null);
                if (over === null) return;
                event.preventDefault();
                event.stopPropagation();
                sectionDrag.end();
                commitDrag(drag, over);
              }
            : undefined
        }
      >
        <ThreadTreeRows roots={visible.rows} rowKeyOf={(id) => `recent:${id}`}>
          {(node) => {
            const active = drag !== null;
            const canSectionDragRow = sectionDrag.canDragRow(node);
            const dragProps = resolveFlatDragProps(
              `recent:${node.id}`,
              {
                accountKey: FLAT_SESSION_ORDER_KEY,
                sessionId: node.id,
                pinned: node.pinned,
                blank: node.blank,
                canLocalReorder: true,
                canSectionDragRow,
                canProjectDragRow: false,
              },
              active,
              !sectionDrag.hasSectionTarget && active && drag.over?.id === node.id
                ? drag.over.half
                : null,
            );
            return (
              <SessionNodeItem
                key={node.id}
                rowKey={`recent:${node.id}`}
                node={node}
                showHost={!singleRemoteHostScoped}
                currentId={currentId}
                onOpen={open}
                onRenameRequest={onSessionRenameRequest}
                renderSlot={renderSlot}
                onReveal={
                  node.id === revealSessionId && !revealHandledByPinned
                    ? () => {
                        onSessionRevealed(node.id);
                      }
                    : undefined
                }
                drag={dragProps}
                useMovingSectionSessions={useMovingSectionSessions}
                t={t}
              />
            );
          }}
        </ThreadTreeRows>
      </div>
      <SessionListExpansion
        rowKey="overflow:flat"
        hiddenCount={visible.hiddenCount}
        hasMore={list.hasMore}
        loading={list.loading}
        expanded={limit > SIDEBAR_PAGE_ROWS}
        expand={() => setLimit(limit + SIDEBAR_PAGE_ROWS)}
        collapse={hasOverflow ? () => setLimit(SIDEBAR_PAGE_ROWS) : undefined}
        loadMoreSessions={loadMoreSessions}
        t={t}
      />
    </div>
  );
  if (!flatEmpty) {
    sectionBlocks.set(
      RECENTS_SECTION_KEY,
      <SidebarSectionBlock
        key={RECENTS_SECTION_KEY}
        blockKey={RECENTS_SECTION_KEY}
        controller={sectionOrderState}
        mouseEnabled={sectionOrderMouseEnabled}
      >
        {flatSessionsZone}
      </SidebarSectionBlock>,
    );
  }
  const orderedSectionKeys = sectionOrderState.order.filter((key) => sectionBlocks.has(key));
  const orderedSectionBlocks = orderedSectionKeys.flatMap((key) => {
    const block = sectionBlocks.get(key);
    return block === undefined ? [] : [block];
  });
  const rowKeys = [
    ...pinnedKeys,
    ...orderedSectionKeys.flatMap((key) => {
      if (key === GROUPS_SECTION_KEY) return groupsKeys;
      if (key === RECENTS_SECTION_KEY) return flatKeys;
      return nativeSectionKeys.get(key) ?? [];
    }),
    ...(sectionBlocks.has(RECENTS_SECTION_KEY) ? [] : flatKeys),
  ];
  return (
    <div
      className={clsx(css.treeBody, css.wide)}
      onDragOver={sectionDrag.active ? sectionDrag.clearHover : undefined}
      onDragLeave={
        sectionDrag.active
          ? (event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              )
                sectionDrag.clearHover();
            }
          : undefined
      }
    >
      <AnimatedRows
        className={clsx(css.list, css.flatList)}
        label={t("section.sessions")}
        scrollRef={scrollRef}
        onScroll={onScroll}
        rowKeys={rowKeys}
        ready={list.phase === "ready" && workspaceReady && drag === null && !sectionDrag.active}
        resetKey={`${animationResetKey}/${limit}/${String(pinnedSectionExpanded)}/${String(groupsSectionExpanded)}`}
      >
        <PinnedSection
          rows={pinnedRows}
          reorderPinnedSession={workspaceReady ? reorderPinnedSession : undefined}
          hasExtraItems={pinnedGroupRooms.length > 0}
          leadingChildren={
            pinnedGroupRooms.length > 0
              ? pinnedGroupRooms.map((room) => {
                  const groupKey = `pinned-group:${room.roomId}`;
                  const memberNodes = resolveGroupMemberNodes(
                    room,
                    groupKey,
                    flatForestById,
                    memberTreeContext,
                  );
                  const expandedGroup =
                    memberNodes.length > 0 && sectionExpansion?.[groupKey] === true;
                  return (
                    <GroupThreadTreeBranch
                      key={groupKey}
                      groupKey={groupKey}
                      memberNodes={memberNodes}
                      expanded={expandedGroup}
                      rowKeyOf={(id) => `${groupKey}:${id}`}
                      header={renderSlot("sidebar.workspaces.groups.row", {
                        roomId: room.roomId,
                        rowKey: groupKey,
                        placement: "pinned",
                        showHost: !singleRemoteHostScoped,
                        memberExpand: {
                          expanded: expandedGroup,
                          hasMembers: memberNodes.length > 0,
                          roving: true,
                          onToggle: () => setSectionExpanded(groupKey, !expandedGroup),
                        },
                      })}
                      renderMemberRow={(node) => (
                        <GroupMemberSessionItem
                          key={node.id}
                          roomId={room.roomId}
                          rowKeyPrefix={groupKey}
                          node={node}
                          currentId={currentId}
                          showHost={!singleRemoteHostScoped}
                          onOpenMemberThread={onOpenMemberThread}
                          onSessionRenameRequest={onSessionRenameRequest}
                          renderSlot={renderSlot}
                          useMovingSectionSessions={useMovingSectionSessions}
                          t={t}
                        />
                      )}
                    />
                  );
                })
              : undefined
          }
          sectionDrag={sectionDrag.interaction}
          currentId={currentId}
          showHost={!singleRemoteHostScoped}
          onOpen={open}
          onRenameRequest={onSessionRenameRequest}
          renderSlot={renderSlot}
          useMovingSectionSessions={useMovingSectionSessions}
          revealSessionId={revealSessionId}
          onSessionRevealed={onSessionRevealed}
          expanded={pinnedSectionExpanded}
          onToggle={() => {
            setSectionExpanded(PINNED_SECTION_KEY, !pinnedSectionExpanded);
          }}
          t={t}
        />
        {orderedSectionBlocks}
        {flatEmpty && flatSessionsZone}
      </AnimatedRows>
      <span className={css.fade} />
    </div>
  );
}

interface RemoteSearchState {
  query: string;
  status: "idle" | "loading" | "ready" | "error";
  items: readonly SessionSearchResultItem[];
  hasMore: boolean;
}

/** Flat search body: local metadata matches plus the current Host result page. */
function SearchResults({
  useSessions,
  useSessionStatus,
  open,
  onUnarchive,
  workspaces,
  archivedSessionIds,
  archivedFilter,
  query,
  remote,
  resultLimit,
  treeRef,
  usePanelInfo,
  scrollRef,
  onScroll,
  t,
}: Pick<WorkspaceBrowserProps, "useSessions" | "useSessionStatus" | "open" | "t" | "usePanelInfo"> &
  ScrollBinding & {
    workspaces: readonly WorkspaceView[];
    archivedSessionIds: readonly SessionNode["id"][];
    /** Search matches follow the archived filter selected for the list. */
    archivedFilter: ArchivedFilter;
    /** Unarchive an archived result row in place. */
    onUnarchive: (id: SessionNode["id"]) => void;
    query: string;
    remote: RemoteSearchState;
    resultLimit: number;
    treeRef: RefObject<HTMLDivElement | null>;
  }) {
  const panelActive = usePanelInfo((info) => info.activePanelId !== null);
  const list = useSessions((s) => s);
  const statuses = useSessionStatus((s) => s);
  const currentRemote =
    remote.query === query
      ? remote
      : { query, status: "loading" as const, items: [], hasMore: false };
  const results = useMemo(
    () =>
      deriveSearchResults(
        list,
        workspaces,
        query,
        archivedSessionIds,
        archivedFilter,
        statuses,
        currentRemote,
        resultLimit,
      ),
    [
      list,
      workspaces,
      query,
      archivedSessionIds,
      archivedFilter,
      statuses,
      currentRemote,
      resultLimit,
    ],
  );
  const pending = currentRemote.status === "loading";
  const currentId = panelActive
    ? undefined
    : Object.values(list.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id;

  useLayoutEffect(() => {
    scheduleSidebarTabStop(treeRef.current);
  }, [currentId, results, treeRef]);

  return (
    <div className={clsx(css.treeBody, css.wide)}>
      <div className={css.list} ref={scrollRef} onScroll={onScroll}>
        <div
          className={css.searchTree}
          role="tree"
          aria-label={t("search.results.aria")}
          ref={treeRef}
          onFocusCapture={() => syncSidebarTabStop(treeRef.current)}
          onKeyDown={navigateSidebar}
        >
          {results.items.map((result) => (
            <SearchResultItem
              key={result.id}
              result={result}
              currentId={currentId}
              onOpen={open}
              onUnarchive={onUnarchive}
              t={t}
            />
          ))}
        </div>
        {pending && (
          /* Two skeleton rows on an empty list, one when local matches already
             show and only the content hits are outstanding. */
          <div role="status" aria-label={t("search.pending")}>
            {(results.items.length === 0 ? [0, 1] : [0]).map((i) => (
              <div key={i} className={css.skeletonRow} aria-hidden="true">
                <span className={css.skeletonDot} />
                <span className={css.skeletonBars}>
                  <span className={css.skeletonBar} />
                  <span className={clsx(css.skeletonBar, css.skeletonBarWide)} />
                </span>
              </div>
            ))}
          </div>
        )}
        {!pending && results.items.length === 0 && (
          <div className={css.empty}>{t("search.noMatches")}</div>
        )}
        {results.hasMore && (
          <div className={css.searchStatus}>{t("search.hasMore", { n: resultLimit })}</div>
        )}
      </div>
      <span className={css.fade} />
    </div>
  );
}

/**
 * Render the browsing region.
 * @param props - composed slot props (shell owner share + store + injected actions).
 * @returns the region element tree.
 */
export function WorkspaceBrowser(props: WorkspaceBrowserProps) {
  return (
    <ThreadTreeViewProvider browser={props}>
      <WorkspaceBrowserContent {...props} />
    </ThreadTreeViewProvider>
  );
}

function WorkspaceBrowserContent({
  wide,
  usePanelInfo,
  expandSidebar,
  useSessions,
  useSessionStatus,
  useWorkspaces,
  useStore,
  actions,
  startSession,
  copyWorkingDirectory,
  open,
  openGroupMemberThread,
  markCompletionsRead,
  markGroupRoomsRead,
  requestSessionRename,
  notifyArchivedNotOpenable,
  renameWorkspace,
  deleteWorkspace,
  insertWorkspaceBefore,
  moveWorkspaceToSection,
  setWorkspacePinned,
  unarchiveSession,
  createWorkspace,
  requestManageThreadSection,
  moveSessionToSection,
  reorderPinnedSession,
  moveSessionToProject,
  setScopedSessionIds,
  setHostScopeFilter,
  searchSessions,
  searchResultLimit,
  useDirectoryFlow,
  useHostInfo,
  useShortcuts,
  useWorkspaceShortcuts,
  useNativeThreads,
  useMovingSectionSessions,
  useGroupRooms,
  useGroupListStatus,
  useHostScopeFilter,
  requestSearch,
  closeAddWorkspace,
  setDirectoryBusy,
  dismissForkError,
  refreshSessions,
  loadMoreSessions,
  renderSlot,
  t,
}: WorkspaceBrowserProps) {
  const home = useHostInfo((info) => info.home);
  const phoneSidebar = usePhoneSidebar();
  const shortcuts = useShortcuts((rows) => rows);
  const globalSearchShortcut = shortcuts.find((row) => row.id === "commandPalette.open");
  const hasGlobalSearch = globalSearchShortcut !== undefined;
  const searchShortcut =
    globalSearchShortcut ?? shortcuts.find((row) => row.id === "session.search");
  const activityShortcut = shortcuts.find((row) => row.id === "session.activityView");
  const addShortcut = shortcuts.find((row) => row.id === "workspace.add");
  const shortcutState = useWorkspaceShortcuts((state) => state);
  const panelActive = usePanelInfo((info) => info.activePanelId !== null);
  const rawStatuses = useSessionStatus((s) => s);
  const nativeThreadIds = useNativeThreads((ids) => ids);
  const groupRooms = useGroupRooms((rooms) => rooms);
  const groupListStatus = useGroupListStatus((status) => status);
  const finePointer = useFinePointer();
  // Ordering remains live while the rail or search replaces the list body.
  const list = useSessions((state) => state);
  const storedWorkspaces = useWorkspaces((state) => state.items);
  const canStartProjectless = useWorkspaces((state) => state.canStartProjectless === true);
  // The resolved names, not `t`, are the memo dependencies: the bound seat keeps
  // its identity across a language switch.
  const defaultWorkspaceName = t("workspace.defaultName");
  const remoteOtherSessionsLabel = t("group.remoteOtherSessions");
  const workspaces = useMemo(
    () =>
      storedWorkspaces.map((workspace) => ({
        ...workspace,
        title: isRemoteFallbackWorkspace(workspace)
          ? remoteOtherSessionsLabel
          : workspaceDisplayTitle(workspace.title, defaultWorkspaceName),
      })),
    [storedWorkspaces, defaultWorkspaceName, remoteOtherSessionsLabel],
  );
  const workspacePhase = useWorkspaces((state) => state.phase);
  const workspaceStreamState = useWorkspaces((state) => state.state);
  const archivedSessionIds = useWorkspaces((state) => state.archivedSessionIds);
  const pinnedSessionIds = useWorkspaces((state) => state.pinnedSessionIds);
  const pinnedWorkspaceIds = useWorkspaces(
    (state) => state.pinnedWorkspaceIds ?? NO_PINNED_WORKSPACE_IDS,
  );
  const threadSections = useWorkspaces((state) => state.threadSections ?? NO_THREAD_SECTIONS);
  const canManageThreadSections = useWorkspaces(
    (state) => state.state === "idle" && state.threadSectionsV1 === true,
  );
  const canPruneNativeSections = useWorkspaces(
    (state) => state.state === "idle" && state.threadSectionsComplete === true,
  );
  const manageThreadSection = canManageThreadSections ? requestManageThreadSection : undefined;
  // Live occupancy of this surface's directory-flow hole (the same source the
  // flow reads): a composition without a picking affordance can add nothing.
  const directoryFlowAvailable = useDirectoryFlow((occupied) => occupied);
  const groupBy = useStore((s) => s.groupBy);
  const orderBy = useStore((s) => s.orderBy);
  const projectOrderBy = useStore((s): ProjectOrderBy =>
    s.projectOrderBy === "activity" ? "activity" : "default",
  );
  const archivedFilter = useStore((s) => s.archivedFilter ?? "default");
  const groupExpansion = useStore((s) => s.groupExpansion);
  const threadView = useThreadTreeView();
  const sectionExpansion = useStore((s) => s.sectionExpansion);
  const sectionOrder = useStore((s) => s.sectionOrder);
  const sessionOrderByAccount = useStore((s) => s.sessionOrderByAccount);
  const mainSessionId = Object.values(list.byId).find(
    (session) => (session.retainedBy.mainView ?? 0) > 0,
  )?.id;
  const [pendingSelected, setPendingSelected] = useState<
    { readonly id: SessionId; readonly token: number } | undefined
  >(undefined);
  const pendingTokenRef = useRef(0);
  const pendingOpenFrameRef = useRef<number | null>(null);
  const lastDispatchedOpenIdRef = useRef<SessionId | undefined>(undefined);
  const cancelPendingOpen = useCallback(() => {
    if (pendingOpenFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pendingOpenFrameRef.current);
      pendingOpenFrameRef.current = null;
    }
  }, []);
  const pendingSelectedId =
    pendingSelected !== undefined &&
    !(mainSessionId === pendingSelected.id && !panelActive) &&
    !archivedSessionIds.includes(pendingSelected.id)
      ? pendingSelected.id
      : undefined;
  const statuses = useMemo(
    () => statusesWithoutPendingUnread(rawStatuses, pendingSelectedId),
    [rawStatuses, pendingSelectedId],
  );
  const acknowledgeCompletionsRead = markCompletionsRead ?? threadView.markCompletionsRead;
  useEffect(() => {
    if (pendingSelectedId === undefined) return;
    if (rawStatuses.get(pendingSelectedId)?.completionUnread === true) {
      acknowledgeCompletionsRead([pendingSelectedId]);
    }
  }, [acknowledgeCompletionsRead, pendingSelectedId, rawStatuses]);
  const prevMainSessionRef = useRef(mainSessionId);
  const prevPanelActiveRef = useRef(panelActive);
  useEffect(() => {
    const prevMain = prevMainSessionRef.current;
    const prevPanelActive = prevPanelActiveRef.current;
    prevMainSessionRef.current = mainSessionId;
    prevPanelActiveRef.current = panelActive;
    if (pendingSelected === undefined) return;
    if (mainSessionId === pendingSelected.id && !panelActive) {
      if (lastDispatchedOpenIdRef.current === pendingSelected.id) {
        lastDispatchedOpenIdRef.current = undefined;
      }
      setPendingSelected((current) => (current === pendingSelected ? undefined : current));
      return;
    }
    if (archivedSessionIds.includes(pendingSelected.id) || (!prevPanelActive && panelActive)) {
      cancelPendingOpen();
      setPendingSelected((current) => (current === pendingSelected ? undefined : current));
      return;
    }
    if (prevMain !== mainSessionId && mainSessionId !== pendingSelected.id) {
      const isStaleDispatchedSettling =
        pendingOpenFrameRef.current !== null && mainSessionId === lastDispatchedOpenIdRef.current;
      if (!isStaleDispatchedSettling) {
        cancelPendingOpen();
        setPendingSelected((current) => (current === pendingSelected ? undefined : current));
      }
    }
  }, [archivedSessionIds, cancelPendingOpen, mainSessionId, panelActive, pendingSelected]);
  useEffect(() => () => cancelPendingOpen(), [cancelPendingOpen]);
  useEffect(() => {
    if (pendingSelected === undefined) return;
    const timer = window.setTimeout(() => {
      cancelPendingOpen();
      setPendingSelected((current) => (current === pendingSelected ? undefined : current));
    }, 2_000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [cancelPendingOpen, pendingSelected]);
  const guardedStartSession = useCallback(
    (workspaceId?: WorkspaceId, options?: { readonly sectionId?: string }): void => {
      cancelPendingOpen();
      lastDispatchedOpenIdRef.current = undefined;
      setPendingSelected(undefined);
      startSession(workspaceId, options);
    },
    [cancelPendingOpen, startSession],
  );
  // Archived sessions are not openable: the row stays visible under the
  // filter but a click explains instead of navigating. Read live deps through
  // a ref so switching sessions keeps `guardedOpen` identity stable for row memos.
  const guardedOpenDepsRef = useRef({
    acknowledgeCompletionsRead,
    archivedSessionIds,
    mainSessionId,
    notifyArchivedNotOpenable,
    open,
    openGroupMemberThread,
    panelActive,
    threadView,
  });
  guardedOpenDepsRef.current = {
    acknowledgeCompletionsRead,
    archivedSessionIds,
    mainSessionId,
    notifyArchivedNotOpenable,
    open,
    openGroupMemberThread,
    panelActive,
    threadView,
  };
  const guardedOpen = useCallback(
    (sessionId: SessionId, options?: SessionOpenOptions): void => {
      const deps = guardedOpenDepsRef.current;
      if (deps.archivedSessionIds.includes(sessionId)) {
        deps.notifyArchivedNotOpenable();
        return;
      }
      deps.threadView.selectSidebarRow(sessionId);
      deps.acknowledgeCompletionsRead([sessionId]);
      // On phone, close the drawer and open the session in ONE React 19 batch so
      // Frame 0 commits both the new session and the compositor drawer slide-out
      // without paying for two separate commits + an extra rAF frame.
      if (phoneSidebar !== null && options?.split !== true) {
        cancelPendingOpen();
        lastDispatchedOpenIdRef.current = undefined;
        setPendingSelected(undefined);
        phoneSidebar.close();
        deps.open(sessionId, options);
        return;
      }
      if (
        options?.split === true ||
        typeof requestAnimationFrame !== "function" ||
        (sessionId === deps.mainSessionId && !deps.panelActive)
      ) {
        cancelPendingOpen();
        lastDispatchedOpenIdRef.current = undefined;
        setPendingSelected(undefined);
        deps.open(sessionId, options);
        return;
      }
      cancelPendingOpen();
      const token = ++pendingTokenRef.current;
      setPendingSelected({ id: sessionId, token });
      pendingOpenFrameRef.current = requestAnimationFrame(() => {
        pendingOpenFrameRef.current = null;
        lastDispatchedOpenIdRef.current = sessionId;
        guardedOpenDepsRef.current.open(sessionId, options);
      });
    },
    [cancelPendingOpen, phoneSidebar],
  );
  const guardedOpenMemberThread = useCallback(
    (roomId: string, sessionId: SessionId, options?: SessionOpenOptions): void => {
      if (options?.split === true) {
        guardedOpen(sessionId, options);
        return;
      }
      const deps = guardedOpenDepsRef.current;
      if (deps.archivedSessionIds.includes(sessionId)) {
        deps.notifyArchivedNotOpenable();
        return;
      }
      deps.threadView.selectSidebarRow(sessionId);
      deps.acknowledgeCompletionsRead([sessionId]);
      cancelPendingOpen();
      lastDispatchedOpenIdRef.current = undefined;
      setPendingSelected(undefined);
      phoneSidebar?.close();
      if (deps.openGroupMemberThread !== undefined) {
        deps.openGroupMemberThread(roomId, sessionId);
      } else {
        deps.open(sessionId, options);
      }
    },
    [cancelPendingOpen, guardedOpen, phoneSidebar],
  );
  const leaveArchivedOnly = (): void => {
    actions.setArchivedFilter("default");
  };
  const workspaceReady = workspacePhase === "ready" && workspaceStreamState !== "loading";
  const currentBlank =
    mainSessionId !== undefined && list.byId[mainSessionId]?.blank === true
      ? mainSessionId
      : undefined;
  const ungroupedMemberIds = useMemo(() => {
    const accounted = new Set(workspaces.flatMap((workspace) => workspace.sessionIds));
    return [...new Set([...list.ids, ...archivedSessionIds])].filter((id) => !accounted.has(id));
  }, [archivedSessionIds, list.ids, workspaces]);
  const orderState = useMemo(
    () => ({ pinnedSessionIds, archivedSessionIds }),
    [archivedSessionIds, pinnedSessionIds],
  );
  const nativeSections = archivedFilter === "only" ? NO_THREAD_SECTIONS : threadSections;
  const sectionOrderKeys = useMemo(
    () => [
      GROUPS_SECTION_KEY,
      ...threadSections.map((section) => nativeSectionOrderKey(section.id)),
      WORKSPACES_SECTION_KEY,
      RECENTS_SECTION_KEY,
    ],
    [threadSections],
  );
  const rowState = useMemo<SessionRowState>(
    () => ({
      ...orderState,
      archivedFilter,
      sectionedSessionIds: new Set(nativeSections.flatMap((section) => section.threadIds)),
    }),
    [orderState, archivedFilter, nativeSections],
  );
  const flatMemberIds = useMemo(
    () => sessionMemberIds(list, archivedSessionIds),
    [archivedSessionIds, list],
  );
  const threadOrder = useMemo(
    () => threadTreeOrderSource(list, rowState, threadView.forest),
    [list, rowState, threadView.forest],
  );
  const projectedWorkspaces = useMemo(
    () =>
      workspaces.map((workspace) => {
        const { memberIds, linkedRootIds } = workspaceTreeMembers(
          workspace.sessionIds,
          threadOrder,
        );
        const baseOrder =
          orderBy === "updated"
            ? orderByRecency(memberIds, threadOrder.summaries)
            : reconcileManualOrder(
                memberIds,
                sessionOrderByAccount[workspace.workspaceId],
                threadOrder.summaries,
                orderState,
              );
        return {
          workspace: {
            ...workspace,
            sessionIds: pinCurrentBlank(
              baseOrder,
              currentBlank !== undefined && memberIds.includes(currentBlank)
                ? currentBlank
                : undefined,
            ),
          },
          linkedRootIds,
        };
      }),
    [currentBlank, threadOrder, orderBy, orderState, sessionOrderByAccount, workspaces],
  );
  const orderedWorkspaces = useMemo(
    () => projectedWorkspaces.map(({ workspace }) => workspace),
    [projectedWorkspaces],
  );
  const linkedRoots = useMemo(
    () =>
      new Map<string, ReadonlySet<SessionId>>(
        projectedWorkspaces.map(({ workspace, linkedRootIds }) => [
          workspace.workspaceId,
          linkedRootIds,
        ]),
      ),
    [projectedWorkspaces],
  );
  const orderedUngroupedSessionIds = useMemo(
    () =>
      orderByRecency(
        ungroupedMemberIds.filter((id) => threadOrder.rootIds.has(id)),
        threadOrder.summaries,
      ),
    [threadOrder, ungroupedMemberIds],
  );
  const orderedFlatSessionIds = useMemo(() => {
    const memberIds = flatMemberIds.filter((id) => threadOrder.rootIds.has(id));
    const baseOrder =
      orderBy === "updated"
        ? orderByRecency(memberIds, threadOrder.summaries)
        : reconcileManualOrder(
            memberIds,
            sessionOrderByAccount[FLAT_SESSION_ORDER_KEY],
            threadOrder.summaries,
            orderState,
          );
    return pinCurrentBlank(
      baseOrder,
      currentBlank !== undefined && flatMemberIds.includes(currentBlank) ? currentBlank : undefined,
    );
  }, [currentBlank, flatMemberIds, threadOrder, orderBy, orderState, sessionOrderByAccount]);
  const orderSource = useMemo(
    () => pinOrderSource(workspaces, list, rowState, threadOrder),
    [list, rowState, threadOrder, workspaces],
  );
  const activeSessionOrders = useMemo<Readonly<Record<string, readonly SessionId[]>>>(
    () =>
      Object.fromEntries([
        ...orderedWorkspaces.map(
          (workspace) => [workspace.workspaceId, workspace.sessionIds] as const,
        ),
        [UNGROUPED_KEY, orderedUngroupedSessionIds] as const,
        [FLAT_SESSION_ORDER_KEY, orderedFlatSessionIds] as const,
      ]),
    [orderedFlatSessionIds, orderedUngroupedSessionIds, orderedWorkspaces],
  );
  useEffect(() => {
    if (workspacePhase !== "ready") return;
    actions.retainAccountKeys([
      UNGROUPED_KEY,
      FLAT_SESSION_ORDER_KEY,
      ...workspaces.map((workspace) => workspace.workspaceId),
    ]);
  }, [actions.retainAccountKeys, workspacePhase, workspaces]);
  useEffect(() => {
    if (
      list.phase !== "ready" ||
      workspaceReady ||
      orderBy !== "manual" ||
      currentBlank === undefined
    )
      return;
    // A first prompt can end blank pinning before the Workspace baseline arrives.
    // Preserve saved members until that baseline can establish departures.
    const changed: Record<string, readonly string[]> = {};
    for (const [key, ids] of Object.entries(activeSessionOrders)) {
      if (key !== FLAT_SESSION_ORDER_KEY && workspacePhase !== "ready") continue;
      const saved = sessionOrderByAccount[key] ?? [];
      if (ids[0] !== currentBlank || saved[0] === currentBlank) continue;
      changed[key] = [currentBlank, ...saved.filter((id) => id !== currentBlank)];
    }
    if (Object.keys(changed).length > 0) actions.syncSessionOrders(changed, orderSource);
  }, [
    actions.syncSessionOrders,
    activeSessionOrders,
    currentBlank,
    list.phase,
    orderBy,
    sessionOrderByAccount,
    orderSource,
    workspacePhase,
    workspaceReady,
  ]);
  useEffect(() => {
    if (
      list.phase !== "ready" ||
      !workspaceReady ||
      orderBy !== "manual" ||
      currentBlank === undefined
    )
      return;
    const moved = Object.entries(activeSessionOrders).some(
      ([key, ids]) => ids[0] === currentBlank && sessionOrderByAccount[key]?.[0] !== currentBlank,
    );
    if (moved) actions.syncSessionOrders(activeSessionOrders, orderSource);
  }, [
    actions.syncSessionOrders,
    activeSessionOrders,
    currentBlank,
    list.phase,
    orderBy,
    sessionOrderByAccount,
    orderSource,
    workspaceReady,
  ]);
  const saveSessionOrder = (accountKey: string, order: readonly string[]): void => {
    actions.setSessionOrder(accountKey, order, activeSessionOrders, orderSource);
  };
  // The query outlives the tree and the input (both wide-only) so collapsing
  // does not silently drop an in-progress filter.
  const [query, setQuery] = useState("");
  const [searchExpanded, setSearchExpanded] = useState(false);
  const [activityViewOpen, setActivityViewOpen] = useState(false);
  const [revealSessionId, setRevealSessionId] = useState<SessionId | undefined>(undefined);
  const [sessionLimits, setSessionLimits] = useState<Readonly<Record<string, number>>>({});
  const [allWorkspacesShown, setAllWorkspacesShown] = useState(false);
  const [flatLimit, setFlatLimit] = useState(SIDEBAR_PAGE_ROWS);
  const normalizedQuery = sanitizeSearchQuery(query).trim();
  const [remoteSearch, setRemoteSearch] = useState<RemoteSearchState>({
    query: "",
    status: "idle",
    items: [],
    hasMore: false,
  });
  const searchRoot = useRef<HTMLDivElement | null>(null);
  const searchInput = useRef<HTMLInputElement | null>(null);
  const searchTree = useRef<HTMLDivElement>(null);
  // Fallback local picker state (only activated when the unified modal is absent).
  const [fallbackPickerOpen, setFallbackPickerOpen] = useState(false);
  const wsPlusRef = useRef<HTMLButtonElement>(null);
  const fallbackPickerSectionRef = useRef<string | null>(null);
  const [sectionProjectError, setSectionProjectError] = useState(false);
  const hostScopeFilter = useHostScopeFilter((state) => state);
  // Protect newly-added remote host presets until their workspaces arrive in `orderedWorkspaces`.
  const pendingPresetHostKeysRef = useRef<Set<string> | null>(null);
  if (pendingPresetHostKeysRef.current === null) {
    const initialPending = new Set<string>();
    for (const hostKey of Object.keys(hostScopeFilter.perHost)) {
      if (hostKey !== "local" && hostKey !== hostScopeFilter.selectedHost) {
        initialPending.add(hostKey);
      }
    }
    pendingPresetHostKeysRef.current = initialPending;
  }
  const updateHostScopeFilter = useCallback(
    (next: HostScopeFilterState): void => {
      setHostScopeFilter(next);
    },
    [setHostScopeFilter],
  );
  useEffect(() => {
    const onApplySelection = (event: Event): void => {
      const detail = (event as CustomEvent<ApplyHostScopeWorkspaceSelectionDetail | undefined>)
        .detail;
      if (
        !detail ||
        typeof detail.hostId !== "string" ||
        detail.hostId === "" ||
        !Array.isArray(detail.workspaceIds)
      ) {
        return;
      }
      const workspaceIds = detail.workspaceIds.filter((id): id is string => typeof id === "string");
      pendingPresetHostKeysRef.current?.add(detail.hostId);
      setHostScopeFilter((prev) => setHostSelectedWorkspaceIds(prev, detail.hostId, workspaceIds));
    };
    window.addEventListener(APPLY_HOST_SCOPE_WORKSPACE_SELECTION_EVENT, onApplySelection);
    return () => {
      window.removeEventListener(APPLY_HOST_SCOPE_WORKSPACE_SELECTION_EVENT, onApplySelection);
    };
  }, [setHostScopeFilter]);
  useEffect(() => {
    if (workspacePhase !== "ready" || workspaceStreamState !== "idle") return;
    // Wait briefly for multi-workspace follow bursts (`upsert` per remote project)
    // to settle before pruning stale workspaceIds; `reconcileHostScopeFilter`
    // already handles immediate render-time fallback when a host disappears.
    const timer = window.setTimeout(() => {
      const pendingPresetHostKeys = pendingPresetHostKeysRef.current;
      if (pendingPresetHostKeys !== null && pendingPresetHostKeys.size > 0) {
        for (const workspace of orderedWorkspaces) {
          const remoteHostId = workspace.remote?.hostId;
          if (remoteHostId !== undefined && workspace.remote?.state === "connected") {
            pendingPresetHostKeys.delete(remoteHostId);
          }
        }
      }
      const pruned = pruneUnavailableHostScopeFilter(
        hostScopeFilter,
        orderedWorkspaces,
        pendingPresetHostKeys === null || pendingPresetHostKeys.size === 0
          ? undefined
          : { preserveHostKeys: pendingPresetHostKeys },
      );
      if (pruned !== hostScopeFilter) {
        updateHostScopeFilter(pruned);
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    hostScopeFilter,
    orderedWorkspaces,
    updateHostScopeFilter,
    workspacePhase,
    workspaceStreamState,
  ]);
  const resetHostScope = (): void => {
    updateHostScopeFilter(resetHostScopeFilter());
  };
  const hasRemote = useMemo(() => hasRemoteWorkspaces(orderedWorkspaces), [orderedWorkspaces]);
  const hasRemotePeers = useMemo(
    () => hasRemotePeerWorkspaces(orderedWorkspaces),
    [orderedWorkspaces],
  );
  const effectiveHostScopeFilter = useMemo(
    () => reconcileHostScopeFilter(hostScopeFilter, orderedWorkspaces),
    [hostScopeFilter, orderedWorkspaces],
  );
  const hostScopeFiltered = useMemo(
    () => hasRemote && isHostScopeFiltered(effectiveHostScopeFilter, orderedWorkspaces),
    [hasRemote, effectiveHostScopeFilter, orderedWorkspaces],
  );
  const singleRemoteHostScoped = useMemo(
    () =>
      hasRemote &&
      effectiveHostScopeFilter.selectedHost !== "all" &&
      effectiveHostScopeFilter.selectedHost !== "local",
    [hasRemote, effectiveHostScopeFilter.selectedHost],
  );
  const scopedWorkspaces = useMemo(
    () =>
      hostScopeFiltered
        ? filterWorkspacesByHostScope(orderedWorkspaces, effectiveHostScopeFilter)
        : orderedWorkspaces,
    [hostScopeFiltered, orderedWorkspaces, effectiveHostScopeFilter],
  );
  const visibleWorkspaceIdSet = useMemo(
    () => new Set<string>(scopedWorkspaces.map((workspace) => workspace.workspaceId)),
    [scopedWorkspaces],
  );
  const scopedFlatSessionIds = useMemo(() => {
    if (!hostScopeFiltered) return orderedFlatSessionIds;
    return filterSessionsByHostScope(
      orderedFlatSessionIds.map((id) => ({
        id,
        remote: list.byId[id]?.projectionValues?.remoteHost ?? undefined,
      })),
      visibleWorkspaceIdSet,
      orderedWorkspaces,
      effectiveHostScopeFilter,
    ).map((entry) => entry.id);
  }, [
    hostScopeFiltered,
    orderedFlatSessionIds,
    list.byId,
    visibleWorkspaceIdSet,
    orderedWorkspaces,
    effectiveHostScopeFilter,
  ]);
  const scopedCanStartProjectless = useMemo(
    () =>
      canStartProjectless &&
      hostScopeIncludesUngroupedLocal(effectiveHostScopeFilter, orderedWorkspaces),
    [canStartProjectless, effectiveHostScopeFilter, orderedWorkspaces],
  );
  const localPaginationInScope = useMemo(
    () =>
      hostScopeIncludesLocalSessions(effectiveHostScopeFilter, orderedWorkspaces, scopedWorkspaces),
    [effectiveHostScopeFilter, orderedWorkspaces, scopedWorkspaces],
  );
  const scopedGroupRooms = useMemo<readonly SidebarGroupRoomItem[]>(() => {
    if (!hasRemote || !hostScopeFiltered) return groupRooms;
    const selectedHost = effectiveHostScopeFilter.selectedHost;
    return groupRooms.filter((room) => {
      const hostKey = room.remote?.hostId ?? "local";
      if (selectedHost !== "all" && selectedHost !== hostKey) return false;
      if (hostKey === "local") return localPaginationInScope;
      const hostScope = effectiveHostScopeFilter.perHost[hostKey];
      if (hostScope?.mode === "selected") {
        return scopedWorkspaces.some((workspace) => workspace.remote?.hostId === hostKey);
      }
      return true;
    });
  }, [
    hasRemote,
    hostScopeFiltered,
    groupRooms,
    effectiveHostScopeFilter,
    localPaginationInScope,
    scopedWorkspaces,
  ]);
  const scopedRemoteHostIds = useMemo<readonly string[] | undefined>(() => {
    if (!hasRemote || !hostScopeFiltered) return undefined;
    const selectedHost = effectiveHostScopeFilter.selectedHost;
    if (selectedHost !== "all") {
      return selectedHost === "local" ? [] : [selectedHost];
    }
    const visibleRemoteHosts = new Set<string>();
    for (const workspace of orderedWorkspaces) {
      const hostId = workspace.remote?.hostId;
      if (hostId === undefined) continue;
      const hostScope = effectiveHostScopeFilter.perHost[hostId];
      if (hostScope?.mode === "selected") {
        if (scopedWorkspaces.some((item) => item.remote?.hostId === hostId)) {
          visibleRemoteHosts.add(hostId);
        }
      } else {
        visibleRemoteHosts.add(hostId);
      }
    }
    return [...visibleRemoteHosts];
  }, [hasRemote, hostScopeFiltered, effectiveHostScopeFilter, orderedWorkspaces, scopedWorkspaces]);
  const showGroupsSection = singleRemoteHostScoped
    ? scopedGroupRooms.length > 0 || groupListStatus.loading
    : localPaginationInScope || scopedGroupRooms.length > 0 || groupListStatus.loading;
  const scopedSessionIds = useMemo<ReadonlySet<SessionId> | null>(() => {
    if (!hostScopeFiltered) return null;
    return new Set(
      filterSessionsByHostScope(
        list.ids.map((id) => ({
          id,
          remote: list.byId[id]?.projectionValues?.remoteHost ?? undefined,
        })),
        visibleWorkspaceIdSet,
        orderedWorkspaces,
        effectiveHostScopeFilter,
        threadOrder.rootOf,
      )
        // Blank drafts and subagent children never render as sidebar rows
        // (`tree.ts` `sessionVisible`), so they cannot keep a section visible.
        .filter((entry) => {
          const summary = list.byId[entry.id];
          return summary === undefined || (summary.blank !== true && summary.origin !== "subagent");
        })
        .map((entry) => entry.id),
    );
  }, [
    hostScopeFiltered,
    list.ids,
    list.byId,
    visibleWorkspaceIdSet,
    orderedWorkspaces,
    effectiveHostScopeFilter,
    threadOrder.rootOf,
  ]);
  const scopedNativeSections = useMemo(
    () =>
      filterThreadSectionsByHostScope(
        nativeSections,
        effectiveHostScopeFilter,
        orderedWorkspaces,
        scopedSessionIds,
        {
          pinnedSessionIds: new Set(pinnedSessionIds),
          archivedSessionIds: new Set(archivedSessionIds),
          archivedFilter,
          visibleWorkspaceIds: visibleWorkspaceIdSet,
        },
      ),
    [
      nativeSections,
      effectiveHostScopeFilter,
      orderedWorkspaces,
      scopedSessionIds,
      pinnedSessionIds,
      archivedSessionIds,
      archivedFilter,
      visibleWorkspaceIdSet,
    ],
  );
  const archivedSessionSet = useMemo(
    () => new Set<string>(archivedSessionIds),
    [archivedSessionIds],
  );
  const rawScopedWorkspaces = useMemo(
    () =>
      hostScopeFiltered
        ? filterWorkspacesByHostScope(workspaces, effectiveHostScopeFilter)
        : workspaces,
    [hostScopeFiltered, workspaces, effectiveHostScopeFilter],
  );
  const paginationInScope = useMemo(
    () =>
      localPaginationInScope ||
      hostScopeHasMoreSessions(effectiveHostScopeFilter, workspaces, rawScopedWorkspaces, list, {
        archivedSessionIds: archivedSessionSet,
        archivedFilter,
      }),
    [
      localPaginationInScope,
      effectiveHostScopeFilter,
      workspaces,
      rawScopedWorkspaces,
      list,
      archivedSessionSet,
      archivedFilter,
    ],
  );
  const scopedList = useMemo(
    () =>
      scopedSessionIds === null
        ? list
        : {
            ...list,
            ids: list.ids.filter((id) => scopedSessionIds.has(id)),
            ...(paginationInScope ? {} : { hasMore: false, loading: false }),
          },
    [list, paginationInScope, scopedSessionIds],
  );
  useEffect(() => {
    setScopedSessionIds?.(scopedSessionIds);
  }, [setScopedSessionIds, scopedSessionIds]);
  useEffect(
    () => () => {
      setScopedSessionIds?.(null);
    },
    [setScopedSessionIds],
  );
  const hostScopeResetKey = useMemo(
    () => (hostScopeFiltered ? JSON.stringify(effectiveHostScopeFilter) : "all"),
    [hostScopeFiltered, effectiveHostScopeFilter],
  );
  const animationResetKey = `${groupBy}/${orderBy}/${projectOrderBy}/${archivedFilter}/${hostScopeResetKey}`;
  const scrollKey =
    normalizedQuery !== ""
      ? `search/${animationResetKey}/${normalizedQuery}`
      : `${activityViewOpen ? "activity" : groupBy === "flat" ? "flat" : "tree"}/${animationResetKey}`;
  const scrollReady =
    list.phase === "ready" &&
    workspaceReady &&
    (normalizedQuery === "" ||
      (remoteSearch.query === normalizedQuery && remoteSearch.status !== "loading"));
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef<Map<string, number> | undefined>(undefined);
  const scrollState = useRef<{ key: string; node: HTMLDivElement; pending: boolean } | null>(null);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!wide || node === null) {
      scrollState.current = null;
      return;
    }
    let state = scrollState.current;
    if (state?.key !== scrollKey || state.node !== node) {
      if (state?.node === node && revealSessionId === undefined) node.scrollTop = 0;
      state = { key: scrollKey, node, pending: true };
      scrollState.current = state;
    }
    if (!state.pending) return;
    // A pending row reveal owns the scroll position, even if it must wait for its row.
    if (revealSessionId === undefined) {
      const currentTop = node.scrollTop;
      if (currentTop !== 0) {
        // The user can scroll before the corresponding scroll event is dispatched.
        (scrollPositions.current ??= new Map()).set(scrollKey, currentTop);
      } else {
        const top = scrollPositions.current?.get(scrollKey) ?? 0;
        // Once the data is ready, let the browser clamp to the current scroll range.
        if (top !== 0) {
          if (!scrollReady) return;
          node.scrollTop = top;
          scrollPositions.current?.set(scrollKey, node.scrollTop);
        }
      }
    }
    state.pending = false;
  }, [wide, scrollKey, scrollReady, revealSessionId]);

  const scrollTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    return () => {
      window.clearTimeout(scrollTimer.current);
    };
  }, []);

  const onScroll: UIEventHandler<HTMLDivElement> = ({ currentTarget: node }) => {
    node.dataset.scrolling = "true";
    window.clearTimeout(scrollTimer.current);
    scrollTimer.current = window.setTimeout(() => {
      delete node.dataset.scrolling;
    }, 900);
    const state = scrollState.current;
    if (!wide || state?.key !== scrollKey || state.node !== node) return;
    const top = node.scrollTop;
    // A temporary empty projection can clamp the scroll offset without user input.
    if (top === 0 && (state.pending || node.scrollHeight <= node.clientHeight)) return;
    state.pending = false;
    (scrollPositions.current ??= new Map()).set(scrollKey, top);
  };
  const scrollBinding = { scrollRef, onScroll };
  const activityProjection = useMemo(
    () => deriveActivityView(scopedList, rowState, statuses, scopedGroupRooms),
    [scopedList, rowState, statuses, scopedGroupRooms],
  );
  const activityCurrentId = pendingSelectedId ?? (panelActive ? undefined : mainSessionId);
  const markAllActivityRead = useCallback(
    (sessionIds: readonly SessionId[]): void => {
      if (sessionIds.length === 0) return;
      (markCompletionsRead ?? threadView.markCompletionsRead)(sessionIds);
    },
    [markCompletionsRead, threadView.markCompletionsRead],
  );
  const openCreateWorkspaceFor = useCallback(
    (sectionId?: string): void => {
      const selectedHost = effectiveHostScopeFilter.selectedHost;
      const targetHostId =
        sectionId !== undefined
          ? "local"
          : selectedHost.startsWith("remote-peer:")
            ? selectedHost
            : "local";
      const event = new CustomEvent("codexhost:open-add-remote-workspace", {
        cancelable: true,
        detail: {
          hostId: targetHostId,
          ...(sectionId === undefined ? {} : { sectionId }),
        },
      });
      const notHandled = window.dispatchEvent(event);
      if (notHandled) {
        if (directoryFlowAvailable) {
          fallbackPickerSectionRef.current = sectionId ?? null;
          setFallbackPickerOpen(true);
        }
      } else {
        phoneSidebar?.close();
      }
    },
    [directoryFlowAvailable, effectiveHostScopeFilter.selectedHost, phoneSidebar],
  );
  const openCreateWorkspace = useCallback((): void => {
    openCreateWorkspaceFor();
  }, [openCreateWorkspaceFor]);
  const onSectionNewSession = useMemo(
    () =>
      canManageThreadSections
        ? (sectionId: string): void => {
            actions.setSectionExpanded(`native-section:${sectionId}`, true);
            phoneSidebar?.close();
            guardedStartSession(undefined, { sectionId });
          }
        : undefined,
    [actions, canManageThreadSections, guardedStartSession, phoneSidebar],
  );
  const onSectionAddProject = useMemo(
    () =>
      canManageThreadSections && directoryFlowAvailable && moveWorkspaceToSection !== undefined
        ? (sectionId: string): void => {
            actions.setSectionExpanded(`native-section:${sectionId}`, true);
            openCreateWorkspaceFor(sectionId);
          }
        : undefined,
    [
      actions,
      canManageThreadSections,
      directoryFlowAvailable,
      moveWorkspaceToSection,
      openCreateWorkspaceFor,
    ],
  );
  useEffect(() => {
    if (!shortcutState.addRequested) {
      fallbackPickerSectionRef.current = null;
      setFallbackPickerOpen(false);
      return;
    }
    fallbackPickerSectionRef.current = null;
    const selectedHost = effectiveHostScopeFilter.selectedHost;
    const targetHostId = selectedHost.startsWith("remote-peer:") ? selectedHost : "local";
    const event = new CustomEvent("codexhost:open-add-remote-workspace", {
      cancelable: true,
      detail: { hostId: targetHostId },
    });
    const notHandled = window.dispatchEvent(event);
    if (notHandled) {
      setFallbackPickerOpen(true);
    } else {
      phoneSidebar?.close();
      closeAddWorkspace();
    }
  }, [
    closeAddWorkspace,
    effectiveHostScopeFilter.selectedHost,
    phoneSidebar,
    shortcutState.addRequested,
  ]);
  const composingRef = useRef(false);

  const openSearchResult = (sessionId: SessionId, options?: SessionOpenOptions): void => {
    if (archivedSessionIds.includes(sessionId)) {
      notifyArchivedNotOpenable();
      return;
    }
    const rootId = threadView.rootId(sessionId);
    const owningWorkspace = workspaces.find((workspace) => workspace.sessionIds.includes(rootId));
    if (hostScopeFiltered) {
      const nextFilter = ensureWorkspaceVisibleInHostScope(
        effectiveHostScopeFilter,
        owningWorkspace,
        orderedWorkspaces,
      );
      if (nextFilter !== effectiveHostScopeFilter) {
        updateHostScopeFilter(nextFilter);
      }
    }
    // Grouped views also show a section's Workspaces, and their Sessions, inside it.
    const workspaceId = groupBy === "flat" ? undefined : owningWorkspace?.workspaceId;
    const section =
      nativeSections.find(({ threadIds }) => threadIds.includes(rootId)) ??
      (workspaceId === undefined
        ? undefined
        : nativeSections.find(({ workspaceIds }) => workspaceIds?.includes(workspaceId) === true));
    if (section) actions.setSectionExpanded(`native-section:${section.id}`, true);
    setActivityViewOpen(false);
    setRevealSessionId(sessionId);
    setQuery("");
    setSearchExpanded(false);
    cancelPendingOpen();
    lastDispatchedOpenIdRef.current = undefined;
    setPendingSelected(undefined);
    threadView.reveal(sessionId);
    open(sessionId, options);
  };
  const acknowledgeSessionReveal = (sessionId: SessionId): void => {
    const node = scrollRef.current;
    if (sessionId === revealSessionId && node !== null) {
      (scrollPositions.current ??= new Map()).set(scrollKey, node.scrollTop);
    }
    setRevealSessionId((current) => (current === sessionId ? undefined : current));
  };
  useEffect(() => {
    if (normalizedQuery !== "") setRevealSessionId(undefined);
  }, [normalizedQuery]);

  // Rail search = expand + land in the search box: the flag arms before the
  // expand request; once the shell flips wide the input mounts and takes focus.
  const [searchOnExpand, setSearchOnExpand] = useState(false);
  useEffect(() => {
    if (wide && searchOnExpand) {
      const timer = window.setTimeout(() => {
        searchInput.current?.focus({ preventScroll: true });
        setSearchOnExpand(false);
      }, EXPAND_SLIDE_MS);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [wide, searchOnExpand]);
  useEffect(() => {
    if (shortcutState.searchRequest === 0) return;
    closeAddWorkspace();
    setSearchExpanded(true);
    if (!wide) {
      setSearchOnExpand(true);
      expandSidebar();
    } else searchInput.current?.focus({ preventScroll: true });
  }, [shortcutState.searchRequest]);
  const activityShortcutContextRef = useRef({ wide, searchActive: false });
  activityShortcutContextRef.current = { wide, searchActive: searchExpanded || query !== "" };
  useEffect(() => {
    if (shortcutState.activityViewRequest === 0) return;
    closeAddWorkspace();
    const { wide: isWide, searchActive } = activityShortcutContextRef.current;
    if (searchActive) {
      setQuery("");
      setSearchExpanded(false);
      setActivityViewOpen(true);
      if (!isWide) expandSidebar();
      return;
    }
    if (!isWide) {
      expandSidebar();
      setActivityViewOpen(true);
      return;
    }
    setActivityViewOpen((prev) => !prev);
  }, [shortcutState.activityViewRequest]);

  useEffect(() => {
    if (!wide || !searchExpanded || searchOnExpand) return;
    searchInput.current?.focus({ preventScroll: true });
  }, [wide, searchExpanded, searchOnExpand]);

  // Outside-click dismissal stays off while the rail gesture is in flight
  // (searchOnExpand): the rail click flips the shell wide and mounts this
  // listener during its own dispatch, then keeps bubbling to document with
  // the now-unmounted rail button as its target — outside searchRoot, so the
  // listener would dismiss the search that click just opened.
  useEffect(() => {
    if (!wide || !searchExpanded || searchOnExpand) return;
    const onClick = (event: MouseEvent): void => {
      if (!(event.target instanceof Node) || searchRoot.current?.contains(event.target) === true)
        return;
      searchInput.current?.blur();
      if (normalizedQuery !== "") return;
      setSearchExpanded(false);
    };
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("click", onClick);
    };
  }, [normalizedQuery, wide, searchExpanded, searchOnExpand]);

  useEffect(() => {
    if (normalizedQuery === "") {
      setRemoteSearch({ query: "", status: "idle", items: [], hasMore: false });
      return;
    }
    const controller = new AbortController();
    setRemoteSearch({
      query: normalizedQuery,
      status: "loading",
      items: [],
      hasMore: false,
    });
    const timer = window.setTimeout(() => {
      searchSessions(normalizedQuery, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setRemoteSearch({
            query: normalizedQuery,
            status: "ready",
            items: result.items,
            hasMore: result.hasMore,
          });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setRemoteSearch({
            query: normalizedQuery,
            status: "error",
            items: [],
            hasMore: false,
          });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [normalizedQuery, searchSessions]);

  // Rename dialog (browser-owned so it outlives row unmounts during collapse).
  // The stored title decides whether confirming is a real rename; the draft is
  // seeded with the label on screen. They differ for a Workspace still
  // carrying its automatic title, so confirming the prefill pins that name.
  const [renameTarget, setRenameTarget] = useState<{
    workspaceId: WorkspaceId;
    storedTitle: string;
  } | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [defaultHarnessTarget, setDefaultHarnessTarget] = useState<{
    workspaceId: WorkspaceId;
    title: string;
  } | null>(null);
  const defaultHarnessReturnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (defaultHarnessTarget !== null) return;
    const returnFocusTo = defaultHarnessReturnFocusRef.current;
    defaultHarnessReturnFocusRef.current = null;
    if (returnFocusTo?.isConnected) returnFocusTo.focus();
  }, [defaultHarnessTarget]);
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const renameTrimmed = renameDraft.trim();
  // Self is excluded by identity, not by title: the draft is seeded with the
  // localized label, which for an automatically titled Workspace equals its
  // own displayed title without being a conflict with itself.
  const renameDuplicate =
    renameTarget !== null &&
    renameTrimmed !== "" &&
    workspaces.some((w) => w.workspaceId !== renameTarget.workspaceId && w.title === renameTrimmed);
  const renameBlocked =
    renaming ||
    renameTrimmed === "" ||
    renameTarget === null ||
    renameTrimmed === renameTarget.storedTitle ||
    renameDuplicate;
  const closeRename = () => {
    if (renaming) return;
    setRenameTarget(null);
    setRenameError(null);
  };
  const confirmRename = () => {
    if (renameBlocked) return;
    setRenaming(true);
    setRenameError(null);
    renameWorkspace(renameTarget.workspaceId, renameTrimmed)
      .then(() => {
        setRenaming(false);
        setRenameTarget(null);
      })
      .catch((reason: unknown) => {
        setRenaming(false);
        setRenameError(reason instanceof Error ? reason.message : String(reason));
      });
  };

  // The search results' restore button; the row actions own the rest of the
  // Session verbs as slot entries.
  const onSessionUnarchive = (sessionId: SessionNode["id"]) => {
    unarchiveSession(sessionId).catch((reason: unknown) => {
      console.warn("session unarchive rejected:", reason);
    });
  };

  // Delete dialog is separate from the row so a successful removal can
  // unmount that row without tearing down the in-flight confirmation state.
  const [deleteTarget, setDeleteTarget] = useState<{
    workspaceId: WorkspaceId;
    title: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteCommittedId, setDeleteCommittedId] = useState<WorkspaceId | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  useEffect(() => {
    if (
      deleteCommittedId === null ||
      workspaces.some((workspace) => workspace.workspaceId === deleteCommittedId)
    )
      return;
    setDeleting(false);
    setDeleteCommittedId(null);
    setDeleteTarget(null);
  }, [deleteCommittedId, workspaces]);
  const closeDelete = () => {
    if (deleting) return;
    setDeleteTarget(null);
    setDeleteError(null);
  };
  const confirmDelete = () => {
    /* v8 ignore next -- the Modal is absent without a target and its button is disabled while deleting. */
    if (deleting || deleteTarget === null) return;
    setDeleting(true);
    setDeleteCommittedId(null);
    setDeleteError(null);
    deleteWorkspace(deleteTarget.workspaceId)
      .then(() => {
        // Keep the confirmation pending until this component has rendered the
        // committed list projection without the deleted id. Closing earlier
        // exposes one stale React frame to the next Create Workspace gesture.
        setDeleteCommittedId(deleteTarget.workspaceId);
      })
      .catch((reason: unknown) => {
        setDeleting(false);
        setDeleteError(reason instanceof Error ? reason.message : String(reason));
      });
  };

  return (
    <div className={clsx(css.root, !wide && css.rail)}>
      <div className={css.sectionHeader}>
        {wide && (
          <span
            className={clsx(css.sectionLabel, css.wide, searchExpanded && css.sectionLabelHidden)}
          >
            {t("section.sessions")}
          </span>
        )}
        {wide && (
          <div className={clsx(css.activitySlot, searchExpanded && css.activitySlotHidden)}>
            <Tooltip
              label={t("activityView.label")}
              shortcutKeys={activityShortcut?.keys}
              side="bottom"
              delayMs={500}
            >
              <button
                type="button"
                className={clsx(
                  css.iconButton,
                  css.wide,
                  css.activityButton,
                  activityViewOpen && css.activityButtonActive,
                )}
                aria-label={t("activityView.label")}
                aria-pressed={activityViewOpen}
                aria-keyshortcuts={activityShortcut?.aria}
                onClick={() => {
                  closeAddWorkspace();
                  setActivityViewOpen((v) => !v);
                }}
              >
                <span className={css.activityIconWrap}>
                  <ActivityFilterIcon size={14} />
                  {!activityViewOpen && activityProjection.hasAttention && (
                    <span
                      className={css.activityDot}
                      data-attention={activityProjection.pendingCount > 0 ? "pending" : "unread"}
                      aria-hidden="true"
                    />
                  )}
                </span>
              </button>
            </Tooltip>
          </div>
        )}
        {wide && (
          <div className={clsx(css.searchSlot, searchExpanded && css.searchSlotExpanded)}>
            <div
              ref={searchRoot}
              className={clsx(css.search, searchExpanded && css.searchExpanded)}
              onClick={(e) => {
                if (
                  searchExpanded ||
                  (e.target instanceof Node && searchInput.current?.contains(e.target))
                ) {
                  return;
                }
                closeAddWorkspace();
                if (hasGlobalSearch) {
                  if (phoneSidebar?.open) phoneSidebar.close();
                  requestSearch();
                  return;
                }
                setSearchExpanded(true);
                searchInput.current?.focus();
              }}
            >
              <Tooltip
                label={t("search")}
                shortcutKeys={searchShortcut?.keys}
                side="bottom"
                delayMs={500}
                disabled={searchExpanded}
              >
                <button
                  type="button"
                  className={css.searchButton}
                  aria-label={t("search.sessions.aria")}
                  aria-keyshortcuts={searchShortcut?.aria}
                  aria-expanded={searchExpanded}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeAddWorkspace();
                    if (hasGlobalSearch && phoneSidebar?.open) phoneSidebar.close();
                    requestSearch();
                  }}
                >
                  <Search size={14} strokeWidth={1.7} aria-hidden="true" />
                </button>
              </Tooltip>
              <input
                ref={searchInput}
                className={css.searchInput}
                type="text"
                placeholder={t("search.placeholder")}
                maxLength={SEARCH_QUERY_MAX_CODE_UNITS}
                value={query}
                tabIndex={searchExpanded ? 0 : -1}
                onChange={(e) => {
                  setQuery(sanitizeSearchQuery(e.target.value));
                }}
                onKeyDown={(e) => {
                  // IME candidate navigation belongs to the input.
                  // oxlint-disable-next-line typescript/no-deprecated
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (
                    e.key === "ArrowDown" &&
                    !e.altKey &&
                    !e.ctrlKey &&
                    !e.metaKey &&
                    !e.shiftKey
                  ) {
                    const first = searchTree.current?.querySelector<HTMLElement>("[data-row-key]");
                    if (first) {
                      e.preventDefault();
                      first.focus({ preventScroll: true });
                      first.scrollIntoView({ block: "nearest" });
                    }
                    return;
                  }
                  if (e.key !== "Escape") return;
                  if (e.currentTarget.closest("[data-phone-drawer]")) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                  setQuery("");
                  setSearchExpanded(false);
                }}
              />
              {searchExpanded && (
                <button
                  type="button"
                  className={css.clearButton}
                  aria-label={t("search.clear")}
                  onClick={(e) => {
                    e.stopPropagation();
                    setQuery("");
                    setSearchExpanded(false);
                  }}
                >
                  <IconCloseFillRegular />
                </button>
              )}
            </div>
          </div>
        )}
        <div className={clsx(css.headerActions, wide && searchExpanded && css.headerActionsHidden)}>
          {wide && manageThreadSection && (
            <Tooltip label={t("section.create.title")} side="bottom" delayMs={500}>
              <button
                type="button"
                className={clsx(css.iconButton, css.wide)}
                aria-label={t("section.create.title")}
                onClick={() => manageThreadSection({ mode: "create" })}
              >
                <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          {wide && (
            <ViewOptionsMenu
              groupBy={groupBy}
              orderBy={orderBy}
              projectOrderBy={projectOrderBy}
              archivedFilter={archivedFilter}
              onGroupPick={actions.setGroupBy}
              onProjectOrderPick={actions.setProjectOrderBy}
              onOrderPick={(mode) => {
                actions.setOrderBy(mode, activeSessionOrders, orderSource);
              }}
              onArchivedFilterPick={(filter) => {
                if (filter === "only") setActivityViewOpen(false);
                actions.setArchivedFilter(filter);
              }}
              t={t}
            />
          )}
          {!wide && (directoryFlowAvailable || hasRemotePeers) && (
            <Tooltip
              label={t("workspace.add")}
              shortcutKeys={addShortcut?.keys}
              side="bottom"
              delayMs={500}
            >
              <button
                ref={wsPlusRef}
                type="button"
                className={css.iconButton}
                aria-label={t("workspace.add")}
                aria-keyshortcuts={addShortcut?.aria}
                onClick={openCreateWorkspace}
              >
                <FolderPlus size={17} strokeWidth={1.7} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
        </div>
        {/* Fallback add flow + error dialog when the unified overlay modal is not mounted. */}
        <WorkspacePickFlow
          t={t}
          open={fallbackPickerOpen}
          anchorRef={wsPlusRef}
          useWorkspaces={useWorkspaces}
          createWorkspace={createWorkspace}
          useDirectoryFlow={useDirectoryFlow}
          renderDirectoryFlow={(owner) => renderSlot("sidebar.workspaces.directoryFlow", owner)}
          addOnly
          onBusyChange={setDirectoryBusy}
          side="right"
          onPick={(workspaceId) => {
            const sectionId = fallbackPickerSectionRef.current;
            fallbackPickerSectionRef.current = null;
            setFallbackPickerOpen(false);
            closeAddWorkspace();
            // `create` answers after the Host lists the project, so it can move at once.
            if (sectionId !== null && moveWorkspaceToSection) {
              setSectionProjectError(false);
              moveWorkspaceToSection(workspaceId, sectionId).catch(() =>
                setSectionProjectError(true),
              );
            }
            guardedStartSession(workspaceId);
          }}
          onClose={() => {
            fallbackPickerSectionRef.current = null;
            setFallbackPickerOpen(false);
            closeAddWorkspace();
          }}
        />
      </div>

      {/* The collapsed rail keeps search as its own 36px control. */}
      {!wide && (
        <div className={css.search}>
          <Tooltip label={t("search")} shortcutKeys={searchShortcut?.keys}>
            <button
              type="button"
              className={css.searchButton}
              aria-label={t("search.sessions.aria")}
              aria-keyshortcuts={searchShortcut?.aria}
              onClick={() => {
                closeAddWorkspace();
                if (hasGlobalSearch && phoneSidebar?.open) phoneSidebar.close();
                requestSearch();
              }}
            >
              <Search size={17} strokeWidth={1.7} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      )}

      {wide && hasRemote && normalizedQuery === "" && (
        <HostScopeTabBar
          workspaces={orderedWorkspaces}
          state={effectiveHostScopeFilter}
          onChange={updateHostScopeFilter}
          t={t}
        />
      )}

      {/* Always-mounted seat keeps the region's flex slot while the list
          itself is wide-only. */}
      <div className={css.listArea}>
        {wide && list.phase === "pending" && (
          <div className={css.empty} role="status">
            {t("sessions.loading")}
          </div>
        )}
        {wide &&
          (normalizedQuery !== "" ? (
            <SearchResults
              {...scrollBinding}
              usePanelInfo={usePanelInfo}
              useSessions={useSessions}
              useSessionStatus={useSessionStatus}
              open={openSearchResult}
              onUnarchive={onSessionUnarchive}
              workspaces={workspaces}
              archivedSessionIds={archivedSessionIds}
              archivedFilter={archivedFilter}
              query={normalizedQuery}
              remote={remoteSearch}
              resultLimit={searchResultLimit}
              treeRef={searchTree}
              t={t}
            />
          ) : activityViewOpen ? (
            <ActivityViewList
              {...scrollBinding}
              projection={activityProjection}
              currentId={activityCurrentId}
              ready={list.phase === "ready" && workspaceReady}
              animationResetKey={`activity/${hostScopeResetKey}`}
              singleRemoteHostScoped={singleRemoteHostScoped}
              onOpen={guardedOpen}
              onOpenMemberThread={guardedOpenMemberThread}
              onSessionRenameRequest={requestSessionRename}
              onMarkAllRead={markAllActivityRead}
              onMarkGroupRoomsRead={markGroupRoomsRead}
              sectionExpansion={sectionExpansion}
              onToggleGroup={(groupKey, expanded) => {
                actions.setSectionExpanded(groupKey, expanded);
              }}
              useMovingSectionSessions={useMovingSectionSessions}
              onExit={() => {
                setActivityViewOpen(false);
              }}
              renderSlot={renderSlot}
              t={t}
            />
          ) : groupBy === "flat" ? (
            <FlatList
              {...scrollBinding}
              limit={flatLimit}
              setLimit={setFlatLimit}
              loadMoreSessions={loadMoreSessions}
              usePanelInfo={usePanelInfo}
              list={scopedList}
              groupRooms={scopedGroupRooms}
              showGroupsSection={showGroupsSection}
              scopedRemoteHostIds={scopedRemoteHostIds}
              sessionIds={scopedFlatSessionIds}
              rowState={rowState}
              nativeSections={scopedNativeSections}
              nativeThreadIds={nativeThreadIds}
              useMovingSectionSessions={useMovingSectionSessions}
              moveSessionToSection={moveSessionToSection}
              reorderPinnedSession={reorderPinnedSession}
              finePointer={finePointer && canManageThreadSections}
              sectionOrderMouseEnabled={finePointer}
              canPruneNativeSections={canPruneNativeSections}
              manageThreadSection={manageThreadSection}
              onSectionNewSession={onSectionNewSession}
              onSectionAddProject={onSectionAddProject}
              onLeaveArchivedOnly={leaveArchivedOnly}
              workspaceReady={workspaceReady}
              animationResetKey={animationResetKey}
              useSessionStatus={useSessionStatus}
              open={guardedOpen}
              onOpenMemberThread={guardedOpenMemberThread}
              pendingSelectedId={pendingSelectedId}
              onSessionRenameRequest={requestSessionRename}
              renderSlot={renderSlot}
              setSessionOrder={saveSessionOrder}
              sectionExpansion={sectionExpansion}
              sectionOrder={sectionOrder}
              setSectionOrder={actions.setSectionOrder}
              sectionOrderKeys={sectionOrderKeys}
              setSectionExpanded={actions.setSectionExpanded}
              revealSessionId={revealSessionId}
              onSessionRevealed={acknowledgeSessionReveal}
              hostScopeFiltered={hostScopeFiltered}
              singleRemoteHostScoped={singleRemoteHostScoped}
              onResetHostScope={resetHostScope}
              t={t}
            />
          ) : (
            <SessionTree
              {...scrollBinding}
              sessionLimits={sessionLimits}
              setSessionLimits={setSessionLimits}
              allWorkspacesShown={allWorkspacesShown}
              setAllWorkspacesShown={setAllWorkspacesShown}
              loadMoreSessions={loadMoreSessions}
              usePanelInfo={usePanelInfo}
              list={scopedList}
              groupRooms={scopedGroupRooms}
              showGroupsSection={showGroupsSection}
              scopedRemoteHostIds={scopedRemoteHostIds}
              shortcuts={shortcuts}
              useSessionStatus={useSessionStatus}
              onSessionRenameRequest={requestSessionRename}
              renderSlot={renderSlot}
              workspaces={scopedWorkspaces}
              allWorkspaces={orderedWorkspaces}
              linkedRoots={linkedRoots}
              ungroupedSessionIds={orderedUngroupedSessionIds}
              canStartProjectless={scopedCanStartProjectless}
              workspaceReady={workspaceReady}
              nestWorkspaces={groupBy === "workspace-tree"}
              projectOrderBy={projectOrderBy}
              animationResetKey={animationResetKey}
              groupExpansion={groupExpansion}
              setGroupExpanded={actions.setGroupExpanded}
              sectionExpansion={sectionExpansion}
              sectionOrder={sectionOrder}
              setSectionOrder={actions.setSectionOrder}
              sectionOrderKeys={sectionOrderKeys}
              setSectionExpanded={actions.setSectionExpanded}
              setSessionOrder={saveSessionOrder}
              pinnedWorkspaceIds={pinnedWorkspaceIds}
              setWorkspacePinned={setWorkspacePinned}
              rowState={rowState}
              nativeSections={scopedNativeSections}
              nativeThreadIds={nativeThreadIds}
              useMovingSectionSessions={useMovingSectionSessions}
              moveSessionToSection={moveSessionToSection}
              reorderPinnedSession={reorderPinnedSession}
              finePointer={finePointer && canManageThreadSections}
              sectionOrderMouseEnabled={finePointer}
              canPruneNativeSections={canPruneNativeSections}
              manageThreadSection={manageThreadSection}
              onSectionNewSession={onSectionNewSession}
              onSectionAddProject={onSectionAddProject}
              onLeaveArchivedOnly={leaveArchivedOnly}
              startSession={guardedStartSession}
              copyWorkingDirectory={copyWorkingDirectory}
              open={guardedOpen}
              onOpenMemberThread={guardedOpenMemberThread}
              pendingSelectedId={pendingSelectedId}
              insertWorkspaceBefore={insertWorkspaceBefore}
              moveWorkspaceToSection={moveWorkspaceToSection}
              moveSessionToProject={moveSessionToProject}
              projectWorkspaces={storedWorkspaces}
              revealSessionId={revealSessionId}
              onSessionRevealed={acknowledgeSessionReveal}
              hostScopeFiltered={hostScopeFiltered}
              singleRemoteHostScoped={singleRemoteHostScoped}
              onResetHostScope={resetHostScope}
              onAddWorkspace={
                directoryFlowAvailable || hasRemotePeers ? openCreateWorkspace : undefined
              }
              addWorkspaceButtonRef={wsPlusRef}
              home={home}
              t={t}
              onRenameRequest={(workspaceId, displayTitle) => {
                setRenameTarget({
                  workspaceId,
                  storedTitle:
                    storedWorkspaces.find((w) => w.workspaceId === workspaceId)?.title ??
                    displayTitle,
                });
                setRenameDraft(displayTitle);
                setRenameError(null);
              }}
              onDeleteRequest={(workspaceId, title) => {
                setDeleteTarget({ workspaceId, title });
                setDeleteError(null);
              }}
              onDefaultHarnessRequest={(workspaceId, title, returnFocusTo) => {
                defaultHarnessReturnFocusRef.current = returnFocusTo;
                setDefaultHarnessTarget({ workspaceId, title });
              }}
            />
          ))}
      </div>

      {wide && (
        <SessionListError
          list={list}
          refreshSessions={refreshSessions}
          loadMoreSessions={loadMoreSessions}
          t={t}
        />
      )}

      {defaultHarnessTarget && (
        <ProjectDefaultHarnessDialog
          key={defaultHarnessTarget.workspaceId}
          {...defaultHarnessTarget}
          t={t}
          onClose={() => setDefaultHarnessTarget(null)}
        />
      )}

      <Modal
        open={renameTarget !== null}
        onClose={closeRename}
        closeLabel={t("close")}
        title={t("rename.workspace.title")}
        footer={
          <>
            <Button variant="outline" disabled={renaming} onClick={closeRename}>
              {t("cancel")}
            </Button>
            <Button variant="primary" disabled={renameBlocked} onClick={confirmRename}>
              {t("rename")}
            </Button>
          </>
        }
      >
        <input
          className={css.renameInput}
          value={renameDraft}
          aria-label={t("field.workspaceName")}
          data-modal-autofocus
          disabled={renaming}
          onFocus={(e) => {
            e.target.select();
          }}
          onChange={(e) => {
            setRenameDraft(e.target.value);
            setRenameError(null);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !composingRef.current) {
              e.preventDefault();
              confirmRename();
            }
          }}
        />
        {renameDuplicate && (
          <div className={css.renameError} role="alert">
            {t("conflict.named", { name: renameTrimmed })}
          </div>
        )}
        {renameError !== null && (
          <div className={css.renameError} role="alert">
            {renameError}
          </div>
        )}
      </Modal>

      <Modal
        open={deleteTarget !== null}
        onClose={closeDelete}
        closeLabel={t("close")}
        title={t("delete.workspace")}
        {...(deleteTarget === null
          ? {}
          : {
              description: t(
                workspaces.find((workspace) => workspace.workspaceId === deleteTarget.workspaceId)
                  ?.projectId
                  ? "delete.nativeProject"
                  : "delete.desc",
                { name: deleteTarget.title },
              ),
            })}
        footer={
          <>
            <Button variant="outline" disabled={deleting} onClick={closeDelete}>
              {t("cancel")}
            </Button>
            <Button
              variant="outline"
              className={css.deleteAction}
              disabled={deleting}
              onClick={confirmDelete}
            >
              {t("delete.workspace")}
            </Button>
          </>
        }
      >
        {deleting && (
          <div className={css.deleteStatus} role="status">
            {t("delete.pending")}
          </div>
        )}
        {deleteError !== null && (
          <div className={css.renameError} role="alert">
            {deleteError}
          </div>
        )}
      </Modal>
      {sectionProjectError && (
        <Toast text={t("section.projectMoveFailed")} onDone={() => setSectionProjectError(false)} />
      )}
      {shortcutState.forkError !== null && (
        <Toast
          key={shortcutState.forkError.seq}
          text={t(
            shortcutState.forkError.reason === "unavailable"
              ? "shortcut.noCompletedTurn"
              : "shortcut.forkFailed",
          )}
          onDone={dismissForkError}
        />
      )}
    </div>
  );
}
