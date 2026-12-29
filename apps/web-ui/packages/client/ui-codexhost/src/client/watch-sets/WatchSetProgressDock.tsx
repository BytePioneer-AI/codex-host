import {
  useCallback,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  RelatedThreadTarget,
  WatchSetMemberState,
  WatchSetProgress,
  WatchSetProgressMember,
} from "@codexhost/shared-contracts";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  HostObservable,
  PropsLocale,
  PropsRuntime,
  TranslateNS,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  localThreadId,
  threadReferenceUri,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  RoleAvatar,
  sessionRoleAvatar,
  StateDot,
  subscribeRoleAvatars,
  roleAvatarsVersion,
  Tag,
  type StateDotState,
  type TagTone,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { RelatedThreadsStore } from "../related-threads/related-threads-store.ts";
import { WATCH_SETS_LOCALE_NS, type WatchSetsLocaleKey } from "./watch-sets-locales.ts";
import {
  allMembersCompleted,
  isEligibleWatchSetThread,
  canDismissWatchSet,
  type WatchSetsStore,
} from "./watch-sets-store.ts";
import css from "./WatchSetProgressDock.module.css";

export interface WatchSetMemberNavigationActions {
  readonly relatedStore: Pick<RelatedThreadsStore, "findVerifiedChild">;
  readonly openRelatedAside: (target: RelatedThreadTarget) => void;
  readonly navigateRelated: (threadId: string) => void;
  readonly openSession: (sessionId: string) => void;
}

export interface WatchSetProgressDockInjected extends WatchSetMemberNavigationActions {
  readonly store: WatchSetsStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly relatedStore: RelatedThreadsStore;
}

export type WatchSetProgressDockProps = PropsRuntime<"conversation.input.dock"> &
  PropsLocale<typeof WATCH_SETS_LOCALE_NS> &
  WatchSetProgressDockInjected;

type TranslateFn = TranslateNS<typeof WATCH_SETS_LOCALE_NS>;

function isMemberActive(state: WatchSetMemberState): boolean {
  return state === "running" || state === "pending";
}

function memberDotState(state: WatchSetMemberState): StateDotState {
  switch (state) {
    case "running":
      return "ongoing";
    case "pending":
    case "cancelled":
      return "idle";
    case "completed":
      return "done";
    case "needsInput":
    case "interrupted":
    case "timedOut":
      return "warning";
    case "failed":
    case "unreadable":
    case "notFound":
      return "error";
  }
}

function memberStateTone(
  state: WatchSetMemberState,
): "active" | "done" | "warning" | "error" | "muted" {
  switch (state) {
    case "running":
      return "active";
    case "completed":
      return "done";
    case "needsInput":
    case "interrupted":
    case "timedOut":
      return "warning";
    case "failed":
    case "unreadable":
    case "notFound":
      return "error";
    case "pending":
    case "cancelled":
      return "muted";
  }
}

function memberStateLocaleKey(state: WatchSetMemberState): WatchSetsLocaleKey {
  switch (state) {
    case "pending":
      return "member.state.pending";
    case "running":
      return "member.state.running";
    case "completed":
      return "member.state.completed";
    case "failed":
      return "member.state.failed";
    case "interrupted":
      return "member.state.interrupted";
    case "needsInput":
      return "member.state.needsInput";
    case "timedOut":
      return "member.state.timedOut";
    case "unreadable":
      return "member.state.unreadable";
    case "notFound":
      return "member.state.notFound";
    case "cancelled":
      return "member.state.cancelled";
  }
}

function hasErrorMember(watchSet: WatchSetProgress): boolean {
  return watchSet.members.some(
    (member) =>
      member.state === "failed" || member.state === "unreadable" || member.state === "notFound",
  );
}

function hasWarningMember(watchSet: WatchSetProgress): boolean {
  return watchSet.members.some(
    (member) =>
      member.state === "needsInput" ||
      member.state === "timedOut" ||
      member.state === "interrupted" ||
      member.state === "cancelled",
  );
}

function waveDotState(watchSet: WatchSetProgress): StateDotState {
  if (hasErrorMember(watchSet)) return "error";
  if (
    watchSet.deliveryState === "revoked" ||
    watchSet.reason === "watchTimedOut" ||
    hasWarningMember(watchSet)
  ) {
    return "warning";
  }
  return allMembersCompleted(watchSet) ? "done" : "ongoing";
}

function waveDeliveryBadge(
  watchSet: WatchSetProgress,
  t: TranslateFn,
): { readonly label: string; readonly tone: TagTone } | null {
  switch (watchSet.deliveryState) {
    case "watching":
      return null;
    case "pendingDelivery":
    case "inFlight":
      return { label: t(`delivery.${watchSet.deliveryState}`), tone: "info" };
    case "revoked":
      return { label: t("delivery.revoked"), tone: "neutral" };
    case "undeliverable":
      return { label: t("delivery.undeliverable"), tone: "danger" };
    case "deliveryUnknown":
      return { label: t("delivery.deliveryUnknown"), tone: "warning" };
    case "delivered":
    case "settled": {
      if (watchSet.reason === "watchTimedOut") {
        return { label: t("reason.watchTimedOut"), tone: "warning" };
      }
      const tone: TagTone = hasErrorMember(watchSet)
        ? "danger"
        : hasWarningMember(watchSet)
          ? "warning"
          : "success";
      return { label: t(`delivery.${watchSet.deliveryState}`), tone };
    }
  }
}

export function formatWatchSetSummary(watchSet: WatchSetProgress, t: TranslateFn): string {
  const total = watchSet.members.length;
  const completed = Math.max(0, Math.min(watchSet.completedCount, total));
  let running = 0;
  let pending = 0;
  let needsInput = 0;
  let failed = 0;
  let interrupted = 0;

  for (const member of watchSet.members) {
    switch (member.state) {
      case "running":
        running += 1;
        break;
      case "pending":
        pending += 1;
        break;
      case "needsInput":
        needsInput += 1;
        break;
      case "failed":
      case "unreadable":
      case "notFound":
        failed += 1;
        break;
      case "interrupted":
      case "timedOut":
      case "cancelled":
        interrupted += 1;
        break;
      case "completed":
        break;
    }
  }

  const segments: string[] = [
    t("summary.completed", { completed: String(completed), total: String(total) }),
  ];
  if (running > 0) segments.push(t("summary.running", { count: String(running) }));
  if (pending > 0) segments.push(t("summary.pending", { count: String(pending) }));
  if (needsInput > 0) segments.push(t("summary.needsInput", { count: String(needsInput) }));
  if (failed > 0) segments.push(t("summary.failed", { count: String(failed) }));
  if (interrupted > 0) segments.push(t("summary.interrupted", { count: String(interrupted) }));
  return segments.join(" · ");
}

export function formatElapsedDuration(elapsedMs: number, t: TranslateFn): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  if (totalSeconds < 60) {
    return t("elapsed.seconds", { seconds: String(totalSeconds) });
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return t("elapsed.minutes", {
      minutes: String(totalMinutes),
      seconds: String(totalSeconds % 60),
    });
  }
  const hours = Math.floor(totalMinutes / 60);
  return t("elapsed.hours", {
    hours: String(hours),
    minutes: String(totalMinutes % 60),
  });
}

function memberElapsedMs(
  watchSet: WatchSetProgress,
  member: WatchSetProgressMember,
  nowMs: number,
): number | null {
  const startMs = member.startedAt;
  if (startMs === undefined) return null;
  if (watchSet.deliveryState === "watching" && isMemberActive(member.state)) {
    return Math.max(0, nowMs - startMs);
  }
  if (!member.lastObservedAt) return null;
  const endMs = Date.parse(member.lastObservedAt);
  if (!Number.isFinite(endMs)) return null;
  return Math.max(0, endMs - startMs);
}

function resolveMemberSessionId(
  member: Pick<WatchSetProgressMember, "threadId" | "hostId">,
): string | undefined {
  const hostId = member.hostId?.trim();
  if (hostId && hostId !== "local") {
    const href = threadReferenceUri({ threadId: member.threadId, hostId, title: "" });
    return localThreadId(href);
  }
  return member.threadId;
}

/** Route click on a watch-set member to remote session, verified aside panel, or related probe. */
export function openWatchSetMember(
  parentSessionId: string,
  member: Pick<WatchSetProgressMember, "threadId" | "hostId" | "label">,
  actions: WatchSetMemberNavigationActions,
): void {
  const hostId = member.hostId?.trim();
  if (hostId && hostId !== "local") {
    const resolved = resolveMemberSessionId(member);
    if (resolved !== undefined) {
      actions.openSession(resolved);
    }
    return;
  }

  const verified =
    actions.relatedStore.findVerifiedChild(parentSessionId, "subagent", member.threadId) ??
    actions.relatedStore.findVerifiedChild(parentSessionId, "sidechat", member.threadId);
  if (verified !== undefined) {
    actions.openRelatedAside({
      hostId: verified.hostId,
      parentId: verified.parentId,
      childId: verified.childId,
      kind: verified.kind,
    });
    return;
  }

  actions.navigateRelated(member.threadId);
}

interface WatchSetWaveRowProps {
  readonly sessionId: string;
  readonly grouped: boolean;
  readonly watchSet: WatchSetProgress;
  readonly sessionsById: Readonly<Record<string, SessionSummary | undefined>>;
  readonly relatedStore: RelatedThreadsStore;
  readonly onDismiss: (watchSetId: string) => void;
  readonly onOpenMember: (member: WatchSetProgressMember) => void;
  readonly t: TranslateFn;
}

function WatchSetWaveRow({
  sessionId,
  watchSet,
  grouped,
  sessionsById,
  relatedStore,
  onDismiss,
  onOpenMember,
  t,
}: WatchSetWaveRowProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const listId = useId();

  const shouldTick =
    expanded &&
    watchSet.deliveryState === "watching" &&
    watchSet.members.some((member) => isMemberActive(member.state));

  // Local 1s elapsed-time ticker runs only while expanded in `watching` state with active members; zero network polling.
  useEffect(() => {
    if (!shouldTick) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, [shouldTick]);

  const total = watchSet.members.length;
  const completed = Math.max(0, Math.min(watchSet.completedCount, total));
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  const summary = formatWatchSetSummary(watchSet, t);
  const summaryText = grouped
    ? summary + " · " + watchSet.members.map((member) => member.label).join(" · ")
    : summary;
  const badge = waveDeliveryBadge(watchSet, t);
  const dotState = waveDotState(watchSet);
  const progressTone =
    watchSet.deliveryState === "revoked"
      ? "neutral"
      : dotState === "done"
        ? "success"
        : dotState === "ongoing"
          ? "active"
          : dotState;

  return (
    <div
      className={css.wave}
      data-watch-set-id={watchSet.watchSetId}
      data-watch-set-delivery={watchSet.deliveryState}
    >
      <div className={css.headerRow}>
        <button
          type="button"
          className={css.headerToggle}
          aria-expanded={expanded}
          aria-controls={listId}
          title={expanded ? t("action.collapse") : t("action.expand")}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className={css.leadDot}>
            <StateDot
              state={dotState}
              appearance={dotState === "done" ? "step" : "dot"}
              size={dotState === "done" ? 14 : undefined}
            />
          </span>
          <span className={css.summary} title={summaryText}>
            {summaryText}
          </span>
          {badge !== null ? (
            <Tag tone={badge.tone} className={css.statusTag}>
              {badge.label}
            </Tag>
          ) : null}
          <span
            className={css.progressTrack}
            role="progressbar"
            aria-valuenow={completed}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-label={t("progress.label", {
              completed: String(completed),
              total: String(total),
            })}
          >
            <span
              className={css.progressFill}
              data-tone={progressTone}
              style={{ width: `${String(percent)}%` }}
            />
          </span>
          <span className={css.chevron} aria-hidden="true">
            {expanded ? (
              <IconChevronDownOutlineRegular size={14} />
            ) : (
              <IconChevronUpOutlineRegular size={14} />
            )}
          </span>
        </button>
        {canDismissWatchSet(watchSet) ? (
          <button
            type="button"
            className={css.dismissButton}
            aria-label={t("action.dismiss")}
            title={t("action.dismiss")}
            data-watch-set-dismiss={watchSet.watchSetId}
            onClick={() => onDismiss(watchSet.watchSetId)}
          >
            <IconCloseOutlineRegular size={12} />
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div className={css.listWrap} id={listId}>
          <ul className={css.list}>
            {watchSet.members.map((member) => {
              const resolvedId = resolveMemberSessionId(member);
              const sessionRow = resolvedId ? sessionsById[resolvedId] : undefined;
              const isLocal = !member.hostId || member.hostId === "local";
              const verifiedRelated = isLocal
                ? (relatedStore.findVerifiedChild(sessionId, "subagent", member.threadId) ??
                  relatedStore.findVerifiedChild(sessionId, "sidechat", member.threadId))
                : undefined;

              const title =
                sessionRow?.displayTitle?.trim() ||
                sessionRow?.title?.trim() ||
                verifiedRelated?.title?.trim() ||
                verifiedRelated?.agentNickname?.trim() ||
                member.label;

              const roleSnapshot = sessionRow?.projectionValues?.roleSnapshot ?? null;
              const draftRoleSlug = sessionRow?.projectionValues?.draftRoleSlug ?? null;
              const activeRole = resolvedId
                ? sessionRoleAvatar(resolvedId, roleSnapshot, draftRoleSlug)
                : undefined;
              const roleLabel =
                activeRole?.name.trim() ||
                roleSnapshot?.name.trim() ||
                verifiedRelated?.agentRole?.trim() ||
                undefined;
              const hostOnline = sessionRow?.projectionValues?.remoteHost?.state !== "disconnected";

              const elapsed = memberElapsedMs(watchSet, member, nowMs);
              const elapsedText = elapsed === null ? "—" : formatElapsedDuration(elapsed, t);
              const stateText = t(memberStateLocaleKey(member.state));
              const memberKey = `${member.hostId ?? "local"}:${member.threadId}`;

              return (
                <li key={memberKey} className={css.listItem}>
                  <button
                    type="button"
                    className={css.memberRow}
                    data-watch-set-member={member.threadId}
                    data-watch-set-member-state={member.state}
                    aria-label={t("action.openMember", { title })}
                    onClick={() => onOpenMember(member)}
                  >
                    <span className={css.memberDot}>
                      <StateDot
                        state={memberDotState(member.state)}
                        size={member.state === "running" ? 13 : 8}
                      />
                    </span>
                    {activeRole !== undefined ? (
                      <RoleAvatar
                        avatar={activeRole.avatar}
                        hostId={member.hostId}
                        hostOnline={hostOnline}
                        accentColor={activeRole.accentColor}
                        size={16}
                        className={css.memberAvatar}
                      />
                    ) : null}
                    <span className={css.memberTitle} title={title}>
                      {title}
                    </span>
                    {roleLabel ? (
                      <Tag tone="neutral" className={css.roleTag}>
                        {roleLabel}
                      </Tag>
                    ) : null}
                    <span className={css.memberState} data-tone={memberStateTone(member.state)}>
                      {stateText}
                    </span>
                    <span className={css.elapsed}>{elapsedText}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

interface WatchSetProgressListProps {
  readonly sessionId: string;
  readonly watchSets: readonly WatchSetProgress[];
  readonly store: WatchSetsStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly relatedStore: RelatedThreadsStore;
  readonly openRelatedAside: (target: RelatedThreadTarget) => void;
  readonly navigateRelated: (threadId: string) => void;
  readonly openSession: (sessionId: string) => void;
  readonly t: TranslateFn;
}

function WatchSetProgressList({
  sessionId,
  watchSets,
  store,
  sessionsList,
  relatedStore,
  openRelatedAside,
  navigateRelated,
  openSession,
  t,
}: WatchSetProgressListProps): ReactNode {
  const sessionsState = useSyncExternalStore(
    useCallback((listener) => sessionsList.subscribe(listener), [sessionsList]),
    useCallback(() => sessionsList.getSnapshot(), [sessionsList]),
    useCallback(() => sessionsList.getSnapshot(), [sessionsList]),
  );

  // Re-render when cached related-thread titles/roles update (read-only; triggers no RPC).
  useSyncExternalStore(
    useCallback(
      (listener) => {
        const offSubagent = relatedStore.subscribeCatalog(sessionId, "subagent", listener);
        const offSidechat = relatedStore.subscribeCatalog(sessionId, "sidechat", listener);
        const offSummaries = relatedStore.subscribeKnownSummaries(listener);
        return () => {
          offSubagent();
          offSidechat();
          offSummaries();
        };
      },
      [relatedStore, sessionId],
    ),
    useCallback(
      () =>
        watchSets
          .flatMap((ws) => ws.members)
          .filter((member) => !member.hostId || member.hostId === "local")
          .map((member) => {
            const verified =
              relatedStore.findVerifiedChild(sessionId, "subagent", member.threadId) ??
              relatedStore.findVerifiedChild(sessionId, "sidechat", member.threadId);
            return verified
              ? `${verified.childId}:${verified.title}:${verified.agentNickname ?? ""}:${verified.agentRole ?? ""}`
              : "";
          })
          .join("|"),
      [relatedStore, sessionId, watchSets],
    ),
    useCallback(() => "", []),
  );

  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion, roleAvatarsVersion);

  const handleDismiss = useCallback(
    (watchSetId: string) => {
      store.dismiss(sessionId, watchSetId);
    },
    [sessionId, store],
  );

  const handleOpenMember = useCallback(
    (member: WatchSetProgressMember) => {
      openWatchSetMember(sessionId, member, {
        relatedStore,
        openRelatedAside,
        navigateRelated,
        openSession,
      });
    },
    [navigateRelated, openRelatedAside, openSession, relatedStore, sessionId],
  );

  const [expanded, setExpanded] = useState(false);
  const grouped = watchSets.length > 1;
  const states = watchSets.map(waveDotState);
  const done = states.filter((state) => state === "done").length;
  const attention = states.includes("error") || states.includes("warning");
  const allDone = done === watchSets.length;
  const groupState = states.includes("error")
    ? "error"
    : attention
      ? "warning"
      : allDone
        ? "done"
        : "ongoing";
  const deliveryIssue =
    watchSets.find((ws) => ws.deliveryState === "undeliverable") ??
    watchSets.find((ws) => ws.deliveryState === "deliveryUnknown");
  const deliveryBadge = deliveryIssue ? waveDeliveryBadge(deliveryIssue, t) : null;
  const delivering = watchSets.some((ws) => ws.deliveryState === "inFlight");
  const queued = watchSets.some((ws) => ws.deliveryState === "pendingDelivery");

  return (
    <section
      className={css.root}
      data-testid="watch-set-progress-dock"
      aria-label={t("region.label")}
    >
      {grouped && (
        <div className={css.headerRow}>
          <button
            type="button"
            className={css.headerToggle}
            aria-expanded={expanded}
            title={expanded ? t("action.collapseGroups") : t("action.expandGroups")}
            onClick={() => setExpanded((value) => !value)}
          >
            <span className={css.leadDot}>
              <StateDot
                state={groupState}
                appearance={allDone ? "step" : "dot"}
                size={allDone ? 14 : undefined}
              />
            </span>
            <span className={css.groupSummary}>
              <span className={css.summary}>
                {t("summary.groups", { done: String(done), total: String(watchSets.length) })}
              </span>
              {attention && (
                <Tag tone={groupState === "error" ? "danger" : "warning"}>
                  {t("summary.attention")}
                </Tag>
              )}
              {deliveryBadge ? (
                <Tag tone={deliveryBadge.tone}>{deliveryBadge.label}</Tag>
              ) : !attention && allDone && (delivering || queued) ? (
                <Tag tone="info">
                  {t(delivering ? "delivery.inFlight" : "delivery.pendingDelivery")}
                </Tag>
              ) : null}
            </span>
            <span className={css.chevron} aria-hidden="true">
              {expanded ? (
                <IconChevronDownOutlineRegular size={14} />
              ) : (
                <IconChevronUpOutlineRegular size={14} />
              )}
            </span>
          </button>
          {allDone && (
            <button
              type="button"
              className={css.dismissButton}
              aria-label={t("action.dismissAll")}
              title={t("action.dismissAll")}
              onClick={() =>
                store.dismiss(
                  sessionId,
                  watchSets.map((ws) => ws.watchSetId),
                )
              }
            >
              <IconCloseOutlineRegular size={12} />
            </button>
          )}
        </div>
      )}
      {(!grouped || expanded) && (
        <div className={css.waves}>
          {watchSets.map((watchSet) => (
            <WatchSetWaveRow
              key={watchSet.watchSetId}
              grouped={grouped}
              sessionId={sessionId}
              watchSet={watchSet}
              sessionsById={
                sessionsState.byId as Readonly<Record<string, SessionSummary | undefined>>
              }
              relatedStore={relatedStore}
              onDismiss={handleDismiss}
              onOpenMember={handleOpenMember}
              t={t}
            />
          ))}
        </div>
      )}
    </section>
  );
}

interface WatchSetProgressSessionProps {
  readonly sessionId: string;
  readonly store: WatchSetsStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly relatedStore: RelatedThreadsStore;
  readonly openRelatedAside: (target: RelatedThreadTarget) => void;
  readonly navigateRelated: (threadId: string) => void;
  readonly openSession: (sessionId: string) => void;
  readonly t: TranslateFn;
}

function WatchSetProgressSession({
  sessionId,
  store,
  sessionsList,
  relatedStore,
  openRelatedAside,
  navigateRelated,
  openSession,
  t,
}: WatchSetProgressSessionProps): ReactNode {
  const snapshot = useSyncExternalStore(
    useCallback((listener) => store.subscribe(sessionId, listener), [sessionId, store]),
    useCallback(() => store.getSnapshot(sessionId), [sessionId, store]),
    useCallback(() => store.getSnapshot(sessionId), [sessionId, store]),
  );

  useEffect(() => {
    store.ensureLoaded(sessionId);
  }, [sessionId, store]);

  if (snapshot.visibleWatchSets.length === 0) return null;

  return (
    <WatchSetProgressList
      sessionId={sessionId}
      watchSets={snapshot.visibleWatchSets}
      store={store}
      sessionsList={sessionsList}
      relatedStore={relatedStore}
      openRelatedAside={openRelatedAside}
      navigateRelated={navigateRelated}
      openSession={openSession}
      t={t}
    />
  );
}

export function WatchSetProgressDock({
  sessionId,
  store,
  sessionsList,
  relatedStore,
  openRelatedAside,
  navigateRelated,
  openSession,
  t,
}: WatchSetProgressDockProps): ReactNode {
  if (!sessionId || !isEligibleWatchSetThread(sessionId)) return null;
  return (
    <WatchSetProgressSession
      key={sessionId}
      sessionId={sessionId as SessionId}
      store={store}
      sessionsList={sessionsList}
      relatedStore={relatedStore}
      openRelatedAside={openRelatedAside}
      navigateRelated={navigateRelated}
      openSession={openSession}
      t={t}
    />
  );
}
