/** Left sidebar trigger entry with compact Mod+K shortcut hint. */
import type { ReactNode } from "react";
import { IconSearchOutlineRegular, usePhoneSidebar } from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { ShortcutPlatform } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { CommandPaletteController } from "./store.ts";
import css from "./CommandPaletteTrigger.module.css";

export const COMMAND_PALETTE_SIDEBAR_ID = "codexhost.command-palette";

export interface CommandPaletteTriggerFace {
  readonly controller: CommandPaletteController;
  readonly platform: ShortcutPlatform;
}

export function CommandPaletteTrigger({
  size,
  renderAction,
  controller,
  platform,
  t,
}: PropsRuntime<"sidebar.primary.action"> &
  PropsLocale<"codexhostCommandPalette"> &
  CommandPaletteTriggerFace): ReactNode {
  const phoneSidebar = usePhoneSidebar();
  const handleOpen = (): void => {
    phoneSidebar?.close();
    controller.open("all");
  };

  // Collapsed sidebar rail requests 18px icons; delegate to the shell's rail button.
  if (size >= 18) {
    return renderAction({
      label: t("trigger.label"),
      icon: <IconSearchOutlineRegular size={size} />,
      onClick: handleOpen,
    });
  }

  const hintText = platform === "macos" ? "⌘K" : "Ctrl K";
  const ariaKey = platform === "macos" ? "Meta+K" : "Control+K";

  return (
    <button
      type="button"
      className={css.trigger}
      data-sidebar-entry={COMMAND_PALETTE_SIDEBAR_ID}
      aria-label={t("trigger.aria")}
      aria-keyshortcuts={ariaKey}
      onClick={handleOpen}
    >
      <span className={css.leading}>
        <span className={css.icon} aria-hidden="true">
          <IconSearchOutlineRegular size={16} />
        </span>
        <span className={css.label}>{t("trigger.label")}</span>
      </span>
      <kbd className={css.hint} aria-hidden="true">
        {hintText}
      </kbd>
    </button>
  );
}
