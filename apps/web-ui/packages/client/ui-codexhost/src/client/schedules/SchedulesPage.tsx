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
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  CalendarCheck2,
  CalendarClock,
  Clock,
  FileText,
  GitPullRequest,
  History,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
} from "lucide-react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  RiskConfirmation,
  SearchField,
  SegmentedControl,
  Skeleton,
  Switch,
  Tag,
  Toast,
  Tooltip,
  type TagTone,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import type { ScheduleRecord, ScheduleStatus } from "@codexhost/shared-contracts/schedules";
import type { GroupRoom } from "@codexhost/shared-contracts";
import { PanelCloseButton } from "../PanelCloseButton.tsx";
import { SelectField, type SelectFieldOption } from "../SelectField.tsx";
import type { GroupStore } from "../groups/store.ts";
import {
  canResetScheduleBinding,
  detectLocalTimezone,
  formatScheduleTimestamp,
  formatTriggerSummary,
} from "./format.ts";
import { runStatusLocaleKey, runStatusTone } from "./ScheduleRunsDrawer.tsx";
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

  const [targetFilter, setTargetFilter] = useState<TargetFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<ScheduleRecord | null>(null);
  const [deleteAck, setDeleteAck] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [toast, setToast] = useState<{
    readonly id: number;
    readonly message: string;
    readonly tone: "default" | "error";
  } | null>(null);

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
          hostId: remote?.hostId ?? "local",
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
          hostId: remote?.hostId ?? "local",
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
        hostId: room?.remote?.hostId ?? "local",
        hostName: room?.remote?.displayName,
        jumpable: true,
        onJump: () => onOpenGroup(target.roomId),
      };
    },
    [sessions.byId, roomsById, onOpenThread, onOpenGroup, t],
  );

  const enriched = useMemo(
    () =>
      state.schedules.map((schedule) => ({
        schedule,
        targetInfo: resolveTargetInfo(schedule),
      })),
    [state.schedules, resolveTargetInfo],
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

  const handleRefresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await schedulesStore.refresh();
    } catch (error: unknown) {
      showToast(
        t("card.actionFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    } finally {
      setRefreshing(false);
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
      setDeleteAck(false);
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
        return <GitPullRequest size={18} strokeWidth={1.7} aria-hidden="true" />;
      case "health":
        return <ShieldCheck size={18} strokeWidth={1.7} aria-hidden="true" />;
      case "standup":
        return <Users size={18} strokeWidth={1.7} aria-hidden="true" />;
      case "dailyReport":
        return <FileText size={18} strokeWidth={1.7} aria-hidden="true" />;
      case "weeklyReview":
        return <Sparkles size={18} strokeWidth={1.7} aria-hidden="true" />;
      case "watch":
        return <Activity size={18} strokeWidth={1.7} aria-hidden="true" />;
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

  const targetIcon = (kind: ScheduleRecord["target"]["kind"]): ReactNode => {
    if (kind === "group") return <Users size={13} strokeWidth={1.7} aria-hidden="true" />;
    if (kind === "new_thread") {
      return <MessageSquarePlus size={13} strokeWidth={1.7} aria-hidden="true" />;
    }
    return <MessageSquare size={13} strokeWidth={1.7} aria-hidden="true" />;
  };

  return (
    <div className={css.page} data-schedules-page="">
      <div className={css.inner}>
        <header className={css.header}>
          <div className={css.titleGroup}>
            <div className={css.titleRow}>
              <h1 className={css.title}>{t("page.title")}</h1>
              <span className={css.countBadge}>{String(state.schedules.length)}</span>
            </div>
            <p className={css.subtitle}>{t("page.subtitle")}</p>
          </div>
          <div className={css.headerActions}>
            <Tooltip label={t("page.refresh")} side="bottom" portal>
              <Button
                variant="outline"
                aria-label={t("page.refresh")}
                disabled={refreshing || state.status === "unsupported"}
                onClick={() => {
                  void handleRefresh();
                }}
              >
                <RefreshCw
                  size={14}
                  strokeWidth={1.7}
                  className={refreshing ? css.spinning : undefined}
                  aria-hidden="true"
                />
              </Button>
            </Tooltip>
            <Button
              variant="primary"
              disabled={state.status === "unsupported"}
              onClick={() => schedulesStore.openCreateEditor()}
            >
              <Plus size={15} strokeWidth={1.7} aria-hidden="true" />
              <span>{t("page.new")}</span>
            </Button>
            {onClose && <PanelCloseButton label={t("panel.close")} onClose={onClose} />}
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
            <SearchField
              value={searchQuery}
              placeholder={t("page.searchPlaceholder")}
              aria-label={t("page.searchAria")}
              clearLabel={t("editor.close")}
              onChange={setSearchQuery}
              onClear={() => setSearchQuery("")}
              className={css.searchField}
            />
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
              <CalendarClock size={26} strokeWidth={1.7} aria-hidden="true" />
            </div>
            <h2 className={css.emptyTitle}>{t("page.unsupported.title")}</h2>
            <p className={css.emptyBody}>{t("page.unsupported.body")}</p>
          </section>
        )}

        {/* Error */}
        {state.status === "error" && state.schedules.length === 0 && (
          <section className={css.emptyCard} role="alert">
            <div className={clsx(css.emptyGlyph, css.emptyGlyphWarn)}>
              <AlertTriangle size={24} strokeWidth={1.7} aria-hidden="true" />
            </div>
            <h2 className={css.emptyTitle}>{t("page.error.title")}</h2>
            {state.error && <p className={css.emptyBody}>{state.error}</p>}
            <Button
              variant="outline"
              onClick={() => {
                void handleRefresh();
              }}
            >
              {t("page.error.retry")}
            </Button>
          </section>
        )}

        {/* Empty (no schedules at all): onboarding hero + starter template gallery */}
        {state.status === "ready" && state.schedules.length === 0 && (
          <section className={css.onboarding} data-schedules-empty="">
            <div className={css.onboardingHero}>
              <div className={css.onboardingGlyph}>
                <CalendarCheck2 size={28} strokeWidth={1.6} aria-hidden="true" />
              </div>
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
              <Plus size={14} strokeWidth={1.7} aria-hidden="true" />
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

        {/* Schedule Cards */}
        {filtered.length > 0 && (
          <div className={css.cardList} data-schedules-list="">
            {filtered.map(({ schedule, targetInfo }) => {
              const busy = state.busyIds.has(schedule.id);
              const resettable = canResetScheduleBinding(schedule);
              const switchChecked = schedule.enabled && schedule.status === "active";
              const triggerText = formatTriggerSummary(schedule.trigger, t, activeLocale);

              return (
                <article
                  key={schedule.id}
                  className={clsx(
                    css.card,
                    schedule.status === "auto_paused" && css.cardWarn,
                    schedule.status === "paused" && css.cardPaused,
                  )}
                  data-schedule-card={schedule.id}
                  data-schedule-status={schedule.status}
                >
                  <div className={css.cardTop}>
                    <div className={css.cardIdentity}>
                      <div className={css.cardNameRow}>
                        <span
                          className={clsx(
                            css.statusDot,
                            schedule.status === "active" && css.statusDotActive,
                            schedule.status === "auto_paused" && css.statusDotWarn,
                            schedule.status === "completed" && css.statusDotInfo,
                          )}
                          aria-hidden="true"
                        />
                        <h2 className={css.cardName} title={schedule.name}>
                          {schedule.name}
                        </h2>
                        <Tag tone={statusTagTone(schedule.status)}>
                          {t(`status.${schedule.status}` as const)}
                        </Tag>
                      </div>

                      <div className={css.targetRow}>
                        <span className={css.targetKindBadge}>
                          {targetIcon(schedule.target.kind)}
                          <span>{targetInfo.badgeLabel}</span>
                        </span>
                        {targetInfo.jumpable && targetInfo.onJump ? (
                          <button
                            type="button"
                            className={css.targetJumpBtn}
                            title={t("target.jump")}
                            onClick={targetInfo.onJump}
                          >
                            <span className={css.targetTitleText}>{targetInfo.displayTitle}</span>
                            <ArrowUpRight size={13} strokeWidth={1.7} aria-hidden="true" />
                          </button>
                        ) : (
                          <span className={css.targetStaticText}>{targetInfo.displayTitle}</span>
                        )}
                        {targetInfo.subtitle && (
                          <span className={css.targetSubtitle}>{targetInfo.subtitle}</span>
                        )}
                        {targetInfo.hostName && <Tag tone="outline">{targetInfo.hostName}</Tag>}
                      </div>
                    </div>

                    <div className={css.cardToggle}>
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

                  {schedule.status === "auto_paused" && (
                    <div className={css.autoPauseBanner} role="alert">
                      <div className={css.autoPauseInfo}>
                        <AlertTriangle size={15} strokeWidth={1.7} aria-hidden="true" />
                        <span>
                          {schedule.autoPauseReason
                            ? t("card.autoPauseBanner", { reason: schedule.autoPauseReason })
                            : t("card.autoPauseGeneric")}
                        </span>
                      </div>
                      <div className={css.autoPauseActions}>
                        <Button
                          variant="tinted"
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
                            disabled={busy}
                            onClick={() => {
                              void handleResetBinding(schedule);
                            }}
                          >
                            <RotateCcw size={13} strokeWidth={1.7} aria-hidden="true" />
                            <span>{t("card.resetBinding")}</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  )}

                  <p className={css.promptExcerpt}>{schedule.prompt}</p>

                  <div className={css.metaBar}>
                    <span className={css.metaChip} title={schedule.trigger.timezone}>
                      <Clock size={13} strokeWidth={1.7} aria-hidden="true" />
                      <span>{triggerText}</span>
                    </span>
                    <span className={css.metaChip}>
                      {schedule.nextRunAt !== null
                        ? t("card.nextRun", {
                            time: formatScheduleTimestamp(schedule.nextRunAt, {
                              timezone: schedule.trigger.timezone,
                              locale: activeLocale,
                            }),
                          })
                        : t("card.nextRunNone")}
                    </span>
                    {schedule.lastRunAt !== undefined && (
                      <span className={css.metaChip}>
                        <span>
                          {t("card.lastRun", {
                            time: formatScheduleTimestamp(schedule.lastRunAt, {
                              timezone: schedule.trigger.timezone,
                              locale: activeLocale,
                            }),
                          })}
                        </span>
                        {schedule.lastRunStatus && (
                          <Tag tone={runStatusTone(schedule.lastRunStatus)}>
                            {t(runStatusLocaleKey(schedule.lastRunStatus))}
                          </Tag>
                        )}
                      </span>
                    )}
                    <span className={css.metaCount}>
                      {schedule.maxRuns !== undefined
                        ? t("card.runsLimit", {
                            count: String(schedule.completedRuns),
                            max: String(schedule.maxRuns),
                          })
                        : t("card.runsCount", { count: String(schedule.completedRuns) })}
                    </span>
                  </div>

                  <div className={css.cardActions}>
                    <Button
                      variant="tinted"
                      disabled={busy}
                      onClick={() => {
                        void handleRunNow(schedule);
                      }}
                    >
                      <Play size={13} strokeWidth={1.7} aria-hidden="true" />
                      <span>{t("card.runNow")}</span>
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => schedulesStore.openRunsDrawer(schedule.id)}
                    >
                      <History size={13} strokeWidth={1.7} aria-hidden="true" />
                      <span>{t("card.runs")}</span>
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={busy}
                      onClick={() => schedulesStore.openEditEditor(schedule)}
                    >
                      <Pencil size={13} strokeWidth={1.7} aria-hidden="true" />
                      <span>{t("card.edit")}</span>
                    </Button>
                    {resettable && schedule.status !== "auto_paused" && (
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          void handleResetBinding(schedule);
                        }}
                      >
                        <RotateCcw size={13} strokeWidth={1.7} aria-hidden="true" />
                        <span>{t("card.resetBinding")}</span>
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      className={css.deleteBtn}
                      disabled={busy}
                      onClick={() => {
                        setDeleteAck(false);
                        setDeleteTarget(schedule);
                      }}
                    >
                      <Trash2 size={13} strokeWidth={1.7} aria-hidden="true" />
                      <span>{t("card.delete")}</span>
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      <RiskConfirmation
        open={deleteTarget !== null}
        title={t("delete.title")}
        description={deleteTarget ? t("delete.description", { name: deleteTarget.name }) : ""}
        acknowledgeLabel={t("delete.ack")}
        cancelLabel={t("delete.cancel")}
        closeLabel={t("delete.close")}
        confirmLabel={t("delete.confirm")}
        riskLabel={t("delete.riskLabel")}
        acknowledged={deleteAck}
        disabled={deleting}
        onAcknowledgedChange={setDeleteAck}
        onCancel={() => {
          if (deleting) return;
          setDeleteTarget(null);
          setDeleteAck(false);
        }}
        onConfirm={() => {
          void handleConfirmDelete();
        }}
      />

      {toast !== null && (
        <Toast
          key={toast.id}
          text={toast.message}
          {...(toast.tone === "default"
            ? { tone: "success" as const }
            : { icon: <AlertTriangle size={15} strokeWidth={1.7} aria-hidden="true" /> })}
          onDone={() => setToast(null)}
        />
      )}
    </div>
  );
}
