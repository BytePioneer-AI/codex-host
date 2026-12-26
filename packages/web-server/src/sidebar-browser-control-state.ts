/**
 * Collaborative tab metadata, 30-minute lease protection, and zero-extra-click user takeover
 * state machine (`idle` / `agent_driving` / `awaiting_user` / `user_control`) for one `SidebarBrowserTab`.
 */

import { randomUUID } from "node:crypto";
import type {
  SidebarBrowserActionKind,
  SidebarBrowserCollabTabSummary,
  SidebarBrowserControlMode,
  SidebarBrowserControlState,
  SidebarBrowserTakeoverReason,
  SidebarBrowserTargetRect,
} from "@codexhost/shared-contracts/sidebar-browser";

export const COLLAB_LEASE_MS = 30 * 60_000;
export const DEFAULT_THINKING_HOLD_MS = 120_000;
const CLIENT_THINKING_HOLD_MS = 12_000;
const THINKING_TRANSITION_DEBOUNCE_MS = 180;
const THINKING_ACTION_TEXT = "正在思考下一步…";

export class UserTakeoverError extends Error {
  constructor(message = "User took over browser control") {
    super(message);
    this.name = "UserTakeoverError";
  }
}

export interface CollabTabMetadata {
  readonly tabKey: string;
  readonly pageInstanceId?: string;
  readonly collabTab: boolean;
  readonly createdByAgent: boolean;
  readonly boundThreadId?: string;
  readonly boundAgentLabel?: string;
  readonly originHostId?: string;
  readonly displayUrl?: string;
  readonly actualUrl?: string;
  readonly leaseExpiresAt?: number;
}

export interface AgentRunSession {
  readonly signal: AbortSignal;
  readonly epoch: number;
  readonly isFinished: boolean;
  reportAction(
    kind: SidebarBrowserActionKind,
    text: string,
    targetRect?: SidebarBrowserTargetRect,
  ): number;
  finish(): void;
}

export interface TabControlStateInit {
  readonly tabKey: string;
  readonly collabTab?: boolean | undefined;
  readonly createdByAgent?: boolean | undefined;
  readonly boundThreadId?: string | undefined;
  readonly boundAgentLabel?: string | undefined;
  readonly originHostId?: string | undefined;
  readonly now: () => number;
  readonly thinkingHoldMs?: number | undefined;
  readonly onBroadcast: (state: SidebarBrowserControlState) => void;
  readonly onCollabChange: () => void;
  readonly onActionSeq?: (seq: number) => void;
  readonly onReleaseHeldInput?: () => void;
  readonly onReleaseViewerHeldInput?: () => void;
}

interface ActiveAgentRun {
  readonly controller: AbortController;
  readonly threadId: string;
  readonly agentLabel: string;
  actionText: string;
  actionKind: SidebarBrowserActionKind;
  targetRect?: SidebarBrowserTargetRect | undefined;
  actionSeq: number;
  readonly startedAt: number;
}

interface ThinkingHoldState {
  expiresAt: number;
  getFallbackUrl: () => string | undefined;
  readonly threadId: string;
  readonly agentLabel: string;
  actionText: string;
  actionKind: SidebarBrowserActionKind;
  targetRect?: SidebarBrowserTargetRect | undefined;
  readonly actionSeq: number;
  readonly startedAt: number;
}

interface TakeoverDetails {
  readonly reason: SidebarBrowserTakeoverReason;
  readonly previousThreadId?: string;
  readonly previousAgentLabel?: string;
  readonly tookOverAt: number;
  readonly handoffReason?: string;
}

interface HandoffDetails {
  readonly threadId: string;
  readonly agentLabel: string;
  readonly reason: string;
  readonly requestedAt: number;
}

interface ResumeTokenState {
  readonly token: string;
  readonly threadId: string;
  readonly reason?: string;
  readonly originHostId?: string;
}

export interface BrowserHandbackResumePayload {
  readonly threadId: string;
  readonly tabKey: string;
  readonly url?: string | undefined;
  readonly reason?: string | undefined;
  readonly originHostId?: string | undefined;
}

export interface HandbackResult {
  readonly state: SidebarBrowserControlState;
  readonly resume?: BrowserHandbackResumePayload | undefined;
}

function isResumableThreadId(threadId: string | undefined): threadId is string {
  return (
    typeof threadId === "string" && threadId.trim().length > 0 && !threadId.startsWith("client:")
  );
}

export interface UrlForwardMapping {
  readonly actualOrigin: string;
  readonly displayOrigin: string;
}

export class SidebarBrowserTabControlState {
  private collabTabFlag: boolean;
  private readonly createdByAgentFlag: boolean;
  private boundThreadIdValue: string | undefined;
  private boundAgentLabelValue: string | undefined;
  private originHostIdValue: string | undefined;
  private displayUrlValue: string | undefined;
  private actualUrlValue: string | undefined;
  private forwardMapping: UrlForwardMapping | undefined;
  private leaseExpiresAtValue: number | undefined;
  private updatedAtValue: number;

  private controlModeValue: SidebarBrowserControlMode = "idle";
  private controlRevision = 0;
  private controlEpochValue = 0;
  private actionSeqValue = 0;
  private needsFreshSnapshotValue = false;
  private activeRun: ActiveAgentRun | undefined;
  private thinkingHold: ThinkingHoldState | undefined;
  private handoffInfo: HandoffDetails | undefined;
  private takeoverInfo: TakeoverDetails | undefined;
  private resumeToken: ResumeTokenState | undefined;
  private readonly pendingQueue: Array<{
    readonly threadId: string;
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
  }> = [];
  private thinkingTransitionTimer: ReturnType<typeof setTimeout> | undefined;
  private thinkingHoldTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly init: TabControlStateInit) {
    const now = init.now();
    this.updatedAtValue = now;
    this.collabTabFlag = init.collabTab === true;
    this.createdByAgentFlag = init.createdByAgent === true;
    this.boundThreadIdValue = init.boundThreadId;
    this.boundAgentLabelValue = init.boundAgentLabel;
    this.originHostIdValue = init.originHostId;
    if (this.collabTabFlag) this.leaseExpiresAtValue = now + COLLAB_LEASE_MS;
  }

  get controlMode(): SidebarBrowserControlMode {
    return this.controlModeValue;
  }

  get controlEpoch(): number {
    return this.controlEpochValue;
  }

  get actionSeq(): number {
    return this.actionSeqValue;
  }

  get needsFreshSnapshot(): boolean {
    return this.needsFreshSnapshotValue;
  }

  get isCollabTab(): boolean {
    return this.collabTabFlag;
  }

  get isDrivingForTakeover(): boolean {
    return this.controlModeValue === "agent_driving" || this.thinkingHold !== undefined;
  }

  metadata(pageInstanceId: string | undefined): CollabTabMetadata {
    return {
      tabKey: this.init.tabKey,
      ...(pageInstanceId === undefined ? {} : { pageInstanceId }),
      collabTab: this.collabTabFlag,
      createdByAgent: this.createdByAgentFlag,
      ...(this.boundThreadIdValue === undefined ? {} : { boundThreadId: this.boundThreadIdValue }),
      ...(this.boundAgentLabelValue === undefined
        ? {}
        : { boundAgentLabel: this.boundAgentLabelValue }),
      ...(this.originHostIdValue === undefined ? {} : { originHostId: this.originHostIdValue }),
      ...(this.displayUrlValue === undefined ? {} : { displayUrl: this.displayUrlValue }),
      ...(this.actualUrlValue === undefined ? {} : { actualUrl: this.actualUrlValue }),
      ...(this.leaseExpiresAtValue === undefined
        ? {}
        : { leaseExpiresAt: this.leaseExpiresAtValue }),
    };
  }

  displayUrl(fallbackUrl: string | undefined): string | undefined {
    return this.displayUrlValue ?? fallbackUrl;
  }

  isProtected(now = this.init.now()): boolean {
    return (
      this.controlModeValue === "agent_driving" ||
      this.controlModeValue === "awaiting_user" ||
      this.controlModeValue === "user_control" ||
      (this.leaseExpiresAtValue !== undefined && now < this.leaseExpiresAtValue)
    );
  }

  touchLease(now = this.init.now()): void {
    this.updatedAtValue = now;
    if (this.collabTabFlag || this.controlModeValue !== "idle") {
      this.leaseExpiresAtValue = now + COLLAB_LEASE_MS;
    }
  }

  bindCollab(info: { threadId?: string; agentLabel?: string; originHostId?: string }): void {
    this.collabTabFlag = true;
    if (info.threadId !== undefined) this.boundThreadIdValue = info.threadId;
    if (info.agentLabel !== undefined) this.boundAgentLabelValue = info.agentLabel;
    if (info.originHostId !== undefined) this.originHostIdValue = info.originHostId;
    this.touchLease();
    this.init.onCollabChange();
  }

  setUrlMapping(mapping: { actualUrl: string; displayUrl: string; forwardRemote: boolean }): void {
    this.actualUrlValue = mapping.actualUrl;
    this.displayUrlValue = mapping.displayUrl;
    if (mapping.forwardRemote) {
      const actualParsed = URL.parse(mapping.actualUrl);
      const displayParsed = URL.parse(mapping.displayUrl);
      if (actualParsed && displayParsed) {
        this.forwardMapping = {
          actualOrigin: actualParsed.origin,
          displayOrigin: displayParsed.origin,
        };
      }
    } else {
      this.forwardMapping = undefined;
    }
    this.updatedAtValue = this.init.now();
  }

  get urlForwardMapping(): UrlForwardMapping | undefined {
    return this.forwardMapping;
  }

  inheritUrlForwardMapping(mapping: UrlForwardMapping | undefined): void {
    this.forwardMapping = mapping;
  }

  recordObservedUrl(actualUrl: string, displayUrl: string | undefined): void {
    this.actualUrlValue = actualUrl;
    this.displayUrlValue = displayUrl;
  }

  toDisplayUrl(rawUrl: string): string {
    const mapping = this.forwardMapping;
    if (mapping && rawUrl.startsWith(mapping.actualOrigin)) {
      return `${mapping.displayOrigin}${rawUrl.slice(mapping.actualOrigin.length)}`;
    }
    return rawUrl;
  }

  markFreshSnapshotCaptured(): void {
    if (this.controlModeValue !== "user_control") {
      this.needsFreshSnapshotValue = false;
    }
  }

  summary(
    pageInstanceId: string | undefined,
    fallbackUrl: string | undefined,
    title: string,
  ): SidebarBrowserCollabTabSummary {
    const displayUrl = this.displayUrl(fallbackUrl);
    const actionText = this.activeRun?.actionText ?? this.thinkingHold?.actionText;
    const handoffReason = this.handoffInfo?.reason ?? this.takeoverInfo?.handoffReason;
    return {
      tabKey: this.init.tabKey,
      pageInstanceId: pageInstanceId ?? "",
      collabTab: this.collabTabFlag,
      createdByAgent: this.createdByAgentFlag,
      ...(this.boundThreadIdValue === undefined ? {} : { boundThreadId: this.boundThreadIdValue }),
      ...(this.boundAgentLabelValue === undefined
        ? {}
        : { boundAgentLabel: this.boundAgentLabelValue }),
      controlMode: this.controlModeValue,
      ...(actionText === undefined ? {} : { actionText }),
      ...(handoffReason === undefined ? {} : { handoffReason }),
      ...(displayUrl === undefined ? {} : { displayUrl }),
      title,
      updatedAt: this.updatedAtValue,
    };
  }

  currentState(fallbackUrl: string | undefined): SidebarBrowserControlState {
    const driving = this.activeRun ?? this.thinkingHold;
    if (this.controlModeValue === "agent_driving" && driving !== undefined) {
      return {
        type: "control-state",
        mode: "agent_driving",
        revision: this.controlRevision,
        collabTab: this.collabTabFlag,
        threadId: driving.threadId,
        agentLabel: driving.agentLabel,
        actionText: driving.actionText,
        actionKind: driving.actionKind,
        ...(driving.targetRect === undefined ? {} : { targetRect: driving.targetRect }),
        actionSeq: driving.actionSeq,
        startedAt: driving.startedAt,
      };
    }
    if (this.controlModeValue === "awaiting_user" && this.handoffInfo !== undefined) {
      return {
        type: "control-state",
        mode: "awaiting_user",
        revision: this.controlRevision,
        collabTab: this.collabTabFlag,
        threadId: this.handoffInfo.threadId,
        agentLabel: this.handoffInfo.agentLabel,
        reason: this.handoffInfo.reason,
        requestedAt: this.handoffInfo.requestedAt,
        canTakeover: true,
      };
    }
    if (this.controlModeValue === "user_control") {
      const info = this.takeoverInfo;
      return {
        type: "control-state",
        mode: "user_control",
        revision: this.controlRevision,
        collabTab: this.collabTabFlag,
        reason: info?.reason ?? "manual_button",
        ...(info?.previousThreadId === undefined
          ? {}
          : { previousThreadId: info.previousThreadId }),
        ...(info?.previousAgentLabel === undefined
          ? {}
          : { previousAgentLabel: info.previousAgentLabel }),
        tookOverAt: info?.tookOverAt ?? this.init.now(),
        canHandback: true,
        canResume: this.resumeToken !== undefined,
        ...(info?.handoffReason === undefined ? {} : { handoffReason: info.handoffReason }),
      };
    }
    const displayUrl = this.displayUrl(fallbackUrl);
    return {
      type: "control-state",
      mode: "idle",
      revision: this.controlRevision,
      collabTab: this.collabTabFlag,
      ...(this.boundThreadIdValue === undefined ? {} : { boundThreadId: this.boundThreadIdValue }),
      ...(this.boundAgentLabelValue === undefined
        ? {}
        : { boundAgentLabel: this.boundAgentLabelValue }),
      ...(displayUrl === undefined ? {} : { displayUrl }),
      canHandback: false,
    };
  }

  async beginAgentRun(
    params: {
      threadId: string;
      agentLabel: string;
      externalSignal?: AbortSignal;
    },
    getFallbackUrl: () => string | undefined,
  ): Promise<AgentRunSession> {
    if ((this.controlModeValue as SidebarBrowserControlMode) === "user_control") {
      throw new UserTakeoverError("User is currently in control");
    }
    if (params.externalSignal?.aborted) {
      throw new Error("Caller aborted browser command");
    }

    while (this.activeRun !== undefined) {
      if ((this.controlModeValue as SidebarBrowserControlMode) === "user_control") {
        throw new UserTakeoverError("User is currently in control");
      }
      if (params.externalSignal?.aborted) {
        throw new Error("Caller aborted browser command");
      }
      await new Promise<void>((resolve, reject) => {
        const entry = {
          threadId: params.threadId,
          resolve: () => {
            params.externalSignal?.removeEventListener("abort", onExternalAbort);
            resolve();
          },
          reject: (error: Error) => {
            params.externalSignal?.removeEventListener("abort", onExternalAbort);
            reject(error);
          },
        };
        const onExternalAbort = () => {
          const idx = this.pendingQueue.indexOf(entry);
          if (idx >= 0) this.pendingQueue.splice(idx, 1);
          reject(new Error("Caller aborted browser command"));
        };
        params.externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
        this.pendingQueue.push(entry);
      });
    }

    if ((this.controlModeValue as SidebarBrowserControlMode) === "user_control") {
      this.wakeNextWaiter();
      throw new UserTakeoverError("User is currently in control");
    }
    if (params.externalSignal?.aborted) {
      this.wakeNextWaiter();
      throw new Error("Caller aborted browser command");
    }

    this.clearThinkingTimers();
    this.thinkingHold = undefined;
    this.handoffInfo = undefined;
    this.resumeToken = undefined;

    const controller = new AbortController();
    const onExternalAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error("Caller aborted browser command"));
      }
    };
    params.externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    const startedAt = this.init.now();
    const epoch = this.controlEpochValue;
    const run: ActiveAgentRun = {
      controller,
      threadId: params.threadId,
      agentLabel: params.agentLabel,
      actionText: "",
      actionKind: "wait",
      actionSeq: this.actionSeqValue,
      startedAt,
    };
    const previousMode = this.controlModeValue;
    this.activeRun = run;
    this.controlModeValue = "agent_driving";
    this.collabTabFlag = true;
    this.boundThreadIdValue = params.threadId;
    this.boundAgentLabelValue = params.agentLabel;
    this.touchLease(startedAt);
    if (previousMode !== "agent_driving") {
      this.init.onReleaseViewerHeldInput?.();
    }

    let finished = false;
    return {
      signal: controller.signal,
      epoch,
      get isFinished(): boolean {
        return finished;
      },
      reportAction: (kind, text, targetRect) => {
        if (finished || this.activeRun !== run || this.controlModeValue !== "agent_driving") {
          return this.actionSeqValue;
        }
        this.actionSeqValue += 1;
        run.actionKind = kind;
        run.actionText = text;
        run.targetRect = targetRect;
        run.actionSeq = this.actionSeqValue;
        this.init.onActionSeq?.(this.actionSeqValue);
        this.touchLease();
        this.broadcast(getFallbackUrl());
        return this.actionSeqValue;
      },
      finish: () => {
        if (finished) return;
        finished = true;
        params.externalSignal?.removeEventListener("abort", onExternalAbort);
        if (!controller.signal.aborted) {
          controller.abort(new Error("Agent run session finished"));
        }
        if (this.activeRun !== run) return;
        this.activeRun = undefined;
        if (this.wakeNextWaiter()) {
          return;
        }
        if (this.controlModeValue === "agent_driving") {
          this.touchLease();
          this.clearThinkingTimers();
          const thinkingHoldMs = this.holdDuration(run.threadId);
          if (thinkingHoldMs <= 0) {
            this.thinkingHold = undefined;
            this.controlModeValue = "idle";
            this.broadcast(getFallbackUrl());
            return;
          }
          const hold: ThinkingHoldState = {
            expiresAt: this.init.now() + thinkingHoldMs,
            getFallbackUrl,
            threadId: run.threadId,
            agentLabel: run.agentLabel,
            actionText: run.actionText,
            actionKind: run.actionKind,
            ...(run.targetRect === undefined ? {} : { targetRect: run.targetRect }),
            actionSeq: run.actionSeq,
            startedAt: run.startedAt,
          };
          this.thinkingHold = hold;
          const transitionMs =
            thinkingHoldMs >= THINKING_TRANSITION_DEBOUNCE_MS * 3
              ? THINKING_TRANSITION_DEBOUNCE_MS
              : Math.min(
                  THINKING_TRANSITION_DEBOUNCE_MS,
                  Math.max(10, Math.floor(thinkingHoldMs / 4)),
                );
          this.thinkingTransitionTimer = setTimeout(() => {
            this.thinkingTransitionTimer = undefined;
            if (
              this.controlModeValue !== "agent_driving" ||
              this.activeRun !== undefined ||
              this.thinkingHold !== hold
            ) {
              return;
            }
            hold.actionKind = "wait";
            hold.actionText = THINKING_ACTION_TEXT;
            hold.targetRect = undefined;
            this.broadcast(getFallbackUrl());
          }, transitionMs);
          this.thinkingTransitionTimer.unref();
          // Streaming deltas only move the deadline. Re-arm once the old deadline arrives.
          const checkExpiry = () => {
            if (this.thinkingHold !== hold) return;
            const remaining = hold.expiresAt - this.init.now();
            if (remaining > 0) {
              this.thinkingHoldTimer = setTimeout(checkExpiry, remaining).unref();
              return;
            }
            this.settleThinkingHold(hold.threadId, hold.getFallbackUrl());
          };
          this.thinkingHoldTimer = setTimeout(checkExpiry, thinkingHoldMs).unref();
        }
      },
    };
  }

  private holdDuration(threadId: string): number {
    return (
      this.init.thinkingHoldMs ??
      (threadId.startsWith("client:") ? CLIENT_THINKING_HOLD_MS : DEFAULT_THINKING_HOLD_MS)
    );
  }

  refreshThinkingHold(threadId: string, getFallbackUrl: () => string | undefined): void {
    const hold = this.thinkingHold;
    if (
      this.activeRun !== undefined ||
      this.controlModeValue !== "agent_driving" ||
      hold === undefined ||
      hold.threadId !== threadId ||
      this.boundThreadIdValue !== threadId
    ) {
      return;
    }
    const now = this.init.now();
    hold.expiresAt = now + this.holdDuration(threadId);
    hold.getFallbackUrl = getFallbackUrl;
    this.touchLease(now);
  }

  /** A turn can settle before the last command's finally block runs. */
  settleThinkingHold(threadId: string, fallbackUrl: string | undefined): boolean {
    if (this.controlModeValue !== "agent_driving") return false;
    const reason = new Error("Browser command's turn ended");
    if (this.activeRun !== undefined) {
      if (this.activeRun.threadId !== threadId) {
        return this.abortQueuedForThread(threadId, reason);
      }
      this.clearThinkingTimers();
      this.thinkingHold = undefined;
      const active = this.activeRun;
      if (!active.controller.signal.aborted) {
        active.controller.abort(reason);
      }
      this.abortQueuedForThread(threadId, reason);
      // Keep activeRun until its finish() runs when another thread is still queued so that
      // finish() wakes the next waiter instead of dropping it or overlapping teardown.
      if (this.pendingQueue.length === 0) {
        this.activeRun = undefined;
      }
      this.init.onReleaseHeldInput?.();
    } else {
      if (this.thinkingHold?.threadId !== threadId) return false;
      this.clearThinkingTimers();
      this.thinkingHold = undefined;
      this.abortQueuedForThread(threadId, reason);
    }
    this.controlModeValue = "idle";
    this.touchLease();
    this.broadcast(fallbackUrl);
    return true;
  }

  private abortQueuedForThread(threadId: string, reason: Error): boolean {
    let aborted = false;
    for (let i = this.pendingQueue.length - 1; i >= 0; i -= 1) {
      const waiter = this.pendingQueue[i];
      if (waiter?.threadId !== threadId) continue;
      this.pendingQueue.splice(i, 1);
      waiter.reject(reason);
      aborted = true;
    }
    return aborted;
  }

  /**
   * Agent-initiated handoff (`browser handoff --reason ...`): releases active driving/thinking
   * hold, mints a one-time resume token, and moves the tab into `awaiting_user`.
   */
  requestHandoff(
    params: {
      readonly threadId: string;
      readonly agentLabel: string;
      readonly reason: string;
      readonly originHostId?: string;
    },
    fallbackUrl: string | undefined,
  ): SidebarBrowserControlState {
    this.clearThinkingTimers();
    this.thinkingHold = undefined;

    this.controlEpochValue += 1;
    const now = this.init.now();
    const reason = params.reason.trim().slice(0, 512);
    this.collabTabFlag = true;
    this.boundThreadIdValue = params.threadId;
    this.boundAgentLabelValue = params.agentLabel;
    if (params.originHostId !== undefined) this.originHostIdValue = params.originHostId;
    this.takeoverInfo = undefined;
    this.handoffInfo = {
      threadId: params.threadId,
      agentLabel: params.agentLabel,
      reason,
      requestedAt: now,
    };
    this.resumeToken = isResumableThreadId(params.threadId)
      ? {
          token: randomUUID(),
          threadId: params.threadId,
          reason,
          ...(this.originHostIdValue === undefined ? {} : { originHostId: this.originHostIdValue }),
        }
      : undefined;
    this.controlModeValue = "awaiting_user";
    this.touchLease(now);

    const state = this.broadcast(fallbackUrl);

    const active = this.activeRun;
    this.activeRun = undefined;
    const handoffError = new Error("Agent requested user handoff");
    if (active && !active.controller.signal.aborted) {
      active.controller.abort(handoffError);
    }
    for (const waiter of this.pendingQueue.splice(0, this.pendingQueue.length)) {
      waiter.reject(handoffError);
    }
    if (active !== undefined) this.init.onReleaseHeldInput?.();
    return state;
  }

  /**
   * Synchronous atomic user takeover in one tick:
   * epoch++ -> `user_control` -> zero-delay broadcast -> abort Playwright -> clear pendingQueue.
   */
  takeover(
    reason: SidebarBrowserTakeoverReason,
    fallbackUrl: string | undefined,
  ): SidebarBrowserControlState {
    this.clearThinkingTimers();
    const previousMode = this.controlModeValue;
    const previousHold = this.thinkingHold;
    const previousHandoff = this.handoffInfo;
    const previousTakeover = this.takeoverInfo;
    const previousResume = this.resumeToken;
    const wasDriving = previousMode === "agent_driving" || previousHold !== undefined;
    const wasAwaitingUser = previousMode === "awaiting_user";
    const wasUserControl = previousMode === "user_control";
    this.thinkingHold = undefined;
    this.handoffInfo = undefined;

    this.controlEpochValue += 1;
    const previousThreadId =
      this.activeRun?.threadId ??
      previousHold?.threadId ??
      previousHandoff?.threadId ??
      this.boundThreadIdValue;
    const previousAgentLabel =
      this.activeRun?.agentLabel ??
      previousHold?.agentLabel ??
      previousHandoff?.agentLabel ??
      this.boundAgentLabelValue;
    const now = this.init.now();

    let nextResume: ResumeTokenState | undefined;
    let handoffReason: string | undefined;
    if (wasAwaitingUser) {
      handoffReason = previousHandoff?.reason;
      nextResume =
        previousResume ??
        (isResumableThreadId(previousThreadId)
          ? {
              token: randomUUID(),
              threadId: previousThreadId,
              ...(handoffReason === undefined ? {} : { reason: handoffReason }),
              ...(this.originHostIdValue === undefined
                ? {}
                : { originHostId: this.originHostIdValue }),
            }
          : undefined);
    } else if (wasDriving) {
      nextResume = isResumableThreadId(previousThreadId)
        ? {
            token: randomUUID(),
            threadId: previousThreadId,
            ...(this.originHostIdValue === undefined
              ? {}
              : { originHostId: this.originHostIdValue }),
          }
        : undefined;
    } else if (wasUserControl) {
      nextResume = previousResume;
      handoffReason = previousTakeover?.handoffReason;
    }

    this.resumeToken = nextResume;
    this.controlModeValue = "user_control";
    this.collabTabFlag = true;
    this.takeoverInfo = {
      reason,
      ...(previousThreadId === undefined ? {} : { previousThreadId }),
      ...(previousAgentLabel === undefined ? {} : { previousAgentLabel }),
      tookOverAt: now,
      ...(handoffReason === undefined ? {} : { handoffReason }),
    };
    this.touchLease(now);

    const state = this.broadcast(fallbackUrl);

    const active = this.activeRun;
    this.activeRun = undefined;
    const takeoverError = new UserTakeoverError();
    if (active && !active.controller.signal.aborted) {
      active.controller.abort(takeoverError);
    }
    for (const waiter of this.pendingQueue.splice(0, this.pendingQueue.length)) {
      waiter.reject(takeoverError);
    }
    this.init.onReleaseHeldInput?.();
    return state;
  }

  handback(fallbackUrl: string | undefined): HandbackResult {
    const consumed = this.resumeToken;
    this.resumeToken = undefined;
    this.clearThinkingTimers();
    this.thinkingHold = undefined;
    this.handoffInfo = undefined;
    this.takeoverInfo = undefined;
    this.controlModeValue = "idle";
    this.needsFreshSnapshotValue = true;
    this.touchLease();
    const state = this.broadcast(fallbackUrl);
    if (consumed === undefined) {
      return { state };
    }
    const url = this.displayUrl(fallbackUrl);
    return {
      state,
      resume: {
        threadId: consumed.threadId,
        tabKey: this.init.tabKey,
        ...(url === undefined ? {} : { url }),
        ...(consumed.reason === undefined ? {} : { reason: consumed.reason }),
        ...(consumed.originHostId === undefined ? {} : { originHostId: consumed.originHostId }),
      },
    };
  }

  /**
   * Dismiss `user_control` or `awaiting_user` back to `idle` and invalidate any resume token
   * without waking the bound Thread.
   */
  dismiss(fallbackUrl: string | undefined): SidebarBrowserControlState {
    if (this.controlModeValue !== "user_control" && this.controlModeValue !== "awaiting_user") {
      return this.currentState(fallbackUrl);
    }
    this.clearThinkingTimers();
    this.thinkingHold = undefined;
    this.resumeToken = undefined;
    this.handoffInfo = undefined;
    this.takeoverInfo = undefined;
    this.controlModeValue = "idle";
    this.needsFreshSnapshotValue = true;
    this.touchLease();
    return this.broadcast(fallbackUrl);
  }

  /**
   * Implicitly release `user_control` or `awaiting_user` when the bound thread starts a new turn.
   * Invalidates any pending resume token without triggering a wake-up and keeps `needsFreshSnapshot = true`.
   */
  handbackOnTurnStart(threadId: string, fallbackUrl: string | undefined): boolean {
    if (
      (this.controlModeValue !== "user_control" && this.controlModeValue !== "awaiting_user") ||
      !this.matchesThread(threadId)
    ) {
      return false;
    }
    this.clearThinkingTimers();
    this.thinkingHold = undefined;
    this.resumeToken = undefined;
    this.handoffInfo = undefined;
    this.takeoverInfo = undefined;
    this.controlModeValue = "idle";
    this.needsFreshSnapshotValue = true;
    this.touchLease();
    this.broadcast(fallbackUrl);
    return true;
  }

  /**
   * Invalidate control state and any pending resume token when the bound thread is closed,
   * deleted, or archived (never called for ordinary `turn/completed`).
   */
  invalidateThreadControl(threadId: string, fallbackUrl: string | undefined): boolean {
    const settled = this.settleThinkingHold(threadId, fallbackUrl);
    if (this.resumeToken?.threadId === threadId) {
      this.resumeToken = undefined;
    }
    if (this.controlModeValue === "awaiting_user" && this.matchesThread(threadId)) {
      this.clearThinkingTimers();
      this.thinkingHold = undefined;
      this.handoffInfo = undefined;
      this.resumeToken = undefined;
      this.controlModeValue = "idle";
      this.touchLease();
      this.broadcast(fallbackUrl);
      return true;
    }
    if (this.controlModeValue === "user_control" && this.matchesThread(threadId)) {
      this.resumeToken = undefined;
      if (this.takeoverInfo?.handoffReason !== undefined) {
        const { handoffReason: _dropped, ...rest } = this.takeoverInfo;
        this.takeoverInfo = rest;
      }
      this.broadcast(fallbackUrl);
      return true;
    }
    return settled;
  }

  private matchesThread(threadId: string): boolean {
    return (
      this.boundThreadIdValue === threadId ||
      this.handoffInfo?.threadId === threadId ||
      this.takeoverInfo?.previousThreadId === threadId ||
      this.resumeToken?.threadId === threadId
    );
  }

  abortAll(reason: Error): void {
    this.clearThinkingTimers();
    this.thinkingHold = undefined;
    this.resumeToken = undefined;
    this.handoffInfo = undefined;
    const active = this.activeRun;
    this.activeRun = undefined;
    if (active && !active.controller.signal.aborted) {
      active.controller.abort(reason);
    }
    for (const waiter of this.pendingQueue.splice(0, this.pendingQueue.length)) {
      waiter.reject(reason);
    }
  }

  private wakeNextWaiter(): boolean {
    const nextWaiter = this.pendingQueue.shift();
    if (nextWaiter === undefined) return false;
    if (this.controlModeValue === "user_control") {
      nextWaiter.reject(new UserTakeoverError());
    } else {
      nextWaiter.resolve();
    }
    return true;
  }

  private clearThinkingTimers(): void {
    clearTimeout(this.thinkingTransitionTimer);
    this.thinkingTransitionTimer = undefined;
    clearTimeout(this.thinkingHoldTimer);
    this.thinkingHoldTimer = undefined;
  }

  private broadcast(fallbackUrl: string | undefined): SidebarBrowserControlState {
    this.controlRevision += 1;
    const state = this.currentState(fallbackUrl);
    this.init.onBroadcast(state);
    this.init.onCollabChange();
    return state;
  }
}
