import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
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
  observeComposition,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { MessageImageLoader } from "@deepseek-ai/dsh-client-ui-conversation/client";
import { MessageId } from "@deepseek-ai/dsh-llm/brand";
import { SessionSeq, type SessionEvent } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import { SubagentAvatar } from "./SubagentAvatar.tsx";
import { createSideChat, promptSideChat, readRelatedThread } from "./related-threads-api.ts";
import {
  relatedImageAt,
  rereadRelatedImage,
  type ImageLocation,
  type NextImagePage,
} from "./related-threads-image-retry.ts";
import { parseRelatedThreadAddress, RELATED_THREAD_TAB_KIND } from "./related-threads-address.ts";
import { RELATED_THREADS_LOCALE_NS, relatedEffortLabel } from "./related-threads-locales.ts";
import { isEligibleLocalParent, type RelatedThreadsStore } from "./related-threads-store.ts";
import {
  formatElapsedDuration,
  formatRelatedRelativeTime,
  isActiveRelatedStatus,
} from "./subagent-group-model.ts";
import css from "./RelatedThreadViewer.module.css";

type ImageAttachmentRef = Parameters<MessageImageLoader>[0];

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
 * minimal synthetic events when the main-view projection is unavailable.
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
          const fromItem =
            loc && image.available && image.url === undefined
              ? relatedImageAt(turn, loc)
              : undefined;
          images.set(attachmentId, {
            image: fromItem ?? image,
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

    const startedAt = turn.startedAt ?? turn.completedAt ?? 0;
    const completedAt = turn.completedAt ?? startedAt;
    turnTimes[String(turnNumber)] = {
      start: turn.startedAt ?? null,
      end: turn.completedAt ?? null,
    };
    events.push({
      seq: SessionSeq(++seq),
      time: startedAt,
      type: "turn/start",
      data: { turn: turnNumber },
    });
    let step = 0;
    for (const item of turn.items) {
      if (item.type === "userMessage") {
        const content: Array<SessionEvent<"user/message">["data"]["content"][number]> = [];
        if (item.text) content.push({ type: "text", text: item.text });
        if (item.files) {
          for (const name of item.files) {
            content.push({
              type: "file",
              attachment: {
                attachmentId:
                  `rt-fallback-file:${turn.id}:${item.itemId}:${name}` as ImageAttachmentRef["attachmentId"],
                name,
                bytes: 0,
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
                attachmentId: attachmentId as ImageAttachmentRef["attachmentId"],
                name: img.name,
                mediaType: "image/png",
                bytes: 0,
                width: 0,
                height: 0,
              },
            });
          });
        }
        events.push({
          seq: SessionSeq(++seq),
          time: startedAt,
          type: "user/message",
          surfaceOp: "append",
          data: {
            id: MessageId(`rt-fallback:${turn.id}:${item.itemId}`),
            role: "user",
            content,
            source: { kind: "user" },
          },
        });
      } else if (item.type === "agentMessage") {
        step += 1;
        events.push({
          seq: SessionSeq(++seq),
          time: completedAt,
          type: "step/start",
          data: { turn: turnNumber, step },
        });
        events.push({
          seq: SessionSeq(++seq),
          time: completedAt,
          type: "assistant/message",
          surfaceOp: "append",
          data: {
            turn: turnNumber,
            step,
            stream: [],
            message: {
              id: MessageId(`rt-fallback:${turn.id}:${item.itemId}`),
              role: "assistant",
              content: [{ type: "text", text: item.text }],
              source: { kind: "model", provider: "unknown", model: "unknown" },
            },
          },
        });
        events.push({
          seq: SessionSeq(++seq),
          time: completedAt,
          type: "step/end",
          data: { turn: turnNumber, step },
        });
      }
    }
    if (turn.status !== "inProgress" && turn.status !== "running") {
      const reason: SessionEvent<"turn/end">["data"]["reason"] =
        turn.status === "failed"
          ? { kind: "error", error: { code: "UNKNOWN", message: turn.errorMessage ?? "" } }
          : turn.status === "completed"
            ? { kind: "completed" }
            : { kind: "unknown" };
      events.push({
        seq: SessionSeq(++seq),
        time: completedAt,
        type: "turn/end",
        data: { turn: turnNumber, reason },
      });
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

  const hasActive =
    activeItems.length > 0 || sidechats.items.some((item) => isActiveRelatedStatus(item.status));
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

  const [creatingSideChat, setCreatingSideChat] = useState<"persistent" | "ephemeral" | null>(null);
  const [sideChatCreateError, setSideChatCreateError] = useState(false);
  const sessionIdRef = useRef(sessionId);
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);
  const createSideChatForParent = async (ephemeral: boolean) => {
    if (creatingSideChat) return;
    const parentSessionId = sessionId;
    setCreatingSideChat(ephemeral ? "ephemeral" : "persistent");
    setSideChatCreateError(false);
    try {
      const created = await createSideChat({
        hostId: "local",
        parentId: parentSessionId,
        kind: "sidechat",
        ...(ephemeral ? { ephemeral: true } : {}),
      });
      // The user may have switched conversations while creation was in flight;
      // navigating would open the stale parent's Side Chat under the new one.
      if (sessionIdRef.current !== parentSessionId) return;
      store.refreshCatalog(parentSessionId, "sidechat");
      onSelect(created.target);
    } catch {
      if (sessionIdRef.current === parentSessionId) setSideChatCreateError(true);
    } finally {
      setCreatingSideChat(null);
    }
  };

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

        <section className={css.section} data-related-list-section="sidechats">
          <h2 className={css.sectionHeading}>
            <span>{t("list.section.sidechats", { count: String(sidechats.items.length) })}</span>
          </h2>
          <div className={css.sidechatCreateRow}>
            <button
              type="button"
              className={css.createSideChatButton}
              disabled={creatingSideChat !== null}
              onClick={() => void createSideChatForParent(false)}
            >
              <IconNewChatOutlineRegular size={14} />
              <span>
                {creatingSideChat === "persistent" ? t("list.loading") : t("list.newSideChat")}
              </span>
            </button>
            <button
              type="button"
              className={css.createSideChatButton}
              disabled={creatingSideChat !== null}
              onClick={() => void createSideChatForParent(true)}
            >
              <span>
                {creatingSideChat === "ephemeral"
                  ? t("list.loading")
                  : t("list.newEphemeralSideChat")}
              </span>
            </button>
          </div>
          {sideChatCreateError ? (
            <div className={css.listError} role="status">
              <span>{t("list.sidechatCreateError")}</span>
            </div>
          ) : null}
          {sidechats.status === "loading" ? (
            <div className={css.listEmpty}>{t("list.loading")}</div>
          ) : null}
          {sidechats.status === "error" ? (
            <div className={css.listError} role="status">
              <span>{t("list.sidechatError")}</span>
              <button
                type="button"
                className={css.inlineAction}
                onClick={() => store.refreshCatalog(sessionId, "sidechat")}
              >
                {t("list.retry")}
              </button>
            </div>
          ) : null}
          {sidechats.items.length === 0 &&
          sidechats.status !== "loading" &&
          sidechats.status !== "error" ? (
            <div className={css.listEmpty}>{t("list.empty.sidechats")}</div>
          ) : null}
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
  const initial = useMemo(() => store.getViewerSnapshot(target), [store, target]);
  const getSnapshot = useCallback(
    () => store.getViewerSnapshot(target, initial),
    [store, target, initial],
  );
  const snapshot = useSyncExternalStore(
    useCallback((listener) => store.subscribeViewer(target, listener), [store, target]),
    getSnapshot,
    getSnapshot,
  );

  const imagePageCursors = useMemo(() => new WeakMap<RelatedThreadTurn, string>(), []);

  const { epoch, imageRetryGeneration, turns } = snapshot;
  const assembled = useMemo(() => assembleReadOnlyTranscript(turns), [turns]);
  const turnIds = useMemo(() => turns.map((turn) => turn.id), [turns]);
  const imageHistory = useMemo(
    () => ({
      signal: null as AbortSignal | null,
      generation: null as AbortSignal | null,
      combined: null as AbortSignal | null,
    }),
    [store, target],
  );
  const imageContinuations = useMemo(
    () => new Map<string, NextImagePage>(),
    [epoch, imageRetryGeneration, store, target],
  );
  useLayoutEffect(() => {
    const pending = new AbortController();
    imageHistory.signal = pending.signal;
    return () => {
      imageHistory.signal = null;
      imageHistory.generation = null;
      imageHistory.combined = null;
      pending.abort();
    };
  }, [imageHistory]);

  const loadImage = useMemo<MessageImageLoader>(() => {
    const readImage = async (attachment: ImageAttachmentRef, retry = false): Promise<string> => {
      const lifetime = imageHistory.signal;
      if (!lifetime) throw new DOMException("Related thread viewer closed", "AbortError");
      lifetime.throwIfAborted();
      const generation = store.imageHistorySignal(target);
      generation.throwIfAborted();
      // Share the abort composition for this view generation instead of creating a follower per image.
      if (imageHistory.generation !== generation || imageHistory.combined === null) {
        imageHistory.generation = generation;
        imageHistory.combined = AbortSignal.any([lifetime, generation]);
      }
      const signal = imageHistory.combined;
      const entry = assembled.images.get(attachment.attachmentId);
      if (!entry || !entry.itemId) throw new Error("Related image unavailable");
      const turn = turns.find((row) => row.id === entry.turnId);
      if (!turn) throw new Error("Related image turn missing");
      const location: ImageLocation = {
        turnId: entry.turnId,
        itemId: entry.itemId,
        ...(entry.index !== undefined ? { index: entry.index } : {}),
      };
      const locationKey = JSON.stringify([location.turnId, location.itemId, location.index]);
      const result = await rereadRelatedImage(
        async (request, pending) => {
          const page = await readRelatedThread(request, pending);
          if (
            !signal.aborted &&
            page.hostId === target.hostId &&
            page.parentId === target.parentId &&
            page.childId === target.childId &&
            page.kind === target.kind
          ) {
            if (page.epoch !== epoch) {
              store.noteAuxiliaryHistoryEpochChanged(target, epoch);
            } else if (page.bodyUnavailableReason === "unknown-inherited-boundary") {
              store.noteAuxiliaryHistoryBoundaryUnavailable(target, epoch);
            }
          }
          return page;
        },
        target,
        epoch,
        location,
        (retry ? imageContinuations.get(locationKey) : undefined) ?? imagePageCursors.get(turn),
        turns[0]?.id,
        signal,
      ).catch((error: unknown) => {
        signal.throwIfAborted();
        store.noteAuxiliaryHistoryReadFailure(target, epoch, error);
        throw error;
      });
      signal.throwIfAborted();
      if (result && "nextCursor" in result) imageContinuations.set(locationKey, result);
      else if (!signal.aborted) imageContinuations.delete(locationKey);
      if (result && "available" in result && result.available && result.url) {
        return result.url;
      }
      throw new Error("Related image unavailable");
    };
    const peek = (attachment: ImageAttachmentRef) => {
      const entry = assembled.images.get(attachment.attachmentId);
      return entry?.image.available ? entry.image.url : undefined;
    };
    const loader: MessageImageLoader = async (attachment) =>
      peek(attachment) ?? readImage(attachment);
    loader.peek = peek;
    loader.reload = (attachment) => readImage(attachment, true);
    return loader;
  }, [
    assembled.images,
    epoch,
    imageContinuations,
    imageHistory,
    imagePageCursors,
    store,
    target,
    turns,
  ]);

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

  const [sideChatDraft, setSideChatDraft] = useState("");
  const [sideChatSending, setSideChatSending] = useState(false);
  const [sideChatSendError, setSideChatSendError] = useState(false);
  // WKWebView/Safari can report the composition-closing Enter with
  // isComposing=false; observeComposition also guards that late keydown.
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  useEffect(() => {
    const observer = observeComposition(document);
    compositionRef.current = observer;
    return () => {
      observer.dispose();
      if (compositionRef.current === observer) compositionRef.current = null;
    };
  }, []);
  const sendSideChatMessage = async () => {
    const text = sideChatDraft.trim();
    if (!text || sideChatSending) return;
    setSideChatSending(true);
    setSideChatSendError(false);
    try {
      await promptSideChat({
        hostId: target.hostId,
        parentId: target.parentId,
        childId: target.childId,
        kind: "sidechat",
        text,
        ...(typeof globalThis.crypto?.randomUUID === "function"
          ? { clientUserMessageId: globalThis.crypto.randomUUID() }
          : {}),
      });
      setSideChatDraft("");
      await store.refreshViewer(target).catch(() => undefined);
    } catch {
      setSideChatSendError(true);
    } finally {
      setSideChatSending(false);
    }
  };

  const isTerminalUnavailable =
    snapshot.status === "unavailable" ||
    snapshot.status === "error" ||
    snapshot.bodyUnavailableReason === "unknown-inherited-boundary";

  const topBanner = (
    <>
      {snapshot.status === "reconnecting" ? (
        <div className={css.statusBanner}>{t("status.reconnecting")}</div>
      ) : null}
      {snapshot.status === "ready" &&
      !snapshot.liveSupported &&
      !snapshot.manualRefreshFailed &&
      !isTerminalUnavailable ? (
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
        {target.kind === "sidechat" && summary?.ephemeral ? (
          <span className={css.detailMeta}>{t("viewer.sidechatTemporary")}</span>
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
              {snapshot.bodyUnavailableReason === "cold-read-unsupported" &&
              !snapshot.manualRefreshFailed ? (
                <button
                  type="button"
                  className={css.inlineAction}
                  onClick={() => void store.refreshViewer(target)}
                >
                  {t("list.retry")}
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : (
        <div key={`${target.kind}:${target.childId}`} className={css.transcriptHost}>
          {renderSlot("conversation.chat.readonly", {
            readOnlyId: `readonly:${target.kind}:${target.childId}`,
            events: assembled.events,
            turnIds,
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

      {target.kind === "sidechat" && !isTerminalUnavailable ? (
        <form
          className={css.sidechatComposer}
          data-related-sidechat-composer=""
          onSubmit={(event) => {
            event.preventDefault();
            void sendSideChatMessage();
          }}
        >
          {sideChatSendError ? (
            <div className={css.composerError} role="status">
              {t("viewer.sidechatComposer.error")}
            </div>
          ) : null}
          <div className={css.sidechatComposerRow}>
            <textarea
              className={css.sidechatComposerInput}
              value={sideChatDraft}
              rows={2}
              placeholder={t("viewer.sidechatComposer.placeholder")}
              aria-label={t("viewer.sidechatComposer.placeholder")}
              disabled={sideChatSending}
              onChange={(event) => {
                setSideChatDraft(event.target.value);
                setSideChatSendError(false);
              }}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  compositionRef.current?.guards(event.nativeEvent) !== true
                ) {
                  event.preventDefault();
                  void sendSideChatMessage();
                }
              }}
            />
            <button
              type="submit"
              className={css.sidechatComposerSend}
              disabled={sideChatSending || sideChatDraft.trim().length === 0}
            >
              {sideChatSending
                ? t("viewer.sidechatComposer.sending")
                : t("viewer.sidechatComposer.send")}
            </button>
          </div>
        </form>
      ) : null}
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
  const navParams = tab.navigation.params;
  const navTarget = useMemo(
    () => resolveNavTarget(tab.contentId, navParams),
    [tab.contentId, navParams],
  );

  const effectiveTarget = navTarget !== null && navTarget.parentId === sessionId ? navTarget : null;
  const navigate = (params: RelatedThreadPanelNavParams) =>
    tab.actions.openTab(RELATED_THREAD_TAB_KIND, { replaceTab: true, params });

  return (
    <div
      className={css.root}
      data-related-thread-viewer={effectiveTarget ? effectiveTarget.kind : "list"}
      data-related-thread-child={effectiveTarget?.childId}
    >
      {!isEligibleLocalParent(sessionId) ? (
        <div className={css.emptyState}>{t("list.unsupported")}</div>
      ) : effectiveTarget ? (
        <RelatedThreadDetailView
          // Remount per Side Chat so draft/send/error state never leaks across targets.
          key={`${effectiveTarget.kind}:${effectiveTarget.childId}`}
          target={effectiveTarget}
          store={store}
          renderSlot={renderSlot}
          onBack={() => navigate({ mode: "list" })}
          t={t}
        />
      ) : (
        <RelatedThreadListView
          sessionId={sessionId}
          store={store}
          locale={getLocale()}
          onSelect={(target) => navigate({ mode: "detail", target })}
          t={t}
        />
      )}
    </div>
  );
}
