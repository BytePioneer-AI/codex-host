/** Group Chat bottom composer: name-first quick-pick bar, @all, inline unmentionedPolicy selector, and @name autocomplete. */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  composeAnnotatedMessage,
  GROUP_MEMBER_MENTION_ALL_TARGET,
  resolveGroupRoomMode,
  type GroupAttachment,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupsUpdateParams,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  hasCoarsePrimaryPointer,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  ResponseAnnotationTray,
  Tooltip,
  type MenuEntry,
  type ResponseAnnotationTrayItem,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  canUploadGroupAttachments,
  formatAttachmentBytes,
  isGroupAttachmentsEnabled,
} from "./api.ts";
import { canUseGroupWorkbenchMode } from "./derive.ts";
import {
  GroupComposerDraftStore,
  MAX_GROUP_COMPOSER_ATTACHMENTS,
  type GroupDraftAnnotation,
  type GroupPendingAttachment,
} from "./composer-drafts.ts";
import { MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { useImeGuard } from "./ime-guard.ts";
import { groupAnnotationTrayLabels } from "./locales.ts";
import {
  groupVoiceKey,
  type VoiceComposerActions,
  type VoiceInput,
  type VoiceInputState,
  type VoiceInsertionSpan,
} from "../voice-input.ts";
import {
  fallbackVoiceTranslate,
  isVoiceLive,
  VoiceComposerStrip,
  VoiceComposerTrigger,
  VoiceNoticePanel,
} from "../VoiceInput.tsx";
import {
  applyPendingReplyPolicy,
  createLatestPolicyQueue,
  deriveGroupComposerReplyTarget,
  resolveReplyPolicySelectionId,
  serializeMentionDraft,
  type ComposerMentionSpan,
  type LatestPolicyQueue,
  type MentionDraft,
  type PendingReplyPolicy,
} from "./reply-target.ts";
import css from "./GroupChatPage.module.css";

const IDLE_VOICE_STATE: VoiceInputState = Object.freeze({ phase: "idle", seconds: 0 });
const noopVoiceSubscribe = (): (() => void) => () => {};

export interface GroupComposerReplyFocusRequest {
  readonly roomId: string;
  readonly message: GroupMessage;
  readonly seq: number;
}

export interface GroupComposerSendPayload {
  readonly roomId?: string;
  readonly content: string;
  readonly attachments?: readonly GroupAttachment[];
  readonly replyToSeq?: number;
  readonly freshContext?: boolean;
  readonly targetMemberIds?: readonly string[];
}

export interface GroupComposerProps {
  readonly room: GroupRoom;
  readonly draftStore?: GroupComposerDraftStore | undefined;
  readonly leaderMemberId?: string | null | undefined;
  readonly focusedMember?: GroupMember | undefined;
  readonly replyTarget?: GroupMessage | null | undefined;
  readonly replyFocusRequest?: GroupComposerReplyFocusRequest | null | undefined;
  readonly runningCount?: number | undefined;
  readonly stoppingAll?: boolean | undefined;
  readonly onStopAll?: (() => void) | undefined;
  readonly onClearReply: () => void;
  readonly onRevealAnnotation?: ((annotation: GroupDraftAnnotation) => void) | undefined;
  readonly onSend: (payload: GroupComposerSendPayload) => Promise<void>;
  readonly onChangePolicy: (
    patch: Pick<GroupsUpdateParams, "unmentionedPolicy" | "unmentionedMemberId">,
  ) => Promise<void>;
  readonly voice?: VoiceInput | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

interface MentionMatch {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

function reconcileMentionSpans(
  prevText: string,
  nextText: string,
  spans: readonly ComposerMentionSpan[],
): ComposerMentionSpan[] {
  if (spans.length === 0) return [];
  if (prevText === nextText) return [...spans];
  let prefixLen = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (prefixLen < minLen && prevText[prefixLen] === nextText[prefixLen]) prefixLen++;
  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    prevText[prevText.length - 1 - suffixLen] === nextText[nextText.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }
  const prevEditEnd = prevText.length - suffixLen;
  const delta = nextText.length - prevText.length;
  const nextSpans: ComposerMentionSpan[] = [];
  for (const span of spans) {
    if (span.end <= prefixLen) {
      if (nextText.slice(span.start, span.end) === span.token) nextSpans.push(span);
    } else if (span.start >= prevEditEnd) {
      const start = span.start + delta;
      const end = span.end + delta;
      if (nextText.slice(start, end) === span.token) nextSpans.push({ ...span, start, end });
    }
  }
  return nextSpans;
}

/** Splice plain text (e.g. voice transcription) at an explicit range while preserving intact mention spans. */
export function spliceMentionDraft(
  draft: MentionDraft,
  start: number,
  end: number,
  insertedText: string,
): { readonly draft: MentionDraft; readonly nextCursor: number } {
  const safeStart = Math.max(0, Math.min(start, draft.text.length));
  const safeEnd = Math.max(safeStart, Math.min(end, draft.text.length));
  const nextText = `${draft.text.slice(0, safeStart)}${insertedText}${draft.text.slice(safeEnd)}`;
  const delta = insertedText.length - (safeEnd - safeStart);
  const nextSpans: ComposerMentionSpan[] = [];
  for (const span of draft.spans) {
    if (span.end <= safeStart) {
      if (nextText.slice(span.start, span.end) === span.token) nextSpans.push(span);
    } else if (span.start >= safeEnd) {
      const shiftedStart = span.start + delta;
      const shiftedEnd = span.end + delta;
      if (nextText.slice(shiftedStart, shiftedEnd) === span.token) {
        nextSpans.push({ ...span, start: shiftedStart, end: shiftedEnd });
      }
    }
  }
  return {
    draft: { text: nextText, spans: nextSpans },
    nextCursor: safeStart + insertedText.length,
  };
}

function insertMentionInDraft(
  draft: MentionDraft,
  replaceStart: number,
  replaceEnd: number,
  label: string,
  target: string,
  ensureLeadingSpace: boolean,
): { readonly draft: MentionDraft; readonly nextCursor: number } {
  const cleanLabel = label.trim().replace(/^@+/u, "");
  const token = `@${cleanLabel}`;
  const prefix = draft.text.slice(0, replaceStart);
  const suffix = draft.text.slice(replaceEnd);
  const leading = ensureLeadingSpace && prefix.length > 0 && !/\s$/u.test(prefix) ? " " : "";
  const inserted = `${leading}${token} `;
  const nextText = `${prefix}${inserted}${suffix}`;
  const delta = inserted.length - (replaceEnd - replaceStart);
  const tokenStart = replaceStart + leading.length;
  const nextSpans: ComposerMentionSpan[] = [];
  for (const span of draft.spans) {
    if (span.end <= replaceStart) nextSpans.push(span);
    else if (span.start >= replaceEnd) {
      nextSpans.push({ ...span, start: span.start + delta, end: span.end + delta });
    }
  }
  nextSpans.push({
    start: tokenStart,
    end: tokenStart + token.length,
    token,
    label: cleanLabel,
    target,
  });
  nextSpans.sort((a, b) => a.start - b.start);
  return {
    draft: { text: nextText, spans: nextSpans },
    nextCursor: replaceStart + inserted.length,
  };
}

/** Match active `@name` query at cursor (supports CJK prose without spaces, letters, digits, hyphens). */
function detectActiveMention(
  value: string,
  cursor: number,
  spans: readonly ComposerMentionSpan[],
): MentionMatch | null {
  if (spans.some((span) => cursor > span.start && cursor <= span.end)) return null;
  const before = value.slice(0, cursor);
  const match = /(^|[^A-Za-z0-9_+./@-])@([^\s@]*)$/u.exec(before);
  if (!match) return null;
  const query = match[2] ?? "";
  const start = cursor - query.length - 1;
  return { start, end: cursor, query: query.toLowerCase() };
}

function AtSignIcon({ size = 11 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm0 0v.75a1.75 1.75 0 0 0 3.5 0V8a6 6 0 1 0-2.46 4.84"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ImageUploadIcon({ size = 15 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="2"
        y="2.75"
        width="12"
        height="10.5"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <circle cx="5.75" cy="6.25" r="1.1" fill="currentColor" />
      <path
        d="M2.5 11.25 6 8l2.5 2.5 2-1.75 3 2.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PaperclipIcon({ size = 15 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M11.6 4.6 6.2 10a1.7 1.7 0 1 0 2.4 2.4l5.4-5.4a3.2 3.2 0 0 0-4.5-4.5L3.8 8.2a4.7 4.7 0 0 0 6.6 6.6l4.4-4.4"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FileChipIcon({ size = 14 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 2.25h5l3.25 3.25v8.25a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path d="M9 2.25v3.25h3.25" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
    </svg>
  );
}

export const GroupComposer = memo(function GroupComposer({
  room,
  draftStore,
  leaderMemberId,
  focusedMember,
  replyTarget = null,
  replyFocusRequest = null,
  runningCount = 0,
  stoppingAll = false,
  onStopAll,
  onClearReply,
  onRevealAnnotation,
  onSend,
  onChangePolicy,
  voice,
  voiceT,
  t,
}: GroupComposerProps): ReactNode {
  const effectiveLeaderMemberId =
    leaderMemberId === undefined ? room.leaderMemberId : (leaderMemberId ?? undefined);
  const fallbackDraftStoreRef = useRef<GroupComposerDraftStore | null>(null);
  if (draftStore === undefined && fallbackDraftStoreRef.current === null) {
    fallbackDraftStoreRef.current = new GroupComposerDraftStore({ persist: false });
  }
  const activeDraftStore = draftStore ?? fallbackDraftStoreRef.current!;
  const hasExternalDraftStore = draftStore !== undefined;
  const subscribeDraft = useCallback(
    (listener: () => void) => activeDraftStore.subscribe(room.roomId, listener),
    [activeDraftStore, room.roomId],
  );
  const getDraftSnapshot = useCallback(
    () => activeDraftStore.getSnapshot(room.roomId),
    [activeDraftStore, room.roomId],
  );
  const draftSnapshot = useSyncExternalStore(subscribeDraft, getDraftSnapshot, getDraftSnapshot);
  const draft = draftSnapshot.draft;
  const text = draft.text;
  const attachments = draftSnapshot.attachments;
  const annotations = draftSnapshot.annotations;
  const hoveredAnnotationId = draftSnapshot.hoveredAnnotationId;
  const sending = draftSnapshot.sending;
  const effectiveReplyTarget = hasExternalDraftStore ? draftSnapshot.replyTarget : replyTarget;
  const [dragging, setDragging] = useState(false);
  const [freshContext, setFreshContext] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [replyMenuOpen, setReplyMenuOpen] = useState(false);
  const [pendingPolicy, setPendingPolicy] = useState<PendingReplyPolicy | null>(null);
  const [mentionMatch, setMentionMatch] = useState<MentionMatch | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionPopoverRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imeGuard = useImeGuard(room.roomId);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const draftStoreRef = useRef(activeDraftStore);
  draftStoreRef.current = activeDraftStore;
  const hasExternalDraftStoreRef = useRef(hasExternalDraftStore);
  hasExternalDraftStoreRef.current = hasExternalDraftStore;
  const activeRoomRef = useRef(room.roomId);
  activeRoomRef.current = room.roomId;
  const roomRef = useRef(room);
  roomRef.current = room;
  const replyTargetRef = useRef(effectiveReplyTarget);
  replyTargetRef.current = effectiveReplyTarget;
  const mountedRef = useRef(true);
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const onClearReplyRef = useRef(onClearReply);
  onClearReplyRef.current = onClearReply;
  const prevRoomIdRef = useRef(room.roomId);
  const lastHandledReplySeqRef = useRef(0);
  const textareaHeightDirtyRef = useRef(false);
  const pendingReplyPrependRef = useRef<{
    readonly name: string;
    readonly targetId: string;
  } | null>(null);
  const pendingReplyFocusRef = useRef(false);
  const translateRef = useRef(t);
  translateRef.current = t;
  const policyQueueRef = useRef<LatestPolicyQueue | null>(null);
  policyQueueRef.current ??= createLatestPolicyQueue({
    onPendingChange: (next) => setPendingPolicy(next),
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setLocalError(translateRef.current("composer.policyUpdateFailed", { message: msg }));
    },
  });

  const updateDraft = useCallback(
    (
      next: MentionDraft | ((prev: MentionDraft) => MentionDraft),
      options?: { readonly clearError?: boolean },
    ): void => {
      draftStoreRef.current.updateDraft(activeRoomRef.current, next, options);
    },
    [],
  );

  const voiceKey = groupVoiceKey(room.roomId);
  const resolvedVoiceT = voiceT ?? fallbackVoiceTranslate;
  const subscribeVoice = useCallback(
    (listener: () => void) => (voice ? voice.subscribe(voiceKey, listener) : noopVoiceSubscribe()),
    [voice, voiceKey],
  );
  const getVoiceSnapshot = useCallback(
    () => (voice ? voice.getSnapshot(voiceKey) : IDLE_VOICE_STATE),
    [voice, voiceKey],
  );
  const voiceState = useSyncExternalStore(subscribeVoice, getVoiceSnapshot, getVoiceSnapshot);
  const voiceLive = voice !== undefined && isVoiceLive(voiceState);

  useEffect(() => {
    if (prevRoomIdRef.current === room.roomId) return;
    draftStoreRef.current.flushPersistence();
    prevRoomIdRef.current = room.roomId;
    pendingReplyPrependRef.current = null;
    pendingReplyFocusRef.current = false;
    if (textareaRef.current) textareaRef.current.style.height = "";
    textareaHeightDirtyRef.current = false;
    setDragging(false);
    setFreshContext(false);
    setMentionMatch(null);
    setReplyMenuOpen(false);
    policyQueueRef.current?.reset();
    setLocalError(null);
  }, [room.roomId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      policyQueueRef.current?.reset();
      draftStoreRef.current.flushPersistence();
      if (fallbackDraftStoreRef.current !== null) {
        fallbackDraftStoreRef.current.clearRoom(activeRoomRef.current);
      }
    };
  }, []);

  const isWorkbench = resolveGroupRoomMode(room) === "workbench";
  const activeMembers = useMemo<GroupMember[]>(
    () => room.members.filter((m) => m.status === "active"),
    [room.members],
  );
  const memberById = useMemo(
    () => new Map(room.members.map((m) => [m.memberId, m])),
    [room.members],
  );
  const memberByIdRef = useRef(memberById);
  memberByIdRef.current = memberById;
  const displayRoom = useMemo(
    () => applyPendingReplyPolicy(room, pendingPolicy),
    [room, pendingPolicy],
  );
  const allToken = t("composer.all");
  const allLabel = allToken.replace(/^@/u, "");
  const activeFocusedMember =
    focusedMember !== undefined && focusedMember.status === "active" ? focusedMember : undefined;
  const content = useMemo(() => serializeMentionDraft(draft, room.members), [draft, room.members]);
  const derivedReply = useMemo(
    () => deriveGroupComposerReplyTarget({ room: displayRoom, content }),
    [displayRoom, content],
  );
  const effectiveReply = useMemo(() => {
    if (activeFocusedMember !== undefined && derivedReply.source !== "explicit") {
      return {
        kind: "members" as const,
        source: "default" as const,
        members: [activeFocusedMember],
      };
    }
    return derivedReply;
  }, [activeFocusedMember, derivedReply]);
  const lastSpeaker = activeMembers.find((member) => member.memberId === room.lastSpeakerMemberId);

  const applyReplyMention = (name: string, targetId: string, baseText?: string): void => {
    updateDraft((prev) => {
      const synced =
        baseText !== undefined && baseText !== prev.text
          ? { text: baseText, spans: reconcileMentionSpans(prev.text, baseText, prev.spans) }
          : prev;
      if (synced.spans.some((span) => span.target === targetId)) return synced;
      return insertMentionInDraft(synced, 0, 0, name, targetId, false).draft;
    });
  };

  const scheduleReplyFocus = (): void => {
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el && !imeGuard.isActiveComposition()) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  };

  const syncTextareaHeight = (
    el: HTMLTextAreaElement,
    currentText: string,
    allowShrink: boolean,
  ): void => {
    if (currentText === "" && !textareaHeightDirtyRef.current) return;
    if (currentText === "") {
      textareaHeightDirtyRef.current = false;
      el.style.height = "";
      return;
    }
    textareaHeightDirtyRef.current = true;
    if (allowShrink) {
      el.style.height = "auto";
      el.style.height = `${Math.min(168, Math.max(36, el.scrollHeight))}px`;
      return;
    }
    const nextHeight = Math.min(168, Math.max(36, el.scrollHeight));
    if (nextHeight > el.clientHeight) {
      el.style.height = `${nextHeight}px`;
    }
  };

  // Auto-prepend `@displayName ` mention span when user clicks Reply on an agent message.
  // Reads memberById via ref so background room.members refreshes never re-trigger focus/selection
  // jumps, ignores restored reply targets on room switch, and defers controlled value mutations
  // until compositionend if IME composition is active.
  useEffect(() => {
    if (effectiveReplyTarget === null) {
      pendingReplyPrependRef.current = null;
      pendingReplyFocusRef.current = false;
      return;
    }
    let triggerMessage: GroupMessage | null = null;
    if (hasExternalDraftStore) {
      if (
        replyFocusRequest === null ||
        replyFocusRequest.roomId !== room.roomId ||
        replyFocusRequest.seq === lastHandledReplySeqRef.current
      ) {
        return;
      }
      lastHandledReplySeqRef.current = replyFocusRequest.seq;
      triggerMessage = replyFocusRequest.message;
    } else {
      triggerMessage = effectiveReplyTarget;
    }
    const targetMember =
      triggerMessage.senderMemberId !== undefined
        ? memberByIdRef.current.get(triggerMessage.senderMemberId)
        : undefined;
    const name = targetMember?.displayName ?? triggerMessage.senderName;
    const targetId = targetMember?.memberId ?? triggerMessage.senderMemberId;
    if (imeGuard.isActiveComposition()) {
      pendingReplyPrependRef.current = name && targetId ? { name, targetId } : null;
      pendingReplyFocusRef.current = true;
      return;
    }
    pendingReplyPrependRef.current = null;
    pendingReplyFocusRef.current = false;
    if (name && targetId) {
      applyReplyMention(name, targetId);
    }
    scheduleReplyFocus();
  }, [effectiveReplyTarget, hasExternalDraftStore, replyFocusRequest, room.roomId, imeGuard]);

  // Auto-resize textarea height cleanly without forcing layout on an empty mount or collapsing
  // `height: auto` mid-composition.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    syncTextareaHeight(el, text, !imeGuard.isActiveComposition());
  }, [text, imeGuard]);

  const mentionCandidates = useMemo(() => {
    if (!mentionMatch) return [];
    const q = mentionMatch.query;
    const items: Array<
      | { readonly kind: "all"; readonly label: string; readonly target: string }
      | {
          readonly kind: "member";
          readonly member: GroupMember;
          readonly label: string;
          readonly target: string;
        }
    > = [];
    if (
      !isWorkbench &&
      activeMembers.length > 0 &&
      (q === "" ||
        "all".startsWith(q) ||
        "所有人".includes(q) ||
        allLabel.toLowerCase().includes(q))
    ) {
      items.push({ kind: "all", label: allLabel, target: GROUP_MEMBER_MENTION_ALL_TARGET });
    }
    for (const member of activeMembers) {
      if (q === "" || member.displayName.toLowerCase().includes(q)) {
        items.push({
          kind: "member",
          member,
          label: member.displayName,
          target: member.memberId,
        });
      }
    }
    return items;
  }, [activeMembers, isWorkbench, mentionMatch, allLabel]);

  const activeMentionIndex =
    mentionCandidates.length === 0 ? 0 : Math.min(mentionIndex, mentionCandidates.length - 1);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionMatch?.query]);

  // Focus stays in the textarea (combobox pattern), so the browser never
  // scrolls the active option into view on keyboard moves — do it here.
  useEffect(() => {
    if (mentionMatch === null || mentionCandidates.length === 0) return;
    mentionPopoverRef.current
      ?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [mentionMatch, activeMentionIndex, mentionCandidates.length]);

  const insertMention = (label: string, target: string): void => {
    if (sending) return;
    const el = textareaRef.current;
    if (!el) {
      updateDraft(
        (prev) =>
          insertMentionInDraft(prev, prev.text.length, prev.text.length, label, target, true).draft,
      );
      return;
    }
    const start = el.selectionStart ?? draft.text.length;
    const end = el.selectionEnd ?? draft.text.length;
    const { draft: nextDraft, nextCursor } = insertMentionInDraft(
      draft,
      start,
      end,
      label,
      target,
      true,
    );
    updateDraft(nextDraft);
    setMentionMatch(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const applyMentionChoice = (label: string, target: string): void => {
    if (sending || !mentionMatch) return;
    const { draft: nextDraft, nextCursor } = insertMentionInDraft(
      draft,
      mentionMatch.start,
      mentionMatch.end,
      label,
      target,
      false,
    );
    updateDraft(nextDraft);
    setMentionMatch(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const attachmentsSupported = canUploadGroupAttachments(room);

  const enqueueFiles = (fileList: readonly File[]): void => {
    if (fileList.length === 0 || draftStoreRef.current.getSnapshot(activeRoomRef.current).sending) {
      return;
    }
    if (!attachmentsSupported) {
      if (room.remote !== undefined && isGroupAttachmentsEnabled()) {
        setLocalError(t("composer.remoteAttachmentsUnsupported"));
      }
      return;
    }
    setLocalError(null);
    const { limitExceeded } = draftStoreRef.current.enqueueFiles(activeRoomRef.current, fileList);
    if (limitExceeded) {
      setLocalError(t("composer.attachmentLimit", { max: String(MAX_GROUP_COMPOSER_ATTACHMENTS) }));
    }
  };

  const removeAttachment = (id: string): void => {
    setLocalError(null);
    draftStoreRef.current.removeAttachment(activeRoomRef.current, id);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const selectedFiles = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    enqueueFiles(selectedFiles);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const pastedFiles: File[] = [];
    for (const item of Array.from(event.clipboardData.items)) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length === 0) return;
    event.preventDefault();
    enqueueFiles(pastedFiles);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    if (attachmentsSupported && !dragging) setDragging(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    setDragging(false);
    const dropped = Array.from(event.dataTransfer.files);
    if (dropped.length === 0) return;
    event.preventDefault();
    enqueueFiles(dropped);
  };

  const failedAttachment = attachments.find((item) => item.status === "error");
  const composerError = failedAttachment
    ? t("composer.uploadFailed", {
        name: failedAttachment.name,
        message: failedAttachment.error ?? "",
      })
    : (draftSnapshot.sendError ?? localError);
  const annotationTrayLabels = useMemo(() => groupAnnotationTrayLabels(t), [t]);
  const annotationTrayItems = useMemo<readonly ResponseAnnotationTrayItem[]>(
    () =>
      annotations.map((item) => ({
        id: item.id,
        text: item.text,
        ...(item.annotation === undefined ? {} : { annotation: item.annotation }),
        ...(item.from === undefined ? {} : { from: item.from }),
        ...(item.seq === undefined ? {} : { seq: item.seq }),
        canReveal: item.anchor !== undefined || item.seq !== undefined,
      })),
    [annotations],
  );
  const readyAttachments = attachments
    .filter(
      (item): item is GroupPendingAttachment & { readonly uploaded: GroupAttachment } =>
        item.status === "ready" && item.uploaded !== undefined,
    )
    .map((item) => item.uploaded);
  const hasDraft = text.trim().length > 0 || attachments.length > 0 || annotations.length > 0;
  const canSend =
    !sending &&
    readyAttachments.length === attachments.length &&
    (text.trim().length > 0 || readyAttachments.length > 0 || annotations.length > 0);
  const showStopAll = onStopAll !== undefined && runningCount > 0 && !hasDraft && !sending;
  const stopAllLabel = stoppingAll
    ? t("composer.stopping")
    : runningCount > 1
      ? t("composer.stopAll", { count: String(runningCount) })
      : t("composer.stop");
  const primaryLabel = showStopAll
    ? stopAllLabel
    : sending
      ? t("composer.sending")
      : t("composer.send");
  const primaryDisabled = showStopAll ? stoppingAll : !canSend;

  const workbenchFreshSupported = isWorkbench && canUseGroupWorkbenchMode(room);
  const singleFreshTarget =
    effectiveReply.kind === "members" && effectiveReply.members.length === 1
      ? effectiveReply.members[0]!
      : null;

  useEffect(() => {
    if (singleFreshTarget === null && freshContext) {
      setFreshContext(false);
    }
  }, [singleFreshTarget, freshContext]);

  const freshContextRef = useRef(freshContext);
  freshContextRef.current = freshContext;
  const workbenchFreshSupportedRef = useRef(workbenchFreshSupported);
  workbenchFreshSupportedRef.current = workbenchFreshSupported;
  const activeFocusedMemberRef = useRef(activeFocusedMember);
  activeFocusedMemberRef.current = activeFocusedMember;
  const displayRoomRef = useRef(displayRoom);
  displayRoomRef.current = displayRoom;

  const handleSend = useCallback(
    async (explicitRoomId?: string, explicitMembers?: readonly GroupMember[]): Promise<void> => {
      const targetRoomId = explicitRoomId ?? activeRoomRef.current;
      const targetMembers = explicitMembers ?? roomRef.current.members;
      const store = draftStoreRef.current;
      const snapshot = store.getSnapshot(targetRoomId);
      if (snapshot.sending) return;
      const currentAttachments = snapshot.attachments;
      const currentReadyAttachments = currentAttachments
        .filter(
          (item): item is GroupPendingAttachment & { readonly uploaded: GroupAttachment } =>
            item.status === "ready" && item.uploaded !== undefined,
        )
        .map((item) => item.uploaded);
      if (currentReadyAttachments.length !== currentAttachments.length) return;
      const currentDraft = snapshot.draft;
      const currentAnnotations = snapshot.annotations;
      if (
        currentDraft.text.trim().length === 0 &&
        currentReadyAttachments.length === 0 &&
        currentAnnotations.length === 0
      )
        return;
      const bodyContent = serializeMentionDraft(currentDraft, targetMembers);
      const currentContent =
        currentAnnotations.length > 0
          ? composeAnnotatedMessage(
              currentAnnotations.map(
                ({ text: selected, annotation, from, seq }): ResponseAnnotation => ({
                  text: selected,
                  ...(annotation === undefined ? {} : { annotation }),
                  ...(from === undefined ? {} : { from }),
                  ...(seq === undefined ? {} : { seq }),
                }),
              ),
              bodyContent,
            )
          : bodyContent;
      const currentReplyTarget = hasExternalDraftStoreRef.current
        ? snapshot.replyTarget
        : replyTargetRef.current;
      const isCurrentRoom = targetRoomId === activeRoomRef.current;
      let useFresh = false;
      let explicitTargetIds: readonly string[] | undefined;
      if (isCurrentRoom) {
        const currentDerived = deriveGroupComposerReplyTarget({
          room: displayRoomRef.current,
          content: bodyContent,
        });
        const currentFocused = activeFocusedMemberRef.current;
        const focusedOverrideApplies =
          currentFocused !== undefined && currentDerived.source !== "explicit";
        const currentEffective = focusedOverrideApplies
          ? {
              kind: "members" as const,
              source: "default" as const,
              members: [currentFocused],
            }
          : currentDerived;
        const currentFreshTarget =
          currentEffective.kind === "members" && currentEffective.members.length === 1
            ? currentEffective.members[0]!
            : null;
        useFresh =
          workbenchFreshSupportedRef.current &&
          freshContextRef.current &&
          currentFreshTarget !== null;
        const focusedOverrideTargetIds = focusedOverrideApplies
          ? [currentFocused.memberId]
          : undefined;
        explicitTargetIds = useFresh ? [currentFreshTarget.memberId] : focusedOverrideTargetIds;
      }
      if (!store.beginSend(targetRoomId)) return;
      if (mountedRef.current && activeRoomRef.current === targetRoomId) {
        setLocalError(null);
      }
      try {
        await onSendRef.current({
          roomId: targetRoomId,
          content: currentContent,
          ...(currentReadyAttachments.length > 0 ? { attachments: currentReadyAttachments } : {}),
          ...(currentReplyTarget ? { replyToSeq: currentReplyTarget.seq } : {}),
          ...(useFresh ? { freshContext: true } : {}),
          ...(explicitTargetIds ? { targetMemberIds: explicitTargetIds } : {}),
        });
        store.finishSendSuccess(targetRoomId);
        if (mountedRef.current && activeRoomRef.current === targetRoomId) {
          setFreshContext(false);
          setMentionMatch(null);
          onClearReplyRef.current();
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        store.finishSendFailure(
          targetRoomId,
          translateRef.current("composer.postFailed", { message: msg }),
        );
      }
    },
    [],
  );

  const voiceActions = useMemo<VoiceComposerActions>(() => {
    const targetRoomId = room.roomId;
    const targetMembers = room.members;
    return {
      captureInsertion: (placement) => {
        const snap = draftStoreRef.current.getSnapshot(targetRoomId);
        const len = snap.draft.text.length;
        if (placement === "end") {
          return { start: len, end: len, draftRev: snap.draftRev };
        }
        const el = activeRoomRef.current === targetRoomId ? textareaRef.current : null;
        const start = el?.selectionStart ?? len;
        const end = el?.selectionEnd ?? len;
        return { start, end, draftRev: snap.draftRev };
      },
      insertText: (insertedText: string, span: VoiceInsertionSpan) => {
        let nextCursor = 0;
        const applied = draftStoreRef.current.updateDraftIfRev(
          targetRoomId,
          span.draftRev,
          (prev) => {
            const spliced = spliceMentionDraft(prev, span.start, span.end, insertedText);
            nextCursor = spliced.nextCursor;
            return spliced.draft;
          },
          { clearError: true },
        );
        if (!applied) return false;
        if (mountedRef.current && activeRoomRef.current === targetRoomId) {
          setLocalError(null);
          setMentionMatch(null);
          const el = textareaRef.current;
          if (el && typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => {
              if (!mountedRef.current || activeRoomRef.current !== targetRoomId) return;
              if (document.activeElement === el) {
                el.setSelectionRange(nextCursor, nextCursor);
              }
            });
          }
        }
        return true;
      },
      persistDraft: () => {
        draftStoreRef.current.flushPersistence();
      },
      submit: () => {
        void handleSend(targetRoomId, targetMembers);
      },
    };
  }, [room.roomId, room.members, handleSend]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (imeGuard.isComposing(event)) return;

    if (event.key === "Enter") {
      if (event.shiftKey) return;
      const sendShortcut = event.ctrlKey || event.metaKey;
      if (!sendShortcut && hasCoarsePrimaryPointer()) return;
      if (sendShortcut || mentionCandidates.length === 0) {
        event.preventDefault();
        void handleSend();
        return;
      }
    }

    if (mentionMatch !== null && mentionCandidates.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex(
          (i) => (Math.min(i, mentionCandidates.length - 1) + 1) % mentionCandidates.length,
        );
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex(
          (i) =>
            (Math.min(i, mentionCandidates.length - 1) - 1 + mentionCandidates.length) %
            mentionCandidates.length,
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const choice = mentionCandidates[activeMentionIndex] ?? mentionCandidates[0];
        if (choice) applyMentionChoice(choice.label, choice.target);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionMatch(null);
        return;
      }
    }

    if (event.key === "Backspace") {
      const el = event.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      if (start !== null && end !== null && start === end) {
        const hit = draft.spans.find((span) => span.end === start);
        if (hit) {
          event.preventDefault();
          const nextText = `${draft.text.slice(0, hit.start)}${draft.text.slice(hit.end)}`;
          const nextSpans = reconcileMentionSpans(draft.text, nextText, draft.spans);
          updateDraft({ text: nextText, spans: nextSpans });
          setMentionMatch(detectActiveMention(nextText, hit.start, nextSpans));
          requestAnimationFrame(() => {
            el.setSelectionRange(hit.start, hit.start);
          });
          return;
        }
      }
    }
  };

  const replyTargetSender =
    effectiveReplyTarget === null
      ? ""
      : ((effectiveReplyTarget.senderMemberId !== undefined
          ? memberById.get(effectiveReplyTarget.senderMemberId)?.displayName
          : undefined) ??
        effectiveReplyTarget.senderName ??
        t("timeline.you"));

  const replyTriggerLabel =
    effectiveReply.kind === "all"
      ? t("composer.replyAll")
      : effectiveReply.kind === "members"
        ? effectiveReply.members.length === 1
          ? effectiveReply.members[0]!.displayName
          : t("composer.replyMultiple", {
              name: effectiveReply.members[0]!.displayName,
              count: String(effectiveReply.members.length),
              others: String(effectiveReply.members.length - 1),
            })
        : t("composer.replyNone");
  const replyTriggerTooltip =
    effectiveReply.kind === "all"
      ? t("composer.replyTooltipAll", { count: String(effectiveReply.members.length) })
      : effectiveReply.kind === "members"
        ? t("composer.replyTooltipMembers", {
            names: effectiveReply.members
              .map((member) => member.displayName)
              .join(t("timeline.nameSeparator")),
          })
        : effectiveReply.reason === "no_last_speaker"
          ? t("composer.replyTooltipNoLastSpeaker")
          : effectiveReply.reason === "removed_mention"
            ? t("composer.replyTooltipRemovedMention")
            : effectiveReply.reason === "muted_mention"
              ? t("composer.replyTooltipMutedMention")
              : effectiveReply.reason === "muted_default_member"
                ? t("composer.replyTooltipMutedDefaultMember")
                : t("composer.replyTooltipNone");

  const replyPolicies = ["none", "last_speaker", "all"] as const;
  const pinnedMember =
    displayRoom.unmentionedMemberId !== undefined
      ? memberById.get(displayRoom.unmentionedMemberId)
      : undefined;
  const replyMenuMembers =
    pinnedMember?.status === "muted" ? [...activeMembers, pinnedMember] : activeMembers;
  const replyMenuItems: MenuEntry[] = [
    ...(replyMenuMembers.length > 0
      ? [
          {
            type: "label" as const,
            id: "member-label",
            text: t("composer.replyMenuMemberSection"),
          },
          ...replyMenuMembers.map((member) => ({
            id: `member:${member.memberId}`,
            label: (
              <span className={css.replyMenuRow}>
                <MemberAvatar member={member} size={16} />
                <span className={css.replyMenuText}>
                  {member.status === "muted"
                    ? `${member.displayName} · ${t("member.status.muted")}`
                    : member.displayName}
                </span>
                {effectiveLeaderMemberId === member.memberId && (
                  <span className={css.leaderBadge}>{t("member.leaderBadge")}</span>
                )}
              </span>
            ),
          })),
          { type: "separator" as const, id: "sep:policy" },
        ]
      : []),
    { type: "label", id: "policy-label", text: t("composer.replyMenuDefaultSection") },
    ...replyPolicies.map((policy) => ({
      id: `policy:${policy}`,
      label:
        policy === "last_speaker" && lastSpeaker !== undefined
          ? t("composer.replyMenuLastSpeaker", { name: lastSpeaker.displayName })
          : t(`settings.unmentioned.${policy}`),
    })),
  ];

  const savedPolicyId = resolveReplyPolicySelectionId(room);
  const replyMenuSelectedId = pendingPolicy?.id ?? savedPolicyId;

  const handleReplyMenuSelect = (id: string): void => {
    setReplyMenuOpen(false);
    setLocalError(null);
    policyQueueRef.current?.select(id, savedPolicyId, onChangePolicy);
  };

  return (
    <div className={css.composerDock}>
      <div className={css.composerInner}>
        {/* @ Name Autocomplete Floating Glass Popover */}
        {mentionMatch !== null && (
          <div ref={mentionPopoverRef} className={css.mentionPopover} role="listbox">
            {mentionCandidates.length === 0 ? (
              <div
                style={{
                  padding: "8px 10px",
                  fontSize: 12,
                  color: "var(--dsw-alias-label-tertiary)",
                }}
              >
                {t("composer.mentionEmpty")}
              </div>
            ) : (
              mentionCandidates.map((item, idx) => (
                <div
                  key={item.kind === "all" ? "__all__" : item.member.memberId}
                  className={
                    item.kind === "all" && mentionCandidates.length > 1
                      ? css.mentionAllGroup
                      : undefined
                  }
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={idx === activeMentionIndex}
                    style={
                      item.kind === "member"
                        ? ({
                            ["--member-accent" as string]: resolveMemberAccent(item.member),
                          } as CSSProperties)
                        : undefined
                    }
                    className={clsx(
                      css.mentionOption,
                      item.kind === "all" && css.mentionOptionAll,
                      idx === activeMentionIndex && css.mentionOptionActive,
                    )}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyMentionChoice(item.label, item.target);
                    }}
                  >
                    {item.kind === "member" ? (
                      <>
                        <MemberAvatar member={item.member} size={18} />
                        <span className={css.mentionName}>{item.member.displayName}</span>
                        {effectiveLeaderMemberId === item.member.memberId && (
                          <span className={css.leaderBadge}>{t("member.leaderBadge")}</span>
                        )}
                      </>
                    ) : (
                      <>
                        <span className={css.mentionAllBadge} aria-hidden="true">
                          <AtSignIcon size={11} />
                        </span>
                        <span className={css.mentionName}>{allLabel}</span>
                        <span className={css.mentionAllCount}>
                          {t("row.members", { count: String(activeMembers.length) })}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              ))
            )}
          </div>
        )}

        {/* Restrained quick-pick @member strip above native composer card */}
        {activeMembers.length > 0 && (
          <div className={css.quickBar}>
            <div className={css.quickChips}>
              {!isWorkbench && (
                <>
                  <button
                    type="button"
                    className={clsx(css.quickChip, css.quickChipAll)}
                    disabled={sending}
                    onClick={() => insertMention(allLabel, GROUP_MEMBER_MENTION_ALL_TARGET)}
                  >
                    <span className={css.quickChipAllBadge} aria-hidden="true">
                      <AtSignIcon size={10} />
                    </span>
                    <span>{allLabel}</span>
                  </button>
                  <span className={css.quickDivider} aria-hidden="true" />
                </>
              )}
              {activeMembers.map((member) => {
                const isLeader = effectiveLeaderMemberId === member.memberId;
                return (
                  <button
                    key={member.memberId}
                    type="button"
                    className={clsx(css.quickChip, isLeader && css.quickChipLeader)}
                    disabled={sending}
                    data-group-quick-member={member.memberId}
                    onClick={() => insertMention(member.displayName, member.memberId)}
                  >
                    <MemberAvatar member={member} size={16} />
                    <span>{member.displayName}</span>
                    {isLeader && (
                      <span
                        className={css.leaderBadge}
                        data-group-composer-leader-badge={member.memberId}
                      >
                        {t("member.leaderBadge")}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div
          className={clsx(css.composerBox, dragging && css.composerBoxDragging)}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={handleFileInputChange}
          />
          <input ref={fileInputRef} type="file" multiple hidden onChange={handleFileInputChange} />
          {voice !== undefined && (
            <div className={css.voiceNoticeWrap}>
              <VoiceNoticePanel voice={voice} sessionId={voiceKey} t={resolvedVoiceT} />
            </div>
          )}
          {effectiveReplyTarget !== null && (
            <div className={css.replyBar}>
              <span className={css.replyBarText}>
                {t("timeline.replyingTo", {
                  seq: String(effectiveReplyTarget.seq),
                  sender: replyTargetSender,
                })}
              </span>
              <button
                type="button"
                className={css.replyCancelBtn}
                aria-label={t("composer.replyCancel")}
                onClick={() => {
                  draftStoreRef.current.setReplyTarget(activeRoomRef.current, null);
                  onClearReply();
                }}
              >
                <IconCloseOutlineRegular size={12} />
              </button>
            </div>
          )}

          {annotationTrayItems.length > 0 && (
            <div className={css.annotationTrayWrap}>
              <ResponseAnnotationTray
                annotations={annotationTrayItems}
                hoveredId={hoveredAnnotationId ?? undefined}
                disabled={sending}
                labels={annotationTrayLabels}
                onHover={(id) => {
                  draftStoreRef.current.setHoveredAnnotation(activeRoomRef.current, id);
                }}
                onReveal={
                  onRevealAnnotation === undefined
                    ? undefined
                    : (id) => {
                        const target = draftStoreRef.current
                          .getSnapshot(activeRoomRef.current)
                          .annotations.find((item) => item.id === id);
                        if (target !== undefined) onRevealAnnotation(target);
                      }
                }
                onUpdate={(id, comment) => {
                  draftStoreRef.current.updateAnnotation(activeRoomRef.current, id, comment);
                }}
                onRemove={(id) => {
                  draftStoreRef.current.removeAnnotation(activeRoomRef.current, id);
                }}
                onClearAll={() => {
                  draftStoreRef.current.clearAnnotations(activeRoomRef.current);
                }}
              />
            </div>
          )}

          {attachments.length > 0 && (
            <div className={css.attachmentDraftStrip}>
              {attachments.map((item) =>
                item.isImage && item.previewUrl ? (
                  <div
                    key={item.id}
                    className={clsx(
                      css.attachmentThumbWrap,
                      item.status === "uploading" && css.attachmentPending,
                      item.status === "error" && css.attachmentError,
                    )}
                    title={item.error ?? item.name}
                  >
                    <img src={item.previewUrl} alt={item.name} className={css.attachmentThumb} />
                    <button
                      type="button"
                      className={css.attachmentRemoveBtn}
                      aria-label={t("composer.removeAttachment", { name: item.name })}
                      onClick={() => removeAttachment(item.id)}
                    >
                      <IconCloseOutlineRegular size={10} />
                    </button>
                  </div>
                ) : (
                  <div
                    key={item.id}
                    className={clsx(
                      css.attachmentFileChip,
                      item.status === "uploading" && css.attachmentPending,
                      item.status === "error" && css.attachmentError,
                    )}
                    title={item.error ?? item.name}
                  >
                    <FileChipIcon size={13} />
                    <span className={css.attachmentFileName}>{item.name}</span>
                    <span className={css.attachmentFileSize}>
                      {item.status === "uploading"
                        ? t("composer.uploading")
                        : formatAttachmentBytes(item.bytes)}
                    </span>
                    <button
                      type="button"
                      className={css.attachmentFileRemove}
                      aria-label={t("composer.removeAttachment", { name: item.name })}
                      onClick={() => removeAttachment(item.id)}
                    >
                      <IconCloseOutlineRegular size={11} />
                    </button>
                  </div>
                ),
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            className={css.textarea}
            placeholder={
              activeFocusedMember !== undefined
                ? t("workbench.composerFocusedPlaceholder", {
                    name: activeFocusedMember.displayName,
                  })
                : t(isWorkbench ? "workbench.composerPlaceholder" : "composer.placeholder")
            }
            value={text}
            disabled={sending}
            onPaste={handlePaste}
            onChange={(e) => {
              const nextVal = e.target.value;
              const nextSpans = reconcileMentionSpans(draft.text, nextVal, draft.spans);
              updateDraft({ text: nextVal, spans: nextSpans }, { clearError: true });
              setLocalError(null);
              if (!imeGuard.isActiveComposition()) {
                setMentionMatch(
                  detectActiveMention(
                    nextVal,
                    e.target.selectionStart ?? nextVal.length,
                    nextSpans,
                  ),
                );
              }
            }}
            onClick={(e) => {
              const target = e.currentTarget;
              setMentionMatch(
                detectActiveMention(
                  target.value,
                  target.selectionStart ?? target.value.length,
                  draft.spans,
                ),
              );
            }}
            onCompositionStart={imeGuard.onCompositionStart}
            onCompositionEnd={(e) => {
              imeGuard.onCompositionEnd();
              const target = e.currentTarget;
              const committedVal = target.value;
              const pendingReply = pendingReplyPrependRef.current;
              const shouldFocusReply = pendingReplyFocusRef.current;
              pendingReplyPrependRef.current = null;
              pendingReplyFocusRef.current = false;
              if (pendingReply !== null) {
                applyReplyMention(pendingReply.name, pendingReply.targetId, committedVal);
                setMentionMatch(null);
              } else {
                const nextSpans = reconcileMentionSpans(draft.text, committedVal, draft.spans);
                if (committedVal !== draft.text) {
                  updateDraft({ text: committedVal, spans: nextSpans });
                }
                setMentionMatch(
                  detectActiveMention(
                    committedVal,
                    target.selectionStart ?? committedVal.length,
                    nextSpans,
                  ),
                );
              }
              syncTextareaHeight(target, committedVal, true);
              if (shouldFocusReply) {
                scheduleReplyFocus();
              }
            }}
            onBlur={() => {
              imeGuard.onBlur();
              const pendingReply = pendingReplyPrependRef.current;
              pendingReplyPrependRef.current = null;
              pendingReplyFocusRef.current = false;
              if (pendingReply !== null) {
                applyReplyMention(pendingReply.name, pendingReply.targetId);
              }
            }}
            onKeyDown={handleKeyDown}
          />

          <div className={css.composerToolbar}>
            {!voiceLive && (
              <div className={css.composerToolbarLeft}>
                {attachmentsSupported && (
                  <>
                    <Tooltip label={t("composer.attachImage")} side="top">
                      <button
                        type="button"
                        className={css.attachBtn}
                        aria-label={t("composer.attachImage")}
                        disabled={sending || attachments.length >= MAX_GROUP_COMPOSER_ATTACHMENTS}
                        onClick={() => imageInputRef.current?.click()}
                      >
                        <ImageUploadIcon size={15} />
                      </button>
                    </Tooltip>

                    <Tooltip label={t("composer.attach")} side="top">
                      <button
                        type="button"
                        className={css.attachBtn}
                        aria-label={t("composer.attach")}
                        disabled={sending || attachments.length >= MAX_GROUP_COMPOSER_ATTACHMENTS}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <PaperclipIcon size={15} />
                      </button>
                    </Tooltip>
                  </>
                )}

                <Menu
                  open={replyMenuOpen}
                  onClose={() => setReplyMenuOpen(false)}
                  align="start"
                  side="top"
                  dense
                  portal
                  className={css.replyMenuAnchor}
                  listClassName={css.replyMenu}
                  items={replyMenuItems}
                  selectedId={replyMenuSelectedId}
                  onSelect={handleReplyMenuSelect}
                  anchor={
                    <button
                      type="button"
                      className={clsx(
                        css.replyTrigger,
                        effectiveReply.kind === "members" && css.replyTriggerTargeted,
                        effectiveReply.kind === "all" && css.replyTriggerAll,
                      )}
                      title={replyTriggerTooltip}
                      aria-label={`${t("composer.replyPrefix")} ${replyTriggerLabel}`}
                      aria-expanded={replyMenuOpen}
                      onClick={() => setReplyMenuOpen((v) => !v)}
                    >
                      {effectiveReply.kind === "members" &&
                        effectiveReply.members[0] !== undefined && (
                          <MemberAvatar
                            member={effectiveReply.members[0]}
                            size={16}
                            className={css.replyTriggerAvatar}
                          />
                        )}
                      {effectiveReply.kind === "all" && (
                        <span className={css.replyTriggerAllBadge} aria-hidden="true">
                          <AtSignIcon size={10} />
                        </span>
                      )}
                      <span className={css.replyTriggerPrefix}>{t("composer.replyPrefix")}</span>
                      <span className={css.replyTriggerValue}>{replyTriggerLabel}</span>
                      <IconChevronDownOutlineRegular
                        size={11}
                        className={css.replyTriggerChevron}
                      />
                    </button>
                  }
                />

                {workbenchFreshSupported && (
                  <Tooltip
                    label={t(
                      singleFreshTarget !== null
                        ? "workbench.seatFreshContextTooltip"
                        : "workbench.seatFreshContextNeedSingle",
                    )}
                    side="top"
                  >
                    <button
                      type="button"
                      className={clsx(
                        css.freshContextBtn,
                        freshContext && singleFreshTarget !== null && css.freshContextBtnActive,
                      )}
                      aria-pressed={freshContext && singleFreshTarget !== null}
                      disabled={sending || singleFreshTarget === null}
                      data-group-composer-fresh=""
                      onClick={() => setFreshContext((prev) => !prev)}
                    >
                      <svg
                        width={12}
                        height={12}
                        viewBox="0 0 16 16"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M13 8a5 5 0 1 1-1.46-3.54M13 3.25v2.75h-2.75"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                      <span>{t("workbench.seatFreshContext")}</span>
                    </button>
                  </Tooltip>
                )}
              </div>
            )}

            {voice !== undefined && voiceLive && (
              <div className={css.voiceStripWrap}>
                <VoiceComposerStrip
                  voice={voice}
                  targetId={voiceKey}
                  locked={sending}
                  t={resolvedVoiceT}
                />
              </div>
            )}

            <div className={css.composerToolbarRight}>
              {voice !== undefined && (
                <VoiceComposerTrigger
                  voice={voice}
                  targetId={voiceKey}
                  actions={voiceActions}
                  locked={sending}
                  stacked
                  t={resolvedVoiceT}
                />
              )}

              <Tooltip
                label={voiceLive ? resolvedVoiceT("voice.send") : primaryLabel}
                side="top"
                disabled={voiceLive ? voiceState.phase !== "recording" || sending : primaryDisabled}
              >
                <button
                  type="button"
                  className={css.sendBtn}
                  aria-label={voiceLive ? resolvedVoiceT("voice.send") : primaryLabel}
                  title={voiceLive ? resolvedVoiceT("voice.send") : primaryLabel}
                  disabled={
                    voiceLive ? voiceState.phase !== "recording" || sending : primaryDisabled
                  }
                  data-group-composer-action={
                    voiceLive ? "voice-send" : showStopAll ? "stop" : "send"
                  }
                  onClick={() => {
                    if (voiceLive && voice !== undefined) {
                      voice.send(voiceKey);
                    } else if (showStopAll) {
                      onStopAll?.();
                    } else {
                      void handleSend();
                    }
                  }}
                >
                  {!voiceLive && showStopAll ? (
                    <svg width={14} height={14} viewBox="0 0 16 16" aria-hidden="true">
                      <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                    </svg>
                  ) : (
                    <svg width={15} height={15} viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M8 13V3.5M8 3.5L4 7.5M8 3.5L12 7.5"
                        stroke="currentColor"
                        strokeWidth="1.75"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </button>
              </Tooltip>
            </div>
          </div>
        </div>

        {composerError !== null && (
          <div className={css.composerError} role="alert">
            <IconWarningOutlineRegular size={13} />
            <span>{composerError}</span>
          </div>
        )}
      </div>
    </div>
  );
});
