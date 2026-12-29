/**
 * Session-bound input registry and default-send routing for Conversation.
 * Each retained Session binding owns one shell, its input listeners, and its
 * catalog subscription. Saved drafts enter the model before the first lookup
 * returns; Session-scope disposal releases the shell and its resources.
 */
import type {} from "@deepseek-ai/dsh-client-product-analytics/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type { ModelSelectionProjection } from "@deepseek-ai/dsh-api-session-controller/types";
import type { PlanProjection } from "@deepseek-ai/dsh-plan-mode/types";
import type { GoalProjection } from "@deepseek-ai/dsh-goal/types";
import type { Context } from "@deepseek-ai/cordis";
import type {
  ISessions,
  SessionBinding,
  SessionFace,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import type { InboxState } from "@deepseek-ai/dsh-agent/types";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type {
  DraftAttachmentId,
  DraftAttachmentSerializationResult,
  DraftInitializationOptions,
  DraftInitializationResult,
  DraftReferenceInsertion,
  InputTriggerController,
  SessionInputResolver,
  SessionInput,
  SubmitOutcome,
} from "../contract/input.ts";
import type { ComposerKeyboard } from "../contract/draft-editor.ts";
import type { InputSubmitMode } from "../contract/composer-submission.ts";
import type { PasteMarkdownMode } from "../../submission-settings.ts";
import type { ComposerAttachment } from "../contract/slots.ts";
import type { PopupDismissFace } from "./facade.ts";
import { SessionInputShell } from "./facade.ts";
import {
  CancelledPromptRecovery,
  type CancelWatchHandle,
  type RestoredCancelledPrompt,
} from "./cancelled-prompt-recovery.ts";
import type { PendingDraftBuffer } from "./pending-draft.ts";
import { restoreQueuedTextAndAnnotations } from "../queue/edit-queue.ts";
import { reportMessageSubmission } from "./submission-analytics.ts";
import {
  clearConversationDraft,
  readConversationDraft,
  writeConversationDraft,
} from "../stores.ts";

/** Structural command face for per-session popup resolution. */
interface CommandFace {
  popupFor(actx: Context): PopupDismissFace;
}

/** Optional input-trigger service resolved without importing its implementation. */
interface InputTriggerServiceFace {
  /** @param actx - Session scope. @returns that Session's trigger provider. */
  sessionOf(actx: Context): InputTriggerController;
}

/** Attachment-send face resolved lazily to keep hub/service construction acyclic. */
interface ConversationAttachmentFace {
  sendSession(
    session: SessionFace,
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal?: AbortSignal,
    onRequestId?: (requestId: string) => void,
  ): Promise<SubmitOutcome>;
  resolveDraftAttachments(ids: readonly DraftAttachmentId[]): readonly ComposerAttachment[];
  createDrafts(sessionId: SessionId, files: readonly File[]): readonly ComposerAttachment[];
  serializeDraftAttachments(
    attachmentIds: readonly DraftAttachmentId[],
  ): Promise<DraftAttachmentSerializationResult>;
  rebindDraftFiles(sessionId: SessionId, ids: readonly DraftAttachmentId[]): void;
  releaseDraftAttachment(id: DraftAttachmentId): void;
  releaseDraftAttachments(attachments: readonly ComposerAttachment[]): void;
}

/** Deferred cancelled prompts waiting for one session's composer to return to `"plain"`. */
interface PendingCancelledRestore {
  readonly binding: SessionBinding;
  readonly items: RestoredCancelledPrompt[];
  focusEnd: boolean;
  applying: boolean;
  unsubscribe: () => void;
}

/** Optional continuation invoked when a busy-deferred draft handoff later completes. */
export interface DraftHandoffOptions {
  readonly onDeferredComplete?: () => void;
}

/** Deferred draft handoff waiting for a busy source or target composer to settle to `"plain"`. */
interface PendingDraftHandoff {
  readonly sourceId: SessionId;
  readonly targetId: SessionId;
  readonly sourceBinding: SessionBinding | undefined;
  readonly targetBinding: SessionBinding | undefined;
  readonly sourceHold: { release(): void } | undefined;
  readonly targetHold: { release(): void } | undefined;
  readonly subscribedShells: Set<SessionInputShell>;
  readonly unsubscribes: Array<() => void>;
  readonly onComplete: (() => void) | undefined;
  applying: boolean;
  disposed: boolean;
}

/** Session-addressed input facade registry (SessionInputResolver face + composer-layer extras). */
export class InputHub implements SessionInputResolver {
  private readonly shells = new WeakMap<SessionBinding, SessionInputShell>();
  private readonly cancelledRecovery = new CancelledPromptRecovery();
  private readonly pendingCancelledRestores = new Map<SessionId, PendingCancelledRestore>();
  private readonly pendingDraftHandoffs = new Map<SessionId, PendingDraftHandoff>();
  private readonly replacementTargets = new Map<DraftAttachmentId, SessionId>();

  /**
   * @param ctx - client root context (services resolved lazily per call — boot order stays free).
   * @param t - conversation-namespace translate thunk (reads the active locale at call time).
   */
  constructor(
    private readonly rootCtx: Context,
    private readonly t: TranslateNS<"conversation">,
    private readonly pendingDraft?: PendingDraftBuffer,
    private readonly pasteMarkdownMode?: () => PasteMarkdownMode,
  ) {}

  /**
   * Resolve the facade for one session-scope ctx (SessionInputResolver face).
   * @param actx - session-scope context.
   * @returns the resident per-session facade.
   */
  for(actx: Context): SessionInput {
    const sessions = this.sessions();
    const session = sessions.sessionOf(actx);
    const binding = session === undefined ? undefined : sessions.binding(session.sessionId);
    if (binding === undefined || binding.session !== session) {
      throw new Error("conversation.input.for requires a retained Session scope");
    }
    return this.shellFor(binding);
  }

  captureReferenceInsertion(binding: SessionBinding): DraftReferenceInsertion | undefined {
    const sessions = this.sessions();
    const shell = this.shells.get(binding);
    if (sessions.binding(binding.sessionId) !== binding || shell === undefined) return;
    const conversation = this.rootCtx.get("conversation");
    if (conversation === undefined) return;
    const span = shell.actions.captureInsertion();
    const blocks = conversation.blocks.storeFor(binding.sessionId);
    const status = this.rootCtx.uiSession.sessionStatus;
    let used = false;
    const available = (): boolean => {
      const state = binding.session.getSnapshot();
      return (
        !used &&
        sessions.binding(binding.sessionId) === binding &&
        state.openState === "open" &&
        !state.removed &&
        blocks.getSnapshot() === undefined &&
        status.getSnapshot().get(binding.sessionId)?.pendingInteraction === undefined &&
        shell.snapshot.draftRev === span.draftRev &&
        shell.canInsertReferences()
      );
    };
    return {
      getSnapshot: available,
      subscribe: (listener) => {
        const off = [
          sessions.list.subscribe(listener),
          binding.session.subscribe(listener),
          shell.state.subscribe(listener),
          blocks.subscribe(listener),
          status.subscribe(listener),
          shell.editor.subscribeAvailability(listener),
        ];
        return () => off.forEach((dispose) => dispose());
      },
      insert: (reference) => {
        const allowed = available();
        used = true;
        return allowed && shell.insertReferences([reference], span);
      },
    };
  }

  requestDraftInitialization(
    binding: SessionBinding,
    options: DraftInitializationOptions,
  ): DraftInitializationResult {
    if (this.sessions().binding(binding.sessionId) !== binding) {
      throw new Error(
        "conversation.input.requestDraftInitialization requires a retained Session binding",
      );
    }
    return this.shellFor(binding).requestDraftInitialization(options);
  }

  adoptPendingDraft(
    binding: SessionBinding,
    options?: DraftInitializationOptions,
  ): DraftInitializationResult {
    if (this.sessions().binding(binding.sessionId) !== binding) {
      throw new Error("conversation.input.adoptPendingDraft requires a retained Session binding");
    }
    const pending = this.pendingDraft?.take();
    const shell = this.shellFor(binding);
    if (options !== undefined) {
      if (pending?.modified) {
        return shell.requestDraftInitialization({
          prompt: pending.text,
          clearPreviousDraft: true,
        });
      }
      return shell.requestDraftInitialization(options);
    }
    if (pending !== undefined && pending.text !== "") {
      shell.setDraft(pending.text);
      return "applied";
    }
    return "preserved";
  }

  /**
   * Hand off any unsent composer draft (editor document, selection, inline
   * references, draft attachments, response annotations, or persisted storage)
   * when a temporary draft session binds to its canonical Host thread.
   * When the source or target composer is temporarily busy (`adjudicating` /
   * `submitting`), keeps the live bindings retained, retries automatically once
   * idle, and invokes `options.onDeferredComplete` if the retry succeeds.
   * @returns true when the handoff completed synchronously (or no source draft
   *   existed); false when deferred or refused, leaving the source draft untouched.
   */
  handoffDraft(sourceId: SessionId, targetId: SessionId, options?: DraftHandoffOptions): boolean {
    const previousPending = this.pendingDraftHandoffs.get(sourceId);
    const outcome = this.attemptHandoffDraft(sourceId, targetId);
    if (outcome === "succeeded") {
      if (previousPending !== undefined) this.clearPendingDraftHandoff(sourceId);
      return true;
    }
    if (outcome === "busy") {
      const mergedOnComplete =
        previousPending?.targetId === targetId && previousPending.onComplete !== undefined
          ? options?.onDeferredComplete === undefined
            ? previousPending.onComplete
            : () => {
                previousPending.onComplete?.();
                options.onDeferredComplete?.();
              }
          : options?.onDeferredComplete;
      // Schedule replacement before releasing previous retainers so live bindings
      // never dip to zero references on duplicate session-bound events.
      if (previousPending !== undefined) this.detachPendingDraftHandoff(previousPending);
      this.schedulePendingDraftHandoff(sourceId, targetId, mergedOnComplete);
      if (previousPending !== undefined) this.releasePendingHandoffRetainers(previousPending);
      return false;
    }
    if (previousPending !== undefined) this.clearPendingDraftHandoff(sourceId);
    return false;
  }

  private attemptHandoffDraft(
    sourceId: SessionId,
    targetId: SessionId,
  ): "succeeded" | "busy" | "rejected" {
    if (sourceId === targetId) return "rejected";
    const sessions = this.sessions();
    const sourceBinding = sessions.binding(sourceId);
    const sourceShell = sourceBinding === undefined ? undefined : this.shells.get(sourceBinding);
    if (sourceShell !== undefined && !sourceShell.isDisposed) {
      sourceShell.editor.flush();
      const phase = sourceShell.snapshot.phase;
      if (phase === "adjudicating" || phase === "submitting") return "busy";
      const hasEditor = !sourceShell.isEmptyEditor();
      const attachmentIds = [...sourceShell.snapshot.attachmentIds];
      const annotations = [...sourceShell.snapshot.responseAnnotations];
      if (!hasEditor && attachmentIds.length === 0 && annotations.length === 0) {
        clearConversationDraft(sourceId);
        return "succeeded";
      }
      const targetBinding = sessions.binding(targetId);
      if (targetBinding !== undefined) {
        const targetShell = this.shellFor(targetBinding);
        if (targetShell.isDisposed) return "rejected";
        const targetPhase = targetShell.snapshot.phase;
        if (targetPhase === "adjudicating" || targetPhase === "submitting") return "busy";
        if (!targetShell.isEmptyDraft()) return "rejected";
        const snapshot = sourceShell.draftSnapshot;
        const needsStorageWrite =
          typeof localStorage !== "undefined" &&
          (snapshot.text !== "" || snapshot.references.length > 0);
        // Confirm target persistence before mutating targetShell or deleting sourceId so
        // quota/storage failures leave both shells and the source backup untouched — even
        // when targetShell uses a mounted view store whose subscriber swallows setItem errors.
        if (needsStorageWrite && !writeConversationDraft(targetId, snapshot)) {
          return "rejected";
        }
        if (hasEditor && !targetShell.adoptEditorFrom(sourceShell)) {
          return "rejected";
        }
        if (attachmentIds.length > 0) {
          const replacingAttachmentIds = sourceShell.snapshot.replacingAttachmentIds;
          const failedReplacementAttachments = sourceShell.snapshot.failedReplacementAttachments;
          if (
            !targetShell.addAttachments(attachmentIds, {
              ...(replacingAttachmentIds === undefined
                ? {}
                : { replacing: replacingAttachmentIds }),
              ...(failedReplacementAttachments === undefined
                ? {}
                : { failed: failedReplacementAttachments }),
            })
          ) {
            return "rejected";
          }
          if (replacingAttachmentIds !== undefined) {
            for (const id of replacingAttachmentIds) {
              this.replacementTargets.set(id, targetId);
            }
          }
          this.conversation().rebindDraftFiles(targetId, attachmentIds);
          for (const id of attachmentIds) sourceShell.removeAttachment(id);
        }
        if (annotations.length > 0) {
          targetShell.addResponseAnnotations(annotations);
          sourceShell.clearResponseAnnotations();
        }
        if (hasEditor) {
          targetShell.persistCurrentDraft();
        }
        sourceShell.clearTransferredDraft();
        clearConversationDraft(sourceId);
        return "succeeded";
      }
      const existingTarget = readConversationDraft(targetId);
      if (existingTarget.text !== "" || existingTarget.references.length > 0) {
        return "rejected";
      }
      // Browser storage only carries text and inline references; refuse partial handoff
      // when an unmounted target cannot receive live attachments or response annotations.
      if (attachmentIds.length > 0 || annotations.length > 0) {
        return "rejected";
      }
      const snapshot = sourceShell.draftSnapshot;
      if (snapshot.text === "" && snapshot.references.length === 0) {
        return "rejected";
      }
      if (!writeConversationDraft(targetId, snapshot)) {
        return "rejected";
      }
      sourceShell.clearTransferredDraft();
      clearConversationDraft(sourceId);
      return "succeeded";
    }

    const stored = readConversationDraft(sourceId);
    if (stored.text === "" && stored.references.length === 0) {
      clearConversationDraft(sourceId);
      return "succeeded";
    }
    const targetBinding = sessions.binding(targetId);
    if (targetBinding !== undefined) {
      const targetShell = this.shellFor(targetBinding);
      if (targetShell.isDisposed) return "rejected";
      const targetPhase = targetShell.snapshot.phase;
      if (targetPhase === "adjudicating" || targetPhase === "submitting") return "busy";
      if (!targetShell.isEmptyDraft()) return "rejected";
      if (!writeConversationDraft(targetId, stored)) {
        return "rejected";
      }
      targetShell.setDraft(stored);
      targetShell.persistCurrentDraft();
      clearConversationDraft(sourceId);
      return "succeeded";
    }
    const existingTarget = readConversationDraft(targetId);
    if (existingTarget.text !== "" || existingTarget.references.length > 0) {
      return "rejected";
    }
    if (!writeConversationDraft(targetId, stored)) {
      return "rejected";
    }
    clearConversationDraft(sourceId);
    return "succeeded";
  }

  private schedulePendingDraftHandoff(
    sourceId: SessionId,
    targetId: SessionId,
    onComplete: (() => void) | undefined,
  ): void {
    const sessions = this.sessions();
    const sourceBinding = sessions.binding(sourceId);
    const targetBinding = sessions.binding(targetId);
    const sourceHold =
      sourceBinding === undefined ? undefined : this.retainForDeferredHandoff(sourceId);
    const targetHold =
      targetBinding === undefined ? undefined : this.retainForDeferredHandoff(targetId);
    const entry: PendingDraftHandoff = {
      sourceId,
      targetId,
      sourceBinding,
      targetBinding,
      sourceHold,
      targetHold,
      subscribedShells: new Set(),
      unsubscribes: [],
      onComplete,
      applying: false,
      disposed: false,
    };
    this.pendingDraftHandoffs.set(sourceId, entry);
    this.subscribePendingHandoffShells(entry);
    if (entry.subscribedShells.size === 0) {
      this.clearPendingDraftHandoff(sourceId);
    }
  }

  private subscribePendingHandoffShells(entry: PendingDraftHandoff): void {
    const sessions = this.sessions();
    for (const id of [entry.sourceId, entry.targetId]) {
      const binding = sessions.binding(id);
      const shell = binding === undefined ? undefined : this.shells.get(binding);
      if (shell === undefined || shell.isDisposed || entry.subscribedShells.has(shell)) continue;
      entry.subscribedShells.add(shell);
      entry.unsubscribes.push(
        shell.state.subscribe(() => {
          this.flushPendingDraftHandoff(entry.sourceId);
        }),
      );
    }
  }

  private flushPendingDraftHandoff(sourceId: SessionId): void {
    const entry = this.pendingDraftHandoffs.get(sourceId);
    if (entry === undefined || entry.applying || entry.disposed) return;
    entry.applying = true;
    try {
      const outcome = this.attemptHandoffDraft(entry.sourceId, entry.targetId);
      if (outcome === "busy") {
        this.subscribePendingHandoffShells(entry);
        return;
      }
      const onComplete = outcome === "succeeded" ? entry.onComplete : undefined;
      this.detachPendingDraftHandoff(entry);
      try {
        onComplete?.();
      } finally {
        this.releasePendingHandoffRetainers(entry);
      }
    } finally {
      entry.applying = false;
    }
  }

  private detachPendingDraftHandoff(entry: PendingDraftHandoff): void {
    if (entry.disposed) return;
    entry.disposed = true;
    if (this.pendingDraftHandoffs.get(entry.sourceId) === entry) {
      this.pendingDraftHandoffs.delete(entry.sourceId);
    }
    for (const unsubscribe of entry.unsubscribes) unsubscribe();
    entry.unsubscribes.length = 0;
    entry.subscribedShells.clear();
  }

  private releasePendingHandoffRetainers(entry: PendingDraftHandoff): void {
    try {
      entry.targetHold?.release();
    } catch {
      // Session already released.
    }
    try {
      entry.sourceHold?.release();
    } catch {
      // Session already released.
    }
  }

  private clearPendingDraftHandoff(sourceId: SessionId): void {
    const entry = this.pendingDraftHandoffs.get(sourceId);
    if (entry === undefined) return;
    this.detachPendingDraftHandoff(entry);
    this.releasePendingHandoffRetainers(entry);
  }

  private clearPendingDraftHandoffForBinding(binding: SessionBinding): void {
    for (const entry of [...this.pendingDraftHandoffs.values()]) {
      if (entry.sourceBinding === binding || entry.targetBinding === binding) {
        this.detachPendingDraftHandoff(entry);
        this.releasePendingHandoffRetainers(entry);
      }
    }
  }

  private retainForDeferredHandoff(sessionId: SessionId): { release(): void } | undefined {
    try {
      const sessions = this.sessions();
      const target = sessions.subagentAddress?.(sessionId) ?? sessionId;
      const ref = sessions.retain(target, { source: "controllerOperation" });
      void ref.ready?.catch(() => undefined);
      return ref;
    } catch {
      return undefined;
    }
  }

  /**
   * Resolve the live session and shell currently owning an in-flight attachment
   * replacement, following any draft -> canonical handoff that occurred mid-upload.
   */
  resolveAttachmentReplacementTarget(
    initialSessionId: SessionId,
    initialShell: SessionInputShell,
    attachmentId: DraftAttachmentId,
  ): { readonly sessionId: SessionId; readonly shell: SessionInputShell | undefined } {
    const redirectedId = this.replacementTargets.get(attachmentId);
    if (redirectedId === undefined || redirectedId === initialSessionId) {
      return { sessionId: initialSessionId, shell: initialShell };
    }
    const binding = this.sessions().binding(redirectedId);
    return {
      sessionId: redirectedId,
      shell: binding === undefined ? undefined : this.shells.get(binding),
    };
  }

  /** Release tracking for a settled in-flight attachment replacement. */
  clearAttachmentReplacementTarget(attachmentId: DraftAttachmentId): void {
    this.replacementTargets.delete(attachmentId);
  }

  /**
   * Resolve the resident shell for an already-retained, addressable Session binding.
   * Draft import completes before return. The Session scope owns input listeners,
   * the inject-managed catalog subscription, and shell teardown.
   * @param binding - session assembly handle.
   * @returns the shell.
   */
  shellFor(binding: SessionBinding): SessionInputShell {
    const existing = this.shells.get(binding);
    if (existing !== undefined) return existing;
    const { session, ctx: actx } = binding;
    const shell = new SessionInputShell({
      actx,
      sessionId: binding.sessionId,
      submissionState: () => {
        const state = session.getSnapshot();
        const model = session.projections.faceOf("modelSelection").getSnapshot() as
          ModelSelectionProjection | undefined;
        const plan = session.projections.faceOf("plan").getSnapshot() as PlanProjection | undefined;
        const goal = session.projections.faceOf("goal").getSnapshot() as
          GoalProjection | null | undefined;
        const selection = model?.next ?? model?.lastUsed;
        return Object.freeze({
          ...(state.blank ? {} : { sessionId: state.sessionId }),
          ...(selection == null
            ? {}
            : {
                model: Object.freeze({
                  provider: selection.provider,
                  name: selection.model,
                  ...(selection.reasoningEffort === undefined
                    ? {}
                    : { effort: selection.reasoningEffort }),
                }),
              }),
          runMode: plan?.active ? "plan" : goal?.goal.phase === "active" ? "goal" : "default",
          running: state.running,
        });
      },
      messageSubmitted: (submission) => {
        this.cancelledRecovery.clearWatch(binding.sessionId);
        this.clearPendingCancelledRestore(binding.sessionId);
        reportMessageSubmission(this.rootCtx, submission);
      },
      inputTriggers: () => this.controller(actx),
      popup: () => this.popup(actx),
      events: binding.eventSource,
      inbox: session.projections.faceOf("inbox") as ObservableSnapshot<InboxState | undefined>,
      defaultSink: (text, attachmentIds, mode, signal, onRequestId) =>
        this.sink(session, text, attachmentIds, mode, signal, onRequestId),
      steerQueue: () => {
        void this.steerQueue(session, shell);
      },
      commandAttachments: {
        serialize: async (ids) => {
          const result = await this.conversation().serializeDraftAttachments(ids);
          return result.attachments;
        },
        // Asymmetric with serialize on purpose: release settles AFTER the
        // submit RPC, where session teardown may already have unloaded the
        // conversation service (the same tolerance as the scope disposer
        // above); leaked preview URLs then die with the document.
        release: (ids) => {
          const conversation = this.rootCtx.get("conversation") as
            ConversationAttachmentFace | undefined;
          for (const attachmentId of ids) conversation?.releaseDraftAttachment(attachmentId);
        },
        unsupportedNotice: (token) =>
          this.t("command.attachmentsUnsupported", {
            command: token.trim().replace(/^\//u, ""),
          }),
      },
      fallbackPersistDraft: (draft) => writeConversationDraft(binding.sessionId, draft),
      retainSession: () => {
        const sessions = this.sessions();
        const target = sessions.subagentAddress?.(binding.sessionId) ?? binding.sessionId;
        return sessions.retain(target, { source: "controllerOperation" });
      },
      onSubmissionRegistered: (requestId, snapshot) => {
        const conversation = this.rootCtx.get("conversation") as
          ConversationAttachmentFace | undefined;
        const localFiles: File[] = [];
        if (snapshot.attachmentIds.length > 0 && conversation !== undefined) {
          for (const attachment of conversation.resolveDraftAttachments(snapshot.attachmentIds)) {
            if ("file" in attachment) localFiles.push(attachment.file);
          }
        }
        this.cancelledRecovery.remember(binding.sessionId, requestId, {
          draft: snapshot.draft,
          occurrences: snapshot.occurrences,
          responseAnnotations: snapshot.responseAnnotations,
          browserAnnotations: snapshot.browserAnnotations,
          ...(snapshot.externalBlocks && snapshot.externalBlocks.length > 0
            ? { externalBlocks: snapshot.externalBlocks }
            : {}),
          localFiles,
        });
      },
      onSubmissionFailed: (requestId) => {
        this.cancelledRecovery.markFailed(requestId);
      },
      ...(this.pasteMarkdownMode === undefined
        ? {}
        : { pasteMarkdownMode: this.pasteMarkdownMode }),
    });
    this.shells.set(binding, shell);
    // The one teardown axis: listeners, shell, and map entries all ride the
    // scope fiber (nothing here outlives the scope).
    actx.effect(() => {
      const offs = [
        actx.on("slash/input-begin-command", (req) =>
          shell.beginCommand(req.claim, req.span) ? true : undefined,
        ),
        actx.on("slash/input-insert-reference", (req) =>
          shell.insertReference(req.reference, req.span) ? true : undefined,
        ),
        actx.on("slash/input-consume-token", (req) =>
          shell.consumeToken(req.guard) ? true : undefined,
        ),
        actx.on("slash/input-insert-text", (req) =>
          shell.insertText(req.text, req.span, req.continue === true) ? true : undefined,
        ),
        binding.eventSource.subscribe(() => {
          const snap = binding.eventSource.getSnapshot();
          if (snap.change.kind !== "append") return;
          const settledCleanly = snap.change.entries.some(
            (entry) =>
              entry.type === "event" &&
              entry.event.type === "turn/end" &&
              entry.event.data.reason.kind !== "aborted",
          );
          if (settledCleanly) {
            this.cancelledRecovery.observeCompletedEntries(binding.sessionId, snap.entries);
          }
        }),
      ];
      return () => {
        for (const off of offs) off();
        this.cancelledRecovery.clearWatch(binding.sessionId);
        this.clearPendingCancelledRestore(binding.sessionId, binding);
        this.clearPendingDraftHandoffForBinding(binding);
        const drafts = shell.dispose();
        this.shells.delete(binding);
        const conversation = this.rootCtx.get("conversation") as
          ConversationAttachmentFace | undefined;
        for (const attachmentId of drafts) conversation?.releaseDraftAttachment(attachmentId);
      };
    }, "conversation.input: session shell");
    actx.inject(["inputTriggers"], (scope) => {
      scope.effect(() => {
        shell.refreshLexiconSubscription();
        return () => {
          shell.refreshLexiconSubscription();
        };
      }, "conversation.input: reference catalogs");
    });
    shell.setDraft(readConversationDraft(binding.sessionId));
    return shell;
  }

  /**
   * Resident shell by session id (service-face path; the provide channel has
   * normally created it already — this covers direct id-addressed access).
   * @param id - session id.
   * @returns the shell.
   */
  shell(id: SessionId): SessionInputShell {
    const binding = this.sessions().binding(id);
    if (binding === undefined)
      throw new Error(`conversation.input: session "${id}" resolved no binding`);
    return this.shellFor(binding);
  }

  /**
   * The InputBar-exclusive keyboard command face: the shell
   * satisfies it structurally; package-internal — handed through the
   * composer-bar entry's inject, never across a plugin boundary.
   * @param id - session id.
   * @returns the shell as the keyboard face.
   */
  keyboard(id: SessionId): ComposerKeyboard {
    return this.shell(id);
  }

  /**
   * Query file intake without creating a Session input.
   * @param id - target Session.
   * @returns whether its mounted composer currently accepts files.
   */
  canPickFiles(id: SessionId): boolean {
    const binding = this.sessions().binding(id);
    return binding !== undefined && this.shells.get(binding)?.canPickFiles() === true;
  }

  /**
   * Open the target composer's file dialog under its live intake policy.
   * @param id - target Session.
   */
  pickFiles(id: SessionId): void {
    const binding = this.sessions().binding(id);
    if (binding !== undefined) this.shells.get(binding)?.pickFiles();
  }

  /**
   * Resolve the optional slash controller for composer chrome that launches
   * the shared candidate menu without typing a trigger.
   * @param id - session id.
   * @returns the resident controller, or undefined when no trigger provider is installed.
   */
  inputTriggers(id: SessionId): InputTriggerController | undefined {
    const binding = this.sessions().binding(id);
    return binding === undefined ? undefined : this.controller(binding.ctx);
  }

  /**
   * Arm cancelled-prompt recovery before calling `session.cancel()`. If the
   * interrupted turn never committed to native history and vanishes on history
   * resync, the prompt returns to that Session's composer.
   */
  watchCancel(sessionId: SessionId): CancelWatchHandle {
    const binding = this.sessions().binding(sessionId);
    if (binding === undefined) return { confirmAccepted() {}, abort() {} };
    return this.cancelledRecovery.beginCancel(binding, (restored) => {
      this.applyCancelledRestore(binding, restored);
    });
  }

  /** Release pending cancel watches, deferred restores, and retained local File handles. */
  dispose(): void {
    for (const [sessionId] of [...this.pendingCancelledRestores.entries()]) {
      this.clearPendingCancelledRestore(sessionId);
    }
    for (const [sessionId] of [...this.pendingDraftHandoffs.entries()]) {
      this.clearPendingDraftHandoff(sessionId);
    }
    this.replacementTargets.clear();
    this.cancelledRecovery.dispose();
  }

  /** Restore a rewound user message into the session composer and focus the editor. */
  restoreRewoundPrompt(
    sessionId: SessionId,
    input: { readonly text: string; readonly rpcId?: string },
  ): void {
    this.cancelledRecovery.clearWatch(sessionId);
    this.clearPendingCancelledRestore(sessionId);
    const binding = this.sessions().binding(sessionId);
    if (binding === undefined) return;
    const remembered =
      input.rpcId === undefined ? undefined : this.cancelledRecovery.takeRemembered(input.rpcId);
    const restored: RestoredCancelledPrompt =
      remembered !== undefined
        ? { kind: "lossless", submission: remembered }
        : {
            kind: "fallback",
            text: input.text,
            ...(input.rpcId === undefined ? {} : { rpcId: input.rpcId }),
          };
    this.applyCancelledRestore(binding, [restored], { focusEnd: true });
  }

  private applyCancelledRestore(
    binding: SessionBinding,
    restored: readonly RestoredCancelledPrompt[],
    options?: { readonly focusEnd?: boolean },
  ): void {
    if (restored.length === 0) return;
    const sessionId = binding.sessionId;
    if (this.sessions().binding(sessionId) !== binding) return;
    const shell = this.shellFor(binding);
    if (shell.isDisposed) return;

    const existing = this.pendingCancelledRestores.get(sessionId);
    let entry: PendingCancelledRestore;
    if (existing !== undefined && existing.binding === binding) {
      existing.items.push(...restored);
      if (options?.focusEnd) existing.focusEnd = true;
      entry = existing;
    } else {
      this.clearPendingCancelledRestore(sessionId);
      entry = {
        binding,
        items: [...restored],
        focusEnd: options?.focusEnd === true,
        applying: false,
        unsubscribe: () => {},
      };
      this.pendingCancelledRestores.set(sessionId, entry);
      entry.unsubscribe = shell.state.subscribe(() => {
        this.flushPendingCancelledRestore(sessionId);
      });
    }
    this.flushPendingCancelledRestore(sessionId);
  }

  private flushPendingCancelledRestore(sessionId: SessionId): void {
    const entry = this.pendingCancelledRestores.get(sessionId);
    if (entry === undefined || entry.applying) return;
    if (this.sessions().binding(sessionId) !== entry.binding) {
      this.clearPendingCancelledRestore(sessionId, entry.binding);
      return;
    }
    const shell = this.shells.get(entry.binding);
    if (shell === undefined || shell.isDisposed) {
      this.clearPendingCancelledRestore(sessionId, entry.binding);
      return;
    }
    if (shell.snapshot.phase !== "plain") return;

    entry.applying = true;
    try {
      const conversation = this.rootCtx.get("conversation") as
        ConversationAttachmentFace | undefined;
      while (entry.items.length > 0) {
        if (
          this.pendingCancelledRestores.get(sessionId) !== entry ||
          this.sessions().binding(sessionId) !== entry.binding ||
          shell.isDisposed
        ) {
          this.clearPendingCancelledRestore(sessionId, entry.binding);
          return;
        }
        if (shell.snapshot.phase !== "plain") return;
        const item = entry.items[0]!;
        if (item.kind === "lossless") {
          const staged =
            item.submission.localFiles.length > 0 && conversation !== undefined
              ? conversation.createDrafts(sessionId, item.submission.localFiles)
              : [];
          const externalText = (item.submission.externalBlocks ?? [])
            .map((block) => block.trim())
            .filter((block) => block.length > 0)
            .join("\n\n");
          const restoredText =
            externalText.length > 0
              ? item.submission.draft.trim().length > 0
                ? `${item.submission.draft}\n\n${externalText}`
                : externalText
              : item.submission.draft;
          const applied = shell.restoreCancelledDraft({
            text: restoredText,
            occurrences: item.submission.occurrences,
            responseAnnotations: item.submission.responseAnnotations,
            ...(item.submission.browserAnnotations === undefined
              ? {}
              : { browserAnnotations: item.submission.browserAnnotations }),
            attachmentIds: staged.map((attachment) => attachment.id),
          });
          if (!applied) {
            if (staged.length > 0) conversation?.releaseDraftAttachments(staged);
            return;
          }
          entry.items.shift();
          continue;
        }
        restoreQueuedTextAndAnnotations(shell, item.text, item.rpcId);
        shell.actions.persistDraft();
        entry.items.shift();
      }
      if (entry.items.length === 0) {
        const shouldFocus = entry.focusEnd;
        this.clearPendingCancelledRestore(sessionId, entry.binding);
        if (shouldFocus && !shell.isDisposed) {
          shell.focus("end");
        }
      }
    } finally {
      entry.applying = false;
    }
  }

  private clearPendingCancelledRestore(sessionId: SessionId, onlyBinding?: SessionBinding): void {
    const entry = this.pendingCancelledRestores.get(sessionId);
    if (entry === undefined) return;
    if (onlyBinding !== undefined && entry.binding !== onlyBinding) return;
    this.pendingCancelledRestores.delete(sessionId);
    entry.unsubscribe();
  }

  /**
   * Default sink: optimistic clear + prompt. The session is always a real
   * host entity (materialized when its workspace was picked), so there is
   * exactly one path; a failed first prompt is an ordinary prompt failure
   * (banner via promptError, draft restored only while untouched).
   */
  private sink(
    session: SessionFace,
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal: AbortSignal,
    onRequestId?: (requestId: string) => void,
  ): Promise<SubmitOutcome> {
    if (text === "" && attachmentIds.length === 0) return Promise.resolve({ kind: "success" });
    this.cancelledRecovery.clearWatch(session.sessionId);
    this.clearPendingCancelledRestore(session.sessionId);
    return this.conversation().sendSession(session, text, attachmentIds, mode, signal, onRequestId);
  }

  /**
   * Submit every still-pending queued message through QueueDock Steer, in FIFO
   * request order — the same operation as the queue dock's per-row button.
   * An Agent stopping before a command (`session/steer-unavailable`) or a row already
   * claimed by the agent (`session/queue-item-not-found`) converges silently, while a
   * genuine failure surfaces as one composer notice. Repeated triggers
   * (e.g. two rapid empty-draft chords) rely on that `session/queue-item-not-found`
   * convergence: the snapshot may still list a row the host already steered,
   * and the duplicate Steer is a silent no-op.
   * @param session - the addressed host session.
   * @param shell - the resident shell (notice outlet).
   */
  private async steerQueue(session: SessionFace, shell: SessionInputShell): Promise<void> {
    const inbox = session.projections.faceOf("inbox").getSnapshot() as InboxState | undefined;
    const queued = inbox?.["next-turn"] ?? [];
    if (queued.length === 0) return;
    for (const item of queued) {
      const result = await session.updateQueue(item.id, { kind: "steer" });
      if (result.ok) continue;
      if (
        result.error.code === "session/steer-unavailable" ||
        result.error.code === "session/queue-item-not-found"
      )
        return;
      shell.notify("error", this.t("queue.steerFailed"));
      return;
    }
  }

  private controller(actx: Context): InputTriggerController | undefined {
    if (this.sessions().sessionOf(actx) === undefined) return undefined;
    const inputTriggers = this.rootCtx.get("inputTriggers") as InputTriggerServiceFace | undefined;
    return inputTriggers?.sessionOf(actx);
  }

  private popup(actx: Context): PopupDismissFace | undefined {
    if (this.sessions().sessionOf(actx) === undefined) return undefined;
    const command = this.rootCtx.get("commandUi") as CommandFace | undefined;
    return command?.popupFor(actx);
  }

  private sessions(): ISessions {
    const sessions = this.rootCtx.get("sessions");
    if (sessions === undefined) throw new Error("conversation.input: sessions service unavailable");
    return sessions;
  }

  private conversation(): ConversationAttachmentFace {
    const conversation = this.rootCtx.get("conversation") as ConversationAttachmentFace | undefined;
    if (conversation === undefined)
      throw new Error("conversation.input: conversation service unavailable");
    return conversation;
  }
}
