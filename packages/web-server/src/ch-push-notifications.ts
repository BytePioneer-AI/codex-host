import { createHash } from "node:crypto";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import {
  peerExtensionNotificationSchema,
  TURN_NOTIFICATION_METHOD,
  type PeerExtensionNotification,
} from "@codexhost/shared-contracts";
import type { ApnsPushNotifier, LiveActivityInteractionSync } from "./apns-push.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { PushMessage, PushNotifier } from "./push.ts";
import { ChThreadTree } from "./ch-thread-tree.ts";
import { threadListTitle } from "./ch-thread-title.ts";

const INTERACTION_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
  "codexhost/thread/questions/updated",
]);

const NOTIFICATION_EVENT_ID_DOMAIN = "codexhost-notification-event-v1\0";
const APNS_COLLAPSE_ID_DOMAIN = "codexhost-apns-collapse-v1\0";

export interface ChNotificationMeta {
  /** Stable, opaque identifier for one business notification across local and peer hosts. */
  readonly eventId: string;
}

/** Derives a stable, path-free event identity from Host dedup state and mapped session/room IDs. */
export function deriveNotificationEventId(
  epoch: string,
  sessionId: string,
  roomId: string | undefined,
  category: "turn" | "interaction",
  itemId: string | number,
): string {
  return createHash("sha256")
    .update(NOTIFICATION_EVENT_ID_DOMAIN)
    .update(JSON.stringify([epoch, sessionId, roomId ?? null, category, itemId]))
    .digest("hex")
    .slice(0, 32);
}

/** Derives a 64-byte peer-invariant APNs collapse ID from source-host event coordinates. */
export function deriveApnsCollapseId(
  epoch: string,
  threadId: string,
  roomId: string | undefined,
  category: "turn" | "interaction",
  itemId: string | number,
): string {
  return createHash("sha256")
    .update(APNS_COLLAPSE_ID_DOMAIN)
    .update(JSON.stringify([epoch, threadId, roomId ?? null, category, itemId]))
    .digest("hex");
}

export type GroupMemberMuteDecision = boolean | "defer" | "defer-stale";

const MAX_DEFERRED_STALE_RETRIES = 3;
const DEFAULT_DEFERRED_RETRY_BASE_MS = 1_000;

interface DeferredStandaloneTurn {
  readonly eventId: string;
  readonly collapseId: string;
  readonly message: PushMessage;
  readonly sessionId: string;
  readonly rawThreadId: string;
  readonly childSession: boolean;
  readonly epoch: string;
  readonly generation: number;
}

export interface ChPushNotificationOptions {
  /** Only the watcher for a paired Peer may forward notifications to local extensions. */
  peerExtensions?:
    | {
        sourceHostId: string;
        grant(): object | undefined;
        notify(event: PeerExtensionNotification): Promise<void>;
      }
    | undefined;
  /** Optional iOS APNs notifier sharing the same deduplicated notifications. */
  apns?: Pick<ApnsPushNotifier, "hasActiveAlertDevices" | "notify">;
  /** Invoked when a snapshot reads a thread's current pending interaction count. */
  onInteractions?: (update: LiveActivityInteractionSync) => void;
  /** Invoked for every deduplicated notification, e.g. to broadcast to online EventHub clients. */
  onNotification?: (message: PushMessage, meta: ChNotificationMeta) => void;
  /** Returns true when online listeners want notifications even with zero Web Push subscriptions. */
  hasListeners?: () => boolean;
  /** Maps a Host threadId to the client-facing session/tag ID (e.g. remoteSessionId for Peers). */
  sessionId?: (threadId: string) => string;
  /** Maps a Host roomId to the client-facing room ID (e.g. remoteGroupRoomId for Peers). */
  roomId?: (roomId: string) => string;
  /** Stable computer identity attached to Web Push payloads and click URLs. */
  hostId?: () => string;
  /** Friendly computer name attached to Web Push payloads for multi-host disambiguation. */
  hostName?: () => string;
  /** When true, mute routine group member turn completions across all channels while keeping approvals, questions, failures, and settled group summaries. */
  muteGroupMemberNotifications?: () => Promise<boolean> | boolean;
  /** Returns true when a client-facing sessionId should be muted as a group member session, or "defer" / "defer-stale" when a sole-active remote leader turn should wait for room settlement before deciding. */
  isGroupMemberSession?: (
    sessionId: string,
  ) => Promise<GroupMemberMuteDecision> | GroupMemberMuteDecision;
  /** Base delay in ms for bounded retries when visibility lookup falls back to a stale defer snapshot. */
  deferredRetryBaseMs?: number;
}

/** Push follows the shared Host, not browser history subscriptions. Only terminal
 * and interaction invalidations read a bounded snapshot; token deltas do not. */
export class ChPushNotifications {
  private readonly unsubscribe: () => void;
  private readonly peerExtensions: ChPushNotificationOptions["peerExtensions"];
  private readonly apns: Pick<ApnsPushNotifier, "hasActiveAlertDevices" | "notify"> | undefined;
  private readonly onInteractions: ((update: LiveActivityInteractionSync) => void) | undefined;
  private readonly onNotification:
    ((message: PushMessage, meta: ChNotificationMeta) => void) | undefined;
  private readonly hasOnlineListeners: () => boolean;
  private readonly mapSessionId: (threadId: string) => string;
  private readonly mapRoomId: (roomId: string) => string;
  private readonly hostIdProvider: (() => string) | undefined;
  private readonly hostNameProvider: (() => string) | undefined;
  private readonly muteGroupMemberNotificationsProvider:
    (() => Promise<boolean> | boolean) | undefined;
  private readonly isGroupMemberSessionProvider:
    ((sessionId: string) => Promise<GroupMemberMuteDecision> | GroupMemberMuteDecision) | undefined;
  private readonly reads = new Map<string, Promise<void>>();
  private readonly delivered = new Set<string>();
  private readonly suppressedUnsettledTurns = new Set<string>();
  private readonly deferredStandaloneTurns = new Map<string, DeferredStandaloneTurn>();
  private readonly deferredRetryBaseMs: number;
  private deferredRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private deferredStaleRetries = 0;
  private visibilityVersion = 0;
  private recheckingDeferred = false;
  private epoch: string | undefined;
  private sequence = 0;
  private generation = 0;
  private online = false;
  private closed = false;

  constructor(
    private readonly host: NonNullable<ChHostClient["realtime"]>,
    private readonly push: Pick<
      PushNotifier,
      "subscriptionCount" | "hasMutedChildSessions" | "notify"
    >,
    options: ChPushNotificationOptions = {},
  ) {
    this.peerExtensions = options.peerExtensions;
    this.apns = options.apns;
    this.onInteractions = options.onInteractions;
    this.onNotification = options.onNotification;
    this.hasOnlineListeners =
      options.hasListeners ?? (options.onNotification ? () => true : () => false);
    this.mapSessionId = options.sessionId ?? ((threadId) => threadId);
    this.mapRoomId = options.roomId ?? ((roomId) => roomId);
    this.hostIdProvider = options.hostId;
    this.hostNameProvider = options.hostName;
    this.muteGroupMemberNotificationsProvider = options.muteGroupMemberNotifications;
    this.isGroupMemberSessionProvider = options.isGroupMemberSession;
    this.deferredRetryBaseMs = options.deferredRetryBaseMs ?? DEFAULT_DEFERRED_RETRY_BASE_MS;
    this.unsubscribe = host.subscribe((event) => this.receive(event));
  }

  private shouldNotify(): boolean {
    return (
      this.push.subscriptionCount > 0 ||
      this.apns?.hasActiveAlertDevices === true ||
      this.hasOnlineListeners()
    );
  }

  private receive(event: HostClientUpdate): void {
    if (this.closed) return;
    if (event.type === "connection") {
      this.online = event.online;
      if (!event.online) this.generation++;
      return;
    }
    if (event.type === "hello") {
      if (this.epoch !== event.cursor.epoch) {
        this.epoch = event.cursor.epoch;
        this.delivered.clear();
        this.suppressedUnsettledTurns.clear();
        this.clearDeferredStandalone();
        this.sequence = 0;
        this.generation++;
      }
      // A full reset has no replay. Do not infer completions from old history.
      if (event.reset) this.sequence = event.cursor.sequence;
      return;
    }
    if (
      (event.type !== "changed" && event.type !== "group-turn-notification") ||
      event.cursor.epoch !== this.epoch ||
      event.cursor.sequence <= this.sequence
    )
      return;
    this.sequence = event.cursor.sequence;
    if (event.type === "changed") {
      if (event.method === "turn/completed") {
        if (event.groupNotificationPending === true || event.groupNotificationSuppressed === true) {
          return;
        }
      } else if (event.method === TURN_NOTIFICATION_METHOD) {
        if (!event.completedTurn) return;
      } else if (!INTERACTION_METHODS.has(event.method)) {
        return;
      }
    } else if (event.silent) {
      return;
    }
    // Capture before the per-thread queue. A later grant cannot authorize an older event.
    const grant = this.peerExtensions?.grant();
    if (!grant && !this.shouldNotify()) return;
    const generation = this.generation;
    const reading = (this.reads.get(event.threadId) ?? Promise.resolve())
      .then(() => this.reconcile(event, generation, grant))
      .catch((error: unknown) => {
        console.error("[push] Host notification failed", event.threadId, error);
      })
      .finally(() => {
        if (this.reads.get(event.threadId) === reading) this.reads.delete(event.threadId);
      });
    this.reads.set(event.threadId, reading);
  }

  private async shouldMuteGroupMemberNotifications(): Promise<boolean> {
    if (this.muteGroupMemberNotificationsProvider === undefined) return false;
    try {
      return (await this.muteGroupMemberNotificationsProvider()) === true;
    } catch {
      return false;
    }
  }

  /** Re-evaluates any deferred standalone remote-leader notifications after local group room state changes. */
  notifyGroupVisibilityChanged(): void {
    this.visibilityVersion += 1;
    this.clearDeferredRetryTimer();
    this.deferredStaleRetries = 0;
    if (this.closed || this.deferredStandaloneTurns.size === 0) return;
    void this.recheckDeferredStandalone();
  }

  private clearDeferredRetryTimer(): void {
    if (this.deferredRetryTimer !== undefined) {
      clearTimeout(this.deferredRetryTimer);
      this.deferredRetryTimer = undefined;
    }
  }

  private clearDeferredStandalone(): void {
    this.clearDeferredRetryTimer();
    this.deferredStaleRetries = 0;
    this.deferredStandaloneTurns.clear();
  }

  private scheduleDeferredStaleRetry(): void {
    if (
      this.closed ||
      this.deferredStandaloneTurns.size === 0 ||
      this.deferredRetryTimer !== undefined ||
      this.deferredStaleRetries >= MAX_DEFERRED_STALE_RETRIES
    ) {
      return;
    }
    const delayMs = this.deferredRetryBaseMs * 2 ** this.deferredStaleRetries;
    this.deferredStaleRetries += 1;
    this.deferredRetryTimer = setTimeout(() => {
      this.deferredRetryTimer = undefined;
      if (this.closed || this.deferredStandaloneTurns.size === 0) return;
      this.visibilityVersion += 1;
      void this.recheckDeferredStandalone();
    }, delayMs);
    this.deferredRetryTimer.unref?.();
  }

  private async resolveGroupMemberMute(
    sessionId: string,
    rawThreadId: string,
    parentThreadId: string | undefined,
    tree: ChThreadTree | undefined,
  ): Promise<GroupMemberMuteDecision> {
    if (this.isGroupMemberSessionProvider === undefined) return false;
    const check = async (candidateSessionId: string): Promise<GroupMemberMuteDecision> => {
      try {
        const result = await this.isGroupMemberSessionProvider!(candidateSessionId);
        return result === "defer" || result === "defer-stale" ? result : result === true;
      } catch {
        return false;
      }
    };
    const direct = await check(sessionId);
    if (direct !== false) return direct;
    const visited = new Set<string>([rawThreadId]);
    let cursor: string | null | undefined = parentThreadId ?? tree?.parent(rawThreadId);
    while (typeof cursor === "string" && cursor.length > 0 && !visited.has(cursor)) {
      visited.add(cursor);
      if ((await check(this.mapSessionId(cursor))) !== false) return true;
      cursor = tree?.parent(cursor);
    }
    return false;
  }

  private async deliverNotification(input: {
    readonly sessionId: string;
    readonly targetRoomId: string | undefined;
    readonly eventId: string;
    readonly collapseId: string;
    readonly message: PushMessage;
    readonly childSession: boolean;
  }): Promise<void> {
    const { sessionId, targetRoomId, eventId, collapseId, message, childSession } = input;
    const hostId = this.hostIdProvider?.().trim() || undefined;
    const hostName = this.hostNameProvider?.().trim() || undefined;
    const queryParts: string[] = [];
    if (hostId !== undefined) queryParts.push(`hostId=${encodeURIComponent(hostId)}`);
    if (targetRoomId !== undefined) {
      queryParts.push(`room=${encodeURIComponent(targetRoomId)}`);
    } else {
      queryParts.push(`session=${encodeURIComponent(sessionId)}`);
    }
    const fullMessage: PushMessage = {
      ...message,
      ...(hostId !== undefined ? { hostId } : {}),
      ...(hostName !== undefined ? { hostName } : {}),
      tag: sessionId,
      sessionId,
      ...(targetRoomId !== undefined ? { roomId: targetRoomId } : {}),
      url: `./?${queryParts.join("&")}`,
    };
    if (this.onNotification !== undefined) {
      try {
        this.onNotification(fullMessage, { eventId });
      } catch (error: unknown) {
        console.error("[push] Online notification listener failed", sessionId, error);
      }
    }
    if (this.push.subscriptionCount > 0) {
      await this.push.notify(fullMessage, {
        childSession: targetRoomId === undefined && childSession,
      });
    }
    if (this.apns?.hasActiveAlertDevices) {
      await this.apns.notify({ ...fullMessage, collapseId });
    }
  }

  private async recheckDeferredStandalone(): Promise<void> {
    if (this.recheckingDeferred) return;
    this.recheckingDeferred = true;
    let sawStaleDefer = false;
    try {
      while (!this.closed && this.deferredStandaloneTurns.size > 0) {
        const startVersion = this.visibilityVersion;
        sawStaleDefer = false;
        for (const [sessionId, pending] of [...this.deferredStandaloneTurns]) {
          if (this.closed) return;
          if (pending.epoch !== this.epoch || !this.current(pending.generation)) {
            if (this.deferredStandaloneTurns.get(sessionId) === pending) {
              this.deferredStandaloneTurns.delete(sessionId);
            }
            continue;
          }
          const stillMuted = await this.shouldMuteGroupMemberNotifications();
          const decision = stillMuted
            ? await this.resolveGroupMemberMute(
                sessionId,
                pending.rawThreadId,
                undefined,
                undefined,
              )
            : false;
          if (this.deferredStandaloneTurns.get(sessionId) !== pending) continue;
          if (decision === "defer") continue;
          if (decision === "defer-stale") {
            sawStaleDefer = true;
            continue;
          }
          this.deferredStandaloneTurns.delete(sessionId);
          if (
            decision === false &&
            pending.epoch === this.epoch &&
            this.current(pending.generation) &&
            this.shouldNotify()
          ) {
            // Fire delivery outside the recheck loop so slow network push/APNs calls never block other rooms' visibility transitions.
            void this.deliverNotification({
              sessionId: pending.sessionId,
              targetRoomId: undefined,
              eventId: pending.eventId,
              collapseId: pending.collapseId,
              message: pending.message,
              childSession: pending.childSession,
            }).catch((error: unknown) => {
              console.error(
                "[push] Failed to deliver deferred group notification",
                pending.sessionId,
                error,
              );
            });
          }
        }
        if (this.visibilityVersion === startVersion) break;
      }
    } catch (error: unknown) {
      console.error("[push] Failed to recheck deferred group notification", error);
    } finally {
      this.recheckingDeferred = false;
    }
    if (this.deferredStandaloneTurns.size === 0) {
      this.clearDeferredRetryTimer();
      this.deferredStaleRetries = 0;
    } else if (sawStaleDefer) {
      this.scheduleDeferredStaleRetry();
    }
  }

  private current(generation: number): boolean {
    return !this.closed && this.online && this.generation === generation;
  }

  private async reconcile(
    event: Extract<HostClientUpdate, { type: "changed" | "group-turn-notification" }>,
    generation: number,
    grant: object | undefined,
  ): Promise<void> {
    if (!this.current(generation)) return;
    const webDelivery = this.shouldNotify();
    if (!webDelivery && (!grant || this.peerExtensions?.grant() !== grant)) return;
    const snapshot = await this.host.snapshot(event.threadId, { truncateToolOutput: true });
    if (!this.current(generation) || snapshot.cursor.epoch !== event.cursor.epoch) return;
    const title = webDelivery ? threadListTitle({ ...snapshot.thread, id: event.threadId }) : "";
    const sessionId = this.mapSessionId(event.threadId);
    const rawRoomId = event.type === "group-turn-notification" ? event.roomId : undefined;
    const roomId = rawRoomId === undefined ? undefined : this.mapRoomId(rawRoomId);
    this.onInteractions?.({
      sessionId,
      ...(roomId !== undefined ? { roomId } : {}),
      title,
      pendingCount: snapshot.interactions.length,
    });
    const messages: Array<{
      key: string;
      eventId: string;
      collapseId: string;
      message: PushMessage;
      roomId?: string;
    }> = [];
    if (
      event.type === "group-turn-notification" ||
      event.method === TURN_NOTIFICATION_METHOD ||
      (event.method === "turn/completed" && !event.delegationNotificationSuppressed)
    ) {
      // Older Hosts only invalidate the snapshot. Its Turn page is newest first.
      const turn =
        event.type === "group-turn-notification"
          ? snapshot.turnsPage.data.find(
              (value) => value.id === event.turnId && value.status !== "inProgress",
            )
          : (event.completedTurn ??
            snapshot.turnsPage.data.find((value) => value.status !== "inProgress"));
      const status =
        turn !== undefined
          ? turn.status
          : event.type === "group-turn-notification" && event.failed !== undefined
            ? event.failed
              ? "failed"
              : "completed"
            : undefined;
      if (status === "completed" || status === "failed") {
        const turnId = event.type === "group-turn-notification" ? event.turnId : turn!.id;
        messages.push({
          key: JSON.stringify([event.cursor.epoch, event.threadId, "turn", turnId]),
          eventId: deriveNotificationEventId(event.cursor.epoch, sessionId, roomId, "turn", turnId),
          collapseId: deriveApnsCollapseId(
            event.cursor.epoch,
            event.threadId,
            rawRoomId,
            "turn",
            turnId,
          ),
          ...(roomId !== undefined ? { roomId } : {}),
          message: {
            kind: status === "failed" ? "error" : "turn",
            title,
            body: status === "failed" ? "运行失败" : "已回复",
          },
        });
      }
    }
    if (event.type === "changed" && event.method !== TURN_NOTIFICATION_METHOD) {
      for (const pending of snapshot.interactions)
        messages.push({
          key: JSON.stringify([
            event.cursor.epoch,
            event.threadId,
            "interaction",
            pending.requestId,
          ]),
          eventId: deriveNotificationEventId(
            event.cursor.epoch,
            sessionId,
            undefined,
            "interaction",
            pending.requestId,
          ),
          collapseId: deriveApnsCollapseId(
            event.cursor.epoch,
            event.threadId,
            undefined,
            "interaction",
            pending.requestId,
          ),
          message: {
            kind: pending.kind,
            title,
            body: pending.kind === "approval" ? "待授权" : "待回答",
          },
        });
    }
    const isSettledGroupNotification =
      event.type === "group-turn-notification" && event.roomSettled === true;
    const isPendingDelivery = (key: string): boolean =>
      !this.delivered.has(key) ||
      (isSettledGroupNotification && this.suppressedUnsettledTurns.has(key));
    const hasUndeliveredMessages = messages.some(({ key }) => isPendingDelivery(key));
    const hasUndeliveredRoutineTurn = messages.some(
      ({ key, message }) => isPendingDelivery(key) && message.kind === "turn",
    );
    const muteGroupMembers =
      webDelivery && hasUndeliveredRoutineTurn
        ? await this.shouldMuteGroupMemberNotifications()
        : false;
    if (!this.current(generation)) return;
    let childSession =
      Boolean(snapshot.thread.parentThreadId) ||
      snapshot.thread.threadSource === "subAgentThreadSpawn";
    const visibilityVersionBefore = this.visibilityVersion;
    const directGroupMemberMute: GroupMemberMuteDecision =
      muteGroupMembers &&
      roomId === undefined &&
      hasUndeliveredRoutineTurn &&
      this.isGroupMemberSessionProvider !== undefined
        ? await this.resolveGroupMemberMute(sessionId, event.threadId, undefined, undefined)
        : false;
    let threadTree: ChThreadTree | undefined;
    const needThreadTree =
      roomId === undefined &&
      hasUndeliveredMessages &&
      ((!childSession && this.push.hasMutedChildSessions) ||
        (muteGroupMembers &&
          hasUndeliveredRoutineTurn &&
          directGroupMemberMute === false &&
          this.isGroupMemberSessionProvider !== undefined));
    if (needThreadTree) {
      // Delegation parents are separate from native Subagent metadata. The sidebar may be closed.
      const tree = new ChThreadTree(this.host);
      try {
        await tree.refresh();
        threadTree = tree;
        if (!childSession) childSession = tree.parent(event.threadId) !== null;
      } catch (error) {
        // Do not lose approvals for unrelated top-level sessions if the tree is unavailable.
        console.error("[push] Could not read thread tree", error);
      }
    }
    const standaloneGroupMemberMute: GroupMemberMuteDecision =
      directGroupMemberMute !== false
        ? directGroupMemberMute
        : muteGroupMembers && roomId === undefined && hasUndeliveredRoutineTurn
          ? await this.resolveGroupMemberMute(
              sessionId,
              event.threadId,
              typeof snapshot.thread.parentThreadId === "string"
                ? snapshot.thread.parentThreadId
                : undefined,
              threadTree,
            )
          : false;
    if (!this.current(generation)) return;
    for (const { key, eventId, collapseId, message, roomId: targetRoomId } of messages) {
      if (!this.current(generation)) return;
      const isDeferredSettlement =
        isSettledGroupNotification && this.suppressedUnsettledTurns.has(key);
      if (this.delivered.has(key) && !isDeferredSettlement) continue;
      if (isDeferredSettlement) {
        this.suppressedUnsettledTurns.delete(key);
      } else {
        this.delivered.add(key);
        if (this.delivered.size > 512) {
          const oldest = this.delivered.values().next().value;
          if (oldest !== undefined) {
            this.delivered.delete(oldest);
            this.suppressedUnsettledTurns.delete(oldest);
          }
        }
        const peer = this.peerExtensions;
        if (grant && peer && peer.grant() === grant) {
          const notification = peerExtensionNotificationSchema.safeParse({
            sourceHostId: peer.sourceHostId,
            threadId: sessionId,
            ...(targetRoomId !== undefined ? { roomId: targetRoomId } : {}),
            kind:
              message.kind === "turn"
                ? "completed"
                : message.kind === "error"
                  ? "failed"
                  : message.kind,
            key: eventId,
            epoch: event.cursor.epoch,
            revision: event.cursor.sequence,
            timestamp: Date.now(),
          });
          if (notification.success) void peer.notify(notification.data);
        }
      }
      if (!webDelivery) continue;
      if (muteGroupMembers && message.kind === "turn") {
        if (
          event.type === "group-turn-notification" &&
          targetRoomId !== undefined &&
          event.roomSettled === false
        ) {
          this.suppressedUnsettledTurns.add(key);
          if (this.suppressedUnsettledTurns.size > 512) {
            const oldest = this.suppressedUnsettledTurns.values().next().value;
            if (oldest !== undefined) this.suppressedUnsettledTurns.delete(oldest);
          }
          continue;
        }
        if (targetRoomId === undefined && standaloneGroupMemberMute !== false) {
          if (
            standaloneGroupMemberMute === "defer" ||
            standaloneGroupMemberMute === "defer-stale"
          ) {
            this.deferredStandaloneTurns.delete(sessionId);
            this.deferredStandaloneTurns.set(sessionId, {
              eventId,
              collapseId,
              message,
              sessionId,
              rawThreadId: event.threadId,
              childSession,
              epoch: event.cursor.epoch,
              generation,
            });
            if (this.deferredStandaloneTurns.size > 64) {
              const oldest = this.deferredStandaloneTurns.keys().next().value;
              if (oldest !== undefined) this.deferredStandaloneTurns.delete(oldest);
            }
            if (this.visibilityVersion !== visibilityVersionBefore) {
              void this.recheckDeferredStandalone();
            } else if (standaloneGroupMemberMute === "defer-stale") {
              this.scheduleDeferredStaleRetry();
            }
          } else {
            this.deferredStandaloneTurns.delete(sessionId);
          }
          continue;
        }
      }
      if (targetRoomId === undefined && message.kind === "turn") {
        this.deferredStandaloneTurns.delete(sessionId);
      }
      await this.deliverNotification({
        sessionId,
        targetRoomId,
        eventId,
        collapseId,
        message,
        childSession,
      });
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribe();
    this.reads.clear();
    this.delivered.clear();
    this.suppressedUnsettledTurns.clear();
    this.clearDeferredStandalone();
  }
}
