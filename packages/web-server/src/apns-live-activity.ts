/**
 * Remote iOS Live Activity state tracker driven by Host realtime events.
 *
 * Aggregates running turns and pending interactions across Threads into one
 * prioritized single-card `ContentState`, debounced to avoid APNs bursts.
 */

import type { HostClientUpdate } from "@codexhost/desktop-control";
import { TURN_NOTIFICATION_METHOD } from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import type { ApnsPushNotifier, StoredApnsDevice } from "./apns-push.ts";

const INTERACTION_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
  "codexhost/thread/questions/updated",
]);

const DEFAULT_DEBOUNCE_MS = 1500;
const ACTIVE_STALE_SECONDS = 1800;
const END_DISMISSAL_SECONDS = 90;
const END_STALE_SECONDS = 120;
const LIVE_ACTIVITY_ATTRIBUTES_TYPE = "CodexHostLiveActivityAttributes";

export interface LiveActivityContentState {
  phase: "running" | "needs_you" | "completed" | "error";
  title: string;
  subtitle: string;
  runningCount: number;
  pendingCount: number;
  sessionId: string;
  roomId: string;
  updatedAt: number;
}

export interface LiveActivityInteractionSync {
  sessionId: string;
  roomId?: string;
  title: string;
  pendingCount: number;
}

interface TrackedThread {
  sessionId: string;
  roomId: string;
  title: string;
  running: boolean;
  pendingCount: number;
  lastError: boolean;
  updatedAt: number;
}

export interface ApnsLiveActivityTrackerOptions {
  debounceMs?: number;
  now?: () => number;
}

export class ApnsLiveActivityTracker {
  private readonly unsubscribeRealtime: () => void;
  private readonly unsubscribeDevices: () => void;
  private readonly debounceMs: number;
  private readonly now: () => number;
  private readonly threads = new Map<string, TrackedThread>();
  private readonly reads = new Map<string, Promise<void>>();
  /** Push-to-start tokens already triggered in the current active episode. */
  private readonly startedTokensByDevice = new Map<string, string>();
  /** Last delivered active signature per device to suppress duplicate pushes. */
  private readonly lastActiveSignatureByDevice = new Map<string, string>();
  /** Devices with an active episode awaiting confirmed terminal `end` delivery. */
  private readonly pendingEndDevices = new Map<
    string,
    ReturnType<ApnsLiveActivityTracker["computeSummary"]>
  >();
  private timer: NodeJS.Timeout | undefined;
  private epoch: string | undefined;
  private online = false;
  private generation = 0;
  private closed = false;
  private wasActive = false;
  private lastEndedThreadId: string | undefined;

  constructor(
    private readonly host: NonNullable<ChHostClient["realtime"]>,
    private readonly apns: ApnsPushNotifier,
    options: ApnsLiveActivityTrackerOptions = {},
  ) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.now = options.now ?? (() => Date.now());
    this.unsubscribeRealtime = host.subscribe((event) => this.receive(event));
    this.unsubscribeDevices = apns.onDeviceRegistered((device) => this.onDeviceUpdated(device));
  }

  /** Receives pending interaction counts already read by `ChPushNotifications`. */
  syncInteractions(update: LiveActivityInteractionSync): void {
    if (this.closed) return;
    const current = this.ensureThread(update.sessionId);
    if (update.title) current.title = update.title;
    if (update.roomId !== undefined) current.roomId = update.roomId;
    const changed = current.pendingCount !== update.pendingCount;
    current.pendingCount = update.pendingCount;
    current.updatedAt = this.now();
    if (changed && this.apns.hasLiveActivityDevices) {
      this.scheduleFlush();
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.unsubscribeRealtime();
    this.unsubscribeDevices();
    this.reads.clear();
    this.threads.clear();
    this.startedTokensByDevice.clear();
    this.lastActiveSignatureByDevice.clear();
    this.pendingEndDevices.clear();
  }

  private hasActiveThreads(): boolean {
    for (const thread of this.threads.values()) {
      if (thread.running || thread.pendingCount > 0) return true;
    }
    return false;
  }

  private onDeviceUpdated(device: StoredApnsDevice): void {
    if (this.closed) return;
    if (device.activityToken !== undefined) {
      // Once iOS registers a concrete activity token, clear any push-to-start latch.
      this.startedTokensByDevice.delete(device.deviceId);
    }
    this.lastActiveSignatureByDevice.delete(device.deviceId);
    if (!device.preferences.liveActivityEnabled) {
      this.pendingEndDevices.delete(device.deviceId);
      return;
    }
    if (this.wasActive || this.hasActiveThreads() || this.pendingEndDevices.has(device.deviceId)) {
      if (this.apns.hasLiveActivityDevices) {
        for (const thread of this.threads.values()) {
          if ((thread.running || thread.pendingCount > 0) && !thread.title) {
            this.queueSnapshotRead(thread.sessionId, this.generation);
          }
        }
      }
      this.scheduleFlush();
    }
  }

  private ensureThread(sessionId: string): TrackedThread {
    let entry = this.threads.get(sessionId);
    if (entry === undefined) {
      entry = {
        sessionId,
        roomId: "",
        title: "",
        running: false,
        pendingCount: 0,
        lastError: false,
        updatedAt: this.now(),
      };
      this.threads.set(sessionId, entry);
    }
    return entry;
  }

  private receive(event: HostClientUpdate): void {
    if (this.closed) return;
    if (event.type === "connection") {
      this.online = event.online;
      if (!event.online) this.generation += 1;
      return;
    }
    if (event.type === "hello") {
      if (this.epoch !== event.cursor.epoch) {
        this.epoch = event.cursor.epoch;
        this.generation += 1;
        this.threads.clear();
        return;
      }
      if (event.reset) {
        this.generation += 1;
        if (this.apns.hasLiveActivityDevices) {
          for (const threadId of this.threads.keys()) {
            this.queueSnapshotRead(threadId, this.generation);
          }
        } else {
          this.threads.clear();
        }
      }
      return;
    }
    if (event.cursor.epoch !== this.epoch) return;

    if (event.type === "group-turn-notification") {
      const entry = this.ensureThread(event.threadId);
      if (event.roomId) entry.roomId = event.roomId;
      entry.running = false;
      entry.lastError = event.failed === true;
      entry.updatedAt = this.now();
      this.lastEndedThreadId = event.threadId;
      if (this.apns.hasLiveActivityDevices) {
        this.queueSnapshotRead(event.threadId, this.generation);
      }
      return;
    }

    if (event.type !== "changed") return;

    if (event.method === "turn/started") {
      const entry = this.ensureThread(event.threadId);
      entry.running = true;
      entry.lastError = false;
      entry.updatedAt = this.now();
      if (this.apns.hasLiveActivityDevices) {
        if (!entry.title) this.queueSnapshotRead(event.threadId, this.generation);
        this.scheduleFlush();
      }
      return;
    }

    if (event.method === "turn/completed" || event.method === TURN_NOTIFICATION_METHOD) {
      const entry = this.ensureThread(event.threadId);
      entry.running = false;
      if (event.completedTurn?.status === "failed") {
        entry.lastError = true;
      } else if (event.completedTurn?.status === "completed") {
        entry.lastError = false;
      }
      entry.updatedAt = this.now();
      this.lastEndedThreadId = event.threadId;
      if (this.apns.hasLiveActivityDevices) {
        this.queueSnapshotRead(event.threadId, this.generation);
        this.scheduleFlush();
      }
      return;
    }

    if (
      event.method === "thread/status/changed" ||
      event.method === "serverRequest/resolved" ||
      INTERACTION_METHODS.has(event.method)
    ) {
      if (INTERACTION_METHODS.has(event.method)) {
        const entry = this.ensureThread(event.threadId);
        if (entry.pendingCount === 0) entry.pendingCount = 1;
        entry.updatedAt = this.now();
      }
      if (this.apns.hasLiveActivityDevices) {
        this.queueSnapshotRead(event.threadId, this.generation);
        this.scheduleFlush();
      }
    }
  }

  private queueSnapshotRead(threadId: string, generation: number): void {
    const reading = (this.reads.get(threadId) ?? Promise.resolve())
      .then(() => this.refreshThreadSnapshot(threadId, generation))
      .catch(() => undefined)
      .finally(() => {
        if (this.reads.get(threadId) === reading) this.reads.delete(threadId);
      });
    this.reads.set(threadId, reading);
  }

  private async refreshThreadSnapshot(threadId: string, generation: number): Promise<void> {
    if (this.closed || !this.online || this.generation !== generation) return;
    const snapshot = await this.host.snapshot(threadId, { truncateToolOutput: true });
    if (this.closed || !this.online || this.generation !== generation) return;
    const entry = this.ensureThread(threadId);
    entry.title = threadListTitle({ ...snapshot.thread, id: threadId });
    entry.pendingCount = snapshot.interactions.length;
    const latestTurn = snapshot.turnsPage.data[0];
    if (latestTurn !== undefined) {
      if (latestTurn.status === "inProgress") {
        entry.running = true;
        entry.lastError = false;
      } else {
        if (entry.running) this.lastEndedThreadId = threadId;
        entry.running = false;
        if (latestTurn.status === "failed") entry.lastError = true;
        else if (latestTurn.status === "completed") entry.lastError = false;
      }
    }
    entry.updatedAt = this.now();
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.closed || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.debounceMs);
    this.timer.unref?.();
  }

  private computeSummary(): {
    active: boolean;
    phase: LiveActivityContentState["phase"];
    title: string;
    subtitle: string;
    runningCount: number;
    pendingCount: number;
    sessionId: string;
    roomId: string;
  } {
    let runningCount = 0;
    let pendingCount = 0;
    let latestPending: TrackedThread | undefined;
    let latestRunning: TrackedThread | undefined;
    let latestAny: TrackedThread | undefined;

    for (const thread of this.threads.values()) {
      if (latestAny === undefined || thread.updatedAt >= latestAny.updatedAt) {
        latestAny = thread;
      }
      if (thread.running) {
        runningCount += 1;
        if (latestRunning === undefined || thread.updatedAt >= latestRunning.updatedAt) {
          latestRunning = thread;
        }
      }
      if (thread.pendingCount > 0) {
        pendingCount += thread.pendingCount;
        if (latestPending === undefined || thread.updatedAt >= latestPending.updatedAt) {
          latestPending = thread;
        }
      }
    }

    if (pendingCount > 0 && latestPending !== undefined) {
      return {
        active: true,
        phase: "needs_you",
        title: latestPending.title,
        subtitle: "等待处理",
        runningCount,
        pendingCount,
        sessionId: latestPending.sessionId,
        roomId: latestPending.roomId,
      };
    }

    if (runningCount > 0 && latestRunning !== undefined) {
      return {
        active: true,
        phase: "running",
        title: latestRunning.title,
        subtitle: runningCount > 1 ? `${String(runningCount)} 个任务运行中` : "运行中",
        runningCount,
        pendingCount: 0,
        sessionId: latestRunning.sessionId,
        roomId: latestRunning.roomId,
      };
    }

    const ended =
      (this.lastEndedThreadId !== undefined
        ? this.threads.get(this.lastEndedThreadId)
        : undefined) ?? latestAny;
    const isError = ended?.lastError === true;
    return {
      active: false,
      phase: isError ? "error" : "completed",
      title: ended?.title ?? "",
      subtitle: isError ? "运行失败" : "已完成",
      runningCount: 0,
      pendingCount: 0,
      sessionId: ended?.sessionId ?? "",
      roomId: ended?.roomId ?? "",
    };
  }

  private buildContentState(
    summary: ReturnType<ApnsLiveActivityTracker["computeSummary"]>,
    device: StoredApnsDevice,
    nowSec: number,
  ): LiveActivityContentState {
    const title = device.preferences.hideTitles
      ? this.apns.hostName
      : summary.title || this.apns.hostName;
    return {
      phase: summary.phase,
      title,
      subtitle: summary.subtitle,
      runningCount: summary.runningCount,
      pendingCount: summary.pendingCount,
      sessionId: summary.sessionId,
      roomId: summary.roomId,
      updatedAt: nowSec,
    };
  }

  /** Exposed for deterministic unit tests; normally invoked via the debounce timer. */
  async flush(): Promise<void> {
    if (this.closed) return;
    const summary = this.computeSummary();
    const nowSec = Math.floor(this.now() / 1000);
    const devices = this.apns
      .listDevices()
      .filter((device) => device.preferences.liveActivityEnabled);

    if (summary.active) {
      this.wasActive = true;
      this.pendingEndDevices.clear();
      await Promise.all(
        devices.map(async (device) => {
          let targetDevice = device;
          const contentState = this.buildContentState(summary, targetDevice, nowSec);
          if (targetDevice.activityToken !== undefined) {
            const signature = JSON.stringify([
              "update",
              targetDevice.activityToken,
              contentState.phase,
              contentState.title,
              contentState.subtitle,
              contentState.runningCount,
              contentState.pendingCount,
              contentState.sessionId,
              contentState.roomId,
            ]);
            if (this.lastActiveSignatureByDevice.get(targetDevice.deviceId) === signature) return;
            const result = await this.apns.sendLiveActivity(targetDevice, "activityToken", {
              timestamp: nowSec,
              event: "update",
              "stale-date": nowSec + ACTIVE_STALE_SECONDS,
              "content-state": contentState,
            });
            if (result.ok) {
              this.lastActiveSignatureByDevice.set(targetDevice.deviceId, signature);
              return;
            }
            if (!result.gone) return;
            this.lastActiveSignatureByDevice.delete(targetDevice.deviceId);
            this.startedTokensByDevice.delete(targetDevice.deviceId);
            const refreshed = this.apns
              .listDevices()
              .find((entry) => entry.deviceId === targetDevice.deviceId);
            if (refreshed === undefined || !refreshed.preferences.liveActivityEnabled) return;
            if (refreshed.activityToken !== undefined) return;
            targetDevice = refreshed;
          }
          if (targetDevice.pushToStartToken !== undefined) {
            if (
              this.startedTokensByDevice.get(targetDevice.deviceId) ===
              targetDevice.pushToStartToken
            ) {
              return;
            }
            const result = await this.apns.sendLiveActivity(targetDevice, "pushToStartToken", {
              timestamp: nowSec,
              event: "start",
              "stale-date": nowSec + ACTIVE_STALE_SECONDS,
              "attributes-type": LIVE_ACTIVITY_ATTRIBUTES_TYPE,
              attributes: {
                hostId: this.apns.hostId,
                hostName: this.apns.hostName,
              },
              "content-state": contentState,
            });
            if (result.ok) {
              this.startedTokensByDevice.set(targetDevice.deviceId, targetDevice.pushToStartToken);
            }
          }
        }),
      );
      return;
    }

    if (this.wasActive) {
      this.wasActive = false;
      for (const device of devices) {
        if (device.activityToken !== undefined || this.startedTokensByDevice.has(device.deviceId)) {
          this.pendingEndDevices.set(device.deviceId, summary);
        }
      }
      this.startedTokensByDevice.clear();
      this.lastActiveSignatureByDevice.clear();
    }
    if (this.pendingEndDevices.size === 0) return;

    const devicesById = new Map(devices.map((device) => [device.deviceId, device]));
    await Promise.all(
      [...this.pendingEndDevices.entries()].map(async ([deviceId, endSummary]) => {
        const device = devicesById.get(deviceId);
        if (device === undefined) {
          this.pendingEndDevices.delete(deviceId);
          return;
        }
        if (device.activityToken === undefined) return;
        const contentState = this.buildContentState(endSummary, device, nowSec);
        const result = await this.apns.sendLiveActivity(device, "activityToken", {
          timestamp: nowSec,
          event: "end",
          "dismissal-date": nowSec + END_DISMISSAL_SECONDS,
          "stale-date": nowSec + END_STALE_SECONDS,
          "content-state": contentState,
        });
        if (result.ok || result.gone) {
          this.pendingEndDevices.delete(deviceId);
        }
      }),
    );
  }
}
