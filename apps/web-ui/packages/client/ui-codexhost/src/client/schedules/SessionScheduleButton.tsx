/**
 * 1-on-1 conversation header quick-entry button (`conversation.session.header.utilities`, order 80).
 * Displays a clock trigger with active badge count and opens ScheduleQuickPopover bound to this thread.
 */
import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ScheduleRecord, ScheduleTarget } from "@codexhost/shared-contracts/schedules";
import type { SchedulesLocaleSource } from "./SchedulesPage.tsx";
import { ScheduleQuickPopover } from "./ScheduleQuickPopover.tsx";
import type { SchedulesStore } from "./store.ts";

export interface SessionScheduleButtonInjected {
  readonly schedulesStore: SchedulesStore;
  readonly locale: SchedulesLocaleSource;
  readonly onOpenAll: () => void;
}

type SessionScheduleButtonProps = PropsRuntime<"conversation.session.header.utilities"> &
  InjectFace<SessionScheduleButtonInjected> &
  PropsLocale<"codexhostSchedules">;

const EMPTY_SCHEDULES: readonly ScheduleRecord[] = [];

export function SessionScheduleButton({
  sessionId,
  useSession,
  useSessions,
  schedulesStore,
  locale,
  onOpenAll,
  t,
}: SessionScheduleButtonProps): ReactNode {
  const sessionBlank = useSession((s) => s.blank);
  const summary = useSessions((s) => s.byId[sessionId]);
  const state = useSyncExternalStore(
    (listener) => schedulesStore.store.subscribe(listener),
    () => schedulesStore.store.getSnapshot(),
  );
  const activeLocale = useSyncExternalStore(
    (listener) => locale.subscribe(listener),
    () => locale.get(),
  );

  const threadSchedules = useMemo(
    () => state.byThreadId.get(String(sessionId)) ?? EMPTY_SCHEDULES,
    [state.byThreadId, sessionId],
  );

  const presetTarget = useMemo<ScheduleTarget>(() => {
    const title = summary?.displayTitle?.trim() || summary?.title?.trim();
    return {
      kind: "thread",
      threadId: String(sessionId),
      ...(title ? { threadTitleSnapshot: title } : {}),
    };
  }, [sessionId, summary?.displayTitle, summary?.title]);

  // Hide on provisional unsaved drafts and when Host does not support Schedules.
  if (sessionBlank || String(sessionId).startsWith("draft-") || state.status === "unsupported") {
    return null;
  }

  return (
    <ScheduleQuickPopover
      scope="session"
      schedules={threadSchedules}
      schedulesStore={schedulesStore}
      presetTarget={presetTarget}
      defaultCwd={summary?.projectionValues?.remoteHost ? undefined : summary?.cwd}
      locale={activeLocale}
      onOpenAll={onOpenAll}
      variant="session-icon"
      t={t}
    />
  );
}
