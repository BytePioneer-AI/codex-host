/**
 * Workspace browser tree row components (figma Cell set 14:3080): pure presentational —
 * all data and callbacks arrive via props. Folder color/shape follows expansion;
 * hover swaps for time and action buttons are CSS-only. Titles stay still; dwelling
 * on a row reveals its full title in the existing hover card. Workspace rows share one
 * action menu between right-click and the ellipsis button. A Session row's "..." menu and
 * its hover buttons are the `sidebar.workspaces.session.menu.item` and
 * `sidebar.workspaces.session.row.action` lists, rendered through the
 * browser's `renderSlot` with the menu's open state as the occurrence's hook
 * context; this package's own actions are entries like any plugin's. The
 * session and workspace hover cards are suppressed while a menu is open.
 */
import { type CSSProperties, memo, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { LinkSquareIcon } from "@solar-icons/react/linear";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { PropsRenderSlots } from "@deepseek-ai/dsh-client-ui-slots";
import {
  HoverCard,
  IconArchiveOutlineRegular,
  IconCopyOutlineRegular,
  IconEllipsisOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenOutlineRegular,
  IconFolderOpenRegular,
  IconNewChatOutlineRegular,
  IconSettingsOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconQueueOutlineRegular,
  IconTrashOutlineRegular,
  IconUnarchiveOutlineRegular,
  Menu,
  type MenuEntry,
  relativeTime,
  StateDot,
  Tooltip,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ShortcutCatalogEntry } from "@deepseek-ai/dsh-client-shortcuts/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { abbreviateHomePath, workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import type {
  MenuOpenState,
  SessionOpenOptions,
  WorkspaceBrowserProps,
} from "../contract/slots.ts";
import type { GroupNode, SearchResultNode, SessionNode } from "../tree.ts";
import { effectiveThreadDescendantCount } from "../thread-tree.ts";
import {
  THREAD_REFERENCE_MIME,
  beginThreadReferenceDrag,
  clearThreadReferenceDrag,
  threadReferenceInsert,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import { SessionRowContent } from "./SessionRowContent.tsx";
import { SessionMenuContent } from "./SessionMenuContent.tsx";
import { InvertedClickGuard } from "./inverted-click.ts";
import { useRelativeTimeText } from "./relative-time-clock.ts";
import { sessionStatuses, SessionStatusDots } from "./session-status.tsx";
import css from "./Rows.module.css";
import { HostBadge } from "./HostBadge.tsx";
import { isRemoteFallbackWorkspace } from "./host-scope-filter.ts";
import { useThreadTreeView } from "./ThreadTreeView.tsx";
import { ThreadTreeSummary, useThreadChildGroup } from "./ThreadTreeControls.tsx";
import { ThreadTreeRing } from "./ThreadTreeRing.tsx";
import {
  threadActivityPriority,
  threadActivitySegments,
  threadTreeSummary,
} from "./thread-tree-presentation.ts";
import { isSectionRowMoving } from "./section-dnd.ts";
import { rowDropZone } from "./thread-nest-drop.ts";
import { useThreadNestDrag, useThreadNestDropUnder } from "./ThreadNestDragContext.tsx";
import { useTouchWorkspaceDrag } from "./use-touch-workspace-drag.ts";
import { parseOpenRootMenuIndex, resolveOpenLocalFolderLabelKey } from "./workspace-open-folder.ts";

/**
 * Whether a pointer event landed on an interactive in-row control (collapse
 * tree button, `...` menu trigger, quick actions) or on portal-rendered
 * content such as the context menu. Those controls own their clicks, and
 * their onClick stopPropagation keeps the row's onClick from cancelling the
 * inverted-click fallback — so a stray pointerup there must not schedule one.
 * Portal content is not a DOM descendant of the row, so the containment
 * check excludes it too.
 */
const rowInteractiveTarget = (target: EventTarget, row: Element | null): boolean => {
  const el = target instanceof Element ? target : null;
  if (el === null) return true;
  if (row === null || !row.contains(el)) return true;
  return (
    el.closest("button, a, input, textarea, select, [role='menuitem'], [data-row-actions]") !== null
  );
};

const HOVER_PREWARM_DELAY_MS = 100;
const EMPTY_MOVING_SECTION_SESSIONS: ReadonlySet<SessionId> = new Set();
const EMPTY_TREE_ACTIVITY = { running: 0, pendingInteraction: 0, completed: 0 } as const;

function useNoMovingSectionSessions<T>(selector: (snapshot: ReadonlySet<SessionId>) => T): T {
  return selector(EMPTY_MOVING_SECTION_SESSIONS);
}

/** The standard locale seat, prop-passed from the browser root. */
type RowTranslate = WorkspaceBrowserProps["t"];

/**
 * Child-seat renderer threaded from the browser root: the row's action lists,
 * its leading decoration, and its hover-card section. The leading seat is
 * still idle-only; transient status belongs to the trailing time cell, never
 * the Harness identity. The hover seat renders only while the card is open.
 */
type RowRenderSlots = PropsRenderSlots<
  | "sidebar.workspaces.session.menu.item"
  | "sidebar.workspaces.session.row.action"
  | "sidebar.session.row.identity"
  | "sidebar.session.row.titlePrefix"
  | "sidebar.session.row.leading"
  | "sidebar.session.row.hover"
>["renderSlot"];

/** Row display title: group-member fallbacks use member name when blank/unloaded; blank rows show New Session. */
function displayTitle(node: SessionNode, t: RowTranslate): string {
  if (node.groupMemberFallback !== undefined) {
    return node.title || node.groupMemberFallback.displayName || t("session.untitled");
  }
  return node.blank ? t("session.new") : node.title || t("session.untitled");
}

/** Localized compact relative time ("刚刚"/"5分钟" in zh, "now"/"5min" in en). */
function timeLabel(updatedAt: number, now: number, t: RowTranslate): string {
  const { unit, n } = relativeTime(updatedAt, now);
  return unit === "now" ? t("time.now") : t(`time.${unit}`, { n });
}

/** Hover-card variant: distances wrap in the ago template; the now bucket stays bare (no "now ago"). */
function hoverTimeLabel(updatedAt: number, now: number, t: RowTranslate): string {
  const { unit, n } = relativeTime(updatedAt, now);
  return unit === "now" ? t("time.now") : t("time.ago", { t: t(`time.${unit}`, { n }) });
}

/**
 * Absolute time through the dictionary's date template (the message
 * clock pattern): `toLocaleString` would follow the browser language, not the
 * app locale, and produce mixed-language text after a switch.
 */
function detailTime(at: number, t: RowTranslate, now?: number): string {
  const d = new Date(at);
  const pad2 = (v: number): string => String(v).padStart(2, "0");
  const hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  const time = now === undefined ? hm : hm + ":" + pad2(d.getSeconds());
  if (now !== undefined && d.toDateString() === new Date(now).toDateString()) {
    return t("hover.today", { time, relative: hoverTimeLabel(at, now, t) });
  }
  const date = t("date.ymd", { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() });
  return date + " " + time;
}

/** Leaf component so 30s relative-time ticks only update rows whose displayed label actually changes. */
function RelativeTimeLabel({
  updatedAt,
  now,
  variant,
  t,
}: {
  updatedAt: number;
  now?: number | undefined;
  variant:
    "compact" | "hover" | "hover.lastStarted" | "hover.lastCompleted" | "hover.childActivity";
  t: RowTranslate;
}) {
  const label = useRelativeTimeText((currentNow) => {
    if (variant === "compact") return timeLabel(updatedAt, currentNow, t);
    if (variant === "hover") return hoverTimeLabel(updatedAt, currentNow, t);
    return t(variant, { time: detailTime(updatedAt, t, currentNow) });
  }, now);
  return variant === "compact" || variant === "hover" ? <>{label}</> : <div>{label}</div>;
}

/** Hover-card body: workspace title, optional directory path(s), optional creation time. */
function WorkspaceHoverContent({
  label,
  cwd,
  rootPaths,
  createdAt,
  t,
}: {
  label: string;
  cwd: string | undefined;
  rootPaths?: readonly string[] | undefined;
  createdAt: number | undefined;
  t: RowTranslate;
}) {
  const paths = rootPaths && rootPaths.length > 1 ? rootPaths : cwd ? [cwd] : [];
  return (
    <div className={css.hoverContent}>
      <div className={css.hoverTitle}>{label}</div>
      {paths.length > 0 && (
        <div className={css.hoverPathList}>
          {paths.map((itemPath, index) => (
            <div key={itemPath} className={css.hoverPath}>
              {paths.length > 1 && index === 0
                ? `${itemPath} (${t("workspaceSettings.primary")})`
                : itemPath}
            </div>
          ))}
        </div>
      )}
      {createdAt !== undefined && (
        <div className={css.hoverTime}>
          {t("hover.created", { time: detailTime(createdAt, t) })}
        </div>
      )}
    </div>
  );
}

/**
 * Row drag wiring supplied by the tree owner. `drop` reports the half of the
 * row where the pointer released so the owner can resolve an insert anchor.
 */
export interface RowDragProps {
  touchDragging?: boolean;
  /** Whether this row may initiate a drag (defaults to true when drag wiring is supplied). */
  canDrag?: boolean;
  /** Start dragging this row. */
  start: () => void;
  /** A compatible row drag is in flight. */
  active: boolean;
  /** Current marker on this row: insert line above, below, or none. */
  marker: "before" | "after" | null;
  /** Report the hovered half while a compatible drag passes over this row. */
  hover: (half: "before" | "after") => void;
  /** Clear any active reorder marker when pointer moves into the middle nest zone. */
  clearHover?: () => void;
  drop: (half: "before" | "after", dropEffect?: string | null) => void;
  end: (copied?: boolean) => void;
}

/** Drag lifecycle owned by a workspace row; its enclosing group owns hit testing. */
interface WorkspaceRowDragProps {
  start: () => void;
  end: () => void;
  touch?: {
    start: () => void;
    move: (clientX: number, clientY: number) => void;
    finish: (clientX: number, clientY: number) => void;
    cancel: () => void;
  };
}

/** Mini globe overlay pinned to the bottom-right corner of remote folder/session icons. */
function RemoteFolderGlobe({
  color,
  state,
  className,
}: {
  color: string;
  state: string;
  className?: string | undefined;
}) {
  return (
    <span
      className={clsx(css.remoteFolderGlobe, className)}
      data-color={color}
      data-state={state}
      aria-hidden="true"
    >
      <svg viewBox="0 0 12 12" width="10" height="10" fill="none">
        <circle cx="6" cy="6" r="4.6" stroke="currentColor" strokeWidth="1.2" />
        <ellipse cx="6" cy="6" rx="2.1" ry="4.6" stroke="currentColor" strokeWidth="1.05" />
        <path d="M1.6 6h8.8" stroke="currentColor" strokeWidth="1.05" />
      </svg>
    </span>
  );
}

/**
 * Project (workspace) header row: folder + title;
 * expanded folders stay blue and open even while hovered or keyboard-focused.
 * Dwelling on a real Workspace shows its hover card (the ungrouped bucket has none).
 * @param props.group - derived group node; expansion owns the folder appearance.
 * @param props.foldedActivity - activity of the Threads a folded group hides; absent while expanded.
 * @param props.onToggle - expand/collapse the group.
 * @param props.onCreate - start a frontend Session inside this Workspace.
 * @param props.drag - optional workspace-row drag wiring.
 * @param props.home - host account home for POSIX hover-path abbreviation.
 * @param props.t - the browser root's locale seat.
 * @returns the row element.
 */
export function ProjectRowItem({
  group,
  currentLocation,
  foldedActivity,
  onToggle,
  onCreate,
  copyWorkingDirectory,
  openWorkingDirectory,
  pin,
  actions: suppliedActions,
  drag: suppliedDrag,
  showHost = true,
  home,
  newShortcut,
  t,
}: {
  group: GroupNode;
  currentLocation: boolean;
  /** What the folded group hides: its own Threads and those of nested Workspaces. */
  foldedActivity?: GroupNode["activity"] | undefined;
  newShortcut?: ShortcutCatalogEntry | undefined;
  onToggle: () => void;
  onCreate: () => void;
  copyWorkingDirectory: (cwd: string) => void;
  openWorkingDirectory?: ((folderPath: string) => void) | undefined;
  pin?: { pinned: boolean; toggle: () => void } | undefined;
  /** Local Workspace actions; absent for the ungrouped bucket and remote Workspaces. */
  actions?:
    | {
        settings?: (returnFocusTo: HTMLElement | null) => void;
        copyProjectLink?: () => void;
        moveToSection?: () => void;
        delete: () => void;
      }
    | undefined;
  /** Present only for real Workspace rows in the grouped view. */
  drag?: WorkspaceRowDragProps | undefined;
  /** Whether to show remote host accent rail and tag when viewing multiple hosts. */
  showHost?: boolean | undefined;
  /** Host account home; POSIX home-rooted hover paths display as `~`. */
  home?: string | undefined;
  t: RowTranslate;
}) {
  const row = group;
  // Same priority as a folded Thread tree: a pending interaction, then running, then unread.
  const activityState =
    foldedActivity === undefined
      ? undefined
      : ({ pending: "warning", running: "ongoing", completed: "done", idle: undefined } as const)[
          threadActivityPriority(foldedActivity)
        ];
  const actions = group.remote ? undefined : suppliedActions;
  const drag = suppliedDrag;
  const isRemoteFallback = isRemoteFallbackWorkspace(row);
  // The ungrouped bucket has no workspace title; remote fallback groups use the
  // localized "Uncategorized" label instead of repeating the remote host name.
  const label =
    row.workspaceId === undefined
      ? t("group.ungrouped")
      : isRemoteFallback
        ? t("group.remoteOtherSessions")
        : row.label;
  const remoteColor =
    row.remote !== undefined
      ? resolveRemotePeerColor(row.remote.hostId, row.remote.color)
      : undefined;
  const showRemoteIndicator = showHost && row.workspaceId !== undefined && row.remote !== undefined;
  const [menuOpen, setMenuOpen] = useState(false);
  const [contextPoint, setContextPoint] = useState<DOMRect | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const pinLabel = t(pin?.pinned ? "menu.unpinWorkspace" : "menu.pinWorkspace");
  const PinIcon = pin?.pinned ? IconPinFillRegular : IconPinOutlineRegular;
  const folderPaths =
    row.rootPaths && row.rootPaths.length > 0
      ? row.rootPaths
      : row.cwd !== undefined && row.cwd.trim() !== ""
        ? [row.cwd]
        : [];
  const multiRoot = folderPaths.length > 1;
  const canOpenLocalFolder =
    !row.remote &&
    row.workspaceId !== undefined &&
    folderPaths.length > 0 &&
    openWorkingDirectory !== undefined;
  const openLocalFolderLabel = canOpenLocalFolder ? t(resolveOpenLocalFolderLabelKey()) : "";
  const workspaceMenuItems: MenuEntry[] = [
    ...(pin ? [{ id: "pin", label: pinLabel, icon: <PinIcon /> }] : []),
    ...(actions?.settings
      ? [
          {
            id: "settings",
            label: t("menu.workspaceSettings"),
            icon: <IconSettingsOutlineRegular />,
          },
        ]
      : []),
    ...(folderPaths.length > 0
      ? [
          multiRoot
            ? {
                id: "copy-working-directory",
                label: t("menu.copyWorkingDirectory"),
                icon: <IconCopyOutlineRegular />,
                submenu: folderPaths.map((folderPath, index) => ({
                  id: `copy-root:${index}`,
                  label:
                    index === 0
                      ? `${workspaceTitleOf(folderPath) || folderPath} (${t("workspaceSettings.primary")})`
                      : workspaceTitleOf(folderPath) || folderPath,
                  icon: <IconFolderCloseRegular />,
                })),
              }
            : {
                id: "copy-working-directory",
                label: t("menu.copyWorkingDirectory"),
                icon: <IconCopyOutlineRegular />,
              },
        ]
      : []),
    ...(canOpenLocalFolder
      ? [
          multiRoot
            ? {
                id: "open-local-folder",
                label: openLocalFolderLabel,
                icon: <IconFolderOpenOutlineRegular />,
                submenu: folderPaths.map((folderPath, index) => ({
                  id: `open-root:${index}`,
                  label:
                    index === 0
                      ? `${workspaceTitleOf(folderPath) || folderPath} (${t("workspaceSettings.primary")})`
                      : workspaceTitleOf(folderPath) || folderPath,
                  icon: <IconFolderCloseRegular />,
                })),
              }
            : {
                id: "open-local-folder",
                label: openLocalFolderLabel,
                icon: <IconFolderOpenOutlineRegular />,
              },
        ]
      : []),
    ...(actions?.copyProjectLink
      ? [
          {
            id: "copy-project-link",
            label: t("menu.copyProjectLink"),
            icon: <UiIcon icon={LinkSquareIcon} size={16} />,
          },
        ]
      : []),
    ...(actions?.moveToSection
      ? [{ id: "move", label: t("menu.moveToSection"), icon: <IconFolderCloseRegular /> }]
      : []),
    ...(actions
      ? [
          { type: "separator" as const, id: "workspace-danger-sep" },
          {
            id: "delete",
            label: t("delete.workspace"),
            icon: <IconTrashOutlineRegular />,
            danger: true,
          },
        ]
      : []),
  ];
  const touchDrag = useTouchWorkspaceDrag({
    enabled: drag?.touch !== undefined && !menuOpen,
    callbacks: {
      start: () => drag?.touch?.start(),
      move: (clientX, clientY) => drag?.touch?.move(clientX, clientY),
      finish: (clientX, clientY) => drag?.touch?.finish(clientX, clientY),
      cancel: () => drag?.touch?.cancel(),
    },
  });
  const ownRow = (
    <div
      className={clsx(css.projectRow, menuOpen && css.menuOpen)}
      data-row-key={`workspace:${group.key}`}
      data-workspace-drag-row={group.workspaceId}
      data-touch-dragging={touchDrag.dragging || undefined}
      role="treeitem"
      aria-expanded={row.expanded}
      aria-current={currentLocation ? "location" : undefined}
      tabIndex={-1}
      onContextMenu={(e) => {
        if (touchDrag.suppressContextMenu()) {
          e.preventDefault();
          return;
        }
        if (!workspaceMenuItems.length || (e.target as HTMLElement).closest("button")) return;
        e.preventDefault();
        setContextPoint(new DOMRect(e.clientX, e.clientY, 0, 0));
        setMenuOpen(true);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || !workspaceMenuItems.length) return;
        if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
          e.preventDefault();
          setContextPoint(null);
          setMenuOpen(true);
        }
      }}
      {...touchDrag.handlers}
      onClick={() => {
        if (touchDrag.consumeSuppressedClick()) return;
        onToggle();
      }}
      draggable={drag !== undefined && !touchDrag.dragging}
      onDragStart={
        drag === undefined
          ? undefined
          : (e) => {
              if (touchDrag.isTouchPress()) {
                e.preventDefault();
                return;
              }
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", row.key);
              drag.start();
            }
      }
      onDragEnd={drag?.end}
    >
      {(currentLocation || menuOpen || touchDrag.dragging) && (
        <span className={css.rowSurface} aria-hidden="true" />
      )}
      <span className={clsx(css.slot, row.expanded && css.folderExpanded)}>
        {isRemoteFallback ? (
          <IconQueueOutlineRegular size={16} />
        ) : row.expanded ? (
          <IconFolderOpenRegular />
        ) : (
          <IconFolderCloseRegular />
        )}
        {showRemoteIndicator && row.remote && remoteColor !== undefined && (
          <RemoteFolderGlobe color={remoteColor} state={row.remote.state} />
        )}
      </span>
      {showRemoteIndicator && row.remote ? (
        <>
          <span className={css.remoteHostText}>
            <span className={css.title}>{label}</span>
            <span className={css.remoteHostMeta}>{row.remote.displayName}</span>
          </span>
          {activityState === undefined && (
            <span
              className={css.remoteHostStatusDot}
              data-state={row.remote.state}
              aria-hidden="true"
            />
          )}
        </>
      ) : (
        <span className={css.projectText}>
          <span className={css.title}>
            <span className={css.titleText}>{label}</span>
          </span>
        </span>
      )}
      {!showRemoteIndicator && multiRoot && (
        <span className={css.folderCountBadge} data-workspace-folder-count={folderPaths.length}>
          {t("workspaceSettings.folderCount", { n: folderPaths.length })}
        </span>
      )}
      {activityState !== undefined && foldedActivity !== undefined && (
        <span className={css.projectActivity} data-project-activity={activityState}>
          <StateDot state={activityState} size={activityState === "ongoing" ? 16 : undefined} />
          <span className={css.visuallyHidden}>
            {threadActivitySegments(foldedActivity)
              .filter((segment) => segment.count > 0)
              .map((segment) => t(`threadTree.${segment.state}`, { n: segment.count }))
              .join(" · ")}
          </span>
        </span>
      )}
      <span className={css.rowActions}>
        {workspaceMenuItems.length > 0 && (
          <Menu
            open={menuOpen}
            onClose={() => {
              setMenuOpen(false);
              setContextPoint(null);
            }}
            items={workspaceMenuItems}
            onSelect={(id) => {
              setMenuOpen(false);
              setContextPoint(null);
              if (id === "pin") pin?.toggle();
              if (id === "settings") actions?.settings?.(menuTriggerRef.current);
              if (id === "copy-working-directory" && folderPaths[0] !== undefined)
                copyWorkingDirectory(folderPaths[0]);
              if (id.startsWith("copy-root:")) {
                const idx = Number.parseInt(id.slice("copy-root:".length), 10);
                const targetPath = Number.isInteger(idx) ? folderPaths[idx] : undefined;
                if (targetPath !== undefined) copyWorkingDirectory(targetPath);
              }
              if (id === "copy-project-link") actions?.copyProjectLink?.();
              if (id === "open-local-folder" && folderPaths[0] !== undefined)
                openWorkingDirectory?.(folderPaths[0]);
              const openRootIdx = parseOpenRootMenuIndex(id);
              if (openRootIdx !== undefined && folderPaths[openRootIdx] !== undefined)
                openWorkingDirectory?.(folderPaths[openRootIdx]!);
              if (id === "move") actions?.moveToSection?.();
              if (id === "delete") actions?.delete();
            }}
            portal
            autoFocus
            getAnchorRect={contextPoint === null ? undefined : () => contextPoint}
            anchor={
              <button
                ref={menuTriggerRef}
                type="button"
                className={css.iconButton}
                aria-label={t("actions.workspace.aria", { name: label })}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={(e) => {
                  e.stopPropagation();
                  setContextPoint(null);
                  setMenuOpen((v) => !v);
                }}
              >
                <IconEllipsisOutlineRegular />
              </button>
            }
          />
        )}
        {(!row.remote || (row.remote.state === "connected" && !isRemoteFallback)) && (
          <Tooltip
            label={t("actions.newSession")}
            shortcutKeys={newShortcut?.keys}
            side="bottom"
            align="end"
            portal
            delayMs={500}
          >
            <button
              type="button"
              className={css.iconButton}
              aria-keyshortcuts={newShortcut?.aria}
              aria-label={t("actions.newSession.aria", { name: label })}
              onClick={(e) => {
                e.stopPropagation();
                onCreate();
              }}
            >
              <IconNewChatOutlineRegular />
            </button>
          </Tooltip>
        )}
      </span>
    </div>
  );
  const cwd = row.cwd !== undefined && row.cwd !== "" ? row.cwd : undefined;
  // Skip the hover card when there is no backing Workspace or no supplemental details to show.
  if (row.workspaceId === undefined || (cwd === undefined && row.createdAt === undefined)) {
    return ownRow;
  }
  return (
    <HoverCard
      anchor={ownRow}
      content={
        <WorkspaceHoverContent
          label={label}
          cwd={cwd === undefined ? undefined : abbreviateHomePath(cwd, home)}
          rootPaths={
            folderPaths.length > 1
              ? folderPaths.map((itemPath) => abbreviateHomePath(itemPath, home))
              : undefined
          }
          createdAt={row.createdAt}
          t={t}
        />
      }
      openDelayMs={800}
      disabled={menuOpen}
      copyText={cwd}
      copyLabel={t("copy")}
      copiedLabel={t("hover.copied")}
    />
  );
}

/**
 * Hover-card body: full title, Session working directory, relative time, the
 * Session's own scheduled-task section, and every relevant live status.
 * The task section sits above the trailing status lines.
 */
function SessionHoverContent({
  node,
  displayedAt,
  now,
  renderSlot,
  t,
}: {
  node: SessionNode;
  displayedAt: number;
  now?: number | undefined;
  renderSlot: RowRenderSlots;
  t: RowTranslate;
}) {
  // On archived rows the archived line already says the session is inactive,
  // so resting statuses (idle/completed) drop; live activity still shows.
  const statuses = sessionStatuses(node, t).filter(
    (status) => !(node.archived && (status.state === "done" || status.state === "idle")),
  );
  const remoteColor =
    node.remote !== undefined
      ? resolveRemotePeerColor(node.remote.hostId, node.remote.color)
      : undefined;
  const remoteStatusLabel =
    node.remote?.state === "connected"
      ? t("host.connected")
      : node.remote?.state === "connecting"
        ? t("host.connecting")
        : t("host.disconnected");
  return (
    <div className={css.hoverContent}>
      <div className={css.hoverTitle}>{displayTitle(node, t)}</div>
      {node.remote && (
        <div className={css.hoverHost}>
          <span
            className={css.hoverHostDot}
            data-color={remoteColor}
            data-state={node.remote.state}
            aria-hidden="true"
          />
          <span>{`${node.remote.displayName} · ${remoteStatusLabel}`}</span>
        </div>
      )}
      {node.cwd && <div className={css.hoverPath}>{node.cwd}</div>}
      {/* Same placeholder rule as the row's trailing cell: no timestamp
          before the first prompt. */}
      {!node.blank && (
        <div className={css.hoverTime}>
          {displayedAt > node.updatedAt ? (
            <RelativeTimeLabel
              updatedAt={displayedAt}
              now={now}
              variant="hover.childActivity"
              t={t}
            />
          ) : node.lastStartedAt === undefined && node.lastCompletedAt === undefined ? (
            <RelativeTimeLabel updatedAt={displayedAt} now={now} variant="hover" t={t} />
          ) : null}
          {node.lastStartedAt !== undefined && (
            <RelativeTimeLabel
              updatedAt={node.lastStartedAt}
              now={now}
              variant="hover.lastStarted"
              t={t}
            />
          )}
          {node.lastCompletedAt !== undefined && (
            <RelativeTimeLabel
              updatedAt={node.lastCompletedAt}
              now={now}
              variant="hover.lastCompleted"
              t={t}
            />
          )}
        </div>
      )}
      {renderSlot("sidebar.session.row.hover", { sessionId: node.id })}
      {statuses.map((status) => (
        <div className={css.hoverStatus} key={status.label}>
          <StateDot state={status.state} />
          <span>{status.label}</span>
        </div>
      ))}
      {node.archived && (
        <div className={clsx(css.hoverStatus, css.hoverArchived)}>
          <IconArchiveOutlineRegular size={16} />
          <span>{t("row.archived")}</span>
        </div>
      )}
    </div>
  );
}

/**
 * One flat search result: title, Workspace context, and optional content
 * excerpt. Search navigation opens the session only; it does not address an
 * event inside the conversation. Archived rows carry a hover unarchive
 * button, because search is where the filter surfaces them for recovery.
 * @param props.result - merged local/content search row.
 * @param props.currentId - selected session id.
 * @param props.onOpen - open the selected session.
 * @param props.onUnarchive - unarchive an archived result row.
 * @param props.t - Workspace-browser translation seat.
 * @returns the result row.
 */
/** True when a primary pointer/click event carries only the Alt/Option split modifier. */
function isSplitClickModifier(event: {
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
}): boolean {
  return event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey;
}

export function SearchResultItem({
  result,
  currentId,
  onOpen,
  onUnarchive,
  t,
}: {
  result: SearchResultNode;
  currentId: string | undefined;
  onOpen: (id: SearchResultNode["id"], options?: SessionOpenOptions) => void;
  onUnarchive: (id: SearchResultNode["id"]) => void;
  t: RowTranslate;
}) {
  const selected = result.id === currentId;
  const statuses = sessionStatuses(result, t);
  const primaryStatus = statuses[0];
  return (
    <div
      className={clsx(
        css.searchResultRow,
        selected && css.selected,
        result.archived && css.archived,
      )}
      role="treeitem"
      aria-selected={selected}
      aria-description={result.archived ? t("toast.archivedNotOpenable") : undefined}
      data-row-key={`search:${result.id}`}
      tabIndex={-1}
      onClick={(e) => {
        onOpen(result.id, isSplitClickModifier(e) ? { split: true } : undefined);
      }}
    >
      <span className={css.searchResultHeading}>
        <span className={css.slot} />
        <span className={css.searchResultTitle}>
          <span className={css.titleText}>{result.title || t("session.untitled")}</span>
        </span>
        {result.remote && <HostBadge host={result.remote} variant="session" t={t} />}
        {!result.archived && primaryStatus.state !== "idle" && (
          <span className={css.timeStatus} data-session-status={primaryStatus.state}>
            <SessionStatusDots statuses={statuses} />
          </span>
        )}
        {result.archived && (
          <span className={css.rowActions}>
            <Tooltip label={t("actions.unarchive")} side="bottom" align="end" portal delayMs={500}>
              <button
                type="button"
                className={css.iconButton}
                aria-label={t("menu.unarchiveSession")}
                onClick={(e) => {
                  e.stopPropagation();
                  onUnarchive(result.id);
                }}
              >
                <IconUnarchiveOutlineRegular size={16} />
              </button>
            </Tooltip>
          </span>
        )}
      </span>
      <span className={css.searchResultMeta}>
        <span className={css.searchResultWorkspace}>
          {result.workspace || t("group.ungrouped")}
          {result.parentTitle !== undefined && ` · ${result.parentTitle || t("session.untitled")}`}
        </span>
        {result.snippet !== undefined && (
          <span className={css.searchResultSnippet}>{result.snippet}</span>
        )}
      </span>
    </div>
  );
}

/**
 * One top-level session row: persistent Harness identity, idle-only ambient
 * decoration, title, and a trailing time/status cell. Activity and completion
 * reminders replace the time instead of overlaying the Harness. Archived rows
 * keep their identity and time; live status stays on the hover card.
 * @param props.node - derived session node.
 * @param props.currentId - selected session id (row highlight).
 * @param props.now - epoch ms for relative-time formatting.
 * @param props.onOpen - open a session by id.
 * @param props.onRenameRequest - open the rename dialog for this session (id + current title).
 * @param props.renderSlot - child-seat renderer for the row's action lists
 * (`sidebar.workspaces.session.menu.item` / `sidebar.workspaces.session.row.action`),
 * its leading decoration, and its hover-card section.
 * @param props.onReveal - scroll this row into view after search navigation, then acknowledge it.
 * @param props.drag - optional row-drag target wiring; blank rows cannot start a drag.
 * @param props.t - the browser root's locale seat.
 * @returns the session row.
 */
export const SessionNodeItem = memo(
  function SessionNodeItem({
    node,
    rowKey = `session:${node.id}`,
    currentId,
    now,
    onOpen,
    onRenameRequest,
    renderSlot,
    onReveal,
    drag: suppliedDrag,
    useMovingSectionSessions = useNoMovingSectionSessions,
    showHost = true,
    hideTitlePrefix = false,
    t,
  }: {
    node: SessionNode;
    /** Distinguish the Recents projection from the same Session's project row. */
    rowKey?: string | undefined;
    showHost?: boolean | undefined;
    /** Suppress redundant parent prefixes (e.g. `Group /`) when nested under that Group row. */
    hideTitlePrefix?: boolean | undefined;
    currentId: string | undefined;
    now?: number | undefined;
    onOpen: (id: SessionNode["id"], options?: SessionOpenOptions) => void;
    /** Open the rename dialog for this session (id + current title). */
    onRenameRequest: (id: SessionNode["id"], currentTitle: string) => void;
    /** Scroll this row into view after search navigation, then acknowledge it. */
    onReveal?: (() => void) | undefined;
    /** Present on reorderable-list rows so every row can remain a drop target. */
    drag?: RowDragProps | undefined;
    /** Row-scoped selector hook for in-flight section moves so lock changes do not re-render the whole tree. */
    useMovingSectionSessions?: WorkspaceBrowserProps["useMovingSectionSessions"] | undefined;
    t: RowTranslate;
  } & PropsRenderSlots<
    | "sidebar.workspaces.session.menu.item"
    | "sidebar.workspaces.session.row.action"
    | "sidebar.session.row.identity"
    | "sidebar.session.row.titlePrefix"
    | "sidebar.session.row.leading"
    | "sidebar.session.row.hover"
  >) {
    const row = node;
    const {
      expansion,
      toggle,
      childrenLoadState,
      markCompletionsRead,
      collapseStyle,
      prewarmSession,
      cancelPrewarmSession,
    } = useThreadTreeView();
    const nestDrag = useThreadNestDrag();
    const childGroupId = useThreadChildGroup();
    const tree = node.tree;
    const depth = tree?.depth ?? 0;
    const descendantCount = effectiveThreadDescendantCount(node, childrenLoadState(node.id));
    const treeActivity = tree?.activity ?? EMPTY_TREE_ACTIVITY;
    const markChildThreadsRead =
      !row.archived && tree !== undefined && tree.activity.completed > 0
        ? () => {
            markCompletionsRead(tree.descendantIds.map(SessionId));
          }
        : undefined;
    const expanded = expansion[node.id] === true;
    const displayedAt = !expanded && tree !== undefined ? tree.updatedAt : row.updatedAt;
    const details = (
      <SessionHoverContent
        node={node}
        displayedAt={displayedAt}
        now={now}
        renderSlot={renderSlot}
        t={t}
      />
    );
    const drag = depth === 0 ? suppliedDrag : undefined;
    const movingInFlight = useMovingSectionSessions((ids) => ids.has(node.id));
    const sectionMoving = isSectionRowMoving({
      depth,
      blank: row.blank,
      archived: row.archived,
      moving: movingInFlight,
    });
    const title = displayTitle(node, t);
    const disabled = row.groupMemberFallback?.openable === false;
    const selected = !disabled && node.id === currentId;
    const statuses = sessionStatuses(node, t);
    const primaryStatus = statuses[0];
    const showStatus = !row.archived && primaryStatus.state !== "idle";
    const remoteColor =
      row.remote !== undefined
        ? resolveRemotePeerColor(row.remote.hostId, row.remote.color)
        : undefined;
    const showRemoteGlobe = showHost && row.remote !== undefined && remoteColor !== undefined;
    // Archived rows hold their in-place grayed slot, so manual reorder cannot
    // move them. Pinned rows drag within the pinned block: the browser gates
    // their drop targets to fellow pinned rows.
    const reorderable =
      drag !== undefined &&
      drag.canDrag !== false &&
      !sectionMoving &&
      !row.blank &&
      !disabled &&
      !row.archived;
    const nestDraggable =
      nestDrag !== null &&
      !sectionMoving &&
      !row.blank &&
      !disabled &&
      !row.archived &&
      nestDrag.canDrag(node);
    const isDropUnder = useThreadNestDropUnder(node.id);
    const reference = !row.blank && !disabled ? row.reference : undefined;
    const draggable = reorderable || nestDraggable || reference !== undefined;
    const dragged = useRef(false);
    // See inverted-click.ts: recovers first presses whose events arrive in
    // inverted order in the macOS desktop shell.
    const clickGuard = useRef(new InvertedClickGuard());
    const fallbackTimer = useRef<number | undefined>(undefined);
    const hoverPrewarmTimer = useRef<number | undefined>(undefined);
    const clearHoverPrewarm = () => {
      if (hoverPrewarmTimer.current !== undefined) {
        window.clearTimeout(hoverPrewarmTimer.current);
        hoverPrewarmTimer.current = undefined;
      }
    };
    useEffect(
      () => () => {
        window.clearTimeout(fallbackTimer.current);
        clearHoverPrewarm();
      },
      [],
    );
    const activateRow = (split = false) => {
      if (dragged.current || disabled) return;
      if (!split && selected && !row.archived && descendantCount > 0) {
        if (expanded && node.tree) markCompletionsRead(node.tree.descendantIds);
        toggle(node.id, !expanded, childGroupId);
        return;
      }
      onOpen(node.id, split ? { split: true } : undefined);
    };
    const [menuOpen, setMenuOpen] = useState(false);
    const [contextPoint, setContextPoint] = useState<DOMRect | null>(null);
    // The menu's open state, bound into the row entries' `useMenuOpenState` hook.
    const menuOpenState = useMemo((): MenuOpenState => [menuOpen, setMenuOpen], [menuOpen]);
    const rowRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
      if (onReveal === undefined) return;
      rowRef.current?.scrollIntoView({ block: "nearest" });
      onReveal();
    }, [onReveal]);
    // Figma session cell: pad 8, status slot 16, then a 4px title gap.
    const ownRow = (
      <div
        ref={rowRef}
        data-row-key={rowKey}
        data-thread-parent={node.tree?.parentId ?? undefined}
        data-thread-depth={depth}
        data-thread-sortable={String(reorderable)}
        data-thread-pinned={String(node.pinned)}
        data-thread-drop-under={isDropUnder ? "true" : undefined}
        data-touch-dragging={drag?.touchDragging || undefined}
        data-section-moving={sectionMoving ? "true" : undefined}
        style={{ "--dsh-thread-indent": `${Math.min(depth, 3) * 24}px` } as CSSProperties}
        className={clsx(
          css.sessionRow,
          selected && css.selected,
          menuOpen && css.menuOpen,
          row.archived && css.archived,
          disabled && css.disabledMember,
          sectionMoving && css.sectionMoving,
          isDropUnder && css.dropUnder,
          !isDropUnder && drag?.marker === "before" && css.dropBefore,
          !isDropUnder && drag?.marker === "after" && css.dropAfter,
        )}
        role="treeitem"
        aria-selected={selected}
        aria-disabled={disabled || undefined}
        aria-current={selected ? "page" : undefined}
        aria-busy={sectionMoving || undefined}
        aria-level={depth + 1}
        aria-expanded={descendantCount > 0 ? expanded : undefined}
        tabIndex={-1}
        onContextMenu={(e) => {
          if (row.blank || disabled || (e.target as HTMLElement).closest("button")) return;
          e.preventDefault();
          setContextPoint(new DOMRect(e.clientX, e.clientY, 0, 0));
          setMenuOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || row.blank || disabled) return;
          dragged.current = false;
          if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
            e.preventDefault();
            setContextPoint(null);
            setMenuOpen(true);
          } else if (e.key === "F2" && !row.archived) {
            e.preventDefault();
            onRenameRequest(node.id, row.title);
          }
        }}
        aria-description={row.archived ? t("toast.archivedNotOpenable") : undefined}
        onPointerEnter={(e) => {
          if (
            e.pointerType !== "mouse" ||
            e.buttons !== 0 ||
            selected ||
            row.archived ||
            row.blank ||
            disabled ||
            menuOpen ||
            drag?.active === true ||
            (nestDrag?.state.getSnapshot().sourceId ?? null) !== null
          ) {
            return;
          }
          clearHoverPrewarm();
          hoverPrewarmTimer.current = window.setTimeout(() => {
            hoverPrewarmTimer.current = undefined;
            if (!dragged.current) prewarmSession(node.id);
          }, HOVER_PREWARM_DELAY_MS);
        }}
        onPointerDown={(e) => {
          dragged.current = false;
          clearHoverPrewarm();
          if (!e.isPrimary || e.button !== 0 || disabled) return;
          if (rowInteractiveTarget(e.target, rowRef.current)) return;
          clickGuard.current.down(e.pointerId);
          if (
            !isSplitClickModifier(e) &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.shiftKey &&
            !selected &&
            !row.archived &&
            !row.blank
          ) {
            prewarmSession(node.id);
          }
        }}
        onPointerLeave={() => {
          clearHoverPrewarm();
          // A press released outside the row (its pointerup lands elsewhere)
          // would otherwise leave `pendingDownId` set and swallow the next
          // inverted click on this row. Drop the pending pairing when the
          // pointer leaves; an in-flight orphan-up fallback is unaffected.
          clickGuard.current.abandonPress();
        }}
        onPointerUp={(e) => {
          // The macOS desktop shell can deliver pointerup before pointerdown
          // (WebKit bug 219670), which suppresses the synthetic click and makes
          // a single press look ignored. An orphaned pointerup schedules a
          // short fallback so the row still activates once the same pointer's
          // late pointerdown confirms the inverted order; a real click cancels
          // it. Only primary-button releases count, and releases on in-row
          // controls are skipped: those have their own onClick handling, whose
          // stopPropagation would block the row's onClick from cancelling the
          // fallback timer.
          if (!e.isPrimary || e.button !== 0) return;
          if (rowInteractiveTarget(e.target, rowRef.current)) {
            // A primary release on an in-row control is handled by the control's
            // own onClick, so no row fallback is scheduled. But a press released
            // on a control (body down → control up) never leaves the row, so
            // onPointerLeave won't fire and `clicked()` doesn't clear it — drop
            // the pending pairing here or the next inverted click on this row is
            // swallowed. The normal body down→up→click path is unaffected.
            clickGuard.current.abandonPress();
            return;
          }
          if (!clickGuard.current.orphanUp(e.pointerId)) return;
          const splitModifier = isSplitClickModifier(e);
          window.clearTimeout(fallbackTimer.current);
          fallbackTimer.current = window.setTimeout(() => {
            // Consume the pending orphan state unconditionally, even when the
            // fallback is not allowed: a stale orphanUpId would make a later
            // normal pointerdown be misread as the late down of an old press.
            if (!clickGuard.current.takeFallback()) return;
            activateRow(splitModifier);
          }, 32);
        }}
        onPointerCancel={() => {
          // Drags and touch scrolling dispatch pointercancel: drop any pending
          // pairing so the state machine cannot wedge.
          clearHoverPrewarm();
          clickGuard.current.cancel();
          window.clearTimeout(fallbackTimer.current);
        }}
        onClick={(e) => {
          clearHoverPrewarm();
          clickGuard.current.clicked();
          window.clearTimeout(fallbackTimer.current);
          activateRow(isSplitClickModifier(e));
        }}
        draggable={draggable}
        onDragStart={
          !draggable
            ? undefined
            : (e) => {
                dragged.current = true;
                clearHoverPrewarm();
                cancelPrewarmSession();
                // A drag abandons the press: drop every pending pairing so the
                // state machine cannot swallow the next inverted click.
                clickGuard.current.cancel();
                e.dataTransfer.effectAllowed =
                  reference === undefined
                    ? "move"
                    : reorderable || nestDraggable
                      ? "copyMove"
                      : "copy";
                e.dataTransfer.setData(
                  "text/plain",
                  reference === undefined
                    ? node.id
                    : threadReferenceInsert(reference).clipboardText,
                );
                if (reference !== undefined) {
                  e.dataTransfer.setData(THREAD_REFERENCE_MIME, JSON.stringify(reference));
                  beginThreadReferenceDrag(reference, e.currentTarget);
                } else {
                  clearThreadReferenceDrag();
                }
                if (reorderable) drag?.start();
                if (nestDraggable) nestDrag?.start(node.id);
              }
        }
        onDragEnd={
          !draggable
            ? undefined
            : (e) => {
                clearThreadReferenceDrag();
                const copied = e.dataTransfer.dropEffect === "copy";
                nestDrag?.end();
                drag?.end(copied);
              }
        }
        onDragOver={
          drag === undefined && nestDrag === null
            ? undefined
            : (e) => {
                const reorderActive = drag?.active === true;
                const nestAllowed =
                  nestDrag !== null &&
                  nestDrag.state.getSnapshot().sourceId !== null &&
                  nestDrag.canDropUnder(node);
                const zone = rowDropZone(
                  e.clientY,
                  e.currentTarget.getBoundingClientRect(),
                  reorderActive,
                  nestAllowed,
                );
                if (zone === null) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "move";
                if (zone === "under") {
                  drag?.clearHover?.();
                  nestDrag?.hover(node.id);
                } else {
                  nestDrag?.hover(null);
                  drag?.hover(zone);
                }
              }
        }
        onDragLeave={
          nestDrag === null
            ? undefined
            : (e) => {
                if (
                  nestDrag.state.getSnapshot().overTargetId === node.id &&
                  !e.currentTarget.contains(e.relatedTarget as Node | null)
                ) {
                  nestDrag.hover(null);
                }
              }
        }
        onDrop={
          drag === undefined && nestDrag === null
            ? undefined
            : (e) => {
                const reorderActive = drag?.active === true;
                const nestAllowed =
                  nestDrag !== null &&
                  nestDrag.state.getSnapshot().sourceId !== null &&
                  nestDrag.canDropUnder(node);
                const zone = rowDropZone(
                  e.clientY,
                  e.currentTarget.getBoundingClientRect(),
                  reorderActive,
                  nestAllowed,
                );
                if (zone === null) return;
                if (e.dataTransfer.dropEffect === "copy") return;
                e.preventDefault();
                e.stopPropagation();
                clearThreadReferenceDrag();
                if (zone === "under") {
                  drag?.clearHover?.();
                  nestDrag?.drop(node.id, e.dataTransfer.dropEffect);
                } else {
                  nestDrag?.end();
                  drag?.drop(zone, e.dataTransfer.dropEffect);
                }
              }
        }
      >
        {(selected || menuOpen || Boolean(drag?.touchDragging)) && (
          <span className={css.rowSurface} aria-hidden="true" />
        )}
        <div className={css.sessionMain}>
          <SessionRowContent
            identityLabel={
              descendantCount > 0
                ? !expanded && collapseStyle === "ring"
                  ? t("threadTree.expandSummary", {
                      title,
                      summary: threadTreeSummary(descendantCount, treeActivity, t),
                    })
                  : t(expanded ? "threadTree.collapse" : "threadTree.expand", {
                      n: descendantCount,
                    })
                : undefined
            }
            identityExpanded={descendantCount > 0 ? expanded : undefined}
            identityControls={childGroupId}
            identity={
              <>
                {renderSlot("sidebar.session.row.identity", { sessionId: node.id })}
                {!expanded && collapseStyle === "ring" && descendantCount > 0 && (
                  <ThreadTreeRing activity={treeActivity} />
                )}
                {showRemoteGlobe && row.remote && remoteColor !== undefined && (
                  <RemoteFolderGlobe
                    color={remoteColor}
                    state={row.remote.state}
                    className={css.remoteSessionGlobe}
                  />
                )}
              </>
            }
            ambient={
              !row.archived &&
              !row.blank &&
              !showStatus &&
              renderSlot("sidebar.session.row.leading", { sessionId: node.id })
            }
            titlePrefix={
              hideTitlePrefix
                ? undefined
                : renderSlot("sidebar.session.row.titlePrefix", { sessionId: node.id })
            }
            title={title}
            onIdentityClick={
              descendantCount > 0
                ? (e) => {
                    e.stopPropagation();
                    toggle(node.id, !expanded, childGroupId);
                  }
                : undefined
            }
          >
            <span className={css.trailing}>
              {/* A blank New Session row is a provisional placeholder: nothing has
          happened in it yet, so a "now" timestamp and the row verbs
          (rename/fork/archive) would all act on content that does not
          exist — both trailing cells stay off until the first prompt. */}
              {(!row.blank || showStatus || (disabled && showHost && row.remote !== undefined)) && (
                <span
                  className={clsx(css.time, (showStatus || sectionMoving) && css.timeStatus)}
                  data-session-status={showStatus ? primaryStatus.state : undefined}
                  data-section-moving-indicator={sectionMoving ? "true" : undefined}
                >
                  {showStatus ? (
                    <>
                      <SessionStatusDots statuses={statuses} />
                      {primaryStatus.trailingLabel !== undefined && (
                        <span aria-hidden="true">{primaryStatus.trailingLabel}</span>
                      )}
                    </>
                  ) : sectionMoving ? (
                    <StateDot state="ongoing" size={14} className={css.sectionMovingSpinner} />
                  ) : !row.blank ? (
                    <RelativeTimeLabel updatedAt={displayedAt} now={now} variant="compact" t={t} />
                  ) : disabled && showHost && row.remote !== undefined ? (
                    <HostBadge host={row.remote} variant="session" t={t} />
                  ) : null}
                </span>
              )}
              {/* The strip's clicks stay in the strip: the trigger and every
          row.action entry act without also opening the row, so an entry's
          button needs no propagation handling of its own. */}
              {!row.blank && !disabled && (
                <span
                  className={css.rowActions}
                  data-row-actions=""
                  onClick={(e) => {
                    e.stopPropagation();
                  }}
                >
                  <Menu
                    open={menuOpen}
                    onClose={() => {
                      setMenuOpen(false);
                      setContextPoint(null);
                    }}
                    portal
                    autoFocus
                    phoneSidebarTitle={title}
                    phoneSidebarFooterBackLabel={t("session.backToList")}
                    phoneSidebarDetails={<div className={css.phoneDetails}>{details}</div>}
                    getAnchorRect={contextPoint === null ? undefined : () => contextPoint}
                    anchor={
                      <button
                        type="button"
                        className={css.iconButton}
                        aria-label={t("actions.session.aria", { name: title })}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        onClick={() => {
                          setContextPoint(null);
                          setMenuOpen((v) => !v);
                        }}
                      >
                        <IconEllipsisOutlineRegular />
                      </button>
                    }
                  >
                    <SessionMenuContent
                      sessionId={node.id}
                      displayTitle={row.title}
                      threadTreeChild={depth > 0}
                      markChildThreadsRead={markChildThreadsRead}
                      renderSlot={renderSlot}
                      menuOpenState={menuOpenState}
                      t={t}
                    />
                  </Menu>
                  <span className={css.quickActions}>
                    {renderSlot("sidebar.workspaces.session.row.action", {
                      sessionId: node.id,
                      displayTitle: row.title,
                      threadTreeChild: depth > 0,
                    })}
                  </span>
                </span>
              )}
            </span>
          </SessionRowContent>
        </div>
        {!expanded && collapseStyle === "summary" && (
          <ThreadTreeSummary
            node={node}
            count={descendantCount}
            title={title}
            toggle={() => toggle(node.id, true, childGroupId)}
            t={t}
          />
        )}
      </div>
    );
    return (
      <>
        <HoverCard
          anchor={ownRow}
          content={details}
          openDelayMs={800}
          disabled={menuOpen || drag?.active === true}
          copyText={row.blank || row.title === "" ? undefined : row.title}
          copyLabel={t("copy")}
          copiedLabel={t("hover.copied")}
        />
        <span className={css.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">
          {sectionMoving ? t("section.moving") : null}
        </span>
      </>
    );
  },
  (prev, next) =>
    prev.node === next.node &&
    prev.rowKey === next.rowKey &&
    prev.showHost === next.showHost &&
    prev.hideTitlePrefix === next.hideTitlePrefix &&
    (prev.node.id === prev.currentId) === (next.node.id === next.currentId) &&
    prev.now === next.now &&
    prev.onOpen === next.onOpen &&
    prev.onRenameRequest === next.onRenameRequest &&
    prev.onReveal === next.onReveal &&
    prev.drag === next.drag &&
    prev.useMovingSectionSessions === next.useMovingSectionSessions &&
    prev.renderSlot === next.renderSlot &&
    prev.t === next.t,
);
