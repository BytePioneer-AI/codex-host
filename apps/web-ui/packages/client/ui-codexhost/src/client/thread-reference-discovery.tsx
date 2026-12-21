/** Search the shared Thread catalog and insert the same reference as sidebar drag. */
import type { Context } from "@deepseek-ai/cordis";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  THREAD_REFERENCE_SOURCE,
  threadReferenceInsert,
  threadReferenceOf,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import type {
  InputTriggerCandidate,
  InputTriggerPick,
} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import {
  RoleAvatar,
  RoleBadgeGlyph,
  subscribeRoleAvatars,
  type IconProps,
  type RoleAvatarIdentity,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { harnessAgentIcon } from "./harness-discovery.tsx";
import {
  ThreadReferenceIndexCache,
  matchesChildThreadQuery,
  matchesGeneralThreadQuery,
  type IndexedThreadReference,
} from "./thread-reference-index.ts";

export const CHILD_THREAD_REFERENCE_SOURCE = "codexhost-child-thread";
export const EMPTY_QUERY_CHILD_THREAD_LIMIT = 8;
const EMPTY_QUERY_THREAD_LIMIT = 5;
/** Maximum matching Threads rendered for non-empty queries to bound menu DOM size. */
export const NON_EMPTY_QUERY_THREAD_LIMIT = 25;
const CHILD_THREAD_LOAD_PAGE_SIZE = 50;
const MAX_EMPTY_QUERY_CHILD_LOAD_PAGES = 3;
const MAX_SEARCH_CHILD_LOAD_PAGES = 20;
const MAX_CHILD_ICON_CACHE_ENTRIES = 256;

type ChildIconComponent = Exclude<InputTriggerCandidate["icon"], string | undefined>;
const childRoleIconCache = new Map<string, ChildIconComponent>();
const CHILD_ROLE_AVATAR_SIZE = 24;

function childRoleMentionIcon(
  role: Pick<RoleAvatarIdentity, "avatar" | "accentColor">,
  hostId?: string,
  hostOnline?: boolean,
): ChildIconComponent {
  const key = `${role.avatar}\0${role.accentColor}\0${hostId ?? ""}\0${hostOnline === false ? "0" : "1"}`;
  const cached = childRoleIconCache.get(key);
  if (cached !== undefined) return cached;
  if (childRoleIconCache.size >= MAX_CHILD_ICON_CACHE_ENTRIES) {
    childRoleIconCache.clear();
  }
  const ChildRoleAvatarIcon: ChildIconComponent = (_props: IconProps) => (
    <RoleAvatar
      avatar={role.avatar}
      accentColor={role.accentColor}
      hostId={hostId}
      hostOnline={hostOnline}
      size={CHILD_ROLE_AVATAR_SIZE}
      fallback={<RoleBadgeGlyph size={16} />}
    />
  );
  childRoleIconCache.set(key, ChildRoleAvatarIcon);
  return ChildRoleAvatarIcon;
}

type ChildStatus = "waiting" | "running" | "idle";

function statusRank(status: ChildStatus): number {
  if (status === "waiting") return 2;
  if (status === "running") return 1;
  return 0;
}

interface ChildEpochLoadState {
  revision: number | null;
  emptyPagesUsed: number;
  searchPagesUsed: number;
  stalled: boolean;
}

export function supportsThreadReferences(ctx: Context, id: SessionId): boolean {
  const row = ctx.sessions.list.getSnapshot().byId[id];
  return (
    row !== undefined &&
    ctx.sessions.subagentAddress(id) === undefined &&
    (threadReferenceOf(row) !== undefined ||
      (row.blank && row.projectionValues?.harnessIdentity != null))
  );
}

export function registerThreadReferenceDiscovery(ctx: Context): void {
  const t = ctx.locale.bind("codexhostImport");
  const openings = new WeakMap<object, Promise<void>>();
  const childLoadStates = new WeakMap<object, Map<SessionId, ChildEpochLoadState>>();
  const epochRowOrder = new WeakMap<object, Map<SessionId, Map<SessionId, number>>>();
  const cache = new ThreadReferenceIndexCache();
  const supported = (id: SessionId) => supportsThreadReferences(ctx, id);

  // `uiSession` is not in ui-codexhost's top-level `inject` list; read it via `ctx.get`
  // so Cordis never throws `cannot get property "uiSession" without inject`.
  const sessionStatusOf = () => ctx.get("uiSession")?.sessionStatus;

  const childStatusOf = (entry: IndexedThreadReference): ChildStatus => {
    const live = sessionStatusOf()?.getSnapshot().get(entry.id);
    const pendingKind = live?.pendingInteraction?.kind;
    if (pendingKind === "approval" || pendingKind === "plan-review" || pendingKind === "question") {
      return "waiting";
    }
    return (live?.running ?? entry.running) ? "running" : "idle";
  };

  const childIconOf = (entry: IndexedThreadReference): InputTriggerCandidate["icon"] => {
    const remoteHostId = entry.hostId !== "local" ? entry.hostId : undefined;
    if (entry.roleAvatar !== undefined) {
      return childRoleMentionIcon(entry.roleAvatar, remoteHostId, entry.remoteHostOnline);
    }
    if (entry.harnessId !== undefined) {
      return harnessAgentIcon(entry.harnessId, remoteHostId);
    }
    return "session";
  };

  const ensureRefresh = (
    epoch: object | undefined,
  ): {
    readonly promise: Promise<void>;
    readonly startedFresh: boolean;
  } => {
    let refresh = epoch === undefined ? undefined : openings.get(epoch);
    const startedFresh = refresh === undefined;
    if (refresh === undefined) {
      refresh = ctx.sessions.refresh();
      if (epoch !== undefined) openings.set(epoch, refresh);
    }
    return { promise: refresh, startedFresh };
  };

  const expectedDescendantCountOf = (sessionId: SessionId, list: SessionListState): number => {
    const count = list.byId[sessionId]?.projectionValues?.threadTreeDescendantCount;
    return typeof count === "number" && count > 0 ? count : 0;
  };

  const loadedDescendantCountOf = (sessionId: SessionId): number => {
    const list = ctx.sessions.list.getSnapshot();
    const workspaces = ctx.workspaces.list.getSnapshot();
    return cache.descendantsOf(sessionId, list, workspaces).items.length;
  };

  const hasMoreChildrenToLoad = (sessionId: SessionId): boolean => {
    const list = ctx.sessions.list.getSnapshot();
    const expected = expectedDescendantCountOf(sessionId, list);
    if (expected === 0) return false;
    const historyState = list.parentChildrenHistory?.[sessionId];
    if (historyState === "done" || historyState === "retry") return false;
    return loadedDescendantCountOf(sessionId) < expected;
  };

  const epochOrderOf = (
    epoch: object | undefined,
    sessionId: SessionId,
  ): Map<SessionId, number> | undefined => {
    if (epoch === undefined) return undefined;
    let bySession = epochRowOrder.get(epoch);
    if (bySession === undefined) {
      bySession = new Map();
      epochRowOrder.set(epoch, bySession);
    }
    let order = bySession.get(sessionId);
    if (order === undefined) {
      order = new Map();
      bySession.set(sessionId, order);
    }
    return order;
  };

  const ensureChildrenLoaded = (
    epoch: object | undefined,
    sessionId: SessionId,
    query: string,
    signal: AbortSignal,
    singlePage: boolean,
  ): Promise<void> | undefined => {
    if (ctx.sessions.loadMoreChildren === undefined) return undefined;
    const initial = ctx.sessions.list.getSnapshot();
    const revKey = initial.headRefreshRevision ?? null;
    let state: ChildEpochLoadState;
    if (epoch !== undefined) {
      let perSession = childLoadStates.get(epoch);
      if (perSession === undefined) {
        perSession = new Map();
        childLoadStates.set(epoch, perSession);
      }
      const existing = perSession.get(sessionId);
      if (existing !== undefined) {
        state = existing;
      } else {
        state = { revision: revKey, emptyPagesUsed: 0, searchPagesUsed: 0, stalled: false };
        perSession.set(sessionId, state);
      }
    } else {
      state = { revision: revKey, emptyPagesUsed: 0, searchPagesUsed: 0, stalled: false };
    }
    if (state.revision !== revKey) {
      state.revision = revKey;
      state.emptyPagesUsed = 0;
      state.searchPagesUsed = 0;
      state.stalled = false;
    }

    const isSearch = query.length > 0;
    const maxPages = isSearch ? MAX_SEARCH_CHILD_LOAD_PAGES : MAX_EMPTY_QUERY_CHILD_LOAD_PAGES;
    const pagesUsed = () => (isSearch ? state.searchPagesUsed : state.emptyPagesUsed);
    const initialHistory = initial.parentChildrenHistory?.[sessionId];
    if (singlePage && initialHistory === "loading") {
      // A page is already in flight; when it updates `ctx.sessions.list`, an open menu
      // will re-enter `candidates()` and decide whether to request another page.
      return undefined;
    }
    if (
      state.stalled ||
      (initialHistory !== "loading" && pagesUsed() >= maxPages) ||
      !hasMoreChildrenToLoad(sessionId)
    ) {
      return undefined;
    }
    if (isSearch) {
      const workspaces = ctx.workspaces.list.getSnapshot();
      const matchedCount = cache
        .descendantsOf(sessionId, initial, workspaces)
        .items.filter(({ entry }) => matchesChildThreadQuery(entry, query)).length;
      if (matchedCount >= NON_EMPTY_QUERY_THREAD_LIMIT) return undefined;
    }

    return (async () => {
      while (!signal.aborted && !state.stalled && hasMoreChildrenToLoad(sessionId)) {
        const before = ctx.sessions.list.getSnapshot();
        const beforeRev = before.headRefreshRevision ?? null;
        if (state.revision !== beforeRev) {
          state.revision = beforeRev;
          state.emptyPagesUsed = 0;
          state.searchPagesUsed = 0;
          state.stalled = false;
        }
        const historyBefore = before.parentChildrenHistory?.[sessionId];
        const joiningInFlight = historyBefore === "loading";
        if (!joiningInFlight && pagesUsed() >= maxPages) return;
        if (isSearch) {
          const workspaces = ctx.workspaces.list.getSnapshot();
          const matchedCount = cache
            .descendantsOf(sessionId, before, workspaces)
            .items.filter(({ entry }) => matchesChildThreadQuery(entry, query)).length;
          if (matchedCount >= NON_EMPTY_QUERY_THREAD_LIMIT) return;
        }
        const descendantsBefore = loadedDescendantCountOf(sessionId);
        if (!joiningInFlight) {
          if (isSearch) state.searchPagesUsed += 1;
          else state.emptyPagesUsed += 1;
        }
        // Preserve `ctx.sessions` as receiver: ClientSessions.loadMoreChildren reads `this.manager`.
        await ctx.sessions.loadMoreChildren?.(sessionId, CHILD_THREAD_LOAD_PAGE_SIZE);
        if (signal.aborted) return;
        const after = ctx.sessions.list.getSnapshot();
        const historyState = after.parentChildrenHistory?.[sessionId];
        if (historyState === "done" || historyState === "retry") return;
        const afterRev = after.headRefreshRevision ?? null;
        // A concurrent head refresh resets parentChildrenHistory and aborts an in-flight child
        // page without populating children; reset the epoch budget for the new revision and retry.
        if (afterRev !== beforeRev) {
          state.revision = afterRev;
          state.emptyPagesUsed = 0;
          state.searchPagesUsed = 0;
          state.stalled = false;
          if (singlePage) return;
          continue;
        }
        if (loadedDescendantCountOf(sessionId) <= descendantsBefore) {
          state.stalled = true;
          return;
        }
        // When `candidates()` already returned immediate rows, `InputTriggerController`
        // drops this request's `AbortController` on settle. Stop after one page so closing
        // the menu or changing the query never leaves a detached pagination loop running;
        // while the menu stays open, `subscribeCandidates` drives any subsequent page.
        if (singlePage) return;
      }
    })();
  };

  const pickThreadReference = (pick: InputTriggerPick) => {
    const id = pick.candidate.value as SessionId | undefined;
    if (id === undefined) return "handled" as const;
    const list = ctx.sessions.list.getSnapshot();
    const row = !list.ids.includes(id) ? undefined : list.byId[id];
    const reference = row === undefined ? undefined : threadReferenceOf(row);
    if (
      !supported(pick.session.sessionId) ||
      reference === undefined ||
      id === pick.session.sessionId ||
      ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(id)
    )
      return "handled" as const;
    return { insert: threadReferenceInsert(reference) };
  };

  const subscribeCommon = (listener: () => void, includeStatus: boolean) => {
    const sessionsOff = ctx.sessions.list.subscribe(listener);
    const workspacesOff = ctx.workspaces.list.subscribe(listener);
    const avatarsOff = subscribeRoleAvatars(listener);
    const statusOff = includeStatus ? sessionStatusOf()?.subscribe(listener) : undefined;
    return () => {
      sessionsOff();
      workspacesOff();
      avatarsOff();
      statusOff?.();
    };
  };

  ctx.effect(
    () =>
      ctx.inputTriggers.registerSource({
        trigger: "@",
        aliases: ["#"],
        name: CHILD_THREAD_REFERENCE_SOURCE,
        launcher: "command",
        launcherOrder: 20,
        order: 2,
        showGroupTitle: false,
        codec: { clipboardText: (ref) => ref, serialize: async (ref) => ref },
        subscribeCandidates: (_, listener) => subscribeCommon(listener, true),
        candidates: async ({ sessionId }, req) => {
          if (!supported(sessionId)) return [];
          const query = req.query.trim().toLowerCase();
          const buildChildRows = (): InputTriggerCandidate[] => {
            const list = ctx.sessions.list.getSnapshot();
            const workspaces = ctx.workspaces.list.getSnapshot();
            const { items } = cache.descendantsOf(sessionId, list, workspaces);
            if (items.length === 0) return [];
            const limit =
              query === "" ? EMPTY_QUERY_CHILD_THREAD_LIMIT : NON_EMPTY_QUERY_THREAD_LIMIT;
            const matched = items
              .filter(({ entry }) => matchesChildThreadQuery(entry, query))
              .map((item) => ({ ...item, status: childStatusOf(item.entry) }));
            const stableOrder = epochOrderOf(req.menuEpoch, sessionId);
            matched.sort((a, b) => {
              // Always keep shallower descendants (direct children) ahead of deeper ones
              // even when additional direct children arrive on later pages; within the same
              // depth, keep relative row order stable across live status updates.
              const depthDiff = a.depth - b.depth;
              if (depthDiff !== 0) return depthDiff;
              const aOrder = stableOrder?.get(a.entry.id);
              const bOrder = stableOrder?.get(b.entry.id);
              if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder;
              if (aOrder !== undefined) return -1;
              if (bOrder !== undefined) return 1;
              return (
                statusRank(b.status) - statusRank(a.status) ||
                b.entry.updatedAt - a.entry.updatedAt ||
                a.entry.threadId.localeCompare(b.entry.threadId)
              );
            });
            if (stableOrder !== undefined) {
              for (let i = 0; i < matched.length && i < limit; i += 1) {
                const item = matched[i]!;
                if (!stableOrder.has(item.entry.id)) {
                  stableOrder.set(item.entry.id, stableOrder.size);
                }
              }
            }
            const section = t("discovery.childSessions");
            const rows: InputTriggerCandidate[] = [];
            for (const { entry, status, parentTitle } of matched) {
              const statusLabel =
                status === "waiting"
                  ? t("discovery.childWaiting")
                  : status === "running"
                    ? t("discovery.childRunning")
                    : undefined;
              const roleLabel =
                entry.roleName !== undefined && entry.roleName !== entry.title
                  ? entry.roleName
                  : undefined;
              const descParts: string[] = [];
              if (roleLabel !== undefined) descParts.push(roleLabel);
              if (statusLabel !== undefined) descParts.push(statusLabel);
              if (
                descParts.length === 0 &&
                parentTitle !== undefined &&
                parentTitle !== entry.title
              ) {
                descParts.push(parentTitle);
              }
              const description = descParts.length > 0 ? descParts.join(" · ") : undefined;
              const hint =
                entry.harnessName !== undefined &&
                entry.harnessName !== entry.title &&
                entry.harnessName !== description
                  ? entry.harnessName
                  : undefined;
              rows.push({
                name: entry.id,
                label: entry.title,
                value: entry.id,
                showAlias: false,
                section,
                icon: childIconOf(entry),
                ...(description !== undefined ? { description } : {}),
                ...(hint !== undefined ? { hint } : {}),
              });
              if (rows.length >= limit) break;
            }
            return rows;
          };

          const immediate = buildChildRows();
          if (immediate.length > 0) {
            const loadNextPage = ensureChildrenLoaded(
              req.menuEpoch,
              sessionId,
              query,
              req.signal,
              true,
            );
            if (loadNextPage !== undefined) void loadNextPage.catch(() => undefined);
            return immediate;
          }
          const loadChildren = ensureChildrenLoaded(
            req.menuEpoch,
            sessionId,
            query,
            req.signal,
            false,
          );
          if (loadChildren === undefined) return [];
          await loadChildren.catch(() => undefined);
          req.signal.throwIfAborted();
          if (!supported(sessionId)) return [];
          return buildChildRows();
        },
        onPick: pickThreadReference,
      }),
    "ui-codexhost: Child thread reference discovery",
  );

  ctx.effect(
    () =>
      ctx.inputTriggers.registerSource({
        trigger: "@",
        aliases: ["#"],
        name: THREAD_REFERENCE_SOURCE,
        launcher: "command",
        order: 25,
        showGroupTitle: false,
        codec: { clipboardText: (ref) => ref, serialize: async (ref) => ref },
        subscribeCandidates: (_, listener) => subscribeCommon(listener, false),
        candidates: async ({ sessionId }, req) => {
          if (!supported(sessionId)) return [];
          // A query refinement shares one full catalog refresh, without opening any history.
          const { promise: refresh, startedFresh } = ensureRefresh(req.menuEpoch);
          const buildRows = () => {
            const list = ctx.sessions.list.getSnapshot();
            const workspaces = ctx.workspaces.list.getSnapshot();
            const { entries } = cache.indexOf(list, workspaces);
            const { ids: childIds } = cache.descendantsOf(sessionId, list, workspaces);
            const query = req.query.trim().toLowerCase();
            const limit = query === "" ? EMPTY_QUERY_THREAD_LIMIT : NON_EMPTY_QUERY_THREAD_LIMIT;
            const section = t("discovery.sessions");
            const rows: InputTriggerCandidate[] = [];
            for (const entry of entries) {
              if (entry.id === sessionId || childIds.has(entry.id)) continue;
              if (!matchesGeneralThreadQuery(entry, query)) continue;
              rows.push({
                name: entry.id,
                label: entry.title,
                value: entry.id,
                showAlias: false,
                section,
                description: entry.workspace,
                icon: "session" as const,
              });
              if (rows.length >= limit) break;
            }
            return rows;
          };
          const immediate = buildRows();
          if (immediate.length > 0) {
            if (startedFresh) void refresh.catch(() => undefined);
            return immediate;
          }
          await refresh;
          req.signal.throwIfAborted();
          if (!supported(sessionId)) return [];
          return buildRows();
        },
        onPick: pickThreadReference,
      }),
    "ui-codexhost: Thread reference discovery",
  );
}
