/** General -> App & Notifications row for showing or hiding the macOS menu bar icon. */
import { useId, useSyncExternalStore, type ReactNode } from "react";
import { SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { ShellMenuBarIconController } from "./shell-menu-bar.ts";

export interface ShellMenuBarIconFace {
  menuBarIcon: ShellMenuBarIconController;
}

export type ShellMenuBarRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport"> &
  ShellMenuBarIconFace;

export function ShellMenuBarRow({ menuBarIcon, t }: ShellMenuBarRowProps): ReactNode {
  const snapshot = useSyncExternalStore(menuBarIcon.subscribe, menuBarIcon.getSnapshot);
  const id = useId();

  return (
    <SettingsRow
      title={t("shellMenuBarIcon.title")}
      titleId={`${id}-label`}
      description={t("shellMenuBarIcon.description")}
      data-shell-menu-bar-settings
      control={
        <Switch
          label={t("shellMenuBarIcon.title")}
          checked={snapshot.visible}
          onChange={(value) => {
            void menuBarIcon.setVisible(value);
          }}
        />
      }
    />
  );
}
