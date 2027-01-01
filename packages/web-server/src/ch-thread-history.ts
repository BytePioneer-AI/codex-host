/** Native CH pagination feeding a disposable, backwards-extensible Web journal. */
import type { ChHostClient } from "./ch-host-client.ts";
import {
  WEB_HANDOFF_PROJECTION,
  WEB_REALTIME_TRANSCRIPT_PROJECTION,
  type ArtifactStreamEvent,
  type ClientSnapshotOptions,
  type ClientThreadSnapshot,
  type UiCardRecord,
} from "@codexhost/shared-contracts";
import {
  fetchThreadArtifactEvents,
  syncTurnViewsWithArtifactEvents,
  type FetchArtifactEventsResult,
} from "./artifacts/ch-artifacts.ts";
import { ChThreadView, type ChThread, type ChTurn } from "./ch-thread-view.ts";
import { fetchThreadUiCards, type FetchThreadUiCardsResult } from "./ch-ui-cards.ts";
import { largeCodexRollout, threadRolloutPath } from "./codex-rollout-images.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import { ChRealtimeTimeline } from "./codex-realtime-voice/ch-realtime-timeline.ts";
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
  private deferImages = false;
  private readonly localCodex: boolean;
  private readonly commands: ChCommandPresentation;
  private readonly realtimeTimeline: ChRealtimeTimeline | undefined;
  private readonly queueProjection = new ChQueueProjectionCache();
  private readonly hasProjectInput: boolean;
  private readonly canEditQueueItem: QueueEditEvaluator | undefined;
  private readonly prewarmImages:
    ((turns: readonly ChTurn[], rolloutPath?: string) => Promise<void>) | undefined;
  private readonly firstHistory: (() => ClientSnapshotOptions["nativeFirstHistory"]) | undefined;
  private readonly workspaceForList: ((thread: ChThread) => ChThread) | undefined;
  ownerSnapshot: ClientThreadSnapshot | undefined;
  lastReadClearedRole = false;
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
  private uiCardsSupported = true;
  private uiCards: readonly UiCardRecord[] = [];
  private artifactsSupported = true;
  private artifactEvents: readonly ArtifactStreamEvent[] = [];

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
      remoteHostId?: string;
      canEditQueueItem?: QueueEditEvaluator;
      projectText?: (text: string) => string;
      prewarmImages?: (turns: readonly ChTurn[], rolloutPath?: string) => Promise<void>;
      retryRealtimeTranscript?: () => void;
      /** Read-time first-turn hint of a just-created official Thread; see `nativeFirstHistory`. */
      firstHistory?: () => ClientSnapshotOptions["nativeFirstHistory"];
      workspaceForList?: (thread: ChThread) => ChThread;
    },
  ) {
    const pagination = { cursor: null as string | null };
    const realtimeTranscript =
      harnessId === "codex" && Boolean(host.realtime) && !options?.hostThreadId;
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
        ...(options?.remoteHostId ? { remoteHostId: options.remoteHostId } : {}),
        generatedImages: harnessId === "codex" && projectImage !== undefined,
        compactToolOutputs: true,
        realtimeTranscript,
        loadTurn: (turnId) => this.readTurn(turnId),
      },
    );
    this.localCodex = harnessId === "codex" && !options?.hostThreadId && !options?.remoteHostId;
    this.pagination = pagination;
    this.hasProjectInput = projectInput !== undefined;
    this.canEditQueueItem = options?.canEditQueueItem;
    this.prewarmImages = options?.prewarmImages;
    this.firstHistory = options?.firstHistory;
    this.workspaceForList = options?.workspaceForList;
    this.hostThreadId = options?.hostThreadId ?? thread.id;
    this.overrideThreadIdentity = options?.hostThreadId !== undefined;
    this.viewId = thread.id;
    this.viewCwd = thread.cwd;
    if (realtimeTranscript)
      this.realtimeTimeline = new ChRealtimeTimeline(
        host,
        this.hostThreadId,
        options?.retryRealtimeTranscript,
      );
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
    if (!this.overrideThreadIdentity) return this.workspaceForList?.(thread) ?? thread;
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
      ...(this.deferImages ? { deferImages: true } : {}),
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
    if (this.prefetchState === "pending") this.prefetchState = "idle";
  }

  /** After a Host `reset`, the next read uses full snapshot semantics. */
  forgetKnownTurns(): void {
    for (const turn of this.thread.turns) delete turn.fingerprint;
    this.uiCardsSupported = true;
    this.artifactsSupported = true;
    this.invalidateRefresh();
  }

  private applyFetchedUiCards(fetched: FetchThreadUiCardsResult): void {
    if (!fetched.supported) {
      this.uiCardsSupported = false;
      this.uiCards = [];
    } else if (fetched.cards !== undefined) {
      this.uiCards = fetched.cards;
    }
    this.syncUiCards(this.uiCards, this.hasMoreHistory);
  }

  private applyFetchedArtifactEvents(fetched: FetchArtifactEventsResult): void {
    if (!fetched.supported) {
      this.artifactsSupported = false;
      this.artifactEvents = [];
    } else if (fetched.events !== undefined) {
      this.artifactEvents = fetched.events;
    }
    this.syncOverlay((log, turns) =>
      syncTurnViewsWithArtifactEvents(log, turns, this.artifactEvents, this.hasMoreHistory),
    );
  }

  /** Ask the Host to replace completed Turns this window already holds with
   * placeholders, then resolve each placeholder to the held copy. A placeholder
   * this window cannot satisfy falls back to one full read; an older Host that
   * ignores the option simply returns full Turns.
   */
  private async snapshot(
    realtime: NonNullable<ChHostClient["realtime"]>,
  ): Promise<ClientThreadSnapshot> {
    if (this.localCodex && !this.deferImages && this.thread.historyMode === "paginated")
      this.deferImages = await largeCodexRollout(this.thread);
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
      ...(this.deferImages ? { nativeDeferImages: true } : {}),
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
        ...(this.deferImages ? { nativeDeferImages: true } : {}),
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
  refresh(
    force = false,
    realtime?: {
      reset: boolean;
      realtimeTranscriptChanged?: boolean;
      uiCardsChanged?: boolean;
      artifactsChanged?: boolean;
    },
  ): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const generation = this.refreshGeneration;
    const isStale = () => generation !== this.refreshGeneration;
    const run: Promise<void> = (async () => {
      const uiCardsPromise: Promise<FetchThreadUiCardsResult> =
        this.host.realtime && this.uiCardsSupported
          ? fetchThreadUiCards(this.host, this.hostThreadId)
          : Promise.resolve({ supported: false, cards: [] });
      const artifactsPromise: Promise<FetchArtifactEventsResult> =
        this.host.realtime && this.artifactsSupported
          ? fetchThreadArtifactEvents(this.host, this.hostThreadId)
          : Promise.resolve({ supported: false, events: [] });
      const snapshot = this.host.realtime ? await this.snapshot(this.host.realtime) : undefined;
      if (isStale()) return;
      const { thread: rawThread } = snapshot
        ? { thread: snapshot.thread }
        : await this.host.request<{ thread: ChThread }>("thread/read", {
            threadId: this.hostThreadId,
            includeTurns: false,
          });
      if (isStale()) return;
      const roleCleared = rawThread.roleSnapshot === null;
      this.lastReadClearedRole = roleCleared;
      const normalizedRaw: ChThread = roleCleared
        ? (({ roleSnapshot: _cleared, ...rest }) => rest)(rawThread)
        : (rawThread as ChThread);
      const thread = this.viewThread(normalizedRaw);
      this.ensureCurrent();
      if (roleCleared && this.thread.roleSnapshot !== undefined) {
        delete this.thread.roleSnapshot;
        this.log.setProjection("roleSnapshot", null);
      }
      this.ownerSnapshot = snapshot;
      if (snapshot) {
        this.log.setProjection(WEB_HANDOFF_PROJECTION, snapshot.handoff ?? null);
        this.log.setProjection(
          "todos",
          snapshot.turnPlan?.plan.map(({ step, status }) => ({
            content: step,
            status: status === "inProgress" ? "in_progress" : status,
          })) ?? null,
        );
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
        !realtime?.uiCardsChanged &&
        !realtime?.artifactsChanged &&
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
      await this.refreshTimeline(
        this.thread.turns[0]?.id ?? descending.at(-1)?.id,
        realtime ? realtime.reset || realtime.realtimeTranscriptChanged === true : force,
      );
      if (isStale()) return;
      if (!this.loaded) {
        const chronological = [...descending].reverse();
        await this.prewarmImages?.(chronological, threadRolloutPath(thread));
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
        await this.prewarmImages?.(descending, threadRolloutPath(thread));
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
      const [fetchedUiCards, fetchedArtifacts] = await Promise.all([
        uiCardsPromise,
        artifactsPromise,
      ]);
      if (isStale()) return;
      this.ensureCurrent();
      this.applyFetchedUiCards(fetchedUiCards);
      this.applyFetchedArtifactEvents(fetchedArtifacts);
      this.publishRealtimeTranscript();
      this.commands.update(snapshot, this.thread.turns);
      this.lastHeadReadAt = Date.now();
    })().finally(() => {
      if (this.refreshing === run) this.refreshing = undefined;
    });
    this.refreshing = run;
    return run;
  }

  override retire(): void {
    this.invalidateRefresh();
    super.retire();
  }

  private refreshTimeline(oldest: string | undefined, force = false) {
    const timeline = this.realtimeTimeline;
    if (!timeline || !this.deferImages) return timeline?.refresh(oldest, force);
    // 大型会话的语音时间线仍含内联图片，分批补读，不阻塞聊天记录显示。
    const generation = this.refreshGeneration;
    const current = () => generation === this.refreshGeneration;
    void timeline.refresh(oldest, force, current).then(() => {
      if (current() && this.loaded) this.publishRealtimeTranscript();
    });
  }

  private publishRealtimeTranscript(): void {
    const projection = this.realtimeTimeline?.project(
      this.log.firstSeq,
      this.thread.turns,
      (turnId, type) => this.nativeBoundarySeq(turnId, type),
      (turnId, itemId) => this.nativeItemSeq(turnId, itemId),
    );
    if (projection) this.log.setProjection(WEB_REALTIME_TRANSCRIPT_PROJECTION, projection);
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
      const page = await this.page(cursor);
      if (generation !== this.refreshGeneration) return;
      if (page.nextCursor && this.seenCursors.has(page.nextCursor))
        throw new RpcError("host/history-invalid", "CH history cursor did not advance.");
      const olderTurns = [...page.data].reverse();
      await this.prewarmImages?.(olderTurns, threadRolloutPath(this.thread));
      if (olderTurns[0]) await this.refreshTimeline(olderTurns[0].id);
      if (generation !== this.refreshGeneration) return;
      this.ensureCurrent();
      this.prepend(olderTurns);
      this.rememberPageCursors(page.data, cursor);
      this.seenCursors.add(cursor);
      this.pagination.cursor = page.nextCursor;
      if (this.uiCards.length > 0) {
        this.syncUiCards(this.uiCards, this.hasMoreHistory);
      }
      if (this.artifactEvents.length > 0) {
        this.syncOverlay((log, turns) =>
          syncTurnViewsWithArtifactEvents(log, turns, this.artifactEvents, this.hasMoreHistory),
        );
      }
      this.publishRealtimeTranscript();
    })().finally(() => {
      if (this.loadingOlder === run) this.loadingOlder = undefined;
    });
    this.loadingOlder = run;
    return run;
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
