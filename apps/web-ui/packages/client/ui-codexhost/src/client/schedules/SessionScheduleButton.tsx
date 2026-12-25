/**
 * 1-on-1 conversation header quick-entry button (`conversation.session.header.utilities`, order 80).
 * Displays a clock trigger with active badge count and opens ScheduleQuickPopover bound to this thread.
 */
import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ScheduleTarget } from "@codexhost/shared-contracts/schedules";
import { resolveSessionHeaderSchedules } from "./header-visibility.ts";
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

  const scheduleRefId = summary?.projectionValues?.sessionListMetadata?.scheduleRef?.scheduleId;
  const threadSchedules = useMemo(
    () =>
      resolveSessionHeaderSchedules({
        sessionId: String(sessionId),
        sessionBlank,
        status: state.status,
        scheduleRefId,
        byId: state.byId,
        byThreadId: state.byThreadId,
      }),
    [sessionId, sessionBlank, state.status, scheduleRefId, state.byId, state.byThreadId],
  );

  const presetTarget = useMemo<ScheduleTarget>(() => {
    const title = summary?.displayTitle?.trim() || summary?.title?.trim();
    return {
      kind: "thread",
      threadId: String(sessionId),
      ...(title ? { threadTitleSnapshot: title } : {}),
    };
  }, [sessionId, summary?.displayTitle, summary?.title]);

  if (threadSchedules.length === 0) {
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
