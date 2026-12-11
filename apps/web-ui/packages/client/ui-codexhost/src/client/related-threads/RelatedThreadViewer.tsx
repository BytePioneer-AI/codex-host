import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { RelatedThreadImage, RelatedThreadTurn } from "@codexhost/shared-contracts";
import {
  IconAgentPresetOutlineRegular,
  IconNewChatOutlineRegular,
  IconRefreshOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { ImageLoader } from "@deepseek-ai/dsh-client-ui-attachment";
import type { ImageAttachmentRef, SessionEvent } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import { readRelatedThread } from "./related-threads-api.ts";
import { rereadRelatedImage, type ImageLocation } from "./related-threads-image-retry.ts";
import { parseRelatedThreadAddress } from "./related-threads-address.ts";
import { RELATED_THREADS_LOCALE_NS, relatedStatusLabel } from "./related-threads-locales.ts";
import type { RelatedThreadsStore } from "./related-threads-store.ts";
import css from "./RelatedThreadViewer.module.css";

export interface RelatedThreadViewerInjected {
  readonly store: RelatedThreadsStore;
}

export type RelatedThreadViewerProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsRenderSlots<"conversation.chat.readonly"> &
  RelatedThreadViewerInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

export type RelatedThreadTabTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> &
  RelatedThreadViewerInjected;

interface AssembledImageEntry {
  readonly image: RelatedThreadImage;
  readonly turnId: string;
  readonly itemId?: string;
  readonly index?: number;
}

interface AssembledTranscript {
  readonly events: readonly SessionEvent[];
  readonly turnTimes: Readonly<
    Record<string, { readonly start: number | null; readonly end: number | null }>
  >;
  readonly turnChanges: Readonly<Record<string, readonly unknown[]>>;
  readonly images: ReadonlyMap<string, AssembledImageEntry>;
}

/**
 * Assemble per-turn `ChThreadView`-projected events into one monotonic DSH
 * `SessionEvent[]` timeline for `conversation.chat.readonly`. Falls back to
 * minimal synthetic events only when a fixture/older server omits `projected`.
 */
function assembleReadOnlyTranscript(turns: readonly RelatedThreadTurn[]): AssembledTranscript {
  const events: SessionEvent[] = [];
  const turnTimes: Record<string, { start: number | null; end: number | null }> = {};
  const turnChanges: Record<string, readonly unknown[]> = {};
  const images = new Map<string, AssembledImageEntry>();
  let seq = 0;

  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!;
    const turnNumber = index + 1;
    const projected = turn.projected;

    if (projected && Array.isArray(projected.events) && projected.events.length > 0) {
      if (projected.turnTime) {
        turnTimes[String(turnNumber)] = projected.turnTime;
      } else if (turn.startedAt !== undefined || turn.completedAt !== undefined) {
        turnTimes[String(turnNumber)] = {
          start: turn.startedAt ?? null,
          end: turn.completedAt ?? null,
        };
      }
      if (projected.turnChanges && projected.turnChanges.length > 0) {
        turnChanges[String(turnNumber)] = projected.turnChanges;
      }
      if (projected.images) {
        for (const [attachmentId, image] of Object.entries(projected.images)) {
          const loc = projected.imageLocations?.[attachmentId];
          images.set(attachmentId, {
            image,
            turnId: turn.id,
            ...(loc !== undefined ? { itemId: loc.itemId } : {}),
            ...(loc?.index !== undefined ? { index: loc.index } : {}),
          });
        }
      }
      for (const raw of projected.events) {
        if (!raw || typeof raw !== "object") continue;
        const candidate = raw as Record<string, unknown>;
        const rawData =
          candidate.data && typeof candidate.data === "object"
            ? (candidate.data as Record<string, unknown>)
            : undefined;
        const nextSeq = ++seq;
        const nextData =
          rawData && typeof rawData.turn === "number" ? { ...rawData, turn: turnNumber } : rawData;
        events.push({
          ...candidate,
          seq: nextSeq,
          ...(nextData !== undefined ? { data: nextData } : {}),
        } as unknown as SessionEvent);
      }
      continue;
    }

    // Minimal fallback for test fixtures without `projected` events.
    const startedAt = turn.startedAt ?? Date.now();
    const completedAt = turn.completedAt ?? startedAt;
    turnTimes[String(turnNumber)] = { start: startedAt, end: completedAt };
    events.push({
      seq: ++seq,
      ts: startedAt,
      type: "turn/start",
      data: { turn: turnNumber },
    } as unknown as SessionEvent);
    let step = 0;
    for (const item of turn.items) {
      if (item.type === "userMessage") {
        const content: unknown[] = [];
        if (item.text) content.push({ type: "text", text: item.text });
        if (item.files) {
          for (const name of item.files) {
            content.push({
              type: "file",
              attachment: {
                attachmentId: `rt-fallback-file:${turn.id}:${item.itemId}:${name}`,
                name,
                bytes: 0,
                mediaType: "application/octet-stream",
              },
            });
          }
        }
        if (item.images) {
          item.images.forEach((img, idx) => {
            const attachmentId = `rt-fallback-img:${turn.id}:${item.itemId}:${String(idx)}`;
            images.set(attachmentId, {
              image: img,
              turnId: turn.id,
              itemId: item.itemId,
              index: idx,
            });
            content.push({
              type: "image",
              attachment: {
                attachmentId,
                name: img.name,
                mediaType: "image/png",
                bytes: 0,
                width: 64,
                height: 64,
              },
            });
          });
        }
        events.push({
          seq: ++seq,
          ts: startedAt,
          type: "user/message",
          data: {
            turn: turnNumber,
            message: { role: "user", content, source: { kind: "user" } },
          },
        } as unknown as SessionEvent);
      } else if (item.type === "agentMessage") {
        step += 1;
        events.push({
          seq: ++seq,
          ts: completedAt,
          type: "step/start",
          data: { turn: turnNumber, step },
        } as unknown as SessionEvent);
        events.push({
          seq: ++seq,
          ts: completedAt,
          type: "assistant/message",
          data: {
            turn: turnNumber,
            step,
            message: {
              role: "assistant",
              content: [{ type: "text", text: item.text }],
              stopReason: "stop",
            },
          },
        } as unknown as SessionEvent);
        events.push({
          seq: ++seq,
          ts: completedAt,
          type: "step/end",
          data: { turn: turnNumber, step, reason: "stop" },
        } as unknown as SessionEvent);
      }
    }
    if (turn.status !== "inProgress" && turn.status !== "running") {
      events.push({
        seq: ++seq,
        ts: completedAt,
        type: "turn/end",
        data: { turn: turnNumber, reason: turn.status === "failed" ? "error" : "stop" },
      } as unknown as SessionEvent);
    }
  }

  return { events, turnTimes, turnChanges, images };
}

export function RelatedThreadTabTitle({
  useTabInfo,
  store,
}: RelatedThreadTabTitleProps): ReactNode {
  const { tab } = useTabInfo();
  const target = useMemo(() => parseRelatedThreadAddress(tab.contentId), [tab.contentId]);
  const summary = useSyncExternalStore(
    useCallback((listener) => store.subscribeKnownSummaries(listener), [store]),
    useCallback(() => store.getKnownSummary(tab.contentId), [store, tab.contentId]),
    useCallback(() => store.getKnownSummary(tab.contentId), [store, tab.contentId]),
  );
  const title = summary?.title ?? tab.title;
  return (
    <>
      {target?.kind === "sidechat" ? (
        <IconNewChatOutlineRegular size={14} className={css.tabTitleIcon} />
      ) : (
        <IconAgentPresetOutlineRegular size={14} className={css.tabTitleIcon} />
      )}
      <span title={title}>{title}</span>
    </>
  );
}

export type RelatedThreadNoticeProps = RelatedThreadViewerInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

export function RelatedThreadNoticeToast({ store, t }: RelatedThreadNoticeProps): ReactNode {
  const notice = useSyncExternalStore(
    useCallback((listener) => store.subscribeNotice(listener), [store]),
    useCallback(() => store.getNoticeSnapshot(), [store]),
    useCallback(() => store.getNoticeSnapshot(), [store]),
  );
  if (!notice) return null;
  return (
    <div className={css.noticeToast} role="status" data-related-thread-notice="">
      <span className={css.noticeText}>{notice.message}</span>
      <button type="button" className={css.noticeDismiss} onClick={() => store.dismissNotice()}>
        {t("notice.dismiss")}
      </button>
    </div>
  );
}

export function RelatedThreadViewer({
  sessionId,
  useTabInfo,
  renderSlot,
  store,
  t,
}: RelatedThreadViewerProps): ReactNode {
  const { tab } = useTabInfo();
  const target = useMemo(() => parseRelatedThreadAddress(tab.contentId), [tab.contentId]);
  const validForParent = target !== undefined && target.parentId === sessionId;
  const effectiveTarget = validForParent ? target : undefined;

  const snapshot = useSyncExternalStore(
    useCallback(
      (listener) =>
        effectiveTarget === undefined ? () => {} : store.subscribeViewer(effectiveTarget, listener),
      [store, effectiveTarget],
    ),
    useCallback(
      () => (effectiveTarget === undefined ? null : store.getViewerSnapshot(effectiveTarget)),
      [store, effectiveTarget],
    ),
    useCallback(
      () => (effectiveTarget === undefined ? null : store.getViewerSnapshot(effectiveTarget)),
      [store, effectiveTarget],
    ),
  );

  // Older pages retain their turn objects until replacement so image retries can target the right cursor.
  const imagePageCursors = useMemo(() => new WeakMap<RelatedThreadTurn, string>(), []);

  const assembled = useMemo(
    () => assembleReadOnlyTranscript(snapshot?.turns ?? []),
    [snapshot?.turns],
  );

  const loadImage = useMemo<ImageLoader>(() => {
    const loader = (async (attachment: ImageAttachmentRef): Promise<string> => {
      const entry = assembled.images.get(attachment.attachmentId);
      if (entry?.image.available && entry.image.url) return entry.image.url;
      if (!effectiveTarget || !snapshot || !entry || !entry.itemId) {
        throw new Error("Related image unavailable");
      }
      const turn = snapshot.turns.find((row) => row.id === entry.turnId);
      if (!turn) throw new Error("Related image turn missing");
      const location: ImageLocation = {
        turnId: entry.turnId,
        itemId: entry.itemId,
        ...(entry.index !== undefined ? { index: entry.index } : {}),
      };
      const controller = new AbortController();
      const result = await rereadRelatedImage(
        async (request, pending) => {
          const page = await readRelatedThread(request, pending);
          if (
            !controller.signal.aborted &&
            page.hostId === effectiveTarget.hostId &&
            page.parentId === effectiveTarget.parentId &&
            page.childId === effectiveTarget.childId &&
            page.kind === effectiveTarget.kind
          ) {
            if (page.epoch !== snapshot.epoch) {
              store.noteAuxiliaryHistoryEpochChanged(effectiveTarget, snapshot.epoch);
            } else if (page.bodyUnavailableReason === "unknown-inherited-boundary") {
              store.noteAuxiliaryHistoryBoundaryUnavailable(effectiveTarget, snapshot.epoch);
            }
          }
          return page;
        },
        effectiveTarget,
        snapshot.epoch,
        location,
        imagePageCursors.get(turn),
        snapshot.turns[0]?.id,
        controller.signal,
      ).catch((error: unknown) => {
        store.noteAuxiliaryHistoryReadFailure(effectiveTarget, snapshot.epoch, error);
        throw error;
      });
      if (result && "available" in result && result.available && result.url) {
        return result.url;
      }
      throw new Error("Related image unavailable");
    }) as ImageLoader;
    loader.peek = (attachment: ImageAttachmentRef) => {
      const entry = assembled.images.get(attachment.attachmentId);
      return entry?.image.available ? entry.image.url : undefined;
    };
    return loader;
  }, [assembled.images, effectiveTarget, snapshot, store, imagePageCursors]);

  if (!effectiveTarget || !snapshot) {
    return (
      <div className={css.root} data-related-thread-viewer="unavailable">
        <div className={css.fallbackBody}>
          <div className={css.errorBanner}>{t("viewer.unavailable")}</div>
        </div>
        <div className={css.footer}>{t("viewer.readonlyNote")}</div>
      </div>
    );
  }

  const loadOlder = async () => {
    const cursor = snapshot.nextCursor;
    const firstId = snapshot.turns[0]?.id;
    if (!cursor || !firstId || snapshot.loadingOlder) return;
    await store.loadOlderTurns(effectiveTarget);
    const after = store.getViewerSnapshot(effectiveTarget);
    if (after.epoch !== snapshot.epoch || after.nextCursor === cursor) return;
    const boundary = after.turns.findIndex((turn) => turn.id === firstId);
    if (boundary > 0) {
      for (let i = 0; i < boundary; i++) imagePageCursors.set(after.turns[i]!, cursor);
    }
  };

  const summary = snapshot.summary;
  const kindLabel = effectiveTarget.kind === "sidechat" ? t("kind.sidechat") : t("kind.subagent");
  const status = summary?.status ?? "unknown";
  const isTerminalUnavailable =
    snapshot.status === "unavailable" ||
    snapshot.status === "error" ||
    snapshot.bodyUnavailableReason !== undefined;

  const topBanner = (
    <>
      {snapshot.status === "reconnecting" ? (
        <div className={css.reconnectingBanner}>{t("status.reconnecting")}</div>
      ) : null}
      {snapshot.status === "ready" && !snapshot.liveSupported && status === "running" ? (
        <div className={css.reconnectingBanner}>{t("viewer.snapshotOnly")}</div>
      ) : null}
      {snapshot.status === "ready" && snapshot.manualRefreshFailed ? (
        <div className={css.errorBanner} role="status">
          {t("viewer.refreshFailed")}
        </div>
      ) : null}
      {snapshot.olderErrorMessage !== undefined ? (
        <div className={css.errorBanner} role="status">
          {t("viewer.olderError")}
        </div>
      ) : null}
    </>
  );

  return (
    <div
      className={css.root}
      data-related-thread-viewer={effectiveTarget.kind}
      data-related-thread-child={effectiveTarget.childId}
    >
      <div className={css.header}>
        <div className={css.headerMain}>
          <span className={css.kindBadge}>
            {effectiveTarget.kind === "sidechat" ? (
              <IconNewChatOutlineRegular size={12} />
            ) : (
              <IconAgentPresetOutlineRegular size={12} />
            )}
            {kindLabel}
          </span>
          <div className={css.titleBlock}>
            <div className={css.title} title={summary?.title ?? effectiveTarget.childId}>
              {summary?.title ?? effectiveTarget.childId}
            </div>
            <div className={css.metaRow}>
              <span className={css.statusPill}>
                <span className={css.statusDot} data-status={status} />
                {relatedStatusLabel(status, t)}
              </span>
              {summary?.harnessName ? <span>· {summary.harnessName}</span> : null}
              {summary?.model ? <span>· {summary.model}</span> : null}
            </div>
          </div>
        </div>
        <button
          type="button"
          className={css.refreshButton}
          aria-label={t("viewer.refresh")}
          title={t("viewer.refresh")}
          onClick={() => void store.refreshViewer(effectiveTarget)}
        >
          <IconRefreshOutlineRegular size={14} />
        </button>
      </div>

      {isTerminalUnavailable ? (
        <div className={css.fallbackBody}>
          {topBanner}
          {snapshot.status === "unavailable" || snapshot.status === "error" ? (
            <div className={css.errorBanner}>{t("viewer.unavailable")}</div>
          ) : (
            <div
              className={css.errorBanner}
              data-related-body-unavailable={snapshot.bodyUnavailableReason}
            >
              {snapshot.bodyUnavailableReason === "unknown-inherited-boundary"
                ? t("viewer.unknownBoundaryUnavailable")
                : t("viewer.coldReadUnavailable")}
            </div>
          )}
        </div>
      ) : (
        <div className={css.transcriptHost}>
          {renderSlot("conversation.chat.readonly", {
            readOnlyId: `readonly:${effectiveTarget.kind}:${effectiveTarget.childId}`,
            events: assembled.events,
            running: status === "running",
            turnTimes: assembled.turnTimes,
            turnChanges: assembled.turnChanges,
            loadImage,
            topBanner,
            hasOlder: snapshot.hasOlder,
            loadingOlder: snapshot.loadingOlder,
            loadOlderLabel: t("viewer.loadOlder"),
            loadingOlderLabel: t("header.loading"),
            onLoadOlder: () => void loadOlder(),
            empty:
              snapshot.status === "loading" && snapshot.turns.length === 0 ? (
                <div className={css.emptyState}>{t("viewer.loading")}</div>
              ) : (
                <div className={css.emptyState}>{t("viewer.empty")}</div>
              ),
          })}
        </div>
      )}

      <div className={css.footer}>{t("viewer.readonlyNote")}</div>
    </div>
  );
}
