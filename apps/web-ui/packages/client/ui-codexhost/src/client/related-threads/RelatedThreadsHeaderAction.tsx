import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type {
  RelatedThreadKind,
  RelatedThreadSummary,
  RelatedThreadTarget,
} from "@codexhost/shared-contracts";
import {
  IconAgentPresetOutlineRegular,
  IconChevronDownOutlineRegular,
  IconNewChatOutlineRegular,
  IconRefreshOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { RELATED_THREADS_LOCALE_NS, relatedStatusLabel } from "./related-threads-locales.ts";
import type { ParentCatalogSnapshot, RelatedThreadsStore } from "./related-threads-store.ts";
import css from "./RelatedThreadsHeaderAction.module.css";

export interface RelatedThreadsHeaderActionInjected {
  readonly store: RelatedThreadsStore;
  readonly openRelatedAside: (target: RelatedThreadTarget) => void;
}

export type RelatedThreadsHeaderActionProps = PropsRuntime<"conversation.session.header.actions"> &
  RelatedThreadsHeaderActionInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

function SectionList({
  kind,
  title,
  emptyText,
  catalog,
  onSelect,
  onLoadMore,
  onRefresh,
  t,
}: {
  readonly kind: RelatedThreadKind;
  readonly title: string;
  readonly emptyText: string;
  readonly catalog: ParentCatalogSnapshot;
  readonly onSelect: (item: RelatedThreadSummary) => void;
  readonly onLoadMore: () => void;
  readonly onRefresh: () => void;
  readonly t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>;
}) {
  return (
    <div className={css.section} data-related-section={kind}>
      <div className={css.sectionHeader}>
        <span className={css.sectionTitle}>
          {kind === "sidechat" ? (
            <IconNewChatOutlineRegular size={12} />
          ) : (
            <IconAgentPresetOutlineRegular size={12} />
          )}
          {title} ({catalog.items.length})
        </span>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t("header.refresh")}
          title={t("header.refresh")}
          onClick={onRefresh}
        >
          <IconRefreshOutlineRegular size={12} />
        </button>
      </div>

      {catalog.status === "loading" && catalog.items.length === 0 ? (
        <div className={css.emptyNote}>{t("header.loading")}</div>
      ) : catalog.status === "error" && catalog.items.length === 0 ? (
        <div className={css.emptyNote}>{t("header.error")}</div>
      ) : catalog.items.length === 0 && !catalog.nextCursor ? (
        <div className={css.emptyNote}>{emptyText}</div>
      ) : (
        <>
          {catalog.items.map((item) => (
            <button
              key={item.childId}
              type="button"
              className={css.row}
              data-related-item={item.childId}
              data-related-kind={kind}
              onClick={() => onSelect(item)}
            >
              <div className={css.rowMain}>
                <span className={css.rowTitle}>{item.title}</span>
                <span className={css.rowMeta}>
                  {item.harnessName}
                  {item.model ? ` · ${item.model}` : ""}
                </span>
              </div>
              <span className={css.statusBadge}>{relatedStatusLabel(item.status, t)}</span>
            </button>
          ))}
          {catalog.error !== undefined ? (
            <div className={css.emptyNote} role="status">
              {t("header.error")}
            </div>
          ) : null}
        </>
      )}
      {catalog.nextCursor ? (
        <button
          type="button"
          className={css.loadMore}
          disabled={catalog.loadingMore}
          onClick={onLoadMore}
        >
          {catalog.loadingMore ? t("header.loading") : t("header.loadMore")}
        </button>
      ) : null}
    </div>
  );
}

export function RelatedThreadsHeaderAction({
  sessionId,
  store,
  openRelatedAside,
  t,
}: RelatedThreadsHeaderActionProps): ReactNode {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 48, left: 16 });

  const isLocalParent =
    Boolean(sessionId) && !sessionId.startsWith("draft-") && !sessionId.startsWith("web-remote:");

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

  // Async non-blocking first-page load whenever a local parent conversation is opened,
  // plus a debounced refresh when the tab regains focus so externally created Desktop Side Chats appear.
  useEffect(() => {
    setOpen(false);
    if (!isLocalParent) return;
    store.ensureLoaded(sessionId, "subagent");
    store.ensureLoaded(sessionId, "sidechat");
    let lastRefreshAt = Date.now();
    let trailing: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (trailing !== undefined) clearTimeout(trailing);
      trailing = undefined;
      if (document.visibilityState === "hidden") return;
      lastRefreshAt = Date.now();
      store.refreshCatalog(sessionId);
    };
    const refreshOnReturn = () => {
      if (document.visibilityState === "hidden") return;
      const remaining = 15_000 - (Date.now() - lastRefreshAt);
      if (remaining <= 0) refresh();
      else if (trailing === undefined) trailing = setTimeout(refresh, remaining);
    };
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      if (trailing !== undefined) clearTimeout(trailing);
      window.removeEventListener("focus", refreshOnReturn);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [isLocalParent, sessionId, store]);

  useEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(340, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const top = Math.min(rect.bottom + 6, window.innerHeight - 120);
      setCoords({ top, left });
    };
    updatePosition();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        !triggerRef.current?.contains(target) &&
        !popoverRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("resize", updatePosition);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", updatePosition);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!isLocalParent) return null;

  const totalCount = subagents.items.length + sidechats.items.length;
  const hasRunning =
    subagents.items.some((item) => item.status === "running") ||
    sidechats.items.some((item) => item.status === "running");

  if (
    totalCount === 0 &&
    !open &&
    subagents.nextCursor === null &&
    sidechats.nextCursor === null &&
    subagents.status !== "error" &&
    sidechats.status !== "error"
  ) {
    return null;
  }

  const handleSelect = (item: RelatedThreadSummary) => {
    setOpen(false);
    openRelatedAside({
      hostId: item.hostId,
      parentId: item.parentId,
      childId: item.childId,
      kind: item.kind,
    });
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        data-related-threads-trigger=""
        aria-expanded={open}
        title={t("header.button.title")}
        onClick={() => setOpen((prev) => !prev)}
      >
        <IconAgentPresetOutlineRegular size={13} />
        <span className={css.triggerLabel}>{t("header.button.label")}</span>
        <span className={css.countBadge}>{totalCount}</span>
        {hasRunning ? <span className={css.runningDot} /> : null}
        <IconChevronDownOutlineRegular size={12} />
      </button>

      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popoverRef}
              className={css.popover}
              data-related-threads-popover=""
              style={{ top: coords.top, left: coords.left }}
            >
              <SectionList
                kind="subagent"
                title={t("header.section.subagents")}
                emptyText={t("header.empty.subagents")}
                catalog={subagents}
                onSelect={handleSelect}
                onLoadMore={() => store.loadMoreCatalog(sessionId, "subagent")}
                onRefresh={() => store.refreshCatalog(sessionId, "subagent")}
                t={t}
              />
              <div className={css.divider} />
              <SectionList
                kind="sidechat"
                title={t("header.section.sidechats")}
                emptyText={t("header.empty.sidechats")}
                catalog={sidechats}
                onSelect={handleSelect}
                onLoadMore={() => store.loadMoreCatalog(sessionId, "sidechat")}
                onRefresh={() => store.refreshCatalog(sessionId, "sidechat")}
                t={t}
              />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
