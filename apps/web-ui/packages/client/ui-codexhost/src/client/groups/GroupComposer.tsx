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
import { Bell, BellOff } from "lucide-react";
import { composeAnnotatedMessage } from "@codexhost/shared-contracts/annotations";
import { GROUP_MEMBER_MENTION_ALL_TARGET } from "@codexhost/shared-contracts/group-chat";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type {
  GroupAttachment,
  GroupMember,
  GroupMessage,
  GroupRoom,
  GroupsUpdateParams,
  ResponseAnnotation,
} from "@codexhost/shared-contracts";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  hasCoarsePrimaryPointer,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconWarningOutlineRegular,
  ImageLightbox,
  Menu,
  MenuSurface,
  ResponseAnnotationTray,
  SlidingListHighlight,
  Tooltip,
  usePresenceExit,
  type MenuEntry,
  type ResponseAnnotationTrayItem,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  canUploadGroupAttachments,
  formatAttachmentBytes,
  isGroupAttachmentsEnabled,
} from "./api.ts";
import {
  GroupComposerDraftStore,
  MAX_GROUP_COMPOSER_ATTACHMENTS,
  type GroupDraftAnnotation,
  type GroupPendingAttachment,
} from "./composer-drafts.ts";
import { MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { resolveMemberHost, type RemotePeerSummaryLike } from "./derive.ts";
import { useImeGuard } from "./ime-guard.ts";
import { groupAnnotationTrayLabels, groupImageAnnotatorLabels } from "./locales.ts";
import type { VoiceComposerActions, VoiceInputState, VoiceInsertionSpan } from "../voice-input.ts";
import { groupVoiceKey, IDLE_VOICE_STATE, type VoiceInputLike } from "../voice-status-store.ts";
import {
  fallbackVoiceTranslate,
  resolveVoicePrimaryAction,
  VoiceComposerStrip,
  VoiceComposerTrigger,
  VoiceNoticePanel,
} from "../VoiceInput.tsx";
import {
  applyPendingReplyPolicy,
  createLatestPolicyQueue,
  deriveGroupComposerReplyTarget,
  isValidPrivateReplyTarget,
  reconcileMentionSpans,
  resolveReplyPolicySelectionId,
  serializeMentionDraft,
  type ComposerMentionSpan,
  type GroupReplyTargetResolution,
  type LatestPolicyQueue,
  type MentionDraft,
  type PendingReplyPolicy,
} from "./reply-target.ts";
import css from "./GroupChatPage.module.css";

const noopVoiceSubscribe = (): (() => void) => () => {};
const MENTION_EXIT_MS = 140;

export interface GroupComposerReplyFocusRequest {
  readonly roomId: string;
  readonly message: GroupMessage;
  readonly seq: number;
}

export interface GroupComposerSendPayload {
  readonly roomId?: string;
  readonly content: string;
  readonly bodyContent?: string;
  readonly draft?: MentionDraft;
  readonly attachments?: readonly GroupAttachment[];
  readonly annotations?: readonly GroupDraftAnnotation[];
  readonly replyToSeq?: number;
  readonly replyToMemberId?: string;
  readonly replyWake?: boolean;
  readonly private?: boolean;
}

export interface GroupComposerProps {
  readonly room: GroupRoom;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly draftStore?: GroupComposerDraftStore | undefined;
  readonly leaderMemberId?: string | null | undefined;
  readonly replyTarget?: GroupMessage | null | undefined;
  readonly replyFocusRequest?: GroupComposerReplyFocusRequest | null | undefined;
  readonly runningCount?: number | undefined;
  readonly runningMemberIds?: ReadonlySet<string> | undefined;
  readonly stoppingAll?: boolean | undefined;
  readonly queueDock?: ReactNode | undefined;
  readonly willQueueForContent?:
    ((content: string, replyToMemberId?: string) => boolean) | undefined;
  readonly onStopAll?: (() => void) | undefined;
  readonly onClearReply: () => void;
  readonly onRevealAnnotation?: ((annotation: GroupDraftAnnotation) => void) | undefined;
  readonly onSend: (payload: GroupComposerSendPayload) => Promise<void>;
  readonly onChangePolicy: (
    patch: Pick<GroupsUpdateParams, "unmentionedPolicy" | "unmentionedMemberId">,
  ) => Promise<void>;
  readonly voice?: VoiceInputLike | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

interface MentionMatch {
  readonly start: number;
  readonly end: number;
  readonly query: string;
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

function PrivateLockIcon({ size = 13 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="3.25"
        y="7.25"
        width="9.5"
        height="6.5"
        rx="1.75"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export const GroupComposer = memo(function GroupComposer({
  room,
  workspacesSnapshot,
  peersByHostId,
  draftStore,
  leaderMemberId,
  replyTarget = null,
  replyFocusRequest = null,
  runningCount = 0,
  runningMemberIds,
  stoppingAll = false,
  queueDock,
  willQueueForContent,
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
  const [localError, setLocalError] = useState<string | null>(null);
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null);
  const [privateMode, setPrivateMode] = useState(false);
  const [replyWake, setReplyWake] = useState(true);
  const [replyMenuOpen, setReplyMenuOpen] = useState(false);
  const [pendingPolicy, setPendingPolicy] = useState<PendingReplyPolicy | null>(null);
  const [mentionMatch, setMentionMatch] = useState<MentionMatch | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionKeyboardNav, setMentionKeyboardNav] = useState(true);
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
  const privateModeRef = useRef(privateMode);
  privateModeRef.current = privateMode;
  const replyWakeRef = useRef(replyWake);
  replyWakeRef.current = replyWake;
  const membersByRoomRef = useRef<Map<string, readonly GroupMember[]>>(new Map());
  membersByRoomRef.current.set(room.roomId, room.members);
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
  const voicePrimaryAction = useMemo(
    () => resolveVoicePrimaryAction(voice, voiceKey, voiceState.phase),
    [voice, voiceKey, voiceState.phase],
  );
  const voiceLive = voicePrimaryAction !== undefined;
  const voiceSendDisabled =
    voicePrimaryAction !== undefined && (voicePrimaryAction.disabled || sending);

  useEffect(() => {
    if (prevRoomIdRef.current === room.roomId) return;
    draftStoreRef.current.flushPersistence();
    prevRoomIdRef.current = room.roomId;
    pendingReplyFocusRef.current = false;
    if (textareaRef.current) textareaRef.current.style.height = "";
    textareaHeightDirtyRef.current = false;
    setDragging(false);
    setPrivateMode(false);
    setReplyWake(true);
    setPreviewAttachmentId(null);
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

  const activeMembers = useMemo<GroupMember[]>(
    () => room.members.filter((m) => m.status === "active"),
    [room.members],
  );
  const memberById = useMemo(
    () => new Map(room.members.map((m) => [m.memberId, m])),
    [room.members],
  );
  const displayRoom = useMemo(
    () => applyPendingReplyPolicy(room, pendingPolicy),
    [room, pendingPolicy],
  );
  const allToken = t("composer.all");
  const allLabel = allToken.replace(/^@/u, "");
  const replyTargetActiveMember = useMemo(() => {
    if (
      effectiveReplyTarget === null ||
      effectiveReplyTarget.senderType !== "agent" ||
      effectiveReplyTarget.senderMemberId === undefined
    ) {
      return undefined;
    }
    const candidate = memberById.get(effectiveReplyTarget.senderMemberId);
    return candidate?.status === "active" ? candidate : undefined;
  }, [effectiveReplyTarget, memberById]);
  const effectiveReplyToMemberId =
    replyWake && replyTargetActiveMember !== undefined
      ? replyTargetActiveMember.memberId
      : undefined;
  const content = useMemo(() => serializeMentionDraft(draft, room.members), [draft, room.members]);
  const effectiveReplyWake =
    effectiveReplyTarget !== null && replyTargetActiveMember !== undefined ? replyWake : undefined;
  const effectiveReply = useMemo(
    () =>
      deriveGroupComposerReplyTarget({
        room: displayRoom,
        content,
        replyToMemberId: effectiveReplyToMemberId,
        replyWake: effectiveReplyWake,
      }),
    [displayRoom, content, effectiveReplyToMemberId, effectiveReplyWake],
  );
  const defaultReply = useMemo(
    () => deriveGroupComposerReplyTarget({ room: displayRoom, content: "" }),
    [displayRoom],
  );
  const hasPerMessageOverride = effectiveReply.source !== "default";
  const showReplyWakeToggle =
    replyTargetActiveMember !== undefined && effectiveReply.source !== "explicit";
  const lastSpeaker = activeMembers.find((member) => member.memberId === room.lastSpeakerMemberId);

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

  const replyTargetSeq = effectiveReplyTarget?.seq ?? null;
  useEffect(() => {
    setReplyWake(true);
  }, [replyTargetSeq]);

  // Focus the composer when user clicks Reply without mutating the draft text.
  // Reply wake is controlled explicitly via the quote bar toggle instead of auto-inserting `@member`.
  useEffect(() => {
    if (effectiveReplyTarget === null) {
      pendingReplyFocusRef.current = false;
      return;
    }
    if (hasExternalDraftStore) {
      if (
        replyFocusRequest === null ||
        replyFocusRequest.roomId !== room.roomId ||
        replyFocusRequest.seq === lastHandledReplySeqRef.current
      ) {
        return;
      }
      lastHandledReplySeqRef.current = replyFocusRequest.seq;
    }
    if (imeGuard.isActiveComposition()) {
      pendingReplyFocusRef.current = true;
      return;
    }
    pendingReplyFocusRef.current = false;
    scheduleReplyFocus();
  }, [effectiveReplyTarget, hasExternalDraftStore, replyFocusRequest, room.roomId, imeGuard]);

  // Auto-resize textarea height cleanly without forcing layout on an empty mount or collapsing
  // `height: auto` mid-composition.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    syncTextareaHeight(el, text, !imeGuard.isActiveComposition());
  }, [text, imeGuard]);

  const isSteerMention = mentionMatch !== null && mentionMatch.query.startsWith("!");

  const mentionCandidates = useMemo(() => {
    if (!mentionMatch) return [];
    const steer = mentionMatch.query.startsWith("!");
    const q = steer ? mentionMatch.query.slice(1) : mentionMatch.query;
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
      !steer &&
      activeMembers.length > 0 &&
      (q === "" ||
        "all".startsWith(q) ||
        "所有人".includes(q) ||
        allLabel.toLowerCase().includes(q))
    ) {
      items.push({ kind: "all", label: allLabel, target: GROUP_MEMBER_MENTION_ALL_TARGET });
    }
    for (const member of activeMembers) {
      const host = resolveMemberHost(member, room, workspacesSnapshot, peersByHostId);
      if (
        q === "" ||
        member.displayName.toLowerCase().includes(q) ||
        (room.remote === undefined && host.isRemote && host.displayName.toLowerCase().includes(q))
      ) {
        items.push({
          kind: "member",
          member,
          label: (steer ? "!" : "") + member.displayName,
          target: member.memberId,
        });
      }
    }
    return items;
  }, [activeMembers, mentionMatch, allLabel, room, workspacesSnapshot, peersByHostId]);

  const activeMentionIndex =
    mentionCandidates.length === 0 ? 0 : Math.min(mentionIndex, mentionCandidates.length - 1);
  const mentionOpen = mentionMatch !== null;
  const { mounted: mentionMounted, leaving: mentionLeaving } = usePresenceExit(
    mentionOpen,
    MENTION_EXIT_MS,
  );
  const lastMentionSnapshotRef = useRef<{
    readonly candidates: typeof mentionCandidates;
    readonly activeIndex: number;
    readonly isSteer: boolean;
  } | null>(null);
  if (mentionOpen) {
    lastMentionSnapshotRef.current = {
      candidates: mentionCandidates,
      activeIndex: activeMentionIndex,
      isSteer: isSteerMention,
    };
  }
  const renderedMention =
    mentionLeaving && lastMentionSnapshotRef.current !== null
      ? lastMentionSnapshotRef.current
      : {
          candidates: mentionCandidates,
          activeIndex: activeMentionIndex,
          isSteer: isSteerMention,
        };

  useEffect(() => {
    if (!mentionMounted) lastMentionSnapshotRef.current = null;
  }, [mentionMounted]);

  useEffect(() => {
    setMentionIndex(0);
    setMentionKeyboardNav(true);
  }, [mentionMatch?.query, mentionOpen]);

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

  const enqueueFiles = (fileList: readonly File[]): boolean => {
    if (fileList.length === 0 || draftStoreRef.current.getSnapshot(activeRoomRef.current).sending) {
      return false;
    }
    if (!attachmentsSupported) {
      if (room.remote !== undefined && isGroupAttachmentsEnabled()) {
        setLocalError(t("composer.remoteAttachmentsUnsupported"));
      }
      return false;
    }
    setLocalError(null);
    const { added, limitExceeded } = draftStoreRef.current.enqueueFiles(
      activeRoomRef.current,
      fileList,
    );
    if (limitExceeded) {
      setLocalError(t("composer.attachmentLimit", { max: String(MAX_GROUP_COMPOSER_ATTACHMENTS) }));
    }
    return added > 0;
  };

  const replaceAttachment = async (id: string, file: File): Promise<boolean> => {
    if (draftStoreRef.current.getSnapshot(activeRoomRef.current).sending) return false;
    if (!attachmentsSupported) {
      if (room.remote !== undefined && isGroupAttachmentsEnabled()) {
        setLocalError(t("composer.remoteAttachmentsUnsupported"));
      }
      return false;
    }
    setLocalError(null);
    return draftStoreRef.current.replaceAttachment(
      activeRoomRef.current,
      id,
      file,
      t("composer.replaceFailed"),
    );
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
  const imageAnnotatorLabels = useMemo(() => groupImageAnnotatorLabels(t), [t]);
  const imageAttachments = useMemo(
    () => attachments.filter((item) => item.isImage && item.previewUrl !== undefined),
    [attachments],
  );
  const previewAttachment = useMemo(
    () =>
      previewAttachmentId === null
        ? null
        : (imageAttachments.find((item) => item.id === previewAttachmentId) ?? null),
    [imageAttachments, previewAttachmentId],
  );
  const previewAttachmentIndex =
    previewAttachment === null
      ? -1
      : imageAttachments.findIndex((item) => item.id === previewAttachment.id);
  const handlePreviousPreviewAttachment = useCallback(() => {
    if (imageAttachments.length <= 1) return;
    setPreviewAttachmentId((currentId) => {
      if (currentId === null) return null;
      const idx = imageAttachments.findIndex((item) => item.id === currentId);
      if (idx === -1) return currentId;
      return (
        imageAttachments[(idx - 1 + imageAttachments.length) % imageAttachments.length]?.id ?? null
      );
    });
  }, [imageAttachments]);
  const handleNextPreviewAttachment = useCallback(() => {
    if (imageAttachments.length <= 1) return;
    setPreviewAttachmentId((currentId) => {
      if (currentId === null) return null;
      const idx = imageAttachments.findIndex((item) => item.id === currentId);
      if (idx === -1) return currentId;
      return imageAttachments[(idx + 1) % imageAttachments.length]?.id ?? null;
    });
  }, [imageAttachments]);
  const closePreviewAttachment = useCallback(() => {
    setPreviewAttachmentId(null);
  }, []);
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
        item.status === "ready" &&
        item.uploaded !== undefined &&
        item.replacing !== true &&
        item.replaceError === undefined,
    )
    .map((item) => item.uploaded);
  const privateSupported = room.remote === undefined;
  const isPrivate = privateSupported && privateMode;
  const privateTargetValid = !isPrivate || isValidPrivateReplyTarget(effectiveReply);
  const hasDraft = text.trim().length > 0 || attachments.length > 0 || annotations.length > 0;
  const canSend =
    !sending &&
    privateTargetValid &&
    readyAttachments.length === attachments.length &&
    (text.trim().length > 0 || readyAttachments.length > 0 || annotations.length > 0);
  const showStopAll = onStopAll !== undefined && runningCount > 0 && !hasDraft && !sending;
  const stopAllLabel = stoppingAll
    ? t("composer.stopping")
    : runningCount > 1
      ? t("composer.stopAll", { count: String(runningCount) })
      : t("composer.stop");
  const willQueueDraft =
    hasDraft && willQueueForContent?.(content, effectiveReplyToMemberId) === true;
  const primaryLabel = showStopAll
    ? stopAllLabel
    : sending
      ? t("composer.sending")
      : willQueueDraft
        ? t("composer.queueSend")
        : t("composer.send");
  const primaryDisabled = showStopAll ? stoppingAll : !canSend;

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
            item.status === "ready" &&
            item.uploaded !== undefined &&
            item.replacing !== true &&
            item.replaceError === undefined,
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
      const currentReplyTarget = hasExternalDraftStoreRef.current
        ? snapshot.replyTarget
        : replyTargetRef.current;
      const currentReplyWake = replyWakeRef.current;
      const currentReplyToMemberId =
        currentReplyWake && currentReplyTarget?.senderType === "agent"
          ? currentReplyTarget.senderMemberId
          : undefined;
      const targetRoom = roomRef.current;
      const sendPrivate =
        privateModeRef.current &&
        targetRoom.roomId === targetRoomId &&
        targetRoom.remote === undefined;
      if (sendPrivate) {
        const replyCheck = deriveGroupComposerReplyTarget({
          room: targetRoom,
          content: bodyContent,
          replyToMemberId: currentReplyToMemberId,
          replyWake: currentReplyTarget !== null ? currentReplyWake : undefined,
        });
        if (!isValidPrivateReplyTarget(replyCheck)) {
          if (mountedRef.current && activeRoomRef.current === targetRoomId) {
            setLocalError(translateRef.current("composer.privateRequiresMention"));
          }
          return;
        }
      }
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
      if (!store.beginSend(targetRoomId)) return;
      if (mountedRef.current && activeRoomRef.current === targetRoomId) {
        setLocalError(null);
      }
      try {
        await onSendRef.current({
          roomId: targetRoomId,
          content: currentContent,
          bodyContent,
          draft: currentDraft,
          ...(currentReadyAttachments.length > 0 ? { attachments: currentReadyAttachments } : {}),
          ...(currentAnnotations.length > 0 ? { annotations: currentAnnotations } : {}),
          ...(currentReplyTarget ? { replyToSeq: currentReplyTarget.seq } : {}),
          ...(currentReplyToMemberId !== undefined
            ? { replyToMemberId: currentReplyToMemberId }
            : {}),
          ...(currentReplyTarget !== null && !currentReplyWake ? { replyWake: false } : {}),
          ...(sendPrivate ? { private: true } : {}),
        });
        store.finishSendSuccess(targetRoomId);
        if (mountedRef.current && activeRoomRef.current === targetRoomId) {
          setPrivateMode(false);
          setReplyWake(true);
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
        void handleSend(targetRoomId, membersByRoomRef.current.get(targetRoomId));
      },
    };
  }, [room.roomId, handleSend]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (imeGuard.isComposing(event)) return;

    if (event.key === "Enter") {
      if (event.shiftKey) return;
      if (
        event.altKey ||
        event.getModifierState?.("AltGraph") ||
        (event.ctrlKey && event.metaKey)
      ) {
        return;
      }
      const sendShortcut = event.ctrlKey || event.metaKey;
      if (!sendShortcut && hasCoarsePrimaryPointer()) return;
      const liveVoiceAction = resolveVoicePrimaryAction(voice, voiceKey);
      if (liveVoiceAction !== undefined) {
        event.preventDefault();
        if (
          !event.repeat &&
          !liveVoiceAction.disabled &&
          !draftStoreRef.current.getSnapshot(activeRoomRef.current).sending
        ) {
          liveVoiceAction.run();
        }
        return;
      }
      if (sendShortcut || mentionCandidates.length === 0) {
        event.preventDefault();
        if (!event.repeat) void handleSend();
        return;
      }
    }

    if (mentionMatch !== null && mentionCandidates.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionKeyboardNav(true);
        setMentionIndex(
          (i) => (Math.min(i, mentionCandidates.length - 1) + 1) % mentionCandidates.length,
        );
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionKeyboardNav(true);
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

  const formatReplyTargetLabel = (resolution: GroupReplyTargetResolution): string =>
    resolution.kind === "all"
      ? t("composer.replyAll")
      : resolution.kind === "members"
        ? resolution.members.length === 1
          ? resolution.members[0]!.displayName
          : t("composer.replyMultiple", {
              name: resolution.members[0]!.displayName,
              count: String(resolution.members.length),
              others: String(resolution.members.length - 1),
            })
        : t("composer.replyNone");
  const replyTriggerLabel = formatReplyTargetLabel(effectiveReply);
  const defaultReplyLabel = formatReplyTargetLabel(defaultReply);
  const replyTriggerTooltip =
    effectiveReply.kind === "all"
      ? t("composer.replyTooltipAll", { count: String(effectiveReply.members.length) })
      : effectiveReply.kind === "members"
        ? effectiveReply.source === "reply" && effectiveReply.members.length === 1
          ? t("composer.replyTooltipReplyingMember", {
              name: effectiveReply.members[0]!.displayName,
            })
          : t("composer.replyTooltipMembers", {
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
          ...replyMenuMembers.map((member) => {
            const memberHost = resolveMemberHost(member, room, workspacesSnapshot, peersByHostId);
            const showHostBadge = room.remote === undefined && memberHost.isRemote;
            return {
              id: `member:${member.memberId}`,
              label: (
                <span className={css.replyMenuRow}>
                  <MemberAvatar member={member} size={16} />
                  <span className={css.replyMenuText}>
                    {member.status === "muted"
                      ? `${member.displayName} · ${t("member.status.muted")}`
                      : member.displayName}
                  </span>
                  {showHostBadge && memberHost.hostId !== undefined && (
                    <span
                      className={clsx(
                        css.remoteHostPill,
                        css.memberHostTag,
                        !memberHost.online && css.remoteHostPillOffline,
                      )}
                      data-color={resolveRemotePeerColor(memberHost.hostId, memberHost.color)}
                    >
                      <span className={css.remoteHostPillDot} aria-hidden="true" />
                      <span className={css.remoteHostPillName}>{memberHost.displayName}</span>
                    </span>
                  )}
                  {effectiveLeaderMemberId === member.memberId && (
                    <span className={css.leaderBadge}>{t("member.leaderBadge")}</span>
                  )}
                </span>
              ),
            };
          }),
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

  const offlineTargetedInfo = useMemo(() => {
    if (room.remote !== undefined || effectiveReply.members.length === 0) return null;
    const offlineNames: string[] = [];
    const offlineHosts = new Set<string>();
    for (const member of effectiveReply.members) {
      const host = resolveMemberHost(member, room, workspacesSnapshot, peersByHostId);
      if (host.isRemote && !host.online) {
        offlineNames.push(member.displayName);
        offlineHosts.add(host.displayName);
      }
    }
    if (offlineNames.length === 0) return null;
    return {
      names: offlineNames.join(t("timeline.nameSeparator")),
      hosts: Array.from(offlineHosts).join(t("timeline.nameSeparator")),
    };
  }, [room, effectiveReply.members, workspacesSnapshot, peersByHostId, t]);

  const handleReplyMenuSelect = (id: string): void => {
    setReplyMenuOpen(false);
    setLocalError(null);
    policyQueueRef.current?.select(id, savedPolicyId, onChangePolicy);
  };

  return (
    <div className={css.composerDock}>
      <div className={css.composerInner}>
        {/* @ Name Autocomplete Floating Popover */}
        {mentionMounted && (
          <MenuSurface
            ref={mentionPopoverRef}
            material="solid"
            animateSide="top"
            animateAlign="start"
            leaving={mentionLeaving}
            className={css.mentionPopover}
          >
            <SlidingListHighlight
              className={css.mentionList}
              indicatorClassName={css.mentionHighlight}
              disabled={mentionLeaving || mentionKeyboardNav}
              role="listbox"
              onPointerMove={(event) => {
                if (mentionLeaving || event.pointerType === "touch") return;
                if (mentionKeyboardNav) {
                  setMentionKeyboardNav(false);
                }
                const rawIndex =
                  event.target instanceof Element
                    ? event.target.closest<HTMLElement>("[data-mention-index]")?.dataset
                        .mentionIndex
                    : undefined;
                if (rawIndex !== undefined) {
                  const idx = Number(rawIndex);
                  if (Number.isInteger(idx) && idx >= 0 && idx < mentionCandidates.length) {
                    setMentionIndex((prev) => (prev === idx ? prev : idx));
                  }
                }
              }}
              onPointerLeave={() => {
                setMentionKeyboardNav(true);
              }}
            >
              {renderedMention.candidates.length === 0 ? (
                <div className={css.mentionEmpty}>{t("composer.mentionEmpty")}</div>
              ) : (
                renderedMention.candidates.map((item, idx) => {
                  const isMemberRunning =
                    item.kind === "member" &&
                    (runningMemberIds?.has(item.member.memberId) === true ||
                      room.steerTargets?.some(
                        (target) => target.memberId === item.member.memberId,
                      ) === true);
                  return (
                    <div
                      key={item.kind === "all" ? "__all__" : item.member.memberId}
                      className={
                        item.kind === "all" && renderedMention.candidates.length > 1
                          ? css.mentionAllGroup
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        role="option"
                        aria-selected={idx === renderedMention.activeIndex}
                        data-slide-item=""
                        data-mention-index={idx}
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
                          idx === renderedMention.activeIndex && css.mentionOptionActive,
                        )}
                        onMouseEnter={() => {
                          if (!mentionLeaving) setMentionIndex(idx);
                        }}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          if (!mentionLeaving) applyMentionChoice(item.label, item.target);
                        }}
                      >
                        {item.kind === "member" ? (
                          <>
                            <MemberAvatar member={item.member} size={18} />
                            <span className={css.mentionName}>{item.member.displayName}</span>
                            {(() => {
                              if (room.remote !== undefined) return null;
                              const host = resolveMemberHost(
                                item.member,
                                room,
                                workspacesSnapshot,
                                peersByHostId,
                              );
                              if (!host.isRemote || host.hostId === undefined) return null;
                              return (
                                <span
                                  className={clsx(
                                    css.remoteHostPill,
                                    css.memberHostTag,
                                    !host.online && css.remoteHostPillOffline,
                                  )}
                                  data-color={resolveRemotePeerColor(host.hostId, host.color)}
                                >
                                  <span className={css.remoteHostPillDot} aria-hidden="true" />
                                  <span className={css.remoteHostPillName}>{host.displayName}</span>
                                </span>
                              );
                            })()}
                            {effectiveLeaderMemberId === item.member.memberId && (
                              <span className={css.leaderBadge}>{t("member.leaderBadge")}</span>
                            )}
                            {renderedMention.isSteer && (
                              <span
                                className={clsx(
                                  css.mentionModeTag,
                                  isMemberRunning ? css.mentionModeSteer : css.mentionModeQueue,
                                )}
                                data-group-mention-mode={isMemberRunning ? "steer" : "queue"}
                              >
                                {t(
                                  isMemberRunning
                                    ? "composer.mentionModeSteer"
                                    : "composer.mentionModeQueue",
                                )}
                              </span>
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
                  );
                })
              )}
            </SlidingListHighlight>
            {!renderedMention.isSteer && renderedMention.candidates.length > 0 && (
              <div className={css.mentionFooterHint} data-group-mention-steer-hint="">
                {t("composer.mentionSteerHint")}
              </div>
            )}
          </MenuSurface>
        )}

        {/* Restrained quick-pick @member strip above native composer card */}
        {activeMembers.length > 0 && (
          <div className={css.quickBar}>
            <div className={css.quickChips}>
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
              {activeMembers.map((member) => {
                const isLeader = effectiveLeaderMemberId === member.memberId;
                const memberHost = resolveMemberHost(
                  member,
                  room,
                  workspacesSnapshot,
                  peersByHostId,
                );
                const showHostTag =
                  room.remote === undefined &&
                  memberHost.isRemote &&
                  memberHost.hostId !== undefined;
                return (
                  <button
                    key={member.memberId}
                    type="button"
                    className={clsx(
                      css.quickChip,
                      isLeader && css.quickChipLeader,
                      showHostTag && !memberHost.online && css.memberPillOffline,
                    )}
                    disabled={sending}
                    data-group-quick-member={member.memberId}
                    onClick={() => insertMention(member.displayName, member.memberId)}
                  >
                    <MemberAvatar member={member} size={16} />
                    <span>{member.displayName}</span>
                    {showHostTag && memberHost.hostId !== undefined && (
                      <span
                        className={clsx(
                          css.remoteHostPill,
                          css.memberHostTag,
                          !memberHost.online && css.remoteHostPillOffline,
                        )}
                        data-color={resolveRemotePeerColor(memberHost.hostId, memberHost.color)}
                      >
                        <span className={css.remoteHostPillDot} aria-hidden="true" />
                        <span className={css.remoteHostPillName}>{memberHost.displayName}</span>
                      </span>
                    )}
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

        {offlineTargetedInfo !== null && (
          <div
            className={css.composerOfflineWarning}
            role="status"
            data-group-composer-offline-warning=""
          >
            <IconWarningOutlineRegular size={13} style={{ flex: "none" }} />
            <span>
              {t("composer.targetsOfflineWarning", {
                names: offlineTargetedInfo.names,
                hosts: offlineTargetedInfo.hosts,
              })}
            </span>
          </div>
        )}

        {queueDock}

        <div
          className={clsx(
            css.composerBox,
            dragging && css.composerBoxDragging,
            isPrivate && css.composerBoxPrivate,
          )}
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
            <div className={css.replyBar} data-group-reply-bar="">
              <span className={css.replyBarText}>
                {t("timeline.replyingTo", {
                  seq: String(effectiveReplyTarget.seq),
                  sender: replyTargetSender,
                })}
              </span>
              <div className={css.replyBarActions}>
                {showReplyWakeToggle && replyTargetActiveMember !== undefined && (
                  <Tooltip
                    label={t(
                      replyWake ? "composer.replyWakeOnTooltip" : "composer.replyWakeOffTooltip",
                      { name: replyTargetActiveMember.displayName },
                    )}
                    side="top"
                  >
                    <button
                      type="button"
                      className={clsx(css.replyWakeToggle, replyWake && css.replyWakeToggleActive)}
                      aria-pressed={replyWake}
                      data-group-reply-wake={replyWake ? "true" : "false"}
                      disabled={sending}
                      onClick={() => setReplyWake((prev) => !prev)}
                    >
                      {replyWake ? (
                        <Bell size={11} className={css.replyWakeIcon} aria-hidden="true" />
                      ) : (
                        <BellOff size={11} className={css.replyWakeIcon} aria-hidden="true" />
                      )}
                      <span className={css.replyWakeLabel}>
                        {replyWake
                          ? t("composer.replyWakeOn", {
                              name: replyTargetActiveMember.displayName,
                            })
                          : t("composer.replyWakeOff")}
                      </span>
                    </button>
                  </Tooltip>
                )}
                <button
                  type="button"
                  className={css.replyCancelBtn}
                  aria-label={t("composer.replyCancel")}
                  onClick={() => {
                    setReplyWake(true);
                    draftStoreRef.current.setReplyTarget(activeRoomRef.current, null);
                    onClearReply();
                  }}
                >
                  <IconCloseOutlineRegular size={12} />
                </button>
              </div>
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
                      (item.status === "uploading" || item.replacing === true) &&
                        css.attachmentPending,
                      (item.status === "error" || item.replaceError !== undefined) &&
                        css.attachmentError,
                    )}
                    title={item.replaceError ?? item.error ?? item.name}
                    aria-busy={item.status === "uploading" || item.replacing === true || undefined}
                  >
                    <button
                      type="button"
                      className={css.attachmentThumbBtn}
                      aria-label={t("composer.previewAttachment", { name: item.name })}
                      disabled={item.replacing === true}
                      onClick={() => setPreviewAttachmentId(item.id)}
                    >
                      <img src={item.previewUrl} alt={item.name} className={css.attachmentThumb} />
                    </button>
                    {item.replacing === true && (
                      <span className={css.attachmentStatusBadge} role="status">
                        {t("composer.replacing")}
                      </span>
                    )}
                    {item.replaceError !== undefined && item.replacing !== true && (
                      <span className={css.attachmentErrorBadge} role="alert">
                        !
                      </span>
                    )}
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
            placeholder={t("composer.placeholder")}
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
              const shouldFocusReply = pendingReplyFocusRef.current;
              pendingReplyFocusRef.current = false;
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
              syncTextareaHeight(target, committedVal, true);
              if (shouldFocusReply) {
                scheduleReplyFocus();
              }
            }}
            onBlur={() => {
              imeGuard.onBlur();
              pendingReplyFocusRef.current = false;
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

                {hasPerMessageOverride && (
                  <Tooltip label={replyTriggerTooltip} side="top">
                    <span
                      className={clsx(
                        css.replyOverridePill,
                        effectiveReply.kind === "members" && css.replyOverridePillTargeted,
                        effectiveReply.kind === "all" && css.replyOverridePillAll,
                      )}
                      data-group-composer-override-target={effectiveReply.source}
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
                      <span className={css.replyTriggerPrefix}>
                        {t("composer.replyOverridePrefix")}
                      </span>
                      <span className={css.replyTriggerValue}>{replyTriggerLabel}</span>
                    </span>
                  </Tooltip>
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
                    hasPerMessageOverride ? (
                      <button
                        type="button"
                        className={css.replyDefaultTrigger}
                        title={t("composer.replyDefaultTooltip")}
                        aria-label={`${t("composer.replyDefaultPrefix")} ${defaultReplyLabel}`}
                        aria-expanded={replyMenuOpen}
                        data-group-composer-default-policy-trigger=""
                        onClick={() => setReplyMenuOpen((v) => !v)}
                      >
                        <span className={css.replyTriggerPrefix}>
                          {t("composer.replyDefaultPrefix")}
                        </span>
                        <span className={css.replyTriggerValue}>{defaultReplyLabel}</span>
                        <IconChevronDownOutlineRegular
                          size={11}
                          className={css.replyTriggerChevron}
                        />
                      </button>
                    ) : (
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
                    )
                  }
                />

                {privateSupported && (
                  <Tooltip
                    label={t(
                      isPrivate ? "composer.privateTooltipActive" : "composer.privateTooltip",
                    )}
                    side="top"
                  >
                    <button
                      type="button"
                      className={clsx(
                        css.privateToggleBtn,
                        isPrivate && css.privateToggleBtnActive,
                      )}
                      aria-pressed={isPrivate}
                      aria-label={t("composer.privateToggle")}
                      data-group-composer-private={isPrivate ? "true" : "false"}
                      disabled={sending}
                      onClick={() => {
                        setPrivateMode((prev) => !prev);
                        setLocalError(null);
                      }}
                    >
                      <PrivateLockIcon size={13} />
                      <span>{t("composer.privateToggle")}</span>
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

                {privateSupported && (
                  <Tooltip
                    label={t(
                      isPrivate ? "composer.privateTooltipActive" : "composer.privateTooltip",
                    )}
                    side="top"
                  >
                    <button
                      type="button"
                      className={clsx(
                        css.privateToggleBtn,
                        isPrivate && css.privateToggleBtnActive,
                      )}
                      aria-pressed={isPrivate}
                      aria-label={t("composer.privateToggle")}
                      data-group-composer-private={isPrivate ? "true" : "false"}
                      disabled={sending}
                      onClick={() => {
                        setPrivateMode((prev) => !prev);
                        setLocalError(null);
                      }}
                    >
                      <PrivateLockIcon size={13} />
                      <span>{t("composer.privateToggle")}</span>
                    </button>
                  </Tooltip>
                )}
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
                disabled={voiceLive ? voiceSendDisabled : primaryDisabled}
              >
                <button
                  type="button"
                  className={css.sendBtn}
                  aria-label={voiceLive ? resolvedVoiceT("voice.send") : primaryLabel}
                  title={voiceLive ? resolvedVoiceT("voice.send") : primaryLabel}
                  disabled={voiceLive ? voiceSendDisabled : primaryDisabled}
                  data-group-composer-action={
                    voiceLive ? "voice-send" : showStopAll ? "stop" : "send"
                  }
                  onClick={() => {
                    const liveVoiceAction = resolveVoicePrimaryAction(voice, voiceKey);
                    if (liveVoiceAction !== undefined) {
                      if (
                        !liveVoiceAction.disabled &&
                        !draftStoreRef.current.getSnapshot(activeRoomRef.current).sending
                      ) {
                        liveVoiceAction.run();
                      }
                      return;
                    }
                    if (showStopAll) {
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

        {composerError !== null ? (
          <div className={css.composerError} role="alert">
            <IconWarningOutlineRegular size={13} />
            <span>{composerError}</span>
          </div>
        ) : (
          isPrivate &&
          !privateTargetValid && (
            <div
              className={css.composerPrivateHint}
              role="status"
              data-group-composer-private-hint=""
            >
              <PrivateLockIcon size={12} />
              <span>{t("composer.privateRequiresMention")}</span>
            </div>
          )
        )}
        {previewAttachment !== null && previewAttachment.previewUrl !== undefined && (
          <ImageLightbox
            src={previewAttachment.previewUrl}
            alt={previewAttachment.name}
            labels={{
              dialog: t("markdown.image.dialog"),
              close: t("markdown.image.close"),
              annotator: imageAnnotatorLabels,
            }}
            navigation={
              previewAttachmentIndex !== -1 && imageAttachments.length > 1
                ? {
                    itemKey: previewAttachment.id,
                    previousLabel: t("markdown.image.previous"),
                    nextLabel: t("markdown.image.next"),
                    counter: `${previewAttachmentIndex + 1} / ${imageAttachments.length}`,
                    onPrevious: handlePreviousPreviewAttachment,
                    onNext: handleNextPreviewAttachment,
                  }
                : undefined
            }
            onClose={closePreviewAttachment}
            annotate={{
              fileName: previewAttachment.name,
              onInsert: attachmentsSupported ? (file) => enqueueFiles([file]) : undefined,
              onReplace: attachmentsSupported
                ? (file) => replaceAttachment(previewAttachment.id, file)
                : undefined,
            }}
          />
        )}
      </div>
    </div>
  );
});
