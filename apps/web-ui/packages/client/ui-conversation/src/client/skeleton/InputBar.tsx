/** The default composer body: the 'conversation.composer.bar' slot entry.
 * Machine state arrives through the standard provide channel
 * (useInput + inputActions); the keyboard/DOM command face and stop arrive
 * through this entry's own inject, whose hooks compartment binds
 * useNotices/useLexicon; layout-phase inputs (variant and placeholder) ride
 * the owner props. Session facts
 * (running/removed/promptError) are self-selected via useSession.
 *
 * The text surface is the shell-owned Lexical editor bound here through
 * ComposerContentEditable; chips render as decorator portals, and the
 * keymap registers submit/menu/paste gestures on the editor command layer.
 * The no-session state renders the SAME div inert as the Workspace-picker
 * trigger instead of a parallel tree.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent, MouseEvent } from "react";
import clsx from "clsx";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconEditOutlineRegular,
  IconPaperclipOutlineRegular,
  IconPlusOutlineMedium,
  IconStopFillRegular,
  IconWarningOutlineRegular,
  ResponseAnnotationTray,
  shouldAutoFocusTextInput,
  StateDot,
  Toast,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  ResponseAnnotationLabels,
  ResponseAnnotationTrayLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
// Type-only: the `plan` projection key merge (the TodoDock posture — the
// composer reads a host-computed value; the domain owns the key).
import type {} from "@deepseek-ai/dsh-plan-mode/client";
// Type-only: the `goal` projection key merge (hint disambiguation).
import type {} from "@deepseek-ai/dsh-goal/client";
// The `imageLimits` projection key merge (intake pre-check) arrives with the
// wire types: apiproxy's sessions contract declares it, and client-runtime's
// api-remotes import already places it in every client program.
import type { Translate } from "@deepseek-ai/dsh-client-ui-slots";
import type { ComposerBarProps, DroppedDirectories } from "../contract/slots.ts";
import type { DraftAttachmentId, DraftResponseAnnotation } from "../contract/input.ts";
import { DraftEditor } from "../input/editor/DraftEditor.tsx";
import { registerComposerKeymap } from "../input/editor/keymap.ts";
import {
  blurActiveAnnotationEditor,
  blurDraftEditor,
  focusDraftEditor,
  installDraftFilePicker,
  installDraftKeymap,
  installDraftWheel,
  keepDraftFocus,
  refreshDraftCaret,
  revealDraftSelection,
} from "../input/editor/view-binding.ts";
import { resolveSubmitMode } from "../input/submission-policy.ts";
import { attachmentErrorText, imageSizeText } from "../image-labels.ts";
import { ContextMeter } from "./ContextMeter.tsx";
import rootCss from "./ConversationRoot.module.css";
import { observeControlRow, type ControlRowLayout } from "./control-row-layout.ts";
import { shouldAutoFocusSplitPane, useSplitPaneContext } from "../split/context.ts";
import { readEditorDetectText } from "../input/editor/projection.ts";
import {
  WORKSPACE_FILE_DRAG_MIME,
  formatMentionInsertionText,
  formatWorkspaceFileDropMention,
  isSameWorkspaceDropTarget,
  parseWorkspaceFileDrag,
} from "../workspace-file-drag.ts";
import css from "./InputBar.module.css";

export type InputBarProps = ComposerBarProps;

/** Stable empty value: a session without attached annotations shares one frozen array. */
const EMPTY_ANNOTATIONS: readonly DraftResponseAnnotation[] = [];

export const InputBar = memo(function InputBar({
  useSession,
  useSessions,
  useInput,
  inputActions,
  keyboard,
  pendingDraft,
  registerFileIntake,
  addFiles,
  removeAttachment,
  replaceAttachment: replaceDraftAttachment,
  resolveDraftAttachments,
  retryFileUpload,
  revealResponseAnnotation,
  toggleCommandMenu,
  resumeInterruptedTurn,
  stop,
  t,
  renderSlot,
  usePendingDraftText,
  usePendingResumes,
  useBusyEnter,
  useFileUploads,
  useNotices,
  useFocusRequests,
  useLexicon,
  useMenuLauncher,
  useStopShortcut,
  useProjection,
  sessionId,
  variant,
  disabled: inert = false,
  preparingDraft = false,
  sessionCreation,
  onRetrySessionCreation,
  blocked,
  workspacePickerOpen = false,
  onRequestWorkspace,
  placeholder,
  topBar,
  accessory,
}: InputBarProps) {
  const hasInput = useInput(() => true) === true;
  const inputHasDraft = useInput((s) => s.draft !== "") ?? false;
  const inputDraftBlank = useInput((s) => s.draft.trim() === "") ?? true;
  const inputStartsWithSlash = useInput((s) => s.draft.trimStart().startsWith("/")) ?? false;
  const inputPhase = useInput((s) => s.phase);
  const inputAttachmentIds = useInput((s) => s.attachmentIds);
  const replacingAttachments =
    useInput((s) => (s.replacingAttachmentIds?.length ?? 0) > 0) ?? false;
  const failedReplacementAttachments = useInput((s) => s.failedReplacementAttachments);
  const attachmentReplaceError =
    failedReplacementAttachments === undefined
      ? undefined
      : Object.values(failedReplacementAttachments)[0];
  const attachmentReplaceBlocked = replacingAttachments || attachmentReplaceError !== undefined;
  const responseAnnotations = useInput((s) => s.responseAnnotations) ?? EMPTY_ANNOTATIONS;
  const hoveredAnnotationId = useInput((s) => s.hoveredResponseAnnotationId);
  const primaryAction = useInput((s) => s.primaryAction);
  const hasQueuedMessages = useInput((s) => s.queue.length > 0) ?? false;
  const claimActive =
    useInput(
      (s) =>
        (s.phase === "claimed" || s.phase === "submitting") &&
        s.claim !== undefined &&
        s.draft.startsWith(s.claim.token),
    ) ?? false;
  const rawHint =
    useInput((s) =>
      (s.phase === "claimed" || s.phase === "submitting") &&
      s.claim !== undefined &&
      s.claim.hint !== undefined &&
      s.draft.startsWith(s.claim.token) &&
      s.draft.slice(s.claim.token.length).trim() === ""
        ? s.claim.hint
        : null,
    ) ?? null;
  const claimCommandName =
    useInput((s) =>
      (s.phase === "claimed" || s.phase === "submitting") && s.claim !== undefined
        ? s.claim.name
        : "",
    ) ?? "";
  const pendingHasDraft = usePendingDraftText((s) => s !== "");
  const pendingDraftBlank = usePendingDraftText((s) => s.trim() === "");
  const pendingStartsWithSlash = usePendingDraftText((s) => s.trimStart().startsWith("/"));
  const annotationTrayLabels = useMemo<ResponseAnnotationTrayLabels>(
    () => ({
      regionAria: t("annotation.rail"),
      count: (count) => t("annotation.trayCount", { count }),
      clearAll: t("annotation.clearAll"),
      emptyComment: t("annotation.emptyComment"),
      editHint: (index) => t("annotation.editHint", { index }),
      revealHint: (index) => t("annotation.revealHint", { index }),
      remove: (index) => t("annotation.remove", { index }),
    }),
    [t],
  );
  const annotationCardLabels = useMemo<ResponseAnnotationLabels>(
    () => ({
      label: (index) => t("annotation.label", { index }),
      railLabel: (index) => `${String(index)}.`,
      selectedText: t("annotation.quotedText"),
      userComment: t("annotation.userComment"),
      railTitle: (index, excerpt) => `${String(index)}. ${excerpt}`,
      remove: (index) => t("annotation.remove", { index }),
      editPlaceholder: t("annotation.editPlaceholder"),
      save: t("annotation.save"),
      cancel: t("annotation.cancel"),
      removeAction: t("annotation.removeAction"),
    }),
    [t],
  );
  const annotationTrayItems = useMemo(
    () =>
      responseAnnotations.map((annotation) => ({
        id: annotation.id,
        text: annotation.text,
        ...(annotation.annotation === undefined ? {} : { annotation: annotation.annotation }),
        ...(annotation.from === undefined ? {} : { from: annotation.from }),
        ...(annotation.sourceId === undefined ? {} : { sourceId: annotation.sourceId }),
        ...(annotation.seq === undefined ? {} : { seq: annotation.seq }),
        canReveal: annotation.anchor !== undefined,
      })),
    [responseAnnotations],
  );
  const notice = useNotices((s) => s);
  const focusRequest = useFocusRequests((s) => s);
  const busyEnter = useBusyEnter((s) => s);
  const stopKeys = useStopShortcut((keys) => keys);
  const commandMenuOpen = useMenuLauncher((source) => source === "command");
  void useLexicon; // hook seat stays bound by the inject compartment; text-ref decoration rides the shell's editor transforms
  const [activity, setActivity] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [workspaceFileDropActive, setWorkspaceFileDropActive] = useState(false);
  useEffect(() => {
    setActivity(false);
    focusAfterExpandRef.current = false;
    pendingExpandFocusPlacementRef.current = undefined;
    focusExpandAfterCollapseRef.current = false;
    setCollapsed(false);
    setWorkspaceFileDropActive(false);
  }, [sessionId]);
  const promptError = useSession((s) => s.promptError) ?? null;
  const running = useSession((s) => s.running) ?? false;
  const subagent = useSession((s) => s.subagent) ?? null;
  const removed = useSession((s) => s.removed) ?? false;
  const targetCwd = useSessions((s) =>
    sessionId === undefined ? undefined : s.byId[sessionId]?.cwd || undefined,
  );
  // Plan mode swaps the composer placeholder (the projection is the folded
  // host value; owner-prop placeholders — hero, session-unavailable — win).
  const planActive = useProjection(
    "plan",
    (plan) => plan !== undefined && (plan.pending ? !plan.active : plan.active),
  );
  const codexPlanMode = useProjection("codexPlanMode");
  // Absent (undefined: no frame yet) and cleared (null) both mean no goal.
  const hasGoal = useProjection("goal", (goal) => goal != null);
  // Session-maybe: the machine faces are absent together while no session is
  // current; the bar renders the same DOM inert instead of a parallel tree.
  // During New Session creation the Hero surface binds the lightweight pending
  // draft editor so the user can type immediately while send/upload stay locked.
  const pendingCreation =
    sessionId === undefined &&
    pendingDraft !== undefined &&
    sessionCreation !== undefined &&
    sessionCreation.state !== "idle";
  const pendingCreating = pendingCreation && sessionCreation.state === "creating";
  const pendingFailed = pendingCreation && sessionCreation.state === "error";
  const pendingCreationToken = pendingCreation ? sessionCreation.token : undefined;
  const live = hasInput && keyboard !== undefined && inputActions !== undefined;
  const hasDraftText = pendingCreation ? pendingHasDraft : inputHasDraft;
  const draftBlank = pendingCreation ? pendingDraftBlank : inputDraftBlank;
  const startsWithSlash = pendingCreation ? pendingStartsWithSlash : inputStartsWithSlash;
  const editor = pendingCreation ? pendingDraft.editor : (keyboard?.editor ?? null);
  const attachments = useMemo(
    () =>
      inputAttachmentIds === undefined || resolveDraftAttachments === undefined
        ? []
        : resolveDraftAttachments(inputAttachmentIds),
    [resolveDraftAttachments, inputAttachmentIds],
  );
  // Attached annotations are content on their own: the user may send only the
  // selections, and Desktop sends the same block with an empty request body.
  const empty = draftBlank && attachments.length === 0 && responseAnnotations.length === 0;
  const uploads = useFileUploads((snapshot) => snapshot);
  const uploadsFailed = attachments.some(
    (attachment) => uploads[attachment.id]?.status === "error",
  );
  // Transient error banner (machine notices, image-intake rejections, and
  // prompt failures): the seq keys the Toast so an identical repeated message
  // restarts the hold-then-fade cycle instead of reusing the faded one.
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null);
  const toastSeq = useRef(0);
  const showToast = useCallback((text: string) => {
    toastSeq.current += 1;
    setToast({ seq: toastSeq.current, text });
  }, []);
  const dismissToast = useCallback(() => {
    setToast(null);
  }, []);
  // The deployment's image-intake limits (absent while no attachment service
  // is composed — the pre-check below then defers entirely to the host).
  const imageLimits = useProjection("imageLimits");
  const attachmentInput = useProjection("attachmentInput");
  const queueState = useProjection("queueState");
  const attachmentsEnabled = attachmentInput?.enabled !== false;
  const imagesOnly = attachmentInput?.imagesOnly === true;
  // Prompt failures are ordinary failures (no create/attach transaction exists
  // anymore): the toast announces promptError, the draft stays in the machine,
  // and the user resubmits. A remount over a session whose machine still holds
  // an unresolved promptError deliberately re-announces it once — the failure
  // is still pending, and a transient banner is its only surface. Attachment
  // rejections show product copy keyed by the wire reason — whichever domain
  // refused them. Writer contention has localized recovery guidance; other
  // failures retain the diagnostic message and code.
  useEffect(() => {
    if (promptError === null) return;
    const { error } = promptError;
    if (error.code === "session/writer-held") {
      showToast(t("error.sessionInUse"));
      return;
    }
    if (error.code === "remote/turn-changed") {
      showToast(t("error.steerTurnChanged"));
      return;
    }
    if (error.code === "remote/steer-unavailable") {
      showToast(t("error.remoteSteerUnavailable"));
      return;
    }
    showToast(
      error.code === "session/attachment-invalid" || error.code === "subagent/attachment-invalid"
        ? attachmentErrorText(t, error.details.reason, imageLimits)
        : `${error.message} (${error.code})`,
    );
  }, [promptError, showToast, t, imageLimits]);
  useEffect(() => {
    if (notice?.level === "error") showToast(notice.text);
  }, [notice, showToast]);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [toolbarLayout, setToolbarLayout] = useState<ControlRowLayout>({
    phone: false,
    overflowActions: false,
  });
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (row === null) return;
    return observeControlRow(row, setToolbarLayout);
  }, []);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // A continuable child without its live parent cannot accept human input,
  // but its independent Stop below stays available while it runs.
  const continuable = subagent?.address.mode === "continuable";
  const parentOffline = continuable && subagent.parentAvailable !== true;
  // Running input stays free; locked = session removed, the
  // inert no-workspace state, the machine faces absent (no session), or a
  // parent-offline continuable child. An owner block also disables input;
  // adjudicating and submitting render read-only so the draft stays visible.
  const disabled =
    pendingCreation || removed || inert || !live || blocked !== undefined || parentOffline;
  const locked = disabled;
  // The model seat is the ONE control a block leaves live: every block this
  // contract has is cleared by choosing a model, so locking it too would leave
  // the composer asking for the only thing it prevents. The other reasons to
  // be disabled do lock it — there is no session to choose a model for.
  const modelSeatLocked = pendingCreation || removed || inert || !live;
  const machineBusy = inputPhase === "adjudicating" || inputPhase === "submitting";
  // The no-workspace surface remains the resident DOM node but acts as the
  // existing picker trigger. Message controls stay locked until a Session
  // exists; the trigger itself is read-only rather than disabled so pointer
  // and keyboard users can reach the recovery action.
  const workspaceTrigger =
    !pendingCreation && inert && !removed && onRequestWorkspace !== undefined;
  const collapsible = variant === "composer" && !workspaceTrigger && !pendingCreation;
  const isCollapsed = collapsible && !activity && collapsed;
  const focusAfterExpandRef = useRef(false);
  const pendingExpandFocusPlacementRef = useRef<"end" | undefined>(undefined);
  const focusExpandAfterCollapseRef = useRef(false);
  const lastFocusRequestRef = useRef<{ sessionId: typeof sessionId; seq: number }>({
    sessionId,
    seq: focusRequest?.seq ?? 0,
  });
  const collapsedExpandRef = useRef<HTMLButtonElement | null>(null);
  const prevReplaceErrorRef = useRef(attachmentReplaceError);
  useEffect(() => {
    if (!collapsible) setCollapsed(false);
  }, [collapsible]);
  useEffect(() => {
    if (workspaceFileDropActive) setCollapsed(false);
  }, [workspaceFileDropActive]);
  useEffect(() => {
    const prev = prevReplaceErrorRef.current;
    prevReplaceErrorRef.current = attachmentReplaceError;
    if (prev === undefined && attachmentReplaceError !== undefined) {
      setCollapsed(false);
    }
  }, [attachmentReplaceError]);
  const preparingLiveDraft =
    !pendingCreation && preparingDraft && live && !removed && !parentOffline && !workspaceTrigger;
  const editable = pendingCreation || (live && !machineBusy && (!locked || preparingLiveDraft));
  const editorDisabled = removed || (!editable && !workspaceTrigger);
  const steeringAvailable = subagent === null || subagent.address.mode === "continuable";
  const canSteerQueue =
    !locked &&
    !machineBusy &&
    empty &&
    running &&
    steeringAvailable &&
    queueState?.previewOnly !== true &&
    hasQueuedMessages;

  const wasPendingCreation = useRef(pendingCreation);
  const preservePendingFocus = useRef(false);
  if (wasPendingCreation.current && !pendingCreation && sessionId !== undefined) {
    const active = document.activeElement;
    if (active !== null && cardRef.current?.contains(active)) {
      preservePendingFocus.current = true;
    }
  }
  useLayoutEffect(() => {
    wasPendingCreation.current = pendingCreation;
  }, [pendingCreation]);

  useEffect(() => {
    if (inputAttachmentIds === undefined || inputActions === undefined) return;
    if (attachments.length !== inputAttachmentIds.length) {
      inputActions.pruneAttachments(attachments.map((attachment) => attachment.id));
    }
  }, [attachments, inputAttachmentIds, inputActions]);

  // Scroll the draft scrollport the minimum that brings the selection focus
  // into view — the browser's own behavior for typing, performed for the
  // paths where it does not act (programmatic focus with preventScroll, and
  // session switches that land the caret off screen). The live DOM selection
  // is the ruler; no mirror layer exists to consult.
  const revealSelection = (): void => {
    revealDraftSelection(scrollRef);
  };

  // Phones and tablets require explicit composer focus. Desktop-mode iPads
  // share the Mac platform identifier, so touch support also identifies them.
  // Automatic desktop focus restores and reveals the draft selection without
  // scrolling the conversation, and only runs for the focused pane in split mode
  // so sibling panes never steal keyboard input on mount or background load.
  const split = useSplitPaneContext();
  const splitFocusedRef = useRef(shouldAutoFocusSplitPane(split));
  splitFocusedRef.current = shouldAutoFocusSplitPane(split);

  useEffect(() => {
    if (!splitFocusedRef.current) return;
    if (pendingCreation) {
      if (editor !== null && shouldAutoFocusTextInput()) {
        focusDraftEditor(editor, revealSelection);
      }
      return;
    }
    if (editor === null || !editable) return;
    if (preservePendingFocus.current) {
      preservePendingFocus.current = false;
      focusDraftEditor(editor, revealSelection);
      return;
    }
    if (locked || !shouldAutoFocusTextInput()) return;
    focusDraftEditor(editor, revealSelection);
  }, [pendingCreation, pendingCreationToken, locked, editable, sessionId, editor]);

  // A persisted draft arrives AFTER the unlock effect: DefaultConversationViews
  // adopts it in its own mount effect, and a parent's mount effect runs after
  // its children's. Reveal when the draft becomes non-empty so a restored long
  // draft does not stay at its head with the caret at its end. This effect does
  // not focus: send-clear, failed-send restore, and first-character transitions
  // must not steal focus from another control the user moved to.
  useEffect(() => {
    if (locked || !hasDraftText) return;
    revealSelection();
  }, [hasDraftText]);

  // Wheel chaining on the draft scrollport, one lifetime (it is never
  // unmounted — the inert state renders the same element disabled). While the
  // capped box can still move in this direction, keep the native scroll; only
  // at its own edge forward the delta to the active conversation scrollport, so
  // a short draft never traps the gesture and a long draft stays scrollable.
  // Hero mounts have no host and keep native wheel scrolling.
  useEffect(() => {
    return installDraftWheel(scrollRef);
  }, []);

  const seenAttachmentsRef = useRef<{
    sessionId: typeof sessionId;
    ids: Set<string>;
    count: number;
  }>({
    sessionId,
    ids: new Set(attachments.map((attachment) => attachment.id)),
    count: attachments.length,
  });
  const [intakeFocusSeq, setIntakeFocusSeq] = useState(0);
  const lastIntakeFocusSeqRef = useRef(0);

  // Restore focus after user-initiated attachment/file intake (drop, file
  // picker, paste, desktop screenshot) without stealing focus on failed-send
  // attachment restores, and refresh the caret after layout settles when the
  // attachment rail mounts or collapses above the editor.
  useEffect(() => {
    const prev = seenAttachmentsRef.current;
    const sessionChanged = prev.sessionId !== sessionId;
    const intakeTriggered = intakeFocusSeq !== lastIntakeFocusSeqRef.current;
    lastIntakeFocusSeqRef.current = intakeFocusSeq;

    if (sessionChanged) {
      seenAttachmentsRef.current = {
        sessionId,
        ids: new Set(attachments.map((attachment) => attachment.id)),
        count: attachments.length,
      };
      return;
    }

    let added = false;
    for (const attachment of attachments) {
      if (!prev.ids.has(attachment.id)) {
        prev.ids.add(attachment.id);
        added = true;
      }
    }
    const countChanged = prev.count !== attachments.length;
    prev.count = attachments.length;

    const annotatorLightboxOpen =
      typeof document !== "undefined" &&
      document.querySelector('[role="dialog"][aria-modal="true"][data-image-annotator-native]') !==
        null;
    const shouldRestoreFocus =
      !annotatorLightboxOpen && (added || intakeTriggered) && shouldAutoFocusTextInput();
    if (!shouldRestoreFocus && !countChanged && !added && !intakeTriggered) return;
    if (editor === null || !editable || locked) return;

    if (shouldRestoreFocus) {
      focusDraftEditor(editor, revealSelection);
    }
    const frame = window.requestAnimationFrame(() => {
      const root = editor.getRootElement();
      if (root === null) return;
      const active = root.ownerDocument.activeElement;
      if (
        shouldRestoreFocus &&
        (active === null ||
          active === root.ownerDocument.body ||
          active === root.ownerDocument.documentElement)
      ) {
        focusDraftEditor(editor, revealSelection);
      }
      refreshDraftCaret(editor);
      revealSelection();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [sessionId, attachments, intakeFocusSeq, editor, editable, locked]);

  // Intake pre-check: an addition that would break a projected image limit is
  // refused as a whole batch, announced immediately, and never enters the
  // rail. Only images have projected size/count limits. Ordinary files upload
  // verbatim as soon as they are picked, without size/count/total quotas.
  // Shown Session, checked when asynchronous composer actions settle.
  const shownSessionRef = useRef(sessionId);
  shownSessionRef.current = sessionId;
  const intakeFiles = useCallback(
    (files: readonly File[], directories?: DroppedDirectories): boolean | Promise<boolean> => {
      if (subagent !== null || addFiles === undefined || files.length === 0) return false;
      if (!attachmentsEnabled) {
        showToast(t("attachment.unavailable"));
        return false;
      }
      const rejected = ((): string | null | Promise<string | null | undefined> => {
        if (
          imagesOnly &&
          files.some(
            (file) =>
              !(imageLimits?.mediaTypes as readonly string[] | undefined)?.includes(file.type),
          )
        )
          return t("image.unsupportedType");
        if (imageLimits !== undefined) {
          const mediaTypes = imageLimits.mediaTypes as readonly string[];
          const images = files.filter((file) => mediaTypes.includes(file.type));
          const imageAttachments = attachments.filter((attachment) => attachment.kind === "image");
          if (imageAttachments.length + images.length > imageLimits.maxImagesPerMessage) {
            return t("image.tooMany", { count: imageLimits.maxImagesPerMessage });
          }
          if (images.some((file) => file.size > imageLimits.maxImageBytes)) {
            return t("image.fileTooLarge", { size: imageSizeText(imageLimits.maxImageBytes) });
          }
          const total =
            imageAttachments.reduce((sum, attachment) => sum + attachment.file.size, 0) +
            images.reduce((sum, file) => sum + file.size, 0);
          if (total > imageLimits.maxMessageImageBytes) {
            return t("image.totalTooLarge", {
              size: imageSizeText(imageLimits.maxMessageImageBytes),
            });
          }
        }
        return addFiles(files, directories);
      })();
      if (rejected instanceof Promise) {
        // Folders located on the Host land later; report what they settle to,
        // and refocus only if the Session they were dropped on is still shown.
        const dropSession = sessionId;
        return rejected.then(
          (message) => {
            // A Session shown since the drop is not told about another Session's folders.
            // undefined: the draft was sent or replaced meanwhile; nothing landed.
            if (message === undefined || shownSessionRef.current !== dropSession) return false;
            if (message !== null) {
              showToast(message);
              return false;
            }
            // In a split view, refocus only while this pane still holds focus.
            if (splitFocusedRef.current) setIntakeFocusSeq((seq) => seq + 1);
            return true;
          },
          (error: unknown) => {
            if (shownSessionRef.current === dropSession) {
              showToast(error instanceof Error ? error.message : String(error));
            }
            return false;
          },
        );
      }
      if (rejected !== null) {
        showToast(rejected);
        return false;
      }
      setIntakeFocusSeq((seq) => seq + 1);
      return true;
    },
    [
      subagent,
      addFiles,
      attachmentsEnabled,
      imagesOnly,
      attachments,
      imageLimits,
      showToast,
      t,
      sessionId,
    ],
  );

  const canAcceptDrop =
    attachmentsEnabled && subagent === null && !locked && !machineBusy && addFiles !== undefined;

  const replaceAttachment = useCallback(
    async (id: DraftAttachmentId, file: File): Promise<boolean> => {
      if (
        !canAcceptDrop ||
        replaceDraftAttachment === undefined ||
        !attachments.some((attachment) => attachment.id === id)
      ) {
        return false;
      }
      if (
        imagesOnly &&
        !(imageLimits?.mediaTypes as readonly string[] | undefined)?.includes(file.type)
      ) {
        showToast(t("image.unsupportedType"));
        return false;
      }
      if (imageLimits !== undefined) {
        const mediaTypes = imageLimits.mediaTypes as readonly string[];
        if (mediaTypes.includes(file.type)) {
          // Exclude the attachment being replaced when computing projected count and total bytes.
          const remainingImages = attachments.filter(
            (attachment) => attachment.kind === "image" && attachment.id !== id,
          );
          if (remainingImages.length + 1 > imageLimits.maxImagesPerMessage) {
            showToast(t("image.tooMany", { count: imageLimits.maxImagesPerMessage }));
            return false;
          }
          if (file.size > imageLimits.maxImageBytes) {
            showToast(t("image.fileTooLarge", { size: imageSizeText(imageLimits.maxImageBytes) }));
            return false;
          }
          const total =
            remainingImages.reduce((sum, attachment) => sum + attachment.file.size, 0) + file.size;
          if (total > imageLimits.maxMessageImageBytes) {
            showToast(
              t("image.totalTooLarge", { size: imageSizeText(imageLimits.maxMessageImageBytes) }),
            );
            return false;
          }
        }
      }
      const dropSession = sessionId;
      const error = await replaceDraftAttachment(id, file, imageLimits);
      if (error !== null) {
        if (shownSessionRef.current === dropSession) showToast(error);
        return false;
      }
      return true;
    },
    [
      canAcceptDrop,
      replaceDraftAttachment,
      imagesOnly,
      attachments,
      imageLimits,
      showToast,
      t,
      sessionId,
    ],
  );

  const commandMenuLabel = t(
    !attachmentsEnabled
      ? "input.commandsOnly"
      : imagesOnly
        ? "input.imagesAndCommands"
        : "input.commands",
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onPickFiles = (e: ChangeEvent<HTMLInputElement>): void => {
    const picked = e.target.files === null ? [] : [...e.target.files];
    // Reset so picking the same file again re-fires the change event.
    e.target.value = "";
    if (picked.length > 0) intakeFiles(picked);
  };

  // The keymap handlers read live bar state through this ref so the editor
  // registration survives re-renders without re-arming per keystroke.
  const gate = useRef({
    locked,
    canPasteText: editable,
    machineBusy,
    primaryAction,
    canSteerQueue,
    running,
    steeringAvailable,
    busyEnter,
    intakeFiles,
    uploadsFailed,
    attachmentReplaceBlocked,
    attachmentReplaceError,
    showToast,
    t,
    canAcceptDrop,
  });
  gate.current = {
    locked,
    canPasteText: editable,
    machineBusy,
    primaryAction,
    canSteerQueue,
    running,
    steeringAvailable,
    busyEnter,
    intakeFiles,
    uploadsFailed,
    attachmentReplaceBlocked,
    attachmentReplaceError,
    showToast,
    t,
    canAcceptDrop,
  };

  useEffect(() => {
    const card = cardRef.current;
    if (card === null) return;
    const occurrence =
      card.closest("[data-conversation-content]")?.classList.contains(rootCss.embeddedBody) === true
        ? "embedded"
        : "main";
    return registerFileIntake({
      card,
      occurrence,
      accepts: () => gate.current.canAcceptDrop,
      add: (files, directories) => gate.current.intakeFiles(files, directories),
    });
  }, [registerFileIntake]);

  const workspaceDropRef = useRef({
    editable,
    locked,
    machineBusy,
    isCollapsed,
    pendingCreation,
    pendingDraft,
    inputActions,
    editor,
    revealSelection,
    sessionId,
    targetCwd,
    showToast,
    t,
  });
  workspaceDropRef.current = {
    editable,
    locked,
    machineBusy,
    isCollapsed,
    pendingCreation,
    pendingDraft,
    inputActions,
    editor,
    revealSelection,
    sessionId,
    targetCwd,
    showToast,
    t,
  };

  useEffect(() => {
    const card = cardRef.current;
    if (card === null) return;
    const isNativeFileDrag = (transfer: DataTransfer | null): boolean =>
      transfer !== null && transfer.types.includes("Files");
    const isWorkspaceFileDrag = (transfer: DataTransfer | null): boolean =>
      transfer !== null &&
      transfer.types.includes(WORKSPACE_FILE_DRAG_MIME) &&
      !transfer.types.includes("Files");
    const canDrop = (): boolean => {
      const current = workspaceDropRef.current;
      return current.editable && !current.locked && !current.machineBusy;
    };
    const clear = (): void => {
      setWorkspaceFileDropActive(false);
    };
    const onDragEnter = (event: DragEvent): void => {
      if (isNativeFileDrag(event.dataTransfer)) {
        if (workspaceDropRef.current.isCollapsed && canDrop()) setCollapsed(false);
        return;
      }
      if (!isWorkspaceFileDrag(event.dataTransfer)) return;
      if (!canDrop()) {
        clear();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
      setWorkspaceFileDropActive(true);
    };
    const onDragOver = (event: DragEvent): void => {
      if (isNativeFileDrag(event.dataTransfer)) {
        if (workspaceDropRef.current.isCollapsed && canDrop()) setCollapsed(false);
        return;
      }
      if (!isWorkspaceFileDrag(event.dataTransfer)) return;
      if (!canDrop()) {
        clear();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
      setWorkspaceFileDropActive(true);
    };
    const onDragLeave = (event: DragEvent): void => {
      if (!isWorkspaceFileDrag(event.dataTransfer)) return;
      if (event.relatedTarget instanceof Node && card.contains(event.relatedTarget)) return;
      const bounds = card.getBoundingClientRect();
      if (
        event.relatedTarget !== null ||
        event.target === card ||
        event.clientX <= bounds.left ||
        event.clientX >= bounds.right ||
        event.clientY <= bounds.top ||
        event.clientY >= bounds.bottom
      ) {
        clear();
      }
    };
    const onDrop = (event: DragEvent): void => {
      if (!isWorkspaceFileDrag(event.dataTransfer)) return;
      clear();
      event.preventDefault();
      event.stopPropagation();
      if (!canDrop() || event.dataTransfer === null) return;
      const payload = parseWorkspaceFileDrag(event.dataTransfer.getData(WORKSPACE_FILE_DRAG_MIME));
      if (payload === undefined) return;
      const current = workspaceDropRef.current;
      if (
        !isSameWorkspaceDropTarget(payload, {
          sessionId: current.sessionId,
          cwd: current.targetCwd,
        })
      ) {
        current.showToast(current.t("workspaceFile.wrongWorkspace"));
        return;
      }
      const mention = formatWorkspaceFileDropMention(payload);
      if (mention === undefined) return;
      if (current.pendingCreation && current.pendingDraft !== undefined) {
        const pendingText = readEditorDetectText(current.pendingDraft.editor);
        const text = formatMentionInsertionText(pendingText, pendingText.length, mention);
        current.pendingDraft.paste(text);
        if (current.editor !== null) focusDraftEditor(current.editor, current.revealSelection);
        return;
      }
      if (current.inputActions === undefined) return;
      const span = current.inputActions.captureInsertion();
      const draftText = current.editor !== null ? readEditorDetectText(current.editor) : "";
      const text = formatMentionInsertionText(draftText, span.start, mention);
      const inserted = current.inputActions.insertText(text, span);
      if (inserted && current.editor !== null) {
        focusDraftEditor(current.editor, current.revealSelection);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") clear();
    };
    card.addEventListener("dragenter", onDragEnter, true);
    card.addEventListener("dragover", onDragOver, true);
    card.addEventListener("dragleave", onDragLeave, true);
    card.addEventListener("drop", onDrop, true);
    window.addEventListener("dragend", clear);
    window.addEventListener("blur", clear);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      card.removeEventListener("dragenter", onDragEnter, true);
      card.removeEventListener("dragover", onDragOver, true);
      card.removeEventListener("dragleave", onDragLeave, true);
      card.removeEventListener("drop", onDrop, true);
      window.removeEventListener("dragend", clear);
      window.removeEventListener("blur", clear);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  useEffect(() => {
    if (keyboard === undefined) return;
    return installDraftFilePicker(keyboard, gate, fileInputRef);
  }, [keyboard]);

  useEffect(() => {
    if (editor === null) return;
    if (pendingCreation && pendingDraft !== undefined) {
      return registerComposerKeymap(editor, {
        arbitrate: () => "pass",
        space: () => false,
        dismissPopup: () => {},
        recallHistory: () => false,
        canSubmit: () => false,
        submit: () => {},
        intakeFiles: () => {
          gate.current.showToast(gate.current.t("newSession.uploadUnavailable"));
        },
        pasteText: (text) => {
          pendingDraft.paste(text);
        },
      });
    }
    if (keyboard === undefined) return;
    return installDraftKeymap(editor, keyboard, gate);
  }, [editor, keyboard, pendingCreation, pendingDraft]);

  // Keep focus in the draft on desktop toolbar presses so typing continues
  // seamlessly. On touch devices keepDraftFocus is a no-op so toolbar taps
  // neither hold residual focus nor raise the on-screen keyboard.
  const keepFocus = (e: MouseEvent<HTMLButtonElement>): void => {
    keepDraftFocus(e, editor);
  };

  const keepPrimaryFocus = (e: MouseEvent<HTMLButtonElement>): void => {
    if (!primaryStops && e.button === 0) {
      blurActiveAnnotationEditor(e.currentTarget.ownerDocument);
    }
    keepDraftFocus(e, editor);
  };

  const onToggleCommandMenu = (): void => {
    if (keyboard === undefined) return;
    // Keyboard activation must restore editor focus before opening its menu.
    if (editor !== null && shouldAutoFocusTextInput()) focusDraftEditor(editor, revealSelection);
    toggleCommandMenu?.(keyboard.caretSpan());
  };

  // The no-session Workspace trigger: the resident editable div acts as the
  // picker trigger for keyboard users (no editor is bound in this state).
  const onWorkspaceKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!workspaceTrigger) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onRequestWorkspace();
    }
  };

  // An ordinary running session keeps Stop while the composer is empty or
  // owner-blocked; an actionable draft gets the busy Send action, delivered
  // through the same mode plain Enter resolves to. The label names that mode
  // only when the click would deliver a plain message right now — an enabled
  // button over a non-empty draft that is neither a
  // claimed command nor a `/` line headed for adjudication — so it never
  // describes a delivery the click cannot or does not perform; every other
  // state keeps plain Send. A continuable child keeps Send primary and
  // exposes Stop independently.
  const resumableTurnId = useProjection("codexhostResumableTurnId");
  const resumePending = usePendingResumes((pending) =>
    pending.some((entry) => entry.sessionId === sessionId && entry.turnId === resumableTurnId),
  );
  const primaryResumes =
    primaryAction === undefined &&
    !running &&
    empty &&
    !!resumableTurnId &&
    !!resumeInterruptedTurn;
  const primaryStops =
    primaryAction === undefined && running && subagent === null && (empty || blocked !== undefined);
  // Disabled native buttons may omit mouseleave; their tooltip must close from state.
  const primaryDisabled = primaryStops
    ? stop === undefined
    : (primaryAction === undefined ? empty && !primaryResumes : primaryAction.disabled) ||
      disabled ||
      machineBusy ||
      attachmentReplaceBlocked ||
      (primaryResumes && resumePending);
  const interruptible = running && continuable;
  const primarySubmitMode = resolveSubmitMode(busyEnter, running, "enter", steeringAvailable);
  const plainMessageDraft = !empty && inputPhase === "plain" && !startsWithSlash;
  const primaryLabel = primaryStops
    ? t("input.stop")
    : primaryResumes
      ? t("input.resume")
      : primaryAction === undefined &&
          running &&
          steeringAvailable &&
          !disabled &&
          !uploadsFailed &&
          plainMessageDraft
        ? t(primarySubmitMode === "steer" ? "input.send.steer" : "input.send.queue")
        : t("input.send");
  const dismissTouchDraftFocus = (): void => {
    if (!shouldAutoFocusTextInput()) blurDraftEditor(editor);
  };
  const onStop = (): void => {
    dismissTouchDraftFocus();
    stop?.();
  };
  const onPrimary = (): void => {
    if (primaryStops) {
      onStop();
      return;
    }
    if (primaryResumes) {
      if (!primaryDisabled) {
        dismissTouchDraftFocus();
        void resumeInterruptedTurn(resumableTurnId).catch((error: unknown) => {
          console.warn("Could not resume interrupted task", error);
          if (shownSessionRef.current !== sessionId) return;
          const code = error instanceof Error && "code" in error ? error.code : undefined;
          if (code === "session/turn-changed") {
            showToast(t("error.resumeTurnChanged"));
          } else if (code === "session/resume-invalid") {
            showToast(t("error.resumeFailed"));
          } else {
            showToast(t("error.resumeUnconfirmed"));
          }
        });
      }
      return;
    }
    if (uploadsFailed) {
      showToast(t("file.retryOrRemove"));
      return;
    }
    if (attachmentReplaceBlocked) {
      if (attachmentReplaceError !== undefined) showToast(attachmentReplaceError);
      return;
    }
    if (primaryAction !== undefined) {
      if (!primaryDisabled) {
        dismissTouchDraftFocus();
        primaryAction.run();
      }
      return;
    }
    if (keyboard === undefined) return; // absent machine: the button is disabled
    if (!empty && !disabled && !machineBusy && !attachmentReplaceBlocked) {
      dismissTouchDraftFocus();
      keyboard.submit(primarySubmitMode, "click");
    }
  };

  // Claim ghost hint: rendered by CSS as generated content after the last
  // paragraph while the claim's args are blank (a hint implies a single-line
  // token draft). The translated per-command hint wins over the claim's own.
  const hint = ((): string | null => {
    if (rawHint === null) return null;
    const hintKey = `hint.${claimCommandName === "goal" && hasGoal ? "goal.active" : claimCommandName}`;
    // Dynamic lookup by claimed command name: unknown commands miss the
    // dictionary and keep the machine's own hint, so the call is wide.
    const translated = (t as Translate)(hintKey);
    return translated !== hintKey ? translated : rawHint;
  })();

  useEffect(() => {
    const seq = focusRequest?.seq ?? 0;
    const prev = lastFocusRequestRef.current;
    if (prev.sessionId !== sessionId) {
      lastFocusRequestRef.current = { sessionId, seq };
      return;
    }
    if (focusRequest === null || seq === prev.seq) return;
    lastFocusRequestRef.current = { sessionId, seq };
    if (!isCollapsed) return;
    pendingExpandFocusPlacementRef.current = focusRequest.placement;
    focusAfterExpandRef.current = true;
    setCollapsed(false);
  }, [focusRequest, sessionId, isCollapsed]);

  useLayoutEffect(() => {
    if (!focusAfterExpandRef.current || isCollapsed) return;
    focusAfterExpandRef.current = false;
    const placement = pendingExpandFocusPlacementRef.current;
    pendingExpandFocusPlacementRef.current = undefined;
    if (editor !== null && editable && !locked) {
      focusDraftEditor(editor, revealSelection, placement);
    }
  }, [isCollapsed, editor, editable, locked]);

  useEffect(() => {
    if (!focusExpandAfterCollapseRef.current || !isCollapsed) return;
    focusExpandAfterCollapseRef.current = false;
    collapsedExpandRef.current?.focus({ preventScroll: true });
  }, [isCollapsed]);

  const onCollapseComposer = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      focusAfterExpandRef.current = false;
      pendingExpandFocusPlacementRef.current = undefined;
      focusExpandAfterCollapseRef.current =
        event.detail === 0 ||
        event.currentTarget === event.currentTarget.ownerDocument.activeElement;
      keyboard?.dismissPopup();
      blurDraftEditor(editor);
      setCollapsed(true);
    },
    [editor, keyboard],
  );

  const onExpandComposer = useCallback((): void => {
    focusExpandAfterCollapseRef.current = false;
    pendingExpandFocusPlacementRef.current = undefined;
    focusAfterExpandRef.current = true;
    setCollapsed(false);
  }, []);

  const hasCollapsedSummary =
    !draftBlank || responseAnnotations.length > 0 || attachments.length > 0 || uploadsFailed;

  const placeholderText =
    placeholder ??
    (parentOffline
      ? t("placeholder.parentOffline")
      : disabled
        ? t("placeholder.unavailable")
        : // The steer hint deliberately outranks the plan placeholder:
          // while it shows, the whole-queue gesture is genuinely available
          // (the gate never consults plan mode), so the actionable hint wins.
          canSteerQueue
          ? t("placeholder.steerQueue")
          : (codexPlanMode ?? planActive)
            ? t("placeholder.plan")
            : t("placeholder.default"));

  return (
    <div className={clsx(css.root, variant === "hero" && css.hero)} data-composer-variant={variant}>
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutlineRegular />}
          anchor={cardRef.current}
          onDone={dismissToast}
        />
      )}
      {notice?.level === "info" && (
        <div className={css.notice} role="status">
          {notice.text}
        </div>
      )}
      {attachmentReplaceError !== undefined && (
        <div className={css.notice} role="alert">
          {attachmentReplaceError}
        </div>
      )}
      {/* Trigger clicks land on the card, not the editor: the toolbar row's
          disabled controls swallow clicks otherwise (the CSS state disarms
          their pointer events), so the WHOLE capsule is the pick target.
          pointerdown stops here so the Menu's outside-close cannot race the
          click's reopen (close-then-open flickers the chip's open echo). */}
      <div className={css.cardStack}>
        {topBar !== undefined && (
          <div
            className={css.topRail}
            data-composer-top-bar=""
            onClick={(e) => {
              e.stopPropagation();
            }}
            onPointerDown={(e) => {
              e.stopPropagation();
            }}
          >
            {topBar}
          </div>
        )}
        <div
          ref={cardRef}
          className={clsx(
            css.card,
            isCollapsed && css.cardCollapsed,
            workspaceTrigger && css.cardWorkspaceTrigger,
            workspaceFileDropActive && css.cardWorkspaceFileDrop,
          )}
          data-composer-card
          data-composer-collapsed={isCollapsed || undefined}
          data-workspace-file-drop={workspaceFileDropActive ? "true" : undefined}
          onClick={workspaceTrigger ? onRequestWorkspace : undefined}
          onPointerDown={
            workspaceTrigger
              ? (e) => {
                  e.stopPropagation();
                }
              : undefined
          }
        >
          {isCollapsed && (
            <div className={css.collapsedBar} data-composer-collapsed-bar="">
              <button
                ref={collapsedExpandRef}
                type="button"
                className={css.collapsedExpand}
                aria-expanded={false}
                aria-label={t("input.expand")}
                onClick={onExpandComposer}
              >
                {running && (
                  <span className={css.collapsedStatus}>
                    <StateDot state="ongoing" />
                    <span className={css.collapsedStatusLabel}>{t("input.collapsed.running")}</span>
                  </span>
                )}
                {hasCollapsedSummary ? (
                  <span className={css.collapsedSummary}>
                    {!draftBlank && (
                      <span className={css.collapsedChip}>
                        <IconEditOutlineRegular size={13} />
                        <span>{t("input.collapsed.draft")}</span>
                      </span>
                    )}
                    {responseAnnotations.length > 0 && (
                      <span className={css.collapsedChip}>
                        <span className={css.collapsedCount}>
                          {t("annotation.trayCount", { count: responseAnnotations.length })}
                        </span>
                      </span>
                    )}
                    {attachments.length > 0 && (
                      <span
                        className={clsx(css.collapsedChip, uploadsFailed && css.collapsedChipError)}
                      >
                        <IconPaperclipOutlineRegular size={13} />
                        <span className={css.collapsedCount}>
                          {t("input.collapsed.attachments", { count: attachments.length })}
                        </span>
                      </span>
                    )}
                    {uploadsFailed && (
                      <span className={css.collapsedError}>
                        {t("input.collapsed.uploadFailed")}
                      </span>
                    )}
                  </span>
                ) : !running ? (
                  <span className={css.collapsedPlaceholder}>{t("input.collapsed")}</span>
                ) : null}
                <span className={css.collapsedChevron} aria-hidden="true">
                  <IconChevronUpOutlineRegular size={14} />
                </span>
              </button>
              {running && stop !== undefined && (
                <Tooltip
                  portal
                  label={t("input.stop")}
                  shortcutKeys={stopKeys}
                  side="top"
                  delayMs={500}
                >
                  <button
                    type="button"
                    className={clsx(css.primary, css.collapsedStop)}
                    data-primary-mode="stop"
                    aria-label={t("input.stop")}
                    onClick={onStop}
                  >
                    <IconStopFillRegular size={12} />
                  </button>
                </Tooltip>
              )}
            </div>
          )}
          <div className={css.composerBody} hidden={isCollapsed}>
            {workspaceFileDropActive && (
              <div className={css.workspaceFileDropHint} role="status" aria-live="polite">
                {t("workspaceFile.dropTitle")}
              </div>
            )}
            {sessionId !== undefined && (
              <div className={css.overlayAnchor}>
                {renderSlot("conversation.input.overlay", {})}
              </div>
            )}
            {accessory !== undefined && <div className={css.accessory}>{accessory}</div>}
            {pendingFailed && (
              <div className={css.creationError} role="alert" data-new-session-error="">
                <IconWarningOutlineRegular className={css.creationErrorIcon} size={16} />
                <div className={css.creationErrorCopy}>
                  <span className={css.creationErrorTitle}>
                    {t("newSession.createFailedTitle")}
                  </span>
                  <span className={css.creationErrorDetail}>
                    {sessionCreation.reason === "no-harness"
                      ? t("newSession.createFailed.noHarness")
                      : sessionCreation.reason === "workspace-required"
                        ? t("newSession.createFailed.workspaceRequired")
                        : (sessionCreation.message ?? t("newSession.createFailed.generic"))}
                  </span>
                </div>
                {onRetrySessionCreation !== undefined && (
                  <button
                    type="button"
                    className={css.creationRetry}
                    onMouseDown={keepFocus}
                    onClick={onRetrySessionCreation}
                  >
                    {t("newSession.retry")}
                  </button>
                )}
              </div>
            )}
            {annotationTrayItems.length === 0 ? null : (
              <div className={css.annotations}>
                <ResponseAnnotationTray
                  annotations={annotationTrayItems}
                  hoveredId={hoveredAnnotationId}
                  disabled={locked || machineBusy}
                  labels={annotationTrayLabels}
                  cardLabels={annotationCardLabels}
                  onHover={(id) => {
                    inputActions?.hoverResponseAnnotation(id as DraftAttachmentId | null);
                  }}
                  onReveal={
                    revealResponseAnnotation === undefined
                      ? undefined
                      : (id) => {
                          revealResponseAnnotation(id as DraftAttachmentId);
                        }
                  }
                  onUpdate={(id, comment) => {
                    inputActions?.updateResponseAnnotation(id as DraftAttachmentId, comment);
                  }}
                  onRemove={(id) => {
                    inputActions?.removeResponseAnnotation(id as DraftAttachmentId);
                  }}
                  onClearAll={() => {
                    inputActions?.clearResponseAnnotations();
                  }}
                />
              </div>
            )}
            {!hasInput || sessionId === undefined ? null : (
              <div className={css.inlineNotices}>{renderSlot("conversation.input.notice", {})}</div>
            )}
            {renderSlot("conversation.input.attachments", {
              attachments,
              canAcceptDrop,
              onAddFiles: intakeFiles,
              onReplaceAttachment: replaceAttachment,
              onRemoveAttachment: (id) => {
                removeAttachment?.(id);
              },
              uploads,
              onRetryFile: (id) => {
                retryFileUpload?.(id);
              },
              dropLimits:
                imageLimits === undefined
                  ? undefined
                  : {
                      count: imageLimits.maxImagesPerMessage,
                      size: imageSizeText(imageLimits.maxImageBytes),
                    },
            })}
            {/* One scrollport, one text surface: the contenteditable grows with
            its content and .scroll — capped at 14 lines in CSS — is the only
            thing that scrolls. Chips are decorator portals inside the same
            surface, so wrapping, caret geometry, and scrolling are the
            browser's own. */}
            <DraftEditor
              classNames={css}
              editor={editor}
              scrollRef={scrollRef}
              editable={editable}
              editorDisabled={editorDisabled}
              preserveFocus={preservePendingFocus.current || focusAfterExpandRef.current}
              phase={pendingCreation ? "plain" : (inputPhase ?? "inert")}
              placeholderText={placeholderText}
              ariaLabel={workspaceTrigger ? t("hero.chooseWorkspace") : placeholderText}
              workspaceTrigger={workspaceTrigger}
              workspacePickerOpen={workspacePickerOpen}
              onWorkspaceKeyDown={onWorkspaceKeyDown}
              hint={hint}
              showPlaceholder={!hasDraftText && attachments.length === 0 && !claimActive}
            />
            <div
              ref={rowRef}
              className={css.row}
              data-composer-toolbar
              data-command-menu-open={commandMenuOpen || undefined}
              data-toolbar-activity={activity || undefined}
            >
              <div className={css.controlScroll} data-toolbar-scroll>
                <div className={css.tools} hidden={activity} data-composer-tools>
                  <div className={css.addSeat} data-toolbar-fixed="start">
                    <Tooltip portal label={commandMenuLabel} side="top" delayMs={500}>
                      <button
                        type="button"
                        className={css.add}
                        aria-label={commandMenuLabel}
                        aria-haspopup="listbox"
                        aria-expanded={commandMenuOpen}
                        disabled={locked || machineBusy || toggleCommandMenu === undefined}
                        onMouseDown={keepFocus}
                        onClick={onToggleCommandMenu}
                      >
                        <IconPlusOutlineMedium size={14} />
                      </button>
                    </Tooltip>
                  </div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={imagesOnly ? imageLimits?.mediaTypes.join(",") : undefined}
                    multiple
                    disabled={!attachmentsEnabled || subagent !== null}
                    hidden
                    onChange={onPickFiles}
                  />
                  <div className={css.modes}>
                    {sessionId === undefined
                      ? null
                      : renderSlot("conversation.input.permission", { locked })}
                    {sessionId === undefined
                      ? null
                      : renderSlot("conversation.input.plan", { locked })}
                  </div>
                  {!hasInput || sessionId === undefined
                    ? null
                    : renderSlot("conversation.input.left", {})}
                </div>
                <div className={clsx(css.trailing, activity && css.trailingActive)}>
                  <div className={css.standardControls} hidden={activity}>
                    {!hasInput || sessionId === undefined
                      ? null
                      : renderSlot("conversation.input.right", {
                          overflowActions: toolbarLayout.overflowActions,
                        })}
                    {sessionId === undefined ? (
                      pendingCreating ? (
                        <div
                          className={css.pendingControls}
                          role="status"
                          aria-live="polite"
                          data-new-session-loading=""
                        >
                          <span className={css.pendingModel}>
                            <StateDot state="ongoing" />
                            <span className={css.pendingModelLabel}>
                              {t("newSession.loadingModel")}
                            </span>
                          </span>
                          <span
                            className={css.pendingHarness}
                            role="img"
                            aria-label={t("newSession.loadingHarness")}
                            aria-busy="true"
                            title={t("newSession.loadingHarness")}
                          >
                            <StateDot state="ongoing" />
                          </span>
                        </div>
                      ) : null
                    ) : (
                      renderSlot("conversation.input.model", { locked: modelSeatLocked })
                    )}
                  </div>
                  {!hasInput || sessionId === undefined ? null : (
                    <div className={activity ? css.activityExpanded : css.activity}>
                      {renderSlot("conversation.input.activity", {
                        locked: locked || attachmentReplaceBlocked,
                        onActiveChange: setActivity,
                      })}
                    </div>
                  )}
                  <div className={css.submitSeat} data-toolbar-fixed="end">
                    {collapsible && !activity && (
                      <Tooltip portal label={t("input.collapse")} side="top" delayMs={500}>
                        <button
                          type="button"
                          className={css.collapse}
                          aria-label={t("input.collapse")}
                          aria-expanded={true}
                          onMouseDown={keepFocus}
                          onClick={onCollapseComposer}
                        >
                          <IconChevronDownOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                    )}
                    {interruptible && (
                      <Tooltip
                        portal
                        label={t("input.stop")}
                        shortcutKeys={stopKeys}
                        side="top"
                        delayMs={500}
                        disabled={stop === undefined}
                      >
                        <button
                          type="button"
                          className={css.primary}
                          aria-label={t("input.stop")}
                          disabled={stop === undefined}
                          onMouseDown={keepFocus}
                          onClick={onStop}
                        >
                          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
                            <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                          </svg>
                        </button>
                      </Tooltip>
                    )}
                    <Tooltip
                      portal
                      label={primaryStops ? t("input.stop") : primaryLabel}
                      shortcutKeys={primaryStops ? stopKeys : undefined}
                      side="top"
                      delayMs={500}
                      disabled={primaryDisabled}
                    >
                      <button
                        type="button"
                        className={css.primary}
                        data-primary-mode={
                          primaryStops ? "stop" : primaryResumes ? "resume" : "send"
                        }
                        aria-label={primaryLabel}
                        disabled={primaryDisabled}
                        onMouseDown={keepPrimaryFocus}
                        onClick={onPrimary}
                      >
                        <span className={css.primaryGlyphStack} aria-hidden="true">
                          <svg
                            className={clsx(css.primaryGlyph, css.primaryGlyphSend)}
                            viewBox="0 0 16 16"
                            width="14"
                            height="14"
                            aria-hidden="true"
                          >
                            <path
                              d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z"
                              fill="currentColor"
                            />
                          </svg>
                          <svg
                            className={clsx(css.primaryGlyph, css.primaryGlyphStop)}
                            viewBox="0 0 16 16"
                            width="14"
                            height="14"
                            aria-hidden="true"
                          >
                            <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                          </svg>
                          <svg
                            className={clsx(css.primaryGlyph, css.primaryGlyphResume)}
                            viewBox="0 0 16 16"
                            width="14"
                            height="14"
                            aria-hidden="true"
                          >
                            <path
                              d="M4.7 1.85a1 1 0 0 0-1.5.86v10.58a1 1 0 0 0 1.5.86l9.1-5.29a1 1 0 0 0 0-1.72z"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.6"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </span>
                      </button>
                    </Tooltip>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className={css.dock} data-composer-dock data-cx-region="composer-dock">
        {variant === "composer" && hasInput && sessionId !== undefined
          ? renderSlot("conversation.composer.dock", {})
          : null}
        {activity ? null : <ContextMeter useProjection={useProjection} t={t} />}
      </div>
    </div>
  );
});
