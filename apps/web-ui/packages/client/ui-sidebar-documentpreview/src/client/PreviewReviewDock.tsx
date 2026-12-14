/** Collapsible multi-file Review Dock docked at the bottom of TextPreview. */
import { useMemo, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  FileTypeIcon,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseFillRegular,
  classifyFileType,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  formatLineRangeLabel,
  formatReviewDockPayload,
  groupReviewCommentsByFile,
  sharedReviewDockStore,
  type ReviewDockStore,
} from "./review-dock-store.ts";
import css from "./PreviewReviewDock.module.css";

export function PreviewReviewDock({
  sessionId,
  store = sharedReviewDockStore,
  onOpenLocation,
  onInsertAll,
  onSendAll,
  t,
}: {
  readonly sessionId: string;
  readonly store?: ReviewDockStore;
  readonly onOpenLocation: (filePath: string, line?: number) => void;
  readonly onInsertAll: (payload: string) => boolean;
  readonly onSendAll: (payload: string) => boolean;
  readonly t: TranslateNS<"sidebarDocumentPreview">;
}): ReactNode {
  const comments = useSyncExternalStore(
    (listener) => store.subscribe(sessionId, listener),
    () => store.getComments(sessionId),
    () => store.getComments(sessionId),
  );
  const [expanded, setExpanded] = useState(true);
  const [deliveryError, setDeliveryError] = useState(false);

  const groups = useMemo(() => groupReviewCommentsByFile(comments), [comments]);

  if (comments.length === 0) return null;

  const handleInsertAll = (): void => {
    const payload = formatReviewDockPayload(comments);
    if (payload === "") return;
    const ok = onInsertAll(payload);
    if (ok) {
      setDeliveryError(false);
      store.clearSession(sessionId);
    } else {
      setDeliveryError(true);
    }
  };

  const handleSendAll = (): void => {
    const payload = formatReviewDockPayload(comments);
    if (payload === "") return;
    const ok = onSendAll(payload);
    if (ok) {
      setDeliveryError(false);
      store.clearSession(sessionId);
    } else {
      setDeliveryError(true);
    }
  };

  return (
    <section
      className={css.dock}
      aria-label={t("review.dockTitle")}
      data-preview-review-dock=""
      data-expanded={expanded ? "true" : "false"}
    >
      <div className={css.dockHeader}>
        <button
          type="button"
          className={css.dockToggle}
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((value) => !value);
          }}
        >
          <span className={css.dockChevron} aria-hidden="true">
            {expanded ? (
              <IconChevronDownOutlineRegular size={12} />
            ) : (
              <IconChevronRightOutlineRegular size={12} />
            )}
          </span>
          <span className={css.dockTitle}>{t("review.dockTitle")}</span>
          <span className={css.dockCount}>{comments.length}</span>
          <span className={css.dockFileCount}>
            {t("review.fileCount", { count: groups.length })}
          </span>
        </button>

        <div className={css.dockActions}>
          <button
            type="button"
            className={css.dockGhostAction}
            onClick={() => {
              setDeliveryError(false);
              store.clearSession(sessionId);
            }}
          >
            {t("review.clear")}
          </button>
          <button
            type="button"
            className={css.dockSecondaryAction}
            data-review-dock-action="insert"
            onClick={handleInsertAll}
          >
            {t("review.insertAll")}
          </button>
          <button
            type="button"
            className={css.dockPrimaryAction}
            data-review-dock-action="send"
            onClick={handleSendAll}
          >
            {t("review.sendAll")}
          </button>
        </div>
      </div>

      {deliveryError && (
        <p className={css.dockNotice} role="alert">
          {t("review.composerUnavailable")}
        </p>
      )}

      {expanded && (
        <div className={css.dockBody}>
          {groups.map((group) => {
            const fileName = group.filePath.split(/[\\/]/u).at(-1) ?? group.filePath;
            return (
              <div key={group.filePath} className={css.fileGroup} data-review-file={group.filePath}>
                <div className={css.fileGroupHeader}>
                  <button
                    type="button"
                    className={css.fileGroupButton}
                    title={group.filePath}
                    onClick={() => {
                      onOpenLocation(group.filePath, group.comments[0]?.startLine);
                    }}
                  >
                    <FileTypeIcon
                      kind={classifyFileType(fileName)}
                      size={14}
                      className={css.fileIcon}
                    />
                    <span className={css.fileGroupPath}>{group.filePath}</span>
                    <span className={css.fileGroupCount}>{group.comments.length}</span>
                  </button>
                </div>
                <ul className={css.commentList}>
                  {group.comments.map((item) => {
                    const range = formatLineRangeLabel(item.startLine, item.endLine);
                    const excerpt = item.code.replace(/\s+/gu, " ").trim();
                    return (
                      <li key={item.id} className={css.commentItem}>
                        <div className={css.commentMeta}>
                          <button
                            type="button"
                            className={css.lineJumpButton}
                            onClick={() => {
                              onOpenLocation(item.filePath, item.startLine);
                            }}
                          >
                            {range}
                          </button>
                          {excerpt !== "" && <code className={css.itemExcerpt}>{excerpt}</code>}
                          <button
                            type="button"
                            className={css.removeItemButton}
                            aria-label={t("review.removeComment")}
                            onClick={() => {
                              store.removeComment(sessionId, item.id);
                            }}
                          >
                            <IconCloseFillRegular size={13} />
                          </button>
                        </div>
                        <p className={css.commentText}>{item.comment}</p>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
