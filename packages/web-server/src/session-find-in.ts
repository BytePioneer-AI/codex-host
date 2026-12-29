import { REMOTE_PEER_HOST_ID_PREFIX } from "@codexhost/shared-contracts";
import { ChThreadHistory } from "./ch-thread-history.ts";
import { threadRecencyMs } from "./ch-thread-time.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import type { ChThread, ChThreadView } from "./ch-thread-view.ts";
import type { WebGroupsSidebarVisibility } from "./group-sidebar-visibility.ts";
import { guardHiddenDirectSessionLookup } from "./related-threads-relation.ts";
import {
  findInSessionEvents,
  foldSearchText,
  type SessionFindInResult,
  type SessionMessageSearchIndex,
} from "./session-message-search.ts";
import { requestOf } from "./store.ts";
import { RpcError } from "./transport.ts";

export interface LocalSessionSearchContext {
  readonly projectSessions?: ReadonlySet<string> | undefined;
  readonly isClosed: () => boolean;
  readonly messageSearch: SessionMessageSearchIndex;
  readonly fullyIndexedSessions: Set<string>;
  readonly rows: ReadonlyMap<string, ChThread>;
  readonly isIndexableMainThread: (row: ChThread) => boolean;
  readonly getHiddenGroupVisibility: () => Promise<WebGroupsSidebarVisibility | undefined>;
  readonly currentHiddenGroupVisibility: () => WebGroupsSidebarVisibility | undefined;
  readonly localArchivedSessionIds: () => Iterable<string>;
  readonly fullScanConfirmed: () => boolean;
}

export interface LocalSessionFindInContext {
  readonly isClosed: () => boolean;
  readonly messageSearch: SessionMessageSearchIndex;
  readonly fullyIndexedSessions: Set<string>;
  readonly indexingSessions: Map<string, Promise<void>>;
  readonly getDraft: (sessionId: string) => { canonicalId?: string } | undefined;
  readonly resolveId: (sessionId: string) => string;
  readonly getHiddenGroupVisibility: () => Promise<WebGroupsSidebarVisibility | undefined>;
  readonly getRow: (id: string) => ChThread | undefined;
  readonly hasRow: (id: string) => boolean;
  readonly readAndCacheThread: (id: string) => Promise<ChThread>;
  readonly isIndexableMainThread: (row: ChThread) => boolean;
  readonly getLoadedView: (id: string) => ChThreadHistory | undefined;
  readonly loadView: (id: string) => Promise<ChThreadHistory>;
  readonly syncMessageSearch: (
    view: ChThreadHistory,
    options?: { readonly recordEmptySource?: boolean },
  ) => boolean;
}

export interface RemoteSessionEntryLike {
  readonly identity: { readonly hostId: string; readonly threadId: string };
  readonly row: ChThread;
  readonly view?: ChThreadHistory | ChThreadView;
  readonly reading?: Promise<unknown>;
}

export interface RemoteSessionDraftLike {
  readonly id: string;
  readonly canonicalId?: string;
  readonly target: { readonly hostId: string };
  readonly lastUsed: number;
}

export interface RemoteSessionFindInContext {
  readonly isHiddenGroupSession: (threadId: string) => boolean;
  readonly getEntry: (threadId: string) => RemoteSessionEntryLike | undefined;
  readonly trackPageRead: <T>(
    id: string,
    view: ChThreadHistory,
    load: () => Promise<T>,
  ) => Promise<T>;
}

export interface RemoteSessionSearchContext<
  TDraft extends RemoteSessionDraftLike = RemoteSessionDraftLike,
> {
  readonly entries: ReadonlyMap<string, RemoteSessionEntryLike>;
  readonly drafts: Iterable<TDraft>;
  readonly draftSummaryTitle: (draft: TDraft) => unknown;
}

type SessionSearchItemPayload =
  | {
      sessionId: string;
      snippet: string;
      role: "user" | "assistant";
      messageId?: string;
      seq?: number;
      matchKind: "message";
      sessionTitle?: string;
      archived?: boolean;
      updatedAt?: number;
    }
  | { sessionId: string; snippet: string };

export async function searchLocalSessions(
  ctx: LocalSessionSearchContext,
  args: Record<string, unknown>,
): Promise<{ items: SessionSearchItemPayload[]; hasMore: boolean }> {
  const req = requestOf<{ query?: unknown; scope?: unknown }>(args);
  const rawQuery = typeof req.query === "string" ? req.query : "";
  const messagesOnly = req.scope === "messages";
  const limit = 20;
  const hiddenVisibility = await ctx.getHiddenGroupVisibility();
  if (hiddenVisibility?.stale) return { items: [], hasMore: false };
  const archivedIds = new Set(ctx.localArchivedSessionIds());
  const fullScanConfirmed = ctx.fullScanConfirmed();
  const ghostIds = new Set<string>();

  const messageHits: SessionSearchItemPayload[] = [];
  let messageHasMore = false;

  if (rawQuery.trim().length > 0) {
    const fts = ctx.messageSearch.search(rawQuery, {
      limit,
      sessionIds: ctx.projectSessions,
      allowSession: (sessionId) => {
        if (ctx.projectSessions && !ctx.projectSessions.has(sessionId)) return false;
        if (hiddenVisibility?.hiddenIds.has(sessionId) === true) return false;
        const row = ctx.rows.get(sessionId);
        if (row !== undefined) {
          return ctx.isIndexableMainThread(row);
        }
        if (fullScanConfirmed && !archivedIds.has(sessionId)) {
          return false;
        }
        return true;
      },
      onRejectedSession: (sessionId) => {
        // Out-of-project hits still belong in the shared index.
        if (ctx.projectSessions && !ctx.projectSessions.has(sessionId)) return;
        if (hiddenVisibility?.hiddenIds.has(sessionId) === true) {
          ghostIds.add(sessionId);
          return;
        }
        const row = ctx.rows.get(sessionId);
        if (row !== undefined) {
          if (!ctx.isIndexableMainThread(row)) ghostIds.add(sessionId);
          return;
        }
        if (fullScanConfirmed && !archivedIds.has(sessionId)) {
          ghostIds.add(sessionId);
        }
      },
    });
    messageHasMore = fts.hasMore;
    for (const hit of fts.items) {
      const row = ctx.rows.get(hit.sessionId);
      const sessionTitle = row !== undefined ? threadListTitle(row) : hit.sessionTitle;
      const archived =
        (row !== undefined ? row.archived === true : hit.archived === true) ||
        archivedIds.has(hit.sessionId);
      const updatedAt = row !== undefined ? threadRecencyMs(row) : hit.updatedAt;
      messageHits.push({
        sessionId: hit.sessionId,
        snippet: hit.snippet,
        role: hit.role,
        ...(hit.messageId !== undefined ? { messageId: hit.messageId } : {}),
        ...(hit.seq !== undefined ? { seq: hit.seq } : {}),
        matchKind: "message",
        ...(messagesOnly
          ? {
              ...(sessionTitle !== undefined ? { sessionTitle } : {}),
              archived,
              ...(updatedAt !== undefined ? { updatedAt } : {}),
            }
          : {}),
      });
    }
    if (ghostIds.size > 0) {
      queueMicrotask(() => {
        if (ctx.isClosed()) return;
        const current = ctx.currentHiddenGroupVisibility();
        for (const ghostId of ghostIds) {
          // A visibility change can revoke the rejection before this cleanup runs.
          if (
            hiddenVisibility?.hiddenIds.has(ghostId) &&
            (current?.stale || !current?.hiddenIds.has(ghostId))
          ) {
            continue;
          }
          ctx.fullyIndexedSessions.delete(ghostId);
          ctx.messageSearch.deleteSession(ghostId);
        }
      });
    }
  }

  if (messagesOnly) {
    return {
      items: messageHits,
      hasMore: messageHasMore,
    };
  }

  const needle = rawQuery.toLowerCase();
  const titleHits: SessionSearchItemPayload[] = [];
  const titleSeen = new Set<string>();
  for (const row of ctx.rows.values()) {
    if (ctx.projectSessions && !ctx.projectSessions.has(row.id)) continue;
    if (hiddenVisibility?.hiddenIds.has(row.id) || !ctx.isIndexableMainThread(row)) continue;
    const snippet = threadListTitle(row);
    if (snippet.toLowerCase().includes(needle)) {
      titleSeen.add(row.id);
      titleHits.push({ sessionId: row.id, snippet });
    }
  }
  const combined = [...titleHits, ...messageHits.filter((item) => !titleSeen.has(item.sessionId))];
  return {
    items: combined.slice(0, limit),
    hasMore: messageHasMore || combined.length > limit,
  };
}

/**
 * Index a single session's complete history on demand without cold-scanning any other session.
 * Concurrent calls for the same session share one in-flight indexing promise.
 */
async function ensureLocalSessionFullyIndexed(
  ctx: LocalSessionFindInContext,
  id: string,
  options: { readonly requireLoadedFullView?: boolean } = {},
): Promise<void> {
  if (ctx.isClosed()) return;
  const requireLoadedFullView = options.requireLoadedFullView === true;
  if (ctx.fullyIndexedSessions.has(id)) {
    if (ctx.messageSearch.isSessionFullyIndexed(id)) {
      const loaded = ctx.getLoadedView(id);
      if (loaded?.isLoaded && !loaded.hasMoreHistory) {
        if (!ctx.syncMessageSearch(loaded, { recordEmptySource: true })) {
          throw new RpcError(
            "session/find-incomplete",
            "Session message search index could not be updated.",
          );
        }
        return;
      }
      if (!requireLoadedFullView) {
        return;
      }
    } else {
      ctx.fullyIndexedSessions.delete(id);
    }
  }
  const inFlight = ctx.indexingSessions.get(id);
  if (inFlight !== undefined) {
    await inFlight;
    if (!requireLoadedFullView) return;
    const loadedAfter = ctx.getLoadedView(id);
    if (loadedAfter?.isLoaded && !loadedAfter.hasMoreHistory) return;
  }

  const run = (async () => {
    const existingView = ctx.getLoadedView(id);
    const view = existingView?.isLoaded ? existingView : await ctx.loadView(id);
    const isLive = (): boolean =>
      !ctx.isClosed() && ctx.hasRow(id) && ctx.getLoadedView(id) === view;
    if (!isLive()) return;

    const MAX_ON_DEMAND_INDEX_PAGES = 500;
    let pages = 0;
    while (view.hasMoreHistory && pages < MAX_ON_DEMAND_INDEX_PAGES) {
      if (!isLive()) return;
      try {
        await view.loadOlder();
      } catch (error) {
        if (!isLive()) return;
        throw error;
      }
      pages += 1;
    }
    if (!isLive()) return;
    if (view.hasMoreHistory) {
      ctx.syncMessageSearch(view);
      throw new RpcError(
        "session/find-incomplete",
        "Session history exceeded the on-demand search pagination limit.",
      );
    }
    const synced = ctx.syncMessageSearch(view, { recordEmptySource: true });
    if (!synced || !ctx.messageSearch.isSessionFullyIndexed(id)) {
      throw new RpcError(
        "session/find-incomplete",
        "Session message search index could not be persisted.",
      );
    }
  })().finally(() => {
    if (ctx.indexingSessions.get(id) === run) {
      ctx.indexingSessions.delete(id);
    }
  });
  ctx.indexingSessions.set(id, run);
  await run;
}

async function requireVisibleSession(ctx: LocalSessionFindInContext, id: string): Promise<void> {
  const visibility = await ctx.getHiddenGroupVisibility();
  if (visibility?.hiddenIds.has(id) === true) {
    throw new RpcError("session/not-found", "Session is not available.");
  }
  if (visibility?.stale) {
    throw new RpcError("session/find-unavailable", "Group visibility is still being refreshed.");
  }
}

export async function findInLocalSession(
  ctx: LocalSessionFindInContext,
  args: Record<string, unknown>,
): Promise<SessionFindInResult> {
  const req = requestOf<{ sessionId?: unknown; query?: unknown }>(args);
  if (typeof req.sessionId !== "string" || req.sessionId.trim().length === 0) {
    throw new RpcError("session/find-invalid", "sessionId must be a non-empty string.");
  }
  if (typeof req.query !== "string") {
    throw new RpcError("session/find-invalid", "query must be a string.");
  }
  const draft = ctx.getDraft(req.sessionId);
  if (draft && !draft.canonicalId) {
    return { items: [], totalMatches: 0 };
  }
  const id = ctx.resolveId(req.sessionId);
  if (id.startsWith("draft-")) {
    throw new RpcError("session/not-found", "Draft Session is no longer available.");
  }
  await requireVisibleSession(ctx, id);
  const row = ctx.getRow(id);
  if (row === undefined) {
    const thread = await ctx.readAndCacheThread(id);
    guardHiddenDirectSessionLookup(thread);
    if (!ctx.isIndexableMainThread(thread)) {
      throw new RpcError("session/not-found", "Session is not available.");
    }
    await requireVisibleSession(ctx, id);
  } else {
    guardHiddenDirectSessionLookup(row);
    if (!ctx.isIndexableMainThread(row)) {
      throw new RpcError("session/not-found", "Session is not available.");
    }
  }
  if (req.query.trim().length === 0) {
    return { items: [], totalMatches: 0 };
  }
  const alreadyLoaded = ctx.getLoadedView(id);
  if (alreadyLoaded?.isLoaded && !alreadyLoaded.hasMoreHistory) {
    ctx.syncMessageSearch(alreadyLoaded, { recordEmptySource: true });
    return findInSessionEvents(alreadyLoaded.log.events, req.query);
  }
  const hasTruncated = ctx.messageSearch.sessionHasTruncatedMessages(id);
  await ensureLocalSessionFullyIndexed(ctx, id, { requireLoadedFullView: hasTruncated });
  // Membership can change while history loads, so the first check cannot authorize these matches.
  await requireVisibleSession(ctx, id);
  const fullView = ctx.getLoadedView(id);
  if (fullView?.isLoaded && !fullView.hasMoreHistory) {
    return findInSessionEvents(fullView.log.events, req.query);
  }
  return ctx.messageSearch.findInSession(id, req.query);
}

export async function findInRemoteSession(
  ctx: RemoteSessionFindInContext,
  id: string,
  request: Record<string, unknown>,
  draft: { readonly canonicalId?: string } | undefined,
): Promise<SessionFindInResult> {
  const query = typeof request.query === "string" ? request.query : "";
  const needle = foldSearchText(query);
  if (needle.length === 0 || (draft && !draft.canonicalId)) {
    return { items: [], totalMatches: 0 };
  }
  const threadId = draft?.canonicalId ?? id;
  if (ctx.isHiddenGroupSession(threadId)) {
    throw new RpcError("session/not-found", "Session is not available.");
  }
  let entry = ctx.getEntry(threadId);
  if (!entry?.view && entry?.reading) {
    await entry.reading.catch(() => undefined);
    entry = ctx.getEntry(threadId);
  }
  if (!entry?.view) {
    throw new RpcError(
      "session/find-unavailable",
      "Remote session history is not available for full-text search.",
    );
  }
  if (entry.view instanceof ChThreadHistory) {
    const remoteView = entry.view;
    const MAX_REMOTE_FIND_PAGES = 500;
    let pages = 0;
    while (remoteView.hasMoreHistory && pages < MAX_REMOTE_FIND_PAGES) {
      if (ctx.getEntry(threadId) !== entry) {
        throw new RpcError("session/find-unavailable", "Remote session changed during search.");
      }
      await ctx.trackPageRead(threadId, remoteView, () => remoteView.loadOlder());
      pages += 1;
    }
    if (remoteView.hasMoreHistory) {
      throw new RpcError(
        "session/find-incomplete",
        "Remote session history exceeded the on-demand search pagination limit.",
      );
    }
  }
  return findInSessionEvents(entry.view.log.events, query);
}

export async function searchRemoteSessions<TDraft extends RemoteSessionDraftLike>(
  ctx: RemoteSessionSearchContext<TDraft>,
  args: Record<string, unknown>,
  next: () => Promise<unknown>,
): Promise<{
  items: Array<{ sessionId: string; snippet: string; [key: string]: unknown }>;
  hasMore: boolean;
}> {
  type SearchItem = { sessionId: string; snippet: string; [key: string]: unknown };
  const req = requestOf<{ query?: unknown; hostId?: unknown; scope?: unknown }>(args);
  const rawQuery = req.query;
  const rawHostId = typeof req.hostId === "string" ? req.hostId.trim() : "";
  const rawScope = typeof req.scope === "string" ? req.scope.trim() : "";
  const needle = typeof rawQuery === "string" ? rawQuery.toLowerCase() : "";
  const limit = 20;

  if (rawScope === "messages") {
    if (rawHostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      return { items: [], hasMore: false };
    }
    const local = (await next()) as { items?: SearchItem[]; hasMore?: boolean };
    const localItems = Array.isArray(local?.items) ? local.items : [];
    return {
      items: localItems.slice(0, limit),
      hasMore: local?.hasMore === true || localItems.length > limit,
    };
  }

  if (rawHostId === "local") {
    const local = (await next()) as { items?: SearchItem[]; hasMore?: boolean };
    const localItems = Array.isArray(local?.items) ? local.items : [];
    return {
      items: localItems.slice(0, limit),
      hasMore: local?.hasMore === true || localItems.length > limit,
    };
  }

  const remoteHostFilter = rawHostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) ? rawHostId : undefined;
  const local =
    remoteHostFilter === undefined
      ? ((await next()) as { items?: SearchItem[]; hasMore?: boolean })
      : undefined;
  const localItems = Array.isArray(local?.items) ? local.items : [];
  const localHasMore = local?.hasMore === true;
  const seen = new Set(localItems.map((item) => item.sessionId));
  const remoteMatches: Array<{ sessionId: string; snippet: string; updatedAt: number }> = [];
  for (const [id, entry] of ctx.entries) {
    if (seen.has(id)) continue;
    if (remoteHostFilter !== undefined && entry.identity.hostId !== remoteHostFilter) continue;
    const snippet = threadListTitle({ ...entry.row, id: entry.identity.threadId });
    if (snippet.toLowerCase().includes(needle)) {
      remoteMatches.push({ sessionId: id, snippet, updatedAt: threadRecencyMs(entry.row) });
    }
  }
  for (const draft of ctx.drafts) {
    if (draft.canonicalId || seen.has(draft.id)) continue;
    if (remoteHostFilter !== undefined && draft.target.hostId !== remoteHostFilter) continue;
    const title = ctx.draftSummaryTitle(draft);
    if (typeof title === "string" && title.trim() && title.toLowerCase().includes(needle)) {
      remoteMatches.push({ sessionId: draft.id, snippet: title, updatedAt: draft.lastUsed });
    }
  }
  remoteMatches.sort((a, b) => b.updatedAt - a.updatedAt);
  if (remoteHostFilter !== undefined) {
    return {
      items: remoteMatches
        .slice(0, limit)
        .map(({ sessionId, snippet }) => ({ sessionId, snippet })),
      hasMore: remoteMatches.length > limit,
    };
  }
  if (localItems.length + remoteMatches.length <= limit) {
    return {
      items: [
        ...localItems,
        ...remoteMatches.map(({ sessionId, snippet }) => ({ sessionId, snippet })),
      ],
      hasMore: localHasMore,
    };
  }
  const minRemoteQuota = Math.min(remoteMatches.length, Math.floor(limit / 2));
  const maxLocalQuota = limit - minRemoteQuota;
  const localMessageCount = localItems.filter((item) => item.matchKind === "message").length;
  const localQuota = Math.min(
    localItems.length,
    maxLocalQuota,
    Math.max(
      Math.min(localMessageCount, maxLocalQuota),
      Math.floor(limit / 2),
      limit - remoteMatches.length,
    ),
  );
  const remoteQuota = Math.min(remoteMatches.length, limit - localQuota);
  return {
    items: [
      ...localItems.slice(0, localQuota),
      ...remoteMatches
        .slice(0, remoteQuota)
        .map(({ sessionId, snippet }) => ({ sessionId, snippet })),
    ],
    hasMore: true,
  };
}
