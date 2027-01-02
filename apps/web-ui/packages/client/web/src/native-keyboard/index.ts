/**
 * Install keyboard following when the page runs in an iOS shell that supports it.
 * Browsers, the PWA, Android and older shells have no such bridge and keep their behavior.
 * @module @deepseek-ai/dsh-client-web/src/native-keyboard
 */
import { NativeKeyboardFollower, type NativeKeyboardBridge } from "./follower.ts";

/** @returns Removes the listeners, or undefined when the shell has no bridge. */
export function followNativeKeyboard(win: Window | null | undefined): (() => void) | undefined {
  const bridge = (
    win as (Window & { __codexhostNativeKeyboard?: Partial<NativeKeyboardBridge> }) | null
  )?.__codexhostNativeKeyboard;
  if (
    win == null ||
    bridge?.version !== 1 ||
    typeof bridge.configure !== "function" ||
    typeof bridge.settled !== "function" ||
    typeof bridge.onEvent !== "function"
  ) {
    return undefined;
  }
  // UIKit resizes the web view at rest. Keep WebKit from also reflowing the page
  // as soon as the keyboard announces its final frame.
  const viewport = win.document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  const originalViewport = viewport?.content ?? "";
  const keyboardViewport = originalViewport.replace(
    "interactive-widget=resizes-content",
    "interactive-widget=resizes-visual",
  );
  if (viewport !== null && keyboardViewport !== originalViewport) {
    viewport.content = keyboardViewport;
  }

  const stop = new NativeKeyboardFollower(bridge as NativeKeyboardBridge, win).install();
  return () => {
    stop();
    if (viewport?.content === keyboardViewport && keyboardViewport !== originalViewport) {
      viewport.content = originalViewport;
    }
  };
}
