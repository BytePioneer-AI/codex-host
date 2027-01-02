/**
 * Main-column Scheduled Tasks management page.
 * Visual & interaction references:
 * - AffectUI Agent Schedules (reference-only): scannable task rows with rhythm summary,
 *   next-run timestamp, status tag, and pause/resume switch.
 * - AffectUI Empty Calendar (MIT, visual reference): calm layered empty state card.
 * Styled exclusively with CSS Modules, --dsw-* tokens, and ui-primitives.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  AddIcon,
  ArrowRightUpIcon,
  ClockCircleIcon,
  CloseIcon,
  DangerTriangleIcon,
  FileIcon,
  GitPullRequestIcon,
  MagnifierIcon,
  MenuDotsIcon,
  Pen2Icon,
  PlayIcon,
  PulseIcon,
  RotateAnticlockwiseIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TrashBinTrashIcon,
  UsersGroupRoundedIcon,
} from "@solar-icons/react/linear";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  EmptyCalendarIllustration,
  knownRoleAvatar,
  Menu,
  Modal,
  RoleAvatar,
  roleAvatarsVersion,
  SegmentedControl,
  sessionRoleAvatar,
  Skeleton,
  subscribeRoleAvatars,
  Switch,
  Tag,
  Toast,
  Tooltip,
  type MenuEntry,
  type TagTone,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import type { ScheduleRecord, ScheduleStatus } from "@codexhost/shared-contracts/schedules";
import type { GroupRoom } from "@codexhost/shared-contracts";
import { PanelCloseButton } from "../PanelCloseButton.tsx";
import { SelectField, type SelectFieldOption } from "../SelectField.tsx";
import { GroupAvatarStack } from "../groups/GroupAvatarStack.tsx";
import type { GroupStore } from "../groups/store.ts";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import {
  canResetScheduleBinding,
  detectLocalTimezone,
  formatNextRunTime,
  formatScheduleTimestamp,
  formatTriggerSummary,
} from "./format.ts";
import { runStatusLocaleKey } from "./ScheduleRunsDrawer.tsx";
import type { SchedulesStore } from "./store.ts";
import {
  buildScheduleStarterTemplates,
  type ScheduleStarterTemplate,
  type ScheduleTemplateIconId,
} from "./templates.ts";
import css from "./SchedulesPage.module.css";

export interface SchedulesLocaleSource {
  readonly get: () => string;
  readonly subscribe: (listener: () => void) => () => void;
}

export interface SchedulesPageFace {
  readonly schedulesStore: SchedulesStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly groupStore?: GroupStore | undefined;
  readonly locale: SchedulesLocaleSource;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenGroup: (roomId: string) => void;
  readonly onClose?: (() => void) | undefined;
}

export type SchedulesPageProps = SchedulesPageFace & PropsLocale<"codexhostSchedules">;

type TargetFilter = "all" | "direct" | "group";
type StatusFilter = "all" | ScheduleStatus;

function statusTagTone(status: ScheduleStatus): TagTone {
  switch (status) {
    case "active":
      return "success";
    case "paused":
      return "neutral";
    case "auto_paused":
      return "warning";
    case "completed":
      return "info";
  }
}

interface ResolvedTargetInfo {
  readonly badgeLabel: string;
  readonly displayTitle: string;
  readonly subtitle?: string | undefined;
  readonly hostId: string;
  readonly hostName?: string | undefined;
  readonly jumpable: boolean;
  readonly onJump?: (() => void) | undefined;
}

export function SchedulesPage({
  schedulesStore,
  sessionsList,
  groupStore,
  locale,
  onOpenThread,
  onOpenGroup,
  onClose,
  t,
}: SchedulesPageProps): ReactNode {
  const state = useSyncExternalStore(
    (listener) => schedulesStore.store.subscribe(listener),
    () => schedulesStore.store.getSnapshot(),
  );
  const sessions = useSyncExternalStore(
    (listener) => sessionsList.subscribe(listener),
    () => sessionsList.getSnapshot(),
  );
  const groupState = useSyncExternalStore(
    (listener) => (groupStore ? groupStore.store.subscribe(listener) : () => {}),
    () => (groupStore ? groupStore.store.getSnapshot() : null),
  );
  const activeLocale = useSyncExternalStore(
    (listener) => locale.subscribe(listener),
    () => locale.get(),
  );
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion, roleAvatarsVersion);

  const [targetFilter, setTargetFilter] = useState<TargetFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScheduleRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [toast, setToast] = useState<{
    readonly id: number;
    readonly message: string;
    readonly tone: "default" | "error";
  } | null>(null);

  // Preserve visual row order during the current page visit so toggling pause/resume
  // never makes a row jump out from under the cursor; next mount or explicit Refresh re-sorts.
  const stableOrderRef = useRef<readonly string[] | null>(null);

  const orderedSchedules = useMemo(() => {
    const incoming = state.schedules;
    if (incoming.length === 0) {
      stableOrderRef.current = null;
      return incoming;
    }
    const prevOrder = stableOrderRef.current;
    if (prevOrder === null) {
      stableOrderRef.current = incoming.map((item) => item.id);
      return incoming;
    }
    const byId = new Map<string, ScheduleRecord>();
    for (const item of incoming) byId.set(item.id, item);
    const prevSet = new Set(prevOrder);
    const added = incoming.filter((item) => !prevSet.has(item.id));
    const kept: ScheduleRecord[] = [];
    for (const id of prevOrder) {
      const item = byId.get(id);
      if (item !== undefined) kept.push(item);
    }
    const nextList = [...added, ...kept];
    stableOrderRef.current = nextList.map((item) => item.id);
    return nextList;
  }, [state.schedules]);

  const showToast = useCallback((message: string, tone: "default" | "error") => {
    setToast({ id: Date.now(), message, tone });
  }, []);

  useEffect(() => {
    void schedulesStore.ensureLoaded().catch(() => undefined);
  }, [schedulesStore]);

  const roomsById = useMemo(() => {
    const map = new Map<string, GroupRoom>();
    for (const room of groupState?.rooms ?? []) map.set(room.roomId, room);
    return map;
  }, [groupState?.rooms]);

  const resolveTargetInfo = useCallback(
    (schedule: ScheduleRecord): ResolvedTargetInfo => {
      const target = schedule.target;
      if (target.kind === "thread") {
        const session = sessions.byId[target.threadId as keyof typeof sessions.byId];
        const title =
          session?.displayTitle?.trim() ||
          session?.title?.trim() ||
          target.threadTitleSnapshot ||
          t("target.untitledThread");
        const remote = session?.projectionValues?.remoteHost;
        return {
          badgeLabel: t("target.thread"),
          displayTitle: title,
          subtitle: session?.cwd ? workspaceTitleOf(session.cwd) || session.cwd : undefined,
          hostId: schedule.hostId ?? remote?.hostId ?? "local",
          hostName: remote?.displayName,
          jumpable: true,
          onJump: () => onOpenThread(target.threadId),
        };
      }
      if (target.kind === "new_thread") {
        const bound = target.boundThreadId
          ? sessions.byId[target.boundThreadId as keyof typeof sessions.byId]
          : undefined;
        const folder = workspaceTitleOf(target.cwd) || target.cwd;
        const boundTitle = bound?.displayTitle?.trim() || bound?.title?.trim();
        const remote = bound?.projectionValues?.remoteHost;
        return {
          badgeLabel:
            target.sessionMode === "reuse"
              ? t("target.new_thread.reuse")
              : t("target.new_thread.per_run"),
          displayTitle: boundTitle || folder,
          subtitle: boundTitle
            ? folder
            : target.sessionMode === "reuse"
              ? t("target.unbound")
              : undefined,
          hostId: schedule.hostId ?? remote?.hostId ?? "local",
          hostName: remote?.displayName,
          jumpable: Boolean(target.boundThreadId),
          onJump: target.boundThreadId ? () => onOpenThread(target.boundThreadId!) : undefined,
        };
      }
      const room = roomsById.get(target.roomId);
      const roomTitle = room?.title || target.roomNameSnapshot || t("target.untitledGroup");
      return {
        badgeLabel: t("target.group"),
        displayTitle: roomTitle,
        subtitle: room?.defaultCwd
          ? workspaceTitleOf(room.defaultCwd) || room.defaultCwd
          : undefined,
        hostId: schedule.hostId ?? room?.remote?.hostId ?? "local",
        hostName: room?.remote?.displayName,
        jumpable: true,
        onJump: () => onOpenGroup(target.roomId),
      };
    },
    [sessions.byId, roomsById, onOpenThread, onOpenGroup, t],
  );

  const enriched = useMemo(
    () =>
      orderedSchedules.map((schedule) => ({
        schedule,
        targetInfo: resolveTargetInfo(schedule),
      })),
    [orderedSchedules, resolveTargetInfo],
  );

  const hostOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const hosts = new Map<string, string>();
    for (const entry of enriched) {
      if (entry.targetInfo.hostId !== "local") {
        hosts.set(entry.targetInfo.hostId, entry.targetInfo.hostName || entry.targetInfo.hostId);
      }
    }
    if (hosts.size === 0) return [];
    const options: SelectFieldOption<string>[] = [
      { value: "all", label: t("page.filter.host.all") },
      { value: "local", label: t("page.filter.host.local") },
    ];
    for (const [hostId, label] of hosts) {
      options.push({ value: hostId, label });
    }
    return options;
  }, [enriched, t]);

  const statusOptions = useMemo<readonly SelectFieldOption<StatusFilter>[]>(
    () => [
      { value: "all", label: t("page.filter.status.all") },
      { value: "active", label: t("page.filter.status.active") },
      { value: "paused", label: t("page.filter.status.paused") },
      { value: "auto_paused", label: t("page.filter.status.auto_paused") },
      { value: "completed", label: t("page.filter.status.completed") },
    ],
    [t],
  );

  const filtered = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return enriched.filter(({ schedule, targetInfo }) => {
      if (targetFilter === "direct" && schedule.target.kind === "group") return false;
      if (targetFilter === "group" && schedule.target.kind !== "group") return false;
      if (statusFilter !== "all" && schedule.status !== statusFilter) return false;
      if (hostFilter !== "all" && targetInfo.hostId !== hostFilter) return false;
      if (query) {
        const matchesName = schedule.name.toLowerCase().includes(query);
        const matchesPrompt = schedule.prompt.toLowerCase().includes(query);
        const matchesTarget = targetInfo.displayTitle.toLowerCase().includes(query);
        if (!matchesName && !matchesPrompt && !matchesTarget) return false;
      }
      return true;
    });
  }, [enriched, targetFilter, statusFilter, hostFilter, searchQuery]);

  const hasActiveFilters =
    targetFilter !== "all" ||
    statusFilter !== "all" ||
    hostFilter !== "all" ||
    searchQuery.trim() !== "";

  const handleRetry = async (): Promise<void> => {
    stableOrderRef.current = null;
    try {
      await schedulesStore.refresh();
    } catch (error: unknown) {
      showToast(
        t("card.actionFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    }
  };

  const handleToggleEnabled = async (
    schedule: ScheduleRecord,
    nextEnabled: boolean,
  ): Promise<void> => {
    try {
      if (nextEnabled) await schedulesStore.resume(schedule.id);
      else await schedulesStore.pause(schedule.id);
    } catch (error: unknown) {
      showToast(
        t("card.actionFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    }
  };

  const handleRunNow = async (schedule: ScheduleRecord): Promise<void> => {
    try {
      await schedulesStore.runNow(schedule.id);
      showToast(t("card.runNowQueued"), "default");
    } catch (error: unknown) {
      showToast(
        t("card.actionFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    }
  };

  const handleResetBinding = async (schedule: ScheduleRecord): Promise<void> => {
    try {
      await schedulesStore.resetBinding(schedule.id);
      showToast(t("card.resetBindingDone"), "default");
    } catch (error: unknown) {
      showToast(
        t("card.actionFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    }
  };

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await schedulesStore.remove(deleteTarget.id);
      setDeleteTarget(null);
    } catch (error: unknown) {
      showToast(
        t("card.actionFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    } finally {
      setDeleting(false);
    }
  };

  const starterTemplates = useMemo(() => buildScheduleStarterTemplates(detectLocalTimezone()), []);

  const renderTemplateIcon = (icon: ScheduleTemplateIconId): ReactNode => {
    switch (icon) {
      case "changes":
        return <UiIcon icon={GitPullRequestIcon} size={18} />;
      case "health":
        return <UiIcon icon={ShieldCheckIcon} size={18} />;
      case "standup":
        return <UiIcon icon={UsersGroupRoundedIcon} size={18} />;
      case "dailyReport":
        return <UiIcon icon={FileIcon} size={18} />;
      case "weeklyReview":
        return <UiIcon icon={SparklesIcon} size={18} />;
      case "watch":
        return <UiIcon icon={PulseIcon} size={18} />;
    }
  };

  const handleSelectTemplate = (template: ScheduleStarterTemplate): void => {
    schedulesStore.openCreateEditor({
      presetName: t(template.titleKey),
      presetPrompt: t(template.promptKey),
      presetTarget: template.target,
      presetTrigger: template.trigger,
      presetSilentNoReply: template.silentNoReply,
    });
  };

  const renderRowAvatar = (schedule: ScheduleRecord): ReactNode => {
    const target = schedule.target;
    if (target.kind === "group") {
      const room = roomsById.get(target.roomId);
      if (room) {
        return <GroupAvatarStack members={room.members} avatar={room.avatar} size="xs" />;
      }
      return <UiIcon icon={UsersGroupRoundedIcon} size={16} />;
    }

    const sessionId = target.kind === "thread" ? target.threadId : target.boundThreadId;
    const session = sessionId ? sessions.byId[sessionId as keyof typeof sessions.byId] : undefined;
    const remote = session?.projectionValues?.remoteHost;
    const hostId = remote?.hostId;
    const hostOnline = remote ? remote.state !== "disconnected" : undefined;

    if (sessionId && session) {
      const activeRole = sessionRoleAvatar(
        sessionId,
        session.projectionValues?.roleSnapshot ?? null,
        session.projectionValues?.draftRoleSlug ?? null,
      );
      const harnessId =
        session.projectionValues?.harnessIdentity?.id ??
        (target.kind === "new_thread" ? target.harnessId : undefined) ??
        "codex";
      if (activeRole) {
        return (
          <RoleAvatar
            avatar={activeRole.avatar}
            hostId={hostId}
            hostOnline={hostOnline}
            accentColor={activeRole.accentColor}
            size={22}
            fallback={<RoleHarnessIcon harnessId={harnessId} hostId={hostId} size={16} />}
          />
        );
      }
      return <RoleHarnessIcon harnessId={harnessId} hostId={hostId} size={18} />;
    }

    if (target.kind === "new_thread") {
      const role = target.roleSlug ? knownRoleAvatar(target.roleSlug) : undefined;
      const harnessId = target.harnessId ?? "codex";
      if (role) {
        return (
          <RoleAvatar
            avatar={role.avatar}
            accentColor={role.accentColor}
            size={22}
            fallback={<RoleHarnessIcon harnessId={harnessId} size={16} />}
          />
        );
      }
      return <RoleHarnessIcon harnessId={harnessId} size={18} />;
    }

    return <RoleHarnessIcon harnessId="codex" size={18} />;
  };

  return (
    <div className={css.page} data-schedules-page="">
      <div className={css.inner}>
        <header className={css.header} data-window-drag>
          <div className={css.titleGroup}>
            <div className={css.titleRow}>
              <h1 className={css.title}>{t("page.title")}</h1>
              <span className={css.countBadge}>{String(state.schedules.length)}</span>
            </div>
            <p className={css.subtitle}>{t("page.subtitle")}</p>
          </div>
          <div className={css.headerActions}>
            <Button
              variant="tinted"
              size="sm"
              className={css.newButton}
              disabled={state.status === "unsupported"}
              onClick={() => schedulesStore.openCreateEditor()}
            >
              <UiIcon icon={AddIcon} size={14} />
              <span>{t("page.new")}</span>
            </Button>
            {onClose && (
              <div className={css.closeSlot}>
                <PanelCloseButton label={t("panel.close")} onClose={onClose} />
              </div>
            )}
          </div>
        </header>

        {state.status !== "unsupported" && state.schedules.length > 0 && (
          <div className={css.toolbar}>
            <div className={css.filterGroup}>
              <SegmentedControl<TargetFilter>
                id="schedules-target-filter"
                label={t("page.filter.targetAria")}
                value={targetFilter}
                options={[
                  { value: "all", label: t("page.filter.target.all") },
                  { value: "direct", label: t("page.filter.target.direct") },
                  { value: "group", label: t("page.filter.target.group") },
                ]}
                onChange={setTargetFilter}
              />
              <SelectField<StatusFilter>
                size="sm"
                value={statusFilter}
                options={statusOptions}
                ariaLabel={t("page.filter.statusAria")}
                onChange={setStatusFilter}
                className={css.filterSelect}
              />
              {hostOptions.length > 0 && (
                <SelectField<string>
                  size="sm"
                  value={hostFilter}
                  options={hostOptions}
                  ariaLabel={t("page.filter.hostAria")}
                  onChange={setHostFilter}
                  className={css.filterSelect}
                />
              )}
            </div>
            <label className={css.searchBox}>
              <UiIcon icon={MagnifierIcon} size={14} className={css.searchIcon} />
              <input
                type="text"
                value={searchQuery}
                placeholder={t("page.searchPlaceholder")}
                aria-label={t("page.searchAria")}
                className={css.searchInput}
                onChange={(event) => setSearchQuery(event.target.value)}
              />
              {searchQuery !== "" && (
                <button
                  type="button"
                  className={css.searchClear}
                  aria-label={t("editor.close")}
                  onClick={() => setSearchQuery("")}
                >
                  <UiIcon icon={CloseIcon} size={13} />
                </button>
              )}
            </label>
          </div>
        )}

        {/* Loading */}
        {(state.status === "idle" || state.status === "loading") &&
          state.schedules.length === 0 && (
            <div className={css.skeletonList}>
              <Skeleton height={116} />
              <Skeleton height={116} />
              <Skeleton height={116} />
            </div>
          )}

        {/* Unsupported Host */}
        {state.status === "unsupported" && (
          <section className={css.emptyCard} data-schedules-unsupported="">
            <div className={css.emptyGlyph}>
              <UiIcon icon={ClockCircleIcon} size={26} />
            </div>
            <h2 className={css.emptyTitle}>{t("page.unsupported.title")}</h2>
            <p className={css.emptyBody}>{t("page.unsupported.body")}</p>
          </section>
        )}

        {/* Error */}
        {state.status === "error" && state.schedules.length === 0 && (
          <section className={css.emptyCard} role="alert">
            <div className={clsx(css.emptyGlyph, css.emptyGlyphWarn)}>
              <UiIcon icon={DangerTriangleIcon} size={24} />
            </div>
            <h2 className={css.emptyTitle}>{t("page.error.title")}</h2>
            {state.error && <p className={css.emptyBody}>{state.error}</p>}
            <Button
              variant="outline"
              onClick={() => {
                void handleRetry();
              }}
            >
              {t("page.error.retry")}
            </Button>
          </section>
        )}

        {/* Empty (no schedules at all): affectUI Empty Calendar hero + starter template cards */}
        {state.status === "ready" && state.schedules.length === 0 && (
          <section className={css.onboarding} data-schedules-empty="">
            <div className={css.onboardingHero}>
              <EmptyCalendarIllustration
                title={t("page.title")}
                badge="EMPTY"
                actionLabel={t("page.empty.pill")}
                label={t("page.empty.title")}
                className={css.emptyIllustration}
              />
              <h2 className={css.onboardingTitle}>{t("page.empty.title")}</h2>
              <p className={css.onboardingSubtitle}>{t("page.empty.body")}</p>
            </div>

            <div className={css.templateGrid} data-schedules-templates="">
              {starterTemplates.map((template) => (
                <button
                  key={template.id}
                  type="button"
                  className={css.templateCard}
                  data-schedule-template={template.id}
                  onClick={() => handleSelectTemplate(template)}
                >
                  <span className={css.templateIcon}>{renderTemplateIcon(template.icon)}</span>
                  <span className={css.templateCopy}>
                    <span className={css.templateTopRow}>
                      <span className={css.templateTitle}>{t(template.titleKey)}</span>
                      <span className={css.templateCadence}>{t(template.cadenceKey)}</span>
                    </span>
                    <span className={css.templateDesc}>{t(template.descKey)}</span>
                  </span>
                </button>
              ))}
            </div>

            <Button variant="ghost" onClick={() => schedulesStore.openCreateEditor()}>
              <UiIcon icon={AddIcon} size={14} />
              <span>{t("page.empty.cta")}</span>
            </Button>
          </section>
        )}

        {/* Filtered empty */}
        {state.status === "ready" &&
          state.schedules.length > 0 &&
          filtered.length === 0 &&
          hasActiveFilters && (
            <section className={css.emptyCard}>
              <h2 className={css.emptyTitle}>{t("page.empty.filteredTitle")}</h2>
              <p className={css.emptyBody}>{t("page.empty.filteredBody")}</p>
              <Button
                variant="outline"
                onClick={() => {
                  setTargetFilter("all");
                  setStatusFilter("all");
                  setHostFilter("all");
                  setSearchQuery("");
                }}
              >
                {t("page.empty.clearFilters")}
              </Button>
            </section>
          )}

        {/* Schedule Rows: single-line hairline layout */}
        {filtered.length > 0 && (
          <div className={css.listSurface} data-schedules-list="">
            {filtered.map(({ schedule, targetInfo }) => {
              const busy = state.busyIds.has(schedule.id);
              const resettable = canResetScheduleBinding(schedule);
              const switchChecked = schedule.enabled && schedule.status === "active";
              const triggerText = formatTriggerSummary(schedule.trigger, t, activeLocale);
              const nextRunTooltipLabel =
                schedule.nextRunAt !== null
                  ? t("card.nextRun", {
                      time: formatScheduleTimestamp(schedule.nextRunAt, {
                        timezone: schedule.trigger.timezone,
                        locale: activeLocale,
                      }),
                    })
                  : null;
              const rowScheduleLabel =
                schedule.nextRunAt !== null
                  ? t("card.nextRun", {
                      time: formatNextRunTime(schedule.nextRunAt, t, {
                        timezone: schedule.trigger.timezone,
                        locale: activeLocale,
                      }),
                    })
                  : schedule.status === "paused"
                    ? t("status.paused")
                    : schedule.status === "auto_paused" || schedule.status === "completed"
                      ? null
                      : t("card.nextRunNone");
              const lastRunFailed =
                schedule.lastRunStatus === "failed" || schedule.lastRunStatus === "interrupted";
              const scheduleTooltipParts = [
                `${triggerText} (${schedule.trigger.timezone})`,
                nextRunTooltipLabel ?? t("card.nextRunNone"),
                ...(schedule.lastRunAt !== undefined
                  ? [
                      `${t("card.lastRun", {
                        time: formatScheduleTimestamp(schedule.lastRunAt, {
                          timezone: schedule.trigger.timezone,
                          locale: activeLocale,
                        }),
                      })}${schedule.lastRunStatus ? ` · ${t(runStatusLocaleKey(schedule.lastRunStatus))}` : ""}`,
                    ]
                  : []),
                schedule.maxRuns !== undefined
                  ? t("card.runsLimit", {
                      count: String(schedule.completedRuns),
                      max: String(schedule.maxRuns),
                    })
                  : t("card.runsCount", { count: String(schedule.completedRuns) }),
              ];
              const sameTargetTitle = targetInfo.displayTitle.trim() === schedule.name.trim();
              const menuEntries: MenuEntry[] = [
                ...(resettable
                  ? [
                      {
                        id: "reset",
                        label: t("card.resetBinding"),
                        icon: <UiIcon icon={RotateAnticlockwiseIcon} size={14} />,
                      },
                    ]
                  : []),
                {
                  id: "delete",
                  label: t("card.delete"),
                  icon: <UiIcon icon={TrashBinTrashIcon} size={14} />,
                  danger: true,
                },
              ];

              return (
                <article
                  key={schedule.id}
                  className={clsx(
                    css.row,
                    schedule.status === "auto_paused" && css.rowWarn,
                    schedule.status === "paused" && css.rowPaused,
                  )}
                  data-schedule-card={schedule.id}
                  data-schedule-status={schedule.status}
                >
                  <div className={css.rowTop}>
                    <div
                      className={css.rowPrimary}
                      role="button"
                      tabIndex={0}
                      title={schedule.prompt.trim() || schedule.name}
                      onClick={() => schedulesStore.openRunsDrawer(schedule.id)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          schedulesStore.openRunsDrawer(schedule.id);
                        }
                      }}
                    >
                      <span className={css.rowAvatar} aria-hidden="true">
                        {renderRowAvatar(schedule)}
                      </span>

                      <h2 className={css.rowTitle} title={schedule.name}>
                        {schedule.name}
                      </h2>

                      {targetInfo.jumpable && targetInfo.onJump ? (
                        <button
                          type="button"
                          className={clsx(
                            css.targetLink,
                            sameTargetTitle && css.targetLinkIconOnly,
                          )}
                          title={
                            targetInfo.subtitle
                              ? `${targetInfo.displayTitle} · ${targetInfo.subtitle}`
                              : t("target.jump")
                          }
                          aria-label={`${t("target.jump")}: ${targetInfo.displayTitle}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            targetInfo.onJump?.();
                          }}
                        >
                          {!sameTargetTitle && (
                            <span className={css.targetLinkText}>{targetInfo.displayTitle}</span>
                          )}
                          <UiIcon icon={ArrowRightUpIcon} size={12} />
                        </button>
                      ) : !sameTargetTitle ? (
                        <span
                          className={css.targetStatic}
                          title={
                            targetInfo.subtitle
                              ? `${targetInfo.displayTitle} · ${targetInfo.subtitle}`
                              : targetInfo.displayTitle
                          }
                        >
                          <span className={css.targetLinkText}>{targetInfo.displayTitle}</span>
                        </span>
                      ) : null}

                      {schedule.status === "auto_paused" || schedule.status === "completed" ? (
                        <Tag tone={statusTagTone(schedule.status)}>
                          {t(`status.${schedule.status}` as const)}
                        </Tag>
                      ) : null}

                      {lastRunFailed && schedule.status !== "auto_paused" && (
                        <Tag tone="danger">{t(runStatusLocaleKey(schedule.lastRunStatus!))}</Tag>
                      )}

                      {targetInfo.hostName && <Tag tone="outline">{targetInfo.hostName}</Tag>}
                    </div>

                    <div className={css.rowRight}>
                      {rowScheduleLabel !== null && (
                        <span className={css.rowSchedule} title={scheduleTooltipParts.join(" · ")}>
                          {rowScheduleLabel}
                        </span>
                      )}

                      <div className={css.rowControls}>
                        <div className={css.rowQuickActions}>
                          <Tooltip label={t("card.runNow")} side="top" portal>
                            <button
                              type="button"
                              className={css.iconBtn}
                              aria-label={t("card.runNow")}
                              disabled={busy}
                              onClick={() => {
                                void handleRunNow(schedule);
                              }}
                            >
                              <UiIcon icon={PlayIcon} size={14} />
                            </button>
                          </Tooltip>

                          <Tooltip label={t("card.runs")} side="top" portal>
                            <button
                              type="button"
                              className={css.iconBtn}
                              aria-label={t("card.runs")}
                              onClick={() => schedulesStore.openRunsDrawer(schedule.id)}
                            >
                              <UiIcon icon={ClockCircleIcon} size={14} />
                            </button>
                          </Tooltip>

                          <Tooltip label={t("card.edit")} side="top" portal>
                            <button
                              type="button"
                              className={css.iconBtn}
                              aria-label={t("card.edit")}
                              disabled={busy}
                              onClick={() => schedulesStore.openEditEditor(schedule)}
                            >
                              <UiIcon icon={Pen2Icon} size={14} />
                            </button>
                          </Tooltip>
                        </div>

                        <Menu
                          open={openMenuId === schedule.id}
                          onClose={() => setOpenMenuId(null)}
                          items={menuEntries}
                          align="end"
                          side="bottom"
                          portal
                          dense
                          onSelect={(actionId) => {
                            setOpenMenuId(null);
                            if (actionId === "reset") {
                              void handleResetBinding(schedule);
                            } else if (actionId === "delete") {
                              setDeleteTarget(schedule);
                            }
                          }}
                          anchor={
                            <Tooltip label={t("card.moreActions")} side="top" portal>
                              <button
                                type="button"
                                className={css.iconBtn}
                                aria-label={t("card.moreActions")}
                                aria-haspopup="menu"
                                aria-expanded={openMenuId === schedule.id}
                                disabled={busy}
                                onClick={() =>
                                  setOpenMenuId((prev) =>
                                    prev === schedule.id ? null : schedule.id,
                                  )
                                }
                              >
                                <UiIcon icon={MenuDotsIcon} size={15} />
                              </button>
                            </Tooltip>
                          }
                        />

                        <span className={css.controlDivider} aria-hidden="true" />

                        <Switch
                          checked={switchChecked}
                          disabled={busy || schedule.status === "completed"}
                          label={switchChecked ? t("card.togglePause") : t("card.toggleEnable")}
                          onChange={(next) => {
                            void handleToggleEnabled(schedule, next);
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {schedule.status === "auto_paused" && (
                    <div className={css.autoPauseBanner} role="alert">
                      <div className={css.autoPauseInfo}>
                        <UiIcon icon={DangerTriangleIcon} size={14} />
                        <span>
                          {schedule.autoPauseReason
                            ? t("card.autoPauseBanner", { reason: schedule.autoPauseReason })
                            : t("card.autoPauseGeneric")}
                        </span>
                      </div>
                      <div className={css.autoPauseActions}>
                        <Button
                          variant="tinted"
                          size="sm"
                          disabled={busy}
                          onClick={() => {
                            void handleToggleEnabled(schedule, true);
                          }}
                        >
                          {t("card.resume")}
                        </Button>
                        {resettable && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              void handleResetBinding(schedule);
                            }}
                          >
                            <UiIcon icon={RotateAnticlockwiseIcon} size={12} />
                            <span>{t("card.resetBinding")}</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        open={deleteTarget !== null}
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        title={t("delete.title")}
        description={deleteTarget ? t("delete.description", { name: deleteTarget.name }) : ""}
        closeLabel={t("delete.close")}
        footer={
          <>
            <Button
              variant="outline"
              disabled={deleting}
              onClick={() => {
                setDeleteTarget(null);
              }}
            >
              {t("delete.cancel")}
            </Button>
            <Button
              variant="primary"
              className={css.deleteConfirmButton}
              disabled={deleting}
              onClick={() => {
                void handleConfirmDelete();
              }}
            >
              {t("delete.confirm")}
            </Button>
          </>
        }
      />

      {toast !== null && (
        <Toast
          key={toast.id}
          text={toast.message}
          {...(toast.tone === "default"
            ? { tone: "success" as const }
            : { icon: <UiIcon icon={DangerTriangleIcon} size={15} /> })}
          onDone={() => setToast(null)}
        />
      )}
    </div>
  );
}
