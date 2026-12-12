/** Native macOS menu bar command bridge for the desktop shell. */
import type { ShortcutCommandId, Shortcuts } from "@deepseek-ai/dsh-client-shortcuts/client";

/** CustomEvent dispatched on `window` by the desktop shell when a menu item is chosen. */
export const SHELL_MENU_COMMAND_EVENT = "codexhost:menu-command";

/**
 * Route native menu selections into the product shortcut registry. Menu items
 * only exist while the Web page is interactive, so a simple event listener is
 * enough — no pending-command queue.
 * @param window - trusted product document.
 * @param invokeCommand - registry entry point that runs a command by id.
 * @returns disposer releasing the listener.
 */
export function installMenuCommands(
  window: Window,
  invokeCommand: Shortcuts["invokeCommand"],
): () => void {
  const onMenuCommand = (event: Event): void => {
    const detail = (event as CustomEvent<{ command?: unknown } | undefined>).detail;
    if (typeof detail?.command !== "string" || detail.command.length === 0) return;
    invokeCommand(detail.command as ShortcutCommandId);
  };
  window.addEventListener(SHELL_MENU_COMMAND_EVENT, onMenuCommand);
  return () => window.removeEventListener(SHELL_MENU_COMMAND_EVENT, onMenuCommand);
}
