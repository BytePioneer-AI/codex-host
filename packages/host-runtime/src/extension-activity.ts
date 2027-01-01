import {
  TURN_NOTIFICATION_METHOD,
  resolveThreadDisplayName,
  subagentIdentity,
  type ClientThreadSnapshot,
  type ExtensionActivitySnapshot,
  type ExtensionNotificationEvent,
  type ExtensionThreadUnreadSnapshot,
  type PeerExtensionNotification,
} from "@codexhost/shared-contracts";
import type { ClientChannelEvents } from "./client-channel-events.js";
import { runInReadOnlyActivitySnapshot } from "./native-client-channel.js";

type Notification = ExtensionActivitySnapshot["notifications"][number];
type Session = ExtensionActivitySnapshot["sessions"][number];
type NotificationKind = Notification["kind"];

export interface ExtensionActivityMetadata {
  readonly title: string;
  readonly cwd: string;
  readonly updatedAt: number;
}

export interface ExtensionActivityOptions {
  readonly events: ClientChannelEvents;
  readonly snapshot: (id: string) => Promise<ClientThreadSnapshot>;
  readonly seedActiveThreadIds?: () => Iterable<string>;
  readonly readMetadata?: (id: string) => Promise<ExtensionActivityMetadata | null>;
  readonly readUnread?: (id: string) => Promise<boolean | null>;
  readonly describeHarness?: (id: string) => Promise<Session["harness"]>;
  readonly diagnose?: (error: unknown) => void;
  readonly retryDelaysMs?: readonly number[];
}

type Entry = {
  native: boolean;
  running: boolean;
  waiting: boolean;
  deferredCompletion: boolean;
  notifications: Notification[];
  session: Session;
};

type Version = {
  lifetime: object;
  nativeGeneration: number;
  subscriptionGeneration: number;
};

type CompletionInput = {
  readonly suppress: boolean;
  readonly turn?: { readonly id: string; readonly status: string } | undefined;
  readonly roomId?: string | undefined;
};

type PendingRequest = {
  version: Version;
  completed: boolean;
  startedNewTurn: boolean;
  suppressCompletion: boolean;
  completedTurn: { readonly id: string; readonly status: string } | undefined;
  roomId: string | undefined;
  attempts: number;
  /** A seed read only establishes the activity snapshot and deduplication baseline. */
  seeded: boolean;
  /** Interaction keys present in a seed read's snapshot. Handed over to every replacement
   * read of the same Thread lifetime; `live` says which of them a live event created. */
  baseline: ReadonlySet<string> | undefined;
  /** Kinds of interactions created by live events observed while a seed read was in flight;
   * the seed snapshot may already contain them. */
  live: readonly NotificationKind[];
};

type NotificationWatch = {
  readonly receive: (event: ExtensionNotificationEvent) => void;
  readonly includeRemote: boolean;
  disposed: boolean;
};

type UnreadWatch = {
  readonly ids: readonly string[];
  readonly receive: (snapshot: ExtensionThreadUnreadSnapshot) => void;
  generation: number;
  previous: ExtensionThreadUnreadSnapshot | undefined;
  disposed: boolean;
};

const LIMIT = 256;
const DEFAULT_RETRY_DELAYS_MS = [50, 150, 400] as const;
const DELETE_METHODS = /^thread\/(?:deleted|archived|closed)$/u;
const METADATA_METHODS = /^thread\/(?:name\/(?:set|updated)|metadata\/(?:update|updated))$/u;
const ACTIVITY_METHODS =
  /^(?:turn\/(?:started|completed)|thread\/(?:started|status\/changed)|.*(?:requestApproval|requestUserInput|elicitation\/request|questions\/updated|serverRequest\/resolved))$/u;

export class ExtensionActivity {
  readonly #events: ClientChannelEvents;
  readonly #snapshot: (id: string) => Promise<ClientThreadSnapshot>;
  readonly #seedActiveThreadIds: (() => Iterable<string>) | undefined;
  readonly #readMetadata: ((id: string) => Promise<ExtensionActivityMetadata | null>) | undefined;
  readonly #readUnread: ((id: string) => Promise<boolean | null>) | undefined;
  readonly #describeHarness: (id: string) => Promise<Session["harness"]>;
  readonly #diagnose: (error: unknown) => void;
  readonly #retryDelaysMs: readonly number[];
  readonly #entries = new Map<string, Entry>();
  readonly #versions = new Map<string, Version>();
  readonly #pending = new Map<string, PendingRequest>();
  readonly #metadataPending = new Map<string, Version>();
  readonly #inFlight = new Set<string>();
  /** Threads whose in-flight read is a seed read. */
  readonly #seeding = new Set<string>();
  readonly #metadataInFlight = new Set<string>();
  readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #seedPending = new Set<string>();
  readonly #unreadWatches = new Set<UnreadWatch>();
  readonly #notificationWatches = new Set<NotificationWatch>();
  readonly #peerNotificationKeys = new Set<string>();
  #seeded: Promise<void> = Promise.resolve();
  #resolveSeeded: (() => void) | undefined;
  #seedTimer: ReturnType<typeof setTimeout> | undefined;
  #unsubscribe: (() => void) | undefined;
  #reading = 0;
  #metadataReading = 0;
  #revision = 0;
  #nativeGeneration = 0;
  #subscriptionGeneration = 0;
  #closed = false;

  constructor(options: ExtensionActivityOptions) {
    this.#events = options.events;
    this.#snapshot = options.snapshot;
    this.#seedActiveThreadIds = options.seedActiveThreadIds;
    this.#readMetadata = options.readMetadata;
    this.#readUnread = options.readUnread;
    this.#describeHarness = options.describeHarness ?? (async () => undefined);
    this.#diagnose = options.diagnose ?? (() => undefined);
    this.#retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  get active(): boolean {
    return this.#unsubscribe !== undefined;
  }

  start(): void {
    if (this.#closed || this.#unsubscribe) return;
    const subscriptionGeneration = ++this.#subscriptionGeneration;
    this.#unsubscribe = this.#events.subscribe((event) => {
      if (this.#closed || subscriptionGeneration !== this.#subscriptionGeneration) return;
      if (event.type === "group-turn-notification") {
        const threadId = event.threadId;
        if (!threadId || threadId.length > 1024) return;
        this.#enqueue(threadId, true, false, {
          suppress: event.silent,
          turn: { id: event.turnId, status: event.failed === true ? "failed" : "completed" },
          ...(event.roomId !== undefined ? { roomId: event.roomId } : {}),
        });
        this.#drain();
        return;
      }
      if (event.type !== "changed") return;
      const id = event.threadId;
      if (!id || id.length > 1024) return;
      if (DELETE_METHODS.test(event.method)) {
        this.#clearRetryTimer(id);
        this.#versions.delete(id);
        this.#pending.delete(id);
        this.#metadataPending.delete(id);
        this.#finishSeed(id);
        if (this.#entries.delete(id)) this.#revision++;
        this.#refreshUnreadThread(id);
        return;
      }
      if (METADATA_METHODS.test(event.method)) {
        const currentVersion = this.#versions.get(id);
        if (!currentVersion || !this.#readMetadata) return;
        this.#metadataPending.set(id, currentVersion);
        this.#drainMetadata();
        return;
      }
      if (event.method === "thread/readState/changed") {
        this.#refreshUnreadThread(id);
        return;
      }
      const isTurnCompleted = event.method === "turn/completed";
      const isTurnStarted = event.method === "turn/started";
      const isNotificationTurn = event.method === TURN_NOTIFICATION_METHOD;
      if (isNotificationTurn && !event.completedTurn) return;
      if (!isNotificationTurn && !ACTIVITY_METHODS.test(event.method)) return;
      const completion: CompletionInput | undefined =
        isTurnCompleted || isNotificationTurn
          ? {
              suppress:
                event.groupNotificationPending === true ||
                event.groupNotificationSuppressed === true ||
                event.delegationNotificationSuppressed === true,
              ...(event.completedTurn ? { turn: event.completedTurn } : {}),
            }
          : undefined;
      this.#enqueue(
        id,
        isTurnCompleted || isNotificationTurn,
        isTurnStarted,
        completion,
        false,
        // The snapshot of a seed read still in flight may already contain this interaction.
        this.#seeding.has(id) ? liveInteractionKind(event.method) : undefined,
      );
      this.#drain();
    });
    try {
      for (const id of this.#seedActiveThreadIds?.() ?? []) {
        if (!id || id.length > 1024 || this.#seedPending.has(id)) continue;
        // A live event observed while collecting seeds already owns this Thread's request.
        if (!this.#versions.has(id) && !this.#enqueue(id, false, false, undefined, true)) continue;
        this.#seedPending.add(id);
        if (this.#seedPending.size >= LIMIT) break;
      }
    } catch (error) {
      this.#diagnose(error);
    }
    if (this.#seedPending.size > 0) {
      this.#seeded = new Promise((resolve) => {
        this.#resolveSeeded = resolve;
      });
    }
    this.#drain();
  }

  /** Wait only for the initial reads, never for retries or subsequent activity. */
  whenSeeded(timeoutMs = 250): Promise<void> {
    if (this.#seedPending.size > 0 && !this.#seedTimer) {
      this.#seedTimer = setTimeout(() => this.#finishSeeding(), timeoutMs);
      this.#seedTimer.unref?.();
    }
    return this.#seeded;
  }

  #finishSeed(id: string): void {
    if (this.#seedPending.delete(id) && this.#seedPending.size === 0) this.#finishSeeding();
  }

  #finishSeeding(): void {
    if (this.#seedTimer) clearTimeout(this.#seedTimer);
    this.#seedTimer = undefined;
    this.#seedPending.clear();
    this.#resolveSeeded?.();
    this.#resolveSeeded = undefined;
  }

  #enqueue(
    id: string,
    isTurnCompleted: boolean,
    isTurnStarted: boolean,
    completion?: CompletionInput,
    seeded = false,
    live?: NotificationKind,
  ): boolean {
    if (!this.#versions.has(id) && this.#versions.size >= LIMIT) {
      const oldest = [...this.#versions.keys()].find((key) => {
        const entry = this.#entries.get(key);
        return !entry?.running && !entry?.waiting;
      });
      if (oldest === undefined) return false;
      this.#clearRetryTimer(oldest);
      this.#versions.delete(oldest);
      this.#pending.delete(oldest);
      this.#metadataPending.delete(oldest);
      this.#finishSeed(oldest);
      if (this.#entries.delete(oldest)) this.#revision++;
    }
    this.#clearRetryTimer(id);
    const version: Version = {
      lifetime: this.#versions.get(id)?.lifetime ?? {},
      nativeGeneration: this.#nativeGeneration,
      subscriptionGeneration: this.#subscriptionGeneration,
    };
    this.#versions.set(id, version);
    const existingPending = this.#pending.get(id);
    const completed = isTurnStarted
      ? false
      : isTurnCompleted || existingPending?.completed === true;
    const startedNewTurn =
      isTurnStarted || (existingPending?.startedNewTurn === true && !isTurnCompleted);
    const suppressCompletion = isTurnStarted
      ? false
      : isTurnCompleted
        ? completion?.suppress === true
        : existingPending?.suppressCompletion === true;
    const completedTurn = isTurnStarted
      ? undefined
      : isTurnCompleted
        ? completion?.turn
        : existingPending?.completedTurn;
    const roomId = isTurnStarted
      ? undefined
      : isTurnCompleted
        ? completion?.roomId
        : existingPending?.roomId;
    this.#pending.set(id, {
      version,
      completed,
      startedNewTurn,
      suppressCompletion,
      completedTurn,
      roomId,
      attempts: 0,
      seeded,
      baseline: existingPending?.baseline,
      live: [...(existingPending?.live ?? []), ...(live ? [live] : [])],
    });
    return true;
  }

  /** A superseded read leaves its seed baseline and live evidence to the request that replaced
   * it, so older interactions are not replayed across further replacements. */
  #handOver(
    request: PendingRequest,
    pending: PendingRequest | undefined,
    keys?: readonly string[],
  ): void {
    if (!pending || pending.version.lifetime !== request.version.lifetime) return;
    if (keys) pending.baseline = new Set([...(pending.baseline ?? []), ...keys]);
    else pending.baseline ??= request.baseline;
    pending.live = [...request.live, ...pending.live];
  }

  stop(): void {
    this.#subscriptionGeneration++;
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = undefined;
    unsubscribe?.();
    this.#finishSeeding();
    for (const timer of this.#retryTimers.values()) clearTimeout(timer);
    this.#retryTimers.clear();
    this.#pending.clear();
    this.#seeding.clear();
    this.#metadataPending.clear();
    this.#versions.clear();
    for (const watch of this.#unreadWatches) {
      watch.disposed = true;
      watch.generation++;
    }
    this.#unreadWatches.clear();
    for (const watch of this.#notificationWatches) watch.disposed = true;
    this.#notificationWatches.clear();
    this.#peerNotificationKeys.clear();
    if (this.#entries.size > 0) {
      this.#entries.clear();
      this.#revision++;
    }
  }

  read(): ExtensionActivitySnapshot {
    const entries = [...this.#entries.values()];
    const sessions = entries
      .map((entry) => entry.session)
      .sort((left, right) => {
        const priority = (value: Session) =>
          value.state === "waiting"
            ? 0
            : value.state === "running"
              ? 1
              : value.state === "failed"
                ? 2
                : 3;
        return priority(left) - priority(right) || right.updatedAt - left.updatedAt;
      })
      .slice(0, 32);
    return {
      epoch: this.#events.epoch,
      revision: this.#revision,
      running: entries.filter((entry) => entry.running && !entry.waiting).length,
      waiting: entries.filter((entry) => entry.waiting).length,
      sessions,
      notifications: entries.flatMap((entry) => entry.notifications).slice(-LIMIT),
    };
  }

  /** Subscribe to notifications created by the existing activity pipeline. Events are
   * delivered once per deduplication key; existing notifications are not replayed. */
  watchNotifications(
    receive: (event: ExtensionNotificationEvent) => void,
    options?: { includeRemote?: boolean },
  ): () => void {
    if (typeof receive !== "function") throw new TypeError("Invalid notification listener");
    const watch: NotificationWatch = {
      receive,
      includeRemote: options?.includeRemote === true,
      disposed: false,
    };
    this.#notificationWatches.add(watch);
    return () => {
      watch.disposed = true;
      this.#notificationWatches.delete(watch);
    };
  }

  /** Keep only opaque replay keys. Peer activity never enters local snapshots or unread state. */
  publishPeerNotification(event: PeerExtensionNotification): boolean {
    if (!this.active || this.#peerNotificationKeys.has(event.key)) return false;
    this.#peerNotificationKeys.add(event.key);
    if (this.#peerNotificationKeys.size > LIMIT) {
      const oldest = this.#peerNotificationKeys.values().next().value;
      if (oldest !== undefined) this.#peerNotificationKeys.delete(oldest);
    }
    return this.#publishNotification(event);
  }

  #publishNotification(event: ExtensionNotificationEvent): boolean {
    let delivered = false;
    for (const watch of [...this.#notificationWatches]) {
      if (watch.disposed || (event.sourceHostId !== undefined && !watch.includeRemote)) continue;
      try {
        watch.receive(Object.freeze({ ...event }));
        delivered = true;
      } catch (error) {
        watch.disposed = true;
        this.#notificationWatches.delete(watch);
        this.#diagnose(error);
      }
    }
    return delivered;
  }

  /** Subscribe to authoritative native read state. The initial all-null callback is
   * provisional; an unavailable state remains null and must not be treated as read. */
  watchUnread(
    threadIds: readonly string[],
    receive: (snapshot: ExtensionThreadUnreadSnapshot) => void,
  ): () => void {
    const ids = [...new Set(threadIds)];
    const unknown = Object.fromEntries(ids.map((id) => [id, null]));
    const watch: UnreadWatch = {
      ids,
      receive,
      generation: 0,
      previous: undefined,
      disposed: false,
    };
    this.#unreadWatches.add(watch);
    this.#publishUnread(watch, unknown);
    if (ids.length > 0) void this.#refreshUnread(watch);
    return () => {
      watch.disposed = true;
      watch.generation++;
      this.#unreadWatches.delete(watch);
    };
  }

  resetNative(): void {
    this.#nativeGeneration++;
    for (const [id, entry] of this.#entries) {
      if (!entry.native) continue;
      this.#clearRetryTimer(id);
      this.#entries.delete(id);
      this.#versions.delete(id);
      this.#pending.delete(id);
      this.#metadataPending.delete(id);
      this.#revision++;
    }
    for (const watch of this.#unreadWatches) void this.#refreshUnread(watch);
  }

  close(): void {
    this.#closed = true;
    this.stop();
  }

  #clearRetryTimer(id: string): void {
    const timer = this.#retryTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    this.#retryTimers.delete(id);
  }

  #refreshUnreadThread(id: string): void {
    for (const watch of this.#unreadWatches) {
      if (watch.ids.includes(id)) void this.#refreshUnread(watch);
    }
  }

  #refreshUnread(watch: UnreadWatch): void {
    const readUnread = this.#readUnread;
    if (!readUnread) {
      this.#publishUnread(watch, Object.fromEntries(watch.ids.map((id) => [id, null])));
      return;
    }
    const generation = ++watch.generation;
    void Promise.all(
      watch.ids.map(async (id) => {
        try {
          return await readUnread(id);
        } catch (error) {
          this.#diagnose(error);
          return null;
        }
      }),
    ).then((values) => {
      if (this.#closed || watch.disposed || watch.generation !== generation) return;
      this.#publishUnread(
        watch,
        Object.fromEntries(watch.ids.map((id, index) => [id, values[index] ?? null])),
      );
    });
  }

  #publishUnread(watch: UnreadWatch, snapshot: ExtensionThreadUnreadSnapshot): void {
    if (watch.disposed) return;
    if (watch.previous && watch.ids.every((id) => snapshot[id] === watch.previous?.[id])) return;
    watch.previous = snapshot;
    try {
      watch.receive(Object.freeze(snapshot));
    } catch (error) {
      this.#diagnose(error);
    }
  }

  #drain(): void {
    while (!this.#closed && this.#unsubscribe && this.#reading < 4 && this.#pending.size) {
      const next = [...this.#pending.entries()].find(([id]) => !this.#inFlight.has(id));
      if (!next) return;
      const [id, request] = next;
      this.#pending.delete(id);
      this.#inFlight.add(id);
      if (request.seeded) this.#seeding.add(id);
      this.#reading++;
      void runInReadOnlyActivitySnapshot(() => this.#snapshot(id))
        .then(async (snapshot) => ({
          snapshot,
          harness:
            snapshot.thread.modelProvider !== "codexhost"
              ? { id: "codex", name: "Codex" }
              : await this.#describeHarness(id).catch(() => undefined),
        }))
        .then(
          ({ snapshot, harness }) => {
            if (
              this.#closed ||
              request.version.subscriptionGeneration !== this.#subscriptionGeneration
            )
              return;
            const native = snapshot.thread.modelProvider !== "codexhost";
            if (native && request.version.nativeGeneration !== this.#nativeGeneration) {
              if (this.#versions.get(id) === request.version) {
                this.#clearRetryTimer(id);
                this.#versions.delete(id);
                this.#pending.delete(id);
                this.#metadataPending.delete(id);
              }
              return;
            }
            if (snapshot.thread.ephemeral === true) {
              if (this.#versions.get(id) === request.version) {
                this.#clearRetryTimer(id);
                this.#versions.delete(id);
                this.#pending.delete(id);
                this.#metadataPending.delete(id);
              }
              if (this.#entries.delete(id)) this.#revision++;
              return;
            }
            if (this.#versions.get(id) !== request.version) {
              const pending = this.#pending.get(id);
              // Only a request without completion information inherits this read's; a newer
              // completion or group decision already carried by it stays authoritative.
              if (
                pending &&
                request.completed &&
                !pending.completed &&
                !pending.startedNewTurn &&
                pending.version.lifetime === request.version.lifetime
              ) {
                pending.completed = true;
                pending.suppressCompletion = request.suppressCompletion;
                pending.completedTurn = request.completedTurn;
                pending.roomId = request.roomId;
              }
              this.#handOver(
                request,
                pending,
                request.seeded
                  ? snapshot.interactions
                      .slice(0, 32)
                      .map((item) => JSON.stringify([id, item.requestId]))
                  : undefined,
              );
              return;
            }
            const before = this.#entries.get(id);
            const running =
              Boolean(snapshot.activeTurnId) || snapshot.thread.status.type === "active";
            const waiting = snapshot.interactions.length > 0;
            const hadDeferredCompletion =
              !request.startedNewTurn &&
              !snapshot.activeTurnId &&
              before?.deferredCompletion === true;
            const completionPending = request.completed || hadDeferredCompletion;
            // A suppressed completion is the host's final decision; a later status refresh
            // must not revive it.
            const deferredCompletion = completionPending && !request.suppressCompletion && running;
            const notifications: Notification[] = [];
            const created: Notification[] = [];
            const metadata = new Map<
              string,
              {
                roomId?: string;
                turnId?: string;
                requestId?: string | number;
              }
            >();
            const candidates: Array<{ key: string; kind: NotificationKind }> = [];
            for (const interaction of snapshot.interactions.slice(0, 32)) {
              const key = JSON.stringify([id, interaction.requestId]);
              candidates.push({ key, kind: interaction.kind });
              metadata.set(key, { requestId: interaction.requestId });
            }
            const turn = snapshot.turnsPage.data.find((item) => item.status !== "inProgress");
            const completedTurnId = request.completedTurn?.id ?? turn?.id;
            const completedTurnStatus = request.completedTurn?.status ?? turn?.status;
            if (
              completionPending &&
              !request.suppressCompletion &&
              !running &&
              completedTurnId &&
              (completedTurnStatus === "completed" || completedTurnStatus === "failed")
            ) {
              const key = JSON.stringify([id, completedTurnId]);
              candidates.push({ key, kind: completedTurnStatus });
              metadata.set(key, {
                turnId: completedTurnId,
                ...(request.roomId !== undefined ? { roomId: request.roomId } : {}),
              });
            } else if (!running)
              candidates.push(
                ...(before?.notifications.filter(
                  (value) => value.kind === "completed" || value.kind === "failed",
                ) ?? []),
              );
            const history = seedHistory(id, request, snapshot.interactions);
            for (const candidate of candidates) {
              if (candidate.key.length > 4096) continue;
              const existing = before?.notifications.find((value) => value.key === candidate.key);
              if (existing) {
                notifications.push(existing);
                continue;
              }
              const notification = { ...candidate, threadId: id, revision: ++this.#revision };
              notifications.push(notification);
              if (request.seeded || history.has(candidate.key)) continue;
              created.push(notification);
            }
            const identity = native ? subagentIdentity(snapshot.thread) : undefined;
            const entry: Entry = {
              native,
              running,
              waiting,
              deferredCompletion,
              notifications,
              session: {
                threadId: id,
                title: resolveThreadDisplayName(snapshot.thread, identity ?? {}).slice(0, 240),
                project: projectName(snapshot.thread.cwd),
                ...(harness
                  ? { harness: { id: harness.id.slice(0, 128), name: harness.name.slice(0, 128) } }
                  : {}),
                state: sessionState(running, waiting, snapshot.turnsPage.data[0]?.status),
                updatedAt:
                  typeof snapshot.thread.updatedAt === "number" &&
                  Number.isFinite(snapshot.thread.updatedAt)
                    ? Math.max(0, snapshot.thread.updatedAt)
                    : 0,
                ...(identity?.parentThreadId !== undefined && identity.parentThreadId.length <= 1024
                  ? { parentThreadId: identity.parentThreadId }
                  : {}),
                ...(identity?.nickname !== undefined && identity.nickname.length <= 240
                  ? { agentNickname: identity.nickname }
                  : {}),
                ...(identity?.role !== undefined && identity.role.length <= 240
                  ? { agentRole: identity.role }
                  : {}),
              },
            };
            if (observableFingerprint(before) !== observableFingerprint(entry)) this.#revision++;
            this.#entries.delete(id);
            this.#entries.set(id, entry);
            for (const notification of created) {
              const details = metadata.get(notification.key);
              this.#publishNotification({
                epoch: this.#events.epoch,
                threadId: id,
                kind: notification.kind,
                key: notification.key,
                revision: notification.revision,
                timestamp: Date.now(),
                ...(details?.roomId !== undefined ? { roomId: details.roomId } : {}),
                ...(details?.turnId !== undefined ? { turnId: details.turnId } : {}),
                ...(details?.requestId !== undefined ? { requestId: details.requestId } : {}),
              });
            }
          },
          (error) => {
            this.#diagnose(error);
            if (
              this.#closed ||
              request.version.subscriptionGeneration !== this.#subscriptionGeneration
            )
              return;
            if (this.#versions.get(id) !== request.version) {
              const pending = this.#pending.get(id);
              if (
                pending &&
                request.completed &&
                !pending.completed &&
                !pending.startedNewTurn &&
                pending.version.lifetime === request.version.lifetime
              ) {
                pending.completed = true;
                pending.suppressCompletion = request.suppressCompletion;
                pending.completedTurn = request.completedTurn;
                pending.roomId = request.roomId;
              }
              this.#handOver(request, pending);
              return;
            }
            const delayMs = this.#retryDelaysMs[request.attempts];
            if (delayMs !== undefined) {
              this.#clearRetryTimer(id);
              const timer = setTimeout(() => {
                this.#retryTimers.delete(id);
                if (
                  this.#closed ||
                  !this.#unsubscribe ||
                  this.#versions.get(id) !== request.version
                )
                  return;
                this.#pending.set(id, {
                  ...request,
                  attempts: request.attempts + 1,
                });
                this.#drain();
              }, delayMs);
              timer.unref?.();
              this.#retryTimers.set(id, timer);
              return;
            }
            this.#versions.delete(id);
            this.#metadataPending.delete(id);
            if (this.#entries.delete(id)) this.#revision++;
          },
        )
        .finally(() => {
          this.#inFlight.delete(id);
          this.#seeding.delete(id);
          this.#reading--;
          const superseded = this.#versions.get(id) !== request.version && this.#pending.has(id);
          if (
            request.version.subscriptionGeneration === this.#subscriptionGeneration &&
            !superseded
          )
            this.#finishSeed(id);
          this.#drain();
          this.#drainMetadata();
        });
    }
  }

  #drainMetadata(): void {
    const readMetadata = this.#readMetadata;
    if (!readMetadata) return;
    while (
      !this.#closed &&
      this.#unsubscribe &&
      this.#metadataReading < 4 &&
      this.#metadataPending.size
    ) {
      const next = [...this.#metadataPending.entries()].find(
        ([id]) => !this.#metadataInFlight.has(id) && !this.#inFlight.has(id),
      );
      if (!next) return;
      const [id, version] = next;
      this.#metadataPending.delete(id);
      if (!this.#entries.has(id)) continue;
      this.#metadataInFlight.add(id);
      this.#metadataReading++;
      void readMetadata(id)
        .then(
          (metadata) => {
            if (
              !metadata ||
              this.#closed ||
              version.subscriptionGeneration !== this.#subscriptionGeneration
            )
              return;
            const currentVersion = this.#versions.get(id);
            const entry = this.#entries.get(id);
            if (!entry || !currentVersion || currentVersion.lifetime !== version.lifetime) return;
            if (entry.native && version.nativeGeneration !== this.#nativeGeneration) return;
            const nextSession: Session = {
              ...entry.session,
              title: metadata.title.trim().slice(0, 240),
              project: projectName(metadata.cwd),
              updatedAt:
                Number.isFinite(metadata.updatedAt) && metadata.updatedAt >= 0
                  ? metadata.updatedAt
                  : entry.session.updatedAt,
            };
            const updated: Entry = { ...entry, session: nextSession };
            if (observableFingerprint(entry) !== observableFingerprint(updated)) {
              this.#revision++;
              this.#entries.set(id, updated);
            }
          },
          (error) => {
            this.#diagnose(error);
          },
        )
        .finally(() => {
          this.#metadataInFlight.delete(id);
          this.#metadataReading--;
          this.#drainMetadata();
        });
    }
  }
}

function observableFingerprint(entry: Entry | undefined): string {
  if (!entry) return "";
  return JSON.stringify({
    native: entry.native,
    running: entry.running,
    waiting: entry.waiting,
    notifications: entry.notifications,
    session: entry.session,
  });
}

/** Kind of the interaction a live event creates; resolutions and other events create none. */
function liveInteractionKind(method: string): NotificationKind | undefined {
  if (method.endsWith("/requestApproval")) return "approval";
  if (method.endsWith("/requestUserInput") || method.endsWith("/elicitation/request"))
    return "question";
  return undefined;
}

/** Seed-baseline keys that count as history. A live event can create an interaction while the
 * seed read is in flight, and the seed snapshot may already contain it, so set difference
 * alone cannot tell it from older ones. Live events not yet accounted for by an interaction
 * missing from the seed snapshot are attributed to the most recently created pending
 * interactions of the same kind (the Host lists pending interactions in creation order). */
function seedHistory(
  id: string,
  request: PendingRequest,
  interactions: ClientThreadSnapshot["interactions"],
): ReadonlySet<string> {
  const { baseline, live } = request;
  if (!baseline || live.length === 0) return baseline ?? new Set();
  const pending = interactions.slice(0, 32);
  const key = (item: (typeof pending)[number]) => JSON.stringify([id, item.requestId]);
  const unaccounted = new Map<NotificationKind, number>();
  for (const kind of live) unaccounted.set(kind, (unaccounted.get(kind) ?? 0) + 1);
  for (const item of pending)
    if (!baseline.has(key(item))) unaccounted.set(item.kind, (unaccounted.get(item.kind) ?? 0) - 1);
  const history = new Set(baseline);
  for (const [kind, count] of unaccounted) {
    if (count <= 0) continue;
    const seen = pending.filter((item) => item.kind === kind && baseline.has(key(item)));
    for (const item of seen.slice(-count)) history.delete(key(item));
  }
  return history;
}

function projectName(cwd: string): string {
  const normalized = cwd.replace(/[\\/]+$/u, "");
  const name = normalized.split(/[\\/]/u).at(-1)?.trim();
  return name ? name.slice(0, 240) : "CodexHost";
}

function sessionState(
  running: boolean,
  waiting: boolean,
  turnStatus: string | undefined,
): Session["state"] {
  if (waiting) return "waiting";
  if (running) return "running";
  if (turnStatus === "failed") return "failed";
  if (turnStatus === "completed") return "completed";
  return "idle";
}
