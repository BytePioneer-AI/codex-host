import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  splitAnnotatedMessage,
  type RelatedThreadImage,
  type RelatedThreadItem,
  type RelatedThreadStatus,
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
import { parseRelatedThreadAddress } from "./related-threads-address.ts";
import {
  RELATED_THREADS_LOCALE_NS,
  relatedMarkdownLabels,
  type RelatedThreadsLocaleKey,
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

function statusLocaleKey(status: RelatedThreadStatus): RelatedThreadsLocaleKey {
  switch (status) {
    case "running":
      return "status.running";
    case "completed":
      return "status.completed";
    case "failed":
      return "status.failed";
    case "interrupted":
      return "status.interrupted";
    case "idle":
      return "status.idle";
    case "notLoaded":
      return "status.notLoaded";
    default:
      return "status.unknown";
  }
}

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
  retryGeneration,
  onPreview,
}: {
  readonly img: RelatedThreadImage;
  readonly t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>;
  readonly retryGeneration: number;
  readonly onPreview: (img: RelatedThreadImage) => void;
}) {
  const [retryNonce, setRetryNonce] = useState(0);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const attemptKey = img.url ? `${img.url}#${String(retryGeneration)}:${String(retryNonce)}` : null;
  if (!img.available || !img.url) {
    return (
      <span className={css.imageUnavailableChip} title={img.name}>
        {t("viewer.imageUnavailable")}: {img.name}
      </span>
    );
  }
  if (failedKey === attemptKey) {
    return (
      <button
        type="button"
        className={css.imageRetryChip}
        title={`${t("viewer.refresh")}: ${img.name}`}
        onClick={() => setRetryNonce((n) => n + 1)}
      >
        {t("viewer.imageUnavailable")}: {img.name} · {t("viewer.refresh")}
      </button>
    );
  }
  return (
    <button
      type="button"
      className={css.imageThumbButton}
      title={img.name}
      onClick={() => onPreview(img)}
    >
      <img
        key={attemptKey ?? undefined}
        src={img.url}
        alt={img.name}
        className={css.imageThumb}
        loading="lazy"
        onError={() => setFailedKey(attemptKey)}
      />
    </button>
  );
}

function renderReadOnlyItem(
  item: RelatedThreadItem,
  t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>,
  mdLabels: MarkdownLabels,
  replyAnnotations: MarkdownResponseAnnotations | undefined,
  retryGeneration: number,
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
                  key={`${item.itemId}-img-${String(idx)}`}
                  img={img}
                  t={t}
                  retryGeneration={retryGeneration}
                  onPreview={onPreviewImage}
                />
              ))}
            </div>
          ) : null}
          {files.length > 0 ? (
            <div className={css.fileChips}>
              {files.map((file, idx) => (
                <span key={`${item.itemId}-file-${String(idx)}`} className={css.fileChip} title={file}>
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
            img={item.image}
            t={t}
            retryGeneration={retryGeneration}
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
          meta={`${item.tool} · ${item.status}`}
        >
          {receivers.length > 0 ? (
            <ul className={css.fileList}>
              {receivers.map((id) => {
                const state = item.agentsStates[id];
                return (
                  <li key={id}>
                    {id.slice(0, 12)} — {state?.status ?? item.status}
                    {state?.message ? `: ${state.message}` : ""}
                  </li>
                );
              })}
            </ul>
          ) : (
            <span>{item.status}</span>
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
  onPreviewImage,
}: {
  readonly turn: RelatedThreadTurn;
  readonly t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>;
  readonly mdLabels: MarkdownLabels;
  readonly annotationLabels: ResponseAnnotationLabels;
  readonly retryGeneration: number;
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
        renderReadOnlyItem(item, t, mdLabels, replyAnnotations, retryGeneration, onPreviewImage),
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

  // Dismiss any open image lightbox when the related target, Host epoch, or viewer availability changes.
  useEffect(() => {
    setPreviewImage(null);
  }, [
    effectiveTarget?.parentId,
    effectiveTarget?.childId,
    effectiveTarget?.kind,
    snapshot?.epoch,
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
                {t(statusLocaleKey(status))}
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

        {snapshot.hasOlder ? (
          <button
            type="button"
            className={css.loadOlderButton}
            disabled={snapshot.loadingOlder}
            onClick={() => void store.loadOlderTurns(effectiveTarget)}
          >
            {snapshot.loadingOlder ? t("header.loading") : t("viewer.loadOlder")}
          </button>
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
              key={turn.id}
              turn={turn}
              t={t}
              mdLabels={mdLabels}
              annotationLabels={annotationLabels}
              retryGeneration={snapshot.imageRetryGeneration}
              onPreviewImage={setPreviewImage}
            />
          ))
        )}
      </div>

      <div className={css.footer}>{t("viewer.readonlyNote")}</div>

      {previewImage?.url ? (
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
