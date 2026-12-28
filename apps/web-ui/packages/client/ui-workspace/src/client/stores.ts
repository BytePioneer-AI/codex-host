/**
 * The workspace browser's viewing store, persisted across reloads. Module level
 * exports the factory only (a module-level handle would pin the store identity
 * across plugin reloads); register() receives the factory and the browser
 * derives its PropsStore share from the return type.
 */
import { defineStore, type EngineStoreHandle } from "@deepseek-ai/dsh-client-store";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { reconcileManualOrder, type ArchivedFilter, type SessionRowState } from "./tree.ts";

/** Sidebar sections above the tree: they fold independently of the tree's own groups. */
export const PINNED_SECTION_KEY = "pinned";
export const GROUPS_SECTION_KEY = "groups";
export const WORKSPACES_SECTION_KEY = "workspaces";

/** Session order: saved manual positions or current recency. */
export type SessionOrderBy = "manual" | "updated";
/** Project order: manual section order, or latest Thread activity first. */
export type ProjectOrderBy = "default" | "activity";

/** Workspace browser viewing state persisted across surface remounts and reloads. */
type WorkspaceViewState = {
  orderBy: SessionOrderBy;
  /** Project order inside every sidebar section; absent in views persisted before this option. */
  projectOrderBy?: ProjectOrderBy;
  /** Limit Recents to sessions outside a workspace. Older views show all sessions. */
  unassignedRecentsOnly?: boolean;
  /** Explicit group expansion keyed by Workspace identity. */
  groupExpansion: Record<string, boolean>;
  /** Thread IDs in this browser only; absent entries are collapsed. */
  threadExpansion?: Record<string, boolean>;
  /**
   * Section folds above the tree, keyed by section. A missing entry shows the
   * section, which also covers views persisted before sections could fold.
   */
  sectionExpansion?: Record<string, boolean>;
  /** Saved manual root order per Workspace group. */
  sessionOrderByAccount: Record<string, string[]>;
  /** Archived-row visibility for the current page; page startup resets it to 'default'. */
  archivedFilter?: ArchivedFilter;
  /** Browser-local top-level sidebar block order; unknown/deleted keys are pruned on read. */
  sectionOrder?: string[];
};

/**
 * Read one section's fold state.
 * @param expansion - persisted section folds, when the view carries them.
 * @param key - section key.
 * @returns whether the section shows its rows.
 */
export function sectionExpanded(
  expansion: Readonly<Record<string, boolean>> | undefined,
  key: string,
): boolean {
  return expansion?.[key] ?? true;
}

type SessionOrderSource = {
  members: Readonly<Record<string, readonly SessionId[]>>;
  summaries: SessionListState["byId"];
  rowState: Pick<SessionRowState, "pinnedSessionIds" | "archivedSessionIds">;
};

/**
 * Annotation twin of the actions literal below (the export needs a declared
 * return type); drift fails assignability at the defineStore call.
 */
type WorkspaceViewActions = {
  setOrderBy: (
    draft: WorkspaceViewState,
    mode: SessionOrderBy,
    initialOrders: Readonly<Record<string, readonly string[]>>,
    source: SessionOrderSource,
  ) => void;
  setProjectOrderBy: (draft: WorkspaceViewState, mode: ProjectOrderBy) => void;
  setUnassignedRecentsOnly: (draft: WorkspaceViewState, only: boolean) => void;
  setGroupExpanded: (draft: WorkspaceViewState, key: string, expanded: boolean) => void;
  setSectionOrder: (draft: WorkspaceViewState, order: readonly string[]) => void;
  setThreadsExpanded: (
    draft: WorkspaceViewState,
    ids: readonly string[],
    expanded: boolean,
  ) => void;
  setSectionExpanded: (draft: WorkspaceViewState, key: string, expanded: boolean) => void;
  retainAccountKeys: (draft: WorkspaceViewState, workspaceKeys: readonly string[]) => void;
  syncSessionOrders: (
    draft: WorkspaceViewState,
    orders: Readonly<Record<string, readonly string[]>>,
    source: SessionOrderSource,
  ) => void;
  setSessionOrder: (
    draft: WorkspaceViewState,
    accountKey: string,
    order: readonly string[],
    initialOrders: Readonly<Record<string, readonly string[]>>,
    source: SessionOrderSource,
  ) => void;
  pinSessionOrder: (
    draft: WorkspaceViewState,
    sessionId: string,
    accountKeys: readonly string[],
    source: SessionOrderSource,
  ) => void;
  setArchivedFilter: (draft: WorkspaceViewState, filter: ArchivedFilter) => void;
};

/** Preserve unresolved saved slots across scoped lists, without rendering or discovering them. */
function copySessionOrders(
  orders: Readonly<Record<string, readonly string[]>>,
  saved: Readonly<Record<string, readonly string[]>>,
  source: SessionOrderSource,
): Record<string, string[]> {
  const known = new Map(Object.entries(source.summaries));
  const accounts = new Map<string, string>();
  for (const [key, members] of Object.entries(source.members)) {
    for (const id of members) accounts.set(id, key);
  }
  return Object.fromEntries(
    Object.entries(orders).map(([key, order]) => {
      const retained = [...order];
      const first = order[0] === undefined ? undefined : known.get(order[0]);
      // The selected blank remains first when its first prompt ends blank pinning.
      let insertion = first?.blank && (first.retainedBy.mainView ?? 0) > 0 ? 1 : 0;
      for (const id of saved[key] ?? []) {
        const index = retained.indexOf(id);
        if (index !== -1) insertion = index + 1;
        else if (!known.has(id) && (!accounts.has(id) || accounts.get(id) === key)) {
          retained.splice(insertion++, 0, id);
        }
      }
      return [key, retained];
    }),
  );
}

/**
 * Create the workspace browser viewing store handle.
 * @returns the store handle (spec + type + identity + factory in one).
 */
export function createWorkspaceViewStore(): EngineStoreHandle<
  WorkspaceViewState,
  WorkspaceViewActions
> {
  return defineStore({
    init: (): WorkspaceViewState => ({
      orderBy: "updated",
      projectOrderBy: "default",
      unassignedRecentsOnly: false,
      groupExpansion: {},
      threadExpansion: {},
      sectionExpansion: {},
      sectionOrder: [],
      sessionOrderByAccount: {},
      archivedFilter: "default",
    }),
    persist: "dsh.workspace.view.v5",
    codexProfile: {
      sharedKeys: [
        "projectOrderBy",
        "unassignedRecentsOnly",
        "sectionExpansion",
        "sectionOrder",
        "archivedFilter",
      ],
    },
    actions: {
      setOrderBy: (d, mode: SessionOrderBy, initialOrders, source) => {
        if (mode === d.orderBy) return;
        d.sessionOrderByAccount =
          mode === "manual"
            ? copySessionOrders(initialOrders, d.sessionOrderByAccount, source)
            : {};
        d.orderBy = mode;
      },
      setProjectOrderBy: (d, mode: ProjectOrderBy) => {
        d.projectOrderBy = mode;
      },
      setUnassignedRecentsOnly: (d, only: boolean) => {
        d.unassignedRecentsOnly = only;
      },
      setGroupExpanded: (d, key: string, expanded: boolean) => {
        d.groupExpansion ??= {};
        d.groupExpansion[key] = expanded;
      },
      setThreadsExpanded: (d, ids, expanded) => {
        d.threadExpansion ??= {};
        for (const id of ids) d.threadExpansion[id] = expanded;
      },
      setSectionExpanded: (d, key: string, expanded: boolean) => {
        d.sectionExpansion = { ...d.sectionExpansion, [key]: expanded };
      },
      setSectionOrder: (d, order: readonly string[]) => {
        d.sectionOrder = [...order];
      },
      retainAccountKeys: (d, workspaceKeys: readonly string[]) => {
        const retained = new Set(workspaceKeys);
        if (d.groupExpansion) {
          for (const key of Object.keys(d.groupExpansion)) {
            if (!retained.has(key)) delete d.groupExpansion[key];
          }
        }
        if (d.sessionOrderByAccount) {
          for (const key of Object.keys(d.sessionOrderByAccount)) {
            if (!retained.has(key)) delete d.sessionOrderByAccount[key];
          }
        }
        const legacy = d as WorkspaceViewState & {
          sessionUpdatedAtByAccount?: unknown;
          groupBy?: unknown;
        };
        if ("sessionUpdatedAtByAccount" in legacy) {
          delete legacy.sessionUpdatedAtByAccount;
        }
        if ("groupBy" in legacy) {
          delete legacy.groupBy;
        }
      },
      syncSessionOrders: (d, orders, source) => {
        if (d.orderBy !== "manual") return;
        const next = copySessionOrders(orders, d.sessionOrderByAccount, source);
        for (const [key, ids] of Object.entries(next)) {
          const prev = d.sessionOrderByAccount[key];
          if (
            prev !== undefined &&
            prev.length === ids.length &&
            prev.every((id, index) => id === ids[index])
          ) {
            continue;
          }
          d.sessionOrderByAccount[key] = ids;
        }
      },
      setSessionOrder: (d, accountKey, order, initialOrders, source) => {
        const orders = copySessionOrders(
          { ...initialOrders, [accountKey]: order },
          d.sessionOrderByAccount,
          source,
        );
        if (d.orderBy === "updated") d.sessionOrderByAccount = orders;
        else Object.assign(d.sessionOrderByAccount, orders);
        d.orderBy = "manual";
      },
      pinSessionOrder: (d, sessionId, accountKeys, source) => {
        const selected = new Set(accountKeys);
        const orders = copySessionOrders(
          Object.fromEntries(
            Object.entries(source.members).map(([key, members]) => [
              key,
              reconcileManualOrder(
                members,
                d.sessionOrderByAccount[key],
                source.summaries,
                source.rowState,
              ),
            ]),
          ),
          d.sessionOrderByAccount,
          source,
        );
        for (const key of selected) {
          if (orders[key] !== undefined)
            orders[key] = [sessionId, ...orders[key].filter((id) => id !== sessionId)];
        }
        // Groups absent from this scoped catalog may contain only unloaded archives.
        Object.assign(d.sessionOrderByAccount, orders);
      },
      setArchivedFilter: (d, filter: ArchivedFilter) => {
        d.archivedFilter = filter;
      },
    },
  });
}

/** The bound write set of one viewing-store instance (what the UiWorkspace service drives). */
export type WorkspaceViewStoreActions = ReturnType<
  ReturnType<typeof createWorkspaceViewStore>["create"]
>["actions"];
