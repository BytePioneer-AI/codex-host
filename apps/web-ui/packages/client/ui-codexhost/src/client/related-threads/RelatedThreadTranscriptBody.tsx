import { useLayoutEffect, useMemo, type ReactNode } from "react";
import type {
  RelatedThreadImage,
  RelatedThreadTarget,
  RelatedThreadTurn,
  WebFileDiff,
} from "@codexhost/shared-contracts";
import type { MessageImageLoader } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SelectionAnnotationDraft } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRenderSlots } from "@deepseek-ai/dsh-client-ui-slots";
import { MessageId } from "@deepseek-ai/dsh-llm/brand";
import { SessionSeq, type SessionEvent } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import { relatedThreadAddress } from "./related-threads-address.ts";
import { readRelatedThread, readRelatedThreadTurnDiffs } from "./related-threads-api.ts";
import {
  relatedImageAt,
  rereadRelatedImage,
  type ImageLocation,
  type NextImagePage,
} from "./related-threads-image-retry.ts";
import type { RELATED_THREADS_LOCALE_NS } from "./related-threads-locales.ts";
import type { RelatedThreadsStore, RelatedViewerSnapshot } from "./related-threads-store.ts";
import css from "./RelatedThreadViewer.module.css";

type ImageAttachmentRef = Parameters<MessageImageLoader>[0];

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
export function assembleReadOnlyTranscript(
  turns: readonly RelatedThreadTurn[],
): AssembledTranscript {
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

/** Load full diffs for one displayed Turn of a related Thread through the scoped read-only RPC. */
export async function loadRelatedTurnDiffs(
  target: RelatedThreadTarget,
  turns: readonly RelatedThreadTurn[],
  turn: number,
  path?: string,
): Promise<WebFileDiff[]> {
  const turnId = turns[turn - 1]?.id;
  if (turnId === undefined) {
    throw new Error("This Turn is not available in the related Thread viewer.");
  }
  return readRelatedThreadTurnDiffs({
    ...target,
    turnId,
    ...(path === undefined ? {} : { path }),
  });
}

export function isTerminalRelatedUnavailable(snapshot: RelatedViewerSnapshot): boolean {
  return (
    snapshot.status === "unavailable" ||
    snapshot.status === "error" ||
    snapshot.bodyUnavailableReason !== undefined
  );
}

/** Shared read-only transcript host used by both Subagents and Side Chat detail views. */
export function RelatedThreadTranscriptBody({
  target,
  snapshot,
  store,
  onBringToMain,
  onQuoteSelection,
  renderSlot,
  t,
}: {
  readonly target: RelatedThreadTarget;
  readonly snapshot: RelatedViewerSnapshot;
  readonly store: RelatedThreadsStore;
  readonly onBringToMain?: ((text: string) => boolean) | undefined;
  readonly onQuoteSelection?: ((draft: SelectionAnnotationDraft) => boolean) | undefined;
  readonly renderSlot: PropsRenderSlots<"conversation.chat.readonly">["renderSlot"];
  readonly t: PropsLocale<typeof RELATED_THREADS_LOCALE_NS>["t"];
}): ReactNode {
  const imagePageCursors = useMemo(() => new WeakMap<RelatedThreadTurn, string>(), []);

  const { epoch, imageRetryGeneration, turns } = snapshot;
  const assembled = useMemo(() => assembleReadOnlyTranscript(turns), [turns]);
  const turnIds = useMemo(() => turns.map((turn) => turn.id), [turns]);
  const { hostId, parentId, childId, kind } = target;
  const loadTurnDiffs = useMemo(
    () => (turn: number, path?: string) =>
      loadRelatedTurnDiffs({ hostId, parentId, childId, kind }, turns, turn, path),
    [hostId, parentId, childId, kind, turns],
  );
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

  const status = snapshot.summary?.status ?? "unknown";
  const isTerminalUnavailable = isTerminalRelatedUnavailable(snapshot);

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

  if (isTerminalUnavailable) {
    return (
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
    );
  }

  return (
    <div key={`${target.kind}:${target.childId}`} className={css.transcriptHost}>
      {renderSlot("conversation.chat.readonly", {
        readOnlyId: `readonly:${target.kind}:${target.childId}`,
        ...(target.kind === "sidechat" && epoch !== null
          ? { readingKey: JSON.stringify([relatedThreadAddress(target), epoch]) }
          : {}),
        events: assembled.events,
        turnIds,
        running: status === "running",
        turnTimes: assembled.turnTimes,
        turnChanges: assembled.turnChanges,
        loadTurnDiffs,
        ...(onBringToMain !== undefined ? { bringToMain: onBringToMain } : {}),
        ...(onQuoteSelection !== undefined ? { onQuoteSelection } : {}),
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
  );
}
