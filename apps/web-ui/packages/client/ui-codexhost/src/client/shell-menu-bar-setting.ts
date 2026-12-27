/** Registers the macOS desktop-shell menu bar icon row in Settings → General. */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { getShellMenuBarIconBridge, ShellMenuBarIconController } from "./shell-menu-bar.ts";
import type { ShellMenuBarIconFace } from "./ShellMenuBarRow.tsx";
import { LazyShellMenuBarRow } from "./LazyGeneralSettingsRows.tsx";

export function registerShellMenuBarIconSetting(ctx: ClientContext, locale: string): void {
  const bridge = getShellMenuBarIconBridge();
  if (bridge === undefined) return;
  const menuBarIcon = new ShellMenuBarIconController(bridge);
  ctx.effect(() => () => menuBarIcon.dispose(), "ui-codexhost: shell menu bar icon");
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "codexhost.shell-menu-bar-icon",
        order: 12,
        locale,
        inject: (): ShellMenuBarIconFace => ({ menuBarIcon }),
      },
      LazyShellMenuBarRow,
    ),
  );
}
