/** Display-only projection of a `<codexhost_group>` wake message inside a member's own Thread. */
import { useState, type ReactNode } from "react";
import {
  splitGroupMentionSegments,
  type ParsedGroupContextEntry,
  type ParsedGroupContextMessage,
} from "@codexhost/shared-contracts";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import css from "./GroupContextMessage.module.css";

function GroupIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="6" cy="5.5" r="2.25" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M2.25 12.75c0-1.95 1.68-3.25 3.75-3.25s3.75 1.3 3.75 3.25"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <circle cx="11.25" cy="6.25" r="1.75" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M11.25 9.75c1.45 0 2.75.95 2.75 2.5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

function formatSender(entry: ParsedGroupContextEntry, t: ChatViewSlotProps["t"]): string {
  if (entry.senderType === "user" || entry.from === "user") return t("message.group.you");
  return entry.from.replace(/^@/u, "");
}

function renderGroupMentions(text: string): ReactNode {
  const segments = splitGroupMentionSegments(text);
  if (segments.length === 1 && segments[0]?.kind === "text") return text;
  return segments.map((segment, index) =>
    segment.kind === "mention" ? (
      <span key={index} className={css.mentionChip} data-group-mention={segment.target}>
        @{segment.label}
      </span>
    ) : (
      <span key={index}>{segment.text}</span>
    ),
  );
}

export function GroupContextMessage({
  context,
  t,
}: {
  readonly context: ParsedGroupContextMessage;
  readonly t: ChatViewSlotProps["t"];
}): ReactNode {
  const [contextOpen, setContextOpen] = useState(false);
  const lastEntry = context.messages.at(-1);
  const earlierEntries = context.messages.slice(0, -1);

  return (
    <div className={css.card} data-group-context-message>
      <div className={css.header}>
        <span className={css.badge}>
          <GroupIcon />
          <span>{t("message.group.from", { room: context.roomTitle })}</span>
        </span>
      </div>

      {earlierEntries.length > 0 && (
        <div className={css.contextSection}>
          <button
            type="button"
            className={css.contextToggle}
            aria-expanded={contextOpen}
            onClick={() => setContextOpen((open) => !open)}
          >
            <span>{t("message.group.contextCount", { count: earlierEntries.length })}</span>
            {contextOpen ? (
              <IconChevronUpOutlineRegular size={12} />
            ) : (
              <IconChevronDownOutlineRegular size={12} />
            )}
          </button>
          {contextOpen && (
            <ul className={css.contextList}>
              {earlierEntries.map((entry, idx) => (
                <li key={entry.seq ?? idx} className={css.contextItem}>
                  <span className={css.contextSender}>{formatSender(entry, t)}</span>
                  <span className={css.contextBody}>{renderGroupMentions(entry.content)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {lastEntry ? (
        <div className={css.triggerBody}>
          {lastEntry.senderType !== "user" && lastEntry.from !== "user" && (
            <span className={css.triggerSender}>
              {t("message.group.senderPrefix", { sender: formatSender(lastEntry, t) })}
            </span>
          )}
          <span className={css.triggerText}>{renderGroupMentions(lastEntry.content)}</span>
        </div>
      ) : null}
    </div>
  );
}
