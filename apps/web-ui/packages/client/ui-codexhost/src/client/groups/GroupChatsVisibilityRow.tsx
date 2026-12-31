/** General Settings toggle to show or hide Group Chats in the sidebar. */
import { useSyncExternalStore, type ReactNode } from "react";
import { SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { GroupStore } from "./store.ts";

export interface GroupChatsVisibilityFace {
  readonly groupStore: GroupStore;
}

export function GroupChatsVisibilityRow({
  groupStore,
  t,
}: PropsRuntime<"settings.general.item"> &
  GroupChatsVisibilityFace &
  PropsLocale<"codexhostGroups">): ReactNode {
  const showInSidebar = useSyncExternalStore(
    (fn) => groupStore.store.subscribe(fn),
    () => groupStore.store.getSnapshot().showInSidebar,
  );

  return (
    <SettingsRow
      title={t("generalSettings.showGroups.title")}
      description={t("generalSettings.showGroups.description")}
      control={
        <Switch
          checked={showInSidebar}
          label={t("generalSettings.showGroups.title")}
          onChange={(next) => groupStore.setShowInSidebar(next)}
        />
      }
    />
  );
}
