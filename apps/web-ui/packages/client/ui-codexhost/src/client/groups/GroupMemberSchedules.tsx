/**
 * Per-member Periodic Scheduled Tasks section mounted inside GroupMemberManagement cards.
 * Supports interval and 5-field cron schedules, run-now triggers, enable/disable switches,
 * and execution history inspection.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ChevronDown, ChevronUp, Clock, History, Pencil, Play, Plus, Trash2 } from "lucide-react";
import {
  GROUP_SCHEDULE_MAX_INTERVAL_MINUTES,
  GROUP_SCHEDULE_MIN_INTERVAL_MINUTES,
  computeNextGroupScheduleRunAt,
  parseGroupCronExpression,
  type GroupMember,
  type GroupMemberSchedule,
  type GroupRoom,
  type GroupScheduleKind,
  type GroupScheduleRunLog,
  type GroupScheduleVisibility,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import { groupsApi, isUnsupportedRpcMethodError } from "./api.ts";
import css from "./GroupMemberSchedules.module.css";

const INTERVAL_PRESETS: readonly { readonly minutes: number; readonly label: string }[] = [
  { minutes: 5, label: "5m" },
  { minutes: 15, label: "15m" },
  { minutes: 30, label: "30m" },
  { minutes: 60, label: "1h" },
  { minutes: 360, label: "6h" },
  { minutes: 1440, label: "24h" },
];

export interface GroupMemberSchedulesProps {
  readonly room: GroupRoom;
  readonly member: GroupMember;
  readonly active: boolean;
  readonly disabled?: boolean | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

function formatDateTime(ts: number | undefined): string {
  if (ts === undefined) return "—";
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(ts);
  }
}

export function GroupMemberSchedules({
  room,
  member,
  active,
  disabled = false,
  t,
}: GroupMemberSchedulesProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [schedules, setSchedules] = useState<readonly GroupMemberSchedule[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | "new" | null>(null);
  const [formName, setFormName] = useState("");
  const [formPrompt, setFormPrompt] = useState("");
  const [formKind, setFormKind] = useState<GroupScheduleKind>("interval");
  const [formInterval, setFormInterval] = useState(60);
  const [formCron, setFormCron] = useState("0 9 * * *");
  const [formSkipBusy, setFormSkipBusy] = useState(true);
  const [formVisibility, setFormVisibility] = useState<GroupScheduleVisibility>("public");
  const [formSaving, setFormSaving] = useState(false);

  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<readonly GroupScheduleRunLog[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);

  const loadSchedules = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setError(null);
        const res = await groupsApi.listSchedules(
          { roomId: room.roomId, memberId: member.memberId },
          signal ? { signal } : undefined,
        );
        if (signal?.aborted) return;
        setUnsupported(false);
        setSchedules(res.schedules);
        setLoaded(true);
      } catch (err: unknown) {
        if (signal?.aborted) return;
        if (isUnsupportedRpcMethodError(err)) {
          setUnsupported(true);
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [room.roomId, member.memberId],
  );

  const loadLogs = useCallback(
    async (signal?: AbortSignal) => {
      setLogsLoading(true);
      try {
        const res = await groupsApi.listScheduleLogs(
          { roomId: room.roomId, memberId: member.memberId, limit: 30 },
          signal ? { signal } : undefined,
        );
        if (signal?.aborted) return;
        setLogs(res.logs);
      } catch (err: unknown) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal?.aborted) setLogsLoading(false);
      }
    },
    [room.roomId, member.memberId],
  );

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void loadSchedules(controller.signal);
    return () => controller.abort();
  }, [active, loadSchedules]);

  useEffect(() => {
    if (!active || !expanded) return;
    const controller = new AbortController();
    void loadSchedules(controller.signal);
    if (logsOpen) void loadLogs(controller.signal);
    return () => controller.abort();
  }, [active, expanded, logsOpen, loadSchedules, loadLogs, room.updatedAt, room.lastSeq]);

  const activeCount = useMemo(() => schedules.filter((s) => s.enabled).length, [schedules]);

  const cronValid = formKind !== "cron" || parseGroupCronExpression(formCron) !== null;
  const intervalValid =
    formKind !== "interval" ||
    (Number.isInteger(formInterval) &&
      formInterval >= GROUP_SCHEDULE_MIN_INTERVAL_MINUTES &&
      formInterval <= GROUP_SCHEDULE_MAX_INTERVAL_MINUTES);

  const nextRunPreview = useMemo(() => {
    if (!cronValid || !intervalValid) return undefined;
    return computeNextGroupScheduleRunAt(
      {
        enabled: true,
        kind: formKind,
        intervalMinutes: formKind === "interval" ? formInterval : undefined,
        cronExpr: formKind === "cron" ? formCron : undefined,
      },
      Date.now(),
    );
  }, [cronValid, intervalValid, formKind, formInterval, formCron]);

  const startCreate = () => {
    setEditingId("new");
    setFormName("");
    setFormPrompt("");
    setFormKind("interval");
    setFormInterval(60);
    setFormCron("0 9 * * *");
    setFormSkipBusy(true);
    setFormVisibility("public");
    setError(null);
    setNotice(null);
  };

  const startEdit = (schedule: GroupMemberSchedule) => {
    setEditingId(schedule.scheduleId);
    setFormName(schedule.name);
    setFormPrompt(schedule.prompt);
    setFormKind(schedule.kind);
    setFormInterval(schedule.intervalMinutes ?? 60);
    setFormCron(schedule.cronExpr ?? "0 9 * * *");
    setFormSkipBusy(schedule.skipWhenBusy);
    setFormVisibility(schedule.visibility);
    setError(null);
    setNotice(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setError(null);
  };

  const saveForm = async () => {
    if (!formName.trim() || !formPrompt.trim() || !cronValid || !intervalValid) return;
    setFormSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (editingId === "new") {
        await groupsApi.createSchedule({
          roomId: room.roomId,
          memberId: member.memberId,
          name: formName.trim(),
          prompt: formPrompt.trim(),
          kind: formKind,
          ...(formKind === "interval"
            ? { intervalMinutes: formInterval }
            : { cronExpr: formCron.trim() }),
          skipWhenBusy: formSkipBusy,
          visibility: formVisibility,
        });
      } else if (editingId !== null) {
        await groupsApi.updateSchedule({
          roomId: room.roomId,
          scheduleId: editingId,
          name: formName.trim(),
          prompt: formPrompt.trim(),
          kind: formKind,
          ...(formKind === "interval"
            ? { intervalMinutes: formInterval }
            : { cronExpr: formCron.trim() }),
          skipWhenBusy: formSkipBusy,
          visibility: formVisibility,
        });
      }
      setEditingId(null);
      setNotice(t("settings.members.saved"));
      await loadSchedules();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormSaving(false);
    }
  };

  const toggleEnabled = async (schedule: GroupMemberSchedule, nextEnabled: boolean) => {
    setBusyId(schedule.scheduleId);
    setError(null);
    try {
      await groupsApi.updateSchedule({
        roomId: room.roomId,
        scheduleId: schedule.scheduleId,
        enabled: nextEnabled,
      });
      await loadSchedules();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const runNow = async (schedule: GroupMemberSchedule) => {
    setBusyId(schedule.scheduleId);
    setError(null);
    setNotice(null);
    try {
      const res = await groupsApi.runScheduleNow({
        roomId: room.roomId,
        scheduleId: schedule.scheduleId,
      });
      const statusKey = `settings.members.schedulesStatus.${res.log.status}` as const;
      setNotice(`${schedule.name}: ${t(statusKey)}`);
      await loadSchedules();
      if (logsOpen) await loadLogs();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const deleteSchedule = async (schedule: GroupMemberSchedule) => {
    setBusyId(schedule.scheduleId);
    setError(null);
    setNotice(null);
    try {
      await groupsApi.deleteSchedule({
        roomId: room.roomId,
        scheduleId: schedule.scheduleId,
      });
      if (editingId === schedule.scheduleId) setEditingId(null);
      await loadSchedules();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const formatCadence = (schedule: GroupMemberSchedule): string => {
    if (schedule.kind === "cron") return schedule.cronExpr ?? "—";
    const mins = schedule.intervalMinutes ?? 60;
    if (mins % 60 === 0 && mins >= 60) {
      return t("settings.members.schedulesEveryHours", { hours: mins / 60 });
    }
    return t("settings.members.schedulesEveryMinutes", { minutes: mins });
  };

  if (unsupported) {
    return null;
  }

  return (
    <div className={css.root} data-member-schedules={member.memberId}>
      <button
        type="button"
        className={clsx(css.trigger, expanded && css.triggerOpen)}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className={css.triggerMain}>
          <Clock size={12} strokeWidth={1.75} aria-hidden="true" />
          <span>{t("settings.members.schedules")}</span>
          {activeCount > 0 && (
            <span className={css.countBadge}>
              {t("settings.members.schedulesCount", { count: activeCount })}
            </span>
          )}
        </span>
        {expanded ? (
          <ChevronUp size={13} strokeWidth={1.75} aria-hidden="true" />
        ) : (
          <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
        )}
      </button>

      {expanded && (
        <div className={css.panel}>
          <div className={css.toolbar}>
            <button
              type="button"
              className={css.primaryBtn}
              disabled={disabled || editingId !== null}
              onClick={startCreate}
            >
              <Plus size={12} strokeWidth={2} aria-hidden="true" />
              <span>{t("settings.members.schedulesAdd")}</span>
            </button>
            <button
              type="button"
              className={clsx(css.ghostBtn, logsOpen && css.ghostBtnActive)}
              onClick={() => {
                const next = !logsOpen;
                setLogsOpen(next);
                if (next) void loadLogs();
              }}
            >
              <History size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{t("settings.members.schedulesLogs")}</span>
            </button>
          </div>

          {error !== null && (
            <div className={clsx(css.notice, css.noticeError)} role="alert">
              {error}
            </div>
          )}
          {notice !== null && (
            <div className={clsx(css.notice, css.noticeSuccess)} role="status">
              {notice}
            </div>
          )}

          {editingId !== null && (
            <div className={css.editor}>
              <label className={css.field}>
                <span className={css.fieldLabel}>{t("settings.members.schedulesName")}</span>
                <input
                  type="text"
                  className={css.textInput}
                  maxLength={80}
                  value={formName}
                  placeholder={t("settings.members.schedulesNamePlaceholder")}
                  onChange={(e) => setFormName(e.target.value)}
                />
              </label>

              <label className={css.field}>
                <span className={css.fieldLabel}>{t("settings.members.schedulesPrompt")}</span>
                <textarea
                  className={css.textarea}
                  rows={3}
                  maxLength={4000}
                  value={formPrompt}
                  placeholder={t("settings.members.schedulesPromptPlaceholder")}
                  onChange={(e) => setFormPrompt(e.target.value)}
                />
              </label>

              <div className={css.field}>
                <span className={css.fieldLabel}>{t("settings.members.schedulesMode")}</span>
                <div className={css.pillRow}>
                  <button
                    type="button"
                    className={clsx(css.pill, formKind === "interval" && css.pillActive)}
                    onClick={() => setFormKind("interval")}
                  >
                    {t("settings.members.schedulesModeInterval")}
                  </button>
                  <button
                    type="button"
                    className={clsx(css.pill, formKind === "cron" && css.pillActive)}
                    onClick={() => setFormKind("cron")}
                  >
                    {t("settings.members.schedulesModeCron")}
                  </button>
                </div>
              </div>

              {formKind === "interval" ? (
                <div className={css.field}>
                  <div className={css.pillRow}>
                    {INTERVAL_PRESETS.map((preset) => (
                      <button
                        key={preset.minutes}
                        type="button"
                        className={clsx(
                          css.pill,
                          formInterval === preset.minutes && css.pillActive,
                        )}
                        onClick={() => setFormInterval(preset.minutes)}
                      >
                        {preset.label}
                      </button>
                    ))}
                    <label className={css.inlineNumber}>
                      <input
                        type="number"
                        className={css.numberInput}
                        min={GROUP_SCHEDULE_MIN_INTERVAL_MINUTES}
                        max={GROUP_SCHEDULE_MAX_INTERVAL_MINUTES}
                        value={formInterval}
                        onChange={(e) => setFormInterval(Number(e.target.value) || 1)}
                      />
                      <span className={css.inlineUnit}>
                        {t("settings.members.schedulesIntervalMinutes")}
                      </span>
                    </label>
                  </div>
                </div>
              ) : (
                <label className={css.field}>
                  <span className={css.fieldLabel}>{t("settings.members.schedulesCronLabel")}</span>
                  <input
                    type="text"
                    className={clsx(css.textInput, css.monoInput)}
                    value={formCron}
                    placeholder={t("settings.members.schedulesCronPlaceholder")}
                    onChange={(e) => setFormCron(e.target.value)}
                  />
                  {!cronValid && (
                    <span className={css.fieldError}>
                      {t("settings.members.schedulesCronInvalid")}
                    </span>
                  )}
                </label>
              )}

              {nextRunPreview !== undefined && (
                <div className={css.preview}>
                  {t("settings.members.schedulesNextRun", {
                    time: formatDateTime(nextRunPreview),
                  })}
                </div>
              )}

              <div className={css.field}>
                <span className={css.fieldLabel}>{t("settings.members.schedulesVisibility")}</span>
                <div className={css.pillRow}>
                  <button
                    type="button"
                    className={clsx(css.pill, formVisibility === "public" && css.pillActive)}
                    onClick={() => setFormVisibility("public")}
                  >
                    {t("settings.members.schedulesVisibilityPublic")}
                  </button>
                  <button
                    type="button"
                    className={clsx(css.pill, formVisibility === "silent" && css.pillActive)}
                    onClick={() => setFormVisibility("silent")}
                  >
                    {t("settings.members.schedulesVisibilitySilent")}
                  </button>
                </div>
              </div>

              <div className={css.switchRow}>
                <span className={css.switchLabel}>{t("settings.members.schedulesSkipBusy")}</span>
                <Switch
                  checked={formSkipBusy}
                  onChange={setFormSkipBusy}
                  aria-label={t("settings.members.schedulesSkipBusy")}
                />
              </div>

              <div className={css.editorActions}>
                <button
                  type="button"
                  className={css.primaryBtn}
                  disabled={
                    formSaving ||
                    !formName.trim() ||
                    !formPrompt.trim() ||
                    !cronValid ||
                    !intervalValid
                  }
                  onClick={() => void saveForm()}
                >
                  {formSaving ? t("settings.members.saving") : t("settings.members.schedulesSave")}
                </button>
                <button
                  type="button"
                  className={css.ghostBtn}
                  disabled={formSaving}
                  onClick={cancelEdit}
                >
                  {t("settings.members.schedulesCancel")}
                </button>
              </div>
            </div>
          )}

          {loaded && schedules.length === 0 && editingId === null && (
            <div className={css.empty}>{t("settings.members.schedulesEmpty")}</div>
          )}

          {schedules.length > 0 && (
            <div className={css.list}>
              {schedules.map((schedule) => {
                const isBusy = busyId === schedule.scheduleId;
                return (
                  <div
                    key={schedule.scheduleId}
                    className={clsx(css.item, !schedule.enabled && css.itemDisabled)}
                  >
                    <div className={css.itemHeader}>
                      <div className={css.itemTitleGroup}>
                        <span className={css.itemName}>{schedule.name}</span>
                        <span className={css.cadenceTag}>{formatCadence(schedule)}</span>
                        <span className={css.visibilityTag}>
                          {schedule.visibility === "silent"
                            ? t("settings.members.schedulesVisibilitySilent")
                            : t("settings.members.schedulesVisibilityPublic")}
                        </span>
                      </div>
                      <Switch
                        checked={schedule.enabled}
                        disabled={disabled || isBusy}
                        aria-label={schedule.name}
                        onChange={(checked) => void toggleEnabled(schedule, checked)}
                      />
                    </div>
                    <p className={css.itemPrompt}>{schedule.prompt}</p>
                    <div className={css.itemFooter}>
                      <span className={css.metaText}>
                        {schedule.enabled && schedule.nextRunAt !== undefined
                          ? t("settings.members.schedulesNextRun", {
                              time: formatDateTime(schedule.nextRunAt),
                            })
                          : formatDateTime(schedule.lastRunAt)}
                      </span>
                      <div className={css.itemActions}>
                        <button
                          type="button"
                          className={css.iconBtn}
                          disabled={disabled || isBusy}
                          title={t("settings.members.schedulesRunNow")}
                          aria-label={t("settings.members.schedulesRunNow")}
                          onClick={() => void runNow(schedule)}
                        >
                          <Play size={12} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className={css.iconBtn}
                          disabled={disabled || isBusy}
                          title={t("settings.members.schedulesEdit")}
                          aria-label={t("settings.members.schedulesEdit")}
                          onClick={() => startEdit(schedule)}
                        >
                          <Pencil size={12} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className={clsx(css.iconBtn, css.iconBtnDanger)}
                          disabled={disabled || isBusy}
                          title={t("settings.members.schedulesDelete")}
                          aria-label={t("settings.members.schedulesDelete")}
                          onClick={() => void deleteSchedule(schedule)}
                        >
                          <Trash2 size={12} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {logsOpen && (
            <div className={css.logsBox}>
              {logsLoading ? (
                <div className={css.empty}>{t("settings.members.loading")}</div>
              ) : logs.length === 0 ? (
                <div className={css.empty}>{t("settings.members.schedulesLogsEmpty")}</div>
              ) : (
                <div className={css.logsList}>
                  {logs.map((entry) => {
                    const statusKey = `settings.members.schedulesStatus.${entry.status}` as const;
                    return (
                      <div key={entry.logId} className={css.logRow}>
                        <span
                          className={clsx(
                            css.logStatus,
                            entry.status === "triggered" && css.logStatusOk,
                            entry.status === "failed" && css.logStatusError,
                            (entry.status === "skipped_busy" || entry.status === "skipped_muted") &&
                              css.logStatusWarn,
                          )}
                        >
                          {t(statusKey)}
                        </span>
                        <span className={css.logName}>{entry.scheduleName}</span>
                        <span className={css.logTime}>{formatDateTime(entry.triggeredAt)}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
