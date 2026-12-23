/** Display-only projection; message actions retain the complete logged notice text. */
import { type MouseEvent, useSyncExternalStore } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { encodeThreadLinkComponent } from "@codexhost/shared-contracts/constants";
import type {
  ParsedThreadWatchNoticeSection,
  ThreadWatchSetMemberOutcome,
  ThreadWatchSetNoticeEntry,
  ThreadWatchSetReason,
  ThreadWatchSetSummary,
} from "@codexhost/shared-contracts";
import {
  IconBellOutlineRegular,
  MarkdownAnchor,
  ReferenceIconRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatKey } from "../locale.ts";
import type { ChatLinks, ChatViewSlotProps } from "../contract/slots.ts";
import css from "./ThreadWatchNotice.module.css";

const noChanges = () => () => {};

const OUTCOME_KEY: Record<ThreadWatchSetMemberOutcome, ChatKey> = {
  completed: "message.watch.completed",
  failed: "message.watch.failed",
  interrupted: "message.watch.interrupted",
  needsInput: "message.watch.needsInput",
  timedOut: "message.watch.timedOut",
  unreadable: "message.watch.unreadable",
  notFound: "message.watch.notFound",
  pending: "message.watch.pending",
  running: "message.watch.running",
  cancelled: "message.watch.cancelled",
};

const REASON_KEY: Record<ThreadWatchSetReason, ChatKey> = {
  allCompleted: "message.watch.set.reason.allCompleted",
  watchTimedOut: "message.watch.set.reason.watchTimedOut",
  memberFailed: "message.watch.set.reason.memberFailed",
  memberInterrupted: "message.watch.set.reason.memberInterrupted",
  memberNeedsInput: "message.watch.set.reason.memberNeedsInput",
  memberTimedOut: "message.watch.set.reason.memberTimedOut",
  memberUnreadable: "message.watch.set.reason.memberUnreadable",
  memberNotFound: "message.watch.set.reason.memberNotFound",
  memberCancelled: "message.watch.set.reason.memberCancelled",
};

/** Hide agent-only CLI answer directives in the human Web UI where "Open session" is shown. */
const AGENT_NEEDS_INPUT_CLI_NOTE =
  /^(?:Waiting for an answer[^.]*\.\s*)?Read the (?:current )?[Qq]uestion with [`']codexhost thread read /u;

function displayNoteForEntry(entry: ThreadWatchSetNoticeEntry): string | undefined {
  if (entry.note === undefined) return undefined;
  if (entry.outcome === "needsInput" && AGENT_NEEDS_INPUT_CLI_NOTE.test(entry.note)) {
    return undefined;
  }
  return entry.note;
}

function WatchSetHeader({
  watchSet,
  t,
}: {
  watchSet: ThreadWatchSetSummary;
  t: ChatViewSlotProps["t"];
}) {
  const countText = t("message.watch.set.count", {
    completed: watchSet.completedCount,
    total: watchSet.totalCount,
  });
  return (
    <div
      className={css.summaryRow}
      data-thread-watch-set={watchSet.watchSetId}
      data-watch-set-reason={watchSet.reason}
    >
      <div className={css.summaryHeading}>
        <span className={css.summaryLabel}>{t("message.watch.set.label")}</span>
        <span className={css.summaryDot} aria-hidden="true">
          ·
        </span>
        <span className={css.summaryReason} data-reason={watchSet.reason}>
          {t(REASON_KEY[watchSet.reason])}
        </span>
      </div>
      <span className={css.summaryCount} title={watchSet.watchSetId}>
        {countText}
      </span>
    </div>
  );
}

function NoticeEntry({
  entry,
  links,
  sessionId,
  t,
}: {
  entry: ThreadWatchSetNoticeEntry;
  links: ChatLinks | undefined;
  sessionId: SessionId | undefined;
  t: ChatViewSlotProps["t"];
}) {
  const target =
    entry.outcome === "notFound" || sessionId === undefined
      ? undefined
      : links?.watchTarget?.(sessionId, entry.threadId, entry.hostId);
  const href =
    target?.href ??
    (entry.hostId
      ? `thread://${encodeThreadLinkComponent(entry.threadId)}?hostId=${encodeThreadLinkComponent(entry.hostId)}`
      : `codex://threads/${encodeThreadLinkComponent(entry.threadId)}`);
  const title = () => links?.describe?.(href)?.title;
  const currentTitle = useSyncExternalStore(links?.resolve.subscribe ?? noChanges, title, title);
  const known = currentTitle !== undefined;
  const displayTitle = currentTitle ?? entry.label;
  const handleOpen =
    target === undefined
      ? undefined
      : (event: MouseEvent<HTMLAnchorElement>) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          target.open();
        };
  const displayNote = displayNoteForEntry(entry);
  return (
    <li className={css.entry} data-thread-watch-entry={entry.threadId}>
      <div className={css.line}>
        {known ? links?.describe?.(href)?.icon : <ReferenceIconRegular kind="session" size={14} />}
        {target !== undefined ? (
          <a
            className={css.titleLink}
            href={target.sessionUrl}
            title={displayTitle}
            onClick={handleOpen}
          >
            {displayTitle}
          </a>
        ) : (
          <span className={css.title} title={displayTitle}>
            {displayTitle}
          </span>
        )}
        <span className={css.outcome} data-outcome={entry.outcome}>
          {t(OUTCOME_KEY[entry.outcome])}
        </span>
        {target !== undefined ? (
          <span className={css.open}>
            <a href={target.sessionUrl} onClick={handleOpen}>
              {t("message.watch.open")}
            </a>
          </span>
        ) : (
          entry.outcome !== "notFound" &&
          known && (
            <span className={css.open}>
              <MarkdownAnchor href={href} glyph={false}>
                {[t("message.watch.open")]}
              </MarkdownAnchor>
            </span>
          )
        )}
      </div>
      {displayNote !== undefined && <div className={css.note}>{displayNote}</div>}
    </li>
  );
}

export function ThreadWatchNotice({
  sections,
  links,
  sessionId,
  t,
}: {
  sections: readonly ParsedThreadWatchNoticeSection[];
  links: ChatLinks | undefined;
  sessionId?: SessionId | undefined;
  t: ChatViewSlotProps["t"];
}) {
  const hasWatchSet = sections.some((section) => section.kind === "watchSet");
  return (
    <div
      className={hasWatchSet ? `${css.card} ${css.cardWatchSet}` : css.card}
      data-thread-watch-notice
      data-has-watch-set={hasWatchSet || undefined}
    >
      <IconBellOutlineRegular className={css.bell} />
      <div className={css.body}>
        {sections.map((section, sectionIndex) => (
          <div className={css.section} key={sectionIndex}>
            {section.kind === "watchSet" && <WatchSetHeader watchSet={section.watchSet} t={t} />}
            <ul className={css.list}>
              {section.entries.map((entry, entryIndex) => (
                <NoticeEntry
                  key={entryIndex}
                  entry={entry}
                  links={links}
                  sessionId={sessionId}
                  t={t}
                />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}
