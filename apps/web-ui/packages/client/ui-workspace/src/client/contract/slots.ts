/**
 * ui-workspace contracts. Two registrations share this package:
 *
 * - WorkspaceBrowser fills the sidebar shell's `sidebar.workspaces` hole —
 *   the whole browsing region (section header, search, grouped/flat session
 *   list, workspace dialogs). It registers this package's viewing store and
 *   consumes the shell's two-fact owner share (wide / expandSidebar).
 * - WorkspacePicker fills the conversation empty-state hole (menu + error
 *   dialog shared with the browser).
 *
 * Both registrations declare a **directory-flow hole** (`single` kind): the
 * slot a composed picker package's client half fills with its
 * picking interaction — a renderless native-chooser driver or an in-app
 * browsing dialog. ui-workspace owns the trigger (the "Add workspace…"
 * entry, present only while the hole is occupied) and the adoption
 * semantics (`createWorkspace({ path })`, the retryable error dialog,
 * Choose again); the occupant owns everything between `open` and the picked path,
 * including creating a new directory to hand back. That occupant-owned
 * creation is why adding a workspace has a single route: an unoccupied hole
 * leaves the surface with no add affordance at all.
 * Two holes exist because the two menu surfaces are independent slot entries
 * and a hole has exactly one declaring entry — they carry the same owner
 * contract and the same occupant.
 *
 * WorkspaceBrowser also declares the two **Session row action lists**: every
 * row of a Session's "..." menu is an entry of
 * `sidebar.workspaces.session.menu.item`, and every hover button at the row's
 * end is an entry of `sidebar.workspaces.session.row.action`. The shipped
 * actions — pin, rename, fork, archive — are ordinary entries this package
 * registers from `apply`, each carrying its own behavior in its own inject
 * face and reading its own Host state through hooks that face injects, so a
 * client plugin's action lands beside them by `order` and needs nothing from
 * the browser beyond the row identity.
 *
 * The browser entry additionally declares two `list` seats per Session row
 * (`sidebar.session.row.leading` / `sidebar.session.row.hover`) for ambient
 * row decorations. Both take the row's Session identity and nothing else: a
 * session-scoped seat would force a Session binding, which would activate and
 * retain every listed Session.
 */
import type { WebSessionSideChat } from "@codexhost/shared-contracts";
import type { ReactNode } from "react";
import type { ConfigFormSnapshot } from "@deepseek-ai/dsh-client-ui-settings/client";
import type { WorkspacePreferences, ThreadTreeCollapseStyle } from "../workspace-preferences.ts";
import type { SessionOpeningState } from "../navigation.ts";
import type {
  HostObservable,
  InjectFace,
  PropsHooks,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
  PropsStore,
  SlotHookFactory,
} from "@deepseek-ai/dsh-client-ui-slots";
// Type-only: pull the owner SlotMap merges into programs that resolve the
// runtime shares below.
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type { WorkspaceReorderPinnedSessionRequest } from "@deepseek-ai/dsh-api-workspace-controller/types";
import type { SessionSearchResultItem } from "@deepseek-ai/dsh-api-session-controller/client";
import type { RemoteHostFacts } from "@deepseek-ai/dsh-api-remotes/client";
import type {
  SessionActivity,
  WorkspaceId,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ShortcutCatalogEntry } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { WorkspaceShortcutState } from "../shortcuts.ts";
import type { EmptySectionHiddenReason, HostScopeFilterState } from "../rows/host-scope-filter.ts";
import type { SectionMoveOutcome, SectionMovePayload } from "../rows/section-dnd.ts";
import type { createWorkspaceViewStore } from "../stores.ts";
import type { ThreadSectionManageRequest } from "../session-actions/ManageThreadSection.tsx";

/**
 * Owner share of the directory-flow holes: the complete conversation between
 * the trigger surface and the picking interaction. The occupant reads `open`
 * to run/render its interaction and reports exactly one outcome per open.
 */
export interface DirectoryFlowOwnerProps {
  /** True while a picking interaction is requested; flipping back to false withdraws the request. */
  open: boolean;
  /** True while the owner adopts a picked path (`createWorkspace` in flight); occupants disable their commit affordances. */
  busy: boolean;
  /** The operator picked a directory (absolute host path); the owner adopts it. */
  onPicked: (path: string) => void;
  /** The operator dismissed the interaction; the owner just closes the flow. */
  onCancel: () => void;
  /** The interaction itself failed (chooser missing, listing denied); the owner shows its error surface. */
  onError: (message: string) => void;
}

/** Owner share of one Session row action occurrence: the row the action belongs to. */
export interface SessionRowOwnerProps {
  /** Session the row shows. */
  sessionId: SessionId;
  /** Row display title: persisted title, or empty when the Session has none. */
  displayTitle: string;
  /** Display-tree descendants cannot change the shared pin set from this row. */
  threadTreeChild?: boolean;
}

/** Owner share of one Session row menu occurrence. */
export interface SessionMenuOwnerProps extends SessionRowOwnerProps {
  /** Mark all loaded display-tree descendants read when any descendant is unread. */
  markChildThreadsRead?: () => void;
}

/** The row menu's open state as its owner holds it: the `useState` pair. */
export type MenuOpenState = readonly [open: boolean, setOpen: (open: boolean) => void];

/**
 * Hook every row-menu entry receives. Rows only render while the menu is
 * open, so an entry reads it for the setter: `setOpen(false)` dismisses the
 * menu the entry sits in — the same state the owner's `onClose` sets.
 */
export type UseMenuOpenState = () => MenuOpenState;

/**
 * Bind the row's render occurrence into the entries' `useMenuOpenState` hook:
 * the owner supplies its open-state pair as the occurrence's `hookContext`,
 * and the hook hands that pair back.
 * @param _standard - framework standard props (unused).
 * @param state - the menu's open-state pair from the render occurrence.
 * @returns the hook the entry calls.
 */
export const menuOpenStateFactory: SlotHookFactory<
  "sidebar.workspaces.session.menu.item",
  UseMenuOpenState
> = (_standard, state) => () => state;

/**
 * Owner share of the two Session-row schedule seats. Both receive only the
 * row's Session identity: the occupant reads that Session's own scheduled
 * tasks, and reading them activates nothing.
 */
export interface SessionRowScheduleOwnerProps {
  /** Session this row shows; the occupant addresses its own data by this id. */
  readonly sessionId: SessionId;
}

/** Active/muted group-chat member metadata retained for sidebar fallback rows. */
export interface SidebarGroupMemberItem {
  readonly memberId: string;
  readonly threadId: SessionId;
  /** Earlier Threads previously bound to this seat before reset/rebind, most recent last. */
  readonly formerThreadIds?: readonly SessionId[] | undefined;
  readonly displayName: string;
  /** Viewer-side destination of an owner-scoped seat. Null means no usable direct route. */
  readonly directHostId?: string | null | undefined;
  /** Whether the fallback row can be opened from the Web sidebar. */
  readonly openable: boolean;
  readonly remote?:
    | {
        readonly hostId: string;
        readonly displayName: string;
        readonly state?: string | undefined;
        readonly color?: string | undefined;
        readonly online?: boolean | undefined;
      }
    | undefined;
}

/** Lightweight group-chat metadata projected into Pinned and Recent sidebar sections. */
export interface SidebarGroupRoomItem {
  readonly roomId: string;
  readonly title: string;
  readonly pinned: boolean;
  readonly updatedAt: number;
  readonly memberThreadIds?: readonly SessionId[] | undefined;
  readonly hiddenMemberThreadIds?: readonly SessionId[] | undefined;
  readonly members?: readonly SidebarGroupMemberItem[] | undefined;
  readonly remote?:
    | {
        readonly hostId: string;
        readonly displayName: string;
        readonly state?: string | undefined;
        readonly color?: string | undefined;
      }
    | undefined;
  /**
   * True while the room has group messages newer than the user's read cursor and is not
   * selected (same rule as the Group Chat sidebar row). Absent when the source has no cursor.
   */
  readonly hasUnreadMessages?: boolean | undefined;
}

/** Loading / remote-failure status for the Group Chats sidebar section. */
export interface SidebarGroupListStatus {
  readonly loading: boolean;
  readonly listError: boolean;
  readonly failedHostIds: readonly string[];
}

/** Expansion wiring supplied by ui-workspace when a Group Chat expands its member delegation tree. */
export interface SidebarGroupMemberExpand {
  readonly expanded: boolean;
  readonly hasMembers: boolean;
  readonly roving?: boolean | undefined;
  readonly onToggle: () => void;
}

/** Owner share for the collapsible Group Chats sidebar section between Pinned and Workspaces. */
export interface SidebarGroupSectionOwnerProps {
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly rowKey: string;
  readonly roomIds?: readonly string[] | undefined;
  readonly showHost?: boolean | undefined;
  readonly allowCreate?: boolean | undefined;
  /** Remote host IDs currently in scope (`undefined` means all remote hosts are in scope). */
  readonly scopedRemoteHostIds?: readonly string[] | undefined;
  /** Wrap a Group Chat row in ui-workspace's shared delegation tree (`ThreadTreeRows`). */
  readonly renderGroupBranch?:
    | ((
        roomId: string,
        renderHeader: (memberExpand: SidebarGroupMemberExpand) => ReactNode,
      ) => ReactNode)
    | undefined;
}

/** Owner share for a single Group Chat row rendered inside Pinned or Recent. */
export interface SidebarGroupRowOwnerProps {
  readonly roomId: string;
  readonly rowKey: string;
  readonly placement: "pinned" | "recent";
  readonly showHost?: boolean | undefined;
  readonly memberExpand?: SidebarGroupMemberExpand | undefined;
}

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface SlotMap {
    /** Directory-flow hole under the conversation empty-state picker (declared by the WorkspacePicker entry). */
    "conversation.hero.workspace.directoryFlow": {
      kind: "single";
      scope: "root";
      owner: DirectoryFlowOwnerProps;
    };
    /** Directory-flow hole under the sidebar browsing region (declared by the WorkspaceBrowser entry). */
    "sidebar.workspaces.directoryFlow": {
      kind: "single";
      scope: "root";
      owner: DirectoryFlowOwnerProps;
    };
    /** Same per-session identity presentation, owned by the separate horizontal shortcuts entry. */
    "workspace.recent.shortcut.identity": {
      kind: "list";
      scope: "root";
      owner: SessionRowScheduleOwnerProps;
    };
    /** Persistent identity decoration, independent of transient activity and available on archived rows. */
    "sidebar.session.row.identity": {
      kind: "list";
      scope: "root";
      owner: SessionRowScheduleOwnerProps;
    };
    /** Compact inline prefix rendered between the row identity cell and the session title. */
    "sidebar.session.row.titlePrefix": {
      kind: "list";
      scope: "root";
      owner: SessionRowScheduleOwnerProps;
    };
    /**
     * Idle-only ambient decoration in the leading identity cell. Pending
     * interaction, activity and completion reminders suppress this seat, but
     * their own marker renders in the trailing time cell, never over identity.
     * Archived rows retain identity but do not mount this ambient decoration.
     */
    "sidebar.session.row.leading": {
      kind: "list";
      scope: "root";
      owner: SessionRowScheduleOwnerProps;
    };
    /**
     * Section of the Session row's hover card or phone details view between
     * its relative time and trailing status line. Mounted while that surface is open.
     */
    "sidebar.session.row.hover": {
      kind: "list";
      scope: "root";
      owner: SessionRowScheduleOwnerProps;
    };
    /**
     * The rows of one Session's "..." menu. ui-workspace registers the shipped
     * rows here — `pin` (100), `move-to-project` (140), `move-to-section` (150),
     * `remove-from-section` (155), `move-section-up` (160), `move-section-down`
     * (165), `rename` (200), `mark-as-unread` (250), `mark-children-as-read`
     * (260), `fork` (300), `copy-session-link` (350), `copy-working-directory`
     * (360), `archive` (400), `delete` (500) — plus other packages' entries
     * (ui-codexhost adds detach, split-pane, new-window, copy-markdown, and
     * reference-draft rows). Use a package-namespaced `id`; reusing a shipped
     * id at another `priority` shadows that row. Each entry renders one
     * `role="menuitem"` row (the shipped rows use ui-primitives'
     * `MenuItemButton`, which adds the host styling and `separatorBefore`),
     * decides its own visibility from its own state, and dismisses the menu
     * through the injected `useMenuOpenState` hook after acting; the list's
     * keyboard walk and focus return read the DOM, so any such button joins
     * them. Labels come from the contributing package's locale namespace.
     *
     * The owner renders these entries in the style-A layout: built-in ids are
     * grouped into submenus ("Open with": `codexhost.open-in-split-pane`,
     * `codexhost.open-in-new-window`; "Move to":
     * `codexhost.detach-thread-parent`, `move-to-project`, `move-to-section`,
     * `remove-from-section`, `move-section-up`, `move-section-down`; "Copy &
     * reference": `copy-session-link`, `codexhost.copy-conversation-markdown`,
     * `copy-working-directory`, then `codexhost.reference-current-draft` after a
     * hairline), plain rows for the core and lifecycle groups, and every entry
     * whose id is not in a built-in group as a top-level row in ascending
     * `order` between the secondary groups and archive/delete. Each group still
     * dispatches its members through this slot, so an entry returning null is
     * omitted: a submenu with one visible entry flattens to that row, and one
     * with none disappears with its separator.
     * @example
     * return {
     *   inject: ['slots'],
     *   apply(ctx) {
     *     const copyLabel = 'Copy Session ID' // Localize in the contributing package.
     *     ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
     *       { name: 'sidebar.workspaces.session.menu.item', id: 'copy-session-id', order: 500 },
     *       ({ sessionId, useMenuOpenState }) => {
     *         const [, setMenuOpen] = useMenuOpenState()
     *         return React.createElement(
     *           'button',
     *           { type: 'button', role: 'menuitem', onClick: () => { setMenuOpen(false); void navigator.clipboard.writeText(sessionId) } },
     *           copyLabel,
     *         )
     *       },
     *     ))
     *   },
     * }
     */
    "sidebar.workspaces.session.menu.item": {
      kind: "list";
      scope: "root";
      owner: SessionMenuOwnerProps;
      hookContext: MenuOpenState;
      inject: {
        hooks: {
          menuOpenState: SlotHookFactory<"sidebar.workspaces.session.menu.item", UseMenuOpenState>;
          shortcuts: HostObservable<readonly ShortcutCatalogEntry[]>;
        };
      };
    };
    /**
     * The hover buttons at the end of one Session row, in ascending `order`,
     * after the "..." menu trigger. ui-workspace registers `archive` (100) and
     * `pin` (200) here. An entry renders one icon button (or nothing, when its
     * action does not apply to the row) and owns the action it performs. Clicks
     * inside the strip stay in the strip, so the button needs no propagation
     * handling to keep the row from opening.
     */
    "sidebar.workspaces.session.row.action": {
      kind: "list";
      scope: "root";
      owner: SessionRowOwnerProps;
    };
    /** Collapsible Group Chats sidebar section between Pinned and Workspaces. */
    "sidebar.workspaces.groups.section": {
      kind: "single";
      scope: "root";
      owner: SidebarGroupSectionOwnerProps;
    };
    /** Single Group Chat row projected into Pinned or interleaved into Recent. */
    "sidebar.workspaces.groups.row": {
      kind: "single";
      scope: "root";
      owner: SidebarGroupRowOwnerProps;
    };
  }
}

/** The two directory-flow holes; a flow package's client half registers its one component into both. */
export type DirectoryFlowSlotName =
  "conversation.hero.workspace.directoryFlow" | "sidebar.workspaces.directoryFlow";

/**
 * Directory-picking share both trigger surfaces consume. Occupancy rides the
 * inject face's reserved `hooks` compartment: the renderer binds the source
 * into the `useDirectoryFlow` selector hook, so an empty hole hides the
 * "Add workspace…" entry reactively and the surface withdraws an open
 * flow whose occupant unloaded mid-interaction (nobody is left to cancel).
 */
export type DirectoryPickingInjected = {
  hooks: {
    /** True while this surface's directory-flow hole is occupied. */
    directoryFlow: HostObservable<boolean>;
  };
};

/** Component-side view of the picking share: the bound occupancy selector hook. */
export type DirectoryPickingHooks = PropsHooks<DirectoryPickingInjected["hooks"]>;

/** Optional modifier intent when opening a sidebar session row. */
export interface SessionOpenOptions {
  /** Open the session side-by-side in a right split pane when eligible (Alt/Option+Click). */
  readonly split?: boolean;
}

/**
 * Browser-private injected share (arrives via the register inject factory).
 * Data reads use the global framework hooks; these are the Host actions the
 * browsing region drives.
 */
export type WorkspaceBrowserInjected = {
  setThreadTreeCollapseStyle: (style: ThreadTreeCollapseStyle) => Promise<boolean>;
  hooks: DirectoryPickingInjected["hooks"] & {
    workspacePreferences: HostObservable<ConfigFormSnapshot<WorkspacePreferences>>;
    /**
     * Fixed Host facts, reached through a hook rather than injected as values:
     * the renderer memoizes an entry's inject result for the registration's
     * lifetime, so facts read there would freeze at whatever the first render
     * saw. Select the field the surface needs (`info => info.home`).
     */
    hostInfo: HostObservable<RemoteHostFacts>;
    workspaceShortcuts: HostObservable<WorkspaceShortcutState>;
    shortcuts: HostObservable<readonly ShortcutCatalogEntry[]>;
    /** Local, non-draft, non-subagent, harness-backed session IDs eligible for custom sections. */
    nativeThreads: HostObservable<ReadonlySet<SessionId>>;
    /** Session IDs that currently have an in-flight custom section move request. */
    movingSectionSessions: HostObservable<ReadonlySet<SessionId>>;
    /** Active Group Chat rooms projected into Pinned and Recent sidebar sections. */
    groupRooms: HostObservable<readonly SidebarGroupRoomItem[]>;
    /** Loading / remote-failure status for Group Chat listing. */
    groupListStatus: HostObservable<SidebarGroupListStatus>;
    /** Active sidebar host & workspace scope filter state. */
    hostScopeFilter: HostObservable<HostScopeFilterState>;
    /** Current asynchronous session-open resolution progress or error state. */
    sessionOpening: HostObservable<SessionOpeningState>;
  };
  /** Persist and publish a host & workspace scope filter update. */
  setHostScopeFilter: (
    next: HostScopeFilterState | ((prev: HostScopeFilterState) => HostScopeFilterState),
  ) => void;
  /** Open the browser search and focus its input. */
  requestSearch: () => void;
  /** Request the existing directory picker. */
  requestAddWorkspace: () => void;
  /** Consume the directory-picker opening request. */
  closeAddWorkspace: () => void;
  /** Publish directory interaction occupancy for command availability. */
  setDirectoryBusy: (busy: boolean) => void;
  /** Dismiss the shortcut's fork-failure notification. */
  dismissForkError: () => void;
  /**
   * Start a New Session in a Workspace: reuse-or-create its blank session and
   * open it; without an explicit workspace, inherit the current Session
   * Workspace, then the recent Workspace, or clear into the New Session view.
   */
  startSession: (workspaceId?: WorkspaceId, options?: { readonly sectionId?: string }) => void;
  /** Copy the source Host's exact directory path without opening its Workspace or Session. */
  copyWorkingDirectory: (cwd: string) => void;
  copyProjectLink: (workspaceId: WorkspaceId) => void;
  /** Open a registered local Workspace root directory in the Host file manager. */
  openWorkspaceDirectory?: ((workspaceId: WorkspaceId, path?: string) => void) | undefined;
  /** Open a Session or split pane; report when the Session still needs asynchronous resolution. */
  open: (sessionId: SessionId, options?: SessionOpenOptions) => "pending" | void;
  /** Open a Group Chat member (or delegated) Thread while preserving source-group return context. */
  openGroupMemberThread?: ((roomId: string, threadId: SessionId) => void) | undefined;
  /** Read-only single-slot speculative prewarm for pointerdown/hover. */
  prewarmSession?: ((sessionId: SessionId) => void) | undefined;
  /** Cancel any active speculative prewarm lease (e.g. on dragstart). */
  cancelPrewarmSession?: (() => void) | undefined;
  /** Acknowledge unread completion reminders for the given Sessions without opening them. */
  markCompletionsRead?: ((sessionIds: Iterable<SessionId>) => void) | undefined;
  /** Advance the Group Chat read cursor for the given rooms without opening them. */
  markGroupRoomsRead?: ((roomIds: readonly string[]) => void) | undefined;
  /**
   * Search current visible conversation messages. The Host fixes the result
   * bound; `hasMore` means the query needs narrowing.
   */
  searchSessions: (
    query: string,
    signal: AbortSignal,
  ) => Promise<{ items: readonly SessionSearchResultItem[]; hasMore: boolean }>;
  /** Refresh only the list head without reopening the current conversation. */
  refreshSessions: () => void;
  /**
   * Explicitly load older official catalog pages; never drains a project. For a local Workspace
   * the read goes on until it reaches one of that Workspace's Sessions or the catalog ends.
   */
  loadMoreSessions: (workspaceId?: WorkspaceId) => void;
  /** Explicitly load one bounded batch of unloaded descendants under an expanded parent Session. */
  loadMoreChildren?: ((parentSessionId: SessionId, limit?: number) => void) | undefined;
  /** Maximum number of merged rows rendered for one search. */
  searchResultLimit: number;
  /** Open the Session rename dialog; row actions and keyboard commands raise this request. */
  requestSessionRename: (sessionId: SessionId, currentTitle: string) => void;
  /** Tell the user an archived row cannot be opened (a click on it). */
  notifyArchivedNotOpenable: () => void;
  /** Pin or unpin a Workspace in the shared sidebar projection. */
  setWorkspacePinned?: ((workspaceId: WorkspaceId, pinned: boolean) => Promise<void>) | undefined;
  reorderPinnedSession?:
    ((request: WorkspaceReorderPinnedSessionRequest) => Promise<void>) | undefined;
  /** Move a local Codex project into a native sidebar section, or back to Workspaces. */
  moveWorkspaceToSection?:
    | ((
        workspaceId: WorkspaceId,
        sectionId: string | null,
        beforeWorkspaceId?: WorkspaceId | null,
      ) => Promise<void>)
    | undefined;
  /** Rename a Host Workspace (rejects on name conflict; resolves on durability). */
  renameWorkspace: (workspaceId: WorkspaceId, title: string) => Promise<void>;
  /** Delete only a Host Workspace registration; directory and Session logs remain. */
  deleteWorkspace: (workspaceId: WorkspaceId) => Promise<void>;
  /**
   * Reorder a Workspace in the durable registry display order.
   * Omitted anchor appends to the end.
   */
  insertWorkspaceBefore: (
    workspaceId: WorkspaceId,
    beforeWorkspaceId?: WorkspaceId,
  ) => Promise<void>;
  /** Remove a Session from the registry-global archived set (the search results' restore button). */
  unarchiveSession: (sessionId: SessionId) => Promise<void>;
  /** Adopt a picked host directory as a real Workspace before targeting a Session. */
  createWorkspace: (input: { path: string }) => Promise<WorkspaceView>;
  requestManageThreadSection?: (request: ThreadSectionManageRequest) => void;
  /** Move a session into, within, or out of a custom section under a per-session in-flight lock. */
  moveSessionToSection?: (payload: SectionMovePayload) => Promise<SectionMoveOutcome>;
  /** Move a Thread into a local Codex project (dropping its row on the project); failures raise a notice. */
  moveSessionToProject?: (sessionId: SessionId, workspaceId: WorkspaceId) => void;
  /** Attach a local Session under a target parent Session via sidebar drag-and-drop. */
  attachSessionToParent?: (sessionId: SessionId, parentSessionId: SessionId) => Promise<boolean>;
  /** Publish the sidebar's active Host/Workspace-filtered session IDs for row menu actions. */
  setScopedSessionIds?: (ids: ReadonlySet<SessionId> | null) => void;
};

/** The browser's declared viewing store handle, shared with the row actions that write view state. */
export type WorkspaceViewStoreHandle = ReturnType<typeof createWorkspaceViewStore>;

/** Props of one shipped row-menu entry: owner share + locale seat + the entry's own injected share. */
export type SessionMenuItemProps<Injected extends object = object> =
  PropsRuntime<"sidebar.workspaces.session.menu.item"> &
    PropsLocale<"workspace"> &
    InjectFace<Injected>;

/** Props of one shipped row hover button: owner share + locale seat + the entry's own injected share. */
export type SessionRowActionProps<Injected extends object = object> =
  PropsRuntime<"sidebar.workspaces.session.row.action"> &
    PropsLocale<"workspace"> &
    InjectFace<Injected>;

/** One transient Workspace notice rendered by the overlay toast entry. */
export type RowToast =
  | { kind: "archived" | "stoppedAndArchived"; sessionId: SessionId; failedChildren?: number }
  | { kind: "deleted"; failedChildren?: number }
  | { kind: "archiveFailed"; message: string }
  | { kind: "unarchiveFailed"; message: string }
  | { kind: "deleteFailed"; message: string }
  | { kind: "pinFailed"; message: string }
  | { kind: "pinReorderFailed" }
  | { kind: "unpinFailed"; message: string }
  | { kind: "archivedNotOpenable" }
  | { kind: "defaultWorkspaceFailed" }
  | { kind: "projectLinkCopied" }
  | { kind: "projectLinkCopyFailed" }
  | { kind: "sessionLinkCopied" }
  | { kind: "sessionLinkCopyFailed" }
  | { kind: "workingDirectoryCopied" }
  | { kind: "workingDirectoryCopyFailed" }
  | { kind: "openWorkspaceDirectoryFailed"; reason: "missing" | "unavailable" | "failed" }
  | { kind: "sectionSyncPending" }
  | { kind: "sectionCreatedHidden"; name: string; reason: EmptySectionHiddenReason }
  /**
   * An explicit New Session request that failed. `message` is untranslated:
   * a Host refusal as `code: message` — the stable code stays in the copy so
   * a report can be searched by it — and any other failure's own message.
   */
  | { kind: "createFailed"; message: string }
  | { kind: "folderOpenFailed"; folder: string; message: string }
  | { kind: "forkFailed"; message: string }
  | { kind: "recentVisitsStorageFailed" }
  | { kind: "sectionMoveUnknown" }
  | { kind: "sectionMoveFailed"; message: string }
  | { kind: "threadAttached" }
  | {
      kind: "threadAttachFailed";
      reason: "cycle" | "peerForbidden" | "unsupported" | "failed";
    }
  | {
      kind: "projectMoveFailed";
      /** See ProjectMoveError; `unknown` means the section write was not confirmed. */
      stage: "unavailable" | "assign" | "section" | "unknown";
      message: string;
    };

/** The notice on display; `seq` keys remounts so a repeated notice restarts its hold. */
export type RowToastState = RowToast & { seq: number };

/**
 * Pin action share (menu row and hover button). The callbacks carry the whole
 * behavior: the Host call, fronting the Session in its saved orders after a
 * pin, and the failure notice. The hooks are the registry-global sets as
 * Sets, so a row reads its own membership with one lookup.
 */
export interface PinSessionInjected {
  hooks: {
    /** Pinned Session ids. */
    pinned: HostObservable<ReadonlySet<SessionId>>;
    /** Archived Session ids (pin does not apply to an archived row). */
    archived: HostObservable<ReadonlySet<SessionId>>;
  };
  /** Pin a Session; on success it leads its accounts' saved orders, on failure the notice says so. */
  pinSession: (sessionId: SessionId) => void;
  /** Unpin a Session; saved positions stay as they are. */
  unpinSession: (sessionId: SessionId) => void;
}

/**
 * Archive action share (menu row and hover button). The callbacks carry the
 * whole behavior: the Host call, the notice a success raises, the
 * stop-and-archive confirmation a Host refusal for running work raises, and
 * the diagnostics for any other rejection.
 */
export interface ArchiveSessionInjected {
  hooks: {
    /** Archived Session ids. */
    archived: HostObservable<ReadonlySet<SessionId>>;
  };
  /**
   * Archive a Session into the registry-global set: the row keeps its
   * account position and shows per the archived filter; archiving the
   * current session clears the selection into the New Session view state.
   * A Session with running work is not archived by this call: the Host's
   * refusal opens the stop-and-archive confirmation instead.
   */
  archiveSession: (sessionId: SessionId) => void;
  /** Remove a Session from the registry-global archived set. */
  unarchiveSession: (sessionId: SessionId) => void;
}

export interface ArchiveChildrenRequest {
  sessionId: SessionId;
  title: string;
  children: readonly { id: SessionId; title: string }[];
}

export interface ArchiveChildrenInjected {
  hooks: { archiveChildrenRequest: HostObservable<ArchiveChildrenRequest | null> };
  dismiss: () => void;
  choose: (request: ArchiveChildrenRequest, includeChildren: boolean) => void;
}

/** Delete action share (menu row): opens the delete confirmation dialog. */
export interface DeleteSessionInjected {
  requestSessionDelete: (sessionId: SessionId) => void;
}

/** A Session delete confirmation request, optionally including display-tree descendants. */
export interface DeleteSessionRequest {
  sessionId: SessionId;
  title: string;
  running: boolean;
  children: readonly { id: SessionId; title: string; running: boolean }[];
}

/** Delete confirmation dialog share. */
export interface DeleteSessionDialogInjected {
  hooks: { deleteRequest: HostObservable<DeleteSessionRequest | null> };
  dismiss: () => void;
  deleteSession: (
    request: DeleteSessionRequest,
    includeChildren: boolean,
    confirmed?: readonly WebSessionSideChat[],
  ) => Promise<WebSessionSideChat[]>;
}

/**
 * A stop-and-archive confirmation the archive action asked for: the Host
 * refused the plain archive because this work still runs.
 */
export interface SessionArchiveConfirmRequest {
  /** Session to stop and archive. */
  sessionId: SessionId;
  /** The row's display title, named in the dialog. */
  displayTitle: string;
  /** What the Host reported running, in family order. */
  activity: readonly SessionActivity[];
  /** Running display-tree members, including the selected parent when active. */
  runningThreads?: readonly { id: string; title: string }[];
  children?: readonly SessionId[];
}

/**
 * Stop-and-archive dialog share: the pending confirmation, its settlement,
 * and the archive hop that asks the Host to stop the work first.
 */
export interface SessionArchiveConfirmInjected {
  hooks: {
    /** The confirmation asked for, until the dialog consumes or cancels it. */
    archiveRequest: HostObservable<SessionArchiveConfirmRequest | null>;
  };
  /** Consume or cancel the pending confirmation. */
  settleSessionArchive: () => void;
  /**
   * Archive a Session after the Host stops its running work; resolves once
   * the archive set is durable (the stops settle in the background) and
   * raises the stopped-and-archived notice.
   */
  stopAndArchiveSession: (sessionId: SessionId, children?: readonly SessionId[]) => Promise<void>;
}

/** Clipboard action uses list metadata only. */
export interface CopySessionLinkInjected {
  copySessionLink: (sessionId: SessionId) => void;
}

/** Shared clipboard action for Workspace and Session directory menus. */
export interface CopyWorkingDirectoryInjected {
  copyWorkingDirectory: (cwd: string) => void;
}

/** A menu-local action bound to its source and the draft that was current on opening. */
export interface SessionDraftReference extends HostObservable<boolean> {
  /** Synchronous, single-use insertion; false must not close the drawer or announce success. */
  insert(): boolean;
}

export interface ReferenceSessionInjected {
  /** Product-owned eligibility and structured insertion; must not navigate or acquire history. */
  prepareDraftReference(sessionId: SessionId): SessionDraftReference | undefined;
}

/** Manual unread action for an unarchived Session outside the main view. */
export interface MarkSessionUnreadInjected {
  hooks: { archived: HostObservable<ReadonlySet<SessionId>> };
  markCompletionUnread: (sessionId: SessionId) => void;
}

/** Fork action share. */
export interface ForkSessionInjected {
  /** Fork a Session at its last completed turn; the child arrives through the Host list. */
  forkSession: (sessionId: SessionId) => void;
}

/** Rename action share: the row only raises the request; the dialog entry answers it. */
export interface RenameSessionInjected {
  /** Ask for the rename dialog, seeded with the row's current title. */
  requestSessionRename: (sessionId: SessionId, currentTitle: string) => void;
}

/** A Session rename the rename action asked for; the dialog entry opens on it. */
export interface SessionRenameTarget {
  /** Session to rename. */
  sessionId: SessionId;
  /** Title the dialog seeds its draft from. */
  currentTitle: string;
}

/** Rename dialog share: the pending request, its settlement, and the rename hop the dialog confirms with. */
export interface SessionRenameDialogInjected {
  hooks: {
    /** The rename asked for, until the dialog consumes or cancels it. */
    renameRequest: HostObservable<SessionRenameTarget | null>;
  };
  /** Consume or cancel the pending request. */
  settleSessionRename: () => void;
  /** Rename a Session (explicit user title; resolves on host acceptance). */
  renameSession: (sessionId: SessionId, title: string) => Promise<void>;
}

/** Row toast share: the notice on display, its dismissal, and the two actions the archived notice offers. */
export interface RowToastInjected {
  hooks: {
    /** The notice on display, or none. */
    toast: HostObservable<RowToastState | null>;
  };
  /** Take the notice down. */
  dismissToast: () => void;
  /** Undo an archive from its notice. */
  undoArchive: (sessionId: SessionId) => void;
  /** Switch the archived filter to "show" so the archived row is back in view. */
  showArchived: () => void;
  /** Switch host scope and/or archived filter back so a newly created section becomes visible. */
  revealCreatedSection: (reason: EmptySectionHiddenReason) => void;
}

/** Props of the rename dialog entry in `shell.overlay`. */
export type SessionRenameDialogProps = PropsRuntime<"shell.overlay"> &
  PropsLocale<"workspace"> &
  Omit<SessionRenameDialogInjected, "hooks"> &
  PropsHooks<SessionRenameDialogInjected["hooks"]>;

/** Props of the stop-and-archive dialog entry in `shell.overlay`. */
export type SessionArchiveConfirmProps = PropsRuntime<"shell.overlay"> &
  PropsLocale<"workspace"> &
  Omit<SessionArchiveConfirmInjected, "hooks"> &
  PropsHooks<SessionArchiveConfirmInjected["hooks"]>;

/** Props of the delete-session dialog entry in `shell.overlay`. */
export type DeleteSessionDialogProps = PropsRuntime<"shell.overlay"> &
  PropsLocale<"workspace"> &
  Omit<DeleteSessionDialogInjected, "hooks"> &
  PropsHooks<DeleteSessionDialogInjected["hooks"]>;

/**
 * Props of the row toast entry in `shell.overlay`. The declared viewing store
 * carries the archived filter; the archived notice omits its filter action
 * when archived rows are already visible.
 */
export type RowToastProps = PropsRuntime<"shell.overlay"> &
  PropsLocale<"workspace"> &
  PropsStore<WorkspaceViewStoreHandle> &
  Omit<RowToastInjected, "hooks"> &
  PropsHooks<RowToastInjected["hooks"]>;

/** Full browser props: shell owner share + viewing store + injected actions + the locale seat. */
export type WorkspaceBrowserProps = PropsRuntime<"sidebar.workspaces"> &
  PropsRenderSlots<
    | "sidebar.workspaces.directoryFlow"
    | "sidebar.workspaces.session.menu.item"
    | "sidebar.workspaces.session.row.action"
    | "sidebar.workspaces.groups.section"
    | "sidebar.workspaces.groups.row"
    | "sidebar.session.row.identity"
    | "sidebar.session.row.titlePrefix"
    | "sidebar.session.row.leading"
    | "sidebar.session.row.hover"
  > &
  PropsStore<WorkspaceViewStoreHandle> &
  Omit<WorkspaceBrowserInjected, "hooks"> &
  PropsHooks<WorkspaceBrowserInjected["hooks"]> &
  PropsLocale<"workspace">;

/**
 * Picker-private injected share. Pick semantics remain in the owner's onPick
 * callback; this callback creates only the real Host Workspace. A type alias
 * supplies the implicit index signature required by the registry.
 */
export type WorkspacePickerInjected = DirectoryPickingInjected & {
  /** Adopt a picked host directory as a real Workspace before targeting a Session. */
  createWorkspace: (input: { path: string }) => Promise<WorkspaceView>;
};

/**
 * Full picker props: the owner share plus the creation callback and the
 * locale seat. The two picker holes (blank-session hero / New-Session view)
 * share one owner currency, so one composed type serves both registrations.
 */
export type WorkspacePickerProps = PropsRuntime<"conversation.hero.workspace"> &
  PropsRenderSlots<"conversation.hero.workspace.directoryFlow"> &
  Omit<WorkspacePickerInjected, "hooks"> &
  PropsHooks<WorkspacePickerInjected["hooks"]> &
  PropsLocale<"workspace">;
