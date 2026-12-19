/*
 * Presence-exit retention hook adapted from AffectUI Dialog (Clean):
 * Copyright (c) 2026 Florian Höller (adfects)
 * Licensed under the MIT License
 * Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/dialog-clean.tsx
 *
 * Keeps a closing overlay mounted for `exitMs` so a CSS exit animation can
 * complete before unmounting, cancelling immediately if reopened mid-exit.
 * Unmounts synchronously when `exitMs <= 0`, `prefers-reduced-motion: reduce`
 * is active, or outside a real browser CSS animation environment (e.g. jsdom).
 */

import { useEffect, useState } from "react";

export interface PresenceExitState {
  /** Whether the overlay should remain mounted in the DOM. */
  mounted: boolean;
  /** True while `open` is false and the exit animation is still playing. */
  leaving: boolean;
}

function shouldSkipExit(exitMs: number): boolean {
  if (exitMs <= 0) return true;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function usePresenceExit(open: boolean, exitMs: number): PresenceExitState {
  const [mounted, setMounted] = useState(open);
  const [leaving, setLeaving] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setMounted(true);
      setLeaving(false);
    } else if (mounted) {
      if (shouldSkipExit(exitMs)) {
        setMounted(false);
        setLeaving(false);
      } else {
        setLeaving(true);
      }
    }
  }

  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => {
      setMounted(false);
      setLeaving(false);
    }, exitMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [leaving, exitMs]);

  return { mounted, leaving };
}
