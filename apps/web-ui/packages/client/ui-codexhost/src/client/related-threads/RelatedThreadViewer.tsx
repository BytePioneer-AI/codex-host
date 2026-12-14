import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { RelatedThreadSummary, RelatedThreadTarget } from "@codexhost/shared-contracts";
import { IconAgentPresetOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import { RelatedThreadTranscriptBody } from "./RelatedThreadTranscriptBody.tsx";
import { SubagentAvatar } from "./SubagentAvatar.tsx";
import { parseRelatedThreadAddress, RELATED_THREAD_TAB_KIND } from "./related-threads-address.ts";
import { RELATED_THREADS_LOCALE_NS, relatedEffortLabel } from "./related-threads-locales.ts";
import { isEligibleLocalParent, type RelatedThreadsStore } from "./related-threads-store.ts";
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

/** Resolve Subagents tab navigation state; ignores non-subagent resource addresses. */
export function resolveSubagentNavState(
  contentId: string,
  params: unknown,
): RelatedThreadPanelNavParams {
  if (params && typeof params === "object") {
    const candidate = params as Partial<RelatedThreadPanelNavParams>;
    if (candidate.mode === "list") return { mode: "list" };
    if (candidate.mode === "detail" && candidate.target && candidate.target.kind === "subagent") {
      return { mode: "detail", target: candidate.target };
    }
  }
  const parsed = parseRelatedThreadAddress(contentId);
  if (parsed?.kind === "subagent") return { mode: "detail", target: parsed };
  return { mode: "list" };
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

function SubagentListView({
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

  useEffect(() => {
    store.ensureLoaded(sessionId, "subagent");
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
      kind: "subagent",
    });
  };

  const renderRow = (item: RelatedThreadSummary, isActive: boolean): ReactNode => {
    const trailingTime = isActive
      ? item.createdAt !== undefined
        ? formatElapsedDuration(item.createdAt, nowMs)
        : t("list.status.working")
      : formatRelatedRelativeTime(item.updatedAt, nowMs, locale);

    return (
      <button
        key={`subagent:${item.childId}`}
        type="button"
        className={clsx(css.listRow)}
        data-related-list-item={item.childId}
        data-related-kind="subagent"
        onClick={() => selectItem(item)}
      >
        <span className={css.rowAvatar} aria-hidden="true">
          <SubagentAvatar seed={item.childId} size={24} />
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

  return (
    <div className={css.listScroll} data-related-thread-list="subagent">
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
      </div>
    </div>
  );
}

function SubagentDetailView({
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

  const summary = snapshot.summary;
  const titleText = summary?.title ?? target.childId;
  const effortText = relatedEffortLabel(summary?.reasoningEffort, t);
  const metaParts = [summary?.model?.trim(), effortText].filter((part): part is string =>
    Boolean(part),
  );
  const metaText = metaParts.join(" · ");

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
          <SubagentAvatar seed={target.childId} size={24} />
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

      <RelatedThreadTranscriptBody
        target={target}
        snapshot={snapshot}
        store={store}
        renderSlot={renderSlot}
        t={t}
      />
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
  const navState = useMemo(
    () => resolveSubagentNavState(tab.contentId, navParams),
    [tab.contentId, navParams],
  );

  const effectiveTarget =
    navState.mode === "detail" && navState.target.parentId === sessionId ? navState.target : null;
  const navigate = (params: RelatedThreadPanelNavParams) =>
    tab.actions.openTab(RELATED_THREAD_TAB_KIND, { replaceTab: true, params });

  return (
    <div
      className={css.root}
      data-related-thread-viewer={effectiveTarget ? "subagent" : "list"}
      data-related-thread-child={effectiveTarget?.childId}
    >
      {!isEligibleLocalParent(sessionId) ? (
        <div className={css.emptyState}>{t("list.unsupported")}</div>
      ) : effectiveTarget ? (
        <SubagentDetailView
          target={effectiveTarget}
          store={store}
          renderSlot={renderSlot}
          onBack={() => navigate({ mode: "list" })}
          t={t}
        />
      ) : (
        <SubagentListView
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
