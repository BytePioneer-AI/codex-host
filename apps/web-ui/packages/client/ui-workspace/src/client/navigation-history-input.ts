/** Keyboard shortcuts and mouse side buttons for global Back/Forward. */
import type { Context } from "@deepseek-ai/cordis";
import type { ShortcutCommandId } from "@deepseek-ai/dsh-client-shortcuts/client";
import { topModal } from "@deepseek-ai/dsh-client-ui-primitives";

/** Shortcut command identities; ui-sidebar's Back/Forward tooltips look them up by these ids. */
const NAVIGATION_BACK_SHORTCUT = "navigation.back";
const NAVIGATION_FORWARD_SHORTCUT = "navigation.forward";

/** Mouse `button` values of the side buttons. */
const MOUSE_BACK = 3;
const MOUSE_FORWARD = 4;

/**
 * Register Back/Forward shortcuts (⌘[ / ⌘] in the macOS shell, Alt+← / Alt+→
 * in the Windows shell) and the mouse side buttons.
 * @param ctx - client root Context.
 * @param navigation - global history actions.
 * @param label - localized command labels.
 * @param enabled - false where the system back gesture owns Back (mobile Web).
 */
export function registerNavigationHistoryInput(
  ctx: Context,
  navigation: { goBack(): void; goForward(): void },
  label: (direction: "back" | "forward") => string,
  enabled: () => boolean,
): void {
  const command = (
    id: string,
    direction: "back" | "forward",
    macCode: string,
    otherCode: string,
    run: () => void,
  ): void => {
    ctx.effect(
      () =>
        ctx.shortcuts.register({
          id: id as ShortcutCommandId,
          label: () => label(direction),
          aliases: [direction === "back" ? "go back" : "go forward", "navigation history"],
          // Desktop shells only. The registry reserves arrow keys on Linux
          // and limits Web defaults to combinations browsers never claim, so
          // Web and Linux start unbound; users can assign an allowed binding
          // in Settings. Mouse side buttons work everywhere.
          defaults: {
            "desktop:macos": { code: macCode, modifiers: ["primary"] },
            "desktop:windows": { code: otherCode, modifiers: ["alt"] },
          },
          // Composer focus is the common case. Neither binding edits text:
          // word movement is Ctrl+Arrow on Windows/Linux, Option+Arrow on macOS.
          regions: ["page", "editable"],
          modals: [],
          enabled,
          // Desktop bindings skip the registry's modal filter, so the command
          // blocks under a modal itself. Either way an enabled command consumes
          // the key, so the WebView never treats it as its own Back, even with
          // no target. Where the system gesture owns Back (mobile Web),
          // `enabled` returns false so the registry passes the key through
          // before modal filtering.
          resolve: (context) =>
            context.modal === null
              ? { status: "handled", run }
              : { status: "blocked", reason: "modal" },
        }),
      `ui-workspace: ${id}`,
    );
  };
  command(NAVIGATION_BACK_SHORTCUT, "back", "BracketLeft", "ArrowLeft", () => {
    navigation.goBack();
  });
  command(NAVIGATION_FORWARD_SHORTCUT, "forward", "BracketRight", "ArrowRight", () => {
    navigation.goForward();
  });

  ctx.effect(() => {
    const direction = (event: MouseEvent): "back" | "forward" | undefined => {
      if (event.button === MOUSE_BACK) return "back";
      if (event.button === MOUSE_FORWARD) return "forward";
      return undefined;
    };
    // Side buttons are always claimed so Chromium and WebView2 never navigate
    // the page away, even under a modal; only the history step waits for no
    // modal to be open.
    const claimed = (event: MouseEvent): boolean =>
      direction(event) !== undefined && !event.defaultPrevented && enabled();
    // Chromium and WebView2 navigate the page on the side button's release
    // unless that mouseup is canceled; canceling the press as well keeps
    // WebKit from starting its own gesture.
    const onMouseDown = (event: MouseEvent): void => {
      if (claimed(event)) event.preventDefault();
    };
    const onMouseUp = (event: MouseEvent): void => {
      if (!claimed(event)) return;
      event.preventDefault();
      if (topModal(document) !== undefined) return;
      if (direction(event) === "back") navigation.goBack();
      else navigation.goForward();
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, "ui-workspace: navigation history mouse buttons");
}
