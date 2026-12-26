import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { RelatedThreadCollabItem, RelatedThreadTarget } from "@codexhost/shared-contracts";
import {
  IconAgentPresetOutlineRegular,
  IconChevronRightOutlineRegular,
  TextShimmer,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { ChatNode } from "@deepseek-ai/dsh-client-ui-chat/client";
import { SubagentAvatar } from "./SubagentAvatar.tsx";
import {
  RELATED_THREADS_LOCALE_NS,
  type RelatedThreadsLocaleKey,
} from "./related-threads-locales.ts";
import type { RelatedThreadsStore } from "./related-threads-store.ts";
import {
  buildSubagentGroupModel,
  formatSubagentGroupSummary,
  normalizeSubagentBucket,
  parseCollabPayload,
  type SubagentExpandedRow,
  type SubagentStatusBucketKey,
} from "./subagent-group-model.ts";
import css from "./CollabToolRow.module.css";

export interface SubagentGroupRowInjected {
  readonly store: RelatedThreadsStore;
  readonly openRelatedAside: (target: RelatedThreadTarget) => void;
  readonly getLocale: () => string;
}

export type SubagentGroupRowProps = PropsRuntime<"conversation.chat.subagentGroup"> &
  SubagentGroupRowInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

/** Crisp monochrome 14px speech-bubble icon matching Codex Desktop's message sub-rows. */
function MessageBubbleIcon(): ReactNode {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 2.4c-3.2 0-5.6 2.15-5.6 4.9 0 1.44.68 2.72 1.77 3.6l-.62 2.35 2.48-.88c.62.2 1.29.31 1.97.31 3.2 0 5.6-2.15 5.6-4.9S11.2 2.4 8 2.4Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Prompt span that only attaches a full-text tooltip when its single-line text actually overflows. */
const OverflowPrompt = memo(function OverflowPrompt({
  text,
}: {
  readonly text: string;
}): ReactNode {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  const checkOverflow = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setOverflowing(el.scrollWidth > el.clientWidth + 1);
  }, []);
  return (
    <span
      ref={ref}
      className={css.promptTruncate}
      title={overflowing ? text : undefined}
      onPointerEnter={checkOverflow}
      onFocus={checkOverflow}
    >
      {text}
    </span>
  );
});

function ShimmerText({
  text,
  active,
  className,
}: {
  readonly text: string;
  readonly active: boolean;
  readonly className?: string;
}): ReactNode {
  if (!active) {
    return <span className={className}>{text}</span>;
  }
  return (
    <TextShimmer active className={className}>
      {className ? <TextShimmer className={className}>{text}</TextShimmer> : text}
    </TextShimmer>
  );
}

function bucketNamedKey(status: SubagentStatusBucketKey): RelatedThreadsLocaleKey {
  switch (status) {
    case "active":
      return "group.summary.named.active";
    case "completed":
      return "group.summary.named.completed";
    case "failed":
      return "group.summary.named.failed";
    case "interrupted":
      return "group.summary.named.interrupted";
    case "stopped":
      return "group.summary.named.stopped";
    case "unavailable":
      return "group.summary.named.unavailable";
  }
}

function bucketCountKey(status: SubagentStatusBucketKey, count: number): RelatedThreadsLocaleKey {
  const one = count === 1;
  switch (status) {
    case "active":
      return one ? "group.summary.one.active" : "group.summary.many.active";
    case "completed":
      return one ? "group.summary.one.completed" : "group.summary.many.completed";
    case "failed":
      return one ? "group.summary.one.failed" : "group.summary.many.failed";
    case "interrupted":
      return one ? "group.summary.one.interrupted" : "group.summary.many.interrupted";
    case "stopped":
      return one ? "group.summary.one.stopped" : "group.summary.many.stopped";
    case "unavailable":
      return one ? "group.summary.one.unavailable" : "group.summary.many.unavailable";
  }
}

function statusSuffixKey(status: SubagentStatusBucketKey): RelatedThreadsLocaleKey {
  switch (status) {
    case "active":
      return "group.row.status.active";
    case "completed":
      return "group.row.status.completed";
    case "failed":
      return "group.row.status.failed";
    case "interrupted":
      return "group.row.status.interrupted";
    case "stopped":
      return "group.row.status.stopped";
    case "unavailable":
      return "group.row.status.unavailable";
  }
}

function renderExpandedRow(
  row: SubagentExpandedRow,
  openRelatedAside: (target: RelatedThreadTarget) => void,
  t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>,
): ReactNode {
  const verified = row.verified;
  const openTarget =
    verified !== undefined
      ? () =>
          openRelatedAside({
            hostId: verified.hostId,
            parentId: verified.parentId,
            childId: verified.childId,
            kind: "subagent",
          })
      : undefined;

  const fallbackName =
    row.displayName ?? (row.receiverId ? row.receiverId.slice(0, 12) : t("kind.subagent"));
  const modelTooltip = row.model ? t("group.row.usesModel", { model: row.model }) : undefined;
  const roleText = row.role ? `(${row.role})` : null;

  const renderAgentName = (interactiveInline: boolean): ReactNode => {
    const labelNode =
      interactiveInline && openTarget !== undefined ? (
        <button
          type="button"
          className={css.agentButton}
          data-collab-view-aside={verified?.childId}
          onClick={openTarget}
        >
          {fallbackName}
        </button>
      ) : (
        <span className={css.agentNameText}>{fallbackName}</span>
      );
    if (!modelTooltip) return labelNode;
    return (
      <Tooltip label={modelTooltip} side="top" portal>
        {labelNode}
      </Tooltip>
    );
  };

  if (row.kind === "message") {
    return (
      <div
        key={row.key}
        className={css.subRow}
        data-collab-receiver={row.receiverId ?? undefined}
        data-subagent-row-kind="message"
      >
        <span className={css.subRowIcon}>
          <MessageBubbleIcon />
        </span>
        <span className={css.subRowLine}>
          <ShimmerText
            text={t("group.row.messagedPrefix")}
            active={row.inProgress}
            className={css.mutedSegment}
          />
          {renderAgentName(true)}
          {roleText ? <span className={css.mutedSegment}>{roleText}</span> : null}
          {t("group.row.messagedSuffix") ? (
            <span className={css.mutedSegment}>{t("group.row.messagedSuffix")}</span>
          ) : null}
          {row.prompt ? <OverflowPrompt text={row.prompt} /> : null}
        </span>
      </div>
    );
  }

  // Activity row: `[Avatar] Name (role) status [truncated prompt]`
  const isCloseOrResume = row.tool === "closeAgent" || row.tool === "resumeAgent";
  const statusBucket = isCloseOrResume
    ? normalizeSubagentBucket(row.operationStatus)
    : row.statusBucket;
  const statusText =
    isCloseOrResume && row.operationStatus === "completed"
      ? t(row.tool === "closeAgent" ? "group.row.closed" : "group.row.resumed")
      : t(statusSuffixKey(statusBucket));
  const statusClass = statusBucket === "failed" ? css.failedSegment : css.mutedSegment;
  const promptOrMessage = row.prompt ?? row.statusMessage;

  // When clickable and no separate inline prompt button conflict, make the whole row feel effortlessly clickable.
  if (openTarget !== undefined) {
    return (
      <div
        key={row.key}
        className={css.subRow}
        data-collab-receiver={row.receiverId ?? undefined}
        data-subagent-row-kind="activity"
      >
        <button
          type="button"
          className={css.subRowInteractive}
          data-collab-view-aside={verified?.childId}
          onClick={openTarget}
        >
          <span className={css.subRowIcon}>
            {row.receiverId ? (
              <SubagentAvatar seed={row.receiverId} size={14} />
            ) : (
              <IconAgentPresetOutlineRegular size={14} />
            )}
          </span>
          <span className={css.subRowLine}>
            {renderAgentName(false)}
            {roleText ? <span className={css.mutedSegment}>{roleText}</span> : null}
            <ShimmerText
              text={statusText}
              active={row.inProgress || row.statusBucket === "active"}
              className={statusClass}
            />
            {promptOrMessage ? <OverflowPrompt text={promptOrMessage} /> : null}
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      key={row.key}
      className={css.subRow}
      data-collab-receiver={row.receiverId ?? undefined}
      data-subagent-row-kind="activity"
    >
      <span className={css.subRowIcon}>
        {row.receiverId ? (
          <SubagentAvatar seed={row.receiverId} size={14} />
        ) : (
          <IconAgentPresetOutlineRegular size={14} />
        )}
      </span>
      <span className={css.subRowLine}>
        {renderAgentName(false)}
        {roleText ? <span className={css.mutedSegment}>{roleText}</span> : null}
        <ShimmerText
          text={statusText}
          active={row.inProgress || row.statusBucket === "active"}
          className={statusClass}
        />
        {promptOrMessage ? <OverflowPrompt text={promptOrMessage} /> : null}
      </span>
    </div>
  );
}

export interface SubagentActivityDisclosureProps {
  readonly sessionId: string;
  readonly collabs: readonly RelatedThreadCollabItem[];
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly store: RelatedThreadsStore;
  readonly openRelatedAside: (target: RelatedThreadTarget) => void;
  readonly locale: string;
  readonly t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>;
}

/**
 * Shared borderless Codex-style Subagent activity disclosure row used both by the
 * per-Turn `SubagentGroupRow` and by standalone `CollabToolRow` fallback renders.
 */
export function SubagentActivityDisclosure({
  sessionId,
  collabs,
  open,
  setOpen,
  store,
  openRelatedAside,
  locale,
  t,
}: SubagentActivityDisclosureProps): ReactNode {
  const isLocalParent =
    Boolean(sessionId) &&
    !sessionId.startsWith("web-remote:") &&
    !sessionId.startsWith("draft-") &&
    !sessionId.startsWith("readonly:");

  const catalog = useSyncExternalStore(
    useCallback(
      (listener) => store.subscribeCatalog(sessionId, "subagent", listener),
      [store, sessionId],
    ),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
  );

  const summaryTick = useSyncExternalStore(
    useCallback((listener) => store.subscribeKnownSummaries(listener), [store]),
    useCallback(
      () =>
        collabs
          .flatMap((c) => c.receiverThreadIds)
          .map((id) => {
            const s = store.findVerifiedChild(sessionId, "subagent", id);
            return s ? `${s.childId}:${s.title}:${s.status}:${s.model ?? ""}` : "";
          })
          .join("|"),
      [collabs, sessionId, store],
    ),
    useCallback(() => "", []),
  );

  const model = useMemo(
    () =>
      buildSubagentGroupModel(collabs, (receiverId) =>
        isLocalParent ? store.findVerifiedChild(sessionId, "subagent", receiverId) : undefined,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- summaryTick & catalog trigger re-resolution
    [collabs, isLocalParent, sessionId, store, catalog.items, summaryTick],
  );

  // Coalesced catalog load/refresh without mount storms.
  const receiverSignature = JSON.stringify([...model.allReceiverIds].sort());
  const receiverIds = useMemo(() => JSON.parse(receiverSignature) as string[], [receiverSignature]);
  const hasSpawnOrResume = collabs.some(
    (item) => item.tool === "spawnAgent" || item.tool === "resumeAgent",
  );
  useEffect(() => {
    if (!isLocalParent || collabs.length === 0) return;
    if (hasSpawnOrResume || receiverIds.length > 0) {
      store.ensureCatalogForReceivers(sessionId, receiverIds);
    } else {
      store.ensureLoaded(sessionId, "subagent");
    }
  }, [collabs.length, hasSpawnOrResume, isLocalParent, receiverIds, sessionId, store]);

  // On-demand verification when the parent catalog is paginated (`nextCursor !== null`).
  const checks = useMemo(
    () => new Map<string, { revision: number; state: "pending" | "confirmed" | "retryable" }>(),
    [sessionId, store, catalog.epoch],
  );
  const [checkVersion, setCheckVersion] = useState(0);
  useEffect(() => () => checks.clear(), [checks]);
  useEffect(() => {
    if (!isLocalParent || catalog.status !== "ready" || !catalog.nextCursor) return;
    for (const id of receiverIds) {
      const previous = checks.get(id);
      if (
        (previous &&
          (previous.state !== "retryable" || previous.revision === catalog.headRevision)) ||
        store.findVerifiedChild(sessionId, "subagent", id)
      ) {
        continue;
      }
      const check = { revision: catalog.headRevision, state: "pending" as const };
      checks.set(id, check);
      void store.verifyReceiverOnDemand(sessionId, id).then(
        () => {
          if (checks.get(id) === check) checks.set(id, { ...check, state: "confirmed" });
        },
        () => {
          if (checks.get(id) !== check) return;
          checks.set(id, { ...check, state: "retryable" });
          if (store.getCatalogSnapshot(sessionId, "subagent").headRevision > check.revision) {
            setCheckVersion((version) => version + 1);
          }
        },
      );
    }
  }, [
    catalog.headRevision,
    catalog.nextCursor,
    catalog.status,
    checks,
    checkVersion,
    isLocalParent,
    receiverIds,
    sessionId,
    store,
  ]);

  if (model.rows.length === 0) return null;

  const headline = formatSubagentGroupSummary(model.buckets, model.hasActive, locale, {
    named: (status, names) => t(bucketNamedKey(status), { names }),
    counted: (status, count) => t(bucketCountKey(status, count), { count: String(count) }),
    pendingActive: t("group.summary.pendingActive"),
    pendingFallback: t("group.summary.pendingFallback"),
  });

  return (
    <div className={css.groupRoot} data-subagent-group-row="">
      <button
        type="button"
        className={css.headerRow}
        aria-expanded={open}
        data-subagent-group-header=""
        onClick={() => setOpen(!open)}
      >
        <span className={css.iconSlot} aria-hidden="true">
          {model.avatarIds.length > 0 ? (
            model.avatarIds.map((id) => (
              <span key={id} className={css.avatarChip}>
                <SubagentAvatar seed={id} size={14} />
              </span>
            ))
          ) : (
            <IconAgentPresetOutlineRegular size={14} />
          )}
        </span>
        <ShimmerText text={headline} active={model.hasActive} className={css.summaryText} />
        <span className={css.chevron} aria-hidden="true">
          <IconChevronRightOutlineRegular size={14} />
        </span>
      </button>

      {open ? (
        <div className={css.steps} data-testid="turn-subagent-calls">
          {model.rows.map((row) => renderExpandedRow(row, openRelatedAside, t))}
        </div>
      ) : null}
    </div>
  );
}

export function SubagentGroupRow({
  sessionId,
  members,
  nodeStore,
  revision,
  open,
  setOpen,
  store,
  openRelatedAside,
  getLocale,
  t,
}: SubagentGroupRowProps): ReactNode {
  const collabs = useMemo(() => {
    const list: RelatedThreadCollabItem[] = [];
    for (const member of members) {
      const node = nodeStore.get(member.key) as ChatNode | undefined;
      if (node?.kind !== "tool-call") continue;
      const parsed = parseCollabPayload(node.data.root);
      if (parsed) list.push(parsed);
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- revision bumps on live member updates
  }, [members, nodeStore, revision]);

  if (collabs.length === 0) return null;

  return (
    <SubagentActivityDisclosure
      sessionId={sessionId}
      collabs={collabs}
      open={open}
      setOpen={setOpen}
      store={store}
      openRelatedAside={openRelatedAside}
      locale={getLocale()}
      t={t}
    />
  );
}
