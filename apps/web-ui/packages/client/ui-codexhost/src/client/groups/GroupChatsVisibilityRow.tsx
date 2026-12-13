/** General Settings toggle to show or hide Group Chats in the sidebar. */
import { useSyncExternalStore, type ReactNode } from "react";
import { Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatsVisibilityRow.module.css";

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
    <div className={css.row}>
      <div className={css.text}>
        <div className={css.title}>{t("generalSettings.showGroups.title")}</div>
        <div className={css.description}>{t("generalSettings.showGroups.description")}</div>
      </div>
      <Switch
        checked={showInSidebar}
        label={t("generalSettings.showGroups.title")}
        onChange={(next) => groupStore.setShowInSidebar(next)}
      />
    </div>
  );
}
