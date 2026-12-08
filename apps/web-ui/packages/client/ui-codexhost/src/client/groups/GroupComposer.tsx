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
  GROUP_MEMBER_MENTION_ALL_TARGET,
  resolveGroupRoomMode,
  type GroupAttachment,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupsUpdateParams,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  hasCoarsePrimaryPointer,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  Tooltip,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  canUploadGroupAttachments,
  formatAttachmentBytes,
  isGroupAttachmentsEnabled,
  uploadGroupAttachment,
} from "./api.ts";
import { canUseGroupWorkbenchMode } from "./derive.ts";
import { MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { useImeGuard } from "./ime-guard.ts";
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

const MAX_ATTACHMENTS = 12;
const IDLE_VOICE_STATE: VoiceInputState = Object.freeze({ phase: "idle", seconds: 0 });
const noopVoiceSubscribe = (): (() => void) => () => {};

interface PendingAttachment {
  readonly id: string;
  readonly name: string;
  readonly bytes: number;
  readonly isImage: boolean;
  readonly previewUrl?: string;
  readonly status: "uploading" | "ready" | "error";
  readonly uploaded?: GroupAttachment;
  readonly error?: string;
}

export interface GroupComposerSendPayload {
  readonly content: string;
  readonly attachments?: readonly GroupAttachment[];
  readonly replyToSeq?: number;
  readonly freshContext?: boolean;
  readonly targetMemberIds?: readonly string[];
}

export interface GroupComposerProps {
  readonly room: GroupRoom;
  readonly leaderMemberId?: string | null | undefined;
  readonly focusedMember?: GroupMember | undefined;
  readonly replyTarget: GroupMessage | null;
  readonly runningCount?: number | undefined;
  readonly stoppingAll?: boolean | undefined;
  readonly onStopAll?: (() => void) | undefined;
  readonly onClearReply: () => void;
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
  leaderMemberId,
  focusedMember,
  replyTarget,
  runningCount = 0,
  stoppingAll = false,
  onStopAll,
  onClearReply,
  onSend,
  onChangePolicy,
  voice,
  voiceT,
  t,
}: GroupComposerProps): ReactNode {
  const effectiveLeaderMemberId =
    leaderMemberId === undefined ? room.leaderMemberId : (leaderMemberId ?? undefined);
  const [draft, setDraft] = useState<MentionDraft>({ text: "", spans: [] });
  const text = draft.text;
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [freshContext, setFreshContext] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replyMenuOpen, setReplyMenuOpen] = useState(false);
  const [pendingPolicy, setPendingPolicy] = useState<PendingReplyPolicy | null>(null);
  const [mentionMatch, setMentionMatch] = useState<MentionMatch | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionPopoverRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imeGuard = useImeGuard(room.roomId);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentSeqRef = useRef(0);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const activeRoomRef = useRef(room.roomId);
  activeRoomRef.current = room.roomId;
  const roomRef = useRef(room);
  roomRef.current = room;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftRevRef = useRef(0);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const replyTargetRef = useRef(replyTarget);
  replyTargetRef.current = replyTarget;
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  const mountedRef = useRef(true);
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const onClearReplyRef = useRef(onClearReply);
  onClearReplyRef.current = onClearReply;
  const prevRoomIdRef = useRef(room.roomId);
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
      setError(translateRef.current("composer.policyUpdateFailed", { message: msg }));
    },
  });

  const updateDraft = useCallback(
    (next: MentionDraft | ((prev: MentionDraft) => MentionDraft)): void => {
      const resolved = typeof next === "function" ? next(draftRef.current) : next;
      if (resolved === draftRef.current) return;
      draftRef.current = resolved;
      draftRevRef.current += 1;
      setDraft(resolved);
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

  const revokeAllPreviews = useCallback((): void => {
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    if (prevRoomIdRef.current === room.roomId) return;
    prevRoomIdRef.current = room.roomId;
    pendingReplyPrependRef.current = null;
    pendingReplyFocusRef.current = false;
    updateDraft({ text: "", spans: [] });
    setAttachments([]);
    revokeAllPreviews();
    setDragging(false);
    setMentionMatch(null);
    setReplyMenuOpen(false);
    policyQueueRef.current?.reset();
    setError(null);
  }, [room.roomId, updateDraft, revokeAllPreviews]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      policyQueueRef.current?.reset();
      revokeAllPreviews();
    };
  }, [revokeAllPreviews]);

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
  // jumps, and defers controlled value mutations until compositionend if IME composition is active.
  useEffect(() => {
    if (!replyTarget) {
      pendingReplyPrependRef.current = null;
      pendingReplyFocusRef.current = false;
      return;
    }
    const targetMember =
      replyTarget.senderMemberId !== undefined
        ? memberByIdRef.current.get(replyTarget.senderMemberId)
        : undefined;
    const name = targetMember?.displayName ?? replyTarget.senderName;
    const targetId = targetMember?.memberId ?? replyTarget.senderMemberId;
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
  }, [replyTarget, imeGuard]);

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
    if (fileList.length === 0 || sending) return;
    if (!attachmentsSupported) {
      if (room.remote !== undefined && isGroupAttachmentsEnabled()) {
        setError(t("composer.remoteAttachmentsUnsupported"));
      }
      return;
    }
    setError(null);
    const roomId = room.roomId;
    const remainingSlots = Math.max(0, MAX_ATTACHMENTS - attachments.length);
    const chosen = fileList.slice(0, remainingSlots);
    if (chosen.length < fileList.length) {
      setError(t("composer.attachmentLimit", { max: String(MAX_ATTACHMENTS) }));
    }
    if (chosen.length === 0) return;

    const staged: Array<{
      readonly id: string;
      readonly file: File;
      readonly item: PendingAttachment;
    }> = chosen.map((file) => {
      attachmentSeqRef.current += 1;
      const id = `att-${String(attachmentSeqRef.current)}`;
      const isImage =
        file.type.startsWith("image/") || /\.(?:png|jpe?g|webp|gif|heic|heif)$/iu.test(file.name);
      const previewUrl = isImage ? URL.createObjectURL(file) : undefined;
      if (previewUrl) previewUrlsRef.current.add(previewUrl);
      return {
        id,
        file,
        item: {
          id,
          name: file.name || (isImage ? "image.png" : "attachment"),
          bytes: file.size,
          isImage,
          ...(previewUrl ? { previewUrl } : {}),
          status: "uploading",
        },
      };
    });

    setAttachments((prev) => [...prev, ...staged.map((entry) => entry.item)]);

    for (const entry of staged) {
      void uploadGroupAttachment(roomId, entry.file).then(
        (uploaded) => {
          if (activeRoomRef.current !== roomId) return;
          setAttachments((prev) =>
            prev.map((item) =>
              item.id === entry.id
                ? {
                    ...item,
                    name: uploaded.name,
                    bytes: uploaded.bytes,
                    isImage: uploaded.kind === "image",
                    status: "ready",
                    uploaded,
                  }
                : item,
            ),
          );
        },
        (err: unknown) => {
          if (activeRoomRef.current !== roomId) return;
          const message = err instanceof Error ? err.message : String(err);
          setAttachments((prev) =>
            prev.map((item) =>
              item.id === entry.id ? { ...item, status: "error", error: message } : item,
            ),
          );
        },
      );
    }
  };

  const removeAttachment = (id: string): void => {
    setAttachments((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((item) => item.id !== id);
    });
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
    : error;
  const readyAttachments = attachments
    .filter(
      (item): item is PendingAttachment & { readonly uploaded: GroupAttachment } =>
        item.status === "ready" && item.uploaded !== undefined,
    )
    .map((item) => item.uploaded);
  const hasDraft = text.trim().length > 0 || attachments.length > 0;
  const canSend =
    !sending &&
    readyAttachments.length === attachments.length &&
    (text.trim().length > 0 || readyAttachments.length > 0);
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

  const handleSend = useCallback(async (): Promise<void> => {
    if (sendingRef.current) return;
    const currentAttachments = attachmentsRef.current;
    const currentReadyAttachments = currentAttachments
      .filter(
        (item): item is PendingAttachment & { readonly uploaded: GroupAttachment } =>
          item.status === "ready" && item.uploaded !== undefined,
      )
      .map((item) => item.uploaded);
    if (currentReadyAttachments.length !== currentAttachments.length) return;
    const currentDraft = draftRef.current;
    if (currentDraft.text.trim().length === 0 && currentReadyAttachments.length === 0) return;
    const currentContent = serializeMentionDraft(currentDraft, roomRef.current.members);
    const currentReplyTarget = replyTargetRef.current;
    // Recompute recipients from the exact content being sent (voice insertText + submit
    // updates draftRef synchronously before React re-renders derived refs).
    const currentDerived = deriveGroupComposerReplyTarget({
      room: displayRoomRef.current,
      content: currentContent,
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
    const useFresh =
      workbenchFreshSupportedRef.current && freshContextRef.current && currentFreshTarget !== null;
    const focusedOverrideTargetIds = focusedOverrideApplies ? [currentFocused.memberId] : undefined;
    const explicitTargetIds = useFresh ? [currentFreshTarget.memberId] : focusedOverrideTargetIds;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    try {
      await onSendRef.current({
        content: currentContent,
        ...(currentReadyAttachments.length > 0 ? { attachments: currentReadyAttachments } : {}),
        ...(currentReplyTarget ? { replyToSeq: currentReplyTarget.seq } : {}),
        ...(useFresh ? { freshContext: true } : {}),
        ...(explicitTargetIds ? { targetMemberIds: explicitTargetIds } : {}),
      });
      updateDraft({ text: "", spans: [] });
      setFreshContext(false);
      setAttachments([]);
      revokeAllPreviews();
      setMentionMatch(null);
      onClearReplyRef.current();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(translateRef.current("composer.postFailed", { message: msg }));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [updateDraft, revokeAllPreviews]);

  const voiceActions = useMemo<VoiceComposerActions>(
    () => ({
      captureInsertion: (placement) => {
        const len = draftRef.current.text.length;
        if (placement === "end") {
          return { start: len, end: len, draftRev: draftRevRef.current };
        }
        const el = textareaRef.current;
        const start = el?.selectionStart ?? len;
        const end = el?.selectionEnd ?? len;
        return { start, end, draftRev: draftRevRef.current };
      },
      insertText: (insertedText: string, span: VoiceInsertionSpan) => {
        if (!mountedRef.current || sendingRef.current) return false;
        if (span.draftRev !== draftRevRef.current) return false;
        const { draft: nextDraft, nextCursor } = spliceMentionDraft(
          draftRef.current,
          span.start,
          span.end,
          insertedText,
        );
        updateDraft(nextDraft);
        setError(null);
        setMentionMatch(null);
        const el = textareaRef.current;
        if (el && typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            if (!mountedRef.current) return;
            if (document.activeElement === el) {
              el.setSelectionRange(nextCursor, nextCursor);
            }
          });
        }
        return true;
      },
      persistDraft: () => {},
      submit: () => {
        void handleSend();
      },
    }),
    [handleSend, updateDraft],
  );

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
    replyTarget === null
      ? ""
      : ((replyTarget.senderMemberId !== undefined
          ? memberById.get(replyTarget.senderMemberId)?.displayName
          : undefined) ??
        replyTarget.senderName ??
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
    setError(null);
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
          {replyTarget !== null && (
            <div className={css.replyBar}>
              <span className={css.replyBarText}>
                {t("timeline.replyingTo", {
                  seq: String(replyTarget.seq),
                  sender: replyTargetSender,
                })}
              </span>
              <button
                type="button"
                className={css.replyCancelBtn}
                aria-label={t("composer.replyCancel")}
                onClick={onClearReply}
              >
                <IconCloseOutlineRegular size={12} />
              </button>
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
              updateDraft({ text: nextVal, spans: nextSpans });
              setError(null);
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
                        disabled={sending || attachments.length >= MAX_ATTACHMENTS}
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
                        disabled={sending || attachments.length >= MAX_ATTACHMENTS}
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
