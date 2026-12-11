/**
 * IME composition guard for Group Chat text inputs.
 *
 * macOS Safari / WKWebView and some CJK input methods fire `compositionend`
 * immediately before the confirming `keydown("Enter")`, leaving `isComposing`
 * false on that event, or only emit legacy `keyCode === 229`.
 */
import { useEffect, useRef } from "react";

export const DEFAULT_POST_COMPOSITION_WINDOW_MS = 50;

export interface ImeKeyboardEventLike {
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  };
}

export interface ImeGuard {
  onCompositionStart(): void;
  onCompositionEnd(): void;
  onBlur(): void;
  reset(): void;
  /** True strictly while an IME composition session is open (between compositionstart and compositionend/blur). */
  isActiveComposition(): boolean;
  isComposing(event: ImeKeyboardEventLike): boolean;
}

export interface CreateImeGuardOptions {
  readonly windowMs?: number;
  readonly now?: () => number;
}

export function createImeGuard(options?: CreateImeGuardOptions): ImeGuard {
  const windowMs = options?.windowMs ?? DEFAULT_POST_COMPOSITION_WINDOW_MS;
  const now = options?.now ?? Date.now;
  let composing = false;
  let composingUntil = 0;

  const reset = (): void => {
    composing = false;
    composingUntil = 0;
  };

  return {
    onCompositionStart(): void {
      composing = true;
      composingUntil = 0;
    },
    onCompositionEnd(): void {
      composing = false;
      composingUntil = now() + windowMs;
    },
    onBlur: reset,
    reset,
    isActiveComposition(): boolean {
      return composing;
    },
    isComposing(event: ImeKeyboardEventLike): boolean {
      const native = event.nativeEvent ?? event;
      if (native.isComposing === true || native.keyCode === 229) {
        return true;
      }
      if (composing) {
        return true;
      }
      return now() < composingUntil;
    },
  };
}

export function useImeGuard(resetKey?: unknown): ImeGuard {
  const guardRef = useRef<ImeGuard | null>(null);
  if (guardRef.current === null) {
    guardRef.current = createImeGuard();
  }
  const guard = guardRef.current;
  useEffect(() => {
    guard.reset();
  }, [guard, resetKey]);
  return guard;
}
