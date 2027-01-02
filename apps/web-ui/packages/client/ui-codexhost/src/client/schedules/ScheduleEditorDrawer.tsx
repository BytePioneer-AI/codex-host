/**
 * Create / edit drawer for scheduled tasks:
 * - Target selector: Existing thread / New thread (reuse vs per_run) / Group chat
 * - Frequency builder: Once / Every / Daily / Weekly / Cron + IANA timezone
 * - Real-time validation (`validateScheduleTrigger`) & next-3-runs preview (`previewScheduleRuns`)
 * - Desktop centered modal & <=720px mobile BottomSheet parity with CJK IME guards
 */
import {
  useCallback,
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
import {
  AltArrowDownIcon,
  CheckIcon,
  ClockCircleIcon,
  CloseIcon,
  DangerCircleIcon,
} from "@solar-icons/react/linear";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  BottomSheet,
  Button,
  Input,
  RoleAvatar,
  RoleBadgeGlyph,
  SHEET_EXIT_MS,
  SHEET_REDUCED_FADE_MS,
  SegmentedControl,
  Switch,
  Textarea,
  Toast,
  useModalLayer,
  usePortalContainer,
  usePresenceExit,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  previewScheduleRuns,
  sameNewThreadCreationConfig,
  SCHEDULE_MAX_NAME_LENGTH,
  SCHEDULE_MIN_INTERVAL_MINUTES,
  validateScheduleTrigger,
  type ScheduleRecord,
  type ScheduleTarget,
  type ScheduleTrigger,
} from "@codexhost/shared-contracts/schedules";
import {
  roleModelToSelectionKey,
  selectionKeyToRoleModel,
  type AgentRole,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { SelectField, type SelectFieldOption } from "../SelectField.tsx";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import type { GroupStore } from "../groups/store.ts";
import { useImeGuard } from "../groups/ime-guard.ts";
import { useGroupMemberPermissionModes } from "../groups/use-group-member-permission-modes.ts";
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
import { buildScheduleThreadOptions } from "./thread-options.ts";
import css from "./ScheduleEditorDrawer.module.css";

const MOBILE_QUERY = "(max-width: 720px)";
const DRAWER_EXIT_MS = 140;
const MAX_VISIBLE_PICKER_OPTIONS = 50;
const EMPTY_THREAD_OPTIONS: readonly SelectFieldOption<string>[] = [];
const NOOP_UNSUBSCRIBE = (): void => {};
const INTERVAL_PRESETS = [5, 15, 30, 60, 180] as const;
const CRON_PRESETS = ["0 9 * * 1-5", "0 9 * * *", "*/30 * * * *"] as const;
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

function safeRoleModelToSelectionKey(model: string | undefined): string {
  if (!model?.trim()) return "";
  try {
    return roleModelToSelectionKey(model);
  } catch {
    return model;
  }
}

function safeSelectionKeyToRoleModel(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  try {
    return selectionKeyToRoleModel(trimmed);
  } catch {
    return trimmed;
  }
}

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
  // new_thread target (always fixed dedicated session: reuse + showInSidebar: true)
  harnessId: string;
  roleSlug: string;
  model: string;
  permissionModeId: string;
  cwd: string;
  worktree: string;
  titlePrefix: string;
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
  silentNoReply: boolean;
}

function deriveScheduleNameFromPrompt(prompt: string): string {
  const firstLine =
    prompt
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? prompt.trim();
  const collapsed = firstLine.replace(/\s+/gu, " ").trim();
  const maxChars = Math.min(36, SCHEDULE_MAX_NAME_LENGTH);
  const chars = Array.from(collapsed);
  if (chars.length <= maxChars) return collapsed;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function defaultOnceLocal(timezone?: string): string {
  const target = Date.now() + 30 * 60_000;
  const rounded = Math.ceil(target / 60_000) * 60_000;
  return toDatetimeLocalValue(rounded, timezone);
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
    const tz = tr.timezone || localTz;
    return {
      name: s.name,
      prompt: s.prompt,
      targetKind: t.kind,
      threadId: t.kind === "thread" ? t.threadId : "",
      harnessId: t.kind === "new_thread" ? (t.harnessId ?? "") : defaultHarnessId,
      roleSlug: t.kind === "new_thread" ? (t.roleSlug ?? "") : "",
      model: t.kind === "new_thread" ? safeRoleModelToSelectionKey(t.model) : "",
      permissionModeId: t.kind === "new_thread" ? (t.permissionModeId ?? "") : "",
      cwd: t.kind === "new_thread" ? t.cwd : defaultCwd,
      worktree: t.kind === "new_thread" ? (t.worktree ?? "") : "",
      titlePrefix: t.kind === "new_thread" ? (t.titlePrefix ?? "") : "",
      roomId: t.kind === "group" ? t.roomId : firstRoomId,
      mentionMode: t.kind === "group" ? t.mentionMode : "room_default",
      targetMemberIds: t.kind === "group" ? (t.targetMemberIds ?? []) : [],
      triggerKind: tr.kind,
      onceLocal: tr.kind === "once" ? toDatetimeLocalValue(tr.runAt, tz) : defaultOnceLocal(tz),
      intervalMinutes: tr.kind === "every" ? String(tr.intervalMinutes) : "30",
      timeHm:
        tr.kind === "daily" || tr.kind === "weekly" ? formatTimeHm(tr.hour, tr.minute) : "09:00",
      weekdays: tr.kind === "weekly" ? [...tr.weekdays] : [1, 2, 3, 4, 5],
      cronExpression: tr.kind === "cron" ? tr.expression : "0 9 * * 1-5",
      timezone: tz,
      silentNoReply: s.silentNoReply,
    };
  }

  const preset = request?.presetTarget;
  const presetTrigger = request?.presetTrigger;
  const presetKind: TargetKind = preset?.kind ?? "new_thread";
  const resolvedCwd =
    preset?.kind === "new_thread" && preset.cwd.trim() !== ""
      ? preset.cwd
      : (request?.defaultCwd ?? defaultCwd);
  const resolvedRoomId =
    preset?.kind === "group" && preset.roomId.trim() !== "" ? preset.roomId : firstRoomId;
  const presetTz = presetTrigger?.timezone || localTz;
  return {
    name: request?.presetName ?? "",
    prompt: request?.presetPrompt ?? "",
    targetKind: presetKind,
    threadId: preset?.kind === "thread" ? preset.threadId : "",
    harnessId:
      preset?.kind === "new_thread" ? (preset.harnessId ?? defaultHarnessId) : defaultHarnessId,
    roleSlug: preset?.kind === "new_thread" ? (preset.roleSlug ?? "") : "",
    model: preset?.kind === "new_thread" ? safeRoleModelToSelectionKey(preset.model) : "",
    permissionModeId: preset?.kind === "new_thread" ? (preset.permissionModeId ?? "") : "",
    cwd: resolvedCwd,
    worktree: preset?.kind === "new_thread" ? (preset.worktree ?? "") : "",
    titlePrefix: preset?.kind === "new_thread" ? (preset.titlePrefix ?? "") : "",
    roomId: resolvedRoomId,
    mentionMode: preset?.kind === "group" ? preset.mentionMode : "room_default",
    targetMemberIds: preset?.kind === "group" ? (preset.targetMemberIds ?? []) : [],
    triggerKind: presetTrigger?.kind ?? "daily",
    onceLocal:
      presetTrigger?.kind === "once"
        ? toDatetimeLocalValue(presetTrigger.runAt, presetTz)
        : defaultOnceLocal(presetTz),
    intervalMinutes: presetTrigger?.kind === "every" ? String(presetTrigger.intervalMinutes) : "30",
    timeHm:
      presetTrigger?.kind === "daily" || presetTrigger?.kind === "weekly"
        ? formatTimeHm(presetTrigger.hour, presetTrigger.minute)
        : "09:00",
    weekdays: presetTrigger?.kind === "weekly" ? [...presetTrigger.weekdays] : [1, 2, 3, 4, 5],
    cronExpression: presetTrigger?.kind === "cron" ? presetTrigger.expression : "0 9 * * 1-5",
    timezone: presetTz,
    silentNoReply: request?.presetSilentNoReply ?? true,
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

function buildTriggerFromDraft(
  draft: FormDraft,
  existingTrigger?: ScheduleTrigger,
): ScheduleTrigger | null {
  const timezone = draft.timezone.trim() || detectLocalTimezone();
  switch (draft.triggerKind) {
    case "once": {
      const runAt = parseDatetimeLocalValue(draft.onceLocal, timezone);
      if (runAt === null) return null;
      return { kind: "once", runAt, timezone };
    }
    case "every": {
      const intervalMinutes = Number.parseInt(draft.intervalMinutes.trim(), 10);
      const safeInterval = Number.isFinite(intervalMinutes) ? intervalMinutes : 0;
      const anchorAt =
        existingTrigger?.kind === "every" && existingTrigger.intervalMinutes === safeInterval
          ? existingTrigger.anchorAt
          : undefined;
      return {
        kind: "every",
        intervalMinutes: safeInterval,
        ...(anchorAt !== undefined ? { anchorAt } : {}),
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

export function ScheduleEditorDrawer(props: ScheduleEditorDrawerProps): ReactNode {
  const open = props.request !== null;
  const isMobile = useIsMobileViewport();
  const { mounted, leaving } = usePresenceExit(
    open,
    isMobile ? SHEET_EXIT_MS : DRAWER_EXIT_MS,
    isMobile ? { reducedMotionExitMs: SHEET_REDUCED_FADE_MS } : undefined,
  );
  const lastRequestRef = useRef<ScheduleEditorRequest | null>(props.request);
  if (props.request !== null) {
    lastRequestRef.current = props.request;
  }
  const activeRequest = props.request ?? lastRequestRef.current;

  if (!mounted || activeRequest === null) return null;

  return (
    <ScheduleEditorDrawerContent
      {...props}
      open={open}
      activeRequest={activeRequest}
      leaving={leaving}
    />
  );
}

interface ScheduleEditorDrawerContentProps extends ScheduleEditorDrawerProps {
  readonly open: boolean;
  readonly activeRequest: ScheduleEditorRequest;
  readonly leaving: boolean;
}

function ScheduleEditorDrawerContent({
  request,
  open,
  activeRequest,
  leaving,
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
}: ScheduleEditorDrawerContentProps): ReactNode {
  const formId = useId();
  const isMobile = useIsMobileViewport();
  const portalContainer = usePortalContainer();
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const cwdInputRef = useRef<HTMLInputElement | null>(null);
  const ime = useImeGuard(request);

  const subscribeWorkspaces = useCallback(
    (listener: () => void) => workspacesList.subscribe(listener),
    [workspacesList],
  );
  const getWorkspacesSnapshot = useCallback(() => workspacesList.getSnapshot(), [workspacesList]);
  const subscribeRoles = useCallback(
    (listener: () => void) => rolesStore.subscribe(listener),
    [rolesStore],
  );
  const getRolesSnapshot = useCallback(() => rolesStore.getSnapshot(), [rolesStore]);
  const subscribeCatalog = useCallback(
    (listener: () => void) => harnessCatalog.subscribe(listener),
    [harnessCatalog],
  );
  const getCatalogSnapshot = useCallback(() => harnessCatalog.getSnapshot(), [harnessCatalog]);
  const subscribeGroups = useCallback(
    (listener: () => void) =>
      groupStore ? groupStore.store.subscribe(listener) : NOOP_UNSUBSCRIBE,
    [groupStore],
  );
  const getGroupsSnapshot = useCallback(
    () => (groupStore ? groupStore.store.getSnapshot() : null),
    [groupStore],
  );

  const workspaces = useSyncExternalStore(subscribeWorkspaces, getWorkspacesSnapshot);
  const rolesState = useSyncExternalStore(subscribeRoles, getRolesSnapshot);
  const catalogState = useSyncExternalStore(subscribeCatalog, getCatalogSnapshot);
  const groupState = useSyncExternalStore(subscribeGroups, getGroupsSnapshot);

  const localWorkspaces = useMemo(
    () =>
      workspaces.items.filter(
        (item) => !item.remote && !String(item.workspaceId).startsWith("web-remote:") && item.path,
      ),
    [workspaces.items],
  );
  const defaultCwd = localWorkspaces[0]?.path ?? "";
  const harnessGroups = catalogState.value?.groups ?? [];
  const defaultHarnessId = catalogState.value?.default?.provider ?? harnessGroups[0]?.id ?? "codex";
  const rooms: readonly GroupRoom[] = groupState?.rooms ?? [];
  const firstRoomId = rooms[0]?.roomId ?? "";

  const [draft, setDraft] = useState<FormDraft>(() =>
    createInitialDraft(activeRequest, defaultCwd, defaultHarnessId, firstRoomId),
  );
  const needsSessions = draft.targetKind === "thread";
  const subscribeSessions = useCallback(
    (listener: () => void) =>
      open && needsSessions ? sessionsList.subscribe(listener) : NOOP_UNSUBSCRIBE,
    [open, needsSessions, sessionsList],
  );
  const getSessionsSnapshot = useCallback(
    () => (needsSessions ? sessionsList.getSnapshot() : null),
    [needsSessions, sessionsList],
  );
  const sessions = useSyncExternalStore(subscribeSessions, getSessionsSnapshot);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const submittingRef = useRef(false);
  const defaultsRef = useRef({ defaultCwd, defaultHarnessId, firstRoomId });
  defaultsRef.current = { defaultCwd, defaultHarnessId, firstRoomId };
  const [errorToast, setErrorToast] = useState<{
    readonly id: number;
    readonly message: string;
  } | null>(null);
  const localTimezone = useMemo(() => detectLocalTimezone(), []);

  const showErrorToast = (message: string, focusTarget?: HTMLElement | null): void => {
    setErrorToast({ id: Date.now(), message });
    if (focusTarget) {
      focusTarget.scrollIntoView({ behavior: "smooth", block: "center" });
      focusTarget.focus({ preventScroll: true });
    }
  };

  useEffect(() => {
    if (request === null) return;
    const {
      defaultCwd: cwdDefault,
      defaultHarnessId: harnessDefault,
      firstRoomId: roomDefault,
    } = defaultsRef.current;
    setDraft(createInitialDraft(request, cwdDefault, harnessDefault, roomDefault));
    setErrorToast(null);
    setAdvancedOpen(
      request.mode === "edit" &&
        (!request.schedule.silentNoReply || request.schedule.trigger.timezone !== localTimezone),
    );
  }, [request, localTimezone]);

  // Backfill empty defaults asynchronously without resetting user edits.
  useEffect(() => {
    if (request === null) return;
    setDraft((prev) => {
      const nextCwd = !prev.cwd && defaultCwd ? defaultCwd : prev.cwd;
      const nextHarness = !prev.harnessId && defaultHarnessId ? defaultHarnessId : prev.harnessId;
      const nextRoom = !prev.roomId && firstRoomId ? firstRoomId : prev.roomId;
      if (nextCwd === prev.cwd && nextHarness === prev.harnessId && nextRoom === prev.roomId) {
        return prev;
      }
      return { ...prev, cwd: nextCwd, harnessId: nextHarness, roomId: nextRoom };
    });
  }, [request, defaultCwd, defaultHarnessId, firstRoomId]);

  useModalLayer(drawerRef, open && !isMobile, onClose);

  const isEdit = activeRequest.mode === "edit";

  const selectedThreadTitleSnapshot =
    activeRequest.mode === "edit" && activeRequest.schedule.target.kind === "thread"
      ? activeRequest.schedule.target.threadTitleSnapshot
      : activeRequest.mode === "create" && activeRequest.presetTarget?.kind === "thread"
        ? activeRequest.presetTarget.threadTitleSnapshot
        : undefined;

  const threadOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    if (!needsSessions || sessions === null) return EMPTY_THREAD_OPTIONS;
    return buildScheduleThreadOptions({
      sessionsById: sessions.byId,
      archivedSessionIds: workspaces.archivedSessionIds,
      rooms,
      selectedThreadId: draft.threadId,
      selectedThreadTitleSnapshot,
      untitledLabel: t("target.untitledThread"),
    });
  }, [
    needsSessions,
    sessions,
    workspaces.archivedSessionIds,
    rooms,
    draft.threadId,
    selectedThreadTitleSnapshot,
    t,
  ]);

  const roleOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const base: SelectFieldOption<string>[] = [
      {
        value: "",
        label: t("editor.roleNone"),
        icon: <RoleBadgeGlyph size={14} />,
      },
    ];
    for (const role of rolesState.roles as readonly AgentRole[]) {
      base.push({
        value: role.slug,
        label: role.name,
        description: role.harnessId,
        icon: (
          <RoleAvatar
            avatar={role.avatar}
            accentColor={role.accentColor}
            size={18}
            fallback={<RoleHarnessIcon harnessId={role.harnessId} size={14} />}
          />
        ),
      });
    }
    if (draft.roleSlug && !base.some((opt) => opt.value === draft.roleSlug)) {
      base.push({
        value: draft.roleSlug,
        label: draft.roleSlug,
        icon: <RoleBadgeGlyph size={14} />,
      });
    }
    return base;
  }, [rolesState.roles, draft.roleSlug, t]);

  const harnessOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const list: SelectFieldOption<string>[] = harnessGroups.map((group) => ({
      value: group.id,
      label: group.name,
      icon: <RoleHarnessIcon harnessId={group.id} size={16} />,
    }));
    if (draft.harnessId && !list.some((item) => item.value === draft.harnessId)) {
      list.unshift({
        value: draft.harnessId,
        label: draft.harnessId,
        icon: <RoleHarnessIcon harnessId={draft.harnessId} size={16} />,
      });
    }
    return list;
  }, [harnessGroups, draft.harnessId]);

  const effectiveHarnessId = useMemo(() => {
    const activeRole = draft.roleSlug
      ? rolesState.roles.find((role) => role.slug === draft.roleSlug)
      : undefined;
    return draft.harnessId || activeRole?.harnessId || "";
  }, [draft.roleSlug, draft.harnessId, rolesState.roles]);

  const permissionInspectHarnesses = useMemo<readonly string[]>(
    () =>
      open && draft.targetKind === "new_thread" && effectiveHarnessId ? [effectiveHarnessId] : [],
    [open, draft.targetKind, effectiveHarnessId],
  );
  const { permissionModes } = useGroupMemberPermissionModes(
    draft.cwd.trim(),
    permissionInspectHarnesses,
  );

  const modelOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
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
  }, [effectiveHarnessId, draft.model, harnessGroups, t]);

  const permissionOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const inspected = effectiveHarnessId ? (permissionModes.get(effectiveHarnessId) ?? []) : [];
    const list: SelectFieldOption<string>[] = [{ value: "", label: t("editor.permissionDefault") }];
    for (const mode of inspected) {
      list.push({
        value: mode.id,
        label: mode.label,
        ...(mode.description ? { description: mode.description } : {}),
      });
    }
    if (draft.permissionModeId && !list.some((item) => item.value === draft.permissionModeId)) {
      list.push({ value: draft.permissionModeId, label: draft.permissionModeId });
    }
    return list;
  }, [effectiveHarnessId, permissionModes, draft.permissionModeId, t]);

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
    return all.map((tz) => ({ value: tz, label: tz }));
  }, [draft.timezone]);

  const existingTrigger =
    activeRequest?.mode === "edit" ? activeRequest.schedule.trigger : undefined;

  // Real-time trigger validation & next 3 runs preview
  const triggerAnalysis = useMemo(() => {
    const nowMs = Date.now();
    const trigger = buildTriggerFromDraft(draft, existingTrigger);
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
  }, [draft, existingTrigger, t]);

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
    if (submittingRef.current) return;
    setErrorToast(null);

    const prompt = draft.prompt.trim();
    if (!prompt) {
      showErrorToast(t("editor.validation.promptRequired"), promptInputRef.current);
      return;
    }
    const name = draft.name.trim() || deriveScheduleNameFromPrompt(prompt);
    if (triggerAnalysis.error || triggerAnalysis.trigger === null) {
      showErrorToast(triggerAnalysis.error ?? t("editor.previewEmpty"));
      return;
    }

    let target: ScheduleTarget;
    if (draft.targetKind === "thread") {
      if (!draft.threadId) {
        showErrorToast(t("editor.validation.threadRequired"));
        return;
      }
      const matched =
        sessionsList.getSnapshot().byId[draft.threadId as keyof SessionListState["byId"]];
      const titleSnap = matched?.displayTitle?.trim() || matched?.title?.trim();
      target = {
        kind: "thread",
        threadId: draft.threadId,
        ...(titleSnap ? { threadTitleSnapshot: titleSnap } : {}),
      };
    } else if (draft.targetKind === "new_thread") {
      const cwd = draft.cwd.trim();
      if (!cwd) {
        showErrorToast(t("editor.validation.cwdRequired"), cwdInputRef.current);
        return;
      }
      const harnessId = draft.harnessId.trim() || undefined;
      const roleSlug = draft.roleSlug.trim() || undefined;
      if (!harnessId && !roleSlug) {
        showErrorToast(t("editor.validation.harnessOrRoleRequired"));
        return;
      }
      const existingNewTarget =
        activeRequest?.mode === "edit" && activeRequest.schedule.target.kind === "new_thread"
          ? activeRequest.schedule.target
          : undefined;
      const sessionMode = existingNewTarget?.sessionMode ?? "reuse";
      const showInSidebar = existingNewTarget?.showInSidebar ?? true;
      const thinkingOptionId = existingNewTarget?.thinkingOptionId;
      const resolvedModel = safeSelectionKeyToRoleModel(draft.model);
      const baseNewTarget: Extract<ScheduleTarget, { kind: "new_thread" }> = {
        kind: "new_thread",
        sessionMode,
        ...(harnessId ? { harnessId } : {}),
        ...(roleSlug ? { roleSlug } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(draft.permissionModeId.trim()
          ? { permissionModeId: draft.permissionModeId.trim() }
          : {}),
        cwd,
        ...(draft.worktree.trim() ? { worktree: draft.worktree.trim() } : {}),
        ...(draft.titlePrefix.trim() ? { titlePrefix: draft.titlePrefix.trim() } : {}),
        showInSidebar,
      };
      const retainBoundThreadId =
        existingNewTarget?.boundThreadId &&
        sessionMode === "reuse" &&
        sameNewThreadCreationConfig(existingNewTarget, baseNewTarget)
          ? existingNewTarget.boundThreadId
          : undefined;
      target = {
        ...baseNewTarget,
        ...(retainBoundThreadId ? { boundThreadId: retainBoundThreadId } : {}),
      };
    } else {
      if (!draft.roomId) {
        showErrorToast(t("editor.validation.groupRequired"));
        return;
      }
      if (draft.mentionMode === "members" && draft.targetMemberIds.length === 0) {
        showErrorToast(t("editor.validation.membersRequired"));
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

    submittingRef.current = true;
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
              busyPolicy: activeRequest.schedule.busyPolicy,
              silentNoReply: draft.silentNoReply,
            })
          : await schedulesStore.create({
              name,
              prompt,
              trigger: triggerAnalysis.trigger,
              target,
              busyPolicy: "queue",
              silentNoReply: draft.silentNoReply,
            });
      onSaved?.(saved);
      onClose();
    } catch (error: unknown) {
      showErrorToast(error instanceof Error ? error.message : String(error));
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  const renderFormBody = (): ReactNode => (
    <form
      id={formId}
      className={css.form}
      noValidate
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
      onKeyDown={(event) => {
        if (ime.isComposing(event)) return;
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          if (saving || submittingRef.current) return;
          event.currentTarget.requestSubmit();
        }
      }}
    >
      {/* Basic: Prompt & optional Name */}
      <section className={css.section}>
        <label className={css.field}>
          <span className={css.label}>{t("editor.promptLabel")}</span>
          <Textarea
            ref={promptInputRef}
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

        <label className={css.field}>
          <span className={css.label}>{t("editor.nameLabel")}</span>
          <Input
            ref={nameInputRef}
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
      </section>

      {/* Target */}
      <section className={css.section}>
        <h3 className={css.sectionTitle}>{t("editor.targetSection")}</h3>
        <SegmentedControl<"direct" | "group">
          id={`${formId}-target`}
          label={t("editor.targetKindAria")}
          value={draft.targetKind === "group" ? "group" : "direct"}
          options={[
            { value: "direct", label: t("editor.target.direct") },
            { value: "group", label: t("editor.target.group") },
          ]}
          onChange={(next) =>
            setDraft((prev) => ({
              ...prev,
              targetKind:
                next === "group"
                  ? "group"
                  : prev.targetKind === "group"
                    ? "new_thread"
                    : prev.targetKind,
            }))
          }
        />

        {draft.targetKind !== "group" && (
          <div className={css.field}>
            <span className={css.label}>{t("editor.directModeLabel")}</span>
            <SegmentedControl<"reuse" | "existing">
              id={`${formId}-direct-mode`}
              label={t("editor.directModeLabel")}
              value={draft.targetKind === "thread" ? "existing" : "reuse"}
              options={[
                { value: "reuse", label: t("editor.directMode.reuse") },
                { value: "existing", label: t("editor.directMode.existing") },
              ]}
              onChange={(mode) => {
                setDraft((prev) => ({
                  ...prev,
                  targetKind: mode === "existing" ? "thread" : "new_thread",
                }));
              }}
            />
            <span className={css.hint}>
              {draft.targetKind === "thread"
                ? t("editor.directMode.hint.existing")
                : t("editor.directMode.hint.reuse")}
            </span>
          </div>
        )}

        {draft.targetKind === "thread" && (
          <label className={css.field}>
            <span className={css.label}>{t("editor.threadLabel")}</span>
            <SelectField
              value={draft.threadId}
              options={threadOptions}
              searchable
              maxVisibleOptions={MAX_VISIBLE_PICKER_OPTIONS}
              overflowHint={({ shown, total }) =>
                t("editor.selectOverflowHint", { shown: String(shown), total: String(total) })
              }
              searchPlaceholder={t("editor.threadPlaceholder")}
              searchEmptyMessage={t("editor.threadEmpty")}
              placeholder={
                threadOptions.length === 0 ? t("editor.threadEmpty") : t("editor.threadPlaceholder")
              }
              ariaLabel={t("editor.threadLabel")}
              onChange={(value) => setDraft((prev) => ({ ...prev, threadId: value }))}
            />
          </label>
        )}

        {draft.targetKind === "new_thread" && (
          <div className={css.subStack}>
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
                      ...(matchedRole && matchedRole.harnessId !== prev.harnessId
                        ? { harnessId: matchedRole.harnessId, model: "", permissionModeId: "" }
                        : matchedRole
                          ? { harnessId: matchedRole.harnessId }
                          : {}),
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
                    setDraft((prev) => ({
                      ...prev,
                      harnessId: value,
                      model: "",
                      permissionModeId: "",
                    }))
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
                ref={cwdInputRef}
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
          </div>
        )}

        {draft.targetKind === "group" && (
          <div className={css.subStack}>
            <label className={css.field}>
              <span className={css.label}>{t("editor.groupLabel")}</span>
              <SelectField
                value={draft.roomId}
                options={roomOptions}
                searchable
                searchPlaceholder={t("editor.groupPlaceholder")}
                searchEmptyMessage={t("editor.groupEmpty")}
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
                          {active && <UiIcon icon={CheckIcon} size={13} />}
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

        {/* Live Next 3 Runs Preview / Validation */}
        <div
          className={clsx(css.previewBox, triggerAnalysis.error && css.previewBoxError)}
          data-schedule-preview=""
        >
          <div className={css.previewHeader}>
            {triggerAnalysis.error ? (
              <UiIcon icon={DangerCircleIcon} size={14} />
            ) : (
              <UiIcon icon={ClockCircleIcon} size={14} />
            )}
            <span>{triggerAnalysis.error ? triggerAnalysis.error : t("editor.previewTitle")}</span>
            {!triggerAnalysis.error && <span className={css.previewTz}>{draft.timezone}</span>}
          </div>
          {!triggerAnalysis.error &&
            (triggerAnalysis.previews.length > 0 ? (
              <ol className={css.previewList}>
                {triggerAnalysis.previews.map((ts, index) => (
                  <li key={ts} className={css.previewItem}>
                    <span className={css.previewIndex}>{String(index + 1)}.</span>
                    <UiIcon icon={ClockCircleIcon} size={12} />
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
          <UiIcon
            icon={AltArrowDownIcon}
            size={14}
            className={clsx(css.advancedChevron, advancedOpen && css.advancedChevronOpen)}
          />
        </button>

        {advancedOpen && (
          <div className={css.subStack}>
            <label className={css.field}>
              <span className={css.label}>{t("editor.timezoneLabel")}</span>
              <SelectField
                value={draft.timezone}
                options={timezoneOptions}
                searchable
                maxVisibleOptions={MAX_VISIBLE_PICKER_OPTIONS}
                overflowHint={({ shown, total }) =>
                  t("editor.selectOverflowHint", { shown: String(shown), total: String(total) })
                }
                searchPlaceholder={draft.timezone}
                ariaLabel={t("editor.timezoneLabel")}
                onChange={(value) => setDraft((prev) => ({ ...prev, timezone: value }))}
              />
            </label>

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
          </div>
        )}
      </section>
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

  const errorToastNode =
    errorToast !== null ? (
      <Toast
        key={errorToast.id}
        text={errorToast.message}
        icon={<UiIcon icon={DangerCircleIcon} size={16} />}
        anchor={isMobile ? null : drawerRef.current}
        holdMs={3500}
        onDone={() => setErrorToast(null)}
      />
    ) : null;

  if (isMobile) {
    return (
      <>
        <BottomSheet
          open={open}
          dismissible={!saving}
          onClose={() => {
            if (!saving) onClose();
          }}
          title={isEdit ? t("editor.editTitle") : t("editor.createTitle")}
          dataSheet="schedule-editor"
          header={
            <div className={css.sheetHeader}>
              <h2 className={css.title} tabIndex={-1} data-modal-autofocus="">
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
        {errorToastNode}
      </>
    );
  }

  return (
    <>
      {createPortal(
        <div
          className={clsx(css.backdrop, leaving && css.backdropExiting)}
          inert={leaving || undefined}
          onClick={(event) => {
            if (event.target === event.currentTarget && !saving && !leaving) onClose();
          }}
        >
          <div
            ref={drawerRef}
            tabIndex={-1}
            className={clsx(css.drawer, leaving && css.drawerExiting)}
            role="dialog"
            aria-modal="true"
            aria-label={isEdit ? t("editor.editTitle") : t("editor.createTitle")}
            data-schedule-editor-drawer=""
          >
            <header className={css.drawerHeader}>
              <h2 className={css.title}>
                {isEdit ? t("editor.editTitle") : t("editor.createTitle")}
              </h2>
              <button
                type="button"
                className={css.closeBtn}
                aria-label={t("editor.close")}
                disabled={saving}
                onClick={() => {
                  if (!leaving) onClose();
                }}
              >
                <UiIcon icon={CloseIcon} size={16} />
              </button>
            </header>
            <div className={css.drawerBody}>{renderFormBody()}</div>
            {footerActions}
          </div>
        </div>,
        portalContainer,
      )}
      {errorToastNode}
    </>
  );
}
