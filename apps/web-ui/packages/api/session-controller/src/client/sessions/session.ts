/** One retained Session runtime; recent display data survives separately after release. */

import type { Context } from "@deepseek-ai/cordis";
import {
  WEB_ACTIVE_TURN_PROJECTION,
  WEB_FOLLOW_PROJECTION_KEYS,
  type WebToolOutputReference,
} from "@codexhost/shared-contracts/constants";
import { ToolOutputCache } from "../tool-output.ts";
import { estimateJournalBytes, estimateUnknownBytes } from "../memory-budget.ts";
import type { InboxState, InboxTarget } from "@deepseek-ai/dsh-agent/types";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type {
  AttachmentIdType,
  FileAttachmentRef,
  ImageAttachmentRef,
} from "@deepseek-ai/dsh-attachment";
import type { SubagentAddress } from "@deepseek-ai/dsh-subagent/client";
import type { MessageId } from "@deepseek-ai/dsh-llm/brand";
import type { UserMessage } from "@deepseek-ai/dsh-llm/types";
import { SessionLogOffset, SessionSeq, type SessionId } from "@deepseek-ai/dsh-session/types";
import { SessionEventStream } from "../transport.ts";
import type { SessionJournalChange } from "../transport.ts";
import type {
  PromptContentPart,
  QueueAction,
  SessionAddress,
  SessionAssistantStreamBaseline,
  SessionProjectionBaseline,
  SessionPromptValue,
  SessionRequestId,
} from "../../types.ts";
import type {
  BeginSubmissionInput,
  PendingSubmissionRetirement,
  PromptOptions,
  SessionFace,
  SubmissionHandle,
} from "../contract/session.ts";
import type {
  OpenState,
  PendingSubmission,
  PromptError,
  SessionSnapshot,
} from "../contract/snapshot.ts";
import { MutableSessionEventSource } from "../contract/events.ts";
import type {
  SessionEventLike,
  SessionEventLikeEntry,
  SessionLiveEventEntry,
} from "../contract/events.ts";
import { Notifier } from "./notifier.ts";
import { isRemoteFailure } from "@deepseek-ai/dsh-api-gateway/client";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import type { RemoteFailure, RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import type { SessionRemotes } from "./remotes.ts";
import { ProjectionValueStore } from "./projection-store.ts";
import type { SessionJournalCache, SessionViewData } from "./recent-views.ts";
import type { ProjectionsBaseline } from "./projection-store.ts";
import { resolvedClientTimeZone } from "../time-zone.ts";
import { ClientAssistantStream, type ClientAssistantStreamResult } from "./assistant-stream.ts";

/** Normalize non-RemoteFailure open/stream exceptions into RemoteError so UI enters openState = "error". */
function toRemoteOpenFailure(error: unknown, fallbackMessage: string): RemoteFailure {
  if (isRemoteFailure(error)) return error;
  const message =
    error instanceof Error && error.message.trim() !== ""
      ? error.message
      : typeof error === "string" && error.trim() !== ""
        ? error
        : fallbackMessage;
  return new RemoteError("gateway/internal", message, {}, { cause: error });
}

/** The gateway also forwards Host error codes outside the local Remote vocabulary. */
function isUnconfirmedSend(error: RemoteFailure): boolean {
  if (error.code === "gateway/internal") return error.details.carrierFailure === true;
  const code: string = error.code;
  if (code === "remote/outcome-unknown") return true;
  if (code !== "host/rejected" || !("hostCode" in error.details)) return false;
  return error.details.hostCode === -32090 || error.details.hostCode === -32093;
}

function projectionsBaseline(value: SessionProjectionBaseline): ProjectionsBaseline {
  return {
    ...value,
    asOfSeq: value.asOfSeq === -1 ? -1 : SessionSeq(value.asOfSeq),
  };
}

/** Minimum message count for ordinary history windows. */
export const PAGE_MESSAGES = 50;

const HISTORY_PAGE_OPTIONS = {
  maxMessages: 500,
  turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 },
};

/** Minimum messages per page while a turn jump loops backwards. */
export const JUMP_PAGE_MESSAGES = 200;

const JUMP_PAGE_OPTIONS = {
  ...HISTORY_PAGE_OPTIONS,
  turnWindow: { ...HISTORY_PAGE_OPTIONS.turnWindow, minMessages: JUMP_PAGE_MESSAGES },
};

interface PendingHistory {
  beforeSeq: SessionLogOffset;
  hasMore: boolean;
  readonly pages: (readonly SessionEventLikeEntry[])[];
}

/** Manager-owned observers of a Session object's local state edges. */
export interface SessionOptions {
  /** Catalog-discovered address selecting non-activating subagent transport. */
  address?: SubagentAddress;
  /** Whether the exact direct parent Agent is available in Host summaries; absent until known. */
  parentAvailable?: boolean;
  /**
   * Publish each accepted prompt to the Manager, including after this Session
   * object is replaced. Acceptance converts display state, but does not
   * establish that a turn started or reached durable history.
   */
  onEngaged?(session: Session): void;
  /**
   * Manager-owned projection value store to adopt (frames route through the
   * manager and values outlive instantiation); omitted, the Session owns a
   * private store (bare object-layer construction).
   */
  projections?: ProjectionValueStore;
  /** Detached display data, replaced by the next authoritative follow snapshot. */
  cachedView?: SessionViewData | undefined;
}

/**
 * Owns a session's event window, lifecycle state, and observable
 * snapshot. React bindings remain outside this data layer. Features see only
 * the {@link SessionFace} slice (ISession verbs + the snapshot source); the
 * remaining public members are Session Controller internals.
 */
export class Session implements SessionFace {
  // ---- Window and derived state (all private; the snapshot is the only read API) ----
  private baseSeq = SessionLogOffset(0);
  private cachedJournal: SessionJournalCache | undefined;
  private readonly toolOutputs: ToolOutputCache;
  private hasMore = false;
  private openState: OpenState = "cold";
  private lastSyncedAt: number | undefined;
  private openError: RemoteFailure | null = null;
  private openPromise: Promise<void> | null = null;
  /** Bumped by stream replacement to invalidate an in-flight doOpen. Stale
   *  passes drop all writes once the generation moves on. */
  private openGeneration = 0;
  private loadingOlder = false;
  private olderError: RemoteFailure | null = null;
  /** Shared low-water target of the running jump loop; null when no jump is paging. */
  private jumpTargetSeq: SessionSeq | null = null;
  /** The running jump loop's completion, shared by retargeting callers. */
  private jumpPromise: Promise<void> | null = null;
  private pendingHistory: PendingHistory | null = null;
  private readonly stopObservingInbox: () => void;
  private readonly onEngaged: SessionOptions["onEngaged"];
  private readonly assistantStream = new ClientAssistantStream();
  private running = false;
  /** Browser-local start anchor owned by the idle submission that starts the next running Turn. */
  private localRunAnchor:
    | {
        readonly requestId: SessionRequestId;
        readonly time: number;
        admitted: boolean;
        unconfirmed: boolean;
      }
    | undefined;
  private address: SubagentAddress | undefined;
  private parentAvailable: boolean | undefined;
  /**
   * Sticky send marker, private input of the composerPhase derivation: set
   * synchronously before prompt()'s first await, never reset — the blank →
   * engaging edge of the phase machine (see ComposerPhase).
   */
  private promptAttempted = false;
  /** A first accepted prompt stays in the engaging phase until its turn is observable. */
  private firstPromptPendingTurn = false;
  /** New Session display state; unknown bare sessions begin conservatively blank. */
  private blankBit = true;
  private removed = false;
  private promptError: PromptError | null = null;
  /** Receipts for active sends survive queue removal until their RPC settles. */
  private readonly inFlightPrompts = new Map<SessionRequestId, { observed: boolean }>();
  private lastAgentError: string | null = null;
  /** Local submission echoes, insertion-ordered (see SessionSnapshot.pendingSubmissions). */
  private pendingSubmissions: readonly PendingSubmission[] = [];
  private submissionTarget: Session | undefined;
  /** Per-echo settlement state; `retiring` latches the first observation so a
   *  Inbox projection and its durable event cannot both retire one echo. */
  private readonly submissionSettlements = new Map<
    SessionRequestId,
    {
      readonly placement: PendingSubmission["placement"];
      readonly expectedTurnId: string | null;
      /** Latest received Inbox position; null means removed from that queue. */
      receipt?: {
        readonly target: InboxTarget;
        readonly seq: number;
        readonly index: number | null;
        readonly attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[];
      };
      /** Durable admission may precede the Inbox projection acknowledging its claim. */
      admitted?: readonly (ImageAttachmentRef | FileAttachmentRef)[];
      readonly onObserved?:
        ((attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[]) => void) | undefined;
      readonly onRetire?: ((retirement: PendingSubmissionRetirement) => void) | undefined;
      accepted: boolean;
      observed: boolean;
      retiring: boolean;
    }
  >();
  /** Owns the addressed page/follow lifecycle while this Session is open. */
  private events: SessionEventStream | undefined;

  /**
   * Per-session projection value store (push model; see the session-projection
   * subsystem page, docs/subsystems/session-projection.md): finished whole
   * values computed on the Host, seeded by the tail page's
   * projections block and updated by Session Controller control/follow frames;
   * Host-sequenced writes merge under higher-seq-wins and cached list blocks
   * yield to them (projection-store.ts). Keys are read via `projections.faceOf(key)`
   * (the useProjection resolution face); the conversation snapshot never
   * carries projection values, and no client-side domain folding exists.
   * Manager-owned when constructed through SessionManager (frames route and
   * the store outlives instantiation, the title-snapshot precedent); a bare
   * construction gets a private store.
   */
  readonly projections: ProjectionValueStore;

  /** Contiguous history and live tail consumed by Conversation assembly. */
  readonly eventSource = new MutableSessionEventSource();
  private cachedProjectionBytesRevision = -1;
  private cachedProjectionBytes = 0;
  private snapshotCache: SessionSnapshot;
  private readonly notifier: Notifier;
  /**
   * Agent-scoped cordis context, bound once by ClientSessions when it
   * mints the scope (the client mirror of the host Agent's loopCtx). The
   * Session dispatches its own scoped events through it; undefined means
   * unbound (bare object-layer construction) or already pruned — both skip
   * dispatch-dependent behavior rather than fail.
   */
  private actx: Context | undefined;

  /**
   * @param sessionId - Host session identity (client sessions are always Host-born).
   * @param remote - generated Remote namespaces this session calls.
   * @param options - optional manager-owned state observers.
   */
  constructor(
    readonly sessionId: SessionId,
    private readonly remote: SessionRemotes,
    options: SessionOptions = {},
  ) {
    this.toolOutputs = new ToolOutputCache(
      (reference) => this.remote.session.toolOutput(reference),
      options.cachedView?.toolOutputs,
    );
    this.onEngaged = options.onEngaged;
    this.projections = options.projections ?? new ProjectionValueStore();
    if (options.cachedView) {
      const view = options.cachedView;
      this.cachedJournal = view.journal;
      this.baseSeq = view.baseSeq;
      this.hasMore = view.hasMore;
      this.lastSyncedAt = view.lastSyncedAt;
      this.projections.applyCached(view.projections);
      this.eventSource.replace(view.entries, view.hasMore);
    }
    this.address = options.address;
    this.parentAvailable = options.parentAvailable;
    this.notifier = new Notifier(() => {
      this.snapshotCache = this.buildSnapshot();
    });
    this.snapshotCache = this.buildSnapshot();
    this.stopObservingInbox = this.projections.faceOf("inbox").subscribe(() => {
      this.observeSubmissionInbox();
    });
  }

  /**
   * Bind the Agent-scoped context minted by ClientSessions (single write;
   * a second bind is a wiring error and throws). Direction stays one-way at
   * this binding boundary: consumers still reach the Session via `sessions.sessionOf`,
   * while the Session holds its own dispatch point (host Agent.loopCtx
   * mirror).
   * @param actx - the agent's scoped context.
   */
  bindScope(actx: Context): void {
    if (this.actx !== undefined)
      throw new Error(`session ${this.sessionId} already has a bound scope`);
    this.actx = actx;
  }

  /** Release the bound scope at prune time (a later rebind accompanies a freshly minted scope). */
  unbindScope(): void {
    this.actx = undefined;
  }

  // ---- Operations ----

  /**
   * Register one local submission echo (see the ISession declaration).
   * Synchronous through markDirty: the echo is in the very next snapshot, so
   * the conversation can paint it before the caller starts serializing.
   * @param input - echo content and the optional settlement callback.
   * @returns the minted identity for {@link prompt} plus the pre-prompt abandon path.
   */
  beginSubmission(input: BeginSubmissionInput): SubmissionHandle {
    if (this.submissionTarget !== undefined) return this.submissionTarget.beginSubmission(input);
    const requestId = randomUUID() as SessionRequestId;
    const placement = this.running
      ? input.mode === "steer"
        ? "steering"
        : "queued"
      : "transcript";
    const submissionTime = Date.now();
    if (placement === "transcript") this.recordLocalRunAnchor(requestId, submissionTime);
    this.pendingSubmissions = [
      ...this.pendingSubmissions,
      {
        requestId,
        placement,
        time: submissionTime,
        text: input.text,
        attachments: input.attachments,
      },
    ];
    this.submissionSettlements.set(requestId, {
      placement,
      expectedTurnId: input.mode === "steer" ? this.activeTurnForSteering() : null,
      onObserved: input.onObserved,
      onRetire: input.onRetire,
      accepted: false,
      observed: false,
      retiring: false,
    });
    // The blank → engaging edge flips here, ahead of prompt(): the composer
    // docks and the echo renders on the click's own frame.
    this.promptAttempted = true;
    this.notifier.markDirty();
    return {
      requestId,
      abandon: () => {
        this.retireFailedSubmission(requestId);
      },
    };
  }

  /** Move settlement ownership without dropping the draft's last visible echo during navigation. */
  handoffSubmissions(target: Session): readonly SessionRequestId[] {
    target = target.submissionOwner();
    if (target === this || this.submissionTarget !== undefined) return [];
    const ids = this.pendingSubmissions.map((submission) => submission.requestId);
    const anchor = this.localRunAnchor;
    if (ids.length === 0 && anchor === undefined) return ids;
    if (ids.length > 0) {
      target.pendingSubmissions = [...target.pendingSubmissions, ...this.pendingSubmissions];
    }
    if (
      anchor !== undefined &&
      (target.localRunAnchor === undefined || target.localRunAnchor.unconfirmed)
    ) {
      target.localRunAnchor = { ...anchor };
    }
    for (const id of ids) {
      const settlement = this.submissionSettlements.get(id);
      if (settlement !== undefined) target.submissionSettlements.set(id, settlement);
      const inFlight = this.inFlightPrompts.get(id);
      if (inFlight !== undefined) target.inFlightPrompts.set(id, inFlight);
    }
    if (anchor !== undefined && !ids.includes(anchor.requestId)) {
      const inFlight = this.inFlightPrompts.get(anchor.requestId);
      if (inFlight !== undefined) target.inFlightPrompts.set(anchor.requestId, inFlight);
    }
    this.submissionSettlements.clear();
    this.submissionTarget = target;
    target.promptAttempted ||= this.promptAttempted;
    // The target can already have a follow baseline when binding arrives again.
    const previouslyAdmittedAnchor = target.localRunAnchor?.admitted === true;
    const entries = target.eventSource.getSnapshot().entries;
    for (const { event } of entries) target.observeSubmissionEvent(event);
    if (
      target.localRunAnchor?.admitted &&
      isAnchorTurnClosedInWindow(
        entries,
        target.hasMore,
        target.localRunAnchor.requestId,
        previouslyAdmittedAnchor,
      )
    ) {
      target.localRunAnchor = undefined;
    }
    target.observeSubmissionInbox();
    target.notifier.markDirty();
    return ids;
  }

  private submissionOwner(): Session {
    return this.submissionTarget?.submissionOwner() ?? this;
  }

  /** Original RPC lifetime, including prompts whose echoes moved to a replacement Session. */
  get hasInFlightPrompts(): boolean {
    return this.inFlightPrompts.size > 0;
  }

  private activeTurnForSteering(): string | null {
    const value = this.projections.get(WEB_ACTIVE_TURN_PROJECTION);
    return typeof value === "string" ? value : null;
  }

  /**
   * Send (queue/steer passed through 1:1); failures land in the snapshot's promptError
   * unless suppressed by `options.suppressError`.
   * @param content - text, browser-owned temporary image uploads, and staged-file receipts.
   * @param mode - queue appends after the current turn; steer interrupts it.
   * @param signal - optional caller cancellation for the complete admission round-trip.
   * @param requestId - identity from {@link beginSubmission}; a failed identified prompt retires its echo.
   * @param options - optional delivery controls.
   * @returns the prompt result (also mirrored into promptError on unsuppressed failure).
   */
  async prompt(
    content: PromptContentPart[],
    mode: "queue" | "steer",
    signal?: AbortSignal,
    requestId?: SessionRequestId,
    options?: PromptOptions,
  ): Promise<RemoteResult<SessionPromptValue>> {
    if (this.submissionTarget !== undefined)
      return this.submissionTarget.prompt(content, mode, signal, requestId, options);
    const submittedRequestId = requestId ?? (randomUUID() as SessionRequestId);
    if (requestId === undefined && !this.running) {
      this.recordLocalRunAnchor(submittedRequestId, Date.now());
    }
    this.promptError = null;
    this.lastAgentError = null;
    // Synchronous, before the first await: the blank → engaging edge must be
    // visible on the session area's very first frame when a caller sends
    // ahead of navigation (first-send flow).
    this.promptAttempted = true;
    if (this.blankBit) this.firstPromptPendingTurn = true;
    this.notifier.markDirty();
    const inFlight = { observed: false };
    this.inFlightPrompts.set(submittedRequestId, inFlight);
    try {
      const submission = this.submissionSettlements.get(submittedRequestId);
      let result: RemoteResult<SessionPromptValue>;
      if (mode === "steer" && requestId !== undefined && submission === undefined) {
        result = {
          ok: false,
          error: new RemoteError(
            "remote/turn-changed",
            "The selected Turn has ended or changed.",
            {},
          ),
        };
      } else if (this.address === undefined) {
        const clientTimeZone = resolvedClientTimeZone();
        const remoteThread = this.projections.get("remoteHost") != null;
        const sentWhileIdle = submission ? submission.placement === "transcript" : !this.running;
        result = await this.remote.session.prompt(
          {
            requestId: submittedRequestId,
            sessionId: this.sessionId,
            mode,
            ...(remoteThread && mode === "queue" && sentWhileIdle ? { sendWhenIdle: true } : {}),
            ...(mode === "steer"
              ? {
                  expectedTurnId: submission
                    ? submission.expectedTurnId
                    : this.activeTurnForSteering(),
                }
              : {}),
            content,
            clientTimeZone,
          },
          signal,
        );
      } else if (content.some((part) => part.type === "file")) {
        result = {
          ok: false,
          error: new RemoteError(
            "subagent/attachment-invalid",
            "subagent continuation does not accept files",
            { reason: "SUBAGENT_FILE_UNSUPPORTED" },
          ),
        };
      } else {
        // The preceding branch rejects file parts before the narrower subagent
        // wire type is used; this array is not filtered or reordered.
        const routedContent = content as Exclude<PromptContentPart, { readonly type: "file" }>[];
        const routed = await this.remote.subagents.prompt(
          {
            requestId: submittedRequestId,
            parentSessionId: this.address.parentSessionId,
            childSessionId: this.address.childSessionId,
            mode: "continuable",
            delivery: mode,
            content: routedContent,
            clientTimeZone: resolvedClientTimeZone(),
          },
          signal,
        );
        result = routed.ok ? { ok: true, value: { accepted: true } } : routed;
      }
      const owner = this.submissionOwner();
      if (
        !result.ok &&
        isUnconfirmedSend(result.error) &&
        owner.hasObservedPrompt(submittedRequestId)
      )
        result = { ok: true, value: { accepted: true } };
      if (!result.ok) {
        const preserveRunAnchor = isUnconfirmedSend(result.error);
        if (requestId !== undefined) {
          owner.retireFailedSubmission(requestId, { preserveRunAnchor });
        } else {
          owner.settleFailedLocalRunAnchor(submittedRequestId, preserveRunAnchor);
        }
        if (!options?.suppressError?.(result.error)) {
          owner.promptError = { op: "send", error: result.error, requestId: submittedRequestId };
        }
        owner.notifier.markDirty();
        return result;
      }
      if (requestId !== undefined) {
        const settled = owner.submissionSettlements.get(requestId);
        if (settled !== undefined) settled.accepted = true;
      }
      owner.acceptPrompt();
      if (requestId !== undefined) owner.reconcileAcceptedSteer(requestId);
      return result;
    } finally {
      if (this.inFlightPrompts.get(submittedRequestId) === inFlight)
        this.inFlightPrompts.delete(submittedRequestId);
      const owner = this.submissionOwner();
      if (owner.inFlightPrompts.get(submittedRequestId) === inFlight)
        owner.inFlightPrompts.delete(submittedRequestId);
      this.notifier.markDirty();
    }
  }

  /** Publish acceptance from an RPC or the unknown send's durable receipt. */
  private acceptPrompt(): void {
    // Rejection must leave a first prompt blank and eligible for workspace reuse.
    if (this.blankBit) {
      this.blankBit = false;
      this.notifier.markDirty();
    }
    this.onEngaged?.(this);
  }

  /** A durable message or queue receipt can confirm a send before its RPC reply arrives. */
  private hasObservedPrompt(requestId: SessionRequestId): boolean {
    const matches = (message: UserMessage) =>
      message.source.kind === "user" &&
      "rpcId" in message.source &&
      message.source.rpcId === requestId;
    const inbox = this.projections.get("inbox") as InboxState | undefined;
    return (
      this.inFlightPrompts.get(requestId)?.observed === true ||
      this.eventSource
        .getSnapshot()
        .entries.some(({ event }) => event.type === "user/message" && matches(event.data)) ||
      [...(inbox?.["next-turn"] ?? []), ...(inbox?.["next-step"] ?? [])].some(matches)
    );
  }

  /** Only the failed send's own receipt resolves its unknown outcome. */
  private confirmPrompt(requestId: SessionRequestId): void {
    const inFlight = this.inFlightPrompts.get(requestId);
    if (inFlight) inFlight.observed = true;
    if (this.localRunAnchor?.requestId === requestId) {
      this.localRunAnchor.unconfirmed = false;
    }
    if (
      this.promptError?.op !== "send" ||
      !isUnconfirmedSend(this.promptError.error) ||
      this.promptError.requestId !== requestId
    )
      return;
    this.promptError = null;
    this.notifier.markDirty();
    this.acceptPrompt();
  }

  /**
   * Resolve one image referenced by this session into browser-consumable bytes.
   * @param attachmentId - opaque id found in the folded session log.
   * @returns the authenticated reference and decoded bytes.
   */
  async readAttachment(
    attachmentId: AttachmentIdType,
  ): Promise<RemoteResult<{ attachment: ImageAttachmentRef; data: Uint8Array }>> {
    const result = await this.remote.session.attachment({
      sessionId: this.sessionId,
      attachmentId,
    });
    if (!result.ok) return result;
    const binary = atob(result.value.data);
    const data = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return { ok: true, value: { attachment: result.value.attachment, data } };
  }

  /** Load exactly the projected tool fragment referenced by this Session. */
  readToolOutput(reference: WebToolOutputReference): Promise<string> {
    if (reference.sessionId !== this.sessionId)
      return Promise.reject(
        new RemoteError("session/tool-output-stale", "Tool output belongs to another session.", {}),
      );
    return this.toolOutputs.read(reference);
  }

  /** Apply one operation to a still-pending queue occurrence. */
  async updateQueue(
    itemId: MessageId,
    action: QueueAction,
  ): Promise<RemoteResult<{ accepted: true }>> {
    return this.remote.session.updateQueue({ sessionId: this.sessionId, itemId, action });
  }

  /**
   * Stop the active turn while the Host preserves pending inbox work; failures
   * land in promptError (same error-strip display slot). A subagent address
   * routes through `subagents.interruptByParent`, whose durable parent-address
   * authority works without a live parent Agent.
   * @returns the cancel result.
   */
  async cancel(): Promise<RemoteResult<{ accepted: true }>> {
    const address = this.address;
    const result =
      address !== undefined
        ? await this.remote.subagents.interruptByParent(
            address.childSessionId,
            address.parentSessionId,
            "continuable",
          )
        : await this.remote.session.cancel({ sessionId: this.sessionId });
    if (!result.ok) {
      this.promptError = { op: "stop", error: result.error };
      this.notifier.markDirty();
    }
    return result;
  }

  /**
   * Rename: contract session.rename 1:1. On success settle the 'title'
   * projection cell from the response's `{title, seq}` under the store's
   * higher-seq-wins rule (the push frame arriving later is a no-op replay),
   * so the list row and any useProjection('title') reader update without
   * waiting for the control-stream projection update.
   * @param title - raw title text (the host normalizes acceptance).
   * @returns the rename result (normalized accepted title + title event seq).
   */
  async rename(title: string): Promise<RemoteResult<{ title: string; seq: SessionSeq }>> {
    const result = await this.remote.session.rename({ sessionId: this.sessionId, title });
    if (!result.ok) return result;
    const seq = SessionSeq(result.value.seq);
    this.projections.apply("title", result.value.title, seq);
    return { ok: true, value: { title: result.value.title, seq } };
  }

  /**
   * Execute one slash-command line against this session's agent — pure
   * admission semantics (the host executor durably logs the lifecycle;
   * outcomes render as flow nodes, never as a response echo).
   * @param line - the full command line, leading slash included.
   * @returns the admission result.
   */
  async command(line: string): Promise<RemoteResult<{ matched: boolean }>> {
    const result = await this.remote.commands.execute(this.sessionId, line, []);
    if (!result.ok) return result;
    return { ok: true, value: { matched: result.value !== undefined } };
  }

  /** First open: pull the tail page (idempotent — in-flight/already-open returns the existing promise). */
  open(): Promise<void> {
    if (this.openState === "open") return Promise.resolve();
    if (this.openPromise !== null) return this.openPromise;
    const promise = this.doOpen(this.openGeneration).finally(() => {
      // Identity-guarded: a superseded open must not null out the promise resync just started.
      if (this.openPromise === promise) this.openPromise = null;
    });
    this.openPromise = promise;
    return promise;
  }

  /** Prepend one Turn-aligned page: at least 50 messages and two Turn starts, capped at 500 messages. */
  async loadOlder(): Promise<void> {
    if (this.openState !== "open" || !this.hasMore || this.loadingOlder) return;
    const events = this.events;
    if (events === undefined) return;
    const generation = this.openGeneration;
    this.loadingOlder = true;
    this.olderError = null;
    this.notifier.markDirty();
    try {
      await events.prepend({
        beforeSeq: this.baseSeq,
        ...HISTORY_PAGE_OPTIONS,
      });
    } catch (error) {
      if (generation === this.openGeneration)
        this.olderError = isRemoteFailure(error)
          ? error
          : new RemoteError("gateway/internal", "Could not load earlier history.", {});
    } finally {
      if (generation === this.openGeneration) {
        this.loadingOlder = false;
        this.notifier.markDirty();
      }
    }
  }

  /** Jump loader: page backwards until the window covers seq (see ISession.loadThrough). */
  loadThrough(seq: SessionSeq): Promise<void> {
    if (this.openState !== "open" || !this.hasMore || this.baseSeq <= seq) return Promise.resolve();
    if (this.jumpPromise !== null) {
      // Retarget the running loop to the lowest requested seq.
      this.jumpTargetSeq = SessionSeq(Math.min(this.jumpTargetSeq ?? seq, seq));
      return this.jumpPromise;
    }
    // A plain single-page pull owns the busy flag; the jump does not queue
    // behind it (the caller retries once it settles) and must leave no
    // target behind — only the loop's finally clears that field, and no
    // loop starts here.
    if (this.loadingOlder) return Promise.resolve();
    const events = this.events;
    if (events === undefined) return Promise.resolve();
    const pending: PendingHistory = {
      beforeSeq: this.baseSeq,
      hasMore: this.hasMore,
      pages: [],
    };
    this.pendingHistory = pending;
    this.jumpTargetSeq = seq;
    this.olderError = null;
    this.loadingOlder = true;
    this.notifier.markDirty();
    // Stale-pass guard (the doOpen pattern): a resync mid-loop replaces the
    // stream generation; this pass then stops instead of paging the new
    // generation toward its old target.
    const generation = this.openGeneration;
    this.jumpPromise = (async () => {
      try {
        while (
          pending.hasMore &&
          this.jumpTargetSeq !== null &&
          pending.beforeSeq > this.jumpTargetSeq
        ) {
          if (generation !== this.openGeneration) return;
          const before = pending.beforeSeq;
          await events.prepend({ beforeSeq: before, ...JUMP_PAGE_OPTIONS });
          // No-progress guard: an empty or dropped page that still claims more
          // history must end the loop, not spin it.
          if (pending.beforeSeq >= before) return;
        }
      } catch (error) {
        if (!isRemoteFailure(error)) {
          console.error("[session-controller] loadThrough failed:", error);
        }
      } finally {
        this.jumpTargetSeq = null;
        this.jumpPromise = null;
        this.pendingHistory = null;
        this.loadingOlder = false;
        if (generation === this.openGeneration && pending.pages.length > 0) {
          this.prependWindow(pending.pages.reverse().flat(), pending.hasMore);
        }
        this.notifier.markDirty();
      }
    })();
    return this.jumpPromise;
  }

  /** Rebuild an opened history source after address replacement or explicit retry.
   *  Invalidates any in-flight open first; projection state belongs to the independently
   *  reconnecting control stream and remains untouched. */
  async resync(): Promise<void> {
    if (this.openState === "cold") return; // never opened: no window to rebuild (doOpen flips to 'loading' synchronously, so cold implies no in-flight open)
    const generation = ++this.openGeneration;
    const events = this.events;
    this.cachedJournal = events?.capture() ?? this.cachedJournal;
    this.events = undefined;
    await events?.dispose();
    if (generation !== this.openGeneration) return;
    this.openPromise = null;
    this.openState = "cold";
    this.openError = null;
    this.baseSeq = SessionLogOffset(0);
    this.notifier.markDirty();
    await this.open();
  }

  // ---- Subscription API (useSyncExternalStore direct wiring) ----

  /**
   * uSES subscription entry.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener);
  }

  /**
   * Cached Session snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getSnapshot(): SessionSnapshot {
    this.notifier.ensureFresh();
    return this.snapshotCache;
  }

  /**
   * Approximate raw Session-layer in-memory footprint (event window including transient live
   * chunks, staged assistant settlements, tool outputs, and projections). Downstream
   * `UiConversation` assembly overhead is accounted for by callers such as `SessionKeepalive`.
   */
  estimatedBytes(): number {
    const projectionRevision = this.projections.revision;
    if (this.cachedProjectionBytesRevision !== projectionRevision) {
      this.cachedProjectionBytes = estimateUnknownBytes(this.projections.values());
      this.cachedProjectionBytesRevision = projectionRevision;
    }
    const eventBytes =
      this.eventSource.estimatedBytes > 0
        ? this.eventSource.estimatedBytes
        : estimateJournalBytes(this.cachedJournal);
    return (
      eventBytes +
      this.assistantStream.estimatedPendingBytes() +
      this.toolOutputs.estimatedBytes +
      this.cachedProjectionBytes
    );
  }

  /** Capture only display data before releasing the runtime and its transport. */
  captureView(): SessionViewData | undefined {
    if (this.lastSyncedAt === undefined || this.removed) return;
    const journal = this.events?.capture() ?? this.cachedJournal;
    return {
      ...(journal === undefined ? {} : { journal }),
      toolOutputs: new Map(this.toolOutputs.values),
      entries: this.eventSource.getSnapshot().entries,
      baseSeq: this.baseSeq,
      hasMore: this.hasMore,
      projections: this.projections.values(),
      lastSyncedAt: this.lastSyncedAt,
    };
  }

  // ---- Manager-only entry points (@internal; never called by the UI) ----

  /**
   * Running-bit relay from the host stream (list entry and snapshot stay consistent).
   * @param running - the new running state.
   */
  handleRunning(running: boolean): void {
    // Running converts display state without establishing durable turn history.
    if (running && this.blankBit) {
      this.blankBit = false;
      this.notifier.markDirty();
    }
    if (running) this.firstPromptPendingTurn = false;
    // Only a real running → idle edge ends the local clock. A repeated idle
    // relay during pending upload or submission must not erase a fresh anchor.
    if (this.running === running) return;
    if (!running) this.localRunAnchor = undefined;
    this.running = running;
    this.notifier.markDirty();
  }

  /**
   * Install or clear the catalog-discovered transport address. A changed
   * address rebuilds an already-open window through its new history route.
   * @param address - direct parent/child address, or undefined for ordinary transport.
   * @param parentAvailable - latest exact-parent availability hint, or undefined before a catalog read.
   */
  configureSubagent(address: SubagentAddress | undefined, parentAvailable?: boolean): void {
    const same =
      this.address?.parentSessionId === address?.parentSessionId &&
      this.address?.childSessionId === address?.childSessionId &&
      this.address?.mode === address?.mode;
    this.address = address;
    this.parentAvailable = parentAvailable;
    if (!same && this.openState !== "cold") void this.resync();
    else this.notifier.markDirty();
  }

  /**
   * Update only the parent availability hint from a catalog refresh.
   * @param available - whether the exact direct parent is live.
   */
  handleSubagentParentAvailable(available: boolean): void {
    if (this.parentAvailable === available) return;
    this.parentAvailable = available;
    this.notifier.markDirty();
  }

  /**
   * Apply the Manager's effective display blank, further reconciled with the
   * current `sessionListMetadata` projection. Local send attempts and current
   * running state prevent re-blanking; an earlier false summary alone does not.
   * The Manager retains acceptance and earlier running observations across
   * Session-object replacement.
   * @param blank - New Session display state after Manager reconciliation.
   */
  handleBlank(blank: boolean): void {
    blank = blank && this.projections.values().sessionListMetadata?.blank !== false;
    if (blank === this.blankBit) return;
    if (blank && (this.promptAttempted || this.running)) return;
    this.blankBit = blank;
    this.notifier.markDirty();
  }

  /** `api-session/removed` relay: flag the snapshot while retaining the resident instance. */
  handleRemoved(): void {
    this.removed = true;
    this.notifier.markDirty();
  }

  /** Restore a retained instance when the Host confirms the same Session exists. */
  handleRestored(): void {
    if (!this.removed) return;
    this.removed = false;
    this.notifier.markDirty();
  }

  /**
   * `api-session/error` relay: the outlet for live failures with no turn position.
   * @param message - the stringified error.
   */
  handleAgentError(message: string): void {
    this.lastAgentError = message;
    this.notifier.markDirty();
  }

  /**
   * Stop the Session's live Remote source.
   * @returns when the Remote iterator has completed teardown.
   */
  async dispose(): Promise<void> {
    this.stopObservingInbox();
    // Unsettled echoes retire as failed so their owners can restore or
    // release browser resources; admitted echoes keep their observed outcome.
    for (const [requestId, settlement] of [...this.submissionSettlements]) {
      if (settlement.admitted !== undefined)
        this.scheduleObservedRetirement(requestId, settlement.admitted);
      else this.retireFailedSubmission(requestId);
    }
    this.openGeneration++;
    const events = this.events;
    this.events = undefined;
    await events?.dispose();
  }

  // ---- Private ----

  /** @param generation - openGeneration at launch; stale passes cannot publish after replacement. */
  private async doOpen(generation: number): Promise<void> {
    this.openState = "loading";
    this.openError = null;
    this.olderError = null;
    this.loadingOlder = false;
    this.notifier.markDirty();
    let epoch = this.cachedJournal?.epoch;
    const events = new SessionEventStream(
      this.remote,
      this.sessionAddress(),
      {
        publish: (change) => {
          if (generation !== this.openGeneration || this.events !== events) return;
          if (change.type === "replace") {
            if (epoch && events.journalEpoch !== epoch)
              this.projections.discard(WEB_FOLLOW_PROJECTION_KEYS);
            epoch = events.journalEpoch;
          }
          this.acceptEventChange(change);
        },
        failed: (error) => {
          this.failEventStream(events, generation, error);
        },
      },
      this.cachedJournal,
    );
    this.events = events;
    try {
      await events.open(HISTORY_PAGE_OPTIONS);
      if (generation !== this.openGeneration || this.events !== events) return;
      this.cachedJournal = undefined;
      this.openState = "open";
    } catch (error) {
      if (generation !== this.openGeneration || this.events !== events) return;
      const failure = toRemoteOpenFailure(error, "Failed to open session history.");
      if (!isRemoteFailure(error)) {
        console.error(`[session-controller] session open failed (${this.sessionId}):`, error);
      }
      this.events = undefined;
      this.openState = "error";
      this.openError = failure;
      void events.dispose();
    } finally {
      if (generation === this.openGeneration) this.notifier.markDirty();
    }
  }

  /** Apply one contiguous journal update already reconciled by the Remote stream. */
  private acceptEventChange(change: SessionJournalChange): void {
    switch (change.type) {
      case "replace":
        this.installWindow(
          change.entries,
          change.hasMore,
          change.page.projections === undefined
            ? undefined
            : projectionsBaseline(change.page.projections),
          change.page.assistantStream,
          change.unchanged === true,
        );
        break;
      case "prepend":
        this.prependWindow(change.entries, change.hasMore);
        break;
      case "append":
        this.publishAssistantEntry(this.assistantStream.acceptDurable(change.entry));
        break;
      case "assistant-stream":
        this.publishAssistantEntry(this.assistantStream.acceptFrame(change.frame));
        break;
      case "projection":
        this.projections.applyLive(change.key, change.value, SessionSeq(change.seq));
        if (change.key === WEB_ACTIVE_TURN_PROJECTION) {
          this.retireOrphanedSteeringSubmissions({ activeTurnChanged: true });
        }
        if (change.key === "subagent" && this.address?.mode === "unknown") {
          this.notifier.markDirty();
        }
        break;
    }
    const previousSyncedAt = this.lastSyncedAt;
    this.lastSyncedAt = Date.now();
    // Assistant stream frames carry live body deltas consumed via `eventSource`, not
    // `SessionSnapshot` fields; avoid per-chunk snapshot rebuilds once synced.
    if (change.type !== "assistant-stream" || previousSyncedAt === undefined) {
      this.notifier.markFrameDirty();
    }
  }

  /** Replace the complete contiguous window and apply page-owned projection metadata. */
  private installWindow(
    entries: readonly SessionEventLikeEntry[],
    hasMore: boolean,
    projections?: ProjectionsBaseline,
    assistantStream?: SessionAssistantStreamBaseline,
    unchanged = false,
  ): void {
    // A durable gap-repair page has no assistant baseline. Clearing transient
    // attempts makes a held notification reopen follow once for an atomic
    // page/baseline pair instead of applying it to an unrelated repair cut.
    const currentSnapshot = this.eventSource.getSnapshot();
    const visible = this.assistantStream.replace(entries, assistantStream);
    const hasTransientEntry =
      assistantStream?.activeAttempt !== undefined ||
      visible.some((entry) => entry.type === "transient") ||
      currentSnapshot.entries.some((entry) => entry.type === "transient");
    const sameWindow =
      unchanged &&
      !hasTransientEntry &&
      visible.length === currentSnapshot.entries.length &&
      hasMore === currentSnapshot.hasMore &&
      visible.every((entry, index) => {
        const current = currentSnapshot.entries[index];
        return current?.type === entry.type && current.event.seq === entry.event.seq;
      });
    this.baseSeq = SessionLogOffset(entries[0]?.event.seq ?? 0);
    this.hasMore = hasMore;
    if (this.pendingHistory !== null) {
      this.pendingHistory.beforeSeq = this.baseSeq;
      this.pendingHistory.hasMore = hasMore;
      this.pendingHistory.pages.length = 0;
    }
    if (visible.some((entry) => entry.event.type === "turn/start"))
      this.firstPromptPendingTurn = false;
    if (projections !== undefined) this.projections.seed(projections, WEB_FOLLOW_PROJECTION_KEYS);
    if (!sameWindow) {
      this.eventSource.replace(visible, hasMore);
    }
    // A new follow baseline replaces confirmed optimistic inputs with Host-owned rows.
    // Receipt-backed inputs are accepted, not failed, even if their history is outside this window.
    if (projections !== undefined) {
      for (const [requestId, { receipt }] of this.submissionSettlements) {
        if (receipt !== undefined && receipt.seq <= projections.asOfSeq) {
          this.scheduleObservedRetirement(requestId, receipt.attachments);
        }
      }
    }
    const previouslyAdmittedAnchor = this.localRunAnchor?.admitted === true;
    for (const entry of visible) this.observeSubmissionEvent(entry.event);
    if (
      this.localRunAnchor?.admitted &&
      isAnchorTurnClosedInWindow(
        visible,
        hasMore,
        this.localRunAnchor.requestId,
        previouslyAdmittedAnchor,
      )
    ) {
      this.localRunAnchor = undefined;
    }
    if (projections !== undefined) {
      const inbox = projections.values.inbox as InboxState | undefined;
      for (const target of ["next-turn", "next-step"] as const) {
        this.observeSubmissionInsertions(target, inbox?.[target] ?? [], 0, projections.asOfSeq);
      }
    }
    this.retireOrphanedSteeringSubmissions({
      activeTurnChanged:
        projections !== undefined && Object.hasOwn(projections.values, WEB_ACTIVE_TURN_PROJECTION),
      windowClosed: isWindowTailTurnClosed(visible, hasMore),
    });
    this.notifier.markDirty();
  }

  private publishAssistantEntry(result: ClientAssistantStreamResult): void {
    if (result?.type === "rebaseline") {
      const events = this.events;
      queueMicrotask(() => {
        if (events !== undefined && this.events === events) events.restart();
      });
      return;
    }
    if (result?.type === "settlement") {
      this.eventSource.settleAssistant(result.attemptId, result.entry);
      this.observeSubmissionEvent(result.entry.event);
      return;
    }
    if (result?.type === "abandonment") {
      this.eventSource.settleAssistant(result.attemptId);
      return;
    }
    if (result?.type === "publish") {
      const changed = this.appendLive(result.entry);
      if (result.retireAttemptId !== undefined)
        this.eventSource.settleAssistant(result.retireAttemptId);
      if (changed) this.notifier.markDirty();
    } else if (result?.type === "transient") {
      this.eventSource.append(result.entry);
    }
  }

  /** Prepend one stream-validated history page. */
  private prependWindow(entries: readonly SessionEventLikeEntry[], hasMore: boolean): void {
    if (this.pendingHistory !== null) {
      const pending = this.pendingHistory;
      pending.beforeSeq =
        entries[0] === undefined ? pending.beforeSeq : SessionLogOffset(entries[0].event.seq);
      pending.hasMore = hasMore;
      pending.pages.push(entries);
      return;
    }
    const previousHasMore = this.hasMore;
    this.baseSeq = entries[0] === undefined ? this.baseSeq : SessionLogOffset(entries[0].event.seq);
    this.hasMore = hasMore;
    this.eventSource.prepend(entries, hasMore);
    if (previousHasMore !== hasMore) this.notifier.markDirty();
    for (const { event } of entries) {
      if (event.type === "user/message") this.observeSubmissionMessage(event.data, true);
      else if (event.type === "agent/inbox/spliced") {
        // Older queue events prove acceptance without replaying settlement transitions.
        for (const { source } of event.data.inserted) {
          if (source.kind === "user" && "rpcId" in source) this.confirmPrompt(source.rpcId);
        }
      }
    }
  }

  /** Append one stream-validated live event. */
  private appendLive(entry: SessionLiveEventEntry): boolean {
    const event = entry.event;
    const awaitingFirstTurn = this.firstPromptPendingTurn;
    if (event.type === "turn/start") this.firstPromptPendingTurn = false;
    this.eventSource.append(entry);
    // After the feed append: the conversation assembly's animation frame is
    // registered by the feed subscribers above, so the echo-retirement frame
    // scheduled here always runs after the durable node became renderable.
    this.observeSubmissionEvent(event);
    let anchorCleared = false;
    if (event.type === "turn/end") {
      if (this.localRunAnchor?.admitted) {
        this.localRunAnchor = undefined;
        anchorCleared = true;
      }
      this.retireOrphanedSteeringSubmissions({ liveTurnEnded: true });
    }
    return awaitingFirstTurn !== this.firstPromptPendingTurn || anchorCleared;
  }

  /** Observe durable acceptance even when insertion and claim share one projection notification. */
  private observeSubmissionEvent(event: SessionEventLike): void {
    if (event.type === "user/message") {
      this.observeSubmissionMessage(event.data, true);
      return;
    }
    if (
      this.submissionSettlements.size === 0 &&
      this.inFlightPrompts.size === 0 &&
      this.promptError?.requestId === undefined
    )
      return;
    if (event.type === "command/run") {
      const source = event.data.source;
      if (source.kind === "user" && typeof source.rpcId === "string") {
        const requestId = source.rpcId as SessionRequestId;
        this.confirmPrompt(requestId);
        this.scheduleObservedRetirement(requestId, []);
      }
      return;
    }
    if (event.type === "agent/inbox/spliced") {
      const { target, start, removedCount = 0, inserted, outcome } = event.data;
      for (const [requestId, settlement] of this.submissionSettlements) {
        const receipt = settlement.receipt;
        if (receipt?.target !== target || receipt.index === null || receipt.seq >= event.seq)
          continue;
        const removed = receipt.index >= start && receipt.index < start + removedCount;
        if (removed && outcome === "canceled") this.retireFailedSubmission(requestId);
        else
          settlement.receipt = {
            ...receipt,
            seq: event.seq,
            index: removed
              ? null
              : receipt.index < start
                ? receipt.index
                : receipt.index + inserted.length - removedCount,
          };
      }
      this.observeSubmissionInsertions(target, inserted, start, event.seq);
      for (const message of inserted) this.observeSubmissionMessage(message, false, target);
      return;
    }
    if (event.type === "request/context" || event.type === "turn/end") {
      for (const [requestId, settlement] of this.submissionSettlements) {
        if (
          settlement.admitted === undefined &&
          settlement.receipt?.index === null &&
          settlement.receipt.seq < event.seq
        )
          this.retireFailedSubmission(requestId);
      }
      return;
    }
  }

  private observeSubmissionInsertions(
    target: InboxTarget,
    messages: readonly UserMessage[],
    start: number,
    seq: number,
  ): void {
    for (const [index, message] of messages.entries()) {
      const source = message.source;
      if (source.kind !== "user" || !("rpcId" in source)) continue;
      this.confirmPrompt(source.rpcId);
      const settlement = this.submissionSettlements.get(source.rpcId);
      if (
        settlement === undefined ||
        settlement.placement === "queued" ||
        settlement.retiring ||
        (settlement.receipt?.seq ?? -1) > seq
      )
        continue;
      settlement.receipt = {
        target,
        seq,
        index: start + index,
        attachments: attachmentRefsIn(message.content),
      };
    }
  }

  private observeSubmissionMessage(
    message: UserMessage,
    admitted: boolean,
    target?: InboxTarget,
  ): void {
    const source = message.source;
    if (source.kind !== "user" || !("rpcId" in source)) return;
    this.confirmPrompt(source.rpcId);
    if (admitted && this.localRunAnchor?.requestId === source.rpcId) {
      this.localRunAnchor.admitted = true;
      this.localRunAnchor.unconfirmed = false;
    }
    const settlement = this.submissionSettlements.get(source.rpcId);
    if (settlement === undefined || settlement.retiring) return;
    if (!admitted) {
      // Host admission can queue a send that looked idle in this browser.
      if (settlement.placement === "queued" || target === "next-turn")
        this.scheduleObservedRetirement(source.rpcId, attachmentRefsIn(message.content));
      return;
    }
    settlement.admitted = attachmentRefsIn(message.content);
    this.notifySubmissionObserved(settlement, settlement.admitted);
    this.retireAdmittedSubmission(source.rpcId);
  }

  /** Retire admitted Chat identities only after stale Inbox rows can no longer reappear. */
  private retireAdmittedSubmission(requestId: SessionRequestId): void {
    const settlement = this.submissionSettlements.get(requestId);
    if (settlement?.admitted === undefined) return;
    const receipt = settlement.receipt;
    if (receipt?.index === null && (this.projections.seqOf("inbox") ?? -1) < receipt.seq) return;
    this.scheduleObservedRetirement(requestId, settlement.admitted);
  }

  /** Inbox acceptance retires queued echoes; its watermark completes admitted Chat handoffs. */
  private observeSubmissionInbox(): void {
    if (
      this.submissionSettlements.size === 0 &&
      this.inFlightPrompts.size === 0 &&
      this.promptError?.requestId === undefined
    )
      return;
    const inbox = this.projections.get("inbox") as InboxState | undefined;
    if (inbox === undefined) return;
    const seq = this.projections.seqOf("inbox");
    for (const target of ["next-turn", "next-step"] as const) {
      if (seq !== undefined) this.observeSubmissionInsertions(target, inbox[target], 0, seq);
      for (const message of inbox[target]) this.observeSubmissionMessage(message, false, target);
    }
    for (const requestId of this.submissionSettlements.keys())
      this.retireAdmittedSubmission(requestId);
  }

  private notifySubmissionObserved(
    settlement: {
      readonly onObserved?:
        ((attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[]) => void) | undefined;
      observed: boolean;
    },
    attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[],
  ): void {
    if (settlement.observed) return;
    settlement.observed = true;
    settlement.onObserved?.(attachments);
  }

  /**
   * Latch one observed settlement and remove the echo an animation frame
   * later. The delay keeps the echo in the snapshot until the frame in which
   * the durable node (whose assembly frame was registered first) is
   * renderable; the render-time rpcId dedupe hides the one-frame overlap.
   */
  private scheduleObservedRetirement(
    requestId: SessionRequestId,
    attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[],
  ): void {
    const settlement = this.submissionSettlements.get(requestId);
    if (settlement === undefined || settlement.retiring) return;
    settlement.retiring = true;
    this.notifySubmissionObserved(settlement, attachments);
    scheduleFrame(() => {
      this.finishSubmission(requestId, { reason: "observed", attachments });
    });
  }

  /** Retire an accepted steer if its target turn already ended before prompt() resolved. */
  private reconcileAcceptedSteer(requestId: SessionRequestId): void {
    const settlement = this.submissionSettlements.get(requestId);
    if (
      settlement === undefined ||
      settlement.placement !== "steering" ||
      !settlement.accepted ||
      settlement.admitted !== undefined ||
      settlement.retiring ||
      settlement.receipt !== undefined ||
      settlement.expectedTurnId === null
    ) {
      return;
    }
    const activeTurnId = this.activeTurnForSteering();
    if (activeTurnId !== null && activeTurnId !== settlement.expectedTurnId) {
      this.retireFailedSubmission(requestId);
    }
  }

  /** Retire accepted, unadmitted steering echoes whose targeted turn has ended without inbox receipts. */
  private retireOrphanedSteeringSubmissions(options: {
    readonly activeTurnChanged?: boolean;
    readonly liveTurnEnded?: boolean;
    readonly windowClosed?: boolean;
  }): void {
    if (this.submissionSettlements.size === 0) return;
    const activeTurnId = this.activeTurnForSteering();
    for (const [requestId, settlement] of [...this.submissionSettlements]) {
      if (
        settlement.placement !== "steering" ||
        !settlement.accepted ||
        settlement.admitted !== undefined ||
        settlement.retiring ||
        settlement.receipt !== undefined
      ) {
        continue;
      }
      if (settlement.expectedTurnId !== null) {
        if (options.activeTurnChanged && activeTurnId !== settlement.expectedTurnId) {
          this.retireFailedSubmission(requestId);
        }
        continue;
      }
      if (options.liveTurnEnded || options.windowClosed) {
        this.retireFailedSubmission(requestId);
      }
    }
  }

  private recordLocalRunAnchor(requestId: SessionRequestId, time: number): void {
    if (this.localRunAnchor === undefined || this.localRunAnchor.unconfirmed) {
      this.localRunAnchor = { requestId, time, admitted: false, unconfirmed: false };
    }
  }

  private settleFailedLocalRunAnchor(
    requestId: SessionRequestId,
    preserveUnconfirmed: boolean,
  ): void {
    if (this.localRunAnchor?.requestId !== requestId) return;
    if (preserveUnconfirmed) {
      this.localRunAnchor = { ...this.localRunAnchor, unconfirmed: true };
      return;
    }
    const nextTranscript = this.pendingSubmissions.find(
      (echo) => echo.placement === "transcript" && echo.requestId !== requestId,
    );
    this.localRunAnchor =
      nextTranscript === undefined
        ? undefined
        : {
            requestId: nextTranscript.requestId,
            time: nextTranscript.time,
            admitted: false,
            unconfirmed: false,
          };
  }

  /** Remove one unsettled echo immediately (prompt rejection, abort, or disposal). */
  private retireFailedSubmission(
    requestId: SessionRequestId,
    options?: { readonly preserveRunAnchor?: boolean },
  ): void {
    if (this.submissionTarget !== undefined) {
      this.submissionTarget.retireFailedSubmission(requestId, options);
      return;
    }
    const settlement = this.submissionSettlements.get(requestId);
    if (settlement === undefined || settlement.retiring || settlement.admitted !== undefined)
      return;
    settlement.retiring = true;
    this.finishSubmission(requestId, { reason: "failed" }, options);
  }

  /** Single removal point: drop the echo, publish, then notify the owner. */
  private finishSubmission(
    requestId: SessionRequestId,
    retirement: PendingSubmissionRetirement,
    options?: { readonly preserveRunAnchor?: boolean },
  ): void {
    if (this.submissionTarget !== undefined) {
      this.submissionTarget.finishSubmission(requestId, retirement, options);
      return;
    }
    const settlement = this.submissionSettlements.get(requestId);
    /* v8 ignore next -- retiring latches before every schedule, so one settlement never finishes twice. */
    if (settlement === undefined) return;
    this.submissionSettlements.delete(requestId);
    this.pendingSubmissions = this.pendingSubmissions.filter(
      (echo) => echo.requestId !== requestId,
    );
    if (retirement.reason === "failed") {
      this.settleFailedLocalRunAnchor(requestId, options?.preserveRunAnchor === true);
    }
    this.notifier.markDirty();
    settlement.onRetire?.(retirement);
  }

  /** Publish a terminal background failure only while this stream still owns the Session. */
  private failEventStream(events: SessionEventStream, generation: number, error: unknown): void {
    if (generation !== this.openGeneration || this.events !== events) return;
    const failure = toRemoteOpenFailure(error, "Session event stream failed.");
    if (!isRemoteFailure(error)) {
      console.error(`[session-controller] session stream failed (${this.sessionId}):`, error);
    }
    this.openGeneration++;
    this.cachedJournal = events.capture();
    this.events = undefined;
    this.openPromise = null;
    this.openState = "error";
    this.openError = failure;
    void events.dispose();
    this.notifier.markDirty();
  }

  private buildSnapshot(): SessionSnapshot {
    const identity = this.projections.values().subagent;
    return {
      sessionId: this.sessionId,
      pendingSubmissions: this.pendingSubmissions,
      running: this.running,
      ...(this.localRunAnchor === undefined ? {} : { localRunStartTime: this.localRunAnchor.time }),
      subagent:
        this.address === undefined
          ? null
          : {
              address:
                this.address.mode === "unknown" && identity != null
                  ? { ...this.address, mode: identity.mode }
                  : this.address,
              ...(this.parentAvailable === undefined
                ? {}
                : { parentAvailable: this.parentAvailable }),
            },
      removed: this.removed,
      openState: this.openState,
      ...(this.lastSyncedAt === undefined ? {} : { lastSyncedAt: this.lastSyncedAt }),
      openError: this.openError,
      hasMore: this.hasMore,
      loadingOlder: this.loadingOlder,
      olderError: this.olderError,
      promptError: this.promptError,
      blank: this.blankBit,
      lastAgentError: this.lastAgentError,
      promptAttempted: this.promptAttempted,
      awaitingFirstTurn: this.firstPromptPendingTurn,
    };
  }

  private sessionAddress(): SessionAddress {
    return this.address === undefined
      ? { kind: "session", sessionId: this.sessionId }
      : { kind: "subagent", ...this.address };
  }
}

/** Run one callback on the next animation frame, or a macrotask where no frame clock exists. */
function scheduleFrame(fn: () => void): void {
  if (typeof requestAnimationFrame === "function")
    requestAnimationFrame(() => {
      fn();
    });
  else setTimeout(fn, 0);
}

/** True when the window's latest turn boundary is `turn/end`, or the complete log is empty. */
function isWindowTailTurnClosed(
  entries: readonly SessionEventLikeEntry[],
  hasMore: boolean,
): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "event") continue;
    if (entry.event.type === "turn/start") return false;
    if (entry.event.type === "turn/end") return true;
  }
  return !hasMore && entries.length === 0;
}

/** True when `turn/end` appears after the anchored user message, or its paged-out turn is closed. */
function isAnchorTurnClosedInWindow(
  entries: readonly SessionEventLikeEntry[],
  hasMore: boolean,
  requestId: SessionRequestId,
  previouslyAdmitted: boolean,
): boolean {
  let sawTurnEnd = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "event") continue;
    const event = entry.event;
    if (event.type === "turn/end") {
      sawTurnEnd = true;
      continue;
    }
    if (
      event.type === "user/message" &&
      event.data.source.kind === "user" &&
      "rpcId" in event.data.source &&
      event.data.source.rpcId === requestId
    ) {
      return sawTurnEnd;
    }
  }
  return previouslyAdmitted && isWindowTailTurnClosed(entries, hasMore);
}

/** Attachment references in one structurally-read content block list, in block order. */
function attachmentRefsIn(content: unknown): readonly (ImageAttachmentRef | FileAttachmentRef)[] {
  if (!Array.isArray(content)) return [];
  const refs: Array<ImageAttachmentRef | FileAttachmentRef> = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const candidate = block as { readonly type?: unknown; readonly attachment?: unknown };
    if (
      (candidate.type === "image" || candidate.type === "file") &&
      typeof candidate.attachment === "object" &&
      candidate.attachment !== null
    ) {
      refs.push(candidate.attachment as ImageAttachmentRef | FileAttachmentRef);
    }
  }
  return refs;
}
