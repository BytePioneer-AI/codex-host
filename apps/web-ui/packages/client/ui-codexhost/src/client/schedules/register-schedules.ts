/**
 * Plugin registration for CodexHost Scheduled Tasks:
 * - Bilingual `codexhostSchedules` dictionary
 * - Shared `SchedulesStore` subscribed to `codexhost/schedules/changed` & reconnect
 * - `conversation.session.header.utilities` quick entry (`order: 80`)
 * - `main` panel (`codexhost-schedules`), `sidebar.primary.action` (`order: 35`), and `shell.overlay`
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { SCHEDULES_CHANGED_EVENT } from "@codexhost/shared-contracts/schedules";
import type { GroupStore } from "../groups/store.ts";
import {
  setActiveGroupSchedulesBinding,
  type GroupSchedulesBinding,
} from "./GroupScheduleButton.tsx";
import { LazySchedulesPage } from "./LazySchedulesPage.tsx";
import { en as schedulesEn, SCHEDULES_NS, zh as schedulesZh } from "./locales.ts";
import { ScheduleOverlays, type ScheduleOverlaysFace } from "./ScheduleOverlays.tsx";
import {
  SCHEDULES_PANEL_ID,
  SchedulesAction,
  type SchedulesActionFace,
} from "./SchedulesAction.tsx";
import type { SchedulesLocaleSource, SchedulesPageFace } from "./SchedulesPage.tsx";
import {
  SessionScheduleButton,
  type SessionScheduleButtonInjected,
} from "./SessionScheduleButton.tsx";
import { createSchedulesStore, type SchedulesStore } from "./store.ts";

export { SCHEDULES_NS, SCHEDULES_PANEL_ID };

export interface SchedulesRegistration {
  readonly store: SchedulesStore;
  readonly binding: GroupSchedulesBinding;
  readonly registerSurfaces: (scope: ClientContext, groupStore: GroupStore) => void;
}

export function registerSchedules(ctx: ClientContext): SchedulesRegistration {
  ctx.effect(
    () => ctx.locale.register(SCHEDULES_NS, { zh: schedulesZh, en: schedulesEn }),
    "ui-codexhost: schedules dictionaries",
  );

  const schedulesT = ctx.locale.bind(SCHEDULES_NS);
  const locale: SchedulesLocaleSource = {
    get: () => ctx.locale.getLocale().active,
    subscribe: (listener) => ctx.locale.subscribe(listener),
  };
  const store = createSchedulesStore();

  ctx.effect(() => () => store.dispose(), "ui-codexhost: dispose schedules store");
  ctx.effect(
    () =>
      ctx.remote.$on(
        SCHEDULES_CHANGED_EVENT,
        (payload?: {
          readonly scheduleId?: string;
          readonly reason?: string;
          readonly runId?: string;
        }) => {
          store.handleChangedEvent(payload);
        },
      ),
    "ui-codexhost: schedules changed event",
  );
  ctx.effect(
    () =>
      ctx.on("connection/reset", () => {
        store.handleReconnect();
      }),
    "ui-codexhost: refresh schedules on reconnect",
  );
  void store.ensureLoaded().catch(() => undefined);

  const openPanel = (): void => {
    ctx.layout.selectPanel(SCHEDULES_PANEL_ID);
  };

  ctx.inject(["conversation"], (scope) => {
    scope.slots.inject("conversation.session.header.utilities", () =>
      scope.slots.register(
        {
          name: "conversation.session.header.utilities",
          id: "codexhost.session-schedules",
          order: 80,
          locale: SCHEDULES_NS,
          inject: (): SessionScheduleButtonInjected => ({
            schedulesStore: store,
            locale,
            onOpenAll: openPanel,
          }),
        },
        SessionScheduleButton,
      ),
    );
  });

  const registerSurfaces = (scope: ClientContext, groupStore: GroupStore): void => {
    const { roles, harnessCatalog } = scope.modelDirectories;
    const openScheduledThread = (threadId: string): void => {
      scope.layout.selectPanel(null);
      scope.uiWorkspace.openSession(threadId as SessionId);
    };
    const openScheduledGroup = (roomId: string): void => {
      groupStore.openRoom(roomId);
    };

    scope.slots.inject("main", () =>
      scope.slots.register(
        {
          name: "main",
          key: SCHEDULES_PANEL_ID,
          locale: SCHEDULES_NS,
          inject: (): SchedulesPageFace => ({
            schedulesStore: store,
            sessionsList: scope.sessions.list,
            groupStore,
            locale,
            onOpenThread: openScheduledThread,
            onOpenGroup: openScheduledGroup,
            onClose: () => scope.layout.selectPanel(null),
          }),
        },
        LazySchedulesPage,
      ),
    );

    scope.slots.inject("sidebar.primary.action", () =>
      scope.slots.register(
        {
          name: "sidebar.primary.action",
          id: SCHEDULES_PANEL_ID,
          order: 35,
          label: () => ctx.locale.bind(SCHEDULES_NS)("panel"),
          locale: SCHEDULES_NS,
          inject: (): SchedulesActionFace => ({
            schedulesStore: store,
            openSchedules: openPanel,
            closeSchedules: () => scope.layout.selectPanel(null),
          }),
        },
        SchedulesAction,
      ),
    );

    scope.slots.inject("shell.overlay", () =>
      scope.slots.register(
        {
          name: "shell.overlay",
          id: "codexhost.schedule-overlays",
          locale: SCHEDULES_NS,
          inject: (): ScheduleOverlaysFace => ({
            schedulesStore: store,
            sessionsList: scope.sessions.list,
            workspacesList: scope.workspaces.list,
            rolesStore: roles.store,
            harnessCatalog,
            groupStore,
            locale,
            onOpenThread: openScheduledThread,
            onOpenGroup: openScheduledGroup,
          }),
        },
        ScheduleOverlays,
      ),
    );
  };

  const binding: GroupSchedulesBinding = { store, t: schedulesT, locale, openPanel };
  ctx.effect(() => {
    setActiveGroupSchedulesBinding(binding);
    return () => {
      setActiveGroupSchedulesBinding(undefined);
    };
  }, "ui-codexhost: group schedules binding");

  return {
    store,
    binding,
    registerSurfaces,
  };
}
