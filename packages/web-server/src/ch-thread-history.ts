/** Native CH pagination feeding a disposable, backwards-extensible Web journal. */
import type { ChHostClient } from "./ch-host-client.ts";
import {
  WEB_HANDOFF_PROJECTION,
  type ClientSnapshotOptions,
  type ClientThreadSnapshot,
} from "@codexhost/shared-contracts";
import { ChThreadView, type ChThread, type ChTurn } from "./ch-thread-view.ts";

/**
 * Resolve a projected completed native Turn ID to its rendering turn number and earliest durable seq
 * using public `ChThreadView.forkTurnId` + `log.events`.
 */
export function resolveProjectedTurnAnchor(
  view: ChThreadView,
  turnId: string,
): { readonly renderTurn: number; readonly seq: number } | undefined {
  const startSeqByRenderTurn = new Map<number, number>();
  for (const event of view.log.events) {
    const data = event.data as { turn?: unknown } | undefined;
    if (typeof data?.turn !== "number") continue;
    const renderTurn = data.turn;
    if (event.type === "turn/start" || !startSeqByRenderTurn.has(renderTurn)) {
      startSeqByRenderTurn.set(renderTurn, event.seq);
    }
    if (event.type === "turn/end" && view.forkTurnId(event.seq) === turnId) {
      return { renderTurn, seq: startSeqByRenderTurn.get(renderTurn) ?? event.seq };
    }
  }
  return undefined;
}
import { threadListTitle } from "./ch-thread-title.ts";
import { ChCommandPresentation } from "./ch-command-presentation.ts";
import { ChQueueProjectionCache, type QueueEditEvaluator } from "./ch-queue-edit.ts";
import type { ProjectionListener } from "./session-log.ts";
import { RpcError } from "./transport.ts";

const PAGE_TURNS = 5;
// The Web wire protocol requires non-negative, stable rendering coordinates. Start
// its memory-only window in the middle of the safe integer range so older pages
// can prepend without renumbering visible messages, tool references or anchors.
// These are NOT native Turn numbers/cursors and are never persisted or sent to CH.
const RENDER_ORIGIN = 2 ** 40;
// Completed Turns offered to the Host as already held; its page holds five.
const KNOWN_TURNS = 16;
interface TurnsPage {
  data: ChTurn[];
  nextCursor: string | null;
}

/** A hinted first read ended without readable history; the user re-reads manually, nothing retries it. */
export const INITIAL_HISTORY_UNAVAILABLE = "host/initial-history-unavailable";
const INITIAL_HISTORY_MESSAGE =
  "Codex has not finished creating this conversation's history. Retry reading it.";
// Host unavailable / timed out: transient connectivity, not a verdict on the history.
const TRANSIENT_HOST_CODES = new Set([-32090, -32093]);

export function isInitialHistoryUnavailable(error: unknown): error is RpcError {
  return error instanceof RpcError && error.code === INITIAL_HISTORY_UNAVAILABLE;
}

function initialHistoryUnavailable(hostCode?: unknown): RpcError {
  return new RpcError(
    INITIAL_HISTORY_UNAVAILABLE,
    INITIAL_HISTORY_MESSAGE,
    typeof hostCode === "number" ? { hostCode } : {},
  );
}

/** Newest page that has no Turn yet, or only one running Turn without items. */
function isOpeningPage(snapshot: ClientThreadSnapshot): boolean {
  const { data } = snapshot.turnsPage;
  const [turn] = data;
  return (
    data.length === 0 ||
    (data.length === 1 && turn?.status === "inProgress" && turn.items.length === 0)
  );
}

function isInvalidCursorError(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  if (error.code !== "host/rejected" && error.code !== "remote/request-failed") return false;
  return (error.details as { hostCode?: unknown } | undefined)?.hostCode === -32602;
}

export class ChThreadHistory extends ChThreadView {
  private loaded = false;
  private readonly commands: ChCommandPresentation;
  private readonly queueProjection = new ChQueueProjectionCache();
  private readonly hasProjectInput: boolean;
  private readonly canEditQueueItem: QueueEditEvaluator | undefined;
  private readonly prewarmImages: ((turns: readonly ChTurn[]) => Promise<void>) | undefined;
  private readonly firstHistory: (() => ClientSnapshotOptions["nativeFirstHistory"]) | undefined;
  ownerSnapshot: ClientThreadSnapshot | undefined;
  private lastHeadReadAt = 0;
  private prefetchState: "idle" | "pending" | "done" = "idle";
  private refreshing: Promise<void> | undefined;
  private refreshGeneration = 0;
  private loadingOlder: Promise<void> | undefined;
  private readonly seenCursors = new Set<string>();
  private readonly pagination: { cursor: string | null };
  private readonly hostThreadId: string;
  private readonly overrideThreadIdentity: boolean;
  private readonly viewId: string;
  private readonly viewCwd: string;
  private readonly turnPageCursors = new Map<string, string | null>();
  /** Read-only page cache used by in-thread history search to avoid re-fetching identical older pages across keystrokes. */
  private readonly searchPageCache = new Map<string, TurnsPage>();

  constructor(
    private readonly host: ChHostClient,
    thread: ChThread,
    harnessId: string,
    onProjection: ProjectionListener,
    origin = RENDER_ORIGIN,
    projectInput?: (content: unknown[]) => unknown[],
    projectImage?: (path: string, projectionKey: string) => unknown,
    options?: {
      hostThreadId?: string;
      canEditQueueItem?: QueueEditEvaluator;
      projectText?: (text: string) => string;
      prewarmImages?: (turns: readonly ChTurn[]) => Promise<void>;
      /** Read-time first-turn hint of a just-created official Thread; see `nativeFirstHistory`. */
      firstHistory?: () => ClientSnapshotOptions["nativeFirstHistory"];
    },
  ) {
    const pagination = { cursor: null as string | null };
    super(
      { ...thread, turns: [] },
      harnessId,
      onProjection,
      origin,
      origin,
      () => pagination.cursor !== null,
      projectInput,
      projectImage,
      {
        ...(options?.projectText ? { projectText: options.projectText } : {}),
        generatedImages: harnessId === "codex" && projectImage !== undefined,
        compactToolOutputs: true,
        loadTurn: (turnId) => this.readTurn(turnId),
      },
    );
    this.pagination = pagination;
    this.hasProjectInput = projectInput !== undefined;
    this.canEditQueueItem = options?.canEditQueueItem;
    this.prewarmImages = options?.prewarmImages;
    this.firstHistory = options?.firstHistory;
    this.hostThreadId = options?.hostThreadId ?? thread.id;
    this.overrideThreadIdentity = options?.hostThreadId !== undefined;
    this.viewId = thread.id;
    this.viewCwd = thread.cwd;
    this.commands = new ChCommandPresentation(this.log);
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  get hasMoreHistory(): boolean {
    return this.pagination.cursor !== null;
  }

  private rememberPageCursors(turns: readonly ChTurn[], cursor: string | null): void {
    for (const turn of turns) this.turnPageCursors.set(turn.id, cursor);
  }

  /** Re-read one native Turn on demand when its settled tool output text was compacted from memory. */
  private async readTurn(turnId: string): Promise<ChTurn | undefined> {
    const walkFrom = async (startCursor: string | null): Promise<ChTurn | undefined> => {
      let cursor: string | null = startCursor;
      const seen = new Set<string>();
      while (true) {
        this.ensureCurrent();
        const page = await this.page(cursor);
        this.rememberPageCursors(page.data, cursor);
        const match = page.data.find((turn) => turn.id === turnId);
        if (match) return match;
        if (!page.nextCursor) return undefined;
        if (seen.has(page.nextCursor))
          throw new RpcError("host/history-invalid", "CH history cursor did not advance.");
        seen.add(page.nextCursor);
        cursor = page.nextCursor;
      }
    };
    const hint = this.turnPageCursors.get(turnId);
    if (hint !== undefined && hint !== null) {
      try {
        const page = await this.page(hint);
        this.rememberPageCursors(page.data, hint);
        const match = page.data.find((turn) => turn.id === turnId);
        if (match) return match;
      } catch (error) {
        // Fall back to walking from head when a stored cursor anchor was invalidated by history rewrite.
        if (!isInvalidCursorError(error)) throw error;
      }
    }
    return walkFrom(null);
  }

  private viewThread(thread: ChThread): ChThread {
    if (!this.overrideThreadIdentity) return thread;
    if (thread.id !== this.hostThreadId) {
      throw new RpcError("remote/read-failed", "Remote identity mismatch");
    }
    return { ...thread, id: this.viewId, cwd: this.viewCwd };
  }

  private async page(cursor: string | null): Promise<TurnsPage> {
    const result = await this.host.request<TurnsPage>("thread/turns/list", {
      threadId: this.hostThreadId,
      cursor,
      limit: PAGE_TURNS,
      sortDirection: "desc",
      itemsView: "full",
    });
    if (
      (result.nextCursor && result.nextCursor === cursor) ||
      (!result.data.length && result.nextCursor)
    )
      throw new RpcError("host/history-invalid", "CH history cursor did not advance.");
    if (new Set(result.data.map((turn) => turn.id)).size !== result.data.length)
      throw new RpcError("host/history-invalid", "CH history repeated a Turn within a page.");
    return result;
  }

  /** Invalidate in-flight history reads so reconnects/resets can issue fresh ones. */
  invalidateRefresh(): void {
    this.refreshGeneration += 1;
    this.refreshing = undefined;
    this.loadingOlder = undefined;
    this.searchPageCache.clear();
    if (this.prefetchState === "pending") this.prefetchState = "idle";
  }

  /** After a Host `reset`, the next read uses full snapshot semantics. */
  forgetKnownTurns(): void {
    for (const turn of this.thread.turns) delete turn.fingerprint;
    this.invalidateRefresh();
  }

  /** Ask the Host to replace completed Turns this window already holds with
   * placeholders, then resolve each placeholder to the held copy. A placeholder
   * this window cannot satisfy falls back to one full read; an older Host that
   * ignores the option simply returns full Turns.
   */
  private async snapshot(
    realtime: NonNullable<ChHostClient["realtime"]>,
  ): Promise<ClientThreadSnapshot> {
    let hint = this.firstHistory?.();
    if (!hint) return this.readSnapshot(realtime);
    let snapshot = await this.readFirstHistory(realtime, hint);
    // A Turn appeared while an empty first read was in flight: judge once more as `turnSeen`.
    if (hint === "new" && this.firstHistory?.() === "turnSeen" && isOpeningPage(snapshot)) {
      hint = "turnSeen";
      snapshot = await this.readFirstHistory(realtime, hint);
    }
    // Nothing is published from an opening page that contradicts a known Turn.
    // Before any send (`new`), an empty page is legal; a running Turn without items never is.
    if (isOpeningPage(snapshot) && (hint === "turnSeen" || snapshot.turnsPage.data.length > 0))
      throw initialHistoryUnavailable();
    return snapshot;
  }

  /** Only a Host rejection of the hinted read is a final verdict; connectivity errors keep their retry path. */
  private async readFirstHistory(
    realtime: NonNullable<ChHostClient["realtime"]>,
    nativeFirstHistory: NonNullable<ClientSnapshotOptions["nativeFirstHistory"]>,
  ): Promise<ClientThreadSnapshot> {
    try {
      return await this.readSnapshot(realtime, nativeFirstHistory);
    } catch (error) {
      const hostCode = (error instanceof RpcError ? error.details : undefined) as
        { hostCode?: unknown } | undefined;
      if (
        error instanceof RpcError &&
        error.code === "host/rejected" &&
        !TRANSIENT_HOST_CODES.has(hostCode?.hostCode as number)
      )
        throw initialHistoryUnavailable(hostCode?.hostCode);
      throw error;
    }
  }

  private async readSnapshot(
    realtime: NonNullable<ChHostClient["realtime"]>,
    nativeFirstHistory?: ClientSnapshotOptions["nativeFirstHistory"],
  ): Promise<ClientThreadSnapshot> {
    const held = new Map(this.thread.turns.map((turn) => [turn.id, turn]));
    const knownTurns = this.thread.turns
      .slice(-KNOWN_TURNS)
      .flatMap((turn) =>
        turn.fingerprint ? [{ id: turn.id, fingerprint: turn.fingerprint }] : [],
      );
    let snapshot = await realtime.snapshot(this.hostThreadId, {
      knownTurns,
      truncateToolOutput: true,
      acknowledgeHistory: true,
      ...(nativeFirstHistory ? { nativeFirstHistory } : {}),
    });
    const unresolved = (value: ClientThreadSnapshot) =>
      value.turnsPage.data.some(
        (turn) => turn.unchanged && held.get(turn.id)?.fingerprint !== turn.fingerprint,
      );
    if (unresolved(snapshot)) {
      // `knownTurns: []` still requests fingerprints but can never match a placeholder.
      snapshot = await realtime.snapshot(this.hostThreadId, {
        knownTurns: [],
        truncateToolOutput: true,
        acknowledgeHistory: true,
        ...(nativeFirstHistory ? { nativeFirstHistory } : {}),
      });
      if (snapshot.turnsPage.data.some((turn) => turn.unchanged))
        throw new RpcError("host/history-invalid", "CH replaced a Turn it was not asked to.");
    }
    return {
      ...snapshot,
      turnsPage: {
        ...snapshot.turnsPage,
        data: snapshot.turnsPage.data.map((turn) => (turn.unchanged ? held.get(turn.id) : turn)),
      },
    } as ClientThreadSnapshot;
  }

  /** First open reads only the newest five Turns. Later opens reuse this window;
   * a metadata probe avoids rereading unchanged idle history, even after cache TTL.
   */
  refresh(force = false): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const generation = this.refreshGeneration;
    const isStale = () => generation !== this.refreshGeneration;
    const run: Promise<void> = (async () => {
      const snapshot = this.host.realtime ? await this.snapshot(this.host.realtime) : undefined;
      if (isStale()) return;
      const { thread: rawThread } = snapshot
        ? { thread: snapshot.thread }
        : await this.host.request<{ thread: ChThread }>("thread/read", {
            threadId: this.hostThreadId,
            includeTurns: false,
          });
      if (isStale()) return;
      const thread = this.viewThread(rawThread);
      this.ensureCurrent();
      this.ownerSnapshot = snapshot;
      if (snapshot) {
        this.log.setProjection(WEB_HANDOFF_PROJECTION, snapshot.handoff ?? null);
        const readOnly = thread.canAcceptDirectInput === false;
        const allowsAttachments =
          !readOnly && !(thread.parentThreadId ?? this.thread.parentThreadId);
        const projectedQueue = this.queueProjection.project(snapshot.queue?.items ?? [], {
          ...(this.hasProjectInput
            ? { projectInput: (content) => this.projectInput(content) }
            : {}),
          ...(this.canEditQueueItem ? { canEdit: this.canEditQueueItem } : {}),
          allowsAttachments,
          readOnly,
        });
        this.log.setProjection("inbox", {
          "next-turn": projectedQueue.nextTurn,
          "next-step": [],
        });
        this.log.setProjection("queueState", {
          pausedReason: snapshot.queue?.pausedReason ?? null,
          ...(snapshot.queue && !readOnly ? { canReorder: true } : {}),
          ...(this.canEditQueueItem ? { editable: projectedQueue.editable } : {}),
        });
      }
      if (
        !snapshot &&
        !force &&
        this.loaded &&
        Date.now() - this.lastHeadReadAt < 60_000 &&
        thread.updatedAt === this.thread.updatedAt &&
        thread.status.type !== "active" &&
        this.thread.status.type !== "active"
      ) {
        Object.assign(this.thread, { ...thread, turns: this.thread.turns });
        this.log.setProjection("title", threadListTitle(thread));
        this.log.setProjection("codexhostImportSource", thread.codexhostImportSource ?? null);
        this.commands.update(undefined, this.thread.turns);
        return;
      }
      const recent = snapshot ? snapshot.turnsPage : await this.page(null);
      if (isStale()) return;
      this.rememberPageCursors(recent.data, null);
      const descending = [...recent.data];
      const newestKnown = this.thread.turns.at(-1)?.id;
      let cursor = recent.nextCursor;
      const seen = new Set<string>();
      // If multiple Turns arrived since last observation, fill the gap to the
      // loaded tail. Never silently skip Turns just because the head page is small.
      while (
        this.loaded &&
        newestKnown &&
        !descending.some((turn) => turn.id === newestKnown) &&
        cursor
      ) {
        if (seen.has(cursor))
          throw new RpcError("host/history-invalid", "CH history cursor did not advance.");
        seen.add(cursor);
        const more = await this.page(cursor);
        if (isStale()) return;
        this.rememberPageCursors(more.data, cursor);
        descending.push(...more.data);
        cursor = more.nextCursor;
      }
      if (new Set(descending.map((turn) => turn.id)).size !== descending.length)
        throw new RpcError("host/history-invalid", "CH history repeated a Turn across pages.");
      const newestIndex = newestKnown
        ? descending.findIndex((turn) => turn.id === newestKnown)
        : -1;
      const olderMismatch =
        this.loaded &&
        newestIndex >= 0 &&
        descending.slice(newestIndex + 1).some((turn, offset) => {
          const expectedIndex = this.thread.turns.length - 2 - offset;
          return expectedIndex >= 0
            ? this.thread.turns[expectedIndex]?.id !== turn.id
            : this.pagination.cursor === null;
        });
      if (this.loaded && newestKnown && (newestIndex < 0 || olderMismatch))
        throw new RpcError(
          "host/history-changed",
          "CH history was rewritten. Reload this page to reopen its current history.",
        );
      if (!this.loaded) {
        const chronological = [...descending].reverse();
        await this.prewarmImages?.(chronological);
        if (isStale()) return;
        this.ensureCurrent();
        this.pagination.cursor = recent.nextCursor;
        this.update(
          {
            ...thread,
            turns: chronological,
            codexhostProgress: snapshot?.threadProgress,
          },
          snapshot?.activeTurnId,
        );
        this.loaded = true;
      } else {
        await this.prewarmImages?.(descending);
        if (isStale()) return;
        this.ensureCurrent();
        if (!newestKnown) this.pagination.cursor = recent.nextCursor;
        const newTurns = newestKnown
          ? descending.slice(
              0,
              descending.findIndex((turn) => turn.id === newestKnown),
            )
          : descending;
        const incoming = new Map(descending.map((turn) => [turn.id, turn]));
        const known = new Set(this.thread.turns.map((turn) => turn.id));
        const nextTurns = [
          ...this.thread.turns.map((turn) => incoming.get(turn.id) ?? turn),
          ...newTurns.reverse().filter((turn) => !known.has(turn.id)),
        ];
        this.update(
          {
            ...thread,
            turns: nextTurns,
            codexhostProgress: snapshot?.threadProgress,
          },
          snapshot?.activeTurnId,
        );
      }
      if (this.ownerSnapshot) {
        const storedById = new Map(this.thread.turns.map((turn) => [turn.id, turn]));
        this.ownerSnapshot = {
          ...this.ownerSnapshot,
          turnsPage: {
            ...this.ownerSnapshot.turnsPage,
            data: this.ownerSnapshot.turnsPage.data.map(
              (turn) =>
                (storedById.get(turn.id) as
                  ClientThreadSnapshot["turnsPage"]["data"][number] | undefined) ?? turn,
            ),
          },
        };
      }
      this.commands.update(snapshot?.command, this.thread.turns);
      this.lastHeadReadAt = Date.now();
    })().finally(() => {
      if (this.refreshing === run) this.refreshing = undefined;
    });
    this.refreshing = run;
    return run;
  }

  /** Warm one page once per loaded window, not once per browser subscriber. */
  async prefetchOlder(): Promise<void> {
    if (this.prefetchState !== "idle") return;
    const generation = this.refreshGeneration;
    this.prefetchState = "pending";
    try {
      await this.loadOlder();
      if (generation === this.refreshGeneration) this.prefetchState = "done";
    } catch (error) {
      if (generation === this.refreshGeneration) this.prefetchState = "idle";
      throw error;
    }
  }

  /** One older page, shared by foreground paging and bounded background prefetch.
   * Failed requests do not advance the cursor; retry remains possible.
   */
  loadOlder(): Promise<void> {
    if (this.loadingOlder) return this.loadingOlder;
    const generation = this.refreshGeneration;
    const run = (async () => {
      const cursor = this.pagination.cursor;
      if (!cursor) return;
      const cachedPage = this.searchPageCache.get(cursor);
      const page = cachedPage ?? (await this.page(cursor));
      if (generation !== this.refreshGeneration) return;
      if (cachedPage !== undefined) this.searchPageCache.delete(cursor);
      if (page.nextCursor && this.seenCursors.has(page.nextCursor))
        throw new RpcError("host/history-invalid", "CH history cursor did not advance.");
      const olderTurns = [...page.data].reverse();
      await this.prewarmImages?.(olderTurns);
      if (generation !== this.refreshGeneration) return;
      this.ensureCurrent();
      this.prepend(olderTurns);
      this.rememberPageCursors(page.data, cursor);
      this.seenCursors.add(cursor);
      this.pagination.cursor = page.nextCursor;
    })().finally(() => {
      if (this.loadingOlder === run) this.loadingOlder = undefined;
    });
    this.loadingOlder = run;
    return run;
  }

  /**
   * Walk older native history pages strictly read-only (without projecting or prewarming images)
   * and return unloaded Turns in chronological order (oldest first).
   */
  async scanUnloadedOlderTurns(options?: {
    readonly maxPages?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly turns: readonly ChTurn[]; readonly truncated: boolean }> {
    const maxPages = options?.maxPages ?? 60;
    const signal = options?.signal;
    const generation = this.refreshGeneration;
    let cursor = this.pagination.cursor;
    if (cursor === null) return { turns: [], truncated: false };

    const visitedCursors = new Set<string>(this.seenCursors);
    const seenTurnIds = new Set<string>(this.thread.turns.map((turn) => turn.id));
    const descending: ChTurn[] = [];
    let pagesRead = 0;
    let truncated = false;

    while (cursor !== null) {
      if (signal?.aborted || generation !== this.refreshGeneration) {
        return { turns: [], truncated: false };
      }
      if (pagesRead >= maxPages) {
        truncated = true;
        break;
      }
      if (visitedCursors.has(cursor)) break;
      visitedCursors.add(cursor);

      let page = this.searchPageCache.get(cursor);
      if (page === undefined) {
        page = await this.page(cursor);
        if (signal?.aborted || generation !== this.refreshGeneration) {
          return { turns: [], truncated: false };
        }
        this.rememberPageCursors(page.data, cursor);
        this.searchPageCache.set(cursor, page);
      }
      pagesRead += 1;
      for (const turn of page.data) {
        if (seenTurnIds.has(turn.id)) continue;
        seenTurnIds.add(turn.id);
        descending.push(turn);
      }
      cursor = page.nextCursor;
    }

    return { turns: descending.reverse(), truncated };
  }

  /** Whether a completed native Turn ID is currently projected in this view's in-memory log. */
  hasTurn(turnId: string): boolean {
    return resolveProjectedTurnAnchor(this, turnId) !== undefined;
  }

  /**
   * Advance `loadOlder()` until the requested native `turnId` is projected into `this.log`
   * (or history is exhausted), returning its rendering turn and anchor seq for `loadThrough`.
   */
  async ensureTurnLoaded(
    turnId: string,
    maxPages = 60,
  ): Promise<{ readonly renderTurn: number; readonly seq: number } | undefined> {
    const already = resolveProjectedTurnAnchor(this, turnId);
    if (already !== undefined) return already;
    const generation = this.refreshGeneration;
    let pages = 0;
    while (this.pagination.cursor !== null && pages < maxPages) {
      await this.loadOlder();
      if (generation !== this.refreshGeneration) {
        throw new RpcError("host/resync", "Host history page was superseded by a new generation");
      }
      pages += 1;
      const anchor = resolveProjectedTurnAnchor(this, turnId);
      if (anchor !== undefined) return anchor;
    }
    return resolveProjectedTurnAnchor(this, turnId);
  }

  /** Extend only when the requested backwards boundary reaches native history. */
  async olderPage(throughSeq: number, beforeSeq: number | undefined, maxMessages?: number) {
    if (beforeSeq !== undefined && beforeSeq <= this.log.firstSeq) {
      const generation = this.refreshGeneration;
      await this.loadOlder();
      if (generation !== this.refreshGeneration)
        throw new RpcError("host/resync", "Host history page was superseded by a new generation");
    }
    return this.log.page(throughSeq, beforeSeq, { ...(maxMessages ? { maxMessages } : {}) });
  }
}
