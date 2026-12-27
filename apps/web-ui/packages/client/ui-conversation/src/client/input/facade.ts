/**
 * SessionInput shell: owns the per-session draft editor (text + chip
 * truth) and the pure SubmitMachine (phase/claim/attempt), and choreographs
 * everything between them — projections and InputState publication, the
 * scoped-event application verbs, the submit transaction plumbing
 * (adjudicate via the session's InputTriggerController; claim.submit; default
 * sink), the notice channel, and the draft persistence mirror.
 * Package-private; the hub alone constructs it and wires the scoped event
 * listeners onto it.
 */
import type { Context } from "@deepseek-ai/cordis";
import type { InboxState } from "@deepseek-ai/dsh-agent/types";
import type {
  SessionEventLikeEntry,
  SessionEventSource,
  SessionEventWindow,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionSeq } from "@deepseek-ai/dsh-session/types";
import {
  createSnapshotStore,
  type ObservableSnapshot,
  type SnapshotStore,
} from "@deepseek-ai/dsh-client-store";
import type {
  AddBrowserAnnotationResult,
  CommandClaim,
  ComposerPrimaryAction,
  ConsumeTokenRequest,
  DraftAttachmentId,
  DraftInitializationOptions,
  DraftInitializationResult,
  DraftResponseAnnotation,
  DraftResponseAnnotationInput,
  InputActions,
  InputEffect,
  InputNotice,
  InputState,
  InputTriggerController,
  PickOutcome,
  SessionInput,
  SubmitAttempt,
  SubmitAttachment,
  SubmitOutcome,
} from "../contract/input.ts";
import type {
  ArbitrateKey,
  ArbitrateOutcome,
  ComposerKeyboard,
  DraftEditorHandle,
  DraftInput,
  DraftSnapshot,
  Occurrence,
  ReferenceInsert,
  TokenSpan,
} from "../contract/draft-editor.ts";
import type {
  InputSubmitMode,
  MessageSubmission,
  MessageSubmissionState,
} from "../contract/composer-submission.ts";
import type { PasteMarkdownMode } from "../../submission-settings.ts";
import { SubmitMachine } from "./machine.ts";
import { resolveDraftInput, snapshotDraft } from "../draft.ts";
import { DraftEditorRuntime } from "./editor/runtime.ts";
import type { EditorProjection } from "./editor/projection.ts";
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import type { ResponseAnnotation } from "@codexhost/shared-contracts/annotations";
import {
  applyAttachmentReplacementState,
  loadedPrompts,
  pruneAttachmentReplacementState,
  type AttachmentReplacementTransfer,
  type LoadedPrompt,
} from "./facade-helpers.ts";
import {
  addBrowserAnnotationItem,
  addBrowserAnnotationItems,
  composeSubmissionPromptText,
  copyResponseAnnotationInput,
  forgetFailedRecordItem,
  mergeFailedDraftRecords,
  removeBrowserAnnotationItem,
  syncFailedRecordItem,
  updateBrowserAnnotationNoteItem,
} from "./browser-annotations.ts";

/** Popup face the shell needs (dismissal only; typed structurally to avoid a value import). */
export interface PopupDismissFace {
  dismiss(): void;
}

/** Lossless composer draft captured when a default submission mints its prompt requestId. */
export interface SubmittedDraftSnapshot {
  readonly draft: string;
  readonly occurrences: readonly Occurrence[];
  readonly responseAnnotations: readonly DraftResponseAnnotationInput[];
  readonly browserAnnotations: readonly BrowserElementAnnotation[];
  readonly attachmentIds: readonly DraftAttachmentId[];
}

/**
 * Construction dependencies of one input model. Trigger and popup callbacks
 * resolve the currently available Session-scoped services on demand. InputHub
 * owns the lexicon subscription through the Session scope's inject lifecycle.
 */
export interface SessionInputDeps {
  /** Session-scope ctx handed to claim.submit transactions. */
  actx: Context;
  /** Snapshot the Session facts before asynchronous command arbitration. */
  submissionState?: () => MessageSubmissionState;
  /** Notify one ordinary message attempt before reference serialization. */
  messageSubmitted?: (submission: MessageSubmission) => void;
  /** Enter adjudication face resolver; absent/undefined answer = every '/' line falls to the default sink. */
  inputTriggers?: (() => InputTriggerController | undefined) | undefined;
  /** PopupSelect shell face resolver (dismissal on submit lock / escape). */
  popup?: (() => PopupDismissFace | undefined) | undefined;
  /** Loaded Session event window read when recalling sent prompts from the composer. */
  events?: SessionEventSource | undefined;
  /** Agent Inbox projection; its next-turn list is overlaid onto InputState.queue. */
  inbox?: ObservableSnapshot<InboxState | undefined> | undefined;
  /**
   * Steer every still-pending queued message into the running turn, in FIFO
   * order (the empty-draft accelerated-Enter gesture); absent = unsupported.
   */
  steerQueue?: (() => void) | undefined;
  /** The plain-message sink (send choreography / materialize fork — the hub owns it). */
  defaultSink(
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal: AbortSignal,
    onRequestId?: (requestId: string) => void,
  ): Promise<SubmitOutcome>;
  /** Command-plane attachment plumbing (the hub owns the conversation face and the copy). */
  commandAttachments: {
    /** Resolve ordered draft ids to wire payloads without sending them; rejects when an id no longer resolves. */
    serialize(ids: readonly DraftAttachmentId[]): Promise<readonly SubmitAttachment[]>;
    /** Free consumed draft attachments after a successful command submit. */
    release(ids: readonly DraftAttachmentId[]): void;
    /** Localized composer notice for a claimed command that does not accept attachments. */
    unsupportedNotice(token: string): string;
  };
  /** Fallback draft writer used when no view-scoped Conversation store is bound. */
  fallbackPersistDraft?: ((draft: DraftSnapshot) => boolean | void) | undefined;
  /** Retain the owning Session binding while an asynchronous submit flight is unsettled. */
  retainSession?: (() => { release(): void } | undefined) | undefined;
  /** Record a default submission once its prompt requestId is minted. */
  onSubmissionRegistered?:
    ((requestId: string, snapshot: SubmittedDraftSnapshot) => void) | undefined;
  /** Mark a minted requestId as already restored by failed-send handling. */
  onSubmissionFailed?: ((requestId: string) => void) | undefined;
  /** Live Markdown-paste mode preference read by the composer editor on paste. */
  pasteMarkdownMode?: (() => PasteMarkdownMode) | undefined;
}

/** Guard tier from the machine phase. */
function guardOf(phase: InputState["phase"]): "plain" | "claimed" | "frozen" {
  switch (phase) {
    case "plain":
      return "plain";
    case "claimed":
      return "claimed";
    default:
      return "frozen"; // adjudicating / submitting
  }
}

/** Whether two projections differ in content (selection and caret excluded). */
function projectionContentChanged(prev: EditorProjection, next: EditorProjection): boolean {
  if (prev.clipboardText !== next.clipboardText || prev.detectText !== next.detectText) return true;
  if (prev.occurrences.length !== next.occurrences.length) return true;
  return next.occurrences.some((occ, i) => {
    const old = prev.occurrences[i];
    return (
      old === undefined || old.occurrenceId !== occ.occurrenceId || old.invalid !== occ.invalid
    );
  });
}

const EMPTY_QUEUE: InboxState["next-turn"] = [];
const MAX_SUBMITTED_ANNOTATION_ANCHORS = 32;

/** Coalesce synchronous localStorage draft writes during continuous typing. */
export const DRAFT_PERSIST_DEBOUNCE_MS = 180;

/** Unavailable catalogs contain no named text references. */
const EMPTY_LEXICON: ReadonlyMap<"/" | "@" | "#", readonly string[]> = new Map();

/** Editor and attachment snapshot owned by one detached default send. */
interface DetachedDraft {
  readonly draft: string;
  readonly occurrences: readonly Occurrence[];
  readonly attachmentIds: readonly DraftAttachmentId[];
  readonly responseAnnotations: readonly DraftResponseAnnotation[];
  readonly browserAnnotations: readonly BrowserElementAnnotation[];
  readonly requestIds: string[];
}

/**
 * The per-session input facade: scoped-event application verbs +
 * setDraft/submit + the published InputState store, over a shell-owned
 * draft editor.
 */
export class SessionInputShell implements SessionInput {
  /** Published editor projection + submit-plane state + queue overlay (the InputZone currency source). */
  readonly state: SnapshotStore<InputState>;
  /** Latest surfaced notice (null after clear); the bar renders errors as banners and information inline. */
  readonly notices: SnapshotStore<InputNotice | null> = createSnapshotStore<InputNotice | null>(
    null,
  );
  /** The shell-owned editor (text + chip truth); the composer binds its contenteditable to it. */
  get editor(): DraftEditorHandle {
    return this.draftEditor;
  }
  /** Whether this shell has been disposed; used by async restoration guards after release. */
  get isDisposed(): boolean {
    return this.disposed;
  }
  /**
   * Draft generation: advances when the draft is sent, replaced, or released,
   * so an async insertion started against an earlier draft can tell it is stale.
   */
  get draftGeneration(): number {
    return this.generation;
  }
  private generation = 0;
  /** Draft attachment IDs currently locked by an in-flight out-of-draft image replacement. */
  private readonly replacingAttachments = new Set<DraftAttachmentId>();
  private readonly failedReplacementAttachments = new Map<DraftAttachmentId, string>();

  /** The public provide-channel action face (one stable identity per session). */
  readonly actions: InputActions = {
    captureInsertion: (placement) => {
      this.editor.flush();
      const end = this.projection.detectText.length;
      return {
        ...(placement === "end" ? { start: end, end } : this.caretSpan()),
        draftRev: this.rev,
      };
    },
    bindPrimaryAction: (action) => {
      this.primaryAction = action;
      this.publish();
      return () => {
        if (this.primaryAction !== action) return;
        this.primaryAction = undefined;
        this.publish();
      };
    },
    insertText: (text, span) => {
      this.editor.flush();
      if (
        this.snapshot.phase === "adjudicating" ||
        this.snapshot.phase === "submitting" ||
        this.disposed
      )
        return false;
      if (span.draftRev !== this.rev) return false;
      return this.draftEditor.insertAsyncText(span, text);
    },
    focus: (placement) => {
      if (this.canInsertReferences()) this.focus(placement);
    },
    setDraft: (text) => {
      this.setDraft(text);
    },
    persistDraft: () => {
      this.persistCurrentDraft();
    },
    addAttachments: (ids) => this.addAttachments(ids),
    removeAttachment: (id) => {
      this.removeAttachment(id);
    },
    pruneAttachments: (ids) => {
      this.pruneAttachments(ids);
    },
    addResponseAnnotation: (annotation, options) => {
      const id = this.addResponseAnnotation(annotation);
      if (id !== undefined && options?.focus === "end" && this.canInsertReferences()) {
        this.focus("end");
      }
      return id;
    },
    updateResponseAnnotation: (id, annotation) => {
      this.updateResponseAnnotation(id, annotation);
    },
    removeResponseAnnotation: (id) => {
      this.removeResponseAnnotation(id);
    },
    clearResponseAnnotations: () => {
      this.clearResponseAnnotations();
    },
    hoverResponseAnnotation: (id) => {
      this.hoverResponseAnnotation(id);
    },
    addBrowserAnnotation: (annotation) => this.addBrowserAnnotation(annotation),
    updateBrowserAnnotationNote: (id, note) => {
      this.updateBrowserAnnotationNote(id, note);
    },
    removeBrowserAnnotation: (id) => {
      this.removeBrowserAnnotation(id);
    },
    clearBrowserAnnotations: () => {
      this.clearBrowserAnnotations();
    },
    submit: () => {
      this.submit("queue");
    },
  };

  private primaryAction: ComposerPrimaryAction | undefined;
  private readonly core = new SubmitMachine();
  private readonly draftEditor: DraftEditorRuntime;
  private get projection(): EditorProjection {
    return this.draftEditor.projection;
  }
  private rev = 0;
  private pendingEditorUpdate = false;
  private pendingContent = false;
  private noticeSeq = 0;
  private lastPublishedDraft: DraftSnapshot | undefined;
  private draftSnapshotCache: { revision: number; value: DraftSnapshot } | undefined;
  private attachmentIds: readonly DraftAttachmentId[] = [];
  /** Selected passages attached to the next message, in attachment order. */
  private responseAnnotations: readonly DraftResponseAnnotation[] = [];
  private browserAnnotations: readonly BrowserElementAnnotation[] = [];
  private hoveredResponseAnnotationId: DraftAttachmentId | undefined;
  private annotationSeq = 0;
  /** Session-local DOM anchors remembered by requestId so queued edits restore highlights. */
  private readonly submittedAnnotationAnchors = new Map<
    string,
    readonly DraftResponseAnnotationInput[]
  >();
  /** Failure restoration must not mutate the draft captured by an async adjudication. */
  private adjudication: Promise<PickOutcome> | undefined;
  private disposed = false;
  private static readonly memoryDrafts = new Set<SessionInputShell>();
  /** Conversation store writer for the current semantic document. */
  private persistDraft: ((draft: DraftSnapshot) => boolean | void) | undefined;
  private persistDraftTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingPersistDraft: DraftSnapshot | undefined;
  private deferredFlushSeq = 0;
  private deferredFlushScheduled = false;
  private removeUnloadFlush: (() => void) | undefined;
  /** The mounted composer's file-picker opener (scoped pick-files event target). */
  private filePicker: Parameters<ComposerKeyboard["bindFilePicker"]>[0] | undefined;
  /** Default sends retained until admission settles or scope disposal releases their attachments. */
  private readonly detachedDrafts = new Map<number, DetachedDraft>();
  /** Failed default sends waiting to be restored together in submission order. */
  private readonly failedDetached = new Map<number, DetachedDraft>();
  /** Revision of the last automatic failure restoration. */
  private failedRestoreRev: number | undefined;
  /** Prompt-recall cursor bound to the revision of the recalled draft. */
  private recallPosition: { readonly seq: SessionSeq; readonly rev: number } | undefined;
  /** Cached recallable prompts keyed to the last inspected event window snapshot. */
  private cachedRecallPrompts:
    | {
        readonly snapshot: SessionEventWindow;
        readonly revision: number;
        readonly entries: readonly SessionEventLikeEntry[];
        readonly prompts: readonly LoadedPrompt[];
      }
    | undefined;
  /** New user input stays ahead of failed sends even when failures arrive out of order. */
  private failedRestorePrefix:
    | Pick<DetachedDraft, "draft" | "occurrences" | "responseAnnotations" | "browserAnnotations">
    | undefined;
  private restoringFailures = false;
  private attachmentFlightSeq = 0;
  /** Attachment-only sends retained until admission settles or scope disposal releases their attachments. */
  private readonly attachmentFlights = new Map<
    number,
    {
      readonly controller: AbortController;
      readonly attachmentIds: readonly DraftAttachmentId[];
    }
  >();
  /** Active submit-flight retain disposers released on settlement or shell disposal. */
  private readonly flightRetainers = new Set<() => void>();

  private readonly unsubscribeInbox: (() => void) | undefined;

  constructor(private readonly deps: SessionInputDeps) {
    this.draftEditor = new DraftEditorRuntime({
      onUpdate: (prev, native) => this.onEditorUpdate(prev, native),
      onFlush: () => this.flushEditorUpdate(),
      onCompositionEnd: () => {
        this.pendingEditorUpdate = true;
        this.flushEditorUpdate();
      },
      openReference: (source, reference) =>
        this.deps.inputTriggers?.()?.openReference(source, reference) ?? false,
      activeClaimToken: () => this.activeClaimToken(),
      lexicon: () => this.lexicon.getSnapshot(),
      resolveLexicon: () => this.deps.inputTriggers?.()?.lexicon,
      ...(deps.pasteMarkdownMode === undefined
        ? {}
        : { pasteMarkdownMode: deps.pasteMarkdownMode }),
    });
    this.state = createSnapshotStore<InputState>(this.compose());
    this.unsubscribeInbox = deps.inbox?.subscribe(() => {
      this.publish();
    });
  }

  // ---- editor plumbing ----

  /** Revisions guard async edits immediately, even inside a native correction burst. */
  private onEditorUpdate(prev: EditorProjection, native: boolean): void {
    // Selection-only commits advance neither the revision nor the published
    // state: menus still track the caret below, while draftRev moves only
    // with content so a snapshot-built span (apply.ts) stays CAS-valid across
    // caret motion and subscribers do not re-render per caret move.
    if (projectionContentChanged(prev, this.projection)) {
      this.rev += 1;
      if (!this.restoringFailures && this.failedRestoreRev !== undefined) {
        this.failedDetached.clear();
        this.failedRestorePrefix = undefined;
        this.failedRestoreRev = undefined;
      }
      this.pendingContent = true;
    }
    if (native && this.pendingEditorUpdate) return;
    this.pendingEditorUpdate = true;
    if (native) queueMicrotask(() => this.flushEditorUpdate());
    else this.flushEditorUpdate();
  }

  private flushEditorUpdate(): void {
    if (!this.pendingEditorUpdate || this.disposed) return;
    this.pendingEditorUpdate = false;
    if (this.pendingContent) {
      this.pendingContent = false;
      this.dispatchRun({ type: "draft-changed", draft: this.projection.clipboardText });
    }
    if (!this.draftEditor.isComposing()) this.trackCurrentTriggers();
  }

  private trackCurrentTriggers(): void {
    const caret = this.projection.caret;
    if (caret !== null) {
      this.deps
        .inputTriggers?.()
        ?.track(
          this.projection.detectText,
          caret,
          { tier: guardOf(this.core.state.phase) },
          this.rev,
        );
    }
  }

  // ---- SessionInput face ----

  /**
   * Replace the whole draft (persisted-draft seed and programmatic writes).
   * Placeholder-sanitized; newlines split paragraphs; the caret lands at the
   * end. A seed is not an undoable step of its own.
   * @param text - plain text or the complete semantic document.
   */
  setDraft(text: DraftInput): void {
    this.editor.flush();
    this.generation += 1;
    const draft = resolveDraftInput(text);
    if (draft.references.length === 0) this.draftEditor.setDraft(draft.text);
    else this.draftEditor.restoreDraft(draft.text, draft.references);
  }

  /** Whether the editor itself holds no text, chips, or rich Markdown blocks. */
  isEmptyEditor(): boolean {
    this.editor.flush();
    return this.draftEditor.isEmpty();
  }

  /** Whether the composer holds no editor content, draft attachments, or annotations. */
  isEmptyDraft(): boolean {
    return (
      this.isEmptyEditor() &&
      this.attachmentIds.length === 0 &&
      this.responseAnnotations.length === 0
    );
  }

  /** Copy another shell's ProseMirror document and selection losslessly into this shell. */
  adoptEditorFrom(source: SessionInputShell): boolean {
    this.editor.flush();
    this.generation += 1;
    return this.draftEditor.adoptFrom(source.draftEditor);
  }

  /** Clear this shell after its draft was handed off without writing an orphaned storage key. */
  clearTransferredDraft(): void {
    this.generation += 1;
    this.draftEditor.setDraft("");
    this.draftEditor.clearHistory();
    this.clearPersistTimer();
    this.deferredFlushSeq += 1;
    this.deferredFlushScheduled = false;
    this.pendingPersistDraft = undefined;
    this.lastPublishedDraft = this.draftSnapshot;
  }

  /** Reconnect optional catalog notifications without waiting for another edit. */
  refreshLexiconSubscription(): void {
    if (!this.disposed) this.draftEditor.refreshLexiconSubscription();
  }

  /** Current semantic document, stable until its content revision changes. */
  get draftSnapshot(): DraftSnapshot {
    if (this.draftSnapshotCache?.revision === this.rev) return this.draftSnapshotCache.value;
    const value = snapshotDraft(this.projection.clipboardText, this.projection.occurrences);
    this.draftSnapshotCache = { revision: this.rev, value };
    return value;
  }

  private get draftWriter(): ((draft: DraftSnapshot) => boolean | void) | undefined {
    if (this.disposed) return undefined;
    return this.persistDraft ?? this.deps.fallbackPersistDraft;
  }

  /** Persist the latest document immediately without waiting for the debounce timer. */
  persistCurrentDraft(): boolean {
    if (this.disposed) return false;
    this.editor.flush();
    const draft = this.draftSnapshot;
    this.lastPublishedDraft = draft;
    this.clearPersistTimer();
    this.deferredFlushSeq += 1;
    this.deferredFlushScheduled = false;
    this.pendingPersistDraft = undefined;
    const writer = this.draftWriter;
    return writer !== undefined && writer(draft) !== false;
  }

  /** Flush any pending debounced draft write synchronously. */
  flushDraftPersistence(): void {
    this.editor.flush();
    this.clearPersistTimer();
    this.deferredFlushSeq += 1;
    this.deferredFlushScheduled = false;
    const pending = this.pendingPersistDraft;
    if (pending === undefined) return;
    this.pendingPersistDraft = undefined;
    this.draftWriter?.(pending);
  }

  /**
   * Coalesce rapid Enter/commit draft persistence flushes into one deferred microtask
   * write while keeping pagehide/beforeunload synchronous safety armed.
   */
  private scheduleDeferredDraftFlush(): void {
    if (this.pendingPersistDraft === undefined || this.draftWriter === undefined) return;
    if (this.persistDraftTimer !== undefined) {
      clearTimeout(this.persistDraftTimer);
      this.persistDraftTimer = undefined;
    }
    this.armUnloadFlush();
    if (this.deferredFlushScheduled) return;
    this.deferredFlushScheduled = true;
    const seq = this.deferredFlushSeq;
    queueMicrotask(() => {
      if (seq !== this.deferredFlushSeq) return;
      this.deferredFlushScheduled = false;
      this.flushDraftPersistence();
    });
  }

  private scheduleDraftPersistence(draft: DraftSnapshot): void {
    if (this.draftWriter === undefined) return;
    this.pendingPersistDraft = draft;
    if (this.persistDraftTimer !== undefined) clearTimeout(this.persistDraftTimer);
    this.armUnloadFlush();
    this.persistDraftTimer = setTimeout(() => {
      this.persistDraftTimer = undefined;
      this.flushDraftPersistence();
    }, DRAFT_PERSIST_DEBOUNCE_MS);
  }

  private clearPersistTimer(): void {
    if (this.persistDraftTimer !== undefined) {
      clearTimeout(this.persistDraftTimer);
      this.persistDraftTimer = undefined;
    }
    this.disarmUnloadFlush();
  }

  private armUnloadFlush(): void {
    if (this.removeUnloadFlush !== undefined || typeof window === "undefined") return;
    const flush = (): void => {
      this.flushDraftPersistence();
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    this.removeUnloadFlush = () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
    };
  }

  private disarmUnloadFlush(): void {
    this.removeUnloadFlush?.();
    this.removeUnloadFlush = undefined;
  }

  /**
   * Apply one new-task request to this already-initialized input model.
   * @param options - replacement content and explicit permission to clear existing text.
   * @returns applied when the requested text is adopted, even if unchanged;
   * preserved when the current draft is kept; blocked after disposal or during a pending submission.
   */
  requestDraftInitialization(options: DraftInitializationOptions): DraftInitializationResult {
    if (this.draftInitializationBlocked()) return "blocked";
    if (options.prompt === undefined && options.clearPreviousDraft !== true) return "preserved";
    if (
      options.clearPreviousDraft !== true &&
      (this.snapshot.draft !== "" || this.attachmentIds.length > 0)
    ) {
      return "preserved";
    }
    this.setDraft(options.prompt ?? "");
    return "applied";
  }

  private draftInitializationBlocked(): boolean {
    const { phase } = this.core.state;
    return (
      this.disposed ||
      phase === "adjudicating" ||
      phase === "submitting" ||
      this.detachedDrafts.size > 0 ||
      this.attachmentFlights.size > 0
    );
  }

  /** A mounted, visible Composer may accept references even when a drawer holds DOM focus. */
  canInsertReferences(): boolean {
    const root = this.editor.getRootElement();
    return (
      !this.disposed &&
      this.editor.isEditable() &&
      root !== null &&
      root.isConnected &&
      root.getClientRects().length > 0 &&
      (this.snapshot.phase === "plain" || this.snapshot.phase === "claimed")
    );
  }

  /** Insert at a captured draft position through the same chip/spacing/undo path as drop. */
  insertReferences(references: readonly ReferenceInsert[], span: TokenSpan): boolean {
    this.editor.flush();
    if (!this.canInsertReferences() || span.draftRev !== this.rev) return false;
    return this.draftEditor.insertFileReferences(references, span);
  }

  /** Append ordered attachment ids unless the shell is disposed or an admission transaction is locked. */
  addAttachments(
    ids: readonly DraftAttachmentId[],
    replacementState?: AttachmentReplacementTransfer,
  ): boolean {
    if (
      this.disposed ||
      this.snapshot.phase === "adjudicating" ||
      this.snapshot.phase === "submitting"
    )
      return false;
    if (ids.length === 0) return true;
    this.attachmentIds = [...this.attachmentIds, ...ids];
    applyAttachmentReplacementState(
      ids,
      replacementState,
      this.replacingAttachments,
      this.failedReplacementAttachments,
    );
    this.publish();
    return true;
  }

  /**
   * Add validated file references and attachment ids while admission is editable.
   * @param references - reference chips in source order.
   * @param ids - newly allocated attachment ids.
   * @returns false when admission is locked or the editor refuses the insertion.
   */
  addFiles(references: readonly ReferenceInsert[], ids: readonly DraftAttachmentId[]): boolean {
    this.editor.flush();
    if (this.snapshot.phase === "adjudicating" || this.snapshot.phase === "submitting")
      return false;
    if (!this.draftEditor.insertFileReferences(references)) return false;
    this.attachmentIds = [...this.attachmentIds, ...ids];
    this.publish();
    return true;
  }

  /**
   * Remove one attachment id from this draft. Busy admission phases refuse, like
   * {@link addAttachments}: a removal landing while a command submit serializes
   * would otherwise vanish from the rail yet still ride the in-flight send.
   */
  removeAttachment(id: DraftAttachmentId): boolean {
    if (this.snapshot.phase === "adjudicating" || this.snapshot.phase === "submitting")
      return false;
    const next = this.attachmentIds.filter((candidate) => candidate !== id);
    if (next.length === this.attachmentIds.length) return false;
    this.replacingAttachments.delete(id);
    this.failedReplacementAttachments.delete(id);
    this.attachmentIds = next;
    this.publish();
    return true;
  }

  /**
   * Reserve exclusive replacement ownership for one draft attachment while its annotated
   * replacement uploads outside the sendable draft. Prevents duplicate concurrent replacements
   * and blocks premature submission of the unredacted original until the replacement settles.
   */
  beginAttachmentReplacement(id: DraftAttachmentId): boolean {
    if (
      this.disposed ||
      this.snapshot.phase === "adjudicating" ||
      this.snapshot.phase === "submitting" ||
      !this.attachmentIds.includes(id) ||
      this.replacingAttachments.has(id)
    ) {
      return false;
    }
    this.failedReplacementAttachments.delete(id);
    this.replacingAttachments.add(id);
    this.publish();
    return true;
  }

  /**
   * Atomically commit or abort a reserved replacement. When `newId` is non-null, swaps `oldId`
   * in place only if the reservation is still held, admission is idle, and `oldId` is still present.
   * When `newId` is null and `failureReason` is provided, records an attachment-level failure so
   * sending stays blocked until the user retries replacement or removes the unredacted original.
   */
  finishAttachmentReplacement(
    oldId: DraftAttachmentId,
    newId: DraftAttachmentId | null,
    failureReason?: string,
  ): boolean {
    const held = this.replacingAttachments.delete(oldId);
    if (!held || this.disposed) return false;
    if (
      newId === null ||
      this.snapshot.phase === "adjudicating" ||
      this.snapshot.phase === "submitting"
    ) {
      if (failureReason !== undefined && this.attachmentIds.includes(oldId)) {
        this.failedReplacementAttachments.set(oldId, failureReason);
      }
      this.publish();
      return false;
    }
    const index = this.attachmentIds.indexOf(oldId);
    if (index === -1) {
      this.failedReplacementAttachments.delete(oldId);
      this.publish();
      return false;
    }
    this.failedReplacementAttachments.delete(oldId);
    this.attachmentIds = this.attachmentIds.map((item, idx) => (idx === index ? newId : item));
    this.publish();
    return true;
  }

  /**
   * Keep only ids that still resolve in the browser attachment registry.
   * @param available - live registry ids.
   */
  pruneAttachments(available: readonly DraftAttachmentId[]): void {
    const keep = new Set(available);
    const next = this.attachmentIds.filter((id) => keep.has(id));
    const replacingChanged = pruneAttachmentReplacementState(
      keep,
      this.replacingAttachments,
      this.failedReplacementAttachments,
    );
    if (next.length === this.attachmentIds.length && !replacingChanged) return;
    this.attachmentIds = next;
    this.publish();
  }

  /**
   * Attach one selected passage to the next message; busy admission phases refuse.
   * @param annotation - selected text and its optional comment.
   * @returns the draft identity, or undefined when the draft is locked.
   */
  addResponseAnnotation(annotation: DraftResponseAnnotationInput): DraftAttachmentId | undefined {
    if (
      this.disposed ||
      this.snapshot.phase === "adjudicating" ||
      this.snapshot.phase === "submitting"
    )
      return undefined;
    this.annotationSeq += 1;
    const id = `response-annotation-${String(this.annotationSeq)}` as DraftAttachmentId;
    this.responseAnnotations = [
      ...this.responseAnnotations,
      {
        id,
        ...copyResponseAnnotationInput(annotation),
      },
    ];
    this.publish();
    return id;
  }

  /**
   * Append multiple annotations in one state publication (e.g. restoring a queued message).
   * @param annotations - annotations in order.
   * @returns allocated draft identities, or empty when the draft is locked.
   */
  addResponseAnnotations(
    annotations: readonly DraftResponseAnnotationInput[],
  ): readonly DraftAttachmentId[] {
    if (
      this.disposed ||
      annotations.length === 0 ||
      this.snapshot.phase === "adjudicating" ||
      this.snapshot.phase === "submitting"
    )
      return [];
    const ids: DraftAttachmentId[] = [];
    const added: DraftResponseAnnotation[] = [];
    for (const annotation of annotations) {
      this.annotationSeq += 1;
      const id = `response-annotation-${String(this.annotationSeq)}` as DraftAttachmentId;
      ids.push(id);
      added.push({
        id,
        ...copyResponseAnnotationInput(annotation),
      });
    }
    this.responseAnnotations = [...this.responseAnnotations, ...added];
    this.publish();
    return ids;
  }

  /**
   * Re-attach remembered DOM anchors for a queued message submitted from this tab.
   * Falls back to anchor-free annotations after a reload or for externally queued items.
   */
  takeSubmittedAnnotationAnchors(
    rpcId: string | undefined,
    annotations: readonly ResponseAnnotation[],
  ): readonly DraftResponseAnnotationInput[] {
    if (rpcId === undefined) return annotations;
    const saved = this.submittedAnnotationAnchors.get(rpcId);
    this.submittedAnnotationAnchors.delete(rpcId);
    if (saved === undefined || saved.length !== annotations.length) return annotations;
    for (let i = 0; i < annotations.length; i += 1) {
      if (saved[i]?.text !== annotations[i]?.text) return annotations;
    }
    return annotations.map((entry, index) => {
      const anchor = saved[index]?.anchor;
      return anchor === undefined ? entry : { ...entry, anchor };
    });
  }

  private rememberSubmittedAnnotations(
    requestId: string,
    annotations: readonly DraftResponseAnnotation[],
  ): void {
    const entries: DraftResponseAnnotationInput[] = annotations.map((entry) =>
      copyResponseAnnotationInput(entry),
    );
    this.submittedAnnotationAnchors.delete(requestId);
    this.submittedAnnotationAnchors.set(requestId, entries);
    while (this.submittedAnnotationAnchors.size > MAX_SUBMITTED_ANNOTATION_ANCHORS) {
      const oldest = this.submittedAnnotationAnchors.keys().next().value;
      if (oldest === undefined) break;
      this.submittedAnnotationAnchors.delete(oldest);
    }
  }

  /**
   * Update the optional comment on one attached annotation in place.
   * @param id - draft identity from {@link addResponseAnnotation}.
   * @param annotation - trimmed replacement comment, or undefined/empty to keep quote-only.
   * @returns whether a matching annotation was updated.
   */
  updateResponseAnnotation(id: DraftAttachmentId, annotation: string | undefined): boolean {
    if (
      this.disposed ||
      this.snapshot.phase === "adjudicating" ||
      this.snapshot.phase === "submitting"
    )
      return false;
    const trimmed = annotation?.trim() ?? "";
    let updated: DraftResponseAnnotation | undefined;
    const next = this.responseAnnotations.map((entry) => {
      if (entry.id !== id) return entry;
      const nextNote = trimmed === "" ? undefined : trimmed;
      if (entry.annotation === nextNote) return entry;
      updated = {
        id: entry.id,
        ...copyResponseAnnotationInput({
          text: entry.text,
          ...(nextNote === undefined ? {} : { annotation: nextNote }),
          ...(entry.from === undefined ? {} : { from: entry.from }),
          ...(entry.sourceId === undefined ? {} : { sourceId: entry.sourceId }),
          ...(entry.seq === undefined ? {} : { seq: entry.seq }),
          ...(entry.anchor === undefined ? {} : { anchor: entry.anchor }),
        }),
      };
      return updated;
    });
    if (updated === undefined) return false;
    this.responseAnnotations = next;
    this.failedRestorePrefix = syncFailedRecordItem(
      this.failedRestorePrefix,
      this.failedDetached,
      "responseAnnotations",
      updated,
    );
    this.publish();
    return true;
  }

  removeResponseAnnotation(id: DraftAttachmentId): boolean {
    if (
      this.disposed ||
      this.snapshot.phase === "adjudicating" ||
      this.snapshot.phase === "submitting"
    )
      return false;
    const next = this.responseAnnotations.filter((annotation) => annotation.id !== id);
    if (next.length === this.responseAnnotations.length) return false;
    this.responseAnnotations = next;
    if (this.hoveredResponseAnnotationId === id) this.hoveredResponseAnnotationId = undefined;
    this.failedRestorePrefix = forgetFailedRecordItem(
      this.failedRestorePrefix,
      this.failedDetached,
      "responseAnnotations",
      id,
    );
    this.publish();
    return true;
  }

  clearResponseAnnotations(): boolean {
    if (
      this.disposed ||
      this.snapshot.phase === "adjudicating" ||
      this.snapshot.phase === "submitting"
    )
      return false;
    if (this.responseAnnotations.length === 0) return false;
    const cleared = this.responseAnnotations;
    this.responseAnnotations = [];
    this.hoveredResponseAnnotationId = undefined;
    for (const annotation of cleared) {
      this.failedRestorePrefix = forgetFailedRecordItem(
        this.failedRestorePrefix,
        this.failedDetached,
        "responseAnnotations",
        annotation.id,
      );
    }
    this.publish();
    return true;
  }

  hoverResponseAnnotation(id: DraftAttachmentId | null): void {
    if (this.disposed) return;
    const next =
      id !== null && this.responseAnnotations.some((annotation) => annotation.id === id)
        ? id
        : undefined;
    if (this.hoveredResponseAnnotationId === next) return;
    this.hoveredResponseAnnotationId = next;
    this.state.set(this.compose());
  }

  private admissionLocked(): boolean {
    return (
      this.disposed ||
      this.snapshot.phase === "adjudicating" ||
      this.snapshot.phase === "submitting"
    );
  }

  addBrowserAnnotation(annotation: BrowserElementAnnotation): AddBrowserAnnotationResult {
    if (this.admissionLocked()) return { added: false, updated: false, limitReached: false };
    const { next, result } = addBrowserAnnotationItem(this.browserAnnotations, annotation);
    if (next !== this.browserAnnotations) {
      this.browserAnnotations = next;
      this.publish();
    }
    return result;
  }

  addBrowserAnnotations(annotations: readonly BrowserElementAnnotation[]): void {
    if (this.admissionLocked() || annotations.length === 0) return;
    const next = addBrowserAnnotationItems(this.browserAnnotations, annotations);
    if (next === this.browserAnnotations) return;
    this.browserAnnotations = next;
    this.publish();
  }

  updateBrowserAnnotationNote(id: string, note: string | undefined): boolean {
    if (this.admissionLocked()) return false;
    const { next, updated } = updateBrowserAnnotationNoteItem(this.browserAnnotations, id, note);
    if (updated === undefined) return false;
    this.browserAnnotations = next;
    this.failedRestorePrefix = syncFailedRecordItem(
      this.failedRestorePrefix,
      this.failedDetached,
      "browserAnnotations",
      updated,
    );
    this.publish();
    return true;
  }

  removeBrowserAnnotation(id: string): boolean {
    if (this.admissionLocked()) return false;
    const next = removeBrowserAnnotationItem(this.browserAnnotations, id);
    if (next === this.browserAnnotations) return false;
    this.browserAnnotations = next;
    this.failedRestorePrefix = forgetFailedRecordItem(
      this.failedRestorePrefix,
      this.failedDetached,
      "browserAnnotations",
      id,
    );
    this.publish();
    return true;
  }

  clearBrowserAnnotations(): boolean {
    if (this.admissionLocked() || this.browserAnnotations.length === 0) return false;
    const cleared = this.browserAnnotations;
    this.browserAnnotations = [];
    for (const item of cleared) {
      this.failedRestorePrefix = forgetFailedRecordItem(
        this.failedRestorePrefix,
        this.failedDetached,
        "browserAnnotations",
        item.id,
      );
    }
    this.publish();
    return true;
  }

  /**
   * Clear the draft as a successful-send commit: the editor empties (no undo
   * unit) and the undo history is cut, so Ctrl/Cmd-Z cannot resurrect sent
   * content (the command path gets the same discipline from submit-settled).
   * @param attachmentIds - admitted attachment ids to remove from this draft.
   */
  commitSend(attachmentIds: readonly DraftAttachmentId[]): void {
    const submitted = new Set(attachmentIds);
    this.attachmentIds = this.attachmentIds.filter((id) => !submitted.has(id));
    this.dispatchRun({ type: "send-committed" });
  }

  /**
   * Insert pasted plain text over the current editor selection
   * (placeholder-sanitized). The paste event's own default is suppressed by
   * the caller; the paste has its own history boundary, so one
   * undo never removes both the paste and typing inside the merge window.
   * @param text - pasted plain text.
   */
  paste(text: string): void {
    this.draftEditor.paste(text);
  }

  /**
   * Enter adjudication + submit transaction + default sink. Effects fan out
   * from the machine; this method only feeds the event. Lock entry
   * (adjudicating/submitting) force-closes the transient layers: the popup
   * dismisses and the menu tracks frozen.
   */
  submit(mode: InputSubmitMode = "queue", source?: "click" | "enter"): void {
    this.editor.flush();
    if (
      this.disposed ||
      this.replacingAttachments.size > 0 ||
      this.failedReplacementAttachments.size > 0
    ) {
      return;
    }
    const timestamp = Date.now();
    let state: MessageSubmissionState | undefined;
    const hasAnnotations =
      this.responseAnnotations.length > 0 || this.browserAnnotations.length > 0;
    if (
      this.snapshot.phase === "plain" &&
      (this.snapshot.draft.trim() !== "" || this.attachmentIds.length > 0 || hasAnnotations)
    ) {
      try {
        state = this.deps.submissionState?.();
      } catch (_error) {
        /* Optional Session observations cannot interrupt submission. */
      }
    }
    const submission: MessageSubmission = Object.freeze({
      timestamp,
      mode,
      ...(source === undefined ? {} : { source }),
      ...(state === undefined ? {} : { state }),
    });
    if (this.snapshot.draft.trim() === "" && this.attachmentIds.length > 0 && !hasAnnotations) {
      if (this.snapshot.phase === "plain") {
        const attachmentIds = [...this.attachmentIds];
        const controller = new AbortController();
        const requestIds: string[] = [];
        this.attachmentFlightSeq += 1;
        const flight = this.attachmentFlightSeq;
        this.attachmentFlights.set(flight, { controller, attachmentIds });
        this.commitSend(attachmentIds);
        this.notifySubmission(submission);
        const release = this.retainFlight();
        const onRequestId =
          this.deps.onSubmissionRegistered === undefined
            ? undefined
            : (requestId: string): void => {
                requestIds.push(requestId);
                this.deps.onSubmissionRegistered?.(requestId, {
                  draft: "",
                  occurrences: [],
                  responseAnnotations: [],
                  browserAnnotations: [],
                  attachmentIds,
                });
              };
        let pending: Promise<SubmitOutcome>;
        try {
          pending = this.deps.defaultSink("", attachmentIds, mode, controller.signal, onRequestId);
        } catch (error) {
          release();
          throw error;
        }
        void pending
          .then(
            (outcome) => {
              if (this.disposed || !this.attachmentFlights.delete(flight)) return;
              if (outcome.kind === "success") {
                this.syncMemoryDraft();
                return;
              }
              for (const requestId of requestIds) this.deps.onSubmissionFailed?.(requestId);
              this.restoreAttachments(attachmentIds);
              if (outcome.text !== undefined) this.notify("error", outcome.text);
            },
            (error: unknown) => {
              if (this.disposed || !this.attachmentFlights.delete(flight)) return;
              for (const requestId of requestIds) this.deps.onSubmissionFailed?.(requestId);
              this.restoreAttachments(attachmentIds);
              this.notify("error", error instanceof Error ? error.message : String(error));
            },
          )
          .finally(release);
      }
      return;
    }
    // Claimed pre-gate: a claim that does not declare attachment acceptance never
    // submits while attachments are present — one notice, everything retained.
    // Enter-time adjudication applies the same policy for unclaimed lines
    // inside the command source itself.
    const before = this.snapshot;
    if (
      before.phase === "claimed" &&
      this.attachmentIds.length > 0 &&
      before.claim?.attachments !== true
    ) {
      this.notify(
        "error",
        this.deps.commandAttachments.unsupportedNotice(before.claim?.token ?? before.draft),
      );
      return;
    }
    this.dispatchRun({
      type: "enter",
      mode,
      draft: this.projection.clipboardText,
      annotated: hasAnnotations,
      submission,
    });
    const phase = this.snapshot.phase;
    if (phase === "adjudicating" || phase === "submitting") {
      this.deps.popup?.()?.dismiss();
      this.deps
        .inputTriggers?.()
        ?.track(this.projection.detectText, 0, { tier: "frozen" }, this.rev);
    }
    this.scheduleDeferredDraftFlush();
  }

  /**
   * Keyboard arbitration while the menu is open.
   * @param key - the intercepted key.
   * @param composing - IME composition guard state.
   * @returns the menu's verdict; 'pass' when no pipeline is mounted.
   */
  arbitrate(key: ArbitrateKey, composing: boolean): ArbitrateOutcome {
    return this.deps.inputTriggers?.()?.arbitrate(key, composing) ?? "pass";
  }

  /**
   * Steer every still-pending queued message into the running turn (the
   * empty-draft accelerated-Enter gesture). Execution belongs to the hub's
   * queue choreography; absent dep = the gesture falls back to the machine's
   * empty-draft no-op.
   */
  steerQueue(): void {
    this.deps.steerQueue?.();
  }

  /**
   * Space adjudication over the controller's hot state.
   * @returns true = a claim/insert was applied — the caller preventDefaults.
   */
  space(): boolean {
    const inputTriggers = this.deps.inputTriggers?.();
    if (inputTriggers === undefined) return false;
    return inputTriggers.onSpace();
    // No re-track here: applying the claim/insert mutates the editor, and the
    // update listener re-tracks at the settled caret on its own.
  }

  private recallPrompts(): readonly LoadedPrompt[] {
    const snapshot = this.deps.events?.getSnapshot();
    if (snapshot === undefined) return [];
    const cached = this.cachedRecallPrompts;
    if (cached !== undefined && cached.snapshot === snapshot) return cached.prompts;
    const entries = snapshot.entries;
    if (cached !== undefined && cached.revision === snapshot.revision && cached.entries === entries)
      return cached.prompts;
    const prompts = loadedPrompts(entries);
    this.cachedRecallPrompts = { snapshot, revision: snapshot.revision, entries, prompts };
    return prompts;
  }

  /**
   * Step through the human prompts in the loaded Session history as plain
   * text. Browsing starts from an empty draft and continues only while the
   * draft is the unedited prompt it last showed.
   * @param direction - history direction.
   * @returns whether an adjacent prompt exists and the replacement is scheduled.
   */
  recallHistory(direction: "older" | "newer"): boolean {
    this.editor.flush();
    const phase = this.core.state.phase;
    if (this.disposed || (phase !== "plain" && phase !== "claimed")) return false;
    const position = this.recallPosition?.rev === this.rev ? this.recallPosition : undefined;
    if (position === undefined) {
      // Browsing starts only on ArrowUp ("older") from an empty draft.
      if (direction !== "older" || this.projection.clipboardText !== "") return false;
    }
    const prompts = this.recallPrompts();
    // -1 is the empty draft before the newest prompt.
    let index = -1;
    if (position !== undefined) {
      index = prompts.findIndex(
        (prompt) => prompt.oldest <= position.seq && position.seq <= prompt.newest,
      );
      if (index < 0) return false;
    }
    index += direction === "older" ? 1 : -1;
    if (index < -1 || index >= prompts.length) return false;
    const target = index < 0 ? undefined : prompts[index];
    this.draftEditor.setDraft(target?.text ?? "", true);
    this.recallPosition = target === undefined ? undefined : { seq: target.newest, rev: this.rev };
    return true;
  }

  /** Dismiss the popupSelect shell (any interaction outside the box). */
  dismissPopup(): void {
    this.deps.popup?.()?.dismiss();
  }

  /**
   * The live selection as a detect-coordinate span (menu-launcher synthetic
   * hits replace it on pick); an absent selection answers a collapsed span at
   * the document end.
   * @returns the ordered [start, end) span in detect coordinates.
   */
  caretSpan(): { start: number; end: number } {
    return this.draftEditor.caretSpan();
  }

  /**
   * Hot plain-text reference lexicon source for the decoration scan:
   * delegates to the controller's aggregated store. Stable
   * identity per shell; without a pipeline the snapshot is the empty Map and
   * subscribers never fire.
   */
  readonly lexicon: ObservableSnapshot<ReadonlyMap<"/" | "@" | "#", readonly string[]>> = {
    getSnapshot: () => this.deps.inputTriggers?.()?.lexicon.getSnapshot() ?? EMPTY_LEXICON,
    subscribe: (fn) => this.deps.inputTriggers?.()?.lexicon.subscribe(fn) ?? (() => {}),
  };

  // ---- scoped-event application verbs ----

  /**
   * Apply one command claim (scoped begin-command event listener body): the
   * editor replaces [0, span.end) with the claim token, then the machine
   * enters claimed.
   * @param claim - the command claim from the pick path.
   * @param span - pick-time span snapshot (detect coordinates).
   * @returns whether the edit applied (phase, span CAS, and leading guard passed).
   */
  beginCommand(claim: CommandClaim, span: TokenSpan): boolean {
    this.editor.flush();
    const phase = this.core.state.phase;
    if (phase !== "plain" && phase !== "claimed") return false;
    if (span.draftRev !== this.rev) return false;
    // Leading-trigger contract: only whitespace may precede the span; the
    // whitespace prefix is dropped so the claimed watch (startsWith) holds.
    if (this.projection.detectText.slice(0, span.start).trim() !== "") return false;
    const applied = this.draftEditor.replaceCommandClaim({ start: 0, end: span.end }, claim.token);
    if (!applied) return false;
    this.dispatchRun({ type: "claim", claim });
    return true;
  }

  /**
   * Apply one reference insertion (scoped insert-reference event listener
   * body): the editor replaces the span with one chip node, followed by a
   * separating space unless one is already next.
   * @param ref - the reference insertion from the pick path.
   * @param span - pick-time span snapshot (detect coordinates).
   * @returns whether the edit applied.
   */
  insertReference(ref: ReferenceInsert, span: TokenSpan): boolean {
    this.editor.flush();
    const phase = this.core.state.phase;
    if (phase !== "plain" && phase !== "claimed") return false;
    if (span.draftRev !== this.rev) return false;
    const tail = this.projection.detectText.slice(span.end, span.end + 1);
    return this.draftEditor.insertReference(span, ref, tail);
  }

  /**
   * Consume one command token after business success (scoped consume-token
   * event listener body). Span guard: revision CAS then splice; bare-token
   * guard: trimmed-draft equality then clear.
   * @param guard - exact span or bare-token guard.
   * @returns whether the token was consumed.
   */
  consumeToken(guard: ConsumeTokenRequest["guard"]): boolean {
    this.editor.flush();
    if (guard.kind === "span") {
      if (guard.span.draftRev !== this.rev || guard.span.start === guard.span.end) return false;
      return this.draftEditor.replaceText(guard.span, "");
    }
    if (guard.token === "" || this.projection.clipboardText.trim() !== guard.token) return false;
    this.setDraft("");
    return true;
  }

  /**
   * Insert plain reference text over the pick-time span (scoped insert-text
   * event listener body; the plain-text reference path). The editor gains
   * ordinary characters — no chip node; the chip look is a scan-derived
   * decoration, never state.
   * @param text - the plain reference text to splice in (e.g. `/name `).
   * @param span - pick-time span snapshot (detect coordinates).
   * @param keepCompleting - contract passenger; completion re-opening is
   * automatic here (the update listener re-tracks at the settled caret, so an
   * open token — a directory pick's trailing slash — reopens the menu without
   * an explicit re-track).
   * @returns whether the text was applied.
   */
  insertText(text: string, span: TokenSpan, keepCompleting = false): boolean {
    this.editor.flush();
    void keepCompleting;
    if (span.draftRev !== this.rev) return false;
    return this.draftEditor.replaceText(span, text);
  }

  /**
   * Surface a notice from outside the machine (detached command results).
   * @param level - severity tier.
   * @param text - notice body.
   */
  notify(level: "info" | "error", text: string): void {
    this.noticeSeq += 1;
    this.notices.set({ level, text, seq: this.noticeSeq });
  }

  /**
   * Return the keyboard to the composer, restoring its selection by default.
   * @param placement - force the caret to the end instead.
   */
  focus(placement?: "end"): void {
    this.editor.focus(placement);
  }

  // ---- wiring-layer extras (not on the frozen SessionInput face) ----

  /**
   * Teardown the shell and return every browser-owned attachment still retained by
   * the draft or an unsettled default send.
   * @returns attachment ids the scope disposer must release.
   */
  dispose(): readonly DraftAttachmentId[] {
    this.generation += 1;
    if (this.disposed) return [];
    this.flushDraftPersistence();
    this.persistDraft = undefined;
    const retained = new Set(this.attachmentIds);
    for (const record of this.detachedDrafts.values()) {
      for (const attachmentId of record.attachmentIds) retained.add(attachmentId);
    }
    for (const flight of this.attachmentFlights.values()) {
      for (const attachmentId of flight.attachmentIds) retained.add(attachmentId);
      flight.controller.abort();
    }
    this.disposed = true;
    this.dispatchRun({ type: "release" });
    this.unsubscribeInbox?.();
    this.draftEditor.dispose();
    this.detachedDrafts.clear();
    this.failedDetached.clear();
    this.failedRestorePrefix = undefined;
    this.cachedRecallPrompts = undefined;
    this.hoveredResponseAnnotationId = undefined;
    this.submittedAnnotationAnchors.clear();
    this.attachmentFlights.clear();
    for (const release of [...this.flightRetainers]) release();
    this.flightRetainers.clear();
    return [...retained];
  }

  /** Read the live input state (guard derivation reads here). */
  get snapshot(): InputState {
    return this.state.getSnapshot();
  }

  /**
   * Bind the Conversation store writer without importing or saving content.
   * @param write - semantic draft writer; persistCurrentDraft flushes the initial value.
   * @returns the unbind disposer.
   */
  bindDraftPersistence(write: (draft: DraftSnapshot) => void): () => void {
    this.persistDraft = write;
    return () => {
      if (this.persistDraft !== write) return;
      this.flushDraftPersistence();
      this.persistDraft = undefined;
    };
  }

  /**
   * Bind the mounted composer's file action and live intake availability.
   * @param picker - availability query and native file-dialog opener.
   * @returns the unbind disposer.
   */
  bindFilePicker(picker: Parameters<ComposerKeyboard["bindFilePicker"]>[0]): () => void {
    this.filePicker = picker;
    return () => {
      if (this.filePicker === picker) this.filePicker = undefined;
    };
  }

  /**
   * Read the mounted composer's live file-intake availability.
   * @returns false when no accepting composer is mounted.
   */
  canPickFiles(): boolean {
    return this.filePicker?.available() === true;
  }

  /**
   * Open the native file dialog when the mounted composer accepts files.
   * @returns whether the opener was called.
   */
  pickFiles(): boolean {
    if (this.filePicker === undefined || !this.filePicker.available()) return false;
    this.filePicker.open();
    return true;
  }

  // ---- effect executor ----

  /** The claim token the decoration transform styles; null while unclaimed. */
  private activeClaimToken(): string | null {
    const core = this.core.state;
    return (core.phase === "claimed" || core.phase === "submitting") && core.claim !== undefined
      ? core.claim.token
      : null;
  }

  /** Dispatch + execute, refreshing the claim decoration when the styled token flips. */
  private dispatchRun(ev: Parameters<SubmitMachine["dispatch"]>[0]): void {
    const beforeToken = this.activeClaimToken();
    const effects = this.core.dispatch(ev);
    this.run(effects);
    if (this.activeClaimToken() !== beforeToken) this.draftEditor.rescanTextRefs();
  }

  private run(effects: readonly InputEffect[]): void {
    for (const fx of effects) this.execute(fx);
    this.publish();
  }

  private execute(fx: InputEffect): void {
    switch (fx.type) {
      case "notice": {
        this.noticeSeq += 1;
        this.notices.set({ level: fx.level, text: fx.text, seq: this.noticeSeq });
        return;
      }
      case "adjudicate": {
        this.adjudicate(fx.attempt, fx.draft);
        return;
      }
      case "begin-submit": {
        this.beginSubmit(fx.attempt, fx.claim, fx.args);
        return;
      }
      case "default-sink": {
        this.sinkSerialized(fx.attempt, fx.draft, fx.mode);
        return;
      }
      case "commit-draft": {
        this.commitDraft(fx.retainSuffixOf);
        return;
      }
    }
  }

  /**
   * Execute the commit-draft effect: clear the committed content (retaining
   * a pure typed-during-flight suffix when the snapshot allows) and cut the
   * undo history so sent content cannot resurrect.
   */
  private commitDraft(retainSuffixOf: string | null): void {
    this.generation += 1;
    this.draftEditor.clearCommittedDraft((clip) => {
      if (retainSuffixOf !== null && clip !== retainSuffixOf && clip.startsWith(retainSuffixOf)) {
        return retainSuffixOf.length;
      }
      return null;
    });
    this.draftEditor.clearHistory();
    this.scheduleDeferredDraftFlush();
  }

  private retainFlight(): () => void {
    let ref: { release(): void } | undefined;
    try {
      ref = this.deps.retainSession?.();
    } catch {
      ref = undefined;
    }
    if (ref === undefined) return () => {};
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.flightRetainers.delete(release);
      try {
        ref.release();
      } catch {
        // Session already released.
      }
    };
    this.flightRetainers.add(release);
    return release;
  }

  /**
   * Prompt serialization before the sink: expand each chip occurrence to its
   * owner's model form via the session controller's codec routing. Owner
   * missing or serialization failure rejects the detached send and restores
   * its editor snapshot. Chip-free drafts skip the async detour.
   */
  private sinkSerialized(attempt: SubmitAttempt, draft: string, mode: InputSubmitMode): void {
    this.notifySubmission(attempt.submission);
    const attachmentIds = [...this.attachmentIds];
    this.attachmentIds = [];
    const responseAnnotations = [...this.responseAnnotations];
    this.responseAnnotations = [];
    const browserAnnotations = [...this.browserAnnotations];
    this.browserAnnotations = [];
    this.hoveredResponseAnnotationId = undefined;
    const occurrences = this.projection.occurrences;
    const record: DetachedDraft = {
      draft,
      occurrences,
      attachmentIds,
      responseAnnotations,
      browserAnnotations,
      requestIds: [],
    };
    this.detachedDrafts.set(attempt.seq, record);
    if (this.failedRestoreRev === this.rev) {
      this.failedDetached.clear();
      this.failedRestorePrefix = undefined;
      this.failedRestoreRev = undefined;
    }
    const release = this.retainFlight();
    // Only the body is trimmed: the annotation block carries the Desktop
    // contract's own leading and trailing newlines.
    const hasAnnotationAnchor = responseAnnotations.some((entry) => entry.anchor !== undefined);
    const annotationInputs: readonly DraftResponseAnnotationInput[] = responseAnnotations.map(
      (entry) => copyResponseAnnotationInput(entry),
    );
    const onRequestId =
      hasAnnotationAnchor || this.deps.onSubmissionRegistered !== undefined
        ? (requestId: string): void => {
            record.requestIds.push(requestId);
            if (hasAnnotationAnchor) {
              this.rememberSubmittedAnnotations(requestId, responseAnnotations);
            }
            this.deps.onSubmissionRegistered?.(requestId, {
              draft,
              occurrences,
              responseAnnotations: annotationInputs,
              browserAnnotations,
              attachmentIds,
            });
          }
        : undefined;
    const send = (text: string): Promise<SubmitOutcome> =>
      this.deps.defaultSink(
        composeSubmissionPromptText(responseAnnotations, browserAnnotations, text.trim()),
        attachmentIds,
        mode,
        attempt.signal,
        onRequestId,
      );
    const runSend = (text: string): void => {
      let pending: Promise<SubmitOutcome>;
      try {
        pending = send(text);
      } catch (error) {
        release();
        throw error;
      }
      this.settleSink(attempt, pending, release);
    };
    if (occurrences.length === 0) {
      runSend(draft);
      return;
    }
    const inputTriggers = this.deps.inputTriggers?.();
    void Promise.all(
      occurrences.map(async (o) => {
        if (inputTriggers === undefined)
          throw new Error(`no serializer for reference source "${o.source}"`);
        return {
          offset: o.offset,
          length: o.length,
          text: await inputTriggers.serializeReference(o.source, o.ref, attempt.signal),
        };
      }),
    ).then(
      (parts) => {
        if (this.disposed) {
          release();
          return;
        }
        // Splice model forms over their clipboard ranges (offsets are
        // clipboard-projection; parts arrive offset-sorted since chips walk in
        // document order).
        let out = "";
        let cursor = 0;
        for (const part of parts) {
          out += draft.slice(cursor, part.offset) + part.text;
          cursor = part.offset + part.length;
        }
        out += draft.slice(cursor);
        runSend(out);
      },
      (error: unknown) => {
        try {
          if (this.dead(attempt)) return;
          const message = error instanceof Error ? error.message : String(error);
          this.settleDetachedFailure(attempt, message);
        } finally {
          release();
        }
      },
    );
  }

  private notifySubmission(submission: MessageSubmission | undefined): void {
    if (submission === undefined) return;
    try {
      this.deps.messageSubmitted?.(submission);
    } catch (_error) {
      /* Notification consumers cannot interrupt submission. */
    }
  }

  /** Settle one detached default send independently of other sends. */
  private settleSink(
    attempt: SubmitAttempt,
    pending: Promise<SubmitOutcome>,
    release: () => void,
  ): void {
    pending
      .then(
        (outcome) => {
          if (this.dead(attempt)) return;
          if (outcome.kind !== "success") {
            this.settleDetachedFailure(attempt, outcome.text);
            return;
          }
          this.detachedDrafts.delete(attempt.seq);
          this.dispatchRun({ type: "sink-settled", attempt, ok: true, outcome });
        },
        (error: unknown) => {
          if (this.dead(attempt)) return;
          this.settleDetachedFailure(
            attempt,
            error instanceof Error ? error.message : String(error),
          );
        },
      )
      .finally(release);
  }

  /** Restore one failed detached send without overwriting text entered after a restoration. */
  private settleDetachedFailure(attempt: SubmitAttempt, message?: string): void {
    if (this.adjudication !== undefined) {
      const restore = (): void => {
        if (!this.dead(attempt)) this.settleDetachedFailure(attempt, message);
      };
      void this.adjudication.then(restore, restore);
      return;
    }
    const record = this.detachedDrafts.get(attempt.seq);
    if (record === undefined) return;
    this.detachedDrafts.delete(attempt.seq);
    for (const requestId of record.requestIds) this.deps.onSubmissionFailed?.(requestId);
    this.restoreAttachments(record.attachmentIds);
    const hasRestorable =
      record.draft !== "" ||
      record.responseAnnotations.length > 0 ||
      record.browserAnnotations.length > 0;
    const incomplete = hasRestorable || this.failedRestorePrefix !== undefined;
    const current = this.projection.clipboardText;
    if (current !== "" && this.failedRestoreRev !== this.rev && incomplete) {
      this.failedDetached.clear();
      this.failedRestorePrefix = {
        draft: current,
        occurrences: this.projection.occurrences,
        responseAnnotations: [],
        browserAnnotations: [],
      };
    }
    if (hasRestorable) this.failedDetached.set(attempt.seq, record);
    this.restoreFailedDrafts();
    this.dispatchRun({
      type: "sink-settled",
      attempt,
      ok: false,
      ...(message === undefined ? {} : { message }),
    });
  }

  private restoreFailedDrafts(): void {
    const records = [
      ...(this.failedRestorePrefix === undefined ? [] : [this.failedRestorePrefix]),
      ...[...this.failedDetached.entries()].sort(([a], [b]) => a - b).map(([, record]) => record),
    ];
    if (records.length === 0) return;
    const merged = mergeFailedDraftRecords(
      records,
      this.responseAnnotations,
      this.browserAnnotations,
    );
    this.responseAnnotations = merged.responseAnnotations;
    this.browserAnnotations = merged.browserAnnotations;
    this.restoringFailures = true;
    try {
      this.draftEditor.restoreDraft(merged.draft, merged.occurrences);
      this.draftEditor.clearHistory();
      this.failedRestoreRev = this.rev;
    } finally {
      this.restoringFailures = false;
    }
    this.publish();
  }

  restoreCancelledDraft(input: {
    readonly text: string;
    readonly occurrences: readonly Occurrence[];
    readonly responseAnnotations: readonly DraftResponseAnnotationInput[];
    readonly browserAnnotations?: readonly BrowserElementAnnotation[];
    readonly attachmentIds: readonly DraftAttachmentId[];
  }): boolean {
    if (this.disposed || this.snapshot.phase !== "plain") return false;
    if (input.attachmentIds.length > 0) {
      const current = new Set(this.attachmentIds);
      const added = input.attachmentIds.filter((id) => !current.has(id));
      if (added.length > 0) this.attachmentIds = [...this.attachmentIds, ...added];
    }
    if (input.responseAnnotations.length > 0) {
      const added: DraftResponseAnnotation[] = input.responseAnnotations.map((annotation) => ({
        id: `response-annotation-${String(++this.annotationSeq)}` as DraftAttachmentId,
        ...copyResponseAnnotationInput(annotation),
      }));
      this.responseAnnotations = [...this.responseAnnotations, ...added];
    }
    if (input.browserAnnotations && input.browserAnnotations.length > 0) {
      this.browserAnnotations = addBrowserAnnotationItems(
        this.browserAnnotations,
        input.browserAnnotations,
      );
    }
    if (input.text !== "") {
      const existingText = this.projection.clipboardText;
      const existingOccurrences = this.projection.occurrences;
      const separator = "\n\n";
      const base = existingText === "" ? 0 : existingText.length + separator.length;
      const combinedText =
        existingText === "" ? input.text : `${existingText}${separator}${input.text}`;
      const combinedOccurrences: Occurrence[] = [
        ...existingOccurrences,
        ...input.occurrences.map((occurrence) => ({
          ...occurrence,
          offset: base + occurrence.offset,
        })),
      ];
      this.draftEditor.restoreDraft(combinedText, combinedOccurrences);
      this.draftEditor.clearHistory();
    }
    this.publish();
    this.persistCurrentDraft();
    return true;
  }

  /** Return failed-send attachments to the head of the rail; release happens only after success. */
  private restoreAttachments(attachmentIds: readonly DraftAttachmentId[]): void {
    if (attachmentIds.length === 0) return;
    const current = new Set(this.attachmentIds);
    const restored = attachmentIds.filter((id) => !current.has(id));
    if (restored.length === 0) return;
    this.attachmentIds = [...restored, ...this.attachmentIds];
    this.publish();
  }

  /** Enter adjudication: poll the session controller; failure = notice + draft retained (never a silent downgrade). */
  private adjudicate(attempt: SubmitAttempt, draft: string): void {
    const inputTriggers = this.deps.inputTriggers?.();
    if (inputTriggers === undefined) {
      // No pipeline mounted: the '/' line is an ordinary message.
      this.dispatchRun({ type: "adjudicated", attempt, outcome: undefined });
      return;
    }
    const release = this.retainFlight();
    try {
      this.adjudication = inputTriggers.adjudicate(draft.trim(), attempt.signal, {
        attachments: this.attachmentIds.length,
      });
    } catch (error) {
      release();
      throw error;
    }
    this.adjudication
      .then(
        (outcome: PickOutcome) => {
          this.adjudication = undefined;
          if (this.dead(attempt)) return;
          this.dispatchRun({ type: "adjudicated", attempt, outcome });
        },
        (error: unknown) => {
          this.adjudication = undefined;
          if (this.dead(attempt)) return;
          const message = error instanceof Error ? error.message : String(error);
          this.dispatchRun({ type: "adjudication-failed", attempt, message });
        },
      )
      .finally(release);
  }

  /**
   * The submit transaction: claim.submit against the session scope; ok maps
   * from the outcome kind. An accepting claim receives the serialized draft
   * attachments, which are cleared and released only on a success outcome; a
   * failure (serialize, transport, or handler error) keeps draft and attachments
   * for correction.
   */
  private beginSubmit(attempt: SubmitAttempt, claim: CommandClaim, args: string): void {
    const attachmentIds = claim.attachments === true ? [...this.attachmentIds] : [];
    const release = this.retainFlight();
    Promise.resolve()
      .then(async () => {
        const attachments =
          attachmentIds.length > 0
            ? await this.deps.commandAttachments.serialize(attachmentIds)
            : [];
        // Serialization may outlive the attempt (large files, session
        // teardown); a dead attempt must not reach the Host executor.
        if (this.dead(attempt)) return undefined;
        return claim.submit(args, this.deps.actx, attachments);
      })
      .then(
        (outcome) => {
          if (outcome === undefined || this.dead(attempt)) return;
          if (outcome.kind === "success" && attachmentIds.length > 0) {
            const submitted = new Set(attachmentIds);
            this.attachmentIds = this.attachmentIds.filter((id) => !submitted.has(id));
            this.deps.commandAttachments.release(attachmentIds);
          }
          this.dispatchRun({
            type: "submit-settled",
            attempt,
            ok: outcome.kind === "success",
            draft: this.projection.clipboardText,
            outcome,
            ...(outcome.kind === "error" && outcome.text === undefined
              ? { message: "command failed" }
              : {}),
          });
        },
        (error: unknown) => {
          if (this.dead(attempt)) return;
          const message = error instanceof Error ? error.message : String(error);
          this.dispatchRun({
            type: "submit-settled",
            attempt,
            ok: false,
            draft: this.projection.clipboardText,
            message,
          });
        },
      )
      .finally(release);
  }

  /** Late-settlement guard: superseded attempts and disposed facades drop silently. */
  private dead(attempt: SubmitAttempt): boolean {
    return this.disposed || attempt.signal.aborted;
  }

  private compose(): InputState {
    const core = this.core.state;
    return {
      draft: this.projection.clipboardText,
      attachmentIds: this.attachmentIds,
      ...(this.replacingAttachments.size === 0
        ? {}
        : { replacingAttachmentIds: [...this.replacingAttachments] }),
      ...(this.failedReplacementAttachments.size === 0
        ? {}
        : {
            failedReplacementAttachments: Object.fromEntries(
              this.failedReplacementAttachments.entries(),
            ),
          }),
      responseAnnotations: this.responseAnnotations,
      browserAnnotations: this.browserAnnotations,
      ...(this.hoveredResponseAnnotationId === undefined
        ? {}
        : { hoveredResponseAnnotationId: this.hoveredResponseAnnotationId }),
      draftRev: this.rev,
      ...(this.primaryAction !== undefined ? { primaryAction: this.primaryAction } : {}),
      phase: core.phase,
      ...(core.claim !== undefined ? { claim: core.claim } : {}),
      occurrences: this.projection.occurrences,
      queue: this.deps.inbox?.getSnapshot()?.["next-turn"] ?? EMPTY_QUEUE,
    };
  }

  // A detached send can still fail and restore its files or annotations.
  // Track all session shells, including drafts outside the focused pane.
  private syncMemoryDraft(): void {
    const report = (
      globalThis as typeof globalThis & {
        __codexhostSetDraftInMemory?: (source: string, active: boolean) => void;
      }
    ).__codexhostSetDraftInMemory;
    if (report === undefined) return;
    const drafts = SessionInputShell.memoryDrafts;
    const hadDrafts = drafts.size > 0;
    if (
      !this.disposed &&
      (this.attachmentIds.length > 0 ||
        this.responseAnnotations.length > 0 ||
        this.browserAnnotations.length > 0 ||
        this.attachmentFlights.size > 0 ||
        Array.from(this.detachedDrafts.values()).some(
          (draft) =>
            draft.attachmentIds.length > 0 ||
            draft.responseAnnotations.length > 0 ||
            draft.browserAnnotations.length > 0,
        ))
    ) {
      drafts.add(this);
    } else {
      drafts.delete(this);
    }
    if (hadDrafts !== drafts.size > 0) report("conversation", drafts.size > 0);
  }

  private publish(): void {
    this.syncMemoryDraft();
    const next = this.compose();
    this.state.set(next);
    const draft = this.draftSnapshot;
    if (draft !== this.lastPublishedDraft) {
      this.lastPublishedDraft = draft;
      this.scheduleDraftPersistence(draft);
    }
  }
}
