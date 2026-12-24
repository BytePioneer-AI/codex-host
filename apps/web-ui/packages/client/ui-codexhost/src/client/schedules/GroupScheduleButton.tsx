/**
 * Self-contained group header schedule quick-entry button.
 * Keeps `GroupChatHeader.tsx` and `GroupChatPage.tsx` slim by encapsulating
 * `SchedulesStore` subscription and room target preset wiring in one sibling module.
 */
import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { ScheduleTarget } from "@codexhost/shared-contracts/schedules";
import { resolveGroupHeaderSchedules } from "./header-visibility.ts";
import { ScheduleQuickPopover } from "./ScheduleQuickPopover.tsx";
import type { SchedulesLocaleSource } from "./SchedulesPage.tsx";
import type { SchedulesStore } from "./store.ts";

export interface GroupSchedulesBinding {
  readonly store: SchedulesStore;
  readonly t: TranslateNS<"codexhostSchedules">;
  readonly locale: SchedulesLocaleSource;
  readonly openPanel: () => void;
}

const noopSubscribe = (): (() => void) => () => {};
let activeBinding: GroupSchedulesBinding | undefined;
const bindingListeners = new Set<() => void>();

export function setActiveGroupSchedulesBinding(binding: GroupSchedulesBinding | undefined): void {
  activeBinding = binding;
  for (const listener of bindingListeners) listener();
}

function subscribeBinding(listener: () => void): () => void {
  bindingListeners.add(listener);
  return () => {
    bindingListeners.delete(listener);
  };
}

function getActiveBinding(): GroupSchedulesBinding | undefined {
  return activeBinding;
}

export function GroupScheduleButton({
  room,
  schedules: propSchedules,
  variant = "group-header",
}: {
  readonly room: GroupRoom;
  readonly schedules?: GroupSchedulesBinding | undefined;
  readonly variant?: "session-icon" | "group-header" | undefined;
}): ReactNode {
  const registeredBinding = useSyncExternalStore(
    subscribeBinding,
    getActiveBinding,
    getActiveBinding,
  );
  const schedules = propSchedules ?? registeredBinding;
  const subscribeStore = useCallback(
    (fn: () => void) => (schedules ? schedules.store.store.subscribe(fn) : noopSubscribe()),
    [schedules],
  );
  const getStoreSnap = useCallback(
    () => (schedules ? schedules.store.store.getSnapshot() : null),
    [schedules],
  );
  const snapshot = useSyncExternalStore(subscribeStore, getStoreSnap, getStoreSnap);

  const subscribeLocale = useCallback(
    (fn: () => void) => (schedules ? schedules.locale.subscribe(fn) : noopSubscribe()),
    [schedules],
  );
  const getLocale = useCallback(() => (schedules ? schedules.locale.get() : ""), [schedules]);
  const activeLocale = useSyncExternalStore(subscribeLocale, getLocale, getLocale);

  const roomSchedules = useMemo(
    () =>
      resolveGroupHeaderSchedules({
        roomId: room.roomId,
        hasBinding: schedules !== undefined,
        status: snapshot?.status,
        byRoomId: snapshot?.byRoomId,
      }),
    [room.roomId, schedules, snapshot?.status, snapshot?.byRoomId],
  );

  const presetTarget = useMemo<ScheduleTarget>(
    () => ({
      kind: "group",
      roomId: room.roomId,
      roomNameSnapshot: room.title,
      mentionMode: "room_default",
    }),
    [room.roomId, room.title],
  );

  if (schedules === undefined || roomSchedules.length === 0) return null;

  return (
    <ScheduleQuickPopover
      scope="group"
      schedules={roomSchedules}
      schedulesStore={schedules.store}
      presetTarget={presetTarget}
      defaultCwd={room.remote ? undefined : room.defaultCwd}
      locale={activeLocale || undefined}
      onOpenAll={schedules.openPanel}
      variant={variant}
      t={schedules.t}
    />
  );
}
