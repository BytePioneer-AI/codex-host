/**
 * Create / edit drawer for scheduled tasks:
 * - Target selector: Existing thread / New thread (reuse vs per_run) / Group chat
 * - Frequency builder: Once / Every / Daily / Weekly / Cron + IANA timezone
 * - Real-time validation (`validateScheduleTrigger`) & next-3-runs preview (`previewScheduleRuns`)
 * - Desktop right-side drawer & <=720px mobile BottomSheet parity with CJK IME guards
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { AlertCircle, CalendarClock, Check, ChevronDown, Clock, X } from "lucide-react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  BottomSheet,
  Button,
  Input,
  SearchField,
  SegmentedControl,
  Switch,
  Textarea,
  useModalLayer,
  usePortalContainer,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  previewScheduleRuns,
  SCHEDULE_MAX_NAME_LENGTH,
  SCHEDULE_MIN_INTERVAL_MINUTES,
  validateScheduleTrigger,
  type ScheduleBusyPolicy,
  type ScheduleRecord,
  type ScheduleTarget,
  type ScheduleTrigger,
} from "@codexhost/shared-contracts/schedules";
import type { AgentRole, GroupRoom } from "@codexhost/shared-contracts";
import { SelectField, type SelectFieldOption } from "../SelectField.tsx";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import type { GroupStore } from "../groups/store.ts";
import { useImeGuard } from "../groups/ime-guard.ts";
import {
  buildTimezoneOptions,
  detectLocalTimezone,
  formatScheduleTimestamp,
  formatTimeHm,
  parseDatetimeLocalValue,
  toDatetimeLocalValue,
} from "./format.ts";
import type { SchedulesLocaleKey } from "./locales.ts";
import { ScheduleTimeInput } from "./ScheduleTimeInput.tsx";
import type { ScheduleEditorRequest, SchedulesStore } from "./store.ts";
import css from "./ScheduleEditorDrawer.module.css";

const MOBILE_QUERY = "(max-width: 720px)";
const DRAWER_EXIT_MS = 200;
const INTERVAL_PRESETS = [5, 15, 30, 60, 180] as const;
const CRON_PRESETS = ["0 9 * * 1-5", "0 9 * * *", "*/30 * * * *"] as const;
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const PERMISSION_PRESETS: readonly { readonly value: string; readonly label: string }[] = [
  { value: "", label: "Default" },
  { value: "workspace-write", label: "Workspace write" },
  { value: "read-only", label: "Read only" },
  { value: "danger-full-access", label: "Full access" },
];

function useIsMobileViewport(): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(MOBILE_QUERY).matches;
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(MOBILE_QUERY);
    setMatches(mql.matches);
    const onChange = (event: MediaQueryListEvent): void => setMatches(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return matches;
}

export interface ScheduleEditorDrawerProps {
  readonly request: ScheduleEditorRequest | null;
  readonly schedulesStore: SchedulesStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly groupStore?: GroupStore | undefined;
  readonly locale?: string | undefined;
  readonly onSaved?: ((schedule: ScheduleRecord) => void) | undefined;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostSchedules">;
}

type TargetKind = ScheduleTarget["kind"];
type TriggerKind = ScheduleTrigger["kind"];
type GroupMentionMode = "room_default" | "members" | "all";

interface FormDraft {
  name: string;
  prompt: string;
  targetKind: TargetKind;
  // thread target
  threadId: string;
  // new_thread target
  sessionMode: "reuse" | "per_run";
  harnessId: string;
  roleSlug: string;
  model: string;
  permissionModeId: string;
  cwd: string;
  worktree: string;
  titlePrefix: string;
  showInSidebar: boolean;
  // group target
  roomId: string;
  mentionMode: GroupMentionMode;
  targetMemberIds: readonly string[];
  // trigger
  triggerKind: TriggerKind;
  onceLocal: string;
  intervalMinutes: string;
  timeHm: string;
  weekdays: readonly number[];
  cronExpression: string;
  timezone: string;
  // advanced
  busyPolicy: ScheduleBusyPolicy;
  silentNoReply: boolean;
  maxRuns: string;
}

function defaultOnceLocal(): string {
  const target = Date.now() + 30 * 60_000;
  const rounded = Math.ceil(target / 60_000) * 60_000;
  return toDatetimeLocalValue(rounded);
}

function createInitialDraft(
  request: ScheduleEditorRequest | null,
  defaultCwd: string,
  defaultHarnessId: string,
  firstRoomId: string,
): FormDraft {
  const localTz = detectLocalTimezone();
  if (request?.mode === "edit") {
    const s = request.schedule;
    const t = s.target;
    const tr = s.trigger;
    return {
      name: s.name,
      prompt: s.prompt,
      targetKind: t.kind,
      threadId: t.kind === "thread" ? t.threadId : "",
      sessionMode: t.kind === "new_thread" ? t.sessionMode : "per_run",
      harnessId: t.kind === "new_thread" ? (t.harnessId ?? "") : defaultHarnessId,
      roleSlug: t.kind === "new_thread" ? (t.roleSlug ?? "") : "",
      model: t.kind === "new_thread" ? (t.model ?? "") : "",
      permissionModeId: t.kind === "new_thread" ? (t.permissionModeId ?? "") : "",
      cwd: t.kind === "new_thread" ? t.cwd : defaultCwd,
      worktree: t.kind === "new_thread" ? (t.worktree ?? "") : "",
      titlePrefix: t.kind === "new_thread" ? (t.titlePrefix ?? "") : "",
      showInSidebar:
        t.kind === "new_thread" ? (t.showInSidebar ?? t.sessionMode === "reuse") : false,
      roomId: t.kind === "group" ? t.roomId : firstRoomId,
      mentionMode: t.kind === "group" ? t.mentionMode : "room_default",
      targetMemberIds: t.kind === "group" ? (t.targetMemberIds ?? []) : [],
      triggerKind: tr.kind,
      onceLocal: tr.kind === "once" ? toDatetimeLocalValue(tr.runAt) : defaultOnceLocal(),
      intervalMinutes: tr.kind === "every" ? String(tr.intervalMinutes) : "30",
      timeHm:
        tr.kind === "daily" || tr.kind === "weekly" ? formatTimeHm(tr.hour, tr.minute) : "09:00",
      weekdays: tr.kind === "weekly" ? [...tr.weekdays] : [1, 2, 3, 4, 5],
      cronExpression: tr.kind === "cron" ? tr.expression : "0 9 * * 1-5",
      timezone: tr.timezone || localTz,
      busyPolicy: s.busyPolicy,
      silentNoReply: s.silentNoReply,
      maxRuns: s.maxRuns !== undefined ? String(s.maxRuns) : "",
    };
  }

  const preset = request?.presetTarget;
  const presetKind: TargetKind = preset?.kind ?? "new_thread";
  return {
    name: request?.presetName ?? "",
    prompt: "",
    targetKind: presetKind,
    threadId: preset?.kind === "thread" ? preset.threadId : "",
    sessionMode: preset?.kind === "new_thread" ? preset.sessionMode : "per_run",
    harnessId:
      preset?.kind === "new_thread" ? (preset.harnessId ?? defaultHarnessId) : defaultHarnessId,
    roleSlug: preset?.kind === "new_thread" ? (preset.roleSlug ?? "") : "",
    model: preset?.kind === "new_thread" ? (preset.model ?? "") : "",
    permissionModeId: preset?.kind === "new_thread" ? (preset.permissionModeId ?? "") : "",
    cwd: preset?.kind === "new_thread" ? preset.cwd : (request?.defaultCwd ?? defaultCwd),
    worktree: preset?.kind === "new_thread" ? (preset.worktree ?? "") : "",
    titlePrefix: preset?.kind === "new_thread" ? (preset.titlePrefix ?? "") : "",
    showInSidebar:
      preset?.kind === "new_thread"
        ? (preset.showInSidebar ?? preset.sessionMode === "reuse")
        : false,
    roomId: preset?.kind === "group" ? preset.roomId : firstRoomId,
    mentionMode: preset?.kind === "group" ? preset.mentionMode : "room_default",
    targetMemberIds: preset?.kind === "group" ? (preset.targetMemberIds ?? []) : [],
    triggerKind: "daily",
    onceLocal: defaultOnceLocal(),
    intervalMinutes: "30",
    timeHm: "09:00",
    weekdays: [1, 2, 3, 4, 5],
    cronExpression: "0 9 * * 1-5",
    timezone: localTz,
    busyPolicy: "queue",
    silentNoReply: true,
    maxRuns: "",
  };
}

function parseHm(value: string): { readonly hour: number; readonly minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(value.trim());
  if (!match) return { hour: 9, minute: 0 };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) return { hour, minute };
  return { hour: 9, minute: 0 };
}

function buildTriggerFromDraft(draft: FormDraft): ScheduleTrigger | null {
  const timezone = draft.timezone.trim() || detectLocalTimezone();
  switch (draft.triggerKind) {
    case "once": {
      const runAt = parseDatetimeLocalValue(draft.onceLocal);
      if (runAt === null) return null;
      return { kind: "once", runAt, timezone };
    }
    case "every": {
      const intervalMinutes = Number.parseInt(draft.intervalMinutes.trim(), 10);
      return {
        kind: "every",
        intervalMinutes: Number.isFinite(intervalMinutes) ? intervalMinutes : 0,
        timezone,
      };
    }
    case "daily": {
      const { hour, minute } = parseHm(draft.timeHm);
      return { kind: "daily", hour, minute, timezone };
    }
    case "weekly": {
      const { hour, minute } = parseHm(draft.timeHm);
      return { kind: "weekly", weekdays: draft.weekdays, hour, minute, timezone };
    }
    case "cron":
      return { kind: "cron", expression: draft.cronExpression.trim(), timezone };
  }
}

export function ScheduleEditorDrawer({
  request,
  schedulesStore,
  sessionsList,
  workspacesList,
  rolesStore,
  harnessCatalog,
  groupStore,
  locale,
  onSaved,
  onClose,
  t,
}: ScheduleEditorDrawerProps): ReactNode {
  const open = request !== null;
  const formId = useId();
  const isMobile = useIsMobileViewport();
  const portalContainer = usePortalContainer();
  const drawerRef = useRef<HTMLElement | null>(null);
  const { mounted, leaving } = usePresenceExit(open && !isMobile, DRAWER_EXIT_MS);
  const ime = useImeGuard(request);

  const sessions = useSyncExternalStore(
    (listener) => sessionsList.subscribe(listener),
    () => sessionsList.getSnapshot(),
  );
  const workspaces = useSyncExternalStore(
    (listener) => workspacesList.subscribe(listener),
    () => workspacesList.getSnapshot(),
  );
  const rolesState = useSyncExternalStore(
    (listener) => rolesStore.subscribe(listener),
    () => rolesStore.getSnapshot(),
  );
  const catalogState = useSyncExternalStore(
    (listener) => harnessCatalog.subscribe(listener),
    () => harnessCatalog.getSnapshot(),
  );
  const groupState = useSyncExternalStore(
    (listener) => (groupStore ? groupStore.store.subscribe(listener) : () => {}),
    () => (groupStore ? groupStore.store.getSnapshot() : null),
  );

  const localWorkspaces = useMemo(
    () => workspaces.items.filter((item) => !String(item.workspaceId).startsWith("web-remote:")),
    [workspaces.items],
  );
  const defaultCwd = localWorkspaces[0]?.path ?? "";
  const harnessGroups = catalogState.value?.groups ?? [];
  const defaultHarnessId = catalogState.value?.default?.provider ?? harnessGroups[0]?.id ?? "codex";
  const rooms: readonly GroupRoom[] = groupState?.rooms ?? [];
  const firstRoomId = rooms[0]?.roomId ?? "";

  const [lastRequest, setLastRequest] = useState<ScheduleEditorRequest | null>(request);
  const [draft, setDraft] = useState<FormDraft>(() =>
    createInitialDraft(request, defaultCwd, defaultHarnessId, firstRoomId),
  );
  const [threadSearch, setThreadSearch] = useState("");
  const [tzSearch, setTzSearch] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (request === null) return;
    setLastRequest(request);
    setDraft(createInitialDraft(request, defaultCwd, defaultHarnessId, firstRoomId));
    setThreadSearch("");
    setTzSearch("");
    setSubmitError(null);
    setAdvancedOpen(
      request.mode === "edit" &&
        (request.schedule.busyPolicy !== "queue" ||
          !request.schedule.silentNoReply ||
          request.schedule.maxRuns !== undefined),
    );
  }, [request, defaultCwd, defaultHarnessId, firstRoomId]);

  useModalLayer(drawerRef, open && !isMobile, onClose);

  const activeRequest = request ?? lastRequest;
  const isEdit = activeRequest?.mode === "edit";

  // Build selectable thread options (excluding blank & subagent sessions)
  const threadOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const query = threadSearch.trim().toLowerCase();
    const list = Object.values(sessions.byId)
      .filter((item) => !item.blank && item.origin !== "subagent")
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const options: SelectFieldOption<string>[] = [];
    for (const item of list) {
      const title = item.displayTitle?.trim() || item.title?.trim() || t("target.untitledThread");
      const folder = item.cwd ? workspaceTitleOf(item.cwd) || item.cwd : undefined;
      const remoteName = item.projectionValues?.remoteHost?.displayName;
      const description = [remoteName, folder].filter(Boolean).join(" · ") || undefined;
      if (
        query &&
        !title.toLowerCase().includes(query) &&
        !(description?.toLowerCase().includes(query) ?? false) &&
        !String(item.id).toLowerCase().includes(query)
      ) {
        continue;
      }
      options.push({
        value: String(item.id),
        label: title,
        ...(description ? { description } : {}),
      });
      if (options.length >= 80) break;
    }
    if (draft.threadId && !options.some((opt) => opt.value === draft.threadId)) {
      const snapshotTitle =
        activeRequest?.mode === "edit" && activeRequest.schedule.target.kind === "thread"
          ? activeRequest.schedule.target.threadTitleSnapshot
          : activeRequest?.mode === "create" && activeRequest.presetTarget?.kind === "thread"
            ? activeRequest.presetTarget.threadTitleSnapshot
            : undefined;
      options.unshift({
        value: draft.threadId,
        label: snapshotTitle || draft.threadId,
      });
    }
    return options;
  }, [sessions.byId, threadSearch, draft.threadId, activeRequest, t]);

  const roleOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const base: SelectFieldOption<string>[] = [{ value: "", label: t("editor.roleNone") }];
    for (const role of rolesState.roles as readonly AgentRole[]) {
      base.push({
        value: role.slug,
        label: role.name,
        description: role.harnessId,
      });
    }
    return base;
  }, [rolesState.roles, t]);

  const harnessOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const list: SelectFieldOption<string>[] = harnessGroups.map((group) => ({
      value: group.id,
      label: group.name,
    }));
    if (draft.harnessId && !list.some((item) => item.value === draft.harnessId)) {
      list.unshift({ value: draft.harnessId, label: draft.harnessId });
    }
    return list;
  }, [harnessGroups, draft.harnessId]);

  const modelOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const activeRole = draft.roleSlug
      ? rolesState.roles.find((role) => role.slug === draft.roleSlug)
      : undefined;
    const effectiveHarnessId = draft.harnessId || activeRole?.harnessId || "";
    const group = harnessGroups.find((item) => item.id === effectiveHarnessId);
    const list: SelectFieldOption<string>[] = [{ value: "", label: t("editor.modelDefault") }];
    for (const model of group?.models ?? []) {
      list.push({
        value: model.id,
        label: model.name,
        ...(model.description ? { description: model.description } : {}),
      });
    }
    if (draft.model && !list.some((item) => item.value === draft.model)) {
      list.push({ value: draft.model, label: draft.model });
    }
    return list;
  }, [draft.roleSlug, draft.harnessId, draft.model, rolesState.roles, harnessGroups, t]);

  const permissionOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const list: SelectFieldOption<string>[] = PERMISSION_PRESETS.map((item) => ({
      value: item.value,
      label: item.value === "" ? t("editor.permissionDefault") : item.label,
    }));
    if (draft.permissionModeId && !list.some((item) => item.value === draft.permissionModeId)) {
      list.push({ value: draft.permissionModeId, label: draft.permissionModeId });
    }
    return list;
  }, [draft.permissionModeId, t]);

  const workspaceCwdOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const seen = new Set<string>();
    const options: SelectFieldOption<string>[] = [];
    for (const ws of localWorkspaces) {
      if (!ws.path || seen.has(ws.path)) continue;
      seen.add(ws.path);
      options.push({
        value: ws.path,
        label: ws.title || workspaceTitleOf(ws.path) || ws.path,
        description: ws.path,
      });
    }
    return options;
  }, [localWorkspaces]);

  const roomOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const list: SelectFieldOption<string>[] = rooms.map((room) => ({
      value: room.roomId,
      label: room.title || t("target.untitledGroup"),
      ...(room.remote ? { description: room.remote.displayName } : {}),
    }));
    if (draft.roomId && !list.some((item) => item.value === draft.roomId)) {
      const snap =
        activeRequest?.mode === "edit" && activeRequest.schedule.target.kind === "group"
          ? activeRequest.schedule.target.roomNameSnapshot
          : activeRequest?.mode === "create" && activeRequest.presetTarget?.kind === "group"
            ? activeRequest.presetTarget.roomNameSnapshot
            : undefined;
      list.unshift({ value: draft.roomId, label: snap || draft.roomId });
    }
    return list;
  }, [rooms, draft.roomId, activeRequest, t]);

  const selectedRoom = useMemo(
    () => rooms.find((room) => room.roomId === draft.roomId),
    [rooms, draft.roomId],
  );
  const selectableMembers = useMemo(
    () => (selectedRoom?.members ?? []).filter((member) => member.status !== "removed"),
    [selectedRoom],
  );

  const timezoneOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const all = buildTimezoneOptions(draft.timezone);
    const query = tzSearch.trim().toLowerCase();
    const filtered = query ? all.filter((tz) => tz.toLowerCase().includes(query)) : all;
    const limited = filtered.slice(0, 60);
    if (draft.timezone && !limited.includes(draft.timezone)) {
      limited.unshift(draft.timezone);
    }
    return limited.map((tz) => ({ value: tz, label: tz }));
  }, [draft.timezone, tzSearch]);

  // Real-time trigger validation & next 3 runs preview
  const triggerAnalysis = useMemo(() => {
    const nowMs = Date.now();
    const trigger = buildTriggerFromDraft(draft);
    if (trigger === null) {
      return {
        trigger: null,
        error: t("editor.validation.onceInPast"),
        previews: [] as readonly number[],
      };
    }
    const validation = validateScheduleTrigger(trigger, nowMs);
    if (!validation.ok) {
      return {
        trigger,
        error: validation.message,
        previews: [] as readonly number[],
      };
    }
    if (trigger.kind === "once" && trigger.runAt <= nowMs) {
      return {
        trigger,
        error: t("editor.validation.onceInPast"),
        previews: [] as readonly number[],
      };
    }
    const previews = previewScheduleRuns(trigger, nowMs, 3);
    return { trigger, error: null, previews };
  }, [draft, t]);

  const toggleWeekday = (day: number): void => {
    setDraft((prev) => {
      const exists = prev.weekdays.includes(day);
      const next = exists ? prev.weekdays.filter((item) => item !== day) : [...prev.weekdays, day];
      return { ...prev, weekdays: next };
    });
  };

  const toggleMember = (memberId: string): void => {
    setDraft((prev) => {
      const exists = prev.targetMemberIds.includes(memberId);
      const next = exists
        ? prev.targetMemberIds.filter((item) => item !== memberId)
        : [...prev.targetMemberIds, memberId];
      return { ...prev, targetMemberIds: next };
    });
  };

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setSubmitError(null);

    const name = draft.name.trim();
    if (!name) {
      setSubmitError(t("editor.validation.nameRequired"));
      return;
    }
    const prompt = draft.prompt.trim();
    if (!prompt) {
      setSubmitError(t("editor.validation.promptRequired"));
      return;
    }
    if (triggerAnalysis.error || triggerAnalysis.trigger === null) {
      setSubmitError(triggerAnalysis.error ?? t("editor.previewEmpty"));
      return;
    }

    let target: ScheduleTarget;
    if (draft.targetKind === "thread") {
      if (!draft.threadId) {
        setSubmitError(t("editor.validation.threadRequired"));
        return;
      }
      const matched = sessions.byId[draft.threadId as keyof typeof sessions.byId];
      const titleSnap = matched?.displayTitle?.trim() || matched?.title?.trim();
      target = {
        kind: "thread",
        threadId: draft.threadId,
        ...(titleSnap ? { threadTitleSnapshot: titleSnap } : {}),
      };
    } else if (draft.targetKind === "new_thread") {
      const cwd = draft.cwd.trim();
      if (!cwd) {
        setSubmitError(t("editor.validation.cwdRequired"));
        return;
      }
      const harnessId = draft.harnessId.trim() || undefined;
      const roleSlug = draft.roleSlug.trim() || undefined;
      if (!harnessId && !roleSlug) {
        setSubmitError(t("editor.validation.harnessOrRoleRequired"));
        return;
      }
      const existingBound =
        activeRequest?.mode === "edit" &&
        activeRequest.schedule.target.kind === "new_thread" &&
        draft.sessionMode === "reuse"
          ? activeRequest.schedule.target.boundThreadId
          : undefined;
      target = {
        kind: "new_thread",
        sessionMode: draft.sessionMode,
        ...(existingBound ? { boundThreadId: existingBound } : {}),
        ...(harnessId ? { harnessId } : {}),
        ...(roleSlug ? { roleSlug } : {}),
        ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
        ...(draft.permissionModeId.trim()
          ? { permissionModeId: draft.permissionModeId.trim() }
          : {}),
        cwd,
        ...(draft.worktree.trim() ? { worktree: draft.worktree.trim() } : {}),
        ...(draft.titlePrefix.trim() ? { titlePrefix: draft.titlePrefix.trim() } : {}),
        showInSidebar: draft.showInSidebar,
      };
    } else {
      if (!draft.roomId) {
        setSubmitError(t("editor.validation.groupRequired"));
        return;
      }
      if (draft.mentionMode === "members" && draft.targetMemberIds.length === 0) {
        setSubmitError(t("editor.validation.membersRequired"));
        return;
      }
      target = {
        kind: "group",
        roomId: draft.roomId,
        ...(selectedRoom?.title ? { roomNameSnapshot: selectedRoom.title } : {}),
        mentionMode: draft.mentionMode,
        ...(draft.mentionMode === "members" ? { targetMemberIds: draft.targetMemberIds } : {}),
      };
    }

    let maxRuns: number | undefined;
    if (draft.maxRuns.trim() !== "") {
      const parsed = Number(draft.maxRuns.trim());
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        setSubmitError(t("editor.validation.maxRunsInvalid"));
        return;
      }
      maxRuns = parsed;
    }

    setSaving(true);
    try {
      const saved =
        activeRequest?.mode === "edit"
          ? await schedulesStore.update({
              id: activeRequest.schedule.id,
              name,
              prompt,
              trigger: triggerAnalysis.trigger,
              target,
              busyPolicy: draft.busyPolicy,
              silentNoReply: draft.silentNoReply,
              maxRuns: maxRuns ?? null,
            })
          : await schedulesStore.create({
              name,
              prompt,
              trigger: triggerAnalysis.trigger,
              target,
              busyPolicy: draft.busyPolicy,
              silentNoReply: draft.silentNoReply,
              ...(maxRuns !== undefined ? { maxRuns } : {}),
            });
      onSaved?.(saved);
      onClose();
    } catch (error: unknown) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const renderFormBody = (): ReactNode => (
    <form
      id={formId}
      className={css.form}
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
      onKeyDown={(event) => {
        if (ime.isComposing(event)) return;
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }
      }}
    >
      {/* Basic: Name & Prompt */}
      <section className={css.section}>
        <label className={css.field}>
          <span className={css.label}>{t("editor.nameLabel")}</span>
          <Input
            value={draft.name}
            maxLength={SCHEDULE_MAX_NAME_LENGTH}
            placeholder={t("editor.namePlaceholder")}
            onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
            onCompositionStart={() => ime.onCompositionStart()}
            onCompositionEnd={() => ime.onCompositionEnd()}
            onBlur={() => ime.onBlur()}
            className={css.mobileInput}
          />
        </label>

        <label className={css.field}>
          <span className={css.label}>{t("editor.promptLabel")}</span>
          <Textarea
            value={draft.prompt}
            rows={4}
            placeholder={t("editor.promptPlaceholder")}
            onChange={(event) => setDraft((prev) => ({ ...prev, prompt: event.target.value }))}
            onCompositionStart={() => ime.onCompositionStart()}
            onCompositionEnd={() => ime.onCompositionEnd()}
            onBlur={() => ime.onBlur()}
            className={css.mobileTextarea}
          />
        </label>
      </section>

      {/* Target */}
      <section className={css.section}>
        <h3 className={css.sectionTitle}>{t("editor.targetSection")}</h3>
        <SegmentedControl<TargetKind>
          id={`${formId}-target`}
          label={t("editor.targetKindAria")}
          value={draft.targetKind}
          options={[
            { value: "thread", label: t("editor.target.thread") },
            { value: "new_thread", label: t("editor.target.new_thread") },
            { value: "group", label: t("editor.target.group") },
          ]}
          onChange={(next) => setDraft((prev) => ({ ...prev, targetKind: next }))}
        />

        {draft.targetKind === "thread" && (
          <div className={css.subStack}>
            <SearchField
              value={threadSearch}
              placeholder={t("editor.threadPlaceholder")}
              aria-label={t("editor.threadLabel")}
              clearLabel={t("editor.close")}
              onChange={setThreadSearch}
              onClear={() => setThreadSearch("")}
            />
            <label className={css.field}>
              <span className={css.label}>{t("editor.threadLabel")}</span>
              <SelectField
                value={draft.threadId}
                options={threadOptions}
                placeholder={
                  threadOptions.length === 0
                    ? t("editor.threadEmpty")
                    : t("editor.threadPlaceholder")
                }
                ariaLabel={t("editor.threadLabel")}
                onChange={(value) => setDraft((prev) => ({ ...prev, threadId: value }))}
              />
            </label>
          </div>
        )}

        {draft.targetKind === "new_thread" && (
          <div className={css.subStack}>
            <div className={css.field}>
              <span className={css.label}>{t("editor.sessionModeLabel")}</span>
              <SegmentedControl<"reuse" | "per_run">
                id={`${formId}-session-mode`}
                label={t("editor.sessionModeLabel")}
                value={draft.sessionMode}
                options={[
                  { value: "reuse", label: t("editor.sessionMode.reuse") },
                  { value: "per_run", label: t("editor.sessionMode.per_run") },
                ]}
                onChange={(next) =>
                  setDraft((prev) => ({
                    ...prev,
                    sessionMode: next,
                    showInSidebar: next === "reuse",
                  }))
                }
              />
            </div>

            <div className={css.twoCol}>
              <label className={css.field}>
                <span className={css.label}>{t("editor.roleLabel")}</span>
                <SelectField
                  value={draft.roleSlug}
                  options={roleOptions}
                  ariaLabel={t("editor.roleLabel")}
                  onChange={(slug) => {
                    const matchedRole = rolesState.roles.find((r) => r.slug === slug);
                    setDraft((prev) => ({
                      ...prev,
                      roleSlug: slug,
                      ...(matchedRole ? { harnessId: matchedRole.harnessId } : {}),
                    }));
                  }}
                />
              </label>

              <label className={css.field}>
                <span className={css.label}>{t("editor.harnessLabel")}</span>
                <SelectField
                  value={draft.harnessId}
                  options={harnessOptions}
                  ariaLabel={t("editor.harnessLabel")}
                  onChange={(value) =>
                    setDraft((prev) => ({ ...prev, harnessId: value, model: "" }))
                  }
                />
              </label>
            </div>

            <div className={css.twoCol}>
              <label className={css.field}>
                <span className={css.label}>{t("editor.modelLabel")}</span>
                <SelectField
                  value={draft.model}
                  options={modelOptions}
                  ariaLabel={t("editor.modelLabel")}
                  onChange={(value) => setDraft((prev) => ({ ...prev, model: value }))}
                />
              </label>

              <label className={css.field}>
                <span className={css.label}>{t("editor.permissionLabel")}</span>
                <SelectField
                  value={draft.permissionModeId}
                  options={permissionOptions}
                  ariaLabel={t("editor.permissionLabel")}
                  onChange={(value) => setDraft((prev) => ({ ...prev, permissionModeId: value }))}
                />
              </label>
            </div>

            <div className={css.field}>
              <span className={css.label}>{t("editor.cwdLabel")}</span>
              {workspaceCwdOptions.length > 0 && (
                <SelectField
                  value={workspaceCwdOptions.some((o) => o.value === draft.cwd) ? draft.cwd : ""}
                  options={workspaceCwdOptions}
                  placeholder={t("editor.cwdPlaceholder")}
                  ariaLabel={t("editor.cwdLabel")}
                  onChange={(value) => setDraft((prev) => ({ ...prev, cwd: value }))}
                />
              )}
              <Input
                value={draft.cwd}
                placeholder={t("editor.cwdPlaceholder")}
                onChange={(event) => setDraft((prev) => ({ ...prev, cwd: event.target.value }))}
                onCompositionStart={() => ime.onCompositionStart()}
                onCompositionEnd={() => ime.onCompositionEnd()}
                onBlur={() => ime.onBlur()}
                className={css.mobileInput}
              />
            </div>

            <div className={css.twoCol}>
              <label className={css.field}>
                <span className={css.label}>{t("editor.worktreeLabel")}</span>
                <Input
                  value={draft.worktree}
                  placeholder={t("editor.worktreePlaceholder")}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, worktree: event.target.value }))
                  }
                  className={css.mobileInput}
                />
              </label>

              <label className={css.field}>
                <span className={css.label}>{t("editor.titlePrefixLabel")}</span>
                <Input
                  value={draft.titlePrefix}
                  maxLength={120}
                  placeholder={t("editor.titlePrefixPlaceholder")}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, titlePrefix: event.target.value }))
                  }
                  className={css.mobileInput}
                />
              </label>
            </div>

            <div className={css.switchRow}>
              <div className={css.switchMeta}>
                <span className={css.label}>{t("editor.showInSidebarLabel")}</span>
                <span className={css.hint}>{t("editor.showInSidebarHint")}</span>
              </div>
              <Switch
                checked={draft.showInSidebar}
                label={t("editor.showInSidebarLabel")}
                onChange={(checked) => setDraft((prev) => ({ ...prev, showInSidebar: checked }))}
              />
            </div>
          </div>
        )}

        {draft.targetKind === "group" && (
          <div className={css.subStack}>
            <label className={css.field}>
              <span className={css.label}>{t("editor.groupLabel")}</span>
              <SelectField
                value={draft.roomId}
                options={roomOptions}
                placeholder={
                  roomOptions.length === 0 ? t("editor.groupEmpty") : t("editor.groupPlaceholder")
                }
                ariaLabel={t("editor.groupLabel")}
                onChange={(value) =>
                  setDraft((prev) => ({ ...prev, roomId: value, targetMemberIds: [] }))
                }
              />
            </label>

            <div className={css.field}>
              <span className={css.label}>{t("editor.mentionModeLabel")}</span>
              <SegmentedControl<GroupMentionMode>
                id={`${formId}-mention-mode`}
                label={t("editor.mentionModeLabel")}
                value={draft.mentionMode}
                options={[
                  { value: "room_default", label: t("editor.mentionMode.room_default") },
                  { value: "members", label: t("editor.mentionMode.members") },
                  { value: "all", label: t("editor.mentionMode.all") },
                ]}
                onChange={(next) => setDraft((prev) => ({ ...prev, mentionMode: next }))}
              />
            </div>

            {draft.mentionMode === "members" && (
              <div className={css.field}>
                <span className={css.label}>{t("editor.membersLabel")}</span>
                {selectableMembers.length === 0 ? (
                  <p className={css.hint}>{t("editor.membersEmpty")}</p>
                ) : (
                  <div className={css.memberChipGrid}>
                    {selectableMembers.map((member) => {
                      const active = draft.targetMemberIds.includes(member.memberId);
                      return (
                        <button
                          key={member.memberId}
                          type="button"
                          className={clsx(css.chipBtn, active && css.chipBtnActive)}
                          aria-pressed={active}
                          onClick={() => toggleMember(member.memberId)}
                        >
                          {active && <Check size={13} strokeWidth={1.7} aria-hidden="true" />}
                          <span>@{member.displayName}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Schedule Trigger */}
      <section className={css.section}>
        <h3 className={css.sectionTitle}>{t("editor.scheduleSection")}</h3>
        <SegmentedControl<TriggerKind>
          id={`${formId}-trigger`}
          label={t("editor.triggerKindAria")}
          value={draft.triggerKind}
          options={[
            { value: "once", label: t("trigger.once") },
            { value: "every", label: t("trigger.every") },
            { value: "daily", label: t("trigger.daily") },
            { value: "weekly", label: t("trigger.weekly") },
            { value: "cron", label: t("trigger.cron") },
          ]}
          onChange={(next) => setDraft((prev) => ({ ...prev, triggerKind: next }))}
        />

        {draft.triggerKind === "once" && (
          <label className={css.field}>
            <span className={css.label}>{t("editor.onceDateTimeLabel")}</span>
            <input
              type="datetime-local"
              className={css.dateTimeInput}
              value={draft.onceLocal}
              onChange={(event) => setDraft((prev) => ({ ...prev, onceLocal: event.target.value }))}
            />
          </label>
        )}

        {draft.triggerKind === "every" && (
          <div className={css.subStack}>
            <label className={css.field}>
              <span className={css.label}>{t("editor.intervalMinutesLabel")}</span>
              <Input
                type="number"
                min={SCHEDULE_MIN_INTERVAL_MINUTES}
                step={1}
                value={draft.intervalMinutes}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, intervalMinutes: event.target.value }))
                }
                className={clsx(css.mobileInput, css.tabularInput)}
              />
              <span className={css.hint}>{t("editor.intervalHint")}</span>
            </label>
            <div className={css.presetRow}>
              {INTERVAL_PRESETS.map((mins) => (
                <button
                  key={mins}
                  type="button"
                  className={clsx(
                    css.chipBtn,
                    draft.intervalMinutes === String(mins) && css.chipBtnActive,
                  )}
                  onClick={() => setDraft((prev) => ({ ...prev, intervalMinutes: String(mins) }))}
                >
                  {mins >= 60 ? `${String(mins / 60)}h` : `${String(mins)}m`}
                </button>
              ))}
            </div>
          </div>
        )}

        {draft.triggerKind === "daily" && (
          <div className={css.field}>
            <span className={css.label}>{t("editor.timeOfDayLabel")}</span>
            <ScheduleTimeInput
              value={draft.timeHm}
              placeholder={t("editor.timeOfDayPlaceholder")}
              aria-label={t("editor.timeOfDayLabel")}
              onChange={(next) => setDraft((prev) => ({ ...prev, timeHm: next }))}
            />
          </div>
        )}

        {draft.triggerKind === "weekly" && (
          <div className={css.subStack}>
            <div className={css.field}>
              <span className={css.label}>{t("editor.weekdaysLabel")}</span>
              <div className={css.weekdayRow}>
                {WEEKDAY_ORDER.map((day) => {
                  const selected = draft.weekdays.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      className={clsx(css.weekdayBtn, selected && css.weekdayBtnActive)}
                      aria-pressed={selected}
                      onClick={() => toggleWeekday(day)}
                    >
                      {t(`weekday.${String(day)}` as SchedulesLocaleKey)}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className={css.field}>
              <span className={css.label}>{t("editor.timeOfDayLabel")}</span>
              <ScheduleTimeInput
                value={draft.timeHm}
                placeholder={t("editor.timeOfDayPlaceholder")}
                aria-label={t("editor.timeOfDayLabel")}
                onChange={(next) => setDraft((prev) => ({ ...prev, timeHm: next }))}
              />
            </div>
          </div>
        )}

        {draft.triggerKind === "cron" && (
          <div className={css.subStack}>
            <label className={css.field}>
              <span className={css.label}>{t("editor.cronLabel")}</span>
              <Input
                value={draft.cronExpression}
                placeholder={t("editor.cronPlaceholder")}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, cronExpression: event.target.value }))
                }
                className={clsx(css.mobileInput, css.monoInput)}
              />
              <span className={css.hint}>{t("editor.cronHint")}</span>
            </label>
            <div className={css.presetRow}>
              {CRON_PRESETS.map((expr) => (
                <button
                  key={expr}
                  type="button"
                  className={clsx(
                    css.chipBtn,
                    css.monoChip,
                    draft.cronExpression.trim() === expr && css.chipBtnActive,
                  )}
                  onClick={() => setDraft((prev) => ({ ...prev, cronExpression: expr }))}
                >
                  {expr}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Timezone */}
        <div className={css.subStack}>
          <div className={css.twoCol}>
            <label className={css.field}>
              <span className={css.label}>{t("editor.timezoneLabel")}</span>
              <SelectField
                value={draft.timezone}
                options={timezoneOptions}
                ariaLabel={t("editor.timezoneLabel")}
                onChange={(value) => setDraft((prev) => ({ ...prev, timezone: value }))}
              />
            </label>
            <div className={css.field}>
              <span className={css.label}>{t("page.searchPlaceholder").slice(0, 0) || " "}</span>
              <SearchField
                value={tzSearch}
                placeholder={draft.timezone}
                aria-label={t("editor.timezoneLabel")}
                clearLabel={t("editor.close")}
                onChange={setTzSearch}
                onClear={() => setTzSearch("")}
              />
            </div>
          </div>
        </div>

        {/* Live Next 3 Runs Preview / Validation */}
        <div
          className={clsx(css.previewBox, triggerAnalysis.error && css.previewBoxError)}
          data-schedule-preview=""
        >
          <div className={css.previewHeader}>
            {triggerAnalysis.error ? (
              <AlertCircle size={14} strokeWidth={1.7} aria-hidden="true" />
            ) : (
              <CalendarClock size={14} strokeWidth={1.7} aria-hidden="true" />
            )}
            <span>{triggerAnalysis.error ? triggerAnalysis.error : t("editor.previewTitle")}</span>
          </div>
          {!triggerAnalysis.error &&
            (triggerAnalysis.previews.length > 0 ? (
              <ol className={css.previewList}>
                {triggerAnalysis.previews.map((ts, index) => (
                  <li key={ts} className={css.previewItem}>
                    <span className={css.previewIndex}>{String(index + 1)}.</span>
                    <Clock size={12} strokeWidth={1.7} aria-hidden="true" />
                    <span className={css.previewTime}>
                      {formatScheduleTimestamp(ts, {
                        timezone: draft.timezone,
                        locale,
                        includeYear: false,
                      })}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className={css.hint}>{t("editor.previewEmpty")}</p>
            ))}
        </div>
      </section>

      {/* Advanced */}
      <section className={css.section}>
        <button
          type="button"
          className={css.advancedToggle}
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((prev) => !prev)}
        >
          <span>{t("editor.advancedToggle")}</span>
          <ChevronDown
            size={14}
            strokeWidth={1.7}
            className={clsx(css.advancedChevron, advancedOpen && css.advancedChevronOpen)}
            aria-hidden="true"
          />
        </button>

        {advancedOpen && (
          <div className={css.subStack}>
            <div className={css.field}>
              <span className={css.label}>{t("editor.busyPolicyLabel")}</span>
              <SegmentedControl<ScheduleBusyPolicy>
                id={`${formId}-busy`}
                label={t("editor.busyPolicyLabel")}
                value={draft.busyPolicy}
                options={[
                  { value: "queue", label: t("editor.busyPolicy.queue") },
                  { value: "skip", label: t("editor.busyPolicy.skip") },
                ]}
                onChange={(next) => setDraft((prev) => ({ ...prev, busyPolicy: next }))}
              />
            </div>

            <div className={css.switchRow}>
              <div className={css.switchMeta}>
                <span className={css.label}>{t("editor.silentNoReplyLabel")}</span>
                <span className={css.hint}>{t("editor.silentNoReplyHint")}</span>
              </div>
              <Switch
                checked={draft.silentNoReply}
                label={t("editor.silentNoReplyLabel")}
                onChange={(checked) => setDraft((prev) => ({ ...prev, silentNoReply: checked }))}
              />
            </div>

            <label className={css.field}>
              <span className={css.label}>{t("editor.maxRunsLabel")}</span>
              <Input
                type="number"
                min={1}
                step={1}
                value={draft.maxRuns}
                placeholder={t("editor.maxRunsPlaceholder")}
                onChange={(event) => setDraft((prev) => ({ ...prev, maxRuns: event.target.value }))}
                className={clsx(css.mobileInput, css.tabularInput)}
              />
            </label>
          </div>
        )}
      </section>

      {submitError && (
        <div className={css.submitError} role="alert">
          <AlertCircle size={15} strokeWidth={1.7} aria-hidden="true" />
          <span>{submitError}</span>
        </div>
      )}
    </form>
  );

  const footerActions = (
    <div className={css.footer}>
      <Button variant="outline" disabled={saving} onClick={onClose}>
        {t("editor.cancel")}
      </Button>
      <Button
        variant="primary"
        type="submit"
        form={formId}
        disabled={saving || Boolean(triggerAnalysis.error)}
      >
        {saving ? t("editor.saving") : isEdit ? t("editor.save") : t("editor.create")}
      </Button>
    </div>
  );

  if (isMobile) {
    return (
      <BottomSheet
        open={open}
        onClose={onClose}
        title={isEdit ? t("editor.editTitle") : t("editor.createTitle")}
        dataSheet="schedule-editor"
        header={
          <div className={css.sheetHeader}>
            <h2 className={css.title}>
              {isEdit ? t("editor.editTitle") : t("editor.createTitle")}
            </h2>
          </div>
        }
      >
        <div className={css.sheetBody}>
          {renderFormBody()}
          {footerActions}
        </div>
      </BottomSheet>
    );
  }

  if (!mounted || !activeRequest) return null;

  return createPortal(
    <div
      className={clsx(css.backdrop, leaving && css.backdropExiting)}
      onClick={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <aside
        ref={drawerRef}
        className={clsx(css.drawer, leaving && css.drawerExiting)}
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? t("editor.editTitle") : t("editor.createTitle")}
        data-schedule-editor-drawer=""
      >
        <header className={css.drawerHeader}>
          <h2 className={css.title}>{isEdit ? t("editor.editTitle") : t("editor.createTitle")}</h2>
          <button
            type="button"
            className={css.closeBtn}
            aria-label={t("editor.close")}
            disabled={saving}
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.7} aria-hidden="true" />
          </button>
        </header>
        <div className={css.drawerBody}>{renderFormBody()}</div>
        {footerActions}
      </aside>
    </div>,
    portalContainer,
  );
}
