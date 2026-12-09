import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  splitAnnotatedMessage,
  type RelatedThreadImage,
  type RelatedThreadItem,
  type RelatedThreadTurn,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts";
import {
  IconAgentPresetOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconNewChatOutlineRegular,
  IconRefreshOutlineRegular,
  ImageLightbox,
  MarkdownText,
  type ImageLightboxLabels,
  type MarkdownLabels,
  type MarkdownResponseAnnotations,
  type ResponseAnnotationLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { readRelatedThread } from "./related-threads-api.ts";
import {
  rereadRelatedImage,
  type ImageLocation,
  type ImageRetryResult,
  type NextImagePage,
} from "./related-threads-image-retry.ts";
import { parseRelatedThreadAddress } from "./related-threads-address.ts";
import {
  RELATED_THREADS_LOCALE_NS,
  relatedMarkdownLabels,
  relatedStatusLabel,
} from "./related-threads-locales.ts";
import type { RelatedThreadsStore } from "./related-threads-store.ts";
import css from "./RelatedThreadViewer.module.css";

export interface RelatedThreadViewerInjected {
  readonly store: RelatedThreadsStore;
}

export type RelatedThreadViewerProps = PropsRuntime<"sidebar.right.pane.tab"> &
  RelatedThreadViewerInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

export type RelatedThreadTabTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> &
  RelatedThreadViewerInjected;

type RetryImage = (
  location: ImageLocation,
  signal: AbortSignal,
  nextPage?: NextImagePage,
) => Promise<ImageRetryResult>;

function CollapsibleItemCard({
  title,
  meta,
  defaultOpen = false,
  children,
}: {
  readonly title: string;
  readonly meta?: string;
  readonly defaultOpen?: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={css.itemCard}>
      <button
        type="button"
        className={css.itemCardHeader}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        {open ? (
          <IconChevronDownOutlineRegular size={13} />
        ) : (
          <IconChevronRightOutlineRegular size={13} />
        )}
        <span className={css.itemCardTitle}>{title}</span>
        {meta ? <span>{meta}</span> : null}
      </button>
      {open ? <div className={css.itemCardBody}>{children}</div> : null}
    </div>
  );
}

function parseUserMessageContent(text: string): {
  readonly annotations: readonly ResponseAnnotation[];
  readonly body: string;
} {
  return splitAnnotatedMessage(text);
}

function RelatedImageThumb({
  img,
  t,
  onRetry,
  onPreview,
}: {
  readonly img: RelatedThreadImage;
  readonly t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>;
  readonly onRetry: (signal: AbortSignal, nextPage?: NextImagePage) => Promise<ImageRetryResult>;
  readonly onPreview: (img: RelatedThreadImage) => void;
}) {
  const [projected, setProjected] = useState(img);
  const [failed, setFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [nextPage, setNextPage] = useState<NextImagePage>();
  const inflight = useRef<AbortController | null>(null);
  useEffect(() => () => inflight.current?.abort(), []);
  const retry = async () => {
    if (inflight.current) return;
    const request = new AbortController();
    inflight.current = request;
    setRetrying(true);
    try {
      const fresh = await onRetry(request.signal, nextPage);
      if (request.signal.aborted) return;
      if (fresh && "nextCursor" in fresh) {
        setNextPage(fresh);
      } else {
        setNextPage(undefined);
        if (fresh?.available && fresh.url) {
          setProjected(fresh);
          setFailed(false);
        }
      }
    } catch {
      // Keep the retry control and do not remount the stale URL after a failed read.
    } finally {
      inflight.current = null;
      if (!request.signal.aborted) setRetrying(false);
    }
  };
  if (!projected.available || !projected.url) {
    return (
      <span className={css.imageUnavailableChip} title={projected.name}>
        {t("viewer.imageUnavailable")}: {projected.name}
      </span>
    );
  }
  if (failed) {
    const action = t(nextPage ? "viewer.imageLookOlder" : "viewer.refresh");
    return (
      <button
        type="button"
        className={css.imageRetryChip}
        title={`${action}: ${projected.name}`}
        disabled={retrying}
        onClick={() => void retry()}
      >
        {t("viewer.imageUnavailable")}: {projected.name} · {action}
      </button>
    );
  }
  return (
    <button
      type="button"
      className={css.imageThumbButton}
      title={projected.name}
      onClick={() => onPreview(projected)}
    >
      <img
        src={projected.url}
        alt={projected.name}
        className={css.imageThumb}
        loading="lazy"
        onError={() => setFailed(true)}
      />
    </button>
  );
}

function renderReadOnlyItem(
  turnId: string,
  item: RelatedThreadItem,
  t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>,
  mdLabels: MarkdownLabels,
  replyAnnotations: MarkdownResponseAnnotations | undefined,
  retryGeneration: number,
  onRetryImage: RetryImage,
  onPreviewImage: (img: RelatedThreadImage) => void,
): ReactNode {
  switch (item.type) {
    case "userMessage": {
      const { annotations, body } = parseUserMessageContent(item.text);
      const images = item.images ?? [];
      const files = item.files ?? [];
      return (
        <div key={item.itemId} className={css.userBubble}>
          {annotations.length > 0 ? (
            <div className={css.quoteList}>
              {annotations.map((ann, idx) => (
                <div key={`${item.itemId}-ann-${String(idx)}`} className={css.quoteBlock}>
                  <MarkdownText text={ann.text} breaks variant="compact" labels={mdLabels} />
                  {ann.annotation ? <div className={css.quoteNote}>{ann.annotation}</div> : null}
                </div>
              ))}
            </div>
          ) : null}
          {images.length > 0 ? (
            <div className={css.imageGrid}>
              {images.map((img, idx) => (
                <RelatedImageThumb
                  key={JSON.stringify([idx, img.url, img.available, img.name, retryGeneration])}
                  img={img}
                  t={t}
                  onRetry={(signal, nextPage) =>
                    onRetryImage({ turnId, itemId: item.itemId, index: idx }, signal, nextPage)
                  }
                  onPreview={onPreviewImage}
                />
              ))}
            </div>
          ) : null}
          {files.length > 0 ? (
            <div className={css.fileChips}>
              {files.map((file, idx) => (
                <span
                  key={`${item.itemId}-file-${String(idx)}`}
                  className={css.fileChip}
                  title={file}
                >
                  {file}
                </span>
              ))}
            </div>
          ) : null}
          {body.trim() ? (
            <div className={css.userMarkdown}>
              <MarkdownText text={body} breaks variant="compact" labels={mdLabels} />
            </div>
          ) : null}
        </div>
      );
    }
    case "agentMessage":
      return (
        <div key={item.itemId} className={css.agentMessage}>
          <MarkdownText
            text={item.text}
            breaks
            labels={mdLabels}
            responseAnnotations={replyAnnotations}
          />
        </div>
      );
    case "imageView":
      return (
        <div key={item.itemId} className={css.imageViewBlock}>
          <RelatedImageThumb
            key={JSON.stringify([
              item.image.url,
              item.image.available,
              item.image.name,
              retryGeneration,
            ])}
            img={item.image}
            t={t}
            onRetry={(signal, nextPage) =>
              onRetryImage({ turnId, itemId: item.itemId }, signal, nextPage)
            }
            onPreview={onPreviewImage}
          />
        </div>
      );
    case "reasoning":
      return (
        <CollapsibleItemCard key={item.itemId} title={t("viewer.reasoning")}>
          <MarkdownText text={item.text} breaks variant="compact" labels={mdLabels} />
        </CollapsibleItemCard>
      );
    case "commandExecution":
      return (
        <CollapsibleItemCard
          key={item.itemId}
          title={item.command || t("viewer.command")}
          meta={item.exitCode !== null ? `exit ${String(item.exitCode)}` : item.status}
        >
          <pre className={css.codePre}>{item.output || item.command}</pre>
        </CollapsibleItemCard>
      );
    case "toolExecution":
      return (
        <CollapsibleItemCard
          key={item.itemId}
          title={item.namespace ? `${item.namespace}/${item.toolName}` : item.toolName}
          meta={item.status}
        >
          {item.argumentsSummary ? (
            <pre className={css.codePre}>{item.argumentsSummary}</pre>
          ) : null}
          {item.outputText ? (
            <pre className={css.codePre} style={{ marginTop: item.argumentsSummary ? 6 : 0 }}>
              {item.outputText}
            </pre>
          ) : null}
        </CollapsibleItemCard>
      );
    case "fileChange":
      return (
        <CollapsibleItemCard
          key={item.itemId}
          title={t("viewer.fileChanges")}
          meta={`${String(item.paths.length)}`}
        >
          <ul className={css.fileList}>
            {item.paths.map((filePath) => (
              <li key={filePath}>{filePath}</li>
            ))}
          </ul>
        </CollapsibleItemCard>
      );
    case "collabAgentToolCall": {
      const receivers = item.receiverThreadIds;
      return (
        <CollapsibleItemCard
          key={item.itemId}
          title={item.prompt?.split(/\r?\n/u)[0] || t("viewer.nestedCollab")}
          meta={`${item.tool} · ${relatedStatusLabel(item.status, t)}`}
        >
          {receivers.length > 0 ? (
            <ul className={css.fileList}>
              {receivers.map((id) => {
                const state = item.agentsStates[id];
                return (
                  <li key={id}>
                    {id.slice(0, 12)} — {relatedStatusLabel(state?.status ?? item.status, t)}
                    {state?.message ? `: ${state.message}` : ""}
                  </li>
                );
              })}
            </ul>
          ) : (
            <span>{relatedStatusLabel(item.status, t)}</span>
          )}
        </CollapsibleItemCard>
      );
    }
    case "contextCompaction":
      return (
        <div key={item.itemId} className={css.compactionNote}>
          {t("viewer.compaction")}
        </div>
      );
  }
}

function TurnView({
  turn,
  t,
  mdLabels,
  annotationLabels,
  retryGeneration,
  onRetryImage,
  onPreviewImage,
}: {
  readonly turn: RelatedThreadTurn;
  readonly t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>;
  readonly mdLabels: MarkdownLabels;
  readonly annotationLabels: ResponseAnnotationLabels;
  readonly retryGeneration: number;
  readonly onRetryImage: RetryImage;
  readonly onPreviewImage: (img: RelatedThreadImage) => void;
}) {
  const turnAnnotations = useMemo(() => {
    const collected: ResponseAnnotation[] = [];
    for (const item of turn.items) {
      if (item.type === "userMessage") {
        collected.push(...parseUserMessageContent(item.text).annotations);
      }
    }
    return collected;
  }, [turn.items]);

  const replyAnnotations = useMemo<MarkdownResponseAnnotations | undefined>(
    () =>
      turnAnnotations.length === 0
        ? undefined
        : {
            labels: annotationLabels,
            resolve: (index) => turnAnnotations[index - 1],
          },
    [annotationLabels, turnAnnotations],
  );

  return (
    <div className={css.turnBlock} data-related-turn={turn.id}>
      {turn.items.map((item) =>
        renderReadOnlyItem(
          turn.id,
          item,
          t,
          mdLabels,
          replyAnnotations,
          retryGeneration,
          onRetryImage,
          onPreviewImage,
        ),
      )}
      {turn.errorMessage ? <div className={css.errorBanner}>{turn.errorMessage}</div> : null}
    </div>
  );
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
  store,
  t,
}: RelatedThreadViewerProps): ReactNode {
  const { tab } = useTabInfo();
  const [previewImage, setPreviewImage] = useState<RelatedThreadImage | null>(null);
  const mdLabels = useMemo(() => relatedMarkdownLabels(t), [t]);
  const annotationLabels = useMemo<ResponseAnnotationLabels>(
    () => ({
      label: (index) => `${t("viewer.quotedExcerpt")} ${String(index)}`,
      railLabel: (index) => `${String(index)}.`,
      selectedText: t("viewer.quotedExcerpt"),
      userComment: t("viewer.annotationNote"),
      railTitle: (index, excerpt) => `${String(index)}. ${excerpt}`,
      remove: () => t("notice.dismiss"),
    }),
    [t],
  );
  const lightboxLabels = useMemo<ImageLightboxLabels>(
    () => ({
      dialog: previewImage?.name ?? t("kind.subagent"),
      close: t("notice.dismiss"),
    }),
    [previewImage?.name, t],
  );
  const closePreview = useCallback(() => setPreviewImage(null), []);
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

  // Older pages retain their turn objects until replacement. Anchoring them by object
  // avoids holding removed history and lets retry reproject an old image with one read.
  const imagePageCursors = useMemo(() => new WeakMap<RelatedThreadTurn, string>(), []);
  // Dismiss any open image lightbox when the related target, Host epoch, or viewer availability changes.
  useEffect(() => {
    setPreviewImage(null);
  }, [
    effectiveTarget?.parentId,
    effectiveTarget?.childId,
    effectiveTarget?.kind,
    snapshot?.epoch,
    snapshot?.bodyUnavailableReason === "unknown-inherited-boundary",
    snapshot?.status === "unavailable" || snapshot?.status === "error",
  ]);

  if (!effectiveTarget || !snapshot) {
    return (
      <div className={css.root} data-related-thread-viewer="unavailable">
        <div className={css.scrollArea}>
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
  const retryImage: RetryImage = (location, signal, nextPage) => {
    const turn = snapshot.turns.find((row) => row.id === location.turnId);
    if (!turn) return Promise.resolve(undefined);
    const readImageHistory: typeof readRelatedThread = async (request, pending) => {
      const page = await readRelatedThread(request, pending);
      if (
        !signal.aborted &&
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
    };
    return rereadRelatedImage(
      readImageHistory,
      effectiveTarget,
      snapshot.epoch,
      location,
      nextPage ?? imagePageCursors.get(turn),
      snapshot.turns[0]?.id,
      signal,
    ).catch((error: unknown) => {
      if (!signal.aborted) {
        store.noteAuxiliaryHistoryReadFailure(effectiveTarget, snapshot.epoch, error);
      }
      throw error;
    });
  };

  const summary = snapshot.summary;
  const kindLabel = effectiveTarget.kind === "sidechat" ? t("kind.sidechat") : t("kind.subagent");
  const status = summary?.status ?? "unknown";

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

      <div className={css.scrollArea}>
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

        {snapshot.hasOlder ? (
          <button
            type="button"
            className={css.loadOlderButton}
            disabled={snapshot.loadingOlder}
            onClick={() => void loadOlder()}
          >
            {snapshot.loadingOlder ? t("header.loading") : t("viewer.loadOlder")}
          </button>
        ) : null}

        {snapshot.olderErrorMessage !== undefined ? (
          <div className={css.errorBanner} role="status">
            {t("viewer.olderError")}
          </div>
        ) : null}

        {snapshot.status === "loading" && snapshot.turns.length === 0 ? (
          <div className={css.emptyState}>{t("viewer.loading")}</div>
        ) : snapshot.status === "unavailable" || snapshot.status === "error" ? (
          <div className={css.errorBanner}>{snapshot.errorMessage || t("viewer.unavailable")}</div>
        ) : snapshot.bodyUnavailableReason !== undefined ? (
          <div
            className={css.errorBanner}
            data-related-body-unavailable={snapshot.bodyUnavailableReason}
          >
            {snapshot.bodyUnavailableReason === "unknown-inherited-boundary"
              ? t("viewer.unknownBoundaryUnavailable")
              : t("viewer.coldReadUnavailable")}
          </div>
        ) : snapshot.turns.length === 0 ? (
          <div className={css.emptyState}>{t("viewer.empty")}</div>
        ) : (
          snapshot.turns.map((turn) => (
            <TurnView
              key={JSON.stringify([tab.contentId, snapshot.epoch, turn.id])}
              turn={turn}
              t={t}
              mdLabels={mdLabels}
              annotationLabels={annotationLabels}
              retryGeneration={snapshot.imageRetryGeneration}
              onRetryImage={retryImage}
              onPreviewImage={setPreviewImage}
            />
          ))
        )}
      </div>

      <div className={css.footer}>{t("viewer.readonlyNote")}</div>

      {previewImage?.url && snapshot.bodyUnavailableReason !== "unknown-inherited-boundary" ? (
        <ImageLightbox
          src={previewImage.url}
          alt={previewImage.name}
          labels={lightboxLabels}
          onClose={closePreview}
        />
      ) : null}
    </div>
  );
}
