/** Display-only projection; message actions retain the complete logged notice text. */
import { type MouseEvent, useSyncExternalStore } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ThreadWatchNoticeEntry } from "@codexhost/shared-contracts";
import {
  IconBellOutlineRegular,
  MarkdownAnchor,
  ReferenceIconRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatLinks, ChatViewSlotProps } from "../contract/slots.ts";
import css from "./ThreadWatchNotice.module.css";

const noChanges = () => () => {};

function NoticeEntry({
  entry,
  links,
  sessionId,
  t,
}: {
  entry: ThreadWatchNoticeEntry;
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
      ? `thread://${entry.threadId}?hostId=${encodeURIComponent(entry.hostId)}`
      : `codex://threads/${entry.threadId}`);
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
          {t(`message.watch.${entry.outcome}`)}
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
      {entry.note !== undefined && <div className={css.note}>{entry.note}</div>}
    </li>
  );
}

export function ThreadWatchNotice({
  entries,
  links,
  sessionId,
  t,
}: {
  entries: readonly ThreadWatchNoticeEntry[];
  links: ChatLinks | undefined;
  sessionId?: SessionId | undefined;
  t: ChatViewSlotProps["t"];
}) {
  return (
    <div className={css.card} data-thread-watch-notice>
      <IconBellOutlineRegular className={css.bell} />
      <ul className={css.list}>
        {entries.map((entry, index) => (
          <NoticeEntry key={index} entry={entry} links={links} sessionId={sessionId} t={t} />
        ))}
      </ul>
    </div>
  );
}
