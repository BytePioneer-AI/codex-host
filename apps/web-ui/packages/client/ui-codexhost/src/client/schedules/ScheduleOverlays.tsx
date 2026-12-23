/** Global shell overlay hosting the shared ScheduleEditorDrawer and ScheduleRunsDrawer. */
import { useSyncExternalStore, type ReactNode } from "react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import type { GroupStore } from "../groups/store.ts";
import { ScheduleEditorDrawer } from "./ScheduleEditorDrawer.tsx";
import { ScheduleRunsDrawer } from "./ScheduleRunsDrawer.tsx";
import type { SchedulesLocaleSource } from "./SchedulesPage.tsx";
import type { SchedulesStore } from "./store.ts";

export interface ScheduleOverlaysFace {
  readonly schedulesStore: SchedulesStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly groupStore?: GroupStore | undefined;
  readonly locale: SchedulesLocaleSource;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenGroup: (roomId: string) => void;
}

export function ScheduleOverlays({
  schedulesStore,
  sessionsList,
  workspacesList,
  rolesStore,
  harnessCatalog,
  groupStore,
  locale,
  onOpenThread,
  onOpenGroup,
  t,
}: ScheduleOverlaysFace & PropsLocale<"codexhostSchedules">): ReactNode {
  const state = useSyncExternalStore(
    (listener) => schedulesStore.store.subscribe(listener),
    () => schedulesStore.store.getSnapshot(),
  );
  const activeLocale = useSyncExternalStore(
    (listener) => locale.subscribe(listener),
    () => locale.get(),
  );
  const runsSchedule =
    state.runsDrawerScheduleId !== null
      ? (state.byId.get(state.runsDrawerScheduleId) ?? null)
      : null;

  return (
    <>
      <ScheduleEditorDrawer
        request={state.editorRequest}
        schedulesStore={schedulesStore}
        sessionsList={sessionsList}
        workspacesList={workspacesList}
        rolesStore={rolesStore}
        harnessCatalog={harnessCatalog}
        groupStore={groupStore}
        locale={activeLocale}
        onClose={() => schedulesStore.closeEditor()}
        t={t}
      />
      <ScheduleRunsDrawer
        schedule={runsSchedule}
        schedulesStore={schedulesStore}
        locale={activeLocale}
        onOpenThread={onOpenThread}
        onOpenGroup={onOpenGroup}
        onClose={() => schedulesStore.closeRunsDrawer()}
        t={t}
      />
    </>
  );
}
