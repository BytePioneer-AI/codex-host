import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { SideChatActions, SideChatDeleteDialog } from "./SideChatActions.tsx";
import type {
  RelatedSideChatQuote,
  RelatedThreadSummary,
  RelatedThreadTarget,
} from "@codexhost/shared-contracts";
import {
  IconChevronDownOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  type ApprovalCardLabels,
  type MenuEntry,
  type SelectionAnnotationDraft,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
  TranslateNS,
} from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import {
  isPendingApprovalLike,
  isPendingQuestionLike,
  PendingInteractionBody,
  pendingInteractionKind,
  type PendingInteractionBodyLabels,
} from "../shared/PendingInteractionBody.tsx";
import {
  isTerminalRelatedUnavailable,
  RelatedThreadTranscriptBody,
} from "./RelatedThreadTranscriptBody.tsx";
import {
  isSameSideChatQuote,
  SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS,
  SIDE_CHAT_MAX_QUOTE_CHARS,
  SIDE_CHAT_MAX_QUOTES,
  SideChatComposer,
  type SideChatComposerSubmitPayload,
  type SideChatPendingQuote,
} from "./SideChatComposer.tsx";
import { sideChatSendErrorMessage } from "./side-chat-composer-images.ts";
import { SideChatBranchIcon } from "./SideChatIcon.tsx";
import {
  parseRelatedThreadAddress,
  relatedThreadAddress,
  SIDE_CHAT_TAB_KIND,
} from "./related-threads-address.ts";
import { RELATED_THREADS_LOCALE_NS, relatedEffortLabel } from "./related-threads-locales.ts";
import { isEligibleLocalParent, type RelatedThreadsStore } from "./related-threads-store.ts";
import {
  formatElapsedDuration,
  formatRelatedRelativeTime,
  isActiveRelatedStatus,
} from "./subagent-group-model.ts";
import { sideChatVoiceKey, type VoiceInputLike } from "../voice-status-store.ts";
import css from "./RelatedThreadViewer.module.css";

export type SideChatPanelNavParams =
  | { readonly mode: "auto" }
  | { readonly mode: "list" }
  | { readonly mode: "new" }
  | { readonly mode: "detail"; readonly target: RelatedThreadTarget };

export interface SideChatViewerInjected {
  readonly store: RelatedThreadsStore;
  readonly getLocale: () => string;
  readonly voice?: VoiceInputLike | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
}

export type SideChatViewerProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsRenderSlots<"conversation.chat.readonly.sidechat"> &
  SideChatViewerInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

export type SideChatTabTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> &
  SideChatViewerInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

/** Resolve explicit Side Chat navigation parameters or a `dsh-resource://related-thread/sidechat/...` address. */
export function resolveSideChatNavState(
  contentId: string,
  params: unknown,
): SideChatPanelNavParams {
  if (params && typeof params === "object") {
    const candidate = params as Partial<SideChatPanelNavParams>;
    if (candidate.mode === "new") return { mode: "new" };
    if (candidate.mode === "list") return { mode: "list" };
    if (candidate.mode === "auto") return { mode: "auto" };
    if (candidate.mode === "detail" && candidate.target && candidate.target.kind === "sidechat") {
      return { mode: "detail", target: candidate.target };
    }
  }
  const parsed = parseRelatedThreadAddress(contentId);
  if (parsed?.kind === "sidechat") return { mode: "detail", target: parsed };
  return { mode: "auto" };
}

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

function PlusIcon(): ReactNode {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 3.25v9.5M3.25 8h9.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function SideChatTabTitle({ t }: SideChatTabTitleProps): ReactNode {
  const title = t("sidechat.tab.title");
  return (
    <>
      <SideChatBranchIcon size={14} className={css.tabTitleIcon} />
      <span className={css.tabTitleText} title={title}>
        {title}
      </span>
    </>
  );
}

const NEW_SIDE_CHAT_MENU_ID = "__new_side_chat__";

function SideChatHeaderSwitcher({
  parentId,
  activeChildId,
  titleText,
  store,
  onSelect,
  onNewSideChat,
  t,
}: {
  readonly parentId: string;
  readonly activeChildId?: string;
  readonly titleText: string;
  readonly store: RelatedThreadsStore;
  readonly onSelect: (target: RelatedThreadTarget) => void;
  readonly onNewSideChat: () => void;
  readonly t: SideChatViewerProps["t"];
}): ReactNode {
  const [open, setOpen] = useState(false);
  const sidechats = useSyncExternalStore(
    useCallback(
      (listener) => store.subscribeCatalog(parentId, "sidechat", listener),
      [store, parentId],
    ),
    useCallback(() => store.getCatalogSnapshot(parentId, "sidechat"), [store, parentId]),
    useCallback(() => store.getCatalogSnapshot(parentId, "sidechat"), [store, parentId]),
  );

  useEffect(() => {
    store.ensureLoaded(parentId, "sidechat");
  }, [parentId, store]);

  const items = useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = sidechats.items.map((item) => ({
      id: item.childId,
      label: item.title,
      role: "menuitemradio",
    }));
    if (entries.length > 0) {
      entries.push({ type: "separator", id: "__sep_new__" });
    }
    entries.push({
      id: NEW_SIDE_CHAT_MENU_ID,
      label: t("sidechat.switcher.newItem"),
      icon: <PlusIcon />,
    });
    return entries;
  }, [sidechats.items, t]);

  return (
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      items={items}
      selectedId={activeChildId}
      onSelect={(id) => {
        setOpen(false);
        if (id === NEW_SIDE_CHAT_MENU_ID) {
          onNewSideChat();
          return;
        }
        const matched = sidechats.items.find((item) => item.childId === id);
        if (matched) {
          onSelect({
            hostId: matched.hostId,
            parentId: matched.parentId,
            childId: matched.childId,
            kind: "sidechat",
          });
        }
      }}
      side="bottom"
      align="start"
      portal
      compact
      listClassName={css.switcherMenuList}
      anchor={
        <button
          type="button"
          className={css.switcherTrigger}
          data-side-chat-switcher=""
          aria-label={t("sidechat.switcher.label")}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          <span className={css.detailTitle} title={titleText}>
            {titleText}
          </span>
          <IconChevronDownOutlineRegular size={12} className={css.switcherChevron} />
        </button>
      }
    />
  );
}

function SideChatListView({
  sessionId,
  items,
  status,
  nextCursor,
  loadingMore,
  store,
  locale,
  onSelect,
  onNewSideChat,
  onDeleted,
  t,
}: {
  readonly sessionId: string;
  readonly items: readonly RelatedThreadSummary[];
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly nextCursor: string | null;
  readonly loadingMore: boolean;
  readonly store: RelatedThreadsStore;
  readonly locale: string;
  readonly onSelect: (target: RelatedThreadTarget) => void;
  readonly onNewSideChat: () => void;
  readonly onDeleted: (childId: string) => void;
  readonly t: SideChatViewerProps["t"];
}): ReactNode {
  // Refreshing page one can unmount the selected row while deletion is pending.
  const [selected, setSelected] = useState<RelatedThreadSummary | null>(null);
  const current = selected && items.find((item) => item.childId === selected.childId);
  if (current && current !== selected) setSelected(current);
  const hasActive = items.some((item) => isActiveRelatedStatus(item.status));
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const intervalMs = hasActive ? 1_000 : 60_000;
    const timer = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [hasActive]);

  return (
    <div className={css.listScroll} data-side-chat-list="">
      <div className={css.listInner}>
        <section className={css.section} data-related-list-section="sidechats">
          <div className={css.boundaryHintRow}>
            <div className={css.boundaryPill} data-side-chat-boundary="">
              <span className={css.boundaryIcon}>
                <SideChatBranchIcon size={13} />
              </span>
              <span className={css.boundaryText}>{t("sidechat.boundaryHint")}</span>
            </div>
          </div>

          <div className={css.sidechatToolbar}>
            <h2 className={css.sidechatHeading}>
              {t("list.section.sidechats", { count: String(items.length) })}
            </h2>
            <button
              type="button"
              className={css.newSidechatButton}
              data-side-chat-new-button=""
              onClick={onNewSideChat}
            >
              <PlusIcon />
              <span>{t("sidechat.new")}</span>
            </button>
          </div>

          {status === "error" && items.length === 0 ? (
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

          <div className={css.rowList}>
            {items.map((item) => {
              const isActive = isActiveRelatedStatus(item.status);
              const trailingTime = isActive
                ? item.createdAt !== undefined
                  ? formatElapsedDuration(item.createdAt, nowMs)
                  : t("list.status.working")
                : formatRelatedRelativeTime(item.updatedAt, nowMs, locale);
              return (
                <div className={css.sideChatRow} key={item.childId}>
                  <button
                    type="button"
                    className={css.listRow}
                    data-related-list-item={item.childId}
                    data-related-kind="sidechat"
                    onClick={() =>
                      onSelect({
                        hostId: item.hostId,
                        parentId: item.parentId,
                        childId: item.childId,
                        kind: "sidechat",
                      })
                    }
                  >
                    <span className={css.rowAvatar} aria-hidden="true">
                      <span className={css.sidechatIconBox}>
                        <SideChatBranchIcon size={15} />
                      </span>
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
                  <SideChatActions item={item} onDelete={setSelected} t={t} />
                </div>
              );
            })}
          </div>

          {selected && (
            <SideChatDeleteDialog
              item={selected}
              store={store}
              t={t}
              onClose={() => setSelected(null)}
              onDeleted={onDeleted}
            />
          )}
          {nextCursor ? (
            <button
              type="button"
              className={css.loadMore}
              disabled={loadingMore}
              onClick={() => store.loadMoreCatalog(sessionId, "sidechat")}
            >
              {loadingMore ? t("list.loading") : t("list.loadMore")}
            </button>
          ) : null}
        </section>
      </div>
    </div>
  );
}

interface PendingCreatedSideChat {
  readonly childId: string;
  readonly harnessId: string;
  readonly model?: string | null;
}

function NewSideChatView({
  sessionId,
  parentHarnessId,
  hasHistory,
  store,
  voice,
  voiceT,
  onCreatingChange,
  onBack,
  onSelect,
  t,
}: {
  readonly sessionId: string;
  readonly parentHarnessId?: string;
  readonly hasHistory: boolean;
  readonly store: RelatedThreadsStore;
  readonly voice?: VoiceInputLike | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
  readonly onCreatingChange: (active: boolean) => void;
  readonly onBack: () => void;
  readonly onSelect: (target: RelatedThreadTarget) => void;
  readonly t: SideChatViewerProps["t"];
}): ReactNode {
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingCreated, setPendingCreated] = useState<PendingCreatedSideChat | null>(null);
  const pendingQuote = useSyncExternalStore(
    useCallback(
      (listener) => store.subscribePendingSideChatQuote(sessionId, listener),
      [sessionId, store],
    ),
    useCallback(() => store.getPendingSideChatQuote(sessionId), [sessionId, store]),
    useCallback(() => store.getPendingSideChatQuote(sessionId), [sessionId, store]),
  );

  const handleSubmit = useCallback(
    async (payload: SideChatComposerSubmitPayload): Promise<boolean> => {
      setSubmitting(true);
      setErrorMessage(null);
      onCreatingChange(true);
      let activeCreated = pendingCreated;
      try {
        if (!activeCreated) {
          const created = await store.createSideChat({
            hostId: "local",
            parentId: sessionId,
            ...(payload.selection
              ? {
                  harnessId: payload.selection.harnessId,
                  model: payload.selection.model,
                }
              : {}),
          });
          activeCreated = {
            childId: created.childId,
            harnessId: created.summary.harnessId,
            model: payload.selection?.label ?? created.summary.model ?? null,
          };
          setPendingCreated(activeCreated);
        }
        await store.sendSideChatMessage({
          hostId: "local",
          parentId: sessionId,
          childId: activeCreated.childId,
          text: payload.text,
          ...(payload.quotes.length > 0 ? { quotes: [...payload.quotes] } : {}),
          ...(payload.images.length > 0 ? { images: [...payload.images] } : {}),
          ...(pendingCreated && payload.selection ? { model: payload.selection.model } : {}),
          requestId: randomUUID(),
        });
        setPendingCreated(null);
        onCreatingChange(false);
        onSelect({
          hostId: "local",
          parentId: sessionId,
          childId: activeCreated.childId,
          kind: "sidechat",
        });
        return true;
      } catch (error) {
        const message = sideChatSendErrorMessage(
          error,
          t,
          activeCreated ? t("sidechat.composer.sendError") : t("sidechat.composer.createError"),
        );
        if (!activeCreated) {
          onCreatingChange(false);
        }
        setErrorMessage(message);
        return false;
      } finally {
        setSubmitting(false);
      }
    },
    [onCreatingChange, onSelect, pendingCreated, sessionId, store, t],
  );

  return (
    <>
      {hasHistory ? (
        <div className={css.detailHeader} data-related-detail-header="">
          <button
            type="button"
            className={css.backButton}
            data-related-back=""
            aria-label={t("sidechat.back")}
            title={t("sidechat.back")}
            onClick={onBack}
          >
            <BackArrowIcon />
          </button>
          <span className={css.rowAvatar} aria-hidden="true">
            <span className={css.sidechatIconBox}>
              <SideChatBranchIcon size={15} />
            </span>
          </span>
          <SideChatHeaderSwitcher
            parentId={sessionId}
            titleText={t("sidechat.newTitle")}
            store={store}
            onSelect={onSelect}
            onNewSideChat={() => {
              setPendingCreated(null);
              setErrorMessage(null);
              onCreatingChange(false);
            }}
            t={t}
          />
        </div>
      ) : null}

      <div className={css.newSidechatStage} data-side-chat-new-stage="">
        <span className={css.sidechatEmptyIcon} aria-hidden="true">
          <SideChatBranchIcon size={18} />
        </span>
        <h3 className={css.sidechatEmptyTitle}>{t("sidechat.empty.title")}</h3>
        <p className={css.sidechatEmptyDesc}>{t("sidechat.empty.description")}</p>
        <div className={css.boundaryPill} data-side-chat-boundary="">
          <span className={css.boundaryIcon}>
            <SideChatBranchIcon size={13} />
          </span>
          <span className={css.boundaryText}>{t("sidechat.boundaryHint")}</span>
        </div>
      </div>

      <SideChatComposer
        mode={pendingCreated ? "reply" : "create"}
        running={false}
        submitting={submitting}
        {...(parentHarnessId ? { parentHarnessId } : {})}
        {...(pendingCreated ? { lockedHarnessId: pendingCreated.harnessId } : {})}
        currentModelLabel={pendingCreated?.model ?? null}
        errorMessage={errorMessage}
        onDismissError={() => setErrorMessage(null)}
        incomingQuote={pendingQuote}
        onClaimIncomingQuote={(id) => store.claimPendingSideChatQuote(sessionId, id)}
        onSubmit={handleSubmit}
        voiceKey={sideChatVoiceKey(sessionId)}
        {...(voice ? { voice } : {})}
        {...(voiceT ? { voiceT } : {})}
        t={t}
      />
    </>
  );
}

function SideChatInteractionTray({
  childId,
  pending,
  t,
}: {
  readonly childId: string;
  readonly pending: unknown;
  readonly t: SideChatViewerProps["t"];
}): ReactNode {
  const approvalLabels = useMemo<ApprovalCardLabels>(
    () => ({
      detailAria: t("sidechat.interaction.detailAria"),
      expand: t("sidechat.interaction.expand"),
      collapse: t("sidechat.interaction.collapse"),
      moreOptions: t("sidechat.interaction.moreOptions"),
      categoryTerminal: t("sidechat.interaction.categoryTerminal"),
      categoryFiles: t("sidechat.interaction.categoryFiles"),
      categoryPermission: t("sidechat.interaction.categoryPermission"),
    }),
    [t],
  );
  const bodyLabels = useMemo<PendingInteractionBodyLabels>(
    () => ({
      approvalLabels,
      allowOnce: t("sidechat.interaction.allowOnce"),
      reject: t("sidechat.interaction.reject"),
      submitAnswer: t("sidechat.interaction.submitAnswer"),
      dismiss: t("sidechat.interaction.dismiss"),
      skip: t("sidechat.interaction.skip"),
      skipped: t("sidechat.interaction.skipped"),
      otherPlaceholder: t("sidechat.interaction.otherPlaceholder"),
      answerIncomplete: t("sidechat.interaction.answerIncomplete"),
      answerFailed: (message) => t("sidechat.interaction.answerFailed", { message }),
      approvalFallback: (tool) => t("sidechat.interaction.approvalFallback", { tool }),
    }),
    [approvalLabels, t],
  );

  if (!isPendingQuestionLike(pending) && !isPendingApprovalLike(pending)) {
    return null;
  }

  const kind = pendingInteractionKind(pending) ?? "question";
  const cardKey =
    typeof pending.key === "string" && pending.key.length > 0 ? pending.key : `${childId}:${kind}`;
  const titleKey =
    kind === "approval"
      ? "sidechat.interaction.approvalTitle"
      : kind === "plan-review"
        ? "sidechat.interaction.planTitle"
        : "sidechat.interaction.questionTitle";

  return (
    <section
      className={css.interactionTray}
      aria-label={t("sidechat.interaction.trayAria")}
      data-side-chat-interaction-tray=""
    >
      <div
        className={css.interactionCard}
        data-side-chat-interaction-card={childId}
        data-side-chat-interaction-kind={kind}
      >
        <div className={css.interactionHeader}>
          <IconWarningOutlineRegular size={14} className={css.interactionWarnIcon} />
          <span className={css.interactionTitle}>{t(titleKey)}</span>
        </div>
        <PendingInteractionBody
          key={cardKey}
          pending={pending}
          cardKey={cardKey}
          labels={bodyLabels}
        />
      </div>
    </section>
  );
}

function SideChatDetailView({
  target,
  store,
  voice,
  voiceT,
  useSessionStatus,
  onBringToMain,
  renderSlot,
  onBack,
  onSelect,
  onNewSideChat,
  t,
}: {
  readonly target: RelatedThreadTarget;
  readonly store: RelatedThreadsStore;
  readonly voice?: VoiceInputLike | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
  readonly useSessionStatus: SideChatViewerProps["useSessionStatus"];
  readonly onBringToMain: (payload: {
    readonly text: string;
    readonly title?: string | undefined;
    readonly childId: string;
  }) => boolean;
  readonly renderSlot: SideChatViewerProps["renderSlot"];
  readonly onBack: () => void;
  readonly onSelect: (target: RelatedThreadTarget) => void;
  readonly onNewSideChat: () => void;
  readonly t: SideChatViewerProps["t"];
}): ReactNode {
  const [submitting, setSubmitting] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [pendingQuotes, setPendingQuotes] = useState<readonly SideChatPendingQuote[]>([]);
  const pendingQuotesRef = useRef<readonly SideChatPendingQuote[]>([]);
  pendingQuotesRef.current = pendingQuotes;
  const quotesRef = useRef<readonly RelatedSideChatQuote[]>([]);
  const [fallbackNotice, setFallbackNotice] = useState<string | undefined>(() =>
    store.getSideChatFallbackNotice(target.childId),
  );

  useEffect(() => {
    setComposerError(null);
    pendingQuotesRef.current = [];
    setPendingQuotes([]);
    quotesRef.current = [];
    setFallbackNotice(store.getSideChatFallbackNotice(target.childId));
  }, [store, target.childId]);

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

  const deleted = snapshot.errorCode === "related-thread/deleted";
  useEffect(() => {
    if (deleted) voice?.discard(sideChatVoiceKey(target.parentId, target.childId));
  }, [deleted, target.childId, target.parentId, voice]);

  const pendingInteraction = useSessionStatus(
    (map) => map.get(target.childId as SessionId)?.pendingInteraction,
  );
  const summary = snapshot.summary;
  const status = summary?.status ?? "unknown";
  const titleText = summary?.title ?? target.childId;
  const effortText = relatedEffortLabel(summary?.reasoningEffort, t);
  const metaParts = [summary?.model?.trim(), effortText].filter((part): part is string =>
    Boolean(part),
  );
  const metaText = metaParts.join(" · ");
  const isTerminalUnavailable = isTerminalRelatedUnavailable(snapshot);
  const isComposerDisabled =
    isTerminalUnavailable && snapshot.bodyUnavailableReason !== "cold-read-unsupported";

  const handleSideChatSend = useCallback(
    async (payload: SideChatComposerSubmitPayload): Promise<boolean> => {
      setSubmitting(true);
      setComposerError(null);
      try {
        await store.sendSideChatMessage({
          hostId: target.hostId,
          parentId: target.parentId,
          childId: target.childId,
          text: payload.text,
          ...(payload.quotes.length > 0 ? { quotes: [...payload.quotes] } : {}),
          ...(payload.images.length > 0 ? { images: [...payload.images] } : {}),
          ...(payload.selection ? { model: payload.selection.model } : {}),
          requestId: randomUUID(),
        });
        return true;
      } catch (error) {
        setComposerError(sideChatSendErrorMessage(error, t, t("sidechat.composer.sendError")));
        return false;
      } finally {
        setSubmitting(false);
      }
    },
    [store, t, target.childId, target.hostId, target.parentId],
  );

  const handleSideChatInterrupt = useCallback(async () => {
    setComposerError(null);
    try {
      await store.interruptSideChat({
        hostId: target.hostId,
        parentId: target.parentId,
        childId: target.childId,
      });
    } catch (error) {
      setComposerError(
        error instanceof Error && error.message ? error.message : t("sidechat.composer.stopError"),
      );
    }
  }, [store, t, target.childId, target.hostId, target.parentId]);

  const handleDetailBringToMain = useCallback(
    (text: string): boolean =>
      onBringToMain({ text, title: summary?.title, childId: target.childId }),
    [onBringToMain, summary?.title, target.childId],
  );

  const canQuoteSelection = summary?.archived !== true && !isComposerDisabled;
  const handleQuoteSelection = useCallback(
    (draft: SelectionAnnotationDraft): boolean => {
      if (!canQuoteSelection || submitting) return false;
      const trimmedText = draft.text.trim();
      const trimmedAnnotation = draft.annotation?.trim();
      if (trimmedText.length === 0) return false;
      if (trimmedText.length > SIDE_CHAT_MAX_QUOTE_CHARS) {
        setComposerError(
          t("sidechat.composer.quoteTooLong", { max: SIDE_CHAT_MAX_QUOTE_CHARS.toLocaleString() }),
        );
        return false;
      }
      if (trimmedAnnotation && trimmedAnnotation.length > SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS) {
        setComposerError(
          t("sidechat.composer.quoteNoteTooLong", {
            max: SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS.toLocaleString(),
          }),
        );
        return false;
      }
      const nextQuote: RelatedSideChatQuote = {
        text: trimmedText,
        ...(trimmedAnnotation ? { annotation: trimmedAnnotation } : {}),
      };
      const current = quotesRef.current;
      const isDuplicate =
        current.some((entry) => isSameSideChatQuote(entry, nextQuote)) ||
        pendingQuotesRef.current.some((item) => isSameSideChatQuote(item.quote, nextQuote));
      // Composer enforces the cap against the actual quote array length, so count
      // every occupied slot and only deduplicate distinct queued additions.
      const distinctPending: RelatedSideChatQuote[] = [];
      for (const item of pendingQuotesRef.current) {
        if (
          !current.some((entry) => isSameSideChatQuote(entry, item.quote)) &&
          !distinctPending.some((entry) => isSameSideChatQuote(entry, item.quote))
        ) {
          distinctPending.push(item.quote);
        }
      }
      if (!isDuplicate && current.length + distinctPending.length >= SIDE_CHAT_MAX_QUOTES) {
        setComposerError(
          t("sidechat.composer.quoteTooMany", { max: SIDE_CHAT_MAX_QUOTES.toLocaleString() }),
        );
        return false;
      }
      setComposerError(null);
      const nextQueue = [...pendingQuotesRef.current, { id: randomUUID(), quote: nextQuote }];
      pendingQuotesRef.current = nextQueue;
      setPendingQuotes(nextQueue);
      return true;
    },
    [canQuoteSelection, submitting, t],
  );

  return (
    <>
      <div className={css.detailHeader} data-related-detail-header="">
        <button
          type="button"
          className={css.backButton}
          data-related-back=""
          aria-label={t("sidechat.back")}
          title={t("sidechat.back")}
          onClick={onBack}
        >
          <BackArrowIcon />
        </button>
        <span className={css.rowAvatar} aria-hidden="true">
          <span className={css.sidechatIconBox}>
            <SideChatBranchIcon size={15} />
          </span>
        </span>
        <div className={css.switcherSlot}>
          <SideChatHeaderSwitcher
            parentId={target.parentId}
            activeChildId={target.childId}
            titleText={titleText}
            store={store}
            onSelect={onSelect}
            onNewSideChat={onNewSideChat}
            t={t}
          />
        </div>
        {metaText ? (
          <span className={css.detailMeta} title={metaText}>
            {metaText}
          </span>
        ) : null}
        <button
          type="button"
          className={css.headerIconButton}
          data-side-chat-header-new=""
          aria-label={t("sidechat.new")}
          title={t("sidechat.new")}
          onClick={onNewSideChat}
        >
          <PlusIcon />
        </button>
      </div>

      <div className={css.boundaryHintBar}>
        <div className={css.boundaryPill} data-side-chat-boundary="">
          <span className={css.boundaryIcon}>
            <SideChatBranchIcon size={13} />
          </span>
          <span className={css.boundaryText}>{t("sidechat.boundaryHint")}</span>
        </div>
      </div>

      {fallbackNotice ? (
        <div className={css.fallbackNotice} role="status" data-side-chat-fallback-notice="">
          <span>{fallbackNotice}</span>
          <button
            type="button"
            className={css.inlineAction}
            onClick={() => {
              store.dismissSideChatFallbackNotice(target.childId);
              setFallbackNotice(undefined);
            }}
          >
            {t("notice.dismiss")}
          </button>
        </div>
      ) : null}

      <RelatedThreadTranscriptBody
        target={target}
        snapshot={snapshot}
        store={store}
        onBringToMain={handleDetailBringToMain}
        onQuoteSelection={canQuoteSelection ? handleQuoteSelection : undefined}
        renderSlot={(_slotName, props) => renderSlot("conversation.chat.readonly.sidechat", props)}
        t={t}
      />

      {summary?.archived === true ? (
        <div className={css.boundaryBanner} data-side-chat-archived="">
          <span className={css.boundaryText}>{t("sidechat.archivedNotice")}</span>
        </div>
      ) : (
        <>
          <SideChatInteractionTray childId={target.childId} pending={pendingInteraction} t={t} />
          <SideChatComposer
            mode="reply"
            running={status === "running"}
            submitting={submitting}
            disabled={isComposerDisabled}
            {...(summary?.harnessId ? { lockedHarnessId: summary.harnessId } : {})}
            currentModelLabel={summary?.model ?? null}
            errorMessage={composerError}
            onDismissError={() => setComposerError(null)}
            incomingQuote={pendingQuotes[0] ?? null}
            onIncomingQuoteHandled={(id) => {
              const next = pendingQuotesRef.current.filter((item) => item.id !== id);
              pendingQuotesRef.current = next;
              setPendingQuotes(next);
            }}
            onQuotesChange={(nextQuotes) => {
              quotesRef.current = nextQuotes;
            }}
            onSubmit={handleSideChatSend}
            onInterrupt={handleSideChatInterrupt}
            voiceKey={sideChatVoiceKey(target.parentId, target.childId)}
            {...(voice ? { voice } : {})}
            {...(voiceT ? { voiceT } : {})}
            t={t}
          />
        </>
      )}
    </>
  );
}

export function SideChatViewer({
  sessionId,
  useTabInfo,
  useProjection,
  useSessionStatus,
  useInput,
  inputActions,
  renderSlot,
  store,
  getLocale,
  voice,
  voiceT,
  t,
}: SideChatViewerProps): ReactNode {
  const existingAnnotations = useInput((state) => state.responseAnnotations);
  const annotationsRef = useRef(existingAnnotations);
  annotationsRef.current = existingAnnotations;
  const handleBringToMain = useCallback(
    (payload: {
      readonly text: string;
      readonly title?: string | undefined;
      readonly childId: string;
    }): boolean => {
      const trimmed = payload.text.trim();
      if (trimmed.length === 0) return false;
      const cleanTitle = payload.title?.trim();
      const from =
        cleanTitle && cleanTitle !== payload.childId
          ? `${t("sidechat.tab.title")} · ${cleanTitle}`
          : t("sidechat.tab.title");
      const sourceId = payload.childId;
      if (
        annotationsRef.current.some((item) => item.text === trimmed && item.sourceId === sourceId)
      ) {
        return true;
      }
      const id = inputActions.addResponseAnnotation({ text: trimmed, from, sourceId });
      if (id === undefined) return false;
      annotationsRef.current = [...annotationsRef.current, { id, text: trimmed, from, sourceId }];
      return true;
    },
    [inputActions, t],
  );
  const { tab } = useTabInfo();
  const parentHarnessId = useProjection("harnessIdentity")?.id;
  const navParams = tab.navigation.params;
  const navState = useMemo(
    () => resolveSideChatNavState(tab.contentId, navParams),
    [tab.contentId, navParams],
  );

  const eligible = isEligibleLocalParent(sessionId);
  const [creatingSessionId, setCreatingSessionId] = useState<string | null>(null);
  useEffect(() => {
    if (creatingSessionId !== null && creatingSessionId !== sessionId) {
      setCreatingSessionId(null);
    }
  }, [creatingSessionId, sessionId]);
  const sidechats = useSyncExternalStore(
    useCallback(
      (listener) => (eligible ? store.subscribeCatalog(sessionId, "sidechat", listener) : () => {}),
      [eligible, sessionId, store],
    ),
    useCallback(() => store.getCatalogSnapshot(sessionId, "sidechat"), [sessionId, store]),
    useCallback(() => store.getCatalogSnapshot(sessionId, "sidechat"), [sessionId, store]),
  );

  useEffect(() => {
    if (eligible) {
      store.ensureLoaded(sessionId, "sidechat");
    }
  }, [eligible, sessionId, store]);

  // Pin the auto-selected latest Side Chat per session so background refreshes never yank focus.
  const [pinnedAuto, setPinnedAuto] = useState<{
    readonly sessionId: string;
    readonly target: RelatedThreadTarget;
  } | null>(null);

  useEffect(() => {
    if (!eligible || navState.mode !== "auto") return;
    if (pinnedAuto?.sessionId === sessionId) return;
    const latest = sidechats.items[0];
    if (!latest) return;
    setPinnedAuto({
      sessionId,
      target: {
        hostId: latest.hostId,
        parentId: latest.parentId,
        childId: latest.childId,
        kind: "sidechat",
      },
    });
  }, [eligible, navState.mode, pinnedAuto, sessionId, sidechats.items]);

  const navigate = useCallback(
    (params: SideChatPanelNavParams) => {
      setCreatingSessionId(null);
      tab.actions.openTab(SIDE_CHAT_TAB_KIND, { replaceTab: true, params });
    },
    [tab.actions],
  );

  const explicitTarget =
    navState.mode === "detail" && navState.target.parentId === sessionId ? navState.target : null;
  const autoTarget =
    navState.mode === "auto"
      ? pinnedAuto?.sessionId === sessionId
        ? pinnedAuto.target
        : sidechats.items[0]
          ? {
              hostId: sidechats.items[0].hostId,
              parentId: sidechats.items[0].parentId,
              childId: sidechats.items[0].childId,
              kind: "sidechat" as const,
            }
          : null
      : null;

  const activeTarget = explicitTarget ?? (creatingSessionId === sessionId ? null : autoTarget);
  const hasHistory = sidechats.items.length > 0;
  const isInitialLoading =
    !activeTarget &&
    navState.mode !== "new" &&
    (sidechats.status === "idle" || sidechats.status === "loading") &&
    !hasHistory;
  const isInitialError =
    !activeTarget && navState.mode !== "new" && sidechats.status === "error" && !hasHistory;
  const showList = navState.mode === "list" && hasHistory;

  const viewerMode = activeTarget
    ? "sidechat"
    : showList
      ? "list"
      : isInitialLoading
        ? "loading"
        : isInitialError
          ? "error"
          : "new-sidechat";

  return (
    <div
      className={css.root}
      data-side-chat-viewer={viewerMode}
      data-related-thread-viewer={viewerMode}
      data-related-thread-child={activeTarget?.childId}
    >
      {!eligible ? (
        <div className={css.emptyState}>{t("list.unsupported")}</div>
      ) : activeTarget ? (
        <SideChatDetailView
          key={relatedThreadAddress(activeTarget)}
          target={activeTarget}
          store={store}
          {...(voice ? { voice } : {})}
          {...(voiceT ? { voiceT } : {})}
          useSessionStatus={useSessionStatus}
          onBringToMain={handleBringToMain}
          renderSlot={renderSlot}
          onBack={() => navigate({ mode: "list" })}
          onSelect={(target) => navigate({ mode: "detail", target })}
          onNewSideChat={() => navigate({ mode: "new" })}
          t={t}
        />
      ) : isInitialLoading ? (
        <div className={css.emptyState}>{t("list.loading")}</div>
      ) : isInitialError ? (
        <div className={css.fallbackBody}>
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
        </div>
      ) : showList ? (
        <SideChatListView
          key={sessionId}
          sessionId={sessionId}
          items={sidechats.items}
          status={sidechats.status}
          nextCursor={sidechats.nextCursor}
          loadingMore={sidechats.loadingMore}
          store={store}
          locale={getLocale()}
          onSelect={(target) => navigate({ mode: "detail", target })}
          onNewSideChat={() => navigate({ mode: "new" })}
          onDeleted={(childId) => {
            voice?.discard(sideChatVoiceKey(sessionId, childId));
            setPinnedAuto((prev) => (prev?.target.childId === childId ? null : prev));
          }}
          t={t}
        />
      ) : (
        <NewSideChatView
          key={sessionId}
          sessionId={sessionId}
          {...(parentHarnessId ? { parentHarnessId } : {})}
          hasHistory={hasHistory}
          store={store}
          {...(voice ? { voice } : {})}
          {...(voiceT ? { voiceT } : {})}
          onCreatingChange={(active) => setCreatingSessionId(active ? sessionId : null)}
          onBack={() => navigate({ mode: "list" })}
          onSelect={(target) => navigate({ mode: "detail", target })}
          t={t}
        />
      )}
    </div>
  );
}
