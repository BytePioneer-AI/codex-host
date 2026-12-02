/** Group Chat bottom composer: avatar quick-pick bar, @all, inline unmentionedPolicy selector, and @ autocomplete. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import type {
  GroupMember,
  GroupMessage,
  GroupRoom,
  GroupUnmentionedPolicy,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  MenuItemButton,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import css from "./GroupChatPage.module.css";

export interface GroupComposerProps {
  readonly room: GroupRoom;
  readonly replyTarget: GroupMessage | null;
  readonly onClearReply: () => void;
  readonly onSend: (payload: { content: string; replyToSeq?: number }) => Promise<void>;
  readonly onChangePolicy: (policy: GroupUnmentionedPolicy) => Promise<void>;
  readonly t: TranslateNS<"codexhostGroups">;
}

interface MentionMatch {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

function detectActiveMention(value: string, cursor: number): MentionMatch | null {
  const before = value.slice(0, cursor);
  const match = /(^|[\s(（[【])@([a-z0-9_-]*)$/iu.exec(before);
  if (!match) return null;
  const query = match[2] ?? "";
  const start = cursor - query.length - 1;
  return { start, end: cursor, query: query.toLowerCase() };
}

export function GroupComposer({
  room,
  replyTarget,
  onClearReply,
  onSend,
  onChangePolicy,
  t,
}: GroupComposerProps): ReactNode {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [policyMenuOpen, setPolicyMenuOpen] = useState(false);
  const [mentionMatch, setMentionMatch] = useState<MentionMatch | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const activeMembers = useMemo<GroupMember[]>(
    () => room.members.filter((m) => m.status === "active"),
    [room.members],
  );

  // Auto-prepend `@handle ` when user clicks Reply on an agent message.
  useEffect(() => {
    if (!replyTarget) return;
    const handle = replyTarget.senderHandle;
    if (handle) {
      setText((prev) => {
        const token = `@${handle}`;
        if (prev.includes(token)) return prev;
        return prev.trim().length === 0 ? `${token} ` : `${token} ${prev}`;
      });
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.selectionStart = el.value.length;
        el.selectionEnd = el.value.length;
      }
    });
  }, [replyTarget]);

  // Auto-resize textarea height cleanly.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(168, Math.max(24, el.scrollHeight))}px`;
  }, [text]);

  const mentionCandidates = useMemo(() => {
    if (!mentionMatch) return [];
    const q = mentionMatch.query;
    const items: Array<
      | { readonly kind: "member"; readonly member: GroupMember; readonly insert: string }
      | { readonly kind: "all"; readonly insert: string }
    > = [];
    for (const member of activeMembers) {
      if (
        q === "" ||
        member.handle.toLowerCase().includes(q) ||
        member.displayName.toLowerCase().includes(q)
      ) {
        items.push({ kind: "member", member, insert: `@${member.handle} ` });
      }
    }
    if (activeMembers.length > 0 && (q === "" || "all".startsWith(q) || "所有人".includes(q))) {
      items.push({ kind: "all", insert: "@all " });
    }
    return items;
  }, [activeMembers, mentionMatch]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionMatch?.query]);

  const insertToken = (token: string): void => {
    const el = textareaRef.current;
    const tokenWithSpace = `${token} `;
    if (!el) {
      setText((prev) =>
        prev.length === 0 || /\s$/u.test(prev)
          ? `${prev}${tokenWithSpace}`
          : `${prev} ${tokenWithSpace}`,
      );
      return;
    }
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const prefix = text.slice(0, start);
    const suffix = text.slice(end);
    const needsLeadingSpace = prefix.length > 0 && !/\s$/u.test(prefix);
    const inserted = `${needsLeadingSpace ? " " : ""}${tokenWithSpace}`;
    const next = `${prefix}${inserted}${suffix}`;
    setText(next);
    setMentionMatch(null);
    const nextCursor = prefix.length + inserted.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const applyMentionChoice = (insertText: string): void => {
    if (!mentionMatch) return;
    const next = `${text.slice(0, mentionMatch.start)}${insertText}${text.slice(mentionMatch.end)}`;
    const nextCursor = mentionMatch.start + insertText.length;
    setText(next);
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
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSend({
        content: trimmed,
        ...(replyTarget ? { replyToSeq: replyTarget.seq } : {}),
      });
      setText("");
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
        if (choice) applyMentionChoice(choice.insert);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionMatch(null);
        return;
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  return (
    <div className={css.composerDock}>
      <div className={css.composerInner}>
        {/* @ Autocomplete Popover */}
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
                <button
                  key={item.kind === "all" ? "__all__" : item.member.memberId}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  className={clsx(
                    css.mentionOption,
                    idx === mentionIndex && css.mentionOptionActive,
                  )}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMentionChoice(item.insert);
                  }}
                >
                  {item.kind === "member" ? (
                    <>
                      <MemberAvatar member={item.member} size={20} />
                      <span className={css.mentionName}>{item.member.displayName}</span>
                      <span className={css.mentionHandle}>@{item.member.handle}</span>
                    </>
                  ) : (
                    <>
                      <span className={css.mentionName}>{t("composer.all")}</span>
                      <span className={css.mentionHandle}>@all</span>
                    </>
                  )}
                </button>
              ))
            )}
          </div>
        )}

        {/* Member Avatar Quick-Pick Bar + Unmentioned Policy Dropdown */}
        <div className={css.quickBar}>
          <div className={css.quickChips}>
            {activeMembers.map((member) => (
              <button
                key={member.memberId}
                type="button"
                className={css.quickChip}
                onClick={() => insertToken(`@${member.handle}`)}
              >
                <MemberAvatar member={member} size={16} />
                <span>@{member.handle}</span>
              </button>
            ))}
            {activeMembers.length > 0 && (
              <button
                type="button"
                className={clsx(css.quickChip, css.quickChipAll)}
                onClick={() => insertToken("@all")}
              >
                {t("composer.all")}
              </button>
            )}
          </div>

          <Menu
            open={policyMenuOpen}
            onClose={() => setPolicyMenuOpen(false)}
            align="end"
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
                onClick={() => {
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
        </div>

        {replyTarget !== null && (
          <div className={css.replyBar}>
            <span className={css.replyBarText}>
              {t("timeline.replyingTo", {
                seq: String(replyTarget.seq),
                sender:
                  replyTarget.senderName ??
                  (replyTarget.senderHandle ? `@${replyTarget.senderHandle}` : t("timeline.you")),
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

        <div className={css.composerBox}>
          <textarea
            ref={textareaRef}
            rows={1}
            className={css.textarea}
            placeholder={t("composer.placeholder")}
            value={text}
            disabled={sending}
            onChange={(e) => {
              const nextVal = e.target.value;
              setText(nextVal);
              setError(null);
              setMentionMatch(
                detectActiveMention(nextVal, e.target.selectionStart ?? nextVal.length),
              );
            }}
            onClick={(e) => {
              const target = e.currentTarget;
              setMentionMatch(
                detectActiveMention(target.value, target.selectionStart ?? target.value.length),
              );
            }}
            onKeyDown={handleKeyDown}
          />
          <button
            type="button"
            className={css.sendBtn}
            disabled={sending || text.trim().length === 0}
            onClick={() => void handleSend()}
          >
            {sending ? t("composer.sending") : t("composer.send")}
          </button>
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
