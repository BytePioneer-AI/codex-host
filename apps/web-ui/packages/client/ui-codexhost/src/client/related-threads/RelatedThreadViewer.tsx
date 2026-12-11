import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type {
  RelatedThreadImage,
  RelatedThreadSummary,
  RelatedThreadTarget,
  RelatedThreadTurn,
} from "@codexhost/shared-contracts";
import {
  IconAgentPresetOutlineRegular,
  IconNewChatOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { ImageLoader } from "@deepseek-ai/dsh-client-ui-attachment";
import type { ImageAttachmentRef, SessionEvent } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import { SubagentAvatar } from "./SubagentAvatar.tsx";
import { readRelatedThread } from "./related-threads-api.ts";
import { rereadRelatedImage, type ImageLocation } from "./related-threads-image-retry.ts";
import { parseRelatedThreadAddress } from "./related-threads-address.ts";
import { RELATED_THREADS_LOCALE_NS, relatedEffortLabel } from "./related-threads-locales.ts";
import type { RelatedThreadsStore } from "./related-threads-store.ts";
import {
  formatElapsedDuration,
  formatRelatedRelativeTime,
  isActiveRelatedStatus,
} from "./subagent-group-model.ts";
import css from "./RelatedThreadViewer.module.css";

export type RelatedThreadPanelNavParams =
  { readonly mode: "list" } | { readonly mode: "detail"; readonly target: RelatedThreadTarget };

export interface RelatedThreadViewerInjected {
  readonly store: RelatedThreadsStore;
  readonly getLocale: () => string;
}

export type RelatedThreadViewerProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsRenderSlots<"conversation.chat.readonly"> &
  RelatedThreadViewerInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

export type RelatedThreadTabTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> &
  RelatedThreadViewerInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

/** Crisp 15px left arrow matching Codex Desktop's 39px detail back header. */
function BackArrowIcon(): ReactNode {
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M10.25 3.5 5.75 8l4.5 4.5"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M6.25 8h6.25" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
    </svg>
  );
}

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

function resolveNavTarget(contentId: string, params: unknown): RelatedThreadTarget | null {
  if (params && typeof params === "object") {
    const candidate = params as Partial<RelatedThreadPanelNavParams>;
    if (candidate.mode === "list") return null;
    if (candidate.mode === "detail" && candidate.target) {
      return candidate.target;
    }
  }
  return parseRelatedThreadAddress(contentId) ?? null;
}

export function RelatedThreadTabTitle({ t }: RelatedThreadTabTitleProps): ReactNode {
  const title = t("panel.tab.title");
  return (
    <>
      <IconAgentPresetOutlineRegular size={14} className={css.tabTitleIcon} />
      <span className={css.tabTitleText} title={title}>
        {title}
      </span>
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

function RelatedThreadListView({
  sessionId,
  store,
  locale,
  onSelect,
  t,
}: {
  readonly sessionId: string;
  readonly store: RelatedThreadsStore;
  readonly locale: string;
  readonly onSelect: (target: RelatedThreadTarget) => void;
  readonly t: RelatedThreadViewerProps["t"];
}): ReactNode {
  const subagents = useSyncExternalStore(
    useCallback(
      (listener) => store.subscribeCatalog(sessionId, "subagent", listener),
      [store, sessionId],
    ),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
  );

  const sidechats = useSyncExternalStore(
    useCallback(
      (listener) => store.subscribeCatalog(sessionId, "sidechat", listener),
      [store, sessionId],
    ),
    useCallback(() => store.getCatalogSnapshot(sessionId, "sidechat"), [store, sessionId]),
    useCallback(() => store.getCatalogSnapshot(sessionId, "sidechat"), [store, sessionId]),
  );

  useEffect(() => {
    store.ensureLoaded(sessionId, "subagent");
    store.ensureLoaded(sessionId, "sidechat");
  }, [sessionId, store]);

  const { activeItems, doneItems } = useMemo(() => {
    const active: RelatedThreadSummary[] = [];
    const done: RelatedThreadSummary[] = [];
    for (const item of subagents.items) {
      if (isActiveRelatedStatus(item.status)) active.push(item);
      else done.push(item);
    }
    return { activeItems: active, doneItems: done };
  }, [subagents.items]);

  const hasActive = activeItems.length > 0;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const intervalMs = hasActive ? 1_000 : 60_000;
    const timer = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [hasActive]);

  const selectItem = (item: RelatedThreadSummary) => {
    onSelect({
      hostId: item.hostId,
      parentId: item.parentId,
      childId: item.childId,
      kind: item.kind,
    });
  };

  const renderRow = (item: RelatedThreadSummary, isActive: boolean): ReactNode => {
    const isSidechat = item.kind === "sidechat";
    const trailingTime = isActive
      ? item.createdAt !== undefined
        ? formatElapsedDuration(item.createdAt, nowMs)
        : t("list.status.working")
      : formatRelatedRelativeTime(item.updatedAt, nowMs, locale);

    return (
      <button
        key={`${item.kind}:${item.childId}`}
        type="button"
        className={clsx(css.listRow)}
        data-related-list-item={item.childId}
        data-related-kind={item.kind}
        onClick={() => selectItem(item)}
      >
        <span className={css.rowAvatar} aria-hidden="true">
          {isSidechat ? (
            <span className={css.sidechatIconBox}>
              <IconNewChatOutlineRegular size={15} />
            </span>
          ) : (
            <SubagentAvatar seed={item.childId} size={24} />
          )}
        </span>
        <span className={css.rowText}>
          <span className={css.rowTitle} title={item.title}>
            {item.title}
          </span>
        </span>
        <span className={css.rowTrailing}>
          {item.status === "failed" ? (
            <span className={css.rowFailedTag}>{t("list.status.failed")}</span>
          ) : null}
          <span>{trailingTime}</span>
        </span>
      </button>
    );
  };

  const hasSidechats = sidechats.items.length > 0 || sidechats.nextCursor !== null;

  return (
    <div className={css.listScroll} data-related-thread-list="">
      <div className={css.listInner}>
        <section className={css.section} data-related-list-section="active">
          <h2 className={css.sectionHeading}>
            <span>{t("list.section.active", { count: String(activeItems.length) })}</span>
          </h2>
          {activeItems.length === 0 ? (
            <div className={css.listEmpty}>{t("list.empty.active")}</div>
          ) : (
            <div className={css.rowList}>{activeItems.map((item) => renderRow(item, true))}</div>
          )}
        </section>

        <section className={css.section} data-related-list-section="done">
          <h2 className={css.sectionHeading}>
            <span>{t("list.section.done", { count: String(doneItems.length) })}</span>
          </h2>
          {subagents.status === "loading" && subagents.items.length === 0 ? (
            <div className={css.listEmpty}>{t("list.loading")}</div>
          ) : subagents.status === "error" && subagents.items.length === 0 ? (
            <div className={css.listError}>
              <span>{t("list.error")}</span>
              <button
                type="button"
                className={css.inlineAction}
                onClick={() => store.refreshCatalog(sessionId, "subagent")}
              >
                {t("list.retry")}
              </button>
            </div>
          ) : doneItems.length === 0 && !subagents.nextCursor ? (
            <div className={css.listEmpty}>{t("list.empty.done")}</div>
          ) : (
            <>
              <div className={css.rowList}>{doneItems.map((item) => renderRow(item, false))}</div>
              {subagents.nextCursor ? (
                <button
                  type="button"
                  className={css.loadMore}
                  disabled={subagents.loadingMore}
                  onClick={() => store.loadMoreCatalog(sessionId, "subagent")}
                >
                  {subagents.loadingMore ? t("list.loading") : t("list.loadMore")}
                </button>
              ) : null}
            </>
          )}
        </section>

        {hasSidechats ? (
          <section className={css.section} data-related-list-section="sidechats">
            <h2 className={css.sectionHeading}>
              <span>{t("list.section.sidechats", { count: String(sidechats.items.length) })}</span>
            </h2>
            <div className={css.rowList}>
              {sidechats.items.map((item) => renderRow(item, isActiveRelatedStatus(item.status)))}
            </div>
            {sidechats.nextCursor ? (
              <button
                type="button"
                className={css.loadMore}
                disabled={sidechats.loadingMore}
                onClick={() => store.loadMoreCatalog(sessionId, "sidechat")}
              >
                {sidechats.loadingMore ? t("list.loading") : t("list.loadMore")}
              </button>
            ) : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}

function RelatedThreadDetailView({
  target,
  store,
  renderSlot,
  onBack,
  t,
}: {
  readonly target: RelatedThreadTarget;
  readonly store: RelatedThreadsStore;
  readonly renderSlot: RelatedThreadViewerProps["renderSlot"];
  readonly onBack: () => void;
  readonly t: RelatedThreadViewerProps["t"];
}): ReactNode {
  const snapshot = useSyncExternalStore(
    useCallback((listener) => store.subscribeViewer(target, listener), [store, target]),
    useCallback(() => store.getViewerSnapshot(target), [store, target]),
    useCallback(() => store.getViewerSnapshot(target), [store, target]),
  );

  const imagePageCursors = useMemo(() => new WeakMap<RelatedThreadTurn, string>(), []);

  const assembled = useMemo(() => assembleReadOnlyTranscript(snapshot.turns), [snapshot.turns]);

  const loadImage = useMemo<ImageLoader>(() => {
    const loader = (async (attachment: ImageAttachmentRef): Promise<string> => {
      const entry = assembled.images.get(attachment.attachmentId);
      if (entry?.image.available && entry.image.url) return entry.image.url;
      if (!entry || !entry.itemId) throw new Error("Related image unavailable");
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
            page.hostId === target.hostId &&
            page.parentId === target.parentId &&
            page.childId === target.childId &&
            page.kind === target.kind
          ) {
            if (page.epoch !== snapshot.epoch) {
              store.noteAuxiliaryHistoryEpochChanged(target, snapshot.epoch);
            } else if (page.bodyUnavailableReason === "unknown-inherited-boundary") {
              store.noteAuxiliaryHistoryBoundaryUnavailable(target, snapshot.epoch);
            }
          }
          return page;
        },
        target,
        snapshot.epoch,
        location,
        imagePageCursors.get(turn),
        snapshot.turns[0]?.id,
        controller.signal,
      ).catch((error: unknown) => {
        store.noteAuxiliaryHistoryReadFailure(target, snapshot.epoch, error);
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
  }, [assembled.images, target, snapshot, store, imagePageCursors]);

  const loadOlder = async () => {
    const cursor = snapshot.nextCursor;
    const firstId = snapshot.turns[0]?.id;
    if (!cursor || !firstId || snapshot.loadingOlder) return;
    await store.loadOlderTurns(target);
    const after = store.getViewerSnapshot(target);
    if (after.epoch !== snapshot.epoch || after.nextCursor === cursor) return;
    const boundary = after.turns.findIndex((turn) => turn.id === firstId);
    if (boundary > 0) {
      for (let i = 0; i < boundary; i++) imagePageCursors.set(after.turns[i]!, cursor);
    }
  };

  const summary = snapshot.summary;
  const status = summary?.status ?? "unknown";
  const titleText = summary?.title ?? target.childId;
  const effortText = relatedEffortLabel(summary?.reasoningEffort, t);
  const metaParts = [summary?.model?.trim(), effortText].filter((part): part is string =>
    Boolean(part),
  );
  const metaText = metaParts.join(" · ");

  const isTerminalUnavailable =
    snapshot.status === "unavailable" ||
    snapshot.status === "error" ||
    snapshot.bodyUnavailableReason !== undefined;

  const topBanner = (
    <>
      {snapshot.status === "reconnecting" ? (
        <div className={css.statusBanner}>{t("status.reconnecting")}</div>
      ) : null}
      {snapshot.status === "ready" && !snapshot.liveSupported && status === "running" ? (
        <div className={css.statusBanner}>
          <span>{t("viewer.snapshotOnly")}</span>
          <button
            type="button"
            className={css.inlineAction}
            onClick={() => void store.refreshViewer(target)}
          >
            {t("viewer.refresh")}
          </button>
        </div>
      ) : null}
      {snapshot.status === "ready" && snapshot.manualRefreshFailed ? (
        <div className={css.statusBanner} role="status">
          <span>{t("viewer.refreshFailed")}</span>
          <button
            type="button"
            className={css.inlineAction}
            onClick={() => void store.refreshViewer(target)}
          >
            {t("list.retry")}
          </button>
        </div>
      ) : null}
      {snapshot.olderErrorMessage !== undefined ? (
        <div className={css.statusBanner} role="status">
          <span>{t("viewer.olderError")}</span>
          <button type="button" className={css.inlineAction} onClick={() => void loadOlder()}>
            {t("list.retry")}
          </button>
        </div>
      ) : null}
    </>
  );

  return (
    <>
      <div className={css.detailHeader} data-related-detail-header="">
        <button
          type="button"
          className={css.backButton}
          data-related-back=""
          aria-label={t("viewer.back")}
          title={t("viewer.back")}
          onClick={onBack}
        >
          <BackArrowIcon />
        </button>
        <span className={css.rowAvatar} aria-hidden="true">
          {target.kind === "sidechat" ? (
            <span className={css.sidechatIconBox}>
              <IconNewChatOutlineRegular size={15} />
            </span>
          ) : (
            <SubagentAvatar seed={target.childId} size={24} />
          )}
        </span>
        <span className={css.detailTitle} title={titleText}>
          {titleText}
        </span>
        {metaText ? (
          <span className={css.detailMeta} title={metaText}>
            {metaText}
          </span>
        ) : null}
      </div>

      {isTerminalUnavailable ? (
        <div className={css.fallbackBody}>
          {topBanner}
          {snapshot.status === "unavailable" || snapshot.status === "error" ? (
            <div className={css.statusBanner}>
              <span>{t("viewer.unavailable")}</span>
              <button
                type="button"
                className={css.inlineAction}
                onClick={() => void store.refreshViewer(target)}
              >
                {t("list.retry")}
              </button>
            </div>
          ) : (
            <div
              className={css.statusBanner}
              data-related-body-unavailable={snapshot.bodyUnavailableReason}
            >
              <span>
                {snapshot.bodyUnavailableReason === "unknown-inherited-boundary"
                  ? t("viewer.unknownBoundaryUnavailable")
                  : t("viewer.coldReadUnavailable")}
              </span>
            </div>
          )}
        </div>
      ) : (
        <div key={`${target.kind}:${target.childId}`} className={css.transcriptHost}>
          {renderSlot("conversation.chat.readonly", {
            readOnlyId: `readonly:${target.kind}:${target.childId}`,
            events: assembled.events,
            running: status === "running",
            turnTimes: assembled.turnTimes,
            turnChanges: assembled.turnChanges,
            loadImage,
            topBanner,
            hasOlder: snapshot.hasOlder,
            loadingOlder: snapshot.loadingOlder,
            loadOlderLabel: t("viewer.loadOlder"),
            loadingOlderLabel: t("list.loading"),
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
    </>
  );
}

export function RelatedThreadViewer({
  sessionId,
  useTabInfo,
  renderSlot,
  store,
  getLocale,
  t,
}: RelatedThreadViewerProps): ReactNode {
  const { tab } = useTabInfo();
  const navRevision = tab.navigation.revision;
  const navParams = tab.navigation.params;
  const navTarget = useMemo(
    () => resolveNavTarget(tab.contentId, navParams),
    [tab.contentId, navParams],
  );

  const [selectedTarget, setSelectedTarget] = useState<RelatedThreadTarget | null>(navTarget);

  useEffect(() => {
    setSelectedTarget(navTarget);
  }, [navRevision, navTarget, sessionId]);

  const effectiveTarget =
    selectedTarget !== null && selectedTarget.parentId === sessionId ? selectedTarget : null;

  return (
    <div
      className={css.root}
      data-related-thread-viewer={effectiveTarget ? effectiveTarget.kind : "list"}
      data-related-thread-child={effectiveTarget?.childId}
    >
      {effectiveTarget ? (
        <RelatedThreadDetailView
          target={effectiveTarget}
          store={store}
          renderSlot={renderSlot}
          onBack={() => setSelectedTarget(null)}
          t={t}
        />
      ) : (
        <RelatedThreadListView
          sessionId={sessionId}
          store={store}
          locale={getLocale()}
          onSelect={setSelectedTarget}
          t={t}
        />
      )}
    </div>
  );
}
