/** Group Chat bottom composer: name-first quick-pick bar, @all, inline unmentionedPolicy selector, and @name autocomplete. */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupUnmentionedPolicy,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  hasCoarsePrimaryPointer,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  MenuItemButton,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import css from "./GroupChatPage.module.css";

export interface GroupComposerSendPayload {
  readonly content: string;
  readonly replyToSeq?: number;
  readonly targetMemberIds?: string[];
  readonly mentionAll?: boolean;
}

export interface GroupComposerProps {
  readonly room: GroupRoom;
  readonly replyTarget: GroupMessage | null;
  readonly onClearReply: () => void;
  readonly onSend: (payload: GroupComposerSendPayload) => Promise<void>;
  readonly onChangePolicy: (policy: GroupUnmentionedPolicy) => Promise<void>;
  readonly t: TranslateNS<"codexhostGroups">;
}

interface MentionMatch {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

interface ComposerMentionSpan {
  readonly start: number;
  readonly end: number;
  readonly token: string;
  readonly label: string;
  readonly target: string;
}

interface MentionDraft {
  readonly text: string;
  readonly spans: readonly ComposerMentionSpan[];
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

function serializeMentionDraft(draft: MentionDraft): string {
  const sorted = [...draft.spans].sort((a, b) => a.start - b.start);
  let output = "";
  let cursor = 0;
  for (const span of sorted) {
    if (span.start < cursor || draft.text.slice(span.start, span.end) !== span.token) continue;
    output += draft.text.slice(cursor, span.start);
    output += formatGroupMemberMentionLink(span.label, span.target);
    cursor = span.end;
  }
  output += draft.text.slice(cursor);
  return output.trim();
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

export function GroupComposer({
  room,
  replyTarget,
  onClearReply,
  onSend,
  onChangePolicy,
  t,
}: GroupComposerProps): ReactNode {
  const [draft, setDraft] = useState<MentionDraft>({ text: "", spans: [] });
  const text = draft.text;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [policyMenuOpen, setPolicyMenuOpen] = useState(false);
  const [mentionMatch, setMentionMatch] = useState<MentionMatch | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setDraft({ text: "", spans: [] });
    setMentionMatch(null);
    setError(null);
  }, [room.roomId]);

  const activeMembers = useMemo<GroupMember[]>(
    () => room.members.filter((m) => m.status === "active"),
    [room.members],
  );
  const memberById = useMemo(
    () => new Map(room.members.map((m) => [m.memberId, m])),
    [room.members],
  );
  const allToken = t("composer.all");
  const allLabel = allToken.replace(/^@/u, "");

  // Auto-prepend `@displayName ` mention span when user clicks Reply on an agent message.
  useEffect(() => {
    if (!replyTarget) return;
    const targetMember =
      replyTarget.senderMemberId !== undefined
        ? memberById.get(replyTarget.senderMemberId)
        : undefined;
    const name = targetMember?.displayName ?? replyTarget.senderName;
    const targetId = targetMember?.memberId ?? replyTarget.senderMemberId;
    if (name && targetId) {
      setDraft((prev) => {
        if (prev.spans.some((span) => span.target === targetId)) return prev;
        return insertMentionInDraft(prev, 0, 0, name, targetId, false).draft;
      });
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }, [replyTarget, memberById]);

  // Auto-resize textarea height cleanly.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(168, Math.max(26, el.scrollHeight))}px`;
  }, [text]);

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
  }, [activeMembers, mentionMatch, allLabel]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionMatch?.query]);

  const insertMention = (label: string, target: string): void => {
    if (sending) return;
    const el = textareaRef.current;
    if (!el) {
      setDraft(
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
    setDraft(nextDraft);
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
    setDraft(nextDraft);
    setMentionMatch(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const handleSend = async (): Promise<void> => {
    const serialized = serializeMentionDraft(draft);
    if (!serialized || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSend({
        content: serialized,
        ...(replyTarget ? { replyToSeq: replyTarget.seq } : {}),
      });
      setDraft({ text: "", spans: [] });
      setMentionMatch(null);
      onClearReply();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(t("composer.postFailed", { message: msg }));
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return;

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
        setMentionIndex((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const choice = mentionCandidates[mentionIndex] ?? mentionCandidates[0];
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
          setDraft({ text: nextText, spans: nextSpans });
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

  return (
    <div className={css.composerDock}>
      <div className={css.composerInner}>
        {/* @ Name Autocomplete Floating Glass Popover */}
        {mentionMatch !== null && (
          <div className={css.mentionPopover} role="listbox">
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
                    aria-selected={idx === mentionIndex}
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
                      idx === mentionIndex && css.mentionOptionActive,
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
              {activeMembers.map((member) => (
                <button
                  key={member.memberId}
                  type="button"
                  className={css.quickChip}
                  disabled={sending}
                  onClick={() => insertMention(member.displayName, member.memberId)}
                >
                  <MemberAvatar member={member} size={16} />
                  <span>{member.displayName}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className={css.composerBox}>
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

          <textarea
            ref={textareaRef}
            rows={1}
            className={css.textarea}
            placeholder={t("composer.placeholder")}
            value={text}
            disabled={sending}
            onChange={(e) => {
              const nextVal = e.target.value;
              const nextSpans = reconcileMentionSpans(draft.text, nextVal, draft.spans);
              setDraft({ text: nextVal, spans: nextSpans });
              setError(null);
              setMentionMatch(
                detectActiveMention(nextVal, e.target.selectionStart ?? nextVal.length, nextSpans),
              );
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
            onKeyDown={handleKeyDown}
          />

          <div className={css.composerToolbar}>
            <Menu
              open={policyMenuOpen}
              onClose={() => setPolicyMenuOpen(false)}
              align="start"
              dense
              portal
              anchor={
                <button
                  type="button"
                  className={css.policyTrigger}
                  aria-expanded={policyMenuOpen}
                  onClick={() => setPolicyMenuOpen((v) => !v)}
                >
                  <span>{t("composer.unmentionedPrefix")}</span>
                  <span className={css.policyTriggerValue}>
                    {t(`settings.unmentioned.${room.unmentionedPolicy}`)}
                  </span>
                  <IconChevronDownOutlineRegular size={11} />
                </button>
              }
            >
              {(["none", "last_speaker", "all"] as const).map((policy) => (
                <MenuItemButton
                  key={policy}
                  onSelect={() => {
                    setPolicyMenuOpen(false);
                    if (policy !== room.unmentionedPolicy) {
                      void onChangePolicy(policy).catch(() => undefined);
                    }
                  }}
                >
                  {t(`settings.unmentioned.${policy}`)}
                </MenuItemButton>
              ))}
            </Menu>

            <button
              type="button"
              className={css.sendBtn}
              aria-label={sending ? t("composer.sending") : t("composer.send")}
              title={sending ? t("composer.sending") : t("composer.send")}
              disabled={sending || text.trim().length === 0}
              onClick={() => void handleSend()}
            >
              <svg width={15} height={15} viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 13V3.5M8 3.5L4 7.5M8 3.5L12 7.5"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
        </div>

        {error !== null && (
          <div className={css.composerError} role="alert">
            <IconWarningOutlineRegular size={13} />
            <span>{error}</span>
          </div>
        )}
      </div>
    </div>
  );
}
